import { APIConnectionError, APIStatusError, AudioByteStream, DEFAULT_API_CONNECT_OPTIONS, shortuuid, tts, type APIConnectOptions } from '@livekit/agents';
import type { AudioFrame } from '@livekit/rtc-node';
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';

/**
 * OpenAI text to speech that plays as it arrives. The speech endpoint streams raw PCM, so the first words can play while
 * the rest of the sentence is still being made; waiting for the whole body first (as a plain request does) adds the
 * time it takes to make the sentence before anything is heard. Measured on one short line: first byte about 0.86 s,
 * whole body about 1.57 s.
 *
 * It stays a non-streaming text to speech for the voice session, so the session splits a reply into sentences and
 * starts every sentence at once, playing them in order: the first sentence is heard while later ones are being made.
 *
 * Requests share a pool of kept-alive connections, so a reply does not pay for a new TLS connection when an earlier
 * request of the process left one open.
 */

export const SPEECH_SAMPLE_RATE = 24_000;
/** 20 ms frames: the first audio leaves as soon as 20 ms of it has arrived. */
const FRAME_SAMPLES = SPEECH_SAMPLE_RATE / 50;
/** A body that stops arriving for this long is given up, so a stalled request cannot hold a turn in silence. */
const READ_IDLE_MS = 5000;

export interface SpeechRequest {
  model: string;
  voice: string;
  input: string;
}

export interface SpeechResponse {
  status: number;
  /** Raw 24 kHz mono 16-bit PCM as it arrives. Ends early, with an error, when the request is aborted. */
  body: AsyncIterable<Uint8Array>;
  /** Releases the connection without reading the rest. */
  discard(): void;
}

/** Sends one speech request; the signal aborts it at any point. */
export type SpeechTransport = (request: SpeechRequest, signal: AbortSignal) => Promise<SpeechResponse>;

export interface OpenAISpeechOptions {
  apiKey: string;
  /** Default https://api.openai.com. */
  origin?: string;
}

/** The OpenAI speech endpoint over one pool of kept-alive connections for the whole process. */
export function openaiSpeechTransport(options: OpenAISpeechOptions): SpeechTransport {
  const url = new URL('/v1/audio/speech', options.origin ?? 'https://api.openai.com');
  const secure = url.protocol === 'https:';
  // Idle connections are closed after a minute, before the far end is likely to drop them under a request.
  const pool = secure
    ? new HttpsAgent({ keepAlive: true, maxFreeSockets: 4, timeout: 60_000 })
    : new HttpAgent({ keepAlive: true, maxFreeSockets: 4, timeout: 60_000 });
  const send = secure ? httpsRequest : httpRequest;
  return (request, signal) => new Promise<SpeechResponse>((resolve, reject) => {
    const body = JSON.stringify({ model: request.model, voice: request.voice, input: request.input, response_format: 'pcm' });
    const req = send(url, {
      method: 'POST', agent: pool, signal,
      headers: { authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, (res: IncomingMessage) => resolve({ status: res.statusCode ?? 0, body: res, discard: () => res.destroy() }));
    req.on('error', reject);
    req.end(body);
  });
}

export interface StreamingSpeechOptions {
  transport: SpeechTransport;
  model: string;
  voice: string;
  /** Overrides the read idle limit; tests use a short one. */
  readIdleMs?: number;
}

export class StreamingSpeech extends tts.TTS {
  label = 'nomi-connector.StreamingSpeech';
  private readonly closing = new AbortController();

  constructor(readonly options: StreamingSpeechOptions) {
    super(SPEECH_SAMPLE_RATE, 1, { streaming: false });
    // A failed synthesis is reported on its own stream (its `error`), which every user here reads. Without a listener
    // the emitter would throw instead; the voice session adds its own listener when it uses this instance.
    this.on('error', () => undefined);
  }

  override get model(): string {
    return this.options.model;
  }

  override get provider(): string {
    return 'api.openai.com';
  }

  get voice(): string {
    return this.options.voice;
  }

  synthesize(text: string, connOptions?: APIConnectOptions, abortSignal?: AbortSignal): SpeechChunks {
    const signal = abortSignal ? AbortSignal.any([abortSignal, this.closing.signal]) : this.closing.signal;
    return new SpeechChunks(this, text, connOptions, signal);
  }

  stream(): tts.SynthesizeStream {
    // The voice session wraps a non-streaming text to speech in its own sentence splitter, which calls synthesize.
    throw new Error('StreamingSpeech is used sentence by sentence through synthesize');
  }

  override async close(): Promise<void> {
    this.closing.abort();
  }
}

export class SpeechChunks extends tts.ChunkedStream {
  label = 'nomi-connector.SpeechChunks';

  constructor(private readonly speech: StreamingSpeech, text: string, private readonly conn: APIConnectOptions = DEFAULT_API_CONNECT_OPTIONS, signal?: AbortSignal) {
    super(text, speech, conn, signal);
  }

  protected async run(): Promise<void> {
    const requestId = shortuuid();
    const local = new AbortController();
    const stop = () => local.abort();
    if (this.abortSignal.aborted) return;
    this.abortSignal.addEventListener('abort', stop, { once: true });
    let timer = setTimeout(stop, this.conn.timeoutMs);
    // Nothing has played yet, so a failed attempt may be made again. Once a frame is out, a new attempt would repeat it.
    let played = false;
    try {
      let response: SpeechResponse;
      try {
        response = await this.speech.options.transport({ model: this.speech.options.model, voice: this.speech.options.voice, input: this.inputText }, local.signal);
      } catch {
        if (this.abortSignal.aborted) return;
        throw new APIConnectionError({ message: 'speech request failed' });
      }
      if (response.status !== 200) {
        response.discard();
        throw new APIStatusError({ message: 'speech request refused', options: { statusCode: response.status } });
      }
      const idleMs = this.speech.options.readIdleMs ?? READ_IDLE_MS;
      const bytes = new AudioByteStream(SPEECH_SAMPLE_RATE, 1, FRAME_SAMPLES);
      let held: AudioFrame | undefined;
      // The last frame is held back so the final one can be marked as final.
      const put = (frame: AudioFrame) => {
        if (held) {
          this.queue.put({ requestId, segmentId: requestId, frame: held, final: false });
          played = true;
        }
        held = frame;
      };
      try {
        clearTimeout(timer);
        timer = setTimeout(stop, idleMs);
        for await (const chunk of response.body) {
          clearTimeout(timer);
          timer = setTimeout(stop, idleMs);
          for (const frame of bytes.write(chunk)) put(frame);
        }
      } catch {
        if (this.abortSignal.aborted) return;
        throw new APIConnectionError({ message: 'speech stream broke', options: { retryable: !played && !held } });
      }
      if (local.signal.aborted) {
        if (this.abortSignal.aborted) return;
        throw new APIConnectionError({ message: 'speech stream stalled', options: { retryable: !played && !held } });
      }
      for (const frame of bytes.flush()) put(frame);
      if (held) this.queue.put({ requestId, segmentId: requestId, frame: held, final: true });
    } finally {
      clearTimeout(timer);
      this.abortSignal.removeEventListener('abort', stop);
    }
  }
}
