import type { ServerResponse } from 'node:http';
import { getDb } from '../../db/connection.js';
import { checkEpoch, fail, limits, listPeers, onMachineRevoked, streamRevision, type Machine } from './store.js';
import { eventHead } from './lifecycle.js';
import type { Peer, PeerEvent } from './types.js';

const streams = new Map<string, { epoch: number; close: (event?: PeerEvent) => void }>();
export function currentStream(id: string) {
  return streams.get(id);
}
export function liveEpoch(machine: Machine) {
  if (
    currentStream(machine.id)?.epoch === machine.epoch ||
    (machine.epoch_seen_at !== null && machine.epoch_seen_at > Date.now() - limits.offlineAfterMs)
  )
    return machine.epoch;
  return undefined;
}
export function closeStreams() {
  for (const s of streams.values()) s.close();
}
onMachineRevoked((id) =>
  streams.get(id)?.close({ kind: 'revoked', machine: id, message: 'Enrollment revoked.', at: Date.now() }),
);
function frame(event: PeerEvent, snapshot = false) {
  const id = !snapshot && 'seq' in event && event.kind !== 'synchronized' ? 'id: ' + event.seq + '\n' : '';
  return id + 'event: ' + event.kind + '\ndata: ' + JSON.stringify(event) + '\n\n';
}
function sharedRead<T>(key: keyof typeof streamRevision, read: () => Promise<T>) {
  let cache: { db: ReturnType<typeof getDb>; revision: number; value: Promise<T> } | undefined;
  return () => {
    const db = getDb(),
      revision = streamRevision[key];
    if (cache?.db === db && cache.revision === revision) return cache.value;
    // Serialize the read with writes that invalidate inside a transaction, including rolled-back writes.
    const value = db.transaction(read).catch((error) => {
      if (cache?.value === value) cache = undefined;
      throw error;
    });
    cache = { db, revision, value };
    return value;
  };
}
const liveHead = sharedRead('events', eventHead);
const liveDirectory = sharedRead('directory', listPeers);

export async function openStream(res: ServerResponse, machineId: string, epoch: number, after: number) {
  const db = getDb();
  let cursor = after;
  let lastDirectory: Peer[] | undefined;
  let directory = new Map<string, Peer>();
  let closed = false,
    timer: NodeJS.Timeout | undefined,
    lastPing = Date.now();
  function close(event?: PeerEvent) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    if (streams.get(machineId)?.close === close) {
      streams.delete(machineId);
      void db
        .run('UPDATE peer_machines SET epoch_seen_at=? WHERE id=? AND epoch=?', Date.now(), machineId, epoch)
        .catch(() => {});
    }
    res.end(event ? frame(event) : undefined);
  }
  function write(bytes: string) {
    if (closed || res.destroyed) return;
    // A stalled reader resumes from its durable cursor instead of buffering the event log in host memory.
    if (res.writableLength > 256 * 1024) {
      res.destroy();
      close();
      return;
    }
    res.write(bytes);
  }
  async function events(head: number) {
    while (!closed && cursor < head) {
      const rows = await db.all<{ seq: number; payload: string }>(
        `SELECT e.seq,e.payload FROM peer_events e
        LEFT JOIN peer_messages m ON m.row_id=e.message_row WHERE e.machine_id=? AND e.seq>? AND e.seq<=?
        AND (e.kind NOT IN ('spawn','stop') OR EXISTS (
          SELECT 1 FROM peer_operations o WHERE o.target=e.machine_id AND o.id=json_extract(e.payload,'$.id') AND o.deadline IS NOT NULL))
        -- A downgraded daemon would treat a replayed Codex event as a Claude launch. Claude events carry no client.
        AND (e.kind<>'spawn' OR json_extract(e.payload,'$.client') IS NULL OR EXISTS (
          SELECT 1 FROM peer_machines h, json_each(h.spawn_clients) c
          WHERE h.id=e.machine_id AND c.value=json_extract(e.payload,'$.client')))
        AND (e.kind<>'message' OR (m.state NOT IN ('accepted','delivered','denied','expired','refused','dropped','unknown')
          AND (m.state<>'queued' OR m.expires_at>?))) ORDER BY e.seq LIMIT 100`,
        machineId,
        cursor,
        head,
        Date.now(),
      );
      for (const row of rows) {
        write(frame({ ...JSON.parse(row.payload), seq: row.seq }));
        cursor = row.seq;
      }
      if (rows.length < 100) cursor = head;
    }
  }
  function status(peers: Peer[]) {
    if (lastDirectory === peers) return;
    lastDirectory = peers;
    const current = new Map(peers.map((p) => [p.address, p]));
    for (const [address, peer] of directory)
      if (!current.has(address)) write(frame({ kind: 'status', peer, listed: false }));
    for (const peer of peers)
      if (JSON.stringify(peer) !== JSON.stringify(directory.get(peer.address)))
        write(frame({ kind: 'status', peer, listed: true }));
    directory = current;
  }
  async function tick() {
    try {
      await events(await liveHead());
      status(await liveDirectory());
      if (Date.now() - lastPing >= limits.keepaliveMs) {
        await db.run('UPDATE peer_machines SET epoch_seen_at=? WHERE id=? AND epoch=?', Date.now(), machineId, epoch);
        write(': ping\n\n');
        lastPing = Date.now();
      }
      if (!closed) timer = setTimeout(() => void tick(), 1000).unref();
    } catch {
      close();
    }
  }
  const { replayHead, initialDirectory, endpoints } = await db.transaction(async () => {
    await checkEpoch(machineId, epoch);
    const replayHead = await eventHead();
    if (after > replayHead) fail(400, 'bad_cursor', 'Cursor exceeds the event log head.', { seq: replayHead });
    const initialDirectory = await listPeers();
    const endpoints = await db.all<{ seq: number; payload: string }>(
      `
      SELECT seq,payload FROM peer_events WHERE seq IN (SELECT MAX(seq) FROM peer_events
        WHERE machine_id=? AND kind='endpoint' GROUP BY json_extract(payload,'$.id'))
      AND json_extract(payload,'$.state')='open' ORDER BY seq`,
      machineId,
    );
    return { replayHead, initialDirectory, endpoints };
  });
  if (res.destroyed) return;
  streams.get(machineId)?.close();
  streams.set(machineId, { epoch, close });
  res.once('close', () => close());
  res.once('error', () => close());
  try {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    for (const e of endpoints) write(frame({ ...JSON.parse(e.payload), seq: e.seq }, true));
    await events(replayHead);
    status(initialDirectory);
    write(frame({ kind: 'synchronized', seq: replayHead }));
    if (!closed) await tick();
  } catch {
    close();
  }
}
