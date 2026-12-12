// Video Vault — password-protected video streaming on Cloudflare Workers + R2 + KV.
//
// Routes:
//   POST /api/login                 viewer enters a code -> session cookie
//   GET  /api/me                    current viewer session info
//   POST /api/logout
//   GET  /v/<video>/index.m3u8      HLS playlist      (full check: code valid, not expired, device allowed)
//   GET  /v/<video>/key             AES-128 key       (full check)
//   GET  /v/<video>/<seg>.ts        encrypted segment (session signature check)
//   /api/admin/*                    admin panel API (admin password)

import ASSETS, { TOOL } from "./assets.generated.js";
import { buildUsageItems, GiB } from "./usage.js";

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O/1/I/L
const VIDEO_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const enc = new TextEncoder();

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error(err);
      return json({ error: "שגיאת שרת" }, 500);
    }
  },
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const p = url.pathname;
  const m = request.method;

  if (p === "/api/login" && m === "POST") return viewerLogin(request, env);
  if (p === "/api/me" && m === "GET") return viewerMe(request, env);
  if (p === "/api/logout" && m === "POST") {
    return json({ ok: true }, 200, { "Set-Cookie": clearCookie("sess") });
  }

  if (p === "/api/view/start" && m === "POST") return viewStart(request, env, ctx);
  if (p === "/api/view/ping" && m === "POST") return viewPing(request, env, ctx);

  const v = p.match(/^\/v\/([^/]+)\/([^/]+)$/);
  if (v && (m === "GET" || m === "HEAD")) return serveVideoFile(request, env, v[1], v[2]);

  if (p.startsWith("/api/admin/")) return adminRoute(request, env, p.slice("/api/admin/".length), m);

  // public film invitation page (poster, title, synopsis + code box) and its images
  const f = p.match(/^\/f\/([a-z0-9]{6,12})(?:\/(poster|og)\.jpg)?\/?$/);
  if (f && (m === "GET" || m === "HEAD")) return f[2] ? publicPoster(env, f[1], f[2]) : filmPage(request, env, f[1]);

  if (m === "GET" || m === "HEAD") return servePage(p);
  return json({ error: "לא נמצא" }, 404);
}

// ---------------------------------------------------------------- static pages (bundled from public/)

const PAGE_ALIASES = { "/": "/index.html", "/watch": "/watch.html", "/admin": "/admin.html" };

function servePage(path) {
  if (path.endsWith(".html")) {
    const clean = Object.keys(PAGE_ALIASES).find((k) => PAGE_ALIASES[k] === path);
    if (clean) return new Response(null, { status: 301, headers: { Location: clean } });
  }
  if (path === "/film.html") path = "/404"; // template, only served through /f/<id>
  const file = ASSETS[PAGE_ALIASES[path] || path];
  if (!file) return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain" } });
  // Pages, the app manifest and the service worker must always be fresh.
  const isHtml = file.type.startsWith("text/html") || path.endsWith(".webmanifest") || path.endsWith("-sw.js");
  if (file.b64 && !file.body) file.body = Uint8Array.from(atob(file.b64), (ch) => ch.charCodeAt(0));
  return new Response(file.body, {
    headers: {
      "Content-Type": file.type,
      "Cache-Control": isHtml ? "no-store" : "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
    },
  });
}

// ---------------------------------------------------------------- viewer

async function viewerLogin(request, env) {
  const body = await readJson(request);
  const code = normalizeCode(body.code);
  if (!code) throw new HttpError(400, "נא להזין קוד");

  const rec = await getCode(env, code);
  const problem = codeProblem(rec);
  if (problem) {
    await sleep(400); // slow down guessing
    throw new HttpError(401, problem);
  }

  // Device binding: each code may be used on up to `maxDevices` browsers.
  const cookies = parseCookies(request);
  let did = cookies.did && /^[a-f0-9]{32}$/.test(cookies.did) ? cookies.did : randomHex(16);
  const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
  headers.append("Set-Cookie", cookie("did", did, 400 * 86400));

  rec.devices = rec.devices || [];
  if (!rec.devices.includes(did)) {
    if (rec.maxDevices > 0 && rec.devices.length >= rec.maxDevices) {
      return new Response(
        JSON.stringify({ error: "הקוד הזה כבר הופעל במכשיר אחר. פנה לשולח הסרטון." }),
        { status: 403, headers }
      );
    }
    rec.devices.push(did);
  }
  rec.uses = (rec.uses || 0) + 1;
  rec.lastUsed = new Date().toISOString();
  await putCode(env, rec);

  const hours = Number(env.SESSION_HOURS || 12);
  const exp = Math.min(Date.now() + hours * 3600e3, Date.parse(rec.expires));
  const token = await sign(env, { t: "v", c: code, v: rec.video, d: did, exp });
  headers.append("Set-Cookie", cookie("sess", token, Math.floor((exp - Date.now()) / 1000)));
  return new Response(JSON.stringify({ ok: true, name: rec.name, video: rec.video }), { headers });
}

async function viewerMe(request, env) {
  const s = await viewerSession(request, env, true);
  const info = await videoInfo(env, s.rec.video);
  return json({
    name: s.rec.name, video: s.rec.video, title: info.title, duration: info.duration,
    description: info.description, poster: info.poster, expires: s.rec.expires, code: s.code,
  });
}

// Validates the session cookie. With `full`, also re-checks the code in KV
// (revoked / expired / device removed) so admin changes take effect immediately.
async function viewerSession(request, env, full) {
  const tok = parseCookies(request).sess;
  const s = tok && (await verify(env, tok));
  if (!s || s.t !== "v") throw new HttpError(401, "יש להזין קוד צפייה");
  if (!full) return { code: s.c, video: s.v };
  const rec = await getCode(env, s.c);
  const problem = codeProblem(rec);
  if (problem) throw new HttpError(401, problem);
  if (rec.video !== s.v || !(rec.devices || []).includes(s.d)) {
    throw new HttpError(401, "ההרשאה למכשיר זה בוטלה");
  }
  return { code: s.c, video: s.v, rec };
}

