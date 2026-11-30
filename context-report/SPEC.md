# Context Report for Orca

This is the implementation and acceptance specification for a local Orca plugin. A developer working from a single large prompt should be able to answer three questions in order. How many tokens did this task consume? Which model calls account for that total? What occupied the context at a particular call, and where did it come from?

## Product and delivery

- Keep the independently installable plugin in `context-report/`, a sibling of the existing `plugin/` in this repository. Use manifest ID `context-report`, sidebar panel ID `summary`, and the Russian display name «Контекст агентов». The documentation harness release under `template/` has no plugin dependency.
- One installation serves local Orca projects. The current project sets the boundary for discovery, collection, history and totals. The UI lives inside Orca and uses Russian labels. An external report viewer, HTML export, remote collection and model-based analysis are outside the feature.
- Support every coding agent available inside the target Orca build, in native chats and terminals wherever offered. Coverage varies by source. A session with just one trustworthy lifetime counter still deserves a row. Show what is available, the basis of each number and the reason for missing detail.
- The collector runs while Orca is running with the plugin enabled, including while both views are closed. It reads local records, listens to Orca and can use separately enabled provider hooks. All counting, grouping and attribution run deterministically on this machine.

## Scope and identity

Resolve the focused workspace with `workspace.readContext`. Join its entry in `workspace.list` through `projectId` to `project.list`. Collect the local workspaces of that project and bind history through each session's `workspaceId`. This includes other worktrees of a Git project and the workspaces of a folder project. Keep host, project, workspace and provider IDs as separate keys. Names, branches and path prefixes are display or lookup hints. Two similarly named projects must remain separate.

Accept a workspace with an unspecified host only when its Orca project association establishes local ownership. Watch workspace changes, retain established associations for historical records after a rename or worktree removal, and cancel obsolete discovery on a project switch. If an old provider record lacks an Orca session ID, use an exact, unambiguous workspace identity or canonical recorded working directory mapped to an Orca workspace. Surface incomplete coverage if membership is ambiguous. A truncated discovery result is a partial list, never a deletion signal.

### Units of analysis

| Unit | Identity and behavior |
| --- | --- |
| Project | Local Orca project. History lists its sessions. The summary above the list shows total tokens for the selected period and the number of those tokens attributable to subagents. |
| Session | One logical conversation between clear boundaries. A successfully executed `/clear` ends the old logical session and starts a new one, including when the provider reuses its session ID, tab, file and lifetime counters. If the provider also creates a new thread, reconcile both observations into one boundary. |
| Stage | The initial context or the interval after an actual manual or automatic compaction. A completed `/compact` starts a new expandable stage **within** the session. Show its subtotal and the before/after input sizes when the source provides them. |
| User request (turn) | One submitted user request and the model calls it caused. A broad request for several fixes remains one turn. Link a feature or patch only when an explicit structured task link identifies it. Keep shared or unassigned work visible. |
| Model call | One invocation of a model. Tool calls, tool outputs, stream fragments and status events attach as evidence. A retry with its own reported usage contributes its own consumption. |
| Context item | A piece of input present, or reconstructible from the journal, at the start of a particular model call. Keep origin, source locator, role/operation, size and measurement basis. |
| Subagent | A distinct agent session linked to its parent by explicit spawn, task or provider lineage. Each agent retains its own context and stages. Roll up its consumption through the parent task. |

Recognize slash commands from an executed command event or a provider-documented equivalent. A quoted command in a prompt, tool result, file or assistant reply is ordinary text. A drop in token count alone cannot establish a boundary. When the source omits a boundary or parent link, label that part of the history as unresolved. Resume an existing logical session using its identity. A fork can inherit input history, but inherited usage records keep their original owners.

A turn can span compaction. Keep one turn ID, show the calls belonging to each stage and count each call once in both the stage and turn projections. Assign a late subagent result to its originating task using lineage, even after the parent's tab has advanced to another task or passed a clear boundary.

## Collection and storage

### Orca integration

Use one trusted worker for host access and indexing. Declare the workspace and agent read capabilities for discovery and events, `history:read` for session history, and `workspace:write` for opening the report through `editor.open`. The sidebar and editor request project-scoped data from the worker. The installed Orca authoring reference is available with `orca-ide skills get orca-plugin-authoring`. Use the version-matched host API, events and manifest references and verify the declared minimum Orca version against the actual calls used.

