import { FlushSentinel, initializeLogger, llm, loggerOptions, voice, type VAD } from '@livekit/agents';
import * as openai from '@livekit/agents-plugin-openai';
import * as silero from '@livekit/agents-plugin-silero';
import { Room, RoomEvent, type AudioFrame, type RemoteParticipant } from '@livekit/rtc-node';
import type { ReadableStream } from 'node:stream/web';
import type { Logger } from '../log.js';
import { CallMetrics } from './metrics.js';
import { PreparedLines, PreparedSpeech, speakPrepared } from './prepared.js';
import { StreamingSpeech, openaiSpeechTransport, type SpeechTransport } from './tts.js';
import { ENDING_SOON, THINKING_CUES, ThinkingCues } from './speech.js';
import { answerTurn } from './turn.js';
import { GENDER_VOICES, voiceFor, type CompanionGender } from './voices.js';

/**
 * The voice side of one call, run in this process: the connector's agent joins the call's room with its own token, hears
 * the line's bridge, turns each finished caller turn into text, sends it to Nomi through `reply`, and speaks the answer.
 *
 * The voice pipeline is LiveKit's `voice.AgentSession` with Silero voice activity detection, OpenAI speech to text, and
 * OpenAI text to speech that plays as it arrives (tts.ts). It has no language model of its own: Nomi answers. The
 * session only runs `llmNode` when it has a model of the `llm.LLM` kind (with none it drops every finished turn), so it
 * gets a stand-in model that is never called, and the agent's `llmNode` does the Nomi turn instead.
 *
 * What the line says in its own words is made ahead (prepared.ts): the greeting while the call is prepared, and the
 * thinking cues and the warning before the end once per voice, so they play from memory when they are due.
 */

export interface VoiceCallSpec {
  voiceChoice?: string | null;
  callId: string;
  livekitUrl: string;
  /** The agent's own token for the call's room. */
  agentToken: string;
  /** The line bridge's identity in the room: its audio is the caller, and its leaving ends the call. */
  bridgeIdentity: string;
  /** Said once on `greet()`. Its audio is made at once, so it is ready by then. */
  greeting: string;
  /** The companion's gender from its Nomi profile, when known: the call speaks in a voice that suits it. */
  companionGender?: string | null;
  /** Sends one caller turn to Nomi and returns its reply; throws a NomiError when there is none. */
  reply(text: string): Promise<string>;
}

export interface VoiceCall {
  /** Resolves once the agent is in the room; rejects when it could not join. */
  readonly joined: Promise<void>;
  /** Resolves once, with why the call's voice ended (`bridge_left`, `room_closed`, or the reason given to `end`). */
  readonly ended: Promise<string>;
  /** Speaks the greeting once, as soon as the session can. */
  greet(): void;
  /**
   * Speaks a short connector line once per call, at the next quiet moment: never over the caller or over an answer.
   * It never goes to Nomi.
   */
  notice(line: string): void;
  /** True once the bridge has been in the room. */
  bridgeSeen(): boolean;
  /** Turn counts and timings, no words. */
  metrics(): Record<string, number>;
  /** Stops the voice and leaves the room. Safe to call more than once. */
  end(reason: string): Promise<void>;
}

export interface VoiceRunner {
  /** Loads what every call needs once per process, so the first call does not pay for it. */
  prewarm(): Promise<void>;
  start(spec: VoiceCallSpec): VoiceCall;
}

export interface VoiceSettings {
  openaiApiKey: string;
  sttModel: string;
  ttsModel: string;
  /** The voice when the companion's gender is unknown. */
  ttsVoice: string;
  /** Voices by the companion's gender; each one left out uses GENDER_VOICES. */
  genderVoices?: Partial<Record<CompanionGender, string>>;
  thinkingCueMs: number;
  /** Stream the caller's audio to the transcription service as it is spoken, instead of one request per finished segment. */
  sttStreaming?: boolean;
}

/** The connector's own fixed lines, made once per voice and played from memory. */
const PREPARED_LINES: readonly string[] = [...THINKING_CUES, ENDING_SOON];
/** A fixed line whose audio has not started arriving by then is made again on a later call. */
const LINE_FIRST_FRAME_MS = 10_000;

/** What a call's text to speech node asks of the prepared lines. */
interface LinesForCall {
  couldBe(text: string): boolean;
  play(text: string): ReadableStream<AudioFrame> | undefined;
}

let vadLoad: Promise<VAD> | undefined;

/** Silero's model loads once per process and serves every call. */
export function loadVad(): Promise<VAD> {
  vadLoad ??= silero.VAD.load().catch(error => {
    vadLoad = undefined;
    throw error;
  });
  return vadLoad;
}

