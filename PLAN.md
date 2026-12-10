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
- (done 2026-12-09) Search: Media Manager → Search through Radarr/Sonarr (replaced the old Movies app, deleted 2026-12-09).
- (done 2026-12-09) Downloads: tab + nav entry in Media cleanup; qBittorrent progress/speed/ETA, import state from Radarr/Sonarr queue + history, pause/resume/remove, alerts.
- (done 2026-12-09) Hosted apps: sites from nginx + manual URLs, status/latency/TLS expiry/uptime dashboard, alerts. Processes tab added the same day at the owner's request: PM2/Docker/systemd list + start/stop/restart (root on host, audit log).

## Future modules


## Phase: native install, no Docker (planned 2026-12-10, not started)

Goal: `curl -fsSL https://raw.githubusercontent.com/Yousuf-Basir/admin-hub/main/install.sh | sudo bash`
installs and starts the hub on Linux or macOS without Docker or a VM; the hub talks to the system directly.

Design
- Layout: code `/opt/admin-hub/releases/<version>` (+ `current` symlink), third-party binaries
  `/opt/admin-hub/vendor/<name>-<version>`, config `/etc/admin-hub/hub.env`, data and secrets `/var/lib/admin-hub/{data,secrets}`
  (macOS: same paths under `/usr/local`/`/Library/Application Support` as decided in M1), logs to journald / `/var/log/admin-hub`.
- Vendor binaries pinned with SHA-256 in `vendor.json`: Node.js (LTS), Grafana, Prometheus, Node Exporter, Pocket ID (optional).
  All exist for linux-amd64/arm64 and darwin-amd64/arm64 (checked 2026-12-10).
- One supervisor, `hubd` (Node, no dependencies), started by one systemd unit (Linux) or one LaunchDaemon (macOS). It runs
  init, then starts every component and module as a child process, restarts crashed ones with backoff, and stops them in
  order. Each child runs as its own user where possible (privilege drop from root): Grafana/Prometheus/Pocket ID/Vault as
  `adminhub`, Media cleanup as the media owner, Hosted apps/Disk usage/Disk cleanup/Backup as root (they act on the whole system).
- Everything listens on 127.0.0.1 with ports from `hub.env` (defaults 3040-3047, 9090, 9100, 1411; installer picks free ones).
  Init renders plugin routes (`http://127.0.0.1:<port>/api`), Prometheus targets and Grafana config from module.json + hub.env.
- Module contract: module.json gains `port`, `runAs` (root | hub | media), `command`; per-module compose.yaml removed.
- Direct host access: Hosted apps runs pm2/systemctl/launchctl/ss/lsof directly (no nsenter; macOS: launchd + brew services),
  Disk usage runs du directly, Disk cleanup with `HOST_EXEC=local` (already supported), Node Exporter native, Backup reads data/secrets in place.
- `admin-hub` CLI: status, logs, restart, update (download release, verify checksum, switch `current`, restart; keep one previous
  release for rollback), uninstall (keeps data unless --purge), backup/restore, passkey link, show admin password location.
- Releases: GitHub Actions builds a tarball per tag with checksums; install.sh installs the latest release (or --version).
- Installer: detects OS/arch/init system, checks curl/tar/shasum, creates the `adminhub` user, downloads + verifies, writes
  hub.env from flags (`--url https://admin.example.com`, `--modules`, `--media-dir`, `--sso`), installs the service, waits for
  health, prints the URL and next steps. Re-running it upgrades; it never overwrites data or secrets.
- HTTPS stays outside the hub (nginx, Caddy or a Cloudflare tunnel), with examples printed by the installer.

Milestones (each tested before the next)
1. Native runtime: hubd, paths, init rendering, modules read paths/ports from env; run side by side on this server in a test
   prefix with other ports; all existing tests plus supervisor tests.
2. Direct host access: Hosted apps without nsenter (Linux + macOS launchd), Disk usage, Media cleanup as media owner, Backup and
   restore.mjs with the new layout.
3. Installer, CLI and release workflow; install/upgrade/uninstall tested on a throwaway Linux machine and on the Mac mini.
4. Move this server from Docker to native: backup, stop the Docker stack (kept for rollback), restore into the native layout,
   same ports so nginx is unchanged, verify every page, SSO, alerts and the 04:00 backup; remove the Docker stack after a week.
5. Docs: README (install, update, uninstall, macOS, ports, security model), AGENTS.md.

Trade-offs
- No container isolation: separate users, root only for modules that act on the system, every action audited, Admin-only proxy.
- Supported first: Linux with systemd (Debian/Ubuntu/Fedora/RHEL/Arch, x86_64/arm64) and macOS 13+; not Alpine (musl) or BSD.
- Lighter: no VM on macOS (Colima took 8 GB), no image layers; Grafana remains the largest process (~200-300 MB).

Decisions needed from the owner: repository public (raw install URL needs it, after a secret scan of the history), Docker
support dropped entirely, system-wide install with sudo, Linux+macOS scope first.

## Future work

- **Vault for agents on another computer** (e.g. Claude Code on the Windows laptop): today the MCP is a local
  process that opens the database file, so only agents on this server can use it. Add a network MCP endpoint in the
  vault module (Streamable HTTP over HTTPS at the hub's domain, per-agent access tokens created and revoked on the
  Vault page, agent name taken from the token for the audit log, rate limits), plus README setup for remote clients.
