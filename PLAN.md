# Plan

## Done (2026-12-08)

1. System monitoring: Grafana, Prometheus, Node Exporter; passkey sign-in (Pocket ID).
2. Media cleanup page (replaced and deleted the old Disk Manager).
3. Vault page + Hermes MCP + AI note formatting; eNote data imported.
4. Packaging: one modular Compose project with init, bridge network, module template; settings pages for
   Disk usage (categories, colours, folders, scan interval, network gauge) and Media cleanup (folders, app keys).

## Next

- Owner spot-checks the Vault, then delete eNote (PM2 `encrypted-notes`, nginx vhost, DNS `enote.yousufbasir.com`,
  `/root/projects/encrypted-notes` with its data) and update memory/skills.
- Encrypted scheduled Vault backup (off-server).
- Link Media cleanup from the dashboard.

## Future modules

- Hosted apps: inventory from nginx, Docker, PM2 and systemd; HTTP health, latency and TLS expiry; alerts.
- Downloads: qBittorrent progress, speed, ETA and status; download completion separate from library import.
- Movies: search through the existing Movies app; searching separate from starting downloads.
