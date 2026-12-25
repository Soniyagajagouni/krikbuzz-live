import crypto from 'node:crypto';
import os from 'node:os';
import {
  CloudWatchLogsClient,
  CreateLogGroupCommand,
  CreateLogStreamCommand,
  PutLogEventsCommand,
  type InputLogEvent,
} from '@aws-sdk/client-cloudwatch-logs';
import { config } from './config.ts';

export type LogLevel = 'info' | 'warn' | 'error';

export interface CloudWatchLoggerConfig {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  logGroup: string;
  logStreamPrefix?: string;
  env?: string;
  batchSize?: number;
  flushIntervalMs?: number;
  maxBufferSize?: number;
  maxBatchBytes?: number;
  maxEventBytes?: number;
  maxRetries?: number;
  shutdownTimeoutMs?: number;
}

export interface CloudWatchClientLike {
  send(command: unknown): Promise<unknown>;
  destroy?: () => void;
}

export interface CloudWatchLoggerOptions {
  config: CloudWatchLoggerConfig;
  clientFactory?: (cfg: CloudWatchLoggerConfig) => CloudWatchClientLike;
  consoleSink?: Pick<Console, 'log' | 'warn' | 'error'>;
  now?: () => number;
}

export interface LogEntry {
  timestamp: string;
  level: LogLevel;
  event: string;
  service: string;
  env: string;
  [key: string]: unknown;
}

const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_FLUSH_INTERVAL_MS = 5000;
const DEFAULT_MAX_BUFFER_SIZE = 2000;
const DEFAULT_MAX_BATCH_BYTES = 1_048_576; // AWS PutLogEvents limit: 1 MB
const DEFAULT_MAX_EVENT_BYTES = 262_144; // AWS single event limit: 256 KB
const EVENT_OVERHEAD_BYTES = 26;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 4000;
const AUTH_ERROR_NAMES = new Set([
  'UnrecognizedClientException',
  'InvalidSignatureException',
  'InvalidClientTokenId',
  'SignatureDoesNotMatch',
  'ExpiredTokenException',
  'ExpiredToken',
  'CredentialsProviderError',
  'AuthFailure',
]);

const SENSITIVE_KEY_PATTERN =
  /(password|passwd|secret|token|authorization|cookie|set-cookie|api[_-]?key|access[_-]?key|private[_-]?key|credential|jwt|session[_-]?id)/i;

function getDynamicSecrets(): string[] {
  const candidates = [
    config.aws.accessKeyId,
    config.aws.secretAccessKey,
    config.jwtSecret,
    config.geminiApiKey,
    config.groqApiKey,
    config.adminPassword,
    process.env.AWS_ACCESS_KEY_ID || '',
    process.env.AWS_SECRET_ACCESS_KEY || '',
    process.env.GEMINI_API_KEY || '',
    process.env.GROQ_API_KEY || '',
    process.env.ADMIN_PASSWORD || '',
    process.env.JWT_SECRET || '',
  ];
  return Array.from(new Set(candidates.filter((s) => typeof s === 'string' && s.length >= 6)));
}

export function scrubSensitiveText(input: string): string {
  let out = input;
  // Redact explicit configured secrets if they ever appear in an error message
  for (const secret of getDynamicSecrets()) {
    if (out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  // Redact common credential formats
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._\-+/=]{8,}/gi, '$1 [REDACTED]');
  out = out.replace(/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]');
  out = out.replace(/\bAIza[0-9A-Za-z\-_]{20,}\b/g, '[REDACTED_API_KEY]');
  out = out.replace(/\bgsk_[0-9A-Za-z]{16,}\b/g, '[REDACTED_API_KEY]');
  out = out.replace(/eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED_JWT]');
  return out;
}

export function sanitizeForLog(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubSensitiveText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function') return '[Function]';
  if (value instanceof Date) return value.toISOString();

  if (value instanceof Error) {
    const errObj: Record<string, unknown> = {
      name: value.name,
      message: scrubSensitiveText(value.message || ''),
    };
    const code = (value as { code?: unknown }).code;
    if (typeof code === 'string' || typeof code === 'number') {
      errObj.code = code;
    }
    if (value.stack) {
      errObj.stack = scrubSensitiveText(value.stack.split('\n').slice(0, 6).join('\n'));
    }
    return errObj;
  }

  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    if (depth >= 5) return '[Truncated]';
    seen.add(value);

    if (Array.isArray(value)) {
      return value.slice(0, 50).map((item) => sanitizeForLog(item, seen, depth + 1));
    }

    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        result[key] = '[REDACTED]';
      } else {
        result[key] = sanitizeForLog(val, seen, depth + 1);
      }
    }
    return result;
  }

  return String(value);
}

