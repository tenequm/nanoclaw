import { createServer, IncomingMessage, ServerResponse, type Server } from 'node:http';
import { Socket, type AddressInfo } from 'node:net';
import { once } from 'node:events';
import { generateKeyPairSync, randomBytes, sign, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { initDb, closeDb, getDb } from '../../db/connection.js';
import { createAgentGroup } from '../../db/agent-groups.js';
import { dispatch } from '../../cli/dispatch.js';
import '../../cli/resources/peers.js';
import { runMigrations } from '../../db/migrations/index.js';
import { canonicalSigningText, bodySHA256 } from '../app/contract.js';
import { parseCidrs } from '../../modules/device-auth/gate.js';
import { dispatchPeer } from './index.js';
import { closeStreams, currentStream, openStream } from './stream.js';
import { enrollMachine, PEER_SIGNATURE_SCHEMES, revokeMachine } from './store.js';
import * as env from '../../env.js';
import { eventHead, sweepPeers } from './lifecycle.js';
import type {
  HelloResponse,
  SessionRegisterResponse,
  SendResponse,
  HelloRequest,
  PeerEvent,
  SendRequest,
  SessionRegisterRequest,
} from './types.js';

const policy = {
  trustedProxies: parseCidrs('172.18.0.2/32', 'test'),
  allowedClients: parseCidrs('100.64.0.0/10', 'test'),
};
let server: Server, base: string, dir: string, dbFile: string;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'nanoclaw-a2-peer-routes-'));
  dbFile = join(dir, 'test.db');
  await runMigrations(await initDb(dbFile));
  server = createServer((req, res) => void dispatchPeer(req, res, policy));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
});
afterEach(async () => {
  closeStreams();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeDb();
  rmSync(dir, { recursive: true, force: true });
});
const hello: HelloRequest = {
  instance: randomBytes(16).toString('base64url'),
  resumeEpoch: null,
  takeover: false,
  amesh: { version: '0.1.0', os: 'test', arch: 'test' },
  claudeCode: { nativeCheck: 'ok', versions: [], peerProtocol: 1 },
  capabilities: ['receipts'],
};
async function machine(name: string) {
  const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const id = await enrollMachine(name, keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'));
  function header(
    method: string,
    path: string,
    body = '',
    ts = Math.floor(Date.now() / 1000),
    { scheme, prefix }: { scheme: string; prefix: string } = PEER_SIGNATURE_SCHEMES[0],
  ) {
    const nonce = randomBytes(16).toString('base64url'),
      bodyHash = bodySHA256(body);
    const text = canonicalSigningText({ method, target: path, protocol: 1, ts, nonce, bodyHash, deviceId: id }, prefix);
    const signature = sign('sha256', Buffer.from(text), keys.privateKey).toString('base64url');
    return [scheme + ' v=1', 'p=1', 'd=' + id, 't=' + ts, 'n=' + nonce, 'bh=' + bodyHash, 's=' + signature].join(',');
  }
  function call(method: string, path: string, data?: unknown) {
    const body = data === undefined ? undefined : JSON.stringify(data);
    return fetch(base + path, {
      method,
      body,
      headers: { authorization: header(method, path, body) },
      signal: AbortSignal.timeout(4000),
    });
  }
  const init = await call('POST', '/peer/hello', hello);
  expect(init.status).toBe(200);
  const epoch = ((await init.json()) as HelloResponse).epoch;
  const key = '42-1234abcd';
  function putSession(session: string, extra: Partial<SessionRegisterRequest> = {}) {
    const body: SessionRegisterRequest = {
      epoch,
      name: 'review',
      nameSource: 'user',
      sessionId: 'test',
      project: 'test',
      status: 'idle',
      entrypoint: 'test',
      claudeCode: 'test',
      startedAt: 0,
      ...extra,
    };
    return call('PUT', '/peer/sessions/' + session, body);
  }
  async function register(session = key) {
    const result = await putSession(session);
    expect(result.status).toBe(200);
    return ((await result.json()) as SessionRegisterResponse).session.address;
  }
  function send(to: SendRequest['to'], session = key): SendRequest {
    return {
      epoch,
      id: randomUUID(),
      from: { session },
      to,
      text: 'test message',
      origin: 'unknown',
      fromMode: 'prompting',
      hopChain: [],
      notifyWhenIdle: false,
      failureNotice: false,
    };
  }
  async function replay(after = 0) {
    const response = await call('GET', '/peer/events?after=' + after + '&epoch=' + epoch);
    expect(response.status).toBe(200);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    async function through(kind: string) {
      const events: PeerEvent[] = [];
      for (;;) {
        const index = buffer.indexOf('\n\n');
        if (index < 0) {
          const { value, done } = await reader.read();
          if (done) throw new Error('Peer stream ended early');
          buffer += value;
          continue;
        }
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const data = block.split('\n').find((line) => line.startsWith('data: '));
        if (!data) continue;
        const event: PeerEvent = JSON.parse(data.slice(6));
        events.push(event);
        if (event.kind === kind) return events;
      }
    }
    return { through, close: () => reader.cancel() };
  }
  return { id, call, header, key, epoch, putSession, register, send, replay };
}

it('renames an open endpoint on live streams and reconnect while preserving queued messages and hops', async () => {
  const sender = await machine('sender');
  const observer = await machine('observer');
  const remote = await sender.register();
  const id = 'worker';
  await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: new Date().toISOString() });
  const mesh = (command: string, address: string) =>
    dispatch({ id: 'test', command, args: { id, address } }, { caller: 'host' });
  expect(await mesh('mesh-add', remote)).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining('Invalid mesh address') },
  });
  expect(await mesh('mesh-add', 'lead')).toMatchObject({ ok: true });
  expect(await mesh('mesh-update', remote)).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining('Invalid mesh address') },
  });
  const send = async (to: SendRequest['to']) => {
    const response = await sender.call('POST', '/peer/messages', sender.send(to));
    expect(response.status).toBe(200);
    return ((await response.json()) as SendResponse).message;
  };
  const first = await send({ address: 'lead' });
  const queue = () => getDb().all('SELECT * FROM peer_inbound ORDER BY id');
  const queued = await queue();
  expect(queued).toHaveLength(1);
  const conversation = () => getDb().all('SELECT * FROM peer_conversations');
  const before = await conversation();
  expect(before).toMatchObject([{ hops: 1 }]);
  const stream = await sender.replay(await eventHead());
  const watching = await observer.replay(await eventHead());
  const endpoint = (address: string) => ({
    kind: 'endpoint',
    id: first.endpoint.id,
    state: 'open',
    peer: { address, kind: 'agent' },
    name: address,
    sessions: [sender.key],
  });
  expect(await stream.through('synchronized')).toContainEqual(expect.objectContaining(endpoint('lead')));
  await watching.through('synchronized');
  expect(await mesh('mesh-update', 'coordinator')).toMatchObject({ ok: true });
  expect(await queue()).toEqual(queued);
  expect(await conversation()).toEqual(before);
  expect(await stream.through('endpoint')).toContainEqual(expect.objectContaining(endpoint('coordinator')));
  for (const connection of [stream, watching]) {
    expect((await connection.through('status')).at(-1)).toMatchObject({ listed: false, peer: { address: 'lead' } });
    expect((await connection.through('status')).at(-1)).toMatchObject({
      listed: true,
      peer: { address: 'coordinator' },
    });
    await connection.close();
  }
  const reconnect = await sender.replay(await eventHead());
  expect((await reconnect.through('synchronized')).filter((e) => e.kind === 'endpoint')).toMatchObject([
    endpoint('coordinator'),
  ]);
  await reconnect.close();
  expect(await send({ endpoint: first.endpoint.id })).toMatchObject({
    hop: { count: 2 },
    endpoint: { id: first.endpoint.id, peer: 'coordinator' },
  });
  expect(await send({ address: 'coordinator' })).toMatchObject({
    hop: { count: 3 },
    endpoint: { id: first.endpoint.id },
  });
});

