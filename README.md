# Amadeus

[English](README.md) | [简体中文](README.zh-CN.md)

A local-first AI workspace for conversation, coding, research and creative work. Connect model APIs, work with project files and use skills, knowledge, media and agent teams in one interface.

Named after Amadeus from _Steins;Gate_. Formerly AgentDemo. Built with TypeScript, Node.js, React, Fastify and SQLite.

[All guides](docs/README.md) · [Connect chat](docs/CHAT-CONNECTIONS.md) · [Knowledge](docs/MEMORY.md) · [Setup help](docs/MIGRATION.md)

## Quick start

**Windows desktop** Use the shortcut or `Start-Amadeus-Desktop.cmd` for everyday launches. It reuses the service on port 8810 without installing or compiling. For initial setup or after updating sources, finish tasks, quit the desktop app and stop the shared service before running `Update-Amadeus-Desktop.cmd`. It backs up the old shortcut, installs the native launcher and opens maintenance. Retry, repair and logs are available on failure. Maintenance builds and verifies both outputs in staging and attempts rollback if switching fails. Dependency installation still updates node_modules.

Run `pnpm package:desktop` to create the next Windows patch release under `release`. To rebuild the version in package.json, use `pnpm package:desktop --current`. The standalone app uses its own data directory. Use the source launcher for existing workspace conversations.

**Upgrading the standalone app** — Finish running tasks, quit Amadeus from the tray and run the new installer under the same Windows account. Setup verifies a backup before removing the old program. The app reopens the original data automatically. Find snapshots under **File → Upgrade backups**. Keep external skill folders and projects outside the program directory. [Backup and recovery](docs/INTERACTION.md)

**Windows standalone edition** includes Node.js. Choose a dedicated app directory and wait for setup to finish checking files. If startup reports a missing module or the uninstaller is absent, quit from the tray and rerun the full installer in the original dedicated folder. Keep personal files and projects outside this folder. Use Windows **Settings → Apps → Installed apps**, **Uninstall Amadeus** in Start, or `Uninstall Amadeus.exe` in the installation folder. **File → Show uninstaller** reveals it in Explorer. Normal removal keeps the separate app data directory.

Install **Node.js 24+ including npm**, then download and fully extract this repository.

**Windows:** double-click **First-Start-Amadeus.cmd**. It installs locked dependencies, checks/builds the app, starts the supervisor and opens http://127.0.0.1:8810. Later use **Start-Amadeus.cmd**. No global pnpm or Corepack installation is needed for these launchers. Native-module build failures may require Python and Visual Studio C++ Build Tools; installation needs internet access.

**Command line:** install pnpm **11.19.0**, then:

```sh
git clone https://github.com/renjie22122-maker/Amadeus.git
cd Amadeus
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

In Settings, add a model connection with endpoint, model and API key, then test it. Provider/model capability fields are not a guarantee of endpoint support.

## Workspace

```mermaid
flowchart LR
  a["Browser"]
  b["Desktop client"]
  c["Local service"]
  d["Projects and tools"]
  e["Chats and settings"]
  f["Model provider"]
  a --> c
  b --> c
  c --> d
  c --> e
  c --> f
