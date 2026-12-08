import { hbars, columns, line, showTip, hideTip } from './charts.js';

// ---------- helpers ----------
const $ = (s, el = document) => el.querySelector(s);
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : String(k));
  return el;
}
const int = (n) => (n ?? 0).toLocaleString('en-GB');
// hours to one decimal place everywhere
const hours = (min) => (min == null ? 'Unknown'
  : `${(min / 60).toLocaleString('en-GB', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}h`);
const hoursExact = hours;
const pct = (v) => `${(v ?? 0).toLocaleString('en-GB', { maximumFractionDigits: 1 })}%`;
const date = (iso) => (iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
const dateTime = (iso) => (iso ? new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
function ago(iso) {
  if (!iso) return 'never';
  const s = (Date.now() - new Date(iso)) / 1000;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 45) return `${Math.round(s / 86400)} d ago`;
  if (s < 86400 * 365) return `${Math.round(s / 86400 / 30)} mo ago`;
  return `${(s / 86400 / 365).toFixed(1)} y ago`;
}
export const monthLabel = (d) => `${d.toLocaleDateString('en-GB', { month: 'short' }).slice(0, 3)} ’${String(d.getFullYear()).slice(2)}`;
const fold = (s) => (s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[‘’‛′]/g, "'")
  .replace(/[“”]/g, '"').toLowerCase();
const BLANK = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
const img = (src, attrs = {}) => h('img', { alt: '', loading: 'lazy', ...attrs, src: safeUrl(src) || BLANK, onerror: (e) => { if (e.target.src !== BLANK) e.target.src = BLANK; } });
const safeUrl = (u) => (/^https:\/\/([a-z0-9-]+\.)*exophase\.com\//i.test(u || '') ? u : null);

// Fixed service → colour slot. Colour follows the service everywhere, never its rank.
const SERVICES = {
  steam: ['Steam', 1], nintendo: ['Nintendo', 2], psn: ['PlayStation', 3], xbox: ['Xbox', 4],
  retro: ['RetroAchievements', 5], gog: ['GOG', 6], epic: ['Epic', 7], apple: ['Apple', 8],
};
const svcName = (s) => (SERVICES[s] ? SERVICES[s][0] : s ? s[0].toUpperCase() + s.slice(1) : 'Other');
const platformText = (g) => { const p = (g.platforms || []).filter((x) => x && x !== svcName(g.service)); return p.length ? ` · ${p.join(', ')}` : ''; };
const servicesOf = (g) => g.services || [g.service];
const svcColor = (s) => (SERVICES[s] ? `var(--series-${SERVICES[s][1]})` : 'var(--series-other)');
const TIERS = ['Common', 'Uncommon', 'Rare', 'Very Rare', 'Ultra Rare'];
const tierColor = (t) => `var(--seq-${TIERS.indexOf(t) + 1 || 1})`;

async function getJSON(path) {
  const r = await fetch(path, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
}

// ---------- state ----------
const S = {
  summary: null, unlocks: null, history: null,
  q: '', service: 'all', status: 'all', sort: 'playtime',
  gamesByKey: new Map(),
};
const lazy = {
  unlocks: () => (S.unlocks ??= getJSON('data/unlocks.json')),
  history: () => (S.history ??= getJSON('data/history.json')),
};

// ---------- header & tiles ----------
function renderHeader() {
  const s = S.summary, t = s.totals;
  document.title = `${s.username || 'Gaming'} — game tracker`;
  $('#who').textContent = s.username ? `${s.username}’s games` : 'Gaming tracker';
  const up = $('#updated');
  up.textContent = `Data from Exophase, updated ${ago(s.retrievedAt)} (${dateTime(s.retrievedAt)})`;
  if (safeUrl(s.profileUrl)) up.append(' · ', h('a', { href: s.profileUrl, rel: 'noopener' }, 'Exophase profile'));
  if (s.exports) {
    $('#exports').replaceChildren(
      h('span', { class: 'exports-label' }, 'Export'),
      ...[['json', 'Full data (JSON)'], ['gamesCsv', 'Games (CSV)'], ['achievementsCsv', 'Achievements (CSV)']]
        .filter(([k]) => s.exports[k])
        .map(([k, label]) => h('a', { class: 'ghost', href: s.exports[k].path, download: s.exports[k].name }, label)));
  }
  const tiles = [
    ['Games', int(t.games), `${int(t.gamesWithAchievements)} with achievements`],
    ['Time played', hours(t.minutes), t.unknownPlaytime ? `${t.unknownPlaytime} games without playtime` : 'as reported by each service'],
    ['Achievements', int(t.earned), `of ${int(t.possible)} (${pct((100 * t.earned) / Math.max(1, t.possible))})`],
    ['Average completion', pct(t.averageCompletion), 'across games with achievements'],
    ['100% completed', int(t.completed), 'games'],
  ];
  $('#tiles').replaceChildren(...tiles.map(([l, v, n]) => h('div', { class: 'tile' },
    h('div', { class: 'label' }, l), h('div', { class: 'value' }, v), n ? h('div', { class: 'note' }, n) : null)));
}

// ---------- games tab ----------
const SORTS = {
  playtime: ['Most played', (a, b) => (b.minutes ?? -1) - (a.minutes ?? -1)],
  lastPlayed: ['Last played', (a, b) => (b.lastPlayed || '').localeCompare(a.lastPlayed || '')],
  completion: ['Completion', (a, b) => (b.percent ?? -1) - (a.percent ?? -1) || b.earned - a.earned],
  earned: ['Achievements earned', (a, b) => b.earned - a.earned],
  lastUnlock: ['Latest unlock', (a, b) => (b.lastUnlock || '').localeCompare(a.lastUnlock || '')],
  title: ['Title (A–Z)', (a, b) => a.title.localeCompare(b.title, 'en', { sensitivity: 'base' })],
};
const STATUSES = {
  all: ['All games', () => true],
  progress: ['In progress', (g) => g.total > 0 && g.earned > 0 && g.earned < g.total],
  untouched: ['No achievements yet', (g) => g.total > 0 && g.earned === 0],
  complete: ['100% complete', (g) => g.total > 0 && g.earned >= g.total],
  none: ['No achievement set', (g) => !g.total],
};

function filteredGames() {
  const q = fold(S.q.trim());
  return S.summary.games
    .filter((g) => S.service === 'all' || servicesOf(g).includes(S.service))
    .filter(STATUSES[S.status][1])
    .filter((g) => !q || fold(g.title).includes(q))
    .sort(SORTS[S.sort][1]);
}

function renderGames(view) {
  const counts = {};
  S.summary.games.forEach((g) => servicesOf(g).forEach((sv) => (counts[sv] = (counts[sv] || 0) + 1)));
  const services = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
  const chip = (key, label, n, color) => h('button', {
    class: 'chip', 'aria-pressed': String(S.service === key),
    onclick: () => { S.service = key; renderGames(view); },
  }, color ? h('span', { class: 'dot', style: `background:${color}` }) : null, label, h('span', { class: 'n' }, n));

  const search = h('input', { type: 'search', placeholder: 'Search games…', value: S.q, 'aria-label': 'Search games',
    oninput: (e) => { S.q = e.target.value; drawList(); } });
  const sel = (obj, val, on, label) => h('select', { 'aria-label': label, onchange: (e) => { on(e.target.value); drawList(); } },
    Object.entries(obj).map(([k, [l]]) => h('option', { value: k, selected: k === val }, l)));

  const listWrap = h('div');
  view.replaceChildren(
    h('div', { class: 'filters' }, search,
      sel(STATUSES, S.status, (v) => (S.status = v), 'Filter by progress'),
      sel(SORTS, S.sort, (v) => (S.sort = v), 'Sort games')),
    h('div', { class: 'chips', style: 'margin-bottom:10px' },
      chip('all', 'All', S.summary.games.length), services.map((s) => chip(s, svcName(s), counts[s], svcColor(s)))),
    listWrap,
  );

  function drawList() {
    const games = filteredGames();
    const list = h('div', { class: 'list', role: 'list' }, games.length ? games.map(gameRow)
      : h('div', { class: 'empty' }, 'No games match.'));
    listWrap.replaceChildren(h('div', { class: 'count' }, `${int(games.length)} game${games.length === 1 ? '' : 's'}`), list);
  }
  drawList();
}

function gameRow(g) {
  const done = g.total > 0 && g.earned >= g.total;
  const frac = g.total ? Math.min(1, g.earned / g.total) : 0;
  return h('button', { class: 'row', role: 'listitem', onclick: () => (location.hash = `#game/${encodeURIComponent(g.key)}`) },
    img(g.image, { class: 'thumb', width: 56, height: 56 }),
    h('div', { style: 'min-width:0' },
      h('div', { class: 'title' }, g.title),
      h('div', { class: 'meta' }, h('span', { class: 'dot', style: `background:${svcColor(g.service)}` }),
        svcName(g.service) + platformText(g),
        g.merged ? h('span', { class: 'badge', title: g.versions.map((v) => v.title).join('\n') }, `${g.versions.length} versions`) : null,
        done ? h('span', { class: 'badge good' }, '100%') : null)),
    h('div', { class: 'num' }, h('div', { class: 'big' }, hours(g.minutes)), h('div', { class: 'small' }, 'played')),
    h('div', { class: 'progress hide-sm', title: g.merged && g.bestVersion ? `Best version: ${g.bestVersion}` : null }, g.total
      ? [h('div', { class: `bar${done ? ' done' : ''}` }, h('i', { style: `width:${frac * 100}%` })),
         h('div', { class: 'small' }, h('span', {}, `${int(g.earned)} / ${int(g.total)}`), h('span', {}, pct(g.percent)))]
      : h('div', { class: 'small' }, 'No achievements')),
    h('div', { class: 'num hide-sm' }, h('div', { class: 'big' }, ago(g.lastPlayed)), h('div', { class: 'small' }, 'last played')),
  );
}

// ---------- game drawer ----------
async function openGame(key) {
  const g = S.gamesByKey.get(key);
  closeDrawer(false);
  if (!g) return;
  const body = h('div', { class: 'drawer-body' }, h('div', { class: 'note-box' }, 'Loading achievements…'));
  const close = h('button', { class: 'ghost x', onclick: () => closeDrawer(), 'aria-label': 'Close' }, 'Close ✕');
  const drawer = h('aside', { class: 'drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': g.title },
    h('div', { class: 'drawer-head' }, close,
      h('div', { class: 'drawer-title' }, img(g.image, { loading: null }),
        h('div', {}, h('h2', {}, g.title),
          h('div', { class: 'meta' }, h('span', { class: 'dot', style: `background:${svcColor(g.service)}` }), svcName(g.service) + platformText(g),
            g.merged ? h('span', { class: 'badge' }, `${g.versions.length} versions`) : null,
            safeUrl(g.awardsUrl) ? h('a', { href: g.awardsUrl, rel: 'noopener', style: 'margin-left:6px' }, 'View on Exophase') : null))),
      h('div', { class: 'mini-stats' },
        h('span', {}, h('b', {}, hoursExact(g.minutes)), g.merged ? ' played in total' : ' played'),
        g.total ? h('span', {}, h('b', {}, `${int(g.earned)}/${int(g.total)}`),
          g.merged ? ` in best version (${pct(g.percent)})` : ` achievements (${pct(g.percent)})`) : null,
        g.merged && g.anyTotal ? h('span', {}, h('b', {}, `${int(g.anyEarned)}/${int(g.anyTotal)}`), ' in any version') : null,
        g.firstPlayed ? h('span', {}, 'First played ', h('b', {}, date(g.firstPlayed))) : null,
        h('span', {}, 'Last played ', h('b', {}, date(g.lastPlayed))),
        g.completed ? h('span', {}, 'Completed ', h('b', {}, date(g.completed))) : null)),
    activityFor(g),
    body);
  document.body.append(h('div', { class: 'scrim', onclick: () => closeDrawer() }), drawer);
  document.body.style.overflow = 'hidden';
  close.focus();

  if (!g.merged && !g.total && !g.earned) { body.replaceChildren(h('div', { class: 'note-box muted' }, 'No achievements on Exophase for this game.')); return; }
  let data;
  try { data = await getJSON(`data/games/${encodeURIComponent(key)}.json`); }
  catch {
    body.replaceChildren(...[h('div', { class: 'note-box' }, g.merged
      ? 'None of these versions has achievements on Exophase.' : 'No achievement data downloaded for this game yet.')].filter(Boolean));
    return;
  }
  if (!drawer.isConnected) return;

  // sections: one per version for merged games (or one combined "any version" list), else just the game
  const withAch = data.merged ? data.versions.filter((v) => v.achievements.length) : [];
  const st = { show: 'all', q: '', reveal: false, view: 'versions' };
  const sectionsFor = () => (!data.merged ? [{ title: null, achs: data.achievements }]
    : st.view === 'any' && data.anyVersion ? [{ title: null, achs: data.anyVersion.achievements }]
      : withAch.map((v) => ({ title: v.title, achs: v.achievements, earlyOnly: v.listSource === 'earned-only' })));
  const list = h('div');
  const filtersEl = h('div');
  const segBtn = (key, val, label, after) => h('button', { 'aria-pressed': String(st[key] === val), onclick: (e) => {
    st[key] = val; e.target.parentNode.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b === e.target)));
    after ? after() : draw(); } }, label);

  function drawFilters() {
    const all = sectionsFor().flatMap((sec) => sec.achs);
    const nEarned = all.filter((a) => a.earned).length;
    filtersEl.replaceChildren(h('div', { class: 'filters' },
      data.merged && data.anyVersion ? h('span', { class: 'seg', title: 'The versions have the same achievement list' },
        segBtn('view', 'versions', 'By version', redraw), segBtn('view', 'any', 'Earned in any version', redraw)) : null,
      h('span', { class: 'seg' }, segBtn('show', 'all', `All ${all.length}`), segBtn('show', 'earned', `Earned ${nEarned}`),
        segBtn('show', 'locked', `Locked ${all.length - nEarned}`)),
      h('input', { type: 'search', placeholder: 'Search achievements…', value: st.q, 'aria-label': 'Search achievements',
        oninput: (e) => { st.q = e.target.value; draw(); } }),
      all.some((a) => a.hidden && !a.earned) ? h('label', { class: 'chip' },
        h('input', { type: 'checkbox', checked: st.reveal, onchange: (e) => { st.reveal = e.target.checked; draw(); } }), 'Show hidden descriptions') : null));
  }
  function redraw() { drawFilters(); draw(); }

  body.replaceChildren(...[
    !data.merged && data.listSource === 'earned-only' ? h('div', { class: 'warn' },
      'Only earned achievements are available for this game. The full list (locked ones, descriptions, rarity) is fetched on a later sync.') : null,
    filtersEl, list].filter(Boolean));

  function draw() {
    const q = fold(st.q.trim());
    const out = [];
    for (const sec of sectionsFor()) {
      const rows = sec.achs.filter((a) => (st.show === 'all' || (st.show === 'earned') === a.earned)
        && (!q || fold(`${a.name} ${a.description}`).includes(q)));
      if (sec.title) {
        out.push(h('h3', { class: 'version-h' }, h('span', {}, sec.title),
          h('span', {}, `${sec.achs.filter((a) => a.earned).length}/${sec.achs.length}`)));
        if (sec.earlyOnly) out.push(h('div', { class: 'warn' }, 'Only earned achievements are available for this version so far.'));
      }
      const groups = new Map();
      for (const a of rows) {
        if (!groups.has(a.group || '')) groups.set(a.group || '', []);
        groups.get(a.group || '').push(a);
      }
      for (const [name, items] of groups) {
        if (groups.size > 1 || name) {
          const all = sec.achs.filter((a) => (a.group || '') === name);
          out.push(h('div', { class: 'group-h' }, h('span', {}, name || 'Base game'),
            h('span', {}, `${all.filter((a) => a.earned).length}/${all.length}`)));
        }
        items.sort((a, b) => (b.earned - a.earned) || (a.earned ? (b.earnedAt || '').localeCompare(a.earnedAt || '') : (b.rarity ?? 0) - (a.rarity ?? 0)));
        out.push(...items.map((a) => achRow(a, st.reveal)));
      }
      if (sec.title && !rows.length) out.push(h('div', { class: 'note-box' }, 'Nothing matches in this version.'));
    }
    list.replaceChildren(...(out.length ? out : [h('div', { class: 'note-box' }, 'Nothing matches.')]));
  }
  redraw();
}

