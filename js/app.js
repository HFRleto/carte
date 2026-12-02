// Annemasse en direct — 100 % navigateur, aucun serveur.
//  - Bus TAC : GTFS-RT (protobuf décodé ici) + data/network.json (GTFS statique pré-traité)
//  - Tram 17 : tableaux de départs transport.opendata.ch (positions interpolées)
//  - Léman Express : tableau de départs de la gare d'Annemasse
//  - Arve : Hub'eau temps réel
// Scripts classiques (pas de modules ES) :
// js/vendor/gtfs-rt.js expose window.GtfsRt.
(() => {
"use strict";
const { FeedMessage } = window.GtfsRt;

const URLS = {
  tacTrips: "https://proxy.transport.data.gouv.fr/resource/tac-annemasse-gtfs-rt-trip-update",
  tacAlerts: "https://proxy.transport.data.gouv.fr/resource/annemasse-tp2a-gtfs-rt-alerts",
  board: "https://transport.opendata.ch/v1/stationboard",
  sncfRt: "https://proxy.transport.data.gouv.fr/resource/sncf-gtfs-rt-trip-updates",
  hubeau: "https://hubeau.eaufrance.fr/api/v2/hydrometrie/observations_tr",
};
// Le flux SNCF change environ toutes les 90 s : 60 s suffit largement.
const REFRESH = { tac: 20_000, alerts: 120_000, tram: 60_000, sncf: 60_000, trainRuns: 30_000, arve: 600_000 };
// Station EDF d'Arthaz : débit (Q) et hauteur (H) à jour. La station DREAL
// voisine (V022000202) a un débit souvent interrompu.
const ARVE_STATION = "V022000201";
// Tableaux interrogés pour reconstituer les trajets du tram 17 côté Annemasse :
// Moillesulaz voit tous les trams vers Annemasse, Perrier-Aubrac et Parc Montessuit
// tous ceux qui repartent vers Genève (y compris les services partiels).
const TRAM_BOARDS = ["8593118", "1402657", "1400021"];
const TRAM_COLOR = getCss("--tram") || "#8a2be2";
const TRAIN_COLOR = getCss("--train") || "#c8102e";

const now = () => Date.now() / 1000;
function getCss(v) { return getComputedStyle(document.documentElement).getPropertyValue(v).trim(); }
const toNum = (x) => (x == null ? null : typeof x === "object" && x.toNumber ? x.toNumber() : Number(x));
const fmtTime = (t) => new Date(t * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris" });
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function delayClass(sec) {
  if (sec == null) return "d-ok";
  if (sec < -60) return "d-early";
  if (sec < 60) return "d-ok";
  if (sec < 180) return "d-1";
  if (sec < 300) return "d-3";
  return "d-5";
}
const delayColor = (sec) => getCss("--" + delayClass(sec));
function fmtDelay(sec) {
  if (sec == null) return "—";
  const m = Math.round(sec / 60);
  if (m === 0) return "à l'heure";
  return m > 0 ? `+${m} min` : `${m} min`;
}

// Minuit (heure de Paris) du jour contenant l'instant t (s epoch).
const parisFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit", timeZoneName: "longOffset",
});
function parisMidnight(t) {
  const p = Object.fromEntries(parisFmt.formatToParts(new Date(t * 1000)).map((x) => [x.type, x.value]));
  const m = /GMT([+-])(\d{2}):?(\d{2})?/.exec(p.timeZoneName);
  const off = m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 3600 + Number(m[3] || 0) * 60) : 0;
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)) / 1000 - off;
}
// "YYYY-MM-DD HH:MM" en heure suisse pour le paramètre datetime de transport.opendata.ch
const zurichFmt = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Zurich", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});
const zurichStamp = (t) => zurichFmt.format(new Date(t * 1000)).replace(",", "");

// fetch avec délai maximal : une requête qui ne répond pas est annulée au lieu
// de rester en attente indéfiniment (et de bloquer les rafraîchissements).
const FETCH_TIMEOUT_MS = 15_000;
async function fetchT(url, opts = {}) {
  const ctrl = new AbortController();
  // Le minuteur n'est pas annulé à la réception des en-têtes : il couvre aussi
  // la lecture du corps (json / arrayBuffer). Après coup, abort() est sans effet
  // et le minuteur disparaît tout seul au bout de 15 s.
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

// ------------------------------------------------------------------ géométrie
function pointAtDist(line, d) {
  // line : [[lat, lon, distCumulée], ...] ; recherche dichotomique
  if (!line?.length) return null;
  if (d <= line[0][2]) return [line[0][0], line[0][1]];
  const last = line[line.length - 1];
  if (d >= last[2]) return [last[0], last[1]];
  let lo = 0, hi = line.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (line[mid][2] <= d) lo = mid; else hi = mid;
  }
  const a = line[lo], b = line[hi];
  const f = b[2] === a[2] ? 0 : (d - a[2]) / (b[2] - a[2]);
  return [a[0] + f * (b[0] - a[0]), a[1] + f * (b[1] - a[1])];
}

// ------------------------------------------------------------------ état
const state = {
  net: null,
  hidden: new Set(), // routes masquées ("TRAM" pour le tram)
  bus: new Map(), // tripId -> {tl, route, headsign, shape, ...}
  tram: new Map(), // journeyId -> {to, pts:[{id, arr, dep}]}
  feeds: {}, // nom -> {ok, at}
  alerts: [],
  trainRt: new Map(), // tripId SNCF -> {startDate, canceled, stops: Map uic -> {arr, dep, skipped}}
  trainRtAt: null,
  trainRuns: [], // circulations proches de maintenant (recalculées, jamais accumulées)
};

// ------------------------------------------------------------------ carte
const dark = matchMedia("(prefers-color-scheme: dark)").matches;
// Rendu canvas avec une zone de clic élargie autour des arrêts : sans
// `tolerance`, seul le disque dessiné (4–6 px de rayon) réagit au clic.
// Plus large sur écran tactile, où le doigt est moins précis que la souris.
const coarsePointer = matchMedia("(pointer: coarse)").matches;
const canvasRenderer = L.canvas({ tolerance: coarsePointer ? 14 : 8 });
const map = L.map("map", { zoomControl: false, preferCanvas: true, renderer: canvasRenderer }).setView([46.1935, 6.236], 14);

