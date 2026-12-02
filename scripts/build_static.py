"""Génère data/network.json : données statiques nécessaires à la carte.

- Réseau TAC (bus Annemasse) : GTFS statique (zip sur S3, sans CORS, d'où ce
  pré-traitement) -> lignes, arrêts, tracés simplifiés, courses + horaires.
- Tram 17 (TPG) : arrêts côté Annemasse (transport.opendata.ch) + tracé des
  rails depuis OpenStreetMap (Overpass). Si Overpass ne répond pas, le tracé
  retombe sur le tracé précédent, sinon sur des segments droits entre arrêts.
- Trains (Léman Express, TER, TGV, RE CFF) : GTFS SNCF national filtré sur les
  courses qui desservent Annemasse, jours de circulation sur SNCF_DAYS jours,
  tracés gare à gare sur les voies OSM.

Usage :  python scripts/build_static.py
Uniquement la bibliothèque standard. À relancer régulièrement (GitHub Action
quotidienne) : les trip_id des flux temps réel doivent exister ici et les jours
de circulation SNCF ne sont calculés que pour SNCF_DAYS jours.
"""
from __future__ import annotations

import csv
import heapq
import io
import json
import math
import re
import sys
import time
import urllib.parse
import urllib.request
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "network.json"

TAC_GTFS_URL = "https://s3.eu-west-1.amazonaws.com/files.orchestra.ratpdev.com/networks/tp2a/exports/medias.zip"
UA = "carteDirect-build/1.0 (static data builder)"

# Arrêts du tram 17 couverts par la carte, de la frontière vers le terminus.
# Identifiants transport.opendata.ch (coordonnées récupérées à la génération).
TRAM_STOP_IDS = [
    "8593118",  # Thônex, Moillesulaz (frontière)
    "1400015",  # Gaillard, Libération
    "1400017",  # Gaillard, Millet
    "1400019",  # Ambilly, Croix-d'Ambilly
    "1400021",  # Annemasse, Parc Montessuit
    "1402658",  # Annemasse, Place Deffaugt
    "1402656",  # Annemasse, Barbusse
    "1402657",  # Annemasse, Perrier-Aubrac
]

# Trains : horaires SNCF (TER, Léman Express, TGV, trains CFF desservant la
# France). On ne garde que les courses qui desservent Annemasse.
SNCF_GTFS_URL = "https://eu.ftp.opendatasoft.com/sncf/plandata/Export_OpenData_SNCF_GTFS_NewTripId.zip"
ANNEMASSE_UIC = "87745497"
SNCF_DAYS = 14  # jours de circulation pré-calculés (l'Action tourne chaque jour)
# Zone de la carte pour les trains (lat_min, lon_min, lat_max, lon_max) :
# de Coppet à Bonneville / La Roche-sur-Foron, de Genève à Thonon.
SNCF_BBOX = (46.04, 6.0, 46.39, 6.52)

OVERPASS_ENDPOINTS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
]


def http_get(url: str, data: bytes | None = None, timeout: int = 90) -> bytes:
    req = urllib.request.Request(url, data=data, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def haversine(a, b) -> float:
    lat1, lon1, lat2, lon2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    return 2 * 6371000 * math.asin(math.sqrt(h))


def simplify(points: list, tol_m: float = 4.0) -> list:
    """Douglas-Peucker sur [lat, lon, ...] (approximation plane locale)."""
    if len(points) < 3:
        return points
    k = 111320 * math.cos(math.radians(points[0][0]))

    def xy(p):
        return (p[1] * k, p[0] * 110540)

    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        i, j = stack.pop()
        ax, ay = xy(points[i])
        bx, by = xy(points[j])
        dx, dy = bx - ax, by - ay
        L2 = dx * dx + dy * dy
        best, idx = -1.0, -1
        for m in range(i + 1, j):
            px, py = xy(points[m])
            if L2 == 0:
                d = math.hypot(px - ax, py - ay)
            else:
                t = max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / L2))
                d = math.hypot(px - (ax + t * dx), py - (ay + t * dy))
            if d > best:
                best, idx = d, m
        if best > tol_m:
            keep[idx] = True
            stack += [(i, idx), (idx, j)]
    return [p for p, k_ in zip(points, keep) if k_]


