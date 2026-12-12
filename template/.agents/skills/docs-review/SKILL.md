---
name: docs-review
description: Review project documentation, preview the selected pages, or generate a patch of proposed edits.
---

From the root of the current Git worktree, run `bin/docs review`. Use `--plan` to list the selected pages and models, `--dry-run` to preview the actual edits, or `--all` to select every eligible page. Pass through `--retry-with-astra` only when requested. Report any fallback and the model used. For a dry run, save stdout to a temporary patch outside the worktree and give the user the patch path. Apply it only if requested. Use the command's default selection when no option is given. Wait for completion and report the outcome in Russian, including any pages left unchecked.
