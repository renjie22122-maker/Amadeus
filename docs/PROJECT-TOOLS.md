# Project tools for continuous work

[English](PROJECT-TOOLS.md) · [简体中文](PROJECT-TOOLS.zh-CN.md)

## Choosing work

Use continuous review in Permissions and Security together with a board or a bounded schedule. At handoff, workflow_doctor identifies existing work, unresolved effects and disjoint Swarm candidates. Check current results first. Assign separate files, share the commit and test receipts, and ask a different worker to verify them. Leave interactive work pending when nobody is present. This update never creates a wake, renews an exhausted budget, or replays a tool.

- [Selectively undo verified edits and reviewed merges](FILE-CHECKPOINTS.md)
- [Reconnect an interactive job or consume incremental output](INTERACTIVE-TERMINAL.md)
- [Validate browser layouts and record selected interactions](BROWSER-ACCEPTANCE.md)

## Scoped code analysis

Ask Amadeus to find the definition and references of a symbol and preview a proposed name before touching any files. The code_intelligence tool uses an isolated TypeScript language service with LSP textDocument requests for definition, references, hover, diagnostic and rename. Input positions use one-based lines and UTF-16 columns. Returned ranges are zero-based with an exclusive end. Changes are previews. Check the SHA-256 versions, run ordinary reviewed edits and verify the project.

The worker sees only a snapshot of up to 240 JS/TS sources (512 KiB each, 5 MiB total) under one root, and the bundled TypeScript standard library. Pass related files explicitly for large projects. Hidden files, dependency trees, generated directories, plugins and project compiler configuration are excluded. Diagnostics may differ from a real build. Python uses python_intelligence, a separate single-file lexical and syntax check with one-based Unicode positions. Enable host project diagnostics and confirm each check. The helper does not run the submitted code. Ambiguous references can block rename previews.

## GitHub and local CI evidence

- github_inspect takes an owner/repo name and reads public issues, pull requests, runs, jobs, checks and annotations with the existing public network policy. Use a full 40-character commit ID for checks, runs or diagnose. An issue page can have fewer items after excluding PRs. Check nextPage. A diagnosis reads up to three failing checks' annotations and never polls or re-runs CI.
- For an authorized GitHub MCP connection, discover it with mcp_tools. github_mcp_read uses read methods for PRs, issues, runs and jobs. github_job_logs needs a job ID, not a check ID. It returns a bounded, filtered excerpt. Each call goes through the same MCP approval path. No connection, token or CLI login is set up automatically.
- diagnose_ci_log accepts a scoped UTF-8 .log or .txt up to 16 MiB, with no network access. It returns up to 30 error lines with line numbers. Filters cannot guarantee removal of all secrets. Use only material suitable for the current model. A saved log cannot establish the current CI state.

### Official GitHub MCP setup

On Windows x64 install Node.js and GitHub CLI in Program Files. After signing in to github.com, run `./scripts/setup-github-mcp.ps1` from the checkout. It verifies the release archive and executable with pinned SHA-256 digests and prints the connection object. Add that object to the MCP settings list, preserving other connections. Close old MCP connections before rediscovery after switching GitHub accounts.

The launcher runs from the current user's LocalAppData. It obtains the current GitHub CLI login at startup and passes it only to the verified official subprocess with read-only mode and 22 selected tools. Each call needs human confirmation. The underlying token may have broader access. Verify the repository and model destination before approving access to private material. Never paste a token into chat, connection arguments or settings.

Ask for the three most recent PRs and their failed checks via GitHub MCP without rerunning CI. Disable github under MCP settings to stop using it. The public inspector never switches to account access automatically.

### Public API and local proxies

`github_inspect` uses anonymous HTTPS GET requests only on fixed api.github.com repository routes. Public DNS answers are pinned. For synthetic DNS answers it can use a manual loopback HTTP proxy from Windows settings with Node.js 24.5 or newer. Set `AMADEUS_GITHUB_PROXY` on the service to choose a local proxy explicitly or use `off` to disable this route. Credentials, PAC scripts and redirects are unsupported. General web tools still reject private and reserved addresses.

## Discovery and service health

Use search_tools or search_capabilities with a short phrase. Previously approved MCP metadata joins native results only in scope for this run. Choose source mcp, a specific query, includeSchema true and limit up to 6 to inspect a cached schema. A fresh discovery is needed after expiration (15 minutes), a changed scope or an omitted entry. Semantic retrieval uses configured local embeddings with lexical fallback. Tool text cannot grant authority.

The authenticated /api/runtime/status response includes responsiveness with recent and peak event loop delay, the last observed stall, WAL checkpoint timing and fallback count. Disk-backed services run passive WAL maintenance on a worker and retain SQLite durability settings. The memory scanner batches history reads and caches only candidate event IDs. /api/health still checks readiness and storage. Durations alone cannot establish which task caused a historical pause.
