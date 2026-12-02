# SuperClaudeCode

**A command-line workspace for Claude Code, that makes life easier!**

SuperClaudeCode adds session switching, native auto-mode controls, GitHub connectivity, reusable configurations, and repeatable task execution. It uses your installed Claude Code and existing sign-in.

Start with `scc`, keep working in Claude's native terminal, and manage the surrounding workflow without leaving the conversation.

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

Claude Code remains the execution engine. Its model, tools, permission checks, streaming interface and conversation storage are not replaced by a second agent loop.

---

## Quickstart (Windows)

### Prerequisites
- **OS:** Windows 10 or Windows 11
- **Runtimes:** Node.js `22.13+` and Claude Code `2.1.333+` with mods enabled *(existing installations are reused automatically)*
- **Optional:** GitHub CLI (`gh auth login` to `github.com`) for automatic GitHub MCP authentication

### 1. Install
Run in **Windows PowerShell** (no repository checkout, manual npm setup, or administrator access required):

```powershell
irm https://github.com/sumanthewhiz/SuperClaudeCode/releases/latest/download/install.ps1 | iex
```

For developers who already have Node.js and Claude Code, the npm package name is
`superclaudecode`; its commands remain `scc` and `superclaude`:

```powershell
npm install --global superclaudecode --omit=optional --registry=https://registry.npmjs.org/
```

The npm distribution includes the compiled CLI and Windows terminal host. npm
manages its installation prefix and dependencies; the folder prompt applies only
to the PowerShell installer. `--omit=optional` requests omission of unused SDK
runtime packages, although npm versions can differ in how they handle global
optional dependencies. SCC uses your separately installed/configured Claude Code,
not the SDK's optional runtime.

### 2. Verify & Launch
Open a **new** terminal window and run:

```powershell
scc doctor
scc
# Sign in when required:
scc auth login
```

---

## Your First 60 Seconds in `scc`

| Goal | Command | What Happens |
| :--- | :--- | :--- |
| **Browse, rename, or delete sessions** | `/scc:resume` | Opens the unified session picker across native and SCC sessions (`x` + `y` deletes cleanly from both) |
| **Toggle auto mode live** | `/scc:auto on` / `/scc:auto off` | Switches native permission mode cleanly without losing your conversation context |
| **Preserve session config on resume** | `scc --resume <id>` | Restores that session's saved profile, model, effort, permission mode, agents, and MCP servers |
| **Update Claude Code in the background** | `/scc:update` → `/scc:restart` | Downloads the latest official Claude release in the background and restarts onto the exact same session ID |
| **Switch between named repos** | `scc workspace add api C:\src\api` | Launches `scc --workspace api` with that repo's bound profile and session history |
| **Run datasets & grade outputs** | `scc batch` / `scc eval` | Executes repeatable evaluation runs, saves results, grades output, and compares outcomes |

---

## What SuperClaudeCode adds

| Command | Capability | Value |
| :--- | :--- | :--- |
| `/scc:resume` | Native session management | Browse Claude's own sessions, see current names and delete confirmed conversations from both lists |
| `scc --resume <id>`, `/scc:restart` | Configuration continuity | Restore each conversation's execution settings rather than rebuilding them from current defaults |
| `/scc:auto on`, `/scc:auto off` | Live auto-mode controls | Change native permission mode without restarting when it already matches |
| `/scc:status`, `/scc:configure` | Local workspace management | Inspect and configure the workspace without model turns or token charges |
| `/scc:update`, `/scc:restart` | Version-aware runtime updates | Download only newer releases and receive confirmation when the same conversation is restored |
| `scc` | GitHub MCP by default | Work with repositories, issues and pull requests without hand-building an MCP configuration |
| `scc workspace` | Named workspaces | Move between repositories without repeatedly entering paths |
| `scc profile`, `scc --config <file>` | Profiles and project overlays | Reuse model, agent, permission, tool and plugin selections |
| `scc agent`, `scc --agent <name>` | Reusable agents | Keep focused instructions and tool sets together |
| `scc plugin`, `scc marketplace` | Local and marketplace plugins | Manage extensions through the same CLI |
| `scc batch`, `scc eval` | Batch runs and evaluations | Execute datasets, save results, grade output and compare outcomes |
| `scc watch sessions`, `scc watch jobs`, `scc doctor` | Monitoring and diagnostics | Inspect sessions and jobs without extra model calls |

