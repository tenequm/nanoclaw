import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { getUndeliveredMessages } from '../db/messages-out.js';
import { closeSessionDb, initTestSessionDb } from '../mailbox/sqlite/connection.js';
import { placeCall, answerCall } from './calls.js';

const brief = {
  to: '+12025550123',
  callee: 'Test desk',
  onBehalfOf: 'Alex',
  goal: 'Ask about hours',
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

  it('enqueues only the brief fields with a fresh request id', async () => {
    const args = { ...brief, facts: 'Test fact', mayAccept: 'Only opening hours' };
    const result = await placeCall.handler({ ...args, action: 'other', requestId: 'provided' });
    expect(result.isError).not.toBe(true);
    const [msg] = getUndeliveredMessages();
    expect(msg.kind).toBe('system');
    expect(msg.id).not.toBe('provided');
    expect(JSON.parse(msg.content)).toEqual({ ...args, action: 'place_call', requestId: msg.id });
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
