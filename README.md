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

## What the wrapper adds

| Capability                     | Practical value                                                                             |
| ------------------------------ | ------------------------------------------------------------------------------------------- |
| `/scc:resume`                  | Switch between named conversations from Claude's native command menu                        |
| `/scc:auto on` / `off`         | Change native permission mode in the current conversation                                   |
| Local management commands      | Inspect and configure the workspace without model turns, thinking time or token charges     |
| `/scc:update` / `/scc:restart` | Update Claude in the background, then resume the same conversation on the updated runtime   |
| GitHub MCP by default          | Work with repositories, issues and pull requests without hand-building an MCP configuration |
| Named workspaces               | Move between repositories without repeatedly entering paths                                 |
| Profiles and project overlays  | Reuse model, agent, permission, tool and plugin selections                                  |
| Reusable agents                | Keep focused instructions and tool sets together                                            |
| Local and marketplace plugins  | Manage extensions through the same CLI                                                      |
| Batch runs and evaluations     | Execute datasets, save results, grade output and compare outcomes                           |
| Monitoring and diagnostics     | Inspect sessions and jobs without extra model calls                                         |

Claude Code remains the execution engine. Its model, tools, permission checks,
streaming interface and conversation storage are not replaced by a second agent loop.

## Install in one command

Run this in **Windows PowerShell**:

```powershell
irm https://github.com/sumanthewhiz/SuperClaudeCode/releases/latest/download/install.ps1 | iex
```

The installer shows the ASCII splash and five progress stages, verifies the release
bundle's SHA-256 checksum, and installs per user without a repository checkout,
manual npm commands or administrator access. It reuses a supported Node.js and Claude
installation, or installs them from their official distributions when needed.

```powershell
scc
# Only if Claude needs sign-in:
scc auth login
```

Run the same installation command again to upgrade SuperClaudeCode. Existing
profiles and session records are stored separately and are preserved. Reopen an
already-running wrapper once after upgrading so its controller and plugin match.
If PowerShell script execution is disabled, use `scc.cmd`; the installer does not
change your execution policy.

Requirements are Windows 10/11, Node.js 22.13+, and Claude Code 2.1.326+ with mods
enabled. A Claude account is required for AI tasks, not for local management
commands. Optional: GitHub CLI, signed in to `github.com`, for automatic GitHub
MCP authentication.

### Build from source

For contributors who prefer a checkout:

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
The repository is public. Authentication is needed only for account-specific GitHub operations.

`scc` opens the integrated conversation directly. The optional menu dashboard is
`scc hub`. Use `scc --native-terminal` for an unwrapped native terminal without the
wrapper's session-switching controller. Read-only and configuration commands still
run locally through the plugin. Core CLI commands and native passthrough remain
available on other platforms; session switching, background update, restart and mode
controls currently require the Windows controller. Building that controller uses the platform C#
compiler; release installations include the compiled host.

## Session switching and auto mode

Type `/scc` in Claude's native editor to see the registered command menu, including
`scc:resume` and `scc:auto`. Select a command or complete its name normally. The
plugin dispatches the selected command directly to local code. The terminal controller
performs the actual picker or mode change: no model turn, MCP-tool selection,
simulated list or profile edit is involved.

| In-conversation command | Action                                                        |
| ----------------------- | ------------------------------------------------------------- |
| `/scc:resume`           | Open the session picker                                       |
| `/scc:auto on`          | Reopen the current conversation in native `auto` mode         |
| `/scc:auto off`         | Reopen the current conversation in native `default` mode      |
| `/scc:auto`             | Choose on or off interactively                                |
| `/scc:help`             | Show command help                                             |
| `/scc:update`           | Download the latest official Claude release in the background |
| `/scc:restart`          | Restart Claude and resume this same saved conversation        |

After installing an update, restart SuperClaudeCode once and resume the saved
conversation so its controller, plugin and MCP server all load the same version.
Commands affect that conversation immediately; they do not wait for a future
unrelated session. Local command output is display-only and is not added to Claude's
model context.

