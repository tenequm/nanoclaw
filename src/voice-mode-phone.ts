/**
 * Outbound phone calls: OpenAI GPT-Live, a full-duplex voice model, phones a business for the owner
 * and works from a written brief. The voice model holds the conversation; what it delegates goes to
 * a backend model that runs the tools (a question for the owner's agent, the outcome, hanging up)
 * while the voice keeps talking.
 *
 * `runPhoneCall` is the call itself, given where the brief comes from and where questions and the
 * report go. Run as a program, this file is a stand-alone worker (`nanoclaw-phone-dev`) that takes
 * the brief from a simulation's `userdata` or the job metadata, for `lk agent simulate` and for a
 * first real call before the host is involved.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { type JobContext, ServerOptions, beta, cli, defineAgent, llm, voice } from '@livekit/agents';
import * as openai from '@livekit/agents-plugin-openai';
import * as silero from '@livekit/agents-plugin-silero';
import { RoomEvent } from '@livekit/rtc-node';
import { SipCallError, SipClient } from 'livekit-server-sdk';
import { z } from 'zod';

import {
  PHONE_ASK_TIMEOUT_MS,
  PHONE_CALLEE_IDENTITY,
  PHONE_CALL_STATUSES,
  PHONE_MAX_CALL_MS,
  PHONE_NUMBER_PATTERN,
  PHONE_OUTCOMES,
} from './channels/voice-mode-protocol.js';

const PHONE_DEV_AGENT_NAME = 'nanoclaw-phone-dev';
const DEFAULT_PHONE_MODEL = 'gpt-live-1.1';
const DEFAULT_PHONE_VOICE = 'marin';
const PHONE_BACKEND_MODEL = 'gpt-6-luna';
const PHONE_RINGING_TIMEOUT_S = 40;
// The trunk refused the number or our credentials: a retry cannot help, so these are failures, not "no answer".
const BROKEN_DIAL_CODES = new Set([401, 403, 404, 407, 484]);

/** What the owner's agent writes for one call. Free text, so it covers more than restaurants. */
export interface PhoneBrief {
  /** The number to dial, E.164. */
  to: string;
  /** Who is being called, as the agent should think of them ("Restaurante El Cine, Los Cristianos"). */
  callee: string;
  /** BCP-47 language of the call (`es-ES`). */
  language: string;
  /** Whose behalf the call is on; said in the AI disclosure. */
  onBehalfOf: string;
  /** A GPT-Live voice name; the default voice when absent. */
  voice?: string;
  instructions: string;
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
  openaiKey: string;
  model?: string;
  voice?: string;
  /**
   * Places the call into `roomName` and resolves with the callee's identity once it is answered;
   * rejects with a SipCallError when it is not. Absent when the callee is already in the room (a simulation).
   */
  dial?: (roomName: string) => Promise<string>;
  /** Puts a question to the owner's side; null when no answer came. */
  ask: (question: string, signal: AbortSignal) => Promise<string | null>;
  report: (report: PhoneReport) => Promise<void> | void;
  log: Pick<Console, 'info' | 'warn'>;
}

/** The callee's time zone from its number, for greetings and relative dates; mainland Spain otherwise. */
export function venueTimeZone(to: string): string {
  if (/^\+34[89]2[28]/.test(to)) return 'Atlantic/Canary';
  if (/^\+3512(92|95|96)/.test(to)) return 'Atlantic/Azores';
  if (to.startsWith('+351')) return 'Europe/Lisbon';
  return 'Europe/Madrid';
}

/** The brief's language in English ("es-ES" is "European Spanish"); the brief's own text when it is not a known language tag. */
function languageName(language: string): string {
  try {
    return new Intl.DisplayNames('en', { type: 'language', fallback: 'none' }).of(language) ?? language;
  } catch {
    return language;
  }
}

export function phoneInstructions(brief: PhoneBrief, now = new Date()): string {
  const timeZone = venueTimeZone(brief.to);
  const today = now.toLocaleDateString('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone,
  });
  const time = now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone });
  // The three policy headings and the delegate lists are the shape OpenAI's GPT-Live prompting guide asks to keep.
  return [
    brief.instructions,
    '',
    `It is ${today}, ${time} local time.`,
    `Speak ${languageName(brief.language)} unless the person asks to switch.`,
    `Always say you are an AI assistant calling on behalf of ${brief.onBehalfOf}. Never pay or agree to a deposit, card guarantee or fee.`,
    '',
    'Backchannel policy: Use moderate backchannels. Acknowledge naturally without competing with the main response.',
    '',
    'Interruption policy: Stop speaking when the person interrupts. Listen to what they say.',
    '',
    'Delegation policy:',
    'Backend tools:',
    `- Assistant: ask ${brief.onBehalfOf}'s assistant a question and get its answer.`,
    '- Outcome: record the result of the call.',
    '- Hang up: end the call.',
    '',
    'Delegate to the backend when:',
    '- The person asks or offers something this prompt does not cover.',
    '- The call is finished, or an answering machine or phone menu picked up: have the outcome recorded and the call ended.',
    '',
    'Do not delegate when:',
    '- You can answer from this prompt or from an answer the backend already gave.',
    '- You need a brief clarification to understand what the person said.',
    '',
    "Delegate to the backend before giving an answer that depends on the assistant's reply.",
    'Do not guess the result while waiting.',
  ].join('\n');
}