function versionsTable(g) {
  return g.merged ? h('table', { class: 'data versions' },
    h('thead', {}, h('tr', {}, ['Version', 'Played', 'Achievements', 'Last played'].map((c, i) => h('th', { class: i ? 'r' : '' }, c)))),
    h('tbody', {}, g.versions.map((v) => h('tr', {},
      h('td', {}, h('span', { class: 'dot', style: `background:${svcColor(v.service)};margin-right:6px` }), v.title),
      h('td', { class: 'r' }, hours(v.minutes)),
      h('td', { class: 'r' }, v.total ? `${int(v.earned)}/${int(v.total)} (${pct(v.percent)})` : 'None'),
      h('td', { class: 'r' }, date(v.lastPlayed)))))) : null;
}

// ---------- playtime rankings & history for one game ----------
function rankings(g) {
  const played = S.summary.games.filter((x) => (x.minutes || 0) > 0).sort((a, b) => b.minutes - a.minutes);
  const svcGames = played.filter((x) => servicesOf(x).includes(g.service));
  const rank = played.findIndex((x) => x.key === g.key) + 1;
  const svcRank = svcGames.findIndex((x) => x.key === g.key) + 1;
  const total = played.reduce((s, x) => s + x.minutes, 0);
  return { rank, of: played.length, svcRank, svcOf: svcGames.length, share: total ? (100 * (g.minutes || 0)) / total : 0 };
}

