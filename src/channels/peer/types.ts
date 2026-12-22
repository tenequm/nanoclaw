/**
 * Milliseconds since the Unix epoch.
 */
export type Ms = number;
/**
 * A message or frame id, RFC 4122 text form, lower case (it becomes the native msg_id).
 */
export type Uuid = string;
/**
 * "pm_" + base64url (no padding) of the first 16 bytes of SHA-256(SPKI DER of the machine key) (*proposed*, contract.md section 4).
 */
export type MachineId = string;
/**
 * Claude Code uses <pid> + "-" + the first 8 hex of SHA-256(procStart). For a T3 Code session whose reported thread ID the daemon binds (see the t3Thread parameter), hash the ASCII bytes t3, one zero byte, and the thread ID with SHA-256 instead. Codex hashes its canonical thread UUID text with SHA-256. An Antigravity CLI conversation hashes the ASCII bytes agy, one zero byte, and its conversation UUID; in a T3 Code thread it uses the thread ID like Claude Code. An agent launched through the mesh hashes the ASCII bytes bg, one zero byte, and the session ID it was launched with, whatever its later process or session ID (A6). The decimal prefix is 2^32 plus the first four digest bytes as a big-endian unsigned integer. The suffix is bytes 4 through 7 as lowercase hex. This preserves the hub key grammar across resume and places thread-derived keys outside the kernel PID range.
 */
export type SessionKey = string;
/**
 * Minted by the hub; also the envelope's from-session, so it fits that grammar.
 */
export type EndpointId = string;
/**
 * A session or project label of an address (D13).
 */
export type Label = string;
/**
 * The enrolled machine name.
 */
export type MachineName = string;
/**
 * A peer address as the hub assigns it (D13): an agent "atlas", or a session "name@project" or "name@project:machine".
 */
export type Address = string;
/**
 * An address as a sender wrote it; the hub resolves it or refuses with bad_address, not_found or ambiguous.
 */
export type AddressInput = string;
/**
 * The sending session's real permission class (R13).
 */
export type FromMode = 'bypass' | 'prompting';
export type PeerStatus = string;
/**
 * The local directory identifies a Codex thread as codex and an Antigravity CLI conversation as agy. Hubs can represent all registered sessions as session.
 */
export type Kind = string;
/**
 * A connection epoch (contract.md section 5); it changes only when the daemon process holding it changes. Every write and the stream carry the live one; any other answers 409 superseded (A2).
 */
export type Epoch = number;
/**
 * 16 random bytes, base64url without padding, minted once per daemon process (contract.md section 5).
 */
export type Instance = string;
/**
 * The hub event log's id, minted with the log; a new log (another hub, a restored database) has a new id (contract.md section 10).
 */
export type LogId = string;
/**
 * Claude Code's hop-chain tokens, carried unchanged end to end; never minted or read by amesh or the hub.
 *
 * @maxItems 32
 */
export type HopChain = string[];
/**
 * Stable error codes; an open set, so an unknown code is handled by its status class (contract.md section 14).
 */
export type ErrorCode = string;
/**
 * The coding agent a launch runs (A7; agy is A8).
 */
export type SpawnClient = string;
/**
 * queued (stored at the hub); sent (the receiving daemon's heartbeat cursor passed it, or any later report for it arrived, D39);
 * accepted (written to the inbox, no negative receipt within acceptWindowMs; for an agent
 * target, written into its hub session, A2; for Codex, acknowledged by turn/start or thread/queue/add;
 * for an idle hosted T3 thread, queued by a successful t3 thread send with the native
 * user envelope on stdin; for agy, stored until the session's next hook takes it, for up to 25
 * hours; final); held (Claude Code holds it for
 * approval); delivered, denied, expired (final, from a hold); refused (the session
 * refuses peers; final); dropped (with a reason; final); unknown (written into the inbox and
 * still open when the daemon restarted; final, never told, D25). Open set: an unknown state
 * is logged and treated as not final.
 */
export type DeliveryState = string;
/**
 * Claude Code's guard (rate-limited, queue-full: retried after pacing, then dropped;
 * duplicate, hop-loop, hop-runaway: never retried); oversized (over the native line
 * limit, refused before writing); session_gone (the inbox no longer accepts);
 * unknown_session (the daemon does not host that key, L18); queue_expired (past
 * queueTtlMs, D19); ended (the target ended with it queued); interrupted (the daemon
 * restarted between recording the id and finishing the inbox write, so it may or may not
 * have arrived; A1); route_failed (the hub could not write it into the agent's hub
 * session, A1; for an idle hosted T3 thread, nothing was sent because the t3 CLI
 * failed (thread show or thread send) or the thread is waiting on its user's answer, which a
 * send would supply; for agy, the message could not be stored, 64 were already waiting, or the
 * session had just ended). Open set.
 */
export type DropReason = string;
/**
 * unknown_project and not_trusted (the folder is not offered; known lists the offer), limit
 * (as many launched agents run as the machine allows), launch_failed (the client refused or
 * no session appeared; message carries its text), stop_failed; from the hub, launcher_gone (the
 * agent came up but its launcher had ended, so it is closed again), not_started (the
 * target took no launch or close before expiresAt, and it will not happen) and timed_out (taken,
 * but no outcome in time; it may still happen).
 */
export type AgentReason = string;
export type Report = StateReport | IdleReport | AgentReport;
/**
 * pending until the target answers; then started (a launch) or stopped (a close), or failed. The first final state wins, except that timed_out gives way to the real outcome when it comes after all.
 */
export type AgentState = string;
/**
 * Every event kind, discriminated by `kind`, which equals the SSE `event` field. Open
 * set: an event of an unknown kind is logged and ignored; with an SSE id it counts as
 * handled on receipt for the low-water mark.
 */
export type PeerEvent =
  | EndpointEvent
  | MessageEvent
  | DeliveryEvent
  | LimitEvent
  | IdleEvent
  | SpawnEvent
  | StopEvent
  | AgentEvent
  | StatusEvent
  | SynchronizedEvent
  | RevokedEvent
  | SupersededEvent;
/**
 * One SSE event of `GET /peer/events`. `data` is one line of JSON, a `PeerEvent` whose
 * `kind` equals `event`. Log events (endpoint, message, delivery, limit, idle, spawn, stop, agent) carry `id`
 * equal to their `seq` and are eligible for the low-water mark once handled; status,
 * synchronized, revoked, superseded and the endpoint snapshot at connect carry no `id`.
 */
export type EventStreamItem = {
  event: string;
  data: string;
  id?: string;
  retry?: number;
} & EventStreamItem1;
export type EventStreamItem1 =
  | {
      event: 'endpoint' | 'message' | 'delivery' | 'limit' | 'idle' | 'spawn' | 'stop' | 'agent';
    }
  | {
      event: 'endpoint' | 'status' | 'synchronized' | 'revoked' | 'superseded';
      id?: never;
    };
/**
 * "uds:" + a socket path, characters outside [A-Za-z0-9:_/.-] percent-encoded, at most 300 characters.
 */
