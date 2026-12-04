import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ReadableStream } from 'node:stream/web';
import { AudioFrame } from '@livekit/rtc-node';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PreparedLines, PreparedSpeech, speakPrepared, type SpeechSource } from '../src/voice/prepared.js';
import { quietVoiceLogs } from '../src/voice/session.js';
import { SPEECH_SAMPLE_RATE, StreamingSpeech, openaiSpeechTransport, type SpeechRequest, type SpeechResponse, type SpeechTransport } from '../src/voice/tts.js';
import { GENDER_VOICES, genderOf, voiceFor } from '../src/voice/voices.js';

beforeAll(() => quietVoiceLogs());

/** 20 ms of 24 kHz mono 16-bit audio. */
const FRAME_BYTES = (SPEECH_SAMPLE_RATE / 50) * 2;
const later = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** A gate the test opens when it wants the next part of a body to arrive. */
function gate(): { wait: Promise<void>; open(): void } {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

interface FakeAttempt { request: SpeechRequest; aborted: () => boolean }

/** A speech endpoint in memory. Each attempt takes the next script: a status, then body parts with waits in between. */
function fakeTransport(scripts: Array<{ status?: number; fail?: boolean; parts?: Array<Uint8Array | Promise<void>> }>): { transport: SpeechTransport; attempts: FakeAttempt[] } {
  const attempts: FakeAttempt[] = [];
  const transport: SpeechTransport = async (request, signal) => {
    const script = scripts[attempts.length] ?? scripts[scripts.length - 1]!;
    attempts.push({ request, aborted: () => signal.aborted });
    if (script.fail) throw new Error('connection refused');
    const parts = script.parts ?? [];
    async function* body(): AsyncGenerator<Uint8Array> {
      for (const part of parts) {
        if (part instanceof Uint8Array) { yield part; continue; }
        await Promise.race([part, new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))]);
      }
    }
    const response: SpeechResponse = { status: script.status ?? 200, body: body(), discard: () => {} };
    return response;
  };
  return { transport, attempts };
}

describe('streaming text to speech', () => {
  it('plays the first frame as soon as it is whole, while the rest of the body is still arriving', async () => {
    const rest = gate();
    // One whole frame, then the rest, then a tail of one sample.
    const { transport, attempts } = fakeTransport([{ parts: [new Uint8Array(FRAME_BYTES), rest.wait, new Uint8Array(FRAME_BYTES + 2)] }]);
    const speech = new StreamingSpeech({ transport, model: 'gpt-4o-mini-tts', voice: 'ash' });
    const stream = speech.synthesize('Hello there.');
    const first = await Promise.race([stream.next(), later(500).then(() => 'still waiting' as const)]);
    if (first === 'still waiting') throw new Error('the first frame waited for the rest of the body');
    expect(first.done).toBe(false);
    expect(first.value!.frame.samplesPerChannel).toBe(SPEECH_SAMPLE_RATE / 50);
    expect(first.value!.final).toBe(false);
    rest.open();
    const frames = [first.value!];
    for await (const audio of stream) frames.push(audio);
    expect(frames.map(f => f.frame.samplesPerChannel)).toEqual([SPEECH_SAMPLE_RATE / 50, SPEECH_SAMPLE_RATE / 50, 1]);
    expect(frames.map(f => f.final)).toEqual([false, false, true]);
    expect(attempts.map(a => a.request)).toEqual([{ model: 'gpt-4o-mini-tts', voice: 'ash', input: 'Hello there.' }]);
  });

  it('keeps a body split in the middle of a sample whole', async () => {
    const { transport } = fakeTransport([{ parts: [new Uint8Array(FRAME_BYTES + 1), new Uint8Array(FRAME_BYTES - 1)] }]);
    const audio = await new StreamingSpeech({ transport, model: 'm', voice: 'v' }).synthesize('Hi.').collect();
    expect(audio.samplesPerChannel).toBe(SPEECH_SAMPLE_RATE / 25);
  });

  it('does not try again after a refusal, and reports it', async () => {
    const { transport, attempts } = fakeTransport([{ status: 401 }]);
    const stream = new StreamingSpeech({ transport, model: 'm', voice: 'v' }).synthesize('Hi.');
    const frames = [];
    for await (const audio of stream) frames.push(audio);
    expect(frames).toEqual([]);
    expect(attempts).toHaveLength(1);
    expect(stream.error?.name).toBe('APIStatusError');
  });

  it('tries again when the connection failed before any audio', async () => {
    const { transport, attempts } = fakeTransport([{ fail: true }, { parts: [new Uint8Array(FRAME_BYTES)] }]);
    const audio = await new StreamingSpeech({ transport, model: 'm', voice: 'v' }).synthesize('Hi.').collect();
    expect(attempts).toHaveLength(2);
    expect(audio.samplesPerChannel).toBe(SPEECH_SAMPLE_RATE / 50);
  });

  it('gives up a body that stalls after audio played, without playing it twice', async () => {
    const never = gate();
    const { transport, attempts } = fakeTransport([{ parts: [new Uint8Array(FRAME_BYTES * 3), never.wait] }]);
    const stream = new StreamingSpeech({ transport, model: 'm', voice: 'v', readIdleMs: 40 }).synthesize('Hi.');
    const frames = [];
    for await (const audio of stream) frames.push(audio);
    expect(frames).toHaveLength(3);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.aborted()).toBe(true);
    expect(stream.error?.name).toBe('APIConnectionError');
  });

  it('stops the request when the speech is closed', async () => {
    const never = gate();
    const { transport, attempts } = fakeTransport([{ parts: [new Uint8Array(FRAME_BYTES * 2), never.wait] }]);
    const speech = new StreamingSpeech({ transport, model: 'm', voice: 'v' });
    const stream = speech.synthesize('Hi.');
    await stream.next();
    await speech.close();
    for await (const _ of stream) { /* drain */ }
    expect(attempts[0]!.aborted()).toBe(true);
    expect(stream.error).toBeUndefined();
  });
});

