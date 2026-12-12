// If the browser shows an older saved copy of this page together with this newer script,
// the page and the script don't match (buttons missing, errors). Reload once to get the current page.
(() => {
  const BUILD = "__BUILD__";
  const m = document.querySelector('meta[name="build"]');
  if (m && m.content === BUILD) return;
  let tried = false;
  try { tried = sessionStorage.getItem("reloadedFor") === BUILD; sessionStorage.setItem("reloadedFor", BUILD); } catch {}
  if (tried) return; // already reloaded once for this version: carry on rather than loop
  const u = new URL(location.href);
  u.searchParams.set("r", Date.now().toString(36));
  location.replace(u.toString());
  throw new Error("reloading to get the current version of the page");
})();

const $ = (id) => document.getElementById(id);
let codes = [];
let videos = [];
const selectedViews = new Set(); // ids of viewing-log rows chosen for deletion

async function api(path, opts = {}) {
  const r = await fetch("/api/admin/" + path, {
    ...opts,
    headers: opts.body && typeof opts.body === "string" ? { "Content-Type": "application/json" } : opts.headers,
  });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== "login") showLogin();
  if (!r.ok) throw new Error(data.error || "שגיאה " + r.status);
  return data;
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
const videoTitle = (name) => (videos.find((v) => v.name === name) || {}).title || name;
// what the admin sees: the title plus the internal note ("לעזוב את גן עדן · כתוביות בעברית")
const adminTitle = (v) => (v.title || v.name) + (v.label ? " · " + v.label : "");
const adminTitleOf = (name) => adminTitle(videos.find((v) => v.name === name) || { name });
const previewLink = (name) =>
  `<a href="/watch?preview=${encodeURIComponent(name)}" target="_blank" rel="noopener" title="צפייה כמנהל (לא נספרת בסטטיסטיקה)">${esc(adminTitleOf(name))}</a>`;
// 15/12/2026
function fmtDate(d) {
  const x = new Date(d), p = (n) => String(n).padStart(2, "0");
  return `${p(x.getDate())}/${p(x.getMonth() + 1)}/${x.getFullYear()}`;
}
// "15/12/2026", or "15/12/2026 בשעה 14:00" when the code doesn't end at 23:59
function fmtUntil(d) {
  const x = new Date(d), p = (n) => String(n).padStart(2, "0");
  return fmtDate(x) + ` בשעה ${p(x.getHours())}:${p(x.getMinutes())}`;
}
// 5400 -> "1:30 שעות", 2700 -> "45 דקות"
function fmtLength(sec) {
  if (!sec) return "";
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} דקות`;
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")} שעות`;
}
function fmt(d) {
  return d ? new Date(d).toLocaleString("he-IL", { dateStyle: "short", timeStyle: "short" }) : "—";
}
function toast(msg) {
  const t = document.createElement("div");
  t.className = "toast";
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2200);
}
function toLocalInput(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ---------------- auth
function showLogin() {
  $("appView").classList.add("hidden");
  $("loginView").classList.remove("hidden");
}
function showApp() {
  $("loginView").classList.add("hidden");
  $("appView").classList.remove("hidden");
  refreshAll();
}
$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("loginErr").textContent = "";
  try {
    await api("login", { method: "POST", body: JSON.stringify({ password: $("pw").value.trim() }) });
    $("pw").value = "";
    showApp();
  } catch (ex) {
    $("loginErr").textContent = ex.message;
  }
});
$("pwShow").addEventListener("click", () => {
  const show = $("pw").type === "password";
  $("pw").type = show ? "text" : "password";
  $("pwShow").textContent = show ? "הסתר" : "הצג";
});
function pwHint(e) {
  const msgs = [];
  if (/[֐-׿]/.test($("pw").value)) msgs.push("המקלדת בעברית: הסיסמה באנגלית, יש להחליף שפה (Alt+Shift) ולהקליד שוב.");
  if (e && e.getModifierState && e.getModifierState("CapsLock")) msgs.push("Caps Lock דלוק.");
  $("pwHint").textContent = msgs.join(" ");
}
$("pw").addEventListener("input", pwHint);
$("pw").addEventListener("keyup", pwHint);

$("logout").addEventListener("click", async () => {
  await api("logout", { method: "POST", body: "{}" }).catch(() => {});
  showLogin();
});

// ---------------- tabs
function showTab(name) {
  document.querySelectorAll(".tabs button").forEach((x) => {
    x.classList.toggle("active", x.dataset.tab === name);
    $("tab-" + x.dataset.tab).classList.toggle("hidden", x.dataset.tab !== name);
  });
  if (name === "views") loadViews();
  if (name === "usage") loadUsage();
  if (name === "videos" || name === "codes") loadVideos();
  if (name === "mail") loadMail();
}

