import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv, loadConfig, components, expand, portVar } from '../lib/config.mjs';
import { init } from '../../init/init.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const users = (name) => ({ uid: name.endsWith('-vault') ? 4343 : 4242, gid: 4242, name });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hubcfg-'));

test('parseEnv: comments, quotes, export, inline comments', () => {
  assert.deepEqual(parseEnv('# x\nA=1\nexport B="two words"\nC=3 # note\nD=\'#kept\'\n\n'), { A: '1', B: 'two words', C: '3', D: '#kept' });
  assert.throws(() => parseEnv('not a line'), /cannot read/);
});

test('loadConfig: defaults, module ports, users by runAs, port overrides', () => {
  const cfg = loadConfig({ home: repo, env: { HUB_STATE: '/x/state', [portVar('vault')]: '13043' }, users, root: true, statOwner: () => ({ uid: 1000, gid: 1000, name: '1000' }) });
  assert.equal(cfg.data, '/x/state/data');
  assert.equal(cfg.env.GRAFANA_ROOT_URL, 'http://localhost:3040/');
  const ids = cfg.modules.map((m) => m.id);
  assert.deepEqual(ids, ['backup', 'disk-cleanup', 'disk-usage', 'hosted-apps', 'media-cleanup', 'vault']);
  const by = Object.fromEntries(cfg.modules.map((m) => [m.id, m]));
  assert.equal(by.vault.port, 13043);
  assert.equal(by.backup.user.uid, 0);
  assert.equal(by.vault.user.uid, 4343); // own account adminhub-vault
  assert.equal(by.vault.user.name, 'adminhub-vault');
  assert.equal(by['media-cleanup'].user.uid, 1000); // owner of MEDIA_DIR
});

test('loadConfig: DISABLED_MODULES and port clashes', () => {
  const cfg = loadConfig({ home: repo, env: { DISABLED_MODULES: 'media-cleanup, vault' }, users, root: true });
  assert.ok(!cfg.modules.some((m) => ['media-cleanup', 'vault'].includes(m.id)));
  assert.throws(() => loadConfig({ home: repo, env: { GRAFANA_PORT: '3043' }, users, root: true }), /port 3043 is used by both/);
});

test('expand: placeholders', () => {
  const cfg = loadConfig({ home: repo, env: { HUB_STATE: '/s', VAULT_AI_URL: 'https://ai' }, users, root: true });
  const m = cfg.modules.find((x) => x.id === 'media-cleanup');
  assert.equal(expand('{data}/a|{secrets}|{runtime}|{url:disk-usage}|{env:VAULT_AI_URL}|{port}', cfg, m), '/s/data/media-cleanup/a|/s/secrets|/s/data/runtime|http://127.0.0.1:3044|https://ai|3041');
  assert.throws(() => expand('{nope}', cfg, m), /unknown placeholder/);
});

test('components: every process on loopback with its own user and port', () => {
  const cfg = loadConfig({ home: repo, env: { POCKET_ID: 'true', SSO_ENABLED: 'true', GRAFANA_ROOT_URL: 'https://admin.example.com' }, users, root: true });
  const list = components(cfg);
  assert.deepEqual(list.map((c) => c.name), ['prometheus', 'node-exporter', 'pocket-id', 'grafana', 'backup', 'disk-cleanup', 'disk-usage', 'hosted-apps', 'media-cleanup', 'vault']);
  const g = list.find((c) => c.name === 'grafana');
  assert.equal(g.env.GF_SERVER_HTTP_ADDR, '127.0.0.1');
  assert.equal(g.env.GF_SERVER_ROOT_URL, 'https://admin.example.com/');
  assert.equal(g.env.GF_AUTH_GENERIC_OAUTH_ENABLED, 'true');
  assert.equal(list.find((c) => c.name === 'pocket-id').env.ACTORS_HOST, '127.0.0.1');
  const vault = list.find((c) => c.name === 'vault');
  assert.equal(vault.env.HOST, '127.0.0.1');
  assert.equal(vault.env.VAULT_KEY_FILE, '/var/lib/admin-hub/secrets/vault_key');
  assert.equal(vault.user.name, 'adminhub-vault');
  assert.equal(list.find((c) => c.name === 'pocket-id').user.name, 'adminhub-pocket-id');
  assert.ok(list.every((c) => Object.values(c.env).every((x) => !/\{[a-z]+(:[^}]*)?\}/.test(x)))); // all placeholders expanded
});

