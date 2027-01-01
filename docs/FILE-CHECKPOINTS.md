# File checkpoints

[English](FILE-CHECKPOINTS.md) · [简体中文](FILE-CHECKPOINTS.zh-CN.md)

## Restore a change

1. In a local desktop or web conversation, wait until the project is idle. Save your own edits and pause other programs that write these files.
2. Expand **File changes** in the relevant turn and open **Turn checkpoint**. Select files or use **Choose hunks** to pick individual line changes. Line numbers refer to the current file. A hunk selection replaces a whole-file selection.
3. Select **Preview undo** and inspect the current-to-restored diff. A file created by the turn will be removed if selected. A deleted file can be recreated only if its parent directory still exists.
4. Select **Confirm selected undo** within two minutes. This applies immediately. Each confirmation is single use and bound to the conversation, turn, permissions, current file versions and selected changes. Refresh if the preview expires.

The checkpoint is taken at the first eligible write to each file in the turn. Later verified writes to the same path are folded together. If you undo only some hunks, you can review the remaining changes again.

## What is covered

- Successful `write_file`, `edit_file`, `apply_patch` writes and confirmed merges from isolated Swarm members. Private child copies have no restore button. Unattributed shell observations and older events without verified provenance remain display only.
- Exact UTF-8 contents up to 256,000 bytes per file. Hidden entries, dependencies, build directories, selected key formats, binary content and links are excluded. Merges are also limited to 80 captured files, 2 MB before and 4 MB combined. The restore view accepts up to 4,096 verified records per turn and 20 files or 2 MB of combined text per preview. Large or complex changes can require whole-file selection.
- Contents and digests use the existing local change history. Checkpoints do not capture permissions, timestamps, directories or Git state. They do not undo external effects, roll back conversation messages, or reset task completion. Recheck any dependent deliverables.

## Conflicts and recovery

The server reads the whole turn independently of the currently visible page. It checks workspace identity, current access, deny rules, recorded version continuity and file bytes before applying. Active runs or unresolved effects in overlapping workspaces block a restore. A changed file requires manual reconciliation. There is no force option and no model-facing restore tool.

Confirmation preflights all files, then publishes one at a time with another last-moment check. A batch is not an atomic filesystem transaction. If a conflict, crash or lost response interrupts it, inspect the files and refresh the checkpoint. Previously verified restores remain recorded in **File changes**. There is no automatic retry, even in continuous mode. Normal filesystem race limitations still apply, particularly if another process replaces a directory between checks and publication.
