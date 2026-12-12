# NVR Web Cameras

Schlanke Browser-App für die Live-Ansicht und Archivsuche von **SANNCE-/JUAN-basierten NVRs** (KP2P-Protokoll) und optional **UniFi-Protect**-Kameras – ohne Hersteller-App, ohne Plugin, ohne Cloud. Gedacht für den Betrieb im eigenen LAN hinter einem vorhandenen Apache.

- **Live-Ansicht** jeder NVR-Kamera direkt im Browser: KP2P über WebSocket, H.265-Decodierung mit WebCodecs
- **UniFi-Protect-Livebilder** über einen kleinen Node-Dienst. Der API-Schlüssel und die RTSPS-Adressen bleiben auf dem Server.
- **PTZ-Positionen** für schwenkbare UniFi-Kameras: Die in Protect gespeicherten Positionen lassen sich direkt im Livebild anfahren. Zeigt die Seite nur eine Kamera, liegen sie als Leiste am unteren Bildrand; im Raster mit mehreren Kameras öffnet ein kleiner Knopf in der Kachel die Auswahl. Freies Schwenken und Zoomen bietet die Integrations-API von Protect nicht an, nur gespeicherte Positionen.
- **UniFi-Protect-Archiv** über Home Assistant (Integration „UniFi Protect“): Ereignisse mit Art (Person, Fahrzeug, Tier, Bewegung …) und Vorschaubild erscheinen in derselben Archivliste wie die NVR-Aufnahmen. Das Video (bei Protect 4K/AV1) wird serverseitig in H.264 umgewandelt.
- **Archiv** als eigene Ansicht (Umschalter Live/Archiv, die Live-Streams pausieren dort): ganzer Tag auf einen Blick, Tag vor/zurück, Filter nach Kamera und Art, großer Player mit ausblendenden Overlays, automatisch weiter zur nächsten Aufzeichnung, Geschwindigkeit 0,25× bis 4×, Vollbild (auch per Doppelklick), **Download** der Aufnahme als MP4 (bei langen Aufnahmen der aktuelle Abschnitt). **Mehrere Kameras gleichzeitig:** Mit ⊞ laufen alle ausgewählten Kameras, die zur selben Zeit etwas aufgenommen haben, synchron nebeneinander (je Dienst höchstens zwei Clips, also bis zu vier Bilder). **Zeitstrahl** mit einer Spur je Kamera (ziehen, zoomen per Mausrad oder zwei Fingern, antippen zum Abspielen; grau = Daueraufnahme, farbig = Ereignisse) oder **Galerie** mit Vorschaubildern. Vorschaubilder je Aufzeichnung, Springen an jede Stelle, korrekte Uhrzeit trotz NVR-Zeitstempeln in Ortszeit. Suche und Wiedergabe laufen im Dienst `cameras-archive`, die Clips werden dort in browserfreundliches MP4 umgewandelt.
- **Als App installierbar** (Web-App-Manifest und Icon): im Browser „Zum Home-Bildschirm“ bzw. „App installieren“.
- Kameras einzeln oder alle zusammen einschalten. Welche beim Öffnen an sind, legen `defaultNvrChannels` und `defaultUnifi` in `config.js` fest (`'all'` oder weggelassen: alle). Ein Tipp auf eine Kachel zeigt nur diese Kamera, ein weiterer Tipp auf die einzige Kachel schaltet wieder alle ein. Die Seite öffnet in der Live-Ansicht; mit `startMode: 'archive'` in `config.js` oder `#archiv` am Ende der Adresse startet sie im Archiv. Verbindungen starten erst beim Einschalten und schließen, wenn der Tab ausgeblendet wird.
- Die UniFi-Qualität passt sich der Zahl der gleichzeitig geöffneten Kameras an: eine Kamera nutzt den hohen Protect-Kanal, zwei bis drei den mittleren, ab vier den niedrigen. H.264-Kanäle gehen unverändert durch und kosten den Server kaum etwas, nur AV1-Kanäle werden umgerechnet. Dafür in Protect die Kanäle „medium“ und „low“ einschalten (Kamera → Einstellungen → RTSP, oder per Integrations-API `POST …/cameras/{id}/rtsps-stream` mit `{"qualities":["high","medium","low"]}`). Ohne sie wird jedes Bild aus dem hohen Kanal kleingerechnet.
- Statusleuchte je Kamera: grün nur bei tatsächlich empfangenen Bildern
- Einbettbar in Home Assistant (Webseiten-Karte oder iFrame-Panel)

