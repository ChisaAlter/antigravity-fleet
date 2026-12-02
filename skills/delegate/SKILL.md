---
name: delegate
description: Write a delegation brief a crew worker can execute alone — goal, scope, evidence of done, boundaries. Use whenever a Captain hands work to a crew thread.
---

# Delegate

A crew worker cannot see your conversation or sibling threads; code-editing roles (`coder`) run in an isolated git worktree by default (`useWorktree: true`). The brief is all it gets.

Dispatch via `dispatch_crew` (Go) or `crew_dispatch` (DSH); follow up or request rework via `message_crew` (Go) or `crew_message` (DSH).

Every brief, in this order:

1. **Goal** — one sentence: what outcome, not step-by-step micro-instructions.
2. **Scope** — exact files, modules, or questions owned.
3. **Evidence** — exact command + expected output, or artifact path, that proves done. If unspecifiable, shrink the unit first.
4. **Boundaries** — writable paths inside its worktree, forbidden paths (never edit sibling worktrees or Captain Drive files directly), and forbidden actions (no destructive git ops).
5. **Report format** — require `report_to_captain`:
   - **Go backend**: `report_to_captain(state="final", summary, reportMarkdown?, reviewVerdict?)` (plus `issue_update` if bound to `TSK-N`; defaults to `PASS` / `ISSUES` / `BLOCKED` + concrete evidence).
   - **DSH backend**: `report_to_captain(state="final" | "blocked" | "progress", summary)` + concise closing answer.

Never dispatch a bare task title. One extra sentence of context beats a blocked reply.
