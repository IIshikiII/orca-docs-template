# Context Report for Orca

Open **Контекст агентов** using the layers icon in Orca’s right sidebar. It shows the current project’s selected session, including the tokens spent by its subagents. **Открыть отчёт** opens the full project history. On the **Расход** map, select a request to inspect its model calls. On **Состав**, select a call, then expand a source row to read the recorded input. The legend gives the tokens per square. Arrow keys navigate the map.

The period selector uses local calendar days. Changing the period applies to both the headline and the session list. Open **Источники** and expand an agent to see how many sessions have a journal and how many model calls have token measurements. Counts are grouped by native chat, terminal and sessions with an unknown launch surface. Historical records remain in these counts after their source disappears.

## Install

Use the CLI matching the running desktop, Orca 1.4.284 or later. Run the following from this repository.

```sh
orca-ide plugin install ./context-report --json
orca-ide plugin open local.context-report --panel summary --json
```

For a development checkout use `orca-ide plugin dev load ./context-report --json`. Orca prints the exact capabilities and approval fingerprint on first load. Run its displayed approval command to enable the plugin. A local installation serves each local project as it receives focus.

## Data and coverage

A trusted Node worker uses Orca’s local workspace, project, history and agent APIs. It reads provider records in bounded batches and maintains an indexed SQLite database. Consumption is the input plus output for a model invocation, with cache and reasoning counted once. Composition describes the input of one selected call. A journal that omits part of an input produces a partial breakdown. The graphs label estimates and unexplained differences.

Detailed readers cover Codex, Claude Code and its agent teams, Kimi Code, Pi, OMP, OpenCode, OpenCode 2, Kilo and GitHub Copilot, according to the local format. Other agents appear through Orca’s history, active-session metadata and native journal when available. The provider matrix identifies missing decoders. The optional Claude observer registers a passive `SessionStart` hook for executed clear operations. Enable or disable it in **Источники**. It scopes collection to the active project’s local workspaces.

OpenCode 2 can retain a sequence-bound snapshot of project instructions, system inputs and tool descriptions. In **Состав**, expand an `AGENTS.md` row to read the text recorded for the call. Kimi Code can embed the file inside a larger system prompt. The reader attributes it to project instructions when the provider's file hash verifies the embedded text.

Eight installed agent kinds completed a model request on the demo host. The access record lists the agents skipped for missing authorization, the two unavailable launchers and the launch surfaces exercised. Collection and report navigation work offline. [Provider access and exclusions](../tests/context-report-evidence/PROVIDER-ACCESS.md)

Source text stays in its original local journal. The private database retains statistics, origin, source reference and versioned locators in `$XDG_DATA_HOME/orca-context-report` on Linux (default `~/.local/share/orca-context-report`), Application Support on macOS, and LocalAppData on Windows. Opening a full report creates the small `.orca/context-report/view.orca-context` launcher in that workspace. The worker reuses it on subsequent opens. A deleted transcript leaves the graph and source metadata available. Both tokenizers are bundled for offline use.

## Verify a change

```sh
orca-ide plugin validate context-report --json
orca-ide plugin check context-report --json
orca-ide plugin test context-report --json
```

The [specification](SPEC.md) defines the accounting oracle and the required live and visual checks in the local `docs-harness-demo` project. The [acceptance record](../tests/context-report-evidence/ACCEPTANCE.md) identifies the providers, snapshots and recovery scenarios exercised on the desktop.
