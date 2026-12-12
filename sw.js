// Service worker template for the password-gated play site (tools/encrypt-play.mjs fills in ec9fd9d2c4395b59).
// Plain ES5-style JS so it runs on every browser the game supports. Public file: no game names or paths in here.
var live = false;
var BUILD_ID = "ec9fd9d2c4395b59";
var lockedByMessage = false;
self.addEventListener("install", function (e) { self.skipWaiting(); });
self.addEventListener("activate", function (e) {
  // BC-25: activation only claims clients and cleans old caches. It never navigates an open page (the old gate-reload could fire in
  // the middle of an unlock); a stale gate page now reloads itself once, from the gate script, only when its build id is out of date.
  e.waitUntil((async function () {
    await self.clients.claim();
    try {
      var names = await caches.keys();
      await Promise.all(names.map(function (n) {
        if (n.indexOf("enc-") === 0) return caches.delete(n);
        if (BUILD_ID && n.indexOf("v-") === 0 && n !== "v-" + BUILD_ID) return caches.delete(n);
      }));
    } catch (err) {}
  })());
});
self.addEventListener("message", function (e) {
  var d = e.data || {};
  if (d.t === "skip") self.skipWaiting();
  if (d.t === "unlock") {
    live = true;
    lockedByMessage = false;
    vaultP = null;
    mediaMemo.clear();
    if (e.ports && e.ports[0]) e.ports[0].postMessage({ ok: 1 });
  }
  if (d.t === "lock") {
    live = false;
    lockedByMessage = true;
    remembered = false;
    vaultP = null;
    mediaMemo.clear();
    caches.delete(LIVE_CACHE).catch(function () {});
    liveClients.clear();
    if (e.ports && e.ports[0]) e.ports[0].postMessage({ ok: 1 });
  }
});

// The browser stops an idle worker at any time (about 30 s on Chrome, sooner on iOS) and the in-memory "live" flag is lost.
// Remember which page clients were served the unlocked game so their later image / audio / module requests keep working after a
// restart. Client ids die with the tab. A tiny in-memory set avoids a CacheStorage read on every subresource request.
var LIVE_CACHE = "sw-live";
var GATE_CACHE = "gate-shell";
var seenClients = {};
var seenCount = 0;
var liveClients = new Set();
var LIVE_CLIENTS_MAX = 64; // client ids die with their tab: keep only the newest few in memory and in the cache
function liveKey(id) { return new URL("__live/" + encodeURIComponent(id), self.registration.scope); }
async function rememberClient(id) {
  if (!id) return;
  liveClients.delete(id);
  liveClients.add(id);
  while (liveClients.size > LIVE_CLIENTS_MAX) liveClients.delete(liveClients.values().next().value);
  try {
    var c = await caches.open(LIVE_CACHE);
    await c.put(liveKey(id), new Response("1"));
    var ks = await c.keys(); // oldest first: drop the dead tabs' markers beyond the cap
    for (var i = 0; i < ks.length - LIVE_CLIENTS_MAX; i++) await c.delete(ks[i]);
  } catch (e) {}
}
async function isLiveClient(id) {
  if (!id) return false;
  if (liveClients.has(id)) return true;
  try {
    var c = await caches.open(LIVE_CACHE);
    if (await c.match(liveKey(id))) { liveClients.add(id); return true; }
  } catch (e) {}
  return false;
}

// "Remember on this device": the gate stored the derived key (never the password) in IndexedDB for this build. Same rule the gate
// page itself applies (key present for this build id AND a complete vault), now answered by the worker so a remembered device goes
// straight to the game on navigation: no gate page, no second load, no reload.
var remembered = false;
function idbCur() {
  return new Promise(function (resolve) {
    if (typeof indexedDB === "undefined") { resolve(null); return; }
    var r;
    try { r = indexedDB.open("k1", 1); } catch (e) { resolve(null); return; }
    r.onupgradeneeded = function () { var db = r.result; if (!db.objectStoreNames.contains("k")) db.createObjectStore("k"); };
    r.onerror = function () { resolve(null); };
    r.onsuccess = function () {
      var db = r.result;
      try {
        var q = db.transaction("k", "readonly").objectStore("k").get("cur");
        q.onsuccess = function () { try { db.close(); } catch (e) {} resolve(q.result || null); };
        q.onerror = function () { try { db.close(); } catch (e) {} resolve(null); };
      } catch (e) { try { db.close(); } catch (e2) {} resolve(null); }
    };
  });
}
async function rememberedUnlock() {
  if (remembered) return true;
  if (lockedByMessage || !BUILD_ID) return false;
  try {
    var rec = await idbCur();
    if (!rec || rec.id !== BUILD_ID || !rec.k) return false;
    if (!(await vaultHas("__unlock_complete"))) return false;
    remembered = true;
    live = true;
    return true;
  } catch (e) { return false; }
}