it('routes between two enrolled machines and authorizes a reply only from the addressed session', async () => {
  const a = await machine('one'),
    b = await machine('two');
  await a.register();
  const address = await b.register();
  const unrelated = '43-1234abcd';
  expect(await b.register(unrelated)).toBe('review-2@test:two');
  const message = a.send({ address });
  expect((await a.call('POST', '/peer/messages', message)).status).toBe(200);
  const stream = await b.replay();
  const events = await stream.through('synchronized');
  expect(events.map((e) => e.kind).slice(0, 3)).toEqual(['endpoint', 'endpoint', 'message']);
  const incoming = events.find((e) => e.kind === 'message')!;
  expect(incoming).toMatchObject({ session: b.key, id: message.id, fromMode: 'prompting', hop: { count: 1 } });
  const reply = b.send({ endpoint: incoming.endpoint.id });
  const outsider = await b.call('POST', '/peer/messages', { ...reply, from: { session: unrelated } });
  expect(outsider.status).toBe(403);
  expect(await outsider.json()).toMatchObject({ error: 'not_a_party' });
  expect((await b.call('POST', '/peer/messages', reply)).status).toBe(200);
  const back = await a.replay();
  const response = (await back.through('synchronized')).find((e) => e.kind === 'message');
  expect(response).toMatchObject({ session: a.key, id: reply.id, hop: { count: 2 } });
  const idle = await b.call('POST', '/peer/reports', {
    epoch: b.epoch,
    reports: [{ kind: 'idle', id: message.id, session: b.key, at: Date.now() }],
  });
  expect(idle.status).toBe(200);
  expect(await getDb().get("SELECT seq FROM peer_events WHERE kind='idle'")).toBeUndefined();
  const duplicate = await b.call('POST', '/peer/messages', reply);
  expect(duplicate.status).toBe(200);
  const staleRetry = await b.call('POST', '/peer/messages', { ...reply, epoch: b.epoch + 9 });
  expect(staleRetry.status).toBe(200);
  expect(await staleRetry.json()).toMatchObject({ message: { id: reply.id } });
  expect(await (await b.call('POST', '/peer/messages', { ...reply, text: 'changed' })).json()).toMatchObject({
    error: 'id_conflict',
  });
  expect((await getDb().get<{ n: number }>('SELECT count(*) AS n FROM peer_messages'))!.n).toBe(2);
  await back.close();
  await stream.close();
});

it('refuses unsigned, stale, mismatched body, replay across restart and revoked requests; revocation ends the stream', async () => {
  const a = await machine('one'),
    path = '/peer/peers';
  expect((await fetch(base + path)).status).toBe(401);
  const signed = async (h: string) => fetch(base + path, { headers: { authorization: h } });
  const stale = await signed(a.header('GET', path, '', Math.floor(Date.now() / 1000) - 121));
  expect(await stale.json()).toMatchObject({ error: 'stale_timestamp' });
  const header = a.header('GET', path);
  expect((await signed(header)).status).toBe(200);
  await closeDb();
  await runMigrations(await initDb(dbFile));
  expect(await (await signed(header)).json()).toMatchObject({ error: 'replayed' });
  const bad = await fetch(base + '/peer/heartbeat', {
    method: 'POST',
    headers: { authorization: a.header('POST', '/peer/heartbeat', '{}') },
    body: '{ }',
  });
  expect(await bad.json()).toMatchObject({ error: 'bad_body' });
  const s = await a.replay();
  await s.through('synchronized');
  await revokeMachine(a.id);
  expect((await s.through('revoked')).at(-1)).toMatchObject({ kind: 'revoked', machine: a.id });
  expect(await (await a.call('GET', path)).json()).toMatchObject({ error: 'machine_revoked' });
  await s.close();
});

it('refuses LAN and container requests directly and through the voice proxy', async () => {
  for (const [ip, forwarded] of [
    ['192.168.1.4', '100.64.1.2'],
    ['172.17.0.3', '100.64.1.2'],
    ['172.18.0.2', '100.64.1.2, 172.18.0.1'],
    ['172.18.0.2', '192.168.1.4'],
  ]) {
    const socket = new Socket();
    Object.defineProperty(socket, 'remoteAddress', { value: ip });
    const req = new IncomingMessage(socket);
    req.url = '/peer/hello';
    req.method = 'GET';
    req.headers['x-forwarded-for'] = forwarded;
    const res = new ServerResponse(req);
    await dispatchPeer(req, res, policy);
    expect(res.statusCode).toBe(403);
    socket.destroy();
  }
});

it('fences epochs, rejects future cursors, expires offline messages and omits them during replay', async () => {
  const a = await machine('one'),
    b = await machine('two');
  await a.register();
  const address = await b.register();
  const before = await b.replay();
  await before.through('synchronized');
  const otherInstance = { ...hello, instance: randomBytes(16).toString('base64url') };
  expect(await (await b.call('POST', '/peer/hello', otherInstance)).json()).toMatchObject({ error: 'machine_in_use' });
  const takeover = await (await b.call('POST', '/peer/hello', { ...otherInstance, takeover: true })).json();
  expect(takeover).toMatchObject({ epoch: 2 });
  expect((await before.through('superseded')).at(-1)).toMatchObject({ epoch: 1, by: 2 });
  await before.close();
  expect(await (await b.call('POST', '/peer/heartbeat', { epoch: 1, cursor: 0, sessions: [] })).json()).toMatchObject({
    error: 'superseded',
  });
  expect(await (await b.call('GET', '/peer/events?after=999&epoch=2')).json()).toMatchObject({ error: 'bad_cursor' });
  await getDb().run('UPDATE peer_machines SET last_seen_at=0 WHERE id=?', b.id);
  await sweepPeers();
  const message = a.send({ address });
  const result = (await (await a.call('POST', '/peer/messages', message)).json()) as SendResponse;
  expect(result.message.to.status).toBe('offline');
  await sweepPeers(result.message.expiresAt + 1);
  const sender = await a.replay();
  expect(await sender.through('synchronized')).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: 'delivery', id: message.id, state: 'dropped', reason: 'queue_expired' }),
    ]),
  );
  await sender.close();
  const replay = await b.call('GET', '/peer/events?after=0&epoch=2');
  const reader = replay.body!.getReader();
  let frames = '';
  while (!frames.includes('event: synchronized')) frames += new TextDecoder().decode((await reader.read()).value);
  expect(frames).not.toContain('event: message');
  await reader.cancel();
});

