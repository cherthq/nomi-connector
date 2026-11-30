/**
 * Token buckets for starting a Chert sign-in, which needs no session: one bucket per client address and one for every
 * client together. Each start makes a binding and asks Chert for a device login from the connector's one address, so a
 * script must not be able to make either without bound. In memory: the connector runs as one process.
 */

export interface StartLimits {
  /** Starts a client may make at once, and how many it gets back each minute. */
  clientBurst: number;
  clientPerMinute: number;
  /** Starts every client together may make at once, and how many they get back each minute. */
  globalBurst: number;
  globalPerMinute: number;
  /** Client buckets kept; the least recently used goes first. */
  maxClients: number;
}

export const START_LIMITS: StartLimits = { clientBurst: 5, clientPerMinute: 5, globalBurst: 60, globalPerMinute: 60, maxClients: 10_000 };

interface Bucket { tokens: number; at: number }

export class StartLimiter {
  private readonly limits: StartLimits;
  private readonly clients = new Map<string, Bucket>();
  private readonly global: Bucket;

  constructor(limits: Partial<StartLimits> = {}, private readonly now: () => number = Date.now) {
    this.limits = { ...START_LIMITS, ...limits };
    this.global = { tokens: this.limits.globalBurst, at: now() };
  }

  /** True, and one start counted for the client and for everyone, when both buckets have a token. */
  take(client: string): boolean {
    const t = this.now();
    const { clientBurst, clientPerMinute, globalBurst, globalPerMinute, maxClients } = this.limits;
    const own = this.clients.get(client) ?? { tokens: clientBurst, at: t };
    refill(own, t, clientBurst, clientPerMinute);
    refill(this.global, t, globalBurst, globalPerMinute);
    // Most recently used last, so the first key is the one to forget.
    this.clients.delete(client);
    this.clients.set(client, own);
    while (this.clients.size > maxClients) this.clients.delete(this.clients.keys().next().value!);
    if (own.tokens < 1 || this.global.tokens < 1) return false;
    own.tokens -= 1;
    this.global.tokens -= 1;
    return true;
  }

  /** Seconds until a refused client may try again: one token of its own bucket. */
  get retryAfterSeconds(): number {
    return Math.ceil(60 / this.limits.clientPerMinute);
  }

  get size(): number {
    return this.clients.size;
  }
}

function refill(bucket: Bucket, t: number, burst: number, perMinute: number): void {
  bucket.tokens = Math.min(burst, bucket.tokens + ((t - bucket.at) * perMinute) / 60_000);
  bucket.at = t;
}
