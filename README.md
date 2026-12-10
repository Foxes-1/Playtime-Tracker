# Playtime tracker

Keeps a running copy of a gaming history (every game, playtime, and every achievement, earned and locked) from Exophase, Steam and Nintendo, and publishes it as a dashboard on GitHub Pages. Each sync is committed, so the repository builds up a history over time.

**How it fits together:** Exophase and Nintendo block requests from GitHub's servers, so a browser userscript fetches those whenever Exophase is loaded. Steam doesn't, so GitHub Actions syncs it from Valve's API at 05:41, 11:41, 17:41, 23:11 and 23:51 UK time, and after a browser sync if the last Steam sync was more than 6 hours ago. Every commit, from either side, triggers GitHub Actions to rebuild and publish the dashboard.

**Dashboard**
- **Games**: search, filter by service and progress, sort. Click a game for:
  - its rankings;
  - its playtime over time;
  - its full achievement list, split by DLC, with rarity and unlock dates. Descriptions of hidden achievements are blurred until revealed.
- **Stats**: unlocks per month, time by service, earned achievements by rarity tier, most played games, rarest and most recent unlocks.
- **History**:
  - achievements over time, built from unlock dates so it covers the whole history;
  - hours played per month by service;
  - what changed in the last 7, 30 or 90 days.
- **Export**: the full data as JSON, plus games and achievements as CSV.

## What a sync does

**Browser sync** (userscript):
1. **Downloads the games list** from Exophase's API, including first-played dates.
2. **For each game whose progress changed** (earned count, total, last unlock or last played), fetches the earned achievements and the game's achievements page. The page has the full list: locked achievements, descriptions, rarity and DLC groups.
3. **Refreshes rarity on 20 more lists per sync**, starting with the oldest that are over 14 days old.
4. **Nintendo, if connected**:
   - downloads the play history: every Switch, Switch 2, 3DS and Wii U game, with days played;
   - downloads each Switch and Switch 2 game's day-by-day log: backfilled on the first run, then refreshed for games played since. (Nintendo's 3DS and Wii U records stop in 2020.)
5. **Steam Replay, when a finished year since 2022 is missing**: reads Steam's Year in Review from Steam's store pages, which gives playtime per game per month. The script does this whenever a Steam store page is open while signed in, or on **Fetch Steam Replay now**, which opens one. It only keeps games the Steam sync lists, and only for the Steam account in `config.json`.
6. **Commits**:
   - `data/games.json` and the changed `data/achievements/<key>.json` files;
   - `data/history.json` (one snapshot per day);
   - `data/index.json` (sync state) and `data/last_run.json`;
   - the Nintendo files and `data/steam/replay.json`.

**Steam sync** (GitHub Actions, needs the `STEAM_API_KEY` secret; Steam Replay waits for its first run):
1. **Downloads the played games** with playtime (total and per platform) and last played. Games set to private on Steam are left out.
2. **For each game whose playtime changed**, fetches its achievements with exact unlock times. It refreshes descriptions and icons every 60 days, and global unlock percentages for 30 games per run once they're 14 days old.
3. **Commits** `data/steam/owned.json`, the changed `data/steam/achievements/<appid>.json` files and `data/steam/history.json` (one snapshot per day).

## How the sources combine

- **Steam games**:
  - **From Steam**: playtime, last played and unlock times.
  - **From Exophase**: DLC groups, rarity tiers and descriptions.
  - **Matching**: games are matched by title, ignoring edition wording and spacing; `steam.links` in `config.json` links any that still differ (such as renamed games). Achievements are matched by name.
  - **Steam-only achievements**: they get a tier estimated from Steam's unlock percentage.
  - **Steam-only games**: games missing from Exophase are added.
- **Nintendo games**:
  - **From Exophase**: playtime, unless Nintendo's records cover the game's whole history and show more (Exophase can lag behind). Nintendo's own figure is also used for games Exophase doesn't list.
  - **From Nintendo**: platforms and days played. Days played are only shown when Nintendo's records cover the playtime shown.
  - **First played**: the earliest date any source reports.
  - **Never added up**: Switch and Switch 2 Edition records of the same game overlap.
  - **Extra games**: 3DS, Wii U and Switch games that Exophase never captured.
  - **Hidden games**: titles hidden in Nintendo's app stay hidden.
