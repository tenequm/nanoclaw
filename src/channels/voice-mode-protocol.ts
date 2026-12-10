/**
 * What the voice host (`voice-mode-livekit.ts`) and the LiveKit worker
 * (`../voice-mode-worker.ts`) share. Dependency-free on purpose: the worker
 * imports it, and must not load the host's database and channel modules.
 */
import { createHmac } from 'node:crypto';

import type { TtsChoice } from '../voice-mode-tts.js';
import type { ChoiceDetails } from './voice-mode-tts-catalog.js';

export const DEFAULT_LIVEKIT_AGENT_NAME = 'nanoclaw-voice-mode';

/**
 * `promise`'s value, or `fallback` once `ms` passed first. The timer is cleared either way and never
 * holds the process open; a rejection of `promise` before then rejects.
 */
export async function settleWithin<T, F>(promise: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<F>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The host pings the worker's event stream this often, so silence means a dead link. */
export const PING_INTERVAL_MS = 15_000;
/** The worker drops the host link after this long without a line: three missed pings. */
export const HOST_SILENCE_MS = 3 * PING_INTERVAL_MS;
/** How long a caller's room token can be used to join, from when the host mints it. */
export const CALLER_TOKEN_TTL_SECONDS = 120;

/** How long the worker waits for the host to answer one of its POSTs (a turn included). */
export const WORKER_REQUEST_TIMEOUT_MS = 10_000;

/**
 * Wire version of the job metadata and the worker's attribute and topic names; host and worker
 * must agree, so they ship and restart together.
 */
export const LIVEKIT_PROTOCOL_VERSION = 6;
/** The worker's participant attribute with LIVEKIT_PROTOCOL_VERSION; native clients log it with a call. */
export const CALL_PROTOCOL_ATTRIBUTE = 'nanoclaw.voice-mode.protocol';
/**
 * On app Jev calls the agent advertises "1" here and serves the caller's interrupt RPC at the same name.
 * The app mutes roomio_audio and sends { heard, cutAtMs, micMs, playedMs }. heard contains words from
 * the cut onward. Both required timestamps are milliseconds on the same caller mic clock: the word
 * onset and the reading at send time. playedMs is the speech playout position in ms, or null if unknown.
 * The reply is { ok: true } for an accepted or repeated cut, or { ok: false, reason: string }.
 */
export const CALL_INTERRUPT = 'nanoclaw.voice-mode.interrupt';

/** Transcription over the Gemini Live API, verbatim, one manual activity per caller turn. */
export const DEFAULT_VOICE_STT_MODEL = 'gemini-3.5-transcribe-live';
/** Silence that ends the caller's turn; shorter pauses mid-thought keep it open. */
export const DEFAULT_VOICE_SILENCE_MS = 2500;

/** The languages callers speak when VOICE_MODE_LANGUAGES is unset (BCP-47; the first is the default). */
export const DEFAULT_VOICE_LANGUAGES: readonly string[] = ['uk-UA', 'en-US'];
const MAX_VOICE_LANGUAGES = 4;

/**
 * VOICE_MODE_LANGUAGES: comma-separated BCP-47 codes (`uk-UA,en-US`), the first the call's default.
 * They are the transcription's language hints and shape the agents' language notes. Invalid
 * entries are dropped; none left means the default.
 */
export function parseVoiceLanguages(raw: string | undefined): string[] {
  const out: string[] = [];
  for (const entry of (raw ?? '').split(',')) {
    const code = entry.trim();
    if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(code)) continue;
    if (out.some((c) => c.toLowerCase() === code.toLowerCase())) continue;
    if (out.length < MAX_VOICE_LANGUAGES) out.push(code);
  }
  return out.length > 0 ? out : [...DEFAULT_VOICE_LANGUAGES];
}

/** The primary language subtag of a BCP-47 code, lowercased (`uk-UA` -> `uk`). */
export function baseLanguage(code: string): string {
  return code.split('-')[0].toLowerCase();
}

