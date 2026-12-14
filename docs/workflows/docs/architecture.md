# Architecture (proposed, not decided)

Nothing here is approved. It follows the hub's fixed rules (Node standard library, no build step, 127.0.0.1 behind
Grafana's Admin-only proxy, Linux and macOS) and lists the choices still open.

## Components

```text
 chat apps ──> Connector adapters ──> Event log ──> Router ──> Inbox / Workspace queue
                                          │                          │
 Grafana pages <── service API <──────────┤                    Workflow engine
 (Admin proxy)                            │                    (steps, gates, retries)
                                          │                          │
 Vault module (secrets) <── adapters      │            ┌─────────────┼──────────────┐
                                          │       Worker runners   Tracker sync   Report sender
                                          │       (AI or human)    (GitHub, Sheets) (Signal, ...)
                                          └──── Prometheus metrics / alerts
```

- **Service** (`modules/workflows/service`): HTTP API for the pages, the workflow engine, a scheduler, adapters.
- **Plugin** (`modules/workflows/plugin`): Grafana pages listed in the concept.
- **Storage:** SQLite in `data/workflows/` (Node's built-in `node:sqlite`, as the Vault module uses), or JSON files
  for the MVP. Open: §9.
- **Event log:** append-only table; every ingest, routing decision, step result, approval and outgoing message.
  Pages and metrics read from it.

## Interfaces

Each adapter is a small JS file with one contract, so new platforms do not change the engine.

- **Source connector:** `listChats()`, `poll(since)` or `subscribe()`, `fetchAttachment(id)`; capabilities object.
- **Report connector:** `send(target, text, {mentions, attachments})`, returns a delivery receipt.
- **Tracker:** `describeFields()`, `create(task)`, `update(link, fields)`, `comment(link, text)`, `read(link)`.
- **Worker runtime:** `run(step, context) → {status, summary, artifacts, log, cost}`; runtimes: manual (human),
  Hermes, Claude Code, Codex.
- **AI helper:** classify relevance, extract tasks, draft text, propose configuration. Any OpenAI-compatible endpoint
  (as the Vault's AI formatting) or an agent runtime.

## Data model

- **Connector:** id, kind, account label, Vault entry reference, capabilities, health.
- **Chat:** connector, external id, name, kind (group or direct), last seen.
- **Workspace:** name, folder, repositories, docs paths, profile (generated, editable), policies.
- **Binding:** chat ↔ workspace, scope (dedicated or filtered), optional hints (keywords, people), active flag.
- **Message:** chat, external id, sender, time, text, attachment refs, routing result (workspace, confidence, by AI or
  person).
- **Task (canonical):** id (workspace ID format), workspace, project, title, description, priority, status,
  dependencies, source messages, links to issue / Project item / Sheet row, assignee.
- **Workflow:** trigger, ordered steps, gates, worker per step, report target, template.
- **Run → Step:** state, worker, inputs, outputs, artifacts, logs, cost, start/end, approval.
- **Approval:** what, proposed payload, decision, by whom, when.
- **Tracker mapping:** per workspace and tracker, field and status mapping.

## Signal integration

`signal-cli` allows one receiver per account. Options: read from an existing Signal archive that a receiver keeps
up to date, or own the receiver in this module. Sending goes through the same `signal-cli` account. Open: §9.

## Running workers

Coding workers need write access to workspace folders, git credentials and possibly cloud CLIs. The hub runs each
module as a fixed account (`hub`, `own`, `media`, `root`). Options: run the module as root (like Hosted apps), or
keep the service unprivileged and hand jobs to a separate runner account that owns the workspaces. Open: §9.

## Editor

A no-build Grafana plugin rules out bundling React Flow-style libraries. Options: a step list editor first (ordered
steps with forms), a small hand-written SVG node view later, or a vendored prebuilt editor file. Open: §9.

## Security

- Secrets only in the Vault module, referenced by entry; never stored in workflow config or logs.
- Message text is passed to AI as data, delimited, with instructions that it cannot issue commands.
- Allowlisted chats, repositories, folders and actions per workspace.
- Outgoing messages and production changes gated by approval unless the owner enables auto mode.
- Audit log with the Grafana user for every manual action.