export type NativeAddress = string;
export type HookInput = HookInputUserPromptSubmit | HookInputPreToolUse | HookInputStop | HookInputStopFailure;
/**
 * A UserPromptSubmit prompt starting with any of these was not typed by a human (s-edge Q1); the daemon answers 204.
 */
export type NotHumanPromptPrefixes = string[];
/**
 * "ln_" + first 16 hex of SHA-256("amesh-ln-id" LF parent argument LF child sessionId) (*proposed*, contract.md section 18); also the lane frames' from-session.
 */
export type LaneId = string;
/**
 * send_message result. A refusal is an answer, not an error (isError false). A send between two sessions of one machine never reaches the hub; the daemon counts them per session pair and refuses at 20 until either session's next human turn (a daemon restart also resets the count).
 */
export type McpSendResult =
  | {
      accepted: true;
      to: Address;
      id: Uuid;
      note: string;
    }
  | {
      accepted: false;
      reason: string;
      /**
       * Candidates, or the directory's addresses for not_found.
       */
      known: Address[];
    };
/**
 * spawn_agent result (A6). A refusal is an answer, not an error (isError false).
 */
export type McpSpawnAgentResult =
  | {
      started: true;
      address: Address;
      note: string;
    }
  | {
      started: false;
      reason: string;
      /**
       * The machine's projects, or the machines that launch agents, when the one named is not among them.
       */
      known: string[];
    };
/**
 * stop_agent result (A6).
 */
export type McpStopAgentResult =
  | {
      stopped: true;
      address: Address;
      note: string;
      /**
       * Path of the worktree left on that machine; absent when nothing was left.
       */
      kept?: string;
    }
  | {
      stopped: false;
      reason: string;
    };
/**
 * send_to_parent result.
 */
export type McpSendToParentResult =
  | {
      accepted: true;
      to: 'parent';
      id: Uuid;
    }
  | {
      accepted: false;
      reason: string;
    };

export interface PeerSchemas {
  Ms: Ms;
  Uuid: Uuid;
  MachineId: MachineId;
  SessionKey: SessionKey;
  EndpointId: EndpointId;
  Label: Label;
  MachineName: MachineName;
  Address: Address;
  AddressInput: AddressInput;
  FromMode: FromMode;
  PeerStatus: PeerStatus;
  Kind: Kind;
  Epoch: Epoch;
  Instance: Instance;
  LogId: LogId;
  Hop: Hop;
  HopChain: HopChain;
  ErrorCode: ErrorCode;
  ErrorBody: ErrorBody;
  HelloInfo: HelloInfo;
  HelloRequest: HelloRequest;
  SpawnOffer: SpawnOffer1;
  Settings: Settings;
  Limits: Limits;
  HelloResponse: HelloResponse;
  SessionRegisterRequest: SessionRegisterRequest;
  SessionInfo: SessionInfo;
  SessionRegisterResponse: SessionRegisterResponse;
  HeartbeatRequest: HeartbeatRequest;
  HeartbeatResponse: HeartbeatResponse;
  HumanTurnRequest: HumanTurnRequest;
  HumanTurnResponse: HumanTurnResponse;
  SessionEndRequest: SessionEndRequest;
  SessionEndResponse: SessionEndResponse;
  Peer: Peer;
  MachineOffer: MachineOffer;
  PeersResponse: PeersResponse;
  SendRequest: SendRequest;
  EndpointRef: EndpointRef;
  SendResponse: SendResponse;
  DeliveryState: DeliveryState;
  DropReason: DropReason;
  StateReport: StateReport;
  IdleReport: IdleReport;
  AgentReport: AgentReport;
  Report: Report;
  ReportsRequest: ReportsRequest;
  ReportsResponse: ReportsResponse;
  SpawnClient: SpawnClient;
  SpawnRequest: SpawnRequest;
  StopRequest: StopRequest;
  AgentState: AgentState;
  AgentReason: AgentReason;
  AgentResult: AgentResult;
  AgentResponse: AgentResponse;
  EndpointEvent: EndpointEvent;
  MessageEvent: MessageEvent;
  DeliveryEvent: DeliveryEvent;
  LimitEvent: LimitEvent;
  IdleEvent: IdleEvent;
  SpawnEvent: SpawnEvent;
  StopEvent: StopEvent;
  AgentEvent: AgentEvent;
  StatusEvent: StatusEvent;
  SynchronizedEvent: SynchronizedEvent;
  RevokedEvent: RevokedEvent;
  SupersededEvent: SupersededEvent;
  PeerEvent: PeerEvent;
  EventStreamItem: EventStreamItem;
  NativeUserFrame: NativeUserFrame;
  NativeAddress: NativeAddress;
  NativeNotifyWhenIdle: NativeNotifyWhenIdle;
  NativeReceipt: NativeReceipt;
  NativeIdleNotice: NativeIdleNotice;
  HookInputUserPromptSubmit: HookInputUserPromptSubmit;
  HookInputPreToolUse: HookInputPreToolUse;
  HookInputStop: HookInputStop;
  HookInputStopFailure: HookInputStopFailure;
  HookInput: HookInput;
  HookOutputPreToolUse: HookOutputPreToolUse;
  NotHumanPromptPrefixes: NotHumanPromptPrefixes;
  LocalError: LocalError;
  DaemonStatus: DaemonStatus;
  LaneId: LaneId;
  McpListPeersArguments: McpListPeersArguments;
  McpSpawnAgentArguments: McpSpawnAgentArguments;
  McpStopAgentArguments: McpStopAgentArguments;
  McpSendMessageArguments: McpSendMessageArguments;
  McpSendToParentArguments: McpSendToParentArguments;
  McpListPeersResult: McpListPeersResult;
  McpSendResult: McpSendResult;
  McpSpawnAgentResult: McpSpawnAgentResult;
  McpStopAgentResult: McpStopAgentResult;
  McpSendToParentResult: McpSendToParentResult;
  McpCallToolResult: McpCallToolResult;
  TestKey: TestKey;
  MachineIdVector: MachineIdVector;
  SessionKeyVector: SessionKeyVector;
  RelaySocketVector: RelaySocketVector;
  NoticeIdVector: NoticeIdVector;
  LaneSocketVector: LaneSocketVector;
  SignatureVector: SignatureVector;
  EnvelopeInput: EnvelopeInput;
  EnvelopeVector: EnvelopeVector;
}
export interface Hop {
  /**
   * Messages delivered in this conversation since a human last took part, this one included when it is delivered; in a refusal or a limit event, the count reached, without the stopped message.
   */
  count: number;
  limit: number;
}
/**
 * Every hub error. `message` is written to be shown to Claude as it is; the daemon branches only on `error`.
 */
