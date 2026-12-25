import type http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { pubsub, type PubSubMessage } from './pubsub.ts';
import { getBallsSince, serializeBallForApi } from './matchQueries.ts';
import { logger } from './cloudwatch.ts';

interface ClientState {
  ws: WebSocket;
  matchId: string;
  phase: 'replaying' | 'live';
  buffer: PubSubMessage[];
  sentSeqs: Set<number>;
  lastSentSeq: number;
  isAlive: boolean;
  closed: boolean;
  unsubscribe: () => void;
}

const MAX_DEDUP_SEQS = 4000;
const clients = new Set<ClientState>();

export function getConnectedClientCount(matchId?: string): number {
  if (!matchId) return clients.size;
  let count = 0;
  for (const c of clients) {
    if (!c.closed && c.matchId === matchId) count += 1;
  }
  return count;
}

function parseNonNegativeSeq(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function safeSendRaw(ws: WebSocket, rawJson: string): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(rawJson);
    return true;
  } catch {
    return false;
  }
}

function safeSend(ws: WebSocket, payload: PubSubMessage): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function sendBallIfNew(
  client: ClientState,
  msg: PubSubMessage,
  serialize: (payload: PubSubMessage) => string
): boolean {
  if (client.closed || client.ws.readyState !== WebSocket.OPEN) return false;
  const seq = parseNonNegativeSeq(msg.seq);
  if (seq === null) return false;
  if (client.sentSeqs.has(seq) || seq <= client.lastSentSeq) return false;

  if (safeSendRaw(client.ws, serialize(msg))) {
    client.sentSeqs.add(seq);
    client.lastSentSeq = seq;
    // Bound memory usage of dedup set on very long-running sessions
    if (client.sentSeqs.size > MAX_DEDUP_SEQS) {
      const oldest = client.sentSeqs.values().next().value;
      if (oldest !== undefined) client.sentSeqs.delete(oldest);
    }
    return true;
  }
  return false;
}

