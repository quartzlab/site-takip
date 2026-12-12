import { admin, errMsg, loadKeys, normalizeUrl, sha256, type Provider } from "./common.ts";
import { ask, parseItems } from "./ai.ts";
import { digestPage, domainOf, resolveRedirect, type PageDigest } from "./site.ts";
import { pushToUser } from "./push.ts";

export type Target = {
  id: number; user_id: string; name: string; topic: string | null; sites: string[]; filter: string | null;
  providers: Provider[]; notify: boolean;
};
export type ScanResult = { newCount: number; errors: string[]; pushed: number };

const NAMES: Record<Provider, string> = { claude: "Claude", openai: "OpenAI", gemini: "Gemini" };

const SYSTEM = `Sen bir web takip asistanısın. Görevin, kullanıcının takip ettiği konu ve/veya sitelerde kullanıcının ölçütüne UYAN içerikleri bulup listelemek.
Kurallar:
- Yalnızca ölçüte gerçekten uyan, kendi sayfası/URL'si olan somut içerikleri listele (haber, ilan, duyuru, ürün, yazı vb.). Ana sayfa, kategori sayfası, etiket sayfası listeleme.
- URL'yi asla uydurma. Yalnızca arama sonuçlarında veya verilen sayfa içeriğinde gördüğün tam adresleri kullan.
- "Daha önce bulunanlar" listesindeki adresleri tekrar verme.
- Bağlantı metni ölçütü değerlendirmeye yetmiyorsa ve ölçüte uyma ihtimali makulse listele; özette hangi şartın ilan metninden kontrol edilmesi gerektiğini yaz.
- Uyan bir şey yoksa boş liste döndür. Az ama doğru sonuç, çok ama alakasız sonuçtan iyidir.
- En fazla 15 öğe. Özetler Türkçe, en fazla 2 cümle; ölçüte neden uyduğunu belirt.
- Çıktı olarak YALNIZCA şu JSON'u ver, başka metin yazma:
{"items":[{"title":"...","url":"https://...","summary":"...","date":"içerikteki tarih ya da boş","source":"site adı"}]}`;

type Link = { href: string; text: string; norm: string; hash: string };

function buildPrompt(t: Target, newLinks: Link[], blocked: string[], seen: string[], webSearch: boolean, firstRun: boolean): string {
  const today = new Date().toLocaleDateString("tr-TR", { timeZone: "Europe/Istanbul", day: "numeric", month: "long", year: "numeric" });
  const parts = [`Bugünün tarihi: ${today}`, `Takip adı: ${t.name}`];
  if (t.topic?.trim()) parts.push(`Konu: ${t.topic.trim()}`);
  parts.push(`Ölçüt/filtre: ${t.filter?.trim() || "(özel ölçüt yok; konuyla doğrudan ilgili, yeni içerikler)"}`);
  if (t.sites.length) parts.push(`Takip edilen siteler: ${t.sites.join(", ")}`);
  if (blocked.length) parts.push(`Erişilemeyen siteler (bunlarla sınırlı kalma): ${blocked.join(", ")}`);
  if (newLinks.length) {
    parts.push(`\n### ${firstRun ? "Sitelerdeki bağlantılar" : "Sitelerde son taramadan beri YENİ çıkan bağlantılar"} (metin -> adres)`);
    parts.push(newLinks.map((l) => `- ${l.text} -> ${l.href}`).join("\n"));
  }
  if (seen.length) parts.push(`\nDaha önce bulunanlar (tekrar verme):\n${seen.join("\n")}`);
  parts.push(webSearch
    ? (newLinks.length ? "\nYukarıdaki bağlantıları ölçüte göre değerlendir; ayrıca konuyla ilgili güncel içerik için kısa bir web araması yap." : "\nGüncel içerikleri bulmak için web araması yap.")
    : "\nYalnızca yukarıdaki bağlantıları ölçüte göre değerlendir; web araması yapma.");
  return parts.join("\n");
}