test('init: secrets once, folders, generated Grafana and Prometheus config', () => {
  const state = tmp();
  const cfg = loadConfig({ home: repo, env: { HUB_STATE: state, NODE_EXPORTER: 'false' }, users, root: false });
  init(cfg, { log: () => {} });
  const pw = fs.readFileSync(path.join(state, 'secrets/grafana_admin_password'), 'utf8');
  assert.ok(pw.length >= 20);
  init(cfg, { log: () => {} }); // idempotent: secrets kept
  assert.equal(fs.readFileSync(path.join(state, 'secrets/grafana_admin_password'), 'utf8'), pw);
  for (const m of cfg.modules) assert.ok(fs.readFileSync(path.join(state, `secrets/modules/${m.id}.token`), 'utf8').length === 64);
  assert.ok(fs.existsSync(path.join(state, 'secrets/vault_key')));
  const apps = fs.readFileSync(path.join(state, 'data/runtime/grafana/provisioning/plugins/modules.yml'), 'utf8');
  assert.match(apps, /serviceUrl: http:\/\/127\.0\.0\.1:3043/);
  assert.match(apps, new RegExp(`\\$__file\\{${state}/secrets/modules/vault\\.token\\}`));
  const ini = fs.readFileSync(path.join(state, 'data/runtime/grafana/grafana.ini'), 'utf8');
  assert.match(ini, new RegExp(`admin_password = \\$__file\\{${state}/secrets/grafana_admin_password\\}`));
  assert.doesNotMatch(ini, new RegExp(pw.replace(/[^\w]/g, '.')));
  const prom = fs.readFileSync(path.join(state, 'data/runtime/prometheus/prometheus.yml'), 'utf8');
  assert.match(prom, /job_name: disk-usage[\s\S]*127\.0\.0\.1:3044/);
  assert.doesNotMatch(prom, /job_name: node/);
  assert.ok(fs.existsSync(path.join(state, 'data/runtime/prometheus/rules/core.yml')));
  assert.equal(fs.readlinkSync(path.join(state, 'data/runtime/pocket-id/data')), path.join(state, 'data/pocket-id'));
  fs.rmSync(state, { recursive: true });
});

test('every module.json follows the contract', () => {
  for (const id of fs.readdirSync(path.join(repo, 'modules'))) {
    const m = JSON.parse(fs.readFileSync(path.join(repo, 'modules', id, 'module.json'), 'utf8'));
    assert.equal(m.id, id);
    assert.ok(Number.isInteger(m.port), `${id} port`);
    const plugin = JSON.parse(fs.readFileSync(path.join(repo, 'modules', id, 'plugin/plugin.json'), 'utf8'));
    for (const r of plugin.routes ?? []) assert.equal(r.url, '{{ .JsonData.serviceUrl }}/api', `${id} route`);
  }
});

test('init switches off bundled Grafana data sources except Prometheus (and GRAFANA_KEEP_PLUGINS)', () => {
  const state = tmp(), vendor = tmp();
  const cfg = loadConfig({ home: repo, env: { HUB_STATE: state, HUB_VENDOR: vendor, GRAFANA_KEEP_PLUGINS: 'loki' }, users, root: false });
  for (const id of ['prometheus', 'loki', 'mysql', 'elasticsearch']) {
    const d = path.join(vendor, `grafana-${cfg.vendor.grafana}`, 'data/plugins-bundled', id);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'plugin.json'), JSON.stringify({ id, type: 'datasource' }));
  }
  init(cfg, { log: () => {} });
  const ini = fs.readFileSync(path.join(state, 'data/runtime/grafana/grafana.ini'), 'utf8');
  assert.match(ini, /^disable_plugins = elasticsearch,mysql$/m);
  fs.rmSync(state, { recursive: true }); fs.rmSync(vendor, { recursive: true });
});