export interface ErrorBody {
  error: ErrorCode;
  message: string;
  protocol?: number;
  minProtocol?: number;
  minAmesh?: string;
  serverTime?: Ms;
  /**
   * Seconds.
   */
  retryAfter?: number;
  maxBytes?: number;
  candidates?: Address[];
  hop?: Hop;
  epoch?: Epoch;
  seq?: number;
}
export interface HelloInfo {
  protocol: number;
  minProtocol: number;
  /**
   * What the hub serves (open set) - agents, sessions, hop-limit, idle, spawn (A6), spawn-clients (A7), later ones.
   */
  features: string[];
  serverTime: Ms;
}
export interface HelloRequest {
  /**
   * 16 random bytes, base64url without padding, minted once per daemon process (contract.md section 5).
   */
  instance: string;
  /**
   * The epoch this process already holds; null at process start. Logged by the hub, which decides by `instance`.
   */
  resumeEpoch: Epoch | null;
  /**
   * True only on the first hello after the daemon process started.
   */
  takeover: boolean;
  amesh: {
    version: string;
    os: string;
    arch: string;
  };
  claudeCode: {
    /**
     * Claude Code versions seen in the registry of registered sessions.
     */
    versions: string[];
    /**
     * The registry's peerProtocol the daemon checked (R24).
     */
    peerProtocol: number;
    /**
     * The daemon never connects with a failed startup check.
     */
    nativeCheck: 'ok';
  };
  /**
   * What the daemon does (open set) - receipts, idle, human-turn, spawn (A6), later ones.
   */
  capabilities: string[];
  spawn?: SpawnOffer;
}
/**
 * Present exactly when capabilities names spawn; every hello carries the current offer (A6).
 */
export interface SpawnOffer {
  /**
   * The folder names a launch accepts, complete and sorted - the direct children of the daemon's spawn roots whose folder trust Claude Code has recorded under the given or the resolved path. Empty when the daemon has no root but still hosts launched agents. The first root wins a repeated name.
   */
  projects: string[];
  /**
   * The clients this machine can run an agent in, claude first; absent means claude only (A7).
   */
  clients?: SpawnClient[];
}
/**
 * What this machine launches agents in (A6).
 */
export interface SpawnOffer1 {
  /**
   * The folder names a launch accepts, complete and sorted - the direct children of the daemon's spawn roots whose folder trust Claude Code has recorded under the given or the resolved path. Empty when the daemon has no root but still hosts launched agents. The first root wins a repeated name.
   */
  projects: string[];
  /**
   * The clients this machine can run an agent in, claude first; absent means claude only (A7).
   */
  clients?: SpawnClient[];
}
/**
 * Timing pushed by the hub (L13). The daemon validates the whole object against these
 * bounds; on any violation or missing field it uses the defaults for all of them and logs
 * one warning (*proposed* bounds).
 */
export interface Settings {
  /**
   * Heartbeat period (L10).
   */
  heartbeatMs: number;
  /**
   * Reconnect after this long without stream bytes.
   */
  streamSilenceMs: number;
  backoffInitialMs: number;
  backoffMaxMs: number;
  /**
   * Connected time that resets the backoff.
   */
  backoffResetAfterMs: number;
  /**
   * Silence after an inbox write that means accepted (D25); above the 5 s after which Claude Code sends coalesced drop receipts (A1).
   */
  acceptWindowMs: number;
  requestTimeoutMs: number;
  /**
   * How long send_message waits for the hub's answer.
   */
  sendWaitMs: number;
}
/**
 * The hub's limits, informational for the daemon except maxTextBytes, which it checks before sending (32768 when missing or invalid). The outbox TTL and the delivered-id record's retention are built into the daemon at 24 h (N3), never read from queueTtlMs (A2).
 */
export interface Limits {
  /**
   * R10 (D42).
   */
  maxTextBytes: number;
  /**
   * D20.
   */
  hopLimit: number;
  /**
   * D19.
   */
  queueTtlMs: number;
  /**
   * Per target session (*proposed*).
   */
  offlineQueueMax: number;
  /**
   * R21 (D42); messages only, refused sends included.
   */
  machineRate: {
    limit: number;
    windowMs: number;
  };
  /**
   * L10.
   */
  keepaliveMs: number;
  /**
   * L10.
   */
  offlineAfterMs: number;
}
export interface HelloResponse {
  protocol: number;
  minProtocol: number;
  machine: {
    id: MachineId;
    /**
     * The enrolled machine name.
     */
    name: string;
  };
  epoch: Epoch;
  /**
   * The hub event log's id, minted with the log; a new log (another hub, a restored database) has a new id (contract.md section 10).
   */
  log: string;
  features: string[];
  settings: Settings;
  limits: Limits;
  serverTime: Ms;
}
export interface SessionRegisterRequest {
  epoch: Epoch;
  /**
   * The Claude Code session id (it changes on /clear), the stable Codex thread UUID or the agy conversation UUID (the thread ID until T3 Code's agy names its conversation).
   */
  sessionId: string;
  /**
   * The registry's name, before address normalisation.
   */
  name: string;
  /**
   * user or derived (open set).
   */
  nameSource: string;
  /**
   * The project name (contract.md section 7).
   */
  project: string;
  /**
   * An omitted registry status defaults to busy. Of explicit statuses, idle maps to idle and other nonempty strings map to busy. Later changes travel in the heartbeat (A2).
   */
  status: 'idle' | 'busy';
  /**
   * cli, sdk-cli, t3-code, codex or agy (open set).
   */
  entrypoint: string;
  /**
   * The Claude Code version, or an empty string for a Codex or agy session.
   */
  claudeCode: string;
  startedAt: Ms;
  /**
   * Only for an agent launched through the mesh, in every register of it (A6). An id the hub sent to this machine completes that launch, and the hub then uses its own launcher, not by. A register never fails because of this field.
   */
  spawn?: {
    /**
     * A message or frame id, RFC 4122 text form, lower case (it becomes the native msg_id).
     */
    id: string;
    /**
     * A peer address as the hub assigns it (D13): an agent "atlas", or a session "name@project" or "name@project:machine".
     */
    by: string;
  };
}
export interface SessionInfo {
  key: SessionKey;
  /**
   * A peer address as the hub assigns it (D13): an agent "atlas", or a session "name@project" or "name@project:machine".
   */
  address: string;
  name: string;
  project: string;
  machine: MachineName;
  status: string;
  registeredAt: Ms;
  /**
   * A peer address as the hub assigns it (D13): an agent "atlas", or a session "name@project" or "name@project:machine".
   */
  spawnedBy?: string;
}
export interface SessionRegisterResponse {
  session: SessionInfo;
}
export interface HeartbeatRequest {
  epoch: Epoch;
  /**
   * The persisted low-water mark (D39): every log event at or below it is fully handled; events above it may be too. Sets sent up to it.
   */
  cursor: number;
  /**
   * Every registered session of this machine, complete.
   */
  sessions: {
    key: SessionKey;
    status: 'idle' | 'busy';
  }[];
  spawn?: SpawnOffer2;
}
/**
 * What this machine launches agents in (A6).
 */