// ---------------- free-plan usage
const USAGE_INFO = {
  workers: ["בקשות לאתר היום", "כל טעינת דף וכל 6 שניות של צפייה הן בקשה אחת (שעת צפייה ≈ 600)."],
  r2Storage: ["נפח הסרטונים", "כל האחסון בחשבון. החיוב לפי ממוצע חודשי, בערך 0.015$ לכל GB מעל 10GB."],
  r2B: ["קריאות מהאחסון החודש", "צפייה בסרטונים."],
  r2A: ["כתיבות לאחסון החודש", "העלאת סרטונים."],
  kvWrite: ["כניסות עם קוד ושינויי קודים היום", "בחריגה אי אפשר להיכנס עם קוד עד האיפוס."],
  d1Write: ["עדכוני רשימת הצפיות היום", "בחריגה הצפיות לא נרשמות עד האיפוס, הצפייה עצמה ממשיכה."],
  kvRead: ["בדיקות קוד היום", ""],
  kvList: ["טעינות רשימת הקודים בניהול היום", ""],
  d1Read: ["קריאות מרשימת הצפיות היום", ""],
  d1Storage: ["נפח רשימת הצפיות", ""],
};
const MAIN_USAGE = ["workers", "r2Storage", "r2B", "r2A", "kvWrite", "d1Write"];

function fmtUsage(n, unit) {
  if (unit === "bytes") return n >= 1e9 ? (n / 1024 ** 3).toFixed(2) + " GB" : (n / 1024 ** 2).toFixed(1) + " MB";
  return Math.round(n).toLocaleString("he-IL");
}
function usageCard(it, data) {
  const [title, note] = USAGE_INFO[it.id] || [it.id, ""];
  const pct = Math.min(100, (it.used / it.limit) * 100);
  const lvl = pct >= 90 ? "bad" : pct >= 70 ? "warn" : "ok";
  const t = (iso) => new Date(iso).toLocaleTimeString("he-IL", { hour: "2-digit", minute: "2-digit" });
  const period =
    it.period === "day" ? "מתאפס הלילה ב-" + t(data.resetDay)
    : it.period === "month" ? "מתאפס ב-" + new Date(data.resetMonth).toLocaleDateString("he-IL", { day: "numeric", month: "numeric" })
    : "נכון לעכשיו";
  const over = it.over === "charges"
    ? '<span class="badge bad">מעבר למכסה: תשלום</span>'
    : '<span class="badge ok">מעבר למכסה: נעצר, בלי תשלום</span>';
  return `<div class="ucard">
    <div class="ucard-head"><b>${esc(title)}</b>${over}</div>
    <div class="ucard-num">${fmtUsage(it.used, it.unit)} <span class="muted">מתוך ${fmtUsage(it.limit, it.unit)}</span></div>
    <div class="ubar ${lvl}"><i style="width:${Math.max(pct, 0.5)}%"></i></div>
    <div class="muted small">${pct < 0.01 && it.used > 0 ? "פחות מ-0.01" : pct.toFixed(pct < 10 ? 2 : 0)}% · ${period}</div>
    ${it.siteOnly ? '<div class="muted small">של האתר הזה בלבד. עם מפתח רואים את כל החשבון.</div>' : ""}
    ${note ? `<div class="muted small">${esc(note)}</div>` : ""}
  </div>`;
}

async function loadUsage() {
  $("uErr").textContent = "";
  $("uNote").textContent = "טוען…";
  try {
    const [data, st] = await Promise.all([api("usage"), api("settings")]);
    $("uMain").innerHTML = data.items.filter((i) => MAIN_USAGE.includes(i.id)).map((i) => usageCard(i, data)).join("");
    const more = data.items.filter((i) => !MAIN_USAGE.includes(i.id));
    $("uMore").innerHTML = more.map((i) => usageCard(i, data)).join("");
    $("uMoreWrap").classList.toggle("hidden", !more.length);
    $("uNote").textContent =
      "כל עוד הכרטיסים שמסומנים \"תשלום\" מתחת ל-100%, לא משלמים כלום. בשאר, חריגה רק עוצרת את השירות עד האיפוס. " +
      (data.hasCfToken ? "הנתונים מ-Cloudflare ומתעדכנים בעיכוב של כמה דקות. " : "") +
      "עודכן ב-" + new Date(data.asOf).toLocaleTimeString("he-IL", { hour: "2-digit", minute: "2-digit" }) + ".";
    $("uTokenOn").classList.toggle("hidden", !st.hasCfToken);
    $("uTokenForm").classList.toggle("hidden", st.hasCfToken);
    $("uAccount").textContent = st.accountName || "";
    showUsageBanner(data);
  } catch (ex) {
    $("uNote").textContent = "";
    $("uErr").textContent = ex.message;
  }
}

