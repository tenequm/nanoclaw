/**
 * A new runtime's gateway input names the agent provider it runs, resolved the
 * same way spawn resolves it, so a gateway that grants model credentials per
 * agent can attach the right one. Adoption passes none. Behind a proxy, the
 * HTTP mailbox address the runner context names joins the bypass list.
 */
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SupervisedHandle } from './drivers/session-events.js';

const { prepare } = vi.hoisted(() => ({ prepare: vi.fn() }));
vi.mock('./config.js', async () => {
  const actual = await vi.importActual<typeof import('./config.js')>('./config.js');
  const root = `/tmp/nanoclaw-test-gateway-input-${process.pid}`;
  // The stock default provider, not one a host's .env sets: the cases name claude.
  return { ...actual, DATA_DIR: `${root}/data`, GROUPS_DIR: `${root}/groups`, DEFAULT_AGENT_PROVIDER: 'claude' };
});
vi.mock('./drivers/index.js', () => {
  const driver = { kind: 'fake', listSessions: async () => [], prepare, capabilities: () => ({}) };
  return { getSessionDriver: () => driver, isSessionEventsDriver: () => false };
});

import { isContainerRunning, killContainer, wakeContainer } from './container-runner.js';
import { ensureContainerConfig } from './db/container-configs.js';
import { initTestDb, closeDb, runMigrations, createAgentGroup, createSession } from './db/index.js';
import { type GatewayContribution, type GatewaySessionInput, resetGatewayProvider } from './gateway-providers/index.js';
import { HttpServedAgentMailbox } from './mailbox/http/index.js';
import { registerAgentMailbox, resetAgentMailboxForTesting } from './mailbox/index.js';
import type { Session } from './types.js';

const ensure = vi.fn(async (_input: GatewaySessionInput): Promise<{ contribution: GatewayContribution }> => ({
  contribution: { networkAccess: { endpoint: 'localhost', target: { kind: 'host' } } },
}));

function session(agentProvider: string | null): Session {
  const now = new Date().toISOString();
  return {
    id: 'sess-1',
    agent_group_id: 'ag-1',
    messaging_group_id: null,
    thread_id: null,
    agent_provider: agentProvider,
    status: 'active',
    container_status: 'running',
    last_active: now,
    created_at: now,
  };
}

function fakeHandle(): SupervisedHandle {
  return {
    key: { installSlug: 'test-install', agentGroupId: 'ag-1', sessionId: 'sess-1' },
    name: 'nanoclaw-v2-sess-1',
    async start() {},
    async stop() {},
    async status() {
      return { phase: 'running' };
    },
    onTerminal() {},
  } as unknown as SupervisedHandle;
}

beforeEach(async () => {
  ensure.mockClear();
  prepare.mockReset();
  prepare.mockResolvedValue(fakeHandle());
  resetGatewayProvider({
    kind: 'fixture',
    agentSkills: [],
    sessions: { ensure },
    approvals: { subscribe: async () => {} },
  });
  const db = await initTestDb();
  await runMigrations(db);
  await createAgentGroup({
    id: 'ag-1',
    name: 'Test Agent',
    folder: 'test-agent',
    agent_provider: null,
    created_at: new Date().toISOString(),
  });
  await ensureContainerConfig('ag-1');
});

afterEach(async () => {
  if (isContainerRunning('sess-1')) {
    killContainer('sess-1', 'test-teardown');
    await vi.waitFor(() => expect(isContainerRunning('sess-1')).toBe(false));
  }
  resetGatewayProvider();
  await closeDb();
  fs.rmSync(`/tmp/nanoclaw-test-gateway-input-${process.pid}`, { recursive: true, force: true });
});

describe('gateway session input on spawn', () => {
  it('names the provider a group with no configured provider runs (claude)', async () => {
    await createSession(session(null));
    expect(await wakeContainer(session(null))).toBe(true);
    expect(ensure).toHaveBeenCalledWith(
      expect.objectContaining({ disposition: 'create', provider: 'claude' }),
      expect.anything(),
    );
  });

  it("names the session's pinned provider, resolved as spawn resolves it", async () => {
    await createSession(session('Fixture-Provider'));
    expect(await wakeContainer(session('Fixture-Provider'))).toBe(true);
    expect(ensure.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ disposition: 'create', provider: 'fixture-provider' }),
    );
  });
});

describe('mailbox proxy bypass on spawn', () => {
  it("adds the runner context's mailbox address to a proxied gateway's bypass list", async () => {
    const composed = resetAgentMailboxForTesting()!;
    registerAgentMailbox(
      () =>
        new HttpServedAgentMailbox(() => ({
          transport: 'http',
          bind: '127.0.0.1',
          port: 3010,
          url: 'http://mailbox.test:3010',
        })),
    );
    ensure.mockResolvedValueOnce({
      contribution: {
        env: { HTTPS_PROXY: 'http://remote-gateway:15001' },
        networkAccess: { endpoint: 'localhost', target: { kind: 'host' } },
      },
    });
    try {
      await createSession(session(null));
      expect(await wakeContainer(session(null))).toBe(true);
    } finally {
      resetAgentMailboxForTesting();
      registerAgentMailbox(composed);
    }
    // objectContaining: the claude provider also contributes the operator's
    // CLAUDE_CODE_AUTO_COMPACT_WINDOW from the shell (agent shells set it) or .env.
    expect(prepare.mock.calls[0]?.[0].containers[0].contributedEnv).toEqual(
      expect.objectContaining({
        HTTPS_PROXY: 'http://remote-gateway:15001',
        NO_PROXY: 'mailbox.test:3010',
        no_proxy: 'mailbox.test:3010',
      }),
    );
  });
});