// Retour visuel au survol : l'arrêt grossit, pour savoir qu'on est dessus.
function hoverGrow(layer, base, grown) {
  return layer
    .on("mouseover", () => layer.setRadius(grown))
    .on("mouseout", () => layer.setRadius(base));
}
L.control.zoom({ position: "topleft" }).addTo(map);
// Fonds de carte sans clé API (CARTO en exige une désormais).
// Esri Canvas : tuiles natives jusqu'au zoom 16, agrandies au-delà.
const esri = (name) => `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/${name}/MapServer/tile/{z}/{y}/{x}`;
const esriAttr = "Tiles &copy; Esri — Esri, HERE, Garmin, &copy; OpenStreetMap contributors";
const grey = (dk) => L.layerGroup([
  L.tileLayer(esri(dk ? "World_Dark_Gray_Base" : "World_Light_Gray_Base"), { maxNativeZoom: 16, maxZoom: 19, attribution: esriAttr }),
  L.tileLayer(esri(dk ? "World_Dark_Gray_Reference" : "World_Light_Gray_Reference"), { maxNativeZoom: 16, maxZoom: 19 }),
]);
const baseLayers = {
  [dark ? "Gris sombre (Esri)" : "Gris clair (Esri)"]: grey(dark),
  [dark ? "Gris clair (Esri)" : "Gris sombre (Esri)"]: grey(!dark),
  "Plan IGN": L.tileLayer(
    "https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&TILEMATRIXSET=PM&FORMAT=image/png&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}",
    { maxZoom: 19, attribution: "&copy; IGN — Géoplateforme" }),
  "OpenStreetMap": L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }),
};
Object.values(baseLayers)[0].addTo(map);
L.control.layers(baseLayers, null, { position: "topleft", collapsed: true }).addTo(map);

const layers = {
  lines: L.layerGroup().addTo(map),
  tramLine: L.layerGroup().addTo(map),
  stops: L.layerGroup(),
  tramStops: L.layerGroup().addTo(map),
  trainLine: L.layerGroup().addTo(map),
  trainStations: L.layerGroup().addTo(map),
  vehicles: L.layerGroup().addTo(map),
  arve: L.layerGroup().addTo(map),
};
const stopsMinZoom = 15;
map.on("zoomend", () => {
  if (map.getZoom() >= stopsMinZoom) layers.stops.addTo(map); else layers.stops.remove();
});

const markers = new Map(); // key -> marker
function vehIcon(label, bg, fg, ring, cls) {
  return L.divIcon({
    className: "",
    iconSize: cls.includes("train") ? [36, 22] : cls.includes("tram") ? [30, 22] : [26, 26],
    html: `<div class="veh ${cls}" style="background:${bg};color:${fg};border-color:${ring}">${esc(label)}</div>`,
  });
}
function upsertMarker(key, latlng, iconKey, makeIcon, popupFn) {
  let m = markers.get(key);
  if (!m) {
    m = L.marker(latlng, { icon: makeIcon(), keyboard: false, riseOnHover: true });
    m._iconKey = iconKey;
    m.bindPopup(() => popupFn(), { autoPanPadding: [40, 40] });
    m.addTo(layers.vehicles);
    markers.set(key, m);
  } else {
    m.setLatLng(latlng);
    if (m._iconKey !== iconKey) { m.setIcon(makeIcon()); m._iconKey = iconKey; }
    m._popupFn = popupFn;
    if (m.isPopupOpen()) m.setPopupContent(popupFn());
  }
  m._seen = true;
}

// ------------------------------------------------------------------ statique
async function loadStatic() {
  const net = await (await fetch("data/network.json")).json();
  state.net = net;
  const { routes, shapes, trips, stops } = net.tac;

  // Tracés : pour chaque ligne, le(s) tracé(s) le(s) plus long(s) par sens.
  const byRoute = {};
  for (const [, t] of Object.entries(trips)) {
    const [rid, , sid] = t;
    (byRoute[rid] ??= new Set()).add(sid);
  }
  for (const [rid, sids] of Object.entries(byRoute)) {
    const r = routes[rid];
    for (const sid of sids) {
      const s = shapes[sid];
      if (!s) continue;
      L.polyline(s.map((p) => [p[0], p[1]]), { color: r.c, weight: 3, opacity: 0.45, interactive: false, rid })
        .addTo(layers.lines);
    }
  }

  // Arrêts TAC (visibles en zoom rapproché)
  for (const [id, [lat, lon, name]] of Object.entries(stops)) {
    hoverGrow(L.circleMarker([lat, lon], { radius: 5, color: "#555", weight: 1.5, fillColor: "#fff", fillOpacity: 1 }), 5, 8)
      .bindTooltip(name, { direction: "top", offset: [0, -5] })
      .bindPopup(() => busStopPopup(id, name))
      .addTo(layers.stops);
  }

  // Tram 17
  const tram = net.tram;
  L.polyline(tram.line.map((p) => [p[0], p[1]]), { color: TRAM_COLOR, weight: 5, opacity: 0.7, interactive: false })
    .addTo(layers.tramLine);
  for (const s of tram.stops) {
    hoverGrow(L.circleMarker([s.lat, s.lon], { radius: 6, color: TRAM_COLOR, weight: 3, fillColor: "#fff", fillOpacity: 1 }), 6, 9)
      .bindTooltip(s.name.replace(/^.*?, /, ""), { direction: "top", offset: [0, -6] })
      .bindPopup(() => tramStopPopup(s))
      .addTo(layers.tramStops);
  }

  // Trains : voies entre gares + gares (cliquables : prochains départs)
  const sncf = net.sncf;
  for (const seg of Object.values(sncf.segs)) {
    L.polyline(seg.map((p) => [p[0], p[1]]), { color: TRAIN_COLOR, weight: 3, opacity: 0.55, dashArray: "6 5", interactive: false })
      .addTo(layers.trainLine);
  }
  for (const [uic, [lat, lon, name]] of Object.entries(sncf.stops)) {
    const big = uic === sncf.annemasse;
    hoverGrow(L.circleMarker([lat, lon], { radius: big ? 8 : 5, color: TRAIN_COLOR, weight: 3, fillColor: "#fff", fillOpacity: 1 }), big ? 8 : 5, big ? 11 : 8)
      .bindTooltip(`🚆 ${name}`, { direction: "top", offset: [0, -6] })
      .bindPopup(() => stationPopup(uic))
      .addTo(layers.trainStations);
  }

  // Filtres de lignes
  const box = document.getElementById("line-filters");
  const ordered = Object.entries(routes).sort((a, b) => a[1].o - b[1].o);
  for (const [rid, r] of ordered) box.append(chip(rid, r.s, r.c, r.t));
  box.append(chip("TRAM", "Tram 17", TRAM_COLOR, "#fff"));
  box.append(chip("TRAIN", "Trains", TRAIN_COLOR, "#fff"));

  document.getElementById("static-info").textContent =
    ` Données statiques générées le ${new Date(net.generated).toLocaleDateString("fr-FR")}.`;
}