function showUsageBanner(data) {
  const high = data.items.filter((i) => i.used / i.limit >= 0.8);
  const b = $("usageBanner");
  if (!high.length) return b.classList.add("hidden");
  b.innerHTML = "⚠️ קרוב למכסה החינמית: " +
    high.map((i) => `${esc((USAGE_INFO[i.id] || [i.id])[0])} ${Math.round((i.used / i.limit) * 100)}%`).join(", ") +
    ' · <a href="#" id="bannerGo">לפרטים</a>';
  b.classList.remove("hidden");
  $("bannerGo").onclick = (e) => { e.preventDefault(); showTab("usage"); };
}

$("uRefresh").addEventListener("click", loadUsage);
// Coming back to this page (e.g. after uploading with the Windows tool): refresh the film list.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !$("appView").classList.contains("hidden")) loadVideos();
});

// ---------------- email notifications
async function loadMail() {
  $("mErr").textContent = "";
  try {
    const s = await api("settings");
    $("mEmail").value = s.notifyEmail || $("mEmail").value;
    $("mStart").checked = s.notifyStart;
    $("mFinish").checked = s.notifyFinish;
    $("mKey").value = "";
    $("mKey").placeholder = s.hasMailKey ? "נשמר. השאירו ריק כדי לא לשנות" : "re_...";
    $("mStatus").innerHTML = s.hasMailKey
      ? `<span class="badge ok">מחובר</span> ההתראות נשלחות ל-<b dir="ltr">${esc(s.notifyEmail)}</b>`
      : '<span class="badge warn">לא מחובר</span> כדי לקבל מיילים צריך מפתח מ-Resend (ההוראות למטה).';
    $("mLast").innerHTML = !s.lastMail ? ""
      : s.lastMail.ok
        ? `מייל אחרון: <span class="badge ok">נשלח</span> ${fmt(s.lastMail.at)}`
        : `מייל אחרון: <span class="badge warn">לא נשלח</span> ${fmt(s.lastMail.at)} · ${esc(s.lastMail.msg)}`;
    $("mTest").classList.toggle("hidden", !s.hasMailKey);
    $("mOff").classList.toggle("hidden", !s.hasMailKey);
  } catch (ex) {
    $("mErr").textContent = ex.message;
  }
}
async function saveMail(test) {
  $("mErr").textContent = "";
  for (const b of ["mSave", "mTest"]) $(b).disabled = true;
  try {
    const before = await api("settings");
    const email = $("mEmail").value.trim();
    const key = $("mKey").value.trim();
    await api("settings", {
      method: "PUT",
      body: JSON.stringify({ mail: { key, email, start: $("mStart").checked, finish: $("mFinish").checked, test } }),
    });
    const sent = test || key || email.toLowerCase() !== (before.notifyEmail || "");
    toast(sent ? "נשמר. נשלח מייל בדיקה ל-" + email : "נשמר");
    await loadMail();
  } catch (ex) {
    $("mErr").textContent = ex.message;
  } finally {
    for (const b of ["mSave", "mTest"]) $(b).disabled = false;
  }
}
$("mSave").addEventListener("click", () => saveMail(false));
$("mTest").addEventListener("click", () => saveMail(true));
$("mOff").addEventListener("click", async () => {
  if (!confirm("לנתק את ההתראות במייל?")) return;
  try {
    await api("settings", { method: "PUT", body: JSON.stringify({ mail: null }) });
    await loadMail();
  } catch (ex) {
    $("mErr").textContent = ex.message;
  }
});

$("cfSave").addEventListener("click", async () => {
  $("cfErr").textContent = "";
  $("cfSave").disabled = true;
  try {
    await api("settings", { method: "PUT", body: JSON.stringify({ cfToken: $("cfToken").value }) });
    $("cfToken").value = "";
    toast("המפתח נשמר");
    await loadUsage();
  } catch (ex) {
    $("cfErr").textContent = ex.message;
  } finally {
    $("cfSave").disabled = false;
  }
});
$("uTokenChange").addEventListener("click", () => {
  $("uTokenOn").classList.add("hidden");
  $("uTokenForm").classList.remove("hidden");
});
$("uTokenRemove").addEventListener("click", async () => {
  if (!confirm("לנתק את נתוני השימוש? אפשר לחבר שוב בכל רגע.")) return;
  await api("settings", { method: "PUT", body: JSON.stringify({ cfToken: "" }) }).catch((ex) => alert(ex.message));
  loadUsage();
});
document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));

async function refreshAll() {
  api("usage").then(showUsageBanner).catch(() => {}); // warn on any tab if close to a free limit
  await Promise.all([loadVideos(), loadCodes()]);
}

// ---------------- views log
let views = [];
async function loadViews() {
  try {
    const res = await api("views");
    views = res.views;
    if (res.disabled) {
      $("viewsBody").innerHTML =
        '<tr><td colspan="10" class="error">רשימת הצפיות לא מופעלת: חסר מסד D1 בהגדרות (ראה README, שלב 3).</td></tr>';
      return;
    }
    renderViews();
  } catch (ex) {
    $("viewsBody").innerHTML = `<tr><td colspan="10" class="error">${esc(ex.message)}</td></tr>`;
  }
}