// ---------- Gemini ile site tarama (URL context: sayfayı ve PDF'leri Google altyapısıyla açar) ----------
const G_LIST_SYSTEM = `Sen bir web takip asistanısın. Görevin, verilen liste sayfalarındaki tekil içerik bağlantılarını (ilan, duyuru, haber vb.) çıkarmak ve başlığına bakarak kullanıcının ölçütüne kesinlikle UYMAYANLARI işaretlemek.
Kurallar:
- Menü, kategori, arşiv, sayfalama, iletişim gibi gezinme bağlantılarını alma.
- Adresleri sayfada geçtiği gibi, karakteri karakterine aynen kopyala; göreli adresleri sayfanın adresine göre tam adrese çevir. Asla adres uydurma.
- "eleme": yalnızca başlıktan ölçüte uymayacağı açıkça belliyse true (ör. farklı meslek/kadro, farklı öğrenim düzeyi). Emin değilsen false.
- Çıktı olarak YALNIZCA şu JSON'u ver: {"links":[{"url":"https://...","title":"kurum + kadro + tarih","eleme":false}]}`;

const G_EVAL_SYSTEM = `Sen bir web takip asistanısın. Verilen her adresi aç (PDF olabilir), içeriğin şartlarını oku ve kullanıcının ölçütüne/profiline uyup uymadığını değerlendir.
Kurallar:
- Uyanları listele. Şartlardan biri belirsizse ama uyma ihtimali makulse de listele ve özette hangi şartın kontrol edilmesi gerektiğini yaz.
- Açıkça uymayanları listeleme.
- "url" alanına sana verilen adresi aynen yaz.
- Özet Türkçe, en fazla 2 cümle: neden uygun olduğu ve varsa son başvuru tarihi.
- Çıktı olarak YALNIZCA şu JSON'u ver: {"items":[{"title":"...","url":"https://...","summary":"...","date":"son başvuru tarihi ya da boş","source":"kurum adı"}]}`;

function parseObj(text: string, key: string): any[] {
  const tries: string[] = [...[...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]).reverse()];
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a >= 0 && b > a) tries.push(text.slice(a, b + 1));
  for (const t of tries) { try { const v = JSON.parse(t.trim()); if (v && Array.isArray(v[key])) return v[key]; } catch { /* sıradaki */ } }
  throw new Error("Model geçerli JSON döndürmedi");
}

type GResult = { items: any[]; seen: string[]; anyOk: boolean };

