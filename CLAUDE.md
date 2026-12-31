# Livewire — mémo de passation

Ce fichier dit **où en est le dépôt, ce qui a déjà été tranché, et ce qu'il ne
faut pas défaire**. La feuille de route détaillée est dans [TODO.md](./TODO.md) ;
le contrat normatif est dans [packages/protocol/SPEC.md](./packages/protocol/SPEC.md).
Ici : l'état, les conventions, et les pièges.

État au **8 août 2026**. Dépôt `git@github.com:softwarity/livewire.git`, branche
`main`. **0.1.0 est publiée** : quatre paquets sur npm, `go/v0.1.0` sur le proxy
Go, et une Release GitHub dont le corps vient de `RELEASE_NOTES.md`.

---

## 1. Ce que c'est

Un client s'abonne à une **requête** sur un WebSocket ; il reçoit sa réponse,
puis toutes les réponses suivantes. La fenêtre (filtres, tri, `offset`, `limit`)
fait partie de l'abonnement — c'est ce qui rend une liste *paginée* poussable.

Extrait du socle temps réel de `fpl-svc` / `fpl-ui` (en production), généralisé.

## 2. État

| | Paquet | Tests |
|---|---|---|
| ✅ | `packages/protocol` — types + `SPEC.md` normative + le diff (`snapshotOf`, `patchOf`, `signatureOf`) | 15 |
| ✅ | `packages/mock` — serveur en mémoire, 27 scénarios serveur **et 16 scénarios client** | 116, les quatre serveurs réels compris |
| ✅ | `packages/nestjs` — `@softwarity/nestjs-livewire` | 73 |
| ✅ | `packages/angular` — `@softwarity/livewire` | 60 |
| ✅ | `go/` — `github.com/softwarity/livewire/go` | 48, sous `-race` |
| ✅ | `quarkus/` — `io.softwarity:quarkus-livewire` (+ fixture `conformance/`) | 19 |
| ✅ | `rust/` — crate `softwarity-livewire`, lib `livewire` (+ fixture `examples/conformance.rs`) | 69 |
| ✅ | `docs/` — site GitHub Pages, 8 pages, **démo qui tourne** | — |

