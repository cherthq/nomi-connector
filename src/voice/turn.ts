import { ReadableStream } from 'node:stream/web';
import { NomiError } from '../nomi/client.js';
import type { CallMetrics } from './metrics.js';
import { THINKING_CUES, lineForError, speakable } from './speech.js';

/**
 * One caller turn on a call: the caller's words go to Nomi once, and what comes back is spoken. While a slow reply is on
 * its way, one short neutral cue is spoken first so the caller knows the line is alive.
 *
 * The answer is a text stream for the voice pipeline. When the caller talks over it, the pipeline stops reading and
 * playback stops; the Nomi request is not cancelled, because it has already reached Nomi and its reply is part of the
 * companion's chat. The caller's next turn waits behind it in the companion queue.
 */

export interface TurnOptions<F> {
  /** Sends the caller's words to Nomi and returns the reply. Throws a NomiError when Nomi gives none. */
  reply(text: string): Promise<string>;
  /** Speak the cue when no reply came within this many milliseconds. 0 turns the cue off. */
  thinkingCueMs: number;
  /** The cue to speak; the call varies it. */
  thinkingCue?: () => string;
  /** The voice pipeline's marker that makes the text so far play at once instead of waiting for more. */
  flush: F;
  metrics: CallMetrics;
  /**
   * Wait this long before the words go to Nomi. A caller who goes on talking within it cancels this turn, and the next
   * turn carries all of their words in one message: a message that reached Nomi cannot be taken back, so a sentence
   * split by a pause must not become two.
   */
  settleMs?: number;
  /** Called once, just before the words go to Nomi. */
  onSend?(): void;
  now?: () => number;
}

export function answerTurn<F>(text: string, options: TurnOptions<F>): ReadableStream<string | F> {
  const now = options.now ?? (() => performance.now());
  let cue: ReturnType<typeof setTimeout> | undefined;
  let settle: ReturnType<typeof setTimeout> | undefined;
  let open = true;
  let sent = false;
  return new ReadableStream<string | F>({
    start(controller) {
      const push = (chunk: string | F) => {
        if (!open) return;
        try { controller.enqueue(chunk); } catch { open = false; }
      };
      const finish = () => {
        clearTimeout(cue);
        clearTimeout(settle);
        if (!open) return;
        open = false;
        try { controller.close(); } catch { /* the reader already went away */ }
      };
      if (options.thinkingCueMs > 0) {
        cue = setTimeout(() => {
          if (!open) return;
          options.metrics.thinkingCues += 1;
          push(options.thinkingCue?.() ?? THINKING_CUES[0]!);
          push(options.flush);
        }, options.thinkingCueMs);
      }
      const send = () => {
        if (!open || sent) return;
        sent = true;
        options.metrics.turns += 1;
        options.onSend?.();
        const started = now();
        // Not awaited: start() must not hold the stream until Nomi answers, or the cue could never be read.
        void options.reply(text).then(
          reply => {
            options.metrics.addNomi(now() - started);
            const spoken = speakable(reply);
            if (spoken) push(spoken);
            finish();
          },
          (error: unknown) => {
            options.metrics.nomiErrors += 1;
            push(lineForError(error instanceof NomiError ? error.kind : undefined));
            finish();
          },
        );
      };
      const settleMs = options.settleMs ?? 0;
      if (settleMs > 0) settle = setTimeout(send, settleMs);
      else send();
    },
    cancel() {
      open = false;
      clearTimeout(cue);
      clearTimeout(settle);
      // Words that never reached Nomi go with the caller's next turn.
      if (!sent) options.metrics.heldTurns += 1;
    },
  });
}
