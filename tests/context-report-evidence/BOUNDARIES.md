# Live clear and compaction checks

The registered `docs-harness-demo` project on Orca 1.4.284 supplied these sessions on 2026-11-30. The comparisons use model receipts in the original provider journals and the installed plugin's `report.read` handler for project `b345f793-f20e-4952-abca-7210b23e851f`. The plugin indexed the existing local records. The test operator initiated the agent requests.

| Provider and surface | Independent observation | Result in the desktop worker |
| --- | --- | --- |
| Codex 0.172.0, Orca terminal, automatic compaction | A read-only `codex exec` ran `pwd` once with `-c model_auto_compact_token_limit=4000` for this process. No compact command was submitted. Three distinct response IDs carried 18,082, 18,179 and 18,109 tokens. The middle receipt matched `compaction_response_id`. The terminal displayed “context compacted” and completed the original turn. | **54,370** total, one user request, two stages. The initial stage used **36,261** and the automatic stage **18,109**. The compression request measured 18,123 input tokens. The final call contained the retained encrypted summary at JSONL line 22, with unknown size. The provider supplied no measured post-compaction input size at the boundary. |
| Codex 0.172.0, Orca terminal, manual compaction | An interactive session first responded normally. Submitting `/compact` started a separate provider turn. The two model receipts contained 17,569 and 17,642 tokens. | **35,211** total. The new stage was labeled as a compaction. There were no subsequent calls during this run. |
| Codex 0.172.0, native Orca chat, changed-ID clear | One real answer completed before and after Orca's `agentSession.conversationCommand` with `command=clear`. The native journal had the original thread at ordinal 3, one committed clear at 4 and the successor thread at 7. Each provider journal had one response. | Two logical sessions. The earlier one used **16,987** and the successor used **16,993**. Only the successor carried the after-clear flag. Each had one user request. |
| Claude Code 2.1.332, Orca terminal, changed-ID clear | The same terminal accepted `/clear` after a completed answer. Claude created a new provider UUID and recorded the executed `system/local_command` in the new file. The predecessor had 2 base input, 21,666 cache creation and 205 output tokens. The successor had 2, 21,774 and 206 respectively. | Two logical sessions with one actual user request each. The desktop showed **21,873** and **21,982**. The new provider file opened the successor without introducing an extra empty session. A local command display row contributed no user turn. |

Codex's automatic-compaction UI counter carried a 21,777-token window reading with zero input and output. The thread index also omitted the 18,179-token compression receipt from its aggregate of 36,191. Both figures were checked against each unique response ID. The report includes compression once, retains the recorded fields of the three responses and displays the encrypted summary without sizing its ciphertext.

The native Codex host session was `bc11ad44-2183-4652-ada0-a335d975a26d`. Its provider IDs were `01a22cc9-215f-7a21-842b-d2aa4f370562` and `01a22ccb-c828-7f73-9aab-011e099aade5`. The automatic and manual terminal runs were `01a22cc4-b698-7702-974f-8704a1035511` and `01a22cc8-4c3b-74d3-9c72-a1ae434197a2`. The Claude UUIDs were `470a690f-2eda-4134-98d2-4f80376a4b21` and `3ed278f0-d348-47a7-9edd-bfbc2262e01d`.

To inspect any retained session, focus the demo in Orca and run the following command with its provider ID. Select the last call in the automatic run to inspect the opaque summary.

```sh
orca-ide plugin dev request local.context-report report.read \
  --data '{"projectId":"b345f793-f20e-4952-abca-7210b23e851f","nativeId":"01a22cc4-b698-7702-974f-8704a1035511"}' --json
```

An additional small Claude CLI request with per-process compaction overrides completed two steps without emitting a compact boundary. Claude automatic compaction remains unverified live in that run. The regression tests separately exercise same-ID clear, replay from the previous decoder version, changed native identity arriving after the outgoing journal goes idle, and ordinary user text quoting a slash command.

The Kimi Code 2.8.1 wire decoder also recognizes committed `context.apply_compaction` records. The [regression test](../../context-report/test/kimi.test.mjs) exercises the installed format, cancellation, provider-reported before/after sizes, a separate model-input summary, and re-indexing an older session. This Kimi check uses replay.
