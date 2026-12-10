from __future__ import annotations

import os
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import requests

from .sync import ROOT, now_iso, read_json, write_json

API = os.environ.get("STEAM_API_BASE", "https://api.steampowered.com").rstrip("/")
ICON_BASE = "https://cdn.cloudflare.steamstatic.com/steamcommunity/public/images/apps"
SCHEMA_DAYS = 60
GLOBAL_DAYS = 14
GLOBAL_PER_RUN = 30
DROP_TOLERANCE = 0.9


class SteamError(Exception):
    pass


class Steam:
    def __init__(self, key: str, delay: float = 0.25, session=None):
        self.key = key
        self.delay = delay
        self.session = session or requests.Session()
        self.requests = 0
        self._last = 0.0

    def get(self, path: str, params: dict, auth: bool = True) -> tuple[int, dict | None]:
        for attempt in range(4):
            wait = self.delay - (time.monotonic() - self._last)
            if wait > 0:
                time.sleep(wait)
            self._last = time.monotonic()
            self.requests += 1
            try:
                r = self.session.get(f"{API}{path}", params={**params, **({"key": self.key} if auth else {})}, timeout=30)
            except requests.RequestException:
                if attempt == 3:
                    raise SteamError(f"network error on {path}")
                time.sleep(2 ** attempt * 2)
                continue
            if r.status_code == 429 or r.status_code >= 500:
                if attempt == 3:
                    raise SteamError(f"HTTP {r.status_code} on {path}")
                time.sleep(2 ** attempt * 5)
                continue
            if r.status_code in (401, 403) and "GetPlayerAchievements" not in path:
                raise SteamError(f"HTTP {r.status_code} on {path}: check STEAM_API_KEY")
            try:
                return r.status_code, r.json()
            except ValueError:
                return r.status_code, None
        raise SteamError(f"gave up on {path}")


def _iso(ts) -> str | None:
    try:
        ts = int(ts or 0)
    except (TypeError, ValueError):
        return None
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") if ts > 0 else None


def owned_games(steam: Steam, steamid: str) -> list[dict]:
    status, data = steam.get("/IPlayerService/GetOwnedGames/v1/", {
        "steamid": steamid, "include_appinfo": 1, "include_played_free_games": 1, "skip_unvetted_apps": 0, "format": "json"})
    games = ((data or {}).get("response") or {}).get("games")
    if status != 200 or games is None:
        raise SteamError("Steam returned no games — is your profile's 'Game details' set to Public?")
    return games


def player_achievements(steam: Steam, steamid: str, appid: int) -> tuple[str, list]:
    """-> (status, list). status: ok | private | none"""
    status, data = steam.get("/ISteamUserStats/GetPlayerAchievements/v1/", {"steamid": steamid, "appid": appid, "l": "english"})
    ps = (data or {}).get("playerstats") or {}
    if ps.get("success") and isinstance(ps.get("achievements"), list):
        return "ok", ps["achievements"]
    err = str(ps.get("error") or "")
    if "not public" in err.lower() or status == 403:
        return "private", []
    return "none", []


def schema(steam: Steam, appid: int) -> list:
    _, data = steam.get("/ISteamUserStats/GetSchemaForGame/v2/", {"appid": appid, "l": "english"})
    return (((data or {}).get("game") or {}).get("availableGameStats") or {}).get("achievements") or []


def global_percentages(steam: Steam, appid: int) -> dict:
    _, data = steam.get("/ISteamUserStats/GetGlobalAchievementPercentagesForApp/v2/", {"gameid": appid}, auth=False)
    out = {}
    for a in ((data or {}).get("achievementpercentages") or {}).get("achievements") or []:
        try:
            out[a["name"]] = round(float(a["percent"]), 2)
        except (KeyError, TypeError, ValueError):
            pass
    return out


