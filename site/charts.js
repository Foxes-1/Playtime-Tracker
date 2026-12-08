// Small dependency-free charts: horizontal bars (HTML), columns and lines (SVG). All have hover tooltips.
const NS = 'http://www.w3.org/2000/svg';
const tip = () => document.getElementById('tip');

export function showTip(text, x, y) {
  const t = tip();
  t.textContent = text;
  t.classList.add('on');
  const w = t.offsetWidth, h = t.offsetHeight;
  const left = Math.min(window.innerWidth - w - 8, x + 14);
  const top = y - h - 12 < 4 ? y + 16 : y - h - 12;
  t.style.left = Math.max(4, left) + 'px';
  t.style.top = top + 'px';
}
export function hideTip() { tip().classList.remove('on'); }

function svg(tag, attrs = {}, parent) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (parent) parent.appendChild(el);
  return el;
}

// a "nice" tick step so that `ticks` steps cover `span`
function niceStep(span, ticks = 4) {
  const raw = Math.max(span, 1e-9) / ticks;
  const p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= raw);
}
const niceMax = (v) => niceStep(Math.max(v, 1)) * 4;
const compact = (n) => (Math.abs(n) >= 10000 ? new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n)
  : n.toLocaleString('en-GB'));

/** rows: [{label, value, color?, display?, tip?, swatch?}] */
export function hbars(el, rows, { format = compact } = {}) {
  el.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'hbars';
  const max = Math.max(1, ...rows.map((r) => r.value));
  for (const r of rows) {
    const l = document.createElement('div');
    l.className = 'hl';
    if (r.swatch) { const d = document.createElement('span'); d.className = 'dot'; d.style.background = r.swatch; l.appendChild(d); }
    l.appendChild(document.createTextNode(r.label));
    l.title = r.label;
    const t = document.createElement('div');
    t.className = 'ht';
    const b = document.createElement('div');
    b.className = 'hb';
    b.style.width = `calc(${(r.value / max) * 100}% - ${(r.value / max) * 64}px)`;
    b.style.background = r.color || 'var(--accent)';
    const v = document.createElement('span');
    v.className = 'hv';
    v.textContent = r.display ?? format(r.value);
    t.append(b, v);
    const tipText = r.tip || `${r.label}\n${v.textContent}`;
    for (const node of [l, t]) {
      node.addEventListener('pointermove', (e) => showTip(tipText, e.clientX, e.clientY));
      node.addEventListener('pointerleave', hideTip);
    }
    wrap.append(l, t);
  }
  el.appendChild(wrap);
}

/**
 * Vertical columns, e.g. per month.
 * rows: [{label, value, tip, segments?: [{value, color}], missing?: bool, partial?: bool}]
 *  - segments stack bottom-up (2px surface gap between them); value is the total
 *  - missing: no data for that period -> a faint full-height band instead of a bar
 *  - partial: some sources had no data -> a small mark above the bar
 */
export function columns(el, rows, { height = 200, format = compact, labelEvery, color = 'var(--accent)' } = {}) {
  const draw = () => {
    el.innerHTML = '';
    const W = Math.max(280, el.clientWidth), H = height;
    const m = { t: 10, r: 4, b: 22, l: 40 };
    const iw = W - m.l - m.r, ih = H - m.t - m.b;
    const max = niceMax(Math.max(...rows.map((r) => r.value || 0), 1));
    const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img' }, el);
    for (let i = 0; i <= 4; i++) {
      const y = m.t + ih - (ih * i) / 4;
      svg('line', { x1: m.l, x2: W - m.r, y1: y, y2: y, class: i ? 'gridline' : 'baseline' }, s);
      svg('text', { x: m.l - 6, y: y + 4, 'text-anchor': 'end' }, s).textContent = format((max * i) / 4);
    }
    const band = iw / rows.length;
    const bw = Math.min(24, Math.max(2, band - 2));
    const every = labelEvery || Math.ceil(rows.length / Math.max(2, Math.floor(iw / 56)));
    const base = m.t + ih;
    rows.forEach((r, i) => {
      const x = m.l + band * i + (band - bw) / 2;
      if (r.missing) {
        svg('rect', { x: m.l + band * i, y: m.t, width: band, height: ih, fill: 'var(--line)', opacity: 0.35 }, s);
      } else {
        const segs = r.segments && r.segments.length ? r.segments.filter((g) => g.value > 0) : [{ value: r.value || 0, color }];
        let y = base;
        segs.forEach((g, j) => {
          const h = (g.value / max) * ih;
          if (h <= 0) return;
          const gap = j > 0 ? 2 : 0;  // surface gap between stacked segments
          const top = y - h + gap;
          if (j === segs.length - 1) {
            const rad = Math.min(4, bw / 2, y - top);
            svg('path', { d: `M${x},${y}V${top + rad}Q${x},${top} ${x + rad},${top}H${x + bw - rad}Q${x + bw},${top} ${x + bw},${top + rad}V${y}Z`, fill: g.color }, s);
          } else {
            svg('rect', { x, y: top, width: bw, height: Math.max(0, y - top), fill: g.color }, s);
          }
          y -= h;
        });
        if (r.partial) svg('circle', { cx: x + bw / 2, cy: Math.min(y, base) - 6, r: 2, fill: 'var(--ink-3)' }, s);
      }
      const hit = svg('rect', { x: m.l + band * i, y: m.t, width: band, height: ih, fill: 'transparent' }, s);
      hit.addEventListener('pointermove', (e) => showTip(r.tip || `${r.label}\n${r.missing ? 'No data' : format(r.value)}`, e.clientX, e.clientY));
      hit.addEventListener('pointerleave', hideTip);
      if (i % every === 0) {
        svg('text', { x: m.l + band * i + band / 2, y: H - 6, 'text-anchor': 'middle' }, s).textContent = r.label;
      }
    });
  };
  draw();
  observe(el, draw);
}

