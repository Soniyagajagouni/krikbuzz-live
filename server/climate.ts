import { logger } from './cloudwatch.ts';

export const CAFE60_DATASET = {
  id: 'csiro-cafe60',
  name: 'CAFE60 Reanalysis',
  provider: 'AWS Open Data Registry',
  organization: 'CSIRO (Commonwealth Scientific and Industrial Research Organisation)',
  bucket: 'cafe60-reanalysis-dataset-aws-open-data',
  region: 'ap-southeast-2',
  arn: 'arn:aws:s3:::cafe60-reanalysis-dataset-aws-open-data',
  s3_uri: 's3://cafe60-reanalysis-dataset-aws-open-data/',
  endpoint: 'https://cafe60-reanalysis-dataset-aws-open-data.s3.ap-southeast-2.amazonaws.com/',
  cli_command: 'aws s3 ls --no-sign-request s3://cafe60-reanalysis-dataset-aws-open-data/',
  official_dataset_url: 'https://registry.opendata.aws/csiro-cafe60/',
  documentation_url: 'https://data.csiro.au/dap/ws/v2/collections/49803/support/4029',
  published_coverage: '1960 to present (published dataset description)',
  update_frequency: 'Approximately six-monthly',
  license: 'Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0)',
  license_url: 'https://creativecommons.org/licenses/by-sa/4.0/',
  access_mode: 'anonymous_public_https',
  credentials_required: false,
  scientific_note:
    'CAFE60 is a historical global climate reanalysis dataset. It is NOT a live weather API and does not represent current weather or match-day conditions at any cricket venue.',
} as const;

export const DEFAULT_OBJECTS_LIMIT = 50;
export const MAX_OBJECTS_LIMIT = 100;
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_OBJECTS_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_STATUS_CACHE_TTL_MS = 60 * 1000;
const MAX_CACHE_ENTRIES = 50;
const MAX_XML_BYTES = 2 * 1024 * 1024;
const MAX_PREFIX_LENGTH = 120;
const MAX_CONTINUATION_TOKEN_LENGTH = 1024;

export type ClimateErrorCode =
  | 'invalid_parameter'
  | 'access_denied'
  | 'timeout'
  | 'unavailable'
  | 'invalid_response';

export class ClimateError extends Error {
  readonly code: ClimateErrorCode;
  readonly httpStatus: number;
  readonly s3HttpStatus: number | null;
  readonly requestId: string | null;

  constructor(
    message: string,
    code: ClimateErrorCode,
    httpStatus: number,
    options?: { s3HttpStatus?: number | null; requestId?: string | null }
  ) {
    super(message);
    this.name = 'ClimateError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.s3HttpStatus = options?.s3HttpStatus ?? null;
    this.requestId = options?.requestId ?? null;
  }
}

export interface ParsedCafe60Metadata {
  variable: string;
  domain: string;
  frequency: string;
  time_coverage_start: string;
  time_coverage_end: string;
}

export interface ClimateObject {
  key: string;
  filename: string;
  size: number;
  last_modified: string | null;
  etag: string | null;
  storage_class: string | null;
  format: string;
  extension: string | null;
  download_url: string;
  parsed_metadata: ParsedCafe60Metadata | null;
}

export interface ClimateObjectsResponse {
  bucket: string;
  region: string;
  endpoint: string;
  s3_uri: string;
  operation: 'ListObjectsV2';
  anonymous_access: true;
  prefix: string;
  delimiter: string | null;
  limit: number;
  key_count: number;
  is_truncated: boolean;
  next_continuation_token: string | null;
  common_prefixes: string[];
  objects: ClimateObject[];
  cached: boolean;
  fetched_at: string;
  latency_ms: number;
  http_status: number;
  request_id: string | null;
  scientific_note: string;
}

export type ClimateConnectionStatus = 'connected' | 'access_denied' | 'timeout' | 'unavailable';

export interface ClimateStatusResponse {
  connected: boolean;
  status: ClimateConnectionStatus;
  list_objects_permitted: boolean;
  anonymous_access: true;
  credentials_required: false;
  bucket: string;
  region: string;
  s3_uri: string;
  endpoint: string;
  operation: 'ListObjectsV2';
  http_status: number | null;
  request_id: string | null;
  latency_ms: number;
  top_level_prefixes: string[];
  root_objects_count: number;
  cached: boolean;
  checked_at: string;
  error: string | null;
}

export interface ClimateDatasetResponse {
  dataset: typeof CAFE60_DATASET;
  top_level_prefixes: string[];
  prefixes_retrieved_from_s3: boolean;
  live_s3_status: ClimateConnectionStatus;
  live_s3_checked_at: string;
  live_s3_error: string | null;
  live_s3_cached: boolean;
  aws_operations_used: string[];
  ownership_note: string;
}

