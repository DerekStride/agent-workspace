import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import agentWorkspaceExtension, { hasWorkspaceContextMessage, WORKSPACE_CONTEXT_MESSAGE_TYPE } from "../extensions/agent-workspace.ts";
import handoffExtension, {
  type BeforeSettleEvent,
  type BeforeSettleResult,
  type BoundaryDraft,
  HANDOFF_RESUME_MESSAGE_TYPE,
  type HandoffAPI,
  type HandoffContext,
  handoffPromptDelivered,
} from "../extensions/handoff.ts";
import { createHarness, fakeAgentIdPath, restoreEnv, saveEnv } from "./fixtures.ts";

// Pi-only: /handoff is listed only in the pi manifest (OMP has a built-in /handoff).

let savedEnv: Record<string, string | undefined>;
let root: string;

beforeEach(() => {
  savedEnv = saveEnv();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-pi-"));
  process.env.AGENT_WORKSPACE_ROOT = root;
  process.env.PATH = "";
});

afterEach(() => {
  restoreEnv(savedEnv);
  fs.rmSync(root, { recursive: true, force: true });
});

type Handler = (event: never, ctx: HandoffContext) => unknown;

function createPiHost(sessionId: string) {
  const commands = new Map<string, (args: string, ctx: HandoffContext) => Promise<void>>();
  const handlers = new Map<string, Handler>();
  const prompts: { content: string; options?: { deliverAs?: "steer" | "followUp" } }[] = [];
  const notices: { message: string; type?: string }[] = [];
  const state = { entries: [] as unknown[], idle: true };
  const ctx: HandoffContext = {
    sessionManager: { getSessionId: () => sessionId, getBranch: () => state.entries },
    isIdle: () => state.idle,
    ui: { notify: (message, type) => notices.push({ message, type }) },
  };
  const api: HandoffAPI = {
    registerCommand(name, options) { commands.set(name, options.handler); },
    sendUserMessage(content, options) { prompts.push({ content, options }); },
    on(event: string, handler: Handler) { handlers.set(event, handler); },
  };
  handoffExtension(api);

  const run = (args = "") => commands.get("handoff")!(args, ctx);
  const deliver = () => state.entries.push({ type: "message", message: { role: "user", content: [{ type: "text", text: prompts.at(-1)!.content }] } });
  const settle = (outcome: BeforeSettleEvent["outcome"] = "completed", entries: BoundaryDraft[] = []) =>
    (handlers.get("agent_before_settle") as (e: BeforeSettleEvent, c: HandoffContext) => BeforeSettleResult | undefined)(
      { entries, outcome }, ctx);
  const settled = (aborted: boolean) => (handlers.get("agent_settled") as (e: { aborted: boolean }, c: HandoffContext) => void)({ aborted }, ctx);
  const handoffPath = () => /`([^`]+handoff-[^`]+\.md)`/.exec(prompts.at(-1)!.content)![1];
  return { commands, handlers, prompts, notices, state, run, deliver, settle, settled, handoffPath };
}

test("registers /handoff and Pi settle hooks only", () => {
  const host = createPiHost("pi-session");
  assert.deepEqual([...host.commands.keys()], ["handoff"]);
  assert.deepEqual([...host.handlers.keys()].sort(), ["agent_before_settle", "agent_settled"]);
});

test("asks for a handoff in the session workspace, with optional focus", async () => {
  const host = createPiHost("pi-session");
  await host.run("  ship the docs  ");
  const workspace = path.join(root, "pi-session");
  assert.ok(fs.statSync(workspace).isDirectory());
  assert.equal(host.prompts.length, 1);
  assert.equal(host.prompts[0].options, undefined);
  assert.equal(path.dirname(host.handoffPath()), workspace);
  assert.match(path.basename(host.handoffPath()), /^handoff-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.md$/);
  assert.ok(host.prompts[0].content.includes("following the handoff skill"));
  assert.ok(host.prompts[0].content.includes("Focus for what comes next: ship the docs"));

  await host.run();
  assert.ok(!host.prompts[1].content.includes("Focus"));
});

test("uses the agent-id slug workspace", async () => {
  const fake = fakeAgentIdPath("oriole-thatcher-lighthouse");
  try {
    process.env.PATH = fake.PATH;
    const host = createPiHost("pi-session");
    await host.run();
    assert.equal(path.dirname(host.handoffPath()), path.join(root, "oriole-thatcher-lighthouse"));
  } finally {
    fs.rmSync(fake.bin, { recursive: true, force: true });
  }
});