```

<details>
<summary>Everyday use</summary>

- Use **general chats** for conversation and session artifacts; choose a **project** to authorize local folders and commands. Projects can contain up to 12 non-overlapping folders.
- Select supported reasoning, collaboration, approval and execution-isolation settings near the composer. An approved host command still has host-user permissions.
- During a local interactive task, model and reasoning changes apply to the next main request. An in-flight response can finish. A model switch can send conversation history and tool results to the new connection. Provider-specific reasoning and signatures stay behind. Changes to collaboration affect future delegations. An enabled input suggestion can use a nonblank draft during a run and may incur model charges.
- In automatic mode, switching continuous review affects future requests. Existing decisions and pending prompts retain their original scope. The permission mode and execution environment stay fixed during the run. Remote, delegated, scheduled and recovery tasks keep their assigned controls.
- If a user adds instructions during an automatic review, the reviewer includes them before sending the assessment or discards the obsolete response and reassesses. Up to two refreshes share the original deadline and task budget. This cannot repeat an operation. A direct stop, an incomplete update, or a changed authorization boundary prevents automatic approval.
- Automatic review follows literal directory changes such as `cd /d "scene" && python scripts/render.py` within the selected folder. It checks script bytes again before launch. Changed scripts require fresh review. A missing entry script cannot be automatically approved. Evidence collection is limited to three attempts per operation and twelve per run. Unresolved script checks can be deferred without execution so other work can continue. Sensitive operations and missing consent still require a decision.
- In automatic, trusted and scheduled runs, unresolved outcomes are saved for local review without waiting for confirmation. Running jobs keep their original IDs. Amadeus checks host receipts and exact file contents first. If uncertainty remains, it can finish independent read-only checks and leaves the task interrupted. Recording an outcome never retries a command. Execution approvals and permission limits still apply.
- Add attachments or select skills; use the global attention menu for questions/approvals in other chats.
- For an unattended chat, select **Approve for me** and enable **Continuous review** in Access. Steps needing a person stay unapproved and unexecuted. The agent can continue independent work. Check for a confirmed schedule before relying on a future wake. Turn off continuous review to receive interactive prompts. Old cards cannot start commands.
- If a local lead tries to finish early twice, it can receive one action reminder for each stage of real progress, within the existing limit of six continuous-review interventions per ten-minute window. Repeated receipts, reads and plan edits do not renew this budget. The host can bind already cited file reads to a finished step when every artifact was observed in the same run and its version still matches. Independent review, semantic acceptance and human approval retain their own requirements.
- A matching file must have the expected contents at every target path, checked again at completion. For an optional command, a separate check can compare the user’s instructions and later successful receipts from this run on the same backend and in the same folder. This uses the chat model only when the reviewer uses the same profile, with at most two extra checks of up to 15 seconds each, charged to the existing task budget. A verified goal leaves the original request in the audit trail. Questions and mandatory human decisions remain open.
- Before finishing early, the agent can reconsider the plan up to six times per ten-minute window. Only a new completed task or verified goal allows another attempt, including in later windows. Repeated status reads for the same live job back off from five seconds to three hours. Relevant job updates, new instructions, settings changes and cancellation wake the wait. An unfinished plan with a live media generation owned by this run can wait for its result before reporting.
- A local project in continuous review can wait for a ComfyUI submission without repeated model calls. After durably recording a new submission, a host command can print `AMADEUS_WAIT comfyui <prompt UUID>` on its own final line and exit successfully. The host only checks the matching history and queue on `127.0.0.1:8188`. A matching legacy submission and `STOP_AFTER_TIMEOUT` also trigger observation. Missing or failed jobs need reconciliation. A history result still requires file and content verification. The host never resubmits, clears a queue or restarts a service in this wait.
- Observation is bounded to 72 hours per unchanged receipt. Earlier task, cost and step limits still apply. Keep the machine awake and the backend running. For work across restarts, use an explicitly approved scheduled follow-up with a deadline, launch limit and verified outputs. Continuous review alone does not create a schedule or grant additional permissions.
- Quoted search patterns in supported PowerShell and command-line searches receive normal review. A process name, port, working directory or PID alone does not prove ownership. Prefer cancelling a job by its current task ID. For supported single-PID operations on the approval host, automatic review also requires a live job in the same run, matching process ancestry and creation identity, and a fresh identity check before launch. Process-control approvals cannot be remembered.
- Read expandable steps, round navigation, file diffs, context and usage. HTML demos and Mermaid diagrams default to preview with a scrollable code tab.
- Configure media providers separately. Images, video, audio and 3D outputs can be inspected/exported; compatible image/audio/video outputs can feed later generation. Dictation creates an editable draft.
- Enable scoped automatic memory or knowledge-folder maintenance deliberately. Ordinary-chat shared libraries, project libraries and private session documents remain separate.

The interface supports English/Chinese, custom assistant names, automatic sizing and 25–150% text presets. See the [complete bilingual documentation](docs/README.md).

</details>

<details>
<summary>Updating</summary>

Stop the service after finishing active tasks, replace/pull code, then run Quick Start. It detects changed dependencies and source. First Start refuses to replace dependencies while a service is running; Quick Start opens the existing service without hot-updating it. Check .data/logs on startup failure.

Old AgentDemo launcher names remain compatible. Existing data and custom assistant names are preserved. Internal AGENTDEMO_* variables, cookie/storage keys and signature filenames intentionally retain compatibility names. The local checkout folder need not be renamed.

</details>

<details>
<summary>Safety and local data</summary>

New configurations default to AppContainer on Windows and Docker elsewhere; prerequisites must be configured before commands can run. Existing configurations retain their backend. There is no automatic host fallback. Browser/MCP/desktop integrations have separate host authority. See [security](docs/SECURITY.md) and [execution setup](docs/MIGRATION.md).

.data contains private configuration, conversations and artifacts; .diagnostics contains local test output. Both are excluded from Git. Windows secrets use current-user DPAPI; other platforms use restricted files. Back up private state before migration. Model/embedding/media calls send their inputs to the selected providers; local embedding does not make the answer-generating LLM local.

</details>

<details>
<summary>Development</summary>

```sh
pnpm dev
# In another terminal:
pnpm web
```

Backend: 8810. Vite: 8811, with API proxying. Validate with:

```sh
pnpm check
pnpm test
pnpm build
```

CI runs on Windows and Ubuntu. Public tests are sanitized; optional desktop/browser tests require host opt-in. Historical results are not general capability scores.

| Directory               | Contents                                         |
| ----------------------- | ------------------------------------------------ |
| src                     | React UI                                         |
| server/core             | Runtime, context, lifecycle and teams            |
| server/providers        | Model adapters                                   |
| server/tools            | Tool contracts and invocation                    |
| server/services         | Execution, approvals, retrieval and integrations |
| server/storage / shared | Persistence / shared types                       |
| tests / evals           | Regression / evaluation harnesses                |
| docs                    | Current guides and clearly separated history     |

</details>

<details>
<summary>Help and changes</summary>

For failures, include OS, Node version, backend, reproduction and sanitized error output. Never post credentials or private conversations. Missing sandbox dependencies and unknown interrupted effects are not fixed by blindly rerunning commands.

- [Documentation directory](docs/README.md)
- [Changelog](CHANGELOG.md)
- [History and original reports](docs/history/README.md)
- [Testing and evidence boundaries](docs/VERIFICATION.md)

</details>

<details>
<summary>Build and distribution status</summary>

The standard build emits backend JavaScript plus native/worker assets in build/ and browser assets in dist/. pnpm start and the Windows supervisor run the compiled backend; tsx is retained for development and tests. Keep build/, dist/, package metadata and installed dependencies together; the CI artifact is not a standalone installer.

This repository is licensed under the [MIT License](LICENSE). Third-party dependencies, models and datasets retain their own licenses. Version 0.1.0 is a development package identifier, not a promise that dated changelog entries are numbered releases.

</details>

<details>
<summary>Local retrieval</summary>

[Optional local LightRAG, GPU embedding and reranking](docs/LOCAL-RAG.md)

Optional isolated computation and media analysis: with Docker running, use `Setup-Analysis.cmd`, then select Docker and the prepared image in Settings. Normal startup does not download this image. See [work chains](docs/TOOL-ECOSYSTEM.md).

Local Chinese/English transcription, synthesis and reply read-aloud: [Guide](docs/LOCAL-VOICE.md).

</details>

[Windows writing assistance and per-app setup](docs/DOT-WRITING.md)

### Desktop Dot

Choose **View → Floating personal agent** in the desktop application. Click the small tab at the right edge of the display to expand it. Use **会话** to select an existing local chat or create a dedicated chat in a project or your general workspace. Dot keeps its own binding, independent of paired devices and goals. The right rail applies a writing task to text you submit. Screenshots require selection and confirmation. Voice chat and the main assistant remain accessible. Collapse the panel to return to the tab. On wider layouts, drag the main sidebar divider to resize it.

Dot offers optional grammar, sentence and next-paragraph suggestions in its editor. The main chat composer has an **输入建议 / Suggestions** toggle for follow-up drafts after a completed turn. These features use the current conversation's configured model and can incur usage charges. Tab accepts a visible suggestion into the draft, Esc dismisses it, and sending remains a separate action. No system-wide keystroke capture is used.
