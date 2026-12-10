/**
 * Outbound phone calls: a speech-to-speech agent (Gemini Live) phones a business or a person for the
 * owner and works from a written brief. It is the fast half of LiveKit's subagent-delegation pattern: the
 * model on the line never waits on the owner's agent, it asks through a non-blocking tool and
 * keeps the callee company until the answer arrives.
 *
 * `runPhoneCall` is the call itself, given where the brief comes from and where questions and the
 * report go. Run as a program, this file is a stand-alone worker (`nanoclaw-phone-dev`) that takes
 * the brief from a simulation's `userdata` or the job metadata, for `lk agent simulate` and for a
 * first real call before the host is involved.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { type JobContext, ServerOptions, cli, defineAgent, llm, voice } from '@livekit/agents';
import * as google from '@livekit/agents-plugin-google';
import { Behavior, FunctionResponseScheduling, StartSensitivity } from '@google/genai';
import { RoomEvent } from '@livekit/rtc-node';
import { SipCallError, SipClient } from 'livekit-server-sdk';
import { z } from 'zod';

import {
  PHONE_ASK_TIMEOUT_MS,
  PHONE_CALLEE_IDENTITY,
  PHONE_CALL_STATUSES,
  PHONE_NUMBER_PATTERN,
  PHONE_OPENINGS,
  PHONE_OUTCOMES,
  PHONE_SILENCE_MS,
  PHONE_VOICEMAIL,
  phoneCallCapMs,
} from './channels/voice-mode-protocol.js';

const PHONE_DEV_AGENT_NAME = 'nanoclaw-phone-dev';
const DEFAULT_PHONE_MODEL = 'gemini-4-live';
/** Hey Dan lines' voice (LINE_DEFAULT_CHOICE in voice-mode-tts.ts), so a call sounds like the owner's assistant. */
export const DEFAULT_PHONE_VOICE = 'en-us-techagent-4';
// Native preset voices per call language; the rest use the default voice.
const PHONE_VOICES: Record<string, string> = { 'es-ES': 'es-es-csagent-6' };
const PHONE_RINGING_TIMEOUT_S = 40;
const SILENT_PICKUP_GREETING =
  'The call was answered but nobody has spoken. Say hello and introduce yourself as your instructions say.';
const AGENT_FIRST_GREETING = 'The call was just answered. Greet them and introduce yourself as your instructions say.';
// The trunk refused the number or our credentials: a retry cannot help, so these are failures, not "no answer".
const BROKEN_DIAL_CODES = new Set([401, 403, 404, 407, 484]);

/** What the owner's agent writes for one call. Free text, so it covers more than restaurants. */
export interface PhoneBrief {
  /** The number to dial, E.164. */
  to: string;
  /** Who is being called, as the agent should think of them ("Restaurante El Cine, Los Cristianos", "Sasha"). */
  callee: string;
  /** BCP-47 language of the call (`es-ES`). */
  language: string;
  /** Whose behalf the call is on; said in the AI disclosure. */
  onBehalfOf: string;
  instructions: string;
  /** A Gemini preset voice id the host checked; absent: the language's native voice, else DEFAULT_PHONE_VOICE. */
  voice?: string;
  /** Absent: `callee_first`. */
  opening?: (typeof PHONE_OPENINGS)[number];
  /** `callee_first` only: how long a silent pickup waits before the agent greets. */
  silenceMs?: number;
  /** Absent: `hang_up`, which the agent's own instructions cover. */
  voicemail?: (typeof PHONE_VOICEMAIL)[number];
  /** With `leave_message`: what to say after the tone, in the call's language. */
  voicemailMessage?: string;
  /** Talk time after the answer, under the host's maximum. */
  maxDurationS?: number;
}

interface PhoneOutcome {
  status: (typeof PHONE_OUTCOMES)[number];
  /** What was agreed or why not, in English. */
  summary: string;
  /** What the callee confirmed, word for word where it matters (date, time, party size, name). */
  confirmed?: string;
}

export interface PhoneReport {
  /** `answered`: a conversation took place; `not_answered`: busy, declined or rang out; `failed`: the trunk or the call broke. */
  status: (typeof PHONE_CALL_STATUSES)[number];
  /** What the agent recorded before the call ended; absent when it never did. */
  outcome?: PhoneOutcome;
  /** On a call that was not answered or failed: the carrier's SIP status, or what broke. */
  detail?: string;
  transcript: Array<{ role: 'agent' | 'callee'; text: string }>;
  durationMs: number;
}

