# Maintaining the harness

New projects use the committed contents of `template/`. After changing its Markdown files, regenerate its index in a standalone Git checkout of the template contents and commit the updated files here. Existing projects have independent histories.

The separate [Context Report plugin](context-report/README.md) follows its [specification](context-report/SPEC.md). Its [desktop acceptance record](tests/context-report-evidence/ACCEPTANCE.md) documents functional and visual checks in `docs-harness-demo`.

## Check a change

Run these checks from the repository root with a configured Git identity. The Python tests exercise the project tools in disposable repositories. The Node and Orca tests cover the rollout worker and panels.

```bash
python3 -B -m unittest discover -s tests
node --test tests/rollout.test.mjs
orca-ide plugin test plugin
orca-ide plugin validate context-report --json
orca-ide plugin check context-report --json
orca-ide plugin test context-report --json
```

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

The updater and the critical reviewer share `template/tools/docs/astra.py`. After clean-target checks, the updater selects one model at high reasoning effort for the entire batch. It requests the Codex account catalog with `codex debug models`, filters for listed, API-supported stable Astra models with the required effort and sorts numeric versions. The minimum is GPT-6.3 Astra. For example, 6.10 takes priority over 6.9. The command checks the account cache in `CODEX_HOME` (default `~/.codex`) to reject stale or inconsistent discovery. A missing cache, failed discovery, missing model confirmation or mismatched model stops the update. Check sign-in and the CLI catalog before retrying. The terminal, panel report and update commit record the selected identifier. Inspect, plan, stamp-only and already-current runs skip discovery.

For each template delta, read-only Astra receives a bounded packet with the old, new and local text and supporting project rules, map and launcher. Shell, web, hooks, apps and plugins are disabled. It can accept upstream changes, retain a local equivalent, or write an adaptation that preserves project configuration. If the migration requires changes outside the listed files or a product decision, it stops with a reason. Astra's summary is stored in the update commit.

Clean three-way merges preserve local text. When only the inherited critical model changes to the automatic role, the updater edits that YAML field in place, preserving project-specific grades, mappings, comments, efforts and explicit model overrides. Overwriting a conflicting local file or dropping project-only lines during conflict resolution blocks preparation. Resolve reported conflicts in the target checkout and commit them before retrying.

Before committing, the updater compares the staged migration with each changed path that matched the old template in the project. If such a path still has its original Git object and mode, or an upstream addition is still absent, preparation stops and lists the missed paths. Once all targets pass preparation and the final preflight, the updater pins the release before applying the first commit. On failure, the panel shows the project and reason, the commits already applied, and which remaining projects were skipped before or after preparation.

Run updates against clean target branches. The updater prepares all commits in local disposable checkouts, runs the integrated `bin/docs index`, `bin/docs index --check` and model-free `bin/docs review --plan --all` and `bin/docs review --plan --base HEAD` in a network-isolated Linux Bubblewrap sandbox, and checks the staged diff. The review plan exercises the selectors, grades and `docs-map.yaml` that the index alone does not. These checks cover the documentation harness and must pass before any project is committed. A new hook or application integration may need its own behavioral test. After all preparations pass, each target fast-forwards locally to its update commit. No push is performed. If a target changes during final application, earlier successful targets keep their commits and a retry skips them. New worktrees inherit updates from their base branch; existing task branches receive them through the project's usual merge or rebase.

The updater requires Git, the signed-in Codex CLI and Bubblewrap on the local Linux host. The sandbox uses Python and PyYAML installed under `/usr`.
