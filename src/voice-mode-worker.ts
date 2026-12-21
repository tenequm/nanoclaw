/**
 * The LiveKit Agents worker for the voice channel's LiveKit path, where the caller takes
 * turns talking to the line's real NanoClaw agent.
 *
 * A separate process (`pnpm run voice-mode-worker`), because agents-js runs every
 * job in a forked child process of its worker and owns that process's signals
 * and logging; the host dispatches it to each call's room (explicit dispatch
 * by agent name) and the two talk over the host's webhook server, see
 * `src/channels/voice-mode-protocol.ts` for the protocol. The host's address and the
 * call's secret come from the worker's own settings, never from the dispatch.
 *
 * Per job: join the room, wait for the caller named in the metadata, tell the host (which starts
 * the clock), then run the call's own pipeline (no agents-js AgentSession):
 *  - the caller's microphone at 16 kHz goes to Silero VAD, the wake word spotter and `CallTurns`,
 *    the one turn state machine: a turn is one Gemini Live activity (`GeminiLiveTranscriber`,
 *    manual activity), opened at the caller's speech (or the wake word) with a short pre-roll and
 *    closed by the closing silence (`silenceMs`), a spoken command or the review controls, so a
 *    turn with thinking pauses is transcribed as one piece;
 *  - each finished turn goes to the host, which hands it to the agent as a spoken message;
 *  - each complete agent reply from the host's event stream is spoken once the caller is not
 *    mid-turn, in full, uninterruptible: while it plays the caller is not transcribed (no barge-in).
 *    The line's TTS provider (`voice-mode-tts.ts`) streams the whole reply from one request into the
 *    call's speech track, and a fallback speaks while it fails; the caller's page can switch it mid-call.
 * The worker publishes the captions, `lk.agent.state` and its own attributes the page reads.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  AutoSubscribe,
  audioFramesFromFile,
  BuiltinAudioClip,
  getBuiltinAudioPath,
  cli,
  defineAgent,
  InferenceRunner,
  log as agentsLog,
  ServerOptions,
  VADEventType,
  type JobContext,
  type JobProcess,
  type VAD,
} from '@livekit/agents';
import * as silero from '@livekit/agents-plugin-silero';
import {
  AudioFrame,
  AudioResampler,
  AudioResamplerQuality,
  AudioSource,
  AudioStream,
  DisconnectReason,
  LocalAudioTrack,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
  type RemoteTrack,
  type RemoteTrackPublication,
  type LocalParticipant,
  type RemoteParticipant,
} from '@livekit/rtc-node';

import type { PhoneBrief, PhoneReport } from './voice-mode-phone.js';
import {
  baseLanguage,
  wakePhrase,
  configuredWakePhrase,
  DEFAULT_LIVEKIT_AGENT_NAME,
  HOST_SILENCE_MS,
  LIVEKIT_PROTOCOL_VERSION,
  liveKitCallSecret,
  liveKitHostUrl,
  CALL_CAPTION_COMMAND_ATTRIBUTE,
  CALL_CAPTION_WORDS_ATTRIBUTE,
  CALL_COMMAND_WORDS,
  CALL_COMMAND_WORDS_ATTRIBUTE,
  CALL_PROTOCOL_ATTRIBUTE,
  CALL_INTERRUPT,
  CALL_COMMANDS_ATTRIBUTE,
  CALL_COMMANDS_VERSION,
  CALL_CUE_TRACK,
  CALL_PENDING_ATTRIBUTE,
  CALL_REPLY_TOPIC,
  CALL_REVIEW_ATTRIBUTE,
  CALL_REVIEW_TOPIC,
  CALL_THINKING_ATTRIBUTE,
  CALL_TURN_TOPIC,
  CALL_UPDATING_ATTRIBUTE,
  CALL_VOICE_ATTRIBUTE,
  JEV_COMMAND_CUES,
  MAX_JEV_EVENTS_PER_POST,
  MAX_JEV_POST_BYTES,
  MAX_TURN_TEXT_BYTES,
  REVIEW_RPC,
  WORKER_REQUEST_TIMEOUT_MS,
  PHONE_CALLEE_IDENTITY,
  type CallCommand,
  type CallDraft,
  type CallDroppedSpeech,
  type CallReviewState,
  type CallUnheardSpeech,
  type CallVoiceState,
  type CallWakeState,
  type JevWorkerEvent,
  type LiveKitHostEvent,
  type CallUtterance,
  type LiveKitJobMetadata,
  type CallReplyInfo,
  type CallTurnStatus,
  type ReviewOp,
  type ReviewReply,
  type ReviewRequest,
  type TurnMode,
} from './channels/voice-mode-protocol.js';
import {
  choiceDetails,
  createVoiceCatalog,
  type ChoiceDetails,
  type VoiceCatalog,
} from './channels/voice-mode-tts-catalog.js';
import { DATA_DIR } from './config.js';
import { readEnvFile } from './env.js';
import {
  commandPhrases,
  nameSkeleton,
  phraseEnd,
  spokenWord,
  spokenWords,
  trimSeparators,
} from './modules/meet-jev/core/spoken.js';
import {
  FINAL_GRACE_MS,
  FINAL_TIMEOUT_MS,
  GeminiLiveTranscriber,
  takesTurn,
  turnText,
  type Heard,
  type TextSource,
  type TranscriberOptions,
} from './voice-mode-gemini-live.js';
import {
  providerKeysFrom,
  readTtsChoice,
  TTS_DEFAULT_CHOICE,
  TTS_REGISTRY,
  type ProviderKeys,
  type TtsAudio,
  type TtsChoice,
  type TtsInstance,
} from './voice-mode-tts.js';
import {
  CUSTOM_WAKE_THRESHOLD,
  DEFAULT_WAKE_MODEL,
  DEFAULT_WAKE_THRESHOLD,
  WakeWordSpotter,
  wakeHopMs,
  type WakeHopMs,
  type WakeWordOptions,
} from './voice-mode-wakeword.js';

/** The worker's duration cap outlasts the host's by this; it only fires when the host is gone. */
const WORKER_DEADLINE_GRACE_MS = 30_000;
/** How long the caller's identity may be gone while its client rejoins under it (a full reconnect). */
export const CALLER_REJOIN_MS = 5_000;

/**
 * How long to wait for the caller's identity to rejoin before its leaving ends the call. A client's
 * full reconnect joins under the same identity and the server removes the old instance with
 * DUPLICATE_IDENTITY; the SDK can also drop the old one itself, with no reason, when the new one's
 * update arrives first. Any other reason is the caller really gone.
 */
export function callerRejoinWaitMs(reason: DisconnectReason | undefined): number {
  return reason === undefined || reason === DisconnectReason.DUPLICATE_IDENTITY ? CALLER_REJOIN_MS : 0;
}
/** Silero, the wake word, the transcription and the recordings all take 16 kHz mono. */
const INPUT_SAMPLE_RATE = 16_000;
/** One typing tick from the host keeps "thinking" up this long; the host re-fires every 4 s. */
export const THINKING_HOLD_MS = 10_000;
/** After a turn went out, "thinking" holds this long without a reply or a typing tick. */
export const AWAIT_REPLY_MS = 20_000;
/** After the caller stops, their turn can still be committed up to silenceMs plus this. */
export const TURN_SETTLE_MS = 3_000;
/** A reply waits at most silenceMs plus this for a caller who keeps talking, then takes the channel. */
export const MAX_IDLE_WAIT_MS = 10_000;
/** How long "working" outlasts the start of a reply's speech, so the page has the speaking state first. */
const REPLY_HOLD_MS = 500;
/** Shorter untranscribed speech is a cough or a noise, not a lost turn, unless the STT failed. */
export const MIN_LOST_SPEECH_MS = 800;
/** Longest wait for the next TTS audio: Gemini 3.8 TTS takes seconds to first audio. */
const TTS_IDLE_TIMEOUT_MS = 60_000;
/** A speech model that failed is tried again on the first line after this long. */
export const TTS_RECOVERY_DELAY_MS = 30_000;
/** A worker on another protocol version waits this long for the caller, then this long for their page to see why. */
const MISMATCH_JOIN_WAIT_MS = 30_000;
const MISMATCH_NOTICE_MS = 3_000;
/** A turn recording keeps this much audio after the last speech. */
const RECORDING_PAD_MS = 300;
/** Longest turn recording; audio past it is not kept. */
const MAX_RECORDED_TURN_MS = 120_000;
/** A turn whose POST failed in transit is sent once more, under the same turn key, after this long. */
const TURN_RETRY_DELAY_MS = 500;
/** Timed-out turns kept for a late `turn-stored`; the host remembers no more turn keys than this either. */
const MAX_UNCONFIRMED_TURNS = 32;
/** `map.set`, then the oldest entries go past MAX_UNCONFIRMED_TURNS. */
function setCapped<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.set(key, value);
  for (const old of map.keys()) {
    if (map.size <= MAX_UNCONFIRMED_TURNS) break;
    map.delete(old);
  }
}
/** A manual recording's text freezes at most this long after done. */
const FINISH_TIMEOUT_MS = 4_000;
/** A turn's audio starts this long before the speech that opened it: manual activity has no padding. */
export const PRE_ROLL_MS = 500;
/** Recent caller audio kept for that pre-roll, and for a turn that goes on after a command that was not one. */
const RING_MS = 10_000;
/** After a spoken line, the your-turn cue waits this long for the next one to start. */
export const TURN_CUE_DELAY_MS = 600;
/** A your-turn cue this soon after the last one is the same hand-over, and stays silent. */
const TURN_CUE_REPEAT_MS = 3_000;
/** After admission and RPC registration, a missing subscription or settings RPC can delay the cue only this long. */
export const READY_CUE_WAIT_MS = 2_000;
/** Waits on the global timers (which tests can fake). */
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** `promise`, or nothing once `ms` passed; the timer keeps no process alive. */
const atMost = (promise: Promise<unknown>, ms: number): Promise<unknown> =>
  Promise.race([promise, new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.())]);
const DAY_MS = 86_400_000;

const samplesOf = (ms: number): number => Math.round((ms * INPUT_SAMPLE_RATE) / 1000);
const msOf = (samples: number): number => (samples * 1000) / INPUT_SAMPLE_RATE;
/** The worker's HTTP client for the host's /webhook/voice-mode/livekit/agent routes. */
export class HostLink {
  constructor(
    private readonly link: { hostUrl: string; secret: string; callId: string },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private url(path: string): string {
    return `${this.link.hostUrl}/webhook/voice-mode/livekit/agent/${path}`;
  }

  post(
    path: 'joined' | 'utterance' | 'jev' | 'ended' | 'phone/brief' | 'phone/ask' | 'phone/report',
    body: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<Response> {
    return this.fetchImpl(this.url(path), {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.link.secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ callId: this.link.callId, ...body }),
      signal: signal ?? AbortSignal.timeout(WORKER_REQUEST_TIMEOUT_MS),
    });
  }

  /** Post and drop the response body; null when the host could not be reached. */
  async tell(path: 'joined' | 'ended', body: Record<string, unknown> = {}): Promise<Response | null> {
    const res = await this.post(path, body).catch(() => null);
    await res?.body?.cancel().catch(() => undefined);
    return res;
  }

  /** Read the host's event stream until it ends; rejects when it fails or goes silent. */
  async events(onEvent: (event: LiveKitHostEvent) => void, signal: AbortSignal): Promise<void> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    let silence = setTimeout(abort, HOST_SILENCE_MS);
    try {
      const res = await this.fetchImpl(`${this.url('events')}?call=${encodeURIComponent(this.link.callId)}`, {
        headers: { Authorization: `Bearer ${this.link.secret}` },
        signal: controller.signal,
      });
      if (!res.ok || !res.body) throw new Error(`host event stream refused: ${res.status}`);
      const decoder = new TextDecoder();
      let buffered = '';
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        clearTimeout(silence);
        silence = setTimeout(abort, HOST_SILENCE_MS);
        buffered += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, nl).trim();
          buffered = buffered.slice(nl + 1);
          if (line) onEvent(JSON.parse(line) as LiveKitHostEvent);
        }
      }
    } finally {
      clearTimeout(silence);
      signal.removeEventListener('abort', abort);
    }
  }
}

/**
 * An agent message as words to say: markdown, links, code and markup removed, every line a
 * sentence. The agent is asked for plain spoken text; this covers the times it is not.
 */
export function speakableText(message: string): string {
  const lines = message
    .replace(/```[\s\S]*?(```|$)/g, '\n')
    // Tags only: a comparison like "x < 5 and y > 3" is words.
    .replace(/<\/?[A-Za-z][\w:-]*(?:\s[^<>\n]*)?\/?>/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\bhttps?:\/\/\S+|\bwww\.\S+/gi, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .split(/\r?\n/);
  const out: string[] = [];
  for (const raw of lines) {
    if (/^\s*([-*_=]\s*){3,}$/.test(raw) || /^\s*\|?\s*:?-{2,}/.test(raw)) continue;
    let line = raw
      .replace(/^\s*#{1,6}\s+/, '')
      .replace(/^\s*>+\s?/, '')
      .replace(/^\s*(?:[-*+•]|\d+[.)])\s+/, '')
      .replace(/\*\*(.+?)\*\*|__(.+?)__/g, '$1$2')
      .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=$|[\s).,!?:;])/g, '$1$2')
      .replace(/~~(.+?)~~/g, '$1')
      .replace(/\s*\|\s*/g, ', ')
      .replace(/^[,\s]+|[,\s]+$/g, '')
      .replace(/\s+/g, ' ')
      .replace(/ ([.,!?;:])/g, '$1')
      .trim();
    if (!line) continue;
    if (!/[.!?…:;]$/.test(line)) line += '.';
    out.push(line);
  }
  return out.join(' ');
}

/** The worker's own lines exist in English and Ukrainian; any other configured language hears English. */
export type CallLanguage = 'uk' | 'en';

/** What a call's languages (VOICE_MODE_LANGUAGES) mean for the worker's own lines. */
export interface CallLanguages {
  /** The transcription's language hints. */
  codes: string[];
  /** The language of the worker's lines until the caller says something: the first configured one. */
  initial: CallLanguage;
  /** Cyrillic speech is Ukrainian only when Ukrainian is configured; otherwise it hears English lines. */
  ukrainian: boolean;
}

/** The call's languages from the job metadata. */
export function callLanguages(languages: readonly string[]): CallLanguages {
  const codes = [...languages];
  const ukrainian = codes.some((code) => baseLanguage(code) === 'uk');
  return { codes, initial: baseLanguage(codes[0]) === 'uk' ? 'uk' : 'en', ukrainian };
}

/**
 * What the worker says itself when the exchange breaks, in the call's language: a turn it did not
 * hear (`turn`), a turn the host refused or did not confirm (by `hostLossReason`; a turn that timed
 * out may still reach the agent, so it is never "repeat"), and a reply it could not synthesize.
 */
export const FAILURE_LINES: Record<FailureKind, Record<CallLanguage, string>> = {
  turn: { uk: 'Не розчув, повтори, будь ласка.', en: "Sorry, I didn't catch that." },
  rejected: { uk: 'Не вдалося це передати.', en: "That didn't go through." },
  rate_limited: { uk: 'Забагато реплік, зачекай трохи.', en: 'Too many turns - give it a moment.' },
  timeout: { uk: 'Не впевнений, що це дійшло - перевір чат.', en: 'Not sure that got through - check the chat.' },
  timeout_no_chat: { uk: 'Не впевнений, що це дійшло.', en: 'Not sure that got through.' },
  reply: { uk: 'Не вийшло озвучити відповідь, вона є на екрані.', en: "Sorry, I couldn't read that reply out." },
};
export type FailureKind = 'turn' | 'rejected' | 'rate_limited' | 'timeout' | 'timeout_no_chat' | 'reply';

export interface DeEsserOptions {
  sampleRate: number;
  /** Where the sibilance band starts. */
  crossoverHz?: number;
  /** How far the band above the split may rise over the voice below it before it is cut. */
  thresholdDb?: number;
  /** The deepest cut. */
  maxDb?: number;
}

/**
 * A split-band de-esser for one spoken line, fed its 20 ms frames in order: a Linkwitz-Riley 4th-order
 * crossover (two cascaded RBJ Butterworth biquads per band, https://www.w3.org/TR/audio-eq-cookbook/;
 * the bands sum back in phase), and the band above the split turned down while its envelope rises
 * over the one below. No lookahead: it adds no latency and holds nothing back at a line's end.
 * Provisional: the owner is still weighing whether the agent's speech keeps it.
 */
export function deEsser(o: DeEsserOptions): (pcm: Int16Array) => Int16Array {
  const sr = o.sampleRate;
  const hz = o.crossoverHz ?? 4_500;
  const thresholdDb = o.thresholdDb ?? 0;
  const maxCut = 10 ** (-(o.maxDb ?? 6) / 20);
  const coef = (ms: number) => Math.exp(-1 / ((ms / 1000) * sr));
  const dbOf = (v: number) => 20 * Math.log10(Math.max(v, 1e-9));
  const biquad = (kind: 'lp' | 'hp') => {
    const w = (2 * Math.PI * hz) / sr;
    const alpha = Math.sin(w) / (2 * Math.SQRT1_2);
    const cos = Math.cos(w);
    const a0 = 1 + alpha;
    const b0 = (kind === 'lp' ? (1 - cos) / 2 : (1 + cos) / 2) / a0;
    const b1 = (kind === 'lp' ? 1 - cos : -(1 + cos)) / a0;
    const a1 = (-2 * cos) / a0;
    const a2 = (1 - alpha) / a0;
    let x1 = 0;
    let x2 = 0;
    let y1 = 0;
    let y2 = 0;
    return (x: number) => {
      const y = b0 * x + b1 * x1 + b0 * x2 - a1 * y1 - a2 * y2;
      x2 = x1;
      x1 = x;
      y2 = y1;
      y1 = y;
      return y;
    };
  };
  const [lp1, lp2, hp1, hp2] = [biquad('lp'), biquad('lp'), biquad('hp'), biquad('hp')];
  const envAttack = coef(1);
  const envRelease = coef(40);
  const cutAttack = coef(1);
  const cutRelease = coef(60);
  const follow = (env: number, v: number) => {
    const k = v > env ? envAttack : envRelease;
    return k * env + (1 - k) * v;
  };
  let highEnv = 0;
  let lowEnv = 0;
  let gain = 1;
  return (pcm) => {
    const out = new Int16Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) {
      const x = pcm[i] / 32768;
      const low = lp2(lp1(x));
      const high = hp2(hp1(x));
      highEnv = follow(highEnv, Math.abs(high));
      lowEnv = follow(lowEnv, Math.abs(low));
      // Sibilance: the band above the split louder than the voice's body below it.
      const over = dbOf(highEnv) - dbOf(lowEnv) - thresholdDb;
      const target = over > 0 ? Math.max(maxCut, 10 ** (-over / 20)) : 1;
      const k = target < gain ? cutAttack : cutRelease;
      gain = k * gain + (1 - k) * target;
      out[i] = Math.max(-32768, Math.min(32767, Math.round((low + gain * high) * 32768)));
    }
    return out;
  };
}

/**
 * Where gemini-3.8-flash-tts whistles, as [Hz, notch width in Hz]: past about 35 s of audio in one streamed
 * request its output grows steady, wavering tones (the caller hears a buzz under the voice) until its decoder
 * resets. A server-side fault of the streaming path only (the same request unary is clean; Google AI forum
 * thread 184948). The tones sit at the same frequencies in every voice, run and setting; the first three are
 * the loud ones. Notching them all takes under 1 dB off a clean voice above 6 kHz and nothing below.
 */
export const WHISTLE_NOTCHES: ReadonlyArray<readonly [number, number]> = [
  [8_118, 220],
  [9_068, 220],
  [10_875, 220],
  ...[
    7_310, 8_000, 8_070, 8_190, 9_000, 9_205, 9_275, 9_450, 9_710, 9_935, 10_002, 10_274, 10_360, 10_509, 11_025,
    11_212, 11_325, 11_801,
  ].map((hz) => [hz, 110] as const),
];

/** RBJ cookbook notch biquads (https://www.w3.org/TR/audio-eq-cookbook/) at WHISTLE_NOTCHES, the loud three twice. */
export function whistleNotch(sampleRate: number): (pcm: Int16Array) => Int16Array {
  const stages = WHISTLE_NOTCHES.flatMap((notch, i) => (i < 3 ? [notch, notch] : [notch])).map(([hz, width]) => {
    const w = (2 * Math.PI * hz) / sampleRate;
    const alpha = Math.sin(w) / (2 * (hz / width));
    const a0 = 1 + alpha;
    return { b0: 1 / a0, b1: (-2 * Math.cos(w)) / a0, a2: (1 - alpha) / a0, x1: 0, x2: 0, y1: 0, y2: 0 };
  });
  return (pcm) => {
    const out = new Int16Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) {
      let v = pcm[i] / 32768;
      for (const s of stages) {
        // A notch's b2 equals its b0, and its a1 its b1.
        const y = s.b0 * v + s.b1 * s.x1 + s.b0 * s.x2 - s.b1 * s.y1 - s.a2 * s.y2;
        s.x2 = s.x1;
        s.x1 = v;
        s.y2 = s.y1;
        s.y1 = y;
        v = y;
      }
      out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32768)));
    }
    return out;
  };
}

/** What a spoken line's frames go through on their way out: the whistle notches, then the de-esser. */
export function lineFilter(
  o: { deess: boolean; notch: boolean },
  sampleRate = TTS_SAMPLE_RATE,
): (pcm: Int16Array) => Int16Array {
  const notch = o.notch ? whistleNotch(sampleRate) : undefined;
  const deess = o.deess ? deEsser({ sampleRate }) : undefined;
  return (pcm) => {
    const notched = notch ? notch(pcm) : pcm;
    return deess ? deess(notched) : notched;
  };
}

/** A line's audio on its way to the speech track; `flush` takes the converter's tail, `close` frees it. */
export interface LineResampler {
  push(audio: TtsAudio): Int16Array;
  flush(): Int16Array;
  close(): void;
}

/**
 * A line's audio as the speech track takes it: 24 kHz mono, channels averaged. Audio already at 24 kHz
 * passes as is; any other rate goes through rtc-node's high-quality resampler, one per line (its state
 * runs across the line's chunks), and `converting` is told the rate once when it is made.
 */
export function lineResampler(converting: (sampleRate: number) => void, rate = TTS_SAMPLE_RATE): LineResampler {
  let resampler: AudioResampler | undefined;
  const joined = (frames: AudioFrame[]): Int16Array => {
    if (frames.length === 1) return frames[0].data;
    const out = new Int16Array(frames.reduce((n, f) => n + f.data.length, 0));
    let at = 0;
    for (const f of frames) {
      out.set(f.data, at);
      at += f.data.length;
    }
    return out;
  };
  return {
    push({ pcm, sampleRate, numChannels }) {
      const channels = Math.max(1, numChannels);
      const length = Math.floor(pcm.length / channels);
      let mono = pcm;
      if (channels > 1) {
        mono = new Int16Array(length);
        for (let i = 0; i < length; i++) {
          let sum = 0;
          for (let c = 0; c < channels; c++) sum += pcm[i * channels + c];
          mono[i] = Math.round(sum / channels);
        }
      }
      if (sampleRate === rate || !length) return mono;
      if (resampler?.inputRate !== sampleRate) {
        resampler?.close();
        resampler = new AudioResampler(sampleRate, rate, 1, AudioResamplerQuality.HIGH);
        converting(sampleRate);
      }
      // rtc-node hands the native side the buffer's start, not the view's: a view at an offset goes as a copy.
      const whole = mono.byteOffset ? mono.slice() : mono;
      return joined(resampler.push(new AudioFrame(whole, sampleRate, 1, length)));
    },
    flush: () => (resampler ? joined(resampler.flush()) : new Int16Array(0)),
    close() {
      resampler?.close();
      resampler = undefined;
    },
  };
}

/** The language a transcript is in, by its script; undefined when it has no letters. Cyrillic is Ukrainian only when the call speaks it. */
export function languageOf(text: string, ukrainian: boolean): CallLanguage | undefined {
  if (/\p{Script=Cyrillic}/u.test(text)) return ukrainian ? 'uk' : 'en';
  if (/[A-Za-z]/.test(text)) return 'en';
  return undefined;
}
/** The speech models' audio: 24 kHz mono 16-bit PCM. */
export const TTS_SAMPLE_RATE = 24_000;
/** Emoji and their joiners are no words to say (agents-js's filter_emoji pattern). */
const EMOJI =
  /[\u{1f000}-\u{1fbff}]|[\u{2600}-\u{26ff}]|[\u{2700}-\u{27bf}]|[\u{2b00}-\u{2bff}]|[\u{fe00}-\u{fe0f}]|\u{200d}|\u{20e3}+/gu;
/** A transient failure before any audio is tried once more after this long. */
const TTS_RETRY_DELAY_MS = 1_000;

export interface LineSpeechOptions {
  /** What the call speaks with until the caller picks another (the job's `tts`). */
  choice: TtsChoice;
  keys: ProviderKeys;
  log: Pick<Console, 'info' | 'warn'>;
  /** A provider instance; the registry entry's build by default. */
  build?(choice: TtsChoice, apiKey: string): TtsInstance;
  /** What speaks or is queued changed. */
  changed?(state: CallVoiceState): void;
  now?: () => number;
}

const sameTts = (a: TtsChoice, b: TtsChoice): boolean =>
  a.provider === b.provider && a.model === b.model && a.voice === b.voice;
const ttsKey = (c: TtsChoice): string => `${c.provider}/${c.model}/${c.voice}`;

/**
 * A call's speech through the providers of voice-mode-tts: each line goes to one provider whole, in
 * one request, so it is voiced with one intonation, and its audio streams back as it is made. A
 * transient failure before any audio is tried once more; then the next of [the active choice, its
 * entry's fallback, the registry default] speaks, and the active one is skipped for
 * TTS_RECOVERY_DELAY_MS and tried again on the next line after that. A failure after audio started
 * ends the line: its start would be said twice. A choice the caller picks waits for the next line.
 */
export class LineSpeech {
  private current: TtsChoice;
  private pending?: { choice: TtsChoice; instance: TtsInstance };
  /** The `settings` request that queued the last accepted choice. */
  private gen?: number;
  private readonly instances = new Map<string, TtsInstance>();
  private downUntil = 0;
  private closed = false;
  private readonly now: () => number;
  /** What the last line's audio came from. */
  spokenBy?: TtsChoice;

  constructor(private readonly opts: LineSpeechOptions) {
    this.current = opts.choice;
    this.now = opts.now ?? (() => Date.now());
  }

  get state(): CallVoiceState {
    return {
      v: 1,
      active: this.current,
      ...(this.pending ? { pending: this.pending.choice } : {}),
      ...(this.gen !== undefined ? { gen: this.gen } : {}),
    };
  }

  /** The `settings` RPC's `tts` (request `gen`): from the next line on; a newer one replaces it. */
  select(raw: unknown, gen: number): 'tts_invalid' | 'tts_unavailable' | undefined {
    const read = readTtsChoice(raw);
    if ('invalid' in read) return 'tts_invalid';
    const { choice } = read;
    if (this.closed) return 'tts_unavailable';
    // Asked again: nothing changes.
    if (sameTts(choice, this.pending?.choice ?? this.current)) return undefined;
    if (sameTts(choice, this.current)) {
      this.dropPending();
    } else {
      const key = this.opts.keys[choice.provider];
      if (!key) return 'tts_unavailable';
      let instance: TtsInstance;
      try {
        instance = this.build(choice, key);
      } catch (err) {
        this.opts.log.warn('voice-mode worker: could not set up a speech provider', {
          provider: choice.provider,
          err: err instanceof Error ? err.message : err,
        });
        return 'tts_unavailable';
      }
      this.dropPending();
      this.pending = { choice, instance };
    }
    this.gen = gen;
    this.opts.changed?.(this.state);
    return undefined;
  }

  /** A line starts: the queued choice becomes the active one and the old instances are closed. Returns the active choice. */
  take(): TtsChoice {
    const next = this.pending;
    if (!next) return this.current;
    this.pending = undefined;
    this.current = next.choice;
    this.downUntil = 0;
    // Lines are serialized: no old instance is speaking now.
    for (const instance of this.instances.values()) void instance.close();
    this.instances.clear();
    this.instances.set(ttsKey(next.choice), next.instance);
    this.opts.changed?.(this.state);
    return this.current;
  }

  /** The line's audio as it is made; throws when no provider could say all of it. */
  async *speak(text: string, signal: AbortSignal): AsyncGenerator<TtsAudio> {
    const line = text.replace(EMOJI, '').trim();
    if (!line) return;
    let lastError: unknown = new Error('no speech provider');
    for (const choice of this.order()) {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (signal.aborted) return;
        let spoke = false;
        let error: Error | undefined;
        // Each request has its own abort: the call's signal is forwarded and let go after it, so no
        // finished request stays referenced from the call-long signal.
        const request = new AbortController();
        const forward = () => request.abort();
        signal.addEventListener('abort', forward, { once: true });
        try {
          const audio = this.instance(choice).synthesize(line, request.signal);
          for await (const chunk of withIdleTimeout(audio, TTS_IDLE_TIMEOUT_MS)) {
            spoke = true;
            this.spokenBy = choice;
            yield chunk;
          }
        } catch (err) {
          // A stall (or a provider that cannot be set up) is a failure like any other: before audio the next one speaks.
          error = err instanceof Error ? err : new Error(String(err));
        } finally {
          signal.removeEventListener('abort', forward);
          request.abort();
        }
        if (signal.aborted) return;
        if (!error) {
          this.markUp(choice);
          return;
        }
        lastError = error;
        this.opts.log.warn(`voice-mode worker: speech ${choice.provider}/${choice.model} failed`, {
          err: error.message,
          partial: spoke,
        });
        if (spoke) throw error;
        if (attempt > 0 || (error as { retryable?: boolean }).retryable !== true) break;
        await pause(TTS_RETRY_DELAY_MS);
      }
      this.markDown(choice);
    }
    throw lastError;
  }

  async close(): Promise<void> {
    this.closed = true;
    const all = [...this.instances.values(), ...(this.pending ? [this.pending.instance] : [])];
    this.instances.clear();
    this.pending = undefined;
    await Promise.all(all.map((instance) => instance.close()));
  }

  /** Who speaks a line, in order: the active choice (last while it is down), its fallback, the default; each once, with a key. */
  private order(): TtsChoice[] {
    const fallback = TTS_REGISTRY[this.current.provider].fallback(this.current);
    const all = [this.current, ...(fallback ? [fallback] : []), TTS_DEFAULT_CHOICE].filter(
      (choice, i, list) => list.findIndex((other) => sameTts(other, choice)) === i,
    );
    const order = this.now() < this.downUntil ? [...all.slice(1), all[0]] : all;
    return order.filter((choice) => this.opts.keys[choice.provider]);
  }

  private instance(choice: TtsChoice): TtsInstance {
    const key = ttsKey(choice);
    let instance = this.instances.get(key);
    if (!instance) {
      instance = this.build(choice, this.opts.keys[choice.provider] ?? '');
      this.instances.set(key, instance);
    }
    return instance;
  }

  private build(choice: TtsChoice, apiKey: string): TtsInstance {
    return this.opts.build
      ? this.opts.build(choice, apiKey)
      : TTS_REGISTRY[choice.provider].build(choice, apiKey, this.opts.log);
  }

  private dropPending(): void {
    void this.pending?.instance.close();
    this.pending = undefined;
  }

  private markDown(choice: TtsChoice): void {
    if (!sameTts(choice, this.current)) return;
    this.downUntil = this.now() + TTS_RECOVERY_DELAY_MS;
  }

  private markUp(choice: TtsChoice): void {
    if (!sameTts(choice, this.current) || this.downUntil === 0) return;
    this.downUntil = 0;
    this.opts.log.info(`voice-mode worker: speech ${choice.provider}/${choice.model} is back`);
  }
}

/** The stream's items until it ends, or until none came for `ms` (then it stops, as a stall). */
async function* withIdleTimeout<T>(stream: AsyncIterable<T>, ms: number): AsyncGenerator<T> {
  const it = stream[Symbol.asyncIterator]();
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stalled = new Promise<'stalled'>((resolve) => (timer = setTimeout(() => resolve('stalled'), ms)));
      const next = await Promise.race([it.next(), stalled]).finally(() => clearTimeout(timer));
      if (next === 'stalled') throw new Error(`speech stalled: no audio for ${ms} ms`);
      if (next.done) return;
      yield next.value;
    }
  } finally {
    // The stream finishes its own cleanup once the request's abort ended it.
    void it.return?.()?.catch(() => undefined);
  }
}

/** One caller turn's audio as the transcription heard it: 16 kHz mono PCM. */
export interface TurnAudio {
  pcm: Int16Array;
  sampleRate: number;
  startedAt: number;
  endedAt: number;
  speechMs: number;
  truncated: boolean;
}

/** The caller's last RING_MS of audio by stream position (16 kHz samples since the call's first frame). */
export class AudioRing {
  private readonly buffer = new Int16Array(samplesOf(RING_MS));
  /** Samples taken so far. */
  position = 0;

  push(pcm: Int16Array): void {
    const size = this.buffer.length;
    const data = pcm.length > size ? pcm.subarray(pcm.length - size) : pcm;
    const at = (this.position + pcm.length - data.length) % size;
    const first = Math.min(data.length, size - at);
    this.buffer.set(data.subarray(0, first), at);
    this.buffer.set(data.subarray(first), 0);
    this.position += pcm.length;
  }

  /** The audio from stream position `from` to now; what is older than the ring is gone. */
  since(from: number): Int16Array {
    const size = this.buffer.length;
    const start = Math.max(from, this.position - size, 0);
    const out = new Int16Array(Math.max(0, this.position - start));
    for (let i = 0; i < out.length; i++) out[i] = this.buffer[(start + i) % size];
    return out;
  }
}

/** Keeps one turn's audio for its recording: from its pre-roll to its end, capped at MAX_RECORDED_TURN_MS. */
export class TurnCapture {
  private chunks: Int16Array[] = [];
  private samples = 0;
  private startedAt = 0;
  private truncated = false;
  private open = false;

  constructor(private readonly now: () => number = () => Date.now()) {}

  start(preRoll: Int16Array): void {
    this.open = true;
    this.chunks = [];
    this.samples = 0;
    this.truncated = false;
    this.startedAt = this.now() - msOf(preRoll.length);
    this.push(preRoll);
  }

  push(pcm: Int16Array): void {
    if (!this.open || !pcm.length) return;
    if (this.samples >= samplesOf(MAX_RECORDED_TURN_MS)) {
      this.truncated = true;
      return;
    }
    this.chunks.push(pcm.slice());
    this.samples += pcm.length;
  }

  /** The turn's audio up to `keep` samples (its last speech plus a pad); the capture stops. */
  take(speechMs: number, keep = Infinity): TurnAudio | undefined {
    if (!this.open) return undefined;
    this.open = false;
    const length = Math.min(this.samples, keep);
    const pcm = new Int16Array(length);
    let offset = 0;
    for (const chunk of this.chunks) {
      if (offset >= length) break;
      const part = chunk.subarray(0, length - offset);
      pcm.set(part, offset);
      offset += part.length;
    }
    this.chunks = [];
    return {
      pcm,
      sampleRate: INPUT_SAMPLE_RATE,
      startedAt: this.startedAt,
      endedAt: this.startedAt + msOf(length),
      speechMs: Math.round(speechMs),
      truncated: this.truncated,
    };
  }
}

/**
 * The page's send cue: while a stretch of caller speech waits out the closing silence that sends
 * it, the `nanoclaw.voice-mode.pending` attribute says how far into that silence it is; it clears
 * when the caller speaks again, the turn goes out or is dropped, the agent speaks, or the turn
 * is overdue (a transcript of only whitespace commits nothing and times nothing out).
 */
export class SendCountdown {
  private waits = 0;
  private shown = false;
  private expiry?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly publish: (value: string) => void,
    private readonly silenceMs: number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** The caller's speech ended at `speechEndedAt`; the turn goes out `silenceMs` after that. */
  stopped(speechEndedAt: number): void {
    const elapsed = Math.round(Math.max(0, Math.min(this.silenceMs, this.now() - speechEndedAt)));
    this.shown = true;
    this.publish(`${++this.waits}:${elapsed}:${this.silenceMs}`);
    clearTimeout(this.expiry);
    this.expiry = setTimeout(() => this.clear(), this.silenceMs - elapsed + TURN_SETTLE_MS);
    this.expiry.unref();
  }

  clear(): void {
    clearTimeout(this.expiry);
    if (!this.shown) return;
    this.shown = false;
    this.publish('');
  }
}

function pcmBytes(pcm: Int16Array): Buffer {
  const data = Buffer.alloc(pcm.length * 2);
  for (let i = 0; i < pcm.length; i++) data.writeInt16LE(pcm[i], i * 2);
  return data;
}

