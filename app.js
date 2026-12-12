"use strict";
// Başka bir sitenin çerçevesi içinde açılmayı reddet
if (window.top !== window.self) { document.documentElement.innerHTML = ""; throw new Error("frame"); }

// Bu iki değer herkese açık olabilir (güvenliği RLS ve giriş sağlar). service_role anahtarını ASLA buraya koyma.
const SUPABASE_URL = "https://ozfebclvlwgntlponlfi.supabase.co";
const ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im96ZmViY2x2bHdnbnRscG9ubGZpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTcxMDA2NDksImV4cCI6MjExMjY3NjY0OX0.9ZTwhE6LuERvT-1-aurjnSSu7y-9b8EgHFxjNmRTMXg";

let recovering = location.hash.includes("type=recovery");
const linkError = /error_description=/.test(location.hash) ? "Bağlantı geçersiz ya da süresi dolmuş. Şifremi unuttum ile yeniden iste." : "";

const sb = supabase.createClient(SUPABASE_URL, ANON_KEY);
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const TABS = ["sonuclar", "takipler", "yonetim", "ayarlar"];
const PROV = { claude: "Claude", openai: "OpenAI", gemini: "Gemini" };
const PROV_INFO = {
  claude: { co: "Anthropic", url: "console.anthropic.com > API Keys" },
  openai: { co: "OpenAI", url: "platform.openai.com > API keys" },
  gemini: { co: "Google", url: "aistudio.google.com > Get API key" },
};
const IV_LABEL = { 30: "30 dakikada bir", 60: "Saatte bir", 180: "3 saatte bir", 360: "6 saatte bir", 720: "12 saatte bir", 1440: "Günde bir" };
const PAGE = 100;
const state = { st: null, targets: [], results: [], rfilter: "unread", hasMore: false, editing: null, unread: 0, users: [], afilter: "pending" };

let toastTimer;
function toast(msg, isErr) {
  const t = $("#toast"); t.textContent = msg; t.className = isErr ? "err" : ""; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), 5000);
}

