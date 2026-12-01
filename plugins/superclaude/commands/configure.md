---
description: Run exact SuperClaudeCode configuration arguments locally (no model).
argument-hint: 'profile|workspace|agent|mcp|plugin|config ...'
disable-model-invocation: true
---

This local command parses exact CLI arguments without a model turn, for example
`/scc:configure profile create review --from plan`. If this text reaches Claude,
report that the local handler requires Claude Code 2.1.326 or later with mods
enabled, then stop. Do not interpret natural language or call a substitute tool.
