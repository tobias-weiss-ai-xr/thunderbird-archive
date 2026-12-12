# Feature: Archiv in Thunderbird durchsuchen & wiederherstellen

## Problem

Das Archiv ist verschlüsselt und liegt in `~/Nextcloud/email-archive/<ns>/`.
Bisher gibt es drei Wege darauf zuzugreifen, keinen davon in Thunderbird:

1. **Web-UI** (`bun run src/ui.ts`, Port 8770) — separate Browser-Session,
   nicht in Thunderbird integriert.
2. **Options-Seite** der Extension (`options.html`) — kann schon suchen und
   anzeigen (`/api/archive/search`, `/api/archive/message`), aber:
   - **kein Wiederherstellen** (kein "diese Nachricht aus dem Archiv
     zurückholen"-Knopf),
   - keine Konto-Auswahl (bei mehreren Konten unklar, wohin restauriert wird),
   - keine Treffer-Aktionen jenseits der Anzeige.
3. **MCP-Tools / CLI** — für Agenten/Terminal, nicht für den Mail-Alltag.

Der Alltagswunsch: *Ich lese eine Mail in Thunderbird (oder suche im Archiv),
will eine archivierte Nachricht wieder in einen Ordner legen — ohne Terminal,
ohne Browser, ohne sha-Hashing manuell.*

## Lösung (minimal, nutzt was schon da ist)

### 1. Restore-Knopf in der Options-Seite (Kern-Feature)

Die Options-Seite kann schon suchen + anzeigen. Es fehlt nur der Schritt
"restaurieren". Der Server-Endpunkt `POST /api/restore` existiert bereits
(entschlüsselt, prüft den Hash, importiert via `messages.import`).

- In `options.html`/`options.js`: pro Treffer (bzw. in der Detail-Ansicht) ein
  **"In Ordner restaurieren"-Knopf**.
- Ein **Ziel-Ordner-Dropdown** (Konto → Ordner), befüllt via
  `browser.accounts.list()` + `browser.folders.getSubFolders()` — dieselbe
  Mechanik wie im Popup.
- Klick → `POST /api/restore { sha, folderId }` → Erfolg/Fehler inline anzeigen.
- Kein neuer Server-Code nötig; nur Extension-UI.

### 2. "Aus dem Archiv wiederherstellen" im Context-Menü (Optional, nice-to-have)

Rechtsklick auf eine Nachricht im Posteingang → "Archiv nach Similarity
durchsuchen" ist zu spekulant. stattdessen: Kontextmenü-Eintrag
**"Archiv-Ordner öffnen"** (wie bisher "Archiv durchsuchen") genügt.
Übersprungen — die Options-Seite ist der Such-Einstieg.

### 3. Doku + Test

- README-Abschnitt "Im Thunderbird suchen & wiederherstellen".
- Bestehende Tests bleiben grün; die Options-Seite ist重 HTML/JS ohne
  Test-Harness — manuelle Verifikation via Screenshot/OCR wie bisher.

## Nicht im Scope (bewusst weggelassen)

- **Volltext-Suche im Klartext** über das ganze Archiv (erfordert Decryption
  aller Blobs — teuer; Header-Index reicht).
- **Duplikat-Warnung** beim Restaurieren (ob die Mail schon im Zielordner ist)
  — `messages.import` ist idempotent genug; Dedup lives im Archiv.
- **Multi-Archiv-/Konto-Umschalter** in der UI — eine Instanz archiviert EIN
  Namespace (work ODER personal), das ist by design.

## Dateien

- `extension/options.html` — Ziel-Ordner-Dropdown + Restore-UI
- `extension/options.js` — Ordner-Liste, Restore-Fetch, Feedback
- `extension/options.css` — Minimal-Styling für den Knopf
- `README.md` — kurzer Abschnitt

## Verifikation

1. `bun test` grün (keine Server-Änderungen).
2. XPI neu bauen, in beiden Profilen installieren.
3. Manuell: Options-Seite öffnen → suchen → Treffer anklicken → Restore-Knopf
   → Nachricht landet im Zielordner.

## Shipped (UX evolution beyond the original plan)

The feature shipped, then the UX was iterated twice on user feedback:

1. **Search moved into the popup itself** (top, autofocus) — no options-page
   detour needed for reading. Hits preview **inline** (click or ↑/↓+Enter).
2. **Archive controls collapsed** into a „Archivieren" `<details>` that
   remembers its state and auto-opens when the server/extension is down.
3. **Ctrl+Shift+K** command opens the archive search (Thunderbird's Ctrl+K
   global search has no WebExtension API — documented limitation).
4. `Esc` clears query + results + preview; dark-theme contrast fixed
   (the original blue-on-black link bug).

The options page keeps the full reader (HTML mail) + restore flow.
