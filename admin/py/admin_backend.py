"""The lite store's web admin, its Python side (docs/lite-themes/backend-plan.md §4).

It runs in the admin page under Pyodide (admin/py/ on the site, beside build_lite_store.py) and on the Mac in tests: the
page holds the store's source (src/lite.src.json and the pictures) and asks this file to check it, to suggest colours
for a picture, to draw a picture as the app veils it, and to build a channel — the same functions the command-line tool
builds with, so the page and the Mac can never disagree about what passes.

Every call takes and returns JSON text (bytes as base64): nothing of the page's objects crosses into Python.
"""
import base64
import colorsys
import io
import json

import build_lite_store as store

_checked = {}   # picture sha -> its problems for a theme's colours (a picture is checked once per set of colours)


def _bytes(b64):
    return base64.b64decode(b64) if b64 else None


def _b64(data):
    return base64.b64encode(data).decode("ascii")


def _answer(fn):
    def call(*args):
        try:
            return json.dumps({"data": fn(*[json.loads(a) for a in args])})
        except store.BuildError as e:
            return json.dumps({"error": str(e)})
        except Exception as e:  # (shown to the user as it is: the page never breaks on a bad input)
            return json.dumps({"error": f"{e.__class__.__name__}: {e}"})
    call.__name__ = fn.__name__
    return call


def _picture_problems(t, data):
    import hashlib
    key = (hashlib.sha256(data).hexdigest(), json.dumps(t.get("colors"), sort_keys=True))
    if key not in _checked:
        _checked[key] = store.backdrop_problems(t, data)
    return _checked[key]


def _check(args):
    """{src, pictures: {id: b64}} -> {themes: {id: [problems]}, store: [problems]}: what does not pass, theme by theme."""
    src, pictures = args["src"], args.get("pictures", {})
    groups = src.get("groups", [])
    out, whole = {}, []
    ids = [t.get("id") for t in src.get("themes", [])]
    for f in src.get("featured", []):
        if f not in ids:
            whole.append(f"featured {f!r} is not a theme")
    for r in src.get("revoked", []):
        if r in ids:
            whole.append(f"{r!r} was removed for good and cannot be a theme again")
    if len(set(ids)) != len(ids):
        whole.append("two themes have the same id")
    for t in src.get("themes", []):
        tid = t.get("id")
        problems = store.source_problems(t, groups)
        if not problems:
            problems = store.colour_problems(t)
        if not problems and t.get("backdrop"):
            data = _bytes(pictures.get(tid))
            problems = ["'backdrop' is on but the picture is missing"] if data is None else _picture_problems(t, data)
        out[tid] = problems
    return {"themes": out, "store": whole}


def _build(args):
    """{src, pictures, old_catalog, revision} -> {src, files: {path: b64}}: a channel's files, built as the Mac builds
    them, at [revision]; a theme whose pack changed gets a new version (returned in src)."""
    src = json.loads(json.dumps(args["src"]))
    src["revision"] = int(args["revision"])
    pictures = args.get("pictures", {})
    old = {}
    if args.get("old_catalog"):
        old = {e["id"]: e["pack"] for e in args["old_catalog"].get("themes", [])}
    files = store.build(src, lambda tid: _bytes(pictures.get(tid)), old, auto_version=True)
    return {"src": src, "files": {k: _b64(v) for k, v in files.items()}}


# ---------------------------------------------------------------- colours from a picture


def _hex(rgb):
    return "#%02X%02X%02X" % tuple(max(0, min(255, round(v * 255))) for v in rgb)


def _hls(h, l, s):
    return colorsys.hls_to_rgb(h, max(0.0, min(1.0, l)), max(0.0, min(1.0, s)))


def _readable(rgb, on, need, darker):
    """[rgb] moved lighter or darker (its hue kept) until it reads at [need] on [on]."""
    h, l, s = colorsys.rgb_to_hls(*rgb)
    for _ in range(60):
        if store.contrast_rgb(rgb, on) >= need:
            return rgb
        l = l - 0.02 if darker else l + 0.02
        rgb = _hls(h, l, s)
    return rgb