async function adminSessionOk(request, env) {
  const tok = parseCookies(request).adm;
  const s = tok && (await verify(env, tok));
  return !!(s && s.t === "a");
}

function codeProblem(rec) {
  if (!rec) return "קוד שגוי";
  if (rec.revoked) return "הקוד בוטל";
  if (Date.now() > Date.parse(rec.expires)) return "תוקף הקוד פג";
  return null;
}

async function serveVideoFile(request, env, video, file) {
  if (!VIDEO_RE.test(video) || !FILE_RE.test(file)) throw new HttpError(404, "לא נמצא");

  let key, type, cache;
  if (file === "key") {
    key = `${video}/enc.key`;
    type = "application/octet-stream";
    cache = "private, no-store";
  } else if (file.endsWith(".m3u8")) {
    key = `${video}/${file}`;
    type = "application/vnd.apple.mpegurl";
    cache = "private, no-store";
  } else if (file.endsWith(".ts")) {
    key = `${video}/${file}`;
    type = "video/mp2t";
    cache = "private, max-age=3600";
  } else if (file === "poster") {
    key = `${video}/poster.jpg`;
    type = "image/jpeg";
    cache = "private, max-age=86400"; // the URL carries ?v=<version>, so a new poster shows at once
  } else {
    throw new HttpError(404, "לא נמצא");
  }

  // A logged-in admin may preview any video without a viewer code (these views are never logged).
  if (!(await adminSessionOk(request, env))) {
    const full = !file.endsWith(".ts") && file !== "poster";
    const s = await viewerSession(request, env, full);
    if (s.video !== video) throw new HttpError(403, "אין הרשאה לסרטון זה");
  }

  const obj = await env.VIDEOS.get(key);
  if (!obj) throw new HttpError(404, "הקובץ לא נמצא");
  return new Response(request.method === "HEAD" ? null : obj.body, {
    headers: {
      "Content-Type": type,
      "Cache-Control": cache,
      "Content-Length": String(obj.size),
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// ---------------------------------------------------------------- settings + free-plan usage
// Settings live in KV under "settings". The Cloudflare analytics token is never sent back to the browser.

async function getSettings(env) {
  return (await env.CODES.get("settings", "json")) || {};
}

async function settingsGet(env) {
  const s = await getSettings(env);
  return json({
    hasCfToken: !!s.cfToken,
    accountName: s.accountName || null,
    hasMailKey: !!s.resendKey,
    notifyEmail: s.notifyEmail || "",
    notifyStart: s.notifyStart !== false,
    notifyFinish: s.notifyFinish !== false,
    lastMail: s.lastMail || null,
  });
}

async function settingsPut(request, env) {
  const b = await readJson(request);
  const s = await getSettings(env);
  if (b.cfToken !== undefined) {
    const t = String(b.cfToken || "").trim();
    if (!t) {
      delete s.cfToken; delete s.accountId; delete s.accountName;
    } else {
      const r = await fetch("https://api.cloudflare.com/client/v4/accounts?per_page=5", { headers: { Authorization: "Bearer " + t } });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.success || !d.result || !d.result.length) {
        throw new HttpError(400, "המפתח לא תקין, או שחסרה לו ההרשאה Account Settings: Read");
      }
      s.cfToken = t;
      s.accountId = d.result[0].id;
      s.accountName = d.result[0].name;
    }
  }
  if (b.mail !== undefined) {
    // { mail: null } disconnects; { mail: { key?, email, start, finish } } saves (and sends a test email)
    if (!b.mail) {
      delete s.resendKey; delete s.notifyEmail;
    } else {
      const key = String(b.mail.key || "").trim() || s.resendKey;
      const email = String(b.mail.email || "").trim().toLowerCase();
      if (!key) throw new HttpError(400, "חסר המפתח מ-Resend");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, "כתובת המייל לא תקינה");
      const changed = key !== s.resendKey || email !== s.notifyEmail;
      if (changed || b.mail.test) {
        await sendMail(env, { ...s, resendKey: key, notifyEmail: email }, "בדיקה: התראות הצפייה מחוברות", mailHtml(new URL(request.url).origin, "ההתראות במייל מחוברות", [
          ["מה יגיע לכאן", "מייל כשצופה מתחיל לצפות, ומייל כשהוא סיים לראות את הסרט (גם אם צפה בכמה פעמים)."],
        ]));
      }
      s.resendKey = key;
      s.notifyEmail = email;
      s.notifyStart = b.mail.start !== false;
      s.notifyFinish = b.mail.finish !== false;
    }
  }
  await env.CODES.put("settings", JSON.stringify(s));
  return settingsGet(env);
}

// ---------------------------------------------------------------- email notifications (Resend)

async function sendMail(env, s, subject, html) {
  let r;
  try {
    r = await fetch(env.MAIL_API_URL || "https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + s.resendKey, "Content-Type": "application/json" },
      body: JSON.stringify({ from: "Frames Productions <onboarding@resend.dev>", to: [s.notifyEmail], subject, html }),
    });
  } catch {
    throw new HttpError(502, "אין חיבור ל-Resend כרגע. נסו שוב בעוד כמה דקות.");
  }
  if (r.ok) return;
  const d = await r.json().catch(() => ({}));
  const msg = String(d.message || d.error || "");
  if (r.status === 401 || r.status === 400 && /api key/i.test(msg)) throw new HttpError(400, "המפתח מ-Resend לא תקין. העתיקו אותו שוב.");
  if (r.status === 403 && /own email|testing emails|verify a domain/i.test(msg)) {
    const own = (msg.match(/[^\s()<>]+@[^\s()<>]+\.[a-z]{2,}/i) || [])[0];
    throw new HttpError(400, own
      ? `בחשבון ה-Resend הזה אפשר לשלוח רק ל-${own}. הקלידו את הכתובת הזו בתיבה ולחצו שוב "שמירה".`
      : "Resend מאפשר לשלוח רק לכתובת המייל שאיתה נרשמתם אליו. הקלידו את הכתובת הזו.");
  }
  throw new HttpError(502, "שליחת המייל נכשלה: " + (msg || r.status));
}

const escHtml = (t) => String(t ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function mailHtml(origin, heading, rows, button) {
  const tr = rows
    .map(([k, v]) => `<tr><td style="padding:6px 0 6px 16px;color:#6b7280;white-space:nowrap;vertical-align:top">${escHtml(k)}</td><td style="padding:6px 0;color:#111827">${escHtml(v)}</td></tr>`)
    .join("");
  const btn = button
    ? `<p style="margin:24px 0 0"><a href="${escHtml(button[1])}" style="background:#1597d6;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;display:inline-block">${escHtml(button[0])}</a></p>`
    : "";
  return `<!doctype html><html lang="he" dir="rtl"><body style="margin:0;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif">
<div dir="rtl" style="max-width:520px;margin:0 auto;padding:24px 12px">
<div style="background:#0f1115;border-radius:12px 12px 0 0;padding:18px;text-align:center"><img src="${escHtml(origin)}/logo.png" alt="Frames Productions" width="130" style="width:130px;height:auto"></div>
<div style="background:#fff;border-radius:0 0 12px 12px;padding:22px 24px;text-align:right">
<h2 style="margin:0 0 14px;font-size:19px;color:#111827">${escHtml(heading)}</h2>
<table style="border-collapse:collapse;font-size:15px">${tr}</table>${btn}
</div></div></body></html>`;
}

function deviceName(ua) {
  ua = ua || "";
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "מחשב Windows" : /Mac OS X|Macintosh/.test(ua) ? "מחשב Mac" : /CrOS/.test(ua) ? "Chromebook" : /Linux/.test(ua) ? "Linux" : "";
  const br = /Edg\//.test(ua) ? "Edge" : /SamsungBrowser/.test(ua) ? "Samsung Internet" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "";
  return [os, br].filter(Boolean).join(" · ") || "לא ידוע";
}
const ilTime = (ms) => new Date(ms).toLocaleString("he-IL", { timeZone: "Asia/Jerusalem", dateStyle: "short", timeStyle: "short" });
function hm(sec) {
  const m = Math.round((sec || 0) / 60);
  if (m < 1) return "פחות מדקה";
  if (m === 1) return "דקה אחת";
  return m < 60 ? `${m} דקות` : `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")} שעות`;
}

// Runs in the background (ctx.waitUntil): never delays or breaks the player.
async function notify(env, kind, origin, info) {
  try {
    const s = await getSettings(env);
    if (!s.resendKey || !s.notifyEmail) return;
    if (kind === "start" && s.notifyStart === false) return;
    if (kind === "finish" && s.notifyFinish === false) return;
    try {
      await notifyBody(env, s, kind, origin, info);
      await setLastMail(env, { ok: true, at: Date.now(), kind });
    } catch (e) {
      console.error("notify failed", e && e.message);
      await setLastMail(env, { ok: false, at: Date.now(), kind, msg: String((e && e.message) || "שגיאה") });
    }
  } catch (e) {
    console.error("notify failed", e && e.message);
  }
}

async function setLastMail(env, lastMail) {
  const s = await getSettings(env);
  s.lastMail = lastMail;
  await env.CODES.put("settings", JSON.stringify(s));
}

async function notifyBody(env, s, kind, origin, info) {
  {
    const title = (await videoInfo(env, info.video)).title;
    const place = [info.city, info.country].filter(Boolean).join(", ");
    if (kind === "start") {
      await sendMail(env, s, `התחלת צפייה: ${info.name} · ${title}`, mailHtml(origin, `${info.name} התחיל/ה לצפות`, [
        ["סרט", title], ["מתי", ilTime(info.at)], ["מכשיר", deviceName(info.ua)], ...(place ? [["מיקום", place]] : []), ["קוד", info.code],
      ]));
    } else {
      await sendMail(env, s, `סיום צפייה: ${info.name} · ${title}`, mailHtml(origin, `${info.name} סיים/ה לצפות בסרט`, [
        ["סרט", title], ["נצפה", `${info.pct}% מהסרט`], ["זמן צפייה כולל", hm(info.watched)],
        ["מספר כניסות", String(info.sessions)], ["התחיל/ה לצפות", ilTime(info.first)], ["סיים/ה", ilTime(info.at)], ["קוד", info.code],
      ]));
    }
  }
}

const USAGE_QUERY = `query($a:String!,$d:Date!,$m:Date!){viewer{accounts(filter:{accountTag:$a}){
  workers:workersInvocationsAdaptive(limit:1000,filter:{date_geq:$d,date_leq:$d}){sum{requests}}
  r2s:r2StorageAdaptiveGroups(limit:1000,filter:{date_geq:$m,date_leq:$d},orderBy:[date_DESC]){max{payloadSize metadataSize} dimensions{bucketName date}}
  r2o:r2OperationsAdaptiveGroups(limit:1000,filter:{date_geq:$m,date_leq:$d}){sum{requests} dimensions{actionType}}
  kv:kvOperationsAdaptiveGroups(limit:1000,filter:{date_geq:$d,date_leq:$d}){sum{requests} dimensions{actionType}}
  d1:d1AnalyticsAdaptiveGroups(limit:1000,filter:{date_geq:$d,date_leq:$d}){sum{rowsRead rowsWritten}}
  d1s:d1StorageAdaptiveGroups(limit:1000,filter:{date_geq:$m,date_leq:$d},orderBy:[date_DESC]){max{databaseSizeBytes} dimensions{databaseId date}}
}}}`;

async function usage(env) {
  const s = await getSettings(env);
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const month = day.slice(0, 8) + "01";
  const nextDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const out = { asOf: now.toISOString(), resetDay: nextDay.toISOString(), resetMonth: nextMonth.toISOString(), hasCfToken: !!s.cfToken };

  if (!s.cfToken) {
    // Without a token we can still measure this site's video storage exactly.
    let bytes = 0, cursor;
    do {
      const page = await env.VIDEOS.list({ cursor, limit: 1000 });
      for (const o of page.objects) bytes += o.size;
      cursor = page.truncated ? page.cursor : null;
    } while (cursor);
    out.items = [{ id: "r2Storage", used: bytes, limit: 10 * GiB, unit: "bytes", period: "now", over: "charges", siteOnly: true }];
    return json(out);
  }

  const r = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { Authorization: "Bearer " + s.cfToken, "Content-Type": "application/json" },
    body: JSON.stringify({ query: USAGE_QUERY, variables: { a: s.accountId, d: day, m: month } }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || (d.errors && d.errors.length) || !d.data) {
    const msg = (d.errors && d.errors[0] && d.errors[0].message) || "HTTP " + r.status;
    throw new HttpError(502, "לא הצלחתי לקבל נתוני שימוש מ-Cloudflare (" + msg + "). ייתכן שחסרה למפתח ההרשאה Account Analytics: Read.");
  }
  out.items = buildUsageItems(d.data.viewer.accounts[0] || {});
  return json(out);
}

// The Windows one-click uploader, with this site's address filled in (CRLF so cmd.exe is happy).
function toolDownload(request) {
  const origin = new URL(request.url).origin;
  const body = TOOL.replaceAll("__SITE_URL__", origin).replace(/\r?\n/g, "\r\n");
  return new Response(body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": 'attachment; filename="Upload-Video.bat"',
      "Cache-Control": "no-store",
    },
  });
}

