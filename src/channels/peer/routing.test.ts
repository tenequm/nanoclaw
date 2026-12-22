import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initTestDb, runMigrations, getDb, closeDb, createAgentGroup } from '../../db/index.js';
import { createSession } from '../../db/sessions.js';
import { initSessionFolder } from '../../session-manager.js';
import { setDeliveryAdapter, deliverSessionMessages } from '../../delivery.js';
import { outboundDbPath, inboundDbPath } from '../../mailbox/sqlite/paths.js';
import { DATA_DIR } from '../../config.js';
import type { Session } from '../../types.js';
import { registerSession, setMeshMembership, enrollMachine } from './store.js';
import { drainInbound, routeAgentPeer, sendRemote } from './routing.js';

vi.mock('../../config.js', async (original) => ({
  ...(await original<typeof import('../../config.js')>()),
  DATA_DIR: mkdtempSync(join(tmpdir(), 'nanoclaw-a2-peer-route-')),
}));
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn().mockResolvedValue(undefined) }));
beforeEach(async () => {
  await runMigrations(await initTestDb());
});
afterEach(async () => {
  await closeDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
});

async function registerTestMachine(name: string) {
  const publicKey = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    .publicKey.export({ format: 'der', type: 'spki' })
    .toString('base64url');
  const id = await enrollMachine(name, publicKey);
  await getDb().run(
    'UPDATE peer_machines SET epoch=1,epoch_seen_at=?,last_seen_at=? WHERE id=?',
    Date.now(),
    Date.now(),
    id,
  );
  const key = '12-1234abcd';
  const info = await registerSession(id, key, {
    epoch: 1,
    name: 'review',
    project: 'test',
    nameSource: 'user',
    startedAt: 0,
    entrypoint: 'cli',
    status: 'idle',
    claudeCode: 'test',
    sessionId: name,
  });
  return { id, key, address: info.address };
}
it('delivers a reply only to the agent session that asked, even when another session is newer', async () => {
  const remote = await registerTestMachine('test');
  const agent = 'test-agent';
  await createAgentGroup({
    id: agent,
    name: agent,
    folder: agent,
    agent_provider: null,
    created_at: new Date().toISOString(),
  });
  await setMeshMembership(agent, true);
  const session: Session = {
    id: 'sess-asking',
    agent_group_id: agent,
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at: new Date().toISOString(),
  };
  await createSession(session);
  await createSession({ ...session, id: 'sess-newer', last_active: new Date().toISOString() });
  initSessionFolder(agent, session.id);
  const outbox = new Database(outboundDbPath(agent, session.id));
  try {
    outbox
      .prepare(
        "INSERT INTO messages_out(id,timestamp,kind,platform_id,channel_type,content) VALUES ('ask',datetime('now'),'chat',?,'peer',?)",
      )
      .run(remote.address, JSON.stringify({ text: 'question' }));
  } finally {
    outbox.close();
  }
  const external = vi.fn();
  setDeliveryAdapter({ deliver: external });
  await deliverSessionMessages(session);
  expect(external).not.toHaveBeenCalled();
  // A runner can also write structured content directly to the outbound mailbox.
  const raw = new Database(outboundDbPath(agent, session.id));
  try {
    raw
      .prepare(
        "INSERT INTO messages_out(id,timestamp,kind,platform_id,channel_type,content) VALUES ('raw',datetime('now'),'chat-sdk',?,'peer',?)",
      )
      .run(
        remote.address,
        JSON.stringify({
          type: 'ask_question',
          questionId: 'raw',
          title: 'Review',
          question: 'Ready?',
          options: [{ label: 'Yes', value: 'hidden' }],
          files: ['/private/report.txt'],
          attachments: [{ data: 'private' }],
        }),
      );
  } finally {
    raw.close();
  }
  await deliverSessionMessages(session);
  const event = await getDb().get<{ payload: string }>(
    "SELECT payload FROM peer_events WHERE kind='message' ORDER BY seq DESC LIMIT 1",
  );
  const payload = JSON.parse(event!.payload);
  expect(payload.text).toBe('Review\nReady?\nYes\n[file not sent: report.txt]');
  for (const key of ['files', 'attachments', 'options']) expect(payload).not.toHaveProperty(key);
  const endpoint = await getDb().get<{ id: string }>('SELECT id FROM peer_endpoints WHERE actor=?', session.id);
  const { heartbeat } = await import('./lifecycle.js');
  const { seq } = (await getDb().get<{ seq: number }>('SELECT MAX(seq) AS seq FROM peer_events'))!;
  await heartbeat(remote.id, { epoch: 1, cursor: seq, sessions: [{ key: remote.key, status: 'idle' }] });
  const reply = {
    epoch: 1,
    id: randomUUID(),
    from: { session: remote.key },
    to: { endpoint: endpoint!.id },
    text: 'answer',
    hopChain: [],
    fromMode: 'prompting' as const,
    origin: 'peer' as const,
    notifyWhenIdle: false,
    failureNotice: false,
    senderId: 'telegram:1',
    senderRole: 'owner',
    stagedPath: 'private',
  };
  await sendRemote(remote.id, reply);
  await sendRemote(remote.id, reply);
  await drainInbound();
  expect((await sendRemote(remote.id, reply)).message.state).toBe('accepted');
  const inbox = new Database(inboundDbPath(agent, session.id), { readonly: true });
  try {
    const rows = inbox.prepare("SELECT content,channel_type FROM messages_in WHERE kind='chat'").all() as {
      content: string;
      channel_type: string;
    }[];
    expect(inbox.prepare("SELECT kind FROM messages_in WHERE id='peer-question-raw'").get()).toEqual({
      kind: 'system',
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].channel_type).toBe('peer');
    expect(JSON.parse(rows[0].content)).toEqual({
      text: 'answer',
      sender: remote.address,
      senderKind: 'session',
      senderId: 'peer:test',
      replyTo: expect.objectContaining({ text: payload.text }),
    });
  } finally {
    inbox.close();
  }
});

