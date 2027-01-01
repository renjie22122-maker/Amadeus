# Defensive research lab

[English](DEFENSIVE-LAB.md) | [简体中文](DEFENSIVE-LAB.zh-CN.md)

In a local project chat, type `/lab` followed by a space. Choose an action to fill in a draft. Send one request at a time and review its one-time approval on this computer. Declining or cancelling ends the check. Lab requests do not schedule follow-ups, trigger automatic retries or reuse approvals. Ordinary unattended work keeps its existing settings.

## One-time offline MCP checks

- `/lab mcp sample` checks the Docker setup and a built-in synthetic inventory.
- `/lab mcp inventory @0/lab-inventory.json` checks a redacted inventory in the first project folder. In a multi-folder project, choose the folder number and optional subdirectory, for example `@1/reviews/lab-inventory.json`.
- Both commands use a local handler without calling the conversation model. Approval covers a single input, image and check program. The local transcript stores the request and summary. Keep paths and commands free of secrets.
- Natural-language `/lab` requests can also ask for a container self-check, a synthetic example or a check of an explicitly named package.json or tsconfig.json. Those requests use the conversation model. Do not paste sensitive information.

### Inventory file

Use a regular, unlinked file containing strict UTF-8 JSON up to 128 KiB. Replace names and addresses with aliases. Omit account names, actual credentials, raw evidence and free text.

```json
{
  "assets": [{ "id": "A1", "ownerAssigned": true, "inScope": true, "reviewed": false }],
  "findings": [
    { "id": "F1", "asset": "A1", "severity": "medium", "state": "fixed", "verified": false }
  ],
  "evidence": [{ "finding": "F1", "redacted": true, "integrityChecked": true }],
  "credentials": [{ "asset": "A1", "storage": "vault", "rotated": true }]
}
```

All four arrays are required. Asset IDs range from A1 to A999999 and finding IDs from F1 to F999999. IDs must be unique within each group and references must resolve.

| Field                 | Values or limits               |
| --------------------- | ------------------------------ |
| assets                | 1 to 500                       |
| findings and evidence | Up to 1,000 each               |
| credentials           | Up to 500 storage declarations |
| severity              | low, medium, high, critical    |
| state                 | open, fixed, accepted          |
| storage               | vault, plaintext, unknown      |

The report describes the supplied declarations. For example, verified records the operator’s statement that a fix was rechecked. The lab does not contact assets, test real passwords or certify fixes.

## Workspaces

Choose **Lab workspace** after typing `/lab` and a space in a local project chat. Select an operation and fill in the form. Workspace commands run locally without a conversation model call. Only use aliases and non-sensitive paths.

For a first run, check the environment, create an empty inventory and add a finding. Send each line separately.

```text
/lab workspace status
/lab workspace create W1
/lab workspace asset W1 A1 yes yes no service
/lab workspace finding W1 F1 A1 medium open no config
/lab workspace report W1
/lab workspace export W1 md
```

To start from the example inventory instead, submit `/lab workspace import W2 @0/lab-inventory.json`. Importing again creates a new version from the entire inventory and retains earlier versions. The lab does not automatically migrate data from older tools. Scores help prioritize follow-up work and cannot establish acceptance.

### Permissions and retention

In **Settings → MCP → Lab workspace permission limit**, choose disabled, read only, read and modify, or read, modify and export. By default, all three levels require individual local confirmation. Automatic approval, saved grants, schedules, mobile devices, child agents and ordinary MCP calls cannot authorize workspace actions. Disabling workspaces leaves the one-time MCP checks, other connections and unattended work unchanged.

- Each workspace belongs to a project and a conversation. W1 in another conversation has separate data. A dedicated table in the local Amadeus database retains versions. Include the database in backups. Archiving preserves data. Physically deleting the conversation or project record removes its versions. The table has no separate encryption, so keep secrets out.
- Each project conversation supports up to 32 workspaces, 1,024 versions and 32 MiB in total. Each workspace supports 256 versions and 12 MiB. Each version can hold 128 KiB. Every modification, including archive and restore, uses a version. Export JSON before reaching the limits.
- Approval binds the operation, input and version. Changed inputs, failed isolation checks, inconsistent aggregate results or incomplete cleanup prevent a new version from being saved. Empty inventories and environment checks use the isolation probe. Non-empty inventories also use the offline MCP worker and compare the returned statistics with local counts.
- Click the report link in the original local conversation within five minutes. Each link works once and expires on a new workspace version or service restart. The server checks current permissions again at download time. Downloads contain pseudonymous details. Store them accordingly. To import an exported JSON file, place it in the project and name it `lab-inventory.json`. Markdown and CSV are for review.

### Quick reference

Prefix each example below with `/lab workspace `. Workspace IDs range from W1 to W9999. Boolean choices use yes and no.

| Example                                                     | Purpose                                                                                                         |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `status`, `list`, `show W1`                                 | Check isolation and permissions, list workspaces in this chat or view a summary                                 |
| `create W1`, `import W1 @0/lab-inventory.json`              | Create an empty workspace or import a complete inventory                                                        |
| `asset W1 A1 yes yes no service`                            | Record the assigned owner flag, scope flag, review flag and optional kind                                       |
| `finding W1 F1 A1 high open no config`                      | Record an asset reference, severity, state, verification flag and optional category                             |
| `update W1 F1 fixed yes`                                    | Change the declared state and verification flag                                                                 |
| `attest W1 F1 yes no`                                       | Append redaction and integrity flags without raw evidence                                                       |
| `credential W1 A1 vault yes`                                | Record storage and rotation flags. If an import has multiple entries for one asset, update through a new import |
| `link W1 A1 A2 depends-on`, `graph W1`                      | Register a relationship or view the relationship table and diagram                                              |
| `assets W1`, `findings W1`, `evidence W1`, `credentials W1` | Browse 20 rows per page. These views and graph accept optional IDs and page numbers, e.g. `findings W1 F1 1`    |
| `score W1`, `report W1`, `export W1 md`                     | View priorities, read the summary with the first page of findings or export full results as md, csv or json     |
| `timeline W1`, `compare W1 1 3`, `rollback W1 1`            | Inspect history, compare two versions or copy an earlier version into a new one                                 |
| `archive W1`, `restore W1`                                  | Archive or restore a workspace. Restore it before operations other than viewing its history                     |

Optional asset kinds include service, library, device, application and other. Optional finding categories include config, dependency, identity, data, process and other. An optional links array accepts up to 500 records, for example `[{"from":"A1","to":"A2","kind":"related"}]`. Endpoints must be distinct existing assets. The related relationship is undirected. The depends-on and contains relationships are directed. Duplicates are rejected.

## Execution boundary

The local broker validates the inventory and references, then removes identifiers. The temporary container receives only the fixed program and boolean flags. It runs as a non-root user without external networking, with dropped capabilities, a read-only root and temporary working storage. It mounts neither the project nor the DSH database. An isolation check must pass before the container starts the single-use stdio MCP worker.

Use a local Docker engine with the `node:24-bookworm-slim` image already installed. The application does not pull images or fall back to running host commands. Checks depend on the trusted local engine, image and application files. The self-check cannot establish the safety of arbitrary third-party programs.

Legacy lab-only servers remain quarantined. Ordinary tool discovery, resources, prompts, OAuth and background recovery exclude them. The built-in checks do not load external scripts. These controls apply to the Amadeus MCP interface. They do not change operating system permissions for independent applications.
