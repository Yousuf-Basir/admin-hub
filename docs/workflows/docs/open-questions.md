# Open questions

Answers become decision rows in [../AGENTS.md](../AGENTS.md) §3.

## Routing and tasks
- **Q1. Dedicated chats:** should every message become a candidate task, or should AI still skip casual chat
  (greetings, thanks, scheduling)?
- **Q2. Filtered chats:** when a message is unclear, Inbox for manual assignment, or a best guess with a "check"
  flag?
- **Q3. Task creation:** must every task be approved by the owner before it is created in the trackers, or can some
  workspaces create tasks automatically?
- **Q4. Source of truth:** when GitHub and the Sheet disagree, which wins? Should changes made directly in GitHub or
  the Sheet flow back into the module?

## Workers and permissions
- **Q5. Autonomy:** which steps may ever run without approval (code on a branch, merge to a stage branch, deploy,
  cloud permission changes, sending messages)?
- **Q6. Worker runtimes:** which agents first (Hermes, Claude Code, Codex), and on this server only or also on other
  machines (for example the Windows laptop)?
- **Q7. Privileges:** may the module run as root (like Hosted apps), or should coding run under a separate account
  that owns the workspaces?

## Platforms
- **Q8. Signal:** reuse the existing Signal archive and receiver, or should the module own the receiver?
- **Q9. WhatsApp:** official Business API (costs, templates, no personal groups) or an unofficial client (ban risk)?
  Which account: personal or a separate business number?
- **Q10. Report targets:** reply only in the chat where a request came from, or also to other targets (manager's
  chat, a progress group, e-mail)?

## Product
- **Q11. Editor:** is a step-list editor acceptable first, with the visual node editor later?
- **Q12. Users:** only the owner, or will team members use it (roles, separate approvals)?
- **Q13. Public module:** ship it in the public hub for anyone, or keep it private to this installation?
- **Q14. MVP pilot:** which workspace and which chats for the first real test, after synthetic tests? (Record the
  answer in the private ops repo, not here.)
