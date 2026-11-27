---
name: verify
description: Prove work is done by running the thing, not by trusting a summary. Use before reporting done, reviewing a worker's result, or accepting a claim about behavior.
---

# Verify

- Green checks are an input to a verdict, not a verdict. Read the worktree diff or the artifact, not only the worker's summary.
- For behavioral work, run the actual command the brief named in the workspace/worktree and compare the output to the expected one. A type check alone is not behavior.
- A verdict covers one specific state. If the worker changed things after your check, the verdict is stale.
- When a claim cannot be verified locally, say `UNVERIFIED` and name what would verify it — do not convert "I couldn't check" into "it works".