function dur(sec) {
  sec = Math.round(sec || 0);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}
function device(ua = "") {
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android"
    : /Windows/.test(ua) ? "Windows" : /Mac OS X|Macintosh/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "?";
  const br = /Edg\//.test(ua) ? "Edge" : /SamsungBrowser/.test(ua) ? "Samsung" : /Firefox|FxiOS/.test(ua) ? "Firefox"
    : /Chrome|CriOS/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "";
  return br ? `${os} · ${br}` : os;
}
// share of the film really played in this visit (skipping/dragging doesn't count)
function pct(v) {
  return v.duration ? Math.min(100, ((v.watched || 0) / v.duration) * 100) : null;
}
const pctText = (p) => (p > 0 && p < 1 ? "פחות מ-1%" : Math.round(p) + "%");
function filteredViews() {
  const q = $("vfText").value.trim().toLowerCase();
  const vid = $("vfVideo").value;
  return views.filter(
    (v) => (!vid || v.video === vid) && (!q || (v.name || "").toLowerCase().includes(q) || v.code.toLowerCase().includes(q))
  );
}

function renderViews() {
  const rows = filteredViews();
  const people = new Set(rows.map((v) => v.code)).size;
  const total = rows.reduce((s, v) => s + (v.watched || 0), 0);
  $("vStats").innerHTML =
    `<div><b>${rows.length}</b><span>צפיות</span></div>` +
    `<div><b>${people}</b><span>צופים שונים</span></div>` +
    `<div><b>${dur(total)}</b><span>סה"כ זמן צפייה</span></div>`;
  if (!rows.length) {
    $("viewsBody").innerHTML = '<tr><td colspan="10" class="muted">אין צפיות עדיין</td></tr>';
    updateViewSelection();
    return;
  }
  $("viewsBody").innerHTML = rows
    .map((v) => {
      const p = pct(v);
      const place = [v.city, v.country].filter(Boolean).join(", ") || "—";
      return `<tr>
        <td>${esc(v.name)}</td>
        <td class="code">${esc(v.code)}</td>
        <td>${previewLink(v.video)}</td>
        <td>${fmt(v.started_at)}</td>
        <td>${fmt(v.last_seen)}</td>
        <td>${dur(v.watched)}</td>
        <td title="הנקודה הרחוקה שנוגנה: ${dur(v.max_pos)}">${p === null ? dur(v.watched) : `<span class="bar"><i style="width:${Math.max(p, p > 0 ? 2 : 0)}%"></i></span> ${pctText(p)}`}</td>
        <td title="${esc(v.ua)}">${esc(device(v.ua))}</td>
        <td title="IP: ${esc(v.ip || "")}">${esc(place)}</td>
        <td class="sel"><input type="checkbox" class="vSel" value="${esc(v.id)}" ${selectedViews.has(v.id) ? "checked" : ""}></td>
      </tr>`;
    })
    .join("");
  updateViewSelection();
}

// Selecting viewing-log rows and deleting only those.
function updateViewSelection() {
  const shown = [...document.querySelectorAll("#viewsBody .vSel")];
  const n = selectedViews.size;
  $("vDelSel").disabled = n === 0;
  $("vDelSel").textContent = n ? `מחק את הנבחרות (${n})` : "מחק את הנבחרות";
  $("vAll").checked = shown.length > 0 && shown.every((c) => c.checked);
}
$("viewsBody").addEventListener("change", (e) => {
  const c = e.target.closest(".vSel");
  if (!c) return;
  c.checked ? selectedViews.add(c.value) : selectedViews.delete(c.value);
  updateViewSelection();
});
$("vAll").addEventListener("change", (e) => {
  document.querySelectorAll("#viewsBody .vSel").forEach((c) => {
    c.checked = e.target.checked;
    e.target.checked ? selectedViews.add(c.value) : selectedViews.delete(c.value);
  });
  updateViewSelection();
});
$("vDelSel").addEventListener("click", async () => {
  const ids = [...selectedViews];
  if (!ids.length) return;
  if (!confirm(`למחוק ${ids.length} צפיות מהרשימה?\nהמחיקה לא ניתנת לביטול. קוד שכל הצפיות שלו נמחקו יחזור למצב "לא נצפה", ובצפייה הבאה שלו יישלח מייל.`)) return;
  try {
    const r = await api("views/delete", { method: "POST", body: JSON.stringify({ ids }) });
    selectedViews.clear();
    toast(`נמחקו ${r.deleted} צפיות`);
    await loadViews();
  } catch (ex) {
    toast(ex.message);
  }
});
$("vfText").addEventListener("input", renderViews);
$("vfVideo").addEventListener("change", renderViews);
$("vRefresh").addEventListener("click", loadViews);
$("vCsv").addEventListener("click", () => {
  const head = ["צופה", "קוד", "סרטון", "התחלה", "פעילות אחרונה", "זמן צפייה (דקות)", "נצפה (%)", "הגיע עד (דקות)", "מכשיר", "עיר", "מדינה", "IP"];
  const lines = filteredViews().map((v) => [
    v.name, v.code, v.video, fmt(v.started_at), fmt(v.last_seen), ((v.watched || 0) / 60).toFixed(1),
    pct(v) === null ? "" : pct(v).toFixed(1), ((v.max_pos || 0) / 60).toFixed(1), device(v.ua), v.city || "", v.country || "", v.ip || "",
  ]);
  const csv = [head, ...lines].map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" }));
  a.download = "views-" + new Date().toISOString().slice(0, 10) + ".csv";
  a.click();
  URL.revokeObjectURL(a.href);
});