it('prefers a local address, returns ambiguity candidates, and reserves bare names for agents', async () => {
  const a = await machine('one'),
    b = await machine('two'),
    c = await machine('three');
  const local = await a.register(),
    other = await b.register(),
    third = await c.register();
  const foreign = await a.register('43-1234abcd');
  const send = (address: string) => a.call('POST', '/peer/messages', a.send({ address }, '43-1234abcd'));
  expect(await (await send('review@test')).json()).toMatchObject({ message: { to: { address: local } } });
  expect(await (await send(other)).json()).toMatchObject({ message: { to: { address: other } } });
  for (const address of ['@test', foreign])
    expect(await (await send(address)).json()).toMatchObject({ error: 'bad_address' });
  expect(await (await send('review')).json()).toMatchObject({ error: 'not_found' });
  await a.call('POST', '/peer/sessions/' + a.key + '/end', { epoch: a.epoch, reason: 'exited' });
  expect(await (await send('review@test')).json()).toMatchObject({
    error: 'ambiguous',
    candidates: expect.arrayContaining([other, third]),
  });
  await c.call('POST', '/peer/sessions/' + c.key + '/end', { epoch: c.epoch, reason: 'exited' });
  expect(await (await send('review@test')).json()).toMatchObject({ message: { to: { address: other } } });
  expect(await (await send(third)).json()).toMatchObject({ error: 'not_running' });
});

it('keeps reports scoped to the receiver and preserves the first final state, including new report values', async () => {
  const a = await machine('one'),
    b = await machine('two');
  await a.register();
  const address = await b.register();
  const otherKey = '52-bbbbcccc';
  await b.register(otherKey);
  for (const state of ['accepted', 'denied', 'expired', 'delivered', 'refused', 'dropped', 'unknown']) {
    const message = a.send({ address });
    expect((await a.call('POST', '/peer/messages', message)).status).toBe(200);
    const report = {
      kind: 'state',
      id: message.id,
      session: b.key,
      state,
      reason: state === 'dropped' ? 'future_drop_reason' : null,
      at: Date.now(),
    };
    const submit = (daemon: typeof a, record: typeof report) =>
      daemon.call('POST', '/peer/reports', { epoch: daemon.epoch, reports: [record] });
    expect(await (await submit(a, report)).json()).toMatchObject({ results: [{ applied: false, state: null }] });
    expect(await (await submit(b, { ...report, session: otherKey })).json()).toMatchObject({
      results: [{ applied: false, state: null }],
    });
    expect(
      (
        await a.call('POST', '/peer/heartbeat', {
          epoch: a.epoch,
          cursor: await eventHead(),
          sessions: [{ key: a.key, status: 'idle' }],
        })
      ).status,
    ).toBe(200);
    expect(await getDb().get('SELECT state FROM peer_messages WHERE id=?', message.id)).toEqual({ state: 'queued' });
    expect(await (await submit(b, { ...report, state: 'future_state' })).json()).toMatchObject({
      results: [{ applied: false, state: 'sent' }],
    });
    expect(await (await submit(b, report)).json()).toMatchObject({ results: [{ applied: true, state }] });
    expect(await (await submit(b, { ...report, state: 'held' })).json()).toMatchObject({
      results: [{ applied: false, state }],
    });
  }
  const result = await b.call('POST', '/peer/reports', {
    epoch: b.epoch,
    reports: [{ kind: 'future', id: randomUUID() }],
  });
  expect(await result.json()).toMatchObject({ results: [{ applied: false, state: null }] });
});

it('keeps the live epoch and log across a lost hello and hub restart, and retries under the new daemon epoch', async () => {
  const a = await machine('one'),
    b = await machine('two');
  await a.register();
  const address = await b.register();
  const first = (await (await a.call('POST', '/peer/hello', hello)).json()) as HelloResponse;
  expect(first).toMatchObject({ epoch: 1, settings: { acceptWindowMs: 8000 }, log: expect.stringMatching(/^lg_/) });
  const m = a.send({ address });
  expect((await a.call('POST', '/peer/messages', m)).status).toBe(200);
  await closeDb();
  await runMigrations(await initDb(dbFile));
  const again = await (await a.call('POST', '/peer/hello', { ...hello, resumeEpoch: null, takeover: true })).json();
  expect(again).toMatchObject({ epoch: 1, log: first.log });
  const epoch = 2;
  expect(
    await (
      await a.call('POST', '/peer/hello', { ...hello, instance: randomBytes(16).toString('base64url'), takeover: true })
    ).json(),
  ).toMatchObject({ epoch });
  expect(
    await (
      await a.call('POST', '/peer/messages', {
        ...m,
        epoch,
        origin: 'human',
        fromMode: null,
        hopChain: ['a'.repeat(24)],
      })
    ).json(),
  ).toMatchObject({ message: { id: m.id, state: 'queued' } });
  for (const changed of [{ text: 'different' }, { from: { session: '44-aaaaaaaa' } }, { to: { address: 'different' } }])
    expect(await (await a.call('POST', '/peer/messages', { ...m, epoch, ...changed })).json()).toMatchObject({
      error: 'id_conflict',
    });
  const n = b.send({ address: 'review@test:one' });
  expect((await b.call('POST', '/peer/messages', n)).status).toBe(200);
  const reconnect = await b.replay();
  const burst = await reconnect.through('synchronized');
  expect(burst.filter((e) => e.kind === 'message').map((e) => e.id)).toEqual([m.id]);
  await reconnect.close();
  const ack = { kind: 'state', id: m.id, session: b.key, state: 'held', reason: null, at: Date.now() };
  await b.call('POST', '/peer/reports', { epoch: b.epoch, reports: [ack] });
  const taken = (await (
    await b.call('POST', '/peer/hello', { ...hello, instance: randomBytes(16).toString('base64url'), takeover: true })
  ).json()) as HelloResponse;
  const raw = await b.call('GET', '/peer/events?after=0&epoch=' + taken.epoch);
  const reader = raw.body!.pipeThrough(new TextDecoderStream()).getReader();
  let wire = '';
  while (!wire.includes('event: synchronized')) wire += (await reader.read()).value;
  const frames = wire.split('\n\n');
  expect(frames[0]).toMatch(/^event: endpoint\n/);
  expect(frames.some((f) => f.startsWith('id: ') && f.includes('event: message') && f.includes(m.id))).toBe(true);
  await reader.cancel();
  await closeDb();
  await runMigrations(await initDb(join(dir, 'another.db')));
  expect(await getDb().get('SELECT id FROM peer_log')).not.toEqual({ id: first.log });
});

