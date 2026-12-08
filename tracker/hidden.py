import json
from pathlib import Path

from .merges import norm

THRESHOLD = 150  # minutes: games played this long or more stay on the dashboard even if listed


class HiddenError(ValueError):
    pass


def load(path: Path) -> list:
    if not path.exists():
        return []
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except ValueError as e:
        raise HiddenError(f"hidden.json is not valid JSON: {e}") from e
    entries = doc.get("hidden") if isinstance(doc, dict) else None
    if not isinstance(entries, list) or not all(isinstance(x, (int, str)) and not isinstance(x, bool) for x in entries):
        raise HiddenError('hidden.json needs a "hidden" list of Steam app IDs, titles or keys')
    return entries


def resolve(entries: list, rows: list[dict], merged_keys: set, threshold: int | None = THRESHOLD) -> tuple[set, dict]:
    """-> (keys to leave off the dashboard, what happened to each entry for the build report).

    threshold: games with this many minutes or more stay; None leaves them off whatever their playtime."""
    by_app, by_key, by_title = {}, {}, {}
    for r in rows:
        if r.get("appid") is not None:
            by_app.setdefault(int(r["appid"]), []).append(r)
        by_key[r["key"]] = [r]
        by_title.setdefault(norm(r["title"]), []).append(r)
    hide, report = set(), {"hidden": [], "played": [], "merged": [], "mergedUnplayed": [], "unmatched": []}
    for e in entries:
        if isinstance(e, int):
            found = by_app.get(e, [])
        else:
            found = by_key.get(e) or by_title.get(norm(e), [])
        if not found:
            report["unmatched"].append(e)
        for r in found:
            if r["key"] in merged_keys:
                if not r.get("minutes") and not r.get("earned"):  # never played: no reason to keep it in the merge
                    hide.add(r["key"])
                    report["mergedUnplayed"].append(r["title"])
                else:
                    report["merged"].append(r["title"])
            elif threshold is not None and (r.get("minutes") or 0) >= threshold:
                report["played"].append(r["title"])
            else:
                hide.add(r["key"])
                report["hidden"].append(r["title"])
    return hide, report