export const PHONE_CALLEE_IDENTITY = 'callee';
export const PHONE_NUMBER_PATTERN = /^\+[1-9]\d{7,14}$/;
export const PHONE_ASK_REPLY_MS = 40_000;
export const PHONE_ASK_HOLD_MS = 50_000;
export const PHONE_ASK_TIMEOUT_MS = 60_000;

export interface PhoneJobMetadata {
  v: number;
  callId: string;
  callerIdentity: typeof PHONE_CALLEE_IDENTITY;
  agentName: string;
  phone: true;
}

export const PHONE_CALL_STATUSES = ['answered', 'not_answered', 'failed'] as const;
export const PHONE_OUTCOMES = ['achieved', 'declined', 'callback', 'no_human', 'other'] as const;
export const PHONE_MAX_CALL_MS = 8 * 60_000;
/** The shortest per-call cap a brief may ask for. */
export const PHONE_MIN_CALL_S = 30;
/** Who speaks first once the call is answered: the callee (a business says its name), or the agent at once. */
export const PHONE_OPENINGS = ['callee_first', 'agent_first'] as const;
/** What the agent does when voicemail answers. */
export const PHONE_VOICEMAIL = ['hang_up', 'leave_message'] as const;
/** How long a `callee_first` pickup may stay silent before the agent greets: default and bounds. */
export const PHONE_SILENCE_MS = { default: 4000, min: 1000, max: 10_000 } as const;
/** Longest voicemail message a brief may carry. */
export const PHONE_VOICEMAIL_MAX_CHARS = 500;
/** A call's cap on talk time after the callee answers: the brief's `maxDurationS`, never above PHONE_MAX_CALL_MS. */
export function phoneCallCapMs(maxDurationS?: number): number {
  return Math.min(PHONE_MAX_CALL_MS, (maxDurationS ?? Infinity) * 1000);
}
/** A Gemini preset voice id as voices.list returns them: lowercase, digits and hyphens (`en-us-techagent-4`, `kore`). */
export const PHONE_VOICE_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** What the worker receives as job metadata. Nothing secret: agents-js logs the whole job on some paths. */
export interface LiveKitJobMetadata {
  /** LIVEKIT_PROTOCOL_VERSION; a worker of another version tells the page it is updating and leaves. */
  v: number;
  callId: string;
  lineId: string;
  agentName: string;
  callerName: string;
  callerIdentity: string;
  /** The host confirms each Jev reply immediately before its first audio. */
  confirmPlayout?: true;
  /** Jev voice calls supporting explicit turn release: OVER_WORDS, in display order. */
  overWords?: string[];
  /** A call started through the app API. */
  appCall?: boolean;
  /** Spelling hints for the transcription: VOICE_MODE_VOCABULARY plus the agent's voice.vocabulary.txt. */
  vocabulary: string[];
  /** VOICE_MODE_LANGUAGES: the transcription's language hints, the first the call's default; never empty. */
  languages: string[];
  /**
   * The agent's own voice.vocabulary.txt entries: besides `agentName`, the names the wake phrase
   * `hey <agent>` takes (another script or spelling of it, say). Absent when the file has none.
   */
  wakeNames?: string[];
  sttModel: string;
  /** The line's effective speech choice at call start. */
  tts: TtsChoice;
  silenceMs: number;
  /** Upper bound the worker enforces on itself if the host never ends the call. */
  maxDurationMs: number;
  joinTimeoutMs: number;
  /** A `/meet` call: the caller is the meeting's Recall bridge page. */
  meeting?: MeetingJob;
  /**
   * The call runs the jev loop (`/voice jev`, `/meet <link> jev`): no turn state machine; the worker
   * reports words (none on a meeting), speech marks and playback on `agent/jev`, and speaks only what
   * the host sends.
   */
  jev?: boolean;
  jevOverlapVerdict?: boolean;
  /** The worker drops caller words without Silero's evidence of real speech (VOICE_MODE_JEV_SPEECH_GATE). */
  jevSpeechGate?: boolean;
  jevDuck?: boolean;
}

/**
 * What a jev call's worker reports on `POST agent/jev` as `{ callId, events: JevWorkerEvent[] }`,
 * in order. `at` is the worker's epoch ms; the host converts. Speaker attribution is the host's:
 * on `/voice jev` everything heard is the caller.
 */