| Source | What it contributes |
| --- | --- |
| `agent.listSessions`, `agents.list` | History metadata, an available session total, active agents and binding hints. Query per workspace where supported. The history API omits transcript paths and content, subagent transcripts and some agents, including Antigravity IDE conversations in the inspected build. |
| Provider journals | Adapters locate known local provider stores and match native identities to project sessions. Stream structured records for turns, calls, usage, inputs, results, lineage, clear and compact. For Codex, handle rollout JSONL, per-response usage records, legacy token-count events and their cumulative variants. |
| Orca events and observable hooks | Subscribe in the worker to workspace and agent lifecycle events. Use tool observations such as `agent.tool.after` where Orca emits them. A terminal observation API can have different coverage from native chat. |
| Optional provider integrations | Offer a per-agent opt-in for a documented local hook when its normal journal omits useful detail. Describe what it observes, preserve existing hook chains and remove only the plugin's own registration on disable. The hook observes and returns promptly. Agent execution continues if collection fails. |

For each agent and launch surface, maintain a capability matrix covering discovery, session identity, usage granularity, journal access, boundaries, parent links and hook coverage. Detect capabilities at runtime. Provide a generic metadata adapter for unfamiliar agents and add provider-specific decoders where data exists. Capture the actual inventory from the target Orca build during acceptance. Record a known provider field that the implementation has yet to decode as an implementation gap, distinct from a field the provider never exposes.

Normalize each observation into its source, provider/session identity, stable event or record locator, event time, optional turn/call/parent IDs and typed payload. Distinguish startup, user submission, model input, usage, tool call/result, spawn, completed clear/compact and end events. Reconcile journal replay, live observations and hooks by native IDs or a documented, source-specific correlation rule. Prefer a provider's final record to a provisional observation. Time proximity alone cannot identify a duplicate, parent or feature.

### Incremental index

Keep a private, transactional local statistics store. SQLite is the reference design. Version the schema, decoders and counting methods alongside the retained records.

- Project/workspace associations, agent and logical session IDs, clear boundaries, stages, turns, calls, parent edges and event timestamps.
- Direct usage by call, counters available only at broader scopes and measurement provenance. Keep each call's ordered membership in the context items, or replayable membership deltas. Store item sizes, origins, operation names, sanitized source labels, and available line/byte offsets or provider record IDs. Repeated calls can share the same item metadata.
- Per-source file identity, generation, last complete record offset and reconciliation cursor. Use a unique usage identity and commit normalized rows and their checkpoint together. A replay or concurrent notification cannot add an existing charge again.

Persist metadata sufficient to reopen all graphs and item rows after source deletion. Fetch bodies on row expansion from the matching source generation in bounded pages. Verify the locator before displaying content. If the journal was removed or replaced, show the saved size and origin with «Исходный текст недоступен». Keep raw prompts, file bodies, tool payloads and transcript-derived title excerpts out of the statistics database, its journal, diagnostics and report launcher. Live-only events can leave a statistics row without a readable body. A source deleted before its first observation has no recoverable detail.

On worker activation, resolve the current project and resume its checkpoints. Prioritize active sessions, then backfill old sessions one at a time. Watch known files or provider indexes, coalesce notifications and read appended bytes. Use a bounded, backed-off metadata check where watches are unreliable. Carry an incomplete trailing record across reads. On rotation, truncation, malformed records, worker restart or schema migration, preserve committed statistics, re-identify the source and resume safely. A corrupt record carries a diagnostic and must not hide later valid records. On project switch, retire the old watches and isolate late results by project ID.

Use bounded queues, paged reads and cancellable background batches. Skip repeated tokenization of unchanged inputs. A closed panel consumes no rendering or polling budget. An idle worker performs no repeated full-history scans. Expose lightweight diagnostics for indexing progress, last update, bytes read, records skipped and source coverage so these properties can be tested.

## Token accounting

**Consumption** measures all model calls made for the task. For a provider reporting inclusive input and output, one call's total is input + output. Count input on every call that consumes it. A file of 2,000 tokens included in five calls occupies 2,000 input tokens on each call and accounts for 10,000 input tokens across those calls. Its first appearance in the journal adds one source item. These figures answer different questions.

Normalize provider fields before aggregation. Cached reads that are included in input are a subset of input. Reasoning tokens included in output are a subset of output. Where a provider reports cache reads or writes outside its base input count, follow its documented semantics and retain the original field names in the breakdown. The «Расход» stack shows disjoint input, cached input and output buckets. An authoritative total with an unknown split uses an explicitly unallocated bucket. Billing prices are outside the token metric.

