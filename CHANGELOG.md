# Changelog

## [0.1.0] - 2026-12-06

- First release: `subagent_spawn`, `subagent_status`, `subagent_send`, `subagent_stop`, and `ask_parent` for children.
- Roles and tiers in the `leanSubagents` settings block; tiers are fallback chains.
- Children inherit the main agent's tools (run on the main session's instances), skills, `AGENTS.md`, and providers.
- `/agents` overlay with live transcripts, steer, interrupt, and stop.