// ---------------- codes
let coverage = {}; // "code|video" -> % of the film watched
async function loadCodes() {
  try {
    const [c, cov] = await Promise.all([api("codes"), api("coverage").catch(() => ({ coverage: [] }))]);
    codes = c.codes;
    coverage = {};
    for (const x of cov.coverage) coverage[x.code + "|" + x.video] = x.pct;
    renderCodes();
  } catch (ex) {
    $("codesBody").innerHTML = `<tr><td colspan="9" class="error">${esc(ex.message)}</td></tr>`;
  }
}
function watchedCell(c) {
  const p = coverage[c.code + "|" + c.video];
  if (p === undefined) return '<span class="muted">—</span>';
  return p >= 95 ? `<span class="badge ok">${p}% ✓</span>` : `${p}%`;
}

function status(c) {
  if (c.revoked) return '<span class="badge bad">בוטל</span>';
  if (Date.now() > Date.parse(c.expires)) return '<span class="badge warn">פג תוקף</span>';
  return '<span class="badge ok">פעיל</span>';
}

function renderCodes() {
  const q = $("filter").value.trim().toLowerCase();
  const rows = codes.filter((c) => !q || c.name.toLowerCase().includes(q) || c.code.toLowerCase().includes(q));
  if (!rows.length) {
    $("codesBody").innerHTML = '<tr><td colspan="9" class="muted">אין קודים עדיין</td></tr>';
    return;
  }
  $("codesBody").innerHTML = rows
    .map(
      (c) => `<tr data-code="${esc(c.code)}">
      <td>${esc(c.name)}</td>
      <td class="code">${esc(c.code)}</td>
      <td>${previewLink(c.video)}</td>
      <td>${fmt(c.expires)}</td>
      <td>${status(c)}</td>
      <td>${c.devicesUsed}/${c.maxDevices || "∞"}</td>
      <td title="כניסה אחרונה: ${esc(fmt(c.lastUsed))}">${c.uses}</td>
      <td>${watchedCell(c)}</td>
      <td class="actions">
        <button class="ghost small" data-act="copy">העתק הודעה</button>
        <button class="ghost small" data-act="views">צפיות</button>
        <button class="ghost small" data-act="extend">שנה תוקף</button>
        <button class="ghost small" data-act="rename">שנה שם</button>
        <button class="ghost small" data-act="reset" title="מאפשר לצופה להיכנס ממכשיר חדש">אפס מכשירים</button>
        <button class="danger small" data-act="${c.revoked ? "restore" : "revoke"}">${c.revoked ? "שחזר" : "בטל"}</button>
        <button class="danger small" data-act="delete">מחק</button>
      </td>
    </tr>`
    )
    .join("");
}

$("filter").addEventListener("input", renderCodes);

