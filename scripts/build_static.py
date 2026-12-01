"""Génère data/network.json : données statiques nécessaires à la carte.

- Réseau TAC (bus Annemasse) : GTFS statique (zip sur S3, sans CORS, d'où ce
  pré-traitement) -> lignes, arrêts, tracés simplifiés, courses + horaires.
- Tram 17 (TPG) : arrêts côté Annemasse (transport.opendata.ch) + tracé des
  rails depuis OpenStreetMap (Overpass). Si Overpass ne répond pas, le tracé
  retombe sur des segments droits entre arrêts.

Usage :  python scripts/build_static.py
Uniquement la bibliothèque standard. À relancer quand le GTFS TAC change
(nouvelle période horaire) : les trip_id du flux temps réel doivent exister ici.
"""
from __future__ import annotations

import csv
import heapq
import io
import json
import math
import sys
import time
import urllib.parse
import urllib.request
import zipfile
from datetime import datetime, timezone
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


def fetch_osm_tram_ways(bbox) -> list | None:
    q = f'[out:json][timeout:20];way["railway"="tram"]({bbox[0]},{bbox[1]},{bbox[2]},{bbox[3]});out geom;'
    body = urllib.parse.urlencode({"data": q}).encode()
    for attempt in range(2):
        for ep in OVERPASS_ENDPOINTS:
            try:
                data = json.loads(http_get(ep, data=body, timeout=25))
                ways = [w for w in data.get("elements", []) if w.get("geometry")]
                if ways:
                    print(f"  OSM : {len(ways)} tronçons de rails via {ep}")
                    return ways
            except Exception as e:  # serveur saturé, timeout, JSON invalide…
                print(f"  Overpass {ep} : {type(e).__name__}")
        time.sleep(5)
    return None


def route_on_rails(ways, stops) -> list | None:
    """Plus court chemin sur le graphe des rails entre arrêts consécutifs."""
    nodes: dict[tuple, int] = {}
    coords: list[tuple] = []
    adj: dict[int, list] = {}

    def nid(p):
        key = (round(p["lat"], 7), round(p["lon"], 7))
        if key not in nodes:
            nodes[key] = len(coords)
            coords.append(key)
        return nodes[key]

    for w in ways:
        ids = [nid(p) for p in w["geometry"]]
        for a, b in zip(ids, ids[1:]):
            d = haversine(coords[a], coords[b])
            adj.setdefault(a, []).append((b, d))
            adj.setdefault(b, []).append((a, d))

    # Voie double : les deux rails ne sont reliés qu'aux aiguillages, ce qui
    # produit des détours absurdes. On relie les nœuds proches (< 15 m) pour
    # autoriser le "saut" d'une voie à l'autre.
    cell = 0.0002
    grid: dict[tuple, list] = {}
    for i, (lat, lon) in enumerate(coords):
        grid.setdefault((int(lat / cell), int(lon / cell)), []).append(i)
    for i, (lat, lon) in enumerate(coords):
        gx, gy = int(lat / cell), int(lon / cell)
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for j in grid.get((gx + dx, gy + dy), []):
                    if j > i:
                        d = haversine(coords[i], coords[j])
                        if d < 15:
                            adj.setdefault(i, []).append((j, d))
                            adj.setdefault(j, []).append((i, d))

    def nearest(lat, lon):
        return min(range(len(coords)), key=lambda i: (coords[i][0] - lat) ** 2 + (coords[i][1] - lon) ** 2)

    snap = [nearest(s["lat"], s["lon"]) for s in stops]
    for s, n in zip(stops, snap):
        if haversine((s["lat"], s["lon"]), coords[n]) > 80:
            print(f"  arrêt {s['name']} trop loin des rails OSM")
            return None

    line = [coords[snap[0]]]
    for a, b in zip(snap, snap[1:]):
        dist = {a: 0.0}
        prev = {}
        pq = [(0.0, a)]
        while pq:
            d, u = heapq.heappop(pq)
            if u == b:
                break
            if d > dist.get(u, 1e18):
                continue
            for v, w in adj.get(u, []):
                nd = d + w
                if nd < dist.get(v, 1e18):
                    dist[v], prev[v] = nd, u
                    heapq.heappush(pq, (nd, v))
        if b not in dist:
            print("  rails non connexes entre deux arrêts")
            return None
        straight = haversine(coords[a], coords[b])
        if dist[b] > 1.6 * straight + 150:  # détour absurde -> graphe incomplet
            print("  chemin OSM incohérent")
            return None
        path, u = [], b
        while u != a:
            path.append(u)
            u = prev[u]
        line += [coords[i] for i in reversed(path)]
    return [list(p) for p in line]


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
    ways = fetch_osm_tram_ways(bbox)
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


def main():
    previous = load_previous()
    net = {
        "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "tac": build_tac(),
        "tram": build_tram(previous),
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
