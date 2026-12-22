import { randomUUID } from 'node:crypto';
import { getDb } from '../../db/connection.js';
import { actor, addressTarget, appendEvent, chargeSend, mintEndpoint, queue } from './routing.js';
import {
  checkedText,
  checkEpoch,
  fail,
  isOnline,
  machineOffers,
  PeerError,
  remoteSession,
  type RemoteSession,
} from './store.js';
import {
  SpawnClient,
  type McpSpawnAgentResult,
  type McpStopAgentResult,
  type AgentReport,
  type AgentResult,
  type SessionRegisterRequest,
  type SpawnRequest,
  type StopRequest,
  type EndpointRef,
} from './types.js';

type Launch = Omit<SpawnRequest, 'epoch' | 'from'>;
type Close = Pick<StopRequest, 'id' | 'address'>;
type ToolCaller = { sessionId: string; askedAt: number };
type Caller = { machineId: string; epoch: number; key: string } | ToolCaller;
/** Who a request came from: `key` for a daemon's session, `waitUntil` for a container tool, neither for the hub. */
interface Asker {
  scope: string;
  sender: string | null;
  key: string | null;
  waitUntil?: number;
}
/** A finished container request, queued in peer_inbound under the channel 'agent-result'. */
export interface ToolOutcome {
  result: McpSpawnAgentResult | McpStopAgentResult;
  notice: string;
  waitUntil: number;
  mailboxId: string;
}
// The deadlines of contract section 23, both counted from createdAt.
const TAKE_WITHIN_MS = 40000;
const FINISH_WITHIN_MS = 120000;
// Shorter than the 45 s wait in the runner's mcp-tools/agents.ts, so no outcome lands as the tool gives up.
const TOOL_READS_WITHIN_MS = 40000;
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
  return 'brief' in input
    ? [input.machine, input.project, input.name, input.model, input.brief, input.client ?? SpawnClient.claude]
    : [input.address];
}