$("codesBody").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const code = btn.closest("tr").dataset.code;
  const c = codes.find((x) => x.code === code);
  try {
    switch (btn.dataset.act) {
      case "copy": {
        const v = videos.find((x) => x.name === c.video) || {};
        const msg = [
          `שלום ${c.name},`,
          ``,
          `שם הסרט: ${v.title || c.video}`,
          ...(v.duration ? [`אורך: ${fmtLength(v.duration)}`] : []),
          `זמין לצפייה עד: ${fmtUntil(c.expires)}`,
          ...(v.description ? [``, v.description] : []),
          ``,
          `לצפייה: ${location.origin}/${v.pub ? "f/" + v.pub : ""}`,
          `קוד הצפייה האישי שלך: ${c.code}`,
          ``,
          `הקוד והקישור אישיים ומיועדים לצפייה פרטית בלבד.`,
        ].join("\n");
        await navigator.clipboard.writeText(msg);
        toast("ההודעה הועתקה");
        return;
      }
      case "views":
        $("vfText").value = c.code;
        $("vfVideo").value = "";
        showTab("views");
        return;
      case "extend": {
        const cur = toLocalInput(new Date(c.expires)).replace("T", " ");
        const v = prompt("תאריך ושעת תפוגה חדשים (YYYY-MM-DD HH:MM):", cur);
        if (!v) return;
        const d = new Date(v.trim().replace(" ", "T"));
        if (isNaN(d)) return alert("תאריך לא תקין");
        await api("codes/" + code, { method: "PATCH", body: JSON.stringify({ expires: d.toISOString() }) });
        break;
      }
      case "rename": {
        const n = prompt("שם הצופה (יופיע בסימן המים, ברשימת הצפיות ובמיילים):", c.name);
        if (n === null || !n.trim()) return;
        await api("codes/" + code, { method: "PATCH", body: JSON.stringify({ name: n.trim() }) });
        break;
      }
      case "reset":
        if (!confirm("לאפס את המכשירים של " + c.name + "? הצופה יצטרך להזין את הקוד מחדש.")) return;
        await api("codes/" + code, { method: "PATCH", body: JSON.stringify({ resetDevices: true }) });
        break;
      case "revoke":
        if (!confirm("לבטל את הקוד של " + c.name + "? הצפייה תיחסם מיד.")) return;
        await api("codes/" + code, { method: "PATCH", body: JSON.stringify({ revoked: true }) });
        break;
      case "restore":
        await api("codes/" + code, { method: "PATCH", body: JSON.stringify({ revoked: false }) });
        break;
      case "delete":
        if (!confirm("למחוק לצמיתות את הקוד של " + c.name + "?")) return;
        await api("codes/" + code, { method: "DELETE" });
        break;
    }
    await loadCodes();
  } catch (ex) {
    alert(ex.message);
  }
});

$("createForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("createErr").textContent = "";
  const names = $("names").value.split("\n").map((s) => s.trim()).filter(Boolean);
  try {
    const res = await api("codes", {
      method: "POST",
      body: JSON.stringify({
        names,
        video: $("video").value,
        expires: new Date($("expires").value).toISOString(),
        maxDevices: $("maxDevices").value,
      }),
    });
    $("names").value = "";
    toast(res.codes.length === 1 ? "נוצר קוד: " + res.codes[0].code : `נוצרו ${res.codes.length} קודים`);
    await loadCodes();
  } catch (ex) {
    $("createErr").textContent = ex.message;
  }
});

// ---------------- videos
async function loadVideos() {
  try {
    videos = (await api("videos")).videos;
  } catch (ex) {
    $("videosBody").innerHTML = `<tr><td colspan="5" class="error">${esc(ex.message)}</td></tr>`;
    return;
  }
  const sel = $("video");
  const prev = sel.value;
  sel.innerHTML = videos.length
    ? videos.map((v) => `<option value="${esc(v.name)}">${esc(adminTitle(v))}${v.ready ? "" : " (לא מוכן)"}</option>`).join("")
    : '<option value="">— קודם יש להעלות סרטון —</option>';
  if (prev) sel.value = prev;
  const vf = $("vfVideo"), vprev = vf.value;
  vf.innerHTML = '<option value="">כל הסרטונים</option>' + videos.map((v) => `<option value="${esc(v.name)}">${esc(adminTitle(v))}</option>`).join("");
  vf.value = vprev;
  if (codes.length) renderCodes(); // show film titles instead of file names

  $("videosBody").innerHTML = videos.length
    ? videos
        .map(
          (v) => `<tr data-video="${esc(v.name)}">
        <td>${previewLink(v.name)}${v.title && v.title !== v.name ? `<div class="muted small" dir="ltr" style="text-align:right">${esc(v.name)}</div>` : ""}</td>
        <td>${fmtLength(v.duration) || "—"}</td>
        <td>${v.ready ? '<span class="badge ok">מוכן לצפייה</span>' : '<span class="badge warn">חסרים קבצים</span>'}</td>
        <td>${fmt(v.uploaded)}</td>
        <td class="actions"><button class="small" data-act="title">✎ עריכה: שם, תקציר, פוסטר</button>${v.pub ? '<button class="ghost small" data-act="link">העתק קישור לסרט</button>' : ""}${v.ready ? `<a class="btn small ghost-link" href="/watch?preview=${encodeURIComponent(v.name)}" target="_blank" rel="noopener">▶ צפייה</a>` : ""}<button class="danger small" data-act="del">מחק סרטון</button></td>
      </tr>`
        )
        .join("")
    : '<tr><td colspan="5" class="muted">עדיין לא הועלו סרטונים</td></tr>';
}