function chip(id, label, bg, fg) {
  const el = document.createElement("span");
  el.className = "chip";
  el.style.background = bg;
  el.style.color = fg;
  el.dataset.id = id;
  el.innerHTML = `${esc(label)}<span class="n"></span>`;
  el.title = "Afficher / masquer";
  el.onclick = () => {
    if (state.hidden.has(id)) state.hidden.delete(id); else state.hidden.add(id);
    el.classList.toggle("off", state.hidden.has(id));
    applyLineVisibility();
    render();
  };
  return el;
}
function applyLineVisibility() {
  layers.lines.eachLayer((l) => l.setStyle({ opacity: state.hidden.has(l.options.rid) ? 0 : 0.45 }));
  if (state.hidden.has("TRAM")) { layers.tramLine.remove(); layers.tramStops.remove(); }
  else { layers.tramLine.addTo(map); layers.tramStops.addTo(map); }
  if (state.hidden.has("TRAIN")) { layers.trainLine.remove(); layers.trainStations.remove(); }
  else { layers.trainLine.addTo(map); layers.trainStations.addTo(map); }
}

// ------------------------------------------------------------------ bus TAC
async function fetchPb(url) {
  const r = await fetchT(url, { cache: "no-store" });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return FeedMessage.decode(new Uint8Array(await r.arrayBuffer()));
}

async function refreshTac() {
  try {
    const feed = await fetchPb(URLS.tacTrips);
    const fresh = new Map();
    for (const e of feed.entity) {
      const tu = e.tripUpdate;
      if (!tu?.trip?.tripId) continue;
      const built = buildBusTimeline(tu);
      if (built) fresh.set(tu.trip.tripId, built);
    }
    state.bus = fresh;
    setFeed("bus", true, toNum(feed.header.timestamp));
  } catch (err) {
    console.warn("TAC", err);
    setFeed("bus", false);
  }
}

// Construit la chronologie estimée [ {i, arr, dep, dist, delay} ] d'une course.
function buildBusTimeline(tu) {
  const trip = state.net.tac.trips[tu.trip.tripId];
  if (!trip) return null; // GTFS statique périmé ?
  const [rid, headsign, shapeId, sts] = trip;

  // Associe chaque mise à jour à un index de l'horaire théorique.
  const upd = new Map();
  for (const u of tu.stopTimeUpdate || []) {
    let i = u.stopSequence != null ? sts.findIndex((s) => s[0] === u.stopSequence) : -1;
    if (i < 0 && u.stopId) i = sts.findIndex((s) => s[1] === u.stopId);
    if (i < 0 || u.scheduleRelationship === 1 /* SKIPPED */) continue;
    upd.set(i, {
      arr: toNum(u.arrival?.time) || null,
      dep: toNum(u.departure?.time) || null,
      arrDelay: u.arrival?.delay ?? null,
      depDelay: u.departure?.delay ?? null,
    });
  }
  if (!upd.size) return null;

  // Minuit du jour de service : celui qui rend le retard le plus plausible.
  const [i0, u0] = [...upd.entries()].sort((a, b) => a[0] - b[0])[0];
  const t0 = u0.arr ?? u0.dep;
  let midnight;
  if (t0) {
    const base = parisMidnight(now());
    midnight = [base - 86400, base, base + 86400]
      .map((m) => [m, Math.abs(t0 - (m + sts[i0][2]))])
      .sort((a, b) => a[1] - b[1])[0][0];
  } else {
    midnight = parisMidnight(now());
  }

  // Retard propagé : les arrêts sans mise à jour héritent du dernier retard connu
  // (convention GTFS-RT) ; ceux avant la première mise à jour prennent le premier.
  let delay = null;
  const firstDelay = (() => {
    const u = u0;
    if (u.arr) return u.arr - (midnight + sts[i0][2]);
    if (u.dep) return u.dep - (midnight + sts[i0][3]);
    return u.arrDelay ?? u.depDelay ?? 0;
  })();
  const tl = sts.map((s, i) => {
    const u = upd.get(i);
    let arr, dep;
    if (u) {
      const dA = u.arr ? u.arr - (midnight + s[2]) : u.arrDelay ?? u.depDelay ?? delay ?? firstDelay;
      const dD = u.dep ? u.dep - (midnight + s[3]) : u.depDelay ?? dA;
      arr = midnight + s[2] + dA;
      dep = midnight + s[3] + dD;
      delay = dD;
    } else {
      const d = delay ?? firstDelay;
      arr = midnight + s[2] + d;
      dep = midnight + s[3] + d;
    }
    if (dep < arr) dep = arr;
    return { i, stop: s[1], arr, dep, dist: s[4], delay: arr - (midnight + s[2]) };
  });
  // Les arrêts avant la première mise à jour sont déjà desservis : le bus est
  // entre l'arrêt i0-1 et i0. Sans ce garde-fou, un gros retard propagé vers
  // l'arrière ferait croire que le bus attend encore au terminus.
  if (i0 > 0) {
    let cap = Math.min(now(), tl[i0].arr);
    for (let k = i0 - 1; k >= 0; k--) {
      tl[k].dep = Math.min(tl[k].dep, cap);
      tl[k].arr = Math.min(tl[k].arr, tl[k].dep);
      cap = tl[k].arr;
    }
  }
  return { tripId: tu.trip.tripId, rid, headsign, shapeId, tl };
}

function busPosition(b, t) {
  const tl = b.tl;
  const first = tl[0], last = tl[tl.length - 1];
  if (t > last.arr + 30) return null; // terminé
  if (t < first.dep) {
    if (first.dep - t > 600) return null; // départ dans plus de 10 min : pas affiché
    return { dist: first.dist, next: first, waiting: true, delay: first.delay };
  }
  for (let k = 0; k < tl.length - 1; k++) {
    const a = tl[k], c = tl[k + 1];
    if (t <= a.dep) return { dist: a.dist, next: a, atStop: true, delay: a.delay };
    if (t < c.arr) {
      const f = (t - a.dep) / Math.max(1, c.arr - a.dep);
      return { dist: a.dist + f * (c.dist - a.dist), next: c, prev: a, delay: c.delay };
    }
  }
  return { dist: last.dist, next: last, atStop: true, delay: last.delay };
}

function busPopup(b) {
  const net = state.net.tac;
  const r = net.routes[b.rid];
  const t = now();
  const pos = busPosition(b, t);
  const nextStops = b.tl.filter((s) => s.arr >= t - 20).slice(0, 6);
  return `<div class="pop">
    <h3><span class="tag" style="background:${r.c};color:${r.t}">${esc(r.s)}</span> → ${esc(b.headsign)}</h3>
    <div>Retard : <b style="color:${delayColor(pos?.delay)}">${fmtDelay(pos?.delay)}</b>${pos?.waiting ? " · <span class='muted'>au terminus</span>" : ""}</div>
    <table>${nextStops.map((s) => `<tr><td>${esc(net.stops[s.stop]?.[2] ?? s.stop)}</td><td class="r">${fmtTime(s.arr)}</td></tr>`).join("")}</table>
    <div class="muted" style="margin-top:4px">Course ${esc(b.tripId)} · position estimée</div>
  </div>`;
}

