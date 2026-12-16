# Terre : calottes polaires sur le cube

La Terre du moteur est en Web Mercator (relief Mapzen Terrarium, imagerie Google) et s'arrête à 85,0511° de latitude. Les calottes polaires complètent ce qui manque : ce sont les faces 4 (nord) et 5 (sud) du cube équi-angulaire, chacune entière, soit au-delà d'environ 45° au milieu des bords et de 35,26° aux coins. Elles se lisent avec le schéma `spacexr-cube-equiangular/1`, comme la Lune et Mars.

## Commandes

Depuis la racine du dépôt, racine des données `F:/EarthData` (option `--root` ou variable `EARTH_DATA_ROOT`) :

```powershell
npx tsx tools/earth/main.ts import
npx tsx tools/earth/main.ts build
npx tsx tools/earth/main.ts seam --zoom 7
npx tsx tools/earth/main.ts serve --port 8795
npx tsx tools/earth/main.ts check --service http://127.0.0.1:8795/earth/
```

`build` accepte `--max-lod` (1 à 6), `--vertical ellipsoid|msl` et `--no-activate`. Rien n'est publié sur R2.

## Sources

| Source | Rôle | Obtention |
| --- | --- | --- |
| GEBCO_2026, grille 15 secondes d'arc, surface de la glace | Relief, terre et bathymétrie | Application de téléchargement GEBCO, quatre rectangles de 360° de longitude : 90–62 N, 62–34 N, 34–62 S, 62–90 S |
| GEBCO_2026, tuiles GeoTIFF 90 x 90° du serveur CEDA | Niveau 0 des quatre faces équatoriales | Quatre lignes sur 32 entre 34 S et 34 N, une requête de plage par ligne |
| NASA Blue Marble Next Generation 2004, base sans relief ombré | Imagerie | Tuiles A1 à D1 de juillet pour le nord, A2 à D2 de janvier pour le sud, image globale 5400 x 2700 de juillet pour le niveau 0 des faces équatoriales |
| EGM2008, grille 2,5 minutes d'arc (PROJ-data, NGA) | Ondulation du géoïde | Fichier entier |

Le catalogue `catalog/earth-sources.json` donne pour chaque fichier l'adresse, la requête, l'ETag ou le panier GEBCO, la taille et le SHA-256. Les sources ne sont pas modifiées.

Crédits : GEBCO Compilation Group (2026), GEBCO_2026 Grid, doi:10.5285/4f68d5c7-45eb-f999-e063-7086abc036fa, domaine public sous les conditions d'utilisation GEBCO. NASA Earth Observatory, Blue Marble Next Generation, domaine public. NGA, EGM2008, domaine public.

## Méthode

- Chaque sommet d'une tuile moyenne 3 x 3 échantillons bilinéaires répartis sur l'aire de sa cellule, dans le plan tangent de sa direction. La latitude lue dans les sources est la latitude géodésique WGS84 du point de l'ellipsoïde dans cette direction.
- Le niveau L lit le niveau de la pyramide des sources dont le pas vaut au plus une demi-cellule : 5, 4, 3, 2, 1, 0, 0 pour L0 à L6.
- Chaque valeur est une fonction de la direction exacte du sommet et du niveau. Deux tuiles qui partagent un sommet, sur une face ou de part et d'autre d'une arête, écrivent les mêmes bits.
- Hauteurs : hauteur radiale au-dessus de l'ellipsoïde WGS84, c'est-à-dire la hauteur GEBCO au-dessus du niveau moyen des mers plus l'ondulation EGM2008. L'écart entre hauteur radiale et hauteur ellipsoïdale est inférieur à 3 cm.
- Normales : plan ajusté aux mêmes 3 x 3 hauteurs, codé `mapzen-normal`, dans le repère que le moteur reconstruit pour une tuile du cube : x le long des colonnes, y contre les lignes, z radial. Alpha vaut 255.
- Imagerie : moyenne des mêmes 3 x 3 échantillons Blue Marble, WebP sans perte.
- Profondeur : L6 partout sur les deux faces. Une cellule L6 mesure environ 611 m au centre d'une face, au moins 510 m au milieu des bords, pour des sources à 463 m : L7 suréchantillonnerait.

