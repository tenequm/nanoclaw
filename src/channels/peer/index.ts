import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { registerDeliveryAction } from '../../delivery.js';
import { unguarded } from '../../guard/index.js';
import { writeSessionMessage } from '../../session-manager.js';
import { requestWake } from '../../request-wake.js';
import { isUniqueViolation } from '../../db/errors.js';
import { Ajv2020 } from 'ajv/dist/2020.js';
import requests from './requests.json' with { type: 'json' };
import type { ChannelAdapter, ChannelDefaults } from '../adapter.js';
import { registerChannelAdapter } from '../channel-registry.js';
import { registerRootHandler } from '../../webhook-server.js';
import { envValue } from '../../env.js';
import { getDb } from '../../db/connection.js';
import { getSessionsByAgentGroup } from '../../db/sessions.js';
import { AuthError, readBody } from '../../modules/device-auth/verify.js';
import { admitsVoiceModePeer, parseCidrs, type VoiceModeProxyPolicy } from '../../modules/device-auth/gate.js';
import { log } from '../../log.js';
import { json } from '../app/http.js';
import {
  checkEpoch,
  fail,
  getMachine,
  limits,
  listPeers,
  isMeshMember,
  machineOffers,
  meshChanged,
  PeerError,
  PEER_PROTOCOL,
  registerSession,
  refreshAgentStatus,
  remoteSession,
  verifyPeerRequest,
} from './store.js';
import { agentMode, drainInbound, routeAgentPeer, sendRemote } from './routing.js';
import { endRemote, heartbeat, reports, resetHops, sweepPeers } from './lifecycle.js';
import { closeStreams, currentStream, liveEpoch, openStream } from './stream.js';
import type { HelloRequest, PeerSchemas } from './types.js';
import { requestOperation } from './spawn.js';
import './agent-docs.js';

