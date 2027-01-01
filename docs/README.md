# Amadeus documentation

[English](README.md) | [简体中文](README.zh-CN.md)

This is the maintained English/Chinese documentation set, reviewed on 2026-10-05 against code baseline d663030. Every current topic has a language pair. Superseded records are archived separately.

[Install and quick start](../README.md) · [Changelog](../CHANGELOG.md) · [Historical originals](history/README.md)

## Current guides

- [Runtime behaviour, version and diagnostics](architecture-runtime-contracts.md)

### Use the workspace

- [Feature guide](FEATURES.md)
- [Conversations, progress and recovery](INTERACTION.md)
- [Office files and structured analysis](OFFICE.md)
- [Video reading and desktop interaction](VIDEO-READING.md)
- [Rich conversation content](CHAT-FORMATTING.md)
- [Tool ecosystem](TOOL-ECOSYSTEM.md)

### Connect chat and voice

- [Chat connections](CHAT-CONNECTIONS.md)
- [Bot startup and independent notices](BOT-STARTUP.md)
- [Local speech and reply read-aloud](LOCAL-VOICE.md)

### Import and retrieve

- [Memory, knowledge and retrieval](MEMORY.md)
- [Local retrieval and GPU](LOCAL-RAG.md)
- [Folder import and automatic maintenance](knowledge-import-resilience.md)

### Installation and permissions

- [Security model](SECURITY.md)
- [Defensive lab and offline workspaces](DEFENSIVE-LAB.md)
- [Project tools for continuous work, code analysis, GitHub and diagnostics](PROJECT-TOOLS.md)
- [File checkpoints and selective undo](FILE-CHECKPOINTS.md)
- [Interactive terminal and reconnection](INTERACTIVE-TERMINAL.md)
- [Browser layout checks and recordings](BROWSER-ACCEPTANCE.md)
- [Automatic approval](AUTO-REVIEW.md)
- [Installation, upgrades and execution backends](MIGRATION.md)
- [Windows Sandbox design and prototype](WINDOWS-SANDBOX.md)

### Develop and evaluate

- [Architecture](ARCHITECTURE.md)
- [Testing and evidence](VERIFICATION.md)
- [Local runtime report and task budgets](RUNTIME-REPORT.md)
- [Planning and empirical routing](PLANNING-AND-ROUTING.md)
- [Prefix cache and token efficiency](DEEPSEEK-CACHE.md)
- [Benchmark plan](BENCHMARKS.md)
- [Benchmark downloads](BENCHMARK-DOWNLOADS.md)

## Evaluation and historical results

- [Coding pilot](../evals/coding/README.md)
- [Context/control probes](../evals/context-control/README.md)
- [Planning comparison](../evals/planning/README.md)
- [Historical approval results](APPROVAL-EVALUATION.md)
- [Historical planning results](PLANNING-EVALUATION-20261001.md)

## Maintenance convention

Update both language guides when behavior changes. Date results and identify code/grader versions and boundaries. Archive superseded facts instead of replacing old counts with new ones. Commands should name public entry points; skipped tests are not passes. Documentation maintenance does not rerun every historical API/OS experiment.
