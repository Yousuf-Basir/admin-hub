# Plan

## Done (2026-12-20)
- Count remote hardlinks once in Media Manager using server allocation metadata.
- Show weekly AI resets as countdowns instead of ambiguous weekdays.

## Done (2026-12-08)

1. System monitoring: Grafana, Prometheus, Node Exporter; passkey sign-in (Pocket ID).
2. Media cleanup page (replaced and deleted the old Disk Manager).
3. Vault page + Hermes MCP + AI note formatting; eNote data imported.
4. Packaging: one modular Compose project with init, bridge network, module template; settings pages for
   Disk usage (categories, colours, folders, scan interval, network gauge, additional filesystem rings) and Media cleanup (folders, app keys).

## Next

- (done 2026-12-08) eNote deleted: PM2, nginx, DNS, all four folders, Hermes trusted dir; skills now point to the Vault.
- (built 2026-12-09) Backup module: encrypted daily backup to Google Drive at 04:00 Asia/Dhaka, keep 2. Connected and verified with a real restore check.
- (done) Media cleanup + Disk usage settings links on the home dashboard.
- (done 2026-12-09) Search: Media Manager → Search through Radarr/Sonarr (replaced the old Movies app, deleted 2026-12-09).
- (done 2026-12-09) Downloads: tab + nav entry in Media cleanup; qBittorrent progress/speed/ETA, import state from Radarr/Sonarr queue + history, pause/resume/remove, alerts.
- (done 2026-12-09) Hosted apps: sites from nginx + manual URLs, status/latency/TLS expiry/uptime dashboard, alerts. Processes tab added the same day at the owner's request: PM2/Docker/systemd list + start/stop/restart (root on host, audit log).

## Future modules

- **Workflows** (planned 2026-12-14, paused the same day by the owner, no code): chat requests → tracked tasks → AI or manual work in a
  workspace → tracker sync → report. Design in `docs/workflows/`.


## Phase: native install, no Docker (planned 2026-12-10; done 2026-12-11)

Goal: `curl -fsSL https://raw.githubusercontent.com/Yousuf-Basir/admin-hub/main/install.sh | sudo bash`
installs and starts the hub on Linux or macOS without Docker or a VM; the hub talks to the system directly.

Design
- Layout: code `/opt/admin-hub/releases/<version>` (+ `current` symlink), third-party binaries
  `/opt/admin-hub/vendor/<name>-<version>`, config `/etc/admin-hub/hub.env`, data and secrets `/var/lib/admin-hub/{data,secrets}`
  (`HUB_STATE`). Same paths on macOS (/opt, /etc and /var are writable there). Logs: journald / `/var/log/admin-hub`.
- Vendor binaries pinned with SHA-256 in `core/vendor/vendor.lock`, fetched by `core/vendor/fetch.sh`: Node.js 24 LTS,
  Grafana, Prometheus, Node Exporter, Pocket ID.
  All exist for linux-amd64/arm64 and darwin-amd64/arm64 (checked 2026-12-10).
- One supervisor, `hubd` (Node, no dependencies), started by one systemd unit (Linux) or one LaunchDaemon (macOS). It runs
  init, then starts every component and module as a child process, restarts crashed ones with backoff, and stops them in
  order. Each child runs as its own user (privilege drop from root): Grafana/Prometheus/Node Exporter as `adminhub`, Vault as
  `adminhub-vault` and Pocket ID as `adminhub-pocket-id` (Grafana cannot read their keys), Media cleanup as the media owner,
  Hosted apps/Disk usage/Disk cleanup/Backup as root (they act on the whole system). Module tokens: owner = module, group
  `adminhub` (Grafana) 0440.
- Everything listens on 127.0.0.1 with ports from `hub.env` (defaults 3040-3047, 9090, 9100, 1411; installer picks free ones).
  Plugin routes are `{{ .JsonData.serviceUrl }}/api`; init provisions serviceUrl + token per app, Prometheus targets and
  Grafana config (secrets as `$__file{}` in grafana.ini) from module.json + hub.env.
- Module contract: module.json has `port`, `runAs` (root | hub | own | media), `command`, `env` with placeholders
  (templates/module/README.md); per-module compose.yaml removed.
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
1. (done 2026-12-11) Native runtime: hubd (`core/hubd`), init rendering, module.json env; ran side by side on this server
   (prefix /var/tmp/hubtest, ports 13040+, HOST_CONTROL=off): 10 processes as the right accounts, all on 127.0.0.1, every
   Prometheus target up, all 6 pages through the proxy at desktop + 390 px with no console errors, crash restart, control
   socket, leftover cleanup after `kill -9 hubd`. Tests: hubd 13 + modules 77.
   Findings: Grafana `*__FILE` env only works in its Docker image (now `$__file{}` in grafana.ini); Grafana's signed
   built-in plugins list their `.map` files (fetch.sh removes only unsigned maps, 1.2 GB unpacked); Pocket ID opens a second
   port (ACTORS_PORT, bound to 127.0.0.1); init re-owns files in component folders (needed for the Docker move).
