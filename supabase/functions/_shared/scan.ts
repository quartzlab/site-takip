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
    for (const p of pages) {
      if (p.ok) continue;
      const host = (() => { try { return new URL(p.url).hostname; } catch { return p.url; } })();
      blocked.push(host);
      errors.push(/HTTP 40[13]/.test(p.error || "")
        ? `${host} sunucumuzdan gelen isteği engelledi (${p.error}).${t.topic?.trim() ? " Bu site yerine konuyla açık web araması yapıldı." : ""}`
        : `${host} çekilemedi (${p.error})`);
    }
    const thinPage = (p: PageDigest) => !p.ok || (p.text.length < 400 && p.links.length < 10);
    const usable = pages.filter((p) => !thinPage(p));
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
    if (!webSearch && !newLinks.length) {
      await admin.from("wt_targets").update({
        last_run_at: startedAt, last_new_count: 0, last_tokens: 0, last_searches: 0, last_skipped: true,
        last_error: errors.length ? "Uyarı: " + errors.join(" | ").slice(0, 900) : null,
      }).eq("id", t.id);
      return { newCount: 0, errors, pushed: 0 };
    }

    const prompt = buildPrompt(t, newLinks, blocked, (prev || []).map((r) => r.url), webSearch, firstRun);
    let anyOk = false;

    // Seçili AI'ları paralel çalıştır, sonuçları URL'ye göre birleştir
    const merged = new Map<string, any>();
    await Promise.all(providers.map(async (p) => {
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

    // En az bir AI cevap verdiyse sayfadaki bağlantıları "görüldü" say (bir dahaki taramada tekrar gönderilmez)
    if (anyOk && linkMap.size) {
      const seenNow = [...linkMap.values()].map((l) => ({ target_id: t.id, url_hash: l.hash }));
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
    const allFailed = errors.length && !merged.size && errors.filter((e) => /^(Claude|OpenAI|Gemini):/.test(e)).length >= providers.length;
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