def build_record(appid: int, name: str, player: list, schema_list: list, globals_: dict) -> list:
    meta = {s["name"]: s for s in schema_list}
    out = []
    for a in player:
        s = meta.get(a["apiname"], {})
        icon = s.get("icon") or ""
        out.append({
            "api": a["apiname"],
            "name": a.get("name") or s.get("displayName") or a["apiname"],
            "description": a.get("description") or s.get("description") or "",
            "hidden": bool(s.get("hidden")),
            "earned": bool(a.get("achieved")),
            "earnedAt": _iso(a.get("unlocktime")) if a.get("achieved") else None,
            "rarity": globals_.get(a["apiname"]),
            "icon": icon if icon.startswith("http") else (f"{ICON_BASE}/{appid}/{icon}" if icon else ""),
        })
    return out


def run(steamid: str, key: str, data_dir: Path, exclude: set[int], allow_drop: bool = False, steam: Steam | None = None,
        log=print, tz: str | None = None) -> int:
    steam = steam or Steam(key)
    sd = data_dir / "steam"
    started = now_iso()
    warnings: list[str] = []
    state = read_json(sd / "state.json", {}) or {}
    private = set(state.get("private") or []) | set(exclude)

    games = owned_games(steam, steamid)
    played = [g for g in games if (g.get("playtime_forever") or 0) > 0 and g["appid"] not in private]
    prev = read_json(sd / "owned.json", {}) or {}
    prev_count = len(prev.get("games") or [])
    if prev_count and len(played) < prev_count * DROP_TOLERANCE and not allow_drop:
        log(f"ERROR: played-game count fell from {prev_count} to {len(played)}; rerun with --allow-drop if that's right.")
        return 3
    log(f"{len(played)} played Steam games")

    cutoff_schema = (datetime.now(timezone.utc) - timedelta(days=SCHEMA_DAYS)).strftime("%Y-%m-%dT%H:%M:%SZ")
    cutoff_global = (datetime.now(timezone.utc) - timedelta(days=GLOBAL_DAYS)).strftime("%Y-%m-%dT%H:%M:%SZ")
    stale_global = sorted((g for g in played if g.get("has_community_visible_stats")),
                          key=lambda g: ((read_json(sd / "achievements" / f"{g['appid']}.json") or {}).get("globalAt") or ""))
    refresh_global = {g["appid"] for g in stale_global[:GLOBAL_PER_RUN]}
    updated = 0
    for g in played:
        app = g["appid"]
        if not g.get("has_community_visible_stats"):
            continue
        path = sd / "achievements" / f"{app}.json"
        cache = read_json(path) or {}
        fp = [g.get("playtime_forever"), g.get("rtime_last_played")]
        need_player = cache.get("fingerprint") != fp or not cache.get("achievements")
        need_schema = (cache.get("schemaAt") or "") < cutoff_schema
        need_global = app in refresh_global and (cache.get("globalAt") or "") < cutoff_global
        if not (need_player or need_schema or need_global):
            continue
        try:
            status, player = player_achievements(steam, steamid, app) if (need_player or not cache) else ("cached", None)
        except SteamError as e:
            warnings.append(f"{g.get('name')}: {e}")
            continue
        if status == "private":
            private.add(app)
            path.unlink(missing_ok=True)
            warnings.append(f"{g.get('name')} ({app}) is private on Steam — excluded")
            continue
        if status == "none":
            write_json(path, {"appid": app, "name": g.get("name"), "fingerprint": fp, "achievements": [],
                              "schemaAt": now_iso(), "globalAt": now_iso()}, compact=True)
            continue
        schema_list = schema(steam, app) if (need_schema or need_player) else None
        globals_ = global_percentages(steam, app) if (need_global or not cache.get("achievements")) else None
        if player is None:  # rebuild from cache with new schema/globals
            player = [{"apiname": a["api"], "achieved": a["earned"],
                       "unlocktime": int(datetime.fromisoformat(a["earnedAt"].replace("Z", "+00:00")).timestamp()) if a.get("earnedAt") else 0,
                       "name": a["name"], "description": a["description"]} for a in cache["achievements"]]
        if schema_list is None:
            schema_list = [{"name": a["api"], "hidden": a["hidden"], "icon": a["icon"], "displayName": a["name"]}
                           for a in cache.get("achievements") or []]
        if globals_ is None:
            globals_ = {a["api"]: a["rarity"] for a in cache.get("achievements") or [] if a.get("rarity") is not None}
        rec = {"appid": app, "name": g.get("name"), "fingerprint": fp,
               "achievements": build_record(app, g.get("name"), player, schema_list, globals_),
               "fetchedAt": now_iso() if need_player else cache.get("fetchedAt"),
               "schemaAt": now_iso() if (need_schema or need_player) else cache.get("schemaAt"),
               "globalAt": now_iso() if (need_global or not cache.get("achievements")) else cache.get("globalAt")}
        write_json(path, rec, compact=True)
        updated += 1

    played = [g for g in played if g["appid"] not in private]
    retrieved = now_iso()
    write_json(sd / "owned.json", {
        "version": 1, "steamId": steamid, "retrievedAt": retrieved,
        "games": [{
            "appid": g["appid"], "name": g.get("name") or str(g["appid"]),
            "minutes": g.get("playtime_forever") or 0,
            "platformMinutes": {k: g.get(f"playtime_{k}_forever") or 0 for k in ("windows", "mac", "linux", "deck")},
            "lastPlayed": _iso(g.get("rtime_last_played")),
            "hasStats": bool(g.get("has_community_visible_stats")),
            "icon": f"{ICON_BASE}/{g['appid']}/{g['img_icon_url']}.jpg" if g.get("img_icon_url") else "",
        } for g in sorted(played, key=lambda g: g["appid"])],
        # names only, so unplayed games on Exophase can be linked to their app ID (e.g. for hidden.json)
        "unplayed": {str(g["appid"]): g.get("name") or str(g["appid"]) for g in sorted(games, key=lambda g: g["appid"])
                     if not (g.get("playtime_forever") or 0) and g["appid"] not in private},
    }, compact=True)
    hist = read_json(sd / "history.json") or {"version": 1, "days": []}
    # the day in your time zone (config.json "timezone"), so evening play lands on the right day
    at = datetime.fromisoformat(retrieved.replace("Z", "+00:00"))
    day = (at.astimezone(ZoneInfo(tz)) if tz else at).date().isoformat()
    hist["days"] = [d for d in hist["days"] if d["date"] != day] + [
        {"date": day, "at": retrieved, "games": {str(g["appid"]): g.get("playtime_forever") or 0 for g in played}}]
    hist["days"].sort(key=lambda d: d["date"])
    write_json(sd / "history.json", hist, compact=True)
    write_json(sd / "state.json", {"private": sorted(private)})
    write_json(sd / "last_run.json", {"source": "steam", "startedAt": started, "finishedAt": now_iso(),
                                      "requests": steam.requests, "games": len(played), "updated": updated,
                                      "warnings": warnings})
    log(f"Done: {len(played)} games, {updated} achievement lists updated, {steam.requests} requests, {len(warnings)} warnings")
    for w in warnings[:30]:
        log("  warning: " + w)
    return 0


