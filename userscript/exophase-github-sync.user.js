// ==UserScript==
// @name         Exophase → GitHub sync
// @namespace    exophase-tracker
// @version      1.0.0
// @description  Syncs your Exophase games and achievements to your exophase-tracker GitHub repo while you browse Exophase.
// @match        https://www.exophase.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @connect      api.github.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

/*
 * Why a browser script: Exophase blocks requests from GitHub's servers, but not from your browser.
 * So the browser fetches the data and commits it to your repo; GitHub Actions only builds the site.
 *
 * Open the panel from the Tampermonkey menu ("Exophase sync: open panel") or the pill bottom-left.
 * The GitHub token is kept in Tampermonkey's storage (not the page's), and GitHub requests go through
 * Tampermonkey rather than the page, so Exophase's page scripts can't see it.
 */
(function () {
  'use strict';

  // ======================================================================
  // Core: pure sync logic. No browser globals — also runs under Node for tests.
  // ======================================================================
  const Core = (() => {
    const STALE_DAYS = 14;
    const REFRESH_PER_RUN = 20;
    const DROP_TOLERANCE = 0.9;
    const CHECKPOINT_EVERY = 50;

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const isoNow = (d = new Date()) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
    function iso(ts) {
      const n = Number(ts || 0);
      if (!Number.isFinite(n) || n <= 0 || n > Date.now() / 1000 + 2 * 86400) return null;
      return isoNow(new Date(n * 1000));
    }
    const gameKey = (g) => `${g.master_playerid}-${g.master_id}`;
    const fingerprint = (g) => [g.earned, g.total, g.lastUnlock, g.lastPlayed];
    const sameFp = (a, b) => JSON.stringify(a) === JSON.stringify(b);

    function normaliseGame(g) {
      const meta = g.meta || {};
      const u = g.playtimeUnits;
      const minutes = u && typeof u === 'object' ? (Number(u.hours) || 0) * 60 + (Number(u.minutes) || 0) : null;
      return {
        key: gameKey(g),
        gameId: g.master_id,
        servicePlayerId: g.master_playerid,
        title: meta.title || '',
        service: meta.environment_slug || '',
        platforms: (meta.platforms || []).filter((p) => p && typeof p === 'object').map((p) => p.name),
        status: g.status ?? null,
        percent: g.percent ?? null,
        earned: Number(g.earned_awards) || 0,
        total: g.total_awards ?? null,
        exp: g.earned_exp || 0,
        playtime: g.playtime ?? null,
        minutes,
        firstPlayed: iso(g.firstplayed),
        lastPlayed: iso(g.lastplayed_utc || g.lastplayed),
        lastUnlock: iso(g.lastunlock),
        completed: iso(g.completion_date_utc || g.completion_date),
        awardsUrl: String(meta.endpoint_awards || '').split('#')[0],
        image: g.resource_tile || g.resource_standard || '',
        cover: g.resource_standard || '',
      };
    }

    function computeTotals(games) {
      const withSets = games.filter((g) => (g.total || 0) > 0);
      const known = games.filter((g) => g.minutes).map((g) => g.minutes);
      const byService = {};
      for (const g of games) {
        const s = (byService[g.service || 'other'] ??= { games: 0, minutes: 0, earned: 0, total: 0 });
        s.games += 1; s.minutes += g.minutes || 0; s.earned += g.earned; s.total += g.total || 0;
      }
      return {
        games: games.length,
        gamesWithAchievements: withSets.length,
        completed: games.filter((g) => g.status === 'complete').length,
        earned: games.reduce((s, g) => s + g.earned, 0),
        possible: withSets.reduce((s, g) => s + (g.total || 0), 0),
        exp: Math.round(games.reduce((s, g) => s + (g.exp || 0), 0)),
        minutes: known.reduce((a, b) => a + b, 0),
        unknownPlaytime: games.length - known.length,
        averageCompletion: withSets.length
          ? Math.round((withSets.reduce((s, g) => s + (g.percent || 0), 0) / withSets.length) * 100) / 100 : 0,
        byService,
      };
    }

    function updateHistory(history, at, games, totals) {
      history = history && Array.isArray(history.days) ? history : { version: 1, days: [] };
      const day = at.slice(0, 10);
      const entry = {
        date: day, at,
        totals: Object.fromEntries(['games', 'completed', 'earned', 'possible', 'exp', 'minutes'].map((k) => [k, totals[k]])),
        games: Object.fromEntries(games.map((g) => [g.key, [g.minutes, g.earned]])),
      };
      history.days = history.days.filter((d) => d.date !== day).concat([entry]).sort((a, b) => a.date.localeCompare(b.date));
      return history;
    }

    /** Achievements page → list. `parseHTML(html)` returns a Document (DOMParser in browsers, linkedom in tests). */
    function parseAwards(doc) {
      return [...doc.querySelectorAll('li.award[data-master]')].map((li) => {
        let group = '';
        const ul = li.closest('ul');
        for (let el = ul && ul.previousElementSibling; el; el = el.previousElementSibling) {
          const tag = el.tagName.toLowerCase();
          if (tag === 'ul') break;
          if (tag === 'h3' && el.classList.contains('dlc-add-on')) { group = clean(el.textContent); break; }
        }
        const a = li.querySelector('.award-title a');
        const titleEl = li.querySelector('.award-title');
        const avg = li.querySelector('.award-average span');
        const avgText = avg ? clean(avg.textContent) : '';
        const tip = avg ? avg.getAttribute('data-tippy-content') || '' : '';
        const exp = avgText.match(/\(([\d.,]+)\)/);
        const tier = tip.match(/^\s*([^(]+?)\s*\(/);
        const img = li.querySelector('img.award-image');
        const av = li.getAttribute('data-average');
        const pts = li.getAttribute('data-points') || '';
        const ord = li.getAttribute('data-award-id') || '';
        const desc = li.querySelector('.award-description');
        return {
          id: Number(li.getAttribute('data-master')),
          order: /^\d+$/.test(ord) ? Number(ord) : null,
          name: a ? clean(a.textContent) : clean(titleEl && titleEl.textContent),
          description: desc ? clean(desc.textContent) : '',
          group,
          hidden: li.classList.contains('secret'),
          rarity: av != null && av !== '' && !Number.isNaN(Number(av)) ? Number(av) : null,
          tier: tier ? tier[1] : '',
          exp: exp ? Number(exp[1].replace(/,/g, '')) : null,
          points: /^\d+$/.test(pts) ? Number(pts) : null,
          type: li.getAttribute('data-type') || '',
          url: a ? a.getAttribute('href') || '' : '',
          icon: img ? img.getAttribute('src') || '' : '',
        };
      });
    }

    function earnedOnlyList(earned) {
      return earned.map((e) => {
        const name = String(e.slug || '').replace(/-/g, ' ').trim();
        return {
          id: Number(e.masterAwardId || e.awardid), order: null,
          name: name ? name[0].toUpperCase() + name.slice(1) : '',
          description: '', group: '', hidden: false, rarity: null, tier: '', exp: null, points: null, type: '',
          url: e.endpoint ? 'https://www.exophase.com' + e.endpoint : '',
          icon: e.icons && e.icons.s ? 'https://m.exophase.com' + e.icons.s : '',
        };
      });
    }

    function merge(list, earned) {
      const byId = new Map(earned.map((e) => [Number(e.masterAwardId || e.awardid), e]));
      const out = list.map((a) => {
        const e = byId.get(a.id);
        byId.delete(a.id);
        return { ...a, earned: !!e, earnedAt: e ? iso(e.timestamp) : null };
      });
      for (const a of earnedOnlyList([...byId.values()])) {
        const e = earned.find((x) => Number(x.masterAwardId || x.awardid) === a.id);
        out.push({ ...a, earned: true, earnedAt: iso(e.timestamp) });
      }
      return out;
    }

    /** Exophase client. `request(url, kind)` must resolve {status, text} (kind is 'json' or 'html'). */
    function exophaseClient(request, { delay = 450, apiBase = 'https://api.exophase.com/public', webBase = '' } = {}) {
      let last = 0;
      let count = 0;
      async function get(url, kind) {
        for (let attempt = 0; attempt < 4; attempt++) {
          const wait = delay - (Date.now() - last);
          if (wait > 0) await sleep(wait);
          last = Date.now();
          count++;
          let res;
          try { res = await request(url, kind); }
          catch (e) { if (attempt === 3) throw e; await sleep(1500 * 2 ** attempt); continue; }
          if (res.status === 429 || res.status >= 500) { if (attempt === 3) throw new Error(`HTTP ${res.status}`); await sleep(2000 * 2 ** attempt); continue; }
          if (res.status === 403) throw Object.assign(new Error('Blocked by Exophase (HTTP 403)'), { blocked: true });
          if (res.status >= 400) throw new Error(`HTTP ${res.status} for ${url}`);
          if (kind === 'json') {
            try { return JSON.parse(res.text); } catch { throw new Error(`Invalid JSON from ${url}`); }
          }
          return res.text;
        }
        throw new Error(`Gave up on ${url}`);
      }
      const rebase = (u) => (webBase ? webBase + new URL(u).pathname : u);
      return {
        get requests() { return count; },
        async games(playerId, log) {
          const games = [];
          const seen = new Set();
          for (let page = 1; page <= 200; page++) {
            const j = await get(`${apiBase}/player/${playerId}/games?page=${page}&environment=&sort=1&showHidden=0`, 'json');
            const batch = (j && j.games) || [];
            if (!j || j.success !== true) {
              if (page > 1 && !batch.length) break;
              throw new Error(`Games API did not confirm success on page ${page}`);
            }
            if (!batch.length) break;
            for (const g of batch) {
              const k = gameKey(g);
              if (seen.has(k)) throw new Error(`Game ${k} repeated in pagination`);
              seen.add(k);
            }
            games.push(...batch);
            log && log(`Games list: ${games.length}`);
            if (batch.length < 50) return games;
          }
          return games;
        },
        async earned(servicePlayerId, gameId) {
          const j = await get(`${apiBase}/player/${servicePlayerId}/game/${gameId}/earned`, 'json');
          if (!j || j.success === false || !Array.isArray(j.list)) throw new Error('No earned list');
          return j.list;
        },
        page: (url) => get(rebase(url), 'html'),
      };
    }

    /**
     * One sync. `repo` = { readJSON(path) -> obj|null, putFile(path, text) (stages + uploads a blob),
     * commit(message) (commits everything staged so far) }.
     */
    async function runSync({ exo, repo, parseHTML, log = () => {}, allowDrop = false, now = () => new Date() }) {
      const started = isoNow(now());
      const warnings = [];
      const config = (await repo.readJSON('config.json')) || {};
      const playerId = String(config.playerId || '');
      if (!playerId) throw new Error('config.json in the repo has no playerId');
      const index = (await repo.readJSON('data/index.json')) || { version: 1, games: {} };
      index.games = index.games || {};
      const prevCount = index.gameCount || 0;

      log('Downloading games list…');
      const raw = await exo.games(playerId, log);
      if (!raw.length) throw new Error('Exophase returned no games — nothing changed.');
      if (prevCount && raw.length < prevCount * DROP_TOLERANCE && !allowDrop) {
        throw Object.assign(new Error(`Game count fell from ${prevCount} to ${raw.length}. If you hid or removed games on purpose, use “Sync anyway”.`), { drop: true });
      }
      const retrievedAt = isoNow(now());
      const games = raw.map(normaliseGame);

      const cutoff = isoNow(new Date(now().getTime() - STALE_DAYS * 86400000));
      const plans = [];
      for (const g of games) {
        if (!((g.total || 0) > 0 || g.earned > 0)) continue;
        const prev = index.games[g.key];
        const need = !prev || !sameFp(prev.fingerprint, fingerprint(g)) || !['page', 'import'].includes(prev.listSource)
          || (prev.total !== undefined && prev.total !== g.total);
        plans.push({ g, prev, need, stale: !need && (prev.listFetchedAt || '') < cutoff });
      }
      plans.filter((p) => p.stale).sort((a, b) => (a.prev.listFetchedAt || '').localeCompare(b.prev.listFetchedAt || ''))
        .slice(0, REFRESH_PER_RUN).forEach((p) => { p.need = true; });
      const todo = plans.filter((p) => p.need);
      log(`${games.length} games; updating ${todo.length}.`);

      let blockedStreak = 0, pagesBlocked = false, sinceCheckpoint = 0;
      for (let i = 0; i < todo.length; i++) {
        const { g, prev } = todo[i];
        let earned;
        try { earned = g.earned > 0 ? await exo.earned(g.servicePlayerId, g.gameId) : []; }
        catch (e) { warnings.push(`${g.title}: earned list failed (${e.message})`); continue; }
        let list = null;
        if (g.awardsUrl && !pagesBlocked) {
          try {
            list = parseAwards(parseHTML(await exo.page(g.awardsUrl)));
            blockedStreak = 0;
            if (!list.length) { list = null; warnings.push(`${g.title}: achievements page had no achievements`); }
          } catch (e) {
            warnings.push(`${g.title}: achievements page failed (${e.message})`);
            if (e.blocked && ++blockedStreak >= 5) { pagesBlocked = true; warnings.push('Stopped requesting achievement pages (repeatedly blocked).'); }
          }
        }
        if (!list && prev && ['page', 'import'].includes(prev.listSource)) {
          continue; // keep the existing full list; retried next sync because the fingerprint isn't updated
        }
        const source = list ? 'page' : 'earned-only';
        const at = isoNow(now());
        const achievements = merge(list || earnedOnlyList(earned), earned);
        const got = achievements.filter((a) => a.earned).length;
        if (got !== g.earned) warnings.push(`${g.title}: profile says ${g.earned} earned, earned list has ${got}`);
        const rec = {
          key: g.key, title: g.title, fingerprint: fingerprint(g), listSource: source,
          listFetchedAt: list ? at : (prev && prev.listFetchedAt) || null, earnedFetchedAt: at, total: g.total, achievements,
        };
        await repo.putFile(`data/achievements/${g.key}.json`, JSON.stringify(rec) + '\n');
        index.games[g.key] = { title: g.title, fingerprint: rec.fingerprint, listSource: source, listFetchedAt: rec.listFetchedAt, total: g.total };
        log(`Achievements: ${i + 1}/${todo.length} — ${g.title}`);
        if (++sinceCheckpoint >= CHECKPOINT_EVERY && i < todo.length - 1) {
          // save progress so closing the tab mid-way doesn't lose it
          await repo.putFile('data/index.json', JSON.stringify(index) + '\n');
          await repo.commit(`Exophase sync checkpoint (${i + 1}/${todo.length})`);
          sinceCheckpoint = 0;
        }
      }

      const totals = computeTotals(games);
      index.gameCount = games.length;
      index.updatedAt = isoNow(now());
      const history = updateHistory(await repo.readJSON('data/history.json'), retrievedAt, games, totals);
      const missing = plans.filter((p) => !['page', 'import'].includes((index.games[p.g.key] || {}).listSource)).map((p) => p.g.title).sort();
      const report = {
        source: 'browser', startedAt: started, finishedAt: isoNow(now()), requests: exo.requests, games: games.length,
        updated: todo.length, pagesBlocked, missingFullLists: missing, orphanedCaches: [], warnings,
      };
      await repo.putFile('data/games.json', JSON.stringify({ version: 1, playerId, generatedAt: isoNow(now()), retrievedAt, totals, games }, null, 1) + '\n');
      await repo.putFile('data/history.json', JSON.stringify(history) + '\n');
      await repo.putFile('data/index.json', JSON.stringify(index) + '\n');
      await repo.putFile('data/last_run.json', JSON.stringify(report, null, 1) + '\n');
      const commit = await repo.commit(`Exophase sync: ${totals.games} games, ${totals.earned}/${totals.possible} achievements`);
      log(`Done: ${todo.length} games updated, ${warnings.length} warnings.`);
      return { report, totals, commit };
    }

    /** GitHub repo via the Git Data API. `api(method, path, body, accept)` resolves {status, text}. */
    function githubRepo(api, { repo, branch = 'main', blobGapMs = 1100 } = {}) {
      const staged = new Map(); // path -> blob sha
      let lastBlob = 0;
      async function call(method, path, body, accept) {
        const res = await api(method, `/repos/${repo}${path}`, body, accept);
        if (res.status === 401) throw new Error('GitHub rejected the token (expired or wrong?)');
        if (res.status === 403 && /rate limit|secondary/i.test(res.text)) throw new Error('GitHub rate limit hit — try again in a few minutes');
        if (res.status === 403 || res.status === 404) {
          if (method === 'GET' && path.startsWith('/contents/') && res.status === 404) return null;
          throw new Error(`GitHub ${res.status}: check the repo name and that the token has Contents: read and write on it`);
        }
        if (res.status >= 400) { const err = new Error(`GitHub ${res.status} on ${method} ${path}: ${res.text.slice(0, 200)}`); err.status = res.status; throw err; }
        return res;
      }
      return {
        async readJSON(path) {
          const res = await call('GET', `/contents/${path}?ref=${encodeURIComponent(branch)}`, null, 'application/vnd.github.raw+json');
          if (!res) return null;
          try { return JSON.parse(res.text); } catch { throw new Error(`${path} in the repo isn't valid JSON`); }
        },
        async putFile(path, text) {
          // GitHub limits content creation (~80/min), so blobs are paced
          const wait = blobGapMs - (Date.now() - lastBlob);
          if (wait > 0) await sleep(wait);
          lastBlob = Date.now();
          const res = await call('POST', '/git/blobs', { content: text, encoding: 'utf-8' });
          staged.set(path, JSON.parse(res.text).sha);
        },
        async commit(message) {
          if (!staged.size) return null;
          for (let attempt = 0; attempt < 3; attempt++) {
            const ref = JSON.parse((await call('GET', `/git/ref/heads/${encodeURIComponent(branch)}`)).text);
            const head = ref.object.sha;
            const baseTree = JSON.parse((await call('GET', `/git/commits/${head}`)).text).tree.sha;
            const tree = JSON.parse((await call('POST', '/git/trees', {
              base_tree: baseTree,
              tree: [...staged].map(([path, sha]) => ({ path, mode: '100644', type: 'blob', sha })),
            })).text).sha;
            const commit = JSON.parse((await call('POST', '/git/commits', { message, tree, parents: [head] })).text).sha;
            try {
              await call('PATCH', `/git/refs/heads/${encodeURIComponent(branch)}`, { sha: commit, force: false });
              staged.clear();
              return commit;
            } catch (e) {
              if (e.status !== 422 || attempt === 2) throw e; // 422 = someone pushed meanwhile: rebuild on the new head
            }
          }
          return null;
        },
      };
    }

    return { runSync, githubRepo, exophaseClient, parseAwards, normaliseGame, computeTotals, updateHistory, merge, iso, fingerprint };
  })();

  if (typeof module !== 'undefined' && module.exports) { module.exports = Core; return; }

  // ======================================================================
  // Browser side: settings, GitHub/Exophase transport, auto-sync, UI.
  // ======================================================================
  const KEY = { settings: 'settings', lastOk: 'lastSuccess', lock: 'lock', last: 'lastResult' };
  const DEFAULTS = { repo: '', branch: 'main', token: '', autoHours: 12, auto: true };
  const settings = () => ({ ...DEFAULTS, ...(GM_getValue(KEY.settings) || {}) });
  const configured = (s = settings()) => /^[\w.-]+\/[\w.-]+$/.test(s.repo) && s.token.length > 20;

  function ghApi(token) {
    return (method, path, body, accept) => new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method, url: 'https://api.github.com' + path,
        headers: {
          Authorization: `Bearer ${token}`, Accept: accept || 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28', ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        data: body ? JSON.stringify(body) : undefined,
        anonymous: true,
        timeout: 60000,
        onload: (r) => resolve({ status: r.status, text: r.responseText || '' }),
        onerror: () => reject(new Error('Network error talking to GitHub')),
        ontimeout: () => reject(new Error('GitHub request timed out')),
      });
    });
  }
  const exoRequest = async (url) => {
    const r = await fetch(url, { credentials: 'omit' });
    return { status: r.status, text: await r.text() };
  };
  const parseHTML = (html) => new DOMParser().parseFromString(html, 'text/html');

  // ---- lock so two tabs don't sync at once ----
  const tabId = Math.random().toString(36).slice(2);
  function takeLock() {
    const l = GM_getValue(KEY.lock);
    if (l && l.id !== tabId && Date.now() - l.at < 10 * 60000) return false;
    GM_setValue(KEY.lock, { id: tabId, at: Date.now() });
    return true;
  }
  const refreshLock = () => GM_setValue(KEY.lock, { id: tabId, at: Date.now() });
  const releaseLock = () => { const l = GM_getValue(KEY.lock); if (l && l.id === tabId) GM_setValue(KEY.lock, null); };

  let running = false;
  async function sync({ allowDrop = false, manual = false } = {}) {
    const s = settings();
    if (running) return;
    if (!configured(s)) { openPanel(); return; }
    if (!takeLock()) { if (manual) pill('Another Exophase tab is already syncing', 'info', 6000); return; }
    running = true;
    renderPanelStatus();
    const log = (m) => { refreshLock(); pill(`Exophase sync: ${m}`, 'busy'); };
    try {
      const repo = Core.githubRepo(ghApi(s.token), { repo: s.repo, branch: s.branch || 'main' });
      const exo = Core.exophaseClient(exoRequest);
      const res = await Core.runSync({ exo, repo, parseHTML, log, allowDrop });
      GM_setValue(KEY.lastOk, Date.now());
      GM_setValue(KEY.last, { ok: true, at: Date.now(), commit: res.commit, warnings: res.report.warnings.slice(0, 20),
        summary: `${res.totals.games} games · ${res.totals.earned}/${res.totals.possible} achievements · ${res.report.updated} updated` });
      pill(`Exophase sync done — ${res.report.updated} game${res.report.updated === 1 ? '' : 's'} updated${res.report.warnings.length ? `, ${res.report.warnings.length} warnings` : ''}`, 'ok', 8000);
    } catch (e) {
      GM_setValue(KEY.last, { ok: false, at: Date.now(), error: e.message, drop: !!e.drop });
      pill(`Exophase sync failed: ${e.message}`, 'err', 15000);
    } finally {
      running = false;
      releaseLock();
      renderPanelStatus();
    }
  }

  // ---- UI ----
  const css = `
    .exs-pill{position:fixed;left:16px;bottom:16px;z-index:2147483646;max-width:min(520px,80vw);padding:8px 14px;border-radius:20px;
      font:500 12px/1.35 system-ui,sans-serif;color:#fff;background:#2a2f37;box-shadow:0 4px 18px rgba(0,0,0,.35);cursor:pointer}
    .exs-pill.ok{background:#1f6f3a}.exs-pill.err{background:#9b2c2c}.exs-pill.busy{background:#2459a8}
    .exs-panel{position:fixed;left:16px;bottom:64px;z-index:2147483647;width:380px;max-width:calc(100vw - 32px);background:#14171c;color:#e8e8e8;
      font:13px/1.45 system-ui,sans-serif;border:1px solid #3a3f47;border-radius:12px;box-shadow:0 10px 40px rgba(0,0,0,.55);padding:16px}
    .exs-panel h3{margin:0 0 10px;font-size:15px}.exs-panel label{display:block;margin:8px 0 3px;color:#aab2bd;font-size:12px}
    .exs-panel input[type=text],.exs-panel input[type=password],.exs-panel input[type=number]{width:100%;box-sizing:border-box;padding:7px 9px;
      background:#0d0f12;border:1px solid #3a3f47;border-radius:6px;color:#e8e8e8;font:inherit}
    .exs-row{display:flex;gap:8px;margin-top:12px;flex-wrap:wrap}.exs-panel button{padding:7px 12px;border-radius:6px;border:1px solid #3a3f47;
      background:#1f242b;color:#e8e8e8;cursor:pointer;font:inherit}.exs-panel button.primary{background:#2f81f7;border-color:#2f81f7;color:#fff;font-weight:600}
    .exs-panel button:disabled{opacity:.5;cursor:default}.exs-status{margin-top:12px;padding:8px 10px;background:#1b1f25;border-radius:8px;font-size:12px;color:#c4cbd4;white-space:pre-wrap}
    .exs-x{position:absolute;top:10px;right:12px;background:none!important;border:0!important;font-size:18px!important;color:#999!important}
    .exs-panel a{color:#7cb4ff}.exs-check{display:flex;gap:6px;align-items:center;margin-top:10px;color:#c4cbd4}`;
  const style = document.createElement('style');
  style.textContent = css;
  document.documentElement.appendChild(style);

  let pillEl, pillTimer;
  function pill(text, kind = 'info', hideAfter) {
    if (!pillEl) {
      pillEl = document.createElement('div');
      pillEl.className = 'exs-pill';
      pillEl.onclick = openPanel;
      document.body.appendChild(pillEl);
    }
    pillEl.textContent = text;
    pillEl.className = `exs-pill ${kind}`;
    pillEl.style.display = '';
    clearTimeout(pillTimer);
    if (hideAfter) pillTimer = setTimeout(() => { if (pillEl) pillEl.style.display = 'none'; }, hideAfter);
  }

  let panel;
  function el(tag, props = {}, ...kids) {
    const e = Object.assign(document.createElement(tag), props);
    e.append(...kids.filter((k) => k != null));
    return e;
  }
  function openPanel() {
    if (panel) { panel.remove(); panel = null; return; }
    const s = settings();
    const repo = el('input', { type: 'text', value: s.repo, placeholder: 'Gameskiller01/Exophase-Exporter' });
    const branch = el('input', { type: 'text', value: s.branch || 'main' });
    const token = el('input', { type: 'password', value: s.token, placeholder: 'github_pat_…', autocomplete: 'off' });
    const hours = el('input', { type: 'number', value: s.autoHours, min: 1, max: 168 });
    const auto = el('input', { type: 'checkbox', checked: s.auto });
    const save = () => {
      GM_setValue(KEY.settings, { repo: repo.value.trim().replace(/^https:\/\/github\.com\//, '').replace(/\/$/, ''),
        branch: branch.value.trim() || 'main', token: token.value.trim(), autoHours: Math.max(1, Number(hours.value) || 12), auto: auto.checked });
    };
    const status = el('div', { className: 'exs-status' });
    const test = el('button', { textContent: 'Test connection', onclick: async () => {
      save();
      const st = settings();
      status.textContent = 'Checking…';
      try {
        const r = Core.githubRepo(ghApi(st.token), { repo: st.repo, branch: st.branch });
        const cfg = await r.readJSON('config.json');
        status.textContent = cfg && cfg.playerId
          ? `✓ Connected. Repo tracks Exophase player ${cfg.playerId}${cfg.username ? ` (${cfg.username})` : ''}.`
          : '✗ Connected, but config.json is missing or has no playerId.';
      } catch (e) { status.textContent = '✗ ' + e.message; }
    } });
    const go = el('button', { className: 'primary', textContent: 'Sync now', onclick: () => { save(); sync({ manual: true }); } });
    const anyway = el('button', { textContent: 'Sync anyway', style: 'display:none', onclick: () => sync({ manual: true, allowDrop: true }) });
    panel = el('div', { className: 'exs-panel' },
      el('button', { className: 'exs-x', textContent: '×', onclick: openPanel }),
      el('h3', { textContent: 'Exophase → GitHub sync' }),
      el('label', { textContent: 'Repository (owner/name)' }), repo,
      el('label', { textContent: 'Branch' }), branch,
      el('label', { textContent: 'GitHub token (fine-grained, Contents: read & write on this repo only)' }), token,
      el('label', { textContent: 'Auto-sync when you visit Exophase, at most every N hours' }), hours,
      el('label', { className: 'exs-check' }, auto, document.createTextNode('Auto-sync enabled')),
      el('div', { className: 'exs-row' }, el('button', { textContent: 'Save', onclick: () => { save(); status.textContent = 'Saved.'; } }), test, go, anyway),
      status);
    panel._status = status;
    panel._go = go;
    panel._anyway = anyway;
    document.body.appendChild(panel);
    renderPanelStatus();
  }
  function renderPanelStatus() {
    if (!panel) return;
    const last = GM_getValue(KEY.last);
    const s = settings();
    panel._go.disabled = running;
    panel._anyway.style.display = last && !last.ok && last.drop && !running ? '' : 'none';
    if (running) { panel._status.textContent = 'Syncing… (keep this tab open)'; return; }
    if (!last) { panel._status.textContent = configured(s) ? 'Not synced yet.' : 'Fill in the repo and token, then Test connection.'; return; }
    const when = new Date(last.at).toLocaleString();
    panel._status.textContent = last.ok
      ? `Last sync ${when}: ${last.summary}${last.warnings && last.warnings.length ? `\n\nWarnings:\n• ${last.warnings.join('\n• ')}` : ''}`
      : `Last sync ${when} failed:\n${last.error}`;
    if (last.ok && last.commit && configured(s)) {
      panel._status.append('\n', el('a', { href: `https://github.com/${s.repo}/commit/${last.commit}`, target: '_blank', rel: 'noopener', textContent: 'View commit' }));
    }
  }

  GM_registerMenuCommand('Exophase sync: open panel', openPanel);
  GM_registerMenuCommand('Exophase sync: sync now', () => sync({ manual: true }));

  // ---- auto-sync on visit ----
  const s = settings();
  if (!configured(s)) {
    if (/^\/user\//.test(location.pathname)) pill('Exophase sync: click to set up', 'info', 12000);
  } else if (s.auto && Date.now() - (GM_getValue(KEY.lastOk) || 0) > s.autoHours * 3600000) {
    setTimeout(() => sync(), 3000);
  }
})();
