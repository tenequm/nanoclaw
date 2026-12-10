import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { getUndeliveredMessages } from '../db/messages-out.js';
import { closeSessionDb, initTestSessionDb } from '../mailbox/sqlite/connection.js';
import { placeCall, answerCall, phoneStatus } from './calls.js';

const brief = {
  to: '+12025550123',
  callee: 'Test desk',
  onBehalfOf: 'Alex',
  instructions: ' Ask about hours.\nCheck when the desk closes. ',
  language: 'en-US',
};

beforeEach(() => initTestSessionDb());
afterEach(() => closeSessionDb());

describe('phone tools', () => {
  it('rejects invalid numbers before enqueuing a call', async () => {
    for (const to of ['+1202555', '2025550123', '+02025550123', '+1 202 555 0123', '+1234567890123456', 12345]) {
      expect((await placeCall.handler({ ...brief, to })).isError).toBe(true);
    }
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('rejects missing, blank or oversized instructions before enqueuing a call', async () => {
    for (const instructions of [undefined, '   ', 'x'.repeat(1501)]) {
      expect((await placeCall.handler({ ...brief, instructions })).isError).toBe(true);
    }
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('enqueues only the brief fields with a fresh request id', async () => {
    const result = await placeCall.handler({ ...brief, action: 'other', requestId: 'provided' });
    expect(result.isError).not.toBe(true);
    const [msg] = getUndeliveredMessages();
    expect(msg.kind).toBe('system');
    expect(msg.id).not.toBe('provided');
    expect(JSON.parse(msg.content)).toEqual({ ...brief, action: 'place_call', requestId: msg.id });
  });

  it('enqueues the per-call options, with the voice id normalized', async () => {
    const options = {
      voice: ' UK-UA-Advisor-2 ',
      opening: 'agent_first',
      voicemail: 'leave_message',
      voicemailMessage: ' Привіт, передзвоню ввечері. ',
      maxDurationS: 90,
    };
    expect((await placeCall.handler({ ...brief, ...options })).isError).not.toBe(true);
    const [msg] = getUndeliveredMessages();
    expect(JSON.parse(msg.content)).toEqual({
      ...brief,
      ...options,
      voice: 'uk-ua-advisor-2',
      voicemailMessage: 'Привіт, передзвоню ввечері.',
      action: 'place_call',
      requestId: msg.id,
    });
  });

  it('rejects invalid per-call options before enqueuing a call', async () => {
    for (const options of [
      { voice: 'Tech Advisor 4' },
      { opening: 'whoever' },
      { silenceMs: 999 },
      { silenceMs: 2000, opening: 'agent_first' },
      { voicemail: 'leave_message' },
      { voicemailMessage: 'Call back.' },
      { voicemailMessage: 'x'.repeat(501), voicemail: 'leave_message' },
      { maxDurationS: 481 },
      { maxDurationS: '60' },
    ]) {
      expect((await placeCall.handler({ ...brief, ...options })).isError).toBe(true);
    }
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('passes the legacy goal / mayAccept / facts shape through for the host to turn into a prompt', async () => {
    const { instructions: _instructions, ...metadata } = brief;
    const legacy = { ...metadata, goal: 'Ask about hours', mayAccept: 'Any time', facts: 'Name Alex' };
    expect((await placeCall.handler(legacy)).isError).not.toBe(true);
    const [msg] = getUndeliveredMessages();
    expect(JSON.parse(msg.content)).toEqual({ ...legacy, action: 'place_call', requestId: msg.id });
    expect((await placeCall.handler({ ...metadata, goal: ' ' })).isError).toBe(true);
  });

  it('advertises the optional fields without the legacy ones', () => {
    const schema = placeCall.tool.inputSchema as { properties: Record<string, unknown>; required: string[] };
    expect(Object.keys(schema.properties)).toEqual(
      expect.arrayContaining(['voice', 'opening', 'silenceMs', 'voicemail', 'voicemailMessage', 'maxDurationS']),
    );
    expect(Object.keys(schema.properties)).not.toContain('goal');
    expect(schema.required.sort()).toEqual(['callee', 'instructions', 'language', 'onBehalfOf', 'to']);
  });

  it('enqueues a nonempty answer for the named call', async () => {
    expect((await answerCall.handler({ callId: 'id', answer: 'Yes' })).isError).toBe(true);
    expect((await answerCall.handler({ callId: 'id', questionId: 'q1', answer: ' ' })).isError).toBe(true);
    expect((await answerCall.handler({ callId: 'id', questionId: 'q1', answer: 'Yes' })).isError).not.toBe(true);
    const rows = getUndeliveredMessages();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].content)).toMatchObject({
      action: 'answer_call',
      callId: 'id',
      questionId: 'q1',
      answer: 'Yes',
    });
  });
});

describe('phone_status', () => {
  const accountSid = 'AC' + '1'.repeat(32);
  const base = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/`;
  const balance = { balance: '19.71', currency: 'USD' };
  const call = {
    to: '+12025550123',
    from: '+12025550124',
    start_time: '2026-01-02T03:04:05Z',
    duration: '45',
    status: 'completed',
    price: '-0.01230',
    price_unit: 'USD',
  };
  const savedSid = process.env.PHONE_TWILIO_ACCOUNT_SID;
  const mockFetch = () => spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
  let fetchSpy: ReturnType<typeof mockFetch>;

  beforeEach(() => {
    process.env.PHONE_TWILIO_ACCOUNT_SID = accountSid;
    fetchSpy = mockFetch();
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    if (savedSid === undefined) delete process.env.PHONE_TWILIO_ACCOUNT_SID;
    else process.env.PHONE_TWILIO_ACCOUNT_SID = savedSid;
  });

  async function statusText() {
    const { content } = await phoneStatus.handler({});
    expect(getUndeliveredMessages()).toHaveLength(0);
    expect(content[0].type).toBe('text');
    return content[0].text;
  }

  it('reads the balance and five recent calls without credentials and preserves price precision', async () => {
    fetchSpy.mockResolvedValueOnce(Response.json(balance)).mockResolvedValueOnce(
      Response.json({
        calls: [call, { ...call, price: null, price_unit: null }],
      }),
    );
    expect(await statusText()).toBe(
      [
        'Twilio balance: 19.71 USD.',
        '2026-01-02T03:04:05Z | to +12025550123 | from +12025550124 | 45s | completed | cost 0.01230 USD',
        '2026-01-02T03:04:05Z | to +12025550123 | from +12025550124 | 45s | completed | cost pending',
      ].join('\n'),
    );
    expect(fetchSpy.mock.calls.map(([url]) => String(url))).toEqual([
      base + 'Balance.json',
      base + 'Calls.json?PageSize=5',
    ]);
    for (const [, init] of fetchSpy.mock.calls) {
      expect(init?.method ?? 'GET').toBe('GET');
      expect(new Headers(init?.headers).has('Authorization')).toBe(false);
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it('keeps calls with unavailable numbers alongside calls with both numbers', async () => {
    fetchSpy
      .mockResolvedValueOnce(Response.json(balance))
      .mockResolvedValueOnce(
        Response.json({ calls: [call, { ...call, to: null, from: null, start_time: '', duration: '' }] }),
      );
    const text = await statusText();
    expect(text).toContain('to +12025550123 | from +12025550124');
    expect(text).toContain(
      'start pending | to unknown | from unknown | duration pending | completed | cost 0.01230 USD',
    );
  });

  it.each([401, 403])('keeps recent calls when the balance grant is missing (%i)', async (status) => {
    fetchSpy.mockResolvedValueOnce(new Response(null, { status })).mockResolvedValueOnce(Response.json({ calls: [] }));
    expect(await statusText()).toBe('Twilio balance: not granted through the gateway.\nNo recent calls.');
  });

  it('labels a malformed response as unexpected rather than unavailable', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('<html>proxy error</html>'))
      .mockResolvedValueOnce(Response.json({ calls: [{ ...call, status: null }] }));
    expect(await statusText()).toBe('Twilio balance: unexpected response.\nRecent calls: unexpected response.');
  });

  it('keeps the balance when the calls request times out', async () => {
    const timeout = spyOn(AbortSignal, 'timeout').mockImplementation(() =>
      AbortSignal.abort(new DOMException('Timed out', 'TimeoutError')),
    );
    try {
      fetchSpy.mockResolvedValueOnce(Response.json(balance)).mockImplementationOnce(async (_url, init) => {
        init?.signal?.throwIfAborted();
        throw new Error('Missing timeout');
      });
      expect(await statusText()).toBe('Twilio balance: 19.71 USD.\nRecent calls: timed out.');
      expect(timeout.mock.calls).toEqual([[10_000], [10_000]]);
    } finally {
      timeout.mockRestore();
    }
  });

  it('skips both requests when the account is unset', async () => {
    delete process.env.PHONE_TWILIO_ACCOUNT_SID;
    expect(await statusText()).toContain('Twilio is not configured');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
