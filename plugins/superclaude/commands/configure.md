---
description: Save an explicitly requested SuperClaudeCode configuration change.
argument-hint: requested change
---

Requested change: $ARGUMENTS

Use `scc_status` or `scc_list` to resolve the existing configuration when necessary.
If the requested change is clear, call `scc_configure` with the matching typed action.
Do not invent paths, server commands, credentials, profiles or agent instructions.
If required input is missing, ask for that input rather than making an unrelated change.

After success, explain exactly what was saved and that it applies to subsequent sessions.
Do not claim to have changed the active session's tools, permissions or working directory.
