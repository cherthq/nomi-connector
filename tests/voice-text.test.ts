import { ReadableStream } from 'node:stream/web';
import { describe, expect, it } from 'vitest';
import { NomiError } from '../src/nomi/client.js';
import { CallMetrics, percentile } from '../src/voice/metrics.js';
import { THINKING_CUES, ThinkingCues, greetingFor, lineForError, speakable } from '../src/voice/speech.js';
import { answerTurn } from '../src/voice/turn.js';
import { quietMoment, unsentUserTurn } from '../src/voice/session.js';
import { llm } from '@livekit/agents';

describe('speakable replies', () => {
  it('drops roleplay actions between asterisks and keeps the words', () => {
    expect(speakable('*smiles warmly* Hey you! *leans in* How was the day?')).toBe('Hey you! How was the day?');
    expect(speakable('I missed you *hugs*.')).toBe('I missed you.');
  });

  it('keeps bold words and drops markup characters', () => {
    expect(speakable('That is **really** good. # Note: _yes_')).toBe('That is really good. Note: yes');
  });

  it('drops emoji, flags, skin tones and joiners', () => {
    expect(speakable('Love it 😍👍🏽 see you 🇬🇧 👩‍💻 soon ❤️')).toBe('Love it see you soon');
  });

  it('drops links', () => {
    expect(speakable('Look at https://example.com/a?b=c and www.example.org now')).toBe('Look at and now');
  });

  it('returns nothing when only actions or emoji are left', () => {
    expect(speakable('*nods* 😊')).toBe('');
  });

  it('keeps ordinary punctuation and numbers', () => {
    expect(speakable("It's 3:30, isn't it? Yes - 42.")).toBe("It's 3:30, isn't it? Yes - 42.");
  });
});

describe('connector lines', () => {
  it('greets with a cleaned Nomi name on the Chert line', () => {
    expect(greetingFor('Ava')).toBe('Hi, this is Ava on the Chert line. Go ahead.');
    expect(greetingFor('<b>Zoë</b> 💫')).toBe('Hi, this is bZoëb on the Chert line. Go ahead.');
    expect(greetingFor(null)).toBe('Hi, this is your Nomi on the Chert line. Go ahead.');
  });

  it('varies the thinking cue and never says the same one twice in a row', () => {
    const cues = new ThinkingCues();
    let last = '';
    const said = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const cue = cues.next();
      expect(cue).not.toBe(last);
      last = cue;
      said.add(cue);
    }
    expect(said.size).toBe(THINKING_CUES.length);
    // Even a picker that always draws the first choice alternates.
    const fixed = new ThinkingCues(() => 0);
    expect([fixed.next(), fixed.next(), fixed.next()]).toEqual([THINKING_CUES[0], THINKING_CUES[1], THINKING_CUES[0]]);
    const top = new ThinkingCues(() => 0.999999);
    expect(top.next()).toBe(THINKING_CUES[THINKING_CUES.length - 1]);
  });

  it('keeps every thinking cue short and neutral', () => {
    for (const cue of THINKING_CUES) {
      expect(cue.length).toBeLessThan(25);
      expect(cue).not.toMatch(/nomi|I am|I'm/i);
    }
  });

  it('has a short line for every Nomi failure', () => {
    for (const kind of ['busy', 'rate_limited', 'quota_exhausted', 'unauthorized', 'not_found', 'too_long', 'no_reply', 'uncertain', 'rejected'] as const) {
      const line = lineForError(kind);
      expect(line.length).toBeGreaterThan(10);
      expect(line.length).toBeLessThan(90);
      expect(line).not.toMatch(/contact|support/i);
    }
    expect(lineForError(undefined)).toBe(lineForError('rejected'));
  });
});

const FLUSH = Symbol('flush');

async function collect(stream: ReadableStream<string | typeof FLUSH>): Promise<(string | typeof FLUSH)[]> {
  const out: (string | typeof FLUSH)[] = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}

const later = <T>(ms: number, value: T) => new Promise<T>(resolve => setTimeout(() => resolve(value), ms));

