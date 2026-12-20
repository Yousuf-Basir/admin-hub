define(['react', '@grafana/data', '@grafana/ui'], function (React, grafana, ui) {
  'use strict';
  const h = React.createElement;
  const pct = (value, total) => total ? value / total * 100 : 0;
  const bytes = grafana.getValueFormat('bytes');
  const size = (value) => grafana.formattedValueToString(bytes(value, 1));
  const dhakaTime = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Dhaka', weekday: 'long', hour: 'numeric', minute: '2-digit', hour12: true });
  const dhakaExact = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dhaka', dateStyle: 'medium', timeStyle: 'short' });
  const dhakaDate = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Dhaka', month: 'short', day: 'numeric' });
  const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

  function resetLabel(reset, now, weekly) {
    const minutes = Math.ceil((reset - now) / 60);
    if (minutes <= 0) return 'Resets now';
    if (minutes < 60) return `Resets in ${minutes}m`;
    if (weekly && reset - now >= 86400) {
      const hours = Math.floor((reset - now) / 3600);
      const days = Math.floor(hours / 24), rest = hours % 24;
      return `Resets in ${days} day${days === 1 ? '' : 's'}${rest ? ` ${rest}h` : ''}`;
    }
    if (weekly || minutes <= 180) {
      const hours = Math.floor(minutes / 60), rest = minutes % 60;
      return `Resets in ${hours}h${rest ? ` ${rest}m` : ''}`;
    }
    const parts = Object.fromEntries(dhakaTime.formatToParts(reset * 1000).map(({ type, value }) => [type, value]));
    const day = minutes >= 7 * 1440 ? dhakaDate.format(reset * 1000) : parts.weekday;
    return `Resets ${day} ${parts.hour}${parts.minute === '00' ? '' : `:${parts.minute}`}${parts.dayPeriod}`;
  }

  function Quota({ tools, values, width, height, theme }) {
    const now = Date.now() / 1000;
    const muted = theme.colors.text.secondary;
    const remainingColor = '#e5e7eb';
    const columns = Math.max(1, Math.min(tools.length, Math.floor(width / 220)));
    return h('div', { style: { width, height, overflow: 'auto', display: 'grid', gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gap: 12, padding: 12, boxSizing: 'border-box', alignContent: 'start' } },
      tools.map((tool) => {
        const wallet = tool.account;
        const walletChecked = values.get(wallet?.checked), walletTotal = values.get(wallet?.total), walletUsed = values.get(wallet?.used);
        const walletLive = walletChecked !== undefined && now - walletChecked < 1200 && walletTotal !== undefined && walletUsed !== undefined;
        const windows = tool.windows.map((w, i) => {
          const reset = values.get(w.reset), checked = values.get(w.checked), remaining = values.get(w.remaining);
          const current = checked !== undefined && now - checked < 1200 && (reset === undefined || reset > now);
          const live = current && remaining !== undefined && remaining <= 100;
          if (w.name === 'budget') {
            const used = current ? values.get(w.usedUsd) : undefined, left = values.get(w.remainingUsd), limit = values.get(w.limitUsd);
            const label = ['Key budget', 'Daily budget', 'Weekly budget', 'Monthly budget'][values.get(w.cadence)] ?? 'Key budget';
            const detail = used === undefined ? 'No current reading' : !live || left === undefined || limit === undefined ? `${dollars.format(used)} used total · No key spending cap` :
              `${dollars.format(left)} remaining · ${dollars.format(used)} used of ${dollars.format(limit)}`;
            return { name: w.name, label, detail, remaining: live ? remaining : null, reset, color: '#53c4a3' };
          }
          return { name: w.name, label: w.name === 'session' ? '5-hour' : 'Weekly', remaining: live ? remaining : null, reset, color: i ? '#a78bfa' : '#56b7ee' };
        }).filter((w) => w.name !== 'session' || tool.sessionLimit !== false || w.remaining !== null);
        return h('section', { key: tool.id, 'aria-label': tool.name, style: { textAlign: 'center', padding: 4 } },
          h('strong', null, tool.name),
          h('div', null, h('svg', { width: 138, height: 138, viewBox: '0 0 120 120', 'aria-hidden': true },
            windows.flatMap((w, i) => {
              const cfg = { cx: 60, cy: 60, r: i ? 38 : 51, pathLength: 100, fill: 'none', strokeWidth: 8, transform: 'rotate(-90 60 60)' };
              const used = w.remaining === null ? 0 : Number((100 - w.remaining).toFixed(4));
              return [h('circle', { key: `${i}track`, ...cfg, stroke: w.remaining === null ? theme.colors.border.medium : remainingColor }),
                used > 0 && h('circle', { key: `${i}value`, ...cfg, stroke: w.color, strokeDasharray: `${used} ${Number((100 - used).toFixed(4))}` })];
            }))),
          wallet && h('div', { style: { marginBottom: 8 } },
            h('strong', null, 'Account credits'), ' · ', walletLive ? `${dollars.format(walletTotal - walletUsed)} remaining` : 'Balance unavailable',
            walletLive && h('div', { style: { color: muted, fontSize: 12 } }, `${dollars.format(walletTotal)} total · ${dollars.format(walletUsed)} used`)),
          windows.map((w) => h('div', { key: w.label, style: { marginBottom: 4 } },
            h('span', { style: { display: 'inline-block', verticalAlign: 'middle', width: 8, height: 8, marginRight: 6, borderRadius: '50%', background: w.color } }),
            h('strong', null, w.label), ' · ', w.detail ?? (w.remaining === null ? 'No current reading' : `${Number(w.remaining.toFixed(1))}% remaining`),
            w.remaining !== null && w.reset !== undefined ? h('div', { style: { color: muted, fontSize: 12 }, title: `${dhakaExact.format(w.reset * 1000)} (Bangladesh time)` }, resetLabel(w.reset, now, w.name === 'weekly')) : null)));
      }));
  }

  function Panel({ data, options, width, height }) {
    const theme = ui.useTheme2();
    const track = theme.colors.border.medium;
    const values = new Map();
    for (const frame of data.series) {
      const field = frame.fields.find((f) => f.type === 'number');
      const value = field?.values.at(-1);
      if (Number.isFinite(value) && value >= 0) values.set(frame.refId, value);
    }
    if (options.quota) return h(Quota, { tools: options.quota, values, width, height, theme });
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
