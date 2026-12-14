# MVP plan (proposed, not decided)

Each milestone is tested before the next. Estimates come after the open questions are answered.

## M1: connections and Inbox
- Connections page: Signal connector (existing account), choose chats; GitHub and Google connectors through Vault
  references.
- Workspaces page: add a workspace folder; AI proposes a profile from its docs; the owner confirms.
- Bindings: chat ↔ workspace, dedicated or filtered.
- Inbox: new messages per bound chat, routing result, manual assign.
- **Done when:** a message in a dedicated chat lands in its workspace; a message in a filtered chat about another
  project does not; an uncertain one appears in the Inbox; nothing is sent anywhere.

## M2: tasks and tracker sync
- Candidate tasks extracted from messages; owner approves, edits or merges them.
- Approved task creates the issue in the chosen repository, the Project item with mapped fields, and the Sheet row.
- Status change on the Tasks page updates all three; drift between them is shown.
- **Done when:** one approved task appears consistently in all three trackers with links; a retry creates no
  duplicates; a status change propagates with the mapped values.

## M3: reports
- Draft a report from a task or run; style template per target; approve; send through Signal with mentions.
- **Done when:** a test message to a test chat arrives with the right mention, and the event log records the
  delivery receipt.

## M4: workers
- Run a step with a worker runtime (first: one agent runtime plus manual) in the workspace on a branch; separate
  reviewer step; test step; handoff comment and tracker update.
- Runs page with logs, artifacts and cost.
- **Done when:** a small synthetic task goes from Inbox to a reviewed branch, trackers show In Review, and a report
  draft waits for approval.

## Later
Visual editor and templates, WhatsApp connector, more trackers and report targets, follow-up detection, dashboards
and alerts, auto mode per step.

## Testing rules
Synthetic chats, a test repository, a test Project and a test Sheet. No real client chats or trackers until the owner
approves a pilot.
