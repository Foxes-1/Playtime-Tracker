// ==UserScript==
// @name         Exophase Full Export
// @namespace    exophase-full-export
// @version      1.0.0
// @description  Export every game, playtime and achievement (earned and locked) from an Exophase profile to JSON + CSV.
// @match        https://www.exophase.com/user/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

/*
 * HOW TO USE
 *  A) Tampermonkey / Violentmonkey: install this file, open any https://www.exophase.com/user/<name>/ page,
 *     click the "Export" button bottom-right.
 *  B) No extension: open the profile page, press F12 → Console, paste this whole file, press Enter.
 *
 * WHAT YOU GET
 *  - exophase_<user>_<date>.json            everything (profile, services, games, achievements)
 *  - exophase_<user>_<date>_games.csv        one row per game
 *  - exophase_<user>_<date>_achievements.csv one row per achievement (earned + locked)
 */
(function () {
  'use strict';

  const API = 'https://api.exophase.com/public';
  const CONCURRENCY = 2;     // be gentle — Exophase has rate limits
  const GAP_MS = 250;        // pause between requests per worker
  const MAX_RETRIES = 4;

  // ---------- helpers ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const iso = (ts) => (ts && ts > 0 ? new Date(ts * 1000).toISOString() : '');
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();

  async function fetchWithRetry(url, as = 'json') {
    let lastErr;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        const res = await fetch(url, { credentials: 'omit' });
        if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
        if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { fatal: true });
        return as === 'json' ? await res.json() : await res.text();
      } catch (e) {
        lastErr = e;
        if (e.fatal) break;
        await sleep(1000 * 2 ** attempt);
      }
    }
    throw lastErr;
  }

  async function pool(items, worker, onTick) {
    let i = 0, done = 0;
    const runners = Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        await worker(items[idx], idx);
        onTick && onTick(++done, items.length);
        await sleep(GAP_MS);
      }
    });
    await Promise.all(runners);
  }

  // ---------- scraping ----------
  function readProfile() {
    const hdr = document.querySelector('.user-header[data-playerid]');
    const playerId = (hdr && hdr.dataset.playerid) || window.playerProfileId;
    if (!playerId) throw new Error('Could not find the player id — open an Exophase /user/<name>/ page first.');
    const services = [...document.querySelectorAll('li.service-widget[data-environment]')].map((li) => ({
      environment: li.dataset.environment,
      playerId: li.dataset.playerid,
      profileUrl: li.dataset.endpoint ? new URL(li.dataset.endpoint, location.origin).href : '',
      summary: clean(li.innerText),
    }));
    return {
      username: (hdr && hdr.dataset.username) || location.pathname.split('/')[2],
      userId: hdr ? hdr.dataset.userid : '',
      playerId: String(playerId),
      profileUrl: location.href.split('#')[0],
      headerText: hdr ? clean(hdr.innerText) : '',
      services,
    };
  }

  async function fetchAllGames(playerId, log) {
    const games = [];
    for (let page = 1; page < 1000; page++) {
      const j = await fetchWithRetry(`${API}/player/${playerId}/games?page=${page}&environment=&sort=1&showHidden=0`);
      if (!j.success || !(j.games || []).length) break;
      games.push(...j.games);
      log(`Games list: ${games.length} so far (page ${page})`);
      await sleep(GAP_MS);
    }
    return games;
  }

  async function fetchEarned(game) {
    const j = await fetchWithRetry(`${API}/player/${game.servicePlayerId}/game/${game.gameId}/earned`);
    return j && j.success !== false && Array.isArray(j.list) ? j.list : [];
  }

  function parseAwardsPage(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    return [...doc.querySelectorAll('li.award[data-master]')].map((li) => {
      const a = li.querySelector('.award-title a');
      const avg = li.querySelector('.award-average span');
      const avgText = avg ? clean(avg.textContent) : '';
      const tip = avg ? avg.getAttribute('data-tippy-content') || '' : '';
      const expMatch = avgText.match(/\(([\d.,]+)\)/);
      const img = li.querySelector('img.award-image');
      // DLC group: the nearest h3.dlc-add-on before this achievement's list (base game has none)
      let heading = null;
      for (let el = li.closest('ul') && li.closest('ul').previousElementSibling; el; el = el.previousElementSibling) {
        if (el.matches('h3.dlc-add-on')) { heading = el; break; }
        if (el.matches('ul')) break;
      }
      return {
        awardId: Number(li.dataset.master),
        order: Number(li.dataset.awardId) || null,
        name: a ? clean(a.textContent) : clean(li.querySelector('.award-title')?.textContent),
        description: clean(li.querySelector('.award-description')?.textContent),
        url: a ? a.href : '',
        icon: img ? img.getAttribute('src') : '',
        rarityPercent: li.dataset.average !== undefined && li.dataset.average !== '' ? Number(li.dataset.average) : null,
        rarityTier: (tip.match(/^([^(]+)\(/) || [])[1]?.trim() || '',
        exp: expMatch ? Number(expMatch[1].replace(/,/g, '')) : null,
        points: li.dataset.points ? Number(li.dataset.points) : null,
        type: li.dataset.type || '',
        group: heading ? clean(heading.textContent) : '',
        hidden: li.classList.contains('secret'),
        classes: li.className,
      };
    });
  }

  async function runExport({ fullLists = true } = {}, log = console.log) {
    const profile = readProfile();
    log(`Exporting ${profile.username} (player ${profile.playerId})…`);
    const rawGames = await fetchAllGames(profile.playerId, log);
    const errors = [];

    const games = rawGames.map((g) => ({
      title: g.meta?.title || '',
      environment: g.meta?.environment_slug || '',
      platforms: (g.meta?.platforms || []).map((p) => p.name).join(', '),
      gameId: g.master_id,
      servicePlayerId: g.master_playerid,
      status: g.status,
      percent: g.percent,
      earnedAwards: g.earned_awards,
      totalAwards: g.total_awards,
      earnedExp: g.earned_exp,
      playtime: g.playtime,
      playtimeMinutes: g.playtimeUnits ? (g.playtimeUnits.hours || 0) * 60 + (g.playtimeUnits.minutes || 0) : null,
      firstPlayed: iso(g.firstplayed),
      lastPlayed: iso(g.lastplayed_utc || g.lastplayed),
      lastUnlock: iso(g.lastunlock),
      completionDate: iso(g.completion_date_utc || g.completion_date),
      awardsUrl: (g.meta?.endpoint_awards || '').split('#')[0],
      image: g.resource_standard || '',
      achievements: [],
      raw: g,
    }));

    const withAwards = games.filter((g) => g.totalAwards > 0 || g.earnedAwards > 0);
    log(`${games.length} games, ${withAwards.length} with achievements. Fetching achievement data…`);

    await pool(withAwards, async (g) => {
      try {
        let earned = [];
        try { earned = await fetchEarned(g); }
        catch (e) { errors.push({ game: g.title, step: 'earned list', error: String(e) }); }
        const earnedById = new Map(earned.map((e) => [Number(e.masterAwardId || e.awardid), e]));
        let list = [];
        if (fullLists && g.awardsUrl) {
          try { list = parseAwardsPage(await fetchWithRetry(g.awardsUrl, 'text')); }
          catch (e) { errors.push({ game: g.title, step: 'achievement page', error: String(e) }); }
        }
        if (!list.length) {
          // fall back to earned-only data
          list = earned.map((e) => ({
            awardId: Number(e.masterAwardId || e.awardid), order: null,
            name: e.slug ? e.slug.replace(/-/g, ' ') : '', description: '',
            url: e.endpoint ? new URL(e.endpoint, location.origin).href : '',
            icon: e.icons?.m ? 'https://m.exophase.com' + e.icons.m : '',
            rarityPercent: null, rarityTier: '', exp: null, points: null, type: '', group: '', classes: '',
          }));
        }
        g.achievements = list.map((a) => {
          const e = earnedById.get(a.awardId);
          return { ...a, earned: !!e, earnedAt: e ? iso(e.timestamp) : '', earnedText: e ? e.earned || '' : '' };
        });
      } catch (e) {
        errors.push({ game: g.title, step: 'achievements', error: String(e) });
      }
    }, (done, total) => log(`Achievements: ${done}/${total} games`));

    const allAch = games.flatMap((g) => g.achievements);
    const data = {
      exportedAt: new Date().toISOString(),
      source: 'exophase.com',
      profile,
      totals: {
        games: games.length,
        gamesWithAchievements: withAwards.length,
        completedGames: games.filter((g) => g.status === 'complete').length,
        achievementsEarned: allAch.filter((a) => a.earned).length,
        achievementsTotal: allAch.length,
        earnedExp: games.reduce((s, g) => s + (g.earnedExp || 0), 0),
        playtimeHours: Math.round(games.reduce((s, g) => s + (g.playtimeMinutes || 0), 0) / 6) / 10,
      },
      errors,
      games,
    };
    log(`Done: ${data.totals.games} games, ${data.totals.achievementsEarned}/${data.totals.achievementsTotal} achievements` +
        (errors.length ? `, ${errors.length} errors (see JSON)` : ''));
    return data;
  }

  // ---------- output ----------
  function toCSV(rows, cols) {
    const esc = (v) => {
      if (v === null || v === undefined) return '';
      const s = String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    return '﻿' + [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\r\n');
  }

  function buildFiles(data) {
    const stamp = data.exportedAt.slice(0, 10);
    const base = `exophase_${data.profile.username}_${stamp}`;
    const gameCols = ['title', 'environment', 'platforms', 'status', 'percent', 'earnedAwards', 'totalAwards', 'earnedExp',
      'playtime', 'playtimeMinutes', 'firstPlayed', 'lastPlayed', 'lastUnlock', 'completionDate', 'gameId', 'servicePlayerId', 'awardsUrl', 'image'];
    const achRows = data.games.flatMap((g) => g.achievements.map((a) => ({
      game: g.title, environment: g.environment, platforms: g.platforms, gameId: g.gameId, ...a,
    })));
    const achCols = ['game', 'environment', 'platforms', 'order', 'name', 'description', 'earned', 'earnedAt', 'earnedText',
      'rarityPercent', 'rarityTier', 'exp', 'points', 'type', 'group', 'hidden', 'awardId', 'gameId', 'url', 'icon'];
    return [
      { name: `${base}.json`, type: 'application/json', body: JSON.stringify(data, null, 2) },
      { name: `${base}_games.csv`, type: 'text/csv', body: toCSV(data.games, gameCols) },
      { name: `${base}_achievements.csv`, type: 'text/csv', body: toCSV(achRows, achCols) },
    ];
  }

  function download(file) {
    const url = URL.createObjectURL(new Blob([file.body], { type: file.type + ';charset=utf-8' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: file.name });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  // ---------- UI ----------
  function buildPanel() {
    document.getElementById('exo-export-panel')?.remove();
    const p = document.createElement('div');
    p.id = 'exo-export-panel';
    p.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;width:340px;background:#14171c;color:#e8e8e8;' +
      'font:13px/1.4 system-ui,sans-serif;border:1px solid #3a3f47;border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.5);padding:14px';
    p.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
        <strong style="font-size:14px">Exophase Full Export</strong>
        <button data-x style="background:none;border:0;color:#aaa;font-size:18px;cursor:pointer">×</button>
      </div>
      <label style="display:flex;gap:6px;align-items:flex-start;margin-bottom:10px;cursor:pointer">
        <input type="checkbox" data-full checked style="margin-top:3px">
        <span>Full achievement lists (locked ones, descriptions, rarity). Slower — about 2 requests per game.</span>
      </label>
      <button data-go style="width:100%;padding:8px;border:0;border-radius:6px;background:#2f81f7;color:#fff;font-weight:600;cursor:pointer">Start export</button>
      <div data-log style="margin-top:10px;max-height:120px;overflow:auto;color:#9aa4b2;white-space:pre-wrap"></div>
      <div data-files style="margin-top:8px;display:grid;gap:6px"></div>`;
    document.body.appendChild(p);
    const logEl = p.querySelector('[data-log]');
    const log = (m) => { logEl.textContent = m + '\n' + logEl.textContent.split('\n').slice(0, 30).join('\n'); };
    p.querySelector('[data-x]').onclick = () => p.remove();
    p.querySelector('[data-go]').onclick = async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true; btn.textContent = 'Exporting…'; btn.style.opacity = '.6';
      try {
        const data = await runExport({ fullLists: p.querySelector('[data-full]').checked }, log);
        const filesEl = p.querySelector('[data-files]');
        filesEl.innerHTML = '';
        for (const f of buildFiles(data)) {
          const b = document.createElement('button');
          b.textContent = '⬇ ' + f.name;
          b.style.cssText = 'padding:6px 8px;border:1px solid #3a3f47;border-radius:6px;background:#1f242b;color:#e8e8e8;cursor:pointer;text-align:left;font-size:12px;overflow:hidden;text-overflow:ellipsis';
          b.onclick = () => download(f);
          filesEl.appendChild(b);
        }
        download(buildFiles(data)[0]); // auto-save the JSON
        btn.textContent = 'Export again';
      } catch (e) {
        log('Error: ' + e.message);
        btn.textContent = 'Retry';
      }
      btn.disabled = false; btn.style.opacity = '1';
    };
  }

  window.exophaseExport = { runExport, buildFiles, download, openPanel: buildPanel };

  const isProfile = /^\/user\/[^/]+\/?$/.test(location.pathname);
  if (typeof GM_info !== 'undefined' || document.currentScript) {
    // Installed as a userscript: add a launcher button.
    if (isProfile && !document.getElementById('exo-export-launch')) {
      const b = document.createElement('button');
      b.id = 'exo-export-launch';
      b.textContent = '⬇ Export';
      b.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483646;padding:8px 14px;border:0;border-radius:20px;' +
        'background:#2f81f7;color:#fff;font:600 13px system-ui,sans-serif;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.4)';
      b.onclick = buildPanel;
      document.body.appendChild(b);
    }
  } else {
    // Pasted into the console: open the panel straight away.
    buildPanel();
  }
})();