interface PhoneDeps {
  brief: PhoneBrief;
  geminiKey: string;
  model?: string;
  voice?: string;
  /**
   * Places the call into `roomName` as PHONE_CALLEE_IDENTITY and resolves once it is answered; rejects with a
   * SipCallError when it is not. Absent when the callee is already in the room (a simulation).
   */
  dial?: (roomName: string) => Promise<void>;
  /** Puts a question to the owner's side; null when no answer came. */
  ask: (question: string, signal: AbortSignal) => Promise<string | null>;
  report: (report: PhoneReport) => Promise<void> | void;
  log: Pick<Console, 'info' | 'warn'>;
}

/** The callee's time zone from its number, for greetings and relative dates; mainland Spain otherwise. */
export function calleeTimeZone(to: string): string {
  if (/^\+34[89]2[28]/.test(to)) return 'Atlantic/Canary';
  if (/^\+3512(92|95|96)/.test(to)) return 'Atlantic/Azores';
  if (to.startsWith('+351')) return 'Europe/Lisbon';
  return 'Europe/Madrid';
}

/** The voice a call speaks with: the brief's, then the worker's override, then the language's native preset. */
export function phoneVoice(brief: Pick<PhoneBrief, 'voice' | 'language'>, override?: string): string {
  return brief.voice ?? override ?? PHONE_VOICES[canonicalLanguage(brief.language) ?? ''] ?? DEFAULT_PHONE_VOICE;
}

/** The brief's language as a canonical BCP-47 tag (`es-es` becomes `es-ES`); undefined when it is not one. */
function canonicalLanguage(language: string): string | undefined {
  try {
    return Intl.getCanonicalLocales(language)[0];
  } catch {
    return undefined;
  }
}

type GeminiSessionInternals = {
  pendingToolCallIds: Set<string>;
  startNewGeneration(): void;
  handleInputSpeechStarted(): void;
};

/**
 * agents-plugin-google 1.11.1 ends a generation at each tool call and takes every generation Gemini then opens on its
 * own for the callee speaking (livekit/agents-js#2593), so a mid-sentence record_outcome or end_call cut the agent's
 * own sentence. While a tool call is pending, only Gemini's `interrupted` counts as the callee speaking.
 */
function keepOwnSpeechAcrossToolCalls(model: google.realtime.RealtimeModel): google.realtime.RealtimeModel {
  const openSession = model.session;
  model.session = (...args) => {
    const session = openSession.apply(model, args);
    const internals = session as unknown as GeminiSessionInternals;
    const startNewGeneration = internals.startNewGeneration;
    const speechStarted = internals.handleInputSpeechStarted;
    let ownTurn = false;
    internals.startNewGeneration = () => {
      ownTurn = internals.pendingToolCallIds.size > 0;
      try {
        startNewGeneration.call(session);
      } finally {
        ownTurn = false;
      }
    };
    internals.handleInputSpeechStarted = () => {
      if (!ownTurn) speechStarted.call(session);
    };
    return session;
  };
  return model;
}

export function phoneInstructions(brief: PhoneBrief, now = new Date()): string {
  const timeZone = calleeTimeZone(brief.to);
  const today = now.toLocaleDateString('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone,
  });
  const time = now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone });
  const lines = [
    brief.instructions,
    '',
    `It is ${today}, ${time} local time.`,
    `Always say you are an AI assistant calling on behalf of ${brief.onBehalfOf}. Never pay or agree to a deposit, card guarantee or fee.`,
  ];
  // The approved message is the one voicemail hears; hang_up stays with the agent's own instructions.
  if (brief.voicemail === 'leave_message')
    lines.push(
      `If voicemail answers, wait for the tone, say this message once, then call record_outcome with no_human and end_call:\n${brief.voicemailMessage}`,
    );
  return lines.join('\n');
}

/**
 * The call: bring the voice up, dial (unless the callee is already there), talk from the brief, report. Resolves
 * when it is over. Gemini connects while the phone rings, so the agent can speak the moment the callee answers; until
 * then it hears nothing and is asked for nothing.
 */
