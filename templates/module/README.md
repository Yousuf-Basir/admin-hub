# Module template

Copy this folder (templates/module) to `modules/<id>/` (lowercase id with dashes), replace `example` and `EXAMPLE`
with your id, pick a free port (`grep '"port"' modules/*/module.json`), then `admin-hub restart`.
hubd finds every `modules/*/module.json`; folders starting with `_` are ignored.

## Contract

- `module.json`:
  - `id` (must equal the folder name), `name`, optional `plugin` (Grafana app plugin id, must end in `-app`).
  - `port`: the service listens on `127.0.0.1:<port>` (env `HOST`, `PORT`); a machine can override it with
    `PORT_<ID>` in hub.env.
  - `runAs`: `hub` (the shared `adminhub` account, default), `own` (its own account `adminhub-<id>`, for modules
    holding secrets others must not read), `media` (owner of the media folder), or `root` (only for modules that
    act on the whole machine). Owner of `data/<id>/` and of its token.
  - `command`: script and arguments run with the hub's Node.js in `service/` (default `["server.js"]`).
  - `check`: a GET route that answers 200 through the page proxy when the module works (`admin-hub selftest`).
  - `env`: extra environment, with placeholders `{data}` (`data/<id>`), `{secrets}`, `{runtime}`, `{state}`,
    `{home}` (installed code), `{install}` (install root), `{vendor}`, `{envfile}` (hub.env), `{module}`, `{port}`, `{url:<other-module>}`, `{env:NAME}` (a hub.env value).
    Always set: `HOST`, `PORT`, `TOKEN_FILE`, `TMPDIR` (`<state>/tmp/<id>`), `HOME`, `PATH`.
  - optional `secrets` (`[{ "file", "kind": "hex32|base64_32|password|empty", "mode" }]`, created once in
    `secrets/`, owned by the module's account), `metrics` (`{}` or `{ "path" }`: Prometheus scrapes
    `127.0.0.1:<port>/metrics`), `dashboardsWritable` (gets `data/runtime/dashboards/<id>/`, shown in Grafana).
  - Optional `prometheus-rules.yml` is loaded as alert rules. One invalid rules file stops Prometheus from
    starting, so check it first: `/opt/admin-hub/vendor/prometheus-*/promtool check rules modules/<id>/prometheus-rules.yml`.
- `plugin/`: a no-build Grafana app plugin (`plugin.json` + AMD `module.js`). Its proxy route
  `api/*` → `{{ .JsonData.serviceUrl }}/api` with `reqRole: Admin` and header
  `X-Module-Token: {{ .SecureJsonData.serviceToken }}`. hubd's init provisions the app with `serviceUrl` and its
  token (`secrets/modules/<id>.token`); the service must reject requests without that token.
  After editing `module.js`, bump `info.version` and `admin-hub restart grafana`.
- Settings: keep them in `data/<id>/settings.json` and give the page a Settings tab.
- Views and tabs: keep the current view in the URL (`/a/<plugin>/<view>/…` or `?tab=`), read it with a
  `locationService.getHistory().listen` hook and change it with `locationService.push`, so Back/Forward, reload and
  bookmarks work. Leaving a form opened from inside the page steps Back instead of pushing a new entry.
- Tests: `node --test test/*.test.js` inside `service/`, using temporary folders only.