/** Daily playtime for a game (merged games add their versions up). */
function playtimeSeries(g, history) {
  const keys = g.merged ? g.versions.map((v) => v.key) : [g.key];
  const pts = [];
  for (const d of history.days || []) {
    let sum = null;
    for (const k of keys) {
      const v = d.games[k];
      if (v && v[0] != null) sum = (sum || 0) + v[0];
    }
    if (sum != null) pts.push({ date: d.date, minutes: sum });
  }
  return pts;
}

function playStats(pts) {
  if (!pts.length) return null;
  const last = pts[pts.length - 1];
  const since = (days) => {
    const cutoff = new Date(new Date(last.date) - days * 86400000).toISOString().slice(0, 10);
    const base = [...pts].reverse().find((p) => p.date <= cutoff);
    const from = base || pts[0];
    const inWindow = pts.filter((p) => p.date > from.date);
    let prev = from.minutes, active = 0;
    for (const p of inWindow) { if (p.minutes > prev) active++; prev = p.minutes; }
    return { delta: last.minutes - from.minutes, active, partial: !base, from: from.date };
  };
  let lastPlay = null;
  for (let i = pts.length - 1; i > 0; i--) {
    if (pts[i].minutes > pts[i - 1].minutes) { lastPlay = { date: pts[i].date, delta: pts[i].minutes - pts[i - 1].minutes }; break; }
  }
  return { d7: since(7), d30: since(30), lastPlay, start: pts[0].date, days: pts.length };
}

