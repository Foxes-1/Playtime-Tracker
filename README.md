# Exophase tracker

Keeps a running copy of an Exophase profile (every game, playtime, and every achievement, earned and locked) and publishes it as a dashboard on GitHub Pages. Each sync is committed, so the repository builds up a history over time.

**How it fits together:** Exophase blocks requests from GitHub's servers, so GitHub can't fetch the data itself. Instead, a userscript in your browser does the fetching, whenever you're on Exophase. It commits the results to this repo, and that commit triggers GitHub Actions to rebuild and publish the dashboard. Nothing has to run on your computer.

**Dashboard**
- **Games**: search, filter by service and progress, sort. Click a game for its full achievement list, split by DLC, with rarity, EXP and unlock dates. Descriptions of hidden achievements are blurred until you reveal them.
- **Stats**: unlocks per month, time by service, earned achievements by rarity tier, most played games, rarest and most recent unlocks.
- **History**: achievements over time (built from unlock dates, so it covers your whole history), hours played at each daily snapshot, and what changed in the last 7, 30 or 90 days.

## Setup

### 1. Repository and Pages
1. Put the contents of this folder in a GitHub repository. Make sure `.github/workflows/sync.yml` is included: GitHub's web uploader skips folders whose names start with a dot. To add it by hand, use **Add file → Create new file**, type `.github/workflows/sync.yml` as the name and paste the file in.
2. Go to **Settings → Pages** and set **Source** to **GitHub Actions**.
3. Check that `config.json` has the right `playerId` and `username`. For Foxes, `playerId` is `5309888`.

### 2. A GitHub token for the userscript
Go to **GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**, then:
- **Resource owner:** you
- **Repository access:** *Only select repositories*, and pick only this repo
- **Permissions → Repository permissions → Contents:** **Read and write** (leave everything else as it is)
- **Expiration:** your choice. When it expires, the sync says the token was rejected, and you generate a new one.

Copy the token. It's shown only once.

### 3. The userscript
1. Install the **Tampermonkey** browser extension.
2. Open `userscript/exophase-github-sync.user.js` in this repo on GitHub and click **Raw**. Tampermonkey offers to install it.
3. Open any Exophase page. Click the **"Exophase sync: click to set up"** pill in the bottom-left. You can also reach the panel from the Tampermonkey menu: **Exophase sync: open panel**.
4. Enter the repo (`owner/name`) and the token, then click **Test connection**, then **Sync now**.

The first sync takes about 4 minutes; keep the tab open. It saves progress every 50 games, so closing the tab only loses the last few. After that, it syncs automatically when you visit Exophase and the last sync is more than 12 hours old (you can change the interval in the panel). Those later syncs only fetch games that changed, so they usually take seconds.

**Where the token lives:** it's kept in Tampermonkey's own storage, not the website's. GitHub requests go through Tampermonkey, so Exophase's page scripts and ads can't read the token.

## What a sync does

1. **Downloads the games list** from Exophase's API.
2. **For each game whose progress changed** (earned count, total, last unlock or last played), fetches the earned achievements and the game's achievements page. The page has the full list: locked achievements, descriptions, rarity and DLC groups.
3. **Refreshes rarity on 20 more lists per sync**, starting with the oldest that are over 14 days old.
4. **Commits** `data/games.json`, the changed `data/achievements/<key>.json` files, `data/history.json` (one snapshot per day), `data/index.json` (sync state) and `data/last_run.json` (what happened, plus any warnings).

**Safety checks:**
- If the games list fails, nothing is committed.
- If the number of games drops by more than 10%, the sync stops and the panel offers **Sync anyway**. Use it only if you really did hide or remove games.
- If someone else pushes at the same moment, the commit is rebuilt on top of theirs instead of overwriting it.

## Python tools (optional)

`tracker/sync.py` does the same sync from a command line. It's useful if you're on a network Exophase doesn't block. `tracker/build_site.py` builds the dashboard; the workflow uses it.

```bash
pip install -r requirements.txt
python -m tracker.sync                               # sync into data/
python -m tracker.build_site --out _site --serve     # preview at http://127.0.0.1:8787/
python -m unittest discover -s tests -t .            # tests (userscript tests need Node + linkedom)
```

## Layout

```text
config.json                 profile to track
userscript/exophase-github-sync.user.js   browser sync (the normal way to get data)
userscript/exophase-full-export.user.js   one-off export to JSON/CSV files
site/                       dashboard (plain HTML, CSS and JS, no build step)
tracker/                    Python sync and site builder
tests/                      tests with mock Exophase and mock GitHub servers
.github/workflows/sync.yml  builds and deploys the dashboard on every push
```

## Notes

- Playtime is whatever each service reports to Exophase. Nintendo games have playtime but no achievements, and some services report no playtime at all.
- "100% complete" means every achievement is earned. It says nothing about finishing the story.
- Game artwork and achievement icons load straight from Exophase's image server (`m.exophase.com`).
- Exophase has no official API. If they change their site, the sync may need updating; the panel and `data/last_run.json` will show the errors.
