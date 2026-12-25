import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  CAFE60_DATASET,
  ClimateError,
  createClimateService,
  parseCafe60Filename,
  parseListObjectsV2Xml,
} from '../server/climate.ts';
import { apiRouter } from '../server/routes.ts';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL: ${name}`);
    console.error(err);
  }
}

const SAMPLE_ROOT_XML = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>cafe60-reanalysis-dataset-aws-open-data</Name>
  <Prefix></Prefix>
  <KeyCount>3</KeyCount>
  <MaxKeys>50</MaxKeys>
  <Delimiter>/</Delimiter>
  <IsTruncated>false</IsTruncated>
  <Contents>
    <Key>index.html</Key>
    <LastModified>2021-07-07T03:47:44.000Z</LastModified>
    <ETag>&quot;3f2f357d77698f9cf7b76dd8e70c3cc4&quot;</ETag>
    <Size>31603</Size>
    <StorageClass>STANDARD</StorageClass>
  </Contents>
  <CommonPrefixes><Prefix>atmos_hybrid/</Prefix></CommonPrefixes>
  <CommonPrefixes><Prefix>land/</Prefix></CommonPrefixes>
</ListBucketResult>`;

const SAMPLE_LAND_XML = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>cafe60-reanalysis-dataset-aws-open-data</Name>
  <Prefix>land/</Prefix>
  <NextContinuationToken>TOKEN_PAGE_2</NextContinuationToken>
  <KeyCount>2</KeyCount>
  <MaxKeys>2</MaxKeys>
  <IsTruncated>true</IsTruncated>
  <Contents>
    <Key>land/albedo.land.month.CAFE60.19600101-19600131.nc</Key>
    <LastModified>2021-06-10T05:08:44.000Z</LastModified>
    <ETag>&quot;abc123&quot;</ETag>
    <Size>1367371</Size>
    <StorageClass>INTELLIGENT_TIERING</StorageClass>
  </Contents>
  <Contents>
    <Key>land/notes &amp; info.txt</Key>
    <LastModified>2021-06-11T00:00:00.000Z</LastModified>
    <ETag>&quot;def456&quot;</ETag>
    <Size>2048</Size>
    <StorageClass>STANDARD</StorageClass>
  </Contents>
</ListBucketResult>`;

const EMPTY_XML = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>cafe60-reanalysis-dataset-aws-open-data</Name>
  <Prefix>empty/</Prefix>
  <KeyCount>0</KeyCount>
  <MaxKeys>50</MaxKeys>
  <IsTruncated>false</IsTruncated>
</ListBucketResult>`;

const ACCESS_DENIED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Error>
  <Code>AccessDenied</Code>
  <Message>Access Denied</Message>
  <RequestId>REQ_DENIED_1</RequestId>
