# Context Report desktop acceptance

Run on 2026-11-30 in the registered local Orca project `docs-harness-demo`, on Linux/Wayland. The running desktop and its matching CLI were **1.4.284**, the collector runtime was Node **24.22.3**, and the development installation was **local.context-report 1.0.0**. The screenshots in this directory were rendered by Orca. The tested plugin content hash from `plugin inspect` was `93bea7ac834476f1c3924aeaad1af873bbb27c3e0be1ffac98b4ccb8093e1306`.

## Project binding and entry points

| Object | ID |
| --- | --- |
| Project as seen by the plugin | `b345f793-f20e-4952-abca-7210b23e851f` |
| Public project list | `repo:b345f793-f20e-4952-abca-7210b23e851f` |
| Main workspace | `identity:wt2:local:25286900-d95d-4169-af56-41bcd371cd31` |
| Second workspace, docs-smoke | `identity:wt2:local:7e031a88-09f0-4871-ac14-7a316ba7a126` |

With both report surfaces closed, a native Codex chat and terminal Codex session read `AGENTS.md` and `docs/architecture/overview.md` and successfully ran `bin/docs index --check`. Claude used the second worktree. The sidebar subsequently showed the live data. A physical pointer click on **Открыть отчёт** opened the editor and created the 0600 workspace launcher. Its two fields matched the format version and the project ID. A separate registered folder project nested inside the disposable demo had its own project ID, one workspace and zero sessions. Returning to the demo after a real worker restart restored the same historical selection and total. The disposable folder registration was hidden after capture. The workspace tests also exercised two concurrent opens, an existing conflicting file, symlink substitution and cancellation during a pending project switch.

## Accounting and privacy

The production discovery and JSONL reader found the [synthetic oracle](../../context-report/qa/oracle.mjs) in the local Codex store. Its parent used the main workspace and its child used docs-smoke. The test period was February 3, 2022. A request containing quoted `/clear` stayed in the same session.

| Selection | Expected total | Desktop total | Included subagents |
| --- | ---: | ---: | ---: |
| Entire period | 2,300 | 2,300 | 350 |
| First logical session and its one turn | 2,030 | 2,030 | 350 |
| Stage before compaction | 1,450 | 1,450 | 350 |
| Stage after compaction | 580 | 580 | 0 |
| Session after executed clear | 270 | 270 | 0 |
| Time range containing only the last call | 270 | 270 | 0 |

The parent’s recorded calls consumed 1,100, 580 and 270 tokens. The child contributed 350 once. The UI identified source roles, tokenizer basis, JSONL lines and the unaccounted part of the measured input. A verified read at line 3 returned a unique synthetic body marker. Searching the private SQLite database, WAL and SHM while the report was open returned zero matches. After removal of the parent JSONL, the same selected call still had all four item rows. Expanding the archived item displayed **Исходный текст недоступен**. A real older native Codex conversation with a completed clear in Orca’s journal appeared as two logical sessions.

A separate isolated Claude Code 2.1.332 configuration ran an actual `/clear` in the demo with the provider endpoint pointed at unreachable localhost. Two enable requests registered one collector. The pre-existing hook and the collector both responded, Claude exited successfully, and duplicate observations projected to one clear. A missing transcript also returned success. Disabling the collector preserved the existing hook configuration.

## Provider checks

The matching CLI reported 20 installed agent kinds. The production view queries this inventory and adds providers observed in the current project. A local binary on this machine can require an authenticated model or an initial interactive setup.

| Agent | Exercised surface and evidence |
| --- | --- |
| Codex 0.172.0 | Native chat and terminal both completed the multi-step prompt. Independent sums of final rollout response IDs were 68,985 across four native calls and 53,313 across three terminal calls. |
| Claude Code 2.1.332 | Native chat completed two calls totalling 45,069. The terminal produced two distinct calls of 22,089 and 23,069. Orca history also counted a repeated fragment of 23,069. The running desktop worker returned 45,158, zero unallocated tokens and one excluded duplicate of 23,069. It retained the raw history reading of 68,227 for inspection. |
| Kimi Code 2.8.1 | Native and terminal journals each contained two completed model steps. Independent `step.end` totals were 28,695 and 28,562. The separate `usage.record` stream repeats the same usage. |
| Pi and OMP | Native launches created sessions. Pi reported missing authentication and OMP reported that a model must be selected. Both appeared with the available metadata. The Pi-family JSONL decoder was exercised separately. |
| OpenCode 2 | Live native chat completed. The assistant row in the local OpenCode 2 SQLite database reported one call consuming 7,417 tokens, including 3,072 cached input and 96 reasoning tokens. The session-level counter reported 8,165. |
| GitHub Copilot 1.0.117 | Native chat returned the requested reply. Its one recorded call measured 17,242 input and 6 output, including a 10,070-token tool contribution to the input. |
| OpenCode | A separate native launch of the `opencode` kind completed a read-only prompt. |
| Qwen Code, Antigravity, Cursor, Grok, Kiro and Devin | Native probes reached authentication or model setup. They supplied no completed model turn for the live usage comparison. |

Short terminal probes for Kilo, Crush, Freebuff and Claude Agent Teams produced no confirmed completion in the observation interval. The Amp probe produced no verified launch receipt. Muse declined the requested native surface. The installed-provider matrix distinguishes detailed readers, Orca-only coverage, and per-field gaps. The tests include Pi-family, Copilot event and OpenCode/Kilo SQLite replays. A provider without a completed authenticated model turn in this run has no end-to-end usage accuracy result.

## Incremental collection and recovery

