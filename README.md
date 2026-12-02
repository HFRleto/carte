# Annemasse en direct

Carte temps réel d'Annemasse, 100 % statique (aucun serveur applicatif) :

| Couche | Source | Rafraîchissement |
|---|---|---|
| Bus TAC (positions estimées, retards) | GTFS-RT TAC via `proxy.transport.data.gouv.fr` (protobuf décodé dans le navigateur) | 20 s |
| Info trafic TAC | GTFS-RT alerts, même proxy | 2 min |
| Tram 17 TPG (Moillesulaz → Perrier-Aubrac) | `transport.opendata.ch` : 3 tableaux de départs (Moillesulaz, Perrier-Aubrac, Parc Montessuit) = 3 requêtes/min | 60 s |
| Trains passant par Annemasse (Léman Express L1–L4 et L7, TER, RE, TGV, cars TER) : carte + départs de chaque gare | horaires SNCF (GTFS, pré-traité) + GTFS-RT SNCF national via `proxy.transport.data.gouv.fr` (~130 Ko compressé) | 60 s |
| L'Arve à Arthaz (débit, hauteur, 24 h) | Hub'eau hydrométrie temps réel | 10 min |

Les positions des véhicules sont **interpolées** entre deux arrêts à partir des
horaires temps réel : aucun réseau ne publie de GPS en open data.
Pastille = ligne, contour = retard (bleu avance, vert à l'heure → rouge > 5 min,
blanc = pas d'info temps réel, horaire prévu).

### Trains (SNCF)

- Seules les courses qui **desservent Annemasse** sont suivies ; sur la carte,
  uniquement entre Coppet, Genève, Thonon et La Roche-sur-Foron (`SNCF_BBOX`).
- Tracés gare à gare sur les voies OpenStreetMap (repli : tracé précédent,
  sinon ligne droite).
- Temps réel : la SNCF ne le publie qu'à l'approche du départ ; les départs
  lointains sont marqués « prévu ». Couverture observée incomplète sur certains
  L4 ; non vérifiée pour le RE 33 (code SNCF « R53 », exploité par les CFF).
- Trains supprimés : affichés barrés si le flux les signale (non observé en
  conditions réelles à ce jour). Pas d'information de voie (absente du GTFS-RT).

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
les arrêts et le tracé des rails du tram 17, et les horaires SNCF des trains
qui desservent Annemasse avec leurs tracés gare à gare (OpenStreetMap via
Overpass). Overpass étant souvent saturé, le script abandonne vite (un seul
essai si un tracé existe déjà) et **conserve le tracé de la génération précédente**.

**À relancer à chaque changement d'horaires TAC** : si les `trip_id` du flux
temps réel n'existent pas dans `network.json`, les bus correspondants
n'apparaissent plus. C'est automatisé par `.github/workflows/update-data.yml`
(chaque jour à 3 h UTC, ou à la main via *Actions → Run workflow*) : le fichier n'est
commité que si son contenu a changé, ce qui redéploie Pages.

## Fichiers

- `index.html`, `css/style.css`, `js/app.js` — l'application
- `js/vendor/gtfs-rt.js` — `gtfs-realtime-bindings` 2.2.0 (protobufjs) empaqueté
  avec esbuild (IIFE, global `GtfsRt`)
- `data/network.json` — données statiques générées
- `scripts/build_static.py` — génération de `data/network.json` (stdlib seule)
- `.github/workflows/update-data.yml` — régénération quotidienne (TAC, tram, SNCF)

## Historique des retards du tram (mémoire de la page)

Chaque course du tram 17 garde la suite de ses retards observés, **en mémoire
de l'onglet uniquement** (rien n'est écrit sur le disque ni envoyé ailleurs ;
tout disparaît au rechargement). Il en découle deux états :

- **⏸ bloqué** : retard en hausse d'au moins 2 min sur les 3 derniers relevés
  sans changer de prochain arrêt → pastille figée et clignotante ;
- **⚠ périmé** : course absente des réponses depuis plus de 3 min → contour
  pointillé, « retard non mis à jour depuis X min ».

Les deux apparaissent aussi dans « Trams en difficulté » du panneau.

Bornes mémoire (constantes `TRAM_*` dans `js/app.js`) : 30 relevés max par
course, course oubliée 5 min après son dernier arrêt ou 45 min sans être vue,
60 courses max. Les requêtes réseau sont abandonnées au bout de 15 s et un
même rafraîchissement ne peut pas tourner deux fois en parallèle.

## Limites connues

- Un bus n'apparaît qu'une fois présent dans le flux TAC ; au terminus, il est
  affiché en transparence jusqu'à 10 min avant son départ.
- Le flux TAC annonce parfois de très gros retards (souvent un véhicule
  réaffecté) : ils sont affichés tels quels.
- `transport.opendata.ch` est un service gratuit avec limitation de débit :
  4 requêtes/minute ici, mises en pause quand l'onglet est masqué.
- Le tram n'est suivi que sur la partie Moillesulaz → Annemasse.
