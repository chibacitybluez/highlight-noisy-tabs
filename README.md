<img src="icons/icon-128.png" width="64" height="64" alt="Highlight Noisy Tabs Icon">

# Highlight Noisy Tabs

Eine Chrome-Erweiterung (Manifest V3), die alle Tabs deutlich hervorhebt, die gerade Audio abspielen – auch wenn dutzende Tabs gleichzeitig geöffnet sind.

## Funktionen

- **Auffälliges Favicon-Highlight**: Ersetzt oder umrahmt das Tab-Favicon mit einem leuchtenden Lautsprecher-Badge (optional mit sanft pulsierender Animation und wählbarer Akzentfarbe).
- **Tab-Titel-Markierung**: Stellt ein anpassbares Präfix (z. B. `🔊 `, `🔴 `, `🎵 `) vor den Tab-Titel und stellt den Originaltitel sauber wieder her – auch bei Single-Page-Apps wie YouTube, Spotify oder Twitch.
- **Optionale farbige Tab-Gruppe**: Fasst laute Tabs auf Wunsch automatisch in einer farbigen Chrome-Tab-Gruppe zusammen und löst sie wieder auf, sobald der Ton stoppt.
- **Automatisches Nach-links-Verschieben**: Option in den Einstellungen, mit der Tabs automatisch ganz nach links geschoben werden, sobald sie beginnen Audio abzuspielen.
- **Konfigurierbare Tastenkürzel (Shortcuts)**: Direkt in Chrome (`chrome://extensions/shortcuts` oder über den Button in den Einstellungen) frei belegbar – inklusive Standard-Kürzeln zum Springen, Pausieren, Stummschalten und Nach-links-Verschieben.
- **Toolbar-Badge & Schnellsteuerung**: Zeigt die Anzahl der aktiven Audio-Tabs direkt am Erweiterungs-Icon an. Im Popup gibt es pro spielendem Tab Buttons zum **Ganz-nach-links-Verschieben**, **Pausieren der Audioquelle**, **Stummschalten** und **Wechseln** sowie **Alle stummschalten**.
- **Live-Vorschau**: Alle visuellen Einstellungen lassen sich direkt im Popup mit einer Tab-Leisten-Vorschau konfigurieren.

## Installation in Chrome

Da die Erweiterung ohne Build-Schritt auskommt, kannst du den Projektordner direkt laden:

1. Öffne in Chrome die Adresse `chrome://extensions/`.
2. Aktiviere oben rechts den **Entwicklermodus** (*Developer mode*).
3. Klicke oben links auf **Entpackte Erweiterung laden** (*Load unpacked*).
4. Wähle diesen Ordner (`highlight-noisy-tabs`) aus.
5. Optional: Pinne **Highlight Noisy Tabs** über das Puzzle-Symbol in der Chrome-Toolbar an, um den Live-Zähler und die Schnellsteuerung immer im Blick zu haben.

> **Hinweis:** Chrome erlaubt Erweiterungen aus Sicherheitsgründen nicht, auf internen Systemseiten (z. B. `chrome://…` oder im Chrome Web Store) das Favicon oder den Titel zu ändern. Solche Tabs erscheinen dennoch im Popup-Menü und lassen sich dort direkt anspringen oder stummschalten.

## Tastenkürzel (Shortcuts)

Standardmäßig vorbelegt (jederzeit anpassbar unter `chrome://extensions/shortcuts` oder über **Einstellungen → Shortcuts in Chrome festlegen**):

| Aktion | Standard-Kürzel |
| --- | --- |
| Zum nächsten spielenden Tab wechseln | `Alt + Shift + A` |
| Alle spielenden Audioquellen pausieren | `Alt + Shift + P` |
| Alle spielenden Tabs stumm- oder lautschalten | `Alt + Shift + M` |
| Spielende Tabs ganz nach links verschieben | `Alt + Shift + L` |
| Hervorhebung aktivieren / pausieren | *(frei belegbar)* |
| Popup-Fenster öffnen | *(frei belegbar)* |

## Projektstruktur

- `manifest.json` – Manifest-V3-Konfiguration
- `src/background.js` – Service Worker für Audio-Erkennung, Badge, Tab-Gruppen & Popup-API
- `src/content.js` – Content Script für Favicon-Canvas-Rendering, Puls-Animation & Titel-Markierung
- `src/media-tracker.js` – Leichtgewichtiger `MAIN`-World-Tracker zum zuverlässigen Pausieren auch von `AudioContext`- und Detached-`Audio`-Quellen
- `src/shared/constants.js` – Standard-Einstellungen & Hilfsfunktionen
- `src/popup/` – Popup-Oberfläche (`popup.html`, `popup.css`, `popup.js`)
- `icons/` – Erweiterungs-Icons (16, 32, 48, 128 px)