$("videosBody").addEventListener("click", async (e) => {
  const lbtn = e.target.closest("button[data-act=link]");
  if (lbtn) {
    const v = videos.find((x) => x.name === lbtn.closest("tr").dataset.video);
    await navigator.clipboard.writeText(`${location.origin}/f/${v.pub}`);
    return toast("הקישור לדף הסרט הועתק (הצפייה עצמה דורשת קוד)");
  }
  const tbtn = e.target.closest("button[data-act=title]");
  if (tbtn) return openFilmEditor(tbtn.closest("tr").dataset.video);
  const btn = e.target.closest("button[data-act=del]");
  if (!btn) return;
  const name = btn.closest("tr").dataset.video;
  if (!confirm(`למחוק את הסרטון "${name}" מהאתר? (הקודים יישארו אבל לא יוכלו לנגן)`)) return;
  try {
    await api("videos/" + encodeURIComponent(name), { method: "DELETE" });
    await loadVideos();
  } catch (ex) {
    alert(ex.message);
  }
});

// ---------------- film details (title, synopsis, poster)
let fdVideo = null, fdRemovePoster = false;
function openFilmEditor(name) {
  const v = videos.find((x) => x.name === name) || { name };
  fdVideo = name; fdRemovePoster = false;
  $("fdName").textContent = name;
  $("fdTitle").value = v.title || name;
  $("fdDesc").value = v.description || "";
  $("fdLabel").value = v.label || "";
  $("fdFile").value = "";
  $("fdErr").textContent = "";
  showPosterPreview(v.poster);
  $("filmDlg").showModal();
}
function showPosterPreview(src) {
  $("fdPoster").classList.toggle("hidden", !src);
  if (src) $("fdPoster").src = src;
  $("fdRemove").classList.toggle("hidden", !src);
}
$("fdFile").addEventListener("change", () => {
  const f = $("fdFile").files[0];
  if (f) { fdRemovePoster = false; showPosterPreview(URL.createObjectURL(f)); }
});
$("fdRemove").addEventListener("click", () => { fdRemovePoster = true; $("fdFile").value = ""; showPosterPreview(null); });
$("fdCancel").addEventListener("click", () => $("filmDlg").close());
// shrink big images in the browser before uploading (max 1400px, JPEG)
async function shrinkImage(file, max) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  return new Promise((res) => c.toBlob(res, "image/jpeg", 0.86));
}
$("filmForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("fdErr").textContent = "";
  $("fdSave").disabled = true;
  const base = "videos/" + encodeURIComponent(fdVideo);
  try {
    await api(base, { method: "PATCH", body: JSON.stringify({ title: $("fdTitle").value, label: $("fdLabel").value, description: $("fdDesc").value }) });
    const f = $("fdFile").files[0];
    if (f) {
      $("fdErr").textContent = "מעלה את הפוסטר…";
      const blob = await shrinkImage(f, 1400);
      await api(base + "/poster", { method: "PUT", body: blob, headers: { "Content-Type": "image/jpeg" } });
      const small = await shrinkImage(f, 630); // for the WhatsApp / link preview card
      await api(base + "/poster?size=og", { method: "PUT", body: small, headers: { "Content-Type": "image/jpeg" } });
    } else if (fdRemovePoster) {
      await api(base + "/poster", { method: "DELETE" });
    }
    $("fdErr").textContent = "";
    $("filmDlg").close();
    await loadVideos();
    toast("פרטי הסרט נשמרו");
  } catch (ex) {
    $("fdErr").textContent = ex.message;
  } finally {
    $("fdSave").disabled = false;
  }
});

$("folder").addEventListener("change", () => {
  const files = [...$("folder").files];
  if (!$("vname").value && files[0]?.webkitRelativePath) {
    const dir = files[0].webkitRelativePath.split("/")[0];
    $("vname").value = dir.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  }
});

