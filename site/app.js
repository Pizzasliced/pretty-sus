"use strict";
/* ==========================================================================
   Pretty Sus — "Click with confidence."  Handcrafted by Rakesh Kommanagunta.
   One page: link scanner on top, live speed, and a shelf of six more tools.
   ========================================================================== */

const API_URL = "https://uv2q30k2sb.execute-api.us-east-2.amazonaws.com/website-status-checker";
const SPEED_EVERY_MS = 2 * 60 * 1000;

/* ---------------- helpers ---------------- */
const $ = (id) => document.getElementById(id);
const esc = (t) => String(t ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmt = (n) => Number(n).toLocaleString();
const clamp = (n, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, n));
const pending = (msg) => `<div class="pending"><span class="spinner"></span>${esc(msg)}</div>`;
const chip = (level, text) => `<span class="chip ${level}">${esc(text)}</span>`;
const line = (level, html) => `<div class="verdict-line"><span class="d ${level}"></span><span>${html}</span></div>`;
const flagList = (items) => `<ul class="flags">${items.map((f) => `<li><span class="d ${f.level}"></span><span>${f.html ?? esc(f.text)}</span></li>`).join("")}</ul>`;
const fmtDate = (d) => d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
const fmtTime = (ts) => new Date(ts).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const COLOR = { good: "#3f7a4f", warn: "#c98a1e", bad: "#b8321f", info: "#2c3f9e" };

async function getJson(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeout || 15000);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function ageText(days) {
  if (days < 1) return "less than a day";
  if (days < 60) return days + (days === 1 ? " day" : " days");
  const months = Math.floor(days / 30.44);
  if (months < 24) return months + " months";
  return Math.floor(days / 365.25) + " years";
}

function timeAgo(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return Math.floor(s / 86400) + "d ago";
}

const store = {
  get(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage blocked */ } },
};

/* ---------------- score ring ---------------- */
function ring(el, pct, color, center) {
  const R = 50, C = 2 * Math.PI * R;
  if (!el._ring) {
    el.innerHTML = `<svg viewBox="0 0 120 120" aria-hidden="true"><circle class="ring-track" cx="60" cy="60" r="${R}" stroke-width="10"/>
      <circle class="ring-val" cx="60" cy="60" r="${R}" stroke-width="10" style="stroke-dasharray:0 ${C}"/></svg><div class="ring-center"></div>`;
    el._ring = { val: el.querySelector(".ring-val"), center: el.querySelector(".ring-center") };
  }
  el._ring.val.setAttribute("stroke", color);
  el._ring.val.style.opacity = pct > 0 ? 1 : 0;
  requestAnimationFrame(() => { el._ring.val.style.strokeDasharray = `${(C * clamp(pct)) / 100} ${C}`; });
  el._ring.center.textContent = center;
}

/* ---------------- tooltip ---------------- */
const tip = $("tooltip");
function showTip(rect, html) {
  tip.innerHTML = html;
  tip.style.left = rect.left + rect.width / 2 + "px";
  tip.style.top = rect.top - 6 + "px";
  tip.classList.add("show");
}
const hideTip = () => tip.classList.remove("show");

/* ---------------- history (this device only) ---------------- */
const HKEY = "cyberscope.history";
let history = store.get(HKEY, []);
function addHistory(level, action, target, result) {
  history.unshift({ level, action, target, result, at: Date.now() });
  history = history.slice(0, 40);
  store.set(HKEY, history);
  renderHistory();
}
function renderHistory() {
  const list = $("historyList");
  list.innerHTML = history.length
    ? history.slice(0, 8).map((h) => `<li><span class="d ${h.level}"></span><span class="t-main">${esc(h.action)} <b>${esc(h.target)}</b>${h.result ? " · " + esc(h.result) : ""}</span><span class="t-time">${timeAgo(h.at)}</span></li>`).join("")
    : `<li class="empty">Nothing yet. Your checks will show up here, and only here.</li>`;
}
$("clearHistory").addEventListener("click", () => { history = []; store.set(HKEY, history); store.set(SPEED_LOG, []); speedLog = []; renderHistory(); renderSparks(); });

/* ---------------- backend (our own checker) ---------------- */
const backend = { upgraded: null, features: {} };
async function api(params) {
  const res = await fetch(API_URL + "?" + new URLSearchParams(params), { cache: "no-store" });
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (res.status === 429) return { error: "You're checking very quickly. Please wait a minute and try again." };
  return data || { error: "The checker sent an unexpected reply. Please try again." };
}
const backendReady = api({ action: "ping" }).then((d) => {
  backend.upgraded = d.action === "ping";
  backend.features = d.features || {};
}).catch(() => { backend.upgraded = null; });

function lockedHtml() {
  return `<div class="locked">This check is being switched on and will be available soon.</div>`;
}

/* ---------------- domain helpers ---------------- */
const TWO_PART_ENDINGS = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "ltd.uk", "plc.uk", "net.uk",
  "com.au", "net.au", "org.au", "edu.au", "gov.au", "co.nz", "org.nz", "net.nz",
  "co.jp", "or.jp", "ne.jp", "co.in", "net.in", "org.in", "com.br", "net.br",
  "com.mx", "com.cn", "com.hk", "com.sg", "com.tr", "co.za", "co.kr", "com.tw",
  "com.ar", "co.il", "com.my", "com.ph", "com.pk", "com.ng", "co.id",
]);
const isIp = (host) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":") || host.startsWith("[");
function registeredName(host) {
  const parts = host.toLowerCase().replace(/\.$/, "").split(".");
  const take = TWO_PART_ENDINGS.has(parts.slice(-2).join(".")) && parts.length > 2 ? 3 : 2;
  return parts.slice(-take).join(".");
}
const findEntity = (data, role) => (data.entities || []).find((e) => (e.roles || []).includes(role)) || null;
function vcard(entity, key) {
  const field = (entity?.vcardArray?.[1] || []).find((f) => f[0] === key);
  const value = field ? field[3] : "";
  return (Array.isArray(value) ? value.join(" ") : String(value || "")).trim();
}
function ownerName(data) {
  const e = findEntity(data, "registrant");
  if (!e) return "";
  const name = vcard(e, "org") || vcard(e, "fn");
  return /redact|privacy|private|withheld|not disclosed|protected|proxy/i.test(name) ? "" : name;
}
async function lookupDomain(domain) {
  const data = await getJson("https://rdap.org/domain/" + encodeURIComponent(domain));
  const registrar = vcard(findEntity(data, "registrar"), "fn");
  let owner = ownerName(data);
  if (!owner) {
    const link = (data.links || []).find((l) => l.rel === "related" && /rdap/i.test((l.type || "") + l.href));
    if (link) { try { owner = ownerName(await getJson(link.href)); } catch { /* registrar didn't answer */ } }
  }
  const reg = (data.events || []).find((e) => e.eventAction === "registration");
  const created = reg ? new Date(reg.eventDate) : null;
  return { domain, registrar, owner, created: created && !isNaN(created) ? created : null };
}