describe('the OpenAI speech request', () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  it('asks for PCM with the key, streams the body, and reuses one connection', async () => {
    const seen: Array<{ auth: string | undefined; body: Record<string, unknown>; socket: unknown }> = [];
    const second = gate();
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', async () => {
        seen.push({ auth: req.headers.authorization, body: JSON.parse(raw) as Record<string, unknown>, socket: req.socket });
        res.writeHead(200, { 'content-type': 'audio/pcm' });
        res.write(Buffer.alloc(FRAME_BYTES));
        await second.wait;
        res.end(Buffer.alloc(FRAME_BYTES));
      });
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', () => resolve()));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const transport = openaiSpeechTransport({ apiKey: 'test-key', origin });
    const speech = new StreamingSpeech({ transport, model: 'gpt-4o-mini-tts', voice: 'coral' });

    const stream = speech.synthesize('One.');
    // The first part arrived while the server still holds the rest.
    const first = await stream.next();
    expect(first.value!.frame.samplesPerChannel).toBe(SPEECH_SAMPLE_RATE / 50);
    second.open();
    for await (const _ of stream) { /* drain */ }
    await later(20);
    await speech.synthesize('Two.').collect();

    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({ auth: 'Bearer test-key', body: { model: 'gpt-4o-mini-tts', voice: 'coral', input: 'One.', response_format: 'pcm' } });
    expect(seen[1]!.socket).toBe(seen[0]!.socket);
  });
});

/** A synthesis in memory: frames are handed out as the test releases them. */
class FakeSource implements SpeechSource {
  error: Error | undefined;
  closed = false;
  private readonly queue: Array<AudioFrame | 'end' | Error> = [];
  private wake: (() => void) | undefined;

