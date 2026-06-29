// ═══════════════════════════════════════════════════════
// Petani Jagoan — Service Worker v1.0
// Offline-first: cache semua aset penting, fallback ke
// cache saat offline, sinkron saat kembali online.
// ═══════════════════════════════════════════════════════

const CACHE_NAME = 'petani-jagoan-v1';
const OFFLINE_URL = './index.html';

// Aset yang di-cache saat install
const PRECACHE_URLS = [
  './index.html',
  './manifest.json',
  // CDN external — dicache saat pertama kali diakses
];

// CDN yang kita izinkan untuk di-cache
const CACHE_CDN_PATTERNS = [
  'cdnjs.cloudflare.com',
  'tile.openstreetmap.org',
  'arcgisonline.com',
  'open-meteo.com',
  'nominatim.openstreetmap.org',
];

// ── INSTALL: cache aset utama ──────────────────────────
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting())
  );
});

// ── ACTIVATE: bersihkan cache lama ──────────────────────
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys
          .filter(k => k !== CACHE_NAME)
          .map(k => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

// ── FETCH: strategi cache-first untuk CDN, network-first
//    untuk API cuaca, offline fallback untuk halaman utama
// ────────────────────────────────────────────────────────
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);

  // Skip non-GET dan chrome-extension
  if (event.request.method !== 'GET') return;
  if (event.request.url.startsWith('chrome-extension://')) return;

  // API cuaca: network-first, fallback ke cache
  if (url.hostname === 'api.open-meteo.com') {
    event.respondWith(networkFirstWithCache(event.request, 60 * 60 * 1000)); // 1 jam
    return;
  }

  // Nominatim geocoding: network-first, cache 24 jam
  if (url.hostname === 'nominatim.openstreetmap.org') {
    event.respondWith(networkFirstWithCache(event.request, 24 * 60 * 60 * 1000));
    return;
  }

  // Tile peta & CDN library: cache-first (jarang berubah)
  const isCDN = CACHE_CDN_PATTERNS.some(p => url.hostname.includes(p));
  if (isCDN) {
    event.respondWith(cacheFirstWithNetwork(event.request));
    return;
  }

  // Halaman utama: stale-while-revalidate
  if (url.pathname === '/' || url.pathname.endsWith('/index.html') || url.pathname.endsWith('/')) {
    event.respondWith(staleWhileRevalidate(event.request));
    return;
  }

  // Default: network with cache fallback
  event.respondWith(
    fetch(event.request)
      .catch(() => caches.match(event.request))
      .catch(() => caches.match(OFFLINE_URL))
  );
});

// ── STRATEGI FETCH ───────────────────────────────────────

async function cacheFirstWithNetwork(request) {
  const cached = await caches.match(request);
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(CACHE_NAME);
      cache.put(request, response.clone());
    }
    return response;
  } catch {
    return new Response('Offline — koneksi tidak tersedia', { status: 503 });
  }
}

async function networkFirstWithCache(request, maxAge = 0) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(CACHE_NAME);
      const toCache = response.clone();
      // Tambahkan header waktu cache
      const headers = new Headers(toCache.headers);
      headers.set('sw-cached-at', Date.now().toString());
      cache.put(request, new Response(await toCache.blob(), { headers }));
    }
    return response;
  } catch {
    const cached = await caches.match(request);
    if (cached) {
      const cachedAt = parseInt(cached.headers.get('sw-cached-at') || '0');
      if (maxAge === 0 || Date.now() - cachedAt < maxAge) return cached;
    }
    return new Response(JSON.stringify({ offline: true, error: 'Tidak ada koneksi internet' }),
      { headers: { 'Content-Type': 'application/json' }, status: 503 });
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  const fetchPromise = fetch(request).then(response => {
    if (response.ok) cache.put(request, response.clone());
    return response;
  }).catch(() => null);
  return cached || await fetchPromise || caches.match(OFFLINE_URL);
}

// ── PUSH NOTIFICATIONS ──────────────────────────────────
self.addEventListener('push', event => {
  const data = event.data ? event.data.json() : {};
  event.waitUntil(
    self.registration.showNotification(data.title || '🌾 Petani Jagoan', {
      body: data.body || 'Ada kegiatan penting di sawah Anda!',
      icon: './icon-192.png',
      badge: './badge-96.png',
      tag: data.tag || 'pj-notif',
      data: { url: data.url || './' },
      actions: [
        { action: 'open', title: '📱 Buka App' },
        { action: 'dismiss', title: 'Tutup' },
      ],
      vibrate: [200, 100, 200],
      requireInteraction: data.urgent || false,
    })
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  if (event.action === 'dismiss') return;
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true })
      .then(windowClients => {
        for (const client of windowClients) {
          if ('focus' in client) return client.focus();
        }
        return clients.openWindow(event.notification.data?.url || './');
      })
  );
});

// ── BACKGROUND SYNC (jadwal tanam) ─────────────────────
self.addEventListener('sync', event => {
  if (event.tag === 'sync-farm-data') {
    event.waitUntil(syncFarmData());
  }
  if (event.tag === 'check-schedule') {
    event.waitUntil(checkScheduleAlerts());
  }
});

async function syncFarmData() {
  // Background sync saat kembali online
  const clients_ = await clients.matchAll();
  for (const client of clients_) {
    client.postMessage({ type: 'SYNC_COMPLETE', timestamp: Date.now() });
  }
}

async function checkScheduleAlerts() {
  // Cek jadwal yang mendekati dari IndexedDB/Cache
  // (diisi oleh main app saat menyimpan jadwal tanam)
  try {
    const cache = await caches.open(CACHE_NAME);
    const scheduleResp = await cache.match('./schedule-data.json');
    if (!scheduleResp) return;
    const schedule = await scheduleResp.json();
    const today = new Date();
    for (const item of schedule) {
      const taskDate = new Date(item.date);
      const diffDays = Math.ceil((taskDate - today) / 86400000);
      if (diffDays === 1 || diffDays === 0) {
        await self.registration.showNotification('🌾 Jadwal Sawah Besok!', {
          body: `${item.task} — ${item.date}`,
          tag: 'schedule-' + item.id,
          icon: './icon-192.png',
        });
      }
    }
  } catch (e) {
    console.log('[SW] checkScheduleAlerts error:', e);
  }
}
