import { EventEmitter } from 'node:events';

import { Behavior } from '@google/genai';
import { voice } from '@livekit/agents';
import { RoomEvent } from '@livekit/rtc-node';
import { SipCallError, SipClient } from 'livekit-server-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { PHONE_MAX_CALL_MS } from './channels/voice-mode-protocol.js';
import { LINE_DEFAULT_CHOICE } from './voice-mode-tts.js';
import {
  DEFAULT_PHONE_VOICE,
  phoneInstructions,
  runPhoneCall,
  sipDial,
  calleeTimeZone,
  type PhoneBrief,
  type PhoneReport,
} from './voice-mode-phone.js';

const session = Object.assign(new EventEmitter(), {
  start: vi.fn(),
  generateReply: vi.fn(),
  close: vi.fn().mockResolvedValue(undefined),
  input: { setAudioEnabled: vi.fn() },
});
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

const brief: PhoneBrief = {
  to: '+12025550123',
  language: 'en',
  instructions: 'Ask about hours',
  callee: 'Desk',
  onBehalfOf: 'Alex',
};
function setup() {
  const job = {
    connect: vi.fn().mockResolvedValue(undefined),
    room: Object.assign(new EventEmitter(), { name: 'test-room', remoteParticipants: new Map([['callee', {}]]) }),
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

beforeEach(() => {
  vi.useFakeTimers();
  session.start.mockResolvedValue(undefined);
});
afterEach(() => {
  session.removeAllListeners();
  session.start.mockReset();
  session.generateReply.mockClear();
  session.close.mockClear();
  session.input.setAudioEnabled.mockClear();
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

it('preserves the approved instructions and appends only the two footer lines', () => {
  const instructions = '  Ask about hours.\nUse the side entrance.  ';
  const text = phoneInstructions({ ...brief, instructions, to: '+34922000000' }, new Date('2026-12-09T20:00:00Z'));
  expect(text).toBe(
    instructions +
      '\n\nIt is Wednesday, 9 December 2026, 20:00 local time.\n' +
      'Always say you are an AI assistant calling on behalf of Alex. Never pay or agree to a deposit, card guarantee or fee.',
  );
});

it.each([
  ['+34922123456', 'Atlantic/Canary'],
  ['+34828123456', 'Atlantic/Canary'],
  ['+34911234567', 'Europe/Madrid'],
  ['+34612345678', 'Europe/Madrid'],
  ['+351213456789', 'Europe/Lisbon'],
  ['+351296123456', 'Atlantic/Azores'],
])('places %s in %s', (to, zone) => {
  expect(calleeTimeZone(to)).toBe(zone);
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
  ['es-ES', undefined, undefined, 'es-es-csagent-6'],
  ['es-es', undefined, undefined, 'es-es-csagent-6'],
  ['uk-UA', undefined, undefined, DEFAULT_PHONE_VOICE],
  ['Spanish please', undefined, undefined, DEFAULT_PHONE_VOICE],
  ['es-ES', undefined, 'kore', 'kore'],
  ['es-ES', 'uk-ua-advisor-2', 'kore', 'uk-ua-advisor-2'],
  ['uk-UA', 'uk-ua-advisor-2', undefined, 'uk-ua-advisor-2'],
] as const)(
  'speaks %s with brief voice %s and worker voice %s as %s, with non-blocking tools',
  async (language, briefVoice, workerVoice, expected) => {
    const { ctx, deps } = setup();
    const running = runPhoneCall(ctx, {
      ...deps,
      voice: workerVoice,
      brief: { ...brief, language, voice: briefVoice },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(modelOptions[0]).toMatchObject({ voice: expected, toolBehavior: Behavior.NON_BLOCKING });
    session.emit(voice.AgentSessionEventTypes.Close);
    await running;
  },
);

it('defaults to the voice Hey Dan lines speak with', () => {
  expect(DEFAULT_PHONE_VOICE).toBe(LINE_DEFAULT_CHOICE.voice);
});

/** A dial that rings until the test answers or rejects it. */
function ringing() {
  let answer!: () => void;
  let reject!: (err: Error) => void;
  const dial = vi.fn(
    () =>
      new Promise<void>((resolve, fail) => {
        answer = resolve;
        reject = fail;
      }),
  );
  return { dial, answer: () => answer(), reject: (err: Error) => reject(err) };
}

it('brings the session up while it rings, deaf and silent until the callee answers', async () => {
  const { ctx, deps } = setup();
  const line = ringing();
  const running = runPhoneCall(ctx, { ...deps, dial: line.dial, brief: { ...brief, opening: 'agent_first' } });
  await vi.advanceTimersByTimeAsync(0);
  expect(session.start).toHaveBeenCalledOnce();
  expect(session.start).toHaveBeenCalledBefore(line.dial);
  expect(session.start).toHaveBeenCalledWith(
    expect.objectContaining({ inputOptions: { participantIdentity: 'callee' } }),
  );
  expect(session.input.setAudioEnabled.mock.calls).toEqual([[false]]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(session.generateReply).not.toHaveBeenCalled();
  line.answer();
  await vi.advanceTimersByTimeAsync(0);
  expect(session.input.setAudioEnabled.mock.calls).toEqual([[false], [true]]);
  expect(session.input.setAudioEnabled).toHaveBeenCalledBefore(session.generateReply);
  session.emit(voice.AgentSessionEventTypes.Close);
  await running;
});

it('greets as soon as the call is answered with agent_first, and never again on silence', async () => {
  const { ctx, deps } = setup();
  const line = ringing();
  const running = runPhoneCall(ctx, { ...deps, dial: line.dial, brief: { ...brief, opening: 'agent_first' } });
  await vi.advanceTimersByTimeAsync(0);
  line.answer();
  await vi.advanceTimersByTimeAsync(0);
  expect(session.generateReply).toHaveBeenCalledExactlyOnceWith({
    instructions: expect.stringContaining('just answered'),
  });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(session.generateReply).toHaveBeenCalledOnce();
  session.emit(voice.AgentSessionEventTypes.Close);
  await running;
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  [undefined, 4000],
  [1500, 1500],
])('waits for the callee with callee_first, greeting a silent pickup after %s ms (%i)', async (silenceMs, waits) => {
  const { ctx, deps } = setup();
  const line = ringing();
  const running = runPhoneCall(ctx, {
    ...deps,
    dial: line.dial,
    brief: { ...brief, opening: 'callee_first', silenceMs },
  });
  // Ringing time does not count as silence.
  await vi.advanceTimersByTimeAsync(10_000);
  line.answer();
  await vi.advanceTimersByTimeAsync(waits - 1);
  expect(session.generateReply).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(session.generateReply).toHaveBeenCalledExactlyOnceWith({
    instructions: expect.stringContaining('nobody has spoken'),
  });
  session.emit(voice.AgentSessionEventTypes.Close);
  await running;
});

it.each([
  ['not answered', new SipCallError('dial', 'busy', 400, 'failed', { sip_status_code: '486' }), 'not_answered'],
  ['broken', new Error('trunk gone'), 'failed'],
] as const)('closes the warm session when the call is %s', async (_label, error, status) => {
  const { ctx, deps, job } = setup();
  const line = ringing();
  const running = runPhoneCall(ctx, { ...deps, dial: line.dial });
  await vi.advanceTimersByTimeAsync(5000);
  line.reject(error);
  await running;
  expect(deps.report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status }));
  expect(session.close).toHaveBeenCalledOnce();
  expect(deps.report).toHaveBeenCalledBefore(session.close);
  expect(session.close).toHaveBeenCalledBefore(job.deleteRoom);
  expect(job.deleteRoom).toHaveBeenCalledBefore(job.shutdown);
  expect(session.generateReply).not.toHaveBeenCalled();
  expect(session.input.setAudioEnabled.mock.calls).toEqual([[false]]);
  expect(job.waitForParticipant).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('hangs up while it still rings when the session fails, and reports why', async () => {
  const { ctx, deps, job } = setup();
  const line = ringing();
  session.start.mockRejectedValueOnce(new Error('Gemini refused the setup'));
  const running = runPhoneCall(ctx, { ...deps, dial: line.dial });
  await vi.advanceTimersByTimeAsync(0);
  // Deleting the room drops the ringing SIP leg; the dial then fails.
  expect(job.deleteRoom).toHaveBeenCalledOnce();
  expect(deps.report).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ status: 'failed', detail: 'Gemini refused the setup' }),
  );
  line.reject(new SipCallError('dial', 'cancelled', 400, 'failed', { sip_status_code: '487' }));
  await running;
  expect(deps.report).toHaveBeenCalledOnce();
  expect(job.shutdown).toHaveBeenCalledOnce();
  expect(session.generateReply).not.toHaveBeenCalled();
});

it('hangs up at once when the voice session drops while it rings', async () => {
  const { ctx, deps, job } = setup();
  const line = ringing();
  const running = runPhoneCall(ctx, { ...deps, dial: line.dial, brief: { ...brief, opening: 'agent_first' } });
  await vi.advanceTimersByTimeAsync(0);
  session.emit(voice.AgentSessionEventTypes.Close, { reason: voice.CloseReason.ERROR });
  await vi.advanceTimersByTimeAsync(0);
  expect(deps.report).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ status: 'failed', detail: 'the voice session closed before the call was answered' }),
  );
  expect(job.deleteRoom).toHaveBeenCalledOnce();
  line.answer();
  await running;
  expect(deps.report).toHaveBeenCalledOnce();
  expect(session.generateReply).not.toHaveBeenCalled();
  expect(job.waitForParticipant).not.toHaveBeenCalled();
});

it('reports a declined call as not answered even when the decline closed the session first', async () => {
  const { ctx, deps } = setup();
  const line = ringing();
  const running = runPhoneCall(ctx, { ...deps, dial: line.dial });
  await vi.advanceTimersByTimeAsync(0);
  session.emit(voice.AgentSessionEventTypes.Close, { reason: voice.CloseReason.PARTICIPANT_DISCONNECTED });
  await vi.advanceTimersByTimeAsync(0);
  expect(deps.report).not.toHaveBeenCalled();
  line.reject(new SipCallError('dial', 'declined', 400, 'failed', { sip_status_code: '603' }));
  await running;
  expect(deps.report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'not_answered' }));
});

