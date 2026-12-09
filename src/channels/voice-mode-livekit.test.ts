/**
 * The LiveKit path of the voice channel at the host boundary: the real adapter
 * behind the real webhook server, hit over HTTP the way the call page and the
 * worker do. Faked: the LiveKit server API (recorded calls), the mirror's
 * chats and the clock.
 */
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { AccessToken } from 'livekit-server-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

/** The Jev key a jev call needs; a test empties it for a host without one. */
const jevKey = vi.hoisted(() => ({ value: 'jev-test-key' }));
vi.mock('../config.js', async () => {
  const actual = await vi.importActual('../config.js');
  return {
    ...actual,
    get JEV_API_KEY() {
      return jevKey.value;
    },
  };
});

import type { InboundEvent, InboundMessage, OutboundMessage } from './adapter.js';
import {
  createVoiceModeAdapter,
  pageListener,
  type VoiceModeChannelAdapter,
  type VoiceModeConfig,
} from './voice-mode.js';
import {
  liveKitChatDelivered,
  liveKitChatPresentation,
  liveKitChatTyping,
  parseLiveKitUtteranceId,
  spokenText,
  type BoundCallChat,
  turnMessageText,
  CALL_CHAT_REPLY_NOTE,
  callChatReplyNote,
  CALL_DEPTH_NOTE,
  CALL_LANGUAGE_NOTE,
  callLanguageNote,
  MAX_UTTERANCES_PER_MINUTE,
  type LiveKitServerApi,
  type LiveKitVoiceConfig,
  type MirrorApi,
} from './voice-mode-livekit.js';
import type { MessagingGroup, Session } from '../types.js';
import {
  LIVEKIT_PROTOCOL_VERSION,
  liveKitCallSecret,
  type LiveKitHostEvent,
  type LiveKitJobMetadata,
  CALL_END_REASONS,
  CALL_PENDING_ATTRIBUTE,
  CALL_REPLY_TOPIC,
  CALL_THINKING_ATTRIBUTE,
  CALL_TURN_TOPIC,
  CALL_UPDATING_ATTRIBUTE,
  MAX_JEV_EVENTS_PER_POST,
  MAX_JEV_POST_BYTES,
  wakePhrase,
} from './voice-mode-protocol.js';
import { log } from '../log.js';
import { getWebhookStatus, stopWebhookServer } from '../webhook-server.js';
import { callPageHtml } from './voice-mode-page.js';
import type { VoiceCatalog, VoiceStatus } from './voice-mode-tts-catalog.js';
import { linePlatformId } from './voice-mode-line.js';
import { MEETING_MAX_DURATION_MS, type RecallMeetBridge } from './meet-recall.js';
import type { CallCore, CallEvent, CallPolicy, Command, JevState } from '../modules/meet-jev/core/types.js';
import type { TranscriberOptions } from '../voice-mode-gemini-live.js';

/** A line /voice made: its calls need a chat to talk in. */
const LINE = linePlatformId('0123456789ab');
const MIN = 60_000;
const API_KEY = 'APIfakekey123';
const API_SECRET = 'fakesecretfakesecretfakesecretfakesecretfakesecr';

interface FakeLiveKit extends LiveKitServerApi {
  rooms: string[];
  /** Rooms that exist now: created, or opened by a dispatch or a join as an auto-create server does. */
  open: Set<string>;
  /** Every listRooms call's names, in order. */
  listed: string[][];
  /** Each created room's options, in order. */
  roomOptions: Array<Parameters<LiveKitServerApi['createRoom']>[0]>;
  deleted: string[];
  dispatches: Array<{ room: string; agentName: string; metadata: LiveKitJobMetadata }>;
  /** Room metadata writes, in order. */
  roomMetadata: Array<{ room: string; metadata: unknown }>;
  /** Every room operation in order, as `create:<room>` / `delete:<room>`. */
  ops: string[];
  failCreate: boolean;
  /** When set, createRoom waits for it, to widen the connecting window. */
  createGate: Promise<void> | null;
}

function fakeLiveKit(): FakeLiveKit {
  const fake: FakeLiveKit = {
    rooms: [],
    open: new Set(),
    listed: [],
    roomOptions: [],
    deleted: [],
    dispatches: [],
    roomMetadata: [],
    ops: [],
    failCreate: false,
    createGate: null,
    async createRoom(options) {
      await fake.createGate;
      if (fake.failCreate) throw new Error('connection refused');
      fake.rooms.push(options.name);
      fake.open.add(options.name);
      fake.roomOptions.push(options);
      fake.ops.push(`create:${options.name}`);
      return {};
    },
    async deleteRoom(room) {
      fake.open.delete(room);
      fake.deleted.push(room);
      fake.ops.push(`delete:${room}`);
    },
    async listRooms(names) {
      fake.listed.push(names);
      return names.filter((name) => fake.open.has(name));
    },
    async createDispatch(room, agentName, options) {
      fake.open.add(room);
      fake.dispatches.push({ room, agentName, metadata: JSON.parse(options.metadata) as LiveKitJobMetadata });
      return {};
    },
    async updateRoomMetadata(room, metadata) {
      fake.roomMetadata.push({ room, metadata: JSON.parse(metadata) });
      return {};
    },
  };
  return fake;
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

/** The agent's chats, the /voice binding, and what was posted into the chats. */
function fakeMirror(
  groups: Array<Partial<MessagingGroup>>,
  options: { bound?: Omit<BoundCallChat, 'group'> & { group: Partial<MessagingGroup> } } = {},
) {
  const contents: Record<string, unknown>[] = [];
  const posts: Array<{ instance: string; platformId: string; threadId?: string | null; text: string }> = [];
  const state = { bound: options.bound };
  const api: MirrorApi = {
    groupsFor: async () => groups.map((g, i) => mg({ id: `mg-${i}`, ...g })),
    adapter: (instance) => ({
      deliver: async (platformId: string, threadId: string | null, message: OutboundMessage) => {
        contents.push(message.content as Record<string, unknown>);
        const text = (message.content as { text: string }).text;
        posts.push(threadId ? { instance, platformId, threadId, text } : { instance, platformId, text });
        return 'tg-1';
      },
    }),
    boundChat: async () => (state.bound ? { ...state.bound, group: mg(state.bound.group) } : null),
  };
  return { api, posts, state, contents };
}

function mg(overrides: Partial<MessagingGroup>): MessagingGroup {
  return {
    id: 'mg',
    channel_type: 'telegram',
    platform_id: 'telegram:100',
    instance: 'telegram',
    name: null,
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at: '2026-10-02T00:00:00Z',
    ...overrides,
  };
}

interface Harness {
  adapter: VoiceModeChannelAdapter;
  /** Turns routed into a call chat. */
  events: InboundEvent[];
  /** The message of each routed turn, its content parsed. */
  inbound: InboundMessage[];
  /** Where the worker reaches the host, from its own settings. */
  hostUrl: string;
  base: string;
  clock: { now: number };
  access: { enabled: boolean };
  /** What the router does with the next turns: store them, drop them, hang until `hung` is called (storing it on `true`), or throw. */
  routing: { mode: 'store' | 'drop' | 'hang' | 'throw'; hung: Array<(store?: boolean | Error) => void> };
  /** Call starts: where the agent was looked up, and which sessions were woken. */
  prewarm: {
    lookups: Array<{ route: Omit<InboundEvent, 'message'>; agentGroupId: string }>;
    woke: string[];
  };
  lk: FakeLiveKit;
  stop(): Promise<void>;
}

/**
 * The harness on a free webhook port, once the webhook server is bound to it. Another process can take
 * the port between freePort() and the bind; a fresh port is tried then, three times in all.
 */
async function startHarness(
  overrides: Partial<VoiceModeConfig> = {},
  lkOverrides: Partial<LiveKitVoiceConfig> = {},
): Promise<Harness> {
  for (let attempt = 1; ; attempt++) {
    const port = await freePort();
    const harness = await openHarness(port, overrides, lkOverrides);
    try {
      await vi.waitFor(
        () => {
          if (getWebhookStatus()?.port !== port) throw new Error(`the webhook server is not bound to ${port}`);
        },
        { timeout: 2000, interval: 10 },
      );
      return harness;
    } catch (err) {
      await harness.stop();
      if (attempt >= 3) throw err;
    }
  }
}

async function openHarness(
  port: number,
  overrides: Partial<VoiceModeConfig>,
  lkOverrides: Partial<LiveKitVoiceConfig>,
): Promise<Harness> {
  process.env.WEBHOOK_PORT = String(port);
  const inbound: InboundMessage[] = [];
  const events: InboundEvent[] = [];
  const clock = { now: Date.UTC(2026, 9, 2, 1, 0, 0) };
  const access = { enabled: true };
  const routing: Harness['routing'] = { mode: 'store', hung: [] };
  const prewarm: Harness['prewarm'] = { lookups: [], woke: [] };
  const session = { id: 'sess-andy', agent_group_id: 'ag-andy' } as Session;
  const lk = fakeLiveKit();
  const adapter = createVoiceModeAdapter({
    publicUrl: `http://127.0.0.1:${port}`,
    lineForToken: async (token) => (token === 'tok123' ? LINE : null),
    resolveLine: async (id) =>
      access.enabled
        ? {
            caller: { id, name: 'Ethan' },
            agentGroupId: 'ag-andy',
            agent: { name: 'Andy', vocabulary: ['NanoClaw', 'Stan', 'Енді'], wakeNames: ['Енді'] },
          }
        : null,
    now: () => clock.now,
    prewarm: {
      findSession: async (route, agentGroupId) => {
        prewarm.lookups.push({ route, agentGroupId });
        return session;
      },
      wake: async (woken) => {
        prewarm.woke.push(woken.id);
        return true;
      },
    },
    livekit: {
      url: 'wss://lk.example.ts.net:47880',
      serverUrl: 'ws://127.0.0.1:7880',
      apiKey: API_KEY,
      apiSecret: API_SECRET,
      api: lk,
      // Every call talks in the agent's Telegram DM, the line's /voice chat, unless a test says otherwise.
      mirrorApi: fakeMirror([{ platform_id: 'telegram:100' }], {
        bound: { group: { id: 'mg-0', platform_id: 'telegram:100' }, threadId: null },
      }).api,
      ...lkOverrides,
    },
    // The LiveKit engine routes here; each turn is recorded, and the message it carries.
    routeTurn: async (event) => {
      events.push(event);
      inbound.push({ ...event.message, content: JSON.parse(event.message.content) as unknown });
      if (routing.mode === 'hang') {
        return new Promise<boolean>((resolve, reject) =>
          routing.hung.push((store) => {
            if (store instanceof Error) return reject(store);
            resolve(store === true);
          }),
        );
      }
      if (routing.mode === 'throw') throw new Error('router exploded');
      if (routing.mode === 'store') event.onStored?.(session);
      return routing.mode === 'store';
    },
    ...overrides,
  });
  await adapter.setup({
    onInbound: (_platformId, _threadId, message) => {
      inbound.push(message);
    },
    onInboundEvent: (event) => {
      events.push(event);
    },
    onMetadata: () => {},
    onAction: () => {},
  });
  return {
    adapter,
    events,
    routing,
    hostUrl: `http://127.0.0.1:${port}`,
    base: `http://127.0.0.1:${port}/voice`,
    inbound,
    clock,
    access,
    lk,
    prewarm,
    stop: async () => {
      await adapter.teardown();
      await stopWebhookServer();
    },
  };
}

const post = (url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const jwtPayload = (jwt: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8')) as Record<string, unknown>;

interface TokenResponse {
  url: string;
  token: string;
  callId: string;
  agent: string;
  /** The call chat's name, for the page. */
  chat?: string;
  silenceMs: number;
  limit: { ms: number; kind: 'duration' | 'daily' };
}

/** The worker's side of one call: its metadata, an open event stream, and its POSTs. */
interface FakeWorker {
  meta: LiveKitJobMetadata;
  /** Post one transcribed turn; resolves the utterance id the host gave it. */
  utter(text: string): Promise<string>;
  events: LiveKitHostEvent[];
  streamClosed: Promise<void>;
  post(path: string, body?: Record<string, unknown>): Promise<Response>;
  waitFor(pred: (e: LiveKitHostEvent) => boolean): Promise<LiveKitHostEvent>;
  close(): void;
}

const workerAuth = (callId: string) => ({ Authorization: `Bearer ${liveKitCallSecret(API_SECRET, callId)}` });

async function attachWorker(h: Harness, meta: LiveKitJobMetadata): Promise<FakeWorker> {
  const events: LiveKitHostEvent[] = [];
  const waiters: Array<{ pred: (e: LiveKitHostEvent) => boolean; resolve: (e: LiveKitHostEvent) => void }> = [];
  const controller = new AbortController();
  const auth = workerAuth(meta.callId);
  const res = await fetch(`${h.hostUrl}/webhook/voice-mode/livekit/agent/events?call=${meta.callId}`, {
    headers: auth,
    signal: controller.signal,
  });
  expect(res.status).toBe(200);
  const streamClosed = (async () => {
    const decoder = new TextDecoder();
    let buf = '';
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const event = JSON.parse(buf.slice(0, nl)) as LiveKitHostEvent;
          buf = buf.slice(nl + 1);
          events.push(event);
          for (const w of waiters.splice(0)) {
            if (w.pred(event)) w.resolve(event);
            else waiters.push(w);
          }
        }
      }
    } catch {
      // aborted by close()
    }
  })();
  const workerPost = (path: string, body: Record<string, unknown> = {}) =>
    post(`${h.hostUrl}/webhook/voice-mode/livekit/agent/${path}`, { callId: meta.callId, ...body }, auth);
  return {
    meta,
    events,
    streamClosed,
    post: workerPost,
    utter: async (text) => {
      const res = await workerPost('utterance', { text });
      expect(res.status).toBe(202);
      return ((await res.json()) as { id: string }).id;
    },
    waitFor: (pred) => {
      const hit = events.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve) => waiters.push({ pred, resolve }));
    },
    close: () => controller.abort(),
  };
}

async function startCall(h: Harness): Promise<{ call: TokenResponse; worker: FakeWorker }> {
  const res = await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
  expect(res.status).toBe(200);
  const call = (await res.json()) as TokenResponse;
  const dispatch = h.lk.dispatches.at(-1)!;
  const worker = await attachWorker(h, dispatch.metadata);
  expect((await worker.post('joined')).status).toBe(200);
  return { call, worker };
}

const settle = () => new Promise((r) => setTimeout(r, 30));

/** One raw HTTP request, for request lines `fetch` would never send; resolves what the server answered. */
function rawRequest(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(request));
    let answer = '';
    socket.on('data', (chunk) => (answer += chunk.toString()));
    socket.on('end', () => resolve(answer));
    socket.on('error', reject);
  });
}

/** The room of the call a newer one replaced while connecting: the one the newer call was not given. */
function replacedRoom(h: Harness, newer: TokenResponse): string {
  const newerRoom = h.lk.dispatches.find((d) => d.metadata.callId === newer.callId)!.room;
  return h.lk.rooms.find((r) => r !== newerRoom)!;
}

