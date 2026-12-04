/** Best-effort, serial typing updates. Never retry an unconfirmed start or leave a refresh timer running. */
export class TypingIndicator {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly expiry: ReturnType<typeof setTimeout>;
  private pending: Promise<void>;
  private ended = false;
  private stopping: Promise<void> | undefined;

  constructor(private readonly send: (state: 'typing' | 'stopped') => Promise<void>, private readonly failed: () => void) {
    this.pending = this.refresh();
    this.expiry = setTimeout(() => { void this.stop().catch(this.failed); }, 60_000);
    this.expiry.unref?.();
  }

  private async refresh(): Promise<void> {
    try {
      await this.send('typing');
      if (!this.ended) {
        this.timer = setTimeout(() => { this.pending = this.refresh(); }, 6_000);
        this.timer.unref?.();
      }
    } catch { this.failed(); }
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.ended = true;
    clearTimeout(this.timer);
    clearTimeout(this.expiry);
    this.stopping = this.pending.then(async () => {
      try { await this.send('stopped'); } catch { this.failed(); }
    });
    return this.stopping;
  }
}