it('creates a dedicated chat per remote, drops omitted heartbeat sessions and enforces the hop limit', async () => {
  const { heartbeat, resetHops, reports } = await import('./lifecycle.js');
  const { getSession } = await import('../../db/sessions.js');
  const remote = await registerTestMachine('test');
  await createAgentGroup({
    id: 'test-agent',
    name: 'Test Agent',
    folder: 'test-agent',
    agent_provider: null,
    created_at: new Date().toISOString(),
  });
  await setMeshMembership('test-agent', true);
  const start = {
    epoch: 1,
    id: randomUUID(),
    from: { session: remote.key },
    to: { address: 'test-agent' },
    text: 'question',
    hopChain: ['a'.repeat(24)],
    fromMode: 'prompting' as const,
    origin: 'unknown' as const,
    notifyWhenIdle: false,
    failureNotice: false,
  };
  const result = await sendRemote(remote.id, start);
  const endpoint = await getDb().get<{ actor: string }>(
    'SELECT actor FROM peer_endpoints WHERE id=?',
    result.message.endpoint.id,
  );
  const hub = (await getSession(endpoint!.actor))!;
  const outbound = await routeAgentPeer(hub, {
    id: 'reply',
    platformId: hub.messaging_group_id,
    content: JSON.stringify({ text: 'answer' }),
  });
  const frame = await getDb().get<{ payload: string }>("SELECT payload FROM peer_events WHERE kind='message'");
  expect(JSON.parse(frame!.payload)).toMatchObject({
    hopChain: start.hopChain,
    fromMode: 'bypass',
    session: remote.key,
    hop: { count: 2 },
  });
  const report = {
    id: outbound.message.id,
    session: remote.key,
    kind: 'state' as const,
    reason: null,
    at: Date.now(),
    state: 'held' as const,
  };
  expect((await reports(remote.id, { epoch: 1, reports: [report] })).results[0]).toMatchObject({
    applied: true,
    state: 'held',
  });
  expect(
    (await reports(remote.id, { epoch: 1, reports: [{ ...report, state: 'delivered' }] })).results[0].applied,
  ).toBe(true);
  expect((await reports(remote.id, { epoch: 1, reports: [{ ...report, state: 'unknown' }] })).results[0]).toMatchObject(
    { state: 'delivered', applied: false },
  );
  expect(
    (await getDb().get<{ sent_at: number }>('SELECT sent_at FROM peer_messages WHERE id=?', report.id))!.sent_at,
  ).toBe(report.at);
  await getDb().run('UPDATE peer_conversations SET hops=20');
  const stopped = { ...start, id: randomUUID(), origin: 'human' as const };
  await expect(sendRemote(remote.id, stopped)).rejects.toMatchObject({ body: { error: 'hop_limit' } });
  expect((await sendRemote(remote.id, stopped)).message.state).toBe('refused');
  expect(await getDb().get('SELECT COUNT(*) AS n FROM peer_inbound WHERE message_row IS NULL')).toEqual({ n: 1 });
  await expect(sendRemote(remote.id, { ...stopped, id: randomUUID() })).rejects.toMatchObject({
    body: { error: 'hop_limit' },
  });
  expect(await getDb().get('SELECT COUNT(*) AS n FROM peer_inbound WHERE message_row IS NULL')).toEqual({ n: 1 });
  expect(await resetHops(hub.id)).toBe(1);
  await getDb().run('UPDATE peer_conversations SET hops=20');
  for (const id of ['agent-stop', 'agent-stop-again'])
    expect(
      (await routeAgentPeer(hub, { id, platformId: remote.address, content: '{"text":"again"}' })).message.state,
    ).toBe('refused');
  expect(await getDb().get('SELECT COUNT(*) AS n FROM peer_inbound WHERE message_row IS NULL')).toEqual({ n: 2 });
  expect(await getDb().get("SELECT COUNT(*) AS n FROM peer_events WHERE kind='limit'")).toEqual({ n: 1 });
  expect(await resetHops(hub.id)).toBe(1);
  const next = await sendRemote(remote.id, { ...start, id: randomUUID() });
  expect(next.message.hop.count).toBe(1);
  expect(await getDb().get('SELECT chain FROM peer_conversations')).toEqual({ chain: '[]' });

  const members = await getDb().all<{ agent_group_id: string; address: string }>('SELECT * FROM mesh_members');
  await getDb().run('DELETE FROM mesh_members');
  const retried = await routeAgentPeer(hub, {
    id: 'reply',
    platformId: hub.messaging_group_id,
    content: JSON.stringify({ text: 'answer' }),
  });
  expect(retried.message.id).toBe(outbound.message.id);
  for (const m of members)
    await getDb().run('INSERT INTO mesh_members(agent_group_id,address) VALUES (?,?)', m.agent_group_id, m.address);
  expect(await heartbeat(remote.id, { epoch: 1, cursor: 0, sessions: [] })).toMatchObject({ ended: [remote.key] });
  await expect(
    routeAgentPeer(hub, { id: 'failed', platformId: remote.address, content: '{"text":"hello"}' }),
  ).rejects.toMatchObject({ body: { error: 'not_running' } });
  const unread = new Database(inboundDbPath('test-agent', hub.id), { readonly: true });
  try {
    expect(unread.prepare('SELECT content FROM messages_in WHERE id=?').get('peer-refusal-failed')).toMatchObject({
      content: JSON.stringify({
        sender: 'Peer delivery',
        failureNotice: true,
        text: 'This session is no longer running.',
      }),
    });
  } finally {
    unread.close();
  }
});

