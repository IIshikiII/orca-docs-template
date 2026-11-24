# Orca documentation template

Create a project from Orca's template panel in the right sidebar, or run `orca-new my-app` in a terminal. The project gets an independent Git repository under `~/Work/Orca/my-app`. Open the panel from the terminal with `orca-ide plugin open local.docs-project`. In native Codex chat, type `/`, select `orca-new`, enter the project name and send.

Use the **+** next to the project to create a worktree. The first commit on main includes the documentation index, review rules and the project-local `docs-review` skill. In chat, select `docs-review` from the slash menu. Add `--plan` to list pages and models, `--dry-run` to generate a patch of the proposed edits, or `--all` for a full review. The equivalent terminal command is `docs review`.

New projects use the committed contents of `template/`. After changing its Markdown files, regenerate its index in a standalone Git checkout of the template contents and commit the updated files here. Existing projects have independent histories.

The local installation uses the `orca-new` and `docs` links in `~/.local/bin`, the Orca panel from `plugin/`, and the user-level `skills/orca-new` skill linked into `~/.agents/skills/`. On another Linux host, install Git, Python 3.13+, PyYAML, Orca and a signed-in Codex CLI. Each project's `bin/docs` works independently of the panel and terminal shortcuts.

## Update projects from the harness worktree

In Orca's right sidebar, open the harness updates panel (`orca-ide plugin open local.docs-project --panel updates`). Select the source worktree and tick the destination projects. Expand the plan to inspect changed paths. Applying opens an Orca terminal for progress and the final commits. The panel shows the current operation for each project and a progress bar counting completed stages across the run. These stages cover checkout, Astra integration when needed, validation and commit preparation, and final application. The updater also prints each operation in the terminal. You can close the panel while the command runs. Refresh the list to see new versions. The panel uses registered local Git projects and pins the displayed template revision and target branches.

In the harness project's native chat, choose `orca-update` from the slash menu and supply the destination project names or paths. Add `--plan` to preview. The skill is scoped to the harness development repository.

Develop the harness in its own Orca project, **orca-docs-template**. Commit changes to `template/` in the worktree you intend to distribute. Run these commands from the root of that worktree. Names resolve under `~/Work/Orca/` and `~/Work/`. An explicit path selects a checkout elsewhere or distinguishes projects with the same name.

```bash
./orca-update --plan my-app docs-harness-demo
./orca-update my-app docs-harness-demo
```

The plan prints each target, its checked-out branch, and the changed template paths. It costs no model calls. By default, the updater uses the committed template version in the calling worktree and warns on stderr if that worktree has pending template edits. Pass `--source-ref <revision>` to select a commit explicitly. Changes to the panel, project launcher or other host tools stay on the host.

Each new project records its installed template tree in `.orca-harness-version`. For older projects, the updater locates a matching template tree in their first-parent history. Existing application overviews belong to the project. The project regenerates its own index. An already-current project needs no model call. A matching legacy project only needs its version recorded.

Every distributed version is also pinned as a `refs/orca/releases/<tree>` ref in the harness repository, so rewriting the harness history cannot orphan a project stamp. The updater installs the `pre-rebase` and `pre-commit` guards from `hooks/` into the hooks directory shared by every worktree: a rebase or amend that would drop a released version is refused with an explanation, and `--no-verify` stays the deliberate override. The guards are host tooling and never enter `template/`.

For each template delta, a read-only **GPT-6.2 Astra at high reasoning effort** examines the old and new template files and a disposable checkout of the project. It can accept upstream changes, retain a local equivalent, or write an adaptation that preserves project configuration. If the migration requires changes outside the listed files or a product decision, it stops with a reason. Astra's summary is stored in the update commit.

Before committing, the updater compares the staged migration with each changed path that matched the old template in the project. If such a path still has its original Git object and mode, or an upstream addition is still absent, preparation stops and lists the missed paths. Once all targets pass preparation and the final preflight, the updater pins the release before applying the first commit. On failure, the panel shows the project and reason, the commits already applied, and which remaining projects were skipped before or after preparation.

Run updates against clean target branches. The updater prepares all commits in local disposable checkouts, runs the integrated `bin/docs index`, `bin/docs index --check` and a model-free `bin/docs review --plan --all` in a network-isolated Linux Bubblewrap sandbox, and checks the staged diff. The review plan exercises the selectors, grades and `docs-map.yaml` that the index alone does not. These checks cover the documentation harness and must pass before any project is committed. A new hook or application integration may need its own behavioral test. After all preparations pass, each target fast-forwards locally to its update commit. No push is performed. If a target changes during final application, earlier successful targets keep their commits and a retry skips them. New worktrees inherit updates from their base branch; existing task branches receive them through the project's usual merge or rebase.

The updater requires Git, the signed-in Codex CLI and Bubblewrap on the local Linux host. The sandbox uses Python and PyYAML installed under `/usr`.
