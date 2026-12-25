import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import WebSocket from 'ws';
import { config } from '../server/config.ts';
import { resetDbForTests, getMaxSeqForMatch } from '../server/db.ts';
import { apiRouter } from '../server/routes.ts';
import { attachWebSocketServer } from '../server/ws.ts';
import { demoSimulator } from '../server/simulator.ts';

const CLIENT_COUNT = 50;

async function runLoadTest() {
  const targetUrl = process.env.LOADTEST_WS_URL;
  let server: http.Server | null = null;
  let tmpDir: string | null = null;
  let wsUrl = targetUrl || '';

  if (!targetUrl) {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-load-'));
    config.aiProvider = 'fallback';
    resetDbForTests(path.join(tmpDir, 'load.db'));

    const app = express();
    app.use(express.json());
    app.use('/api', apiRouter);
    server = http.createServer(app);
    const wss = attachWebSocketServer(server);
    server.on('close', () => wss.close());
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
  }

  const baseSeq = getMaxSeqForMatch('demo');
  const sockets: WebSocket[] = [];
  const latencies: number[] = [];
  const receivedByClient = new Map<number, number[]>();
  let triggerTs = 0;

  try {
    // 1. Connect 50 concurrent WebSocket clients
    await Promise.all(
      Array.from({ length: CLIENT_COUNT }, (_, idx) => {
        return new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`${wsUrl}?matchId=demo&since=${baseSeq}`);
          sockets.push(ws);
          receivedByClient.set(idx, []);
          const timer = setTimeout(() => reject(new Error(`Client ${idx} connect timeout`)), 5000);
          ws.on('message', (raw) => {
            const msg = JSON.parse(raw.toString());
            if (msg.type === 'connected') {
              clearTimeout(timer);
              resolve();
            } else if (msg.type === 'ball') {
              const arr = receivedByClient.get(idx) ?? [];
              arr.push(Number(msg.seq));
              receivedByClient.set(idx, arr);
              if (triggerTs > 0 && Number(msg.seq) === baseSeq + 1) {
                latencies.push(Date.now() - triggerTs);
              }
            }
          });
          ws.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });
      })
    );

    // 2. Trigger a real delivery & wait up to 2000ms for all 50 clients to receive it
    triggerTs = Date.now();
    await demoSimulator.stepOnce();

    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (latencies.length >= CLIENT_COUNT || Date.now() - triggerTs > 2000) {
          clearInterval(check);
          resolve();
        }
      }, 15);
    });

    const deliveredCount = Array.from(receivedByClient.values()).filter((seqs) =>
      seqs.includes(baseSeq + 1)
    ).length;
    const duplicateClients = Array.from(receivedByClient.values()).filter(
      (seqs) => new Set(seqs).size !== seqs.length
    ).length;

    latencies.sort((a, b) => a - b);
    const minMs = latencies[0] ?? -1;
    const avgMs =
      latencies.length > 0
        ? Math.round((latencies.reduce((s, n) => s + n, 0) / latencies.length) * 100) / 100
        : -1;
    const p95Ms = latencies[Math.floor(latencies.length * 0.95)] ?? -1;
    const maxMs = latencies[latencies.length - 1] ?? -1;

    console.log(
      JSON.stringify(
        {
          clients: CLIENT_COUNT,
          expected_seq: baseSeq + 1,
          delivered_clients: deliveredCount,
          duplicate_clients: duplicateClients,
          latency_ms: { min: minMs, avg: avgMs, p95: p95Ms, max: maxMs },
          under_1000ms: maxMs >= 0 && maxMs < 1000,
        },
        null,
        2
      )
    );

    if (deliveredCount !== CLIENT_COUNT || duplicateClients !== 0 || maxMs >= 1000) {
      process.exit(1);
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
  process.exit(0);
}

runLoadTest().catch((err) => {
  console.error('Load test failed:', err);
  process.exit(1);
});
