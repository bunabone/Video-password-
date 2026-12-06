// Service worker for the installed admin app. It caches nothing: every page and
// API call always goes to the server, so the data is never stale. Its only job
// is to show a clear message instead of a browser error when there's no internet.
const OFFLINE = `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>אין חיבור</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1115;color:#e8eaed;
font-family:system-ui,-apple-system,"Segoe UI",Arial,sans-serif;text-align:center;padding:24px}
button{margin-top:16px;font:inherit;font-weight:600;padding:12px 28px;border:0;border-radius:10px;background:#1597d6;color:#fff}</style>
</head><body><div><h1>אין חיבור לאינטרנט</h1><p>בדוק את החיבור ונסה שוב.</p>
<button onclick="location.reload()">נסה שוב</button></div></body></html>`;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  if (e.request.mode !== "navigate") return; // API calls, images, video: untouched
  e.respondWith(
    fetch(e.request).catch(() => new Response(OFFLINE, { headers: { "Content-Type": "text/html; charset=utf-8" } }))
  );
});
