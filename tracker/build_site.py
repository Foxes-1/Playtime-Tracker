"""Build the static dashboard into a folder ready for GitHub Pages.

    python -m tracker.build_site --out _site
    python -m tracker.build_site --out _site --serve     # preview at http://127.0.0.1:8787/

Only the dashboard files and the compiled data go in — never the raw data/ folder.
"""
from __future__ import annotations

import argparse
import functools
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
    (out / MARKER).write_text("built by tracker.build_site\n")
    (out / ".nojekyll").write_text("")

    games, unlocks = [], []
    for g in games_doc["games"]:
        cache = read_json(data_dir / "achievements" / f"{g['key']}.json")
        row = {k: g.get(k) for k in GAME_FIELDS}
        row["listSource"] = (cache or {}).get("listSource")
        games.append(row)
        if not cache or not cache.get("achievements"):
            continue
        achs = [{k: a.get(k) for k in ACH_FIELDS} for a in cache["achievements"]]
        write_json(out / "data" / "games" / f"{g['key']}.json",
                   {"key": g["key"], "listSource": cache.get("listSource"), "listFetchedAt": cache.get("listFetchedAt"),
                    "achievements": achs}, compact=True)
        for a in achs:
            if a["earned"]:
                unlocks.append({"key": g["key"], "id": a["id"], "name": a["name"], "at": a["earnedAt"],
                                "rarity": a["rarity"], "tier": a["tier"], "exp": a["exp"], "group": a["group"],
                                "icon": a["icon"]})
    unlocks.sort(key=lambda u: u["at"] or "", reverse=True)

    summary = {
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
