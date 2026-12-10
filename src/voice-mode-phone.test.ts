import { EventEmitter } from 'node:events';

import { voice } from '@livekit/agents';
import { RoomEvent } from '@livekit/rtc-node';
import { SipCallError, SipClient } from 'livekit-server-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { phoneInstructions, runPhoneCall, sipDial, venueTimeZone, type PhoneReport } from './voice-mode-phone.js';

const session = Object.assign(new EventEmitter(), { start: vi.fn() });
const agentOptions: { tools: Array<{ name?: string; execute?: (args: object, run: never) => Promise<unknown> }> }[] =
  [];
const modelOptions: { model?: string; voice?: string; responsesOptions?: { model?: string; instructions?: string } }[] =
  [];
vi.mock('@livekit/agents', async (importOriginal) => {
  const agents = await importOriginal<typeof import('@livekit/agents')>();
  return {
    ...agents,
    voice: {
      ...agents.voice,
      Agent: class {
        constructor(options: (typeof agentOptions)[number]) {
          agentOptions.push(options);
        }
      },
      AgentSession: class {
        constructor() {
          return session;
        }
      },
    },
  };
});
vi.mock('@livekit/agents-plugin-openai', () => ({
  realtime: {
    GPTLiveModel: class {
      constructor(options: (typeof modelOptions)[number]) {
        modelOptions.push(options);
      }
    },
  },
}));
vi.mock('@livekit/agents-plugin-silero', () => ({ VAD: { load: vi.fn().mockResolvedValue({}) } }));

const brief = {
  to: '+12025550123',
  language: 'en',
  instructions: 'Ask about hours',
  callee: 'Desk',
  onBehalfOf: 'Alex',
};
function setup() {
  const job = {
    connect: vi.fn().mockResolvedValue(undefined),
    room: Object.assign(new EventEmitter(), { name: 'test-room' }),
    waitForParticipant: vi.fn().mockResolvedValue({ identity: 'callee' }),
    deleteRoom: vi.fn().mockResolvedValue(undefined),
    shutdown: vi.fn(),
    addShutdownCallback: vi.fn<(cb: () => Promise<void>) => void>(),
  };
  const ctx = job as unknown as Parameters<typeof runPhoneCall>[0];
  const deps = {
    brief,
    openaiKey: 'test',
    ask: vi.fn(),
    report: vi.fn<(result: PhoneReport) => Promise<void>>().mockResolvedValue(undefined),
    log: { info: vi.fn(), warn: vi.fn() },
  };
  return { job, ctx, deps };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  session.removeAllListeners();
  session.start.mockReset();
  agentOptions.length = 0;
  modelOptions.length = 0;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([
  [486, 'not_answered'],
  [404, 'failed'],
  [407, 'failed'],
  [484, 'failed'],
  [503, 'failed'],
  [600, 'not_answered'],
  [603, 'not_answered'],
  [604, 'not_answered'],
] as const)('reports SIP %i as %s and cleans up after reporting', async (code, status) => {
  const { ctx, job, deps } = setup();
  const error = new SipCallError('dial', 'test failure', 400, 'failed', { sip_status_code: String(code) });
  await runPhoneCall(ctx, { ...deps, dial: vi.fn().mockRejectedValue(error) });
  expect(deps.report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status, detail: String(code) }));
  expect(job.waitForParticipant).not.toHaveBeenCalled();
  expect(deps.report).toHaveBeenCalledBefore(job.deleteRoom);
  expect(job.deleteRoom).toHaveBeenCalledBefore(job.shutdown);
});

it('ends the call when the callee leaves for a reason agents-js does not close on', async () => {
  const { ctx, deps, job } = setup();
  const running = runPhoneCall(ctx, deps);
  await vi.advanceTimersByTimeAsync(0);
  job.room.emit(RoomEvent.ParticipantDisconnected, { identity: 'someone-else' });
  await vi.advanceTimersByTimeAsync(0);
  expect(deps.report).not.toHaveBeenCalled();
  job.room.emit(RoomEvent.ParticipantDisconnected, { identity: 'callee' });
  await running;
  expect(deps.report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'answered' }));
  expect(job.deleteRoom).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('starts the session with recording off, so no cloud tracer needs keys from process.env', async () => {
  const { ctx, deps } = setup();
  const running = runPhoneCall(ctx, deps);
  await vi.advanceTimersByTimeAsync(0);
  expect(session.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ record: false }));
  session.emit(voice.AgentSessionEventTypes.Close);
  await running;
});

it('dials through the worker-side LiveKit URL when one is set', async () => {
  const create = vi.spyOn(SipClient.prototype, 'createSipParticipant').mockResolvedValue({} as never);
  const env = {
    LIVEKIT_URL: 'wss://public.invalid',
    LIVEKIT_WORKER_URL: 'ws://internal.invalid:7880',
    VOICE_MODE_PHONE_TRUNK_ID: 'trunk',
  };
  await sipDial(env, brief)('test-room');
  expect((create.mock.contexts[0] as unknown as { rpc: { host: string } }).rpc.host).toBe(
    'http://internal.invalid:7880',
  );
});

