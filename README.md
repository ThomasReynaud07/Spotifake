# Spotifake

```
███████╗██████╗  ██████╗ ████████╗██╗███████╗ █████╗ ██╗  ██╗███████╗
██╔════╝██╔══██╗██╔═══██╗╚══██╔══╝██║██╔════╝██╔══██╗██║ ██╔╝██╔════╝
███████╗██████╔╝██║   ██║   ██║   ██║█████╗  ███████║█████╔╝ █████╗
╚════██║██╔═══╝ ██║   ██║   ██║   ██║██╔══╝  ██╔══██║██╔═██╗ ██╔══╝
███████║██║     ╚██████╔╝   ██║   ██║██║     ██║  ██║██║  ██╗███████╗
╚══════╝╚═╝      ╚═════╝    ╚═╝   ╚═╝╚═╝     ╚═╝  ╚═╝╚═╝  ╚═╝╚══════╝
```

> **BitRuisseau** — médiathèque audio partagée via un broker MQTT, dans le navigateur.

## Démarrage

```bash
npm install
cp config.example.json config.local.json   # puis renseigner l'utilisateur et le mot de passe du broker
npm start                                   # http://localhost:3000
npm test                                    # tests unitaires (node --test)
```

`config.local.json` n'est jamais commité (voir `.gitignore`). Il contient l'adresse du broker, son port (1883)
et les identifiants. Les variables d'environnement `MQTT_HOST`, `MQTT_PORT`, `MQTT_USER` et `MQTT_PASS` ont la priorité.

Navigateur recommandé : **Chrome, Edge ou Opera** (File System Access API : les dossiers sont mémorisés entre deux visites).
Firefox et Safari fonctionnent en mode dégradé : les dossiers doivent être resélectionnés à chaque visite.

> ⚠️ L'application doit être ouverte via `http://localhost` (contexte sécurisé exigé par le navigateur pour l'accès aux dossiers).
> Chaque poste lance donc son propre `npm start`, et tous se retrouvent sur le même broker MQTT.

### Firefox et Safari : dossiers lus par le serveur

Ces navigateurs ne permettent pas d'ouvrir un dossier depuis la page. Spotifake utilise alors le serveur (qui tourne sur
votre machine) : « Ajouter un dossier » ouvre un sélecteur alimenté par `/api/fs/browse`, le chemin est mémorisé dans
`folders.local.json` (ignoré par git) et la page lit les fichiers en HTTP. Plus d'autorisation à redonner, plus de dossier à
resélectionner. Chrome et Edge continuent d'utiliser l'accès direct du navigateur.
Cette API n'est accessible que depuis la machine locale (adresse source + nom d'hôte + origine), ne sert que des fichiers
audio situés dans un dossier enregistré et ignore les liens symboliques.

## Fonctionnalités

| Cas d'utilisation (CDC) | Où |
| --- | --- |
| Premier démarrage / redémarrages | Écran d'accueil (nom + dossiers), puis bandeau « Autoriser l'accès » si le navigateur le redemande |
| Emplacements des contenus locaux | *Emplacements & réglages* : ajout, retrait, choix du dossier qui reçoit les imports |
| Consultation des contenus locaux | *Ma médiathèque* : Titre, Artiste, Album, Année, Durée, Taille — tri par colonne, recherche |
| Médiathèques disponibles sur le réseau | Barre latérale, section « Sur le réseau » |
| Consulter une médiathèque distante | Clic sur un pair |
| Importer un son distant | Bouton « Importer » (écrit dans `<dossier>/Importés/`) |
| Jouer les contenus | Double-clic / barre de lecture, aléatoire, répétition, touches multimédia |
| Playlists (en plus du CDC) | Section « Playlists » : nom, description, image, ajout depuis chaque titre, glisser-déposer pour réordonner |

## Architecture

```
server/
  server.js      serveur HTTP statique, /api/config, tunnel /mqtt
  fsapi.js       API /api/fs : lecture des dossiers par le serveur (Firefox, Safari)
  tunnel.js      relais WebSocket → TCP vers le broker (testé)
  config.js      lecture de config.local.json et des variables d'environnement (testé)
public/js/
  core/          logique sans interface
    library.js   emplacements, analyse des fichiers, cache, import
    metadata.js  lecture ID3v1/v2, FLAC, OGG (sans dépendance, testé)
    network.js   client MQTT : présence, catalogue, envoi et réception de fichiers
    protocol.js  enveloppe BitRuisseau, catalogue, découpage des fichiers, validation (testé)
    playlists.js playlists persistantes (testé)
    player.js    file de lecture, aléatoire, répétition
    db.js        IndexedDB (réglages, cache, dossiers mémorisés, playlists)
  ui/            interface (vues, composants, tableau, lecteur)
  main.js        démarrage, navigation, actions transverses
test/            tests unitaires
```

**Pourquoi un tunnel ?** Le broker n'accepte que du MQTT « brut » (port 1883), qu'un navigateur ne peut pas ouvrir.
Le serveur Node relaie donc les octets du navigateur vers le broker sans les lire ; la librairie `mqtt` tourne dans
le navigateur et parle directement au broker à travers ce tunnel.

### Protocole BitRuisseau (MQTT)

Protocole commun de la classe : un seul topic, **`elchoco/bitruisseau`** (QoS 1, jamais retenu), et une enveloppe
`{ v, id, from, to, ts, type, payload }`. `to` vaut l'identifiant du destinataire ou `*` ; un nœud ignore ses propres
messages et ceux adressés à un autre.

| `type` | De → à | `payload` |
| --- | --- | --- |
| `announce-presence` | nœud → `*` | `{ name, count }` |
| `catalog-request` | nœud → `*` ou nœud | `{}` |
| `catalog-response` | nœud → demandeur | `{ media: [{ name, title, artist, year, duration, size }] }` |
| `file-request` | demandeur → nœud | `{ name, direct? }` |
| `file-response` | nœud → demandeur | `{ name, size, data }` (fichier ≤ 760 Kio, base64) |
| `file-chunk` | nœud → demandeur | `{ name, size, index, count, data }` (morceaux de 512 Kio) |

- `duration` en millisecondes, `size` en octets, `year` = 0 si inconnue. Un média est identifié par son nom de fichier.
- **Pas de message de départ** : on s'annonce toutes les 10 s, et un nœud muet depuis 45 s disparaît de la liste.
- **Limites** : 1000 titres par catalogue, 1 Mio par message. Contrat BitRuisseau v2 : **plus de limite de taille de fichier**. Les gros fichiers sont lus et envoyés morceau par morceau, et reçus sans être recopiés en un seul tampon.
- **Topic personnel** : on s'abonne aussi à `elchoco/bitruisseau/<notre id>` et on met `direct: true` dans nos `file-request` ; le fichier arrive alors sur ce topic, sans encombrer les autres abonnés. Quand on nous demande un fichier avec `direct`, on répond sur le topic personnel du demandeur, sinon sur le topic commun (nœuds restés en v1).
- Un fichier introuvable ne reçoit **aucune réponse** : le demandeur abandonne après 30 s sans nouvelles.
- **Version** : la section BitRuisseau du contrat garde `v = 1` dans l'enveloppe, même pour son contrat v2 (la retraite de la v1 d'El Choco ne la concerne pas). On accepte `v` de 1 à 3.
- **Sécurité** : tout ce qui vient d'un autre nœud est validé (types, tailles, nombre de morceaux, noms de fichiers).