it('permanently refuses a stale address and a reply to its ended sender, telling the agent once per send', async () => {
  const remote = await registerTestMachine('ended');
  const agent = 'test-agent';
  await createAgentGroup({
    id: agent,
    name: agent,
    folder: agent,
    agent_provider: null,
    created_at: new Date().toISOString(),
  });
  await setMeshMembership(agent, true);
  const start = await sendRemote(remote.id, {
    epoch: 1,
    id: randomUUID(),
    from: { session: remote.key },
    to: { address: agent },
    text: 'question',
    hopChain: [],
    fromMode: null,
    origin: 'unknown',
    notifyWhenIdle: false,
    failureNotice: false,
  });
  await drainInbound();
  const db = getDb();
  const { getSession } = await import('../../db/sessions.js');
  const endpoint = await db.get<{ actor: string }>(
    'SELECT actor FROM peer_endpoints WHERE id=?',
    start.message.endpoint.id,
  );
  const session = (await getSession(endpoint!.actor))!;
  const inbox = new Database(inboundDbPath(agent, session.id));
  const outbox = new Database(outboundDbPath(agent, session.id));
  try {
    const inbound = inbox.prepare("SELECT id,platform_id FROM messages_in WHERE channel_type='peer'").get() as {
      id: string;
      platform_id: string;
    };
    const { endRemote } = await import('./lifecycle.js');
    await endRemote(remote.id, remote.key);
    const insert = outbox.prepare(
      "INSERT INTO messages_out(id,timestamp,kind,channel_type,platform_id,in_reply_to,content) VALUES (?,datetime('now'),'chat','peer',?,?,?)",
    );
    insert.run('stale', remote.address, null, '{"text":"hello"}');
    insert.run('reply', inbound.platform_id, inbound.id, '{"text":"answer"}');
    inbox.exec(`CREATE TRIGGER fail_receipt BEFORE INSERT ON delivered WHEN NEW.message_out_id='reply'
      BEGIN SELECT RAISE(ABORT, 'failed receipt write'); END`);
    await deliverSessionMessages(session);
    expect(inbox.prepare("SELECT id FROM messages_in WHERE json_extract(content,'$.failureNotice')=1").all()).toEqual([
      { id: 'peer-refusal-stale' },
    ]);
    inbox.exec('DROP TRIGGER fail_receipt');
    await deliverSessionMessages(session);
    expect(inbox.prepare('SELECT message_out_id,status FROM delivered ORDER BY message_out_id').all()).toEqual([
      { message_out_id: 'reply', status: 'failed' },
      { message_out_id: 'stale', status: 'failed' },
    ]);
    await deliverSessionMessages(session);
    const notices = inbox
      .prepare("SELECT id,content FROM messages_in WHERE json_extract(content,'$.failureNotice')=1 ORDER BY id")
      .all() as { id: string; content: string }[];
    expect(notices.map((n) => n.id)).toEqual(['peer-refusal-reply', 'peer-refusal-stale']);
    for (const notice of notices) expect(JSON.parse(notice.content).text).toMatch(/no longer running/);
    expect(await db.all('SELECT id FROM peer_messages')).toEqual([{ id: start.message.id }]);
    expect(await db.get("SELECT count(*) AS n FROM peer_events WHERE kind='message'")).toEqual({ n: 0 });
  } finally {
    inbox.close();
    outbox.close();
  }
});

