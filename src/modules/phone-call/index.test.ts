import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as registry from '../../channels/channel-registry.js';
import type { LiveKitServerApi } from '../../channels/voice-mode-livekit.js';
import { liveKitCallSecret, LIVEKIT_PROTOCOL_VERSION } from '../../channels/voice-mode-protocol.js';
import { createVoiceModeAdapter, type VoiceModeChannelAdapter } from '../../channels/voice-mode.js';
import * as groups from '../../db/agent-groups.js';
import { getDeliveryAction } from '../../delivery.js';
import type { Session } from '../../types.js';
import * as webhook from '../../webhook-server.js';
import * as approvals from '../approvals/primitive.js';
import { PhoneCalls } from './index.js';

const session = { id: 's1', agent_group_id: 'g1' } as Session;
const brief = {
  to: '+12025550123',
  callee: 'Test desk',
  onBehalfOf: 'Alex',
  goal: 'Ask about hours',
  language: 'en-US',
};
const settings = {
  apiKey: 'key',
  apiSecret: 'test-secret',
  url: 'ws://unused.invalid',
  agentName: 'production-worker',
  autoCreate: false,
};
const api = {
  createRoom: vi.fn<LiveKitServerApi['createRoom']>(),
  createDispatch: vi.fn<LiveKitServerApi['createDispatch']>(),
  deleteRoom: vi.fn<LiveKitServerApi['deleteRoom']>(),
  listRooms: vi.fn(),
  updateRoomMetadata: vi.fn(),
};
const place = (overrides = {}, from = session) =>
  getDeliveryAction('place_call')!({ requestId: 'request', ...brief, ...overrides }, from);
const answer = (callId: string, from = session) =>
  getDeliveryAction('answer_call')!({ callId, answer: 'Yes, please.' }, from);
const secret = (id: string) => liveKitCallSecret(settings.apiSecret, id);
function lastDispatch() {
  const [room, name, options] = api.createDispatch.mock.calls.at(-1)!;
  const metadata = JSON.parse(options.metadata);
  return { room, name, metadata, id: metadata.callId as string };
}

let adapter: VoiceModeChannelAdapter;
let server: http.Server;
let base: string;