const ajv = new Ajv2020({ strict: false, validateFormats: false }).addSchema(requests, 'peer');
function decode<K extends keyof typeof requests.components.schemas & keyof PeerSchemas>(
  schema: K,
  body: unknown,
): PeerSchemas[K] {
  if (!ajv.validate('peer#/components/schemas/' + schema, body))
    fail(400, 'bad_request', 'Invalid ' + schema + ' body.');
  return body as PeerSchemas[K];
}
const settings = {
  heartbeatMs: 20000,
  streamSilenceMs: 45000,
  backoffInitialMs: 500,
  backoffMaxMs: 10000,
  backoffResetAfterMs: 5000,
  acceptWindowMs: 8000,
  requestTimeoutMs: 10000,
  sendWaitMs: 5000,
};
function helloInfo() {
  return {
    protocol: PEER_PROTOCOL,
    minProtocol: PEER_PROTOCOL,
    features: ['agents', 'sessions', 'hop-limit', 'spawn'],
    serverTime: Date.now(),
  };
}
async function hello(machineId: string, body: HelloRequest) {
  const db = getDb();
  const { response, old } = await db.transaction(async () => {
    const minAmesh = envValue('PEER_MIN_AMESH');
    if (minAmesh && body.amesh.version.localeCompare(minAmesh, 'en', { numeric: true }) < 0)
      fail(426, 'upgrade_required', 'Update the daemon to ' + minAmesh + ' or later.', { minAmesh });
    const machine = await getMachine(machineId);
    if (!machine || machine.revoked_at !== null) fail(403, 'machine_revoked', 'Enrollment revoked.');
    const now = Date.now();
    const live = liveEpoch(machine);
    const reconnect = machine.instance === body.instance;
    if (live && !reconnect && !body.takeover)
      fail(409, 'machine_in_use', 'Machine already has an active daemon.', { epoch: machine.epoch });
    const epoch = reconnect ? machine.epoch : machine.epoch + 1;
    await db.run(
      'UPDATE peer_machines SET epoch=?,instance=?,epoch_seen_at=?,last_seen_at=?,spawn_projects=? WHERE id=?',
      epoch,
      body.instance,
      now,
      now,
      body.capabilities.includes('spawn') ? JSON.stringify(body.spawn?.projects ?? []) : null,
      machine.id,
    );
    const logId = await db.get<{ id: string }>('SELECT id FROM peer_log');
    log.info('Peer daemon hello', { machineId, epoch, resumeEpoch: body.resumeEpoch });
    return {
      old: currentStream(machineId),
      response: {
        ...helloInfo(),
        machine: { id: machine.id, name: machine.name },
        epoch,
        log: logId!.id,
        settings,
        limits,
      },
    };
  });
  meshChanged();
  old?.close(
    old.epoch === response.epoch
      ? undefined
      : {
          kind: 'superseded',
          epoch: old.epoch,
          by: response.epoch,
          message: 'A new daemon took over.',
          at: Date.now(),
        },
  );
  return response;
}
function networkPolicy(): VoiceModeProxyPolicy {
  return {
    trustedProxies: parseCidrs(envValue('VOICE_MODE_TRUSTED_PROXY_CIDRS'), 'VOICE_MODE_TRUSTED_PROXY_CIDRS'),
    allowedClients: parseCidrs(
      envValue('VOICE_MODE_ALLOWED_CLIENT_CIDRS') || '100.64.0.0/10,fd7a:115c:a1e0::/48',
      'VOICE_MODE_ALLOWED_CLIENT_CIDRS',
    ),
  };
}
export async function dispatchPeer(req: IncomingMessage, res: ServerResponse, policy: VoiceModeProxyPolicy) {
  try {
    if (!admitsVoiceModePeer(policy, req.socket.remoteAddress, req.headers['x-forwarded-for']))
      fail(403, 'not_member', 'Network path is not allowed.');
    const path = req.url?.split('?')[0],
      method = req.method;
    if (path === '/peer/hello' && method === 'GET') {
      await readBody(req, 0);
      return json(res, 200, helloInfo());
    }
    const { machine, bodyHash } = await verifyPeerRequest(req);
    const raw = await readBody(req, 256 * 1024, bodyHash);
    if (method === 'GET') {
      if (raw.length) fail(400, 'bad_body', 'GET body must be empty.');
      const url = new URL(req.url!, 'http://localhost');
      if (path === '/peer/peers') {
        const project = url.searchParams.get('project'),
          name = url.searchParams.get('machine');
        if (
          (name !== null && (!project || !/^[a-z0-9][a-z0-9-]{0,15}$/.test(name))) ||
          (project !== null && !/^[a-z0-9][a-z0-9._-]{0,39}$/.test(project))
        )
          fail(400, 'bad_request', 'Invalid directory filter.');
        return json(res, 200, {
          machines: await machineOffers(),
          peers: (await listPeers()).filter(
            (p) => (!project || p.project === project) && (!name || p.machine === name),
          ),
          serverTime: Date.now(),
        });
      }
      if (path === '/peer/events') {
        const match = /^\?after=(0|[1-9][0-9]*)&epoch=([1-9][0-9]*)$/.exec(url.search);
        if (!match || !Number.isSafeInteger(Number(match[1])) || !Number.isSafeInteger(Number(match[2])))
          fail(400, 'bad_request', 'Expected after and epoch.');
        return await openStream(res, machine.id, Number(match[2]), Number(match[1]));
      }
    }
    let body: unknown;
    try {
      body = raw.length ? JSON.parse(raw.toString('utf8')) : null;
    } catch {
      fail(400, 'bad_body', 'Expected a JSON object.');
    }
    if (path === '/peer/hello' && method === 'POST')
      return json(res, 200, await hello(machine.id, decode('HelloRequest', body)));
    if (path === '/peer/heartbeat' && method === 'POST')
      return json(res, 200, await heartbeat(machine.id, decode('HeartbeatRequest', body)));
    if (path === '/peer/reports' && method === 'POST')
      return json(res, 200, await reports(machine.id, decode('ReportsRequest', body)));
    if (method === 'POST' && (path === '/peer/spawns' || path === '/peer/stops')) {
      if (path === '/peer/spawns') {
        const {
          epoch,
          from,
          id,
          machine: target,
          project,
          name,
          model,
          brief,
          fromMode,
        } = decode('SpawnRequest', body);
        return json(res, 200, {
          result: await requestOperation(
            { id, machine: target, project, name, model, brief, fromMode },
            { machineId: machine.id, epoch, key: from.session },
          ),
        });
      }
      const { epoch, from, id, address } = decode('StopRequest', body);
      return json(res, 200, {
        result: await requestOperation({ id, address }, { machineId: machine.id, epoch, key: from.session }),
      });
    }
    if (path === '/peer/messages' && method === 'POST') {
      return json(res, 200, await sendRemote(machine.id, decode('SendRequest', body)));
    }
    const session = /^\/peer\/sessions\/([1-9][0-9]{0,9}-[0-9a-f]{8})(?:\/(end|human))?$/.exec(path ?? '');
    if (session) {
      const [, key, action] = session;
      if (!action && method === 'PUT') {
        // A bad optional launch annotation must never prevent session registration.
        if (
          body &&
          typeof body === 'object' &&
          'spawn' in body &&
          !ajv.validate('peer#/components/schemas/SessionRegisterRequest/properties/spawn', body.spawn)
        )
          delete body.spawn;
        const value = await registerSession(machine.id, key, decode('SessionRegisterRequest', body));
        return json(res, 200, { session: value });
      }
      if (method === 'POST' && action) {
        const input = action === 'end' ? decode('SessionEndRequest', body) : decode('HumanTurnRequest', body);
        const response = await getDb().transaction(async () => {
          await checkEpoch(machine.id, input.epoch);
          if (action === 'end') return endRemote(machine.id, key);
          const remote = await remoteSession(machine.id, key);
          if (!remote || remote.status === 'ended') fail(404, 'unknown_session', 'Session is not registered.');
          return { reset: await resetHops(remote.id) };
        });
        if (action === 'end') meshChanged();
        return json(res, 200, response);
      }
    }
    fail(404, 'not_found', 'Unknown peer route.');
  } catch (error) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (error instanceof PeerError || error instanceof AuthError) {
      if (error.status === 429) res.setHeader('Retry-After', String(error.body.retryAfter ?? 1));
      return json(res, error.status, error.body);
    }
    log.error('Peer request failed', { kind: error instanceof Error ? error.name : 'unknown' });
    return json(res, 500, { error: 'internal', message: 'Peer request failed.' });
  }
}

