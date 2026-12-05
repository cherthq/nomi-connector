import type { Logger } from './log.js';
import type { Binding, Store } from './store/types.js';
import type { Companions } from './core/companion.js';
import type { MessageLoop } from './core/messages.js';

/** Something that holds a binding's line for calls while it runs. */
export interface Holder {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface SupervisorDeps {
  store: Store;
  log: Logger;
  /** The normal interval between reads of Chert's list; each loop adapts its own cadence around it. */
  pollIntervalMs: number;
  messageLoop(binding: Binding): MessageLoop;
  /** The call holder for a ready binding, or undefined when FaceTime is not available for it. */
  lineHolder(binding: Binding): Holder | undefined;
  /** How often bindings are re-read even without a change signal. */
  reconcileMs?: number;
  /** The companions of the message loops and line holders; a binding no longer served gives its entry back. */
  companions?: Pick<Companions, 'release'>;
}

interface Running {
  loop?: MessageLoop;
  holder?: Holder;
  /** What the holder was started for; a change restarts it. */
  holderKey?: string;
}

/**
 * Keeps one message loop for each ready binding and for each setup that can pair, and one line holder for each ready
 * binding with calls. A setup gets its loop only once it has a Chert API key, a project, a line and a phone with a
 * pairing code: before that there is no text to wait for, so a setup nobody finishes costs no reads. Work stops as soon
 * as a binding leaves those states (needs attention, disconnected). Each loop reads Chert on its own timer, fast while
 * its conversation is active and slower while it is quiet.
 */
export class Supervisor {
  private readonly running = new Map<string, Running>();
  /** Bindings no longer served whose companion was still busy; tried again on each reconcile. */
  private readonly releasing = new Set<string>();
  private reconcileTimer: ReturnType<typeof setInterval> | undefined;
  private reconciling: Promise<void> | undefined;
  private again = false;
  private stopped = false;
  private stopping: Promise<void> | undefined;

  constructor(private readonly deps: SupervisorDeps) {}

  async start(): Promise<void> {
    await this.reconcile();
    // Often enough that a new setup starts polling for its pairing text within seconds; one small read each time.
    this.reconcileTimer = setInterval(() => void this.reconcile(), this.deps.reconcileMs ?? 3_000);
  }

  /** A binding changed (setup finished, disconnected, needs attention): reconcile now. */
  bindingChanged(bindingId: string): Promise<void> {
    this.deps.log.info('binding_changed', { binding_id: bindingId });
    return this.reconcile();
  }

  async reconcile(): Promise<void> {
    if (this.stopped) return this.stopping;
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
      const wantLoop = binding.state === 'ready'
        || (binding.state === 'setup' && (Boolean(this.running.get(binding.id)?.loop) || await this.canPair(binding)));
      const wantHolder = binding.state === 'ready' && Boolean(binding.connectorBindingId);
      if (!wantLoop && !wantHolder) continue;
      wanted.add(binding.id);
      const running = this.running.get(binding.id) ?? {};
      this.running.set(binding.id, running);
      if (wantLoop && !running.loop) {
        running.loop = this.deps.messageLoop(binding);
        running.loop.start(this.deps.pollIntervalMs);
      }
      if (!wantLoop && running.loop) { await running.loop.stop(); delete running.loop; }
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
      const stopping = running.loop?.stop();
      await running.holder?.stop().catch(error => this.deps.log.error('holder_stop_failed', { binding_id: id, error }));
      await stopping;
      this.running.delete(id);
      this.releasing.add(id);
      this.deps.log.info('binding_released', { binding_id: id });
    }
    for (const id of this.releasing) {
      if (wanted.has(id) || !this.deps.companions || this.deps.companions.release(id)) this.releasing.delete(id);
    }
  }

  /** A setup can pair once a code was issued for a phone: it has a project, a line, the phone's last four and a Chert key. */
  private async canPair(binding: Binding): Promise<boolean> {
    if (!binding.chertProjectId || !binding.chertLineId || !binding.ownerLast4) return false;
    return (await this.deps.store.getSecret(binding.id, 'chert_grant')) !== undefined || (await this.deps.store.getSecret(binding.id, 'chert_api_key')) !== undefined;
  }

  /** Stops every loop and closes every relay socket at once (SIGTERM). */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopped = true;
    clearInterval(this.reconcileTimer);
    // A disconnect arriving during shutdown must await this same cleanup before revoking credentials.
    this.stopping = Promise.allSettled([...this.running.values()].map(async running => {
      await Promise.allSettled([running.loop?.stop(), running.holder?.stop()]);
    })).then(() => { this.running.clear(); });
    return this.stopping;
  }

  /** Counts for the operator route. */
  counts(): { loops: number; holders: number } {
    let loops = 0, holders = 0;
    for (const running of this.running.values()) { if (running.loop) loops += 1; if (running.holder) holders += 1; }
    return { loops, holders };
  }
}
