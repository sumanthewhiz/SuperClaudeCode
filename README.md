# SuperClaudeCode

**A command-line workspace for Claude Code, that makes life easier!**

SuperClaudeCode adds session switching, native auto-mode controls, GitHub connectivity, reusable configurations, and repeatable
task execution. It uses your installed Claude Code and existing sign-in.

Start with `scc`, keep working in Claude's native terminal, and manage the surrounding
workflow without leaving the conversation. 

```text
             ___________________
            /  _______________  \
           /  /  ___________  \  \
           \  \_____   _____/ /  /
            \      /  /      /
             \    /__/      /
              \     S      /
               \__________/

             Super Claude Code
                 by Suman
```

## What SuperClaudeCode adds

| Command                                              | Capability                    | Value                                                                                              |
| ---------------------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------- |
| `/scc:resume`                                        | Native session management     | Browse Claude's own sessions, see current names and delete confirmed conversations from both lists |
| `scc --resume <id>`, `/scc:restart`                  | Configuration continuity      | Restore each conversation's execution settings rather than rebuilding them from current defaults   |
| `/scc:auto on`, `/scc:auto off`                      | Live auto-mode controls       | Change native permission mode without restarting when it already matches                           |
| `/scc:status`, `/scc:configure`                      | Local workspace management    | Inspect and configure the workspace without model turns or token charges                           |
| `/scc:update`, `/scc:restart`                        | Version-aware runtime updates | Download only newer releases and receive confirmation when the same conversation is restored       |
| `scc`                                                | GitHub MCP by default         | Work with repositories, issues and pull requests without hand-building an MCP configuration        |
| `scc workspace`                                      | Named workspaces              | Move between repositories without repeatedly entering paths                                        |
| `scc profile`, `scc --config <file>`                 | Profiles and project overlays | Reuse model, agent, permission, tool and plugin selections                                         |
| `scc agent`, `scc --agent <name>`                    | Reusable agents               | Keep focused instructions and tool sets together                                                   |
| `scc plugin`, `scc marketplace`                      | Local and marketplace plugins | Manage extensions through the same CLI                                                             |
| `scc batch`, `scc eval`                              | Batch runs and evaluations    | Execute datasets, save results, grade output and compare outcomes                                  |
| `scc watch sessions`, `scc watch jobs`, `scc doctor` | Monitoring and diagnostics    | Inspect sessions and jobs without extra model calls                                                |

Claude Code remains the execution engine. Its model, tools, permission checks,
streaming interface and conversation storage are not replaced by a second agent loop.

## Installation

Run this in **Windows PowerShell**:

```powershell
irm https://github.com/sumanthewhiz/SuperClaudeCode/releases/latest/download/install.ps1 | iex
```

Before downloading the release, the installer displays the expanded default folder,
`%USERPROFILE%\SuperClaudeCode`. Press **Enter** to keep it, or enter another folder.
**Ctrl+C** cancels before installation starts. An explicit `-InstallRoot` selects
the destination without a prompt for unattended runs; otherwise a non-interactive
run stops rather than silently choosing a location.

The per-user installer verifies the release checksum and prepares the required
runtimes. Installation requires neither a repository checkout nor manual npm setup
or administrator access. Supported Node.js and Claude Code installations are reused;
missing or outdated runtimes are obtained from their official distributions.
Interrupted downloads are retried automatically, with native curl and PowerShell
fallback paths. Partial files are discarded, and checksum verification completes
before the installation is activated.

```powershell
scc
# Sign in when required:
scc auth login
```

The same command upgrades SuperClaudeCode without removing profiles or session
data. Exit and reopen existing SCC terminals after a wrapper upgrade so the
controller and plugin run the same version.
The selected installation is placed first on your user PATH; existing installations
and saved session data are not removed when you choose a different folder.
If PowerShell script execution is disabled, use `scc.cmd`; the installer does not
change your execution policy.

The integrated terminal requires Windows 10/11, Node.js 22.13+, and Claude Code
2.1.333+ with mods enabled. Claude authentication remains with the native runtime.
A GitHub CLI sign-in to `github.com` enables automatic GitHub MCP authentication.

### Build from source

For development or installation from a source checkout:

```powershell
git clone https://github.com/sumanthewhiz/SuperClaudeCode.git
Set-Location SuperClaudeCode
npm ci
npm run build
npm link
scc doctor
scc
```

