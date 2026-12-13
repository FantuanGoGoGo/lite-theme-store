#!/usr/bin/env python3
"""Builds the lite theme store (docs/lite-themes/README.md, backend-plan.md) from tools/lite_store/lite.src.json.

    python3 tools/lite_store/build_lite_store.py [--dist DIR]

Writes the store the app carries, themestore/src/main/assets/themestore/ (catalog.json, packs/, previews/), and the
same files to --dist (default themestore/build/lite-store-dist/) for a web server: the folder is served as it is, and
the app's HttpThemeSource reads it (an address ending in "/").

A theme dresses the inbox and its pages only (no search view, no home wallpaper). Format 2:

  - A pack is `packs/<id>-<version>.zip` holding its theme.json (format 2) and, for a theme with `backdrop` on, its
    picture backdrop.webp (from tools/lite_store/backdrops/<id>.webp), drawn behind the inbox and quick reply. Zips are
    written byte for byte the same from the same source (fixed dates, sorted names), so a rebuild changes no hash.
  - The catalogue carries each pack's theme.json as `look` (the store draws a theme's screens on the phone from it,
    before the pack is downloaded) and a small copy of its picture as `cover` (previews/<id>-cover-<hash>.webp, the
    whole picture 360 px wide), from which the phone makes the screens' backdrop until the pack is there. No pictures
    of screens: the phone draws them.
  - The gate (`problems`): every theme's colours, in both modes, must read — text on the page, a card and a well at
    4.5 : 1, a drawn outline at 3 : 1 on a card — and its picture must be a portrait WebP of a phone's size, under
    1 MB, on which the page's words still read once the app veils it (the app's ThemeBackdrop.veilFor: body text 7 : 1
    and secondary 4.5 : 1 at the picture's light and dark ends, with at most a 0.92 veil). A failure stops the build
    and names the theme, the mode and the pair. The checks are plain functions on the source and the picture's bytes,
    so the store's web backend runs the same ones on an upload.

Standard library and Pillow only.
"""
import argparse
import hashlib
import io
import json
import math
import os
import re
import shutil
import sys
import zipfile

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
SRC = os.path.join(ROOT, "tools", "lite_store", "lite.src.json")
BACKDROPS = os.path.join(ROOT, "tools", "lite_store", "backdrops")
ASSETS = os.path.join(ROOT, "themestore", "src", "main", "assets", "themestore")
KEYS = ["page", "card", "well", "text", "dim", "accent", "onAccent", "destructive", "badge", "separator"]
INK_KEYS = {"line", "width", "shadow", "shadowX", "shadowY", "shadowBlur", "wobble"}
ID = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
PRICE = re.compile(r"^\$\d+\.\d\d$")
FONT = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ]{0,40}$")
PRODUCT = re.compile(r"^[a-z0-9][a-z0-9_.]{0,63}$")
COLOUR = re.compile(r"^#([0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$")
ZIP_DATE = (2026, 1, 1, 0, 0, 0)
COVER_WIDTH = 360
MAX_BACKDROP_BYTES = 1024 * 1024
# The app's LookParser.ENGINE: 2 reads `backdrop` and `fontWeights`.
ENGINE_BACKDROP = 2
CATALOG_FORMAT = 2
PACK_FORMAT = 2


class BuildError(Exception):
    """What stops a build, with its reason (the web backend shows it; the command line prints it and exits 1)."""


def fail(msg):
    raise BuildError(msg)


# ---------------------------------------------------------------- colour


def rgb(h):
    h = h.lstrip("#")
    if len(h) == 8:
        h = h[2:]
    return tuple(int(h[i:i + 2], 16) / 255 for i in (0, 2, 4))


def lin(v):
    return v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4


def unlin(v):
    v = min(max(v, 0.0), 1.0)
    return v * 12.92 if v <= 0.0031308 else 1.055 * v ** (1 / 2.4) - 0.055


def lum_rgb(c):
    r, g, b = (lin(v) for v in c)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast_rgb(a, b):
    la, lb = lum_rgb(a) + 0.05, lum_rgb(b) + 0.05
    return max(la, lb) / min(la, lb)


def contrast(a, b):
    return contrast_rgb(rgb(a), rgb(b))


def to_oklab(c):
    r, g, b = (lin(v) for v in c)
    l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b
    m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b
    s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b
    l, m, s = (math.copysign(abs(x) ** (1 / 3), x) for x in (l, m, s))
    return (0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
            1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
            0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s)


def from_oklab(o):
    L, a, b = o
    l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
    m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
    s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3
    r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
    g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
    bb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
    return tuple(unlin(v) for v in (r, g, bb))