</Error>`;

function xmlResponse(body: string, status = 200, requestId = 'REQ_TEST_1'): Response {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'application/xml',
      'x-amz-request-id': requestId,
    },
  });
}

async function run() {
  console.log('--- Running MOCKED Climate S3 unit tests ---');

  await test('1. Successful anonymous S3 status check (no auth headers sent)', async () => {
    let capturedUrl = '';
    let capturedHeaders: HeadersInit | undefined;
    const service = createClimateService({
      fetchImpl: async (input, init) => {
        capturedUrl = String(input);
        capturedHeaders = init?.headers;
        return xmlResponse(SAMPLE_ROOT_XML, 200, 'REQ_ROOT');
      },
    });

    const status = await service.getStatus(false);
    assert.equal(status.connected, true);
    assert.equal(status.status, 'connected');
    assert.equal(status.list_objects_permitted, true);
    assert.equal(status.anonymous_access, true);
    assert.equal(status.credentials_required, false);
    assert.equal(status.http_status, 200);
    assert.equal(status.request_id, 'REQ_ROOT');
    assert.deepEqual(status.top_level_prefixes, ['atmos_hybrid/', 'land/']);
    assert.equal(status.root_objects_count, 1);
    assert.ok(capturedUrl.startsWith(CAFE60_DATASET.endpoint));
    assert.ok(capturedUrl.includes('list-type=2'));
    assert.ok(capturedUrl.includes('delimiter=%2F'));
    const headerKeys = Object.keys(new Headers(capturedHeaders));
    assert.ok(!headerKeys.includes('authorization'));
    assert.ok(!headerKeys.includes('x-amz-security-token'));
  });

  await test('2. Successful object listing with CAFE60 filename parsing & XML entity decoding', async () => {
    const service = createClimateService({
      fetchImpl: async () => xmlResponse(SAMPLE_LAND_XML, 200, 'REQ_LAND'),
    });

    const res = await service.listObjects({ prefix: 'land/', limit: '2' });
    assert.equal(res.bucket, CAFE60_DATASET.bucket);
    assert.equal(res.is_truncated, true);
    assert.equal(res.next_continuation_token, 'TOKEN_PAGE_2');
    assert.equal(res.objects.length, 2);

    const nc = res.objects[0];
    assert.equal(nc.key, 'land/albedo.land.month.CAFE60.19600101-19600131.nc');
    assert.equal(nc.format, 'NetCDF');
    assert.equal(nc.size, 1367371);
    assert.equal(nc.etag, 'abc123');
    assert.deepEqual(nc.parsed_metadata, {
      variable: 'albedo',
      domain: 'land',
      frequency: 'month',
      time_coverage_start: '1960-01-01',
      time_coverage_end: '1960-01-31',
    });
    assert.equal(
      nc.download_url,
      `${CAFE60_DATASET.endpoint}land/albedo.land.month.CAFE60.19600101-19600131.nc`
    );

    const txt = res.objects[1];
    assert.equal(txt.key, 'land/notes & info.txt');
    assert.equal(txt.format, 'Text');
    assert.equal(txt.parsed_metadata, null);
    assert.equal(parseCafe60Filename('index.html'), null);
  });

  await test('3. S3 403 AccessDenied handled safely in both listObjects and getStatus', async () => {
    const service = createClimateService({
      fetchImpl: async () => xmlResponse(ACCESS_DENIED_XML, 403, 'REQ_DENIED_1'),
    });

    await assert.rejects(
      () => service.listObjects({ limit: '10' }),
      (err: unknown) =>
        err instanceof ClimateError &&
        err.code === 'access_denied' &&
        err.httpStatus === 502 &&
        err.s3HttpStatus === 403
    );

    const status = await service.getStatus(true);
    assert.equal(status.connected, false);
    assert.equal(status.status, 'access_denied');
    assert.equal(status.list_objects_permitted, false);
    assert.equal(status.http_status, 403);
    assert.ok(status.error?.includes('Access Denied'));
  });

  await test('4. S3 timeout handled gracefully with 504 timeout error', async () => {
    const service = createClimateService({
      timeoutMs: 40,
      fetchImpl: async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const abortErr = new Error('aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
        }),
    });

    await assert.rejects(
      () => service.listObjects({ limit: '10' }),
      (err: unknown) =>
        err instanceof ClimateError && err.code === 'timeout' && err.httpStatus === 504
    );

    const status = await service.getStatus(true);
    assert.equal(status.connected, false);
    assert.equal(status.status, 'timeout');
  });

  await test('5. Invalid query parameters rejected with HTTP 400 (no SSRF / open proxy)', async () => {
    let calls = 0;
    const service = createClimateService({
      fetchImpl: async () => {
        calls += 1;
        return xmlResponse(SAMPLE_ROOT_XML);
      },
    });

    const invalidCases: Array<Record<string, unknown>> = [
      { limit: '0' },
      { limit: '-5' },
      { limit: '101' },
      { limit: 'abc' },
      { limit: '12.5' },
      { limit: ['10', '20'] },
      { prefix: '../secret/' },
      { prefix: '/leading-slash/' },
      { prefix: 'https://evil.example.com/' },
      { prefix: 'a\\b' },
      { delimiter: '?' },
      { continuationToken: 'bad\ntoken' },
    ];

    for (const query of invalidCases) {
      await assert.rejects(
        () => service.listObjects(query),
        (err: unknown) =>
          err instanceof ClimateError &&
          err.code === 'invalid_parameter' &&
          err.httpStatus === 400,
        `Expected 400 for query ${JSON.stringify(query)}`
      );
    }
    assert.equal(calls, 0);
  });

  await test('6. Empty object listing returns empty array cleanly', async () => {
    const service = createClimateService({
      fetchImpl: async () => xmlResponse(EMPTY_XML),
    });
    const res = await service.listObjects({ prefix: 'empty/', limit: '50' });
    assert.equal(res.objects.length, 0);
    assert.equal(res.common_prefixes.length, 0);
    assert.equal(res.key_count, 0);
    assert.equal(res.is_truncated, false);
    assert.equal(res.next_continuation_token, null);
  });

  await test('7. Cache behavior: hit, refresh bypass, and TTL expiry', async () => {
    let currentTime = 1_700_000_000_000;
    let fetchCount = 0;
    const service = createClimateService({
      now: () => currentTime,
      objectsCacheTtlMs: 60_000,
      statusCacheTtlMs: 60_000,
      fetchImpl: async () => {
        fetchCount += 1;
        return xmlResponse(SAMPLE_LAND_XML);
      },
    });

    const first = await service.listObjects({ prefix: 'land/', limit: '2' });
    assert.equal(first.cached, false);
    assert.equal(fetchCount, 1);

    const second = await service.listObjects({ prefix: 'land/', limit: '2' });
    assert.equal(second.cached, true);
    assert.equal(fetchCount, 1);

    const refreshed = await service.listObjects({ prefix: 'land/', limit: '2', refresh: '1' });
    assert.equal(refreshed.cached, false);
    assert.equal(fetchCount, 2);

    currentTime += 61_000;
    const afterExpiry = await service.listObjects({ prefix: 'land/', limit: '2' });
    assert.equal(afterExpiry.cached, false);
    assert.equal(fetchCount, 3);
  });

  await test('8. Network failure yields unavailable status while dataset attribution stays honest', async () => {
    const service = createClimateService({
      fetchImpl: async () => {
        throw new TypeError('fetch failed');
      },
    });

    const dataset = await service.getDataset(true);
    assert.equal(dataset.dataset.bucket, CAFE60_DATASET.bucket);
    assert.equal(dataset.prefixes_retrieved_from_s3, false);
    assert.equal(dataset.live_s3_status, 'unavailable');
    assert.deepEqual(dataset.top_level_prefixes, []);
    assert.ok(dataset.live_s3_error);
  });

  await test('9. Malformed non-S3 XML response rejected safely', async () => {
    assert.throws(
      () => parseListObjectsV2Xml('<html>not xml bucket listing</html>'),
      (err: unknown) => err instanceof ClimateError && err.code === 'invalid_response'
    );
  });

  await test('10. Express climate routes return valid JSON errors and never affect /api/health', async () => {
    const app = express();
    app.use('/api', apiRouter);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const healthRes = await fetch(`${base}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as { status: string };
      assert.equal(healthJson.status, 'ok');

      const badLimit = await fetch(`${base}/api/climate/objects?limit=999`);
      assert.equal(badLimit.status, 400);
      const badLimitJson = (await badLimit.json()) as { code: string };
      assert.equal(badLimitJson.code, 'invalid_parameter');

      const badPrefix = await fetch(`${base}/api/climate/objects?prefix=https://example.com`);
      assert.equal(badPrefix.status, 400);
      const badPrefixJson = (await badPrefix.json()) as { code: string };
      assert.equal(badPrefixJson.code, 'invalid_parameter');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  console.log(`\nClimate unit test summary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
