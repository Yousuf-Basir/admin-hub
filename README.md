# Admin hub

Self-hosted admin home: Grafana with system monitoring plus self-built app pages (modules), packaged
as one Docker Compose project. `docker compose up -d` on a fresh machine gives Grafana, the home
dashboard, an empty Vault, Media cleanup, Disk usage and Backup, with all secrets created automatically.

## Quick start (any Linux machine with Docker)

```sh
git clone git@github.com:Yousuf-Basir/admin-hub.git && cd admin-hub
cp .env.example .env        # optional: domain, ports, media folder, sign-in
docker compose up -d
```

Open http://localhost:3040 and sign in as `admin` with the password in `secrets/grafana_admin_password`.
Then set up the modules from their pages (Backup, Media Manager → Settings, Disk usage).

## Layout

```
compose.yaml            includes core + each module
.env.example            every machine setting, all optional
compose.override.yaml   (not in git) machine-specific wiring, e.g. extra Docker networks
core/                   init (secrets + generated config), Grafana, Prometheus, Node Exporter, Pocket ID
modules/<id>/           module.json, compose.yaml, service/ (Node backend), plugin/ (Grafana page)
templates/module/       starting point for a new module (see its README)
data/  secrets/         created on first start, never in git
```

| Module | Page | Service | What it does |
| --- | --- | --- | --- |
| `backup` | Backup | `backup:3045` | Encrypted daily backup of `data/` + `secrets/` to your Google Drive (OAuth, `drive.file` scope), keeps the newest N, restore script |
| `hosted-apps` | Hosted apps | `hosted-apps:3046` | Sites from nginx (plus manual URLs): up/down, response time, TLS expiry, uptime, serving process; PM2/Docker/systemd list with start/stop/restart; Projects: stop, keep only code, or delete a project with its processes and nginx sites (root on host); dashboard `/d/hosted-apps` |
| `disk-cleanup` | Disk cleanup | `disk-cleanup:3047` | Scheduled, previewed cleanup rules: unused Docker images and build cache, old Codex releases and Hermes tool versions, uv/npm caches, PM2 logs, journal, apt downloads, old files in chosen folders, inactive `node_modules` (manual pick); History, alert on errors (root on host) |
| `disk-usage` | Disk usage | `disk-usage:3044` | Disk chart categories (name, colour, folders), scheduled `du` scans, generates the home dashboard |
| `media-cleanup` | Media cleanup | `media-cleanup:3041` | Find and delete titles across qBittorrent, Radarr, Sonarr, Jellyfin, Seerr and disk; Settings tab for folders and app keys |
| `vault` | Vault | `vault:3043` | Encrypted credential store; optional AI formatting of pasted notes; MCP server for Hermes |

How the pieces connect: each page is a no-build Grafana app plugin. Grafana passes the page's requests
to the module's service over the hub's Docker network (Admin users only) and adds the module's token from
`secrets/modules/<id>.token`. Services publish no ports. The `init` service runs before everything else:
it creates missing secrets and data folders and generates Grafana and Prometheus config for whatever is in
`modules/`. Grafana's own database is SQLite in `data/grafana/`.

## Modules

- Add a module: copy `templates/module` to `modules/<id>`, follow its README, add its compose file to
  `include:` in `compose.yaml`, then `docker compose up -d`.
- Remove a module: delete its `include:` line and its folder (its `data/<id>` stays until you delete it).
- After editing a page's `module.js`, bump `info.version` in its `plugin.json`, then `docker compose restart grafana`.
- Tests: `cd modules/<id>/service && node --test test/*.test.js` (Node 22.5+; temporary folders only).

## Search (Media Manager → Search)

Search movies and series (Radarr/Sonarr lookup: poster, year, overview, library status). Searching changes nothing.
Downloads go through Radarr/Sonarr, which send them to qBittorrent and import the result into the library
(Jellyfin): **Download best <profile>** (Radarr picks; profile set in Settings, default HD-1080p); **Choose a
release** (every release the indexers return, with Radarr/Sonarr's rejection reasons and one marked Recommended:
1080p > 720p > 2160p, no remux/disc images, at least ~10 MB per minute, most seeders); series: pick seasons and,
once the series is in Sonarr, single episodes; or pick a season release. A title is added to Radarr/Sonarr
unmonitored when you open its releases. Every download is recorded in `data/media-cleanup/deletions.jsonl`.