// ---------------------------------------------------------------- viewing log (D1)
// One row per viewing session. The player calls /start on first play and
// /ping every ~30s with the seconds actually played since the last ping.

let schemaReady = false;
async function getDb(env) {
  if (!env.DB) return null;
  if (!schemaReady) {
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS views (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL,
        name TEXT,
        video TEXT,
        started_at INTEGER NOT NULL,
        last_seen INTEGER NOT NULL,
        watched REAL NOT NULL DEFAULT 0,
        max_pos REAL NOT NULL DEFAULT 0,
        duration REAL,
        ip TEXT,
        country TEXT,
        city TEXT,
        ua TEXT
      )`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS views_started ON views(started_at)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS views_code ON views(code, started_at)"),
      // Which 10-second pieces of the film each code has played (across all visits),
      // as a hex bitmap, plus whether the start/finish emails were already sent.
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS coverage (
        code TEXT NOT NULL,
        video TEXT NOT NULL,
        bits TEXT NOT NULL DEFAULT '',
        covered INTEGER NOT NULL DEFAULT 0,
        total INTEGER NOT NULL DEFAULT 0,
        start_sent INTEGER NOT NULL DEFAULT 0,
        finish_sent INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (code, video)
      )`),
    ]);
    schemaReady = true;
  }
  return env.DB;
}