function busStopPopup(stopId, name) {
  const net = state.net.tac;
  const t = now();
  const rows = [];
  for (const b of state.bus.values()) {
    for (const s of b.tl) if (s.stop === stopId && s.arr >= t - 30) rows.push({ b, s });
  }
  rows.sort((x, y) => x.s.arr - y.s.arr);
  const body = rows.length
    ? rows.slice(0, 8).map(({ b, s }) => {
      const r = net.routes[b.rid];
      const mins = Math.max(0, Math.round((s.arr - t) / 60));
      return `<tr><td><span class="tag" style="background:${r.c};color:${r.t}">${esc(r.s)}</span>${esc(b.headsign)}</td>
        <td class="r">${mins === 0 ? "à l'approche" : mins + " min"} <span style="color:${delayColor(s.delay)}">●</span></td></tr>`;
    }).join("")
    : `<tr><td class="muted">Aucun bus en circulation annoncé</td></tr>`;
  return `<div class="pop"><h3>🚏 ${esc(name)}</h3><table>${body}</table>
    <div class="muted" style="margin-top:4px">Seuls les bus déjà partis du terminus sont connus du flux.</div></div>`;
}

// ------------------------------------------------------------------ alertes
async function refreshAlerts() {
  try {
    const feed = await fetchPb(URLS.tacAlerts);
    const t = now();
    state.alerts = feed.entity.filter((e) => e.alert).map((e) => e.alert).filter((a) => {
      const ps = a.activePeriod || [];
      return !ps.length || ps.some((p) => (toNum(p.start) || 0) <= t && (!toNum(p.end) || toNum(p.end) >= t));
    });
    renderAlerts();
    setFeed("alertes", true);
  } catch (err) {
    console.warn("alerts", err);
    setFeed("alertes", false);
  }
}
function renderAlerts() {
  const routes = state.net.tac.routes;
  const tr = (ts) => ts?.translation?.find((x) => !x.language || x.language.startsWith("fr"))?.text ?? ts?.translation?.[0]?.text ?? "";
  const ul = document.getElementById("alerts");
  if (!state.alerts.length) { ul.innerHTML = `<li class="muted">Aucune perturbation signalée.</li>`; return; }
  ul.innerHTML = state.alerts.map((a) => {
    const rids = [...new Set((a.informedEntity || []).map((x) => x.routeId).filter(Boolean))];
    const tags = rids.map((rid) => routes[rid] ? `<span style="background:${routes[rid].c};color:${routes[rid].t}">${esc(routes[rid].s)}</span>` : "").join("");
    return `<li><span class="lines">${tags}</span><b>${esc(tr(a.headerText))}</b>${esc(tr(a.descriptionText))}</li>`;
  }).join("");
}

// ------------------------------------------------------------------ tram 17
// Historique des retards, en mémoire de la page uniquement. Toutes les
// structures sont bornées :
//  - au plus TRAM_HISTORY_MAX relevés par course (les plus anciens sont jetés) ;
//  - une course est supprimée 5 min après son dernier arrêt, ou si on ne l'a
//    plus vue depuis TRAM_FORGET_S (course supprimée, données incohérentes…) ;
//  - au plus TRAM_MAX_RECORDS courses en mémoire (les moins récentes partent).
const TRAM_HISTORY_MAX = 30;      // ≈ 30 min de relevés à 1/min
const TRAM_SAMPLE_MIN_GAP = 30;   // s : deux relevés plus proches sont fusionnés
const TRAM_STALE_S = 180;         // s sans mise à jour → retard « périmé »
const TRAM_FORGET_S = 45 * 60;    // s sans être vue → course oubliée
const TRAM_MAX_RECORDS = 60;
const STUCK_SAMPLES = 3;          // relevés consécutifs examinés
const STUCK_MIN_RISE = 120;       // s : hausse minimale du retard sur ces relevés

async function board(id, extra = {}) {
  const qs = new URLSearchParams({ id, limit: "12", ...extra });
  const r = await fetchT(`${URLS.board}?${qs}`);
  if (!r.ok) throw new Error(`${r.status} stationboard ${id}`);
  return (await r.json()).stationboard || [];
}

async function refreshTram() {
  const tramStops = new Set(state.net.tram.stops.map((s) => s.id));
  const since = zurichStamp(now() - 15 * 60); // remonte 15 min pour récupérer les trams déjà partis
  try {
    const boards = await Promise.all(TRAM_BOARDS.map((id) => board(id, { datetime: since, "transportations[]": "tram" })));
    const t = now();
    const seen = new Set();
    for (const j of boards.flat()) {
      if (j.number !== "17") continue;
      const key = j.trip?.id ?? `${j.name}-${j.stop.departureTimestamp}`;
      const rec = state.tram.get(key) ?? { key, to: j.to, pts: new Map(), history: [], lastSeen: t, frozenD: null, lastD: null };
      rec.to = j.to;
      for (const p of j.passList || []) {
        const id = p.station?.id;
        if (!tramStops.has(id)) continue; // borne pts à 8 entrées (arrêts de la section)
        const d = (p.delay ?? 0) * 60;
        const arr = (p.arrivalTimestamp ?? p.departureTimestamp) + d;
        const dep = (p.departureTimestamp ?? p.arrivalTimestamp) + d;
        if (!Number.isFinite(arr) || !Number.isFinite(dep)) continue;
        rec.pts.set(id, { id, arr, dep, delay: p.delay == null ? null : d, rt: p.delay != null });
      }
      if (!rec.pts.size) continue;
      rec.lastSeen = t;
      state.tram.set(key, rec);
      seen.add(key);
    }
    // Un relevé par course vue dans cette mise à jour (et une seule fois même
    // si elle apparaît sur plusieurs tableaux).
    for (const key of seen) recordTramSample(state.tram.get(key), t);
    pruneTram(t);
    setFeed("tram", true);
  } catch (err) {
    console.warn("tram", err);
    setFeed("tram", false);
  }
}

function recordTramSample(rec, t) {
  const pos = tramPosition(rec, t, { raw: true });
  if (!pos || pos.waiting) return; // pas encore parti ou déjà arrivé : rien à mesurer
  const sample = { t, delay: pos.delay, next: pos.next.id };
  const h = rec.history;
  const last = h[h.length - 1];
  if (last && t - last.t < TRAM_SAMPLE_MIN_GAP) h[h.length - 1] = sample; // rafraîchissement rapproché
  else h.push(sample);
  if (h.length > TRAM_HISTORY_MAX) h.splice(0, h.length - TRAM_HISTORY_MAX);
}

function pruneTram(t) {
  for (const [k, rec] of state.tram) {
    let lastT = -Infinity;
    for (const p of rec.pts.values()) if (p.arr > lastT) lastT = p.arr;
    if (lastT < t - 300 || t - rec.lastSeen > TRAM_FORGET_S) state.tram.delete(k);
  }
  if (state.tram.size > TRAM_MAX_RECORDS) {
    const oldest = [...state.tram.values()].sort((a, b) => a.lastSeen - b.lastSeen);
    for (const rec of oldest.slice(0, state.tram.size - TRAM_MAX_RECORDS)) state.tram.delete(rec.key);
  }
}