Les 27 scénarios serveur passent contre **cinq** serveurs : en mémoire, NestJS
(socket `ws` réel), Go (binaire compilé, socket réel), Quarkus (fast-jar de la
fixture, socket réel), Rust (exemple compilé, servi par l'adaptateur axum, socket réel). Les 11 scénarios client
passent contre le client Angular — ils nourrissent des trames et lisent ce que
l'écran montrerait, ce qui couvre le transport *et* l'application des trames.
Les deux défauts de la 0.2.x (envoi sur socket `CONNECTING`, styles avalés) sont
passés à travers 32 tests parce que rien ne mettait le client à l'épreuve.

CI : `main.yml` (job TypeScript, avec un JDK et cargo pour les conformités Quarkus et Rust, + job Go + job Quarkus + job Rust : fmt, clippy `-D warnings`, tests, `cargo publish --dry-run`), `release.yml` (vérifie le token
npm, le token Central et la clé GPG ; bump commun, build, tests, stage aussi les poms ;
puis `release-flow` avec `publish: ./scripts/publish.sh`, qui tourne **après le commit
et le tag locaux, avant tout push** : `./mvnw -Prelease deploy` vers Maven Central —
attend la validation du Portal —, puis npm dans l'ordre protocol → mock → nestjs →
angular. Un échec ne pousse rien : ni tag, ni Release, ni commit. Enfin `go/vX.Y.Z`),
`deploy-doc.yml`. Il n'y a plus de `tag.yml` : publier sur le tag poussé laissait un
tag et une Release derrière un registre qui refuse.

Maven Central passe par le **Central Portal** (`central-publishing-maven-plugin`,
profil `release` du pom parent : sources, javadoc, signature GPG ; la fixture est
exclue du bundle). OSSRH n'existe plus. Variable d'org `MAVEN_CENTRAL_USERNAME`, secrets
`MAVEN_CENTRAL_TOKEN` (user token du Portal), `GPG_PRIVATE_KEY`, `GPG_PASSPHRASE`.
Vérifier le bundle sans rien envoyer : `./mvnw -Prelease -Dgpg.skip -DskipUpload=true
deploy` (un `<server id="central">` factice suffit) → `target/central-publishing/central-bundle.zip`.

**Il reste** : rien de prévu. Le niveau 2 (commandes et notifications) est fait
et conforme sur les quatre serveurs et sur le client. **Publication du jar
Quarkus** : sur Maven Central depuis 0.5.0 (clé GPG `CCC4A145E0117CA7`, secrets d'org).

## 3. Carte du dépôt

```
packages/protocol/   le contrat. Types + SPEC.md + le diff (normatif, partagé)
packages/mock/       serveur en mémoire ; src/conformance.ts = Wire, Conversation, SCENARIOS
packages/nestjs/     LivewireModule.forRoot, LivewireGateway, WindowedSource/PagedSource/SingleWindowSource
packages/angular/    LivewireClient, LiveList, LiveTopic, LiveWindowDataSource, LiveIndicatorComponent
go/                  protocol.go, patch.go, window.go (Registry), server.go, cmd/conformance (fixture de test)
quarkus/             runtime/ (Livewire, Registry, Connection, Frames, Source…) + conformance/ (fixture, jamais publiée)
rust/                src/ (protocol, patch, window = Registry/Source/Signal, server = Server/Connection/Outbox/serve, opening, query, axum) + examples/conformance.rs
docs/                site Angular 21 autonome (pas un workspace npm) publié sur GitHub Pages
scripts/version-all.mjs   passe tous les paquets au même numéro et épingle les dépendances croisées (POM Maven, Cargo.toml et Cargo.lock compris)
```

## 4. Décisions tranchées — ne pas rouvrir sans raison

Chacune a coûté une session de débogage ou une discussion déjà eue.

**Protocole**

- On pousse **le résultat de la requête**, jamais `insert`/`update`/`delete`.
  Refus fondateur : sinon le navigateur réimplémente le prédicat du filtre et le
  comparateur du tri, libres de diverger du SQL.
- `updatedAt` est la **version** de la ligne : *tout ce que la ligne affiche* doit
  y être, y compris ce qui dérive de l'horloge. C'est la règle qu'on répète
  partout, et c'est celle qu'on oublie.
- Le diff est **par abonnement**, jamais par fenêtre (un abonné arrivé en cours
  de route ne détient pas les mêmes lignes).
- Une lecture inchangée **ne publie rien** (§5.3). Comparaison par
  `signatureOf`, jamais à la main : `total` et `pivot` en font partie.
- Refus de connexion : **frame d'erreur d'abord, fermeture 1008 ensuite**.
- **Niveau 2 (SPEC §6)** : une commande reçoit **exactement un accusé**, quoi
  qu'il arrive — y compris pour un nom que personne ne traite. Et l'accusé
  **n'est pas le nouvel état** : ce que la commande a changé repart par
  l'abonnement qui regardait déjà, jamais dans `result`. Deux réponses à une même
  question, c'est précisément ce que ce protocole existe pour éviter.
- Une notification n'a ni id ni séquence ni diff. Le test : un lecteur arrivé en
  retard l'a manquée — si ça compte, ce n'était pas une notification mais une
  fenêtre.

- **Total différé (SPEC §5.6)** : `deferTotal` sur `subscribe`, et une source qui
  sait compter à part. Le compte est partagé **par liste** (`CountKey`, la clé sans
  `offset` ni `limit`) et suit les changements **par lui-même** : c'est ce qui
  permet de le garder 30 s après le dernier départ sans jamais le servir périmé
  (un changement que personne ne regarde le jette). D'où `WakerWithContext`
  exigé par `Counter` en Go : un canal `Wake` unique serait volé aux lectures.
- Lire sans compter est une **méthode à part** (`ReadRows`), pas un drapeau caché
  dans le contexte : l'oublier ne compile pas, au lieu de compter deux fois.

**Serveur NestJS**

- `share({ connector: ReplaySubject, resetOnComplete: false, resetOnRefCountZero: true })`,
  pas `shareReplay({ refCount: true })` : une source statique (`wake()` =
  `of(null)`) complète immédiatement et le partage était perdu.
- Le comptage de références est écrit à la main (`watchers` + drapeau `done`) :
  `finalize` se déclenche aussi à la complétion et retirait la clé d'une fenêtre
  encore valable.
- `LivewireModule` est **global** : `forRoot` est appelé une fois à la racine, et
  un module de fonctionnalité qui veut annoncer quelque chose n'a pas de seconde
  occasion de l'importer. Rien dans ce module ne porte d'état applicatif.
- Les commandes sont marquées sur des **méthodes** (`@LiveCommand`), pas sur une
  classe comme `@LiveTopic` : un topic est une liste et il y en a une par classe,
  alors que les commandes viennent par familles partageant leurs dépendances.
- La gateway configurée est définie **dans** `forRoot` (le chemin est un argument
  de décorateur) avec un constructeur explicite (`design:paramtypes` ne s'hérite
  pas).

**Serveur Quarkus**

- Une **bibliothèque**, pas une extension : une route Vert.x (`@Observes Router`)
  au chemin `livewire.path`, donc sous `quarkus.http.root-path`, et CDI pour
  trouver les sources. Le jar porte `META-INF/beans.xml`.
- Les sources sont injectées par `Instance<Source<?>>`, **jamais** le type brut
  `Instance<Source>` : CDI n'associe un type brut qu'aux beans dont les arguments
  de type sont `Object`, et aucune source n'était trouvée.
- Les commandes sont des méthodes `@LiveCommand` sur un bean qui implémente le
  marqueur `LiveCommands` : sans injection, Quarkus supprime le bean au build.
- `read` et les commandes tournent sur un worker (`executeBlocking`) : Panache et
  JDBC bloquent. Tout ce qui touche une connexion passe par son contexte Vert.x.
- Dans une source, les collaborateurs se lisent par **méthodes** : un champ lu à
  travers un proxy client est celui du proxy (la fixture l'a payé, 6 scénarios
  rouges).

**Client Angular**

- `WebSocket` natif, **jamais** `rxjs/webSocket` : celui-ci lie la connexion au
  nombre d'abonnés (neuf sockets pour une liste).
- Un id d'abonnement **unique par fenêtre**, jamais réutilisé.
- **`length()` et `pivot()` sont des signaux**, pas des accesseurs : un
  `computed` qui lit un accesseur ne se réévalue jamais, et les écrans qui en
  dérivaient devaient regarder `changes` et relire l'accesseur dedans. Le rappel
  `onTotal` du constructeur a disparu avec eux. Écrits uniquement à la
  publication — `reset()` n'y touche pas, un écran l'appelle depuis un `effect`.
- **Le `LiveWindowDataSource` s'injecte le `ChangeDetectorRef` de la vue** et
  appelle `markForCheck()` à chaque publication : en zoneless, rien d'autre ne
  reprogramme un cycle depuis un callback socket (`markViewDirty` appelle
  `changeDetectionScheduler.notify`). Construit hors contexte d'injection, il
  jette — c'est voulu. Il n'y a **plus** de `revision()` : deux façons de faire
  la même chose embrouillaient tout le monde. `test/repaint.spec.ts` compte les
  appels : rien sur une trame refusée, rien quand la fenêtre bouge, une fois
  quand sa réponse arrive.
- La taille de fenêtre est une **constante par écran**, jamais dérivée du
  viewport (boucle publier → remesurer → publier qui gèle le rendu). C'est un
  budget de transport : certains proxies coupent au-delà de ~64 kB.
- Le clamp de couverture dans `LiveWindowDataSource.follow()` n'est pas
  cosmétique : l'offset centré puis arrondi à un bloc peut tomber à côté des
  lignes rendues, et comme il est déjà l'offset courant, la bande reste vide.
- L'indicateur remplace le bouton *refresh*, il ne s'y ajoute pas.

**Doc**

- Le faux serveur est **dans le jeu de tests**, pas à côté : une démo qui ment
  est pire que pas de démo. Écrire la conformité contre lui a trouvé trois vrais
  défauts le soir même.
- `docs/` dépend des paquets en `file:` vers leur **build**, pas vers leurs
  sources, et `deploy-doc.yml` construit les paquets avant le site. Compiler les
  sources depuis `docs/` a été essayé et abandonné : leurs imports nus se
  résolvent depuis `livewire/node_modules` (Angular 19) pendant que le site
  compile en 21, et un `paths` sur `@angular/*` ne rattrape pas les sous-chemins
  (`@angular/cdk/collections` n'est pas un dossier). D'où aussi
  `preserveSymlinks: true` dans `docs/angular.json`.
- Les extraits de code sont passés en **`[code]="champ"`**, pas en contenu
  projeté : un template Angular oblige à échapper `{`, `@`, `<` dans chaque
  extrait.

## 5. Conventions de travail

- **Commits** : auteur `hhfrancois <francois.achache@gmail.com>`. **Jamais** de
  trailer `Co-Authored-By: Claude`, jamais d'identité git inventée. (Déjà
  reproché deux fois ; l'historique a dû être réécrit.)
- **Une seule version pour tous les paquets**, et **une seule action de release
  qui pose deux tags** (`vX.Y.Z` + `go/vX.Y.Z`). Go n'a pas de registre : le tag
  *est* la publication.
- **`protocol` et `mock` sont publiés en double format** (`dist/cjs` + `dist/esm`,
  carte `exports`), construits par `scripts/build-dual.mjs`. Deux conséquences à
  ne pas défaire : un import relatif porte son extension (`./patch.js`), sinon
  Node refuse la branche ESM ; et les configurations jest ont un
  `moduleNameMapper` qui la retire, puisque jest lit le TypeScript.
- La publication est dans `scripts/publish.sh`, appelé par `release-flow` avant le
  push. Ne pas recréer de workflow sur `push: tags` : il republierait ce qui l'est déjà.
  Si Maven passe et npm échoue, la version est sur Central mais rien n'est poussé :
  relancer réessaierait la même version, que Central refuse — publier npm à la main.
- **Le paquet Angular se publie depuis `packages/angular/dist`**, pas depuis la
  racine du workspace : ng-packagr écrit le vrai manifeste (FESM, typings, carte
  d'exports) dans `dist`, et c'est ce dossier qui *est* le paquet. Publié par
  `--workspace`, il embarque les sources et rien qui se résolve — les 0.1.0,
  0.1.1 et 0.2.0 en ont fait les frais, et rien ne le voyait parce que le site
  de doc consomme déjà `dist`.
- **RELEASE_NOTES.md** : n'écrire que dans la section du haut (celle que
  `release.yml` n'a pas encore refermée). Ne jamais toucher la ligne d'en-tête.
- **La conformité passe avant toute nouvelle implémentation**, pas après.
- Pas d'option « au cas où » : chaque option est une promesse à tenir dans les
  trois implémentations et un scénario de conformité de plus.
- Éviter `unknown` dans les types publics quand un type plus précis existe
  (`JsonValue` a été introduit pour ça).

## 6. Commandes

```bash
npm install                      # workspaces npm à la racine
npm run build                    # protocol → mock → nestjs → angular (ordre imposé : nestjs/angular importent protocol construit)
npm test                         # les quatre paquets
npm test -w @softwarity/livewire # un seul

cd go && go vet ./... && go test -race ./...

cd quarkus && ./mvnw verify      # le diff, la signature, le registre

cd rust && cargo fmt --check && cargo clippy --all-features --all-targets -- -D warnings && cargo test --all-features

# Le site consomme les paquets construits : `npm run build` à la racine d'abord.
cd docs && npm ci && npm start   # le site, avec la démo, sur :4200
cd docs && npm run build         # ce que fait deploy-doc.yml (avec --base-href /livewire/)
```

Le job Go de la conformité TypeScript compile un binaire (`go build` puis
exécution) — `go run` laissait un processus parent et faisait pendre jest deux
minutes. La suite se saute d'elle-même là où Go est absent.

Idem côté Quarkus : `quarkus-server.spec.ts` lance `./mvnw package` puis le
fast-jar de `quarkus/conformance` sur un port libre, et attend que le port
accepte une connexion (l'événement de démarrage de Quarkus passe avant que le
serveur HTTP écoute). Sautée là où `java` est absent.

Idem côté Rust : `rust-server.spec.ts` fait `cargo build --example conformance
--features axum` puis lance le binaire (pas `cargo run`, même raison que Go).
Sautée là où `cargo` est absent. Sur ce poste, rustup vient de Homebrew sans ses
proxys : `cargo` n'est pas dans le `PATH`, il faut
`~/.rustup/toolchains/stable-aarch64-apple-darwin/bin` devant.

## 7. Ce qui reste

**Niveau 2** : `command(name, payload)` avec accusé et `notify(topic, payload)`.
Détail et justification dans TODO §5.

Tout le reste — README, doc, CI, conformité, publication — est fait.

### Releaser

Chaque run vert de `main.yml` sur `main` finit par le job **Release (approve to
publish)** : l'approuver (*Review deployments*), commentaire vide = `patch`, sinon
`minor` ou `major`. `[skip release]` dans le message de commit n'en propose pas. Le
reste est automatique : les quatre paquets, les poms, le crate et les deux lockfiles
passent au numéro, `## NEXT RELEASE` prend la version, `scripts/publish.sh` publie sur
Maven Central puis npm (sans jeton : trusted publishing), et seulement ensuite le
commit, `vX.Y.Z` et `go/vX.Y.Z` (le module Go) sont poussés et la Release créée.

Trois pièges déjà payés, tous dans les workflows :

- `version-all.mjs` doit toucher les **devDependencies** — le mock en est une
  pour les deux serveurs, et une version laissée derrière envoie npm chercher au
  registre ce qui est dans le workspace : tous les `npm ci` du dépôt tombent.
- Le bump passe **avant** le build : le site de doc verrouille la version écrite
  dans la sortie de build des paquets.
- Publier, c'est `npm ci` → **`npm run build`** → `npm test`. Un paquet nomme son
  voisin par son nom npm, qui résout vers un `dist/` que le build seul produit.