function activityFor(g) {
  const wrap = h('section', { class: 'activity' });
  if (!(g.minutes > 0)) {
    wrap.append(...[versionsTable(g), h('div', { class: 'note-box muted' }, g.minutes == null ? 'No playtime reported for this game.' : 'Not played yet.')].filter(Boolean));
    return wrap;
  }
  const r = rankings(g);
  const tile = (value, label) => h('div', { class: 'mini-tile' }, h('div', { class: 'v' }, value), h('div', { class: 'l' }, label));
  const tiles = h('div', { class: 'mini-tiles' },
    tile(`#${int(r.rank)}`, `most played of ${int(r.of)} games`),
    tile(r.share > 0 && r.share < 0.1 ? '<0.1%' : pct(r.share), 'of all your playtime'),
    tile(`#${int(r.svcRank)}`, `on ${svcName(g.service)} (of ${int(r.svcOf)})`));
  const chart = h('div', { class: 'chart' });
  const note = h('p', { class: 'desc' }, 'Loading playtime history…');
  wrap.append(...[tiles, versionsTable(g), h('h3', { class: 'act-h' }, 'Playtime over time'), chart, note].filter(Boolean));

  lazy.history().then((history) => {
    if (!wrap.isConnected && !document.querySelector('.drawer')) return;
    const pts = playtimeSeries(g, history);
    const st = playStats(pts);
    if (!st) { note.textContent = 'No history for this game yet.'; return; }
    const recent = (w, label) => (w.delta > 0
      ? `+${hours(w.delta)} ${w.partial ? `since tracking began (${date(w.from)})` : label}, played on ${w.active} day${w.active === 1 ? '' : 's'}`
      : `Not played ${w.partial ? 'since tracking began' : label}`);
    if (pts.length >= 2) tiles.append(tile(st.d30.delta > 0 ? `+${hours(st.d30.delta)}` : '0.0h', st.d30.partial ? 'since tracking began' : 'in the last 30 days'));
    if (pts.length < 2) {
      chart.remove();
      note.textContent = `Tracking began ${date(st.start)}. The chart fills in as daily syncs come in.`;
      return;
    }
    line(chart, pts.map((p) => ({ x: new Date(p.date), y: Math.round(p.minutes / 6) / 10,
      tip: `${date(p.date)}\n${hours(p.minutes)} played` })), { height: 150, format: (v) => hours(v * 60), zero: false, area: false });
    note.replaceChildren(...[
      h('span', {}, recent(st.d7, 'in the last 7 days')), h('br'),
      h('span', {}, recent(st.d30, 'in the last 30 days')),
      ...(st.lastPlay ? [h('br'), h('span', {}, `Most recent play: +${hours(st.lastPlay.delta)}, recorded ${date(st.lastPlay.date)}`)] : []),
      h('br'), h('span', { class: 'fine' }, 'Based on daily syncs, so a “day” is when the sync noticed the extra time.')]);
  }).catch(() => { note.textContent = 'Couldn’t load playtime history.'; });
  return wrap;
}

