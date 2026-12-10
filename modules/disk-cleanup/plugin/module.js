// Disk cleanup — Grafana app page (no build step). Rules: what each rule would free now, its limits,
// whether it runs on the schedule, Run now. History: past runs with what was removed.
define(['react', '@grafana/data', '@grafana/ui', '@grafana/runtime', 'rxjs'], function (React, data, ui, runtime, rxjs) {
  'use strict';
  var h = React.createElement;
  var useState = React.useState, useEffect = React.useEffect;
  var API = 'api/plugin-proxy/yousufbasir-diskcleanup-app/api';
  var WEEKDAYS = [['sun', 'Sunday'], ['mon', 'Monday'], ['tue', 'Tuesday'], ['wed', 'Wednesday'], ['thu', 'Thursday'], ['fri', 'Friday'], ['sat', 'Saturday']];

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
  function bytes(b) {
    if (b == null) return '–';
    if (b < 1048576) return Math.round(b / 1024) + ' KB';
    if (b < 1073741824) return Math.round(b / 1048576) + ' MB';
    return (b / 1073741824).toFixed(1) + ' GB';
  }
  function when(iso, tz) {
    try { return new Date(iso).toLocaleString('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); } catch (e) { return iso; }
  }
  function clone(x) { return JSON.parse(JSON.stringify(x)); }
  // Items that are only tidied (uv prune: the amount is known only at run time) are not counted as removals.
  function summary(items) {
    var del = items.filter(function (i) { return i.action !== 'prune'; }).length, tidy = items.length - del;
    if (!items.length) return 'nothing to remove';
    return [del ? del + ' item' + (del === 1 ? '' : 's') + ' to remove' : null, tidy ? tidy + ' to prune (size known after the run)' : null].filter(Boolean).join(' · ');
  }
  function idle(pv) { return pv && !pv.error && !pv.items.length; }
  function styles(t) {
    return {
      card: { border: '1px solid ' + t.colors.border.weak, borderRadius: t.shape.radius.default, padding: t.spacing(1.5, 2), background: t.colors.background.primary, marginBottom: t.spacing(1.5) },
      head: { display: 'flex', flexWrap: 'wrap', gap: t.spacing(1, 2), alignItems: 'center' },
      bar: { display: 'flex', flexWrap: 'wrap', gap: t.spacing(1), alignItems: 'center', marginBottom: t.spacing(2) },
      title: { flex: '1 1 200px', minWidth: 0, fontWeight: t.typography.fontWeightMedium },
      big: { fontSize: t.typography.h4.fontSize, fontWeight: t.typography.fontWeightMedium },
      muted: { color: t.colors.text.secondary },
      small: { color: t.colors.text.secondary, fontSize: t.typography.bodySmall.fontSize },
      params: { display: 'flex', flexWrap: 'wrap', gap: t.spacing(1, 2), alignItems: 'flex-end', marginTop: t.spacing(1) },
      items: { marginTop: t.spacing(1), maxHeight: 320, overflowY: 'auto', borderTop: '1px solid ' + t.colors.border.weak },
      item: { display: 'flex', flexWrap: 'wrap', gap: t.spacing(0.5, 2), padding: t.spacing(0.5, 0), borderBottom: '1px solid ' + t.colors.border.weak, fontSize: t.typography.bodySmall.fontSize, alignItems: 'center' },
      label: { flex: '1 1 220px', minWidth: 0, overflowWrap: 'anywhere', fontFamily: t.typography.fontFamilyMonospace },
      error: { color: t.colors.error.text },
    };
  }

  function Param(props) {
    var p = props.p, v = props.value, set = props.onChange;
    if (p.type === 'folders') return h(ui.Field, { label: p.label, style: { margin: 0, flex: '1 1 260px' } },
      h(ui.TextArea, { rows: 2, value: (v || []).join('\n'), onChange: function (e) { set(e.currentTarget.value.split('\n')); } }));
    if (p.type === 'number') return h(ui.Field, { label: p.label, style: { margin: 0 } },
      h(ui.Input, { type: 'number', width: 12, min: p.min, max: p.max, value: v, onChange: function (e) { set(e.currentTarget.value === '' ? '' : Number(e.currentTarget.value)); } }));
    return h(ui.Field, { label: p.label, style: { margin: 0, flex: p.type === 'folder' ? '2 1 260px' : '1 1 140px' } },
      h(ui.Input, { value: v || '', placeholder: p.placeholder || '', onChange: function (e) { set(e.currentTarget.value); } }));
  }

  function Rule(props) {
    var r = props.rule, kind = props.kind, pv = props.preview, st = props.st, tz = props.tz;
    var _o = useState(false), open = _o[0], setOpen = _o[1];
    var _s = useState({}), sel = _s[0], setSel = _s[1];
    var items = pv && pv.items || [];
    var chosen = items.filter(function (i) { return sel[i.path]; });
    var last = props.lastResult;
    return h('div', { style: st.card },
      h('div', { style: st.head },
        kind.manual ? h('span', { style: st.small, title: 'Never runs on the schedule' }, 'Manual') :
          h(ui.Switch, { 'aria-label': 'Run ' + r.name + ' on the schedule', value: r.enabled, onChange: function () { props.update(function (x) { x.enabled = !x.enabled; }); } }),
        h('div', { style: st.title },
          kind.multiple ? h(ui.Input, { 'aria-label': 'Name', value: r.name, onChange: function (e) { var v = e.currentTarget.value; props.update(function (x) { x.name = v; }); } }) : r.name,
          h('div', { style: st.small }, kind.description)),
        h('div', { style: { textAlign: 'right', minWidth: 120 } },
          h('div', { style: st.big }, pv ? (pv.error ? '–' : items.length && !pv.bytes && items.every(function (i) { return i.action === 'prune'; }) ? 'Prune' : bytes(pv.bytes)) : '…'),
          h('div', { style: st.small }, pv ? (pv.error ? h('span', { style: st.error }, pv.error) : summary(items)) : 'checking')),
        h('div', { style: { display: 'flex', gap: 8 } },
          items.length ? h(ui.Button, { size: 'sm', variant: 'secondary', icon: open ? 'angle-up' : 'angle-down', onClick: function () { setOpen(!open); } }, open ? 'Hide' : 'Show') : null,
          kind.manual ? h(ui.Button, { size: 'sm', variant: 'destructive', icon: 'trash-alt', disabled: props.busy || props.dirty || !chosen.length, onClick: function () { props.run(r, chosen.map(function (i) { return i.path; }), bytes(chosen.reduce(function (a, i) { return a + i.bytes; }, 0))); } }, 'Delete selected') :
            h(ui.Button, { size: 'sm', variant: 'destructive', icon: 'trash-alt', disabled: props.busy || props.dirty || !items.length, tooltip: props.dirty ? 'Save your changes first' : undefined, onClick: function () { props.run(r, null, bytes(pv.bytes)); } }, 'Run now'),
          kind.multiple ? h(ui.IconButton, { name: 'times', tooltip: 'Remove this rule', onClick: props.remove }) : null)),
      kind.params.length ? h('div', { style: st.params }, kind.params.map(function (p) {
        return h(Param, { key: p.key, p: p, value: r.params[p.key], onChange: function (v) { props.update(function (x) { x.params[p.key] = v; }); } });
      })) : null,
      pv && pv.note ? h('div', { style: Object.assign({ marginTop: 8 }, st.small) }, pv.note) : null,
      last ? h('div', { style: Object.assign({ marginTop: 4 }, st.small) }, 'Last run ' + when(last.at, tz) + ': freed ' + bytes(last.freedBytes) + (last.errors.length ? ' · ' : ''), last.errors.length ? h('span', { style: st.error }, last.errors.length + ' error(s)') : null) : null,
      open && items.length ? h('div', { style: st.items },
        kind.manual ? h('div', { style: st.item }, h(ui.Checkbox, { label: chosen.length ? chosen.length + ' selected' : 'Select all', value: chosen.length === items.length, indeterminate: chosen.length > 0 && chosen.length < items.length,
          onChange: function (e) { var on = e.currentTarget.checked, n = {}; items.forEach(function (i) { n[i.path] = on; }); setSel(n); } })) : null,
        items.map(function (i, n) {
          return h('div', { key: i.path || i.id || n, style: st.item },
            kind.manual ? h(ui.Checkbox, { 'aria-label': 'Select ' + i.label, value: Boolean(sel[i.path]), onChange: function (e) { var on = e.currentTarget.checked; setSel(function (s) { var x = Object.assign({}, s); x[i.path] = on; return x; }); } }) : null,
            h('span', { style: st.label, title: i.path || '' }, i.label),
            i.note ? h('span', { style: st.muted }, i.note) : null,
            h('span', null, i.action === 'prune' ? bytes(i.size) + ' · prune only' : bytes(i.bytes)));
        })) : null);
  }

  function History(props) {
    var st = props.st, tz = props.tz;
    var _r = useState(null), runs = _r[0], setRuns = _r[1];
    var _o = useState(null), open = _o[0], setOpen = _o[1];
    useEffect(function () { call('GET', '/history').then(function (r) { setRuns(r.runs); }, function () { setRuns([]); }); }, []);
    if (!runs) return h(ui.LoadingPlaceholder, { text: 'Loading…' });
    if (!runs.length) return h('p', { style: st.muted }, 'No runs yet.');
    return h('div', null, runs.map(function (run) {
      var isOpen = open === run.id;
      return h('div', { key: run.id, style: st.card },
        h('div', { style: st.head },
          h('div', { style: st.title }, when(run.startedAt, tz), h('div', { style: st.small }, (run.trigger === 'schedule' ? 'Scheduled' : 'Run by ' + run.user) + ' · ' + run.results.length + ' rule(s)')),
          h('div', { style: st.big }, bytes(run.freedBytes)),
          run.ok ? h(ui.Badge, { text: 'OK', color: 'green' }) : h(ui.Badge, { text: 'Errors', color: 'red' }),
          h(ui.Button, { size: 'sm', variant: 'secondary', icon: isOpen ? 'angle-up' : 'angle-down', onClick: function () { setOpen(isOpen ? null : run.id); } }, isOpen ? 'Hide' : 'Details')),
        isOpen ? h('div', { style: st.items }, run.results.map(function (r) {
          return h('div', { key: r.rule, style: Object.assign({}, st.item, { display: 'block' }) },
            h('div', null, h('strong', null, r.name), ' · freed ' + bytes(r.freedBytes) + ' · ' + r.removedCount + ' removed'),
            r.removed.length ? h('div', { style: st.muted }, r.removed.join(', ') + (r.removedCount > r.removed.length ? ' …' : '')) : null,
            r.errors.map(function (e, i) { return h('div', { key: i, style: st.error }, e); }));
        })) : null);
    }));
  }

  function App() {
    var theme = ui.useTheme2(), st = styles(theme);
    var _s = useState(null), status = _s[0], setStatus = _s[1];
    var _f = useState(null), form = _f[0], setForm = _f[1];
    var _m = useState(null), msg = _m[0], setMsg = _m[1];
    var _b = useState(false), busy = _b[0], setBusy = _b[1];
    var _c = useState(null), confirm = _c[0], setConfirm = _c[1];
    var _q = useState(false), showQuiet = _q[0], setShowQuiet = _q[1];
    var tab = new URLSearchParams(useUrl().search).get('tab') === 'history' ? 'history' : 'rules';
    function setTab(t) { runtime.locationService.partial({ tab: t === 'rules' ? null : t }); }

    function load(resetForm) {
      return call('GET', '/status').then(function (r) { setStatus(r); if (resetForm) setForm(clone(r.settings)); return r; }, function (e) { setMsg({ severity: 'error', title: e.message }); });
    }
    useEffect(function () { load(true); }, []);
    var running = status && (status.running || status.previewing);
    useEffect(function () {
      if (!running) return;
      var t = setInterval(function () {
        load(false).then(function (r) {
          if (r && !r.running && status.running) setMsg({ severity: r.lastRun && r.lastRun.ok ? 'success' : 'warning', title: 'Cleanup finished: freed ' + bytes(r.lastRun && r.lastRun.freedBytes) + (r.lastRun && !r.lastRun.ok ? ' (some errors, see History)' : '') });
        });
      }, 2500);
      return function () { clearInterval(t); };
    }, [running, status && status.running && status.running.id]);
    if (!status || !form) return h(runtime.PluginPage, null, msg ? h(ui.Alert, msg) : h(ui.LoadingPlaceholder, { text: 'Loading…' }));

    var tz = status.settings.timezone;
    var dirty = JSON.stringify(form) !== JSON.stringify(status.settings);
    function update(fn) { var f = clone(form); fn(f); setForm(f); }
    function save() {
      setBusy(true); setMsg(null);
      call('PUT', '/settings', form).then(function () { return load(true); })
        .then(function () { setMsg({ severity: 'success', title: 'Saved. Checking what each rule would free…' }); }, function (e) { setMsg({ severity: 'error', title: e.message }); })
        .finally(function () { setBusy(false); });
    }
    function previewAll() { setBusy(true); call('POST', '/preview', {}).then(function () { return load(false); }).finally(function () { setBusy(false); }); }
    function startRun(c) {
      setConfirm(null); setBusy(true); setMsg(null);
      var body = c.rule ? { ids: [c.rule.id] } : {};
      if (c.only) { body.only = {}; body.only[c.rule.id] = c.only; }
      call('POST', '/run', body).then(function () { return load(false); }, function (e) { setMsg({ severity: 'error', title: e.message }); }).finally(function () { setBusy(false); });
    }
    var lastByRule = {};
    if (status.lastRun) status.lastRun.results.forEach(function (r) { lastByRule[r.rule] = Object.assign({ at: status.lastRun.finishedAt }, r); });
    var enabled = status.settings.rules.filter(function (r) { return r.enabled; });
    var total = enabled.reduce(function (a, r) { var p = status.previews[r.id]; return a + (p && p.bytes || 0); }, 0);
    var s = form.schedule;

    var tabs = h(ui.TabsBar, null,
      h(ui.Tab, { label: 'Rules', active: tab === 'rules', onChangeTab: function () { setTab('rules'); } }),
      h(ui.Tab, { label: 'History', active: tab === 'history', onChangeTab: function () { setTab('history'); } }));
    if (tab === 'history') return h(runtime.PluginPage, null, h('div', { style: { maxWidth: 1100 } }, tabs, h('div', { style: { height: 16 } }), h(History, { st: st, tz: tz })));

    var cur = status.running;
    // Rules with nothing to do right now go to a collapsed list at the bottom (still editable there).
    var quiet = form.rules.filter(function (r) { return idle(status.previews[r.id]); });
    function renderRules(wantQuiet) {
      return form.rules.map(function (r, idx) {
        if (idle(status.previews[r.id]) !== wantQuiet) return null;
        return h(Rule, {
          key: r.id, rule: r, kind: status.kinds[r.kind], preview: status.previews[r.id], lastResult: lastByRule[r.id], st: st, tz: tz, busy: busy || Boolean(cur), dirty: dirty,
          update: function (fn) { update(function (f) { fn(f.rules[idx]); }); },
          remove: function () { update(function (f) { f.rules.splice(idx, 1); }); },
          run: function (rule, only, size) { setConfirm({ rule: rule, only: only, size: size }); },
        });
      });
    }
    return h(runtime.PluginPage, null, h('div', { style: { maxWidth: 1100 } }, tabs, h('div', { style: { height: 16 } }),
      msg ? h(ui.Alert, { severity: msg.severity, title: msg.title, onRemove: function () { setMsg(null); } }) : null,
      cur ? h(ui.Alert, { severity: 'info', title: 'Cleaning up… ' + (cur.current ? (status.settings.rules.find(function (r) { return r.id === cur.current; }) || {}).name || cur.current : '') + ' (' + cur.results.length + ' done)' }) : null,
      h('div', { style: st.bar },
        h('span', { style: st.muted }, (status.nextRun ? 'Next run ' + when(status.nextRun, tz) : 'Schedule off') + ' · scheduled rules would free ' + bytes(total) + ' now · freed so far ' + bytes(status.freedTotal)),
        h('span', { style: { flex: 1 } }),
        h(ui.Button, { icon: 'sync', variant: 'secondary', disabled: busy || Boolean(running), onClick: previewAll }, status.previewing ? 'Checking…' : 'Check again'),
        h(ui.Button, { icon: 'trash-alt', variant: 'destructive', disabled: busy || Boolean(cur) || dirty || !enabled.length, onClick: function () { setConfirm({ rule: null, size: bytes(total) }); } }, 'Run scheduled rules now'),
        h(ui.Button, { icon: 'save', disabled: busy || !dirty, onClick: save }, 'Save')),

      h('div', { style: st.card }, h('div', { style: st.params },
        h(ui.Field, { label: 'Schedule', style: { margin: 0 } }, h(ui.RadioButtonGroup, { value: s.frequency, options: [{ label: 'Daily', value: 'daily' }, { label: 'Weekly', value: 'weekly' }, { label: 'Off', value: 'off' }], onChange: function (v) { update(function (f) { f.schedule.frequency = v; }); } })),
        s.frequency === 'weekly' ? h(ui.Field, { label: 'Day', style: { margin: 0 } }, h(ui.Select, { width: 18, value: s.weekday, options: WEEKDAYS.map(function (d) { return { label: d[1], value: d[0] }; }), onChange: function (o) { update(function (f) { f.schedule.weekday = o.value; }); } })) : null,
        s.frequency !== 'off' ? h(ui.Field, { label: 'Time', style: { margin: 0 } }, h(ui.Input, { type: 'time', width: 14, value: s.time, onChange: function (e) { var v = e.currentTarget.value; update(function (f) { f.schedule.time = v; }); } })) : null,
        h(ui.Field, { label: 'Time zone', style: { margin: 0 } }, h(ui.Input, { width: 20, value: form.timezone, onChange: function (e) { var v = e.currentTarget.value; update(function (f) { f.timezone = v; }); } })))),

      renderRules(false),
      quiet.length ? h('div', { style: st.bar },
        h(ui.Button, { variant: 'secondary', size: 'sm', icon: showQuiet ? 'angle-up' : 'angle-down', onClick: function () { setShowQuiet(!showQuiet); } },
          (showQuiet ? 'Hide ' : 'Show ') + quiet.length + ' rule' + (quiet.length === 1 ? '' : 's') + ' with nothing to do now'),
        h('span', { style: st.small }, quiet.map(function (r) { return r.name; }).join(', '))) : null,
      showQuiet ? renderRules(true) : null,
      h('div', { style: st.bar },
        h(ui.Button, { icon: 'plus', variant: 'secondary', onClick: function () {
          update(function (f) {
            var n = 1; while (f.rules.some(function (r) { return r.id === 'old-files-' + n; })) n++;
            f.rules.push({ id: 'old-files-' + n, kind: 'old-files', name: 'Old files ' + n, enabled: false, params: { folder: '', pattern: '*', olderThanDays: 30 } });
          });
        } }, 'Add an "Old files" rule')),
      h('p', { style: st.small }, 'Each rule only deletes inside its own folders. Project code, databases, Docker volumes, media and system folders are never touched. ' +
        'Switched-on rules run on the schedule; "Run now" runs one rule; Inactive node_modules only deletes what you tick. Every run is listed under History.'),

      confirm ? h(ui.ConfirmModal, {
        isOpen: true, title: confirm.rule ? (confirm.only ? 'Delete ' + confirm.only.length + ' folder(s)?' : 'Run ' + confirm.rule.name + '?') : 'Run all scheduled rules now?',
        body: 'About ' + confirm.size + ' will be freed. This cannot be undone.',
        confirmText: 'Delete', icon: 'trash-alt',
        onConfirm: function () { startRun(confirm); }, onDismiss: function () { setConfirm(null); },
      }) : null));
  }

  return { plugin: new data.AppPlugin().setRootPage(App) };
});