/**
 * LiveKit's own logs can carry a caller's words (a skipped turn is logged with its transcript), so they are silenced.
 * The session's errors reach the connector's log as codes through its events instead.
 */
export function quietVoiceLogs(): void {
  if (!loggerOptions()) initializeLogger({ pretty: false, level: 'silent' });
}

export class LiveKitVoice implements VoiceRunner {
  /** One pool of speech connections for every call of the process. */
  private readonly speech: SpeechTransport;
  private readonly lines: PreparedLines;

  constructor(private readonly settings: VoiceSettings, private readonly log: Logger) {
    quietVoiceLogs();
    this.speech = openaiSpeechTransport({ apiKey: settings.openaiApiKey });
    this.lines = new PreparedLines(
      (voice, text) => new StreamingSpeech({ transport: this.speech, model: settings.ttsModel, voice }).synthesize(text),
      { firstFrameMs: LINE_FIRST_FRAME_MS },
    );
  }

  async prewarm(): Promise<void> {
    await loadVad();
  }

  start(spec: VoiceCallSpec): VoiceCall {
    const callVoice = this.voiceFor(spec.companionGender, spec.voiceChoice);
    // A cue is due seconds into a turn at the earliest, so lines started now are ready for this call's first turn.
    this.lines.prepare(callVoice, PREPARED_LINES);
    const lines: LinesForCall = { couldBe: text => this.lines.couldBe(callVoice, text), play: text => this.lines.play(callVoice, text) };
    return new LiveKitVoiceCall(spec, this.settings, callVoice, this.speech, lines, this.log);
  }

  /** The voice a call with this companion speaks in. */
  voiceFor(gender: string | null | undefined, choice?: string | null): string {
    return voiceFor(gender, this.settings.ttsVoice, { ...GENDER_VOICES, ...this.settings.genderVoices }, choice);
  }
}

/** Stands in for a language model so the session runs the agent's `llmNode`. It is never asked for a reply. */
class NomiTurnModel extends llm.LLM {
  label(): string {
    return 'nomi-connector.turn';
  }

  chat(): llm.LLMStream {
    throw new Error('the connector answers in llmNode');
  }
}

class NomiAgent extends voice.Agent {
  /** Ids of caller messages whose words already went to Nomi. */
  private readonly sent = new Set<string>();

  constructor(
    private readonly onTurn: (text: string, markSent: () => void) => ReadableStream<string | typeof FlushSentinel>,
    private readonly lines: LinesForCall,
  ) {
    super({ instructions: 'Carry the caller turn to Nomi and speak its reply.' });
  }

  override async llmNode(chatCtx: llm.ChatContext): Promise<ReadableStream<llm.ChatChunk | string | typeof FlushSentinel> | null> {
    const pending = unsentUserTurn(chatCtx, this.sent);
    if (!pending) return null;
    return this.onTurn(pending.text, () => { for (const id of pending.ids) this.sent.add(id); });
  }

  /** A prepared line plays from memory; everything else is synthesized as it comes. */
  override async ttsNode(text: ReadableStream<string> | AsyncIterable<string>, modelSettings: voice.ModelSettings): Promise<ReadableStream<AudioFrame> | null> {
    return speakPrepared(text, this.lines, rest => voice.Agent.default.ttsNode(this, rest, modelSettings));
  }
}

/**
 * Everything the caller said that has not reached Nomi yet, oldest first, as one message. The session adds the newest
 * turn to the context before it asks for the answer. A turn cut short before it reached Nomi (the caller went on
 * talking) leaves its message unsent, so its words travel with the next turn instead of being lost.
 */
export function unsentUserTurn(chatCtx: llm.ChatContext, sent: ReadonlySet<string>): { text: string; ids: string[] } | undefined {
  const messages = chatCtx.items.filter((item): item is llm.ChatMessage => item?.type === 'message' && item.role === 'user');
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (sent.has(messages[i]!.id)) { start = i + 1; break; }
  }
  const unsent = messages.slice(start).map(m => ({ id: m.id, text: m.textContent?.trim() ?? '' })).filter(m => m.text);
  if (!unsent.length) return undefined;
  return { text: unsent.map(m => m.text).join(' '), ids: unsent.map(m => m.id) };
}

/** How long a turn waits before its words go to Nomi; see `settleMs` in turn.ts. */
export const TURN_SETTLE_MS = 350;

const CLOSE_TIMEOUT_MS = 3000;
/**
 * The prepared greeting is given up when no audio of it arrived this long after the call started, and the greeting is
 * then said live. The line ends a call that hears nothing within 10 seconds of `bridge_ready`.
 */
