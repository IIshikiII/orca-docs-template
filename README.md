# Orca Docs Template

Find the documentation affected by a code change, review it with Codex, and inspect the proposed edits as a Git patch. Each project gets its own repository, documentation index, and review rules.

## Quick start

On Linux, have Git configured with your name and email, Python 3.13+ with PyYAML, and Orca running with `orca-ide` on your PATH. From a terminal, create a project and preview its first review:

```bash
git clone https://github.com/IIshikiII/orca-docs-template.git
cd orca-docs-template
./orca-new my-app
cd ~/Work/Orca/my-app
bin/docs review --all --plan
```

The project opens through Orca’s project list. The last command lists pages and their assigned models without making a model call. For an actual review, sign in to the Codex CLI and set accessible models in `docs-map.yaml`. Project documentation is in English. The panel, review explanations, and CLI messages are in Russian.

## Review a change

Suppose you change token expiry in an authentication service. The harness selects the service’s pages and any cross-module guides you mapped to its source files. Each reviewer gets the page, relevant source excerpts, and the available Git diff. You can inspect corrections before applying them.

| From the project root | Result |
| --- | --- |
| `bin/docs index` | Rebuild the Markdown index with links to every page. |
| `bin/docs review --plan` | See which pages the current changes select and which models will review them. |
| `bin/docs review --dry-run > /tmp/docs-review.patch` | Run the review and save proposed edits, including index changes, to a patch. |
| `git apply --check /tmp/docs-review.patch` | Check that a saved patch applies. After reading it, apply it with `git apply /tmp/docs-review.patch`. |
| `bin/docs review` | Run the review and write verified edits to the working tree. |

The reviewer can request additional read-only searches and line ranges. Add `--retry-with-astra` to retry unresolved reviews from other models using the latest suitable Astra at high effort. Use `--all` for a full review or `--base <ref>` to choose the baseline. Configure module boundaries, cross-module guides, and reviewer grades in the [example configuration](template/docs-map.yaml). See the [review guide](template/docs/maintenance/documentation.md) for selection rules, context limits, and unchecked pages.

## Optional Orca panel and chat shortcuts

The sidebar can create projects and update selected local checkouts. In the harness clone, link the commands and chat skill, then install the panel:

```bash
mkdir -p ~/.local/bin ~/.agents/skills
ln -s "$PWD/orca-new" ~/.local/bin/orca-new
ln -s "$PWD/docs" ~/.local/bin/docs
ln -s "$PWD/skills/orca-new" ~/.agents/skills/orca-new
orca-ide plugin install "$PWD/plugin"
```

Keep the clone in that location. The panel requires Orca 1.4.248+ and expects the Orca CLI at `~/.local/bin/orca-ide`. If your installation provides the CLI elsewhere, link its stable executable there. Follow the approval command printed by Orca, then run `orca-ide plugin open local.docs-project`. With `~/.local/bin` on your PATH, `docs` runs the current project’s command from any subdirectory. In chat, choose `orca-new` to create a project or `docs-review` inside a generated project.

## Update an existing harness project

From the harness clone, run `./orca-update --plan my-app` to see the committed template changes for that project. To apply them, use `./orca-update my-app` on a clean target branch. Application uses Codex and Linux Bubblewrap. The panel provides the same workflow with per-project progress. See the [maintainer guide](MAINTAINING.md) for version tracking, validation, and recovery after a partial rollout.

## Agent context reports

The independent [Context Report plugin](context-report/README.md) shows local agent token consumption and per-call context inside Orca. Open **Контекст агентов** in the right sidebar to inspect a project.

## License

[MIT](LICENSE). Generated projects carry the harness notice in `LICENSE.orca-docs-template`.