---

## Installation & Runtime Details

Before downloading the release, the installer displays the expanded default folder, `%USERPROFILE%\SuperClaudeCode`. Press **Enter** to keep it, or enter another folder. **Ctrl+C** cancels before installation starts. An explicit `-InstallRoot` selects the destination without a prompt for unattended runs; otherwise a non-interactive run stops rather than silently choosing a location.

The per-user installer verifies the release checksum and prepares the required runtimes. Supported Node.js and Claude Code installations are reused; missing or outdated runtimes are obtained from their official distributions. Interrupted downloads are retried automatically, with native curl and PowerShell fallback paths. Partial files are discarded, and checksum verification completes before the installation is activated.

Re-running `install.ps1` upgrades SuperClaudeCode without removing profiles or session data. Exit and reopen existing SCC terminals after a wrapper upgrade so the controller and plugin run the same version. The selected installation is placed first on your user `PATH`; existing installations and saved session data are not removed when you choose a different folder. If PowerShell script execution is disabled, use `scc.cmd`; the installer does not change your execution policy.

Claude authentication remains with the native runtime. A GitHub CLI sign-in to `github.com` enables automatic GitHub MCP authentication.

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

Without linking, use `.\superclaude.ps1` or `node .\dist\cli.js` in place of `scc`. The source repository and release downloads are public.

`scc` starts the integrated terminal. `scc hub` provides a menu-based management interface. `scc --native-terminal` uses the native terminal without the wrapper's session-switching controller. Read-only and configuration commands still run locally through the plugin. Core CLI commands and native passthrough remain available on other platforms; session switching, background update, restart and mode controls currently require the Windows controller. Source builds use the platform C# compiler; release installations include the compiled host.

---

## Session management

The `/scc` command menu is part of Claude's native editor. Management commands execute local code rather than requesting model-generated actions. Session switching and permission-mode changes are handled by the terminal controller.

| In-conversation command | Action |
| :--- | :--- |
| `/scc:resume` | Open the session picker |
| `/scc:auto on` | Enable native auto mode; leave an already-enabled session running |
| `/scc:auto off` | Select native default mode; avoid a restart when it already matches |
| `/scc:auto` | Choose on or off interactively |
| `/scc:help` | Show command help |
| `/scc:update` | Download the latest official Claude release in the background |
| `/scc:restart` | Restart Claude and resume this same saved conversation |

Commands operate on the current conversation. Their output is display-only and does not add management messages to the model's context.

### Configuration continuity

Each session has a private execution snapshot. Resuming it from the picker, restarting it, or launching a fresh `scc --resume` process restores its effective profile, model and effort selection, permission mode, agent definition, tool restrictions, additional directories, MCP servers, plugins, native settings, and saved native arguments. Subsequent edits to a global profile or project overlay do not silently change an existing conversation.

The bundled integration checkpoints live native model and permission-mode changes, session permission rules, and effort selections made with `/effort <level>`. Explicit launch options can override individual saved values:

```powershell
scc --resume 12ab34cd
scc --resume 12ab34cd --model sonnet --effort high
scc --resume 12ab34cd --permission-mode default
```

An explicit `--profile` or `--config` selects a new base configuration. A new argument block after `--` replaces the saved native-argument block. Prompts, output mode, and per-run budgets remain invocation options. Referenced plugin and prompt files must remain available, and Claude continues to enforce current authentication, model availability, and managed policy. Claude's global preferences and settings changed outside the wrapper remain under native configuration management.

Older sessions without a configuration snapshot are initialized from their available session and profile metadata on the next launch. Previously unsaved launch flags cannot be reconstructed retroactively.

### Runtime updates

`/scc:update` checks the official latest release against the version running in the current conversation. If it is already current, SCC reports that no update or restart is needed and does not run the installer. A newer release is installed in a separate background process while the conversation remains active. The CLI announces completion or failure; `/scc:status` provides the state and, when a download was started, its log location. Repeating the command while a download is running reuses the active update.

When it is ready, enter `/scc:restart`. The wrapper reopens the **same session ID**, with its saved conversation, name, workspace and execution configuration. It chooses the verified updated executable, including when an older installation is elsewhere on `PATH`. Restart refuses an unfinished or failed update rather than interrupting the current session. Without a pending update, it simply restarts the current runtime. Once Claude has restored the requested session, SCC confirms completion with its session ID and running version.