def _on(fill):
    white, black = (1, 1, 1), (0.08, 0.08, 0.1)
    return white if store.contrast_rgb(white, fill) >= store.contrast_rgb(black, fill) else black


def _suggest(args):
    """{picture: b64} -> {light, dark}: a theme's colours made from its picture — the page and cards a tint of its main
    colour, the accent its most vivid one — each mode passing the store's gate where it can (a start to adjust)."""
    from PIL import Image
    im = Image.open(io.BytesIO(_bytes(args["picture"]))).convert("RGB")
    im.thumbnail((96, 96))
    q = im.quantize(colors=8, method=Image.Quantize.MEDIANCUT)
    pal = q.getpalette()[:24]
    counts = sorted(q.getcolors(), reverse=True)
    colours = [(n, tuple(v / 255 for v in pal[i * 3:i * 3 + 3])) for n, i in counts]
    main = colours[0][1]
    total = sum(n for n, _ in colours)
    vivid = max(colours, key=lambda nc: colorsys.rgb_to_hls(*nc[1])[2] * (0.35 + nc[0] / total) * (1 - abs(colorsys.rgb_to_hls(*nc[1])[1] - 0.5)))[1]
    mh, _, ms = colorsys.rgb_to_hls(*main)
    ah, al, as_ = colorsys.rgb_to_hls(*vivid)
    # (A pale picture's most vivid colour is still pale: the accent keeps its hue but gets colour enough to be one.)
    as_ = max(as_, 0.55)

    def mode(dark):
        if dark:
            page, card, well = _hls(mh, 0.07, ms * 0.5), _hls(mh, 0.12, ms * 0.45), _hls(mh, 0.045, ms * 0.5)
            text, dim = _hls(mh, 0.93, 0.08), _hls(mh, 0.72, 0.1)
            accent = _readable(_hls(ah, min(max(al, 0.55), 0.7), as_), page, 4.5, darker=False)
            sep, destructive, badge = "#24FFFFFF", "#FF8A80", "#FF6B6B"
        else:
            page, card, well = _hls(mh, 0.955, ms * 0.6), _hls(mh, 0.985, ms * 0.5), _hls(mh, 0.915, ms * 0.6)
            text, dim = _hls(mh, 0.1, 0.15), _hls(mh, 0.36, 0.1)
            accent = _readable(_hls(ah, min(max(al, 0.3), 0.42), as_), page, 4.5, darker=True)
            sep, destructive, badge = "#1F000000", "#C62828", "#D93025"
        dim = _readable(dim, page, 4.5, darker=not dark)
        return {
            "page": _hex(page), "card": _hex(card), "well": _hex(well), "text": _hex(text), "dim": _hex(dim),
            "accent": _hex(accent), "onAccent": _hex(_on(accent)), "destructive": destructive, "badge": badge,
            "separator": sep,
        }

    return {"light": mode(False), "dark": mode(True)}


def _veiled(args):
    """{picture: b64, colors: one mode's colours} -> {png: b64, veil}: the picture as the app draws it behind the inbox
    in that mode (270 px wide, blurred, the page's colour laid over it at the app's veil) — the admin's preview."""
    from PIL import Image, ImageFilter
    data = _bytes(args["picture"])
    c = args["colors"]
    ends = store.backdrop_ends(data)
    v, _ = store.veil_for(ends, c)
    im = Image.open(io.BytesIO(data)).convert("RGB")
    w = 270
    im = im.resize((w, max(1, round(im.height * w / im.width))), Image.BILINEAR)
    for _ in range(3):
        im = im.filter(ImageFilter.BoxBlur(7))
    page = Image.new("RGB", im.size, tuple(round(x * 255) for x in store.rgb(c["page"])))
    out = io.BytesIO()
    Image.blend(im, page, v).save(out, "PNG")
    return {"png": _b64(out.getvalue()), "veil": round(v, 2)}


check = _answer(_check)
build = _answer(_build)
suggest = _answer(_suggest)
veiled = _answer(_veiled)
