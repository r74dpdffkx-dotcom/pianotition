# Pianotition — Partitions de piano à défilement automatique (A4 réel)

Application web installable (PWA) dédiée à la lecture et à l'apprentissage du piano sur **iPhone en mode paysage**, avec **affichage à l'échelle physique A4 réelle**, **écoute polyphonique en temps réel** et **défilement automatique avec notes d'avance visibles**.

## Application en ligne & installation sur iPhone

- **Application HTTPS (GitHub Pages)** : https://r74dpdffkx-dotcom.github.io/pianotition/
- **Installation sur iPhone** : ouvrez l'adresse dans **Safari**, touchez **Partager** → **Sur l'écran d'accueil** → **Ajouter**, puis tournez l'iPhone à l'horizontale. La marge de protection haute de `6 mm` (`42 px`) s'active automatiquement.

## Fonctionnalités principales

- **Échelle A4 réelle (1:1)** : gravure vectorielle via la police SMuFL Bravura (`7,00 mm` par portée 5 lignes / `1,75 mm` par interligne), profils matériels pour iPhone (`12–16 / Pro / Pro Max`, `mini`, `X–11 Pro`, `XR / 11 / SE`), iPad et ordinateurs, plus **étalonnage par carte bancaire** (`85,60 mm`) et règle graduée en cm.
- **Défilement automatique par écoute** : analyse spectrale temps réel (FFT 8192 points avec prise en charge `44,1 kHz` et `48 kHz` natifs iOS), modèle de résonance de pédale, porte de silence sans dérive, tolérance au rubato/omissions/fausses notes et **ancre réglable** laissant toujours des notes d'avance visibles à l'écran.
- **Mode démo & entraînement** : « Démo d'écoute » (le synthétiseur interne alimente le vrai moteur d'écoute), mode *Fluide (sans blocage)* ou *Attente de la note*, mains ensemble / droite / gauche, métronome et thèmes **Nuit** / **Papier Ivoire**.
- **Catalogue intégré de `3 044` partitions uniques (`150` compositeurs)** : distribué en **64 lots statiques** (`public/data/packs/p00.pack`..`p63.pack`, `< 1 Mo` chacun, `14,22 Mo` au total), compatible **GitHub Pages** et mode hors ligne complet.
  - Bach (`641`), Chopin (`230`), Beethoven (`215`), Scriabine (`211`), Mozart (`163`), Scarlatti (`144`), Debussy (`85`), C.P.E. Bach (`71`), Grieg (`71`), Schumann (`59`), Liszt (`52`), Joplin (`52`), etc.
  - Classement par compositeur, **années de piano** (`1re année` à `9+ ans`), **difficulté** (niveaux `1` à `9`), époque, forme musicale, durée, favoris et partitions importées.
- **Import local** : `.mxl`, `.musicxml`, `.xml`, `.mid`, `.midi`, `.krn` (traités localement dans le navigateur avec protections anti-ZIP bomb, anti-XXE et validation binaire stricte).
- **Compatibilité iPhone & barre haute floutée (6 mm)** :
  - Détection automatique de l'application installée sur iOS (`display-mode: standalone` / `navigator.standalone`) et protection dédiée contre la **barre translucide d'environ `6 mm` (`42 px`) en haut de l'écran** ainsi que contre la **Dynamic Island** (mode réglable dans *Calibrage A4* : *Auto*, *Toujours 6 mm*, *Désactivée*).
  - Champs de saisie protégés contre le zoom automatique Safari iOS (`16 px` sur écran tactile), `touch-action: manipulation`, `theme-color` synchronisé et gestion propre des interruptions micro/audio iOS.

## Sécurité

- En-têtes HTTP stricts et politique `Content-Security-Policy` (`default-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`).
- Indexation et favoris protégés contre la pollution de prototype (`Object.create(null)` + validation stricte des identifiants).
- Parseurs durcis (limites de taille, refus des entités XML `<!ENTITY>`, bornage des deltas/signatures MIDI, filtrage d'archives MXL).
- Stockage local chiffré par l'origine du navigateur (IndexedDB avec repli `localStorage` en navigation privée iOS) et fonctionnement 100 % hors ligne via Service Worker v3 (`network-first` sur HTML, `cache-first` sur les lots musicaux).

## Développement et vérification

```bash
bun install
bun run typecheck
python3 scripts/verify_corpus.py
bun run test
bun run build
npm start
```
