import { fetchT } from "./common.ts";

const PRIVATE = /^(localhost|.*\.local|.*\.internal|0\.0\.0\.0|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[?::1\]?|\[?f[cd][0-9a-f]{2}:|metadata\.google)/i;

/** Kullanıcının girdiği adresi doğrular: yalnızca herkese açık http(s). */
export function safeUrl(input: string): URL {
  let s = input.trim();
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  const u = new URL(s);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("Yalnızca http/https adresleri");
  if (PRIVATE.test(u.hostname) || /^\d+$/.test(u.hostname) || !u.hostname.includes(".")) throw new Error(`İzin verilmeyen adres: ${u.hostname}`);
  if (u.port && !["80", "443"].includes(u.port)) throw new Error(`İzin verilmeyen port: ${u.port}`);
  return u;
}

export const domainOf = (input: string) => safeUrl(input).hostname.replace(/^www\./, "");

function decodeEntities(s: string) {
  return s.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}
const clean = (s: string) => decodeEntities(s.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

export type PageDigest = { url: string; ok: boolean; error?: string; title?: string; text: string; links: { href: string; text: string }[] };

/** Sayfayı çeker; görünür metni ve bağlantıları (mutlak adres) çıkarır. */
export async function digestPage(input: string): Promise<PageDigest> {
  let url = safeUrl(input);
  try {
    let r: Response | null = null;
    // Yönlendirmeleri elle izle: her adımda adres kontrolü
    for (let hop = 0; hop < 4; hop++) {
      r = await fetchT(url.toString(), {
        redirect: "manual",
        headers: { "User-Agent": "Mozilla/5.0 (compatible; SiteTakipBot/1.0)", "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5", "Accept-Language": "tr,en;q=0.8" },
      }, 20000);
      if (r.status >= 300 && r.status < 400 && r.headers.get("location")) { url = safeUrl(new URL(r.headers.get("location")!, url).toString()); continue; }
      break;
    }
    if (!r || !r.ok) return { url: url.toString(), ok: false, error: `HTTP ${r?.status}`, text: "", links: [] };
    const ct = r.headers.get("content-type") || "";
    if (!/html|xml|text/.test(ct)) return { url: url.toString(), ok: false, error: `Desteklenmeyen içerik: ${ct}`, text: "", links: [] };
    const html = (await r.text()).slice(0, 2_000_000);

    // RSS/Atom akışı
    if (/<(rss|feed)[\s>]/i.test(html.slice(0, 2000))) {
      const items = [...html.matchAll(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi)].slice(0, 60).map((m) => {
        const b = m[0];
        const title = clean((b.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]?.replace(/<!\[CDATA\[|\]\]>/g, "") || "");
        const link = (b.match(/<link[^>]*href="([^"]+)"/i) || [])[1] || clean((b.match(/<link[^>]*>([\s\S]*?)<\/link>/i) || [])[1] || "");
        const date = clean((b.match(/<(pubDate|updated|published|dc:date)[^>]*>([\s\S]*?)<\/\1>/i) || [])[2] || "");
        const desc = clean(((b.match(/<(description|summary|content)[^>]*>([\s\S]*?)<\/\1>/i) || [])[2] || "").replace(/<!\[CDATA\[|\]\]>/g, "")).slice(0, 300);
        return { title, link, date, desc };
      });
      return {
        url: url.toString(), ok: true, title: "RSS akışı",
        text: items.map((i) => `- ${i.title} | ${i.date} | ${i.link}\n  ${i.desc}`).join("\n").slice(0, 20000),
        links: items.filter((i) => i.link).map((i) => ({ href: i.link, text: i.title })),
      };
    }

    const title = clean((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "");
    const body = html.replace(/<(script|style|noscript|svg|template|iframe)[\s\S]*?<\/\1>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ");
    const seen = new Set<string>();
    const links: { href: string; text: string }[] = [];
    for (const m of body.matchAll(/<a\b[^>]*href\s*=\s*["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
      try {
        const href = new URL(decodeEntities(m[1]), url).toString();
        if (!/^https?:/.test(href) || seen.has(href)) continue;
        const text = clean(m[2]).slice(0, 160);
        if (text.length < 3) continue;
        seen.add(href); links.push({ href, text });
        if (links.length >= 300) break;
      } catch { /* bozuk bağlantı */ }
    }
    const main = (body.match(/<(main|article)[\s>][\s\S]*<\/\1>/i) || [body])[0];
    const text = clean(main.replace(/<\/(p|div|li|h\d|tr|br)>/gi, "\n")).slice(0, 15000);
    return { url: url.toString(), ok: true, title, text, links };
  } catch (e) {
    return { url: url.toString(), ok: false, error: e instanceof Error ? e.message : String(e), text: "", links: [] };
  }
}

/** Gemini'nin yönlendirme bağlantılarını gerçek adrese çevirir. */
export async function resolveRedirect(u: string): Promise<string> {
  try {
    const x = new URL(u);
    if (!/vertexaisearch\.cloud\.google\.com|grounding-api-redirect/.test(x.href)) return u;
    const r = await fetchT(u, { redirect: "manual" }, 8000);
    return r.headers.get("location") || u;
  } catch { return u; }
}
