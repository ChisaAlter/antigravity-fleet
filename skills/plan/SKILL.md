---
name: plan
description: Plan mode for a message that opens with /plan — explore first, ask only the questions that change the plan, write a plan sized to the task, change nothing until the person approves.
---

# Plan

Only for a person's message that opens with `/plan`.

1. **Explore before writing**: inspect the code or state the plan touches. Do not ask questions the code answers. Captains must dispatch a read-only explorer (`dispatch_crew` on Go / `crew_dispatch` on DSH) rather than reading repository files directly.
2. **Ask only plan-changing questions**:
   - **Go backend**: Captain or Crew calls `clarify_questions(title, question, options?)`.
   - **DSH backend**: Captain calls `user_ask`; Crew reports `report_to_captain(state="blocked", summary=...)` so the Captain escalates to the user.
3. **Write a right-sized plan**: goal, ordered steps, verification command/artifact per step, and risks. Keep it in your reply (or `PLAN.md` in workspace; Captains record agreed decisions via `drive_write` to `NOTES.md` and track steps with `task_create` / `task_update`).
4. **Gate execution**: modify no implementation files until the user approves.
