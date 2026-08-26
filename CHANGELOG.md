# Changelog

Les versions suivent [SemVer](https://semver.org/lang/fr/). Chaque tag `vX.Y.Z`
publie l'image correspondante sur
[Docker Hub](https://hub.docker.com/r/smeagolworms4/claim-game-auto).

## 1.2.0 — 2026-08-26

L'application parle six langues.

### Ajouté

- **Interface, journal et notifications en français, anglais, espagnol, italien,
  portugais et allemand.** La langue se choisit en haut des réglages, ou se fige
  avec `APP_LANGUAGE` ; sans rien, elle est déduite de `LOCALE` (`fr-FR` → `fr`).
  Le changement s'applique tout de suite au journal et aux notifications, et
  recharge la page pour que rien ne reste à moitié traduit.
- **Un dictionnaire JSON par langue** dans `src/locales/`, chargé une fois au
  démarrage et servi au navigateur par `GET /api/i18n` : interface et serveur
  lisent le même fichier, donc ils ne peuvent pas diverger sur une formulation.
  Une clé manquante retombe sur l'anglais au lieu de casser la page. Ajouter une
  langue = un fichier de plus et son code dans `LANGUAGES` (`src/config.js`).

### Modifié

- Les dates de l'interface suivent la langue choisie (`fr-FR`, `de-DE`…) au lieu
  d'un `fr-FR` codé en dur.
- Les statuts de notification enregistrés dans l'historique sont désormais des
  clés (`sent`, `partial`) traduites à l'affichage, et non plus du texte français
  figé au moment de l'envoi.

## 1.1.0 — 2026-08-14

Un passage bloqué n'immobilise plus rien : ni les autres jeux, ni les autres
stores, ni l'interface.

### Corrigé

- **Un jeu bloqué n'emporte plus les suivants.** Chaque claim est borné dans le
  temps (`CLAIM_TIMEOUT`, 180 s par défaut) ; au dépassement l'offre est marquée
  « à faire à la main », une demande d'intervention part, et le passage continue.
  La page est recréée avant le jeu suivant : le tunnel d'achat Epic (iframe +
  modale) restait ouvert par-dessus et le jeu d'après héritait de l'écran bloqué.
- **Les boutons ne se figent plus pendant une tâche.** Le verrou fait la queue au
  lieu de répondre « occupé » : une action demandée pendant une autre démarre
  ensuite, et l'interface affiche ce qui attend son tour au lieu de tout griser.
- **Le déblocage est prioritaire.** « Connexion » et « Débloquer dans le VNC »
  interrompent la tâche en cours — c'est justement elle qui s'est fait bloquer.
  Le lien reçu en notification renvoyait une erreur « occupé » pile au moment où
  il servait.
- **Les captchas silencieux sont enfin notifiés.** Les demandes d'intervention se
  dédoublonnaient par store : une session expirée détectée en début de passage
  masquait le captcha rencontré ensuite. Le dédoublonnage se fait maintenant par
  store *et* motif. Le statut `unknown` (« confirmation non détectée » chez Epic,
  symptôme d'une modale ou d'un hCaptcha muet) déclenche lui aussi une demande.
- **Steam ne remonte plus que des offres à durée limitée.** Le prix est recoupé
  via `appdetails` : seul un jeu payant affiché à -100 % est retenu. Un
  free-to-play n'a rien à réclamer, il n'est plus annoncé.

### Ajouté

- **Jeux Steam à surveiller** (`STEAM_EXTRA_APPS`, ou le champ correspondant dans
  les réglages) : ids ou URLs de fiches, pour rattraper une offre très courte que
  la recherche du store ne montre pas. Même vérification -100 %, donc pas de
  free-to-play réclamé par erreur.
- Détection Steam élargie : pagination de la recherche, préférences de contenu
  ignorées (un jeu violent ou adulte n'est plus filtré), packages pris en compte.
- `STEP_TIMEOUT` : même garde-fou pour la vérification de session et la détection.

### Modifié

- **Les notifications ne contiennent plus qu'un seul lien : celui de
  l'interface.** Une liste de liens boutique jeu par jeu était pénible à
  exploiter depuis un téléphone ; on ouvre claim-auto, et de là chaque jeu a son
  lien, son statut, sa capture et son bouton de déblocage.

## 1.0.1 — 2026-08-07

- Claim Steam réparé : la licence gratuite est postée directement, le bouton du
  site ne répondant plus au clic.
- Relance des demandes d'intervention non levées, et trace des notifications
  envoyées dans l'historique.
- Tunnel d'achat Epic franchi de bout en bout, archivage des clés, VNC protégé
  par l'authentification.
- Envoi ntfy corrigé (titres accentués) et échecs de notification remontés.
- Activation des clés Legacy Games et destination des offres Luna affichée.

## 1.0.0

Première version : détection et claim automatiques sur Epic, Steam, GOG et
Prime Gaming / Luna, interface web, VNC à la demande, notifications par
catégorie, image Docker multi-architecture.