export type JevWorkerEvent =
  /** The worker is finishing its outstanding transcriptions. */
  | { type: 'hangup'; at: number }
  /** Ordered with speech so both ends apply the setting at the same boundary. */
  | { type: 'listen'; on: boolean; at: number }
  /** Words heard: partials of one `uttId` update it, its final replaces it. */
  | { type: 'utterance'; uttId: string; text: string; final: boolean; contextOnly?: true; at: number }
  | { type: 'overlap'; requestId: string; replyId: string; played: string; text: string; at: number }
  /** VAD start or end of speech on the call's input. */
  | { type: 'speech'; on: boolean; uttId?: string; at: number }
  /** With `confirmPlayout`: a reply's first audio is ready and waits for the host's `allow_play` with `requestId`. */
  | { type: 'play_ready'; replyId: string; requestId: string; at: number }
  /**
   * What became of a `reply` with a `replyId`: started playing, played out, aborted by the reflex
   * or a `stop` (`cut_off`, with the approximate text that got out), or not synthesized (`failed`).
   */
  | {
      type: 'playback';
      replyId: string;
      state: 'started' | 'completed' | 'cut_off' | 'failed';
      delivered?: string;
      at: number;
    };

/** Most events one `agent/jev` POST carries; the worker batches what piles up while one is in flight. */
export const MAX_JEV_EVENTS_PER_POST = 64;
/** Most bytes of JSON one `agent/jev` POST body carries; the host refuses a larger one. */
export const MAX_JEV_POST_BYTES = 256 * 1024;

/** One transcribed turn the worker posts to the host's `agent/utterance`. */
export interface CallUtterance {
  text: string;
  /** The worker's key for the turn: a retry under it gets the first answer, not a second turn. */
  turnKey?: string;
}

/** What a meeting call's worker does differently. */
export interface MeetingJob {
  /** A pause ends a turn too, not only the send word. */
  pauseSends: boolean;
}

/**
 * The worker's participant attribute for what `lk.agent.state` cannot say (its session has no
 * LLM, so it never thinks): "1" while the host says the agent works on a turn, "" otherwise.
 */
export const CALL_THINKING_ATTRIBUTE = 'nanoclaw.voice-mode.thinking';
/** The worker's participant attribute: "1" when it cannot serve this host's protocol version. */
export const CALL_UPDATING_ATTRIBUTE = 'nanoclaw.voice-mode.updating';
/**
 * Text stream topic the worker sends JSON `CallTurnStatus` messages on, per caller turn, and a
 * `CallDroppedSpeech` for caller words it will never send.
 */
export const CALL_TURN_TOPIC = 'nanoclaw.voice-mode.turn';

/**
 * The room metadata the host sets when a mid-call `/voice` moves the call to another chat, so the
 * page's header follows it (the new call chat's label, or null when it has none), and again right
 * before it deletes the room, with why the call ended.
 */
export interface CallRoomMetadata {
  chat: string | null;
  end?: CallEndReason;
}

/**
 * What became of a caller turn: closed and on its way to the host (`sending`, once the closing
 * silence and the final transcript are in, or at a spoken send, before the host answers), sent to the agent, picked up
 * by it (`working`: after `sent`, at most once per turn, when the host's `working` event says the
 * agent's runner works on what reached it after that turn, and no reply to it came first), or lost
 * because the transcription failed (`stt`) or heard no words (`empty`), or the host refused it
 * (`rejected`, `rate_limited`) or did not answer (`timeout`). Every turn handed to the host says
 * `sending` first; one lost to the transcription does not.
 */
export interface CallTurnStatus {
  turn: number;
  status: 'sending' | 'sent' | 'working' | 'lost';
  reason?: 'stt' | 'rejected' | 'rate_limited' | 'timeout' | 'empty';
  /** The final transcript, when there is one; on `sending` only for a sent review draft. */
  text?: string;
  /** On a sent review draft's `sending`: its `CallDraft.id`, so the page shows that text as the turn. */
  draft?: number;
}