def hms_to_sec(s: str) -> int:
    h, m, sec = (int(x) for x in s.split(":"))
    return h * 3600 + m * 60 + sec


# ---------------------------------------------------------------- TAC (bus)
def build_tac() -> dict:
    print("Téléchargement GTFS TAC…")
    z = zipfile.ZipFile(io.BytesIO(http_get(TAC_GTFS_URL)))

    def rows(name):
        return csv.DictReader(io.TextIOWrapper(z.open(name), "utf-8-sig"))

    routes = {}
    for r in rows("routes.txt"):
        routes[r["route_id"]] = {
            "s": r["route_short_name"],
            "n": r["route_long_name"],
            "c": "#" + (r.get("route_color") or "666666"),
            "t": "#" + (r.get("route_text_color") or "FFFFFF"),
            "o": int(r.get("route_sort_order") or 999),
        }

    stops = {}
    for r in rows("stops.txt"):
        if r.get("location_type") not in (None, "", "0"):
            continue
        stops[r["stop_id"]] = [round(float(r["stop_lat"]), 6), round(float(r["stop_lon"]), 6), r["stop_name"]]

    trips = {}
    for r in rows("trips.txt"):
        trips[r["trip_id"]] = [r["route_id"], r["trip_headsign"], r["shape_id"], []]

    for r in rows("stop_times.txt"):
        t = trips.get(r["trip_id"])
        if t is None:
            continue
        dist = r.get("shape_dist_traveled") or ""
        t[3].append([
            int(r["stop_sequence"]),
            r["stop_id"],
            hms_to_sec(r["arrival_time"]),
            hms_to_sec(r["departure_time"]),
            round(float(dist) * 1000) if dist else None,  # km -> m
        ])
    for t in trips.values():
        t[3].sort(key=lambda x: x[0])

    raw_shapes: dict[str, list] = {}
    for r in rows("shapes.txt"):
        raw_shapes.setdefault(r["shape_id"], []).append((
            int(r["shape_pt_sequence"]),
            float(r["shape_pt_lat"]),
            float(r["shape_pt_lon"]),
            float(r["shape_dist_traveled"]) * 1000 if r.get("shape_dist_traveled") else None,
        ))
    shapes = {}
    for sid, pts in raw_shapes.items():
        pts.sort()
        out, acc, prev = [], 0.0, None
        for _, lat, lon, d in pts:
            if d is None:  # recalcul si la distance n'est pas fournie
                acc += haversine(prev, (lat, lon)) if prev else 0
                d = acc
            prev = (lat, lon)
            out.append([round(lat, 5), round(lon, 5), round(d)])
        shapes[sid] = simplify(out)

    # Remplit les distances d'arrêt manquantes par projection sur le tracé.
    for t in trips.values():
        shp = shapes.get(t[2])
        for st in t[3]:
            if st[4] is None and shp and st[1] in stops:
                lat, lon = stops[st[1]][:2]
                st[4] = min(shp, key=lambda p: (p[0] - lat) ** 2 + (p[1] - lon) ** 2)[2]

    # Garde uniquement ce qui est référencé.
    used_shapes = {t[2] for t in trips.values()}
    used_stops = {st[1] for t in trips.values() for st in t[3]}
    print(f"  {len(routes)} lignes, {len(used_stops)} arrêts, {len(trips)} courses, {len(used_shapes)} tracés")
    return {
        "routes": routes,
        "stops": {k: v for k, v in stops.items() if k in used_stops},
        "shapes": {k: v for k, v in shapes.items() if k in used_shapes},
        # trip -> [route, headsign, shape, [[seq, stop, arr, dep, dist_m], ...]]
        "trips": trips,
    }