describe('livekit voice path (fake LiveKit, real webhook server)', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await startHarness({ accessCheckIntervalMs: 50 });
  });
  afterEach(async () => {
    await h.stop();
  });

  it('creates each room before its dispatch and never lists rooms on a server that does not auto-create', async () => {
    const res = await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
    expect(res.status).toBe(200);
    const { callId } = (await res.json()) as TokenResponse;
    expect(h.lk.rooms).toEqual([h.lk.dispatches[0].room]);
    expect((await post(`${h.base}/livekit/end?t=tok123`, { callId })).status).toBe(204);
    await vi.waitFor(() => expect(h.lk.deleted).toEqual(h.lk.rooms));
    expect(h.lk.listed).toEqual([]);
  });

  it('refuses protocol four and five clients with 426 before creating a room', async () => {
    for (const suffix of ['', '&v=4', '&v=5']) {
      const result = await post(`${h.base}/livekit/token?t=tok123${suffix}`);
      expect(result.status).toBe(426);
      expect(result.headers.get('content-type')).toContain('application/json');
      expect(await result.json()).toEqual({
        error: 'protocol',
        protocol: LIVEKIT_PROTOCOL_VERSION,
        message: 'The voice service is updating. Reload the page or update your client to protocol 6.',
      });
    }
    expect(h.lk.rooms).toEqual([]);
  });

  it('binds the separate page listener to loopback unless told otherwise, and turns it off on 0 or off', async () => {
    expect(pageListener(undefined, undefined)).toEqual({ port: 3100, host: '127.0.0.1', explicit: false });
    expect(pageListener(' 3200 ', '0.0.0.0')).toEqual({ port: 3200, host: '0.0.0.0', explicit: true });
    expect(pageListener('0', undefined)).toBeNull();
    expect(pageListener('OFF', '0.0.0.0')).toBeNull();
    expect(pageListener('nonsense', undefined)).toEqual({ port: 3100, host: '127.0.0.1', explicit: false });

    const listen = vi.spyOn(http.Server.prototype, 'listen');
    try {
      for (const [pageHost, address] of [
        [undefined, '127.0.0.1'],
        ['::1', '::1'],
      ] as const) {
        const port = await freePort();
        await h.stop();
        listen.mockClear();
        h = await startHarness({ pagePort: port, ...(pageHost ? { pageHost } : {}) });
        const bound = listen.mock.contexts
          .map((server) => (server as http.Server).address() as AddressInfo | null)
          .filter((info) => info?.port === port);
        expect(bound).toEqual([expect.objectContaining({ address, port })]);
      }
    } finally {
      listen.mockRestore();
    }
  });

  it('serves the page on the separate port and keeps worker routes on the host port', async () => {
    const port = await freePort();
    await h.stop();
    h = await startHarness({ pagePort: port });
    expect((await fetch(`http://127.0.0.1:${port}/voice?t=tok123`)).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/webhook/voice-mode/livekit/agent/events`)).status).toBe(404);
    const { worker } = await startCall(h);
    expect(
      (
        await post(
          `${h.hostUrl}/webhook/voice-mode/livekit/agent/joined`,
          { callId: worker.meta.callId },
          workerAuth(worker.meta.callId),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await post(
          `http://127.0.0.1:${port}/webhook/voice-mode/livekit/agent/joined`,
          { callId: worker.meta.callId },
          workerAuth(worker.meta.callId),
        )
      ).status,
    ).toBe(404);
  });

  it('answers a request line that is no URL on the page listener instead of taking the host down', async () => {
    const port = await freePort();
    await h.stop();
    h = await startHarness({ pagePort: port });
    for (const target of ['//', '/\\', '/voice//']) {
      expect(await rawRequest(port, `GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`)).toMatch(
        /^HTTP\/1\.1 (400|404|200) /,
      );
    }
    expect((await fetch(`http://127.0.0.1:${port}/voice?t=tok123`)).status).toBe(200);
  });

  it('never reaches a worker route through dot segments, on the page listener or the host port', async () => {
    const port = await freePort();
    await h.stop();
    h = await startHarness({ pagePort: port });
    await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
    const { callId } = h.lk.dispatches[0].metadata;
    const body = JSON.stringify({ callId });
    const hostPort = Number(new URL(h.hostUrl).port);
    const attempts: Array<[number, string]> = [];
    for (const dots of ['..', '%2e%2e', '%2E%2E']) {
      for (const listener of [port, hostPort]) {
        attempts.push([listener, `/voice/${dots}/webhook/voice-mode/livekit/agent/joined`]);
      }
      attempts.push([hostPort, `/webhook/voice/${dots}/voice-mode/livekit/agent/joined`]);
    }
    for (const [listener, target] of attempts) {
      const answer = await rawRequest(
        listener,
        `POST ${target} HTTP/1.1\r\nHost: x\r\nAuthorization: ${workerAuth(callId).Authorization}\r\n` +
          `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
      expect(answer, `${listener} ${target}`).toMatch(/^HTTP\/1\.1 (400|404) /);
    }
    expect(
      (await post(`${h.hostUrl}/webhook/voice-mode/livekit/agent/joined`, { callId }, workerAuth(callId))).status,
    ).toBe(200);
  });

  it('tears down with a half-sent page request open, ending the calls first', async () => {
    const port = await freePort();
    await h.stop();
    h = await startHarness({ pagePort: port });
    await startCall(h);
    const socket = net.connect(port, '127.0.0.1');
    await new Promise((resolve) => socket.once('connect', resolve));
    socket.write('GET /voice HTTP/1.1\r\nHost: x\r\n');
    try {
      const done = h.adapter.teardown().then(() => 'done');
      const late = new Promise((resolve) => setTimeout(() => resolve('hung'), 2000).unref());
      expect(await Promise.race([done, late])).toBe('done');
      expect(h.lk.deleted).toHaveLength(1);
    } finally {
      socket.destroy();
    }
  });

  it('runs without the page listener when its default port is taken, and fails when VOICE_MODE_PORT named it', async () => {
    const taken = http.createServer();
    const port = await freePort();
    await new Promise<void>((resolve) => taken.listen(port, '127.0.0.1', resolve));
    try {
      await h.stop();
      h = await startHarness({ pagePort: port });
      expect((await fetch(`${h.hostUrl}/voice?t=tok123`)).status).toBe(200);
      await h.stop();
      h = await startHarness();
      const strict = createVoiceModeAdapter({
        publicUrl: h.hostUrl,
        pagePort: port,
        pagePortRequired: true,
        livekit: { url: 'wss://lk.example', apiKey: API_KEY, apiSecret: API_SECRET, api: fakeLiveKit() },
      });
      const noop = () => {};
      await expect(
        strict.setup({ onInbound: noop, onInboundEvent: noop, onMetadata: noop, onAction: noop }),
      ).rejects.toThrow(/EADDRINUSE/);
      await strict.teardown();
    } finally {
      await new Promise((resolve) => taken.close(resolve));
    }
  });

  it('carries configured language hints to the worker and the agent', async () => {
    await h.stop();
    h = await startHarness({}, { languages: ['de-DE', 'en-US'] });
    const { worker } = await startCall(h);
    expect(worker.meta.languages).toEqual(['de-DE', 'en-US']);
    await worker.utter('Hello');
    expect((h.inbound[0].content as { text: string }).text).toContain('The caller speaks de-DE, en-US');
  });

  it('serves the voice call page', async () => {
    const res = await fetch(`${h.base}/livekit?t=tok123`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("connect-src 'self' wss://lk.example.ts.net:47880 https://lk.example.ts.net:47880");
    const html = await res.text();
    expect(html).toBe(callPageHtml());
    // The page keeps its own copy of the worker's wire names (it cannot import the protocol module).
    for (const name of [
      CALL_THINKING_ATTRIBUTE,
      CALL_UPDATING_ATTRIBUTE,
      CALL_TURN_TOPIC,
      CALL_PENDING_ATTRIBUTE,
      CALL_REPLY_TOPIC,
      // The end reasons it names, as keys of its own table.
      ...CALL_END_REASONS,
      '"no-agent"',
      '"updating"',
    ]) {
      expect(html).toContain(name);
    }
    expect(html).toContain('window.__VOICE_MODE_UI__={}');
    // A 426 start tells the caller the service is updating, not a generic failure.
    expect(html).toMatch(/===426\|\|[^;]*"updating"/);
  });

  it('tells the page who answers the line, only with a known token and a caller with access', async () => {
    const ok = await fetch(`${h.hostUrl}/voice/info?t=tok123`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ protocol: 6, agent: 'Andy', caller: 'Ethan' });
    expect((await fetch(`${h.base}/info?t=nope`)).status).toBe(403);
    h.access.enabled = false;
    expect((await fetch(`${h.base}/info?t=tok123`)).status).toBe(403);
  });

  it("tells the page the worker's wake phrase before the call: the configured one, or null for hey <agent>", async () => {
    expect(wakePhrase({})).toBe('Hey LiveKit');
    expect(
      wakePhrase({ VOICE_MODE_WAKE_MODEL: 'data/voice-models/my_model.onnx', VOICE_MODE_WAKE_PHRASE: '  Hey   Casa ' }),
    ).toBe('Hey Casa');
    for (const off of ['off', 'None', '0', 'false'])
      expect(wakePhrase({ VOICE_MODE_WAKE_MODEL: off, VOICE_MODE_WAKE_PHRASE: 'Hey Casa' })).toBeNull();
    for (const wakePhrase of ['Hey Casa', null]) {
      await h.stop();
      h = await startHarness({ wakePhrase });
      const info = await (await fetch(`${h.base}/info?t=tok123`)).json();
      expect(info).toEqual({ protocol: 6, agent: 'Andy', caller: 'Ethan', wakePhrase });
    }
  });

  it('serves no other page or route under either prefix', async () => {
    for (const path of [
      '/voice/call',
      '/webhook/voice-mode/call',
      '/webhook/voice-mode/livekit',
      '/voice/sip',
      '/voicemail',
    ]) {
      expect((await fetch(`${h.hostUrl}${path}?t=tok123`)).status).toBe(404);
    }
    for (const route of ['sdp', 'hangup']) {
      expect((await post(`${h.base}/${route}?t=tok123`)).status).toBe(404);
    }
    expect(h.lk.rooms).toEqual([]);
  });

  it('after teardown every route answers 503 and opens no room', async () => {
    await h.adapter.teardown();
    expect((await fetch(`${h.hostUrl}/voice?t=tok123`)).status).toBe(503);
    expect((await fetch(`${h.base}/info?t=tok123`)).status).toBe(503);
    expect((await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`)).status).toBe(503);
    expect(h.lk.rooms).toEqual([]);
  });

  it('refuses unknown links and callers without access before touching LiveKit', async () => {
    expect((await post(`${h.base}/livekit/token?v=6&t=nope`)).status).toBe(403);
    h.access.enabled = false;
    expect((await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`)).status).toBe(403);
    expect(h.lk.rooms).toEqual([]);
  });

  it('serves the call page and its routes under the short /voice prefix, never the worker routes', async () => {
    const page = await fetch(`${h.hostUrl}/voice?t=tok123`);
    expect(page.status).toBe(200);
    expect(await page.text()).toBe(callPageHtml());
    expect((await fetch(`${h.hostUrl}/voice/?t=tok123`)).status).toBe(200);
    expect((await fetch(`${h.hostUrl}/voice/info?t=tok123`)).status).toBe(200);
    const res = await post(`${h.hostUrl}/voice/livekit/token?v=6&t=tok123&jev=0`);
    expect(res.status).toBe(200);
    const { callId } = (await res.json()) as TokenResponse;
    expect(h.lk.rooms).toHaveLength(1);
    for (const path of ['events', 'joined', 'utterance', 'ended']) {
      expect((await post(`${h.hostUrl}/voice/livekit/agent/${path}?call=${callId}`, { callId })).status).toBe(404);
    }
    expect((await post(`${h.hostUrl}/voice/livekit/end?t=tok123`, { callId })).status).toBe(204);
  });

  it('speaks the backup voice for a saved voice its provider certainly lacks, and the saved one on a doubt', async () => {
    await h.stop();
    const gone = { provider: 'elevenlabs', model: 'eleven_v4_turbo', voice: 'ZZZZZZZZZZZZZZZZZZZZ' } as const;
    let known: VoiceStatus | undefined = 'unavailable';
    const catalog: VoiceCatalog = {
      page: async () => ({ error: 'upstream' }),
      lookup: async () => ({ status: 'lookup_failed' }),
      known: () => known,
      details: async () => {
        throw new Error('not asked');
      },
      warm: () => undefined,
      close: () => undefined,
    };
    h = await startHarness({
      providerKeys: { gemini: 'gk', elevenlabs: 'ek' },
      catalog,
      resolveLine: async (id) => ({
        caller: { id, name: 'Ethan' },
        agentGroupId: 'ag-andy',
        agent: { name: 'Andy' },
        tts: gone,
      }),
    });
    await startCall(h);
    expect(h.lk.dispatches.at(-1)!.metadata.tts).toEqual({
      provider: 'gemini',
      model: 'gemini-3.8-flash-tts',
      voice: 'alnilam',
    });
    known = undefined;
    await post(`${h.base}/livekit/end?t=tok123`, { callId: h.lk.dispatches.at(-1)!.metadata.callId });
    await startCall(h);
    expect(h.lk.dispatches.at(-1)!.metadata.tts).toEqual(gone);
  });

  it('opens a unique room, dispatches the worker with the call metadata and mints a room-only caller token', async () => {
    const res = await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as TokenResponse;
    expect(body.url).toBe('wss://lk.example.ts.net:47880');
    expect(body.agent).toBe('Andy');
    // For the page's hints: the silence that sends a turn, and the cap that will end the call.
    expect(body.silenceMs).toBe(2500);
    expect(body.limit).toEqual({ ms: 15 * MIN, kind: 'duration' });
    const room = h.lk.rooms[0];
    expect(room).toMatch(new RegExp(`^voice-${LINE.replace(/^voice-mode:/, '')}-[0-9a-f]{12}$`));
    const [dispatch] = h.lk.dispatches;
    expect(dispatch.room).toBe(room);
    expect(dispatch.agentName).toBe('nanoclaw-voice-mode');
    const meta = dispatch.metadata;
    expect(meta).toEqual({
      v: LIVEKIT_PROTOCOL_VERSION,
      callId: body.callId,
      lineId: LINE,
      agentName: 'Andy',
      callerName: 'Ethan',
      callerIdentity: expect.stringMatching(/^caller-/),
      vocabulary: ['NanoClaw', 'Stan', 'Енді'],
      languages: ['uk-UA', 'en-US'],
      // The agent's own spellings of its name, for the wake phrase.
      wakeNames: ['Енді'],
      sttModel: 'gemini-3.5-transcribe-live',
      // A line with no saved choice speaks with the default.
      tts: { provider: 'gemini', model: 'gemini-3.8-flash-tts', voice: 'alnilam' },
      silenceMs: 2500,
      maxDurationMs: 15 * MIN,
      joinTimeoutMs: 60_000,
    });
    // Nothing secret in the dispatch (agents-js logs jobs), and no host address the worker would trust.
    expect(meta).not.toHaveProperty('secret');
    expect(meta).not.toHaveProperty('hostUrl');
    const secret = liveKitCallSecret(API_SECRET, meta.callId);
    expect(JSON.stringify(dispatch)).not.toContain(secret);
    expect(JSON.stringify(dispatch)).not.toContain(API_SECRET);

    const claims = jwtPayload(body.token);
    expect(claims.sub).toBe(meta.callerIdentity);
    expect(claims.iss).toBe(API_KEY);
    expect(Number(claims.exp) - Number(claims.nbf ?? claims.iat ?? Number(claims.exp) - 120)).toBeLessThanOrEqual(120);
    expect(claims.video).toMatchObject({
      roomJoin: true,
      room,
      canPublish: true,
      canPublishSources: ['microphone'],
      canSubscribe: true,
      // Review mode's RPCs to the worker are data packets.
      canPublishData: true,
    });
    // The worker's secret is not in what the browser holds either.
    expect(body.token).not.toContain(secret);
    expect(JSON.stringify(claims)).not.toContain(secret);
  });

  it('answers 502 and cleans up when the LiveKit server is unreachable', async () => {
    h.lk.failCreate = true;
    expect((await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`)).status).toBe(502);
    await settle();
    expect(h.lk.deleted).toHaveLength(1);
  });

  it('authenticates the worker routes with the per-call secret derived from the API secret', async () => {
    await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
    const meta = h.lk.dispatches[0].metadata;
    const url = `${h.hostUrl}/webhook/voice-mode/livekit/agent`;
    const secret = liveKitCallSecret(API_SECRET, meta.callId);
    expect((await post(`${url}/joined`, { callId: meta.callId })).status).toBe(409);
    expect((await post(`${url}/joined`, { callId: meta.callId }, { Authorization: `Bearer ${secret}x` })).status).toBe(
      409,
    );
    const otherKey = liveKitCallSecret('another-livekit-secret', meta.callId);
    expect((await post(`${url}/joined`, { callId: meta.callId }, { Authorization: `Bearer ${otherKey}` })).status).toBe(
      409,
    );
    expect((await fetch(`${url}/events?call=${meta.callId}`)).status).toBe(404);
    // Without a secret the body is never read: an oversized one is refused like any other.
    expect((await post(`${url}/utterance`, { callId: meta.callId, text: 'x'.repeat(100_000) })).status).toBe(409);
    expect((await post(`${url}/joined`, { callId: meta.callId }, workerAuth(meta.callId))).status).toBe(200);
  });

  it("takes a page's end only in a small body", async () => {
    const { call, worker } = await startCall(h);
    const padded = { callId: call.callId, reason: 'hangup', pad: 'x'.repeat(1024) };
    expect((await post(`${h.base}/livekit/end?t=tok123`, padded)).status).toBe(204);
    // Still live: the oversized end was no end.
    expect((await worker.post('utterance', { text: 'Still here.' })).status).toBe(202);
    expect((await post(`${h.base}/livekit/end?t=tok123`, { callId: call.callId })).status).toBe(204);
    worker.close();
  });

  it('serves the worker routes only under the voice-mode prefix and never to a forwarded request', async () => {
    await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
    const meta = h.lk.dispatches[0].metadata;
    const auth = workerAuth(meta.callId);
    expect((await post(`${h.hostUrl}/webhook/voice/livekit/agent/joined`, { callId: meta.callId }, auth)).status).toBe(
      404,
    );
    expect((await fetch(`${h.hostUrl}/webhook/voice/livekit/agent/events?call=${meta.callId}`)).status).toBe(404);
    const url = `${h.hostUrl}/webhook/voice-mode/livekit/agent/joined`;
    const forwards: Record<string, string>[] = [{ 'X-Forwarded-For': '203.0.113.9' }, { Forwarded: 'for=203.0.113.9' }];
    for (const forwarded of forwards) {
      expect((await post(url, { callId: meta.callId }, { ...auth, ...forwarded })).status).toBe(403);
    }
    expect((await post(url, { callId: meta.callId }, auth)).status).toBe(200);
  });

  it('hands each transcribed turn to the agent as a spoken message and speaks every reply in full', async () => {
    const { worker } = await startCall(h);
    const id = await worker.utter('Що в мене завтра в календарі?');
    expect(h.inbound).toHaveLength(1);
    const msg = h.inbound[0];
    expect(msg.id).toBe(`livekit:${worker.meta.callId}:${id}`);
    expect(msg.content).toMatchObject({
      text: turnMessageText('Що в мене завтра в календарі?', CALL_CHAT_REPLY_NOTE),
      sender: 'Ethan',
      senderId: LINE,
      livekit: { callId: worker.meta.callId, utteranceId: id },
    });
    const text = (msg.content as { text: string }).text;
    expect(text.startsWith('<voice source="livekit">Що в мене завтра в календарі?</voice>\n')).toBe(true);
    expect(text).toContain('No markdown, no links, no code blocks, numbers written as words');
    // A follow-up while the agent works is its own message with its own id.
    const second = await worker.utter('And the day after?');
    expect(second).not.toBe(id);

    // The agent answers in the call chat, naming the turn agent-scoped as delivery hands it over.
    for (const text of ['Checking.', 'Dentist at nine.']) {
      liveKitChatDelivered(
        {
          id: `out-${text.length}`,
          kind: 'chat',
          content: JSON.stringify({ text }),
          channelType: 'telegram',
          platformId: 'telegram:100',
          threadId: null,
          inReplyTo: `${msg.id}:ag-andy`,
        },
        'ag-andy',
      );
    }
    await worker.waitFor((e) => e.type === 'reply' && e.text === 'Dentist at nine.');
    // Both answer the first turn, and say so: the page labels them with it.
    expect(worker.events.filter((e) => e.type === 'reply')).toEqual([
      { type: 'reply', text: 'Checking.', turn: id },
      { type: 'reply', text: 'Dentist at nine.', turn: id },
    ]);
    worker.close();
  });

  it('bounds utterance size and rate', async () => {
    const { worker } = await startCall(h);
    expect((await worker.post('utterance', { text: '   ' })).status).toBe(400);
    // 16384 two-byte letters are exactly 32 KB: taken; one byte more is refused.
    const full = 'я'.repeat(16 * 1024);
    expect((await worker.post('utterance', { text: `${full}a` })).status).toBe(413);
    expect((await worker.post('utterance', { text: full })).status).toBe(202);
    // Each quote is two bytes in JSON: a full-length turn of them still fits the body limit.
    expect((await worker.post('utterance', { text: '"'.repeat(32 * 1024) })).status).toBe(202);
    h.clock.now += MIN;
    for (let i = 0; i < 20; i++) expect((await worker.post('utterance', { text: `t${i}` })).status).toBe(202);
    const refused = await worker.post('utterance', { text: 'one too many' });
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBeTruthy();
    h.clock.now += MIN;
    expect((await worker.post('utterance', { text: 'later' })).status).toBe(202);
    worker.close();
  });

  it('answers 202 only once the agent session stored the turn', async () => {
    await h.stop();
    h = await startHarness({}, { routeTimeoutMs: 100 });
    const { worker } = await startCall(h);
    h.routing.mode = 'drop';
    expect((await worker.post('utterance', { text: 'dropped' })).status).toBe(422);
    h.routing.mode = 'throw';
    expect((await worker.post('utterance', { text: 'broken' })).status).toBe(500);
    h.routing.mode = 'hang';
    expect((await worker.post('utterance', { text: 'stuck' })).status).toBe(504);
    h.routing.mode = 'store';
    expect((await worker.post('utterance', { text: 'taken' })).status).toBe(202);
    expect(h.inbound).toHaveLength(4);
    worker.close();
  });

  it('starts the agent the call talks to once, when the caller joins, routing nothing', async () => {
    const { call, worker } = await startCall(h);
    await vi.waitFor(() => expect(h.prewarm.woke).toEqual(['sess-andy']));
    // Looked up where the first turn goes (the call chat), for the line's agent; nothing was routed.
    expect(h.prewarm.lookups).toEqual([
      {
        route: {
          channelType: 'telegram',
          instance: 'telegram',
          platformId: 'telegram:100',
          threadId: null,
          agentGroupId: 'ag-andy',
        },
        agentGroupId: 'ag-andy',
      },
    ]);
    expect(h.inbound).toEqual([]);
    // A turn is routed as usual; it does not wake the agent a second time.
    await worker.utter('hello');
    expect(h.inbound).toHaveLength(1);
    expect((await post(`${h.base}/livekit/end?t=tok123`, { callId: call.callId })).status).toBe(204);
    await settle();
    expect(h.prewarm.woke).toEqual(['sess-andy']);
    worker.close();
  });

  it('wakes nothing for a call that ended while its session was looked up, or for a chat with no session yet', async () => {
    await h.stop();
    const lookups: Array<(session: Session | undefined) => void> = [];
    h = await startHarness({
      prewarm: {
        findSession: () => new Promise((resolve) => lookups.push(resolve)),
        wake: async (woken) => {
          h.prewarm.woke.push(woken.id);
          return true;
        },
      },
    });
    const ended = await startCall(h);
    await vi.waitFor(() => expect(lookups).toHaveLength(1));
    expect((await post(`${h.base}/livekit/end?t=tok123`, { callId: ended.call.callId })).status).toBe(204);
    lookups[0]({ id: 'sess-andy', agent_group_id: 'ag-andy' } as Session);
    await settle();
    expect(h.prewarm.woke).toEqual([]);
    ended.worker.close();

    const { worker } = await startCall(h);
    await vi.waitFor(() => expect(lookups).toHaveLength(2));
    lookups[1](undefined);
    await settle();
    expect(h.prewarm.woke).toEqual([]);
    // The first turn creates the session, as with no call start at all.
    await worker.utter('hello');
    expect(h.inbound).toHaveLength(1);
    worker.close();
  });

  it('tells the worker when a turn it heard 504 for reaches the agent after all', async () => {
    await h.stop();
    h = await startHarness({}, { routeTimeoutMs: 100 });
    const { worker } = await startCall(h);
    h.routing.mode = 'hang';
    expect((await worker.post('utterance', { text: 'late', turnKey: 'k-late' })).status).toBe(504);
    expect((await worker.post('utterance', { text: 'never', turnKey: 'k-never' })).status).toBe(504);
    expect((await worker.post('utterance', { text: 'keyless' })).status).toBe(504);
    const [late, never, keyless] = h.routing.hung;
    never(false);
    keyless(true);
    late(true);
    const stored = await worker.waitFor((e) => e.type === 'turn-stored');
    expect(stored).toEqual({ type: 'turn-stored', turnKey: 'k-late', id: '1' });
    await settle();
    // A turn the router dropped in the end, or one with no key to name it by, is not reported.
    expect(worker.events.filter((e) => e.type === 'turn-stored')).toHaveLength(1);
    // A retry under that key now hears it was taken.
    const again = await worker.post('utterance', { text: 'late', turnKey: 'k-late' });
    expect(again.status).toBe(202);
    expect(await again.json()).toEqual({ id: '1' });
    worker.close();
  });

  it('logs a turn that failed to route, in time or after its 504', async () => {
    await h.stop();
    h = await startHarness({}, { routeTimeoutMs: 100 });
    const error = vi.spyOn(log, 'error');
    const warn = vi.spyOn(log, 'warn');
    try {
      const { worker } = await startCall(h);
      h.routing.mode = 'throw';
      expect((await worker.post('utterance', { text: 'broken' })).status).toBe(500);
      expect(error).toHaveBeenCalledWith(
        'livekit-voice-mode: routing a turn failed',
        expect.objectContaining({ platformId: 'telegram:100' }),
      );
      h.routing.mode = 'hang';
      expect((await worker.post('utterance', { text: 'stuck' })).status).toBe(504);
      h.routing.hung[0](new Error('router exploded late'));
      await vi.waitFor(() =>
        expect(warn).toHaveBeenCalledWith(
          'livekit-voice-mode: a timed-out turn failed to route',
          expect.objectContaining({ callId: worker.meta.callId }),
        ),
      );
      worker.close();
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
  });

  it('answers a retried turn from its first outcome and routes it once', async () => {
    const { worker } = await startCall(h);
    const first = await worker.post('utterance', { text: 'once', turnKey: 'k-1' });
    const again = await worker.post('utterance', { text: 'once', turnKey: 'k-1' });
    expect(first.status).toBe(202);
    expect(again.status).toBe(202);
    expect(await again.json()).toEqual(await first.json());
    expect(h.inbound).toHaveLength(1);
    // A refusal is remembered as well: the retry is not routed a second time.
    h.routing.mode = 'drop';
    expect((await worker.post('utterance', { text: 'no', turnKey: 'k-2' })).status).toBe(422);
    h.routing.mode = 'store';
    expect((await worker.post('utterance', { text: 'no', turnKey: 'k-2' })).status).toBe(422);
    expect(h.inbound).toHaveLength(2);
    worker.close();
  });

  it('caps the turns still being routed on one call', async () => {
    await h.stop();
    h = await startHarness({}, { routeTimeoutMs: 300 });
    const { worker } = await startCall(h);
    h.routing.mode = 'hang';
    const pending = [1, 2, 3].map((i) => worker.post('utterance', { text: `t${i}`, turnKey: `k${i}` }));
    await vi.waitFor(() => expect(h.inbound).toHaveLength(3));
    expect((await worker.post('utterance', { text: 't4' })).status).toBe(429);
    // A retry of a turn in flight joins it rather than counting against the cap.
    const retried = worker.post('utterance', { text: 't1', turnKey: 'k1' });
    expect((await Promise.all([...pending, retried])).map((r) => r.status)).toEqual([504, 504, 504, 504]);
    h.routing.mode = 'store';
    // A 504 does not free the slot: the router is still working on those turns.
    expect((await worker.post('utterance', { text: 't5' })).status).toBe(429);
    for (const finish of h.routing.hung) finish();
    await settle();
    expect((await worker.post('utterance', { text: 't6' })).status).toBe(202);
    expect(h.inbound).toHaveLength(4);
    worker.close();
  });

  it('refuses an utterance before the caller is in and after access is gone', async () => {
    expect((await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`)).status).toBe(200);
    const meta = h.lk.dispatches[0].metadata;
    const url = `${h.hostUrl}/webhook/voice-mode/livekit/agent/utterance`;
    expect((await post(url, { callId: meta.callId, text: 'hi' }, workerAuth(meta.callId))).status).toBe(409);
    expect((await post(url, { callId: meta.callId, text: 'hi' })).status).toBe(409);
    expect(h.inbound).toEqual([]);
  });

  it('takes no message addressed to the line itself', async () => {
    await expect(h.adapter.deliver(LINE, null, { kind: 'chat', content: { text: 'Hello?' } })).rejects.toThrow(
      'takes no messages',
    );
  });

  it('ends the call on hangup by deleting the room and tells the worker', async () => {
    const { call, worker } = await startCall(h);
    h.clock.now += 3 * MIN;
    expect((await post(`${h.base}/livekit/end?t=tok123`, { callId: call.callId })).status).toBe(204);
    expect(h.lk.deleted).toEqual([h.lk.rooms[0]]);
    await worker.streamClosed;
    expect(worker.events.at(-1)).toEqual({ type: 'end', reason: 'hangup' });
    // The worker's routes are closed for this call now, but for a turn it still posts (the grace below).
    expect((await worker.post('joined')).status).toBe(409);
    const events = await fetch(`${h.hostUrl}/webhook/voice-mode/livekit/agent/events?call=${call.callId}`, {
      headers: workerAuth(call.callId),
    });
    expect(events.status).toBe(404);
  });

  it("takes the worker's turn for a while after the page hung up: the caller heard it sent; a retry is answered from its key", async () => {
    const { call, worker } = await startCall(h);
    expect((await post(`${h.base}/livekit/end?t=tok123`, { callId: call.callId })).status).toBe(204);
    await worker.streamClosed;
    const res = await worker.post('utterance', { text: 'Book a table.', turnKey: 'k1' });
    expect(res.status).toBe(202);
    expect(h.inbound).toHaveLength(1);
    expect((await worker.post('utterance', { text: 'Book a table.', turnKey: 'k1' })).status).toBe(202);
    expect(h.inbound).toHaveLength(1);
    // Only the call's own worker: another secret is no one.
    expect(
      (
        await post(
          `${h.hostUrl}/webhook/voice-mode/livekit/agent/utterance`,
          { callId: call.callId, text: 'x' },
          { Authorization: 'Bearer nope' },
        )
      ).status,
    ).toBe(409);
    // The worker's own end closes the grace.
    expect((await worker.post('ended', { reason: 'caller left' })).status).toBe(204);
    expect((await worker.post('utterance', { text: 'And a taxi.' })).status).toBe(409);
    expect(h.inbound).toHaveLength(1);
  });

  it('refuses a turn once the grace after a hang-up ran out, or for any other end', async () => {
    await h.stop();
    h = await startHarness({ accessCheckIntervalMs: 50 }, { hangupGraceMs: 100 });
    const hungUp = await startCall(h);
    expect((await post(`${h.base}/livekit/end?t=tok123`, { callId: hungUp.call.callId })).status).toBe(204);
    await new Promise((r) => setTimeout(r, 150));
    expect((await hungUp.worker.post('utterance', { text: 'late' })).status).toBe(409);
    // A page that gave up on the worker is no hang-up.
    const gaveUp = await startCall(h);
    await post(`${h.base}/livekit/end?t=tok123`, { callId: gaveUp.call.callId, reason: 'no-agent' });
    expect((await gaveUp.worker.post('utterance', { text: 'late' })).status).toBe(409);
    // The worker's own end.
    const workerEnded = await startCall(h);
    expect((await workerEnded.worker.post('ended', { reason: 'session closed' })).status).toBe(204);
    expect((await workerEnded.worker.post('utterance', { text: 'late' })).status).toBe(409);
    expect(h.inbound).toHaveLength(0);
  });

  it('refuses a turn in the grace once the caller lost the line, or a newer call took it', async () => {
    const revoked = await startCall(h);
    expect((await post(`${h.base}/livekit/end?t=tok123`, { callId: revoked.call.callId })).status).toBe(204);
    h.access.enabled = false;
    expect((await revoked.worker.post('utterance', { text: 'late' })).status).toBe(403);
    h.access.enabled = true;
    expect((await revoked.worker.post('utterance', { text: 'late' })).status).toBe(409);
    const older = await startCall(h);
    expect((await post(`${h.base}/livekit/end?t=tok123`, { callId: older.call.callId })).status).toBe(204);
    const newer = await startCall(h);
    expect((await older.worker.post('utterance', { text: 'late' })).status).toBe(403);
    expect(h.inbound).toHaveLength(0);
    // The newer call's own turns are its own.
    await newer.worker.utter('fresh');
    expect(h.inbound).toHaveLength(1);
    newer.worker.close();
  });

  it('puts why the call ended on its room before the worker hears of it, answers it or the room goes', async () => {
    const { worker } = await startCall(h);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const setMetadata = h.lk.updateRoomMetadata.bind(h.lk);
    h.lk.updateRoomMetadata = async (room, metadata) => {
      await gate;
      return setMetadata(room, metadata);
    };
    let answered = false;
    const ended = worker.post('ended', { reason: 'session closed: error' }).then((res) => {
      answered = true;
      return res;
    });
    await settle();
    // The worker leaves and deletes the room once it hears or is answered; the page reads why first.
    expect(answered).toBe(false);
    expect(worker.events.some((e) => e.type === 'end')).toBe(false);
    expect(h.lk.deleted).toEqual([]);
    release();
    expect((await ended).status).toBe(204);
    await worker.streamClosed;
    expect(h.lk.roomMetadata).toEqual([{ room: h.lk.rooms[0], metadata: { chat: 'telegram DM', end: 'worker_gone' } }]);
    expect(h.lk.deleted).toEqual([h.lk.rooms[0]]);
  });

  it('names a call the worker ended while shutting down a restart, not a dropped call', async () => {
    const { worker } = await startCall(h);
    expect((await worker.post('ended', { reason: 'job shutdown', restart: true })).status).toBe(204);
    await worker.streamClosed;
    expect(h.lk.roomMetadata).toEqual([
      { room: h.lk.rooms[0], metadata: { chat: 'telegram DM', end: 'worker_restart' } },
    ]);
  });

  it('ends a call the page hung up on without naming it there: nobody is left to read it', async () => {
    const { call, worker } = await startCall(h);
    expect((await post(`${h.base}/livekit/end?t=tok123`, { callId: call.callId })).status).toBe(204);
    await worker.streamClosed;
    expect(h.lk.roomMetadata).toEqual([]);
    expect(h.lk.deleted).toEqual([h.lk.rooms[0]]);
  });

  it('names a call replaced by a newer one, a duration limit and a shutdown on the room', async () => {
    const first = await startCall(h);
    await startCall(h);
    await vi.waitFor(() =>
      expect(h.lk.roomMetadata).toContainEqual({
        room: h.lk.dispatches[0].room,
        metadata: { chat: 'telegram DM', end: 'newer_call' },
      }),
    );
    first.worker.close();
    await h.adapter.teardown();
    expect(h.lk.roomMetadata.at(-1)).toEqual({
      room: h.lk.dispatches[1].room,
      metadata: { chat: 'telegram DM', end: 'shutdown' },
    });
    await h.stop();
    h = await startHarness({ maxCallDurationMs: 50 });
    const { worker } = await startCall(h);
    await worker.streamClosed;
    expect(h.lk.roomMetadata).toEqual([
      { room: h.lk.rooms[0], metadata: { chat: 'telegram DM', end: 'limit_duration' } },
    ]);
  });

  it("sends the line's own voice", async () => {
    await h.stop();
    const tts = { provider: 'elevenlabs', model: 'eleven_v4', voice: 'bIHbv24MWmeRgasZH58o' } as const;
    h = await startHarness({
      resolveLine: async (id) => ({
        caller: { id, name: 'Ethan' },
        agentGroupId: 'ag-andy',
        agent: { name: 'Andy' },
        tts,
      }),
    });
    expect((await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`)).status).toBe(200);
    expect(h.lk.dispatches[0].metadata).toMatchObject({
      sttModel: 'gemini-3.5-transcribe-live',
      tts,
    });
    expect(h.lk.dispatches[0].metadata).not.toHaveProperty('ttsModel');
  });

  it('names a missing or mismatched worker when the page gives up on it', async () => {
    const first = await startCall(h);
    await post(`${h.base}/livekit/end?t=tok123`, { callId: first.call.callId, reason: 'no-agent' });
    await first.worker.streamClosed;
    expect(first.worker.events.at(-1)).toEqual({
      type: 'end',
      reason: 'no voice worker joined (worker down, or not on this protocol version)',
    });
    const second = await startCall(h);
    await post(`${h.base}/livekit/end?t=tok123`, { callId: second.call.callId, reason: 'updating' });
    await second.worker.streamClosed;
    expect(second.worker.events.at(-1)).toEqual({
      type: 'end',
      reason: 'the voice worker is on another protocol version',
    });
  });

  it('ends the call when the caller loses access', async () => {
    const { worker } = await startCall(h);
    h.access.enabled = false;
    await worker.streamClosed;
    expect(worker.events.at(-1)).toMatchObject({ type: 'end', reason: 'caller access revoked or line changed' });
    expect(h.lk.deleted).toHaveLength(1);
    expect(h.lk.roomMetadata.at(-1)?.metadata).toEqual({ chat: 'telegram DM', end: 'revoked' });
  });

  it('ends the call when the worker link drops', async () => {
    const { worker } = await startCall(h);
    worker.close();
    await new Promise((r) => setTimeout(r, 100));
    expect(h.lk.deleted).toHaveLength(1);
    expect(h.lk.roomMetadata.at(-1)?.metadata).toEqual({ chat: 'telegram DM', end: 'worker_gone' });
  });

  it('charges the daily minutes from join to end and caps a call at the remaining budget', async () => {
    await h.stop();
    h = await startHarness({ maxCallMsPerDay: 2 * MIN });
    const first = await startCall(h);
    h.clock.now += 90_000;
    await post(`${h.base}/livekit/end?t=tok123`, { callId: first.call.callId });
    // 30 s of the day left: the next call is capped there by a host-side timer.
    const res = await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
    expect(res.status).toBe(200);
    expect(h.lk.dispatches.at(-1)!.metadata.maxDurationMs).toBe(30_000);
    expect(((await res.json()) as TokenResponse).limit).toEqual({ ms: 30_000, kind: 'daily' });
    const worker = await attachWorker(h, h.lk.dispatches.at(-1)!.metadata);
    expect((await worker.post('joined')).status).toBe(200);
    h.clock.now += 30_000;
    await post(`${h.base}/livekit/end?t=tok123`, { callId: worker.meta.callId });
    // The day's minutes are gone.
    const refused = await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
    expect(refused.status).toBe(429);
  });

  it('ends a call that runs into the budget cap by deleting its room', async () => {
    await h.stop();
    h = await startHarness({ maxCallMsPerDay: 100 });
    const { worker } = await startCall(h);
    await worker.streamClosed;
    expect(worker.events.at(-1)).toEqual({ type: 'end', reason: 'daily minute budget' });
    expect(h.lk.deleted).toHaveLength(1);
    expect(h.lk.roomMetadata.at(-1)?.metadata).toEqual({ chat: 'telegram DM', end: 'limit_daily' });
  });

  it('refuses starts over the hourly cap with a retry time', async () => {
    await h.stop();
    h = await startHarness({ maxCallsPerHour: 2 });
    expect((await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`)).status).toBe(200);
    expect((await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`)).status).toBe(200);
    const refused = await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBeTruthy();
  });

  it('deletes the room of a call that was replaced while it was connecting', async () => {
    let onCreating!: (room: string) => void;
    let release!: () => void;
    let onDeleted!: () => void;
    const creating = new Promise<string>((resolve) => (onCreating = resolve));
    const held = new Promise<void>((resolve) => (release = resolve));
    const deleted = new Promise<void>((resolve) => (onDeleted = resolve));
    const createRoom = h.lk.createRoom.bind(h.lk);
    const deleteRoom = h.lk.deleteRoom.bind(h.lk);
    vi.spyOn(h.lk, 'createRoom').mockImplementationOnce(async (options) => {
      onCreating(options.name);
      await held;
      return createRoom(options);
    });
    vi.spyOn(h.lk, 'deleteRoom').mockImplementationOnce(async (room) => {
      await deleteRoom(room);
      onDeleted();
    });
    const first = post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
    const room = await creating;
    try {
      const second = await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
      expect(second.status).toBe(200);
      // The response does not await the replaced call's initial cleanup.
      await deleted;
      expect(h.lk.ops).toContain(`delete:${room}`);
      expect(h.lk.ops).not.toContain(`create:${room}`);
    } finally {
      release();
    }
    expect((await first).status).toBe(409);
    expect(h.lk.ops.indexOf(`create:${room}`)).toBeGreaterThanOrEqual(0);
    expect(h.lk.ops.lastIndexOf(`delete:${room}`)).toBeGreaterThan(h.lk.ops.indexOf(`create:${room}`));
  });

  it('answers 409, not a token, to a call replaced while its token was being signed', async () => {
    let release!: () => void;
    const signing = new Promise<void>((r) => (release = r));
    const sign = AccessToken.prototype.toJwt;
    const spy = vi.spyOn(AccessToken.prototype, 'toJwt').mockImplementationOnce(async function (this: AccessToken) {
      await signing;
      return sign.call(this);
    });
    try {
      const first = post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
      await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
      const second = await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
      expect(second.status).toBe(200);
      release();
      const answer = await first;
      expect(answer.status).toBe(409);
      expect(await answer.text()).toBe('This call attempt is no longer active');
      const room = replacedRoom(h, (await second.json()) as TokenResponse);
      await vi.waitFor(() => expect(h.lk.deleted).toContain(room));
    } finally {
      spy.mockRestore();
    }
  });

  it('deletes the room when the page left while the room was being set up', async () => {
    let release!: () => void;
    h.lk.createGate = new Promise((r) => (release = r));
    const create = vi.spyOn(h.lk, 'createRoom');
    const controller = new AbortController();
    const pending = fetch(`${h.base}/livekit/token?v=6&t=tok123&jev=0`, { method: 'POST', signal: controller.signal });
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(pending).rejects.toThrow();
    await settle();
    h.lk.createGate = null;
    release();
    // Nobody gets the token, so the room would otherwise wait for a caller until the join timeout.
    await vi.waitFor(() => expect(h.lk.deleted).toHaveLength(1));
    expect(h.lk.deleted).toEqual(h.lk.rooms);
  });

  it('teardown awaits the delete of a replaced room even if phone teardown rejects', async () => {
    let release!: () => void;
    h.lk.createGate = new Promise((r) => (release = r));
    const create = vi.spyOn(h.lk, 'createRoom');
    const first = post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    h.lk.createGate = null;
    const second = await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
    expect(second.status).toBe(200);
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((r) => (releaseDelete = r));
    const deleteRoom = h.lk.deleteRoom.bind(h.lk);
    h.lk.deleteRoom = async (room) => {
      await deleteGate;
      return deleteRoom(room);
    };
    release();
    await settle();
    vi.spyOn(h.adapter.phoneCalls, 'close').mockRejectedValueOnce(new Error('phone cleanup failed'));
    let tornDown = false;
    const teardown = h.adapter.teardown().then(() => (tornDown = true));
    await settle();
    expect(tornDown).toBe(false);
    releaseDelete();
    await teardown;
    expect((await first).status).toBe(409);
    expect(h.lk.deleted).toContain(replacedRoom(h, (await second.json()) as TokenResponse));
  });

  it('ends a call whose worker never opens its event stream after reporting the caller in', async () => {
    await h.stop();
    h = await startHarness(
      {},
      {
        workerStreamTimeoutMs: 100,
      },
    );
    expect((await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`)).status).toBe(200);
    const meta = h.lk.dispatches[0].metadata;
    const joined = await post(
      `${h.hostUrl}/webhook/voice-mode/livekit/agent/joined`,
      { callId: meta.callId },
      workerAuth(meta.callId),
    );
    expect(joined.status).toBe(200);
    await new Promise((r) => setTimeout(r, 250));
    expect(h.lk.deleted).toEqual([h.lk.rooms[0]]);
  });

  it('refuses a start over the daily minutes without ending the running call', async () => {
    await h.stop();
    h = await startHarness({ maxCallMsPerDay: 2 * MIN });
    const { worker } = await startCall(h);
    h.clock.now += 2 * MIN;
    expect((await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`)).status).toBe(429);
    await settle();
    expect(h.lk.deleted).toEqual([]);
    expect(worker.events.some((e) => e.type === 'end')).toBe(false);
    worker.close();
  });
});

