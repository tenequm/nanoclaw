---
name: add-voice-mode
description: Add voice calls with a real NanoClaw agent through LiveKit and Gemini. Installs the voice-mode host adapter, browser page, worker, sealed call lines and role-based /voice commands. Use when an operator wants to talk to an agent by voice.
---

# Add voice mode

A private browser link calls the agent in one of its chats. Speech becomes a
normal agent message; the real agent's reply is spoken in full. The worker
uses [LiveKit](https://docs.livekit.io/) for audio and
[Gemini](https://ai.google.dev/gemini-api/docs/live) for transcription and speech.
The host and worker run outside the agent container. No separate voice model
stands in for the agent.

This distribution targets the public NanoClaw fork with its host command,
prewarm and delivery foundations. Use the fork's
[main branch](https://github.com/tenequm/nanoclaw/tree/main).
Do not copy it into an unrelated upstream checkout: its core boundaries differ.
The build below checks those dependencies. Applying this skill never merges,
deploys a server, or changes an existing call-link token.

Calls have automatic and manual review modes. Automatic mode starts with the
wake gate on: say the configured acoustic phrase, or `hey <agent>` when the
model is off, then a spoken send word. The page can turn wake off so pauses
send. Manual mode lets the caller read and send or discard a draft. The caller
is not transcribed while the agent speaks. Follow-up turns while it works,
live captions, cues, reconnect grace and agent prewarm are included.

You need a reachable LiveKit server or Cloud project, its API key and secret,
a Gemini key for the configured models, and an HTTPS origin for the page.
Use a reverse proxy or Tailscale Serve; the microphone works only on HTTPS
or localhost. Self-hosted LiveKit must expose signaling and its configured
UDP/TURN transports; proxying the page alone does not make media reachable.
Follow the [LiveKit deployment guide](https://docs.livekit.io/home/self-hosting/deployment/).

## Apply

### 1. Copy the implementation and tests

Use `git fetch origin main`, with `origin` pointing at the fork above. For
every path in the following list, create its parent directory and copy with
`git show origin/main:<path> > <path>`.
Stop on any failed fetch or copy; never leave empty source files. Reapplying
these files is safe. Preserve agent vocabulary and local configuration.

```nc:copy from-branch:main
src/channels/meet-recall.test.ts
src/channels/meet-recall.ts
src/channels/voice-mode-adapter.test.ts
src/channels/voice-mode-call-session.test.ts
src/channels/voice-mode-chat.ts
src/channels/voice-mode-command.test.ts
src/channels/voice-mode-command.ts
src/channels/voice-mode-line-roles.test.ts
src/channels/voice-mode-line.ts
src/channels/voice-mode-livekit.test.ts
src/channels/voice-mode-livekit.ts
src/channels/voice-mode-meet.test.ts
src/channels/voice-mode-meet.ts
src/channels/voice-mode-page.test.ts
src/channels/voice-mode-page.ts
src/channels/voice-mode-protocol.ts
src/channels/voice-mode-registration.test.ts
src/channels/voice-mode-review-page.test.ts
src/channels/voice-mode-route.test.ts
src/channels/voice-mode-route.ts
src/channels/voice-mode-tts-catalog.test.ts
src/channels/voice-mode-tts-catalog.ts
src/channels/voice-mode-tts.fixtures.json
src/channels/voice-mode.ts
src/voice-mode-gemini-live.test.ts
src/voice-mode-gemini-live.ts
src/voice-mode-tts.test.ts
src/voice-mode-tts.ts
src/voice-mode-wakeword.test.ts
src/voice-mode-wakeword.ts
src/voice-mode-worker.test.ts
src/voice-mode-worker.ts
src/db/voice-mode-lines.ts
src/secret-seal.test.ts
src/secret-seal.ts
assets/meet-recall-bridge/index.html
assets/voice-mode-wakeword/LICENSE
assets/voice-mode-wakeword/NOTICE
assets/voice-mode-wakeword/embedding_model.onnx
assets/voice-mode-wakeword/hey_livekit.onnx
assets/voice-mode-wakeword/melspectrogram.onnx
src/voice-mode-wakeword-fixtures/negative.wav
src/voice-mode-wakeword-fixtures/positive.wav
```

The `voice_mode_lines` table registers its own named migrations through core.

Append `import './voice-mode.js';` to `src/channels/index.ts` once:

```nc:append to:src/channels/index.ts
import './voice-mode.js';
```

This fork exports the router's `deliverToAgent`, supports `onStored` and
host-addressed events, expedited reply delivery and the `voice-call` wake.
The native Telegram command delegates to the adapter's command handler and
gives it an ephemeral sender-only reply; `/voice` is registered as an
ephemeral command in the Telegram menus (`scope-sync.ts`).
The registration, router and native command tests guard these connections.

Copy resident agent guidance separately so an implementation repair can
preserve customized prose:

```nc:copy from-branch:main
container/skills/voice-mode-formatting/instructions.md
```

An explicit group skill list must include `voice-mode-formatting`.
The host composes the instructions into the project document only for agents
that take calls (those with a voice-mode line); a listed
skill on any other agent composes nothing. A first line for a running agent
reaches its instructions on the next spawn.

### 2. Install dependencies and build

The fork pins these dependencies. If applying to a compatible checkout that
lacks them, install the exact versions. Do not bypass its package release-age
or approved build-script policies.

```nc:dep
@google/genai@2.32.0
@livekit/agents@1.12.1
@livekit/agents-plugin-elevenlabs@1.12.1
@livekit/agents-plugin-google@1.12.1
@livekit/agents-plugin-openai@1.12.1
@livekit/agents-plugin-silero@1.12.1
@livekit/rtc-node@1.2.3
livekit-server-sdk@2.20.1
onnxruntime-node@1.24.3
ws@8.22.1
zod@4.6.5
```

Silero and the acoustic wake models use the packaged ONNX CPU runtime. The
bundled models' license and attribution travel with their assets. A custom
acoustic model stays operator-owned and must not be committed.

Build the host and run all voice integration tests:

```nc:run effect:build
pnpm run build
```

```nc:run effect:test
pnpm exec vitest run src/channels/voice-mode*.test.ts src/voice-mode*.test.ts src/modules/meet-jev src/webhook-server-upgrade.test.ts
```

The page is already generated. To change it, run `pnpm build` in
`.claude/skills/add-voice-mode/ui`; the emitter writes
`src/channels/voice-mode-page.ts`. Never edit that bundle by hand. Its
source-hash test must pass.

## Connect

Ask for the LiveKit signaling URL, API key and secret, the Gemini key, and
whether to offer ElevenLabs voices too (its key is optional). Reuse existing
values; secret values go directly into `.env`, never into logs, agent messages
or a report. Do not export the whole file to worker children.

```nc:prompt livekit_url validate:^wss?://\S+$ normalize:trim
What is the LiveKit signaling URL reachable by the caller?
```

```nc:prompt livekit_api_key validate:^\S{3,}$ normalize:trim
What is the LiveKit API key?
```

```nc:prompt livekit_api_secret secret validate:^\S{16,}$ normalize:trim
Supply the LiveKit API secret.
```

```nc:prompt gemini_api_key secret validate:^\S{20,}$ normalize:trim
Supply a Gemini API key with transcription and speech access.
```

```nc:prompt elevenlabs validate:^(yes|no)$ normalize:lower
Offer ElevenLabs voices to the lines as well? Answer yes or no.
```

```nc:prompt elevenlabs_api_key secret validate:^\S{20,}$ normalize:trim when:elevenlabs=yes
Supply an ElevenLabs API key with text-to-speech and voices read access.
```

```nc:env-set
LIVEKIT_URL={{livekit_url}}
LIVEKIT_API_KEY={{livekit_api_key}}
LIVEKIT_API_SECRET={{livekit_api_secret}}
VOICE_MODE_GEMINI_API_KEY={{gemini_api_key}}
```

```nc:env-set when:elevenlabs=yes
VOICE_MODE_ELEVENLABS_API_KEY={{elevenlabs_api_key}}
```

Only `VOICE_MODE_*` names are read: rename an existing `GEMINI_API_KEY` or
`VOICE_*` setting to its `VOICE_MODE_*` name.

Call links are stored sealed under the host-wide `NANOCLAW_ENCRYPTION_KEY`, so
`/voice` can show a caller their link again. If `.env` has none yet, add one:
32 random bytes as base64 (`openssl rand -base64 32`), written straight into
`.env` without printing it, and kept in the operator's secret store. Never
replace an existing key: links sealed under it could no longer be shown. Without
the key calls still work, but `/voice` neither shows nor mints links.

The page listens on `127.0.0.1:3100` (`VOICE_MODE_PORT`, and
`VOICE_MODE_PAGE_HOST` for another bind address), and also under `/voice` on
the existing host webhook port. `VOICE_MODE_PORT=off` (or `0`) turns the
separate listener off when the front already forwards `/voice` to the webhook
port. When the default port is taken, the host logs it and serves the page on
the webhook port only; when an explicit `VOICE_MODE_PORT` cannot bind, setup
fails and voice-mode does not start.
A container proxy that cannot reach loopback needs the listener bound
to an address it can reach, plus the trusted-proxy settings below. Worker
routes live only on the host port under `/webhook/voice-mode/livekit/agent/`;
never proxy them: a worker request with `X-Forwarded-For` or `Forwarded` is
refused. Browser routes live only under `/voice`; nothing is served under
`/webhook/voice/`.

For Tailscale Serve, mount only the page prefix and repeat it in the target
because Serve strips the mount prefix:

```bash
tailscale serve --bg --set-path=/voice http://127.0.0.1:3100/voice
```

For a local test use `http://localhost:3100`. For a remote caller, choose the
HTTPS origin of that front, without a path:

```nc:prompt public_url validate:^https?://\S+$ normalize:rstrip-slash
What HTTPS origin reaches the page server? Use http://localhost:3100 for a local test.
```

```nc:env-set
VOICE_MODE_PUBLIC_URL={{public_url}}
```

A container reverse proxy must be explicitly trusted. Use its own `/32` or
the narrowest required subnet in `VOICE_MODE_TRUSTED_PROXY_CIDRS`, and the
permitted caller ranges in `VOICE_MODE_ALLOWED_CLIENT_CIDRS`. Forward the
real caller in `X-Forwarded-For`. The host uses the rightmost untrusted hop;
a caller cannot prepend an allowed address. Invalid CIDRs match nothing.
A listed loopback proxy is held to the caller allowlist too. Without a
caller allowlist, a trusted proxy may forward any client. Loopback peers
remain admitted unless explicitly trusted with caller restrictions.
`VOICE_MODE_ALLOW_NON_LOOPBACK=1` disables the peer gate for local development.
Worker routes always require the `/webhook/voice-mode/` prefix, a per-call
secret and no forwarding header, and otherwise loopback.

## Start the host and worker, then create a line

Restart the host after configuration. Start the worker from the checkout:

```nc:run effect:restart
bash setup/lib/restart.sh
```

```bash
pnpm run voice-mode-worker
```

Host and worker must be the same build. Both read `.env` when they start (the
worker in each job process): restart the host and worker after changing
settings. For a persistent Linux worker, create
`~/.config/systemd/user/nanoclaw-voice-mode-worker.service` with the checkout's
actual absolute path in `WorkingDirectory` and the installed Node in
`ExecStart`:

```ini
[Unit]
Description=NanoClaw voice mode worker
After=network-online.target

[Service]
WorkingDirectory=%h/nanoclaw
ExecStart=/usr/bin/env node dist/voice-mode-worker.js start
Restart=on-failure
TimeoutStopSec=90

[Install]
WantedBy=default.target
```

Then `systemctl --user daemon-reload` and
`systemctl --user enable --now nanoclaw-voice-mode-worker.service`.
Use the install's own host service name, discovered through
`setup/lib/install-slug.sh`. On macOS a worker LaunchAgent should use the
absolute Node path and checkout working directory, with label
`com.nanoclaw-voice-mode-worker`; do not use `EnvironmentVariables` to copy
secrets. Both processes read their settings directly from `.env`.
A worker started in a terminal stops with Ctrl-C.

Run `/voice` in an existing chat wired to the agent, as a known owner or
scoped/global admin. Slack callers type `!voice`. First use creates the
agent's line, makes the sender its caller and shows its secret link; later
`/voice` by the caller shows the same link again and moves the call chat here,
ending no call. One line per agent: a line's link and call chat belong to its
caller, and any other admin is told whose line it is. `/voice new` re-mints the
sender's own link and ends calls made with the old one. In a group the link
reaches only the sender: on Telegram as an ephemeral reply (`/voice` is an
ephemeral command), elsewhere or when that fails in their DM, and without a
reachable DM the answer carries no link. A link minted before links were
sealed shows after its next call. Do not paste links into shared chats, agent
messages or logs.

With the Jev gate's `JEV_API_KEY` set, a line's calls run the meet-jev loop
(`src/modules/meet-jev/`) by default: the agent decides from the conversation
when to answer, with no review mode or spoken commands. `/voice plain` turns the
line to the wake phrase and send word until the caller sends `/voice` (or
`/voice jev`) again; that opt-out lives in host memory, so a host restart
returns the line to jev. A client's `?jev=0` on `livekit/token` makes one call
plain, and `?jev=1` one jev call. Without the key every call is plain.

On a Jev voice call, enable **Listen until over** to dictate across pauses.
The agent waits for a send word, the same words and rules as auto mode's:
`zulu` or `прийом` at the end of an utterance (in either script), `copy` or
`copy that` only as their own sentence. It receives one message with the
marker removed. A marker alone releases a pending draft
and is silent when the draft is empty. Switching the mode off sends the draft
once the utterance being said ends.
At call end, unfinished words are posted to the caller's thread unless access
was revoked. At hangup the worker waits up to 3 s for outstanding finals, so a
marker said just before it still sends the turn.
Replies are spoken and the caller can interrupt them or say
`stop`. Typing, the working indicator and the end-of-turn cue stay silent.
The mode starts off on each call. Meetings use their usual Jev policy.

Outside listening mode the spoken commands are experimental and off by
default: with `VOICE_MODE_JEV_COMMANDS=1`, Jev is also offered `send` (a send
word ends the turn now) and `discard` (a discard phrase drops the words not
sent yet, or takes back an answer on its way), and the call plays their cues.
Off, a Jev voice call outside listening mode decides as before the commands
existed: the same four-option request, no command cues. Listening mode's
release and discard work either way.

Jev app calls advertise commands version `3`. The app sends `listenUntilOver`
with its settings and shows the toggle when the reply contains both the current
boolean and the display list `overWords` (the send words, `zulu` first).
Omitting the switch keeps its value.

If the speaker who prompted an answer continues before playback, the host holds
the reply's first audio through their final transcript; one that never comes
counts as heard so far once the boundary timer fires. Jev judges the original
request and the continuation together. An answer replaces the pending turn, a
stop drops it, and an acknowledgement alone releases the original answer. When
Jev chooses silence, or nothing new is left to judge (a cough, words held over
a playing line), the answer is released after a few seconds of quiet, and when
Jev fails at once; either way it goes through the usual answer-ready check. The worker synthesizes a held reply meanwhile. Before its first audio,
each queued line waits for the host to confirm it can play. Fresh caller
speech invalidates that confirmation.

An agent processing two wakes in the same session can answer the newer one
under the earlier turn's tag. The first reply to an older turn stays in chat,
as for any replaced turn. A further reply to that turn, written after the
session stored the latest wake while it still has no answer, answers the latest
wake and goes through the usual speech check. A reply delayed in chat delivery
stays in chat, and `[silent]` never answers the newer wake. The agent's call
window labels chat-only replies `[shown, not spoken]`; Jev's window leaves them
out.

With one human in the room (a jev voice call, or a meeting down to one
person) the loop answers more readily, by the `oneCaller` block in
`src/modules/meet-jev/policy.ts`. Jev gets the one-person policy paragraph.
The caller's pieces split by a pause are joined into one `latest`, back to
their last answered turn or the agent's last line, across pauses up to 10
seconds. The agent answers when Jev gives `answer` a probability of at least
0.3 while the agent is idle, whatever the top choice is unless it is `stop`,
and `continue` takes 0.5. The agent's name alone ("Dan", "Hey Dan.") wakes it
without a Jev call unless an answer is already on its way.

On a Jev voice call, 300 ms of caller speech pauses the playing line. The
worker asks Jev the dedicated `barge_in` question on each changed partial
with words and on the final while paused. Identical text shares an in-flight
request. Jev sees the conversation, the part of the agent's line already
heard, and the caller's latest words. Only a verdict for the current text
and pause can affect playback.

At `p(yield) >= 0.6` the line is cut and the caller's words go to ordinary
turn handling. A yield for words the current ones still begin with acts at
once. At `p(keep_talking) >= 0.7` the line resumes where it stopped once
the caller's speech ends and its final is in: a final with the same letters
and digits resumes at once, a final with more words is asked about again.
The acknowledgement stays in the transcript. Between those thresholds, on a
host error, after 1500 ms without a verdict, or when the quiet timer, the
maximum pause or a new speech ends the wait, `takesTurn` checks the current
text. A word besides acknowledgements and hums cuts the line. Without a keep
verdict, two seconds of quiet resume playback. A pause lasts at most ten
seconds. Words still undecided when the line ends another way (a host stop,
a revoke, a failure) go to ordinary turn handling. Barge-in requests have
their own per-call cap of 30 a minute, so they never use up the turn
judges'; past it the word list decides. The worker logs each decision
(`the overlap is decided`, with its outcome and source).

On a Jev voice call the caller's words also need Silero's evidence that they
are real speech, because speech recognition writes phrases on noise (a
passing car became "You are welcome." and cut the agent). The worker counts
each speech's 32 ms VAD windows with a probability of at least 0.95
(`JEV_EVIDENCE_P`), from the start of the transcription's pre-roll:

| Use                                                                                                                                                                                                                                                   | Windows needed |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| The whole segment: a turn, a wake, the thread transcript (`JEV_SPEECH_EVIDENCE_WINDOWS`)                                                                                                                                                              | 3              |
| A partial that cuts the line or is asked about (`JEV_BARGE_EVIDENCE_WINDOWS`)                                                                                                                                                                         | 4              |
| A whole text in `JEV_PHANTOM_PHRASES` ("you are welcome", "thanks for watching", "subtitles by", a bare "you", "дякую за перегляд", "продолжение следует", and the like), and any partial before it is shown or sent (`JEV_PHANTOM_EVIDENCE_WINDOWS`) | 10             |

A segment without the evidence is noise. It never cuts or wakes the agent,
never reaches the host or Jev, and never shows in the call's transcript.
Over a playing line it keeps the line paused or ducked, and the check runs
again on each partial, on the final and as the evidence comes in, so a real
interruption is delayed, never lost. If the speech ends without evidence,
the line resumes as for a wordless sound. Words the phone reports through
its interrupt carry its own VAD's say-so and skip the check. Plain calls and
meetings are unchanged. `heardAsSpeech` is the check for other code. The
phantom list holds only what speech recognition invents; words a caller
really says ("okay", "thank you", "bye", "дякую") keep the segment bar. Set
`VOICE_MODE_JEV_SPEECH_GATE=0` to turn the check off for new calls.

The bars come from a replay of 296 recorded caller segments from 57 Jev
calls through the deployed Silero. Every one of the 258 real segments had
at least 6 such windows, including at its first worded partial, and every
noise segment with words had 0. Log lines for tuning:
`voice-mode worker: noise segment ignored` (text, peak, windows, voiced ms)
and `voice-mode worker: utterance evidence` (the same counts for every
utterance that passes).

Set `VOICE_MODE_JEV_OVERLAP_VERDICT=0` to use the word list directly.
Set `VOICE_MODE_JEV_DUCK=1` to try the independent ducking switch. At the
same 300 ms trigger the audio keeps playing, with gain ramped to -12 dB
over 50 ms, and Jev is told the line plays on more quietly. Unless the
line is cut, full gain returns over 400 ms once the caller's speech ends
and its final is in. Each gain change takes back the speech queued in the
track's one-second buffer and sends it again at the new gain, so it is
heard at once and no audio repeats. On app calls with either switch
enabled, the worker handles interruptions locally.
Meetings use their existing pause and host word detection.

A jev voice call plays three cues, by the plain call's `cues` and `typing`
switches: listening once at call start; the typing sound and the "working"
indicator while the host's loop reports `thinking` (a `status` event to the
worker; held 20 seconds after a wake, 10 seconds per agent typing tick, and
through the reply's synthesis until its first audio); and your turn 600 ms
after a reply finishes. The loop reports `idle` only when the latest wake no
longer waits on the agent. A meeting plays no cues.

Calls use the caller's core role, checked at start, every turn and every five
seconds. A revoked role or changed token ends the call. The call chat is the
line's `/voice` chat and must stay wired to the line's agent: with no usable
chat a call is refused at start, and a running call on it ends, until `/voice`
runs in a chat with the agent. There is no fallback chat.

`/meet <Google Meet link>` (Slack `!meet`) takes the agent into a meeting as
a voice participant, with `/voice`'s rules: an owner or admin of the chat's one
agent, on their own line (created here on first use), and this chat becomes the
call chat. A [Recall.ai](https://docs.recall.ai/docs/stream-media) bot named
after the agent joins the meeting, running
`assets/meet-recall-bridge/index.html` as its camera; someone admits it from
the lobby (10 minutes). The page joins the call's room as the call's caller:
it publishes the meeting's audio and plays the agent's speech and cues into
the meeting. With `JEV_API_KEY` set the meeting runs the meet-jev loop
(`src/modules/meet-jev/`) by default (`/meet <link> jev` says so too): Recall
streams each participant's own audio to `/voice/recall/<callId>/` on the
webhook port, the host transcribes each one with its own Silero VAD and Gemini
Live session (the call's languages), and Jev decides when the agent answers,
addressed or invited. `/meet <link> send`, and the default without the key,
wakes on `VOICE_MODE_WAKE_PHRASE`'s name (`Hey Dan` without one) and ends a
turn on the send word; `/meet <link> pause` makes a pause send it too. Meeting
turns come from "Meeting", never from the line's caller, so they carry no role. The meeting runs up to 60 minutes under the
line's daily minutes and ends when everyone left the meeting (Recall's bot
leaves, the page with it), on `/meet leave`, or when a call on the line's link
replaces it. A meeting records nothing here, whatever the recording settings
say, and the bot keeps no recording (`video_mixed_mp4: null`) and runs with
Zero Data Retention (`retention: null`): Recall stores no recording of the
meeting (its API metadata, such as the bot and participant records, is outside
that). Each participant's speech is transcribed on this host, and the host log
keeps the jev loop's transcript lines and decisions (who said what), to tune it.

Verify one real call after both processes start. A jev call (the default with
`JEV_API_KEY`): a question answered, a remark to someone else left silent, a
talk-over cut, a cough over a line paused and resumed, and "go on" continued. A `/voice plain` call: wake, send, manual
draft, discard, reply, captions, mute, reconnect and hangup. This skill's tests use
fake LiveKit/Gemini boundaries and cannot prove the microphone or media route.

## Settings and behavior

| Setting                                                         | Default                                | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NANOCLAW_ENCRYPTION_KEY`                                       | none                                   | Host-wide key sealing call links (32 bytes, canonical base64); without it `/voice` shows and mints no links. Never passed to the worker or containers.                                                                                                                                                                                                                                                                  |
| `VOICE_MODE_PORT`                                               | `3100`                                 | Separate page server; `off` or `0` disables it. `WEBHOOK_PORT` still serves the page and the worker routes. A taken default port is logged and skipped; an explicit port that cannot bind stops voice-mode from starting.                                                                                                                                                                                               |
| `VOICE_MODE_PAGE_HOST`                                          | `127.0.0.1`                            | Bind address of the separate page server.                                                                                                                                                                                                                                                                                                                                                                               |
| `VOICE_MODE_MAX_CALL_SECONDS`                                   | `900`                                  | Per-call duration limit.                                                                                                                                                                                                                                                                                                                                                                                                |
| `VOICE_MODE_MAX_CALLS_PER_HOUR`                                 | `12`                                   | Start attempts per line, including failed starts.                                                                                                                                                                                                                                                                                                                                                                       |
| `VOICE_MODE_MAX_MINUTES_PER_DAY`                                | `120`                                  | Per-line UTC daily call time. These counters reset when the host restarts.                                                                                                                                                                                                                                                                                                                                              |
| `VOICE_MODE_LANGUAGES`                                          | `uk-UA,en-US`                          | Up to four language hints, first is primary. Agent language guidance follows them; the worker's own notices start in the first one and use Ukrainian only when it is listed.                                                                                                                                                                                                                                            |
| `VOICE_MODE_STT_MODEL`                                          | `gemini-3.5-transcribe-live`           | Own Gemini Live pipeline, one manual activity per caller turn.                                                                                                                                                                                                                                                                                                                                                          |
| `VOICE_MODE_ELEVENLABS_API_KEY`                                 | empty                                  | Offers ElevenLabs voices to the lines; without it only Gemini speaks.                                                                                                                                                                                                                                                                                                                                                   |
| `VOICE_MODE_SILENCE_MS`                                         | `2500`                                 | Closing silence, valid range 300 to 30000 milliseconds.                                                                                                                                                                                                                                                                                                                                                                 |
| `VOICE_MODE_VOCABULARY`                                         | empty                                  | Comma-separated names, merged with the agent's `voice.vocabulary.txt`.                                                                                                                                                                                                                                                                                                                                                  |
| `VOICE_MODE_TTS_DEESS`, `VOICE_MODE_TTS_NOTCH`                  | on                                     | De-essing and fixed whistle notches; `off`, `false` or `0` disables each.                                                                                                                                                                                                                                                                                                                                               |
| `VOICE_MODE_WAKE_MODEL`                                         | bundled `hey_livekit.onnx`             | Custom acoustic classifier path, or `off` for transcript wake.                                                                                                                                                                                                                                                                                                                                                          |
| `VOICE_MODE_WAKE_PHRASE`                                        | `Hey LiveKit`                          | Label of the acoustic phrase; it does not train or change the model. Its name (`Hey Dan`: `Dan`; a phrase with no wake word, such as `Jarvis`, is the name itself) is also the one name a `/meet` meeting wakes on, `Dan` only when the phrase is unset.                                                                                                                                                                |
| `VOICE_MODE_WAKE_THRESHOLD`                                     | `0.68` bundled, `0.5` custom           | Acoustic confidence threshold between zero and one.                                                                                                                                                                                                                                                                                                                                                                     |
| `VOICE_MODE_WAKE_HOP_MS`                                        | `40`                                   | Acoustic scoring hop, `40` or `80` milliseconds; anything else is logged and read as `40`. `40` scores on two interleaved 80 ms grids, about 30% of one core during a call.                                                                                                                                                                                                                                             |
| `VOICE_MODE_WAKE_START_SECONDS`, `VOICE_MODE_WAKE_IDLE_SECONDS` | `8`, `20`                              | After the wake phrase, how long the wake waits for the caller's first speech, then how long after the caller's last speech, before it goes back to waiting; zero disables each timer.                                                                                                                                                                                                                                   |
| `VOICE_MODE_JEV_OVERLAP_VERDICT`                                | on                                     | `0` or `false` disables Jev barge-in decisions for new Jev voice calls.                                                                                                                                                                                                                                                                                                                                                 |
| `VOICE_MODE_JEV_SPEECH_GATE`                                    | on                                     | `0` or `false` lets caller words on new Jev voice calls through without Silero's evidence of real speech.                                                                                                                                                                                                                                                                                                               |
| `VOICE_MODE_JEV_DUCK`                                           | off                                    | `1` or `true` lowers speech gain during a barge-in on new Jev voice calls.                                                                                                                                                                                                                                                                                                                                              |
| `VOICE_MODE_JEV_COMMANDS`                                       | off                                    | `1` or `true` acts on spoken send and discard outside listening mode on new Jev voice calls (experimental).                                                                                                                                                                                                                                                                                                             |
| `VOICE_MODE_RECORDINGS_DAYS`                                    | `0`                                    | Optional private caller/reply recordings in `data/voice-recordings`: one file per turn on a plain call, one per utterance on a jev call (those with no transcript included), and each spoken reply. Meetings record nothing.                                                                                                                                                                                            |
| `VOICE_MODE_CALL_RECORDING`                                     | off                                    | Debug: `true` or `1` also records each caller's whole call, waiting for the wake phrase included, as `data/voice-recordings/<agent>/<date>/<callId>-call.wav` (16 kHz mono; a plain call keeps the agent's speech as silence, a jev call keeps the caller's audio throughout) with a `.json` of wake detections. Local only, owner-only files; pruned by `VOICE_MODE_RECORDINGS_DAYS` when that is set, kept otherwise. |
| `RECALL_API_KEY`                                                | none                                   | Recall.ai API key; `/meet` is off without it, or with the two URLs below missing or invalid.                                                                                                                                                                                                                                                                                                                            |
| `RECALL_REGION`                                                 | `eu-central-1`                         | Recall.ai region: `us-east-1`, `us-west-2`, `eu-central-1` or `ap-northeast-1`.                                                                                                                                                                                                                                                                                                                                         |
| `MEET_RECALL_PAGE_URL`                                          | none                                   | Public `https` URL where `assets/meet-recall-bridge/index.html` is served; the Recall bot runs it as its camera, its settings in the URL hash.                                                                                                                                                                                                                                                                          |
| `MEET_RECALL_LIVEKIT_URL`                                       | none                                   | Public `wss` URL of this LiveKit, reachable from Recall's cloud; the bridge page joins the room with it. The LiveKit key pair is `LIVEKIT_API_KEY`/`LIVEKIT_API_SECRET`.                                                                                                                                                                                                                                                |
| `MEET_RECALL_AUDIO_URL`                                         | `MEET_RECALL_PAGE_URL`'s host as `wss` | Public `wss` origin a `jev` meeting's bot streams its participants' audio to; the front must forward `/voice/recall/*` (websocket upgrades) to the webhook port.                                                                                                                                                                                                                                                        |
| `VOICE_MODE_WORKER_HEALTH_PORT`                                 | `8089`                                 | Worker health on loopback.                                                                                                                                                                                                                                                                                                                                                                                              |
| `VOICE_MODE_UI`                                                 | empty                                  | Page options: skin, colorway, layout, presence, brand, footer, shortcuts, timestamps, colorwayPicker.                                                                                                                                                                                                                                                                                                                   |
| `PHONE_CALL_AGENT_GROUPS`                                       | empty                                  | Host: comma-separated agent group ids whose agents may ask for an outbound phone call (`place_call`). Unset or empty refuses every call. Each call still needs an owner's approval card, which expires after 30 minutes.                                                                                                                                                                                                |
| `PHONE_CALL_ALLOWED_PREFIXES`                                   | empty                                  | Host: comma-separated E.164 prefixes an outbound call may dial (`+34`, `+3491`). Unset or empty refuses every call. Keep them as narrow as the calls you expect: beyond the owner's card, they are the only limit on where the agent can dial.                                                                                                                                                                          |
| `PHONE_TWILIO_ACCOUNT_SID`                                      | empty                                  | Host: Twilio Account SID forwarded to agent containers for `phone_status`. The agent needs read grants through OneCLI for the account balance and recent calls.                                                                                                                                                                                                                                                         |
| `VOICE_MODE_PHONE_TRUNK_ID`                                     | none                                   | Worker: the LiveKit outbound SIP trunk that outbound calls dial through; calls fail without it.                                                                                                                                                                                                                                                                                                                         |
| `VOICE_MODE_PHONE_MODEL`, `VOICE_MODE_PHONE_VOICE`              | `gpt-live-1.2`, `marin`                | Worker: the OpenAI GPT-Live model and voice that speak on an outbound call, the default voice for every language; a brief's `voice` overrides it. The worker needs `OPENAI_API_KEY`; phone calls do not use `VOICE_MODE_GEMINI_API_KEY`.                                                                                                                                                                                |

**Voice per line.** Each line speaks with its own saved provider, model and
voice, always all three: a new line and a reset one save Gemini
`gemini-3.8-flash-tts` with `en-us-techagent-4`, and a pick that leaves out the
model or voice saves the provider's default (Gemini `gemini-3.8-flash-tts`,
`alnilam`; ElevenLabs `eleven_v4_turbo`, whose only other model is
`eleven_v4`). The `module:voice-mode:lines-tts-concrete` migration filled in
any field an older row lacked with what the line already spoke with. A Gemini
line falls back to `gemini-3.8-flash-lite-tts` before any audio, an ElevenLabs line to Gemini `alnilam`; nothing is replayed after partial
speech. A saved voice its provider certainly no longer has speaks `alnilam`
too, and shows that as effective; a lookup that fails changes nothing. With the
line's link token, and its caller still an owner or admin:
`GET /voice/tts?t=<token>` answers the saved and effective choice, both with
their names (`details`: provider, model and voice names, the voice's language,
gender and sample, and `status` `resolved`, `unavailable` or `lookup_failed`),
and every provider with its models and their names, defaults and whether its
key is set. `PATCH /voice/tts?t=<token>` with `{"provider":"gemini","voice":"<id>"}`
(`model` optional) or `{"reset":true}` saves it for the line's next calls; a
provider without its key answers 503, and a voice the provider certainly does
not have answers 400 `{"error":"invalid","field":"voice"}` (Gemini after one
fresh listing, ElevenLabs on its own not-found); a lookup that fails or takes
over 4 seconds saves. Voice ids match exactly as the provider spells them.
Names come from the host's memory only: each provider's whole listing, loaded
at start and refreshed hourly in the background, and an ElevenLabs voice
outside it asked for by id (`/v1/voices/{id}`). The worker's call voice
attribute carries the same `activeDetails` and `pendingDetails`, looked up only
for the voices in use and never waited on; a name it could not get is asked for
again three times (after 20 s, 1 min and 3 min) while the call lasts. `GET /voice/voices?t=<token>&provider=gemini`
(or `elevenlabs`, with optional `q`, `language`, `gender` (`female`, `male` or
`neutral`), `cursor` and `limit` up to 100) pages the provider's voices: each
page is the provider's own filtered listing (Gemini `voices.list` through
`@google/genai`, ElevenLabs `/v2/voices`), kept for a minute, and `cursor` is its
page token. Gemini matches `q` against a voice's name and description, not its
id or the persona shown at the start of its description. A running call keeps
its voice; a client switches it mid-call through the worker's `settings` RPC.
Provider keys never leave the host and worker.

`LIVEKIT_WORKER_URL` selects the worker/API-side LiveKit URL; default is
`LIVEKIT_URL`. `LIVEKIT_HOST_URL` is the worker's loopback host webhook origin;
by default it uses `WEBHOOK_PORT` or port 3000. Only a local plain-http origin
(`localhost`, `127.0.0.1`, `[::1]`) is accepted: the worker exits at start and
ends a call cleanly otherwise, since every request carries call secrets. Point
`LIVEKIT_HOST_URL` directly at the webhook port, never through a proxy.
`LIVEKIT_AGENT_NAME` must match on host and worker; default is
`nanoclaw-voice-mode`.

The vocabulary file is bounded and rejects symlinks/FIFOs. Keep names only:
60 terms and 1024 bytes total, at most 80 characters per term. Its entries
also name the agent for transcript wake. Preserve it across upgrades.

A custom acoustic classifier is used from `VOICE_MODE_WAKE_MODEL` with its
phrase and threshold settings. Without a model, transcript `hey <agent>` opens
the turn, including the agent's alternate names. Acoustic wake sends no idle
audio to Google; transcript wake necessarily transcribes speech before deciding
whether it was addressed. Failure to load an acoustic model falls back to
transcript.

The worker announces command vocabulary version `3` and the actual words.
`zulu`, `прийом`, and a final-confirmed own-sentence `copy`/`copy that` send;
`scratch that`, `discard turn`, `discard this turn` discard. Two matching
interims or a single interim unchanged for 700 milliseconds nominate a command
once speech stops; the final decides it. A missing or collapsed final cannot
confirm `copy`. Other commands use the dropped-command recovery.
The page drives commands and settings for vocabulary `2` and `3` alike (the
same `zulu`/`copy` words); any other value gets no commands and no settings.
A page that accepts only `2` leaves a `3` worker wake-gated until it reloads.
Manual review treats these words as ordinary dictation. Cue and typing sound
switches remain independent settings. Caller speech during agent speech is
reported as unheard. Reconnect grace keeps a same-identity full rejoin alive.

## Upgrade

Upgrade an existing voice install with the [upgrade runbook](../../../docs/2610-07-voice-mode-upgrade.md).

Remove via [REMOVE.md](REMOVE.md).

## Troubleshooting

- Lost link: the caller's `/voice` shows it again (a link from before sealing
  shows after its next call); `/voice new` replaces it and ends calls on the old one.
- Caller denied: a `/voice` line needs its caller to hold a core owner or admin
  role over the agent.
- No chat to talk in: the page says the line has no chat to talk in. Run
  `/voice` in a chat wired to the agent.
- Updating: reload the page or update the native client to protocol 6. Host and
  worker must match; token requests need `v=6` and older starts get HTTP 426.
- No worker: check the worker unit, LiveKit signaling, host loopback URL and
  matching dispatch name. Its health port is separate from the host's.
- No media: check LiveKit UDP/TURN reachability and browser microphone permission.
- Provider unavailable: a voice route or switch names a provider without its
  `VOICE_MODE_<PROVIDER>_API_KEY`; set it and restart the host and worker.
- Call stops in background: compare Safari with Home Screen web-app behavior;
  native media/background support is outside this browser skill.
- Slow first answer: prewarm needs an existing session; a first-ever chat turn
  still creates one. Idle containers can be reclaimed during a silent call.
- No spoken reply after hangup: only a live call speaks what reaches its chat;
  later replies, files and question cards stay in the chat as written.