function pcmToWav(pcm: Int16Array, sampleRate: number): Buffer {
  const data = pcmBytes(pcm);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** What a turn recording's sidecar JSON says about it. */
export interface TurnRecord {
  callId: string;
  lineId: string;
  agent: string;
  turn: number;
  startedAt: string;
  endedAt: string;
  speechMs: number;
  truncated: boolean;
  /** The model that transcribed the turn. */
  sttModel: string;
  /** The text handed to the host; empty when the turn was dropped or lost, with `reason`. */
  transcript: string;
  reason?: string;
  host?: SendResult;
}

/** Where turn recordings go: NanoClaw's data directory, which git ignores. */
export const recordingsRoot = (): string => path.join(DATA_DIR, 'voice-recordings');

export const pathSegment = (name: string): string =>
  name
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'unnamed';

/** One spoken line, as its `voice-mode.reply` event reports it: never its words. */
export interface SpokenLine {
  outcome: 'spoken' | 'partial' | 'failed';
  /** The speech provider and model its audio came from, as `<provider>/<model>`; absent when none came. */
  model?: string;
  /** The voice its audio came from; absent when none came. */
  voice?: string;
  /** Its audio came from another choice than the line's active one. */
  fallback: boolean;
  /** From the synthesis request to the model's first audio. */
  firstAudioMs?: number;
  /** From the first audio to its playing: the line waited for the caller. */
  heldMs?: number;
  durationMs: number;
  peakDb: number;
  rmsDb: number;
}

/** One line's numbers, gathered as its audio goes to the speech track. */
export class LineMeter {
  private readonly startedAt: number;
  private firstAudioAt = 0;
  private playingAt = 0;
  private samples = 0;
  private peak = 0;
  private squares = 0;

  constructor(private readonly now: () => number = () => Date.now()) {
    this.startedAt = now();
  }

  /** Audio came from the speech model. */
  audio(): void {
    this.firstAudioAt ||= this.now();
  }

  /** Its audio starts to play. */
  playing(): void {
    this.playingAt ||= this.now();
  }

  frame(pcm: Int16Array): void {
    for (const v of pcm) {
      this.peak = Math.max(this.peak, Math.abs(v));
      this.squares += v * v;
    }
    this.samples += pcm.length;
  }

  get levels(): { peakDb: number; rmsDb: number } {
    const db = (x: number) => (x > 0 ? Math.round(20 * Math.log10(x / 32768) * 10) / 10 : -Infinity);
    return { peakDb: db(this.peak), rmsDb: db(Math.sqrt(this.squares / Math.max(1, this.samples))) };
  }

  /**
   * The line's numbers, or null when it neither played nor failed (the call ended first).
   * `by`: what its audio came from; `primary`: the line's active choice. `cut`: the call ended while it played.
   */
  done(o: { by?: TtsChoice; primary: TtsChoice; failed: boolean; cut: boolean }): SpokenLine | null {
    if (!this.samples && !o.failed) return null;
    const outcome = o.failed ? (this.samples ? 'partial' : 'failed') : o.cut ? 'partial' : 'spoken';
    return {
      outcome,
      ...(this.firstAudioAt && o.by
        ? {
            model: `${o.by.provider}/${o.by.model}`,
            voice: o.by.voice,
            fallback: !sameTts(o.by, o.primary),
            firstAudioMs: this.firstAudioAt - this.startedAt,
          }
        : { fallback: false }),
      ...(this.firstAudioAt && this.playingAt ? { heldMs: this.playingAt - this.firstAudioAt } : {}),
      durationMs: Math.round((this.samples * 1000) / TTS_SAMPLE_RATE),
      ...this.levels,
    };
  }
}

/** A recording's `<root>/<agent>/<YYYY-MM-DD>` directory (`at` an ISO time), and its `<callId>-<suffix>` path there. */
const recordingPath = (root: string, call: { agent: string; callId: string }, at: string, suffix: string) => {
  const dir = path.join(root, pathSegment(call.agent), at.slice(0, 10));
  return { dir, base: path.join(dir, `${pathSegment(call.callId)}-${suffix}`) };
};

/**
 * Writes a spoken reply's audio, exactly as it went to the speech track (24 kHz mono), as
 * `<root>/<agent>/<YYYY-MM-DD>/<callId>-reply-<n>.wav`, next to the call's turn recordings, owner-only.
 */
export async function writeReplyRecording(
  root: string,
  call: { agent: string; callId: string },
  reply: number,
  pcm: Int16Array,
  at = Date.now(),
): Promise<string> {
  const { dir, base } = recordingPath(root, call, new Date(at).toISOString(), `reply-${reply}`);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = `${base}.wav`;
  await fs.promises.writeFile(file, pcmToWav(pcm, TTS_SAMPLE_RATE), { mode: 0o600 });
  return file;
}

/** Writes `<root>/<agent>/<YYYY-MM-DD>/<callId>-<turn>.wav` and `.json`, owner-only. */
export async function writeTurnRecording(root: string, record: TurnRecord, audio: TurnAudio): Promise<string> {
  const { dir, base } = recordingPath(root, record, record.startedAt, String(record.turn));
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.promises.writeFile(`${base}.wav`, pcmToWav(audio.pcm, audio.sampleRate), { mode: 0o600 });
  await fs.promises.writeFile(`${base}.json`, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  return base;
}

const turnRecordOf = (
  meta: LiveKitJobMetadata,
  turn: number,
  audio: TurnAudio,
  transcript: string,
  outcome: { reason?: string; host?: SendResult } = {},
): TurnRecord => ({
  callId: meta.callId,
  lineId: meta.lineId,
  agent: meta.agentName,
  turn,
  startedAt: new Date(audio.startedAt).toISOString(),
  endedAt: new Date(audio.endedAt).toISOString(),
  speechMs: audio.speechMs,
  truncated: audio.truncated,
  sttModel: meta.sttModel,
  transcript,
  ...outcome,
});

/** A wake word detection in a call recording: where its scored window ended, and its score. */
export interface CallWakeEvent {
  streamMs: number;
  score: number;
}

/** What a call recording's sidecar JSON says about it. */
export interface CallRecord {
  callId: string;
  lineId: string;
  agent: string;
  startedAt: string;
  endedAt?: string;
  durationMs: number;
  wakeModel?: string;
  wakeThreshold?: number;
  wakes: CallWakeEvent[];
}

/** How often the WAV header is brought up to date, so a call cut off by a crash still reads. */
const CALL_RECORDING_HEADER_MS = 5_000;

/**
 * The caller's whole call as the worker heard it (16 kHz mono; on a plain call the agent's lines as
 * silence, on a jev call the caller's audio throughout), waiting included:
 * `<root>/<agent>/<YYYY-MM-DD>/<callId>-call.wav` and `.json`, owner-only. Audio goes to disk as it
 * comes, in order; the header's sizes are rewritten every few seconds and at `close`.
 */
export class CallRecording {
  readonly base: string;
  private readonly record: Omit<CallRecord, 'durationMs'>;
  private readonly file: Promise<fs.promises.FileHandle>;
  /** Every write, in order: the audio appends, the header patches, the close. */
  private chain: Promise<unknown>;
  private bytes = 0;
  private sinceHeader = 0;
  private closed = false;
  private failed = false;

  constructor(
    root: string,
    call: { callId: string; lineId: string; agent: string },
    private readonly log: Pick<Console, 'warn'>,
    at = Date.now(),
  ) {
    const startedAt = new Date(at).toISOString();
    const { dir, base } = recordingPath(root, call, startedAt, 'call');
    this.base = base;
    this.record = { ...call, startedAt, wakes: [] };
    this.file = fs.promises
      .mkdir(dir, { recursive: true, mode: 0o700 })
      .then(() => fs.promises.open(`${this.base}.wav`, 'w', 0o600));
    this.chain = this.file
      .then((file) => file.write(pcmToWav(new Int16Array(0), INPUT_SAMPLE_RATE), 0, 44, 0))
      .then(() => this.writeJson(0));
    this.chain.catch((err: unknown) => this.fail(err));
  }

  push(pcm: Int16Array): void {
    if (this.closed || pcm.length === 0) return;
    const data = pcmBytes(pcm);
    const at = 44 + this.bytes;
    this.bytes += data.length;
    this.sinceHeader += pcm.length;
    this.then((file) => file.write(data, 0, data.length, at));
    if (this.sinceHeader >= samplesOf(CALL_RECORDING_HEADER_MS)) {
      this.sinceHeader = 0;
      const written = this.bytes;
      this.then((file) => this.patchHeader(file, written));
      this.then(() => this.writeJson(written));
    }
  }

  wake(event: CallWakeEvent): void {
    if (!this.closed) this.record.wakes.push(event);
  }

  /** The header and the JSON with how the call ended; safe to call more than once. */
  async close(wake?: { model?: string; threshold?: number }): Promise<void> {
    if (this.closed)
      return this.chain.then(
        () => undefined,
        () => undefined,
      );
    this.closed = true;
    this.record.endedAt = new Date().toISOString();
    if (wake?.model) this.record.wakeModel = wake.model;
    if (wake?.threshold !== undefined) this.record.wakeThreshold = wake.threshold;
    const written = this.bytes;
    this.then((file) => this.patchHeader(file, written));
    this.then(() => this.writeJson(written));
    this.then((file) => file.close());
    await this.chain.catch(() => undefined);
  }

  private then(step: (file: fs.promises.FileHandle) => Promise<unknown>): void {
    this.chain = this.chain.then(() => this.file.then(step));
    this.chain.catch((err: unknown) => this.fail(err));
  }

  /** The sizes in the header, for the audio written up to `bytes`. */
  private async patchHeader(file: fs.promises.FileHandle, bytes: number): Promise<void> {
    const sizes = Buffer.alloc(4);
    sizes.writeUInt32LE(36 + bytes, 0);
    await file.write(sizes, 0, 4, 4);
    sizes.writeUInt32LE(bytes, 0);
    await file.write(sizes, 0, 4, 40);
  }

  /** The sidecar for the audio written up to `bytes`, with the wakes so far: rewritten with the header. */
  private writeJson(bytes: number): Promise<void> {
    const record = { ...this.record, durationMs: Math.round(msOf(bytes / 2)) };
    return fs.promises.writeFile(`${this.base}.json`, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  }

  private fail(err: unknown): void {
    if (this.failed) return;
    this.failed = true;
    this.closed = true;
    this.log.warn('voice-mode worker: the call recording stopped', { err });
  }
}

/** Deletes recordings older than `days`, and the directories that leaves empty; returns how many files went. */
export async function pruneRecordings(root: string, days: number, now = Date.now()): Promise<number> {
  const cutoff = now - days * DAY_MS;
  let removed = 0;
  const walk = async (dir: string): Promise<boolean> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    let left = entries.length;
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (await walk(full)) {
          await fs.promises.rmdir(full).catch(() => undefined);
          left--;
        }
      } else if (entry.isFile()) {
        // One file that cannot go must not stop the rest from going.
        const gone = await fs.promises
          .stat(full)
          .then(async (stat) => stat.mtimeMs < cutoff && (await fs.promises.unlink(full), true))
          .catch(() => false);
        if (gone) {
          removed++;
          left--;
        }
      }
    }
    return left === 0;
  };
  await walk(root);
  return removed;
}

/**
 * A worker on/off setting. With no `on` list it is on unless it says 0, off or false in any case
 * (VOICE_MODE_TTS_DEESS, VOICE_MODE_TTS_NOTCH); with one, on only for one of those values exactly
 * (VOICE_MODE_TRANSCRIPT_DEBUG `1`, VOICE_MODE_CALL_RECORDING `1` or `true`).
 */
export function envSwitch(raw: string | undefined, on?: readonly string[]): boolean {
  const value = raw?.trim() ?? '';
  return on ? on.includes(value) : !['0', 'off', 'false'].includes(value.toLowerCase());
}

/** VOICE_MODE_RECORDINGS_DAYS: 0 (the default) records nothing. */
export function recordingDays(raw: string | undefined): number {
  const days = Number(raw?.trim() || 0);
  return Number.isInteger(days) && days > 0 ? days : 0;
}

/** The call's room: what the turn logic needs from the audio, tracks and data channels. Faked in tests. */
export interface CallVoice {
  /**
   * Speak a line, uninterruptible once it plays; resolves after playout with whether it was heard
   * (all of it synthesized). `ready` is awaited before its first audio plays: the caller may be
   * finishing a turn they started while the line was synthesized.
   */
  say(text: string, ready?: () => Promise<void>): Promise<boolean>;
  /**
   * `say` for the jev loop: `signal` aborts the line's playout (not a synthesis failure), and the
   * outcome says how much of it played.
   */
  speak(text: string, ready: () => Promise<void>, signal: AbortSignal): Promise<LineOutcome>;
  /** Holds the playing line at its next unplayed sample, or lets it go on from there. */
  setSpeechPaused(paused: boolean): void;
  setSpeechDucked(ducked: boolean): void;
  playedText(): string;
  /** The `nanoclaw.voice-mode.thinking` attribute. */
  setThinking(thinking: boolean): void;
  /** One message on the `nanoclaw.voice-mode.turn` topic. */
  publishTurn(status: CallTurnStatus): void;
  /** One message on the `nanoclaw.voice-mode.reply` topic, sent right before the line it describes is spoken. */
  publishReply(info: CallReplyInfo): void;
  /** Words that will never be sent, on the `nanoclaw.voice-mode.turn` topic. */
  publishDropped(dropped: CallDroppedSpeech): void;
  /** On the `nanoclaw.voice-mode.turn` topic: the caller spoke under the agent's line, unheard. */
  publishUnheard(): void;
  /** The page's send countdown (the `nanoclaw.voice-mode.pending` attribute); '' clears it. */
  setPending(value: string): void;
  /** The caller's caption for turn `segment`: interim text as it grows, then its final text; `mark` when it ends in a command. */
  caption(segment: number, text: string, final: boolean, mark?: CaptionMark): void;
  /** Review mode's controls. */
  review: ReviewSession;
  /**
   * The `settings` RPC's `tts` of request `gen`: what speaks from the next line on. Returns the reply's
   * error when it is refused; absent where the room cannot switch.
   */
  selectTts?(tts: NonNullable<ReviewRequest['tts']>, gen: number): ReviewReply['error'] | undefined;
  /**
   * Play a sound cue on the call's cue track; resolves once the track took all of it (heard about 0.1 s
   * later). `started` once it took the first frame.
   */
  playCue(kind: CueKind, started?: () => void): Promise<void>;
  /** Loop the typing sound on the cue track (under no cue), or stop it. */
  setTyping?(on: boolean): void;
  close(): Promise<void>;
}

/** Review mode's page side: its state topic and its RPCs. */
export interface ReviewSession {
  /** One message on the `nanoclaw.voice-mode.review` topic. */
  publishReview(state: CallReviewState): void;
  /**
   * Answer the page's review and settings RPCs with `handle`, and tell the page review mode and
   * spoken commands are on offer, in the same update as the agent's first `listening` state: the
   * room publishes no agent state before this.
   */
  serve(handle: (op: ReviewOp, payload: string, callerIdentity: string) => Promise<string>): void;
}

/** What the room reports back. */
export interface CallVoiceEvents {
  onInterrupt?(request: AppInterrupt, track: CallerMic | undefined): AppInterruptReply;
  /** The caller's audio: 16 kHz mono, every frame since the first, so stream positions line up. */
  onAudio(pcm: Int16Array): void;
  /** The VAD: the caller's speech started or ended at stream position `at` (16 kHz samples). */
  onSpeech(speaking: boolean, at: number): void;
  /** The VAD analyzed the audio through stream position `at`, its last window with speech ending at `quietFrom`. */
  onVad(at: number, quietFrom: number): void;
  /** Each VAD window's speech probability, the window ending at stream position `at`. */
  onVadWindow?(at: number, probability: number): void;
  /** The agent's audio started or stopped playing. */
  onAgentSpeaking(speaking: boolean): void;
  onClosed(reason: string): void;
}

/** A finished turn's recording, if turns are recorded. */
export interface TurnTake {
  audio?: TurnAudio;
  /** How its activity went, for its `voice-mode.turn` event. */
  facts?: TurnFacts;
}

/** What became of a turn, in its `voice-mode.turn` event. */
export type TurnOutcome = 'sent' | 'discarded' | 'empty' | 'lost' | 'unaddressed';

/** A finished turn's activity, as its `voice-mode.turn` event reports it: never its words. */
export interface TurnFacts {
  segment: number;
  mode: 'handsfree' | 'wake' | 'manual';
  endedBy: TurnEnd;
  /** Where its text came from: the final, the last interim (`collapsed`: the final shrank to its end), or none. */
  source: 'final' | 'interim' | 'none';
  collapsed?: boolean;
  finals: number;
  /** Some of its audio never reached the transcription. */
  audioLost?: boolean;
  /** Its activity went on in a fresh transcription socket and activity this many times (Heard.rotations). */
  rotations?: number;
  words: number;
  speechMs: number;
  /** Wall clock of the caller's last speech end, where the stage timings count from. */
  speechEndAt: number;
  /** The activity ended (activityEnd sent). */
  activityEndMs: number;
  /** Its text was in (the final, or the cap on waiting for one). */
  finalMs: number;
  /** A spoken send: the interim ending in the send word came, the quiet was enough, the turn committed (its sent cue asked for), and the cue's first frame went out. */
  candidateMs?: number;
  quietMs?: number;
  commitMs?: number;
  cueMs?: number;
  /** A committed send went with its words at the act: the final had none (`empty`), ended in a discard, or split differently at a wake phrase. */
  fallback?: 'empty' | 'discard' | 'wake_split';
  /** Lone commands nobody said (the transcription's echo of its vocabulary) ignored since the turn before it. */
  echoes?: number;
}

/** What became of a turn handed to the host. */
export interface SendResult {
  accepted: boolean;
  /** The host's id for an accepted turn. */
  id?: string;
  status?: number;
  error?: string;
  /** The key the turn went out under, for the host's `turn-stored` when it stores a timed-out turn after all. */
  turnKey?: string;
}
/** What became of a turn handed to the host, and when its POST started (wall clock). */
export type TurnSent = (result: SendResult, postAt: number) => void;

export interface TurnTakingDeps {
  send(text: string): Promise<SendResult>;
  say(text: string): Promise<boolean>;
  setThinking(thinking: boolean): void;
  /** What the line about to be spoken is, for the page's caption labels. */
  announce?(info: CallReplyInfo): void;
  /** Right before a line is spoken: review mode stops a recording the line takes the channel from. */
  beforeSpeak?(): void;
  /**
   * The queued lines are done and no other one is queued: over to the caller. `spoken`: whether
   * any of them was heard; when the speech model failed on all of them, the caller heard nothing.
   */
  spokenAll?(spoken: boolean): void;
  log: Pick<Console, 'info' | 'warn'>;
  now?: () => number;
}

/**
 * The turn-taking rules on top of the session: turns out in order, replies in when the caller
 * is not mid-turn, "thinking" while the agent works, and a spoken line when something is lost.
 */
export class TurnTaking {
  private readonly now: () => number;
  private callerSpeaking = false;
  /** Like a caller mid-turn, these hold replies for a while: an open review recording, and an open auto turn. */
  private readonly holds = new Set<'review' | 'turn'>();
  /** Until then, the caller's last speech may still be committed as a turn. */
  private turnOpenUntil = 0;
  private sends: Promise<void> = Promise.resolve();
  /** Turns that closed and have not gone yet, in the order they closed: each goes once those before it went or were skipped. */
  private readonly slots: Array<{ job?: (() => Promise<void>) | null }> = [];
  /** A turn the host did not answer in time and may still store: the turns after it wait for its `turn-stored`. */
  private unconfirmed?: { turnKey: string; resolve: () => void };
  /** Turns the host stored before their timed-out POST came back (its event outran the 504), by key: their host id. */
  private readonly storedEarly = new Map<string, string>();
  /** Waiting in sent() for the slots to drain. */
  private readonly drained = new Set<() => void>();
  private speech: Promise<void> = Promise.resolve();
  private readonly wakers = new Set<() => void>();
  private thinkingUntil = 0;
  /** A turn the host took has had no reply yet: the agent's typing means it works on it. */
  private awaitingReply = false;
  /** A reply arrived and its line has not ended: the page keeps "working" until its audio plays. */
  private replyComing = false;
  private thinking?: boolean;
  private statusTimer?: ReturnType<typeof setTimeout>;
  private feedbackQueued = false;
  private closed = false;
  /** Spoken lines queued or playing, so a line can say another one follows it. */
  private queued = 0;
  /** Whether a line was heard since the queue last ran dry. */
  private spokeSinceIdle = false;
  /** The label of the line being spoken, until it is done. */
  private speakingLine?: CallReplyInfo;
  private replies = 0;
  private readonly partsByTurn = new Map<number, number>();
  /** Whether the call talks in a chat (the host's `chat` event), so its lines can point there. */
  private inChat = false;

  constructor(
    private readonly deps: TurnTakingDeps,
    private readonly options: {
      silenceMs: number;
      language: CallLanguage;
      /** Whether the call's languages include Ukrainian (callLanguages); unset is yes. */
      ukrainian?: boolean;
    },
  ) {
    this.now = deps.now ?? (() => Date.now());
    this.refresh();
  }

  onCallerSpeaking(speaking: boolean): void {
    this.callerSpeaking = speaking;
    if (!speaking) this.turnOpenUntil = this.now() + this.options.silenceMs + TURN_SETTLE_MS;
    this.wake();
  }

  /** Review mode opened or closed a recording, or an auto turn for the agent opened or ended. */
  setCaptureOpen(open: boolean, by: 'review' | 'turn' = 'review'): void {
    if (open) this.holds.add(by);
    else this.holds.delete(by);
    this.wake();
  }

  /** A line is queued or playing. */
  get speaking(): boolean {
    return this.queued > 0;
  }

  /** The agent works on a turn (the "thinking" the page shows). */
  get working(): boolean {
    return this.thinking === true;
  }

  /**
   * The caller's last speech ended without a turn (noise, words before the wake phrase, a discard):
   * a reply need not wait out the settle time for a turn that will not come.
   */
  releaseTurn(): void {
    if (this.turnOpenUntil === 0) return;
    this.turnOpenUntil = 0;
    this.wake();
  }

  /** Review mode took over: no pause will commit the auto mode's open turn. */
  resetCaller(): void {
    this.callerSpeaking = false;
    this.turnOpenUntil = 0;
    this.wake();
  }

  /**
   * A place in the order turns go to the host in, taken as a turn closes, before its text is in: filled
   * with its text, or skipped. A slot filled after the call ended still goes: its sent cue played.
   */
  reserve(): { send(text: string, onSent?: TurnSent): void; skip(): void } {
    const slot: (typeof this.slots)[number] = {};
    this.slots.push(slot);
    const fill = (job: (() => Promise<void>) | null) => {
      if (slot.job !== undefined) return;
      slot.job = job;
      this.drain();
    };
    return {
      send: (text, onSent) => {
        if (slot.job !== undefined) return;
        this.turnOpenUntil = 0;
        this.options.language = languageOf(text, this.options.ukrainian ?? true) ?? this.options.language;
        this.wake();
        fill(() => this.sendTurn(text, onSent));
      },
      skip: () => fill(null),
    };
  }

  /** The host stored a turn it had not answered in time: the turns after it go now. */
  stored(turnKey: string, id: string): void {
    if (this.unconfirmed?.turnKey === turnKey) {
      this.unconfirmed.resolve();
      this.unconfirmed = undefined;
      return;
    }
    // Its 504 may still be on the way: that turn then counts as taken, and holds nothing back.
    setCapped(this.storedEarly, turnKey, id);
  }

  /** Settles once every turn that closed so far went to the host or was skipped. */
  async sent(): Promise<void> {
    for (;;) {
      if (this.slots.length) {
        await new Promise<void>((resolve) => this.drained.add(resolve));
        continue;
      }
      const settled = this.sends;
      await settled;
      if (settled === this.sends && !this.slots.length) return;
    }
  }

  private drain(): void {
    while (this.slots[0]?.job !== undefined) {
      const job = this.slots.shift()!.job;
      if (job) {
        this.sends = this.sends
          .then(job)
          .catch((err: unknown) => this.deps.log.warn('voice-mode worker: sending a turn failed', { err }));
      }
    }
    for (const wake of [...this.drained]) {
      this.drained.delete(wake);
      wake();
    }
  }

  onTurnLost(reason: 'stt' | 'empty', fields: Record<string, unknown> = {}): void {
    if (this.closed) return;
    this.deps.log.warn(`voice-mode worker: a turn was lost (${reason})`, fields);
    this.feedback('turn');
  }

  /**
   * A complete agent message from the host. `turn` is the caller turn it answers, null when it
   * answers none of this call's turns, undefined when that is not known.
   */
  onReply(text: string, turn?: number | null): void {
    if (this.closed) return;
    this.thinkingUntil = 0;
    this.awaitingReply = false;
    const full = speakableText(text);
    // Working until the line is heard: its speech takes a moment to synthesize.
    this.replyComing = !!full;
    this.refresh();
    if (!full) return;
    this.enqueue(async () => {
      let about: Omit<CallReplyInfo, 'reply' | 'more'>;
      if (typeof turn === 'number') {
        const part = (this.partsByTurn.get(turn) ?? 0) + 1;
        this.partsByTurn.set(turn, part);
        about = { turn, part };
      } else {
        about = turn === null ? { unprompted: true } : {};
      }
      const reply = this.announce(about);
      const heard = await this.say(full).finally(() => this.replyHeard());
      if (heard) return;
      if (this.closed) return;
      this.deps.log.warn('voice-mode worker: a reply could not be synthesized');
      // Nothing was heard: the page shows the words instead.
      this.deps.announce?.({ reply, ...about, unspoken: true, text: full });
      this.feedback('reply');
    });
  }

  /** The host's `chat` event: the call now talks in a chat, or has none. */
  onChat(inChat: boolean): void {
    this.inChat = inChat;
  }

  /**
   * The agent is working: it picked up new work (`pickup`, the host's `working`), or it types on a
   * turn the host took and has not answered yet. Typing after its reply (its own follow-up work)
   * says nothing to the caller, who would otherwise see "working" with nothing coming.
   */
  onThinking(pickup = false): void {
    if (this.closed || (!pickup && !this.awaitingReply)) return;
    this.thinkingUntil = Math.max(this.thinkingUntil, this.now() + THINKING_HOLD_MS);
    this.refresh();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.statusTimer);
    this.unconfirmed?.resolve();
    this.unconfirmed = undefined;
    this.wake();
  }

  /** Settles once every queued line was spoken or dropped; for tests. */
  async idle(): Promise<void> {
    let settled: Promise<void>;
    do {
      settled = this.speech;
      await this.sends;
      await settled;
    } while (settled !== this.speech);
  }

  private async sendTurn(text: string, onSent?: TurnSent): Promise<void> {
    const postAt = this.now();
    let result = await this.deps.send(text).catch((err: unknown): SendResult => {
      this.deps.log.warn('voice-mode worker: sending a turn threw', { err });
      return { accepted: false, error: err instanceof Error ? err.message : String(err) };
    });
    const storedId = result.turnKey ? this.storedEarly.get(result.turnKey) : undefined;
    if (!result.accepted && storedId !== undefined && hostLossReason(result) === 'timeout') {
      this.storedEarly.delete(result.turnKey!);
      result = { accepted: true, turnKey: result.turnKey, id: storedId };
    }
    onSent?.(result, postAt);
    if (this.closed) return;
    if (!result.accepted) {
      this.feedback(hostLossReason(result));
      const turnKey = result.turnKey;
      if (!turnKey || hostLossReason(result) !== 'timeout') return;
      // The host may still store it: the turns after it wait for its `turn-stored`, or the call's end,
      // so none overtakes it.
      return new Promise<void>((resolve) => (this.unconfirmed = { turnKey, resolve }));
    }
    this.tookTurn();
  }

  /** The host took a turn: the agent works on it. */
  private tookTurn(): void {
    if (this.closed) return;
    this.awaitingReply = true;
    this.thinkingUntil = Math.max(this.thinkingUntil, this.now() + AWAIT_REPLY_MS);
    this.refresh();
  }

  private feedback(kind: FailureKind): void {
    if (this.closed || this.feedbackQueued) return;
    this.feedbackQueued = true;
    this.enqueue(async () => {
      this.feedbackQueued = false;
      this.announce({ notice: true });
      const line = kind === 'timeout' && !this.inChat ? 'timeout_no_chat' : kind;
      await this.say(FAILURE_LINES[line][this.options.language]);
    });
  }

  private async say(text: string): Promise<boolean> {
    try {
      const spoken = await this.deps.say(text);
      if (spoken) this.spokeSinceIdle = true;
      return spoken;
    } finally {
      this.speakingLine = undefined;
    }
  }

  /** Labels the next line; returns its number. */
  private announce(info: Omit<CallReplyInfo, 'reply' | 'more'>): number {
    const reply = ++this.replies;
    this.speakingLine = { reply, ...info, ...(this.queued > 1 ? { more: true } : {}) };
    this.deps.announce?.(this.speakingLine);
    return reply;
  }

  private enqueue(job: () => Promise<void>): void {
    // A line queued while another plays: that one's label says another follows after all, so the
    // page holds "speaking" across the gap while this one is synthesized.
    const playing = this.speakingLine;
    if (playing && !playing.more) {
      this.speakingLine = { ...playing, more: true };
      this.deps.announce?.(this.speakingLine);
    }
    this.queued++;
    this.speech = this.speech
      .then(async () => {
        await this.callerIdle();
        if (this.closed) return;
        this.deps.beforeSpeak?.();
        await job();
      })
      .catch((err: unknown) => this.deps.log.warn('voice-mode worker: speaking failed', { err }))
      .finally(() => {
        if (--this.queued > 0 || this.closed) return;
        const spoken = this.spokeSinceIdle;
        this.spokeSinceIdle = false;
        this.deps.spokenAll?.(spoken);
      });
  }

  /**
   * A line about to play waits for the caller like a queued one does: speech they started while it
   * was synthesized is a turn of theirs, never talked over or lost.
   */
  waitForCaller(): Promise<void> {
    return this.callerIdle();
  }

  /** Resolves when the caller is neither talking nor about to have a turn committed, or after a cap. */
  private async callerIdle(): Promise<void> {
    const deadline = this.now() + this.options.silenceMs + MAX_IDLE_WAIT_MS;
    while (!this.closed) {
      const t = this.now();
      const busy = this.callerSpeaking || this.holds.size > 0;
      if (!busy && t >= this.turnOpenUntil) return;
      if (t >= deadline) {
        this.deps.log.info('voice-mode worker: the caller is still talking; the reply takes the channel');
        return;
      }
      const until = busy ? deadline : Math.min(deadline, this.turnOpenUntil);
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.wakers.delete(done);
          resolve();
        };
        const timer = setTimeout(done, until - t);
        this.wakers.add(done);
      });
    }
  }

  private wake(): void {
    for (const wake of [...this.wakers]) wake();
  }

  /** A turn the host took still awaits its reply: the agent's typing means it works on it. */
  expectReply(): void {
    this.awaitingReply = true;
  }

  /**
   * The reply's line ended (heard or not): it no longer holds "working". While it plays the page shows
   * the agent speaking anyway, so the hold spans the gap before its audio, whichever signal comes first.
   */
  replyHeard(): void {
    if (!this.replyComing) return;
    this.replyComing = false;
    this.refresh();
  }

  private refresh(): void {
    if (this.closed) return;
    const t = this.now();
    const next = t < this.thinkingUntil || this.replyComing;
    clearTimeout(this.statusTimer);
    // Only the hold expires on its own; a reply still coming lets go through replyHeard.
    if (t < this.thinkingUntil) {
      this.statusTimer = setTimeout(() => this.refresh(), this.thinkingUntil - t + 1);
      this.statusTimer.unref?.();
    }
    if (next !== this.thinking) {
      this.thinking = next;
      this.deps.setThinking(next);
    }
  }
}

/** Why the host did not take a turn, as the page's turn status says it. */
export function hostLossReason(result: SendResult): 'rate_limited' | 'rejected' | 'timeout' {
  if (result.status === 429) return 'rate_limited';
  // 504: the host could not get the turn into the agent's session in time.
  return result.status !== undefined && result.status !== 504 ? 'rejected' : 'timeout';
}

/**
 * The call's sound cues, played by the worker on its own track (CALL_CUE_TRACK): `listening` once the
 * call is ready (and when a review recording opens), `wake` on the wake phrase, `sent` as a turn goes
 * out, `discard` on a spoken discard, `turn` once the agent is done and nothing else is queued, `nope`
 * for a command with nothing to act on, `draft` when a review draft is ready to read, `sleep` when a
 * turn the wake phrase opened heard nothing for too long and waits for the phrase again. Nothing
 * plays while the agent works or speaks.
 */
export type CueKind = 'listening' | 'wake' | 'sent' | 'discard' | 'turn' | 'nope' | 'draft' | 'sleep';

/** A cue note's amplitude (of full scale): a sine about 6 dB under the agent's speech on the wire. */
const CUE_LEVEL = 0.15;
/**
 * Each cue's notes as [Hz, start s, length s], and their level (of full scale, CUE_LEVEL unless set).
 * Every note holds its level, so a cue is 150-250 ms of tone that a phone speaker carries, about 6 dB
 * under speech.
 */
// prettier-ignore
const CUES: Record<CueKind, { notes: ReadonlyArray<readonly [hz: number, at: number, len: number]>; level?: number }> = {
  // A rising fifth: the line is open.
  listening: { notes: [[784, 0, 0.11], [1175, 0.11, 0.13]] },
  // Higher and quicker than listening: heard, go on.
  wake: { notes: [[1175, 0, 0.08], [1568, 0.08, 0.11]] },
  // One high note: the turn is on its way.
  sent: { notes: [[1760, 0, 0.15]] },
  // A falling fifth, lower than the rest: dropped.
  discard: { notes: [[784, 0, 0.09], [523, 0.09, 0.14]] },
  // A falling third, like a doorbell: over to the caller.
  turn: { notes: [[1319, 0, 0.1], [1047, 0.1, 0.14]] },
  // One low note: nothing to do.
  nope: { notes: [[370, 0, 0.18]] },
  // Two soft low notes, quieter than the rest: words to read, nothing sent.
  draft: { notes: [[523, 0, 0.1], [659, 0.1, 0.12]], level: CUE_LEVEL * 0.7 },
  // A soft falling fourth, quietest of all: nothing more was said, back to waiting.
  sleep: { notes: [[659, 0, 0.1], [494, 0.1, 0.14]], level: CUE_LEVEL * 0.6 },
};
/** The cue track's audio: 48 kHz mono in 20 ms frames. */
const CUE_SAMPLE_RATE = 48_000;
const CUE_FRAME_MS = 20;
const CUE_FRAME = (CUE_SAMPLE_RATE * CUE_FRAME_MS) / 1000;
/** The source's queue: a cue's latency, and how long an event-loop stall it rides out. */
const CUE_QUEUE_MS = 80;
const cueAudio = new Map<CueKind, AudioFrame[]>();

/**
 * A cue as 48 kHz mono frames: each note rises in 6 ms, holds its level and falls in 30 ms (no
 * clicks, and no decay that leaves only a click audible). Notes under 600 Hz get their octave too,
 * which a phone speaker plays where it cannot play the note.
 */
export function cueFrames(kind: CueKind): AudioFrame[] {
  const cached = cueAudio.get(kind);
  if (cached) return cached;
  const { notes, level = CUE_LEVEL } = CUES[kind];
  const end = Math.max(...notes.map(([, at, len]) => at + len));
  const frames = Math.ceil((end * CUE_SAMPLE_RATE) / CUE_FRAME);
  const pcm = new Float32Array(frames * CUE_FRAME);
  const attack = 0.006 * CUE_SAMPLE_RATE;
  const release = 0.03 * CUE_SAMPLE_RATE;
  for (const [hz, at, len] of notes) {
    const from = Math.round(at * CUE_SAMPLE_RATE);
    const count = Math.round(len * CUE_SAMPLE_RATE);
    const octave = hz < 600 ? 0.35 : 0;
    for (let i = 0; i < count; i++) {
      const rise = Math.min(1, i / attack);
      const fall = Math.min(1, (count - i) / release);
      // Raised-cosine edges.
      const gain = level * (0.5 - 0.5 * Math.cos(Math.PI * Math.min(rise, fall)));
      const t = i / CUE_SAMPLE_RATE;
      const wave = Math.sin(2 * Math.PI * hz * t) + octave * Math.sin(4 * Math.PI * hz * t);
      pcm[from + i] += (gain * wave) / (1 + octave);
    }
  }
  const out: AudioFrame[] = [];
  for (let f = 0; f < frames; f++) {
    const block = new Int16Array(CUE_FRAME);
    for (let i = 0; i < CUE_FRAME; i++) {
      block[i] = Math.round(Math.max(-1, Math.min(1, pcm[f * CUE_FRAME + i])) * 32767);
    }
    out.push(new AudioFrame(block, CUE_SAMPLE_RATE, 1, CUE_FRAME));
  }
  cueAudio.set(kind, out);
  return out;
}

/** A few frames of faint noise (about -84 dBFS): never digital silence, which an encoder may stop sending. */
const NOISE_FLOOR: AudioFrame[] = Array.from({ length: 8 }, () => {
  const block = new Int16Array(CUE_FRAME);
  for (let i = 0; i < CUE_FRAME; i++) block[i] = Math.round((Math.random() - 0.5) * 4);
  return new AudioFrame(block, CUE_SAMPLE_RATE, 1, CUE_FRAME);
});

/** Where the cue track's frames go: the room's audio source, or a test's. */
export interface CueSink {
  captureFrame(frame: AudioFrame): Promise<void>;
}

/**
 * The cue track's feed: one frame at a time into a short source queue, a cue's frames when one is
 * queued and the noise floor otherwise, so a cue starts at most a queue's length (CUE_QUEUE_MS)
 * after it is asked for. agents-js's BackgroundAudioPlayer buffered 400 ms and decayed into
 * digital silence.
 */
export class CueFeed {
  private readonly cues: Array<{ frames: AudioFrame[]; done: () => void; started?: () => void }> = [];
  private stopped = false;
  private noise = 0;
  /** A looped sound under no cue (the typing while the agent works); the noise floor without one. */
  private bed?: AudioFrame[];
  private bedAt = 0;
  readonly running: Promise<void>;

  constructor(
    private readonly sink: CueSink,
    onError: (err: unknown) => void = () => undefined,
  ) {
    // A source that fails ends the feed; the cues asked for resolve, so nothing waits on them.
    this.running = this.run().catch((err: unknown) => {
      this.stop();
      onError(err);
    });
  }

