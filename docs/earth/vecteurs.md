# Terre : vecteurs Natural Earth en PMTiles

Les pays, les routes et les voies ferrées de Natural Earth sont découpés en tuiles vectorielles (MVT) du Web Mercator et rangés dans une seule archive PMTiles. Un client ne lit que l'en-tête, les répertoires et les tuiles qu'il affiche, par requêtes partielles : rien n'est chargé au démarrage.

```
GeoJSON Natural Earth ──▶ découpe par niveau ──▶ tuiles MVT ──▶ natural-earth.pmtiles
     (3 fichiers, 103 Mo)    (simplifiée, coupée)   (cyan-protobuf)      (17 Mo, 40 655 tuiles)
```

## Commandes

Depuis la racine du dépôt, racine des données `F:/EarthData` (option `--root` ou variable `EARTH_DATA_ROOT`) :

```powershell
npx tsx tools/earth/main.ts import-vectors
npx tsx tools/earth/main.ts build-vectors
npx tsx tools/earth/main.ts serve --port 8795
```

`build-vectors` accepte `--max-zoom` (0 à 8) et `--no-activate`. Il ne publie rien : la publication sur R2 est une commande à part, décrite plus bas.

| Adresse                                | Contenu                                                           |
| -------------------------------------- | ----------------------------------------------------------------- |
| `/earth/vectors/vectors.json`          | Descripteur de la révision active (`catalog/latest-vectors.json`) |
| `/earth/vectors/natural-earth.pmtiles` | Archive de la révision active, lue par requêtes `Range`           |
| `/earth/vectors/countries.json`        | Index des pays de la révision active                              |
| `/earth/vectors-<révision>/...`        | Une révision donnée                                               |

## Source

Natural Earth 5.1.2, échelle 1:10 000 000, domaine public, lu sur le dépôt GitHub `nvkelso/natural-earth-vector` à l'étiquette `v5.1.2`. Le catalogue `catalog/earth-vector-sources.json` donne pour chaque fichier l'adresse, la taille et le SHA-256. Crédit : Made with Natural Earth.

| Couche      | Fichier                    | Niveaux | Propriétés gardées                     |
| ----------- | -------------------------- | ------- | -------------------------------------- |
| `countries` | `ne_10m_admin_0_countries` | 0 à 8   | `ADMIN`, `NAME`, `ISO_A3`, `CONTINENT` |
| `roads`     | `ne_10m_roads`             | 4 à 8   | `type`, `scalerank`                    |
| `rails`     | `ne_10m_railroads`         | 4 à 8   | `scalerank`                            |

Une route ou une voie ferrée entre au niveau `scalerank - 1`, borné entre 4 et 8 : les grands axes d'abord, un rang de plus à chaque niveau.

## Méthode

- Chaque entité est projetée une fois dans le carré unité de la carte. Chaque sommet reçoit la tolérance sous laquelle il peut être retiré (Douglas-Peucker, calculé une fois).
- La pyramide est parcourue depuis la racine : les entités d'une tuile, coupées avec une marge, sont recoupées dans ses quatre filles. Une entité n'est donc coupée que contre les tuiles qu'elle atteint.
- Une tuile garde les sommets qui déplacent le tracé de plus de 4 unités sur 4096 (un quart de pixel d'une tuile de 256 pixels) et les arrondit à sa grille. Les sommets créés par une coupe sont toujours gardés.
- Marge de 128 unités autour de chaque tuile (8 pixels de 256), pour que les traits ne s'arrêtent pas aux bords.
- Un anneau de moins d'un pixel de 256 n'est pas dessiné. Les anneaux extérieurs tournent dans le sens horaire à l'écran et les trous dans l'autre, comme le format les distingue.
- Les multi-polygones deviennent un polygone par partie, avec les mêmes propriétés.
- Niveau le plus profond : 8. Un pixel d'une tuile de 256 y mesure environ 600 m, le détail des sources au 1:10 000 000. Au-delà, le client agrandit le niveau 8.

## Archive

PMTiles version 3, tuiles ordonnées par identifiant (courbe de Hilbert), tuiles et répertoires compressés en gzip, tuiles identiques stockées une fois. L'en-tête et le répertoire racine tiennent dans les 16 premiers kilo-octets ; au-delà de cette taille le répertoire est réparti en feuilles. La révision porte les 12 premiers caractères du SHA-256 de l'archive : sur une même machine, deux constructions des mêmes sources donnent la même révision (la sortie de gzip, donc la révision, peut différer d'une machine à l'autre).

Le descripteur `vectors.json` (schéma `spacexr-vector-tiles/v1`) donne l'archive, les niveaux, les couches et leurs propriétés, l'attribution, les sources avec leur empreinte, et les compteurs.

À côté, `countries.json` (schéma `spacexr-vector-countries/v1`, nommé par le champ `index` du descripteur) liste les pays des tuiles, un par valeur de `ADMIN`, triés : `ADMIN`, `NAME`, `ISO_A3`, `CONTINENT` et `bounds` (ouest, sud, est, nord, en degrés). Un outil y lit les pays à proposer et les valeurs exactes à mettre dans un filtre de style, sans ouvrir une tuile. Natural Earth laisse `ISO_A3` à `-99` pour 22 entrées, dont la France et la Norvège : le générateur y met alors le code de `ISO_A3_EH` quand il existe, dans les tuiles comme dans l'index. La France devient `FRA`, la Norvège `NOR`, et un territoire dépendant prend le code de son pays (l'île de Clipperton `FRA`, Baïkonour `KAZ`, les îles de la mer de Corail `AUS`) : `ISO_A3` n'est donc pas unique, un filtre sur `FRA` peint aussi Clipperton. Quatorze entrées sans code dans les deux champs gardent `-99` (Kosovo, Chypre du Nord, Somaliland, des bases et des zones disputées) ; `ADMIN` est la seule clé présente et unique partout. Les bornes d'un pays qui traverse l'antiméridien couvrent toutes les longitudes.

