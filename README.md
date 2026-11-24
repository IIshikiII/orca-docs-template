# Orca documentation template

Create a project from Orca's template panel in the right sidebar, or run `orca-new my-app` in a terminal. The project gets an independent Git repository under `~/Work/Orca/my-app`. Open the panel from the terminal with `orca-ide plugin open local.docs-project`. In native Codex chat, type `/`, select `orca-new`, enter the project name and send.

Use the **+** next to the project to create a worktree. The first commit on main includes the documentation index, review rules and the project-local `docs-review` skill. In chat, select `docs-review` from the slash menu. Add `--plan` for a preview or `--all` for a full review. The equivalent terminal command is `docs review`.

New projects use the committed contents of `template/`. After changing its Markdown files, regenerate its index in a standalone Git checkout of the template contents and commit the updated files here. Existing projects have independent histories.

The local installation uses the `orca-new` and `docs` links in `~/.local/bin`, the Orca panel from `plugin/`, and the user-level `skills/orca-new` skill linked into `~/.agents/skills/`. On another Linux host, install Git, Python 3.13+, PyYAML, Orca and a signed-in Codex CLI. Each project's `bin/docs` works independently of the panel and terminal shortcuts.
