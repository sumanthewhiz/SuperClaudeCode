---
description: Show the SuperClaudeCode commands available inside this conversation.
---

Explain these commands concisely, without running tools or changing configuration:

| Command           | Purpose                                              |
| ----------------- | ---------------------------------------------------- |
| `/scc:status`     | Active workspace, profile, session and configuration |
| `/scc:workspaces` | Registered workspaces                                |
| `/scc:profiles`   | Reusable launch profiles                             |
| `/scc:sessions`   | Wrapper-managed session history                      |
| `/scc:tools`      | Configured MCP servers and local plugins             |
| `/scc:agents`     | Registered reusable agents                           |
| `/scc:jobs`       | Batch and evaluation job IDs                         |
| `/scc:configure`  | Make an explicitly requested configuration change    |
| `/scc:workspace`  | Orient to the current repository                     |
| `/scc:review`     | Review changes without editing                       |
| `/scc:handoff`    | Summarize the conversation for continuation          |

Mention that the `scc_status`, `scc_list`, and `scc_configure` tools are available during
normal conversation. Configuration changes apply to subsequent sessions. Starting a new
workspace or applying another profile uses `scc --workspace NAME --profile NAME`; do not
claim that a running conversation's working directory or permissions were changed.
