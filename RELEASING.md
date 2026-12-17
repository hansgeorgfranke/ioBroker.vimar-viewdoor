# Aufnahme von `iobroker.vimar-viewdoor` ins offizielle ioBroker-Repository

Checkliste für den Weg **latest (Beta)** → **stable**. Abgeglichen mit den
Requirements von `ioBroker/ioBroker.repositories` und dem Dev-Portal
(adapter-check.iobroker.in / `@iobroker/repochecker`). Prüfstein ist am Ende:
**Der Adapter-Checker muss komplett grün sein**, dann erst wird der PR angenommen.

Legende: ✅ erledigt · ⬜ offen · die `[E####]/[W####]`-Codes sind die
Meldungen, die der Checker ausgibt.

---

## 1. Repository & Namen

- ⬜ GitHub-Repo heißt **`ioBroker.vimar-viewdoor`** (großes „B", Rest klein).
- ⬜ `name` in `package.json` ist **komplett klein**: `iobroker.vimar-viewdoor`
  (npm verbietet Großbuchstaben). → sonst `[E0020]`
- ⬜ Titel enthält **nicht** „ioBroker" oder „Adapter".
- ⬜ Repo-URL / `author`-Repo in den URLs korrekt (sonst `[E0007]`).

## 2. GitHub-Repo-Einstellungen (oft übersehen!)

- ⬜ **About-Beschreibung** gesetzt (Zahnrad neben „About"). → sonst `[E8001]`
- ⬜ **Topics** gesetzt (z. B. `iobroker`, `vimar`, `intercom`, `smart-home`,
  `quvii`). → sonst `[E8002]`

## 3. Lizenz

- ⬜ Eine der erlaubten Lizenzen, Empfehlung **MIT**.
- ⬜ `LICENSE`-Datei im Repo.
- ⬜ `package.json` → `"license": "MIT"`.
- ⬜ `io-package.json` → `common.licenseInformation`:
  ```json
  "licenseInformation": { "type": "free", "license": "MIT" }
  ```
- ⬜ Lizenzen aller Abhängigkeiten sind MIT-kompatibel
  (`fast-xml-parser` = MIT ✅).

## 4. README & Changelog

- ⬜ `README.md` auf **Englisch** (weitere Sprachen willkommen) mit
  Beschreibung, Details **und Changelog**.
- ⬜ Link zur Hersteller-/Geräteseite (z. B. Vimar View Door Produktseite).
- ⬜ Changelog-Abschnitt im festen Format (wird vom Release-Skript gepflegt):
  ```markdown
  ## Changelog
  ### 1.0.0 (2026-12-15)
  * (DeinName) Erste stabile Version: Cloud-Klingel-Erkennung, RTSP, Snapshot
  ```
  Ganz oben empfiehlt sich ein `### **WORK IN PROGRESS**`-Platzhalter für
  das Release-Skript.

## 5. `package.json` – Pflichtfelder (Beispiel)

```json
{
  "name": "iobroker.vimar-viewdoor",
  "version": "1.0.0",
  "description": "Vimar View Door intercom (Quvii platform) for ioBroker",
  "author": { "name": "DeinName", "email": "du@example.com" },
  "contributors": [],
  "homepage": "https://github.com/<user>/ioBroker.vimar-viewdoor",
  "license": "MIT",
  "keywords": ["iobroker", "vimar", "viewdoor", "intercom", "quvii", "doorbell"],
  "repository": { "type": "git", "url": "https://github.com/<user>/ioBroker.vimar-viewdoor" },
  "engines": { "node": ">=18" },
  "main": "main.js",
  "files": ["admin/", "lib/", "io-package.json", "main.js", "LICENSE"],
  "dependencies": {
    "@iobroker/adapter-core": "^3.2.3",
    "fast-xml-parser": "^4.4.1"
  },
  "devDependencies": {
    "@iobroker/adapter-dev": "^1.3.0",
    "@iobroker/eslint-config": "^1.0.0",
    "@iobroker/testing": "^5.0.0"
  },
  "scripts": {
    "test:package": "mocha test/package --exit",
    "test:integration": "mocha test/integration --exit",
    "test": "npm run test:package && npm run test:integration",
    "lint": "eslint -c eslint.config.mjs .",
    "translate": "translate-adapter",
    "release": "release-script"
  }
}
```
- ⬜ `@iobroker/adapter-dev` und `@iobroker/eslint-config` ergänzen → sonst `[W0062]`.
- ⬜ `tools/`-Dev-Skripte (`door-test.js`, `alarm-test.js`) **nicht** über `files`
  mit ausliefern (oben nicht gelistet = wird nicht gepackt). Für Entwickler
  bleiben sie im Repo.

## 6. `io-package.json` – `common` (Beispiel, gekürzt)

```json
"common": {
  "name": "vimar-viewdoor",
  "version": "1.0.0",
  "titleLang": {
    "en": "Vimar View Door", "de": "Vimar View Door",
    "ru": "Vimar View Door", "pt": "Vimar View Door", "nl": "Vimar View Door",
    "fr": "Vimar View Door", "it": "Vimar View Door", "es": "Vimar View Door",
    "pl": "Vimar View Door", "uk": "Vimar View Door", "zh-cn": "Vimar View Door"
  },
  "desc": { "en": "Vimar View Door intercom", "de": "Vimar-View-Door-Türsprechanlage" },
  "authors": ["DeinName <du@example.com>"],
  "license": "MIT",
  "licenseInformation": { "type": "free", "license": "MIT" },
  "type": "multimedia",
  "connectionType": "local",
  "dataSource": "poll",
  "icon": "vimar-viewdoor.png",
  "extIcon": "https://raw.githubusercontent.com/<user>/ioBroker.vimar-viewdoor/main/admin/vimar-viewdoor.png",
  "adminUI": { "config": "json" },
  "compact": true,
  "tier": 3,
  "dependencies": [{ "js-controller": ">=5.0.19" }],
  "globalDependencies": [{ "admin": ">=6.0.0" }],
  "news": { "1.0.0": { "en": "First stable release", "de": "Erste stabile Version" } }
}
```
- ⬜ **`titleLang`** (mehrsprachige Kurznamen) gesetzt.
- ⬜ **`type`** gesetzt – für eine Kamera/Türsprechanlage passt
  `multimedia` (Alternative: `hardware`).
- ⬜ **`connectionType`** (`local`) und **`dataSource`** (`poll`) gesetzt.
- ⬜ **`author` + `authors`** in io-package.json **und** `author`/`contributors`
  in package.json.
- ⬜ **`icon`** (Datei in `admin/`) und **`extIcon`** (Raw-URL darauf).
- ⬜ **`adminUI.config: "json"`** (jsonConfig).
- ⬜ Jedes in der Admin-Config editierbare Feld steht in `native` mit
  Default-Wert; verschlüsselte Felder zusätzlich in `encryptedNative`/
  `protectedNative` (für `cloudPassword` setzen!).
- ⬜ `news`-Eintrag pro veröffentlichter Version.

## 7. States & Rollen

- ⬜ **Jeder** State hat eine **gültige Rolle** aus der offiziellen Rollenliste
  (`"state"` allein ist nicht erlaubt). Deine States nutzen bereits konkrete
  Rollen (`indicator`, `text.url`, `json`, `value`, …) – einmal gegen die
  Liste prüfen, v. a. `doorbell.*` und `snapshot.*`.

## 8. Feld-/Port-Namenskonventionen

- ⬜ Ein Port-Attribut muss **`port`** heißen (hast du: `httpsPort`/`rtspPort` –
  ein echter „Haupt-Port" sollte `port` heißen; Zusatzports mit sprechendem
  Namen sind ok, aber der Checker mahnt generische Portnamen ggf. an).
- ⬜ Bind-Adresse heißt **`bind`** (bzw. `v6bind`); eine Ziel-IP für ausgehende
  Verbindungen heißt **`ip`**, nicht `bind`. (Bei dir: `host` ist ok als
  Geräte-IP; `rtspBindHost` → ggf. `bind` erwägen.)

## 9. Code-Best-Practices (Checker + Review)

- ✅ In `unload()` **alle** Timer/Intervalle/Server/Ports schließen
  (Cloud-Poller, RTSP, Stream – bereits umgesetzt).
- ⬜ Timer über **`this.setTimeout`/`this.setInterval`** (adapter-eigene)
  statt globale, damit sie beim Entladen sauber aufgeräumt werden.
- ⬜ **Kein `process.exit()`**.
- ⬜ Objekte mit `setObjectNotExists`/`extendObject` statt Überschreiben.
- ✅ `info.connection` für den Verbindungsstatus (vorhanden).
- ⬜ **Compact-Mode** testen (`common.compact: true` + Test).
- ⬜ Mit `@iobroker/create-adapter` erzeugte Struktur als Referenz nehmen –
  `package.json`/`io-package.json` **nicht** von anderen Adaptern kopieren.

## 10. Admin-Oberfläche

- ✅ jsonConfig vorhanden (`admin/jsonConfig.json`).
- ⬜ Übersetzungen i18n-basiert (`admin/i18n/<lang>/translations.json`), per
  `npm run translate` (translate-adapter) erzeugen/pflegen.
- ⬜ Kein `adminTab` ohne Rücksprache mit dem Core-Team.

## 11. Tests & CI (GitHub Actions)

- ⬜ **Standardtests** von `@iobroker/testing` nutzen (Package- und
  Integrationstest), nicht nur die eigenen `node --test`-Dateien:
  ```js
  // test/package.js
  const { tests } = require('@iobroker/testing');
  tests.packageFiles(`${__dirname}/..`);

  // test/integration.js
  const { tests } = require('@iobroker/testing');
  tests.integration(`${__dirname}/..`);
  ```
  (Deine fachlichen Unit-Tests in `test/*.test.js` darf/soll man zusätzlich
  behalten.)
- ⬜ **`test-and-release.yml`**-Workflow aus create-adapter übernehmen
  (lint → test auf mehreren Node-Versionen → Release bei Git-Tag).

## 12. `.gitignore`

- ⬜ Zeile **`.commitinfo`** ergänzen → sonst `[E9006]`.
- ⬜ `node_modules`, `.dev-server/`, Build-Artefakte ignorieren.

## 13. Adapter-Checker grün bekommen

- ⬜ `https://adapter-check.iobroker.in/` öffnen, mit GitHub einloggen,
  Repo-URL prüfen lassen **oder** per CLI:
  ```bash
  npx @iobroker/repochecker https://github.com/<user>/ioBroker.vimar-viewdoor main
  ```
- ⬜ **Alle Errors** beheben, Warnungen möglichst auch. Für neue Adapter ist
  der Checker strenger (einige Warnungen zählen dann als Fehler).

## 14. npm veröffentlichen + ioBroker als Owner

- ⬜ Adapter auf **npmjs.com** veröffentlichen (am besten via Release-Skript /
  `test-and-release`-Workflow; npm-Account mit 2FA).
- ⬜ **`iobroker`-Owner hinzufügen** (für Notfall-Fixes, Pflicht):
  ```bash
  npm owner add bluefox iobroker.vimar-viewdoor
  ```
  Die Einladung muss „bluefox" annehmen (kann 1–2 Tage dauern; ggf. erneut
  senden).

## 15. In LATEST aufnehmen (PR)

Eine der beiden Varianten:
- **CLI:** `ioBroker/ioBroker.repositories` forken & klonen, `npm i`, dann:
  ```bash
  npm run addToLatest -- --name vimar-viewdoor --type multimedia
  ```
  Änderung an `sources-dist.json` committen und **Pull Request** stellen.
- **Web:** `https://www.iobroker.dev/` → mit GitHub einloggen → Adapter wählen
  → „Manage" → **ADD TO LATEST**.

Der PR-Bot führt `@iobroker/repochecker` aus und kommentiert das Ergebnis –
erst wenn grün, wird gemerged. Danach landen neue npm-Versionen automatisch
in **latest**.

## 16. Später: in STABLE aufnehmen

- ⬜ **Forum-Testthread** im Bereich „Tester" eröffnen und um Rückmeldung bitten.
- ⬜ Nach ausreichend positivem Feedback:
  ```bash
  npm run addToStable -- --name vimar-viewdoor --version 1.0.0
  ```
  `sources-dist-stable.json` committen und PR stellen (stable hat immer eine
  **feste Version**).
- ⬜ Falls das Gerät auto-erkennbar ist: Discovery-Unterstützung erst **nach**
  Stable-Aufnahme im `discovery`-Adapter ergänzen.

---

## 17. Projektspezifische Hinweise für das Review

- Der Cloud-Teil bildet eine **inoffizielle Hersteller-API** nach (Quvii). Das
  ist für Interoperabilität üblich und enthält **keinen** Herstellercode –
  erwähne das im README (Interoperabilität, §69e UrhG), damit Reviewer es
  gleich eingeordnet haben.
- Die Cloud-Zugangsdaten sind kurzlebig; der interaktive SSO-Login
  (`doorbell.authorizeUrl` / `doorbell.loginRedirect`) ist dafür dokumentiert.
- `ffmpeg` ist für den Snapshot Voraussetzung – im README als Abhängigkeit nennen.
- Nicht ausgelieferte Dev-Tools (`tools/`) und die dekompilierten Analyse-
  artefakte dürfen **nicht** ins npm-Paket (über `files` in package.json
  steuern).
