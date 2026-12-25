import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { config } from '../server/config.ts';
import { getDb, resetDbForTests } from '../server/db.ts';
import { apiRouter } from '../server/routes.ts';
import { demoSimulator } from '../server/simulator.ts';
import { scoreCompletedOverIdempotent } from '../server/predictions.ts';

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

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-m4-'));
  const dbPath = path.join(tmpDir, 'm4.db');
  config.aiProvider = 'fallback';
  resetDbForTests(dbPath);

  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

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

  const signup = async (name: string, email: string) => {
    const res = await req('POST', '/api/auth/signup', {
      name,
      email,
      password: 'StrongPassword123!',
    });
    assert.equal(res.status, 201);
    return { token: res.json.token as string, userId: res.json.user.id as string };
  };

  try {
    const alice = await signup('Alice', 'alice@m4.test');
    const bob = await signup('Bob', 'bob@m4.test');
    const charlie = await signup('Charlie', 'charlie@m4.test');

    await check('Leaderboard starts empty when no predictions are scored', async () => {
      const lb = await req('GET', '/api/matches/demo/leaderboard');
      assert.equal(lb.status, 200);
      assert.deepEqual(lb.json.leaderboard, []);
    });

    await check('Unauthenticated prediction GET/POST are rejected with 401', async () => {
      const getRes = await req('GET', '/api/matches/demo/predictions');
      assert.equal(getRes.status, 401);
      const postRes = await req('POST', '/api/matches/demo/predictions', {
        innings: 1,
        over: 2,
        bucket: '6-10',
      });
      assert.equal(postRes.status, 401);
    });

    await check('Invalid match ID and malformed payloads are rejected properly', async () => {
      const missingMatch = await req(
        'POST',
        '/api/matches/does-not-exist/predictions',
        { innings: 1, over: 2, bucket: '6-10' },
        alice.token
      );
      assert.equal(missingMatch.status, 404);

      const missingLb = await req('GET', '/api/matches/does-not-exist/leaderboard');
      assert.equal(missingLb.status, 404);

      const badBucket = await req(
        'POST',
        '/api/matches/demo/predictions',
        { innings: 1, over: 2, bucket: '99-100' },
        alice.token
      );
      assert.equal(badBucket.status, 400);

      const badOver = await req(
        'POST',
        '/api/matches/demo/predictions',
        { innings: 1, over: 1.5, bucket: '0-5' },
        alice.token
      );
      assert.equal(badOver.status, 400);

      const overOutOfBounds = await req(
        'POST',
        '/api/matches/demo/predictions',
        { innings: 1, over: config.maxOversPerInnings + 5, bucket: '0-5' },
        alice.token
      );
      assert.equal(overOutOfBounds.status, 400);

      const badInnings = await req(
        'POST',
        '/api/matches/demo/predictions',
        { innings: 3, over: 2, bucket: '0-5' },
        alice.token
      );
      assert.equal(badInnings.status, 400);
    });

    await check('Concurrent duplicate submissions allow strictly one row per user per over', async () => {
      // Seed starts at 5 legal balls in over 1 -> over 2 is open
      const attempts = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          req(
            'POST',
            '/api/matches/demo/predictions',
            { innings: 1, over: 2, bucket: i % 2 === 0 ? '6-10' : '0-5' },
            alice.token
          )
        )
      );
      const created = attempts.filter((r) => r.status === 201);
      const conflicts = attempts.filter((r) => r.status === 409);
      assert.equal(created.length, 1);
      assert.equal(conflicts.length, 4);
    });

    await check('Pending-only predictions do NOT appear on scored leaderboard', async () => {
      const lb = await req('GET', '/api/matches/demo/leaderboard');
      assert.equal(lb.status, 200);
      assert.equal(lb.json.leaderboard.length, 0);
    });

    await check('User cannot inject points/status/user_id or mutate locked predictions', async () => {
      // Bob attempts to tamper with body fields (ignored by Zod)
      const tampered = await req(
        'POST',
        '/api/matches/demo/predictions',
        {
          innings: 1,
          over: 2,
          bucket: '6-10',
          user_id: alice.userId,
          points: 999,
          status: 'scored',
        },
        bob.token
      );
      assert.equal(tampered.status, 201);
      assert.equal(tampered.json.prediction.user_id, bob.userId);
      assert.equal(tampered.json.prediction.status, 'pending');
      assert.equal(tampered.json.prediction.points, null);

      // Charlie picks same bucket as Bob to test tie handling later
      const cPred = await req(
        'POST',
        '/api/matches/demo/predictions',
        { innings: 1, over: 2, bucket: '6-10' },
        charlie.token
      );
      assert.equal(cPred.status, 201);

      // Modification/deletion routes must not exist (predictions immutable once locked)
      const predId = tampered.json.prediction.id;
      const patchRes = await req(
        'PATCH',
        `/api/matches/demo/predictions/${predId}`,
        { bucket: '11+' },
        bob.token
      );
      assert.equal(patchRes.status, 404);
      const deleteRes = await req(
        'DELETE',
        `/api/matches/demo/predictions/${predId}`,
        undefined,
        bob.token
      );
      assert.equal(deleteRes.status, 404);
    });

    await check('Cannot submit prediction for an over once even an illegal/wide ball starts it', async () => {
      // Finish over 1 (seed has 5 legal balls, 0.72 -> single, legal)
      await demoSimulator.stepOnce({ forcedRandom: 0.72 });
      // Now over 2 is at 0 legal balls; record a wide (illegal delivery) into over 2
      const db = getDb();
      db.prepare(
        `INSERT INTO balls (
          id, match_id, seq, cycle_number, innings, over_number, ball_number,
          batsman, bowler, runs_batter, extras, extra_type, total_runs,
          wicket, wicket_type, is_legal, commentary, commentary_source,
          score_snapshot, overs_snapshot, run_rate_snapshot
        ) VALUES ('wide-test-ov2', 'demo', 9999, 1, 1, 2, 0, 'A. Kulkarni', 'B. Kumar', 0, 1, 'wide', 1, 0, NULL, 0, 'Wide', 'fallback', '10/0', '1.0', 10.0)`
      ).run();

      const lateUser = await signup('LateFan', 'late@m4.test');
      const lateAttempt = await req(
        'POST',
        '/api/matches/demo/predictions',
        { innings: 1, over: 2, bucket: '6-10' },
        lateUser.token
      );
      assert.equal(lateAttempt.status, 409);
      assert.match(lateAttempt.json.error, /locked/i);

      // Remove synthetic wide before simulator advances so seq stays contiguous
      db.prepare("DELETE FROM balls WHERE id = 'wide-test-ov2'").run();
    });

    await check('Scoring refuses incomplete overs and never fabricates scores', async () => {
      const earlyScore = scoreCompletedOverIdempotent('demo', 1, 1, 2);
      assert.equal(earlyScore.scored, false);
      assert.equal(earlyScore.reason, 'no_balls');

      // Bowl 1 ball of over 2 (incomplete!)
      await demoSimulator.stepOnce({ forcedRandom: 0.72 });
      const midScore = scoreCompletedOverIdempotent('demo', 1, 1, 2);
      assert.equal(midScore.scored, false);
      assert.equal(midScore.reason, 'over_incomplete');
    });

    await check('Completing over scores deterministically once; repeated & concurrent scoring never double-awards', async () => {
      // Finish the remaining 5 legal balls of over 2 with singles (0.72 => 1 run each, total 6 runs -> bucket '6-10')
      for (let i = 0; i < 5; i += 1) {
        const res = await demoSimulator.stepOnce({ forcedRandom: 0.72 });
        if (res.overScored === 2) break;
      }

      // Alice picked '6-10' or '0-5'; Bob & Charlie both picked '6-10' (exact 10 pts!)
      const bobBefore = await req('GET', '/api/auth/me', undefined, bob.token);
      assert.equal(bobBefore.json.stats.total_points, 10);
      assert.equal(bobBefore.json.stats.exact_predictions, 1);

      // Re-run scorer multiple times & concurrently
      const reRuns = await Promise.all([
        Promise.resolve(scoreCompletedOverIdempotent('demo', 1, 1, 2)),
        Promise.resolve(scoreCompletedOverIdempotent('demo', 1, 1, 2)),
        Promise.resolve(scoreCompletedOverIdempotent('demo', 1, 1, 2)),
      ]);
      assert.ok(reRuns.every((r) => r.scored === false && r.scoredCount === 0));

      const bobAfter = await req('GET', '/api/auth/me', undefined, bob.token);
      assert.equal(bobAfter.json.stats.total_points, 10);
    });

    await check('Leaderboard applies competition ranking for equal scores and leaks no private data', async () => {
      const lb = await req('GET', '/api/matches/demo/leaderboard');
      assert.equal(lb.status, 200);
      const board = lb.json.leaderboard as Array<Record<string, any>>;
      assert.ok(board.length >= 2);

      const bobRow = board.find((r) => r.user_id === bob.userId)!;
      const charlieRow = board.find((r) => r.user_id === charlie.userId)!;
      assert.equal(bobRow.total_points, 10);
      assert.equal(charlieRow.total_points, 10);
      // Equal points, exact, and correct -> shared rank #1!
      assert.equal(bobRow.rank, charlieRow.rank);
      assert.equal(bobRow.rank, 1);

      // Ensure no private user fields leak
      for (const row of board) {
        assert.equal('email' in row, false);
        assert.equal('password_hash' in row, false);
        assert.equal('password' in row, false);
        assert.equal('role' in row, false);
      }

      // Limit parameter works cleanly
      const limited = await req('GET', '/api/matches/demo/leaderboard?limit=1');
      assert.equal(limited.status, 200);
      assert.equal(limited.json.leaderboard.length, 1);
    });

    await check('Match-specific filtering isolates leaderboard and /auth/me stats from other matches', async () => {
      const db = getDb();
      db.prepare(
        `INSERT INTO matches (id, name, team_a, team_b, status, current_innings, total_runs, wickets, legal_balls, cycle_number)
         VALUES ('other-match', 'Side Match', 'Team X', 'Team Y', 'live', 1, 0, 0, 0, 1)`
      ).run();
      db.prepare(
        `INSERT INTO predictions (id, user_id, match_id, cycle_number, innings, over_number, bucket, points, actual_runs, actual_bucket, status)
         VALUES ('other-pred-1', ?, 'other-match', 1, 1, 1, '0-5', 10, 3, '0-5', 'scored')`
      ).run(bob.userId);

      // Bob's demo leaderboard score and /auth/me score must remain 10 (not 20)
      const demoLb = await req('GET', '/api/matches/demo/leaderboard');
      const bobDemo = demoLb.json.leaderboard.find((r: any) => r.user_id === bob.userId);
      assert.equal(bobDemo.total_points, 10);

      const otherLb = await req('GET', '/api/matches/other-match/leaderboard');
      assert.equal(otherLb.json.leaderboard.length, 1);
      assert.equal(otherLb.json.leaderboard[0].total_points, 10);

      const bobMe = await req('GET', '/api/auth/me', undefined, bob.token);
      assert.equal(bobMe.json.stats.total_points, 10);
    });

    await check('Server restart preserves locked predictions, scores, and rankings', async () => {
      resetDbForTests(dbPath);
      const lb = await req('GET', '/api/matches/demo/leaderboard');
      assert.equal(lb.status, 200);
      const bobRow = lb.json.leaderboard.find((r: any) => r.user_id === bob.userId);
      assert.equal(bobRow.total_points, 10);
      assert.equal(bobRow.rank, 1);

      // Locked over 2 must remain locked after restart
      const retry = await req(
        'POST',
        '/api/matches/demo/predictions',
        { innings: 1, over: 2, bucket: '11+' },
        bob.token
      );
      assert.equal(retry.status, 409);
    });

    await check('Submissions are rejected for completed matches', async () => {
      const db = getDb();
      db.prepare("UPDATE matches SET status = 'completed' WHERE id = 'demo'").run();

      const predState = await req('GET', '/api/matches/demo/predictions', undefined, alice.token);
      assert.equal(predState.status, 200);
      assert.equal(predState.json.next_open_over, null);
      assert.equal(predState.json.match_status, 'completed');

      const attempt = await req(
        'POST',
        '/api/matches/demo/predictions',
        { innings: 1, over: 3, bucket: '6-10' },
        alice.token
      );
      assert.equal(attempt.status, 409);
      assert.match(attempt.json.error, /not currently accepting/i);
    });

    await check('Database UNIQUE constraint prevents duplicate predictions even bypassing the API', () => {
      const db = getDb();
      assert.throws(() => {
        db.prepare(
          `INSERT INTO predictions (id, user_id, match_id, cycle_number, innings, over_number, bucket, status)
           VALUES ('dup-direct', ?, 'demo', 1, 1, 2, '0-5', 'pending')`
        ).run(bob.userId);
      }, /UNIQUE/i);
    });
  } finally {
    demoSimulator.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.pass).length;
  const failed = results.length - passed;
  console.log(`\nM4 Summary: ${passed}/${results.length} passed, ${failed} failed.`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
