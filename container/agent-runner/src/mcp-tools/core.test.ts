/**
 * Tests for the core MCP tools' routing context: the a2a reply stamp and the
 * thread an outbound row is addressed to.
 *
 * The in_reply_to stamp is published through session_state in outbound.db, not
 * module state — the MCP server runs as a separate stdio subprocess from the
 * poll loop, so it can only see the stamp through the shared DB. These tests
 * seed it the same way the poll-loop process does (a direct DB write) rather
 * than via any in-memory helper, so they exercise the real process boundary.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { sendMediaGroup } from './media-group.js';

import { initTestSessionDb, closeSessionDb, getInboundDb, getOutboundDb } from '../mailbox/sqlite/connection.js';
import { getUndeliveredMessages } from '../db/messages-out.js';
import { addReaction, sendFile, sendMessage } from './core.js';

/**
 * Publish the reply stamp the way the poll loop does: a direct write to
 * session_state in outbound.db.
 */
function publishReplyRoute(
  route: { inReplyTo: string; channelType?: string | null; platformId?: string | null; threadId?: string | null },
  ageMs = 0,
): void {
  const updatedAt = new Date(Date.now() - ageMs).toISOString();
  getOutboundDb()
    .prepare('INSERT OR REPLACE INTO session_state (key, value, updated_at) VALUES (?, ?, ?)')
    .run(
      'current_reply_route',
      JSON.stringify({
        inReplyTo: route.inReplyTo,
        channelType: route.channelType ?? null,
        platformId: route.platformId ?? null,
        threadId: route.threadId ?? null,
      }),
      updatedAt,
    );
}

function publishInReplyTo(id: string, ageMs = 0): void {
  publishReplyRoute({ inReplyTo: id }, ageMs);
}

/** The session's bound chat/thread, as the host writes it on every wake. */
function seedBoundThread(channelType: string, platformId: string, threadId: string | null): void {
  const db = getInboundDb();
  db.exec(`CREATE TABLE IF NOT EXISTS session_routing (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    channel_type TEXT, platform_id TEXT, thread_id TEXT
  )`);
  db.prepare('INSERT INTO session_routing (id, channel_type, platform_id, thread_id) VALUES (1, ?, ?, ?)').run(
    channelType,
    platformId,
    threadId,
  );
}

function seedChannelDestination(name: string, channelType: string, platformId: string): void {
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES (?, ?, 'channel', ?, ?, NULL)`,
    )
    .run(name, name, channelType, platformId);
}

let hostSeq = 0;

/**
 * An inbound row as the host routes it. `seq` steps by two because the host
 * owns even sequence numbers and the container odd ones — that parity is what
 * `getMessageIdBySeq` routes on, so an odd inbound row could never exist.
 */
function seedInbound(id: string, channelType: string, platformId: string, threadId: string | null): void {
  hostSeq += 2;
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, platform_id, channel_type, thread_id, content)
       VALUES (?, ?, 'chat', ?, 'completed', ?, ?, ?, ?)`,
    )
    .run(
      id,
      hostSeq,
      new Date().toISOString(),
      platformId,
      channelType,
      threadId,
      JSON.stringify({ sender: 'Alice', text: 'hi' }),
    );
}