it('accepts the Amesh-Sig and legacy HeyDan-Sig schemes, each only with its own prefix', async () => {
  const a = await machine('schemes'),
    path = '/peer/peers';
  const signed = async (sig: { scheme: string; prefix: string }) =>
    fetch(base + path, { headers: { authorization: a.header('GET', path, '', undefined, sig) } });
  const [amesh, legacy] = PEER_SIGNATURE_SCHEMES;
  expect((await signed(amesh)).status).toBe(200);
  expect((await signed(legacy)).status).toBe(200);
  for (const crossed of [
    { scheme: amesh.scheme, prefix: legacy.prefix },
    { scheme: legacy.scheme, prefix: amesh.prefix },
  ])
    expect(await (await signed(crossed)).json()).toMatchObject({ error: 'bad_signature' });
  expect(await (await signed({ scheme: 'Other-Sig', prefix: amesh.prefix })).json()).toMatchObject({
    error: 'bad_signature',
  });
});

it('accepts signatures at both clock boundaries and rejects one second beyond each', async () => {
  const { verifyPeerRequest } = await import('./store.js');
  const a = await machine('clock');
  const now = Date.now();
  for (const skew of [-121, -120, 120, 121]) {
    const socket = new Socket();
    try {
      const req = new IncomingMessage(socket);
      req.method = 'GET';
      req.url = '/peer/peers';
      req.headers.authorization = a.header('GET', req.url, '', Math.floor(now / 1000) + skew);
      if (Math.abs(skew) === 120) expect((await verifyPeerRequest(req, now)).machine.id).toBe(a.id);
      else await expect(verifyPeerRequest(req, now)).rejects.toMatchObject({ body: { error: 'stale_timestamp' } });
    } finally {
      socket.destroy();
    }
  }
});

it('charges refused machine sends and refuses to end an unregistered key', async () => {
  const a = await machine('limited');
  await a.register();
  expect(
    await (await a.call('POST', '/peer/sessions/23-aaaaaaaa/end', { epoch: 1, reason: 'exited' })).json(),
  ).toMatchObject({ error: 'unknown_session' });
  for (let attempt = 0; attempt < 60; attempt++)
    expect((await a.call('POST', '/peer/messages', a.send({ address: 'absent' }))).status).toBe(404);
  const exhausted = await a.call('POST', '/peer/messages', a.send({ address: 'absent' }));
  expect(exhausted.status).toBe(429);
  expect(Number(exhausted.headers.get('Retry-After'))).toBeGreaterThan(0);
});

it('keeps the live owner and stream on a refused hello, and restores a lapsed owner only by hello', async () => {
  const a = await machine('epochs');
  const features = ['agents', 'sessions', 'hop-limit', 'spawn', 'spawn-clients'];
  expect(await (await fetch(base + '/peer/hello')).json()).toMatchObject({ features });
  expect(await (await a.call('POST', '/peer/hello', hello)).json()).toMatchObject({ features });
  const stream = await a.replay();
  await stream.through('synchronized');
  const owner = () =>
    getDb().get('SELECT epoch,instance,epoch_seen_at,last_seen_at FROM peer_machines WHERE id=?', a.id);
  const next = { ...hello, instance: randomBytes(16).toString('base64url'), takeover: true };
  const before = await owner();
  const min = vi.spyOn(env, 'envValue').mockImplementation((key) => (key === 'PEER_MIN_AMESH' ? '1.0.0' : undefined));
  try {
    const refused = await a.call('POST', '/peer/hello', next);
    expect(refused.status).toBe(426);
    expect(await refused.json()).toMatchObject({ error: 'upgrade_required' });
    expect(await owner()).toEqual(before);
  } finally {
    min.mockRestore();
  }
  const lapse = () => getDb().run('UPDATE peer_machines SET epoch_seen_at=0 WHERE id=?', a.id);
  const beat = (epoch: number) => a.call('POST', '/peer/heartbeat', { epoch, cursor: 0, sessions: [] });
  await lapse();
  expect((await beat(a.epoch)).status).toBe(200);
  for (const r of [await beat(9), await a.call('GET', '/peer/events?after=0&epoch=9')]) {
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ error: 'superseded', epoch: a.epoch });
  }
  // A successful reconnect closes this specific stream; its earlier refused hello left it live.
  expect((await a.call('POST', '/peer/hello', hello)).status).toBe(200);
  await stream.close();
  await lapse();
  for (const r of [await beat(a.epoch), await a.call('GET', '/peer/events?after=0&epoch=9')]) {
    expect(r.status).toBe(409);
    const error = await r.json();
    expect(error).toMatchObject({ error: 'superseded' });
    expect(error).not.toHaveProperty('epoch');
  }
  expect(await (await a.call('POST', '/peer/hello', hello)).json()).toMatchObject({ epoch: a.epoch });
  expect((await beat(a.epoch)).status).toBe(200);
  await lapse();
  expect(await (await a.call('POST', '/peer/hello', { ...next, takeover: false })).json()).toMatchObject({
    epoch: a.epoch + 1,
  });
});

it('replays stored sends before membership, target, hop and rate decisions', async () => {
  const a = await machine('sender'),
    b = await machine('receiver');
  await a.register();
  const message = a.send({ address: await b.register() });
  const send = (data: SendRequest) => a.call('POST', '/peer/messages', data);
  const original = (await (await send(message)).json()) as SendResponse;
  expect(original.message.state).toBe('queued');
  await getDb().run('UPDATE peer_conversations SET hops=20');
  await getDb().run('UPDATE device_auth_rate_limits SET count=60 WHERE bucket_key=?', 'peer-send:' + a.id);
  async function unchangedReplay(state: string) {
    const head = await eventHead();
    const count = () =>
      getDb().get('SELECT count FROM device_auth_rate_limits WHERE bucket_key=?', 'peer-send:' + a.id);
    expect(await (await send(message)).json()).toEqual({ message: { ...original.message, state } });
    const conflict = await send({ ...message, text: 'changed' });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: 'id_conflict' });
    expect(await count()).toEqual({ count: 60 });
    expect(await eventHead()).toBe(head);
    expect(await getDb().get('SELECT hops FROM peer_conversations')).toEqual({ hops: 20 });
  }
  await unchangedReplay('queued');
  for (const daemon of [b, a])
    expect(
      (await daemon.call('POST', '/peer/sessions/' + daemon.key + '/end', { epoch: daemon.epoch, reason: 'exited' }))
        .status,
    ).toBe(200);
  await unchangedReplay('dropped');
});

