---
name: delegate
description: Write a delegation brief a crew worker can execute alone — goal, scope, evidence of done, boundaries. Use whenever a Captain hands work to a crew thread.
---

# Delegate

A crew worker cannot see your conversation or its siblings, and runs in its own isolated git worktree. The brief is all it gets.

Every brief, in this order:

1. **Goal** — one sentence: what outcome, not what steps.
2. **Scope** — the exact slice it owns.
3. **Evidence** — the command + expected output, or the artifact, that proves done. If you cannot name it, the unit is not scoped yet: shrink it until you can.
4. **Boundaries** — paths it may write inside its worktree, paths it must not touch (including read-only Captain Drive files via `drive_read`), and actions it must not take.
5. **Report format** — what its final `report_to_captain` call and final reply must contain (default: `PASS`/`ISSUES`/`BLOCKED` + concrete evidence).

Never send a brief that is just a task title. One extra sentence of context beats a reply asking what you meant.