Without linking, use `.\superclaude.ps1` or `node .\dist\cli.js` in place of `scc`.
The source repository and release downloads are public.

`scc` starts the integrated terminal. `scc hub` provides a menu-based management
interface. `scc --native-terminal` uses the native terminal without the
wrapper's session-switching controller. Read-only and configuration commands still
run locally through the plugin. Core CLI commands and native passthrough remain
available on other platforms; session switching, background update, restart and mode
controls currently require the Windows controller. Source builds use the platform
C# compiler; release installations include the compiled host.

## Session management

The `/scc` command menu is part of Claude's native editor. Management commands
execute local code rather than requesting model-generated actions. Session
switching and permission-mode changes are handled by the terminal controller.

| In-conversation command | Action                                                              |
| ----------------------- | ------------------------------------------------------------------- |
| `/scc:resume`           | Open the session picker                                             |
| `/scc:auto on`          | Enable native auto mode; leave an already-enabled session running   |
| `/scc:auto off`         | Select native default mode; avoid a restart when it already matches |
| `/scc:auto`             | Choose on or off interactively                                      |
| `/scc:help`             | Show command help                                                   |
| `/scc:update`           | Download the latest official Claude release in the background       |
| `/scc:restart`          | Restart Claude and resume this same saved conversation              |

Commands operate on the current conversation. Their output is display-only and
does not add management messages to the model's context.

### Configuration continuity

Each session has a private execution snapshot. Resuming it from the picker,
restarting it, or launching a fresh `scc --resume` process restores its effective
profile, model and effort selection, permission mode, agent definition, tool
restrictions, additional directories, MCP servers, plugins, native settings, and
saved native arguments. Subsequent edits to a global profile or project overlay
do not silently change an existing conversation.

The bundled integration checkpoints live native model and permission-mode changes,
session permission rules, and effort selections made with `/effort <level>`.
Explicit launch options can override individual saved values:

```powershell
scc --resume 12ab34cd
scc --resume 12ab34cd --model sonnet --effort high
scc --resume 12ab34cd --permission-mode default
```

An explicit `--profile` or `--config` selects a new base configuration. A new
argument block after `--` replaces the saved native-argument block. Prompts, output
mode, and per-run budgets remain invocation options. Referenced plugin and prompt
files must remain available, and Claude continues to enforce current authentication,
model availability, and managed policy. Claude's global preferences and settings
changed outside the wrapper remain under native configuration management.

Older sessions without a configuration snapshot are initialized from their
available session and profile metadata on the next launch. Previously unsaved
launch flags cannot be reconstructed retroactively.

### Runtime updates

`/scc:update` checks the official latest release against the version running in
the current conversation. If it is already current, SCC reports that no update or
restart is needed and does not run the installer. A newer release is installed
in a separate background process while the conversation remains active.
The CLI announces completion or failure; `/scc:status` provides the state and,
when a download was started, its log location. Repeating the command while a
download is running reuses the active update.

When it is ready, enter `/scc:restart`. The wrapper reopens the **same session ID**,
with its saved conversation, name, workspace and execution configuration. It chooses
the verified updated executable, including when an older installation is elsewhere
on `PATH`. Restart refuses an unfinished or failed update rather than interrupting
the current session. Without a pending update, it simply restarts the current runtime.
Once Claude has restored the requested session, SCC confirms completion with its
session ID and running version.

This updates Claude Code itself. Re-run the one-command installer to update the
SuperClaudeCode wrapper.

### Session picker

The picker reads Claude's native session catalog rather than a separate SCC list.
Names changed through `/rename`, native `/resume` or `scc sessions rename` are
reflected directly, including while the SCC picker is open. Sessions started
outside SCC are included. SCC retains execution settings and ownership metadata,
not an independent conversation history or authoritative session name.

- **Up/Down** moves between sessions; **Page Up/Page Down** scrolls longer lists.
- **Ctrl+A** switches between the current directory and all projects.
- **Enter** activates the selected session. The previous session becomes inactive.
- **x** requests permanent deletion of the local conversation; **y** confirms and any other key cancels.
- Active sessions cannot be deleted.
- **Esc** closes the picker and restores the current terminal without switching.

The default view follows native `/resume` visibility: current-directory sessions,
with programmatic/headless conversations omitted. CLI session listings also include
those automation sessions. Both active and inactive sessions are visible.
An active conversation in another
updated SuperClaudeCode terminal can be handed over; that terminal then returns
to its shell. For active clients that do not support handoff, activation waits until
they become inactive, with **Esc** available to cancel waiting.