async function api(action, extra = {}) {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) throw new Error("Oturum yok");
  const r = await fetch(`${SUPABASE_URL}/functions/v1/account`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}`, apikey: ANON_KEY },
    body: JSON.stringify({ action, ...extra }),
  });
  const j = await r.json().catch(() => ({}));
  if (j.mfa_required) setTimeout(refresh, 0);
  if (!r.ok) throw new Error(j.error || `Hata ${r.status}`);
  return j;
}

function busy(btn, text) {
  const old = btn.textContent; btn.disabled = true; btn.textContent = text;
  return () => { btn.disabled = false; btn.textContent = old; };
}

function fmtDate(s) { return s ? new Date(s).toLocaleString("tr-TR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : ""; }
function rel(s) {
  if (!s) return "";
  const d = (new Date(s).getTime() - Date.now()) / 60000, a = Math.abs(d);
  const txt = a < 1 ? "az" : a < 60 ? `${Math.round(a)} dk` : a < 1440 ? `${Math.round(a / 60)} saat` : `${Math.round(a / 1440)} gün`;
  return a < 1 ? (d < 0 ? "az önce" : "birazdan") : d < 0 ? `${txt} önce` : `${txt} sonra`;
}

// ---------- Sekmeler ----------
function hashParts() { const [t, q] = location.hash.slice(1).split("?"); return { tab: t, q: new URLSearchParams(q || "") }; }
function showTab() {
  const { tab, q } = hashParts();
  let t = TABS.includes(tab) ? tab : "sonuclar";
  if (t === "yonetim" && !state.st?.is_admin) t = "sonuclar";
  if (t === "yonetim" && state.st?.is_admin && !state.users.length) loadUsers();
  TABS.forEach((n) => {
    $("#tab-" + n).hidden = n !== t;
    const a = document.querySelector(`[data-tab="${n}"]`);
    if (n === t) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  });
  // Bildirimden gelindiyse o takibin sonuçlarını göster
  if (t === "sonuclar" && q.get("t")) {
    $("#rtarget").value = q.get("t"); state.rfilter = "all";
    history.replaceState(null, "", "#sonuclar");
    if (state.st) loadResults();
  }
}

// ---------- Oturum ve durum ----------
async function refresh() {
  const { data: { session } } = await sb.auth.getSession();
  ["#pending", "#mfa", "#recover"].forEach((s) => ($(s).hidden = true));
  $("#auth").hidden = !!session; $("#app").hidden = !session;
  if (!session) return;
  const { data: aal } = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
  if (aal && aal.nextLevel === "aal2" && aal.currentLevel !== "aal2") { $("#app").hidden = true; $("#mfa").hidden = false; $("#mfacode").focus(); return; }
  if (recovering) { $("#app").hidden = true; $("#recover").hidden = false; $("#newpass").focus(); return; }
  $("#who").textContent = session.user.email;
  try { state.st = await api("status"); } catch (e) { state.st = null; toast(e.message, true); }
  const waiting = !!state.st && state.st.approved === false;
  $("#pending").hidden = !waiting; $("#app").hidden = waiting;
  if (waiting) return;
  $("#nav-admin").hidden = !state.st?.is_admin;
  showTab();
  renderAiCards();
  await Promise.all([loadTargets(), renderMfa(), renderPush(), state.st?.is_admin ? loadUsers() : null]);
  await loadResults();
}

// ---------- Sonuçlar ----------
async function loadResults(append = false) {
  let q = sb.from("wt_results").select("id,target_id,url,title,summary,source,published_at,found_by,is_read,starred,created_at")
    .order("created_at", { ascending: false });
  const tid = $("#rtarget").value;
  if (tid) q = q.eq("target_id", Number(tid));
  if (state.rfilter === "unread") q = q.eq("is_read", false);
  if (state.rfilter === "starred") q = q.eq("starred", true);
  const s = $("#rsearch").value.trim().replace(/[%,()]/g, " ");
  if (s) q = q.or(`title.ilike.%${s}%,summary.ilike.%${s}%,source.ilike.%${s}%`);
  const from = append ? state.results.length : 0;
  const { data, error } = await q.range(from, from + PAGE - 1);
  if (error) { toast(error.message, true); return; }
  state.results = append ? state.results.concat(data) : data;
  state.hasMore = data.length === PAGE;
  await loadUnreadCount();
  renderResults();
}

async function loadUnreadCount() {
  const { count } = await sb.from("wt_results").select("id", { count: "exact", head: true }).eq("is_read", false);
  state.unread = count || 0;
  const b = $("#nav-badge"); b.textContent = state.unread > 99 ? "99+" : state.unread; b.hidden = !state.unread;
  if (navigator.setAppBadge) (state.unread ? navigator.setAppBadge(state.unread) : navigator.clearAppBadge()).catch(() => {});
}

function renderResults() {
  const defs = [["unread", "Okunmamış", state.unread], ["starred", "Yıldızlı", null], ["all", "Hepsi", null]];
  $("#rfilter").innerHTML = defs.map(([k, l, c]) => `<button type="button" data-f="${k}" aria-pressed="${state.rfilter === k}">${l}${c != null ? `<span class="n">${c}</span>` : ""}</button>`).join("");
  $("#rcount").textContent = state.results.length ? `${state.results.length}${state.hasMore ? "+" : ""} sonuç` : "";
  $("#rmore").hidden = !state.hasMore;
  const box = $("#rlist");
  const tname = (id) => state.targets.find((t) => t.id === id)?.name || "Silinmiş takip";

  if (!state.targets.length) {
    box.innerHTML = `<div class="empty"><h3>Henüz takip yok</h3><p>${hasAnyKey() ? "İlk takibini ekle; sonuçlar burada tablo olarak birikir." : "Önce Ayarlar'dan en az bir yapay zekâ anahtarı kaydet, sonra takip ekle."}</p><a class="btn" href="${hasAnyKey() ? "#takipler" : "#ayarlar"}">${hasAnyKey() ? "Takip ekle" : "Ayarlara git"}</a></div>`;
    return;
  }
  if (!state.results.length) {
    const msg = state.rfilter === "unread" ? "Okunmamış sonuç yok." : state.rfilter === "starred" ? "Yıldızladığın sonuç yok." : "Bu seçimde sonuç yok.";
    box.innerHTML = `<div class="empty"><h3>${msg}</h3><p>Yeni sonuçlar tarama sıklığına göre gelir. Beklemek istemezsen Takipler'den "Şimdi tara"ya bas.</p></div>`;
    return;
  }
  box.innerHTML = `<div class="tbl-wrap"><table class="res"><thead><tr><th>Bulunma</th><th>Takip</th><th>Sonuç</th><th>Bulan</th><th><span class="sr">İşlemler</span></th></tr></thead><tbody>${
    state.results.map((r) => `<tr class="${r.is_read ? "read" : "unread"}">
      <td class="c-date" title="${esc(new Date(r.created_at).toLocaleString("tr-TR"))}">${fmtDate(r.created_at)}</td>
      <td class="c-tgt">${esc(tname(r.target_id))}</td>
      <td class="c-main"><a class="t" href="${esc(r.url)}" target="_blank" rel="noopener noreferrer" data-open="${r.id}">${esc(r.title || r.url)}</a>
        ${r.summary ? `<div class="s">${esc(r.summary)}</div>` : ""}
        <div class="meta">${esc(r.source || "")}${r.published_at ? " · " + esc(r.published_at) : ""}</div></td>
      <td class="c-by">${(r.found_by || []).map((p) => `<span class="tag ${esc(p)}">${esc(PROV[p] || p)}</span>`).join(" ")}</td>
      <td class="c-act"><button class="star" type="button" data-star="${r.id}" aria-pressed="${r.starred}" aria-label="Yıldızla" title="Yıldızla">★</button><button class="btn ghost sm" type="button" data-rdel="${r.id}" aria-label="Sil" title="Sil">✕</button></td>
    </tr>`).join("")}</tbody></table></div>`;
}

$("#rfilter").onclick = (ev) => { const f = ev.target.closest("[data-f]")?.dataset.f; if (f) { state.rfilter = f; loadResults(); } };
$("#rtarget").onchange = () => loadResults();
let searchTimer;
$("#rsearch").oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => loadResults(), 300); };
$("#rmore").onclick = () => loadResults(true);

