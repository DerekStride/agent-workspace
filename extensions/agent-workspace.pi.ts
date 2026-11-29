import type { ContextMessage, SessionContext } from "./lib/host.ts";
import { setupWorkspaceSession } from "./agent-workspace.ts";

/** Pi-specific API shape for lifecycle events used by this entry point. */
export type PiWorkspaceExtensionAPI = {
  on(
    event: "resources_discover" | "session_compact" | "session_tree",
    handler: (event: unknown, context: SessionContext) => void,
  ): void;
  sendMessage(message: ContextMessage): void;
};

/**
 * Pi entry point: provision after all session_start handlers have run, so an
 * optional Agent ID extension can register the session before we resolve its slug.
 */
export default function agentWorkspacePiExtension(pi: PiWorkspaceExtensionAPI): void {
  const handleSession = (_event: unknown, context: SessionContext) => {
    setupWorkspaceSession(context, { sendMessage: (message) => pi.sendMessage(message) });
  };

  pi.on("resources_discover", handleSession);
  pi.on("session_compact", handleSession);
  pi.on("session_tree", handleSession);
}