The [benchmark](../../context-report/qa/benchmark.mjs) has two paths. The desktop run used the loaded plugin’s normal worker requests and a separate disposable demo journal. The isolated run used the same production collector, providers and SQLite index, the exact two workspace handles above, disposable stores, no report frames and blocked socket/fetch entry points.

| Measurement | Observed |
| --- | --- |
| Desktop tail update | A 264-byte append to a 472,886-byte indexed journal read 456 bytes including verification. The update was visible after 492 ms including the CLI round trip. The final 251 calls totalled 3,012 tokens, including after source removal. |
| Cold isolated backfill | Six files, 4,993,122 source bytes and 2,640 calls. Wall time 704 ms, CPU 236 ms, RSS 65 to 81 MiB, maximum concurrent reads 1, peak queued sources 5. The run included a restart after the 119,343-byte checkpoint. |
| Split and malformed append | An append of 283 bytes to an 832,176-byte file read 601 bytes including probes. A partial record was committed only after completion. A malformed line was skipped. Tail latency was 391 ms including a deliberate 350 ms split. |
| Idle minute without report frames | 5 ms CPU, unchanged 82 MiB RSS, zero journal bytes and records read, queue depth zero. An idle Node control used 1 ms CPU and 55 MiB RSS over the corresponding minute. |
| Offline and archive | Rotation, disposal/recreation of the collector and index, and deletion preserved the expected final 31,704 tokens. The marker was absent from plugin-owned files. Zero socket/fetch attempts were observed. |

The full application restart was subsequently exercised in an isolated desktop profile. The worker resumed the saved checkpoint after 755 calls and finished with the original 2,048 distinct responses and 49,152 tokens. [Full desktop restart and reproduction](RESTART.md)

## Visual inspection

| Capture | Observed |
| --- | --- |
| [Narrow dark sidebar](sidebar-dark.png) and [light sidebar](sidebar-light.png) | 340 CSS pixels. The workspace name, selector, total, subagent count, legend and button fit. |
| [Consumption](consumption-dark.png) | 1100 × 700. The cell scale, request total, included subagents and both expandable stages are visible. Captured during collection. |
| [Composition](composition-light.png) | 1100 × 700. The date matches the oracle. The project reads 2,300, the session reads 2,030 and the selected call’s measured input is 1,000. The selected source opens at the correct line. |
| [Deleted source](deleted-source-dark.png) | The table, graph, source line and sizes survive deletion, and the expanded row shows the unavailable-text state. |
| [Narrow editor](narrow-light.png) | 760 × 600. The map stacks above details, its current call remains selected and the tab scrolls vertically. |
| [Empty folder project](empty-folder.png) | 760 × 600. The new folder shows its own name, an empty-session explanation and no inherited history from the enclosing Git project. |
| [Dense history](dense-dark.png) | 72 user turns, 126 calls and a separate 617,484-token fixture. Chart paging and horizontal scrolling keep the grid and labels legible. |

Theme-controlled captures ran with the Orca window minimized and checked the returned theme and error list. The initial visible dark sidebar used the current desktop theme. The full unfiltered project headline changed as test agents ran. The explicit oracle date makes the composition and deletion screenshots directly comparable.

## Verification

The 1.0.0 run passed 30 Python harness tests, four Node rollout tests, two tests of the existing Orca plugin and 41 Context Report tests, including the Chromium UI suite. Orca validated the manifest and rendered both plugin surfaces.

## Follow-up on the same demo

- Orca exposed 20 agent kinds. Eight ran with an existing login or free model. The remaining ten lacked configured access and two had unavailable launchers. The inventory gives the reason for each exclusion and the live coverage for each operational agent. [Provider access](PROVIDER-ACCESS.md)
- The desktop decoded actual automatic and manual Codex compaction and a clear with changed provider IDs in both native Codex and terminal Claude Code. Independent per-response counters matched the worker. A separate Claude request completed without triggering automatic compaction. [Commands, counts and boundaries](BOUNDARIES.md)
- A separate offline desktop was killed partway through backfill. The new runtime resumed without repeating any charge. [Recovery measurements and screenshot](RESTART.md)

Both OpenCode terminal launchers returned the requested marker. The independent assistant rows measured 7,263 and 7,256 tokens. Their provider session counters were 8,158 and 8,036. The difference remains at session scope. Each session had one measured model call and appeared once in the project, including when Orca's history used the other OpenCode launcher name for the same provider ID. Across the two inputs the worker exposed the demo `AGENTS.md`, tool descriptions and system instructions using the stored instruction epoch. Expanding the file returned the 529 recorded bytes.

The terminal Copilot request measured 19,654 input and 14 output tokens, including 6,656 cached input. The original native session reopened with one request and one call of 17,248 tokens. Upgrading the existing index reconciled the alternative message, event and API identifiers on the same provider records. Kimi attributed the embedded project instructions after verifying their recorded hash in native and terminal journals. Its session totals stayed at 28,695 and 28,562.

For visual review, an isolated Orca Desktop profile opened the registered demo worktree with a copy of the single 8,158-token session's journal rows. The stored instructions expanded inside the real custom editor. The original provider blob identifier was available on expansion. The profile had no Orca launch receipt for that copied journal, so the coverage table correctly showed one metered call with an unknown launch surface. [Expanded OpenCode instructions](opencode-instructions.png) · [Project coverage table](provider-coverage.png)

Version 1.1.0 passed all 60 Context Report tests through Orca, including the Chromium interaction suite. Manifest validation and the panel/editor checks passed. The repository checks passed all 30 Python tests, four rollout tests and two harness plugin tests. The verified Orca plugin content hash was `2e186781726db9250b3e49bb47ad7a17d959cc6253fc5069b12532bf39931e78`.
