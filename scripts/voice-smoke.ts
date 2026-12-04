/**
 * Live smoke test of the call voice, with no phone and no Nomi key.
 *
 * It creates a call room on the real LiveKit project, starts the connector's voice session in it with a stub `reply`
 * that answers "You said: <words>", and joins a fake caller under a bridge identity that publishes a short speech clip
 * (synthesized once with OpenAI text to speech and cached). It triggers the greeting directly, as `bridge_ready` would,
 * then checks that the agent's audio is audible, that the stub received a transcript, that a slow reply is preceded by
 * the thinking cue, and that the warning before the call's time runs out is heard at a quiet moment. It prints only
 * timings, the voice chosen, and pass or fail, and removes the room at the end.
 *
 * Timings, all in milliseconds of wall time as the fake caller hears them:
 * - greeting_first_audio_ms: from `greet()` to the first audible greeting audio.
 * - turnN_end_of_speech_to_audio_ms: from the end of the caller's clip to the first audible answer (for turn two, the cue).
 * - turnN_reply_to_audio_ms: from the stub's reply to its first audible audio: text to speech and transport.
 *
 * Run: npx tsx scripts/voice-smoke.ts
 * Environment: LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET, OPENAI_API_KEY. VOICE_SMOKE_CLIP: where to cache the clip
 * (default: a temp folder). VOICE_SMOKE_GENDER: the companion's gender for the voice choice (default Female). Set
 * NODE_ENV=production to keep the LiveKit client's debug lines out of the output.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  AudioFrame, AudioSource, AudioStream, LocalAudioTrack, Room, RoomEvent, TrackKind, TrackPublishOptions, TrackSource, dispose,
  type RemoteParticipant, type RemoteTrack,
} from '@livekit/rtc-node';
import type { Logger } from '../src/log.js';
import { Budget } from '../src/chert/protocol.js';
import { LiveKitRooms } from '../src/voice/room.js';
import { LiveKitVoice } from '../src/voice/session.js';
import { ENDING_SOON } from '../src/voice/speech.js';

const SAMPLE_RATE = 24_000;
const FRAME_MS = 10;
const SAMPLES = (SAMPLE_RATE * FRAME_MS) / 1000;
const CLIP_WORDS = 'Hello, can you hear me? I would like to hear about your day.';
const AUDIBLE_RMS = 300;
const SLOW_REPLY_MS = 2500;
const CUE_MS = 800;

const env = (...names: string[]) => names.map(name => process.env[name]).find(Boolean);
const livekit = {
  url: env('LIVEKIT_URL') ?? '',
  apiKey: env('LIVEKIT_API_KEY') ?? '',
  apiSecret: env('LIVEKIT_API_SECRET') ?? '',
};
const openaiKey = env('OPENAI_API_KEY') ?? '';
const clipPath = process.env.VOICE_SMOKE_CLIP ?? join(tmpdir(), 'nomi-voice-smoke', 'caller-clip.pcm');
const gender = process.env.VOICE_SMOKE_GENDER ?? 'Female';

const results: Record<string, number | string | boolean> = {};
const voiceEvents: string[] = [];
const log: Logger = {
  info: () => {},
  warn: (event, fields) => { voiceEvents.push(`${event}${typeof fields?.kind === 'string' ? `:${fields.kind}` : ''}`); },
  error: event => { voiceEvents.push(event); },
};

/** 24 kHz mono 16-bit speech, synthesized once and kept for later runs. */
async function callerClip(): Promise<Int16Array> {
  if (!existsSync(clipPath)) {
    const response = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: { authorization: `Bearer ${openaiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice: 'alloy', input: CLIP_WORDS, response_format: 'pcm' }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`clip synthesis failed with status ${response.status}`);
    mkdirSync(dirname(clipPath), { recursive: true });
    writeFileSync(clipPath, Buffer.from(await response.arrayBuffer()));
  }
  const bytes = readFileSync(clipPath);
  return new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.length / 2));
}

function rms(frame: AudioFrame): number {
  let sum = 0;
  for (const sample of frame.data) sum += sample * sample;
  return Math.sqrt(sum / Math.max(1, frame.data.length));
}

/** Watches the agent's audio and records when each audible stretch starts. */
class AgentEar {
  readonly starts: number[] = [];
  /** True once the caller hears the agent's track at all. */
  subscribed = false;
  private lastAudible = 0;

  listen(track: RemoteTrack): void {
    this.subscribed = true;
    void (async () => {
      for await (const frame of new AudioStream(track, SAMPLE_RATE, 1)) {
        const now = performance.now();
        if (rms(frame) < AUDIBLE_RMS) continue;
        if (now - this.lastAudible > 400) this.starts.push(now);
        this.lastAudible = now;
      }
    })().catch(() => {});
  }

  firstAfter(at: number): number | undefined {
    return this.starts.find(start => start >= at);
  }

  quietSince(ms: number): boolean {
    return performance.now() - this.lastAudible >= ms;
  }
}

async function until(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const end = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() > end) return false;
    await sleep(20);
  }
  return true;
}

/** Speaks the clip in real time, then a second and a half of silence so the turn can end. */
async function speak(source: AudioSource, clip: Int16Array): Promise<number> {
  const silence = new Int16Array(SAMPLES);
  const frames = Math.ceil(clip.length / SAMPLES);
  const started = performance.now();
  for (let i = 0; i < frames; i += 1) {
    const chunk = new Int16Array(SAMPLES);
    chunk.set(clip.subarray(i * SAMPLES, (i + 1) * SAMPLES));
    await source.captureFrame(new AudioFrame(chunk, SAMPLE_RATE, 1, SAMPLES));
  }
  await source.waitForPlayout();
  const ended = performance.now();
  results.clip_ms = Math.round(ended - started);
  for (let i = 0; i < 150; i += 1) await source.captureFrame(new AudioFrame(silence, SAMPLE_RATE, 1, SAMPLES));
  return ended;
}

async function main(): Promise<boolean> {
  if (!livekit.url || !livekit.apiKey || !livekit.apiSecret || !openaiKey) throw new Error('missing LiveKit or OpenAI settings');
  const clip = await callerClip();
  const skew = Number(process.env.VOICE_SMOKE_HOST_SKEW_MS ?? 0);
  const hostClock = { wall: () => Date.now() + skew, mono: () => performance.now() };
  const server = Date.now();
  const budget = new Budget(hostClock, { created_at: server, sent_at: server, remaining_ms: 5000, deadline_at: server + 5000, prepare_deadline_at: server + 4000, resource_expires_at: server + 300_000 });
  const rooms = new LiveKitRooms(livekit, hostClock.wall);
  results.host_clock_skew_ms = skew;
  const callId = randomUUID();
  const resourceExpiresAt = Date.now() + 5 * 60_000;
  const transcripts: string[] = [];
  let turn = 0;
  let replyAt = 0;
  const voice = new LiveKitVoice({ openaiApiKey: openaiKey, sttModel: 'gpt-4o-mini-transcribe', ttsModel: 'gpt-4o-mini-tts', ttsVoice: 'coral', thinkingCueMs: CUE_MS, sttStreaming: process.env.VOICE_STT_STREAMING === '1' }, log);

  let t = performance.now();
  await voice.prewarm();
  results.vad_load_ms = Math.round(performance.now() - t);

  t = performance.now();
  const room = await rooms.createRoom(callId, resourceExpiresAt, () => budget.serverNow());
  results.room_create_ms = Math.round(performance.now() - t);
  const caller = new Room();
  let call: ReturnType<LiveKitVoice['start']> | undefined;
  try {
    t = performance.now();
    const [agent, bridge] = await Promise.all([rooms.agentGrant(room, resourceExpiresAt), rooms.bridgeGrant(room, callId, resourceExpiresAt)]);
    results.voice = voice.voiceFor(gender, process.env.VOICE_SMOKE_CHOICE);
    call = voice.start({
      callId, livekitUrl: rooms.livekitUrl, agentToken: agent.token, bridgeIdentity: bridge.identity, greeting: 'Hi, this is Ava on the Chert line. Go ahead.',
      companionGender: gender, voiceChoice: process.env.VOICE_SMOKE_CHOICE,
      reply: async text => {
        transcripts.push(text);
        turn += 1;
        if (turn === 2) await sleep(SLOW_REPLY_MS);
        replyAt = performance.now();
        return `You said: ${text}`;
      },
    });
    await call.joined;
    results.agent_join_ms = Math.round(performance.now() - t);

    const ear = new AgentEar();
    caller.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _publication: unknown, participant: RemoteParticipant) => {
      if (participant.identity === agent.identity && track.kind === TrackKind.KIND_AUDIO) ear.listen(track);
    });
    t = performance.now();
    await caller.connect(rooms.livekitUrl, bridge.token, { autoSubscribe: true, dynacast: false });
    results.caller_join_ms = Math.round(performance.now() - t);
    const source = new AudioSource(SAMPLE_RATE, 1);
    await caller.localParticipant!.publishTrack(LocalAudioTrack.createAudioTrack('caller', source), new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));

    // What bridge_ready would trigger. The line reports it once the bridge carries audio both ways, so the greeting
    // waits for the caller to hear the agent's track.
    results.agent_track_heard = await until(() => ear.subscribed, 5000);
    const greetAt = performance.now();
    call.greet();
    const greeted = await until(() => ear.firstAfter(greetAt) !== undefined, 10_000);
    results.greeting_audible = greeted;
    if (greeted) results.greeting_first_audio_ms = Math.round(ear.firstAfter(greetAt)! - greetAt);
    await until(() => ear.quietSince(1200), 10_000);

    // Turn one: an instant reply.
    let spokeAt = await speak(source, clip);
    results.turn1_transcribed = await until(() => transcripts.length >= 1, 15_000);
    if (results.turn1_transcribed) results.turn1_transcript_ms = Math.round(replyAt - spokeAt);
    results.turn1_audible = await until(() => ear.firstAfter(spokeAt) !== undefined, 15_000);
    if (results.turn1_audible) {
      results.turn1_end_of_speech_to_audio_ms = Math.round(ear.firstAfter(spokeAt)! - spokeAt);
      if (replyAt > spokeAt) results.turn1_reply_to_audio_ms = Math.round(ear.firstAfter(spokeAt)! - replyAt);
    }
    results.turn1_heard_words = /hear/i.test(transcripts[0] ?? '');
    await until(() => ear.quietSince(1200), 15_000);

    // Turn two: a slow reply, so the thinking cue plays first.
    spokeAt = await speak(source, clip);
    results.turn2_transcribed = await until(() => transcripts.length >= 2, 15_000);
    const cueHeard = await until(() => ear.firstAfter(spokeAt) !== undefined, 15_000);
    if (cueHeard) results.turn2_end_of_speech_to_cue_ms = Math.round(ear.firstAfter(spokeAt)! - spokeAt);
    results.turn2_reply_audible = await until(() => replyAt > spokeAt && ear.firstAfter(replyAt) !== undefined, 15_000);
    if (results.turn2_reply_audible) results.turn2_reply_to_audio_ms = Math.round(ear.firstAfter(replyAt)! - replyAt);
    results.turn2_cue_before_reply = cueHeard && ear.firstAfter(spokeAt)! < replyAt;
    await until(() => ear.quietSince(1000), 15_000);

    // What the line holder does about 20 seconds before the call's time runs out.
    const noticeAt = performance.now();
    call.notice(ENDING_SOON);
    results.notice_audible = await until(() => ear.firstAfter(noticeAt) !== undefined, 10_000);
    if (results.notice_audible) results.notice_first_audio_ms = Math.round(ear.firstAfter(noticeAt)! - noticeAt);
    await until(() => ear.quietSince(1000), 10_000);

    const metrics = call.metrics();
    for (const [key, value] of Object.entries(metrics)) results[`session_${key}`] = value;
    results.agent_bridge_seen = call.bridgeSeen();
  } finally {
    await call?.end('smoke_done');
    await caller.disconnect().catch(() => {});
    t = performance.now();
    await rooms.deleteRoom(room).then(() => { results.room_deleted = true; }, () => { results.room_deleted = false; });
    results.room_delete_ms = Math.round(performance.now() - t);
  }
  const checks = ['agent_track_heard', 'greeting_audible', 'turn1_transcribed', 'turn1_audible', 'turn1_heard_words', 'turn2_transcribed', 'turn2_reply_audible', 'turn2_cue_before_reply', 'notice_audible', 'room_deleted'];
  return checks.every(name => results[name] === true) && results.session_turns === 2 && results.session_thinking_cues === 1 && results.session_notices === 1;
}

const passed = await main().catch(error => {
  results.error = error instanceof Error ? error.message.replace(/(ft[a-z]_|eyJ|sk-)\S+/g, '[redacted]') : 'unknown';
  return false;
});
console.log(JSON.stringify({ pass: passed, ...results, voice_events: voiceEvents }, null, 2));
await dispose().catch(() => {});
process.exit(passed ? 0 : 1);
