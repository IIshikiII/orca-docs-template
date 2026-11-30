# Full desktop restart during indexing

On 2026-11-30, the installed Orca Desktop 1.4.284 opened the registered Git worktree `docs-harness-demo` in a fresh local profile. The test used an isolated Linux PID and network namespace, a private D-Bus session and a 1440 × 900 Xvfb display. The home directory and provider stores were temporary. The demo worktree was mounted read-only. The production plugin was loaded from its manifest with Orca’s approval fingerprint. Both report views were closed throughout the backfill.

The test created a local Codex-format journal with 2,048 distinct response IDs. Each reported 17 input tokens, including five cached tokens, and seven output tokens. It killed the Electron main process with SIGKILL after reading an intermediate committed SQLite checkpoint. Terminating PID 1 of the application's namespace also removed its renderer, plugin worker and detached helpers. A second launch used the same private profile. Its distinct Orca runtime ID and available desktop window confirmed a full application restart. It restored the demo and completed the journal without another project activation or plugin load.

| Measurement | Result |
| --- | ---: |
| Complete journal | 3,724,654 bytes, 2,051 records |
| Durable position after termination | 1,372,932 bytes, 758 records |
| Persisted usage after termination | 755 calls, 18,120 tokens |
| Records read by the new worker | 1,293 |
| Bytes read by the new worker, including verification reads | 2,354,835 |
| Final recorded calls | 2,048, exactly the original response ID set |
| Final project and session total | 49,152 tokens |
| Uncached input / cached input / output | 24,576 / 10,240 / 14,336 |
| Unallocated / included subagent tokens | 0 / 0 |

The logical session ID and file generation matched across the restart. The reopened worker returned measured totals with complete coverage. Orca rendered the [recovered sidebar](restart-sidebar.png) at 340 × 799 CSS pixels in the light theme. It showed **49 152** for the demo, a last change of **+24 ток.**, three usage buckets and the full-width report button. Orca returned `settled: true` and an empty errors list.

## Reproduce

With Bubblewrap, Xvfb and a matching extracted Linux Orca installation, run from this checkout. The launcher prints its SHA-256 plugin content hash, checkpoint positions, diagnostics and expected/actual accounting. Timing can change the interruption point.

```sh
python3 -B context-report/qa/desktop-restart.py \
  --orca-dir /path/to/extracted-Orca \
  --demo "$HOME/Work/docs-harness-demo" \
  --capture /tmp/recovered-sidebar.png
```

Use `--xvfb /path/to/Xvfb` for an unpacked X server binary. No provider account is required.
