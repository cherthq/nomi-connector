import type { Logger } from './log.js';
import type { Binding, Store } from './store/types.js';
import type { MessageLoop } from './core/messages.js';

/** Something that holds a binding's line for calls while it runs. */
export interface Holder {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface SupervisorDeps {
  store: Store;
  log: Logger;
  pollIntervalMs: number;
  messageLoop(binding: Binding): MessageLoop;
  /** The call holder for a ready binding, or undefined when FaceTime is not available for it. */
  lineHolder(binding: Binding): Holder | undefined;
  /** How often bindings are re-read even without a change signal. */
  reconcileMs?: number;
}

interface Running {
  loop?: MessageLoop;
  holder?: Holder;
  /** What the holder was started for; a change restarts it. */
  holderKey?: string;
}

/**
 * Keeps one message loop for each binding in setup or ready, and one line holder for each ready binding with calls.
 * Work stops as soon as a binding leaves those states (needs attention, disconnected).
 */
export class Supervisor {
  private readonly running = new Map<string, Running>();
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private reconcileTimer: ReturnType<typeof setInterval> | undefined;
  private reconciling: Promise<void> | undefined;
  private again = false;
  private stopped = false;

  constructor(private readonly deps: SupervisorDeps) {}

  async start(): Promise<void> {
    await this.reconcile();
    this.pollTimer = setInterval(() => this.pollAll(), this.deps.pollIntervalMs);
    // Often enough that a new setup starts polling for its pairing text within seconds; one small read each time.
    this.reconcileTimer = setInterval(() => void this.reconcile(), this.deps.reconcileMs ?? 3_000);
  }

  /** A binding changed (setup finished, disconnected, needs attention): reconcile now. */
  bindingChanged(bindingId: string): void {
    this.deps.log.info('binding_changed', { binding_id: bindingId });
    void this.reconcile();
  }

  async reconcile(): Promise<void> {
    if (this.stopped) return;
    if (this.reconciling) {
      this.again = true;
      return this.reconciling;
    }
    this.reconciling = (async () => {
      do {
        this.again = false;
        try {
          await this.reconcileOnce();
        } catch (error) {
          this.deps.log.error('reconcile_failed', { error });
        }
      } while (this.again && !this.stopped);
    })().finally(() => { this.reconciling = undefined; });
    return this.reconciling;
  }

  private async reconcileOnce(): Promise<void> {
    const bindings = await this.deps.store.listBindings(['setup', 'ready', 'needs_attention']);
    const wanted = new Set<string>();
    for (const binding of bindings) {
      const wantLoop = binding.state === 'setup' || binding.state === 'ready';
      const wantHolder = binding.state === 'ready' && Boolean(binding.connectorBindingId);
      if (!wantLoop && !wantHolder) continue;
      wanted.add(binding.id);
      const running = this.running.get(binding.id) ?? {};
      this.running.set(binding.id, running);
      if (wantLoop && !running.loop) running.loop = this.deps.messageLoop(binding);
      if (!wantLoop && running.loop) { running.loop.stop(); delete running.loop; }
      const holderKey = wantHolder ? `${binding.connectorBindingId}` : undefined;
      if (running.holder && running.holderKey !== holderKey) {
        await running.holder.stop().catch(error => this.deps.log.error('holder_stop_failed', { binding_id: binding.id, error }));
        delete running.holder; delete running.holderKey;
      }
      if (wantHolder && !running.holder) {
        const holder = this.deps.lineHolder(binding);
        if (holder) {
          running.holder = holder; running.holderKey = holderKey;
          holder.start().catch(error => this.deps.log.error('holder_start_failed', { binding_id: binding.id, error }));
        }
      }
    }
    for (const [id, running] of this.running) {
      if (wanted.has(id)) continue;
      running.loop?.stop();
      await running.holder?.stop().catch(error => this.deps.log.error('holder_stop_failed', { binding_id: id, error }));
      this.running.delete(id);
      this.deps.log.info('binding_released', { binding_id: id });
    }
  }

  private pollAll(): void {
    for (const [id, running] of this.running) {
      running.loop?.pollOnce().catch(error => this.deps.log.error('poll_failed', { binding_id: id, error }));
    }
  }

  /** Stops every loop and closes every relay socket at once (SIGTERM). */
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.pollTimer);
    clearInterval(this.reconcileTimer);
    await Promise.allSettled([...this.running.values()].map(async running => {
      running.loop?.stop();
      await running.holder?.stop();
    }));
    this.running.clear();
  }

  /** Counts for the operator route. */
  counts(): { loops: number; holders: number } {
    let loops = 0, holders = 0;
    for (const running of this.running.values()) { if (running.loop) loops += 1; if (running.holder) holders += 1; }
    return { loops, holders };
  }
}