const GREETING_FIRST_FRAME_MS = 4000;

class LiveKitVoiceCall implements VoiceCall {
  readonly joined: Promise<void>;
  readonly ended: Promise<string>;
  private resolveEnded!: (reason: string) => void;
  private readonly room = new Room();
  private session: voice.AgentSession | undefined;
  private live = false;
  private finished = false;
  private closing: Promise<void> | undefined;
  private bridgePresent = false;
  private readonly stats = new CallMetrics();
  /** Wall time when the caller last stopped speaking, and the turn still waiting for its first audio. */
  private speechEndedAt: number | undefined;
  private turnEndedAt: number | undefined;
  private greetAskedAt: number | undefined;
  private greeted = false;
  private noticed = false;
  private pendingNotice: string | undefined;
  private userState: voice.UserState = 'listening';
  private agentState: voice.AgentState = 'initializing';
  private readonly speech: StreamingSpeech;
  private readonly greetingAudio: PreparedSpeech;
  private readonly cues = new ThinkingCues();

  constructor(
    private readonly spec: VoiceCallSpec, private readonly settings: VoiceSettings, ttsVoice: string, transport: SpeechTransport,
    private readonly lines: LinesForCall, private readonly log: Logger,
  ) {
    this.speech = new StreamingSpeech({ transport, model: settings.ttsModel, voice: ttsVoice });
    // Made while the call is prepared and the bridge connects, so it plays at once on `bridge_ready`.
    this.greetingAudio = new PreparedSpeech(this.speech.synthesize(spec.greeting), { firstFrameMs: GREETING_FIRST_FRAME_MS });
    this.ended = new Promise(resolve => { this.resolveEnded = resolve; });
    this.joined = this.join();
    this.joined.then(
      () => this.startSession().catch(() => {
        this.log.warn('voice_start_failed', { call_id: this.spec.callId });
        void this.end('voice_failed');
      }),
      () => void this.end('join_failed'),
    );
  }

  greet(): void {
    if (this.greetAskedAt !== undefined || this.finished) return;
    this.greetAskedAt = Date.now();
    if (this.live) this.sayGreeting();
  }

  notice(line: string): void {
    if (this.noticed || this.finished) return;
    this.noticed = true;
    this.pendingNotice = line;
    this.sayNoticeWhenQuiet();
  }

  bridgeSeen(): boolean {
    return this.bridgePresent;
  }

  metrics(): Record<string, number> {
    return this.stats.toRecord();
  }

  end(reason: string): Promise<void> {
    if (this.closing) return this.closing;
    this.finished = true;
    this.resolveEnded(reason);
    this.greetingAudio.close();
    this.closing = (async () => {
      const session = this.session;
      if (session) await withTimeout(session.close(), CLOSE_TIMEOUT_MS).catch(() => undefined);
      await withTimeout(this.room.disconnect(), CLOSE_TIMEOUT_MS).catch(() => undefined);
    })();
    return this.closing;
  }

  private async join(): Promise<void> {
    const bridge = this.spec.bridgeIdentity;
    this.room.on(RoomEvent.ParticipantConnected, (participant: RemoteParticipant) => {
      if (participant.identity === bridge) this.bridgePresent = true;
    });
    this.room.on(RoomEvent.ParticipantDisconnected, (participant: RemoteParticipant) => {
      if (participant.identity === bridge) void this.end('bridge_left');
    });
    this.room.on(RoomEvent.Disconnected, () => void this.end('room_closed'));
    await this.room.connect(this.spec.livekitUrl, this.spec.agentToken, { autoSubscribe: true, dynacast: false });
    if (this.finished) {
      await this.room.disconnect().catch(() => undefined);
      throw new Error('ended while joining');
    }
    for (const participant of this.room.remoteParticipants.values()) if (participant.identity === bridge) this.bridgePresent = true;
  }