Confirmed deletion removes the native transcript and its subagent transcripts,
along with SCC's execution settings and activity metadata. It disappears from
both native `/resume` and `/scc:resume`. Project files are not deleted.

Selecting a saved conversation through native `/resume` inside the managed terminal
also uses SCC's controller, so session ownership and saved configuration stay aligned.

Switching, restart and auto-mode changes gracefully end the current native run and
reopen the saved conversation. Native command dispatch waits for an active turn to
finish; it does not add another agent turn.
No restart occurs when the requested auto mode already matches the live native mode.
`auto` uses Claude's classifier-based permission handling, not permission bypass.
Native availability and policy restrictions still apply.

New unnamed sessions receive a persistent numeric suffix, such as
`SuperClaudeCode session 1`. Explicit names are preserved, and resumes do not allocate
another number.

## Workspace organization

Named workspaces provide stable references to repositories and their preferred
launch profiles. A typical implementation-and-review setup is:

```powershell
scc workspace add api C:\src\api
scc profile create review --from plan
scc workspace add frontend C:\src\frontend --profile review
scc --workspace api --name "API pagination"
```

The session picker switches between the implementation and review conversations,
retaining each one's context and configuration.

CLI equivalents are available for scripts and direct navigation:

```powershell
scc workspace list
scc workspace use api
scc workspace clear
scc sessions list --all
scc --resume 12ab34cd
scc --workspace api --continue
scc sessions rename 12ab34cd "Pagination follow-up"
scc sessions forget 12ab34cd
```

IDs may be full UUIDs or unambiguous prefixes of at least four characters. The picker
and listings include native Claude sessions, not just those started through SCC.
`forget` clears SCC's saved execution settings only; it does not delete the native
conversation or hide it from the shared catalog. Use the picker's confirmed deletion
when the conversation itself should be removed.
Workspace removal never deletes workspace files.

## GitHub integration

Interactive sessions include the official public GitHub MCP service:

```text
https://api.githubcopilot.com/mcp/
```

Authentication uses `SUPERCLAUDE_GITHUB_TOKEN`, a suitable existing `GH_TOKEN` or
`GITHUB_TOKEN`, or the GitHub CLI's saved `github.com` sign-in. Retrieved tokens are
held in memory and passed through an environment reference; they are not written
into project files or saved MCP configuration. Enterprise-host environment tokens
are not automatically sent to the public service.

If authentication is unavailable, sign in with `gh auth login --hostname github.com`
and start another session. Access is limited by the account, token scopes and
GitHub's service policies.

### Pull-request investigation

```powershell
scc --workspace api
```

A request such as “Review pull request 123 and check the local implementation against
its review comments” combines GitHub context with the selected workspace. Write
operations remain subject to Claude's permissions and the GitHub account's rights.

For automation, opt in explicitly:

```powershell
scc --github --print "List my open pull requests and summarize their review status"
```

Print and batch runs omit the default GitHub connection unless requested, avoiding
unnecessary network startup and tool context. An explicit profile registration is
honored. Use `--no-github` for one launch, or:

```powershell
scc profile set default --no-github
scc profile set default --github
scc mcp list
```

A manually configured server named `github` replaces the built-in definition.
Automatic credentials are not attached to overridden endpoints; configure their
authentication explicitly.

## Execution profiles and agents

Profiles define reusable defaults for new conversations. Project overlays provide
repository-specific configuration, while agent definitions provide task-specific
instructions and tool selections.

```powershell
scc profile create focused --from plan
scc profile set focused --model sonnet --effort high
scc profile set focused --system-prompt-file C:\src\guidelines.txt
scc profile use focused
scc profile show focused
scc profile import team .\team-profile.json
```

The `inherit` permission selection delegates the initial mode to Claude. Once the
session starts, its execution snapshot retains the resolved configuration. Changes
to that session do not modify the defaults used by other conversations.

### Reusable agents

```powershell
scc agent scaffold .\reviewer.json
scc agent import reviewer .\reviewer.json
scc agent list
scc --workspace api --agent reviewer
```

Agent files contain `description`, `prompt`, optional `tools`, and optional `model`.
Only the selected definition is supplied to the engine; no background agent starts
automatically.

### Project overlays