/* ---------------- DNS + email spoofing ---------------- */
const DNS_TYPE = { A: 1, CNAME: 5, MX: 15, TXT: 16, AAAA: 28 };
async function dns(name, type) {
  const data = await getJson(`https://dns.google/resolve?name=${encodeURIComponent(name)}&type=${type}`);
  return (data.Answer || []).filter((a) => a.type === DNS_TYPE[type]).map((a) =>
    type === "TXT" ? a.data.replace(/"\s+"/g, "").replace(/^"|"$/g, "") : a.data);
}
const DKIM_SELECTORS = ["google", "selector1", "selector2", "default", "k1", "k2", "s1", "s2", "dkim", "mail", "smtp", "mandrill", "zoho", "protonmail", "fm1", "everlytickey1", "mxvault", "sig1"];
async function emailSecurity(domain) {
  const [txt, dmarcTxt, mx, dkimHits] = await Promise.all([
    dns(domain, "TXT").catch(() => []),
    dns("_dmarc." + domain, "TXT").catch(() => []),
    dns(domain, "MX").catch(() => []),
    Promise.all(DKIM_SELECTORS.map((sel) => dns(`${sel}._domainkey.${domain}`, "TXT").then((r) => (r.some((t) => /p=|v=DKIM1/i.test(t)) ? sel : null)).catch(() => null))),
  ]);
  const spf = txt.find((t) => /^v=spf1/i.test(t)) || null;
  const dmarc = dmarcTxt.find((t) => /^v=DMARC1/i.test(t)) || null;
  const dkim = dkimHits.filter(Boolean);
  const policy = dmarc ? ((dmarc.match(/;\s*p=(\w+)/i) || [])[1] || "none").toLowerCase() : null;
  const spfAll = spf ? ((spf.match(/([-~?+])all\b/) || [])[1] || null) : null;
  let points = 0;
  const spfInfo = !spf ? { level: "bad", text: "Missing. Anyone can send email pretending to be this domain." }
    : spfAll === "-" ? (points += 2, { level: "good", text: "Strict: unlisted mail servers are rejected." })
    : spfAll === "~" ? (points += 2, { level: "good", text: "Unlisted mail servers are marked suspicious." })
    : spfAll === "+" ? { level: "bad", text: "Lets any server send as this domain. A serious mistake." }
    : (points += 1, { level: "warn", text: "Doesn't say what to do with unlisted servers." });
  const dmarcInfo = !dmarc ? { level: "bad", text: "Missing. Email providers get no instructions about fakes." }
    : policy === "reject" ? (points += 3, { level: "good", text: "Fake emails are blocked outright." })
    : policy === "quarantine" ? (points += 2, { level: "good", text: "Fake emails are sent to spam." })
    : (points += 1, { level: "warn", text: "Fake emails are only reported, not stopped." });
  const dkimInfo = dkim.length ? (points += 1, { level: "good", text: "Real emails carry a digital signature." })
    : { level: "warn", text: "No signature found under common names. Not conclusive." };
  const grade = points >= 6 ? "A" : points === 5 ? "B" : points === 4 ? "C" : points >= 2 ? "D" : "F";
  const level = grade <= "B" ? "good" : grade === "C" ? "warn" : "bad";
  return { domain, spf, dmarc, dkim, mx, spfInfo, dmarcInfo, dkimInfo, grade, level };
}
function emailCardHtml(r) {
  const rec = (title, info, raw) => `<div><b><span class="d ${info.level}"></span>${title}</b><p>${esc(info.text)}</p>${raw ? `<div class="raw">${esc(raw.length > 140 ? raw.slice(0, 140) + "…" : raw)}</div>` : ""}</div>`;
  const mx = r.mx.length ? r.mx.slice(0, 3).map((m) => esc((m.split(" ")[1] || m).replace(/\.$/, ""))).join("<br>")
    : `<span style="color:var(--bad)">None. This domain doesn't receive email, so be wary of messages "from" it.</span>`;
  return `<div class="email-grid">
      <div><div class="grade">${r.grade}</div><div class="small muted" style="text-align:center">grade</div></div>
      ${rec("Allowed senders (SPF)", r.spfInfo, r.spf)}
      ${rec("Digital signature (DKIM)", r.dkimInfo, null)}
      ${rec("The rulebook (DMARC)", r.dmarcInfo, r.dmarc)}
      <div><b>Mail servers</b><p class="mono" style="font-size:12px">${mx}</p></div>
    </div>
    ${line(r.level, r.grade <= "B" ? `<b>Well protected.</b> Fake emails claiming to be from ${esc(r.domain)} will usually be caught.`
      : r.grade === "C" ? `<b>Partly protected.</b> Some fake emails from ${esc(r.domain)} could slip through.`
      : `<b>Easy to fake.</b> Scammers could send emails that look like they're from ${esc(r.domain)}. Check the sender carefully.`)}`;
}

/* ---------------- address red flags ---------------- */
const BRANDS = ["paypal", "apple", "icloud", "microsoft", "office365", "outlook", "google", "gmail", "amazon", "netflix",
  "facebook", "instagram", "whatsapp", "linkedin", "twitter", "chase", "wellsfargo", "bankofamerica", "citibank", "hsbc",
  "barclays", "coinbase", "binance", "metamask", "fedex", "usps", "dropbox", "docusign", "adobe", "steam", "roblox",
  "spotify", "tiktok", "yahoo", "walmart", "ebay", "costco", "venmo", "cashapp", "zelle", "openai"];
const RISKY_TLDS = new Set(["xyz", "top", "click", "zip", "mov", "tk", "ml", "ga", "cf", "gq", "buzz", "rest", "cam", "icu", "sbs", "cfd", "lol", "quest", "support", "monster", "work", "live", "shop", "online", "site"]);
const SHORTENERS = new Set(["bit.ly", "tinyurl.com", "t.co", "goo.gl", "ow.ly", "is.gd", "buff.ly", "rebrand.ly", "cutt.ly", "shorturl.at", "tiny.cc", "rb.gy", "t.ly", "s.id", "lnkd.in"]);
const URGENT_WORDS = /(login|log-in|signin|sign-in|verify|verification|secure|account|update|wallet|banking|password|confirm|unlock|suspend|recover)/i;
function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}
const deconfuse = (s, one) => s.replace(/rn/g, "m").replace(/vv/g, "w").replace(/0/g, "o").replace(/1/g, one)
  .replace(/3/g, "e").replace(/4/g, "a").replace(/5/g, "s").replace(/7/g, "t").replace(/\$/g, "s").replace(/[-_.]/g, "");
function analyseAddress(u, raw) {
  const flags = [];
  let penalty = 0, reason = null, worst = 0;
  const host = u.hostname.toLowerCase();
  const add = (level, text, p, short) => { flags.push({ level, text }); penalty += p; if (short && p > worst) { reason = short; worst = p; } };
  if (u.protocol === "http:") add("warn", "Not encrypted (http://). Anything typed on this site can be read by others on the network.", 15, "it isn't encrypted");
  if (u.username || u.password || /^[^/]*\/\/[^/]*@/.test(raw)) add("bad", "Contains an @ sign. The real website is whatever comes after the @, which is a classic trick.", 25, "it hides its real address");
  if (isIp(host)) add("bad", "Uses a raw number address instead of a name. Real companies almost never do this.", 25, "it uses a raw number address");
  if (!isIp(host)) {
    const reg = registeredName(host);
    const regLabel = reg.split(".")[0];
    const tld = host.split(".").pop();
    if (host.includes("xn--")) add("bad", "Uses look-alike foreign letters that can imitate a real brand name.", 25, "it uses look-alike letters");
    let brandHit = false;
    for (const brand of BRANDS) {
      if (regLabel === brand) { brandHit = true; break; }
      const Brand = brand[0].toUpperCase() + brand.slice(1);
      const whole = host.replace(/\.[^.]+$/, "");
      const plain = whole.replace(/[-_.]/g, "");
      const tricky = [deconfuse(whole, "l"), deconfuse(whole, "i")].some((s) => s.includes(brand)) && !plain.includes(brand);
      const close = brand.length >= 5 && editDistance(regLabel, brand) === 1;
      if (tricky || close) { add("bad", `Looks like it's imitating ${Brand} with swapped letters, but it isn't ${Brand}'s real website.`, 40, `it pretends to be ${Brand}`); brandHit = true; break; }
      if (brand.length >= 5 && plain.includes(brand)) { add("warn", `Mentions "${Brand}" but the real address is ${reg}, not ${Brand}'s own site.`, 25, `it borrows the name ${Brand}`); brandHit = true; break; }
    }
    if (SHORTENERS.has(reg) || SHORTENERS.has(host)) add("info", "This is a short link, so the real destination is hidden. See where it goes under “Online”.", 0);
    if (RISKY_TLDS.has(tld)) add("warn", `Ends in .${tld}, a cheap ending that scam sites use a lot.`, 10, `it uses a .${tld} ending`);
    if (host.split(".").length - reg.split(".").length >= 3) add("warn", "Has an unusually long chain of names in front, often used to hide the real site.", 10);
    if (!brandHit && URGENT_WORDS.test(host + u.pathname)) add("warn", "Uses words like “login”, “verify” or “secure”, which are common in scam links.", 5);
  }
  if (u.port && !["80", "443"].includes(u.port)) add("warn", `Uses an unusual port (${u.port}).`, 5);
  if (raw.length > 120) add("warn", "Very long address, which can hide where it really goes.", 5);
  return { flags, penalty, reason };
}