  private async startSession(): Promise<void> {
    const vad = await loadVad();
    if (this.finished) return;
    const session = new voice.AgentSession({
      vad,
      stt: new openai.STT({ apiKey: this.settings.openaiApiKey, model: this.settings.sttModel, language: 'en', useRealtime: this.settings.sttStreaming === true }),
      tts: this.speech,
      llm: new NomiTurnModel(),
      turnHandling: {
        // Voice activity alone decides a turn: no cloud turn detector. The wait after speech is longer than usual
        // because each turn is one Nomi message. Measured: a 610 ms pause between two sentences split them at 900 ms,
        // because the restart of speech is noticed only after its own detection delay. Nomi takes seconds to answer,
        // so the extra wait costs little.
        turnDetection: 'vad',
        endpointing: { minDelay: 1200, maxDelay: 3000 },
        interruption: { enabled: true, mode: 'vad' },
        // A guess sent before the turn is final would reach Nomi as a real message.
        preemptiveGeneration: { enabled: false },
      },
      userAwayTimeout: null,
    });
    this.watch(session);
    this.session = session;
    await session.start({
      agent: new NomiAgent((text, markSent) => this.turn(text, markSent), this.lines),
      room: this.room,
      record: false,
      inputOptions: {
        participantIdentity: this.spec.bridgeIdentity, audioEnabled: true, videoEnabled: false, textEnabled: false,
        closeOnDisconnect: true, deleteRoomOnClose: false,
      },
      outputOptions: { audioEnabled: true, transcriptionEnabled: false },
    });
    if (this.finished) {
      await session.close().catch(() => undefined);
      return;
    }
    this.live = true;
    if (this.greetAskedAt !== undefined) this.sayGreeting();
    this.sayNoticeWhenQuiet();
  }

  private turn(text: string, markSent: () => void): ReadableStream<string | typeof FlushSentinel> {
    this.turnEndedAt = this.speechEndedAt ?? Date.now();
    return answerTurn(text, {
      reply: this.spec.reply, thinkingCueMs: this.settings.thinkingCueMs, thinkingCue: () => this.cues.next(), flush: FlushSentinel,
      metrics: this.stats, settleMs: TURN_SETTLE_MS, onSend: markSent,
    });
  }

  private sayGreeting(): void {
    if (this.greeted || !this.session || this.finished) return;
    this.greeted = true;
    if (!this.greetingAudio.usable) return this.sayGreetingLive();
    this.stats.greetingPrepared = true;
    // When its making fails before a frame played, the greeting is made again, live.
    this.speakGreeting(this.greetingAudio.stream(() => this.sayGreetingLive()));
  }

  private sayGreetingLive(): void {
    this.stats.greetingPrepared = false;
    this.speakGreeting(undefined);
  }

  private speakGreeting(audio: ReturnType<PreparedSpeech['stream']> | undefined): void {
    if (!this.session || this.finished) return;
    try {
      this.session.say(this.spec.greeting, { ...(audio ? { audio } : {}), allowInterruptions: true, addToChatCtx: false });
    } catch {
      this.log.warn('voice_greeting_failed', { call_id: this.spec.callId });
    }
  }

  private sayNoticeWhenQuiet(): void {
    const line = this.pendingNotice;
    if (line === undefined || !this.session || !this.live || this.finished) return;
    if (!quietMoment(this.userState, this.agentState)) return;
    this.pendingNotice = undefined;
    // A turn whose answer had nothing to say must not time its first audio by this line.
    this.turnEndedAt = undefined;
    this.stats.notices += 1;
    try {
      this.session.say(line, { allowInterruptions: true, addToChatCtx: false });
    } catch {
      this.log.warn('voice_notice_failed', { call_id: this.spec.callId });
    }
  }

  private watch(session: voice.AgentSession): void {
    const events = voice.AgentSessionEventTypes;
    session.on(events.UserStateChanged, event => {
      this.userState = event.newState;
      if (event.newState === 'listening' && event.oldState === 'speaking') this.speechEndedAt = event.speechTimestamp ?? event.createdAt;
      this.sayNoticeWhenQuiet();
    });
    session.on(events.AgentStateChanged, event => {
      this.agentState = event.newState;
      this.sayNoticeWhenQuiet();
      if (event.newState !== 'speaking') return;
      const now = Date.now();
      if (this.turnEndedAt !== undefined) {
        this.stats.addFirstAudio(now - this.turnEndedAt);
        this.turnEndedAt = undefined;
      } else if (this.greetAskedAt !== undefined && this.stats.greetingMs === undefined) {
        this.stats.greetingMs = now - this.greetAskedAt;
      }
    });
    session.on(events.SpeechCreated, event => {
      event.speechHandle.addDoneCallback(handle => { if (handle.interrupted) this.stats.interruptions += 1; });
    });
    session.on(events.Error, event => {
      this.log.warn('voice_error', { call_id: this.spec.callId, kind: event.error.type, recoverable: 'recoverable' in event.error ? event.error.recoverable : undefined });
    });
    session.on(events.Close, event => {
      void this.end(event.reason === voice.CloseReason.PARTICIPANT_DISCONNECTED ? 'bridge_left' : event.reason === voice.CloseReason.ERROR ? 'voice_error' : 'session_closed');
    });
  }
}

/** Nobody is talking and no answer is on its way. */
export function quietMoment(user: voice.UserState, agent: voice.AgentState): boolean {
  return user !== 'speaking' && (agent === 'listening' || agent === 'idle');
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}