2. (done 2026-12-11, macOS parts unit-tested only until M3) Direct host access, no nsenter anywhere:
   - Hosted apps: PM2 per account with a running daemon (`.pm2/pm2.pid` in /root, /home/*, /var/root, /Users/*; run as that
     user, ids `user:pm_id` except root's), Docker socket found automatically (Docker Engine/Desktop, Colima; `DOCKER_SOCKET`),
     systemd (Linux), launchd (macOS: /Library/LaunchDaemons + each user's LaunchAgents incl. brew services; start = bootstrap
     or kickstart, stop = bootout, restart = kickstart -k; com.apple.* and the hub's own job protected), port owners via
     ss + /proc (Linux) or lsof + ps (macOS). Own service protected: `admin-hub.service` / `com.admin-hub.hubd`.
     Projects tab: Linux and macOS (macOS since 1.0.3: BSD du/find, ps + lsof, launchd jobs); protects install root,
     state and vendor folders.
   - Disk cleanup: runs directly; every rule on both systems except journal and apt (Linux only) since 1.0.3.
   - Disk usage: du on / directly; BSD du on macOS; macOS defaults (Applications, Homebrew, en0).
   - Backup: archives `HUB_STATE` data/ + secrets/ and hub.env (as etc/hub.env); restore.mjs `--state/--env/--force`,
     writes hub.env only if missing, rejects unsafe paths, refuses an existing vault; old Docker backups restore the same way.
   Live on this server (test prefix, HOST_CONTROL=on): process list 14 PM2 / 23 Docker / 8 systemd; stop/start/restart of a
   throwaway PM2 app and systemd unit through the Grafana proxy, audit lines, refusals; 21 of 24 sites mapped to their
   process (3 static); Projects 32; Disk cleanup preview of all rules; backup of the live test state restored elsewhere
   (3 DBs integrity ok, owners kept). Tests: hubd 13, backup 4, disk-cleanup 18, disk-usage 5, hosted-apps 18,
   media-cleanup 28, vault 8.
3. (done 2026-12-11) `install.sh` (bash 3.2; accounts via useradd / dscl; systemd unit or LaunchDaemon + newsyslog; hub.env
   with free ports; health = every process running and listening; crash loop -> rollback in ~30 s), `admin-hub` command
   (status, logs, start/stop/restart [name], selftest, update, rollback, password, sso, passkey-link, proxy, backup,
   restore, uninstall), `scripts/release.sh`, CI (tests on Linux + macOS; install/sso/update/backup/restore/uninstall
   on ubuntu x86 + arm and macOS; release on tags). Verified on Ubuntu 24.04 + Fedora 45 containers and the Mac mini
   (macOS 26 arm64: launchd, BSD du, per-user PM2, passkey sign-in), Mac mini left clean afterwards.
   Found and fixed on the way: macOS /var symlink broke Media cleanup's guard; launchd refuses an immediate reload
   after unload; Grafana's 13 bundled data source backends used ~360 MB (now off except Prometheus: Mac total
   1.27 -> 0.91 GB); Pocket ID consent page (client now skips consent).
4. (done 2026-12-11) Moved the owner's server from Docker to native v1.0.0 (installed with the public `curl | sudo bash`):
   fresh Drive backup first, Docker stack stopped, data/secrets copied (init re-owned Docker uids), media app addresses
   switched to 127.0.0.1 ports, `admin-hub sso` moved the Pocket ID callback to the new public address; selftest, all
   pages in a browser, OIDC sign-in through the public URLs, Drive backup, alerts clear. The old checkout's data folder
   and the hub's Docker images are the fallback for a week.
5. (done 2026-12-11) Docs: README (install, command, layout, accounts, modules, macOS), AGENTS.md, module template.

Trade-offs
- No container isolation: separate users, root only for modules that act on the system, every action audited, Admin-only proxy.
- Supported first: Linux with systemd (Debian/Ubuntu/Fedora/RHEL/Arch, x86_64/arm64) and macOS 13+; not Alpine (musl) or BSD.
- Lighter: no VM on macOS (Colima took 8 GB), no image layers. Measured on this server: ~1 GB RSS for all 10 processes,
  Grafana ~370 MB of it; vendor folder ~1.8 GB on disk (Grafana 1.2 GB).

Owner decisions (2026-12-11): repository public (history rewritten without machine notes), Docker support
dropped entirely, system-wide install with sudo, Linux (systemd) + macOS 13+ first.

## Future work

- **Vault for agents on another computer** (e.g. Claude Code on the Windows laptop): today the MCP is a local
  process that opens the database file, so only agents on this server can use it. Add a network MCP endpoint in the
  vault module (Streamable HTTP over HTTPS at the hub's domain, per-agent access tokens created and revoked on the
  Vault page, agent name taken from the token for the audit log, rate limits), plus README setup for remote clients.