# ---------------------------------------------------------------- Tram 17
def fetch_tram_stops() -> list[dict]:
    out = []
    for sid in TRAM_STOP_IDS:
        url = "https://transport.opendata.ch/v1/locations?" + urllib.parse.urlencode({"query": sid})
        data = json.loads(http_get(url))
        st = next((s for s in data.get("stations", []) if s.get("id") == sid), None)
        if st is None:
            # repli : on cherche l'arrêt via un tableau de départs
            sb = json.loads(http_get(f"https://transport.opendata.ch/v1/stationboard?id={sid}&limit=1"))
            st = sb["station"]
        c = st["coordinate"]  # attention : x = latitude, y = longitude
        out.append({"id": sid, "name": st["name"], "lat": c["x"], "lon": c["y"]})
        time.sleep(0.3)
    print(f"  {len(out)} arrêts tram 17")
    return out


def fetch_osm_ways(selector: str, bbox, label: str, server_timeout: int = 20, client_timeout: int = 25,
                   rounds: int = 2) -> list | None:
    """Tronçons OSM (avec géométrie) correspondant à `selector` dans la bbox.
    Overpass est souvent saturé : `rounds` tours sur 3 serveurs, puis abandon.
    Quand un tracé précédent existe, un seul tour suffit (repli sans perte)."""
    q = f'[out:json][timeout:{server_timeout}];way{selector}({bbox[0]},{bbox[1]},{bbox[2]},{bbox[3]});out geom;'
    body = urllib.parse.urlencode({"data": q}).encode()
    for attempt in range(rounds):
        if attempt:
            time.sleep(5)
        for ep in OVERPASS_ENDPOINTS:
            try:
                data = json.loads(http_get(ep, data=body, timeout=client_timeout))
                ways = [w for w in data.get("elements", []) if w.get("geometry")]
                if ways:
                    print(f"  OSM {label} : {len(ways)} tronçons via {ep}")
                    return ways
            except Exception as e:  # serveur saturé, timeout, JSON invalide…
                print(f"  Overpass {ep} : {type(e).__name__}")
    return None


def fetch_osm_tram_ways(bbox, rounds: int = 2) -> list | None:
    return fetch_osm_ways('["railway"="tram"]', bbox, "tram", rounds=rounds)


class RailGraph:
    """Graphe des voies OSM pour calculer des tracés réalistes entre arrêts."""

    def __init__(self, ways, link_m: float = 15.0):
        self.nodes: dict[tuple, int] = {}
        self.coords: list[tuple] = []
        self.adj: dict[int, list] = {}
        for w in ways:
            ids = [self._nid(p) for p in w["geometry"]]
            for a, b in zip(ids, ids[1:]):
                self._link(a, b)
        # Voie double : les deux voies ne sont reliées qu'aux aiguillages, ce
        # qui produit des détours absurdes. On relie les nœuds proches pour
        # autoriser le "saut" d'une voie à l'autre.
        self.cell = 0.0002
        self.grid: dict[tuple, list] = {}
        for i, (lat, lon) in enumerate(self.coords):
            self.grid.setdefault((int(lat / self.cell), int(lon / self.cell)), []).append(i)
        for i, (lat, lon) in enumerate(self.coords):
            gx, gy = int(lat / self.cell), int(lon / self.cell)
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    for j in self.grid.get((gx + dx, gy + dy), []):
                        if j > i and haversine(self.coords[i], self.coords[j]) < link_m:
                            self._link(i, j)

    def _nid(self, p):
        key = (round(p["lat"], 7), round(p["lon"], 7))
        if key not in self.nodes:
            self.nodes[key] = len(self.coords)
            self.coords.append(key)
        return self.nodes[key]

    def _link(self, a, b):
        d = haversine(self.coords[a], self.coords[b])
        self.adj.setdefault(a, []).append((b, d))
        self.adj.setdefault(b, []).append((a, d))

    def nearest(self, lat, lon, max_m: float):
        """Nœud le plus proche à moins de max_m mètres (recherche par grille)."""
        r = int(max_m / 20) + 1  # cellule ≈ 22 m en latitude
        gx, gy = int(lat / self.cell), int(lon / self.cell)
        best, best_d = None, max_m
        for dx in range(-r, r + 1):
            for dy in range(-r, r + 1):
                for i in self.grid.get((gx + dx, gy + dy), []):
                    d = haversine((lat, lon), self.coords[i])
                    if d < best_d:
                        best, best_d = i, d
        return best

    def path(self, a: int, b: int, max_ratio: float, slack_m: float):
        """Plus court chemin a -> b, ou None si absent ou détour absurde."""
        straight = haversine(self.coords[a], self.coords[b])
        limit = max_ratio * straight + slack_m
        dist, prev, pq = {a: 0.0}, {}, [(0.0, a)]
        while pq:
            d, u = heapq.heappop(pq)
            if u == b:
                break
            if d > dist.get(u, 1e18) or d > limit:
                continue
            for v, w in self.adj.get(u, []):
                nd = d + w
                if nd < dist.get(v, 1e18):
                    dist[v], prev[v] = nd, u
                    heapq.heappush(pq, (nd, v))
        if b not in dist or dist[b] > limit:
            return None
        out, u = [b], b
        while u != a:
            u = prev[u]
            out.append(u)
        return [list(self.coords[i]) for i in reversed(out)]


