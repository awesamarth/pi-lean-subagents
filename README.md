# pi-lean-subagents

Minimal subagents for [Pi](https://pi.dev). Four tools, one config block, one command.

Children are headless Pi sessions running **inside your Pi process**: no detached runner, no workflow language, no nesting. They work in the background while the main agent continues, and their results come back as messages. If you quit Pi, they stop; their transcripts stay on disk.

Children have what the main agent has: its tools, skills, `AGENTS.md`, and model providers. Their tool calls run on the main session's tool instances, so extension tools and MCP servers work without loading twice, and your `tool_call` hooks (permission gates and the like) apply to children too. Extension code itself (hooks, widgets, commands) does not run inside children.

## Install

```bash
pi install npm:pi-lean-subagents
# or: pi install git:github.com/awesamarth/pi-lean-subagents
```

## What the main agent gets

| Tool | Does |
|---|---|
| `subagent_spawn({ task, role?, model?, context?, wait? })` | Start a child. `context: "fork"` gives it a copy of the conversation. `wait: true` blocks and returns the result. |
| `subagent_status({ id?, transcript?, wait? })` | List children, or show one with its result and recent steps. `wait: true` blocks until they finish. |
| `subagent_send({ id, message, interrupt? })` | Answer its question, steer it, interrupt and redirect it, or follow up after it finished. |
| `subagent_stop({ id })` | Stop it. It can be continued later with `subagent_send`. |

Children get one extra tool, `ask_parent`, for decisions they cannot make themselves. The question goes to the main agent, which answers or asks you.

## What you get

- A line per running child above the editor: model, time, current step, cost.
- `/agents` (or `/agents 3`): pick a child to see its live transcript; `s` steer or answer, `i` interrupt and redirect, `x` stop. The main agent is told what you did.

## Config

In `~/.pi/agent/settings.json` or a project's `.pi/settings.json`:

```json
{
  "leanSubagents": {
    "tiers": {
      "cheap": ["claude-native/claude-haiku-5-5", "claude-haiku-4-5", "openai-codex/gpt-5.6-luna"],
      "smart": ["claude-native/claude-opus-5-5", "openai-codex/gpt-5.6-sol"]
    },
    "roles": {
      "reviewer": {
        "model": "cheap",
        "tools": ["read", "grep", "find", "ls"],
        "description": "read-only code reviewer",
        "prompt": "You review code. Report findings only; never edit files."
      },
      "worker": { "model": "smart", "description": "implementation of a well-scoped change" }
    },
    "maxConcurrent": 4,
    "timeoutMinutes": 30
  }
}
```

- **Model choice:** a model named in the call wins, then the role's model, then your current model. A model can be a tier name, `provider/id`, or a bare id (`haiku-4.5` works).
- **Tiers are fallback chains.** Models without credentials are skipped. If a model fails before the child does any work (auth, rate limit, quota, network), the next one is tried. Failures after work started are reported, not retried. The result says which model ran and why.
- **`cheap` works without config:** the cheapest model of your current provider, priced from Pi's model catalog (subscription providers borrow the list price of the same model id).
- **Roles** set model, tools, extra instructions, and thinking level. Without `tools`, a child gets the tools the main agent has active. `tools` picks from every tool the main session can run, globs allowed (`mcp__github__*`); built-ins the main agent has switched off (`grep`, `find`, `ls`) run on the child's own copy.
- `codemode` and `tool_search` cannot be proxied, so a child that gets them runs its own copy; the main session's tools behind them (MCP and the like) come along and still run on the main session.
- **Inherited extension tools load on demand.** Without a role `tools` list, a child declares the built-in tools up front; extension and MCP tools are listed by name in its prompt and loaded with `tool_search` when needed, so their full definitions are not sent on every request. Tools switched on in the main session while a child runs (for example by pi-web-access's `web_enable`) reach the child too.
- Children never get subagent tools (from this or other subagent extensions).
- **Background jobs** ([pi-background](https://www.npmjs.com/package/pi-background)): a child that inherits `bg_run` runs its own copy, so its jobs report to the child, not the main conversation. The job tools and their prompt rules stay hidden until the child loads them with `tool_search`, so children that never run jobs don't pay for them. Ending its turn waits for its jobs (and for the first wake-up of `wake_on` jobs); jobs still running when it finishes are stopped. Start a server several children share from the main agent.
- **Time limit:** each run of a child stops after `timeoutMinutes` (default 30, `0` for none). The child is warned 5 minutes before (a fifth of the limit for short limits) and told to wrap up; a follow-up with `subagent_send` continues a stopped child with its context.
- Transcripts: `~/.pi/agent/lean-subagents/sessions/`.
- Tool descriptions list your roles and tiers; run `/reload` after changing them.
