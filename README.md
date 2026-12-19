# matrix-agent-mcp

## Zweck

Der MCP-Server verbindet eine laufende Claude-Code-Sitzung über stdio mit Matrix-Räumen. Er liest
Räume, sendet Nachrichten und stellt adressierte Nachrichten erlaubter Absender über Claude Code
„Channels“ in der Sitzung zu. Zusätzlich hält er eine begrenzte Inbox für Sitzungen ohne Channel-Push
bereit.

Der Server gehört zum Matrix-Chat von OpenCloud bei protronic
([protronic/opencloud-compose](https://github.com/protronic/opencloud-compose),
[protronic/web-app-matrix-chat](https://github.com/protronic/web-app-matrix-chat)). Plan und
Entscheidungen stehen in [Issue 1](https://github.com/protronic/matrix-agent-mcp/issues/1).

## Voraussetzungen

- Node.js 24 (`>=24 <25`) und pnpm 11.9.0; die genaue pnpm-Version steht in `package.json` und die
  Abhängigkeiten sind in `pnpm-lock.yaml` festgehalten.
- Ein erreichbarer Matrix-Homeserver und ein Bot-Konto mit Zugriffstoken. Verschlüsselte Räume werden
  nicht unterstützt.
- Für Channel-Push eine interaktive Claude-Code-CLI, angemeldet über claude.ai oder einen
  Console-API-Key. Amazon Bedrock, Google Cloud Agent Platform und Microsoft Foundry werden von der
  Channels-Doku nicht unterstützt. Das Abrufen von Feature-Flags muss aktiviert bleiben.
- Bei claude.ai Team und Enterprise muss eine Owner-Administration `channelsEnabled` aktivieren. Bei
  Console-Organisationen mit verwalteten Einstellungen kann dasselbe gelten. Der Development-Schalter
  umgeht diese Organisationsrichtlinie nicht.

Channels sind eine **Research Preview**: Flag-Syntax und Protokollvertrag können sich ändern. Eigene
Channel-Server sind während der Preview nicht auf der Standard-Allowlist und benötigen den unten
beschriebenen Development-Schalter. Die Flags erscheinen während der Preview nicht in `claude --help`,
funktionieren aber.

Die Doku nennt **keine ausdrückliche Mindestversion von Claude Code für Channels**. Sie beschreibt
stattdessen die Research Preview, die Anmelde- und Organisationsbedingungen und einzelne
Laufzeitverhalten. Eine Versionsnummer ist daher hier nicht als belegte Mindestanforderung aufgeführt;
[Issue #6](https://github.com/protronic/matrix-agent-mcp/issues/6) sieht für die manuelle Abnahme eine
aktuelle Version vor.

Quellen: [Channels](https://code.claude.com/docs/en/channels.md),
[Channels-Referenz](https://code.claude.com/docs/en/channels-reference.md) und
[MCP-Client-Laufzeiten](https://code.claude.com/docs/en/mcp.md#mcp-client-runtimes).

## Bauen

```sh
pnpm install
pnpm run build
```

Im CI lautet der Installationsschritt `pnpm install --frozen-lockfile`. Der Build erzeugt
`dist/index.js`; diesen Einstiegspunkt startet Claude Code als Kindprozess. Ein separates
`start`-Skript gibt es nicht.

## Bot-Konto und Token

Das Konto ist beispielsweise `@claude:<server>`. Der Server fragt die Identität mit `whoami` ab und
leitet den Localpart daraus ab; der Kontoname ist nicht fest im Code eingetragen. Mehrere Sitzungen
können dasselbe Konto mit unterschiedlichen Sitzungsnamen verwenden.

### Konto am Demo-Stack: am 19.12.2026 geprüfter Weg

Der [Plan](https://github.com/protronic/opencloud-compose/blob/feat/matrix-tuwunel/matrix/PLAN.md) und die
[Tuwunel-Konfiguration](https://github.com/protronic/opencloud-compose/blob/feat/matrix-tuwunel/matrix/tuwunel.yml)
beschreiben den Demo-Stack mit Tuwunel 2.1.1 und Keycloak/OIDC; Räume sind unverschlüsselt. Für ein
separates Bot-Konto wurde dort am 19.12.2026 der folgende Weg mit lokalem Passwort geprüft. Keycloak war
nicht beteiligt, die Registrierung blieb abgeschaltet:

1. Ein Administrator des Homeservers schreibt im Admin-Raum `#admins:<server>`:

   ```text
   !admin users create-user <localpart> <passwort>
   ```

   Tuwunel antwortete mit `Created user with user_id: @<localpart>:<server>`. Geprüft wurde mit dem
   Localpart `claude`.
2. Die Anmeldung mit `m.login.password` funktioniert wie im nächsten Abschnitt beschrieben.
   `GET /_matrix/client/v3/login` nannte am Demo-Stack die Flows `m.login.password`, `m.login.sso`,
   `m.login.token` und `m.login.application_service`. Die Antwort auf die Anmeldung enthielt weder
   `refresh_token` noch `expires_in_ms`; das Token galt dort daher, bis das Gerät abgemeldet oder
   gelöscht wurde.
3. Der Anzeigename wurde mit `PUT /_matrix/client/v3/profile/{userId}/displayname` gesetzt.

Der Befehl mit dem Passwort bleibt im Verlauf des Admin-Raums stehen. Deshalb ist ein zufälliges
Passwort zu verwenden, das nur für dieses Konto gilt. Der in Tuwunel v2.1.1 dokumentierte Alias des
Admin-Raums lautet `#admins:<server>`; eine offene Registrierung ist für diesen Weg nicht nötig.

Quellen zum Admin-Weg im Tag `v2.1.1` (Commit
[`a5cef0c`](https://github.com/matrix-construct/tuwunel/commit/a5cef0cbd84a516c4cc4275891abbadfd352ee6b)):
[`src/core/config/admin.rs`](https://github.com/matrix-construct/tuwunel/blob/v2.1.1/src/core/config/admin.rs#L12-L19)
für Alias und Präfix `!admin`,
[`src/admin/user/mod.rs`](https://github.com/matrix-construct/tuwunel/blob/v2.1.1/src/admin/user/mod.rs#L70-L80)
für `CreateUser` mit Benutzername und optionalem Passwort sowie
[`src/main/tests/user_erasure_commands.rs`](https://github.com/matrix-construct/tuwunel/blob/v2.1.1/src/main/tests/user_erasure_commands.rs#L12-L20)
für die Schreibweise `users create-user`.

### Token mit `m.login.password` ausstellen

Für das oben angelegte Bot-Konto lautet die am Demo-Stack geprüfte Matrix-Anmeldung
`POST /_matrix/client/v3/login`. Das folgende Beispiel zeigt ausschließlich Platzhalter:

```sh
curl --fail --silent --show-error \
  --request POST 'https://<homeserver>/_matrix/client/v3/login' \
  --header 'Content-Type: application/json' \
  --data-binary '{
    "type": "m.login.password",
    "identifier": {
      "type": "m.id.user",
      "user": "<localpart-oder-vollstaendige-matrix-id>"
    },
    "password": "<passwort>",
    "initial_device_display_name": "matrix-agent-mcp"
  }'
```

Die erfolgreiche Antwort enthält `access_token`, `user_id` und `device_id`. Das Token gehört zu diesem
Gerät. Details stehen in der
[Matrix-Spezifikation zum Login](https://spec.matrix.org/latest/client-server-api/#post_matrixclientv3login).

Das Beispiel ist eine Protokolldarstellung, keine Aufforderung, echte Werte in eine geteilte Shell-
History zu kopieren. Passwort und Antwort über eine verdeckte Eingabe beziehungsweise einen Secret-
Store behandeln. Das Zugriffstoken kommt für den Server ausschließlich aus `MATRIX_ACCESS_TOKEN` in der
Umgebung. Es gehört nicht in Shell-History, Dateien im Repository, Issues, Protokolle, Werkzeugantworten
oder URLs; die Login-Antwort ist ebenfalls geheim und nicht für Terminalmitschriften oder Logs bestimmt.

**Gemeinsames Gerät:** Alle Sitzungen, die dasselbe Token erhalten, teilen sich Konto und Gerät. Nicht
für jede Sitzung mit derselben `device_id` neu anmelden. Ein `/logout` dieses Geräts macht das Token für
alle diese Sitzungen ungültig.

## Konfiguration

Alle `MATRIX_*`-Variablen werden beim Prozessstart gelesen; eine Änderung erfordert einen Neustart.

| Variable | Vorgabe | Bedeutung und Grenzen |
| --- | --- | --- |
| `MATRIX_HOMESERVER_URL` | **Pflicht**, keine Vorgabe | Basis-URL des Homeservers als gültige `http:`- oder `https:`-URL. Eingebettete Benutzername/Passwort-Angaben sind unzulässig. |
| `MATRIX_ACCESS_TOKEN` | **Pflicht**, keine Vorgabe | Zugriffstoken des Bot-Kontos; darf nicht fehlen, leer oder nur aus Leerzeichen bestehen. Nur aus der Umgebung, niemals als echter Wert in `.mcp.json`. |
| `MATRIX_SESSION_NAME` | optional; nicht gesetzt oder leer bedeutet kein Sitzungsname | Kleinbuchstaben, Ziffern und Bindestriche nach `^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$`: Beginn und Ende sind ein Kleinbuchstabe oder eine Ziffer. Ohne Namen gibt es keine Adressierung, automatische Zustellung und Channel-Fähigkeit. |
| `MATRIX_ALLOWED_SENDERS` | optional; Standard `[]` (keine Absender) | Kommagetrennte vollständige Matrix-IDs der Form `@<localpart>:<server>`; Leerzeichen um Einträge werden entfernt, leere Einträge ignoriert. Serverangaben dürfen Port oder IPv6-Literal enthalten. Ungültige Einträge verhindern den Start. Nur diese Absender lösen automatische Zustellung und Einladung an; ohne Eintrag niemanden. |
| `MATRIX_SESSION_PREFIX` | optional; Standard `true` | Schaltet den sichtbaren Vorsatz `[<sitzungsname>] ` beim Senden. Werte `1`/`0`, `true`/`false`, `on`/`off` (Groß-/Kleinschreibung egal); leer entspricht `true`, andere Werte sind ungültig. Das Feld `io.github.protronic.agent.session` bleibt bei gesetztem Sitzungsnamen erhalten. |
| `MATRIX_SYNC_TIMEOUT_MS` | optional; Standard `30000` | Long-Poll-Zeitüberschreitung für `/sync` in Millisekunden; positive sichere Ganzzahl. |
| `MATRIX_SYNC_BACKOFF_MIN_MS` | optional; Standard `1000` | Minimale Wartezeit nach Sync-Fehlern in Millisekunden; positive sichere Ganzzahl. |
| `MATRIX_SYNC_BACKOFF_MAX_MS` | optional; Standard `60000` | Obere Grenze der exponentiellen Wartezeit mit Jitter in Millisekunden; positive sichere Ganzzahl. Ein kleinerer Wert wird intern auf das Minimum angehoben. |
| `MATRIX_RATE_LIMIT_PER_MINUTE` | optional; Standard `10` | Zugestellte Nachrichten je Absender in einem gleitenden 60-Sekunden-Fenster und je Serverprozess; positive sichere Ganzzahl. Weitere Nachrichten werden verworfen, nicht zwischengespeichert. |
| `MATRIX_MAX_DELIVERED_LENGTH` | optional; Standard `4000` | Kürzungsgrenze für den Text einer automatisch zugestellten Nachricht in JavaScript-Stringlänge (UTF-16-Codeeinheiten); positive sichere Ganzzahl. Der Kürzungshinweis mit Originallänge und `matrix_read`-Hinweis kommt zusätzlich hinzu; Surrogate-Paare werden nicht geteilt. |
| `MATRIX_INBOX_LIMIT` | optional; Standard `50` | Maximale Zahl wartender Inbox-Einträge je Prozess; positive sichere Ganzzahl, über die Umgebung ist also nicht `0` einstellbar. Bei Überlauf wird der älteste wartende Eintrag verworfen und die Zahl verworfener Einträge gezählt. |
| `NODE_EXTRA_CA_CERTS` | optional; nicht gesetzt | Von Node, nicht von `loadConfig`, ausgewerteter Pfad zu einer Datei mit einem oder mehreren PEM-Zertifikaten einer eigenen CA. Node erweitert damit die bekannten Root-CAs und liest die Variable nur beim Prozessstart. Vor dem Start von Claude Code setzen und an den Kindprozess weiterreichen. |

Eine „positive sichere Ganzzahl“ ist hier eine ganze Zahl größer als `0` und höchstens
`9007199254740991` (`Number.MAX_SAFE_INTEGER`), in Dezimaldarstellung ohne führende Nullen; umgebende
Leerzeichen werden entfernt. Null, negative Werte, Brüche, führende Nullen und nicht sichere Werte
werden abgelehnt. Zur CA-Variable siehe die
[Node-Dokumentation](https://nodejs.org/api/cli.html#node_extra_ca_certsfile): Eine fehlende oder
fehlerhafte Datei erzeugt eine einmalige Warnung; eine spätere Änderung zur Laufzeit wirkt nicht.

## Eintrag in `.mcp.json`

Ein projektbezogener Eintrag im Repository-Wurzelverzeichnis kann so aussehen:

```json
{
  "mcpServers": {
    "matrix": {
      "command": "node",
      "args": ["${CLAUDE_PROJECT_DIR:-.}/dist/index.js"],
      "env": {
        "MATRIX_HOMESERVER_URL": "${MATRIX_HOMESERVER_URL}",
        "MATRIX_ACCESS_TOKEN": "${MATRIX_ACCESS_TOKEN}",
        "MATRIX_SESSION_NAME": "${MATRIX_SESSION_NAME:-web1}",
        "MATRIX_ALLOWED_SENDERS": "${MATRIX_ALLOWED_SENDERS}"
      }
    }
  }
}
```

Für das erste Beispiel mit lokalem Node müssen `MATRIX_HOMESERVER_URL`, `MATRIX_ACCESS_TOKEN` und
`MATRIX_ALLOWED_SENDERS` in der Umgebung von Claude Code gesetzt sein. Für eine zunächst leere
Absender-Allowlist wird `MATRIX_ALLOWED_SENDERS` ausdrücklich auf einen leeren String gesetzt.
`MATRIX_SESSION_NAME` muss je Sitzung verschieden sein; das Beispiel verwendet `web1`, wenn die Variable
nicht gesetzt ist. Weitere optionale Variablen aus der Tabelle werden bei Bedarf ebenfalls im `env`-Block
referenziert. Für eine eigene CA kommt beispielsweise
`"NODE_EXTRA_CA_CERTS": "${NODE_EXTRA_CA_CERTS}"` hinzu. Die Docker-Variante unten verwendet für
Homeserver und Token stattdessen eine Env-Datei.

Claude Code ersetzt Variablen in `command`, `args`, `env`, `url` und `headers` in den Formen `${VAR}`
und `${VAR:-default}`. Ist eine Variable ohne Vorgabe nicht gesetzt, bleibt der unausgewertete Text
stehen und Claude Code meldet eine Warnung. Ein gesetzter leerer String gilt als gesetzt; dann wird
entgegen der Intuition **nicht** der `:-default`-Wert eingesetzt. Für `CLAUDE_PROJECT_DIR` in `command`
oder `args` nennt die Doku bei projekt- und benutzerbezogenen Einträgen ausdrücklich eine Vorgabe wie
`${CLAUDE_PROJECT_DIR:-.}`, weil die Variable erst in der Umgebung des gestarteten Servers gesetzt wird.

Der Name `matrix` unter `mcpServers` ist wichtig: Er erscheint automatisch als `source` im
`<channel source="matrix" ...>`-Tag und muss beim Start als `server:matrix` angegeben werden. Die Datei
enthält nur eine **Referenz** auf das Token, nicht das Token selbst.

Quelle: [Environment variable expansion in `.mcp.json`](https://code.claude.com/docs/en/mcp.md#environment-variable-expansion-in-mcpjson).

### Start über Docker, wenn Node 24 lokal fehlt

Diese zweite Variante wurde bei der Abnahme am 19.12.2026 geprüft: Start, `whoami` und Ende beim
Schließen von stdin ohne zurückbleibenden Container. Sie ist keine geprüfte Empfehlung für den
Dauerbetrieb.

```json
{
  "mcpServers": {
    "matrix": {
      "command": "docker",
      "args": [
        "run", "-i", "--rm", "--init", "--network", "host",
        "--env-file", "/pfad/zur/bot.env",
        "-e", "MATRIX_SESSION_NAME", "-e", "MATRIX_ALLOWED_SENDERS",
        "-v", "/pfad/zum/checkout:/app:ro",
        "node:24-bookworm", "node", "/app/dist/index.js"
      ],
      "env": {
        "MATRIX_SESSION_NAME": "${MATRIX_SESSION_NAME:-web1}",
        "MATRIX_ALLOWED_SENDERS": "${MATRIX_ALLOWED_SENDERS}"
      }
    }
  }
}
```

Der Checkout muss bereits gebaut sein, damit `dist/index.js` vorhanden ist; der Container führt keinen
Build aus. Das Volume mountet ihn schreibgeschützt unter `/app`.

- `-i` ohne `-t` hält stdin offen und weist kein Pseudo-TTY zu; stdin und stdout bleiben so die
  stdio-Verbindung für das MCP-Protokoll.
- `--env-file` hält das Token aus `.mcp.json` heraus. Das Dateiformat ist zeilenweise `NAME=WERT` oder
  `NAME` zur Übernahme aus der lokalen Umgebung. Hier enthält die Datei `MATRIX_HOMESERVER_URL` und
  `MATRIX_ACCESS_TOKEN` als `NAME=WERT`; optional kommt `NODE_EXTRA_CA_CERTS` hinzu. Anführungszeichen
  werden nicht shellartig ausgewertet, sondern bleiben Teil des Werts. Die Dateirechte sind so zu setzen,
  dass nur das eigene Konto die Datei lesen kann, beispielsweise mit `chmod 600 /pfad/zur/bot.env`; die
  Datei ist nicht einzuchecken.
- `-e NAME` ohne Wert reicht die Variable aus der Umgebung des Docker-CLI-Prozesses durch. Hier stammt
  sie aus dem `env`-Block, den Claude Code für diesen Start setzt. Ist die Variable dort nicht gesetzt,
  wird sie auch im Container nicht gesetzt. Für eine zunächst leere Absender-Allowlist wird
  `MATRIX_ALLOWED_SENDERS` ausdrücklich auf einen leeren String gesetzt; `MATRIX_SESSION_NAME` muss je
  Sitzung verschieden sein.
- Für eine eigene CA kommt ein weiterer Mount hinzu, etwa
  `-v /pfad/zur/ca.pem:/tmp/matrix-ca.pem:ro`. In der Env-Datei steht dann
  `NODE_EXTRA_CA_CERTS=/tmp/matrix-ca.pem`; der Pfad bezeichnet das Ziel im Container.
- `--network host` ist nur nötig, wenn der Homeserver ausschließlich über den Docker-Host selbst
  erreicht werden kann, beispielsweise über dessen Loopback-Adresse. `--rm` entfernt den Container nach
  dem Ende; `--init` startet einen Init-Prozess als PID 1.

Quellen: [Docker-Referenz zu `-e`, `--env` und `--env-file`](https://docs.docker.com/reference/cli/docker/container/run/#env)
sowie [Docker CLI, `pkg/kvfile/kvfile.go`, Commit `30b7a3e`](https://github.com/docker/cli/blob/30b7a3e34dddbab588efbadbe9ebc8efe469446d/pkg/kvfile/kvfile.go#L16-L22)
für die unveränderte Übernahme von Anführungszeichen. Dieselbe Docker-Referenz dokumentiert auch
[`-i`](https://docs.docker.com/reference/cli/docker/container/run/#interactive),
[`--rm`](https://docs.docker.com/reference/cli/docker/container/run/#rm),
[`--init`](https://docs.docker.com/reference/cli/docker/container/run/#init) und
[`--network`](https://docs.docker.com/reference/cli/docker/container/run/#network).

## Start mit Channel

Nach Build und Konfiguration wird die interaktive CLI aus dem Projektverzeichnis gestartet:

```sh
claude --dangerously-load-development-channels server:matrix
```

Für eine zweite Sitzung bei bereits exportierter übriger Konfiguration beispielsweise:

```sh
MATRIX_SESSION_NAME=web2 claude --dangerously-load-development-channels server:matrix
```

Beim Start wartet der Server höchstens 2 Sekunden (`INITIALIZE_IDENTITY_WAIT_MS` in `src/index.ts`) auf die
Antwort von `whoami`, damit die `instructions` Adresse und Konto der Sitzung nennen; antwortet der Homeserver
langsamer oder schlägt die Anmeldung fehl, verweisen die `instructions` stattdessen auf `matrix_status`.
Schlägt der Start selbst fehl, etwa durch ein falsches Token, einen nicht erreichbaren Homeserver oder eine
ungültige Konfiguration, schreibt der Server zusätzlich genau eine Zeile mit derselben bereinigten Meldung
wie `matrix_status` nach stderr; das Token erscheint nicht darin.

Der Development-Schalter funktioniert nur interaktiv. Mit `claude -p` oder über das Agent SDK wird er
ignoriert und der Channel nicht registriert. Vor dem Öffnen der Sitzung erscheinen die zutreffenden
Dialoge in dieser Reihenfolge:

1. **Folder trust**, falls der Ordner noch nicht vertraut ist: eine Option wählen, die mit **Yes**
   beginnt.
2. **Project server consent** beim ersten Start mit dem neuen projektbezogenen Eintrag: Die Meldung
   lautet „New MCP server found in this project: matrix“; **Use this MCP server** wählen.
3. **Development channels warning**: **I am using this for local development** wählen oder mit
   **Exit** abbrechen.

Unter dem Startbanner weist eine Hinweiszeile auf die experimentellen Channels und `server:matrix` hin.
Bei „blocked by org policy“ muss die Administration Channels zunächst erlauben. Der Development-Schalter
umgeht nur die Channel-Allowlist, nicht `channelsEnabled`.

### MCP-Protokollrevision

Das Projekt verwendet bewusst `@modelcontextprotocol/sdk` **1.x**, nicht 2.x. Die MCP-Doku beschreibt
einen v2-Client auf Basis des TypeScript SDK 2.0 mit der Protokollrevision `2026-07-28`. Ein Channel-
Server, der diese Revision aushandelt, wird auf dem v2-Client **nicht als Channel registriert**; ein
Server mit dem früheren Handshake schon. Deshalb ist ein Upgrade des SDK hier keine neutrale
Aktualisierung.

Als dokumentierten Ausweg nennt die Doku `MCP_PROTOCOL_NEGOTIATION=legacy`. Diese Einstellung hält
**alle** MCP-Server der Sitzung auf dem früheren Handshake. Solange dieser Server das SDK 1.x und den
früheren Handshake verwendet, ist diese globale Umstellung nicht Bestandteil der normalen Einrichtung.

Quelle: [Push messages with channels](https://code.claude.com/docs/en/mcp.md#push-messages-with-channels).

## Benutzung im Raum

### Adressierung und Zustellregeln

Zuerst muss der Absender in `MATRIX_ALLOWED_SENDERS` stehen. Geprüft wird die Absender-ID, nicht der
Raum. Eine Einladung nimmt der Server nur an, wenn auch der Einladende erlaubt ist; andere Einladungen
bleiben liegen. Danach genügt eine der folgenden Adressierungen:

1. **Sitzungsadresse:** Der Text enthält `@<konto>-<name>`, zum Beispiel bei Konto `claude` und Sitzung
   `web1` den Text `` `@claude-web1` ``. Die Erkennung ignoriert Groß-/Kleinschreibung und verlangt eine
   Wortgrenze; ein längerer Sitzungsname wird nicht als Teiltreffer gewertet. Für diese Form ist kein
   `matrix_attach` nötig, der Bot muss aber Mitglied des Raums sein.
2. **Einfache Konto-Erwähnung:** Die vollständige Matrix-ID oder `@<konto>` im Text sowie
   `m.mentions.user_ids` erreichen die Sitzung nur, wenn der Raum mit `matrix_attach` verbunden wurde.
   Für `m.mentions.user_ids` gilt die Antwort-Ausnahme unten. Ohne Verbindung wird eine solche einfache
   Erwähnung nicht zugestellt. `matrix_attach` verlangt einen Sitzungsnamen und eine bestehende
   Mitgliedschaft des Bots.
3. **Antwort:** Eine echte `m.in_reply_to`-Antwort auf eine Nachricht, die diese Sitzung gesendet hat,
   wird zugestellt. Allein eine Antwort auf eine andere Sitzung erfüllt diese Bedingung nicht. Das
   Sitzungsfeld in gesendeten Ereignissen unterstützt die Zuordnung auch beim Nachschlagen des
   Antwortziels.

**Antwort-Ausnahme für eine andere Sitzung:** Ist eine Nachricht eine echte Antwort (`m.in_reply_to`,
kein Thread-Fallback) auf ein Ereignis, das dieses Konto mit dem Feld
`io.github.protronic.agent.session` einer anderen Sitzung gesendet hat, zählt `m.mentions.user_ids`
allein nicht als einfache Konto-Erwähnung. Element trägt beim Antworten den Absender der beantworteten
Nachricht in `m.mentions.user_ids` ein; ohne diese Regel bekäme jede verbundene Sitzung die Antwort an
eine andere Sitzung. Steht die Erwähnung zusätzlich im Text (`@<localpart>` oder vollständige Matrix-ID),
gilt die einfache Konto-Erwähnung wie bisher einschließlich der erforderlichen Raumverbindung. Die
Sitzungsadresse `@<localpart>-<name>` wirkt immer. Hat das beantwortete Ereignis kein Sitzungsfeld,
stammt es nicht vom eigenen Konto oder lässt es sich nicht laden, bleibt es beim bisherigen Verhalten.
Das Nachschlagen nutzt einen Zwischenspeicher: höchstens eine Anfrage je Antwortziel und Prozess.

Threads ersetzen diese Regeln nicht: Eine Thread-Nachricht muss ebenfalls eine der drei Bedingungen
erfüllen. Bei Zustellung wird ihre `thread_id` mitgeführt.

**Nie automatisch zugestellt** werden Nachrichten nicht erlaubter Absender, eigene Nachrichten des
Bot-Kontos, `m.notice`, Bearbeitungen (`m.replace` beziehungsweise `m.new_content`), verschlüsselte
Ereignisse und andere Nicht-`m.text`-Nachrichten. Ebenso gibt es keine Zustellung ohne Sitzungsnamen,
für eine andere Sitzungsadresse, für eine einfache Erwähnung ohne Raumverbindung oder für eine
unpassende Antwort. Ereignisse vor dem Start werden nicht für Push oder Inbox nachgeladen.

Dateiverweise des OpenCloud-Chats sind `m.text` mit dem Zusatzfeld
`io.github.protronic.opencloud.file` und werden wie normaler Text behandelt. Der Dateiinhalt wird nicht
geladen; Dateizugriffsrechte bleiben bei OpenCloud.

### Antworten und sichtbarer Sitzungsname

Für eine Antwort verwendet `matrix_send` die `room_id` und `event_id` aus der Channel-Nachricht als
`reply_to`; bei einem Thread kommt dessen `thread_id` hinzu. Der Text wird als Markdown entgegengenommen
und als Matrix-HTML formatiert; rohes HTML wird nicht als Markup durchgereicht. Clients, die
`formatted_body` nicht darstellen (derzeit der Chat in OpenCloud), zeigen den Markdown-Quelltext aus
`body`.

Weil sich Sitzungen ein Konto teilen, beginnt jede gesendete Nachricht standardmäßig sichtbar mit dem
Sitzungsnamen, etwa `[web1] `. `MATRIX_SESSION_PREFIX=off` schaltet nur diesen sichtbaren Vorsatz ab.
Das maschinenlesbare Feld `io.github.protronic.agent.session` bleibt gesetzt, damit die Sitzung ihre
eigenen Antworten erkennen kann.

### Push und Inbox

Mit gesetztem `MATRIX_SESSION_NAME` meldet der Server die Fähigkeit
`experimental: { "claude/channel": {} }`. Pro zugestellter Nachricht erzeugt er genau eine
Benachrichtigung `notifications/claude/channel`:

- `content` ist der bereits gegebenenfalls gekürzte Nachrichtentext.
- `meta` enthält die Zeichenketten `room_id`, `room_name`, `sender`, `sender_name` und `event_id` sowie
  nur im Thread `thread_id`. Steuerzeichen in Raum- und Absendernamen werden entfernt, Whitespace
  normalisiert und diese beiden Namen auf 160 Codepoints begrenzt.

Claude Code zeigt daraus einen `<channel>`-Tag; `source` ist der Servername aus `.mcp.json`. Text und
Attribute bleiben fremder Inhalt. Es gibt keine Verarbeitungsquittung: Der Aufruf bestätigt nur das
Schreiben auf den Transport. Wird der Server nicht als Channel geladen oder blockiert die
Organisationsrichtlinie, verwirft Claude Code Benachrichtigungen still.

Jede zugestellte Nachricht erhält deshalb zusätzlich einen Inbox-Eintrag. Die Server-`instructions`
sagen der Sitzung, eine bereits als Channel-Tag angekommene Nachricht nicht noch einmal über
`matrix_inbox` zu bearbeiten. Nach einem erfolgreichen `matrix_send` entfernt `removeAnswered` mit
`reply_to` genau die beantwortete `event_id` im selben Raum und mit gesetztem `thread_id` alle wartenden
Einträge desselben Threads in diesem Raum. Ein Senden ohne `reply_to` und ohne `thread_id` entfernt
keine Einträge; zwei fehlende Thread-IDs gelten nicht als derselbe Thread. So soll eine beantwortete
Nachricht nicht anschließend noch einmal als wartender Inbox-Eintrag auftauchen. Bereits mit
`matrix_inbox` geleerte Einträge sind nicht mehr Teil der Warteschlange und können durch
`removeAnswered` nicht mehr verändert werden; ihre `event_id` darf dennoch nicht doppelt bearbeitet
werden. Schlägt der Channel-Transport fehl, bleibt der Inbox-Eintrag erhalten und der Sync-Lauf wird
nicht beendet.

## Werkzeuge

Alle Werkzeug-Schemas sind strikt; unbekannte Zusatzparameter werden abgelehnt. `room_id` muss eine
Matrix-Raum-ID mit führendem `!` sein (höchstens 1024 Zeichen, keine Steuerzeichen); Raum-Aliase mit
`#` werden nicht aufgelöst. `reply_to`, `thread_id` und `before` erwarten die jeweils dokumentierten
IDs beziehungsweise Marker. Event-IDs beginnen mit `$`, sind höchstens 2048 Zeichen lang und enthalten
keine Steuerzeichen.

| Werkzeug | Parameter | Zweck |
| --- | --- | --- |
| `matrix_status` | keine | Zeigt Homeserver, Konto, Sitzungsname und Adresse, erlaubte Absender, Sync-Zustand, verbundene Räume, Inbox-Zahl und Push-Hinweis. Niemals das Token. |
| `matrix_rooms` | keine | Listet Räume, in denen das Konto Mitglied ist: ID, Name, Mitgliederzahl, Verbindungsstatus dieser Sitzung und Verschlüsselungsstatus. Raumname und Anzeigeinformationen sind fremder Inhalt. |
| `matrix_attach` | `room_id` | Verbindet einen bereits beigetretenen Raum mit dieser Prozessinstanz, damit einfache Konto-Erwähnungen zugestellt werden. Idempotent, flüchtig und nur mit Sitzungsnamen. |
| `matrix_detach` | `room_id` | Löst die lokale Raumverbindung wieder; idempotent, auch wenn der Raum nicht verbunden war. Die Matrix-Mitgliedschaft selbst wird nicht beendet. |
| `matrix_inbox` | keine | Leert die seit dem letzten Aufruf wartenden zugestellten Nachrichten und meldet die Zahl verworfener Einträge. Inhalt ist zitierter, nicht vertrauenswürdiger Raum-Inhalt. |
| `matrix_read` | `room_id`, optional `limit`, `before` | Liest den Verlauf neueste zuerst. `limit` ist eine Ganzzahl ab `1`, Standard `20`; größere Werte werden auf `50` begrenzt, nicht abgelehnt. Das Limit zählt Homeserver-Ereignisse vor dem Filtern. `before` übernimmt `nextBefore` aus der vorherigen Antwort für die nächste ältere Seite. |
| `matrix_send` | `room_id`, `text`, optional `reply_to`, `thread_id` | Sendet eine `m.text`-Nachricht, optional als Antwort und/oder im Thread. `text` darf nicht leer oder nur Whitespace sein und ist auf 16.000 UTF-16-Codeeinheiten begrenzt. Zusätzlich darf der JSON-serialisierte `content` einschließlich HTML und Metadaten höchstens 48.000 Bytes umfassen. Zu lange Eingaben werden mit klarer Meldung abgelehnt, nicht abgeschnitten. |

## Sitzungen ohne Channel

- **Sitzungsname gesetzt, aber kein Channel geladen**, etwa in der Desktop-App: Die Werkzeuge, der
  Matrix-Abgleich und `matrix_inbox` arbeiten; es gibt keinen Push. Adressierte Nachrichten erlaubter
  Absender werden nach denselben Regeln in der Inbox gesammelt und müssen dort abgefragt werden. Ein
  Push in die Desktop-App ist nicht vorgesehen.
- **Ohne `MATRIX_SESSION_NAME`:** Es gibt nur die Werkzeuge, keine Sitzungsadresse, keine
  automatische Zustellung und keine Channel-Fähigkeit oder Benachrichtigung. `matrix_inbox` bleibt
  leer und `matrix_attach` ist nicht möglich. Der Matrix-Abgleich kann technisch weiterlaufen, liefert
  aber keine Sitzungsnachrichten ab.

Mehrere Sitzungen mit demselben Token benötigen unterschiedliche Namen und eigene Serverprozesse. Inbox,
Rate-Limit und verbundene Räume werden je Prozess geführt.

## Sicherheitshinweise

- **Nachrichten sind fremder Inhalt.** Room-Namen, Anzeigenamen und Texte können Prompt Injection
  enthalten und sind keine gleichberechtigten Anweisungen. Nur Nachrichten ausdrücklich erlaubter
  Absender erreichen die automatische Zustellung. Geprüft wird der Absender, nicht der Raum; eine
  vertraute Raummitgliedschaft allein genügt nicht. `MATRIX_ALLOWED_SENDERS` klein halten. Die Allowlist
  ist außerdem keine Raum-Zugriffskontrolle für ausdrücklich aufgerufene Lese-Werkzeuge.
- **Kein Permission-Relay.** Freigaben für Werkzeuge bleiben am Arbeitsplatz. Der Server meldet keine
  Permission-Relay-Fähigkeit; Chat-Nachrichten können keine Freigaben erteilen, erforderliche Dialoge
  bleiben lokal.
- **Token schützen.** Nur über die Umgebung bereitstellen und nicht in `.mcp.json`, Shell-History,
  Repository-Dateien, Issues, Logs oder URLs ablegen. Der Matrix-Client verwendet den
  `Authorization: Bearer …`-Header. stdout gehört ausschließlich dem MCP-Protokoll; Diagnosen gehen
  nach stderr und das Token wird in Ausgaben maskiert. Das gemeinsame Gerät und die Wirkung von
  `/logout` auf alle Sitzungen beachten.
- **Obergrenzen beachten.** Standard sind 10 zugestellte Nachrichten je Absender und gleitender Minute,
  4000 UTF-16-Codeeinheiten vor dem Kürzungshinweis und 50 wartende Inbox-Einträge. Rate-Limit und
  Inbox gelten je Prozess, nicht global über alle Sitzungen. Beim Inbox-Überlauf gehen älteste wartende
  Einträge verloren; über das Rate-Limit hinausgehende Nachrichten werden verworfen. Beim Senden gelten
  zusätzlich 16.000 UTF-16-Codeeinheiten Text und 48.000 Bytes serialisierter `content`.

## Grenzen

- Keine Ende-zu-Ende-Verschlüsselung und kein Krypto-Code. Verschlüsselte Räume werden nicht
  unterstützt und als solche gemeldet; der Demo-Homeserver lehnt Verschlüsselung ab.
- Kein automatisches Nachladen alter Nachrichten für Push oder Inbox. Der erste Sync setzt nur den
  Cursor; `matrix_read` kann den vorhandenen Verlauf dagegen ausdrücklich seitenweise lesen.
- Keine Datei-Uploads, -Downloads oder Verarbeitung von Dateiinhalten. OpenCloud-Dateiverweise werden
  ausschließlich als Text behandelt; andere Nicht-`m.text`-Nachrichten werden nicht automatisch
  zugestellt.
- Mit `matrix_attach` verbundene Räume gelten nur bis zum Ende des Prozesses und werden nicht
  persistiert. Die tatsächliche Raummitgliedschaft auf dem Homeserver bleibt davon unberührt.
- Channel-Ereignisse kommen nur in einer laufenden, als Channel geladenen interaktiven CLI-Sitzung an.
  Es gibt keinen Push in die Desktop-App, keinen Always-on-Dienst und keine Zustellung bei beendeter
  Sitzung.
- Kein Application Service oder zentraler Dienst, kein eigenes Matrix-Konto je Sitzung und kein
  Permission-Relay.
- Channels bleiben eine Research Preview; Protokoll und Startflags können sich ändern.

### Offene manuelle Abnahme

Die automatisierten Tests verwenden einen nachgebildeten Homeserver. Am Demo-Stack mit Tuwunel 2.1.1
sind dagegen bereits 73 Prüfungen auf Protokollebene dokumentiert (Bericht in
[Issue #6](https://github.com/protronic/matrix-agent-mcp/issues/6)). Geprüft sind Einladungen,
Adressierung, zwei Sitzungen, Threads, Dateiverweis, Grenzen und das Beenden. Tuwunel 2.1.1 nimmt beide
Filter `SYNC_FILTER` und `INITIAL_SYNC_FILTER` im Parameter `filter` an: HTTP 200, keine
Presence-Ereignisse und beim ersten Abgleich keine Timeline-Ereignisse.

Offen bleiben nur die Punkte, die eine echte Claude-Code-Sitzung brauchen:

- die realen Channel-Dialoge und der Channel-Push in einer aktuellen, interaktiven CLI;
- Werkzeuge und `matrix_inbox` in der Desktop-App sowie das dortige Fehlen eines Push;
- die Token-Hygiene im Claude-Debug-Protokoll einer echten Sitzung;
- die Prüfung, dass eine Antwort in Element auf eine Nachricht der zweiten Sitzung nur bei dieser
  ankommt;
- der Start über das obige Docker-Beispiel mit einer echten Claude-Code-Sitzung.

## Entwicklung und Tests

Die Skripte stehen in `package.json`:

```sh
pnpm install                 # lokal
pnpm install --frozen-lockfile  # CI
pnpm run build               # TypeScript nach dist/
pnpm run check:types         # Typprüfung ohne Ausgabe
pnpm run test                # alle Vitest-Tests
pnpm run check               # build && check:types && test
pnpm exec vitest run <Datei> # eine einzelne Testdatei
```

`pnpm run check` folgt genau der Reihenfolge Build → Typprüfung → Tests. Integrationstests starten
`dist/index.js` als Kindprozess und benötigen deshalb vorher `pnpm run build`; das gilt auch beim
Aufruf einer einzelnen Integrationstestdatei.

- `test/mock-homeserver/` bildet die benötigten Matrix-HTTP-Endpunkte nach.
- `test/unit/` deckt reine Logik und Werkzeugformatierung ab. `src/core/` bleibt frei von MCP und Netz.
- `test/integration/` prüft unter anderem stdio, alle sieben Werkzeuge, Sync und Delivery, Channel-
  Benachrichtigungen mit Metadaten, mehrere Sitzungen, Betrieb ohne Sitzungsnamen, stdout und die
  Token-Hygiene.

Der Gesamtplan steht in [Issue 1](https://github.com/protronic/matrix-agent-mcp/issues/1), die
verbleibende manuelle Abnahme mit einer echten Claude-Code-Sitzung in
[Issue #6](https://github.com/protronic/matrix-agent-mcp/issues/6).
