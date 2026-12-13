# Lite Theme Store (team test)

Static files of the lite theme store (the inbox themes of Messenger Chat Home), served by GitHub Pages.
Written by `tools/lite_store/export_site.py` in the app's repository; do not edit by hand.

- `staging/` — read by debug and internal test builds.
- `prod/` — read by release builds (until the store moves to the company CDN).
- `src/` — the store's source; `admin/` — the admin page that edits and publishes it (sign-in required).

Each channel: `catalog.json` (the shelf), `packs/<id>-<version>.zip` (a theme), `previews/` (small pictures).
The apps read them raw: `https://fantuangogogo.github.io/lite-theme-store/<channel>/`.
