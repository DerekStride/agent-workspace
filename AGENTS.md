# Agent Workspace repository guide

## Documentation boundaries

- `README.md` is for people evaluating, installing, and operating agent-workspace.
- `AGENTS.md` owns implementation details, contributor commands, and host compatibility rules.
- The extension injects its own short workspace instruction into session context; there is no prime command. The only skill is `pi-skills/handoff` (Pi), which `/handoff` asks the agent to follow.

## Product boundary

agent-workspace provisions one temporary directory per session under `$AGENT_WORKSPACE_ROOT` (default `/tmp/agent-workspace`) and keeps a hidden `custom_message` (`dev.derekstride.agent-workspace.context-v1`) on the active branch so the instruction survives compaction. It does not expose the path through an environment variable, allocate identities (`agent-id`), or transport messages (`agent-mail`).

On Pi, `/handoff [focus]` asks the agent to write `<workspace>/handoff-<timestamp>.md`, then replaces the conversation with that file in the same session. It never summarizes on its own and never starts, forks, or switches sessions.

`agent-id` is optional. When `agent-id lookup <session-id> --json` succeeds, the workspace folder is the immutable slug; otherwise it is the sanitized session ID. Never require `agent-id` and never add host-specific identity fallbacks.

## Code map

| Path | Responsibility |
|---|---|
| `extensions/agent-workspace.ts` | Shared behavior: slug lookup, directory creation, per-branch instruction dedupe; OMP entry point |
| `extensions/agent-workspace.pi.ts` | Pi entry point: setup after `session_start` via `resources_discover`, plus compact/tree refreshes |
| `extensions/lib/host.ts` | Host detection and the OMP lifecycle event differences |
| `extensions/handoff.ts` | Pi-only `/handoff` command and settle-boundary compaction |
| `pi-skills/handoff/SKILL.md` | Handoff content guide; Pi manifest only |
| `index.ts` | Package entry used by the OMP manifest; re-exports the extension |
| `test/extension.test.ts` | OMP host suite (Bun) |
| `test/extension.pi.test.ts` | Pi host suite (Node `node:test`) |
| `test/handoff.pi.test.ts` | Pi handoff suite (Node `node:test`) |
| `test/fixtures.ts` | Shared harness and helpers used by both suites |

## Lifecycle and state

`hasWorkspaceContextMessage()` walks the current branch backwards from the leaf: a `compaction` entry ends the search (re-inject), and the most recent own `custom_message` (`details.sessionId` equals the current session) decides. It satisfies the check only when it names the currently resolved path (`details.workspacePath`, or the path parsed from legacy message content), so guidance is refreshed when the resolved directory changes (identity availability or `AGENT_WORKSPACE_ROOT`), including A → B → A, while same-path reloads still dedupe. Older directories and their files are never moved or deleted. Inherited parent-session messages never suppress a fork's own instruction.

Workspace setup creates or reuses the directory and ensures its hidden instruction. It does not modify process environment or tool inputs. Failed setup leaves any preexisting workspace files untouched.

## Pi handoff

`/handoff` resolves the workspace with `ensureSessionWorkspace()` and sends a prompt naming the handoff path. If the agent is busy, the prompt goes as a `followUp`. At `agent_before_settle`, once that prompt is on the branch since the latest compaction, the extension reads the file. If the run completed and the file is not empty, it appends three boundary drafts and requests `continue: true`:

- a compaction with `firstKeptEntryId: null`: nothing is kept and no summarization call runs;
- the workspace instruction, because boundary compactions do not emit `session_compact`;
- a displayed `handoff` message that resumes the agent.

A missing or empty file, or a run that did not complete, shows an error and compacts nothing. An aborted run cancels the pending handoff. The skill lives in `pi-skills/`, not `skills/`, because OMP auto-discovers `skills/` in extension packages.

## OMP and Pi host adapter

Keep host differences in `extensions/lib/host.ts`; the shared file must not branch on host. Pi-only features are separate entries listed only in the `pi` manifest, not adapter branches. `extensions/handoff.ts` is one: OMP (verified against 19.0.1) ships a built-in `/handoff` (alias for `/compact handoff`), skips extension commands that reuse built-in names, and has no settle-boundary compaction drafts.

- The OMP entry detects its host lazily and by capability: the first `session_start` creates the adapter from context. OMP contexts expose both `setInterval` and `clearTimer`; do not detect hosts through process environment markers (`AI_AGENT`, `PI_*`), which nested agents inherit.
- The shared lifecycle contract includes `session_start`, `session_compact`, and `session_shutdown`; the Pi-only entry uses Pi's `resources_discover` after `session_start` for initial setup.
- OMP (verified against 18.4.4 `session/agent-session.ts`): `session_switch` fires with reason `new`, `resume`, or `fork` and keeps the extension runtime; `session_branch` fires after `branch()` creates a new session file from an entry; `session_tree` fires after in-session `navigateTree()`. These are three distinct operations; all re-run the workspace setup.
- Pi: runtime replacement restarts the extension, so `session_start` carries `reason: startup | reload | new | resume | fork`; the Pi-only entry provisions the workspace in `resources_discover`, which Pi fires after all `session_start` handlers. This lets Agent ID register before workspace slug lookup regardless of extension order. `session_compact` and `session_tree` refresh guidance after in-session transitions. Pi has no `session_switch`/`session_branch`.
- The workspace path is available only in the hidden session instruction; neither host sets `AGENT_WORKSPACE_PATH` or prefixes it onto Bash commands.
- `execFileSync` receives `env: process.env` explicitly because Bun resolves `PATH` from the child environment, not from live `process.env`.

Maintain both suites together: `test/extension.test.ts` drives OMP's real event names (`session_switch` with reasons, `session_branch`, `session_tree`) under Bun; `test/extension.pi.test.ts` drives Pi's `resources_discover`, `session_compact`, and `session_tree` lifecycle under Node, including the later-Agent-ID-registration case. Both import `test/fixtures.ts`; duplicated shared-behavior cases in each suite are intentional. When changing shared behavior (directory layout, slug fallback, dedupe, and path-change refresh), add matching assertions to both suites. `test/handoff.pi.test.ts` covers the Pi-only handoff and has no OMP counterpart. Keep the `pi` and `omp` manifests in `package.json` explicit so tests and adapter helpers are never loaded as extensions.

## Development

```bash
bun install
bun run typecheck
bun run test:omp
bun run test:pi
```

The OMP suite needs Bun 1.3.14+; the Pi suite needs Node 24+ (native TypeScript type stripping). Mocked contexts establish contract shape only; verify lifecycle changes against the installed hosts:

```bash
omp plugin install "$PWD"
pi install "$PWD"
```

For an isolated live check without touching global settings, start a host with `--no-extensions -e "$PWD/extensions/agent-workspace.ts"` and a dedicated `--session-dir`, then confirm the session JSONL contains exactly one workspace `custom_message` per active branch.

For `/handoff` (verified against Pi 1.6.0), also pass `-e "$PWD/extensions/handoff.ts" --no-skills --skill "$PWD/pi-skills/handoff"` and drive it through RPC or the TUI. Print mode exits before the run the command starts. Confirm the JSONL has a compaction whose `firstKeptEntryId` is its own ID, followed by one workspace instruction and the `handoff` message.