/**
 * Caller words that will never be sent, on the turn topic: dropped by a spoken discard
 * (`discarded`), heard while auto mode waits for the wake phrase (`unaddressed`), or a spoken
 * command with nothing open to act on (`command`: a send word or a discard phrase said alone), or
 * held by a turn the wake phrase opened that heard nothing more for too long (`asleep`).
 * `text` is what was heard, for the page to mark those caption lines. It carries no turn number, so
 * a page that does not know it ignores it. While an acoustic wake word waits, an `unaddressed` final
 * is reported a few seconds late: a wake word spotted just after it may make it the turn after all.
 */
export interface CallDroppedSpeech {
  dropped: 'discarded' | 'unaddressed' | 'command' | 'asleep';
  text: string;
  /** On `command`: which command had nothing to act on. */
  command?: CallCommand;
  /** On `command`: the `lk.segment_id` of its caption line. */
  segment?: string;
}

/**
 * On the turn topic: the caller started speaking while the agent's line played. Speech under the
 * agent's is not transcribed, so none of it reaches the agent; the page says so.
 */
export interface CallUnheardSpeech {
  unheard: 'agent_speaking';
}

/**
 * A review draft of more than this many UTF-8 bytes cannot be sent (the worker marks it `tooLong`, the
 * page and Hey Dan mirror it). It does not bound what the host takes: its utterance limit is the
 * larger MAX_UTTERANCE_TEXT_BYTES in voice-mode-livekit.ts, so a long spoken turn still goes.
 */
export const MAX_TURN_TEXT_BYTES = 8 * 1024;

/**
 * Review mode: the caller taps talk, speaks, taps done, reads the draft and sends or discards it;
 * nothing goes out on a pause. The worker's participant attribute is "1" when it runs review mode,
 * and the page offers it only then. The page drives it with the RPCs below on the worker, and the
 * worker sends every change of its `CallReviewState` on the topic.
 */
export const CALL_REVIEW_ATTRIBUTE = 'nanoclaw.voice-mode.review';
/** Text stream topic the worker sends one JSON `CallReviewState` on whenever it changes. */
export const CALL_REVIEW_TOPIC = 'nanoclaw.voice-mode.review';
/** The RPC methods the worker registers for the page; each takes a `ReviewRequest` and answers a `ReviewReply`. */
export const REVIEW_RPC = {
  mode: 'nanoclaw.voice-mode.mode',
  talk: 'nanoclaw.voice-mode.talk',
  done: 'nanoclaw.voice-mode.done',
  send: 'nanoclaw.voice-mode.send',
  discard: 'nanoclaw.voice-mode.discard',
  /** Auto mode's spoken-command settings and the cue switch (`ReviewRequest.wake`, `.pauseSends`, `.cues`). */
  settings: 'nanoclaw.voice-mode.settings',
} as const;
export type ReviewOp = keyof typeof REVIEW_RPC;

export type TurnMode = 'auto' | 'review';

/**
 * One review turn: `recording` from talk to done (the caller's audio reaches the transcription),
 * `finishing` while the transcription is flushed, then the frozen text: `ready` to send, `empty`
 * (nothing heard) or `failed` (the transcription did not finish; `text` is unverified). `tooLong`:
 * over MAX_TURN_TEXT_BYTES. `reason`: it stopped without done, because a reply took the channel
 * (`agent`), or it is an open auto turn the caller switched to review (`switch`).
 */
export interface CallDraft {
  id: number;
  state: 'recording' | 'finishing' | 'ready' | 'empty' | 'failed';
  text: string;
  tooLong?: boolean;
  reason?: 'agent' | 'switch';
}

/**
 * Auto mode's spoken commands (CALL_COMMAND_WORDS): a send word at the end of an utterance sends the
 * turn now, a discard phrase there drops it, and with the wake switch `on` nothing is kept or sent until `hey <agent>`, or the
 * worker's acoustic wake word (`CallWakeState.phrase`), is heard (`waiting` until then). After the
 * wake phrase only a spoken send sends, unless `pauseSends` lets the closing silence send too. The
 * worker advertises CALL_COMMANDS_VERSION for the `settings` RPC. App Jev calls also accept settings
 * but leave CALL_COMMAND_WORDS_ATTRIBUTE empty since the host directs their turns. A plain worker starts
 * wake-gated until a client's `settings` say otherwise, so a page that does not know its value sends
 * none and leaves it waiting for words the page never names: reload the page with the worker.
 */