export interface SpawnOffer2 {
  /**
   * The folder names a launch accepts, complete and sorted - the direct children of the daemon's spawn roots whose folder trust Claude Code has recorded under the given or the resolved path. Empty when the daemon has no root but still hosts launched agents. The first root wins a repeated name.
   */
  projects: string[];
  /**
   * The clients this machine can run an agent in, claude first; absent means claude only (A7).
   */
  clients?: SpawnClient[];
}
export interface HeartbeatResponse {
  /**
   * Listed but not registered at the hub; the daemon registers them again.
   */
  unknown: SessionKey[];
  /**
   * Registered at the hub but missing from the list; the hub ended them (reason missing).
   */
  ended: SessionKey[];
  serverTime: Ms;
}
export interface HumanTurnRequest {
  epoch: Epoch;
  at: Ms;
  /**
   * prompt; later sources are additive.
   */
  source: string;
}
export interface HumanTurnResponse {
  /**
   * Conversations whose counter went to 0.
   */
  reset: number;
}
export interface SessionEndRequest {
  epoch: Epoch;
  reason: 'exited' | 'excluded' | 'not_hosted';
}
export interface SessionEndResponse {
  session: {
    key: SessionKey;
    status: 'ended';
  };
  /**
   * Messages queued for it, now dropped with reason ended.
   */
  dropped: number;
}
export interface Peer {
  /**
   * A peer address as the hub assigns it (D13): an agent "atlas", or a session "name@project" or "name@project:machine".
   */
  address: string;
  kind: Kind;
  /**
   * The agent's name, or the session part of the address.
   */
  name: string;
  /**
   * Null for agents.
   */
  machine: MachineName | null;
  /**
   * Null for agents.
   */
  project: string | null;
  /**
   * An agent is busy while any of its containers runs a turn, else idle; never offline while the hub answers (*proposed*).
   */
  status: string;
  lastSeen: Ms | null;
  /**
   * A peer address as the hub assigns it (D13): an agent "atlas", or a session "name@project" or "name@project:machine".
   */
  spawnedBy?: string;
}
export interface MachineOffer {
  name: MachineName;
  status: string;
  projects: string[];
  /**
   * As the machine's offer; absent means claude only (A7).
   */
  clients?: SpawnClient[];
}
export interface PeersResponse {
  peers: Peer[];
  /**
   * Every enrolled machine whose latest hello named the spawn capability, whatever the filter; from a hub that serves spawn (A6).
   */
  machines?: MachineOffer[];
  serverTime: Ms;
}
export interface SendRequest {
  epoch: Epoch;
  /**
   * A message or frame id, RFC 4122 text form, lower case (it becomes the native msg_id).
   */
  id: string;
  from: {
    session: SessionKey;
  };
  /**
   * A start names an address; a native reply names the endpoint it answers.
   */
  to:
    | {
        address: AddressInput;
      }
    | {
        endpoint: EndpointId;
      };
  /**
   * At least one non-whitespace character, at most maxTextBytes UTF-8 bytes, never starting with "/" after leading whitespace (R10, R11).
   */
  text: string;
  hopChain: HopChain;
  /**
   * The sender's real class (R13): from the envelope for a native reply, else from the session's latest hook input; null asserts none.
   */
  fromMode: FromMode | null;
  /**
   * Recorded in the log only; it never resets the hop counter (contract.md section 9, A1).
   */
  origin: 'human' | 'peer' | 'unknown';
  /**
   * Tell the sender when the target finishes the turn this message starts. Always false in v1: send_message has no notify_when_idle (A1).
   */
  notifyWhenIdle: boolean;
  /**
   * Carried both ways so error chains stop after one (r-nanoclaw).
   */
  failureNotice: boolean;
}
export interface EndpointRef {
  id: EndpointId;
  /**
   * What the receiving session sees as from-name.
   */
  name: string;
  /**
   * A peer address as the hub assigns it (D13): an agent "atlas", or a session "name@project" or "name@project:machine".
   */
  peer: string;
}
export interface SendResponse {
  message: {
    id: Uuid;
    /**
     * queued on first acceptance; the current state on a replay.
     */
    state: string;
    to: {
      address: Address;
      kind: Kind;
      status: PeerStatus;
    };
    endpoint: EndpointRef1;
    hop: Hop;
    createdAt: Ms;
    /**
     * Milliseconds since the Unix epoch.
     */
    expiresAt: number;
  };
}
/**
 * Where replies to this conversation come from, on this machine.
 */
export interface EndpointRef1 {
  id: EndpointId;
  /**
   * What the receiving session sees as from-name.
   */
  name: string;
  /**
   * A peer address as the hub assigns it (D13): an agent "atlas", or a session "name@project" or "name@project:machine".
   */
  peer: string;
}
export interface StateReport {
  kind: 'state';
  id: Uuid;
  /**
   * Claude Code uses <pid> + "-" + the first 8 hex of SHA-256(procStart). For a T3 Code session whose reported thread ID the daemon binds (see the t3Thread parameter), hash the ASCII bytes t3, one zero byte, and the thread ID with SHA-256 instead. Codex hashes its canonical thread UUID text with SHA-256. An Antigravity CLI conversation hashes the ASCII bytes agy, one zero byte, and its conversation UUID; in a T3 Code thread it uses the thread ID like Claude Code. An agent launched through the mesh hashes the ASCII bytes bg, one zero byte, and the session ID it was launched with, whatever its later process or session ID (A6). The decimal prefix is 2^32 plus the first four digest bytes as a big-endian unsigned integer. The suffix is bytes 4 through 7 as lowercase hex. This preserves the hub key grammar across resume and places thread-derived keys outside the kernel PID range.
   */
  session: string;
  state: 'accepted' | 'held' | 'delivered' | 'denied' | 'expired' | 'refused' | 'dropped' | 'unknown';
  reason: DropReason | null;
  at: Ms;
}
/**
 * The turn the message started has ended.
 */
export interface IdleReport {
  kind: 'idle';
  id: Uuid;
  session: SessionKey;
  at: Ms;
}
/**
 * The target's answer to a spawn or stop event (A6). starting is sent before anything is run, and the daemon goes on only if it is applied; repeating it for a launch or close already taken is applied again until that is final. Only the machine the event was sent to can report it. A started launch is reported by the agent's register, never here.
 */