This updates Claude Code itself. Re-run the one-command installer to update the SuperClaudeCode wrapper,
or repeat the npm installation command when using the npm distribution.

### Session picker

The picker reads Claude's native session catalog rather than a separate SCC list. Names changed through `/rename`, native `/resume` or `scc sessions rename` are reflected directly, including while the SCC picker is open. Sessions started outside SCC are included. SCC retains execution settings and ownership metadata, not an independent conversation history or authoritative session name.

- **Up/Down** moves between sessions; **Page Up/Page Down** scrolls longer lists.
- **Ctrl+A** switches between the current directory and all projects.
- **Enter** activates the selected session. The previous session becomes inactive.
- **x** requests permanent deletion of the local conversation; **y** confirms and any other key cancels.
- Active sessions cannot be deleted.
- **Esc** closes the picker and restores the current terminal without switching.

The default view follows native `/resume` visibility: current-directory sessions, with programmatic/headless conversations omitted. CLI session listings also include those automation sessions. Both active and inactive sessions are visible. An active conversation in another updated SuperClaudeCode terminal can be handed over; that terminal then returns to its shell. For active clients that do not support handoff, activation waits until they become inactive, with **Esc** available to cancel waiting.

Confirmed deletion removes the native transcript and its subagent transcripts, along with SCC's execution settings and activity metadata. It disappears from both native `/resume` and `/scc:resume`. Project files are not deleted.

Selecting a saved conversation through native `/resume` inside the managed terminal also uses SCC's controller, so session ownership and saved configuration stay aligned.

Switching, restart and auto-mode changes gracefully end the current native run and reopen the saved conversation. Native command dispatch waits for an active turn to finish; it does not add another agent turn. No restart occurs when the requested auto mode already matches the live native mode. `auto` uses Claude's classifier-based permission handling, not permission bypass. Native availability and policy restrictions still apply.

New unnamed sessions receive a persistent numeric suffix, such as `SuperClaudeCode session 1`. Explicit names are preserved, and resumes do not allocate another number.

---

## Workspace organization

Named workspaces provide stable references to repositories and their preferred launch profiles. A typical implementation-and-review setup is:

```powershell
scc workspace add api C:\src\api
scc profile create review --from plan
scc workspace add frontend C:\src\frontend --profile review
scc --workspace api --name "API pagination"
```

The session picker switches between the implementation and review conversations, retaining each one's context and configuration.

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

IDs may be full UUIDs or unambiguous prefixes of at least four characters. The picker and listings include native Claude sessions, not just those started through SCC. `forget` clears SCC's saved execution settings only; it does not delete the native conversation or hide it from the shared catalog. Use the picker's confirmed deletion when the conversation itself should be removed.

---

## Publishing (maintainers)

The npm release target is the public package `superclaudecode`. The `npm package`
[GitHub Actions workflow](.github/workflows/publish-npm.yml) builds on Windows so
the distribution includes the ConPTY host, runs the checks and verifies a clean
global installation. Its default run **does not publish**; it produces the
`superclaudecode-npm` artifact for review.

For the first publication, download and extract that artifact, authenticate as
`sumanthewhiz` on a machine that can reach the public npm registry, then publish
the exact reviewed tarball. Complete npm's browser sign-in and 2FA prompts locally:

```powershell
npm login --registry=https://registry.npmjs.org/
npm whoami --registry=https://registry.npmjs.org/
npm publish .\superclaudecode-0.2.6.tgz --access public --registry=https://registry.npmjs.org/
```

After the package exists, configure its npm **Trusted Publisher** as GitHub user
`sumanthewhiz`, repository `SuperClaudeCode`, workflow `publish-npm.yml`, with direct
`npm publish` allowed. Subsequent workflow runs with **publish** selected use OIDC
and provenance rather than a stored npm token. Publishing is restricted to `main`.
Each release needs a new package version; npm versions cannot be overwritten.

The `publishConfig` registry prevents accidentally publishing to a configured
private registry. Never commit npm credentials. See the
[npm trusted-publishing guide](https://docs.npmjs.com/trusted-publishers/) and
[architecture document](ARCHITECTURE.md) for additional details.
