# Changelog

## [0.1.5] - 2026-12-17

- `pi -p` and `--mode json` no longer exit while subagents are still running: Pi waits until a result (or a question) arrives, continues with it, and exits once every child has reported. Before, the run ended right after spawning and the results were lost.
- A child that finished after its session shut down (exit, `/new`, reload) could crash Pi with "extension ctx is stale"; it now ends quietly.

## [0.1.4] - 2026-12-15

- A result that arrives while the main agent is busy waits in Pi's steering queue, which Escape clears. It used to be lost there; now it is added to the chat after the run ends (without starting a turn when you pressed Escape), so the agent sees it on your next message.
- Some models can stream empty reasoning without end while a result waits behind the response (seen with gpt-6.3-astra: 420 empty reasoning blocks, no text, no tool call). While subagents are running or a result is waiting, a response with 50 empty reasoning blocks and nothing else is stopped with a warning, and the waiting results start a new turn.
- `subagent_spawn` description is shorter: 517 → 420 tokens on every request. An A/B test of 40 runs (gpt-6.3-astra and gpt-6-luna; parallel spawns, a named tier, fork context, waiting, working alongside) showed no difference in how the model uses it. The time limit is still stated in the child's prompt and in a timed-out result.

## [0.1.3] - 2026-12-07

- Background-job tools in children are hidden until loaded with `tool_search`, along with pi-background's prompt rules: about 850 fewer tokens on every child request (11.9k → 11.0k in a measured child). Children still find them on their own.

## [0.1.2] - 2026-12-07

- Children get background jobs again, done right: a child runs its own copy of pi-background, so job results, `wake_on` matches and stall warnings reach the child instead of the main conversation. Ending its turn waits for its jobs, including the first wake-up of `wake_on` jobs; jobs still running when the child finishes (or when Pi exits) are stopped.
- The time limit is visible: the child's prompt states it, the child gets a wrap-up warning before it (5 minutes, or a fifth of short limits), `subagent_spawn` mentions it, and a timed-out result says a follow-up continues it.

## [0.1.1] - 2026-12-07

- Inherited extension and MCP tools are deferred in children: listed by name in the child's prompt, loaded with `tool_search` on demand. Role `tools` lists still declare everything they name.
- Children pick up tools switched on in the main session while they run, so loaders such as pi-web-access's `web_enable` work from a child (before, the tools were enabled in the main session only).
- Children no longer get background-job tools (`bg_run`, `bg_status`, `bg_kill`).
- `subagent_send` notes that a follow-up keeps everything the child has read, so unrelated work should go to a fresh child.

## [0.1.0] - 2026-12-06

- First release: `subagent_spawn`, `subagent_status`, `subagent_send`, `subagent_stop`, and `ask_parent` for children.
- Roles and tiers in the `leanSubagents` settings block; tiers are fallback chains.
- Children inherit the main agent's tools (run on the main session's instances), skills, `AGENTS.md`, and providers.
- `/agents` overlay with live transcripts, steer, interrupt, and stop.
