// Media cleanup — Grafana app page. Plain AMD module: Grafana supplies React and
// its UI libraries, so there is no build step. All data comes from the private
// cleanup service through this plugin's Grafana proxy route (Admin only).
define(['react', '@grafana/data', '@grafana/ui', '@grafana/runtime', 'rxjs'], function (React, data, ui, runtime, rxjs) {
  'use strict';
  var h = React.createElement;
  var useState = React.useState, useEffect = React.useEffect, useMemo = React.useMemo, useCallback = React.useCallback;
  var ID = 'yousufbasir-mediacleanup-app';
  var API = 'api/plugin-proxy/' + ID + '/api';
  var BASE = '/a/' + ID;

  // The view lives in the URL, so Back/Forward, reload and bookmarks work.
  function useUrl() {
    var _l = useState(runtime.locationService.getLocation()), loc = _l[0], setLoc = _l[1];
    useEffect(function () {
      return runtime.locationService.getHistory().listen(function (a) { setLoc(a && a.pathname === undefined && a.location ? a.location : a); });
    }, []);
    return loc;
  }
  function parseView(loc) {
    var parts = loc.pathname.slice(BASE.length).replace(/^\/+|\/+$/g, '').split('/');
    var q = new URLSearchParams(loc.search).get('q') || '';
    if (parts[0] === 'item' && parts[1]) return { name: 'detail', id: decodeURIComponent(parts[1]) };
    if (parts[0] === 'search') return { name: 'search', q: q, open: /^(movie|series)$/.test(parts[1]) && /^\d+$/.test(parts[2] || '') ? { type: parts[1], id: Number(parts[2]) } : null };
    if (parts[0] === 'downloads' || parts[0] === 'settings') return { name: parts[0] };
    return { name: 'list' };
  }
  function viewPath(v) {
    if (v.name === 'detail') return BASE + '/item/' + encodeURIComponent(v.id);
    if (v.name === 'search') return BASE + '/search' + (v.open ? '/' + v.open.type + '/' + v.open.id : '') + (v.q ? '?q=' + encodeURIComponent(v.q) : '');
    if (v.name === 'downloads' || v.name === 'settings') return BASE + '/' + v.name;
    return BASE;
  }
  function go(v, replace) { runtime.locationService[replace ? 'replace' : 'push'](viewPath(v)); }

  function call(method, path, body) {
    return rxjs.lastValueFrom(runtime.getBackendSrv().fetch({ method: method, url: API + path, data: body, showErrorAlert: false }))
      .then(function (r) { return r.data; })
      .catch(function (e) { throw new Error((e && e.data && (e.data.error || e.data.message)) || (e && e.statusText) || 'Request failed'); });
  }

  function bytes(b) {
    if (!b) return '0 B';
    var u = ['B', 'KiB', 'MiB', 'GiB', 'TiB'], i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
    return (b / Math.pow(1024, i)).toFixed(i >= 3 ? 2 : i ? 1 : 0) + ' ' + u[i];
  }

  var TYPE = { movie: 'Movie', series: 'Series', download: 'Download only', leftover: 'Unknown files' };
  var STATE = { downloading: 'Downloading', forcedDL: 'Downloading', metaDL: 'Getting file list', forcedMetaDL: 'Getting file list', stalledDL: 'Waiting for peers', queuedDL: 'Queued', checkingDL: 'Checking', stoppedDL: 'Paused', pausedDL: 'Paused', uploading: 'Seeding', forcedUP: 'Seeding', stalledUP: 'Seeding (idle)', queuedUP: 'Queued to seed', checkingUP: 'Checking', stoppedUP: 'Finished', pausedUP: 'Finished', error: 'Error', missingFiles: 'Files missing', moving: 'Moving' };
  var FILTERS = [{ label: 'All', value: 'all' }, { label: 'Movies', value: 'movie' }, { label: 'Series', value: 'series' }, { label: 'Downloads', value: 'download' }, { label: 'Unknown files', value: 'leftover' }];

  function styles(theme) {
    return {
      bar: { display: 'flex', flexWrap: 'wrap', gap: theme.spacing(2), alignItems: 'center', marginBottom: theme.spacing(2) },
      row: { display: 'flex', alignItems: 'center', gap: theme.spacing(1), padding: theme.spacing(1, 1.5), border: '1px solid ' + theme.colors.border.weak, borderRadius: theme.shape.radius.default, background: theme.colors.background.primary, marginBottom: theme.spacing(1) },
      rowOn: { borderColor: theme.colors.error.border, background: theme.colors.action.selected },
      check: { flex: '0 0 auto', display: 'flex', alignItems: 'center' },
      open: { flex: '1 1 auto', minWidth: 0, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(1, 2), background: 'none', border: 0, padding: theme.spacing(0.5, 0), cursor: 'pointer', textAlign: 'left', color: 'inherit', font: 'inherit' },
      selectBar: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(1, 2), padding: theme.spacing(1, 1.5), marginBottom: theme.spacing(1), minHeight: theme.spacing(5), position: 'sticky', top: 0, zIndex: 2, background: theme.colors.background.canvas },
      track: { height: 6, borderRadius: 3, background: theme.colors.background.secondary, marginTop: theme.spacing(0.5), overflow: 'hidden' },
      fill: { height: '100%', background: theme.colors.error.main, transition: 'width 300ms' },
      jobRow: { padding: theme.spacing(1, 0), borderTop: '1px solid ' + theme.colors.border.weak },
      jobHead: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(1) },
      steps: { listStyle: 'none', padding: theme.spacing(0.5, 0, 0, 3), margin: 0 },
      step: { display: 'flex', gap: theme.spacing(1), alignItems: 'baseline', padding: '2px 0' },
      ok: theme.colors.success.text, bad: theme.colors.error.text,
      title: { fontWeight: theme.typography.fontWeightMedium, flex: '1 1 260px', minWidth: 0, overflowWrap: 'anywhere' },
      muted: { color: theme.colors.text.secondary },
      size: { flex: '0 0 auto', fontVariantNumeric: 'tabular-nums', textAlign: 'right', minWidth: '110px' },
      badges: { display: 'flex', flexWrap: 'wrap', gap: theme.spacing(0.5) },
      section: { marginTop: theme.spacing(3) },
      season: { border: '1px solid ' + theme.colors.border.weak, borderRadius: theme.shape.radius.default, padding: theme.spacing(1, 2), marginBottom: theme.spacing(1) },
      episode: { display: 'flex', gap: theme.spacing(1), alignItems: 'center', padding: theme.spacing(0.5, 0, 0.5, 3), flexWrap: 'wrap' },
      files: { fontFamily: theme.typography.fontFamilyMonospace, fontSize: theme.typography.bodySmall.fontSize, overflowWrap: 'anywhere', margin: theme.spacing(1, 0, 0, 2), padding: 0 },
      stat: { fontSize: theme.typography.h3.fontSize, fontWeight: theme.typography.fontWeightMedium },
      actions: { display: 'flex', gap: theme.spacing(1), flexWrap: 'wrap', marginTop: theme.spacing(3) },
      formRow: { display: 'flex', flexWrap: 'wrap', gap: theme.spacing(1, 2), marginTop: theme.spacing(1) },
    };
  }

  function useTheme() { return ui.useTheme2(); }
  var currentTheme = null;
  function theme() { return currentTheme; }

  function Badges(props) {
    var s = props.sources, out = [];
    if (s.radarr) out.push(h(ui.Badge, { key: 'r', text: 'Radarr', color: 'orange' }));
    if (s.sonarr) out.push(h(ui.Badge, { key: 's', text: 'Sonarr', color: 'blue' }));
    if (s.jellyfin) out.push(h(ui.Badge, { key: 'j', text: 'Jellyfin', color: 'purple' }));
    if (s.downloads) out.push(h(ui.Badge, { key: 'q', text: s.downloads === 1 ? 'qBittorrent' : 'qBittorrent ×' + s.downloads, color: 'green' }));
    if (s.leftovers) out.push(h(ui.Badge, { key: 'l', text: 'Unknown files', color: 'red' }));
    return h('div', { style: props.st.badges }, out);
  }

  function sum(list, f) { return list.reduce(function (n, x) { return n + (x[f] || 0); }, 0); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function samePlan(a, b) {
    return a.reclaimableBytes === b.reclaimableBytes && JSON.stringify(a.files.map(function (f) { return f.path; })) === JSON.stringify(b.files.map(function (f) { return f.path; }));
  }

  function List(props) {
    var st = props.st;
    var _f = useState('all'), filter = _f[0], setFilter = _f[1];
    var _q = useState(''), query = _q[0], setQuery = _q[1];
    var _s = useState({}), sel = _s[0], setSel = _s[1];
    var items = props.items.filter(function (i) {
      return (filter === 'all' || i.type === filter) && (!query || i.title.toLowerCase().indexOf(query.toLowerCase()) >= 0);
    });
    var selectable = items.filter(function (i) { return !i.blocked.length; });
    var chosen = props.items.filter(function (i) { return sel[i.id]; });
    var allOn = selectable.length > 0 && selectable.every(function (i) { return sel[i.id]; });
    function setOne(id, v) { var n = Object.assign({}, sel); if (v) n[id] = true; else delete n[id]; setSel(n); }
    function setAll(v) { var n = Object.assign({}, sel); selectable.forEach(function (i) { if (v) n[i.id] = true; else delete n[i.id]; }); setSel(n); }
    var total = sum(props.items, 'sizeBytes');
    return h('div', null,
      h('div', { style: st.bar },
        h('div', null, h('div', { style: st.muted }, 'Media on disk'), h('div', { style: st.stat }, bytes(total))),
        h('div', null, h('div', { style: st.muted }, 'Titles'), h('div', { style: st.stat }, String(props.items.length)))),
      h('div', { style: st.bar },
        h(ui.RadioButtonGroup, { options: FILTERS, value: filter, onChange: setFilter, size: 'sm' }),
        h('div', { style: { flex: '1 1 220px', maxWidth: '360px' } }, h(ui.Input, { placeholder: 'Search titles', value: query, onChange: function (e) { setQuery(e.currentTarget.value); }, prefix: h(ui.Icon, { name: 'search' }) })),
        h(ui.Button, { variant: 'secondary', icon: 'sync', onClick: props.reload, size: 'sm' }, 'Refresh')),
      h('div', { style: st.selectBar },
        h(ui.Checkbox, { label: chosen.length ? chosen.length + ' selected · ' + bytes(sum(chosen, 'reclaimableBytes')) + ' to free' : 'Select all', value: allOn, indeterminate: !allOn && chosen.length > 0, disabled: !selectable.length, onChange: function (e) { setAll(e.currentTarget.checked); } }),
        chosen.length ? h(ui.Button, { variant: 'destructive', icon: 'trash-alt', size: 'sm', onClick: function () { props.remove(chosen.map(function (i) { return { itemId: i.id, title: i.title, scope: 'all' }; }), function () { setSel({}); }); } }, 'Delete ' + chosen.length + ' selected') : null,
        chosen.length ? h(ui.Button, { variant: 'secondary', fill: 'text', size: 'sm', onClick: function () { setSel({}); } }, 'Clear') : null),
      items.length === 0 ? h(ui.EmptyState, { variant: 'not-found', message: 'No titles match' }) :
        items.map(function (i) {
          var blocked = i.blocked.length > 0;
          return h('div', { key: i.id, style: Object.assign({}, st.row, sel[i.id] ? st.rowOn : null) },
            h('div', { style: st.check }, h(ui.Checkbox, { 'aria-label': 'Select ' + i.title, value: Boolean(sel[i.id]), disabled: blocked, onChange: function (e) { setOne(i.id, e.currentTarget.checked); } })),
            h('button', { type: 'button', style: st.open, onClick: function () { props.open(i.id); }, title: i.type === 'series' ? 'Open to delete single seasons or episodes' : 'Open details' },
              h('div', { style: st.title }, i.title, i.year ? h('span', { style: st.muted }, ' (' + i.year + ')') : null,
                h('div', { style: st.muted }, TYPE[i.type] || i.type, i.type === 'series' ? ' · open to pick episodes' : '', blocked ? ' · cannot be deleted here' : '')),
              h(Badges, { sources: i.sources, st: st }),
              h('div', { style: st.size }, i.sizeBytes ? bytes(i.sizeBytes) : h('span', { style: st.muted }, 'Nothing on disk'))),
            h(ui.IconButton, { name: 'trash-alt', size: 'lg', variant: 'destructive', disabled: blocked, tooltip: blocked ? i.blocked.join(' ') : 'Delete ' + i.title, onClick: function () { props.remove([{ itemId: i.id, title: i.title, scope: 'all' }], function () { setOne(i.id, false); }); } }));
        }));
  }

  function Detail(props) {
    var st = props.st;
    var _d = useState(null), d = _d[0], setD = _d[1];
    var _e = useState(null), error = _e[0], setError = _e[1];
    var _m = useState('all'), mode = _m[0], setMode = _m[1];
    var _s = useState({}), picked = _s[0], setPicked = _s[1];
    useEffect(function () {
      call('GET', '/items/' + encodeURIComponent(props.id)).then(setD, function (e) { setError(e.message); });
    }, [props.id]);
    if (error) return h('div', null, h(ui.Alert, { severity: 'error', title: 'Could not load this title' }, error), h(ui.Button, { variant: 'secondary', icon: 'arrow-left', onClick: props.back }, 'Back to list'));
    if (!d) return h(ui.LoadingPlaceholder, { text: 'Loading…' });
    var item = d.item, seasons = d.detail.seasons, isSeries = item.type === 'series' && seasons.length > 0;
    var keys = Object.keys(picked).filter(function (k) { return picked[k]; });
    function toggle(k, v) { var n = Object.assign({}, picked); n[k] = v; setPicked(n); }
    function toggleSeason(s, v) { var n = Object.assign({}, picked); s.episodes.forEach(function (e) { n[e.key] = v; }); setPicked(n); }
    var label = mode === 'episodes' ? 'Delete ' + keys.length + ' episode' + (keys.length === 1 ? '' : 's') : isSeries ? 'Delete whole series' : 'Delete';
    return h('div', null,
      h(ui.Button, { variant: 'secondary', fill: 'text', icon: 'arrow-left', onClick: props.back }, 'All titles'),
      h('h2', { style: { marginTop: 8 } }, item.title, item.year ? h('span', { style: st.muted }, ' (' + item.year + ')') : null),
      h('div', { style: st.bar }, h('span', { style: st.muted }, TYPE[item.type] || item.type), h(Badges, { sources: item.sources, st: st }),
        h('span', null, bytes(item.sizeBytes) + ' on disk' + (item.reclaimableBytes < item.sizeBytes ? ' · ' + bytes(item.reclaimableBytes) + ' freed if deleted' : ''))),
      item.blocked.length ? h(ui.Alert, { severity: 'warning', title: 'This title cannot be deleted here' }, item.blocked.join(' ')) : null,
      d.detail.downloads.length ? h('div', { style: st.section }, h('h4', null, 'Downloads in qBittorrent'),
        d.detail.downloads.map(function (t, i) { return h('div', { key: i, style: st.episode }, h(ui.Icon, { name: 'download-alt' }), h('span', { style: { overflowWrap: 'anywhere' } }, t.name), h('span', { style: st.muted }, (STATE[t.state] || t.state) + (t.progress < 1 ? ' · ' + Math.round(t.progress * 100) + '%' : '') + (t.sizeBytes ? ' · ' + bytes(t.sizeBytes) : ' · nothing downloaded'))); })) : null,
      isSeries ? h('div', { style: st.section },
        h('h4', null, 'What to delete'),
        h(ui.RadioButtonGroup, { options: [{ label: 'Whole series', value: 'all' }, { label: 'Choose seasons or episodes', value: 'episodes' }], value: mode, onChange: setMode }),
        mode === 'episodes' ? h('div', { style: { marginTop: 12 } }, seasons.map(function (s) {
          var all = s.episodes.every(function (e) { return picked[e.key]; }), some = s.episodes.some(function (e) { return picked[e.key]; });
          return h('div', { key: s.season, style: st.season },
            h(ui.Checkbox, { label: (s.season === 0 ? 'Specials' : 'Season ' + s.season) + ' · ' + s.episodes.length + ' episode(s) · ' + bytes(sum(s.episodes, 'sizeBytes')), value: all, indeterminate: some && !all, onChange: function (e) { toggleSeason(s, e.currentTarget.checked); } }),
            s.episodes.map(function (e) {
              return h('div', { key: e.key, style: st.episode },
                h(ui.Checkbox, { value: Boolean(picked[e.key]), label: 'E' + e.episode + (e.title ? ' · ' + e.title : ''), onChange: function (ev) { toggle(e.key, ev.currentTarget.checked); } }),
                h('span', { style: st.muted }, e.onDisk ? bytes(e.sizeBytes) : 'file missing'));
            }));
        })) : null) : null,
      h('div', { style: st.actions },
        h(ui.Button, { variant: 'destructive', icon: 'trash-alt', disabled: item.blocked.length > 0 || (mode === 'episodes' && !keys.length),
          onClick: function () { props.remove([{ itemId: item.id, title: item.title, scope: mode, episodes: mode === 'episodes' ? keys : undefined }], props.back); } }, label)));
  }

  // One dialog for single and bulk deletes: confirm, then live progress, then the result.
  function DeleteDialog(props) {
    var st = props.st, reqs = props.requests;
    var _p = useState(null), plans = _p[0], setPlans = _p[1];
    var _e = useState([]), refused = _e[0], setRefused = _e[1];
    var _r = useState(null), results = _r[0], setResults = _r[1];
    var _x = useState(false), running = _x[0], setRunning = _x[1];
    var _o = useState(false), showFiles = _o[0], setShowFiles = _o[1];
    useEffect(function () {
      var ok = [], bad = [];
      reqs.reduce(function (chain, r) {
        return chain.then(function () {
          return call('POST', '/plans', { itemId: r.itemId, scope: r.scope, episodes: r.episodes })
            .then(function (x) { ok.push({ req: r, plan: x.plan }); }, function (e) { bad.push({ title: r.title, error: e.message }); });
        });
      }, Promise.resolve()).then(function () { setPlans(ok); setRefused(bad); });
    }, []);

    function runAll() {
      setRunning(true);
      var out = plans.map(function (x) { return { title: x.plan.title, status: 'waiting', steps: [] }; });
      setResults(out.slice());
      var update = function (i, v) { out[i] = Object.assign({}, out[i], v); setResults(out.slice()); };
      plans.reduce(function (chain, x, i) {
        return chain.then(function () {
          update(i, { status: 'running' });
          var plan = x.plan;
          // A long bulk delete can outlast a confirmation: re-check it, and go ahead only if it still covers exactly the same files.
          var fresh = Date.parse(plan.expiresAt) - Date.now() > 20000 ? Promise.resolve(plan) :
            call('POST', '/plans', { itemId: x.req.itemId, scope: x.req.scope, episodes: x.req.episodes }).then(function (r) {
              if (!samePlan(plan, r.plan)) throw new Error('This title changed since you confirmed; nothing was deleted');
              return r.plan;
            });
          return fresh.then(function (p) { return call('POST', '/plans/' + p.token + '/execute', {}); })
            .then(function (r) {
              var id = r.job.id;
              var poll = function () {
                return call('GET', '/jobs/' + id).then(function (j) {
                  update(i, { status: j.job.status, steps: j.job.steps, errors: j.job.errors, freedBytes: j.job.freedBytes });
                  return j.job.status === 'running' ? sleep(1000).then(poll) : null;
                });
              };
              return poll();
            })
            .catch(function (e) { update(i, { status: 'refused', errors: [e.message] }); });
        });
      }, Promise.resolve()).then(function () { setRunning(false); props.changed(); });
    }

    var finished = results && !running;
    var doneCount = results ? results.filter(function (r) { return r.status !== 'waiting' && r.status !== 'running'; }).length : 0;
    var title = reqs.length === 1 ? 'Delete "' + reqs[0].title + '"' : 'Delete ' + reqs.length + ' titles';
    var body;
    if (!plans) body = h(ui.LoadingPlaceholder, { text: 'Checking what will be deleted…' });
    else if (!results) {
      var files = [].concat.apply([], plans.map(function (x) { return x.plan.files; }));
      var warnings = [].concat.apply([], plans.map(function (x) { return x.plan.warnings.map(function (w) { return (plans.length > 1 ? x.plan.title + ': ' : '') + w; }); }));
      body = h('div', null,
        plans.length ? h('div', null,
          h('p', null, 'Removes ' + (plans.length === 1 ? (plans[0].plan.scope === 'episodes' ? plans[0].plan.episodes.length + ' episode(s) of this title' : 'this title') : 'these titles') + ' from Radarr/Sonarr, qBittorrent, Jellyfin and Seerr, and deletes the files from disk. This cannot be undone.'),
          h('div', { style: st.stat }, bytes(sum(plans.map(function (x) { return x.plan; }), 'reclaimableBytes')) + ' freed'),
          plans.length > 1 ? h('ul', { style: { paddingLeft: '1.5em', marginTop: 8 } }, plans.map(function (x, i) { return h('li', { key: i }, x.plan.title + ' · ' + bytes(x.plan.reclaimableBytes)); })) : null,
          warnings.map(function (w, i) { return h(ui.Alert, { key: i, severity: 'warning', title: w }); }),
          files.length ? h(ui.Button, { variant: 'secondary', fill: 'text', size: 'sm', icon: showFiles ? 'angle-down' : 'angle-right', onClick: function () { setShowFiles(!showFiles); } }, files.length + ' file(s) on disk') : null,
          showFiles ? h('ul', { style: st.files }, files.map(function (f, i) { return h('li', { key: i }, f.path + '  ·  ' + bytes(f.sizeBytes)); })) : null) : null,
        refused.map(function (r, i) { return h(ui.Alert, { key: 'r' + i, severity: 'error', title: r.title + ' cannot be deleted' }, r.error); }));
    } else {
      body = h('div', null,
        h('div', { style: { marginBottom: 12 } },
          h('div', { style: st.muted }, running ? 'Deleting… ' + doneCount + ' of ' + results.length + ' done' : 'Finished · ' + bytes(sum(results, 'freedBytes')) + ' freed'),
          h('div', { style: st.track }, h('div', { style: Object.assign({}, st.fill, { width: Math.round(((doneCount + (running ? 0.5 : 0)) / results.length) * 100) + '%' }) }))),
        results.map(function (r, i) {
          var icon = { waiting: h(ui.Icon, { name: 'clock-nine', style: st.muted }), running: h(ui.Spinner, { inline: true }), complete: h(ui.Icon, { name: 'check-circle', style: { color: st.ok } }), partial: h(ui.Icon, { name: 'exclamation-triangle', style: { color: st.bad } }), refused: h(ui.Icon, { name: 'times-circle', style: { color: st.bad } }) }[r.status];
          return h('div', { key: i, style: st.jobRow },
            h('div', { style: st.jobHead }, icon, h('strong', null, r.title), r.status === 'complete' ? h('span', { style: st.muted }, bytes(r.freedBytes) + ' freed') : null, r.status === 'partial' ? h('span', { style: { color: st.bad } }, 'Partly deleted') : null, r.status === 'refused' ? h('span', { style: { color: st.bad } }, 'Not deleted') : null),
            (r.status === 'running' || r.status === 'partial' || results.length === 1) && r.steps.length ? h('ul', { style: st.steps }, r.steps.map(function (s, k) {
              return h('li', { key: k, style: st.step }, s.status === 'running' ? h(ui.Spinner, { inline: true }) : h(ui.Icon, { name: s.status === 'done' ? 'check' : s.status === 'warning' ? 'exclamation-triangle' : 'times', style: { color: s.status === 'done' ? st.ok : st.bad } }),
                h('span', null, s.label, s.detail ? h('span', { style: st.muted }, ' · ' + s.detail) : null));
            })) : null,
            r.status === 'refused' && r.errors ? h('div', { style: st.muted }, r.errors.join(' ')) : null);
        }));
    }
    return h(ui.Modal, { title: title, isOpen: true, onDismiss: running ? function () {} : props.close, closeOnEscape: !running, closeOnBackdropClick: false },
      body,
      h(ui.Modal.ButtonRow, null,
        !results ? h(ui.Button, { variant: 'secondary', onClick: props.close }, 'Cancel') : null,
        !results ? h(ui.Button, { variant: 'destructive', icon: 'trash-alt', disabled: !plans || !plans.length, onClick: runAll }, 'Delete permanently') : null,
        finished ? h(ui.Button, { variant: 'primary', onClick: props.close }, 'Done') : null));
  }


  var APPS = [
    { id: 'radarr', name: 'Radarr', secret: 'apiKey', hint: 'http://radarr:7878' },
    { id: 'sonarr', name: 'Sonarr', secret: 'apiKey', hint: 'http://sonarr:8989' },
    { id: 'qbittorrent', name: 'qBittorrent', secret: 'password', user: true, hint: 'http://qbittorrent:8080' },
    { id: 'jellyfin', name: 'Jellyfin', secret: 'apiKey', hint: 'http://jellyfin:8096' },
    { id: 'seerr', name: 'Seerr', secret: 'apiKey', hint: 'http://seerr:5055' },
  ];

  function Settings(props) {
    var st = props.st;
    var _s = useState(null), s = _s[0], setS = _s[1];
    var _m = useState(''), mediaDir = _m[0], setMediaDir = _m[1];
    var _e = useState(null), msg = _e[0], setMsg = _e[1];
    var _b = useState(false), busy = _b[0], setBusy = _b[1];
    var _p = useState(''), at = _p[0], setAt = _p[1];
    var _f = useState(null), folders = _f[0], setFolders = _f[1];
    var _t = useState(null), tests = _t[0], setTests = _t[1];
    var _k = useState({}), keys = _k[0], setKeys = _k[1];
    useEffect(function () {
      call('GET', '/settings').then(function (r) { setS(r.settings); setMediaDir(r.mediaDir); }, function (e) { setMsg({ severity: 'error', title: e.message }); });
    }, []);
    useEffect(function () {
      setFolders(null);
      call('GET', '/settings/folders?path=' + encodeURIComponent(at)).then(function (r) { setFolders(r.folders); }, function (e) { setFolders([]); setMsg({ severity: 'error', title: e.message }); });
    }, [at]);
    if (!s) return msg ? h(ui.Alert, msg) : h(ui.LoadingPlaceholder, { text: 'Loading settings…' });
    function setApp(id, k, v) { var n = Object.assign({}, s); n.apps = Object.assign({}, s.apps); n.apps[id] = Object.assign({}, s.apps[id]); n.apps[id][k] = v; setS(n); }
    function addRoot(p) { if (s.roots.indexOf(p) < 0) setS(Object.assign({}, s, { roots: s.roots.concat([p]).sort() })); }
    function save() {
      setBusy(true); setMsg(null);
      var apps = {};
      APPS.forEach(function (a) {
        apps[a.id] = { url: s.apps[a.id].url || '' };
        if (a.user) apps[a.id].username = s.apps[a.id].username || '';
        if (keys[a.id]) apps[a.id][a.secret] = keys[a.id];
      });
      call('PUT', '/settings', { roots: s.roots, appPathPrefix: s.appPathPrefix, qualityProfile: s.qualityProfile, apps: apps }).then(function (r) {
        setS(r.settings); setKeys({}); setBusy(false); setMsg({ severity: 'success', title: 'Saved' }); props.saved();
      }, function (e) { setBusy(false); setMsg({ severity: 'error', title: e.message }); });
    }
    function test() { setTests(null); call('POST', '/settings/test', {}).then(function (r) { setTests(r.results); }, function (e) { setMsg({ severity: 'error', title: e.message }); }); }
    var crumbs = at ? at.split('/') : [];
    return h('div', { style: { maxWidth: 820 } },
      h('h3', null, 'Media folders'),
      h('p', { style: st.muted }, 'Choose the folders that hold downloads and library media. Only files inside them can be deleted. Mounted media folder: ', h('code', null, mediaDir || '?'), '.'),
      s.roots.length ? h('div', { style: st.badges }, s.roots.map(function (r) {
        return h(ui.Tag, { key: r, name: r + '  ✕', colorIndex: 5, onClick: function () { setS(Object.assign({}, s, { roots: s.roots.filter(function (x) { return x !== r; }) })); } });
      })) : h(ui.Alert, { severity: 'info', title: 'No folders chosen yet. Browse below and add the folders with your media.' }),
      h('div', { style: st.season },
        h('div', { style: Object.assign({}, st.episode, { padding: 0 }) },
          h(ui.Button, { size: 'sm', variant: 'secondary', fill: 'text', icon: 'home-alt', onClick: function () { setAt(''); } }, 'media'),
          crumbs.map(function (c, i) { return h(ui.Button, { key: i, size: 'sm', variant: 'secondary', fill: 'text', onClick: function () { setAt(crumbs.slice(0, i + 1).join('/')); } }, '/ ' + c); }),
          at ? h(ui.Button, { size: 'sm', icon: 'plus', onClick: function () { addRoot(at); } }, 'Add this folder') : null),
        folders === null ? h(ui.LoadingPlaceholder, { text: 'Reading…' }) : folders.length === 0 ? h('div', { style: st.muted }, 'No sub-folders') :
          folders.map(function (f) {
            var p = at ? at + '/' + f : f;
            return h('div', { key: f, style: st.episode },
              h(ui.Button, { size: 'sm', variant: 'secondary', fill: 'text', icon: 'folder', onClick: function () { setAt(p); } }, f),
              s.roots.indexOf(p) >= 0 ? h(ui.Badge, { text: 'added', color: 'green' }) : h(ui.Button, { size: 'sm', variant: 'secondary', icon: 'plus', onClick: function () { addRoot(p); } }, 'Add'));
          })),
      h(ui.Field, { label: 'Path the media apps use for this folder', description: 'Radarr, Sonarr, qBittorrent and Jellyfin report file paths inside their own containers, e.g. /data.' },
        h(ui.Input, { width: 30, value: s.appPathPrefix, onChange: function (e) { setS(Object.assign({}, s, { appPathPrefix: e.currentTarget.value })); } })),
      h(ui.Field, { label: 'Quality for new downloads', description: 'Radarr/Sonarr quality profile used by Search, e.g. HD-1080p or "HD - 720p/1080p".' },
        h(ui.Input, { width: 30, value: s.qualityProfile || 'HD-1080p', onChange: function (e) { setS(Object.assign({}, s, { qualityProfile: e.currentTarget.value })); } })),
      h('h3', { style: { marginTop: 24 } }, 'Media apps'),
      h('p', { style: st.muted }, 'Leave an address empty if you do not use that app. Keys are stored on the server and never shown again; leave a key empty to keep the saved one.'),
      APPS.map(function (a) {
        var conf = s.apps[a.id] || {}, saved = conf[a.secret + 'Set'], t = tests && tests[a.id];
        return h('div', { key: a.id, style: st.season },
          h('div', { style: Object.assign({}, st.episode, { padding: 0, justifyContent: 'space-between' }) }, h('strong', null, a.name),
            t ? h('span', { style: { color: t.ok ? theme().colors.success.text : t.ok === false ? theme().colors.error.text : theme().colors.text.secondary } }, t.message) : null),
          h('div', { style: st.formRow },
            h(ui.Field, { label: 'Address', style: { flex: '2 1 240px', margin: 0 } }, h(ui.Input, { placeholder: a.hint, value: conf.url || '', onChange: function (e) { setApp(a.id, 'url', e.currentTarget.value); } })),
            a.user ? h(ui.Field, { label: 'Username', style: { flex: '1 1 140px', margin: 0 } }, h(ui.Input, { value: conf.username || '', onChange: function (e) { setApp(a.id, 'username', e.currentTarget.value); } })) : null,
            h(ui.Field, { label: a.secret === 'password' ? 'Password' : 'API key', style: { flex: '2 1 200px', margin: 0 } },
              h(ui.Input, { type: 'password', autoComplete: 'new-password', placeholder: saved ? '•••••• saved' : 'not set', value: keys[a.id] || '', onChange: function (e) { var n = Object.assign({}, keys); n[a.id] = e.currentTarget.value; setKeys(n); } }))));
      }),
      msg ? h(ui.Alert, Object.assign({ style: { marginTop: 16 } }, msg)) : null,
      h('div', { style: st.actions },
        h(ui.Button, { icon: 'save', disabled: busy, onClick: save }, busy ? 'Saving…' : 'Save'),
        h(ui.Button, { variant: 'secondary', icon: 'plug', onClick: test }, 'Test connections')));
  }

  // Downloads: qBittorrent progress and whether Radarr/Sonarr imported each finished download.
  var PHASE = { downloading: 'Downloading', 'getting info': 'Getting info', stalled: 'Stalled', queued: 'Queued', checking: 'Checking', moving: 'Moving', seeding: 'Seeding', complete: 'Complete', paused: 'Paused', error: 'Error', unknown: 'Unknown' };
  var IMPORT = { imported: ['Imported', 'green'], importing: ['Importing', 'blue'], waiting: ['Waiting to import', 'blue'], blocked: ['Import blocked', 'orange'], failed: ['Import failed', 'red'], 'not imported': ['Not imported', 'orange'] };
  function speed(b) { return bytes(b) + '/s'; }
  function eta(s) { if (s == null) return null; if (s < 60) return s + ' s'; if (s < 3600) return Math.round(s / 60) + ' min'; if (s < 86400) return Math.floor(s / 3600) + ' h ' + Math.round((s % 3600) / 60) + ' min'; return Math.round(s / 86400) + ' days'; }

  function Downloads(props) {
    var st = props.st, theme = currentTheme;
    var _d = useState(null), d = _d[0], setD = _d[1];
    var _e = useState(null), err = _e[0], setErr = _e[1];
    var _f = useState('all'), filter = _f[0], setFilter = _f[1];
    var _c = useState(null), confirm = _c[0], setConfirm = _c[1];
    var _w = useState(null), working = _w[0], setWorking = _w[1];
    var _m = useState(null), msg = _m[0], setMsg = _m[1];
    function load() { return call('GET', '/downloads').then(function (r) { setD(r); setErr(null); }, function (e) { setErr(e.message); }); }
    // Refresh every 3 s while the tab is visible.
    useEffect(function () { load(); var t = setInterval(function () { if (!document.hidden) load(); }, 3000); return function () { clearInterval(t); }; }, []);
    function act(i, action, deleteFiles) {
      setConfirm(null); setWorking(i.hash); setMsg(null);
      call('POST', '/downloads/' + i.hash + '/' + action, { deleteFiles: Boolean(deleteFiles) })
        .then(function () { if (action === 'remove') setMsg({ severity: 'success', title: 'Removed ' + i.name + (deleteFiles ? ' and its files' : '') }); return load(); },
          function (e) { setMsg({ severity: 'error', title: e.message }); })
        .finally(function () { setWorking(null); });
    }
    if (err && !d) return h(ui.Alert, { severity: /not set up/.test(err) ? 'info' : 'error', title: err });
    if (!d) return h(ui.LoadingPlaceholder, { text: 'Reading qBittorrent…' });
    var active = d.items.filter(function (i) { return !i.done; }), finished = d.items.filter(function (i) { return i.done; });
    // Stuck fetching the file list for 30+ minutes counts too (a fresh magnet sits there briefly).
    var attention = d.items.filter(function (i) { return i.phase === 'error' || i.phase === 'stalled' || (i.phase === 'getting info' && Date.now() - Date.parse(i.addedAt) > 1800000) || (i.import && ['blocked', 'failed', 'not imported'].indexOf(i.import.state) >= 0); });
    var shown = filter === 'active' ? active : filter === 'finished' ? finished : filter === 'attention' ? attention : d.items;
    var bar = function (i) {
      var colour = i.phase === 'error' ? theme.colors.error.main : i.done ? theme.colors.success.main : i.phase === 'stalled' || i.stopped ? theme.colors.warning.main : theme.colors.primary.main;
      return h('div', { role: 'progressbar', 'aria-valuenow': Math.round(i.progress * 100), 'aria-valuemin': 0, 'aria-valuemax': 100, style: { height: 6, borderRadius: 3, background: theme.colors.background.secondary, overflow: 'hidden', marginTop: 6 } },
        h('div', { style: { width: (i.progress * 100).toFixed(1) + '%', height: '100%', background: colour } }));
    };
    return h('div', null,
      msg ? h(ui.Alert, { severity: msg.severity, title: msg.title, onRemove: function () { setMsg(null); } }) : null,
      err ? h(ui.Alert, { severity: 'warning', title: 'Last refresh failed: ' + err }) : null,
      d.warnings.length ? h(ui.Alert, { severity: 'warning', title: 'Import status may be incomplete' }, d.warnings.join(' · ')) : null,
      h('div', { style: st.bar },
        h('span', null, h(ui.Icon, { name: 'arrow-down' }), ' ', speed(d.transfer.down), '   ', h(ui.Icon, { name: 'arrow-up' }), ' ', speed(d.transfer.up)),
        h('span', { style: { color: theme.colors.text.secondary } }, active.length + ' downloading · ' + finished.length + ' finished' + (d.transfer.connection !== 'connected' ? ' · qBittorrent ' + d.transfer.connection : '')),
        h('span', { style: { flex: 1 } }),
        h(ui.RadioButtonGroup, { size: 'sm', value: filter, onChange: setFilter, options: [{ label: 'All', value: 'all' }, { label: 'Downloading', value: 'active' }, { label: 'Finished', value: 'finished' }, { label: 'Needs attention' + (attention.length ? ' (' + attention.length + ')' : ''), value: 'attention' }] })),
      shown.length ? null : h('div', { style: { color: theme.colors.text.secondary, padding: 16 } }, d.items.length ? 'Nothing here.' : 'No downloads in qBittorrent.'),
      shown.map(function (i) {
        var imp = i.import && IMPORT[i.import.state];
        var line = i.done
          ? [bytes(i.size), i.phase === 'seeding' ? 'seeding ' + speed(i.up) : null, 'ratio ' + i.ratio.toFixed(2), i.completedAt ? 'finished ' + new Date(i.completedAt).toLocaleString() : null]
          : [Math.floor(i.progress * 100) + '%', bytes(i.downloaded) + ' of ' + bytes(i.size), i.down ? speed(i.down) : null, eta(i.eta) ? eta(i.eta) + ' left' : null, i.seeds + ' seeds · ' + i.peers + ' peers'];
        var busy = working === i.hash;
        return h('div', { key: i.hash, style: Object.assign({}, st.row, { display: 'block', marginBottom: 8 }) },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' } },
            h('strong', { style: { flex: '1 1 260px', minWidth: 0, overflowWrap: 'anywhere' } }, i.name),
            h(ui.Badge, { text: PHASE[i.phase] || i.phase, color: i.phase === 'error' ? 'red' : i.phase === 'stalled' || i.phase === 'paused' ? 'orange' : i.done ? 'green' : 'blue' }),
            imp ? h(ui.Badge, { text: imp[0], color: imp[1], tooltip: i.import.message || undefined }) : i.done ? h(ui.Badge, { text: 'Not from Radarr/Sonarr', color: 'purple' }) : null,
            busy ? h(ui.Spinner, null) : null,
            i.phase !== 'error' ? (i.stopped
              ? h(ui.IconButton, { name: 'play', tooltip: 'Resume', disabled: busy, onClick: function () { act(i, 'resume'); } })
              : h(ui.IconButton, { name: 'pause', tooltip: 'Pause', disabled: busy, onClick: function () { act(i, 'pause'); } })) : null,
            h(ui.IconButton, { name: 'trash-alt', tooltip: 'Remove', disabled: busy, onClick: function () { setConfirm({ i: i, files: !i.done || !i.import || i.import.state === 'imported' }); } })),
          i.done ? null : bar(i),
          h('div', { style: { color: theme.colors.text.secondary, fontSize: theme.typography.bodySmall.fontSize, marginTop: 4 } }, line.filter(Boolean).join(' · ')),
          i.import && i.import.message ? h('div', { style: { color: theme.colors.warning.text, fontSize: theme.typography.bodySmall.fontSize, marginTop: 2 } }, i.import.message) : null);
      }),
      confirm ? h(ui.Modal, { title: 'Remove ' + confirm.i.name + '?', isOpen: true, onDismiss: function () { setConfirm(null); } },
        h('p', null, 'Removes it from qBittorrent.'),
        h(ui.Checkbox, { label: 'Also delete the downloaded files (' + bytes(confirm.i.done ? confirm.i.size : confirm.i.downloaded) + ')', value: confirm.files, onChange: function (e) { setConfirm(Object.assign({}, confirm, { files: e.currentTarget.checked })); } }),
        h('p', { style: { color: theme.colors.text.secondary, marginTop: 8 } },
          confirm.i.import && confirm.i.import.state === 'imported' ? 'It is already imported: the library copy stays (it is a separate hard link), so deleting these files frees little space.'
            : confirm.i.import ? 'Not imported yet: deleting the files means Radarr/Sonarr cannot import it, and may search for it again.' : ''),
        h(ui.Modal.ButtonRow, null,
          h(ui.Button, { variant: 'secondary', onClick: function () { setConfirm(null); } }, 'Cancel'),
          h(ui.Button, { variant: 'destructive', onClick: function () { act(confirm.i, 'remove', confirm.files); } }, confirm.files ? 'Remove and delete files' : 'Remove'))) : null);
  }

  // Search: find movies and series through Radarr/Sonarr and download them into the library.
  var STATUS = { 'in library': ['In library', 'green'], 'partly in library': ['Partly in library', 'blue'], downloading: ['Downloading', 'blue'], wanted: ['Wanted', 'orange'], 'not downloaded': ['Not downloaded', 'purple'] };
  function hoursAgo(h) { return h < 48 ? Math.round(h) + ' h' : Math.round(h / 24) + ' days'; }

  function Releases(props) {
    var theme = currentTheme;
    var _r = useState(null), r = _r[0], setR = _r[1];
    var _e = useState(null), err = _e[0], setErr = _e[1];
    var _b = useState(null), busy = _b[0], setBusy = _b[1];
    var _a = useState(false), all = _a[0], setAll = _a[1];
    useEffect(function () {
      call('GET', '/titles/' + props.type + '/' + props.id + '/releases' + (props.season ? '?season=' + props.season : '')).then(setR, function (e) { setErr(e.message); });
    }, []);
    if (err) return h(ui.Alert, { severity: 'error', title: 'Release search failed' }, err);
    if (!r) return h(ui.LoadingPlaceholder, { text: 'Asking the indexers through ' + (props.type === 'movie' ? 'Radarr' : 'Sonarr') + '… this can take up to a minute.' });
    var list = all ? r.releases : r.releases.filter(function (x) { return !x.rejected; });
    return h('div', null,
      h('div', { style: { display: 'flex', gap: 12, alignItems: 'center', margin: '8px 0' } },
        h('span', { style: { color: theme.colors.text.secondary } }, r.releases.length + ' releases' + (r.releases.length - list.length ? ' · ' + (r.releases.length - list.length) + ' hidden (not wanted by the quality profile)' : '')),
        r.releases.some(function (x) { return x.rejected; }) ? h(ui.Switch, { label: 'Show all', value: all, onChange: function () { setAll(!all); } }) : null,
        h('span', null, all ? 'Showing all' : '')),
      list.length ? null : h('div', { style: { color: theme.colors.text.secondary } }, 'Nothing usable found.'),
      list.map(function (x) {
        var rec = x.guid === r.recommended;
        return h('div', { key: x.guid, style: { border: '1px solid ' + (rec ? theme.colors.success.border : theme.colors.border.weak), borderRadius: 4, padding: 10, marginBottom: 6 } },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' } },
            rec ? h(ui.Badge, { text: 'Recommended', color: 'green', icon: 'star' }) : null,
            h(ui.Badge, { text: x.quality || 'Unknown', color: x.resolution === 1080 ? 'blue' : 'purple' }),
            h('span', { style: { flex: '1 1 260px', minWidth: 0, overflowWrap: 'anywhere', fontSize: theme.typography.bodySmall.fontSize } }, x.title),
            h(ui.Button, { size: 'sm', variant: rec ? 'primary' : 'secondary', icon: 'download-alt', disabled: Boolean(busy), onClick: function () {
              setBusy(x.guid);
              call('POST', '/titles/' + props.type + '/' + props.id + '/grab', { guid: x.guid, indexerId: x.indexerId, title: x.title }).then(function () { props.done('Sent "' + x.title + '" to qBittorrent'); }, function (e) { setBusy(null); setErr(e.message); });
            } }, busy === x.guid ? 'Sending…' : 'Download')),
          h('div', { style: { color: theme.colors.text.secondary, fontSize: theme.typography.bodySmall.fontSize, marginTop: 4 } },
            [bytes(x.size), x.seeders + ' seeders', hoursAgo(x.age) + ' old', x.indexer, x.languages.join(', '), x.fullSeason ? 'full season' : null].filter(Boolean).join(' · ')),
          x.rejected ? h('div', { style: { color: theme.colors.warning.text, fontSize: theme.typography.bodySmall.fontSize } }, x.reasons.join(' · ')) : null);
      }));
  }

  function Title(props) {
    var theme = currentTheme;
    var _t = useState(null), t = _t[0], setT = _t[1];
    var _e = useState(null), err = _e[0], setErr = _e[1];
    var _m = useState(null), msg = _m[0], setMsg = _m[1];
    var _b = useState(false), busy = _b[0], setBusy = _b[1];
    var _p = useState({}), pick = _p[0], setPick = _p[1];          // season numbers and episode ids
    var _r = useState(null), rel = _r[0], setRel = _r[1];          // { season } while choosing a release
    var _o = useState({}), open = _o[0], setOpen = _o[1];
    function load() { return call('GET', '/titles/' + props.type + '/' + props.id).then(setT, function (e) { setErr(e.message); }); }
    useEffect(function () { load(); }, []);
    function done(text) { setRel(null); setBusy(false); setPick({}); setMsg({ severity: 'success', title: text, text: 'Follow it in Downloads; it is imported into the library when finished.' }); load(); }
    function download(body) {
      setBusy(true); setMsg(null);
      call('POST', '/titles/' + props.type + '/' + props.id + '/download', body || {}).then(function (r) { done('Downloading ' + r.title + ' (' + r.what + ')'); }, function (e) { setBusy(false); setMsg({ severity: 'error', title: e.message }); });
    }
    if (err) return h(ui.Alert, { severity: 'error', title: err });
    if (!t) return h(ui.LoadingPlaceholder, { text: 'Loading…' });
    var st = STATUS[t.status] || [t.status, 'blue'];
    var seasons = {};
    (t.episodes || []).forEach(function (e) { (seasons[e.season] = seasons[e.season] || []).push(e); });
    var seasonNums = t.type === 'series' ? (t.episodes && t.episodes.length ? Object.keys(seasons).map(Number) : t.seasons) : [];
    var chosenSeasons = seasonNums.filter(function (n) { return pick['s' + n]; });
    var chosenEps = Object.keys(pick).filter(function (k) { return k[0] === 'e' && pick[k]; }).map(function (k) { return Number(k.slice(1)); });
    function toggle(k) { var n = Object.assign({}, pick); n[k] = !n[k]; setPick(n); }
    return h('div', null,
      h(ui.Button, { variant: 'secondary', fill: 'text', icon: 'arrow-left', onClick: props.back }, 'Back to results'),
      msg ? h(ui.Alert, { severity: msg.severity, title: msg.title, onRemove: function () { setMsg(null); } }, msg.text, msg.severity === 'success' ? h('div', { style: { marginTop: 8 } }, h(ui.Button, { size: 'sm', variant: 'secondary', icon: 'download-alt', onClick: props.goDownloads }, 'Open Downloads')) : null) : null,
      h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 16, marginTop: 8 } },
        t.poster ? h('img', { src: t.poster, alt: 'Poster of ' + t.title, style: { width: 160, borderRadius: 4, alignSelf: 'flex-start' } }) : null,
        h('div', { style: { flex: '1 1 300px', minWidth: 0 } },
          h('h3', { style: { margin: 0 } }, t.title, t.year ? h('span', { style: { color: theme.colors.text.secondary, fontWeight: 400 } }, ' (' + t.year + ')') : null),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', margin: '8px 0' } },
            h(ui.Badge, { text: t.type === 'movie' ? 'Movie' : 'Series', color: 'blue' }), h(ui.Badge, { text: st[0], color: st[1] }),
            t.runtime ? h('span', { style: { color: theme.colors.text.secondary } }, t.runtime + ' min') : null,
            t.genres.length ? h('span', { style: { color: theme.colors.text.secondary } }, t.genres.slice(0, 3).join(', ')) : null),
          h('p', { style: { color: theme.colors.text.secondary } }, t.overview),
          t.file ? h('p', null, 'In library: ' + (t.file.quality || 'file') + ' · ' + bytes(t.file.size)) : null,
          t.type === 'movie' && !rel ? h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            h(ui.Button, { icon: 'download-alt', disabled: busy || t.status === 'in library' || t.status === 'downloading', onClick: function () { download(); } }, busy ? 'Starting…' : 'Download best ' + t.profile),
            h(ui.Button, { variant: 'secondary', icon: 'list-ul', disabled: busy, onClick: function () { setRel({}); } }, 'Choose a release')) : null)),
      t.type === 'series' && !rel ? h('div', { style: { marginTop: 16 } },
        h('h4', null, 'Seasons'),
        seasonNums.map(function (n) {
          var eps = seasons[n] || [], have = eps.filter(function (e) { return e.hasFile; }).length;
          return h('div', { key: n, style: { borderTop: '1px solid ' + theme.colors.border.weak, padding: '6px 0' } },
            h('div', { style: { display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' } },
              h(ui.Checkbox, { label: 'Season ' + n, value: Boolean(pick['s' + n]), onChange: function () { toggle('s' + n); } }),
              eps.length ? h('span', { style: { color: theme.colors.text.secondary } }, have + ' of ' + eps.length + ' episodes in library') : null,
              h('span', { style: { flex: 1 } }),
              eps.length ? h(ui.Button, { size: 'sm', variant: 'secondary', fill: 'text', icon: open[n] ? 'angle-up' : 'angle-down', onClick: function () { var o = Object.assign({}, open); o[n] = !o[n]; setOpen(o); } }, 'Episodes') : null,
              h(ui.Button, { size: 'sm', variant: 'secondary', fill: 'text', icon: 'list-ul', onClick: function () { setRel({ season: n }); } }, 'Season releases')),
            open[n] ? eps.map(function (e) {
              return h('div', { key: e.id, style: { display: 'flex', gap: 8, alignItems: 'center', paddingLeft: 24 } },
                e.hasFile ? h(ui.Icon, { name: 'check', title: 'In library', style: { color: theme.colors.success.text } }) : h(ui.Checkbox, { value: Boolean(pick['e' + e.id]) || Boolean(pick['s' + n]), disabled: Boolean(pick['s' + n]), onChange: function () { toggle('e' + e.id); }, 'aria-label': 'Episode ' + e.number }),
                h('span', null, 'E' + String(e.number).padStart(2, '0') + ' ' + e.title), e.airDate ? h('span', { style: { color: theme.colors.text.secondary } }, e.airDate) : null);
            }) : null);
        }),
        h('div', { style: { marginTop: 12, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h(ui.Button, { icon: 'download-alt', disabled: busy || (!chosenSeasons.length && !chosenEps.length), onClick: function () { download({ seasons: chosenSeasons, episodeIds: chosenEps }); } },
            busy ? 'Starting…' : 'Download selected'),
          h('span', { style: { color: theme.colors.text.secondary } }, 'Sonarr finds the best ' + t.profile + ' release for each and imports it.' + (t.episodes && t.episodes.length ? '' : ' Single episodes can be picked after the first download.')))) : null,
      rel ? h('div', { style: { marginTop: 16 } },
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } }, h('h4', { style: { margin: 0 } }, 'Choose a release' + (rel.season ? ' · season ' + rel.season : '')), h(ui.Button, { size: 'sm', variant: 'secondary', fill: 'text', onClick: function () { setRel(null); } }, 'Cancel')),
        h(Releases, { type: t.type, id: t.id, season: rel.season, done: done })) : null);
  }

  function Search(props) {
    var theme = currentTheme;
    var s = props.state, set = props.setState, v = props.view;
    var _l = useState(false), loading = _l[0], setLoading = _l[1];
    var _e = useState(null), err = _e[0], setErr = _e[1];
    // The query is in the URL (?q=); fetch whenever it changes.
    useEffect(function () {
      if (!v.q || v.q === s.lastQ) return;
      setLoading(true); setErr(null);
      call('GET', '/search?q=' + encodeURIComponent(v.q)).then(function (r) { set({ q: v.q, results: r.results, warnings: r.errors, lastQ: v.q }); setLoading(false); }, function (e) { setErr(e.message); setLoading(false); });
    }, [v.q]);
    if (v.open) return h(Title, { key: v.open.type + v.open.id, type: v.open.type, id: v.open.id, goDownloads: function () { go({ name: 'downloads' }); }, back: function () { go({ name: 'search', q: v.q }); } });
    var input = s.typed !== undefined ? s.typed : (v.q || '');
    return h('div', null,
      h('form', { onSubmit: function (e) { e.preventDefault(); if (input.trim().length >= 2) go({ name: 'search', q: input.trim() }); }, style: { display: 'flex', gap: 8, marginBottom: 16, maxWidth: 640 } },
        h('div', { style: { flex: 1 } }, h(ui.Input, { autoFocus: !v.q, prefix: h(ui.Icon, { name: 'search' }), placeholder: 'Search movies and series', value: input, onChange: function (e) { set(Object.assign({}, s, { typed: e.currentTarget.value })); } })),
        h(ui.Button, { type: 'submit', disabled: loading || input.trim().length < 2 }, loading ? 'Searching…' : 'Search')),
      err ? h(ui.Alert, { severity: 'error', title: err }) : null,
      v.q && s.lastQ === v.q && (s.warnings || []).length ? h(ui.Alert, { severity: 'warning', title: 'Some results are missing' }, s.warnings.join(' · ')) : null,
      v.q && s.lastQ === v.q && s.results && !s.results.length ? h('div', { style: { color: theme.colors.text.secondary } }, 'No titles found.') : null,
      h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 16 } },
        (v.q && s.lastQ === v.q ? s.results || [] : []).map(function (r) {
          var st = STATUS[r.status] || [r.status, 'blue'];
          return h('button', { key: r.type + r.id, type: 'button', onClick: function () { go({ name: 'search', q: v.q, open: { type: r.type, id: r.id } }); },
            style: { textAlign: 'left', background: 'none', border: '1px solid ' + theme.colors.border.weak, borderRadius: 4, padding: 0, cursor: 'pointer', color: 'inherit', overflow: 'hidden' } },
            r.poster ? h('img', { src: r.poster, alt: '', loading: 'lazy', style: { width: '100%', aspectRatio: '2 / 3', objectFit: 'cover', display: 'block', background: theme.colors.background.secondary } })
              : h('div', { style: { width: '100%', aspectRatio: '2 / 3', display: 'flex', alignItems: 'center', justifyContent: 'center', background: theme.colors.background.secondary } }, h(ui.Icon, { name: 'film', size: 'xxl' })),
            h('div', { style: { padding: 8 } },
              h('div', { style: { fontWeight: 500, overflowWrap: 'anywhere' } }, r.title),
              h('div', { style: { color: theme.colors.text.secondary, fontSize: theme.typography.bodySmall.fontSize, margin: '2px 0 6px' } }, [r.type === 'movie' ? 'Movie' : 'Series', r.year].filter(Boolean).join(' · ')),
              h(ui.Badge, { text: st[0], color: st[1] })));
        })));
  }

  function App() {
    var theme = useTheme();
    var st = useMemo(function () { return styles(theme); }, [theme]);
    var _i = useState(null), items = _i[0], setItems = _i[1];
    var _e = useState(null), error = _e[0], setError = _e[1];
    var view = parseView(useUrl()), setView = go;
    var _d = useState(null), dialog = _d[0], setDialog = _d[1];
    var _n = useState(false), needsSetup = _n[0], setNeedsSetup = _n[1];
    var _q = useState({ q: '', results: null, lastQ: null }), search = _q[0], setSearch = _q[1]; // results kept while switching tabs
    var load = useCallback(function () {
      setError(null);
      call('GET', '/items').then(function (r) { setItems(r.items); setNeedsSetup(Boolean(r.needsSetup)); }, function (e) { setError(e.message); });
    }, []);
    useEffect(load, [load]);
    function remove(requests, after) { setDialog({ requests: requests, after: after, changed: false }); }
    currentTheme = theme;
    var body;
    if (view.name === 'search') body = h(Search, { view: view, state: search, setState: setSearch });
    else if (view.name === 'downloads') body = h(Downloads, { st: st });
    else if (view.name === 'settings') body = h(Settings, { st: st, saved: function () { setItems(null); load(); } });
    else if (view.name === 'detail') body = h(Detail, { st: st, id: view.id, remove: remove, back: function () { setView({ name: 'list' }); } });
    else if (needsSetup) body = h(ui.Alert, { severity: 'info', title: 'Set up Media Manager first' }, 'Choose your media folders and connect your media apps in Settings.', h('div', { style: { marginTop: 8 } }, h(ui.Button, { size: 'sm', icon: 'cog', onClick: function () { setView({ name: 'settings' }); } }, 'Open Settings')));
    else if (error) body = h(ui.Alert, { severity: 'error', title: 'Could not read the media stack' }, error, h('div', { style: { marginTop: 8 } }, h(ui.Button, { size: 'sm', onClick: load }, 'Try again')));
    else if (!items) body = h(ui.LoadingPlaceholder, { text: 'Reading Radarr, Sonarr, qBittorrent, Jellyfin and the disk…' });
    else body = h(List, { st: st, items: items, reload: function () { setItems(null); load(); }, remove: remove, open: function (id) { setView({ name: 'detail', id: id }); } });
    var tab = ['settings', 'downloads', 'search'].indexOf(view.name) >= 0 ? view.name : 'media';
    var tabs = h(ui.TabsBar, { style: { marginBottom: 16 } },
      h(ui.Tab, { label: 'Media', icon: 'film', active: tab === 'media', onChangeTab: function () { setView({ name: 'list' }); } }),
      h(ui.Tab, { label: 'Search', icon: 'search', active: tab === 'search', onChangeTab: function () { setView({ name: 'search', q: search.lastQ }); } }),
      h(ui.Tab, { label: 'Downloads', icon: 'download-alt', active: tab === 'downloads', onChangeTab: function () { setView({ name: 'downloads' }); } }),
      h(ui.Tab, { label: 'Settings', icon: 'cog', active: tab === 'settings', onChangeTab: function () { setView({ name: 'settings' }); } }));
    return h(runtime.PluginPage, null, tabs, body,
      dialog ? h(DeleteDialog, { key: 'dlg', st: st, requests: dialog.requests,
        changed: function () { dialog.changed = true; },
        close: function () { var d = dialog; setDialog(null); if (d.changed) { if (d.after) d.after(); load(); } } }) : null);
  }

  return { plugin: new data.AppPlugin().setRootPage(App) };
});