> **Hinweis:** Dieses Projekt steht in keiner Verbindung zu SANNCE, JUAN, Ubiquiti oder anderen Herstellern. Alle Marken gehören ihren Inhabern. Das KP2P-Protokoll wurde zur Interoperabilität mit eigenen Geräten nachvollzogen. Der im Code enthaltene AES-Schlüssel ist eine feste Konstante der Hersteller-Firmware und kein Geheimnis dieser Installation. Nutze die App nur mit **deinen eigenen Geräten** und auf eigenes Risiko.

## Aufbau

```
public/            Browser-App (statisch, von Apache ausgeliefert)
  config.example.js  → kopieren nach config.js (Kameras, NVR-Adresse, Reihenfolge)
  setup.js           baut die Kamera-Schalter aus der Config
  mode.js            Umschalter Live/Archiv (#live / #archiv)
  app.js             NVR-Live (KP2P/WebSocket, WebCodecs)
  unifi.js           UniFi-Protect-Live
  recordings.js      Archiv: Tagesliste, Filter, Galerie und Wiedergabe (archive.css)
  timeline.js        Zeitstrahl des Archivs (Canvas)
  stream.js          spielt die MP4-Streams der Dienste ab (auf iPhone/iPad über Media Source)
archive/           Node-Dienst: Tagessuche am NVR, Archivclips per KP2P → ffmpeg → MP4, Vorschaubilder,
                   Live-Standbilder (/snapshot?channel=N, z. B. fürs Walltablet),
                   optional KI-Nachtanalyse (analysis.mjs) mit Übergabe an Home Assistant
unifi/             Node-Dienst: Live (Protect-API → RTSPS → ffmpeg → MP4) und Archiv (Home Assistant → ffmpeg → MP4)
deployment/        Beispiele für Apache-vHost und Docker-Compose
```

Apache stellt die statischen Dateien bereit und leitet über Proxys weiter:

| Pfad | Ziel |
|---|---|
| `/kp2p/` | WebSocket zum NVR, Port 10000 |
| `/archive/` | Dienst `cameras-archive` |
| `/unifi-live/` | Dienst `cameras-unifi` |

Mit `?tablet` in der Adresse (z. B. `…/cameras/?tablet#archiv`) zeigt die Seite nur das Archiv, spielt immer nur eine Kamera ab und blendet Download und Live-Umschalter aus. So bettet das Walltablet das Archiv ein; dessen Adresse muss dafür in `frame-ancestors` des Apache-vHosts stehen.

## Einrichtung

