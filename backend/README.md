# GWSM HLL Stats Backend

Das Backend verbindet die bestehende GitHub-Pages-Seite mit der Spielerverwaltung und dem Unified-Stats-Sync.

## Endpunkte

- GET /health
- GET /api/admin/players
- POST /api/admin/players
- PUT /api/admin/players/:id
- DELETE /api/admin/players/:id
- POST /api/admin/stats/sync
- POST /api/admin/stats/sync/player

Admin-Endpunkte benötigen den Header `x-gwsm-admin-key`.

## Start

```bash
cd backend
npm install
cp .env.example .env
# .env ausfüllen
npm start
```

Das Backend benötigt einen GitHub Fine-grained Token mit Schreibzugriff auf den Inhalt des Repositorys. Der Token bleibt ausschließlich auf dem Backend und wird niemals an den Browser ausgeliefert.

## Frontend

Die Dev-Seite erhält die Backend-Adresse über:

```js
window.GWSM_STATS_API = "https://DEIN-BACKEND";
```

Sie darf niemals den GitHub-Token enthalten.

## Challenge-Auszeichnungen sicher speichern

Die Dev-Seite speichert Medaillengrenzen, Gold-Historie und Wochenauswertungen über
`PUT /api/admin/challenge-awards`. Der GitHub-Token wird dabei ausschließlich im
Backend verwendet und darf **nicht** in `dev.js`, `config.js` oder Browser-Speicher
hinterlegt werden.

Für den Backend-Deployment-Anbieter müssen einmalig folgende Umgebungsvariablen
gesetzt werden:

- `GITHUB_TOKEN`: Fine-grained GitHub-Token mit Contents: Read and write für dieses Repository
- `GWSM_ADMIN_KEY`: eigener Admin-Key für die geschützten API-Endpunkte
- optional: `GITHUB_OWNER`, `GITHUB_REPO`, `GITHUB_BRANCH`

Anschließend muss `window.GWSM_STATS_API` in `config.js` auf die öffentliche
Backend-URL zeigen. Danach wird zum Speichern kein GitHub-Token mehr im Browser
abgefragt; die Dev-Seite authentifiziert sich nur noch mit dem Admin-Key.