export async function runPhoneCall(
  ctx: Pick<JobContext, 'connect' | 'room' | 'deleteRoom' | 'shutdown' | 'waitForParticipant' | 'addShutdownCallback'>,
  deps: PhoneDeps,
): Promise<void> {
  const { brief, log } = deps;
  const started = Date.now();
  const transcript: PhoneReport['transcript'] = [];
  let outcome: PhoneOutcome | undefined;
  let status: PhoneReport['status'] = 'failed';
  let detail: string | undefined;
  let finishing: Promise<void> | undefined;
  let endConversation!: () => void;
  const closed = new Promise<void>((resolve) => {
    endConversation = resolve;
  });
  let deadline: NodeJS.Timeout | undefined;
  let silentPickup: NodeJS.Timeout | undefined;
  let session: voice.AgentSession | undefined;

  const finish = (): Promise<void> => {
    endConversation();
    clearTimeout(deadline);
    clearTimeout(silentPickup);
    return (finishing ??= (async () => {
      const result = { status, outcome, detail, transcript: [...transcript], durationMs: Date.now() - started };
      try {
        try {
          await deps.report(result);
        } catch {
          await deps.report(result);
        }
      } catch (err) {
        log.warn('phone call: could not deliver final report after retry', { err });
      } finally {
        // Up since before the dial: an unanswered call must not leave its Gemini session open.
        await session?.close().catch((err: unknown) => log.warn('phone call: could not close the session', { err }));
        await ctx.deleteRoom().catch(() => undefined);
        ctx.shutdown('phone call ended');
      }
    })());
  };

  ctx.addShutdownCallback(finish);
  try {
    await ctx.connect();
    if (finishing) return;
    const identity = deps.dial ? PHONE_CALLEE_IDENTITY : undefined;
    const askAssistant = llm.tool({
      name: 'ask_assistant',
      description: `Ask ${brief.onBehalfOf}'s assistant something the task doesn't cover. The answer comes back to you; tell the person.`,
      parameters: z.object({
        question: z.string().describe('The question in English, with the options the person offered.'),
      }),
      onDuplicate: 'reject',
      execute: async ({ question }, { ctx: run, abortSignal }) => {
        await run.update(
          'The question was sent. Tell the person you are checking and ask them to hold a moment. Do not guess the answer.',
        );
        const answer = await deps
          .ask(question, AbortSignal.any([abortSignal, AbortSignal.timeout(PHONE_ASK_TIMEOUT_MS)]))
          .catch((err: unknown) => {
            log.warn('phone call: the question got no answer', { err });
            return null;
          });
        return answer
          ? `The owner's assistant answers: ${answer}`
          : 'No answer came. Do not commit to anything outside the task: say the owner will confirm by phone, and record a callback.';
      },
    });
    const recordOutcome = llm.tool({
      name: 'record_outcome',
      description:
        'Record the result once, before end_call. achieved only after they confirmed the time, party size and name; declined; callback (the owner must follow up); no_human; other.',
      parameters: z.object({
        status: z
          .enum(PHONE_OUTCOMES)
          .describe(
            'achieved: the task was agreed and confirmed; declined: they said no; callback: the owner has to follow up; no_human: a machine answered; other: anything else.',
          ),
        summary: z.string().describe('What was agreed or why not, in English.'),
        confirmed: z.string().optional().describe('What the person confirmed: date, time, party size, name.'),
      }),
      execute: async (result) => {
        outcome = result;
        // SILENT: Gemini takes the result without speaking again.
        return new llm.ToolResult(undefined, { replyRequired: false });
      },
    });

    const endCall = llm.tool({
      name: 'end_call',
      description: 'Hang up after you said goodbye.',
      parameters: z.object({}),
      execute: async (_args, { ctx: run }) => {
        run.speechHandle.addDoneCallback(() => void finish());
        return new llm.ToolResult(undefined, { replyRequired: false });
      },
    });

    const live = new voice.AgentSession({
      llm: keepOwnSpeechAcrossToolCalls(
        new google.realtime.RealtimeModel({
          model: deps.model ?? DEFAULT_PHONE_MODEL,
          apiKey: deps.geminiKey,
          voice: phoneVoice(brief, deps.voice),
          language: brief.language,
          // A short "okay" from the callee should not cut the voice off mid-sentence.
          realtimeInputConfig: {
            automaticActivityDetection: {
              startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_LOW,
              prefixPaddingMs: 300,
            },
          },
          // The plugin defaults to NON_BLOCKING only for some models, and Gemini ignores response scheduling
          // (SILENT for record_outcome and end_call) on BLOCKING tools; pin it for VOICE_MODE_PHONE_MODEL overrides.
          toolBehavior: Behavior.NON_BLOCKING,
          // The assistant's answer is spoken once the voice has finished its current sentence.
          toolResponseScheduling: FunctionResponseScheduling.WHEN_IDLE,
        }),
      ),
    });
    session = live;
    live.on(voice.AgentSessionEventTypes.ConversationItemAdded, ({ item }) => {
      if (item.type !== 'message' || (item.role !== 'assistant' && item.role !== 'user')) return;
      const text = item.textContent?.trim();
      if (text) transcript.push({ role: item.role === 'assistant' ? 'agent' : 'callee', text });
    });
    let sessionClosed = false;
    let ringing = Boolean(deps.dial);
    live.on(voice.AgentSessionEventTypes.Close, (event) => {
      sessionClosed = true;
      endConversation();
      // A callee who declines leaves the room too; the dial's own error says how that call ended.
      if (!ringing || finishing || event?.reason === voice.CloseReason.PARTICIPANT_DISCONNECTED) return;
      // Gemini dropped while it rang: deleting the room hangs up before anyone answers to silence.
      detail = 'the voice session closed before the call was answered';
      log.warn('phone call: session closed while ringing');
      void finish();
    });
    let someoneSpoke = false;
    live.on(voice.AgentSessionEventTypes.UserStateChanged, ({ newState }) => {
      if (newState === 'speaking') someoneSpoke = true;
    });
    live.on(voice.AgentSessionEventTypes.AgentStateChanged, ({ newState }) => {
      if (newState === 'speaking') someoneSpoke = true;
    });
    // Ringback and carrier announcements on the SIP leg never reach Gemini: it hears the line once it is answered.
    live.input.setAudioEnabled(false);
    const starting = live.start({
      agent: new voice.Agent({
        instructions: phoneInstructions(brief),
        tools: [askAssistant, recordOutcome, endCall],
      }),
      room: ctx.room,
      inputOptions: { participantIdentity: identity },
      // The default follows the job and, on LiveKit Cloud, uploads the call and reads keys from process.env.
      record: false,
    });

    if (deps.dial) {
      // A voice that fails while it rings hangs up before anyone answers to silence.
      starting.catch((err: unknown) => {
        if (finishing) return;
        status = 'failed';
        detail = err instanceof Error ? err.message : 'Phone worker failed';
        log.warn('phone call: session failed', { err });
        void finish();
      });
      try {
        await deps.dial(ctx.room.name!);
      } catch (err) {
        if (finishing) return;
        const sip = err instanceof SipCallError ? err : undefined;
        const code = sip?.sipStatusCode;
        if (code && !BROKEN_DIAL_CODES.has(code) && ((code >= 400 && code < 500) || (code >= 600 && code < 700)))
          status = 'not_answered';
        detail = sip && code ? `${code} ${sip.sipStatus ?? ''}`.trim() : (err as Error).message;
        log.warn('phone call: not connected', { code });
        return;
      }
      ringing = false;
      if (finishing) return;
      if (sessionClosed) {
        detail = 'the voice session closed before the call was answered';
        log.warn('phone call: session closed while ringing');
        return;
      }
    }
    status = 'answered';
    deadline = setTimeout(() => {
      log.warn('phone call: over its time limit; hanging up');
      void finish();
    }, phoneCallCapMs(brief.maxDurationS));
    await starting;
    if (finishing || sessionClosed) return;

    // A callee who hangs up while the session is still starting never arrives here: stop waiting once it closes.
    const callee = await Promise.race([ctx.waitForParticipant(identity), closed.then(() => undefined)]);
    if (finishing || !callee) return;
    // agents-js closes the session only for some disconnect reasons; a dropped SIP leg must end the call too.
    ctx.room.on(RoomEvent.ParticipantDisconnected, (participant) => {
      if (participant.identity === callee.identity) void finish();
    });
    if (!ctx.room.remoteParticipants.has(callee.identity)) return;
    live.input.setAudioEnabled(true);
    const greet = (instructions: string, what: string) => {
      try {
        live.generateReply({ instructions });
      } catch (err) {
        // A session already closing throws here, inside a timer, where it would kill the job before its report.
        log.warn(`phone call: could not greet ${what}`, { err });
      }
    };
    if (brief.opening === 'agent_first') greet(AGENT_FIRST_GREETING, 'on pickup');
    else
      silentPickup = setTimeout(() => {
        if (someoneSpoke || finishing) return;
        greet(SILENT_PICKUP_GREETING, 'a silent pickup');
      }, brief.silenceMs ?? PHONE_SILENCE_MS.default);
    await closed;
  } catch (err) {
    status = 'failed';
    detail = err instanceof Error ? err.message : 'Phone worker failed';
    log.warn('phone call: session failed', { err });
  } finally {
    await finish();
  }
}

