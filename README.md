# Admin hub

Self-hosted admin home for one machine: Grafana with system monitoring plus small app pages (modules) —
Vault, Backup, Disk usage, Disk cleanup, Hosted apps and a Media Manager. It installs natively (no Docker, no VM)
on Linux with systemd and on macOS 13+, as one background service.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/Yousuf-Basir/admin-hub/main/install.sh | sudo bash
```

Options go after `bash -s --`:

```sh
curl -fsSL https://raw.githubusercontent.com/Yousuf-Basir/admin-hub/main/install.sh \
  | sudo bash -s -- --url https://admin.example.com --id-url https://id.example.com --modules vault,backup,disk-usage
```

| Option | Meaning |
| --- | --- |
| `--url URL` | Public address of the hub (behind your HTTPS reverse proxy); default `http://localhost:3040/` |
| `--id-url URL` | Public address of Pocket ID for passkey sign-in (starts Pocket ID) |
| `--modules a,b` | Run only these modules (default: all) |
| `--media-dir DIR` | Folder with downloads + library for the Media Manager |
| `--nginx-dir DIR` | nginx config for Hosted apps (found automatically: `/etc/nginx`, Homebrew's nginx) |
| `--host-control on\|docker\|off` | What Hosted apps and Disk cleanup may do on this machine (default `on`) |
| `--version X` | Install release `vX` instead of the newest |

The installer checks the system (Linux with systemd: Ubuntu, Debian, Fedora, RHEL, Arch…; macOS 13+; x86_64 or
arm64), downloads the release and the pinned Node.js, Grafana, Prometheus, Node Exporter and Pocket ID
(`core/vendor/vendor.lock`, every file checked against its SHA-256), creates three system accounts, writes
`/etc/admin-hub/hub.env` on the first install (picking free ports), installs the service and the `admin-hub`
command, starts everything and waits until it is healthy. Running it again updates; data and secrets are never
overwritten; a release that does not come up healthy is switched back automatically.

Then open the address it prints and sign in as `admin` (`sudo admin-hub password`). For HTTPS, put a reverse proxy
in front: `sudo admin-hub proxy nginx admin.example.com --id id.example.com --passkey-only` prints a ready nginx
config (`caddy` works too), or point a Cloudflare tunnel at `http://127.0.0.1:3040`.

### Passkey sign-in

```sh
sudo bash install.sh --url https://admin.example.com --id-url https://id.example.com   # or: curl … | sudo bash -s -- …
sudo admin-hub sso --user yourname --email you@example.com
```

`sso` creates the Pocket ID client for Grafana (PKCE, no consent screen, only the group `grafana-admins`), the group,
the client secret and, with `--user`, an admin in that group; it turns sign-in on and prints a one-time link to
register a passkey. If a Grafana user with the same name exists (e.g. `--user admin`), passkey sign-in opens that user.
Run it again after changing `--url` (it updates the callback address). New device:
`sudo admin-hub passkey-link yourname`. The `admin` password keeps working on the machine itself; with
`--passkey-only` the nginx config refuses password sign-in from the internet.

## The `admin-hub` command

```
admin-hub status                     what runs, as whom, on which port
admin-hub logs [name] [-f] [-n N]    all logs, or one process (grafana, vault, …)
admin-hub start|stop|restart [name]  the whole hub or one process
admin-hub selftest                   sign in locally, call every page, check every metrics target
admin-hub update [--version X]       newest (or given) release; switches back if it fails
admin-hub rollback                   previous release
admin-hub password                   local admin password
admin-hub sso [--user N --email E]   passkey sign-in setup
admin-hub passkey-link <user>        one-time Pocket ID sign-in link
admin-hub proxy nginx|caddy <domain> [--id <domain>] [--passkey-only]
admin-hub backup [--file F]          back up to Google Drive now, or to an encrypted local file
admin-hub restore <file> [--force]   restore a backup (stops, restores, starts)
admin-hub uninstall [--purge] [--yes]
```

Settings live in `/etc/admin-hub/hub.env` (every key with its default: `core/hub.env.example`); apply with
`sudo admin-hub restart`. Logs: journald (`journalctl -u admin-hub`) on Linux, `/var/log/admin-hub/hub.log`
(rotated by newsyslog) on macOS.

## How it runs

```
/opt/admin-hub/releases/<v>/   code (current + previous release); /opt/admin-hub/current -> releases/<v>
/opt/admin-hub/vendor/         Node.js, Grafana, Prometheus, Node Exporter, Pocket ID (pinned versions)
/etc/admin-hub/hub.env         settings
/var/lib/admin-hub/data/       Grafana, Prometheus, Pocket ID and one folder per module
/var/lib/admin-hub/secrets/    generated passwords, keys and module tokens
```

One service (`admin-hub.service` / LaunchDaemon `com.admin-hub.hubd`) runs **hubd**, a small Node supervisor
(`core/hubd`). On every start it runs init (creates missing secrets and folders, gives each folder to the account
that uses it, generates Grafana and Prometheus config for the modules present), then starts every process, restarts
crashed ones with backoff and stops them in order (modules first). Everything listens on 127.0.0.1 only.

| Process | Account | Default port |
| --- | --- | --- |
| Grafana, Prometheus, Node Exporter | `adminhub` | 3040, 9090, 9100 |
| Pocket ID (optional) | `adminhub-pocket-id` | 1411 (+1414 internal) |
| Vault | `adminhub-vault` | 3043 |
| Media Manager | owner of `MEDIA_DIR` (else `adminhub`) | 3041 |
| Disk usage, Disk cleanup, Hosted apps, Backup | root (they act on the whole machine) | 3044, 3047, 3046, 3045 |

Each page is a no-build Grafana app plugin; Grafana forwards its requests (Admin users only) to the module's service
on loopback and adds the module's token (`secrets/modules/<id>.token`, readable by the module and Grafana only).
Grafana's bundled data sources other than Prometheus are switched off (they would each run a backend process);
keep more with `GRAFANA_KEEP_PLUGINS`. Memory: about 0.9–1 GB for everything, Grafana the largest.

Security model: no container walls, so separate accounts instead; root only for the modules that manage the machine,
which run fixed commands with argument lists (no shell with user input), refuse protected paths and services
(including the hub's own), and log every action with the Grafana user.

## Modules

| Module | Page | What it does |
| --- | --- | --- |
| `backup` | Backup | Encrypted daily backup of data, secrets and hub.env to your Google Drive (`drive.file` scope), keeps the newest N |
| `hosted-apps` | Hosted apps | Sites from nginx (plus manual URLs): up/down, response time, TLS expiry, uptime, serving process; PM2 / Docker / systemd (Linux) / launchd (macOS) with start/stop/restart; Projects |
| `disk-cleanup` | Disk cleanup | Scheduled, previewed cleanup rules (Docker images/cache/volumes, tool caches and old versions, logs, old files, inactive `node_modules`) |
| `disk-usage` | Disk usage | Disk chart categories, additional filesystem rings, scheduled `du` scans, generates the home dashboard |
| `media-cleanup` | Media Manager | Search and download through Radarr/Sonarr, downloads view, delete titles across qBittorrent, Radarr, Sonarr, Jellyfin, Seerr and disk |
| `vault` | Vault | Encrypted credential store; optional AI formatting of pasted notes; MCP server for AI agents |

- Add a module: copy `templates/module` to `modules/<id>` and follow its README (module.json: port, account, env).
- After editing a page's `module.js`, bump `info.version` in its `plugin.json`, then `sudo admin-hub restart grafana`.
- Tests: `sudo scripts/test.sh` (Node 24; temporary folders only). CI runs them on Linux and macOS and installs,
  updates, backs up/restores and uninstalls the hub on clean Ubuntu (x86 + arm) and macOS machines.
- Release: push a tag `vX.Y.Z`; CI builds `admin-hub-X.Y.Z.tar.gz` + `SHA256SUMS` (`scripts/release.sh`).

### Media Manager

Settings: the folders that hold media (only files inside them can be deleted), the path the media apps use for the
same folder (e.g. `/data` inside their containers), and each app's address and key (empty = not used), e.g.
`http://127.0.0.1:7878` for Radarr. Runs as the owner of `MEDIA_DIR` (default `/srv/media-data`; `--media-dir`).
Linux SSHFS: optional `/run/admin-hub-media/allocation.json` with `{root,created,rows}` (resolved local root, epoch milliseconds, rows of `[relativePath,size,mtimeSeconds,dev,ino,nlink,blocks512]`) corrects hardlink accounting. Refresh within two minutes; unmatched files use local stats.

Every deletion and download is logged to `data/media-cleanup/deletions.jsonl` and triggers a Disk usage rescan.

### AI usage limits

Select tools under **Disk usage → AI usage limits**. The home dashboard shows one circular meter per selected tool: color is used quota, pale gray is remaining. Weekly resets count down in days and hours, then hours and minutes. Hover for the exact reset in Bangladesh time. The service polls every five minutes without submitting inference prompts. Missing, expired or stale quota is not estimated. For plans known not to have a 5-hour window, set `"sessionLimit": false` on that source to omit the unavailable 5-hour ring and label; a real 5-hour reading still displays if the plan changes.

Register sources in the root-owned `secrets/ai-quota-sources.json` under the hub state directory, mode `0600`, then restart `disk-usage`. Use absolute paths, and only executables and directories trusted by the account running the module:

```json
{
  "codex": { "type": "codex", "label": "Codex", "bin": "/path/to/codex", "home": "/path/to/cli-home" },
  "claude": { "type": "claude", "label": "Claude Code", "bin": "/path/to/claude", "home": "/path/to/cli-home", "cwd": "/path/to/empty-trusted-directory", "tmux": "/path/to/tmux" },
  "other": { "type": "file", "label": "Other tool", "file": "/path/to/quota-snapshot.json" },
  "openrouter": { "type": "openrouter", "label": "OpenRouter", "vaultEntry": "00000000-0000-0000-0000-000000000000", "vaultField": "API key" }
}
```

Codex uses its app-server quota RPC. Claude uses its signed-in CLI’s `/usage` screen in an empty, explicitly trusted workspace. That screen may omit an individual window, and future CLI versions can change its format. For a different tool, arrange for its own collector to atomically write a regular JSON file with `at` (Unix milliseconds) and `windows.session` and/or `windows.weekly`, each with `remaining` (percent) and optional `reset` (Unix seconds). No provider credentials go in the file or Grafana.

OpenRouter requires the local Vault module and an existing key in the specified entry and field. The collector calls `GET /api/v1/key` and `GET /api/v1/credits` without making model requests. The ring shows the per-key budget; the separate Account credits row shows the account’s total, used, and remaining USD credits if the connected credential can read the credits endpoint. Otherwise the row says Balance unavailable and key-budget reporting continues. An uncapped key shows its total spend without a per-key remaining amount.

### Additional disks on the home chart

The local root disk stays on the outer ring. **Disk usage → Additional disks** adds up to four thinner inner rings, each showing used and available space for one filesystem. No extra panels are created.

A host operator first registers approved sources in the root-owned `secrets/disk-sources.json` under the hub state directory (mode `0600`), for example:

```json
{
  "data-volume": { "mount": "/mnt/data" },
  "remote-root": { "host": "storage-ssh-alias", "mount": "/" }
}
```

Use exact mountpoints. Remote sources require an existing key-only OpenSSH alias and trusted host key for the account running the Disk usage module (root on native installs). The collector runs read-only `df` over SSH; no remote exporter or public metrics port is needed. Restart `disk-usage` after changing the approved file, then select the sources and save in Grafana. Unreachable or unmounted filesystems are shown without a current reading.

**Search** (Radarr/Sonarr lookup; changes nothing): **Download best <profile>**, **Choose a release** (every release
with Radarr/Sonarr's rejection reasons, one marked Recommended: 1080p > 720p > 2160p, no remux/disc images, at least
~10 MB per minute, most seeders); series: pick seasons, episodes or a season release. Titles are added to
Radarr/Sonarr unmonitored when you open their releases.

**Downloads**: qBittorrent progress, speed, ETA, seeds/peers every 3 s; import state from Radarr/Sonarr (Imported,
Importing, Waiting, blocked with reason, failed, not from Radarr/Sonarr); pause/resume/remove. Alerts: stalled 6 h,
qBittorrent error 15 min, finished but not imported 2 h.

### Hosted apps

**Sites.** Reads `server_name` and `proxy_pass` from `NGINX_DIR` (`sites-enabled/`, `conf.d/*.conf`; re-read every
check) and checks each site (interval on the page, default 60 s). Up = any answer below HTTP 500. Each site shows what
serves it: the PM2 app, container, systemd service or launchd job listening on its `proxy_pass` port, "nothing
listening", or static files. Rename sites, turn checks off, add URLs that are not in nginx.

**Processes.** PM2 apps (every account running a PM2 daemon; run as that account), Docker containers (Docker Engine,
Docker Desktop or Colima socket, or `DOCKER_SOCKET`), systemd services (unit files in `/etc/systemd/system` plus failed
units) on Linux, launchd jobs on macOS (`/Library/LaunchDaemons` and each user's `~/Library/LaunchAgents`, including
`brew services`; start = load, stop = unload, restart = kickstart). Every action, including refused ones, goes to
`data/hosted-apps/actions.jsonl`. ssh/docker/containerd/systemd-* services, `com.apple.*` jobs and the hub itself
cannot be stopped. `HOST_CONTROL=docker` lists containers only, `off` turns this off.

**Projects**. Folders under the project folders (default `/root/projects`, `/projects` on Linux; each user's
`Projects`, `Developer`, `Code`, … folder on macOS; editable on the page) with package.json,
pyproject.toml, a compose file, go.mod, … or git. Shows size, installed packages/builds, what runs it, nginx sites in
front of it and git state. **Stop** (PM2 stop + save, systemd `disable --now` or launchd unload, containers stopped,
other processes SIGTERM), **Keep only code** (also removes it from PM2 and deletes `node_modules`, `.venv`, `.next`, caches) and
**Delete…** (type the name; archives what exists only here to `data/hosted-apps/archive/`, removes processes, ticked
nginx sites — `nginx -t` must pass or everything is put back — then the folder). The hub's own folders cannot be
touched. Alerts: site down 5 min, certificate < 14 days, process failed 5 min.

### Disk cleanup

Rules with fixed behaviour; the page sets limits and which run on the schedule (daily or weekly, default 03:00 in
`HUB_TIMEZONE` or the machine's zone). Each rule shows what it would free and the exact items, and has Run now.
Linux and macOS (the system journal and apt rules are Linux-only).

| Rule | Deletes |
| --- | --- |
| Unused Docker images | Images no container uses, older than N days; untagged one name at a time, never forced |
| Docker build cache | Build cache unused for N days |
| Unused anonymous Docker volumes | Random-named volumes no container uses, older than N days |
| Unused named Docker volumes | Manual only: ticked named volumes no container uses |
| Old Codex releases / Hermes tool versions / Claude Code versions | Versions the current one no longer points to |
| uv / npm / bun cache | Pruned or cleared over the limit |
| Saved browser profiles: cache | Chrome `Cache`, `Code Cache`, `GPUCache` over the limit, skipped while the browser runs |
| PM2 logs, system journal, apt downloads | Emptied / vacuumed / `apt-get clean` |
| Old files | Entries matching a pattern, unchanged for N days, in one folder |
| Inactive node_modules / Next.js builds | Manual only: projects with no change for N days and nothing running |

Safety: deletes go through one function that only accepts a path strictly inside the rule's folder, resolves
symlinks first and uses `rm --one-file-system`; rule folders cannot be system folders, project code, media,
`/var/lib`, `~/.ssh` or agent memories. Anything a running process uses is skipped. Runs are logged to
`data/disk-cleanup/runs.jsonl`. Alert: last run had errors.

### Backup

Backup page: paste a Google OAuth client (Web application; redirect URI shown on the page,
`<GRAFANA_ROOT_URL>api/plugin-proxy/yousufbasir-backup-app/api/oauth/callback`), set a passphrase (keep a copy
elsewhere), Connect Google Drive, choose time, time zone and how many to keep. Each `.ahb` file holds `data/`,
`secrets/` and `hub.env` (SQLite copied consistently; not Prometheus history or the Backup module's own Google
connection), as tar.gz encrypted with scrypt + AES-256-GCM. Old backups are deleted only after a new one is uploaded
and its checksum matches. `sudo admin-hub backup` runs one now; `--file F` writes a local encrypted copy.

**Restore** (new machine, or after a disaster): install the hub, download the newest `admin-hub-backup-<date>.ahb`
from the Drive folder "Admin hub backups", then `sudo admin-hub restore admin-hub-backup-<date>.ahb` (asks for the
passphrase; `--force` replaces an existing vault). The backup's hub.env is used only if the machine has none. Sign in
as before; reconnect Google Drive on the Backup page. Backups made by the earlier Docker version restore the same way.
File format: `AHB1` · scrypt salt (16 bytes, N=2^15 r=8 p=1) · AES-256-GCM IV (12) · tag (16) · ciphertext;
`modules/backup/service/restore.mjs` (or `decrypt()` in `lib/archive.js`) opens it.

### Vault

Encrypted SQLite store `data/vault/vault.sqlite`; values are AES-256-GCM per entry under `secrets/vault_key`, both
readable only by `adminhub-vault` (and root). AI formatting: `VAULT_AI_URL` / `VAULT_AI_MODEL` in hub.env and a bearer
token in `secrets/vault_ai_token` (OpenAI-compatible chat API; the pasted text is sent there).

AI agents on the same machine use the MCP server (`modules/vault/service/mcp.js`, Node 22.5+). Started as root it acts
as `adminhub-vault`; `--agent <name>` is the name in the Vault audit log:

```sh
hermes mcp add vault --command node --args /opt/admin-hub/current/modules/vault/service/mcp.js --agent hermes
claude mcp add vault --scope user -- node /opt/admin-hub/current/modules/vault/service/mcp.js --agent claude
codex mcp add vault -- node /opt/admin-hub/current/modules/vault/service/mcp.js --agent codex
```

Tools: search (metadata only), get, add, update, delete. Agents on other computers: see PLAN.md.

## macOS notes

Tested on macOS 26 (Apple Silicon) and in CI on GitHub's macOS runners. The service is a LaunchDaemon, so it starts at
boot without anyone logging in. Disk usage defaults to Applications and Homebrew categories and the `en0` network
interface (change on its Settings tab). Hosted apps shows launchd jobs and `brew services`; with Homebrew's nginx it
reads sites from its config; Projects maps launchd jobs (plist WorkingDirectory/ProgramArguments) to project folders.
Media Manager works with apps on the Mac or reachable over the network. For public access without nginx, a Cloudflare tunnel to
`http://127.0.0.1:3040` (and `:1411` for Pocket ID) works.