Use per-call counters when available. Derive deltas from monotonic cumulative readings only with a known baseline and matching scope. A reset, missing baseline or provider total covering several logical sessions leaves an amount unallocated at its known scope. Keep one coverage record for lifetime totals already partly covered by calls. Only a corroborated residual contributes additional consumption. Preserve a broader authoritative total when detail is missing or estimates conflict. Never distribute a residual across turns, clear boundaries or agents by guesswork.

**Provenance** belongs to each metric and context item. The following precedence applies independently to input, output and item sizes.

1. Use an agent/provider measurement for the same quantity and scope.
2. For visible content with a known model tokenizer, run the local tokenizer on the recorded representation. Store tokenizer identity and version. Label the result «≈ по токенизатору».
3. For visible text with an unknown tokenizer, use a versioned deterministic heuristic. The initial rule for an item is `ceil(UTF-8 byte length / 4)`. Label it «≈ грубая оценка». An observed empty string has size zero.
4. For missing text or an opaque non-text item without a provider count, show «Нет данных». Preserve known subtotals and mark the scope partial. An unavailable output, screenshot or encrypted payload cannot be inferred from its transport encoding.

An aggregate with estimated components carries an estimate marker unless an authoritative counter establishes its total. Its detail identifies measured, tokenizer-estimated, coarse and unknown parts. A new measured value replaces an earlier estimate for the same usage. Keep the retained estimate's method and version visible when the source is gone.

**Composition** is the input for a selected call. Prefer a recorded input snapshot. Otherwise replay only evidence the adapter can substantiate, including explicit injections, history inclusion, truncation, compaction and provider summaries. The answer or tool output produced after that input can appear in a subsequent call. After compaction, restart reconstruction from the retained items and summary evidenced by the provider. Label reconstructed or partial context. Show a positive unexplained difference against measured input as unattributed. If item estimates exceed measured input, show both figures and flag the discrepancy. Use the sum of displayed items as the explicitly labeled estimated breakdown scale in that case. Preserve the measured total and raw estimates.

**Rollups** are sums over distinct ownership records. In session and project summaries show two numbers, «Всего» and «Из них субагенты». Include nested descendants once. A parent total that already includes descendants requires reconciliation before adding child details. A known project member with unresolved parentage can contribute once to the project while its subagent share remains unknown. Context-window size and composition always belong to one model call of one agent.

The project list opens on the current session when Orca identifies it. Default the period to all history, with a date range available. Apply the same range to the project totals and session rows. Bucket usage by recorded call time (completion time when available), using local calendar dates and half-open intervals. A session spanning midnight can have different lifetime and in-period totals. Show undatable or unsplittable usage separately with its known scope.

### Content origins

Color the composition by where content came from. Support distinct origins for system/provider prompts, project agent instructions (`AGENTS.md`), other project files, tool definitions, user messages, assistant history, recorded reasoning, command output, external services/MCP, compaction summaries and unknown sources. Only show origins present in the selection. Give stable, distinct theme-aware colors to the system prompt, agent instructions and regular project files. Keep the operation and provider-specific source name available in the detail.

Classify by structured metadata and documented adapter rules. A file-read result with an identified `AGENTS.md` path belongs to project instructions, including when injected at startup. An identified ordinary file read belongs to project files even when a shell tool performed it. A command that merely prints the string “AGENTS.md” supplies command output. Use a recorded path, tool name or service identifier as evidence. Split mixed payloads only when their parts have reliable boundaries. Label an external knowledge tool with its recorded service name.

## Orca interface

Use Orca theme variables, typography, spacing, controls, selection and keyboard focus. Match both light and dark themes live. Color conveys origin in «Состав» and the disjoint usage buckets in «Расход». Each view has its own labeled legend. Patterns, labels and focus outlines carry the same distinctions for people who cannot distinguish the colors. Use the screenshot's square-cell map as the visual reference on both views.

**Right sidebar.** Show current session and agent, total consumption, included subagent tokens, the latest change and the action «Открыть отчёт». If multiple agents could be current, offer a compact session selector. Update the live summary without moving an inspected historical selection. Provide distinct states for no local project, no sessions, backfill in progress, partial data and an unavailable source.

**Full tab.** Open the report in a wide Orca editor tab scoped to the same project and selection. Use a custom editor for a dedicated report file type, opened by the worker using `editor.open`. On hosts requiring a real file, the reference launcher is `.orca/context-report/view.orca-context` in the selected workspace, created on explicit open and reused. It carries a format version and opaque project binding only. Validate its binding against Orca, preserve conflicting files, and report a readable error if creation fails. A background scan never creates launchers. Keep the complete report and statistics in the worker's private store.