## Downloads (Media Manager → Downloads)

qBittorrent downloads with progress, speed, ETA, seeds/peers and totals, refreshed every 3 s; uses the
qBittorrent/Radarr/Sonarr connections from Media Manager → Settings. Downloading and importing are separate:
a finished download managed by Radarr/Sonarr (by its qBittorrent category) shows Imported, Importing, Waiting
to import, Import blocked (with Radarr/Sonarr's reason), Import failed or Not imported; other downloads show
"Not from Radarr/Sonarr". Pause/resume (qBittorrent 4 and 5), remove with or without its files (asks first;
recorded in `data/media-cleanup/deletions.jsonl`). Alerts: stalled 6 h, qBittorrent error 15 min, finished but
not imported 2 h.

## Hosted apps

**Sites.** Reads `server_name` and `proxy_pass` from `${NGINX_DIR:-/etc/nginx}` (`sites-enabled/`, `conf.d/*.conf`;
re-read every check) and checks each site from the hub (interval on the page, default 60 s). Up = any answer below
HTTP 500; down = no answer, timeout or 5xx. Each site shows what serves it: the PM2 app, container or systemd
service listening on its `proxy_pass` port, "nothing listening" (a stopped app), or static files. Rename sites,
turn checks off, add URLs that are not in nginx.

**Processes.** PM2 apps, Docker containers and systemd services (unit files in `/etc/systemd/system`, plus any
failed unit) with Start / Stop / Restart (Stop and Restart ask first). Every action, including refused ones, is
appended to `data/hosted-apps/actions.jsonl` with the Grafana user. The hub's own containers and
docker/containerd/ssh/systemd-* services cannot be stopped from here (restart is allowed).

**Everything is detected at run time**: no nginx → add URLs by hand; no PM2, Docker or systemd → that section is
not shown. This needs root on the host: the container runs `privileged` with `pid: host`, runs `pm2`,
`systemctl` and `ss` on the host via `nsenter`, and uses the Docker socket. Only fixed actions on listed processes
are possible (no shell). `HOST_CONTROL=off` in `.env` turns process view/control off (site checks only).
On macOS (Docker Desktop) Docker works; host PM2/launchd are outside Docker's VM and are not seen.

**Projects.** Folders under the project folders (button "Project folders"; default `/root/projects`, `/projects`) that
contain package.json, pyproject.toml, requirements.txt, a compose file, go.mod, … or git (top-most folder wins). Each shows
its size and installed packages/builds, what runs it (PM2 apps by working folder, systemd units by WorkingDirectory/
ExecStart, Compose containers by working_dir label, other processes whose working folder is inside, e.g. `uv run` or
`npm run dev`), nginx sites in front of it (proxy port owned by its process, or `root` inside it; name-only matches are
offered but not pre-ticked) and git state (uncommitted, unpushed, files only here). Actions run in the background and
are logged to `actions.jsonl`:
- **Stop**: PM2 stop + save, systemd `disable --now`, containers stopped, other processes SIGTERM. Code untouched.
- **Keep only code**: also removes it from PM2 and deletes `node_modules`, `.venv`, `venv`, `.next`, `.nuxt`, `.turbo`,
  `.svelte-kit`, `.parcel-cache`, `__pycache__` and Python tool caches.
- **Delete…** (type the name): keeps a copy in `data/hosted-apps/archive/` (git bundle if commits are unpushed or there
  is no remote, a patch of uncommitted changes, a tar.gz of files not in git without packages, max 200 MB; Backup uploads
  it), removes PM2 entries, systemd units (file + daemon-reload) and containers (volumes kept), the nginx sites you tick
  (config copied to the archive; `nginx -t` must pass or everything is put back) and optionally their `/var/www` files,
  then the folder. DNS records are not touched. The hub's own folder cannot be stopped or deleted.

Alerts: site down 5 min, certificate < 14 days, process failed 5 min (PM2 errored, container restarting/unhealthy/
exited with an error, systemd unit failed).

## Disk cleanup

Rules with fixed behaviour; the page sets their limits and which ones run on the schedule (daily or weekly at a
local time, default 03:00 in `HUB_TIMEZONE` or the host's time zone; this server: Asia/Dhaka). Rules whose folders do not
exist on a machine simply find nothing. `HOST_CONTROL=docker` (macOS) keeps only the Docker rules; `off` turns all off. Each rule shows what it would free now and the exact items (Show), and
has Run now; "Run scheduled rules now" runs every switched-on rule. Freed space is measured with `df` before and
after each rule.

| Rule | Deletes |
| --- | --- |
| Unused Docker images | Images no container (running or stopped) uses, created more than N days ago; untagged one name at a time, never forced |
| Docker build cache | Build cache unused for N days (`/build/prune`) |
| Unused anonymous Docker volumes | Random-named volumes no container (incl. stopped) uses, created more than N days ago |
| Unused named Docker volumes | Manual only: named volumes no container uses (may hold a stack's data); deletes only the ticked ones |
| Old Codex releases | In every user's `~/.codex/packages/*/releases`, all but the one `current` points to |
| Old Hermes tool versions | In every user's `~/.hermes/tools`, `<tool>-<version>` folders that `facts.json` no longer points to |
| uv package cache | `uv cache prune` each run; `uv cache clean` when the cache is over the limit |
| npm cache | `~/.npm/_cacache` when over the limit |
| bun cache | `~/.bun/install/cache` when over the limit |
| Old Claude Code versions | In every user's `~/.local/share/claude/versions`, all but the one `~/.local/bin/claude` points to |
| Saved browser profiles: cache | In Chrome user-data folders under the listed folders (default `/var/lib/hermes-browser`): `Cache`, `Code Cache`, `GPUCache` of each profile when over the limit; logins/cookies kept; skipped while that browser runs |
| PM2 logs | Empties every `~/.pm2/logs/*.log` when the folder is over the limit |
| System journal | `journalctl --vacuum-size` |
| apt package downloads | `apt-get clean` |
| Old files (any number) | Entries matching a name pattern, unchanged for N days, in one folder (default: headless Chrome `scoped_dir*`) |
| Inactive Next.js builds | Manual only: `.next` of inactive projects (same rules as node_modules below) |
| Inactive node_modules | Manual only: lists `node_modules` of projects with no file changed for N days and no running process inside; deletes only the ticked ones |

Safety: deletes go through one function that only accepts a path strictly inside the rule's own folder, resolves
symlinks first (a path that resolves elsewhere is refused) and uses `rm --one-file-system`. A rule's folder cannot be
`/`, a top-level system folder, or inside project code, `/srv` (media), `/var/lib` (Docker, databases), `/etc`,
`/usr`, `~/.ssh` or Hermes memories/skills/profiles. Anything a running process uses (its executable or working
folder) is skipped. Every run is appended to `data/disk-cleanup/runs.jsonl` with the Grafana user (or `schedule`)
and shown under History. Alert: last run had errors. Like Hosted apps, the container runs `privileged` with
`pid: host` and runs fixed programs on the host through `nsenter`; Docker through its socket.

## Backup

Backup page: paste a Google OAuth client (Web application; redirect URI shown on the page,
`<GRAFANA_ROOT_URL>api/plugin-proxy/yousufbasir-backup-app/api/oauth/callback`), set a passphrase (keep a copy
off the server), Connect Google Drive, choose time/time zone/how many to keep. The app can only see files it
created (`drive.file`) and uploads to the folder "Admin hub backups". Each `.ahb` file is tar.gz of `data/` and
`secrets/` (SQLite copied consistently; not Prometheus history, generated config or the backup module's own
Google connection), encrypted with scrypt + AES-256-GCM. Old backups are deleted only after a new one is uploaded and its
checksum matches.

### Restore from a backup

Use this when the server is gone or you are moving to a new machine. You need the `.ahb` file from the
Drive folder "Admin hub backups", your backup passphrase, Docker, and Node.js 22.5+ on the new machine.

1. Get the code and the newest backup:
   ```sh
   git clone git@github.com:Yousuf-Basir/admin-hub.git && cd admin-hub
   # download the newest admin-hub-backup-<date>.ahb from Google Drive into this folder
   ```
2. Restore it (as root, so files get their original owners). It asks for the passphrase without showing it:
   ```sh
   sudo node modules/backup/service/restore.mjs admin-hub-backup-<date>.ahb .
   ```
   This unpacks `data/` (vault, passkeys, Grafana, module settings) and `secrets/` (vault key, tokens, passwords).
   It refuses to overwrite an existing vault; add `--force` to replace one on purpose. For scripts, the
   passphrase can be passed as `BACKUP_PASSPHRASE=… sudo -E node …` instead of typing it.
3. Recreate `.env` (copy your old one, or start from `.env.example`: domain, `MEDIA_DIR`, sign-in settings), then:
   ```sh
   docker compose up -d
   ```
4. Sign in as before (passkeys and the `admin` password come back with the backup). On the Backup page,
   click Connect Google Drive again; the Google connection is not part of the backup.

Not in a backup: Prometheus history (charts start empty), `.env`, `compose.override.yaml`, and the Backup
module's own Google connection. A wrong passphrase or a damaged file stops with "Wrong passphrase or damaged file"
and changes nothing.

**What an `.ahb` file is:** "admin hub backup", a `.tar.gz` of `data/` and `secrets/`, encrypted. Layout:
`AHB1` (4 bytes) · scrypt salt (16, N=2^15 r=8 p=1) · AES-256-GCM IV (12) · auth tag (16) · ciphertext. Only
the restore script (or `decrypt()` in `modules/backup/service/lib/archive.js`) opens it; to just unpack it
somewhere without restoring, run the script with any empty folder that contains a `compose.yaml` as the target.

## Vault

Encrypted SQLite store `data/vault/vault.sqlite`; values are AES-256-GCM per entry under `secrets/vault_key`.
The Backup module includes both in every backup; for a manual copy wrap them in a passphrase (`tar czf - data/vault secrets/vault_key modules/vault/service | gpg -c > vault-backup.tgz.gpg`).
To read a backup anywhere with Node 22.5+:

```sh
node -e 'import("./modules/vault/service/lib/store.js").then(({openVault,loadKey})=>{const v=openVault({file:"data/vault/vault.sqlite",key:loadKey("secrets/vault_key")});for(const e of v.search(""))console.log(JSON.stringify(v.get(e.id),null,1))})'
```

- Hermes MCP (on the host): `hermes mcp add vault --command /usr/bin/node --args <repo>/modules/vault/service/mcp.js`.
  Tools: search (metadata only), get, add, update (fields replace the whole list), delete.

### Connect AI agents to the Vault (MCP)

The MCP server ships with the package (`modules/vault/service/mcp.js`) but each agent registers it once. It runs
as a local process started by the agent and reads `data/vault/vault.sqlite` + `secrets/vault_key` directly, so:
the agent must run **on the same machine**, Node.js 22.5+ must be installed on the host, and the agent's user
must be able to read those two files (root-owned on Linux). Replace `/path/admin-hub` below:

```sh
# Hermes
hermes mcp add vault --command node --args /path/admin-hub/modules/vault/service/mcp.js --agent hermes
# Claude Code
claude mcp add vault --scope user -- node /path/admin-hub/modules/vault/service/mcp.js --agent claude
# Codex
codex mcp add vault -- node /path/admin-hub/modules/vault/service/mcp.js --agent codex
```

`--agent <name>` is the name written to the Vault audit log for that agent (or set `VAULT_AGENT=<name>`).
Without it, the name the agent reports when it connects is used (e.g. `claude-code`), else `mcp-agent`.
Agents on another computer can't use it yet (see PLAN.md).
- AI formatting: set `VAULT_AI_URL`/`VAULT_AI_MODEL` in `.env` and the bearer token in `secrets/vault_ai_token`
  (an OpenAI-compatible chat API). The pasted text, secrets included, is sent to that API. Hidden when not set.
- Audit: `SELECT * FROM audit ORDER BY rowid DESC` in the vault database (actions and titles only).

## Media cleanup

Mounts `MEDIA_DIR` (default `/srv/media-data`) read-write at `/media`, running as `MEDIA_UID`. In Settings choose
the folders that hold media (only files inside them can be deleted), the path the media apps use for the same
folder (e.g. `/data`), and each app's address and key (empty address = app not used). The service must reach the
apps: put it on their Docker network in `compose.override.yaml` and use names like `http://radarr:7878`.
Deletions are logged to `data/media-cleanup/deletions.jsonl` and trigger a Disk usage rescan.

## Passkey sign-in (optional)

1. `.env`: `COMPOSE_PROFILES=sso`, `POCKET_ID_URL=https://id.example.com`; serve Pocket ID (`127.0.0.1:1411`)
   and Grafana (`127.0.0.1:3040`) behind HTTPS (examples in `core/deploy/`).
2. Create the admin in Pocket ID (`/setup`), a group `grafana-admins`, and an OIDC client `grafana`
   (PKCE, callback `<grafana>/login/generic_oauth`, logout callback `<grafana>/login`, allowed group `grafana-admins`).
3. Put the client secret in `secrets/grafana_oauth_client_secret`, set `SSO_ENABLED=true`, `docker compose up -d`.

The local `admin` password still works; on this server nginx blocks it from the internet (`core/deploy/nginx.conf`).
One-time Pocket ID login link: `docker compose exec pocket-id /app/pocket-id one-time-access-token <user>` (do not share it).

## macOS / other machines

Linux runs everything as is; pick a free `HUB_SUBNET` if the default is taken.

### macOS (Mac mini with Colima)

Tested on a Mac mini M4 (macOS 26, Colima 4 CPU / 8 GB, Docker 29). Run the hub **inside Colima's Linux VM**,
not from a Mac folder: Colima shares Mac folders with virtiofs, which ignores Linux owners, so init cannot give
Grafana, Prometheus and the modules their own files (init fails with EACCES). Inside the VM it behaves exactly
like Linux, and Mac folders are still visible there under `/Users/<you>` (for disk usage categories).

1. Docker: `brew install colima docker docker-compose`, then `colima start`. To start it at login use
   `brew services start colima` from the Mac's own Terminal (it fails over SSH: launchd's GUI domain). Without
   automatic login, login items (Colima included) only start after someone logs in at the Mac.
2. Real Mac stats: `brew install node_exporter`, run it on the Mac's loopback only, at login:
   `~/Library/LaunchAgents/io.prometheus.node_exporter.plist` with
   `/opt/homebrew/bin/node_exporter --web.listen-address=127.0.0.1:9100`, RunAtLoad, KeepAlive (load it from the
   Mac's Terminal: `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/io.prometheus.node_exporter.plist`).
   Containers reach it as `host.docker.internal:9100` (Colima maps that to the Mac's 127.0.0.1); nothing is
   exposed to the network.
3. Code: `gh repo clone <you>/admin-hub ~/projects/admin-hub` on the Mac, then in the VM
   (`colima ssh`, then `sudo -i`): `git clone /Users/<you>/projects/admin-hub /srv/admin-hub`.
4. `/srv/admin-hub/.env` (mode 600), besides the domain settings:
   ```
   DISABLED_MODULES=media-cleanup          # modules this machine does not need
   NODE_EXPORTER_TARGET=host.docker.internal:9100
   HOST_CONTROL=docker                      # the VM's systemd is not the Mac's: list containers only
   ```
   `/srv/admin-hub/compose.override.yaml`:
   ```yaml
   services:
     media-cleanup: { profiles: [disabled] }
     node-exporter: { profiles: [disabled] }
   ```
   then `docker compose up -d` in `/srv/admin-hub`.
5. Disk usage → Settings: category folders as Mac paths (`/Users/<you>/projects`, `/Users/<you>/.colima` for the
   Docker VM's disk, …) and the network interface (`en1` = Wi-Fi, `en0` = Ethernet). The disk chart uses the Mac's
   APFS container (`/`), matching `df`.
6. Public access without nginx: a Cloudflare tunnel (`cloudflared` on the Mac) with public hostnames pointing to
   `http://localhost:3040` (Grafana) and `http://localhost:1411` (Pocket ID); Colima forwards both ports to the Mac.

Update later: `cd ~/projects/admin-hub && git pull` on the Mac, then
`colima ssh -- sudo sh -c 'cd /srv/admin-hub && git pull -q && docker compose up -d'`.
Hosted apps on macOS: no nginx, so add site URLs on its page; Processes lists Docker containers only.

## Operate

```sh
docker compose ps                 # status
docker compose logs -f <service>
docker compose pull && docker compose up -d
```

Ports on the host, loopback only: 3040 Grafana, 9090 Prometheus, 1411 Pocket ID (sso profile);
Node Exporter listens on the hub network gateway (`HUB_GATEWAY:9100`), unreachable from outside.
