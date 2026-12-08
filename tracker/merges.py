from __future__ import annotations

import json
import re
from pathlib import Path

FULL_LISTS = ("page", "import")

# edition words stripped from the end of a title to find its base game
_SUFFIX = re.compile(
    r"(?:\s*[-:–—]\s*|\s+)\(?(?:"
    r"enhanced(?: edition)?|legacy|special edition|remaster(?:ed)?(?: edition)?|hd remaster(?:ed)?|definitive edition|"
    r"anniversary edition|legendary edition|game of the year(?: edition)?|goty(?: edition)?|complete edition|"
    r"director'?s cut|redux|hd|deluxe edition|ultimate edition|gold edition|royal edition|final cut|"
    r"nintendo switch 2 edition|switch 2 edition|\d{4}"
    r")\)?\s*$", re.I)


def norm(title: str) -> str:
    t = (title or "").casefold()
    t = re.sub(r"[™®©]", "", t)
    t = re.sub(r"[’‘`´]", "'", t)
    t = re.sub(r"[‐‑‒–—―]", "-", t)
    return re.sub(r"\s+", " ", t).strip()


def base_title(title: str) -> str:
    """'The Elder Scrolls V: Skyrim Special Edition' -> 'The Elder Scrolls V: Skyrim'."""
    t = re.sub(r"[™®©]", "", title or "").strip()
    while True:
        new = _SUFFIX.sub("", t).strip()
        if new == t or not new:
            return t
        t = new