describe('livekit on an auto-create server (LIVEKIT_AUTO_CREATE, LiveKit Cloud)', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await startHarness({}, { autoCreate: true, staleRoomChecksMs: [20, 80] });
  });
  afterEach(async () => {
    await h.stop();
  });

  const startAndEnd = async (): Promise<string> => {
    const res = await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
    expect(res.status).toBe(200);
    const { callId } = (await res.json()) as TokenResponse;
    const room = h.lk.dispatches.at(-1)!.room;
    expect((await post(`${h.base}/livekit/end?t=tok123`, { callId })).status).toBe(204);
    await vi.waitFor(() => expect(h.lk.deleted).toContain(room));
    return room;
  };

  it('dispatches the worker without CreateRoom; the dispatch opens the room', async () => {
    const res = await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as TokenResponse;
    expect(h.lk.rooms).toEqual([]);
    expect(h.lk.dispatches).toHaveLength(1);
    const room = h.lk.dispatches[0].room;
    expect(h.lk.open.has(room)).toBe(true);
    expect(jwtPayload(body.token).video).toMatchObject({ room, roomJoin: true });
  });

  it("deletes an ended call's room again when a late token opened it after the delete", async () => {
    const room = await startAndEnd();
    // The caller's token outlives the call: joining with it opens the room again, with no worker in it.
    h.lk.open.add(room);
    await vi.waitFor(() => expect(h.lk.deleted.filter((r) => r === room)).toHaveLength(2));
    expect(h.lk.open.has(room)).toBe(false);
    expect(h.lk.dispatches.filter((d) => d.room === room)).toHaveLength(1);
  });

  it("checks an ended call's room until past the token lifetime and leaves a gone room alone", async () => {
    const room = await startAndEnd();
    await vi.waitFor(() => expect(h.lk.listed.filter(([r]) => r === room)).toHaveLength(2));
    expect(h.lk.deleted.filter((r) => r === room)).toHaveLength(1);
  });

  it('deletes the room of a call that ended before its caller joined, if the token opens it later', async () => {
    await h.stop();
    h = await startHarness({}, { autoCreate: true, staleRoomChecksMs: [20, 80] });
    const res = await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
    expect(res.status).toBe(200);
    const room = h.lk.dispatches.at(-1)!.room;
    // A newer call on the line ends this one before its caller ever joined.
    expect((await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`)).status).toBe(200);
    await vi.waitFor(() => expect(h.lk.deleted).toContain(room));
    h.lk.open.add(room);
    await vi.waitFor(() => expect(h.lk.open.has(room)).toBe(false));
  });
});

describe('livekit call talking in the agent chat', () => {
  let h: Harness;
  afterEach(async () => {
    await h.stop();
  });

  /** The agent's chats; the line's /voice chat is the first of them unless `options` bind another. */
  const start = async (groups: Array<Partial<MessagingGroup>>, options?: Parameters<typeof fakeMirror>[1]) => {
    const fake = fakeMirror(groups, options ?? { bound: { group: { id: 'mg-0', ...groups[0] }, threadId: null } });
    h = await startHarness({ accessCheckIntervalMs: 60_000 }, { mirrorApi: fake.api });
    return fake;
  };

  /** What the delivery poll reports once the agent's message reached a chat. */
  const delivered = (platformId: string, text: string, threadId: string | null = null, agentGroupId = 'ag-andy') =>
    liveKitChatDelivered(
      {
        id: `out-${text.length}`,
        kind: 'chat',
        content: JSON.stringify({ text }),
        channelType: 'telegram',
        platformId,
        threadId,
      },
      agentGroupId,
    );

  it.each(['app', 'telegram', 'slack'])(
    'keeps emoji and adds structured voice markers only for %s app traffic',
    async (channelType) => {
      const { contents } = await start([
        { channel_type: channelType, instance: channelType, platform_id: 'test-chat' },
      ]);
      const { worker } = await startCall(h);
      await worker.utter('Book a table');
      await vi.waitFor(() => expect(contents).toHaveLength(1));
      expect(contents[0]).toEqual({
        text: '\u{1F399} Book a table',
        ...(channelType === 'app' ? { voice: 'caller' } : {}),
      });
      expect(
        liveKitChatPresentation(
          { id: 'out-1', kind: 'chat', channelType, platformId: 'test-chat', threadId: null, inReplyTo: null },
          { text: 'Booked.' },
          'ag-andy',
        ),
      ).toEqual({ text: '\u{1F50A} Booked.', ...(channelType === 'app' ? { voice: 'spoken' } : {}) });
      worker.close();
    },
  );

  it('routes each turn into the /voice chat as the line caller, posts the transcript and speaks the chat replies', async () => {
    const { posts } = await start([{ platform_id: 'telegram:100', name: 'HQ' }]);
    const { call, worker } = await startCall(h);
    expect(call.chat).toBe('HQ');
    const id = await worker.utter('Book a table for two');
    expect(h.events).toHaveLength(1);
    const event = h.events[0];
    expect(event).toMatchObject({
      channelType: 'telegram',
      instance: 'telegram',
      platformId: 'telegram:100',
      threadId: null,
      agentGroupId: 'ag-andy',
      message: { id: `livekit:${worker.meta.callId}:${id}`, kind: 'chat', isMention: true, isGroup: false },
    });
    expect(JSON.parse(event.message.content)).toEqual({
      text: turnMessageText('Book a table for two', CALL_CHAT_REPLY_NOTE),
      sender: 'Ethan',
      senderId: LINE,
      livekit: { callId: worker.meta.callId, utteranceId: id },
    });
    await vi.waitFor(() =>
      expect(posts).toEqual([{ instance: 'telegram', platformId: 'telegram:100', text: '🎙 Book a table for two' }]),
    );

    // The agent answers in the chat; the host speaks what reached it, and only there.
    delivered('telegram:100', 'Booked for **eight**.');
    delivered('telegram:200', 'Another chat.');
    delivered('telegram:100', 'Another agent.', null, 'ag-other');
    // Thinking is this agent's typing in the call chat; another agent's typing there is not.
    liveKitChatTyping({ channelType: 'telegram', platformId: 'telegram:100', threadId: null }, 'ag-other');
    await settle();
    expect(worker.events.some((e) => e.type === 'thinking')).toBe(false);
    liveKitChatTyping({ channelType: 'telegram', platformId: 'telegram:100', threadId: null }, 'ag-andy');
    await worker.waitFor((e) => e.type === 'thinking');
    expect(worker.events.some((e) => e.type === 'working')).toBe(false);
    // The runner picked up what reached the call chat: thinking, then working.
    liveKitChatTyping({ channelType: 'telegram', platformId: 'telegram:100', threadId: null }, 'ag-andy', true);
    await worker.waitFor((e) => e.type === 'working');
    await worker.waitFor((e) => e.type === 'reply');
    expect(worker.events.filter((e) => e.type === 'reply')).toEqual([
      { type: 'reply', text: 'Booked for **eight**.', turn: null },
    ]);
    // Nothing of the reply is posted by the voice host: the agent's own message is the chat's copy.
    await settle();
    expect(posts).toHaveLength(1);
    worker.close();
  });

  it('says which turn of the call a chat reply answers, and nothing for any other reply', async () => {
    await start([{ platform_id: 'telegram:100' }]);
    const { worker } = await startCall(h);
    const id = await worker.utter('Book a table');
    const reply = (text: string, inReplyTo: string | null) =>
      liveKitChatDelivered(
        {
          id: `out-${text.length}`,
          kind: 'chat',
          content: JSON.stringify({ text }),
          channelType: 'telegram',
          platformId: 'telegram:100',
          threadId: null,
          inReplyTo,
        },
        'ag-andy',
      );
    // In the session, the turn's id carries the agent's scope; delivery hands it over like that.
    reply('Booked.', `livekit:${worker.meta.callId}:${id}:ag-andy`);
    reply('The dentist called.', null);
    // An answer to a turn of another call is that call's: never spoken into this one.
    reply('About the last call.', 'livekit:another-call:1:ag-andy');
    reply('About what you typed.', 'tg-555:ag-andy');
    await worker.waitFor((e) => e.type === 'reply' && e.text === 'About what you typed.');
    expect(worker.events.filter((e) => e.type === 'reply')).toEqual([
      { type: 'reply', text: 'Booked.', turn: id },
      { type: 'reply', text: 'The dentist called.', turn: null },
      { type: 'reply', text: 'About what you typed.', turn: null },
    ]);
    worker.close();
  });

  describe('the chat copy of a reply the call speaks', () => {
    const SPEAKER = '\u{1F50A} ';
    /** What the delivery seam asks just before the adapter sends a message to a chat. */
    const present = (
      content: Record<string, unknown>,
      to: { platformId?: string; threadId?: string | null; inReplyTo?: string | null; kind?: string; id?: string } = {},
      agentGroupId = 'ag-andy',
    ) =>
      liveKitChatPresentation(
        {
          id: to.id ?? 'out-1',
          kind: to.kind ?? 'chat',
          channelType: 'telegram',
          platformId: to.platformId ?? 'telegram:100',
          threadId: to.threadId ?? null,
          inReplyTo: to.inReplyTo ?? null,
        },
        Object.freeze({ ...content }),
        agentGroupId,
      );

    it('shows the caller turn without the caller name, while the agent still gets it from the caller', async () => {
      const { posts } = await start([{ platform_id: 'telegram:100' }]);
      const { worker } = await startCall(h);
      await worker.utter('Book a table');
      await vi.waitFor(() => expect(posts).toHaveLength(1));
      expect(posts[0].text).toBe('\u{1F399} Book a table');
      expect(posts[0].text).not.toContain('Ethan');
      expect(JSON.parse(h.events[0].message.content)).toMatchObject({ sender: 'Ethan', senderId: LINE });
      worker.close();
    });

    it('marks a reply the live call speaks once, and keeps the stored, hooked and spoken text original', async () => {
      const { posts } = await start([{ platform_id: 'telegram:100' }]);
      expect(present({ text: 'Before any call.' })).toBeNull();
      const { worker } = await startCall(h);
      const id = await worker.utter('Book a table');
      const turn = `livekit:${worker.meta.callId}:${id}:ag-andy`;
      const original = { text: 'Booked for **eight**.', extra: 1 };
      const shown = present(original, { inReplyTo: turn });
      expect(shown).toEqual({ text: `${SPEAKER}Booked for **eight**.`, extra: 1 });
      expect(original.text).toBe('Booked for **eight**.');
      // Each attempt starts from the original, so a retry is marked once too; an icon the agent wrote stays.
      expect(present(original, { inReplyTo: turn })).toEqual(shown);
      expect(present({ text: `${SPEAKER}Loud.` })).toEqual({ text: `${SPEAKER}${SPEAKER}Loud.` });
      expect(present({ text: 'Unprompted.' })).toEqual({ text: `${SPEAKER}Unprompted.` });

      // The post-delivery tap gets the stored content: the call speaks it unmarked, once.
      liveKitChatDelivered(
        {
          id: 'out-1',
          kind: 'chat',
          content: JSON.stringify(original),
          channelType: 'telegram',
          platformId: 'telegram:100',
          threadId: null,
          inReplyTo: turn,
        },
        'ag-andy',
      );
      await worker.waitFor((e) => e.type === 'reply');
      await settle();
      expect(worker.events.filter((e) => e.type === 'reply')).toEqual([
        { type: 'reply', text: 'Booked for **eight**.', turn: id },
      ]);
      // Marking posts nothing of its own: the chat has only the caller turn.
      expect(posts).toHaveLength(1);
      worker.close();
    });

    it('marks nothing the call would not speak: other chats, threads, agents, calls, non-text', async () => {
      await start([{ platform_id: 'telegram:100' }]);
      const { worker } = await startCall(h);
      await settle();
      expect(present({ text: 'Another chat.' }, { platformId: 'telegram:200' })).toBeNull();
      expect(present({ text: 'Other thread.' }, { threadId: 'th-2' })).toBeNull();
      expect(present({ text: 'Another agent.' }, {}, 'ag-other')).toBeNull();
      expect(present({ text: 'Old call.' }, { inReplyTo: 'livekit:another-call:1:ag-andy' })).toBeNull();
      expect(present({ text: 'x', operation: 'edit', messageId: 'a' })).toBeNull();
      expect(present({ operation: 'reaction', messageId: 'a', emoji: 'ok' })).toBeNull();
      expect(present({ type: 'ask_question', text: 'pick' })).toBeNull();
      expect(present({ text: 'status' }, { id: 'hcmd-reply-1' })).toBeNull();
      expect(present({ text: 'x' }, { kind: 'system' })).toBeNull();
      expect(present({ text: '   ' })).toBeNull();
      expect(present({ files: ['a.png'] })).toBeNull();
      worker.close();
    });

    it('marks nothing once the call ended', async () => {
      await start([{ platform_id: 'telegram:100' }]);
      const { call, worker } = await startCall(h);
      await settle();
      expect(present({ text: 'Live.' })).toEqual({ text: `${SPEAKER}Live.` });
      expect((await post(`${h.base}/livekit/end?t=tok123`, { callId: call.callId })).status).toBe(204);
      await worker.streamClosed;
      expect(present({ text: 'After.' })).toBeNull();
    });

    it('neither marks nor speaks a reply to the call this one replaced', async () => {
      await start([{ platform_id: 'telegram:100' }]);
      const first = await startCall(h);
      const oldTurn = `livekit:${first.worker.meta.callId}:${await first.worker.utter('old question')}:ag-andy`;
      const second = await startCall(h);
      await settle();
      expect(present({ text: 'Stale answer.' }, { inReplyTo: oldTurn })).toBeNull();
      liveKitChatDelivered(
        {
          id: 'out-stale',
          kind: 'chat',
          content: JSON.stringify({ text: 'Stale answer.' }),
          channelType: 'telegram',
          platformId: 'telegram:100',
          threadId: null,
          inReplyTo: oldTurn,
        },
        'ag-andy',
      );
      // The new call still speaks and marks what is not tied to the old one.
      expect(present({ text: 'Fresh.' })).toEqual({ text: `${SPEAKER}Fresh.` });
      delivered('telegram:100', 'Fresh.');
      await second.worker.waitFor((e) => e.type === 'reply');
      await settle();
      expect(second.worker.events.filter((e) => e.type === 'reply')).toEqual([
        { type: 'reply', text: 'Fresh.', turn: null },
      ]);
      first.worker.close();
      second.worker.close();
    });

    it('marks a reply in the chat a mid-call /voice left while that chat is still spoken', async () => {
      const topic = { id: 'mg-topic', platform_id: 'telegram:-300:7', is_group: 1 };
      const fake = await start([{ platform_id: 'telegram:100' }, topic]);
      const { worker } = await startCall(h);
      await worker.utter('one');
      fake.state.bound = { group: topic, threadId: null };
      await worker.utter('two');
      expect(present({ text: 'Answer to one.' })).toEqual({ text: `${SPEAKER}Answer to one.` });
      expect(present({ text: 'Answer to two.' }, { platformId: 'telegram:-300:7' })).toEqual({
        text: `${SPEAKER}Answer to two.`,
      });
      worker.close();
    });
  });

  it('names an unnamed direct chat by its channel for the page header', async () => {
    await start([{ platform_id: 'telegram:100' }]);
    const { call } = await startCall(h);
    expect(call.chat).toBe('telegram DM');
  });

  it('talks in the thread /voice was run in, still as the line caller', async () => {
    const topic = { id: 'mg-topic', platform_id: 'telegram:-300:7', is_group: 1 };
    const { posts } = await start([{ platform_id: 'telegram:100' }, topic], {
      bound: { group: topic, threadId: 'th-1' },
    });
    const { worker } = await startCall(h);
    await worker.utter('hello');
    expect(h.events[0]).toMatchObject({ platformId: 'telegram:-300:7', threadId: 'th-1', message: { isGroup: true } });
    expect(JSON.parse(h.events[0].message.content)).toMatchObject({ sender: 'Ethan', senderId: LINE });
    await vi.waitFor(() =>
      expect(posts).toEqual([
        { instance: 'telegram', platformId: 'telegram:-300:7', threadId: 'th-1', text: '🎙 hello' },
      ]),
    );
    delivered('telegram:-300:7', 'In the thread.', 'th-1');
    delivered('telegram:-300:7', 'Other thread.', 'th-2');
    await worker.waitFor((e) => e.type === 'reply');
    await settle();
    expect(worker.events.filter((e) => e.type === 'reply')).toEqual([
      { type: 'reply', text: 'In the thread.', turn: null },
    ]);
    worker.close();
  });

  it('speaks agent messages to the call chat from the join, before the first turn', async () => {
    await start([{ platform_id: 'telegram:100' }]);
    const { worker } = await startCall(h);
    await settle();
    delivered('telegram:100', 'Your taxi is here.');
    await worker.waitFor((e) => e.type === 'reply' && e.text === 'Your taxi is here.');
    worker.close();
  });

  it("refuses a call whose /voice chat is no longer the agent's, whatever other chats it has", async () => {
    const gone = { id: 'mg-gone', platform_id: 'telegram:-9' };
    const denied = { id: 'mg-denied', platform_id: 'telegram:-8', denied_at: '2026-10-01T00:00:00Z' };
    const fake = await start([{ platform_id: 'telegram:100' }, denied]);
    for (const group of [gone, denied]) {
      fake.state.bound = { group, threadId: null };
      const refused = await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: 'no-chat' });
    }
    expect(h.lk.rooms).toEqual([]);
  });

  it('still speaks the answer in flight in the chat a mid-call /voice left, until that chat goes quiet for a turn', async () => {
    const topic = { id: 'mg-topic', platform_id: 'telegram:-300:7', is_group: 1 };
    const fake = await start([{ platform_id: 'telegram:100' }, topic]);
    const { worker } = await startCall(h);
    await worker.utter('one');
    expect(h.events[0].platformId).toBe('telegram:100');
    fake.state.bound = { group: topic, threadId: null };
    await worker.utter('two');
    expect(h.events[1].platformId).toBe('telegram:-300:7');
    delivered('telegram:100', 'Answer to one.');
    delivered('telegram:-300:7', 'Answer to two.');
    await worker.utter('three');
    // A whole turn without anything from the agent in the old chat: it is no longer spoken.
    await worker.utter('four');
    delivered('telegram:100', 'Unrelated, later.');
    delivered('telegram:-300:7', 'Answer to four.');
    await worker.waitFor((e) => e.type === 'reply' && e.text === 'Answer to four.');
    await settle();
    expect(worker.events.filter((e) => e.type === 'reply').map((e) => (e as { text: string }).text)).toEqual([
      'Answer to one.',
      'Answer to two.',
      'Answer to four.',
    ]);
    worker.close();
  });

  it('names why the call ended only after a chat move the page was still being told of', async () => {
    const topic = { id: 'mg-topic', platform_id: 'telegram:-300:7', is_group: 1, name: 'Ops' };
    const fake = await start([{ platform_id: 'telegram:100', name: 'HQ' }, topic]);
    const { worker } = await startCall(h);
    await worker.utter('one');
    let release!: () => void;
    const slowLabel = new Promise<void>((resolve) => (release = resolve));
    const setMetadata = h.lk.updateRoomMetadata.bind(h.lk);
    h.lk.updateRoomMetadata = async (room, metadata) => {
      if (!(JSON.parse(metadata) as { end?: string }).end) await slowLabel;
      return setMetadata(room, metadata);
    };
    fake.state.bound = { group: topic, threadId: null };
    await worker.utter('two');
    worker.close();
    await settle();
    expect(h.lk.roomMetadata).toEqual([]);
    release();
    await vi.waitFor(() => expect(h.lk.deleted).toEqual([h.lk.rooms[0]]));
    expect(h.lk.roomMetadata.map((m) => m.metadata)).toEqual([{ chat: 'Ops' }, { chat: 'Ops', end: 'worker_gone' }]);
  });

  it('tells the page when a mid-call /voice moves the call to another chat', async () => {
    const topic = { id: 'mg-topic', platform_id: 'telegram:-300:7', is_group: 1, name: 'Ops' };
    const fake = await start([{ platform_id: 'telegram:100', name: 'HQ' }, topic]);
    const { call, worker } = await startCall(h);
    expect(call.chat).toBe('HQ');
    await worker.utter('one');
    // The token reply named the first chat; nothing more is written while the call stays there.
    expect(h.lk.roomMetadata).toEqual([]);
    fake.state.bound = { group: topic, threadId: null };
    await worker.utter('two');
    expect(h.lk.roomMetadata).toEqual([{ room: h.lk.rooms[0], metadata: { chat: 'Ops' } }]);
    // The worker hears that the call has a chat once, not again for a move between chats.
    expect(worker.events.filter((e) => e.type === 'chat')).toEqual([{ type: 'chat', chat: true }]);
    worker.close();
  });

  it('posts the transcript of a turn only once the agent has it', async () => {
    const { posts } = await start([{ platform_id: 'telegram:100', name: 'HQ' }]);
    const { worker } = await startCall(h);
    h.routing.mode = 'drop';
    expect((await worker.post('utterance', { text: 'lost words' })).status).toBe(422);
    h.routing.mode = 'store';
    await worker.utter('kept words');
    await vi.waitFor(() =>
      expect(posts).toEqual([{ instance: 'telegram', platformId: 'telegram:100', text: '🎙 kept words' }]),
    );
    worker.close();
  });

  it('refuses a /voice line with no chat to talk in: a start before it counts or opens anything, a turn once the chat is gone', async () => {
    const topic = { id: 'mg-topic', platform_id: 'telegram:-300:7', is_group: 1 };
    const fake = fakeMirror([topic]);
    h = await startHarness(
      {
        accessCheckIntervalMs: 60_000,
        maxCallsPerHour: 1,
        lineForToken: async (token) => (token === 'tok123' ? LINE : null),
      },
      { mirrorApi: fake.api },
    );
    const refused = await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
    expect(refused.status).toBe(409);
    expect(refused.headers.get('content-type')).toContain('application/json');
    // The page names the cause by `error`, not by a status it shares with a replaced attempt.
    expect(await refused.json()).toEqual({
      error: 'no-chat',
      message: 'This voice line has no chat to talk in. Run /voice in a chat with the agent.',
    });
    expect(h.lk.rooms).toEqual([]);
    // The refusal used none of the hourly starts.
    fake.state.bound = { group: topic, threadId: null };
    const { worker } = await startCall(h);
    await worker.utter('one');
    expect(h.events).toHaveLength(1);
    fake.state.bound = undefined;
    const turn = await worker.post('utterance', { text: 'two' });
    expect(turn.status).toBe(409);
    expect(await turn.text()).toBe('The call has no chat to talk in');
    expect(h.events).toHaveLength(1);
    // A call with nowhere to talk is over, not refused turn after turn.
    expect(await worker.waitFor((e) => e.type === 'end')).toEqual({ type: 'end', reason: 'no chat to talk in' });
    await settle();
    expect(h.lk.deleted).toHaveLength(1);
    worker.close();
  });

  it('refuses a start whose chat lookup fails as having no chat, and logs the refusal without a made-up call id', async () => {
    const info = vi.spyOn(log, 'info');
    try {
      const fake = fakeMirror([]);
      fake.api.boundChat = async () => {
        throw new Error('db gone');
      };
      h = await startHarness(
        { lineForToken: async (token) => (token === 'tok123' ? LINE : null) },
        { mirrorApi: fake.api },
      );
      const refused = await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: 'no-chat' });
      expect(h.lk.rooms).toEqual([]);
      expect(info).toHaveBeenCalledWith('livekit-voice-mode: call refused: the line has no chat to talk in', {
        platformId: LINE,
      });
      expect(JSON.stringify(info.mock.calls)).not.toContain('starting');
    } finally {
      info.mockRestore();
    }
  });

  it('tells the worker when the call loses its chat, then ends the call', async () => {
    const topic = { id: 'mg-topic', platform_id: 'telegram:-300:7', is_group: 1 };
    const fake = await start([topic], {
      bound: { group: topic, threadId: null },
    });
    const { worker } = await startCall(h);
    await worker.utter('one');
    fake.state.bound = undefined;
    expect((await worker.post('utterance', { text: 'two' })).status).toBe(409);
    await worker.waitFor((e) => e.type === 'end');
    expect(worker.events.filter((e) => e.type === 'chat')).toEqual([
      { type: 'chat', chat: true },
      { type: 'chat', chat: false },
    ]);
    worker.close();
  });
});

describe('spoken text of a delivered message', () => {
  const msg = (content: unknown, extra: Partial<{ id: string; kind: string }> = {}) => ({
    id: 'm1',
    kind: 'chat',
    content: JSON.stringify(content),
    ...extra,
  });
  it('is the text of a plain chat message, and nothing for edits, reactions, cards or host command replies', () => {
    expect(spokenText(msg({ text: ' Hi. ' }))).toBe('Hi.');
    expect(spokenText(msg({ text: 'x', operation: 'edit', messageId: 'a' }))).toBeNull();
    expect(spokenText(msg({ operation: 'reaction', messageId: 'a', emoji: 'ok' }))).toBeNull();
    expect(spokenText(msg({ type: 'ask_question', text: 'pick' }))).toBeNull();
    expect(spokenText(msg({ text: 'status' }, { id: 'hcmd-reply-1' }))).toBeNull();
    expect(spokenText(msg({ text: 'x' }, { kind: 'system' }))).toBeNull();
    expect(spokenText({ id: 'm', kind: 'chat', content: 'not json' })).toBeNull();
  });
});

describe('turn message text', () => {
  it('marks the transcript as spoken and warns that everything sent to the chat is spoken', () => {
    expect(turnMessageText('Привіт', CALL_CHAT_REPLY_NOTE)).toBe(
      `<voice source="livekit">Привіт</voice>\n${CALL_CHAT_REPLY_NOTE}`,
    );
    expect(CALL_CHAT_REPLY_NOTE).toContain('every message you send to this chat is read aloud');
    expect(CALL_CHAT_REPLY_NOTE).not.toContain('separate written message');
  });

  it('asks for depth that matches the question, not a fixed short length, and keeps the spoken-output rules', () => {
    expect(CALL_CHAT_REPLY_NOTE).toContain(CALL_DEPTH_NOTE);
    expect(CALL_CHAT_REPLY_NOTE).not.toMatch(/few short/i);
    expect(CALL_CHAT_REPLY_NOTE).toContain('code, links, long lists');
    expect(CALL_DEPTH_NOTE).toContain('Match the depth to the question: brief for simple ones');
    expect(CALL_DEPTH_NOTE).toContain('take the time to think and verify, and give the full considered answer');
    expect(CALL_DEPTH_NOTE).toContain('Lead with the answer; for a long one, say how many points there are');
    expect(CALL_DEPTH_NOTE).toContain('No markdown, no links, no code blocks, numbers written as words.');
    expect(CALL_CHAT_REPLY_NOTE).toContain('for after the call instead of sending it now');
  });

  it('keeps the transcript as heard and tells the agent Russian spelling is Ukrainian, never to answer in Russian', () => {
    expect(turnMessageText('Привет.', CALL_CHAT_REPLY_NOTE)).toContain('<voice source="livekit">Привет.</voice>');
    expect(CALL_CHAT_REPLY_NOTE).toContain(CALL_LANGUAGE_NOTE);
    expect(CALL_LANGUAGE_NOTE).toContain('looks Russian is Ukrainian misspelled by speech recognition');
    expect(CALL_LANGUAGE_NOTE).toContain('answer in Ukrainian (in English if the caller spoke English)');
    expect(CALL_LANGUAGE_NOTE).toContain('never in Russian');
  });

  it("builds a call's note for any language note, word for word as the default note with it swapped in", () => {
    const note = callLanguageNote(['de-DE']);
    expect(callChatReplyNote(note)).toBe(CALL_CHAT_REPLY_NOTE.replace(CALL_LANGUAGE_NOTE, note));
    expect(callChatReplyNote(CALL_LANGUAGE_NOTE)).toBe(CALL_CHAT_REPLY_NOTE);
  });

  it('names configured languages other than the default, and Ukrainian spelling only where Ukrainian is listed', () => {
    expect(callLanguageNote(['uk-UA', 'en-US'])).toBe(CALL_LANGUAGE_NOTE);
    expect(callLanguageNote(['en-US', 'uk-UA'])).toBe(
      'The caller speaks en-US, uk-UA; answer in the language they spoke. A transcript that looks Russian is ' +
        'Ukrainian misspelled by speech recognition; answer in Ukrainian, never Russian.',
    );
    expect(callLanguageNote(['de-DE'])).toBe('The caller speaks de-DE; answer in the language they spoke.');
  });
});

describe('parseLiveKitUtteranceId', () => {
  it('reads the call and turn of a caller turn id, and nothing else', () => {
    expect(parseLiveKitUtteranceId('livekit:c-1:3')).toEqual({ callId: 'c-1', utteranceId: '3' });
    expect(parseLiveKitUtteranceId('livekit:c-1:3:ag-other')).toBeNull();
    expect(parseLiveKitUtteranceId('livekit:c-1')).toBeNull();
    expect(parseLiveKitUtteranceId('tg-1')).toBeNull();
  });
});

describe('meetings: the /meet call kind on the call core', () => {
  const MEET = 'https://meet.google.com/abc-defg-hij';
  let h: Harness;
  let chat: ReturnType<typeof fakeMirror>;
  let bots: { joined: Array<Parameters<RecallMeetBridge['join']>[0]>; left: string[]; fail: boolean };

  beforeEach(async () => {
    bots = { joined: [], left: [], fail: false };
    const meetBridge: RecallMeetBridge = {
      join: async (options) => {
        bots.joined.push(options);
        if (bots.fail) throw new Error('recall down');
        return { botId: `bot-${bots.joined.length}` };
      },
      leave: async (botId) => void bots.left.push(botId),
    };
    chat = fakeMirror([{ platform_id: 'telegram:100' }], {
      bound: { group: { id: 'mg-0', platform_id: 'telegram:100' }, threadId: null },
    });
    h = await startHarness({ accessCheckIntervalMs: 50, meetBridge }, { mirrorApi: chat.api });
  });
  afterEach(async () => {
    await h.stop();
  });

  /** Starts a meeting on the line and attaches its worker, the bridge page in the room. */
  async function startMeeting(): Promise<FakeWorker> {
    expect(await h.adapter.meetings!.start(LINE, MEET, { pauseSends: false, jev: false })).toEqual({ ok: true });
    const worker = await attachWorker(h, h.lk.dispatches.at(-1)!.metadata);
    expect((await worker.post('joined')).status).toBe(200);
    return worker;
  }

  it('is off without a Recall client', async () => {
    const off = await startHarness({});
    try {
      expect(off.adapter.meetings).toBeNull();
    } finally {
      await off.stop();
    }
  });

  it("opens a meet room whose caller is the bridge page, with the meeting's caps, and sends the bot there", async () => {
    expect(await h.adapter.meetings!.start(LINE, MEET, { pauseSends: false, jev: false })).toEqual({ ok: true });
    const [room] = h.lk.rooms;
    expect(room).toMatch(/^meet-0123456789ab-[0-9a-f]{12}$/);
    expect(h.lk.roomOptions).toEqual([{ name: room, emptyTimeout: 600, departureTimeout: 10, maxParticipants: 3 }]);
    expect(h.lk.dispatches.at(-1)!.metadata).toMatchObject({
      callerIdentity: `meet-bridge-${room}`,
      meeting: { pauseSends: false },
      joinTimeoutMs: 10 * MIN,
      maxDurationMs: MEETING_MAX_DURATION_MS,
    });
    expect(h.lk.dispatches.at(-1)!.metadata).not.toHaveProperty('jev');
    expect(bots.joined).toEqual([{ meetingUrl: MEET, botName: 'Andy', roomName: room }]);
  });

  it("binds the meeting's chat only once the call is admitted, and refuses a call whose bind fails", async () => {
    const binds: string[] = [];
    await h.stop();
    h = await startHarness(
      { maxCallsPerHour: 1, meetBridge: { join: async () => ({ botId: 'b' }), leave: async () => {} } },
      { mirrorApi: chat.api },
    );
    const bind = (ok: boolean) => async () => (binds.push(String(ok)), ok);
    expect(await h.adapter.meetings!.start(LINE, MEET, { pauseSends: false, jev: false }, bind(false))).toEqual({
      ok: false,
      error: 'no-line',
    });
    expect(h.lk.rooms).toEqual([]);
    const limited = await h.adapter.meetings!.start(LINE, MEET, { pauseSends: false, jev: false }, bind(true));
    expect(limited).toMatchObject({ ok: false, error: 'limit' });
    expect(binds).toEqual(['false']);
  });

  it('tells the worker a `pause` meeting sends on the pause', async () => {
    expect(await h.adapter.meetings!.start(LINE, MEET, { pauseSends: true, jev: false })).toEqual({ ok: true });
    expect(h.lk.dispatches.at(-1)!.metadata.meeting).toEqual({ pauseSends: true });
  });

  it('routes meeting turns as guest turns with the meeting note, and says in the chat when it joined', async () => {
    const worker = await startMeeting();
    await vi.waitFor(() => expect(chat.posts.map((p) => p.text)).toContain('\u{1F4DE} Andy is in the meeting.'));
    await worker.utter('what is two plus two');
    const content = h.inbound.at(-1)!.content as Record<string, unknown>;
    expect(content).toMatchObject({ sender: 'Meeting' });
    expect(content).not.toHaveProperty('senderId');
    expect(content.text).toContain('<voice source="livekit">what is two plus two</voice>');
    expect(content.text).toContain('Spoken in a live Google Meet you joined as a voice participant;');
    expect(content.text).not.toContain('present:');
    expect(content.text).toContain('keep it brief and conversational, lead with the answer. No markdown');
    expect(content.text).not.toContain('Match the depth to the question');
    expect(content.text).toContain(CALL_LANGUAGE_NOTE);
  });

  it('/meet leave ends the call and sends the bot away, once', async () => {
    await startMeeting();
    expect(h.adapter.meetings!.leave(LINE)).toBe(true);
    await vi.waitFor(() => expect(bots.left).toEqual(['bot-1']));
    await vi.waitFor(() => expect(h.lk.deleted).toEqual(h.lk.rooms));
    await vi.waitFor(() =>
      expect(chat.posts.map((p) => p.text)).toContain('\u{1F4DE} Left the meeting (left by /meet leave).'),
    );
    expect(h.adapter.meetings!.leave(LINE)).toBe(false);
  });

  it('ends the call when the bot cannot be created', async () => {
    bots.fail = true;
    expect(await h.adapter.meetings!.start(LINE, MEET, { pauseSends: false, jev: false })).toEqual({
      ok: false,
      error: 'bot',
    });
    await vi.waitFor(() => expect(h.lk.deleted).toEqual(h.lk.rooms));
    expect(h.adapter.meetings!.leave(LINE)).toBe(false);
  });

  it('a call on the line ends the meeting, and its bot leaves', async () => {
    await startMeeting();
    await startCall(h);
    await vi.waitFor(() => expect(bots.left).toEqual(['bot-1']));
    expect(h.adapter.meetings!.leave(LINE)).toBe(false);
  });

  it('teardown waits on a bot that will not leave only so long', async () => {
    const stuck = await startHarness(
      {
        meetBridge: { join: async () => ({ botId: 'bot-stuck' }), leave: () => new Promise<void>(() => {}) },
      },
      { mirrorApi: chat.api, endHookTimeoutMs: 50 },
    );
    expect(await stuck.adapter.meetings!.start(LINE, MEET, { pauseSends: false, jev: false })).toEqual({ ok: true });
    const started = Date.now();
    await stuck.stop();
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("/meet <link> jev: the loop on each participant's own audio", () => {
  const MEET = 'https://meet.google.com/abc-defg-hij';
  let h: Harness;
  let bots: Array<Parameters<RecallMeetBridge['join']>[0]>;
  /** What the bot create does before it answers; Recall may stream events by then. */
  let beforeCreate: (options: Parameters<RecallMeetBridge['join']>[0]) => Promise<void>;
  let seen: CallEvent[];
  const sockets: WebSocket[] = [];
  /** The participants' fake VADs and transcriptions, in the order their pipelines opened. */
  let vads: Array<{ onSpeech(speaking: boolean, position: number): void; pushed: number; closed: boolean }>;
  let stts: Array<{ options: TranscriberOptions; final: string; closed: boolean }>;
  let policies: CallPolicy[];

  /** A final utterance is a turn; a reply is spoken. */
  const meetCore: CallCore<null> = {
    initial: (policy) => (policies.push(policy), null),
    reduce: (state, event) => (seen.push(event), state),
    decide: (_state, event): Command[] => {
      if (event.kind === 'utterance' && event.final) {
        return [{ kind: 'turn', key: event.uttId, message: event.text, note: `WINDOW [${event.speaker.name}]` }];
      }
      return event.kind === 'reply'
        ? [{ kind: 'speak', replyId: event.replyId, turnId: event.turnId, text: event.text }]
        : [];
    },
  };

  beforeEach(async () => {
    seen = [];
    bots = [];
    vads = [];
    stts = [];
    policies = [];
    beforeCreate = async () => undefined;
    const chat = fakeMirror([{ platform_id: 'telegram:100' }], {
      bound: { group: { id: 'mg-0', platform_id: 'telegram:100' }, threadId: null },
    });
    const meetBridge: RecallMeetBridge = {
      join: async (options) => {
        bots.push(options);
        await beforeCreate(options);
        return { botId: `bot-${bots.length}` };
      },
      leave: async () => undefined,
    };
    h = await startHarness(
      {
        accessCheckIntervalMs: 60_000,
        meetBridge,
        providerKeys: { gemini: 'gemini-test-key' },
        meetAudio: {
          detectors: async () => (events) => {
            const vad = { onSpeech: events.onSpeech, pushed: 0, closed: false };
            vads.push(vad);
            return { push: (pcm) => void (vad.pushed += pcm.length), close: () => void (vad.closed = true) };
          },
          transcriber: (options) => {
            const stt = { options, final: '', closed: false };
            stts.push(stt);
            return {
              prepare: async () => true,
              begin: () => undefined,
              push: () => undefined,
              end: async () => ({ final: stt.final, interim: '', finals: 1, failed: false, finalizeMs: 0 }),
              close: () => void (stt.closed = true),
            };
          },
        },
      },
      {
        mirrorApi: chat.api,
        wakeName: 'Dan',
        jevDuck: true,
        jev: { core: meetCore, judge: async () => ({ verdict: null, ms: 0 }) },
      },
    );
  });
  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    await h.stop();
  });

  const ALEX = { id: 100, name: 'Alex', is_host: true, platform: 'google_meet', extra_data: {}, email: null };
  const BOT = { ...ALEX, id: 300, name: 'Andy', is_host: false };
  const recordingStart = Date.now() - 60_000;
  const envelope = (event: string, data: Record<string, unknown>) => ({
    event,
    data: { data, realtime_endpoint: { id: 're-1', metadata: {} }, bot: { id: 'bot-1', metadata: {} } },
  });
  const stamp = (relative: number) => ({
    absolute: new Date(recordingStart + relative * 1000).toISOString(),
    relative,
  });
  const frame = (p: typeof ALEX, relative: number) =>
    envelope('audio_separate_raw.data', {
      buffer: Buffer.from(new Int16Array(320).fill(500).buffer).toString('base64'),
      timestamp: stamp(relative),
      participant: p,
    });
  const chatLine = (p: typeof ALEX, text: string) =>
    envelope('participant_events.chat_message', {
      participant: p,
      timestamp: stamp(0.5),
      data: { text, to: 'everyone' },
    });

  const connect = (url: string) =>
    new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(url);
      sockets.push(ws);
      ws.once('open', () => resolve(ws));
      ws.once('unexpected-response', (_req, res) => reject(new Error(`refused with ${res.statusCode}`)));
      ws.once('error', reject);
    });

  async function startJevMeeting(): Promise<{ worker: FakeWorker; recall: WebSocket; url: string }> {
    expect(await h.adapter.meetings!.start(LINE, MEET, { pauseSends: false, jev: true })).toEqual({ ok: true });
    const url = bots.at(-1)!.participantAudio!.websocketUrl;
    const recall = await connect(url);
    const worker = await attachWorker(h, h.lk.dispatches.at(-1)!.metadata);
    expect((await worker.post('joined')).status).toBe(200);
    return { worker, recall, url };
  }

  it('forwards human joins and leaves to the core, excluding the bot', async () => {
    const { recall } = await startJevMeeting();
    for (const participant of [ALEX, BOT]) {
      recall.send(JSON.stringify(envelope('participant_events.join', { participant, timestamp: stamp(0) })));
      recall.send(JSON.stringify(envelope('participant_events.leave', { participant, timestamp: stamp(1) })));
    }
    recall.send(JSON.stringify(chatLine(ALEX, 'done')));
    await vi.waitFor(() => expect(seen.some((event) => event.kind === 'chat')).toBe(true));
    expect(seen.filter((event) => event.kind === 'presence')).toEqual([
      { kind: 'presence', speaker: { id: '100', name: 'Alex' }, joined: true, at: recordingStart },
      { kind: 'presence', speaker: { id: '100', name: 'Alex' }, joined: false, at: recordingStart + 1000 },
    ]);
  });

  /** Alex says `text`: their frames open a pipeline, and its VAD and transcription hear it. */
  async function alexSays(recall: WebSocket, text: string, interim = text) {
    recall.send(JSON.stringify(frame(ALEX, 1)));
    await vi.waitFor(() => expect(vads.length).toBeGreaterThan(0));
    const vad = vads.at(-1)!;
    const stt = stts.at(-1)!;
    vad.onSpeech(true, 0);
    stt.options.onInterim(interim);
    stt.final = text;
    vad.onSpeech(false, 320);
  }

  const turnEvent = (key: string) =>
    vi.waitFor(() => {
      const hit = seen.find((e) => (e.kind === 'turn' || e.kind === 'turn_failed') && e.key === key);
      if (!hit) throw new Error(`no turn event for ${key}`);
      return hit;
    });

  it("runs the jev loop for the meeting: jev and the meeting in the job, the participants' audio endpoint on the bot create", async () => {
    expect(await h.adapter.meetings!.start(LINE, MEET, { pauseSends: false, jev: true })).toEqual({ ok: true });
    const meta = h.lk.dispatches.at(-1)!.metadata;
    expect(meta).not.toHaveProperty('jevDuck');
    expect(meta).not.toHaveProperty('jevOverlapVerdict');
    expect(meta).not.toHaveProperty('jevSpeechGate');
    expect(meta).toMatchObject({ jev: true, meeting: { pauseSends: false } });
    // The meeting's people call it by the wake phrase's name; the line's agent name is an alias, and the bot keeps it.
    expect(policies).toEqual([
      expect.objectContaining({ kind: 'meet', agentName: 'Dan', agentAliases: ['Andy', 'Енді'] }),
    ]);
    expect(bots).toHaveLength(1);
    const { participantAudio, ...rest } = bots[0];
    expect(rest).toEqual({ meetingUrl: MEET, botName: 'Andy', roomName: h.lk.rooms[0] });
    expect(participantAudio?.websocketUrl).toMatch(
      new RegExp(`^ws://127\\.0\\.0\\.1:\\d+/voice/recall/${meta.callId}/\\?token=[A-Za-z0-9_-]{43}$`),
    );
  });

  it('takes the Recall socket before the bot create answers, its events only once the call is live', async () => {
    let recall: WebSocket | undefined;
    const info = vi.spyOn(log, 'info');
    beforeCreate = async ({ participantAudio }) => {
      recall = await connect(participantAudio!.websocketUrl);
      // The chat line is logged once handled; the frame before it was handled by then too.
      recall.send(JSON.stringify(frame(ALEX, 1)));
      recall.send(JSON.stringify(chatLine(ALEX, 'before the caller joined')));
      await vi.waitFor(() =>
        expect(info).toHaveBeenCalledWith(
          'meet-jev recall: event',
          expect.objectContaining({ event: 'participant_events.chat_message' }),
        ),
      );
    };
    try {
      expect(await h.adapter.meetings!.start(LINE, MEET, { pauseSends: false, jev: true })).toEqual({ ok: true });
    } finally {
      info.mockRestore();
    }
    expect(seen).toEqual([]);
    // Nor is anything transcribed before the call is live.
    expect(vads).toHaveLength(0);
    const worker = await attachWorker(h, h.lk.dispatches.at(-1)!.metadata);
    expect((await worker.post('joined')).status).toBe(200);
    recall!.send(JSON.stringify(chatLine(ALEX, 'hello all')));
    await vi.waitFor(() => expect(seen.filter((e) => e.kind === 'chat')).toHaveLength(1));
    expect(seen.find((e) => e.kind === 'chat')).toMatchObject({
      speaker: { id: '100', name: 'Alex' },
      text: 'hello all',
    });
  });

  it("transcribes each participant with the call's speech settings, never the bot; a wake is a guest turn with the meeting note", async () => {
    const { worker, recall } = await startJevMeeting();
    recall.send(JSON.stringify(frame(BOT, 0.5)));
    await worker.post('jev', {
      events: [
        { type: 'speech', on: true, at: Date.now() },
        { type: 'utterance', uttId: 'w1', text: 'the worker heard this', final: true, at: Date.now() },
      ],
    });
    await alexSays(recall, 'Andy, what is two plus two?', 'Andy, what is');
    const turn = await turnEvent('100-0');
    expect(turn).toMatchObject({ kind: 'turn', turnId: '1' });
    expect(vads).toHaveLength(1);
    expect(stts[0].options).toMatchObject({
      apiKey: 'gemini-test-key',
      model: worker.meta.sttModel,
      languageCodes: worker.meta.languages,
    });
    expect(seen.map((e) => e.kind)).toEqual(['speech', 'utterance', 'speech', 'utterance', 'turn']);
    expect(seen.filter((e) => 'speaker' in e).every((e) => 'speaker' in e && e.speaker.name === 'Alex')).toBe(true);
    const content = h.inbound.at(-1)!.content as Record<string, unknown>;
    expect(content).toMatchObject({ sender: 'Meeting' });
    expect(content).not.toHaveProperty('senderId');
    const text = content.text as string;
    expect(text.startsWith('<voice source="livekit">Andy, what is two plus two?</voice>\n')).toBe(true);
    expect(text).toContain('Spoken in a live Google Meet you joined as a voice participant;');
    expect(text).toContain('read aloud into the meeting word for word unless the conversation has moved on');
    expect(text).not.toContain('every message you send to this chat is read aloud');
    expect(text).toContain('WINDOW [Alex]');
    expect(text).toContain(CALL_LANGUAGE_NOTE);
    worker.close();
  });

  it("tells the worker a participant's words came only while the agent's line plays", async () => {
    const { worker, recall } = await startJevMeeting();
    const words = () => worker.events.filter((e) => e.type === 'words').length;
    await alexSays(recall, 'so anyway');
    await vi.waitFor(() => expect(seen.filter((e) => e.kind === 'utterance')).toHaveLength(2));
    await worker.post('jev', { events: [{ type: 'playback', replyId: 'r1', state: 'started', at: Date.now() }] });
    await alexSays(recall, 'wait, Andy');
    await worker.waitFor((e) => e.type === 'words');
    await worker.post('jev', { events: [{ type: 'playback', replyId: 'r1', state: 'completed', at: Date.now() }] });
    await alexSays(recall, 'never mind');
    await vi.waitFor(() => expect(seen.filter((e) => e.kind === 'utterance')).toHaveLength(6));
    await settle();
    expect(words()).toBe(1);
    worker.close();
  });

  it("closes the call's Recall endpoint and its participants' pipelines when the meeting ends", async () => {
    const { worker, recall, url } = await startJevMeeting();
    recall.send(JSON.stringify(frame(ALEX, 1)));
    await vi.waitFor(() => expect(vads).toHaveLength(1));
    const closed = new Promise<number>((resolve) => recall.once('close', resolve));
    expect(h.adapter.meetings!.leave(LINE)).toBe(true);
    expect(await closed).toBe(1000);
    expect(vads[0].closed && stts[0].closed).toBe(true);
    await expect(connect(url)).rejects.toThrow('refused with 401');
    worker.close();
  });
});

