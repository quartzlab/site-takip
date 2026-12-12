import { fetchT, type Provider } from "./common.ts";

const AI_TIMEOUT = 100_000;

async function readErr(r: Response, who: string): Promise<never> {
  const t = await r.text().catch(() => "");
  let m = t;
  try { const j = JSON.parse(t); m = j.error?.message || j.message || t; } catch { /* düz metin */ }
  if (r.status === 401 || r.status === 403) throw new Error(`${who}: anahtar geçersiz ya da yetkisiz (${r.status})`);
  if (r.status === 429) throw new Error(`${who}: istek sınırı ya da bakiye yetersiz (429). ${m}`.slice(0, 300));
  throw new Error(`${who} ${r.status}: ${m}`.slice(0, 300));
}

// ---------- Model listeleri (anahtar doğrulaması da bununla yapılır) ----------
export async function listModels(p: Provider, key: string): Promise<string[]> {
  if (p === "claude") {
    const r = await fetchT("https://api.anthropic.com/v1/models?limit=100", { headers: { "x-api-key": key, "anthropic-version": "2023-06-01" } }, 20000);
    if (!r.ok) await readErr(r, "Anthropic");
    const j = await r.json();
    // Model listesi yeniden eskiye gelir; web aramayı açıkça desteklemeyenleri ele
    return (j.data || [])
      .filter((m: any) => m.capabilities?.server_tools?.web_search?.supported !== false)
      .map((m: any) => m.id as string);
  }
  if (p === "openai") {
    const r = await fetchT("https://api.openai.com/v1/models", { headers: { Authorization: `Bearer ${key}` } }, 20000);
    if (!r.ok) await readErr(r, "OpenAI");
    const j = await r.json();
    return (j.data || [])
      .filter((m: any) => /^(gpt-|o\d)/.test(m.id) && !/(audio|realtime|tts|transcribe|image|embedding|search-api|instruct|codex|moderation|-\d{4}-\d{2}-\d{2}$)/.test(m.id))
      .sort((a: any, b: any) => (b.created || 0) - (a.created || 0))
      .map((m: any) => m.id as string);
  }
  const r = await fetchT("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", { headers: { "x-goog-api-key": key } }, 20000);
  if (!r.ok) await readErr(r, "Gemini");
  const j = await r.json();
  const ids = (j.models || [])
    .filter((m: any) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m: any) => String(m.name).replace(/^models\//, ""))
    .filter((id: string) => id.startsWith("gemini-") && !/(image|tts|embedding|live|audio|robotics|computer-use|native)/.test(id));
  // Yüksek sürüm numarası önce
  const ver = (s: string) => Number((s.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
  return ids.sort((a: string, b: string) => ver(b) - ver(a) || a.localeCompare(b));
}

/** Liste içinden makul bir varsayılan: takip için ucuz ve hızlı model. */
export function defaultModel(p: Provider, ids: string[]): string | null {
  if (!ids.length) return null;
  const pick = (re: RegExp, not?: RegExp) => ids.find((id) => re.test(id) && !(not && not.test(id)));
  if (p === "claude") return pick(/haiku/) || pick(/sonnet/) || ids[0];
  if (p === "openai") return pick(/^gpt-\d[\d.]*-mini$/) || pick(/mini/, /(nano|chat|preview|audio|realtime)/) || pick(/^gpt-/) || ids[0];
  return pick(/flash/, /(lite|preview|exp|thinking)/) || pick(/flash/) || ids[0];
}

// ---------- Arama/analiz çağrısı ----------
export type AskOpts = {
  system: string;
  prompt: string;
  webSearch: boolean;
  allowedDomains?: string[]; // boşsa açık web
  urlContext?: boolean;      // yalnızca Gemini: istemdeki adresleri Google altyapısıyla açar (PDF dâhil)
};

export type Usage = { input: number; output: number; searches: number };
export type AskResult = { text: string; usage: Usage; fetched?: { url: string; ok: boolean; status: string }[] };

export async function ask(p: Provider, key: string, model: string, o: AskOpts): Promise<AskResult> {
  if (p === "claude") return askClaude(key, model, o);
  if (p === "openai") return askOpenAI(key, model, o);
  return askGemini(key, model, o);
}

async function askClaude(key: string, model: string, o: AskOpts): Promise<AskResult> {
  const tools = o.webSearch
    ? [{ type: "web_search_20250305", name: "web_search", max_uses: 2, ...(o.allowedDomains?.length ? { allowed_domains: o.allowedDomains } : {}) }]
    : undefined;
  const messages: any[] = [{ role: "user", content: o.prompt }];
  const usage: Usage = { input: 0, output: 0, searches: 0 };
  // Uzun aramalarda API "pause_turn" ile durabilir: yanıtı aynen geri göndererek devam ettir
  for (let i = 0; i < 3; i++) {
    const r = await fetchT("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model, max_tokens: 4096, system: o.system, messages, ...(tools ? { tools } : {}) }),
    }, AI_TIMEOUT);
    if (!r.ok) await readErr(r, "Anthropic");
    const j = await r.json();
    const u = j.usage || {};
    usage.input += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    usage.output += u.output_tokens || 0;
    usage.searches += u.server_tool_use?.web_search_requests || 0;
    if (j.stop_reason === "pause_turn") { messages.push({ role: "assistant", content: j.content }); continue; }
    return { text: (j.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join(""), usage };
  }
  throw new Error("Anthropic: arama tamamlanamadı (pause_turn)");
}

async function askOpenAI(key: string, model: string, o: AskOpts): Promise<AskResult> {
  const tools = o.webSearch
    ? [{ type: "web_search", ...(o.allowedDomains?.length ? { filters: { allowed_domains: o.allowedDomains } } : {}) }]
    : undefined;
  const r = await fetchT("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ model, instructions: o.system, input: o.prompt, ...(tools ? { tools } : {}), max_output_tokens: 8000 }),
  }, AI_TIMEOUT);
  if (!r.ok) await readErr(r, "OpenAI");
  const j = await r.json();
  const usage: Usage = {
    input: j.usage?.input_tokens || 0, output: j.usage?.output_tokens || 0,
    searches: (j.output || []).filter((x: any) => x.type === "web_search_call").length,
  };
  const text = j.output_text || (j.output || []).filter((x: any) => x.type === "message")
    .flatMap((x: any) => x.content || []).filter((c: any) => c.type === "output_text").map((c: any) => c.text).join("");
  return { text, usage };
}

async function askGemini(key: string, model: string, o: AskOpts): Promise<AskResult> {
  // Gemini'nin Google Search aracında alan adı filtresi yok: kısıtı isteme yaz
  const prompt = o.webSearch && o.allowedDomains?.length
    ? `${o.prompt}\n\nARAMA KISITI: Yalnızca şu alan adlarındaki sayfaları kullan (aramalarda site: operatörü kullan): ${o.allowedDomains.join(", ")}`
    : o.prompt;
  const r = await fetchT(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": key, "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: o.system }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      ...((o.webSearch || o.urlContext) ? { tools: [...(o.urlContext ? [{ url_context: {} }] : []), ...(o.webSearch ? [{ google_search: {} }] : [])] } : {}),
      generationConfig: { temperature: 0.2, maxOutputTokens: 8192 },
    }),
  }, AI_TIMEOUT);
  if (!r.ok) await readErr(r, "Gemini");
  const j = await r.json();
  const c = j.candidates?.[0];
  if (!c) throw new Error(`Gemini: yanıt yok${j.promptFeedback?.blockReason ? " (" + j.promptFeedback.blockReason + ")" : ""}`);
  const m = j.usageMetadata || {};
  const usage: Usage = {
    input: (m.promptTokenCount || 0) + (m.toolUsePromptTokenCount || 0),
    output: (m.candidatesTokenCount || 0) + (m.thoughtsTokenCount || 0),
    searches: (c.groundingMetadata?.webSearchQueries || []).length,
  };
  const fetched = (c.urlContextMetadata?.urlMetadata || c.url_context_metadata?.url_metadata || []).map((u: any) => {
    const status = String(u.urlRetrievalStatus || u.url_retrieval_status || "");
    return { url: String(u.retrievedUrl || u.retrieved_url || ""), ok: /SUCCESS/.test(status), status };
  });
  return { text: (c.content?.parts || []).map((x: any) => x.text || "").join(""), usage, fetched };
}

/** Model çıktısından {"items":[...]} ya da [...] çıkarır. */
export function parseItems(text: string): any[] {
  const tries: string[] = [];
  const fence = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]);
  tries.push(...fence.reverse());
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a >= 0 && b > a) tries.push(text.slice(a, b + 1));
  const c = text.indexOf("["), d = text.lastIndexOf("]");
  if (c >= 0 && d > c) tries.push(text.slice(c, d + 1));
  for (const t of tries) {
    try {
      const v = JSON.parse(t.trim());
      if (Array.isArray(v)) return v;
      if (v && Array.isArray(v.items)) return v.items;
    } catch { /* sıradaki */ }
  }
  throw new Error("Model geçerli JSON döndürmedi");
}