async function storeOperation(
  { scope, sender, key, waitUntil }: Asker,
  target: string,
  input: Launch | Close,
  { address = null, launcher }: { address?: string | null; launcher?: EndpointRef },
) {
  const db = getDb();
  const { id } = input;
  if (await db.get('SELECT 1 FROM peer_operations WHERE target=? AND id=?', target, id))
    fail(409, 'id_conflict', 'Operation id already used on this machine.');
  const createdAt = Date.now(),
    expiresAt = createdAt + TAKE_WITHIN_MS;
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

async function closeAgent(asker: Asker, target: RemoteSession, input: Close) {
  const { result, timing } = await storeOperation(asker, target.machine_id, input, { address: target.address });
  await appendEvent(target.machine_id, { kind: 'stop', session: target.key, ...timing });
  return result;
}

async function checkTarget(name: string, client?: string) {
  const machine = await getDb().get<{
    id: string;
    last_seen_at: number | null;
    spawn_projects: string | null;
    spawn_clients: string;
  }>(
    'SELECT id,last_seen_at,spawn_projects,spawn_clients FROM peer_machines WHERE name=? AND revoked_at IS NULL',
    name,
  );
  if (!machine)
    fail(
      404,
      'machine_not_found',
      'Unknown machine. Available machines: ' + (await machineOffers()).map((m) => m.name).join(', ') + '.',
    );
  if (machine.spawn_projects === null) fail(409, 'spawn_unsupported', name + ' does not launch agents.');
  if (!isOnline(machine.last_seen_at)) fail(409, 'machine_offline', name + ' is offline.');
  if (client !== undefined && !JSON.parse(machine.spawn_clients).includes(client)) {
    const labels: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' };
    const label = labels[client] ?? client;
    fail(409, 'spawn_unsupported', name + ' does not launch ' + label + ' agents.');
  }
  return machine.id;
}

function notSpawned(address: string): never {
  fail(403, 'not_spawned', address + ' was not launched through the mesh, so it cannot be closed from here.');
}

export async function requestOperation(input: Launch | Close, caller: Caller) {
  const db = getDb();
  const result = await db.transaction(async () => {
    const remote = 'machineId' in caller;
    const scope = remote ? caller.machineId : caller.sessionId;
    const key = remote ? caller.key : null;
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
    if (remote) await checkEpoch(scope, caller.epoch);
    // The tool gave up on this row long ago, for example while the host was down (launch R7).
    else if ('brief' in input && Date.now() >= caller.askedAt + TAKE_WITHIN_MS)
      fail(503, 'unavailable', 'The hub did not take the request in time, so nothing was started.');
    const limited = await chargeSend(scope);
    if (limited) return limited;
    try {
      return await db.transaction(async () => {
        const session = remote ? await remoteSession(scope, caller.key) : undefined;
        if (remote && (!session || session.status === 'ended'))
          fail(404, 'unknown_session', 'Register the sending session.');
        const source = await actor(session?.id ?? scope);
        const asker: Asker = {
          scope,
          sender: source.id,
          key,
          waitUntil: remote ? undefined : caller.askedAt + TOOL_READS_WITHIN_MS,
        };
        if ('brief' in input) {
          checkedText(input.brief);
          const { project, name, model, client = SpawnClient.claude } = input;
          const target = await checkTarget(input.machine, client);
          if (target === scope) fail(400, 'bad_request', 'Launch on this machine locally.');
          const launcher = await mintEndpoint(source, target);
          const { timing, result } = await storeOperation(asker, target, input, { launcher });
          await appendEvent(target, {
            kind: 'spawn',
            launcher,
            project,
            name,
            model,
            ...(client === SpawnClient.claude ? {} : { client }),
            ...timing,
          });
          return result;
        }
        if (!input.address.includes('@') && (await db.get('SELECT 1 FROM mesh_members WHERE address=?', input.address)))
          notSpawned(input.address);
        const target = (await addressTarget(input.address, source)).remote;
        if (!target?.spawned_by) return notSpawned(input.address);
        await checkTarget(target.machine);
        return closeAgent(asker, target, input);
      });
    } catch (error) {
      if (error instanceof PeerError) return error;
      throw error;
    }
  });
  if (result instanceof PeerError) throw result;
  return result;
}

/** Stores a container request's refusal with its answer, so a delivery retry cannot launch after a refusal. */
export async function refuseTool(input: Launch | Close, { sessionId, askedAt }: ToolCaller, error: PeerError) {
  const client = 'brief' in input ? (input.client ?? SpawnClient.claude) : undefined;
  const known = ['machine_not_found', 'spawn_unsupported'].includes(error.body.error)
    ? (await machineOffers()).filter((m) => !client || m.clients.includes(client)).map((m) => m.name)
    : [];
  await getDb().transaction(async () => {
    if (await getDb().get('SELECT 1 FROM peer_operations WHERE scope=? AND id=?', sessionId, input.id)) return;
    const asker = { scope: sessionId, sender: sessionId, key: null, waitUntil: askedAt + TOOL_READS_WITHIN_MS };
    const address = 'brief' in input ? null : input.address;
    await storeOperation(asker, sessionId, input, { address });
    const row = await getDb().get<Operation>(
      'SELECT * FROM peer_operations WHERE scope=? AND id=?',
      sessionId,
      input.id,
    );
    await finish(row!, { state: 'failed', message: error.message, known });
  });
}

function toolOutcome(result: AgentResult, input: Launch | Close): Pick<ToolOutcome, 'result' | 'notice'> {
  const { state, address, message, known, kept } = result;
  if (state === 'started' && address)
    return {
      result: { started: true, address, note: 'Started. Its answer arrives later as a message from ' + address + '.' },
      notice: address + ' is up.',
    };
  if (state === 'stopped' && address) {
    const machine = address.split(':')[1];
    return {
      result: {
        stopped: true,
        address,
        note: kept
          ? 'Closed. Its worktree on ' + machine + ' was kept because it may hold unsaved work.'
          : 'Closed. Its conversation stays on ' + machine + '.',
        ...(kept ? { kept } : {}),
      },
      notice: address + ' is closed.' + (kept ? ' Its worktree was kept at ' + kept + '.' : ''),
    };
  }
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
    const outcome: ToolOutcome = {
      ...toolOutcome(result, input),
      waitUntil,
      mailboxId: 'peer-agent-' + row.id + suffix,
    };
    await getDb().run(
      "INSERT INTO peer_inbound(id,hub_session,remote_id,content,created_at,channel) VALUES (?,?,?,?,?,'agent-result')",
      randomUUID(),
      row.sender,
      row.target,
      JSON.stringify(outcome),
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
        row.created_at + FINISH_WITHIN_MS,
        machineId,
        row.id,
      );
    return true;
  }
  if (!row.taken) return false;
  if (report.state === 'stopped') {
    if (result.op !== 'stop') return false;
    await finish(row, { state: 'stopped', kept: report.kept, reason: null, message: null });
  } else if (report.state === 'failed') {
    const { reason, message, known } = report;
    if (!reason || !message || ['timed_out', 'not_started', 'launcher_gone'].includes(reason)) return false;
    await finish(row, { state: 'failed', reason, message, known });
  } else return false;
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
    // A resumed launcher took over the endpoint (section 8), so ask for its holder, not for the session that asked.
    const holder = await getDb().get<{ actor: string }>('SELECT actor FROM peer_endpoints WHERE id=?', launcher.id);
    source = await actor(holder!.actor);
    if (source.remote) row.asking_key = source.remote.key;
  } catch (error) {
    if (!(error instanceof PeerError)) throw error;
    await finish(row, {
      state: 'failed',
      reason: 'launcher_gone',
      message: 'The launcher left the mesh. The agent will be closed.',
    });
    await closeAgent({ scope: 'hub', sender: null, key: null }, target, { id: randomUUID(), address: target.address });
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