it('resumes the ended process hub chat and endpoints while concurrent keys keep separate chats', async () => {
  const remote = await registerTestMachine('resume');
  const { endRemote } = await import('./lifecycle.js');
  await createAgentGroup({
    id: 'agent',
    name: 'Agent',
    folder: 'agent',
    agent_provider: null,
    created_at: new Date().toISOString(),
  });
  await setMeshMembership('agent', true);
  const request = {
    epoch: 1,
    name: '._-Review-_.',
    project: '._-Test-_.',
    nameSource: 'user' as const,
    startedAt: 0,
    entrypoint: 'cli',
    status: 'idle' as const,
    claudeCode: 'test',
    sessionId: 'resume',
  };
  const send = (key: string, to: { address: string } | { endpoint: string }) =>
    sendRemote(remote.id, {
      id: randomUUID(),
      epoch: 1,
      from: { session: key },
      to,
      text: 'question',
      origin: 'unknown',
      fromMode: null,
      hopChain: [],
      notifyWhenIdle: false,
      failureNotice: false,
    });
  const first = await send(remote.key, { address: 'agent' });
  const secondKey = '13-aaaaaaaa';
  const second = await registerSession(remote.id, secondKey, request);
  expect(second.address).toBe('review-2@test:resume');
  const concurrent = await send(secondKey, { address: 'agent' });
  expect(concurrent.message.endpoint.id).not.toBe(first.message.endpoint.id);
  await endRemote(remote.id, remote.key);
  const resumedKey = '14-bbbbbbbb';
  expect((await registerSession(remote.id, resumedKey, request)).address).toBe('review@test:resume');
  const same = await send(resumedKey, { address: 'agent' });
  expect(same.message.endpoint.id).toBe(first.message.endpoint.id);
  expect((await send(resumedKey, { endpoint: first.message.endpoint.id })).message.hop.count).toBe(3);
  await expect(send(secondKey, { endpoint: first.message.endpoint.id })).rejects.toMatchObject({
    body: { error: 'not_a_party' },
  });
});