beforeEach(() => {
  initTestSessionDb();
  testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-core-tools-'));
  agentDir = path.join(testRoot, 'agent');
  outboxDir = path.join(testRoot, 'outbox');
  fs.mkdirSync(agentDir, { recursive: true });
  process.env.NANOCLAW_OUTBOX_DIR = outboxDir;
  hostSeq = 0;
  // Seed a peer agent destination
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('peer', 'Peer', 'agent', NULL, NULL, 'ag-peer')`,
    )
    .run();
});

afterEach(() => {
  closeSessionDb();
  delete process.env.NANOCLAW_OUTBOX_DIR;
  fs.rmSync(testRoot, { recursive: true, force: true });
});

describe('send_message MCP tool — in_reply_to plumbing', () => {
  it('stamps the batch in_reply_to (published via the DB) on outbound rows', async () => {
    publishInReplyTo('inbound-msg-1');

    await sendMessage.handler({ to: 'peer', text: 'hello' });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBe('inbound-msg-1');
  });

  it('writes null when no batch is active', async () => {
    // Nothing published to session_state — simulates ad-hoc / out-of-batch invocation.
    await sendMessage.handler({ to: 'peer', text: 'hello' });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBeNull();
  });

  it('honors a stamp of any age — a turn may run longer than any fixed limit (dead stamps are cleared at startup, see turn-routing.test.ts)', async () => {
    publishInReplyTo('inbound-msg-1', 3 * 60 * 60 * 1000); // three hours into the turn

    await sendMessage.handler({ to: 'peer', text: 'hello' });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBe('inbound-msg-1');
  });
});

describe('send_message / send_file — thread for a channel destination', () => {
  // send_file stages the file under /workspace/outbox, which only exists in a
  // container. Routing is what's under test, so stub the copy.
  let fsSpies: Array<{ mockRestore(): void }> = [];

  beforeEach(() => {
    seedChannelDestination('current-chat', 'slack', 'C123');
    fsSpies = [
      spyOn(fs, 'existsSync').mockReturnValue(true),
      spyOn(fs, 'mkdirSync').mockReturnValue(undefined),
      spyOn(fs, 'copyFileSync').mockReturnValue(undefined),
    ];
  });

  afterEach(() => {
    for (const spy of fsSpies) spy.mockRestore();
  });

  async function sendBoth(): Promise<Array<string | null>> {
    await sendMessage.handler({ to: 'current-chat', text: 'hello' });
    const file = (await sendFile.handler({ to: 'current-chat', path: '/tmp/report.txt' })) as { isError?: boolean };
    expect(file.isError).toBeUndefined();
    return getUndeliveredMessages().map((m) => m.thread_id);
  }

  it('replies in the thread of the message being answered, even when the session has no bound thread', async () => {
    // A shared / agent-shared session (or a DM sub-thread) is bound to the
    // channel with no thread of its own, but the request came in a thread.
    // The old code read the bound thread and sent the file to the top level.
    seedBoundThread('slack', 'C123', null);
    seedInbound('in-1', 'slack', 'C123', 'T-42');
    publishReplyRoute({ inReplyTo: 'in-1', channelType: 'slack', platformId: 'C123', threadId: 'T-42' });

    expect(await sendBoth()).toEqual(['T-42', 'T-42']);
  });

  it('keeps replying to the answered message when a newer message from another thread arrived mid-turn', async () => {
    seedInbound('in-1', 'slack', 'C123', 'T-1');
    seedInbound('in-2', 'slack', 'C123', 'T-42');
    publishReplyRoute({ inReplyTo: 'in-1', channelType: 'slack', platformId: 'C123', threadId: 'T-1' });

    expect(await sendBoth()).toEqual(['T-1', 'T-1']);
  });

  it("ignores the session's bound thread and falls back to the latest inbound thread out of a batch", async () => {
    seedBoundThread('slack', 'C123', 'T-bound');
    seedInbound('in-1', 'slack', 'C123', 'T-1');
    seedInbound('in-2', 'slack', 'C123', 'T-42');

    expect(await sendBoth()).toEqual(['T-42', 'T-42']);
  });

  it("uses the destination channel's own latest thread when answering a message from another channel", async () => {
    // agent-shared session: answering discord, sending to slack.
    seedInbound('in-0', 'slack', 'C123', 'T-9');
    seedInbound('in-1', 'discord', 'chan-9', 'discord-thread');
    publishReplyRoute({ inReplyTo: 'in-1', channelType: 'discord', platformId: 'chan-9', threadId: 'discord-thread' });

    expect(await sendBoth()).toEqual(['T-9', 'T-9']);
  });

  it('sends unthreaded to a channel nothing has arrived from', async () => {
    seedInbound('in-1', 'discord', 'chan-9', 'discord-thread');
    publishReplyRoute({ inReplyTo: 'in-1', channelType: 'discord', platformId: 'chan-9', threadId: 'discord-thread' });

    expect(await sendBoth()).toEqual([null, null]);
  });
});

describe('send_message — reply_to and quote', () => {
  beforeEach(() => {
    seedChannelDestination('dm', 'telegram', 'telegram:42');
    seedChannelDestination('other', 'telegram', 'telegram:99');
    seedInbound('42:7:ag-1', 'telegram', 'telegram:42', null);
    seedInbound('42:8:ag-1', 'telegram', 'telegram:42', null);
    publishReplyRoute({ inReplyTo: '42:8:ag-1', channelType: 'telegram', platformId: 'telegram:42' });
  });

  function lastOut() {
    const out = getUndeliveredMessages();
    const row = out[out.length - 1];
    return { inReplyTo: row.in_reply_to, content: JSON.parse(row.content) };
  }

  it('keeps the default reply target and leaves threading to the adapter', async () => {
    await sendMessage.handler({ to: 'dm', text: 'hi' });
    expect(lastOut()).toEqual({ inReplyTo: '42:8:ag-1', content: { text: 'hi' } });
  });

  it('resolves reply_to by the seq shown in the envelope and marks it explicit', async () => {
    await sendMessage.handler({ to: 'dm', text: 'that one', reply_to: 2, quote: 'hi' });
    expect(lastOut()).toEqual({ inReplyTo: '42:7:ag-1', content: { text: 'that one', replyIntent: { quote: 'hi' } } });
  });

  it('marks a quote without reply_to explicit on the default target', async () => {
    await sendMessage.handler({ to: 'dm', text: 'x', quote: 'hi' });
    expect(lastOut()).toEqual({ inReplyTo: '42:8:ag-1', content: { text: 'x', replyIntent: { quote: 'hi' } } });
  });

  it('rejects an unknown id, a message from another chat and an oversized quote', async () => {
    expect(((await sendMessage.handler({ to: 'dm', text: 'x', reply_to: 999 })) as { isError?: boolean }).isError).toBe(
      true,
    );
    expect(
      ((await sendMessage.handler({ to: 'other', text: 'x', reply_to: 2 })) as { isError?: boolean }).isError,
    ).toBe(true);
    const long = 'a'.repeat(1025);
    expect(((await sendMessage.handler({ to: 'dm', text: 'x', quote: long })) as { isError?: boolean }).isError).toBe(
      true,
    );
    expect(getUndeliveredMessages()).toHaveLength(0);
  });
});

let testRoot: string;
let agentDir: string;
let outboxDir: string;
describe('send_media_group MCP tool', () => {
  it('rejects item counts outside 2-10 without creating an outbox directory', async () => {
    const tooFew = await sendMediaGroup.handler({ to: 'peer', items: [{ path: 'one.jpg' }] });
    const tooMany = await sendMediaGroup.handler({
      to: 'peer',
      items: Array.from({ length: 11 }, (_, index) => ({ path: `${index}.jpg` })),
    });

    expect(tooFew.isError).toBe(true);
    expect(tooMany.isError).toBe(true);
    expect(fs.existsSync(outboxDir)).toBe(false);
  });

  it('rejects a missing file without creating an outbox directory', async () => {
    const existing = path.join(agentDir, 'existing.jpg');
    fs.writeFileSync(existing, 'existing');

    const result = await sendMediaGroup.handler({
      to: 'peer',
      items: [{ path: existing }, { path: path.join(agentDir, 'missing.jpg') }],
    });

    expect(result.isError).toBe(true);
    expect(fs.existsSync(outboxDir)).toBe(false);
  });

  it('keeps colliding basenames as distinct files and paths', async () => {
    const firstDir = path.join(agentDir, 'first');
    const secondDir = path.join(agentDir, 'second');
    fs.mkdirSync(firstDir, { recursive: true });
    fs.mkdirSync(secondDir, { recursive: true });
    const first = path.join(firstDir, 'shared.jpg');
    const second = path.join(secondDir, 'shared.jpg');
    fs.writeFileSync(first, 'first');
    fs.writeFileSync(second, 'second');

    await sendMediaGroup.handler({ to: 'peer', items: [{ path: first }, { path: second }] });

    const row = getUndeliveredMessages()[0];
    const content = JSON.parse(row.content) as { items: Array<{ path: string }>; files: string[] };
    expect(content.files).toEqual(['0-shared.jpg', '1-shared.jpg']);
    expect(content.items.map((item) => item.path)).toEqual(content.files);
    expect(fs.readFileSync(path.join(outboxDir, row.id, content.files[0]), 'utf8')).toBe('first');
    expect(fs.readFileSync(path.join(outboxDir, row.id, content.files[1]), 'utf8')).toBe('second');
  });

  it('writes the operation, items, and files payload consumed by the host', async () => {
    const first = path.join(agentDir, 'first.jpg');
    const second = path.join(agentDir, 'second.jpg');
    fs.writeFileSync(first, 'first');
    fs.writeFileSync(second, 'second');

    await sendMediaGroup.handler({
      to: 'peer',
      items: [{ path: first, caption: 'First' }, { path: second }],
    });

    const content = JSON.parse(getUndeliveredMessages()[0].content);
    expect(content).toEqual({
      operation: 'send_media_group',
      items: [{ path: 'first.jpg', caption: 'First' }, { path: 'second.jpg' }],
      files: ['first.jpg', 'second.jpg'],
    });
  });
});

describe('send_message - rich', () => {
  const lastContent = () => JSON.parse(getUndeliveredMessages().at(-1)!.content) as Record<string, unknown>;
  const send = (text: string, to = 'tg') =>
    sendMessage.handler({ to, text, rich: true }) as Promise<{ isError?: boolean; content: Array<{ text: string }> }>;

  beforeEach(() => seedChannelDestination('tg', 'telegram', 'telegram:42'));

  it('always offers rich and stores it only for a Telegram destination', async () => {
    expect((sendMessage.tool.inputSchema.properties as Record<string, unknown>).rich).toMatchObject({ type: 'boolean' });
    await send('| a |');
    expect(lastContent()).toEqual({ text: '| a |', rich: true });
    await send('| a |', 'peer');
    expect(lastContent()).toEqual({ text: '| a |' });
    await sendMessage.handler({ to: 'tg', text: 'plain' });
    expect(lastContent()).toEqual({ text: 'plain' });
  });

  it('refuses text over 32768 code points and names the measured length', async () => {
    const result = await send('😀'.repeat(32769));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('32769 characters; the limit is 32768');
    expect(getUndeliveredMessages()).toHaveLength(0);
    expect((await send('😀'.repeat(32768))).isError).toBeUndefined();
  });

  it('refuses a table whose header row has more than 20 cells', async () => {
    const table = (n: number) =>
      `intro\n\n| ${Array.from({ length: n }, (_, i) => `c${i}`).join(' | ')} |\n|${'---|'.repeat(n)}\n| x |`;
    const result = await send(table(21));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('21 columns; the limit is 20');
    expect((await send(table(20))).isError).toBeUndefined();
    // Pipes outside a table are not counted.
    expect((await send(`${'a | '.repeat(30)}\n\nno delimiter`)).isError).toBeUndefined();
  });

  it('refuses more than 500 non-empty lines, not counting blank ones', async () => {
    const result = await send(Array.from({ length: 501 }, (_, i) => `line ${i}`).join('\n'));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('501 non-empty lines; the limit is 500');
    expect((await send(Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n\n'))).isError).toBeUndefined();
  });

  it('does not check limits for a destination that ignores rich', async () => {
    expect((await send('a'.repeat(40000), 'peer')).isError).toBeUndefined();
  });
});

describe('add_reaction - Telegram glyphs', () => {
  const react = (emoji: string, messageId = 2) =>
    addReaction.handler({ messageId, emoji }) as Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
  const lastContent = () => JSON.parse(getUndeliveredMessages().at(-1)!.content) as Record<string, unknown>;

  beforeEach(() => {
    seedInbound('42:7:ag-1', 'telegram', 'telegram:42', null);
    seedInbound('s:1:ag-1', 'slack', 'slack:C1', null);
  });

  it('accepts an allowed glyph, with or without a variation selector', async () => {
    expect((await react('👍')).isError).toBeUndefined();
    expect((await react('❤️')).isError).toBeUndefined();
    expect((await react('❤️‍🔥')).isError).toBeUndefined();
    expect(lastContent()).toEqual({ operation: 'reaction', messageId: '42:7:ag-1', emoji: '❤️‍🔥' });
  });

  it('refuses a glyph outside the set and lists the allowed ones', async () => {
    const result = await react('🚀');
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('"🚀" is not an allowed Telegram reaction');
    expect(result.content[0].text).toContain('👍 👎 ❤');
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('passes slug names through and leaves other channels alone', async () => {
    expect((await react('thumbs_up')).isError).toBeUndefined();
    expect(lastContent().emoji).toBe('thumbs_up');
    expect((await react('🚀', 4)).isError).toBeUndefined();
    expect(lastContent().emoji).toBe('🚀');
  });
});

describe('mesh addresses', () => {
  it('refuses missing mesh addresses locally and lists the current peers', async () => {
    const peers = getInboundDb().prepare('INSERT INTO mesh_peers VALUES (?, ?, ?, ?, ?, ?)');
    peers.run('tester', 'agent', null, null, 'idle', 'ag-test');
    peers.run('review@repo:mac', 'session', 'mac', 'repo', 'offline', null);
    seedChannelDestination('gone@repo:mac', 'cli', 'alias');
    for (const to of ['gone@repo:mac', 'gone@repo', 'gone']) {
      const result = await sendMessage.handler({ to, text: 'test' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(`Error: No mesh peer "${to}" is running. Peers: review@repo:mac, tester`);
    }
    const missing = await sendMessage.handler({ to: '@repo', text: 'test' });
    expect(missing.content[0].text).toBe('Error: Unknown destination "@repo". Known: gone@repo:mac, peer, review@repo:mac, tester');
    expect(getUndeliveredMessages()).toHaveLength(0);
    expect((await sendMessage.handler({ to: 'peer', text: 'test' })).isError).toBeFalsy();
  });

  it('recognizes session addresses even with an empty mesh directory', async () => {
    for (const to of ['gone@repo', 'gone@repo:mac']) {
      const result = await sendMessage.handler({ to, text: 'test' });
      expect(result.content[0].text).toBe(`Error: No mesh peer "${to}" is running. Peers: (none)`);
    }
    const missing = await sendMessage.handler({ to: 'gone', text: 'test' });
    expect(missing.content[0].text).toBe('Error: Unknown destination "gone". Known: peer');
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('lists public directory fields and routes agent, short and qualified addresses', async () => {
    const { listPeers } = await import('./core.js');
    const insert = getInboundDb().prepare('INSERT INTO mesh_peers VALUES (?, ?, ?, ?, ?, ?)');
    insert.run('tester', 'agent', null, null, 'idle', 'ag-test');
    insert.run('review@repo:mac', 'session', 'mac', 'repo', 'offline', null);
    const list = await listPeers.handler({});
    expect(JSON.parse(String(list.content[0].text)).peers).toEqual([
      { address: 'review@repo:mac', kind: 'session', machine: 'mac', project: 'repo', status: 'offline' },
      { address: 'tester', kind: 'agent', machine: null, project: null, status: 'idle' },
    ]);
    for (const to of ['tester', 'review@repo'])
      expect((await sendMessage.handler({ to, text: 'test' })).isError).toBeFalsy();
    insert.run('review@repo:server', 'session', 'server', 'repo', 'busy', null);
    const ambiguous = await sendMessage.handler({ to: 'review@repo', text: 'test' });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.content[0].text).toContain('review@repo:mac');
    expect(ambiguous.content[0].text).toContain('review@repo:server');
    await sendMessage.handler({ to: 'review@repo:server', text: 'test' });
    expect(getUndeliveredMessages().map((m) => [m.channel_type, m.platform_id])).toEqual([
      ['agent', 'ag-test'],
      ['peer', 'review@repo:mac'],
      ['peer', 'review@repo:server'],
    ]);
  });
});

it('sends a file description to a remote session without staging the attachment', async () => {
  getInboundDb()
    .prepare('INSERT INTO mesh_peers VALUES (?, ?, ?, ?, ?, ?)')
    .run('review@repo:mac', 'session', 'mac', 'repo', 'idle', null);
  const file = path.join(agentDir, 'diagram.png');
  const missing = await sendFile.handler({ to: 'review@repo', path: file });
  expect(missing.isError).toBe(true);
  expect(getUndeliveredMessages()).toHaveLength(0);
  fs.writeFileSync(file, 'test');
  const result = await sendFile.handler({ to: 'review@repo', path: file, text: 'Diagram' });
  expect(result.isError).toBeFalsy();
  expect(JSON.parse(getUndeliveredMessages()[0].content)).toEqual({
    text: 'Diagram\nFile: diagram.png (peer messages are text only)',
  });
});

it('asks a peer by text without waiting or posting in the bound human chat', async () => {
  const { askUserQuestion } = await import('./interactive.js');
  seedBoundThread('telegram', 'room', null);
  publishReplyRoute({ inReplyTo: 'test-in', channelType: 'peer', platformId: 'ps_test' });
  const result = await askUserQuestion.handler({ title: 'Review', question: 'Ready?', options: ['Yes', 'No'] });
  expect(result.isError).toBeFalsy();
  expect(getUndeliveredMessages()).toMatchObject([
    {
      kind: 'chat',
      channel_type: 'peer',
      platform_id: 'ps_test',
      content: JSON.stringify({ text: 'Review\nReady?\nYes\nNo' }),
    },
  ]);
});

it('includes launchers and clients and only lists projects on request', async () => {
  const { listPeers } = await import('./core.js');
  const db = getInboundDb();
  db.prepare("INSERT INTO mesh_peers VALUES ('review@repo:node','session','node','repo','idle',NULL)").run();
  db.prepare("INSERT INTO mesh_launchers VALUES ('review@repo:node','lead')").run();
  db.prepare("INSERT INTO mesh_machines VALUES ('node','online',?)").run(JSON.stringify(['repo']));
  const list = async (args: Record<string, unknown>) => JSON.parse(String((await listPeers.handler(args)).content[0].text));
  const clients = ['claude', 'codex'];
  db.prepare("INSERT INTO mesh_machine_clients VALUES ('node',?)").run(JSON.stringify(clients));
  expect((await list({})).machines).toEqual([{ name: 'node', status: 'online', clients }]);
  expect(await list({ projects: true })).toMatchObject({
    peers: [{ spawned_by: 'lead' }], machines: [{ projects: ['repo'], clients }],
  });
  db.exec('DROP TABLE mesh_machine_clients');
  expect((await list({})).machines).toEqual([{ name: 'node', status: 'online', clients: ['claude'] }]);
});
