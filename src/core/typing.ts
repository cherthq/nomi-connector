/** Conservative client limits; a line is enabled only after its remote expiry behavior is qualified. */
export const TYPING_REFRESH_MS = 5_000;
export const TYPING_REQUEST_MS = 10_000;
export const TYPING_LIFETIME_MS = 35_000;

/**
 * One answer's transient indicator. Requests are serialized, and failure ends refreshes. Nothing here waits for or
 * retries a text or a Nomi request. A process crash still needs the provider's qualified remote expiry behavior.
 */
export class TypingSession {
  private started = false;
  private ended = false;
  private refresh: ReturnType<typeof setTimeout> | undefined;
  private lifetime: ReturnType<typeof setTimeout> | undefined;
  private pending: Promise<boolean> = Promise.resolve(true);
  private finishing: Promise<void> | undefined;

  constructor(private readonly send: (on: boolean, signal: AbortSignal) => Promise<void | boolean>, private readonly failed: () => void) {}

  get active(): boolean { return this.started && !this.ended; }

  start(): void {
    if (this.started || this.ended) return;
    this.started = true;
    this.lifetime = setTimeout(() => { void this.stop(); }, TYPING_LIFETIME_MS);
    this.lifetime.unref?.();
    this.tick();
  }

  private tick(): void {
    if (this.ended) return;
    this.pending = this.request(true);
    void this.pending.then(ok => {
      if (this.ended) return;
      if (!ok) { void this.stop(); return; }
      this.refresh = setTimeout(() => this.tick(), TYPING_REFRESH_MS);
      this.refresh.unref?.();
    });
  }

  /** Marks the session ended synchronously, then gives the final stop a bounded attempt after any pending request. */
  stop(): Promise<void> {
    if (this.finishing) return this.finishing;
    this.ended = true;
    clearTimeout(this.refresh);
    clearTimeout(this.lifetime);
    this.finishing ??= this.started ? this.pending.then(() => this.request(false)).then(() => undefined) : Promise.resolve();
    return this.finishing;
  }

  private async request(on: boolean): Promise<boolean> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.send(on, controller.signal),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => { controller.abort(); reject(new Error('typing_timeout')); }, TYPING_REQUEST_MS);
          timer.unref?.();
        }),
      ]);
      return result !== false;
    } catch {
      this.failed();
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}
