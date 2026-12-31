# Security model

[English](SECURITY.md) | [简体中文](SECURITY.zh-CN.md) · [Documentation](README.md)

## Local service and data

Amadeus is a single-user loopback service, not a multi-user deployment. Host/origin validation, HttpOnly SameSite cookies and CSRF checks protect its control API. Windows settings use current-user DPAPI; other platforms use restricted local files. Same-user malware or administrators can still access data. Keep .data and .diagnostics out of Git.

FileScope checks authorized roots, traversal, symlinks/junctions, hard links, metadata and private storage. Case-normalized checks matter, but application path validation is not OS command isolation or an adversarial filesystem lock. Skills, retrieved documents, memories, screenshots and tool output are untrusted context.

## Approval versus isolation

Read-only denies commands and writes; general chats have no project command capability. Ask requires concrete command approval. Scoped file writes are allowed by default; enable Approve file writes to approve mutations outside Trusted mode. Trusted is explicitly selected, and isolated children of Trusted parents start in Ask.

Fresh configurations choose AppContainer on Windows and Docker elsewhere. Existing configurations retain their backend. The service resolves any chat override, checks the tool's requirements and compiles the requested command policy. Approval requests and execution receipts include the policy and its digest. Docker binds the local CLI path, endpoint and resolved image ID into that digest. A changed target or policy requires a new request. Missing prerequisites stop execution without a host fallback. A policy digest identifies the requested configuration. It cannot attest to OS enforcement or to every file in a workspace.

**Host execution has no sandbox.** Commands have the service account's file and network access beyond the selected folder. The global `hostCommandPolicy` applies even when a chat overrides its backend.

- `configured` (default) follows conversation permissions, including automatic review, remembered approvals and Trusted mode.
- `manual` requires a fresh human decision for each host command, including background jobs. Continuous review defers the command without running it. A user may explicitly request a fresh review of that item.
- `deny` blocks host commands across all conversations. Choose an isolated backend for command execution.

### Docker workspaces

Use a trusted, locally installed Linux image with `/bin/sh` and no declared volumes. The CLI must be outside the project and the daemon reachable by a local named pipe or Unix socket. Remote and ambiguous endpoints are rejected. Each command runs a fresh container by image ID with `--pull=never`, `--network=none`, a read-only root, dropped capabilities, no new privileges and a non-root user (default `1000:1000`). Prepare dependencies in the image first.

| `dockerWorkspace`   | What the command can change                                                                                                                                                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `project` (default) | Writes directly to the selected project folder. Existing `.git` and `.agentdemo` directories are masked. Preflight rejects metadata pointer files, linked entries, special files and ambiguous paths. Other files, including project secrets, may be visible. |
| `snapshot`          | Reads a filtered copy mounted read-only and uses `cp -R` to populate a writable in-memory workspace for one command. Changes are discarded. There is no merge step. Use this for checks that can report results on stdout.                                    |

The snapshot skips most hidden entries, links, common build and dependency directories and recognizable credential filenames. Names cannot identify all secrets. Use a minimal folder with no confidential inputs. The copy is limited to 50,000 files, 512 MiB, 100,000 scanned entries and 64 directory levels. Copying can fail earlier if memory or storage runs out. Tools requiring persistent output are unavailable in disposable workspaces.

Docker limits accept whole numbers. Defaults are 1,024 MiB of memory (256–8,192), 128 processes (32–512) and 2 CPUs (1–8). The writable snapshot uses container memory. Its size ceiling is the lower of the memory limit and 1,024 MiB. The image, daemon and service account remain trusted components.

AppContainer requires an absolute Python path. File-isolation mode permits host networking. Strict offline mode additionally requires a successful network-denial preflight. The adapter rejects workspaces containing `.git` or `.agentdemo` because selective metadata denial remains unverified. It uses Windows ACL grants during execution. Inspect grants after abnormal shutdown. MXC runs in disposable scratch space without a project mount. See [Windows backends and verification](WINDOWS-SANDBOX.md).

In the saved-environment diagnostic, Docker checks whether `/sys/class/net` lists only `lo`. Only strict offline `native-windows` tests denial of a connection to a temporary loopback listener. Neither check certifies network isolation.

## Other execution channels

The command policy only covers command dispatch. File tools, document parsing, MCP executables, browser adapters and Computer Use retain their own host-side permissions. Selecting a Docker snapshot does not redirect separate file edits into the copy. Public fetch_url validates and pins public DNS addresses and checks redirects. Browser host rules do not provide DNS-pinned SSRF isolation. Configured model and embedding endpoints may intentionally be local.

Action restrictions can deny or require human review; they cannot grant wider authority. Source-injection warnings are heuristic, not complete taint analysis. Package signatures authenticate a supplied publisher key, not code safety.

## Effects and approval evidence

Approval waits have no expiry. Effects begin only when an approved mutation is about to execute. Proven pre-start failures record not_started; timeouts may remain unknown. Exact file postimages can resolve automatically; arbitrary command outcomes require evidence and, where unresolved, user confirmation/retry authorization. No blind replay.

Automatic review may inspect bounded source evidence only under its authorized same-profile path; separate reviewers do not automatically receive it. Failure means human review, never allow. See [automatic approval](AUTO-REVIEW.md).

Regression tests establish exercised contracts, not a security certification or correctness proof.

## 2026-10-12 boundary audit

- Scoped file reads use a checked file handle and bounded allocation. Publication uses an exclusive temporary handle, flushes content, rechecks parent/file identity and cleans only the matching temporary entry. Concurrent no-clobber publication and an injected junction-swap boundary have regression coverage.
- **Residual P0:** portable Node path-based publication and cleanup are not handle-relative filesystem confinement. A hostile process able to rename ancestors can still race the final operation. These tests do not establish bypass-proof protection; use OS isolation and do not run hostile workspace mutators concurrently with host file tools.
- Unknown backend values, root Docker users and ambiguous Docker mount paths are rejected before launch. Strict native receipts require network-preflight confirmation. A process error after the spawn event is an unknown outcome, never a proven pre-start failure.
- The original audit found Docker unavailable. Strict AppContainer returned `SANDBOX_PREFLIGHT_FAILED` before the requested echo command because network denial could not be confirmed. No host fallback occurred.
- Later Docker checks with Node and a preinstalled analysis image used only temporary test data. They covered both workspace modes, non-root execution, unreadable metadata markers and cleanup of a timed-out container by its recorded container ID (CID). Docker containment and native isolation remain **uncertified**.
- Recovery references bind an effect to its original run, conversation and durable command/media job. A media receipt can establish submission, not successful generation or acceptance. Unknown external non-idempotent tools without a protocol still require inspection; no generic retry is safe.
- User effect resolution is an audited attestation, not a host-verified success. Reconciliation cannot overwrite an already settled effect.