export function attachWebSocketServer(server: http.Server): WebSocketServer {
  // Disable perMessageDeflate to minimize broadcast CPU overhead and tail latency
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  // Single-slot broadcast serialization cache so 50+ clients share one JSON.stringify per event
  let lastSerializedRef: PubSubMessage | null = null;
  let lastSerializedJson: string | null = null;
  const serializeShared = (msg: PubSubMessage): string => {
    if (lastSerializedRef === msg && lastSerializedJson !== null) {
      return lastSerializedJson;
    }
    const json = JSON.stringify(msg);
    lastSerializedRef = msg;
    lastSerializedJson = json;
    return json;
  };

  const handleUpgrade = (req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (url.pathname !== '/ws') {
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    } catch {
      socket.destroy();
    }
  };

  server.on('upgrade', handleUpgrade);

  wss.on('close', () => {
    server.off('upgrade', handleUpgrade);
  });

  wss.on('connection', (ws, req) => {
    let matchId = 'demo';
    let since = 0;

    try {
      const url = new URL(req.url || '/ws', `http://${req.headers.host || 'localhost'}`);
      matchId = (url.searchParams.get('matchId') || 'demo').trim() || 'demo';
      const sinceRaw = url.searchParams.get('since');
      if (sinceRaw !== null && /^\d+$/.test(sinceRaw.trim())) {
        const parsedSince = Number(sinceRaw.trim());
        since = Number.isSafeInteger(parsedSince) && parsedSince >= 0 ? parsedSince : 0;
      } else {
        since = 0;
      }
    } catch {
      matchId = 'demo';
      since = 0;
    }

    const client: ClientState = {
      ws,
      matchId,
      phase: 'replaying',
      buffer: [],
      sentSeqs: new Set<number>(),
      lastSentSeq: since,
      isAlive: true,
      closed: false,
      unsubscribe: () => {},
    };

    const cleanup = () => {
      if (client.closed) return;
      client.closed = true;
      client.buffer = [];
      client.unsubscribe();
      clients.delete(client);
    };

    ws.on('close', cleanup);
    ws.on('error', cleanup);

    // 1. Register client & subscribe to live pub/sub FIRST so zero live events slip past the boundary
    clients.add(client);
    client.unsubscribe = pubsub.subscribe(`match:${matchId}`, (_channel, message) => {
      if (client.closed || client.ws.readyState !== WebSocket.OPEN) return;
      if (client.phase === 'replaying') {
        client.buffer.push(message);
        return;
      }
      if (message.type === 'ball') {
        sendBallIfNew(client, message, serializeShared);
      } else {
        safeSendRaw(client.ws, serializeShared(message));
      }
    });

    // 2. Single-query consistent snapshot of missed persisted deliveries strictly in ascending order
    let replayBalls: ReturnType<typeof serializeBallForApi>[] = [];
    try {
      replayBalls = getBallsSince(matchId, since)
        .map(serializeBallForApi)
        .sort((a, b) => a.seq - b.seq);
    } catch (err) {
      logger.error('ws_replay_error', { match_id: matchId, since, error: err });
    }

    // 3. Deliver ordered replay balls (never overtaken by live events)
    let replaySentCount = 0;
    for (const ball of replayBalls) {
      if (client.closed || client.ws.readyState !== WebSocket.OPEN) break;
      if (sendBallIfNew(client, ball, serializeShared)) {
        replaySentCount += 1;
      }
    }

    // 4. Drain buffered live events in ascending sequence order, deduplicated by seq
    const bufferedOther: PubSubMessage[] = [];
    while (!client.closed && client.ws.readyState === WebSocket.OPEN && client.buffer.length > 0) {
      const pending = client.buffer;
      client.buffer = [];

      const bufferedBalls = pending
        .filter((m) => m.type === 'ball')
        .sort((a, b) => (parseNonNegativeSeq(a.seq) ?? 0) - (parseNonNegativeSeq(b.seq) ?? 0));

      for (const ball of bufferedBalls) {
        if (client.closed || client.ws.readyState !== WebSocket.OPEN) break;
        if (sendBallIfNew(client, ball, serializeShared)) {
          replaySentCount += 1;
        }
      }

      for (const msg of pending) {
        if (msg.type !== 'ball') {
          bufferedOther.push(msg);
        }
      }
    }

    for (const other of bufferedOther) {
      if (client.closed || client.ws.readyState !== WebSocket.OPEN) break;
      safeSendRaw(client.ws, serializeShared(other));
    }

    // 5. Switch to live streaming mode before emitting `connected`
    client.phase = 'live';

    const connectedClients = getConnectedClientCount(matchId);
    if (!client.closed && client.ws.readyState === WebSocket.OPEN) {
      safeSend(ws, {
        type: 'connected',
        matchId,
        since,
        replay_count: replaySentCount,
        latest_seq: client.lastSentSeq,
        connected_clients: connectedClients,
      });
    }

    logger.info('ws_connected', {
      match_id: matchId,
      since,
      replay_count: replaySentCount,
      connected_clients: connectedClients,
    });

    // Heartbeat / ping-pong handling
    ws.on('pong', () => {
      client.isAlive = true;
    });

    ws.on('message', (raw) => {
      try {
        const text = raw.toString();
        if (text === 'ping') {
          safeSend(ws, { type: 'pong', ts: Date.now() });
          return;
        }
        const parsed = JSON.parse(text) as { type?: string };
        if (parsed.type === 'ping') {
          safeSend(ws, { type: 'pong', ts: Date.now() });
        }
      } catch {
        // ignore invalid client frames
      }
    });
  });

  // Periodic ping/pong heartbeat & stale connection cleanup
  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (
        client.closed ||
        client.ws.readyState === WebSocket.CLOSED ||
        client.ws.readyState === WebSocket.CLOSING
      ) {
        client.closed = true;
        client.buffer = [];
        client.unsubscribe();
        clients.delete(client);
        continue;
      }
      if (!client.isAlive) {
        client.closed = true;
        client.buffer = [];
        client.unsubscribe();
        clients.delete(client);
        try {
          client.ws.terminate();
        } catch {
          // ignore terminate error
        }
        continue;
      }
      client.isAlive = false;
      try {
        client.ws.ping();
      } catch {
        client.closed = true;
        client.buffer = [];
        client.unsubscribe();
        clients.delete(client);
      }
    }
  }, 20000);

  wss.on('close', () => {
    clearInterval(heartbeat);
    for (const client of clients) {
      client.unsubscribe();
    }
    clients.clear();
  });

  return wss;
}
