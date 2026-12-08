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

from . import merges as mg
from .sync import ROOT, read_json, write_json

MARKER = ".exophase-site"
GAME_FIELDS = ("key", "title", "service", "platforms", "status", "percent", "earned", "total", "minutes",
               "firstPlayed", "lastPlayed", "lastUnlock", "completed", "image", "awardsUrl")
ACH_FIELDS = ("id", "order", "name", "description", "group", "hidden", "rarity", "tier", "points", "type",
              "url", "icon", "earned", "earnedAt")


def build(out: Path, data_dir: Path = ROOT / "data", site_dir: Path = ROOT / "site", merges_file: Path | None = None) -> dict:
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

    raw_games = games_doc["games"]
    achievements_by_key = {}
    for g in raw_games:
        cache = read_json(data_dir / "achievements" / f"{g['key']}.json")
        if cache and cache.get("achievements"):
            achievements_by_key[g["key"]] = (cache.get("listSource"),
                                             [{k: a.get(k) for k in ACH_FIELDS} for a in cache["achievements"]])

    # merges: several Exophase records shown as one game (dashboard only; data and exports stay raw)
    try:
        groups, notes = mg.resolve(mg.load(ROOT / "merges.json" if merges_file is None else merges_file), raw_games)
    except mg.MergeError as e:
        raise SystemExit(f"merges.json: {e}")
    in_group = {v["key"]: grp for grp in groups for v in grp["versions"]}
    suggestions = mg.suggest(raw_games, set(in_group))

    games, unlocks, key_map = [], [], {}
    done_groups = set()
    for g in raw_games:
        grp = in_group.get(g["key"])
        if grp:
            key_map[g["key"]] = grp["key"]
            if grp["key"] in done_groups:
                continue
            done_groups.add(grp["key"])
            row, detail = mg.merged_row(grp, achievements_by_key)
            games.append(row)
            write_json(out / "data" / "games" / f"{grp['key']}.json", detail, compact=True)
            for v in detail["versions"]:
                for a in v["achievements"]:
                    if a["earned"]:
                        unlocks.append(_unlock(grp["key"], a, v["title"]))
            continue
        source, achs = achievements_by_key.get(g["key"], (None, []))
        row = {k: g.get(k) for k in GAME_FIELDS}
        row["listSource"] = source
        games.append(row)
        if not achs:
            continue
        write_json(out / "data" / "games" / f"{g['key']}.json",
                   {"key": g["key"], "listSource": source, "achievements": achs}, compact=True)
        unlocks.extend(_unlock(g["key"], a) for a in achs if a["earned"])
    unlocks.sort(key=lambda u: u["at"] or "", reverse=True)

    exports = write_exports(out, games_doc, config, achievements_by_key, groups)

    # totals: achievement/EXP/playtime numbers stay as Exophase counts them; game counts treat a merge as one game
    totals = {k: v for k, v in (games_doc.get("totals") or {}).items() if k != "exp"}
    with_sets = [g for g in games if (g.get("total") or 0) > 0]
    totals.update({
        "games": len(games),
        "gamesWithAchievements": len(with_sets),
        "completed": sum(1 for g in games if g.get("status") == "complete"),
        "averageCompletion": round(sum(g.get("percent") or 0 for g in with_sets) / len(with_sets), 2) if with_sets else 0,
        "mergedVersions": sum(len(grp["versions"]) for grp in groups),
        "mergedGames": len(groups),
    })
    summary = {
        "exports": exports,
        "username": config.get("username") or "",
        "profileUrl": config.get("profileUrl") or "",
        "playerId": games_doc.get("playerId"),
        "generatedAt": games_doc.get("generatedAt"),
        "retrievedAt": games_doc.get("retrievedAt"),
        "totals": totals,
        "keyMap": key_map,
        "games": games,
    }
    write_json(out / "data" / "summary.json", summary, compact=True)
    write_json(out / "data" / "unlocks.json", unlocks, compact=True)
    write_json(out / "data" / "history.json", read_json(data_dir / "history.json", {"version": 1, "days": []}),
               compact=True)
    report = {"merged": [{"title": grp["title"], "versions": [v["title"] for v in grp["versions"]],
                          "artwork": grp["artwork"]["title"]} for grp in groups],
              "notes": notes, "suggestions": suggestions}
    return {"games": len(games), "unlocks": len(unlocks), "report": report}


