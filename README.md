# Annemasse en direct

Carte temps réel d'Annemasse, 100 % statique (aucun serveur applicatif) :

| Couche | Source | Rafraîchissement |
|---|---|---|
| Bus TAC (positions estimées, retards) | GTFS-RT TAC via `proxy.transport.data.gouv.fr` (protobuf décodé dans le navigateur) | 20 s |
| Info trafic TAC | GTFS-RT alerts, même proxy | 2 min |
| Tram 17 TPG (Moillesulaz → Perrier-Aubrac) | `transport.opendata.ch` (tableaux de départs + liste des arrêts suivants) | 60 s |
| Départs gare d'Annemasse (Léman Express, TER, RE) | `transport.opendata.ch` | 60 s |
| L'Arve à Arthaz (débit, hauteur, 24 h) | Hub'eau hydrométrie temps réel | 10 min |

Les positions des véhicules sont **interpolées** entre deux arrêts à partir des
horaires temps réel : aucun des deux réseaux ne publie de GPS en open data.
Pastille = ligne, contour = retard (bleu avance, vert à l'heure → rouge > 5 min).

## Déploiement (GitHub Pages)

Site 100 % statique : toutes les API appelées renvoient
`Access-Control-Allow-Origin: *`.

1. Pousser le dépôt sur GitHub.
2. **Settings → Pages** : *Deploy from a branch*, branche `main`, dossier `/ (root)`.
3. Le site est publié sur `https://<compte>.github.io/<dépôt>/`.

> Pages sur un dépôt **privé** nécessite un abonnement GitHub payant
> (Pro / Team / Enterprise). Avec un compte gratuit : dépôt public, ou
> hébergement alternatif (Netlify, Cloudflare Pages) connecté au dépôt privé.

## Test en local

Un serveur HTTP est nécessaire (`fetch("data/network.json")` est bloqué en `file://`) :

```powershell
python -m http.server 8765   # puis http://localhost:8765
```

## Données statiques : `data/network.json`

Le GTFS statique TAC (zip sur S3) n'est **pas** accessible en CORS, d'où un
pré-traitement :

```powershell
python scripts/build_static.py
```

Il produit les lignes, arrêts, tracés simplifiés et horaires théoriques TAC,
ainsi que les arrêts et le tracé des rails du tram 17 (OpenStreetMap via
Overpass). Overpass étant souvent saturé, le script abandonne au bout de
~2,5 min et **conserve le tracé de la génération précédente**.

**À relancer à chaque changement d'horaires TAC** : si les `trip_id` du flux
temps réel n'existent pas dans `network.json`, les bus correspondants
n'apparaissent plus. C'est automatisé par `.github/workflows/update-data.yml`
(chaque lundi, ou à la main via *Actions → Run workflow*) : le fichier n'est
commité que si son contenu a changé, ce qui redéploie Pages.

## Fichiers

- `index.html`, `css/style.css`, `js/app.js` — l'application
- `js/vendor/gtfs-rt.js` — `gtfs-realtime-bindings` 2.2.0 (protobufjs) empaqueté
  avec esbuild (IIFE, global `GtfsRt`)
- `data/network.json` — données statiques générées
- `scripts/build_static.py` — génération de `data/network.json` (stdlib seule)
- `.github/workflows/update-data.yml` — régénération hebdomadaire

## Limites connues

- Un bus n'apparaît qu'une fois présent dans le flux TAC ; au terminus, il est
  affiché en transparence jusqu'à 10 min avant son départ.
- Le flux TAC annonce parfois de très gros retards (souvent un véhicule
  réaffecté) : ils sont affichés tels quels.
- `transport.opendata.ch` est un service gratuit avec limitation de débit :
  4 requêtes/minute ici, mises en pause quand l'onglet est masqué.
- Le tram n'est suivi que sur la partie Moillesulaz → Annemasse.
