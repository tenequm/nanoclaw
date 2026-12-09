import { randomBytes } from 'node:crypto';
import type http from 'node:http';
import { z } from 'zod';

import { getChannelAdapter } from '../../channels/channel-registry.js';
import type { LiveKitServerApi, LiveKitVoiceConfig } from '../../channels/voice-mode-livekit.js';
import {
  DEFAULT_LIVEKIT_AGENT_NAME,
  LIVEKIT_PROTOCOL_VERSION,
  PHONE_MAX_CALL_MS,
  PHONE_OUTCOMES,
  liveKitCallSecret,
  type PhoneJobMetadata,
} from '../../channels/voice-mode-protocol.js';
import type { VoiceModeChannelAdapter } from '../../channels/voice-mode.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { registerDeliveryAction } from '../../delivery.js';
import { envValue } from '../../env.js';
import { ALLOW, DENY, defineGuardedAction, unguarded } from '../../guard/index.js';
import { log } from '../../log.js';
import type { Session } from '../../types.js';
import type { PhoneBrief, PhoneReport } from '../../voice-mode-phone.js';
import { notifyAgent } from '../approvals/primitive.js';

const textField = (max: number) => z.string().trim().min(1).max(max);
const placeRequest = z.object({
  requestId: textField(128),
  to: z.string().regex(/^\+[1-9]\d{1,14}$/, 'Use an E.164 number with its country code'),
  callee: textField(256),
  onBehalfOf: textField(256),
  language: textField(64),
  goal: textField(4000),
  facts: textField(4000).optional(),
  mayAccept: textField(4000).optional(),
});
const answerRequest = z.object({ callId: textField(128), answer: textField(2000) });
const reportSchema = z.object({
  status: z.enum(['answered', 'not_answered', 'failed']),
  durationMs: z.number().int().nonnegative(),
  detail: z.string().optional(),
  outcome: z
    .object({ status: z.enum(PHONE_OUTCOMES), summary: z.string(), confirmed: z.string().optional() })
    .optional(),
  transcript: z.array(z.object({ role: z.enum(['agent', 'callee']), text: z.string() })),
});

interface LiveCall {
  callId: string;
  session: Session;
  brief: PhoneBrief;
  state: 'dispatched' | 'fetched' | 'reporting';
  timer: NodeJS.Timeout;
  pending?: (answer: string | null) => void;
}

function reportText(call: LiveCall, report: PhoneReport): string {
  const { status, outcome, durationMs, detail, transcript } = report;
  return [
    `Call ${call.callId} to ${call.brief.callee}: ${status} (${durationMs / 1000}s).`,
    outcome ? `Outcome: ${outcome.status}. ${outcome.summary}` : 'No outcome recorded.',
    outcome?.confirmed && `Confirmed: ${outcome.confirmed}`,
    status !== 'answered' && detail && `Dial detail: ${detail}`,
    "The outcome is the voice model's own claim. Check it against the transcript before telling the owner.",
    'Transcript:',
    ...transcript.map(({ role, text }) => `${role}: ${text}`),
  ]
    .filter(Boolean)
    .join('\n');
}

export class PhoneCalls {
  private readonly calls = new Map<string, LiveCall>();

  constructor(private readonly config: LiveKitVoiceConfig & { api: LiveKitServerApi }) {}

  private finish(call: LiveCall): void {
    this.calls.delete(call.callId);
    clearTimeout(call.timer);
    call.pending?.(null);
  }

  private async deleteRoom(callId: string): Promise<void> {
    await this.config.api.deleteRoom(`phone-${callId}`).catch(() => undefined);
  }

  private async fail(call: LiveCall, reason: string): Promise<void> {
    this.finish(call);
    await Promise.all([
      this.deleteRoom(call.callId),
      notifyAgent(call.session, `Call ${call.callId} to ${call.brief.callee}: ${reason}.`),
    ]);
  }

  private deadline(callId: string, ms: number, reason: string): NodeJS.Timeout {
    return setTimeout(() => {
      const call = this.calls.get(callId);
      if (call) void this.fail(call, reason).catch(() => log.warn('Could not deliver phone call failure', { callId }));
    }, ms).unref();
  }

  async place(session: Session, agentName: string, brief: PhoneBrief): Promise<void> {
    if (Array.from(this.calls.values()).some((call) => call.session.agent_group_id === session.agent_group_id)) {
      return notifyAgent(session, 'place_call refused: your agent group already has a live phone call.');
    }
    const callId = randomBytes(16).toString('hex');
    const room = `phone-${callId}`;
    const call: LiveCall = {
      callId,
      session,
      brief,
      state: 'dispatched',
      timer: this.deadline(callId, 30_000, 'the worker did not fetch its brief within 30 seconds'),
    };
    this.calls.set(callId, call);
    const metadata: PhoneJobMetadata = {
      v: LIVEKIT_PROTOCOL_VERSION,
      callId,
      callerIdentity: 'callee',
      agentName,
      phone: true,
    };
    try {
      if (!this.config.autoCreate)
        await this.config.api.createRoom({ name: room, emptyTimeout: 60, departureTimeout: 10, maxParticipants: 2 });
      if (this.calls.has(callId)) {
        await this.config.api.createDispatch(room, this.config.agentName || DEFAULT_LIVEKIT_AGENT_NAME, {
          metadata: JSON.stringify(metadata),
        });
      }
    } catch {
      if (this.calls.has(callId)) return this.fail(call, 'worker dispatch failed');
    }
    // Room creation or dispatch can complete after the deadline or teardown deleted the room.
    if (!this.calls.has(callId)) await this.deleteRoom(callId);
  }

