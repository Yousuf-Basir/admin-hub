// Hosted apps — Grafana app page (no build step): the sites found in nginx with their
// current status; rename, hide or add sites. History is on the Hosted apps dashboard.
define(['react', '@grafana/data', '@grafana/ui', '@grafana/runtime', 'rxjs'], function (React, data, ui, runtime, rxjs) {
  'use strict';
  var h = React.createElement;
  var useState = React.useState, useEffect = React.useEffect, useMemo = React.useMemo;
  var API = 'api/plugin-proxy/yousufbasir-hostedapps-app/api';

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
    };
  }

  function App() {
    var theme = ui.useTheme2();
    var st = useMemo(function () { return styles(theme); }, [theme]);
    var _a = useState(null), status = _a[0], setStatus = _a[1];
    var _f = useState(null), form = _f[0], setForm = _f[1];
    var _m = useState(null), msg = _m[0], setMsg = _m[1];
    var _b = useState(false), busy = _b[0], setBusy = _b[1];
    var _n = useState(''), newUrl = _n[0], setNewUrl = _n[1];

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

    return h(runtime.PluginPage, null, h('div', { style: { maxWidth: 1100 } },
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
            [r.up ? 'HTTP ' + r.status : r.error, Math.round(r.seconds * 1000) + ' ms', days != null ? 'certificate ' + days + ' days' : null].filter(Boolean).join(' · ')),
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