$("#rlist").onclick = async (ev) => {
  const open = ev.target.closest("[data-open]");
  if (open) {
    const r = state.results.find((x) => x.id === Number(open.dataset.open));
    if (r && !r.is_read) {
      r.is_read = true; open.closest("tr").className = "read";
      await sb.from("wt_results").update({ is_read: true }).eq("id", r.id);
      loadUnreadCount().then(() => renderResults());
    }
    return; // bağlantı normal şekilde yeni sekmede açılır
  }
  const st = ev.target.closest("[data-star]");
  if (st) {
    const r = state.results.find((x) => x.id === Number(st.dataset.star)); if (!r) return;
    r.starred = !r.starred; st.setAttribute("aria-pressed", r.starred);
    const { error } = await sb.from("wt_results").update({ starred: r.starred }).eq("id", r.id);
    if (error) { r.starred = !r.starred; st.setAttribute("aria-pressed", r.starred); toast(error.message, true); }
    return;
  }
  const del = ev.target.closest("[data-rdel]");
  if (del) {
    const { error } = await sb.from("wt_results").delete().eq("id", Number(del.dataset.rdel));
    if (error) { toast(error.message, true); return; }
    state.results = state.results.filter((x) => x.id !== Number(del.dataset.rdel));
    await loadUnreadCount(); renderResults();
  }
};

$("#mark-all").onclick = async (ev) => {
  const done = busy(ev.currentTarget, "İşaretleniyor…");
  let q = sb.from("wt_results").update({ is_read: true }).eq("is_read", false);
  if ($("#rtarget").value) q = q.eq("target_id", Number($("#rtarget").value));
  const { error } = await q;
  done();
  if (error) { toast(error.message, true); return; }
  toast("Okundu olarak işaretlendi."); loadResults();
};

