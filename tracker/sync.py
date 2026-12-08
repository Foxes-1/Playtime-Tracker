"""Refresh the data/ folder from Exophase.

    python -m tracker.sync                      # normal incremental refresh
    python -m tracker.sync --import export.json # seed achievement lists from the browser userscript export
    python -m tracker.sync --allow-drop         # accept a big drop in the number of games (after checking!)

Each run:
  1. downloads the full games list (a few requests);
  2. for games whose progress changed, re-downloads earned achievements;
  3. for games with no full achievement list yet, or a stale one, downloads the achievements page
     (rarity drifts slowly, so only REFRESH_PER_RUN stale lists are refreshed per run);
  4. writes data/games.json, data/achievements/<key>.json, data/history.json and data/last_run.json.
Nothing in data/ is replaced until the games list has downloaded and passed its checks.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

from . import exophase as ex

ROOT = Path(__file__).resolve().parent.parent
STALE_DAYS = 14        # rarity older than this gets refreshed…
REFRESH_PER_RUN = 20   # …this many games at a time, oldest first
MAX_BLOCKED = 5        # stop requesting pages after this many refusals in a row
DROP_TOLERANCE = 0.9   # fewer than 90% of last run's games = suspicious


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def read_json(path: Path, default=None):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default


def write_json(path: Path, data, compact: bool = False) -> None:
    """Atomic write: a crash mid-write never leaves a half-written file behind."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            if compact:
                json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
            else:
                json.dump(data, f, ensure_ascii=False, indent=1)
            f.write("\n")
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def fingerprint(g: dict) -> list:
    return [g["earned"], g["total"], g["lastUnlock"], g["lastPlayed"]]


def merge(achievements: list[dict], earned: list[dict]) -> list[dict]:
    by_id = {int(e.get("masterAwardId") or e.get("awardid")): e for e in earned}
    merged = []
    for a in achievements:
        e = by_id.pop(a["id"], None)
        merged.append({**a, "earned": e is not None, "earnedAt": ex.iso(e.get("timestamp")) if e else None})
    # earned achievements missing from the page (removed / renamed upstream): keep them anyway
    for a in ex.earned_only_list(list(by_id.values())):
        e = next(x for x in earned if int(x.get("masterAwardId") or x.get("awardid")) == a["id"])
        merged.append({**a, "earned": True, "earnedAt": ex.iso(e.get("timestamp"))})
    return merged


def compute_totals(games: list[dict]) -> dict:
    with_sets = [g for g in games if (g["total"] or 0) > 0]
    known = [g["minutes"] for g in games if g["minutes"]]
    by_service: dict[str, dict] = {}
    for g in games:
        s = by_service.setdefault(g["service"] or "other", {"games": 0, "minutes": 0, "earned": 0, "total": 0})
        s["games"] += 1
        s["minutes"] += g["minutes"] or 0
        s["earned"] += g["earned"]
        s["total"] += g["total"] or 0
    return {
        "games": len(games),
        "gamesWithAchievements": len(with_sets),
        "completed": sum(1 for g in games if g["status"] == "complete"),
        "earned": sum(g["earned"] for g in games),
        "possible": sum(g["total"] or 0 for g in with_sets),
        "exp": round(sum(g["exp"] or 0 for g in games)),
        "minutes": sum(known),
        "unknownPlaytime": len(games) - len(known),
        "averageCompletion": round(sum(g["percent"] or 0 for g in with_sets) / len(with_sets), 2) if with_sets else 0,
        "byService": by_service,
    }


def update_history(history: dict, at: str, games: list[dict], totals: dict) -> dict:
    """One entry per UTC day (a later run the same day replaces it)."""
    history = history or {"version": 1, "days": []}
    day = at[:10]
    entry = {
        "date": day,
        "at": at,
        "totals": {k: totals[k] for k in ("games", "completed", "earned", "possible", "exp", "minutes")},
        "games": {g["key"]: [g["minutes"], g["earned"]] for g in games},
    }
    history["days"] = [d for d in history["days"] if d["date"] != day] + [entry]
    history["days"].sort(key=lambda d: d["date"])
    return history


