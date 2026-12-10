var live = false;
var BUILD_ID = "2748a292271798f6";
self.addEventListener("install", function (e) { self.skipWaiting(); });
self.addEventListener("activate", function (e) {
  e.waitUntil((async function () {
    await self.clients.claim();
    // Upgrade clean-up: drop every old ciphertext cache (enc-*) and any vault that is not this build's.
    try {
      var names = await caches.keys();
      await Promise.all(names.map(function (n) {
        if (n.indexOf("enc-") === 0) return caches.delete(n);
        if (BUILD_ID && n.indexOf("v-") === 0 && n !== "v-" + BUILD_ID) return caches.delete(n);
      }));
    } catch (err) {}
  })());
  // Not inside waitUntil: a navigation started while activate is pending would wait for activate (deadlock).
  (async function () {
  // If a gate page is still running an older gate script (served from the browser HTTP cache or by
  // the old worker), reload it once so it runs this build's gate. Pages that already show the
  // unlocked game are left alone: a gate page is the one whose vault for this build is not complete.
  try {
    if (BUILD_ID && !(await vaultHas("__unlock_complete")) ) {
      var wins = await self.clients.matchAll({ type: "window" });
      for (var i = 0; i < wins.length; i++) {
        var w = wins[i];
        if (typeof w.navigate !== "function") continue;
        // Reload each gate page at most once per build (marker kept in the sw-live cache).
        var lc = await caches.open(LIVE_CACHE);
        var mark = new URL("__gate_reloaded/" + BUILD_ID, self.registration.scope);
        if (await lc.match(mark)) continue;
        await lc.put(mark, new Response("1"));
        try { await w.navigate(w.url); } catch (e3) {}
      }
    }
  } catch (err) {}
  })();
});
self.addEventListener("message", function (e) {
  var d = e.data || {};
  if (d.t === "skip") self.skipWaiting();
  if (d.t === "unlock") {
    live = true;
    if (e.ports && e.ports[0]) e.ports[0].postMessage({ ok: 1 });
  }
  if (d.t === "lock") {
    live = false;
    caches.delete(LIVE_CACHE).catch(function () {});
    if (e.ports && e.ports[0]) e.ports[0].postMessage({ ok: 1 });
  }
});

// The browser stops an idle worker at any time (about 30 s on Chrome, sooner on iOS) and the
// in-memory "live" flag is lost. Remember which page clients were served the unlocked game so their
// later image / audio / module requests keep working after a restart. Client ids die with the tab.
var LIVE_CACHE = "sw-live";
var GATE_CACHE = "gate-shell";
var seenClients = {};
function liveKey(id) { return new URL("__live/" + encodeURIComponent(id), self.registration.scope); }
async function rememberClient(id) {
  if (!id) return;
  try { var c = await caches.open(LIVE_CACHE); await c.put(liveKey(id), new Response("1")); } catch (e) {}
}
async function isLiveClient(id) {
  if (!id) return false;
  try { var c = await caches.open(LIVE_CACHE); return !!(await c.match(liveKey(id))); } catch (e) { return false; }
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

function rangeResponse(req, res) {
  var hdr = req.headers.get("Range");
  if (!hdr || !res || !res.ok) return res;
  return res.arrayBuffer().then(function (buf) {
    var m = /^bytes=(\d*)-(\d*)$/.exec(hdr);
    if (!m) return new Response(buf, { status: res.status, headers: res.headers });
    var size = buf.byteLength;
    var start = m[1] ? parseInt(m[1], 10) : 0;
    var end = m[2] ? parseInt(m[2], 10) : size - 1;
    if (isNaN(start) || isNaN(end) || start < 0 || start >= size) {
      return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + size } });
    }
    end = Math.min(end, size - 1);
    var slice = buf.slice(start, end + 1);
    var headers = new Headers(res.headers);
    headers.set("Content-Range", "bytes " + start + "-" + end + "/" + size);
    headers.set("Content-Length", String(slice.byteLength));
    headers.set("Accept-Ranges", "bytes");
    return new Response(slice, { status: 206, headers: headers });
  });
}

async function fromVault(req, rel, ok) {
  if (!live && !ok) return null;
  var names = await caches.keys();
  // Serve only the vault for this build (BUILD_ID). Never fall back to an older build's vault.
  var order = names.filter(function (n) { return n.indexOf("v-") === 0; });
  if (BUILD_ID) order = order.filter(function (n) { return n === "v-" + BUILD_ID; });
  else order = order.sort().reverse();
  for (var i = 0; i < order.length; i++) {
    var cache = await caches.open(order[i]);
    var url = new URL(rel, self.registration.scope);
    var hit = await cache.match(url, { ignoreSearch: true });
    if (!hit && (rel === "" || rel.endsWith("/"))) {
      hit = await cache.match(new URL("index.html", self.registration.scope), { ignoreSearch: true });
    }
    if (hit) {
      if (req.headers.has("Range")) return rangeResponse(req, hit);
      var headers = new Headers(hit.headers);
      headers.set("Accept-Ranges", "bytes");
      return new Response(hit.body, { status: hit.status, headers: headers });
    }
  }
  return null;
}

self.addEventListener("fetch", function (event) {
  var req = event.request;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  var rel = relPath(req.url);
  if (rel == null) return;
  if (isReserved(rel)) return;
  event.respondWith((async function () {
    var ok = live || (req.mode !== "navigate" && await isLiveClient(event.clientId));
    if (live && event.clientId && !seenClients[event.clientId]) { seenClients[event.clientId] = 1; await rememberClient(event.clientId); } // no resultingClientId (older Safari)
    var hit = await fromVault(req, rel, ok);
    if (hit) { if (req.mode === "navigate") await rememberClient(event.resultingClientId); return hit; }
    if (req.mode === "navigate") {
      var page = await fromVault(req, "index.html", ok);
      if (page) { await rememberClient(event.resultingClientId); return page; }
    }
    // Gate page / index: network-first, bypassing the browser HTTP cache (GitHub Pages sends
    // max-age=600), so a deploy is picked up on the next navigation. Cached copy only if offline.
    if (req.method === "GET" && (req.mode === "navigate" || rel === "" || rel === "index.html")) {
      return freshGate(req, rel);
    }
    return fetch(req);
  })());
});

async function vaultHas(rel) {
  try {
    if (!(await caches.has("v-" + BUILD_ID))) return false;
    var c = await caches.open("v-" + BUILD_ID);
    return !!(await c.match(new URL(rel, self.registration.scope), { ignoreSearch: true }));
  } catch (e) { return false; }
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