describe('a call turn', () => {
  it('speaks a fast reply with no cue and records the Nomi time', async () => {
    const metrics = new CallMetrics();
    const sent: string[] = [];
    const out = await collect(answerTurn('hello', { reply: async text => { sent.push(text); return '*waves* Hi there!'; }, thinkingCueMs: 200, flush: FLUSH, metrics }));
    expect(out).toEqual(['Hi there!']);
    expect(sent).toEqual(['hello']);
    expect(metrics.turns).toBe(1);
    expect(metrics.thinkingCues).toBe(0);
    expect(metrics.toRecord().nomi_p50_ms).toBeGreaterThanOrEqual(0);
  });

  it('speaks the cue first and flushes it when the reply is slow', async () => {
    const metrics = new CallMetrics();
    const out = await collect(answerTurn('hello', { reply: () => later(150, 'Here I am.'), thinkingCueMs: 30, flush: FLUSH, metrics }));
    expect(out).toEqual([THINKING_CUES[0], FLUSH, 'Here I am.']);
    expect(metrics.thinkingCues).toBe(1);
  });

  it('speaks the cue the call picked, and sends only the caller words to Nomi', async () => {
    const metrics = new CallMetrics();
    const sent: string[] = [];
    const out = await collect(answerTurn('hello', {
      reply: text => { sent.push(text); return later(120, 'Here.'); }, thinkingCueMs: 20, thinkingCue: () => 'Hold on a moment.', flush: FLUSH, metrics,
    }));
    expect(out).toEqual(['Hold on a moment.', FLUSH, 'Here.']);
    expect(sent).toEqual(['hello']);
  });

  it('never speaks the cue when it is off', async () => {
    const metrics = new CallMetrics();
    const out = await collect(answerTurn('hello', { reply: () => later(80, 'Done.'), thinkingCueMs: 0, flush: FLUSH, metrics }));
    expect(out).toEqual(['Done.']);
  });

  it('says the connector line for a Nomi failure', async () => {
    const metrics = new CallMetrics();
    const out = await collect(answerTurn('hello', { reply: () => Promise.reject(new NomiError('busy', 'NomiStillResponding', 409)), thinkingCueMs: 0, flush: FLUSH, metrics }));
    expect(out).toEqual([lineForError('busy')]);
    expect(metrics.nomiErrors).toBe(1);
  });

  it('lets the Nomi request finish when the caller talks over the answer', async () => {
    const metrics = new CallMetrics();
    let finished = false;
    const stream = answerTurn('hello', {
      reply: () => later(100, 'Long answer.').then(value => { finished = true; return value; }), thinkingCueMs: 20, flush: FLUSH, metrics,
    });
    const reader = stream.getReader();
    expect((await reader.read()).value).toBe(THINKING_CUES[0]);
    await reader.cancel();
    await later(150, undefined);
    expect(finished).toBe(true);
    expect(metrics.toRecord().nomi_p50_ms).toBeGreaterThanOrEqual(90);
  });

  it('never sends words to Nomi when the caller goes on talking within the settle window', async () => {
    const metrics = new CallMetrics();
    const sent: string[] = [];
    let marked = 0;
    const stream = answerTurn('Hello, can you hear me?', {
      reply: async text => { sent.push(text); return 'Yes.'; }, thinkingCueMs: 0, flush: FLUSH, metrics, settleMs: 50, onSend: () => { marked += 1; },
    });
    await stream.getReader().cancel();
    await later(100, undefined);
    expect(sent).toEqual([]);
    expect(marked).toBe(0);
    expect(metrics.toRecord()).toMatchObject({ turns: 0, held_turns: 1 });
  });

  it('sends once after the settle window and marks the words sent', async () => {
    const metrics = new CallMetrics();
    const sent: string[] = [];
    let marked = 0;
    const out = await collect(answerTurn('hi', {
      reply: async text => { sent.push(text); return 'Hey.'; }, thinkingCueMs: 0, flush: FLUSH, metrics, settleMs: 30, onSend: () => { marked += 1; },
    }));
    expect(out).toEqual(['Hey.']);
    expect(sent).toEqual(['hi']);
    expect(marked).toBe(1);
    expect(metrics.toRecord()).toMatchObject({ turns: 1, held_turns: 0 });
  });
});

describe('caller words for the next Nomi message', () => {
  it('joins every caller message after the last one that reached Nomi, oldest first', () => {
    const ctx = llm.ChatContext.empty();
    const first = ctx.addMessage({ role: 'user', content: 'My cat is Pepper.' });
    ctx.addMessage({ role: 'assistant', content: 'Cute!' });
    ctx.addMessage({ role: 'user', content: 'Hello, can you hear me?' });
    ctx.addMessage({ role: 'user', content: 'I would like to hear about your day.' });
    const pending = unsentUserTurn(ctx, new Set([first.id]));
    expect(pending?.text).toBe('Hello, can you hear me? I would like to hear about your day.');
    expect(pending?.ids).toHaveLength(2);
    expect(unsentUserTurn(ctx, new Set([first.id, ...pending!.ids]))).toBeUndefined();
    expect(unsentUserTurn(ctx, new Set())?.text).toBe('My cat is Pepper. Hello, can you hear me? I would like to hear about your day.');
  });
});

describe('a connector line said on its own', () => {
  it('waits for a moment when nobody talks and no answer is on its way', () => {
    expect(quietMoment('listening', 'listening')).toBe(true);
    expect(quietMoment('listening', 'idle')).toBe(true);
    expect(quietMoment('speaking', 'listening')).toBe(false);
    expect(quietMoment('listening', 'thinking')).toBe(false);
    expect(quietMoment('listening', 'speaking')).toBe(false);
    expect(quietMoment('listening', 'initializing')).toBe(false);
  });
});

describe('call metrics', () => {
  it('reports counts and percentiles in whole milliseconds, no words', () => {
    const metrics = new CallMetrics();
    metrics.turns = 3;
    for (const ms of [900.4, 1200, 3000]) metrics.addFirstAudio(ms);
    metrics.addNomi(4000);
    metrics.greetingMs = 812.6;
    metrics.greetingPrepared = true;
    expect(metrics.toRecord()).toEqual({
      turns: 3, interruptions: 0, thinking_cues: 0, nomi_errors: 0, held_turns: 0, notices: 0, first_audio_p50_ms: 1200, first_audio_max_ms: 3000,
      nomi_p50_ms: 4000, nomi_max_ms: 4000, greeting_ms: 813, greeting_prepared: 1,
    });
    metrics.greetingPrepared = false;
    expect(metrics.toRecord().greeting_prepared).toBe(0);
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
  });
});