export interface AgentReport {
  kind: 'agent';
  /**
   * A message or frame id, RFC 4122 text form, lower case (it becomes the native msg_id).
   */
  id: string;
  state: 'starting' | 'stopped' | 'failed';
  reason: AgentReason | null;
  message: string | null;
  known: string[];
  kept: string | null;
  at: Ms;
}
export interface ReportsRequest {
  epoch: Epoch;
  /**
   * @minItems 1
   * @maxItems 100
   */
  reports: [Report, ...Report[]];
}
export interface ReportsResponse {
  /**
   * One per report, in order.
   */
  results: {
    id: Uuid;
    /**
     * The message's state after the report; null for an id the hub does not know, a message not routed to this machine and session, or an agent report (only applied counts there; A6).
     */
    state: DeliveryState | null;
    /**
     * False when the message was already final, the id is unknown, or the message was not routed to the signing machine and this session (then state is null; A2).
     */
    applied: boolean;
  }[];
}
export interface SpawnRequest {
  epoch: Epoch;
  /**
   * A message or frame id, RFC 4122 text form, lower case (it becomes the native msg_id).
   */
  id: string;
  from: {
    session: SessionKey;
  };
  machine: MachineName;
  /**
   * One of the machine's offered projects; the target decides.
   */
  project: string;
  /**
   * The agent's name, before address normalisation.
   */
  name: string;
  /**
   * Passed to the client as it is; null leaves the machine's default.
   */
  model: string | null;
  /**
   * The coding agent a launch runs (A7; agy is A8).
   */
  client?: string;
  /**
   * The task, under the rules of SendRequest.text. The hub delivers it as the launcher's first message once the agent registers.
   */
  brief: string;
  /**
   * The launcher's real class, for the message the brief becomes.
   */
  fromMode: FromMode | null;
}
export interface StopRequest {
  epoch: Epoch;
  id: Uuid;
  from: {
    session: SessionKey;
  };
  address: AddressInput;
}
export interface AgentResult {
  id: Uuid;
  op: string;
  state: AgentState;
  /**
   * The agent; null until a launch starts.
   */
  address: Address | null;
  /**
   * Set exactly when state is failed.
   */
  reason: AgentReason | null;
  /**
   * Written to be shown to the asking agent as it is; set with reason.
   */
  message: string | null;
  /**
   * The projects the machine offers, for unknown_project and not_trusted; else empty.
   */
  known: string[];
  /**
   * After a close, the worktree Claude Code kept because its work is not saved elsewhere, or because it could not remove it; else null.
   */
  kept: string | null;
}
export interface AgentResponse {
  result: AgentResult;
}
/**
 * An endpoint this machine's sessions see messages from; announced as a log event before the first message that uses it, and again without an SSE id at every connect while it is open and lists a live key (the snapshot, contract.md section 10).
 */
export interface EndpointEvent {
  kind: 'endpoint';
  seq: number;
  id: EndpointId;
  name: string;
  peer: {
    address: Address;
    kind: Kind;
  };
  /**
   * The hub session's channel for an agent (peer, telegram, app); null for a session.
   */
  context: string | null;
  /**
   * This machine's non-ended sessions that are party to it; the endpoint closes when the last one ends (A2).
   */
  sessions: SessionKey[];
  state: string;
  createdAt: Ms;
  closedAt: Ms | null;
}
export interface MessageEvent {
  kind: 'message';
  seq: number;
  /**
   * A message or frame id, RFC 4122 text form, lower case (it becomes the native msg_id).
   */
  id: string;
  /**
   * Claude Code uses <pid> + "-" + the first 8 hex of SHA-256(procStart). For a T3 Code session whose reported thread ID the daemon binds (see the t3Thread parameter), hash the ASCII bytes t3, one zero byte, and the thread ID with SHA-256 instead. Codex hashes its canonical thread UUID text with SHA-256. An Antigravity CLI conversation hashes the ASCII bytes agy, one zero byte, and its conversation UUID; in a T3 Code thread it uses the thread ID like Claude Code. An agent launched through the mesh hashes the ASCII bytes bg, one zero byte, and the session ID it was launched with, whatever its later process or session ID (A6). The decimal prefix is 2^32 plus the first four digest bytes as a big-endian unsigned integer. The suffix is bytes 4 through 7 as lowercase hex. This preserves the hub key grammar across resume and places thread-derived keys outside the kernel PID range.
   */
  session: string;
  endpoint: EndpointRef2;
  text: string;
  hopChain: HopChain;
  /**
   * The sender's real class; null asserts none. Agents: bypass if nanoclaw's runner runs without prompts, else null (a build check in container/agent-runner).
   */
  fromMode: FromMode | null;
  hop: Hop;
  notifyWhenIdle: boolean;
  failureNotice: boolean;
  createdAt: Ms;
  expiresAt: Ms;
}
/**
 * from-session, from-name and the relay socket.
 */
export interface EndpointRef2 {
  id: EndpointId;
  /**
   * What the receiving session sees as from-name.
   */
  name: string;
  /**
   * A peer address as the hub assigns it (D13): an agent "atlas", or a session "name@project" or "name@project:machine".
   */
  peer: string;
}
/**
 * A state change of a message this machine sent.
 */
export interface DeliveryEvent {
  kind: 'delivery';
  seq: number;
  id: Uuid;
  /**
   * Claude Code uses <pid> + "-" + the first 8 hex of SHA-256(procStart). For a T3 Code session whose reported thread ID the daemon binds (see the t3Thread parameter), hash the ASCII bytes t3, one zero byte, and the thread ID with SHA-256 instead. Codex hashes its canonical thread UUID text with SHA-256. An Antigravity CLI conversation hashes the ASCII bytes agy, one zero byte, and its conversation UUID; in a T3 Code thread it uses the thread ID like Claude Code. An agent launched through the mesh hashes the ASCII bytes bg, one zero byte, and the session ID it was launched with, whatever its later process or session ID (A6). The decimal prefix is 2^32 plus the first four digest bytes as a big-endian unsigned integer. The suffix is bytes 4 through 7 as lowercase hex. This preserves the hub key grammar across resume and places thread-derived keys outside the kernel PID range.
   */
  session: string;
  to: {
    address: Address;
    endpoint: EndpointId;
  };
  state: DeliveryState;
  /**
   * A DropReason or a refusal code (unknown_session is in both sets, so anyOf; A2).
   */
  reason: DropReason | ErrorCode | null;
  /**
   * Display text for the notice.
   */
  message: string;
  at: Ms;
}
/**
 * A conversation reached the hop limit (D20).
 */
export interface LimitEvent {
  kind: 'limit';
  seq: number;
  session: SessionKey;
  endpoint: EndpointRef;
  hop: Hop;
  /**
   * The message that was not delivered.
   */
  stopped: {
    id: Uuid;
    direction: string;
  };
  message: string;
  at: Ms;
}
/**
 * The turn a notifyWhenIdle message started has ended.
 */
export interface IdleEvent {
  kind: 'idle';
  seq: number;
  /**
   * A message or frame id, RFC 4122 text form, lower case (it becomes the native msg_id).
   */
  id: string;
  /**
   * Claude Code uses <pid> + "-" + the first 8 hex of SHA-256(procStart). For a T3 Code session whose reported thread ID the daemon binds (see the t3Thread parameter), hash the ASCII bytes t3, one zero byte, and the thread ID with SHA-256 instead. Codex hashes its canonical thread UUID text with SHA-256. An Antigravity CLI conversation hashes the ASCII bytes agy, one zero byte, and its conversation UUID; in a T3 Code thread it uses the thread ID like Claude Code. An agent launched through the mesh hashes the ASCII bytes bg, one zero byte, and the session ID it was launched with, whatever its later process or session ID (A6). The decimal prefix is 2^32 plus the first four digest bytes as a big-endian unsigned integer. The suffix is bytes 4 through 7 as lowercase hex. This preserves the hub key grammar across resume and places thread-derived keys outside the kernel PID range.
   */
  session: string;
  peer: Address;
  at: Ms;
}
/**
 * Launch an agent on this machine (A6). Left out of a replay once the launch is final.
 */