function scopePath() {
  return new URL(self.registration.scope).pathname;
}
function relPath(url) {
  var s = scopePath();
  var p = new URL(url).pathname;
  if (!p.startsWith(s)) return null;
  return p.slice(s.length);
}

function isReserved(rel) {
  if (!rel) return false;
  if (rel === "sw.js" || rel === "m.json" || rel === "robots.txt") return true;
  if (rel.indexOf("c/") === 0) return true;
  return false;
}

// The admin folder never exists on the play site. Answer 404 here, for every method and every spelling (case, percent-encoding),
// so the navigation fallback below can never hand it the game page.
function isAdminPath(rel) {
  if (!rel) return false;
  var d = rel;
  try { d = decodeURIComponent(rel); } catch (e) {}
  var segs = d.split(/[\/\\]/);
  for (var i = 0; i < segs.length; i++) if (segs[i].trim().toLowerCase() === ".admin") return true;
  return false;
}
function notFound() {
  return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

// ---- vault access -------------------------------------------------------------------------------------------------------
// One cache handle per worker life (was caches.keys() + caches.open() on every request) and EXACT key lookups. The old
// ignoreSearch match scans every entry of the cache (about 4,700 files) on each request, which made the game's hundreds of asset
// requests quadratic. The key is built from the path only, so a ?v=1 query still finds the same entry.
var vaultP = null;
function vault() {
  if (!vaultP) vaultP = caches.open("v-" + BUILD_ID);
  return vaultP;
}
async function vaultGet(rel) {
  var c = await vault();
  var url = new URL(rel === "" ? "index.html" : rel, self.registration.scope).href;
  var hit = await c.match(url);
  if (!hit && rel.endsWith("/")) hit = await c.match(new URL("index.html", self.registration.scope).href);
  return hit || null;
}
async function vaultHas(rel) {
  try {
    if (!(await caches.has("v-" + BUILD_ID))) return false;
    var c = await vault();
    return !!(await c.match(new URL(rel, self.registration.scope).href));
  } catch (e) { return false; }
}

// ---- Range serving ------------------------------------------------------------------------------------------------------
// Browsers stream video with many Range requests (head, then the moov tail, then seeks). The vault already holds the decrypted file,
// so the cost is only how we slice it. Old code: response.arrayBuffer() of the WHOLE file (26.7 MB for the trailer) for every
// request. Now: the file's Blob is taken once per worker life (single-flight: concurrent requests share one promise, so the body is
// never read twice) and each Range is blob.slice(start, end + 1), a lazy view that costs microseconds.
// iOS Safari (Jetsam reloads the whole page, which lands on the main menu) cannot afford resident blobs, so the memo is an LRU with THREE
// hard caps: at most MEDIA_MEMO_MAX entries, at most MEDIA_MEMO_BYTES of blob bytes in total (oldest evicted first; the entry being
// served is never evicted, so one big video can still seek), and a non-video file (audio / image / model) at or over
// MEDIA_MEMO_NONVIDEO_MAX bytes is served once and never kept. Entries idle for MEDIA_MEMO_IDLE_MS are dropped on the next request
// (no timers: an idle worker is stopped by the browser anyway). Only Range requests ever touch the memo; plain requests stream
// straight from the Cache API and pin nothing.
var mediaMemo = new Map(); // rel -> { p: Promise<{blob,type}|null>, size: bytes (0 until read), video: bool, at: last use ms }
var MEDIA_MEMO_MAX = 3;
var MEDIA_MEMO_BYTES = 48 * 1024 * 1024;
var MEDIA_MEMO_NONVIDEO_MAX = 8 * 1024 * 1024;
var MEDIA_MEMO_IDLE_MS = 30000;
function memoBytes() { var n = 0; mediaMemo.forEach(function (e) { n += e.size; }); return n; }
function trimMemo(keep) {
  var now = Date.now();
  mediaMemo.forEach(function (e, k) { if (k !== keep && now - e.at > MEDIA_MEMO_IDLE_MS) mediaMemo.delete(k); });
  var total = memoBytes();
  var it = mediaMemo.keys();
  while ((mediaMemo.size > MEDIA_MEMO_MAX || total > MEDIA_MEMO_BYTES) && mediaMemo.size > 1) {
    var k2 = it.next();
    if (k2.done) break;
    if (k2.value === keep) continue;
    total -= mediaMemo.get(k2.value).size;
    mediaMemo.delete(k2.value);
  }
}
function isVideoType(t) { return /^video\//i.test(t || ""); }
function mediaFor(rel) {
  var e = mediaMemo.get(rel);
  if (e) { e.at = Date.now(); mediaMemo.delete(rel); mediaMemo.set(rel, e); trimMemo(rel); return e.p; }
  e = { p: null, size: 0, video: /\.(mp4|m4v|mov|webm)$/i.test(rel), at: Date.now() };
  e.p = (async function () {
    var hit = await vaultGet(rel);
    if (!hit) return null;
    var blob = await hit.blob();
    var type = hit.headers.get("Content-Type") || blob.type || "application/octet-stream";
    e.size = blob.size || 0;
    e.video = e.video || isVideoType(type);
    if (!e.video && e.size >= MEDIA_MEMO_NONVIDEO_MAX && mediaMemo.get(rel) === e) mediaMemo.delete(rel); // served to the waiting requests, never pinned
    else trimMemo(rel);
    return { blob: blob, type: type };
  })();
  mediaMemo.set(rel, e);
  e.p.then(function (m) { if (!m && mediaMemo.get(rel) === e) mediaMemo.delete(rel); }, function () { if (mediaMemo.get(rel) === e) mediaMemo.delete(rel); });
  trimMemo(rel);
  return e.p;
}
function parseRange(h, size) {
  var m = /^bytes=(\d*)-(\d*)$/.exec(String(h).trim());
  if (!m || (m[1] === "" && m[2] === "")) return { full: true };
  var s, e;
  if (m[1] === "") {
    var n = parseInt(m[2], 10);
    if (!(n > 0)) return { bad: true };
    s = Math.max(0, size - n);
    e = size - 1;
  } else {
    s = parseInt(m[1], 10);
    e = m[2] === "" ? size - 1 : parseInt(m[2], 10);
    if (s >= size) return { bad: true };
    if (e < s) return { full: true };
    e = Math.min(e, size - 1);
  }
  return { s: s, e: e };
}
async function serveRange(req, rel) {
  var m = await mediaFor(rel);
  if (!m) return null;
  var size = m.blob.size;
  var r = parseRange(req.headers.get("Range"), size);
  var headers = new Headers({ "Content-Type": m.type, "Accept-Ranges": "bytes", "Cache-Control": "no-store" });
  if (r.bad) {
    headers.set("Content-Range", "bytes */" + size);
    return new Response(null, { status: 416, headers: headers });
  }
  if (r.full) {
    headers.set("Content-Length", String(size));
    return new Response(m.blob, { status: 200, headers: headers });
  }
  headers.set("Content-Range", "bytes " + r.s + "-" + r.e + "/" + size);
  headers.set("Content-Length", String(r.e - r.s + 1));
  return new Response(m.blob.slice(r.s, r.e + 1, m.type), { status: 206, headers: headers });
}

async function fromVault(req, rel, ok) {
  if (!ok) return null;
  if (req.headers.has("Range")) {
    var ranged = await serveRange(req, rel);
    if (ranged) return ranged;
    if (rel.endsWith("/") || rel === "") return serveRange(req, "index.html");
    return null;
  }
  return vaultGet(rel);
}

self.addEventListener("fetch", function (event) {
  var req = event.request;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  var rel = relPath(req.url);
  if (rel == null) return;
  if (isAdminPath(rel)) { event.respondWith(notFound()); return; }
  if (isReserved(rel)) return;
  event.respondWith(handle(event, req, rel));
});

async function handle(event, req, rel) {
  var nav = req.mode === "navigate";
  var ok = live;
  if (!ok && nav) ok = await rememberedUnlock();
  if (!ok && !nav) ok = await isLiveClient(event.clientId);
  if (live && event.clientId && !seenClients[event.clientId]) { if (++seenCount > 256) { seenClients = {}; seenCount = 1; } seenClients[event.clientId] = 1; await rememberClient(event.clientId); } // no resultingClientId (older Safari)
  var hit = await fromVault(req, rel, ok);
  if (hit) { if (nav) await rememberClient(event.resultingClientId); return hit; }
  if (nav) {
    var page = await fromVault(req, "index.html", ok);
    if (page) { await rememberClient(event.resultingClientId); return page; }
  }
  // Gate page / index: network-first, bypassing the browser HTTP cache (GitHub Pages sends max-age=600), so a deploy is picked up
  // on the next navigation. Cached copy only if offline.
  if (req.method === "GET" && (nav || rel === "" || rel === "index.html")) {
    return freshGate(req, rel);
  }
  return fetch(req);
}

async function freshGate(req, rel) {
  var key = new URL("index.html", self.registration.scope).href;
  try {
    var res = await fetch(req.url, { cache: "no-store", credentials: "same-origin" });
    if (res && res.ok && (rel === "" || rel === "index.html" || rel.endsWith("/"))) {
      try { var c = await caches.open(GATE_CACHE); await c.put(key, res.clone()); } catch (e) {}
    }
    return res;
  } catch (err) {
    try { var c2 = await caches.open(GATE_CACHE); var hit = await c2.match(key); if (hit) return hit; } catch (e) {}
    throw err;
  }
}
