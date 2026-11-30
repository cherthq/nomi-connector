import type { AudioFrame } from '@livekit/rtc-node';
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
            controller.enqueue(this.frames[next]!);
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