export interface SpawnEvent {
  kind: 'spawn';
  seq: number;
  id: Uuid;
  launcher: EndpointRef3;
  project: string;
  name: string;
  model: string | null;
  /**
   * The coding agent a launch runs (A7; agy is A8).
   */
  client?: string;
  createdAt: Ms;
  /**
   * Milliseconds since the Unix epoch.
   */
  expiresAt: number;
}
/**
 * The launcher's conversation on this machine, minted with the launch: name is what the agent will see as from-name and what the note names; the agent's answers go to id.
 */
export interface EndpointRef3 {
  id: EndpointId;
  /**
   * What the receiving session sees as from-name.
   */
  name: string;
  /**
   * A peer address as the hub assigns it (D13): an agent "atlas", or a session "name@project" or "name@project:machine".
   */
  peer: string;
}
/**
 * Close a launched agent of this machine (A6). Left out of a replay once the close is final.
 */
export interface StopEvent {
  kind: 'stop';
  seq: number;
  id: Uuid;
  /**
   * Claude Code uses <pid> + "-" + the first 8 hex of SHA-256(procStart). For a T3 Code session whose reported thread ID the daemon binds (see the t3Thread parameter), hash the ASCII bytes t3, one zero byte, and the thread ID with SHA-256 instead. Codex hashes its canonical thread UUID text with SHA-256. An Antigravity CLI conversation hashes the ASCII bytes agy, one zero byte, and its conversation UUID; in a T3 Code thread it uses the thread ID like Claude Code. An agent launched through the mesh hashes the ASCII bytes bg, one zero byte, and the session ID it was launched with, whatever its later process or session ID (A6). The decimal prefix is 2^32 plus the first four digest bytes as a big-endian unsigned integer. The suffix is bytes 4 through 7 as lowercase hex. This preserves the hub key grammar across resume and places thread-derived keys outside the kernel PID range.
   */
  session: string;
  createdAt: Ms;
  expiresAt: Ms;
}
/**
 * The outcome of a launch or close this machine asked for (A6); the fields of AgentResult.
 */
export interface AgentEvent {
  kind: 'agent';
  seq: number;
  /**
   * Claude Code uses <pid> + "-" + the first 8 hex of SHA-256(procStart). For a T3 Code session whose reported thread ID the daemon binds (see the t3Thread parameter), hash the ASCII bytes t3, one zero byte, and the thread ID with SHA-256 instead. Codex hashes its canonical thread UUID text with SHA-256. An Antigravity CLI conversation hashes the ASCII bytes agy, one zero byte, and its conversation UUID; in a T3 Code thread it uses the thread ID like Claude Code. An agent launched through the mesh hashes the ASCII bytes bg, one zero byte, and the session ID it was launched with, whatever its later process or session ID (A6). The decimal prefix is 2^32 plus the first four digest bytes as a big-endian unsigned integer. The suffix is bytes 4 through 7 as lowercase hex. This preserves the hub key grammar across resume and places thread-derived keys outside the kernel PID range.
   */
  session: string;
  id: Uuid;
  op: string;
  state: AgentState;
  address: Address | null;
  reason: AgentReason | null;
  message: string | null;
  known: string[];
  kept: string | null;
  at: Ms;
}
/**
 * A directory entry changed; listed false means it left. Not a log event.
 */
export interface StatusEvent {
  kind: 'status';
  peer: Peer;
  listed: boolean;
}
/**
 * The replay is complete up to the log head seq. Counts as a handled event at its seq, so the low-water mark reaches that seq once every event below it is handled (D39).
 */
export interface SynchronizedEvent {
  kind: 'synchronized';
  seq: number;
}
/**
 * Sent, then the stream closes; every later request is 403 machine_revoked.
 */
export interface RevokedEvent {
  kind: 'revoked';
  machine: MachineId;
  message: string;
  at: Ms;
}
/**
 * Sent, then the stream closes; every later request is 409 superseded.
 */
export interface SupersededEvent {
  kind: 'superseded';
  epoch: Epoch;
  by: Epoch;
  message: string;
  at: Ms;
}
/**
 * A message into a session's inbox socket, one NDJSON line per connection: a delivery
 * (from a message event), a daemon notice, a lane frame, or a native reply read on a relay
 * socket. `content` is the canonical envelope (contract.md section 15). Only a notice with
 * no conversation relay (a start the hub refused after the tool answered) has no `from`,
 * in the frame and in the envelope. The inbox writer appends two LF characters and one reply
 * line before the closing tag. For a delivery from the hub it names the peer's address and the
 * conversation's endpoint id:
 * (amesh: <name> cannot see what you write here. To answer, call send_message with to="<address>" and reply_to="<endpoint id>".)
 * A same-machine conversation involving Codex or agy uses the message UUID as reply_to. For two Claude Code sessions it names only the address:
 * (amesh: <name> cannot see what you write here. To answer, call send_message with to="<address>".)
 * A sender with no assigned address gets the native line, SendMessage with the frame's exact
 * from address. send_message with reply_to is sent to that endpoint exactly as a native reply
 * on its relay socket would be, when this session is a party to it and `to` names its peer;
 * any other reply_to is ignored and the message goes to the address. Lane and notice rules
 * follow contract.md section 15.
 */
export interface NativeUserFrame {
  type: 'user';
  message: {
    role: 'user';
    content: string;
  };
  priority: 'next';
  /**
   * Equal to the envelope's from; absent only when the envelope has none.
   */
  from?: string;
  msgV: 1;
  /**
   * A message or frame id, RFC 4122 text form, lower case (it becomes the native msg_id).
   */
  msg_id: string;
}
/**
 * Asks the receiving session to answer with peer_idle_notice when the turn ends; sent from the same relay socket after the message. In v1 only lane mode sends it, to the child each time its registry status turns busy, and the answer becomes laneTurnEndFrame (contract.md section 18, A2).
 */
export interface NativeNotifyWhenIdle {
  type: 'control';
  action: 'notify_when_idle';
  /**
   * "uds:" + a socket path, characters outside [A-Za-z0-9:_/.-] percent-encoded, at most 300 characters.
   */
  from: string;
  /**
   * A message or frame id, RFC 4122 text form, lower case (it becomes the native msg_id).
   */
  msg_id: string;
  msgV: 1;
  /**
   * The sending session's real permission class (R13).
   */
  from_mode?: 'bypass' | 'prompting';
}
/**
 * A receipt for a frame the daemon wrote, correlated by orig_msg_id; read on the relay socket that posted.
 */
export interface NativeReceipt {
  type: 'control';
  action: 'peer_message_status';
  status: string;
  status_detail?: string;
  /**
   * Claude Code's sentence; logged, never parsed.
   */
  reason: string;
  /**
   * "uds:" + a socket path, characters outside [A-Za-z0-9:_/.-] percent-encoded, at most 300 characters.
   */
  from: string;
  orig_msg_id: Uuid;
  drop_reason?: string;
  /**
   * More ids a coalesced drop covers.
   */
  dropped_msg_ids?: Uuid[];
  msgV: 1;
  msg_id: Uuid;
}
/**
 * The answer to notify_when_idle, correlated by orig_msg_id to the subscription.
 */