it('notifies both native parties on the first stopped reply, then waits for a reset', async () => {
  const a = await machine('one'),
    b = await machine('two');
  const source = await a.register();
  const target = await b.register();
  await a.call('POST', '/peer/messages', a.send({ address: target }));
  const ep = (await getDb().get<{ id: string }>('SELECT id FROM peer_endpoints WHERE machine_id=?', b.id))!.id;
  // A refused send may record its limit notice, but must only read the existing relays.
  await getDb().exec(`CREATE TRIGGER reject_endpoint_write BEFORE INSERT ON peer_endpoints
    BEGIN SELECT RAISE(ABORT,'refusal wrote an endpoint'); END`);
  for (let episode = 0; episode < 2; episode++) {
    await getDb().run('UPDATE peer_conversations SET hops=20');
    const head = await eventHead();
    const start = b.send({ address: source });
    if (episode === 1) {
      expect((await b.call('POST', '/peer/messages', start)).status).toBe(409);
    }
    const first = b.send({ endpoint: ep });
    for (const reply of [first, b.send({ endpoint: ep })]) {
      const r = await b.call('POST', '/peer/messages', reply);
      expect(r.status).toBe(409);
      expect(await r.json()).toMatchObject({ error: 'hop_limit' });
    }
    const limits = await getDb().all<{ machine_id: string; payload: string }>(
      "SELECT machine_id,payload FROM peer_events WHERE seq>? AND kind='limit' ORDER BY seq",
      head,
    );
    expect(limits.map((e) => [e.machine_id, JSON.parse(e.payload).stopped])).toEqual([
      [a.id, { id: episode === 1 ? start.id : first.id, direction: 'in' }],
      [b.id, { id: first.id, direction: 'out' }],
    ]);
    expect(
      (await a.call('POST', '/peer/sessions/' + a.key + '/human', { epoch: a.epoch, at: Date.now(), source: 'prompt' }))
        .status,
    ).toBe(200);
  }
});

it('snapshots only the remaining endpoint keys, closes on the last end and reopens on takeover', async () => {
  const a = await machine('source'),
    b = await machine('receiver');
  await a.register();
  const second = '43-1234abcd';
  for (const key of [b.key, second])
    expect((await a.call('POST', '/peer/messages', a.send({ address: await b.register(key) }))).status).toBe(200);
  const ep = (await getDb().get<{ id: string }>('SELECT id FROM peer_endpoints WHERE machine_id=?', b.id))!.id;
  async function snapshot() {
    const stream = await b.replay(await eventHead());
    try {
      return (await stream.through('synchronized')).filter((e) => e.kind === 'endpoint');
    } finally {
      await stream.close();
    }
  }
  expect(await snapshot()).toMatchObject([{ id: ep, sessions: [b.key, second], state: 'open' }]);
  async function end(key: string) {
    expect((await b.call('POST', '/peer/sessions/' + key + '/end', { epoch: b.epoch, reason: 'exited' })).status).toBe(
      200,
    );
  }
  await end(b.key);
  expect(await snapshot()).toMatchObject([{ id: ep, sessions: [second], state: 'open' }]);
  const head = await eventHead();
  await end(second);
  const closing = await b.replay(head);
  expect((await closing.through('synchronized')).filter((e) => e.kind === 'endpoint')).toMatchObject([
    { id: ep, state: 'closed', sessions: [] },
  ]);
  await closing.close();
  expect(await snapshot()).toEqual([]);
  const resumed = '44-abcdef12';
  await getDb().exec(`CREATE TRIGGER interrupt_reopen BEFORE INSERT ON peer_events WHEN NEW.kind='endpoint'
    BEGIN SELECT RAISE(ABORT,'test interrupted endpoint write'); END`);
  expect((await b.putSession(resumed)).status).toBe(500);
  expect(await getDb().get('SELECT id FROM peer_sessions WHERE key=?', resumed)).toBeUndefined();
  expect(await snapshot()).toEqual([]);
  await getDb().exec('DROP TRIGGER interrupt_reopen');
  await b.register(resumed);
  expect(await snapshot()).toMatchObject([{ id: ep, state: 'open', sessions: [resumed] }]);
});

it('keeps the live stream and sends no headers if the replacement snapshot fails to commit', async () => {
  const daemon = await machine('test');
  const stream = await daemon.replay();
  await stream.through('synchronized');
  const previous = currentStream(daemon.id);
  const res = new ServerResponse(new IncomingMessage(new Socket()));
  const db = getDb();
  const transaction = db.transaction.bind(db);
  const fault = vi.spyOn(db, 'transaction').mockImplementationOnce((fn) =>
    transaction(async () => {
      await fn();
      throw new Error('snapshot commit failed');
    }),
  );
  try {
    await expect(openStream(res, daemon.id, daemon.epoch, 0)).rejects.toThrow('snapshot commit failed');
    expect(res.headersSent).toBe(false);
    expect(currentStream(daemon.id)).toBe(previous);
  } finally {
    fault.mockRestore();
    await stream.close();
  }
});

it('leaves routing state untouched when membership, target, queue or rate refuses a send', async () => {
  const a = await machine('sender'),
    b = await machine('receiver');
  await a.register();
  const address = await b.register();
  const send = async (request: SendRequest) => (await a.call('POST', '/peer/messages', request)).json();
  const db = getDb();
  await db.run("UPDATE peer_sessions SET status='offline' WHERE machine_id=?", b.id);
  const { limits } = await import('./store.js');
  const limit = limits.offlineQueueMax;
  try {
    limits.offlineQueueMax = 0;
    const snapshot = async () =>
      db.get(`SELECT (SELECT count(*) FROM peer_endpoints) AS endpoints,
      (SELECT count(*) FROM peer_parties) AS parties, (SELECT count(*) FROM sessions) AS sessions,
      (SELECT count(*) FROM peer_events) AS events, (SELECT count(*) FROM peer_messages) AS messages`);
    const before = await snapshot();
    for (const [request, error] of [
      [a.send({ address }, '99-12345678'), 'unknown_session'],
      [a.send({ address: 'absent' }), 'not_found'],
      [a.send({ address }), 'queue_full'],
    ] as const) {
      expect(await send(request)).toMatchObject({ error });
      expect(await snapshot()).toEqual(before);
    }
    await db.run('UPDATE device_auth_rate_limits SET count=60 WHERE bucket_key=?', 'peer-send:' + a.id);
    expect(await send(a.send({ address }))).toMatchObject({ error: 'rate_limited' });
    expect(await snapshot()).toEqual(before);
  } finally {
    limits.offlineQueueMax = limit;
  }
});