export const CALL_COMMANDS_ATTRIBUTE = 'nanoclaw.voice-mode.commands';
/**
 * The commands' vocabulary: `zulu`, `copy` and `copy that` with the words announced in
 * CALL_COMMAND_WORDS_ATTRIBUTE. A current page drives "2" and "3" alike and takes the words from that
 * attribute; a page that accepts only "2" offers no commands and sends no `settings` to a "3" worker,
 * which then stays wake-gated until that page is reloaded.
 */
export const CALL_COMMANDS_VERSION = '3';

export type CallCommand = 'send' | 'discard';
/**
 * One spoken command as the caller says it (`say`, any script). `ownSentence`: it counts only as its
 * own sentence, the whole utterance or after punctuation. `hint`: a page's short hints quote it.
 */
export interface CallCommandWord {
  say: string;
  ownSentence?: true;
  hint?: true;
}
/** What the worker announces on CALL_COMMAND_WORDS_ATTRIBUTE, in display order. */
export interface CallCommandWords {
  v: 1;
  send: CallCommandWord[];
  discard: CallCommandWord[];
}
/**
 * The spoken commands, the one source: the worker matches transcripts against them, gives them to
 * the transcription as vocabulary, and announces them, so a page and an app quote the words it
 * hears instead of their own copy.
 */
export const CALL_COMMAND_WORDS: CallCommandWords = {
  v: 1,
  send: [
    { say: 'zulu', hint: true },
    { say: 'copy', ownSentence: true, hint: true },
    { say: 'copy that', ownSentence: true },
    { say: 'прийом' },
  ],
  discard: [{ say: 'scratch that', hint: true }, { say: 'discard turn' }, { say: 'discard this turn' }],
};
/**
 * Listen until over's release words as the app shows them (it quotes the first): the send words,
 * the `hint` ones first. The jev loop releases a draft on the same words by the same rules.
 */
export const OVER_WORDS: readonly string[] = [
  ...CALL_COMMAND_WORDS.send.filter((word) => word.hint),
  ...CALL_COMMAND_WORDS.send.filter((word) => !word.hint),
].map((word) => word.say);
/**
 * The worker's participant attribute with CALL_COMMAND_WORDS as compact JSON, set with
 * CALL_COMMANDS_ATTRIBUTE.
 */
export const CALL_COMMAND_WORDS_ATTRIBUTE = 'nanoclaw.voice-mode.command-words';
/**
 * Attributes of a caller caption (`lk.transcription`, segment `SG_turn_<n>`) whose text ends in a
 * spoken command, both or neither: the command (`send` or `discard`), and the caption's words before
 * it, a prefix of the text with the separators before the command trimmed ("" when the command was
 * said alone; the whole text when a final left the command out). On an interim, the command the
 * worker acts on if the caller stops now; on a final, the one it acted on: a sent final's text is
 * already only its words. A caption without them clears the line's mark: the command was words.
 */
export const CALL_CAPTION_COMMAND_ATTRIBUTE = 'nanoclaw.voice-mode.command';
export const CALL_CAPTION_WORDS_ATTRIBUTE = 'nanoclaw.voice-mode.words';
export interface CallWakeState {
  on: boolean;
  pauseSends: boolean;
  waiting: boolean;
  /**
   * The phrase that opens a turn when the worker spots a wake word in the audio (`hey livekit`);
   * absent when it matches `hey <agent>` in the transcript instead.
   */
  phrase?: string;
  /** How many times this call the wake phrase opened a turn; grows on every wake, so a page that missed the awake state still sees it. */
  heard?: number;
  /** How many times this call an open turn went back to waiting because nothing more was said; grows on every one. */
  slept?: number;
  /**
   * The last wake was the acoustic wake word, and the turn's transcription started right after the
   * phrase: no transcript of the turn has it.
   */
  cut?: boolean;
}