1. Repository in den Ordner `cameras/` neben deiner `docker-compose.yml` klonen.
2. `public/config.example.js` nach `public/config.js` kopieren. Darin NVR-Adresse, Zugang, Kanäle, Namen und Symbole eintragen, außerdem die UniFi-Kameras, die Reihenfolge der Schalter und die Vorauswahl.
3. `deployment/apache-cameras.conf.example` nach `deployment/apache-cameras.conf` kopieren. Hostname, Zertifikat, NVR-IP und gegebenenfalls die Home-Assistant-Adresse anpassen. Nötig sind die Apache-Module `ssl`, `proxy`, `proxy_http`, `proxy_wstunnel` und `headers`.
4. Die Dienste aus `deployment/docker-compose.override.example.yml` in deine Compose-Datei übernehmen:
   - `cameras-archive` braucht `NVR_HOST` und optional `NVR_USER`/`NVR_PASSWORD`, `NVR_CHANNELS` (Standard `0,1,2,3`) und `NVR_TIMEZONE` (Standard `Europe/Berlin`). Vorschaubilder liegen im Volume unter `/cache` und werden nach `THUMB_DAYS` Tagen (Standard 30) gelöscht. Für Bewegungs- und Alarmaufnahmen von heute und gestern entstehen sie im Hintergrund (`THUMBS_BACKGROUND=0` schaltet das ab), eine Wiedergabe hat immer Vorrang.
   - `cameras-unifi` braucht `PROTECT_BASE_URL`, `PROTECT_API_KEY` und `UNIFI_CAMERAS="schluessel=ProtectKameraId,..."`. Optional begrenzt `UNIFI_MAX_LIVE` die gleichzeitigen Live-Streams aller Betrachter (Standard 12). Die Schlüssel müssen zu den `unifi`-Einträgen in `config.js` passen. Die Kamera-IDs liefert die Protect-Integrations-API unter `/proxy/protect/integration/v1/cameras`. Für PTZ-Kameras legt `UNIFI_PTZ_PRESETS="schluessel=0|1|2,..."` fest, welche Positionen die Seite anfahren darf; dieselben Slots stehen mit Namen als `presets` beim jeweiligen `unifi`-Eintrag in `config.js`. Die Slots zählen ab 0 (die Protect-App zeigt sie ab 1), `-1` ist die Grundstellung. Die Liste der Positionen liefert die API nicht, sie wird von Hand eingetragen. Für das UniFi-Archiv zusätzlich `HA_BASE_URL` und `HA_TOKEN` (langlebiges Zugriffstoken) eines Home Assistant mit eingerichteter UniFi-Protect-Integration.
5. `docker compose up -d --build` ausführen und die Seite im LAN öffnen. Werden die Dienste später neu gebaut, danach Apache neu laden (`apachectl -k graceful`): Apache merkt sich die Container-Adressen, und neu erstellte Container können ihre Adressen getauscht haben.

Ohne UniFi Protect lässt du `cameras-unifi`, den Proxy `/unifi-live/` und die `unifi`-Einträge der Config einfach weg.

## KI-Nachtanalyse (optional)

`cameras-archive` kann die Bewegungsclips jeder Nacht per KI einordnen: Außenkameras nach Tier, Person, Fahrzeug oder Fehlalarm, Nistkästen nach „belegt von–bis“ und Vogelart, dazu auffällig lange Clips. Kameras, Masken und Bildbeschreibungen stehen in `archive/analysis.json` (Vorlage `analysis.example.json`). Zugang über `OPENAI_API_KEY` sowie `HA_BASE_URL`/`HA_TOKEN`; das Ergebnis geht an das HA-Skript `script.nvr_nachtanalyse_uebernehmen`. Ohne diese Angaben läuft das Archiv wie bisher.

### Nistkästen: nur geprüfte Zustände

Belegt oder leer gilt nur, was ein geprüftes Bild zeigt. Ungeprüfte Clips bekommen keine Einordnung.

- **Dämmerung** (abends bis 150 min nach Sonnenuntergang, morgens ab 120 min vor Sonnenaufgang): Jeder Clip wird am Ende geprüft. Bei einem Wechsel wird zusätzlich der Anfang geprüft. So ergeben sich Einflug und Ausflug auf den Clip genau.
- **Nachts bei Belegung:** Ein Livebild wird im einstellbaren Intervall geprüft, dazu jeder sehr lange Clip mit drei Bildern (u. a. auf fremde Tiere wie Marder). Kurze Clips bleiben „nicht geprüft“.
- **Nachts ohne Belegung:** Jeder Clip wird geprüft.
- **Bestätigung:** Ein Wechsel gilt erst nach einer zweiten Beobachtung. Eine einzelne Fehlerkennung, die die Bestätigung widerlegt, wird verworfen.
- **Aufnahmelücken:** Lücken ab 10 min (z. B. NVR aus) werden erkannt. Betroffene Zeiten heißen dann „spätestens“.
- **Bildbudget:** Je Nistkasten 30 %, für die Außenkameras 20 %, der Rest steht allen frei. Verbrauch und Kosten stehen im Ergebnis (`ki_bilder`, `ki_kosten_usd`). Lehnt OpenAI ab (HTTP 429), steht das in `ki_status`; geraten wird nichts.

