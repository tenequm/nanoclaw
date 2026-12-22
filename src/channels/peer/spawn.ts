import { randomUUID } from 'node:crypto';
import { getDb } from '../../db/connection.js';
import { actor, addressTarget, appendEvent, chargeSend, mintEndpoint, queue } from './routing.js';
import {
  checkedText,
  checkEpoch,
  fail,
  limits,
  machineOffers,
  PeerError,
  remoteSession,
  type RemoteSession,
} from './store.js';
import type {
  McpSpawnAgentResult,
  McpStopAgentResult,
  AgentReport,
  AgentResult,
  SessionRegisterRequest,
  SpawnRequest,
  StopRequest,
  EndpointRef,
} from './types.js';

type Launch = Omit<SpawnRequest, 'epoch' | 'from'>;
type Close = Pick<StopRequest, 'id' | 'address'>;
type Caller = { machineId: string; epoch: number; key: string } | { sessionId: string; waitUntil: number };
interface Operation {
  scope: string;
  id: string;
  target: string;
  sender: string | null;
  asking_key: string | null;
  request: string;
  result: string;
  created_at: number;
  deadline: number | null;
  taken: number;
}

function identity(input: Launch | Close) {
  return 'brief' in input ? [input.machine, input.project, input.name, input.model, input.brief] : [input.address];
}

async function storeOperation(
  scope: string,
  sender: string | null,
  key: string | null,
  target: string,
  input: Launch | Close,
  address: string | null,
  launcher?: EndpointRef,
  waitUntil?: number,
) {
  const db = getDb();
  const { id } = input;
  if (await db.get('SELECT 1 FROM peer_operations WHERE target=? AND id=?', target, id))
    fail(409, 'id_conflict', 'Operation id already used on this machine.');
  const createdAt = Date.now(),
    expiresAt = createdAt + 40000;
  const result: AgentResult = {
    id,
    op: 'brief' in input ? 'spawn' : 'stop',
    state: 'pending',
    address,
    reason: null,
    message: null,
    known: [],
    kept: null,
  };
  await db.run(
    'INSERT INTO peer_operations(scope,id,target,sender,asking_key,request,result,created_at,deadline) VALUES (?,?,?,?,?,?,?,?,?)',
    scope,
    id,
    target,
    sender,
    key,
    JSON.stringify({ input, launcher, waitUntil }),
    JSON.stringify(result),
    createdAt,
    expiresAt,
  );
  return { result, timing: { id, createdAt, expiresAt } };
}

async function closeAgent(
  scope: string,
  sender: string | null,
  key: string | null,
  target: RemoteSession,
  input: Close,
  waitUntil?: number,
) {
  const { result, timing } = await storeOperation(
    scope,
    sender,
    key,
    target.machine_id,
    input,
    target.address,
    undefined,
    waitUntil,
  );
  await appendEvent(target.machine_id, { kind: 'stop', session: target.key, ...timing });
  return result;
}

async function checkTarget(name: string) {
  const machine = await getDb().get<{ id: string; last_seen_at: number | null; spawn_projects: string | null }>(
    'SELECT id,last_seen_at,spawn_projects FROM peer_machines WHERE name=? AND revoked_at IS NULL',
    name,
  );
  if (!machine)
    fail(
      404,
      'machine_not_found',
      'Unknown machine. Available machines: ' + (await machineOffers()).map((m) => m.name).join(', ') + '.',
    );
  if (machine.spawn_projects === null) fail(409, 'spawn_unsupported', name + ' does not launch agents.');
  if (!machine.last_seen_at || machine.last_seen_at <= Date.now() - limits.offlineAfterMs)
    fail(409, 'machine_offline', name + ' is offline.');
  return machine.id;
}

