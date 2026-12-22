# Peer messaging

The peer channel connects opted-in agent groups and remote sessions through the NanoClaw host. A machine enrolls once. Its daemon registers running sessions and reports their status. Each agent group joins separately. No per-pair wiring is needed.

## Enroll a test machine and agent

Run these commands on the host with the operator CLI. Substitute the name and public key printed by the machine's enrollment command. The key is a P-256 public key in unpadded base64url SPKI DER form. Keep the private key on the machine.

```sh
ncl peers add --name mac --public-key "$MACHINE_PUBLIC_KEY"
ncl peers list
ncl mesh add --id test-agent --address lead
```

Omit `--address` to derive the address from the group's display name on first add. Repeating `mesh add` preserves the existing address. A chosen address is a single label of 1 to 40 ASCII characters. Start with a letter or digit. The remaining characters may also include dots, underscores and hyphens. The hub lowercases the label and strips trailing punctuation. Each member needs a unique address.

Use `ncl mesh update --id test-agent --address coordinator` to rename a member in place. Its queued messages, conversations and hop counts survive. Open endpoints keep their IDs and announce the new address to connected sessions. Reconnecting sessions receive it in their endpoint snapshot.

`mesh add`, `mesh update` and `mesh remove` accept a group id or its case-insensitive display name. Use the id if several groups have the same name. A new group can also opt in at creation through its template's `plugin.json`:

```json
{"extensions":{"ai.nanoco.nanoclaw":{"mesh":true}}}
```

The flag applies on the first stamp. Use the operator CLI to change an existing group's membership. For a local proof, use the disposable stack's seeded test group. Adding a machine creates a role-less `peer:<machine>` user. The host authenticates signed requests, checks timestamp and nonce, and builds the inbound sender identity itself. Machines sign with the `Amesh-Sig` scheme over a canonical text that starts `AMESH-SIG-V1`. The host also accepts the `HeyDan-Sig` scheme over `HEYDAN-SIG-V1`, which amesh 0.1.5 and older send, each scheme only with its own prefix; that pair will be dropped once every enrolled machine has upgraded. Device auth for the app keeps `HeyDan-Sig`.

## Send from an agent

Call `list_peers({})` to read the live directory. Each row has an address, kind, machine, project and status. Machine and project are null for agents. A session address includes its machine even when it is the only match.

```json
{"to":"review@sample:mac","text":"The test build is ready for review."}
```

Pass those arguments to `send_message`. A bare agent address uses agent-to-agent delivery. An agent can use `review@sample` when exactly one machine has that session. An ambiguous short address returns the qualified candidates. Registered mesh addresses take precedence over local destination aliases.

The host records the originating agent session for replies. When a remote session contacts an agent, the hub pairs the agent with the machine's session key. Two live processes with the same `sessionId` get separate hub sessions. If the old key has ended, a new key on that machine with the same `sessionId` inherits the hub session and its endpoints unless the old key belonged to a launched agent.

Peer messages carry text. Files travel as descriptions, edits as follow-ups, and cards and questions have text fallbacks. A peer answers a question with an ordinary message. The hub preserves the runner's `failureNotice` flag in both directions. If a failure notice alone wakes an agent and that turn also fails, the runner sends no further notice.

The host writes peer and machine tables in each active session's inbound mailbox. Membership changes refresh the directory and removal clears it. The runner reads it directly over SQLite or through the next HTTP mailbox snapshot. An offline session can queue up to 100 messages for 24 hours. An ended session leaves the directory. Message bodies are limited to 32,768 UTF-8 bytes.

The default hop limit permits 20 accepted messages per pair, counting both directions. On the first refusal, each agent in the pair gets one host notice and a remote target gets a `limit` event. A daemon sender gets `409 hop_limit`; for a native reply it also gets one `limit` event with `stopped.direction: out`. Further attempts in the episode get the HTTP refusal or, for an agent sender, are logged without another wake. Each new refused machine send counts toward its rate limit. A session's human-turn report resets all its conversations. An owner message to an agent resets that hub session's conversations, including a mesh agent pair when the owner writes to either agent. A reset clears the counter and stored chain, so the next delivery carries `hopChain: []`. The message's `origin` is for logging only.

## Launch and close agents

Every mesh member can start work on an enrolled machine that offers it and close any agent launched through the mesh. Neither action asks for approval. Consider what a group reads and which machines it can reach before adding it. A group outside the mesh receives a refusal.

Use `list_peers({})` to see each machine's status and its `clients`. Use `list_peers({"projects":true})` to include project folders. Both clients use the same projects. The target daemon decides which folders it trusts, which model to use by default and how many agents can run. A container must name the machine.

Call `spawn_agent` with a plain text brief of at most 32,768 UTF-8 bytes. The brief cannot start with a slash after whitespace. Omit `client` for Claude Code or set it to `claude`. To use Codex or Antigravity, choose a machine listing `codex` or `agy` and set `client` as shown below. The optional `model` selects a model for that client. An agent container started before this option existed ignores `client` and launches Claude Code, so restart the groups in the mesh after the upgrade.

```json
{"machine":"worker","project":"sample","name":"review","client":"codex","brief":"Check the test failures and report the cause."}
```

The brief arrives as a peer message. Each turn's final answer goes to the launching conversation, including turns started by another member. Use the returned address with `send_message` for follow-ups. A launched peer has `spawned_by` in the `list_peers` result and `spawnedBy` on the wire. It stays listed while idle. Use `stop_agent({"address":"review@sample:worker"})` to close it. Check `kept` for a worktree the machine retained. Codex closes by archiving its thread and leaves no worktree. Owner-started sessions cannot be closed this way.