// État déduit de l'historique :
//  "stuck" : retard en hausse d'au moins 2 min sur les 3 derniers relevés, sans
//            changer de prochain arrêt → tram probablement bloqué ;
//  "stale" : plus de mise à jour depuis 3 min alors qu'il est censé rouler ;
//  "ok"    : sinon.
function tramStatus(rec, t) {
  const h = rec.history;
  if (h.length >= STUCK_SAMPLES) {
    const win = h.slice(-STUCK_SAMPLES);
    const sameStop = win.every((s) => s.next === win[0].next);
    const numeric = win.every((s) => s.delay != null);
    const rising = numeric && win.every((s, i) => i === 0 || s.delay >= win[i - 1].delay);
    if (sameStop && rising && win[win.length - 1].delay - win[0].delay >= STUCK_MIN_RISE) return "stuck";
  }
  if (t - rec.lastSeen > TRAM_STALE_S) return "stale";
  return "ok";
}

function tramPosition(rec, t, opts = {}) {
  if (!opts.raw && rec.frozenD != null) {
    // Tram supposé bloqué : on garde la dernière position affichée au lieu
    // de le faire avancer au ralenti (ou reculer à chaque mise à jour).
    const p = tramPositionRaw(rec, t);
    if (p) return { ...p, d: rec.frozenD, frozen: true };
  }
  return tramPositionRaw(rec, t);
}

function tramPositionRaw(rec, t) {
  const stopD = Object.fromEntries(state.net.tram.stops.map((s) => [s.id, s.d]));
  const pts = [...rec.pts.values()].sort((a, b) => a.arr - b.arr);
  if (pts.length < 2) return null;
  const first = pts[0], last = pts[pts.length - 1];
  if (t > last.arr + 20) return null;
  if (t < first.dep) {
    if (first.dep - t > 180) return null;
    return { d: stopD[first.id], next: first, waiting: true, delay: first.delay };
  }
  for (let k = 0; k < pts.length - 1; k++) {
    const a = pts[k], c = pts[k + 1];
    if (t <= a.dep) return { d: stopD[a.id], next: a, atStop: true, delay: a.delay };
    if (t < c.arr) {
      const f = (t - a.dep) / Math.max(1, c.arr - a.dep);
      return { d: stopD[a.id] + f * (stopD[c.id] - stopD[a.id]), next: c, delay: c.delay };
    }
  }
  return { d: stopD[last.id], next: last, atStop: true, delay: last.delay };
}

function tramPopup(rec) {
  const names = Object.fromEntries(state.net.tram.stops.map((s) => [s.id, s.name]));
  const t = now();
  const pos = tramPosition(rec, t);
  const rows = [...rec.pts.values()].sort((a, b) => a.arr - b.arr).filter((p) => p.arr >= t - 20);
  const status = tramStatus(rec, t);
  const age = Math.round(t - rec.lastSeen);
  const statusLine = status === "stuck"
    ? `<div class="warn">⏸ Retard en hausse sans progression : tram probablement à l'arrêt.</div>`
    : status === "stale"
      ? `<div class="muted">⚠ Retard non mis à jour depuis ${Math.round(age / 60)} min.</div>`
      : "";
  // Évolution : on n'affiche que les changements de retard (6 derniers).
  const changes = [];
  for (const s of rec.history) {
    if (!changes.length || changes[changes.length - 1].delay !== s.delay) changes.push(s);
  }
  const evo = changes.slice(-6).map((s) =>
    `<span style="color:${s.delay == null ? "inherit" : delayColor(s.delay)}">${fmtTime(s.t)} ${s.delay == null ? "?" : fmtDelay(s.delay)}</span>`).join(" → ");
  return `<div class="pop">
    <h3><span class="tag" style="background:${TRAM_COLOR};color:#fff">17</span> → ${esc(rec.to)}</h3>
    <div>Retard : <b style="color:${delayColor(pos?.delay)}">${pos?.delay == null ? "pas d'info temps réel" : fmtDelay(pos.delay)}</b>
      <span class="muted">· maj il y a ${age < 60 ? age + " s" : Math.round(age / 60) + " min"}</span></div>
    ${statusLine}
    ${changes.length > 1 ? `<div class="evo">Évolution : ${evo}</div>` : ""}
    <table>${rows.map((p) => `<tr><td>${esc(names[p.id])}</td><td class="r">${fmtTime(p.arr)}</td></tr>`).join("")}</table>
    <div class="muted" style="margin-top:4px">TPG · course ${esc(String(rec.key).replace(/^.*\.TA\./, "").replace(/\..*$/, ""))} · position estimée</div></div>`;
}

function tramStopPopup(stop) {
  const t = now();
  const rows = [];
  for (const rec of state.tram.values()) {
    const p = rec.pts.get(stop.id);
    if (p && p.dep >= t - 20) rows.push({ rec, p });
  }
  rows.sort((a, b) => a.p.dep - b.p.dep);
  const body = rows.length
    ? rows.slice(0, 8).map(({ rec, p }) => {
      const mins = Math.max(0, Math.round((p.dep - t) / 60));
      return `<tr><td>→ ${esc(rec.to.replace(/^.*?, /, ""))}</td><td class="r">${mins === 0 ? "à l'approche" : mins + " min"}${p.delay ? ` <span style="color:${delayColor(p.delay)}">${fmtDelay(p.delay)}</span>` : ""}</td></tr>`;
    }).join("")
    : `<tr><td class="muted">Pas de passage connu</td></tr>`;
  return `<div class="pop"><h3>🚋 ${esc(stop.name)}</h3><table>${body}</table></div>`;
}

// ------------------------------------------------------------------ trains (SNCF)
// Horaires : data/network.json (GTFS SNCF filtré sur les courses qui desservent
// Annemasse, jours de circulation pré-calculés). Temps réel : GTFS-RT SNCF
// national (~130 Ko compressé), dont on ne garde que les courses connues.
// Mémoire : la table temps réel est remplacée à chaque mise à jour, la liste
// des circulations est recalculée (jamais accumulée).
const TRAIN_WINDOW_BEFORE = 2 * 3600; // s : circulations retenues autour de maintenant
const TRAIN_WINDOW_AFTER = 4 * 3600;
const uicOf = (stopId) => (/(\d{8})$/.exec(stopId || "") || [])[1] ?? null;

function trainLabel(route, mode) {
  if (mode === "tgv") return "TGV";
  if (mode === "car") return "Car";
  return route?.s || "Train";
}
const isLex = (route) => /^L\d$/.test(route?.s || "");
const trainNumber = (tid) => (/^OCESN(\d+)/.exec(tid) || [])[1]?.replace(/^0+/, "") ?? "";