/** The phrase the bundled wake word model (livekit-wakeword's `hey_livekit`) listens for. */
export const DEFAULT_WAKE_PHRASE = 'Hey LiveKit';

/**
 * The wake phrase the page names: VOICE_MODE_WAKE_PHRASE, which says what the VOICE_MODE_WAKE_MODEL classifier
 * listens for (`Hey LiveKit`, the bundled model's, when unset; shown as written); null when VOICE_MODE_WAKE_MODEL is `off`,
 * and `hey <agent>` in the transcript opens a turn. The host tells the page before a call, the worker
 * during one (CallWakeState.phrase; none while a model that failed to load leaves `hey <agent>`).
 */
export function wakePhrase(env: { VOICE_MODE_WAKE_MODEL?: string; VOICE_MODE_WAKE_PHRASE?: string }): string | null {
  if (/^(off|none|0|false)$/i.test(env.VOICE_MODE_WAKE_MODEL?.trim() ?? '')) return null;
  return configuredWakePhrase(env) ?? DEFAULT_WAKE_PHRASE;
}

/** The name in VOICE_MODE_WAKE_PHRASE (`Hey Dan`: `Dan`, a bare `Jarvis`: `Jarvis`); null when it is not set. */
export function wakePhraseName(env: { VOICE_MODE_WAKE_PHRASE?: string }): string | null {
  const phrase = configuredWakePhrase(env);
  if (!phrase) return null;
  const [lead, ...rest] = phrase.split(' ');
  return rest.length && /^(hey|hei|hej|hi|hai|hay|ok|okay)[,!.]?$/i.test(lead) ? rest.join(' ') : phrase;
}

/** VOICE_MODE_WAKE_PHRASE as set, trimmed and single-spaced; null when it is not set. */
export function configuredWakePhrase(env: { VOICE_MODE_WAKE_PHRASE?: string }): string | null {
  return env.VOICE_MODE_WAKE_PHRASE?.trim().replace(/\s+/g, ' ') || null;
}

/**
 * The worker's review state; `seq` grows with every change, so the page keeps the newest.
 * `preparing`: talk is setting up the recording's transcription; it answers once that can take audio
 * (at most a few seconds), so the page keeps talk off meanwhile.
 */
export interface CallReviewState {
  seq: number;
  mode: TurnMode;
  draft: CallDraft | null;
  preparing?: true;
  /** Auto mode's wake switch, from a worker that understands spoken commands. */
  wake?: CallWakeState;
}

/** `gen` is the page's own operation counter, echoed back; `draft` names the draft an operation is for. */
export interface ReviewRequest {
  /** Jev voice settings only. Omission preserves the current mode. */
  listenUntilOver?: boolean;
  gen: number;
  draft?: number;
  /** For `mode`: the mode to switch to; absent, the worker only sends its state again. */
  mode?: TurnMode;
  /** With `mode`: the newest worker turn number the page had seen, to hear of a turn sent meanwhile. */
  afterTurn?: number;
  /** For `settings`: the wake switch, whether a pause sends after the wake phrase, and the sound cues. */
  wake?: boolean;
  pauseSends?: boolean;
  cues?: boolean;
  /** For `settings`: the typing sound while the agent works (on unless the page says off; cues off silence it too). */
  typing?: boolean;
  /** For `settings`: the speech choice from the next line on, for this call only (the line's saved one is unchanged). */
  tts?: { provider: string; model?: string; voice?: string };
}

/**
 * What the worker did. `seq`: the state that shows it, which the page waits for on the topic.
 * `draft`: the draft talk opened. `turn`: the turn number a sent draft got. `submitted`: on a switch
 * to review, a turn auto mode had already sent after `afterTurn`. `error`: why nothing happened.
 */
