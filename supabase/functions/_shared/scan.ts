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
- Uyan bir şey yoksa boş liste döndür. Az ama doğru sonuç, çok ama alakasız sonuçtan iyidir.
- En fazla 15 öğe. Özetler Türkçe, en fazla 2 cümle; ölçüte neden uyduğunu belirt.
- Çıktı olarak YALNIZCA şu JSON'u ver, başka metin yazma:
{"items":[{"title":"...","url":"https://...","summary":"...","date":"içerikteki tarih ya da boş","source":"site adı"}]}`;

function buildPrompt(t: Target, pages: PageDigest[], seen: string[], webSearch: boolean): string {
  const today = new Date().toLocaleDateString("tr-TR", { timeZone: "Europe/Istanbul", day: "numeric", month: "long", year: "numeric" });
  const parts = [`Bugünün tarihi: ${today}`, `Takip adı: ${t.name}`];
  if (t.topic?.trim()) parts.push(`Konu: ${t.topic.trim()}`);
  parts.push(`Ölçüt/filtre: ${t.filter?.trim() || "(özel ölçüt yok; konuyla doğrudan ilgili, yeni içerikler)"}`);
  if (t.sites.length) parts.push(`Takip edilen siteler: ${t.sites.join(", ")}`);
  for (const p of pages) {
    if (!p.ok) { parts.push(`\n### ${p.url}\n(Sayfa çekilemedi: ${p.error})`); continue; }
    parts.push(`\n### SAYFA: ${p.url}\nBaşlık: ${p.title || "-"}\nMetin:\n${p.text}\n\nBağlantılar (metin -> adres):\n${p.links.map((l) => `- ${l.text} -> ${l.href}`).join("\n")}`);
  }
  if (seen.length) parts.push(`\nDaha önce bulunanlar (tekrar verme):\n${seen.join("\n")}`);
  parts.push(webSearch
    ? (t.sites.length ? "\nVerilen sayfa içeriğini incele; eksik kalırsa web aramasıyla aynı sitelerde ara." : "\nGüncel içerikleri bulmak için web araması yap.")
    : "\nYalnızca yukarıdaki sayfa içeriğini kullan.");
  return parts.join("\n");
}

/** Bir takibi tarar, yeni sonuçları kaydeder, gerekirse bildirim yollar. */
export async function scanTarget(t: Target): Promise<ScanResult> {
  const errors: string[] = [];
  const startedAt = new Date().toISOString();
  try {
    const [{ data: prof }, keys, { data: prev }] = await Promise.all([
      admin.from("wt_profiles").select("models").eq("user_id", t.user_id).single(),
      loadKeys(t.user_id),
      admin.from("wt_results").select("url").eq("target_id", t.id).order("created_at", { ascending: false }).limit(60),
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
    for (const p of pages) {
      if (p.ok) continue;
      const host = (() => { try { return new URL(p.url).hostname; } catch { return p.url; } })();
      errors.push(/HTTP 40[13]/.test(p.error || "")
        ? `${host} sunucumuzdan gelen isteği engelledi (${p.error}). Bu site yerine konuyla açık web araması yapıldı.`
        : `${host} çekilemedi (${p.error})`);
    }
    const okDomains = [...new Set(pages.filter((p) => p.ok).map((p) => { try { return domainOf(p.url); } catch { return ""; } }).filter(Boolean))];
    const allDomains = [...new Set(t.sites.map((s) => { try { return domainOf(s); } catch { return ""; } }).filter(Boolean))];
    const hasTopic = !!t.topic?.trim();
    // Konu varsa: aramayı yalnızca erişilebilen sitelerle sınırla; hiçbiri erişilemiyorsa açık web'de ara
    const domains = hasTopic ? okDomains : allDomains;
    // Konu varsa ya da sayfa boş/çekilemediyse (JS ile yüklenen siteler) web aramasını aç
    const thin = pages.some((p) => !p.ok || (p.text.length < 400 && p.links.length < 10));
    const webSearch = hasTopic || !t.sites.length || thin;
    const prompt = buildPrompt(t, pages, (prev || []).map((r) => r.url), webSearch);
    const pageLinks = new Set(pages.flatMap((p) => p.links.map((l) => normalizeUrl(l.href))).filter(Boolean) as string[]);

    // Seçili AI'ları paralel çalıştır, sonuçları URL'ye göre birleştir
    const merged = new Map<string, any>();
    await Promise.all(providers.map(async (p) => {
      try {
        const text = await ask(p, keys[p]!, models[p], { system: SYSTEM, prompt, webSearch, allowedDomains: domains });
        for (const it of parseItems(text).slice(0, 20)) {
          if (!it || typeof it.url !== "string") continue;
          const real = p === "gemini" ? await resolveRedirect(it.url) : it.url;
          const norm = normalizeUrl(real);
          if (!norm) continue;
          // Yalnızca site takibinde: alan adı dışına çıkan ya da sayfada olmayan (uydurulmuş olabilecek) adresleri ele
          if (!t.topic?.trim() && domains.length) {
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
    await admin.from("wt_targets").update({
      last_run_at: startedAt, last_new_count: inserted.length,
      last_error: errors.length ? (allFailed ? "" : "Uyarı: ") + errors.join(" | ").slice(0, 900) : null,
    }).eq("id", t.id);
    return { newCount: inserted.length, errors, pushed };
  } catch (e) {
    const m = errMsg(e);
    await admin.from("wt_targets").update({ last_run_at: startedAt, last_error: m, last_new_count: 0 }).eq("id", t.id);
    return { newCount: 0, errors: [m], pushed: 0 };
  }
}