def import_browser_export(path: Path, data_dir: Path, log=print) -> int:
    """Seed achievement caches from the userscript's JSON export (the browser can reach pages a runner can't)."""
    export = json.loads(path.read_text(encoding="utf-8"))
    exported_at = export.get("exportedAt") or now_iso()
    n = 0
    for g in export.get("games", []):
        raw = g.get("raw") or {}
        ach = g.get("achievements") or []
        if not raw or not ach or not any(a.get("description") or a.get("rarityPercent") is not None for a in ach):
            continue
        key = ex.game_key(raw)
        rows = [{
            "id": int(a["awardId"]), "order": a.get("order"), "name": a.get("name", ""),
            "description": a.get("description", ""), "group": a.get("group", ""), "hidden": bool(a.get("hidden")),
            "rarity": a.get("rarityPercent"), "tier": a.get("rarityTier", ""), "exp": a.get("exp"),
            "points": a.get("points"), "type": a.get("type", ""), "url": a.get("url", ""), "icon": a.get("icon", ""),
            "earned": bool(a.get("earned")), "earnedAt": (a.get("earnedAt") or "").replace(".000Z", "Z") or None,
        } for a in ach]
        write_json(data_dir / "achievements" / f"{key}.json", {
            "key": key, "title": g.get("title", ""), "fingerprint": None,  # forces an earned refresh next run
            "listSource": "import", "listFetchedAt": exported_at, "earnedFetchedAt": exported_at,
            "achievements": rows,
        }, compact=True)
        n += 1
    log(f"Imported full achievement lists for {n} games from {path.name}")
    return n


