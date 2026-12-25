import assert from 'node:assert/strict';
import { CAFE60_DATASET, createClimateService } from '../server/climate.ts';

async function runLiveS3IntegrationTest() {
  console.log('=== REAL AWS S3 INTEGRATION TEST (NO MOCKS, NO CREDENTIALS) ===');
  console.log(`Endpoint: ${CAFE60_DATASET.endpoint}`);
  console.log(`Bucket:   ${CAFE60_DATASET.bucket}`);
  console.log(`Region:   ${CAFE60_DATASET.region}\n`);

  const service = createClimateService({ timeoutMs: 15_000 });

  const status = await service.getStatus(true);
  console.log('1) Status check:', JSON.stringify(status, null, 2));
  assert.equal(status.connected, true, `Expected live S3 connection, got error: ${status.error}`);
  assert.equal(status.list_objects_permitted, true);
  assert.equal(status.http_status, 200);
  assert.ok(status.top_level_prefixes.length > 0, 'Expected at least one top-level prefix');

  const rootObjects = await service.listObjects({ limit: '5', refresh: '1' });
  console.log(
    '\n2) Unfiltered root ListObjectsV2 (limit=5):',
    JSON.stringify(
      {
        http_status: rootObjects.http_status,
        request_id: rootObjects.request_id,
        latency_ms: rootObjects.latency_ms,
        key_count: rootObjects.key_count,
        is_truncated: rootObjects.is_truncated,
        sample_objects: rootObjects.objects.map((o) => ({
          key: o.key,
          size: o.size,
          last_modified: o.last_modified,
          format: o.format,
          storage_class: o.storage_class,
          parsed_metadata: o.parsed_metadata,
        })),
      },
      null,
      2
    )
  );
  assert.equal(rootObjects.http_status, 200);
  assert.ok(rootObjects.objects.length > 0, 'Expected real S3 objects');

  const landObjects = await service.listObjects({ prefix: 'land/', limit: '5', refresh: '1' });
  console.log(
    '\n3) Prefix ListObjectsV2 (prefix=land/, limit=5):',
    JSON.stringify(
      {
        http_status: landObjects.http_status,
        request_id: landObjects.request_id,
        latency_ms: landObjects.latency_ms,
        key_count: landObjects.key_count,
        is_truncated: landObjects.is_truncated,
        sample_objects: landObjects.objects.map((o) => ({
          key: o.key,
          size: o.size,
          last_modified: o.last_modified,
          format: o.format,
          storage_class: o.storage_class,
          parsed_metadata: o.parsed_metadata,
        })),
      },
      null,
      2
    )
  );
  assert.equal(landObjects.http_status, 200);
  assert.ok(landObjects.objects.length > 0, 'Expected real objects under land/');
  assert.equal(landObjects.objects[0].format, 'NetCDF');

  console.log('\nPASS: Real anonymous Amazon S3 integration verified.');
}

runLiveS3IntegrationTest().catch((err) => {
  console.error('FAIL: Real AWS S3 integration test failed:', err);
  process.exit(1);
});
