# Provider access on the demo host

On November 30, 2026, Orca 1.4.284 listed 20 agent kinds for the local `docs-harness-demo` project. The tables describe this machine's configured access on that date. Orca's list includes executable shims. A successful model reply was the criterion for including an agent in live usage comparisons. Status probes recorded only readiness, package versions and counts.

## Integrations skipped for missing authorization

| Agent | Evidence from the installed provider or Orca |
| --- | --- |
| Amp | `amp account list` reported zero saved accounts. No Amp API credential was configured in the launch environment. |
| Antigravity | `agy models` requested sign-in. Orca reported its local chat CLI signed out and zero managed Antigravity accounts. |
| Crush | A headless request in the demo returned “No providers configured”. Its model catalogue lists models before a provider is configured. |
| Cursor | `cursor-agent status` reported “Not logged in”. Orca also reported Cursor authorization unconfigured. |
| Devin | `devin auth status` reported “Not logged in”. Orca listed zero managed Devin accounts. |
| Grok | `grok models` reported “You are not authenticated”. Orca also reported Grok authorization unconfigured. |
| Kiro | `kiro-cli whoami` reported “Not logged in”. |
| Oh My Pi (OMP) | Its CLI requested a provider login, API key or local model selection. `omp models --json` returned zero models and the provider credential table was empty. |
| Pi | `pi --list-models` reported zero available models and requested a provider login. |
| Qwen Code | A headless request exited before model invocation with “No auth type is selected”. Its local settings and launch environment had no configured provider authentication. |

The collector still shows available Orca metadata for these agents. Pi-family journal replay tests exercise the existing reader. Additional provider-specific decoding and authenticated live comparisons for the listed agents were excluded from this run.

## Launchers unavailable before an access check

| Agent | Local blocker |
| --- | --- |
| Freebuff | The installed mise shim tried to resolve `freebuff@0.2.38`. The package manager rejected its downgrade in release provenance. A runnable binary was unavailable. |
| Muse | The registered shim had no installed executable. `mise where muse` reported that the selected package was not installed. The earlier Orca native launch also declined that surface. |

## Operational integrations

| Agent | Evidence in the demo |
| --- | --- |
| Claude Code | Native chat and terminal both completed real calls in the [desktop run](ACCEPTANCE.md#provider-checks). |
| Claude Agent Teams | In the demo Teams terminal, the initial shortcut resolved to the Electron executable and reported a missing pane. Invoking `"$ORCA_CLI_COMMAND" claude-teams -p` in that same terminal preserved its pane binding. The team leader returned the requested marker. Its Claude JSONL contained one call with 2 base input, 13,522 cache-write input, zero cache-read input, and 208 output tokens. The production desktop report displayed **13,732**, zero unallocated. The probe used the configured Claude credential helper. |
| Codex | Native chat and terminal completed real calls in the [desktop run](ACCEPTANCE.md#provider-checks). |
| GitHub Copilot | Native chat completed a measured call in the [desktop run](ACCEPTANCE.md#provider-checks). The follow-up terminal run recorded **19,668** tokens. |
| Kilo | `kilo auth ls` reported zero credentials. The default Auto Free model in an Orca-launched terminal still answered the probe. The Kilo 7.8.40 SQLite assistant row recorded 19,445 input, 11 visible output, 40 reasoning and zero cache. The running desktop report returned **19,496** total, including 51 output and zero unallocated. |
| Kimi Code | Native chat and terminal completed measured calls in the [desktop run](ACCEPTANCE.md#provider-checks). |
| OpenCode | The installed agent completed a native request in the [desktop run](ACCEPTANCE.md#provider-checks). The terminal call measured **7,263** tokens and its broader session counter reported **8,158**. |
| OpenCode 2 | The installed agent completed a native request with SQLite usage in the [desktop run](ACCEPTANCE.md#provider-checks). The terminal call measured **7,256** tokens and its broader session counter reported **8,036**. |

Both OpenCode launcher names reported version 2.4.3. For each terminal call the live desktop returned one user item and 21 items from the provider's epoch-bound instruction store. The latter included ten tool catalogue entries, ten system or skill entries, and the separate `AGENTS.md` row. The source body read through the desktop worker matched all 529 bytes of the demo file. The recorded model used the coarse estimate of 133 tokens for that row. Each locator identified the provider's `instruction_blob` record. The provider also generates wrapper text that only contributes to the measured input total.
