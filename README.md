# matrix-agent-mcp

MCP-Server, der eine laufende Claude-Code-Sitzung mit Matrix-Räumen verbindet: Räume lesen,
Nachrichten senden, und Nachrichten aus einem Raum, die an die Sitzung gerichtet sind, per Push in
die Sitzung stellen.

**Stand:** Vorhanden sind die Konfiguration aus der Umgebung, ein MCP-Server über stdio mit dem
Werkzeug `matrix_status`, ein Matrix-Client auf Basis von `fetch` und ein Mock-Homeserver für Tests.
Zum Chatten ist der Server noch nicht benutzbar: Weitere Werkzeuge, Sync und Push über Channels
folgen. Plan und Umfang stehen in
[Issue 1](https://github.com/protronic/matrix-agent-mcp/issues/1).

Der Server gehört zum Matrix-Chat von OpenCloud bei protronic
([protronic/opencloud-compose](https://github.com/protronic/opencloud-compose),
[protronic/web-app-matrix-chat](https://github.com/protronic/web-app-matrix-chat)).

## Befehle

- Abhängigkeiten: `pnpm install` (CI: `pnpm install --frozen-lockfile`).
- `pnpm run check`: Build → Typprüfung → Tests (`build` → `check:types` → `test`), in dieser
  Reihenfolge, weil Integrationstests `dist/index.js` starten.
- Einzelschritte: `pnpm run build`, `pnpm run check:types` und `pnpm run test`.

## Umgebungsvariablen

- `MATRIX_HOMESERVER_URL` (Pflicht)
- `MATRIX_ACCESS_TOKEN` (Pflicht)
- `MATRIX_SESSION_NAME` (optional; Kleinbuchstaben, Ziffern, Bindestrich)
- `MATRIX_ALLOWED_SENDERS` (optional; Matrix-IDs durch Komma getrennt)
- `MATRIX_SESSION_PREFIX` (optional; `0`, `false`, `off` schalten den sichtbaren Vorsatz beim Senden
  ab, wirksam ab einer späteren Teilaufgabe)
- `MATRIX_SYNC_TIMEOUT_MS` (optional; Long-Poll-Zeitout, Standard `30000`)
- `MATRIX_SYNC_BACKOFF_MIN_MS` und `MATRIX_SYNC_BACKOFF_MAX_MS` (optional; Wartezeit nach Sync-Fehlern,
  Standard `1000` beziehungsweise `60000`)
- `MATRIX_RATE_LIMIT_PER_MINUTE` (optional; Delivery-Limit je Absender, Standard `10`)
- `MATRIX_MAX_DELIVERED_LENGTH` (optional; Kürzungsgrenze für gelieferte Nachrichten, Standard `4000`)
- `MATRIX_INBOX_LIMIT` (optional; maximale Zahl wartender Inbox-Einträge, Standard `50`)
