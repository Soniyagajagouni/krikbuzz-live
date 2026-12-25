import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import express from 'express';
import WebSocket from 'ws';
import { config } from '../server/config.ts';
import { resetDbForTests } from '../server/db.ts';
import { apiRouter } from '../server/routes.ts';
import { attachWebSocketServer } from '../server/ws.ts';
import { demoSimulator } from '../server/simulator.ts';

const CLIENT_COUNT = 50;
const MAX_ALLOWED_LATENCY_MS = 1000;
const MATCH_ID = (process.env.LOADTEST_MATCH_ID || 'demo').trim() || 'demo';

interface ClientRecord {
  id: number;
  ws: WebSocket;
  receivedSeqs: number[];
  receivedAtBySeq: Map<number, number>;
  outOfOrderCount: number;
  duplicateCount: number;
}

function deriveApiBaseFromWsUrl(wsUrl: string): string {
  const parsed = new URL(wsUrl);
  const proto = parsed.protocol === 'wss:' ? 'https:' : 'http:';
  return `${proto}//${parsed.host}`;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return -1;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function checkOrderAndDupes(seqs: number[]): { duplicates: number; outOfOrder: number } {
  const seen = new Set<number>();
  let duplicates = 0;
  let outOfOrder = 0;
  for (let i = 0; i < seqs.length; i += 1) {
    if (seen.has(seqs[i])) duplicates += 1;
    seen.add(seqs[i]);
    if (i > 0 && seqs[i] <= seqs[i - 1]) outOfOrder += 1;
  }
  return { duplicates, outOfOrder };
}

async function fetchJson(url: string, init?: RequestInit) {
  const res = await fetch(url, init);
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}: ${json.error || JSON.stringify(json)}`);
  }
  return json;
}

async function triggerDeliveryViaAdminApi(
  apiBaseUrl: string,
  adminToken: string,
  maxAttempts = 8
): Promise<{ seq: number; triggerAt: number; ackAt: number }> {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const triggerAt = performance.now();
    const res = await fetchJson(`${apiBaseUrl}/api/matches/${encodeURIComponent(MATCH_ID)}/simulate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ action: 'step' }),
    });
    const ackAt = performance.now();

    if (res.simulated && res.ball && Number.isSafeInteger(Number(res.ball.seq))) {
      return {
        seq: Number(res.ball.seq),
        triggerAt,
        ackAt,
      };
    }

    // If a concurrent background simulator tick was mid-step, wait briefly and retry
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('Failed to trigger a simulated delivery via admin API after multiple attempts.');
}