test("queues behind running work and refuses a second handoff while busy", async () => {
  const host = createPiHost("pi-session");
  host.state.idle = false;
  await host.run();
  assert.deepEqual(host.prompts[0].options, { deliverAs: "followUp" });
  assert.equal(host.notices[0].message, "Handoff queued after the current work");

  // The running work settles before the queued prompt reaches the transcript.
  assert.equal(host.settle(), undefined);

  await host.run();
  assert.equal(host.prompts.length, 1);
  assert.deepEqual(host.notices[1], { message: "A handoff is already in progress", type: "warning" });
});

test("replaces the conversation with the handoff, restores workspace guidance, and resumes", async () => {
  const host = createPiHost("pi-session");
  await host.run();
  host.deliver();
  const handoffPath = host.handoffPath();
  fs.writeFileSync(handoffPath, "# Handoff\n\n## Next steps\n- wait\n");
  const other: BoundaryDraft = { type: "custom", customType: "other-extension" };

  const result = host.settle("completed", [other]);
  assert.ok(result);
  assert.equal(result.continue, true);
  const [first, compaction, guidance, resume] = result.entries!;
  assert.equal(first, other);
  assert.deepEqual(compaction, {
    type: "compaction",
    summary: `Handoff written before compaction, saved at \`${handoffPath}\`:\n\n# Handoff\n\n## Next steps\n- wait`,
    firstKeptEntryId: null,
    details: { handoffPath },
  });
  const workspace = path.join(root, "pi-session");
  assert.equal(guidance.type, "custom_message");
  assert.equal(guidance.customType, WORKSPACE_CONTEXT_MESSAGE_TYPE);
  assert.equal(guidance.display, false);
  assert.deepEqual(guidance.details, { sessionId: "pi-session", workspacePath: workspace });
  assert.equal(resume.customType, HANDOFF_RESUME_MESSAGE_TYPE);
  assert.equal(resume.display, true);
  assert.ok(String(resume.content).includes(handoffPath));
  assert.equal(result.entries!.length, 4);
  assert.deepEqual(host.notices.at(-1), { message: `Compacted to handoff ${handoffPath}`, type: "info" });

  // One handoff per command.
  assert.equal(host.settle(), undefined);
});

test("the restored guidance satisfies agent-workspace after the drafted compaction", async () => {
  const host = createPiHost("pi-session");
  await host.run();
  host.deliver();
  fs.writeFileSync(host.handoffPath(), "handoff");
  const drafts = host.settle()!.entries!;

  // Pi appends the drafts to the branch; a later session_start must not add guidance.
  const h = createHarness("pi-session");
  h.state.entries = [...host.state.entries, ...drafts];
  assert.equal(hasWorkspaceContextMessage(h.state.entries, "pi-session", path.join(root, "pi-session")), true);
  agentWorkspaceExtension(h.api);
  h.fire("session_start", { type: "session_start", reason: "resume" });
  assert.equal(h.sent.length, 0);
});

test("does not compact when the handoff is missing, empty, or the run did not complete", async () => {
  for (const [outcome, contents] of [["completed", undefined], ["completed", "  \n"], ["error", "handoff"], ["aborted", "handoff"]] as const) {
    const host = createPiHost("pi-session");
    await host.run();
    host.deliver();
    if (contents !== undefined) fs.writeFileSync(host.handoffPath(), contents);
    assert.equal(host.settle(outcome), undefined);
    assert.deepEqual(host.notices.at(-1), { message: `Handoff not compacted: ${host.handoffPath()} was not written`, type: "error" });
    assert.equal(host.settle(), undefined);
    fs.rmSync(host.handoffPath(), { force: true });
  }
});

test("an aborted run cancels the pending handoff", async () => {
  const host = createPiHost("pi-session");
  await host.run();
  host.settled(true);
  assert.deepEqual(host.notices.at(-1), { message: "Handoff cancelled", type: "warning" });
  host.deliver();
  fs.writeFileSync(host.handoffPath(), "handoff");
  assert.equal(host.settle(), undefined);

  // A normal settle leaves a pending handoff alone.
  await host.run();
  host.settled(false);
  host.deliver();
  fs.writeFileSync(host.handoffPath(), "handoff");
  assert.ok(host.settle());
});

test("finds the handoff prompt only since the latest compaction", () => {
  const p = "/tmp/ws/handoff-x.md";
  const user = (content: unknown) => ({ type: "message", message: { role: "user", content } });
  assert.equal(handoffPromptDelivered([user(`write to \`${p}\``)], p), true);
  assert.equal(handoffPromptDelivered([user([{ type: "text", text: `write ${p}` }])], p), true);
  assert.equal(handoffPromptDelivered([user(`write ${p}`), { type: "compaction" }], p), false);
  assert.equal(handoffPromptDelivered([{ type: "message", message: { role: "assistant", content: p } }], p), false);
  assert.equal(handoffPromptDelivered([], p), false);
});