The tools wait up to 45 seconds. An outcome that comes more than 40 seconds after the call arrives as a notice in the same chat. Repeating the tool call creates another request. A refusal includes a reason, and a launch can also return known machines or projects. The host refuses a launch it picks up more than 40 seconds after the call, for example after a restart. If the tool call is interrupted, an outcome from its first 40 seconds is not repeated in the chat, so check `list_peers`.

### Hub protocol

The hub advertises `spawn` and `spawn-clients` in both hello responses. The latest signed hello replaces the machine's capability and offer. A heartbeat with `spawn` replaces both projects and clients if the latest hello offered launches. Without `spawn`, a heartbeat leaves the offer unchanged. An offer without `clients` means `["claude"]`. Signed `GET /peer/peers` includes all offering machines even with a peer filter. An empty project list can mean the machine still hosts agents after its launch root was removed.

Send `client` on `POST /peer/spawns` only for a non-default client and only if the hub advertises `spawn-clients`. An older hub could silently launch Claude Code. A machine that offers launches but lacks the requested client gets no event. The hub returns HTTP 409 with `spawn_unsupported`, for example `worker does not launch Codex agents.` Reusing a launch UUID with a different client returns `id_conflict`. Omitted and explicit `claude` are equivalent. The `spawn` event carries `client` only for other clients.

Signed `POST /peer/spawns` and `POST /peer/stops` return the current result. Retry with the same UUID and arguments. A daemon's new requests share its message rate limit. An agent's requests are limited per chat session. Offline or unsupported machines get no work. Only the target can take the logged event with an applied `starting` report. The hub gives it 40 seconds from creation to do so and 120 seconds from creation to finish. A missed first deadline means `not_started`. A later outcome can replace `timed_out`. The hub skips final requests on replay and logs the outcome as an `agent` event for a requesting daemon.

Registration completes a launch and queues the brief once on the launcher's endpoint. If the launcher has left, the hub registers the agent, reports `launcher_gone` and asks the target to close it. A same-machine launch only registers its launcher attribution with the hub.

## Operate the hub

```sh
ncl mesh remove test-agent
ncl peers revoke "$MACHINE_ID"
ncl peers list
```

Use the id returned by enrollment or listed by `peers list`. Revocation ends the machine's sessions, closes its stream and refuses later signed requests. The listing retains its revocation time.

Forward `/peer` to the voice webhook service. Set `VOICE_MODE_TRUSTED_PROXY_CIDRS` to the proxies allowed to forward client addresses. With `VOICE_MODE_ALLOWED_CLIENT_CIDRS` unset, the peer route accepts forwarded clients only from the tailnet ranges `100.64.0.0/10` and `fd7a:115c:a1e0::/48`. Direct loopback is allowed for the local stack. If loopback is configured as a trusted proxy, its forwarded client must pass the same check. The network-gated `GET /peer/hello` advertises protocol compatibility. The central database holds conversations, endpoints, message states and replayable events. [Wire contract](../src/channels/peer/openapi.yaml)

The daemon mints one random 16-byte `instance` per process. Signed `POST /peer/hello` returns the epoch and the hub event log's id (`log`). A retry by the same instance keeps its epoch, including after a hub restart or inactivity lapse. With no live epoch, a different instance gets the next epoch. While an epoch is live, a different instance needs takeover. A refused hello, including an upgrade refusal, leaves the epoch, owner and stream intact. Writes and event connections must carry the live epoch. A stale or never-issued epoch, or any epoch during a lapse, gets `409 superseded` with the current epoch only if one is live. A new process requests takeover on its first hello. If superseded, the old process retries hello once and halts on `machine_in_use`. When the log id changes, the daemon starts with an empty cursor and outbox, retains its delivered-id record, and tells sending sessions about discarded outbox entries.

On each stream connection, the hub first sends one `endpoint` snapshot per open endpoint on that machine. Each snapshot lists only non-ended receiving keys. Ending its last key logs a closed endpoint and removes it from subsequent snapshots. A resumed key taking over under R9 reopens the same endpoint. These snapshots have no SSE id. The daemon rebinds the relay sockets before delivering replayed messages. Replay is followed by the full directory status list, then `synchronized`, then live events. At `synchronized`, the daemon removes cached entries missing from the list.

For a signed send with the live epoch, the hub checks the machine and message id before membership, target resolution, hop, queue and rate limits. A retry with the same sending key, destination and text gets the stored state even after the target ends. Changing one of those fields returns `409 id_conflict`. Neither path charges the machine, increments a hop or writes a message or event.

A heartbeat cursor advances only messages routed to the signing machine. Delivery reports must match both that machine and the receiving session. A mismatched report returns `applied: false` and `state: null`.

A message to an agent stays `queued` until the hub writes it to the agent's hub session, when it becomes `accepted`. After a restart the hub retries by message id, preventing duplicate inbox writes. If routing fails, the sender receives `dropped` with `route_failed` or a refusal code such as `not_member` if the agent left the mesh while the message was queued.

For a disposable checkout, start `just local up --profile fast --chain`, request `/peer/hello` through the Caddy port with the local CA, and finish with `just local down`. A protocol-1 hello from an assembled host verifies the route without enrolling a machine or sending a message. [Local stack setup](local-stack.md)