function achRow(a, reveal) {
  const spoiler = a.hidden && !a.earned && !reveal;
  const desc = h('div', { class: `d${spoiler ? ' spoiler' : ''}`, title: spoiler ? 'Hidden achievement – click to reveal' : null,
    onclick: spoiler ? (e) => e.currentTarget.classList.remove('spoiler') : null }, a.description || (a.hidden ? 'Hidden achievement' : ''));
  return h('div', { class: `ach${a.earned ? '' : ' locked'}` },
    img(a.icon),
    h('div', { style: 'min-width:0' }, h('div', { class: 'n' }, a.name, a.hidden ? h('span', { class: 'badge', style: 'margin-left:6px' }, 'hidden') : null), desc),
    h('div', { class: 'side' },
      a.rarity != null ? h('div', {}, h('b', {}, pct(a.rarity)), ' ', a.tier || '') : null,
      a.earned ? h('div', { class: 'when', title: a.earnedIn ? `Earned in: ${a.earnedIn.join(', ')}` : null }, a.earnedAt ? date(a.earnedAt) : 'Earned') : null,
      a.earnedIn && a.earnedIn.length > 1 ? h('div', { title: a.earnedIn.join('\n') }, `in ${a.earnedIn.length} versions`) : null));
}

function closeDrawer(updateHash = true) {
  document.querySelectorAll('.drawer, .scrim').forEach((e) => e.remove());
  document.body.style.overflow = '';
  if (updateHash && location.hash.startsWith('#game/')) history.replaceState(null, '', '#games');
}

