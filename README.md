# Exophase tracker

Keeps a running copy of an Exophase profile (every game, playtime, and every achievement, earned and locked) and publishes it as a dashboard on GitHub Pages. Each sync is committed, so the repository builds up a history over time.

**How it fits together:** A userscript in your browser does the fetching, whenever Exophase is loaded. It commits the results to this repo, and that commit triggers GitHub Actions to rebuild and publish the dashboard.

**Dashboard**
- **Games**: search, filter by service and progress, sort. Click a game for its full achievement list, split by DLC, with rarity, EXP and unlock dates. Descriptions of hidden achievements are blurred until you reveal them.
- **Stats**: unlocks per month, time by service, earned achievements by rarity tier, most played games, rarest and most recent unlocks.
- **History**: achievements over time (built from unlock dates, so it covers the whole history), hours played at each daily snapshot, and what changed in the last 7, 30 or 90 days.

## What a sync does

1. **Downloads the games list** from Exophase's API.
2. **For each game whose progress changed** (earned count, total, last unlock or last played), fetches the earned achievements and the game's achievements page. The page has the full list: locked achievements, descriptions, rarity and DLC groups.
3. **Refreshes rarity on 20 more lists per sync**, starting with the oldest that are over 14 days old.
4. **Commits** `data/games.json`, the changed `data/achievements/<key>.json` files, `data/history.json` (one snapshot per day), `data/index.json` (sync state) and `data/last_run.json`.

## Layout

```text
config.json                 profile to track
userscript/exophase-github-sync.user.js   browser sync
site/                       dashboard (HTML, CSS and JS)
tracker/                    Python sync and site builder
.github/workflows/sync.yml  builds and deploys the dashboard on every push
```

## Notes

- Playtime is whatever each service reports to Exophase. Nintendo games have playtime but no achievements.
- Game artwork and achievement icons load from Exophase's image server (`m.exophase.com`).