### Update without losing your place

Enter `/scc:update` and continue working. A separate local process runs the official
`claude install latest` command; it does not stop or change the running conversation.
Use `/scc:status` to see whether the update is running, ready or failed, and where its
log is stored. Repeating `/scc:update` while a download is running reuses that update.

When it is ready, enter `/scc:restart`. The wrapper reopens the **same session ID**,
with its saved conversation, name, workspace and permission selection. It chooses
the verified updated executable, including when an older installation is elsewhere
on `PATH`. Restart refuses an unfinished or failed update rather than interrupting
the current session. Without a pending update, it simply restarts the current runtime.

This updates Claude Code itself. Re-run the one-command installer to update the
SuperClaudeCode wrapper.

### Using the session picker

- **Up/Down** moves between sessions; **Page Up/Page Down** scrolls longer lists.
- **Enter** activates the selected session. The previous session becomes inactive.
- **x** requests deletion from SuperClaudeCode; **y** confirms and any other key cancels.
- Active sessions cannot be deleted.
- **Esc** closes the picker without switching.

Both active and inactive sessions are visible. An active conversation in another
updated SuperClaudeCode terminal can be handed over; that terminal then returns
to its shell. For active clients that do not support handoff, activation waits until
they become inactive, with **Esc** available to cancel waiting.

Deletion removes the wrapper's session record and activity metadata. It does **not**
delete project files or Claude's separate native transcript. The confirmation states
this explicitly.

Switching, restart and auto-mode changes gracefully end the current native run and
reopen the saved conversation. Native command dispatch waits for an active turn to
finish; it does not add another agent turn.
This is a native restart, not a prompt asking the model to pretend that settings changed.
`auto` is the engine's classifier-based mode, never an alias for permission bypass.
Native availability and policy restrictions still apply.

New unnamed sessions receive a persistent numeric suffix, such as
`SuperClaudeCode session 1`. Explicit names are preserved, and resumes do not allocate
another number.

## Example: move between implementation and review

```powershell
scc workspace add api C:\src\api
scc profile create review --from plan
scc workspace add frontend C:\src\frontend --profile review
scc --workspace api --name "API pagination"
```

Work on pagination, then enter `/scc:resume` to select an earlier frontend review.
Return to the pagination conversation from the same picker; its context is retained.
Use `/scc:auto off` when you want normal permission prompts before further changes.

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
and listings cover sessions created through this wrapper. `forget` removes only
the wrapper record. Workspace removal never deletes the workspace's files.

## GitHub is ready to connect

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

### Example: investigate a pull request

```powershell
scc --workspace api
```

Ask: “Read pull request 123 in my repository, summarize the changed behavior, and
check whether the local implementation covers the review comments.” The GitHub
server supplies remote context while Claude works in the selected local workspace.
Write operations remain subject to native permissions and the GitHub account's rights.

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

## Profiles, project settings and agents

```powershell
scc profile create focused --from plan
scc profile set focused --model sonnet --effort high
scc profile set focused --system-prompt-file C:\src\guidelines.txt
scc profile use focused
scc profile show focused
scc profile import team .\team-profile.json
```

The default `inherit` permission selection leaves native settings unchanged.
Explicit permission selections, including `/scc:auto` changes, are saved with a
session. They do not change the default profile for other conversations.

### Example: a reusable review agent

```powershell
scc agent scaffold .\reviewer.json
scc agent import reviewer .\reviewer.json
scc agent list
scc --workspace api --agent reviewer
```

Agent files contain `description`, `prompt`, optional `tools`, and optional `model`.
Only the selected definition is supplied to the engine; no background agent starts
automatically.

### Example: portable repository settings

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

Overlays are loaded only when explicitly selected, or when resuming a session that
selected one. Paths inside an overlay are relative to its file. Profiles are selected
from explicit options, the resumed session, the overlay, workspace assignment, then
the default. Explicit launch and saved session permission overrides take precedence.

## More in-conversation tools

These menu commands execute deterministic local code and require **no model turn**:

