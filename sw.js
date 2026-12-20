// Liefert die gespeicherten Bilder (IndexedDB) unter _blob/<id> aus, damit die App sie wie normale Bilder laden kann.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
const getBlob = id => new Promise(res => {
  const r = indexedDB.open('fundus', 1);
  r.onupgradeneeded = () => { const d = r.result; if (!d.objectStoreNames.contains('docs')) d.createObjectStore('docs'); if (!d.objectStoreNames.contains('blobs')) d.createObjectStore('blobs') };
  r.onsuccess = () => { try { const g = r.result.transaction('blobs').objectStore('blobs').get(id); g.onsuccess = () => res(g.result || null); g.onerror = () => res(null) } catch (e) { res(null) } };
  r.onerror = () => res(null);
});
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin) return;
  const m = u.pathname.match(/\/_blob\/([0-9a-f]{8,64})$/);
  if (!m) return;
  e.respondWith(getBlob(m[1]).then(b => b ? new Response(b, { headers: { 'content-type': b.type || 'image/png', 'cache-control': 'no-store' } }) : new Response('', { status: 404 })));
});
