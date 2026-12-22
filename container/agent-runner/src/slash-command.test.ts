import { describe, it, expect, beforeEach, afterEach } from 'bun:test';

import { initTestSessionDb, closeSessionDb, getInboundDb } from './mailbox/sqlite/connection.js';
import { getUndeliveredMessages } from './db/messages-out.js';
import { getPendingMessages, type MessageInRow } from './db/messages-in.js';
import { categorizeMessage, isClearCommand } from './formatter.js';
import { claudeRuntimeContract } from './provider-contracts/claude.js';
import type { QueryInput } from './providers/types.js';
import { MockProvider } from './providers/mock.js';
import { runPollLoop } from './poll-loop.js';
import { isUploadTraceCommand } from './upload-trace.js';

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

const chat = (text: string) =>
  ({ kind: 'chat', channel_type: 'telegram', content: JSON.stringify({ text }) }) as MessageInRow;

// Mirror of the corpus in src/command-gate.test.ts: the host gate denies a
// non-admin exactly the rows the runner executes here.
const RUNNER_COMMAND_CORPUS: Array<[string, '/clear' | '/upload-trace' | null]> = [
  ['/clear', '/clear'],
  ['/CLEAR', '/clear'],
  ['  /clear now ', '/clear'],
  ['/clear@somebot', '/clear'],
  ['/CLEAR@Bot', '/clear'],
  ['/clear@somebot please', '/clear'],
  ['/clear\tnow', '/clear'],
  ['/clear\nnow', '/clear'],
  ['/clearx', null],
  ['/clear.', null],
  ['/clear-', null],
  ['/clear_all', null],
  ['/clear@', null],
  ['/clear@bot.', null],
  ['/clear@bot/x', null],
  ['/upload-trace', '/upload-trace'],
  ['/upload-trace@somebot', '/upload-trace'],
  ['/UPLOAD-TRACE now', '/upload-trace'],
  ['/upload-tracex', null],
  ['/upload-trace.', null],
  ['/upload', null],
  ['clear', null],
  ['hello /clear', null],
];

describe('runner command names match the host gate', () => {
  it.each(RUNNER_COMMAND_CORPUS)('%j', (text, executes) => {
    expect(isClearCommand(chat(text))).toBe(executes === '/clear');
    expect(isUploadTraceCommand(chat(text))).toBe(executes === '/upload-trace');
  });

  it.each([
    ['/compact@somebot', 'admin', '/compact', '/compact'],
    ['/compact@SomeBot keep the plan', 'admin', '/compact', '/compact keep the plan'],
    ['/Reset@bot', 'admin', '/reset', '/Reset'],
    ['/myskill@bot run', 'passthrough', '/myskill', '/myskill run'],
    ['/a/b@2026/c.md explain', 'passthrough', '/a/b@2026/c.md', '/a/b@2026/c.md explain'],
  ])('categorizes %j by its canonical name and dispatches it without the suffix', (text, category, command, sent) => {
    const info = categorizeMessage(chat(text), 'claude');
    expect([info.category, info.command, info.text]).toEqual([category, command, sent]);
  });
});

it.each(['app', 'telegram'])('sends the admin compact command raw to Claude from %s', async (channel) => {
  const content = JSON.stringify({ senderId: 'telegram:operator', senderRole: 'admin', text: '/compact' });
  getInboundDb()
    .prepare(
      "INSERT INTO messages_in (id, kind, timestamp, status, channel_type, content) VALUES ('command','chat',datetime('now'),'pending',?,?)",
    )
    .run(channel, content);
  const row = { kind: 'chat', channel_type: channel, content } as MessageInRow;
  expect(categorizeMessage(row, 'claude')).toMatchObject({ category: 'admin', senderId: 'telegram:operator' });
  let prompt: string | undefined;
  const provider = new MockProvider({}, (input) => {
    prompt = input;
    return '';
  });
  const controller = new AbortController();
  const loop = runPollLoop({
    provider,
    providerName: 'claude',
    providerContract: claudeRuntimeContract,
    cwd: '/tmp',
    signal: controller.signal,
  });
  try {
    await waitFor(() => prompt !== undefined, 3000);
    expect(prompt).toBe('/compact');
  } finally {
    controller.abort();
    await loop;
  }
});

