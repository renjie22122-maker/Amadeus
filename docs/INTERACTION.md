# Conversations, progress and recovery

[English](INTERACTION.md) | [简体中文](INTERACTION.zh-CN.md) · [Documentation](README.md)

Reviewed: 2026-10-05; code baseline: `d663030`.

## Navigation

Newly opened conversations start near the latest content. Steps can expand/collapse, with a compact live preview when folded. Round navigation locates user turns. The context/workspace strip opens detail panels; context pages and knowledge-maintenance progress load independently of slower statistics.

Thinking, collaboration and access controls sit near the composer. Display scaling offers Auto and 25/50/75/100/115/125/150%. Ordinary chats show chat files; project chats show registered roots. Custom names are preserved through the Amadeus rename.

## Live updates

Elapsed wall time includes model, tools and approval waits; terminal runs stop the timer. Durable follow-ups display pending until the next safe consumption point, not immediate model receipt. Background jobs permit independent work; a foreground command can still occupy the run.

The client reconnects up to five times with 1/2/4/8/16-second backoff; a healthy heartbeat resets the streak. Reconnection reauthenticates and restores durable state without resending operations. Event IDs suppress duplicates; large gaps refresh snapshots. Manual reconnect remains available. A mutation timeout is not evidence that it failed.

Questions and approvals appear at their chronological event positions. A global attention menu jumps to the relevant chat/card. Desktop notifications need browser permission and an open page; this is not a persistent Windows notification service. Generic notification text avoids exposing task content.

## Review and recovery

Run changes are grouped and collapsed, with red/green text differences, line counts and unified/before-after views. Snapshots exclude hidden/generated/linked/binary/oversized files and are bounded (400 entries, 2 MB, eight levels). They can observe user edits too; they are not undo or transaction isolation. Old events cannot recover absent before-images.

Unknown effects allow a read-only inspection continuation, not blind write/command replay. Exact full-content writes and recorded edit postimages can be reconciled automatically. resolve_effect may then ask for confirmation. “Allow another attempt” records explicit retry authorization while retaining the unknown prior outcome; it does not itself execute a command. Subsequent work retains normal approvals.

Approval waits have no expiry and do not consume command execution time. Stop/restart cancels waiters and exposes recovery; it never silently approves. Known pre-start errors are distinguished from unknown execution.

## Content and workspace preview

Markdown supports tables, math, code, attributed quotations and embedded media. HTML and Mermaid default to preview with a same-sized scrollable code view. See [formatting](CHAT-FORMATTING.md).

Workspace HTML preview can inline up to 40 scoped local resources, with a browser sandbox/CSP and no host-page access. It is not arbitrary Python execution, a dependency installer or a full development server. See [tool boundaries](TOOL-ECOSYSTEM.md).

## Collaboration in each round

Each round retains its own expandable collaboration panel when a new turn starts. Expand it to view member hierarchy, declared task dependencies and recorded communication arrows; select a node to inspect the corresponding work. Historical details load on demand. New member approval or question waits open the panel for attention.

Creation relationships are distinct from task dependencies. Communication counts represent submitted messages, not read receipts; older messages without structured records are not inferred. Graphs show up to 60 nodes, with all members available in the accompanying list.

## Model request recovery

Main conversations default to Adaptive output on every connection. The budget considers task difficulty, reasoning effort, observed generation speed and available context. In model settings, choose Maximum or Custom to change the strategy, or enter the provider's per-request limit. Unknown models keep the existing allowance until metadata or a manual limit is available. Run details show the last request budget. Context capacity and output limits apply independently.

After an explicit length stop or a stream size limit, the assistant can save visible text and continue from its ending if no tool calls are pending. It removes exact overlap and stops on repeated output without progress. Each answer allows up to eight extra requests and two million UTF-16 code units in total. Each request counts towards usage. An interrupted draft is marked incomplete on restart. Tools are disabled during continuation. Partial tool calls never execute. The assistant can request a smaller complete step up to twice. Large files can be written in sections using the previous write receipt's SHA-256 to guard each append.