export interface ClimateServiceOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  objectsCacheTtlMs?: number;
  statusCacheTtlMs?: number;
  now?: () => number;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

interface ValidatedListParams {
  limit: number;
  prefix: string;
  delimiter: string | null;
  continuationToken: string | null;
  refresh: boolean;
}

function decodeXmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_match, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        if (entity.startsWith('#x')) {
          const code = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
        }
        if (entity.startsWith('#')) {
          const code = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
        }
        return '';
      }
    }
  });
}

function extractTagText(xml: string, tagName: string): string | null {
  const re = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`);
  const match = re.exec(xml);
  if (!match) return null;
  return decodeXmlEntities(match[1].trim());
}

function extractAllBlocks(xml: string, tagName: string): string[] {
  const re = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, 'g');
  const results: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    results.push(match[1]);
  }
  return results;
}

function formatIsoDateFromCompact(compact: string): string | null {
  if (!/^\d{8}$/.test(compact)) return null;
  const year = Number.parseInt(compact.slice(0, 4), 10);
  const month = Number.parseInt(compact.slice(4, 6), 10);
  const day = Number.parseInt(compact.slice(6, 8), 10);
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 1800 || year > 2200) {
    return null;
  }
  return `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`;
}

export function parseCafe60Filename(filename: string): ParsedCafe60Metadata | null {
  // Matches real CAFE60 object keys observed in the bucket, e.g.:
  // DELP.atmos_hybrid.daily.CAFE60.19600101-19600131.nc
  // albedo.land.month.CAFE60.19600101-19600131.nc
  const match = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.CAFE60\.(\d{8})-(\d{8})\.nc$/i.exec(
    filename
  );
  if (!match) return null;
  const start = formatIsoDateFromCompact(match[4]);
  const end = formatIsoDateFromCompact(match[5]);
  if (!start || !end) return null;
  return {
    variable: match[1],
    domain: match[2],
    frequency: match[3],
    time_coverage_start: start,
    time_coverage_end: end,
  };
}

function detectFileFormat(filename: string): { format: string; extension: string | null } {
  const dotIdx = filename.lastIndexOf('.');
  if (dotIdx === -1 || dotIdx === filename.length - 1) {
    return { format: 'Unknown', extension: null };
  }
  const ext = filename.slice(dotIdx).toLowerCase();
  switch (ext) {
    case '.nc':
    case '.nc4':
    case '.cdf':
      return { format: 'NetCDF', extension: ext };
    case '.html':
    case '.htm':
      return { format: 'HTML', extension: ext };
    case '.json':
      return { format: 'JSON', extension: ext };
    case '.csv':
      return { format: 'CSV', extension: ext };
    case '.txt':
    case '.md':
      return { format: 'Text', extension: ext };
    case '.xml':
      return { format: 'XML', extension: ext };
    case '.zarr':
      return { format: 'Zarr', extension: ext };
    default:
      return { format: ext.slice(1).toUpperCase(), extension: ext };
  }
}

function buildSafeObjectUrl(key: string): string {
  const encodedPath = key
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${CAFE60_DATASET.endpoint}${encodedPath}`;
}