/* ---------------- IP helpers ---------------- */
const HOSTING = /(hosting|cloud|datacenter|data center|vpn|proxy|m247|digitalocean|amazon|aws|google llc|microsoft|azure|ovh|hetzner|linode|akamai|leaseweb|choopa|vultr|datacamp|cdn77|packethub|tzulo|mullvad|nord|express|surfshark|proton|private internet|oracle|alibaba|tencent|contabo|scaleway|cloudflare|fastly)/i;
const PRIVATE_IP = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.|::1$|fe80:|fc|fd)/i;
const place = (d) => [d.city, d.region, d.country].filter(Boolean).join(", ");
const ipRows = (d) => `<div class="rows">
  <div class="row"><span class="k2">Location</span><span class="v2">${esc(d.flag?.emoji || "")} ${esc(place(d))}</span></div>
  <div class="row"><span class="k2">Provider</span><span class="v2">${esc(d.connection?.isp || "—")}</span></div>
  <div class="row"><span class="k2">Network</span><span class="v2">${d.connection?.asn ? "AS" + esc(d.connection.asn) : "—"}</span></div></div>`;
async function abuseReport(ip) {
  await backendReady;
  if (!backend.upgraded) return null;
  const d = await api({ action: "ip", ip });
  if (d.configured === false || d.error) return null;
  const level = d.score >= 50 ? "bad" : d.score >= 10 ? "warn" : "good";
  return { level, score: d.score || 0, d };
}

/* ==========================================================================
   LINK SCAN
   ========================================================================== */
const ROWS = [
  ["status", "Online"], ["age", "Domain age"], ["owner", "Owner"], ["reputation", "Blacklists"],
  ["cert", "Padlock"], ["headers", "Security headers"], ["email", "Email spoofing"], ["server", "Hosted in"], ["flags", "Address red flags"],
];
const SCORED = ["status", "age", "reputation", "flags", "cert", "headers", "email", "server"];

function renderRows(state) {
  $("checks").innerHTML = ROWS.map(([key, label]) => `
    <li data-row="${key}">
      <button class="check-row" type="button" aria-expanded="false"><span class="d ${state}"></span><span class="lbl">${label}</span><span class="val">${state === "wait" ? "checking…" : "—"}</span><span class="chev">▸</span></button>
      <div class="check-detail">${state === "wait" ? "Checking…" : "Paste a link above to run this check."}</div>
    </li>`).join("");
}
function setRow(key, level, value, detail) {
  const li = $("checks").querySelector(`[data-row="${key}"]`);
  if (!li) return;
  li.querySelector(".d").className = "d " + level;
  li.querySelector(".val").textContent = value;
  li.querySelector(".val").title = value;
  li.querySelector(".check-detail").innerHTML = detail;
}
$("checks").addEventListener("click", (e) => {
  const btn = e.target.closest(".check-row");
  if (!btn) return;
  const li = btn.parentElement;
  li.classList.toggle("open");
  btn.setAttribute("aria-expanded", li.classList.contains("open"));
});

