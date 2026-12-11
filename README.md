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
  tunnel.js      relais WebSocket → TCP vers le broker (testé)
  config.js      lecture de config.local.json et des variables d'environnement (testé)
public/js/
  core/          logique sans interface
    library.js   emplacements, analyse des fichiers, cache, import
    metadata.js  lecture ID3v1/v2, FLAC, OGG (sans dépendance, testé)
    network.js   client MQTT : présence, catalogue, envoi et réception de fichiers
    protocol.js  topics, trames binaires, validation des données reçues (testé)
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

### Protocole MQTT

Tout est rangé sous `spotifake/v1/` pour ne pas se mélanger avec les autres projets du broker partagé.

| Topic | Contenu | Retenu |
| --- | --- | --- |
| `presence/<id>` | `{ name, trackCount }` — message vide = hors ligne | oui |
| `catalog/<id>` | `{ tracks: [ … ] }` — métadonnées uniquement, jamais de chemin local | oui |
| `to/<id>/req` | demandes : `{ t: 'get-file', from, id, req }` ou `{ t: 'get-covers', from, ids }` | non |
| `to/<id>/cover/<expéditeur>` | `{ id, data }` — pochette JPEG en data-URL | non |
| `to/<id>/file/<expéditeur>/<req>` | trames binaires d'un fichier | non |

- **Présence** : à la connexion on publie `presence/<id>` ; un *testament* MQTT l'efface si la connexion tombe brutalement.
  Comme ces messages sont retenus, un nouvel arrivant voit immédiatement tout le monde.
- **Fichier** : une trame = 1 octet de type (`0` en-tête, `1` morceau, `2` fin, `3` erreur) puis le contenu.
  Les fichiers sont envoyés par morceaux de 48 Ko numérotés (8 en vol, accusés QoS 1) et réassemblés puis vérifiés
  (nombre de morceaux et taille) à l'arrivée.
- **Sécurité** : tout ce qui vient d'un autre pair est validé (types, longueurs, noms de fichiers, identifiants de topic).