async function geminiSites(
  t: Target, key: string, model: string, criteria: string,
  ourLinks: Link[] | null, blockedUrls: string[], seenSet: Set<string>,
  usage: { input: number; output: number; searches: number }, errors: string[],
): Promise<GResult> {
  const add = (u: { input: number; output: number; searches: number }) => { usage.input += u.input; usage.output += u.output; usage.searches += u.searches; };
  const out: GResult = { items: [], seen: [], anyOk: false };

  // 1) Liste: erişemediğimiz siteleri Gemini açar; erişebildiklerimizin yeni bağlantılarını biz veririz
  let listed: { url: string; title: string; eleme: boolean; norm: string; hash: string }[] = [];
  if (blockedUrls.length) {
    const r = await ask("gemini", key, model, {
      system: G_LIST_SYSTEM, webSearch: false, urlContext: true,
      prompt: `Ölçüt: ${criteria}\n\nŞu sayfaları aç ve bağlantıları çıkar:\n${blockedUrls.join("\n")}`,
    });
    add(r.usage);
    if (r.fetched?.length && !r.fetched.some((f) => f.ok)) {
      throw new Error(`Gemini de sayfayı açamadı (${r.fetched.map((f) => f.status.replace("URL_RETRIEVAL_STATUS_", "")).join(", ")})`);
    }
    const fetchInfo = (r.fetched || []).map((f) => `${f.url || "?"}: ${f.status.replace("URL_RETRIEVAL_STATUS_", "") || "?"}`).join(", ") || "durum bilgisi yok";
    console.log(JSON.stringify({ step: "gemini-liste", target: t.id, fetched: fetchInfo, text: r.text.slice(0, 3000) }));
    let rawLinks: any[] = [];
    try { rawLinks = parseObj(r.text, "links"); } catch { throw new Error(`Gemini liste cevabı okunamadı (${fetchInfo}): ${r.text.slice(0, 300)}`); }
    if (!rawLinks.length) errors.push(`Gemini sayfayı okudu ama ilan bağlantısı çıkaramadı (${fetchInfo}). Cevap: ${r.text.slice(0, 300)}`);
    for (const l of rawLinks) {
      if (!l || typeof l.url !== "string") continue;
      let abs = l.url;
      try { abs = new URL(l.url, blockedUrls[0]).toString(); } catch { continue; }
      const norm = normalizeUrl(abs); if (!norm) continue;
      listed.push({ url: abs, title: String(l.title || "").slice(0, 200), eleme: !!l.eleme, norm, hash: await sha256(norm) });
    }
    out.anyOk = true;
  }
  if (ourLinks?.length) {
    // Bizim çektiğimiz sayfalardaki yeni bağlantılar: başlığa göre ön eleme (araçsız, ucuz)
    const r = await ask("gemini", key, model, {
      system: G_LIST_SYSTEM, webSearch: false,
      prompt: `Ölçüt: ${criteria}\n\nBağlantılar (metin -> adres). Bunları aynen kullan, yeni adres ekleme:\n${ourLinks.map((l) => `- ${l.text} -> ${l.href}`).join("\n")}`,
    });
    add(r.usage);
    const byNorm = new Map(ourLinks.map((l) => [l.norm, l]));
    const flagged = new Map<string, boolean>();
    for (const l of parseObj(r.text, "links")) { const n = typeof l?.url === "string" ? normalizeUrl(l.url) : null; if (n && byNorm.has(n)) flagged.set(n, !!l.eleme); }
    for (const l of ourLinks) listed.push({ url: l.href, title: l.text, eleme: flagged.get(l.norm) ?? true, norm: l.norm, hash: l.hash });
    out.anyOk = true;
  }

  if (blockedUrls.length) console.log(JSON.stringify({ step: "gemini-sayim", target: t.id, listed: listed.length, sample: listed.slice(0, 5).map((l) => l.url) }));
  // Yalnızca daha önce görülmemiş bağlantılar
  const fresh = [...new Map(listed.filter((l) => !seenSet.has(l.hash)).map((l) => [l.norm, l])).values()];
  const eliminated = fresh.filter((l) => l.eleme);
  out.seen.push(...eliminated.map((l) => l.hash));
  const candidates = fresh.filter((l) => !l.eleme);
  if (!candidates.length) return out;

  // 2) Aday ilanları aç (PDF dâhil) ve ölçüte göre değerlendir: 8'erli, en fazla 2 grup; kalanlar sonraki taramaya
  const batches = [candidates.slice(0, 8), candidates.slice(8, 16)].filter((b) => b.length);
  if (candidates.length > 16) errors.push(`${candidates.length - 16} aday ilan bir sonraki taramaya bırakıldı`);
  await Promise.all(batches.map(async (batch) => {
    try {
      const r = await ask("gemini", key, model, {
        system: G_EVAL_SYSTEM, webSearch: false, urlContext: true,
        prompt: `Ölçüt/profil: ${criteria}\n\nŞu adresleri aç ve değerlendir:\n${batch.map((l) => `- ${l.title} -> ${l.url}`).join("\n")}`,
      });
      add(r.usage);
      const failed = (r.fetched || []).filter((f) => !f.ok).length;
      if (failed) errors.push(`Gemini ${failed} ilanı açamadı`);
      console.log(JSON.stringify({ step: "gemini-degerlendirme", target: t.id, fetched: r.fetched, text: r.text.slice(0, 2000) }));
      const byNorm = new Map(batch.map((l) => [l.norm, l]));
      for (const it of parseObj(r.text, "items")) {
        const n = typeof it?.url === "string" ? normalizeUrl(it.url) : null;
        const src = n ? byNorm.get(n) : undefined;
        if (!src) continue; // verilmeyen adres: uydurma olabilir
        out.items.push({ ...it, url: src.url, title: it.title || src.title });
      }
      out.seen.push(...batch.map((l) => l.hash));
    } catch (e) { errors.push(`Gemini (ilan okuma): ${errMsg(e)}`); }
  }));
  return out;
}

