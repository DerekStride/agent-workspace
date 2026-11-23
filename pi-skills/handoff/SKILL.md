---
name: handoff
description: Write a handoff into the per-session agent workspace so the session can compact to it and resume with the same session ID and workspace. Use when /handoff asks for one, or when the user asks for a handoff.
---

# Handoff

Write the handoff to the path you were given, else `<agent workspace>/handoff-<UTC timestamp>.md`. It replaces the conversation, so write it for yourself after compaction: self-contained, terse, specific.

- **Goal**: the task and the user's constraints, preferences, and decisions; quote the user where wording matters.
- **State**: done, in progress, blocked; branches, commits, PRs, uncommitted changes, running terminals or watchers.
- **Findings**: what you learned and why decisions were made; dead ends not to retry.
- **References**: paths, commands, IDs, URLs; workspace files worth rereading. Point to files instead of copying them.
- **Next steps**: the first concrete action, or that you should wait for the user.

When the user ran `/handoff`, write the file and end your turn; Pi replaces the conversation with it and you resume. Otherwise, write the file, then tell the user to send `/compact`, then `Read <path> and continue from its next steps.`