function post(route: string, callId: string, fields = {}, bearer = secret(callId), headers = {}) {
  return new Promise<{ status: number; json(): unknown }>((resolve, reject) => {
    const req = http.request(
      `${base}/webhook/voice-mode/livekit/agent/phone/${route}`,
      {
        method: 'POST',
        agent: false,
        headers: { Authorization: `Bearer ${bearer}`, ...headers },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode!, json: () => JSON.parse(body) }));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify({ callId, ...fields }));
  });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubEnv('PHONE_CALL_AGENT_GROUPS', ' other, g1 ');
  vi.spyOn(approvals, 'notifyAgent').mockResolvedValue(undefined);
  vi.spyOn(groups, 'getAgentGroup').mockResolvedValue({
    id: 'g1',
    name: 'Owner agent',
    folder: 'owner',
    agent_provider: null,
    created_at: '',
  });
  api.deleteRoom.mockResolvedValue(undefined);
  const register = vi.spyOn(webhook, 'registerWebhookHandler').mockImplementation(() => {});
  vi.spyOn(webhook, 'registerRootHandler').mockImplementation(() => {});
  adapter = createVoiceModeAdapter({ publicUrl: 'http://localhost', livekit: { ...settings, api } });
  vi.spyOn(registry, 'getChannelAdapter').mockReturnValue(adapter);
  await adapter.setup({ onInbound: vi.fn(), onInboundEvent: vi.fn(), onMetadata: vi.fn(), onAction: vi.fn() });
  const [, handler] = register.mock.calls[0];
  server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await adapter.teardown();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('outbound phone actions and worker routes', () => {
  it.each(['', 'g11, g2'])('refuses calls when the group is absent from %j', async (allowlist) => {
    vi.stubEnv('PHONE_CALL_AGENT_GROUPS', allowlist);
    await place();
    expect(approvals.notifyAgent).toHaveBeenCalledWith(session, expect.stringContaining('PHONE_CALL_AGENT_GROUPS'));
    expect(api.createDispatch).not.toHaveBeenCalled();
  });

  it.each([
    { to: '+02025550123' },
    { requestId: null },
    { callee: ' ' },
    { onBehalfOf: false },
    { language: ['en'] },
    { goal: '' },
    { mayAccept: 'x'.repeat(4001) },
    { facts: 4 },
  ])('rejects invalid %o at the host', async (fields) => {
    await place(fields);
    expect(approvals.notifyAgent).toHaveBeenCalledWith(
      session,
      expect.stringContaining(`invalid ${Object.keys(fields)[0]}`),
    );
    expect(api.createRoom).not.toHaveBeenCalled();
    expect(api.createDispatch).not.toHaveBeenCalled();
  });

  it('reserves one call per group and dispatches only the job header', async () => {
    await Promise.all([place(), place({}, { ...session, id: 's2' })]);
    expect(api.createDispatch).toHaveBeenCalledTimes(1);
    expect(approvals.notifyAgent).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('already has a live phone call'),
    );
    const { id, metadata, room, name } = lastDispatch();
    expect(metadata).toEqual({
      callId: id,
      v: LIVEKIT_PROTOCOL_VERSION,
      phone: true,
      callerIdentity: 'callee',
      agentName: 'Owner agent',
    });
    expect(room).toMatch(/^phone-[0-9a-f]+$/);
    expect(room).toBe(`phone-${id}`);
    expect(name).toBe('production-worker');
    expect(api.createRoom).toHaveBeenCalledWith(expect.objectContaining({ name: room, maxParticipants: 2 }));
  });

  it('times out an unclaimed brief, cleans up and allows another call', async () => {
    await place();
    const { id, room } = lastDispatch();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(api.deleteRoom).toHaveBeenCalledWith(room);
    expect(approvals.notifyAgent).toHaveBeenCalledWith(session, expect.stringContaining('30 seconds'));
    expect((await post('brief', id)).status).toBe(409);
    await place();
    expect(api.createDispatch).toHaveBeenCalledTimes(2);
  });

  it('dispatches directly on an auto-create server using the default worker name', async () => {
    const calls = new PhoneCalls({ ...settings, autoCreate: true, agentName: undefined, api });
    try {
      await calls.place(session, 'Owner agent', brief);
      expect(api.createRoom).not.toHaveBeenCalled();
      expect(lastDispatch().name).toBe('nanoclaw-voice-mode');
    } finally {
      await calls.close();
    }
  });

  it('releases the group if a worker claims a brief but disappears without reporting', async () => {
    await place();
    const { id } = lastDispatch();
    await post('brief', id);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(approvals.notifyAgent).toHaveBeenCalledWith(session, expect.stringContaining('did not return a report'));
    expect((await post('ask', id, { question: 'Still there?' })).status).toBe(409);
    await place();
    expect(api.createDispatch).toHaveBeenCalledTimes(2);
  });

  it('ends a failed dispatch and releases the group', async () => {
    api.createDispatch.mockRejectedValueOnce(new Error('dispatch unavailable'));
    await place();
    expect(approvals.notifyAgent).toHaveBeenCalledWith(session, expect.stringContaining('dispatch failed'));
    expect(api.deleteRoom).toHaveBeenCalledTimes(1);
    await place();
    expect(api.createDispatch).toHaveBeenCalledTimes(2);
  });

  it('authenticates all three routes and hands the brief to exactly one worker', async () => {
    await place();
    const { id } = lastDispatch();
    for (const route of ['brief', 'ask', 'report']) {
      expect((await post(route, id, {}, secret('wrong'))).status).toBe(409);
      expect((await post(route, id, {}, secret(id), { Forwarded: 'for=127.0.0.1' })).status).toBe(403);
    }
    const response = await post(`brief?callId=${id}`, id, { callId: undefined });
    expect(await response.json()).toEqual(brief);
    expect((await post('brief', id)).status).toBe(409);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(api.deleteRoom).not.toHaveBeenCalled();
  });

  async function ask() {
    await place();
    const { id } = lastDispatch();
    await post('brief', id);
    const asked = new Promise<void>((resolve) => {
      vi.mocked(approvals.notifyAgent).mockImplementationOnce(async () => resolve());
    });
    const response = post('ask', id, { question: 'Is noon OK?' });
    await asked;
    expect(approvals.notifyAgent).toHaveBeenCalledWith(session, expect.stringContaining('Is noon OK?'));
    expect(vi.mocked(approvals.notifyAgent).mock.lastCall?.[1]).toContain(`Call ${id} to Test desk`);
    expect(vi.mocked(approvals.notifyAgent).mock.lastCall?.[1]).toContain(
      'answer_call within 40 seconds, briefly, in English',
    );
    return { id, response };
  }

  it('holds one question until the requesting session answers', async () => {
    const { id, response } = await ask();
    expect((await post('ask', id, { question: 'Another?' })).status).toBe(409);
    const other = { ...session, id: 's2' };
    await getDeliveryAction('answer_call')!({ callId: id, answer: ' ' }, session);
    expect(approvals.notifyAgent).toHaveBeenCalledWith(session, expect.stringContaining('invalid answer'));
    await answer(id, other);
    expect(approvals.notifyAgent).toHaveBeenCalledWith(other, expect.stringContaining('too late'));
    await answer(id);
    expect(await (await response).json()).toEqual({ answer: 'Yes, please.' });
    await answer(id);
    expect(approvals.notifyAgent).toHaveBeenCalledWith(session, expect.stringContaining('too late'));
  });

  it('returns null after 50 seconds and tells the agent about late or unknown answers', async () => {
    const { id, response } = await ask();
    await vi.advanceTimersByTimeAsync(50_000);
    expect(await (await response).json()).toEqual({ answer: null });
    await answer(id);
    await answer('unknown');
    expect(vi.mocked(approvals.notifyAgent).mock.calls.filter(([, text]) => text.includes('too late'))).toHaveLength(2);
  });

  it('delivers the model claim and transcript and ends a pending question with the call', async () => {
    const { id, response } = await ask();
    const report = {
      status: 'answered',
      durationMs: 12500,
      outcome: { status: 'achieved', summary: 'Booked', confirmed: 'Noon' },
      transcript: [
        { role: 'agent', text: 'At noon?' },
        { role: 'callee', text: 'Yes' },
      ],
    };
    expect((await post('report', id, report)).status).toBe(204);
    const text = vi.mocked(approvals.notifyAgent).mock.lastCall?.[1];
    for (const expected of [
      'answered (12.5s)',
      'achieved. Booked',
      'Confirmed: Noon',
      "voice model's own claim",
      'Check it against the transcript',
      'agent: At noon?\ncallee: Yes',
    ])
      expect(text).toContain(expected);
    expect(await (await response).json()).toEqual({ answer: null });
    expect((await post('report', id, report)).status).toBe(409);
    await place();
    expect(api.createDispatch).toHaveBeenCalledTimes(2);
  });

  it('rejects malformed reports and includes carrier detail when the call was not answered', async () => {
    await place();
    const { id } = lastDispatch();
    await post('brief', id);
    expect((await post('report', id, { status: 'invalid' })).status).toBe(400);
    expect(
      (await post('report', id, { status: 'not_answered', durationMs: 1000, detail: '486 Busy', transcript: [] }))
        .status,
    ).toBe(204);
    expect(approvals.notifyAgent).toHaveBeenCalledWith(session, expect.stringContaining('Dial detail: 486 Busy'));
  });
});