  /** Resolves once the sink took the cue's last frame; `started` once it took the first. */
  play(frames: AudioFrame[], started?: () => void): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return new Promise((done) => this.cues.push({ frames: [...frames], done, started }));
  }

  stop(): void {
    this.stopped = true;
    for (const cue of this.cues.splice(0)) cue.done();
  }

  /** Loop `frames` while no cue plays (from its start each time it is set), or stop the loop. */
  setBed(frames: AudioFrame[] | undefined): void {
    if (frames === this.bed) return;
    this.bed = frames?.length ? frames : undefined;
    this.bedAt = 0;
  }

  private async run(): Promise<void> {
    // The source paces the feed by holding a capture while its queue is full; this clock keeps the
    // feed to real time as well, so a source that does not hold can never make it spin.
    let clock = performance.now();
    while (!this.stopped) {
      const cue = this.cues[0];
      const bed = this.bed;
      const frame =
        cue?.frames.shift() ?? (bed ? bed[this.bedAt++ % bed.length] : NOISE_FLOOR[this.noise++ % NOISE_FLOOR.length]);
      await this.sink.captureFrame(frame);
      cue?.started?.();
      if (cue) cue.started = undefined;
      if (cue && cue.frames.length === 0) {
        this.cues.shift();
        cue.done();
      }
      const now = performance.now();
      // Behind after a stall: no burst to catch up, the source queue rides it out.
      clock = Math.max(clock, now - CUE_QUEUE_MS) + CUE_FRAME_MS;
      if (clock - now > CUE_QUEUE_MS) await pause(clock - now - CUE_QUEUE_MS);
    }
  }
}

/** The typing sound's level under its file's own: quiet, under the agent's speech and the cues. */
const TYPING_GAIN = 0.15;
let typingSound: Promise<AudioFrame[]> | undefined;

/**
 * LiveKit's `keyboard-typing2.ogg` (shipped with @livekit/agents) as cue-track frames: 48 kHz mono,
 * 20 ms, at TYPING_GAIN. Decoded once per process with ffmpeg; a decode that fails is tried again on
 * the next call.
 */
export function loadTypingSound(file = getBuiltinAudioPath(BuiltinAudioClip.KEYBOARD_TYPING2)): Promise<AudioFrame[]> {
  typingSound ??= (async () => {
    const pcm: number[] = [];
    const reader = audioFramesFromFile(file, { sampleRate: CUE_SAMPLE_RATE, numChannels: 1 }).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const v of value.data) pcm.push(Math.round(v * TYPING_GAIN));
    }
    const frames: AudioFrame[] = [];
    for (let at = 0; at + CUE_FRAME <= pcm.length; at += CUE_FRAME) {
      frames.push(new AudioFrame(Int16Array.from(pcm.slice(at, at + CUE_FRAME)), CUE_SAMPLE_RATE, 1, CUE_FRAME));
    }
    return frames;
  })().catch((err: unknown) => {
    typingSound = undefined;
    throw err;
  });
  return typingSound;
}

async function publishAudioTrack(
  local: LocalParticipant,
  name: string,
  sampleRate: number,
  options: TrackPublishOptions,
  queueMs?: number,
) {
  const source = new AudioSource(sampleRate, 1, queueMs);
  let track: LocalAudioTrack | undefined;
  const closeAudio = async () => {
    await track?.close(false).catch(() => undefined);
    await source.close().catch(() => undefined);
  };
  try {
    track = LocalAudioTrack.createAudioTrack(name, source);
    const publication = await local.publishTrack(track, options);
    return {
      source,
      publication,
      async close() {
        if (publication.sid) await local.unpublishTrack(publication.sid).catch(() => undefined);
        await closeAudio();
      },
    };
  } catch (err) {
    await closeAudio();
    throw err;
  }
}

/** `hey` or `hi`, as the transcription writes it in either script (`гей`, `хей`, `эй`, `хай`). */
const WAKE_WORDS = new Set(['hey', 'hei', 'hej', 'ey', 'ei', 'hi', 'hai', 'hay']);
/** Leads a transcription glues to the name (`Heyben`); not `hi`, or `hidden` would be `hi Den`. */
const GLUED_WAKE_WORDS = ['hey', 'hei', 'hai'];

/**
 * Whether a said word is the name's word: the same, or the same skeleton, and in Cyrillic also
 * without a Ukrainian vocative ending (`Бене`, `Семе` for Ben, Sam).
 */
function sameNameWord(said: { word: string; cyrillic: boolean }, name: { word: string; skeleton?: string }): boolean {
  const { word } = said;
  if (word === name.word) return true;
  if (!name.skeleton) return false;
  if (nameSkeleton(word) === name.skeleton) return true;
  return said.cyrillic && word.length >= 4 && /[eu]$/.test(word) && nameSkeleton(word.slice(0, -1)) === name.skeleton;
}

/** A name's spoken words, each with its skeleton; a word shorter than 3 letters has none ("Al" is not "all"). */
export type WakeName = Array<{ word: string; skeleton?: string }>;

/** The names `hey <agent>` takes, as their spoken words. */
export function wakeNameWords(names: readonly string[]): WakeName[] {
  return names
    .map((name) =>
      spokenWords(name).map(({ word }) => ({ word, ...(word.length >= 3 ? { skeleton: nameSkeleton(word) } : {}) })),
    )
    .filter((words) => words.length > 0);
}

/** Where the first `hey <agent>` in a final transcript starts (its `hey`) and ends, or null; `Heyben` counts too. */
export function matchWake(text: string, names: readonly WakeName[]): { start: number; end: number } | null {
  const words = spokenWords(text);
  for (let i = 0; i < words.length; i++) {
    const { word } = words[i];
    const after = words.slice(i + 1);
    // The words that may be the name: those after a `hey`, or the rest of a word glued to one.
    const starts: Array<typeof words> = WAKE_WORDS.has(word) ? [after] : [];
    for (const lead of GLUED_WAKE_WORDS) {
      if (word.length > lead.length + 1 && word.startsWith(lead)) {
        starts.push([{ ...words[i], word: word.slice(lead.length) }, ...after]);
      }
    }
    for (const said of starts) {
      for (const name of names) {
        if (said.length < name.length) continue;
        if (name.every((part, j) => sameNameWord(said[j], part))) {
          return { start: words[i].start, end: said[name.length - 1].end };
        }
      }
    }
  }
  return null;
}

/** A command a transcript ends with, and what was said before it; `ownSentence` for `copy` and `copy that`. */
export type CommandMatch = { command: CallCommand; rest: string; ownSentence?: true };
/**
 * CALL_COMMAND_WORDS as the words that end an utterance (Cyrillic read as Latin: `зулу` is `zulu`,
 * `прийом` is `pryyom`). `copy` and `copy that` are everyday words too, so any text takes them only
 * as their own sentence (`ownSentence`): the whole utterance, or after punctuation. A capital letter
 * alone is no boundary.
 */
const COMMANDS = commandPhrases(CALL_COMMAND_WORDS);

/**
 * The command phrase a transcript ends with and what was said before it; `missed` when it is an
 * `ownSentence` command inside a sentence (`send me a copy`).
 */
function commandEnd(text: string): (CommandMatch & { phrase: string; at: number; missed?: true }) | null {
  const end = phraseEnd(text, COMMANDS);
  if (!end) return null;
  const { command, ownSentence } = end.phrase;
  return {
    command,
    rest: sentence(text.slice(0, end.at)),
    phrase: end.words.join('-'),
    at: end.at,
    ...(ownSentence ? { ownSentence } : {}),
    ...(end.missed ? { missed: end.missed } : {}),
  };
}

/**
 * The command a transcript ends with, and what was said before it, or null. Only the end counts:
 * `zulu, call Anna` is words, while a sentence that really ends in `zulu` sends, even as a question.
 */
export function matchCommand(text: string): CommandMatch | null {
  return endMatch(commandEnd(text));
}

/** The command a commandEnd result acts as, or null when it is words. */
function endMatch(end: ReturnType<typeof commandEnd>): CommandMatch | null {
  if (!end || end.missed) return null;
  const { command, rest, ownSentence } = end;
  return ownSentence ? { command, rest, ownSentence } : { command, rest };
}

/** A caption's command mark (CALL_CAPTION_COMMAND_ATTRIBUTE): the command, and the caption's words before it. */
export interface CaptionMark {
  command: CallCommand;
  words: string;
}

/** The mark for a caption the worker takes `command` from: its words are the text before the command, or all of it when the text left it out. */
export function captionMark(text: string, command: CallCommand): CaptionMark {
  const end = commandEnd(text);
  if (end?.command !== command) return { command, words: text.trim() };
  return {
    command,
    words: trimSeparators(text.slice(0, end.at)).trimStart(),
  };
}

/** Words before a command, as a sentence: the comma before it gone, a period where none ends them. */
function sentence(text: string): string {
  const rest = trimSeparators(text).trim();
  return /[\p{L}\p{N}]$/u.test(rest) ? `${rest}.` : rest;
}

/** The name in a wake phrase (`Hey LiveKit`: `LiveKit`), or none when it does not start with a wake word. */
function phraseName(phrase: string): string | undefined {
  const [lead, ...rest] = phrase.trim().split(/\s+/);
  return rest.length && WAKE_WORDS.has(spokenWord(lead)) ? rest.join(' ') : undefined;
}

/** The name a meeting wakes on when VOICE_MODE_WAKE_PHRASE names none. */
const MEETING_WAKE_NAME = 'Dan';

/**
 * What a meeting wakes on: VOICE_MODE_WAKE_PHRASE's name (`Hey Dan`: `Dan`, a bare `Jarvis`: `Jarvis`) and
 * the phrase as the transcription's vocabulary takes it; `Hey Dan` only when it is not set. Never the agent's own names.
 */
export function meetingWake(env: Record<string, string | undefined>): { name: string; phrase: string } {
  const phrase = configuredWakePhrase(env);
  if (!phrase) return { name: MEETING_WAKE_NAME, phrase: `Hey ${MEETING_WAKE_NAME}` };
  return { name: phraseName(phrase) ?? phrase, phrase };
}

/** Every `hey <agent>` in a transcript, in order. */
export function matchWakes(text: string, names: readonly WakeName[]): Array<{ start: number; end: number }> {
  const found: Array<{ start: number; end: number }> = [];
  for (let from = 0; ;) {
    const match = matchWake(text.slice(from), names);
    if (!match) return found;
    found.push({ start: from + match.start, end: from + match.end });
    from += match.end;
  }
}

/**
 * How long the awake state, and a turn the wake phrase opened, wait for speech before going back to
 * waiting for the wake phrase; 0 never.
 */
export interface AwakeLimits {
  /** After the wake phrase, with nothing said since. */
  startMs: number;
  /** After the caller's last speech, with words held or SPEECH_FLOOR_MS of VAD speech heard. */
  idleMs: number;
}
const DEFAULT_AWAKE_LIMITS: AwakeLimits = { startMs: 8_000, idleMs: 20_000 };

/**
 * VOICE_MODE_WAKE_START_SECONDS (8) and VOICE_MODE_WAKE_IDLE_SECONDS (20): how long a turn the wake phrase
 * opened waits for speech, first and then after the last words, before it goes back to waiting; 0 never.
 */
export function awakeLimits(env: Record<string, string | undefined>): AwakeLimits {
  const seconds = (raw: string | undefined, fallback: number) => {
    const n = Number(raw?.trim() || NaN);
    return Number.isFinite(n) && n >= 0 ? Math.round(n * 1000) : fallback;
  };
  return {
    startMs: seconds(env.VOICE_MODE_WAKE_START_SECONDS, DEFAULT_AWAKE_LIMITS.startMs),
    idleMs: seconds(env.VOICE_MODE_WAKE_IDLE_SECONDS, DEFAULT_AWAKE_LIMITS.idleMs),
  };
}

/** What CallTurns needs of the transcription; faked in tests. */
export type Transcription = Pick<GeminiLiveTranscriber, 'prepare' | 'begin' | 'push' | 'end' | 'close'>;

const wordCount = (text: string): number => (text.match(/[\p{L}\p{N}]+/gu) ?? []).length;
/** A word's sound, roughly: Latin letters, vowel runs as one mark, doubled letters as one (`проєктом` = `proektom`). */
const wordSound = (word: string): string =>
  spokenWord(word)
    .replace(/[aeiouy]+/g, '*')
    .replace(/([^*])\1+/g, '$1');

/**
 * Whether `final` ends where `rest` (the interim text before a command) does: its last two words
 * are among the last four of `rest`, by sound. The final can leave a trailing command out (seen
 * with `прийом`, and with a command said in another voice or language); then the interim text's
 * command stands.
 */
export function endsLike(final: string, rest: string): boolean {
  const said = (final.match(/[\p{L}\p{N}]+/gu) ?? []).slice(-2).map(wordSound);
  const before = new Set((rest.match(/[\p{L}\p{N}]+/gu) ?? []).slice(-4).map(wordSound));
  return said.length === 2 && said.every((w) => before.has(w));
}

/** Words a command may add: its own (three at most) and a filler. */
const COMMAND_WORDS = 4;

/**
 * Whether `text` is the words an earlier interim had before its command, with the command left out:
 * it ends like them (endsLike) and has no more words than they and a command would. New words after
 * the command (`copy that to Anna`), or a repeat of the same words, are not.
 */
export function droppedCommand(text: string, rest: string): boolean {
  return endsLike(text, rest) && wordCount(text) <= wordCount(rest) + COMMAND_WORDS - 1;
}

const joinText = (...parts: string[]): string =>
  parts
    .map((p) => p.trim())
    .filter(Boolean)
    .join(' ');

/** Text without the punctuation and spaces a cut left at its edges. */
const trimCut = (text: string): string => text.replace(/^[\s,.;:!?–—-]+|[\s,;:–—-]+$/gu, '');

/** A discard phrase acts once this many interims in a row ended with it, and the caller is quiet. */
const STABLE_DISCARD_INTERIMS = 2;
/**
 * Or once the interim text ending with it stayed unchanged this long: the transcription sends an
 * interim only when its text changes, so a short last word before silence often comes in just one.
 */
export const DISCARD_SETTLE_MS = 700;
/**
 * The silence a spoken command waits for: the VAD's own closing silence (Silero's minSilenceDuration),
 * counted over windows it analyzed, from its last one with speech in it.
 */
export const COMMAND_QUIET_MS = 550;

/**
 * Caller speech under this, as the VAD heard it after a wake or since a turn opened, is the wake phrase's
 * own tail or a noise: it does not open the turn at the wake point, and a lone command with no more
 * speech than this is the transcription's echo of its vocabulary, never the caller's.
 */
export const SPEECH_FLOOR_MS = 300;

/** Why a turn's activity ended. */
export type TurnEnd =
  'pause' | 'send' | 'discard' | 'agent' | 'asleep' | 'unaddressed' | 'switch' | 'review' | 'dropped';

interface OpenTurn {
  kind: 'auto' | 'review';
  /** Its caption line on the page. */
  segment: number;
  /** For the agent: hands-free, past the wake phrase, or a review recording. */
  addressed: boolean;
  /** Waits for `hey <agent>` in its own transcript; the turn is the words after it. */
  textWake: boolean;
  /** Text of an earlier activity of this turn (a discard phrase that turned out to be words). */
  carry: string;
  /** The activity's whole text so far. */
  heard: string;
  /**
   * The command the latest interim ended with: where the call's audio was when it came (`at`), and when
   * (`seenAt`); for a discard, in how many interims in a row, and whether their text settled (DISCARD_SETTLE_MS).
   */
  candidate?: { command: CallCommand; at: number; seenAt: number; count: number; settled?: boolean };
  /**
   * The last command any interim of this activity ended with, and the words before it: a later
   * interim, and the final, can leave it out again.
   */
  seen?: CommandMatch;
  /** The send countdown is held back: a command is pending. */
  quiet?: boolean;
  speechMs: number;
  /** Stream position of its last speech end, for the recording's trim. */
  lastSpeechEnd: number;
  /** Where its audio starts in the stream. */
  from: number;
  /** Where its activity ended, once it did. */
  endedAt?: number;
  /** Ended by a discard phrase, the final not in yet: speech now continues it. */
  discarding?: boolean;
  /**
   * Set while it finalizes: the caller spoke again after its discard phrase, so the next activity carries its
   * text (`handOff`, which that activity awaits as `before`), or a switch to review took it (its draft).
   */
  handOff?: (said: string) => void;
  before?: Promise<string>;
  switched?: (recording: Recording) => void;
  /** Opened by a wake: when its start clock began, which an echo hands back to the wake. */
  wokeAt?: number;
  /** Echoes ignored since the turn before it opened, for its `voice-mode.turn` event. */
  echoes: number;
}

/** A turn's place in the order turns go to the host in, taken as it closes (TurnTaking.reserve). */
export interface TurnSlot {
  /** Its text, to the host once every turn that closed before it went; `cued`: its sent cue already played. */
  send(text: string, take: TurnTake, cued: boolean): void;
  /** Speech that came to no text: the transcription failed (`stt`) or heard no words (`empty`). */
  lost(reason: 'stt' | 'empty', fields: Record<string, unknown>, take: TurnTake): void;
  /** Speech too short to be a turn, with nothing transcribed (a cough, a noise). */
  noise(take: TurnTake): void;
  /** Nothing of it goes to the host; the turns after it need not wait. A no-op once it was filled. */
  skip(): void;
}

export interface CallTurnsDeps {
  transcriber: Transcription;
  /** An auto turn for the agent closed: its place in the order turns go out in; `sending`: it is committed, and goes. */
  reserve(sending?: boolean): TurnSlot;
  /** Words that will never be sent, for the page's captions; a lone command names itself and its caption's segment. */
  drop(reason: CallDroppedSpeech['dropped'], text: string, lone?: { command: CallCommand; segment: number }): void;
  /** A cue; `started` once its first frame went out. */
  cue(kind: CueKind, started?: () => void): void;
  /** The caller's caption for one turn; `mark` when its text ends in a command the worker takes. */
  caption(segment: number, text: string, final: boolean, mark?: CaptionMark): void;
  /** The page's send countdown: the speech ended at `at` (wall clock), or it is cleared. */
  countdown: { stopped(at: number): void; clear(): void };
  /** The wake state changed. */
  changed(): void;
  /** An auto turn for the agent is open (true) or over: replies wait for it. */
  hold(open: boolean): void;
  /** The caller's speech came to no turn: a reply need not wait for one. */
  noTurn(): void;
  /** The caller spoke while the agent's line played. */
  unheard(): void;
  /** A turn that came to nothing for the agent: discarded, unaddressed, or a command alone. */
  ended?(facts: TurnFacts, outcome: TurnOutcome, reason: string): void;
  log: Pick<Console, 'info' | 'warn'>;
}

export interface CallTurnsOptions {
  silenceMs: number;
  /** The names `hey <agent>` takes: the agent's and its wake names. */
  names: readonly string[];
  limits?: AwakeLimits;
  /** Record turns (TurnTake.audio). */
  record?: boolean;
  now?: () => number;
  /** VOICE_MODE_TRANSCRIPT_DEBUG: log what the turns make of the transcription (`voice-mode.transcript-debug`). */
  debug?: boolean;
}

/** A finished review recording. */
export interface Recording {
  text: string;
  /** The transcription failed and nothing was heard. */
  failed: boolean;
  take: TurnTake;
}

/** How a turn's activity ended, as its TurnFacts count it. */
interface Closed {
  endedAt: number;
  endWall: number;
  activityEndMs: number;
  mode: TurnFacts['mode'];
  take: TurnTake;
  /** The wake switch and the names, as they were when it closed: later settings are the next turn's. */
  wake: boolean;
  names: WakeName[];
  /** The caller's speech in it, as the VAD heard it (CallTurns.heardMs). */
  heardMs: number;
}

/**
 * The call's turns: one state machine over the caller's audio, the VAD, the wake word and the
 * transcription, for every mode. A turn is one transcription activity, so its text is transcribed
 * as one piece however long its pauses (under the closing silence) run.
 *
 * Auto mode, hands-free: the caller's speech opens a turn (with a pre-roll from just before it) and
 * the closing silence (`silenceMs` from the end of their speech, with the page's countdown) sends
 * it; speech before then keeps the same turn going. With the wake switch on nothing is transcribed
 * until the wake word spotter hears the phrase. The wake cue plays then, and the turn opens at the
 * caller's next speech, with the same pre-roll (never reaching back into the phrase); speech that goes
 * on straight after the phrase opens it at once at the detection point. Until then nothing goes to the
 * transcription, which, fed silence, can make up a lone vocabulary word. Only a spoken send sends it
 * (or the pause too, with `pauseSends`); it goes back to waiting with no speech for a while
 * (AwakeLimits). A lone command in a turn the caller did not speak in (SPEECH_FLOOR_MS) is such an
 * echo and is ignored. Without a spotter the transcript's `hey <agent>` opens it instead.
 *
 * A send word (`zulu`, `copy`, `прийом`) the latest interim ends with, once the caller is quiet
 * (COMMAND_QUIET_MS over the VAD's windows, analyzed past that interim), commits the turn: the sent cue
 * plays then, the next turn can open at once, and nothing after takes it back. Its final only improves
 * the words; it goes to the host in the order turns closed. A discard phrase is slower on purpose: it
 * acts once STABLE_DISCARD_INTERIMS interims in a row ended with it, or one whose text stayed unchanged
 * for DISCARD_SETTLE_MS, and the final decides: a discard it does not end with was words, and the turn
 * goes on in a new activity carrying them. A pause or sleep that ends a turn applies a command its text
 * ends with the same way, or one any interim of the activity ended with that the final left out
 * (`droppedCommand`). The wake phrase said again inside a woken turn is never part of its words: a
 * discard before it drops only the words before it.
 *
 * Review mode (manual): `record` opens a turn, `stopRecording` closes it into a draft, and the auto
 * rules stand aside. Speech while the agent's line plays is noted (`unheard`), never transcribed; speech
 * while a line is still synthesized is a turn like any other, and the line waits for it.
 */
export class CallTurns {
  /** On until the page's settings say otherwise: a first call never sends before its wake phrase. */
  private wake = true;
  private pauseSends = false;
  /** The acoustic wake word's phrase: when set, it opens the turn and the transcript's `hey <agent>` does not. */
  private wakeWord?: string;
  /** The phrase of a wake word whose model still loads: the page names it from the start. */
  private loadingPhrase?: string;
  private reviewing = false;
  private turn?: OpenTurn;
  /**
   * The wake phrase was heard and no turn is open yet: the caller's next speech opens one, never with
   * audio from before `from` (the detection point). `since`: when the start limit's clock began;
   * `speech`: where the VAD segment the phrase was heard in started, if it was heard in one.
   */
  private awake?: { from: number; since: number; speech?: number };
  /** Echoes ignored since the last turn opened. */
  private echoes = 0;
  /** Auto turns for the agent whose activity ended and whose text is not acted on yet: a switch to review takes them. */
  private readonly closing = new Set<OpenTurn>();
  /** Committed sends waiting for their text. */
  private readonly committed = new Set<Promise<void>>();
  /** Settles once the call's end stopped waiting for finals: a committed send then goes with the words at the act. */
  private abandon!: () => void;
  private readonly abandoned = new Promise<Heard>((resolve) => (this.abandon = () => resolve(silentHeard)));
  /** What `hold` last said, and the wake state last published. */
  private holding = false;
  private published?: string;
  private speaking = false;
  private speechFrom = 0;
  private agentSpeaking = false;
  /** Detections from windows that ended before this position are stale: the wait they belonged to is over. */
  private waitingSince = 0;
  /** Audio before this position belongs to a turn that already closed: no pre-roll takes it again. */
  private ownedTo = 0;
  /** The VAD analyzed the audio up to here, quiet since `quietFrom` (and never before `heardFrom`, where an agent line ended). */
  private vadAt = 0;
  private quietFrom = 0;
  private heardFrom = 0;
  /** When the quiet reached COMMAND_QUIET_MS; unset while it has not. */
  private quietAt?: number;
  private readonly ring = new AudioRing();
  private readonly capture?: TurnCapture;
  private segments = 0;
  private wakes = 0;
  private slept = 0;
  /** The last wake was the acoustic one: the turn started after the phrase, so no caption of it has the phrase. */
  private cut = false;
  private pauseTimer?: ReturnType<typeof setTimeout>;
  private awakeTimer?: ReturnType<typeof setTimeout>;
  private settleTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  /** The names `hey <agent>` takes, and the acoustic phrase's own name while one is in use. */
  private names: WakeName[];
  private readonly limits: AwakeLimits;
  private readonly now: () => number;

  constructor(
    private readonly deps: CallTurnsDeps,
    private readonly options: CallTurnsOptions,
  ) {
    this.names = wakeNameWords(options.names);
    this.limits = options.limits ?? DEFAULT_AWAKE_LIMITS;
    this.now = options.now ?? (() => Date.now());
    if (options.record) this.capture = new TurnCapture(this.now);
  }

  get state(): CallWakeState {
    const phrase = this.wakeWord ?? this.loadingPhrase;
    return {
      on: this.wake,
      pauseSends: this.pauseSends,
      waiting: this.waiting,
      ...(phrase ? { phrase } : {}),
      ...(this.wakes ? { heard: this.wakes } : {}),
      ...(this.slept ? { slept: this.slept } : {}),
      ...(this.cut ? { cut: true } : {}),
    };
  }

  /** Nothing is kept until the wake phrase. */
  get waiting(): boolean {
    return this.wake && !this.turnOpen && !this.awake;
  }

  /** Waiting for an acoustic wake word: the audio is worth scoring. */
  get spotting(): boolean {
    return this.waiting && !!this.wakeWord && !this.reviewing && !this.turn && !this.agentSpeaking;
  }

  /** The closing silence sends an open turn (the page's countdown). */
  get pausesSend(): boolean {
    return !this.reviewing && (!this.wake || this.pauseSends);
  }

  /** The caller's audio taken so far: 16 kHz samples since the call's first frame. */
  get position(): number {
    return this.ring.position;
  }

  /** An auto turn for the agent is open or still finalizing undecided: a switch to review makes it a draft. A committed send is neither. */
  get turnOpen(): boolean {
    return (this.turn?.kind === 'auto' && this.turn.addressed) || this.closing.size > 0;
  }

  /** The call ended and its finals had their grace: committed sends still without one go with their words at the act. */
  abandonFinals(): void {
    this.abandon();
  }

  /** Settles once every committed send has its text; undefined when none waits for it. */
  get committing(): Promise<void> | undefined {
    return this.committed.size ? Promise.all(this.committed).then(() => undefined) : undefined;
  }

  /** A wake word model loads for this phrase (`useWakeWord` once it is in use, or with none if it fails). */
  loadWakeWord(phrase: string): void {
    this.loadingPhrase = phrase;
    this.publish();
  }

  /** The acoustic wake word is in use (its phrase), or not, and `hey <agent>` in the transcript opens the turn. */
  useWakeWord(phrase: string | undefined): void {
    this.loadingPhrase = undefined;
    this.wakeWord = phrase;
    const name = phrase ? phraseName(phrase) : undefined;
    this.names = wakeNameWords([...this.options.names, ...(name ? [name] : [])]);
    this.waitingSince = this.ring.position;
    this.publish();
  }

  configure(wake: boolean, pauseSends: boolean): void {
    if (wake === this.wake && pauseSends === this.pauseSends) return;
    const turn = this.turn;
    if (wake !== this.wake && turn?.kind === 'auto') {
      // Switched on, the open words were never addressed; switched off, words before a wake phrase never were.
      if (wake || !turn.addressed) void this.finish('unaddressed');
    }
    // A wake with no turn yet belongs to the switch it was heard under.
    if (wake !== this.wake && this.awake) {
      this.awake = undefined;
      this.echoes = 0;
    }
    this.wake = wake;
    this.pauseSends = pauseSends;
    this.cut = false;
    this.waitingSince = this.ring.position;
    if (this.turn && !this.speaking) this.armPause();
    this.arm();
    this.syncHold();
  }

  /** The caller's audio, every frame: kept for pre-rolls, and the open turn's while no agent line plays. */
  audio(pcm: Int16Array): Int16Array {
    // Speech under the agent's line is not transcribed: the ring and the turn hear silence instead.
    const heard = this.agentSpeaking ? new Int16Array(pcm.length) : pcm;
    this.ring.push(heard);
    if (!this.turn) return heard;
    this.deps.transcriber.push(heard);
    this.capture?.push(heard);
    return heard;
  }

  /** The VAD: speech started or ended at stream position `at`. */
  onSpeech(speaking: boolean, at: number): void {
    if (this.closed || speaking === this.speaking) return;
    this.debug('speech', { speaking, at: Math.round(msOf(at)), agentSpeaking: this.agentSpeaking });
    this.speaking = speaking;
    if (speaking) {
      this.speechFrom = at;
      clearTimeout(this.pauseTimer);
      this.deps.countdown.clear();
      this.disarm();
      if (this.agentSpeaking) return this.deps.unheard();
      this.unsettle();
      if (this.turn?.candidate) this.turn.candidate = undefined;
      if (this.turn || this.reviewing) return;
      const discarding = [...this.closing].filter((t) => t.discarding).at(-1);
      if (discarding) {
        // The caller went on after a discard phrase: it may be words, and this speech continues the turn.
        // The new activity waits for the earlier one's text before it acts, so the words stay in order.
        this.closing.delete(discarding);
        const before = new Promise<string>((resolve) => (discarding.handOff = resolve));
        this.open('auto', at - samplesOf(PRE_ROLL_MS), true);
        const successor = this.turn as OpenTurn | undefined;
        if (successor) successor.before = before;
        return;
      }
      // Woken: the caller's first speech since the phrase opens the turn, its pre-roll never reaching into the phrase.
      if (this.awake) return this.openAwake(Math.max(at - samplesOf(PRE_ROLL_MS), this.awake.from));
      if (!this.wake || !this.wakeWord) this.open('auto', at - samplesOf(PRE_ROLL_MS), !this.wake);
      return;
    }
    const turn = this.turn;
    if (!turn) {
      // The wake phrase's own speech ended with nothing after it: the start limit runs from here on.
      if (this.awake) this.arm();
      return;
    }
    if (this.agentSpeaking) return;
    turn.speechMs += msOf(Math.max(0, at - Math.max(this.speechFrom, turn.from)));
    turn.lastSpeechEnd = at;
    if (turn.kind !== 'auto') return;
    if (this.command()) return;
    this.armPause();
    this.arm();
  }

  /**
   * The VAD analyzed the caller's audio through stream position `at`, its last window with speech in it
   * ending at `quietFrom` (or its microphone track starting there): a spoken command waits for this.
   */
  onVad(at: number, quietFrom: number): void {
    if (this.closed) return;
    this.vadAt = at;
    this.quietFrom = quietFrom;
    this.follow();
    if (!this.quiet()) {
      this.quietAt = undefined;
      return;
    }
    this.quietAt ??= this.now();
    if (this.turn?.candidate && !this.speaking && !this.agentSpeaking) this.command();
  }

  /**
   * The acoustic wake word: the window scored up to stream position `at` had the phrase. The model is
   * end-aligned and spots the phrase as it ends, so the turn's audio, and its text, start after it: the
   * wake cue plays now, and the turn opens at the caller's next speech, or right here when the speech
   * goes on straight after the phrase (follow).
   */
  onWake(at: number): void {
    if (this.closed || !this.spotting) return;
    if (at <= this.waitingSince) {
      this.deps.log.info('voice-mode worker: a wake word from an earlier wait is ignored');
      return;
    }
    if (at < this.ring.position - samplesOf(RING_MS)) {
      this.deps.log.warn('voice-mode worker: the wake word window is older than the kept audio; no turn opens');
      return;
    }
    this.awake = { from: at, since: this.now(), ...(this.speaking ? { speech: this.speechFrom } : {}) };
    // The socket's setup overlaps the pause after the phrase; nothing reaches it before speech.
    void this.deps.transcriber.prepare();
    this.cut = true;
    this.woke();
    this.follow();
  }

  /** The open turn's whole text so far (the transcription's interim text). */
  onInterim(text: string): void {
    const turn = this.turn;
    if (!turn) return;
    const changed = text !== turn.heard;
    turn.heard = text;
    const found = turn.kind === 'auto' && !turn.addressed ? matchWake(text, this.names) : null;
    const match = turn.kind === 'auto' && (turn.addressed || found) ? matchCommand(this.spoken(turn, text)) : null;
    const shown = joinText(turn.carry, text);
    this.debug('interim', { text, changed, addressed: turn.addressed, wake: !!found, match });
    // A lone command the caller has not spoken yet may be an echo: it shows once it acts (commit).
    if (!(match && this.lone(turn, match)))
      this.deps.caption(turn.segment, shown, false, match ? captionMark(shown, match.command) : undefined);
    if (turn.kind !== 'auto') return;
    if (!turn.addressed) {
      if (!found) return;
      const before = trimCut(text.slice(0, found.start));
      if (before) this.deps.drop('unaddressed', before);
      turn.addressed = true;
      this.cut = false;
      this.woke();
      if (!this.speaking) this.armPause();
    }
    if (match) turn.seen = match;
    // The command acts only once the VAD heard this far: the interim describes the audio up to now.
    const at = this.ring.position;
    if (!match) turn.candidate = undefined;
    else if (turn.candidate?.command === match.command)
      Object.assign(turn.candidate, { at, count: turn.candidate.count + 1 });
    else turn.candidate = { command: match.command, at, seenAt: this.now(), count: 1 };
    if (changed || !match) this.unsettle();
    if (match?.command === 'discard' && !this.settleTimer) this.settle(turn);
    this.debug('candidate', { candidate: turn.candidate, settling: !!this.settleTimer, speaking: this.speaking });
    if (this.command()) return;
    // The idle clock restarts on new words only: an interim repeating the same text is no speech.
    if (changed) this.arm();
    this.syncCountdown(turn);
  }

  /** An agent line started playing (true) or is done: the caller is not transcribed meanwhile. */
  onAgentSpeaking(speaking: boolean): void {
    if (speaking === this.agentSpeaking) return;
    this.agentSpeaking = speaking;
    if (!speaking) {
      this.waitingSince = this.ring.position;
      // A command waits for quiet heard after the line: what the microphone took under it is not the caller's.
      this.heardFrom = this.ring.position;
      this.quietAt = undefined;
      // Woken with nothing said yet: the start limit starts over after the line, as an open turn's does.
      if (this.awake) this.awake.since = this.now();
      if (this.turn && !this.speaking) this.armPause();
      return this.arm();
    }
    this.deps.countdown.clear();
    clearTimeout(this.pauseTimer);
    this.disarm();
    this.unsettle();
    const turn = this.turn;
    if (turn) turn.candidate = undefined;
    // A reply that waited its longest takes the channel: an open turn goes out as it is, while the
    // closing silence would have sent it; one only a spoken send sends stays open, hearing silence.
    if (turn?.kind === 'auto' && (!turn.addressed || this.pausesSend))
      void this.finish(turn.addressed ? 'agent' : 'unaddressed');
    // Woken with nothing said, where the pause would send: the line takes the wake, as it takes such a turn.
    else if (!turn && this.awake && this.pausesSend) this.unwake();
  }

  /** Review mode on or off. Going on, an auto turn for the agent becomes its draft: its recording, or null. */
  async setReviewing(on: boolean): Promise<Recording | null> {
    if (on === this.reviewing) return null;
    this.reviewing = on;
    this.waitingSince = this.ring.position;
    if (!on) return null;
    this.deps.countdown.clear();
    clearTimeout(this.pauseTimer);
    this.disarm();
    this.awake = undefined;
    this.echoes = 0;
    // The words not acted on yet, in order: the turns still finalizing undecided, then the open one.
    // A committed send is not among them: it goes out.
    const parts: Array<Promise<Recording | null>> = [];
    for (const closing of this.closing) parts.push(new Promise((resolve) => (closing.switched = resolve)));
    this.closing.clear();
    const turn = this.turn;
    if (turn?.kind === 'auto' && !turn.addressed) void this.finish('unaddressed');
    else if (turn?.kind === 'auto') parts.push(this.finish('switch'));
    this.syncHold();
    if (!parts.length) return null;
    const recordings = (await Promise.all(parts)).filter((r): r is Recording => !!r);
    if (!recordings.length) return null;
    return {
      text: joinText(...recordings.map((r) => r.text)),
      failed: recordings.every((r) => r.failed),
      take: recordings[0].take,
    };
  }

  /** Review: set the transcription up for a recording; resolves whether it can take one. */
  prepare(): Promise<boolean> {
    return this.deps.transcriber.prepare();
  }

  /** Review: open a recording from now. */
  record(): void {
    if (this.turn || this.closed) return;
    this.open('review', this.ring.position, true);
  }

  /** Review: close the recording and freeze its text. */
  stopRecording(): Promise<Recording | null> {
    return this.turn?.kind === 'review' ? this.finish('review') : Promise.resolve(null);
  }

  /** Review: drop the open recording, if any. */
  dropRecording(): void {
    if (this.turn?.kind === 'review') void this.finish('dropped');
  }

  /** The call ended: the open turn and the undecided ones go nowhere; a committed send still goes out. */
  close(): void {
    this.closed = true;
    clearTimeout(this.pauseTimer);
    this.disarm();
    this.unsettle();
    this.turn = undefined;
    this.awake = undefined;
    this.closing.clear();
  }

  /**
   * Replies wait while an auto turn for the agent is open or finalizing undecided, or a wake waits for its
   * words; and the page and the app hear the wake state whenever it changed. Every change to the turns
   * comes through here, so the published state is the turns' as they are, after any reopen.
   */
  private syncHold(): void {
    const open = this.turnOpen || !!this.awake;
    if (open !== this.holding) {
      this.holding = open;
      this.deps.hold(open);
    }
    this.publish();
  }

  /** The wake state to the page, once per change: a republish bumps the review state's seq. */
  private publish(): void {
    const state = JSON.stringify(this.state);
    if (state === this.published) return;
    this.published = state;
    this.deps.changed();
  }

  private open(kind: OpenTurn['kind'], from: number, addressed: boolean, wokeAt?: number): void {
    const start = Math.max(0, from, this.ownedTo);
    const preRoll = this.ring.since(start);
    this.turn = {
      kind,
      segment: ++this.segments,
      addressed,
      textWake: kind === 'auto' && this.wake && !addressed,
      carry: '',
      heard: '',
      speechMs: 0,
      lastSpeechEnd: start,
      from: start,
      ...(wokeAt !== undefined ? { wokeAt } : {}),
      echoes: this.echoes,
    };
    this.echoes = 0;
    this.deps.transcriber.begin(preRoll);
    this.capture?.start(preRoll);
    this.syncHold();
  }

