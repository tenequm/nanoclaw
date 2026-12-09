import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import { writeMessageOut } from '../db/messages-out.js';
import { registerTools } from './server.js';
import type { McpToolDefinition } from './types.js';

const brief = z.object({
  to: z
    .string()
    .regex(/^\+[1-9]\d{7,14}$/, 'Use an E.164 number with its country code')
    .describe("The venue's own number in E.164, from its website or Google Maps, e.g. +34922123456"),
  callee: z.string().trim().min(1).max(256).describe('Venue and town, e.g. "Restaurante El Cine, Los Cristianos"'),
  language: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .describe("The callee's language as a BCP-47 tag with region: es-ES for Spain, pt-PT for Portugal"),
  onBehalfOf: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .describe("The owner's first name; said aloud to the callee in the AI disclosure"),
  goal: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .describe(
      'One outcome with the date written out, weekday and venue-local 24h time, e.g. "Table for 2 on Thursday 10 December at 20:00"; never "tomorrow"',
    ),
  mayAccept: z.string().trim().min(1).max(4000).optional().describe('What may be agreed without asking'),
  facts: z.string().trim().min(1).max(4000).optional().describe('Facts the voice model may give out'),
});
const reply = z.object({
  callId: z.string().trim().min(1).max(128),
  questionId: z.string().trim().min(1).max(128),
  answer: z.string().trim().min(1).max(2000),
});

async function enqueue(action: string, fields: Record<string, string | undefined>) {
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
      'Tell the owner what you are about to do and call this tool. The owner approves each call on a card. A separate voice model knows only this brief. Write goal, mayAccept and facts in English. Never include payment details. The result and transcript arrive later as a phone-call message. Mid-call you may receive a question: use answer_call within the deadline in the question.',
    inputSchema: z.toJSONSchema(brief) as McpToolDefinition['tool']['inputSchema'],
  },
  async handler(args) {
    const parsed = brief.safeParse(args);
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