function parseInput(raw) {
  let v = String(raw || "").trim();
  const email = v.match(/^[^\s@/]+@([a-z0-9.-]+\.[a-z]{2,})$/i);
  if (email) return { url: "https://" + email[1].toLowerCase(), fromEmail: v };
  if (v && !/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = "https://" + v;
  return { url: v, fromEmail: null };
}

let scanId = 0;
async function scanLink(raw) {
  const { url, fromEmail } = parseInput(raw);
  let u;
  try { u = new URL(url); } catch { u = null; }
  if (!u || !/^https?:$/.test(u.protocol) || (!u.hostname.includes(".") && !isIp(u.hostname))) {
    $("verdictTitle").className = "vt";
    $("verdictTitle").textContent = "Hmm, that doesn't look like a link.";
    $("verdictNote").textContent = "Try something like example.com or a full address like https://example.com/page. Email addresses work too.";
    return;
  }

  const id = ++scanId;
  const live = () => id === scanId;
  const host = u.hostname.toLowerCase();
  const domain = isIp(host) ? null : registeredName(host);
  const shown = fromEmail ? domain : host;
  $("linkUrl").value = fromEmail || url;
  $("linkBtn").disabled = true;
  $("verdictLabel").textContent = "VERDICT · " + shown.toUpperCase();
  $("verdictTitle").className = "vt";
  $("verdictTitle").textContent = "Checking…";
  $("verdictNote").textContent = fromEmail ? `Looking into the sender's domain, ${domain}. Running every check at once.` : "Running every check at once. This takes a few seconds.";
  $("scoreBasis").textContent = "";
  renderRows("wait");
  ring($("scoreRing"), 0, COLOR.info, "…");
  document.querySelector(".results").scrollIntoView({ behavior: "smooth", block: "start" });

  const signals = {};
  const set = (name, penalty, extra = {}) => { if (!live()) return; signals[name] = { penalty, ...extra }; renderScore(); };

  function renderScore() {
    const done = SCORED.filter((c) => signals[c]);
    const used = done.filter((c) => !signals[c].skipped);
    let score = 100 - used.reduce((s, c) => s + signals[c].penalty, 0);
    used.forEach((c) => { if (signals[c].cap != null) score = Math.min(score, signals[c].cap); });
    score = clamp(Math.round(score));
    const finished = done.length === SCORED.length;
    const level = score >= 80 ? "good" : score >= 50 ? "warn" : "bad";
    ring($("scoreRing"), score, COLOR[level], finished ? String(score) : "…");
    if (!finished) return;
    const weight = (c) => signals[c].penalty + (signals[c].cap != null ? 100 - signals[c].cap : 0);
    const reasons = used.filter((c) => signals[c].reason && weight(c) > 0).sort((a, b) => weight(b) - weight(a)).map((c) => signals[c].reason);
    const why = reasons.length ? reasons.slice(0, 3).join(", ").replace(/, ([^,]*)$/, " and $1") : "";
    const t = $("verdictTitle"), n = $("verdictNote");
    t.className = "vt " + level;
    if (level === "good") { t.textContent = "Good news, this one checks out."; n.textContent = "Nothing worrying turned up. Enjoy, and keep checking anything unexpected."; }
    else if (level === "warn") { t.textContent = "A few things to watch out for."; n.textContent = (why ? `Be careful: ${why}. ` : "") + "Tap the checks for details before you trust it."; }
    else { t.textContent = "Walk away from this one."; n.textContent = (why ? `It looks unsafe: ${why}. ` : "") + "Checking first was the right call."; }
    $("scoreBasis").textContent = `Safety score ${score}/100 · based on ${used.length} checks · ${fmtTime(Date.now())}`;
    $("linkBtn").disabled = false;
    addHistory(level, fromEmail ? "Checked sender" : "Scanned", shown, `${score}/100`);
  }

  // 1) address red flags (instant)
  const addr = analyseAddress(u, url);
  const flagLevel = addr.flags.some((f) => f.level === "bad") ? "bad" : addr.flags.some((f) => f.level === "warn") ? "warn" : "good";
  const nFlags = addr.flags.filter((f) => f.level !== "info").length;
  setRow("flags", flagLevel, nFlags ? `${nFlags} found` : "None", addr.flags.length ? flagList(addr.flags) : "Nothing suspicious in the address itself.");
  set("flags", addr.penalty, { reason: addr.reason });

  // 2) online status
  api({ url }).then((d) => {
    if (!live()) return;
    if (d.error && d.online === undefined) { setRow("status", "info", "Unknown", esc(d.error)); return set("status", 0, { skipped: true }); }
    const code = d.status_code;
    const level = code == null ? "bad" : code < 400 || [401, 403, 405, 429].includes(code) ? "good" : "warn";
    const label = code == null ? "Offline" : code >= 500 ? "Errors" : "Online";
    let finalHost = "", offsite = false;
    const finalUrl = d.final_url || d.redirect_location;
    if (finalUrl) { try { finalHost = new URL(finalUrl, url).hostname; } catch { /* ignore */ } offsite = finalHost && domain && registeredName(finalHost) !== domain; }
    const detail = [
      code == null ? (d.error ? esc(d.error) : "The site didn't respond.") + " Scam sites are often taken down quickly."
        : [401, 403, 405, 429].includes(code) ? `It answered but blocks automated checkers (code ${code}). That's normal for big sites.`
        : `It answered with code ${code} in ${d.response_time_ms} ms.`,
      finalHost ? `It sends you on to <b>${esc(finalHost)}</b>${offsite ? " — a <b>different website</b>. Make sure you trust where it ends up." : "."}` : "",
    ].filter(Boolean).join("<br>");
    setRow("status", offsite ? "warn" : level, offsite ? "Redirects" : label, detail);
    set("status", code == null ? 10 : offsite ? 5 : 0, { reason: code == null ? "the site is offline" : offsite ? "it redirects to another site" : null });
  }).catch(() => { if (live()) { setRow("status", "info", "Unknown", "Couldn't reach our checker. Check your internet connection."); set("status", 0, { skipped: true }); } });

  // 3) domain age & owner
  if (!domain) {
    setRow("age", "info", "n/a", "Number addresses have no registration records.");
    setRow("owner", "info", "n/a", "Number addresses have no registration records.");
    set("age", 0, { skipped: true });
  } else {
    lookupDomain(domain).then((info) => {
      if (!live()) return;
      let level = "info", value = "Unknown", detail = "The registration date isn't published for this domain.", p = 0, reason = null;
      if (info.created) {
        const days = Math.floor((Date.now() - info.created) / 86400000);
        value = ageText(days);
        if (days < 30) { level = "bad"; p = 40; reason = `it was created only ${ageText(days)} ago`; detail = `Registered on ${fmtDate(info.created)}, only <b>${ageText(days)}</b> ago. Scam sites are often this new.`; }
        else if (days < 365) { level = "warn"; p = days < 180 ? 20 : 10; reason = "it's less than a year old"; detail = `Registered on ${fmtDate(info.created)}. Under a year old, so double-check who sent it.`; }
        else { level = "good"; detail = `Registered on ${fmtDate(info.created)}. It's been around for ${ageText(days)}.`; }
      }
      setRow("age", level, value, detail);
      setRow("owner", "info", info.owner || "Hidden", (info.owner ? `Registered to <b>${esc(info.owner)}</b>.` : "The owner's name is hidden for privacy. Most sites do this, so it's not a warning sign on its own.") + (info.registrar ? `<br>Bought through ${esc(info.registrar)}.` : ""));
      set("age", p, { skipped: !info.created, reason });
    }).catch(() => {
      if (!live()) return;
      setRow("age", "warn", "No record", `No registration records found for ${esc(domain)}. It may not exist, or its ending doesn't publish records.`);
      setRow("owner", "info", "Unknown", "No public records found.");
      set("age", 0, { skipped: true });
    });
  }

  // 4) email spoofing
  if (!domain) { setRow("email", "info", "n/a", "Doesn't apply to number addresses."); set("email", 0, { skipped: true }); }
  else {
    emailSecurity(domain).then((r) => {
      if (!live()) return;
      setRow("email", r.level, "Grade " + r.grade, `${r.level === "good" ? "Hard" : "Possible"} for scammers to send fake emails as ${esc(domain)}.` + flagList([
        { level: r.spfInfo.level, html: `<b>Allowed senders:</b> ${esc(r.spfInfo.text)}` },
        { level: r.dkimInfo.level, html: `<b>Signature:</b> ${esc(r.dkimInfo.text)}` },
        { level: r.dmarcInfo.level, html: `<b>Rulebook:</b> ${esc(r.dmarcInfo.text)}` }]));
      set("email", r.grade === "F" ? 5 : 0);
    }).catch(() => { if (live()) { setRow("email", "info", "Unknown", "Couldn't read the email records."); set("email", 0, { skipped: true }); } });
  }

  // 5) where it's hosted
  (async () => {
    let ip = isIp(host) ? host.replace(/^\[|\]$/g, "") : null;
    if (!ip) ip = (await dns(host, "A").catch(() => [])).find((x) => /^\d{1,3}(\.\d{1,3}){3}$/.test(x)) || null;
    if (!live()) return;
    if (!ip) { setRow("server", "warn", "Nowhere", "This name doesn't point to any server. It may be fake or already taken down."); return set("server", 0, { skipped: true }); }
    const [geo, ab] = await Promise.all([getJson("https://ipwho.is/" + encodeURIComponent(ip)).catch(() => null), abuseReport(ip).catch(() => null)]);
    if (!live()) return;
    const where = geo?.success ? [geo.city, geo.country_code].filter(Boolean).join(", ") : "Unknown";
    let detail = geo?.success ? `Server <span class="mono">${esc(ip)}</span> in ${esc(place(geo))}, run by ${esc(geo.connection?.isp || "an unknown provider")}.` : `Server <span class="mono">${esc(ip)}</span>.`;
    if (ab) detail += `<br>${ab.level === "bad" ? "<b>This server is often reported for attacks or spam.</b>" : ab.level === "warn" ? "This server has some abuse reports." : "No significant abuse reports."} (${ab.score}% abuse confidence)`;
    setRow("server", ab?.level === "bad" ? "bad" : ab?.level === "warn" ? "warn" : "good", where, detail);
    set("server", ab?.level === "bad" ? 25 : ab?.level === "warn" ? 10 : 0, { skipped: !geo?.success && !ab, reason: ab?.level === "bad" ? "its server is known for abuse" : null });
  })().catch(() => { if (live()) { setRow("server", "info", "Unknown", "Couldn't look up the server."); set("server", 0, { skipped: true }); } });

  // 6) checks that run on our own checker: blacklists, padlock, headers
  await backendReady;
  if (!live()) return;
  const backendCheck = (action, row, signal, render) => {
    if (!backend.upgraded) { setRow(row, "info", "Soon", lockedHtml()); return set(signal, 0, { skipped: true }); }
    api({ action, url }).then((d) => {
      if (!live()) return;
      if (d.configured === false) { setRow(row, "info", "Soon", lockedHtml()); return set(signal, 0, { skipped: true }); }
      if (d.error) { setRow(row, "info", "Unknown", esc(d.error)); return set(signal, 0, { skipped: true }); }
      render(d);
    }).catch(() => { if (live()) { setRow(row, "info", "Unknown", "Check failed. Try again."); set(signal, 0, { skipped: true }); } });
  };

  backendCheck("reputation", "reputation", "reputation", (d) => {
    const vt = d.virustotal || {}, gsb = d.safebrowsing || {};
    const items = [];
    let penalty = 0, cap = null, value = "Clean", level = "good", reason = null;
    if (gsb.configured && !gsb.error) {
      if (gsb.matches?.length) { cap = 10; value = "Flagged"; level = "bad"; reason = "Google lists it as dangerous"; items.push({ level: "bad", html: `<b>Google Safe Browsing</b> flags it as ${esc(gsb.matches.join(", ").toLowerCase().replace(/_/g, " "))}. <span class="small muted">Advisory provided by Google.</span>` }); }
      else items.push({ level: "good", html: "<b>Google Safe Browsing:</b> not on Google's danger list." });
    }
    if (vt.configured && !vt.error) {
      if (!vt.found) items.push({ level: "info", html: "<b>VirusTotal</b> hasn't seen it before. Unknown isn't the same as safe." });
      else {
        const s = vt.stats || {};
        const total = (s.malicious || 0) + (s.suspicious || 0) + (s.harmless || 0) + (s.undetected || 0);
        const lvl = s.malicious >= 3 ? "bad" : s.malicious > 0 || s.suspicious > 0 ? "warn" : "good";
        if (s.malicious >= 3) { cap = Math.min(cap ?? 100, 15); value = "Flagged"; level = "bad"; reason = reason || "security vendors flag it"; }
        else if (lvl === "warn") { penalty += (s.malicious || 0) * 15 + (s.suspicious || 0) * 5; if (level === "good") { value = "Some flags"; level = "warn"; } }
        items.push({ level: lvl, html: `<b>VirusTotal:</b> ${s.malicious || 0} of ${total} security vendors flagged it. ${vt.link ? `<a href="${esc(vt.link)}" target="_blank" rel="noopener">See details</a>` : ""}` });
      }
    }
    if (!items.length) { setRow("reputation", "info", "Soon", lockedHtml()); return set("reputation", 0, { skipped: true }); }
    setRow("reputation", level, value, flagList(items));
    set("reputation", penalty, { cap, reason });
  });

  if (u.protocol !== "https:") { setRow("cert", "warn", "None", "This link doesn't use a padlocked (https) connection."); set("cert", 0, { skipped: true }); }
  else backendCheck("cert", "cert", "cert", (d) => {
    let p = 0, level = "good", value = "Valid", reason = null;
    const notes = [];
    if (!d.valid) { p = 30; level = "bad"; value = "Invalid"; reason = "its padlock is broken"; notes.push("Browsers will show a warning: " + esc(d.reason || "the certificate isn't valid.")); }
    else notes.push(`Valid padlock from ${esc(d.issuer || "a trusted issuer")}, good until ${d.not_after ? fmtDate(new Date(d.not_after)) : "—"}.`);
    if (d.valid && d.age_days != null && d.age_days < 7) { p += 10; level = "warn"; value = "Brand new"; notes.push(`Issued only ${ageText(d.age_days)} ago. Fresh padlocks are common on new scam sites.`); }
    setRow("cert", level, value, notes.join("<br>"));
    set("cert", p, { reason });
  });

  backendCheck("headers", "headers", "headers", (d) => {
    const level = "AB".includes(d.grade?.[0]) ? "good" : d.grade === "C" ? "warn" : "bad";
    const total = (d.present?.length || 0) + (d.missing?.length || 0);
    setRow("headers", level === "bad" ? "warn" : level, `Grade ${d.grade}`,
      `${d.present?.length || 0} of ${total} standard protections are switched on. These show how carefully the site is built. Missing ones don't mean it's a scam.` +
      flagList([...(d.missing || []).map((h) => ({ level: "warn", html: `<b>${esc(h.name)}</b> missing: ${esc(h.why)}` })), ...(d.leaks || []).map((t) => ({ level: "info", text: t }))]));
    set("headers", d.grade === "F" ? 5 : 0);
  });
}

$("linkForm").addEventListener("submit", (e) => { e.preventDefault(); if ($("linkUrl").value.trim()) scanLink($("linkUrl").value); });
document.querySelectorAll("[data-try]").forEach((b) => b.addEventListener("click", () => scanLink(b.dataset.try)));

/* ==========================================================================
   SHELF: open one tool at a time, right on this page
   ========================================================================== */
const opened = new Set();
function openTool(name, scroll = true) {
  document.querySelectorAll(".panel").forEach((p) => { p.hidden = p.dataset.panel !== name; });
  document.querySelectorAll(".book").forEach((b) => b.classList.toggle("active", b.dataset.tool === name));
  const panel = document.querySelector(`.panel[data-panel="${name}"]`);
  if (!panel) return;
  if (!opened.has(name)) {
    opened.add(name);
    if (name === "ip") loadMyIp();
  }
  if (name === "threats") kevReady.then(() => { renderKevList(); renderKevChart(); });
  if (name === "speed") renderSparks();
  if (scroll) panel.scrollIntoView({ behavior: "smooth", block: "start" });
}
function closeTools() {
  document.querySelectorAll(".panel").forEach((p) => { p.hidden = true; });
  document.querySelectorAll(".book").forEach((b) => b.classList.remove("active"));
}
document.querySelectorAll(".book").forEach((b) => b.addEventListener("click", () => {
  b.classList.contains("active") ? closeTools() : openTool(b.dataset.tool);
}));
document.querySelectorAll(".panel .close").forEach((b) => b.addEventListener("click", () => { closeTools(); document.querySelector(".landing-row").scrollIntoView({ behavior: "smooth", block: "center" }); }));
document.querySelectorAll("[data-open]").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); openTool(a.dataset.open); }));