/** Dials `brief.to` through the project's outbound trunk; for PhoneDeps.dial. */
export function sipDial(
  env: Record<string, string | undefined>,
  brief: PhoneBrief,
): (roomName: string) => Promise<void> {
  return async (roomName) => {
    if (typeof brief.to !== 'string' || !PHONE_NUMBER_PATTERN.test(brief.to))
      throw new Error('Use an E.164 number with 8 to 15 digits');
    const trunk = env.VOICE_MODE_PHONE_TRUNK_ID;
    if (!trunk) throw new Error('VOICE_MODE_PHONE_TRUNK_ID is not set');
    const host = (env.LIVEKIT_WORKER_URL || env.LIVEKIT_URL || '').replace(/^ws/, 'http');
    await new SipClient(host, env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET).createSipParticipant(
      trunk,
      brief.to,
      roomName,
      {
        participantIdentity: PHONE_CALLEE_IDENTITY,
        participantName: brief.callee,
        waitUntilAnswered: true,
        ringingTimeout: PHONE_RINGING_TIMEOUT_S,
        // A backstop only: the worker hangs up at the cap, counted from the answer; the trunk may count the ringing too.
        maxCallDuration: phoneCallCapMs(brief.maxDurationS) / 1000 + PHONE_RINGING_TIMEOUT_S,
        krispEnabled: true,
      },
    );
  };
}