| Level | What appears initially | Interaction |
| --- | --- | --- |
| Project | Date range, two period totals and a compact history across local workspaces. Rows identify time, agent, workspace and consumption. | Select a logical session, including a session preceding a clear. Keep project identity visible. |
| Session | «Расход» is the default. One square-cell column per user request, with expandable stages and subagent totals. | Select a request to see its individual model calls and open «Состав». Go back without losing the request or scroll position. |
| Request | «Состав» plots one square-cell column per model call using content origins. Stage boundaries and subagent links remain visible. | Select a call by pointer, keyboard or adjacent-call controls. The details follow the selected call. |
| Model call | The **composition** table opens first, sorted by descending item size with a stable source-order tie break. Show origin, source/operation, tokens, measurement basis and source reference (e.g. JSONL line). | Expand a row for its available recorded content. Large bodies load in pages. Provide an itemized change or size delta when comparable adjacent inputs exist. |

The map and details sit side by side at normal editor width. At narrower widths stack them with the selected call still visible. Keep detailed tables out of the compact sidebar. Display one constant tokens-per-cell scale across all columns of the current chart and show it in the legend. Choose a coarser unit or scroll for long histories. Use cumulative stack boundaries so rounding many small items cannot inflate column height. A partially filled cell or a tooltip can express a remainder. Totals and table values always use underlying counts. Tooltips and keyboard selection identify the step, origin/bucket, amount and measurement basis. Live updates preserve focus, open rows and selected call.

## Acceptance on `docs-harness-demo`

**The required integration and visual test bed is the registered local Orca project `docs-harness-demo`.** It is a disposable playground. Use its running desktop workspace, a second demo worktree, test agent sessions and disposable copies of logs to exercise state changes and breakage. Keep plugin source in this repository. Resolve the demo's IDs at run time from Orca. Carry out the relevant demo check after each working collection or UI change, fix discrepancies and repeat before claiming that part works.

### Set up and run

1. Resolve the running desktop version and its matching CLI. Record the version, plugin revision, local project/workspace IDs and the target agent/surface inventory. Locate the demo with `orca-ide project list --json` and `orca-ide worktree list --repo name:docs-harness-demo --json`. Activate its main workspace, then confirm the plugin sees the demo's project ID.
2. From the source repository run `orca-ide plugin validate context-report --json`, `orca-ide plugin check context-report --json` and `orca-ide plugin test context-report --json`. Load the development plugin with `orca-ide plugin dev load context-report --json` using the host's normal development approval flow. Use the returned plugin key, normally `local.context-report`.
3. Exercise normal entry points. Start a real demo agent session and submit one multi-step request, for example to read `AGENTS.md` and `docs/architecture/overview.md`, then run `bin/docs index --check`. Leave both report views closed through several events, open the sidebar, then open the full tab using its button. Compare the displayed values against the original demo records for totals, item labels, file offsets and event ordering.
4. Supplement live sessions with disposable, deterministic journal and hook replays bound to the demo workspace. Exercise the production discovery, decoder, worker, storage and UI paths. Record which assertions were demonstrated live and which relied on replay. Replay supplies repeatable counters and rare failures. A mocked panel alone cannot establish host integration or visual acceptance.

### Accounting oracle

Use a replay with one broad turn, one linked child, one compaction and one clear, all in the selected period. The fixture's input includes its cached subset. Output includes reasoning.

| In order | Input | Cached subset | Output | Expected consumption |
| --- | ---: | ---: | ---: | ---: |
| Parent call 1 | 1,000 | 200 | 100 (including 40 reasoning) | 1,100 |
| Child call for that turn | 300 | 0 | 50 | 350 |
| Completed compaction, then parent call 2 in the same turn | 500 | 100 | 80 | 580 |
| Executed clear in the same physical journal, then a new turn and parent call 3 | 250 | 0 | 20 | 270 |

The first session and its single turn each show **2,030 total, including 350 subagent**. Its stages show **1,450** and **580**. The second session shows **270**, including zero subagent tokens. The project shows **2,300 total, including 350 subagent**. Replaying all events and reporting the same usage through Orca history and a hook must preserve every number. A period containing only the last call shows **270**.

### Functional checks