def lerp(a, b, t):
    """Compose's Color lerp (in Oklab), as ThemeBackdrop.veilFor uses it."""
    oa, ob = to_oklab(a), to_oklab(b)
    return from_oklab(tuple(x + (y - x) * t for x, y in zip(oa, ob)))


# ---------------------------------------------------------------- the gate


def colour_problems(t):
    """What does not read in [t]'s colours, as lines; empty = they read."""
    problems = []
    for mode in ("light", "dark"):
        c = t["colors"][mode]
        for k in KEYS:
            v = c.get(k)
            if not isinstance(v, str) or not COLOUR.match(v):
                problems.append(f"{mode}.{k} is not a colour: {v!r}")
            elif k != "separator" and len(v) == 9 and v[1:3].upper() != "FF":
                problems.append(f"{mode}.{k} is not opaque: {v}")
        ink = c.get("ink", {})
        for k in ("line", "shadow"):
            if k in ink and not COLOUR.match(str(ink[k])):
                problems.append(f"{mode}.ink.{k} is not a colour: {ink[k]!r}")
        for k, lo, hi in (("width", 0, 4), ("shadowX", -8, 8), ("shadowY", -8, 8), ("shadowBlur", 0, 12), ("wobble", 0, 2)):
            if k in ink and not (isinstance(ink[k], (int, float)) and lo <= ink[k] <= hi):
                problems.append(f"{mode}.ink.{k} is out of {lo}..{hi}: {ink[k]!r}")
        unknown = set(ink) - INK_KEYS
        if unknown:
            problems.append(f"{mode}.ink has what the lite store does not draw: {sorted(unknown)}")
        if problems:
            continue
        # (As the xcore packs' rule: an outline that is drawn must show on a card, 3 : 1, its own alpha over the card.)
        if ink.get("width", 0) > 0 and "line" in ink and len(ink["line"]) == 7 and contrast(ink["line"], c["card"]) < 3:
            problems.append(f"{mode}: the outline on a card is {contrast(ink['line'], c['card']):.2f} : 1 (needs 3)")
        for a, b, need in (("text", "page", 4.5), ("text", "card", 4.5), ("text", "well", 4.5)):
            r = contrast(c[a], c[b])
            if r < need:
                problems.append(f"{mode}: {a} on {b} is {r:.2f} : 1 (needs {need})")
    return problems