it('reconciles an inbox write after a hub restart and reports definite delivery failures', async () => {
  const { initDb } = await import('../../db/connection.js');
  const manager = await import('../../session-manager.js');
  const { mkdirSync } = await import('node:fs');
  await closeDb();
  mkdirSync(DATA_DIR, { recursive: true });
  const file = join(DATA_DIR, 'hub.db');
  await runMigrations(await initDb(file));
  const remote = await registerTestMachine('restart');
  await createAgentGroup({
    id: 'agent',
    name: 'agent',
    folder: 'agent',
    created_at: new Date().toISOString(),
    agent_provider: null,
  });
  await setMeshMembership('agent', true);
  const send = () =>
    sendRemote(remote.id, {
      epoch: 1,
      id: randomUUID(),
      from: { session: remote.key },
      to: { address: 'agent' },
      text: 'question',
      origin: 'human',
      fromMode: null,
      hopChain: [],
      notifyWhenIdle: false,
      failureNotice: false,
    });
  const pending = await send();
  const job = (await getDb().get<{ id: string; content: string; hub_session: string; remote_id: string }>(
    'SELECT * FROM peer_inbound',
  ))!;
  await manager.writeSessionMessage('agent', job.hub_session, {
    id: 'peer-' + job.id,
    kind: 'chat',
    channelType: 'peer',
    platformId: job.remote_id,
    timestamp: new Date().toISOString(),
    content: job.content,
  });
  await closeDb();
  await runMigrations(await initDb(file));
  await drainInbound();
  await drainInbound();
  const inbox = new Database(inboundDbPath('agent', job.hub_session), { readonly: true });
  try {
    expect(inbox.prepare('SELECT count(*) AS n FROM messages_in').get()).toEqual({ n: 1 });
  } finally {
    inbox.close();
  }
  const db = getDb();
  const stored = () => db.get('SELECT state FROM peer_messages WHERE id=?', pending.message.id);
  expect(await stored()).toEqual({ state: 'accepted' });
  await db.run("UPDATE peer_messages SET state='delivered' WHERE id=?", pending.message.id);
  await db.run(
    "UPDATE peer_events SET payload=json_set(payload,'$.state','delivered','$.message','agent delivery: delivered.') WHERE kind='delivery'",
  );
  await db.run("DELETE FROM schema_version WHERE name='module:peer:agent-inbox-accepted'");
  await runMigrations(db);
  expect(await stored()).toEqual({ state: 'accepted' });
  const { sqliteRaw } = await import('../../db/drivers/sqlite.js');
  const originalWrite = manager.writeSessionMessage;
  const transactions: boolean[] = [];
  let removing: Promise<void> | undefined;
  const deliver = vi.spyOn(manager, 'writeSessionMessage').mockImplementation(async (...args) => {
    transactions.push(sqliteRaw(getDb()).inTransaction);
    removing = setMeshMembership('agent', false);
    return originalWrite(...args);
  });
  const committed = await send();
  try {
    await drainInbound();
  } finally {
    deliver.mockRestore();
  }
  await removing;
  expect(transactions).toEqual([false]);
  expect(await db.get('SELECT state FROM peer_messages WHERE id=?', committed.message.id)).toEqual({
    state: 'accepted',
  });
  await setMeshMembership('agent', true);
  const failed = await send();
  const write = vi.spyOn(manager, 'writeSessionMessage').mockRejectedValueOnce(new Error('mailbox write failed'));
  try {
    await drainInbound();
  } finally {
    write.mockRestore();
  }
  const revoked = await send();
  await setMeshMembership('agent', false);
  await setMeshMembership('agent', true);
  await drainInbound();
  const events = await getDb().all<{ payload: string }>(
    "SELECT payload FROM peer_events WHERE kind='delivery' ORDER BY seq",
  );
  expect(events.map((e) => JSON.parse(e.payload))).toMatchObject([
    { id: pending.message.id, state: 'accepted', reason: null },
    { id: committed.message.id, state: 'accepted', reason: null },
    { id: failed.message.id, state: 'dropped', reason: 'route_failed' },
    { id: revoked.message.id, state: 'dropped', reason: 'not_member' },
  ]);
});