function getErrorName(err: unknown): string {
  if (err && typeof err === 'object') {
    const name = (err as { name?: unknown }).name;
    const code = (err as { code?: unknown }).code;
    if (typeof name === 'string' && name) return name;
    if (typeof code === 'string' && code) return code;
  }
  return 'UnknownError';
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return scrubSensitiveText(err.message);
  if (typeof err === 'string') return scrubSensitiveText(err);
  return 'Unknown error';
}

function buildSafeLogStreamName(prefix: string, env: string): string {
  const datePart = new Date().toISOString().slice(0, 10);
  const host = os.hostname().replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 40) || 'host';
  const safeEnv = env.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 20) || 'app';
  const rand = crypto.randomBytes(4).toString('hex');
  return `${prefix}/${safeEnv}/${datePart}/${host}-${process.pid}-${rand}`;
}

function truncateUtf8(str: string, maxBytes: number): string {
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const suffix = '...[TRUNCATED]';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let buf = Buffer.from(str, 'utf8').subarray(0, budget);
  // Avoid splitting a multi-byte UTF-8 character at the boundary
  let text = buf.toString('utf8');
  while (Buffer.byteLength(text + suffix, 'utf8') > maxBytes && text.length > 0) {
    text = text.slice(0, -1);
  }
  return text + suffix;
}

export class CloudWatchLogger {
  private readonly cfg: CloudWatchLoggerConfig;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly maxBufferSize: number;
  private readonly maxBatchBytes: number;
  private readonly maxEventBytes: number;
  private readonly shutdownTimeoutMs: number;
  private readonly consoleSink: Pick<Console, 'log' | 'warn' | 'error'>;
  private readonly now: () => number;
  private readonly envName: string;
  private readonly logStreamName: string;

