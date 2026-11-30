/**
 * One companion, one conversation at a time. Nomi refuses a message while it is still answering another one
 * (NomiStillResponding), so every request to a binding's Nomi, from a text or from a call, goes through one queue here.
 *
 * A call owns the companion from its acceptance to its end: texts that arrive meanwhile wait, and are answered in order
 * once the call ends. The connector runs as one process (one Railway replica), so this state is in memory; the message
 * journal in the store is what survives a restart.
 */
export class Companion {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private callId: string | null = null;
  private readonly idleListeners = new Set<() => void>();

  constructor(readonly bindingId: string) {}

  /** Runs `task` after every earlier task of this companion has finished. */
  run<T>(task: () => Promise<T>): Promise<T> {
    this.pending += 1;
    const result = this.tail.then(task, task);
    this.tail = result.then(() => undefined, () => undefined).finally(() => { this.pending -= 1; });
    return result;
  }

  /** True while a task is waiting or running. */
  get busy(): boolean {
    return this.pending > 0;
  }

  /** The call that owns the companion, if any. */
  get activeCall(): string | null {
    return this.callId;
  }

  /** Gives the companion to a call. False when another call holds it. */
  beginCall(callId: string): boolean {
    if (this.callId && this.callId !== callId) return false;
    this.callId = callId;
    return true;
  }

  /** Ends the call's hold. A late end for an older call does nothing. */
  endCall(callId: string): void {
    if (this.callId !== callId) return;
    this.callId = null;
    for (const listener of this.idleListeners) listener();
  }

  /** Called each time a call releases the companion, so waiting texts can be answered. */
  onCallEnded(listener: () => void): () => void {
    this.idleListeners.add(listener);
    return () => this.idleListeners.delete(listener);
  }
}

export class Companions {
  private readonly byBinding = new Map<string, Companion>();

  get(bindingId: string): Companion {
    let companion = this.byBinding.get(bindingId);
    if (!companion) {
      companion = new Companion(bindingId);
      this.byBinding.set(bindingId, companion);
    }
    return companion;
  }
}
