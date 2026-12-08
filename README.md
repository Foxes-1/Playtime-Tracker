# Exophase tracker

Keeps a running copy of an Exophase profile (every game, playtime, and every achievement, earned and locked) and publishes it as a dashboard on GitHub Pages. GitHub Actions refreshes the data twice a day and commits each snapshot, so the repository builds up a history over time.

**Dashboard**
- **Games**: search, filter by service and progress, sort. Click a game for its full achievement list, split by DLC, with rarity, EXP and unlock dates. Descriptions of hidden achievements are blurred until you reveal them.
- **Stats**: unlocks per month, time by service, earned achievements by rarity tier, most played games, rarest and most recent unlocks.
- **History**: achievements over time (built from unlock dates, so it covers your whole history), hours played at each daily snapshot, and what changed in the last 7, 30 or 90 days.

## Set up on GitHub (about 5 minutes)

1. **Create a new repository** on GitHub. On a free plan, Pages only works on **public** repositories, and the site will be public too. Everything it shows is already public on your Exophase profile.
2. **Upload this folder** to the repository, from a terminal in this folder:
   ```bash
   git init -b main && git add . && git commit -m "Exophase tracker"
   git remote add origin https://github.com/<you>/<repo>.git
   git push -u origin main
   ```
3. In the repository, go to **Settings → Pages** and set **Source** to **GitHub Actions**.
4. Go to **Actions → Sync Exophase → Run workflow**. The first run downloads everything (around 400 requests, roughly 5 minutes). After that it runs on its own at 05:23 and 17:23 UTC.
5. The site appears at `https://<you>.github.io/<repo>/`. The link is also on the workflow run page.

If the "Commit data" step fails with a permissions error, open **Settings → Actions → General → Workflow permissions** and choose **Read and write permissions**.

To track a different profile, edit `config.json`. The `playerId` comes from the profile page: open it, press F12, and search the page source for `data-playerid` on the `user-header` element.

## How a sync works

`python -m tracker.sync`:
1. **Downloads the games list.** This is a few requests, 50 games per page.
2. **Re-downloads earned achievements only for games whose progress changed.** It decides this from the earned count, the total count, the last unlock and the last-played time.
3. **Downloads the achievements page** for any game that has no full list yet or gained achievements (new DLC). It also refreshes rarity on the 20 lists that haven't been updated for the longest time, once they're over 14 days old.
4. **Writes the data:**
   - `data/games.json`: the latest games and totals
   - `data/achievements/<key>.json`: one file per game
   - `data/history.json`: one snapshot per day
   - `data/last_run.json`: what happened on the last run, including warnings

A quiet day costs about 6 requests.

**Safety checks:**
- Every file is written atomically, so a crash can't leave a half-written file.
- If the games list fails, comes back empty or shrinks by more than 10%, the run stops and the previous data stays.
- If you really did hide or remove games, run the workflow manually with **allow_drop** ticked, or run `python -m tracker.sync --allow-drop` yourself.

## Seeding from your browser (if Exophase blocks GitHub)

Exophase has no official API. Full achievement lists come from its web pages, which sit behind Cloudflare and may refuse requests from GitHub's servers. If that happens, the sync carries on with earned achievements only, stops after 5 refusals in a row, and reports it in the run summary.

To fill in the full lists anyway, use the userscript in `userscript/`:
1. Run the userscript on your profile and save its JSON export.
2. Import it and commit:
   ```bash
   pip install -r requirements.txt
   python -m tracker.sync --import exophase_Foxes_YYYY-MM-DD.json
   git add data && git commit -m "Seed achievement lists" && git push
   ```

Imported lists count as complete, and later syncs keep their earned status up to date.

## Run it locally

```bash
python -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
python -m tracker.sync
python -m tracker.build_site --out _site --serve    # http://127.0.0.1:8787/
python -m unittest discover -s tests -t .           # tests run against a built-in mock Exophase
```

## Layout

```text
config.json          profile to track
tracker/exophase.py  HTTP client and page parser
tracker/sync.py      incremental sync, history, safety checks
tracker/build_site.py  builds _site/ (only the dashboard and compiled data, never the raw cache)
site/                dashboard (plain HTML, CSS and JS, no build step)
tests/               unit and end-to-end tests with a mock Exophase server
userscript/          browser exporter for one-off exports and seeding
.github/workflows/sync.yml  schedule, commit and Pages deploy
```

## Notes

- Playtime is whatever each service reports to Exophase. Nintendo games have playtime but no achievements, and some services report no playtime at all.
- "100% complete" means every achievement is earned. It says nothing about finishing the story.
- Game artwork and achievement icons load straight from Exophase's image server (`m.exophase.com`).
- GitHub runs scheduled workflows on a best-effort basis: they can start late. GitHub can also switch off the schedule in public repositories that see no activity for 60 days. If that happens, turn it back on from the Actions tab.
