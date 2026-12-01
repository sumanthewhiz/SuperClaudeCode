# SuperClaudeCode Architecture

SuperClaudeCode (SCC) is a command-line orchestration layer around a separately
installed Claude Code runtime. It prepares the execution environment, manages
conversation lifecycles and exposes local management commands. Claude Code remains
responsible for the native editor, model interaction, tool execution, authentication
and permission enforcement.

This document describes the implementation in this repository. Diagrams show SCC's
processes and public integration boundaries, not the internal architecture of
Claude Code or external services. For installation and command examples, see the
[README](README.md).

## Contents

- [System boundaries](#1-system-boundaries)
- [Configuration and launch planning](#2-configuration-and-launch-planning)
- [Launch and terminal execution](#3-launch-and-terminal-execution)
- [Local commands and integrations](#4-local-commands-and-integrations)
- [Native sessions and SCC state](#5-native-sessions-and-scc-state)
- [Runtime updates and restart](#6-runtime-updates-and-restart)
- [Automation and monitoring](#7-automation-and-monitoring)
- [Data ownership and trust boundaries](#8-data-ownership-and-trust-boundaries)
- [Installation and distribution](#9-installation-and-distribution)

## 1. System boundaries

The central distinction is between **conversation execution**, which stays in
Claude Code, and **local management**, which SCC handles without a model turn.

```mermaid
flowchart LR
    User["User or script"] --> CLI["scc / superclaude"]
    CLI --> Launcher["Launch planning"]
    Launcher --> Controller["Windows terminal controller"]
    Controller <--> Host["Local ConPTY host"]
    Host <--> Claude["Claude Code"]
    Launcher --> Direct["Inherited process I/O"]
    Direct <--> Claude
    Claude --> Engine["Native model and tool execution"]
    Claude --> Plugin["SCC local command hooks"]
    Plugin --> Helper["Local Node helper"]
    Helper --> IPC["Authenticated local control channel"]
    IPC --> Controller
    Helper --> State["SCC execution settings"]
    Controller --> Catalog["Native session catalog adapter"]
    Catalog --> Native["Claude-owned session storage"]
```

| Layer                          | Responsibility                                                                          | Main implementation                                                                                                                                  |
| ------------------------------ | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI                            | Normalize arguments and route chat, management and native passthrough commands          | [cli.ts](src/cli.ts), [routing.ts](src/routing.ts)                                                                                                   |
| Launch planning                | Select configuration, construct native arguments and prepare a session                  | [launcher.ts](src/launcher.ts)                                                                                                                       |
| Interactive controller         | Own the terminal loop, modal picker, handoff and controlled native restarts             | [console.ts](src/console.ts), [handoff.ts](src/handoff.ts)                                                                                           |
| Terminal transport             | Connect the native process to a Windows pseudoconsole                                   | [terminal-host.ts](src/terminal-host.ts), [TerminalHost.cs](native/TerminalHost.cs)                                                                  |
| Local command integration      | Bind native command events to deterministic local handlers                              | [hooks.json](plugins/superclaude/hooks/hooks.json), [commands.js](plugins/superclaude/hooks/commands.js), [local-commands.ts](src/local-commands.ts) |
| Session state                  | Combine the native catalog with SCC execution metadata and snapshots                    | [native-sessions.ts](src/native-sessions.ts), [sessions.ts](src/sessions.ts), [session-config.ts](src/session-config.ts)                             |
| Configuration and integrations | Resolve profiles, overlays and agents; register MCP services and plugins                | [manager.ts](src/manager.ts), [project.ts](src/project.ts), [github.ts](src/github.ts), [bridge.ts](src/bridge.ts)                                   |
| Automation and observability   | Run cases, grade responses and display saved activity                                   | [automation.ts](src/automation.ts), [commands.ts](src/commands.ts), [watch.ts](src/watch.ts)                                                         |
| Runtime updates                | Check versions, run the official installer and record update readiness                  | [engine-update.ts](src/engine-update.ts)                                                                                                             |
| Distribution                   | Build the CLI and terminal host, assemble release assets and install a selected version | [build.mjs](scripts/build.mjs), [bundle-release.mjs](scripts/bundle-release.mjs), [install.ps1](install.ps1)                                         |

## 2. Configuration and launch planning

The launcher constructs an effective plan rather than modifying Claude's global
configuration for every conversation. Working-directory selection and profile
selection are related, but separate:

| Decision                       | Selection                                                                                                                    |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| New conversation directory     | Explicit `--cwd`, otherwise the selected/default workspace path, otherwise the current directory                             |
| Resumed conversation directory | The selected conversation's saved directory                                                                                  |
| Profile name                   | Explicit profile, previous session profile, explicit project configuration's profile, workspace profile, then global default |
| Effective profile              | Restore a saved execution snapshot when eligible; otherwise merge the selected profile and project settings                  |
| Per-launch choices             | Explicit agent, model, effort, permission mode, strict-MCP and monitoring selections override the selected base              |

```mermaid
flowchart TD
    Request["Launch options and optional session ID"] --> Resolve["Resolve directory and session"]
    Resolve --> Saved{"Saved snapshot, without an explicit<br/>profile or config replacement?"}
    Saved -->|Yes| Snapshot["Restore saved profile,<br/>agent definition and options"]
    Saved -->|No| Profile["Select named/default profile"]
    Profile --> Overlay["Merge explicitly selected project settings"]
    Snapshot --> Overrides["Apply explicit launch overrides"]
    Overlay --> Overrides
    Overrides --> Validate["Validate effective profile and native arguments"]
    Validate --> Plan["Native executable, argv, integrations,<br/>settings and a fresh run ID"]
```

Project MCP definitions override matching profile names; plugin directories are
combined without duplicate paths. Project agent definitions take precedence over
global definitions unless the saved-agent path is being restored. Only the selected
agent definition is supplied for that launch.

Snapshots are a deliberate exception to simply rereading current defaults. An
explicit profile or project configuration can replace the saved base. Native
availability and policy still determine which requested settings the engine accepts.

Executable selection is also explicit. Ordinary discovery considers
`SUPERCLAUDE_BIN`, the configured executable and native discovery paths. An
installed bootstrap can supply `SUPERCLAUDE_BIN` from its activation manifest.
A controller-selected restart executable bypasses that normal environment override.

**Source:** [Launcher.plan](src/launcher.ts), [profile merging](src/project.ts),
[configuration manager](src/manager.ts), [schemas](src/schema.ts),
[executable discovery](src/process.ts).

## 3. Launch and terminal execution

Both `scc` and `superclaude` resolve to `dist/cli.js`. A bare invocation, a prompt,
or chat-oriented options enter the managed chat route. Recognized management
commands are handled by the CLI. `scc native -- ...` is a separate escape hatch:
it resolves Claude and forwards arguments directly, rather than creating a
managed conversation.

```mermaid
flowchart TD
    Args["CLI arguments"] --> Route{"Command route"}
    Route -->|Management| Local["Local CLI handler"]
    Route -->|Native passthrough| Native["Resolve Claude and run directly"]
    Route -->|Chat| Gate{"Managed interactive Windows launch?"}
    Gate -->|Yes| Console["Workspace console loop"]
    Gate -->|No| Inherited["Managed launcher with inherited I/O"]
    Console --> Plan["Resolve launch plan"]
    Inherited --> Plan
    Plan --> Dry{"Dry run?"}
    Dry -->|Yes| PlanOutput["Display plan; do not start Claude"]
    Dry -->|No| Check["Validate inputs and enabled integration"]
    Check --> Prepare["Prepare execution snapshot and runtime files"]
    Prepare --> Start{"Selected runner"}
    Start -->|Interactive controller| PTY["NativeTerminal and ConPTY host"]
    Start -->|Direct runner| Process["runInherited"]
    PTY --> Claude["Claude Code"]
    Process --> Claude
    Claude --> Finish["Record exit state, release ownership<br/>and remove per-launch files"]
```

The controller is selected only on Windows with both input and output attached
to a terminal, without print mode, dry-run or the `--native-terminal` bypass.
The interactive path has three process boundaries: the Node controller, the
content-hashed C# terminal-host executable and the Claude process. Node sends the
host a launch description containing the executable, arguments, working directory
and terminal dimensions. The host creates the ConPTY and starts the target with
console handles rather than the controller's transport pipes.

The selected controller uses `InputRouter(false)`: ordinary input and native
autocomplete stay with Claude. Local command handling is supplied by the plugin,
not by trying to infer the native editor's contents from keystrokes. The picker
temporarily takes over terminal input and restores the native display when closed.

Print mode and `--native-terminal` do not use the Windows controller. The
`runInherited` runner launches with `shell: false` and inherited standard streams.
This keeps scripted input/output on the native process path rather than adding a
second token-stream renderer.

**Source:** [Launcher.launch](src/launcher.ts),
[runWorkspaceConsole](src/console.ts), [process execution](src/process.ts),
[input routing](src/input-router.ts), [native host](native/TerminalHost.cs).

## 4. Local commands and integrations

### Model-free command dispatch

The bundled plugin is selected by launch options and profile settings. When
enabled, the launcher supplies its directory to Claude; `hooks.json` registers
`commands.js`. That module intercepts its allowlisted management commands through
Claude's public `command.run` hook. The sequence below shows a control operation
that has not already returned as a no-op.

```mermaid
sequenceDiagram
    actor User
    participant Claude as Claude native editor
    participant Hook as SCC command hook
    participant Helper as Local Node helper
    participant Control as SCC controller
    User->>Claude: /scc:resume, /scc:auto or /scc:restart
    Claude->>Hook: command.run
    Hook-->>Claude: Display-only preparation message
    Note over Hook,Helper: Dispatch is deferred until the local command finishes
    Hook->>Helper: Capture current execution settings
    Hook->>Helper: Run the requested local operation
    Helper->>Control: Capability-authenticated control request
    Control->>Control: Validate request and perform operation
    Control-->>User: Picker, status or restored-session feedback
```

Deferral matters because a control operation may close the very Claude process
that dispatched it. The hook first returns display-only output, then schedules the
helper. Management text is not submitted as a new model prompt.

The helper imports the local dispatcher beside the active CLI entry point. Terminal
operations use a local IPC endpoint recorded under SCC's state directory. Requests
carry an opaque capability; the server checks it with a timing-safe comparison and
validates the command schema. The controller protocol also detects incompatible
older running controllers.

For `/scc:auto`, the hook reads the live native permission mode. A matching request
returns without restarting. A changed request uses the controller's same-session
relaunch path with the new native mode; it is not permission bypass.

**Source:** [command hooks](plugins/superclaude/hooks/commands.js),
[helper entry](plugins/superclaude/scripts/local-command.cjs),
[local dispatcher](src/local-commands.ts), [control protocol](src/handoff.ts).

### Management MCP and native integrations

The bundled plugin and the `superclaude` management MCP server share the same
integration gate. Interactive launches enable this integration through the profile
default; print mode normally omits it unless explicitly enabled. Disabling
wrapper-managed plugins also disables the bundled integration.

The MCP bridge is not the transport used by the local session commands. It is a
separate stdio service that exposes management operations to Claude's tool
interface. The bridge dispatches those requests to SCC's configuration and context
handlers.

```mermaid
flowchart LR
    Plan["Effective launch plan"] --> Files["Temporary MCP/settings files<br/>and native plugin arguments"]
    Files --> Claude["Claude Code"]
    Claude -->|Local command event| Local["SCC hook and local helper"]
    Claude -->|MCP tool request| Bridge["superclaude stdio bridge"]
    Bridge --> Manager["SCC configuration/context handlers"]
    Claude -->|MCP connection| GitHub["Official GitHub MCP service"]
    Claude -->|Configured integrations| Custom["User MCP servers and plugins"]
    Claude -->|AI-powered skill| Skills["Workspace, review and handoff prompts"]
```

The `workspace`, `review` and `handoff` skills are prompt-based and intentionally
use Claude. They are outside the local-command allowlist and pass through to the
native handler. A model-driven MCP call likewise belongs to the native agent
workflow; it is not equivalent to executing a display-only `/scc:*` management command.

The default GitHub registration uses `https://api.githubcopilot.com/mcp/`.
Its inclusion has a separate launch gate; print mode normally omits the automatic
default connection, while explicit options and profile registrations can select it.
Authentication can come from the dedicated SCC token variable, appropriate
public-GitHub environment credentials, or GitHub CLI's saved `github.com` sign-in.
Automatic credential injection is limited to the built-in endpoint. The launcher
passes the resolved token through the child environment and writes an environment
reference into generated MCP configuration, not the token value itself.

**Source:** [integration selection and materialization](src/launcher.ts),
[GitHub authentication](src/github.ts), [MCP bootstrap](plugins/superclaude/scripts/control.cjs),
[MCP dispatch](src/bridge.ts), [AI skill definitions](plugins/superclaude/commands).

## 5. Native sessions and SCC state

### One conversation catalog

`SessionStore` uses `ClaudeSessionCatalog` in production. The adapter calls the
public Claude Agent SDK for listing, lookup, rename and deletion. It queries
`claude agents --json` for running sessions. SCC therefore does not maintain an
independent authoritative conversation list or parse native transcript files.

Displayed names come from the native custom title or summary. SCC's `launchName`
is execution metadata, not an override for a later native `/rename`. Sessions
created outside SCC can appear in the picker.

The picker initially scopes to the current directory and excludes programmatic
sessions. Ctrl+A selects all projects. It refreshes every two seconds, retaining
selection by session ID; refresh is suspended during confirmation or an operation.
General CLI session listings can include programmatic sessions.

### Ownership and switching

Native activity and SCC ownership locks are distinct. Both matter: a session may
be running outside SCC, or its native process may have exited while its SCC
controller is still releasing ownership.

```mermaid
flowchart TD
    Open["Open picker or select a native resume target"] --> Read["Read native catalog and activity"]
    Read --> Select["Select conversation"]
    Select --> Same{"Already current?"}
    Same -->|Yes| Keep["Close picker; keep current run"]
    Same -->|No| Active{"Target is active?"}
    Active -->|Yes| Handoff["Request handoff from its controller"]
    Handoff --> Wait["Wait until inactive and unlocked<br/>Esc can cancel"]
    Active -->|No| Stop["Gracefully stop current native run"]
    Wait --> Stop
    Stop --> Save["Retain saved snapshot and fallback options"]
    Save --> Resume["Launch selected native session ID<br/>with its effective configuration"]
    Resume --> Result{"Activation result"}
    Result -->|Started| Continue["Continue selected conversation"]
    Result -->|Eligible early failure| Recover["Attempt to restore previous<br/>snapshot and conversation"]
```

Another SCC terminal can relinquish its session through the handoff channel. An
active client without that handoff capability must become inactive before SCC can
take ownership. The source also contains an attempted fallback path for activation
exceptions and eligible early nonzero exits; restoration is not a guarantee that a
missing executable or workspace can be recovered automatically.

Inside a managed terminal, the plugin routes ID-only native `session.load` resume
requests through the SCC controller. Other forms, such as message-based clear,
branch or rewind requests, are passed to the native implementation rather than
being treated as the same controller operation.

### Execution snapshots

Each managed launch has a fresh run ID. Its private snapshot retains the effective
profile, selected agent definition, launch options, supplied native settings and
captured native execution state. Resuming can restore that snapshot instead of
silently rebuilding the conversation from newly edited global defaults.

Native hooks checkpoint settings through the `_capture` helper. A write is accepted
only when the session metadata still exists and the snapshot's run ID matches the
writer. A configuration-file lock and atomic replacement protect the update. This
prevents an older process from overwriting a newer launch's configuration.

### Confirmed deletion

```mermaid
flowchart TD
    Delete["Press x on a selected session"] --> Guard{"Active session?"}
    Guard -->|Yes| Refuse["Refuse deletion"]
    Guard -->|No| Confirm{"Confirm with y?"}
    Confirm -->|No| Unchanged["Leave session unchanged"]
    Confirm -->|Yes| Lock["Acquire SCC lock and recheck activity"]
    Lock --> NativeDelete["Call native SDK deletion"]
    NativeDelete --> Gone{"Native session no longer reported?"}
    Gone -->|No or error| Retain["Report failure; retain SCC settings"]
    Gone -->|Yes| Sidecars["Remove SCC execution record,<br/>snapshot and activity metadata"]
    Sidecars --> Refresh["Refresh the native-backed picker"]
```

Native deletion must complete before SCC removes its own sidecars. The SDK owns the
native deletion implementation; SCC verifies the result with another lookup.
Project files are not part of this operation. `scc sessions forget` is different:
it clears SCC execution/configuration sidecars without deleting the native
conversation.

**Source:** [native adapter](src/native-sessions.ts),
[session store](src/sessions.ts), [picker](src/session-picker.ts),
[snapshot application](src/session-config.ts), [handoff](src/handoff.ts),
[controller recovery](src/console.ts).

## 6. Runtime updates and restart

Updating Claude Code and updating the SCC wrapper are separate operations.
`/scc:update` manages the native runtime; the PowerShell installer updates SCC.

```mermaid
flowchart TD
    Request["/scc:update"] --> Current["Read the running Claude version"]
    Current --> Existing{"Update already running?"}
    Existing -->|Yes| Follow["Follow the existing operation"]
    Existing -->|No| Latest["Check the official latest release"]
    Latest --> Newer{"Newer than the running version?"}
    Newer -->|No| Noop["Record current; no installer<br/>and no restart advice"]
    Newer -->|Yes| Cached{"Matching ready executable verifies?"}
    Cached -->|Yes| Ready["Ready for an explicit restart"]
    Cached -->|No| Worker["Start detached Node update worker"]
    Worker --> Install["Run the official Claude installer"]
    Install --> Verify["Verify executable and version"]
    Verify --> State["Write ID-guarded completion state"]
    State --> Poll["Plugin polls persisted state"]
    Follow --> Poll
    Poll --> Outcome{"Completion state"}
    Outcome -->|Ready| Notice["Plugin announces restart readiness"]
    Outcome -->|Failed| Failed["Report failure;<br/>current conversation stays active"]
    Outcome -->|Current| Noop
    Notice --> Ready
    Ready --> Restart["/scc:restart"]
    Restart --> Reload["Resume the same session ID<br/>using the selected executable"]
    Reload --> Started["Matching session.start confirms<br/>restored ID and running version"]
```

The worker's output goes to a per-update log. Update-state locking deduplicates
requests, and the worker only replaces state belonging to its own update ID.
Updating the configured executable also preserves a concurrent explicit user change.

Restart rejects unfinished or failed updates rather than interrupting the current
conversation. A ready update supplies an explicit executable path, which takes
precedence over ordinary environment-based discovery. Without a pending update,
restart reopens the current runtime.

The new native process receives a restart marker. Its session-start hook emits
success only for the expected session ID and an unconfirmed run ID. This is separate
from the earlier "preparing to restart" message.

**Failure boundary:** the status reader detects a dead worker and synthesizes a
failure result. Notification polling reads the persisted update file; unexpected
worker death without a final state write can therefore require `/scc:status`
rather than producing an automatic completion notification.

**Source:** [update state machine](src/engine-update.ts),
[worker entry](plugins/superclaude/scripts/update-engine.cjs),
[restart selection](src/console.ts), [notification and startup hooks](plugins/superclaude/hooks/commands.js).

## 7. Automation and monitoring

Batch execution and evaluations reuse `Launcher`; they do not introduce another
agent implementation. Each live case runs in print mode with native conversation
persistence disabled and detailed monitoring off. The executor captures its output
for the job instead of displaying the interactive terminal.

```mermaid
flowchart TD
    Input["Batch or evaluation definition"] --> Validate["Validate cases and options"]
    Validate --> Queue["Bounded worker queue<br/>serialize cases sharing a directory"]
    Queue --> Mode{"Response source"}
    Mode -->|Live run| Launch["Launcher: print, ephemeral,<br/>monitoring disabled"]
    Launch --> Native["Native Claude execution"]
    Native --> Capture["Capture stdout, stderr and process outcome"]
    Mode -->|Offline eval check| Read["Read saved case text"]
    Capture --> Response["Extract response text"]
    Read --> Response
    Response --> Evaluation{"Evaluation expectations?"}
    Evaluation -->|No| Completed["Completed case"]
    Evaluation -->|Yes| Score["Deterministic string checks"]
    Score --> Verdict["Passed or failed checks"]
    Capture -->|Execution error| Error["Engine/error outcome"]
    Completed --> Save["Save job and case artifacts"]
    Verdict --> Save
    Error --> Save
```

Concurrency defaults to one and is bounded at eight. The selected default timeout
is zero, meaning no wrapper-imposed timeout; turn limits are supplied only when
requested. Evaluation uses `equals`, `contains` and `notContains` checks, not an
AI judge. `eval check` reads saved responses instead of launching Claude.

Activity monitoring is a different mechanism. When enabled, the launcher merges
asynchronous native hooks into the per-launch settings. The event script records
time, session ID, event name and an optional validated tool name in local JSONL.
It does not copy prompts, tool arguments or tool results into that activity log.
Watch commands read saved state and events.

Monitoring being off does **not** disable all persistence. Managed conversations
retain their execution sidecars, and automation separately stores captured stdout
and stderr. Those outputs can contain task content.

**Source:** [automation executor and scoring](src/automation.ts),
[automation CLI registration](src/commands.ts),
[hook materialization](src/launcher.ts), [event recorder](plugins/superclaude/scripts/event.cjs),
[event reader](src/context.ts), [watch display](src/watch.ts).

## 8. Data ownership and trust boundaries

SCC's state root is selected by `SUPERCLAUDE_HOME`, or by its platform default:
`%LOCALAPPDATA%\SuperClaudeCode` on Windows and the user configuration directory
on other platforms. This is separate from the application installation directory
and from Claude's native conversation storage.

| Data                                                | Owner and purpose                                                                               |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Native conversations, titles and transcript storage | Claude Code; SCC accesses the public session APIs                                               |
| `config.json`                                       | SCC workspace, profile, agent and integration configuration                                     |
| `sessions` and `session-configs`                    | SCC execution metadata, ownership-related records and private effective-configuration snapshots |
| `controllers`                                       | Local control endpoint and capability information for running controllers                       |
| Per-launch `runtime` files                          | Generated MCP/settings files; cleaned up when the launch ends                                   |
| `engine-update.json` and update logs                | Runtime update progress, version/executable selection and diagnostics                           |
| `events`                                            | Opt-in metadata-only activity records                                                           |
| Automation output directory                         | Saved job results and captured case stdout/stderr                                               |

The state directory is not a shareable project artifact. Snapshots can contain
user-supplied agent instructions, native settings and MCP configuration; job output
can contain conversation results. Configuration mutation is schema-validated and
atomically written, with locks around shared updates. Session and update identifiers
guard against stale writers.

SCC does not replace Claude's authorization or permission policy. The wrapper
chooses arguments and public integration calls; native loading, credential
interpolation, model access and downstream enforcement remain native responsibilities.
Likewise, an SDK call is the boundary for native deletion, not evidence that SCC
controls remote copies or every retention mechanism of another product.

The managed terminal depends on Windows ConPTY and a compatible Claude runtime
with mods enabled. Other execution modes can bypass that controller; a controller
feature should not be assumed available merely because the core CLI runs.

**Source:** [state paths](src/paths.ts), [configuration persistence](src/storage.ts),
[session ownership and snapshots](src/sessions.ts), [IPC capability checks](src/handoff.ts),
[launch cleanup](src/launcher.ts), [runtime compatibility](src/process.ts).

## 9. Installation and distribution

The installer and runtime state have different roots. The application defaults to
the expanded `%USERPROFILE%\SuperClaudeCode` path. Its location is confirmed before
release downloads or installation writes; an explicit `-InstallRoot` is the
unattended path.

```mermaid
flowchart TD
    Bootstrap["PowerShell installer"] --> Choice{"Explicit InstallRoot?"}
    Choice -->|No| Prompt["Display expanded default<br/>Enter accepts; typed path replaces"]
    Choice -->|Yes| Validate["Validate filesystem destination"]
    Prompt --> Validate
    Validate --> Fetch["Fetch release metadata, ZIP and checksum"]
    Fetch --> Hash["Verify SHA-256"]
    Hash --> Extract["Validate archive paths and extract"]
    Extract --> VersionDir["Prepare version-and-digest directory"]
    VersionDir --> Node["Reuse or prepare Node.js"]
    Node --> Claude["Reuse or install compatible Claude Code"]
    Claude --> Probe["Check installed SCC version"]
    Probe --> Activate["Replace current.json and write shims"]
    Activate --> Path["Prioritize selected bin directory<br/>unless NoPathUpdate is set"]
```

Downloads use bounded retry rounds, preferring native curl with a PowerShell
fallback. Each transfer uses a partial file that is discarded on failure.
Certificate checks and release checksum verification are not bypassed.
Existing installations are not deleted when another destination is selected.

The installed launch chain is:

```text
INSTALL_ROOT\
  bin\
    scc.ps1 / scc.cmd
    superclaude.ps1 / superclaude.cmd
    bootstrap.cjs
  current.json
  runtime\                 (when the installer prepares Node.js)
  versions\
    VERSION-DIGEST\
      release.json
      node_modules\
        superclaude-code\
          dist\
          plugins\
          native\
```

The shim starts Node and the bootstrap. The bootstrap reads `current.json` to find
the active CLI entry and, when no explicit `SUPERCLAUDE_BIN` is present, supplies
the installer-selected Claude executable.

Source builds compile TypeScript and bundle the CLI with esbuild. On Windows,
the platform C# compiler builds the terminal host into a content-hashed executable
selected through `terminal-host.json`. The release builder combines the npm
application package with production dependencies, omits optional SDK engine
packages, and produces the ZIP, SHA-256 file and installer script.
Claude Code itself is installed separately rather than redistributed in that ZIP.

**Source:** [installer](install.ps1), [package manifest](package.json),
[CLI build](scripts/build.mjs), [terminal build](scripts/build-terminal.mjs),
[release assembly](scripts/bundle-release.mjs).