$("#csv").onclick = async (ev) => {
  const done = busy(ev.currentTarget, "Hazırlanıyor…");
  try {
    let q = sb.from("wt_results").select("created_at,target_id,title,url,summary,source,published_at,found_by,is_read,starred").order("created_at", { ascending: false }).limit(5000);
    if ($("#rtarget").value) q = q.eq("target_id", Number($("#rtarget").value));
    const { data, error } = await q; if (error) throw error;
    const tname = (id) => state.targets.find((t) => t.id === id)?.name || "";
    const cell = (v) => { const s = String(v ?? ""); return /[";\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? "'" : "") + s.replace(/"/g, '""')}"` : s; };
    const head = ["Bulunma", "Takip", "Başlık", "Adres", "Özet", "Kaynak", "Yayın tarihi", "Bulan", "Okundu", "Yıldızlı"];
    const lines = [head.join(";"), ...data.map((r) => [new Date(r.created_at).toLocaleString("tr-TR"), tname(r.target_id), r.title, r.url, r.summary, r.source, r.published_at, (r.found_by || []).map((p) => PROV[p] || p).join(", "), r.is_read ? "Evet" : "Hayır", r.starred ? "Evet" : "Hayır"].map(cell).join(";"))];
    const blob = new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
    a.download = `site-takip-${new Date().toISOString().slice(0, 10)}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  } catch (e) { toast(e.message, true); }
  done();
};

// ---------- Takipler ----------
const hasAnyKey = () => !!state.st && Object.values(state.st.keys || {}).some(Boolean);

async function loadTargets() {
  const { data, error } = await sb.from("wt_targets").select("*").order("created_at", { ascending: true });
  if (error) { toast(error.message, true); return; }
  state.targets = data;
  const sel = $("#rtarget"), cur = sel.value;
  sel.innerHTML = `<option value="">Tüm takipler</option>` + data.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join("");
  sel.value = data.some((t) => String(t.id) === cur) ? cur : "";
  renderTargets();
}

const fmtTok = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1).replace(".", ",") + " M" : n >= 1000 ? Math.round(n / 1000) + " bin" : String(n));
function usageText(t) {
  if (!t.last_run_at || t.last_tokens == null) return "";
  const last = t.last_skipped ? "değişiklik yok, AI çağrılmadı" : `${fmtTok(t.last_tokens)} token${t.last_searches ? `, ${t.last_searches} arama` : ""}`;
  return `<br>Son tarama: ${last} · Toplam: ${fmtTok(Number(t.total_tokens) || 0)} token`;
}

function renderTargets() {
  const box = $("#tlist");
  if (!state.targets.length) {
    box.innerHTML = `<div class="empty"><h3>Henüz takip yok</h3><p>${hasAnyKey() ? "Bir konu ya da site ekle, ölçütünü yaz; gerisini yapay zekâ yapsın." : "Önce Ayarlar'dan en az bir yapay zekâ anahtarı kaydet."}</p>${hasAnyKey() ? "" : `<a class="btn" href="#ayarlar">Ayarlara git</a>`}</div>`;
    return;
  }
  box.innerHTML = state.targets.map((t) => {
    const status = !t.active ? `<span class="pill">Duraklatıldı</span>`
      : t.last_error && !t.last_error.startsWith("Uyarı") ? `<span class="pill bad">Hata</span>`
      : t.last_run_at ? `<span class="pill ok">Çalışıyor</span>` : `<span class="pill warn">İlk tarama bekleniyor</span>`;
    const err = t.last_error ? `<div class="terr ${t.last_error.startsWith("Uyarı") ? "warn" : ""}">${esc(t.last_error)}</div>` : "";
    return `<article class="tcard ${t.active ? "" : "paused"}">
      <div class="thead"><h3>${esc(t.name)}</h3>${status}</div>
      <div class="tbody">
        ${t.topic ? `<div><b>Konu:</b> ${esc(t.topic)}</div>` : ""}
        ${t.sites?.length ? `<div><b>Siteler:</b> ${t.sites.map(esc).join(", ")}</div>` : ""}
        ${t.filter ? `<div><b>Ölçüt:</b> ${esc(t.filter)}</div>` : ""}
        <div>${t.providers.map((p) => `<span class="tag ${p}">${PROV[p]}</span>`).join(" ")} · ${IV_LABEL[t.interval_min] || t.interval_min + " dk"} · ${t.notify ? "Bildirim açık" : "Bildirim kapalı"}</div>
      </div>
      ${err}
      <div class="tfoot">
        <span class="count">${t.last_run_at ? `Son tarama ${rel(t.last_run_at)}${t.last_new_count != null ? `, ${t.last_new_count} yeni` : ""}` : "Henüz taranmadı"}${t.active ? ` · Sıradaki ${rel(t.next_run_at)}` : ""}${usageText(t)}</span>
        <span class="acts">
          <button class="btn sm" type="button" data-scan="${t.id}">Şimdi tara</button>
          <a class="btn alt sm" href="#sonuclar?t=${t.id}">Sonuçlar</a>
          <button class="btn alt sm" type="button" data-tedit="${t.id}">Düzenle</button>
          <button class="btn alt sm" type="button" data-ttoggle="${t.id}">${t.active ? "Duraklat" : "Devam et"}</button>
          <button class="btn alt sm danger" type="button" data-tdel="${t.id}">Sil</button>
        </span>
      </div>
    </article>`;
  }).join("");
}

function renderProviderChecks(selected) {
  const keys = (state.st && state.st.keys) || {};
  $("#tproviders").innerHTML = Object.keys(PROV).map((p) =>
    `<label class="check"><input type="checkbox" value="${p}" ${selected.includes(p) && keys[p] ? "checked" : ""} ${keys[p] ? "" : "disabled"}>${PROV[p]}</label>`).join("");
  const missing = Object.keys(PROV).filter((p) => !keys[p]).map((p) => PROV[p]);
  $("#tprov-hint").textContent = (missing.length ? `${missing.join(", ")} için anahtar kayıtlı değil. ` : "") + "Birden fazla seçersen sonuçlar birleştirilir ve hangi AI'ın bulduğu gösterilir; maliyet de o kadar artar.";
}

function openTForm(t) {
  state.editing = t ? t.id : null;
  $("#tform").hidden = false;
  $("#tform-title").textContent = t ? "Takibi düzenle" : "Yeni takip";
  $("#tname").value = t?.name || ""; $("#ttopic").value = t?.topic || "";
  $("#tsites").value = (t?.sites || []).join("\n"); $("#tfilter").value = t?.filter || "";
  $("#tinterval").value = String(t?.interval_min || 360); $("#tnotify").checked = t ? t.notify : true;
  const keys = (state.st && state.st.keys) || {};
  renderProviderChecks(t ? t.providers : [Object.keys(PROV).find((p) => keys[p]) || "claude"]);
  $("#tform").scrollIntoView({ block: "start", behavior: "smooth" }); $("#tname").focus({ preventScroll: true });
}
function closeTForm() { state.editing = null; $("#tform").hidden = true; }
$("#tadd").onclick = () => {
  if (!hasAnyKey()) { toast("Önce Ayarlar'dan en az bir yapay zekâ anahtarı kaydet.", true); location.hash = "#ayarlar"; return; }
  openTForm(null);
};
$("#tcancel").onclick = closeTForm;
$("#tform").onkeydown = (e) => { if (e.key === "Escape") closeTForm(); };

function normSite(s) {
  s = s.trim(); if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  try { const u = new URL(s); if (!/^https?:$/.test(u.protocol) || !u.hostname.includes(".")) return null; return u.toString(); } catch { return null; }
}

$("#tsave").onclick = async (ev) => {
  const name = $("#tname").value.trim(), topic = $("#ttopic").value.trim(), filter = $("#tfilter").value.trim();
  const rawSites = $("#tsites").value.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  const sites = rawSites.map(normSite);
  const providers = $$("#tproviders input:checked").map((i) => i.value);
  if (!name) return toast("Takip adı boş olamaz.", true);
  if (!topic && !sites.length) return toast("Konu ya da en az bir site gir.", true);
  const bad = rawSites.filter((_, i) => !sites[i]);
  if (bad.length) return toast(`Geçersiz adres: ${bad[0]}`, true);
  if (sites.length > 10) return toast("En fazla 10 site girebilirsin.", true);
  if (!providers.length) return toast("En az bir yapay zekâ seç.", true);
  const rec = { name, topic: topic || null, sites: [...new Set(sites)], filter: filter || null, providers, interval_min: Number($("#tinterval").value), notify: $("#tnotify").checked };
  const done = busy(ev.currentTarget, "Kaydediliyor…");
  const { data, error } = state.editing
    ? await sb.from("wt_targets").update(rec).eq("id", state.editing).select().single()
    : await sb.from("wt_targets").insert(rec).select().single();
  done();
  if (error) { toast(error.message, true); return; }
  const isNew = !state.editing;
  closeTForm(); await loadTargets();
  toast(isNew ? "Takip eklendi. İlk tarama başlatılıyor…" : "Takip güncellendi.");
  if (isNew && data) scanNow(data.id);
};

async function scanNow(id, btn) {
  const done = btn ? busy(btn, "Taranıyor…") : () => {};
  try {
    const r = await api("scan_now", { id });
    const warn = r.errors?.length ? ` (${r.errors.join("; ")})` : "";
    toast((r.new ? `${r.new} yeni sonuç bulundu.` : "Yeni sonuç yok.") + warn, !!r.errors?.length && !r.new);
    await loadTargets(); await loadResults();
  } catch (e) { toast(e.message, true); await loadTargets(); }
  done();
}

$("#tlist").onclick = async (ev) => {
  const t = ev.target;
  if (t.dataset.scan) return scanNow(Number(t.dataset.scan), t);
  if (t.dataset.tedit) { const x = state.targets.find((y) => y.id === Number(t.dataset.tedit)); if (x) openTForm(x); return; }
  if (t.dataset.ttoggle) {
    const x = state.targets.find((y) => y.id === Number(t.dataset.ttoggle)); if (!x) return;
    const upd = { active: !x.active, ...(x.active ? {} : { next_run_at: new Date().toISOString() }) };
    const { error } = await sb.from("wt_targets").update(upd).eq("id", x.id);
    if (error) { toast(error.message, true); return; }
    toast(x.active ? "Takip duraklatıldı." : "Takip devam ediyor."); loadTargets();
    return;
  }
  if (t.dataset.tdel) {
    if (t.dataset.armed !== "1") {
      t.dataset.armed = "1"; t.textContent = "Sonuçlarıyla silinsin mi?";
      setTimeout(() => { t.dataset.armed = ""; t.textContent = "Sil"; }, 4000);
      return;
    }
    const { error } = await sb.from("wt_targets").delete().eq("id", Number(t.dataset.tdel));
    if (error) { toast(error.message, true); return; }
    toast("Takip silindi."); await loadTargets(); loadResults();
  }
};

// ---------- Yönetim ----------
async function loadUsers() {
  try { state.users = (await api("admin_users")).users; } catch (e) { toast(e.message, true); return; }
  renderUsers();
}
function renderUsers() {
  const me = state.st?.is_admin ? $("#who").textContent : "";
  const u = state.users, pending = u.filter((x) => !x.approved).length;
  const ab = $("#admin-badge"); ab.textContent = pending; ab.hidden = !pending;
  const defs = [["pending", "Onay bekleyen", pending], ["approved", "Onaylı", u.length - pending], ["all", "Hepsi", u.length]];
  $("#afilter").innerHTML = defs.map(([k, l, c]) => `<button type="button" data-af="${k}" aria-pressed="${state.afilter === k}">${l}<span class="n">${c}</span></button>`).join("");
  const list = state.afilter === "pending" ? u.filter((x) => !x.approved) : state.afilter === "approved" ? u.filter((x) => x.approved) : u;
  $("#acount").textContent = "";
  if (!list.length) { $("#alist").innerHTML = `<div class="empty"><h3>${state.afilter === "pending" ? "Onay bekleyen kullanıcı yok" : "Kullanıcı yok"}</h3><p>Yeni kayıtlar burada görünür.</p></div>`; return; }
  $("#alist").innerHTML = `<div class="ulist">${list.map((x) => {
    const self = x.email === me;
    const role = x.is_admin ? `<span class="pill ok">Yönetici</span>` : x.approved ? `<span class="pill ok">Onaylı</span>` : `<span class="pill warn">Onay bekliyor</span>`;
    const acts = self ? `<span class="count">Sen</span>` : !x.approved
      ? `<button class="btn sm" type="button" data-uset="${x.user_id}" data-approved="1">Onayla</button><button class="btn alt sm" type="button" data-uset="${x.user_id}" data-admin="1">Yönetici yap</button>`
      : `${x.is_admin ? `<button class="btn alt sm" type="button" data-uset="${x.user_id}" data-admin="0">Yöneticiliği al</button>` : `<button class="btn alt sm" type="button" data-uset="${x.user_id}" data-admin="1">Yönetici yap</button>`}<button class="btn alt sm danger" type="button" data-uset="${x.user_id}" data-approved="0">Erişimi kaldır</button>`;
    return `<div class="urow"><span class="em">${esc(x.email || x.user_id)}</span><span class="acts">${acts}</span><span class="meta">${role}<span>Kayıt ${fmtDate(x.created_at)}</span><span>${x.targets} takip</span></span></div>`;
  }).join("")}</div>`;
}
$("#afilter").onclick = (ev) => { const f = ev.target.closest("[data-af]")?.dataset.af; if (f) { state.afilter = f; renderUsers(); } };
$("#admin-refresh").onclick = (ev) => { const done = busy(ev.currentTarget, "Yenileniyor…"); loadUsers().finally(done); };
$("#alist").onclick = async (ev) => {
  const b = ev.target.closest("[data-uset]"); if (!b) return;
  const extra = {};
  if (b.dataset.approved != null) extra.approved = b.dataset.approved === "1";
  if (b.dataset.admin != null) extra.is_admin = b.dataset.admin === "1";
  if (extra.approved === false || extra.is_admin === false) {
    if (b.dataset.armed !== "1") { const t = b.textContent; b.dataset.armed = "1"; b.textContent = "Emin misin?"; setTimeout(() => { b.dataset.armed = ""; b.textContent = t; }, 4000); return; }
  }
  const done = busy(b, "…");
  try {
    await api("admin_set", { user_id: b.dataset.uset, ...extra });
    toast(extra.is_admin === true ? "Yönetici yapıldı." : extra.is_admin === false ? "Yöneticilik alındı." : extra.approved ? "Kullanıcı onaylandı." : "Erişim kaldırıldı.");
    await loadUsers();
  } catch (e) { toast(e.message, true); done(); }
};

// ---------- AI anahtarları ----------
function renderAiCards() {
  const st = state.st || { keys: {}, models: {}, model_cache: {} };
  $("#ai-cards").innerHTML = Object.keys(PROV).map((p) => {
    const has = !!st.keys[p], list = (st.model_cache || {})[p] || [], cur = (st.models || {})[p];
    return `<div class="card">
      <div class="s-info">
        <h3>${PROV[p]} <span class="pill ${has ? "ok" : ""}">${has ? "Kayıtlı" : "Yok"}</span></h3>
        <p class="hint">Anahtarı ${esc(PROV_INFO[p].url)} sayfasından alırsın. Güncellemek için yeni anahtarı girip kaydet.</p>
      </div>
      <div class="s-body">
        <label for="k-${p}">${PROV_INFO[p].co} API anahtarı</label>
        <input id="k-${p}" type="password" autocomplete="new-password" data-1p-ignore data-lpignore="true" placeholder="${has ? "••••••••  (kayıtlı)" : ""}">
        <div class="row"><button class="btn" type="button" data-ksave="${p}">Anahtarı kaydet</button>${has ? `<button class="btn alt danger" type="button" data-kdel="${p}">Anahtarı sil</button>` : ""}</div>
        ${has ? `<label for="m-${p}">Model</label>
        <div class="row" style="margin-top:0;flex-wrap:nowrap"><select id="m-${p}" data-model="${p}">${list.map((m) => `<option ${m === cur ? "selected" : ""}>${esc(m)}</option>`).join("")}</select><button class="btn alt sm" type="button" data-mref="${p}" title="Model listesini yenile">Yenile</button></div>
        <p class="hint-s">Hızlı ve ucuz modeller (flash, mini, haiku, sonnet) takip için genellikle yeterlidir.</p>` : ""}
      </div>
    </div>`;
  }).join("");
}

$("#ai-cards").onclick = async (ev) => {
  const t = ev.target;
  if (t.dataset.ksave) {
    const p = t.dataset.ksave, inp = $("#k-" + p), key = inp.value.trim();
    if (!key) { toast("Anahtarı gir.", true); inp.focus(); return; }
    const done = busy(t, "Doğrulanıyor…");
    try {
      const r = await api("save_key", { provider: p, api_key: key });
      inp.value = ""; toast(`${PROV[p]} anahtarı doğrulandı. Model: ${r.model}`);
      state.st = await api("status"); renderAiCards();
    } catch (e) { toast(e.message, true); done(); }
    return;
  }
  if (t.dataset.kdel) {
    const p = t.dataset.kdel;
    if (t.dataset.armed !== "1") { t.dataset.armed = "1"; t.textContent = "Emin misin?"; setTimeout(() => { t.dataset.armed = ""; t.textContent = "Anahtarı sil"; }, 4000); return; }
    try { await api("delete_key", { provider: p }); toast(`${PROV[p]} anahtarı silindi.`); state.st = await api("status"); renderAiCards(); }
    catch (e) { toast(e.message, true); }
    return;
  }
  if (t.dataset.mref) {
    const done = busy(t, "…");
    try { await api("refresh_models", { provider: t.dataset.mref }); state.st = await api("status"); renderAiCards(); toast("Model listesi yenilendi."); }
    catch (e) { toast(e.message, true); done(); }
  }
};
$("#ai-cards").onchange = async (ev) => {
  const p = ev.target.dataset.model; if (!p) return;
  try { await api("set_model", { provider: p, model: ev.target.value }); state.st.models[p] = ev.target.value; toast(`${PROV[p]} modeli: ${ev.target.value}`); }
  catch (e) { toast(e.message, true); renderAiCards(); }
};

// ---------- Push bildirimleri ----------
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const pushSupported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
let swReg = null;
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").then((r) => (swReg = r)).catch((e) => console.warn("sw", e));

function b64ToU8(s) {
  const p = "=".repeat((4 - (s.length % 4)) % 4), b = atob((s + p).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}
async function currentSub() {
  if (!pushSupported) return null;
  const reg = swReg || (await navigator.serviceWorker.ready);
  return reg.pushManager.getSubscription();
}
async function renderPush() {
  const pill = $("#push-pill"), stEl = $("#push-state");
  $("#ios-help").hidden = !(isIOS && !standalone);
  const devices = state.st?.push_devices || 0;
  if (!pushSupported) {
    pill.textContent = "Desteklenmiyor"; pill.className = "pill warn";
    stEl.textContent = isIOS && !standalone ? "Bu cihazda bildirim için önce uygulamayı ana ekrana eklemen gerekiyor (aşağıda)." : "Bu tarayıcı web bildirimlerini desteklemiyor.";
    $("#push-on").hidden = true; $("#push-off").hidden = true;
  } else {
    const sub = await currentSub().catch(() => null);
    const denied = Notification.permission === "denied";
    pill.textContent = sub ? "Bu cihazda açık" : denied ? "Engellendi" : "Bu cihazda kapalı";
    pill.className = "pill " + (sub ? "ok" : "warn");
    stEl.textContent = denied ? "Bildirim izni tarayıcı ayarlarından engellenmiş. Site ayarlarından izin verip sayfayı yenile." : `Kayıtlı cihaz sayısı: ${devices}.`;
    $("#push-on").hidden = !!sub || denied; $("#push-off").hidden = !sub;
  }
  $("#push-test").hidden = !devices;
}
$("#push-on").onclick = async (ev) => {
  if (!state.st?.vapid_public) { toast("Sunucuda VAPID anahtarı tanımlı değil.", true); return; }
  const done = busy(ev.currentTarget, "Açılıyor…");
  try {
    const perm = await Notification.requestPermission();
    if (perm !== "granted") throw new Error("Bildirim izni verilmedi.");
    const reg = swReg || (await navigator.serviceWorker.ready);
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(state.st.vapid_public) });
    await api("push_subscribe", { subscription: sub.toJSON(), ua: navigator.userAgent });
    state.st = await api("status"); toast("Bu cihazda bildirimler açıldı.");
  } catch (e) { toast(e.message, true); }
  done(); renderPush();
};
$("#push-off").onclick = async (ev) => {
  const done = busy(ev.currentTarget, "Kapatılıyor…");
  try {
    const sub = await currentSub();
    if (sub) { await api("push_unsubscribe", { endpoint: sub.endpoint }); await sub.unsubscribe(); }
    state.st = await api("status"); toast("Bu cihazda bildirimler kapatıldı.");
  } catch (e) { toast(e.message, true); }
  done(); renderPush();
};
$("#push-test").onclick = async (ev) => {
  const done = busy(ev.currentTarget, "Gönderiliyor…");
  try { const r = await api("push_test"); toast(`${r.sent} cihaza deneme bildirimi gönderildi.`); } catch (e) { toast(e.message, true); }
  done();
};

// ---------- İki adımlı doğrulama ----------
let mfaPending = null;
async function renderMfa() {
  const { data } = await sb.auth.mfa.listFactors();
  const on = !!(data && data.totp && data.totp.length);
  $("#mfa-pill").textContent = on ? "Açık" : "Kapalı"; $("#mfa-pill").className = "pill " + (on ? "ok" : "warn");
  $("#mfa-on").hidden = !on; $("#mfa-off").hidden = on || !!mfaPending; $("#mfa-setup").hidden = !mfaPending;
}
async function dropUnverified() {
  const { data } = await sb.auth.mfa.listFactors();
  for (const f of (data && data.all) || []) if (f.status !== "verified") await sb.auth.mfa.unenroll({ factorId: f.id });
}
$("#mfa-start").onclick = async (ev) => {
  const done = busy(ev.currentTarget, "…");
  try {
    await dropUnverified();
    const { data, error } = await sb.auth.mfa.enroll({ factorType: "totp", friendlyName: "Site Takip " + Date.now() });
    if (error) throw error;
    mfaPending = data.id; $("#mfa-qr").src = data.totp.qr_code; $("#mfa-secret").textContent = data.totp.secret; $("#mfa-new").value = "";
    await renderMfa(); $("#mfa-new").focus();
  } catch (e) { toast(e.message, true); }
  done();
};
$("#mfa-cancel").onclick = async () => { mfaPending = null; $("#mfa-qr").removeAttribute("src"); $("#mfa-secret").textContent = ""; await dropUnverified().catch(() => {}); await renderMfa(); };
$("#mfa-confirm").onclick = async (ev) => {
  const done = busy(ev.currentTarget, "Doğrulanıyor…");
  try {
    const { error } = await sb.auth.mfa.challengeAndVerify({ factorId: mfaPending, code: $("#mfa-new").value.replace(/\s/g, "") });
    if (error) throw new Error("Kod doğrulanamadı. Uygulamadaki güncel kodu gir.");
    mfaPending = null; $("#mfa-qr").removeAttribute("src"); $("#mfa-secret").textContent = "";
    toast("İki adımlı doğrulama açıldı."); await renderMfa();
  } catch (e) { toast(e.message, true); }
  done();
};
$("#mfa-disable").onclick = async (ev) => {
  const b = ev.currentTarget;
  if (b.dataset.armed !== "1") { b.dataset.armed = "1"; b.textContent = "Emin misin? Tekrar bas"; setTimeout(() => { b.dataset.armed = ""; b.textContent = "Kapat"; }, 4000); return; }
  try {
    const { data } = await sb.auth.mfa.listFactors();
    for (const f of (data && data.totp) || []) { const { error } = await sb.auth.mfa.unenroll({ factorId: f.id }); if (error) throw error; }
    toast("İki adımlı doğrulama kapatıldı."); await renderMfa();
  } catch (e) { toast(e.message, true); }
};
$("#mfa-form").onsubmit = async (ev) => {
  ev.preventDefault(); $("#mfa-msg").textContent = "";
  try {
    const { data } = await sb.auth.mfa.listFactors();
    const f = data && data.totp && data.totp[0]; if (!f) throw new Error();
    const { error } = await sb.auth.mfa.challengeAndVerify({ factorId: f.id, code: $("#mfacode").value.replace(/\s/g, "") });
    if (error) throw error;
    $("#mfacode").value = ""; await refresh();
  } catch { $("#mfa-msg").textContent = "Kod doğrulanamadı. Uygulamadaki güncel kodu gir."; $("#mfacode").select(); }
};

// ---------- Giriş ve parola ----------
function pwErr(m) {
  if (/different from the old/i.test(m)) return "Yeni parola eskisiyle aynı olamaz.";
  if (/at least|weak|short|characters/i.test(m)) return "Parola çok zayıf, daha uzun bir parola seç.";
  if (/aal2|reauthenticat/i.test(m)) return "Önce iki adımlı doğrulama kodunu gir, sonra tekrar dene.";
  if (/rate limit|too many/i.test(m)) return "Çok fazla deneme yapıldı, biraz sonra tekrar dene.";
  if (/invalid login/i.test(m)) return "E-posta ya da parola hatalı.";
  if (/not confirmed/i.test(m)) return "E-posta adresin henüz doğrulanmadı. Gelen kutunu kontrol et.";
  return m;
}
const checkPw = (a, b) => (a.length < 8 ? "Parola en az 8 karakter olmalı." : a !== b ? "Parolalar aynı değil." : "");

$("#auth-form").onsubmit = async (ev) => {
  ev.preventDefault();
  const { error } = await sb.auth.signInWithPassword({ email: $("#email").value, password: $("#pass").value });
  if (error) $("#auth-msg").textContent = pwErr(error.message);
};
$("#signup").onclick = async () => {
  if ($("#pass").value.length < 8) { $("#auth-msg").textContent = "Parola en az 8 karakter olmalı."; return; }
  const { error } = await sb.auth.signUp({ email: $("#email").value, password: $("#pass").value, options: { emailRedirectTo: location.origin + location.pathname } });
  $("#auth-msg").textContent = error ? pwErr(error.message) : "Kayıt oluşturuldu. E-postandaki doğrulama bağlantısına tıkla, sonra giriş yap.";
};
$$("[data-logout]").forEach((b) => (b.onclick = () => sb.auth.signOut()));
$("#recheck").onclick = refresh;
$("#forgot").onclick = async () => {
  const email = $("#email").value.trim(), msg = $("#auth-msg");
  if (!email) { msg.textContent = "Önce e-posta adresini yaz, sonra Şifremi unuttum'a bas."; $("#email").focus(); return; }
  const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
  msg.textContent = error ? pwErr(error.message) : "Bu adrese kayıtlı bir hesap varsa sıfırlama bağlantısı gönderildi. Spam klasörünü de kontrol et.";
};
$("#recover-form").onsubmit = async (ev) => {
  ev.preventDefault();
  const bad = checkPw($("#newpass").value, $("#newpass2").value); $("#recover-msg").textContent = bad; if (bad) return;
  const { error } = await sb.auth.updateUser({ password: $("#newpass").value });
  if (error) { $("#recover-msg").textContent = pwErr(error.message); return; }
  recovering = false; $("#newpass").value = ""; $("#newpass2").value = ""; toast("Parolan güncellendi."); await refresh();
};
$("#pw-save").onclick = async (ev) => {
  const bad = checkPw($("#pw1").value, $("#pw2").value); if (bad) { toast(bad, true); return; }
  const done = busy(ev.currentTarget, "Kaydediliyor…");
  const { error } = await sb.auth.updateUser({ password: $("#pw1").value });
  done();
  if (error) { toast(pwErr(error.message), true); return; }
  $("#pw1").value = ""; $("#pw2").value = ""; toast("Parolan değiştirildi.");
};
if (linkError) $("#auth-msg").textContent = linkError;

// Uygulamaya geri dönülünce (ör. bildirimden) listeyi tazele
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && state.st?.approved) { loadTargets().then(() => loadResults()); } });
navigator.serviceWorker?.addEventListener("message", (e) => { if (e.data?.type === "navigate") { location.hash = e.data.hash; } });

window.addEventListener("hashchange", showTab);
let lastUser = null;
sb.auth.onAuthStateChange((event, session) => {
  if (event === "PASSWORD_RECOVERY") recovering = true;
  // Token yenilemelerinde tüm ekranı yeniden yükleme
  const uid = session?.user?.id || null;
  if (event === "TOKEN_REFRESHED" && uid === lastUser) return;
  lastUser = uid;
  setTimeout(refresh, 0); // callback içinde await etme: kilitlenir
});