/**
 * The stand-alone worker's job data: a simulation scenario's `userdata`, or the dispatch metadata of
 * a hand-made call. `assistantAnswer` stands in for the owner's side, after `assistantDelayMs`.
 */
interface DevJob {
  brief?: PhoneBrief;
  assistantAnswer?: string;
  assistantDelayMs?: number;
}

export default defineAgent({
  entry: async (ctx: JobContext) => {
    const sim = ctx.simulationContext();
    const job = (sim ? sim.userdata() : JSON.parse(ctx.job.metadata || '{}')) as DevJob;
    const geminiKey = process.env.VOICE_MODE_GEMINI_API_KEY;
    if (!job.brief || !geminiKey) {
      console.warn('phone call: no brief in the job, or VOICE_MODE_GEMINI_API_KEY is unset');
      ctx.shutdown('nothing to call about');
      return;
    }
    const brief = job.brief;
    await runPhoneCall(ctx, {
      brief,
      geminiKey,
      model: process.env.VOICE_MODE_PHONE_MODEL,
      voice: process.env.VOICE_MODE_PHONE_VOICE,
      dial: sim ? undefined : sipDial(process.env, brief),
      ask: async (question, signal) => {
        console.info('phone call: ask_assistant', { question });
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, job.assistantDelayMs ?? 5000);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(signal.reason as Error);
          });
        });
        return job.assistantAnswer ?? null;
      },
      report: (result) => {
        console.info('phone call: report', JSON.stringify(result, null, 2));
        if (sim && !result.outcome) sim.fail('the agent ended the call without record_outcome');
      },
      log: console,
    });
  },
});

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cli.runApp(
    new ServerOptions({
      agent: fileURLToPath(import.meta.url),
      agentName: PHONE_DEV_AGENT_NAME,
      host: '127.0.0.1',
      port: Number(process.env.VOICE_MODE_PHONE_HEALTH_PORT || 8090),
      numIdleProcesses: 1,
      loadThreshold: Infinity,
    }),
  );
}