| Command           | Purpose                                     |
| ----------------- | ------------------------------------------- |
| `/scc:help`       | Discover the integration                    |
| `/scc:status`     | Inspect the wrapper's active launch context |
| `/scc:workspaces` | List registered workspaces                  |
| `/scc:profiles`   | Inspect reusable profiles                   |
| `/scc:sessions`   | List session records                        |
| `/scc:tools`      | Inspect MCP and local plugin registrations  |
| `/scc:agents`     | List reusable agents                        |
| `/scc:jobs`       | Find saved automation results               |
| `/scc:configure`  | Apply exact configuration CLI arguments     |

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
are not evaluated by a shell. With no arguments it prints examples. Saved profile
and integration changes apply to subsequent launches; use `/scc:auto` for the
current conversation's permission mode.

Three explicitly AI-powered skills use normal Claude turns:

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

## Repeat tasks and evaluate results

### Example: run independent tasks across repositories

Create a JSONL dataset:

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

### Example: catch an output regression

```powershell
scc eval plan .\examples\sanity.eval.json
scc eval run .\examples\sanity.eval.json --max-turns 4
scc eval check .\examples\sanity.eval.json --responses .\saved-responses
scc eval compare 12ab34cd 56ef78ab
```

Checks support `equals`, `contains` and `notContains`. Offline `check` reads
`CASE-ID.txt` files without invoking Claude. Engine errors are distinct from failed
expectations. Comparisons report case outcomes, not universal model-quality claims.

Job responses and manifests are saved locally; `--output DIRECTORY` selects another
output location. These intentional artifacts can contain task data. Batch
conversations themselves are ephemeral.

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
a replacement agent loop. Local command dispatch runs only for an invoked command;
it adds no model request, reasoning loop or per-tool hook to ordinary coding tasks.
Session switching, restart and mode changes have native startup cost; GitHub and
other MCP services have their normal connection/context cost.

Detailed activity hooks are off by default. `--monitor` enables asynchronous
metadata-only collection: timestamps, event names and tool names, not prompts,
tool arguments or results. No telemetry uploader or hosted session service is installed.

```powershell
npm run benchmark -- --output benchmarks\latest.json
```

The benchmark measures local startup and byte transport using a synthetic engine.
It is not a model-quality benchmark. Zero overhead or universal quality parity is
not claimed.

## Configuration and data boundaries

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
Credentials are not copied into project files. Public GitHub connectivity is an
explicit built-in integration; no internal-only service or proprietary product
implementation is bundled.

Required open-source notices are preserved in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). The Windows host is original source
under `native/`. Claude Code is installed and licensed separately.

SuperClaudeCode's original code is available under the [MIT License](LICENSE),
copyright 2026 Suman. Dependency licenses remain in effect for their respective code.

## Build and verification

From the source checkout:

```powershell
npm ci
npm run check
npm run package:check
npm pack
npm run release:bundle
```

The offline suite covers routing, session numbering, concurrent ownership, keyboard
selection/deletion, auto-mode and restart flags, direct command dispatch, background
update state, installer checksums/reinstallation, real pseudoconsole behavior,
credential handling, MCP interoperability, agents, batch cancellation and grading.

Optional live checks consume normal Claude usage:

```powershell
npm run smoke
npm run smoke:local
npm run smoke:terminal
```

`smoke:local` checks native result records for zero model turns, zero API time and
zero model cost. Live tests use isolated wrapper state and synthetic conversations. They do not
modify your ordinary wrapper profiles. Native history retains its normal behavior.
Use `npm run smoke:terminal -- --with-update` to include a real official Claude
update; that optional check updates the installed engine.

The npm source package contains the compiled CLI and Windows terminal host, built-in
plugin, examples, installer and license notices. The one-command installer downloads
a separate release ZIP that also includes production dependencies, so npm is not
needed at installation time. Neither artifact includes Claude Code, credentials,
local state, transcripts or job output. Source control excludes generated bundles
and machine-specific benchmark results.