  private client: CloudWatchClientLike | null = null;
  private enabled = false;
  private initialized = false;
  private disabledReason: string | null = null;
  private sequenceToken: string | undefined;
  private buffer: InputLogEvent[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private activeFlush: Promise<void> | null = null;
  private lastWarnAt = 0;
  private warnedCreateGroupDenied = false;
  private warnedCreateStreamDenied = false;
  private isShutDown = false;

  constructor(options: CloudWatchLoggerOptions) {
    this.cfg = options.config;
    this.envName = this.cfg.env || config.nodeEnv || 'development';
    this.batchSize = Math.max(1, options.config.batchSize ?? DEFAULT_BATCH_SIZE);
    this.flushIntervalMs = Math.max(50, options.config.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
    this.maxBufferSize = Math.max(this.batchSize, options.config.maxBufferSize ?? DEFAULT_MAX_BUFFER_SIZE);
    this.maxBatchBytes = Math.min(
      DEFAULT_MAX_BATCH_BYTES,
      Math.max(1024, options.config.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES)
    );
    this.maxEventBytes = Math.min(
      DEFAULT_MAX_EVENT_BYTES,
      Math.max(256, options.config.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES)
    );
    this.shutdownTimeoutMs = Math.max(200, options.config.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS);
    this.consoleSink = options.consoleSink ?? console;
    this.now = options.now ?? (() => Date.now());
    this.logStreamName = buildSafeLogStreamName(
      options.config.logStreamPrefix || 'krikbuzz-live',
      this.envName
    );

    const missing: string[] = [];
    if (!this.cfg.accessKeyId) missing.push('AWS_ACCESS_KEY_ID');
    if (!this.cfg.secretAccessKey) missing.push('AWS_SECRET_ACCESS_KEY');
    if (!this.cfg.region) missing.push('AWS_REGION');
    if (!this.cfg.logGroup) missing.push('AWS_LOG_GROUP');

    if (missing.length > 0) {
      this.enabled = false;
      this.disabledReason = `Missing required environment variables: ${missing.join(', ')}`;
      this.consoleSink.warn(
        `[cloudwatch] Disabled — ${this.disabledReason}. Continuing with local console logging only.`
      );
      return;
    }

    try {
      const factory =
        options.clientFactory ??
        ((c: CloudWatchLoggerConfig) =>
          new CloudWatchLogsClient({
            region: c.region,
            credentials: {
              accessKeyId: c.accessKeyId,
              secretAccessKey: c.secretAccessKey,
            },
            maxAttempts: Math.max(1, c.maxRetries ?? 2),
          }));
      this.client = factory(this.cfg);
      this.enabled = true;
      this.startTimer();
    } catch (err) {
      this.enabled = false;
      this.disabledReason = `Failed to initialize CloudWatch client: ${getErrorMessage(err)}`;
      this.consoleSink.warn(
        `[cloudwatch] Disabled — ${this.disabledReason}. Continuing with local console logging only.`
      );
    }
  }

  getStatus() {
    return {
      enabled: this.enabled,
      initialized: this.initialized,
      region: this.cfg.region || null,
      log_group: this.cfg.logGroup || null,
      log_stream: this.enabled ? this.logStreamName : null,
      buffered_events: this.buffer.length,
      disabled_reason: this.disabledReason,
    };
  }

  private startTimer(): void {
    if (this.flushTimer || this.isShutDown) return;
    this.flushTimer = setInterval(() => {
      void this.flush();
    }, this.flushIntervalMs);
    if (typeof this.flushTimer.unref === 'function') {
      this.flushTimer.unref();
    }
  }

  private warnThrottled(message: string): void {
    const t = this.now();
    if (t - this.lastWarnAt >= 30_000) {
      this.lastWarnAt = t;
      this.consoleSink.warn(`[cloudwatch] ${message}`);
    }
  }

  private disableDueToError(reason: string): void {
    this.enabled = false;
    this.disabledReason = reason;
    this.buffer = [];
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    this.consoleSink.warn(
      `[cloudwatch] Disabled — ${reason}. Application will continue running with local logging only.`
    );
  }

  private isAuthError(err: unknown): boolean {
    const name = getErrorName(err);
    if (AUTH_ERROR_NAMES.has(name)) return true;
    const msg = getErrorMessage(err).toLowerCase();
    return (
      msg.includes('security token included in the request is invalid') ||
      msg.includes('signature we calculated does not match') ||
      msg.includes('could not load credentials')
    );
  }

  private async ensureGroupAndStream(): Promise<boolean> {
    if (this.initialized || !this.client || !this.enabled) return this.initialized;

    // 1. Create log group when permitted; tolerate existing group or missing create permission
    try {
      await this.client.send(new CreateLogGroupCommand({ logGroupName: this.cfg.logGroup }));
    } catch (err) {
      const name = getErrorName(err);
      if (name === 'ResourceAlreadyExistsException') {
        // Expected when the log group already exists
      } else if (this.isAuthError(err)) {
        this.disableDueToError(`Invalid AWS credentials (${name}): ${getErrorMessage(err)}`);
        return false;
      } else if (name === 'AccessDeniedException') {
        if (!this.warnedCreateGroupDenied) {
          this.warnedCreateGroupDenied = true;
          this.consoleSink.warn(
            `[cloudwatch] Insufficient permission to create log group "${this.cfg.logGroup}"; assuming it already exists.`
          );
        }
      } else {
        this.warnThrottled(
          `Could not verify/create log group "${this.cfg.logGroup}" (${name}): ${getErrorMessage(err)}`
        );
        return false;
      }
    }

    // 2. Create log stream when permitted; tolerate existing stream or missing create permission
    try {
      await this.client.send(
        new CreateLogStreamCommand({
          logGroupName: this.cfg.logGroup,
          logStreamName: this.logStreamName,
        })
      );
    } catch (err) {
      const name = getErrorName(err);
      if (name === 'ResourceAlreadyExistsException') {
        // Expected when stream already exists
      } else if (this.isAuthError(err)) {
        this.disableDueToError(`Invalid AWS credentials (${name}): ${getErrorMessage(err)}`);
        return false;
      } else if (name === 'AccessDeniedException') {
        if (!this.warnedCreateStreamDenied) {
          this.warnedCreateStreamDenied = true;
          this.consoleSink.warn(
            `[cloudwatch] Insufficient permission to create log stream "${this.logStreamName}"; will attempt PutLogEvents directly.`
          );
        }
      } else {
        this.warnThrottled(
          `Could not verify/create log stream "${this.logStreamName}" (${name}): ${getErrorMessage(err)}`
        );
        return false;
      }
    }

    this.initialized = true;
    return true;
  }

  private emit(level: LogLevel, event: string, meta?: Record<string, unknown>): void {
    const sanitizedMeta =
      meta && typeof meta === 'object'
        ? (sanitizeForLog(meta) as Record<string, unknown>)
        : undefined;

    const entry: LogEntry = {
      timestamp: new Date(this.now()).toISOString(),
      level,
      event: scrubSensitiveText(event),
      service: 'krikbuzz-live',
      env: this.envName,
      ...(sanitizedMeta ?? {}),
    };

    const serialized = JSON.stringify(entry);
    if (level === 'error') {
      this.consoleSink.error(serialized);
    } else if (level === 'warn') {
      this.consoleSink.warn(serialized);
    } else {
      this.consoleSink.log(serialized);
    }

    if (!this.enabled || this.isShutDown) return;

    const message = truncateUtf8(serialized, this.maxEventBytes - EVENT_OVERHEAD_BYTES);
    this.buffer.push({
      timestamp: this.now(),
      message,
    });

    if (this.buffer.length > this.maxBufferSize) {
      const dropCount = this.buffer.length - this.maxBufferSize;
      this.buffer.splice(0, dropCount);
      this.warnThrottled(`Buffer limit reached; dropped ${dropCount} oldest log event(s).`);
    }

    if (this.buffer.length >= this.batchSize) {
      void this.flush();
    }
  }

  info(event: string, meta?: Record<string, unknown>): void {
    this.emit('info', event, meta);
  }

  warn(event: string, meta?: Record<string, unknown>): void {
    this.emit('warn', event, meta);
  }

  error(event: string, meta?: Record<string, unknown>): void {
    this.emit('error', event, meta);
  }

  private splitIntoCompliantBatches(events: InputLogEvent[]): InputLogEvent[][] {
    const sorted = [...events].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
    const batches: InputLogEvent[][] = [];
    let current: InputLogEvent[] = [];
    let currentBytes = 0;

    for (const ev of sorted) {
      const size = Buffer.byteLength(ev.message ?? '', 'utf8') + EVENT_OVERHEAD_BYTES;
      if (current.length > 0 && (current.length >= 10_000 || currentBytes + size > this.maxBatchBytes)) {
        batches.push(current);
        current = [];
        currentBytes = 0;
      }
      current.push(ev);
      currentBytes += size;
    }

    if (current.length > 0) {
      batches.push(current);
    }
    return batches;
  }

  private async sendBatch(batch: InputLogEvent[], retried = false): Promise<boolean> {
    if (!this.client || !this.enabled || batch.length === 0) return false;

    try {
      const response = (await this.client.send(
        new PutLogEventsCommand({
          logGroupName: this.cfg.logGroup,
          logStreamName: this.logStreamName,
          logEvents: batch,
          sequenceToken: this.sequenceToken,
        })
      )) as { nextSequenceToken?: string } | undefined;

      if (response && typeof response.nextSequenceToken === 'string') {
        this.sequenceToken = response.nextSequenceToken;
      }
      return true;
    } catch (err) {
      const name = getErrorName(err);

      if (this.isAuthError(err)) {
        this.disableDueToError(`Invalid AWS credentials (${name}): ${getErrorMessage(err)}`);
        return false;
      }

      if (name === 'ResourceNotFoundException' && !retried) {
        this.initialized = false;
        this.sequenceToken = undefined;
        const ok = await this.ensureGroupAndStream();
        if (ok) return this.sendBatch(batch, true);
        return false;
      }

      if (name === 'InvalidSequenceTokenException' && !retried) {
        const expected = (err as { expectedSequenceToken?: unknown }).expectedSequenceToken;
        if (typeof expected === 'string') {
          this.sequenceToken = expected;
        } else {
          this.sequenceToken = undefined;
        }
        return this.sendBatch(batch, true);
      }

      if (name === 'AccessDeniedException') {
        this.disableDueToError(
          `Access denied writing to CloudWatch log group "${this.cfg.logGroup}": ${getErrorMessage(err)}`
        );
        return false;
      }

      this.warnThrottled(`Failed to send ${batch.length} log event(s) (${name}): ${getErrorMessage(err)}`);
      return false;
    }
  }

  async flush(): Promise<void> {
    if (!this.enabled || this.buffer.length === 0) return;
    if (this.activeFlush) return this.activeFlush;

    this.activeFlush = (async () => {
      try {
        const ready = await this.ensureGroupAndStream();
        if (!ready) return;

        while (this.enabled && this.buffer.length > 0) {
          const batchEvents = this.buffer.splice(0, this.buffer.length);
          const batches = this.splitIntoCompliantBatches(batchEvents);

          for (let i = 0; i < batches.length; i += 1) {
            const ok = await this.sendBatch(batches[i]);
            if (!ok) {
              // If still enabled (transient error), re-queue unsent batches up to maxBufferSize
              if (this.enabled) {
                const unsent = batches.slice(i).flat();
                this.buffer = unsent.concat(this.buffer).slice(-this.maxBufferSize);
              }
              return;
            }
          }
        }
      } finally {
        this.activeFlush = null;
      }
    })();

    return this.activeFlush;
  }

  async shutdown(): Promise<void> {
    this.isShutDown = true;
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }

    if (this.enabled && this.buffer.length > 0) {
      await Promise.race([
        this.flush(),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, this.shutdownTimeoutMs);
          if (typeof t.unref === 'function') t.unref();
        }),
      ]);
    }

    try {
      this.client?.destroy?.();
    } catch {
      // ignore destroy errors on shutdown
    }
  }
}

export function createCloudWatchLogger(options: CloudWatchLoggerOptions): CloudWatchLogger {
  return new CloudWatchLogger(options);
}

export const logger = createCloudWatchLogger({
  config: {
    accessKeyId: config.aws.accessKeyId,
    secretAccessKey: config.aws.secretAccessKey,
    region: config.aws.region,
    logGroup: config.aws.logGroup,
    env: config.nodeEnv,
  },
});
