---
name: orca-update
description: Preview or roll out the committed documentation harness from this worktree to selected local projects.
---

Run the executable `./orca-update` from the root of this harness worktree. Pass each requested project name or checkout path as a separate literal argument after `--`. If the destinations are unclear, ask which projects to update.

For a preview, use `./orca-update --plan -- <projects...>`. For a requested rollout, use `./orca-update -- <projects...>` and wait for completion. The release is the committed `template/` in this worktree. If the requested changes are still uncommitted, identify them before distributing an older release. Report the selected Astra identifier when used, updated commits, already-current projects and any failure in Russian. Leave model discovery to the updater. Never substitute an older model on failure. Preserve local work when the command reports a dirty or changed target.