def main(argv=None) -> int:
    import argparse
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data-dir", default=str(ROOT / "data"))
    ap.add_argument("--allow-drop", action="store_true")
    ap.add_argument("--min-gap-hours", type=float, default=0,
                    help="skip if the last Steam sync finished less than this many hours ago")
    args = ap.parse_args(argv)
    if args.min_gap_hours:
        last = (read_json(Path(args.data_dir) / "steam" / "last_run.json", {}) or {}).get("finishedAt")
        if last:
            age = (datetime.now(timezone.utc) - datetime.fromisoformat(last.replace("Z", "+00:00"))).total_seconds() / 3600
            if age < args.min_gap_hours:
                print(f"Steam synced {age:.1f}h ago; next one is due in {args.min_gap_hours - age:.1f}h.")
                return 0
    key = os.environ.get("STEAM_API_KEY", "").strip()
    config = read_json(ROOT / "config.json", {}) or {}
    steam_cfg = config.get("steam") or {}
    if not key:
        print("::notice::STEAM_API_KEY isn't set — skipping the Steam sync (see README).")
        return 0
    if not steam_cfg.get("steamId"):
        print("config.json has no steam.steamId", file=sys.stderr)
        return 1
    try:
        return run(str(steam_cfg["steamId"]), key, Path(args.data_dir), set(steam_cfg.get("exclude") or []), args.allow_drop,
                   tz=config.get("timezone"))
    except SteamError as e:
        print(f"ERROR: {e}. Previous Steam data kept.", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