**Einstellungen (HA-Helfer):**

| Helfer | Bedeutung |
|---|---|
| `input_number.nvr_ki_max_bilder` | Bilder je Nacht |
| `input_number.nvr_vogelhaus_intervall_nacht` | Livebild-Intervall nachts in min (Standard 30) |
| `input_number.nvr_vogelhaus_takt_daemmerung` | Takt in der Dämmerung in min (Standard 2) |
| `input_number.nvr_vogelhaus_lang_minuten` | „Sehr lang“ im Nistkasten in min (Standard 3) |

Einflug und fremde Tiere meldet der Dienst sofort über das HA-Skript `script.nvr_vogelhaus_ereignis` (Umgebungsvariable `HA_EVENT_SCRIPT`). Das Skript löst das Ereignis `nvr_vogelhaus` aus.

Meldet eine Prüfung ein fremdes Tier, prüft die KI ein zweites Mal genauer (eigene Frage, höhere Auflösung, zwei bzw. drei Bilder aus demselben Clip oder ein neues Livebild). Sofort gemeldet wird nur ein bestätigter Befund. Bestätigt die Gegenprüfung den Verdacht nicht, ist er keine Warnung: Die Berichtszeile nennt ihn nur am Ende („2× Verdacht nicht bestätigt (04:21, 07:38)“), Archivseite und Kalender zeigen ihn mit dem Ergebnis der Gegenprüfung. War keine Gegenprüfung möglich, bleibt er eine Warnung („nicht gegengeprüft“).

Ein einzelnes „leer“, das die nächste Prüfung (Clip oder Livebild) binnen 5 Minuten widerlegt, gilt als Fehlmessung – etwa ein Livebild mitten in einem Clip, dessen Anfangs- und Endbild den Vogel zeigen. Ohne Bewegung kein Ausflug: Ein „leer“ nach einem Vogel zählt nur, wenn seit diesem Vogel eine Bewegungsaufnahme (oder eine Aufnahmelücke) lag – sonst wurde der Vogel nur nicht erkannt (z. B. Livebilder in der Dämmerung). Der erste Clip danach wird dann auch am Anfang geprüft. Folgt auf einen Vogel ein „leer“ (und liegt der Wechsel nicht in einem Clip selbst), prüft die KI das Ende der letzten Bewegung davor genauer: eine Bildfolge aus den letzten Sekunden bis zum allerletzten Bild (Endprüfung, 3–4 Bilder). Bis zur nächsten Bewegung ändert sich nichts – abweichende Prüfungen dazwischen (meist Livebilder) gelten als Fehlmessung, in beide Richtungen. Zeigt das Ende den leeren Kasten, ist der Vogel in diesem Clip ausgeflogen (sicher, wenn die KI ihn hinausklettern sieht oder es seit dem letzten Vogel die einzige Bewegung war); sonst wird die Bewegung davor geprüft. Kohl- und Blaumeise sind auf den Nachtbildern nicht sicher zu unterscheiden; angezeigt wird deshalb „Meise“ (andere Arten unverändert, die KI-Antworten bleiben im Zwischenspeicher wie sie sind).

**Alte Nächte neu berechnen** (nur der Kalender wird neu geschrieben): Lege `/cache/analysis/nachrechnen.json` mit `{"daten": ["2026-11-28", …]}` an. Der nächste Lauf rechnet die Nächte neu und löscht die Datei.

**Tests:** `node --test archive/test/analysis.test.mjs`

### Im Archiv

Im Archiv erscheinen die Ergebnisse direkt:

- In der Liste steht die KI-Einordnung neben jeder ausgewerteten Aufzeichnung. Tiere, Personen und Fahrzeuge zählen außerdem zu den passenden Filtern.
- Im Zeitstrahl ist ein belegter Nistkasten bis zur letzten Bestätigung gelb hinterlegt. Ist der Ausflug nicht ermittelt, geht es schraffiert weiter.
- Befunde wie „Marder am Kasten“ sind rote Marker im Zeitstrahl.
- Auffällig lange Clips tragen eine orange Kappe und ein ⚠️ in Liste und Galerie.

### Direkt zu einer Aufnahme springen

`/cameras/#archiv&date=2026-11-28&t=1795887390&cam=nvr:3` öffnet den Tag, wählt die Kamera aus und spielt die Aufnahme zu diesem Zeitpunkt ab. `t` ist in Unix-Sekunden angegeben; fehlt es, öffnet sich nur der Tag. Der Nachtbericht in Home Assistant verlinkt so auf seine Clips.

Mit `cams=` statt `cam=` zeigt das Archiv genau diese Kameras (alle anderen werden abgewählt), spielt die Aufnahme der ersten zum Zeitpunkt `t` und zoomt den Zeitstrahl auf ±15 Minuten darum, z. B. `#archiv&date=2026-11-29&t=1795970000&cams=unifi:einfahrt,unifi:hof,nvr:0,unifi:wiese,nvr:2`. So verlinken die Bewegungsmeldungen der Einfahrt.

## Tastatur im Archiv

| Taste | Wirkung |
|---|---|
| Leertaste, K | Abspielen/Pause |
| ← / → | frühere/spätere Aufzeichnung |
| Umschalt+← / →, J / L | 10 s zurück/vor |
| < / > (auch , / .) | langsamer/schneller |
| M | mehrere Kameras gleichzeitig ein/aus |
| F | Vollbild |
| D | Aufnahme herunterladen |
| G | Zeitstrahl/Galerie |
| + / − | Zeitstrahl zoomen |
| Bild↑ / Bild↓, T | Tag zurück/vor, heute |

## Browser

Der NVR-Live-Player erwartet H.265-Streams. Dafür braucht der Browser WebCodecs mit HEVC-Unterstützung, also aktuelle Versionen von Safari, Chrome oder Edge mit Hardware-Decoder. Die Seite muss über HTTPS laufen (sicherer Kontext).

UniFi-Livebilder und das Archiv kommen als fortlaufende MP4-Streams. Chrome, Edge und Firefox spielen sie direkt ab. Safari auf iPhone und iPad (und jeder andere Browser unter iOS) braucht dafür Media Source: auf dem iPhone ab iOS 17.1, auf dem iPad schon länger. Mit `?mse` in der Adresse lässt sich dieser Weg auch in anderen Browsern ausprobieren. Auf dem iPhone gibt es kein echtes Vollbild für Seitenelemente, dort füllt das Bild stattdessen das ganze Browserfenster.

**In Home Assistant eingebettet:** Ein eingebetteter Rahmen zählt nur als sicher, wenn auch Home Assistant selbst über HTTPS geöffnet ist. Läuft die Home-Assistant-App über `http://…:8123`, fehlen Verschlüsselung und H.265-Decoder, und die NVR-Livebilder zeigen einen Hinweis. Abhilfe: Home Assistant (auch in der App als interne URL) über HTTPS öffnen.

## Sicherheit

- Nur im **LAN** betreiben und den Port am Router **nicht** weiterleiten. Am besten bindest du ihn an die LAN-Adresse des Hosts.
- `config.js` wird an den Browser ausgeliefert. Die NVR-Zugangsdaten darin sieht also jeder, der die Seite öffnen kann. Lege dafür am NVR möglichst einen eigenen Benutzer an, der nur ansehen darf.
- Der Apache-Proxy gibt vom NVR nur den Live-Stream frei. Die HTTP-API des NVR ist nicht erreichbar, die Archivsuche läuft im Dienst `cameras-archive`.
- Der UniFi-API-Schlüssel und das Home-Assistant-Token gehören in eine `.env`-Datei auf dem Server und nie ins Repository. Beide bleiben im Dienst, der Browser sieht sie nicht.

## Lizenz

MIT, siehe [LICENSE](LICENSE).