export interface NativeIdleNotice {
  type: 'control';
  action: 'peer_idle_notice';
  orig_msg_id: Uuid;
  state: 'idle';
  finished_at: Ms;
  from: NativeAddress;
  from_mode: FromMode;
  msgV: 1;
  msg_id: Uuid;
}
/**
 * Claude Code's UserPromptSubmit hook input, as amesh hook forwards it (fields beyond these are ignored).
 */
export interface HookInputUserPromptSubmit {
  hook_event_name: 'UserPromptSubmit';
  /**
   * A cross-check only; identity is the kernel peer pid.
   */
  session_id: string;
  transcript_path?: string;
  cwd?: string;
  prompt_id?: string;
  permission_mode?: string;
  prompt: string;
  session_title?: string;
}
/**
 * Claude Code's PreToolUse hook input. agent_id is present only inside a subagent (s-edge Q2).
 */
export interface HookInputPreToolUse {
  hook_event_name: 'PreToolUse';
  session_id: string;
  cwd?: string;
  permission_mode?: string;
  agent_id?: string;
  agent_type?: string;
  tool_name: string;
  tool_input?: {
    [k: string]: unknown;
  };
  tool_use_id?: string;
}
/**
 * Claude Code's Stop hook input, passed only to launched agents through --settings (A6). The turn's answer is last_assistant_message.
 */
export interface HookInputStop {
  hook_event_name: 'Stop';
  session_id: string;
  transcript_path?: string;
  cwd?: string;
  permission_mode?: string;
  stop_hook_active?: boolean;
  last_assistant_message?: string;
  /**
   * Work still in flight; a non-empty list adds a line to the answer.
   */
  background_tasks?: {
    [k: string]: unknown;
  }[];
  session_crons?: {
    [k: string]: unknown;
  }[];
}
/**
 * Claude Code's StopFailure hook input: the turn ended on an API error (A6).
 */
export interface HookInputStopFailure {
  hook_event_name: 'StopFailure';
  session_id: string;
  transcript_path?: string;
  cwd?: string;
  permission_mode?: string;
  /**
   * The error type, such as rate_limit (open set).
   */
  error: string;
  error_details?: string;
  /**
   * The error text shown in the conversation.
   */
  last_assistant_message?: string;
}
/**
 * The R15 deny, printed by amesh hook for a subagent's amesh tool call, or, in the M1 trial, for its native SendMessage to an amesh relay.
 */
export interface HookOutputPreToolUse {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse';
    permissionDecision: 'deny';
    permissionDecisionReason: string;
  };
}
export interface LocalError {
  /**
   * not_in_session: the walk found no live registry entry; excluded: a mesh pipe under AMESH_EXCLUDE or from a config dir other than the first in AMESH_CLAUDE_CONFIG_DIRS; bad_request.
   */
  error: string;
  message: string;
}
export interface DaemonStatus {
  daemon: {
    version: string;
    pid: number;
    startedAt: Ms;
  };
  /**
   * Null before enrollment.
   */
  machine: {
    id: MachineId;
    name: MachineName;
  } | null;
  hub: {
    state: string;
    since: Ms;
    epoch: Epoch | null;
    cursor: number;
    /**
     * Why it halted (contract.md section 14).
     */
    halt: ErrorBody | null;
  };
  /**
   * The Claude config dirs (AMESH_CLAUDE_CONFIG_DIRS) followed by the Codex homes (AMESH_CODEX_HOMES) the daemon scans, and the live registry entries in each.
   */
  configDirs: {
    path: string;
    sessions: number;
  }[];
  sessions: {
    key: SessionKey;
    address: Address;
    status: PeerStatus;
    role: 'member';
  }[];
  lanes: {
    id: LaneId;
    relay: NativeAddress;
    parent: {
      name: string;
      /**
       * The --parent argument the lane is keyed on.
       */
      sessionId: string;
    };
    child: {
      name: string;
      sessionId: string;
      configDir: string;
    };
  }[];
  outbox: {
    count: number;
    oldestAt: Ms | null;
  };
  /**
   * Messages written whose final state is not known yet.
   */
  open: {
    count: number;
  };
  /**
   * Plain warnings, such as a registered session on a Claude Code version the end-to-end test has not passed on (R24).
   */
  warnings?: string[];
}
export interface McpListPeersArguments {
  /**
   * Optional: "@project" or "@project:machine" to list only that project's sessions.
   */
  filter?: string;
  /**
   * Optional: true also lists the projects each machine can launch agents in.
   */
  projects?: boolean;
}
export interface McpSpawnAgentArguments {
  /**
   * Project folder name on that machine; list_peers(projects=true) names them.
   */
  project: string;
  /**
   * Short name for the agent; it becomes part of its address.
   */
  name: string;
  /**
   * The task, plain text, at most 32 KiB. The agent sees nothing else of your conversation.
   */
  brief: string;
  /**
   * Machine to run on. Default: this machine.
   */
  machine?: string;
  /**
   * Coding agent to run: claude, codex or agy. Default: claude.
   */
  client?: 'claude' | 'codex' | 'agy';
  /**
   * Model alias or id of that client. Default: the machine's own default.
   */
  model?: string;
}
export interface McpStopAgentArguments {
  /**
   * Address of an agent that list_peers shows with spawned_by.
   */
  address: string;
}
export interface McpSendMessageArguments {
  /**
   * Peer address from list_peers or from the reply line of a peer message.
   */
  to: string;
  /**
   * Plain text, at most 32 KiB.
   */
  message: string;
  /**
   * Only when answering a peer message: the reply_to value from its final amesh line. Keeps the answer in that conversation.
   */
  reply_to?: string;
}
export interface McpSendToParentArguments {
  /**
   * Plain text, at most 32 KiB.
   */
  message: string;
}
/**
 * Hub agents and remote sessions from the hub directory, plus other local mesh members with assigned addresses, including retained idle T3 threads. The caller is omitted.
 */
export interface McpListPeersResult {
  you: {
    name: Address;
    project: string;
    machine: MachineName;
  };
  peers: {
    /**
     * A peer address as the hub assigns it (D13): an agent "atlas", or a session "name@project" or "name@project:machine".
     */
    name: string;
    kind: Kind;
    machine: string | null;
    project: string | null;
    status: PeerStatus;
    /**
     * RFC 3339 UTC, readable for Claude (*proposed*).
     */
    last_seen: string | null;
    /**
     * A peer address as the hub assigns it (D13): an agent "atlas", or a session "name@project" or "name@project:machine".
     */
    spawned_by?: string;
  }[];
  /**
   * Machines that launch agents, this one first; only where spawn_agent is offered (A6).
   */
  machines?: {
    name: MachineName;
    status: string;
    /**
     * Only with projects=true.
     */
    projects?: string[];
    /**
     * Coding agents that spawn_agent can run there (A7).
     */
    clients?: string[];
  }[];
  /**
   * Present when the hub is unreachable or the daemon halted. Hub statuses may be stale. Local sessions come from the registry.
   */
  stale?: string;
}
/**
 * The MCP CallToolResult the daemon returns: one text content holding the result's JSON, the same object as structuredContent, isError false (mirrored from the MCP spec).
 */