// Minuit (heure de Paris) de chaque jour de la fenêtre, mis en cache.
const dayMidnightCache = new Map();
function serviceDay(offset) {
  let v = dayMidnightCache.get(offset);
  if (!v) {
    const b = state.net.sncf.base;
    const utcNoon = Date.UTC(+b.slice(0, 4), +b.slice(4, 6) - 1, +b.slice(6, 8) + offset, 12);
    const d = new Date(utcNoon);
    const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
    v = { ymd, midnight: parisMidnight(utcNoon / 1000) };
    dayMidnightCache.set(offset, v);
  }
  return v;
}

async function refreshSncf() {
  try {
    const feed = await fetchPb(URLS.sncfRt);
    const trips = state.net.sncf.trips;
    const rt = new Map();
    for (const e of feed.entity) {
      const tu = e.tripUpdate;
      const tid = tu?.trip?.tripId;
      if (!tid || !trips[tid]) continue; // course qui ne passe pas par Annemasse
      const stops = new Map();
      for (const u of tu.stopTimeUpdate || []) {
        const uic = uicOf(u.stopId);
        if (!uic) continue;
        stops.set(uic, {
          arr: toNum(u.arrival?.time) || null,
          dep: toNum(u.departure?.time) || null,
          skipped: u.scheduleRelationship === 1,
        });
      }
      rt.set(tid, { startDate: tu.trip.startDate || null, canceled: tu.trip.scheduleRelationship === 3, stops });
    }
    state.trainRt = rt;
    state.trainRtAt = toNum(feed.header.timestamp) || now();
    rebuildTrainRuns();
    setFeed("trains", true);
  } catch (err) {
    console.warn("sncf", err);
    setFeed("trains", false);
    rebuildTrainRuns(); // les horaires théoriques restent affichés
  }
}

// Circulations (course × jour) proches de maintenant, avec leur chronologie
// estimée. Recalculé toutes les 30 s et à chaque mise à jour temps réel.
function rebuildTrainRuns() {
  const sncf = state.net.sncf;
  const t = now();
  const runs = [];
  for (const [tid, trip] of Object.entries(sncf.trips)) {
    const [, , , , sts, days] = trip;
    for (const off of days) {
      const { ymd, midnight } = serviceDay(off);
      const first = midnight + sts[0][1], last = midnight + sts[sts.length - 1][2];
      if (last < t - TRAIN_WINDOW_BEFORE || first > t + TRAIN_WINDOW_AFTER) continue;
      runs.push(buildTrainRun(tid, trip, ymd, midnight));
    }
  }
  state.trainRuns = runs;
}

function buildTrainRun(tid, trip, ymd, midnight) {
  const [rid, mode, origin, dest, sts] = trip;
  let rt = state.trainRt.get(tid);
  if (rt && rt.startDate && rt.startDate !== ymd) rt = null; // temps réel d'un autre jour
  // Retard propagé de proche en proche (arrêts sans mise à jour) ; avant la
  // première mise à jour on prend le premier retard connu.
  let firstDelay = null;
  if (rt) {
    for (const s of sts) {
      const u = rt.stops.get(s[0]);
      if (u && (u.arr || u.dep)) { firstDelay = u.arr ? u.arr - (midnight + s[1]) : u.dep - (midnight + s[2]); break; }
    }
  }
  let delay = firstDelay;
  const tl = sts.map(([uic, a, d]) => {
    const u = rt?.stops.get(uic);
    let arr = midnight + a, dep = midnight + d, dly = null, skipped = false;
    if (rt) {
      if (u?.arr) delay = u.arr - arr; else if (u?.dep) delay = u.dep - dep;
      dly = delay ?? 0;
      arr = u?.arr ?? arr + dly;
      dep = u?.dep ?? dep + dly;
      if (dep < arr) dep = arr;
      skipped = !!u?.skipped;
    }
    return { uic, arr, dep, sArr: midnight + a, sDep: midnight + d, delay: dly, skipped };
  });
  return { key: `${tid}@${ymd}`, tid, rid, mode, origin, dest, tl, rt: !!rt, canceled: !!rt?.canceled };
}

function trainPosition(run, t) {
  const tl = run.tl.filter((s) => !s.skipped);
  if (run.canceled || tl.length < 2) return null;
  const first = tl[0], last = tl[tl.length - 1];
  if (t > last.arr + 30) return null;
  if (t < first.dep) return first.dep - t <= 300 ? { at: first, next: first, waiting: true, delay: first.delay } : null;
  for (let k = 0; k < tl.length - 1; k++) {
    const a = tl[k], c = tl[k + 1];
    if (t <= a.dep) return { at: a, next: a, atStop: true, delay: a.delay };
    if (t < c.arr) return { from: a, to: c, f: (t - a.dep) / Math.max(1, c.arr - a.dep), next: c, delay: c.delay };
  }
  return { at: last, next: last, atStop: true, delay: last.delay };
}

function trainLatLng(pos) {
  const { stops, segs } = state.net.sncf;
  if (pos.at) return stops[pos.at.uic].slice(0, 2);
  const a = pos.from.uic, b = pos.to.uic;
  const seg = segs[a < b ? `${a}|${b}` : `${b}|${a}`];
  if (!seg) { // pas de tracé : interpolation en ligne droite
    const A = stops[a], B = stops[b];
    return [A[0] + pos.f * (B[0] - A[0]), A[1] + pos.f * (B[1] - A[1])];
  }
  const L = seg[seg.length - 1][2];
  return pointAtDist(seg, a < b ? pos.f * L : (1 - pos.f) * L);
}

function trainPopup(run) {
  const { routes, stops } = state.net.sncf;
  const r = routes[run.rid];
  const t = now();
  const pos = trainPosition(run, t);
  const next = run.tl.filter((s) => s.arr >= t - 20).slice(0, 8);
  const status = run.canceled ? "<b style='color:var(--d-5)'>supprimé</b>"
    : !run.rt ? "pas d'info temps réel (horaire prévu)"
      : `<b style="color:${delayColor(pos?.delay)}">${fmtDelay(pos?.delay)}</b>`;
  return `<div class="pop">
    <h3><span class="tag" style="background:${r.c};color:${r.t}">${esc(trainLabel(r, run.mode))}</span> → ${esc(run.dest)}</h3>
    <div class="muted">${esc(r.n)} · train ${esc(trainNumber(run.tid))} · de ${esc(run.origin)}</div>
    <div>Retard : ${status}</div>
    <table>${next.map((s) => `<tr><td>${esc(stops[s.uic][2])}${s.skipped ? " <span class='muted'>(non desservi)</span>" : ""}</td>
      <td class="r">${s.delay ? `<s class="muted">${fmtTime(s.sArr)}</s> ` : ""}${fmtTime(s.arr)}</td></tr>`).join("")}</table>
    <div class="muted" style="margin-top:4px">SNCF · position estimée</div></div>`;
}

