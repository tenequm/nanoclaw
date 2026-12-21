import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { request as httpRequest, createServer, IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { initDb, closeDb } from '../../db/connection.js';
import { runMigrations } from '../../db/migrations/index.js';
import type { DbDriver } from '../../db/driver.js';
import type { DeviceRow } from '../../modules/device-auth/db.js';
import type { AppHandler } from './routes.js';
import './db.js';
import { configureFiles, createFileService, fileMetadata } from './files.js';
import { ensureConversation, history } from './conversations.js';
import { sendMessage, drainRoutingJobs, drainTranscriptions, recoverRoutingJobs, stopTranscriptions } from './send.js';
import { log } from '../../log.js';
import { readAppConfig } from './config.js';
import { transcribeAudio } from '../../transcription.js';
import { onEventAppended } from './log.js';
import { deliver } from './deliver.js';
import { readTicket } from './contract.js';
import { getHostStartCallbacks, getHostShutdownCallbacks } from '../../host-lifecycle.js';
import fixtures from './app-contract.fixtures.json' with { type: 'json' };

let directory: string, db: DbDriver, service: ReturnType<typeof createFileService>;
let revoked: (id: string) => void;
const secret = Buffer.alloc(32, 1);
const device = { id: 'dev', user_id: 'user' } as DeviceRow;
const content = Buffer.from('attachment');
const sha256 = createHash('sha256').update(content).digest('hex');
const auth = `HeyDan-Sig v=1,p=1,d=dev,t=1,n=${Buffer.alloc(16).toString('base64url')},bh=${sha256},s=MEQCIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAiAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'app-files-'));
  db = await initDb(path.join(directory, 'test.db'), { role: 'test' });
  await runMigrations(db);
  revoked = undefined!;
  service = createFileService({
    db: () => db,
    root: path.join(directory, 'files'),
    stagingRoot: path.join(directory, 'staging'),
    ticketKey: () => secret,
    getLiveDevice: async () => device,
    onDeviceRevoked: (listener) => {
      revoked = listener;
      return () => {};
    },
    getConversation: async (id) => ({
      id,
      user_id: 'user',
      agent_group_id: 'agent',
      messaging_group_id: 'mg',
      seq: 1,
      last_message_json: null,
      created_at: 1,
    }),
    readBody: async (req) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks);
    },
  });
});
afterEach(async () => {
  configureFiles();
  await closeDb();
  await rm(directory, { recursive: true, force: true });
});
async function request(
  handler: AppHandler,
  body = Buffer.alloc(0),
  options: {
    id?: string;
    ticket?: string;
    length?: string | null;
    user?: string;
    agents?: string[];
    beforeEnd?: () => void;
  } = {},
) {
  const req = new IncomingMessage(new Socket());
  req.headers.authorization = options.ticket
    ? `HeyDan-Ticket ${options.ticket}`
    : auth.replace(sha256, createHash('sha256').update(body).digest('hex'));
  if (options.length !== null) req.headers['content-length'] = options.length ?? String(body.length);
  const res = new ServerResponse(req);
  let output = '';
  vi.spyOn(res, 'end').mockImplementation(((value?: string) => {
    output = value ?? '';
    return res;
  }) as typeof res.end);
  const promise = handler({
    req,
    res,
    params: { id: options.id ?? '' },
    identity: { deviceId: 'dev', userId: options.user ?? 'user', agentIds: options.agents ?? ['agent'] },
  });
  req.push(body);
  if (options.beforeEnd) {
    // The upload subscribes after its asynchronous ticket and storage checks.
    await vi.waitFor(() => expect(revoked).toBeTypeOf('function'));
    options.beforeEnd();
  }
  req.push(null);
  await promise;
  return { status: res.statusCode, body: output ? JSON.parse(output) : null };
}
async function mint(extra = {}) {
  return request(
    service.mintFile,
    Buffer.from(
      JSON.stringify({
        uploadKey: randomUUID(),
        name: 'test.txt',
        mimeType: 'text/plain',
        size: content.length,
        sha256,
        ...extra,
      }),
    ),
  );
}
it('fileInitResponse and fileTicketRenewResponse: lost mint and upload answers are retryable', async () => {
  const uploadKey = randomUUID();
  const first = await mint({ uploadKey });
  expect(first.status).toBe(200);
  expect(first.body.uploaded).toBe(false);
  expect(Object.keys(first.body).sort()).toEqual(Object.keys(fixtures.fileInitResponse).sort());
  expect((await mint({ uploadKey })).body.fileId).toBe(first.body.fileId);
  for (let i = 0; i < 2; i++)
    expect(
      (await request(service.uploadFile, content, { id: first.body.fileId, ticket: first.body.ticket })).status,
    ).toBe(204);
  expect((await mint({ uploadKey })).body.uploaded).toBe(true);
  const renewed = await request(service.renewFileTicket, Buffer.alloc(0), { id: first.body.fileId });
  expect(renewed.status).toBe(200);
  expect(readTicket(renewed.body.ticket, secret)?.fileId).toBe(first.body.fileId);
  expect(await mint({ uploadKey, name: 'other.txt' })).toEqual(fixtures.errors.uploadKeyConflict);
});
it('tooLarge, lengthRequired, badBody, forged tickets and uploadConflict', async () => {
  expect(await mint({ size: 26_214_401 })).toEqual(fixtures.errors.tooLarge);
  const { body } = await mint();
  const options = { id: body.fileId, ticket: body.ticket };
  const other = await mint();
  expect(await request(service.uploadFile, content, { ...options, id: other.body.fileId })).toMatchObject({
    status: 401,
    body: { error: 'bad_signature' },
  });
  expect(await request(service.uploadFile, content, { ...options, length: null })).toEqual(
    fixtures.errors.lengthRequired,
  );
  expect((await request(service.uploadFile, content, { ...options, length: '1' })).body.error).toBe('bad_request');
  expect(await request(service.uploadFile, Buffer.alloc(content.length), options)).toEqual(fixtures.errors.badBody);
  expect(
    (
      await request(service.uploadFile, Buffer.concat([content, content]), {
        ...options,
        length: String(content.length),
      })
    ).body.error,
  ).toBe('bad_body');
  expect((await request(service.uploadFile, content, { ...options, ticket: 'forged' })).body.error).toBe(
    'bad_signature',
  );
  await request(service.uploadFile, content, options);
  await writeFile(path.join(directory, 'files', body.fileId), 'different');
  expect(await request(service.uploadFile, content, options)).toEqual(fixtures.errors.uploadConflict);
  expect(await readdir(path.join(directory, 'files', 'tmp'))).toEqual([]);
});
it('ticketExpired and device revoked during upload never publish', async () => {
  const { body } = await mint();
  const now = vi.spyOn(Date, 'now').mockReturnValue(body.expiresAt);
  expect((await request(service.uploadFile, content, { id: body.fileId, ticket: body.ticket })).body.error).toBe(
    'ticket_expired',
  );
  now.mockRestore();
  const result = await request(service.uploadFile, content, {
    id: body.fileId,
    ticket: body.ticket,
    beforeEnd: () => {
      revoked('dev');
    },
  });
  expect(result).toMatchObject({ status: 401, body: { error: 'device_revoked' } });
  expect(await readdir(path.join(directory, 'files'))).toEqual(['tmp']);
  expect(await readdir(path.join(directory, 'files', 'tmp'))).toEqual([]);
});
it('userWithFile: rejects badFile, claims atomically and stages independent copies', async () => {
  const { body } = await mint();
  const claim = { userId: 'user', conversationId: 'conv', messageId: 'msg', fileIds: [body.fileId] };
  expect(await db.transaction(() => service.claimFiles(db, claim))).toEqual({ ok: false, fileId: body.fileId });
  await request(service.uploadFile, content, { id: body.fileId, ticket: body.ticket });
  expect((await service.claimFiles(db, { ...claim, userId: 'other' })).ok).toBe(false);
  expect((await db.transaction(() => service.claimFiles(db, { ...claim, fileIds: [body.fileId, 'absent'] }))).ok).toBe(
    false,
  );
  expect(
    (await db.get<{ message_id: string | null }>('SELECT message_id FROM app_files WHERE id=?', body.fileId))
      ?.message_id,
  ).toBeNull();
  expect(await db.transaction(() => service.claimFiles(db, claim))).toEqual({
    ok: true,
    files: [
      {
        id: body.fileId,
        name: 'test.txt',
        mimeType: 'text/plain',
        size: content.length,
        kind: 'file',
        width: null,
        height: null,
      },
    ],
  });
  expect((await db.transaction(() => service.claimFiles(db, claim))).ok).toBe(true);
  expect((await service.claimFiles(db, { ...claim, messageId: 'different' })).ok).toBe(false);
  const staged = await service.stageFiles('msg');
  expect(await readFile(staged[0].stagedPath)).toEqual(content);
  await writeFile(staged[0].stagedPath, 'changed');
  expect(await readFile(path.join(directory, 'files', body.fileId))).toEqual(content);
  expect((await request(service.downloadFile, Buffer.alloc(0), { id: body.fileId, agents: ['other'] })).status).toBe(
    404,
  );
  expect((await request(service.downloadFile, Buffer.alloc(0), { id: body.fileId, user: 'other' })).status).toBe(404);
});
it('agentWithFiles: detects PNG and PDF bytes and retains sent files during cleanup', async () => {
  const png = Buffer.alloc(24);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(png);
  png.write('IHDR', 12);
  png.writeUInt32BE(17, 16);
  png.writeUInt32BE(23, 20);
  const files = await service.storeOutboundFiles({
    userId: 'user',
    conversationId: 'conv',
    messageId: 'msg',
    files: [
      { filename: 'picture.bin', data: png },
      { filename: 'paper.bin', data: Buffer.from('%PDF-1.7') },
    ],
  });
  expect(files[0]).toMatchObject({ mimeType: 'image/png', kind: 'image', width: 17, height: 23 });
  expect(files[1]).toMatchObject({ mimeType: 'application/pdf', kind: 'file', width: null, height: null });
  await db.run(
    "INSERT INTO app_messages (id,conversation_id,user_id,item_order,seq,role,text,files_json,reactions_json,created_at) VALUES ('msg','conv','user',1,1,'agent','','[]','[]',1)",
  );
  await mint();
  await service.cleanup(Date.now() + 86_400_001);
  expect(await db.all('SELECT id FROM app_files')).toHaveLength(2);
});
it('parses GIF, JPEG and WebP dimensions and tolerates truncated headers', () => {
  const gif = Buffer.from('47494638396102000300', 'hex');
  expect(fileMetadata(gif, 'x')).toMatchObject({ width: 2, height: 3, mimeType: 'image/gif' });
  const jpeg = Buffer.from('ffd8ffc00008080003000200', 'hex');
  expect(fileMetadata(jpeg, 'x')).toMatchObject({ width: 2, height: 3, mimeType: 'image/jpeg' });
  const webp = Buffer.alloc(30);
  webp.write('RIFF');
  webp.write('WEBP', 8);
  webp.write('VP8X', 12);
  webp.writeUIntLE(1, 24, 3);
  webp.writeUIntLE(2, 27, 3);
  expect(fileMetadata(webp, 'x')).toMatchObject({ width: 2, height: 3, mimeType: 'image/webp' });
  for (let i = 0; i < 30; i++) expect(() => fileMetadata(webp.subarray(0, i), 'x')).not.toThrow();
});

it.each([
  { bytes: content, mime: 'application/octet-stream' },
  { bytes: Buffer.from(fixtures.voiceMessages.headerHex, 'hex'), mime: 'audio/mp4' },
])('another device downloads $mime with safe response headers', async ({ bytes, mime }) => {
  const { body } = await mint({
    name: "a'b.txt",
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    ...(mime === 'audio/mp4' ? { mimeType: mime, durationMs: 0 } : { mimeType: 'text/html' }),
  });
  const file = { id: body.fileId };
  expect((await request(service.uploadFile, bytes, { id: file.id, ticket: body.ticket })).status).toBe(204);
  expect(
    (await service.claimFiles(db, { userId: 'user', conversationId: 'conv', messageId: 'msg', fileIds: [file.id] })).ok,
  ).toBe(true);
  const server = createServer((req, res) => {
    void service
      .downloadFile({
        req,
        res,
        params: { id: file.id },
        identity: { userId: 'user', deviceId: 'second', agentIds: ['agent'] },
      })
      .catch((error) => res.destroy(error));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const port = (server.address() as import('node:net').AddressInfo).port;
    const response = await fetch('http://127.0.0.1:' + port + '/app/files/' + file.id, {
      headers: { Authorization: auth },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(mime);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-security-policy')).toBe('sandbox');
    expect(response.headers.get('content-length')).toBe(String(bytes.length));
    expect(response.headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''a%27b.txt");
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});
it('uploads delayed segments over HTTP beyond 64 KiB without blocking timers', async () => {
  const bytes = Buffer.alloc(200_000, 7);
  const { body } = await mint({ size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  const server = createServer((req, res) => {
    void service.uploadFile({ req, res, params: { id: body.fileId } }).catch((error) => res.destroy(error));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address() as import('node:net').AddressInfo;
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port: address.port,
          method: 'PUT',
          headers: { authorization: 'HeyDan-Ticket ' + body.ticket, 'content-length': bytes.length },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        },
      );
      req.on('error', reject);
      req.write(bytes.subarray(0, 1000));
      setTimeout(() => {
        req.write(bytes.subarray(1000, 100_000));
        setTimeout(() => req.end(bytes.subarray(100_000)), 20);
      }, 20);
    });
    expect(status).toBe(204);
    expect(await readFile(path.join(directory, 'files', body.fileId))).toEqual(bytes);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('renewal hides outbound files and files outside the device agent set', async () => {
  const { body } = await mint();
  await db.run('UPDATE app_files SET conversation_id=? WHERE id=?', 'conv', body.fileId);
  expect(await request(service.renewFileTicket, Buffer.alloc(0), { id: body.fileId, agents: ['other'] })).toMatchObject(
    { status: 404, body: { error: 'not_found' } },
  );
  expect((await request(service.renewFileTicket, Buffer.alloc(0), { id: body.fileId })).status).toBe(200);
  const [file] = await service.storeOutboundFiles({
    userId: 'user',
    conversationId: 'conv',
    messageId: 'missing',
    files: [{ filename: 'ok.txt', data: content }],
  });
  expect((await request(service.renewFileTicket, Buffer.alloc(0), { id: file.id })).status).toBe(404);
});

it('boot sweeps interrupted uploads and cleanup removes orphan outbound files with safe substitute names', async () => {
  const files = await service.storeOutboundFiles({
    userId: 'user',
    conversationId: 'conv',
    messageId: 'missing',
    files: [
      { filename: 'ok.txt', data: content },
      { filename: 'x'.repeat(300), data: content },
      { filename: '..', data: content },
    ],
  });
  expect(files.map((file) => file.name)).toEqual(['ok.txt', 'attachment', 'attachment']);
  await import('node:fs/promises').then((fs) => fs.mkdir(path.join(directory, 'files', 'tmp')));
  await writeFile(path.join(directory, 'files', 'tmp', 'interrupted'), content);
  const stop = await service.startCleanup(() => {});
  stop();
  await expect(readdir(path.join(directory, 'files', 'tmp'))).rejects.toMatchObject({ code: 'ENOENT' });
  await service.cleanup(Date.now() + 86_400_001);
  expect(await db.all('SELECT id FROM app_files')).toEqual([]);
  expect(await readdir(path.join(directory, 'files'))).toEqual([]);
});

it('expired fixture authorization reaches the upload handler', async () => {
  const fixtureService = createFileService({
    db: () => db,
    getLiveDevice: async () => device,
    onDeviceRevoked: () => () => {},
    getConversation: async () => undefined,
    ticketKey: () => Buffer.from(fixtures.fileUpload.ticketSecretForTests),
  });
  expect(
    await request(fixtureService.uploadFile, content, {
      id: fixtures.fileUpload.ticketClaims.fileId,
      ticket: fixtures.fileUpload.expiredAuthorization.slice(14),
    }),
  ).toEqual(fixtures.errors.ticketExpired);
});

it('production wiring registers hooks and catches boot cleanup failures', async () => {
  const wired = configureFiles();
  const failed = vi.spyOn(wired, 'startCleanup').mockRejectedValue(new Error('test failure'));
  const start = getHostStartCallbacks().at(-1)!;
  await expect(
    start({ db, signal: new AbortController().signal, deliveryAdapter: {} as never }),
  ).resolves.toBeUndefined();
  failed.mockRestore();
  const stop = vi.fn();
  vi.spyOn(wired, 'startCleanup').mockResolvedValue(stop);
  await start({ db, signal: new AbortController().signal, deliveryAdapter: {} as never });
  await getHostShutdownCallbacks().at(-1)!();
  expect(stop).toHaveBeenCalledOnce();
});

it.each(['abort', 'revoke'] as const)('HTTP %s mid-body removes temporary bytes without publishing', async (action) => {
  const { body } = await mint({ size: 200_000 });
  let complete!: () => void;
  const handled = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const server = createServer((req, res) => {
    void service
      .uploadFile({ req, res, params: { id: body.fileId } })
      .catch(() => res.destroy())
      .finally(complete);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as import('node:net').AddressInfo).port;
  const req = httpRequest(
    {
      hostname: '127.0.0.1',
      port,
      method: 'PUT',
      headers: { authorization: 'HeyDan-Ticket ' + body.ticket, 'content-length': 200_000 },
    },
    (res) => res.resume(),
  );
  req.on('error', () => {});
  try {
    req.write(Buffer.alloc(1000));
    await vi.waitFor(() => expect(revoked).toBeTypeOf('function'));
    if (action === 'abort') req.destroy();
    else revoked('dev');
    await handled;
    expect(await readdir(path.join(directory, 'files'))).toEqual(['tmp']);
    expect(await readdir(path.join(directory, 'files', 'tmp'))).toEqual([]);
  } finally {
    req.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('real module hooks claim a sent file, stage it and deliver an agent file into history', async () => {
  configureFiles({ root: path.join(directory, 'files'), stagingRoot: path.join(directory, 'staging') });
  await db.run("INSERT INTO agent_groups (id,name,folder,created_at) VALUES ('agent','Taylor','taylor','2026-11-17')");
  const conversation = await ensureConversation('user', 'agent');
  const { body: upload } = await mint();
  expect((await request(service.uploadFile, content, { id: upload.fileId, ticket: upload.ticket })).status).toBe(204);
  const body = Buffer.from(JSON.stringify({ clientId: randomUUID(), text: '', fileIds: [upload.fileId] }));
  const sent = await request(sendMessage, body, { id: conversation.id });
  expect(sent.status).toBe(200);
  expect(sent.body.message.files).toMatchObject([{ id: upload.fileId }]);
  expect(await db.get('SELECT message_id,conversation_id FROM app_files WHERE id=?', upload.fileId)).toEqual({
    message_id: sent.body.message.id,
    conversation_id: conversation.id,
  });
  expect(await request(sendMessage, body, { id: conversation.id })).toEqual(sent);
  const route = vi.fn(async (input) => {
    const { attachments } = JSON.parse(input.message.content);
    expect(attachments).toHaveLength(1);
    expect(await readFile(attachments[0].stagedPath)).toEqual(content);
    input.onStored();
  });
  await drainRoutingJobs(route);
  expect(route).toHaveBeenCalledOnce();
  expect(await db.get('SELECT delivery FROM app_messages WHERE id=?', sent.body.message.id)).toEqual({
    delivery: 'reached',
  });
  const id = await deliver(conversation.id, null, {
    kind: 'chat-sdk',
    sourceId: randomUUID(),
    content: { text: '' },
    files: [{ filename: 'reply.pdf', data: Buffer.from('%PDF-1.7') }],
  });
  const result = await request(history, Buffer.alloc(0), { id: conversation.id });
  expect(result.status).toBe(200);
  expect(result.body.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id,
        role: 'agent',
        files: [expect.objectContaining({ mimeType: 'application/pdf', kind: 'file' })],
      }),
    ]),
  );
  const row = await db.get<{ storage_path: string }>('SELECT storage_path FROM app_files WHERE message_id=?', id);
  expect(await readFile(row!.storage_path)).toEqual(Buffer.from('%PDF-1.7'));
});

it('refuses an upload whose device was revoked before it started', async () => {
  const { body } = await mint();
  const revokedService = createFileService({
    db: () => db,
    root: path.join(directory, 'files'),
    stagingRoot: path.join(directory, 'staging'),
    ticketKey: () => secret,
    getLiveDevice: async () => undefined,
    onDeviceRevoked: () => () => {},
    getConversation: async () => undefined,
  });
  expect(await request(revokedService.uploadFile, content, { id: body.fileId, ticket: body.ticket })).toEqual({
    status: 401,
    body: { error: 'device_revoked', message: 'This device is no longer paired.' },
  });
  expect(await db.get('SELECT uploaded_at, storage_path FROM app_files WHERE id=?', body.fileId)).toEqual({
    uploaded_at: null,
    storage_path: null,
  });
});

const voice = fixtures.voiceMessages;
const audioBytes = Buffer.from(voice.headerHex, 'hex');

async function voiceConversation() {
  configureFiles({ root: path.join(directory, 'files'), stagingRoot: path.join(directory, 'staging') });
  await db.run("INSERT INTO agent_groups (id,name,folder,created_at) VALUES ('agent','Taylor','taylor','2026-11-17')");
  return ensureConversation('user', 'agent');
}
async function sendAudio(conversationId: string, bytes = audioBytes, extra = {}) {
  const { body } = await mint({
    ...voice.fileInitRequest,
    uploadKey: randomUUID(),
    sha256: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.length,
    ...extra,
  });
  expect((await request(service.uploadFile, bytes, { id: body.fileId, ticket: body.ticket })).status).toBe(204);
  const message = await request(
    sendMessage,
    Buffer.from(
      JSON.stringify({
        clientId: randomUUID(),
        text: '',
        fileIds: [body.fileId],
      }),
    ),
    { id: conversationId },
  );
  expect(message.status).toBe(200);
  return message.body.message;
}

it.each([
  ['audio/mp4', 'isom'],
  ['audio/x-m4a', 'M4A '],
])('routes a picked %s file branded %s without transcription', async (mimeType, brand) => {
  const c = await voiceConversation();
  const bytes = Buffer.from(audioBytes);
  bytes.write(brand, 8);
  const message = await sendAudio(c.id, bytes, { mimeType, durationMs: undefined });
  expect(message.files[0].kind).toBe('file');
  expect(message.files[0]).not.toHaveProperty('transcript');
  const transcribe = vi.fn();
  await drainTranscriptions(transcribe);
  expect(transcribe).not.toHaveBeenCalled();
  const route = vi.fn<NonNullable<Parameters<typeof drainRoutingJobs>[0]>>();
  await drainRoutingJobs(route);
  expect(route).toHaveBeenCalledOnce();
  const [attachment] = JSON.parse(route.mock.calls[0][0].message.content).attachments;
  expect(attachment).not.toHaveProperty('type');
});

it('lets a new note use the second slot and bounds shutdown for a stalled provider', async () => {
  const c = await voiceConversation();
  const signals: AbortSignal[] = [];
  let finish!: () => void;
  const stalled = new Promise<null>((resolve) => {
    finish = () => resolve(null);
  });
  const transcribe = vi.fn(async (_path: string, _name?: string, signal?: AbortSignal) => {
    signals.push(signal!);
    return stalled;
  });
  await sendAudio(c.id);
  const first = drainTranscriptions(transcribe);
  try {
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    await sendAudio(c.id);
    await sendAudio(c.id);
    void drainTranscriptions(transcribe);
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stopping = stopTranscriptions();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    await stopping;
    expect(await db.all('SELECT state, attempts FROM app_routing_jobs ORDER BY rowid')).toEqual([
      { state: 'transcribing', attempts: 1 },
      { state: 'transcribing', attempts: 1 },
      { state: 'transcribe', attempts: 0 },
    ]);
  } finally {
    vi.useRealTimers();
    finish();
    await first;
    await stopTranscriptions();
  }
  await recoverRoutingJobs();
  const retry = vi.fn(async () => null);
  await drainTranscriptions(retry);
  expect(retry).toHaveBeenCalledTimes(3);
});

it('sends the recorder filename through the SDK and logs only bounded transcription diagnostics', async () => {
  const c = await voiceConversation();
  const privateText = 'private-test-sentinel';
  let response = Response.json({ text: privateText });
  const names: string[] = [];
  const transport: typeof fetch = async (_input, init) => {
    if (_input === 'data:,') return new Response();
    const form = await new Response(init?.body, { headers: init?.headers }).formData();
    names.push((form.get('file') as File).name);
    return response.clone();
  };
  vi.stubEnv('OPENAI_API_KEY', 'fixture-only');
  vi.stubGlobal('fetch', transport);
  const logs = (['info', 'warn', 'error', 'debug', 'fatal'] as const).map((level) =>
    vi.spyOn(log, level).mockImplementation(() => {}),
  );
  try {
    const message = await sendAudio(c.id);
    await drainTranscriptions();
    const row = await db.get<{ files_json: string }>('SELECT files_json FROM app_messages WHERE id=?', message.id);
    expect(JSON.parse(row!.files_json)[0].transcript).toEqual({ state: 'done', text: privateText });
    const telegramFile = path.join(directory, 'telegram.ogg');
    await writeFile(telegramFile, audioBytes);
    await transcribeAudio(telegramFile);
    expect(names).toEqual(['voice.m4a', 'telegram.ogg']);
    for (const [status, reason, code] of [
      [401, 'auth', privateText],
      [408, 'timeout', privateText],
      [429, 'quota', 'insufficient_quota'],
      [400, 'http', privateText],
    ] as const) {
      response = Response.json(
        { error: { message: privateText, code } },
        { status, headers: { 'x-should-retry': 'false' } },
      );
      expect(await transcribeAudio(telegramFile)).toBeNull();
      expect(log.error).toHaveBeenLastCalledWith('OpenAI transcription failed', { reason, status });
    }
    const entries = JSON.stringify(logs.map((spy) => spy.mock.calls));
    expect(entries.includes(privateText)).toBe(false);
    expect(entries.includes(directory)).toBe(false);
  } finally {
    logs.forEach((spy) => spy.mockRestore());
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it('uses Gemini for app and Telegram recordings with the live language hints and bounded errors', async () => {
  const overlay = path.join(directory, 'voice.env');
  const file = path.join(directory, 'telegram.ogg');
  await writeFile(file, audioBytes);
  await writeFile(
    overlay,
    'VOICE_TRANSCRIPTION_PROVIDER=gemini\nVOICE_MODE_GEMINI_API_KEY=fixture-only\nVOICE_MODE_LANGUAGES=es-ES,en-US,es-es\n',
  );
  vi.stubEnv('NANOCLAW_ENV_OVERLAY', overlay);
  vi.stubEnv('VOICE_TRANSCRIPTION_PROVIDER', undefined);
  vi.stubEnv('GOOGLE_GEMINI_BASE_URL', 'https://other.invalid');
  vi.stubEnv('OPENAI_API_KEY', undefined);
  const transport = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ candidates: [{ content: { parts: [{ text: 'fixture transcript' }] } }] }),
  );
  vi.stubGlobal('fetch', transport);
  const error = vi.spyOn(log, 'error').mockImplementation(() => {});
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
  try {
    expect(readAppConfig().transcriptionConfigured).toBe(true);
    for (const [filename, mimeType] of [
      ['voice.m4a', 'audio/m4a'],
      [undefined, 'audio/ogg'],
    ]) {
      expect(await transcribeAudio(file, filename)).toBe('fixture transcript');
      const [url, init] = transport.mock.lastCall!;
      expect(new URL(url).origin).toBe('https://generativelanguage.googleapis.com');
      expect(new URL(url).pathname).toContain('/models/gemini-transcribe-1:generateContent');
      expect(JSON.parse(String(init.body))).toMatchObject({
        contents: [{ parts: [{ inlineData: { mimeType, data: audioBytes.toString('base64') } }] }],
        generationConfig: { audioTranscriptionConfig: { mode: 'VERBATIM', languageCodes: ['es-ES', 'en-US'] } },
      });
    }
    await writeFile(overlay, 'VOICE_TRANSCRIPTION_PROVIDER=Gemini\nVOICE_MODE_GEMINI_API_KEY=fixture-only\n');
    expect(await transcribeAudio(file)).toBe('fixture transcript');
    expect(JSON.parse(String(transport.mock.lastCall![1].body)).generationConfig.audioTranscriptionConfig).toEqual({
      mode: 'VERBATIM',
      languageCodes: [],
    });
    transport.mockResolvedValueOnce(Response.json({ candidates: [{ finishReason: 'SAFETY' }] }));
    expect(await transcribeAudio(file)).toBeNull();
    expect(warn).toHaveBeenCalledWith('Gemini transcription returned no text', {
      finishReason: 'SAFETY',
      blockReason: undefined,
    });
    transport.mockResolvedValueOnce(Response.json({ error: { message: 'private' } }, { status: 403 }));
    expect(await transcribeAudio(file)).toBeNull();
    expect(error).toHaveBeenCalledExactlyOnceWith('Gemini transcription failed', { reason: 'auth', status: 403 });
    expect(await transcribeAudio(file, undefined, AbortSignal.abort())).toBeNull();
    await writeFile(overlay, 'VOICE_TRANSCRIPTION_PROVIDER=gemini\nOPENAI_API_KEY=fixture-only\n');
    expect(readAppConfig().transcriptionConfigured).toBe(false);
    expect(await transcribeAudio(file)).toBeNull();
    expect(transport).toHaveBeenCalledTimes(5);
  } finally {
    error.mockRestore();
    warn.mockRestore();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it('recognizes major and compatible M4A brands only inside a complete ftyp box', () => {
  expect(fileMetadata(audioBytes, 'recording.bin', true)).toMatchObject({ kind: 'audio', mimeType: 'audio/mp4' });
  const compatible = Buffer.from(audioBytes);
  compatible.write('isom', 8);
  compatible.write('M4A ', 20);
  expect(fileMetadata(compatible, 'recording.bin', true).kind).toBe('audio');
  compatible.write('mp42', 20);
  compatible.write('M4A ', 12);
  for (const data of [compatible, audioBytes.subarray(0, 20), Buffer.concat([compatible, Buffer.from('M4A ')])])
    expect(fileMetadata(data, 'voice.m4a', true).kind).toBe('file');
});

it('checks audio duration, canonicalizes the alias on mint retries and rejects mislabeled bytes', async () => {
  for (const durationMs of [-1, 0.5, '1000', null]) {
    expect((await mint({ ...voice.fileInitRequest, durationMs })).status).toBe(400);
  }
  const options = { mimeType: 'audio/x-m4a', durationMs: 0, uploadKey: randomUUID() };
  const { body } = await mint(options);
  expect((await mint({ ...options, mimeType: 'audio/mp4' })).body.fileId).toBe(body.fileId);
  expect((await mint({ ...options, durationMs: 1 })).body.error).toBe('upload_key_conflict');
  expect((await request(service.uploadFile, content, { id: body.fileId, ticket: body.ticket })).body.error).toBe(
    'bad_body',
  );
  expect(await readdir(path.join(directory, 'files'))).toEqual(['tmp']);
});

it.each([
  { outcome: 'done', interrupted: 0 },
  { outcome: 'failed', interrupted: 0 },
  { outcome: 'done', interrupted: 1 },
  { outcome: 'failed', interrupted: 1 },
  { outcome: 'failed', interrupted: 2 },
])('publishes and routes audio as $outcome after $interrupted interruptions', async ({ outcome, interrupted }) => {
  const c = await voiceConversation();
  const { body: upload } = await mint({ ...voice.fileInitRequest, mimeType: 'audio/x-m4a' });
  expect((await request(service.uploadFile, audioBytes, { id: upload.fileId, ticket: upload.ticket })).status).toBe(
    204,
  );
  const body = Buffer.from(JSON.stringify({ clientId: randomUUID(), text: '', fileIds: [upload.fileId] }));
  const send = () => request(sendMessage, body, { id: c.id });
  const events: string[] = [];
  const off = onEventAppended((e) => {
    if (e.user_id === 'user' && e.agent_group_id === 'agent' && e.kind === 'message')
      events.push(JSON.parse(e.entity_json).files[0].transcript.state);
  });
  const preview = async () =>
    JSON.parse(
      (await db.get<{ last_message_json: string }>('SELECT last_message_json FROM app_conversations WHERE id=?', c.id))!
        .last_message_json,
    ).preview;
  try {
    const sent = await send();
    expect(sent.status).toBe(200);
    const pending = sent.body.message;
    expect(pending.files).toEqual([{ ...voice.pendingFile, id: upload.fileId }]);
    expect(await preview()).toBe('Voice message');
    if (interrupted) {
      await db.run('UPDATE app_routing_jobs SET attempts=? WHERE message_id=?', interrupted, pending.id);
      await closeDb();
      db = await initDb(path.join(directory, 'test.db'), { role: 'test' });
      await recoverRoutingJobs();
    }
    let finish!: (result: string | null) => void;
    const waiting = new Promise<string | null>((resolve) => {
      finish = resolve;
    });
    const transcribe = vi.fn(() => waiting);
    const route = vi.fn(async (input) => {
      input.onStored();
    });
    const drain = drainTranscriptions(transcribe);
    if (interrupted < 2) {
      try {
        await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce());
        await drainRoutingJobs(route);
        expect(route).not.toHaveBeenCalled();
        expect(events).toEqual(['pending']);
        expect(await send()).toEqual(sent);
      } finally {
        finish(outcome === 'done' ? voice.done.text : null);
      }
    }
    await drain;
    expect(transcribe).toHaveBeenCalledTimes(interrupted < 2 ? 1 : 0);
    expect(events).toEqual(['pending', outcome]);
    expect(await preview()).toBe(outcome === 'done' ? voice.done.text : 'Voice message');
    const updated = (await send()).body.message;
    expect(updated).toMatchObject({
      id: pending.id,
      order: pending.order,
      text: '',
      files: [{ transcript: outcome === 'done' ? voice.done : voice.failed }],
    });
    expect(updated.seq).toBeGreaterThan(pending.seq);
    await drainRoutingJobs(route);
    expect(route).toHaveBeenCalledOnce();
    const payload = JSON.parse(route.mock.calls[0][0].message.content);
    expect(payload.text).toBe('');
    expect(payload.attachments).toEqual([
      {
        name: voice.pendingFile.name,
        mimeType: 'audio/mp4',
        size: audioBytes.length,
        type: 'voice',
        durationSeconds: 1.25,
        stagedPath: expect.any(String),
        ...(outcome === 'done' ? { transcript: voice.done.text } : {}),
      },
    ]);
    expect(await readFile(payload.attachments[0].stagedPath)).toEqual(audioBytes);
    expect((await send()).body.message.delivery).toBe('reached');
  } finally {
    off();
  }
});
