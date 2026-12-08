"""Talking to Exophase: the public JSON API plus the achievement pages.

Exophase has no official API. These are the endpoints its own site uses:
  games list   GET {API}/player/{profile_player_id}/games?page=N&environment=&sort=1&showHidden=0
  earned list  GET {API}/player/{service_player_id}/game/{game_id}/earned
  full list    the game's achievements page on www.exophase.com (HTML; no JSON equivalent exists)
"""
from __future__ import annotations

import os
import re
import time
from datetime import datetime, timezone
from urllib.parse import urlsplit, urlunsplit

import requests
from bs4 import BeautifulSoup

API_BASE = os.environ.get("EXOPHASE_API_BASE", "https://api.exophase.com/public").rstrip("/")
# Lets tests point page fetches at a local mock server.
WEB_BASE = os.environ.get("EXOPHASE_WEB_BASE", "").rstrip("/")

HEADERS = {
    "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) "
                  "Chrome/142.0.0.0 Safari/537.36",
    "Accept": "application/json, text/html;q=0.9, */*;q=0.8",
    "Accept-Language": "en-GB,en;q=0.9",
    "Referer": "https://www.exophase.com/",
}

MAX_PAGES = 200  # 10,000 games — anything beyond this is a pagination bug


class ExophaseError(Exception):
    """A request failed in a way retrying won't fix."""


class BlockedError(ExophaseError):
    """Exophase (or Cloudflare in front of it) refused the request."""


class Client:
    def __init__(self, delay: float = 0.6, retries: int = 4, timeout: float = 25, session=None, log=print):
        self.delay = delay
        self.retries = retries
        self.timeout = timeout
        self.session = session or requests.Session()
        self.session.headers.update(HEADERS)
        self.requests_made = 0
        self.log = log
        self._last = 0.0

    def _get(self, url: str, kind: str = "json"):
        last_err: Exception | None = None
        for attempt in range(self.retries + 1):
            wait = self.delay - (time.monotonic() - self._last)
            if wait > 0:
                time.sleep(wait)
            self._last = time.monotonic()
            self.requests_made += 1
            try:
                resp = self.session.get(url, timeout=self.timeout)
            except requests.RequestException as e:
                last_err = e
            else:
                if resp.status_code == 429 or resp.status_code >= 500:
                    last_err = ExophaseError(f"HTTP {resp.status_code} for {url}")
                elif resp.status_code == 403 or _looks_like_challenge(resp):
                    raise BlockedError(f"Blocked (HTTP {resp.status_code}) for {url}")
                elif resp.status_code >= 400:
                    raise ExophaseError(f"HTTP {resp.status_code} for {url}")
                elif kind == "json":
                    try:
                        return resp.json()
                    except ValueError as e:
                        raise ExophaseError(f"Invalid JSON from {url}") from e
                else:
                    return resp.text
            if attempt < self.retries:
                time.sleep(min(60, 2 ** attempt * 2))
        raise ExophaseError(str(last_err))

    # ---------- API ----------
    def games(self, player_id: int | str) -> list[dict]:
        """Every game on the profile. Strict: any oddity raises rather than returning a partial list."""
        games: list[dict] = []
        seen: set[str] = set()
        for page in range(1, MAX_PAGES + 1):
            url = f"{API_BASE}/player/{player_id}/games?page={page}&environment=&sort=1&showHidden=0"
            data = self._get(url)
            if not isinstance(data, dict):
                raise ExophaseError(f"Unexpected games response on page {page}")
            batch = data.get("games") or []
            if data.get("success") is not True:
                if page > 1 and not batch:
                    break  # some servers answer success:false past the last page
                raise ExophaseError(f"Games API did not confirm success on page {page}")
            if not batch:
                break
            for g in batch:
                key = game_key(g)
                if key in seen:
                    raise ExophaseError(f"Game {key} repeated in pagination (page {page})")
                seen.add(key)
            games.extend(batch)
            self.log(f"  games page {page}: {len(games)} so far")
            if len(batch) < 50:
                break
        else:
            raise ExophaseError("Games pagination never ended")
        return games

    def earned(self, service_player_id, game_id) -> list[dict]:
        data = self._get(f"{API_BASE}/player/{service_player_id}/game/{game_id}/earned")
        if not isinstance(data, dict) or data.get("success") is False or not isinstance(data.get("list"), list):
            raise ExophaseError(f"No earned list for {service_player_id}:{game_id}")
        return data["list"]

    def awards_page(self, url: str) -> str:
        return self._get(_rebase(url), kind="html")


def _looks_like_challenge(resp) -> bool:
    if "text/html" not in resp.headers.get("Content-Type", ""):
        return False
    head = resp.text[:4000]
    if "cf-chl" in head or "<title>Just a moment" in head:
        return True
    return "challenge-platform" in head and "li class" not in resp.text