export interface ReviewReply {
  /** Together with overWords, confirms support for explicit release. */
  listenUntilOver?: boolean;
  /** The call's release words in display order (OVER_WORDS). */
  overWords?: string[];
  /** Current sound cue preference. */
  cues?: boolean;
  /** Current typing sound preference. */
  typing?: boolean;
  gen: number;
  ok: boolean;
  seq: number;
  draft?: number;
  turn?: number;
  submitted?: number;
  error?:
    | 'stale'
    | 'recording'
    | 'finishing'
    | 'draft_open'
    | 'agent_speaking'
    | 'not_review'
    | 'unsendable'
    | 'closed'
    | 'tts_invalid'
    | 'tts_unavailable';
}

/** The worker's participant attribute with its `CallVoiceState` as compact JSON. */
export const CALL_VOICE_ATTRIBUTE = 'nanoclaw.voice-mode.voice';
/**
 * JSON on the attribute: what speaks now, what is queued for the next line, and the request gen that
 * queued it. The worker sends each state again with both choices' names once it has looked them up,
 * and again when a name it could not get arrives later in the call.
 */
export interface CallVoiceState {
  v: 1;
  active: TtsChoice;
  pending?: TtsChoice;
  gen?: number;
  activeDetails?: ChoiceDetails;
  pendingDetails?: ChoiceDetails;
}

/**
 * The worker's participant attribute while a finished stretch of caller speech waits out the
 * closing silence before it is sent: `"<n>:<elapsedMs>:<silenceMs>"`, where n tells one wait from
 * the next and elapsedMs is how much of the silence had passed when it was set. "" otherwise:
 * speech resumed, the turn went out or was dropped, or the agent speaks.
 */
export const CALL_PENDING_ATTRIBUTE = 'nanoclaw.voice-mode.pending';
/**
 * The worker's sound cues go out on a second audio track of this name (the name agents-js's
 * BackgroundAudioPlayer used; the worker feeds the track itself now), apart from the agent's speech
 * track: a page plays it like the speech, and a cue never counts as the agent speaking. None plays
 * while the agent speaks.
 */
export const CALL_CUE_TRACK = 'background_audio';
/** Text stream topic the worker sends one JSON `CallReplyInfo` on right before each line it speaks, and again after one it could not. */
export const CALL_REPLY_TOPIC = 'nanoclaw.voice-mode.reply';

/**
 * What the next spoken line is: an agent message answering the caller's turn `turn` (the
 * `CallTurnStatus` number), one answering no turn of this call (`unprompted`), or the worker's
 * own notice (a lost turn, an unspeakable reply). `part` counts the messages answering that turn
 * so far; `more` is set when another line is already queued behind this one.
 */
export interface CallReplyInfo {
  reply: number;
  turn?: number;
  unprompted?: boolean;
  notice?: boolean;
  part?: number;
  more?: boolean;
  /**
   * Sent after the line, with the same `reply`: it could not be synthesized (the speech model
   * failed), so nothing was heard; `text` is what it would have said, for the page to show.
   */
  unspoken?: true;
  text?: string;
}

/**
 * Why the host ended a call, in the room metadata (`CallRoomMetadata.end`) right before it deletes the room.
 * `worker_restart`: the worker ended the call while it shut down (its `ended` POST carries `restart: true`);
 * `worker_gone`: it ended the call for any other reason, or its link to the host dropped.
 */
export const CALL_END_REASONS = [
  'limit_duration',
  'limit_daily',
  'newer_call',
  'revoked',
  'shutdown',
  'worker_restart',
  'worker_gone',
] as const;
export type CallEndReason = (typeof CALL_END_REASONS)[number];

/** The cues a jev voice call's host asks its worker to play (the worker's `CueKind`s of the same names). */
export const JEV_COMMAND_CUES = ['sent', 'discard', 'nope'] as const;
export type JevCommandCue = (typeof JEV_COMMAND_CUES)[number];

/** Why the host answers an overlap request without a verdict. */
export type OverlapFallback = 'cap' | 'error' | 'mid_band' | 'not_playing' | 'off';