def route_on_rails(ways, stops) -> list | None:
    """Tracé continu sur les rails du tram passant par les arrêts, dans l'ordre."""
    g = RailGraph(ways)
    snap = []
    for s in stops:
        n = g.nearest(s["lat"], s["lon"], 80)
        if n is None:
            print(f"  arrêt {s['name']} trop loin des rails OSM")
            return None
        snap.append(n)
    line = [list(g.coords[snap[0]])]
    for a, b in zip(snap, snap[1:]):
        p = g.path(a, b, 1.6, 150)
        if p is None:
            print("  chemin OSM absent ou incohérent entre deux arrêts")
            return None
        line += p[1:]
    return line


def project_on_line(poly, lat, lon) -> float:
    """Distance curviligne (m) du point de la polyligne le plus proche."""
    k = 111320 * math.cos(math.radians(lat))
    best, best_d = 1e18, 0.0
    for a, b in zip(poly, poly[1:]):
        ax, ay = a[1] * k, a[0] * 110540
        bx, by = b[1] * k, b[0] * 110540
        px, py = lon * k, lat * 110540
        dx, dy = bx - ax, by - ay
        L2 = dx * dx + dy * dy or 1e-9
        t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / L2))
        d2 = (px - ax - t * dx) ** 2 + (py - ay - t * dy) ** 2
        if d2 < best:
            best, best_d = d2, a[2] + t * (b[2] - a[2])
    return best_d