  push(...items: Array<AudioFrame | 'end' | Error>): void {
    this.queue.push(...items);
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.push('end');
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<{ frame: AudioFrame }> {
    for (;;) {
      const item = this.queue.shift();
      if (item === undefined) { await new Promise<void>(resolve => { this.wake = resolve; }); continue; }
      if (item === 'end') return;
      if (item instanceof Error) { this.error = item; return; }
      yield { frame: item };
    }
  }
}

const tone = (n: number) => new AudioFrame(new Int16Array(480).fill(n), SPEECH_SAMPLE_RATE, 1, 480);

async function read(stream: ReadableStream<AudioFrame>): Promise<number[]> {
  const out: number[] = [];
  for await (const frame of stream) out.push(frame.data[0]!);
  return out;
}

describe('speech prepared ahead', () => {
  it('plays audio that is ready from memory', async () => {
    const source = new FakeSource();
    const prepared = new PreparedSpeech(source, { firstFrameMs: 1000 });
    source.push(tone(1), tone(2), tone(3), 'end');
    await later(5);
    expect(prepared.ready).toBe(true);
    expect(await read(prepared.stream(() => { throw new Error('not expected'); }))).toEqual([1, 2, 3]);
  });

  it('plays what has arrived at once and the rest as it comes', async () => {
    const source = new FakeSource();
    const prepared = new PreparedSpeech(source, { firstFrameMs: 1000 });
    source.push(tone(1));
    const reader = prepared.stream(() => {}).getReader();
    expect((await reader.read()).value!.data[0]).toBe(1);
    const next = reader.read();
    source.push(tone(2), 'end');
    expect((await next).value!.data[0]).toBe(2);
    expect((await reader.read()).done).toBe(true);
  });

  it('asks for the live line when the making fails before a frame was played', async () => {
    const source = new FakeSource();
    const prepared = new PreparedSpeech(source, { firstFrameMs: 1000 });
    let live = 0;
    const played = read(prepared.stream(() => { live += 1; }));
    source.push(new Error('refused'));
    expect(await played).toEqual([]);
    expect(live).toBe(1);
    expect(prepared.usable).toBe(false);
  });

  it('gives up when no audio arrives in time', async () => {
    const source = new FakeSource();
    const prepared = new PreparedSpeech(source, { firstFrameMs: 30 });
    await later(60);
    expect(source.closed).toBe(true);
    expect(prepared.usable).toBe(false);
  });

  it('is not usable when the making broke part way, so a clipped line is never started', async () => {
    const source = new FakeSource();
    const prepared = new PreparedSpeech(source, { firstFrameMs: 1000 });
    source.push(tone(1), new Error('stalled'));
    await later(5);
    expect(prepared.usable).toBe(false);
  });

  it('stops a making still in progress when closed', async () => {
    const source = new FakeSource();
    const prepared = new PreparedSpeech(source, { firstFrameMs: 1000 });
    prepared.close();
    expect(source.closed).toBe(true);
  });
});

describe('the call voice', () => {
  it('reads the genders the Nomi API gives, in any spelling', () => {
    expect(genderOf('Female')).toBe('female');
    expect(genderOf('Male')).toBe('male');
    expect(genderOf('Non Binary')).toBe('non_binary');
    expect(genderOf('non-binary')).toBe('non_binary');
    expect(genderOf('Other')).toBeUndefined();
    expect(genderOf(null)).toBeUndefined();
  });

  it('picks a stock voice by gender and the default when the gender is unknown', () => {
    expect(voiceFor('Female', 'verse')).toBe(GENDER_VOICES.female);
    expect(voiceFor('Male', 'verse')).toBe(GENDER_VOICES.male);
    expect(voiceFor('Non Binary', 'verse')).toBe(GENDER_VOICES.non_binary);
    expect(voiceFor(undefined, 'verse')).toBe('verse');
    expect(voiceFor('Other', 'verse')).toBe('verse');
    expect(new Set(Object.values(GENDER_VOICES)).size).toBe(3);
  });

  it('takes a configured voice for a gender, and the default for a gender left out', () => {
    expect(voiceFor('Male', 'verse', { male: 'onyx' })).toBe('onyx');
    expect(voiceFor('Female', 'verse', { male: 'onyx' })).toBe('verse');
  });
});

/** A text stream the test feeds by hand and closes when it wants. */
function textStream(): { stream: ReadableStream<string>; push(text: string): void; close(): void } {
  let controller!: ReadableStreamDefaultController<string>;
  const stream = new ReadableStream<string>({ start(c) { controller = c; } });
  return { stream, push: text => controller.enqueue(text), close: () => controller.close() };
}

async function readText(stream: ReadableStream<string>): Promise<string> {
  let out = '';
  for await (const chunk of stream) out += chunk;
  return out;
}

describe('fixed lines made once per voice', () => {
  function lines() {
    const made: Array<{ voice: string; text: string; source: FakeSource }> = [];
    const prepared = new PreparedLines((voice, text) => {
      const source = new FakeSource();
      made.push({ voice, text, source });
      return source;
    }, { firstFrameMs: 1000 });
    return { prepared, made };
  }

  it('makes each line once per voice and plays it only once all of it is in', async () => {
    const { prepared, made } = lines();
    prepared.prepare('ash', ['One sec.', 'Just a second.']);
    prepared.prepare('ash', ['One sec.', 'Just a second.']);
    prepared.prepare('coral', ['One sec.']);
    expect(made.map(m => `${m.voice}:${m.text}`)).toEqual(['ash:One sec.', 'ash:Just a second.', 'coral:One sec.']);
    expect(prepared.play('ash', 'One sec.')).toBeUndefined();
    made[0]!.source.push(tone(7), tone(8), 'end');
    await later(5);
    expect(await read(prepared.play('ash', ' One sec. ')!)).toEqual([7, 8]);
    // Played again, from the same audio.
    expect(await read(prepared.play('ash', 'One sec.')!)).toEqual([7, 8]);
    expect(prepared.play('coral', 'One sec.')).toBeUndefined();
  });

  it('makes a line again after its making failed', async () => {
    const { prepared, made } = lines();
    prepared.prepare('ash', ['One sec.']);
    made[0]!.source.push(new Error('refused'));
    await later(5);
    prepared.prepare('ash', ['One sec.']);
    expect(made).toHaveLength(2);
  });

  it('knows which text could still become one of a voice\'s lines', () => {
    const { prepared } = lines();
    prepared.prepare('ash', ['Mm, one moment.']);
    expect(prepared.couldBe('ash', '')).toBe(true);
    expect(prepared.couldBe('ash', 'Mm, one')).toBe(true);
    expect(prepared.couldBe('ash', 'Mm, one moment.')).toBe(true);
    expect(prepared.couldBe('ash', 'Mm, two')).toBe(false);
    expect(prepared.couldBe('coral', 'Mm')).toBe(false);
  });
});

describe('the text to speech node of a call', () => {
  const memory = (ready: Record<string, number[]>) => ({
    couldBe: (text: string) => Object.keys(ready).some(line => line.startsWith(text.trim())),
    play: (text: string) => ready[text.trim()] ? new ReadableStream<AudioFrame>({
      start(controller) { for (const n of ready[text.trim()]!) controller.enqueue(tone(n)); controller.close(); },
    }) : undefined,
  });

  it('plays a prepared line from memory, whatever chunks it came in', async () => {
    const text = textStream();
    const synthesized: string[] = [];
    const done = speakPrepared(text.stream, memory({ 'Mm, one moment.': [4, 5] }), async rest => { synthesized.push(await readText(rest)); return null; });
    text.push('Mm, one ');
    text.push('moment.');
    text.close();
    expect(await read((await done)!)).toEqual([4, 5]);
    expect(synthesized).toEqual([]);
  });

  it('hands other text to synthesis at once, without waiting for the rest of it', async () => {
    const text = textStream();
    let handed: ReadableStream<string> | undefined;
    const node = speakPrepared(text.stream, memory({ 'Mm, one moment.': [1] }), async rest => { handed = rest; return null; });
    text.push('Hello there. ');
    await node;
    expect(handed).toBeDefined();
    const reader = handed!.getReader();
    expect((await reader.read()).value).toBe('Hello there. ');
    text.push('How are you?');
    expect((await reader.read()).value).toBe('How are you?');
    text.close();
    expect((await reader.read()).done).toBe(true);
  });

  it('synthesizes a line whose audio is not ready, and a line that turned out longer', async () => {
    const notReady = textStream();
    const said: string[] = [];
    const lines = { couldBe: () => true, play: () => undefined };
    const first = speakPrepared(notReady.stream, lines, async rest => { said.push(await readText(rest)); return null; });
    notReady.push('One sec.');
    notReady.close();
    await first;
    const longer = textStream();
    const second = speakPrepared(longer.stream, memory({ 'One sec.': [1] }), async rest => { said.push(await readText(rest)); return null; });
    longer.push('One sec.');
    longer.push(' Then more.');
    longer.close();
    await second;
    expect(said).toEqual(['One sec.', 'One sec. Then more.']);
  });
});

it('uses an explicit allowed voice instead of gender and keeps Automatic or invalid saved values compatible', () => {
  expect(voiceFor('Female', 'coral', GENDER_VOICES, 'ash')).toBe('ash');
  expect(voiceFor('Male', 'coral', GENDER_VOICES, 'alloy')).toBe('alloy');
  expect(voiceFor('Female', 'coral', GENDER_VOICES, null)).toBe('coral');
  expect(voiceFor('Male', 'coral', GENDER_VOICES, 'unknown')).toBe('ash');
});
