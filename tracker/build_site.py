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

from datetime import date, datetime, timezone

from . import combine as cb
from . import hidden as hd
from . import merges as mg
from .sync import ROOT, read_json, write_json

MARKER = ".exophase-site"
GAME_FIELDS = ("key", "title", "service", "platforms", "status", "percent", "earned", "total", "minutes",
               "firstPlayed", "lastPlayed", "lastUnlock", "completed", "image", "awardsUrl")
ACH_FIELDS = ("id", "order", "name", "description", "group", "hidden", "rarity", "tier", "points", "type",
              "url", "icon", "earned", "earnedAt")


def build(out: Path, data_dir: Path = ROOT / "data", site_dir: Path = ROOT / "site", merges_file: Path | None = None,
          config_file: Path | None = None, today: date | None = None, hidden_file: Path | None = None) -> dict:
    games_doc = read_json(data_dir / "games.json")
    if not games_doc or not games_doc.get("games"):
        raise SystemExit("data/games.json is missing or empty — run the sync first.")
    config = read_json(config_file or ROOT / "config.json", {}) or {}
    today = today or datetime.now(timezone.utc).date()

    if out.exists() and any(out.iterdir()):
        if not (out / MARKER).exists():
            raise SystemExit(f"{out} is not empty and wasn't made by this script — refusing to delete it.")
        shutil.rmtree(out)
    shutil.copytree(site_dir, out)
    bust_cache(out)
    (out / MARKER).write_text("built by tracker.build_site\n")
    (out / ".nojekyll").write_text("")

    # every source -> one row per game (Exophase + Steam API + Steam Replay + Nintendo Store)
    rows, combine_notes = cb.combine(cb.load(data_dir), config, today)

    # merges: several rows shown as one game
    try:
        merges = mg.load(ROOT / "merges.json" if merges_file is None else merges_file)
        groups, notes = mg.resolve(merges, rows)
    except mg.MergeError as e:
        raise SystemExit(f"merges.json: {e}")
    in_group = {v["key"]: grp for grp in groups for v in grp["versions"]}
    # hidden.json: left off the dashboard (and its exports), unless played 2.5h+ or part of a merged game
    try:
        hidden, hidden_report = hd.resolve(hd.load(ROOT / "hidden.json" if hidden_file is None else hidden_file),
                                           rows, set(in_group))
    except hd.HiddenError as e:
        raise SystemExit(str(e))
    # config.json "excludeFromDashboard": left off whatever the playtime (merged games still keep them)
    excluded, excluded_report = hd.resolve(config.get("excludeFromDashboard") or [], rows, set(in_group), threshold=None)
    hidden |= excluded
    hidden_report["excluded"] = excluded_report["hidden"]
    hidden_report["merged"] += excluded_report["merged"]
    hidden_report["unmatched"] += excluded_report["unmatched"]
    hidden_report["mergedUnplayed"] += excluded_report["mergedUnplayed"]
    rows = [r for r in rows if r["key"] not in hidden]
    if hidden & set(in_group):  # never-played hidden versions dropped from merges: work the merges out again
        groups, notes = mg.resolve(merges, rows)
        in_group = {v["key"]: grp for grp in groups for v in grp["versions"]}
    suggestions = mg.suggest(rows, set(in_group))
    lists = {r["key"]: (r.get("listSource"), r["_ach"]) for r in rows}
    by_key = {r["key"]: r for r in rows}

    games, unlocks, key_map, done = [], [], {}, set()
    for r in rows:
        grp = in_group.get(r["key"])
        if grp:
            key_map[r["key"]] = grp["key"]
            if grp["key"] in done:
                continue
            done.add(grp["key"])
            row, detail = mg.merged_row(grp, lists)
            series = [by_key[v["key"]]["_series"] for v in grp["versions"]]
            detail["monthly"] = cb.monthly(series, row["firstPlayed"], today)
            detail["recent"] = cb.recent(series, today)
            # each version's own line (its own first play, evidence and estimates), added up
            parts = []
            for v in grp["versions"]:
                vr = by_key[v["key"]]
                parts.append(cb.cumulative([vr["_series"]], vr["minutes"], vr["firstPlayed"], today, vr.get("lastPlayed"),
                                           [a["earnedAt"] for a in vr["_ach"] if a.get("earnedAt")]))
            detail["cumulative"] = cb.combine_lines(parts, series, today)
            games.append(row)
            write_json(out / "data" / "games" / f"{grp['key']}.json", detail, compact=True)
            for v in detail["versions"]:
                unlocks.extend(_unlock(grp["key"], a, v["title"]) for a in v["achievements"] if a["earned"])
            continue
        row = {k: v for k, v in r.items() if not k.startswith("_")}
        games.append(row)
        write_json(out / "data" / "games" / f"{r['key']}.json", {
            "key": r["key"], "listSource": r.get("listSource"), "achievements": r["_ach"],
            "monthly": cb.monthly([r["_series"]], r["firstPlayed"], today), "recent": cb.recent([r["_series"]], today),
            "cumulative": cb.cumulative([r["_series"]], r["minutes"], r["firstPlayed"], today, r.get("lastPlayed"),
                                        [a["earnedAt"] for a in r["_ach"] if a.get("earnedAt")]),
        }, compact=True)
        unlocks.extend(_unlock(r["key"], a) for a in r["_ach"] if a["earned"])
    unlocks.sort(key=lambda u: u["at"] or "", reverse=True)

    # monthly playtime across everything, split by service
    by_service: dict[str, list] = {}
    for r in rows:
        by_service.setdefault(r["service"] if r["service"] in ("steam", "nintendo") else "other", []).append(r["_series"])
    overall = {}
    for svc, series in by_service.items():
        for month, mins, flags in cb.monthly(series, None, today):
            m = overall.setdefault(month, {"total": None, "services": {}, "est": False})
            m["services"][svc] = None if mins is None else round(mins, 1)  # None = no data for that service
            if mins is not None:
                m["total"] = (m["total"] or 0) + mins
            m["est"] = m["est"] or bool(flags.get("est"))
    first = min(overall) if overall else None
    for v in overall.values():  # a service whose data starts later counts as "no data" before then
        for svc in by_service:
            v["services"].setdefault(svc, None)
    monthly_doc = [[k, None if v["total"] is None else round(v["total"], 1), v["services"], v["est"]]
                   for k, v in sorted(overall.items())]

    exports = write_exports(out, games_doc, config, rows, groups, today)

    # totals: achievements and playtime count every record; game counts treat a merge as one game
    with_sets = [g for g in games if (g.get("total") or 0) > 0]
    known = [r["minutes"] for r in rows if r.get("minutes")]
    by_svc_tot: dict[str, dict] = {}
    for r in rows:
        t = by_svc_tot.setdefault(r["service"] or "other", {"games": 0, "minutes": 0, "earned": 0, "total": 0})
        t["games"] += 1
        t["minutes"] += r.get("minutes") or 0
        t["earned"] += r.get("earned") or 0
        t["total"] += r.get("total") or 0
    totals = {
        "games": len(games),
        "gamesWithAchievements": len(with_sets),
        "completed": sum(1 for g in games if g.get("status") == "complete"),
        "earned": sum(r.get("earned") or 0 for r in rows),
        "possible": sum(r.get("total") or 0 for r in rows),
        "minutes": sum(known),
        "unknownPlaytime": len(rows) - len(known),
        "averageCompletion": round(sum(g.get("percent") or 0 for g in with_sets) / len(with_sets), 2) if with_sets else 0,
        "byService": by_svc_tot,
        "mergedGames": len(groups),
        "mergedVersions": sum(len(grp["versions"]) for grp in groups),
    }
    steam_owned = read_json(data_dir / "steam" / "owned.json") or {}
    ns_titles = read_json(data_dir / "nintendo" / "titles.json") or {}
    summary = {
        "exports": exports,
        "username": config.get("username") or "",
        "profileUrl": config.get("profileUrl") or "",
        "playerId": games_doc.get("playerId"),
        "generatedAt": games_doc.get("generatedAt"),
        "retrievedAt": games_doc.get("retrievedAt"),
        "sourcesUpdated": {"exophase": games_doc.get("retrievedAt"), "steam": steam_owned.get("retrievedAt"),
                           "nintendo": ns_titles.get("retrievedAt")},
        "totals": totals,
        "keyMap": key_map,
        "games": games,
    }
    write_json(out / "data" / "summary.json", summary, compact=True)
    write_json(out / "data" / "unlocks.json", unlocks, compact=True)
    write_json(out / "data" / "monthly.json", monthly_doc, compact=True)
    history = read_json(data_dir / "history.json", {"version": 1, "days": []})
    for day in history.get("days") or []:
        day["games"] = {k: v for k, v in (day.get("games") or {}).items() if k not in hidden}
    write_json(out / "data" / "history.json", history, compact=True)
    report = {"merged": [{"title": grp["title"], "versions": [v["title"] for v in grp["versions"]],
                          "artwork": grp["artwork"]["title"]} for grp in groups],
              "notes": notes, "suggestions": suggestions, "sources": combine_notes, "hidden": hidden_report}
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
    src = report.get("sources") or {}
    lines += ["", "## Sources", ""]
    if src.get("steamOnly"):
        lines.append(f"- Steam games not on Exophase, added from Steam ({len(src['steamOnly'])}): {', '.join(src['steamOnly'][:40])}")
    if src.get("nintendoStoreOnly"):
        lines.append(f"- Nintendo games not on Exophase, added from Nintendo's play history ({len(src['nintendoStoreOnly'])}): "
                     f"{', '.join(src['nintendoStoreOnly'][:60])}")
    if src.get("nintendoHidden"):
        lines.append(f"- {src['nintendoHidden']} titles you hid in Nintendo's app are left out")
    if src.get("steamUnmatched"):
        lines.append(f"- Played Exophase Steam games with no matching Steam app ({len(src['steamUnmatched'])}); add "
                     f"`\"steam\": {{\"links\": {{\"Title\": appid}}}}` to config.json to link one: "
                     f"{', '.join(src['steamUnmatched'][:40])}")

    hid = report.get("hidden") or {}
    if any(hid.values()):
        lines += ["", "## Hidden games", ""]
        if hid.get("hidden"):
            lines.append(f"- Left off the dashboard ({len(hid['hidden'])}): {', '.join(hid['hidden'])}")
        if hid.get("played"):
            lines.append(f"- Kept, played 2.5h or more ({len(hid['played'])}): {', '.join(hid['played'])}")
        if hid.get("mergedUnplayed"):
            lines.append(f"- Left off, never played (dropped from their merged games) ({len(hid['mergedUnplayed'])}): "
                         f"{', '.join(hid['mergedUnplayed'])}")
        if hid.get("merged"):
            lines.append(f"- Kept, part of a merged game ({len(hid['merged'])}): {', '.join(hid['merged'])}")
        if hid.get("excluded"):
            lines.append(f"- Left off by `excludeFromDashboard` in config.json ({len(hid['excluded'])}): {', '.join(hid['excluded'])}")
        if hid.get("unmatched"):
            lines.append(f"- In `hidden.json` or `excludeFromDashboard` but not found ({len(hid['unmatched'])}): {', '.join(map(str, hid['unmatched']))}")

    if report["suggestions"]:
        lines += ["", "### Possible merges", "",
                  "These look like versions of the same game. To merge them, add any of these to `merges.json`:", "", "```json"]
        lines.append(",\n".join(json.dumps(sug, ensure_ascii=False) for sug in report["suggestions"]))
        lines += ["```"]
    with open(path, "a", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")


GAME_CSV = ["title", "service", "platforms", "status", "percent", "earned", "total", "hours", "minutes",
            "playedDays", "firstPlayed", "lastPlayed", "lastUnlock", "completed", "sources", "appid", "key", "awardsUrl", "image"]
ACH_CSV = ["game", "service", "order", "name", "description", "group", "hidden", "earned", "earnedAt",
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


def write_exports(out: Path, games_doc: dict, config: dict, rows: list[dict], groups: list | None, today: date) -> dict:
    """Downloadable copies of everything: one full JSON plus games/achievements CSVs (one entry per record)."""
    username = config.get("username") or "profile"
    day = today.isoformat()
    base = f"playtime_{''.join(c for c in username if c.isalnum() or c in '-_') or 'profile'}_{day}"
    games = []
    for r in rows:
        g = {k: v for k, v in r.items() if not k.startswith("_")}
        g["hours"] = round(r["minutes"] / 60, 1) if r.get("minutes") is not None else None
        g["achievements"] = r["_ach"]
        g["monthlyMinutes"] = [[m, v] for m, v, _ in cb.monthly([r["_series"]], r.get("firstPlayed"), today) if v]
        games.append(g)
    export = {
        "exportedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "sources": ["Exophase", "Steam Web API", "Steam Replay", "Nintendo Store play history"],
        "profile": {"username": config.get("username"), "playerId": games_doc.get("playerId"),
                    "profileUrl": config.get("profileUrl")},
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
                row = {**a, "game": g["title"], "service": g["service"]}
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