/** Bir takibi tarar, yeni sonuçları kaydeder, gerekirse bildirim yollar. */
export async function scanTarget(t: Target): Promise<ScanResult> {
  const errors: string[] = [];
  const startedAt = new Date().toISOString();
  const usage = { input: 0, output: 0, searches: 0 };
  try {
    const [{ data: prof }, keys, { data: prev }, { data: seenRows }] = await Promise.all([
      admin.from("wt_profiles").select("models").eq("user_id", t.user_id).single(),
      loadKeys(t.user_id),
      admin.from("wt_results").select("url").eq("target_id", t.id).order("created_at", { ascending: false }).limit(30),
      admin.from("wt_seen").select("url_hash").eq("target_id", t.id).limit(10000),
    ]);
    const models = (prof?.models || {}) as Record<string, string>;
    const providers = t.providers.filter((p) => {
      if (!keys[p]) { errors.push(`${NAMES[p]} anahtarı kayıtlı değil`); return false; }
      if (!models[p]) { errors.push(`${NAMES[p]} için model seçilmemiş`); return false; }
      return true;
    });
    if (!providers.length) throw new Error(errors.join("; ") || "Kullanılabilir AI yok");

    const pages = await Promise.all(t.sites.map(digestPage));
    // Erişilemeyen siteleri kullanıcıya göster (sessizce "0 yeni" demesin)
    const blocked: string[] = [];
    const blockedUrls: string[] = [];
    const geminiSiteMode = t.providers.includes("gemini") && providers.includes("gemini") && t.sites.length > 0;
    for (const p of pages) {
      if (p.ok) continue;
      blockedUrls.push(p.url);
      const host = (() => { try { return new URL(p.url).hostname; } catch { return p.url; } })();
      blocked.push(host);
      if (geminiSiteMode && /HTTP 40[13]/.test(p.error || "")) continue; // Gemini açacak; hata değil
      errors.push(/HTTP 40[13]/.test(p.error || "")
        ? `${host} sunucumuzdan gelen isteği engelledi (${p.error}).${geminiSiteMode ? " Sayfa Gemini üzerinden açıldı." : t.topic?.trim() ? " Bu site yerine konuyla açık web araması yapıldı." : ""}`
        : `${host} çekilemedi (${p.error})`);
    }
    const thinPage = (p: PageDigest) => !p.ok || (p.text.length < 400 && p.links.length < 10);
    const usable = pages.filter((p) => !thinPage(p));
    // Açılan ama içi boş gelen (JS ile yüklenen) sayfaları da Gemini açsın
    if (geminiSiteMode) for (const p of pages) if (p.ok && thinPage(p)) blockedUrls.push(p.url);
    const okDomains = [...new Set(pages.filter((p) => p.ok).map((p) => { try { return domainOf(p.url); } catch { return ""; } }).filter(Boolean))];
    const allDomains = [...new Set(t.sites.map((s) => { try { return domainOf(s); } catch { return ""; } }).filter(Boolean))];
    const hasTopic = !!t.topic?.trim();
    // Konu varsa: aramayı yalnızca erişilebilen sitelerle sınırla; hiçbiri erişilemiyorsa açık web'de ara
    const domains = hasTopic ? okDomains : allDomains;
    // Konu varsa ya da sayfa boş/çekilemediyse (JS ile yüklenen siteler) web aramasını aç
    const webSearch = hasTopic || !t.sites.length || pages.some(thinPage);

    // Sayfadaki bağlantıları daha önce görülenlerle karşılaştır: AI'a yalnızca yeniler gider
    const linkMap = new Map<string, Link>();
    for (const p of usable) for (const l of p.links) {
      const norm = normalizeUrl(l.href);
      if (norm && !linkMap.has(norm)) linkMap.set(norm, { href: l.href, text: l.text, norm, hash: await sha256(norm) });
    }
    const seenSet = new Set((seenRows || []).map((r) => r.url_hash));
    const firstRun = seenSet.size === 0;
    const newLinks = [...linkMap.values()].filter((l) => !seenSet.has(l.hash)).slice(0, 150);
    const pageLinks = new Set(linkMap.keys());

    // Değişiklik yoksa ve arama gerekmiyorsa AI'ı hiç çağırma (0 token)
    const otherProviders = geminiSiteMode ? providers.filter((p) => p !== "gemini") : providers;
    const needOthers = otherProviders.length > 0 && (webSearch || newLinks.length > 0);
    const needGemini = geminiSiteMode && (blockedUrls.length > 0 || newLinks.length > 0);
    if (!needOthers && !needGemini) {
      await admin.from("wt_targets").update({
        last_run_at: startedAt, last_new_count: 0, last_tokens: 0, last_searches: 0, last_skipped: true,
        last_error: errors.length ? "Uyarı: " + errors.join(" | ").slice(0, 900) : null,
      }).eq("id", t.id);
      return { newCount: 0, errors, pushed: 0 };
    }

    const prompt = buildPrompt(t, newLinks, blocked, (prev || []).map((r) => r.url), webSearch, firstRun);
    let anyOk = false;
    const extraSeen: string[] = [];
    const criteria = [t.topic?.trim() ? `Konu: ${t.topic.trim()}` : "", t.filter?.trim() || "(özel ölçüt yok)"].filter(Boolean).join(" | ");

    // Seçili AI'ları paralel çalıştır, sonuçları URL'ye göre birleştir
    const merged = new Map<string, any>();
    const mergeItem = (p: Provider, it: any, real: string) => {
      const norm = normalizeUrl(real);
      if (!norm) return;
      const cur = merged.get(norm);
      if (cur) { if (!cur.found_by.includes(p)) cur.found_by.push(p); return; }
      merged.set(norm, {
        url: real.trim().slice(0, 2000), norm,
        title: String(it.title || "").slice(0, 300) || null,
        summary: String(it.summary || "").slice(0, 1000) || null,
        published_at: String(it.date || "").slice(0, 60) || null,
        source: String(it.source || new URL(norm).hostname).slice(0, 120),
        found_by: [p],
      });
    };
    const jobs: Promise<void>[] = [];
    if (needGemini) jobs.push((async () => {
      try {
        const g = await geminiSites(t, keys.gemini!, models.gemini, criteria, newLinks.length ? newLinks : null, blockedUrls, seenSet, usage, errors);
        if (g.anyOk) anyOk = true;
        extraSeen.push(...g.seen);
        for (const it of g.items) mergeItem("gemini", it, it.url);
      } catch (e) { errors.push(`Gemini: ${errMsg(e)}`); }
    })());
    if (needOthers) jobs.push(...otherProviders.map(async (p) => {
      try {
        const { text, usage: u } = await ask(p, keys[p]!, models[p], { system: SYSTEM, prompt, webSearch, allowedDomains: domains });
        usage.input += u.input; usage.output += u.output; usage.searches += u.searches;
        anyOk = true;
        for (const it of parseItems(text).slice(0, 20)) {
          if (!it || typeof it.url !== "string") continue;
          const real = p === "gemini" ? await resolveRedirect(it.url) : it.url;
          const norm = normalizeUrl(real);
          if (!norm) continue;
          // Yalnızca site takibinde: alan adı dışına çıkan ya da sayfada olmayan (uydurulmuş olabilecek) adresleri ele
          if (!hasTopic && domains.length) {
            const host = new URL(norm).hostname;
            if (!domains.some((d) => host === d || host.endsWith("." + d))) continue;
            if (!webSearch && pageLinks.size && !pageLinks.has(norm)) continue;
          }
          const cur = merged.get(norm);
          if (cur) { if (!cur.found_by.includes(p)) cur.found_by.push(p); continue; }
          merged.set(norm, {
            url: real.trim().slice(0, 2000), norm,
            title: String(it.title || "").slice(0, 300) || null,
            summary: String(it.summary || "").slice(0, 1000) || null,
            published_at: String(it.date || "").slice(0, 60) || null,
            source: String(it.source || new URL(norm).hostname).slice(0, 120),
            found_by: [p],
          });
        }
      } catch (e) { errors.push(`${NAMES[p]}: ${errMsg(e)}`); }
    }));
    await Promise.all(jobs);

    // En az bir AI cevap verdiyse sayfadaki bağlantıları "görüldü" say (bir dahaki taramada tekrar gönderilmez)
    const seenHashes = new Set<string>(extraSeen);
    if (anyOk && needOthers) for (const l of linkMap.values()) seenHashes.add(l.hash);
    if (anyOk && seenHashes.size) {
      const seenNow = [...seenHashes].map((h) => ({ target_id: t.id, url_hash: h }));
      for (let i = 0; i < seenNow.length; i += 500) {
        await admin.from("wt_seen").upsert(seenNow.slice(i, i + 500), { onConflict: "target_id,url_hash", ignoreDuplicates: true });
      }
    }

    // Kaydet: aynı takipte aynı URL varsa yok say
    const rows = await Promise.all([...merged.values()].map(async (m) => ({
      user_id: t.user_id, target_id: t.id, url: m.url, url_hash: await sha256(m.norm),
      title: m.title, summary: m.summary, published_at: m.published_at, source: m.source, found_by: m.found_by,
    })));
    let inserted: any[] = [];
    if (rows.length) {
      const { data, error } = await admin.from("wt_results").upsert(rows, { onConflict: "target_id,url_hash", ignoreDuplicates: true }).select("id,title");
      if (error) throw error;
      inserted = data || [];
    }

    let pushed = 0;
    if (t.notify && inserted.length) {
      try {
        pushed = await pushToUser(t.user_id, {
          title: `${t.name}: ${inserted.length} yeni sonuç`,
          body: inserted.slice(0, 3).map((r) => "• " + (r.title || "Başlıksız")).join("\n"),
          url: `./#sonuclar?t=${t.id}`, tag: `t${t.id}`,
        });
      } catch (e) { errors.push(`Bildirim: ${errMsg(e)}`); }
    }

    // Tüm AI'lar hata verdiyse hata, bir kısmı verdiyse uyarı olarak kaydet
    const allFailed = !anyOk && !merged.size && errors.some((e) => /^(Claude|OpenAI|Gemini)/.test(e));
    const tokens = usage.input + usage.output;
    await admin.from("wt_targets").update({
      last_run_at: startedAt, last_new_count: inserted.length, last_tokens: tokens, last_searches: usage.searches, last_skipped: false,
      last_error: errors.length ? (allFailed ? "" : "Uyarı: ") + errors.join(" | ").slice(0, 900) : null,
    }).eq("id", t.id);
    if (tokens) await admin.rpc("wt_add_usage", { p_id: t.id, p_tokens: tokens });
    return { newCount: inserted.length, errors, pushed };
  } catch (e) {
    const m = errMsg(e);
    const tokens = usage.input + usage.output;
    await admin.from("wt_targets").update({ last_run_at: startedAt, last_error: m, last_new_count: 0, last_tokens: tokens, last_skipped: false }).eq("id", t.id);
    if (tokens) await admin.rpc("wt_add_usage", { p_id: t.id, p_tokens: tokens });
    return { newCount: 0, errors: [m], pushed: 0 };
  }
}
