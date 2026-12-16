// ==UserScript==
// @name         Exophase + Nintendo → GitHub sync
// @namespace    exophase-tracker
// @version      1.7.0
// @description  Syncs your Exophase games and achievements, Nintendo play history and Steam Replay to your Playtime Tracker GitHub repo.
// @match        https://www.exophase.com/*
// @match        https://store.steampowered.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM_addValueChangeListener
// @grant        unsafeWindow
// @connect      api.github.com
// @connect      accounts.nintendo.com
// @connect      app-api.znej.nintendo.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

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
        async games(playerId, log, sort = 1, { tolerateRepeats = false } = {}) {
          const games = [];
          const seen = new Set();
          for (let page = 1; page <= 200; page++) {
            const j = await get(`${apiBase}/player/${playerId}/games?page=${page}&environment=&sort=${sort}&showHidden=0`, 'json');
            const batch = (j && j.games) || [];
            if (!j || j.success !== true) {
              if (page > 1 && !batch.length) break;
              throw new Error(`Games API did not confirm success on page ${page}`);
            }
            if (!batch.length) break;
            const fresh = [];
            for (const g of batch) {
              const k = gameKey(g);
              if (seen.has(k)) {
                if (!tolerateRepeats) throw new Error(`Game ${k} repeated in pagination`);
                continue;
              }
              seen.add(k);
              fresh.push(g);
            }
            if (!fresh.length) break;
            games.push(...fresh);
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
    async function runSync({ exo, repo, parseHTML, log = () => {}, allowDrop = false, now = () => new Date(), extra = null }) {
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
      // Exophase's "first played" ordering is the only view that carries first-played dates
      // (its order shifts between pages, so repeats are skipped and dates from earlier syncs fill any gaps)
      const firstPlayed = { ...(index.firstPlayed || {}) };
      try {
        for (const g of await exo.games(playerId, null, 10, { tolerateRepeats: true })) if (Number(g.firstplayed) > 0) firstPlayed[gameKey(g)] = g.firstplayed;
      } catch (e) { warnings.push(`First-played dates unavailable (${e.message})`); }
      index.firstPlayed = Object.fromEntries(raw.map(gameKey).filter((k) => firstPlayed[k]).map((k) => [k, firstPlayed[k]]));
      const games = raw.map((g) => normaliseGame(firstPlayed[gameKey(g)] ? { ...g, firstplayed: firstPlayed[gameKey(g)] } : g));
      const noDate = games.filter((g) => !g.firstPlayed && g.service !== 'steam').length;
      if (noDate) warnings.push(`First-played date missing for ${noDate} game${noDate === 1 ? '' : 's'}; the next sync usually fills ${noDate === 1 ? 'it' : 'them'} in`);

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
      if (extra) {
        try { await extra({ repo, log, warnings, report }); }
        catch (e) { warnings.push(`Extra sync step failed: ${e.message}`); }
        await repo.putFile('data/last_run.json', JSON.stringify(report, null, 1) + '\n');
      }
      const commit = await repo.commit(`Exophase sync: ${totals.games} games, ${totals.earned}/${totals.possible} achievements`);
      log(`Done: ${todo.length} games updated, ${warnings.length} warnings.`);
      return { report, totals, commit };
    }

    /** GitHub repo via the Git Data API. `api(method, path, body, accept)` resolves {status, text}. */
    function githubRepo(api, { repo, branch = 'main', blobGapMs = 1100 } = {}) {
      const staged = new Map(); // path -> blob sha
      let lastBlob = 0;
      let knownHead = null; // the commit we last pushed: never trust a (possibly cached) read over it
      const fresh = (path) => `${path}${path.includes('?') ? '&' : '?'}_=${Date.now()}`; // defeat HTTP caching of GETs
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
          const res = await call('GET', fresh(`/contents/${path}?ref=${encodeURIComponent(branch)}`), null, 'application/vnd.github.raw+json');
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
            let head = knownHead;
            if (!head) head = JSON.parse((await call('GET', fresh(`/git/ref/heads/${encodeURIComponent(branch)}`))).text).object.sha;
            const baseTree = JSON.parse((await call('GET', `/git/commits/${head}`)).text).tree.sha;
            const tree = JSON.parse((await call('POST', '/git/trees', {
              base_tree: baseTree,
              tree: [...staged].map(([path, sha]) => ({ path, mode: '100644', type: 'blob', sha })),
            })).text).sha;
            const commit = JSON.parse((await call('POST', '/git/commits', { message, tree, parents: [head] })).text).sha;
            try {
              await call('PATCH', `/git/refs/heads/${encodeURIComponent(branch)}`, { sha: commit, force: false });
              staged.clear();
              knownHead = commit;
              return commit;
            } catch (e) {
              if (e.status !== 422 || attempt === 2) throw e; // 422 = someone pushed meanwhile: rebuild on the new head
              knownHead = null;
              await sleep(1500);
            }
          }
          return null;
        },
      };
    }

    // ---------- Nintendo Store play history ----------
    const NS_PLATFORMS = { HAC: 'Switch', BEE: 'Switch 2', CTR: '3DS', WUP: 'Wii U' };
    const isoDate = (v) => { if (!v) return null; const d = new Date(v); return Number.isNaN(+d) ? null : isoNow(d); };

    /** Title -> comparable form: no accents, symbols, capitals or "Switch 2 Edition" suffix. */
    const titleKey = (t) => String(t || '').replace(/[™®©]/g, '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      .replace(/\s*[–—-]\s*Nintendo Switch 2 Edition\s*$/i, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

    /** Exophase's Nintendo games that Nintendo says were played more than `slack` minutes after Exophase's
     *  last-played time: what an Exophase profile sync should pick up. */
    function exophaseBehind(nsTitles, exoGames, slack = 60) {
      const exo = new Map();
      for (const g of exoGames) if (g.service === 'nintendo') exo.set(titleKey(g.title), g);
      const out = new Map();
      for (const t of nsTitles) {
        const g = exo.get(titleKey(t.name));
        if (!g || !t.lastPlayed) continue;
        if ((Date.parse(t.lastPlayed) - (Date.parse(g.lastPlayed) || 0)) / 60000 > slack) {
          const seen = out.get(g.key);
          if (!seen || seen.lastPlayed < t.lastPlayed) out.set(g.key, { key: g.key, title: g.title, lastPlayed: t.lastPlayed });
        }
      }
      return [...out.values()];
    }

    /** Steam Replay page HTML -> that year's stats ({ account_id, year, playtime_stats, … }), or null.
     *  Since December 2026 the page carries them in its startup data, as JSON escaped inside a script; the depth of
     *  escaping is read from the backslashes before each quote. */
    function replayStatsFromHtml(html, accountId, year) {
      for (let from = 0; ;) {
        const i = html.indexOf('playtime_stats', from);
        if (i < 0) return null;
        from = i + 1;
        if (html[i - 1] !== '"') continue;
        let b = 0;
        while (html[i - 2 - b] === '\\') b++;
        const Q = '\\'.repeat(b) + '"';
        const start = html.lastIndexOf('{' + Q + 'account_id' + Q, i);
        if (start < 0) continue;
        let depth = 0, inStr = false, end = -1;
        for (let k = start; k < html.length; k++) {
          const c = html[k];
          if (c === '"') {
            let n = 0;
            while (html[k - 1 - n] === '\\') n++;
            if (n === b) inStr = !inStr;
            continue;
          }
          if (inStr) continue;
          if (c === '{') depth++;
          else if (c === '}' && --depth === 0) { end = k; break; }
        }
        if (end < 0) continue;
        let text = html.slice(start, end + 1);
        try {
          for (let lv = b; lv > 0; lv = (lv - 1) / 2) text = JSON.parse('"' + text + '"');
          const stats = JSON.parse(text);
          if (stats && stats.playtime_stats && (!year || stats.year === year) && (!accountId || stats.account_id === accountId)) return stats;
        } catch {}
      }
    }

    /** play_histories response -> data/nintendo/titles.json (titles you hid in Nintendo's app are left out). */
    function normaliseNintendo(resp, retrievedAt) {
      const hidden = new Set((resp.hiddenTitleList || []).map((h) => h.titleId));
      const all = resp.playHistories || [];
      return {
        version: 1, retrievedAt, hiddenCount: all.filter((p) => hidden.has(p.titleId)).length,
        titles: all.filter((p) => !hidden.has(p.titleId)).map((p) => ({
          titleId: p.titleId, name: p.titleName, platform: NS_PLATFORMS[p.platform] || p.platform,
          firstPlayed: isoDate(p.firstPlayedAt), lastPlayed: isoDate(p.lastPlayedAt),
          days: p.totalPlayedDays ?? null, minutes: p.totalPlayedMinutes ?? null, image: p.imageUrl || '',
          datePrecision: p.platform === 'CTR' || p.platform === 'WUP' ? 'day' : 'second',
        })),
      };
    }

    /** Add the recent per-day records to the accumulated log (data/nintendo/daily.json). */
    function mergeNintendoDaily(existing, resp, retrievedAt) {
      const daily = existing && existing.days ? existing : { version: 1, days: {}, names: {}, covered: [] };
      daily.names = daily.names || {};
      daily.covered = daily.covered || [];
      const hidden = new Set((resp.hiddenTitleList || []).map((h) => h.titleId));
      const dates = [];
      for (const day of resp.recentPlayHistories || []) {
        const d = String(day.playedDate).slice(0, 10);
        dates.push(d);
        const entries = {};
        for (const e of day.dailyPlayHistories || []) {
          if (hidden.has(e.titleId)) continue;
          entries[e.titleId] = e.totalPlayedMinutes;
          daily.names[e.titleId] = e.titleName;
        }
        daily.days[d] = entries;
      }
      if (dates.length) {
        const from = dates.sort()[0];
        const to = retrievedAt.slice(0, 10) > dates[dates.length - 1] ? retrievedAt.slice(0, 10) : dates[dates.length - 1];
        daily.covered.push([from, to]);
        daily.covered.sort((a, b) => a[0].localeCompare(b[0]));
        const merged = [];
        for (const r of daily.covered) {
          const last = merged[merged.length - 1];
          const next = last && new Date(new Date(last[1]).getTime() + 86400000).toISOString().slice(0, 10);
          if (last && r[0] <= next) last[1] = r[1] > last[1] ? r[1] : last[1];
          else merged.push([...r]);
        }
        daily.covered = merged;
      }
      return daily;
    }

    /** A per-game play-history response -> [{date, minutes}]. Field names vary between Nintendo's apps, so be lenient. */
    const TH_KEYS = ['playedDays', 'dailyPlayHistories', 'dailyPlayHistory', 'playHistories', 'items', 'histories', 'days', 'records'];
    const thDate = (d) => d && (d.playedDate || d.date || d.playedAt || d.day || d.targetDate);
    const thMins = (d) => d && (d.minutesPlayed ?? d.totalPlayedMinutes ?? d.playedMinutes ?? d.minutes ?? d.playTime ?? d.playedTime);
    function parseTitleHistory(resp) {
      if (!resp || typeof resp !== 'object') return null;
      const found = [resp, ...Object.values(resp).filter((v) => v && typeof v === 'object' && !Array.isArray(v))]
        .flatMap((o) => TH_KEYS.map((k) => o[k])).find(Array.isArray);
      if (!found) return null;  // not a shape we recognise: treat as "this address doesn't serve per-game history"
      const out = [];
      for (const d of found) {
        const when = thDate(d), mins = thMins(d);
        if (!when || mins == null) continue;
        out.push({ date: String(when).slice(0, 10), minutes: Number(mins) || 0 });
      }
      return out;
    }

    /** Key names of a reply, one level deep, without any values: enough to adapt the parser to a new shape. */
    function replyShape(j) {
      if (!j || typeof j !== 'object') return typeof j;
      const desc = (v) => (Array.isArray(v) ? `[${v.length && v[0] && typeof v[0] === 'object' ? Object.keys(v[0]).join(',') : ''}]`
        : v && typeof v === 'object' ? `{${Object.keys(v).join(',')}}` : '');
      return Object.entries(j).slice(0, 12).map(([k, v]) => k + desc(v)).join(' ');
    }

    /** Put one game's full day-by-day history into the daily log, marking that game's log complete up to `through`. */
    function mergeTitleHistory(existing, titleId, name, days, through) {
      const daily = existing && existing.days ? existing : { version: 1, days: {}, names: {}, covered: [] };
      daily.names = daily.names || {};
      daily.complete = daily.complete || {};
      for (const { date, minutes } of days) {
        if (minutes > 0) (daily.days[date] ??= {})[titleId] = minutes;
      }
      daily.names[titleId] = name;
      daily.complete[titleId] = through;
      return daily;
    }

    // ---------- Steam Replay ----------
    /** One GetUserYearInReview response -> per-game minutes per month + first-played dates. */
    function normaliseReplayYear(payload) {
      const ps = (((payload || {}).response || {}).stats || {}).playtime_stats;
      if (!ps) return null;
      const monthly = {};
      for (const mo of ps.months || []) {
        const key = new Date(mo.rtime_month * 1000).toISOString().slice(0, 7);
        const total = (mo.stats || {}).total_playtime_seconds || 0;
        const exact = new Map((mo.appid || []).map((a) => [a.appid, (a.stats || {}).total_playtime_seconds || 0]));
        const apps = new Set([...exact.keys(), ...(mo.game_summary || []).map((g) => g.appid)]);
        for (const app of apps) {
          const summary = (mo.game_summary || []).find((g) => g.appid === app);
          const secs = exact.has(app) ? exact.get(app) : (total * ((summary || {}).relative_playtime_percentagex100 || 0)) / 10000;
          if (secs <= 0) continue;
          (monthly[app] ??= {})[key] = [Math.round((secs / 60) * 10) / 10, exact.has(app) ? 0 : 1];
        }
      }
      const firstPlayed = {};
      for (const g of ps.game_summary || []) if (g.rtime_first_played_lifetime > 0) firstPlayed[g.appid] = iso(g.rtime_first_played_lifetime);
      // the first day each game was played in each month, and its longest run of consecutive days that year
      const firstDay = {}, streaks = {};
      for (const mo of ps.months || []) {
        const key = new Date(mo.rtime_month * 1000).toISOString().slice(0, 7);
        for (const a of mo.appid || []) if (a.rtime_first_played > 0) (firstDay[a.appid] ??= {})[key] = iso(a.rtime_first_played).slice(0, 10);
      }
      for (const g of ps.games || []) {
        const st = g.playtime_streak;
        if (st && st.rtime_start > 0 && st.longest_consecutive_days > 0) streaks[g.appid] = [iso(st.rtime_start).slice(0, 10), st.longest_consecutive_days];
      }
      return { year: (payload.response.stats || {}).year, monthly, firstPlayed, firstDay, streaks };
    }

    function mergeReplay(existing, years, exclude = new Set(), allowed = null) {
      const doc = existing && existing.monthly ? existing : { version: 1, years: [], monthly: {}, firstPlayed: {}, names: {}, coverage: {} };
      doc.coverage = doc.coverage || {};
      doc.firstDay = doc.firstDay || {};
      doc.streaks = doc.streaks || {};
      const keep = (app) => !exclude.has(Number(app)) && !(allowed && !allowed.has(Number(app)));
      for (const y of years) {
        if (!y || !y.year) continue;
        for (const app of Object.keys(doc.monthly)) {  // replace that year's months
          for (const m of Object.keys(doc.monthly[app])) if (m.startsWith(`${y.year}-`)) delete doc.monthly[app][m];
        }
        for (const app of Object.keys(doc.firstDay)) {
          for (const m of Object.keys(doc.firstDay[app])) if (m.startsWith(`${y.year}-`)) delete doc.firstDay[app][m];
        }
        for (const app of Object.keys(doc.streaks)) delete doc.streaks[app][y.year];
        for (const [app, months] of Object.entries(y.firstDay || {})) if (keep(app)) Object.assign(doc.firstDay[app] ??= {}, months);
        for (const [app, st] of Object.entries(y.streaks || {})) if (keep(app)) (doc.streaks[app] ??= {})[y.year] = st;
        for (const [app, months] of Object.entries(y.monthly)) {
          if (exclude.has(Number(app)) || (allowed && !allowed.has(Number(app)))) continue;
          Object.assign(doc.monthly[app] ??= {}, months);
        }
        for (const [app, fp] of Object.entries(y.firstPlayed)) {
          if (exclude.has(Number(app)) || (allowed && !allowed.has(Number(app)))) continue;
          if (!doc.firstPlayed[app] || fp < doc.firstPlayed[app]) doc.firstPlayed[app] = fp;
        }
        if (!doc.years.includes(y.year)) doc.years.push(y.year);
        doc.coverage[y.year] = { from: `${y.year}-01-01`, to: `${y.year}-12-14` };
      }
      doc.years.sort();
      for (const k of ['monthly', 'firstDay', 'streaks']) {
        for (const app of Object.keys(doc[k])) if (!Object.keys(doc[k][app]).length) delete doc[k][app];
      }
      return doc;
    }

    return { runSync, githubRepo, exophaseClient, parseAwards, normaliseGame, computeTotals, updateHistory, merge, iso, fingerprint,
      normaliseNintendo, mergeNintendoDaily, normaliseReplayYear, mergeReplay, parseTitleHistory, replyShape, mergeTitleHistory,
      exophaseBehind, replayStatsFromHtml };
  })();

  if (typeof module !== 'undefined' && module.exports) { module.exports = Core; return; }

  // On Steam's store (signed in, first-party): read Steam Replay from its pages for any finished year the repo lacks.
  if (location.hostname === 'store.steampowered.com') {
    collectSteamReplay();
    return;
  }

  function lastFinishedReplayYear(d = new Date()) {
    return d.getUTCMonth() === 11 && d.getUTCDate() >= 15 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
  }

  async function collectSteamReplay() {
    // the page's own fetch, so the request carries your Steam sign-in; the script's fetch as a fallback
    const fetchers = [];
    try { if (typeof unsafeWindow !== 'undefined' && unsafeWindow.fetch) fetchers.push(unsafeWindow.fetch.bind(unsafeWindow)); } catch {}
    fetchers.push(fetch.bind(window));
    const user = await steamUser(fetchers);
    if (!user) return;
    const wanted = GM_getValue('replayWanted');
    const have = new Set(GM_getValue('replayHave') || []);
    const missing = [];
    for (let y = 2022; y <= lastFinishedReplayYear(); y++) if (!have.has(y)) missing.push(y);
    const recentTry = Date.now() - (GM_getValue('replayTry') || 0) < 86400000;
    if (!wanted && (!missing.length || recentTry)) return;
    GM_setValue('replayTry', Date.now());
    const note = toast('Exophase sync: reading Steam Replay…');
    const years = [];
    for (let y = 2022; y <= new Date().getUTCFullYear(); y++) {
      note(`Exophase sync: reading Steam Replay ${y}…`);
      for (const f of fetchers) {
        try {
          const html = await (await f(`/replay/${user.steamid}/${y}`)).text();
          let stats = Core.replayStatsFromHtml(html, user.accountid, y);
          if (!stats) {  // the page before December 2026
            const c = new DOMParser().parseFromString(html, 'text/html').getElementById('application_config');
            const raw = c && c.getAttribute(`data-yearinreview_${user.accountid}_${y}`);
            stats = raw && JSON.parse(raw);
          }
          if (!stats) continue;
          const norm = Core.normaliseReplayYear({ response: { stats } });
          if (norm && Object.keys(norm.monthly).length) years.push({ ...norm, year: norm.year || y });
          break;
        } catch {}
      }
    }
    if (!years.length) { note('Exophase sync: no Steam Replay found on Steam’s pages', 8000); return; }
    GM_setValue('replayPending', { steamid: String(user.steamid), at: Date.now(), years });
    GM_setValue('replayWanted', null);
    note(`Exophase sync: Steam Replay ${years.map((y) => y.year).join(', ')} read. Your Exophase tab saves it to GitHub${wanted ? '; this tab can be closed' : ' on its next sync'}.`, 15000);
  }

  /** The signed-in Steam account: from the page's settings block, or from where /replay/ sends you (your own Replay). */
  async function steamUser(fetchers) {
    try {
      const u = JSON.parse(document.getElementById('application_config').getAttribute('data-userinfo'));
      if (u && u.logged_in && u.steamid) return { steamid: String(u.steamid), accountid: Number(u.accountid) };
    } catch {}
    const fromUrl = (url) => { const m = String(url || '').match(/\/replay\/(7656\d{13})(?:\/|$)/); return m && m[1]; };
    let steamid = fromUrl(location.pathname);
    for (const f of fetchers) {
      if (steamid) break;
      try { steamid = fromUrl((await f('/replay/')).url); } catch {}
    }
    if (!steamid) return null;
    return { steamid, accountid: Number(BigInt(steamid) - 76561197960265728n) };
  }

  function toast(first) {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;bottom:16px;left:16px;z-index:2147483647;max-width:420px;padding:10px 14px;border-radius:18px;'
      + 'background:#1f4fa8;color:#fff;font:14px/1.4 system-ui,sans-serif;box-shadow:0 2px 10px rgba(0,0,0,.4)';
    box.textContent = first;
    document.body.append(box);
    let timer = null;
    return (text, hideAfter = 0) => {
      box.textContent = text;
      clearTimeout(timer);
      if (hideAfter) timer = setTimeout(() => box.remove(), hideAfter);
    };
  }

  // ======================================================================
  // Browser side: settings, GitHub/Exophase transport, auto-sync, UI.
  // ======================================================================
  const KEY = { settings: 'settings', lastOk: 'lastSuccess', lock: 'lock', last: 'lastResult' };
  const DEFAULTS = { repo: '', branch: 'main', token: '', autoHours: 12, auto: true, exoRefresh: true };
  const settings = () => ({ ...DEFAULTS, ...(GM_getValue(KEY.settings) || {}) });
  const configured = (s = settings()) => /^[\w.-]+\/[\w.-]+$/.test(s.repo) && s.token.length > 20;

  function ghApi(token) {
    return (method, path, body, accept) => new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method, url: 'https://api.github.com' + path,
        headers: {
          Authorization: `Bearer ${token}`, Accept: accept || 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28', 'Cache-Control': 'no-cache', ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        data: body ? JSON.stringify(body) : undefined,
        anonymous: true,
        nocache: true,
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
  const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

  /** GM_xmlhttpRequest as a promise. anonymous:true sends no cookies. */
  function gm(method, url, { headers = {}, data, anonymous = true, timeout = 30000 } = {}) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method, url, headers, data, anonymous, nocache: true, timeout,
        onload: (r) => resolve({ status: r.status, text: r.responseText || '' }),
        onerror: () => reject(new Error(`Network error (${new URL(url).host})`)),
        ontimeout: () => reject(new Error(`Timed out (${new URL(url).host})`)),
      });
    });
  }
  const parseJSON = (t) => { try { return JSON.parse(t); } catch { return null; } };

  // ---- Nintendo Account sign-in (the Nintendo Store app's login, read-only use) ----
  const NS = {
    client: '5c38e31cd085304b', scope: 'openid user user.mii user.email user.links[].id',
    accounts: 'https://accounts.nintendo.com/connect/1.0.0',
    api: 'https://app-api.znej.nintendo.com/api/v2.0/users/me/play_histories', locale: 'en-US',
  };
  NS.redirect = `npf${NS.client}://auth`;
  const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  async function nintendoStartSignIn() {
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const state = b64url(crypto.getRandomValues(new Uint8Array(36)));
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    GM_setValue('nsPending', { verifier, state, at: Date.now() });
    const q = new URLSearchParams({
      state, redirect_uri: NS.redirect, client_id: NS.client, scope: NS.scope, response_type: 'session_token_code',
      session_token_code_challenge: challenge, session_token_code_challenge_method: 'S256', theme: 'login_form',
    });
    return `${NS.accounts}/authorize?${q}`;
  }

  async function nintendoFinishSignIn(link) {
    link = (link || '').trim();
    const pending = GM_getValue('nsPending');
    if (!pending) throw new Error('Start with “Connect Nintendo account” first.');
    if (!link.startsWith(`${NS.redirect}#`)) throw new Error(`That isn’t the right link. It should start with ${NS.redirect}#`);
    const frag = new URLSearchParams(link.split('#')[1]);
    if (frag.get('state') !== pending.state) throw new Error('That link is from an older sign-in. Click Connect again.');
    const res = await gm('POST', `${NS.accounts}/api/session_token`, {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      data: new URLSearchParams({ client_id: NS.client, session_token_code: frag.get('session_token_code') || '',
        session_token_code_verifier: pending.verifier }).toString(),
    });
    const j = parseJSON(res.text);
    if (res.status !== 200 || !j || !j.session_token) throw new Error(`Nintendo refused the sign-in (HTTP ${res.status}). The link works once, for a few minutes — try again.`);
    GM_setValue('nsSession', j.session_token);
    GM_setValue('nsAccess', null);
    GM_setValue('nsPending', null);
  }

  async function nintendoAccessToken(force = false) {
    const cached = GM_getValue('nsAccess');
    if (!force && cached && cached.exp > Date.now() + 60000) return cached.token;
    const res = await gm('POST', `${NS.accounts}/api/token`, {
      headers: { 'Content-Type': 'application/json; charset=utf-8', Accept: 'application/json' },
      data: JSON.stringify({ client_id: NS.client, session_token: GM_getValue('nsSession'),
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer-session-token' }),
    });
    const j = parseJSON(res.text);
    if (res.status !== 200 || !j || !j.access_token) {
      throw new Error(res.status === 400 || res.status === 401
        ? 'Nintendo sign-in has expired — reconnect your Nintendo account in the panel' : `Nintendo token request failed (HTTP ${res.status})`);
    }
    GM_setValue('nsAccess', { token: j.access_token, exp: Date.now() + (j.expires_in || 900) * 1000 });
    return j.access_token;
  }

  async function nintendoPlayHistory() {
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await gm('GET', NS.api, { headers: { Authorization: `Bearer ${await nintendoAccessToken(attempt > 0)}`,
        Accept: 'application/json', 'gentry-locale': NS.locale } });
      if (res.status === 401 && attempt === 0) continue;
      const j = parseJSON(res.text);
      if (res.status !== 200 || !j || !Array.isArray(j.playHistories)) throw new Error(`Nintendo play history failed (HTTP ${res.status})`);
      return j;
    }
    throw new Error('Nintendo play history failed');
  }

  // Per-game history: Nintendo's apps show every day a game was played. The address isn't documented, so the
  // first sync tries the likely ones and remembers which works (shown in the panel and in data/last_run.json).
  const NS_PAGE = 100;
  const NS_TITLE_URLS = [
    (id, off) => `https://app-api.znej.nintendo.com/api/v2.0/users/me/play_histories/${id}?limit=${NS_PAGE}&offset=${off}`,
    (id, off) => `https://app-api.znej.nintendo.com/api/v2.0/users/me/play_histories/game_titles/${id}?limit=${NS_PAGE}&offset=${off}`,
    (id, off) => `https://app-api.znej.nintendo.com/api/v1/users/me/play_histories/game_titles/${id}?limit=${NS_PAGE}&offset=${off}`,
  ];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function nsGet(url) {
    for (let attempt = 0; ; attempt++) {
      await sleep(300);
      const res = await gm('GET', url, { headers: {
        Authorization: `Bearer ${await nintendoAccessToken()}`, Accept: 'application/json', 'gentry-locale': NS.locale } });
      if (res.status < 500 || attempt >= 2) return res;
      await sleep(2000 * (attempt + 1));  // Nintendo's servers answer 503 now and then: wait and retry
    }
  }

  /** One game's day-by-day log from address `i`. Returns { days } or { fail: 'HTTP 404' / 'unrecognised reply …' }. */
  async function nintendoTitleHistoryAt(i, titleId) {
    const days = [];
    for (let off = 0, page = 0; page < 400; page++) {
      const res = await nsGet(NS_TITLE_URLS[i](titleId, off));
      const j = parseJSON(res.text);
      const got = res.status === 200 ? Core.parseTitleHistory(j) : null;
      if (!got) {
        if (days.length) break;
        return { fail: res.status === 200 ? `unrecognised reply: ${Core.replyShape(j)}` : `HTTP ${res.status}`, status: res.status };
      }
      const have = new Set(days.map((d) => d.date));
      const fresh = got.filter((d) => !have.has(d.date));
      days.push(...fresh);
      if (got.length < NS_PAGE || !fresh.length) break;
      off += got.length;
    }
    return { days };
  }

  /** Finds the address that works, trying up to three Switch games before giving up. */
  async function nintendoFindTitleUrl(probes) {
    const tried = [];
    for (const t of probes.slice(0, 3)) {
      for (let i = 0; i < NS_TITLE_URLS.length; i++) {
        const r = await nintendoTitleHistoryAt(i, t.titleId);
        if (r.days) { GM_setValue('nsTitleUrl2', i); return { i, first: { t, days: r.days } }; }
        tried.push(`${t.name} #${i + 1}: ${r.fail}`);
      }
    }
    return { i: null, tried };
  }

  // ---- Steam Replay: read on Steam's store (see collectSteamReplay), saved here ----
  async function steamReplay({ repo, log, report }) {
    const config = (await repo.readJSON('config.json')) || {};
    const steamId = config.steam && config.steam.steamId;
    if (!steamId) throw new Error('config.json has no steam.steamId');
    const pending = GM_getValue('replayPending');
    if (!pending) {
      throw Object.assign(new Error('press “Fetch Steam Replay now”: it opens Steam Replay in a new tab, which needs you signed in to Steam'), { waiting: true });
    }
    if (String(pending.steamid) !== String(steamId)) {
      GM_setValue('replayPending', null);
      throw new Error('the Steam tab was signed in to a different Steam account than config.json’s; nothing saved');
    }
    const state = (await repo.readJSON('data/steam/state.json')) || {};
    const exclude = new Set([...((config.steam && config.steam.exclude) || []), ...(state.private || [])].map(Number));
    // only games the Steam sync has listed: it has already left out anything private
    const owned = await repo.readJSON('data/steam/owned.json');
    if (!owned || !owned.games) throw Object.assign(new Error('no Steam data in the repo yet. It appears after the next GitHub Actions run; if this persists, check the STEAM_API_KEY secret and that run’s Sync Steam step'), { waiting: true });
    const allowed = new Set(owned.games.map((g) => Number(g.appid)));
    log('Saving Steam Replay…');
    const doc = Core.mergeReplay(await repo.readJSON('data/steam/replay.json'), pending.years, exclude, allowed);
    await repo.putFile('data/steam/replay.json', JSON.stringify(doc) + '\n');
    report.replay = pending.years.map((y) => y.year);
    GM_setValue('replayPending', null);
    GM_setValue('replayHave', doc.years);
  }

  /** Runs inside each sync, before its commit: Nintendo play history, and Steam Replay when a new year is out. */
  function extraSteps({ forceReplay = false } = {}) {
    return async ({ repo, log, warnings, report }) => {
      if (GM_getValue('nsSession')) {
        try {
          log('Nintendo play history…');
          const resp = await nintendoPlayHistory();
          const at = nowIso();
          const titles = Core.normaliseNintendo(resp, at);
          await repo.putFile('data/nintendo/titles.json', JSON.stringify(titles) + '\n');
          let daily = Core.mergeNintendoDaily(await repo.readJSON('data/nintendo/daily.json'), resp, at);
          // full day-by-day history per game: everything on the first run, then only games played since
          const seen = (await repo.readJSON('data/nintendo/state.json')) || { lastPlayed: {} };
          // Switch and Switch 2 only: Nintendo's 3DS and Wii U records stop in 2020, before any tracking starts
          const todo = titles.titles
            .filter((t) => t.platform === 'Switch' || t.platform === 'Switch 2')
            .filter((t) => !(daily.complete || {})[t.titleId] || seen.lastPlayed[t.titleId] !== t.lastPlayed)
            .sort((a, b) => (b.lastPlayed || '').localeCompare(a.lastPlayed || ''));
          let ok = 0, unavailable = null, urlIndex = GM_getValue('nsTitleUrl2');
          const save = (t, days) => {
            daily = Core.mergeTitleHistory(daily, t.titleId, t.name, days, at.slice(0, 10));
            seen.lastPlayed[t.titleId] = t.lastPlayed;
            ok++;
          };
          if (todo.length && urlIndex == null) {
            log(`Nintendo history: finding the per-game address (${todo[0].name})…`);
            const found = await nintendoFindTitleUrl(todo);
            if (found.i == null) unavailable = `per-game history not available (${found.tried.join('; ')})`;
            else { urlIndex = found.i; save(found.first.t, found.first.days); }
          }
          let failsInRow = 0;
          for (const [n, t] of todo.entries()) {
            if (unavailable) break;
            if (seen.lastPlayed[t.titleId] === t.lastPlayed && (daily.complete || {})[t.titleId]) continue;
            log(`Nintendo history ${n + 1}/${todo.length}: ${t.name}`);
            const r = await nintendoTitleHistoryAt(urlIndex, t.titleId);
            if (r.days) { save(t, r.days); failsInRow = 0; continue; }
            if (r.status === 404) { save(t, []); continue; }  // no log kept for this game
            warnings.push(`Nintendo history for ${t.name}: ${r.fail}`);
            if (++failsInRow >= 3) {  // the address stopped working: look for it again next sync
              GM_setValue('nsTitleUrl2', null);
              unavailable = `per-game history stopped working (${r.fail}); it will be looked for again next sync`;
            }
          }
          log(unavailable ? 'Nintendo history: per-game logs unavailable, saving the last week only' : `Nintendo history: ${ok} games updated`);
          if (unavailable) warnings.push(`Nintendo: ${unavailable}; only the last week of daily play is saved`);
          await repo.putFile('data/nintendo/daily.json', JSON.stringify(daily) + '\n');
          await repo.putFile('data/nintendo/state.json', JSON.stringify(seen) + '\n');
          report.nintendo = { titles: titles.titles.length, hidden: titles.hiddenCount, retrievedAt: at,
            perGameHistory: unavailable ? 'unavailable' : { updated: ok, endpoint: urlIndex == null ? null : urlIndex + 1 } };
        } catch (e) { warnings.push(`Nintendo: ${e.message}`); }
      }
      try {
        const replay = await repo.readJSON('data/steam/replay.json');
        GM_setValue('replayHave', (replay && replay.years) || []);
        if (forceReplay || GM_getValue('replayPending')) await steamReplay({ repo, log, report });
      } catch (e) {
        warnings.push(`Steam Replay: ${e.message}`);
      }
    };
  }

  let running = false;

  // ---- lock so two tabs don't sync at once ----
  // a syncing tab renews it every 20 s; one that hasn't for 90 s has gone (closed, reloaded, navigated away)
  const tabId = Math.random().toString(36).slice(2);
  const LOCK_STALE = 90000;
  let heartbeat = null;
  function takeLock() {
    const l = GM_getValue(KEY.lock);
    if (l && l.id !== tabId && Date.now() - l.at < LOCK_STALE) return false;
    GM_setValue(KEY.lock, { id: tabId, at: Date.now() });
    clearInterval(heartbeat);
    heartbeat = setInterval(refreshLock, 20000);
    return true;
  }
  function refreshLock() {
    const l = GM_getValue(KEY.lock);
    if (!l || l.id === tabId) GM_setValue(KEY.lock, { id: tabId, at: Date.now() });
  }
  function releaseLock() {
    clearInterval(heartbeat);
    heartbeat = null;
    const l = GM_getValue(KEY.lock);
    if (l && l.id === tabId) GM_setValue(KEY.lock, null);
  }
  window.addEventListener('pagehide', () => { if (running) releaseLock(); });

  /** Cloudflare's "checking your browser" page: not Exophase yet, and it reloads into the real page. */
  const isChallengePage = () => /just a moment|attention required|checking your browser/i.test(document.title)
    || !!document.querySelector('#challenge-form, #challenge-running, #cf-challenge-running, .cf-browser-verification, script[src*="challenges.cloudflare.com"]');

  /** If Exophase is behind Nintendo, presses its "Run profile sync" and waits (up to 3 min) until those games catch up. */
  async function catchUpExophase(repo, log, warnings) {
    if (!GM_getValue('nsSession') || settings().exoRefresh === false) return;
    const config = (await repo.readJSON('config.json')) || {};
    if (!config.playerId) return;
    const page = async (n) => {
      // fresh each time: a cached copy would look like Exophase hadn't caught up
      const r = await fetch(`https://api.exophase.com/public/player/${config.playerId}/games?page=${n}&environment=&sort=1&showHidden=0&_=${Date.now()}`,
        { credentials: 'omit', cache: 'no-store' }).then(async (x) => ({ status: x.status, text: await x.text() }));
      return ((parseJSON(r.text) || {}).games || []).map(Core.normaliseGame);
    };
    log('checking whether Exophase is behind Nintendo…');
    const ns = Core.normaliseNintendo(await nintendoPlayHistory(), nowIso()).titles;
    const exo = Core.exophaseClient(exoRequest);
    let behind = Core.exophaseBehind(ns, (await exo.games(config.playerId, null)).map(Core.normaliseGame));
    if (!behind.length) return;
    const names = (list) => list.map((b) => b.title).join(', ');
    // the page's own fetch, so the request carries your Exophase sign-in; the script's as a fallback
    const body = `playerId=${encodeURIComponent(config.playerId)}&scanDepth=3`;
    let reply = null;
    const url = 'https://api.exophase.com/account/sync/manual';
    const opts = { method: 'POST', credentials: 'include', body,
      headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/x-www-form-urlencoded' } };
    const attempts = [
      () => unsafeWindow.fetch(url, typeof cloneInto === 'function' ? cloneInto(opts, unsafeWindow) : opts),
      () => fetch(url, opts),
    ];
    for (const attempt of attempts) {
      try {
        reply = parseJSON(await (await attempt()).text());
        if (reply && reply.success) break;
      } catch {}
    }
    if (!reply || !reply.success) {
      warnings.push(`Exophase is behind Nintendo on ${names(behind)}, but its profile sync couldn't be started${reply && reply.message ? ` (${reply.message})` : ''}`);
      return;
    }
    const started = Date.now();
    while (behind.length && Date.now() - started < 3 * 60000) {
      const mins = Math.floor((Date.now() - started) / 60000), secs = Math.floor((Date.now() - started) / 1000) % 60;
      log(`waiting for Exophase to update ${names(behind)} (${mins}:${String(secs).padStart(2, '0')})…`);
      await sleep(20000);
      try { behind = Core.exophaseBehind(ns, [...await page(1), ...await page(2)]).filter((b) => behind.some((x) => x.key === b.key)); } catch {}
    }
    if (behind.length) warnings.push(`Exophase hadn't caught up with Nintendo after 3 minutes (${names(behind)}); a later sync will pick it up`);
  }

  async function sync({ allowDrop = false, manual = false, forceReplay = false } = {}) {
    const s = settings();
    if (running) return;
    if (isChallengePage()) { if (manual) pill('Exophase sync: waiting for Cloudflare’s check to finish', 'info', 6000); return; }
    if (!configured(s)) { openPanel(); return; }
    if (!takeLock()) { if (manual) pill('Another Exophase tab is already syncing', 'info', 6000); return; }
    running = true;
    renderPanelStatus();
    const log = (m) => { refreshLock(); pill(`Exophase sync: ${m}`, 'busy'); };
    try {
      const repo = Core.githubRepo(ghApi(s.token), { repo: s.repo, branch: s.branch || 'main' });
      const exo = Core.exophaseClient(exoRequest);
      const early = [];
      try { await catchUpExophase(repo, log, early); } catch (e) { early.push(`Exophase catch-up skipped: ${e.message}`); }
      const extra = extraSteps({ forceReplay });
      const res = await Core.runSync({ exo, repo, parseHTML, log, allowDrop,
        extra: async (ctx) => { ctx.warnings.push(...early); return extra(ctx); } });
      GM_setValue(KEY.lastOk, Date.now());
      GM_setValue(KEY.last, { ok: true, at: Date.now(), commit: res.commit, warnings: res.report.warnings.slice(0, 20),
        summary: `${res.totals.games} games · ${res.totals.earned}/${res.totals.possible} achievements · ${res.report.updated} updated`
          + (res.report.nintendo ? ` · Nintendo ${res.report.nintendo.titles} titles${res.report.nintendo.perGameHistory === 'unavailable' ? ' (per-game history unavailable)' : ''}` : '')
          + (res.report.replay ? ` · Steam Replay ${res.report.replay.join(', ')}` : '') });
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
    .exs-panel{max-height:calc(100vh - 90px);overflow:auto}.exs-panel h4{margin:16px 0 4px;font-size:13px}.exs-note{font-size:12px;color:#aab2bd}.exs-steps{margin:6px 0 8px 18px;padding:0;font-size:12px;color:#c4cbd4}.exs-panel a{color:#7cb4ff}.exs-check{display:flex;gap:6px;align-items:center;margin-top:10px;color:#c4cbd4}`;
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
    const repo = el('input', { type: 'text', value: s.repo, placeholder: 'Foxes-1/Playtime-Tracker' });
    const branch = el('input', { type: 'text', value: s.branch || 'main' });
    const token = el('input', { type: 'password', value: s.token, placeholder: 'github_pat_…', autocomplete: 'off' });
    const hours = el('input', { type: 'number', value: s.autoHours, min: 1, max: 168 });
    const auto = el('input', { type: 'checkbox', checked: s.auto });
    const exoRefresh = el('input', { type: 'checkbox', checked: s.exoRefresh !== false });
    const save = () => {
      GM_setValue(KEY.settings, { repo: repo.value.trim().replace(/^https:\/\/github\.com\//, '').replace(/\/$/, ''),
        branch: branch.value.trim() || 'main', token: token.value.trim(), autoHours: Math.max(1, Number(hours.value) || 12), auto: auto.checked,
        exoRefresh: exoRefresh.checked });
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
      el('h3', { textContent: 'Playtime Tracker sync' }),
      el('label', { textContent: 'Repository (owner/name)' }), repo,
      el('label', { textContent: 'Branch' }), branch,
      el('label', { textContent: 'GitHub token (fine-grained, Contents: read & write on this repo only)' }), token,
      el('label', { textContent: 'Auto-sync when you visit Exophase, at most every N hours' }), hours,
      el('label', { className: 'exs-check' }, auto, document.createTextNode('Auto-sync enabled')),
      el('label', { className: 'exs-check' }, exoRefresh, document.createTextNode('Run Exophase’s profile sync first when it’s behind Nintendo')),
      el('div', { className: 'exs-row' }, el('button', { textContent: 'Save', onclick: () => { save(); status.textContent = 'Saved.'; } }), test, go, anyway),
      status,
      nintendoSection(),
      el('h4', { textContent: 'Steam Replay' }),
      el('div', { className: 'exs-note', textContent: 'Monthly playtime from Steam’s Year in Review (2022 onwards). Whenever a finished year is missing, it’s read from Steam’s store the next time a store page is open while you’re signed in; the button opens one now.' }),
      el('div', { className: 'exs-row' }, el('button', { textContent: 'Fetch Steam Replay now', onclick: () => { save(); fetchReplay(); } })));
    panel._status = status;
    panel._go = go;
    panel._anyway = anyway;
    document.body.appendChild(panel);
    renderPanelStatus();
  }
  function nintendoSection() {
    const box = el('div');
    const draw = () => {
      const connected = !!GM_getValue('nsSession');
      const pending = GM_getValue('nsPending');
      const msg = el('div', { className: 'exs-note' });
      box.replaceChildren(el('h4', { textContent: 'Nintendo play history' }));
      if (connected) {
        box.append(el('div', { className: 'exs-note', textContent: '✓ Connected. Each sync also saves your Nintendo play history (Switch, Switch 2, 3DS, Wii U), including each game’s day-by-day log where Nintendo provides it.' }),
          el('div', { className: 'exs-row' }, el('button', { textContent: 'Disconnect', onclick: () => {
            GM_setValue('nsSession', null); GM_setValue('nsAccess', null); draw(); } })));
        return;
      }
      box.append(el('div', { className: 'exs-note', textContent: 'Optional. Uses the Nintendo Store app’s sign-in on Nintendo’s own page; this script never sees your password and only reads play history.' }));
      if (!pending) {
        box.append(el('div', { className: 'exs-row' }, el('button', { textContent: 'Connect Nintendo account', onclick: async () => {
          const url = await nintendoStartSignIn();
          window.open(url, '_blank', 'noopener');
          draw();
        } })));
        return;
      }
      const input = el('input', { type: 'text', placeholder: `${NS.redirect}#session_state=…`, autocomplete: 'off' });
      box.append(
        el('ol', { className: 'exs-steps' },
          el('li', { textContent: 'Sign in on the Nintendo page that opened.' }),
          el('li', { textContent: 'On “Link an external account”, right-click the red “Select this person” button and choose Copy Link.' }),
          el('li', { textContent: 'Paste it here and click Finish.' })),
        input,
        el('div', { className: 'exs-row' },
          el('button', { className: 'primary', textContent: 'Finish', onclick: async () => {
            msg.textContent = 'Connecting…';
            try { await nintendoFinishSignIn(input.value); draw(); } catch (e) { msg.textContent = '✗ ' + e.message; }
          } }),
          el('button', { textContent: 'Open sign-in again', onclick: async () => window.open(await nintendoStartSignIn(), '_blank', 'noopener') }),
          el('button', { textContent: 'Cancel', onclick: () => { GM_setValue('nsPending', null); draw(); } })),
        msg);
    };
    draw();
    return box;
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
  GM_registerMenuCommand('Exophase sync: fetch Steam Replay', () => fetchReplay());

  function fetchReplay() {
    GM_setValue('replayWanted', Date.now());
    window.open('https://store.steampowered.com/replay/', '_blank', 'noopener');
    pill('Exophase sync: reading Steam Replay in the Steam tab…', 'info', 10000);
  }
  // when the Steam tab has read Replay, save it straight away
  if (typeof GM_addValueChangeListener === 'function') {
    GM_addValueChangeListener('replayPending', (name, oldValue, value, remote) => {
      if (value && remote && configured(settings())) sync({ manual: true, forceReplay: true });
    });
  }

  // ---- auto-sync on visit ----
  const s = settings();
  if (!configured(s)) {
    if (/^\/user\//.test(location.pathname)) pill('Exophase sync: click to set up', 'info', 12000);
  } else if (s.auto && Date.now() - (GM_getValue(KEY.lastOk) || 0) > s.autoHours * 3600000) {
    setTimeout(() => { if (!isChallengePage()) sync(); }, 3000);
  }

})();