describe('no-answer nudge after a slash command', () => {
  const nudged = (prompts: string[]) => prompts.map((p) => p.includes('ended without a reply'));

  /** Prompts the provider got, every one of them answered with an empty result. */
  async function promptsFrom(
    insert: () => void,
    drive: (prompts: string[]) => Promise<void>,
    onPrompt?: (prompt: string) => void,
  ): Promise<string[]> {
    const prompts: string[] = [];
    const provider = new MockProvider({}, (input) => {
      prompts.push(input);
      onPrompt?.(input);
      return '';
    });
    insert();
    const controller = new AbortController();
    const loop = runPollLoop({
      provider,
      providerName: 'claude',
      providerContract: claudeRuntimeContract,
      cwd: '/tmp',
      signal: controller.signal,
    });
    try {
      await drive(prompts);
    } finally {
      controller.abort();
      await loop;
    }
    return prompts;
  }

  it('skips a command Claude runs itself, and still nudges the turn after it', async () => {
    const prompts = await promptsFrom(
      () => insertChat('m-compact', '/compact'),
      async (seen) => {
        await waitFor(() => seen.length === 1, 3000);
        insertChat('m-next', 'what is left?');
        await waitFor(() => seen.length === 3, 3000);
      },
    );
    expect(prompts[0]).toBe('/compact');
    expect(prompts[1]).toContain('what is left?');
    expect(nudged(prompts)).toEqual([false, false, true]);
  });

  it('still nudges a passthrough command', async () => {
    const prompts = await promptsFrom(
      () => insertChat('m-skill', '/myskill'),
      (seen) => waitFor(() => seen.length === 2, 3000),
    );
    expect(nudged(prompts)).toEqual([false, true]);
  });

  it('answers a question beside a command addressed to another bot, and does not run the command', async () => {
    const prompts = await promptsFrom(
      () => {
        insertChat('m-other', '/compact@otherbot', 0);
        insertChat('m-question', 'what is left?');
      },
      (seen) => waitFor(() => seen.length === 2, 3000),
    );
    expect(prompts[0]).toStartWith('<context');
    expect(prompts[0]).toContain('/compact@otherbot');
    expect(prompts[0]).toContain('what is left?');
  });

  it('clears before a later native command, not after it', async () => {
    const cleared: boolean[] = [];
    await promptsFrom(
      () => {
        insertChat('m-clear', '/clear');
        insertChat('m-context', '/context');
      },
      (seen) =>
        waitFor(() => {
          if (seen.length === 1) cleared.push(getUndeliveredMessages().length === 1);
          return seen.length === 1;
        }, 3000),
    );
    expect(cleared).toEqual([true]);
  });

  it('runs a group tap alone and leaves earlier context unclaimed until a wake', async () => {
    const prompts = await promptsFrom(
      () => {
        insertChat('m-context', 'old chatter', 0);
        insertChat('m-compact', '/compact@SomeBot');
      },
      async (seen) => {
        await waitFor(() => seen.length > 0, 3000);
        expect(seen).toEqual(['/compact']);
        expect(getPendingMessages().map((m) => m.id)).toEqual(['m-context']);
        insertChat('m-next', 'new question');
        await waitFor(() => seen.length === 3, 3000);
      },
    );
    expect(prompts[1]).toContain('old chatter');
    expect(prompts[1]).toContain('new question');
    expect(nudged(prompts)).toEqual([false, false, true]);
  });

  it('retains a restart wake that is only visible on the first poll', async () => {
    const prompts = await promptsFrom(
      () => {
        insertChat('restart', 'resume work');
        getInboundDb().exec("UPDATE messages_in SET on_wake = 1 WHERE id = 'restart'");
        insertChat('cancelled', 'cancelled meanwhile');
        insertChat('compact', '/compact');
      },
      (seen) => waitFor(() => seen.length === 3, 3000),
      (prompt) => {
        if (prompt === '/compact') getInboundDb().exec("DELETE FROM messages_in WHERE id = 'cancelled'");
      },
    );
    expect(prompts[0]).toBe('/compact');
    expect(prompts[1]).toContain('resume work');
    expect(prompts[1]).not.toContain('cancelled meanwhile');
    expect(nudged(prompts)).toEqual([false, false, true]);
  });

  it('runs queued commands in order before answering an earlier wake exactly once', async () => {
    insertChat('question', 'what is left?');
    insertChat('first', '/compact keep the plan');
    insertChat('second', '/cost');
    getInboundDb().exec(
      "INSERT INTO destinations (name, type, channel_type, platform_id) VALUES ('here', 'channel', 'telegram', 'chan-1')",
    );
    const queries: string[] = [];
    const pending: string[][] = [];
    let aborts = 0;
    class RecordingProvider extends MockProvider {
      query(input: QueryInput) {
        queries.push(input.prompt);
        pending.push(getPendingMessages().map((m) => m.id));
        const query = super.query(input);
        const abort = query.abort;
        query.abort = () => {
          aborts++;
          abort();
        };
        if (input.prompt.startsWith('/compact')) {
          const events = query.events;
          query.events = (async function* () {
            // Keep the command in flight across a follow-up poll.
            await Bun.sleep(650);
            yield* events;
          })();
        }
        return query;
      }
    }
    const seen: string[] = [];
    const provider = new RecordingProvider({}, (prompt) => {
      seen.push(prompt);
      if (prompt.startsWith('/compact')) return 'Not enough messages to compact.';
      return prompt.startsWith('/cost') ? '' : '<message to="here">one answer</message>';
    });
    const controller = new AbortController();
    const loop = runPollLoop({
      provider,
      providerName: 'claude',
      providerContract: claudeRuntimeContract,
      cwd: '/tmp',
      signal: controller.signal,
    });
    try {
      await waitFor(() => getUndeliveredMessages().some((m) => JSON.parse(m.content).text === 'one answer'), 3000);
      expect(aborts).toBe(0);
    } finally {
      controller.abort();
      await loop;
    }
    expect(queries).toEqual(['/compact keep the plan', '/cost', expect.stringContaining('what is left?')]);
    expect(seen).toEqual(queries);
    expect(pending).toEqual([['question', 'second'], ['question'], []]);
    expect(getUndeliveredMessages().map((m) => JSON.parse(m.content).text)).toEqual([
      'Not enough messages to compact.',
      'one answer',
    ]);
  });
});

