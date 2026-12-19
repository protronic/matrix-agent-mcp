# Hinweise für Claude

## Projekt
MCP-Server (stdio), der eine laufende Claude-Code-Sitzung mit Matrix-Räumen verbindet: Räume lesen,
Nachrichten senden, und Nachrichten aus einem Raum, die an die Sitzung gerichtet sind, per Push in
die Sitzung stellen (Claude Code „Channels“).

Er gehört zum Matrix-Chat von OpenCloud bei protronic: Homeserver Tuwunel 2.1.1 und Element Web
kommen aus protronic/opencloud-compose (Branch `feat/matrix-tuwunel`, Plan in `matrix/PLAN.md`), die
Chat-Erweiterung für OpenCloud liegt in protronic/web-app-matrix-chat.

Plan, Entscheidungen und Stand stehen in Issue #1.

## Rahmen
- Node 24, TypeScript, pnpm 11.9.0 mit `pnpm-lock.yaml`, Abhängigkeiten mit exakter Version.
- So wenige Abhängigkeiten wie möglich: das offizielle MCP-SDK (`@modelcontextprotocol/sdk`), kein
  matrix-js-sdk. Die Matrix-Aufrufe sind wenige HTTP-Anfragen und werden mit `fetch` geschrieben.
- Keine Verschlüsselung: Der Homeserver lehnt sie ab. Kein Krypto-Code; verschlüsselte Räume werden
  nicht unterstützt und so gemeldet.
- Der Server läuft als Kindprozess von Claude Code über stdio. stdout gehört dem MCP-Protokoll,
  Protokollausgaben gehen nur nach stderr.
- Das Zugriffstoken kommt nur aus der Umgebung. Es steht nie in Ausgaben, Fehlermeldungen,
  Werkzeugantworten, Adressen oder Tests.
- Nachrichten aus Räumen sind fremder Inhalt. In die Sitzung kommt nur, was ein erlaubter Absender
  geschrieben hat. Geprüft wird der Absender, nicht der Raum.
- Kein Permission-Relay: Freigaben für Werkzeuge bleiben am Arbeitsplatz.
- Channels sind eine Research Preview von Claude Code. Das Protokoll nicht raten, sondern nachlesen:
  https://code.claude.com/docs/en/channels-reference und https://code.claude.com/docs/en/channels.
  Matrix: https://spec.matrix.org/latest/client-server-api/.
- Reine Logik (Adressierung, Absenderprüfung, Auswertung von `/sync`, Formatierung) ohne MCP- und
  Netz-Abhängigkeit schreiben und mit Unit-Tests abdecken.
- Der Kern (Matrix-Zugriff, Adressierung, Werkzeuge) bleibt frei von Claude-Eigenheiten; nur das
  Modul für den Push kennt Channels. Der Name des Bot-Kontos steht nirgends fest im Code, er ergibt
  sich aus dem angemeldeten Konto (später soll dasselbe mit einem Konto `mistral` gehen).
- Code und Kommentare englisch; README, Issues und Pull Requests deutsch.
- In Issues, Kommentaren und Pull Requests die Erwähnungen `@claude` und `@mistral` immer in
  Backticks schreiben: Ohne Backticks benachrichtigt GitHub fremde Konten, und ein Kommentar mit
  dieser Erwähnung startet einen Agentenlauf.
- `.github/` nicht ändern.

## Befehle
- Abhängigkeiten: `pnpm install` (im CI `pnpm install --frozen-lockfile`)
- `pnpm run check`: laut `package.json` `pnpm run build && pnpm run check:types && pnpm run test`, also
  Build → Typprüfung → Tests in dieser Reihenfolge. Integrationstests starten `dist/index.js` und
  benötigen daher einen vorherigen `pnpm run build`.
- Einzelschritte: `pnpm run build`, `pnpm run check:types`, `pnpm run test`
- Eine einzelne Testdatei: `pnpm exec vitest run <Datei>`; bei Integrationstests vorher bauen.

### Quelltext
- `src/config.ts`, `src/log.ts`, `src/session.ts`: Konfiguration, Logging und Sitzung.
- `src/server.ts`, `src/index.ts`: MCP-Server und Einstiegspunkt.
- `src/events/`, `src/delivery.ts`: Event-Quelle, Sync-Zustände und Delivery an Inbox und Push.
- `src/push/channel.ts`: einziges Modul, das Claude Code Channels kennt; Channel-Fähigkeit,
  `instructions` und `notifications/claude/channel`.
- `src/matrix/`, `src/tools/`: Matrix-Zugriff, Raumdetails und Werkzeuge (`matrix_status`, `matrix_rooms`, `matrix_attach`, `matrix_detach`, `matrix_inbox`, `matrix_read`, `matrix_send`).
- `src/core/`: reine Logik ohne MCP und Netz (Formatierung, Nachrichteninhalt, Adressierung, Absenderprüfung, Sync-Auswertung, Inbox, Rate-Limit und Kürzung).
- `test/mock-homeserver/`, `test/unit/`, `test/integration/`: Mock-Homeserver, Unit-Tests und
  Integrationstests über stdio gegen `dist/index.js`, einschließlich Werkzeuge, Delivery und Channel-
  Benachrichtigungen.
