# Deadlock Death Map

Interactive web app that plots all of your **Deadlock** deaths as static pins (and optional heatmap) on **The Cursed Apple** since the **September 29, 2026** (*City Never Sleeps*) map update, powered by [deadlock-api.com](https://deadlock-api.com).

## Quick Start

Requires Python 3.10+ (no external packages needed):

```powershell
python server.py
```

Then open **http://127.0.0.1:8765** in your browser.

*(You can also open `index.html` directly, though running `server.py` enables CORS-safe PNG exports and local disk caching in `.cache/`.)*

## How to Find Your Steam Account ID

You have three easy options in the app:

1. **Search by Steam name:** Type your Steam username in the player box and click **Search**.
2. **Steam Friend Code:** Open Steam → **Friends → Add a Friend**. Your numeric **Friend Code** *is* your Steam Account ID (e.g., `167576350`).
3. **Paste any profile URL:** Paste your Steam profile link (`steamcommunity.com/profiles/7656...`), Statlocker link, or Tracklock link — the app converts Steam64 IDs automatically.

## Features

- **Static pins** (default) with optional **Heatmap** or **Both** overlay
- **Color modes:** Game Phase (Lane / Mid / Late), Team Side (Hidden King / Archmother), Hero Played, or Uniform Crimson
- **Filters:** Match time range & phase presets, Hero Played, Killed By, Team Side, Match Outcome, Specific Match, and Vertical Layer (`Z`)
- **Orientation toggle:** Rotate 180° so your base is always at the bottom
- **Killer vector:** Hover or click any pin to see where the killer was standing and the kill distance in meters
- **Zoom & pan:** Scroll to zoom, drag to pan, double-click to reset view
- **Local caching:** Match metadata is cached in browser IndexedDB (and `.cache/` when using `server.py`) so repeat loads are instant
- **PNG export:** Download a high-res 1024×1024 snapshot of your filtered death map