```powershell
scc config init .\superclaude.json
scc config validate .\superclaude.json
scc --config .\superclaude.json
```

```json
{
  "version": 1,
  "settings": {
    "permissionMode": "plan",
    "model": "sonnet",
    "github": true
  }
}
```

An overlay is loaded when explicitly selected, and its effective values are saved
with the session. Plugin and system-prompt paths resolve relative to the overlay
file. For new sessions, profile selection follows explicit options, the overlay,
workspace assignment, then the default profile. Resumes use the saved execution
snapshot unless configuration is explicitly overridden.

## Local command reference

These menu commands execute deterministic local code and require **no model turn**:

| Command           | Purpose                                            |
| ----------------- | -------------------------------------------------- |
| `/scc:help`       | Display the command reference                      |
| `/scc:status`     | Inspect the wrapper's active launch context        |
| `/scc:workspaces` | List registered workspaces                         |
| `/scc:profiles`   | Inspect reusable profiles                          |
| `/scc:sessions`   | List session records                               |
| `/scc:tools`      | Inspect the session's MCP and plugin configuration |
| `/scc:agents`     | List reusable agents                               |
| `/scc:jobs`       | Find saved automation results                      |
| `/scc:configure`  | Apply exact configuration CLI arguments            |

For example:

```text
/scc:profiles
/scc:configure profile create review --from plan
/scc:configure profile set review --model sonnet
/scc:configure workspace add api "C:\src\my api"
/scc:configure mcp list
```

`/scc:configure` accepts the same arguments as the `workspace`, `profile`, `agent`,
`mcp`, `plugin` and `config` CLI groups. Quoted paths are preserved, and arguments
are not evaluated by a shell. With no arguments it prints usage examples. Profile
and integration changes affect new sessions; existing conversations retain their
saved configuration unless explicitly overridden. `/scc:auto` changes the current
conversation's permission mode.

Three context-aware skills intentionally invoke Claude:

| Skill            | Purpose                                  |
| ---------------- | ---------------------------------------- |
| `/scc:workspace` | Understand the current repository        |
| `/scc:review`    | Review code changes                      |
| `/scc:handoff`   | Write a context-aware continuation brief |

The optional `superclaude` MCP management tools remain available to these AI
workflows and to ordinary requests. The local menu commands do not depend on them.

Use `--no-integration` to omit this plugin and management server. Use `--no-plugins`
to omit all wrapper-managed plugins. These switches do not uninstall native plugins.

## MCP and plugin management

```powershell
scc mcp add local-tool --command node --args-json '["C:\\tools\\server.mjs"]'
scc mcp import .\my-mcp.json --profile focused
scc mcp list --profile focused --json
scc mcp remove local-tool

scc plugin add C:\tools\my-plugin --profile focused
scc plugin validate C:\tools\my-plugin
scc plugin list
scc plugin installed
scc marketplace list
```

MCP imports use `{ "mcpServers": { ... } }`. Basic `stdio`, `http` and `sse` transports
are validated; `--env` and `--header` are repeatable. Name collisions require
`--replace`. Sensitive fields are redacted when configuration is displayed.

`--strict-mcp` uses native strict MCP loading while retaining explicitly enabled
wrapper services. Advanced native configuration is available through `scc mcp native`.
Plugin lifecycle commands include `install`, `uninstall`, `update`, `enable` and
`disable`, all through the wrapper.

## Automation and evaluation

### Batch execution

Batch inputs are JSONL records specifying a task ID, working directory and prompt:

```jsonl
{"id":"api-review","cwd":"C:\\src\\api","prompt":"Review the current changes without editing files."}
{"id":"ui-review","cwd":"C:\\src\\frontend","prompt":"Review the current changes without editing files."}
```

```powershell
scc batch plan .\tasks.jsonl
scc batch run .\tasks.jsonl --concurrency 2 --timeout-seconds 300
scc jobs list
scc jobs show 12ab34cd
```

Cases in the same resolved directory are serialized to avoid competing writers.
Concurrency defaults to one and is limited to eight. Time and turn limits are opt-in;
the wrapper does not silently truncate tasks. Ctrl+C cancels running cases and stops
scheduling new ones. There are no automatic retries or model substitutions.

### Output evaluation

```powershell
scc eval plan .\examples\sanity.eval.json
scc eval run .\examples\sanity.eval.json --max-turns 4
scc eval check .\examples\sanity.eval.json --responses .\saved-responses
scc eval compare 12ab34cd 56ef78ab
```