## Mesures, 16 décembre 2026

Machine cloud Linux, Node 22 : lecture des sources 1,5 s, découpe et encodage 7,4 s, écriture 2,6 s. 40 655 tuiles dont 20 634 contenus distincts, 21,6 Mo avant compression, 16,6 Mo dans l'archive, plus grosse tuile 60 Ko. Ces mesures précèdent l'ajout de `CONTINENT` aux pays, qui porte l'archive à 17,0 Mo pour le même nombre de tuiles (poste Windows, 7 s).

| Niveau | 0   | 1   | 2   | 3   | 4   | 5   | 6     | 7     | 8      |
| ------ | --- | --- | --- | --- | --- | --- | ----- | ----- | ------ |
| Tuiles | 1   | 4   | 16  | 61  | 210 | 679 | 2 292 | 8 031 | 29 361 |

## Vérifications

- `tests/earth-vectors.test.ts` : encodage MVT relu avec `@cyanmycelium/protobuf` (dépendance npm), identifiants de Hilbert, archive relue entièrement avec et sans répertoires feuilles, découpe (marges, sens des anneaux, niveaux d'entrée, accord aux bords), lecture du GeoJSON, service par plages.
- Hors dépôt, le 16 décembre 2026 : les tuiles encodées sont relues à l'identique par `@mapbox/vector-tile`, les archives par la bibliothèque `pmtiles` de référence (en-tête, métadonnées, tuiles, répertoires feuilles), et les identifiants concordent avec `zxyToTileId`. Comparaison visuelle avec une archive tippecanoe 2.82 des mêmes sources sur six tuiles des niveaux 0 à 8 : mêmes tracés.

## Limites

- Les étiquettes (villes, mines, ports) ne sont pas dans les tuiles.
- La découpe tient toute la pyramide en mémoire : adaptée à Natural Earth, pas à un extrait OpenStreetMap.
- Les entités qui traversent l'antiméridien ne sont pas raccordées : Natural Earth les fournit déjà coupées à 180°.

## Publication sur R2

L'archive est servie par R2 comme les tuiles de la Lune et de Mars : même bucket `planetary-tiles`, chemins relatifs de la racine des données conservés, sous `vectors/earth/`, à côté de `cube/moon/` et `cube/mars/` (un corps par dossier, les tuiles vectorielles à part de celles du cube).

```powershell
npx tsx tools/earth/main.ts publish-vectors --dry-run
npx tsx tools/earth/main.ts publish-vectors
```

```
F:/EarthData                                              planetary-tiles (R2)
datasets/earth/vectors-<révision>/natural-earth.pmtiles ──▶ vectors/earth/datasets/earth/vectors-<révision>/natural-earth.pmtiles   immuable
datasets/earth/vectors-<révision>/vectors.json          ──▶ vectors/earth/datasets/earth/vectors-<révision>/vectors.json            immuable
datasets/earth/vectors-<révision>/countries.json        ──▶ vectors/earth/datasets/earth/vectors-<révision>/countries.json          immuable
catalog/latest-vectors.json                             ──▶ vectors/earth/catalog/latest-vectors.json                               60 s, envoyé en dernier
```

- La commande publie la révision active (`catalog/latest-vectors.json`) et vérifie d'abord que l'archive a bien le SHA-256 de son descripteur.
- `--dry-run` liste les objets sans rien envoyer. `--bucket` choisit un autre bucket.
- L'envoi passe par Wrangler et sa session Cloudflare locale (`npx wrangler login`), un objet à la fois, le pointeur en dernier. Aucun identifiant n'est lu ni écrit par la commande.
- Un client épingle une révision, comme pour la Lune et Mars : `https://<hôte public>/vectors/earth/datasets/earth/vectors-<révision>/natural-earth.pmtiles`. R2 répond aux requêtes `Range`, et l'en-tête `Range` simple ne déclenche pas de pré-vérification CORS : la règle CORS du bucket (GET et HEAD, toute origine) suffit.
- Les révisions déjà publiées restent en place. Rien n'est supprimé.