export function parseListObjectsV2Xml(xml: string): {
  name: string | null;
  prefix: string;
  keyCount: number;
  isTruncated: boolean;
  nextContinuationToken: string | null;
  commonPrefixes: string[];
  objects: ClimateObject[];
} {
  if (!xml.includes('<ListBucketResult')) {
    throw new ClimateError(
      'Unexpected response format received from Amazon S3.',
      'invalid_response',
      502
    );
  }

  const name = extractTagText(xml, 'Name');
  const prefix = extractTagText(xml, 'Prefix') ?? '';
  const keyCountRaw = extractTagText(xml, 'KeyCount');
  const isTruncatedRaw = extractTagText(xml, 'IsTruncated');
  const nextContinuationToken = extractTagText(xml, 'NextContinuationToken');

  const commonPrefixBlocks = extractAllBlocks(xml, 'CommonPrefixes');
  const commonPrefixes = commonPrefixBlocks
    .map((block) => extractTagText(block, 'Prefix'))
    .filter((value): value is string => Boolean(value));

  const contentBlocks = extractAllBlocks(xml, 'Contents');
  const objects: ClimateObject[] = [];
  for (const block of contentBlocks) {
    const key = extractTagText(block, 'Key');
    if (!key) continue;
    const sizeRaw = extractTagText(block, 'Size');
    const size = sizeRaw && /^\d+$/.test(sizeRaw) ? Number.parseInt(sizeRaw, 10) : 0;
    const lastModified = extractTagText(block, 'LastModified');
    const etagRaw = extractTagText(block, 'ETag');
    const etag = etagRaw ? etagRaw.replace(/^"|"$/g, '') : null;
    const storageClass = extractTagText(block, 'StorageClass');
    const filename = key.split('/').pop() || key;
    const { format, extension } = detectFileFormat(filename);

    objects.push({
      key,
      filename,
      size: Number.isSafeInteger(size) && size >= 0 ? size : 0,
      last_modified: lastModified,
      etag,
      storage_class: storageClass,
      format,
      extension,
      download_url: buildSafeObjectUrl(key),
      parsed_metadata: parseCafe60Filename(filename),
    });
  }

  const parsedKeyCount = keyCountRaw && /^\d+$/.test(keyCountRaw) ? Number.parseInt(keyCountRaw, 10) : null;

  return {
    name,
    prefix,
    keyCount: parsedKeyCount ?? objects.length + commonPrefixes.length,
    isTruncated: isTruncatedRaw === 'true',
    nextContinuationToken: isTruncatedRaw === 'true' ? nextContinuationToken : null,
    commonPrefixes,
    objects,
  };
}

function parseLimitParam(raw: unknown): number {
  if (raw === undefined || raw === '') return DEFAULT_OBJECTS_LIMIT;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new ClimateError(
      `Invalid "limit" parameter. Expected an integer between 1 and ${MAX_OBJECTS_LIMIT}.`,
      'invalid_parameter',
      400
    );
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_OBJECTS_LIMIT) {
    throw new ClimateError(
      `Invalid "limit" parameter. Expected an integer between 1 and ${MAX_OBJECTS_LIMIT}.`,
      'invalid_parameter',
      400
    );
  }
  return value;
}

function parsePrefixParam(raw: unknown): string {
  if (raw === undefined || raw === '') return '';
  if (typeof raw !== 'string') {
    throw new ClimateError('Invalid "prefix" parameter.', 'invalid_parameter', 400);
  }
  if (
    raw.length > MAX_PREFIX_LENGTH ||
    raw.startsWith('/') ||
    raw.includes('..') ||
    raw.includes('\\') ||
    raw.includes('://') ||
    !/^[A-Za-z0-9_./-]+$/.test(raw)
  ) {
    throw new ClimateError(
      'Invalid "prefix" parameter. Only relative S3 dataset prefixes are allowed.',
      'invalid_parameter',
      400
    );
  }
  return raw;
}

function parseDelimiterParam(raw: unknown): string | null {
  if (raw === undefined || raw === '') return null;
  if (raw === '/') return '/';
  throw new ClimateError('Invalid "delimiter" parameter. Only "/" is supported.', 'invalid_parameter', 400);
}

function parseContinuationTokenParam(raw: unknown): string | null {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new ClimateError('Invalid "continuationToken" parameter.', 'invalid_parameter', 400);
  }
  // Reject control characters and excessively long tokens
  if (raw.length > MAX_CONTINUATION_TOKEN_LENGTH || /[\u0000-\u001F\u007F]/.test(raw)) {
    throw new ClimateError('Invalid "continuationToken" parameter.', 'invalid_parameter', 400);
  }
  return raw;
}

function parseRefreshParam(raw: unknown): boolean {
  return raw === '1' || raw === 'true';
}

export function validateListParams(query: Record<string, unknown>): ValidatedListParams {
  return {
    limit: parseLimitParam(query.limit),
    prefix: parsePrefixParam(query.prefix),
    delimiter: parseDelimiterParam(query.delimiter),
    continuationToken: parseContinuationTokenParam(query.continuationToken),
    refresh: parseRefreshParam(query.refresh),
  };
}

async function readResponseTextBounded(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new ClimateError(
        'Amazon S3 response exceeded maximum allowed size.',
        'invalid_response',
        502,
        { s3HttpStatus: response.status, requestId: response.headers.get('x-amz-request-id') }
      );
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new ClimateError(
            'Amazon S3 response exceeded maximum allowed size.',
            'invalid_response',
            502,
            { s3HttpStatus: response.status, requestId: response.headers.get('x-amz-request-id') }
          );
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(combined);
}

