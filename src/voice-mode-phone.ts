/**
 * Outbound phone calls: a speech-to-speech agent (Gemini Live) phones a business for the owner and
 * works from a written brief. It is the fast half of LiveKit's subagent-delegation pattern: the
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

import { type JobContext, ServerOptions, beta, cli, defineAgent, llm, voice } from '@livekit/agents';
import * as google from '@livekit/agents-plugin-google';
import { SipCallError, SipClient } from 'livekit-server-sdk';
import { z } from 'zod';

import { PHONE_MAX_CALL_MS, PHONE_OUTCOMES } from './channels/voice-mode-protocol.js';

export { PHONE_MAX_CALL_MS, PHONE_OUTCOMES };
export const PHONE_DEV_AGENT_NAME = 'nanoclaw-phone-dev';
export const DEFAULT_PHONE_MODEL = 'gemini-4-live';
export const DEFAULT_PHONE_VOICE = 'Kore';
/** How long the callee is kept waiting for the owner's side before the agent takes the fallback. */
export const PHONE_ASK_TIMEOUT_MS = 60_000;
export const PHONE_RINGING_TIMEOUT_S = 40;
/** A callee who picks up and says nothing for this long is greeted, as a person calling would. */
export const PHONE_SILENT_PICKUP_MS = 4000;
/** The callee's participant identity; nothing about the number goes into room state. */
const CALLEE_IDENTITY = 'callee';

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
  /** What to achieve. */
  goal: string;
  /** What may be agreed without asking: time window, seating, alternatives. */
  mayAccept?: string;
  /** Facts that may be given out: the booking name, a callback number, allergies. */
  facts?: string;
}

export interface PhoneOutcome {
  status: (typeof PHONE_OUTCOMES)[number];
  /** What was agreed or why not, in English. */
  summary: string;
  /** What the callee confirmed, word for word where it matters (date, time, party size, name). */
  confirmed?: string;
}

export interface PhoneReport {
  /** `answered`: a conversation took place; `not_answered`: busy, declined or rang out; `failed`: the trunk or the call broke. */
  status: 'answered' | 'not_answered' | 'failed';
  /** What the agent recorded before the call ended; absent when it never did. */
  outcome?: PhoneOutcome;
  /** On a call that was not answered or failed: the carrier's SIP status, or what broke. */
  detail?: string;
  transcript: Array<{ role: 'agent' | 'callee'; text: string }>;
  durationMs: number;
}

