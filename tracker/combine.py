from __future__ import annotations

import re
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from .merges import base_title, norm, slug
from .sync import read_json

FULL_LISTS = ("page", "import")
ACH_FIELDS = ("id", "order", "name", "description", "group", "hidden", "rarity", "tier", "points", "type",
              "url", "icon", "earned", "earnedAt")
SWITCH_FAMILY = {"Switch", "Switch 2"}
_EDITION = re.compile(r"\s*[-–—:]?\s*nintendo switch 2 edition\s*$", re.I)


def nbase(title: str) -> str:
    return norm(base_title(_EDITION.sub("", title or "")))


def store_key(title: str) -> str:
    """Nintendo record identity: only the 'Nintendo Switch 2 Edition' suffix is dropped, because those records
    already combine Switch + Switch 2 play. Other editions (e.g. a separate Definitive Edition) stay separate."""
    return re.sub(r"[^a-z0-9]+", "", norm(_EDITION.sub("", title or "")))


def name_key(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", norm(s))


def _day(iso: str | None) -> str | None:
    return iso[:10] if iso else None


def _month(d: str) -> str:
    return d[:7]


def _min(*vals):
    vals = [v for v in vals if v]
    return min(vals) if vals else None


def _max(*vals):
    vals = [v for v in vals if v]
    return max(vals) if vals else None


# ----------------------------------------------------------------------------- loading
def load(data_dir: Path) -> dict:
    j = lambda *p: read_json(data_dir.joinpath(*p))
    src = {
        "exophase": j("games.json") or {"games": []},
        "exo_history": j("history.json") or {"days": []},
        "steam_owned": j("steam", "owned.json"),
        "steam_history": j("steam", "history.json") or {"days": []},
        "replay": j("steam", "replay.json"),
        "ns_titles": j("nintendo", "titles.json"),
        "ns_daily": j("nintendo", "daily.json") or {"days": {}, "covered": []},
        "exo_ach": {}, "steam_ach": {},
    }
    for g in src["exophase"]["games"]:
        c = j("achievements", f"{g['key']}.json")
        if c and c.get("achievements"):
            src["exo_ach"][g["key"]] = c
    if src["steam_owned"]:
        for g in src["steam_owned"]["games"]:
            c = j("steam", "achievements", f"{g['appid']}.json")
            if c and c.get("achievements"):
                src["steam_ach"][g["appid"]] = c
    return src


# ----------------------------------------------------------------------------- achievements
def tier_thresholds(exo_ach: dict) -> list[tuple[float, str]]:
    """Learn Exophase's rarity-tier cut-offs from your own data (lowest % seen in each tier)."""
    lows: dict[str, float] = {}
    for c in exo_ach.values():
        for a in c["achievements"]:
            if a.get("tier") and a.get("rarity") is not None:
                lows[a["tier"]] = min(lows.get(a["tier"], 101), a["rarity"])
    return sorted(((v, k) for k, v in lows.items()), reverse=True)


def estimate_tier(pct, thresholds) -> str:
    if pct is None or not thresholds:
        return ""
    for low, tier in thresholds:
        if pct >= low:
            return tier
    return thresholds[-1][1]


def merge_achievements(exo: list | None, steam: list | None, thresholds) -> tuple[list, str]:
    """Exophase list (groups, tiers, descriptions) with Steam's unlock state and exact times laid over it."""
    exo = [{k: a.get(k) for k in ACH_FIELDS} for a in exo or []]
    if not steam:
        return exo, "exophase"
    by_name = {}
    for s in steam:
        by_name.setdefault(name_key(s["name"]), s)
    used = set()
    for a in exo:
        s = by_name.get(name_key(a["name"]))
        if s and id(s) not in used:
            used.add(id(s))
            a["earned"] = s["earned"]
            a["earnedAt"] = s["earnedAt"] or (a["earnedAt"] if s["earned"] else None)
            if not a.get("description") and s.get("description"):
                a["description"] = s["description"]
    extra = [s for s in steam if id(s) not in used]
    for s in extra:  # on Steam but not on Exophase's page (or no Exophase list at all)
        exo.append({"id": s["api"], "order": None, "name": s["name"], "description": s.get("description") or "",
                    "group": "", "hidden": s.get("hidden", False), "rarity": s.get("rarity"),
                    "tier": estimate_tier(s.get("rarity"), thresholds), "tierEstimated": True, "points": None, "type": "",
                    "url": "", "icon": s.get("icon") or "", "earned": s["earned"], "earnedAt": s.get("earnedAt")})
    return exo, ("exophase+steam" if len(extra) < len(exo) else "steam")


# ----------------------------------------------------------------------------- playtime history
def snapshot_deltas(days: list[dict], keys) -> list[tuple[str, float]]:
    """Daily snapshot totals -> (date, minutes added since the previous snapshot)."""
    keys = list(keys)
    out, prev = [], None
    for d in days:
        vals = [d["games"].get(k) for k in keys]
        vals = [v[0] if isinstance(v, list) else v for v in vals]
        if all(v is None for v in vals):
            continue
        total = sum(v or 0 for v in vals)
        if prev is not None and total > prev:
            out.append((d["date"], total - prev))
        prev = total
    return out


def replay_month_events(month: str, mins: float, est: bool, replay_cov, daily, tracked, first_day=None) -> list:
    """One Steam Replay month, fitted around the daily snapshots.

    Days the snapshots account for keep their own figures; the rest of Replay's total for that month is spread
    evenly over its other days (from the first day you played that month, if known). tracked = (first, last)
    snapshot dates: a day's play shows up in the snapshot after it, so the first snapshot day itself isn't covered."""
    y, m = map(int, month.split("-"))
    start = date(y, m, 1)
    end = (start + timedelta(days=32)).replace(day=1) - timedelta(days=1)
    for a, b in replay_cov:  # Replay's own cut-off (mid-December)
        if a <= start.isoformat() <= b:
            end = min(end, date.fromisoformat(b))
    if not tracked or not tracked[0]:
        return [(month, mins, "Steam Replay", not est)]
    lo = max(start, date.fromisoformat(tracked[0]) + timedelta(days=1))
    hi = min(end, date.fromisoformat(tracked[1]))
    if lo > hi:  # no daily snapshots in this month: Replay's figure as it is
        return [(month, mins, "Steam Replay", not est)]
    measured = sum(v for d, v in daily if lo.isoformat() <= d <= hi.isoformat())
    rest = mins - measured
    days = [start + timedelta(days=i) for i in range((end - start).days + 1)]
    days = [d for d in days if not lo <= d <= hi and (not first_day or d.isoformat() >= first_day)]
    if rest <= 0.5 or not days:
        return []
    return [(d.isoformat(), round(rest / len(days), 2), "Steam Replay", not est) for d in days]


def _in(ranges, d):
    return any(a <= d <= b for a, b in ranges)


def late_december(app: int, replay: dict, unlock_days, covered) -> list[tuple[str, float]]:
    """Estimated daily play from 15 to 31 December, which Steam Replay never covers.

    Which days: from the 15th if you played that December, to the 31st if your January play began by the 3rd;
    otherwise only as far as the evidence inside the stretch goes (achievement unlocks, and that year's longest
    play streak running into it). How much: your per-day rate on the days you were actually playing either side,
    from the first day you played that December to the 14th, and from your first day in January to the last sign
    of play that month (an unlock, the end of a streak, or the 31st if you kept playing into February)."""
    a = str(app)
    monthly = (replay.get("monthly") or {}).get(a) or {}
    first_day = (replay.get("firstDay") or {}).get(a) or {}
    streaks = (replay.get("streaks") or {}).get(a) or {}
    years = {int(y) for y in replay.get("years") or []}
    unlock_days = sorted({u[:10] for u in unlock_days if u})
    mins = lambda m: (monthly.get(m) or [0])[0]

    def streak_days(y):
        st = streaks.get(str(y))
        if not st:
            return []
        d0 = date.fromisoformat(st[0])
        return [(d0 + timedelta(days=i)).isoformat() for i in range(int(st[1]))]

    out = []
    for y in sorted(years):
        lo_gap, hi_gap = f"{y}-12-15", f"{y}-12-31"
        days = [(date(y, 12, 15) + timedelta(days=i)).isoformat() for i in range(17)]
        if all(covered(d) for d in days):
            continue
        dec, jan = mins(f"{y}-12"), (mins(f"{y + 1}-01") if y + 1 in years else 0)
        jan_first = first_day.get(f"{y + 1}-01")
        evidence = [d for d in unlock_days + streak_days(y) if lo_gap <= d <= hi_gap]
        lo = lo_gap if dec > 0 else (min(evidence) if evidence else None)
        # January play starting by the 3rd counts as carrying on (a day or two off over New Year isn't stopping)
        carries_on = jan > 0 and (jan_first or f"{y + 1}-01-01") <= f"{y + 1}-01-03"
        hi = hi_gap if carries_on else (max(evidence) if evidence else None)
        if not lo or not hi or lo > hi:
            continue
        rates = []
        if dec > 0:
            d0 = date.fromisoformat(first_day.get(f"{y}-12") or f"{y}-12-01")
            rates.append(dec / max(1, (date(y, 12, 14) - d0).days + 1))
        if jan > 0:
            j0 = date.fromisoformat(jan_first or f"{y + 1}-01-01")
            ends = [d for d in unlock_days + streak_days(y + 1) if d.startswith(f"{y + 1}-01")]
            if mins(f"{y + 1}-02") > 0:
                ends.append(f"{y + 1}-01-31")
            j1 = max(date.fromisoformat(max(ends)) if ends else date(y + 1, 1, 31), j0)
            rates.append(jan / ((j1 - j0).days + 1))
        if not rates:
            continue
        rate = sum(rates) / len(rates)
        out += [(d, round(rate, 1)) for d in days if lo <= d <= hi and not covered(d)]
    return out


# ----------------------------------------------------------------------------- the combine itself
def combine(src: dict, config: dict, today: date | None = None) -> tuple[list[dict], dict]:
    today = today or datetime.now(timezone.utc).date()
    notes: dict[str, list] = {"steamOnly": [], "steamUnmatched": [], "nintendoStoreOnly": [],
                              "nintendoHidden": (src["ns_titles"] or {}).get("hiddenCount", 0)}
    thresholds = tier_thresholds(src["exo_ach"])
    steam_cfg = config.get("steam") or {}
    exclude = set(steam_cfg.get("exclude") or [])
    links = {norm(k): int(v) for k, v in (steam_cfg.get("links") or {}).items()}

    # coverage windows
    replay = src["replay"] or {}
    replay_cov = [(c["from"], c["to"]) for c in (replay.get("coverage") or {}).values()]
    sdays = src["steam_history"]["days"]
    steam_cov = [(sdays[0]["date"], sdays[-1]["date"])] if sdays else []
    edays = src["exo_history"]["days"]
    exo_cov = [(edays[0]["date"], edays[-1]["date"])] if edays else []
    ns_cov = [tuple(r) for r in src["ns_daily"].get("covered") or []]
    ns_complete = src["ns_daily"].get("complete") or {}  # titleId -> per-game history complete up to this date

    # ---- Steam index
    owned = {g["appid"]: g for g in (src["steam_owned"] or {}).get("games", []) if g["appid"] not in exclude}
    names = {int(a): n for a, n in ((src["steam_owned"] or {}).get("unplayed") or {}).items()}
    names.update({int(a): n for a, n in (replay.get("names") or {}).items()})
    names.update({a: g["name"] for a, g in owned.items()})
    by_title: dict[str, list[int]] = defaultdict(list)
    by_base: dict[str, list[int]] = defaultdict(list)
    by_compact: dict[str, list[int]] = defaultdict(list)  # spacing ignored: "Persona5" = "Persona 5"
    for app, n in names.items():
        if app in exclude:
            continue
        by_title[norm(n)].append(app)
        by_base[nbase(n)].append(app)
        by_compact[norm(n).replace(" ", "")].append(app)

    def steam_app_for(title: str) -> int | None:
        t = norm(title)
        if t in links:
            return links[t]
        hits = by_title.get(t) or (by_base.get(nbase(title)) if len(by_base.get(nbase(title), [])) == 1 else None)
        if not hits:
            compact = by_compact.get(t.replace(" ", ""), [])
            hits = compact if len(compact) == 1 else None
        return hits[0] if hits and len(hits) == 1 else None

    # ---- Nintendo Store groups
    groups: dict[tuple, dict] = {}
    title_to_group: dict[str, tuple] = {}
    for t in (src["ns_titles"] or {}).get("titles", []):
        fam = "switch" if t["platform"] in SWITCH_FAMILY else t["platform"]
        k = (fam, store_key(t["name"]))
        g = groups.setdefault(k, {"titles": [], "family": fam})
        g["titles"].append(t)
        title_to_group[t["titleId"]] = k
    for k, g in groups.items():
        ts = g["titles"]
        mins = [t["minutes"] or 0 for t in ts]
        # Switch records can already combine Switch + Switch 2 Edition play: never add them up
        g["minutes"] = max(mins) if g["family"] == "switch" else sum(mins)
        g["days"] = max(t["days"] or 0 for t in ts) if g["family"] == "switch" else sum(t["days"] or 0 for t in ts)
        g["firstPlayed"] = _min(*[t["firstPlayed"] for t in ts])
        g["lastPlayed"] = _max(*[t["lastPlayed"] for t in ts])
        g["platforms"] = sorted({t["platform"] for t in ts}, key=["Switch", "Switch 2", "3DS", "Wii U"].index)
        g["name"] = min((_EDITION.sub("", t["name"]).strip() for t in ts), key=len)
        g["image"] = ts[0].get("image") or ""
        g["titleIds"] = [t["titleId"] for t in ts]
        g["matched"] = False
    per_day: dict[tuple, dict[str, list]] = defaultdict(lambda: defaultdict(list))
    names_daily = src["ns_daily"].get("names") or {}
    for d, entries in (src["ns_daily"].get("days") or {}).items():
        for tid, mins in entries.items():
            k = title_to_group.get(tid)
            if not k:
                n = names_daily.get(tid, "")
                k = next((gk for gk in groups if gk[1] == store_key(n)), None)
            if k:
                per_day[k][d].append(mins)
    ns_daily_by_group: dict[tuple, list] = {
        # a Switch record and its Switch 2 Edition record can both log the same play: take the larger, never add
        k: [(d, max(v) if k[0] == "switch" else sum(v)) for d, v in sorted(days.items())] for k, days in per_day.items()}

    games: list[dict] = []
    used_apps: set[int] = set()

    def series_for(exo_keys=(), app=None, ns_group=None, unlocks=()) -> dict:
        events = []  # (date-or-month, minutes, source, exact)
        estimates = []  # (date, minutes): not measured, only used for the running total
        if app is not None:
            # daily snapshots win wherever they exist; Replay fills the rest of its months
            daily = snapshot_deltas(sdays, [str(app)])
            events += [(d, m, "Steam", True) for d, m in daily]
            tracked = (sdays[0]["date"], sdays[-1]["date"]) if sdays else None
            first_days = ((replay.get("firstDay") or {}).get(str(app)) or {})
            for month, (mins, est) in ((replay.get("monthly") or {}).get(str(app)) or {}).items():
                events += replay_month_events(month, mins, est, replay_cov, daily, tracked, first_days.get(month))
            estimates = late_december(app, replay, unlocks, lambda d: _in(replay_cov, d) or _in(steam_cov, d))
        group_cov = list(ns_cov)
        if ns_group is not None:
            grp = groups[ns_group]
            ends = [ns_complete[t] for t in grp["titleIds"] if t in ns_complete]
            if ends and grp.get("firstPlayed"):
                group_cov.append((grp["firstPlayed"][:10], min(ends)))  # every day this game was played is in the log
            for d, m in ns_daily_by_group.get(ns_group, []):
                events.append((d, m, "Nintendo", True))
        if exo_keys:
            for d, m in snapshot_deltas(edays, exo_keys):
                if app is not None and (_in(replay_cov, d) or _in(steam_cov, d)):
                    continue
                if ns_group is not None and _in(group_cov, d):
                    continue
                events.append((d, m, "Exophase", True))
        cov = list(exo_cov) if exo_keys else []
        if app is not None:
            cov += replay_cov + steam_cov
        if ns_group is not None:
            cov += group_cov
        return {"events": events, "coverage": cov, "estimates": estimates}

    # ---- Exophase games, enriched
    for g in src["exophase"]["games"]:
        row = {k: g.get(k) for k in ("key", "gameId", "title", "service", "platforms", "status", "percent", "earned", "total",
                                     "minutes", "firstPlayed", "lastPlayed", "lastUnlock", "completed", "image", "awardsUrl")}
        row["sources"] = ["Exophase"]
        row["playedDays"] = None
        cache = src["exo_ach"].get(g["key"])
        exo_list = cache["achievements"] if cache else None
        row["listSource"] = cache.get("listSource") if cache else None
        steam_list = None
        app = None
        ns_group = None
        if g["service"] == "steam":
            app = steam_app_for(g["title"])
            if app is None:
                if owned and (g.get("minutes") or 0) > 0:  # unplayed games have no Steam data to add anyway
                    notes["steamUnmatched"].append(g["title"])
            else:
                used_apps.add(app)
                row["appid"] = app
                if app in owned:
                    o = owned[app]
                    row["minutes"] = o["minutes"]
                    row["lastPlayed"] = _max(o["lastPlayed"], row["lastPlayed"]) if o["lastPlayed"] else row["lastPlayed"]
                    row["sources"].append("Steam")
                fp = (replay.get("firstPlayed") or {}).get(str(app))
                row["firstPlayed"] = _min(row["firstPlayed"], fp)
                if (replay.get("monthly") or {}).get(str(app)):
                    row["sources"].append("Steam Replay")
                sc = src["steam_ach"].get(app)
                steam_list = sc["achievements"] if sc else None
        elif g["service"] == "nintendo":
            k = ("switch", store_key(g["title"]))
            if k in groups:
                ns_group = k
                grp = groups[k]
                grp["matched"] = True
                # Nintendo's records hold the whole history when they start on (or before) the game's first play;
                # then its day-by-day log can be more up to date than Exophase's total
                exo_first = row["firstPlayed"]
                whole = bool(grp["firstPlayed"]) and all(t in ns_complete for t in grp["titleIds"]) and (
                    not exo_first or exo_first[:10] >= (date.fromisoformat(grp["firstPlayed"][:10]) - timedelta(days=1)).isoformat())
                logged = sum(m for _, m in ns_daily_by_group.get(k, []))
                if whole and max(logged, grp["minutes"] or 0) > (row["minutes"] or 0):
                    row["minutes"] = round(max(logged, grp["minutes"] or 0))
                row["firstPlayed"] = _min(row["firstPlayed"], grp["firstPlayed"])
                row["lastPlayed"] = _max(row["lastPlayed"], grp["lastPlayed"])
                row["platforms"] = sorted(set(row["platforms"] or []) | set(grp["platforms"]),
                                          key=lambda p: ["Switch", "Switch 2"].index(p) if p in ("Switch", "Switch 2") else 9)
                # days played only means something when Nintendo's records cover (nearly) all of the playtime shown
                covered = max(logged, grp["minutes"] or 0)
                row["playedDays"] = (grp["days"] or None) if row["minutes"] and covered >= 0.9 * row["minutes"] else None
                row["sources"].append("Nintendo")
                if not row["image"]:
                    row["image"] = grp["image"]
        achs, how = merge_achievements(exo_list, steam_list, thresholds)
        if steam_list and not exo_list:
            row["listSource"] = "steam"
        if achs:
            row["earned"] = sum(1 for a in achs if a["earned"])
            row["total"] = max(row["total"] or 0, len(achs))
            row["percent"] = round(100 * row["earned"] / row["total"], 2) if row["total"] else 0
            if row["total"] and row["earned"] >= row["total"]:
                row["status"] = "complete"
            dates = [a["earnedAt"] for a in achs if a["earned"] and a.get("earnedAt")]
            row["lastUnlock"] = _max(row["lastUnlock"], *dates)
        row["_ach"] = achs
        row["_series"] = series_for([g["key"]], app, ns_group, [a["earnedAt"] for a in achs if a.get("earnedAt")])
        games.append(row)

    # ---- Steam games Exophase doesn't list
    for app, o in owned.items():
        if app in used_apps:
            continue
        sc = src["steam_ach"].get(app)
        achs, _ = merge_achievements(None, sc["achievements"] if sc else None, thresholds)
        earned = sum(1 for a in achs if a["earned"])
        row = {"key": f"steam-{app}", "title": o["name"], "service": "steam", "platforms": ["Steam"],
               "status": "complete" if achs and earned == len(achs) else "partial",
               "percent": round(100 * earned / len(achs), 2) if achs else 0, "earned": earned, "total": len(achs),
               "minutes": o["minutes"], "firstPlayed": (replay.get("firstPlayed") or {}).get(str(app)),
               "lastPlayed": o["lastPlayed"], "lastUnlock": _max(*[a["earnedAt"] for a in achs if a["earned"]]),
               "completed": None, "image": f"https://cdn.cloudflare.steamstatic.com/steam/apps/{app}/header.jpg",
               "awardsUrl": "", "listSource": "steam" if achs else None, "sources": ["Steam"], "appid": app,
               "playedDays": None, "_ach": achs,
               "_series": series_for((), app, None, [a["earnedAt"] for a in achs if a.get("earnedAt")])}
        notes["steamOnly"].append(o["name"])
        games.append(row)

    # ---- Nintendo Store titles Exophase doesn't list (3DS, Wii U, and some Switch titles)
    for k, grp in groups.items():
        if grp["matched"]:
            continue
        row = {"key": f"ns-{k[0].lower().replace(' ', '')}-{slug(grp['name'])}", "title": grp["name"], "service": "nintendo",
               "platforms": grp["platforms"], "status": "partial", "percent": 0, "earned": 0, "total": 0,
               "minutes": grp["minutes"], "firstPlayed": grp["firstPlayed"], "lastPlayed": grp["lastPlayed"],
               "lastUnlock": None, "completed": None, "image": grp["image"], "awardsUrl": "", "listSource": None,
               "sources": ["Nintendo"], "playedDays": grp["days"] or None,
               "datePrecision": "day" if k[0] in ("3DS", "Wii U") else None,
               "_ach": [], "_series": series_for((), None, k)}
        notes["nintendoStoreOnly"].append(f"{grp['name']} ({', '.join(grp['platforms'])})")
        games.append(row)

    return games, notes


# ----------------------------------------------------------------------------- monthly view
def monthly(series_list: list[dict], first_played: str | None, today: date) -> list:
    """Events from one or more games -> [[YYYY-MM, minutes or None (no data), flags]] from the first month to now."""
    by_month: dict[str, float] = defaultdict(float)
    sources: dict[str, set] = defaultdict(set)
    estimated: set[str] = set()
    cov_months: set[str] = set()
    for s in series_list:
        for when, mins, src, exact in s["events"]:
            m = _month(when)
            by_month[m] += mins
            sources[m].add(src)
            if not exact:
                estimated.add(m)
        for a, b in s["coverage"]:
            d = date.fromisoformat(a)
            end = min(date.fromisoformat(b), today)
            while d <= end:
                cov_months.add(d.strftime("%Y-%m"))
                d = (d.replace(day=1) + timedelta(days=32)).replace(day=1)
    data_months = sorted(m for m, v in by_month.items() if v > 0)
    if not data_months:
        return []
    start = data_months[0]
    if first_played and first_played[:7] < start and first_played[:7] in cov_months:
        start = first_played[:7]  # first played inside a covered period: show the quiet months too
    out = []
    y, m = map(int, start.split("-"))
    end = today.strftime("%Y-%m")
    while f"{y:04d}-{m:02d}" <= end:
        key = f"{y:04d}-{m:02d}"
        if key in by_month:
            out.append([key, round(by_month[key], 1), {"src": sorted(sources[key]), "est": key in estimated}])
        elif key in cov_months:
            out.append([key, 0, {}])
        else:
            out.append([key, None, {}])
        m += 1
        if m > 12:
            y, m = y + 1, 1
    return out


def recent(series_list: list[dict], today: date) -> dict:
    """Day-level play in the last 7/30 days. Only counts days that daily tracking actually covers: windows reaching
    back before the unbroken run of tracked days are marked partial ("since tracking began")."""
    days = [(w, m) for s in series_list for (w, m, src, ex) in s["events"] if len(w) == 10]
    covered: set[str] = set()
    for s in series_list:
        for a, b in s["coverage"]:
            if a.endswith("-01-01") and b.endswith("-12-14"):
                continue  # Steam Replay: monthly, not daily
            d, end = date.fromisoformat(a), min(date.fromisoformat(b), today)
            while d <= end:
                covered.add(d.isoformat())
                d += timedelta(days=1)
    if not covered:
        return {}
    ref = date.fromisoformat(max(covered))
    start = ref
    while (start - timedelta(days=1)).isoformat() in covered:
        start -= timedelta(days=1)

    def window(n):
        first = ref - timedelta(days=n - 1)
        partial = start > first
        lo = max(first, start).isoformat()
        sel = [(w, m) for w, m in days if lo <= w <= ref.isoformat()]
        return {"minutes": round(sum(m for _, m in sel), 1), "days": len({w for w, _ in sel}), "partial": partial}

    last = max(days) if days else None
    return {"since": start.isoformat(), "through": ref.isoformat(), "d7": window(7), "d30": window(30),
            "last": {"date": last[0], "minutes": round(sum(m for w, m in days if w == last[0]), 1)} if last else None}


def _event_day(when: str) -> str:
    """Monthly totals sit on the last day of their month (Steam Replay's December stops on the 14th)."""
    if len(when) == 10:
        return when
    y, m = map(int, when.split("-"))
    if m == 12:
        return f"{y}-12-14"
    return ((date(y, m, 1) + timedelta(days=32)).replace(day=1) - timedelta(days=1)).isoformat()


def _gaps(cov, start: str, today: date) -> list[list[str]]:
    """Stretches inside the chart (3+ days) that no source covers."""
    gaps, cursor = [], date.fromisoformat(start)
    for a, b in cov:
        a_d, b_d = date.fromisoformat(a), min(date.fromisoformat(b), today)
        if b_d < cursor:
            continue
        if a_d > cursor and (a_d - cursor).days >= 3:
            gaps.append([cursor.isoformat(), (a_d - timedelta(days=1)).isoformat()])
        cursor = max(cursor, b_d + timedelta(days=1))
    if cursor <= today and (today - cursor).days >= 2:
        gaps.append([cursor.isoformat(), today.isoformat()])
    return gaps


def _runs(days: list[str]) -> list[list[str]]:
    """Consecutive dates -> [first, last] runs."""
    runs = []
    for d in days:
        if runs and (date.fromisoformat(d) - date.fromisoformat(runs[-1][1])).days == 1:
            runs[-1][1] = d
        else:
            runs.append([d, d])
    return runs


def _drop_straight(points: list[list]) -> list[list]:
    """Leave out points that sit on a straight line between their neighbours (a steady daily rise needs two)."""
    out = points[:1]
    for i in range(1, len(points) - 1):
        (d0, v0), (d1, v1), (d2, v2) = out[-1], points[i], points[i + 1]
        t0, t1, t2 = (date.fromisoformat(x).toordinal() for x in (d0, d1, d2))
        s0, s1 = (v1 - v0) / (t1 - t0), (v2 - v1) / (t2 - t1)
        if abs(s0 - s1) > max(0.11, 0.01 * abs(s0)):  # beyond rounding
            out.append(points[i])
    return out + points[-1:] if len(points) > 1 else out


def _merge_spans(spans: list[list[str]]) -> list[list[str]]:
    """Overlapping or touching [from, to] stretches -> one each."""
    out = []
    for a, b in sorted(spans):
        if out and (date.fromisoformat(a) - date.fromisoformat(out[-1][1])).days <= 1:
            out[-1][1] = max(out[-1][1], b)
        else:
            out.append([a, b])
    return out


def _estimate_spans(gaps, first: str | None, last: str | None, unlocks) -> list[tuple[str, str, float]]:
    """Where untracked playtime most likely happened, as (from, to, share) within the uncovered stretches.

    Best evidence first: stretches with achievement unlocks, weighted by unlock days and rising up to the last unlock
    there (or the last play, if that's in the same stretch); then the stretch holding the first play; then the one holding the last play; otherwise every stretch up
    to the last play, by length."""
    if last:
        gaps = [[a, min(b, last)] for a, b in gaps if a <= last]
    if not gaps:
        return []
    days = sorted({u[:10] for u in unlocks if u})
    marked = []
    for a, b in gaps:
        inside = [d for d in days if a <= d <= b]
        if inside:  # up to the last unlock, or the last play if it's in this stretch
            marked.append((a, b if last and b == last else inside[-1], len(inside)))
    if marked:
        n = sum(w for *_, w in marked)
        return [(a, b, w / n) for a, b, w in marked]
    for anchor in (first, last):
        for a, b in gaps:
            if anchor and a <= anchor <= b:
                return [(a, b, 1.0)]
    lengths = [(date.fromisoformat(b) - date.fromisoformat(a)).days + 1 for a, b in gaps]
    return [(a, b, n / sum(lengths)) for (a, b), n in zip(gaps, lengths)]


def cumulative(series_list: list[dict], total, first_played: str | None, today: date,
               last_played: str | None = None, unlocks=()) -> dict | None:
    """Running total of playtime since tracking began.

    The line starts where tracking starts (Steam Replay: Jan 2022; Nintendo's per-game logs: ~Mar 2025; otherwise the
    first daily sync), or on the first-played date if that's later. Starting before the first play, its starting value
    is the current total minus everything tracked since then, i.e. the playtime you already had by that point.
    Starting on the first play, it starts at 0, and any playtime no source placed is drawn as an estimate rising
    across the uncovered stretches where you were most likely playing (see _estimate_spans). Stretches no source
    covers are returned as gaps."""
    cov = sorted((a, b) for s in series_list for a, b in s["coverage"])
    if not cov or not total:
        return None
    start = cov[0][0]
    fp = first_played[:10] if first_played else None
    if fp and fp > start:
        start = fp
    if start > today.isoformat():
        return None
    from_first = bool(fp) and start == fp
    gaps = _gaps(cov, start, today)
    # each event rises over its own period: a month across that month, a day across that day; flat in between
    by_end: dict[str, list] = {}

    def add(d, mins, ramp):
        e = by_end.setdefault(d, [0.0, ramp])
        e[0] += mins
        e[1] = min(e[1], ramp)

    for s in series_list:
        for when, mins, _src, _ex in s["events"]:
            d = _event_day(when)
            if not (start <= d <= today.isoformat()):
                continue
            add(d, mins, when + "-01" if len(when) == 7 else (date.fromisoformat(d) - timedelta(days=1)).isoformat())
    tracked = sum(v[0] for v in by_end.values())
    base = total - tracked
    estimated, spans = 0.0, []
    late = [(d, m) for s in series_list for d, m in s.get("estimates") or [] if start <= d <= today.isoformat()]
    late_total = sum(m for _, m in late)
    if late_total > 0 and base > 0.5:
        scale = min(1.0, base / late_total)  # never more than the total leaves unaccounted for
        for d, m in late:
            add(d, m * scale, (date.fromisoformat(d) - timedelta(days=1)).isoformat())
        estimated = late_total * scale
        base -= estimated
        spans = _runs(sorted({d for d, _ in late}))
    if from_first and base > 0.5:
        # you had nothing on the day you first played, so the untracked time happened in a stretch nothing covers
        placed = _estimate_spans(gaps, fp, last_played[:10] if last_played else None, list(unlocks) + [d for d, _ in late])
        if placed:
            for a, b, weight in placed:  # spread evenly over the stretch's days, on top of any daily estimates
                d0, d1 = date.fromisoformat(max(a, start)), date.fromisoformat(b)
                n = (d1 - d0).days + 1
                for i in range(n):
                    d = d0 + timedelta(days=i)
                    add(d.isoformat(), base * weight / n, (d - timedelta(days=1)).isoformat())
            estimated += base
            base = 0.0
            spans = _merge_spans(spans + [[a, b] for a, b, _ in placed])
        else:
            # no uncovered stretch while you were playing: the sources undercounted the play they measured,
            # so scale that play up (between the first and last play) rather than starting above 0
            lp = last_played[:10] if last_played else today.isoformat()
            window = [d for d, (m, ramp) in by_end.items() if ramp <= lp and m > 0]
            measured = sum(by_end[d][0] for d in window)
            if measured > 0:
                for d in window:
                    by_end[d][0] += base * by_end[d][0] / measured
                estimated += base
                base = 0.0
    run = max(base, 0)
    # play on the first day rises across that day, so the line begins the day before
    first_point = (date.fromisoformat(start) - timedelta(days=1)).isoformat() if start in by_end else start
    points = [[first_point, round(run, 1)]]
    for d in sorted(by_end):
        mins, ramp = by_end[d]
        ramp = max(ramp, points[-1][0])
        if ramp > points[-1][0]:
            points.append([ramp, round(run, 1)])
        run += mins
        if d == points[-1][0]:
            points[-1][1] = round(run, 1)
        else:
            points.append([d, round(run, 1)])
    if points[-1][0] < today.isoformat():
        points.append([today.isoformat(), round(max(run, total), 1)])
    points = _drop_straight(points)
    return {"start": start, "base": round(max(base, 0), 1), "tracked": round(tracked, 1), "total": total,
            "before": base > 0.5, "points": points, "gaps": gaps,
            "estimated": round(estimated, 1), "estimatedIn": spans if estimated else [],
            "clamped": base < 0}


def combine_lines(parts: list, series_list: list[dict], today: date) -> dict | None:
    """Several versions' running totals (from cumulative) -> one, by adding them up day by day.

    Each version keeps its own starting point, starting value and estimates; before its line starts, a version
    counts as what it started at (0 when that's its first play)."""
    parts = [p for p in parts if p]
    if not parts:
        return None
    if len(parts) == 1:
        return parts[0]

    def value(p, d):
        pts = p["points"]
        if d <= pts[0][0]:
            return pts[0][1]
        if d >= pts[-1][0]:
            return pts[-1][1]
        for (d0, v0), (d1, v1) in zip(pts, pts[1:]):
            if d0 <= d <= d1:
                t0, t1, t = (date.fromisoformat(x).toordinal() for x in (d0, d1, d))
                return v0 + (v1 - v0) * (t - t0) / (t1 - t0) if t1 > t0 else v1
        return pts[-1][1]

    dates = sorted({d for p in parts for d, _ in p["points"]})
    points = _drop_straight([[d, round(sum(value(p, d) for p in parts), 1)] for d in dates])
    start = min(p["start"] for p in parts)
    base = sum(value(p, start) for p in parts)  # a version starting later from its first play adds 0 here
    cov = sorted((a, b) for s in series_list for a, b in s["coverage"])
    estimated = sum(p.get("estimated") or 0 for p in parts)
    return {"start": start, "base": round(base, 1), "tracked": round(sum(p["tracked"] for p in parts), 1),
            "total": sum(p["total"] for p in parts), "before": base > 0.5, "points": points,
            "gaps": _gaps(cov, start, today) if cov else [],
            "estimated": round(estimated, 1),
            "estimatedIn": _merge_spans([s for p in parts for s in p.get("estimatedIn") or []]) if estimated else [],
            "clamped": any(p.get("clamped") for p in parts)}