def backdrop_ends(data):
    """The picture as the app makes its backdrop (270 px wide, three box blurs of 7 px): its light and dark ends (the
    90th and 10th percentiles by luminance), as Backdrops.ends."""
    from PIL import Image, ImageFilter
    im = Image.open(io.BytesIO(data)).convert("RGB")
    w = 270
    im = im.resize((w, max(1, round(im.height * w / im.width))), Image.BILINEAR)
    for _ in range(3):
        im = im.filter(ImageFilter.BoxBlur(7))
    px = list(im.getdata())
    step = max(1, len(px) // 4000)
    sample = sorted((tuple(v / 255 for v in px[i]) for i in range(0, len(px), step)), key=lum_rgb)
    at = lambda f: sample[min(len(sample) - 1, max(0, int(len(sample) * f)))]
    return at(0.9), at(0.1)


def veil_for(ends, c):
    """ThemeBackdrop.veilFor: the least veil of the page's colour (0.6..0.92) under which the body text reads at 7 : 1
    and the secondary at 4.5 : 1 on both ends; and whether it was reached."""
    page, text, dim = rgb(c["page"]), rgb(c["text"]), rgb(c["dim"])
    v = 0.6
    while v < 0.92:
        if all(contrast_rgb(text, lerp(e, page, v)) >= 7 and contrast_rgb(dim, lerp(e, page, v)) >= 4.5 for e in ends):
            return v, True
        v += 0.02
    v = 0.92
    ok = all(contrast_rgb(text, lerp(e, page, v)) >= 7 and contrast_rgb(dim, lerp(e, page, v)) >= 4.5 for e in ends)
    return v, ok


def backdrop_problems(t, data):
    """What is wrong with [t]'s picture [data], as lines; empty = it can go behind the inbox."""
    from PIL import Image
    try:
        im = Image.open(io.BytesIO(data))
        im.load()
    except Exception as e:
        return [f"the picture does not open ({e.__class__.__name__})"]
    problems = []
    if im.format != "WEBP":
        problems.append(f"the picture is {im.format}, not WebP")
    if im.width < 720 or im.height < 1280 or im.height < im.width or im.width > 4096 or im.height > 4096:
        problems.append(f"the picture must be portrait, 720 x 1280 to 4096 a side (is {im.width} x {im.height})")
    if len(data) > MAX_BACKDROP_BYTES:
        problems.append(f"the picture is {len(data) // 1024} KB (at most {MAX_BACKDROP_BYTES // 1024})")
    if problems:
        return problems
    ends = backdrop_ends(data)
    for mode in ("light", "dark"):
        v, ok = veil_for(ends, t["colors"][mode])
        if not ok:
            problems.append(f"{mode}: the words do not read on this picture even under the strongest veil ({v:.2f}); a calmer or darker/lighter picture is needed")
    return problems


def source_problems(t, groups):
    """What is wrong with one source entry [t] besides its colours and picture."""
    problems = []
    tid = t.get("id")
    if not isinstance(tid, str) or not ID.match(tid):
        return [f"id {tid!r} is not valid (a-z, 0-9, '-', '_'; at most 32)"]
    if t.get("group") not in groups:
        problems.append(f"group {t.get('group')!r} is not one of {groups}")
    if t.get("price") is not None and not PRICE.match(str(t["price"])):
        problems.append(f"price {t['price']!r} (\"$0.99\" or null)")
    if t.get("font") is not None and not FONT.match(str(t["font"])):
        problems.append(f"font {t['font']!r}")
    w = t.get("fontWeights")
    if w is not None and (not isinstance(w, list) or not w or any(not isinstance(x, int) or x % 100 or not 100 <= x <= 900 for x in w)):
        problems.append(f"fontWeights {w!r} (100..900 in hundreds)")
    if t.get("productId") is not None and not PRODUCT.match(str(t["productId"])):
        problems.append(f"productId {t['productId']!r}")
    if not (isinstance(t.get("cornerCard"), (int, float)) and 0 <= t["cornerCard"] <= 40):
        problems.append(f"cornerCard {t.get('cornerCard')!r} (0..40)")
    if not (isinstance(t.get("version"), int) and t["version"] >= 1):
        problems.append(f"version {t.get('version')!r}")
    if not isinstance(t.get("backdrop"), bool):
        problems.append("'backdrop' must be true or false")
    if not isinstance(t.get("hidden", False), bool):
        problems.append("'hidden' must be true or false")
    for k in ("title", "tagline"):
        if not isinstance(t.get(k), str) or not t[k].strip():
            problems.append(f"{k} is empty")
    return problems


# ---------------------------------------------------------------- output


def theme_json(t):
    """The pack's theme.json (format 2), as an object."""
    theme = {
        "format": PACK_FORMAT,
        "id": t["id"],
        "version": t["version"],
        "title": t["title"],
        "minEngine": ENGINE_BACKDROP if t["backdrop"] else 1,
        "font": t["font"],
        "corners": {"card": t["cornerCard"]},
        "dashedSeparators": t["dashedSeparators"],
        "light": t["colors"]["light"],
        "dark": t["colors"]["dark"],
    }
    if t.get("font") and t.get("fontWeights"):
        theme["fontWeights"] = t["fontWeights"]
    if t["backdrop"]:
        theme["backdrop"] = "backdrop.webp"
    return theme


def pack_bytes(theme, backdrop):
    body = json.dumps(theme, indent=1, ensure_ascii=False, sort_keys=True).encode("utf-8") + b"\n"
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data, method in (("backdrop.webp", backdrop, zipfile.ZIP_STORED), ("theme.json", body, zipfile.ZIP_DEFLATED)):
            if data is None:
                continue
            info = zipfile.ZipInfo(name, date_time=ZIP_DATE)
            info.compress_type = method
            info.external_attr = 0o644 << 16
            z.writestr(info, data)
    return out.getvalue()


def cover_bytes(data):
    """A theme's picture, whole, [COVER_WIDTH] px wide: what the store makes a screen's backdrop from before the pack is there."""
    from PIL import Image
    im = Image.open(io.BytesIO(data)).convert("RGB")
    im = im.resize((COVER_WIDTH, round(im.height * COVER_WIDTH / im.width)), Image.LANCZOS)
    out = io.BytesIO()
    im.save(out, "WEBP", quality=80, method=6)
    return out.getvalue()


def build(src, read_backdrop, old_packs, auto_version=False):
    """The store's files (path -> bytes) from the source [src]; [read_backdrop](id) gives a picture's bytes; [old_packs]
    (id -> the last catalogue's pack entry) holds a changed pack to a new version — with [auto_version] the theme's
    `version` in [src] is raised instead (the web backend's way). Stops on any problem."""
    themes = src["themes"]
    groups = src["groups"]
    featured = src.get("featured", [])
    revoked = src.get("revoked", [])
    ids = [t.get("id") for t in themes]
    for f in featured:
        if f not in ids:
            fail(f"featured {f!r} is not a theme")
    for r in revoked:
        if r in ids:
            fail(f"{r!r} is revoked and still a theme: an id taken out is never used again")
    problems = []
    seen = set()
    pictures = {}
    for t in themes:
        tid = t.get("id")
        if tid in seen:
            problems.append(f"{tid}: used twice")
        seen.add(tid)
        own = source_problems(t, groups)
        if own:
            problems += [f"{tid}: {p}" for p in own]
            continue
        problems += [f"{tid}: {p}" for p in colour_problems(t)]
        if t["backdrop"]:
            data = read_backdrop(tid)
            if data is None:
                problems.append(f"{tid}: 'backdrop' is on but the picture is missing")
                continue
            pictures[tid] = data
            problems += [f"{tid}: {p}" for p in backdrop_problems(t, data)]
    if problems:
        fail("the store does not build:\n  " + "\n  ".join(problems))

    files = {}
    entries = []
    for t in themes:
        tid = t["id"]
        prior = old_packs.get(tid)
        if prior and auto_version and t["version"] < prior["version"]:
            t["version"] = prior["version"]
        theme = theme_json(t)
        pb = pack_bytes(theme, pictures.get(tid))
        sha = hashlib.sha256(pb).hexdigest()
        if prior and prior["version"] == t["version"] and prior["sha256"] != sha:
            if not auto_version:
                fail(f"{tid}: the pack changed but its version did not (raise 'version' to {t['version'] + 1})")
            t["version"] += 1
            theme = theme_json(t)
            pb = pack_bytes(theme, pictures.get(tid))
            sha = hashlib.sha256(pb).hexdigest()
        ppath = f"packs/{tid}-{t['version']}.zip"
        files[ppath] = pb
        entry = {
            "id": tid,
            "title": t["title"],
            "tagline": t["tagline"],
            "group": t["group"],
            "price": t["price"],
            "dark": t["dark"],
            "pack": {"path": ppath, "sha256": sha, "size": len(pb), "version": t["version"], "minEngine": theme["minEngine"]},
            "swatch": {"page": t["colors"]["light"]["page"], "card": t["colors"]["light"]["card"], "accent": t["colors"]["light"]["accent"]},
            "look": theme,
        }
        if t.get("productId"):
            entry["productId"] = t["productId"]
        if t.get("hidden"):
            entry["hidden"] = True
        if tid in pictures:
            cb = cover_bytes(pictures[tid])
            cover = f"previews/{tid}-cover-{hashlib.sha256(cb).hexdigest()[:8]}.webp"
            files[cover] = cb
            entry["cover"] = cover
        entries.append(entry)

    catalog = {
        "format": CATALOG_FORMAT,
        "revision": src["revision"],
        "billing": src["billing"],
        "groups": groups,
        "featured": featured,
        "revoked": revoked,
        "themes": entries,
    }
    files["catalog.json"] = (json.dumps(catalog, indent=1, ensure_ascii=False) + "\n").encode("utf-8")
    return files


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dist", default=os.path.join(ROOT, "themestore", "build", "lite-store-dist"))
    args = ap.parse_args()

    src = json.load(open(SRC, encoding="utf-8"))
    old = {}
    old_catalog = os.path.join(ASSETS, "catalog.json")
    if os.path.isfile(old_catalog):
        old = {e["id"]: e["pack"] for e in json.load(open(old_catalog, encoding="utf-8"))["themes"]}

    def read_backdrop(tid):
        path = os.path.join(BACKDROPS, tid + ".webp")
        return open(path, "rb").read() if os.path.isfile(path) else None

    files = build(src, read_backdrop, old)
    for where in (ASSETS, args.dist):
        if os.path.isdir(where):
            shutil.rmtree(where)
        for name, data in files.items():
            path = os.path.join(where, name)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "wb") as f:
                f.write(data)
    total = sum(len(d) for d in files.values())
    themes = len(src["themes"])
    print(f"lite store: {themes} themes, revision {src['revision']}, {total / 1024:.0f} KB -> {os.path.relpath(ASSETS, ROOT)} and {os.path.relpath(args.dist, ROOT)}")


if __name__ == "__main__":
    try:
        main()
    except BuildError as e:
        print("build_lite_store: " + str(e), file=sys.stderr)
        sys.exit(1)
