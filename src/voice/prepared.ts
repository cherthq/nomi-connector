import { AudioFrame } from '@livekit/rtc-node';
import { ReadableStream } from 'node:stream/web';

/**
 * Speech made before it is needed, kept in memory and played when asked. The greeting is known while the call is being
 * prepared, seconds before Chert reports `bridge_ready`, so its audio is usually complete by then and plays at once
 * instead of waiting for text to speech.
 *
 * Playing it while it is still being made is fine: what has arrived plays, and the rest follows as it arrives. When
 * the making fails before anything was played, the caller is told so it can say the line live instead. A clipped line
 * is never played on purpose: once the making has failed, `usable` is false.
 */

/** A synthesis in progress: its frames as they come, the error it ended with, and a way to stop it. */
export interface SpeechSource extends AsyncIterable<{ frame: AudioFrame }> {
  readonly error?: Error | undefined;
  close(): void;
}

export interface PreparedOptions {
  /** Give up when no audio arrived this long after the making started, so a stalled request cannot hold the line. */
  firstFrameMs: number;
}

export class PreparedSpeech {
  private readonly frames: AudioFrame[] = [];
  private state: 'making' | 'ready' | 'failed' = 'making';
  private readonly waiting = new Set<() => void>();
  private readonly firstFrame: ReturnType<typeof setTimeout>;

  constructor(private readonly source: SpeechSource, options: PreparedOptions) {
    this.firstFrame = setTimeout(() => { if (!this.frames.length) this.source.close(); }, options.firstFrameMs);
    this.firstFrame.unref?.();
    void this.fill();
  }

  /** False once the making failed: the line should be said live. */
  get usable(): boolean {
    return this.state !== 'failed';
  }

  /** True once every frame is in memory. */
  get ready(): boolean {
    return this.state === 'ready';
  }

  /**
   * The audio, from the first frame: what is ready at once, the rest as it arrives. When the making fails before a frame
   * was read, the stream ends empty and `unplayable` is called once.
   */
  stream(unplayable: () => void): ReadableStream<AudioFrame> {
    let next = 0;
    return new ReadableStream<AudioFrame>({
      pull: async controller => {
        for (;;) {
          if (next < this.frames.length) {
            // A fresh frame over the same samples: a line played more than once never shares a frame's own state.
            const frame = this.frames[next]!;
            controller.enqueue(new AudioFrame(frame.data, frame.sampleRate, frame.channels, frame.samplesPerChannel));
            next += 1;
            return;
          }
          if (this.state !== 'making') {
            controller.close();
            if (next === 0) unplayable();
            return;
          }
          await new Promise<void>(resolve => this.waiting.add(resolve));
        }
      },
    });
  }

  /** Stops a making still in progress. */
  close(): void {
    clearTimeout(this.firstFrame);
    if (this.state === 'making') this.source.close();
  }

  private async fill(): Promise<void> {
    try {
      for await (const audio of this.source) {
        this.frames.push(audio.frame);
        clearTimeout(this.firstFrame);
        this.wake();
      }
    } catch {
      // Reported below through the state.
    }
    clearTimeout(this.firstFrame);
    this.state = this.frames.length && !this.source.error ? 'ready' : 'failed';
    this.wake();
  }

  private wake(): void {
    const waiting = [...this.waiting];
    this.waiting.clear();
    for (const resolve of waiting) resolve();
  }
}

/**
 * Short fixed lines of the connector (the thinking cues, the warning before the call's time runs out), made once per
 * voice for the whole process and then played from memory, so a cue is heard when it is due and not a text to speech
 * request later. A line whose making failed is made again the next time it is prepared.
 */
export class PreparedLines {
  private readonly lines = new Map<string, PreparedSpeech>();

  constructor(private readonly make: (voice: string, text: string) => SpeechSource, private readonly options: PreparedOptions) {}

  /** Starts making each line that is neither ready nor being made. */
  prepare(voice: string, texts: readonly string[]): void {
    for (const text of texts) {
      const key = lineKey(voice, text);
      if (this.lines.get(key)?.usable) continue;
      this.lines.set(key, new PreparedSpeech(this.make(voice, text), this.options));
    }
  }

  /** The line's audio once all of it is in memory. Undefined otherwise: the line is then made live. */
  play(voice: string, text: string): ReadableStream<AudioFrame> | undefined {
    const line = this.lines.get(lineKey(voice, text));
    return line?.ready ? line.stream(() => {}) : undefined;
  }

  /** True while the text could still grow into one of this voice's lines. */
  couldBe(voice: string, text: string): boolean {
    const prefix = lineKey(voice, text.trimStart());
    for (const key of this.lines.keys()) if (key.startsWith(prefix)) return true;
    return false;
  }
}

const lineKey = (voice: string, text: string) => `${voice}\n${text.trim()}`;

/**
 * The text to speech node of a call: a segment that is exactly a prepared line plays from memory; any other text is
 * synthesized as usual. Text is held back only while it could still be a prepared line, so a reply is not delayed.
 */
export async function speakPrepared(
  text: ReadableStream<string> | AsyncIterable<string>,
  lines: { couldBe(text: string): boolean; play(text: string): ReadableStream<AudioFrame> | undefined },
  synthesize: (text: ReadableStream<string>) => Promise<ReadableStream<AudioFrame> | null>,
): Promise<ReadableStream<AudioFrame> | null> {
  const reader = text[Symbol.asyncIterator]();
  let held = '';
  for (;;) {
    const { done, value } = await reader.next();
    if (done) {
      const prepared = lines.play(held);
      if (prepared) return prepared;
      return synthesize(new ReadableStream<string>({
        start(controller) {
          if (held) controller.enqueue(held);
          controller.close();
        },
      }));
    }
    held += value;
    if (!lines.couldBe(held)) break;
  }
  // Not a prepared line: what was held goes first, then the rest of the segment as it comes.
  let first: string | undefined = held;
  return synthesize(new ReadableStream<string>({
    async pull(controller) {
      if (first !== undefined) {
        controller.enqueue(first);
        first = undefined;
        return;
      }
      const { done, value } = await reader.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel() {
      await reader.return?.();
    },
  }));
}