def run(player_id: str, data_dir: Path, allow_drop: bool = False, client: ex.Client | None = None, log=print) -> int:
    started = now_iso()
    client = client or ex.Client(log=log)
    warnings: list[str] = []
    ach_dir = data_dir / "achievements"
    prev = read_json(data_dir / "games.json", {}) or {}
    prev_count = len(prev.get("games") or [])

    log(f"Downloading games list for player {player_id}…")
    raw_games = client.games(player_id)
    if not raw_games:
        log("ERROR: Exophase returned no games — keeping the previous data.")
        return 2
    if prev_count and len(raw_games) < prev_count * DROP_TOLERANCE and not allow_drop:
        log(f"ERROR: game count fell from {prev_count} to {len(raw_games)}. If that's genuine "
            f"(games hidden/removed on Exophase), rerun with --allow-drop. Previous data kept.")
        return 3
    retrieved_at = now_iso()
    games = [ex.normalise_game(g) for g in raw_games]
    by_key = {g["key"]: g for g in games}

    # ---- decide what each game needs ----
    stale_cutoff = (datetime.now(timezone.utc) - timedelta(days=STALE_DAYS)).strftime("%Y-%m-%dT%H:%M:%SZ")
    plans = []
    for g in games:
        if not ((g["total"] or 0) > 0 or g["earned"] > 0):
            continue
        cache = read_json(ach_dir / f"{g['key']}.json")
        need_earned = cache is None or cache.get("fingerprint") != fingerprint(g)
        need_list = (cache is None or cache.get("listSource") not in ("page", "import")
                     or ("total" in cache and cache["total"] != g["total"]))  # new DLC / achievements added
        stale = not need_list and (cache.get("listFetchedAt") or "") < stale_cutoff
        plans.append({"game": g, "cache": cache, "earned": need_earned, "list": need_list, "stale": stale})
    stale_plans = sorted((p for p in plans if p["stale"]), key=lambda p: p["cache"].get("listFetchedAt") or "")
    for p in stale_plans[:REFRESH_PER_RUN]:
        p["list"] = True
    todo = [p for p in plans if p["earned"] or p["list"]]
    log(f"{len(games)} games ({len(plans)} with achievements). Updating {len(todo)} "
        f"({sum(p['list'] for p in todo)} achievement pages, {sum(p['earned'] for p in todo)} earned lists).")

    blocked_streak = 0
    pages_blocked = False
    for i, p in enumerate(todo, 1):
        g, cache = p["game"], p["cache"] or {}
        rec = dict(cache) if cache else {"key": g["key"], "achievements": []}
        rec["title"] = g["title"]
        earned = None
        if p["earned"] or p["list"]:
            try:
                earned = client.earned(g["servicePlayerId"], g["gameId"]) if g["earned"] > 0 else []
            except ex.ExophaseError as e:
                warnings.append(f"{g['title']}: earned list failed ({e})")
        page_list = None
        if p["list"] and g["awardsUrl"] and not pages_blocked:
            try:
                page_list = ex.parse_awards(client.awards_page(g["awardsUrl"]))
                blocked_streak = 0
                if not page_list:
                    warnings.append(f"{g['title']}: achievements page had no achievements")
            except ex.BlockedError as e:
                blocked_streak += 1
                warnings.append(f"{g['title']}: achievements page blocked ({e})")
                if blocked_streak >= MAX_BLOCKED:
                    pages_blocked = True
                    warnings.append("Stopped requesting achievement pages for this run (repeatedly blocked).")
            except ex.ExophaseError as e:
                warnings.append(f"{g['title']}: achievements page failed ({e})")

        base = page_list or [ {k: v for k, v in a.items() if k not in ("earned", "earnedAt")}
                               for a in rec.get("achievements") or [] ]
        if page_list:
            rec["listSource"] = "page"
            rec["listFetchedAt"] = now_iso()
            rec["total"] = g["total"]
        if earned is not None:
            if not base:
                base = ex.earned_only_list(earned)
                rec["listSource"] = rec.get("listSource") or "earned-only"
            rec["achievements"] = merge(base, earned)
            rec["earnedFetchedAt"] = now_iso()
            rec["fingerprint"] = fingerprint(g)
            got = sum(1 for a in rec["achievements"] if a["earned"])
            if got != g["earned"]:
                warnings.append(f"{g['title']}: profile says {g['earned']} earned, earned list has {got}")
        elif page_list:
            # keep previous earned flags on a refreshed list
            old = {a["id"]: a for a in rec.get("achievements") or []}
            rec["achievements"] = [{**a, "earned": old.get(a["id"], {}).get("earned", False),
                                    "earnedAt": old.get(a["id"], {}).get("earnedAt")} for a in page_list]
        if rec.get("achievements"):
            write_json(ach_dir / f"{g['key']}.json", rec, compact=True)
        if i % 10 == 0 or i == len(todo):
            log(f"  {i}/{len(todo)} games updated")

    # caches for games that vanished from the profile are kept (history), but flagged in last_run
    orphaned = sorted(p.stem for p in ach_dir.glob("*.json") if p.stem not in by_key) if ach_dir.exists() else []

    # index.json: per-game sync state, shared with the browser userscript so either can pick up where the other left off
    index = {"version": 1, "gameCount": len(games), "updatedAt": now_iso(), "games": {}}
    for p in plans:
        cache = read_json(ach_dir / f"{p['game']['key']}.json")
        if cache:
            index["games"][p["game"]["key"]] = {k: cache.get(k) for k in ("title", "fingerprint", "listSource", "listFetchedAt", "total")}
    write_json(data_dir / "index.json", index, compact=True)

    totals = compute_totals(games)
    write_json(data_dir / "games.json", {
        "version": 1,
        "playerId": str(player_id),
        "generatedAt": now_iso(),
        "retrievedAt": retrieved_at,
        "totals": totals,
        "games": games,
    })
    write_json(data_dir / "history.json", update_history(read_json(data_dir / "history.json"), retrieved_at, games, totals),
               compact=True)
    report = {
        "startedAt": started, "finishedAt": now_iso(), "requests": client.requests_made,
        "games": len(games), "updated": len(todo), "pagesBlocked": pages_blocked,
        "missingFullLists": sorted(p["game"]["title"] for p in plans
                                   if (read_json(ach_dir / f"{p['game']['key']}.json") or {}).get("listSource") not in ("page", "import")),
        "orphanedCaches": orphaned, "warnings": warnings,
    }
    write_json(data_dir / "last_run.json", report)
    log(f"Done: {totals['games']} games, {totals['earned']}/{totals['possible']} achievements, "
        f"{totals['minutes'] // 60} h. {client.requests_made} requests, {len(warnings)} warnings.")
    for w in warnings[:30]:
        log("  warning: " + w)
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--player-id", help="Exophase profile player id (default: config.json / EXOPHASE_PLAYER_ID)")
    ap.add_argument("--data-dir", default=str(ROOT / "data"))
    ap.add_argument("--import", dest="import_file", help="JSON export from the browser userscript to seed from")
    ap.add_argument("--allow-drop", action="store_true", help="accept a large drop in game count")
    args = ap.parse_args(argv)

    config = read_json(ROOT / "config.json", {}) or {}
    player_id = args.player_id or os.environ.get("EXOPHASE_PLAYER_ID") or config.get("playerId")
    if not player_id:
        print("No player id: set playerId in config.json", file=sys.stderr)
        return 1
    data_dir = Path(args.data_dir)
    if args.import_file:
        import_browser_export(Path(args.import_file), data_dir)
    try:
        return run(str(player_id), data_dir, allow_drop=args.allow_drop)
    except ex.ExophaseError as e:
        print(f"ERROR: {e}. Previous data kept.", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