export interface McpCallToolResult {
  /**
   * @minItems 1
   * @maxItems 1
   */
  content: [
    {
      type: 'text';
      text: string;
    },
    ...{
      type: 'text';
      text: string;
    }[],
  ];
  structuredContent: {
    [k: string]: unknown;
  };
  isError: false;
}
/**
 * A throwaway P-256 key for contract tests only (the app contract's). It protects nothing.
 */
export interface TestKey {
  note?: string;
  privateKeyPkcs8Pem: string;
  publicKeySpki: string;
}
export interface MachineIdVector {
  rule: string;
  publicKeySpki: string;
  machineId: MachineId;
}
export interface SessionKeyVector {
  rule: string;
  pid: number;
  procStart: string;
  sessionKey: SessionKey;
}
export interface RelaySocketVector {
  rule: string;
  machineId: MachineId;
  endpointId: EndpointId;
  path: string;
  address: NativeAddress;
}
/**
 * A notice's msg_id, derived from what caused it, so a replayed event writes no second notice (contract.md section 15).
 */
export interface NoticeIdVector {
  rule: string;
  namespace: Uuid;
  machineId: MachineId;
  /**
   * The hub event log's id, minted with the log; a new log (another hub, a restored database) has a new id (contract.md section 10).
   */
  log: string;
  /**
   * The event seq in decimal, or the message id for an outbox notice.
   */
  source: string;
  /**
   * The event kind (delivery, limit, idle), or outbox (an outbox notice or a refused native reply).
   */
  kind: string;
  msgId: Uuid;
}
export interface LaneSocketVector {
  rule: string;
  parentArgument: string;
  childSessionId: string;
  machineId: MachineId;
  laneId: LaneId;
  path: string;
}
/**
 * A signed request; signatureValid says whether s verifies against testKey over canonical.
 */
export interface SignatureVector {
  name: string;
  protocol: number;
  method: 'GET' | 'POST' | 'PUT';
  target: string;
  /**
   * The exact body bytes (UTF-8); empty for a GET.
   */
  body: string;
  /**
   * Unix seconds.
   */
  ts: number;
  nonce: string;
  machineId: MachineId;
  bodyHash: string;
  canonical: string;
  signature: string;
  authorization: string;
  signatureValid: boolean;
  note?: string;
}
export interface EnvelopeInput {
  body: string;
  from?: NativeAddress;
  fromSession?: string;
  hopChain?: HopChain;
  fromName?: string;
  fromMode?: FromMode;
}
/**
 * Renderer input and the canonical envelope it must produce byte for byte (the Go renderer and the startup check test both).
 */
export interface EnvelopeVector {
  name: string;
  input: EnvelopeInput;
  content: string;
  attributed: boolean;
  note?: string;
}

export const PeerStatus = { idle: 'idle', busy: 'busy', offline: 'offline' } as const;
export const Kind = { agent: 'agent', session: 'session', codex: 'codex', agy: 'agy' } as const;
export const ErrorCode = {
  bad_request: 'bad_request',
  bad_body: 'bad_body',
  empty_text: 'empty_text',
  slash_command: 'slash_command',
  bad_address: 'bad_address',
  bad_cursor: 'bad_cursor',
  bad_signature: 'bad_signature',
  unknown_machine: 'unknown_machine',
  stale_timestamp: 'stale_timestamp',
  replayed: 'replayed',
  machine_revoked: 'machine_revoked',
  not_member: 'not_member',
  not_a_party: 'not_a_party',
  not_found: 'not_found',
  not_running: 'not_running',
  unknown_session: 'unknown_session',
  unknown_endpoint: 'unknown_endpoint',
  ambiguous: 'ambiguous',
  id_conflict: 'id_conflict',
  hop_limit: 'hop_limit',
  queue_full: 'queue_full',
  machine_in_use: 'machine_in_use',
  superseded: 'superseded',
  too_large: 'too_large',
  protocol: 'protocol',
  upgrade_required: 'upgrade_required',
  rate_limited: 'rate_limited',
  machine_not_found: 'machine_not_found',
  machine_offline: 'machine_offline',
  spawn_unsupported: 'spawn_unsupported',
  not_spawned: 'not_spawned',
  internal: 'internal',
  unavailable: 'unavailable',
} as const;
export const SessionInfoStatus = { idle: 'idle', busy: 'busy', offline: 'offline', ended: 'ended' } as const;
export const MachineOfferStatus = { online: 'online', offline: 'offline' } as const;
export const DeliveryState = {
  queued: 'queued',
  sent: 'sent',
  accepted: 'accepted',
  held: 'held',
  delivered: 'delivered',
  denied: 'denied',
  expired: 'expired',
  refused: 'refused',
  dropped: 'dropped',
  unknown: 'unknown',
} as const;
export const DropReason = {
  'rate-limited': 'rate-limited',
  'queue-full': 'queue-full',
  duplicate: 'duplicate',
  'hop-loop': 'hop-loop',
  'hop-runaway': 'hop-runaway',
  oversized: 'oversized',
  session_gone: 'session_gone',
  unknown_session: 'unknown_session',
  queue_expired: 'queue_expired',
  ended: 'ended',
  interrupted: 'interrupted',
  route_failed: 'route_failed',
} as const;
export const SpawnClient = { claude: 'claude', codex: 'codex', agy: 'agy' } as const;
export const AgentState = { pending: 'pending', started: 'started', stopped: 'stopped', failed: 'failed' } as const;
export const AgentReason = {
  unknown_project: 'unknown_project',
  not_trusted: 'not_trusted',
  limit: 'limit',
  launch_failed: 'launch_failed',
  stop_failed: 'stop_failed',
  launcher_gone: 'launcher_gone',
  not_started: 'not_started',
  timed_out: 'timed_out',
} as const;
export const AgentResultOp = { spawn: 'spawn', stop: 'stop' } as const;
export const EndpointEventState = { open: 'open', closed: 'closed' } as const;
export const LimitEventStoppedDirection = { in: 'in', out: 'out' } as const;
export const AgentEventOp = { spawn: 'spawn', stop: 'stop' } as const;
export const NativeReceiptStatus = {
  held: 'held',
  delivered: 'delivered',
  denied: 'denied',
  expired: 'expired',
  dropped: 'dropped',
} as const;
export const NativeReceiptStatusDetail = { refused: 'refused' } as const;
export const NativeReceiptDropReason = {
  'rate-limited': 'rate-limited',
  'queue-full': 'queue-full',
  duplicate: 'duplicate',
  'hop-loop': 'hop-loop',
  'hop-runaway': 'hop-runaway',
} as const;
export const LocalErrorError = {
  not_in_session: 'not_in_session',
  excluded: 'excluded',
  bad_request: 'bad_request',
} as const;
export const DaemonStatusHubState = { connected: 'connected', connecting: 'connecting', halted: 'halted' } as const;
export const McpListPeersResultMachinesItemStatus = { online: 'online', offline: 'offline' } as const;