const defaults: ChannelDefaults = {
  dm: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'strict' },
  group: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'strict' },
  mentions: 'never',
};
export function createPeerAdapter(): ChannelAdapter {
  let active = false,
    timer: NodeJS.Timeout | undefined,
    running: Promise<void> | undefined;

  async function maintain() {
    await sweepPeers();
    await drainInbound();
    await refreshAgentStatus();
  }
  return {
    name: 'peer',
    channelType: 'peer',
    supportsThreads: false,
    defaults,
    async setup() {
      const policy = networkPolicy();
      registerRootHandler('peer', (req, res) => dispatchPeer(req, res, policy));
      active = true;
      timer = setInterval(() => {
        if (!running)
          running = maintain()
            .catch((error) =>
              log.warn('Peer maintenance failed', { kind: error instanceof Error ? error.name : 'unknown' }),
            )
            .finally(() => {
              running = undefined;
            });
      }, 2000).unref();
    },
    async teardown() {
      active = false;
      clearInterval(timer);
      closeStreams();
      await running;
    },
    isConnected: () => active,
    async deliver(platformId, _thread, message) {
      const owner = await getDb().get<{ agent_group_id: string }>(
        'SELECT agent_group_id FROM messaging_group_agents WHERE messaging_group_id=?',
        platformId,
      );
      const session =
        owner && (await getSessionsByAgentGroup(owner.agent_group_id)).find((s) => s.messaging_group_id === platformId);
      if (!session) fail(404, 'unknown_session', 'Unknown peer chat.');
      const content = {
        ...(typeof message.content === 'object' ? message.content : {}),
        ...(message.files ? { files: message.files.map((f) => f.filename) } : {}),
      };
      const response = await routeAgentPeer(session, {
        id: message.sourceId ?? randomUUID(),
        platformId,
        content: JSON.stringify(content),
      });
      return response.message.id;
    },
  };
}
registerChannelAdapter('peer', { factory: createPeerAdapter, defaults });

const launchArgs = z.object({
  machine: z.string().min(1).max(16),
  project: z.string().min(1).max(100),
  name: z.string().min(1).max(40),
  brief: z.string().min(1),
  model: z.string().regex(new RegExp(requests.components.schemas.SpawnRequest.properties.model.pattern)).optional(),
});
const closeArgs = z.object({ address: z.string().min(1).max(100) });

for (const action of ['spawn_agent', 'stop_agent'] as const) {
  registerDeliveryAction(
    action,
    async (content, session, outbound) => {
      if (!outbound) return;
      const { id, timestamp } = outbound;
      const waitUntil = (timestamp ? Date.parse(timestamp) : Date.now()) + 45000;
      try {
        if (!(await isMeshMember(session.agent_group_id))) fail(403, 'not_member', 'This group is not a mesh member.');
        const args = (action === 'spawn_agent' ? launchArgs : closeArgs).safeParse(content);
        if (!args.success || !ajv.validate('peer#/components/schemas/Uuid', id))
          fail(400, 'bad_request', 'Invalid ' + action + ' request.');
        const fields = args.data;
        const input =
          'brief' in fields
            ? { ...fields, id, model: fields.model ?? null, fromMode: await agentMode(session) }
            : { ...fields, id };
        await requestOperation(input, { sessionId: session.id, waitUntil });
      } catch (error) {
        if (!(error instanceof PeerError)) throw error;
        const known = ['machine_not_found', 'spawn_unsupported'].includes(error.body.error)
          ? (await machineOffers()).map((m) => m.name)
          : [];
        const result =
          action === 'spawn_agent'
            ? { started: false, reason: error.message, known }
            : { stopped: false, reason: error.message };
        const late = Date.now() >= waitUntil;
        const description =
          action === 'spawn_agent'
            ? 'launching ' + content.name + ' on ' + content.machine
            : 'closing ' + content.address;
        try {
          await writeSessionMessage(session.agent_group_id, session.id, {
            id: 'peer-agent-' + id,
            kind: late ? 'chat' : 'system',
            trigger: late,
            timestamp: new Date().toISOString(),
            content: JSON.stringify(
              late ? { sender: 'system', text: description + ' failed: ' + error.message } : result,
            ),
          });
          if (late) await requestWake(session, 'inbound-message');
        } catch (writeError) {
          if (!isUniqueViolation(writeError)) throw writeError;
        }
      }
    },
    unguarded('Every mesh member may launch and close agents without approval. Membership is checked on the host.'),
  );
}