| Exercise in the demo | Required observation |
| --- | --- |
| Open the main and second demo worktrees. Switch projects and return. Include an unrelated and a remote identity in the discovery test. | Both demo worktrees share one project history. Other projects and remote hosts contribute zero rows to it. Reopening the demo restores the same session identities and totals. Also exercise the folder-project mapping with a disposable folder workspace. |
| Discover all available local agent kinds and their launch surfaces. Run real sessions for installed operational providers, including native chat and CLI where available. | A support matrix records real evidence and field coverage for each combination. Metadata-only or inaccessible sessions show their available data and a reason. An unexercised integration is identified as unverified. |
| Run a large prompt with several tool calls and a linked subagent. Exercise compact, automatic compaction and clear, also a clear that changes the provider ID. Present the same commands as quoted text. | Distinct model calls remain inside the proper turn. Compaction creates one stage, executed clear creates one new logical session, and quoted text creates neither. Nested, late and duplicate child usage reconciles to the independent record. |
| Compare source rows for injected instructions, a real demo `AGENTS.md` read, another file, tool schemas, command output and an external/unknown result. | Distinct origins and paths are legible. Expanding a row shows the matching recorded text and location. Selecting a call excludes results produced later. Reconstructed context and any unexplained remainder are labeled. |
| Mix measured counters, before/after cumulative counters, resets, known tokenizer text, unknown tokenizer text, an unobserved output and opaque media. | Cached and reasoning subsets appear once. Tokenizer, coarse estimate, measured zero and missing data have distinct presentations. An eight-byte visible text item with the coarse rule shows two estimated tokens. Session-only totals remain attributable only at a supported scope. |
| Enable and disable an optional agent hook, duplicate its events through journal replay, then simulate its failure. | Enabling twice produces one registration. Reporting still works with the hook disabled. Agent execution succeeds through failure. Existing unrelated hooks survive and statistics never double. |
| Split a JSONL record across writes, inject a malformed line, rotate a journal, restart Orca mid-backfill, then remove a disposable ingested source. | Later records appear once, a partial line becomes visible only when complete, and restart resumes consistently. After deletion the session, graph and metadata still open. Expanded text shows its unavailable state. |
| Replay a demo input containing a unique marker in its message body. Run collection and report navigation with model endpoints unavailable and inspect the plugin's persisted data. | Indexing, estimates and both views work offline. The plugin issues zero model requests. The marker is readable from the original journal while available and absent from plugin-owned disk storage, database side files and diagnostics. |
| Change the date range across a session boundary and midnight. Expand a historical call while a live agent appends another. | Project and row totals use the same period. The open table, scroll and selected call stay put. Missing timestamps and incomplete coverage are visible. |
| Observe an idle minute with views closed, a cold backfill of many demo records, and one append to a large indexed journal. Switch projects mid-backfill. | Record baseline and enabled worker CPU, memory, bytes read, queue depth and time to a visible update. Idle scans do not reparse history. One append reads the tail plus bounded record overhead. Backfill concurrency is one, active work takes priority, pending work is bounded and the Orca UI stays responsive. |

### Visual review and completion

Inspect actual Orca-rendered PNGs and exercise controls in the demo. Capture the narrow sidebar (start at 320–360 CSS pixels), normal full tab (about 1100 × 700) and a narrower tab (about 760 × 600). Cover light and dark, normal and dense sessions, both grid modes, selected cell, expanded source, clear/compact boundaries, estimates, indexing, empty history and a deleted source. Inspect the Orca frame, text contrast, Russian labels, keyboard focus, stable colors, readable scale, wrapping, scrolling and absence of clipped controls. At least one session must be opened by clicking through from the real sidebar.

These example commands capture the local plugin with the demo workspace active and its launcher already created.

```sh
orca-ide plugin open local.context-report --panel summary --json
orca-ide plugin shot local.context-report --panel summary --width 340 --out /tmp/context-report-sidebar.png --json
orca-ide plugin shot local.context-report --editor "$HOME/Work/docs-harness-demo/.orca/context-report/view.orca-context" --width 1100 --height 700 --out /tmp/context-report-editor.png --json
```

Use distinct output names per state and theme. Check the returned theme and `themeApplied` when requesting an override. Orca can retain its current theme while visible. Use real interaction or in-place captures on the disposable demo launcher when temporary editor copies would lose the workspace binding. Inspect the images, the host's `errors` and `settled` result where present, and `orca-ide plugin logs local.context-report --json`. Record the visual verdict for each exercised state.

For implementation sign-off, attach the run record to the change. Include build and agent versions, exercised workspaces and providers, expected/actual counts, coverage gaps, source-deletion and restart results, resource measurements, screenshot paths for both surfaces and any unresolved defects. Keep raw user transcripts out of this evidence. Run the repository checks from the [maintainer guide](../MAINTAINING.md), including `python3 -B -m unittest discover -s tests`, plus the new plugin's validation, tests and live demo acceptance. Mark pending scenarios explicitly. Release acceptance requires evidence from the implemented plugin running in `docs-harness-demo`.