def _rebase(url: str) -> str:
    if not WEB_BASE:
        return url
    parts = urlsplit(url)
    base = urlsplit(WEB_BASE)
    return urlunsplit((base.scheme, base.netloc, base.path + parts.path, parts.query, ""))


# ---------- parsing / normalising ----------
def game_key(g: dict) -> str:
    """Stable id for a game record: service player id + game id (a game id alone repeats across services)."""
    return f"{g.get('master_playerid')}-{g.get('master_id')}"


def iso(ts) -> str | None:
    try:
        ts = int(ts or 0)
    except (TypeError, ValueError):
        return None
    if ts <= 0 or ts > time.time() + 86400 * 2:
        return None
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def normalise_game(g: dict) -> dict:
    meta = g.get("meta") or {}
    units = g.get("playtimeUnits")
    minutes = None
    if isinstance(units, dict):
        minutes = int(units.get("hours") or 0) * 60 + int(units.get("minutes") or 0)
    return {
        "key": game_key(g),
        "gameId": g.get("master_id"),
        "servicePlayerId": g.get("master_playerid"),
        "title": meta.get("title") or "",
        "service": meta.get("environment_slug") or "",
        "platforms": [p.get("name") for p in meta.get("platforms") or [] if isinstance(p, dict)],
        "status": g.get("status"),
        "percent": g.get("percent"),
        "earned": int(g.get("earned_awards") or 0),
        "total": g.get("total_awards"),
        "exp": g.get("earned_exp") or 0,
        "playtime": g.get("playtime"),
        "minutes": minutes,
        "firstPlayed": iso(g.get("firstplayed")),
        "lastPlayed": iso(g.get("lastplayed_utc") or g.get("lastplayed")),
        "lastUnlock": iso(g.get("lastunlock")),
        "completed": iso(g.get("completion_date_utc") or g.get("completion_date")),
        "awardsUrl": (meta.get("endpoint_awards") or "").split("#")[0],
        "image": g.get("resource_tile") or g.get("resource_standard") or "",
        "cover": g.get("resource_standard") or "",
    }


def _clean(s) -> str:
    return re.sub(r"\s+", " ", s or "").strip()


def parse_awards(html: str) -> list[dict]:
    """Every achievement on a game's achievements page, in page order, with its DLC group."""
    soup = BeautifulSoup(html, "html.parser")
    out = []
    for li in soup.select("li.award[data-master]"):
        ul = li.find_parent("ul")
        group = ""
        if ul is not None:
            for sib in ul.find_previous_siblings():
                if sib.name == "ul":
                    break
                if sib.name == "h3" and "dlc-add-on" in (sib.get("class") or []):
                    group = _clean(sib.get_text())
                    break
        a = li.select_one(".award-title a")
        title_el = li.select_one(".award-title")
        avg = li.select_one(".award-average span")
        avg_text = _clean(avg.get_text()) if avg else ""
        tip = (avg.get("data-tippy-content") or "") if avg else ""
        exp = re.search(r"\(([\d.,]+)\)", avg_text)
        tier = re.match(r"\s*([^(]+?)\s*\(", tip)
        img = li.select_one("img.award-image")
        classes = li.get("class") or []
        try:
            rarity = float(li["data-average"]) if li.get("data-average") not in (None, "") else None
        except ValueError:
            rarity = None
        out.append({
            "id": int(li["data-master"]),
            "order": int(li["data-award-id"]) if (li.get("data-award-id") or "").isdigit() else None,
            "name": _clean(a.get_text()) if a else _clean(title_el.get_text() if title_el else ""),
            "description": _clean(li.select_one(".award-description").get_text()) if li.select_one(".award-description") else "",
            "group": group,
            "hidden": "secret" in classes,
            "rarity": rarity,
            "tier": tier.group(1) if tier else "",
            "exp": float(exp.group(1).replace(",", "")) if exp else None,
            "points": int(li["data-points"]) if (li.get("data-points") or "").isdigit() else None,
            "type": li.get("data-type") or "",
            "url": a.get("href") if a else "",
            "icon": img.get("src") if img else "",
        })
    return out


def earned_only_list(earned: list[dict]) -> list[dict]:
    """Fallback when the achievements page can't be fetched: what the earned API alone tells us."""
    out = []
    for e in earned:
        icons = e.get("icons") or {}
        out.append({
            "id": int(e.get("masterAwardId") or e.get("awardid")),
            "order": None,
            "name": (e.get("slug") or "").replace("-", " ").strip().capitalize(),
            "description": "", "group": "", "hidden": False, "rarity": None, "tier": "", "exp": None,
            "points": None, "type": "",
            "url": "https://www.exophase.com" + e["endpoint"] if e.get("endpoint") else "",
            "icon": "https://m.exophase.com" + icons["s"] if icons.get("s") else "",
        })
    return out