The first response and active generation have separate timers. Dropped streams and temporary HTTP errors (408, 429, 500, 502, 503 and 504) allow up to five ordinary retries within the step retry window. Delays are 2, 4, 8, 16 and 30 seconds, extended for a longer `Retry-After`. Active streams have an idle timeout and a total generation deadline of 10 minutes to six hours depending on the allowance. Each response is limited to 64–256 MiB and each event to 4–16 MiB. Large fragmented events can use encrypted temporary disk storage.

Automatic review allows one repair per review for problems such as truncation, missing output, malformed decisions or invalid citations. Each decision still requires evidence of user authorization and action scope. A refusal or unresolved impact cannot become approval through this repair.

### Recovering unattended task boards

In Settings, enable the recovery plugin, model waits across restarts and **Resume task boards after restart**. The last switch is off by default. Local continuous-review tasks with automatic approval can resume in the same turn after completed tool batches, during model calls and during retry waits. The host checks workspace, model, original budget and permissions, then refreshes recorded file evidence. Manual stops, unresolved results and approval problems block recovery. Previously interrupted turns, remote chats and scheduled jobs retain their own recovery rules.

**Swarm recovery** uses the same setting. The lead and all active subtasks must have valid checkpoints, matching permissions and sufficient budget to resume together. Finished members keep their results. The host preserves existing assignments. It never launches a worker on its own or reuses earlier approvals. If you see “Swarm recovery paused”, check member activity and operation receipts in the Swarm manager before deciding what to continue.

Expand the restart event in the activity log to see how many subtasks resumed, how many tasks across the team were waiting for teammates, and how many board items remain. The waiting count includes the lead if it was waiting. In the collaboration center, a member’s activity shows whether it was queued for a first model request, waiting for a teammate or retrying a request.

The outage window can reach 4,320 minutes. Each turn allows up to 36 extended transport retries, with separate empty-response limits. Repeated restarts cannot reset these counters. Recovery stops after three consecutive resumptions without a successful tool batch or 36 total resumptions. Longer delays conserve attempts during outages. A returning network interface may advance the next connection probe while respecting provider throttling. Requests can incur charges.

After a reboot, sign in and start Amadeus. The optional Windows tray setting starts the desktop at sign-in and defaults to off. Local models need their own startup. Offline time counts toward the original deadline.

## Long commands and timeout tests

A single ordinary command now waits up to 10 seconds, then returns the ID of the same still-running background process. Its execution timeout is unchanged; approval wait is excluded. The UI records the handoff and background progress. New messages wake background waits. The agent may do independent work, but must not change files, outputs or environments being used by that job. When no independent work remains, it waits for an event rather than polling the model.

Short commands return their original exit code/output. A scheduled job is not passing test evidence. Set yieldAfterSeconds=0 for strict synchronous completion, or background=true for immediate scheduling. Implicit multi-call batches, sequential workflows and hooks retain synchronous defaults to preserve dependencies. This does not create a filesystem lock or guarantee that the model always chooses useful parallel work. Already-running foreground commands on an older service are not retroactively detached.

## Pasted text and draft preview

Pasting at least 8,000 characters or 100 lines creates a Markdown text attachment using the existing upload path. It stays in the draft until sent, can be removed like other attachments, and does not become knowledge or memory automatically. Sending is disabled during that upload. Upload errors retain the source for retry or restoration to the draft.

Short Markdown/formula pastes open Preview; Edit returns to the unchanged source. Tables, fenced code and KaTeX math are supported. This is a source/preview editor, not a rich-text WYSIWYG editor. Draft previews do not execute HTML or fetch remote images. Existing attachment limits still apply.

### Updates and argument repair

Quick Start checks source fingerprints and rebuilds when the service is stopped. An already running service is only reopened; rebuilding files does not reload its in-memory code. Finish tasks and stop the service before running Start-Amadeus.cmd again. First-Start-Amadeus.cmd prepares locked dependencies and builds; it refuses to replace dependencies underneath a running service.

Malformed tool arguments get at most two consecutive repair attempts, reset after each successful model response. Exhaustion is a recoverable interruption; incomplete calls are never executed. Network reconnection is separate. Historical failures do not describe the currently installed implementation. Security review designs are untested suggestions, not evidence of vulnerability discovery or remediation.

## Live task progress

