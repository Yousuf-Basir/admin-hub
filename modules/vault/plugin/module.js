// Vault — Grafana app page. Plain AMD module (no build step); data comes from the
// private vault service through this plugin's Admin-only proxy route.
define(['react', '@grafana/data', '@grafana/ui', '@grafana/runtime', 'rxjs'], function (React, data, ui, runtime, rxjs) {
  'use strict';
  var h = React.createElement;
  var useState = React.useState, useEffect = React.useEffect, useMemo = React.useMemo, useCallback = React.useCallback;
  var API = 'api/plugin-proxy/yousufbasir-vault-app/api';
  var BASE = '/a/yousufbasir-vault-app';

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
    if (parts[0] === 'new') return { name: 'edit', id: null, autoAi: new URLSearchParams(loc.search).get('ai') === '1' };
    if (parts[0] === 'entry' && parts[1]) return parts[2] === 'edit' ? { name: 'edit', id: decodeURIComponent(parts[1]), autoAi: new URLSearchParams(loc.search).get('ai') === '1' } : { name: 'detail', id: decodeURIComponent(parts[1]) };
    return { name: 'list' };
  }
  function go(v, replace) {
    var path = v.name === 'detail' ? BASE + '/entry/' + encodeURIComponent(v.id) : v.name === 'edit' ? (v.id ? BASE + '/entry/' + encodeURIComponent(v.id) + '/edit' : BASE + '/new') + (v.autoAi ? '?ai=1' : '') : BASE;
    runtime.locationService[replace ? 'replace' : 'push'](path);
  }
  var lastEntry = null; // the entry just shown, so Edit opens without reading it again
  var editPushed = false; // Edit was opened from inside the page: leaving it steps Back instead of adding history
  function leaveEdit(fallback) { if (editPushed) { editPushed = false; runtime.locationService.getHistory().goBack(); } else go(fallback, true); }

  // Edit page opened by URL: read the entry first.
  function EditRoute(props) {
    var _e = useState(props.id && lastEntry && lastEntry.id === props.id ? lastEntry : null), entry = _e[0], setEntry = _e[1];
    var _r = useState(null), err = _r[0], setErr = _r[1];
    useEffect(function () { if (props.id && !entry) call('GET', '/entries/' + props.id).then(function (r) { setEntry(r.entry); }, function (e) { setErr(e.message); }); }, [props.id]);
    if (err) return h(ui.Alert, { severity: 'error', title: err });
    if (props.id && !entry) return h(ui.LoadingPlaceholder, { text: 'Loading…' });
    return h(Editor, Object.assign({}, props, { entry: props.id ? entry : null }));
  }
  var REVEAL_MS = 60000;

  function call(method, path, body) {
    return rxjs.lastValueFrom(runtime.getBackendSrv().fetch({ method: method, url: API + path, data: body, showErrorAlert: false, showSuccessAlert: false }))
      .then(function (r) { return r.data; })
      .catch(function (e) { throw new Error((e && e.data && (e.data.error || e.data.message)) || (e && e.statusText) || 'Request failed'); });
  }
  function when(iso) { var d = new Date(iso); return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); }
  function copy(text, done) {
    navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); });
  }

  function styles(t) {
    return {
      bar: { display: 'flex', flexWrap: 'wrap', gap: t.spacing(1, 2), alignItems: 'center', marginBottom: t.spacing(2) },
      row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: t.spacing(0.5, 2), width: '100%', padding: t.spacing(1.5, 2), marginBottom: t.spacing(1), border: '1px solid ' + t.colors.border.weak, borderRadius: t.shape.radius.default, background: t.colors.background.primary, cursor: 'pointer', textAlign: 'left', color: 'inherit', font: 'inherit' },
      title: { fontWeight: t.typography.fontWeightMedium, flex: '1 1 240px', minWidth: 0, overflowWrap: 'anywhere' },
      muted: { color: t.colors.text.secondary },
      small: { color: t.colors.text.secondary, fontSize: t.typography.bodySmall.fontSize },
      tags: { display: 'flex', flexWrap: 'wrap', gap: t.spacing(0.5) },
      field: { padding: t.spacing(1.5, 0), borderTop: '1px solid ' + t.colors.border.weak },
      label: { color: t.colors.text.secondary, fontSize: t.typography.bodySmall.fontSize, marginBottom: t.spacing(0.5) },
      value: { fontFamily: t.typography.fontFamilyMonospace, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', flex: '1 1 200px', minWidth: 0 },
      valueRow: { display: 'flex', gap: t.spacing(1), alignItems: 'flex-start' },
      actions: { display: 'flex', flexWrap: 'wrap', gap: t.spacing(1), marginTop: t.spacing(3) },
      editField: { display: 'grid', gridTemplateColumns: 'minmax(0,1fr)', gap: t.spacing(1), padding: t.spacing(1.5), marginBottom: t.spacing(1), border: '1px solid ' + t.colors.border.weak, borderRadius: t.shape.radius.default },
      editHead: { display: 'flex', gap: t.spacing(1), alignItems: 'center', flexWrap: 'wrap' },
      mono: { fontFamily: t.typography.fontFamilyMonospace },
      form: { maxWidth: 760 },
      paste: { padding: t.spacing(2), marginBottom: t.spacing(2), border: '1px dashed ' + t.colors.border.medium, borderRadius: t.shape.radius.default, background: t.colors.background.secondary },
    };
  }

  function Tags(props) {
    return props.tags.length ? h('div', { style: props.st.tags }, props.tags.map(function (t) { return h(ui.Tag, { key: t, name: t }); })) : null;
  }

  function List(props) {
    var st = props.st;
    var _q = useState(''), q = _q[0], setQ = _q[1];
    var words = q.toLowerCase().split(/\s+/).filter(Boolean);
    var items = props.entries.filter(function (e) {
      var hay = [e.title].concat(e.tags, e.labels).join('\n').toLowerCase();
      return words.every(function (w) { return hay.indexOf(w) >= 0; });
    });
    return h('div', null,
      h('div', { style: st.bar },
        h('div', { style: { flex: '1 1 260px', maxWidth: 480 } }, h(ui.Input, { autoFocus: true, placeholder: 'Search titles, tags or field names', value: q, onChange: function (e) { setQ(e.currentTarget.value); }, prefix: h(ui.Icon, { name: 'search' }) })),
        h(ui.Button, { icon: 'plus', onClick: props.add }, 'New entry'),
        h('span', { style: st.muted }, items.length + (items.length === props.entries.length ? '' : ' of ' + props.entries.length) + ' entr' + (props.entries.length === 1 ? 'y' : 'ies'))),
      items.length === 0 ? h(ui.EmptyState, { variant: props.entries.length ? 'not-found' : 'call-to-action', message: props.entries.length ? 'Nothing matches' : 'The vault is empty' }) :
        items.map(function (e) {
          return h('button', { key: e.id, type: 'button', style: st.row, onClick: function () { props.open(e.id); } },
            h('div', { style: st.title }, e.title, h('div', { style: st.small }, e.labels.join(' · '))),
            h(Tags, { tags: e.tags, st: st }),
            h('span', { style: st.small }, 'Updated ' + when(e.updatedAt)));
        }));
  }

  function FieldValue(props) {
    var st = props.st, f = props.field;
    var _s = useState(!f.secret), shown = _s[0], setShown = _s[1];
    var _c = useState(''), msg = _c[0], setMsg = _c[1];
    useEffect(function () {
      if (!shown || !f.secret) return;
      var t = setTimeout(function () { setShown(false); }, REVEAL_MS);
      return function () { clearTimeout(t); };
    }, [shown]);
    return h('div', { style: st.field },
      h('div', { style: st.label }, f.label),
      h('div', { style: st.valueRow },
        h('div', { style: st.value, 'data-testid': 'value' }, shown ? f.value : '••••••••••••'),
        f.secret ? h(ui.IconButton, { name: shown ? 'eye-slash' : 'eye', tooltip: shown ? 'Hide' : 'Show for 60 seconds', onClick: function () { setShown(!shown); } }) : null,
        h(ui.IconButton, { name: 'copy', tooltip: msg || 'Copy', onClick: function () { copy(f.value, function (ok) { setMsg(ok ? 'Copied' : 'Copy failed'); setTimeout(function () { setMsg(''); }, 1500); }); } })));
  }

  function Detail(props) {
    var st = props.st;
    var _e = useState(null), entry = _e[0], setEntry = _e[1];
    var _r = useState(null), err = _r[0], setErr = _r[1];
    var _d = useState(false), confirm = _d[0], setConfirm = _d[1];
    useEffect(function () {
      call('GET', '/entries/' + props.id).then(function (r) { setEntry(r.entry); }, function (e) { setErr(e.message); });
      return function () { setEntry(null); }; // drop values when leaving
    }, [props.id]);
    if (err) return h('div', null, h(ui.Alert, { severity: 'error', title: 'Could not open this entry' }, err), h(ui.Button, { variant: 'secondary', icon: 'arrow-left', onClick: props.back }, 'Back'));
    if (!entry) return h(ui.LoadingPlaceholder, { text: 'Loading…' });
    return h('div', { style: st.form },
      h(ui.Button, { variant: 'secondary', fill: 'text', icon: 'arrow-left', onClick: props.back }, 'All entries'),
      h('h2', { style: { marginTop: 8, overflowWrap: 'anywhere' } }, entry.title),
      h('div', { style: st.bar }, h(Tags, { tags: entry.tags, st: st }), h('span', { style: st.small }, 'Updated ' + when(entry.updatedAt) + ' · created ' + when(entry.createdAt))),
      entry.fields.map(function (f, i) { return h(FieldValue, { key: i, field: f, st: st }); }),
      h('div', { style: st.actions },
        h(ui.Button, { icon: 'pen', onClick: function () { props.edit(entry); } }, 'Edit'),
        props.ai ? h(ui.Button, { variant: 'secondary', icon: 'bolt', onClick: function () { props.edit(entry, true); } }, 'Reformat with AI') : null,
        h(ui.Button, { variant: 'destructive', icon: 'trash-alt', onClick: function () { setConfirm(true); } }, 'Delete')),
      h(ui.ConfirmModal, { isOpen: confirm, title: 'Delete "' + entry.title + '"?', body: 'This permanently removes the entry and all its fields.', confirmText: 'Delete permanently', icon: 'trash-alt',
        onDismiss: function () { setConfirm(false); },
        onConfirm: function () { call('DELETE', '/entries/' + entry.id).then(function () { props.deleted(); }, function (e) { setConfirm(false); setErr(e.message); }); } }));
  }

  var BLANK = [{ label: 'Username', value: '', secret: false }, { label: 'Password', value: '', secret: true }];

  function asText(title, fields) {
    return (title ? 'Title: ' + title + '\n' : '') + fields.filter(function (f) { return f.value; }).map(function (f) {
      return f.value.indexOf('\n') >= 0 ? f.label + ':\n' + f.value : f.label + ': ' + f.value;
    }).join('\n');
  }

  function Editor(props) {
    var st = props.st, src = props.entry;
    var _n = useState(''), note = _n[0], setNote = _n[1];
    var _a = useState(false), aiBusy = _a[0], setAiBusy = _a[1];
    var _w = useState(null), aiMsg = _w[0], setAiMsg = _w[1];
    var _u = useState(null), undo = _u[0], setUndo = _u[1];
    var _o = useState(!src), noteOpen = _o[0], setNoteOpen = _o[1];
    var _t = useState(src ? src.title : ''), title = _t[0], setTitle = _t[1];
    var _g = useState(src ? src.tags.join(', ') : ''), tags = _g[0], setTags = _g[1];
    var _f = useState(src ? src.fields.map(function (f) { return Object.assign({}, f); }) : BLANK.map(function (f) { return Object.assign({}, f); })), fields = _f[0], setFields = _f[1];
    var _v = useState({}), shown = _v[0], setShown = _v[1];
    var _e = useState(null), err = _e[0], setErr = _e[1];
    var _b = useState(false), busy = _b[0], setBusy = _b[1];
    function set(i, k, v) { var n = fields.slice(); n[i] = Object.assign({}, n[i]); n[i][k] = v; setFields(n); }
    function move(i, d) { var n = fields.slice(), x = n[i]; n[i] = n[i + d]; n[i + d] = x; setFields(n); }
    // Send the pasted note (or, when reformatting, the current entry) to the AI; the result fills the form for review.
    function ai(text) {
      setAiBusy(true); setAiMsg(null); setErr(null);
      call('POST', '/format', { text: text }).then(function (r) {
        var x = r.result;
        setUndo({ title: title, tags: tags, fields: fields });
        setTitle(x.title);
        var merged = tags.split(',').map(function (t) { return t.trim(); }).filter(Boolean);
        x.tags.forEach(function (t) { if (merged.indexOf(t) < 0) merged.push(t); });
        setTags(merged.join(', '));
        setFields(x.fields); setShown({});
        setAiMsg({ severity: x.warnings.length ? 'warning' : 'success', title: x.warnings.length ? x.warnings[0] : 'Fields filled in. Check them, then Save; nothing is saved yet.' });
        setAiBusy(false);
      }, function (e) { setAiMsg({ severity: 'error', title: e.message }); setAiBusy(false); });
    }
    useEffect(function () { if (props.autoAi && src) ai(asText(src.title, src.fields)); }, []);
    function save() {
      var body = { title: title, tags: tags.split(',').map(function (t) { return t.trim(); }).filter(Boolean), fields: fields.filter(function (f) { return f.label.trim() || f.value; }) };
      setBusy(true); setErr(null);
      (src ? call('PUT', '/entries/' + src.id, body) : call('POST', '/entries', body))
        .then(function (r) { props.saved(r.entry.id); }, function (e) { setErr(e.message); setBusy(false); });
    }
    return h('div', { style: st.form },
      h(ui.Button, { variant: 'secondary', fill: 'text', icon: 'arrow-left', onClick: props.cancel }, 'Cancel'),
      h('h2', { style: { marginTop: 8 } }, src ? 'Edit entry' : 'New entry'),
      props.ai && noteOpen ? h('div', { style: st.paste },
        h(ui.Field, { label: src ? 'Paste text to replace the fields (optional)' : 'Paste a note (optional)', description: 'Any raw text about this credential. AI turns it into a title and fields; you review before saving.' },
          h(ui.TextArea, { 'aria-label': 'Raw note', rows: 6, value: note, spellCheck: false, autoComplete: 'off', style: st.mono, placeholder: 'e.g.  oracle vm ssh opc@1.2.3.4  pass hunter2  key in ~/.ssh/x', onChange: function (e) { setNote(e.currentTarget.value); } })),
        h('div', { style: st.editHead },
          h(ui.Button, { icon: aiBusy ? undefined : 'bolt', disabled: aiBusy || !note.trim(), onClick: function () { ai(note); } }, aiBusy ? h('span', null, h(ui.Spinner, { inline: true }), ' Formatting… up to a minute') : 'Fill fields with AI'),
          src ? h(ui.Button, { variant: 'secondary', fill: 'text', onClick: function () { setNoteOpen(false); } }, 'Close') : null)) : null,
      props.ai && src ? h('div', { style: st.editHead },
        h(ui.Button, { variant: 'secondary', icon: aiBusy ? undefined : 'bolt', disabled: aiBusy, onClick: function () { ai(asText(title, fields)); } }, aiBusy ? h('span', null, h(ui.Spinner, { inline: true }), ' Formatting…') : 'Reformat with AI'),
        !noteOpen ? h(ui.Button, { variant: 'secondary', fill: 'text', icon: 'file-alt', onClick: function () { setNoteOpen(true); } }, 'Paste new text instead') : null) : null,
      aiMsg ? h(ui.Alert, { severity: aiMsg.severity, title: aiMsg.title, style: { marginTop: 12 } },
        undo ? h(ui.Button, { size: 'sm', variant: 'secondary', icon: 'history', onClick: function () { setTitle(undo.title); setTags(undo.tags); setFields(undo.fields); setUndo(null); setAiMsg(null); } }, 'Undo AI changes') : null) : null,
      h(ui.Field, { label: 'Title', description: 'What this is, e.g. "Cloudflare API token" or "Oracle VM SSH"' }, h(ui.Input, { value: title, maxLength: 200, onChange: function (e) { setTitle(e.currentTarget.value); }, autoFocus: !src })),
      h(ui.Field, { label: 'Tags', description: 'Optional, comma separated' }, h(ui.Input, { value: tags, placeholder: 'work, dns', onChange: function (e) { setTags(e.currentTarget.value); } })),
      h('h4', { style: { marginTop: 16 } }, 'Fields'),
      fields.map(function (f, i) {
        var hidden = f.secret && !shown[i];
        return h('div', { key: i, style: st.editField },
          h('div', { style: st.editHead },
            h('div', { style: { flex: '1 1 200px' } }, h(ui.Input, { 'aria-label': 'Field name ' + (i + 1), placeholder: 'Field name (Password, API key, Host…)', value: f.label, maxLength: 100, onChange: function (e) { set(i, 'label', e.currentTarget.value); } })),
            h(ui.Checkbox, { label: 'Secret', value: f.secret, onChange: function (e) { set(i, 'secret', e.currentTarget.checked); } }),
            h(ui.IconButton, { name: 'arrow-up', tooltip: 'Move up', disabled: i === 0, onClick: function () { move(i, -1); } }),
            h(ui.IconButton, { name: 'arrow-down', tooltip: 'Move down', disabled: i === fields.length - 1, onClick: function () { move(i, 1); } }),
            h(ui.IconButton, { name: 'trash-alt', tooltip: 'Remove field', disabled: fields.length === 1, onClick: function () { setFields(fields.filter(function (_, k) { return k !== i; })); } })),
          h('div', { style: st.valueRow },
            // One multi-line box for every value (SSH keys, notes); hidden secrets are masked, not converted to a single-line password input that would drop line breaks.
            h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
              h(ui.TextArea, { 'aria-label': 'Value ' + (i + 1), placeholder: 'Value (multi-line is fine, e.g. SSH keys or notes)', rows: Math.min(10, Math.max(1, f.value.split('\n').length)), value: f.value, spellCheck: false, autoComplete: 'off',
                style: Object.assign({}, st.mono, hidden ? { WebkitTextSecurity: 'disc' } : null), onChange: function (e) { set(i, 'value', e.currentTarget.value); } })),
            f.secret ? h(ui.IconButton, { name: shown[i] ? 'eye-slash' : 'eye', tooltip: shown[i] ? 'Hide' : 'Show', onClick: function () { var n = Object.assign({}, shown); n[i] = !n[i]; setShown(n); } }) : null));
      }),
      h(ui.Button, { variant: 'secondary', icon: 'plus', size: 'sm', onClick: function () { setFields(fields.concat([{ label: '', value: '', secret: true }])); } }, 'Add field'),
      err ? h(ui.Alert, { severity: 'error', title: 'Not saved', style: { marginTop: 16 } }, err) : null,
      h('div', { style: st.actions },
        h(ui.Button, { icon: 'save', disabled: busy || aiBusy || !title.trim(), onClick: save }, busy ? 'Saving…' : 'Save'),
        h(ui.Button, { variant: 'secondary', onClick: props.cancel }, 'Cancel')));
  }

  function App() {
    var theme = ui.useTheme2();
    var st = useMemo(function () { return styles(theme); }, [theme]);
    var _l = useState(null), entries = _l[0], setEntries = _l[1];
    var _e = useState(null), err = _e[0], setErr = _e[1];
    var view = parseView(useUrl());
    var _ai = useState(false), aiOn = _ai[0], setAi = _ai[1];
    var load = useCallback(function () {
      setErr(null);
      call('GET', '/entries').then(function (r) { setEntries(r.entries); setAi(r.ai); }, function (e) { setErr(e.message); });
    }, []);
    useEffect(load, [load]);
    var list = function () { load(); go({ name: 'list' }); };
    var body;
    if (view.name === 'detail') body = h(Detail, { key: view.id, st: st, id: view.id, ai: aiOn, back: list, deleted: function () { load(); go({ name: 'list' }, true); }, edit: function (entry, autoAi) { lastEntry = entry; editPushed = true; go({ name: 'edit', id: entry && entry.id, autoAi: Boolean(autoAi) }); } });
    else if (view.name === 'edit') body = h(EditRoute, { key: (view.id || 'new') + view.autoAi, st: st, id: view.id, autoAi: view.autoAi, ai: aiOn,
      cancel: function () { leaveEdit(view.id ? { name: 'detail', id: view.id } : { name: 'list' }); },
      saved: function (id) { load(); lastEntry = null; if (view.id) leaveEdit({ name: 'detail', id: id }); else { editPushed = false; go({ name: 'detail', id: id }, true); } } });
    else if (err) body = h(ui.Alert, { severity: 'error', title: 'Could not open the vault' }, err, h('div', { style: { marginTop: 8 } }, h(ui.Button, { size: 'sm', onClick: load }, 'Try again')));
    else if (!entries) body = h(ui.LoadingPlaceholder, { text: 'Loading…' });
    else body = h(List, { st: st, entries: entries, open: function (id) { go({ name: 'detail', id: id }); }, add: function () { editPushed = true; go({ name: 'edit', id: null }); } });
    return h(runtime.PluginPage, null, body);
  }

  return { plugin: new data.AppPlugin().setRootPage(App) };
});
