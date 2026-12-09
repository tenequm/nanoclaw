import { EventEmitter } from 'node:events';

import { Behavior } from '@google/genai';
import { voice } from '@livekit/agents';
import { RoomEvent } from '@livekit/rtc-node';
import { SipCallError, SipClient } from 'livekit-server-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { phoneInstructions, runPhoneCall, sipDial, venueTimeZone, type PhoneReport } from './voice-mode-phone.js';

const session = Object.assign(new EventEmitter(), { start: vi.fn(), generateReply: vi.fn() });
const agentOptions: { tools: Array<{ name: string; execute: (args: object, run: never) => Promise<unknown> }> }[] = [];
const modelOptions: { voice?: string; toolBehavior?: Behavior }[] = [];
const sessionOptions: { llm: { session(): GeminiSession } }[] = [];
type GeminiSession = {
  pendingToolCallIds: Set<string>;
  speechStarts: number;
  startNewGeneration(): void;
  handleInputSpeechStarted(): void;
};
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
        constructor(options: (typeof sessionOptions)[number]) {
          sessionOptions.push(options);
          return session;
        }
      },
    },
  };
});
vi.mock('@livekit/agents-plugin-google', () => ({
  realtime: {
    RealtimeModel: class {
      constructor(options: (typeof modelOptions)[number]) {
        modelOptions.push(options);
      }
      // The plugin's RealtimeSession internals that keepOwnSpeechAcrossToolCalls patches.
      session(): GeminiSession {
        return {
          pendingToolCallIds: new Set(),
          speechStarts: 0,
          startNewGeneration() {
            this.handleInputSpeechStarted();
          },
          handleInputSpeechStarted() {
            this.speechStarts++;
          },
        };
      }
    },
  },
}));

const brief = { to: '+12025550123', language: 'en', goal: 'Ask about hours', callee: 'Desk', onBehalfOf: 'Alex' };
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
    geminiKey: 'test',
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
  session.generateReply.mockClear();
  agentOptions.length = 0;
  modelOptions.length = 0;
  sessionOptions.length = 0;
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

it.each([voice.AgentSessionEventTypes.UserStateChanged, voice.AgentSessionEventTypes.AgentStateChanged, null])(
  'greets a silent pickup only when neither party spoke during startup (%s)',
  async (event) => {
    const { ctx, deps, job } = setup();
    session.start.mockImplementationOnce(async () => {
      if (event) session.emit(event, { newState: 'speaking' });
    });
    const running = runPhoneCall(ctx, deps);
    await vi.advanceTimersByTimeAsync(4000);
    expect(session.generateReply).toHaveBeenCalledTimes(event ? 0 : 1);
    session.emit(voice.AgentSessionEventTypes.Close);
    await running;
    expect(deps.report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'answered' }));
    expect(job.deleteRoom).toHaveBeenCalledOnce();
    expect(job.shutdown).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  },
);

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

it('survives a silent-pickup greeting on a session that is already closing', async () => {
  const { ctx, deps, job } = setup();
  session.generateReply.mockImplementationOnce(() => {
    throw new Error('AgentSession is closing, cannot use generateReply()');
  });
  const running = runPhoneCall(ctx, deps);
  await vi.advanceTimersByTimeAsync(4000);
  expect(deps.log.warn).toHaveBeenCalledWith('phone call: could not greet a silent pickup', expect.anything());
  session.emit(voice.AgentSessionEventTypes.Close);
  await running;
  expect(deps.report).toHaveBeenCalledOnce();
  expect(job.shutdown).toHaveBeenCalledOnce();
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

it("gives the voice today's date so it can place relative dates", () => {
  const text = phoneInstructions(
    { to: '+34922000000', callee: 'Bar', language: 'es-ES', onBehalfOf: 'Misha', goal: 'Table for 2' },
    new Date('2026-12-09T20:00:00Z'),
  );
  expect(text).toContain('It is Wednesday, 9 December 2026, 20:00 local time.');
  expect(text).toContain('RESPOND IN SPANISH (SPAIN). YOU MUST RESPOND UNMISTAKABLY IN SPANISH (SPAIN).');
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

it('hangs up on end_call only once the goodbye has played, with the recorded outcome', async () => {
  const { ctx, deps, job } = setup();
  const running = runPhoneCall(ctx, deps);
  await vi.advanceTimersByTimeAsync(0);
  const tools = new Map(agentOptions[0].tools.map((tool) => [tool.name, tool]));
  const outcome = { status: 'achieved', summary: 'Booked' };
  const done: Array<() => void> = [];
  const run = { ctx: { speechHandle: { addDoneCallback: (cb: () => void) => done.push(cb) } } };
  for (const name of ['record_outcome', 'end_call'])
    expect(await tools.get(name)!.execute(name === 'end_call' ? {} : outcome, run as never)).toMatchObject({
      replyRequired: false,
    });
  await vi.advanceTimersByTimeAsync(0);
  expect(deps.report).not.toHaveBeenCalled();
  done.forEach((cb) => cb());
  await running;
  expect(deps.report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'answered', outcome }));
  expect(job.deleteRoom).toHaveBeenCalledOnce();
});

it('treats a generation Gemini opens while a tool call is pending as its own speech, not a barge-in', async () => {
  const { ctx, deps } = setup();
  const running = runPhoneCall(ctx, deps);
  await vi.advanceTimersByTimeAsync(0);
  const gemini = sessionOptions[0].llm.session();
  gemini.startNewGeneration();
  expect(gemini.speechStarts).toBe(1);
  gemini.pendingToolCallIds.add('call-1');
  gemini.startNewGeneration();
  expect(gemini.speechStarts).toBe(1);
  gemini.handleInputSpeechStarted();
  expect(gemini.speechStarts).toBe(2);
  gemini.pendingToolCallIds.clear();
  gemini.startNewGeneration();
  expect(gemini.speechStarts).toBe(3);
  session.emit(voice.AgentSessionEventTypes.Close);
  await running;
});

it.each([
  ['es-ES', 'es-es-csagent-6', 'SPANISH (SPAIN)'],
  ['es-es', 'es-es-csagent-6', 'SPANISH (SPAIN)'],
  ['pt-PT', 'Kore', 'PORTUGUESE (PORTUGAL)'],
  ['Spanish please', 'Kore', 'Spanish please'],
])('speaks %s with voice %s, named %s, and pins non-blocking tools', async (language, voiceName, name) => {
  const { ctx, deps } = setup();
  const running = runPhoneCall(ctx, { ...deps, brief: { ...brief, language } });
  await vi.advanceTimersByTimeAsync(0);
  expect(modelOptions[0]).toMatchObject({ voice: voiceName, toolBehavior: Behavior.NON_BLOCKING });
  expect(phoneInstructions({ ...brief, language })).toContain(`RESPOND IN ${name}.`);
  session.emit(voice.AgentSessionEventTypes.Close);
  await running;
});