/* ---------------- Email Check ---------------- */
function cleanDomain(raw) {
  let v = String(raw || "").trim().toLowerCase();
  if (v.includes("@")) v = v.split("@").pop();
  try { if (/^[a-z]+:\/\//.test(v)) v = new URL(v).hostname; } catch { /* keep */ }
  return v.replace(/\/.*$/, "").replace(/^www\./, "").replace(/\.$/, "");
}
async function checkEmail(raw) {
  const host = cleanDomain(raw);
  const out = $("emailResults");
  if (!host || !host.includes(".")) { out.innerHTML = line("bad", "Enter a domain like <b>company.com</b> or an email address."); return; }
  const domain = registeredName(host);
  $("emailDomain").value = domain;
  out.innerHTML = pending("Reading " + domain + "'s email records…");
  try {
    const r = await emailSecurity(domain);
    out.innerHTML = emailCardHtml(r);
    addHistory(r.level, "Email check", domain, "Grade " + r.grade);
  } catch { out.innerHTML = line("bad", "Couldn't read the email records right now. Try again in a moment."); }
}
$("emailForm").addEventListener("submit", (e) => { e.preventDefault(); checkEmail($("emailDomain").value); });

/* ---------------- IP Lookup ---------------- */
// Your own connection: shown on the landing page card and in the IP Lookup panel.
const shortName = (s) => String(s || "").replace(/,?\s+(LLC|L\.L\.C\.|Inc\.?|Ltd\.?|Limited|Corporation|Corp\.?|Co\.)$/i, "");
let myIpLoading = null;
function loadMyIp() {
  if (myIpLoading) return myIpLoading;
  myIpLoading = getJson("https://ipwho.is/").then((d) => {
    if (!d.success) throw new Error();
    const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const hosting = HOSTING.test((d.connection?.isp || "") + " " + (d.connection?.org || ""));
    const tzMismatch = d.timezone?.id && browserTz && d.timezone.id.split("/")[0] !== browserTz.split("/")[0];
    const vpn = hosting
      ? line("info", `<b>VPN or proxy likely on.</b> Websites see ${esc(shortName(d.connection?.isp))}'s location, not yours.`)
      : tzMismatch ? line("warn", "<b>Possible VPN.</b> Your time zone doesn't match where your address appears to be.")
      : line("good", "<b>No VPN detected.</b> Sites can see your city and provider.");
    // landing card
    $("heroFlag").textContent = d.flag?.emoji || "🌐";
    $("heroPlace").textContent = [d.city, d.region].filter(Boolean).join(", ") || d.country || "Somewhere on Earth";
    $("heroIp").textContent = d.ip;
    $("heroIsp").textContent = shortName(d.connection?.isp) || "—";
    $("heroAsn").textContent = d.connection?.asn ? "AS" + d.connection.asn : "—";
    $("heroVpn").outerHTML = `<div id="heroVpn">${vpn}</div>`;
    // IP Lookup panel
    $("myIp").textContent = d.ip;
    if (d.ip.includes(":")) $("myIp").style.fontSize = "16px";
    $("myIpDetails").innerHTML = ipRows(d) + vpn;
  }).catch(() => {
    myIpLoading = null;
    $("heroPlace").textContent = "Couldn't look you up";
    $("heroVpn").innerHTML = `<span class="d info"></span><span>Your connection details aren't available right now.</span>`;
    $("myIpDetails").innerHTML = `<p class="note">Couldn't look up your connection right now.</p>`;
  });
  return myIpLoading;
}
async function lookupIp(raw) {
  const ip = String(raw || "").trim().replace(/^\[|\]$/g, "");
  const out = $("ipResults");
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && !/^[0-9a-f:]+$/i.test(ip)) { out.innerHTML = line("bad", "That doesn't look like an IP address (example: 8.8.8.8)."); return; }
  if (PRIVATE_IP.test(ip)) { out.innerHTML = line("info", "<b>Private address.</b> It only exists inside a home or office network, so there's nothing public to look up."); return; }
  out.innerHTML = pending("Looking up " + ip + "…");
  const [geo, ab] = await Promise.all([getJson("https://ipwho.is/" + encodeURIComponent(ip)).catch(() => null), abuseReport(ip).catch(() => null)]);
  const hosting = geo?.success && HOSTING.test((geo.connection?.isp || "") + " " + (geo.connection?.org || ""));
  out.innerHTML = `<div class="mid mono" style="font-size:18px">${esc(ip)} ${geo?.success ? chip(hosting ? "info" : "good", hosting ? "Data center / cloud" : "Home or business") : ""}</div>
    ${geo?.success ? ipRows(geo) : `<p class="note">No location info found.</p>`}
    ${ab ? line(ab.level, ab.level === "bad" ? `<b>Known troublemaker.</b> ${ab.score}% abuse confidence from ${fmt(ab.d.total_reports || 0)} reports.` : ab.level === "warn" ? `<b>Some reports.</b> ${ab.score}% abuse confidence. Treat with caution.` : `<b>Clean.</b> Few or no abuse reports.`) : ""}`;
  addHistory(ab?.level || "info", "IP lookup", ip, geo?.success ? place(geo) : "");
}
$("ipForm").addEventListener("submit", (e) => { e.preventDefault(); lookupIp($("ipInput").value); });

/* ---------------- File Check ---------------- */
async function hashFile(file) {
  const out = $("hashResults");
  if (!window.crypto?.subtle) { out.innerHTML = line("info", "File checks need a secure (https) page."); return; }
  if (file.size > 500 * 1024 * 1024) { out.innerHTML = line("warn", "That file is over 500 MB, which is too big to fingerprint in a browser."); return; }
  out.innerHTML = pending("Fingerprinting " + file.name + " on your device…");
  const sha256 = toHex(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
  $("hashInput").value = sha256;
  lookupHash(sha256, file.name);
}
async function lookupHash(raw, fileName = null) {
  const hash = String(raw || "").trim().toLowerCase();
  const out = $("hashResults");
  if (!/^([a-f0-9]{32}|[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash)) { out.innerHTML = line("bad", "That isn't a valid fingerprint (MD5, SHA-1 or SHA-256)."); return; }
  const label = fileName || hash.slice(0, 12) + "…";
  const head = `<div class="k">${esc(fileName || "FINGERPRINT")}</div>`;
  out.innerHTML = head + pending("Asking VirusTotal…");
  await backendReady;
  if (!backend.upgraded) { out.innerHTML = head + lockedHtml(); return; }
  try {
    const d = await api({ action: "hash", hash });
    if (d.configured === false) { out.innerHTML = head + lockedHtml(); return; }
    if (d.error) { out.innerHTML = head + `<p class="note">${esc(d.error)}</p>`; return; }
    if (!d.found) {
      out.innerHTML = head + line("info", "<b>Never seen before.</b> VirusTotal has no record of this file. That isn't proof it's safe, so be careful with files from strangers.");
      addHistory("info", "File check", label, "Unknown to VirusTotal");
      return;
    }
    const s = d.stats || {};
    const total = (s.malicious || 0) + (s.suspicious || 0) + (s.harmless || 0) + (s.undetected || 0);
    const level = s.malicious >= 3 ? "bad" : s.malicious > 0 || s.suspicious > 0 ? "warn" : "good";
    out.innerHTML = head + `<div class="big">${s.malicious || 0}<small> of ${total} security engines flagged it</small></div>
      <div class="rows">${d.threat_label ? `<div class="row"><span class="k2">Threat</span><span class="v2">${esc(d.threat_label)}</span></div>` : ""}
        <div class="row"><span class="k2">Known as</span><span class="v2">${esc(d.name || "—")}</span></div>
        <div class="row"><span class="k2">Type</span><span class="v2">${esc(d.type || "—")}</span></div></div>
      ${line(level, level === "bad" ? "<b>Don't open this file.</b> It's known malware." : level === "warn" ? "<b>Suspicious.</b> A few engines flagged it. Be careful." : "<b>Clean.</b> No engine flagged it.")}
      ${d.link ? `<p class="note"><a href="${esc(d.link)}" target="_blank" rel="noopener">Full VirusTotal report →</a></p>` : ""}`;
    addHistory(level, "File check", label, `${s.malicious || 0}/${total} flagged`);
  } catch { out.innerHTML = head + `<p class="note">Check failed. Try again.</p>`; }
}
$("hashForm").addEventListener("submit", (e) => { e.preventDefault(); lookupHash($("hashInput").value); });
$("fileInput").addEventListener("change", (e) => { if (e.target.files[0]) hashFile(e.target.files[0]); });
const dz = $("dropZone");
["dragenter", "dragover"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("over"); }));
["dragleave", "drop"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove("over"); }));
dz.addEventListener("drop", (e) => { if (e.dataTransfer.files[0]) hashFile(e.dataTransfer.files[0]); });