it.each([true, false])(
  'shares the final report with shutdown and retries only once (retry succeeds: %s)',
  async (succeeds) => {
    const { ctx, deps, job } = setup();
    let reject!: (err: Error) => void;
    deps.report.mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        }),
    );
    if (!succeeds) deps.report.mockRejectedValueOnce(new Error('retry failed'));
    const running = runPhoneCall(ctx, deps);
    await vi.advanceTimersByTimeAsync(0);
    session.emit(voice.AgentSessionEventTypes.Close);
    await vi.advanceTimersByTimeAsync(0);
    const shutdown = job.addShutdownCallback.mock.calls[0][0]();
    expect(deps.report).toHaveBeenCalledTimes(1);
    expect(job.deleteRoom).not.toHaveBeenCalled();
    reject(new Error('first post failed'));
    await Promise.all([shutdown, running]);
    expect(deps.report).toHaveBeenCalledTimes(2);
    expect(deps.report.mock.calls[0][0]).toBe(deps.report.mock.calls[1][0]);
    expect(job.deleteRoom).toHaveBeenCalledOnce();
    expect(job.shutdown).toHaveBeenCalledOnce();
    expect(deps.log.warn).toHaveBeenCalledTimes(succeeds ? 0 : 1);
  },
);

it.each(['connect', 'waitForParticipant', 'start'] as const)(
  'reports and cleans up after a %s failure',
  async (step) => {
    const { ctx, deps, job } = setup();
    (step === 'start' ? session.start : job[step]).mockRejectedValueOnce(new Error('setup failed'));
    await runPhoneCall(ctx, deps);
    expect(deps.report).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: 'failed', detail: 'setup failed' }),
    );
    expect(job.deleteRoom).toHaveBeenCalledOnce();
    expect(job.shutdown).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it('refuses invalid dev worker destinations before contacting the SIP client', async () => {
  const create = vi.spyOn(SipClient.prototype, 'createSipParticipant').mockRejectedValue(new Error('unexpected dial'));
  for (const to of ['sip:user@example.invalid', '+1234567', '+012345678', '+1234567890123456']) {
    await expect(sipDial({}, { ...brief, to })('test-room')).rejects.toThrow('E.164');
  }
  expect(create).not.toHaveBeenCalled();
});

it('keeps the approved instructions first and appends the date, the disclosure and the three policies', () => {
  const instructions = '  Ask about hours.\nUse the side entrance.  ';
  const text = phoneInstructions({ ...brief, instructions, to: '+34922000000' }, new Date('2026-12-09T20:00:00Z'));
  expect(
    text.startsWith(
      instructions +
        '\n\nIt is Wednesday, 9 December 2026, 20:00 local time.\n' +
        'Speak English unless the person asks to switch.\n' +
        'Always say you are an AI assistant calling on behalf of Alex. Never pay or agree to a deposit, card guarantee or fee.\n',
    ),
  ).toBe(true);
  for (const heading of ['Backchannel policy:', 'Interruption policy:', 'Delegation policy:'])
    expect(text).toContain(`\n\n${heading}`);
});

it.each([
  ['+34922123456', 'Atlantic/Canary'],
  ['+34828123456', 'Atlantic/Canary'],
  ['+34911234567', 'Europe/Madrid'],
  ['+34612345678', 'Europe/Madrid'],
  ['+351213456789', 'Europe/Lisbon'],
  ['+351296123456', 'Atlantic/Azores'],
])('places %s in %s', (to, zone) => {
  expect(venueTimeZone(to)).toBe(zone);
});

it('reports the recorded outcome once the session closes', async () => {
  const { ctx, deps, job } = setup();
  const running = runPhoneCall(ctx, deps);
  await vi.advanceTimersByTimeAsync(0);
  const outcome = { status: 'achieved', summary: 'Booked' };
  const record = agentOptions[0].tools.find((tool) => tool.name === 'record_outcome')!;
  await record.execute!(outcome, {} as never);
  expect(deps.report).not.toHaveBeenCalled();
  session.emit(voice.AgentSessionEventTypes.Close);
  await running;
  expect(deps.report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'answered', outcome }));
  expect(job.deleteRoom).toHaveBeenCalledOnce();
});

it.each([
  ['luciernaga', 'env-voice', 'luciernaga'],
  [undefined, 'env-voice', 'env-voice'],
])('prefers the brief voice %s over the worker default %s', async (briefVoice, workerVoice, expected) => {
  const { ctx, deps } = setup();
  const running = runPhoneCall(ctx, { ...deps, voice: workerVoice, brief: { ...brief, voice: briefVoice } });
  await vi.advanceTimersByTimeAsync(0);
  expect(modelOptions[0].voice).toBe(expected);
  session.emit(voice.AgentSessionEventTypes.Close);
  await running;
});

it('names the call language in English and keeps text that is not a known tag', () => {
  expect(phoneInstructions({ ...brief, language: 'es-ES' })).toContain('\nSpeak European Spanish unless');
  for (const language of ['Spanish please', 'Spanish', 'zz-ZZ'])
    expect(phoneInstructions({ ...brief, language })).toContain(`\nSpeak ${language} unless`);
});

it('runs GPT-Live with the default model and voice, and gives the backend model the task', async () => {
  const { ctx, deps } = setup();
  const running = runPhoneCall(ctx, { ...deps, model: '' });
  await vi.advanceTimersByTimeAsync(0);
  expect(modelOptions[0]).toMatchObject({ model: 'gpt-live-1.1', voice: 'marin' });
  expect(modelOptions[0].responsesOptions?.model).toBe('gpt-6-luna');
  expect(modelOptions[0].responsesOptions?.instructions).toContain(brief.instructions);
  session.emit(voice.AgentSessionEventTypes.Close);
  await running;
});
