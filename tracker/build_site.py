from __future__ import annotations

import argparse
import csv
import functools
import hashlib
import http.server
import json
import shutil
import sys
from pathlib import Path

from .sync import ROOT, read_json, write_json

MARKER = ".exophase-site"
GAME_FIELDS = ("key", "title", "service", "platforms", "status", "percent", "earned", "total", "exp", "minutes",
               "firstPlayed", "lastPlayed", "lastUnlock", "completed", "image", "awardsUrl")
ACH_FIELDS = ("id", "order", "name", "description", "group", "hidden", "rarity", "tier", "exp", "points", "type",
              "url", "icon", "earned", "earnedAt")


def build(out: Path, data_dir: Path = ROOT / "data", site_dir: Path = ROOT / "site") -> dict:
    games_doc = read_json(data_dir / "games.json")
    if not games_doc or not games_doc.get("games"):
        raise SystemExit("data/games.json is missing or empty — run `python -m tracker.sync` first.")
    config = read_json(ROOT / "config.json", {}) or {}

    if out.exists() and any(out.iterdir()):
        if not (out / MARKER).exists():
            raise SystemExit(f"{out} is not empty and wasn't made by this script — refusing to delete it.")
        shutil.rmtree(out)
    shutil.copytree(site_dir, out)
    bust_cache(out)
    (out / MARKER).write_text("built by tracker.build_site\n")
    (out / ".nojekyll").write_text("")

    games, unlocks = [], []
    achievements_by_key = {}
    for g in games_doc["games"]:
        cache = read_json(data_dir / "achievements" / f"{g['key']}.json")
        row = {k: g.get(k) for k in GAME_FIELDS}
        row["listSource"] = (cache or {}).get("listSource")
        games.append(row)
        if not cache or not cache.get("achievements"):
            continue
        achs = [{k: a.get(k) for k in ACH_FIELDS} for a in cache["achievements"]]
        achievements_by_key[g["key"]] = (cache.get("listSource"), achs)
        write_json(out / "data" / "games" / f"{g['key']}.json",
                   {"key": g["key"], "listSource": cache.get("listSource"), "listFetchedAt": cache.get("listFetchedAt"),
                    "achievements": achs}, compact=True)
        for a in achs:
            if a["earned"]:
                unlocks.append({"key": g["key"], "id": a["id"], "name": a["name"], "at": a["earnedAt"],
                                "rarity": a["rarity"], "tier": a["tier"], "exp": a["exp"], "group": a["group"],
                                "icon": a["icon"]})
    unlocks.sort(key=lambda u: u["at"] or "", reverse=True)

    exports = write_exports(out, games_doc, config, achievements_by_key)

    summary = {
        "exports": exports,
        "username": config.get("username") or "",
        "profileUrl": config.get("profileUrl") or "",
        "playerId": games_doc.get("playerId"),
        "generatedAt": games_doc.get("generatedAt"),
        "retrievedAt": games_doc.get("retrievedAt"),
        "totals": games_doc.get("totals"),
        "games": games,
    }
    write_json(out / "data" / "summary.json", summary, compact=True)
    write_json(out / "data" / "unlocks.json", unlocks, compact=True)
    write_json(out / "data" / "history.json", read_json(data_dir / "history.json", {"version": 1, "days": []}),
               compact=True)
    return {"games": len(games), "unlocks": len(unlocks)}


GAME_CSV = ["title", "service", "platforms", "status", "percent", "earned", "total", "exp", "hours", "minutes",
            "firstPlayed", "lastPlayed", "lastUnlock", "completed", "gameId", "servicePlayerId", "awardsUrl", "image"]
ACH_CSV = ["game", "service", "gameId", "order", "name", "description", "group", "hidden", "earned", "earnedAt",
           "rarity", "tier", "exp", "points", "type", "id", "url", "icon"]


def bust_cache(out: Path) -> None:
    """GitHub Pages lets browsers cache files for 10 minutes. Versioned URLs (?v=<hash>) make a plain
    refresh pick up a new dashboard straight after a deploy."""
    digest = hashlib.sha1()
    for name in ("app.js", "charts.js", "style.css"):
        digest.update((out / name).read_bytes())
    v = digest.hexdigest()[:10]
    index = out / "index.html"
    index.write_text(index.read_text(encoding="utf-8")
                     .replace('href="style.css"', f'href="style.css?v={v}"')
                     .replace('src="app.js"', f'src="app.js?v={v}"'), encoding="utf-8")
    app = out / "app.js"
    app.write_text(app.read_text(encoding="utf-8").replace("from './charts.js'", f"from './charts.js?v={v}'"),
                   encoding="utf-8")


def write_exports(out: Path, games_doc: dict, config: dict, achievements_by_key: dict) -> dict:
    """Downloadable copies of everything: one full JSON plus games/achievements CSVs."""
    username = config.get("username") or "profile"
    day = (games_doc.get("retrievedAt") or games_doc.get("generatedAt") or "")[:10]
    base = f"exophase_{''.join(c for c in username if c.isalnum() or c in '-_') or 'profile'}_{day}"
    games = []
    for g in games_doc["games"]:
        source, achs = achievements_by_key.get(g["key"], (None, []))
        row = dict(g)
        row["hours"] = round(g["minutes"] / 60, 1) if g.get("minutes") is not None else None
        row["achievementListSource"] = source
        row["achievements"] = achs
        games.append(row)
    export = {
        "exportedAt": games_doc.get("generatedAt"),
        "retrievedAt": games_doc.get("retrievedAt"),
        "source": "exophase.com",
        "profile": {"username": config.get("username"), "playerId": games_doc.get("playerId"),
                    "profileUrl": config.get("profileUrl")},
        "totals": games_doc.get("totals"),
        "games": games,
    }
    (out / "data").mkdir(parents=True, exist_ok=True)
    write_json(out / "data" / "export.json", export)

    def cell(v):
        if isinstance(v, list):
            return ", ".join(str(x) for x in v)
        return "" if v is None else v

    with open(out / "data" / "games.csv", "w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(GAME_CSV)
        for g in games:
            w.writerow([cell(g.get(c)) for c in GAME_CSV])
    with open(out / "data" / "achievements.csv", "w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(ACH_CSV)
        for g in games:
            for a in g["achievements"]:
                row = {**a, "game": g["title"], "service": g["service"], "gameId": g["gameId"]}
                w.writerow([cell(row.get(c)) for c in ACH_CSV])
    return {
        "json": {"path": "data/export.json", "name": f"{base}.json"},
        "gamesCsv": {"path": "data/games.csv", "name": f"{base}_games.csv"},
        "achievementsCsv": {"path": "data/achievements.csv", "name": f"{base}_achievements.csv"},
    }


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default="_site")
    ap.add_argument("--data-dir", default=str(ROOT / "data"))
    ap.add_argument("--serve", action="store_true")
    ap.add_argument("--port", type=int, default=8787)
    args = ap.parse_args(argv)
    out = Path(args.out).resolve()
    stats = build(out, Path(args.data_dir))
    print(f"Built {out}: {stats['games']} games, {stats['unlocks']} unlocks")
    if args.serve:
        handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(out))
        print(f"Serving on http://127.0.0.1:{args.port}/ (Ctrl+C to stop)")
        http.server.ThreadingHTTPServer(("127.0.0.1", args.port), handler).serve_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
