import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import { writeMessageOut } from '../db/messages-out.js';
import { registerTools } from './server.js';
import type { McpToolDefinition } from './types.js';

// Bounds mirror the host's (src/modules/phone-call/index.ts), which enforces them; here they fail fast as a tool error.
const callee = {
  to: z
    .string()
    .regex(/^\+[1-9]\d{7,14}$/, 'Use an E.164 number with its country code')
    .describe("The callee's own number in E.164, e.g. +34922123456 (a business: from its website or Google Maps)"),
  callee: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .describe('Who is called: a business and its town ("Restaurante El Cine, Los Cristianos") or a person ("Sasha")'),
  language: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .describe(
      "The callee's language as a BCP-47 tag with region: es-ES for Spain, pt-PT for Portugal, uk-UA for Ukrainian",
    ),
  onBehalfOf: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .describe("The owner's first name; said aloud to the callee in the AI disclosure"),
};
const briefShape = z.object({
  ...callee,
  instructions: z
    .string()
    .max(1500)
    .regex(/\S/, 'Write a nonempty voice prompt')
    .describe(
      "The voice model's full system prompt, written as the phone-calls skill says. The host appends the local time, AI disclosure and payment rule.",
    ),
  voice: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'Use a Gemini preset voice id such as en-us-techagent-4')
    .optional()
    .describe(
      "Optional Gemini preset voice id, e.g. uk-ua-advisor-2. Leave it out for the default: the owner's assistant voice, or a native Castilian one for es-ES. The host checks it exists.",
    ),
  opening: z
    .enum(['callee_first', 'agent_first'])
    .optional()
    .describe(
      'callee_first (default): wait for them to speak first, as a business answers with its name. agent_first: speak as soon as they answer, for a person who expects the call.',
    ),
  silenceMs: z
    .number()
    .int()
    .min(1000)
    .max(10_000)
    .optional()
    .describe('callee_first only: how long a silent pickup waits before the voice greets, in ms (default 4000).'),
  voicemail: z
    .enum(['hang_up', 'leave_message'])
    .optional()
    .describe(
      'hang_up (default): leave no message. leave_message: after the tone, say voicemailMessage once and hang up.',
    ),
  voicemailMessage: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe(
      "With leave_message: the exact words to leave, in the call's language. The owner approves them on the card.",
    ),
  maxDurationS: z
    .number()
    .int()
    .min(30)
    .max(480)
    .optional()
    .describe(
      'Optional cap on talk time after they answer, in seconds (default and maximum 480). The call is cut at the cap.',
    ),
});
const brief = briefShape.superRefine((value, ctx) => {
  if (value.silenceMs !== undefined && value.opening === 'agent_first')
    ctx.addIssue({ code: 'custom', path: ['silenceMs'], message: 'silenceMs applies only to callee_first' });
  if (value.voicemail === 'leave_message' && !value.voicemailMessage)
    ctx.addIssue({ code: 'custom', path: ['voicemailMessage'], message: 'leave_message needs the message text' });
  if (value.voicemailMessage && value.voicemail !== 'leave_message')
    ctx.addIssue({ code: 'custom', path: ['voicemail'], message: 'set leave_message to leave voicemailMessage' });
});
/** The tool's shape before `instructions`, which a session resumed from then still sends; the host turns it into a prompt. */
const legacyBrief = z.object({
  ...callee,
  goal: z.string().trim().min(1).max(4000),
  mayAccept: z.string().trim().min(1).max(4000).optional(),
  facts: z.string().trim().min(1).max(4000).optional(),
});
const reply = z.object({
  callId: z.string().trim().min(1).max(128),
  questionId: z.string().trim().min(1).max(128),
  answer: z.string().trim().min(1).max(2000),
});

async function enqueue(action: string, fields: Record<string, unknown>) {
  const requestId = randomUUID();
  await writeMessageOut({ id: requestId, kind: 'system', content: JSON.stringify({ ...fields, action, requestId }) });
}

function invalid(error: z.ZodError) {
  const issue = error.issues[0];
  return {
    isError: true,
    content: [{ type: 'text' as const, text: `Invalid ${issue.path.join('.')}: ${issue.message}` }],
  };
}

