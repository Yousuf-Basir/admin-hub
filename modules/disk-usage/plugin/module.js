// Disk usage — Grafana app page (no build step): settings for the home
// dashboard's disk chart. Data comes from the disk-usage service via Grafana's Admin proxy.
define(['react', '@grafana/data', '@grafana/ui', '@grafana/runtime', 'rxjs'], function (React, data, ui, runtime, rxjs) {
  'use strict';
  var h = React.createElement;
  var useState = React.useState, useEffect = React.useEffect, useMemo = React.useMemo;
  var API = 'api/plugin-proxy/yousufbasir-diskusage-app/api';

  function call(method, path, body) {
    return rxjs.lastValueFrom(runtime.getBackendSrv().fetch({ method: method, url: API + path, data: body, showErrorAlert: false, showSuccessAlert: false }))
      .then(function (r) { return r.data; })
      .catch(function (e) { throw new Error((e && e.data && (e.data.error || e.data.message)) || (e && e.statusText) || 'Request failed'); });
  }
  function bytes(b) {
    if (!b) return '0 B';
    var u = ['B', 'KiB', 'MiB', 'GiB', 'TiB'], i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
    return (b / Math.pow(1024, i)).toFixed(i >= 3 ? 2 : i ? 1 : 0) + ' ' + u[i];
  }
  function styles(t) {
    return {
      card: { border: '1px solid ' + t.colors.border.weak, borderRadius: t.shape.radius.default, padding: t.spacing(1.5, 2), marginBottom: t.spacing(1.5), background: t.colors.background.primary },
      row: { display: 'flex', flexWrap: 'wrap', gap: t.spacing(1, 2), alignItems: 'flex-end' },
      muted: { color: t.colors.text.secondary },
      small: { color: t.colors.text.secondary, fontSize: t.typography.bodySmall.fontSize },
      color: { width: 44, height: 32, padding: 0, border: '1px solid ' + t.colors.border.medium, borderRadius: t.shape.radius.default, background: 'none', cursor: 'pointer' },
      path: { display: 'flex', gap: t.spacing(1), alignItems: 'center', fontFamily: t.typography.fontFamilyMonospace, fontSize: t.typography.bodySmall.fontSize },
      actions: { display: 'flex', flexWrap: 'wrap', gap: t.spacing(1), marginTop: t.spacing(3) },
      picker: { maxHeight: 280, overflowY: 'auto', marginTop: t.spacing(1) },
    };
  }

  function ColorInput(props) {
    return h('input', { type: 'color', 'aria-label': props.label, title: props.label, value: props.value, style: props.st.color, onChange: function (e) { props.onChange(e.currentTarget.value); } });
  }

  // Browse the server's folders to add one to a category.
  function FolderPicker(props) {
    var st = props.st;
    var _p = useState('/'), at = _p[0], setAt = _p[1];
    var _f = useState(null), folders = _f[0], setFolders = _f[1];
    useEffect(function () { setFolders(null); call('GET', '/folders?path=' + encodeURIComponent(at)).then(function (r) { setFolders(r.folders); }, function () { setFolders([]); }); }, [at]);
    var parts = at.split('/').filter(Boolean);
    return h(ui.Modal, { title: 'Add a folder to "' + props.name + '"', isOpen: true, onDismiss: props.close },
      h('div', { style: st.row },
        h(ui.Button, { size: 'sm', variant: 'secondary', fill: 'text', onClick: function () { setAt('/'); } }, '/'),
        parts.map(function (p, i) { return h(ui.Button, { key: i, size: 'sm', variant: 'secondary', fill: 'text', onClick: function () { setAt('/' + parts.slice(0, i + 1).join('/')); } }, p + ' /'); })),
      h('div', { style: st.picker }, folders === null ? h(ui.LoadingPlaceholder, { text: 'Reading…' }) : folders.length === 0 ? h('div', { style: st.muted }, 'No sub-folders') :
        folders.map(function (f) { var p = (at === '/' ? '' : at) + '/' + f; return h('div', { key: f }, h(ui.Button, { size: 'sm', variant: 'secondary', fill: 'text', icon: 'folder', onClick: function () { setAt(p); } }, f)); })),
      h(ui.Modal.ButtonRow, null,
        h(ui.Button, { variant: 'secondary', onClick: props.close }, 'Cancel'),
        h(ui.Button, { icon: 'plus', disabled: at === '/', onClick: function () { props.add(at); } }, 'Add ' + at)));
  }

  function App() {
    var theme = ui.useTheme2();
    var st = useMemo(function () { return styles(theme); }, [theme]);
    var _s = useState(null), s = _s[0], setS = _s[1];
    var _t = useState(null), status = _t[0], setStatus = _t[1];
    var _m = useState(null), msg = _m[0], setMsg = _m[1];
    var _b = useState(false), busy = _b[0], setBusy = _b[1];
    var _k = useState(null), picking = _k[0], setPicking = _k[1];
    var _d = useState(null), sources = _d[0], setSources = _d[1];
    var _q = useState(null), quotas = _q[0], setQuotas = _q[1];
    function refresh() { call('GET', '/status').then(setStatus, function () {}); }
    useEffect(function () {
      call('GET', '/settings').then(function (r) { setS(r.settings); }, function (e) { setMsg({ severity: 'error', title: e.message }); });
      call('GET', '/disk-sources').then(function (r) { setSources(r.sources); }, function () { setSources([]); });
      call('GET', '/quota-sources').then(function (r) { setQuotas(r.sources); }, function () {});
      refresh();
      var t = setInterval(refresh, 5000);
      return function () { clearInterval(t); };
    }, []);
    if (!s) return h(runtime.PluginPage, null, msg ? h(ui.Alert, msg) : h(ui.LoadingPlaceholder, { text: 'Loading…' }));
    var disks = s.additionalDisks || [];
    var choices = (sources || []).filter(function (id) { return !disks.some(function (d) { return d.source === id; }); });
    function setDisks(next) { setS(Object.assign({}, s, { additionalDisks: next })); }
    function setDisk(i, key, value) { setDisks(disks.map(function (d, j) { return i === j ? Object.assign({}, d, { [key]: value }) : d; })); }
    function setCat(i, k, v) { var c = s.categories.slice(); c[i] = Object.assign({}, c[i]); c[i][k] = v; setS(Object.assign({}, s, { categories: c })); }
    function move(i, d) { var c = s.categories.slice(), x = c[i]; c[i] = c[i + d]; c[i + d] = x; setS(Object.assign({}, s, { categories: c })); }
    function save() {
      setBusy(true); setMsg(null);
      call('PUT', '/settings', s).then(function (r) { setS(r.settings); setBusy(false); setMsg({ severity: 'success', title: 'Saved. The chart updates within a few seconds; sizes after the next scan finishes.' }); refresh(); },
        function (e) { setBusy(false); setMsg({ severity: 'error', title: e.message }); });
    }
    var last = status && status.last;
    return h(runtime.PluginPage, null, h('div', { style: { maxWidth: 900 } },
      h('p', { style: st.muted }, 'These settings drive the disk chart on the ', h('a', { href: 'd/system-storage', style: { textDecoration: 'underline' } }, 'home dashboard'), '. Each category is the total size of its folders; files hardlinked between folders count once. "Other" is the rest of the used space and "Free space" is live.'),
      h('div', { style: st.card },
        h('div', { style: Object.assign({}, st.row, { justifyContent: 'space-between', alignItems: 'center' }) },
          h('strong', null, 'Last scan'),
          h(ui.Button, { size: 'sm', variant: 'secondary', icon: status && status.scanning ? undefined : 'sync', disabled: status && status.scanning, onClick: function () { call('POST', '/scan', {}).then(refresh); } },
            status && status.scanning ? h('span', null, h(ui.Spinner, { inline: true }), ' Scanning…') : 'Scan now')),
        status && status.error ? h(ui.Alert, { severity: 'error', title: 'Last scan failed: ' + status.error }) : null,
        last ? h('div', null,
          h('div', { style: st.small }, new Date(last.at).toLocaleString() + ' · took ' + Math.max(1, Math.round(last.durationMs / 1000)) + ' s'),
          h('div', { style: Object.assign({}, st.row, { marginTop: 8 }) }, Object.keys(last.sizes).map(function (n) { return h('span', { key: n }, h('strong', null, n), ' ' + bytes(last.sizes[n])); })),
          last.missing.length ? h('div', { style: st.small }, 'Not found on this server (skipped): ' + last.missing.join(', ')) : null) :
          h('div', { style: st.small }, status && status.scanning ? 'First scan running…' : 'No scan yet')),
      h('h3', { style: { marginTop: 24 } }, 'Categories'),
      s.categories.map(function (c, i) {
        return h('div', { key: i, style: st.card },
          h('div', { style: st.row },
            h(ColorInput, { st: st, label: 'Colour of ' + c.name, value: c.color, onChange: function (v) { setCat(i, 'color', v); } }),
            h('div', { style: { flex: '1 1 220px' } }, h(ui.Input, { 'aria-label': 'Category name ' + (i + 1), value: c.name, maxLength: 40, onChange: function (e) { setCat(i, 'name', e.currentTarget.value); } })),
            h(ui.IconButton, { name: 'arrow-up', tooltip: 'Move up', disabled: i === 0, onClick: function () { move(i, -1); } }),
            h(ui.IconButton, { name: 'arrow-down', tooltip: 'Move down', disabled: i === s.categories.length - 1, onClick: function () { move(i, 1); } }),
            h(ui.IconButton, { name: 'trash-alt', tooltip: 'Remove category', onClick: function () { setS(Object.assign({}, s, { categories: s.categories.filter(function (_, k) { return k !== i; }) })); } })),
          h('div', { style: { marginTop: 8 } }, c.paths.map(function (p) {
            return h('div', { key: p, style: st.path }, h(ui.Icon, { name: 'folder' }), p,
              h(ui.IconButton, { name: 'times', size: 'sm', tooltip: 'Remove folder', onClick: function () { setCat(i, 'paths', c.paths.filter(function (x) { return x !== p; })); } }));
          }),
            h(ui.Button, { size: 'sm', variant: 'secondary', fill: 'text', icon: 'plus', onClick: function () { setPicking(i); } }, 'Add folder')));
      }),
      h(ui.Button, { variant: 'secondary', icon: 'plus', onClick: function () { setS(Object.assign({}, s, { categories: s.categories.concat([{ name: 'New category', color: '#a855f7', paths: [] }]) })); } }, 'Add category'),
      h('h3', { style: { marginTop: 24 } }, 'Additional disks'),
      h('p', { style: st.muted }, 'Show up to four additional filesystems as thin inner rings. Each ring shows its own used and available space.'),
      disks.map(function (disk, i) {
        return h('div', { key: i, style: st.card }, h('div', { style: st.row },
          h(ColorInput, { st: st, label: 'Used-space colour for ' + disk.name, value: disk.color, onChange: function (v) { setDisk(i, 'color', v); } }),
          h('div', { style: { flex: '1 1 200px' } }, h(ui.Field, { label: 'Disk name', style: { margin: 0 } },
            h(ui.Input, { 'aria-label': 'Disk name ' + (i + 1), value: disk.name, maxLength: 40, onChange: function (e) { setDisk(i, 'name', e.currentTarget.value); } }))),
          h('div', { style: { flex: '1 1 170px' } }, h(ui.Field, { label: 'Approved source', style: { margin: 0 } },
            h(ui.Select, { 'aria-label': 'Approved disk source ' + (i + 1), value: disk.source,
              options: [disk.source].concat(choices).map(function (id) { return { value: id, label: id }; }),
              onChange: function (v) { if (v) setDisk(i, 'source', v.value); } }))),
          h(ui.IconButton, { name: 'trash-alt', tooltip: 'Remove disk', onClick: function () { setDisks(disks.filter(function (_, j) { return i !== j; })); } })));
      }),
      h(ui.Button, { variant: 'secondary', icon: 'plus', disabled: !choices.length || disks.length >= 4,
        onClick: function () { setDisks(disks.concat([{ name: choices[0], source: choices[0], color: ['#a855f7', '#06b6d4', '#f97316', '#ec4899'][disks.length] }])); } }, 'Add disk'),
      sources && !sources.length ? h('p', { style: st.small }, 'No approved disk sources are configured on the host.') : null,
      h('h3', { id: 'ai-usage-limits', style: { marginTop: 24 } }, 'AI usage limits'),
      h('p', { style: st.muted }, 'Select up to four tools for the dashboard. Readings refresh every five minutes, even when the tools are idle.'),
      h('div', { style: st.card }, quotas === null ? h('span', null, 'AI quota sources unavailable or loading.') : quotas.length === 0 ? h('span', null, 'No approved AI quota sources are configured on this host.') : quotas.concat((s.quotaSources || []).filter(function (id) { return !quotas.some(function (q) { return q.id === id; }); }).map(function (id) { return { id: id, name: id + ' (not configured)' }; })).map(function (q) {
        var selected = s.quotaSources || [];
        var checked = selected.includes(q.id);
        return h('label', { key: q.id, style: { display: 'block', margin: '6px 0' } },
          h('input', { type: 'checkbox', checked: checked, disabled: !checked && selected.length >= 4,
            onChange: function () { setS(Object.assign({}, s, { quotaSources: checked ? selected.filter(function (id) { return id !== q.id; }) : selected.concat(q.id) })); } }), ' ', q.name);
      })),
      h('h3', { style: { marginTop: 24 } }, 'Chart'),
      h('div', { style: st.card }, h('div', { style: st.row },
        h(ui.Field, { label: 'Other', style: { margin: 0 } }, h(ColorInput, { st: st, label: 'Colour of Other', value: s.otherColor, onChange: function (v) { setS(Object.assign({}, s, { otherColor: v })); } })),
        h(ui.Field, { label: 'Free space', style: { margin: 0 } }, h(ColorInput, { st: st, label: 'Colour of Free space', value: s.freeColor, onChange: function (v) { setS(Object.assign({}, s, { freeColor: v })); } })),
        h(ui.Field, { label: 'Scan every (minutes)', style: { margin: 0 } }, h(ui.Input, { type: 'number', width: 12, min: 5, max: 1440, value: s.scanMinutes, onChange: function (e) { setS(Object.assign({}, s, { scanMinutes: Number(e.currentTarget.value) })); } })),
        h(ui.Field, { label: 'Network interface', description: 'For the Network gauge', style: { margin: 0 } }, h(ui.Input, { width: 14, value: s.network.interface, onChange: function (e) { setS(Object.assign({}, s, { network: Object.assign({}, s.network, { interface: e.currentTarget.value }) })); } })),
        h(ui.Field, { label: 'Link speed (Mbps)', style: { margin: 0 } }, h(ui.Input, { type: 'number', width: 14, value: s.network.speedMbps, onChange: function (e) { setS(Object.assign({}, s, { network: Object.assign({}, s.network, { speedMbps: Number(e.currentTarget.value) }) })); } })))),
      msg ? h(ui.Alert, Object.assign({ style: { marginTop: 16 } }, msg)) : null,
      h('div', { style: st.actions }, h(ui.Button, { icon: 'save', disabled: busy, onClick: save }, busy ? 'Saving…' : 'Save')),
      picking !== null ? h(FolderPicker, { st: st, name: s.categories[picking].name, close: function () { setPicking(null); },
        add: function (p) { var c = s.categories[picking]; if (c.paths.indexOf(p) < 0) setCat(picking, 'paths', c.paths.concat([p])); setPicking(null); } }) : null));
  }

  return { plugin: new data.AppPlugin().setRootPage(App) };
});