it('counts both mesh agents through normal delivery, tells each side once, and resets on owner input to either group', async () => {
  const { routeAgentMessage } = await import('../../modules/agent-to-agent/agent-route.js');
  const { resetHops } = await import('./lifecycle.js');
  const now = new Date().toISOString();
  async function group(id: string) {
    await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: now });
    await setMeshMembership(id, true);
    const session: Session = {
      id: 'sess-' + id,
      agent_group_id: id,
      messaging_group_id: null,
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: now,
      created_at: now,
    };
    await createSession(session);
    return session;
  }
  const a = await group('sender'),
    b = await group('receiver');
  const send = (i: number) =>
    routeAgentMessage({ id: 'm' + i, in_reply_to: null, platform_id: b.agent_group_id, content: '{"text":"test"}' }, a);
  for (let i = 0; i < 22; i++) await send(i);
  await send(21);
  expect(await getDb().get('SELECT count(*) AS n FROM peer_agent_sends WHERE refused=1')).toEqual({ n: 2 });
  expect(await getDb().get('SELECT count(*) AS n FROM peer_inbound WHERE hub_session=?', a.id)).toEqual({ n: 1 });
  expect(await getDb().get('SELECT count(*) AS n FROM peer_inbound WHERE hub_session=?', b.id)).toEqual({ n: 1 });
  expect(await getDb().get("SELECT json_extract(content,'$.text') AS text FROM peer_inbound LIMIT 1")).toEqual({
    text: 'Conversation paused after 20 messages. A human turn resets the limit.',
  });
  await createSession({ ...b, id: 'sess-owner-separate' });
  expect(await resetHops('sess-owner-separate')).toBe(1);
  await send(22);
  expect(await getDb().get('SELECT hops,limited FROM peer_conversations')).toEqual({ hops: 1, limited: 0 });
});