  /** The woken turn opens, from `from`; the wake's start clock goes with it. */
  private openAwake(from: number): void {
    const awake = this.awake;
    this.awake = undefined;
    this.disarm();
    this.open('auto', from, true, awake?.since);
  }

  /**
   * Woken with no turn: speech in the wake phrase's own VAD segment past SPEECH_FLOOR_MS after the
   * detection point is the caller going on straight after the phrase, and opens the turn there, or
   * where an agent line that played meanwhile ended: the audio under it is no part of the turn.
   */
  private follow(): void {
    const awake = this.awake;
    if (!awake || this.turn || !this.speaking || this.agentSpeaking || this.reviewing) return;
    if (awake.speech !== this.speechFrom) return;
    const from = Math.max(awake.from, this.heardFrom);
    if (this.quietFrom - from < samplesOf(SPEECH_FLOOR_MS)) return;
    this.openAwake(from);
  }

  /** The caller's speech in `turn` so far as the VAD heard it: its ended stretches, and the one under way to its last window with speech. */
  private heardMs(turn: OpenTurn): number {
    const ongoing =
      this.speaking && !this.agentSpeaking ? msOf(this.quietFrom - Math.max(this.speechFrom, turn.from)) : 0;
    return turn.speechMs + Math.max(0, ongoing);
  }

  /**
   * A command with nothing to act on in an addressed turn the caller has not spoken in: no words before
   * it, none carried over or still coming from an earlier activity, and under SPEECH_FLOOR_MS of speech.
   */
  private lone(turn: OpenTurn, match: CommandMatch, heardMs = this.heardMs(turn)): boolean {
    return (
      turn.kind === 'auto' && turn.addressed && !match.rest && !turn.carry && !turn.before && heardMs < SPEECH_FLOOR_MS
    );
  }

  /**
   * The transcription's echo of a command nobody said: the activity ends unheard, and nothing plays,
   * shows, drops or sends. A woken turn goes back to the wake it came from (wakeBack).
   */
  private echo(turn: OpenTurn, command: CallCommand): void {
    this.turn = undefined;
    clearTimeout(this.pauseTimer);
    this.disarm();
    this.unsettle();
    this.deps.countdown.clear();
    this.capture?.take(0);
    void this.deps.transcriber.end().catch(() => undefined);
    this.echoes = turn.echoes + 1;
    this.logEcho(command, turn.from, this.ring.position);
    this.wakeBack(turn, turn.from);
    this.syncHold();
  }

  /**
   * An echo ended `turn`: one the acoustic wake opened goes back to that wake, from `from`, its start
   * clock as it was. Any other comes to no turn: a transcript wake may have been the echo's own words.
   */
  private wakeBack(turn: OpenTurn, from: number): void {
    if (this.wake && !this.reviewing && turn.wokeAt !== undefined) {
      this.awake = { from, since: turn.wokeAt };
      this.arm();
    } else this.deps.noTurn();
  }

  private logEcho(command: CallCommand, from: number, to: number): void {
    this.deps.log.info('voice-mode worker: a lone command with no speech is an echo; ignored', {
      command,
      activityMs: Math.round(msOf(to - from)),
    });
  }

  /** Woken with nothing said, and the wake is over: back to waiting, without a cue. */
  private unwake(): void {
    this.awake = undefined;
    this.echoes = 0;
    this.disarm();
    this.waitingSince = this.ring.position;
    this.deps.noTurn();
    this.syncHold();
  }

  /** Woken with nothing said within the start limit: back to waiting, with the sleep cue. No transcription was ever opened. */
  private sleep(): void {
    if (!this.awake || this.turn) return;
    this.awake = undefined;
    this.slept++;
    this.waitingSince = this.ring.position;
    this.deps.log.info('voice-mode worker: back to waiting; nothing was said after the wake phrase', {
      ...(this.echoes ? { echoes: this.echoes } : {}),
    });
    this.echoes = 0;
    this.deps.cue('sleep');
    this.deps.noTurn();
    this.syncHold();
  }

  /** The wake phrase was heard: the awake state, or a transcript-woken turn addressed. */
  private woke(): void {
    this.wakes++;
    this.syncHold();
    this.deps.cue('wake');
    this.arm();
  }

  /** Whether the VAD heard COMMAND_QUIET_MS without speech up to the last window it analyzed (none of it under an agent line). */
  private quiet(): boolean {
    return this.vadAt - Math.max(this.quietFrom, this.heardFrom) >= samplesOf(COMMAND_QUIET_MS);
  }

  /** A command at the end of what the caller said, once they are quiet: a send commits, a stable discard ends the turn to confirm it. */
  private command(): boolean {
    const turn = this.turn;
    const candidate = turn?.candidate;
    if (!turn || !candidate) return false;
    const why =
      turn.kind !== 'auto' || !turn.addressed
        ? 'not-addressed'
        : this.speaking
          ? 'speaking'
          : this.agentSpeaking
            ? 'agent-speaking'
            : this.vadAt + VAD_WINDOW <= candidate.at || !this.quiet()
              ? 'not-quiet'
              : candidate.command === 'discard' && candidate.count < STABLE_DISCARD_INTERIMS && !candidate.settled
                ? 'unstable'
                : undefined;
    this.debug('command', { acts: !why, ...(why ? { why } : {}), candidate });
    if (why) return false;
    // Quiet past the interim and still no speech of the caller's: the VAD heard all there was.
    const match = matchCommand(this.spoken(turn, turn.heard));
    if (match && this.lone(turn, match)) this.echo(turn, candidate.command);
    else void this.finish(candidate.command);
    return true;
  }

  /** The interim text ending in the turn's discard phrase starts settling: unchanged for DISCARD_SETTLE_MS, it is stable. */
  private settle(turn: OpenTurn): void {
    const candidate = turn.candidate;
    this.settleTimer = setTimeout(() => {
      this.settleTimer = undefined;
      const stale = this.turn !== turn || turn.candidate !== candidate || !candidate;
      this.debug('settle', { stale, candidate });
      if (stale) return;
      candidate.settled = true;
      this.command();
    }, DISCARD_SETTLE_MS);
    this.settleTimer.unref?.();
  }

  private unsettle(): void {
    clearTimeout(this.settleTimer);
    this.settleTimer = undefined;
  }

  /**
   * The command the activity's text would end in were it finished now: the one its last interim ends
   * with, or one an earlier interim ended with that the text still ends like (the interim dropped it).
   */
  private pendingCommand(turn: OpenTurn, text = this.spoken(turn, turn.heard)): CommandMatch | null {
    return matchCommand(text) ?? (turn.seen && droppedCommand(text, turn.seen.rest) ? turn.seen : null);
  }

  /** The send countdown shows while the closing silence runs, and not while a spoken command is pending. */
  private syncCountdown(turn: OpenTurn): void {
    if (turn !== this.turn || turn.kind !== 'auto' || !turn.addressed || !this.pausesSend) return;
    if (this.speaking || this.agentSpeaking) return;
    const quiet = !!this.pendingCommand(turn);
    if (quiet === !!turn.quiet) return;
    turn.quiet = quiet;
    if (quiet) this.deps.countdown.clear();
    else this.deps.countdown.stopped(this.now() - msOf(this.ring.position - Math.max(turn.lastSpeechEnd, turn.from)));
  }

  /** The turn's own words in `text`: after `hey <agent>` when the transcript opened it. */
  private spoken(turn: OpenTurn, text: string, names = this.names): string {
    if (turn.textWake) {
      const found = matchWake(text, names);
      return found ? trimCut(text.slice(found.end)) : text;
    }
    return text;
  }

  /**
   * The wake phrase again inside a woken turn: never part of its words. What came before it ended in
   * a discard is dropped (`scratched`); otherwise it stays, and the turn is the words around the phrase.
   */
  private rewake(text: string, closed: Closed): { text: string; scratched?: string } {
    const rewoken = closed.wake ? matchWakes(text, closed.names).at(-1) : undefined;
    if (!rewoken) return { text };
    const before = trimCut(text.slice(0, rewoken.start));
    const after = trimCut(text.slice(rewoken.end));
    return matchCommand(before)?.command === 'discard'
      ? { text: after, scratched: before }
      : { text: joinText(before, after) };
  }

  /** The closing silence after the caller's speech, counted from where it ended. */
  private armPause(): void {
    clearTimeout(this.pauseTimer);
    const turn = this.turn;
    if (!turn || turn.kind !== 'auto' || this.speaking || this.agentSpeaking) return;
    if (turn.addressed && !this.pausesSend) return;
    const sinceEnd = msOf(this.ring.position - Math.max(turn.lastSpeechEnd, turn.from));
    const left = Math.max(0, this.options.silenceMs - sinceEnd);
    if (turn.addressed) {
      // A spoken command is pending: the pause applies it, so nothing looks like it is being sent.
      turn.quiet = !!this.pendingCommand(turn);
      if (!turn.quiet) this.deps.countdown.stopped(this.now() - sinceEnd);
    }
    this.pauseTimer = setTimeout(() => void this.finish(turn.addressed ? 'pause' : 'unaddressed'), left);
    this.pauseTimer.unref?.();
  }

  /**
   * While a turn the wake phrase opened is open and the caller silent, the clock to going back to
   * waiting runs: from the wake while nothing of the turn was said, from the last speech once words are
   * held or the VAD heard the caller speak in it (a slow first interim is no reason to sleep).
   */
  private arm(): void {
    this.disarm();
    const turn = this.turn;
    if (!this.wake || this.speaking || this.agentSpeaking) return;
    if (!turn) {
      // Woken, no turn yet: the start limit, from the wake, over VAD silence only.
      const awake = this.awake;
      if (!awake || !(this.limits.startMs > 0)) return;
      const left = Math.max(0, this.limits.startMs - (this.now() - awake.since));
      this.awakeTimer = setTimeout(() => this.sleep(), left);
      this.awakeTimer.unref?.();
      return;
    }
    if (turn.kind !== 'auto' || !turn.addressed) return;
    // A transcript wake's VAD speech includes what came before the phrase: only its words count.
    const said =
      turn.carry || this.spoken(turn, turn.heard) || (!turn.textWake && this.heardMs(turn) >= SPEECH_FLOOR_MS);
    const ms = said ? this.limits.idleMs : this.limits.startMs;
    if (!(ms > 0)) return;
    this.awakeTimer = setTimeout(() => void this.finish('asleep'), ms);
    this.awakeTimer.unref?.();
  }

  private disarm(): void {
    clearTimeout(this.awakeTimer);
    this.awakeTimer = undefined;
  }

  /** What a finished activity reports in its `voice-mode.turn` event. */
  private facts(
    turn: OpenTurn,
    why: TurnEnd,
    closed: Closed,
    heard: Heard,
    source: TextSource,
    said: string,
  ): TurnFacts {
    return {
      segment: turn.segment,
      mode: closed.mode,
      endedBy: why,
      source: source === 'final' || source === 'none' ? source : 'interim',
      ...(source === 'collapse_interim' ? { collapsed: true } : {}),
      finals: heard.finals,
      ...(heard.failed ? { audioLost: true } : {}),
      ...(heard.rotations ? { rotations: heard.rotations } : {}),
      words: wordCount(said),
      speechMs: Math.round(turn.speechMs),
      speechEndAt: closed.endWall - closed.activityEndMs,
      activityEndMs: closed.activityEndMs,
      finalMs: closed.activityEndMs + (this.now() - closed.endWall),
      ...(turn.echoes ? { echoes: turn.echoes } : {}),
    };
  }

  /** End the open turn's activity and act on what it heard. */
  private async finish(why: TurnEnd): Promise<Recording | null> {
    const turn = this.turn;
    if (!turn) return null;
    const heardMs = this.heardMs(turn);
    this.turn = undefined;
    clearTimeout(this.pauseTimer);
    this.disarm();
    this.unsettle();
    this.deps.countdown.clear();
    const endedAt = this.ring.position;
    this.ownedTo = endedAt;
    const endWall = this.now();
    // The recording ends a pad after the last speech, not with the closing silence.
    const keep = turn.lastSpeechEnd - turn.from + samplesOf(RECORDING_PAD_MS);
    const closed: Closed = {
      endedAt,
      endWall,
      activityEndMs: Math.round(msOf(endedAt - turn.lastSpeechEnd)),
      mode: turn.kind === 'review' ? 'manual' : this.wake ? 'wake' : 'handsfree',
      take: { audio: this.capture?.take(turn.speechMs, Math.max(keep, 0)) },
      wake: this.wake,
      names: this.names,
      heardMs,
    };
    // A turn that went on after a discard that was words, and heard nothing since, has no final to wait for.
    const silent = !!turn.carry && !turn.heard && turn.speechMs === 0;
    const ending = this.deps.transcriber.end();
    if (why === 'send') {
      this.commit(turn, ending, closed);
      return null;
    }
    // Undecided until its final is in: a switch to review can still take it, and it holds replies.
    const undecided = turn.kind === 'auto' && turn.addressed && ['pause', 'asleep', 'agent', 'discard'].includes(why);
    const slot = undecided ? this.deps.reserve() : undefined;
    if (undecided) {
      turn.endedAt = endedAt;
      turn.discarding = why === 'discard';
      this.closing.add(turn);
    }
    try {
      return await this.decide(turn, why, closed, silent ? Promise.resolve(silentHeard) : ending, slot);
    } finally {
      this.closing.delete(turn);
      slot?.skip();
      // Never leaves the turn that went on waiting, whatever became of this one.
      turn.handOff?.('');
      if (!this.closed) this.syncHold();
    }
  }

  /** A turn closed by a pause, sleep, the agent's line, a discard phrase, a switch, or review: its final decides. */
  private async decide(
    turn: OpenTurn,
    why: Exclude<TurnEnd, 'send'>,
    closed: Closed,
    ending: Promise<Heard>,
    slot: TurnSlot | undefined,
  ): Promise<Recording | null> {
    const { take } = closed;
    const heard = await ending;
    // Words of an earlier activity of this turn, still finalizing when the caller went on, lead it.
    if (turn.before) turn.carry = joinText(await turn.before, turn.carry);
    this.closing.delete(turn);
    const chosen = turnText(heard);
    let said = joinText(turn.carry, chosen.text);
    this.debug('heard', { seg: turn.segment, why, source: chosen.source, said, ...heard });
    const facts = this.facts(turn, why, closed, heard, chosen.source, said);
    take.facts = facts;
    const ended = (outcome: TurnOutcome, reason: string) => this.deps.ended?.(facts, outcome, reason);
    const caption = (text: string, command?: CallCommand) => {
      if (text) this.deps.caption(turn.segment, text, true, command && captionMark(text, command));
    };
    const recording: Recording = { text: said, failed: heard.failed && !said, take };
    if (!slot || turn.switched || turn.handOff || this.closed) {
      caption(said);
      // The turn that went on waits for these words even once the call ended: a committed send may lead with them.
      if (turn.handOff) {
        turn.handOff(said);
        if (!this.closed) this.syncHold();
        return null;
      }
      if (this.closed) return null;
      this.syncHold();
      if (why === 'review' || why === 'switch') return recording;
      if (turn.switched) {
        turn.switched(recording);
        return null;
      }
      if (why === 'unaddressed') {
        if (said) this.deps.drop('unaddressed', said);
        this.deps.noTurn();
        ended('unaddressed', 'no_wake');
      }
      if (why === 'dropped') ended('discarded', 'dropped');
      return null;
    }
    const spoken = this.spoken(turn, said, closed.names);
    const rewoken = this.rewake(spoken, closed);
    const { scratched } = rewoken;
    let { text } = rewoken;
    if (text !== spoken) said = text;
    const end = commandEnd(text);
    let match = endMatch(end);
    // The command an interim ended with, the last one's or an earlier one's.
    const nominated = this.pendingCommand(turn);
    // A final that ends in `copy` inside a sentence decided it was words: the interim text cannot overrule that.
    const missed = match ? null : end;
    if (missed?.missed) this.deps.log.info(`voice-mode.command near-miss word=${missed.phrase} reason=no-boundary`);
    if (!match && !missed?.missed && nominated && !nominated.ownSentence && endsLike(text, nominated.rest)) {
      // The final left out the command the interim text ended with: the command stands, and the
      // final is the turn's text. Not `copy`: only text that has it, as its own sentence, sends it.
      match = { command: nominated.command, rest: sentence(trimCut(text)) };
    }
    if (match && !scratched && this.lone(turn, match, closed.heardMs)) {
      // Nobody said it: the turn heard no words at all.
      this.logEcho(match.command, turn.from, closed.endedAt);
      if (why === 'discard') {
        // Its discard was the echo too: nothing goes on, and the turn ends as echo() ends one.
        this.echoes = turn.echoes + 1;
        this.wakeBack(turn, closed.endedAt);
        this.syncHold();
        return null;
      }
      facts.echoes = turn.echoes + 1;
      match = null;
      text = said = '';
    }
    this.debug('decision', { seg: turn.segment, why, source: chosen.source, text, match, nominated, missed });
    const scratch = () => {
      if (scratched) this.discarded(scratched);
    };
    // A discard phrase the final does not end with was words: the turn goes on, and never sends from here.
    if (why === 'discard' && match?.command !== 'discard' && !scratched) {
      caption(said);
      this.goOn(said, closed.endedAt);
      // After the reopen: the turn never stopped being open, and the state never says otherwise.
      this.syncHold();
      return null;
    }
    const asleep = why === 'asleep' && !match && !(scratched && !text);
    // Counted before the state goes out, so a sleep publishes once.
    if (asleep) this.slept++;
    this.syncHold();
    if (match?.command === 'discard') {
      caption(scratched ?? said, 'discard');
      scratch();
      // A discard with nothing said takes a wake back; in hands-free it has nothing to act on.
      if (!match.rest && !closed.wake) {
        this.nope(text, 'discard', turn.segment);
        ended('empty', 'command_only');
      } else {
        this.discarded(text);
        ended('discarded', 'command');
      }
      return null;
    }
    if (match?.command === 'send' && !match.rest) {
      caption(scratched ?? said, scratched ? 'discard' : 'send');
      scratch();
      this.nope(text, 'send', turn.segment);
      ended('empty', 'command_only');
      return null;
    }
    const body = match ? match.rest : text;
    // A sent turn's caption is what the agent gets: the spoken command is not part of it.
    if (scratched) {
      caption(scratched, 'discard');
      // The words after the wake phrase are a turn of their own, on a caption line of their own.
      if (body) this.deps.caption(++this.segments, body, true, match ? { command: 'send', words: body } : undefined);
    } else if (match?.command === 'send') {
      const words = matchCommand(said)?.rest ?? said;
      if (words) this.deps.caption(turn.segment, words, true, { command: 'send', words });
    } else caption(said);
    scratch();
    if (scratched && !body) {
      if (closed.wake) this.publish();
      ended('discarded', 'command');
      return null;
    }
    if (asleep) {
      // Back to waiting, and nothing the caller said is lost there: words with MIN_LOST_SPEECH_MS of
      // speech behind them, or carried from an earlier activity, go as a pause would send them, then the
      // sleep cue; speech that came to no text is a lost turn ("didn't catch that"). Anything less (noise,
      // an echo) sleeps as before, and so does a transcript-woken turn, whose VAD speech predates its phrase.
      this.waitingSince = this.ring.position;
      const spoke = !!turn.carry || (!turn.textWake && closed.heardMs >= MIN_LOST_SPEECH_MS);
      if (body && spoke) {
        slot.send(body, take, false);
        this.deps.cue('sleep');
        this.publish();
        return null;
      }
      if (!body && (spoke || (heard.failed && closed.heardMs >= SPEECH_FLOOR_MS))) {
        this.deps.noTurn();
        this.publish();
        slot.lost(heard.failed ? 'stt' : 'empty', { speechMs: Math.round(turn.speechMs) }, take);
        return null;
      }
      ended(body ? 'discarded' : 'empty', 'asleep');
      if (body) this.deps.drop('asleep', body);
      this.deps.cue('sleep');
      this.deps.noTurn();
      this.publish();
      return null;
    }
    if (closed.wake) {
      this.waitingSince = this.ring.position;
      this.publish();
    }
    if (body) {
      slot.send(body, take, false);
      return null;
    }
    this.deps.noTurn();
    const fields = { speechMs: Math.round(turn.speechMs) };
    if (heard.failed) slot.lost('stt', fields, take);
    else if (turn.speechMs < MIN_LOST_SPEECH_MS) slot.noise(take);
    else slot.lost('empty', fields, take);
    return null;
  }

  /**
   * A send word and the caller's quiet: the turn is sent, and nothing after takes it back, not its
   * final, more speech, a switch to review, nor the call's end. The sent cue plays now, and the next
   * turn can open at once. Its final only improves the words; a final with none, with a discard, or
   * with another wake split falls back on the words said at the act.
   */
  private commit(turn: OpenTurn, ending: Promise<Heard>, closed: Closed): void {
    const said = this.spoken(turn, turn.heard, closed.names);
    const act = this.rewake(said, closed);
    // Words an earlier activity of the turn carried over lead it; ones still finalizing (`before`) too, once in.
    const body = joinText(turn.carry, matchCommand(act.text)?.rest ?? '');
    const facts = this.facts(turn, 'send', closed, { ...silentHeard, interim: said }, 'none', body);
    const since = (at: number) => Math.round(at - facts.speechEndAt);
    Object.assign(facts, {
      ...(turn.candidate ? { candidateMs: since(turn.candidate.seenAt) } : {}),
      ...(this.quietAt !== undefined ? { quietMs: since(this.quietAt) } : {}),
      commitMs: closed.activityEndMs,
    });
    const caption = (text: string, command: CallCommand) =>
      this.deps.caption(turn.segment, text, true, captionMark(text, command));
    if (act.scratched) {
      caption(act.scratched, 'discard');
      this.discarded(act.scratched);
    }
    if (!body && !turn.before) {
      // A send word alone: nothing to send. A woken turn stays awake for the words that may follow:
      // they open the next activity, from here on.
      void ending.catch(() => undefined);
      if (!act.scratched && said) caption(said, 'send');
      if (closed.wake && !this.closed && !this.reviewing) this.awake = { from: closed.endedAt, since: this.now() };
      this.nope(act.text, 'send', turn.segment);
      this.deps.ended?.(facts, 'empty', 'command_only');
      this.arm();
      this.syncHold();
      return;
    }
    const slot = this.deps.reserve(true);
    // After a dropped prefix the sent words are a turn of their own, on a caption line of their own.
    const segment = act.scratched ? ++this.segments : turn.segment;
    this.deps.cue('sent', () => (facts.cueMs = Math.round(this.now() - facts.speechEndAt)));
    if (closed.wake) this.waitingSince = closed.endedAt;
    this.syncHold();
    let lead = '';
    const done = (turn.before ?? Promise.resolve(''))
      .then((before) => {
        lead = before;
        return Promise.race([ending, this.abandoned]);
      })
      .catch((err: unknown): Heard => {
        this.deps.log.warn('voice-mode worker: a committed turn has no final; it goes with its words', { err });
        return { ...silentHeard, failed: true };
      })
      .then((heard) => {
        const chosen = turnText(heard);
        const final = this.rewake(this.spoken(turn, chosen.text, closed.names), closed);
        const end = commandEnd(final.text);
        // The act chose to send: a final may change the words, never the action or what the turn covers.
        const fallback =
          !!final.scratched !== !!act.scratched
            ? 'wake_split'
            : end?.command === 'discard'
              ? 'discard'
              : !(end?.command === 'send' ? end.rest : final.text).trim()
                ? 'empty'
                : undefined;
        const words = joinText(
          lead,
          fallback ? body : joinText(turn.carry, end?.command === 'send' ? end.rest : final.text),
        );
        Object.assign(facts, this.facts(turn, 'send', closed, heard, chosen.source, words), {
          ...(fallback ? { fallback } : {}),
        });
        closed.take.facts = facts;
        this.debug('committed', { seg: turn.segment, source: chosen.source, words, fallback, ...heard });
        this.deps.caption(segment, words, true, { command: 'send', words });
        if (words) slot.send(words, closed.take, true);
        else slot.skip();
      })
      .catch((err: unknown) => {
        this.deps.log.warn('voice-mode worker: a committed turn could not go out', { err });
        if (joinText(lead, body)) slot.send(joinText(lead, body), closed.take, true);
        else slot.skip();
      })
      .finally(() => this.committed.delete(done));
    this.committed.add(done);
  }

  /** One `voice-mode.transcript-debug` line (VOICE_MODE_TRANSCRIPT_DEBUG), at the call's audio position. */
  private debug(event: string, fields: Record<string, unknown>): void {
    if (!this.options.debug) return;
    this.deps.log.info(`voice-mode.transcript-debug turns.${event}`, {
      pos: Math.round(msOf(this.ring.position)),
      seg: this.turn?.segment,
      ...fields,
    });
  }

  /** The turn goes on after a discard phrase that was words: the text so far leads its next activity. */
  private goOn(said: string, endedAt: number): void {
    const next = this.turn;
    if (next?.kind === 'auto') {
      // The caller already went on: that activity carries these words.
      next.carry = joinText(said, next.carry);
      this.deps.caption(next.segment, joinText(next.carry, next.heard), false);
      return;
    }
    if (next || this.reviewing) {
      if (said) this.deps.drop('unaddressed', said);
      return;
    }
    this.open('auto', endedAt, true);
    const reopened = this.turn as OpenTurn | undefined;
    if (!reopened) return;
    reopened.carry = said;
    this.deps.caption(reopened.segment, said, false);
    if (!this.speaking) this.armPause();
    this.arm();
  }

  private discarded(text: string): void {
    this.deps.drop('discarded', text);
    this.deps.cue('discard');
    this.deps.noTurn();
    if (this.wake) {
      this.waitingSince = this.ring.position;
      this.publish();
    }
  }

  /** A command with nothing to act on. */
  private nope(text: string, command: CallCommand, segment: number): void {
    this.deps.drop('command', text, { command, segment });
    this.deps.countdown.clear();
    this.deps.cue('nope');
    this.deps.noTurn();
    if (this.wake) this.publish();
  }
}

/** The text of an activity that heard nothing since it went on, with no final to wait for. */
const silentHeard: Heard = { interim: '', finals: 0, failed: false, finalizeMs: 0 };

export interface ReviewDeps {
  /** The call's turns: a recording is one of their transcription activities. */
  voice: Pick<CallTurns, 'turnOpen' | 'setReviewing' | 'prepare' | 'record' | 'stopRecording' | 'dropRecording'>;
  /** One message on the `nanoclaw.voice-mode.review` topic. */
  publishReview(state: CallReviewState): void;
  /** Hand a sent draft's text to the host the way a finished auto turn goes; returns its turn number. */
  post(text: string, draft: number, take: TurnTake): number;
  /** The newest turn number handed to the host. */
  lastPosted(): number;
  /** A review recording holds replies like a caller mid-turn (TurnTaking.setCaptureOpen). */
  setCaptureOpen(open: boolean): void;
  /** Entering review: the auto mode's open turn is not waited for any more (TurnTaking.resetCaller). */
  resetCaller(): void;
  /** The `settings` RPC: auto mode's wake switch, the sound cues and the voice; returns the reply's error, if any. */
  configure(req: ReviewRequest): ReviewReply['error'] | undefined;
  /** Auto mode's wake state, sent with every review state. */
  wakeState(): CallWakeState;
  cue(kind: CueKind): void;
  /** A draft that came to nothing: discarded, or nothing heard. */
  ended(draft: number, take: TurnTake | undefined, outcome: TurnOutcome, reason: string): void;
  log: Pick<Console, 'info' | 'warn'>;
}

/**
 * Review mode on the worker: the caller's talk, done, send and discard, and switching between auto
 * and review mid-call. One operation runs at a time, each for the draft it names, so a late or
 * repeated one is refused as stale. Every change goes to the page as a `CallReviewState`.
 *
 * A recording is one transcription activity of the call's turns (CallTurns.record), set up before
 * talk answers so the caller never speaks into a socket still connecting: done ends it, and its text
 * (turnText: the final, or the last interim when the final collapsed or never came) freezes into the
 * draft within FINISH_TIMEOUT_MS. Commands in it are words; nothing posts until send.
 */
export class ReviewControl {
  private mode: TurnMode = 'auto';
  private draft: CallDraft | null = null;
  /** The frozen draft's recording, saved with its turn if it is sent. */
  private take?: TurnTake;
  private seq = 0;
  private drafts = 0;
  private ops: Promise<unknown> = Promise.resolve();
  private agentSpeaking = false;
  /** Talk waits for the transcription's setup: the page keeps talk off meanwhile. */
  private preparing = false;
  private closed = false;

  constructor(private readonly deps: ReviewDeps) {}

  get reviewing(): boolean {
    return this.mode === 'review';
  }

  /** One page operation, run after the ones before it. */
  handle(op: ReviewOp, req: ReviewRequest): Promise<ReviewReply> {
    const run = this.ops.then(() => this.run(op, req));
    this.ops = run.catch(() => undefined);
    return run;
  }

  onAgentSpeaking(speaking: boolean): void {
    this.agentSpeaking = speaking;
    if (speaking) this.beforeAgentSpeaks();
  }

  /** A reply takes the channel: a recording stops there and becomes a draft; it never resumes by itself. */
  beforeAgentSpeaks(): void {
    if (this.draft?.state === 'recording') this.finish(this.draft, 'agent');
  }

  close(): void {
    this.closed = true;
  }

  /** Something the state carries besides review changed (the wake state): the page hears it. */
  republish(): void {
    this.publish();
  }

  private async run(op: ReviewOp, req: ReviewRequest): Promise<ReviewReply> {
    const reply = (fields: Partial<ReviewReply> = {}): ReviewReply => ({
      gen: req.gen,
      ok: !fields.error,
      seq: this.seq,
      ...fields,
    });
    if (this.closed) return reply({ error: 'closed' });
    const draft = this.draft;
    const busy = draft
      ? draft.state === 'recording'
        ? 'recording'
        : draft.state === 'finishing'
          ? 'finishing'
          : 'draft_open'
      : undefined;
    switch (op) {
      case 'settings': {
        const error = this.deps.configure(req);
        this.publish();
        return reply(error ? { error } : {});
      }
      case 'mode': {
        if (req.mode === undefined || req.mode === this.mode) {
          // Nothing to change: the page re-reads the state, after a reconnect say.
          this.publish();
          return reply();
        }
        if (req.mode === 'auto') {
          if (busy) return reply({ error: busy });
          this.mode = 'auto';
          await this.deps.voice.setReviewing(false);
          this.publish();
          return reply();
        }
        return this.enterReview(req, reply);
      }
      case 'talk': {
        if (this.mode !== 'review') return reply({ error: 'not_review' });
        // An empty draft gives way to a new recording; any other one has to be sent or discarded.
        if (busy && draft?.state !== 'empty') return reply({ error: busy });
        if (this.agentSpeaking) return reply({ error: 'agent_speaking' });
        // The caller's microphone opens on this reply: the transcription is set up first.
        this.preparing = true;
        this.publish();
        const ready = await this.deps.voice.prepare();
        this.preparing = false;
        if (this.closed) return reply({ error: 'closed' });
        if (!ready) {
          this.deps.log.warn('voice-mode worker: the transcription could not be set up for a recording');
          this.publish();
          return reply({ error: 'closed' });
        }
        if (this.agentSpeaking) {
          this.publish();
          return reply({ error: 'agent_speaking' });
        }
        this.take = undefined;
        this.draft = { id: ++this.drafts, state: 'recording', text: '' };
        this.deps.setCaptureOpen(true);
        this.deps.voice.record();
        this.publish();
        this.deps.cue('listening');
        return reply({ draft: this.draft.id });
      }
      case 'done': {
        if (!draft || draft.id !== req.draft) return reply({ error: 'stale' });
        // Already stopped (a reply took the channel): done asks for nothing more.
        if (draft.state === 'recording') this.finish(draft);
        return reply();
      }
      case 'send': {
        if (!draft || draft.id !== req.draft) return reply({ error: 'stale' });
        if (draft.state !== 'ready' || draft.tooLong) return reply({ error: 'unsendable' });
        const take = this.take ?? {};
        this.draft = null;
        this.take = undefined;
        const turn = this.deps.post(draft.text, draft.id, take);
        this.publish();
        return reply({ turn });
      }
      case 'discard': {
        if (!draft || draft.id !== req.draft) return reply({ error: 'stale' });
        // An empty or failed draft was reported when it froze; a recording is when its activity ends.
        if (draft.state === 'ready') this.deps.ended(draft.id, this.take, 'discarded', 'review');
        this.draft = null;
        this.take = undefined;
        if (draft.state === 'recording') {
          this.deps.setCaptureOpen(false);
          this.deps.voice.dropRecording();
        }
        this.publish();
        return reply();
      }
    }
  }

  private async enterReview(
    req: ReviewRequest,
    reply: (fields?: Partial<ReviewReply>) => ReviewReply,
  ): Promise<ReviewReply> {
    const posted = this.deps.lastPosted();
    const submitted = typeof req.afterTurn === 'number' && posted > req.afterTurn ? posted : undefined;
    this.mode = 'review';
    this.deps.resetCaller();
    const open = this.deps.voice.turnOpen;
    const recording = this.deps.voice.setReviewing(true);
    if (open) {
      // The caller's unsent words become a draft; never sent by the switch itself.
      this.draft = { id: ++this.drafts, state: 'finishing', text: '', reason: 'switch' };
      this.publish();
      this.freezeSafely(this.draft, recording);
    } else {
      await recording;
      this.publish();
    }
    return reply(submitted !== undefined ? { submitted } : {});
  }

  /** Stop the recording and freeze its text. */
  private finish(draft: CallDraft, reason?: CallDraft['reason']): void {
    this.draft = { ...draft, state: 'finishing', ...(reason ? { reason } : {}) };
    this.deps.setCaptureOpen(false);
    this.publish();
    // The recording freezes within FINISH_TIMEOUT_MS, whatever the transcription does.
    const stopped = this.deps.voice.stopRecording();
    const late = pause(FINISH_TIMEOUT_MS).then(() => {
      throw new Error('the transcription did not finish the recording in time');
    });
    this.freezeSafely(this.draft, Promise.race([stopped, late]));
  }

  /** A freeze that fails leaves the draft failed, never stuck finishing. */
  private freezeSafely(draft: CallDraft, recording: Promise<Recording | null>): void {
    this.freeze(draft, recording).catch((err: unknown) => {
      this.deps.log.warn('voice-mode worker: finishing a review draft failed', { err });
      if (this.draft?.id !== draft.id) return;
      this.draft = { ...draft, state: 'failed', text: this.draft.text };
      this.publish();
    });
  }

  private async freeze(draft: CallDraft, recording: Promise<Recording | null>): Promise<void> {
    const heard = await recording;
    // Discarded meanwhile, or the call ended: its words go nowhere.
    if (this.closed || this.draft?.id !== draft.id) return;
    const text = heard?.text ?? '';
    this.take = heard?.take;
    // A switch with nothing heard leaves no draft behind.
    if (draft.reason === 'switch' && !text && !heard?.failed) {
      this.draft = null;
      this.take = undefined;
    } else {
      const state = text ? 'ready' : heard?.failed ? 'failed' : 'empty';
      this.draft = {
        ...draft,
        state,
        text,
        ...(Buffer.byteLength(text) > MAX_TURN_TEXT_BYTES ? { tooLong: true } : {}),
      };
      if (state === 'ready' && !this.draft.tooLong) this.deps.cue('draft');
      if (state === 'empty') this.deps.ended(draft.id, heard?.take, 'empty', 'no_words');
      if (state === 'failed') this.deps.ended(draft.id, heard?.take, 'lost', 'stt');
    }
    this.publish();
  }

  private publish(): void {
    if (this.closed) return;
    this.deps.publishReview({
      seq: ++this.seq,
      mode: this.mode,
      draft: this.draft,
      ...(this.preparing ? { preparing: true } : {}),
      wake: this.deps.wakeState(),
    });
  }
}

/** A review RPC's payload, or null when it is not one. */
export function readReviewRequest(payload: string): ReviewRequest | null {
  try {
    const req = JSON.parse(payload) as Partial<ReviewRequest> | null;
    if (!req || typeof req.gen !== 'number') return null;
    return {
      gen: req.gen,
      ...(typeof req.draft === 'number' ? { draft: req.draft } : {}),
      ...(req.mode === 'auto' || req.mode === 'review' ? { mode: req.mode } : {}),
      ...(typeof req.afterTurn === 'number' ? { afterTurn: req.afterTurn } : {}),
      ...(typeof req.wake === 'boolean' ? { wake: req.wake } : {}),
      ...(typeof req.pauseSends === 'boolean' ? { pauseSends: req.pauseSends } : {}),
      ...(typeof req.cues === 'boolean' ? { cues: req.cues } : {}),
      ...(typeof req.listenUntilOver === 'boolean' ? { listenUntilOver: req.listenUntilOver } : {}),
      ...(typeof req.typing === 'boolean' ? { typing: req.typing } : {}),
      ...(req.tts !== undefined ? { tts: readTtsRequest(req.tts) } : {}),
    };
  } catch {
    return null;
  }
}

/** Longer than any provider, model or voice the registry accepts. */
const MAX_TTS_FIELD_CHARS = 64;
const ttsField = (value: unknown): value is string => typeof value === 'string' && value.length <= MAX_TTS_FIELD_CHARS;

/** A `settings` request's `tts` as sent; a malformed one names no provider, so it is refused as invalid. */
function readTtsRequest(raw: unknown): NonNullable<ReviewRequest['tts']> {
  const { provider, model, voice } = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  if (!ttsField(provider) || (model != null && !ttsField(model)) || (voice != null && !ttsField(voice))) {
    return { provider: '' };
  }
  return { provider, ...(model != null ? { model } : {}), ...(voice != null ? { voice } : {}) };
}

/**
 * The fields every job carries whatever its version, enough to answer a mismatched one; `call`, the
 * whole metadata, only when it is a call of this version.
 */
