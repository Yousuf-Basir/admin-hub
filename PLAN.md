# Plan

## Done (2026-12-08)

1. System monitoring: Grafana, Prometheus, Node Exporter; passkey sign-in (Pocket ID).
2. Media cleanup page (replaced and deleted the old Disk Manager).
3. Vault page + Hermes MCP + AI note formatting; eNote data imported.
4. Packaging: one modular Compose project with init, bridge network, module template; settings pages for
   Disk usage (categories, colours, folders, scan interval, network gauge) and Media cleanup (folders, app keys).

## Next

- (done 2026-12-08) eNote deleted: PM2, nginx, DNS, all four folders, Hermes trusted dir; skills now point to the Vault.
- (built 2026-12-09) Backup module: encrypted daily backup to Google Drive at 04:00 Asia/Dhaka, keep 2. Connected and verified with a real restore check.
- (done) Media cleanup + Disk usage settings links on the home dashboard.
- (done 2026-12-09) Search: Media Manager → Search through Radarr/Sonarr (replaces the old Movies app; delete it after the owner has tried Search).
- (done 2026-12-09) Downloads: tab + nav entry in Media cleanup; qBittorrent progress/speed/ETA, import state from Radarr/Sonarr queue + history, pause/resume/remove, alerts.
- (done 2026-12-09) Hosted apps: sites from nginx + manual URLs, status/latency/TLS expiry/uptime dashboard, alerts. Processes tab added the same day at the owner's request: PM2/Docker/systemd list + start/stop/restart (root on host, audit log).

## Future modules


## Future work

- **Vault for agents on another computer** (e.g. Claude Code on the Windows laptop): today the MCP is a local
  process that opens the database file, so only agents on this server can use it. Add a network MCP endpoint in the
  vault module (Streamable HTTP over HTTPS at the hub's domain, per-agent access tokens created and revoked on the
  Vault page, agent name taken from the token for the audit log, rate limits), plus README setup for remote clients.
