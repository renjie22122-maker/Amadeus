# Local runtime report and task budgets

[简体中文](RUNTIME-REPORT.zh-CN.md)

Run the following command from the project root with Node.js 24 or later. It opens the existing SQLite database in read-only mode and prints one JSON summary. The default window covers the last seven days. The default database is `.data/agent.sqlite` or `agent.sqlite` under `AGENTDEMO_DATA_DIR`.

```sh
node scripts/runtime-report.mjs
node scripts/runtime-report.mjs ./snapshot.sqlite --days 7 --until 2026-12-12T00:00:00Z
node --import tsx --test tests/runtime-report.test.ts tests/runtime-delivery.test.ts
```

Use the same database snapshot and UTC end time to reproduce a report. The window includes the start and excludes the end. A day spans 24 hours. The command reads local data without network access. Output omits identifiers, filenames, model names, credentials, message text and tool parameters. Aggregate counts can still reveal usage patterns.

| Field               | Interpretation                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tasks`             | Root runs created in the window with a corresponding input event, including scheduled starts. Synthetic fork checkpoints and descendants are excluded. Status is read at query time. Completion rate divides completed runs by completed, failed and interrupted runs. Active work is listed separately. Completion measures workflow state. Assess output quality separately. |
| `requests`          | Ledger entries timestamped in the window, including descendants, retries and summaries. Separate review records, background memory maintenance and media charges are outside this ledger. Missing timing outcomes are counted separately.                                                                                                                                      |
| `tokens` and `cost` | Measured input plus output, with cached input counted once. Costs use the saved rates at the time of the request. Missing usage or prices produce a null estimated total and a known subtotal.                                                                                                                                                                                 |
| `latencyMs`         | Nearest-rank p50 and p95 using available samples. First text measures time to the first text chunk. Request duration includes timed failures. Empty samples yield null.                                                                                                                                                                                                        |

## Admission controls

The optional `taskBudget` settings apply to new root runs. The parent, descendants, continuations, automatic reviews, summaries, titles and model-powered web searches share the root allowance. Set a field to zero or leave it unset to remove its limit. `maxRequests` counts model requests, `maxSeconds` limits elapsed wall time including waits, and `maxTokens` and `maxUsd` reserve estimated input and bounded output before dispatch. The provider's reported usage replaces the reservation. Estimates may differ from billed usage. A missing price blocks a cost-capped request. Missing usage blocks further requests under a token or cost cap.

`maxEndpointRequests` optionally limits concurrent runtime requests across conversations sharing a model base URL. Standalone maintenance and model discovery use separate paths. Per-conversation concurrency and the existing per-run model step limit still apply.