it('hangs up at once on an answer after the session closed while it rang', async () => {
  const { ctx, deps, job } = setup();
  const line = ringing();
  const running = runPhoneCall(ctx, { ...deps, dial: line.dial, brief: { ...brief, opening: 'agent_first' } });
  await vi.advanceTimersByTimeAsync(0);
  session.emit(voice.AgentSessionEventTypes.Close, { reason: voice.CloseReason.PARTICIPANT_DISCONNECTED });
  await vi.advanceTimersByTimeAsync(5000);
  expect(deps.report).not.toHaveBeenCalled();
  line.answer();
  await running;
  expect(deps.report).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ status: 'failed', detail: 'the voice session closed before the call was answered' }),
  );
  expect(session.generateReply).not.toHaveBeenCalled();
  expect(job.deleteRoom).toHaveBeenCalledOnce();
});

it('stops waiting for a callee who hung up while the session was starting', async () => {
  const { ctx, deps, job } = setup();
  const line = ringing();
  let started!: () => void;
  session.start.mockReturnValueOnce(new Promise<void>((resolve) => (started = resolve)));
  job.waitForParticipant.mockReturnValueOnce(new Promise(() => undefined));
  const running = runPhoneCall(ctx, { ...deps, dial: line.dial });
  await vi.advanceTimersByTimeAsync(0);
  line.answer();
  await vi.advanceTimersByTimeAsync(0);
  started();
  await vi.advanceTimersByTimeAsync(0);
  expect(job.waitForParticipant).toHaveBeenCalledOnce();
  session.emit(voice.AgentSessionEventTypes.Close, { reason: voice.CloseReason.PARTICIPANT_DISCONNECTED });
  await running;
  expect(deps.report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'answered' }));
  expect(session.generateReply).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('ends the call when the callee left before the disconnect listener was up', async () => {
  const { ctx, deps, job } = setup();
  job.room.remoteParticipants.clear();
  const line = ringing();
  const running = runPhoneCall(ctx, { ...deps, dial: line.dial, brief: { ...brief, opening: 'agent_first' } });
  await vi.advanceTimersByTimeAsync(0);
  line.answer();
  await running;
  expect(deps.report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'answered' }));
  expect(session.input.setAudioEnabled).not.toHaveBeenCalledWith(true);
  expect(session.generateReply).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('reports a session that fails after the answer as failed, not answered', async () => {
  const { ctx, deps } = setup();
  const line = ringing();
  let failStart!: (err: Error) => void;
  session.start.mockReturnValueOnce(new Promise((_resolve, fail) => (failStart = fail)));
  const running = runPhoneCall(ctx, { ...deps, dial: line.dial });
  await vi.advanceTimersByTimeAsync(0);
  line.answer();
  await vi.advanceTimersByTimeAsync(0);
  failStart(new Error('setup timed out'));
  await running;
  expect(deps.report).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ status: 'failed', detail: 'setup timed out' }),
  );
});

