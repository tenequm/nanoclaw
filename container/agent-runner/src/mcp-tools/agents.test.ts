import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from '../mailbox/sqlite/connection.js';
import { getUndeliveredMessages } from '../db/messages-out.js';
import { createAgent, spawnAgent, stopAgent } from './agents.js';

beforeEach(() => initTestSessionDb());
afterEach(() => closeSessionDb());

describe('create_agent', () => {
  it('carries the template ref in the outbound request', async () => {
    const result = await createAgent.handler({ name: 'SDR Bot', template: 'sales/sdr' });

    expect(result.isError).not.toBe(true);
    expect(JSON.parse(getUndeliveredMessages()[0].content)).toMatchObject({
      action: 'create_agent',
      name: 'SDR Bot',
      instructions: null,
      template: 'sales/sdr',
    });
  });

  it('omits the template key when absent or empty', async () => {
    for (const args of [{ name: 'Plain' }, { name: 'Plain', template: '' }]) {
      await createAgent.handler(args);
    }

    for (const message of getUndeliveredMessages()) {
      expect(JSON.parse(message.content)).not.toHaveProperty('template');
    }
  });
});

it('requires a machine and returns an inline result for each UUID system row', async () => {
  const launch = { project: 'sample', name: 'test', brief: 'Check tests' };
  expect((await spawnAgent.handler(launch)).isError).toBe(true);
  expect(getUndeliveredMessages()).toHaveLength(0);
  for (const [tool, args, result] of [
    [spawnAgent, { ...launch, machine: 'worker' }, { started: true, address: 'test@sample:worker', note: 'Started.' }],
    [stopAgent, { address: 'test@sample:worker' }, { stopped: false, reason: 'Offline.' }],
  ] as const) {
    const pending = tool.handler(args);
    const row = getUndeliveredMessages().at(-1)!;
    expect(row.kind).toBe('system');
    expect(row.id).toMatch(/^[a-f0-9-]{36}$/);
    expect(JSON.parse(row.content)).toEqual({ action: tool.tool.name, ...args });
    const id = 'peer-agent-' + row.id;
    getInboundDb()
      .prepare("INSERT INTO messages_in(id,seq,kind,timestamp,trigger,content) VALUES (?,?,'system',?,0,?)")
      .run(id, getUndeliveredMessages().length * 2, new Date().toISOString(), JSON.stringify(result));
    const answer = await pending;
    expect(answer.isError).not.toBe(true);
    expect(JSON.parse(String(answer.content[0].text))).toEqual(result);
    expect(getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id=?').get(id)).toEqual({
      status: 'completed',
    });
  }
  expect(getUndeliveredMessages()).toHaveLength(2);
});

it('limits client choices, omits claude and never sends Codex to a legacy host', async () => {
  const args = { machine: 'worker', project: 'sample', name: 'test', brief: 'Check tests' };
  const submit = (client: string) => spawnAgent.handler({ ...args, client }, { signal: AbortSignal.abort() });
  expect(spawnAgent.tool.inputSchema.properties?.client).toMatchObject({ enum: ['claude', 'codex', 'agy'] });
  const db = getInboundDb();
  db.prepare("INSERT INTO mesh_machines VALUES ('worker','online','[]')").run();
  expect((await submit('other')).isError).toBe(true);
  expect(JSON.parse(String((await submit('agy')).content[0].text))).toMatchObject({
    started: false,
    reason: expect.stringContaining('No machine is known to launch Antigravity agents'),
  });
  expect(JSON.parse(String((await submit('codex')).content[0].text))).toMatchObject({
    started: false,
    reason: expect.stringContaining('No machine is known to launch Codex agents'),
  });
  expect(getUndeliveredMessages()).toHaveLength(0);
  await submit('claude');
  db.prepare("INSERT INTO mesh_machine_clients VALUES ('worker',?)").run(JSON.stringify(['claude', 'codex']));
  await submit('codex');
  expect(getUndeliveredMessages().map((row) => JSON.parse(row.content))).toEqual([
    { action: 'spawn_agent', ...args },
    { action: 'spawn_agent_with_client', ...args, client: 'codex' },
  ]);
});

it('refuses an unknown argument instead of launching the default client', async () => {
  const args = { machine: 'worker', project: 'sample', name: 'test', brief: 'Check tests' };
  for (const key of ['Client', 'clinet', 'agent']) {
    const answer = await spawnAgent.handler({ ...args, [key]: 'codex' });
    expect(answer.isError).toBe(true);
    expect(String(answer.content[0].text)).toContain(key);
  }
  expect((await stopAgent.handler({ address: 'test@sample:worker', force: true })).isError).toBe(true);
  expect(getUndeliveredMessages()).toHaveLength(0);
});

it('leaves the target check to a client-aware host and promises no outcome once the host forgets clients', async () => {
  const launch = { machine: 'worker', project: 'sample', name: 'test', brief: 'Check tests', client: 'codex' };
  const db = getInboundDb();
  db.prepare("INSERT INTO mesh_machines VALUES ('worker','online','[]')").run();
  db.prepare("INSERT INTO mesh_machine_clients VALUES ('worker',?)").run(JSON.stringify(['claude']));
  const stop = new AbortController();
  const pending = spawnAgent.handler(launch, { signal: stop.signal });
  await Bun.sleep(20);
  expect(getUndeliveredMessages()).toHaveLength(1);
  // A rolled-back host rewrites only the machines.
  db.exec("DELETE FROM mesh_machines; INSERT INTO mesh_machines VALUES ('worker','online','[]')");
  stop.abort();
  expect(JSON.parse(String((await pending).content[0].text))).toEqual({
    started: false,
    reason: expect.stringContaining('may never start'),
    known: [],
  });
});

it('does not claim a pending launch was refused after 45 seconds', async () => {
  const { spyOn } = await import('bun:test');
  const clock = spyOn(Date, 'now');
  try {
    const pending = spawnAgent.handler({ project: 'sample', machine: 'worker', name: 'test', brief: 'Check tests' });
    // The wait starts once the row is written.
    await Bun.sleep(20);
    clock.mockReturnValue(Date.now() + 45001);
    const answer = await pending;
    expect(JSON.parse(String(answer.content[0].text))).toEqual({
      started: false,
      reason: expect.stringContaining('Do not launch it again'),
      known: [],
    });
  } finally {
    clock.mockRestore();
  }
});