The composer shows reported-done, working, pending and blocked counts. SSE updates and reconnect refresh the board. Queued messages are not yet plan changes; after delivery the model can extend_plan with new requirements while retaining existing status and evidence. Reported done is not independent acceptance.

### Collaboration evidence

Team blackboard distinguishes unique evidence events, repeated observations, executors and grouped retrieval passages. Multiple agents quoting identical retrieved text do not establish independent sources. Repeating a test is replication; different outputs require inspection, not an automatic contradiction verdict. Existing task challenges still require newer current-artifact evidence and cannot be resolved by vote. Source independence remains explicitly unestablished where lineage is unknown.

## Sidebar navigation

Projects and ordinary conversations share one scroll area, with initial visible counts adapted to the sidebar height (up to five per list) and See more / See less controls. Project chats also expand progressively. Pinned conversations remain first and visible; other chats use most recent activity. Projects use the later of creation and active conversation activity. The selected conversation and its project remain available when lists collapse. Search includes project names and all matching conversations regardless of collapsed counts. Projects start collapsed except the current project and search matches. No settings or startup changes are required.

### Team setup, waiting and discussion budgets

Creative teams can be created before delegation with `configure_team(autoEnroll=true, members=[currentRunId])`. New child invocations and continued direct collaborators are then enrolled synchronously; ordinary delegation and fixed rosters are unchanged. Existing permission, depth, resource and 32-member roster limits remain. Completed members are continued with `continue_agent`; they are not automatically awakened or counted as active. Coordinator-only limit changes preserve history. The per-member budget counts messages, not debate rounds or independent evidence; no-new-evidence synthesis remains a model decision, not a proven convergence detector.

`wait_agents` yields on new pending input or after 60 seconds without stopping children. Team message/task waits also yield to pending input. The model receives steering on the next loop boundary; this is not an immediate second model call alongside an active call. Automation policies save before team setup, emit refresh events, and are inherited by future teams in the same conversation; they do not create teams or authorize writes. UI labels identify named role holders and shared responsibilities, show discussion allowance and allow updating it. Errors remain visible and successful saves acknowledge the returned policy. No new setup dependencies; restart the application to activate.

### Automatic organization

The default organization mode is now `auto` for new conversations and conversations without an explicit mode. The model can choose ordinary subagents, a creative discussion team, or a host-scheduled team without asking the user to select infrastructure. Explicit hierarchy/host/creative choices and delegation-off remain binding. Auto mode does not force team creation, change permissions, waive approvals or remove concurrency/cost limits. The selected team mode and reason are recorded and displayed. Before a team exists, configuration and direct-message tools are discoverable in the model's working tool list; after creation, relevant team messaging/scheduling tools are included. This enables task-based model decisions, not a calibrated automatic planner or guaranteed optimal assignment. No launcher changes or dependency installs are needed.

### Responsive history and team visibility

Chat opens the latest 500 events and loads earlier pages on request; this is a page size, not a retention limit. Live updates use event cursors. Team member feeds also refresh incrementally, with earlier records available in execution details. Each round shows delegation versus team mode, member completion/running/attention counts and task completion separately; completion is not acceptance. The relation view exposes members, dependencies and recorded communication. Background recovery reads only the relevant run/tool events and uses metadata for roster scans, avoiding historical checkpoint deserialization. Existing launchers rebuild changed sources; no new dependency or setup step is required.

### Topic teams and recoverable enrollment

![Team organization and evidence review](images/team-research-flow.svg)

`configure_team` defaults to open enrollment: configure the lead first, then spawn or continue peers. An explicitly fixed roster still blocks those calls. The coordinator can inspect the revision and call `update_team_roster` to open enrollment or add active same-tree peers without deleting messages, roles or tasks. Closed participation, permissions and resource limits still apply.

`configure_team_group` organizes parallel topics inside one team. `team_discuss(groupId)` routes to that group's members; a nonmember cannot post to it, except the coordinator. Groups can overlap and share the team's message allowance, permissions and coordinator: they are not isolated nested teams. The round panel shows group purposes and members. Continuation/recovery updates membership while old message recipients remain historical facts.

