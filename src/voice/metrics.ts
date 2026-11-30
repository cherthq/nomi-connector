/** Counts and timings of one call. Numbers only: a call record never holds a word of the conversation. */
export class CallMetrics {
  turns = 0;
  interruptions = 0;
  thinkingCues = 0;
  nomiErrors = 0;
  /** Connector lines said on their own, such as the warning before the call's time runs out. */
  notices = 0;
  /** Turns cut short before their words went to Nomi; those words went with the next turn. */
  heldTurns = 0;
  greetingMs: number | undefined;
  /** Whether the greeting played from audio made while the call was prepared (true) or was made live (false). */
  greetingPrepared: boolean | undefined;
  private readonly firstAudio: number[] = [];
  private readonly nomi: number[] = [];

  /** From the end of the caller's speech to the first audio of the answer (a thinking cue counts). */
  addFirstAudio(ms: number): void {
    if (Number.isFinite(ms) && ms >= 0) this.firstAudio.push(ms);
  }

  addNomi(ms: number): void {
    if (Number.isFinite(ms) && ms >= 0) this.nomi.push(ms);
  }

  toRecord(): Record<string, number> {
    const out: Record<string, number> = {
      turns: this.turns, interruptions: this.interruptions, thinking_cues: this.thinkingCues, nomi_errors: this.nomiErrors,
      held_turns: this.heldTurns, notices: this.notices,
    };
    if (this.firstAudio.length) {
      out.first_audio_p50_ms = Math.round(percentile(this.firstAudio, 50));
      out.first_audio_max_ms = Math.round(Math.max(...this.firstAudio));
    }
    if (this.nomi.length) {
      out.nomi_p50_ms = Math.round(percentile(this.nomi, 50));
      out.nomi_max_ms = Math.round(Math.max(...this.nomi));
    }
    if (this.greetingMs !== undefined) out.greeting_ms = Math.round(this.greetingMs);
    if (this.greetingPrepared !== undefined) out.greeting_prepared = this.greetingPrepared ? 1 : 0;
    return out;
  }
}

/** Nearest-rank percentile. */
export function percentile(values: number[], p: number): number {
  if (!values.length) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1]!;
}
