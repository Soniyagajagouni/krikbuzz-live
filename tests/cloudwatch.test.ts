import assert from 'node:assert/strict';
import {
  CreateLogGroupCommand,
  CreateLogStreamCommand,
  PutLogEventsCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import {
  createCloudWatchLogger,
  sanitizeForLog,
  scrubSensitiveText,
} from '../server/cloudwatch.ts';

function makeSilentConsole() {
  const logs: string[] = [];
  const warns: string[] = [];
  const errors: string[] = [];
  return {
    logs,
    warns,
    errors,
    sink: {
      log: (msg?: unknown) => logs.push(String(msg ?? '')),
      warn: (msg?: unknown) => warns.push(String(msg ?? '')),
      error: (msg?: unknown) => errors.push(String(msg ?? '')),
    },
  };
}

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

  await check('Disables gracefully with local warning when AWS env vars are missing', async () => {
    const capture = makeSilentConsole();
    let clientCreated = false;
    const cw = createCloudWatchLogger({
      config: {
        accessKeyId: '',
        secretAccessKey: '',
        region: 'us-east-1',
        logGroup: '',
      },
      clientFactory: () => {
        clientCreated = true;
        return { send: async () => ({}) };
      },
      consoleSink: capture.sink,
    });

    assert.equal(clientCreated, false);
    assert.equal(cw.getStatus().enabled, false);
    assert.ok(capture.warns.some((w) => w.includes('AWS_ACCESS_KEY_ID')));
    assert.ok(capture.warns.some((w) => w.includes('AWS_SECRET_ACCESS_KEY')));
    assert.ok(capture.warns.some((w) => w.includes('AWS_LOG_GROUP')));

    // Logging must continue locally without throwing
    cw.info('local_only_event', { ok: true });
    await cw.flush();
    await cw.shutdown();
    assert.equal(capture.logs.length, 1);
    assert.equal(JSON.parse(capture.logs[0]).event, 'local_only_event');
  });

  await check('Creates log group and stream, buffers and sends events sorted in batch', async () => {
    const capture = makeSilentConsole();
    const commands: unknown[] = [];
    let tick = 1_700_000_000_000;

    const cw = createCloudWatchLogger({
      config: {
        accessKeyId: 'test-access-key-1234',
        secretAccessKey: 'test-secret-key-5678',
        region: 'ap-south-1',
        logGroup: '/krikbuzz/live',
        batchSize: 10,
        flushIntervalMs: 60_000,
      },
      now: () => {
        tick += 5;
        return tick;
      },
      clientFactory: () => ({
        send: async (cmd) => {
          commands.push(cmd);
          if (cmd instanceof PutLogEventsCommand) {
            return { nextSequenceToken: 'tok-2' };
          }
          return {};
        },
      }),
      consoleSink: capture.sink,
    });

    cw.info('server_started', { port: 3000 });
    cw.warn('cors_origin_denied', { origin: 'https://bad.example' });
    cw.error('server_unhandled_error', { error: new Error('Boom') });

    // Still buffered before flush (batchSize = 10)
    assert.equal(commands.length, 0);
    assert.equal(cw.getStatus().buffered_events, 3);

    await cw.flush();

    assert.equal(cw.getStatus().buffered_events, 0);
    assert.equal(commands.length, 3);
    assert.ok(commands[0] instanceof CreateLogGroupCommand);
    assert.ok(commands[1] instanceof CreateLogStreamCommand);
    assert.ok(commands[2] instanceof PutLogEventsCommand);

    const put = commands[2] as PutLogEventsCommand;
    assert.equal(put.input.logGroupName, '/krikbuzz/live');
    assert.equal(put.input.logEvents?.length, 3);
    const ts = put.input.logEvents!.map((e) => e.timestamp ?? 0);
    assert.ok(ts[0] <= ts[1] && ts[1] <= ts[2], 'events must be ascending by timestamp');

    const firstPayload = JSON.parse(put.input.logEvents![0].message!);
    assert.equal(firstPayload.event, 'server_started');
    assert.equal(firstPayload.level, 'info');

    const errorPayload = JSON.parse(put.input.logEvents![2].message!);
    assert.equal(errorPayload.level, 'error');
    assert.equal(errorPayload.error.message, 'Boom');

    await cw.shutdown();
  });

  await check('Handles existing log group/stream and AccessDenied on create safely', async () => {
    const capture = makeSilentConsole();
    let putCount = 0;

    const cw = createCloudWatchLogger({
      config: {
        accessKeyId: 'test-access-key-1234',
        secretAccessKey: 'test-secret-key-5678',
        region: 'ap-south-1',
        logGroup: '/krikbuzz/existing',
        batchSize: 5,
        flushIntervalMs: 60_000,
      },
      clientFactory: () => ({
        send: async (cmd) => {
          if (cmd instanceof CreateLogGroupCommand) {
            const err = new Error('Log group exists');
            err.name = 'ResourceAlreadyExistsException';
            throw err;
          }
          if (cmd instanceof CreateLogStreamCommand) {
            const err = new Error('Not allowed to create stream');
            err.name = 'AccessDeniedException';
            throw err;
          }
          if (cmd instanceof PutLogEventsCommand) {
            putCount += 1;
            return { nextSequenceToken: 'next' };
          }
          return {};
        },
      }),
      consoleSink: capture.sink,
    });

    cw.info('match_event', { seq: 1 });
    await cw.flush();
    assert.equal(putCount, 1);
    assert.equal(cw.getStatus().enabled, true);
    assert.ok(capture.warns.some((w) => w.includes('Insufficient permission to create log stream')));
    await cw.shutdown();
  });

  await check('Disables cleanly on invalid AWS credentials without crashing the app', async () => {
    const capture = makeSilentConsole();

    const cw = createCloudWatchLogger({
      config: {
        accessKeyId: 'invalid-key',
        secretAccessKey: 'invalid-secret',
        region: 'us-east-1',
        logGroup: '/krikbuzz/live',
        batchSize: 10,
        flushIntervalMs: 60_000,
      },
      clientFactory: () => ({
        send: async () => {
          const err = new Error('The security token included in the request is invalid.');
          err.name = 'UnrecognizedClientException';
          throw err;
        },
      }),
      consoleSink: capture.sink,
    });

    cw.info('before_auth_fail', {});
    await cw.flush();

    assert.equal(cw.getStatus().enabled, false);
    assert.equal(cw.getStatus().buffered_events, 0);
    assert.ok(capture.warns.some((w) => w.includes('Invalid AWS credentials')));
    // App continues logging locally without throwing
    cw.info('after_auth_fail', {});
    await cw.flush();
    await cw.shutdown();
  });

  await check('Retries ResourceNotFoundException by recreating group and stream once', async () => {
    const capture = makeSilentConsole();
    let putAttempts = 0;
    let createStreamCalls = 0;

    const cw = createCloudWatchLogger({
      config: {
        accessKeyId: 'test-access-key-1234',
        secretAccessKey: 'test-secret-key-5678',
        region: 'ap-south-1',
        logGroup: '/krikbuzz/retry',
        batchSize: 10,
        flushIntervalMs: 60_000,
      },
      clientFactory: () => ({
        send: async (cmd) => {
          if (cmd instanceof CreateLogStreamCommand) {
            createStreamCalls += 1;
            return {};
          }
          if (cmd instanceof PutLogEventsCommand) {
            putAttempts += 1;
            if (putAttempts === 1) {
              const err = new Error('Stream vanished');
              err.name = 'ResourceNotFoundException';
              throw err;
            }
            return { nextSequenceToken: 'tok' };
          }
          return {};
        },
      }),
      consoleSink: capture.sink,
    });

    cw.info('retry_event', {});
    await cw.flush();
    assert.equal(putAttempts, 2);
    assert.equal(createStreamCalls, 2);
    await cw.shutdown();
  });

  await check('Flushes buffered events automatically on shutdown', async () => {
    const capture = makeSilentConsole();
    let sentEvents = 0;

    const cw = createCloudWatchLogger({
      config: {
        accessKeyId: 'test-access-key-1234',
        secretAccessKey: 'test-secret-key-5678',
        region: 'us-east-1',
        logGroup: '/krikbuzz/shutdown',
        batchSize: 100,
        flushIntervalMs: 60_000,
      },
      clientFactory: () => ({
        send: async (cmd) => {
          if (cmd instanceof PutLogEventsCommand) {
            sentEvents += cmd.input.logEvents?.length ?? 0;
          }
          return {};
        },
      }),
      consoleSink: capture.sink,
    });

    cw.info('evt_1');
    cw.info('evt_2');
    assert.equal(sentEvents, 0);
    await cw.shutdown();
    assert.equal(sentEvents, 2);
  });

  await check('Redacts secrets, tokens, passwords, AWS keys, and handles circular objects', async () => {
    const circular: Record<string, unknown> = {
      ok: 'visible',
      password: 'MySuperSecretPassword!',
      authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signaturepart',
      aws_secret_access_key: 'very-secret-aws-value',
      nested: {
        apiKey: 'gsk_1234567890abcdefghij',
        note: 'token was Bearer abcdefghijkl12345 and key AKIAIOSFODNN7EXAMPLE',
      },
    };
    circular.self = circular;

    const clean = sanitizeForLog(circular) as Record<string, any>;
    assert.equal(clean.ok, 'visible');
    assert.equal(clean.password, '[REDACTED]');
    assert.equal(clean.authorization, '[REDACTED]');
    assert.equal(clean.aws_secret_access_key, '[REDACTED]');
    assert.equal(clean.nested.apiKey, '[REDACTED]');
    assert.ok(!clean.nested.note.includes('abcdefghijkl12345'));
    assert.ok(!clean.nested.note.includes('AKIAIOSFODNN7EXAMPLE'));
    assert.equal(clean.self, '[Circular]');

    const scrubbed = scrubSensitiveText('Authorization: Bearer super_secret_token_99999');
    assert.ok(!scrubbed.includes('super_secret_token_99999'));
  });

  await check('Splits oversized batches to stay within CloudWatch byte limits', async () => {
    const capture = makeSilentConsole();
    const putBatches: number[] = [];

    const cw = createCloudWatchLogger({
      config: {
        accessKeyId: 'test-access-key-1234',
        secretAccessKey: 'test-secret-key-5678',
        region: 'us-east-1',
        logGroup: '/krikbuzz/batches',
        batchSize: 50,
        maxBatchBytes: 2048,
        flushIntervalMs: 60_000,
      },
      clientFactory: () => ({
        send: async (cmd) => {
          if (cmd instanceof PutLogEventsCommand) {
            putBatches.push(cmd.input.logEvents?.length ?? 0);
          }
          return {};
        },
      }),
      consoleSink: capture.sink,
    });

    for (let i = 0; i < 6; i += 1) {
      cw.info('bulk_event', { payload: 'x'.repeat(600), idx: i });
    }
    await cw.flush();
    assert.ok(putBatches.length >= 2, `expected multiple batches, got ${putBatches.length}`);
    assert.equal(
      putBatches.reduce((sum, n) => sum + n, 0),
      6
    );
    await cw.shutdown();
  });

  const passed = results.filter((r) => r.pass).length;
  const failed = results.length - passed;
  console.log(`\nCloudWatch Summary: ${passed}/${results.length} passed, ${failed} failed.`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
