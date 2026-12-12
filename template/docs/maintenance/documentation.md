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

## Evidence and safety

The default critical reviewer uses `family: astra`. At the start of a review that needs it, the harness selects the latest listed, API-supported stable Astra from `codex debug models` with the required effort and a minimum version of 6.3. It checks the account cache for freshness and consistency. A discovery error stops the run. The plan shows the role without discovery. An explicit `model` wins over the family. The normal and high grades keep their separate models and reasoning efforts.

The reviewer receives the complete page up to 140,000 bytes, its purpose, a short overview, local link information, and up to 96,000 bytes of initial excerpts. Selection favors changed files, sibling implementations, related tests, mentioned paths, linked guides and map rules. Changed reviews include up to 9,000 bytes of diffs. Add context with `--task "what changed"`.

Codex receives project data through your account. It runs read-only in a temporary directory with shell, web, plugins and hooks disabled. Each review attempt allows up to three batches of eight requests. An optional Astra retry has its own three batches. It searches literal text or paths and reads line ranges from eligible tracked and unignored files. Each batch returns up to 64,000 bytes. The search covers selected text formats including code, tests, Markdown, native patches, tables and manifests. The harness checks local file and directory links and looks for external URL references in nearby CSV and TSV tables without visiting the URLs. Files over two million bytes, symlinks, binary content and common credential paths are excluded from retrieval. Keep confidential material outside review inputs. A review checks repository evidence and does not run tests or reproduce historical experiments.

The audit distinguishes instructions, redirects, specifications, historical evidence and implementation guides. If the reviewer reports missing evidence, the harness can ask it to plan a targeted search. Corrections use a separate call with the findings and supporting excerpts. A fresh call verifies the proposed changes against the evidence before any write. The harness applies exact replacements only after checking for changed inputs, lost headings, links or frontmatter, broken local targets and excessive rewrites. Inspect the diff before committing. Unresolved claims, rejected edits and failed calls leave that page unchecked and produce a nonzero exit status. A page containing just a relative `@file.md` import is checked locally by following the chain to a nonempty registered file.

Reviews run three pages in parallel by default. Set a positive `--jobs` value to change it. Each call has a default timeout of 240 seconds. Transient connection errors allow one retry.

Use `--retry-with-astra` for a fresh review after an unresolved audit, an unconfirmed correction or a timeout. It applies when the primary model differs from the selected Astra and uses `minimal`, `low`, `medium` or `high` effort. Each eligible primary call then has a 120-second timeout. The retry uses Astra at high effort and reports both models. Provider rejections and failed write guards stop the review of that page.