describe('a command arriving mid-turn', () => {
  /** Prompts that got a result when `text` arrives while the first question is being answered. */
  async function answeredWith(text: string, done: (answered: string[]) => boolean): Promise<string[]> {
    insertChat('question', 'what is left?');
    const answered: string[] = [];
    class SlowProvider extends MockProvider {
      query(input: QueryInput) {
        const query = super.query(input);
        const { events, abort } = query;
        let aborted = false;
        query.abort = () => {
          aborted = true;
          abort();
        };
        query.events = (async function* () {
          if (input.prompt.includes('what is left?')) {
            insertChat('command', text);
            await Bun.sleep(700);
          }
          if (!aborted) yield* events;
        })();
        return query;
      }
    }
    const provider = new SlowProvider({}, (prompt) => {
      answered.push(prompt.startsWith('/') ? prompt : 'question');
      return '<internal>done</internal>';
    });
    const controller = new AbortController();
    const loop = runPollLoop({
      provider,
      providerName: 'claude',
      providerContract: claudeRuntimeContract,
      cwd: '/tmp',
      signal: controller.signal,
    });
    try {
      await waitFor(() => done(answered), 4000);
    } finally {
      controller.abort();
      await loop;
    }
    return answered;
  }

  it('lets the answer finish before /compact', async () => {
    const answered = await answeredWith('/compact', (seen) => seen.includes('/compact'));
    expect(answered[0]).toBe('question');
    expect(answered.at(-1)).toBe('/compact');
  });

  it('still interrupts the answer for /clear', async () => {
    const cleared = () => getUndeliveredMessages().some((m) => JSON.parse(m.content).text === 'Session cleared.');
    expect(await answeredWith('/clear', cleared)).toEqual([]);
  });
});

describe('poll loop — suffixed /clear', () => {
  it('clears on /clear@botname', async () => {
    insertChat('m-clear', '/clear@somebot');
    const provider = new MockProvider({}, () => '<message to="discord-test">should not run</message>');
    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 5000);

    await waitFor(() => getUndeliveredMessages().length > 0, 5000);
    controller.abort();

    const texts = getUndeliveredMessages().map((m) => JSON.parse(m.content).text);
    expect(texts).toEqual(['Session cleared.']);
    await loopPromise.catch(() => {});
  });

  it('does not clear on a longer name that starts with /clear', async () => {
    insertChat('m-clearx', '/clearx');
    let queried = false;
    const provider = new MockProvider({}, () => {
      queried = true;
      return '';
    });
    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 5000);

    await waitFor(() => queried, 5000);
    controller.abort();

    const texts = getUndeliveredMessages().map((m) => JSON.parse(m.content).text);
    expect(texts).not.toContain('Session cleared.');
    await loopPromise.catch(() => {});
  });
});

function insertChat(id: string, text: string, trigger = 1): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, content)
       VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 2 FROM messages_in), 'chat', datetime('now'), 'pending', ?, 'chan-1', 'telegram', ?)`,
    )
    .run(id, trigger, JSON.stringify({ text }));
}

async function runPollLoopWithTimeout(provider: MockProvider, signal: AbortSignal, timeoutMs: number): Promise<void> {
  return Promise.race([
    runPollLoop({ provider, providerName: 'mock', cwd: '/tmp', signal }),
    new Promise<void>((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    }),
    new Promise<void>((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs)),
  ]);
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