def load_previous() -> dict | None:
    try:
        return json.loads(OUT.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def build_tram(previous: dict | None) -> dict:
    print("Tram 17…")
    stops = fetch_tram_stops()
    lats = [s["lat"] for s in stops]
    lons = [s["lon"] for s in stops]
    bbox = (min(lats) - 0.004, min(lons) - 0.004, max(lats) + 0.004, max(lons) + 0.004)
    line = None
    prev_ok = ((previous or {}).get("tram") or {}).get("lineSource") == "osm"
    ways = fetch_osm_tram_ways(bbox, rounds=1 if prev_ok else 2)
    if ways:
        line = route_on_rails(ways, stops)
    source = "osm"
    if not line:
        # Overpass est souvent saturé : on préfère garder le tracé OSM de la
        # génération précédente plutôt que de le dégrader en segments droits.
        prev = (previous or {}).get("tram") or {}
        if prev.get("lineSource") == "osm" and [s["id"] for s in prev.get("stops", [])] == TRAM_STOP_IDS:
            print("  -> Overpass indisponible : tracé précédent conservé")
            for s in stops:
                s["d"] = round(project_on_line(prev["line"], s["lat"], s["lon"]))
            return {"stops": stops, "line": prev["line"], "lineSource": "osm"}
        print("  -> repli : segments droits entre arrêts")
        line = [[s["lat"], s["lon"]] for s in stops]
        source = "straight"
    line = simplify(line, 2.0)

    # distance cumulée le long du tracé + position de chaque arrêt
    cum = [0.0]
    for a, b in zip(line, line[1:]):
        cum.append(cum[-1] + haversine(a, b))
    poly = [[round(p[0], 6), round(p[1], 6), round(d)] for p, d in zip(line, cum)]
    for s in stops:
        s["d"] = round(project_on_line(poly, s["lat"], s["lon"]))
    return {"stops": stops, "line": poly, "lineSource": source}


# ---------------------------------------------------------------- Trains SNCF
def uic_of(stop_id: str) -> str | None:
    """'StopPoint:OCETrain TER-87745497' -> '87745497' (code UIC de la gare)."""
    tail = stop_id.rsplit("-", 1)[-1]
    tail = tail.rsplit("OCE", 1)[-1]
    return tail if tail.isdigit() and len(tail) == 8 else None


SMALL_WORDS = {"les", "le", "la", "en", "sur", "de", "du", "des", "et", "sous", "lès", "aux", "au"}


def nice_name(name: str) -> str:
    """'ST-GERVAIS-LES-BAINS-LE FAYET' -> 'St-Gervais-les-Bains-le Fayet'."""
    out = []
    for i, w in enumerate(re.split(r"([-\s'])", name.strip())):
        lw = w.lower()
        out.append(lw if (i and lw in SMALL_WORDS) else w[:1].upper() + w[1:].lower())
    return "".join(out)


def stop_mode(stop_id: str) -> str:
    if "Car TER" in stop_id or "Autocar" in stop_id:
        return "car"
    if "TGV" in stop_id:
        return "tgv"
    return "train"


def build_sncf(previous: dict | None) -> dict:
    print("Trains SNCF…")
    z = zipfile.ZipFile(io.BytesIO(http_get(SNCF_GTFS_URL, timeout=120)))

    def rows(name):
        return csv.DictReader(io.TextIOWrapper(z.open(name), "utf-8-sig"))

    stops_all = {}
    for r in rows("stops.txt"):
        stops_all[r["stop_id"]] = (float(r["stop_lat"]), float(r["stop_lon"]), r["stop_name"])

    # 1) courses qui desservent Annemasse, avec tous leurs arrêts
    by_trip: dict[str, list] = {}
    for r in rows("stop_times.txt"):
        by_trip.setdefault(r["trip_id"], []).append(r)
    trips_ann = {t: sts for t, sts in by_trip.items() if any(uic_of(s["stop_id"]) == ANNEMASSE_UIC for s in sts)}
    del by_trip

    trips_meta = {r["trip_id"]: r for r in rows("trips.txt") if r["trip_id"] in trips_ann}
    routes = {}
    for r in rows("routes.txt"):
        routes[r["route_id"]] = r

    # 2) jours de circulation, sur une fenêtre glissante (veille -> J+N)
    today = datetime.now(timezone.utc).date()
    base = today - timedelta(days=1)
    window = {(base + timedelta(days=i)).strftime("%Y%m%d"): i for i in range(SNCF_DAYS + 1)}
    services: dict[str, list] = {}
    for r in rows("calendar_dates.txt"):
        if r["exception_type"] == "1" and r["date"] in window:
            services.setdefault(r["service_id"], []).append(window[r["date"]])

    out_trips, used_routes, used_stops = {}, set(), {}
    for tid, sts in trips_ann.items():
        meta = trips_meta.get(tid)
        if not meta:
            continue
        days = sorted(services.get(meta["service_id"], []))
        if not days:
            continue  # ne circule pas dans la fenêtre
        sts.sort(key=lambda s: int(s["stop_sequence"]))
        mode = stop_mode(sts[0]["stop_id"])
        first_name = stops_all.get(sts[0]["stop_id"], (0, 0, "?"))[2]
        last_name = stops_all.get(sts[-1]["stop_id"], (0, 0, "?"))[2]
        # arrêts dans la zone de la carte (+ Annemasse toujours conservée)
        kept = []
        for s in sts:
            uic = uic_of(s["stop_id"])
            if not uic or s["stop_id"] not in stops_all:
                continue
            lat, lon, name = stops_all[s["stop_id"]]
            inside = SNCF_BBOX[0] <= lat <= SNCF_BBOX[2] and SNCF_BBOX[1] <= lon <= SNCF_BBOX[3]
            if inside or uic == ANNEMASSE_UIC:
                kept.append([uic, hms_to_sec(s["arrival_time"]), hms_to_sec(s["departure_time"])])
                used_stops[uic] = [round(lat, 6), round(lon, 6), nice_name(name)]
        if not kept:
            continue
        used_routes.add(meta["route_id"])
        # trip -> [route, mode, origine, terminus, [[uic, arr, dep], ...], [jours]]
        out_trips[tid] = [meta["route_id"], mode, nice_name(first_name), nice_name(last_name), kept, days]

    out_routes = {}
    for rid in used_routes:
        r = routes[rid]
        out_routes[rid] = {
            "s": r["route_short_name"],
            "n": r["route_long_name"],
            "c": "#" + (r.get("route_color") or "6c6f76"),
            "t": "#" + (r.get("route_text_color") or "FFFFFF"),
        }
    print(f"  {len(out_trips)} courses via Annemasse ({SNCF_DAYS + 1} jours), {len(out_routes)} lignes, {len(used_stops)} gares")

    segs = build_rail_segments(out_trips, used_stops, previous)
    return {
        "base": base.strftime("%Y%m%d"),
        "annemasse": ANNEMASSE_UIC,
        "routes": out_routes,
        "stops": used_stops,
        "trips": out_trips,
        "segs": segs,
    }


def build_rail_segments(trips, stops, previous) -> dict:
    """Tracé sur les voies OSM entre chaque paire de gares consécutives.
    Clé "uicA|uicB" (ordre croissant) -> [[lat, lon, distCumulée], ...].
    Repli : tracé de la génération précédente, sinon segment droit."""
    pairs = set()
    for t in trips.values():
        if t[1] == "car":
            continue
        for a, b in zip(t[4], t[4][1:]):
            if a[0] != b[0]:
                pairs.add(tuple(sorted((a[0], b[0]))))
    prev_segs = ((previous or {}).get("sncf") or {}).get("segs") or {}

    have_all = all(len(prev_segs.get(f"{a}|{b}") or []) >= 2 for a, b in pairs)
    ways = fetch_osm_ways('["railway"="rail"]["service"!~"."]', SNCF_BBOX, "voies ferrées",
                          server_timeout=60, client_timeout=70, rounds=1 if have_all else 2)
    g = RailGraph(ways, link_m=12) if ways else None
    segs, n_osm, n_prev, n_straight = {}, 0, 0, 0
    for a, b in sorted(pairs):
        key = f"{a}|{b}"
        line = None
        if g:
            na = g.nearest(stops[a][0], stops[a][1], 400)
            nb = g.nearest(stops[b][0], stops[b][1], 400)
            if na is not None and nb is not None:
                line = g.path(na, nb, 1.8, 800)
                if line:
                    # raccorde le tracé aux coordonnées exactes des gares
                    line = [stops[a][:2]] + line + [stops[b][:2]]
        if line:
            n_osm += 1
        elif len(prev_segs.get(key) or []) > 2:  # tracé OSM d'une génération précédente
            segs[key] = prev_segs[key]
            n_prev += 1
            continue
        else:
            line = [stops[a][:2], stops[b][:2]]
            n_straight += 1
        line = simplify([list(p) for p in line], 8.0)
        cum, out = 0.0, []
        for i, p in enumerate(line):
            if i:
                cum += haversine(line[i - 1], p)
            out.append([round(p[0], 5), round(p[1], 5), round(cum)])
        segs[key] = out
    print(f"  tracés gare à gare : {n_osm} OSM, {n_prev} repris, {n_straight} en ligne droite")
    return segs


def main():
    previous = load_previous()
    net = {
        "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "tac": build_tac(),
        "tram": build_tram(previous),
        "sncf": build_sncf(previous),
    }
    # Contenu identique -> on garde l'ancienne date, pour ne pas créer de
    # commit vide à chaque exécution planifiée.
    if previous and {k: v for k, v in previous.items() if k != "generated"} == \
            json.loads(json.dumps({k: v for k, v in net.items() if k != "generated"})):
        print("Aucun changement.")
        return 0
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(net, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"OK -> {OUT} ({OUT.stat().st_size / 1024:.0f} Ko)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
