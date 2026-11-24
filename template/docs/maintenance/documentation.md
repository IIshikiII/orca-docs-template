# Reviewing project documentation

In an Orca chat in this worktree, type `/`, select `docs-review`, add any options, and send the message. In the terminal, run `docs review`. Both use the same project command. Add `--plan` to preview the pages and models without calling a model or updating the index. Add `--all` to review every eligible page.

From the repository root, `bin/docs` also works without the global terminal shortcut. Indexing and planning require Git, Python 3.13+ and PyYAML. Reviews also require a signed-in Codex CLI.

## Preview and apply a review

`docs review --dry-run` runs the audit and any required edits. It writes a Git patch to standard output and sends progress and unchecked-page reasons to standard error. The patch includes any update to `DOCS_INDEX.md` and uses the current files on disk as its starting point. Add `--all` for every eligible page.

```bash
review_patch=$(mktemp)
docs review --dry-run > "$review_patch"
less "$review_patch"
```

If the patch contains changes you want, run `git apply --check "$review_patch"` and then `git apply "$review_patch"` from the repository root. This applies the reviewed text without calling the model again. An empty patch means there are no proposed changes. If any page was left unchecked, the command exits with a nonzero status and the patch contains only the index changes and edits that passed verification.

## How pages are selected

The index lists tracked and new, unignored files with a case-insensitive `.md`, `.markdown` or `.mdx` extension that exist in the current worktree. Submodules have their own Git trees. Run `docs index` to rebuild the index and `docs index --check` to check for drift. A review that applies edits refreshes the index before calling any models. The script generates `DOCS_INDEX.md` and excludes it from model review. Only one harness command can run in a worktree at a time.

The default review compares the current files on disk with the common ancestor of the task branch and its base. This includes new, unignored files. Set the base explicitly with `--base <branch-or-commit>`. Otherwise the script uses the base reported by Orca for a linked worktree, then the branch referenced by `origin/HEAD`, then `main`. If the common ancestor is the current commit, the selection covers local changes. An earlier ancestor also covers committed changes since that point. To revisit a completed task, pass its starting commit or run a full review.

When a non-Markdown file changes, the review selects its module's pages and external pages linked through `also_check_when` in `docs-map.yaml`. The nearest directory matching `module_roots` defines the module. By default, root files and the top-level `src/`, `lib/`, `test/`, `tests/` and `docs/` belong to the same application. Other paths fall back to their top-level directory. Central guides in `docs/` use explicit links to the code they describe. Directly changed pages are also selected. A deletion uses the former path and a move uses both paths. A module may have no documentation.

## Grades and links

In `docs-map.yaml`, `reviewers` assigns a model and reasoning effort to each grade. New pages start with `default_grade`. The last matching `grade_rules` pattern wins, and an exact grade in `documents` overrides it. Grades select the reviewer for both the audit and the edit. Coding agents can edit any page. The project agent can propose grades and cross-module links as the code grows.

For example, when a login guide is added, place this entry under the existing `documents` key.

```yaml
  docs/login.md:
    grade: high
    purpose: "How clients sign in and refresh tokens"
    also_check_when: ["services/auth/**"]
```

Every new page appears in the next index build, whether or not it has a map entry. When moving a page with an exact entry, update its path in the map. A stale path in `documents` stops the command.

## What the reviewer sees

Each reviewer receives one complete page, its purpose, a short application overview, local link information, and excerpts from relevant source files and tests. The overview is included only once when it is itself under review. A normal review also includes the available Git diff for the page and related source changes. A full review uses current source without a diff. New files can affect selection and appear as source excerpts before Git can show their diff. Related changed files have priority, followed by files mentioned in the page. Add a task description with `--task "what changed"`.

Each page gets up to 30,000 bytes of source excerpts, capped at 12,000 bytes per file, and up to 9,000 bytes of diffs. The context includes local targets from the first 30 inline links. Verification checks newly introduced relative file targets across the entire page. Pages over 140,000 bytes are reported as unchecked before a model call. Review inputs are sent to Codex through the user's account.

The first call checks the whole page against its purpose, the code and the English documentation policy. If a correction is needed, a second call receives the findings and proposes the complete revised page. The script rebuilds the context and checks the original page before applying the result. It also rejects a revision that drops the page's frontmatter or adds links to files that do not exist, and reports the page unchecked instead of writing it. Codex runs read-only in a temporary directory. The script writes the assigned page and reports the outcome in Russian. A review can finish with the page current, a correction applied, or the page unchecked. Insufficient evidence, changed inputs or an unavailable model produce an unchecked result and a nonzero exit code. Review edits to tracked files with Git diff. The default is three parallel reviewers. Set a positive `--jobs` value to change it.