it('shares live directory and event head reads across idle streams and refreshes after changes', async () => {
  const a = await machine('first'),
    b = await machine('second');
  await a.register();
  const address = await b.register();
  const responses = [a, b].map(() => new ServerResponse(new IncomingMessage(new Socket())));
  const write = vi.spyOn(responses[1], 'write');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await openStream(responses[0], a.id, a.epoch, 0);
    await openStream(responses[1], b.id, b.epoch, 0);
    const get = vi.spyOn(getDb(), 'get');
    const all = vi.spyOn(getDb(), 'all');
    await vi.advanceTimersByTimeAsync(2000);
    expect(get.mock.calls.filter(([sql]) => sql.includes('MAX(seq)'))).toHaveLength(0);
    expect(all.mock.calls.filter(([sql]) => sql.includes('FROM mesh_members'))).toHaveLength(0);
    const { heartbeat } = await import('./lifecycle.js');
    const { sendRemote } = await import('./routing.js');
    await heartbeat(a.id, { epoch: a.epoch, cursor: 0, sessions: [{ key: a.key, status: 'busy' }] });
    const sent = await sendRemote(a.id, a.send({ address }));
    await vi.advanceTimersByTimeAsync(1000);
    const wire = write.mock.calls.map(([frame]) => frame).join('');
    expect(wire).toContain(sent.message.id);
    expect(wire).toContain('"status":"busy"');
  } finally {
    closeStreams();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

async function fleet() {
  const asker = await machine('desk'),
    host = await machine('worker');
  const by = await asker.register();
  const offer = { ...hello, capabilities: ['spawn'], spawn: { projects: ['sample'] } };
  const enabled = await host.call('POST', '/peer/hello', offer);
  expect(await enabled.json()).toMatchObject({ features: expect.arrayContaining(['spawn']) });
  const request = {
    epoch: 1,
    id: randomUUID(),
    from: { session: asker.key },
    machine: 'worker',
    name: 'task',
    project: 'other',
    model: null,
    brief: 'Inspect tests',
    fromMode: 'prompting',
  };
  const spawn = async (changes = {}) => (await asker.call('POST', '/peer/spawns', { ...request, ...changes })).json();
  const report = async (id: string, state = 'starting', source = host, extra = {}) => {
    const response = await source.call('POST', '/peer/reports', {
      epoch: 1,
      reports: [{ kind: 'agent', id, state, reason: null, message: null, known: [], kept: null, at: 1, ...extra }],
    });
    return ((await response.json()) as { results: unknown[] }).results[0];
  };
  const events = async (source = host) => {
    const stream = await source.replay();
    const rows = await stream.through('synchronized');
    await stream.close();
    return rows;
  };
  const register = async (id = request.id, key = host.key, source = host) => {
    const response = await source.putSession(key, { spawn: { id, by: 'ignored' }, name: 'task', sessionId: key });
    expect(response.status).toBe(200);
    return ((await response.json()) as SessionRegisterResponse).session;
  };
  const stop = async (address: string, id = randomUUID()) =>
    (await asker.call('POST', '/peer/stops', { epoch: 1, id, from: request.from, address })).json();
  return { asker, host, by, offer, request, spawn, stop, report, events, register };
}

it('publishes offers independently of filters, refreshes them and refuses unavailable machines and invalid briefs', async () => {
  const { asker, host, offer, spawn, request } = await fleet();
  const directory = async () => (await asker.call('GET', '/peer/peers?project=absent')).json();
  expect(await directory()).toMatchObject({
    peers: [],
    machines: [{ name: 'worker', status: 'online', projects: ['sample'] }],
  });
  await host.call('POST', '/peer/heartbeat', { epoch: 1, cursor: 0, sessions: [], spawn: { projects: ['changed'] } });
  expect(await directory()).toMatchObject({ machines: [{ projects: ['changed'] }] });
  await host.call('POST', '/peer/hello', hello);
  expect(await directory()).toMatchObject({ machines: [] });
  expect(await spawn()).toMatchObject({ error: 'spawn_unsupported' });
  await host.call('POST', '/peer/hello', offer);
  expect(await spawn({ brief: ' /test' })).toMatchObject({ error: 'slash_command' });
  expect(await spawn({ brief: 'é'.repeat(16385) })).toMatchObject({ error: 'too_large' });
  expect(await spawn({ machine: 'absent' })).toMatchObject({ error: 'machine_not_found' });
  await getDb().run('UPDATE peer_machines SET last_seen_at=0 WHERE id=?', host.id);
  expect(await directory()).toMatchObject({ machines: [{ status: 'offline' }] });
  expect(await spawn()).toMatchObject({ error: 'machine_offline' });
  expect(await eventHead()).toBe(0);
  await getDb().run('UPDATE device_auth_rate_limits SET count=60 WHERE bucket_key=?', 'peer-send:' + asker.id);
  expect((await asker.call('POST', '/peer/spawns', request)).status).toBe(429);
});

it('uses the offered client, keeps it in replay identity and completes the Codex launch', async () => {
  const { host, asker, offer, spawn, request, events, report, register } = await fleet();
  const clients = ['claude', 'codex'];
  await host.call('POST', '/peer/hello', { ...offer, spawn: { ...offer.spawn, clients } });
  expect(await (await asker.call('GET', '/peer/peers')).json()).toMatchObject({
    machines: [{ name: 'worker', clients }],
  });
  const codex = { client: 'codex' };
  expect(await spawn(codex)).toMatchObject({ result: { state: 'pending' } });
  expect(await spawn()).toMatchObject({ error: 'id_conflict' });
  expect(await spawn({ client: 'claude' })).toMatchObject({ error: 'id_conflict' });
  expect((await events()).filter((e) => e.kind === 'spawn')).toMatchObject([{ id: request.id, ...codex }]);
  expect(await report(request.id)).toMatchObject({ applied: true });
  const agent = await register();
  expect(await spawn(codex)).toMatchObject({ result: { state: 'started', address: agent.address } });
});

it('does not replay a pending Codex launch to a daemon rolled back to A6', async () => {
  const { host, offer, spawn, events } = await fleet();
  await host.call('POST', '/peer/hello', { ...offer, spawn: { ...offer.spawn, clients: ['claude', 'codex'] } });
  expect(await spawn({ client: 'codex' })).toMatchObject({ result: { state: 'pending' } });
  await host.call('POST', '/peer/hello', offer);
  expect((await events()).filter((e) => e.kind === 'spawn')).toEqual([]);
});

it('refuses unoffered clients on A6 and updated machines, replacing clients only with the offer', async () => {
  const { host, asker, offer, request, spawn, events } = await fleet();
  const directory = async () => (await asker.call('GET', '/peer/peers')).json();
  const heartbeat = async (update = {}) => {
    const response = await host.call('POST', '/peer/heartbeat', { epoch: 1, cursor: 0, sessions: [], ...update });
    expect(response.status).toBe(200);
  };
  const unsupported = async () => {
    const response = await asker.call('POST', '/peer/spawns', { ...request, client: 'codex' });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: 'spawn_unsupported',
      message: 'worker does not launch Codex agents.',
    });
    expect(await eventHead()).toBe(0);
  };
  await unsupported();
  expect(await directory()).toMatchObject({ machines: [{ clients: ['claude'] }] });
  await heartbeat({ spawn: { projects: ['sample'], clients: ['claude', 'codex'] } });
  await heartbeat();
  expect(await directory()).toMatchObject({ machines: [{ clients: ['claude', 'codex'] }] });
  const agy = await asker.call('POST', '/peer/spawns', { ...request, id: randomUUID(), client: 'agy' });
  expect(await agy.json()).toMatchObject({ message: 'worker does not launch Antigravity agents.' });
  // An A6 daemon's changed offer names no clients.
  await heartbeat({ spawn: { projects: ['sample'] } });
  expect(await directory()).toMatchObject({ machines: [{ clients: ['claude'] }] });
  await heartbeat({ spawn: { projects: ['sample'], clients: ['claude'] } });
  await unsupported();
  await heartbeat({ spawn: { projects: [], clients: [] } });
  expect(await spawn()).toMatchObject({ error: 'spawn_unsupported' });
  await host.call('POST', '/peer/hello', offer);
  expect(await spawn({ client: 'claude' })).toMatchObject({ result: { state: 'pending' } });
  expect(await spawn()).toMatchObject({ result: { state: 'pending' } });
  const launches = (await events()).filter((e) => e.kind === 'spawn');
  expect(launches).toHaveLength(1);
  expect(launches[0]).not.toHaveProperty('client');
});