/* ---------------- Password Check ---------------- */
const COMMON = new Set(["123456", "password", "123456789", "12345678", "12345", "qwerty", "qwerty123", "1q2w3e4r", "111111", "abc123",
  "password1", "1234567", "123123", "admin", "letmein", "welcome", "monkey", "dragon", "iloveyou", "football", "baseball",
  "sunshine", "princess", "000000", "654321", "superman", "trustno1", "passw0rd", "starwars", "whatever", "shadow", "master",
  "michael", "jessica", "charlie", "hello", "freedom", "qazwsx", "zaq12wsx", "login", "password123", "admin123", "welcome1"]);
const SEQS = ["abcdefghijklmnopqrstuvwxyz", "0123456789", "qwertyuiop", "asdfghjkl", "zxcvbnm"];
function analysePassword(pw) {
  const tips = [];
  let pool = 0;
  if (/[a-z]/.test(pw)) pool += 26; else tips.push("Add lowercase letters");
  if (/[A-Z]/.test(pw)) pool += 26; else tips.push("Add uppercase letters");
  if (/\d/.test(pw)) pool += 10; else tips.push("Add numbers");
  if (/[^A-Za-z0-9]/.test(pw)) pool += 33; else tips.push("Add a symbol like ! or #");
  let bits = pw.length * Math.log2(Math.max(pool, 1));
  const lower = pw.toLowerCase();
  if (COMMON.has(lower) || COMMON.has(lower.replace(/[!1.]+$/, ""))) { bits = Math.min(bits, 8); tips.unshift("This is one of the most common passwords, so it's guessed instantly"); }
  if (/(.)\1{2,}/.test(pw)) { bits -= 10; tips.push("Avoid repeating the same character (aaa, 111)"); }
  for (const s of SEQS) for (let i = 0; i + 4 <= s.length; i++) {
    const chunk = s.slice(i, i + 4);
    if (lower.includes(chunk) || lower.includes([...chunk].reverse().join(""))) { bits -= 12; tips.push(`Avoid runs like "${chunk}"`); break; }
  }
  if (/(19|20)\d\d/.test(pw)) { bits -= 6; tips.push("Avoid years, they're easy to guess"); }
  if (pw.length < 12) tips.unshift("Use at least 12 characters. Length matters most");
  bits = Math.max(0, bits);
  const score = bits < 28 ? 0 : bits < 36 ? 1 : bits < 60 ? 2 : bits < 80 ? 3 : 4;
  return { score, tips: [...new Set(tips)].slice(0, 3), crack: crackText(Math.pow(2, bits) / 2 / 1e10) };
}
function crackText(s) {
  if (s < 1) return "instantly";
  for (const [name, size] of [["seconds", 60], ["minutes", 60], ["hours", 24], ["days", 365], ["years", 100], ["centuries", Infinity]]) {
    if (s < size) return Math.round(s) + " " + name;
    s /= size;
  }
  return "forever";
}
let pwToken = 0, pwTimer = null;
$("pwInput").addEventListener("input", () => {
  const pw = $("pwInput").value;
  const segs = $("pwMeter").querySelectorAll("i");
  const token = ++pwToken;
  clearTimeout(pwTimer);
  if (!pw) {
    segs.forEach((s) => { s.style.background = ""; });
    $("pwLabel").textContent = "Start typing…"; $("pwCrack").textContent = ""; $("pwTips").innerHTML = "";
    $("pwBreach").innerHTML = `<p class="note">We compare it against 900 million+ passwords from real data breaches.</p>`;
    return;
  }
  const a = analysePassword(pw);
  const level = a.score <= 1 ? "bad" : a.score === 2 ? "warn" : "good";
  segs.forEach((s, i) => { s.style.background = i <= a.score ? COLOR[level] : ""; });
  $("pwLabel").innerHTML = `<b>${["Very weak", "Weak", "Fair", "Strong", "Very strong"][a.score]}</b>`;
  $("pwCrack").textContent = "Cracked in: " + a.crack;
  $("pwTips").innerHTML = a.tips.length ? a.tips.map((t) => `<li><span class="d info"></span><span>${esc(t)}</span></li>`).join("")
    : `<li><span class="d good"></span><span>Nice, long and varied. Use it on one site only.</span></li>`;
  if (!window.crypto?.subtle) { $("pwBreach").innerHTML = line("info", "The leak check needs a secure (https) page."); return; }
  $("pwBreach").innerHTML = pending("Checking data breaches…");
  pwTimer = setTimeout(async () => {
    try {
      const hash = toHex(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(pw))).toUpperCase();
      const res = await fetch("https://api.pwnedpasswords.com/range/" + hash.slice(0, 5), { headers: { "Add-Padding": "true" } });
      const text = await res.text();
      if (token !== pwToken) return;
      const hit = text.split("\n").find((l) => l.startsWith(hash.slice(5) + ":"));
      const count = hit ? parseInt(hit.split(":")[1], 10) : 0;
      $("pwBreach").innerHTML = count > 0
        ? `<div class="big" style="color:var(--bad)">${fmt(count)}<small> times</small></div>${line("bad", "<b>Leaked.</b> It's in real data breaches, and attackers try these first. Don't use it anywhere.")}`
        : `<div class="big">0<small> times</small></div>${line("good", "<b>Not found</b> in any known breach. Still, use it on one site only.")}`;
    } catch { if (token === pwToken) $("pwBreach").innerHTML = `<p class="note">Couldn't reach the breach database.</p>`; }
  }, 500);
});
$("pwToggle").addEventListener("click", () => {
  const i = $("pwInput");
  i.type = i.type === "password" ? "text" : "password";
  $("pwToggle").textContent = i.type === "password" ? "Show" : "Hide";
});