describe('/voice jev on the call core', () => {
  let h: Harness;
  let chat: ReturnType<typeof fakeMirror>;
  /** Every event the loop's core was fed, in order. */
  let seen: CallEvent[];

  /**
   * A core for the host seams only: a final utterance is a turn (`stop` stops playback instead; one
   * starting `instead:` supersedes `u1`); a reply is spoken, shown (`show: ...`) or dropped (`[silent]`).
   */
  const hostCore: CallCore<null> = {
    initial: () => null,
    reduce: (state, event) => {
      seen.push(event);
      return state;
    },
    decide: (_state, event): Command[] => {
      if (event.kind === 'utterance' && event.final) {
        if (event.text === 'stop') return [{ kind: 'stop_playback' }];
        const supersedes = event.text.startsWith('instead:') ? { supersedes: 'u1' } : {};
        return [
          { kind: 'turn', key: event.uttId, message: event.text, note: `WINDOW [Ethan] ${event.text}`, ...supersedes },
        ];
      }
      if (event.kind !== 'reply') return [];
      if (event.text === '[silent]') return [{ kind: 'drop', replyId: event.replyId }];
      if (event.text.startsWith('show:')) return [{ kind: 'show', replyId: event.replyId, text: event.text }];
      return [{ kind: 'speak', replyId: event.replyId, turnId: event.turnId, text: event.text }];
    },
  };

  beforeEach(async () => {
    seen = [];
    chat = fakeMirror([{ platform_id: 'telegram:100' }], {
      bound: { group: { id: 'mg-0', platform_id: 'telegram:100' }, threadId: null },
    });
    h = await startHarness(
      { accessCheckIntervalMs: 60_000 },
      { mirrorApi: chat.api, jev: { core: hostCore, judge: async () => ({ verdict: null, ms: 0 }) } },
    );
  });
  afterEach(async () => {
    await h.stop();
  });

  const startJevCall = async (): Promise<FakeWorker> => {
    const res = await post(`${h.base}/livekit/token?v=6&t=tok123&jev=1`);
    expect(res.status).toBe(200);
    const worker = await attachWorker(h, h.lk.dispatches.at(-1)!.metadata);
    expect((await worker.post('joined')).status).toBe(200);
    return worker;
  };

  const final = (uttId: string, text: string) => ({ type: 'utterance', uttId, text, final: true, at: Date.now() });

  /** The agent's message reached the call chat, answering the call's turn `utteranceId` (or none). */
  const delivered = (worker: FakeWorker, text: string, utteranceId?: string) =>
    liveKitChatDelivered(
      {
        id: `out-${text}`,
        kind: 'chat',
        content: JSON.stringify({ text }),
        channelType: 'telegram',
        platformId: 'telegram:100',
        threadId: null,
        ...(utteranceId ? { inReplyTo: `livekit:${worker.meta.callId}:${utteranceId}:ag-andy` } : {}),
      },
      'ag-andy',
    );

  const turnEvent = (key: string) =>
    vi.waitFor(() => {
      const hit = seen.find((e) => (e.kind === 'turn' || e.kind === 'turn_failed') && e.key === key);
      if (!hit) throw new Error(`no turn event for ${key}`);
      return hit;
    });

  it('marks app jobs for the settings handshake and leaves browser jobs unmarked', async () => {
    expect((await h.adapter.startAppCall(LINE, h.base, true, async () => true)).ok).toBe(true);
    expect(h.lk.dispatches.at(-1)!.metadata).toMatchObject({ jev: true, confirmPlayout: true, appCall: true });
    const page = await startJevCall();
    expect(page.meta.appCall).toBeUndefined();
    page.close();
  });

  it('runs jev by default; jev=0 makes a plain call, which has none in its job', async () => {
    const plain = await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`);
    expect(plain.status).toBe(200);
    expect(h.lk.dispatches.at(-1)!.metadata).not.toHaveProperty('jev');
    const worker = await startJevCall();
    expect(worker.meta.jev).toBe(true);
    expect(worker.meta).not.toHaveProperty('jevDuck');
    expect(worker.meta.jevOverlapVerdict).toBe(true);
    expect(worker.meta.jevSpeechGate).toBe(true);
    worker.close();
    expect((await post(`${h.base}/livekit/token?v=6&t=tok123`)).status).toBe(200);
    expect(h.lk.dispatches.at(-1)!.metadata).toMatchObject({ jev: true });
  });

  it('sets ducking in the dispatched job only for enabled Jev voice calls', async () => {
    await h.stop();
    h = await startHarness(
      { accessCheckIntervalMs: 60_000 },
      { mirrorApi: chat.api, jevDuck: true, jevOverlapVerdict: false, jevSpeechGate: false },
    );
    expect((await post(`${h.base}/livekit/token?v=6&t=tok123&jev=0`)).status).toBe(200);
    expect(h.lk.dispatches.at(-1)!.metadata).not.toHaveProperty('jevDuck');
    const worker = await startJevCall();
    expect(worker.meta.jevDuck).toBe(true);
    expect(worker.meta).not.toHaveProperty('jevOverlapVerdict');
    expect(worker.meta).not.toHaveProperty('jevSpeechGate');
    worker.close();
  });

  it.each([
    [undefined, false, undefined],
    [true, true, 'Dan, book it, scratch that.'],
  ] as const)(
    'asks Jev about spoken commands on a voice call only with jevCommands (%s): %s',
    async (jevCommands, commands, discardLine) => {
      await h.stop();
      const judge = vi.fn(async (..._args: unknown[]) => ({ verdict: null, ms: 0 }));
      h = await startHarness(
        { accessCheckIntervalMs: 60_000 },
        { mirrorApi: chat.api, ...(jevCommands ? { jevCommands } : {}), jev: { judge } },
      );
      const worker = await startJevCall();
      await worker.post('jev', { events: [final('u1', 'Dan, book it, scratch that.')] });
      await vi.waitFor(() => expect(judge).toHaveBeenCalled());
      expect(judge.mock.calls[0][1]).toMatchObject({ commands });
      expect((judge.mock.calls[0][1] as { discardLine?: string }).discardLine).toBe(discardLine);
      worker.close();
    },
  );

  it('starts a plain call for jev=1 on a host without the Jev key', async () => {
    jevKey.value = '';
    try {
      expect((await post(`${h.base}/livekit/token?v=6&t=tok123&jev=1`)).status).toBe(200);
      expect(h.lk.dispatches.at(-1)!.metadata).not.toHaveProperty('jev');
    } finally {
      jevKey.value = 'jev-test-key';
    }
  });

  it('waits out a slow route for a jev turn: one stored after the route timeout is a turn, not a failure', async () => {
    await h.stop();
    h = await startHarness(
      { accessCheckIntervalMs: 60_000 },
      {
        mirrorApi: chat.api,
        routeTimeoutMs: 100,
        jev: { core: hostCore, judge: async () => ({ verdict: null, ms: 0 }) },
      },
    );
    const worker = await startJevCall();
    h.routing.mode = 'hang';
    await worker.post('jev', { events: [final('u1', 'Dan, a slow one?')] });
    await vi.waitFor(() => expect(h.routing.hung).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(seen.some((e) => e.kind === 'turn' || e.kind === 'turn_failed')).toBe(false);
    h.routing.hung[0](true);
    expect(await turnEvent('u1')).toMatchObject({ kind: 'turn', turnId: '1' });
    worker.close();
  });

  it('stops waiting for a jev turn being routed once a newer one supersedes it', async () => {
    const worker = await startJevCall();
    h.routing.mode = 'hang';
    await worker.post('jev', { events: [final('u1', 'Dan, first?')] });
    await vi.waitFor(() => expect(h.routing.hung).toHaveLength(1));
    await worker.post('jev', { events: [final('u2', 'instead: Dan, second?')] });
    expect(await turnEvent('u1')).toMatchObject({ kind: 'turn_failed', reason: 'superseded' });
    await vi.waitFor(() => expect(h.routing.hung).toHaveLength(2));
    h.routing.hung[1](true);
    expect(await turnEvent('u2')).toMatchObject({ kind: 'turn', turnId: '2' });
    h.routing.hung[0](true);
    worker.close();
  });

  it('turns a wake into a turn: the trigger is the message and what the chat shows, the window is in the note', async () => {
    const worker = await startJevCall();
    const res = await worker.post('jev', {
      events: [{ type: 'speech', on: true, at: Date.now() }, final('u1', 'Dan, what is on tomorrow?')],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: 2, dropped: 0 });
    const turn = await turnEvent('u1');
    expect(turn).toMatchObject({ kind: 'turn', turnId: '1' });
    expect(seen[0]).toMatchObject({ kind: 'speech', speaker: { id: 'caller', name: 'Ethan' }, on: true });
    const msg = h.inbound[0];
    expect(msg.id).toBe(`livekit:${worker.meta.callId}:1`);
    const text = (msg.content as { text: string }).text;
    expect(text.startsWith('<voice source="livekit">Dan, what is on tomorrow?</voice>\n')).toBe(true);
    expect(text).toContain('WINDOW [Ethan] Dan, what is on tomorrow?');
    expect(text).not.toContain('every message you send to this chat is read aloud');
    await vi.waitFor(() => expect(chat.posts.map((p) => p.text)).toContain('\u{1F399} Dan, what is on tomorrow?'));
    expect(chat.posts.some((p) => p.text.includes('WINDOW'))).toBe(false);
    worker.close();
  });

  it('speaks only what the loop says: speak pushes a reply with its id, show and drop push nothing, stop pushes stop', async () => {
    const worker = await startJevCall();
    await worker.post('jev', { events: [final('u1', 'Dan, the weather?')] });
    await turnEvent('u1');
    delivered(worker, 'show: an old answer', '1');
    delivered(worker, '[silent]', '1');
    delivered(worker, 'Sunny all day.', '1');
    delivered(worker, 'Unprompted note.');
    await worker.waitFor((e) => e.type === 'reply' && e.text === 'Unprompted note.');
    expect(worker.events.filter((e) => e.type === 'reply')).toEqual([
      { type: 'reply', text: 'Sunny all day.', turn: '1', replyId: 'r3' },
      { type: 'reply', text: 'Unprompted note.', turn: null, replyId: 'r4' },
    ]);
    expect(seen.filter((e) => e.kind === 'reply').map((e) => e.kind === 'reply' && [e.replyId, e.turnId])).toEqual([
      ['r1', '1'],
      ['r2', '1'],
      ['r3', '1'],
      ['r4', null],
    ]);
    await worker.post('jev', { events: [final('u2', 'stop')] });
    await worker.waitFor((e) => e.type === 'stop');
    worker.close();
  });

  it('feeds playback reports to the loop; the agent lines are not heard at push time', async () => {
    const worker = await startJevCall();
    await worker.post('jev', { events: [final('u1', 'Dan?')] });
    await turnEvent('u1');
    delivered(worker, 'Yes?', '1');
    await worker.waitFor((e) => e.type === 'reply');
    const res = await worker.post('jev', {
      events: [
        { type: 'playback', replyId: 'r1', state: 'started', at: Date.now() },
        { type: 'playback', replyId: 'r1', state: 'cut_off', delivered: 'Ye', at: Date.now() },
      ],
    });
    expect(await res.json()).toEqual({ accepted: 2, dropped: 0 });
    expect(seen.filter((e) => e.kind === 'playback')).toEqual([
      { kind: 'playback', replyId: 'r1', state: 'started', at: expect.any(Number) },
      { kind: 'playback', replyId: 'r1', state: 'cut_off', delivered: 'Ye', at: expect.any(Number) },
    ]);
    worker.close();
  });

  it("sends a jev voice call the agent's thinking ticks but no working, and does not mark its chat copies as spoken", async () => {
    const worker = await startJevCall();
    liveKitChatTyping({ channelType: 'telegram', platformId: 'telegram:100', threadId: null }, 'ag-andy', true);
    const presented = liveKitChatPresentation(
      { id: 'out-1', kind: 'chat', channelType: 'telegram', platformId: 'telegram:100', threadId: null } as never,
      { text: 'Hello' },
      'ag-andy',
    );
    expect(presented).toBeNull();
    await settle();
    // The worker holds its typing sound on the tick; the loop, not the tick, decides what is spoken.
    expect(worker.events.filter((e) => e.type === 'thinking' || e.type === 'working')).toEqual([{ type: 'thinking' }]);
    worker.close();
  });

  it('takes agent/jev only from the call worker, bounded, and only on a jev call', async () => {
    const worker = await startJevCall();
    const jevUrl = `${h.hostUrl}/webhook/voice-mode/livekit/agent/jev`;
    const events = [final('u1', 'hi')];
    expect((await post(jevUrl, { callId: worker.meta.callId, events })).status).toBe(409);
    expect(
      (await post(jevUrl, { callId: worker.meta.callId, events }, { Authorization: 'Bearer nope-nope-nope' })).status,
    ).toBe(409);
    expect((await post(jevUrl, { callId: 'other', events }, workerAuth(worker.meta.callId))).status).toBe(409);
    expect((await worker.post('jev', { events: 'hi' })).status).toBe(400);
    const tooMany = Array.from({ length: MAX_JEV_EVENTS_PER_POST + 1 }, () => ({ type: 'speech', on: true, at: 1 }));
    expect((await worker.post('jev', { events: tooMany })).status).toBe(400);
    const mixed = await worker.post('jev', { events: [{ type: 'speech', on: true, at: 1 }, { type: 'nope' }] });
    expect(await mixed.json()).toEqual({ accepted: 1, dropped: 1 });
    // The worker's turn route is closed on a jev call: turns come from the loop only.
    expect((await worker.post('utterance', { text: 'hello' })).status).toBe(409);
    expect(seen.filter((e) => e.kind === 'utterance')).toEqual([]);
    // A body over the bound is refused unread: the host drops the connection mid-body, so the client sees
    // a 400 or a reset, on a connection of its own; nothing of it reaches the loop.
    const huge = JSON.stringify({
      callId: worker.meta.callId,
      // Two UTF-8 bytes a character: twice the bound.
      events: Array.from({ length: MAX_JEV_EVENTS_PER_POST }, (_, i) =>
        final(`u${i}`, 'я'.repeat(MAX_JEV_POST_BYTES / MAX_JEV_EVENTS_PER_POST)),
      ),
    });
    const outcome = await new Promise<number | 'reset' | undefined>((resolve) => {
      const req = http.request(
        jevUrl,
        { method: 'POST', agent: false, headers: workerAuth(worker.meta.callId) },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', () => resolve('reset'));
      req.end(huge);
    });
    expect([400, 'reset']).toContain(outcome);
    await settle();
    expect(seen.filter((e) => e.kind === 'utterance')).toEqual([]);
    worker.close();
  });

  it('refuses agent/jev on a call that is not a jev call', async () => {
    const { worker } = await startCall(h);
    const res = await worker.post('jev', { events: [final('u1', 'hi')] });
    expect(res.status).toBe(409);
    expect(await res.text()).toBe('Not a jev call');
    worker.close();
  });

  it('holds a jev turn to the call limits and access, as a worker turn', async () => {
    const worker = await startJevCall();
    const batch = Array.from({ length: MAX_UTTERANCES_PER_MINUTE + 1 }, (_, i) => final(`u${i}`, `q${i}`));
    await worker.post('jev', { events: batch });
    expect(await turnEvent(`u${MAX_UTTERANCES_PER_MINUTE}`)).toMatchObject({
      kind: 'turn_failed',
      reason: 'Too many utterances this minute',
    });
    expect(seen.filter((e) => e.kind === 'turn')).toHaveLength(MAX_UTTERANCES_PER_MINUTE);
    h.clock.now += MIN;
    h.access.enabled = false;
    // A caller who lost access gets no turn in: the check ends the call, and the loop with it.
    await worker.post('jev', { events: [final('late', 'still there?')] });
    await worker.waitFor((e) => e.type === 'end');
    expect(h.events).toHaveLength(MAX_UTTERANCES_PER_MINUTE);
    expect(seen.some((e) => 'key' in e && e.key === 'late')).toBe(false);
    worker.close();
  });

  it('ends the loop with the call', async () => {
    const worker = await startJevCall();
    expect((await worker.post('ended', { reason: 'caller left' })).status).toBe(204);
    expect((await worker.post('jev', { events: [final('u1', 'hi')] })).status).toBe(409);
    expect(seen).toEqual([]);
    worker.close();
  });
});

describe('/voice jev with the real core', () => {
  let h: Harness;
  let chat: ReturnType<typeof fakeMirror>;
  /** Every state Jev was asked about; it answers `answer` with confidence. */
  let asked: JevState[];

  beforeEach(async () => {
    asked = [];
    chat = fakeMirror([{ platform_id: 'telegram:100' }], {
      bound: { group: { id: 'mg-0', platform_id: 'telegram:100' }, threadId: null },
    });
    const judge = async (state: JevState) => {
      asked.push(state);
      return {
        verdict: {
          action: 'answer' as const,
          probabilities: { answer: 0.9, stay_silent: 0.1, stop: 0, continue: 0 },
          confidence: 0.8,
        },
        ms: 5,
      };
    };
    h = await startHarness({ accessCheckIntervalMs: 60_000 }, { mirrorApi: chat.api, jev: { judge } });
  });
  afterEach(async () => {
    await h.stop();
  });

  it('routes three utterances as one explicit turn and mirrors unfinished words on hangup', async () => {
    expect((await post(`${h.base}/livekit/token?v=6&t=tok123&jev=1`)).status).toBe(200);
    const worker = await attachWorker(h, h.lk.dispatches.at(-1)!.metadata);
    await worker.post('joined');
    const final = (uttId: string, text: string) => ({ type: 'utterance', uttId, text, final: true, at: Date.now() });
    const mode = (on: boolean) => ({ type: 'listen', on, at: Date.now() });
    await worker.post('jev', { events: [mode(true), final('a', 'First.'), final('b', 'Second?')] });
    expect(h.inbound).toHaveLength(0);
    await worker.post('jev', { events: [final('c', 'Third, прийом.')] });
    await vi.waitFor(() => expect(chat.posts.map((p) => p.text)).toEqual(['🎙 First. Second? Third']));
    expect((h.inbound[0].content as { text: string }).text).not.toContain('прийом');
    await worker.post('jev', { events: [final('d', 'Another thought'), mode(false), mode(false)] });
    await vi.waitFor(() => expect(chat.posts[1]?.text).toBe('🎙 Another thought'));
    await worker.post('jev', { events: [mode(true), final('e', 'Unfinished'), final('f', 'thought.')] });
    await worker.post('ended', { reason: 'caller left' });
    await vi.waitFor(() => expect(chat.posts[2]?.text).toBe('🎙 Unfinished thought.'));
    expect(h.inbound).toHaveLength(2);
    expect(asked).toEqual([]);
    worker.close();
  });

  it.each([true, false])(
    'delivers a corrected final in the original app thread during hangup grace, marker=%s',
    async (marker) => {
      const group = { id: 'mg-0', channel_type: 'app', instance: 'app', platform_id: 'room' };
      chat.state.bound = { group, threadId: 'call-thread' };
      expect((await post(`${h.base}/livekit/token?v=6&t=tok123&jev=1`)).status).toBe(200);
      const worker = await attachWorker(h, h.lk.dispatches.at(-1)!.metadata);
      await worker.post('joined');
      const utt = (text: string, final: boolean) => ({ type: 'utterance', uttId: 'a', text, final, at: Date.now() });
      await worker.post('jev', { events: [{ type: 'listen', on: true, at: Date.now() }, utt('The early', false)] });
      expect((await post(`${h.base}/livekit/end?t=tok123`, { callId: worker.meta.callId })).status).toBe(204);
      expect(
        (
          await worker.post('jev', {
            events: [utt(marker ? 'The corrected words, zulu.' : 'The corrected words', true)],
          })
        ).status,
      ).toBe(200);
      await worker.post('ended', { reason: 'caller left' });
      await vi.waitFor(() =>
        expect(chat.posts).toEqual([
          { instance: 'app', platformId: 'room', threadId: 'call-thread', text: '🎙 The corrected words' },
        ]),
      );
      expect(chat.contents[0].voice).toBe('caller');
      expect(h.inbound).toHaveLength(marker ? 1 : 0);
      expect(asked).toEqual([]);
      worker.close();
    },
  );

  it.each(['duration', 'daily', 'restart', 'shutdown', 'replacement', 'redial', 'revoked'])(
    'finishes the old draft on %s with access rechecked',
    async (reason) => {
      await h.stop();
      h = await startHarness(
        {
          accessCheckIntervalMs: reason === 'revoked' ? 100 : 60_000,
          ...(reason === 'duration' ? { maxCallDurationMs: 250 } : {}),
          ...(reason === 'daily' ? { maxCallMsPerDay: 250 } : {}),
        },
        { mirrorApi: chat.api, hangupGraceMs: 1000 },
      );
      await post(`${h.base}/livekit/token?v=6&t=tok123&jev=1`);
      const worker = await attachWorker(h, h.lk.dispatches.at(-1)!.metadata);
      await worker.post('joined');
      const utt = (text: string, final: boolean) => ({ type: 'utterance', uttId: 'a', text, final, at: Date.now() });
      await worker.post('jev', { events: [{ type: 'listen', on: true, at: Date.now() }, utt('Early', false)] });
      if (reason === 'redial') await post(`${h.base}/livekit/end?t=tok123`, { callId: worker.meta.callId });
      if (reason === 'replacement' || reason === 'redial') await post(`${h.base}/livekit/token?v=6&t=tok123&jev=1`);
      if (reason === 'revoked') h.access.enabled = false;
      const shutdown = reason === 'shutdown' ? h.adapter.teardown() : undefined;
      if (reason !== 'restart') await worker.streamClosed;
      const final = await worker.post('jev', { events: [utt('Corrected draft', true)] });
      expect(final.status).toBe(reason === 'revoked' ? 409 : 200);
      await worker.post('ended', { reason, restart: reason === 'restart' });
      await shutdown;
      if (reason === 'revoked') expect(chat.posts).toEqual([]);
      else await vi.waitFor(() => expect(chat.posts.map((p) => p.text)).toEqual(['🎙 Corrected draft']));
      expect(h.inbound).toHaveLength(0);
      worker.close();
    },
  );

  it('saves a release as the caller when teardown stops routing during the hangup grace', async () => {
    await h.stop();
    h = await startHarness({ accessCheckIntervalMs: 60_000 }, { mirrorApi: chat.api, hangupGraceMs: 1000 });
    await post(`${h.base}/livekit/token?v=6&t=tok123&jev=1`);
    const worker = await attachWorker(h, h.lk.dispatches.at(-1)!.metadata);
    await worker.post('joined');
    const utt = (text: string, final: boolean) => ({ type: 'utterance', uttId: 'a', text, final, at: Date.now() });
    await worker.post('jev', { events: [{ type: 'listen', on: true, at: Date.now() }, utt('Book', false)] });
    expect((await post(`${h.base}/livekit/end?t=tok123`, { callId: worker.meta.callId })).status).toBe(204);
    const shutdown = h.adapter.teardown();
    expect((await worker.post('jev', { events: [utt('Book a table, zulu.', true)] })).status).toBe(200);
    await worker.post('ended', { reason: 'caller left' });
    await shutdown;
    await vi.waitFor(() => expect(chat.posts.map((p) => p.text)).toEqual(['🎙 Book a table']));
    expect(h.inbound).toHaveLength(0);
    worker.close();
  });

  it('finishes routing a release when both hangup and worker end cross its chat lookup', async () => {
    await post(`${h.base}/livekit/token?v=6&t=tok123&jev=1`);
    const worker = await attachWorker(h, h.lk.dispatches.at(-1)!.metadata);
    await worker.post('joined');
    const lookup = chat.api.boundChat;
    let resume!: () => void;
    const held = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let started!: () => void;
    const looking = new Promise<void>((resolve) => {
      started = resolve;
    });
    chat.api.boundChat = async (id) => {
      started();
      await held;
      return lookup(id);
    };
    await worker.post('jev', {
      events: [
        { type: 'listen', on: true, at: Date.now() },
        { type: 'utterance', uttId: 'a', text: 'Deliver, zulu.', final: true, at: Date.now() },
      ],
    });
    await looking;
    await post(`${h.base}/livekit/end?t=tok123`, { callId: worker.meta.callId });
    await worker.post('ended');
    expect(h.inbound).toHaveLength(0);
    resume();
    await vi.waitFor(() => expect(chat.posts.map((p) => p.text)).toEqual(['🎙 Deliver']));
    expect(h.inbound).toHaveLength(1);
    worker.close();
  });

  it('passes the spoken send words through metadata, recognition and delivery', async () => {
    await post(`${h.base}/livekit/token?v=6&t=tok123&jev=1`);
    const meta = h.lk.dispatches.at(-1)!.metadata;
    expect(meta.overWords).toEqual(['zulu', 'copy', 'copy that', 'прийом']);
    const worker = await attachWorker(h, meta);
    await worker.post('joined');
    const utt = (id: string, text: string) => ({ type: 'utterance', uttId: id, text, final: true, at: Date.now() });
    await worker.post('jev', {
      events: [{ type: 'listen', on: true, at: Date.now() }, utt('a', 'Come over'), utt('b', 'send me a copy')],
    });
    expect(h.inbound).toHaveLength(0);
    await worker.post('jev', { events: [utt('c', 'Now, copy that.')] });
    await vi.waitFor(() => expect(chat.posts.map((p) => p.text)).toEqual(['🎙 Come over send me a copy Now']));
    await worker.post('ended');
    worker.close();
  });

  it('plays an older-tagged reply as the latest stored turn using its production time', async () => {
    expect((await post(`${h.base}/livekit/token?v=6&t=tok123&jev=1`)).status).toBe(200);
    const worker = await attachWorker(h, h.lk.dispatches.at(-1)!.metadata);
    expect((await worker.post('joined')).status).toBe(200);
    const t = h.clock.now;
    const say = async (uttId: string, text: string) =>
      worker.post('jev', { events: [{ type: 'utterance', uttId, text, final: true, at: h.clock.now }] });
    await say('long', 'Andy, tell me about the routes.');
    await vi.waitFor(() => expect(chat.posts).toHaveLength(1));
    h.clock.now += 2400;
    await say('more', 'Які ще є варіанти?');
    await vi.waitFor(() => expect(chat.posts).toHaveLength(2));
    h.clock.now = t + 6500;
    const deliver = (id: string, text: string, writtenAt: number) =>
      liveKitChatDelivered(
        {
          id,
          kind: 'chat',
          content: JSON.stringify({ text }),
          timestamp: new Date(writtenAt).toISOString(),
          channelType: 'telegram',
          platformId: 'telegram:100',
          threadId: null,
          inReplyTo: `${h.inbound[0].id}:ag-andy`,
        },
        'ag-andy',
        'sess-andy',
      );
    deliver('delayed', 'Earlier answer.', t + 2000);
    deliver('current', 'Take the train.', t + 6500);
    expect(await worker.waitFor((e) => e.type === 'reply')).toMatchObject({ text: 'Take the train.', turn: '2' });
    h.clock.now += 1000;
    await say('next', 'How long does it take?');
    await vi.waitFor(() => expect(h.inbound).toHaveLength(3));
    expect((h.inbound[2].content as { text: string }).text).toContain('Earlier answer. [shown, not spoken]');
    worker.close();
  });

  it('judges the vocative, speaks the answer, takes the playback into the window, and judges the next words', async () => {
    expect((await post(`${h.base}/livekit/token?v=6&t=tok123&jev=1`)).status).toBe(200);
    const worker = await attachWorker(h, h.lk.dispatches.at(-1)!.metadata);
    expect((await worker.post('joined')).status).toBe(200);
    const at = () => Date.now();
    await worker.post('jev', {
      events: [
        { type: 'speech', on: true, at: at() },
        { type: 'utterance', uttId: 'u1', text: 'Andy, what time is it?', final: true, at: at() },
        { type: 'speech', on: false, at: at() },
      ],
    });
    await vi.waitFor(() => expect(h.inbound).toHaveLength(1));
    const text = (h.inbound[0].content as { text: string }).text;
    expect(text.startsWith('<voice source="livekit">Andy, what time is it?</voice>\n')).toBe(true);
    expect(text).toContain('You are on a live voice call');
    await vi.waitFor(() => expect(chat.posts.map((p) => p.text)).toEqual(['\u{1F399} Andy, what time is it?']));
    expect(asked).toHaveLength(1);
    expect(asked[0].facts.addressed_by_name).toBe(true);

    liveKitChatDelivered(
      {
        id: 'out-1',
        kind: 'chat',
        content: JSON.stringify({ text: 'It is nine.' }),
        channelType: 'telegram',
        platformId: 'telegram:100',
        threadId: null,
        inReplyTo: `${h.inbound[0].id}:ag-andy`,
      },
      'ag-andy',
    );
    const spoken = await worker.waitFor((e) => e.type === 'reply');
    expect(spoken).toEqual({ type: 'reply', text: 'It is nine.', turn: '1', replyId: 'r1' });
    await worker.post('jev', { events: [{ type: 'play_ready', replyId: 'r1', requestId: 'q1', at: at() }] });
    expect(await worker.waitFor((e) => e.type === 'allow_play')).toEqual({
      type: 'allow_play',
      replyId: 'r1',
      requestId: 'q1',
    });
    await worker.post('jev', {
      events: [
        { type: 'playback', replyId: 'r1', state: 'started', at: at() },
        { type: 'playback', replyId: 'r1', state: 'completed', at: at() },
        // The worker's order: its final lands after its VAD end, and differs from the partial.
        { type: 'speech', on: true, at: at() },
        { type: 'utterance', uttId: 'u2', text: 'and tomorrow', final: false, at: at() },
        { type: 'speech', on: false, at: at() },
        { type: 'utterance', uttId: 'u2', text: 'And tomorrow?', final: true, at: at() },
      ],
    });
    await vi.waitFor(() => expect(h.inbound).toHaveLength(2));
    await settle();
    expect(h.inbound).toHaveLength(2);
    expect(asked).toHaveLength(2);
    expect(asked[1].window).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: 'It is nine.', agent: true }),
        expect.objectContaining({ speaker: 'Ethan', text: 'And tomorrow?' }),
      ]),
    );
    expect((h.inbound[1].content as { text: string }).text).toContain('<voice source="livekit">And tomorrow?</voice>');
    worker.close();
  });
});
