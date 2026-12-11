// Hosted apps — Grafana app page (no build step). Sites: found in nginx, current status and the
// process behind each; rename, hide or add sites. Processes: PM2, Docker, systemd (Linux) or launchd (macOS) with start/stop/restart.
define(['react', '@grafana/data', '@grafana/ui', '@grafana/runtime', 'rxjs'], function (React, data, ui, runtime, rxjs) {
  'use strict';
  var h = React.createElement;
  var useState = React.useState, useEffect = React.useEffect, useMemo = React.useMemo;
  var API = 'api/plugin-proxy/yousufbasir-hostedapps-app/api';

  // The view lives in the URL, so Back/Forward, reload and bookmarks work.
  function useUrl() {
    var _l = useState(runtime.locationService.getLocation()), loc = _l[0], setLoc = _l[1];
    useEffect(function () {
      return runtime.locationService.getHistory().listen(function (a) { setLoc(a && a.pathname === undefined && a.location ? a.location : a); });
    }, []);
    return loc;
  }

  function call(method, path, body) {
    return rxjs.lastValueFrom(runtime.getBackendSrv().fetch({ method: method, url: API + path, data: body, showErrorAlert: false, showSuccessAlert: false }))
      .then(function (r) { return r.data; })
      .catch(function (e) { throw new Error((e && e.data && (e.data.error || e.data.message)) || (e && e.statusText) || 'Request failed'); });
  }
  function styles(t) {
    return {
      card: { border: '1px solid ' + t.colors.border.weak, borderRadius: t.shape.radius.default, padding: t.spacing(1, 2), background: t.colors.background.primary },
      row: { display: 'flex', flexWrap: 'wrap', gap: t.spacing(1, 2), alignItems: 'center', padding: t.spacing(1, 0), borderTop: '1px solid ' + t.colors.border.weak },
      bar: { display: 'flex', flexWrap: 'wrap', gap: t.spacing(1), alignItems: 'center', marginBottom: t.spacing(2) },
      name: { flex: '1 1 180px', minWidth: 0 },
      url: { flex: '2 1 220px', minWidth: 0, overflowWrap: 'anywhere', fontFamily: t.typography.fontFamilyMonospace, fontSize: t.typography.bodySmall.fontSize },
      stat: { flex: '1 1 200px', color: t.colors.text.secondary, fontSize: t.typography.bodySmall.fontSize },
      dot: function (c) { return { width: 10, height: 10, borderRadius: '50%', flex: 'none', background: c }; },
      muted: { color: t.colors.text.secondary },
      small: { color: t.colors.text.secondary, fontSize: t.typography.bodySmall.fontSize },
    };
  }

  var KIND = { pm2: 'PM2', docker: 'Docker', systemd: 'systemd', launchd: 'launchd', process: 'process' };
  function mib(b) { return b == null ? null : Math.round(b / 1048576) + ' MiB'; }
  function ago(ms) { var m = Math.floor((Date.now() - ms) / 60000); return m < 60 ? m + ' min' : m < 2880 ? Math.floor(m / 60) + ' h' : Math.floor(m / 1440) + ' days'; }

  function Processes(props) {
    var st = props.st, theme = props.theme;
    var _d = useState(null), list = _d[0], setList = _d[1];
    var _q = useState(''), q = _q[0], setQ = _q[1];
    var _c = useState(null), confirm = _c[0], setConfirm = _c[1];
    var _w = useState(null), working = _w[0], setWorking = _w[1];
    var _m = useState(null), msg = _m[0], setMsg = _m[1];
    function load(refresh) { return call('GET', '/processes' + (refresh ? '?refresh=1' : '')).then(setList, function (e) { setMsg({ severity: 'error', title: e.message }); }); }
    useEffect(function () { load(); var t = setInterval(load, 30000); return function () { clearInterval(t); }; }, []);
    function act(p, action) {
      setConfirm(null); setWorking(p.kind + p.id); setMsg(null);
      call('POST', '/processes/' + p.kind + '/' + encodeURIComponent(p.id) + '/' + action, {})
        .then(function () { setMsg({ severity: 'success', title: KIND[p.kind] + ' ' + p.name + ': ' + action + ' done' }); return load(); },
          function (e) { setMsg({ severity: 'error', title: action + ' ' + p.name + ' failed', text: e.message }); })
        .finally(function () { setWorking(null); });
    }
    if (!list) return msg ? h(ui.Alert, msg) : h(ui.LoadingPlaceholder, { text: 'Loading processes…' });
    var needle = q.trim().toLowerCase();
    var kinds = ['pm2', 'docker', 'systemd', 'launchd'].filter(function (k) { return list.available[k]; });
    return h('div', null,
      msg ? h(ui.Alert, { severity: msg.severity, title: msg.title, onRemove: function () { setMsg(null); } }, msg.text) : null,
      h('div', { style: st.bar },
        h('div', { style: { flex: '1 1 240px' } }, h(ui.Input, { prefix: h(ui.Icon, { name: 'search' }), placeholder: 'Filter by name', value: q, onChange: function (e) { setQ(e.currentTarget.value); } })),
        h('span', { style: st.muted }, list.at ? 'updated ' + new Date(list.at).toLocaleTimeString() : ''),
        h(ui.Button, { icon: 'sync', variant: 'secondary', onClick: function () { load(true); } }, 'Refresh')),
      kinds.length ? null : h(ui.Alert, { severity: 'info', title: 'No PM2, Docker, systemd or launchd found on this machine (or HOST_CONTROL=off).' }),
      kinds.map(function (k) {
        var rows = list.processes.filter(function (p) { return p.kind === k && (!needle || p.name.toLowerCase().indexOf(needle) >= 0); })
          .sort(function (a, b) { return (b.failed - a.failed) || (a.ok - b.ok) || a.name.localeCompare(b.name); });
        var running = list.processes.filter(function (p) { return p.kind === k && p.ok; }).length, total = list.processes.filter(function (p) { return p.kind === k; }).length;
        return h('div', { key: k, style: Object.assign({}, st.card, { marginBottom: 16 }) },
          h('h4', { style: { margin: '8px 0' } }, KIND[k] + ' ', h('span', { style: st.muted }, running + ' of ' + total + ' running' + (k === 'systemd' ? ' · services you added, and failed ones' : k === 'launchd' ? ' · LaunchDaemons and your LaunchAgents (incl. brew services)' : ''))),
          list.errors[k] ? h(ui.Alert, { severity: 'error', title: KIND[k] + ': ' + list.errors[k] }) : null,
          rows.map(function (p) {
            var colour = p.failed ? theme.colors.error.main : p.ok ? theme.colors.success.main : theme.colors.text.disabled;
            var busy = working === p.kind + p.id;
            return h('div', { key: p.id, style: st.row },
              h('span', { style: st.dot(colour), 'aria-label': p.failed ? 'Failed' : p.ok ? 'Running' : 'Stopped' }),
              h('div', { style: st.name }, h('strong', null, p.name), h('div', { style: Object.assign({}, st.small, { overflowWrap: 'anywhere' }) }, p.detail)),
              h('span', { style: st.stat }, [p.state, p.restarts ? p.restarts + ' restarts' : null, mib(p.memory), p.cpu != null && p.ok ? p.cpu + '% CPU' : null, p.since ? 'up ' + ago(p.since) : null].filter(Boolean).join(' · ')),
              h('div', { style: { display: 'flex', gap: 8 } },
                busy ? h(ui.Spinner, null) : null,
                !p.ok ? h(ui.Button, { size: 'sm', icon: 'play', disabled: busy, onClick: function () { act(p, 'start'); } }, 'Start') : null,
                p.ok || p.failed ? h(ui.Button, { size: 'sm', variant: 'secondary', icon: 'sync', disabled: busy, onClick: function () { setConfirm({ p: p, action: 'restart' }); } }, 'Restart') : null,
                p.ok && !p.protected ? h(ui.Button, { size: 'sm', variant: 'destructive', icon: 'square-shape', disabled: busy, onClick: function () { setConfirm({ p: p, action: 'stop' }); } }, 'Stop') : null));
          }),
          rows.length ? null : h('div', { style: st.muted }, 'Nothing matches.'));
      }),
      confirm ? h(ui.ConfirmModal, {
        isOpen: true, title: (confirm.action === 'stop' ? 'Stop ' : 'Restart ') + confirm.p.name + '?',
        body: KIND[confirm.p.kind] + ' ' + confirm.p.name + (confirm.action === 'stop' ? ' will stop and anything using it goes offline until you start it again.' : ' will be restarted; it is briefly unavailable.'),
        confirmText: confirm.action === 'stop' ? 'Stop' : 'Restart', onConfirm: function () { act(confirm.p, confirm.action); }, onDismiss: function () { setConfirm(null); },
      }) : null);
  }

  function gb(b) { return b == null ? '–' : b >= 1073741824 ? (b / 1073741824).toFixed(1) + ' GB' : Math.round(b / 1048576) + ' MB'; }

  // Projects: folders under the project roots with what runs them. Stop / Stop and keep only code / Delete.
  function Projects(props) {
    var st = props.st, theme = props.theme;
    var _d = useState(null), data = _d[0], setData = _d[1];
    var _q = useState(''), q = _q[0], setQ = _q[1];
    var _m = useState(null), msg = _m[0], setMsg = _m[1];
    var _w = useState(null), working = _w[0], setWorking = _w[1]; // { id, job }
    var _c = useState(null), dlg = _c[0], setDlg = _c[1];
    var _r = useState(false), refreshing = _r[0], setRefreshing = _r[1];
    function load(refresh) {
      if (refresh) setRefreshing(true);
      return call('GET', '/projects' + (refresh ? '?refresh=1' : '')).then(setData, function (e) { setMsg({ severity: 'error', title: e.message }); }).finally(function () { setRefreshing(false); });
    }
    var _f = useState(null), folders = _f[0], setFolders = _f[1]; // { text, settings } while editing
    useEffect(function () { load(); }, []);
    function editFolders() { call('GET', '/status').then(function (r) { setFolders({ text: (r.settings.projectRoots || []).join('\n'), settings: r.settings }); }); }
    function saveFolders() {
      var roots = folders.text.split('\n').map(function (x) { return x.trim(); }).filter(Boolean);
      call('PUT', '/settings', Object.assign({}, folders.settings, { projectRoots: roots }))
        .then(function () { setFolders(null); return load(true); }, function (e) { setMsg({ severity: 'error', title: e.message }); });
    }
    function report(j) {
      var label = j.action === 'stop' ? 'stopped' : j.action === 'clean' ? 'stopped, only code kept' : 'deleted';
      setMsg({ severity: j.ok ? 'success' : 'warning', title: (j.name || j.project) + ': ' + (j.error ? j.error : label + (j.ok ? '' : ' with problems')),
        text: (j.steps || []).length ? h('ul', { style: { margin: 0, paddingLeft: 18 } }, j.steps.map(function (s, i) { return h('li', { key: i, style: s.ok ? null : { color: theme.colors.error.text } }, s.label + (s.error ? ': ' + s.error : '')); })) : null });
    }
    // While an action runs on the server, poll until it is done, then show what happened.
    useEffect(function () {
      if (!working) return;
      var t = setInterval(function () {
        call('GET', '/projects').then(function (r) {
          if (r.job && r.job.id === working.job && r.job.done) { clearInterval(t); setWorking(null); setData(r); report(r.job); }
        });
      }, 2000);
      return function () { clearInterval(t); };
    }, [working && working.job]);
    function run(p, action, extra) {
      setDlg(null); setMsg(null);
      call('POST', '/projects/action', Object.assign({ id: p.id, action: action }, extra || {}))
        .then(function (r) {
          if (r.job.done) { report(r.job); return load(); }
          setWorking({ id: p.id, job: r.job.id });
        }, function (e) { setMsg({ severity: 'error', title: p.name + ': ' + e.message }); });
    }
    if (!data) return msg ? h(ui.Alert, msg) : h(ui.LoadingPlaceholder, { text: 'Finding projects…' });
    if (!data.available) return h(ui.Alert, { severity: 'info', title: 'Projects are off: set HOST_CONTROL=on in /etc/admin-hub/hub.env, then sudo admin-hub restart.' });
    var needle = q.trim().toLowerCase();
    var rows = data.projects.filter(function (p) { return !needle || p.name.toLowerCase().indexOf(needle) >= 0; })
      .sort(function (a, b) { return (b.running - a.running) || b.bytes - a.bytes; });
    var total = data.projects.reduce(function (a, p) { return a + p.bytes; }, 0), deps = data.projects.reduce(function (a, p) { return a + p.depBytes; }, 0);
    function gitText(g) {
      if (!g) return 'no git';
      if (g.error) return 'git: ' + g.error;
      return [g.remote ? 'git ' + (g.branch || '') : 'git, no remote', g.changed ? g.changed + ' uncommitted' : null, g.unpushed ? g.unpushed + ' unpushed' : null, g.localOnlyCount ? g.localOnlyCount + ' only here (' + g.localOnly.slice(0, 3).join(', ') + (g.localOnlyCount > 3 ? ', …' : '') + ')' : null].filter(Boolean).join(' · ');
    }
    var d = dlg;
    return h('div', null,
      msg ? h(ui.Alert, { severity: msg.severity, title: msg.title, onRemove: function () { setMsg(null); } }, msg.text) : null,
      h('div', { style: st.bar },
        h('div', { style: { flex: '1 1 240px' } }, h(ui.Input, { prefix: h(ui.Icon, { name: 'search' }), placeholder: 'Filter projects', value: q, onChange: function (e) { setQ(e.currentTarget.value); } })),
        h('span', { style: st.muted }, data.projects.length + ' projects · ' + gb(total) + ', of which ' + gb(deps) + ' installed packages and builds' + (data.at ? ' · scanned ' + new Date(data.at).toLocaleTimeString() : '')),
        h(ui.Button, { icon: 'folder', variant: 'secondary', onClick: editFolders }, 'Project folders'),
        h(ui.Button, { icon: 'sync', variant: 'secondary', disabled: refreshing, onClick: function () { load(true); } }, refreshing ? 'Scanning…' : 'Scan again')),
      folders ? h('div', { style: Object.assign({}, st.card, { marginBottom: 16 }) },
        h(ui.Field, { label: 'Project folders (one per line)', description: 'Each sub-folder with package.json, pyproject.toml, requirements.txt, a compose file or git is a project.' },
          h(ui.TextArea, { rows: 3, value: folders.text, onChange: function (e) { setFolders(Object.assign({}, folders, { text: e.currentTarget.value })); } })),
        h('div', { style: { display: 'flex', gap: 8 } },
          h(ui.Button, { icon: 'save', onClick: saveFolders }, 'Save and scan'),
          h(ui.Button, { variant: 'secondary', onClick: function () { setFolders(null); } }, 'Cancel'))) : null,
      data.error ? h(ui.Alert, { severity: 'error', title: 'Scan failed: ' + data.error }) : null,
      h('div', { style: st.card }, rows.map(function (p) {
        var busy = Boolean(working && working.id === p.id);
        var colour = p.running ? theme.colors.success.main : theme.colors.text.disabled;
        return h('div', { key: p.id, style: st.row },
          h('span', { style: st.dot(colour), 'aria-label': p.running ? 'Running' : 'Not running' }),
          h('div', { style: st.name }, h('strong', null, p.name), h('div', { style: Object.assign({}, st.small, { overflowWrap: 'anywhere' }) }, p.path)),
          h('div', { style: st.stat },
            h('div', null, gb(p.bytes) + (p.depBytes ? ' · ' + gb(p.depBytes) + ' packages/builds' : '')),
            h('div', null, p.processes.length ? p.processes.map(function (x) { return KIND[x.kind] + ' ' + x.name + ' (' + x.state + ')'; }).join(', ') : 'nothing running it'),
            p.sites.length ? h('div', null, 'nginx: ' + p.sites.map(function (s) { return s.hosts[0] || s.name; }).join(', ')) : null,
            h('div', null, gitText(p.git))),
          p.protected ? h('span', { style: st.muted }, 'admin hub') : h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            busy ? h(ui.Spinner, null) : null,
            p.processes.some(function (x) { return x.ok; }) ? h(ui.Button, { size: 'sm', variant: 'secondary', icon: 'square-shape', disabled: busy || !!working, onClick: function () { setDlg({ p: p, action: 'stop' }); } }, 'Stop') : null,
            p.depBytes || p.processes.length ? h(ui.Button, { size: 'sm', variant: 'secondary', icon: 'trash-alt', disabled: busy || !!working, onClick: function () { setDlg({ p: p, action: 'clean' }); } }, 'Keep only code') : null,
            h(ui.Button, { size: 'sm', variant: 'destructive', icon: 'trash-alt', disabled: busy || !!working, onClick: function () { setDlg({ p: p, action: 'delete', confirm: '', keepCopy: true, siteFiles: true, sites: p.sites.filter(function (s) { return s.why !== 'name matches'; }).map(function (s) { return s.file; }) }); } }, 'Delete…')));
      }), rows.length ? null : h('div', { style: st.muted }, 'No projects found. Set the folders that hold your projects with "Project folders".')),
      h('p', { style: st.small }, 'Projects are folders under the project folders with package.json, pyproject.toml, requirements.txt, a compose file or git. ' +
        '"Stop" stops its PM2 apps, systemd services (also disabled at boot), containers and other processes running in the folder. ' +
        '"Keep only code" also removes it from PM2 and deletes node_modules, .venv, .next and caches (reinstall and add it to PM2 again to run it). "Delete" removes it from PM2/systemd/Docker, the nginx sites you tick and the folder; ' +
        'a copy of unpushed commits, uncommitted changes and files not in git (like .env) is kept in data/hosted-apps/archive, which the Backup module uploads. Every action is logged.'),
      d && d.action !== 'delete' ? h(ui.ConfirmModal, {
        isOpen: true, title: (d.action === 'stop' ? 'Stop ' : 'Stop and keep only code: ') + d.p.name + '?',
        body: h('div', null,
          h('p', null, d.p.processes.filter(function (x) { return x.ok; }).length ? 'Stops: ' + d.p.processes.filter(function (x) { return x.ok; }).map(function (x) { return KIND[x.kind] + ' ' + x.name; }).join(', ') + '.' : 'Nothing is running.'),
          d.p.sites.length ? h('p', null, 'These sites go offline: ' + d.p.sites.map(function (s) { return s.hosts[0] || s.name; }).join(', ') + '.') : null,
          d.action === 'clean' && d.p.processes.some(function (x) { return x.kind === 'pm2'; }) ? h('p', null, 'Removes from PM2: ' + d.p.processes.filter(function (x) { return x.kind === 'pm2'; }).map(function (x) { return x.name; }).join(', ') + '.') : null,
          d.action === 'clean' ? h('p', null, 'Deletes ' + gb(d.p.depBytes) + ': ' + d.p.deps.map(function (x) { return x.rel; }).join(', ') + '. Code, .env and data stay.') : null),
        confirmText: d.action === 'stop' ? 'Stop' : 'Stop and delete packages', onConfirm: function () { run(d.p, d.action); }, onDismiss: function () { setDlg(null); },
      }) : null,
      d && d.action === 'delete' ? h(ui.Modal, { isOpen: true, title: 'Delete ' + d.p.name + '?', onDismiss: function () { setDlg(null); } },
        h('p', null, 'Removes ' + d.p.path + ' (' + gb(d.p.bytes) + ')' + (d.p.processes.length ? ' and its ' + d.p.processes.map(function (x) { return KIND[x.kind] + ' ' + x.name; }).join(', ') : '') + '. Docker volumes and DNS records are not touched.'),
        h('p', { style: st.small }, gitText(d.p.git)),
        h(ui.Checkbox, { label: 'Keep a copy of what exists only here (unpushed commits, uncommitted changes, files not in git)', value: d.keepCopy, onChange: function (e) { setDlg(Object.assign({}, d, { keepCopy: e.currentTarget.checked })); } }),
        h('h5', { style: { marginTop: 16 } }, 'nginx sites to remove'),
        h('div', { style: { maxHeight: 220, overflowY: 'auto' } }, data.sites.slice().sort(function (a, b) {
          var ha = d.p.sites.some(function (x) { return x.file === a.file; }), hb = d.p.sites.some(function (x) { return x.file === b.file; });
          return (hb - ha) || a.name.localeCompare(b.name); // suggested sites first
        }).map(function (s) {
          var on = d.sites.indexOf(s.file) >= 0, hint = d.p.sites.find(function (x) { return x.file === s.file; });
          return h('div', { key: s.file }, h(ui.Checkbox, { label: s.name + ' · ' + s.hosts.join(', ') + (hint ? ' (' + hint.why + ')' : ''), value: on,
            onChange: function () { setDlg(Object.assign({}, d, { sites: on ? d.sites.filter(function (f) { return f !== s.file; }) : d.sites.concat(s.file) })); } }));
        })),
        d.sites.length ? h(ui.Checkbox, { label: 'Also delete those sites\' files under /var/www', value: d.siteFiles, onChange: function (e) { setDlg(Object.assign({}, d, { siteFiles: e.currentTarget.checked })); } }) : null,
        h(ui.Field, { label: 'Type ' + d.p.name + ' to confirm', style: { marginTop: 16 } }, h(ui.Input, { value: d.confirm, onChange: function (e) { setDlg(Object.assign({}, d, { confirm: e.currentTarget.value })); } })),
        h(ui.Modal.ButtonRow, null,
          h(ui.Button, { variant: 'secondary', onClick: function () { setDlg(null); } }, 'Cancel'),
          h(ui.Button, { variant: 'destructive', icon: 'trash-alt', disabled: d.confirm !== d.p.name, onClick: function () { run(d.p, 'delete', { confirm: d.confirm, keepCopy: d.keepCopy, sites: d.sites, siteFiles: d.siteFiles }); } }, 'Delete project'))) : null);
  }

  function App() {
    var theme = ui.useTheme2();
    var st = useMemo(function () { return styles(theme); }, [theme]);
    var _a = useState(null), status = _a[0], setStatus = _a[1];
    var _f = useState(null), form = _f[0], setForm = _f[1];
    var _m = useState(null), msg = _m[0], setMsg = _m[1];
    var _b = useState(false), busy = _b[0], setBusy = _b[1];
    var _n = useState(''), newUrl = _n[0], setNewUrl = _n[1];
    var tabParam = new URLSearchParams(useUrl().search).get('tab'); var tab = tabParam === 'processes' || tabParam === 'projects' ? tabParam : 'sites';
    function setTab(t) { runtime.locationService.partial({ tab: t === 'sites' ? null : t }); }

    function load() {
      return call('GET', '/status').then(function (r) { setStatus(r); setForm(JSON.parse(JSON.stringify(r.settings))); }, function (e) { setMsg({ severity: 'error', title: e.message }); });
    }
    useEffect(function () { load(); }, []);
    if (!status || !form) return h(runtime.PluginPage, null, msg ? h(ui.Alert, msg) : h(ui.LoadingPlaceholder, { text: 'Loading…' }));

    function update(fn) { var f = JSON.parse(JSON.stringify(form)); fn(f); setForm(f); }
    function save(f) {
      setBusy(true); setMsg(null);
      call('PUT', '/settings', f || form).then(function () { return load(); }).then(function () { setBusy(false); setMsg({ severity: 'success', title: 'Saved and checked' }); },
        function (e) { setBusy(false); setMsg({ severity: 'error', title: e.message }); });
    }
    function checkNow() { setBusy(true); call('POST', '/check', {}).then(load).finally(function () { setBusy(false); }); }
    function add() {
      var u = newUrl.trim(); if (!u) return;
      if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
      var f = JSON.parse(JSON.stringify(form)); f.extra.push(u); setNewUrl(''); save(f);
    }
    var dirty = JSON.stringify(form) !== JSON.stringify(status.settings);
    var apps = status.apps.slice().sort(function (a, b) {
      var ra = a.hidden ? 2 : a.result && !a.result.up ? 0 : 1, rb = b.hidden ? 2 : b.result && !b.result.up ? 0 : 1;
      return ra - rb || a.name.localeCompare(b.name);
    });
    var down = apps.filter(function (a) { return a.result && !a.result.up; }).length;

    var tabs = h(ui.TabsBar, null,
      h(ui.Tab, { label: 'Sites', active: tab === 'sites', onChangeTab: function () { setTab('sites'); } }),
      h(ui.Tab, { label: 'Processes', active: tab === 'processes', onChangeTab: function () { setTab('processes'); } }),
      h(ui.Tab, { label: 'Projects', active: tab === 'projects', onChangeTab: function () { setTab('projects'); } }));
    if (tab === 'projects') return h(runtime.PluginPage, null, h('div', { style: { maxWidth: 1100 } }, tabs, h(ui.TabContent, null, h(Projects, { st: st, theme: theme }))));
    if (tab === 'processes') return h(runtime.PluginPage, null, h('div', { style: { maxWidth: 1100 } }, tabs, h(ui.TabContent, null, h(Processes, { st: st, theme: theme }))));
    return h(runtime.PluginPage, null, h('div', { style: { maxWidth: 1100 } }, tabs, h('div', { style: { height: 16 } }),
      msg ? h(ui.Alert, { severity: msg.severity, title: msg.title, onRemove: function () { setMsg(null); } }) : null,
      h('div', { style: st.bar },
        h('span', { style: st.muted }, apps.length + ' sites · ' + (down ? down + ' down · ' : 'all up · ') + (status.checkedAt ? 'checked ' + new Date(status.checkedAt).toLocaleTimeString() : 'not checked yet') + ' · every ' + form.intervalSeconds + ' s'),
        h('span', { style: { flex: 1 } }),
        h(ui.LinkButton, { href: '/d/hosted-apps', icon: 'apps', variant: 'secondary' }, 'Dashboard'),
        h(ui.Button, { icon: 'sync', variant: 'secondary', disabled: busy, onClick: checkNow }, 'Check now'),
        h(ui.Button, { icon: 'save', disabled: busy || !dirty, onClick: function () { save(); } }, 'Save')),
      h('div', { style: st.card }, apps.map(function (a) {
        var r = a.result, hidden = form.hidden.indexOf(a.url) >= 0;
        var colour = hidden ? theme.colors.text.disabled : !r ? theme.colors.text.secondary : r.up ? theme.colors.success.main : theme.colors.error.main;
        var days = r && r.certExpiry ? Math.floor((r.certExpiry * 1000 - Date.now()) / 86400000) : null;
        return h('div', { key: a.url, style: Object.assign({}, st.row, hidden ? { opacity: 0.6 } : null) },
          h('span', { style: st.dot(colour), title: hidden ? 'Hidden' : r ? (r.up ? 'Up' : 'Down') : 'Not checked yet', 'aria-label': hidden ? 'Hidden' : r ? (r.up ? 'Up' : 'Down') : 'Not checked' }),
          h('div', { style: st.name }, h(ui.Input, { 'aria-label': 'Name for ' + a.url, value: form.names[a.url] || a.name, onChange: function (e) { var v = e.currentTarget.value; update(function (f) { f.names[a.url] = v; }); } })),
          h('a', { href: a.url, target: '_blank', rel: 'noreferrer', style: st.url }, a.url),
          h('span', { style: st.stat }, hidden ? 'Hidden, not checked' : !r ? 'Waiting for first check' :
            [r.up ? 'HTTP ' + r.status : r.error, Math.round(r.seconds * 1000) + ' ms', days != null ? 'certificate ' + days + ' days' : null].filter(Boolean).join(' · '),
            a.source === 'nginx' && a.backend && !a.backend.length ? h('div', null, '→ static files served by nginx') : null,
            (a.backend || []).map(function (b) {
              return h('div', { key: b.port, style: b.kind ? (b.ok ? null : { color: theme.colors.error.text }) : { color: theme.colors.warning.text } },
                b.kind ? '→ ' + KIND[b.kind] + ' ' + b.name + ' (' + b.state + ')' : '→ nothing listening on port ' + b.port);
            })),
          h(ui.Switch, { label: 'Check', 'aria-label': 'Check ' + a.url, value: !hidden, onChange: function () { update(function (f) { f.hidden = hidden ? f.hidden.filter(function (u) { return u !== a.url; }) : f.hidden.concat(a.url); }); } }),
          a.source === 'manual' ? h(ui.IconButton, { name: 'trash-alt', tooltip: 'Remove', onClick: function () { var f = JSON.parse(JSON.stringify(form)); f.extra = f.extra.filter(function (u) { return u !== a.url; }); delete f.names[a.url]; f.hidden = f.hidden.filter(function (u) { return u !== a.url; }); save(f); } }) : h('span', { style: st.muted, title: 'Found in nginx' }, 'nginx'));
      })),
      h('div', { style: Object.assign({}, st.bar, { marginTop: 16 }) },
        h('div', { style: { flex: '1 1 260px' } }, h(ui.Input, { placeholder: 'Add a site not in nginx, e.g. https://example.com/', value: newUrl, onChange: function (e) { setNewUrl(e.currentTarget.value); }, onKeyDown: function (e) { if (e.key === 'Enter') add(); } })),
        h(ui.Button, { icon: 'plus', variant: 'secondary', disabled: busy || !newUrl.trim(), onClick: add }, 'Add'),
        h(ui.Field, { label: 'Check every (seconds)', style: { margin: 0 } }, h(ui.Input, { type: 'number', width: 10, min: 15, max: 3600, value: form.intervalSeconds, onChange: function (e) { var v = Number(e.currentTarget.value); update(function (f) { f.intervalSeconds = v; }); } }))),
      h('p', { style: st.muted }, 'Sites come from this server\'s nginx config and are checked from the hub. A site counts as down when it gives no answer or an HTTP 5xx error. Alerts: down for 5 minutes, or a certificate expiring within 14 days.')));
  }

  return { plugin: new data.AppPlugin().setRootPage(App) };
});