it('launches from the requesting Telegram chat, handles retries, returns answers there and wakes only for late outcomes', async () => {
  await import('./index.js');
  const { requestWake } = await import('../../request-wake.js');
  const { createMessagingGroup } = await import('../../db/messaging-groups.js');
  const { reports } = await import('./lifecycle.js');
  const { getDeliveryAction } = await import('../../delivery.js');
  const remote = await registerTestMachine('worker');
  const db = getDb();
  await db.run("UPDATE peer_machines SET spawn_projects='[]' WHERE id=?", remote.id);
  const created_at = new Date().toISOString();
  await createAgentGroup({ id: 'lead', name: 'Lead', folder: 'lead', agent_provider: null, created_at });
  await createMessagingGroup({
    id: 'chat',
    platform_id: 'room',
    channel_type: 'telegram',
    name: 'Chat',
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at,
  });
  const session: Session = {
    id: 'sess-chat',
    agent_group_id: 'lead',
    messaging_group_id: 'chat',
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at,
  };
  await createSession(session);
  initSessionFolder('lead', session.id);
  const out = new Database(outboundDbPath('lead', session.id));
  const inbox = new Database(inboundDbPath('lead', session.id));
  const launch = { action: 'spawn_agent', machine: 'worker', name: 'test', project: 'sample', brief: 'Check tests' };
  const submit = async (content: object, age = 0) => {
    const id = randomUUID();
    out
      .prepare("INSERT INTO messages_out(id,timestamp,kind,content) VALUES (?,?,'system',?)")
      .run(id, new Date(Date.now() - age).toISOString(), JSON.stringify(content));
    await deliverSessionMessages(session);
    return id;
  };
  const result = (id: string) =>
    inbox.prepare('SELECT kind,trigger,content FROM messages_in WHERE id=?').get('peer-agent-' + id) as {
      kind: string;
      trigger: number;
      content: string;
    };
  const report = async (id: string, state: 'starting' | 'stopped', kept: string | null = null) => {
    const response = await reports(remote.id, {
      epoch: 1,
      reports: [{ kind: 'agent', id, state, at: 1, reason: null, message: null, known: [], kept }],
    });
    expect(response.results[0].applied).toBe(true);
  };
  try {
    vi.mocked(requestWake).mockClear();
    const refused = await submit(launch);
    await drainInbound();
    const denied = result(refused);
    expect(denied).toMatchObject({ kind: 'system', trigger: 0 });
    expect(JSON.parse(denied.content)).toMatchObject({
      started: false,
      reason: expect.stringContaining('not a mesh member'),
    });
    await setMeshMembership('lead', true);
    await db.run('UPDATE peer_machines SET last_seen_at=0 WHERE id=?', remote.id);
    const offline = await submit(launch);
    await db.run('UPDATE peer_machines SET last_seen_at=? WHERE id=?', Date.now(), remote.id);
    await getDeliveryAction('spawn_agent')!(launch, session, { id: offline });
    const stale = await submit(launch, 41000);
    await drainInbound();
    expect(JSON.parse(result(offline).content)).toEqual({ started: false, reason: 'worker is offline.', known: [] });
    expect(result(stale)).toMatchObject({ kind: 'chat', trigger: 1 });
    expect(JSON.parse(result(stale).content).text).toContain('nothing was started');
    expect(await db.get("SELECT 1 FROM peer_events WHERE kind='spawn'")).toBeUndefined();
    vi.mocked(requestWake).mockClear();
    const codex = { ...launch, action: 'spawn_agent_with_client', client: 'codex' };
    const unsupported = await submit(codex);
    // The runner never writes this row. Without the client it must not become a Claude launch.
    const clientless = await submit({ ...launch, action: 'spawn_agent_with_client' });
    await drainInbound();
    expect(JSON.parse(result(unsupported).content)).toEqual({
      started: false,
      reason: 'worker does not launch Codex agents.',
      known: [],
    });
    expect(await db.get('SELECT 1 FROM peer_operations WHERE id=?', clientless)).toBeUndefined();
    await db.run('UPDATE peer_machines SET spawn_clients=? WHERE id=?', JSON.stringify(['claude', 'codex']), remote.id);
    const id = await submit(codex);
    await getDeliveryAction(codex.action)!(codex, session, { id });
    const events = async (kind: string) =>
      (await db.all<{ payload: string }>('SELECT payload FROM peer_events WHERE kind=?', kind)).map((row) =>
        JSON.parse(row.payload),
      );
    const launches = await events('spawn');
    expect(launches).toMatchObject([{ id, client: 'codex', launcher: { name: 'lead-telegram', peer: 'lead' } }]);
    const launcher = launches[0].launcher;
    expect(await events('endpoint')).toEqual([]);
    await report(id, 'starting');
    const key = '312-12345678';
    const agent = await registerSession(remote.id, key, {
      epoch: 1,
      sessionId: 'task',
      name: 'test',
      project: 'sample',
      nameSource: 'user',
      status: 'idle',
      entrypoint: 'cli',
      claudeCode: 'test',
      startedAt: 0,
      spawn: { id, by: 'ignored' },
    });
    expect(await events('message')).toMatchObject([
      { session: key, endpoint: launcher, text: launch.brief, fromMode: 'bypass' },
    ]);
    await drainInbound();
    expect(result(id)).toMatchObject({ trigger: 0, kind: 'system' });
    expect(JSON.parse(result(id).content)).toMatchObject({ started: true, address: agent.address });
    expect(requestWake).not.toHaveBeenCalled();
    await sendRemote(remote.id, {
      epoch: 1,
      id: randomUUID(),
      from: { session: key },
      to: { endpoint: launcher.id },
      text: 'Finished',
      origin: 'unknown',
      fromMode: 'prompting',
      hopChain: [],
      notifyWhenIdle: false,
      failureNotice: false,
    });
    await drainInbound();
    expect(
      inbox.prepare("SELECT json_extract(content,'$.text') AS text FROM messages_in WHERE channel_type='peer'").get(),
    ).toEqual({ text: 'Finished' });
    vi.mocked(requestWake).mockClear();
    const close = await submit({ action: 'stop_agent', address: agent.address }, 41000);
    await report(close, 'starting');
    await report(close, 'stopped', '/work/sample');
    await drainInbound();
    expect(result(close)).toMatchObject({ trigger: 1, kind: 'chat' });
    expect(JSON.parse(result(close).content)).toEqual({
      sender: 'system',
      senderId: 'system',
      text: agent.address + ' is closed. Its worktree was kept at /work/sample.',
    });
    expect(requestWake).toHaveBeenCalledTimes(1);
    const abandoned = await submit(launch);
    await report(abandoned, 'starting');
    await setMeshMembership('lead', false);
    await registerSession(remote.id, '330-12345678', {
      epoch: 1,
      sessionId: 'cleanup',
      name: 'cleanup',
      project: 'sample',
      nameSource: 'user',
      status: 'idle',
      entrypoint: 'cli',
      claudeCode: 'test',
      startedAt: 0,
      spawn: { id: abandoned, by: 'ignored' },
    });
    expect(await events('message')).toHaveLength(1);
    expect((await events('stop')).at(-1)).toMatchObject({ session: '330-12345678' });
    expect(
      await db.get("SELECT json_extract(result,'$.reason') AS reason FROM peer_operations WHERE id=?", abandoned),
    ).toEqual({ reason: 'launcher_gone' });
  } finally {
    out.close();
    inbox.close();
  }
});