export interface PhoneDeps {
  brief: PhoneBrief;
  geminiKey: string;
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

export function phoneInstructions(brief: PhoneBrief): string {
  return [
    `You are placing a phone call to ${brief.callee} on behalf of ${brief.onBehalfOf}. You are an AI voice assistant, and the person who answers is busy staff, not a customer of yours.`,
    '',
    '# How you speak',
    `- Speak only ${brief.language}, as a native speaker of that country would on the phone: short, polite, natural sentences. Never switch language unless the person does.`,
    '- The person who answers speaks first. In your first sentence say, in these words, that you are an artificial intelligence assistant calling on behalf of ' +
      `${brief.onBehalfOf}, then say what you want in one sentence. Say it once.`,
    '- One thing at a time. Answer what was asked. Do not read lists.',
    '- If asked to wait, wait silently. If you did not understand, ask once to repeat.',
    '',
    '# Goal',
    brief.goal,
    '',
    '# You may agree to this without asking',
    brief.mayAccept ?? 'Only exactly what the goal says.',
    '',
    '# Facts you may give',
    brief.facts ?? 'None beyond the goal.',
    'Give a fact only when it is asked for or needed. Never ask the person to confirm one of your own facts.',
    '',
    '# Rules',
    '- Never pay, give card details, or agree to a deposit, a guarantee, a minimum spend or a cancellation fee.',
    '- Never invent a fact, and never agree to anything outside what you may agree to.',
    '- When the person asks something the brief does not answer, or offers something outside what you may agree to: tell them you will check, call `ask_assistant` with the question, and keep the line. Do not guess the answer while you wait.',
    '- If the answer does not come, do not commit: say the owner will confirm by phone, and record a callback.',
    `- Whenever the call ends without the goal, say that ${brief.onBehalfOf} will follow up personally before you end it.`,
    '- If they ask for a human, offer the booking name and the callback number if you have one.',
    '- Before you record success, say the date, time, party size and name together in one sentence and hear the person confirm them.',
    '- An answering machine, a phone menu or a voicemail: leave no message, record `no_human`, end the call.',
    '',
    '# Ending',
    'Call `record_outcome` exactly once, as soon as the result is clear, then call `end_call` at once. Say goodbye only once, when `end_call` tells you to.',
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
  let reported = false;
  const report = async (status: PhoneReport['status'], detail?: string): Promise<void> => {
    if (reported) return;
    reported = true;
    await deps.report({ status, outcome, detail, transcript, durationMs: Date.now() - started });
  };

  await ctx.connect();
  let identity: string | undefined;
  if (deps.dial) {
    try {
      identity = await deps.dial(ctx.room.name!);
    } catch (err) {
      const sip = err instanceof SipCallError ? `${String(err.sipStatusCode)} ${err.sipStatus ?? ''}`.trim() : '';
      // 5xx is the trunk or the carrier; everything else is the callee not taking the call.
      const failed = !(err instanceof SipCallError) || (err.sipStatusCode ?? 0) >= 500;
      log.warn('phone call: not connected', { err, sip });
      await report(failed ? 'failed' : 'not_answered', sip || (err as Error).message);
      await ctx.deleteRoom().catch(() => undefined);
      ctx.shutdown('phone call not connected');
      return;
    }
  }
  const callee = await ctx.waitForParticipant(identity);

  const askAssistant = llm.tool({
    name: 'ask_assistant',
    description:
      "Ask the owner's assistant a question you cannot answer from the brief, or whether an offer outside the brief is acceptable. The answer arrives a little later; keep the line meanwhile.",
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
        : 'No answer came. Do not commit to anything outside the brief: say the owner will confirm by phone, and record a callback.';
    },
  });
  const recordOutcome = llm.tool({
    name: 'record_outcome',
    description: 'Record the result of the call, once, before saying goodbye.',
    parameters: z.object({
      status: z
        .enum(PHONE_OUTCOMES)
        .describe(
          'achieved: the goal was agreed and confirmed; declined: they said no; callback: the owner has to follow up; no_human: a machine answered; other: anything else.',
        ),
      summary: z.string().describe('What was agreed or why not, in English.'),
      confirmed: z.string().optional().describe('What the person confirmed: date, time, party size, name.'),
    }),
    execute: async (result) => {
      outcome = result;
      return 'Recorded. Call end_call now.';
    },
  });

  const session = new voice.AgentSession({
    llm: new google.realtime.RealtimeModel({
      model: deps.model ?? DEFAULT_PHONE_MODEL,
      apiKey: deps.geminiKey,
      voice: deps.voice ?? DEFAULT_PHONE_VOICE,
      language: brief.language,
    }),
  });
  session.on(voice.AgentSessionEventTypes.ConversationItemAdded, ({ item }) => {
    if (item.type !== 'message' || (item.role !== 'assistant' && item.role !== 'user')) return;
    const text = item.textContent?.trim();
    if (text) transcript.push({ role: item.role === 'assistant' ? 'agent' : 'callee', text });
  });
  const closed = new Promise<void>((resolve) => {
    session.on(voice.AgentSessionEventTypes.Close, () => resolve());
  });
  const deadline = setTimeout(() => {
    log.warn('phone call: over its time limit; hanging up');
    void ctx.deleteRoom().catch(() => undefined);
  }, PHONE_MAX_CALL_MS);
  ctx.addShutdownCallback(async () => {
    clearTimeout(deadline);
    await report('answered');
  });

  // No greeting: on an outbound call the person who answers speaks first, unless they stay silent.
  await session.start({
    agent: new voice.Agent({
      instructions: phoneInstructions(brief),
      tools: [
        askAssistant,
        recordOutcome,
        beta.createEndCallTool({
          deleteRoom: true,
          endInstructions: 'Thank the person and say goodbye in one short sentence.',
        }),
      ],
    }),
    room: ctx.room,
    inputOptions: { participantIdentity: callee.identity },
  });
  let calleeSpoke = false;
  session.on(voice.AgentSessionEventTypes.UserStateChanged, ({ newState }) => {
    if (newState === 'speaking') calleeSpoke = true;
  });
  const silentPickup = setTimeout(() => {
    if (calleeSpoke) return;
    session.generateReply({
      instructions:
        'The call was answered but nobody has spoken. Say hello and introduce yourself as your instructions say.',
    });
  }, PHONE_SILENT_PICKUP_MS);
  await closed;
  clearTimeout(silentPickup);
  clearTimeout(deadline);
  await report('answered');
}

/** Dials `brief.to` through the project's outbound trunk; for PhoneDeps.dial. */
export function sipDial(
  env: Record<string, string | undefined>,
  brief: PhoneBrief,
): (roomName: string) => Promise<string> {
  return async (roomName) => {
    const trunk = env.VOICE_MODE_PHONE_TRUNK_ID;
    if (!trunk) throw new Error('VOICE_MODE_PHONE_TRUNK_ID is not set');
    const host = (env.LIVEKIT_URL ?? '').replace(/^ws/, 'http');
    await new SipClient(host, env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET).createSipParticipant(
      trunk,
      brief.to,
      roomName,
      {
        participantIdentity: CALLEE_IDENTITY,
        participantName: brief.callee,
        waitUntilAnswered: true,
        ringingTimeout: PHONE_RINGING_TIMEOUT_S,
        maxCallDuration: PHONE_MAX_CALL_MS / 1000,
        krispEnabled: true,
      },
    );
    return CALLEE_IDENTITY;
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
