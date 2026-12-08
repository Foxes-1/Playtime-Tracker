# Exophase tracker

Keeps a running copy of an Exophase profile (every game, playtime, and every achievement, earned and locked) and publishes it as a dashboard on GitHub Pages. Each sync is committed, so the repository builds up a history over time.

**How it fits together:** A browser userscript does the fetching, whenever Exophase is loaded. It commits the results to this repo, and that commit triggers GitHub Actions to rebuild and publish the dashboard.

**Dashboard**
- **Games**: search, filter by service and progress, sort. Click a game for its full achievement list, split by DLC, with rarity, EXP and unlock dates. Descriptions of hidden achievements are blurred until you reveal them.
- **Stats**: unlocks per month, time by service, earned achievements by rarity tier, most played games, rarest and most recent unlocks.
- **History**: achievements over time (built from unlock dates, so it covers the whole history), hours played at each daily snapshot, and what changed in the last 7, 30 or 90 days.

## What a sync does

1. **Downloads the games list** from Exophase's API.
2. **For each game whose progress changed** (earned count, total, last unlock or last played), fetches the earned achievements and the game's achievements page. The page has the full list: locked achievements, descriptions, rarity and DLC groups.
3. **Refreshes rarity on 20 more lists per sync**, starting with the oldest that are over 14 days old.
4. **Commits** `data/games.json`, the changed `data/achievements/<key>.json` files, `data/history.json` (one snapshot per day), `data/index.json` (sync state) and `data/last_run.json`.

## Merging versions of the same game

Some games appear on Exophase more than once: remasters, editions, or separate releases. When listed in `merges.json`, the dashboard shows each group as one game:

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

- **`games`:** exact titles as Exophase shows them (capitals, dashes and quote marks don't matter), or keys like `5309889-4378`.
- **`title`:** optional. By default it's the newest version's title with the edition wording removed.
- **`artwork`:** optional. By default it's the newest version.

How a merged game is shown:
- **Playtime:** the versions added together.
- **Last played:** the most recent of the versions.
- **Progress bar:** the best version's progress.
- **The game's panel:**
  - a table of the versions;
  - each version's achievements in its own section;
  - an **Earned in any version** view, when the versions share the same achievement list.
- **Totals:** the Games count counts a merged game once. The achievement, EXP and playtime totals stay exactly as Exophase counts them.
- **Exports:** the downloads stay raw, one entry per Exophase record, plus a `merges` list.

Each build looks for likely pairs (titles that differ only by words like *Remastered*, *Enhanced* or *Definitive Edition*). It lists them, ready to paste into `merges.json`, under **Possible merges** on the summary page of the workflow run in the **Actions** tab.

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