Research assessments can record claim-level source nature, conclusion type, edition context and limitations. Testimony/commentary cannot be labeled direct observation in this record. These are agent assessments, not truth certification. A primary document can contain secondary commentary; absent search results cannot prove a statement never appears. Separate self-review from actual independent contributors, and repeated citations from independent sources.

Management responsibilities are grouped by their current owner. The lead appears as “Lead agent”, not the full conversation prompt. Transfers are under an optional disclosure and only list other active members. These controls neither create professional roles nor spawn agents; actual contributors and assigned work remain in the round’s collaboration view.

## Concrete peer collaboration

Independent subtasks may return directly to the lead. A team is useful only when members need to reconcile constraints, competing proposals or conflicting evidence. The model chooses this based on the current task; a past role arrangement is not a mandatory template.

For such work, `configure_team(reviewRequired=true)` declares a peer-review obligation. Submit a concrete version with `submit_team_proposal`, assigning only affected reviewers. Each reviewer reads it with `inspect_team_proposal`, then records acceptance or a specific requested change with `review_team_proposal`. The author either answers using `respond_team_review` or revises the proposal. An answer awaits reassessment; a revision invalidates old acceptance. No minimum message count, fixed professional roles, all-to-all discussion or majority vote is required.

The team panel shows proposal version, author, reviewers and whether review, response or reassessment is pending. The lead cannot close declared review work without a proposal or with open reviews. Members may finish their own turn; the lead can continue the same member for follow-up. Notifications identify pending delivery and do not claim that recipients read them.

Structured contributions share the existing member discussion budget; each proposal allows at most six versions. The coordinator can explicitly retain an unresolved disagreement or withdraw a proposal with its impact recorded. Both remain delivery warnings, never successful review. Reading receipts prove access to a version, not comprehension; peer acceptance is not factual truth, independent evidence or artifact verification. File changes still require the existing verification path.

No dependency or launcher change is required. Existing teams default to no declared review requirement. Restart the service when ready to load this update; an already-running service is not upgraded automatically.

