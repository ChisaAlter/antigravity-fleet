---
name: swarm
description: Fan out N crew workers on parallel slices in isolated worktrees, drain their reports, and return one consolidated answer. Use for parallel coverage, races, or partitioned exploration.
---

# Swarm

1. **Frame.** State the done predicate and the report shape. Choose slices (partition the space), a race (identical briefs, pick by declared rule), or a mix. Declare the selection rule before spawning.
2. **Fan out.** One brief per worker — each stands alone (see `skills/delegate/SKILL.md`). Give each worker non-overlapping writable paths inside its isolated worktree. Spawn them all before calling `end_turn`.
3. **Aggregate.** `thread_completion` events arrive as workers finish. Drop a result missing the evidence its brief demanded; record it as a gap. A gap is not a pass. Inspect diffs before approving merges; do not paste raw worker dumps into your report.
4. **Report.** One consolidated report: result table, one-line issues, gaps, and the selection rule if raced.

If a worker stalls or loops, stop or replace it — retry by cause: smaller scope after a context blowout, same brief after a dropped run, different model or driver (`native | claude | codex`) after tool errors.