Checks support `equals`, `contains` and `notContains`. Offline `check` reads
`CASE-ID.txt` files without invoking Claude. Engine errors are distinct from failed
expectations. Comparisons report the outcomes of the supplied cases.

Job responses and manifests are saved locally; `--output DIRECTORY` selects another
output location. Result artifacts may contain task data; batch conversations
themselves are ephemeral.

## Diagnostics, monitoring and performance

```powershell
scc doctor
scc status
scc watch sessions
scc watch jobs --once --json
scc --monitor
scc sessions events 12ab34cd
```

Normal print execution inherits native stdin/stdout/stderr without a token-stream
proxy. Windows interactive controls use an original, local pseudoconsole host, not
a replacement agent loop. Management and configuration checkpoints run locally,
without additional model requests or per-tool hooks. Session switching, restart
and mode changes incur native startup cost. MCP integrations retain their normal
connection and context costs.

Detailed activity hooks are off by default. `--monitor` enables asynchronous
metadata-only collection: timestamps, event names and tool names, not prompts,
tool arguments or results. No telemetry uploader or hosted session service is installed.

```powershell
npm run benchmark -- --output benchmarks\latest.json
```

The benchmark measures startup latency and byte transport using a synthetic engine.
It does not measure model quality. Deployment-specific startup and integration
overhead should be evaluated separately.

## Configuration and local state

| Setting         | Default                                                       |
| --------------- | ------------------------------------------------------------- |
| Windows state   | `%LOCALAPPDATA%\SuperClaudeCode`                              |
| Other platforms | `$XDG_CONFIG_HOME/superclaude` or `~/.config/superclaude`     |
| State override  | `SUPERCLAUDE_HOME`                                            |
| Engine override | `SUPERCLAUDE_BIN`, then saved override, then normal discovery |

```powershell
scc config path
scc config show
scc config set-claude C:\tools\claude.exe
scc config reset-claude
scc auth status
scc auth login
```

Configuration and session metadata are validated and atomically written. Session
ownership and local handoff controls prevent duplicate owners and active deletion.
Execution snapshots are stored separately under `session-configs` and are excluded
from session listings. They may contain user-provided agent instructions or MCP
configuration, so the state directory should remain private. Automatically resolved
GitHub credentials are not embedded in snapshots or project files.

Authentication and managed policy remain under Claude's control. The wrapper does
not upload session state or bundle an internal-only service or proprietary product
implementation.

Required open-source notices are preserved in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). The Windows host is original source
under `native/`. Claude Code is installed and licensed separately.

SuperClaudeCode's original code is available under the [MIT License](LICENSE),
copyright 2026 Suman. Dependency licenses remain in effect for their respective code.

## Development and verification

See [Architecture](ARCHITECTURE.md) for component boundaries, data ownership and
flow diagrams covering launch, session control, updates, installation and automation.

From the source checkout:

```powershell
npm ci
npm run check
npm run package:check
npm pack
npm run release:bundle
```

The offline suite covers routing, session numbering, concurrent ownership, keyboard
selection/deletion, configuration continuity, auto-mode and restart flags, direct command dispatch, background
update state, installer checksums/reinstallation, real pseudoconsole behavior,
credential handling, MCP interoperability, agents, batch cancellation and grading.

Live integration checks use isolated wrapper state and synthetic conversations:

```powershell
npm run smoke
npm run smoke:local
npm run smoke:terminal
npm run smoke:rendering
npm run smoke:rendering -- --fullscreen
npm run smoke:sessions
```

`smoke` performs authenticated model and MCP checks and consumes normal Claude usage.
The local-command and rendering checks validate native behavior without requesting
model responses. These tests do not alter ordinary wrapper profiles; native
conversation history follows Claude's retention behavior.
`smoke:sessions` checks native rename synchronization, deletion from both pickers,
same-version update no-ops and restored-session notifications using temporary conversations.
Use `npm run smoke:terminal -- --with-update` to include a real official Claude
update; that optional check updates the installed engine.

The npm source package contains the compiled CLI and Windows terminal host, built-in
plugin, examples, installer and license notices. The one-command installer downloads
a separate release ZIP that also includes production dependencies, so npm is not
needed at installation time. Neither artifact includes Claude Code, credentials,
local state, transcripts or job output. Source control excludes generated bundles
and machine-specific benchmark results.
