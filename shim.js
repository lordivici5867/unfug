// Fundus – eigenständige Version: ersetzt die Claude-Anschlüsse (db, assets, sample, user)
// durch Speicherung auf diesem Gerät (IndexedDB) und die Gemini-API mit deinem eigenen Schlüssel.
(() => {
  const DB_NAME = 'fundus', DB_VER = 1;
  const openDb = () => new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, DB_VER);
    r.onupgradeneeded = () => { const d = r.result; if (!d.objectStoreNames.contains('docs')) d.createObjectStore('docs'); if (!d.objectStoreNames.contains('blobs')) d.createObjectStore('blobs') };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const dbP = openDb();
  const tx = async (store, mode, fn) => { const d = await dbP; return new Promise((res, rej) => { const t = d.transaction(store, mode); const s = t.objectStore(store); const out = fn(s); t.oncomplete = () => res(out && 'result' in out ? out.result : out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error) }) };
  const reqAll = async store => { const d = await dbP; return new Promise((res, rej) => { const t = d.transaction(store, 'readonly'); const s = t.objectStore(store); const keys = s.getAllKeys(), vals = s.getAll(); t.oncomplete = () => res(keys.result.map((k, i) => [k, vals.result[i]])); t.onerror = () => rej(t.error) }) };
  try { navigator.storage?.persist?.() } catch (e) {}

  /* ---------- Speicher: verhält sich wie die Claude-Datenbank ---------- */
  const docs = new Map(); const listeners = new Set();
  const ready = reqAll('docs').then(rows => { for (const [k, v] of rows) docs.set(k, v) });
  const clone = v => v == null ? v : structuredClone(v);
  const parentOf = p => p.slice(0, p.lastIndexOf('/'));
  const notify = path => { for (const l of listeners) if (l.match(path)) l.fire() };
  const persist = (path, v) => tx('docs', 'readwrite', s => v === undefined ? s.delete(path) : s.put(v, path));
  const snapDoc = path => ({ exists: docs.has(path), id: path.split('/').pop(), data: () => clone(docs.get(path)), metadata: { fromCache: false } });
  const docRef = path => ({
    id: path.split('/').pop(), path,
    async get() { await ready; return snapDoc(path) },
    async set(v) { await ready; docs.set(path, clone(v)); notify(path); await persist(path, clone(v)); cloudDoc(path) },
    async update(patch) { await ready; if (!docs.has(path)) throw Object.assign(new Error('not found'), { code: 'not_found' }); const v = { ...docs.get(path), ...clone(patch) }; docs.set(path, v); notify(path); await persist(path, v); cloudDoc(path) },
    async delete() { await ready; docs.delete(path); notify(path); await persist(path, undefined); cloudDoc(path) },
    collection: name => colRef(path + '/' + name),
    onSnapshot(cb, err) { const l = { match: p => p === path, fire: () => { try { cb(snapDoc(path)) } catch (e) { console.log(e) } } }; listeners.add(l); ready.then(l.fire, err); return () => listeners.delete(l) }
  });
  const snapCol = path => { const docsOut = []; for (const [k, v] of docs) if (parentOf(k) === path) docsOut.push({ id: k.split('/').pop(), exists: true, data: () => clone(v) }); return { docs: docsOut, size: docsOut.length, empty: !docsOut.length, metadata: { fromCache: false } } };
  const colRef = path => ({
    path, doc: id => docRef(path + '/' + (id || ('d' + Math.random().toString(36).slice(2, 12)))),
    async get() { await ready; return snapCol(path) },
    onSnapshot(cb, err) { let t = 0; const l = { match: p => parentOf(p) === path, fire: () => { clearTimeout(t); t = setTimeout(() => { try { cb(snapCol(path)) } catch (e) { console.log(e) } }, 0) } }; listeners.add(l); ready.then(l.fire, err); return () => listeners.delete(l) }
  });
  const dbApi = { doc: docRef, collection: colRef };

  /* ---------- Bilder: liegen in der Datenbank, die Seite lädt sie über _blob/<id> (Service Worker) ---------- */
  const hex = n => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');
  const assetsApi = {
    async upload(blob) { const id = hex(16); await tx('blobs', 'readwrite', s => s.put(blob, id)); cloudBlob(id, blob); return { id, url: '_blob/' + id, sizeBytes: blob.size, contentType: blob.type } },
    async delete(id) { await tx('blobs', 'readwrite', s => s.delete(id)); cloudBlobDel(id) },
    async list() { const rows = await reqAll('blobs'); return { assets: rows.map(([id, b]) => ({ id, url: '_blob/' + id, sizeBytes: b?.size || 0, contentType: b?.type || '' })), usage: {} } },
    async get(id) { const d = await dbP; return new Promise(res => { const r = d.transaction('blobs').objectStore('blobs').get(id); r.onsuccess = () => res(r.result || null); r.onerror = () => res(null) }) }
  };

  /* ---------- Gemini ---------- */
  const KEY = () => { try { return localStorage.getItem('fundusGeminiKey') || '' } catch (e) { return '' } };
  const API = 'https://generativelanguage.googleapis.com/v1beta';
  const TEXT_MODELS = { quick: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.5-flash-lite'], default: ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3-flash-preview', 'gemini-2.5-flash'] };
  const IMAGE_MODELS = { lite: ['gemini-3.1-flash-lite-image', 'gemini-3.1-flash-image'], standard: ['gemini-3.1-flash-image', 'gemini-2.5-flash-image'], pro: ['gemini-3-pro-image', 'gemini-3.1-flash-image'] };
  const PRICE = { 'gemini-3.1-flash-lite-image': 0.0336, 'gemini-3.1-flash-image': 0.067, 'gemini-3-pro-image': 0.134, 'gemini-2.5-flash-image': 0.039 };
  const working = {}; // Modell, das zuletzt funktioniert hat, je Gruppe
  const b64 = blob => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = rej; r.readAsDataURL(blob) });
  const fromB64 = (data, type) => { const s = atob(data); const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return new Blob([b], { type: type || 'image/png' }) };
  const err = (code, message, extra) => Object.assign(new Error(message), { code, message, ...extra });
  const TIMEOUT = 120000;
  // Fehler von Gemini in klare Gruppen einteilen, damit die App sie verständlich anzeigen kann
  function classify(status, m) {
    if (/api.?key/i.test(m) && /not valid|invalid|expired|not found|leaked/i.test(m)) return 'bad_key';
    if (/location is not supported/i.test(m)) return 'region';
    if (/prepay|credits? (are|is|balance)|depleted|insufficient (funds|balance)/i.test(m)) return 'budget'; // kommt nicht immer als 429
    if (status === 429) return /per ?minute/i.test(m) && !/limit: 0\b/.test(m) ? 'rate_limited' : /spend|billing|quota|credit/i.test(m) ? 'budget' : 'rate_limited';
    if (status === 402) return 'budget';
    if (status === 401 || status === 403) return 'bad_key';
    if (status >= 500) return 'busy';
    if (status === 404 || (status === 400 && /model|not found|not supported|unknown/i.test(m))) return 'no_model';
    return 'api';
  }
  async function call(url, body, signal) {
    const key = KEY(); if (!key) throw err('not_granted', 'Kein Gemini-Schlüssel hinterlegt');
    const ac = new AbortController(); let late = false; const stop = () => ac.abort();
    if (signal?.aborted) stop(); signal?.addEventListener('abort', stop);
    const timer = setTimeout(() => { late = true; stop() }, TIMEOUT);
    try {
      let r, txt;
      try { r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body), signal: ac.signal }); txt = await r.text() }
      catch (e) { if (late) throw err('timeout', 'Keine Antwort nach ' + TIMEOUT / 1000 + ' Sekunden'); if (signal?.aborted) throw e; throw err('network', 'Keine Verbindung zu Gemini') }
      let j = null; try { j = JSON.parse(txt) } catch (e) {}
      if (!r.ok) { const m = j?.error?.message || ('HTTP ' + r.status); throw err(classify(r.status, m), m, { status: r.status }) }
      return j;
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', stop) }
  }
  // Nächstes Modell versuchen, wenn eines fehlt, überlastet oder sein Kontingent leer ist
  const NEXT = ['no_model', 'busy', 'rate_limited', 'budget'];
  async function withModels(group, list, fn) {
    const order = working[group] ? [working[group], ...list.filter(m => m !== working[group])] : list; let first, temp = false;
    for (const m of order) {
      try { const v = await fn(m); if (!temp) working[group] = m; return v }
      catch (e) { if (!first || first.code === 'no_model') first = e; if (!NEXT.includes(e?.code)) throw e; if (e.code !== 'no_model') temp = true }
    }
    throw first || err('no_model', 'Kein passendes Modell gefunden');
  }
  const textOf = j => (j?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
  const noThink = {};
  async function genText(prompt, opts = {}) {
    const parts = [{ text: prompt }];
    for (const im of opts.images || []) parts.push({ inline_data: { mime_type: im.type || 'image/jpeg', data: await b64(im) } });
    const body = { contents: [{ role: 'user', parts }] };
    if (opts.search) body.tools = [{ google_search: {} }]; else if (opts.json) body.generationConfig = { responseMimeType: 'application/json' };
    const list = TEXT_MODELS[opts.modelTier === 'quick' ? 'quick' : 'default'];
    return withModels('text-' + (opts.modelTier === 'quick' ? 'q' : 'd'), list, async m => {
      const tc = /gemini-3/.test(m) ? { thinkingLevel: 'low' } : /2\.5-flash(?!-lite)/.test(m) ? { thinkingBudget: 0 } : null;
      let j; if (tc && !noThink[m]) { try { j = await call(`${API}/models/${m}:generateContent`, { ...body, generationConfig: { ...(body.generationConfig || {}), thinkingConfig: tc } }, opts.signal) } catch (e) { if (!/think/i.test(e?.message || '')) throw e; noThink[m] = true } }
      if (!j) j = await call(`${API}/models/${m}:generateContent`, body, opts.signal);
      spend(opts.search ? 'suche' : 'text', m, j);
      const t = textOf(j); if (!t) throw err('empty', 'Leere Antwort');
      const sources = (j?.candidates?.[0]?.groundingMetadata?.groundingChunks || []).map(c => c.web).filter(w => w?.uri).map(w => ({ url: w.uri, title: w.title || w.uri }));
      return { text: t, sources };
    });
  }
  const toPrompt = input => typeof input === 'string' ? input : (Array.isArray(input) ? input.map(m => (m.role === 'assistant' ? 'Antwort: ' : '') + m.content).join('\n\n') : String(input));
  const sample = (input, opts = {}) => genText(toPrompt(input), { images: opts.images, modelTier: opts.modelTier, search: !!opts.webSearch, signal: opts.signal }).then(r => (opts.onText?.({ text: r.text, delta: r.text }), { text: r.text, truncated: false, sources: r.sources }));
  sample.json = async (input, opts = {}) => { const r = await genText(toPrompt(input), { images: opts.images, modelTier: opts.modelTier, json: !opts.webSearch, search: !!opts.webSearch, signal: opts.signal }); const m = r.text.match(/[\[{][\s\S]*[\]}]/); if (!m) throw err('parse', 'Keine JSON-Antwort'); return JSON.parse(m[0]) };
  sample.limits = async () => ({ images: true, webSearch: true });

  // Bild-KI: Foto rein, neues Produktbild raus. Sucht das Bild in jeder bekannten Antwortform.
  const findImage = o => { if (!o || typeof o !== 'object') return null; const d = o.inlineData || o.inline_data; if (d?.data) return { data: d.data, type: d.mimeType || d.mime_type }; if (typeof o.data === 'string' && /^image\//.test(o.mime_type || o.mimeType || '') && o.data.length > 200) return { data: o.data, type: o.mime_type || o.mimeType }; for (const v of Array.isArray(o) ? o : Object.values(o)) { const f = findImage(v); if (f) return f } return null };
  async function genImage(blob, prompt, tier = 'lite', opts = {}) {
    const data = blob ? await b64(blob) : null, mime = blob?.type || 'image/jpeg';
    return withModels('img-' + tier, IMAGE_MODELS[tier] || IMAGE_MODELS.lite, async m => {
      let j, via = 'generateContent';
      try {
        j = await call(`${API}/models/${m}:generateContent`, { contents: [{ role: 'user', parts: data ? [{ text: prompt }, { inline_data: { mime_type: mime, data } }] : [{ text: prompt }] }], generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: opts.aspect || '3:4' } } }, opts.signal);
      } catch (e) {
        if (e?.code !== 'no_model' && e?.code !== 'api') throw e; via = 'interactions';
        j = await call(`${API}/interactions`, { model: m, input: data ? [{ type: 'text', text: prompt }, { type: 'image', mime_type: mime, data }] : [{ type: 'text', text: prompt }], response_format: { type: 'image', mime_type: 'image/png', aspect_ratio: opts.aspect || '3:4' } }, opts.signal);
      }
      const f = findImage(j); spend('bild', m, j, !!f); if (!f) { const why = textOf(j) || j?.candidates?.[0]?.finishReason || 'kein Bild'; throw err('no_image', 'Gemini hat kein Bild geliefert: ' + String(why).slice(0, 160)) }
      addCost(m); return { blob: fromB64(f.data, f.type), model: m, via };
    });
  }
  // Textpreise in $ je 1 Mio. Tokens [Eingabe, Ausgabe inkl. Nachdenken]. 3.6/3.8 Flash kosten ab 1.1.2027 das Doppelte.
  const RATE = m => { const f = Date.now() >= Date.UTC(2027, 0, 1) ? 2 : 1; return { 'gemini-3.8-flash': [.75 * f, 3.75 * f], 'gemini-3.6-flash': [.75 * f, 3.75 * f], 'gemini-3-flash-preview': [.5, 3], 'gemini-2.5-flash': [.3, 2.5], 'gemini-3.5-flash-lite': [.3, 2.5], 'gemini-3.1-flash-lite': [.25, 1.5], 'gemini-2.5-flash-lite': [.1, .4], 'gemini-3.1-flash-lite-image': [.25, 1.5], 'gemini-3.1-flash-image': [.5, 3], 'gemini-3-pro-image': [2, 12] }[m] || [1.5, 7.5] };
  // Jede bezahlte Anfrage je Tag und Art mitschreiben und der App melden
  function spend(kind, m, j, img) {
    const u = j?.usageMetadata || {}, [i, o] = RATE(m), inT = (u.promptTokenCount || 0) + (u.toolUsePromptTokenCount || 0);
    const usd = inT * i / 1e6 + (img ? PRICE[m] || 0.067 : ((u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0)) * o / 1e6);
    if (!usd) return;
    try { const l = JSON.parse(localStorage.getItem('fundusSpend') || '{}'), d = new Date().toLocaleDateString('sv'); (l[d] = l[d] || {})[kind] = (l[d][kind] || 0) + usd; localStorage.setItem('fundusSpend', JSON.stringify(l)) } catch (e) {}
    try { dispatchEvent(new CustomEvent('fundus-cost', { detail: { usd, kind } })) } catch (e) {}
  }
  const spendLog = () => { try { return JSON.parse(localStorage.getItem('fundusSpend') || '{}') } catch (e) { return {} } };
  function addCost(m) { try { const c = JSON.parse(localStorage.getItem('fundusCost') || '{}'); c[m] = (c[m] || 0) + 1; localStorage.setItem('fundusCost', JSON.stringify(c)) } catch (e) {} }
  const costSoFar = () => { try { const c = JSON.parse(localStorage.getItem('fundusCost') || '{}'); let n = 0, usd = 0; for (const [m, k] of Object.entries(c)) { n += k; usd += k * (PRICE[m] || 0.067) } return { n, usd } } catch (e) { return { n: 0, usd: 0 } } };
  async function testKey() { const r = await genText('Antworte nur mit dem Wort OK.', { modelTier: 'quick' }); return /ok/i.test(r.text) }

  /* ---------- Sicherung ---------- */
  async function exportAll() {
    await ready; const blobs = await reqAll('blobs'); const out = { app: 'fundus', v: 1, at: new Date().toISOString(), docs: Object.fromEntries(docs), blobs: {} };
    for (const [id, b] of blobs) if (b) out.blobs[id] = { type: b.type, data: await b64(b) };
    return new Blob([JSON.stringify(out)], { type: 'application/json' });
  }
  async function importAll(file) {
    const j = JSON.parse(await file.text()); if (j?.app !== 'fundus') throw new Error('Das ist keine Fundus-Sicherung');
    for (const [id, b] of Object.entries(j.blobs || {})) { const bl = fromB64(b.data, b.type); await tx('blobs', 'readwrite', s => s.put(bl, id)); cloudBlob(id) }
    for (const [k, v] of Object.entries(j.docs || {})) { docs.set(k, v); await persist(k, v); notify(k); cloudDoc(k) }
    return Object.keys(j.docs || {}).length;
  }

  /* ---------- Bilder aus der Datenbank über den Service Worker ausliefern ---------- */
  const swReady = Promise.race([new Promise(r => setTimeout(() => r(false), 4000)), (async () => {
    if (!('serviceWorker' in navigator)) return false;
    try {
      await navigator.serviceWorker.register('sw.js', { scope: './' });
      if (!navigator.serviceWorker.controller) {
        await navigator.serviceWorker.ready;

      }
      return true;
    } catch (e) { console.log('sw', e); return false }
  })()]);

  // Ausweichlösung ohne Service Worker: _blob/-Adressen direkt aus der Datenbank auflösen
  const blobUrls = new Map();
  const blobUrl = async id => { if (blobUrls.has(id)) return blobUrls.get(id); const b = await assetsApi.get(id); if (!b) return null; const u = URL.createObjectURL(b); blobUrls.set(id, u); return u };
  const idOf = s => { const m = String(s || '').match(/_blob\/([0-9a-f]{8,64})(?:$|[?#])/); return m ? m[1] : null };
  swReady.then(ok => {
    if (ok && navigator.serviceWorker.controller) return;
    const fix = async img => { const id = idOf(img.getAttribute('src')); if (!id) return; const u = await blobUrl(id); if (u && idOf(img.getAttribute('src')) === id) img.src = u };
    const scan = root => { if (root.tagName === 'IMG') fix(root); root.querySelectorAll?.('img[src*="_blob/"]').forEach(fix) };
    new MutationObserver(ms => { for (const m of ms) { if (m.type === 'attributes') fix(m.target); else m.addedNodes.forEach(n => n.nodeType === 1 && scan(n)) } }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['src'] });
    scan(document);
    const of = window.fetch.bind(window);
    window.fetch = async (input, init) => { const id = idOf(typeof input === 'string' ? input : input?.url); if (id) { const b = await assetsApi.get(id); return b ? new Response(b, { headers: { 'content-type': b.type || 'image/png' } }) : new Response('', { status: 404 }) } return of(input, init) };
  });


  /* ---------- Cloud (Supabase): Konto, Spiegelung der Daten und Bilder ---------- */
  const SB_URL = 'https://ttzixcgmkbbosjivwbyr.supabase.co', SB_KEY = 'sb_publishable_pzptO2tbe0BmIxOoGrH97g_FWCQE-Td';
  const LSG = k => { try { return localStorage.getItem(k) } catch (e) { return null } }, LSS = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v) } catch (e) {} };
  let sb = null, cuser = null, cstate = 'aus', syncing = false;
  const dirty = new Set(JSON.parse(LSG('fundusDirty') || '[]')), dirtyB = new Set(JSON.parse(LSG('fundusDirtyB') || '[]')), delB = new Set(JSON.parse(LSG('fundusDelB') || '[]'));
  const saveDirty = () => { LSS('fundusDirty', JSON.stringify([...dirty])); LSS('fundusDirtyB', JSON.stringify([...dirtyB])); LSS('fundusDelB', JSON.stringify([...delB])) };
  const cListeners = new Set(); const cEmit = () => { for (const f of cListeners) try { f() } catch (e) {} };
  const setState = s => { cstate = s; cEmit() };
  const sbP = import('./sb.js').then(m => { sb = m.createClient(SB_URL, SB_KEY, { auth: { persistSession: true, autoRefreshToken: true, storageKey: 'fundus-auth' } }); return sb }).catch(e => { console.log('supabase', e); return null });
  let flushT = 0; const schedule = () => { clearTimeout(flushT); flushT = setTimeout(flush, 600) };
  function cloudDoc(path) { dirty.add(path); saveDirty(); if (cuser) schedule() }
  function cloudBlob(id) { dirtyB.add(id); delB.delete(id); saveDirty(); if (cuser) schedule() }
  function cloudBlobDel(id) { dirtyB.delete(id); delB.add(id); saveDirty(); if (cuser) schedule() }
  async function flush() {
    if (!cuser || !sb || syncing) return; syncing = true; setState('speichert');
    try {
      const ups = [], dels = [];
      for (const p of [...dirty]) docs.has(p) ? ups.push({ user_id: cuser.id, path: p, data: docs.get(p), updated_at: new Date().toISOString() }) : dels.push(p);
      for (let i = 0; i < ups.length; i += 200) { const { error } = await sb.from('docs').upsert(ups.slice(i, i + 200)); if (error) throw error; ups.slice(i, i + 200).forEach(u => dirty.delete(u.path)) }
      for (let i = 0; i < dels.length; i += 100) { const part = dels.slice(i, i + 100); const { error } = await sb.from('docs').delete().eq('user_id', cuser.id).in('path', part); if (error) throw error; part.forEach(p => dirty.delete(p)) }
      saveDirty();
      for (const id of [...dirtyB]) { const b = await assetsApi.get(id); if (b) { const { error } = await sb.storage.from('blobs').upload(cuser.id + '/' + id, b, { upsert: true, contentType: b.type || 'image/png' }); if (error && !/exists/i.test(error.message || '')) throw error } dirtyB.delete(id); saveDirty() }
      if (delB.size) { const ids = [...delB]; const { error } = await sb.storage.from('blobs').remove(ids.map(id => cuser.id + '/' + id)); if (!error) { ids.forEach(id => delB.delete(id)); saveDirty() } }
      setState('ok');
    } catch (e) { console.log('sync', e); setState('fehler') }
    syncing = false; if (cuser && (dirty.size || dirtyB.size)) setTimeout(flush, 15000);
  }
  async function pull(first) {
    if (!cuser || !sb) return; setState('lädt');
    try {
      let rows = [], from = 0;
      for (;;) { const { data, error } = await sb.from('docs').select('path,data').eq('user_id', cuser.id).range(from, from + 999); if (error) throw error; rows = rows.concat(data || []); if (!data || data.length < 1000) break; from += 1000 }
      await ready;
      if (!rows.length) { // leere Cloud: alles von diesem Gerät hochladen
        for (const k of docs.keys()) dirty.add(k); for (const [id] of await reqAll('blobs')) dirtyB.add(id); saveDirty(); await flush(); return;
      }
      const remote = new Map(rows.map(r => [r.path, r.data]));
      for (const [k, v] of remote) if (!dirty.has(k)) { docs.set(k, v); await persist(k, v) }
      for (const k of [...docs.keys()]) if (!remote.has(k) && !dirty.has(k)) { docs.delete(k); await persist(k, undefined) }
      for (const k of new Set([...remote.keys(), ...docs.keys()])) notify(k);
      setState('ok'); fetchMissing(); if (dirty.size || dirtyB.size) flush();
    } catch (e) { console.log('pull', e); setState('fehler') }
  }
  async function fetchMissing() {
    const ids = new Set(); for (const v of docs.values()) for (const f of ['img', 'orig']) if (v && typeof v[f] === 'string' && /^[0-9a-f]{8,64}$/.test(v[f])) ids.add(v[f]);
    const have = new Set((await reqAll('blobs')).map(r => r[0])); let n = 0;
    for (const id of ids) { if (have.has(id)) continue; try { const { data, error } = await sb.storage.from('blobs').download(cuser.id + '/' + id); if (!error && data) { await tx('blobs', 'readwrite', s => s.put(data, id)); n++; if (n % 6 === 0) for (const k of docs.keys()) notify(k) } } catch (e) {} }
    if (n) for (const k of docs.keys()) notify(k);
  }
  async function clearLocal() { await ready; for (const k of [...docs.keys()]) { docs.delete(k); notify(k) } await tx('docs', 'readwrite', s => s.clear()); await tx('blobs', 'readwrite', s => s.clear()); dirty.clear(); dirtyB.clear(); delB.clear(); saveDirty() }
  async function onUser(u) {
    if (!u) { cuser = null; setState('aus'); return }
    if (cuser && cuser.id === u.id) return;
    const last = LSG('fundusUid'); if (last && last !== u.id) await clearLocal();
    cuser = u; LSS('fundusUid', u.id); await pull(!last);
  }
  sbP.then(async c => { if (!c) return; const { data } = await c.auth.getSession(); await onUser(data?.session?.user || null); c.auth.onAuthStateChange((ev, ses) => { if (ev === 'SIGNED_OUT') onUser(null); else if (ses?.user) onUser(ses.user) }) });
  addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && cuser) pull(false) });
  addEventListener('online', () => { if (cuser) flush() });
  const de = e => { const m = String(e?.message || e); if (/Invalid login/i.test(m)) return 'E-Mail oder Passwort stimmt nicht.'; if (/already registered/i.test(m)) return 'Für diese E-Mail gibt es schon ein Konto. Bitte anmelden.'; if (/Password should be/i.test(m)) return 'Das Passwort braucht mindestens 6 Zeichen.'; if (/rate limit/i.test(m)) return 'Zu viele Versuche. Bitte kurz warten.'; return m };
  const cloud = {
    get user() { return cuser }, get state() { return cstate }, get pending() { return dirty.size + dirtyB.size },
    on(f) { cListeners.add(f); return () => cListeners.delete(f) },
    async signIn(email, pw) { const c = await sbP; if (!c) throw new Error('Cloud gerade nicht erreichbar'); const { data, error } = await c.auth.signInWithPassword({ email, password: pw }); if (error) throw new Error(de(error)); await onUser(data.user) },
    async signUp(email, pw) { const c = await sbP; if (!c) throw new Error('Cloud gerade nicht erreichbar'); const { data, error } = await c.auth.signUp({ email, password: pw }); if (error) throw new Error(de(error)); if (!data.session) throw new Error('Konto angelegt. Bitte bestätige die E-Mail und melde dich dann an.'); await onUser(data.user) },
    async signOut(wipe) { const c = await sbP; await flush(); await c?.auth.signOut(); cuser = null; if (wipe) { await clearLocal(); LSS('fundusUid', null) } setState('aus') },
    syncNow: () => cuser ? pull(false) : null
  };
  const user = { id: async () => 'ich', profile: async () => null };
  window.FUNDUS = { cloud, genImage, genText, testKey, costSoFar, spendLog, PRICE_IMG: { lite: PRICE['gemini-3.1-flash-lite-image'], pro: PRICE['gemini-3-pro-image'] }, exportAll, importAll, hasKey: () => !!KEY(), setKey: k => { try { k ? localStorage.setItem('fundusGeminiKey', k.trim()) : localStorage.removeItem('fundusGeminiKey') } catch (e) {} }, getBlob: async id => { let b = await assetsApi.get(id); if (!b && cuser && sb) { try { const { data } = await sb.storage.from('blobs').download(cuser.id + '/' + id); if (data) { b = data; await tx('blobs', 'readwrite', s => s.put(data, id)) } } catch (e) {} } return b }, PRICE };
  window.claude = { use: async name => { await swReady; if (name === 'db') return dbApi; if (name === 'assets') return assetsApi; if (name === 'user') return user; if (name === 'sample') return KEY() ? sample : null; return null } };
})();