export async function requestOperation(input: Launch | Close, caller: Caller) {
  const db = getDb();
  const result = await db.transaction(async () => {
    const remote = 'machineId' in caller;
    const scope = remote ? caller.machineId : caller.sessionId;
    const key = remote ? caller.key : null;
    if (remote) await checkEpoch(scope, caller.epoch);
    const prior = await db.get<Operation>('SELECT * FROM peer_operations WHERE scope=? AND id=?', scope, input.id);
    if (prior) {
      if (
        prior.asking_key !== key ||
        JSON.stringify(identity(JSON.parse(prior.request).input)) !== JSON.stringify(identity(input))
      )
        fail(409, 'id_conflict', 'Operation id already used for a different request.');
      await expire(prior, Date.now());
      return JSON.parse(prior.result) as AgentResult;
    }
    const limited = await chargeSend(scope);
    if (limited) return limited;
    try {
      return await db.transaction(async () => {
        const session = remote ? await remoteSession(scope, caller.key) : undefined;
        if (remote && (!session || session.status === 'ended'))
          fail(404, 'unknown_session', 'Register the sending session.');
        const source = await actor(session?.id ?? scope);
        const waitUntil = remote ? undefined : caller.waitUntil;
        if ('brief' in input) {
          checkedText(input.brief);
          const target = await checkTarget(input.machine);
          if (target === scope) fail(400, 'bad_request', 'Launch on this machine locally.');
          const launcher = await mintEndpoint(source, target);
          const { timing, result } = await storeOperation(
            scope,
            source.id,
            key,
            target,
            input,
            null,
            launcher,
            waitUntil,
          );
          const { project, name, model } = input;
          await appendEvent(target, { kind: 'spawn', launcher, project, name, model, ...timing });
          return result;
        }
        if (!input.address.includes('@') && (await db.get('SELECT 1 FROM mesh_members WHERE address=?', input.address)))
          fail(403, 'not_spawned', 'This peer was not launched through the mesh.');
        const target = (await addressTarget(input.address, source)).remote;
        if (!target?.spawned_by) fail(403, 'not_spawned', 'This peer was not launched through the mesh.');
        await checkTarget(target.machine);
        return closeAgent(scope, source.id, key, target, input, waitUntil);
      });
    } catch (error) {
      if (error instanceof PeerError) return error;
      throw error;
    }
  });
  if (result instanceof PeerError) throw result;
  return result;
}

function toolOutcome(
  result: AgentResult,
  input: Launch | Close,
): { result: McpSpawnAgentResult | McpStopAgentResult; notice: string } {
  const { state, address, message, known, kept } = result;
  if (state === 'started' && address)
    return {
      result: { started: true, address, note: 'Started. Its answer arrives later as a message from ' + address + '.' },
      notice: address + ' is up.',
    };
  if (state === 'stopped' && address)
    return {
      result: {
        stopped: true,
        address,
        note: kept
          ? 'Closed. Its worktree was kept because it may hold unsaved work.'
          : 'Closed. Its conversation stays on the machine.',
        ...(kept ? { kept } : {}),
      },
      notice: address + ' is closed.' + (kept ? ' Its worktree was kept at ' + kept + '.' : ''),
    };
  const reason = message!;
  const action = 'brief' in input ? 'launching ' + input.name + ' on ' + input.machine : 'closing ' + address;
  return {
    result: 'brief' in input ? { started: false, reason, known } : { stopped: false, reason },
    notice: action + (result.reason === 'timed_out' ? ' is taking longer than expected. ' : ' failed: ') + reason,
  };
}