def slug(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", norm(s)).strip("-")[:60] or "game"


def _newness(g: dict):
    """Exophase adds records in release order, so a higher Exophase game id is a newer version. Records from other
    sources (Steam-only, Nintendo Store) have no Exophase id and fall back to when you first played them."""
    return (1 if g.get("gameId") else 0, g.get("gameId") or 0, g.get("firstPlayed") or "")


class MergeError(Exception):
    pass


def load(path: Path) -> list[dict]:
    if not path.exists():
        return []
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except ValueError as e:
        raise MergeError(f"merges.json is not valid JSON: {e}") from e
    merges = doc.get("merges") if isinstance(doc, dict) else None
    if not isinstance(merges, list):
        raise MergeError('merges.json needs a "merges" list')
    for i, m in enumerate(merges, 1):
        if not isinstance(m, dict) or not isinstance(m.get("games"), list) or not all(isinstance(x, str) for x in m["games"]):
            raise MergeError(f'merge #{i} needs a "games" list of titles or keys')
    return merges


def resolve(merges: list[dict], games: list[dict]) -> tuple[list[dict], list[str]]:
    """-> (groups, notes). Each group: {key, title, versions (newest first), artwork}."""
    by_key = {g["key"]: g for g in games}
    by_title: dict[str, list[dict]] = {}
    for g in games:
        by_title.setdefault(norm(g["title"]), []).append(g)
    used: dict[str, str] = {}
    groups, notes = [], []
    for i, m in enumerate(merges, 1):
        label = m.get("title") or (m["games"][0] if m["games"] else f"#{i}")
        found: list[dict] = []
        for ref in m["games"]:
            hits = [by_key[ref]] if ref in by_key else by_title.get(norm(ref), [])
            if not hits:
                notes.append(f"“{label}”: “{ref}” isn't in your games yet (ignored until it appears)")
            for g in hits:
                if g["key"] in used and used[g["key"]] != label:
                    raise MergeError(f"“{g['title']}” is in two merges (“{used[g['key']]}” and “{label}”)")
                if g not in found:
                    found.append(g)
                    used[g["key"]] = label
        if len(found) < 2:
            if found:
                notes.append(f"“{label}”: only one version found so far, shown as a normal game")
            continue
        versions = sorted(found, key=_newness, reverse=True)  # newest version first
        artwork = versions[0]
        if m.get("artwork"):
            pick = [g for g in found if g["key"] == m["artwork"] or norm(g["title"]) == norm(m["artwork"])]
            if pick:
                artwork = pick[0]
            else:
                notes.append(f"“{label}”: artwork “{m['artwork']}” isn't one of its versions, using the newest")
        title = m.get("title") or base_title(versions[0]["title"])
        groups.append({"key": f"merged-{slug(title)}", "title": title, "versions": versions, "artwork": artwork})
    keys = [g["key"] for g in groups]
    for k in {k for k in keys if keys.count(k) > 1}:
        raise MergeError(f"two merges are both called “{k[7:]}”; give them different titles")
    return groups, notes


def suggest(games: list[dict], merged_keys: set[str]) -> list[dict]:
    """Records whose titles differ only by an edition suffix, not merged yet."""
    by_base: dict[str, list[dict]] = {}
    for g in games:
        if g["key"] not in merged_keys:
            by_base.setdefault(norm(base_title(g["title"])), []).append(g)
    out = []
    for group in by_base.values():
        if len(group) > 1:
            versions = sorted(group, key=_newness, reverse=True)
            out.append({"title": base_title(versions[0]["title"]), "games": [g["title"] for g in versions]})
    return sorted(out, key=lambda s: s["title"].casefold())


def _name(a: dict) -> str:
    return re.sub(r"[^a-z0-9]+", "", norm(a.get("name") or ""))


def any_version(versions: list[dict]) -> dict | None:
    """'Earned in any version' view — only when every version with achievements has the same list (by name)."""
    lists = [v for v in versions if v["achievements"]]
    if len(lists) < 2 or any(v["listSource"] not in FULL_LISTS for v in lists):
        return None
    names = [sorted(_name(a) for a in v["achievements"]) for v in lists]
    if any(n != names[0] for n in names[1:]) or len(set(names[0])) != len(names[0]):
        return None
    merged = []
    for a in lists[0]["achievements"]:  # newest version's details (rarity, icon, order)
        same = [b for v in lists for b in v["achievements"] if _name(b) == _name(a)]
        dates = sorted(b["earnedAt"] for b in same if b.get("earned") and b.get("earnedAt"))
        earned = any(b.get("earned") for b in same)
        merged.append({**a, "earned": earned, "earnedAt": dates[0] if dates else None,
                       "earnedIn": [v["title"] for v in lists for b in v["achievements"]
                                    if _name(b) == _name(a) and b.get("earned")]})
    n = sum(a["earned"] for a in merged)
    return {"achievements": merged, "earned": n, "total": len(merged),
            "percent": round(100 * n / len(merged), 2) if merged else 0}


def merged_row(group: dict, lists: dict[str, tuple]) -> tuple[dict, dict]:
    """-> (summary row for the games list, per-game detail file)."""
    vs = group["versions"]
    detail_versions = []
    for g in vs:
        source, achs = lists.get(g["key"], (None, []))
        detail_versions.append({"key": g["key"], "title": g["title"], "service": g["service"], "platforms": g["platforms"],
                                "minutes": g["minutes"], "earned": g["earned"], "total": g["total"], "percent": g["percent"],
                                "lastPlayed": g["lastPlayed"], "listSource": source, "achievements": achs})
    anyv = any_version(detail_versions)
    with_sets = [g for g in vs if (g["total"] or 0) > 0]
    best = max(with_sets, key=lambda g: ((g["percent"] or 0), g["earned"])) if with_sets else None
    known = [g["minutes"] for g in vs if g["minutes"] is not None]
    complete = [g for g in vs if g["status"] == "complete"]

    def pick(field, fn):
        vals = [g[field] for g in vs if g.get(field)]
        return fn(vals) if vals else None

    # a version without a first-played date still shows play by its earliest known date (last play or first unlock)
    first = pick("firstPlayed", min)
    first_by = None
    for g, dv in zip(vs, detail_versions):
        if g.get("firstPlayed"):
            continue
        seen = [d for d in [g.get("lastPlayed")] + [a.get("earnedAt") for a in dv["achievements"] if a.get("earned")] if d]
        if seen and (not first or min(seen) < first):
            first_by = min([first_by] + seen) if first_by else min(seen)
    if first_by:
        first = None

    platforms = []
    for g in vs:
        for p in g["platforms"] or []:
            if p not in platforms:
                platforms.append(p)
    art = group["artwork"]
    row = {
        "key": group["key"], "title": group["title"], "merged": True,
        "service": art["service"], "services": sorted({g["service"] for g in vs}), "platforms": platforms,
        "status": "complete" if complete else (best or vs[0])["status"],
        "percent": best["percent"] if best else None,
        "earned": best["earned"] if best else 0, "total": best["total"] if best else 0,
        "anyEarned": anyv["earned"] if anyv else None, "anyTotal": anyv["total"] if anyv else None,
        "minutes": sum(known) if known else None,
        "playedDays": sum(g.get("playedDays") or 0 for g in vs) or None,
        "sources": sorted({s for g in vs for s in g.get("sources") or []}),
        "firstPlayed": first, "firstPlayedBy": first_by, "lastPlayed": pick("lastPlayed", max), "lastUnlock": pick("lastUnlock", max),
        "completed": min((g["completed"] for g in complete if g["completed"]), default=None),
        "image": art["image"], "awardsUrl": art["awardsUrl"], "listSource": "merged",
        "bestVersion": best["title"] if best else None,
        "versions": [{"key": v["key"], "title": v["title"], "service": v["service"], "minutes": v["minutes"],
                      "earned": v["earned"], "total": v["total"], "percent": v["percent"], "lastPlayed": v["lastPlayed"]}
                     for v in detail_versions],
    }
    detail = {"key": group["key"], "merged": True, "title": group["title"], "versions": detail_versions, "anyVersion": anyv}
    return row, detail
