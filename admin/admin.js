'use strict';
// The lite theme store's admin (docs/lite-themes/backend-plan.md §4). A static page on the site's GitHub Pages: there
// is no server. It reads the store's source from the site's repository (src/lite.src.json, src/backdrops/), lets the
// operator order, feature, hide, price, edit, add and remove themes, checks every change with the store's own Python
// (build_lite_store.py + admin_backend.py, run in the page by Pyodide — the same rules as the Mac's tool), and writes:
//
//   Publish to staging   one commit: src/ (the source) and staging/ (the channel built from it), revision + 1
//   Promote              one commit: prod/ becomes the very tree staging/ is
//   Restore (history)    one commit: a channel (and, for staging, src/) as it was at an earlier commit, revision + 1
//                        (phones only take a catalogue with a higher revision)
//
// Every write moves the branch forward from the commit this page read (never forced): if someone else wrote meanwhile,
// nothing is written and the page says to reload.
//
// The sign-in: auth.json holds the token sealed (AES-256-GCM) with a key made from the user name and password
// (PBKDF2-HMAC-SHA256); tools/lite_store/admin_auth.py writes it. The opened token lives in this closure for the visit
// only — never in storage, never on window — and goes only to api.github.com.
(() => {
  const OWNER = 'FantuanGoGoGo';
  const REPO = 'lite-theme-store';
  const API = `https://api.github.com/repos/${OWNER}/${REPO}/`;
  const BRANCH = new URLSearchParams(location.search).get('branch') || 'main';
  const AAD = 'lite-theme-store-admin/auth/v1';            // (admin_auth.py has the same)
  const ROUNDS = [600000, 10000000];
  const FAILS_KEY = 'lite-admin-signin-fails';
  const SRC = 'src/lite.src.json';
  const PICS = 'src/backdrops/';
  const CHANNELS = ['staging', 'prod'];
  const KEYS = ['page', 'card', 'well', 'text', 'dim', 'accent', 'onAccent', 'destructive', 'badge', 'separator'];
  const PRICES = [null, '$0.99', '$1.99', '$2.99'];
  const ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
  const MAX_PICTURE = 1024 * 1024;

  // Python: one version of Pyodide, its files held to the hashes of the day it was pinned (the xcore editor's pins).
  // Its packages (Pillow) are checked by Pyodide itself against the pinned lock file's sha256.
  const PYODIDE = {
    version: '0.29.5',
    base: 'https://cdn.jsdelivr.net/pyodide/v0.29.5/full/',
    files: {
      'pyodide.js': 'sha384-VR47TfKeAmT7vMej7bwOVg0tHTQLLGMSIpsXtFMCZG5OpKZSIXoSLtGY//qHcxc6',
      'pyodide.asm.js': 'sha384-8mBRd9rjeP9blbPmWuCum2qq484+GPVFDSaebLOh+ryUrQZz9SJ4v2dh4STKX9Jo',
      'pyodide.asm.wasm': 'sha384-8LoW84uYNGn2avpfQNVvzVXqylKrFwJgbBNJ87g6D5Ud+8bzAJzOV38jQkOpVBq7',
      'python_stdlib.zip': 'sha384-qFTVfVvRHvt1V/9yXR9tJ0uAKF7men+qhxh13+YPQPYWYMAq4dKaaL6N+/DIo4gR',
      'pyodide-lock.json': 'sha384-xDHcZeNLjl7+brzrlYDRbrxe3I9kROtVuWNljcqvsUtLl47M+jg2UGQ13S7KV5Xc',
    },
  };
  const PY_FILES = ['build_lite_store.py', 'admin_backend.py'];

  const plainFetch = window.fetch.bind(window);
  const fetched = new Map();
  function pinned(name) {
    const hash = PYODIDE.files[name];
    if (!fetched.has(name)) fetched.set(name, plainFetch(PYODIDE.base + name, { integrity: hash, mode: 'cors', credentials: 'omit' }).catch(() => { throw new Error(name); }));
    return fetched.get(name).then((r) => r.clone());
  }
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(PYODIDE.base)) {
      const name = url.slice(PYODIDE.base.length);
      if (PYODIDE.files[name]) return pinned(name);
      // A package (Pillow's wheel): Pyodide checks it against the pinned lock file's hash.
      return plainFetch(input, { ...(init || {}), credentials: 'omit' });
    }
    return plainFetch(input, init);
  };

  const $ = (id) => document.getElementById(id);
  const el = (tag, props = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') e.className = v;
      else if (k === 'style') e.style.cssText = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) e.append(k instanceof Node ? k : document.createTextNode(String(k)));
    return e;
  };
  const utf8 = (s) => new TextEncoder().encode(s);
  const text = (b) => new TextDecoder().decode(b);
  const unb64 = (s) => Uint8Array.from(atob(s.replace(/\s/g, '')), (c) => c.charCodeAt(0));
  const b64 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };
  const joined = (a, b) => { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };
  const clone = (o) => JSON.parse(JSON.stringify(o));
  async function blobSha(bytes) {
    const d = await crypto.subtle.digest('SHA-1', joined(utf8(`blob ${bytes.length}\0`), bytes));
    return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('');
  }

  // ---------------------------------------------------------------- state

  let token = null;
  let py = null;               // { check, build, suggest, veiled }: JSON text in and out
  let head = null;             // the commit this page read
  let tree = new Map();        // path -> { sha, type } (recursive) at [head]
  let src = null;              // the source being edited
  let readSrc = '';            // the source as read (to tell unpublished changes)
  let pictures = {};           // id -> base64 webp (as read, or as uploaded)
  let readPictures = {};
  let catalogs = {};           // channel -> catalog (as read)
  let selected = null;         // theme id being edited
  let checked = { themes: {}, store: [] };
  let busy = false;

  const status = (msg, bad = false) => { $('status').textContent = msg; $('status').className = 'status' + (bad ? ' bad' : ''); };

  // ---------------------------------------------------------------- GitHub

  async function gh(path, { method = 'GET', body, raw = false } = {}) {
    const r = await plainFetch(API + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      credentials: 'omit',
    });
    if (!r.ok) {
      const e = new Error(`GitHub ${method} ${path.split('?')[0]}: ${r.status} ${(await r.text()).slice(0, 200)}`);
      e.status = r.status;
      throw e;
    }
    return raw ? r : r.json();
  }
  const blobBytes = async (sha) => unb64((await gh(`git/blobs/${sha}`)).content);

  async function readRepo() {
    const ref = await gh(`git/ref/heads/${encodeURIComponent(BRANCH)}`);
    head = ref.object.sha;
    const commit = await gh(`git/commits/${head}`);
    const t = await gh(`git/trees/${commit.tree.sha}?recursive=1`);
    if (t.truncated) throw new Error('the repository tree is too large to read whole');
    tree = new Map(t.tree.map((e) => [e.path, { sha: e.sha, type: e.type }]));
    tree.set('', { sha: commit.tree.sha, type: 'tree' });
    if (!tree.has(SRC)) throw new Error(`${SRC} is not on ${BRANCH}: export the source to the site first (export_site.py --seed-src)`);
    src = JSON.parse(text(await blobBytes(tree.get(SRC).sha)));
    readSrc = JSON.stringify(src);
    catalogs = {};
    for (const c of CHANNELS) {
      const e = tree.get(`${c}/catalog.json`);
      catalogs[c] = e ? JSON.parse(text(await blobBytes(e.sha))) : null;
    }
    pictures = {};
    await Promise.all(src.themes.filter((t) => t.backdrop).map(async (t) => {
      const e = tree.get(`${PICS}${t.id}.webp`);
      if (e) pictures[t.id] = b64(await blobBytes(e.sha));
    }));
    readPictures = { ...pictures };
  }

  /**
   * One commit on top of [head]: [files] path -> bytes (null = delete), [trees] path -> tree sha (a whole folder put
   * as it is). The branch is moved forward only from [head]: a branch someone else moved meanwhile is left alone.
   */
  async function commit(message, files, trees = {}) {
    const entries = [];
    for (const [path, bytes] of Object.entries(files)) {
      if (bytes === null) {
        if (tree.has(path)) entries.push({ path, mode: '100644', type: 'blob', sha: null });
        continue;
      }
      const sha = await blobSha(bytes);
      if (tree.get(path)?.sha === sha) continue;
      const made = await gh('git/blobs', { method: 'POST', body: { content: b64(bytes), encoding: 'base64' } });
      if (made.sha !== sha) throw new Error(`GitHub stored ${path} as ${made.sha}, not ${sha}`);
      entries.push({ path, mode: '100644', type: 'blob', sha });
    }
    for (const [path, sha] of Object.entries(trees)) {
      if (tree.get(path)?.sha !== sha) entries.push({ path, mode: '040000', type: 'tree', sha });
    }
    if (!entries.length) return false;
    const made = await gh('git/trees', { method: 'POST', body: { base_tree: tree.get('').sha, tree: entries } });
    const c = await gh('git/commits', { method: 'POST', body: { message, tree: made.sha, parents: [head] } });
    try {
      await gh(`git/refs/heads/${encodeURIComponent(BRANCH)}`, { method: 'PATCH', body: { sha: c.sha, force: false } });
    } catch (e) {
      if (e.status === 422 || e.status === 409) throw new Error('Someone else wrote to the store just now: nothing was written. Reload the page and make the change again.');
      throw e;
    }
    return true;
  }

  // ---------------------------------------------------------------- sign-in

  function fails() {
    try { const f = JSON.parse(localStorage.getItem(FAILS_KEY)); return f && f.n > 0 ? f : { n: 0, until: 0 }; } catch (e) { return { n: 0, until: 0 }; }
  }
  let failed = fails();
  const wait = () => Math.max(0, Math.ceil((failed.until - Date.now()) / 1000));
  function count(wrong) {
    failed = wrong ? { n: failed.n + 1, until: Date.now() + 1000 * Math.min(300, 2 ** failed.n) } : { n: 0, until: 0 };
    try { if (wrong) localStorage.setItem(FAILS_KEY, JSON.stringify(failed)); else localStorage.removeItem(FAILS_KEY); } catch (e) { /* (this visit only) */ }
  }

  async function signIn(user, password) {
    if (window.top !== window.self) throw new Error('This page is shown inside another page: open it by itself to sign in');
    if (wait() > 0) throw new Error(`Too many tries: wait ${wait()} s`);
    const r = await plainFetch('auth.json', { cache: 'no-store' });
    if (!r.ok) throw new Error('This site has no sign-in file (admin/auth.json): write it with admin_auth.py on the Mac');
    const sealed = await r.json();
    let parts;
    try {
      if (sealed.v !== 1 || sealed.kdf !== 'PBKDF2-HMAC-SHA256' || sealed.cipher !== 'AES-256-GCM' || !Number.isInteger(sealed.iterations) || sealed.iterations < ROUNDS[0] || sealed.iterations > ROUNDS[1]) throw 0;
      parts = { salt: unb64(sealed.salt), iv: unb64(sealed.iv), data: unb64(sealed.sealed) };
      if (parts.salt.length !== 16 || parts.iv.length !== 12 || parts.data.length <= 16) throw 0;
    } catch (e) {
      throw new Error('The sign-in file (auth.json) is damaged: write it again with admin_auth.py');
    }
    const salt = joined(parts.salt, utf8(user.trim().normalize('NFC')));
    const from = await crypto.subtle.importKey('raw', utf8(password.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: sealed.iterations }, from, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    let opened;
    try {
      opened = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: parts.iv, additionalData: utf8(AAD), tagLength: 128 }, key, parts.data);
    } catch (e) {
      count(true);
      return false;
    }
    token = String(JSON.parse(text(new Uint8Array(opened))).token);
    count(false);
    return true;
  }

  // ---------------------------------------------------------------- Python

  const script = (name) => new Promise((ok, no) => {
    const e = document.createElement('script');
    e.src = PYODIDE.base + name;
    e.integrity = PYODIDE.files[name];
    e.crossOrigin = 'anonymous';
    e.onload = ok;
    e.onerror = () => no(new Error(name));
    document.head.append(e);
  });

  async function bootPython() {
    await Promise.all([script('pyodide.asm.js'), script('pyodide.js'), pinned('pyodide.asm.wasm'), pinned('python_stdlib.zip'), pinned('pyodide-lock.json')]);
    const pyodide = await window.loadPyodide({ indexURL: PYODIDE.base });
    if (pyodide.version !== PYODIDE.version) throw new Error(`Pyodide ${pyodide.version}`);
    await pyodide.loadPackage('pillow', { messageCallback: () => {} });
    pyodide.FS.mkdirTree('/admin');
    for (const n of PY_FILES) {
      const r = await plainFetch(`py/${n}`, { cache: 'no-store' });
      if (!r.ok) throw new Error(`py/${n}: ${r.status}`);
      pyodide.FS.writeFile(`/admin/${n}`, new Uint8Array(await r.arrayBuffer()));
    }
    pyodide.runPython('import sys\nsys.path.insert(0, "/admin")\nimport admin_backend');
    const b = pyodide.pyimport('admin_backend');
    const call = (fn) => (...args) => {
      const out = JSON.parse(b[fn](...args.map((a) => JSON.stringify(a))));
      if ('error' in out) throw new Error(out.error);
      return out.data;
    };
    py = { check: call('check'), build: call('build'), suggest: call('suggest'), veiled: call('veiled') };
  }

  // ---------------------------------------------------------------- the source

  const theme = (id) => src.themes.find((t) => t.id === id);
  const dirty = () => JSON.stringify(src) !== readSrc || Object.keys(pictures).some((k) => pictures[k] !== readPictures[k]) || Object.keys(readPictures).some((k) => !(k in pictures));
  const revisionNow = () => Math.max(src.revision || 0, ...CHANNELS.map((c) => catalogs[c]?.revision || 0));

  function changed() {
    // Featured follows the list's order.
    src.featured = src.themes.filter((t) => (src.featured || []).includes(t.id)).map((t) => t.id);
    $('dirty').hidden = !dirty();
    $('discard').hidden = !dirty();
    scheduleCheck();
    renderList();
  }

  let checkTimer = 0;
  function scheduleCheck() {
    clearTimeout(checkTimer);
    checkTimer = setTimeout(runCheck, 300);
  }
  function runCheck() {
    try {
      checked = py.check({ src, pictures });
    } catch (e) {
      checked = { themes: {}, store: [e.message] };
    }
    renderList();
    renderProblems();
    const bad = checked.store.length || Object.values(checked.themes).some((p) => p.length);
    $('publish').disabled = busy || !dirty() || !!bad;
  }

  // ---------------------------------------------------------------- rendering

  function renderChannels() {
    for (const c of CHANNELS) {
      const cat = catalogs[c];
      $(`chip-${c}`).textContent = `${c[0].toUpperCase() + c.slice(1)} rev ${cat ? cat.revision : '–'}`;
    }
    const s = catalogs.staging, p = catalogs.prod;
    $('promote').disabled = busy || !s || s.revision <= (p?.revision || 0) || tree.get('staging')?.sha === tree.get('prod')?.sha;
  }

  function coverUrl(id) {
    const e = catalogs.staging?.themes?.find((t) => t.id === id);
    return e?.cover ? `../staging/${e.cover}` : null;
  }

  function renderList() {
    const ol = $('themes');
    ol.replaceChildren();
    src.themes.forEach((t, i) => {
      const problems = checked.themes[t.id] || [];
      const featured = (src.featured || []).includes(t.id);
      const local = pictures[t.id] !== readPictures[t.id] && pictures[t.id];
      const bg = local ? `url(data:image/webp;base64,${pictures[t.id]})` : coverUrl(t.id) ? `url(${coverUrl(t.id)})` : 'none';
      const li = el('li', { class: (t.id === selected ? 'on ' : '') + (t.hidden ? 'hidden-theme' : ''), onclick: () => select(t.id) },
        el('div', { class: 'move' },
          el('button', { title: 'Up', disabled: i === 0, onclick: (e) => { e.stopPropagation(); move(i, -1); } }, '▲'),
          el('button', { title: 'Down', disabled: i === src.themes.length - 1, onclick: (e) => { e.stopPropagation(); move(i, 1); } }, '▼')),
        el('div', { class: 'swatch', style: `background-color:${t.colors?.light?.page || '#ccc'};background-image:${bg}` }),
        el('div', {},
          el('div', { class: 'name' }, t.title || t.id),
          el('div', { class: 'meta' }, `${t.group || '–'} · ${t.price || 'Free'} · v${t.version}`),
          problems.length ? el('div', { class: 'badge-bad' }, `${problems.length} problem${problems.length > 1 ? 's' : ''}`) : null),
        el('div', { class: 'flags' },
          el('button', { class: featured ? 'lit' : '', title: 'Featured', onclick: (e) => { e.stopPropagation(); toggleFeatured(t.id); } }, '★'),
          el('button', { class: t.hidden ? 'lit' : '', title: t.hidden ? 'Hidden (off the shelf): show again' : 'Hide (take off the shelf)', onclick: (e) => { e.stopPropagation(); t.hidden = !t.hidden; if (!t.hidden) delete t.hidden; changed(); } }, t.hidden ? 'Hidden' : 'Hide')));
      ol.append(li);
    });
    $('revoked').textContent = (src.revoked || []).join(', ') || 'none';
    if (document.activeElement !== $('groups')) $('groups').value = (src.groups || []).join(', ');
  }

  function move(i, d) {
    const [t] = src.themes.splice(i, 1);
    src.themes.splice(i + d, 0, t);
    changed();
  }

  function toggleFeatured(id) {
    const f = new Set(src.featured || []);
    if (f.has(id)) f.delete(id); else f.add(id);
    src.featured = [...f];
    changed();
  }

  function renderProblems() {
    const ul = $('problems');
    ul.replaceChildren();
    const mine = selected ? (checked.themes[selected] || []) : [];
    const all = [...checked.store, ...mine];
    const others = Object.entries(checked.themes).filter(([id, p]) => id !== selected && p.length).map(([id, p]) => `${id}: ${p.length} problem${p.length > 1 ? 's' : ''}`);
    if (!all.length && !others.length) ul.append(el('li', { class: 'ok' }, '✓ Everything passes the store\'s checks'));
    all.forEach((p) => ul.append(el('li', {}, p)));
    others.forEach((p) => ul.append(el('li', {}, p)));
  }

  function select(id) {
    selected = id;
    renderList();
    renderEditor();
    renderPreview();
    renderProblems();
  }

  function field(label, input) { return el('label', {}, label, input); }

  function renderEditor() {
    const box = $('editor');
    box.replaceChildren();
    const t = selected && theme(selected);
    if (!t) { box.append(el('p', { class: 'dim' }, 'Pick a theme on the left, or add one.')); return; }
    const set = (k, v) => { if (v === '' || v === null || v === undefined) delete t[k]; else t[k] = v; changed(); };
    const title = el('input', { value: t.title || '', maxlength: 32, oninput: (e) => set('title', e.target.value) });
    const tagline = el('input', { value: t.tagline || '', maxlength: 120, oninput: (e) => set('tagline', e.target.value) });
    const group = el('select', { onchange: (e) => set('group', e.target.value) }, ...(src.groups || []).map((g) => el('option', { value: g, selected: g === t.group }, g)));
    const price = el('select', { onchange: (e) => { t.price = e.target.value || null; changed(); } }, ...PRICES.map((p) => el('option', { value: p || '', selected: (t.price || null) === p }, p || 'Free')));
    const product = el('input', { value: t.productId || '', placeholder: t.id, oninput: (e) => set('productId', e.target.value.trim()) });
    const dark = el('input', { type: 'checkbox', checked: !!t.dark, onchange: (e) => { t.dark = e.target.checked; changed(); } });
    const corner = el('input', { type: 'number', min: 0, max: 40, value: t.cornerCard, oninput: (e) => { t.cornerCard = Number(e.target.value); changed(); renderPreview(); } });
    const dashed = el('input', { type: 'checkbox', checked: !!t.dashedSeparators, onchange: (e) => { t.dashedSeparators = e.target.checked; changed(); } });
    const font = el('input', { value: t.font || '', placeholder: 'Google font, e.g. Manrope (empty = the app\'s)', oninput: (e) => { t.font = e.target.value.trim() || null; if (!t.font) delete t.fontWeights; changed(); renderPreview(); } });
    const weights = el('div', { class: 'weights' }, ...[100, 200, 300, 400, 500, 600, 700, 800, 900].map((w) => el('label', {},
      el('input', { type: 'checkbox', checked: (t.fontWeights || []).includes(w), onchange: (e) => {
        const s = new Set(t.fontWeights || []); if (e.target.checked) s.add(w); else s.delete(w);
        t.fontWeights = [...s].sort((a, b) => a - b); if (!t.fontWeights.length) delete t.fontWeights; changed();
      } }), w)));

    const colours = el('div', { class: 'colours' }, el('span'), el('span', { class: 'head' }, 'Light mode'), el('span', { class: 'head' }, 'Dark mode'));
    for (const k of KEYS) {
      colours.append(el('span', { class: 'small' }, k));
      for (const m of ['light', 'dark']) colours.append(colourInput(t, m, k));
    }
    const thumb = el('div', { class: 'thumb', style: pictures[t.id] ? `background-image:url(data:image/webp;base64,${pictures[t.id]})` : '' });
    const file = el('input', { type: 'file', accept: 'image/*', onchange: (e) => e.target.files[0] && takePicture(t, e.target.files[0]) });
    const picture = el('div', { class: 'picture' }, thumb, el('div', { class: 'form' },
      el('p', { class: 'small dim' }, 'Drawn behind the inbox and quick reply (never the home wallpaper). Portrait, at least 720 × 1280; made a WebP under 1 MB here. The page\'s words must read on it under the app\'s veil.'),
      file,
      el('div', { class: 'row' },
        el('button', { disabled: !pictures[t.id], onclick: () => suggest(t) }, 'Suggest colours from the picture'),
        el('button', { class: 'quiet', disabled: !t.backdrop, onclick: () => { t.backdrop = false; delete pictures[t.id]; changed(); renderEditor(); renderPreview(); } }, 'No picture'))));

    box.append(el('div', { class: 'form' },
      el('h2', {}, `${t.title || t.id}`, el('span', { class: 'dim small' }, `  ·  id ${t.id} · v${t.version}`)),
      el('div', { class: 'row' }, field('Title', title), field('Group', group), field('Price', price)),
      field('Tagline', tagline),
      el('h3', {}, 'Picture'), picture,
      el('h3', {}, 'Colours'), colours,
      el('h3', {}, 'Type and shape'),
      el('div', { class: 'row' }, field('Typeface', font), field('Card corner (dp)', corner)),
      field('Weights the typeface has', weights),
      el('div', { class: 'row' }, el('label', {}, el('span', {}, dashed, ' Dashed separators')), el('label', {}, el('span', {}, dark, ' Dark in light mode too'))),
      field('Play product id (for billing later; empty = the theme\'s id)', product),
      el('details', {}, el('summary', { class: 'dim' }, 'Outline and shadow (advanced)'), inkEditor(t)),
      el('div', { class: 'danger-zone' },
        el('button', { class: 'danger', onclick: () => removeForGood(t) }, 'Remove for good…'),
        el('span', { class: 'dim small' }, 'Takes it off every phone and retires its id. To stop selling it but leave it with whoever wears it, use Hide.'))));
    if (t.font) ensureFont(t.font);
  }

  function colourInput(t, mode, key) {
    const value = (t.colors?.[mode]?.[key]) || '';
    const hex6 = /^#[0-9a-fA-F]{6}$/.test(value) ? value : /^#[0-9a-fA-F]{8}$/.test(value) ? '#' + value.slice(3) : '#000000';
    const txt = el('input', { type: 'text', value, oninput: (e) => { t.colors[mode][key] = e.target.value.trim(); pick.value = /^#[0-9a-fA-F]{6}$/.test(e.target.value) ? e.target.value : pick.value; changed(); renderPreviewSoon(); } });
    const pick = el('input', { type: 'color', value: hex6, oninput: (e) => {
      const keepAlpha = /^#[0-9a-fA-F]{8}$/.test(t.colors[mode][key]) ? t.colors[mode][key].slice(0, 3) : '#';
      t.colors[mode][key] = (keepAlpha + e.target.value.slice(1)).toUpperCase();
      txt.value = t.colors[mode][key]; changed(); renderPreviewSoon();
    } });
    return el('div', { class: 'colour' }, pick, txt);
  }

  function inkEditor(t) {
    const area = el('textarea', { rows: 8, spellcheck: 'false', style: 'width:100%;font-family:ui-monospace,Menlo,monospace;font-size:12px' });
    area.value = JSON.stringify({ light: t.colors.light.ink || null, dark: t.colors.dark.ink || null }, null, 1);
    const note = el('p', { class: 'small dim' }, 'Per mode: line (#colour), width 0–4, shadow (#colour), shadowX / shadowY −8–8, shadowBlur 0–12, wobble 0–2. null = none.');
    area.addEventListener('input', () => {
      try {
        const v = JSON.parse(area.value);
        for (const m of ['light', 'dark']) { if (v[m]) t.colors[m].ink = v[m]; else delete t.colors[m].ink; }
        note.textContent = 'Read.'; changed();
      } catch (e) { note.textContent = 'Not JSON yet: ' + e.message; }
    });
    return el('div', { class: 'form' }, note, area);
  }

  const loadedFonts = new Set();
  function ensureFont(name) {
    if (loadedFonts.has(name) || !/^[A-Za-z0-9][A-Za-z0-9 ]{0,40}$/.test(name)) return;
    loadedFonts.add(name);
    document.head.append(el('link', { rel: 'stylesheet', href: `https://fonts.googleapis.com/css2?family=${encodeURIComponent(name).replace(/%20/g, '+')}:wght@400;700&display=swap` }));
  }

  // ---------------------------------------------------------------- pictures

  async function takePicture(t, file) {
    try {
      status('Reading the picture…');
      const img = await createImageBitmap(file);
      if (img.height < img.width) throw new Error('The picture must be portrait (taller than wide)');
      if (img.width < 720 || img.height < 1280) throw new Error(`The picture is ${img.width} × ${img.height}: at least 720 × 1280`);
      const scale = Math.min(1, 1440 / img.width, 3200 / img.height);
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      let bytes = null;
      for (const q of [0.88, 0.82, 0.75, 0.68, 0.6]) {
        const blob = await new Promise((ok) => c.toBlob(ok, 'image/webp', q));
        if (!blob || blob.type !== 'image/webp') throw new Error('This browser cannot make WebP pictures: use Chrome or Edge');
        bytes = new Uint8Array(await blob.arrayBuffer());
        if (bytes.length <= MAX_PICTURE * 0.95) break;
      }
      if (bytes.length > MAX_PICTURE) throw new Error('The picture stays over 1 MB even at low quality: a calmer or smaller one');
      pictures[t.id] = b64(bytes);
      t.backdrop = true;
      status(`Picture taken: ${c.width} × ${c.height}, ${Math.round(bytes.length / 1024)} KB.`);
      changed(); renderEditor(); renderPreview();
    } catch (e) {
      status(e.message, true);
    }
  }

  function suggest(t) {
    try {
      const s = py.suggest({ picture: pictures[t.id] });
      for (const m of ['light', 'dark']) t.colors[m] = { ...s[m], ...(t.colors[m]?.ink ? { ink: t.colors[m].ink } : {}) };
      status('Colours suggested from the picture: adjust them as you like; the checks run on every change.');
      changed(); renderEditor(); renderPreview();
    } catch (e) { status(e.message, true); }
  }

  // ---------------------------------------------------------------- preview

  let previewTimer = 0;
  const renderPreviewSoon = () => { clearTimeout(previewTimer); previewTimer = setTimeout(renderPreview, 250); };
  const veils = new Map();

  function renderPreview() {
    const box = $('phones');
    box.replaceChildren();
    const t = selected && theme(selected);
    if (!t) return;
    for (const m of ['light', 'dark']) {
      const c = t.colors?.[m];
      if (!c) continue;
      let bg = '';
      if (t.backdrop && pictures[t.id]) {
        const key = `${t.id}/${pictures[t.id].length}/${m}/${JSON.stringify(c)}`;
        if (!veils.has(key)) { try { veils.set(key, py.veiled({ picture: pictures[t.id], colors: c })); } catch (e) { veils.set(key, null); } }
        const v = veils.get(key);
        if (v) bg = `background-image:url(data:image/png;base64,${v.png})`;
      }
      // (#AARRGGBB, the store's way, is #RRGGBBAA in CSS.)
      const css = (v) => !v ? '#888' : v.length === 9 ? '#' + v.slice(3) + v.slice(1, 3) : v;
      const solid = (k) => { const v = c[k] || '#888'; return v.length === 9 ? '#' + v.slice(3) : v; };
      const r = Math.max(4, (t.cornerCard || 16) * 0.6);
      const fontCss = t.font ? `font-family:'${t.font}',system-ui;` : '';
      const ink = c.ink && c.ink.width && c.ink.line ? `border:${Math.max(0.6, c.ink.width * 0.6)}px solid ${css(c.ink.line)};` : '';
      const rows = [['Maya Lindqvist', 'Are we still on for Friday?', '5m', '#B39DDB', true], ['Northwind Travel', 'Your booking is confirmed', '42m', '#EA4335', true], ['Mom', 'Call me when you land ❤️', '1h', '#F4A582', false], ['#design-review', 'Priya: looks right to me', '2h', '#4A154B', false], ['Jordan', 'Sounds good, see you at 7', '10h', '#90CAF9', false]];
      const ui = el('div', { class: 'ui', style: `color:${solid('text')};${fontCss}` },
        el('div', { class: 'title' }, 'Inbox'),
        el('div', { class: 'tabs' }, ...['All', 'WhatsApp', 'Gmail', 'Slack'].map((n, i) => el('span', { class: 'tab', style: `background:${i === 0 ? solid('accent') : solid('card')};color:${i === 0 ? solid('onAccent') : solid('text')};border-radius:${r}px;${ink}` }, n))),
        ...rows.map(([n, p, tm, av, unread]) => el('div', { class: 'rowp' },
          el('span', { class: 'av', style: `background:${av}` }),
          el('div', {}, el('div', { class: 'nm' }, n), el('div', { class: 'pv', style: `color:${solid('dim')}` }, p)),
          el('span', { class: 'tm', style: `color:${unread ? solid('accent') : solid('dim')}` }, tm))),
        el('div', { class: 'bubbles' },
          el('div', { class: 'bub', style: `background:${solid('card')};border-radius:${r}px;${ink}` }, 'See you Friday!'),
          el('div', { class: 'bub me', style: `background:${solid('accent')};color:${solid('onAccent')};border-radius:${r}px` }, 'Perfect 🍿')),
        el('div', { class: 'field', style: `background:${solid('well')};border-radius:${r * 1.4}px;color:${solid('dim')};${ink}` }, el('span', {}, 'Search inbox or web'), el('span', { style: `color:${solid('accent')}` }, '●')));
      box.append(el('div', {}, el('div', { class: 'phone', style: `background:${solid('page')}` }, el('div', { class: 'bg', style: bg }), ui), el('div', { class: 'phone-label' }, m === 'light' ? 'Light mode' : 'Dark mode')));
    }
  }

  // ---------------------------------------------------------------- dialogs

  function ask(title, content, okLabel = 'OK', { danger = false, okOnly = false } = {}) {
    return new Promise((done) => {
      $('dialog-title').textContent = title;
      $('dialog-content').replaceChildren(...[content].flat());
      $('dialog-ok').textContent = okLabel;
      $('dialog-ok').className = danger ? 'danger' : 'primary';
      $('dialog-cancel').hidden = okOnly;
      const d = $('dialog');
      d.onclose = () => done(d.returnValue === 'ok');
      d.showModal();
    });
  }

  async function newTheme() {
    const id = el('input', { placeholder: 'e.g. lighthouse (a-z, 0-9, - _)' });
    const title = el('input', { placeholder: 'Lighthouse', maxlength: 32 });
    const from = el('select', {}, ...src.themes.map((t) => el('option', { value: t.id }, `Start from ${t.title}'s colours`)));
    if (!(await ask('New theme', [field('Id (never changes; a removed id cannot come back)', id), field('Title', title), field('Colours to start from', from)], 'Add'))) return;
    const v = id.value.trim();
    if (!ID.test(v)) return status(`'${v}' is not a valid id: a-z, 0-9, '-' and '_', starting with a letter or digit, at most 32`, true);
    if (theme(v)) return status(`There is a theme '${v}' already`, true);
    if ((src.revoked || []).includes(v)) return status(`'${v}' was removed for good and cannot be used again`, true);
    const base = theme(from.value);
    src.themes.push({
      id: v, title: title.value.trim() || v, tagline: '', group: (src.groups || [])[0] || '', price: null, dark: false, version: 1,
      font: null, cornerCard: base?.cornerCard ?? 16, dashedSeparators: false, backdrop: false,
      colors: clone(base ? base.colors : { light: {}, dark: {} }),
    });
    selected = v;
    changed(); renderEditor(); renderPreview();
    status(`Added '${v}'. Give it a picture and a tagline; it reaches phones when you publish.`);
  }

  async function removeForGood(t) {
    const typed = el('input', { placeholder: t.id });
    if (!(await ask(`Remove ${t.title} for good?`, [el('p', {}, 'When this is published, every phone deletes it and anyone wearing it goes back to the original look. Its id is retired and can never be used again — a Restore to an earlier commit does not bring it back.'), field(`Type ${t.id} to confirm`, typed)], 'Remove for good', { danger: true }))) return;
    if (typed.value.trim() !== t.id) return status('Not removed: the id typed did not match', true);
    src.themes = src.themes.filter((x) => x !== t);
    src.featured = (src.featured || []).filter((x) => x !== t.id);
    src.revoked = [...new Set([...(src.revoked || []), t.id])];
    delete pictures[t.id];
    selected = null;
    changed(); renderEditor(); renderPreview();
    status(`'${t.id}' will be removed from every phone when you publish.`);
  }

  // ---------------------------------------------------------------- writing

  function lock(on, msg) {
    busy = on;
    for (const id of ['publish', 'promote', 'history', 'discard', 'new-theme']) $(id).disabled = on;
    if (msg) status(msg);
    if (!on) { renderChannels(); runCheck(); }
  }

  async function reload(msg) {
    await readRepo();
    checked = { themes: {}, store: [] };
    if (selected && !theme(selected)) selected = null;
    renderChannels(); changed(); renderEditor(); renderPreview();
    if (msg) status(msg);
  }

  async function publish() {
    runCheck();
    if ($('publish').disabled) return;
    const message = el('input', { value: 'Store: ' + summary() });
    if (!(await ask('Publish to staging', [el('p', {}, 'Test phones (debug and staging builds) get it within minutes. Release phones do not, until you promote.'), field('What changed (the history shows this)', message)], 'Publish'))) return;
    lock(true, 'Building the store…');
    try {
      const revision = revisionNow() + 1;
      const built = py.build({ src, pictures, old_catalog: catalogs.staging, revision });
      const files = {};
      for (const [path, data] of Object.entries(built.files)) files[`staging/${path}`] = unb64(data);
      for (const [path] of tree) if (path.startsWith('staging/') && tree.get(path).type === 'blob' && !(path in files)) files[path] = null;
      files[SRC] = utf8(JSON.stringify(built.src, null, 2) + '\n');
      for (const t of built.src.themes) if (t.backdrop && pictures[t.id]) files[`${PICS}${t.id}.webp`] = unb64(pictures[t.id]);
      for (const [path] of tree) if (path.startsWith(PICS) && tree.get(path).type === 'blob' && !(path in files)) files[path] = null;
      status('Writing to the store…');
      await commit(`${message.value.trim() || 'Store update'} (staging revision ${revision})`, files);
      await reload(`Published to staging at revision ${revision}. Test phones read it within minutes (the site takes about a minute).`);
    } catch (e) {
      status(e.message, true);
    } finally {
      lock(false);
    }
  }

  function summary() {
    const before = JSON.parse(readSrc);
    const ids = (s) => s.themes.map((t) => t.id);
    const parts = [];
    const added = ids(src).filter((x) => !ids(before).includes(x));
    const removed = ids(before).filter((x) => !ids(src).includes(x));
    const edited = src.themes.filter((t) => { const b = before.themes.find((x) => x.id === t.id); return b && (JSON.stringify(b) !== JSON.stringify(t) || pictures[t.id] !== readPictures[t.id]); }).map((t) => t.id);
    if (added.length) parts.push('added ' + added.join(', '));
    if (removed.length) parts.push('removed ' + removed.join(', '));
    if (edited.length) parts.push('edited ' + edited.join(', '));
    if (ids(src).join() !== ids(before).filter((x) => ids(src).includes(x)).join() && !added.length) parts.push('reordered');
    if (JSON.stringify(src.featured) !== JSON.stringify(before.featured)) parts.push('featured changed');
    return parts.join('; ') || 'update';
  }

  async function promote() {
    const s = catalogs.staging, p = catalogs.prod;
    const sIds = s.themes.map((t) => t.id).join(', ');
    const lost = (p?.themes || []).filter((t) => !s.themes.some((x) => x.id === t.id)).map((t) => t.id);
    if (!(await ask('Promote staging to prod', [
      el('p', {}, `Release phones get staging's store (revision ${s.revision}) within hours: ${sIds}.`),
      lost.length ? el('p', { class: 'badge-bad' }, `Not in staging, so leaving the release store: ${lost.join(', ')}.`) : null,
      el('p', { class: 'dim small' }, 'Check it on a test phone first.')], 'Promote'))) return;
    lock(true, 'Promoting…');
    try {
      if (s.revision <= (p?.revision || 0)) throw new Error('Staging is not newer than prod: publish to staging first');
      await commit(`Promote staging revision ${s.revision} to prod`, {}, { prod: tree.get('staging').sha });
      await reload(`Prod is now staging's revision ${s.revision}. Release phones pick it up as they refresh (every 6 hours, or on opening the store).`);
    } catch (e) {
      status(e.message, true);
    } finally {
      lock(false);
    }
  }

  async function history() {
    lock(true, 'Reading the history…');
    let commits;
    try {
      commits = await gh(`commits?sha=${encodeURIComponent(BRANCH)}&per_page=20`);
    } catch (e) { status(e.message, true); lock(false); return; }
    lock(false);
    status('');
    // (A restore is asked for once this dialog has closed: two dialogs in one close event would answer each other.)
    let next = null;
    const pick = (sha, channel) => { next = () => restore(sha, channel); $('dialog').close('ok'); };
    const list = el('ul', { class: 'history' }, ...commits.map((c) => el('li', {},
      el('div', {}, c.commit.message.split('\n')[0]),
      el('div', { class: 'when' }, `${new Date(c.commit.author.date).toLocaleString()} · ${c.sha.slice(0, 7)}`),
      el('div', { class: 'btns' },
        el('button', { type: 'button', onclick: () => pick(c.sha, 'staging') }, 'Restore staging to this'),
        el('button', { type: 'button', onclick: () => pick(c.sha, 'prod') }, 'Restore prod to this')))));
    await ask('History', [el('p', { class: 'dim small' }, 'A restore puts a channel back as it was at that commit, with a new revision so phones take it. Staging takes the source (src/) back with it.'), list], 'Close', { okOnly: true });
    if (next) next();
  }

  async function restore(sha, channel) {
    if (dirty() && !(await ask('Unpublished changes', el('p', {}, 'Restoring reloads the store: your unpublished changes here are dropped.'), 'Drop them and restore', { danger: true }))) return;
    if (!(await ask(`Restore ${channel} to ${sha.slice(0, 7)}?`, el('p', {}, channel === 'prod' ? 'Release phones get the store as it was then.' : 'Test phones get the store as it was then, and the source goes back with it.'), 'Restore'))) return;
    lock(true, 'Restoring…');
    try {
      await readRepo();
      const old = await gh(`git/trees/${(await gh(`git/commits/${sha}`)).tree.sha}`);
      const sub = (name) => old.tree.find((e) => e.path === name && e.type === 'tree');
      const channelTree = sub(channel);
      if (!channelTree) throw new Error(`${channel} did not exist at ${sha.slice(0, 7)}`);
      const revision = revisionNow() + 1;
      const oldFiles = await gh(`git/trees/${channelTree.sha}`);
      const catEntry = oldFiles.tree.find((e) => e.path === 'catalog.json');
      const cat = JSON.parse(text(await blobBytes(catEntry.sha)));
      // Removed for good stays removed: a theme retired since that commit is not brought back, and its id stays retired.
      const retired = new Set([...(src.revoked || []), ...CHANNELS.flatMap((c) => catalogs[c]?.revoked || [])]);
      const keep = (o) => {
        o.revoked = [...new Set([...(o.revoked || []), ...retired])];
        o.themes = o.themes.filter((t) => !retired.has(t.id));
        o.featured = (o.featured || []).filter((id) => !retired.has(id));
        return o;
      };
      keep(cat);
      cat.revision = revision;
      const catBytes = utf8(JSON.stringify(cat, null, 1) + '\n');
      const catSha = (await gh('git/blobs', { method: 'POST', body: { content: b64(catBytes), encoding: 'base64' } })).sha;
      const newChannel = await gh('git/trees', { method: 'POST', body: { base_tree: channelTree.sha, tree: [{ path: 'catalog.json', mode: '100644', type: 'blob', sha: catSha }] } });
      const trees = { [channel]: newChannel.sha };
      if (channel === 'staging') {
        const srcTree = sub('src');
        if (srcTree) {
          const srcFiles = await gh(`git/trees/${srcTree.sha}`);
          const se = srcFiles.tree.find((e) => e.path === 'lite.src.json');
          const s = keep(JSON.parse(text(await blobBytes(se.sha))));
          s.revision = revision;
          const sSha = (await gh('git/blobs', { method: 'POST', body: { content: b64(utf8(JSON.stringify(s, null, 2) + '\n')), encoding: 'base64' } })).sha;
          trees.src = (await gh('git/trees', { method: 'POST', body: { base_tree: srcTree.sha, tree: [{ path: 'lite.src.json', mode: '100644', type: 'blob', sha: sSha }] } })).sha;
        }
      }
      await commit(`Restore ${channel} to ${sha.slice(0, 7)} (${channel} revision ${revision})`, {}, trees);
      await reload(`${channel} restored to ${sha.slice(0, 7)} at revision ${revision}.`);
    } catch (e) {
      status(e.message, true);
    } finally {
      lock(false);
    }
  }

  // ---------------------------------------------------------------- start

  async function start() {
    if (BRANCH !== 'main') { $('branch-tag').hidden = false; $('branch-tag').textContent = `branch ${BRANCH}`; }
    $('signin-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('signin-go').disabled = true;
      $('signin-note').textContent = 'Opening…';
      try {
        if (!(await signIn($('user').value, $('password').value))) { $('signin-note').textContent = wait() > 0 ? `Wrong user name or password. Wait ${wait()} s.` : 'Wrong user name or password.'; return; }
        $('password').value = '';
        $('signin').hidden = true;
        $('app').hidden = false;
        status('Reading the store and starting Python in the page (about 10 MB the first time, cached after)…');
        lock(true);
        await Promise.all([readRepo(), bootPython()]);
        lock(false);
        renderChannels(); changed(); renderEditor(); renderPreview();
        status(`Read revision ${revisionNow()} (${src.themes.length} themes) from ${BRANCH}.`);
      } catch (err) {
        $('signin-note').textContent = '';
        status(err.message, true);
      } finally {
        $('signin-go').disabled = false;
      }
    });
    $('signout').onclick = () => { token = null; location.reload(); };
    $('new-theme').onclick = newTheme;
    $('publish').onclick = publish;
    $('promote').onclick = promote;
    $('history').onclick = history;
    $('discard').onclick = async () => { if (await ask('Discard changes?', el('p', {}, 'Everything not published goes back to the store as it was read.'), 'Discard', { danger: true })) { lock(true); try { await reload('Changes discarded.'); } catch (e) { status(e.message, true); } finally { lock(false); } } };
    $('groups').addEventListener('change', (e) => { src.groups = e.target.value.split(',').map((g) => g.trim()).filter(Boolean); changed(); renderEditor(); });
    window.addEventListener('beforeunload', (e) => { if (src && dirty()) { e.preventDefault(); e.returnValue = ''; } });
  }

  start();
})();
