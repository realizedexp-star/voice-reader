/**
 * Token-bucket rate limiter keyed by an arbitrary string (site host).
 * Defaults are deliberately conservative: source sites are small communities
 * and we must not hammer them.
 */
export interface RateLimitConfig {
  /** Max burst size. */
  capacity: number;
  /** Tokens refilled per second. */
  refillPerSec: number;
}

export const DEFAULT_RATE_LIMITS: Record<string, RateLimitConfig> = {
  default: { capacity: 2, refillPerSec: 1 / 3 }, // 1 request per 3s, burst 2
};

export class RateLimiter {
  private buckets = new Map<string, { tokens: number; last: number }>();

  constructor(
    private readonly configs: Record<string, RateLimitConfig> = DEFAULT_RATE_LIMITS,
    private readonly now: () => number = Date.now
  ) {}

  configFor(key: string): RateLimitConfig {
    return this.configs[key] ?? this.configs.default ?? this.configs['default']!;
  }

  /** Wait until a token is available (max waitMs), then consume one. */
  async acquire(key: string, waitMs = 10_000): Promise<boolean> {
    const cfg = this.configFor(key);
    const deadline = this.now() + waitMs;
    for (;;) {
      if (this.tryAcquire(key, cfg)) return true;
      if (this.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  tryAcquire(key: string, cfg: RateLimitConfig = this.configFor(key)): boolean {
    const t = this.now();
    const b = this.buckets.get(key) ?? { tokens: cfg.capacity, last: t };
    const elapsedSec = Math.max(0, (t - b.last) / 1000);
    b.tokens = Math.min(cfg.capacity, b.tokens + elapsedSec * cfg.refillPerSec);
    b.last = t;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      this.buckets.set(key, b);
      return true;
    }
    this.buckets.set(key, b);
    return false;
  }

  /** For tests. */
  reset(): void {
    this.buckets.clear();
  }
}