async function finish(row: Operation, changes: Partial<AgentResult>, at = Date.now()) {
  const result: AgentResult = { ...JSON.parse(row.result), ...changes };
  row.result = JSON.stringify(result);
  row.deadline = null;
  await getDb().run(
    'UPDATE peer_operations SET deadline=NULL,result=? WHERE scope=? AND id=?',
    row.result,
    row.scope,
    row.id,
  );
  if (row.asking_key) await appendEvent(row.scope, { kind: 'agent', session: row.asking_key, ...result, at });
  else if (row.sender) {
    const { input, waitUntil } = JSON.parse(row.request);
    const suffix = result.reason === 'timed_out' ? '-timeout' : '';
    const content = JSON.stringify({
      ...toolOutcome(result, input),
      waitUntil,
      mailboxId: 'peer-agent-' + row.id + suffix,
    });
    await getDb().run(
      "INSERT INTO peer_inbound(id,hub_session,remote_id,content,created_at,channel) VALUES (?,?,?,?,?,'agent-result')",
      randomUUID(),
      row.sender,
      row.target,
      content,
      at,
    );
  }
}

async function expire(row: Operation, now: number) {
  if (row.deadline === null || now < row.deadline) return;
  await finish(
    row,
    {
      state: 'failed',
      reason: row.taken ? 'timed_out' : 'not_started',
      message: row.taken
        ? 'The operation is still in progress. Do not retry. A message will report the outcome.'
        : 'The machine did not take the request in time.',
    },
    now,
  );
}

export async function sweepOperations(now: number) {
  const due = await getDb().all<Operation>('SELECT * FROM peer_operations WHERE deadline<=?', now);
  for (const row of due) await expire(row, now);
}

async function operation(target: string, id: string) {
  const row = await getDb().get<Operation>('SELECT * FROM peer_operations WHERE target=? AND id=?', target, id);
  if (!row) return;
  await expire(row, Date.now());
  const result: AgentResult = JSON.parse(row.result);
  if (row.deadline === null && result.reason !== 'timed_out') return;
  return { row, result };
}

export async function agentReport(machineId: string, report: AgentReport) {
  const pending = await operation(machineId, report.id);
  if (!pending) return false;
  const { row, result } = pending;
  if (report.state === 'starting') {
    if (row.deadline === null) return false;
    if (!row.taken)
      await getDb().run(
        'UPDATE peer_operations SET taken=1,deadline=? WHERE target=? AND id=?',
        row.created_at + 120000,
        machineId,
        row.id,
      );
    return true;
  }
  if (!row.taken) return false;
  if (report.state === 'stopped') {
    if (result.op !== 'stop') return false;
    await finish(row, { state: 'stopped', kept: report.kept, reason: null, message: null });
  } else {
    const { reason, message, known } = report;
    if (!reason || !message || ['timed_out', 'not_started', 'launcher_gone'].includes(reason)) return false;
    await finish(row, { state: 'failed', reason, message, known });
  }
  return true;
}

export async function completeLaunch(target: RemoteSession, spawn: NonNullable<SessionRegisterRequest['spawn']>) {
  const pending = await operation(target.machine_id, spawn.id);
  if (!pending) {
    // Same-machine launches never passed through the hub.
    return (await getDb().get('SELECT 1 FROM peer_operations WHERE id=?', spawn.id)) ? null : spawn.by;
  }
  const { row, result } = pending;
  if (result.op !== 'spawn' || !row.taken) return null;
  const { input, launcher }: { input: Launch; launcher: EndpointRef } = JSON.parse(row.request);
  let source;
  try {
    source = await actor(row.sender!);
  } catch (error) {
    if (!(error instanceof PeerError)) throw error;
    await finish(row, {
      state: 'failed',
      reason: 'launcher_gone',
      message: 'The launcher left the mesh. The agent will be closed.',
    });
    await closeAgent('hub', null, null, target, { id: randomUUID(), address: target.address });
    return launcher.peer;
  }
  await queue(source, await actor(target.id), 'spawn:' + row.scope, {
    id: randomUUID(),
    sourceId: row.id,
    launcher,
    hash: row.id,
    text: input.brief,
    origin: 'unknown',
    mode: input.fromMode,
    failure: false,
  });
  await finish(row, { state: 'started', address: target.address, reason: null, message: null });
  return launcher.peer;
}