export function createClimateService(options: ClimateServiceOptions = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const objectsCacheTtlMs = options.objectsCacheTtlMs ?? DEFAULT_OBJECTS_CACHE_TTL_MS;
  const statusCacheTtlMs = options.statusCacheTtlMs ?? DEFAULT_STATUS_CACHE_TTL_MS;
  const now = options.now ?? (() => Date.now());

  const objectsCache = new Map<string, CacheEntry<ClimateObjectsResponse>>();
  let statusCache: CacheEntry<ClimateStatusResponse> | null = null;

  function setObjectsCache(key: string, value: ClimateObjectsResponse) {
    if (objectsCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = objectsCache.keys().next().value;
      if (oldestKey !== undefined) {
        objectsCache.delete(oldestKey);
      }
    }
    objectsCache.set(key, {
      value,
      expiresAt: now() + objectsCacheTtlMs,
    });
  }

  async function fetchListObjectsV2(params: ValidatedListParams): Promise<ClimateObjectsResponse> {
    const cacheKey = JSON.stringify([
      params.prefix,
      params.delimiter,
      params.limit,
      params.continuationToken,
    ]);

    if (!params.refresh) {
      const cached = objectsCache.get(cacheKey);
      if (cached && cached.expiresAt > now()) {
        return { ...cached.value, cached: true };
      }
    }

    // Build URL strictly from the pinned CAFE60 regional S3 endpoint (never user-supplied host)
    const url = new URL(CAFE60_DATASET.endpoint);
    url.searchParams.set('list-type', '2');
    url.searchParams.set('max-keys', String(params.limit));
    if (params.prefix) {
      url.searchParams.set('prefix', params.prefix);
    }
    if (params.delimiter) {
      url.searchParams.set('delimiter', params.delimiter);
    }
    if (params.continuationToken) {
      url.searchParams.set('continuation-token', params.continuationToken);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = now();

    let response: Response;
    try {
      response = await fetchImpl(url.toString(), {
        method: 'GET',
        headers: {
          Accept: 'application/xml',
        },
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const latencyMs = Math.max(0, now() - startedAt);
      const isTimeout =
        (err instanceof Error && err.name === 'AbortError') ||
        (typeof err === 'object' && err !== null && (err as { name?: string }).name === 'TimeoutError');

      logger.warn('climate_s3_request_failed', {
        operation: 'ListObjectsV2',
        prefix: params.prefix,
        reason: isTimeout ? 'timeout' : 'network_error',
        latency_ms: latencyMs,
      });

      if (isTimeout) {
        throw new ClimateError(
          `Request to Amazon S3 timed out after ${timeoutMs} ms. Please try again.`,
          'timeout',
          504
        );
      }
      throw new ClimateError(
        'Unable to reach the public Amazon S3 bucket right now. Please try again later.',
        'unavailable',
        503
      );
    }

    const latencyMs = Math.max(0, now() - startedAt);
    const requestId = response.headers.get('x-amz-request-id');

    let xml: string;
    try {
      xml = await readResponseTextBounded(response, MAX_XML_BYTES);
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof ClimateError) throw err;
      throw new ClimateError(
        'Failed to read response from Amazon S3.',
        'unavailable',
        502,
        { s3HttpStatus: response.status, requestId }
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const s3Code = extractTagText(xml, 'Code');
      const s3Message = extractTagText(xml, 'Message');

      logger.warn('climate_s3_error_response', {
        operation: 'ListObjectsV2',
        prefix: params.prefix,
        http_status: response.status,
        s3_code: s3Code,
        request_id: requestId,
        latency_ms: latencyMs,
      });

      if (response.status === 403 || s3Code === 'AccessDenied') {
        throw new ClimateError(
          s3Message
            ? `Anonymous access denied by Amazon S3: ${s3Message}`
            : 'Anonymous listing access was denied by the Amazon S3 bucket.',
          'access_denied',
          502,
          { s3HttpStatus: response.status, requestId }
        );
      }

      if (response.status === 400 && s3Code === 'InvalidToken') {
        throw new ClimateError(
          'Invalid pagination continuation token.',
          'invalid_parameter',
          400,
          { s3HttpStatus: response.status, requestId }
        );
      }

      throw new ClimateError(
        s3Message
          ? `Amazon S3 returned HTTP ${response.status}: ${s3Message}`
          : `Amazon S3 returned HTTP ${response.status}.`,
        'unavailable',
        502,
        { s3HttpStatus: response.status, requestId }
      );
    }

    const parsed = parseListObjectsV2Xml(xml);
    const result: ClimateObjectsResponse = {
      bucket: CAFE60_DATASET.bucket,
      region: CAFE60_DATASET.region,
      endpoint: CAFE60_DATASET.endpoint,
      s3_uri: CAFE60_DATASET.s3_uri,
      operation: 'ListObjectsV2',
      anonymous_access: true,
      prefix: parsed.prefix || params.prefix,
      delimiter: params.delimiter,
      limit: params.limit,
      key_count: parsed.keyCount,
      is_truncated: parsed.isTruncated,
      next_continuation_token: parsed.nextContinuationToken,
      common_prefixes: parsed.commonPrefixes,
      objects: parsed.objects,
      cached: false,
      fetched_at: new Date(now()).toISOString(),
      latency_ms: latencyMs,
      http_status: response.status,
      request_id: requestId,
      scientific_note: CAFE60_DATASET.scientific_note,
    };

    setObjectsCache(cacheKey, result);
    logger.info('climate_s3_listed', {
      operation: 'ListObjectsV2',
      prefix: result.prefix,
      object_count: result.objects.length,
      prefix_count: result.common_prefixes.length,
      http_status: response.status,
      request_id: requestId,
      latency_ms: latencyMs,
    });

    return result;
  }

  async function listObjects(query: Record<string, unknown>): Promise<ClimateObjectsResponse> {
    const validated = validateListParams(query);
    return fetchListObjectsV2(validated);
  }

  async function getStatus(refresh = false): Promise<ClimateStatusResponse> {
    if (!refresh && statusCache && statusCache.expiresAt > now()) {
      return { ...statusCache.value, cached: true };
    }

    try {
      const listing = await fetchListObjectsV2({
        limit: DEFAULT_OBJECTS_LIMIT,
        prefix: '',
        delimiter: '/',
        continuationToken: null,
        refresh,
      });

      const response: ClimateStatusResponse = {
        connected: true,
        status: 'connected',
        list_objects_permitted: true,
        anonymous_access: true,
        credentials_required: false,
        bucket: CAFE60_DATASET.bucket,
        region: CAFE60_DATASET.region,
        s3_uri: CAFE60_DATASET.s3_uri,
        endpoint: CAFE60_DATASET.endpoint,
        operation: 'ListObjectsV2',
        http_status: listing.http_status,
        request_id: listing.request_id,
        latency_ms: listing.latency_ms,
        top_level_prefixes: listing.common_prefixes,
        root_objects_count: listing.objects.length,
        cached: false,
        checked_at: new Date(now()).toISOString(),
        error: null,
      };
      statusCache = {
        value: response,
        expiresAt: now() + statusCacheTtlMs,
      };
      return response;
    } catch (err) {
      const climateErr =
        err instanceof ClimateError
          ? err
          : new ClimateError('Unable to check Amazon S3 status.', 'unavailable', 503);

      const status: ClimateConnectionStatus =
        climateErr.code === 'access_denied'
          ? 'access_denied'
          : climateErr.code === 'timeout'
            ? 'timeout'
            : 'unavailable';

      const response: ClimateStatusResponse = {
        connected: false,
        status,
        list_objects_permitted: false,
        anonymous_access: true,
        credentials_required: false,
        bucket: CAFE60_DATASET.bucket,
        region: CAFE60_DATASET.region,
        s3_uri: CAFE60_DATASET.s3_uri,
        endpoint: CAFE60_DATASET.endpoint,
        operation: 'ListObjectsV2',
        http_status: climateErr.s3HttpStatus,
        request_id: climateErr.requestId,
        latency_ms: 0,
        top_level_prefixes: [],
        root_objects_count: 0,
        cached: false,
        checked_at: new Date(now()).toISOString(),
        error: climateErr.message,
      };
      // Cache failures briefly (10s) to avoid hammering S3 while staying responsive on Retry
      statusCache = {
        value: response,
        expiresAt: now() + Math.min(10_000, statusCacheTtlMs),
      };
      return response;
    }
  }

  async function getDataset(refresh = false): Promise<ClimateDatasetResponse> {
    const status = await getStatus(refresh);
    return {
      dataset: CAFE60_DATASET,
      top_level_prefixes: status.top_level_prefixes,
      prefixes_retrieved_from_s3: status.connected,
      live_s3_status: status.status,
      live_s3_checked_at: status.checked_at,
      live_s3_error: status.error,
      live_s3_cached: status.cached,
      aws_operations_used: ['S3 ListObjectsV2 (anonymous HTTPS GET, no credentials)'],
      ownership_note:
        'This application reads metadata from a publicly accessible Amazon S3 Open Data bucket hosted by CSIRO. Krikbuzz Live does not own or administer this bucket.',
    };
  }

  function clearCache() {
    objectsCache.clear();
    statusCache = null;
  }

  return {
    listObjects,
    getStatus,
    getDataset,
    clearCache,
  };
}

export const climateService = createClimateService();
