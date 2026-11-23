/**
 * Pi-only `/handoff [focus]`: the agent writes a handoff into its workspace, Pi
 * replaces the conversation with it, and the agent resumes in the same session.
 *
 * Listed only in the `pi` manifest. OMP ships a built-in `/handoff` (and skips
 * extension commands that reuse built-in names) and has no settle-boundary
 * compaction drafts.
 *
 * The compaction is appended at `agent_before_settle` with no kept entries, so
 * no summarization call runs. Boundary compactions do not emit
 * `session_compact`, so the workspace instruction is re-appended here.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { ensureSessionWorkspace, workspaceContextMessage } from "./agent-workspace.ts";

// Displayed as the resume message header in the TUI.
export const HANDOFF_RESUME_MESSAGE_TYPE = "handoff";

// Structural slice of Pi's extension API used by this command.
export type HandoffContext = {
  sessionManager: { getSessionId(): string; getBranch(): readonly unknown[] };
  isIdle(): boolean;
  ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
};

export type BoundaryDraft = { type: string } & Record<string, unknown>;
export type BeforeSettleEvent = { entries: BoundaryDraft[]; outcome: "completed" | "aborted" | "error" };
export type BeforeSettleResult = { entries?: BoundaryDraft[]; continue?: boolean };

export type HandoffAPI = {
  registerCommand(
    name: string,
    options: { description: string; handler(args: string, ctx: HandoffContext): Promise<void> },
  ): void;
  sendUserMessage(content: string, options?: { deliverAs?: "steer" | "followUp" }): void;
  on(
    event: "agent_before_settle",
    handler: (event: BeforeSettleEvent, ctx: HandoffContext) => BeforeSettleResult | undefined,
  ): void;
  on(event: "agent_settled", handler: (event: { aborted: boolean }, ctx: HandoffContext) => void): void;
};

type Pending = { path: string; sessionId: string; workspacePath: string };

export function handoffFilePath(workspacePath: string, now = new Date()): string {
  return path.join(workspacePath, `handoff-${now.toISOString().slice(0, 19).replace(/:/g, "-")}.md`);
}

export function buildHandoffPrompt(handoffPath: string, focus: string): string {
  return [
    `The user ran /handoff. Write a handoff for this session to \`${handoffPath}\` following the handoff skill.`,
    focus ? `Focus for what comes next: ${focus}` : "",
    "Do no other work and give the user no compaction steps: when your turn ends, Pi replaces the conversation with this file and you resume from it.",
  ].filter(Boolean).join("\n");
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part && typeof part.text === "string" ? part.text : "")).join("");
}

/** Whether a user message naming the handoff path is on the branch since the latest compaction. */
export function handoffPromptDelivered(entries: readonly unknown[], handoffPath: string): boolean {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index] as { type?: unknown; message?: { role?: unknown; content?: unknown } } | undefined;
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "compaction") return false;
    if (entry.type === "message" && entry.message?.role === "user" && messageText(entry.message.content).includes(handoffPath)) {
      return true;
    }
  }
  return false;
}

function readHandoff(handoffPath: string): string | undefined {
  try {
    const text = fs.readFileSync(handoffPath, "utf-8").trim();
    return text.length > 0 ? text : undefined;
  } catch {
    return undefined;
  }
}

/** Drafts that replace the conversation with the handoff, restore workspace guidance, and resume. */
export function handoffDrafts(pending: Pending, handoff: string): BoundaryDraft[] {
  return [
    {
      type: "compaction",
      summary: `Handoff written before compaction, saved at \`${pending.path}\`:\n\n${handoff}`,
      firstKeptEntryId: null,
      details: { handoffPath: pending.path },
    },
    { type: "custom_message", ...workspaceContextMessage(pending.sessionId, pending.workspacePath) },
    {
      type: "custom_message",
      customType: HANDOFF_RESUME_MESSAGE_TYPE,
      content: [
        `Context was compacted to the handoff above (saved at \`${pending.path}\`).`,
        "Continue from its next steps. If it says to wait for the user, confirm you are caught up in one line and stop.",
      ].join("\n"),
      display: true,
      details: { handoffPath: pending.path },
    },
  ];
}

export default function handoffExtension(pi: HandoffAPI): void {
  let pending: Pending | undefined;

  pi.registerCommand("handoff", {
    description: "Write a handoff to the agent workspace, compact to it, and resume",
    handler: async (args, ctx) => {
      if (pending && !ctx.isIdle()) {
        ctx.ui.notify("A handoff is already in progress", "warning");
        return;
      }
      const sessionId = ctx.sessionManager.getSessionId();
      const workspacePath = ensureSessionWorkspace(sessionId);
      pending = { path: handoffFilePath(workspacePath), sessionId, workspacePath };

      const prompt = buildHandoffPrompt(pending.path, args.trim());
      if (ctx.isIdle()) {
        pi.sendUserMessage(prompt);
      } else {
        pi.sendUserMessage(prompt, { deliverAs: "followUp" });
        ctx.ui.notify("Handoff queued after the current work", "info");
      }
    },
  });

  pi.on("agent_before_settle", (event, ctx) => {
    if (!pending || !handoffPromptDelivered(ctx.sessionManager.getBranch(), pending.path)) return undefined;
    const current = pending;
    pending = undefined;

    const handoff = event.outcome === "completed" ? readHandoff(current.path) : undefined;
    if (!handoff) {
      ctx.ui.notify(`Handoff not compacted: ${current.path} was not written`, "error");
      return undefined;
    }
    ctx.ui.notify(`Compacted to handoff ${current.path}`, "info");
    return { entries: [...event.entries, ...handoffDrafts(current, handoff)], continue: true };
  });

  pi.on("agent_settled", (event, ctx) => {
    if (pending && event.aborted) {
      pending = undefined;
      ctx.ui.notify("Handoff cancelled", "warning");
    }
  });
}