- **Playtime over time**: a running total per game.
  - **Starting point**: when tracking begins (Steam Replay in January 2022, Nintendo's logs around March 2025), or the first-played date if that's later.
  - **Starting value**: 0 when the line starts at the first play. Otherwise, the current total minus everything tracked since then.
  - **Estimates**: play no source measured is placed in the grey stretches where it most likely happened: those with achievement unlocks, then the one holding the first or last play. Steam Replay's 15–31 December gaps use the per-day rate on the days played either side. Estimates only appear in this chart.
  - **Order of preference**: Steam's daily snapshots come first, then Steam Replay for the rest of each month it covers (all of it, before daily tracking began), then Exophase's. For Nintendo, the day-by-day logs come before Exophase.
  - **Gaps**: stretches no source covers are shaded as having no data. A game not played since tracking began gets a note instead of a flat line.

## Merging versions of the same game

Some games appear more than once: remasters, editions, or separate releases. When listed in `merges.json`, the dashboard shows each group as one game:

```json
{
  "version": 1,
  "merges": [
    { "title": "Grand Theft Auto V", "games": ["Grand Theft Auto V Legacy", "Grand Theft Auto V Enhanced"] },
    { "title": "The Elder Scrolls V: Skyrim", "games": ["The Elder Scrolls V: Skyrim", "The Elder Scrolls V: Skyrim Special Edition"],
      "artwork": "The Elder Scrolls V: Skyrim Special Edition" }
  ]
}
```

- **`games`:** exact titles as the dashboard shows them (capitals, dashes and quote marks don't matter), or keys like `5309889-4378`. Titles that don't exist yet are ignored until they appear.
- **`title`:** optional. By default it's the newest version's title with the edition wording removed.
- **`artwork`:** optional. By default it's the newest version.

How a merged game is shown:
- **Playtime:** the versions added together, including the running total.
- **Last played:** the most recent of the versions.
- **Progress bar:** the best version's progress.
- **The game's panel:**
  - a table of the versions;
  - each version's achievements in its own section;
  - an **Earned in any version** view, when the versions share the same achievement list.
- **Totals:** the Games count counts a merged game once. The achievement and playtime totals count every version.
- **Exports:** the downloads stay raw, one entry per record, plus a `merges` list.

Each build looks for likely pairs (titles that differ only by words like *Remastered*, *Enhanced* or *Definitive Edition*). It lists them, ready to paste into `merges.json`, under **Possible merges** on the summary page of the workflow run in the **Actions** tab.

## Hiding games

Games listed in `hidden.json` are left off the dashboard and its exports. They're still synced and stored, so nothing is lost if they're taken off the list.

```json
{
  "version": 1,
  "hidden": [1222670, "The Sims 4"]
}
```

- **Entries:** Steam app IDs (the number in a game's Steam store address), titles as the dashboard shows them, or keys.
- **Played games stay:** a listed game with 2.5 hours or more of playtime is still shown.
- **Merged games stay:** a listed game that's part of a group in `merges.json` stays in that merged game.

To leave a game off whatever its playtime, add it to `excludeFromDashboard` in `config.json` instead, in the same formats. Merged games still keep it, and it's still synced and stored.

The summary page of each workflow run lists what was hidden, what was kept and why, and any entries that matched nothing.

## Layout

```text
config.json                 profile to track (Exophase player id, Steam id, time zone and links)
merges.json                 versions shown as one game
hidden.json                 games left off the dashboard
userscript/exophase-github-sync.user.js   browser sync (Exophase, Nintendo, Steam Replay)
site/                       dashboard (HTML, CSS and JS)
tracker/                    Steam sync, source combining and site builder
data/                       Exophase data
data/steam/                 Steam data and Steam Replay
data/nintendo/              Nintendo play history and day-by-day logs
.github/workflows/sync.yml  syncs Steam five times a day, builds and deploys the dashboard on every push
```

## Notes

- Playtime is whatever each service reports. Day-by-day logs may start later than the first play.
- Steam Replay covers 1 January to about 14 December and appears in mid-December, so historical data from 15 December to 31 December may be estimated.
- Game artwork and icons load from Exophase's, Steam's and Nintendo's image servers.
