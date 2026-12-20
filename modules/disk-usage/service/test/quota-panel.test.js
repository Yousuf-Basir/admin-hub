import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const now = Date.UTC(2026, 11, 12, 14);
const source = fs.readFileSync(new URL('../../panel/module.js', import.meta.url), 'utf8');
const tool = { id: 'tool', name: 'AI Tool', windows: [
  { name: 'session', remaining: 'A', reset: 'B', checked: 'C' },
  { name: 'weekly', remaining: 'D', reset: 'E', checked: 'F' },
] };
function render(tool, inputs) {
  let Panel;
  const theme = { colors: { text: { secondary: '#ccc' }, border: { medium: '#777' } } };
  vm.runInNewContext(source, { Date: class extends Date { static now() { return now; } }, Intl,
    define: (_, factory) => factory({ createElement: (tag, props, ...children) => typeof tag === 'function' ? tag(props) : { tag, props, children } },
      { getValueFormat() {}, PanelPlugin: class { constructor(component) { Panel = component; } } }, { useTheme2: () => theme }) });
  const node = Panel({ width: 500, height: 350, options: { quota: [tool] }, data: { series: Object.entries(inputs).map(([refId, value]) => ({ refId, fields: [{ type: 'number', values: [value] }] })) } });
  const nodes = [], text = [];
  function walk(n) {
    if (typeof n === 'string') text.push(n);
    else if (Array.isArray(n)) n.forEach(walk);
    else if (n?.children) { nodes.push(n); n.children.forEach(walk); }
  }
  walk(node);
  return { circles: nodes.filter(({ tag }) => tag === 'circle'), text: text.join(' ') };
}

test('colored arcs show used quota and gray is the remaining portion; reset labels show remaining time', () => {
  const r = render(tool, { A: 82, B: now / 1000 + 3600, C: now / 1000, D: 100, E: Date.UTC(2026, 11, 14, 10) / 1000, F: now / 1000 });
  assert.deepEqual(r.circles.map(({ props }) => [props.stroke, props.strokeDasharray]), [['#e5e7eb', undefined], ['#56b7ee', '18 82'], ['#e5e7eb', undefined]]);
  assert.match(r.text, /82% remaining/);
  assert.match(r.text, /Resets in 1h/);
  assert.match(r.text, /Resets in 1 day 20h/);
});

test('weekly reset shows time remaining rather than an ambiguous weekday', () => {
  const seconds = now / 1000;
  for (const [hours, label] of [[152, '6 days 8h'], [168, '7 days'], [24, '1 day'], [8, '8h']]) {
    const r = render(tool, { D: 100, E: seconds + hours * 3600, F: seconds });
    assert.ok(r.text.includes(`Resets in ${label}`), r.text);
  }
});

test('omit an absent 5-hour window for a configured no-limit tool, but keep genuine missing readings on other plans', () => {
  const weekly = { D: 0, F: now / 1000 };
  const r = render({ ...tool, sessionLimit: false }, weekly);
  assert.doesNotMatch(r.text, /5-hour|No current reading/);
  assert.equal(r.circles.length, 2);
  assert.equal(r.circles[1].props.strokeDasharray, '100 0');
  assert.match(render(tool, weekly).text, /5-hour.*No current reading/);
  assert.match(render({ ...tool, sessionLimit: false }, { ...weekly, A: 70, C: now / 1000 }).text, /5-hour.*70% remaining/);
});