Research proposals may link a scoped research case: reviewers compare a specific alternative and discriminating observation, with its decision impact. The linked research revision must remain current. See [long-range reading and research budgets](LOCAL-RAG.md#long-range-reading-and-bounded-hypothesis-comparison).

## Quick model and subagent API selection

Click the model chip beside the composer. **Main chat** searches saved connection names/model IDs and switches without losing history; reasoning resets to Auto. **Subagents** selects a default connection (or follows the main chat), plus optional other connections the agent may choose. Main/default connections remain available. Save subagent settings explicitly; save errors remain visible. A settings shortcut manages API URLs, credentials and new profiles. These are model API connections, not external agent runtimes such as Claude Code. Local endpoints without keys remain selectable.

Settings apply to this conversation and future spawns/continuations. Existing running members are not switched. New and continued subagents can specify `profileId` only from the permitted configured connections; missing/removed/disallowed choices fail before execution without silent fallback. Omission uses the current subagent default, including on continuation. Tool permissions, scope and resource limits remain unchanged. Switching providers sends the relevant conversation/delegated context to the selected endpoint and can change costs, context and vision support. Config changes are locked during active runs; the composer also prevents sending while saving a selection. No database migration, new dependency or launcher change is needed; restart to load this UI/backend update.

The message composer grows with typed, wrapped or restored draft content, up to 320 px or 40% of the visible viewport. Longer drafts scroll inside the input; clearing shrinks it. Resizing the window and returning from preview recalculate the height. Enter/Shift+Enter, IME and attachment paste behavior are unchanged.

Long pasted-text attachments use a bounded Markdown heading or opening line as the filename, sanitized locally. This is a display label, not a generated summary; attachment IDs distinguish repeated names.

Subagent selection in Auto now explicitly considers bounded independent source investigations and verification before serial research. Runtime and plan inspection expose delegation blockers, remaining task-tree execution budget and independent ready tasks based on declared dependencies/resources. This is advisory, not automatic keyword-based spawning or evidence of faster/better results. Simple lookups stay local; source overlap is not independent corroboration. Configured model allowlists remain enforced.

### Durable follow-up and model wake-up

Background work includes editable cards for Continue later, Review after completion, and Monitor. Choose the conversation, local first-run time, repeat interval, notification policy, optional command dependency, maximum total launches and cutoff time. Completion review requires a linked command. The service dispatches a model turn without a new user message; it must stay running on an awake computer. Notifications are in-app, not email or guaranteed OS push.

The always-discoverable schedule_followup/inspect_schedules tools let agents check existing schedules and request approval for future model work; pause_scheduled_followup stops future launches in the same conversation. Active runs are not cancelled by pausing or launch limits. Use meaningful notifications to suppress unchanged reports; complete stops repeat runs only after the scheduled turn succeeds. A launch limit is not acceptance. Permissions are inherited; failures and unknown effects do not silently replay. No launcher change is required.

For review-before-production workflows, bind the generation command then inspect actual outputs with relevant skills and image/document tools before launching dependent work. Technical file checks cannot establish visual/semantic quality. Model review is fallible; preserve findings and unresolved items. External queues need a bounded periodic check; a completed enqueue script is not proof its external job finished.

Scheduled tasks are also available in the source conversation, with the same editable cards and scoped run results as Background work. The chat panel refreshes without navigating away; new-chat run results link back to their execution conversation. Automatic launches are labelled “Scheduled task”, not “You”. They do not consume unsent attachments or supply new user statements to automatic memory learning. Model input still uses the normal task execution channel, with persisted trigger provenance; this is not simulated keyboard input.
Unsent text and interactive results stay in the browser draft; scheduled triggers neither submit nor clear that draft.

Conversation follow-ups use compact two-line cards by default. Pause and run navigation stay inline; Manage opens full prompts, history and settings.

## Conversation workbench

Completed runs with an explicit final answer collapse intermediate progress and tool records into expandable summaries. User steering, files, approval requests, incomplete output and tool failures remain visible. Interrupted/failed runs do not masquerade as completed deliveries. Expanded details mount on demand; counters describe the currently loaded history, and older messages remain paginated.

Attachment cards offer **Open** in a side panel plus the original download. Markdown supports preview/source, code and structured text use escaped text, PDFs use the browser PDF viewer, and images/audio/video use existing authenticated endpoints. Text previews are bounded to 256 KiB and label truncation; Office/binary formats without a renderer retain download fallback. This is a viewer, not an Office editor. HTML/SVG attachments are shown as source, never executed in the main origin. Workspace Files retains authorized directory checks and adds Markdown preview.

**Operations** shows real frames returned by approved browser/computer MCP calls, adapter and capture time, and up to 50 recent operations from loaded history. It follows the latest frame unless a historical frame is selected. It is not live video, an embedded OS, a VM, or a manual remote-control channel. Host desktop actions still affect the real host; approval and foreground checks are unchanged. No adapter or screenshot means no frame. Captures are authenticated conversation attachments and deleted with conversation artifacts; they may contain sensitive screen contents. Frame-persistence failure does not replay an already executed operation. No new dependency or first-start step is required; restart the updated Agent to activate routes and UI.

Process summaries are grouped by run, not by adjacent event batches. Internal bookkeeping, file receipts and user steering do not split one run into repeated disclosures. All intermediate assistant replies remain readable on expansion; user messages and the final answer stay outside. Counts refer to loaded events, not all-time totals.

Inside expanded process history, assistant progress remains visible while consecutive tool records share a collapsed Activity group. Opening Activity reveals bounded summaries; individual records expose complete details. Long tool payloads cannot enlarge the flex layout beyond the conversation viewport.

The single run control toggles process segments **in their original timeline positions**. Expansion restores assistant progress → user follow-up → subsequent actions/replies. When collapsed, loaded user messages from that run are grouped in send order immediately after its initial request, before the history control and final answer. This presentation never changes stored event order or groups messages across runs.

During preview, a read-only poll every two seconds reports the shared voice service device (GPU/CPU), device selection or unavailable telemetry, with its selection/fallback reason. This is service-level telemetry, not per-request attribution. Idle responses discard the previous device; polling stops after preview and never starts synthesis.

Read-aloud regressions use independent synthetic WAV fixtures to check text forwarding, audio bytes/order, duplicate rejection and cancellation. Failure/cancellation stops this request’s scheduled sources; GPU-to-CPU retry removes un-emitted failed-attempt chunks. These checks establish transport/playback isolation, not linguistic correctness or absence of reference-text repetition by a model. No character voice is used in these tests.

## Mermaid previews

Mermaid fences support native flowcharts, sequence/class/entity/state diagrams, mindmaps, Gantt and pie charts. A serialized renderer prevents global configuration races. SVG text labels avoid HTML-label loss when displayed as images; previews follow the application theme.

Controls offer 50%–200% zoom, flowchart direction/spacing, content/window fit and SVG download. Source/copy always preserves the original. Only after parsing fails, a bounded copy-transport repair handles trailing backslashes, escaped angle brackets and leading whitespace entities, with a visible notice. It never invents nodes or edges. Parse errors expose their message, subsequent streamed source retries, and failures do not block other diagrams. Strict security and size/edge limits remain enforced.

Real-browser regression covers eight diagram families, Chinese multiline flowcharts, concurrent rendering, error recovery, zoom, source switching and download links.

## 2026-10-26: long tasks, attachments and recovery

Pending attachments use one horizontally scrollable, keyboard-focusable row rather than growing the composer. Opening and removal remain available.

`maxChildren` now counts active descendants across the run tree, not historical executions. Completed, failed and interrupted children release slots; queued, approval-waiting and child-waiting runs still occupy them. The new default is 0 (unlimited); explicit existing settings are retained. Model concurrency is separately controlled by `maxParallelRuns`. Continuations retain member history and get an independent step counter, without a cumulative continuation quota. Depth, permissions and unresolved-effect checks remain enforced.

Team discussions accept `maxMessages=0` (the new-team default). Explicit finite limits remain supported and can be changed by the coordinator without erasing history. Existing progress detection warns about unchanged tool trajectories and interrupts persistent repetition. Three identical continuations of the same member in one tree ending in the same failure trigger a one-minute cooldown, rather than consuming a lifetime execution budget. These signals are observations, not correctness verdicts.

### Long and overnight tasks

Choose **Settings → Execution and permissions → Extended model retries**. The default covers scheduled runs, runs with eight successful model steps, and runs with progress after 15 minutes. You can select all runs or keep retries within the original step timeout.

After ordinary retries are exhausted, eligible temporary failures can retry after 30, 90, 180 and 300 seconds. There are at most four extra attempts in a 30-minute extension per step and eight per run. The conversation shows the reason and next attempt time. Retries can incur additional charges. All existing step, time, request and cost limits apply. Stop cancels the wait. Keep the computer awake and the service running. Restarting the service interrupts ordinary runs.

Scheduled tasks wait for current work receipts before repairing missing reports. Eligible recurring batches with only local inspection can retry once within the approved schedule. Previous submissions, uncertain outcomes, pending approvals and manual stops prevent blind replay. An empty automatic review can use its existing correction allowance within the same timeout. Approval and verification requirements remain in effect.

Failed scheduled runs clear active pointers, retain the last-run link and stay paused. Legacy stale pointers are repaired without relaunching or duplicate notifications. Remote chat interruption notices are readable, and partial replies are not passed off as completed answers.

Integration includes `feat/mcp-connections`, its newer context guidance/problem framing, HTTP MCP, OAuth and durable remote tasks. The older standalone framing branch does not overwrite the newer optional workflow. Remote task recovery queries the original task without replaying the tool call.

The bound controller may send `/continue` privately, or `/amadeus /continue` using the configured group prefix, to continue the latest interrupted task on that route. Requests are durably queued and deduplicated, and revalidate the sender, latest run and unresolved effects before dispatch. Local draft attachments are excluded. This cannot cross conversations or re-enable paused schedules; unknown effects require inspection. Other members are unaffected by the failing member’s cooldown.

### Workspace refresh performance

The shell state omits per-run model-input diagnostic samples and provider fingerprints; detailed inspection and stored history remain intact. State requests revalidate using ETags with no-store and a page-memory-only cache, separated by shell/full view and reset on session changes. Unchanged refreshes return no body; unchanged UI sections retain their references. This applies equally to local chats, projects and connected chats without altering permissions, memory scope or model input.

## Standalone desktop window (phase one)

### Standalone upgrades and recovery

Finish tasks, quit Amadeus from the tray and run the x64 installer under the original Windows account in the same dedicated application directory. The application reuses its original data and credentials automatically. A fresh install with no data skips backup. If the app or service is busy, paths conflict, storage is insufficient or verification fails, setup stops before removing the previous program. Resolve the issue and retry. Keep projects and external skill sources at their original locations outside the installation directory. Setup can remove files stored inside that directory.

Starting with the 0.1.5 installer, setup saves a separate snapshot under `%LOCALAPPDATA%\Amadeus\Backups`. Open **File → Upgrade backups** to find it. Each snapshot includes a consistent SQLite copy, settings, attachments, managed skills and personal Dot preferences. Service locks, runtime logs, external projects and external skill source folders are excluded. Backups stay local and may contain private data. Archive or remove older snapshots when no longer needed. If you customize the data directory, give setup and the app the same environment variables.

For recovery only, quit Amadeus completely. Rename the existing directory to keep an intact copy, then copy the chosen backup's `agent` folder into the original location. Avoid mixing files from different databases and their journals. See the snapshot's `README.txt` for the original path and `manifest.json` for file hashes. Windows-protected credentials require the original machine and user account.

### Building a standalone installer

`pnpm package:desktop` increments the highest patch version from the source and local installer records. It updates `package.json` after verification and retains previous installers. Use `pnpm package:desktop --current` to reproduce the source version or `pnpm package:desktop --version 0.1.5` to specify a release. Repeated versions go into separate subdirectories. Find the installer at `release/Amadeus-Setup-<version>-x64.exe` with a SHA-256 sidecar. Use the same Node installation as the native dependencies. The installer bundles Electron and Node.js. Optional Python services, model weights and external tools remain separate. These installers are unsigned and automatic updates are disabled. The manual Windows desktop installer workflow reproduces the checked-in version and tests installation, repair and uninstall.

The startup screen appears before backend initialization and shows animated orbits, actual elapsed time and service/interface loading stages. After 20 seconds it explains that it is still waiting; startup failures show an error. Reduced-motion preferences disable the animation. No simulated completion percentage is shown.

The desktop window uses a draggable title bar with native window controls, neutral light/dark surfaces, a compact sidebar, and a narrower reading/composer column. Ctrl+K opens and focuses chat search even when the sidebar is collapsed; Ctrl+Shift+O starts a new chat. Font scaling, permissions, attention requests and background work remain accessible. Desktop styles are scoped to the isolated shell; browser clients keep their existing layout.

From the development checkout run `pnpm install`, `pnpm build`, then `pnpm desktop`, or use the root `Start-Amadeus-Desktop.cmd` on Windows. Electron owns the window; a standalone Node 24+ runtime selected by the launcher owns the Agent backend. Automatic updating and automatic data migration are not enabled.

Closing the window hides it to the tray and preserves local tasks, MCP following and the service. Double-click the tray or launch again to reveal the same window. Only the menu/tray Quit action requests graceful backend shutdown. Existing interruption and MCP recovery semantics apply; local commands do not necessarily survive quitting, and OS termination is not a graceful exit. The window connects only to the owned child's dynamically assigned loopback address, never an unidentified service on port 8810. Single-instance handling plus the existing data-directory lock prevents duplicate backends; crashes do not silently replay tasks.

The default database lives in `agent` under Electron's user-data directory; use Open data directory in the menu to locate it. `AMADEUS_DESKTOP_USER_DATA` isolates shell state for development/testing. `AGENTDEMO_DATA_DIR` explicitly selects existing data, after stopping any web service owning it. No original `.data` is copied or deleted. Optional Python RAG/voice services are not automatically started in this phase; configured, running services remain usable. Standalone Node preserves existing native-module and subprocess execution.

After building, `pnpm test:desktop` launches isolated Electron, Node and a local MCP fixture to verify task completion while hidden, reopening, duplicate launches, renderer isolation and service exit. Windows CI runs this check; process lifecycle tests run on both platforms. External page links require confirmation before opening in the default browser. The renderer has no Node integration or generic OS command bridge.