/* ---------------- Threat Feed ---------------- */
let kev = null;
const kevReady = getJson("https://raw.githubusercontent.com/cisagov/kev-data/develop/known_exploited_vulnerabilities.json", { timeout: 30000 })
  .then((data) => {
    const vulns = (data.vulnerabilities || []).slice().sort((a, b) => b.dateAdded.localeCompare(a.dateAdded));
    kev = { vulns };
    const last30 = vulns.filter((v) => new Date(v.dateAdded) >= Date.now() - 30 * 86400000).length;
    $("kevTotal").textContent = fmt(vulns.length);
    $("kev30").textContent = "+" + last30;
    $("kevRansom").textContent = fmt(vulns.filter((v) => v.knownRansomwareCampaignUse === "Known").length);
    $("kevUpdated").textContent = data.dateReleased ? fmtDate(new Date(data.dateReleased)) : "—";
    $("threatSpine").textContent = `+${last30} new in the last 30 days`;
  })
  .catch(() => { $("kevList").innerHTML = `<p class="note">Couldn't load the threat feed right now.</p>`; });

const cveHtml = (v) => `<div class="cve"><div class="cve-top"><a class="cve-id" href="https://nvd.nist.gov/vuln/detail/${esc(v.cveID)}" target="_blank" rel="noopener">${esc(v.cveID)}</a>
  ${chip("info", v.vendorProject + " · " + v.product)}${v.knownRansomwareCampaignUse === "Known" ? chip("bad", "Ransomware") : ""}</div>
  <div class="cve-name">${esc(v.vulnerabilityName)}</div><div class="cve-meta">Added ${fmtDate(new Date(v.dateAdded))}</div></div>`;