$("uploadBtn").addEventListener("click", async () => {
  $("uploadErr").textContent = "";
  $("progText").textContent = "בודק את הקבצים…";
  const name = $("vname").value.trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(name)) {
    $("progText").textContent = "";
    $("uploadErr").textContent = "שם הסרטון באתר: אותיות אנגליות קטנות, ספרות, מקף או קו תחתון בלבד (למשל my-movie)";
    return;
  }
  const fail = (msg) => {
    $("uploadErr").textContent = msg;
    $("uploadErr").scrollIntoView({ block: "center", behavior: "smooth" });
  };
  const picked = [...$("folder").files];
  if (!picked.length) {
    return fail('לא נבחרה תיקייה. לוחצים "Choose Files", בוחרים את התיקייה, ובחלון שהדפדפן מציג מאשרים "העלאה" (Upload).');
  }
  // Use exactly one converted-video folder (the one holding index.m3u8), even if a parent folder was picked.
  const dirOf = (f) => (f.webkitRelativePath || f.name).split("/").slice(0, -1).join("/");
  const dirs = [...new Set(picked.filter((f) => f.name === "index.m3u8").map(dirOf))];
  if (!dirs.length) return fail("לא נמצא index.m3u8 בתיקייה שנבחרה. בוחרים את התיקייה שנוצרה בהמרה (בדרך כלל out\\video).");
  if (dirs.length > 1) return fail("בתיקייה שנבחרה יש כמה סרטונים (" + dirs.join(", ") + "). בוחרים את התיקייה של סרטון אחד.");
  const inDir = picked.filter((f) => dirOf(f) === dirs[0]);
  const segs = inDir.filter((f) => f.name.endsWith(".ts"));
  const playlist = inDir.find((f) => f.name === "index.m3u8");
  const key = inDir.find((f) => f.name === "enc.key");
  if (!key || !segs.length) return fail("בתיקייה " + dirs[0] + " חסרים קבצים (enc.key או קבצי .ts). ייתכן שההמרה לא הסתיימה.");
  $("progText").textContent = `נמצאו ${segs.length + 2} קבצים בתיקייה ${dirs[0]}, מתחיל העלאה…`;
  if (videos.some((v) => v.name === name) && !confirm(`סרטון בשם "${name}" כבר קיים. להחליף אותו?`)) return;

  const order = [...segs, key, playlist]; // playlist last => video becomes "ready" only when complete
  const total = order.reduce((s, f) => s + f.size, 0);
  let done = 0, doneFiles = 0;
  const bar = $("prog").firstElementChild;
  $("prog").classList.remove("hidden");
  $("uploadBtn").disabled = true;
  const update = () => {
    bar.style.width = ((done / total) * 100).toFixed(1) + "%";
    $("progText").textContent = `${doneFiles}/${order.length} קבצים · ${(done / 1e9).toFixed(2)} / ${(total / 1e9).toFixed(2)} GB`;
  };
  update();

  async function put(f) {
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await fetch(`/api/admin/upload/${name}/${encodeURIComponent(f.name)}`, { method: "PUT", body: f });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || "HTTP " + r.status);
        done += f.size;
        doneFiles++;
        update();
        return;
      } catch (ex) {
        if (attempt >= 4) throw new Error(`נכשלה העלאת ${f.name}: ${ex.message}`);
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
  }

  try {
    const queue = segs.slice();
    const workers = Array.from({ length: 4 }, async () => {
      while (queue.length) await put(queue.shift());
    });
    await Promise.all(workers);
    await put(key);
    await put(playlist);
    toast("ההעלאה הושלמה");
    $("progText").textContent += " ✓ הושלם";
    await loadVideos();
  } catch (ex) {
    $("uploadErr").textContent = ex.message + " — אפשר ללחוץ שוב על העלאה כדי לנסות מחדש.";
  } finally {
    $("uploadBtn").disabled = false;
  }
});

// ---------------- init
// Expiry picker: quick buttons + separate date and time fields, with a plain-language summary.
function syncExpires() {
  const date = $("expDate").value, time = $("expTime").value || "23:59";
  const d = date ? new Date(`${date}T${time}`) : null;
  if (!d || isNaN(d)) {
    $("expires").value = "";
    $("expSummary").textContent = "בחר תאריך";
    return;
  }
  $("expires").value = toLocalInput(d);
  const day = d.toLocaleDateString("he-IL", { weekday: "long", day: "2-digit", month: "2-digit", year: "numeric" });
  $("expSummary").textContent = `הקוד יהיה בתוקף עד ${day}, בשעה ${time}` + (d < new Date() ? " (התאריך כבר עבר!)" : "");
}
function setExpires(d) {
  const [date, time] = toLocalInput(d).split("T");
  $("expDate").value = date;
  $("expTime").value = time.slice(0, 5);
  syncExpires();
}
const daysFromNow = (n) => { const d = new Date(Date.now() + n * 86400e3); d.setHours(23, 59, 0, 0); return d; };
$("expQuick").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-days]");
  if (b) setExpires(daysFromNow(Number(b.dataset.days)));
});
["input", "change"].forEach((ev) => { $("expDate").addEventListener(ev, syncExpires); $("expTime").addEventListener(ev, syncExpires); });
setExpires(daysFromNow(7)); // default: a week from today, until the end of that day
fetch("/api/admin/codes").then((r) => (r.ok ? showApp() : showLogin()));

// Phone layout: each table row is shown as a card, so every cell is labelled with its column title.
function labelCells(tbody) {
  const heads = [...tbody.closest("table").querySelectorAll("thead th")].map((th) => th.textContent.trim());
  for (const tr of tbody.rows) [...tr.cells].forEach((td, i) => { if (td.colSpan === 1) td.dataset.label = heads[i] || ""; });
}
document.querySelectorAll(".table-wrap tbody").forEach((tb) => {
  labelCells(tb);
  new MutationObserver(() => labelCells(tb)).observe(tb, { childList: true });
});

// Lets the admin page be installed as an app on the phone / computer.
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/admin-sw.js", { scope: "/admin" }).catch(() => {});
