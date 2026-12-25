import type http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { pubsub, type PubSubMessage } from './pubsub.ts';
import { getBallsSince, serializeBallForApi } from './matchQueries.ts';
import { getMaxSeqForMatch } from './db.ts';

interface ClientState {
  ws: WebSocket;
  matchId: string;
  phase: 'replaying' | 'live';
  buffer: PubSubMessage[];
  sentSeqs: Set<number>;
  lastSentSeq: number;
  isAlive: boolean;
  unsubscribe: () => void;
}

const clients = new Set<ClientState>();

export function getConnectedClientCount(matchId?: string): number {
  if (!matchId) return clients.size;
  let count = 0;
  for (const c of clients) {
    if (c.matchId === matchId) count += 1;
  }
  return count;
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

function sendBallIfNew(client: ClientState, msg: PubSubMessage): void {
  const seq = typeof msg.seq === 'number' ? msg.seq : Number(msg.seq);
  if (!Number.isFinite(seq)) return;
  if (client.sentSeqs.has(seq) || seq <= client.lastSentSeq) return;
  if (safeSend(client.ws, msg)) {
    client.sentSeqs.add(seq);
    client.lastSentSeq = seq;
    // Bound memory usage of dedup set on very long-running sessions
    if (client.sentSeqs.size > 4000) {
      const oldest = client.sentSeqs.values().next().value;
      if (oldest !== undefined) client.sentSeqs.delete(oldest);
    }
  }
}

export function attachWebSocketServer(server: http.Server): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });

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
      const parsedSince = sinceRaw !== null ? Number.parseInt(sinceRaw, 10) : 0;
      since = Number.isFinite(parsedSince) && parsedSince >= 0 ? parsedSince : 0;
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
      unsubscribe: () => {},
    };

    // 1. Register client & subscribe to live pub/sub FIRST so zero live events slip past the boundary
    clients.add(client);
    client.unsubscribe = pubsub.subscribe(`match:${matchId}`, (_channel, message) => {
      if (client.phase === 'replaying') {
        client.buffer.push(message);
        return;
      }
      if (message.type === 'ball') {
        sendBallIfNew(client, message);
      } else {
        safeSend(client.ws, message);
      }
    });

    // 2. Establish replay boundary and read missed persisted deliveries strictly in ascending order
    let replayBalls: ReturnType<typeof serializeBallForApi>[] = [];
    let replayBoundarySeq = since;
    try {
      replayBoundarySeq = Math.max(since, getMaxSeqForMatch(matchId));
      const rows = getBallsSince(matchId, since);
      replayBalls = rows
        .filter((r) => r.seq <= replayBoundarySeq)
        .map(serializeBallForApi);
    } catch (err) {
      console.error('[ws] failed to load replay balls:', err);
    }

    // 3. Deliver ordered replay balls (never overtaken by live events)
    for (const ball of replayBalls) {
      sendBallIfNew(client, ball);
    }

    // 4. Flush buffered live events in ascending sequence order, deduplicated by seq
    const bufferedBalls = client.buffer
      .filter((m) => m.type === 'ball')
      .sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0));
    const bufferedOther = client.buffer.filter((m) => m.type !== 'ball');
    client.buffer = [];

    for (const ball of bufferedBalls) {
      sendBallIfNew(client, ball);
    }
    for (const other of bufferedOther) {
      safeSend(client.ws, other);
    }

    // 5. Switch to live streaming mode
    client.phase = 'live';

    safeSend(ws, {
      type: 'connected',
      matchId,
      since,
      replay_count: replayBalls.length,
      latest_seq: client.lastSentSeq,
      connected_clients: getConnectedClientCount(matchId),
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

    const cleanup = () => {
      client.unsubscribe();
      clients.delete(client);
    };

    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  // Periodic ping/pong heartbeat & stale connection cleanup
  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.isAlive) {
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