// ---------- chart card helper ----------
function card(title, desc, build, table, cls = '') {
  const chart = h('div', { class: 'chart' });
  const tableWrap = h('div', { hidden: true });
  const btn = table ? h('button', { class: 'ghost', onclick: () => {
    tableWrap.hidden = !tableWrap.hidden; btn.textContent = tableWrap.hidden ? 'Table' : 'Hide table';
    if (!tableWrap.hidden && !tableWrap.firstChild) tableWrap.append(makeTable(table()));
  } }, 'Table') : null;
  const el = h('section', { class: `card ${cls}` }, h('div', { class: 'card-head' }, h('div', {}, h('h2', {}, title), desc ? h('p', { class: 'desc' }, desc) : null), btn),
    chart, tableWrap);
  requestAnimationFrame(() => build(chart));
  return el;
}
function makeTable({ head, rows }) {
  return h('table', { class: 'data' }, h('thead', {}, h('tr', {}, head.map((c, i) => h('th', { class: i ? 'r' : '' }, c)))),
    h('tbody', {}, rows.map((r) => h('tr', {}, r.map((c, i) => h('td', { class: i ? 'r' : '' }, c))))));
}

// ---------- stats tab ----------
async function renderStats(view) {
  view.replaceChildren(h('div', { class: 'note-box' }, 'Loading…'));
  const unlocks = await lazy.unlocks();
  const games = S.summary.games;
  const bySvc = Object.entries(S.summary.totals.byService).sort((a, b) => b[1].minutes - a[1].minutes);

  const topPlayed = [...games].filter((g) => g.minutes).sort((a, b) => b.minutes - a.minutes).slice(0, 15);

  // unlocks per month, last 24 months (including empty months)
  const months = [];
  const now = new Date();
  for (let i = 23; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    months.push({ key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`, d, value: 0 });
  }
  const mIdx = new Map(months.map((m) => [m.key, m]));
  for (const u of unlocks) {
    if (!u.at) continue;
    const d = new Date(u.at);
    const m = mIdx.get(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
    if (m) m.value++;
  }
  const tiers = TIERS.map((t) => ({ t, n: unlocks.filter((u) => u.tier === t).length }));
  const rarest = unlocks.filter((u) => u.rarity != null).sort((a, b) => a.rarity - b.rarity).slice(0, 12);
  const recent = unlocks.filter((u) => u.at).slice(0, 12);
  const title = (key) => S.gamesByKey.get(key)?.title || '';

  const feed = (items, right) => h('ul', { class: 'feed' }, items.map((u) => h('li', {},
    img(u.icon),
    h('div', { style: 'min-width:0' }, h('div', { class: 't' }, u.name), h('div', { class: 's' }, u.version || title(u.key))),
    h('div', { class: 'r' }, right(u)))));

  view.replaceChildren(h('div', { class: 'grid2' },
    card('Unlocks per month', 'Achievements earned in each of the last 24 months', (el) => columns(el,
      months.map((m) => ({ label: monthLabel(m.d), value: m.value,
        tip: `${m.d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })}\n${int(m.value)} achievements` }))),
      () => ({ head: ['Month', 'Achievements'], rows: months.map((m) => [m.d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }), int(m.value)]) }), 'wide'),
    card('Time played by service', 'Hours reported by each service', (el) => hbars(el, bySvc.map(([s, v]) => ({
      label: svcName(s), value: v.minutes, display: hours(v.minutes), swatch: svcColor(s), color: svcColor(s),
      tip: `${svcName(s)}\n${hours(v.minutes)} across ${int(v.games)} games` }))),
      () => ({ head: ['Service', 'Hours', 'Games', 'Achievements'], rows: bySvc.map(([s, v]) => [svcName(s), hours(v.minutes), int(v.games), `${int(v.earned)} / ${int(v.total)}`]) })),
    card('Earned achievements by rarity', 'Exophase rarity tier of each achievement you’ve unlocked', (el) => hbars(el, tiers.map(({ t, n }) => ({
      label: t, value: n, color: tierColor(t), tip: `${t}\n${int(n)} achievements (${pct((100 * n) / Math.max(1, unlocks.length))})` }))),
      () => ({ head: ['Tier', 'Achievements'], rows: tiers.map(({ t, n }) => [t, int(n)]) })),
    card('Most played games', 'Top 15 by playtime', (el) => hbars(el, topPlayed.map((g) => ({
      label: g.title, value: g.minutes, display: hours(g.minutes), swatch: svcColor(g.service),
      tip: `${g.title}\n${hoursExact(g.minutes)} on ${svcName(g.service)}` }))),
      () => ({ head: ['Game', 'Hours'], rows: topPlayed.map((g) => [g.title, hours(g.minutes)]) }), 'wide'),
    h('section', { class: 'card' }, h('h2', {}, 'Rarest unlocks'), h('p', { class: 'desc' }, 'Lowest share of Exophase players who have them'),
      rarest.length ? feed(rarest, (u) => [h('b', {}, pct(u.rarity)), h('br'), u.tier]) : h('div', { class: 'note-box' }, 'No rarity data yet.')),
    h('section', { class: 'card' }, h('h2', {}, 'Recent unlocks'), h('p', { class: 'desc' }, 'Latest achievements earned'),
      recent.length ? feed(recent, (u) => [h('b', {}, date(u.at)), h('br'), u.rarity != null ? pct(u.rarity) : '']) : h('div', { class: 'note-box' }, 'Nothing yet.')),
  ));
}

// ---------- history tab ----------
async function renderHistory(view) {
  view.replaceChildren(h('div', { class: 'note-box' }, 'Loading…'));
  const [history, unlocks] = await Promise.all([lazy.history(), lazy.unlocks()]);
  const days = history.days || [];

  // cumulative achievements from unlock timestamps: full history, not just since tracking began
  const dated = unlocks.filter((u) => u.at).map((u) => u.at).sort();
  const cum = [];
  const perDay = new Map();
  for (const at of dated) perDay.set(at.slice(0, 10), (perDay.get(at.slice(0, 10)) || 0) + 1);
  let run = 0;
  for (const [d, n] of [...perDay.entries()].sort()) { run += n; cum.push({ x: new Date(d), y: run }); }
  const undated = unlocks.length - dated.length;

  const hoursPts = days.map((d) => ({ x: new Date(d.date), y: Math.round(d.totals.minutes / 6) / 10,
    tip: `${date(d.date)}\n${hours(d.totals.minutes)} played · ${int(d.totals.earned)} achievements` }));

  const changes = h('section', { class: 'card wide' });
  const windows = [[7, 'Last 7 days'], [30, 'Last 30 days'], [90, 'Last 90 days'], [0, 'Since tracking began']];
  let win = 30;
  function drawChanges() {
    const latest = days[days.length - 1];
    if (days.length < 2) {
      changes.replaceChildren(h('h2', {}, 'What changed'),
        h('p', { class: 'note-box' }, `Tracking started ${date(days[0]?.date)}. Changes appear here once there are snapshots from two different days.`));
      return;
    }
    const cutoff = win ? new Date(new Date(latest.date) - win * 86400000).toISOString().slice(0, 10) : days[0].date;
    const base = [...days].reverse().find((d) => d.date <= cutoff) || days[0];
    const rows = [];
    const km = S.summary.keyMap || {};
    const agg = new Map();
    for (const [raw, [min, earned]] of Object.entries(latest.games)) {
      const key = km[raw] || raw;
      const [bMin, bEarned] = base.games[raw] || [0, 0];
      const r = agg.get(key) || { key, dMin: 0, dEarned: 0, isNew: true };
      r.dMin += (min || 0) - (bMin || 0);
      r.dEarned += earned - (bEarned || 0);
      if (raw in base.games) r.isNew = false;
      agg.set(key, r);
    }
    for (const r of agg.values()) if (r.dMin > 0 || r.dEarned > 0 || r.isNew) rows.push(r);
    rows.sort((a, b) => b.dMin - a.dMin || b.dEarned - a.dEarned);
    const tMin = rows.reduce((s, r) => s + Math.max(0, r.dMin), 0), tEarn = rows.reduce((s, r) => s + Math.max(0, r.dEarned), 0);
    changes.replaceChildren(
      h('div', { class: 'card-head' }, h('div', {}, h('h2', {}, 'What changed'),
        h('p', { class: 'desc' }, `${date(base.date)} → ${date(latest.date)}: `, h('b', {}, `+${hours(tMin)}`), ' played, ',
          h('b', {}, `+${int(tEarn)}`), ' achievements, ', `${rows.filter((r) => r.isNew).length} new games`)),
        h('span', { class: 'seg' }, windows.map(([k, l]) => h('button', { 'aria-pressed': String(+k === win),
          onclick: () => { win = +k; drawChanges(); } }, l)))),
      rows.length ? makeTable({ head: ['Game', 'Time played', 'Achievements', ''], rows: rows.slice(0, 40).map((r) => {
        const g = S.gamesByKey.get(r.key);
        return [g ? h('a', { href: `#game/${encodeURIComponent(r.key)}` }, g.title) : r.key,
          r.dMin > 0 ? h('span', { class: 'delta-up' }, `+${hoursExact(r.dMin)}`) : '—',
          r.dEarned > 0 ? h('span', { class: 'delta-up' }, `+${r.dEarned}`) : '—', r.isNew ? h('span', { class: 'badge' }, 'new') : ''];
      }) }) : h('p', { class: 'note-box' }, 'No activity in this period.'));
  }
  drawChanges();

  view.replaceChildren(h('div', { class: 'grid2' },
    card('Achievements over time', `Running total from unlock dates${undated ? ` (${int(undated)} without a date not shown)` : ''}`,
      (el) => (cum.length ? line(el, cum, { format: (v) => `${int(v)} achievements` }) : el.append('No unlocks yet.')),
      () => ({ head: ['Date', 'Total'], rows: cum.filter((_, i) => i % Math.ceil(cum.length / 60) === 0 || i === cum.length - 1).map((p) => [date(p.x.toISOString()), int(p.y)]) }), 'wide'),
    card('Hours played over time', days.length > 1 ? `Total playtime at each daily snapshot since ${date(days[0].date)}`
      : 'Builds up from each daily sync (one snapshot so far)',
      (el) => line(el, hoursPts, { format: (v) => hours(v * 60), zero: false, area: false }),
      () => ({ head: ['Date', 'Hours', 'Achievements'], rows: days.map((d) => [date(d.date), hours(d.totals.minutes), int(d.totals.earned)]) }), 'wide'),
    changes));
}

// ---------- routing ----------
function route() {
  const hash = location.hash || '#games';
  if (hash.startsWith('#game/')) {
    if (!$('#view').firstChild) show('games');
    openGame(decodeURIComponent(hash.slice(6)));
    return;
  }
  closeDrawer(false);
  show(['games', 'stats', 'history'].includes(hash.slice(1)) ? hash.slice(1) : 'games');
}
function show(tab) {
  document.querySelectorAll('.tabs a').forEach((a) => (a.ariaCurrent = a.dataset.tab === tab ? 'page' : null));
  hideTip();
  const view = $('#view');
  ({ games: renderGames, stats: renderStats, history: renderHistory })[tab](view);
}

document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('.drawer')) closeDrawer(); });
window.addEventListener('hashchange', route);

(async () => {
  try {
    S.summary = await getJSON('data/summary.json');
  } catch (e) {
    $('#updated').textContent = `Couldn’t load data (${e.message}). Run the sync first.`;
    return;
  }
  S.summary.games.forEach((g) => S.gamesByKey.set(g.key, g));
  renderHeader();
  route();
})();