it('keeps Claude launches and closes independent of the offered clients', async () => {
  const { host, spawn, stop, request, events, report, register } = await fleet();
  await spawn();
  const withdrawn = { projects: [], clients: [] };
  await host.call('POST', '/peer/heartbeat', { epoch: 1, cursor: 0, sessions: [], spawn: withdrawn });
  expect((await events()).filter((e) => e.kind === 'spawn')).toMatchObject([{ id: request.id }]);
  await report(request.id);
  const agent = await register();
  expect(await stop(agent.address)).toMatchObject({ result: { state: 'pending' } });
});

it('forgets the clients with a withdrawn offer and calls an offline machine offline', async () => {
  const { host, asker, offer, request, spawn } = await fleet();
  await host.call('POST', '/peer/hello', hello);
  // A host rolled back before the next hello stores only the projects.
  await getDb().run('UPDATE peer_machines SET spawn_projects=? WHERE id=?', '["sample"]', host.id);
  expect(await spawn()).toMatchObject({ result: { state: 'pending' } });
  await host.call('POST', '/peer/hello', offer);
  await getDb().run('UPDATE peer_machines SET last_seen_at=0 WHERE id=?', host.id);
  const codex = await asker.call('POST', '/peer/spawns', { ...request, id: randomUUID(), client: 'codex' });
  expect(await codex.json()).toMatchObject({ error: 'machine_offline' });
});

it('retries lost POST and register answers with one charge, one endpoint and one brief, only on the chosen machine', async () => {
  const { spawn, request, report, events, register, asker, host, by, stop } = await fleet();
  const { id } = request;
  await spawn();
  expect(await spawn({ fromMode: null })).toMatchObject({ result: { state: 'pending' } });
  expect(await spawn({ brief: 'different' })).toMatchObject({ error: 'id_conflict' });
  expect(
    await getDb().get('SELECT count FROM device_auth_rate_limits WHERE bucket_key=?', 'peer-send:' + asker.id),
  ).toEqual({ count: 1 });
  const initial = await events();
  expect(initial.map((e) => e.kind)).toEqual(['spawn', 'status', 'synchronized']);
  const launch = initial.find((e) => e.kind === 'spawn')!;
  expect(launch).not.toHaveProperty('client');
  expect(launch.expiresAt - launch.createdAt).toBe(40000);
  expect(launch.launcher.name).toBe(by);
  expect(await report(id, 'starting', asker)).toEqual({ applied: false, state: null, id });
  expect(await report(id)).toMatchObject({ applied: true });
  await register(id, '123-00000000', asker);
  expect(await spawn()).toMatchObject({ result: { state: 'pending' } });
  const agent = await register();
  expect(await register()).toEqual(agent);
  expect(await spawn()).toMatchObject({ result: { state: 'started', address: agent.address } });
  const replay = await events();
  expect(replay.filter((e) => e.kind === 'spawn')).toHaveLength(0);
  expect(replay.filter((e) => e.kind === 'message')).toMatchObject([
    { endpoint: launch.launcher, text: request.brief, hop: { count: 1 }, fromMode: 'prompting' },
  ]);
  expect(replay).toContainEqual(
    expect.objectContaining({ kind: 'status', peer: expect.objectContaining({ spawnedBy: by }) }),
  );
  expect(await report(id)).toMatchObject({ applied: false });
  expect(await stop(by)).toMatchObject({ error: 'bad_address' });
  expect(await stop(await host.register('777-aaaa0000'))).toMatchObject({ error: 'not_spawned' });
  const close = randomUUID();
  await stop(agent.address, close);
  expect(await events()).toContainEqual(expect.objectContaining({ kind: 'stop', session: host.key }));
  expect(await report(close)).toMatchObject({ applied: true });
  expect(await report(close, 'stopped', host, { kept: '/work/sample' })).toMatchObject({ applied: true });
  expect(await stop(agent.address, close)).toMatchObject({ result: { state: 'stopped', kept: '/work/sample' } });
  expect((await events()).some((e) => e.kind === 'stop')).toBe(false);
  await host.call('POST', '/peer/sessions/' + host.key + '/end', { epoch: 1, reason: 'exited' });
  await host.putSession('888-aaaa1111', { sessionId: host.key });
  expect(
    await getDb().get('SELECT successor FROM peer_sessions WHERE machine_id=? AND key=?', host.id, host.key),
  ).toEqual({ successor: null });
});

it('uses hub time for first and repeated starting and supersedes a timeout with a late register', async () => {
  const { spawn, report, request, events, asker, register } = await fleet();
  const lost = randomUUID();
  await spawn({ id: lost });
  await getDb().run('UPDATE peer_operations SET deadline=? WHERE id=?', Date.now(), lost);
  expect(await report(lost)).toMatchObject({ applied: false });
  expect(await spawn({ id: lost })).toMatchObject({ result: { reason: 'not_started' } });
  const { id } = request;
  await spawn();
  expect(await report(id)).toMatchObject({ applied: true });
  const { created_at } = (await getDb().get<{ created_at: number }>(
    'SELECT created_at FROM peer_operations WHERE id=?',
    id,
  ))!;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(created_at + 40000);
  try {
    expect(await report(id)).toMatchObject({ applied: true });
  } finally {
    clock.mockRestore();
  }
  await sweepPeers(created_at + 120000);
  expect(await report(id)).toMatchObject({ applied: false });
  expect(await spawn()).toMatchObject({ result: { reason: 'timed_out' } });
  await register();
  expect((await events(asker)).filter((e) => e.kind === 'agent')).toMatchObject([
    { id: lost, reason: 'not_started' },
    { id, reason: 'timed_out' },
    { id, state: 'started', reason: null },
  ]);
});

