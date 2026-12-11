// Backup — Grafana app page (no build step): connect Google Drive, set the
// passphrase and schedule, run a backup now, see history and the files in Drive.
define(['react', '@grafana/data', '@grafana/ui', '@grafana/runtime', 'rxjs'], function (React, data, ui, runtime, rxjs) {
  'use strict';
  var h = React.createElement;
  var useState = React.useState, useEffect = React.useEffect, useMemo = React.useMemo;
  var API = 'api/plugin-proxy/yousufbasir-backup-app/api';

  function call(method, path, body) {
    return rxjs.lastValueFrom(runtime.getBackendSrv().fetch({ method: method, url: API + path, data: body, showErrorAlert: false, showSuccessAlert: false }))
      .then(function (r) { return r.data; })
      .catch(function (e) { throw new Error((e && e.data && (e.data.error || e.data.message)) || (e && e.statusText) || 'Request failed'); });
  }
  function bytes(b) {
    if (!b) return '0 B';
    var u = ['B', 'KiB', 'MiB', 'GiB'], i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
    return (b / Math.pow(1024, i)).toFixed(i >= 2 ? 1 : 0) + ' ' + u[i];
  }
  function when(iso, tz) { try { return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: tz }); } catch (e) { return new Date(iso).toLocaleString(); } }
  function passphrase() {
    var words = 'amber anchor apple arrow aspen atlas bamboo basil beacon birch blaze bloom breeze cactus canyon cedar cobalt comet copper coral crane delta dune ember falcon fern fjord flint forest galaxy garnet glacier granite harbor hazel heron indigo iris jade jasper juniper kelp lagoon lantern lemon lilac lotus lunar maple marble meadow mesa mint monsoon mosaic nectar nimbus oasis olive onyx orbit orchid pebble pepper pine planet plum prairie quartz quill raven reef river saffron sage sapphire sequoia shadow sierra silver spruce summit tango thistle thunder timber topaz tundra velvet violet walnut willow zephyr'.split(' ');
    var a = new Uint32Array(6); crypto.getRandomValues(a);
    return Array.prototype.map.call(a, function (n) { return words[n % words.length]; }).join('-') + '-' + (a[0] % 90 + 10);
  }
  function styles(t) {
    return {
      card: { border: '1px solid ' + t.colors.border.weak, borderRadius: t.shape.radius.default, padding: t.spacing(2), marginBottom: t.spacing(2), background: t.colors.background.primary },
      row: { display: 'flex', flexWrap: 'wrap', gap: t.spacing(1, 2), alignItems: 'center' },
      muted: { color: t.colors.text.secondary },
      small: { color: t.colors.text.secondary, fontSize: t.typography.bodySmall.fontSize },
      list: { listStyle: 'none', margin: t.spacing(1, 0, 0), padding: 0 },
      item: { display: 'flex', flexWrap: 'wrap', gap: t.spacing(0.5, 2), padding: t.spacing(0.75, 0), borderTop: '1px solid ' + t.colors.border.weak },
      mono: { fontFamily: t.typography.fontFamilyMonospace, fontSize: t.typography.bodySmall.fontSize, overflowWrap: 'anywhere' },
      ok: { color: t.colors.success.text }, bad: { color: t.colors.error.text },
      code: { fontFamily: t.typography.fontFamilyMonospace, fontSize: t.typography.bodySmall.fontSize, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', background: t.colors.background.secondary, padding: t.spacing(1.5), borderRadius: t.shape.radius.default, margin: 0 },
    };
  }

  function App() {
    var theme = ui.useTheme2();
    var st = useMemo(function () { return styles(theme); }, [theme]);
    var _s = useState(null), status = _s[0], setStatus = _s[1];
    var _f = useState(null), files = _f[0], setFiles = _f[1];
    var _m = useState(null), msg = _m[0], setMsg = _m[1];
    var _e = useState(null), form = _e[0], setForm = _e[1];
    var _b = useState(false), busy = _b[0], setBusy = _b[1];
    var _p = useState(false), showPass = _p[0], setShowPass = _p[1];

    function load() {
      return call('GET', '/status').then(function (r) {
        setStatus(r);
        setForm(function (f) { return f || { clientId: r.settings.clientId, clientSecret: '', passphrase: '', time: r.settings.time, timezone: r.settings.timezone, keep: r.settings.keep, folderName: r.settings.folderName }; });
        if (r.settings.google) call('GET', '/files').then(function (x) { setFiles(x); }, function (e) { setFiles({ error: e.message }); });
        return r;
      }, function (e) { setMsg({ severity: 'error', title: e.message }); });
    }
    useEffect(function () {
      var q = new URLSearchParams(window.location.search);
      if (q.get('connected')) setMsg({ severity: 'success', title: 'Google Drive connected as ' + q.get('connected') });
      if (q.get('error')) setMsg({ severity: 'error', title: 'Could not connect Google Drive', text: q.get('error') });
      if (q.get('connected') || q.get('error')) runtime.locationService.partial({ connected: null, error: null }, true);
      load();
    }, []);
    // While a backup runs, poll until it finishes.
    useEffect(function () {
      if (!status || !status.running) return;
      var t = setInterval(function () { load().then(function (r) { if (r && !r.running) setMsg(r.history[0] && r.history[0].ok ? { severity: 'success', title: 'Backup uploaded: ' + r.history[0].name } : { severity: 'error', title: 'Backup failed', text: r.history[0] && r.history[0].error }); }); }, 2000);
      return function () { clearInterval(t); };
    }, [status && status.running]);

    if (!status || !form) return h(runtime.PluginPage, null, msg ? h(ui.Alert, msg, msg.text) : h(ui.LoadingPlaceholder, { text: 'Loading…' }));
    var s = status.settings, tz = s.timezone, g = s.google, last = status.history[0];
    var ready = g && s.passphraseSet;
    function set(k, v) { var n = Object.assign({}, form); n[k] = v; setForm(n); }
    function save() {
      setBusy(true); setMsg(null);
      call('PUT', '/settings', form).then(function () { setBusy(false); setForm(null); setMsg({ severity: 'success', title: 'Saved' }); load(); },
        function (e) { setBusy(false); setMsg({ severity: 'error', title: e.message }); });
    }
    function connect() { call('POST', '/oauth/start', {}).then(function (r) { window.location.href = r.url; }, function (e) { setMsg({ severity: 'error', title: e.message }); }); }
    function runNow() { setMsg(null); call('POST', '/run', {}).then(load, function (e) { setMsg({ severity: 'error', title: e.message }); }); }

    return h(runtime.PluginPage, null, h('div', { style: { maxWidth: 880 } },
      msg ? h(ui.Alert, { severity: msg.severity, title: msg.title, onRemove: function () { setMsg(null); } }, msg.text) : null,

      h('div', { style: st.card },
        h('div', { style: Object.assign({}, st.row, { justifyContent: 'space-between' }) },
          h('div', null, h('h4', { style: { margin: 0 } }, 'Google Drive'),
            g ? h('div', { style: st.muted }, 'Connected as ', h('strong', null, g.email), g.folderId ? h('span', null, ' · folder ', h('a', { href: 'https://drive.google.com/drive/folders/' + g.folderId, target: '_blank', rel: 'noreferrer', style: { textDecoration: 'underline' } }, s.folderName)) : null)
              : h('div', { style: st.muted }, s.clientId && s.clientSecretSet ? 'Not connected yet.' : 'Add your Google OAuth client in Settings below, then connect.')),
          h('div', { style: st.row },
            h(ui.Button, { icon: 'link', variant: g ? 'secondary' : 'primary', disabled: !(s.clientId && s.clientSecretSet), onClick: connect }, g ? 'Reconnect' : 'Connect Google Drive'),
            g ? h(ui.Button, { variant: 'secondary', fill: 'text', onClick: function () { call('POST', '/disconnect', {}).then(function () { setFiles(null); load(); }); } }, 'Disconnect') : null))),

      h('div', { style: st.card },
        h('div', { style: Object.assign({}, st.row, { justifyContent: 'space-between' }) },
          h('div', null, h('h4', { style: { margin: 0 } }, 'Backups'),
            h('div', { style: st.muted }, 'Daily at ' + s.time + ' (' + tz + ')' + (status.next ? ' · next ' + when(status.next, tz) : '') + ' · keeps the newest ' + s.keep)),
          h(ui.Button, { icon: status.running ? undefined : 'cloud-upload', disabled: !ready || status.running, onClick: runNow },
            status.running ? h('span', null, h(ui.Spinner, { inline: true }), ' Backing up…') : 'Back up now')),
        !s.passphraseSet ? h(ui.Alert, { severity: 'warning', title: 'Set a backup passphrase in Settings; backups cannot run without it.' }) : null,
        last ? h('div', { style: { marginTop: 8 } }, 'Last backup: ', h('span', { style: last.ok ? st.ok : st.bad }, last.ok ? 'OK' : 'failed'), ' · ' + when(last.at, tz) + (last.ok ? ' · ' + bytes(last.size) : ' · ' + last.error)) : h('div', { style: st.small }, 'No backup yet.'),
        files && files.files && files.files.length ? h('div', { style: { marginTop: 12 } }, h('strong', null, 'In Google Drive'),
          h('ul', { style: st.list }, files.files.map(function (f) { return h('li', { key: f.id, style: st.item }, h('span', { style: st.mono }, f.name), h('span', { style: st.small }, bytes(Number(f.size)) + ' · ' + when(f.createdTime, tz))); }))) : null,
        files && files.error ? h(ui.Alert, { severity: 'error', title: files.error }) : null,
        status.history.length > 1 ? h('details', { style: { marginTop: 12 } }, h('summary', { style: st.muted }, 'History'),
          h('ul', { style: st.list }, status.history.map(function (r, i) { return h('li', { key: i, style: st.item }, h('span', { style: r.ok ? st.ok : st.bad }, r.ok ? 'OK' : 'Failed'), h('span', null, when(r.at, tz)), h('span', { style: st.small }, r.ok ? bytes(r.size) + (r.deleted ? ' · removed ' + r.deleted + ' old' : '') : r.error), h('span', { style: st.small }, r.reason)); }))) : null),

      h('div', { style: st.card },
        h('h4', { style: { marginTop: 0 } }, 'Settings'),
        h(ui.Field, { label: 'Google OAuth client ID', description: 'Google Cloud Console → Credentials → OAuth client (Web application)' }, h(ui.Input, { value: form.clientId, onChange: function (e) { set('clientId', e.currentTarget.value); } })),
        h(ui.Field, { label: 'Client secret' }, h(ui.Input, { type: 'password', autoComplete: 'new-password', placeholder: s.clientSecretSet ? '•••••• saved (leave empty to keep)' : 'not set', value: form.clientSecret, onChange: function (e) { set('clientSecret', e.currentTarget.value); } })),
        h(ui.Field, { label: 'Authorized redirect URI', description: 'Add exactly this to the OAuth client in Google Cloud Console' },
          h('div', { style: st.row }, h('code', { style: Object.assign({}, st.mono, { flex: '1 1 200px', minWidth: 0, wordBreak: 'break-all', whiteSpace: 'normal' }) }, status.redirectUri), h(ui.ClipboardButton, { size: 'sm', variant: 'secondary', icon: 'copy', getText: function () { return status.redirectUri; } }, 'Copy'))),
        h(ui.Field, { label: 'Backup passphrase', description: 'Encrypts every backup. Keep a copy OUTSIDE this server (e.g. your phone\'s password manager): without it a backup cannot be opened.' },
          h('div', { style: st.row },
            h('div', { style: { flex: '1 1 320px' } }, h(ui.Input, { type: showPass ? 'text' : 'password', autoComplete: 'new-password', placeholder: s.passphraseSet ? '•••••• set (leave empty to keep)' : 'at least 12 characters', value: form.passphrase, onChange: function (e) { set('passphrase', e.currentTarget.value); } })),
            h(ui.IconButton, { name: showPass ? 'eye-slash' : 'eye', tooltip: showPass ? 'Hide' : 'Show', onClick: function () { setShowPass(!showPass); } }),
            h(ui.Button, { size: 'sm', variant: 'secondary', icon: 'sync', onClick: function () { set('passphrase', passphrase()); setShowPass(true); } }, 'Generate'),
            form.passphrase ? h(ui.ClipboardButton, { size: 'sm', variant: 'secondary', icon: 'copy', getText: function () { return form.passphrase; } }, 'Copy') : null)),
        s.passphraseSet && form.passphrase ? h(ui.Alert, { severity: 'warning', title: 'Changing the passphrase: older backups still need the old one.' }) : null,
        h('div', { style: st.row },
          h(ui.Field, { label: 'Time', style: { margin: 0 } }, h(ui.Input, { width: 12, value: form.time, placeholder: '04:00', onChange: function (e) { set('time', e.currentTarget.value); } })),
          h(ui.Field, { label: 'Time zone', style: { margin: 0 } }, h(ui.Input, { width: 20, value: form.timezone, onChange: function (e) { set('timezone', e.currentTarget.value); } })),
          h(ui.Field, { label: 'Backups to keep', style: { margin: 0 } }, h(ui.Input, { type: 'number', width: 10, min: 1, max: 30, value: form.keep, onChange: function (e) { set('keep', Number(e.currentTarget.value)); } })),
          h(ui.Field, { label: 'Drive folder', style: { margin: 0 } }, h(ui.Input, { width: 26, value: form.folderName, onChange: function (e) { set('folderName', e.currentTarget.value); } }))),
        h('div', { style: { marginTop: 16 } }, h(ui.Button, { icon: 'save', disabled: busy, onClick: save }, busy ? 'Saving…' : 'Save settings'))),

      h('div', { style: st.card },
        h('h4', { style: { marginTop: 0 } }, 'Restore on a new machine'),
        h('p', { style: st.muted }, 'Each backup holds data/ and secrets/ (vault, passkeys, Grafana, module settings) and the hub settings (hub.env); not metrics history. Download the newest file from the Drive folder, then on the new machine:'),
        h('pre', { style: st.code }, 'curl -fsSL https://raw.githubusercontent.com/Yousuf-Basir/admin-hub/main/install.sh | sudo bash\nsudo admin-hub restore ~/Downloads/admin-hub-backup-….ahb'),
        h('p', { style: st.small }, 'It asks for your backup passphrase, stops the hub, restores and starts it again. Then reconnect Google Drive here.'))));
  }

  return { plugin: new data.AppPlugin().setRootPage(App) };
});
