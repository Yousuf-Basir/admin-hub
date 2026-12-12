define(['react', '@grafana/data', '@grafana/ui'], function (React, grafana, ui) {
  'use strict';
  const h = React.createElement;
  const pct = (value, total) => total ? value / total * 100 : 0;
  const bytes = grafana.getValueFormat('bytes');
  const size = (value) => grafana.formattedValueToString(bytes(value, 1));

  function Panel({ data, options, width, height }) {
    const theme = ui.useTheme2();
    const track = theme.colors.border.medium;
    const values = new Map();
    for (const frame of data.series) {
      const field = frame.fields.find((f) => f.type === 'number');
      const value = field?.values.at(-1);
      if (Number.isFinite(value) && value >= 0) values.set(frame.refId, value);
    }
    const outer = (options.outer ?? []).map((item) => ({ ...item, value: values.get(item.refId) }));
    const rings = (options.rings ?? []).map((disk) => ({ ...disk, used: values.get(disk.used), available: values.get(disk.free) }));
    const total = outer.reduce((sum, item) => sum + (item.value ?? 0), 0);
    const freeColor = outer.at(-1)?.color ?? track;
    const wide = width >= 580;
    const chartSize = Math.min(wide ? width * 0.48 : width - 16, wide ? height - 12 : height * 0.54, 420);
    const segment = (radius, thickness, color, length, start, label) => h('circle', {
      key: label, cx: 100, cy: 100, r: radius, pathLength: 100, fill: 'none', stroke: color, strokeWidth: thickness,
      transform: 'rotate(-90 100 100)',
      ...(length < 100 ? { strokeDasharray: `${length} ${100 - length}`, strokeDashoffset: -start } : {}),
    }, h('title', null, label));
    let offset = 0;
    const outerArcs = outer.filter((item) => item.value > 0).map((item) => {
      const length = pct(item.value, total);
      const arc = segment(80, 30, item.color, length, offset, `${item.name}: ${size(item.value)} (${length.toFixed(1)}%)`);
      offset += length;
      return arc;
    });
    const rows = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto auto', gap: '4px 12px', alignItems: 'center' };
    const swatch = (color) => h('span', { style: { display: 'inline-block', width: 9, height: 9, borderRadius: '50%', background: color, marginRight: 8 } });
    return h('div', { style: { display: 'flex', flexDirection: wide ? 'row' : 'column', alignItems: 'center', justifyContent: wide ? 'center' : 'flex-start', gap: wide ? 24 : 6, width, height, overflow: 'auto', padding: '4px 8px', boxSizing: 'border-box' } },
      h('svg', { width: chartSize, height: chartSize, viewBox: '0 0 200 200', role: 'img', 'aria-label': 'Disk usage: local disk outside, additional disks inside', style: { flexShrink: 0 } },
        h('g', { 'data-ring': 'local' }, outerArcs.length ? outerArcs : segment(80, 30, track, 100, 0, 'Local disk unavailable')),
        rings.map((disk, i) => {
          const radius = 56 - 12 * i;
          const valid = disk.used !== undefined && disk.available !== undefined && disk.used + disk.available > 0;
          const percent = valid ? pct(disk.used, disk.used + disk.available) : 0;
          return h('g', { key: i, 'data-ring': 'additional' },
            segment(radius, 8, valid ? freeColor : track, 100, 0, valid ? `${disk.name}: ${size(disk.available)} available` : `${disk.name}: unavailable`),
            percent > 0 && segment(radius, 8, disk.color, percent, 0, `${disk.name}: ${size(disk.used)} used (${percent.toFixed(1)}%)`));
        })),
      h('div', { style: { width: wide ? 'min(380px, 47%)' : '100%', minWidth: 0, paddingBottom: 6, alignSelf: wide ? 'safe center' : 'auto' } },
        h('strong', null, 'Local disk · outer ring'),
        h('div', { style: rows }, outer.map((item) => h(React.Fragment, { key: item.refId },
          h('span', { style: { overflowWrap: 'anywhere' } }, swatch(item.color), item.name),
          h('span', null, item.value === undefined ? '—' : size(item.value)),
          h('span', null, item.value === undefined ? '—' : `${pct(item.value, total).toFixed(1)}%`)))),
        rings.map((disk, i) => {
          const valid = disk.used !== undefined && disk.available !== undefined && disk.used + disk.available > 0;
          return h('div', { key: i, style: { marginTop: 10, overflowWrap: 'anywhere' } },
            h('strong', null, swatch(disk.color), disk.name, ' · ', rings.length > 1 ? `inner ring ${i + 1}` : 'inner ring'),
            h('div', { style: { color: theme.colors.text.secondary } }, valid ? `${pct(disk.used, disk.used + disk.available).toFixed(1)}% used · ${size(disk.used)} used · ${size(disk.available)} available` : 'No current reading'));
        })));
  }

  return { plugin: new grafana.PanelPlugin(Panel) };
});
