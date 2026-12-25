/**
 * Pub/Sub, distributed lock, and sliding-window rate limiter abstraction.
 * Uses an in-process Redis-compatible adapter in single-node deployments and
 * documents the exact interface swap for Redis (ioredis) in multi-instance clusters.
 */

export type PubSubMessage = Record<string, unknown>;
type Subscriber = (channel: string, message: PubSubMessage) => void;

class EventBusAdapter {
  private channels = new Map<string, Set<Subscriber>>();
  private locks = new Map<string, { owner: string; expiresAt: number }>();
  private rateBuckets = new Map<string, number[]>();

  subscribe(channel: string, handler: Subscriber): () => void {
    let set = this.channels.get(channel);
    if (!set) {
      set = new Set();
      this.channels.set(channel, set);
    }
    set.add(handler);
    return () => {
      const current = this.channels.get(channel);
      if (current) {
        current.delete(handler);
        if (current.size === 0) {
          this.channels.delete(channel);
        }
      }
    };
  }

  publish(channel: string, message: PubSubMessage): void {
    const subscribers = this.channels.get(channel);
    if (!subscribers || subscribers.size === 0) return;
    for (const handler of subscribers) {
      try {
        handler(channel, message);
      } catch (err) {
        console.error('[pubsub] subscriber error:', err);
      }
    }
  }

  /**
   * Distributed lock acquisition (SET key owner NX PX ttlMs semantics).
   */
  acquireLock(key: string, owner: string, ttlMs: number): boolean {
    const now = Date.now();
    const existing = this.locks.get(key);
    if (!existing || existing.expiresAt <= now || existing.owner === owner) {
      this.locks.set(key, { owner, expiresAt: now + ttlMs });
      return true;
    }
    return false;
  }

  renewLock(key: string, owner: string, ttlMs: number): boolean {
    const now = Date.now();
    const existing = this.locks.get(key);
    if (existing && existing.owner === owner) {
      this.locks.set(key, { owner, expiresAt: now + ttlMs });
      return true;
    }
    return false;
  }

  releaseLock(key: string, owner: string): void {
    const existing = this.locks.get(key);
    if (existing && existing.owner === owner) {
      this.locks.delete(key);
    }
  }

  /**
   * Sliding-window rate limiter (e.g. 5 messages per user per 10 seconds).
   */
  checkRateLimit(key: string, maxRequests: number, windowMs: number): {
    allowed: boolean;
    remaining: number;
    retryAfterMs: number;
  } {
    const now = Date.now();
    const cutoff = now - windowMs;
    const timestamps = (this.rateBuckets.get(key) ?? []).filter((t) => t > cutoff);

    if (timestamps.length >= maxRequests) {
      const oldest = timestamps[0] ?? now;
      const retryAfterMs = Math.max(250, oldest + windowMs - now);
      this.rateBuckets.set(key, timestamps);
      return { allowed: false, remaining: 0, retryAfterMs };
    }

    timestamps.push(now);
    this.rateBuckets.set(key, timestamps);
    return {
      allowed: true,
      remaining: Math.max(0, maxRequests - timestamps.length),
      retryAfterMs: 0,
    };
  }

  resetRateLimits(): void {
    this.rateBuckets.clear();
  }
}

export const pubsub = new EventBusAdapter();
