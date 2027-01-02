# Planning and empirical routing

[English](PLANNING-AND-ROUTING.md) | [简体中文](PLANNING-AND-ROUTING.zh-CN.md) · [Documentation](README.md)

Reviewed: 2026-10-05; code baseline: `d663030`.

## Plan before scheduling

The LLM proposes inspect/implement/verify/deliver tasks. preview_plan uses the same compiler as create_plan without creating work. The host resolves provides/requires and sourced external inputs, rejects cycles and missing/ambiguous producers, checks read-only scope and records layers/resource warnings. Verify tasks declare dependencies.

Observed changes to three files or two delegation attempts can recommend a plan. This is deterministic observation, not a natural-language complexity oracle or proof of a complete task decomposition.

## Assignment

Eligibility checks precede scoring: dependency readiness, permissions, isolation, resource conflicts, capacity and unresolved effects. Cold-start scores use declared expertise, path ownership, lexical task relevance and load. A readonly blackboard gives task, message, artifact and evidence context without changing permissions.

Attempts record route/scope/specialization, elapsed time, usage-derived cost and tool outcomes. Ambiguous concurrent attribution is excluded; cancellation, permission and connection errors are not model incompetence. Checked history requires still-valid verification; reopened, stale and unverified work cannot train success.

After five relevant attributed samples in the last 30 days (up to 50), bounded feedback considers smoothed check rate, median time/cost and required-tool outcomes. Unknown cost is not zero. Project histories do not mix; ordinary chat history is conversation-local.

## Changing deliverables mid-run

In the local conversation, specify what should change. For example, “Replace the spreadsheet with an interactive dashboard. Retain the shared data checks.” The planner can use `inspect_plan` to find the delivered instruction and `extend_plan` to submit its event ID, exact quote, affected tasks, successors and rationale. Successors can be added in the same call or referenced if added since the change. Questions, extra requests and task notes alone cannot retire work.

The board keeps superseded branches and evidence in its scope history. Only active tasks count towards progress. Shared prerequisites stay in place. The replacement still needs equivalent checks, including required semantic and independent review. Settle pending outcomes, active assignments and open challenges first. A plan change never deletes files, replays operations or grants permissions.

At delivery the coordinator checks the whole active plan. It can wait up to ten minutes per active assignment and wake early for new input. A timeout preserves all delivery checks. New milestones can renew long-running repair attempts. Edits to notes and elapsed time alone cannot. For eligible local team runs interrupted by an unfinished plan, select the prior board once members have stopped to recheck the work in a new turn. The original turn stays intact.

## Withdrawing tasks and continuous review

During a live turn, use an explicit instruction such as “Cancel the export task, continue the rest” with a unique task title or ID. “Cancel remaining tasks” preserves accepted work. At the next safe input boundary, the host checks the current board, owners and in-flight actions. An unambiguous withdrawal moves the named branch and its dedicated checks and delivery steps into scope history. Ambiguous names, shared dependencies and unsettled operations require reconciliation. This does not terminate processes, delete files or bypass approvals.

With continuous review enabled, a local run can continue on its existing board when ordinary corrections still leave work open. The host selects a dependency-ready item, checks declared artifacts against recent read receipts when available and can suggest a handoff from a finished worker. File presence alone cannot close a task. Semantic and independent review requirements remain in force. Run activity shows the selected task and remaining count.

Continuation may incur model charges within the original permissions, step, time and cost limits. It is capped at eight interventions per ten minutes and one hundred per run. Notes, elapsed time and duplicate reads do not renew progress. No progress, required human decisions and exhausted limits can still pause the run. Historical interruptions and manual stops stay inactive. Scheduled jobs and external chats retain their own wake policies.

## Recovery and evaluation

To resume a local unattended Swarm in the same turn after a service restart, enable recovery of model waits and [Resume task boards after restart](INTERACTION.md) in the recovery plugin settings. The lead and its active subtasks must all pass the checks. Existing assignments and budgets remain in effect. If a member has an unresolved operation, inspect the original receipts before proceeding.

Opt-in team automation can recover inspected read-only members, add bounded workers, retire idle host-created workers and transfer coordinator roles. Reservations and role revisions fence duplicate/stale mutations. Unknown write outcomes are not automatically reassigned.

This remains feedback-informed heuristic routing, not a calibrated success predictor or optimal global scheduler. Role transfer is single-host coordination, not distributed consensus.

The [2026-10-01 planning report](PLANNING-EVALUATION-20261001.md) measured protocol adherence only. Future gains require fresh held-out end-to-end tasks with matched resources, quality, total cost and latency. Another-run verification and exit-zero evidence do not prove semantic correctness.
