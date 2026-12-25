import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import WebSocket from 'ws';
import {
  calculateRunRate,
  formatOvers,
  getRunsBucket,
  scorePrediction,
} from '../server/cricket.ts';
import { config } from '../server/config.ts';
import { resetDbForTests } from '../server/db.ts';
import { pubsub } from '../server/pubsub.ts';
import { apiRouter } from '../server/routes.ts';
import { attachWebSocketServer } from '../server/ws.ts';
import { demoSimulator } from '../server/simulator.ts';

async function runTests() {
  const results: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const check = async (name: string, fn: () => Promise<void> | void) => {
    try {
      await fn();
      results.push({ name, pass: true });
      console.log(`PASS  ${name}`);
    } catch (err: any) {
      results.push({ name, pass: false, detail: err?.message || String(err) });
      console.error(`FAIL  ${name}: ${err?.message || err}`);
    }
  };

  // Isolate test database & disable external AI calls for deterministic failure fallback testing
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  config.aiProvider = 'fallback';
  config.adminEmail = 'admin-test@krikbuzz.live';
  config.adminPassword = 'AdminTestPass123!';
  config.adminName = 'Test Admin';
  resetDbForTests(dbPath);
  pubsub.resetRateLimits();

  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter);
  const server = http.createServer(app);
  const wss = attachWebSocketServer(server);

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const wsBase = `ws://127.0.0.1:${address.port}/ws`;

  let fanToken = '';
  let fanUserId = '';
  let adminToken = '';

  const req = async (method: string, route: string, body?: unknown, token?: string) => {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json().catch(() => ({}))) as any;
    return { status: res.status, json };
  };

  try {
    await check('Unit: overs arithmetic and run rate avoid floating-point errors', () => {
      assert.equal(formatOvers(0), '0.0');
      assert.equal(formatOvers(5), '0.5');
      assert.equal(formatOvers(6), '1.0');
      assert.equal(formatOvers(7), '1.1');
      assert.equal(formatOvers(120), '20.0');
      assert.equal(calculateRunRate(12, 6), 12);
      assert.equal(calculateRunRate(10, 8), 7.5);
      assert.equal(calculateRunRate(0, 0), 0);
    });

    await check('Unit: prediction bucket scoring (exact=10, adjacent=3, miss=0)', () => {
      assert.equal(getRunsBucket(0), '0-5');
      assert.equal(getRunsBucket(5), '0-5');
      assert.equal(getRunsBucket(6), '6-10');
      assert.equal(getRunsBucket(10), '6-10');
      assert.equal(getRunsBucket(11), '11+');
      assert.equal(scorePrediction('0-5', 4).points, 10);
      assert.equal(scorePrediction('6-10', 4).points, 3);
      assert.equal(scorePrediction('11+', 4).points, 0);
      assert.equal(scorePrediction('6-10', 14).points, 3);
      assert.equal(scorePrediction('11+', 14).points, 10);
    });

    await check('GET /api/health returns {status:"ok"}', async () => {
      const { status, json } = await req('GET', '/api/health');
      assert.equal(status, 200);
      assert.deepEqual(json, { status: 'ok' });
    });

    await check('POST /api/auth/signup creates fan user and returns JWT', async () => {
      const { status, json } = await req('POST', '/api/auth/signup', {
        email: 'fan@example.com',
        password: 'StrongPass123!',
        name: 'Test Fan',
      });
      assert.equal(status, 201);
      assert.ok(typeof json.token === 'string' && json.token.length > 20);
      assert.equal(json.user.email, 'fan@example.com');
      assert.equal(json.user.role, 'fan');
      fanToken = json.token;
      fanUserId = json.user.id;
    });

    await check('POST /api/auth/login succeeds and rejects invalid credentials', async () => {
      const ok = await req('POST', '/api/auth/login', {
        email: 'fan@example.com',
        password: 'StrongPass123!',
      });
      assert.equal(ok.status, 200);
      assert.ok(ok.json.token);

      const bad = await req('POST', '/api/auth/login', {
        email: 'fan@example.com',
        password: 'WrongPassword!',
      });
      assert.equal(bad.status, 401);

      const adminRes = await req('POST', '/api/auth/login', {
        email: 'admin-test@krikbuzz.live',
        password: 'AdminTestPass123!',
      });
      assert.equal(adminRes.status, 200);
      assert.equal(adminRes.json.user.role, 'admin');
      adminToken = adminRes.json.token;
    });

    await check('Protected routes reject missing/invalid JWT and enforce admin role', async () => {
      const unauth = await req('POST', '/api/matches/demo/predictions', {
        innings: 1,
        over: 2,
        bucket: '6-10',
      });
      assert.equal(unauth.status, 401);

      const fanSim = await req('POST', '/api/matches/demo/simulate', { action: 'step' }, fanToken);
      assert.equal(fanSim.status, 403);

      const adminSim = await req(
        'POST',
        '/api/matches/demo/simulate',
        { action: 'step' },
        adminToken
      );
      assert.equal(adminSim.status, 200);
      assert.equal(adminSim.json.simulated, true);
      assert.ok(adminSim.json.ball.seq >= 6);
    });

    await check('Match listing and balls replay return strictly ascending seq', async () => {
      const list = await req('GET', '/api/matches');
      assert.equal(list.status, 200);
      assert.ok(list.json.matches.some((m: any) => m.id === 'demo'));

      const balls = await req('GET', '/api/matches/demo/balls?since=0');
      assert.equal(balls.status, 200);
      assert.ok(Array.isArray(balls.json.balls) && balls.json.balls.length >= 6);
      for (let i = 1; i < balls.json.balls.length; i += 1) {
        assert.ok(balls.json.balls[i].seq > balls.json.balls[i - 1].seq);
      }

      const sinceRes = await req('GET', '/api/matches/demo/balls?since=3');
      assert.ok(sinceRes.json.balls.every((b: any) => b.seq > 3));
    });

    await check('Predictions lock started overs, reject duplicates, score after over completes', async () => {
      // Over 1 already started during seed -> must reject
      const lockedOver = await req(
        'POST',
        '/api/matches/demo/predictions',
        { innings: 1, over: 1, bucket: '6-10' },
        fanToken
      );
      assert.equal(lockedOver.status, 409);

      // Determine next open over dynamically
      const predState = await req('GET', '/api/matches/demo/predictions', undefined, fanToken);
      const openOver = predState.json.next_open_over;
      assert.ok(openOver >= 2);

      // First prediction succeeds
      const first = await req(
        'POST',
        '/api/matches/demo/predictions',
        { innings: 1, over: openOver, bucket: '6-10' },
        fanToken
      );
      assert.equal(first.status, 201);

      // Duplicate prediction rejected
      const dup = await req(
        'POST',
        '/api/matches/demo/predictions',
        { innings: 1, over: openOver, bucket: '11+' },
        fanToken
      );
      assert.equal(dup.status, 409);

      // Advance balls until openOver completes
      for (let i = 0; i < 16; i += 1) {
        const res = await demoSimulator.stepOnce({ forcedRandom: 0.72 }); // single
        if (res.overScored === openOver) break;
      }

      const afterPreds = await req('GET', '/api/matches/demo/predictions', undefined, fanToken);
      const scored = afterPreds.json.predictions.find((p: any) => p.over_number === openOver);
      assert.equal(scored.status, 'scored');
      assert.ok([0, 3, 10].includes(scored.points));

      const lb = await req('GET', '/api/matches/demo/leaderboard');
      assert.equal(lb.status, 200);
      assert.ok(lb.json.leaderboard.some((row: any) => row.user_id === fanUserId));
    });

    await check('Rejects far-future predictions, unknown players and admin claim', async () => {
      const far = await req('POST', '/api/matches/demo/predictions', { innings: 2, over: 20, bucket: '0-5' }, fanToken);
      const ask = await req('POST', '/api/matches/demo/ask', { question: 'How many runs did Rohit Sharma score?' });
      const claim = await req('POST', '/api/auth/claim-admin', {});
      if (far.status !== 409 || ask.json.intent !== 'unknown_player' || claim.status !== 404) {
        throw new Error(`${far.status} ${ask.json.intent} ${claim.status}`);
      }
    });

    await check('Chat moderation blocks abuse (422), allows cricket talk, enforces 5/10s rate limit (429)', async () => {
      const blocked = await req(
        'POST',
        '/api/matches/demo/chat',
        { text: 'I will kill you after the match' },
        fanToken
      );
      assert.equal(blocked.status, 422);

      pubsub.resetRateLimits();
      for (let i = 0; i < 5; i += 1) {
        const ok = await req(
          'POST',
          '/api/matches/demo/chat',
          { text: `What a killer yorker! Shot ${i + 1}` },
          fanToken
        );
        assert.equal(ok.status, 201);
      }
      const limited = await req(
        'POST',
        '/api/matches/demo/chat',
        { text: 'One message too fast!' },
        fanToken
      );
      assert.equal(limited.status, 429);
    });

    await check('Ask the Match returns grounded answers and declines unsupported questions (fallback safe)', async () => {
      const topScorer = await req('POST', '/api/matches/demo/ask', {
        question: 'Who is the top scorer?',
      });
      assert.equal(topScorer.status, 200);
      assert.equal(topScorer.json.grounded, true);
      assert.ok(topScorer.json.answer.length > 10);

      const rr = await req('POST', '/api/matches/demo/ask', {
        question: 'What is the current run rate?',
      });
      assert.equal(rr.status, 200);
      assert.equal(rr.json.grounded, true);

      const unsupported = await req('POST', '/api/matches/demo/ask', {
        question: 'What is the weather forecast tomorrow?',
      });
      assert.equal(unsupported.status, 200);
      assert.equal(unsupported.json.grounded, false);
      assert.match(unsupported.json.answer.toLowerCase(), /does not contain enough information/);
    });

    await check('WebSocket /ws?matchId=demo&since=0 replays missed balls in order without duplicates', async () => {
      const seenSeqs: number[] = [];
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${wsBase}?matchId=demo&since=0`);
        const timeout = setTimeout(() => {
          ws.close();
          reject(new Error('WS replay timed out'));
        }, 4000);

        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'ball') {
            seenSeqs.push(msg.seq);
          }
          if (msg.type === 'connected') {
            clearTimeout(timeout);
            ws.close();
            resolve();
          }
        });
        ws.on('error', reject);
      });

      assert.ok(seenSeqs.length >= 6);
      const unique = new Set(seenSeqs);
      assert.equal(unique.size, seenSeqs.length);
      for (let i = 1; i < seenSeqs.length; i += 1) {
        assert.ok(seenSeqs[i] > seenSeqs[i - 1], 'replay balls must be strictly ascending');
      }
    });

    await check('WebSocket receives live simulated ball after replay with zero duplicates', async () => {
      const ballsBefore = await req('GET', '/api/matches/demo/balls?since=0');
      const startSeq = ballsBefore.json.balls[ballsBefore.json.balls.length - 1].seq;

      const received: number[] = [];
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${wsBase}?matchId=demo&since=${startSeq}`);
        const timeout = setTimeout(() => {
          ws.close();
          reject(new Error('Did not receive live ball'));
        }, 4000);

        ws.on('message', async (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'connected') {
            await demoSimulator.stepOnce();
          } else if (msg.type === 'ball') {
            received.push(msg.seq);
            clearTimeout(timeout);
            ws.close();
            resolve();
          }
        });
        ws.on('error', reject);
      });

      assert.equal(received.length, 1);
      assert.equal(received[0], startSeq + 1);
    });

    await check('Ask the Match handles sixes, forecasts, dot balls and missing data', async () => {
      const ask = async (question: string) => (await req('POST', '/api/matches/demo/ask', { question })).json;
      assert.equal((await ask('who hit the most sixes?')).intent, 'most_boundaries');
      assert.equal((await ask('who will win the match?')).grounded, false);
      assert.equal((await ask('how many runs in over 1?')).intent, 'over_runs');
      assert.equal((await ask('how many dot balls?')).intent, 'dot_balls');
      assert.equal((await ask('what was the second innings score?')).grounded, false);
    });

    await check('Rule-based moderation catches Hindi, Telugu and leetspeak abuse', async () => {
      const { moderateChatMessage } = await import('../server/ai.ts');
      for (const t of ['madarchod', 'chutiya', 'u r an 1d10t', 'లంజ']) {
        assert.equal((await moderateChatMessage(t)).allowed, false, t);
      }
      for (const t of ['great shot!', 'what a 6 in over 4', 'Pandya smashed it']) {
        assert.equal((await moderateChatMessage(t)).allowed, true, t);
      }
    });

    await check('A completed match restarts once and bowls on the same tick', async () => {
      const { getDb } = await import('../server/db.ts');
      const cycle = () => Number((getDb().prepare("SELECT cycle_number AS c FROM matches WHERE id = 'demo'").get() as any).c);
      const before = cycle();
      getDb().exec("UPDATE matches SET status = 'completed' WHERE id = 'demo'");
      const result = await demoSimulator.stepOnce();
      assert.ok(result.ball);
      assert.equal(cycle(), before + 1);
    });
  } finally {
    demoSimulator.stop();
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.pass).length;
  const failed = results.length - passed;
  console.log(`\nSummary: ${passed}/${results.length} passed, ${failed} failed.`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
