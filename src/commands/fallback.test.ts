import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ResponseHandler, ResponsePayload } from '../response-registry.js';

const m = vi.hoisted(() => ({
  handlers: [] as ResponseHandler[],
  getPendingQuestion: vi.fn(),
  getSession: vi.fn(),
  deletePendingQuestion: vi.fn(),
  hasAdminPrivilege: vi.fn(),
  writeOutboundDirect: vi.fn(),
  setModel: vi.fn(),
}));

vi.mock('../log.js', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../db/connection.js', () => ({ getDb: () => ({}), hasTable: async () => true }));
vi.mock('../db/sessions.js', () => ({
  getPendingQuestion: m.getPendingQuestion,
  getSession: m.getSession,
  deletePendingQuestion: m.deletePendingQuestion,
}));
vi.mock('../modules/permissions/db/user-roles.js', () => ({ hasAdminPrivilege: m.hasAdminPrivilege }));
vi.mock('../session-manager.js', () => ({ resolveSession: vi.fn(), writeOutboundDirect: m.writeOutboundDirect }));
vi.mock('../response-registry.js', () => ({
  registerResponseHandler: (h: ResponseHandler) => m.handlers.push(h),
}));
vi.mock('./index.js', async (original) => ({
  ...(await original<typeof import('./index.js')>()),
  setModel: m.setModel,
  modelChangeConfirmation: () => 'model changed',
}));

await import('./fallback.js');

function tap(questionId = 'hcmd-model-1'): Promise<unknown> {
  const payload: ResponsePayload = {
    questionId,
    value: 'opus',
    userId: '42',
    channelType: 'telegram',
    platformId: 'telegram:1',
    threadId: null,
  };
  return m.handlers[0](payload);
}

beforeEach(() => {
  vi.clearAllMocks();
  m.getPendingQuestion.mockResolvedValue({
    session_id: 's1',
    platform_id: 'telegram:1',
    channel_type: 'telegram',
    thread_id: null,
  });
  m.getSession.mockResolvedValue({ id: 's1', agent_group_id: 'ag1' });
  m.deletePendingQuestion.mockResolvedValue(true);
  m.hasAdminPrivilege.mockResolvedValue(true);
  m.setModel.mockResolvedValue({ ok: true, view: {} });
});

describe('host-command card taps', () => {
  it('passes on cards that are not host commands', async () => {
    expect(await tap('q-1')).toBe(false);
  });

  it('refuses a non-admin without consuming the card, so an admin can still answer it', async () => {
    m.hasAdminPrivilege.mockResolvedValue(false);
    expect(await tap()).toBe('refused');
    expect(m.deletePendingQuestion).not.toHaveBeenCalled();
    expect(m.setModel).not.toHaveBeenCalled();
  });

  it('applies an admin tap once: a duplicate that finds the row claimed is ignored', async () => {
    expect(await tap()).toBe('accepted');
    m.deletePendingQuestion.mockResolvedValue(false);
    expect(await tap()).toBe('ignored');
    expect(m.setModel).toHaveBeenCalledTimes(1);
  });

  it('closes the card when the switch fails', async () => {
    m.setModel.mockResolvedValue({ ok: false, reason: 'invalid-value' });
    expect(await tap()).toBe('closed');
  });

  it('closes the card when its session is gone', async () => {
    m.getSession.mockResolvedValue(undefined);
    expect(await tap()).toBe('closed');
    expect(m.deletePendingQuestion).toHaveBeenCalled();
  });
});