// Prochains départs d'une gare (par défaut Annemasse), triés par heure prévue.
function stationDepartures(uic, limit) {
  const t = now();
  const rows = [];
  for (const run of state.trainRuns) {
    const i = run.tl.findIndex((s) => s.uic === uic);
    if (i < 0 || i === run.tl.length - 1) continue; // terminus : pas un départ
    const s = run.tl[i];
    if (s.dep < t - 60 && !run.canceled) continue;
    if (run.canceled && s.sDep < t - 60) continue;
    rows.push({ run, s });
  }
  rows.sort((a, b) => a.s.sDep - b.s.sDep);
  return rows.slice(0, limit);
}

function departureRowHtml({ run, s }) {
  const r = state.net.sncf.routes[run.rid];
  const label = trainLabel(r, run.mode);
  let state_ = "";
  if (run.canceled) state_ = `<span class="late">supprimé</span>`;
  else if (s.skipped) state_ = `<span class="late">ne s'arrête pas</span>`;
  else if (s.delay >= 60) state_ = `<span class="late">+${Math.round(s.delay / 60)}′</span>`;
  else if (!run.rt) state_ = `<span class="pf" title="pas d'info temps réel">prévu</span>`;
  return `<li class="${run.canceled ? "canceled" : ""}"><span class="t">${fmtTime(s.sDep)}</span>
    <span class="badge" style="background:${r.c};color:${r.t}">${esc(label)}</span>
    <span class="dest">${esc(run.dest)}</span><span>${state_}</span></li>`;
}

let lastTrainsHtml = null;
function renderDepartures() {
  const rows = stationDepartures(state.net.sncf.annemasse, 10);
  const html = rows.map(departureRowHtml).join("") || `<li class="muted">Aucun départ dans les prochaines heures.</li>`;
  if (html === lastTrainsHtml) return;
  lastTrainsHtml = html;
  document.getElementById("trains").innerHTML = html;
}

function stationPopup(uic) {
  const name = state.net.sncf.stops[uic][2];
  const rows = stationDepartures(uic, 8);
  return `<div class="pop"><h3>🚆 ${esc(name)}</h3>
    ${rows.length ? `<ol class="board">${rows.map(departureRowHtml).join("")}</ol>`
      : `<p class="muted">Aucun départ connu (seuls les trains qui desservent Annemasse sont suivis).</p>`}</div>`;
}

