import { FlushSentinel, initializeLogger, llm, loggerOptions, voice, type VAD } from '@livekit/agents';
import * as openai from '@livekit/agents-plugin-openai';
import * as silero from '@livekit/agents-plugin-silero';
import { Room, RoomEvent, type RemoteParticipant } from '@livekit/rtc-node';
import type { ReadableStream } from 'node:stream/web';
import type { Logger } from '../log.js';
import { CallMetrics } from './metrics.js';
import { answerTurn } from './turn.js';

/**
 * The voice side of one call, run in this process: the connector's agent joins the call's room with its own token, hears
 * the line's bridge, turns each finished caller turn into text, sends it to Nomi through `reply`, and speaks the answer.
 *
 * The voice pipeline is LiveKit's `voice.AgentSession` with Silero voice activity detection and OpenAI speech to text
 * and text to speech. It has no language model of its own: Nomi answers. The session only runs `llmNode` when it has a
 * model of the `llm.LLM` kind (with none it drops every finished turn), so it gets a stand-in model that is never
 * called, and the agent's `llmNode` does the Nomi turn instead.
 */

export interface VoiceCallSpec {
  callId: string;
  livekitUrl: string;
  /** The agent's own token for the call's room. */
  agentToken: string;
  /** The line bridge's identity in the room: its audio is the caller, and its leaving ends the call. */
  bridgeIdentity: string;
  /** Said once on `greet()`. */
  greeting: string;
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
  ttsVoice: string;
  thinkingCueMs: number;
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
  constructor(private readonly settings: VoiceSettings, private readonly log: Logger) {
    quietVoiceLogs();
  }

  async prewarm(): Promise<void> {
    await loadVad();
  }

  start(spec: VoiceCallSpec): VoiceCall {
    return new LiveKitVoiceCall(spec, this.settings, this.log);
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
  constructor(private readonly onTurn: (text: string) => ReadableStream<string | typeof FlushSentinel>) {
    super({ instructions: 'Carry the caller turn to Nomi and speak its reply.' });
  }

  override async llmNode(chatCtx: llm.ChatContext): Promise<ReadableStream<llm.ChatChunk | string | typeof FlushSentinel> | null> {
    const text = newestUserText(chatCtx);
    return text ? this.onTurn(text) : null;
  }
}

/** The caller's newest turn. The session adds it to the context before it asks for the answer. */
export function newestUserText(chatCtx: llm.ChatContext): string | undefined {
  for (let i = chatCtx.items.length - 1; i >= 0; i -= 1) {
    const item = chatCtx.items[i];
    if (item?.type === 'message' && item.role === 'user') return item.textContent?.trim() || undefined;
  }
  return undefined;
}

const CLOSE_TIMEOUT_MS = 3000;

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

  constructor(private readonly spec: VoiceCallSpec, private readonly settings: VoiceSettings, private readonly log: Logger) {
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
      stt: new openai.STT({ apiKey: this.settings.openaiApiKey, model: this.settings.sttModel, language: 'en' }),
      tts: new openai.TTS({ apiKey: this.settings.openaiApiKey, model: this.settings.ttsModel, voice: this.settings.ttsVoice as openai.TTSVoices }),
      llm: new NomiTurnModel(),
      turnHandling: {
        // Voice activity alone decides a turn: no cloud turn detector. The wait after speech is longer than usual
        // because each turn is one Nomi message: splitting a sentence in two would cost a message and drop a reply.
        turnDetection: 'vad',
        endpointing: { minDelay: 900, maxDelay: 3000 },
        interruption: { enabled: true, mode: 'vad' },
        // A guess sent before the turn is final would reach Nomi as a real message.
        preemptiveGeneration: { enabled: false },
      },
      userAwayTimeout: null,
    });
    this.watch(session);
    this.session = session;
    await session.start({
      agent: new NomiAgent(text => this.turn(text)),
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
  }

  private turn(text: string): ReadableStream<string | typeof FlushSentinel> {
    this.turnEndedAt = this.speechEndedAt ?? Date.now();
    return answerTurn(text, {
      reply: this.spec.reply, thinkingCueMs: this.settings.thinkingCueMs, flush: FlushSentinel, metrics: this.stats,
    });
  }

  private sayGreeting(): void {
    if (this.greeted || !this.session || this.finished) return;
    this.greeted = true;
    try {
      this.session.say(this.spec.greeting, { allowInterruptions: true, addToChatCtx: false });
    } catch {
      this.log.warn('voice_greeting_failed', { call_id: this.spec.callId });
    }
  }

  private watch(session: voice.AgentSession): void {
    const events = voice.AgentSessionEventTypes;
    session.on(events.UserStateChanged, event => {
      if (event.newState === 'listening' && event.oldState === 'speaking') this.speechEndedAt = event.speechTimestamp ?? event.createdAt;
    });
    session.on(events.AgentStateChanged, event => {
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

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}
