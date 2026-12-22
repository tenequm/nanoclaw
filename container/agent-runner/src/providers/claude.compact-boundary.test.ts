import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

// A compact_boundary SDK event must never surface as a `result` provider
// event. The poll loop treats result text as the agent's turn output: a
// synthetic "Context compacted." result has no <message> block, so it fires
// the "response was not delivered — please re-send" nudge and the agent
// duplicates its previous message (observed live: compaction completing at
// turn end produced a doubled reply).

const sdkMessages: unknown[] = [];

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: () =>
    (async function* () {
      for (const m of sdkMessages) {
        if (m instanceof Error) throw m;
        yield m;
      }
    })(),
}));

await import('./index.js');
await import('../provider-contracts/index.js');
const { initTestSessionDb, closeSessionDb } = await import('../mailbox/sqlite/connection.js');
const { getUndeliveredMessages } = await import('../db/messages-out.js');
const { processQuery } = await import('../poll-loop.js');
const { extractRouting, GENERIC_FAILURE_NOTICE } = await import('../formatter.js');
const { createProvider } = await import('./factory.js');
const { MEMORY_SESSION_HOOK } = await import('../memory/session-hook.js');

let tmp: string;
let prevHome: string | undefined;

beforeEach(() => {
  initTestSessionDb();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-compact-'));
  prevHome = process.env.HOME;
  process.env.HOME = tmp;
});

afterEach(() => {
  closeSessionDb();
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('compact_boundary translation', () => {
  it('yields activity, not a result, for compaction; real results still pass through', async () => {
    sdkMessages.length = 0;
    sdkMessages.push(
      { type: 'system', subtype: 'init', session_id: 'sess-1' },
      { type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 132642 } },
      { type: 'result', subtype: 'success', result: '<message to="user">hello</message>' },
    );

    const provider = createProvider('claude');
    provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
    const q = provider.query({ prompt: 'hi', cwd: tmp });

    const events: { type: string; text?: string | null }[] = [];
    for await (const e of q.events) events.push(e as { type: string; text?: string | null });

    const results = events.filter((e) => e.type === 'result');
    expect(results).toHaveLength(1);
    expect(results[0]!.text).toBe('<message to="user">hello</message>');
    // No result event may carry the compaction notice.
    expect(results.some((e) => (e.text ?? '').includes('Context compacted'))).toBe(false);
    // One per SDK message (heartbeat), plus the one that carries the counts.
    expect(events.filter((e) => e.type === 'activity')).toHaveLength(4);
  });
});

describe('compaction replies', () => {
  const manual = (post_tokens?: number) => ({
    type: 'system',
    subtype: 'compact_boundary',
    compact_metadata: { trigger: 'manual', pre_tokens: 46000, post_tokens },
  });
  const result = (text: string) => ({ type: 'result', subtype: 'success', result: text });

  async function replies(prompt: string, ...messages: unknown[]) {
    sdkMessages.length = 0;
    sdkMessages.push(...messages);
    const provider = createProvider('claude');
    provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
    const query = provider.query({ prompt, cwd: tmp });
    const pushed: string[] = [];
    query.push = (text) => {
      pushed.push(text);
    };
    const routing = {
      ...extractRouting([]),
      platformId: 'group',
      channelType: 'telegram',
      threadId: 'topic',
      nativeCommandWake: true,
    };
    const run = processQuery(query, routing, [], 'claude', undefined, prompt, undefined, true);
    if (messages.at(-1) instanceof Error) await expect(run).rejects.toThrow('stream closed');
    else await run;
    expect(pushed).toEqual([]);
    return getUndeliveredMessages().map((row) => {
      expect(row).toMatchObject({ kind: 'chat', platform_id: 'group', channel_type: 'telegram', thread_id: 'topic' });
      return JSON.parse(row.content).text;
    });
  }

  it('sends one manual notice in the command thread even with a nonempty result', async () => {
    expect(await replies('/compact keep notes', manual(8000), result('Done'))).toEqual([
      'Compacted: 46,000 tokens before, 8,000 after.',
    ]);
  });

  it('reports the available count even when the stream closes before a result', async () => {
    expect(await replies('/compact', manual())).toEqual(['Compacted: 46,000 tokens before.']);
  });

  it('avoids a second failure notice if the stream throws after compaction', async () => {
    expect(await replies('/compact', manual(), new Error('stream closed'))).toEqual([
      'Compacted: 46,000 tokens before.',
    ]);
  });

  it('does not claim success when the query ends without output', async () => {
    expect(await replies('/compact')).toEqual(['Compaction was not confirmed.']);
  });

  it('forwards a no-op result without nudging', async () => {
    expect(await replies('/compact', result('Not enough messages to compact.'))).toEqual([
      'Not enough messages to compact.',
    ]);
  });

  it('sends one CLI error without nudging', async () => {
    const error = { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Compaction failed.'] };
    expect(await replies('/compact', error)).toEqual(['Compaction failed.']);
  });

  it('keeps the raw text of an unknown error out of the chat', async () => {
    const error = { type: 'result', subtype: 'success', is_error: true, result: 'API Error: 500 {"internal":"x"}' };
    expect(await replies('/compact', error)).toEqual([GENERIC_FAILURE_NOTICE]);
  });

  it('confirms a compaction reported without counts', async () => {
    expect(await replies('/compact', { type: 'system', subtype: 'compact_boundary' }, result(''))).toEqual([
      'Compacted.',
    ]);
  });

  it('never reports an automatic compaction, even during /compact', async () => {
    const auto = {
      type: 'system',
      subtype: 'compact_boundary',
      compact_metadata: { trigger: 'auto', pre_tokens: 46000 },
    };
    expect(await replies('/context', auto, result(''))).toEqual([]);
    expect(await replies('/compact', auto, result(''))).toEqual(['Compaction was not confirmed.']);
  });
});