/**
 * One line of the host-to-worker event stream: a complete agent message to
 * speak (`turn`: the host's utterance id of the caller turn it answers, null
 * when it answers none of this call's turns), the agent still working (from the
 * host's typing refresh), the agent's runner working on what reached it since
 * the call's latest turn (`working`, from the same refresh: the runner's own
 * turn report, stamped after that turn landed), whether the call now talks in a chat (`chat`; none
 * until it does), a turn answered 504 that the agent's session stored after all
 * (`turn-stored`: its `turnKey` and the host's utterance id), the end of the
 * call, or a keepalive. A worker ignores a type it does not know, so new types
 * need no version bump.
 *
 * On a jev call the host sends only replies to speak, each with a `replyId` its playback reports
 * name; `stop` aborts the line playing and drops the queue; `revoke` drops one queued line that has
 * not started (a newer wake replaced its turn; reported `cut_off` with nothing delivered, and a line
 * already playing plays on unless the reflex paused it, which cuts it); `words` says a participant's
 * words beyond acknowledgements arrived (`takesTurn`), the reflex's text confirmation where the
 * worker has no transcript of its own. A jev voice call also gets the loop's
 * `status`, the agent's `thinking` ticks and each spoken command's `cue`, which its worker plays its
 * cues and typing sound from.
 */
export type LiveKitHostEvent =
  | { type: 'reply'; text: string; turn?: string | null; replyId?: string }
  | { type: 'stop' }
  | { type: 'revoke'; replyId: string }
  | { type: 'words' }
  /** Jev's answer to the worker's `overlap` request; with no verdict, `reason` says why (the worker logs it). */
  | { type: 'overlap'; requestId: string; verdict: 'yield' | 'keep_talking' | null; reason?: OverlapFallback }
  | { type: 'thinking' }
  /** The answer to a jev worker's `play_ready`: the reply may start now. */
  | { type: 'allow_play'; replyId: string; requestId: string }
  | { type: 'working' }
  /** A jev voice call's state as the host's loop sees it: the worker plays its cues from it. */
  | { type: 'status'; status: 'heard' | 'thinking' | 'speaking' | 'idle' }
  /**
   * A jev voice call's spoken command, as the host's loop acted on it: `sent` as a turn goes out on a send word,
   * `discard` when a discard dropped words, `nope` when the command had nothing to act on.
   */
  | { type: 'cue'; cue: JevCommandCue }
  | { type: 'chat'; chat: boolean }
  | { type: 'turn-stored'; turnKey: string; id: string }
  | { type: 'end'; reason: string }
  | { type: 'ping' };

/**
 * The bearer secret for one call's worker routes, derived from the LiveKit API
 * secret both processes already hold, so it never travels in the dispatch.
 */
export function liveKitCallSecret(apiSecret: string, callId: string): string {
  return createHmac('sha256', apiSecret).update(`nanoclaw-voice-mode-call:${callId}`).digest('base64url');
}

/**
 * Where the worker reaches the host's webhook server; only ever from the worker's own settings. The
 * host answers the worker's routes for loopback peers only, and every request carries the call's
 * bearer secret and the caller's words, so anything but a local HTTP origin is a misconfiguration
 * and throws. The webhook server speaks plain HTTP: an https origin means a TLS proxy in between,
 * whose X-Forwarded-For the worker routes refuse. The error names the scheme and host only, never
 * credentials.
 */
export function liveKitHostUrl(env: { LIVEKIT_HOST_URL?: string; WEBHOOK_PORT?: string }): string {
  const raw = (env.LIVEKIT_HOST_URL || `http://127.0.0.1:${env.WEBHOOK_PORT || '3000'}`).replace(/\/+$/, '');
  let url: URL | null = null;
  try {
    url = new URL(raw);
  } catch {
    // Reported below.
  }
  const local =
    url !== null &&
    url.protocol === 'http:' &&
    /^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname) &&
    !url.username &&
    !url.password;
  if (!local) {
    const got = url
      ? `${url.protocol}//${url.host}${url.username || url.password ? ' with credentials' : ''}`
      : 'no URL';
    throw new Error(
      `LIVEKIT_HOST_URL must be a local http address such as http://127.0.0.1:3000 (got ${got}): point it directly at the host's webhook port, never through a proxy`,
    );
  }
  return raw;
}