it.each([
  [undefined, PHONE_MAX_CALL_MS],
  [60, 60_000],
  [10_000, PHONE_MAX_CALL_MS],
])('hangs up at the call cap counted from the answer (maxDurationS %s)', async (maxDurationS, capMs) => {
  const { ctx, deps } = setup();
  const line = ringing();
  const running = runPhoneCall(ctx, { ...deps, dial: line.dial, brief: { ...brief, maxDurationS } });
  await vi.advanceTimersByTimeAsync(30_000);
  line.answer();
  await vi.advanceTimersByTimeAsync(capMs - 1);
  expect(deps.report).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await running;
  expect(deps.report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'answered' }));
  expect(deps.log.warn).toHaveBeenCalledWith('phone call: over its time limit; hanging up');
});

it.each([
  [undefined, 520],
  [90, 130],
])('gives the trunk the cap plus the ringing window as a backstop (maxDurationS %s)', async (maxDurationS, seconds) => {
  const create = vi.spyOn(SipClient.prototype, 'createSipParticipant').mockResolvedValue({} as never);
  await sipDial({ VOICE_MODE_PHONE_TRUNK_ID: 'trunk' }, { ...brief, maxDurationS })('test-room');
  expect(create.mock.calls[0][3]).toMatchObject({ maxCallDuration: seconds, participantIdentity: 'callee' });
});

it('appends the approved voicemail message only for leave_message', () => {
  const now = new Date('2026-12-09T20:00:00Z');
  const message = 'Привіт, це асистент Міші. Він передзвонить увечері.';
  const leave = phoneInstructions({ ...brief, voicemail: 'leave_message', voicemailMessage: message }, now);
  expect(leave).toBe(
    phoneInstructions(brief, now) +
      '\nIf voicemail answers, wait for the tone, say this message once, then call record_outcome with no_human and end_call:\n' +
      message,
  );
  expect(phoneInstructions({ ...brief, voicemail: 'hang_up' }, now)).toBe(phoneInstructions(brief, now));
});