/** What the backend model does with the work the voice model delegates; the three sections follow OpenAI's backend prompt template. */
function backendInstructions(brief: PhoneBrief): string {
  return [
    '## Voice conversation context',
    `You are helping an assistant in a live phone call to ${brief.callee}. Transcripts can contain mistakes, unfinished phrases, and later corrections. Use the latest context. If a needed detail is still unclear, ask for that detail instead of guessing.`,
    '',
    '## Task instructions',
    'The voice assistant was given this task:',
    brief.instructions,
    '',
    'The person asks or offers something the task does not cover: call ask_assistant.',
    'The call is finished, or an answering machine or phone menu picked up: call record_outcome, then end_call.',
    '',
    '## Return the result',
    'Return the relevant facts and the next step in one or two short sentences the voice assistant can say. Report something as agreed only after the person confirmed it.',
  ].join('\n');
}

/** The call: dial (unless the callee is already there), talk from the brief, report. Resolves when it is over. */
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

  const finish = (): Promise<void> => {
    endConversation();
    clearTimeout(deadline);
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
        await ctx.deleteRoom().catch(() => undefined);
        ctx.shutdown('phone call ended');
      }
    })());
  };

  ctx.addShutdownCallback(finish);
  try {
    await ctx.connect();
    if (finishing) return;
    let identity: string | undefined;
    if (deps.dial) {
      try {
        identity = await deps.dial(ctx.room.name!);
      } catch (err) {
        const sip = err instanceof SipCallError ? err : undefined;
        const code = sip?.sipStatusCode;
        if (code && !BROKEN_DIAL_CODES.has(code) && ((code >= 400 && code < 500) || (code >= 600 && code < 700)))
          status = 'not_answered';
        detail = sip && code ? `${code} ${sip.sipStatus ?? ''}`.trim() : (err as Error).message;
        log.warn('phone call: not connected', { code });
        return;
      }
    }
    if (finishing) return;
    deadline = setTimeout(() => {
      log.warn('phone call: over its time limit; hanging up');
      void finish();
    }, PHONE_MAX_CALL_MS);

    const callee = await ctx.waitForParticipant(identity);
    if (finishing) return;
    // agents-js closes the session only for some disconnect reasons; a dropped SIP leg must end the call too.
    ctx.room.on(RoomEvent.ParticipantDisconnected, (participant) => {
      if (participant.identity === callee.identity) void finish();
    });
    const askAssistant = llm.tool({
      name: 'ask_assistant',
      description: `Ask ${brief.onBehalfOf}'s assistant something the task doesn't cover. Returns the answer.`,
      parameters: z.object({
        question: z.string().describe('The question in English, with the options the person offered.'),
      }),
      execute: async ({ question }, { abortSignal }) => {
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
        return 'Recorded.';
      },
    });

    const session = new voice.AgentSession({
      llm: new openai.realtime.GPTLiveModel({
        model: deps.model || DEFAULT_PHONE_MODEL,
        voice: brief.voice || deps.voice || DEFAULT_PHONE_VOICE,
        apiKey: deps.openaiKey,
        responsesOptions: { model: PHONE_BACKEND_MODEL, instructions: backendInstructions(brief) },
      }),
      // LiveKit's GPT-Live docs: barge-in needs an explicit VAD, as the session drops its default one for a duplex model.
      vad: await silero.VAD.load(),
    });
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, ({ item }) => {
      if (item.type !== 'message' || (item.role !== 'assistant' && item.role !== 'user')) return;
      const text = item.textContent?.trim();
      if (text) transcript.push({ role: item.role === 'assistant' ? 'agent' : 'callee', text });
    });
    session.on(voice.AgentSessionEventTypes.Close, endConversation);
    status = 'answered';
    await session.start({
      agent: new voice.Agent({
        instructions: phoneInstructions(brief),
        // finish() already deletes the room, after the report.
        tools: [askAssistant, recordOutcome, beta.createEndCallTool({ deleteRoom: false })],
      }),
      room: ctx.room,
      inputOptions: { participantIdentity: callee.identity },
      // The default follows the job and, on LiveKit Cloud, uploads the call and reads keys from process.env.
      record: false,
    });
    if (finishing) return;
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
): (roomName: string) => Promise<string> {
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
        maxCallDuration: PHONE_MAX_CALL_MS / 1000,
        krispEnabled: true,
      },
    );
    return PHONE_CALLEE_IDENTITY;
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
    const openaiKey = process.env.OPENAI_API_KEY;
    if (!job.brief || !openaiKey) {
      console.warn('phone call: no brief in the job, or OPENAI_API_KEY is unset');
      ctx.shutdown('nothing to call about');
      return;
    }
    const brief = job.brief;
    await runPhoneCall(ctx, {
      brief,
      openaiKey,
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