const num = (x, max) => {
  const n = Number(x);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : 0;
};

async function viewStart(request, env, ctx) {
  const s = await viewerSession(request, env, true);
  const db = await getDb(env);
  if (!db) return json({ id: null });
  const b = await readJson(request);
  const id = randomHex(12);
  const now = Date.now();
  const cf = request.cf || {};
  // first time this code plays this film? (codes that watched before this feature existed don't count)
  const before = await db.prepare("SELECT COUNT(*) AS n FROM views WHERE code = ? AND video = ?").bind(s.code, s.video).first();
  const mark = await db
    .prepare(
      `INSERT INTO coverage (code, video, start_sent) VALUES (?, ?, 1)
       ON CONFLICT(code, video) DO UPDATE SET start_sent = 1 WHERE start_sent = 0`
    )
    .bind(s.code, s.video)
    .run();
  if (mark.meta.changes > 0 && !(before && before.n > 0)) {
    ctx.waitUntil(notify(env, "start", new URL(request.url).origin, {
      name: s.rec.name, code: s.code, video: s.video, at: now, ua: request.headers.get("User-Agent"), city: cf.city, country: cf.country,
    }));
  }
  await db
    .prepare(
      `INSERT INTO views (id, code, name, video, started_at, last_seen, duration, ip, country, city, ua)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id, s.code, s.rec.name, s.video, now, now,
      num(b.duration, 864000) || null,
      request.headers.get("CF-Connecting-IP") || null,
      cf.country || null,
      cf.city || null,
      (request.headers.get("User-Agent") || "").slice(0, 300)
    )
    .run();
  return json({ id });
}

async function viewPing(request, env, ctx) {
  const s = await viewerSession(request, env, false);
  const db = await getDb(env);
  if (!db) return json({ ok: true });
  const b = await readJson(request);
  if (!/^[a-f0-9]{24}$/.test(String(b.id || ""))) throw new HttpError(400, "בקשה לא תקינה");
  // "הגיע עד" = the furthest part that was really played (the pieces), never the playhead:
  // a viewer who drags the bar to the end has not watched up to there.
  const dl = num(b.duration, 864000);
  const last = Array.isArray(b.pieces)
    ? b.pieces.reduce((mx, p) => { const i = Math.floor(Number(p)); return Number.isInteger(i) && i >= 0 && i < 100000 ? Math.max(mx, i) : mx; }, -1)
    : -1;
  const reached = last >= 0 ? (dl ? Math.min(dl, last * 10 + 10) : last * 10 + 10) : 0;
  await db
    .prepare(
      `UPDATE views SET last_seen = ?, watched = watched + ?, max_pos = MAX(max_pos, ?),
         duration = COALESCE(?, duration)
       WHERE id = ? AND code = ?`
    )
    .bind(Date.now(), num(b.watched, 90), reached, dl || null, b.id, s.code)
    .run();
  if (Array.isArray(b.pieces) && b.pieces.length && num(b.duration, 864000) > 0) {
    await recordCoverage(request, env, ctx, db, s, b);
  }
  return json({ ok: true });
}

const PIECE = 10; // seconds per coverage piece
const FINISH_AT = 0.95; // "finished" = 95% of the film's pieces were played

async function recordCoverage(request, env, ctx, db, s, b) {
  const total = Math.ceil(num(b.duration, 864000) / PIECE);
  const row = await db.prepare("SELECT bits, finish_sent FROM coverage WHERE code = ? AND video = ?").bind(s.code, s.video).first();
  const bits = new Uint8Array(Math.ceil(total / 8));
  const old = (row && row.bits) || "";
  for (let i = 0; i < bits.length && i * 2 < old.length; i++) bits[i] = parseInt(old.substr(i * 2, 2), 16) || 0;
  for (const p of b.pieces.slice(0, 400)) {
    const i = Math.floor(Number(p));
    if (Number.isInteger(i) && i >= 0 && i < total) bits[i >> 3] |= 1 << (i & 7);
  }
  let covered = 0;
  for (const x of bits) for (let v = x; v; v &= v - 1) covered++;
  const hex = Array.from(bits, (x) => x.toString(16).padStart(2, "0")).join("");
  const finishedNow = row && !row.finish_sent && covered >= total * FINISH_AT;
  await db
    .prepare(
      `INSERT INTO coverage (code, video, bits, covered, total, finish_sent) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(code, video) DO UPDATE SET bits = excluded.bits, covered = excluded.covered, total = excluded.total,
         finish_sent = MAX(finish_sent, excluded.finish_sent)`
    )
    .bind(s.code, s.video, hex, covered, total, finishedNow ? 1 : 0)
    .run();
  if (finishedNow) {
    const agg = await db
      .prepare("SELECT COUNT(*) AS n, SUM(watched) AS w, MIN(started_at) AS first, MAX(name) AS name FROM views WHERE code = ? AND video = ?")
      .bind(s.code, s.video)
      .first();
    ctx.waitUntil(notify(env, "finish", new URL(request.url).origin, {
      name: (agg && agg.name) || s.code, code: s.code, video: s.video, at: Date.now(),
      pct: Math.min(100, Math.round((covered / total) * 100)), watched: agg && agg.w, sessions: agg && agg.n, first: agg && agg.first,
    }));
  }
}

// GET /api/admin/coverage -> how much of the film each code has watched
async function listCoverage(env) {
  const db = await getDb(env);
  if (!db) return json({ coverage: [] });
  const { results } = await db.prepare("SELECT code, video, covered, total FROM coverage WHERE total > 0").all();
  return json({ coverage: results.map((r) => ({ code: r.code, video: r.video, pct: Math.min(100, Math.round((r.covered / r.total) * 100)) })) });
}

async function listViews(request, env) {
  const db = await getDb(env);
  if (!db) return json({ views: [], disabled: true });
  const url = new URL(request.url);
  const where = [], args = [];
  const code = normalizeCode(url.searchParams.get("code"));
  if (code) where.push("code = ?"), args.push(code);
  const video = url.searchParams.get("video");
  if (video && VIDEO_RE.test(video)) where.push("video = ?"), args.push(video);
  const limit = Math.min(2000, parseInt(url.searchParams.get("limit") || "1000", 10) || 1000);
  const sql =
    "SELECT * FROM views" + (where.length ? " WHERE " + where.join(" AND ") : "") +
    " ORDER BY started_at DESC LIMIT " + limit;
  const { results } = await db.prepare(sql).bind(...args).all();
  return json({ views: results });
}

// POST /api/admin/views/delete {ids:[...]} -> removes the chosen viewing-log rows
async function deleteViews(request, env) {
  const db = await getDb(env);
  if (!db) throw new HttpError(500, "מסד הנתונים של הצפיות לא מחובר");
  const b = await readJson(request);
  const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(String))].filter((x) => /^[a-f0-9]{24}$/.test(x));
  if (!ids.length) throw new HttpError(400, "לא נבחרו צפיות");
  if (ids.length > 500) throw new HttpError(400, "אפשר למחוק עד 500 צפיות בפעם");
  const marks = ids.map(() => "?").join(",");
  const { results: touched } = await db.prepare(`SELECT DISTINCT code FROM views WHERE id IN (${marks})`).bind(...ids).all();
  const res = await db.prepare(`DELETE FROM views WHERE id IN (${marks})`).bind(...ids).run();
  // A code whose views were all deleted (e.g. the owner's own tests) goes back to "not watched yet":
  // its watched % restarts and the viewer's first real visit sends the start email again.
  const codes = touched.map((r) => r.code);
  if (codes.length) {
    await db.prepare(
      `DELETE FROM coverage WHERE code IN (${codes.map(() => "?").join(",")})
         AND NOT EXISTS (SELECT 1 FROM views v WHERE v.code = coverage.code AND v.video = coverage.video)`
    ).bind(...codes).run();
  }
  return json({ deleted: res.meta.changes });
}

// ---------------------------------------------------------------- admin

async function adminRoute(request, env, sub, m) {
  if (sub === "login" && m === "POST") {
    const body = await readJson(request);
    if (!env.ADMIN_PASSWORD || !env.SESSION_SECRET) {
      throw new HttpError(500, "חסרים ADMIN_PASSWORD / SESSION_SECRET בהגדרות השרת");
    }
    if (!(await safeEqual(String(body.password || ""), env.ADMIN_PASSWORD))) {
      await sleep(800);
      throw new HttpError(401, "סיסמה שגויה");
    }
    const exp = Date.now() + 30 * 86400e3;
    const token = await sign(env, { t: "a", exp });
    return json({ ok: true }, 200, { "Set-Cookie": cookie("adm", token, 30 * 86400) });
  }
  if (sub === "logout" && m === "POST") {
    return json({ ok: true }, 200, { "Set-Cookie": clearCookie("adm") });
  }

  const tok = parseCookies(request).adm;
  const s = tok && (await verify(env, tok));
  if (!s || s.t !== "a") throw new HttpError(401, "נדרשת התחברות מנהל");

  // Simple CSRF guard: state-changing admin calls must come from our own pages.
  if (m !== "GET") {
    const origin = request.headers.get("Origin");
    if (origin && origin !== new URL(request.url).origin) throw new HttpError(403, "בקשה חסומה");
  }

  if (sub === "codes" && m === "GET") return listCodes(env);
  if (sub === "codes" && m === "POST") return createCodes(request, env);

  let mm = sub.match(/^codes\/([A-Z0-9-]+)$/);
  if (mm && m === "PATCH") return updateCode(request, env, mm[1]);
  if (mm && m === "DELETE") {
    const code = normalizeCode(mm[1]);
    await env.CODES.delete("code:" + code);
    const db = await getDb(env);
    if (db) await db.prepare("DELETE FROM coverage WHERE code = ?").bind(code).run();
    return json({ ok: true });
  }

  if (sub === "whoami" && m === "GET") return json({ ok: true });
  if (sub === "usage" && m === "GET") return usage(env);
  if (sub === "settings" && m === "GET") return settingsGet(env);
  if (sub === "settings" && m === "PUT") return settingsPut(request, env);
  if (sub === "tool" && m === "GET") return toolDownload(request);
  if (sub === "views" && m === "GET") return listViews(request, env);
  if (sub === "views/delete" && m === "POST") return deleteViews(request, env);
  if (sub === "coverage" && m === "GET") return listCoverage(env);
  if (sub === "videos" && m === "GET") return listVideos(env);
  mm = sub.match(/^videos\/([^/]+)$/);
  if (mm && m === "DELETE") return deleteVideo(env, mm[1]);
  if (mm && m === "PATCH") return updateVideo(request, env, mm[1]);
  mm = sub.match(/^videos\/([^/]+)\/poster$/);
  if (mm && m === "PUT") return putPoster(request, env, mm[1]);
  if (mm && m === "DELETE") return deletePoster(env, mm[1]);

  mm = sub.match(/^upload\/([^/]+)\/([^/]+)$/);
  if (mm && m === "PUT") return uploadFile(request, env, mm[1], mm[2]);

  throw new HttpError(404, "לא נמצא");
}

async function listCodes(env) {
  const out = [];
  let cursor;
  do {
    const page = await env.CODES.list({ prefix: "code:", cursor });
    for (const k of page.keys) {
      if (k.metadata) out.push(publicRecord(k.metadata));
      else {
        const rec = await env.CODES.get(k.name, "json");
        if (rec) out.push(publicRecord(rec));
      }
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  out.sort((a, b) => (b.created || "").localeCompare(a.created || ""));
  return json({ codes: out });
}

function publicRecord(r) {
  return {
    code: r.code,
    name: r.name,
    video: r.video,
    expires: r.expires,
    maxDevices: r.maxDevices,
    devicesUsed: (r.devices || []).length,
    uses: r.uses || 0,
    lastUsed: r.lastUsed || null,
    created: r.created,
    revoked: !!r.revoked,
  };
}

async function createCodes(request, env) {
  const b = await readJson(request);
  const names = (Array.isArray(b.names) ? b.names : [b.name])
    .map((n) => String(n || "").trim().slice(0, 60))
    .filter(Boolean);
  if (!names.length) throw new HttpError(400, "נא להזין שם צופה");
  if (names.length > 100) throw new HttpError(400, "עד 100 קודים בפעם אחת");
  const video = String(b.video || "");
  if (!VIDEO_RE.test(video)) throw new HttpError(400, "שם סרטון לא תקין");
  const expires = new Date(b.expires);
  if (isNaN(expires)) throw new HttpError(400, "תאריך תפוגה לא תקין");
  const maxDevices = Math.max(0, Math.min(20, parseInt(b.maxDevices ?? 1, 10) || 0));

  const created = [];
  for (const name of names) {
    let code;
    do code = generateCode();
    while (await env.CODES.get("code:" + code));
    const rec = {
      code,
      name,
      video,
      expires: expires.toISOString(),
      maxDevices,
      devices: [],
      uses: 0,
      created: new Date().toISOString(),
      revoked: false,
    };
    await putCode(env, rec);
    created.push(publicRecord(rec));
  }
  return json({ codes: created });
}

async function updateCode(request, env, rawCode) {
  const b = await readJson(request);
  const rec = await getCode(env, normalizeCode(rawCode));
  if (!rec) throw new HttpError(404, "קוד לא נמצא");
  if (b.expires !== undefined) {
    const d = new Date(b.expires);
    if (isNaN(d)) throw new HttpError(400, "תאריך לא תקין");
    rec.expires = d.toISOString();
  }
  if (b.maxDevices !== undefined) rec.maxDevices = Math.max(0, Math.min(20, parseInt(b.maxDevices, 10) || 0));
  if (b.revoked !== undefined) rec.revoked = !!b.revoked;
  if (b.resetDevices) rec.devices = [];
  if (b.name !== undefined) rec.name = String(b.name).trim().slice(0, 60) || rec.name;
  await putCode(env, rec);
  return json({ code: publicRecord(rec) });
}

async function listVideos(env) {
  const videos = [];
  let cursor;
  do {
    const page = await env.VIDEOS.list({ delimiter: "/", cursor });
    for (const pref of page.delimitedPrefixes || []) videos.push(pref.replace(/\/$/, ""));
    cursor = page.truncated ? page.cursor : null;
  } while (cursor);
  const details = await Promise.all(
    videos.map(async (name) => {
      const [pl, key] = await Promise.all([env.VIDEOS.head(`${name}/index.m3u8`), env.VIDEOS.head(`${name}/enc.key`)]);
      const info = pl ? await videoInfo(env, name) : { title: name, duration: null, description: "", poster: null };
      return { name, ready: !!(pl && key), uploaded: pl ? pl.uploaded : null, ...info };
    })
  );
  return json({ videos: details });
}

// Display details of a video (title shown to viewers, length in seconds), kept in
// KV under "vinfo:<video>". The length is read once from the playlist and cached.
async function videoInfo(env, video) {
  const saved = (await env.CODES.get("vinfo:" + video, "json")) || {};
  const info = {
    title: saved.title || video,
    duration: saved.duration || null,
    description: saved.description || "",
    label: saved.label || "", // internal note, shown only in the admin page
    poster: saved.poster ? `/v/${video}/poster?v=${saved.poster}` : null,
    pub: saved.pub || null, // id of the public film link /f/<pub>
  };
  if (!saved.pub && (await env.VIDEOS.head(`${video}/index.m3u8`))) {
    // give every film a short public link id (once)
    saved.pub = randomId(8);
    info.pub = saved.pub;
    await env.CODES.put("pub:" + saved.pub, video);
    await env.CODES.put("vinfo:" + video, JSON.stringify(saved));
  }
  if (!info.duration) {
    const pl = await env.VIDEOS.get(`${video}/index.m3u8`);
    if (pl) {
      const text = await pl.text();
      const total = [...text.matchAll(/#EXTINF:([\d.]+)/g)].reduce((a, m) => a + parseFloat(m[1]), 0);
      if (total > 0 && /#EXT-X-ENDLIST/.test(text)) {
        info.duration = Math.round(total);
        await env.CODES.put("vinfo:" + video, JSON.stringify({ ...saved, duration: info.duration }));
      }
    }
  }
  return info;
}

async function updateVideo(request, env, video) {
  if (!VIDEO_RE.test(video)) throw new HttpError(400, "שם סרטון לא תקין");
  const b = await readJson(request);
  const saved = (await env.CODES.get("vinfo:" + video, "json")) || {};
  if (b.title !== undefined) saved.title = String(b.title).trim().slice(0, 120);
  if (b.description !== undefined) saved.description = String(b.description).trim().slice(0, 3000);
  if (b.label !== undefined) saved.label = String(b.label).trim().slice(0, 80);
  await env.CODES.put("vinfo:" + video, JSON.stringify(saved));
  return json({ ok: true, info: await videoInfo(env, video) });
}

// PUT /api/admin/videos/<video>/poster (a JPEG/PNG/WebP image) · DELETE removes it
async function putPoster(request, env, video) {
  if (!VIDEO_RE.test(video)) throw new HttpError(400, "שם סרטון לא תקין");
  const type = (request.headers.get("Content-Type") || "").split(";")[0].trim();
  if (!/^image\/(jpeg|png|webp)$/.test(type)) throw new HttpError(400, "התמונה צריכה להיות JPG, PNG או WebP");
  const len = Number(request.headers.get("Content-Length") || 0);
  if (!len) throw new HttpError(411, "חסר Content-Length");
  if (len > 8 * 1024 * 1024) throw new HttpError(413, "התמונה גדולה מדי (עד 8MB)");
  const og = new URL(request.url).searchParams.get("size") === "og";
  await env.VIDEOS.put(`${video}/${og ? "poster-og" : "poster"}.jpg`, request.body, { httpMetadata: { contentType: type } });
  const saved = (await env.CODES.get("vinfo:" + video, "json")) || {};
  if (og) {
    saved.posterOg = Date.now().toString(36);
    await env.CODES.put("vinfo:" + video, JSON.stringify(saved));
    return json({ ok: true });
  }
  saved.poster = Date.now().toString(36);
  await env.CODES.put("vinfo:" + video, JSON.stringify(saved));
  return json({ ok: true, info: await videoInfo(env, video) });
}
async function deletePoster(env, video) {
  if (!VIDEO_RE.test(video)) throw new HttpError(400, "שם סרטון לא תקין");
  await env.VIDEOS.delete([`${video}/poster.jpg`, `${video}/poster-og.jpg`]);
  const saved = (await env.CODES.get("vinfo:" + video, "json")) || {};
  delete saved.poster;
  delete saved.posterOg;
  await env.CODES.put("vinfo:" + video, JSON.stringify(saved));
  return json({ ok: true, info: await videoInfo(env, video) });
}

async function deleteVideo(env, video) {
  if (!VIDEO_RE.test(video)) throw new HttpError(400, "שם סרטון לא תקין");
  const saved = await env.CODES.get("vinfo:" + video, "json");
  if (saved && saved.pub) await env.CODES.delete("pub:" + saved.pub);
  await env.CODES.delete("vinfo:" + video);
  let deleted = 0;
  for (;;) {
    const page = await env.VIDEOS.list({ prefix: video + "/", limit: 1000 });
    if (!page.objects.length) break;
    await env.VIDEOS.delete(page.objects.map((o) => o.key));
    deleted += page.objects.length;
  }
  return json({ ok: true, deleted });
}

async function uploadFile(request, env, video, file) {
  if (!VIDEO_RE.test(video)) throw new HttpError(400, "שם סרטון לא תקין (אותיות אנגליות קטנות, ספרות, - או _)");
  if (!FILE_RE.test(file) || !/(\.ts|\.m3u8|^enc\.key)$/.test(file)) throw new HttpError(400, "קובץ לא צפוי: " + file);
  const len = Number(request.headers.get("Content-Length") || 0);
  if (!len) throw new HttpError(411, "חסר Content-Length");
  await env.VIDEOS.put(`${video}/${file}`, request.body);
  if (file === "index.m3u8") {
    // a (re)uploaded playlist: forget the cached length so it is measured again
    const saved = await env.CODES.get("vinfo:" + video, "json");
    if (saved && saved.duration) await env.CODES.put("vinfo:" + video, JSON.stringify({ ...saved, duration: null }));
  }
  return json({ ok: true });
}

// ---------------------------------------------------------------- storage helpers

async function getCode(env, code) {
  if (!code) return null;
  return env.CODES.get("code:" + code, "json");
}

async function putCode(env, rec) {
  // Store the record as metadata too, so the admin list needs a single KV call.
  const meta = { ...rec, devices: (rec.devices || []).slice(0, 20) };
  await env.CODES.put("code:" + rec.code, JSON.stringify(rec), { metadata: meta });
}

function generateCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let s = "";
  for (const b of bytes) s += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return s.slice(0, 4) + "-" + s.slice(4);
}

function normalizeCode(raw) {
  const s = String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (s.length !== 8) return null;
  return s.slice(0, 4) + "-" + s.slice(4);
}

// ---------------------------------------------------------------- crypto / http helpers

async function hmacKey(env) {
  if (!env.SESSION_SECRET) throw new HttpError(500, "חסר SESSION_SECRET בהגדרות השרת");
  return crypto.subtle.importKey("raw", enc.encode(env.SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

async function sign(env, payload) {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(env), enc.encode(body));
  return body + "." + b64url(new Uint8Array(sig));
}

async function verify(env, token) {
  const [body, sig] = String(token).split(".");
  if (!body || !sig) return null;
  let ok = false;
  try {
    ok = await crypto.subtle.verify("HMAC", await hmacKey(env), unb64url(sig), enc.encode(body));
  } catch {
    return null;
  }
  if (!ok) return null;
  const payload = JSON.parse(new TextDecoder().decode(unb64url(body)));
  if (!payload.exp || Date.now() > payload.exp) return null;
  return payload;
}

async function safeEqual(a, b) {
  const [ha, hb] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64url(str) {
  const s = atob(str.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

function randomId(n) {
  const abc = "abcdefghijkmnpqrstuvwxyz23456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => abc[b % abc.length]).join("");
}

// ---------------------------------------------------------------- public film page /f/<id>
// Anyone with the link sees the poster, title, length and synopsis (and WhatsApp shows a
// preview card), but watching still needs a personal code typed in by the viewer.

async function filmFromPub(env, id) {
  const video = await env.CODES.get("pub:" + id);
  if (!video) return null;
  const saved = (await env.CODES.get("vinfo:" + video, "json")) || {};
  return { video, saved, info: await videoInfo(env, video) };
}

async function publicPoster(env, id, which) {
  const film = await filmFromPub(env, id);
  if (!film || !film.saved.poster) return new Response("Not found", { status: 404 });
  let obj = which === "og" && film.saved.posterOg ? await env.VIDEOS.get(`${film.video}/poster-og.jpg`) : null;
  if (!obj) obj = await env.VIDEOS.get(`${film.video}/poster.jpg`);
  if (!obj) return new Response("Not found", { status: 404 });
  return new Response(obj.body, {
    headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=3600", "Content-Length": String(obj.size), "X-Content-Type-Options": "nosniff" },
  });
}

async function filmPage(request, env, id) {
  const film = await filmFromPub(env, id);
  if (!film) return new Response(null, { status: 302, headers: { Location: "/" } });
  const origin = new URL(request.url).origin;
  const { info, saved } = film;
  const desc = (info.description || "צפייה פרטית בהזמנה אישית").replace(/\s+/g, " ").trim();
  const ver = saved.posterOg || saved.poster;
  const data = {
    title: info.title,
    description: info.description,
    duration: info.duration,
    poster: info.poster ? `/f/${id}/poster.jpg?v=${saved.poster}` : null,
    video: film.video,
  };
  const page = ASSETS["/film.html"].body
    .replaceAll("__OG_TITLE__", () => escHtml(info.title))
    .replaceAll("__OG_DESC__", () => escHtml(desc.length > 200 ? desc.slice(0, 197) + "…" : desc))
    .replaceAll("__OG_URL__", () => escHtml(`${origin}/f/${id}`))
    .replace("__OG_IMAGE_TAGS__", () => info.poster
      ? `<meta property="og:image" content="${escHtml(`${origin}/f/${id}/og.jpg?v=${ver}`)}">\n  <meta name="twitter:card" content="summary_large_image">`
      : "")
    .replace("__FILM_JSON__", () => JSON.stringify(data).replace(/</g, "\\u003c"));
  return new Response(request.method === "HEAD" ? null : page, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
    },
  });
}

function randomHex(n) {
  return [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function parseCookies(request) {
  const out = {};
  for (const part of (request.headers.get("Cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function cookie(name, value, maxAge) {
  return `${name}=${value}; Path=/; Max-Age=${Math.max(0, maxAge)}; HttpOnly; Secure; SameSite=Strict`;
}

function clearCookie(name) {
  return `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, "בקשה לא תקינה");
  }
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra },
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