## Organisation du disque

```text
F:\EarthData\
  catalog\earth-sources.json     Sources, requêtes, empreintes
  catalog\latest-caps.json       Révision active
  sources\earth\                 GEBCO, Blue Marble, EGM2008
  cache\mapzen-terrarium\        Tuiles Mapzen lues pour mesurer le raccord
  work\                          Révisions en construction
  datasets\earth\caps-<rév>\     Tuiles, descripteurs, manifest.json
  reports\                       Journaux, contrôles, mesures du raccord
```

Une révision contient `elevation.json`, `normals.json` et `imagery.json` pour les deux calottes à sa racine, et les mêmes descripteurs limités à une calotte dans `north/` et `south/`. Les tuiles sont communes.

## Contraintes côté moteur

- Le schéma cube applique `minLOD..maxLOD` à toutes les faces. Les descripteurs déclarent donc le niveau 0 des six faces et un sous-arbre par calotte. Les quatre tuiles L0 équatoriales existent pour que la déclaration soit vraie. Le moteur doit les masquer là où le Web Mercator couvre la Terre.
- `parseCelestialDataset` n'accepte que `elevation` et `imagery` : `normals.json` est refusé par `loadTileDataset` tant que le schéma cube n'admet pas `normals`.
- `parseCelestialDataset` ne garde pas `attribution` : les crédits écrits dans les descripteurs ne parviennent pas au visualiseur.
- `serviceContext` exige le même schéma pour le relief, les normales et l'imagerie d'un corps. La Terre demande donc deux contextes, Mercator et cube, raccordés à 85,0511°.
- `fitTileSize` ramène les normales à 256 par moyenne d'aire, alors que les pages du cube sont calées sur les sommets (257) : décalage d'un demi-texel pour les normales du cube.
- Mapzen donne des hauteurs au-dessus du niveau moyen des mers, que le Web Mercator lit comme ellipsoïdales. Les calottes sont ellipsoïdales : marche de l'ordre de +15 m au nord et -25 m au sud au raccord. Corriger côté Mercator en ajoutant l'ondulation, ou reconstruire les calottes avec `--vertical msl`.

## Résultats de la révision 78e1ce7ecdff1578c162

- 32 778 fichiers, 2,97 Go : relief 2,01 Go, normales 0,67 Go, imagerie 0,29 Go ; 10 926 tuiles par jeu, L0 à L6. Face 4 environ 1,60 Go, face 5 environ 1,37 Go.
- Hauteurs : face 4 de -9655 à 6029 m, face 5 de -8252 à 4716 m.
- Bords : 21 336 bords internes par jeu et 12 bords entre faces (relief, imagerie) identiques bit à bit.
- Parent et enfant : médiane des écarts médians de 0,52 m (L1) à 0,012 m (L6).
- Normales comparées aux pentes des hauteurs : angle médian 0,13 à 0,35°.
- `loadTileDataset` charge `elevation.json` et `imagery.json` (racine, `north/`, `south/`), profondeur 6, tuiles lues et décodées en 257 x 257. `normals.json` est refusé (voir plus haut).

Raccord à 85,0511°, calotte L6 moins Mapzen, même référence (niveau moyen des mers), en mètres :

| Zoom Mapzen | Nord médiane | Nord écart absolu moyen | Nord p95 | Sud médiane | Sud écart absolu moyen | Sud p95 |
| --- | --- | --- | --- | --- | --- | --- |
| 3 | -7,6 | 91 | 325 | -27,1 | 33 | 48 |
| 5 | -6,6 | 58 | 253 | 2134 | 1956 | 3153 |
| 7 | -4,5 | 54 | 237 | 2134 | 1955 | 3154 |
| 9 | -6,4 | 124 | 468 | 2118 | 1965 | 3141 |

La calotte reproduit GEBCO à 1 à 1,4 m près en moyenne. Au nord l'écart vient de la différence de résolution et de sources. Au sud, Mapzen à partir du zoom 5 donne 0 à 500 m sur le plateau antarctique, qui est à 2500 à 3400 m (au zoom 3 il est juste) : c'est Mapzen qui est faux à cet endroit, la calotte suit GEBCO.