function renderKevList() {
  if (!kev) return;
  const q = $("kevSearch").value.trim().toLowerCase();
  const list = q ? kev.vulns.filter((v) => `${v.cveID} ${v.vendorProject} ${v.product} ${v.vulnerabilityName}`.toLowerCase().includes(q)).slice(0, 12) : kev.vulns.slice(0, 9);
  $("kevList").innerHTML = list.length ? list.map(cveHtml).join("") : `<p class="note">No matches. Good news if that's a product you use.</p>`;
}
$("kevSearch").addEventListener("input", renderKevList);
function renderKevChart() {
  const el = $("kevChart");
  if (!kev || !el.offsetParent) return;
  const now = new Date();
  const months = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    months.push({ key: d.toISOString().slice(0, 7), label: d.toLocaleDateString(undefined, { month: "short", timeZone: "UTC" }), full: d.toLocaleDateString(undefined, { month: "long", year: "numeric", timeZone: "UTC" }), count: 0 });
  }
  const idx = Object.fromEntries(months.map((m, i) => [m.key, i]));
  kev.vulns.forEach((v) => { const i = idx[v.dateAdded.slice(0, 7)]; if (i != null) months[i].count++; });
  const W = Math.max(el.clientWidth, 280), H = 220, L = 30, B = 24, T = 10;
  const max = Math.max(...months.map((m) => m.count), 1);
  const step = Math.pow(10, Math.floor(Math.log10(max)));
  const top = Math.ceil(max / step) * step || 1;
  const band = (W - L) / months.length, bw = Math.min(28, band * 0.55);
  const y = (v) => T + (H - T - B) * (1 - v / top);
  const barPath = (x, yTop, w, base) => {
    const r = Math.min(4, (base - yTop) / 2, w / 2);
    return base - yTop <= 0 ? "" : `M${x},${base} L${x},${yTop + r} Q${x},${yTop} ${x + r},${yTop} L${x + w - r},${yTop} Q${x + w},${yTop} ${x + w},${yTop + r} L${x + w},${base} Z`;
  };
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Exploited flaws added per month, last 12 months">
    ${[0, top / 2, top].map((t) => `<line class="grid-line" x1="${L}" x2="${W}" y1="${y(t)}" y2="${y(t)}"/><text class="axis" x="${L - 8}" y="${y(t) + 4}" text-anchor="end">${t}</text>`).join("")}
    ${months.map((m, i) => { const x = L + band * i + (band - bw) / 2; return `<path class="bar ${i === 11 ? "latest" : ""}" data-i="${i}" d="${barPath(x, y(m.count), bw, y(0))}"/>
      <text class="axis" x="${x + bw / 2}" y="${H - 6}" text-anchor="middle">${m.label}</text><rect class="hit" data-i="${i}" x="${L + band * i}" y="${T}" width="${band}" height="${H - T - B}"/>`; }).join("")}
  </svg><div class="small muted" style="margin-top:6px"><span class="d" style="display:inline-block;background:var(--copper);margin-right:6px"></span>This month so far</div>`;
  el.querySelectorAll(".hit").forEach((h) => {
    const i = +h.dataset.i, bar = el.querySelector(`.bar[data-i="${i}"]`);
    h.addEventListener("mouseenter", () => { bar?.classList.add("on"); const r = h.getBoundingClientRect(); showTip({ left: r.left, width: r.width, top: bar ? bar.getBoundingClientRect().top : r.bottom }, `${months[i].full}<br><b>${months[i].count}</b> added${i === 11 ? " so far" : ""}`); });
    h.addEventListener("mouseleave", () => { bar?.classList.remove("on"); hideTip(); });
  });
  $("kevTable").innerHTML = `<table class="data"><thead><tr><th>Month</th><th>Added</th></tr></thead><tbody>${months.map((m) => `<tr><td>${m.full}</td><td>${m.count}</td></tr>`).join("")}</tbody></table>`;
}
$("kevTableToggle").addEventListener("click", () => {
  const t = $("kevTable");
  t.hidden = !t.hidden; $("kevChart").hidden = !t.hidden;
  $("kevTableToggle").textContent = t.hidden ? "Show as table" : "Show as chart";
});

/* ---------------- Speed (auto every 2 min) ---------------- */
const CF = "https://speed.cloudflare.com";
const SPEED_LOG = "cyberscope.speedlog";
let speedLog = store.get(SPEED_LOG, []);
let speedRunning = false, nextSpeedAt = 0;

async function measurePing() {
  const samples = [];
  for (let i = 0; i < 9; i++) {
    const t = performance.now();
    await fetch(`${CF}/__down?bytes=0&r=${Math.random()}`, { cache: "no-store" });
    samples.push(performance.now() - t);
  }
  samples.shift();
  const sorted = [...samples].sort((a, b) => a - b);
  let jitter = 0;
  for (let i = 1; i < samples.length; i++) jitter += Math.abs(samples[i] - samples[i - 1]);
  return { ping: sorted[Math.floor(sorted.length / 2)], jitter: jitter / (samples.length - 1) };
}
async function measure(kind, onLive, full = false) {
  const sizes = kind === "down" ? [1e5, 1e6, 5e6, 1e7, 2.5e7] : full ? [1e5, 1e6, 5e6, 1e7] : [1e5, 5e5, 1e6, 3e6];
  const budget = kind === "down" ? 6000 : 4000;
  const byteCap = full ? Infinity : kind === "down" ? 20e6 : 5e6; // auto tests stay light (~25 MB)
  const payload = kind === "up" ? new Uint8Array(sizes[sizes.length - 1]) : null;
  if (payload) for (let i = 0; i < payload.length; i += 65536) crypto.getRandomValues(payload.subarray(i, Math.min(i + 65536, payload.length)));
  let idx = 0, sent = 0;
  const results = [], start = performance.now();
  while (performance.now() - start < budget && results.length < 7 && sent < byteCap) {
    const bytes = Math.min(sizes[idx], Math.max(byteCap - sent, sizes[0]));
    sent += bytes;
    const t0 = performance.now();
    let got = bytes;
    if (kind === "down") {
      const res = await fetch(`${CF}/__down?bytes=${bytes}&r=${Math.random()}`, { cache: "no-store" });
      const reader = res.body.getReader();
      got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        got += value.length;
        const ms = performance.now() - t0;
        if (ms > 250) onLive((got * 8) / (ms * 1000));
      }
    } else {
      await fetch(`${CF}/__up?r=${Math.random()}`, { method: "POST", body: payload.subarray(0, bytes), cache: "no-store" });
    }
    const ms = performance.now() - t0;
    results.push({ bytes, mbps: (got * 8) / (ms * 1000) });
    if (kind === "up") onLive(results[results.length - 1].mbps);
    if (ms < 1200 && idx < sizes.length - 1) idx++;
  }
  const big = results.filter((r) => r.bytes >= 1e6);
  const use = (big.length ? big : results).slice(-3).map((r) => r.mbps).sort((a, b) => b - a);
  return use[0] * 0.5 + use[Math.floor(use.length / 2)] * 0.5;
}
function showSpeed(s) {
  $("chipDown").textContent = s.down.toFixed(0);
  $("chipSub").textContent = `${s.up.toFixed(0)} ↑ · ${Math.round(s.ping)} ms`;
  $("spDownBig").innerHTML = `${s.down.toFixed(0)}<small> Mbps</small>`;
  $("spUp").textContent = s.up.toFixed(0);
  $("spPing").textContent = Math.round(s.ping);
  $("spJitter").textContent = s.jitter.toFixed(0);
  $("speedSpine").textContent = `${s.down.toFixed(0)} Mbps · live every 2 min`;
}
async function runSpeedTest(manual = false) {
  if (speedRunning) return;
  speedRunning = true;
  $("speedLive").classList.add("on");
  $("chipLive").classList.add("on");
  $("speedBtn").disabled = true;
  updateCountdown();
  const phase = (t) => { $("speedPhase").textContent = t; if (!speedLog.length) $("chipSub").textContent = t.replace("…", "").toLowerCase(); };
  try {
    phase("Measuring ping…");
    const { ping, jitter } = await measurePing();
    $("spPing").textContent = Math.round(ping); $("spJitter").textContent = jitter.toFixed(0);
    phase("Testing download…");
    const down = await measure("down", (m) => { $("spDownBig").innerHTML = `${m.toFixed(0)}<small> Mbps</small>`; $("chipDown").textContent = m.toFixed(0); }, manual);
    phase("Testing upload…");
    const up = await measure("up", (m) => { $("spUp").textContent = m.toFixed(0); }, manual);
    const entry = { down, up, ping, jitter, at: Date.now() };
    speedLog.push(entry); speedLog = speedLog.slice(-30); store.set(SPEED_LOG, speedLog);
    showSpeed(entry);
    renderSparks();
    const level = down >= 25 ? "good" : down >= 10 ? "warn" : "bad";
    const words = down >= 100 ? "Fast. Great for 4K streaming, gaming and big downloads." : down >= 25 ? "Good. Fine for HD streaming and video calls." : down >= 10 ? "Okay. It may struggle when several people stream at once." : "Slow. Video calls and streaming may stutter.";
    phase(`Done at ${fmtTime(entry.at)}.`);
    $("speedVerdict").innerHTML = line(level, `<b>${words.split(".")[0]}.</b>${words.slice(words.indexOf(".") + 1)}`);
    if (manual) addHistory(level, "Speed test", `${down.toFixed(0)} ↓ / ${up.toFixed(0)} ↑ Mbps`, `${Math.round(ping)} ms ping`);
  } catch {
    phase("The test couldn't finish. It will try again shortly.");
  } finally {
    speedRunning = false;
    $("speedLive").classList.remove("on");
    $("chipLive").classList.remove("on");
    $("speedBtn").disabled = false;
    nextSpeedAt = $("speedAuto").checked ? Date.now() + SPEED_EVERY_MS : 0;
    updateCountdown();
  }
}
function updateCountdown() {
  const el = $("speedNext");
  if (speedRunning) { el.textContent = "testing now…"; return; }
  if (!$("speedAuto").checked) { el.textContent = "paused"; return; }
  if (document.hidden) { el.textContent = "paused while hidden"; return; }
  const left = Math.max(0, Math.round((nextSpeedAt - Date.now()) / 1000));
  el.textContent = `next ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  if (nextSpeedAt && left === 0) runSpeedTest();
}
function sparkSvg(el, pts, gid) {
  if (pts.length < 2) { el.innerHTML = `<div class="empty">Your speed history builds up as tests run.</div>`; return; }
  const W = 300, H = 100, P = 6;
  const max = Math.max(...pts.map((p) => p.down)) * 1.15 || 1;
  const x = (i) => P + (i * (W - 2 * P)) / (pts.length - 1);
  const y = (v) => H - P - (v / max) * (H - 2 * P);
  const path = pts.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.down).toFixed(1)}`).join(" ");
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Download speed, last ${pts.length} tests">
    <defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2c3f9e" stop-opacity=".22"/><stop offset="1" stop-color="#2c3f9e" stop-opacity="0"/></linearGradient></defs>
    <path d="${path} L${x(pts.length - 1)},${H} L${x(0)},${H} Z" fill="url(#${gid})"/>
    <path class="line" d="${path}" vector-effect="non-scaling-stroke"/>
    ${pts.map((p, i) => `<rect class="hit" data-i="${i}" x="${x(i) - W / pts.length / 2}" y="0" width="${W / pts.length}" height="${H}"/>`).join("")}</svg>`;
  el.querySelectorAll(".hit").forEach((h) => {
    const p = pts[+h.dataset.i];
    h.addEventListener("mouseenter", () => showTip(h.getBoundingClientRect(), `${fmtTime(p.at)}<br><b>${p.down.toFixed(0)}</b> ↓ · ${p.up.toFixed(0)} ↑ Mbps · ${Math.round(p.ping)} ms`));
    h.addEventListener("mouseleave", hideTip);
  });
}
function chipSpark() {
  const pts = speedLog.slice(-12);
  if (pts.length < 2) { $("chipSpark").innerHTML = ""; return; }
  const W = 80, H = 24, max = Math.max(...pts.map((p) => p.down)) * 1.15 || 1;
  const d = pts.map((p, i) => `${i ? "L" : "M"}${((i * W) / (pts.length - 1)).toFixed(1)},${(H - 2 - (p.down / max) * (H - 4)).toFixed(1)}`).join(" ");
  $("chipSpark").innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><path class="line" d="${d}" vector-effect="non-scaling-stroke"/></svg>`;
}
function renderSparks() {
  chipSpark();
  sparkSvg($("speedSpark"), speedLog.slice(-20), "sparkA");
  if ($("speedHistory").offsetParent) sparkSvg($("speedHistory"), speedLog.slice(-30), "sparkB");
}
$("speedBtn").addEventListener("click", () => runSpeedTest(true));
$("speedAuto").addEventListener("change", () => { nextSpeedAt = $("speedAuto").checked ? Date.now() + SPEED_EVERY_MS : 0; updateCountdown(); });
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && $("speedAuto").checked && nextSpeedAt && Date.now() >= nextSpeedAt) runSpeedTest();
  updateCountdown();
});

/* ---------------- start ---------------- */
renderRows("idle");
ring($("scoreRing"), 0, COLOR.info, "–");
renderHistory();
renderSparks();
if (speedLog.length) showSpeed(speedLog[speedLog.length - 1]);
setInterval(() => { if (!document.hidden) updateCountdown(); }, 1000);
setInterval(renderHistory, 60000);
let resizeTimer;
window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { renderKevChart(); }, 150); });
const startTool = (location.hash.match(/^#tool-(\w+)$/) || [])[1];
if (startTool) openTool(startTool);
loadMyIp();
setTimeout(() => runSpeedTest(), 1200);

/* ---------------- Paste button + ready-to-paste box ---------------- */
$("pasteBtn").addEventListener("click", async () => {
  const input = $("linkUrl");
  try {
    const text = (await navigator.clipboard.readText()).trim();
    if (!text) { $("scanHint").textContent = "Your clipboard is empty. Copy a link first, then tap Paste."; input.focus(); return; }
    input.value = text.slice(0, 2048);
    input.focus();
    $("scanHint").innerHTML = "Pasted. Now tap <b>Scan link</b>.";
  } catch {
    input.focus();
    $("scanHint").innerHTML = "Your browser blocked the Paste button. Press <kbd>⌘</kbd> <kbd>V</kbd> (or long-press and Paste) instead.";
  }
});
// On computers, the box is ready to paste into the moment the page opens.
if (window.matchMedia("(pointer: fine)").matches && !startTool) $("linkUrl").focus({ preventScroll: true });