export function readJobHeader(raw: string): {
  v: unknown;
  callId: string;
  callerIdentity: string;
  agentName?: string;
  phone?: true;
  call?: LiveKitJobMetadata;
} {
  const meta = JSON.parse(raw) as Record<string, unknown> | null;
  if (!meta || typeof meta.callId !== 'string' || !meta.callId || typeof meta.callerIdentity !== 'string') {
    throw new Error('voice-mode worker: job metadata is not a NanoClaw voice call');
  }
  const current =
    meta.v === LIVEKIT_PROTOCOL_VERSION && meta.callerIdentity && typeof meta.agentName === 'string' && meta.agentName;
  return {
    v: meta.v,
    callId: meta.callId,
    callerIdentity: meta.callerIdentity,
    agentName: typeof meta.agentName === 'string' && meta.agentName ? meta.agentName : undefined,
    ...(meta.phone === true && meta.callerIdentity === PHONE_CALLEE_IDENTITY ? { phone: true as const } : {}),
    ...(current && (meta.phone === undefined || meta.phone === false)
      ? { call: meta as unknown as LiveKitJobMetadata }
      : {}),
  };
}

const withTimeout = <T>(promise: Promise<T>, ms: number, message: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
/** The slice of JobContext runCall uses. */
export type CallJob = Pick<
  JobContext,
  'job' | 'room' | 'connect' | 'waitForParticipant' | 'deleteRoom' | 'shutdown' | 'addShutdownCallback'
>;

/** What a call's room needs besides the job metadata. */
export interface VoiceModeSettings {
  /** The speech providers' keys from the worker's settings; Gemini's is always there. */
  providerKeys: ProviderKeys;
  /** Recordings are on: `spoke` gets each line's audio as it went to the speech track. */
  recordReplies?: boolean;
  /** De-ess the agent's speech (VOICE_MODE_TTS_DEESS). */
  deess?: boolean;
  /** Notch out the speech model's whistle (VOICE_MODE_TTS_NOTCH). */
  notch?: boolean;
  /** Each line that played or failed: how it went, and with recordReplies its audio. */
  spoke?(line: SpokenLine, pcm?: Int16Array): void;
  /** A choice's names for the call voice attribute; none: the attribute carries the ids only. */
  voiceDetails?(choice: TtsChoice): Promise<ChoiceDetails>;
}

interface PublishedVoiceTracks {
  cueSubscribed?: Promise<void>;
  open(settings: VoiceModeSettings, events: CallVoiceEvents): Promise<CallVoice>;
  close(): Promise<void>;
}

export interface RunCallDeps {
  /**
   * The worker's settings; read from .env in the job process, so secrets stay out of argv and process.env,
   * all but the LiveKit API key and secret, which the worker's entrypoint puts there for agents-js.
   */
  env: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  publishTracks(ctx: CallJob, meta: LiveKitJobMetadata): Promise<PublishedVoiceTracks>;
  /** The call's transcription. */
  transcriber(options: TranscriberOptions): Transcription;
  /** Where turn recordings are written; NanoClaw's data directory by default. */
  recordingsRoot?: string;
  /** Tell the caller's page this worker cannot serve the host's protocol version. */
  markUpdating(ctx: CallJob): Promise<void>;
  /** The call's acoustic wake word spotter, or none: then `hey <agent>` in the transcript opens a turn. */
  wakeWord?(events: WakeWordEvents): WakeWord | undefined;
  /** Where the call voice's names come from; none: the attribute carries the ids only. */
  voiceNames?: Pick<VoiceCatalog, 'details'>;
  log: Pick<Console, 'info' | 'warn'>;
}

/** What a call needs of a wake word spotter; faked in tests. */
export type WakeWord = Pick<
  WakeWordSpotter,
  'phrase' | 'threshold' | 'ready' | 'listen' | 'push' | 'summary' | 'utilization' | 'close'
>;

export type WakeWordEvents = Pick<WakeWordOptions, 'onDetect' | 'onError'>;

/** The command phrases, as spelling hints for the transcription: they must be in its vocabulary to be heard. */
export const COMMAND_VOCABULARY: readonly string[] = [...CALL_COMMAND_WORDS.send, ...CALL_COMMAND_WORDS.discard].map(
  (word) => word.say,
);
/**
 * VOICE_MODE_WAKE_MODEL (a classifier .onnx; the bundled `hey_livekit` by default, `off` for none),
 * VOICE_MODE_WAKE_THRESHOLD (0-1; the bundled model's documented 0.68 by default, 0.5 for another model),
 * VOICE_MODE_WAKE_PHRASE (what the model listens for, as the page names it; see wakePhrase) and
 * VOICE_MODE_WAKE_HOP_MS (wakeHopMs), a bad one warned about in `log`, the worker's logger by default.
 */
export function wakeWordSettings(
  env: Record<string, string | undefined>,
  log: Pick<WorkerLog, 'warn'> = { warn: (msg, fields) => workerLog(agentsLog()).warn(msg, fields) },
): { classifier: string; threshold: number; phrase: string; hopMs: WakeHopMs } | null {
  const phrase = wakePhrase(env);
  if (phrase === null) return null;
  const model = env.VOICE_MODE_WAKE_MODEL?.trim();
  const threshold = Number(env.VOICE_MODE_WAKE_THRESHOLD?.trim() || NaN);
  return {
    classifier: model ? path.resolve(model) : DEFAULT_WAKE_MODEL,
    phrase,
    threshold: threshold > 0 && threshold < 1 ? threshold : model ? CUSTOM_WAKE_THRESHOLD : DEFAULT_WAKE_THRESHOLD,
    hopMs: wakeHopMs(env.VOICE_MODE_WAKE_HOP_MS, (msg, fields) => log.warn(msg, fields)),
  };
}

/** Settings from the working directory's .env (`root` in tests); WEBHOOK_PORT from the environment wins, as on the host. */
export function workerEnv(keys: string[], root?: string): Record<string, string | undefined> {
  return {
    ...readEnvFile([...keys, 'WEBHOOK_PORT'], root),
    ...(process.env.WEBHOOK_PORT ? { WEBHOOK_PORT: process.env.WEBHOOK_PORT } : {}),
  };
}

interface WorkerUserData {
  vad?: VAD;
}

const loadVad = (): Promise<VAD> => silero.VAD.load({ sampleRate: INPUT_SAMPLE_RATE });

type WorkerLog = Pick<Console, 'info' | 'warn' | 'error'>;

/** The agents-js logger as `(message, fields)`, the shape the turn-taking code logs in. */
const workerLog = (logger: ReturnType<typeof agentsLog>): WorkerLog => ({
  info: (msg: string, fields?: unknown) => logger.info(fields ?? {}, msg),
  warn: (msg: string, fields?: unknown) => logger.warn(fields ?? {}, msg),
  error: (msg: string, fields?: unknown) => logger.error(fields ?? {}, msg),
});

/** The agent's speech track, named as agents-js named it; a page plays any other track than the cues' as the agent. */
const SPEECH_TRACK = 'roomio_audio';
/** The speech track's audio goes out in 20 ms frames. */
const SPEECH_FRAME = TTS_SAMPLE_RATE / 50;
const SPEECH_FRAME_MS = (SPEECH_FRAME * 1000) / TTS_SAMPLE_RATE;
/** The speech track's native queue (the SDK's default); a pause takes back from it what has not played. */
const SPEECH_QUEUE_MS = 1_000;
/**
 * The last frames sent that a pause may take back: the queue's worth, and the one a capture still waits
 * on. Relies on the native source completing a capture only once its buffer is within the queue size.
 */
const SPEECH_REPLAY_FRAMES = SPEECH_QUEUE_MS / SPEECH_FRAME_MS + 1;
/** What the page reads, in the shapes agents-js's AgentSession published them. */
const AGENT_STATE_ATTRIBUTE = 'lk.agent.state';
const TRANSCRIPTION_TOPIC = 'lk.transcription';
/** The `lk.segment_id` of the caller's caption for turn `segment`. */
const captionSegment = (segment: number) => `SG_turn_${segment}`;
/** CALL_COMMAND_WORDS as the worker announces them. */
export const COMMAND_WORDS_JSON = JSON.stringify(CALL_COMMAND_WORDS);
const SEGMENT_ID = 'lk.segment_id';
const TRANSCRIPTION_FINAL = 'lk.transcription_final';
const TRANSCRIBED_TRACK = 'lk.transcribed_track_id';

/** A publication to the room that takes longer than this is waited for no more: the next one goes. */
const OUTBOX_DEADLINE_MS = 5_000;
/** At most this many publications wait; past it the oldest replaceable one (or the oldest) is dropped. */
const OUTBOX_MAX = 64;

/**
 * The page's data and attributes, published one at a time in order. A queued update with the same
 * key (an interim caption of one turn, one attribute) is replaced by the newer one; finals, labels and
 * statuses keep their place. A slow room never ends the call: a publication still pending after
 * OUTBOX_DEADLINE_MS is left to finish on its own while the next goes, and a queue over OUTBOX_MAX
 * drops what a newer update supersedes first.
 */
export class Outbox {
  private readonly queue: Array<{ what: string; key?: string; run: () => Promise<unknown> }> = [];
  private busy = false;

  constructor(
    private readonly log: Pick<Console, 'warn'>,
    private readonly deadlineMs = OUTBOX_DEADLINE_MS,
    private readonly max = OUTBOX_MAX,
  ) {}

  post(what: string, run: () => Promise<unknown>, key?: string): void {
    const queued = key ? this.queue.find((job) => job.key === key) : undefined;
    if (queued) {
      queued.run = run;
      return;
    }
    if (this.queue.length >= this.max) {
      const replaceable = this.queue.findIndex((job) => job.key !== undefined);
      const [dropped] = this.queue.splice(replaceable >= 0 ? replaceable : 0, 1);
      this.log.warn(`voice-mode worker: the room is behind; dropped ${dropped.what}`);
    }
    this.queue.push({ what, key, run });
    void this.next();
  }

  private async next(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    while (this.queue.length) {
      const job = this.queue.shift()!;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<'late'>((resolve) => (timer = setTimeout(() => resolve('late'), this.deadlineMs)));
      // A native call that throws at once is a failed publication, not the job's error.
      const running = (async () => job.run())();
      // A late publication that fails afterwards is only logged.
      running.catch((err: unknown) => this.log.warn(`voice-mode worker: could not publish ${job.what}`, { err }));
      try {
        const result = await Promise.race([running, late]);
        if (result === 'late') this.log.warn(`voice-mode worker: ${job.what} is slow to reach the room; moving on`);
      } catch {
        // Logged above.
      } finally {
        clearTimeout(timer);
      }
    }
    this.busy = false;
  }
}

/** Silero's activationThreshold, which the call's VAD keeps: a window over it has speech in it. */
const VAD_ACTIVATION = 0.5;
/** Silero's window at 16 kHz: audio short of a whole one waits for the next frames before it is analyzed. */
const VAD_WINDOW = 512;
const VAD_WINDOW_MS = (VAD_WINDOW * 1000) / INPUT_SAMPLE_RATE;

/** A VAD stream as CallerInput uses it: Silero's, or a test's. */
export interface VadStream extends AsyncIterable<{
  type: VADEventType;
  samplesIndex: number;
  speechDuration: number;
  silenceDuration: number;
  probability?: number;
}> {
  pushFrame(frame: AudioFrame): void;
  close(): void;
}

/**
 * The caller's microphone into the VAD and the call: every frame counted once, so the VAD's speech
 * positions and the turns' audio positions line up across tracks. When the microphone's track ends
 * (unpublished, unsubscribed, replaced), speech under way ends there, and the next track starts a
 * fresh VAD: an old VAD's events are ignored.
 */
export class CallerInput {
  private position = 0;
  /** `quietFrom`: where its last window with speech ended, or where it started: an earlier track's quiet does not count. */
  private vad?: { stream: VadStream; from: number; speaking: boolean; closed: boolean; quietFrom: number };

  constructor(
    private readonly newVad: () => VadStream,
    private readonly events: Pick<CallVoiceEvents, 'onAudio' | 'onSpeech' | 'onVad' | 'onVadWindow' | 'onClosed'>,
    private readonly log: Pick<Console, 'error'>,
  ) {}

  frame(frame: AudioFrame): void {
    const vad = this.vad ?? this.start();
    vad.stream.pushFrame(frame);
    this.position += frame.samplesPerChannel;
    this.events.onAudio(frame.data);
  }

  get trackStart(): number {
    return this.vad?.from ?? this.position;
  }

  /** The microphone's track ended. */
  ended(): void {
    const vad = this.vad;
    if (!vad) return;
    this.vad = undefined;
    vad.closed = true;
    vad.stream.close();
    if (vad.speaking) this.events.onSpeech(false, this.position);
  }

  close(): void {
    const vad = this.vad;
    this.vad = undefined;
    if (!vad) return;
    vad.closed = true;
    vad.stream.close();
  }

  private start() {
    const vad = {
      stream: this.newVad(),
      from: this.position,
      speaking: false,
      closed: false,
      quietFrom: this.position,
    };
    this.vad = vad;
    void (async () => {
      for await (const ev of vad.stream) {
        if (vad.closed) break;
        if (ev.type === VADEventType.INFERENCE_DONE) {
          // Each window's own result: speech too short to start a turn still breaks the quiet.
          const at = vad.from + ev.samplesIndex;
          if ((ev.probability ?? 0) > VAD_ACTIVATION) vad.quietFrom = at;
          this.events.onVad(at, vad.quietFrom);
          this.events.onVadWindow?.(at, ev.probability ?? 0);
        } else if (ev.type === VADEventType.START_OF_SPEECH) {
          vad.speaking = true;
          this.events.onSpeech(true, vad.from + ev.samplesIndex - samplesOf(ev.speechDuration));
        } else if (ev.type === VADEventType.END_OF_SPEECH) {
          vad.speaking = false;
          this.events.onSpeech(false, vad.from + ev.samplesIndex - samplesOf(ev.silenceDuration));
        }
      }
    })().catch((err: unknown) => {
      if (vad.closed) return;
      this.log.error('voice-mode worker: the VAD stopped', { err });
      this.events.onClosed('vad failed');
    });
    return vad;
  }
}

/** Where a call's spoken lines go: the speech track's audio source, or a test's. */
export interface SpeechSink {
  captureFrame(frame: AudioFrame): Promise<void>;
  waitForPlayout(): Promise<void>;
  /** Drop the audio queued and not played yet (an aborted line). */
  clearQueue(): void;
  /** Milliseconds of audio captured and not played yet. */
  readonly queuedDuration: number;
}

/** How one line went, for a caller that may abort it (`speechOutput().speak`). */
export interface LineOutcome {
  /** Its first audio played. */
  heard: boolean;
  /** No provider could synthesize it, or it failed mid-line. */
  failed: boolean;
  /** Its abort signal fired while it was synthesized or played: the rest of it never went out. */
  cut: boolean;
  /** Audio of it sent to the sink, and how much of that had played when it ended. */
  audioMs: number;
  playedMs: number;
  /** All of it was synthesized: `audioMs` is the whole line. */
  complete: boolean;
}

export interface SpeechOutputOptions {
  meta: Pick<LiveKitJobMetadata, 'tts'>;
  settings: VoiceModeSettings;
  sink: SpeechSink;
  log: Pick<Console, 'info' | 'warn'>;
  /** A line's first audio plays: the agent speaks it. */
  started(text: string): void;
  /** The playing line was paused or goes on. */
  paused?(paused: boolean): void;
  /** A line that played is over. */
  stopped(): void;
  /** What speaks or is queued changed. */
  changed(state: CallVoiceState): void;
  build?: LineSpeechOptions['build'];
}

/** The call's speech: its lines into the speech sink, and the caller's pick of what speaks them. */
export function speechOutput(o: SpeechOutputOptions): Pick<
  CallVoice,
  'say' | 'speak' | 'setSpeechPaused' | 'setSpeechDucked' | 'playedText'
> & {
  selectTts: NonNullable<CallVoice['selectTts']>;
  readonly speech: LineSpeech;
  close(): Promise<void>;
} {
  const read = readTtsChoice(o.meta.tts);
  if ('invalid' in read) {
    o.log.warn('voice-mode worker: the call names no valid speech choice; the default speaks', {
      field: read.invalid,
    });
  }
  const speech = new LineSpeech({
    choice: 'choice' in read ? read.choice : TTS_DEFAULT_CHOICE,
    keys: o.settings.providerKeys,
    log: o.log,
    changed: o.changed,
    ...(o.build ? { build: o.build } : {}),
  });
  const abort = new AbortController();
  let closed = false;
  let hold: Promise<void> | undefined;
  let release: (() => void) | undefined;
  /**
   * The line's last frames sent as synthesized, newest last, each with the gain it started at, and those a
   * pause or a duck took back from the sink to send again.
   */
  let recent: Array<{ pcm: Int16Array; gain: number }> = [];
  let held: Int16Array[] = [];
  let gain = 1;
  let targetGain = 1;
  let rampSamples = 0;
  let playedText = () => '';
  /** The capture in flight, and the sending of what a duck took back: one capture at a time keeps the order. */
  let sending: Promise<void> | undefined;
  let replaying: Promise<void> | undefined;
  let replay = () => {};
  const releasePause = () => {
    hold = undefined;
    release?.();
    release = undefined;
  };
  const send = async (frame: Int16Array) => {
    recent.push({ pcm: frame, gain });
    if (recent.length > SPEECH_REPLAY_FRAMES) recent.shift();
    let out = frame;
    if (gain !== 1 || rampSamples) {
      out = new Int16Array(frame.length);
      for (let i = 0; i < frame.length; i++) {
        if (rampSamples > 0) gain += (targetGain - gain) / rampSamples--;
        out[i] = Math.round(frame[i] * gain);
      }
    }
    sending = o.sink.captureFrame(new AudioFrame(out, TTS_SAMPLE_RATE, 1, SPEECH_FRAME));
    await sending;
  };
  /** What the sink has not played goes back in line, and the gain back to where that audio started. */
  const takeBack = () => {
    // Rounded up: the sink's count is an estimate, and a frame heard twice beats one never heard.
    const unplayed = Math.min(recent.length, Math.ceil(o.sink.queuedDuration / SPEECH_FRAME_MS));
    if (unplayed <= 0) return;
    o.sink.clearQueue();
    const back = recent.splice(recent.length - unplayed);
    gain = back[0].gain;
    held = [...back.map((frame) => frame.pcm), ...held];
  };
  /**
   * One line into the speech sink: streamed as it is synthesized, resolved once it has played. `signal`
   * aborts it: the frame loop stops, the sink's queue is cleared and no tail is flushed. `said` is `say`'s
   * answer, read as the line ends: a close landing after it played does not unsay it.
   */
  const playLine = async (
    text: string,
    ready?: () => Promise<void>,
    signal?: AbortSignal,
  ): Promise<{ outcome: LineOutcome; said: boolean }> => {
    let heard = false;
    let failed = false;
    let complete = false;
    let audioMs = 0;
    let playedMs = 0;
    let rest: Int16Array | undefined;
    const meter = new LineMeter();
    const primary = speech.take();
    /** The frames sent to the speech track, for the reply's recording. */
    const sent: Int16Array[] = [];
    // One resampler and one filter per line: their state runs across the line's frames. The filter
    // is the one of the provider that speaks the line.
    const resample = lineResampler((sampleRate) =>
      o.log.warn('voice-mode worker: speech is not at the track rate; resampling the line', { sampleRate }),
    );
    let filter: ((pcm: Int16Array) => Int16Array) | undefined;
    // The call's close and the caller's signal both end the line, also when either already fired.
    const lineSignal = signal ? AbortSignal.any([abort.signal, signal]) : abort.signal;
    const cut = () => !!signal?.aborted && !closed;
    /** Set by the line's abort, in whichever phase it lands: what had played by then. */
    let cutPlayedMs: number | undefined;
    // The abort silences the line at once, not at the next provider chunk or after the queue drained.
    const playedDuration = () => Math.max(0, audioMs - o.sink.queuedDuration - held.length * SPEECH_FRAME_MS);
    playedText = () => playedPrefix(text, playedDuration(), audioMs, complete);
    const cutNow = () => {
      if (closed || cutPlayedMs !== undefined) return;
      cutPlayedMs = playedDuration();
      o.sink.clearQueue();
    };
    let abortedResolve!: () => void;
    const aborted = new Promise<void>((resolve) => (abortedResolve = resolve));
    const onAbort = () => {
      cutNow();
      held = [];
      releasePause();
      abortedResolve();
    };
    if (lineSignal.aborted) onAbort();
    else lineSignal.addEventListener('abort', onAbort, { once: true });
    const cutResult = () => {
      cutNow();
      return {
        outcome: { heard, failed: false, cut: true, audioMs, playedMs: cutPlayedMs ?? 0, complete },
        said: false,
      };
    };
    /** Waits out a pause, then sends again what it took back, so the line goes on at its next unplayed sample. */
    const resumed = async () => {
      for (;;) {
        while (hold || replaying) await (hold ?? replaying);
        const frame = held.shift();
        if (!frame || lineSignal.aborted) return;
        await send(frame);
      }
    };
    // A duck does not wait for the next synthesized chunk: the sink would be silent until then.
    replay = () => {
      const prior = replaying;
      const run: Promise<void> = (async () => {
        await prior;
        await sending?.catch(() => undefined);
        while (!hold && !lineSignal.aborted) {
          const frame = held.shift();
          if (!frame) return;
          await send(frame);
        }
      })()
        .catch(() => undefined)
        .finally(() => {
          if (replaying === run) replaying = undefined;
        });
      replaying = run;
    };
    /** The sink's playout, again after each pause, until it played out unpaused or the line ended. */
    const drain = async () => {
      for (;;) {
        const playout = o.sink.waitForPlayout();
        if (signal) {
          playout.catch(() => undefined);
          await Promise.race([playout, aborted]);
        } else await playout;
        if (lineSignal.aborted || (!hold && !held.length && !replaying)) return;
        await resumed();
      }
    };
    const capture = async (synthesized: Int16Array) => {
      // Holding the current chunk backpressures the TTS iterator and preserves the next sample.
      await resumed();
      if (lineSignal.aborted) return;
      const frame = filter ? filter(synthesized) : synthesized;
      meter.frame(frame);
      if (o.settings.recordReplies) sent.push(frame);
      audioMs += SPEECH_FRAME_MS;
      await send(frame);
    };
    const play = async (pcm: Int16Array) => {
      let data = pcm;
      if (rest) {
        data = new Int16Array(rest.length + pcm.length);
        data.set(rest);
        data.set(pcm, rest.length);
      }
      let at = 0;
      for (; at + SPEECH_FRAME <= data.length && !lineSignal.aborted; at += SPEECH_FRAME) {
        await capture(data.slice(at, at + SPEECH_FRAME));
      }
      rest = at < data.length ? data.slice(at) : undefined;
    };
    try {
      for await (const audio of speech.speak(text, lineSignal)) {
        if (closed || lineSignal.aborted) break;
        meter.audio();
        filter ??= lineFilter({
          deess: !!o.settings.deess,
          notch: !!o.settings.notch && TTS_REGISTRY[(speech.spokenBy ?? primary).provider].filters.notch,
        });
        const pcm = resample.push(audio);
        if (!heard) {
          await ready?.();
          if (closed || lineSignal.aborted) break;
          heard = true;
          meter.playing();
          o.started(text);
        }
        await play(pcm);
      }
      // What the sink still held never plays; what it already played is the line's delivered part.
      if (cut()) return cutResult();
      complete = !closed;
      if (heard && !closed) await play(resample.flush());
      if (rest && !lineSignal.aborted) {
        const tail = new Int16Array(SPEECH_FRAME);
        tail.set(rest);
        rest = undefined;
        await capture(tail);
      }
      if (heard && !signal?.aborted) await drain();
      // Cut while its last audio drained: the share that played is delivered, not the whole line.
      if (cut()) return cutResult();
      playedMs = audioMs;
      return { outcome: { heard, failed, cut: false, audioMs, playedMs, complete }, said: heard && !closed };
    } catch (err) {
      // An abort that made synthesis throw is a cut, not a failure: the queue is dropped, not drained.
      if (cut()) return cutResult();
      failed = true;
      o.log.warn('voice-mode worker: a line could not be synthesized', {
        err: err instanceof Error ? err.message : err,
      });
      if (heard) await drain().catch(() => undefined);
      if (cut()) return cutResult();
      playedMs = audioMs;
      return { outcome: { heard, failed, cut: false, audioMs, playedMs, complete }, said: false };
    } finally {
      lineSignal.removeEventListener('abort', onAbort);
      gain = targetGain = 1;
      rampSamples = 0;
      playedText = () => '';
      replay = () => {};
      recent = [];
      held = [];
      releasePause();
      resample.close();
      if (heard && !closed) o.stopped();
      const spoken = meter.done({ by: speech.spokenBy, primary, failed, cut: closed || cut() });
      if (spoken) {
        let pcm: Int16Array | undefined;
        if (sent.length) {
          const all = new Int16Array(sent.length * SPEECH_FRAME);
          sent.forEach((frame, i) => all.set(frame, i * SPEECH_FRAME));
          pcm = all;
        }
        o.settings.spoke?.(spoken, pcm);
      }
    }
  };
  const speak = async (text: string, ready?: () => Promise<void>, signal?: AbortSignal): Promise<LineOutcome> =>
    (await playLine(text, ready, signal)).outcome;
  /** A line as the turn-taking rules use it: whether it was heard, all of it synthesized. */
  const say = async (text: string, ready?: () => Promise<void>): Promise<boolean> => (await playLine(text, ready)).said;
  return {
    say,
    speak,
    playedText: () => playedText(),
    setSpeechDucked(ducked) {
      const target = ducked ? 10 ** (JEV_DUCK_DB / 20) : 1;
      if (closed || target === targetGain) return;
      // The sink would play its queue at the old gain: the new one starts at the next unplayed sample.
      takeBack();
      targetGain = target;
      rampSamples = Math.round((TTS_SAMPLE_RATE * (ducked ? JEV_DUCK_ATTACK_MS : JEV_DUCK_RELEASE_MS)) / 1000);
      if (held.length) replay();
    },
    setSpeechPaused(paused) {
      if (closed || paused === !!hold) return;
      if (paused) {
        hold = new Promise<void>((resolve) => (release = resolve));
        // The sink would play its queue on through the pause.
        takeBack();
      } else releasePause();
      o.paused?.(paused);
    },
    selectTts: (tts, gen) => speech.select(tts, gen),
    speech,
    async close() {
      closed = true;
      abort.abort();
      await speech.close();
    },
  };
}

/** How long the call voice attribute goes without names before it says they could not be had. */
export const VOICE_NAMES_WAIT_MS = 2_000;
/** When names that could not be had are asked for again, while the call lasts: each past the catalog's 15 s for a failure. */
export const VOICE_NAMES_RETRY_MS: readonly number[] = [20_000, 60_000, 180_000];

/**
 * The call voice attribute: each state goes out at once, then again with its choices' names when they
 * arrive, or after VOICE_NAMES_WAIT_MS with `lookup_failed` ones (the real ones still follow). Names that
 * could not be had are asked for again at VOICE_NAMES_RETRY_MS. Nothing waits on a lookup, a lookup that
 * finishes after a newer state, or after the call closed, posts nothing, and the same names are not posted twice.
 */
export function voiceAttribute(
  post: (state: CallVoiceState) => void,
  describe?: (choice: TtsChoice) => Promise<ChoiceDetails>,
  waitMs = VOICE_NAMES_WAIT_MS,
  retryMs = VOICE_NAMES_RETRY_MS,
): { publish(state: CallVoiceState, options?: { posted?: boolean }): void; close(): void } {
  // The state's own `gen` cannot tell one from the next: a line taking the pending choice keeps it.
  let revision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  return {
    publish(state, { posted = false } = {}) {
      if (closed) return;
      const current = ++revision;
      clearTimeout(timer);
      clearTimeout(retry);
      if (!posted) post(state);
      if (!describe) return;
      const live = () => !closed && current === revision;
      let lastNamed: string | undefined;
      const postNamed = (active: ChoiceDetails, pending?: ChoiceDetails) => {
        if (!live()) return;
        const named: CallVoiceState = {
          ...state,
          activeDetails: active,
          ...(pending ? { pendingDetails: pending } : {}),
        };
        const json = JSON.stringify(named);
        if (json === lastNamed) return;
        lastNamed = json;
        post(named);
      };
      const failed = (choice: TtsChoice) => choiceDetails(choice, { status: 'lookup_failed' });
      timer = setTimeout(() => postNamed(failed(state.active), state.pending && failed(state.pending)), waitMs);
      const name = (attempt: number) => {
        void Promise.all([describe(state.active), state.pending && describe(state.pending)]).then(
          ([active, pending]) => {
            if (!live()) return;
            clearTimeout(timer);
            postNamed(active, pending);
            const unnamed = active.status === 'lookup_failed' || pending?.status === 'lookup_failed';
            if (unnamed && attempt < retryMs.length) retry = setTimeout(() => name(attempt + 1), retryMs[attempt]);
          },
          () => undefined,
        );
      };
      name(0);
    },
    close() {
      closed = true;
      clearTimeout(timer);
      clearTimeout(retry);
    },
  };
}

async function publishRoomTracks(local: LocalParticipant, log: WorkerLog) {
  // Keep speech on the wire between lines and allow 64 kbps Opus over the SDK's 48 kbps default.
  const speech = await publishAudioTrack(
    local,
    SPEECH_TRACK,
    TTS_SAMPLE_RATE,
    new TrackPublishOptions({
      source: TrackSource.SOURCE_MICROPHONE,
      dtx: false,
      red: true,
      audioEncoding: { maxBitrate: 64_000n },
    }),
    SPEECH_QUEUE_MS,
  );
  // Cues have their own short queue so speech buffering cannot delay them.
  const cue = await publishAudioTrack(
    local,
    CALL_CUE_TRACK,
    CUE_SAMPLE_RATE,
    new TrackPublishOptions({ dtx: false }),
    CUE_QUEUE_MS,
  ).catch((err: unknown) => {
    log.warn('voice-mode worker: could not publish the cue track', { err });
    return undefined;
  });
  return {
    local,
    log,
    speech,
    cue,
    async close() {
      await Promise.all([speech.close(), cue?.close()]);
    },
  };
}

export function callControlAttributes(meta: LiveKitJobMetadata) {
  // The app uses the commands version to negotiate settings even on a host-directed call.
  return {
    [CALL_COMMANDS_ATTRIBUTE]: !meta.jev || (meta.appCall && !meta.meeting) ? CALL_COMMANDS_VERSION : '',
    [CALL_COMMAND_WORDS_ATTRIBUTE]: meta.jev ? '' : COMMAND_WORDS_JSON,
    [CALL_REVIEW_ATTRIBUTE]: meta.jev ? '' : '1',
  };
}

async function roomVoice(
  ctx: JobContext,
  meta: LiveKitJobMetadata,
  settings: VoiceModeSettings,
  events: CallVoiceEvents,
  tracks: Awaited<ReturnType<typeof publishRoomTracks>>,
): Promise<CallVoice> {
  const { local, log, speech } = tracks;
  const userData = ctx.proc.userData as WorkerUserData;
  userData.vad ??= await loadVad();
  const room = ctx.room;
  let closed = false;
  const outbox = new Outbox(log);
  const post = (what: string, job: () => Promise<unknown>, key?: string) => outbox.post(what, job, key);
  const sendJson = (topic: string, value: unknown, what: string) =>
    post(what, () => local.sendText(JSON.stringify(value), { topic }));
  const setAttr = (key: string, value: string, what: string) =>
    post(what, () => local.setAttributes({ [key]: value }), `attribute ${key}`);

  // The caller's microphone, from its first frame: the VAD and the turns count the same samples.
  const vads = userData.vad;
  const input = new CallerInput(() => vads.stream() as unknown as VadStream, events, log);
  let callerTrack: string | undefined;
  let callerAudio: ReadableStreamDefaultReader<AudioFrame> | undefined;
  /** The caller's track ended or was replaced: its reader stops, and speech under way ends. */
  const stopListening = () => {
    void callerAudio?.cancel().catch(() => undefined);
    callerAudio = undefined;
    callerTrack = undefined;
    input.ended();
  };
  const listen = (track: RemoteTrack, publication: RemoteTrackPublication, participant: RemoteParticipant) => {
    if (closed || participant.identity !== meta.callerIdentity || track.kind !== TrackKind.KIND_AUDIO) return;
    if (publication.sid === callerTrack && callerAudio) return;
    stopListening();
    callerTrack = publication.sid;
    const reader = new AudioStream(track, { sampleRate: INPUT_SAMPLE_RATE, numChannels: 1 }).getReader();
    callerAudio = reader;
    void (async () => {
      for (;;) {
        const { done, value: frame } = await reader.read();
        if (closed || callerAudio !== reader) return;
        if (done) return stopListening();
        input.frame(frame);
      }
    })().catch((err: unknown) => {
      log.warn('voice-mode worker: the caller audio stopped', { err });
      if (callerAudio === reader) stopListening();
    });
  };
  const unlisten = (_track: RemoteTrack, publication: RemoteTrackPublication, participant: RemoteParticipant) => {
    if (participant.identity === meta.callerIdentity && publication.sid === callerTrack) stopListening();
  };
  room.on(RoomEvent.TrackSubscribed, listen);
  room.on(RoomEvent.TrackUnsubscribed, unlisten);
  for (const participant of room.remoteParticipants.values()) {
    for (const publication of participant.trackPublications.values()) {
      if (publication.track) listen(publication.track as RemoteTrack, publication, participant);
    }
  }

  serveAppInterrupt(
    meta,
    local.registerRpcMethod.bind(local),
    setAttr,
    () => (!closed && callerTrack ? { sid: callerTrack, from: input.trackStart } : undefined),
    events.onInterrupt,
  );

  let typing = false;
  const voice = voiceAttribute(
    (state) => setAttr(CALL_VOICE_ATTRIBUTE, JSON.stringify(state), 'the call voice'),
    settings.voiceDetails,
  );
  // Each change is logged too: the journal shows what spoke when.
  const publishVoice = (state: CallVoiceState) => {
    log.info('voice-mode.voice', { voice: state });
    voice.publish(state);
  };
  const speaker = speechOutput({
    meta,
    settings,
    sink: speech.source,
    log,
    started: (text) => {
      setAttr(AGENT_STATE_ATTRIBUTE, 'speaking', 'the agent state');
      events.onAgentSpeaking(true);
      // The line's caption, on the agent's speech track, as its audio starts.
      post('a caption', () =>
        local.sendText(text, {
          topic: TRANSCRIPTION_TOPIC,
          attributes: {
            [SEGMENT_ID]: `SG_${randomUUID()}`,
            [TRANSCRIPTION_FINAL]: 'true',
            ...(speech.publication.sid ? { [TRANSCRIBED_TRACK]: speech.publication.sid } : {}),
          },
        }),
      );
    },
    paused: (paused) => setAttr(AGENT_STATE_ATTRIBUTE, paused ? 'listening' : 'speaking', 'the agent state'),
    stopped: () => {
      setAttr(AGENT_STATE_ATTRIBUTE, 'listening', 'the agent state');
      events.onAgentSpeaking(false);
    },
    changed: publishVoice,
  });

  const feed =
    tracks.cue &&
    new CueFeed(tracks.cue.source, (err) => log.warn('voice-mode worker: the cue track stopped', { err }));
  // The first `listening` goes out with the review attributes, from review.serve: a page takes
  // `listening` as the call being live, so what the call offers is known with it.
  return {
    say: speaker.say,
    speak: speaker.speak,
    setSpeechPaused: speaker.setSpeechPaused,
    setSpeechDucked: speaker.setSpeechDucked,
    playedText: speaker.playedText,
    selectTts: speaker.selectTts,
    setThinking: (thinking) => setAttr(CALL_THINKING_ATTRIBUTE, thinking ? '1' : '', 'the thinking state'),
    publishTurn: (status) => sendJson(CALL_TURN_TOPIC, status, 'a turn status'),
    publishDropped: (dropped) => sendJson(CALL_TURN_TOPIC, dropped, 'dropped words'),
    publishUnheard: () =>
      sendJson(CALL_TURN_TOPIC, { unheard: 'agent_speaking' } satisfies CallUnheardSpeech, 'unheard speech'),
    setPending: (value) => setAttr(CALL_PENDING_ATTRIBUTE, value, 'the countdown'),
    caption: (segment, text, final, mark) =>
      post(
        'a caption',
        () =>
          local.sendText(text, {
            topic: TRANSCRIPTION_TOPIC,
            attributes: {
              [SEGMENT_ID]: captionSegment(segment),
              [TRANSCRIPTION_FINAL]: final ? 'true' : 'false',
              ...(callerTrack ? { [TRANSCRIBED_TRACK]: callerTrack } : {}),
              ...(mark
                ? { [CALL_CAPTION_COMMAND_ATTRIBUTE]: mark.command, [CALL_CAPTION_WORDS_ATTRIBUTE]: mark.words }
                : {}),
            },
          }),
        // A newer interim of the turn replaces one still waiting; its final keeps its place.
        final ? undefined : `caption ${segment}`,
      ),
    async playCue(kind, started) {
      await feed?.play(cueFrames(kind), started);
    },
    setTyping(on) {
      typing = on;
      if (!on) return feed?.setBed(undefined);
      loadTypingSound().then(
        (frames) => {
          if (typing && !closed) feed?.setBed(frames);
        },
        (err: unknown) =>
          log.warn('voice-mode worker: no typing sound', { err: err instanceof Error ? err.message : err }),
      );
    },
    publishReply: (info) => sendJson(CALL_REPLY_TOPIC, info, 'a reply label'),
    review: {
      publishReview: (state) => sendJson(CALL_REVIEW_TOPIC, state, 'the review state'),
      serve(handle) {
        for (const op of Object.keys(REVIEW_RPC) as ReviewOp[]) {
          local.registerRpcMethod(REVIEW_RPC[op], (data) => handle(op, data.payload, data.callerIdentity));
        }
        const state = speaker.speech.state;
        log.info('voice-mode.voice', { voice: state });
        // Unkeyed so a subsequent speaking state queues behind the capabilities.
        post('the agent state and the review attributes', () =>
          local.setAttributes({
            [AGENT_STATE_ATTRIBUTE]: 'listening',
            [CALL_PROTOCOL_ATTRIBUTE]: String(LIVEKIT_PROTOCOL_VERSION),
            ...callControlAttributes(meta),
            [CALL_VOICE_ATTRIBUTE]: JSON.stringify(state),
          }),
        );
        // The ids went out with `listening`; their names follow.
        voice.publish(state, { posted: true });
      },
    },
    async close() {
      closed = true;
      voice.close();
      const speechClosed = speaker.close();
      room.off(RoomEvent.TrackSubscribed, listen);
      room.off(RoomEvent.TrackUnsubscribed, unlisten);
      // Each step on its own: a native close that throws, at once or later, skips none of the others.
      const quietly = async (step: () => unknown) => {
        try {
          await step();
        } catch (err) {
          log.warn('voice-mode worker: could not close part of the call', { err });
        }
      };
      await quietly(() => callerAudio?.cancel());
      await quietly(() => input.close());
      feed?.stop();
      await quietly(() => feed?.running);
      await quietly(tracks.close);
      await quietly(() => speechClosed);
    },
  };
}

/** How long a sent turn's `voice-mode.turn` waits for its reply's first audio; then it goes out without it. */
export const TURN_EVENT_WAIT_MS = 300_000;

export interface TurnEventFields {
  facts?: TurnFacts;
  outcome: TurnOutcome;
  reason?: string;
  /** The call's turn number, for a turn that got one. */
  turn?: number;
  /** A review draft's number: the turn was taken in Manual. */
  draft?: number;
  /** When the turn's POST started and when the host answered it, storing it on a 202 (wall clock), and its status. */
  postAt?: number;
  hostAt?: number;
  hostStatus?: number;
}

/**
 * The call's three wide events, for the logs: `voice-mode.turn` once per finished turn, `voice-mode.reply` once
 * per spoken line, `voice-mode.call` once at the end, with the counts. Stage timings count from the
 * caller's speech end; a sent turn's event waits for its reply's first audio (or TURN_EVENT_WAIT_MS,
 * or the call's end). No words of the caller or the agent are in any of them.
 */
export class CallTelemetry {
  private readonly turns: Record<TurnOutcome, number> = { sent: 0, discarded: 0, empty: 0, lost: 0, unaddressed: 0 };
  private readonly lines: Record<SpokenLine['outcome'], number> = { spoken: 0, partial: 0, failed: 0 };
  private readonly awaiting = new Map<
    number,
    { event: Record<string, unknown>; speechEndAt: number; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly startedAt: number;
  private done = false;

  constructor(
    private readonly log: Pick<Console, 'info'>,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.startedAt = now();
  }

  turn(f: TurnEventFields): void {
    this.turns[f.outcome]++;
    const { speechEndAt, ...facts } = f.facts ?? {};
    const event: Record<string, unknown> = {
      ...(f.turn !== undefined ? { turn: f.turn } : {}),
      ...(f.draft !== undefined ? { draft: f.draft } : {}),
      ...facts,
      ...(f.draft !== undefined ? { mode: 'manual' } : {}),
      outcome: f.outcome,
      ...(f.reason ? { reason: f.reason } : {}),
      ...(f.postAt !== undefined && speechEndAt !== undefined ? { postMs: Math.round(f.postAt - speechEndAt) } : {}),
      ...(f.hostAt !== undefined && speechEndAt !== undefined ? { hostMs: Math.round(f.hostAt - speechEndAt) } : {}),
      ...(f.hostStatus !== undefined ? { hostStatus: f.hostStatus } : {}),
    };
    if (f.outcome === 'sent' && f.turn !== undefined && speechEndAt !== undefined && !this.done) {
      const turn = f.turn;
      const timer = setTimeout(() => this.release(turn), TURN_EVENT_WAIT_MS);
      timer.unref?.();
      this.awaiting.set(turn, { event, speechEndAt, timer });
      return;
    }
    this.log.info('voice-mode.turn', event);
  }

  /** The first audio of a reply to `turn` plays. */
  replyStarted(turn: number): void {
    const held = this.awaiting.get(turn);
    if (held) this.release(turn, Math.round(this.now() - held.speechEndAt));
  }

  reply(
    fields: SpokenLine & { reply: number; kind: 'reply' | 'notice'; turn?: number; part?: number; replyId?: string },
  ): void {
    this.lines[fields.outcome]++;
    this.log.info('voice-mode.reply', fields);
  }

  /** The call is over: turns still waiting for a reply go out without it, then `voice-mode.call`. */
  ended(reason: string, fields: Record<string, unknown> = {}): void {
    if (this.done) return;
    this.done = true;
    for (const turn of [...this.awaiting.keys()]) this.release(turn);
    this.log.info('voice-mode.call', {
      reason,
      durationMs: this.now() - this.startedAt,
      turnsSent: this.turns.sent,
      turnsDiscarded: this.turns.discarded,
      turnsEmpty: this.turns.empty,
      turnsLost: this.turns.lost,
      turnsUnaddressed: this.turns.unaddressed,
      repliesSpoken: this.lines.spoken,
      repliesPartial: this.lines.partial,
      repliesFailed: this.lines.failed,
      ...fields,
    });
  }

  private release(turn: number, replyMs?: number): void {
    const held = this.awaiting.get(turn);
    if (!held) return;
    this.awaiting.delete(turn);
    clearTimeout(held.timer);
    this.log.info('voice-mode.turn', { ...held.event, ...(replyMs !== undefined ? { replyMs } : {}) });
  }
}

/**
 * A call's cues: one after another, none while `muted` says so (over the agent's speech, with the
 * page's switch off, once the call ends); the listening cue once; the your-turn cue a moment after
 * the agent's lines, unless `hold` says the turn is not the caller's yet.
 */
export function callCues(o: {
  play(kind: CueKind, started?: () => void): Promise<void> | undefined;
  muted(): boolean;
  readyOn: 'settings' | 'subscribe' | 'both';
  subscribed?: Promise<void>;
  log: Pick<Console, 'info' | 'warn'>;
}) {
  let chain: Promise<void> = Promise.resolve();
  let readyCued = false;
  let hasSettings = false;
  let hasSubscription = false;
  let readyTimer: ReturnType<typeof setTimeout> | undefined;
  let turnTimer: ReturnType<typeof setTimeout> | undefined;
  let turnCuedAt = 0;
  const cue = (kind: CueKind, started?: () => void) => {
    chain = chain
      .then(async () => {
        if (o.muted()) return;
        await o.play(kind, started);
      })
      .catch((err: unknown) => o.log.warn('voice-mode worker: a cue did not play', { err, kind }));
  };
  const ready = (
    trigger: 'subscribe' | 'settings' | 'settings-after-subscribe' | 'subscribe-after-settings' | 'fallback',
  ) => {
    clearTimeout(readyTimer);
    if (readyCued) return;
    readyCued = true;
    cue('listening', () => o.log.info('voice-mode.ready-cue', { trigger, sentAt: new Date().toISOString() }));
  };
  const cancelTurn = () => clearTimeout(turnTimer);
  return {
    cue,
    settings() {
      hasSettings = true;
      if (o.readyOn === 'settings') ready('settings');
      if (o.readyOn === 'both' && hasSubscription) ready('settings-after-subscribe');
    },
    armReady() {
      if (readyCued) return;
      if (o.readyOn !== 'settings') {
        void o.subscribed?.then(() => {
          hasSubscription = true;
          if (o.readyOn === 'subscribe') ready('subscribe');
          else if (hasSettings) ready('subscribe-after-settings');
        });
      }
      readyTimer = setTimeout(() => ready('fallback'), READY_CUE_WAIT_MS);
      readyTimer.unref?.();
    },
    /** Over to the caller; lines that end close together are one hand-over, so one cue. */
    turn(hold: () => boolean) {
      cancelTurn();
      turnTimer = setTimeout(() => {
        if (hold() || Date.now() - turnCuedAt < TURN_CUE_REPEAT_MS) return;
        turnCuedAt = Date.now();
        cue('turn');
      }, TURN_CUE_DELAY_MS);
      turnTimer.unref?.();
    },
    cancelTurn,
    close() {
      readyCued = true;
      clearTimeout(readyTimer);
      cancelTurn();
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The jev loop (`LiveKitJobMetadata.jev`): the worker is the audio part only. No turn state machine,
// no wake word, and of the cues a voice call keeps the listening and your-turn ones and the typing sound
// (a meeting gets speech only): the VAD opens a transcription activity at the caller's speech and closes it
// at its end, every partial and final goes to the host as an utterance with the speech marks, and the
// worker speaks only what the host sends, reporting what became of each line. The host decides the
// rest (`src/modules/meet-jev/`). On a meeting (`meta.meeting`) Recall streams each participant's audio
// to the host, which transcribes it, so the worker transcribes nothing: it reports its VAD marks and
// playback, and the reflex's words come from the host's `words`.
// ---------------------------------------------------------------------------------------------

/**
 * The reflex: this long after the VAD's speech start over a playing line, the line pauses (Jev's own
 * `min_duration`; LiveKit's default is 500 ms). Silero starts speech after about 50 ms of sound and
 * ends it about 550 ms after the sound stops. Jev voice calls judge the overlap during the pause.
 */
export const JEV_BARGE_MS = 300;
// Leave the line audible beneath the caller while Jev decides.
export const JEV_DUCK_DB = -12;
// Lower the line quickly enough to give the caller room without a gain step.
export const JEV_DUCK_ATTACK_MS = 50;
// Restore speech gradually so a backchannel does not cause a sudden jump.
export const JEV_DUCK_RELEASE_MS = 400;
// Bound the wait from the first overlap request to a local word-list decision.
export const JEV_OVERLAP_VERDICT_TIMEOUT_MS = 1500;
/** Silero's window probability that counts as evidence of real speech: STT phantoms on noise stayed under it. */
export const JEV_EVIDENCE_P = 0.95;
/** Evidence windows a whole segment needs to be the caller's words: every real one had 6 or more, word-producing noise 0. */
export const JEV_SPEECH_EVIDENCE_WINDOWS = 3;
/** Evidence windows a partial needs to cut or ask Jev: wordless noise reached 3, the shortest real first partial 6. */
export const JEV_BARGE_EVIDENCE_WINDOWS = 4;
/** Evidence windows a known STT phantom (the whole text) needs, and a partial needs to be shown or sent at all. */
export const JEV_PHANTOM_EVIDENCE_WINDOWS = 10;
/** A `play_ready` the host has not answered (a lost POST) is sent again after this, under a new request id. */
export const JEV_PLAY_READY_RETRY_MS = 2_000;
/**
 * What speech recognition writes on noise and silence, matched against the whole normalized text only. Words a
 * caller really says ("okay", "thank you", "bye") stay off it: they keep the ordinary segment bar.
 */
export const JEV_PHANTOM_PHRASES: ReadonlySet<string> = new Set([
  'you are welcome',
  'youre welcome',
  'you re welcome',
  'thanks for watching',
  'thank you for watching',
  'thanks for watching bye',
  'thank you for watching bye',
  'subtitles by',
  'дякую за перегляд',
  'продолжение следует',
  'спасибо за просмотр',
  'субтитры',
  'you',
]);
/** How far back the VAD's windows are kept: the transcription's pre-roll counts toward a segment's evidence. */
const JEV_VAD_HISTORY_MS = PRE_ROLL_MS + 200;

/** Silero's evidence of real speech in one caller segment, pre-roll included. */
export interface SpeechEvidence {
  /** Windows at or over JEV_EVIDENCE_P. */
  strong: number;
  peak: number;
  /** Windows over Silero's activation, each one VAD window long. */
  voiced: number;
}

const evidenceOf = (utterance: { evidence?: SpeechEvidence }): SpeechEvidence =>
  (utterance.evidence ??= { strong: 0, peak: 0, voiced: 0 });

/** A whole text that is one of JEV_PHANTOM_PHRASES, ignoring case, punctuation and a trailing "subtitles by ..." credit. */
export function isSttPhantom(text: string): boolean {
  const words = text
    .toLowerCase()
    .replace(/[\u2019']/g, '')
    .match(/[\p{L}\p{N}]+/gu);
  if (!words) return false;
  const whole = words.join(' ');
  return JEV_PHANTOM_PHRASES.has(whole) || whole.startsWith('subtitles by ') || whole.startsWith('субтитры ');
}

/**
 * Whether a caller segment's words are real speech by Silero's evidence: `windows` at or over JEV_EVIDENCE_P
 * against `need`, and against JEV_PHANTOM_EVIDENCE_WINDOWS when the whole text is a known STT phantom.
 */
export function heardAsSpeech(text: string, windows: number, need = JEV_SPEECH_EVIDENCE_WINDOWS): boolean {
  return windows >= (isSttPhantom(text) ? Math.max(need, JEV_PHANTOM_EVIDENCE_WINDOWS) : need);
}

/** Quiet this long after a pausing speech, with no words of it, resumes the line (`false_interruption_timeout`). */
export const JEV_FALSE_INTERRUPTION_TIMEOUT_MS = 2_000;
/**
 * A pause this long with no words resumes the line even though the caller's sound goes on: music or
 * steady noise would otherwise hold it forever, and a person who means to talk has words by then.
 */
export const JEV_MAX_PAUSE_MS = 10_000;
/**
 * How far the host's `words` (a meeting's) may miss the worker's VAD: the host's partial and the local
 * speech marks run on separate clocks and transports, so the words of one speech can land just before
 * its speech-on or just after its speech-off.
 */
export const JEV_WORDS_WINDOW_MS = 1_500;
const JEV_APP_SPEECH_MS = 1_000;
const JEV_APP_CUT_TOLERANCE_MS = 300;
/** Events kept for the host while it cannot be reached; past it the oldest partials go, with a log line. */
const JEV_REPORT_BACKLOG = 4 * MAX_JEV_EVENTS_PER_POST;
/** A POST body's bytes besides its events (`callId`, the keys), kept out of MAX_JEV_POST_BYTES. */
const JEV_POST_ENVELOPE_BYTES = 1024;
/** Speech at about this rate, to place a cut in a line whose audio was still being synthesized. */
const JEV_SPEECH_CHARS_PER_SECOND = 14;

/** The words of `text` that fit in its first `share` (0-1), cut at a word boundary. */
export function deliveredText(text: string, share: number): string {
  if (share >= 1) return text;
  if (!(share > 0)) return '';
  const cut = Math.round(text.length * share);
  let out = '';
  for (const word of text.matchAll(/\S+/g)) {
    const end = word.index + word[0].length;
    if (end > cut) break;
    out = text.slice(0, end);
  }
  return out;
}

/** Letters and digits only, lower case: "Yeah." and "yeah" are the same words. */
const spokenKey = (text: string): string => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(' ');

const startsWithWords = (text: string, prefix: string): boolean =>
  !!prefix && (text === prefix || text.startsWith(`${prefix} `));

function playedPrefix(text: string, playedMs: number, audioMs: number, complete: boolean): string {
  const totalMs = complete ? audioMs : Math.max(audioMs, (text.length * 1000) / JEV_SPEECH_CHARS_PER_SECOND);
  return totalMs > 0 ? deliveredText(text, Math.min(playedMs, audioMs) / totalMs) : '';
}

const isPartial = (e: JevWorkerEvent): e is Extract<JevWorkerEvent, { type: 'utterance' }> =>
  e.type === 'utterance' && !e.final;

const JEV_POST_ATTEMPTS = 3;
const JEV_POST_RETRY_BASE_MS = 100;

/**
 * The worker's events to the host's `agent/jev`, in order: what piles up while one POST is in flight
 * goes in the next, MAX_JEV_EVENTS_PER_POST and MAX_JEV_POST_BYTES at a time. A queued partial is
 * replaced by its utterance's next one. A host that cannot be reached, or refuses a batch, loses that
 * batch with a log line: after JEV_POST_ATTEMPTS tries for a settings change, and for finals reported while
 * `retryFinals` holds (a refusal other than 429 or 5xx is not tried again); after one try for the rest. Audio never waits on it. A backlog sheds partials only:
 * speech marks, finals and playback are what the host decides on.
 */
export class JevReporter {
  /** Finals reported meanwhile are dictation: each is worth a retry, and the host ignores one it already has. */
  retryFinals: () => boolean = () => false;
  private readonly queue: JevWorkerEvent[] = [];
  private readonly retriedFinals = new WeakSet<JevWorkerEvent>();
  private inFlight?: Promise<void>;
  private readonly settingsAcks = new Map<JevWorkerEvent, (accepted: boolean) => void>();
  private shed = 0;
  private overBacklog = 0;

  constructor(
    private readonly post: (events: JevWorkerEvent[]) => Promise<Response>,
    private readonly log: Pick<Console, 'warn'>,
    private readonly perPost = MAX_JEV_EVENTS_PER_POST,
    private readonly backlog = JEV_REPORT_BACKLOG,
    private readonly maxBytes = MAX_JEV_POST_BYTES,
  ) {}

  setListening(on: boolean): Promise<boolean> {
    const event: JevWorkerEvent = { type: 'listen', on, at: Date.now() };
    return new Promise((resolve) => {
      this.settingsAcks.set(event, resolve);
      this.report(event);
    });
  }

  report(event: JevWorkerEvent): void {
    if (event.type === 'utterance' && event.final && this.retryFinals()) this.retriedFinals.add(event);
    if (isPartial(event)) {
      // The newer partial goes at the end, so the queue stays in the order things were heard.
      const stale = this.queue.findIndex((e) => isPartial(e) && e.uttId === event.uttId);
      if (stale >= 0) this.queue.splice(stale, 1);
    }
    this.queue.push(event);
    if (this.queue.length > this.backlog) {
      const oldest = this.queue.findIndex(isPartial);
      if (oldest >= 0) {
        this.queue.splice(oldest, 1);
        if (this.shed++ === 0)
          this.log.warn('voice-mode worker: the host is behind on jev events; dropping the oldest partials');
      } else if (this.overBacklog++ === 0) {
        this.log.warn('voice-mode worker: the host is behind on jev events; keeping them all, none is a partial', {
          queued: this.queue.length,
        });
      }
    }
    this.startFlush();
  }

  private startFlush(): void {
    this.inFlight ??= this.flush().finally(() => {
      this.inFlight = undefined;
      // A report can land after flush sees an empty queue but before this promise settles.
      if (this.queue.length) this.startFlush();
    });
  }

  /** Settles once everything reported so far went out or was dropped. */
  async drain(): Promise<void> {
    while (this.inFlight) await this.inFlight;
  }

  /** A retried POST carries a settings change alone, or retried finals only, so a replay cannot repeat speech. */
  private retryKind(event: JevWorkerEvent): 'listen' | 'final' | null {
    return event.type === 'listen' ? 'listen' : this.retriedFinals.has(event) ? 'final' : null;
  }

  /** The next POST's events: within the count and the body size; one too big for any POST is dropped. */
  private nextBatch(): JevWorkerEvent[] {
    const batch: JevWorkerEvent[] = [];
    let bytes = JEV_POST_ENVELOPE_BYTES;
    while (this.queue.length && batch.length < this.perPost) {
      if (batch.length && this.retryKind(this.queue[0]) !== this.retryKind(batch[0])) break;
      const size = Buffer.byteLength(JSON.stringify(this.queue[0])) + 1;
      if (JEV_POST_ENVELOPE_BYTES + size > this.maxBytes) {
        const event = this.queue.shift()!;
        this.log.warn('voice-mode worker: a jev event is too big for the host; dropped', {
          type: event.type,
          bytes: size,
        });
        continue;
      }
      if (bytes + size > this.maxBytes) break;
      bytes += size;
      const event = this.queue.shift()!;
      batch.push(event);
      if (event.type === 'listen') break;
    }
    return batch;
  }

  private async flush(): Promise<void> {
    while (this.queue.length) {
      const batch = this.nextBatch();
      if (!batch.length) continue;
      const attempts = this.retryKind(batch[0]) ? JEV_POST_ATTEMPTS : 1;
      let accepted = false;
      let retryable = true;
      for (let attempt = 0; attempt < attempts && !accepted && retryable; attempt++) {
        if (attempt) await pause(JEV_POST_RETRY_BASE_MS * 2 ** (attempt - 1));
        try {
          const res = await this.post(batch);
          accepted = res.ok;
          // A refusal (the call is gone, a bad body) stands: only an unreachable or overloaded host is tried again.
          retryable = res.status >= 500 || res.status === 429;
          void res.body?.cancel().catch(() => undefined);
          if (!accepted)
            this.log.warn('voice-mode worker: the host refused jev events', {
              status: res.status,
              events: batch.length,
            });
        } catch (err) {
          this.log.warn('voice-mode worker: could not reach the host with jev events', { err, events: batch.length });
        }
      }
      for (const event of batch) {
        this.settingsAcks.get(event)?.(accepted);
        this.settingsAcks.delete(event);
      }
    }
  }
}

interface CallerMic {
  sid: string;
  from: number;
}

interface AppInterrupt {
  heard: string;
  cutAtMs: number;
  micMs: number;
  playedMs: number | null;
}

type AppInterruptReply = { ok: true } | { ok: false; reason: string };

export function serveAppInterrupt(
  meta: LiveKitJobMetadata,
  register: LocalParticipant['registerRpcMethod'],
  attribute: (key: string, value: string, what: string) => void,
  callerTrack: () => CallerMic | undefined,
  interrupt: CallVoiceEvents['onInterrupt'],
): void {
  if (!meta.appCall || !meta.jev || meta.jevOverlapVerdict || meta.jevDuck || meta.meeting || !interrupt) return;
  register(CALL_INTERRUPT, async ({ payload, callerIdentity }) => {
    if (callerIdentity !== meta.callerIdentity) return JSON.stringify({ ok: false, reason: 'unknown caller' });
    let req: Partial<AppInterrupt> | null;
    try {
      req = JSON.parse(payload);
    } catch {
      req = null;
    }
    const ms = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
    if (
      !req ||
      typeof req.heard !== 'string' ||
      Buffer.byteLength(req.heard) > MAX_TURN_TEXT_BYTES ||
      !ms(req.cutAtMs) ||
      !ms(req.micMs) ||
      !(req.playedMs === null || ms(req.playedMs))
    ) {
      return JSON.stringify({ ok: false, reason: 'invalid payload' });
    }
    return JSON.stringify(
      interrupt(
        { heard: req.heard.trim(), cutAtMs: req.cutAtMs, micMs: req.micMs, playedMs: req.playedMs },
        callerTrack(),
      ),
    );
  });
  attribute(CALL_INTERRUPT, '1', 'the app interrupt capability');
}

export interface JevLoopDeps {
  /** Explicit release keeps even wordless transcription boundaries in the host draft. */
  listening?(): boolean;
  confirmPlayout: boolean;
  /** None on a meeting: the host transcribes each participant, and the reflex has its `words`. */
  transcriber?: Transcription;
  appCall?: boolean;
  /** One line into the room; `ready` is awaited before its first audio, `signal` aborts its playout. */
  speak(text: string, ready: () => Promise<void>, signal: AbortSignal, replyId: string): Promise<LineOutcome>;
  /** Holds the playing line where it is, or lets it go on from there. */
  setSpeechPaused(paused: boolean): void;
  setSpeechDucked?(ducked: boolean): void;
  overlapPlayedText?(): string;
  /** The VAD's windows reach `onVadWindow`: the caller's words need Silero's evidence of real speech. */
  speechEvidence?: boolean;
  /** One event for the host, in order. */
  report(event: JevWorkerEvent): void;
  /** The caller's caption for the utterance numbered `segment`. */
  caption?(segment: number, text: string, final: boolean): void;
  /** An utterance's audio and what it was heard as, for its recording; `reason` (`stt`, `noise`) when no words came of it. */
  recorded?(segment: number, audio: TurnAudio, transcript: string, reason?: string): void;
  log: Pick<Console, 'info' | 'warn'>;
  now?: () => number;
}

interface JevUtterance {
  /** This activity belonged to an explicit draft, even if the caller toggled off before its final. */
  listened?: boolean;
  /** Words over a paused line, held from the host's turn decisions while the pause judges them. */
  contextOnly?: boolean;
  final?: boolean;
  /** The words (`spokenKey`) a pause decided not to cut on: a final that says only these stays context. */
  keptText?: string;
  /** Cut for these words: the pump releases them once the line's cut is reported. */
  releasing?: boolean;
  evidence?: SpeechEvidence;
  /** Its latest partial went to the host and the captions (it had the evidence). */
  shown?: boolean;
  /** Its final had no evidence of real speech: never a turn, a caption or a cut. */
  noise?: boolean;
  phoneWords?: string;
  needsPhoneFinal?: boolean;
  /** An empty final went to the host for it. */
  settled?: boolean;
  uttId: string;
  segment: number;
  /** The partial text so far. */
  text: string;
  /** The partial so far takes the turn (`takesTurn`): the reflex's text confirmation. */
  worded: boolean;
}

interface JevPlayout {
  releaseTurn?: JevUtterance;
  phonePlayedMs?: number;
  replyId: string;
  text: string;
  abort: AbortController;
  /** Its first audio played (`started` reported). */
  started: boolean;
}

/**
 * The jev call over the audio primitives. Input: the caller's speech (the VAD) opens one transcription
 * activity, with the pre-roll, and its end closes it; the activity's partials and its final go to the
 * host under one `uttId`, with `speech` marks. Audio reaches the transcription while the agent speaks
 * too. Output: the host's replies, spoken in order, each starting only when the caller is not speaking
 * (no cap on the wait), and reported `started`, `completed`, `cut_off` (the reflex or the host's `stop`,
 * with the words that got out) or `failed`. A failed synthesis is reported, never spoken about.
 */
export class JevLoop {
  private readonly now: () => number;
  private readonly ring = new AudioRing();
  private utterance?: JevUtterance;
  private segments = 0;
  private speaking = false;
  private speechSince = 0;
  /** The host said a participant's words arrived during this speech. */
  private wordsHeard = false;
  /** When the host's last `words` came while no speech was on and none had just ended: the next speech's. */
  private earlyWordsAt?: number;
  /** The line that had started playing when this speech began: the one it talks over. */
  private speechOver?: JevPlayout;
  /** The speech that ended last: `words` landing soon after it are its own. */
  private lastSpeech?: {
    endedAt: number;
    endSample: number;
    utterance?: JevUtterance;
    over?: JevPlayout;
    /** When the line it paused went on: host `words` within JEV_WORDS_WINDOW_MS of it are its late ones. */
    resumedAt?: number;
  };
  /** The line the reflex paused, until words cut it or quiet (or JEV_MAX_PAUSE_MS) resumes it. */
  private pause?: { line: JevPlayout; since: number };
  /** The paused line's judgement of one utterance: its requests by id, the latest, and the shared deadline. */
  private overlap?: {
    utterance: JevUtterance;
    pending: Map<string, string>;
    latestId?: string;
    retryAfter?: string;
    keepTalking?: boolean;
    timer?: ReturnType<typeof setTimeout>;
    askedAt?: number;
    /** The last decision short of a cut: for which words, and whether it lets the line go on. */
    kept?: { text: string; keepTalking: boolean };
    /** Words held back from Jev until they have the evidence of real speech. */
    blocked?: string;
  };
  /** The VAD's recent windows, for a new speech's pre-roll evidence. */
  private readonly vadWindows: Array<{ at: number; p: number }> = [];
  private resumeTimer?: ReturnType<typeof setTimeout>;
  private maxPauseTimer?: ReturnType<typeof setTimeout>;
  /** This speech's pause ran out at JEV_MAX_PAUSE_MS: it does not pause the line again. */
  private pauseSpent = false;
  private lastAppCut?: { track: string; at: number };
  private appSpeechTimer?: ReturnType<typeof setTimeout>;
  private bargeTimer?: ReturnType<typeof setTimeout>;
  private readonly queue: JevPlayout[] = [];
  private playing?: JevPlayout;
  private pumping = false;
  private playRequest?: { id: string; allowed: boolean };
  private readonly wakers = new Set<() => void>();
  private readonly capture?: TurnCapture;
  private closed = false;
  private readonly finalizing = new Map<JevUtterance, Promise<void>>();

  constructor(private readonly deps: JevLoopDeps) {
    this.now = deps.now ?? (() => Date.now());
    if (deps.recorded && deps.transcriber) this.capture = new TurnCapture(this.now);
  }

  /** The caller's audio, every frame: kept for the pre-roll, and the open activity's. */
  audio(pcm: Int16Array): void {
    if (!this.deps.transcriber) return;
    this.ring.push(pcm);
    if (!this.utterance) return;
    this.deps.transcriber.push(pcm);
    this.capture?.push(pcm);
  }

  /** The VAD: the caller's speech started or ended at stream position `at`. */
  onSpeech(speaking: boolean, at: number, preRollFloor = 0): void {
    clearTimeout(this.appSpeechTimer);
    if (this.closed || speaking === this.speaking) return;
    if (!speaking) this.reflex();
    clearTimeout(this.resumeTimer);
    this.speaking = speaking;
    const transcriber = this.deps.transcriber;
    if (speaking) {
      this.playRequest = undefined;
      if (transcriber) this.utterance = { uttId: randomUUID(), segment: ++this.segments, text: '', worded: false };
    }
    this.deps.report({
      type: 'speech',
      on: speaking,
      ...(speaking && this.utterance ? { uttId: this.utterance.uttId } : {}),
      at: this.now(),
    });
    if (speaking) {
      this.speechSince = this.now();
      this.wordsHeard = this.earlyWordsAt !== undefined && this.speechSince - this.earlyWordsAt <= JEV_WORDS_WINDOW_MS;
      this.earlyWordsAt = undefined;
      this.lastSpeech = undefined;
      this.pauseSpent = false;
      this.speechOver = this.playing?.started ? this.playing : undefined;
      if (transcriber) {
        const preRoll = this.ring.since(Math.max(preRollFloor, at - samplesOf(PRE_ROLL_MS)));
        transcriber.begin(preRoll);
        this.capture?.start(preRoll);
        // The next activity's socket, set up while this one runs: no connect latency at the next speech.
        void transcriber.prepare();

        // The pre-roll's windows count toward the speech's evidence, as its audio goes to the transcription.
        const opened = this.utterance;
        const from = Math.max(preRollFloor, at - samplesOf(PRE_ROLL_MS));
        if (opened) for (const w of this.vadWindows) if (w.at > from) this.countWindow(opened, w.p);
      }
      if (this.pause && this.deps.overlapPlayedText) this.reflex();
      clearTimeout(this.bargeTimer);
      this.bargeTimer = setTimeout(() => this.reflex(), JEV_BARGE_MS);
      this.bargeTimer.unref?.();
      return;
    }
    clearTimeout(this.bargeTimer);
    const utterance = this.utterance;
    this.utterance = undefined;
    const endedAt = this.now();
    const beforePlayback = !this.speechOver;
    this.lastSpeech = {
      endedAt,
      endSample: at,
      utterance,
      ...(this.speechOver ? { over: this.speechOver } : {}),
    };
    const pause = this.pause;
    this.resumeIfKept();
    if (pause && pause === this.pause && !pause.line.abort.signal.aborted) {
      this.resumeTimer = setTimeout(() => {
        if (pause !== this.pause || this.speaking) return;
        this.decideNow('quiet');
        if (pause === this.pause) this.resume('quiet');
      }, JEV_FALSE_INTERRUPTION_TIMEOUT_MS);
      this.resumeTimer.unref?.();
    }
    // The line this speech paused: its words take the turn from it even after it went on.
    const pausedLine = pause?.line ?? (this.pauseSpent ? this.speechOver : undefined);
    this.speechOver = undefined;
    this.wake();
    const audio = this.capture?.take(endedAt - this.speechSince);
    if (!utterance || !transcriber) return;
    utterance.listened ||= this.deps.listening?.();
    const listening = () => utterance.listened || this.deps.listening?.();
    // Too little evidence for any text to pass the gate: the host need not wait for the transcription.
    if (this.deps.speechEvidence && !utterance.phoneWords && evidenceOf(utterance).strong < JEV_SPEECH_EVIDENCE_WINDOWS)
      this.settleEmpty(utterance);
    const finalizing = transcriber
      .end()
      .then(
        (heard) => {
          const text = turnText(heard).text || (utterance.phoneWords ? utterance.text || utterance.phoneWords : '');
          if (!text && !utterance.text) {
            this.settleEmpty(utterance);
            utterance.needsPhoneFinal = true;
            if (audio) {
              const reason = heard.failed || audio.speechMs >= MIN_LOST_SPEECH_MS ? 'stt' : 'noise';
              this.deps.recorded?.(utterance.segment, audio, '', reason);
            }
            return;
          }
          if (!this.heardSpeech(utterance, text || utterance.text)) {
            if (audio) this.deps.recorded?.(utterance.segment, audio, text || utterance.text, 'noise');
            this.ignoreNoise(utterance, text || utterance.text);
            return;
          }
          // Recorded even when the call ended first: the last words before a hang-up are worth keeping.
          if (audio) this.deps.recorded?.(utterance.segment, audio, text || utterance.text);
          this.finishUtterance(utterance, text || (listening() ? utterance.text : ''));
          if (
            !utterance.contextOnly &&
            pausedLine &&
            this.playing === pausedLine &&
            !pausedLine.abort.signal.aborted &&
            takesTurn(text)
          ) {
            this.deps.log.info('voice-mode worker: the words of the speech that paused the line came; it is cut', {
              replyId: pausedLine.replyId,
            });
            this.cutSpeech(pausedLine);
          }
        },
        (err: unknown) => {
          this.deps.log.warn('voice-mode worker: an utterance has no final', { err });
          if (audio) this.deps.recorded?.(utterance.segment, audio, utterance.text, 'stt');
          if (utterance.text && !this.heardSpeech(utterance, utterance.text)) {
            this.ignoreNoise(utterance, utterance.text);
            return;
          }
          if (!utterance.phoneWords) {
            if (!utterance.text) this.settleEmpty(utterance);
            else if (beforePlayback || listening()) this.finishUtterance(utterance, utterance.text);
          }
          utterance.needsPhoneFinal = true;
          // No final will come: a keep on its partial is its last word.
          if (utterance.contextOnly) {
            utterance.final = true;
            this.resumeIfKept();
          }
          if (utterance.phoneWords) this.finishUtterance(utterance, utterance.text || utterance.phoneWords);
        },
      )
      .catch((err: unknown) =>
        this.deps.log.warn('voice-mode worker: an utterance final could not be handled', { err }),
      )
      .finally(() => this.finalizing.delete(utterance));
    this.finalizing.set(utterance, finalizing);
  }

  /** The open activity's whole text so far. */
  onInterim(text: string): void {
    const utterance = this.utterance;
    if (!utterance || text === utterance.text) return;
    if (this.deps.overlapPlayedText) this.reflex();
    utterance.text = text;
    utterance.worded = takesTurn(text);
    this.showPartial(utterance);
    if (this.overlap?.utterance === utterance) this.checkOverlap(utterance);
    else if (utterance.worded) this.reflex();
  }

  /** One VAD window's speech probability: kept for the next speech's pre-roll, and counted for the open one. */
  onVadWindow(at: number, probability: number): void {
    if (this.closed || !this.deps.speechEvidence) return;
    this.vadWindows.push({ at, p: probability });
    while (this.vadWindows.length && this.vadWindows[0].at <= at - samplesOf(JEV_VAD_HISTORY_MS))
      this.vadWindows.shift();
    const utterance = this.utterance;
    if (!utterance) return;
    const before = evidenceOf(utterance).strong;
    this.countWindow(utterance, probability);
    const now = evidenceOf(utterance).strong;
    // Words held for want of evidence act once it arrives: a real interruption is delayed, never lost.
    if (now !== before && (now === JEV_BARGE_EVIDENCE_WINDOWS || now === JEV_PHANTOM_EVIDENCE_WINDOWS))
      this.evidenceArrived(utterance);
  }

  private countWindow(utterance: JevUtterance, p: number): void {
    const e = evidenceOf(utterance);
    e.peak = Math.max(e.peak, p);
    if (p > VAD_ACTIVATION) e.voiced++;
    if (p >= JEV_EVIDENCE_P) e.strong++;
  }

  private evidenceArrived(utterance: JevUtterance): void {
    if (!utterance.text) return;
    if (!utterance.shown) this.showPartial(utterance);
    const overlap = this.overlap;
    if (overlap?.utterance === utterance) {
      if (overlap.blocked !== undefined && overlap.blocked === utterance.text.trim()) this.checkOverlap(utterance);
    } else if (utterance.worded) this.reflex();
  }

  /**
   * Without the gate every text counts; with it, a whole segment needs `need` windows of evidence. Words the
   * phone heard (its interrupt) come with its own VAD's say-so and no windows here.
   */
  private heardSpeech(utterance: JevUtterance, text: string, need = JEV_SPEECH_EVIDENCE_WINDOWS): boolean {
    if (!this.deps.speechEvidence || utterance.phoneWords) return true;
    const { strong, voiced } = evidenceOf(utterance);
    // As on a plain call, a lone command under SPEECH_FLOOR_MS of speech is the transcription's echo of its vocabulary.
    if (matchCommand(text)?.rest === '' && voiced * VAD_WINDOW_MS < SPEECH_FLOOR_MS) return false;
    return heardAsSpeech(text, strong, need);
  }

  /** What a barge-in may act on: a partial needs more evidence than a final. */
  private bargeHeard(utterance: JevUtterance): boolean {
    const need = utterance.final ? JEV_SPEECH_EVIDENCE_WINDOWS : JEV_BARGE_EVIDENCE_WINDOWS;
    return this.heardSpeech(utterance, utterance.text, need);
  }

  /**
   * The latest partial to the host and the captions, once it has the phantom bar's evidence: by then any final
   * passes too, so nothing shown ever needs taking back (the clients drop an empty caption, not a shown one).
   */
  private showPartial(utterance: JevUtterance): void {
    utterance.shown = this.heardSpeech(utterance, utterance.text, JEV_PHANTOM_EVIDENCE_WINDOWS);
    if (!utterance.shown) return;
    this.reportTranscript(utterance, utterance.text, false);
    this.deps.caption?.(utterance.segment, utterance.text, false);
  }

  /** A segment whose words had no evidence of real speech: logged for tuning, and otherwise a wordless sound. */
  private ignoreNoise(utterance: JevUtterance, text: string): void {
    utterance.noise = true;
    utterance.needsPhoneFinal = true;
    // Settle the host's placeholder even if the local overlap still holds unverified words.
    this.settleEmpty(utterance);
    const { strong, peak, voiced } = evidenceOf(utterance);
    this.deps.log.info('voice-mode worker: noise segment ignored', {
      text,
      peak: Math.round(peak * 1000) / 1000,
      windows: strong,
      voicedMs: voiced * VAD_WINDOW_MS,
    });
    const overlap = this.overlap;
    if (overlap?.utterance !== utterance) return;
    clearTimeout(overlap.timer);
    overlap.timer = overlap.latestId = overlap.retryAfter = undefined;
    overlap.pending.clear();
    overlap.keepTalking = false;
  }

  /** An empty final ends the host's wait for this activity's words: a held answer is not kept behind a noise. */
  private settleEmpty(utterance: JevUtterance): void {
    if (utterance.settled || this.closed) return;
    utterance.settled = true;
    this.deps.report({ type: 'utterance', uttId: utterance.uttId, text: '', final: true, at: this.now() });
  }

  /** The host's `words`: a participant's words arrived (the reflex's confirmation where the worker has no transcript). */
  onWords(): void {
    if (this.closed || this.deps.overlapPlayedText) return;
    if (this.speaking) {
      this.wordsHeard = true;
      this.reflex();
      return;
    }
    if (this.pause) {
      if (!this.pause.line.abort.signal.aborted) this.cutSpeech(this.pause.line);
      return;
    }
    const last = this.lastSpeech;
    const at = this.now();
    const line = this.playing;
    // Late words of the speech whose pause just ran out: it took the turn after all.
    if (last?.resumedAt !== undefined && at - last.resumedAt <= JEV_WORDS_WINDOW_MS && line && last.over === line) {
      if (!line.abort.signal.aborted) this.cutSpeech(line);
      return;
    }
    if (!last || at - last.endedAt > JEV_WORDS_WINDOW_MS) this.earlyWordsAt = at;
  }

  /** The room: the agent's audio started or stopped playing. */
  onAgentSpeaking(speaking: boolean): void {
    const line = this.playing;
    if (!speaking || !line || line.started) return;
    line.started = true;
    this.deps.report({ type: 'playback', replyId: line.replyId, state: 'started', at: this.now() });
  }

  /** A reply from the host: queued, spoken once the lines before it played and the caller is quiet. */
  onReply(replyId: string, text: string): void {
    if (this.closed) return;
    const full = speakableText(text);
    if (!full) {
      this.deps.log.warn('voice-mode worker: a reply has nothing to say', { replyId });
      this.deps.report({ type: 'playback', replyId, state: 'failed', at: this.now() });
      return;
    }
    this.queue.push({ replyId, text: full, abort: new AbortController(), started: false });
    this.pump();
  }

  onInterrupt(request: AppInterrupt, track: CallerMic | undefined): AppInterruptReply {
    if (this.closed) return { ok: false, reason: 'call closed' };
    if (!this.deps.appCall) return { ok: false, reason: 'interrupt unavailable' };
    if (!track) return { ok: false, reason: 'no caller microphone' };
    const last = this.lastAppCut;
    if (last?.track === track.sid && request.cutAtMs <= last.at) return { ok: true };

    const ended = this.lastSpeech;
    const floor = Math.max(track.from, ended?.endSample ?? 0);
    const now = this.ring.position;
    const at = Math.min(now, Math.max(floor, now - samplesOf(request.micMs - request.cutAtMs)));
    const afterSpeech =
      ended?.over &&
      ended.endSample > track.from &&
      at <= ended.endSample + samplesOf(JEV_APP_CUT_TOLERANCE_MS) &&
      this.now() - ended.endedAt <= JEV_WORDS_WINDOW_MS;
    const line = afterSpeech ? ended.over : (this.speechOver ?? this.playing);
    if (!line?.started || (line !== this.playing && !line.abort.signal.aborted))
      return { ok: false, reason: 'no active utterance' };
    this.lastAppCut = { track: track.sid, at: request.cutAtMs };
    line.phonePlayedMs = request.playedMs ?? undefined;
    if (!line.abort.signal.aborted) this.cutSpeech(line);
    if (afterSpeech) {
      if (request.heard && ended.utterance) {
        ended.utterance.phoneWords = request.heard;
        if (ended.utterance.needsPhoneFinal) this.finishUtterance(ended.utterance, request.heard);
      }
      return { ok: true };
    }

    if (!this.speaking) {
      this.onSpeech(true, at, floor);
      // Local VAD takes over when it detects the same speech. A phone-only turn still needs an end.
      this.appSpeechTimer = setTimeout(() => this.onSpeech(false, this.ring.position), JEV_APP_SPEECH_MS);
      this.appSpeechTimer.unref?.();
    }
    if (request.heard && this.utterance) {
      this.utterance.phoneWords = request.heard;
      if (!this.utterance.text) this.onInterim(request.heard);
    }
    return { ok: true };
  }

  /** The host's `stop`: the line playing is cut, and every queued one is dropped (reported `cut_off` with nothing delivered). */
  onStop(): void {
    this.deps.log.info('voice-mode worker: the host stopped the agent', {
      playing: !!this.playing,
      queued: this.queue.length,
    });
    this.dropQueue();
    this.playing?.abort.abort();
  }

  /**
   * The host's `revoke`: the line, superseded before it was heard, never plays. Queued, it is dropped;
   * taken but its first audio not out (synthesizing, or waiting for the caller's quiet), it is aborted,
   * which the speech output checks right before that audio. Either way it is reported `cut_off` with
   * nothing delivered. A line already heard plays on, unless the reflex paused it, which cuts it: the host
   * revokes only lines it has not seen start, so this is a revoke that crossed the line's `started`.
   */
  onRevoke(replyId: string): void {
    if (this.closed) return;
    const queued = this.queue.findIndex((line) => line.replyId === replyId);
    if (queued >= 0) {
      this.queue.splice(queued, 1);
      this.deps.log.info('voice-mode worker: the host revoked a queued line', { replyId });
      this.deps.report({ type: 'playback', replyId, state: 'cut_off', delivered: '', at: this.now() });
      return;
    }
    const line = this.playing;
    if (line?.replyId !== replyId) return;
    if (this.paused && this.pause?.line === line) {
      this.deps.log.info('voice-mode worker: the host revoked a paused line; it is cut', { replyId });
      line.abort.abort();
      return;
    }
    if (line.started) {
      this.deps.log.info('voice-mode worker: the host revoked a line already playing; it plays on', { replyId });
      return;
    }
    this.deps.log.info('voice-mode worker: the host revoked a line before its first audio', { replyId });
    line.abort.abort();
  }

  get paused(): boolean {
    return !!this.pause && !this.deps.setSpeechDucked;
  }

  get callerSpeaking(): boolean {
    return this.speaking;
  }

  /** A line is queued or playing. */
  get busy(): boolean {
    return !!this.playing || this.queue.length > 0;
  }

  /** A line is on its way to the room: queued, or taken with its first audio not out yet. */
  get preparing(): boolean {
    return this.queue.length > 0 || (!!this.playing && !this.playing.started);
  }

  /** Keep finals from the old mode eligible through a settings change or immediate hangup. */
  retainListenInput(): void {
    if (this.utterance) this.utterance.listened = true;
    for (const utterance of this.finalizing.keys()) utterance.listened = true;
  }

  get hasListenInput(): boolean {
    return !!this.utterance?.listened || [...this.finalizing.keys()].some((utt) => utt.listened);
  }

  async finishInput(): Promise<void> {
    this.onSpeech(false, this.ring.position);
    // A release word said just before the hangup lives in its final: wait as long as a final can take, within the host's grace.
    await atMost(Promise.all(this.finalizing.values()), FINAL_TIMEOUT_MS);
    this.deps.transcriber?.close();
    await atMost(Promise.all(this.finalizing.values()), FINAL_GRACE_MS);
  }

  close(): void {
    this.closed = true;
    this.dropOverlap();
    clearTimeout(this.resumeTimer);
    clearTimeout(this.maxPauseTimer);
    clearTimeout(this.appSpeechTimer);
    clearTimeout(this.bargeTimer);
    this.utterance = undefined;
    this.dropQueue();
    this.playing?.abort.abort();
    this.wake();
  }

  private dropQueue(): void {
    for (const line of this.queue.splice(0)) {
      this.deps.report({ type: 'playback', replyId: line.replyId, state: 'cut_off', delivered: '', at: this.now() });
    }
  }

  private reflex(): void {
    const line = this.playing;
    if (!line?.started || !this.speaking || line.abort.signal.aborted) return;
    if (!this.pause && this.now() - this.speechSince < JEV_BARGE_MS) return;
    const utt = this.utterance;
    const judging = !!(this.deps.overlapPlayedText && utt);
    if (judging && this.speechOver !== line) return;
    // After a wordless pause expires, the first late words still belong to the interrupted line.
    const useWordList = !judging || (this.pauseSpent && !utt.contextOnly);
    if (useWordList && ((utt?.worded && this.bargeHeard(utt)) || this.wordsHeard)) {
      this.deps.log.info('voice-mode worker: the caller talks over the agent; the line is cut', {
        replyId: line.replyId,
        speechMs: this.now() - this.speechSince,
      });
      this.cutSpeech(line);
      return;
    }
    if (this.pauseSpent) return;
    if (!this.pause) {
      this.pause = { line, since: this.now() };
      this.maxPauseTimer = setTimeout(() => {
        this.decideNow('max_pause');
        this.resume('max_pause');
      }, JEV_MAX_PAUSE_MS);
      this.maxPauseTimer.unref?.();
      this.holdSpeech(true);
    }
    if (judging && this.overlap?.utterance !== utt) {
      // The earlier speech's undecided words get the word list's answer, not none.
      this.decideNow('replaced');
      if (line.abort.signal.aborted) return;
      this.dropOverlap();
      this.overlap = { utterance: utt, pending: new Map() };
      utt.contextOnly = true;
      if (utt.text) {
        if (utt.shown) this.reportTranscript(utt, utt.text, false);
        this.checkOverlap(utt);
      }
    }
  }

  /** A false barge-in: the paused line goes on from where it stopped. */
  private resume(reason: 'quiet' | 'max_pause' | 'backchannel'): void {
    const pause = this.pause;
    if (!pause || pause.line.abort.signal.aborted) return;
    this.endPause();
    if (this.speaking) this.pauseSpent = true;
    else if (this.lastSpeech) this.lastSpeech.resumedAt = this.now();
    this.deps.log.info('voice-mode worker: false barge-in; the line resumes', {
      replyId: pause.line.replyId,
      pauseMs: this.now() - pause.since,
      reason,
    });
    this.holdSpeech(false);
  }

  /** A keep resumes the line once the caller is quiet and the final it covers is in. */
  private resumeIfKept(): void {
    const overlap = this.overlap;
    if (overlap?.keepTalking && overlap.utterance.final && !this.speaking) this.resume('backchannel');
  }

  /** A pause that ends gives words still awaiting a verdict the word list's answer first. */
  private decideNow(reason: string): void {
    if (this.overlap?.timer) this.applyOverlap(null, reason);
  }

  private holdSpeech(on: boolean): void {
    if (this.deps.setSpeechDucked) this.deps.setSpeechDucked(on);
    else this.deps.setSpeechPaused(on);
  }

  private endPause(): void {
    clearTimeout(this.resumeTimer);
    clearTimeout(this.maxPauseTimer);
    this.pause = undefined;
    this.dropOverlap();
  }

  private dropOverlap(): void {
    const overlap = this.overlap;
    if (!overlap) return;
    // Words that arrive later for a speech never judged are an ordinary turn again.
    if (!overlap.utterance.text.trim()) overlap.utterance.contextOnly = false;
    clearTimeout(overlap.timer);
    this.overlap = undefined;
  }

  private finishUtterance(utterance: JevUtterance, text: string): void {
    utterance.needsPhoneFinal = false;
    if (this.closed) return;
    if (utterance.contextOnly) {
      text ||= utterance.text;
      utterance.text = text;
      utterance.final = true;
      // No pause judges it any more: words beyond those it kept are an ordinary turn.
      if (this.overlap?.utterance !== utterance && !utterance.releasing && utterance.keptText !== spokenKey(text))
        utterance.contextOnly = false;
    }
    if (this.deps.speechEvidence && text) {
      const { strong, peak, voiced } = evidenceOf(utterance);
      this.deps.log.info('voice-mode worker: utterance evidence', {
        segment: utterance.segment,
        windows: strong,
        peak: Math.round(peak * 1000) / 1000,
        voicedMs: voiced * VAD_WINDOW_MS,
        chars: text.length,
      });
    }
    this.reportTranscript(utterance, text, true);
    this.checkOverlap(utterance);
    if (text) this.deps.caption?.(utterance.segment, text, true);
  }

  private reportTranscript(utt: JevUtterance, text: string, final: boolean): void {
    this.deps.report({
      type: 'utterance',
      uttId: utt.uttId,
      text,
      final,
      ...(utt.contextOnly ? { contextOnly: true } : {}),
      at: this.now(),
    });
  }

  private checkOverlap(utt: JevUtterance): void {
    const overlap = this.overlap;
    const line = this.pause?.line;
    if (!overlap || overlap.utterance !== utt || !line || line.abort.signal.aborted) return;
    const text = utt.text.trim();
    // The final says only what the pause already decided on: that decision stands.
    if (utt.final && overlap.kept?.text === spokenKey(text)) {
      clearTimeout(overlap.timer);
      overlap.timer = overlap.latestId = overlap.retryAfter = undefined;
      overlap.keepTalking = overlap.kept.keepTalking;
      return this.resumeIfKept();
    }
    const current = overlap.latestId;
    if (current && overlap.pending.get(current) === text) return;
    overlap.keepTalking = false;
    overlap.latestId = undefined;
    overlap.retryAfter = undefined;
    overlap.blocked = undefined;
    if (!/[\p{L}\p{N}]/u.test(text)) {
      clearTimeout(overlap.timer);
      overlap.timer = undefined;
      return;
    }
    // Not yet heard as real speech: the line stays held, and the words are asked about once the evidence comes.
    if (!this.bargeHeard(utt)) {
      clearTimeout(overlap.timer);
      overlap.timer = undefined;
      overlap.blocked = text;
      return;
    }
    // Revisions share one deadline, so a stream of partials cannot postpone the fallback.
    if (!overlap.timer) {
      overlap.askedAt = this.now();
      overlap.timer = setTimeout(() => this.applyOverlap(null, 'deadline'), JEV_OVERLAP_VERDICT_TIMEOUT_MS);
      overlap.timer.unref?.();
    }
    for (const [id, pendingText] of overlap.pending) {
      if (pendingText === text) {
        overlap.retryAfter = id;
        return;
      }
    }
    const requestId = randomUUID();
    overlap.latestId = requestId;
    overlap.pending.set(requestId, text);
    this.deps.report({
      type: 'overlap',
      requestId,
      replyId: line.replyId,
      played: this.deps.overlapPlayedText!(),
      text,
      at: this.now(),
    });
  }

  /** The host's answer to an overlap request; `reason` says why it has no verdict. */
  onOverlap(requestId: string, verdict: 'yield' | 'keep_talking' | null, reason?: string): void {
    const overlap = this.overlap;
    const judged = overlap?.pending.get(requestId);
    if (!overlap || judged === undefined) return;
    overlap.pending.delete(requestId);
    if (requestId === overlap.latestId) this.applyOverlap(verdict, verdict ? undefined : (reason ?? 'error'));
    // Words that still begin with the ones judged a yield take the turn: no need to wait for the latest.
    else if (verdict === 'yield' && startsWithWords(spokenKey(overlap.utterance.text), spokenKey(judged)))
      this.applyOverlap(verdict);
    else if (requestId === overlap.retryAfter) {
      // STT revised away from this text and back while the first request was in flight.
      this.checkOverlap(overlap.utterance);
    }
  }

  /** `fallback`: why the word list decides instead of a Jev verdict. */
  private applyOverlap(verdict: 'yield' | 'keep_talking' | null, fallback?: string): void {
    const overlap = this.overlap;
    const line = this.pause?.line;
    if (!overlap || !line || this.playing !== line || line.abort.signal.aborted) return;
    clearTimeout(overlap.timer);
    overlap.timer = undefined;
    if (overlap.latestId) overlap.pending.delete(overlap.latestId);
    overlap.latestId = undefined;
    overlap.retryAfter = undefined;
    const utt = overlap.utterance;
    // Words not heard as real speech decide nothing: the line stays held until evidence, or quiet, comes.
    if (utt.noise || !this.bargeHeard(utt)) return;
    const cut = verdict === 'yield' || (verdict === null && takesTurn(utt.text));
    this.deps.log.info('voice-mode worker: the overlap is decided', {
      replyId: line.replyId,
      outcome: cut ? 'yield' : 'keep',
      source: verdict ? 'jev' : (fallback ?? 'error'),
      ms: overlap.askedAt === undefined ? null : this.now() - overlap.askedAt,
      chars: utt.text.length,
    });
    if (cut) {
      // The turn judge needs the cut playback report in its window before it decides on these words.
      line.releaseTurn = utt;
      utt.releasing = true;
      this.cutSpeech(line);
      return;
    }
    utt.keptText = spokenKey(utt.text);
    // A ducked line is restored on anything short of a cut; either way only once the speech is over.
    overlap.keepTalking = verdict === 'keep_talking' || !!this.deps.setSpeechDucked;
    overlap.kept = { text: utt.keptText, keepTalking: overlap.keepTalking };
    this.resumeIfKept();
  }

  private cutSpeech(line: JevPlayout): void {
    line.abort.abort();
    if (this.deps.appCall) this.dropQueue();
  }

  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    void (async () => {
      try {
        for (;;) {
          const line = this.queue.shift();
          if (!line || this.closed) break;
          await this.play(line);
          const utt = line.releaseTurn;
          if (utt && !this.closed) {
            utt.contextOnly = utt.releasing = false;
            // A partial without the evidence to be shown waits for its final, which the gate decides.
            if (!utt.noise && (utt.final || utt.shown)) this.reportTranscript(utt, utt.text, !!utt.final);
          }
        }
      } finally {
        this.pumping = false;
      }
    })();
  }

  private async play(line: JevPlayout): Promise<void> {
    this.playing = line;
    const { signal } = line.abort;
    // Synthesized while the caller may still talk; its first audio waits for their quiet (`ready`).
    let outcome: LineOutcome;
    try {
      outcome = await this.deps.speak(line.text, () => this.beforePlayback(line), signal, line.replyId);
    } catch (err) {
      this.deps.log.warn('voice-mode worker: speaking failed', { err });
      outcome = { heard: false, failed: true, cut: false, audioMs: 0, playedMs: 0, complete: false };
    } finally {
      const paused = !!this.pause;
      const words = this.overlap?.utterance;
      // A line that ended (stop, revoke, failure) before its pause decided leaves the words an ordinary turn.
      if (words && !words.noise && spokenKey(words.text) && words.keptText === undefined && !line.releaseTurn) {
        line.releaseTurn = words;
        words.releasing = true;
      }
      this.endPause();
      this.playing = undefined;
      // The speech output lets go of its hold as the line ends; a hold that outlived it would stall the next line.
      if (paused) this.holdSpeech(false);
    }
    const at = this.now();
    if (outcome.cut || (outcome.failed && outcome.heard)) {
      // Cut by the reflex or the host, or the speech model failed mid-line: what played is reported.
      const delivered = outcome.heard
        ? playedPrefix(line.text, line.phonePlayedMs ?? outcome.playedMs, outcome.audioMs, outcome.complete)
        : '';
      if (outcome.failed) this.deps.log.warn('voice-mode worker: a line failed mid-way', { replyId: line.replyId });
      this.deps.report({ type: 'playback', replyId: line.replyId, state: 'cut_off', delivered, at });
      return;
    }
    if (outcome.failed || !outcome.heard) {
      this.deps.report({ type: 'playback', replyId: line.replyId, state: 'failed', at });
      return;
    }
    this.deps.report({ type: 'playback', replyId: line.replyId, state: 'completed', at });
  }

  onAllowPlay(replyId: string, requestId: string): void {
    if (this.playing?.replyId !== replyId || this.playRequest?.id !== requestId) return;
    this.playRequest.allowed = true;
    this.wake();
  }

  private beforePlayback(line: JevPlayout): Promise<void> {
    const { signal } = line.abort;
    return new Promise<void>((resolve) => {
      // The reporter can lose a POST. A retry still needs a matching host grant.
      let retry: ReturnType<typeof setTimeout> | undefined;
      const check = () => {
        if (
          signal.aborted ||
          this.closed ||
          (!this.speaking && (!this.deps.confirmPlayout || this.playRequest?.allowed))
        ) {
          clearTimeout(retry);
          this.wakers.delete(check);
          signal.removeEventListener('abort', check);
          this.playRequest = undefined;
          resolve();
        } else if (!this.speaking && !this.playRequest) {
          const id = randomUUID();
          this.playRequest = { id, allowed: false };
          clearTimeout(retry);
          retry = setTimeout(() => {
            this.playRequest = undefined;
            check();
          }, JEV_PLAY_READY_RETRY_MS);
          retry.unref?.();
          this.deps.report({ type: 'play_ready', replyId: line.replyId, requestId: id, at: this.now() });
        }
      };
      this.wakers.add(check);
      signal.addEventListener('abort', check, { once: true });
      check();
    });
  }

  private wake(): void {
    for (const wake of [...this.wakers]) wake();
  }
}

/** What runJevCall takes from runCall, once the host said yes to the call. */
interface JevCallSetup {
  ctx: CallJob;
  deps: RunCallDeps;
  host: HostLink;
  meta: LiveKitJobMetadata;
  telemetry: CallTelemetry;
  tracks: PublishedVoiceTracks;
  abandon(reason: string, fields?: Record<string, unknown>): Promise<void>;
  geminiKey: string;
  providerKeys: ProviderKeys;
  callFields: Record<string, unknown>;
  transcriptDebug: boolean;
  /** Where recordings go, and which are on: each utterance with the replies, and the whole call. Never a meeting's. */
  recordings: string;
  record: boolean;
  recordCall: boolean;
}

/** The jev call's lifecycle: the room, the loop, the host's event stream and the end. */
async function runJevCall(s: JevCallSetup): Promise<void> {
  const { ctx, deps, host, meta, telemetry, callFields } = s;
  const { log } = deps;
  const callLog = {
    info: (msg: string, fields?: unknown) => log.info(msg, { ...callFields, ...(fields as object) }),
    warn: (msg: string, fields?: unknown) => log.warn(msg, { ...callFields, ...(fields as object) }),
  } as Pick<Console, 'info' | 'warn'>;
  const hostLink = new AbortController();
  let ending = false;
  let callVoice: CallVoice | undefined;
  let callRecording: CallRecording | undefined;
  let replies = 0;
  /** A voice call's cues, by the plain call's rules; a meeting gets speech only. */
  const voiceCall = !meta.meeting;
  const overWords = voiceCall ? meta.overWords : undefined;
  let listenUntilOver = false;
  let drainingInput = false;
  let listenChange: Promise<boolean> | undefined;
  /** The page's cue and typing switches, through the `settings` RPC. */
  let cuesOn = true;
  let typingWanted = true;
  let agentSpeaking = false;
  /** The line being spoken, for its recording's telemetry. */
  let speakingReplyId: string | undefined;
  /**
   * The agent works on an answer while either holds, as on a plain call: the host's loop woke it
   * (AWAIT_REPLY_MS, until its reply or the loop's `idle`), or its typing ticks say so (THINKING_HOLD_MS each).
   */
  let awaitingUntil = 0;
  let typingUntil = 0;
  let thinking = false;
  let thinkingTimer: ReturnType<typeof setTimeout> | undefined;
  let typingOn = false;
  const updateTyping = () => {
    const on = voiceCall && thinking && !agentSpeaking && cuesOn && typingWanted && !ending;
    if (on === typingOn) return;
    typingOn = on;
    callVoice?.setTyping?.(on);
  };
  const refreshThinking = () => {
    clearTimeout(thinkingTimer);
    if (ending) return;
    const left = Math.max(awaitingUntil, typingUntil) - Date.now();
    if (!listenUntilOver && left > 0) {
      thinkingTimer = setTimeout(refreshThinking, left + 1);
      thinkingTimer.unref?.();
    }
    // A reply on its way to the room is still the agent at work, until its first audio (a plain call's `replyComing`).
    const on = voiceCall && !listenUntilOver && !loop.paused && (left > 0 || loop.preparing);
    if (on === thinking) return;
    thinking = on;
    callVoice?.setThinking(thinking);
    updateTyping();
  };
  /** A line played out since the queue last drained: the caller heard something to answer. */
  let heardLine = false;
  const cues = callCues({
    readyOn: meta.appCall ? 'both' : 'subscribe',
    subscribed: s.tracks.cueSubscribed,
    play: (kind, started) => (kind === 'turn' && listenUntilOver ? undefined : callVoice?.playCue(kind, started)),
    muted: () => !voiceCall || ending || !cuesOn || agentSpeaking,
    log: callLog,
  });
  const reporter = new JevReporter(async (events) => {
    let ok = false;
    try {
      const response = await host.post('jev', { events });
      ok = response.ok;
      return response;
    } finally {
      if (!ok) {
        for (const event of events) if (event.type === 'overlap') loop.onOverlap(event.requestId, null, 'host_error');
      }
    }
  }, callLog);
  // A final of words said while listening is dictation even once the mode is off: the toggle waits for it.
  reporter.retryFinals = () => listenUntilOver || drainingInput || loop.hasListenInput;
  const languages = callLanguages(meta.languages);
  const transcriber = meta.meeting
    ? undefined
    : deps.transcriber({
        apiKey: s.geminiKey,
        model: meta.sttModel,
        // The names and the spoken commands, as a plain call's: the host acts on the commands it hears.
        vocabulary: [...new Set([...(meta.vocabulary ?? []), ...COMMAND_VOCABULARY])],
        languageCodes: languages.codes,
        sampleRate: INPUT_SAMPLE_RATE,
        onInterim: (text) => loop.onInterim(text),
        log: callLog,
        ...(s.transcriptDebug ? { debug: true } : {}),
      });
  const loop: JevLoop = new JevLoop({
    listening: () => listenUntilOver,
    confirmPlayout: meta.confirmPlayout === true,
    ...(transcriber ? { transcriber } : {}),
    appCall: !!meta.appCall && voiceCall,
    ...(meta.jevOverlapVerdict && voiceCall ? { overlapPlayedText: () => callVoice?.playedText() ?? '' } : {}),
    ...(meta.jevDuck && voiceCall ? { setSpeechDucked: (on: boolean) => callVoice?.setSpeechDucked(on) } : {}),
    ...(transcriber && meta.jevSpeechGate ? { speechEvidence: true } : {}),
    speak: async (text, ready, signal, replyId) => {
      if (!callVoice) return { heard: false, failed: true, cut: false, audioMs: 0, playedMs: 0, complete: false };
      speakingReplyId = replyId;
      return callVoice.speak(text, ready, signal);
    },
    setSpeechPaused: (paused) => {
      callVoice?.setSpeechPaused(paused);
      refreshThinking();
    },
    report: (event) => {
      if (ending) {
        if (drainingInput && event.type === 'utterance') reporter.report(event);
        return;
      }
      reporter.report(event);
      if (event.type === 'playback') refreshThinking();
      // Over to the caller once the queue drained, if any line of it played out (as a plain call's `spokenAll`).
      if (event.type !== 'playback' || event.state === 'started') return;
      if (event.state === 'completed') heardLine = true;
      if (!heardLine || loop.busy) return;
      heardLine = false;
      // Not the caller's turn yet while another line follows, the agent still works or the caller talks.
      if (!listenUntilOver) cues.turn(() => loop.busy || thinking || loop.callerSpeaking);
    },
    caption: (segment, text, final) => {
      if (!ending) callVoice?.caption(segment, text, final);
    },
    ...(s.record
      ? {
          recorded: (segment, audio, transcript, reason) =>
            void writeTurnRecording(
              s.recordings,
              turnRecordOf(meta, segment, audio, transcript, reason ? { reason } : {}),
              audio,
            ).catch((err: unknown) =>
              callLog.warn('voice-mode worker: could not save a turn recording', { err, turn: segment }),
            ),
        }
      : {}),
    log: callLog,
  });
  let ended: Promise<void> | undefined;
  // Never rejects: most callers start the end and do not wait for it.
  const end = (reason: string, tellHost: boolean, restart = false): Promise<void> =>
    (ended ??= endCall(reason, tellHost, restart).catch((err: unknown) =>
      log.warn('voice-mode worker: ending the jev call failed', { ...callFields, reason, err }),
    ));
  const endCall = async (reason: string, tellHost: boolean, restart: boolean) => {
    ending = true;
    cues.close();
    clearTimeout(thinkingTimer);
    updateTyping();
    drainingInput = listenUntilOver || loop.hasListenInput;
    if (drainingInput) {
      reporter.report({ type: 'hangup', at: Date.now() });
      await loop.finishInput();
    } else transcriber?.close();
    loop.close();
    // What was reported goes out before the host hears the call ended; bounded, like every wait here.
    await atMost(reporter.drain(), WORKER_REQUEST_TIMEOUT_MS);
    const mem = process.memoryUsage();
    const mb = (bytes: number) => Math.round(bytes / 1_048_576);
    telemetry.ended(reason, { jev: true, heapUsedMB: mb(mem.heapUsed), rssMB: mb(mem.rss) });
    await Promise.all([
      (tellHost || drainingInput) && host.tell('ended', restart ? { reason, restart } : { reason }),
      callVoice?.close().catch(() => undefined),
      callRecording?.close(),
    ]);
    hostLink.abort();
    await ctx.deleteRoom().catch(() => undefined);
    ctx.shutdown(reason);
  };
  if (s.recordCall) {
    callRecording = new CallRecording(
      s.recordings,
      { callId: meta.callId, lineId: meta.lineId, agent: meta.agentName },
      callLog,
    );
  }
  try {
    callVoice = await s.tracks.open(
      {
        providerKeys: s.providerKeys,
        ...(s.record ? { recordReplies: true } : {}),
        ...(envSwitch(deps.env.VOICE_MODE_TTS_DEESS) ? { deess: true } : {}),
        ...(envSwitch(deps.env.VOICE_MODE_TTS_NOTCH) ? { notch: true } : {}),
        ...(deps.voiceNames ? { voiceDetails: (choice) => deps.voiceNames!.details(choice) } : {}),
        spoke: (line, pcm) => {
          const reply = ++replies;
          if (pcm) {
            void writeReplyRecording(s.recordings, { agent: meta.agentName, callId: meta.callId }, reply, pcm).catch(
              (err: unknown) => callLog.warn('voice-mode worker: could not save a reply recording', { err, reply }),
            );
          }
          telemetry.reply({
            reply,
            kind: 'reply',
            ...(speakingReplyId ? { replyId: speakingReplyId } : {}),
            ...line,
            ...(pcm ? { recorded: true } : {}),
          });
        },
      },
      {
        onInterrupt: (request, track) => loop.onInterrupt(request, track),
        onAudio: (pcm) => {
          loop.audio(pcm);
          callRecording?.push(pcm);
        },
        onVad: () => undefined,
        onVadWindow: (at, probability) => loop.onVadWindow(at, probability),
        onSpeech: (speaking, at) => {
          if (!ending) loop.onSpeech(speaking, at);
        },
        onAgentSpeaking: (speaking) => {
          agentSpeaking = speaking;
          updateTyping();
          loop.onAgentSpeaking(speaking);
          refreshThinking();
        },
        onClosed: (reason) => void end(reason, true),
      },
    );
  } catch (err) {
    loop.close();
    transcriber?.close();
    await callRecording?.close();
    return s.abandon('could not set up the call audio', { err });
  }
  callLog.info('voice-mode worker: a jev call', {
    ...(meta.meeting ? { meeting: true, transcription: 'host' } : { languages: languages.codes }),
  });
  // The page's RPCs: only its settings do anything here (the speech choice, the cue and typing switches);
  // review mode is not offered.
  if (!ending) {
    const voice = callVoice;
    let seq = 0;
    voice.review.serve(async (op, payload, callerIdentity) => {
      const req = callerIdentity === meta.callerIdentity ? readReviewRequest(payload) : null;
      if (!req) throw new Error('not a review request from the caller');
      let error: ReviewReply['error'];
      if (op !== 'settings') error = 'not_review';
      else {
        // While the call ends, its draft drains as it stands: the mode no longer changes.
        if (!ending && overWords && req.listenUntilOver !== undefined && req.listenUntilOver !== listenUntilOver) {
          loop.retainListenInput();
          listenUntilOver = req.listenUntilOver;
          awaitingUntil = typingUntil = 0;
          cues.cancelTurn();
          refreshThinking();
          listenChange = reporter.setListening(listenUntilOver);
        }
        if (req.cues !== undefined) cuesOn = req.cues;
        if (req.typing !== undefined) typingWanted = req.typing;
        updateTyping();
        callLog.info('voice-mode worker: settings', { typing: typingWanted, cues: cuesOn, listenUntilOver });
        cues.settings();
        if (req.tts) error = voice.selectTts ? voice.selectTts(req.tts, req.gen) : 'tts_unavailable';
      }
      voice.review.publishReview({ seq: ++seq, mode: 'auto', draft: null });
      if (listenChange && !(await listenChange)) {
        void end('host did not confirm call settings', true);
        throw new Error('host did not confirm call settings');
      }
      const reply: ReviewReply = {
        gen: req.gen,
        ok: !error,
        seq,
        ...(error ? { error } : {}),
        ...(op === 'settings' && overWords ? { listenUntilOver, overWords, cues: cuesOn, typing: typingWanted } : {}),
      };
      return JSON.stringify(reply);
    });
  }
  if (voiceCall && !ending) cues.armReady();
  // Defense in depth: the host ends the call on time; this stops a worker that lost the host.
  const deadline = setTimeout(
    () => void end('duration limit (worker)', true),
    meta.maxDurationMs + WORKER_DEADLINE_GRACE_MS,
  );
  deadline.unref?.();
  ctx.addShutdownCallback(async () => {
    clearTimeout(deadline);
    await end('job shutdown', true, true);
  });
  /** Set while the caller's identity is gone and may still rejoin. */
  let callerGone: ReturnType<typeof setTimeout> | undefined;
  ctx.room.on(RoomEvent.ParticipantConnected, (participant) => {
    if (participant.identity !== meta.callerIdentity || !callerGone) return;
    clearTimeout(callerGone);
    callerGone = undefined;
    callLog.info('voice-mode worker: the caller rejoined', { sid: participant.sid });
  });
  ctx.room.on(RoomEvent.ParticipantDisconnected, (participant) => {
    if (participant.identity !== meta.callerIdentity || ending) return;
    const reason = participant.disconnectReason;
    const waitMs = callerRejoinWaitMs(reason);
    if (!waitMs) return void end('caller left', true);
    callLog.info('voice-mode worker: the caller dropped, waiting for it to rejoin', {
      sid: participant.sid,
      reason: reason === undefined ? 'unknown' : DisconnectReason[reason],
      waitMs,
    });
    clearTimeout(callerGone);
    callerGone = setTimeout(() => {
      callerGone = undefined;
      void end('caller left', true);
    }, waitMs);
    callerGone.unref?.();
  });
  if (!ctx.room.remoteParticipants.has(meta.callerIdentity)) void end('caller left', true);

  host
    .events((event) => {
      if (event.type === 'end') void end(`host: ${event.reason}`, false);
      else if (event.type === 'reply') {
        if (!event.replyId) {
          callLog.warn('voice-mode worker: a jev reply names no replyId; not spoken');
          return;
        }
        // The answer came: what the agent types from here on is new work.
        awaitingUntil = typingUntil = 0;
        loop.onReply(event.replyId, event.text);
        refreshThinking();
      } else if (event.type === 'stop') loop.onStop();
      else if (event.type === 'words') loop.onWords();
      else if (event.type === 'overlap') loop.onOverlap(event.requestId, event.verdict, event.reason);
      else if (event.type === 'revoke') loop.onRevoke(event.replyId);
      else if (event.type === 'allow_play') loop.onAllowPlay(event.replyId, event.requestId);
      // A spoken command's cue, listening or not; any other name is not the host's to ask for.
      else if (event.type === 'cue') {
        if ((JEV_COMMAND_CUES as readonly string[]).includes(event.cue)) cues.cue(event.cue);
      } else if (!voiceCall || listenUntilOver) return;
      else if (event.type === 'thinking') {
        typingUntil = Date.now() + THINKING_HOLD_MS;
        refreshThinking();
      } else if (event.type === 'status' && (event.status === 'thinking' || event.status === 'idle')) {
        // `heard` and `speaking` say nothing about the agent: it may still work on the turn before.
        awaitingUntil = event.status === 'thinking' ? Date.now() + AWAIT_REPLY_MS : 0;
        refreshThinking();
      }
    }, hostLink.signal)
    .then(
      () => end('host link closed', true),
      (err: unknown) => {
        if (!ending) log.warn('voice-mode worker: host link failed', { ...callFields, err });
        return end('host link failed', true);
      },
    )
    .catch(() => undefined);
}

/** A call's settings, read once per job process and kept for every call it runs: a `.env` change reaches calls after a worker restart. */
let callEnv: Record<string, string | undefined> | undefined;
/** The names of the voices this job process's calls use, kept in its memory. */
let callVoiceNames: VoiceCatalog | undefined;

export async function publishCallTracks(ctx: CallJob, meta: LiveKitJobMetadata): Promise<PublishedVoiceTracks> {
  const local = ctx.room.localParticipant;
  if (!local) throw new Error('no local participant');
  const tracks = await publishRoomTracks(local, workerLog(agentsLog().child({ callId: meta.callId })));
  return {
    cueSubscribed: tracks.cue?.publication.waitForSubscription(),
    close: tracks.close,
    open: (settings, events) => roomVoice(ctx as JobContext, meta, settings, events, tracks),
  };
}

const PHONE_ENV_KEYS = [
  'VOICE_MODE_PHONE_TRUNK_ID',
  'VOICE_MODE_PHONE_MODEL',
  'VOICE_MODE_PHONE_VOICE',
  'OPENAI_API_KEY',
];

function defaultDeps(): RunCallDeps {
  const env = (callEnv ??= workerEnv([
    ...PHONE_ENV_KEYS,
    'LIVEKIT_URL',
    'LIVEKIT_WORKER_URL',
    'LIVEKIT_API_KEY',
    'VOICE_MODE_GEMINI_API_KEY',
    'VOICE_MODE_ELEVENLABS_API_KEY',
    'LIVEKIT_API_SECRET',
    'LIVEKIT_HOST_URL',
    'VOICE_MODE_RECORDINGS_DAYS',
    'VOICE_MODE_CALL_RECORDING',
    'VOICE_MODE_TTS_DEESS',
    'VOICE_MODE_TTS_NOTCH',
    'VOICE_MODE_WAKE_MODEL',
    'VOICE_MODE_WAKE_THRESHOLD',
    'VOICE_MODE_WAKE_PHRASE',
    'VOICE_MODE_WAKE_HOP_MS',
    'VOICE_MODE_WAKE_START_SECONDS',
    'VOICE_MODE_WAKE_IDLE_SECONDS',
    'VOICE_MODE_TRANSCRIPT_DEBUG',
  ]));
  const wake = wakeWordSettings(env);
  return {
    env,
    voiceNames: (callVoiceNames ??= createVoiceCatalog({
      keys: providerKeysFrom(env),
      lazy: true,
      log: workerLog(agentsLog()),
    })),
    publishTracks: publishCallTracks,
    transcriber: (options) => new GeminiLiveTranscriber(options),
    markUpdating: async (ctx) => {
      await ctx.room.localParticipant?.setAttributes({ [CALL_UPDATING_ATTRIBUTE]: '1' });
    },
    wakeWord: (events) => (wake ? new WakeWordSpotter({ ...wake, ...events }) : undefined),
    log: workerLog(agentsLog()),
  };
}

async function runPhoneJob(
  ctx: CallJob,
  host: HostLink,
  { env, log }: RunCallDeps,
  abandon: (reason: string) => Promise<void>,
): Promise<void> {
  const openaiKey = env.OPENAI_API_KEY;
  if (!openaiKey) return abandon('OPENAI_API_KEY is not set for the worker');
  const report = async (result: PhoneReport) => {
    const res = await host.post('phone/report', { ...result });
    if (!res.ok) throw new Error(`host refused the phone report (${res.status})`);
  };
  let brief: PhoneBrief;
  try {
    const res = await host.post('phone/brief');
    if (res.status === 409) {
      // Another worker holds this call, or the host already ended it: the room is not this job's to delete.
      log.warn('voice-mode worker: the host refused the phone brief', { status: res.status });
      ctx.shutdown('phone brief refused');
      return;
    }
    if (!res.ok) throw new Error(`brief refused (${res.status})`);
    brief = (await res.json()) as PhoneBrief;
  } catch {
    // The host may have handed the brief out before the response was lost; end its call now, not at its deadline.
    await report({ status: 'failed', detail: 'could not fetch the phone brief', durationMs: 0, transcript: [] }).catch(
      () => undefined,
    );
    return abandon('could not fetch the phone brief');
  }
  const started = Date.now();
  try {
    const { runPhoneCall, sipDial } = await import('./voice-mode-phone.js');
    await runPhoneCall(ctx, {
      brief,
      openaiKey,
      model: env.VOICE_MODE_PHONE_MODEL,
      voice: env.VOICE_MODE_PHONE_VOICE,
      dial: sipDial(env, brief),
      ask: async (question, signal) => {
        const res = await host.post('phone/ask', { question }, signal);
        if (!res.ok) return null;
        const { answer } = (await res.json()) as { answer?: unknown };
        return typeof answer === 'string' ? answer : null;
      },
      report,
      log,
    });
  } catch {
    await report({
      status: 'failed',
      detail: 'Phone worker failed',
      durationMs: Date.now() - started,
      transcript: [],
    }).catch(() => undefined);
    await abandon('phone worker failed');
  }
}

export async function runCall(ctx: CallJob, deps: RunCallDeps = defaultDeps()): Promise<void> {
  const { log } = deps;
  const header = readJobHeader(ctx.job.metadata);
  const callFields = { callId: header.callId };
  const telemetry = new CallTelemetry({ info: (msg, fields) => log.info(msg, { ...callFields, ...fields }) });
  /** The host, once its URL is known; before that there is no one to tell. */
  let link: HostLink | undefined = undefined;
  let tracks: PublishedVoiceTracks | undefined;
  /** Ends the call from this side: the host hears why when there is one to tell, then the room goes. */
  const abandon = async (reason: string, fields: Record<string, unknown> = {}): Promise<void> => {
    log.warn('voice-mode worker: ending the call', { ...callFields, ...fields, reason });
    telemetry.ended(reason);
    await Promise.all([header.phone ? undefined : link?.tell('ended', { reason }), tracks?.close()]);
    await ctx.deleteRoom().catch(() => undefined);
    ctx.shutdown(reason);
  };
  let hostUrl: string;
  try {
    hostUrl = liveKitHostUrl(deps.env);
  } catch (err) {
    // No host to tell: the host ends the call when its worker never joins.
    return abandon((err as Error).message);
  }
  const host = new HostLink(
    {
      hostUrl,
      secret: liveKitCallSecret(deps.env.LIVEKIT_API_SECRET ?? '', header.callId),
      callId: header.callId,
    },
    deps.fetchImpl,
  );
  link = host;
  if (!deps.env.LIVEKIT_API_SECRET) return abandon('LIVEKIT_API_SECRET is not set for the worker');

  if (header.v !== LIVEKIT_PROTOCOL_VERSION) {
    const reason = `protocol mismatch: host sent v${String(header.v)}, worker speaks v${LIVEKIT_PROTOCOL_VERSION}`;
    if (header.phone) return abandon(reason);
    // Host and worker were not restarted together. Tell the caller's page, then let the host end it.
    await ctx.connect(undefined, AutoSubscribe.AUDIO_ONLY);
    await deps.markUpdating(ctx).catch(() => undefined);
    await withTimeout(
      ctx.waitForParticipant(header.callerIdentity),
      MISMATCH_JOIN_WAIT_MS,
      'caller never joined',
    ).catch(() => undefined);
    await sleep(MISMATCH_NOTICE_MS);
    return abandon(reason);
  }
  if (header.phone && !header.agentName) return abandon('phone job has no agent name');
  if (header.phone) return runPhoneJob(ctx, host, deps, abandon);
  const geminiKey = deps.env.VOICE_MODE_GEMINI_API_KEY;
  if (!geminiKey) return abandon('VOICE_MODE_GEMINI_API_KEY is not set for the worker');
  const meta = header.call;
  if (!meta) return abandon('voice-mode worker: job metadata is not a NanoClaw voice call of this version');
  const providerKeys = providerKeysFrom(deps.env);
  // A meeting records nothing: the people in it never agreed to it.
  const record = !meta.meeting && recordingDays(deps.env.VOICE_MODE_RECORDINGS_DAYS) > 0;
  const recordings = deps.recordingsRoot ?? recordingsRoot();
  const recordCall = !meta.meeting && envSwitch(deps.env.VOICE_MODE_CALL_RECORDING, ['1', 'true']);
  const wakeOfMeeting = meta.meeting ? { ...meta.meeting, ...meetingWake(deps.env) } : undefined;
  /** The whole call, when VOICE_MODE_CALL_RECORDING is on: opened once the caller's audio can flow. */
  let callRecording: CallRecording | undefined;
  const transcriptDebug = envSwitch(deps.env.VOICE_MODE_TRANSCRIPT_DEBUG, ['1']);
  /** The label of the line being spoken: TurnTaking announces each line right before it. */
  let speakingLine: CallReplyInfo | undefined;

  await ctx.connect(undefined, AutoSubscribe.AUDIO_ONLY);
  try {
    tracks = await deps.publishTracks(ctx, meta);
  } catch (err) {
    return abandon('could not publish the call audio', { err });
  }
  try {
    await withTimeout(ctx.waitForParticipant(meta.callerIdentity), meta.joinTimeoutMs, 'caller never joined');
  } catch (err) {
    return abandon((err as Error).message);
  }
  const joined = await host.tell('joined');
  // Billing, audio capture and playout start only after the host accepts the caller.
  if (!joined?.ok) return abandon(`host refused the call (${joined?.status ?? 'unreachable'})`, { hostUrl });
  if (meta.jev) {
    return runJevCall({
      ctx,
      deps,
      host,
      meta,
      telemetry,
      tracks,
      abandon,
      geminiKey,
      providerKeys,
      callFields,
      transcriptDebug,
      recordings,
      record,
      recordCall,
    });
  }

  const hostLink = new AbortController();
  let ending = false;
  let callVoice: CallVoice | undefined;
  const callLog = {
    info: (msg: string, fields?: unknown) => log.info(msg, { ...callFields, ...(fields as object) }),
    warn: (msg: string, fields?: unknown) => log.warn(msg, { ...callFields, ...(fields as object) }),
  } as Pick<Console, 'info' | 'warn'>;
  /** The page's `?cues=0` turns the cues off, through the `settings` RPC. */
  let cuesOn = true;
  /** The page's typing switch, through the `settings` RPC. */
  let typingWanted = true;
  let agentSpeaking = false;
  /** The page shows the agent working. */
  let thinking = false;
  let typingOn = false;
  /** The typing sound plays while the agent works and is not speaking, with cues and the typing switch on. */
  const updateTyping = () => {
    const on = thinking && !agentSpeaking && cuesOn && typingWanted && !ending;
    if (on === typingOn) return;
    typingOn = on;
    callVoice?.setTyping?.(on);
  };
  let callerSpeaking = false;
  const cues = callCues({
    readyOn: meta.appCall ? 'both' : 'settings',
    subscribed: tracks.cueSubscribed,
    play: (kind, started) => callVoice?.playCue(kind, started),
    muted: () => ending || !cuesOn || agentSpeaking,
    log: callLog,
  });
  const { cue } = cues;
  let replyHoldTimer: ReturnType<typeof setTimeout> | undefined;
  const languages = callLanguages(meta.languages);
  const turnTaking: TurnTaking = new TurnTaking(
    {
      send: async (text) => {
        // The host answers a turn key once, so a retry after a dropped connection cannot reach the agent twice.
        const turnKey = randomUUID();
        let res: Response;
        try {
          const utterance: CallUtterance = { text, turnKey };
          res = await host.post('utterance', { ...utterance }).catch(async (err: unknown) => {
            if ((err as Error | null)?.name === 'TimeoutError') throw err;
            callLog.warn('voice-mode worker: posting a turn failed; trying once more', { err });
            await sleep(TURN_RETRY_DELAY_MS);
            return host.post('utterance', { ...utterance });
          });
        } catch (err) {
          // Unanswered, not refused: the host may still store it and say so with `turn-stored`.
          callLog.warn('voice-mode worker: could not hand the turn to the host', { err });
          return { accepted: false, turnKey, error: err instanceof Error ? err.message : String(err) };
        }
        if (res.status === 202) {
          const body = (await res.json().catch(() => null)) as { id?: unknown } | null;
          return { accepted: true, status: 202, turnKey, id: typeof body?.id === 'string' ? body.id : undefined };
        }
        void res.body?.cancel().catch(() => {});
        callLog.warn('voice-mode worker: the host refused a turn', { status: res.status });
        return { accepted: false, status: res.status, turnKey };
      },
      // While the line is synthesized the caller is heard as ever, and a turn they start then holds
      // its audio back (`waitForCaller`); once it plays the caller is not transcribed (onAgentSpeaking).
      say: async (text): Promise<boolean> => {
        try {
          return (await callVoice?.say(text, () => turnTaking.waitForCaller())) ?? false;
        } finally {
          callTurns.onAgentSpeaking(false);
        }
      },
      setThinking: (on) => {
        thinking = on;
        callVoice?.setThinking(on);
        updateTyping();
      },
      announce: (info) => {
        speakingLine = info;
        callVoice?.publishReply(info);
      },
      beforeSpeak: () => review?.beforeAgentSpeaks(),
      // Over to the caller, unless another line starts, the agent still works or the caller already talks.
      // A reply the speech model failed on was never heard: no cue says it is the caller's turn.
      spokenAll: (spoken) => {
        cues.cancelTurn();
        if (spoken) cues.turn(() => turnTaking.speaking || turnTaking.working || callerSpeaking);
      },
      log: callLog,
    },
    {
      silenceMs: meta.silenceMs,
      language: languages.initial,
      ukrainian: languages.ukrainian,
    },
  );
  let review: ReviewControl | undefined;
  /** The call's wake word spotter, and once its models loaded, the one in use. */
  let spotter: WakeWord | undefined;
  /** Where the spotter's audio starts in the call's. */
  let spotterFrom = 0;
  let wakeWord: WakeWord | undefined;
  /**
   * `restart`: the worker is shutting down, so the caller's page says the service restarted. Every caller
   * awaits the same end: the job's shutdown must not exit while a committed send still goes out.
   */
  let ended: Promise<void> | undefined;
  const end = (reason: string, tellHost: boolean, restart = false): Promise<void> =>
    (ended ??= endCall(reason, tellHost, restart));
  const endCall = async (reason: string, tellHost: boolean, restart: boolean) => {
    ending = true;
    updateTyping();
    cues.close();
    clearTimeout(replyHoldTimer);
    // Closed first, so a turn waiting on an unconfirmed one goes now.
    turnTaking.close();
    review?.close();
    callTurns.close();
    // A committed send still goes: its final gets the grace a final gets, then closing the transcription
    // hands it the best text there is. It is answered before the host hears the call ended (it refuses
    // turns after that). Every wait here is bounded: a job that never ends is worse than a lost turn.
    const committing = callTurns.committing;
    if (committing) await atMost(committing, FINAL_GRACE_MS);
    transcriber.close();
    callTurns.abandonFinals();
    if (committing) await atMost(committing, FINAL_GRACE_MS);
    await atMost(turnTaking.sent(), WORKER_REQUEST_TIMEOUT_MS);
    if (wakeWord) {
      callLog.info('voice-mode worker: wake word use', {
        ...wakeWord.summary,
        cpu: Math.round(wakeWord.utilization * 1000) / 1000,
      });
    }
    // A job process serves one call: its heap now is what the call grew it to (long calls show
    // 100-150 ms GC pauses).
    const mem = process.memoryUsage();
    const mb = (bytes: number) => Math.round(bytes / 1_048_576);
    const wakes = callTurns.state;
    telemetry.ended(reason, {
      wakes: wakes.heard ?? 0,
      slept: wakes.slept ?? 0,
      heapUsedMB: mb(mem.heapUsed),
      rssMB: mb(mem.rss),
      peakRssMB: mb(process.resourceUsage().maxRSS * 1024),
    });
    // The host link stays open until the host answered: closed first, it ends the call on its own
    // and answers this at once, before the room carries why the call ended.
    await Promise.all([
      tellHost && host.tell('ended', restart ? { reason, restart } : { reason }),
      callVoice?.close().catch(() => undefined),
      // Before the job exits: a process leaving with the wake word thread mid-inference aborts.
      spotter?.close().catch(() => undefined),
      callRecording?.close(
        spotter ? { model: wakeWordSettings(deps.env)?.classifier, threshold: spotter.threshold } : undefined,
      ),
    ]);
    hostLink.abort();
    await ctx.deleteRoom().catch(() => undefined);
    ctx.shutdown(reason);
  };
  // Every caller turn gets a number. The page hears what became of it; a recording, when they are
  // on, is written once the turn is settled, off the path to the host.
  let turns = 0;
  /** The newest turn handed to the host. */
  let lastPosted = 0;
  /** The newest turn the host answered, the newest it took, and the newest the agent picked up or answered. */
  let lastSettled = 0;
  let lastAccepted = 0;
  let pickedUp = 0;
  /** The host's utterance id of each sent turn to its number here, to tell the page what a reply answers. */
  const turnsByHostId = new Map<string, number>();
  /** Turns the host did not confirm, by turn key, until its `turn-stored` says the agent has one after all. */
  const unconfirmed = new Map<string, { turn: number; text: string }>();
  const publish = (status: CallTurnStatus) => callVoice?.publishTurn(status);
  const saveTurn = (
    index: number,
    { audio }: TurnTake,
    transcript: string,
    outcome: { reason?: string; host?: SendResult },
  ) => {
    if (!audio) return;
    void writeTurnRecording(recordings, turnRecordOf(meta, index, audio, transcript, outcome), audio).catch(
      (err: unknown) => callLog.warn('voice-mode worker: could not save a turn recording', { err, turn: index }),
    );
  };
  /**
   * A turn's number and its place in the order turns go to the host in, taken as it closes: an auto
   * turn, or a review draft (`draft`) the caller sent. `sending`: a committed send, which the page
   * hears goes out now.
   */
  const reserveTurn = (sending = false, draft?: number): TurnSlot & { turn: number } => {
    const turn = ++turns;
    const slot = turnTaking.reserve();
    if (sending && !ending) publish({ turn, status: 'sending' });
    return {
      turn,
      send: (text, take, cued) => {
        lastPosted = Math.max(lastPosted, turn);
        // The turn closed, before the host has answered: the page's mark, and the sent cue unless it played at the act.
        if (!sending && !ending) {
          publish(draft === undefined ? { turn, status: 'sending' } : { turn, status: 'sending', text, draft });
        }
        if (!cued) cue('sent');
        slot.send(text, sent(turn, text, take, draft));
      },
      lost: (reason, fields, take) => {
        slot.skip();
        if (ending) return;
        turnTaking.onTurnLost(reason, fields);
        publish({ turn, status: 'lost', reason });
        telemetry.turn({
          facts: take.facts,
          outcome: reason === 'stt' ? 'lost' : 'empty',
          reason: reason === 'stt' ? 'stt' : 'no_words',
          turn,
        });
        saveTurn(turn, take, '', { reason });
      },
      noise: (take) => {
        slot.skip();
        if (ending) return;
        telemetry.turn({ facts: take.facts, outcome: 'empty', reason: 'noise', turn });
        saveTurn(turn, take, '', { reason: 'noise' });
      },
      skip: () => slot.skip(),
    };
  };
  /** What the host made of a turn: the page's mark, the wide event and the recording. */
  const sent =
    (turn: number, text: string, take: TurnTake, draft?: number): TurnSent =>
    (host, postAt) => {
      if (host.accepted && host.id) turnsByHostId.set(host.id, turn);
      lastSettled = Math.max(lastSettled, turn);
      if (host.accepted) lastAccepted = Math.max(lastAccepted, turn);
      if (!host.accepted && host.turnKey && hostLossReason(host) === 'timeout') {
        setCapped(unconfirmed, host.turnKey, { turn, text });
      }
      publish(
        host.accepted ? { turn, status: 'sent', text } : { turn, status: 'lost', reason: hostLossReason(host), text },
      );
      telemetry.turn({
        facts: take.facts,
        outcome: host.accepted ? 'sent' : 'lost',
        ...(host.accepted ? {} : { reason: `host_${hostLossReason(host)}` }),
        turn,
        ...(draft !== undefined ? { draft } : {}),
        postAt,
        hostAt: Date.now(),
        ...(host.status !== undefined ? { hostStatus: host.status } : {}),
      });
      saveTurn(turn, take, text, { host });
    };
  const transcriber = deps.transcriber({
    apiKey: geminiKey,
    model: meta.sttModel,
    // The names (the host trimmed, deduplicated and capped them) and the commands, which the
    // transcription does not hear reliably unless they are in its vocabulary.
    vocabulary: [
      ...new Set([...(meta.vocabulary ?? []), ...(wakeOfMeeting ? [wakeOfMeeting.phrase] : []), ...COMMAND_VOCABULARY]),
    ],
    languageCodes: languages.codes,
    sampleRate: INPUT_SAMPLE_RATE,
    onInterim: (text) => callTurns.onInterim(text),
    log: callLog,
    ...(transcriptDebug ? { debug: true } : {}),
  });
  const callTurns: CallTurns = new CallTurns(
    {
      transcriber,
      reserve: (sending) => reserveTurn(sending),
      ended: (facts, outcome, reason) => {
        if (!ending) telemetry.turn({ facts, outcome, reason });
      },
      drop: (dropped, text, lone) => {
        if (ending) return;
        callVoice?.publishDropped(
          lone ? { dropped, text, command: lone.command, segment: captionSegment(lone.segment) } : { dropped, text },
        );
      },
      cue,
      caption: (segment, text, final, mark) => {
        if (!ending) callVoice?.caption(segment, text, final, mark);
      },
      countdown: new SendCountdown((value) => callVoice?.setPending(value), meta.silenceMs),
      changed: () => review?.republish(),
      hold: (open) => turnTaking.setCaptureOpen(open, 'turn'),
      noTurn: () => turnTaking.releaseTurn(),
      unheard: () => {
        if (!ending && !review?.reviewing) callVoice?.publishUnheard();
      },
      log: callLog,
    },
    {
      silenceMs: meta.silenceMs,
      names: wakeOfMeeting ? [wakeOfMeeting.name] : [meta.agentName, ...(meta.wakeNames ?? [])],
      limits: awakeLimits(deps.env),
      record,
      ...(transcriptDebug ? { debug: true } : {}),
    },
  );
  // A meeting has no page to set the switches: the agent takes a turn only when addressed, and a send
  // word ends it, as on the page with "a pause also sends" off, unless the meeting asked for the pause.
  if (wakeOfMeeting) {
    callTurns.configure(true, wakeOfMeeting.pauseSends);
    callLog.info('voice-mode worker: a meeting', {
      wakePhrase: wakeOfMeeting.phrase,
      pauseSends: wakeOfMeeting.pauseSends,
    });
  }
  if (recordCall) {
    callRecording = new CallRecording(
      recordings,
      { callId: meta.callId, lineId: meta.lineId, agent: meta.agentName },
      callLog,
    );
  }
  try {
    callVoice = await tracks.open(
      {
        providerKeys,
        ...(record ? { recordReplies: true } : {}),
        ...(envSwitch(deps.env.VOICE_MODE_TTS_DEESS) ? { deess: true } : {}),
        ...(envSwitch(deps.env.VOICE_MODE_TTS_NOTCH) ? { notch: true } : {}),
        ...(deps.voiceNames ? { voiceDetails: (choice) => deps.voiceNames!.details(choice) } : {}),
        spoke: (line, pcm) => {
          // TurnTaking labels every line before it plays.
          const label = speakingLine;
          if (!label) return;
          const { reply } = label;
          if (pcm) {
            void writeReplyRecording(recordings, { agent: meta.agentName, callId: meta.callId }, reply, pcm).catch(
              (err: unknown) => callLog.warn('voice-mode worker: could not save a reply recording', { err, reply }),
            );
          }
          telemetry.reply({
            reply,
            kind: label.notice ? 'notice' : 'reply',
            ...(typeof label.turn === 'number' ? { turn: label.turn, part: label.part } : {}),
            ...line,
            ...(pcm ? { recorded: true } : {}),
          });
        },
      },
      {
        onAudio: (pcm) => {
          // Scored only while it can open a turn: waiting in auto, and not while an agent line plays.
          wakeWord?.listen(callTurns.spotting);
          spotter?.push(pcm);
          const heard = callTurns.audio(pcm);
          callRecording?.push(heard);
        },
        onVad: (at, quietFrom) => callTurns.onVad(at, quietFrom),
        onSpeech: (speaking, at) => {
          callerSpeaking = speaking;
          callTurns.onSpeech(speaking, at);
          if (review?.reviewing) return;
          turnTaking.onCallerSpeaking(speaking);
          // Speech that opened no turn for the agent (before the wake phrase, under a reply) holds no reply.
          if (!speaking && !callTurns.turnOpen) turnTaking.releaseTurn();
        },
        onAgentSpeaking: (speaking) => {
          agentSpeaking = speaking;
          if (speaking && typeof speakingLine?.turn === 'number') telemetry.replyStarted(speakingLine.turn);
          callTurns.onAgentSpeaking(speaking);
          updateTyping();
          // The speaking state reaches the page first, then "working" lets go: no flash of listening
          // before the reply's audio, nor of working after a short line. A line that ended sooner lets
          // its successor's hold be.
          clearTimeout(replyHoldTimer);
          if (speaking) {
            replyHoldTimer = setTimeout(() => turnTaking.replyHeard(), REPLY_HOLD_MS);
            replyHoldTimer.unref?.();
          }
          review?.onAgentSpeaking(speaking);
        },
        onClosed: (reason) => void end(reason, true),
      },
    );
  } catch (err) {
    turnTaking.close();
    callTurns.close();
    transcriber.close();
    await callRecording?.close();
    return abandon('could not set up the call audio', { err });
  }
  if (!ending) {
    try {
      // The spotter counts the audio it was pushed, from now on; the turns count it from the call's start.
      spotterFrom = callTurns.position;
      spotter = deps.wakeWord?.({
        onDetect: (score, window) => {
          const end = window.end + spotterFrom;
          callLog.info('voice-mode worker: wake word spotted', {
            score: Math.round(score * 1000) / 1000,
            scoredMsAgo: Math.round(msOf(callTurns.position - end)),
          });
          callRecording?.wake({ streamMs: Math.round(msOf(end)), score: Math.round(score * 1000) / 1000 });
          if (ending || review?.reviewing) return;
          callTurns.onWake(end);
        },
        onError: (err) => {
          callLog.warn(
            'voice-mode worker: the wake word spotter stopped; "hey <agent>" in the transcript opens a turn',
            {
              err,
            },
          );
          wakeWord = undefined;
          callTurns.useWakeWord(undefined);
        },
      });
    } catch (err) {
      callLog.warn('voice-mode worker: could not start the wake word spotter', { err });
    }
    const loading = spotter;
    if (loading) callTurns.loadWakeWord(loading.phrase);
    loading?.ready.then(
      () => {
        if (ending) return;
        wakeWord = loading;
        callTurns.useWakeWord(loading.phrase);
        callLog.info('voice-mode worker: wake word ready', { phrase: loading.phrase, threshold: loading.threshold });
      },
      (err: unknown) => {
        // A call that ended while the models loaded closed the spotter: nothing failed.
        if (ending) return;
        callTurns.useWakeWord(undefined);
        callLog.warn('voice-mode worker: no wake word model; "hey <agent>" in the transcript opens a turn', {
          err: err instanceof Error ? err.message : String(err),
        });
      },
    );
  }
  const reviewSession = callVoice.review;
  // A call that ended while its audio was set up gets no review controls.
  if (!ending) {
    const control = new ReviewControl({
      voice: callTurns,
      publishReview: (state) => reviewSession.publishReview(state),
      post: (text, draft, take) => {
        const slot = reserveTurn(false, draft);
        slot.send(text, take, false);
        return slot.turn;
      },
      lastPosted: () => lastPosted,
      setCaptureOpen: (open) => turnTaking.setCaptureOpen(open),
      resetCaller: () => turnTaking.resetCaller(),
      configure: (req) => {
        if (req.cues !== undefined) cuesOn = req.cues;
        if (req.typing !== undefined) typingWanted = req.typing;
        updateTyping();
        callTurns.configure(req.wake ?? callTurns.state.on, req.pauseSends ?? callTurns.state.pauseSends);
        const { on: wake, pauseSends } = callTurns.state;
        callLog.info('voice-mode worker: settings', { wake, pauseSends, typing: typingWanted, cues: cuesOn });
        cues.settings();
        if (!req.tts) return undefined;
        return callVoice?.selectTts ? callVoice.selectTts(req.tts, req.gen) : 'tts_unavailable';
      },
      wakeState: () => callTurns.state,
      cue,
      ended: (draft, take, outcome, reason) => telemetry.turn({ facts: take?.facts, outcome, reason, draft }),
      log: callLog,
    });
    review = control;
    reviewSession.serve(async (op, payload, callerIdentity) => {
      const req = callerIdentity === meta.callerIdentity ? readReviewRequest(payload) : null;
      // Only the caller drives the call; anything else is not an operation at all.
      if (!req) throw new Error('not a review request from the caller');
      return JSON.stringify(await control.handle(op, req));
    });
  }
  if (!ending) cues.armReady();
  // Defense in depth: the host ends the call on time; this stops a worker that lost the host.
  const deadline = setTimeout(
    () => void end('duration limit (worker)', true),
    meta.maxDurationMs + WORKER_DEADLINE_GRACE_MS,
  );
  deadline.unref?.();
  ctx.addShutdownCallback(async () => {
    clearTimeout(deadline);
    await end('job shutdown', true, true);
  });
  /** Set while the caller's identity is gone and may still rejoin. */
  let callerGone: ReturnType<typeof setTimeout> | undefined;
  ctx.room.on(RoomEvent.ParticipantConnected, (participant) => {
    if (participant.identity !== meta.callerIdentity || !callerGone) return;
    clearTimeout(callerGone);
    callerGone = undefined;
    callLog.info('voice-mode worker: the caller rejoined', { sid: participant.sid });
    // The review state goes out as data: the new instance has not heard it. Its audio and RPCs
    // follow the identity on their own.
    review?.republish();
  });
  ctx.room.on(RoomEvent.ParticipantDisconnected, (participant) => {
    if (participant.identity !== meta.callerIdentity || ending) return;
    const reason = participant.disconnectReason;
    const waitMs = callerRejoinWaitMs(reason);
    if (!waitMs) return void end('caller left', true);
    callLog.info('voice-mode worker: the caller dropped, waiting for it to rejoin', {
      sid: participant.sid,
      reason: reason === undefined ? 'unknown' : DisconnectReason[reason],
      waitMs,
    });
    clearTimeout(callerGone);
    callerGone = setTimeout(() => {
      callerGone = undefined;
      void end('caller left', true);
    }, waitMs);
    callerGone.unref?.();
  });
  // The caller may have left while the call was being set up.
  if (!ctx.room.remoteParticipants.has(meta.callerIdentity)) void end('caller left', true);

  host
    .events((event) => {
      if (event.type === 'end') void end(`host: ${event.reason}`, false);
      else if (event.type === 'reply') {
        // A host id this worker never sent: not known, so no label.
        const turn = typeof event.turn === 'string' ? turnsByHostId.get(event.turn) : event.turn;
        // Any agent message after the turns the host took answers the "did it get it" question.
        pickedUp = Math.max(pickedUp, lastAccepted, typeof turn === 'number' ? turn : 0);
        turnTaking.onReply(event.text, turn);
        // A reply to an earlier turn: a newer one the host took still awaits its own.
        if (typeof turn === 'number' && turn < lastAccepted) turnTaking.expectReply();
      } else if (event.type === 'thinking') turnTaking.onThinking();
      else if (event.type === 'working') {
        turnTaking.onThinking(true);
        // The runner works on what reached it after the newest turn the host took: the page's
        // working status, once per turn. While a newer turn awaits the host's answer the pickup could
        // be read as that one's, so it waits for the next tick.
        if (lastAccepted > pickedUp && lastSettled === lastPosted) {
          pickedUp = lastAccepted;
          publish({ turn: lastAccepted, status: 'working' });
        }
      } else if (event.type === 'chat') turnTaking.onChat(event.chat);
      else if (event.type === 'turn-stored') {
        turnTaking.stored(event.turnKey, event.id);
        const late = unconfirmed.get(event.turnKey);
        if (!late) return;
        unconfirmed.delete(event.turnKey);
        turnsByHostId.set(event.id, late.turn);
        lastAccepted = Math.max(lastAccepted, late.turn);
        if (late.turn > pickedUp) turnTaking.expectReply();
        callLog.info('voice-mode worker: a timed-out turn reached the agent after all', { turn: late.turn });
        // The page's mark for this turn goes from "not confirmed" to "sent".
        publish({ turn: late.turn, status: 'sent', text: late.text });
      }
    }, hostLink.signal)
    .then(
      () => end('host link closed', true),
      (err: unknown) => {
        if (!ending) log.warn('voice-mode worker: host link failed', { ...callFields, err });
        return end('host link failed', true);
      },
    )
    .catch(() => undefined);
}

// agents-js's EOT_INFERENCE_METHOD (inference/eot/runner.ts), which it does not export.
const LOCAL_EOT_INFERENCE_METHOD = 'lk_eot_audio';

/**
 * Keeps agents-js from forking its shared inference process. AgentServer's constructor registers the
 * local end-of-turn model runner whenever the native binding loads, and a registered runner forks a
 * process that loads the model (~330 MB RSS) for good. Calls end turns on VAD and pauses, never on
 * that model. A non-enumerable entry under the runner's method makes the registration a no-op while
 * the executor, which counts enumerable keys, sees no runner and forks nothing.
 */
export function skipLocalTurnDetectorProcess(): void {
  Object.defineProperty(InferenceRunner.registeredRunners, LOCAL_EOT_INFERENCE_METHOD, {
    value: 'disabled',
    enumerable: false,
    configurable: true,
  });
}

export default defineAgent({
  // Loaded once per idle job process, before a call is assigned to it.
  prewarm: async (proc: JobProcess) => {
    const userData = proc.userData as WorkerUserData;
    userData.vad = await loadVad();
    // Decoded ahead of the call; a failure is only no typing sound, said when a call wants it.
    await loadTypingSound().catch(() => undefined);
  },
  entry: (ctx) => runCall(ctx),
});

// Imported by the job processes and by tests too; only the worker's own entrypoint runs the CLI.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = workerEnv([
    ...PHONE_ENV_KEYS,
    'LIVEKIT_URL',
    'LIVEKIT_WORKER_URL',
    'LIVEKIT_API_KEY',
    'LIVEKIT_API_SECRET',
    'LIVEKIT_AGENT_NAME',
    'LIVEKIT_HOST_URL',
    'VOICE_MODE_WORKER_HEALTH_PORT',
    'VOICE_MODE_RECORDINGS_DAYS',
    'VOICE_MODE_CALL_RECORDING',
    'VOICE_MODE_TRANSCRIPT_DEBUG',
  ]);
  // agents-js initializes its logger once the CLI runs a command; console until then.
  let hostUrl: string;
  try {
    hostUrl = liveKitHostUrl(env);
  } catch (err) {
    console.error(`voice-mode worker: ${(err as Error).message}`);
    process.exit(1);
  }
  console.info(
    `voice-mode worker: protocol v${LIVEKIT_PROTOCOL_VERSION}, dispatch name ${env.LIVEKIT_AGENT_NAME || DEFAULT_LIVEKIT_AGENT_NAME}, host URL ${hostUrl} (LIVEKIT_HOST_URL)${envSwitch(env.VOICE_MODE_TRANSCRIPT_DEBUG, ['1']) ? ', transcript debug on (VOICE_MODE_TRANSCRIPT_DEBUG)' : ''}`,
  );
  // agents-js's default ("adaptive") enables the debugger domain on a job's first loop stall to
  // sample stacks: that blocks the loop another ~250 ms mid-call and slows the call's JS by ~15%
  // from then on. Set the variable to sample anyway; the job processes inherit it.
  process.env.LIVEKIT_AGENTS_LOOP_BLOCK_STACKS ??= 'never';
  // Every job prepares agents-js's LiveKit Cloud trace pipeline with keys read from process.env, and
  // logs an error per call without them; the job processes inherit these. Nothing uploads unless a
  // session turns recording on, which no call does.
  if (env.LIVEKIT_API_KEY && env.LIVEKIT_API_SECRET) {
    process.env.LIVEKIT_API_KEY ??= env.LIVEKIT_API_KEY;
    process.env.LIVEKIT_API_SECRET ??= env.LIVEKIT_API_SECRET;
  }
  const keepDays = recordingDays(env.VOICE_MODE_RECORDINGS_DAYS);
  if (keepDays > 0) {
    const prune = () =>
      void pruneRecordings(recordingsRoot(), keepDays).then(
        (removed) => removed > 0 && console.info(`voice-mode worker: pruned ${removed} turn recording files`),
        (err: unknown) => console.warn('voice-mode worker: pruning turn recordings failed', err),
      );
    console.info(`voice-mode worker: recording caller turns to ${recordingsRoot()}, kept ${keepDays} days`);
    prune();
    setInterval(prune, DAY_MS).unref();
  }
  skipLocalTurnDetectorProcess();
  cli.runApp(
    new ServerOptions({
      agent: fileURLToPath(import.meta.url),
      agentName: env.LIVEKIT_AGENT_NAME || DEFAULT_LIVEKIT_AGENT_NAME,
      wsURL: env.LIVEKIT_WORKER_URL || env.LIVEKIT_URL,
      apiKey: env.LIVEKIT_API_KEY,
      apiSecret: env.LIVEKIT_API_SECRET,
      // Health endpoint on loopback only, off agents-js's default 8081.
      host: '127.0.0.1',
      port: Number(env.VOICE_MODE_WORKER_HEALTH_PORT || 8089),
      numIdleProcesses: 1,
      // agents-js marks a production worker full at 70% CPU of the whole host, so unrelated work on the
      // box refused every call; the one worker never hands a call elsewhere anyway.
      loadThreshold: Infinity,
      // On SIGTERM the worker takes no new calls and gives running ones this long before closing
      // them; a call can run up to VOICE_MODE_MAX_CALL_SECONDS, so a restart cuts longer ones short.
      drainTimeout: 60_000,
      // Never throws and always answers: agents-js logs the whole job, metadata included, when a
      // request function fails or leaves the request unanswered. A job of another protocol version
      // is taken too, to tell the caller's page the service is updating.
      requestFunc: async (req) => {
        let name: string;
        try {
          name = readJobHeader(req.job.metadata).agentName ?? DEFAULT_LIVEKIT_AGENT_NAME;
        } catch {
          return req.reject();
        }
        await req.accept(name).catch(() => req.reject().catch(() => undefined));
      },
    }),
  );
}