async function runLoadTest() {
  const targetWsUrl = process.env.LOADTEST_WS_URL?.trim() || '';
  const isRemote = Boolean(targetWsUrl);
  let server: http.Server | null = null;
  let tmpDir: string | null = null;
  let wsUrl = targetWsUrl;
  let apiBaseUrl = process.env.LOADTEST_API_URL?.trim().replace(/\/+$/, '') || '';
  let adminToken = process.env.LOADTEST_ADMIN_TOKEN?.trim() || '';

  const sockets: WebSocket[] = [];

  try {
    if (!isRemote) {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-load-'));
      config.aiProvider = 'fallback';
      config.adminEmail = 'loadtest-admin@krikbuzz.live';
      config.adminPassword = 'LoadTestPassword123!';
      config.adminName = 'Load Test Admin';
      resetDbForTests(path.join(tmpDir, 'load.db'));

      const app = express();
      app.use(express.json());
      app.use('/api', apiRouter);
      server = http.createServer(app);
      const wss = attachWebSocketServer(server);
      server.on('close', () => wss.close());
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const addr = server.address() as { port: number };
      apiBaseUrl = `http://127.0.0.1:${addr.port}`;
      wsUrl = `ws://127.0.0.1:${addr.port}/ws`;

      const login = await fetchJson(`${apiBaseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: config.adminEmail,
          password: config.adminPassword,
        }),
      });
      adminToken = String(login.token || '');
    } else {
      if (!apiBaseUrl) {
        apiBaseUrl = deriveApiBaseFromWsUrl(wsUrl);
      }
      if (!adminToken) {
        const email = process.env.LOADTEST_ADMIN_EMAIL?.trim() || '';
        const password = process.env.LOADTEST_ADMIN_PASSWORD || '';
        if (!email || !password) {
          throw new Error(
            'Remote load testing requires LOADTEST_ADMIN_TOKEN or both LOADTEST_ADMIN_EMAIL and LOADTEST_ADMIN_PASSWORD to trigger real deliveries through the authenticated admin API.'
          );
        }
        const login = await fetchJson(`${apiBaseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password }),
        });
        adminToken = String(login.token || '');
      }
      if (!adminToken) {
        throw new Error('Could not obtain admin JWT for remote load test.');
      }
    }

    // Fetch authoritative current seq from the target server API (never local SQLite on remote)
    const initialMatch = await fetchJson(
      `${apiBaseUrl}/api/matches/${encodeURIComponent(MATCH_ID)}`
    );
    const baseSeq = Number(initialMatch.latest_seq ?? 0);

    // =========================================================================
    // PHASE 1: 50 Concurrent Clients Live Fan-Out + Per-Client Latency Audit
    // =========================================================================
    const records = new Map<number, ClientRecord>();
    let targetSeq: number | null = null;
    let triggerAt = 0;

    await Promise.all(
      Array.from({ length: CLIENT_COUNT }, (_, idx) => {
        return new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`${wsUrl}?matchId=${encodeURIComponent(MATCH_ID)}&since=${baseSeq}`);
          sockets.push(ws);
          const rec: ClientRecord = {
            id: idx,
            ws,
            receivedSeqs: [],
            receivedAtBySeq: new Map<number, number>(),
            outOfOrderCount: 0,
            duplicateCount: 0,
          };
          records.set(idx, rec);

          const timer = setTimeout(() => reject(new Error(`Client ${idx} connect timeout`)), 8000);
          ws.on('message', (raw) => {
            const receivedAt = performance.now();
            const msg = JSON.parse(raw.toString());
            if (msg.type === 'connected') {
              clearTimeout(timer);
              resolve();
            } else if (msg.type === 'ball') {
              const seq = Number(msg.seq);
              if (rec.receivedSeqs.includes(seq)) {
                rec.duplicateCount += 1;
              } else {
                rec.receivedAtBySeq.set(seq, receivedAt);
              }
              const prev = rec.receivedSeqs[rec.receivedSeqs.length - 1];
              if (prev !== undefined && seq <= prev) {
                rec.outOfOrderCount += 1;
              }
              rec.receivedSeqs.push(seq);
            }
          });
          ws.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });
      })
    );

    // Trigger real delivery through the authenticated admin API
    const triggerResult = await triggerDeliveryViaAdminApi(apiBaseUrl, adminToken);
    targetSeq = triggerResult.seq;
    triggerAt = triggerResult.triggerAt;
    const triggerPostRttMs = round2(triggerResult.ackAt - triggerResult.triggerAt);

    // Wait up to 2500ms for all 50 clients to receive the exact triggered seq
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        const ready = Array.from(records.values()).filter((r) =>
          r.receivedSeqs.includes(targetSeq!)
        ).length;
        if (ready >= CLIENT_COUNT || performance.now() - triggerAt > 2500) {
          clearInterval(check);
          resolve();
        }
      }, 10);
    });

    // Compute strict per-client metrics for all 50 clients
    const perClientResults = Array.from(records.values()).map((r) => {
      const receivedExpected = r.receivedSeqs.includes(targetSeq!);
      const seenAt = r.receivedAtBySeq.get(targetSeq!);
      const latencyMs =
        receivedExpected && seenAt !== undefined
          ? round2(Math.max(0, seenAt - triggerAt))
          : -1;
      const orderCheck = checkOrderAndDupes(r.receivedSeqs);
      const passed =
        receivedExpected &&
        latencyMs >= 0 &&
        latencyMs < MAX_ALLOWED_LATENCY_MS &&
        orderCheck.duplicates === 0 &&
        orderCheck.outOfOrder === 0;
      return {
        client_id: r.id,
        received_expected: receivedExpected,
        latency_ms: latencyMs,
        duplicates: orderCheck.duplicates,
        out_of_order: orderCheck.outOfOrder,
        received_seqs: r.receivedSeqs,
        passed,
      };
    });

    const deliveredCount = perClientResults.filter((c) => c.received_expected).length;
    const missingClients = perClientResults.filter((c) => !c.received_expected).map((c) => c.client_id);
    const duplicateClients = perClientResults.filter((c) => c.duplicates > 0).map((c) => c.client_id);
    const outOfOrderClients = perClientResults.filter((c) => c.out_of_order > 0).map((c) => c.client_id);
    const slowClients = perClientResults
      .filter((c) => c.latency_ms >= MAX_ALLOWED_LATENCY_MS)
      .map((c) => ({ client_id: c.client_id, latency_ms: c.latency_ms }));

    const validLatencies = perClientResults
      .map((c) => c.latency_ms)
      .filter((n) => n >= 0)
      .sort((a, b) => a - b);

    const minMs = validLatencies[0] ?? -1;
    const avgMs =
      validLatencies.length > 0
        ? round2(validLatencies.reduce((s, n) => s + n, 0) / validLatencies.length)
        : -1;
    const p50Ms = percentile(validLatencies, 50);
    const p95Ms = percentile(validLatencies, 95);
    const p99Ms = percentile(validLatencies, 99);
    const maxMs = validLatencies[validLatencies.length - 1] ?? -1;

    const fanoutPassed =
      deliveredCount === CLIENT_COUNT &&
      missingClients.length === 0 &&
      duplicateClients.length === 0 &&
      outOfOrderClients.length === 0 &&
      slowClients.length === 0 &&
      maxMs >= 0 &&
      maxMs < MAX_ALLOWED_LATENCY_MS;

    // =========================================================================
    // PHASE 2: Disconnect, Multi-Ball Gap, Ordered Replay & Live Resume Test
    // =========================================================================
    const currentMatchBeforeDisconnect = await fetchJson(
      `${apiBaseUrl}/api/matches/${encodeURIComponent(MATCH_ID)}`
    );
    const reconnectStartSeq = Number(currentMatchBeforeDisconnect.latest_seq ?? targetSeq);

    // Connect single client and wait for `connected`
    const initialClient = new WebSocket(
      `${wsUrl}?matchId=${encodeURIComponent(MATCH_ID)}&since=${reconnectStartSeq}`
    );
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Reconnect test initial connect timeout')), 8000);
      initialClient.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'connected') {
          clearTimeout(t);
          resolve();
        }
      });
      initialClient.on('error', (err) => {
        clearTimeout(t);
        reject(err);
      });
    });

    // Disconnect client cleanly
    await new Promise<void>((resolve) => {
      initialClient.once('close', () => resolve());
      initialClient.close();
    });

    // Generate 3 balls while disconnected
    const missedSeqs: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const trig = await triggerDeliveryViaAdminApi(apiBaseUrl, adminToken);
      missedSeqs.push(trig.seq);
    }

    // Reconnect using last sequence number and capture replay (before connected) + live (after connected)
    const replaySeqs: number[] = [];
    const postConnectLiveSeqs: number[] = [];
    const liveReceivedAtBySeq = new Map<number, number>();
    let sawConnected = false;
    let liveBallTargetSeq: number | null = null;
    let liveBallTriggerAt = 0;

    const reconnectedWs = new WebSocket(
      `${wsUrl}?matchId=${encodeURIComponent(MATCH_ID)}&since=${reconnectStartSeq}`
    );
    sockets.push(reconnectedWs);

    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Reconnect replay timeout')), 8000);
      reconnectedWs.on('message', (raw) => {
        const now = performance.now();
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'connected') {
          sawConnected = true;
          clearTimeout(t);
          resolve();
        } else if (msg.type === 'ball') {
          const seq = Number(msg.seq);
          if (!sawConnected) {
            replaySeqs.push(seq);
          } else {
            if (!liveReceivedAtBySeq.has(seq)) {
              liveReceivedAtBySeq.set(seq, now);
            }
            postConnectLiveSeqs.push(seq);
          }
        }
      });
      reconnectedWs.on('error', (err) => {
        clearTimeout(t);
        reject(err);
      });
    });

    // Now trigger one live ball after reconnect to verify seamless transition to live mode
    const liveTrig = await triggerDeliveryViaAdminApi(apiBaseUrl, adminToken);
    liveBallTargetSeq = liveTrig.seq;
    liveBallTriggerAt = liveTrig.triggerAt;

    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (
          postConnectLiveSeqs.includes(liveBallTargetSeq!) ||
          performance.now() - liveBallTriggerAt > 2500
        ) {
          clearInterval(check);
          resolve();
        }
      }, 10);
    });

    const allReconnectedSeqs = [...replaySeqs, ...postConnectLiveSeqs];
    const reconnectOrderCheck = checkOrderAndDupes(allReconnectedSeqs);
    const replayContainsAllMissed = missedSeqs.every((s) => replaySeqs.includes(s));
    const replayStrictlyAboveCursor = replaySeqs.every((s) => s > reconnectStartSeq);
    const liveReceived = postConnectLiveSeqs.includes(liveBallTargetSeq);
    const liveSeenAt = liveReceivedAtBySeq.get(liveBallTargetSeq);
    const liveLatencyMs =
      liveReceived && liveSeenAt !== undefined
        ? round2(Math.max(0, liveSeenAt - liveBallTriggerAt))
        : -1;

    const reconnectPassed =
      replayContainsAllMissed &&
      replayStrictlyAboveCursor &&
      reconnectOrderCheck.duplicates === 0 &&
      reconnectOrderCheck.outOfOrder === 0 &&
      liveReceived &&
      liveLatencyMs >= 0 &&
      liveLatencyMs < MAX_ALLOWED_LATENCY_MS;

    const report = {
      mode: isRemote ? 'remote' : 'local',
      target_ws_url: wsUrl,
      match_id: MATCH_ID,
      fanout_test: {
        passed: fanoutPassed,
        clients: CLIENT_COUNT,
        expected_seq: targetSeq,
        delivered_clients: deliveredCount,
        missing_clients: missingClients,
        duplicate_clients: duplicateClients,
        out_of_order_clients: outOfOrderClients,
        slow_clients_ge_1000ms: slowClients,
        trigger_post_rtt_ms: triggerPostRttMs,
        latency_ms: {
          min: minMs,
          avg: avgMs,
          p50: p50Ms,
          p95: p95Ms,
          p99: p99Ms,
          max: maxMs,
        },
        under_1000ms: maxMs >= 0 && maxMs < MAX_ALLOWED_LATENCY_MS,
        per_client_latencies_ms: perClientResults.map((c) => ({
          client_id: c.client_id,
          latency_ms: c.latency_ms,
          passed: c.passed,
        })),
      },
      reconnect_test: {
        passed: reconnectPassed,
        disconnected_at_seq: reconnectStartSeq,
        generated_while_offline: missedSeqs,
        replayed_before_connected: replaySeqs,
        live_after_connected: postConnectLiveSeqs,
        expected_live_seq: liveBallTargetSeq,
        live_latency_ms: liveLatencyMs,
        all_missed_replayed: replayContainsAllMissed,
        duplicates: reconnectOrderCheck.duplicates,
        out_of_order: reconnectOrderCheck.outOfOrder,
      },
      overall_passed: fanoutPassed && reconnectPassed,
    };

    console.log(JSON.stringify(report, null, 2));

    if (!report.overall_passed) {
      process.exitCode = 1;
    }
  } finally {
    demoSimulator.stop();
    for (const ws of sockets) {
      try {
        ws.close();
      } catch {
        // ignore close errors
      }
    }
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

runLoadTest().catch((err) => {
  console.error('Load test failed:', err);
  process.exit(1);
});