// ------------------------------------------------------------------ Arve
async function refreshArve() {
  const box = document.getElementById("arve");
  try {
    const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 19) + "Z";
    const get = async (g) => {
      const qs = new URLSearchParams({ code_entite: ARVE_STATION, grandeur_hydro: g, date_debut_obs: since, size: "1000", sort: "asc" });
      const r = await fetchT(`${URLS.hubeau}?${qs}`);
      if (!r.ok && r.status !== 206) throw new Error(`hubeau ${r.status}`);
      return (await r.json()).data || [];
    };
    const [Q, H] = await Promise.all([get("Q"), get("H")]);
    const q = Q.map((o) => [Date.parse(o.date_obs), o.resultat_obs / 1000]); // l/s -> m³/s
    const h = H.map((o) => [Date.parse(o.date_obs), o.resultat_obs / 1000]); // mm -> m
    const lastQ = q.at(-1), lastH = h.at(-1);
    const ref = q.find((p) => p[0] >= Date.now() - 3 * 3600 * 1000);
    let trend = "";
    if (lastQ && ref) {
      const dq = lastQ[1] - ref[1];
      trend = Math.abs(dq) < 0.03 * lastQ[1] ? "→ stable sur 3 h" : dq > 0 ? `↗ +${dq.toFixed(1)} m³/s en 3 h` : `↘ ${dq.toFixed(1)} m³/s en 3 h`;
    }
    box.innerHTML = `
      <div class="row">
        <div><span class="big">${lastQ ? lastQ[1].toFixed(1) : "–"}</span> <span class="unit">m³/s</span></div>
        <div><span class="big">${lastH ? lastH[1].toFixed(2) : "–"}</span> <span class="unit">m de hauteur</span></div>
      </div>
      <div class="trend">${trend}${(lastQ || lastH) ? ` · mesure de ${new Date((lastQ || lastH)[0]).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}` : ""}</div>
      ${q.length > 1 ? sparkline(q, "m³/s") : sparkline(h, "m")}`;
    const lat = (Q[0] || H[0])?.latitude, lon = (Q[0] || H[0])?.longitude;
    if (lat && lon && !layers.arve.getLayers().length) {
      L.circleMarker([lat, lon], { radius: 8, color: "#2f7dd1", weight: 3, fillColor: "#bcd8f7", fillOpacity: 1 })
        .bindTooltip("L'Arve à Arthaz (station de mesure)").addTo(layers.arve);
    }
    setFeed("Arve", true);
  } catch (err) {
    console.warn("arve", err);
    box.innerHTML = `<p class="muted">Mesures indisponibles.</p>`;
    setFeed("Arve", false);
  }
}
function sparkline(pts, unit) {
  if (pts.length < 2) return "";
  const W = 300, Hh = 64, pad = 4;
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  let y0 = Math.min(...ys), y1 = Math.max(...ys);
  if (y1 - y0 < 1e-6) { y0 -= 1; y1 += 1; }
  const X = (x) => pad + ((x - x0) / (x1 - x0)) * (W - 2 * pad);
  const Y = (y) => Hh - pad - ((y - y0) / (y1 - y0)) * (Hh - 2 * pad);
  const d = pts.map((p, i) => `${i ? "L" : "M"}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join("");
  const what = unit === "m" ? "Hauteur" : "Débit";
  return `<svg viewBox="0 0 ${W} ${Hh}" preserveAspectRatio="none" role="img" aria-label="${what} sur 24 h">
    <path class="area" d="${d}L${X(x1)},${Hh}L${X(x0)},${Hh}Z"/><path class="spark" d="${d}"/>
    <title>${what} 24 h : min ${Math.min(...ys).toFixed(2)} / max ${Math.max(...ys).toFixed(2)} ${unit}</title></svg>`;
}

// ------------------------------------------------------------------ rendu
function setFeed(name, ok, at) {
  state.feeds[name] = { ok, at: at ?? now() };
  const el = document.getElementById("feeds-status");
  el.innerHTML = Object.entries(state.feeds)
    .map(([n, f]) => `<span class="${f.ok ? "feed-ok" : "feed-ko"}" title="${f.ok ? "OK" : "en erreur"}">● ${esc(n)}</span>`)
    .join(" ");
}

function render() {
  if (!state.net) return;
  const t = now();
  const { routes, shapes } = state.net.tac;
  for (const m of markers.values()) m._seen = false;

  const perRoute = {};
  let nBus = 0, sumDelay = 0, nLate = 0;
  for (const b of state.bus.values()) {
    const pos = busPosition(b, t);
    if (!pos) continue;
    if (!pos.waiting) {
      nBus++;
      perRoute[b.rid] = (perRoute[b.rid] || 0) + 1;
      sumDelay += pos.delay || 0;
      if ((pos.delay || 0) >= 180) nLate++;
    }
    if (state.hidden.has(b.rid)) continue;
    const ll = pointAtDist(shapes[b.shapeId], pos.dist);
    if (!ll) continue;
    const r = routes[b.rid];
    const ring = delayColor(pos.delay);
    const cls = pos.waiting ? "waiting" : "";
    upsertMarker("bus:" + b.tripId, ll, `${ring}|${cls}`, () => vehIcon(r.s, r.c, r.t, ring, cls), () => busPopup(b));
  }

  let nTram = 0;
  const issues = [];
  const tramNames = Object.fromEntries(state.net.tram.stops.map((s) => [s.id, s.name.replace(/^.*?, /, "")]));
  for (const rec of state.tram.values()) {
    const status = tramStatus(rec, t);
    // Gel / dégel de la position selon l'état "bloqué".
    if (status === "stuck") { if (rec.frozenD == null) rec.frozenD = rec.lastD; }
    else rec.frozenD = null;
    const pos = tramPosition(rec, t);
    if (!pos || pos.d == null) { rec.lastD = null; continue; }
    rec.lastD = pos.d;
    if (!pos.waiting) nTram++;
    if (status !== "ok" && !pos.waiting) issues.push({ rec, status, pos });
    if (state.hidden.has("TRAM")) continue;
    const ll = pointAtDist(state.net.tram.line, pos.d);
    const ring = status === "stuck" ? getCss("--d-5") : pos.delay == null ? "#fff" : delayColor(pos.delay);
    const cls = "tram" + (pos.waiting ? " waiting" : "") + (status !== "ok" ? " " + status : "");
    const label = status === "stuck" ? "⏸" : "17";
    upsertMarker("tram:" + rec.key, ll, `${ring}|${cls}|${label}`, () => vehIcon(label, TRAM_COLOR, "#fff", ring, cls), () => tramPopup(rec));
  }
  renderTramIssues(issues, tramNames, t);

  let nTrain = 0;
  const sncfRoutes = state.net.sncf.routes;
  for (const run of state.trainRuns) {
    const pos = trainPosition(run, t);
    if (!pos) continue;
    if (!pos.waiting) nTrain++;
    if (state.hidden.has("TRAIN")) continue;
    const r = sncfRoutes[run.rid];
    const ring = run.rt ? delayColor(pos.delay) : "#fff";
    const cls = "train" + (pos.waiting ? " waiting" : "") + (isLex(r) ? " lex" : "");
    const label = trainLabel(r, run.mode);
    upsertMarker("train:" + run.key, trainLatLng(pos), `${ring}|${cls}`, () => vehIcon(label, r.c, r.t, ring, cls), () => trainPopup(run));
  }
  renderDepartures();

  for (const [k, m] of markers) {
    if (!m._seen) { m.remove(); markers.delete(k); }
  }

  document.getElementById("st-bus").textContent = nBus;
  document.getElementById("st-tram").textContent = nTram;
  document.getElementById("st-delay").textContent = nBus ? fmtDelay(sumDelay / nBus).replace("à l'heure", "0 min") : "–";
  document.getElementById("st-late").textContent = nBus ? nLate : "–";
  for (const el of document.querySelectorAll("#line-filters .chip")) {
    const n = el.dataset.id === "TRAM" ? nTram : el.dataset.id === "TRAIN" ? nTrain : perRoute[el.dataset.id] || 0;
    el.querySelector(".n").textContent = n ? `· ${n}` : "";
  }
  document.getElementById("clock").textContent = new Date().toLocaleTimeString("fr-FR", { timeZone: "Europe/Paris" });
}

// Liste « Trams en difficulté » : le DOM n'est réécrit que si le contenu change.
let lastIssuesHtml = null;
function renderTramIssues(issues, names, t) {
  const sec = document.getElementById("tram-issues-sec");
  const html = issues.map(({ rec, status, pos }) => {
    const where = names[pos.next?.id] ?? "?";
    const txt = status === "stuck"
      ? `⏸ <b>→ ${esc(rec.to.replace(/^.*?, /, ""))}</b> bloqué avant ${esc(where)} · ${fmtDelay(pos.delay)}`
      : `⚠ <b>→ ${esc(rec.to.replace(/^.*?, /, ""))}</b> vers ${esc(where)} · retard non mis à jour depuis ${Math.round((t - rec.lastSeen) / 60)} min`;
    return `<li>${txt}</li>`;
  }).join("");
  if (html === lastIssuesHtml) return;
  lastIssuesHtml = html;
  document.getElementById("tram-issues").innerHTML = html;
  sec.hidden = !html;
}

// Les popups utilisent la dernière version de leur fonction de contenu.
L.Marker.include({
  _popupFn: null,
});
const _bind = L.Marker.prototype.bindPopup;
L.Marker.prototype.bindPopup = function (content, opts) {
  if (typeof content === "function") {
    const self = this;
    this._popupFn = content;
    return _bind.call(this, () => self._popupFn(), opts);
  }
  return _bind.call(this, content, opts);
};

// ------------------------------------------------------------------ boucle
// Empêche qu'un même rafraîchissement tourne deux fois en parallèle (réseau
// lent + retour sur l'onglet) : sans ça, des appels en attente s'empilent.
function single(fn) {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try { await fn(); } finally { running = false; }
  };
}
function every(fn, ms) {
  fn();
  setInterval(() => { if (!document.hidden) fn(); }, ms);
}

document.getElementById("panel-toggle").onclick = () => document.getElementById("panel").classList.toggle("collapsed");

(async () => {
  try {
    await loadStatic();
  } catch (err) {
    document.getElementById("feeds-status").textContent = "data/network.json introuvable — lancez scripts/build_static.py";
    throw err;
  }
  const tac = single(refreshTac), alerts = single(refreshAlerts), tram = single(refreshTram);
  const sncf = single(refreshSncf), arve = single(refreshArve);
  every(tac, REFRESH.tac);
  every(alerts, REFRESH.alerts);
  every(tram, REFRESH.tram);
  every(sncf, REFRESH.sncf);
  setInterval(rebuildTrainRuns, REFRESH.trainRuns); // horaires théoriques qui entrent dans la fenêtre
  every(arve, REFRESH.arve);
  setInterval(render, 1000);
  // Accès en lecture pour les tests (désactivé sauf si window.CARTE_DEBUG = true).
  if (window.CARTE_DEBUG) {
    window.carteDebug = {
      tramCount: () => state.tram.size,
      maxHistory: () => Math.max(0, ...[...state.tram.values()].map((r) => r.history.length)),
      markerCount: () => markers.size,
      busCount: () => state.bus.size,
      trainRunCount: () => state.trainRuns.length,
      trainRtCount: () => state.trainRt.size,
    };
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) { tac(); tram(); sncf(); }
  });
})();
})();
