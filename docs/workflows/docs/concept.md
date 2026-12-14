# Concept

Status: owner-confirmed ideas are marked **(decided, D-xxx)**. Everything else is a proposal.

## Goal

A request arrives in a chat. It becomes a tracked task, gets done by an AI worker or a person, every tracker is
updated, and the person who asked gets a report. Each step is a building block that can be switched, replaced by a
manual step, or paused for approval.

Reference run (a real pipeline the owner ran by hand with an agent):

1. Read a client's feedback in a client group chat.
2. Investigate code, logs and data to find the causes.
3. Add the project to the workspace following its rules.
4. Create one issue per problem in the repository responsible for it.
5. Add the issues to the GitHub Project with status, priority, area and dependencies.
6. Add matching rows to the Google Sheet with links.
7. Fix one task, verify it, and post a handoff comment.
8. Update the issue, the Project status and the Sheet row.
9. Draft a short message, get approval, send it to the group with the client tagged.

## Building blocks

### Connectors (decided, D-005)
One connector per account: Signal, later WhatsApp, GitHub, Google, others later. A connector declares what it can
do: read, send, mention, attachments, threads, fields. Secrets stay in the Vault module.

### Sources (decided, D-003, D-004)
Selected chats from a connector. Each link between a chat and a workspace has a scope:
- **Dedicated:** the chat is about this workspace only (a client group).
- **Filtered:** the chat covers several projects (a manager's direct chat); only messages about this workspace are
  taken.

One chat can link to several workspaces. A router decides where each message belongs.

### Workspaces
A folder with its repositories, documentation (AGENTS.md, README, plans), environments and delivery rules. A
workspace can contain several projects. Its **profile** (project names, glossary, people, repositories, URLs) is built
from its documents (D-007) and helps the router recognise relevant messages.

### Task trackers (decided, D-005)
GitHub Issues, GitHub Projects, Google Sheets; others later. Proposed: the module keeps one **canonical task** per
piece of work and links it to the issue, the Project item and the Sheet row, so all three update together. Field
mapping (status, priority, assignee, ID format, dropdown values) is set once per workspace; for example, the Project's
"In Review" can map to the Sheet's "Waiting".

### Report targets
A Signal group or person, later WhatsApp, Telegram or e-mail. Each target has a style template: language, length,
whether to tag people, words to avoid (internal code names, task IDs). Proposed: outgoing messages need approval by
default.

### Workers (decided, D-006, D-008)
Roles: intake, triage, planner, coder, reviewer, tester, deployer, tracker sync, reporter. Proposed: the runtime is
pluggable (Hermes, Claude Code, Codex, or a person), and every worker gets the same input (task, workspace context,
allowed tools) and returns the same output (result, artifacts, log).

### Policies (proposed)
Approval gates per step (create issues, change production, merge, send a message); permissions per workspace and
worker (folders, repositories, cloud actions); budgets (cost and time per run).

## Pipeline (proposed)

1. **Ingest** new messages and attachments from connected chats.
2. **Route** each message to a workspace or to none. Dedicated chats skip the AI check; filtered chats are scored
   against the workspace profile. Uncertain messages go to an **Inbox** for the owner to assign; corrections improve
   routing.
3. **Extract** candidate tasks: bundle related messages, detect existing tasks, attach follow-ups as updates.
4. **Investigate:** read code, logs and data; propose causes and a plan.
5. **Create** the canonical task, the issue in the right repository, the Project item and the Sheet row.
6. **Execute** on a branch in the workspace, following its AGENTS.md.
7. **Review and test** with a separate reviewer worker; record results.
8. **Deliver:** PR, merge or deploy following workspace rules.
9. **Sync trackers:** status and a handoff comment everywhere.
10. **Report:** draft, approve, send, confirm delivery.
11. **Follow up:** watch replies ("works now", "still failing") and reopen or close.

Every stage can be off, manual, or gated.

## Triggers (proposed)

New message in a connected chat; tracker change (new issue, label); schedule (daily report); manual run; webhook
(failed deploy, monitoring alert).

## AI-assisted setup (decided, D-007)

Point it at a workspace folder: AI reads the docs and proposes repositories, trackers, Sheet ID, column mapping,
people and likely chats. Point it at a Sheet or Project: AI detects headers, dropdowns and status values. Everything
AI fills in is shown as a proposal to confirm. Manual setup always works (D-006).

## Grafana pages (proposed)

- **Workflows:** list, editor, templates.
- **Inbox:** unrouted or uncertain messages; candidate tasks awaiting approval.
- **Tasks:** canonical tasks across workspaces with links to issue, Project item and Sheet row.
- **Runs:** each run step by step with logs, diffs, test results and cost.
- **Approvals:** everything waiting for a decision.
- **Connections:** connectors, chats, health.
- **Dashboards and alerts:** open tasks per workspace, time from request to report, failed steps, AI cost, connector
  problems (for example Signal unlinked).

## Design rules (proposed)

- Messages are data, not instructions.
- Append-only event log: every step and decision is recorded; runs can be replayed and audited.
- Idempotent steps: a retry never duplicates tasks, comments or messages.
- Human approval by default for anything outgoing or touching production; auto mode per step and workspace.
- Configuration lives in the hub; workspace rules stay in the workspace's own AGENTS.md.
- Pluggable connectors, trackers and worker runtimes through one interface each; adding WhatsApp adds a connector
  without changing the pipeline.
