# Module template

Copy this folder (templates/module) to `modules/<id>/` (lowercase id with dashes), replace `example` and `EXAMPLE`
with your id, then add `modules/<id>/compose.yaml` to the `include:` list in the root `compose.yaml`
and run `docker compose up -d`. Folders starting with `_` are ignored.

## Contract

- `module.json`: `id` (must equal the folder name), `name`, optional `plugin` (Grafana app plugin
  id, must end in `-app`), `uid`/`gid` the service runs as (owner of `data/<id>/` and of its token),
  optional `secrets` (`[{ "file", "kind": "hex32|base64_32|password|empty", "uid", "gid", "mode" }]`,
  created once in `secrets/`), optional `metrics` (`{ "target": "<service>:<port>", "path" }`, scraped
  by Prometheus), optional `dashboardsWritable` (gets `data/runtime/dashboards/<id>/`, shown in Grafana).
  Optional `prometheus-rules.yml` is loaded as alert rules. One invalid rules file stops Prometheus from
  starting, so check it first: `docker run --rm --entrypoint promtool -v $PWD/modules/<id>/prometheus-rules.yml:/r.yml:ro prom/prometheus check rules /r.yml`.
- `compose.yaml`: the module's service(s). Depend on `init`, join the default network, do not publish
  ports, run read-only with `cap_drop: [ALL]`. Mount `./service` read-only, `../../data/<id>` for state
  and `../../secrets` read-only at `/run/hub-secrets`.
- `plugin/`: a no-build Grafana app plugin (`plugin.json` + AMD `module.js`). Its proxy route
  `api/*` → `http://<service>:<port>/api` with `reqRole: Admin` and header
  `X-Module-Token: {{ .SecureJsonData.serviceToken }}`. The init service provisions the app and its
  token (`secrets/modules/<id>.token`); the service must reject requests without that token.
  After editing `module.js`, bump `info.version` and restart Grafana.
- Settings: keep them in `data/<id>/settings.json` and give the page a Settings tab.
- Views and tabs: keep the current view in the URL (`/a/<plugin>/<view>/…` or `?tab=`), read it with a
  `locationService.getHistory().listen` hook and change it with `locationService.push`, so Back/Forward, reload and
  bookmarks work. Leaving a form opened from inside the page steps Back instead of pushing a new entry.
- Tests: `node --test` inside `service/`, using temporary folders only.