export const placeCall: McpToolDefinition = {
  tool: {
    name: 'place_call',
    description:
      'Phone a business or a person for the owner. Tell the owner what you are about to do and call this tool; the owner approves each call on a card. Load the phone-calls skill first: it says how to write the system prompt for the separate voice model and when to set the optional voice, opening, voicemail and maxDurationS. Never include payment details. The result and transcript arrive later as a phone-call message. Mid-call you may receive a question: use answer_call within the deadline in the question.',
    inputSchema: z.toJSONSchema(briefShape) as McpToolDefinition['tool']['inputSchema'],
  },
  async handler(args) {
    const parsed =
      args.instructions === undefined && args.goal !== undefined ? legacyBrief.safeParse(args) : brief.safeParse(args);
    if (!parsed.success) return invalid(parsed.error);
    await enqueue('place_call', parsed.data);
    return { content: [{ type: 'text', text: `Calling ${parsed.data.callee}. The result arrives as a message.` }] };
  },
};

export const answerCall: McpToolDefinition = {
  tool: {
    name: 'answer_call',
    description:
      'Answer a pending phone call question briefly, in English. Use the callId and questionId from the question.',
    inputSchema: z.toJSONSchema(reply) as McpToolDefinition['tool']['inputSchema'],
  },
  async handler(args) {
    const parsed = reply.safeParse(args);
    if (!parsed.success) return invalid(parsed.error);
    await enqueue('answer_call', parsed.data);
    return { content: [{ type: 'text', text: 'Answer submitted.' }] };
  },
};

const balanceResponse = z.object({ balance: z.string(), currency: z.string() });
const callsResponse = z.object({
  calls: z.array(
    z.object({
      to: z.string().nullable(),
      from: z.string().nullable(),
      start_time: z.string().nullable(),
      duration: z.string().nullable(),
      status: z.string(),
      price: z.string().nullable(),
      price_unit: z.string().nullable(),
    }),
  ),
});

async function readTwilio(url: string, label: string, format: (body: unknown) => string): Promise<string> {
  const signal = AbortSignal.timeout(10_000);
  try {
    const response = await fetch(url, { signal });
    if (response.status === 401 || response.status === 403) return `${label}: not granted through the gateway.`;
    if (!response.ok) return `${label}: HTTP ${response.status}.`;
    return format(await response.json());
  } catch (err) {
    if (signal.aborted) return `${label}: timed out.`;
    return `${label}: ${err instanceof SyntaxError || err instanceof z.ZodError ? 'unexpected response' : 'unavailable'}.`;
  }
}

export const phoneStatus: McpToolDefinition = {
  tool: {
    name: 'phone_status',
    description:
      'Check the Twilio balance before offering a call. About a minute after a call, use the five most recent calls to tell the owner what it cost. Each call includes its destination, caller ID, start time, duration, status and cost.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  async handler() {
    const sid = process.env.PHONE_TWILIO_ACCOUNT_SID?.trim();
    if (!sid)
      return {
        content: [{ type: 'text', text: 'Twilio is not configured. Set PHONE_TWILIO_ACCOUNT_SID on the host.' }],
      };
    const base = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/`;
    const parts = await Promise.all([
      readTwilio(base + 'Balance.json', 'Twilio balance', (body) => {
        const { balance, currency } = balanceResponse.parse(body);
        return `Twilio balance: ${balance} ${currency}.`;
      }),
      readTwilio(base + 'Calls.json?PageSize=5', 'Recent calls', (body) => {
        const { calls } = callsResponse.parse(body);
        if (!calls.length) return 'No recent calls.';
        return calls
          .map((call) => {
            const cost =
              call.price === null
                ? 'cost pending'
                : `cost ${call.price.replace(/^-/, '')} ${call.price_unit ?? 'unit unknown'}`;
            return [
              call.start_time || 'start pending',
              `to ${call.to || 'unknown'}`,
              `from ${call.from || 'unknown'}`,
              call.duration ? `${call.duration}s` : 'duration pending',
              call.status,
              cost,
            ].join(' | ');
          })
          .join('\n');
      }),
    ]);
    return { content: [{ type: 'text', text: parts.join('\n') }] };
  },
};

registerTools([placeCall, answerCall, phoneStatus]);
