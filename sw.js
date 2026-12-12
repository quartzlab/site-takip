// Site Takip service worker: push bildirimlerini gösterir, tıklanınca uygulamayı açar.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data && e.data.text() }; }
  const title = d.title || "Site Takip";
  e.waitUntil(self.registration.showNotification(title, {
    body: d.body || "Yeni sonuç var.",
    icon: "icons/icon-192.png",
    badge: "icons/badge-96.png",
    tag: d.tag || undefined,
    renotify: !!d.tag,
    data: { url: d.url || "./#sonuclar" },
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const target = new URL(e.notification.data?.url || "./#sonuclar", self.registration.scope);
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).pathname === target.pathname) {
        await w.focus();
        w.postMessage({ type: "navigate", hash: target.hash });
        return;
      }
    }
    await self.clients.openWindow(target.href);
  })());
});