it('registers after launcher exit, sends one cleanup stop and never delivers the brief', async () => {
  const { spawn, report, request, events, asker, register, host } = await fleet();
  await spawn();
  await report(request.id);
  await asker.call('POST', '/peer/sessions/' + asker.key + '/end', { epoch: 1, reason: 'exited' });
  await register();
  await register();
  const replay = await events();
  expect(replay.filter((e) => e.kind === 'stop')).toMatchObject([{ session: host.key }]);
  expect(replay.some((e) => e.kind === 'message')).toBe(false);
  expect(await spawn()).toMatchObject({ result: { reason: 'launcher_gone' } });
});

it('hands a pending launch to the resumed launcher', async () => {
  const { spawn, report, request, events, asker, register } = await fleet();
  await asker.putSession(asker.key, { sessionId: 'asking' });
  await spawn();
  await report(request.id);
  await asker.call('POST', '/peer/sessions/' + asker.key + '/end', { epoch: 1, reason: 'exited' });
  const resumed = '43-1234abcd';
  await asker.putSession(resumed, { sessionId: 'asking' });
  await register();
  expect((await events()).filter((e) => e.kind === 'message')).toMatchObject([{ text: request.brief }]);
  expect((await events(asker)).filter((e) => e.kind === 'agent')).toMatchObject([
    { id: request.id, session: resumed, state: 'started' },
  ]);
});

it('answers a repeated launch under an old epoch and ignores unknown report states', async () => {
  const { spawn, report, request, host } = await fleet();
  await spawn();
  expect(await spawn({ epoch: 9 })).toMatchObject({ result: { state: 'pending' } });
  await report(request.id);
  const later = { reason: 'launch_failed', message: 'Later state.' };
  expect(await report(request.id, 'paused', host, later)).toMatchObject({ applied: false });
  expect(await spawn()).toMatchObject({ result: { state: 'pending' } });
});

it('keeps same-name launches distinct, passes project decisions through and records local agents', async () => {
  const { spawn, report, request, events, register, host, stop } = await fleet();
  const other = randomUUID();
  await Promise.all([spawn(), spawn({ id: other })]);
  await report(request.id);
  await report(other);
  const first = await register();
  const second = await register(other, '55-23456789');
  expect(second.address).not.toEqual(first.address);
  const refused = randomUUID();
  await spawn({ id: refused });
  await report(refused);
  const failure = { reason: 'unknown_project', message: 'Unknown project.', known: ['sample'] };
  expect(await report(refused, 'failed', host, failure)).toMatchObject({ applied: true });
  expect(await report(refused, 'failed', host, failure)).toMatchObject({ applied: false });
  expect(await spawn({ id: refused })).toMatchObject({ result: failure });
  const local = await register(randomUUID(), '44-22222222');
  expect(await events()).toContainEqual(
    expect.objectContaining({
      kind: 'status',
      peer: expect.objectContaining({ address: local.address, spawnedBy: 'ignored' }),
    }),
  );
  const close = randomUUID();
  await stop(local.address, close);
  await report(close);
  await sweepPeers(Date.now() + 120001);
  expect(await stop(local.address, close)).toMatchObject({ result: { reason: 'timed_out' } });
  await report(close, 'stopped');
  expect(await stop(local.address, close)).toMatchObject({ result: { state: 'stopped', reason: null } });
});

it('expires requests when the target disappears before taking them', async () => {
  const { host, spawn, request, events, asker } = await fleet();
  await spawn();
  await revokeMachine(host.id);
  await sweepPeers(Date.now() + 40001);
  expect((await events(asker)).filter((e) => e.kind === 'agent')).toMatchObject([
    { id: request.id, reason: 'not_started' },
  ]);
});

it('continues past an endpoint closing during a launch and reopens it for the brief', async () => {
  const { host, asker, spawn, register, request, report, events } = await fleet();
  const address = await host.register();
  const original = asker.send({ address });
  expect((await asker.call('POST', '/peer/messages', original)).status).toBe(200);
  const before = await eventHead();
  await spawn();
  await report(request.id);
  await host.call('POST', '/peer/sessions/' + host.key + '/end', { epoch: 1, reason: 'exited' });
  const stream = await host.replay(before);
  const replay = await stream.through('synchronized');
  await stream.close();
  const launch = replay.find((e) => e.kind === 'spawn')!;
  expect(replay).toContainEqual(expect.objectContaining({ kind: 'endpoint', id: launch.launcher.id, state: 'closed' }));
  await register(request.id, '777-11111111');
  const after = await events();
  expect(after).toContainEqual(
    expect.objectContaining({ kind: 'message', endpoint: launch.launcher, text: request.brief }),
  );
  expect(after).toContainEqual(
    expect.objectContaining({ kind: 'endpoint', id: launch.launcher.id, state: 'open', sessions: ['777-11111111'] }),
  );
});

it('ignores malformed launch metadata and rejects stale or unregistered callers without emitting work', async () => {
  const { asker, spawn, host } = await fleet();
  expect((await host.putSession(host.key, { spawn: { id: 'bad', by: 'ignored' } })).status).toBe(200);
  expect(await spawn({ epoch: 2 })).toMatchObject({ error: 'superseded' });
  expect(await spawn({ from: { session: '444-eeeeeeee' } })).toMatchObject({ error: 'unknown_session' });
  expect(await eventHead()).toBe(0);
  expect(await (await asker.call('GET', '/peer/peers')).json()).toMatchObject({ machines: [{ name: 'worker' }] });
});

it('rejects an answer to an unknown endpoint without a notice or another turn', async () => {
  const { host, spawn, register, report, request } = await fleet();
  await spawn();
  await report(request.id);
  await register();
  const head = await eventHead();
  const answer = await host.call('POST', '/peer/messages', host.send({ endpoint: 'pe_missing' }));
  expect(await answer.json()).toMatchObject({ error: 'unknown_endpoint' });
  expect(await eventHead()).toBe(head);
  expect(await getDb().all('SELECT id FROM peer_inbound')).toEqual([]);
});

it('refuses the first close report after the deadline and does not replay the stop', async () => {
  const { register, stop, report, events } = await fleet();
  const local = await register(randomUUID());
  const id = randomUUID();
  await stop(local.address, id);
  await sweepPeers(Date.now() + 40001);
  expect(await report(id)).toMatchObject({ applied: false });
  expect(await stop(local.address, id)).toMatchObject({ result: { reason: 'not_started' } });
  expect((await events()).some((e) => e.kind === 'stop')).toBe(false);
});