  async answer(session: Session, callId: string, answer: string): Promise<void> {
    const call = this.calls.get(callId);
    if (!call?.pending || call.session.id !== session.id || call.session.agent_group_id !== session.agent_group_id) {
      return notifyAgent(session, 'answer_call arrived too late: no pending question for this call in your session.');
    }
    call.pending(answer);
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse, route: string, url: URL): Promise<void> {
    const { readJsonObject, reply, JSON_HEADERS, sameSecret } = await import('../../channels/voice-mode-livekit.js');
    if (req.method !== 'POST') return reply(res, 405, 'POST only');
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer ') || auth.length === 7) return reply(res, 409, 'No such call');
    const body = await readJsonObject(req, route === 'report' ? 256 * 1024 : 16 * 1024, {});
    if (!body) return reply(res, 400, 'Body must be a small JSON object');
    const id = body.callId ?? url.searchParams.get('callId');
    const call = typeof id === 'string' ? this.calls.get(id) : undefined;
    if (!call || !sameSecret(auth.slice(7), liveKitCallSecret(this.config.apiSecret, call.callId))) {
      return reply(res, 409, 'No such call');
    }
    if (route === 'brief') {
      // Only one worker may claim the brief and dial.
      if (call.state !== 'dispatched') return reply(res, 409, 'Brief already fetched');
      clearTimeout(call.timer);
      call.state = 'fetched';
      call.timer = this.deadline(call.callId, PHONE_MAX_CALL_MS + 120_000, 'the worker did not return a report');
      return reply(res, 200, JSON.stringify(call.brief), JSON_HEADERS);
    }
    if (call.state !== 'fetched') return reply(res, 409, 'Call is not taking updates');
    if (route === 'ask') {
      const question = textField(2000).safeParse(body.question);
      if (!question.success) return reply(res, 400, 'Invalid question');
      if (call.pending) return reply(res, 409, 'A question is already pending');
      const answer = await new Promise<string | null>((resolve) => {
        const cancel = () => settle(null);
        const timer = setTimeout(cancel, 50_000);
        function settle(value: string | null) {
          clearTimeout(timer);
          res.off('close', cancel);
          if (call?.pending === settle) delete call.pending;
          resolve(value);
        }
        call.pending = settle;
        res.once('close', cancel);
        void notifyAgent(
          call.session,
          `Call ${call.callId} to ${call.brief.callee} asks: ${question.data}\nReply with answer_call within 40 seconds, briefly, in English.`,
        ).catch(cancel);
      });
      if (!res.destroyed) reply(res, 200, JSON.stringify({ answer }), JSON_HEADERS);
      return;
    }
    if (route === 'report') {
      const parsed = reportSchema.safeParse(body);
      if (!parsed.success) return reply(res, 400, 'Invalid phone report');
      call.state = 'reporting';
      call.pending?.(null);
      try {
        await notifyAgent(call.session, reportText(call, parsed.data));
      } catch (err) {
        call.state = 'fetched';
        throw err;
      }
      this.finish(call);
      return reply(res, 204, '');
    }
    reply(res, 404, 'Not found');
  }

  async close(): Promise<void> {
    await Promise.all(Array.from(this.calls.values(), (call) => this.fail(call, 'voice channel stopped')));
  }
}

function activeCalls(): PhoneCalls | undefined {
  const adapter = getChannelAdapter('voice-mode') as VoiceModeChannelAdapter | undefined;
  return adapter?.isConnected() ? adapter.phoneCalls : undefined;
}

function invalid(session: Session, action: string, error: z.ZodError): Promise<void> {
  const issue = error.issues[0];
  return notifyAgent(session, `${action} refused: invalid ${issue.path.join('.')} (${issue.message}).`);
}

const placeGuard = defineGuardedAction({
  action: 'phone.place',
  decide: ({ actor }) => {
    const groups = process.env.PHONE_CALL_AGENT_GROUPS ?? envValue('PHONE_CALL_AGENT_GROUPS') ?? '';
    return actor.kind === 'agent' &&
      groups
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean)
        .includes(actor.agentGroupId)
      ? ALLOW('allowed phone agent group')
      : DENY('your agent group is not in PHONE_CALL_AGENT_GROUPS');
  },
});

registerDeliveryAction(
  'place_call',
  async (content, session) => {
    const parsed = placeRequest.safeParse(content);
    if (!parsed.success) return invalid(session, 'place_call', parsed.error);
    const group = await getAgentGroup(session.agent_group_id);
    const calls = activeCalls();
    if (!group || !calls)
      return notifyAgent(session, 'place_call refused: the agent group or voice channel is unavailable.');
    const { requestId: _requestId, ...brief } = parsed.data;
    await calls.place(session, group.name, brief);
  },
  {
    guardAction: placeGuard,
    onDeny: (_content, session, reason) => notifyAgent(session, `place_call refused: ${reason}.`),
    requestHold: (_content, session) => notifyAgent(session, 'place_call refused: phone permission required.'),
  },
);

registerDeliveryAction(
  'answer_call',
  async (content, session) => {
    const parsed = answerRequest.safeParse(content);
    if (!parsed.success) return invalid(session, 'answer_call', parsed.error);
    const calls = activeCalls();
    if (!calls) return notifyAgent(session, 'answer_call arrived too late: voice channel is offline.');
    await calls.answer(session, parsed.data.callId, parsed.data.answer);
  },
  unguarded('only the requesting session can resolve its pending phone question'),
);