def _unlock(key: str, a: dict, version: str | None = None) -> dict:
    u = {"key": key, "id": a["id"], "name": a["name"], "at": a["earnedAt"], "rarity": a["rarity"], "tier": a["tier"],
         "group": a["group"], "icon": a["icon"]}
    if version:
        u["version"] = version
    return u


def write_report(path: Path, report: dict) -> None:
    """Markdown summary of merges for the GitHub Actions run page."""
    lines = ["## Merged games", ""]
    if report["merged"]:
        for m in report["merged"]:
            lines.append(f"- **{m['title']}**: {' + '.join(m['versions'])} (artwork from {m['artwork']})")
    else:
        lines.append("None yet.")
    if report["notes"]:
        lines += ["", "**Notes**", ""] + [f"- {n}" for n in report["notes"]]
    if report["suggestions"]:
        lines += ["", "### Possible merges", "",
                  "These look like versions of the same game. To merge them, add any of these to `merges.json`:", "", "```json"]
        lines.append(",\n".join(json.dumps(sug, ensure_ascii=False) for sug in report["suggestions"]))
        lines += ["```"]
    with open(path, "a", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")


GAME_CSV = ["title", "service", "platforms", "status", "percent", "earned", "total", "hours", "minutes",
            "firstPlayed", "lastPlayed", "lastUnlock", "completed", "gameId", "servicePlayerId", "awardsUrl", "image"]
ACH_CSV = ["game", "service", "gameId", "order", "name", "description", "group", "hidden", "earned", "earnedAt",
           "rarity", "tier", "points", "type", "id", "url", "icon"]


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


def write_exports(out: Path, games_doc: dict, config: dict, achievements_by_key: dict, groups: list | None = None) -> dict:
    """Downloadable copies of everything: one full JSON plus games/achievements CSVs."""
    username = config.get("username") or "profile"
    day = (games_doc.get("retrievedAt") or games_doc.get("generatedAt") or "")[:10]
    base = f"exophase_{''.join(c for c in username if c.isalnum() or c in '-_') or 'profile'}_{day}"
    games = []
    for g in games_doc["games"]:
        source, achs = achievements_by_key.get(g["key"], (None, []))
        row = {k: v for k, v in g.items() if k != "exp"}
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
        "totals": {k: v for k, v in (games_doc.get("totals") or {}).items() if k != "exp"},
        "merges": [{"title": grp["title"], "key": grp["key"], "versions": [v["key"] for v in grp["versions"]]}
                   for grp in groups or []],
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
    ap.add_argument("--report", help="append a Markdown merge report to this file (e.g. $GITHUB_STEP_SUMMARY)")
    ap.add_argument("--port", type=int, default=8787)
    args = ap.parse_args(argv)
    out = Path(args.out).resolve()
    stats = build(out, Path(args.data_dir))
    print(f"Built {out}: {stats['games']} games, {stats['unlocks']} unlocks")
    for m in stats["report"]["merged"]:
        print(f"  merged: {m['title']} = {' + '.join(m['versions'])}")
    for n in stats["report"]["notes"]:
        print(f"  note: {n}")
    for sug in stats["report"]["suggestions"]:
        print(f"  possible merge: {json.dumps(sug, ensure_ascii=False)}")
    if args.report:
        write_report(Path(args.report), stats["report"])
    if args.serve:
        handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(out))
        print(f"Serving on http://127.0.0.1:{args.port}/ (Ctrl+C to stop)")
        http.server.ThreadingHTTPServer(("127.0.0.1", args.port), handler).serve_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
