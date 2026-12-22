/**
 * Agent management MCP tools: create_agent, spawn_agent and stop_agent.
 *
 * send_to_agent was removed — sending to another agent is now just
 * send_message(to="agent-name") since agents and channels share the
 * unified destinations namespace.
 *
 * create_agent writes central-DB state. The host authorizes it by CLI scope:
 * trusted owner agent groups (scope 'global') create directly; confined groups
 * require admin approval (see src/modules/agent-to-agent/create-agent.ts). This
 * tool just writes the outbound request; authorization is enforced host-side,
 * not here — the container is untrusted and cannot be relied on to gate itself.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { getMessageIn, markCompleted } from '../db/messages-in.js';
import { writeMessageOut } from '../db/messages-out.js';
import { getMeshMachines } from '../destinations.js';
import { registerTools } from './server.js';
import type { McpToolDefinition } from './types.js';

function log(msg: string): void {
  console.error(`[mcp-tools] ${msg}`);
}

function generateId(): string {
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function err(text: string) {
  return { content: [{ type: 'text' as const, text: `Error: ${text}` }], isError: true };
}

export const createAgent: McpToolDefinition = {
  tool: {
    name: 'create_agent',
    description:
      'Create a long-lived companion sub-agent (research assistant, task manager, specialist) — the name becomes your destination for it. May require admin approval before the agent is created. Fire-and-forget.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        name: { type: 'string', description: 'Human-readable name (also becomes your destination name for this agent)' },
        instructions: { type: 'string', description: 'CLAUDE.md content for the new agent (personality, role, instructions)' },
        template: {
          type: 'string',
          description:
            'Optional template ref the user chose (e.g. "sales/sdr"), from `ncl templates list`. The template supplies the persona; `instructions` is ignored.',
        },
      },
      required: ['name'],
    },
  },
  async handler(args) {
    const name = args.name as string;
    if (!name) return err('name is required');

    const requestId = generateId();
    await writeMessageOut({
      id: requestId,
      kind: 'system',
      content: JSON.stringify({
        action: 'create_agent',
        requestId,
        name,
        instructions: (args.instructions as string) || null,
        ...(typeof args.template === 'string' && args.template ? { template: args.template } : {}),
      }),
    });

    log(`create_agent: ${requestId} → "${name}"`);
    return ok(`Creating agent "${name}". You will be notified when it is ready.`);
  },
};

// The host stops writing inline results 40 s after the row (TOOL_READS_WITHIN_MS in src/channels/peer/spawn.ts).
const WAIT_MS = 45000;

// Strict: a dropped misspelling of client would launch Claude Code when another client was asked for.
const launchArgs = z.strictObject({
  machine: z.string().min(1).max(16).describe('Machine from list_peers.'),
  project: z.string().min(1).max(100).describe('Project folder from list_peers with projects enabled.'),
  name: z.string().min(1).max(40),
  brief: z.string().min(1).describe('Plain text task, at most 32 KiB. Only this message is shared.'),
  client: z.enum(['claude', 'codex', 'agy']).optional().describe('Coding agent to run. Default: claude.'),
  model: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:/\[\]-]{0,99}$/)
    .optional()
    .describe("Model alias or id of that client. Default: the machine's own default."),
});
const closeArgs = z.strictObject({
  address: z.string().min(1).max(100).describe('An address with spawned_by in list_peers.'),
});

// Hosts without client support never project clients. A client-aware host checks the target against its current offer.
function hostKnowsClients() {
  return getMeshMachines().some((machine) => machine.clients !== undefined);
}

function meshTool(
  name: 'spawn_agent' | 'stop_agent',
  description: string,
  schema: typeof launchArgs | typeof closeArgs,
): McpToolDefinition {
  return {
    tool: { name, description, inputSchema: z.toJSONSchema(schema) as McpToolDefinition['tool']['inputSchema'] },
    async handler(args, context) {
      const parsed = schema.safeParse(args);
      if (!parsed.success) {
        const [issue] = parsed.error.issues;
        return err(issue.code === 'unrecognized_keys' ? issue.message : 'Invalid ' + issue.path.join('.'));
      }
      const input = parsed.data;
      const client = 'brief' in input && input.client !== 'claude' ? input.client : undefined;
      const label = client === 'agy' ? 'Antigravity' : 'Codex';
      if (client && !hostKnowsClients()) {
        const reason = 'No machine is known to launch ' + label + ' agents, so nothing was started. Check list_peers.';
        return ok(JSON.stringify({ started: false, reason, known: [] }));
      }
      if ('brief' in input && input.client === 'claude') delete input.client;
      // A host rolled back with this row in flight would strip client from spawn_agent and launch Claude Code.
      const action = client ? 'spawn_agent_with_client' : name;
      const id = randomUUID();
      await writeMessageOut({ id, kind: 'system', content: JSON.stringify({ action, ...input }) });
      const deadline = Date.now() + WAIT_MS;
      for (;;) {
        const row = getMessageIn('peer-agent-' + id);
        if (row?.kind === 'system') {
          markCompleted([row.id]);
          return ok(row.content);
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0 || context?.signal.aborted) break;
        try {
          await sleep(Math.min(250, remaining), undefined, { signal: context?.signal });
        } catch (error) {
          if (!context?.signal.aborted) throw error;
          break;
        }
      }
      if (client && 'brief' in input && !hostKnowsClients()) {
        const reason =
          'The hub stopped offering ' + label + ' launches, so ' + input.name + ' may never start. Check list_peers before retrying.';
        return ok(JSON.stringify({ started: false, reason, known: [] }));
      }
      return ok(
        JSON.stringify(
          'brief' in input
            ? {
                started: false,
                reason:
                  input.machine +
                  ' is still starting ' +
                  input.name +
                  '. Do not launch it again. A message tells you when it is up or has failed.',
                known: [],
              }
            : {
                stopped: false,
                reason: 'Closing ' + input.address + ' is still pending. A message will report the outcome.',
              },
        ),
      );
    },
  };
}

export const spawnAgent = meshTool(
  'spawn_agent',
  'Start a Claude Code, Codex or Antigravity agent in a project on a mesh machine. Each turn sends its final answer back here. It stays open until stop_agent closes it. Send follow-ups with send_message.',
  launchArgs,
);
export const stopAgent = meshTool(
  'stop_agent',
  'Close a launched agent that nobody needs any more. Its conversation stays on disk and unsaved work is kept.',
  closeArgs,
);
registerTools([createAgent, spawnAgent, stopAgent]);