/** points: [{x: Date, y: number, tip?}] — single series line with crosshair tooltip */
export function line(el, points, { height = 220, format = compact, area = true, zero = true, bands = [] } = {}) {
  const draw = () => {
    el.innerHTML = '';
    if (!points.length) return;
    const W = Math.max(280, el.clientWidth), H = height;
    const m = { t: 10, r: 12, b: 22, l: 44 };
    const iw = W - m.l - m.r, ih = H - m.t - m.b;
    const x0 = +points[0].x, x1 = Math.max(+points[points.length - 1].x, x0 + 86400000);
    let minY = 0, maxY = niceMax(Math.max(...points.map((p) => p.y), 1));
    if (!zero) { // lines may start above zero; areas may not (area is forced off)
      const lo = Math.min(...points.map((p) => p.y)), hi = Math.max(...points.map((p) => p.y));
      const step = niceStep((hi - lo) || Math.max(1, hi * 0.05));
      minY = Math.floor(lo / step) * step; maxY = minY + step * 4;
      if (maxY < hi) maxY = Math.ceil(hi / step) * step;
      area = false;
    }
    const X = (d) => m.l + ((+d - x0) / (x1 - x0)) * iw;
    const Y = (v) => m.t + ih - ((v - minY) / (maxY - minY)) * ih;
    const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img' }, el);
    for (let i = 0; i <= 4; i++) {
      const y = m.t + ih - (ih * i) / 4;
      svg('line', { x1: m.l, x2: W - m.r, y1: y, y2: y, class: i ? 'gridline' : 'baseline' }, s);
      svg('text', { x: m.l - 6, y: y + 4, 'text-anchor': 'end' }, s).textContent = compact(minY + ((maxY - minY) * i) / 4);
    }
    // shaded periods (e.g. no data): [{from: Date, to: Date, tip}]
    for (const b of bands) {
      const bx0 = Math.max(m.l, X(b.from)), bx1 = Math.min(W - m.r, X(b.to));
      if (bx1 - bx0 < 1) continue;
      svg('rect', { x: bx0, y: m.t, width: bx1 - bx0, height: ih, fill: 'var(--line)', opacity: 0.35 }, s);
    }
    // x ticks: years if span > 2y, else months
    const span = x1 - x0;
    const ticks = [];
    const start = new Date(x0);
    const yearly = span > 2 * 365 * 86400000;
    let t = yearly ? new Date(start.getFullYear() + 1, 0, 1) : new Date(start.getFullYear(), start.getMonth() + 1, 1);
    while (+t <= x1) {
      ticks.push(new Date(t));
      t = yearly ? new Date(t.getFullYear() + 1, 0, 1) : new Date(t.getFullYear(), t.getMonth() + 1, 1);
    }
    const step = Math.ceil(ticks.length / Math.max(2, Math.floor(iw / 70)));
    ticks.filter((_, i) => i % step === 0).forEach((d) => {
      svg('text', { x: X(d), y: H - 6, 'text-anchor': 'middle' }, s).textContent = yearly
        ? d.getFullYear() : `${d.toLocaleDateString('en-GB', { month: 'short' }).slice(0, 3)} ’${String(d.getFullYear()).slice(2)}`;
    });
    const pts = points.map((p) => `${X(p.x).toFixed(1)},${Y(p.y).toFixed(1)}`);
    if (area) {
      svg('path', { d: `M${X(points[0].x)},${Y(0)}L${pts.join('L')}L${X(points[points.length - 1].x)},${Y(0)}Z`,
        fill: 'var(--accent)', opacity: 0.1 }, s);
    }
    if (points.length > 1) {
      svg('path', { d: `M${pts.join('L')}`, fill: 'none', stroke: 'var(--accent)', 'stroke-width': 2,
        'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, s);
    }
    const last = points[points.length - 1];
    svg('circle', { cx: X(last.x), cy: Y(last.y), r: 4, fill: 'var(--accent)', stroke: 'var(--surface)', 'stroke-width': 2 }, s);
    // crosshair
    const cross = svg('line', { y1: m.t, y2: m.t + ih, stroke: 'var(--axis)', 'stroke-width': 1, visibility: 'hidden' }, s);
    const dot = svg('circle', { r: 4, fill: 'var(--accent)', stroke: 'var(--surface)', 'stroke-width': 2, visibility: 'hidden' }, s);
    const hit = svg('rect', { x: m.l, y: m.t, width: iw, height: ih, fill: 'transparent' }, s);
    hit.addEventListener('pointermove', (e) => {
      const r = s.getBoundingClientRect();
      const px = ((e.clientX - r.left) / r.width) * W;
      const target = x0 + ((px - m.l) / iw) * (x1 - x0);
      let best = points[0];
      for (const p of points) if (Math.abs(+p.x - target) < Math.abs(+best.x - target)) best = p;
      cross.setAttribute('x1', X(best.x)); cross.setAttribute('x2', X(best.x)); cross.setAttribute('visibility', 'visible');
      dot.setAttribute('cx', X(best.x)); dot.setAttribute('cy', Y(best.y)); dot.setAttribute('visibility', 'visible');
      showTip(best.tip || `${best.x.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}\n${format(best.y)}`, e.clientX, e.clientY);
    });
    hit.addEventListener('pointerleave', () => { cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); hideTip(); });
  };
  draw();
  observe(el, draw);
}

function observe(el, draw) {
  let w = el.clientWidth;
  const ro = new ResizeObserver(() => {
    if (!el.isConnected) return ro.disconnect();
    if (Math.abs(el.clientWidth - w) > 4) { w = el.clientWidth; draw(); }
  });
  ro.observe(el);
}
