// _shared/common.ts
import { createClient } from "npm:@supabase/supabase-js@2";
function serviceKey() {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
    return keys.default || Object.values(keys)[0];
  } catch {
    return "";
  }
}
var admin = createClient(Deno.env.get("SUPABASE_URL"), serviceKey(), {
  auth: {
    persistSession: false,
    autoRefreshToken: false
  }
});
var PROVIDERS = [
  "claude",
  "openai",
  "gemini"
];
var ALLOWED = (Deno.env.get("ALLOWED_ORIGINS") || "").split(",").map((s) => s.trim()).filter(Boolean);
function cors(req) {
  const origin = req.headers.get("origin") || "";
  const allow = !ALLOWED.length ? "*" : ALLOWED.includes(origin) ? origin : ALLOWED[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin"
  };
}
var json = (req, body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: {
    "Content-Type": "application/json",
    ...cors(req)
  }
});
async function vaultSecret(name, make) {
  const { data, error } = await admin.rpc("wt_secret", {
    p_name: name
  });
  if (error) throw new Error(`Vault okunamad\u0131: ${error.message}`);
  if (data || !make) return data || null;
  const { data: v, error: e2 } = await admin.rpc("wt_secret_init", {
    p_name: name,
    p_value: await make()
  });
  if (e2) throw new Error(`Vault yaz\u0131lamad\u0131: ${e2.message}`);
  return v;
}
var b64 = (u) => btoa(String.fromCharCode(...u));
var unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
var keyPromise = null;
function encKey() {
  if (!keyPromise) {
    keyPromise = (async () => {
      const src = Deno.env.get("WT_ENC_KEY") || await vaultSecret("wt_enc_key", () => b64(crypto.getRandomValues(new Uint8Array(32))));
      const raw = unb64(src || "");
      if (raw.length !== 32) throw new Error("\u015Eifreleme anahtar\u0131 32 baytl\u0131k base64 olmal\u0131");
      return crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
        "encrypt",
        "decrypt"
      ]);
    })();
    keyPromise.catch(() => keyPromise = null);
  }
  return keyPromise;
}
async function encrypt(plain, aad) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({
    name: "AES-GCM",
    iv,
    additionalData: new TextEncoder().encode(aad)
  }, await encKey(), new TextEncoder().encode(plain));
  return {
    ciphertext: b64(new Uint8Array(ct)),
    iv: b64(iv)
  };
}
async function decrypt(ciphertext, iv, aad) {
  const pt = await crypto.subtle.decrypt({
    name: "AES-GCM",
    iv: unb64(iv),
    additionalData: new TextEncoder().encode(aad)
  }, await encKey(), unb64(ciphertext));
  return new TextDecoder().decode(pt);
}
async function loadKeys(userId) {
  const { data, error } = await admin.from("wt_keys").select("provider,ciphertext,iv").eq("user_id", userId);
  if (error) throw error;
  const out = {};
  for (const r of data || []) out[r.provider] = await decrypt(r.ciphertext, r.iv, `${userId}:${r.provider}`);
  return out;
}
function errMsg(e) {
  const m = e instanceof Error ? e.message : String(e);
  return m.length > 400 ? m.slice(0, 400) + "\u2026" : m;
}
async function sha256(s) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [
    ...new Uint8Array(h)
  ].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function normalizeUrl(u) {
  try {
    const x = new URL(u.trim());
    if (x.protocol !== "http:" && x.protocol !== "https:") return null;
    x.hash = "";
    x.hostname = x.hostname.toLowerCase().replace(/^www\./, "");
    for (const k of [
      ...x.searchParams.keys()
    ]) if (/^(utm_|fbclid|gclid|yclid|mc_|ref$|ref_src$)/i.test(k)) x.searchParams.delete(k);
    x.searchParams.sort();
    if (x.pathname !== "/") x.pathname = x.pathname.replace(/\/+$/, "");
    return x.toString().replace(/^http:/, "https:");
  } catch {
    return null;
  }
}
async function fetchT(url, init = {}, ms = 3e4) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    return await fetch(url, {
      ...init,
      signal: ac.signal
    });
  } catch (e) {
    if (ac.signal.aborted) throw new Error(`Zaman a\u015F\u0131m\u0131 (${Math.round(ms / 1e3)} sn)`);
    throw e;
  } finally {
    clearTimeout(t);
  }
}

// _shared/ai.ts
var AI_TIMEOUT = 1e5;
async function readErr(r, who) {
  const t = await r.text().catch(() => "");
  let m = t;
  try {
    const j = JSON.parse(t);
    m = j.error?.message || j.message || t;
  } catch {
  }
  if (r.status === 401 || r.status === 403) throw new Error(`${who}: anahtar ge\xE7ersiz ya da yetkisiz (${r.status})`);
  if (r.status === 429) throw new Error(`${who}: istek s\u0131n\u0131r\u0131 ya da bakiye yetersiz (429). ${m}`.slice(0, 300));
  throw new Error(`${who} ${r.status}: ${m}`.slice(0, 300));
}
async function listModels(p, key) {
  if (p === "claude") {
    const r2 = await fetchT("https://api.anthropic.com/v1/models?limit=100", {
      headers: {
        "x-api-key": key,
        "anthropic-version": "2023-06-01"
      }
    }, 2e4);
    if (!r2.ok) await readErr(r2, "Anthropic");
    const j2 = await r2.json();
    return (j2.data || []).filter((m) => m.capabilities?.server_tools?.web_search?.supported !== false).map((m) => m.id);
  }
  if (p === "openai") {
    const r2 = await fetchT("https://api.openai.com/v1/models", {
      headers: {
        Authorization: `Bearer ${key}`
      }
    }, 2e4);
    if (!r2.ok) await readErr(r2, "OpenAI");
    const j2 = await r2.json();
    return (j2.data || []).filter((m) => /^(gpt-|o\d)/.test(m.id) && !/(audio|realtime|tts|transcribe|image|embedding|search-api|instruct|codex|moderation|-\d{4}-\d{2}-\d{2}$)/.test(m.id)).sort((a, b) => (b.created || 0) - (a.created || 0)).map((m) => m.id);
  }
  const r = await fetchT("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", {
    headers: {
      "x-goog-api-key": key
    }
  }, 2e4);
  if (!r.ok) await readErr(r, "Gemini");
  const j = await r.json();
  const ids = (j.models || []).filter((m) => (m.supportedGenerationMethods || []).includes("generateContent")).map((m) => String(m.name).replace(/^models\//, "")).filter((id) => id.startsWith("gemini-") && !/(image|tts|embedding|live|audio|robotics|computer-use|native)/.test(id));
  const ver = (s) => Number((s.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
  return ids.sort((a, b) => ver(b) - ver(a) || a.localeCompare(b));
}
function defaultModel(p, ids) {
  if (!ids.length) return null;
  const pick = (re, not) => ids.find((id) => re.test(id) && !(not && not.test(id)));
  if (p === "claude") return pick(/haiku/) || pick(/sonnet/) || ids[0];
  if (p === "openai") return pick(/^gpt-\d[\d.]*-mini$/) || pick(/mini/, /(nano|chat|preview|audio|realtime)/) || pick(/^gpt-/) || ids[0];
  return pick(/flash/, /(lite|preview|exp|thinking)/) || pick(/flash/) || ids[0];
}
async function ask(p, key, model, o) {
  if (p === "claude") return askClaude(key, model, o);
  if (p === "openai") return askOpenAI(key, model, o);
  return askGemini(key, model, o);
}
async function askClaude(key, model, o) {
  const tools = o.webSearch ? [
    {
      type: "web_search_20250305",
      name: "web_search",
      max_uses: 2,
      ...o.allowedDomains?.length ? {
        allowed_domains: o.allowedDomains
      } : {}
    }
  ] : void 0;
  const messages = [
    {
      role: "user",
      content: o.prompt
    }
  ];
  const usage = {
    input: 0,
    output: 0,
    searches: 0
  };
  for (let i = 0; i < 3; i++) {
    const r = await fetchT("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        model,
        max_tokens: 4096,
        system: o.system,
        messages,
        ...tools ? {
          tools
        } : {}
      })
    }, AI_TIMEOUT);
    if (!r.ok) await readErr(r, "Anthropic");
    const j = await r.json();
    const u = j.usage || {};
    usage.input += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    usage.output += u.output_tokens || 0;
    usage.searches += u.server_tool_use?.web_search_requests || 0;
    if (j.stop_reason === "pause_turn") {
      messages.push({
        role: "assistant",
        content: j.content
      });
      continue;
    }
    return {
      text: (j.content || []).filter((b) => b.type === "text").map((b) => b.text).join(""),
      usage
    };
  }
  throw new Error("Anthropic: arama tamamlanamad\u0131 (pause_turn)");
}
async function askOpenAI(key, model, o) {
  const tools = o.webSearch ? [
    {
      type: "web_search",
      ...o.allowedDomains?.length ? {
        filters: {
          allowed_domains: o.allowedDomains
        }
      } : {}
    }
  ] : void 0;
  const r = await fetchT("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model,
      instructions: o.system,
      input: o.prompt,
      ...tools ? {
        tools
      } : {},
      max_output_tokens: 8e3
    })
  }, AI_TIMEOUT);
  if (!r.ok) await readErr(r, "OpenAI");
  const j = await r.json();
  const usage = {
    input: j.usage?.input_tokens || 0,
    output: j.usage?.output_tokens || 0,
    searches: (j.output || []).filter((x) => x.type === "web_search_call").length
  };
  const text = j.output_text || (j.output || []).filter((x) => x.type === "message").flatMap((x) => x.content || []).filter((c) => c.type === "output_text").map((c) => c.text).join("");
  return {
    text,
    usage
  };
}
async function askGemini(key, model, o) {
  const prompt = o.webSearch && o.allowedDomains?.length ? `${o.prompt}

ARAMA KISITI: Yaln\u0131zca \u015Fu alan adlar\u0131ndaki sayfalar\u0131 kullan (aramalarda site: operat\xF6r\xFC kullan): ${o.allowedDomains.join(", ")}` : o.prompt;
  const r = await fetchT(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: {
      "x-goog-api-key": key,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      systemInstruction: {
        parts: [
          {
            text: o.system
          }
        ]
      },
      contents: [
        {
          role: "user",
          parts: [
            {
              text: prompt
            }
          ]
        }
      ],
      ...o.webSearch || o.urlContext ? {
        tools: [
          ...o.urlContext ? [
            {
              url_context: {}
            }
          ] : [],
          ...o.webSearch ? [
            {
              google_search: {}
            }
          ] : []
        ]
      } : {},
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: 8192
      }
    })
  }, AI_TIMEOUT);
  if (!r.ok) await readErr(r, "Gemini");
  const j = await r.json();
  const c = j.candidates?.[0];
  if (!c) throw new Error(`Gemini: yan\u0131t yok${j.promptFeedback?.blockReason ? " (" + j.promptFeedback.blockReason + ")" : ""}`);
  const m = j.usageMetadata || {};
  const usage = {
    input: (m.promptTokenCount || 0) + (m.toolUsePromptTokenCount || 0),
    output: (m.candidatesTokenCount || 0) + (m.thoughtsTokenCount || 0),
    searches: (c.groundingMetadata?.webSearchQueries || []).length
  };
  const fetched = (c.urlContextMetadata?.urlMetadata || c.url_context_metadata?.url_metadata || []).map((u) => {
    const status = String(u.urlRetrievalStatus || u.url_retrieval_status || "");
    return {
      url: String(u.retrievedUrl || u.retrieved_url || ""),
      ok: /SUCCESS/.test(status),
      status
    };
  });
  return {
    text: (c.content?.parts || []).map((x) => x.text || "").join(""),
    usage,
    fetched
  };
}
function parseItems(text) {
  const tries = [];
  const fence = [
    ...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)
  ].map((m) => m[1]);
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
    } catch {
    }
  }
  throw new Error("Model ge\xE7erli JSON d\xF6nd\xFCrmedi");
}

// _shared/push.ts
import webpush from "npm:web-push@3.6.7";
var vapidP = null;
function getVapid() {
  if (!vapidP) {
    vapidP = (async () => {
      const pub = Deno.env.get("VAPID_PUBLIC_KEY"), priv = Deno.env.get("VAPID_PRIVATE_KEY");
      const v = pub && priv ? {
        publicKey: pub,
        privateKey: priv
      } : JSON.parse(await vaultSecret("wt_vapid", () => JSON.stringify(webpush.generateVAPIDKeys())));
      webpush.setVapidDetails(Deno.env.get("VAPID_SUBJECT") || "https://quartzlab.github.io/site-takip/", v.publicKey, v.privateKey);
      return v;
    })();
    vapidP.catch(() => vapidP = null);
  }
  return vapidP;
}
async function pushToUser(userId, p) {
  await getVapid();
  const { data: subs } = await admin.from("wt_push_subs").select("id,endpoint,p256dh,auth").eq("user_id", userId);
  let sent = 0;
  await Promise.all((subs || []).map(async (s) => {
    try {
      await webpush.sendNotification({
        endpoint: s.endpoint,
        keys: {
          p256dh: s.p256dh,
          auth: s.auth
        }
      }, JSON.stringify(p), {
        TTL: 60 * 60 * 24,
        urgency: "normal",
        topic: (p.tag || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || void 0
      });
      sent++;
    } catch (e) {
      if (e?.statusCode === 404 || e?.statusCode === 410) await admin.from("wt_push_subs").delete().eq("id", s.id);
      else console.error("push", e?.statusCode, e?.body || e?.message);
    }
  }));
  return sent;
}

// _shared/site.ts
var PRIVATE = /^(localhost|.*\.local|.*\.internal|0\.0\.0\.0|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[?::1\]?|\[?f[cd][0-9a-f]{2}:|metadata\.google)/i;
function safeUrl(input) {
  let s = input.trim();
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  const u = new URL(s);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("Yaln\u0131zca http/https adresleri");
  if (PRIVATE.test(u.hostname) || /^\d+$/.test(u.hostname) || !u.hostname.includes(".")) throw new Error(`\u0130zin verilmeyen adres: ${u.hostname}`);
  if (u.port && ![
    "80",
    "443"
  ].includes(u.port)) throw new Error(`\u0130zin verilmeyen port: ${u.port}`);
  return u;
}
var domainOf = (input) => safeUrl(input).hostname.replace(/^www\./, "");
function decodeEntities(s) {
  return s.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}
var clean = (s) => decodeEntities(s.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
async function digestPage(input) {
  let url = safeUrl(input);
  try {
    let r = null;
    for (let hop = 0; hop < 4; hop++) {
      r = await fetchT(url.toString(), {
        redirect: "manual",
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; SiteTakipBot/1.0)",
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5",
          "Accept-Language": "tr,en;q=0.8"
        }
      }, 2e4);
      if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
        url = safeUrl(new URL(r.headers.get("location"), url).toString());
        continue;
      }
      break;
    }
    if (!r || !r.ok) return {
      url: url.toString(),
      ok: false,
      error: `HTTP ${r?.status}`,
      text: "",
      links: []
    };
    const ct = r.headers.get("content-type") || "";
    if (!/html|xml|text/.test(ct)) return {
      url: url.toString(),
      ok: false,
      error: `Desteklenmeyen i\xE7erik: ${ct}`,
      text: "",
      links: []
    };
    const html = (await r.text()).slice(0, 2e6);
    if (/<(rss|feed)[\s>]/i.test(html.slice(0, 2e3))) {
      const items = [
        ...html.matchAll(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi)
      ].slice(0, 60).map((m) => {
        const b = m[0];
        const title2 = clean((b.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]?.replace(/<!\[CDATA\[|\]\]>/g, "") || "");
        const link = (b.match(/<link[^>]*href="([^"]+)"/i) || [])[1] || clean((b.match(/<link[^>]*>([\s\S]*?)<\/link>/i) || [])[1] || "");
        const date = clean((b.match(/<(pubDate|updated|published|dc:date)[^>]*>([\s\S]*?)<\/\1>/i) || [])[2] || "");
        const desc = clean(((b.match(/<(description|summary|content)[^>]*>([\s\S]*?)<\/\1>/i) || [])[2] || "").replace(/<!\[CDATA\[|\]\]>/g, "")).slice(0, 300);
        return {
          title: title2,
          link,
          date,
          desc
        };
      });
      return {
        url: url.toString(),
        ok: true,
        title: "RSS ak\u0131\u015F\u0131",
        text: items.map((i) => `- ${i.title} | ${i.date} | ${i.link}
  ${i.desc}`).join("\n").slice(0, 2e4),
        links: items.filter((i) => i.link).map((i) => ({
          href: i.link,
          text: i.title
        }))
      };
    }
    const title = clean((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "");
    const body = html.replace(/<(script|style|noscript|svg|template|iframe)[\s\S]*?<\/\1>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ");
    const seen = /* @__PURE__ */ new Set();
    const links = [];
    for (const m of body.matchAll(/<a\b[^>]*href\s*=\s*["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
      try {
        const href = new URL(decodeEntities(m[1]), url).toString();
        if (!/^https?:/.test(href) || seen.has(href)) continue;
        const text2 = clean(m[2]).slice(0, 160);
        if (text2.length < 3) continue;
        seen.add(href);
        links.push({
          href,
          text: text2
        });
        if (links.length >= 300) break;
      } catch {
      }
    }
    const main = (body.match(/<(main|article)[\s>][\s\S]*<\/\1>/i) || [
      body
    ])[0];
    const text = clean(main.replace(/<\/(p|div|li|h\d|tr|br)>/gi, "\n")).slice(0, 15e3);
    return {
      url: url.toString(),
      ok: true,
      title,
      text,
      links
    };
  } catch (e) {
    return {
      url: url.toString(),
      ok: false,
      error: e instanceof Error ? e.message : String(e),
      text: "",
      links: []
    };
  }
}
async function resolveRedirect(u) {
  try {
    const x = new URL(u);
    if (!/vertexaisearch\.cloud\.google\.com|grounding-api-redirect/.test(x.href)) return u;
    const r = await fetchT(u, {
      redirect: "manual"
    }, 8e3);
    return r.headers.get("location") || u;
  } catch {
    return u;
  }
}

// _shared/scan.ts
var NAMES = {
  claude: "Claude",
  openai: "OpenAI",
  gemini: "Gemini"
};
var SYSTEM = `Sen bir web takip asistan\u0131s\u0131n. G\xF6revin, kullan\u0131c\u0131n\u0131n takip etti\u011Fi konu ve/veya sitelerde kullan\u0131c\u0131n\u0131n \xF6l\xE7\xFCt\xFCne UYAN i\xE7erikleri bulup listelemek.
Kurallar:
- Yaln\u0131zca \xF6l\xE7\xFCte ger\xE7ekten uyan, kendi sayfas\u0131/URL'si olan somut i\xE7erikleri listele (haber, ilan, duyuru, \xFCr\xFCn, yaz\u0131 vb.). Ana sayfa, kategori sayfas\u0131, etiket sayfas\u0131 listeleme.
- URL'yi asla uydurma. Yaln\u0131zca arama sonu\xE7lar\u0131nda veya verilen sayfa i\xE7eri\u011Finde g\xF6rd\xFC\u011F\xFCn tam adresleri kullan.
- "Daha \xF6nce bulunanlar" listesindeki adresleri tekrar verme.
- Ba\u011Flant\u0131 metni \xF6l\xE7\xFCt\xFC de\u011Ferlendirmeye yetmiyorsa ve \xF6l\xE7\xFCte uyma ihtimali makulse listele; \xF6zette hangi \u015Fart\u0131n ilan metninden kontrol edilmesi gerekti\u011Fini yaz.
- Uyan bir \u015Fey yoksa bo\u015F liste d\xF6nd\xFCr. Az ama do\u011Fru sonu\xE7, \xE7ok ama alakas\u0131z sonu\xE7tan iyidir.
- En fazla 15 \xF6\u011Fe. \xD6zetler T\xFCrk\xE7e, en fazla 2 c\xFCmle; \xF6l\xE7\xFCte neden uydu\u011Funu belirt.
- \xC7\u0131kt\u0131 olarak YALNIZCA \u015Fu JSON'u ver, ba\u015Fka metin yazma:
{"items":[{"title":"...","url":"https://...","summary":"...","date":"i\xE7erikteki tarih ya da bo\u015F","source":"site ad\u0131"}]}`;
function buildPrompt(t, newLinks, blocked, seen, webSearch, firstRun) {
  const today = (/* @__PURE__ */ new Date()).toLocaleDateString("tr-TR", {
    timeZone: "Europe/Istanbul",
    day: "numeric",
    month: "long",
    year: "numeric"
  });
  const parts = [
    `Bug\xFCn\xFCn tarihi: ${today}`,
    `Takip ad\u0131: ${t.name}`
  ];
  if (t.topic?.trim()) parts.push(`Konu: ${t.topic.trim()}`);
  parts.push(`\xD6l\xE7\xFCt/filtre: ${t.filter?.trim() || "(\xF6zel \xF6l\xE7\xFCt yok; konuyla do\u011Frudan ilgili, yeni i\xE7erikler)"}`);
  if (t.sites.length) parts.push(`Takip edilen siteler: ${t.sites.join(", ")}`);
  if (blocked.length) parts.push(`Eri\u015Filemeyen siteler (bunlarla s\u0131n\u0131rl\u0131 kalma): ${blocked.join(", ")}`);
  if (newLinks.length) {
    parts.push(`
### ${firstRun ? "Sitelerdeki ba\u011Flant\u0131lar" : "Sitelerde son taramadan beri YEN\u0130 \xE7\u0131kan ba\u011Flant\u0131lar"} (metin -> adres)`);
    parts.push(newLinks.map((l) => `- ${l.text} -> ${l.href}`).join("\n"));
  }
  if (seen.length) parts.push(`
Daha \xF6nce bulunanlar (tekrar verme):
${seen.join("\n")}`);
  parts.push(webSearch ? newLinks.length ? "\nYukar\u0131daki ba\u011Flant\u0131lar\u0131 \xF6l\xE7\xFCte g\xF6re de\u011Ferlendir; ayr\u0131ca konuyla ilgili g\xFCncel i\xE7erik i\xE7in k\u0131sa bir web aramas\u0131 yap." : "\nG\xFCncel i\xE7erikleri bulmak i\xE7in web aramas\u0131 yap." : "\nYaln\u0131zca yukar\u0131daki ba\u011Flant\u0131lar\u0131 \xF6l\xE7\xFCte g\xF6re de\u011Ferlendir; web aramas\u0131 yapma.");
  return parts.join("\n");
}
var G_LIST_SYSTEM = `Sen bir web takip asistan\u0131s\u0131n. G\xF6revin, verilen liste sayfalar\u0131ndaki tekil i\xE7erik ba\u011Flant\u0131lar\u0131n\u0131 (ilan, duyuru, haber vb.) \xE7\u0131karmak ve ba\u015Fl\u0131\u011F\u0131na bakarak kullan\u0131c\u0131n\u0131n \xF6l\xE7\xFCt\xFCne kesinlikle UYMAYANLARI i\u015Faretlemek.
Kurallar:
- Men\xFC, kategori, ar\u015Fiv, sayfalama, ileti\u015Fim gibi gezinme ba\u011Flant\u0131lar\u0131n\u0131 alma.
- Adresleri sayfada ge\xE7ti\u011Fi gibi, karakteri karakterine aynen kopyala; g\xF6reli adresleri sayfan\u0131n adresine g\xF6re tam adrese \xE7evir. Asla adres uydurma.
- "eleme": yaln\u0131zca ba\u015Fl\u0131ktan \xF6l\xE7\xFCte uymayaca\u011F\u0131 a\xE7\u0131k\xE7a belliyse true (\xF6r. farkl\u0131 meslek/kadro, farkl\u0131 \xF6\u011Frenim d\xFCzeyi). Emin de\u011Filsen false.
- \xC7\u0131kt\u0131 olarak YALNIZCA \u015Fu JSON'u ver: {"links":[{"url":"https://...","title":"kurum + kadro + tarih","eleme":false}]}`;
var G_EVAL_SYSTEM = `Sen bir web takip asistan\u0131s\u0131n. Verilen her adresi a\xE7 (PDF olabilir), i\xE7eri\u011Fin \u015Fartlar\u0131n\u0131 oku ve kullan\u0131c\u0131n\u0131n \xF6l\xE7\xFCt\xFCne/profiline uyup uymad\u0131\u011F\u0131n\u0131 de\u011Ferlendir.
Kurallar:
- Uyanlar\u0131 listele. \u015Eartlardan biri belirsizse ama uyma ihtimali makulse de listele ve \xF6zette hangi \u015Fart\u0131n kontrol edilmesi gerekti\u011Fini yaz.
- A\xE7\u0131k\xE7a uymayanlar\u0131 listeleme.
- "url" alan\u0131na sana verilen adresi aynen yaz.
- \xD6zet T\xFCrk\xE7e, en fazla 2 c\xFCmle: neden uygun oldu\u011Fu ve varsa son ba\u015Fvuru tarihi.
- \xC7\u0131kt\u0131 olarak YALNIZCA \u015Fu JSON'u ver: {"items":[{"title":"...","url":"https://...","summary":"...","date":"son ba\u015Fvuru tarihi ya da bo\u015F","source":"kurum ad\u0131"}]}`;
function parseObj(text, key) {
  const tries = [
    ...[
      ...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)
    ].map((m) => m[1]).reverse()
  ];
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a >= 0 && b > a) tries.push(text.slice(a, b + 1));
  for (const t of tries) {
    try {
      const v = JSON.parse(t.trim());
      if (v && Array.isArray(v[key])) return v[key];
    } catch {
    }
  }
  throw new Error("Model ge\xE7erli JSON d\xF6nd\xFCrmedi");
}
async function geminiSites(t, key, model, criteria, ourLinks, blockedUrls, seenSet, usage, errors) {
  const add = (u) => {
    usage.input += u.input;
    usage.output += u.output;
    usage.searches += u.searches;
  };
  const out = {
    items: [],
    seen: [],
    anyOk: false
  };
  let listed = [];
  if (blockedUrls.length) {
    const r = await ask("gemini", key, model, {
      system: G_LIST_SYSTEM,
      webSearch: false,
      urlContext: true,
      prompt: `\xD6l\xE7\xFCt: ${criteria}

\u015Eu sayfalar\u0131 a\xE7 ve ba\u011Flant\u0131lar\u0131 \xE7\u0131kar:
${blockedUrls.join("\n")}`
    });
    add(r.usage);
    if (r.fetched?.length && !r.fetched.some((f) => f.ok)) {
      throw new Error(`Gemini de sayfay\u0131 a\xE7amad\u0131 (${r.fetched.map((f) => f.status.replace("URL_RETRIEVAL_STATUS_", "")).join(", ")})`);
    }
    const fetchInfo = (r.fetched || []).map((f) => `${f.url || "?"}: ${f.status.replace("URL_RETRIEVAL_STATUS_", "") || "?"}`).join(", ") || "durum bilgisi yok";
    console.log(JSON.stringify({
      step: "gemini-liste",
      target: t.id,
      fetched: fetchInfo,
      text: r.text.slice(0, 3e3)
    }));
    let rawLinks = [];
    try {
      rawLinks = parseObj(r.text, "links");
    } catch {
      throw new Error(`Gemini liste cevab\u0131 okunamad\u0131 (${fetchInfo}): ${r.text.slice(0, 300)}`);
    }
    if (!rawLinks.length) errors.push(`Gemini sayfay\u0131 okudu ama ilan ba\u011Flant\u0131s\u0131 \xE7\u0131karamad\u0131 (${fetchInfo}). Cevap: ${r.text.slice(0, 300)}`);
    for (const l of rawLinks) {
      if (!l || typeof l.url !== "string") continue;
      let abs = l.url;
      try {
        abs = new URL(l.url, blockedUrls[0]).toString();
      } catch {
        continue;
      }
      const norm = normalizeUrl(abs);
      if (!norm) continue;
      listed.push({
        url: abs,
        title: String(l.title || "").slice(0, 200),
        eleme: !!l.eleme,
        norm,
        hash: await sha256(norm)
      });
    }
    out.anyOk = true;
  }
  if (ourLinks?.length) {
    const r = await ask("gemini", key, model, {
      system: G_LIST_SYSTEM,
      webSearch: false,
      prompt: `\xD6l\xE7\xFCt: ${criteria}

Ba\u011Flant\u0131lar (metin -> adres). Bunlar\u0131 aynen kullan, yeni adres ekleme:
${ourLinks.map((l) => `- ${l.text} -> ${l.href}`).join("\n")}`
    });
    add(r.usage);
    const byNorm = new Map(ourLinks.map((l) => [
      l.norm,
      l
    ]));
    const flagged = /* @__PURE__ */ new Map();
    for (const l of parseObj(r.text, "links")) {
      const n = typeof l?.url === "string" ? normalizeUrl(l.url) : null;
      if (n && byNorm.has(n)) flagged.set(n, !!l.eleme);
    }
    for (const l of ourLinks) listed.push({
      url: l.href,
      title: l.text,
      eleme: flagged.get(l.norm) ?? true,
      norm: l.norm,
      hash: l.hash
    });
    out.anyOk = true;
  }
  if (blockedUrls.length) console.log(JSON.stringify({
    step: "gemini-sayim",
    target: t.id,
    listed: listed.length,
    sample: listed.slice(0, 5).map((l) => l.url)
  }));
  const fresh = [
    ...new Map(listed.filter((l) => !seenSet.has(l.hash)).map((l) => [
      l.norm,
      l
    ])).values()
  ];
  const eliminated = fresh.filter((l) => l.eleme);
  out.seen.push(...eliminated.map((l) => l.hash));
  const candidates = fresh.filter((l) => !l.eleme);
  if (!candidates.length) return out;
  const batches = [
    candidates.slice(0, 8),
    candidates.slice(8, 16)
  ].filter((b) => b.length);
  if (candidates.length > 16) errors.push(`${candidates.length - 16} aday ilan bir sonraki taramaya b\u0131rak\u0131ld\u0131`);
  await Promise.all(batches.map(async (batch) => {
    try {
      const r = await ask("gemini", key, model, {
        system: G_EVAL_SYSTEM,
        webSearch: false,
        urlContext: true,
        prompt: `\xD6l\xE7\xFCt/profil: ${criteria}

\u015Eu adresleri a\xE7 ve de\u011Ferlendir:
${batch.map((l) => `- ${l.title} -> ${l.url}`).join("\n")}`
      });
      add(r.usage);
      const failed = (r.fetched || []).filter((f) => !f.ok).length;
      if (failed) errors.push(`Gemini ${failed} ilan\u0131 a\xE7amad\u0131`);
      console.log(JSON.stringify({
        step: "gemini-degerlendirme",
        target: t.id,
        fetched: r.fetched,
        text: r.text.slice(0, 2e3)
      }));
      const byNorm = new Map(batch.map((l) => [
        l.norm,
        l
      ]));
      for (const it of parseObj(r.text, "items")) {
        const n = typeof it?.url === "string" ? normalizeUrl(it.url) : null;
        const src = n ? byNorm.get(n) : void 0;
        if (!src) continue;
        out.items.push({
          ...it,
          url: src.url,
          title: it.title || src.title
        });
      }
      out.seen.push(...batch.map((l) => l.hash));
    } catch (e) {
      errors.push(`Gemini (ilan okuma): ${errMsg(e)}`);
    }
  }));
  return out;
}
async function scanTarget(t) {
  const errors = [];
  const startedAt = (/* @__PURE__ */ new Date()).toISOString();
  const usage = {
    input: 0,
    output: 0,
    searches: 0
  };
  try {
    const [{ data: prof }, keys, { data: prev }, { data: seenRows }] = await Promise.all([
      admin.from("wt_profiles").select("models").eq("user_id", t.user_id).single(),
      loadKeys(t.user_id),
      admin.from("wt_results").select("url").eq("target_id", t.id).order("created_at", {
        ascending: false
      }).limit(30),
      admin.from("wt_seen").select("url_hash").eq("target_id", t.id).limit(1e4)
    ]);
    const models = prof?.models || {};
    const providers = t.providers.filter((p) => {
      if (!keys[p]) {
        errors.push(`${NAMES[p]} anahtar\u0131 kay\u0131tl\u0131 de\u011Fil`);
        return false;
      }
      if (!models[p]) {
        errors.push(`${NAMES[p]} i\xE7in model se\xE7ilmemi\u015F`);
        return false;
      }
      return true;
    });
    if (!providers.length) throw new Error(errors.join("; ") || "Kullan\u0131labilir AI yok");
    const pages = await Promise.all(t.sites.map(digestPage));
    const blocked = [];
    const blockedUrls = [];
    const geminiSiteMode = t.providers.includes("gemini") && providers.includes("gemini") && t.sites.length > 0;
    for (const p of pages) {
      if (p.ok) continue;
      blockedUrls.push(p.url);
      const host = (() => {
        try {
          return new URL(p.url).hostname;
        } catch {
          return p.url;
        }
      })();
      blocked.push(host);
      if (geminiSiteMode && /HTTP 40[13]/.test(p.error || "")) continue;
      errors.push(/HTTP 40[13]/.test(p.error || "") ? `${host} sunucumuzdan gelen iste\u011Fi engelledi (${p.error}).${geminiSiteMode ? " Sayfa Gemini \xFCzerinden a\xE7\u0131ld\u0131." : t.topic?.trim() ? " Bu site yerine konuyla a\xE7\u0131k web aramas\u0131 yap\u0131ld\u0131." : ""}` : `${host} \xE7ekilemedi (${p.error})`);
    }
    const thinPage = (p) => !p.ok || p.text.length < 400 && p.links.length < 10;
    const usable = pages.filter((p) => !thinPage(p));
    if (geminiSiteMode) {
      for (const p of pages) if (p.ok && thinPage(p)) blockedUrls.push(p.url);
    }
    const okDomains = [
      ...new Set(pages.filter((p) => p.ok).map((p) => {
        try {
          return domainOf(p.url);
        } catch {
          return "";
        }
      }).filter(Boolean))
    ];
    const allDomains = [
      ...new Set(t.sites.map((s) => {
        try {
          return domainOf(s);
        } catch {
          return "";
        }
      }).filter(Boolean))
    ];
    const hasTopic = !!t.topic?.trim();
    const domains = hasTopic ? okDomains : allDomains;
    const webSearch = hasTopic || !t.sites.length || pages.some(thinPage);
    const linkMap = /* @__PURE__ */ new Map();
    for (const p of usable) for (const l of p.links) {
      const norm = normalizeUrl(l.href);
      if (norm && !linkMap.has(norm)) linkMap.set(norm, {
        href: l.href,
        text: l.text,
        norm,
        hash: await sha256(norm)
      });
    }
    const seenSet = new Set((seenRows || []).map((r) => r.url_hash));
    const firstRun = seenSet.size === 0;
    const newLinks = [
      ...linkMap.values()
    ].filter((l) => !seenSet.has(l.hash)).slice(0, 150);
    const pageLinks = new Set(linkMap.keys());
    const otherProviders = geminiSiteMode ? providers.filter((p) => p !== "gemini") : providers;
    const needOthers = otherProviders.length > 0 && (webSearch || newLinks.length > 0);
    const needGemini = geminiSiteMode && (blockedUrls.length > 0 || newLinks.length > 0);
    if (!needOthers && !needGemini) {
      await admin.from("wt_targets").update({
        last_run_at: startedAt,
        last_new_count: 0,
        last_tokens: 0,
        last_searches: 0,
        last_skipped: true,
        last_error: errors.length ? "Uyar\u0131: " + errors.join(" | ").slice(0, 900) : null
      }).eq("id", t.id);
      return {
        newCount: 0,
        errors,
        pushed: 0
      };
    }
    const prompt = buildPrompt(t, newLinks, blocked, (prev || []).map((r) => r.url), webSearch, firstRun);
    let anyOk = false;
    const extraSeen = [];
    const criteria = [
      t.topic?.trim() ? `Konu: ${t.topic.trim()}` : "",
      t.filter?.trim() || "(\xF6zel \xF6l\xE7\xFCt yok)"
    ].filter(Boolean).join(" | ");
    const merged = /* @__PURE__ */ new Map();
    const mergeItem = (p, it, real) => {
      const norm = normalizeUrl(real);
      if (!norm) return;
      const cur = merged.get(norm);
      if (cur) {
        if (!cur.found_by.includes(p)) cur.found_by.push(p);
        return;
      }
      merged.set(norm, {
        url: real.trim().slice(0, 2e3),
        norm,
        title: String(it.title || "").slice(0, 300) || null,
        summary: String(it.summary || "").slice(0, 1e3) || null,
        published_at: String(it.date || "").slice(0, 60) || null,
        source: String(it.source || new URL(norm).hostname).slice(0, 120),
        found_by: [
          p
        ]
      });
    };
    const jobs = [];
    if (needGemini) jobs.push((async () => {
      try {
        const g = await geminiSites(t, keys.gemini, models.gemini, criteria, newLinks.length ? newLinks : null, blockedUrls, seenSet, usage, errors);
        if (g.anyOk) anyOk = true;
        extraSeen.push(...g.seen);
        for (const it of g.items) mergeItem("gemini", it, it.url);
      } catch (e) {
        errors.push(`Gemini: ${errMsg(e)}`);
      }
    })());
    if (needOthers) jobs.push(...otherProviders.map(async (p) => {
      try {
        const { text, usage: u } = await ask(p, keys[p], models[p], {
          system: SYSTEM,
          prompt,
          webSearch,
          allowedDomains: domains
        });
        usage.input += u.input;
        usage.output += u.output;
        usage.searches += u.searches;
        anyOk = true;
        for (const it of parseItems(text).slice(0, 20)) {
          if (!it || typeof it.url !== "string") continue;
          const real = p === "gemini" ? await resolveRedirect(it.url) : it.url;
          const norm = normalizeUrl(real);
          if (!norm) continue;
          if (!hasTopic && domains.length) {
            const host = new URL(norm).hostname;
            if (!domains.some((d) => host === d || host.endsWith("." + d))) continue;
            if (!webSearch && pageLinks.size && !pageLinks.has(norm)) continue;
          }
          const cur = merged.get(norm);
          if (cur) {
            if (!cur.found_by.includes(p)) cur.found_by.push(p);
            continue;
          }
          merged.set(norm, {
            url: real.trim().slice(0, 2e3),
            norm,
            title: String(it.title || "").slice(0, 300) || null,
            summary: String(it.summary || "").slice(0, 1e3) || null,
            published_at: String(it.date || "").slice(0, 60) || null,
            source: String(it.source || new URL(norm).hostname).slice(0, 120),
            found_by: [
              p
            ]
          });
        }
      } catch (e) {
        errors.push(`${NAMES[p]}: ${errMsg(e)}`);
      }
    }));
    await Promise.all(jobs);
    const seenHashes = new Set(extraSeen);
    if (anyOk && needOthers) for (const l of linkMap.values()) seenHashes.add(l.hash);
    if (anyOk && seenHashes.size) {
      const seenNow = [
        ...seenHashes
      ].map((h) => ({
        target_id: t.id,
        url_hash: h
      }));
      for (let i = 0; i < seenNow.length; i += 500) {
        await admin.from("wt_seen").upsert(seenNow.slice(i, i + 500), {
          onConflict: "target_id,url_hash",
          ignoreDuplicates: true
        });
      }
    }
    const rows = await Promise.all([
      ...merged.values()
    ].map(async (m) => ({
      user_id: t.user_id,
      target_id: t.id,
      url: m.url,
      url_hash: await sha256(m.norm),
      title: m.title,
      summary: m.summary,
      published_at: m.published_at,
      source: m.source,
      found_by: m.found_by
    })));
    let inserted = [];
    if (rows.length) {
      const { data, error } = await admin.from("wt_results").upsert(rows, {
        onConflict: "target_id,url_hash",
        ignoreDuplicates: true
      }).select("id,title");
      if (error) throw error;
      inserted = data || [];
    }
    let pushed = 0;
    if (t.notify && inserted.length) {
      try {
        pushed = await pushToUser(t.user_id, {
          title: `${t.name}: ${inserted.length} yeni sonu\xE7`,
          body: inserted.slice(0, 3).map((r) => "\u2022 " + (r.title || "Ba\u015Fl\u0131ks\u0131z")).join("\n"),
          url: `./#sonuclar?t=${t.id}`,
          tag: `t${t.id}`
        });
      } catch (e) {
        errors.push(`Bildirim: ${errMsg(e)}`);
      }
    }
    const allFailed = !anyOk && !merged.size && errors.some((e) => /^(Claude|OpenAI|Gemini)/.test(e));
    const tokens = usage.input + usage.output;
    await admin.from("wt_targets").update({
      last_run_at: startedAt,
      last_new_count: inserted.length,
      last_tokens: tokens,
      last_searches: usage.searches,
      last_skipped: false,
      last_error: errors.length ? (allFailed ? "" : "Uyar\u0131: ") + errors.join(" | ").slice(0, 900) : null
    }).eq("id", t.id);
    if (tokens) await admin.rpc("wt_add_usage", {
      p_id: t.id,
      p_tokens: tokens
    });
    return {
      newCount: inserted.length,
      errors,
      pushed
    };
  } catch (e) {
    const m = errMsg(e);
    const tokens = usage.input + usage.output;
    await admin.from("wt_targets").update({
      last_run_at: startedAt,
      last_error: m,
      last_new_count: 0,
      last_tokens: tokens,
      last_skipped: false
    }).eq("id", t.id);
    if (tokens) await admin.rpc("wt_add_usage", {
      p_id: t.id,
      p_tokens: tokens
    });
    return {
      newCount: 0,
      errors: [
        m
      ],
      pushed: 0
    };
  }
}

// account/index.ts
var HttpErr = class extends Error {
  status;
  extra;
  constructor(status, msg, extra = {}) {
    super(msg), this.status = status, this.extra = extra;
  }
};
var isProvider = (p) => PROVIDERS.includes(p);
function claims(token) {
  try {
    return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
  } catch {
    return {};
  }
}
async function authUser(req) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data.user) throw new HttpErr(401, "Oturum ge\xE7ersiz, yeniden giri\u015F yap.");
  const verified = (data.user.factors || []).some((f) => f.status === "verified");
  if (verified && claims(token).aal !== "aal2") throw new HttpErr(401, "Do\u011Frulama kodu gerekli.", {
    mfa_required: true
  });
  return data.user;
}
async function profile(userId, email) {
  let { data } = await admin.from("wt_profiles").select("*").eq("user_id", userId).maybeSingle();
  if (!data) {
    ({ data } = await admin.from("wt_profiles").insert({
      user_id: userId,
      email
    }).select("*").single());
  }
  return data;
}
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, {
    headers: cors(req)
  });
  if (req.method !== "POST") return json(req, {
    error: "POST bekleniyor"
  }, 405);
  try {
    const user = await authUser(req);
    const body = await req.json().catch(() => ({}));
    const prof = await profile(user.id, user.email);
    if (body.action === "status") {
      const [{ data: keys }, { count }] = await Promise.all([
        admin.from("wt_keys").select("provider").eq("user_id", user.id),
        admin.from("wt_push_subs").select("id", {
          count: "exact",
          head: true
        }).eq("user_id", user.id)
      ]);
      const has = Object.fromEntries(PROVIDERS.map((p2) => [
        p2,
        (keys || []).some((k) => k.provider === p2)
      ]));
      return json(req, {
        approved: prof.approved,
        is_admin: !!prof.is_admin,
        keys: has,
        models: prof.models,
        model_cache: prof.model_cache,
        push_devices: count || 0,
        vapid_public: await getVapid().then((v) => v.publicKey).catch(() => null)
      });
    }
    if (!prof.approved) throw new HttpErr(403, "Hesab\u0131n hen\xFCz onaylanmad\u0131.");
    const p = body.provider;
    switch (body.action) {
      case "save_key": {
        if (!isProvider(p)) throw new HttpErr(400, "Ge\xE7ersiz sa\u011Flay\u0131c\u0131");
        const key = String(body.api_key || "").trim();
        if (key.length < 20 || key.length > 300 || /\s/.test(key)) throw new HttpErr(400, "Anahtar bi\xE7imi hatal\u0131.");
        const ids = await listModels(p, key);
        if (!ids.length) throw new HttpErr(400, "Anahtar ge\xE7erli ama kullan\u0131labilir model bulunamad\u0131.");
        const enc = await encrypt(key, `${user.id}:${p}`);
        const { error } = await admin.from("wt_keys").upsert({
          user_id: user.id,
          provider: p,
          ...enc,
          created_at: (/* @__PURE__ */ new Date()).toISOString()
        });
        if (error) throw error;
        const models = {
          ...prof.models
        };
        if (!models[p] || !ids.includes(models[p])) models[p] = defaultModel(p, ids);
        await admin.from("wt_profiles").update({
          models,
          model_cache: {
            ...prof.model_cache,
            [p]: ids.slice(0, 80)
          }
        }).eq("user_id", user.id);
        return json(req, {
          ok: true,
          model: models[p],
          models: ids.slice(0, 80)
        });
      }
      case "delete_key": {
        if (!isProvider(p)) throw new HttpErr(400, "Ge\xE7ersiz sa\u011Flay\u0131c\u0131");
        await admin.from("wt_keys").delete().eq("user_id", user.id).eq("provider", p);
        return json(req, {
          ok: true
        });
      }
      case "refresh_models": {
        if (!isProvider(p)) throw new HttpErr(400, "Ge\xE7ersiz sa\u011Flay\u0131c\u0131");
        const key = (await loadKeys(user.id))[p];
        if (!key) throw new HttpErr(400, "\xD6nce anahtar\u0131 kaydet.");
        const ids = await listModels(p, key);
        await admin.from("wt_profiles").update({
          model_cache: {
            ...prof.model_cache,
            [p]: ids.slice(0, 80)
          }
        }).eq("user_id", user.id);
        return json(req, {
          ok: true,
          models: ids.slice(0, 80)
        });
      }
      case "set_model": {
        if (!isProvider(p)) throw new HttpErr(400, "Ge\xE7ersiz sa\u011Flay\u0131c\u0131");
        const m = String(body.model || "");
        if (!(prof.model_cache?.[p] || []).includes(m)) throw new HttpErr(400, "Bu model listede yok. Listeyi yenile.");
        await admin.from("wt_profiles").update({
          models: {
            ...prof.models,
            [p]: m
          }
        }).eq("user_id", user.id);
        return json(req, {
          ok: true
        });
      }
      case "push_subscribe": {
        const s = body.subscription || {};
        const endpoint = String(s.endpoint || "");
        if (!/^https:\/\//.test(endpoint) || endpoint.length > 1e3 || !s.keys?.p256dh || !s.keys?.auth) throw new HttpErr(400, "Ge\xE7ersiz abonelik");
        const { error } = await admin.from("wt_push_subs").upsert({
          user_id: user.id,
          endpoint,
          p256dh: String(s.keys.p256dh),
          auth: String(s.keys.auth),
          ua: String(body.ua || "").slice(0, 200)
        }, {
          onConflict: "endpoint"
        });
        if (error) throw error;
        return json(req, {
          ok: true
        });
      }
      case "push_unsubscribe": {
        await admin.from("wt_push_subs").delete().eq("user_id", user.id).eq("endpoint", String(body.endpoint || ""));
        return json(req, {
          ok: true
        });
      }
      case "push_test": {
        const n = await pushToUser(user.id, {
          title: "Site Takip",
          body: "Bildirimler \xE7al\u0131\u015F\u0131yor.",
          url: "./#sonuclar",
          tag: "test"
        });
        if (!n) throw new HttpErr(400, "Kay\u0131tl\u0131 cihaz yok ya da g\xF6nderim ba\u015Far\u0131s\u0131z.");
        return json(req, {
          ok: true,
          sent: n
        });
      }
      case "scan_now": {
        const { data: t } = await admin.from("wt_targets").select("*").eq("id", Number(body.id)).eq("user_id", user.id).maybeSingle();
        if (!t) throw new HttpErr(404, "Takip bulunamad\u0131");
        if (t.last_run_at && Date.now() - new Date(t.last_run_at).getTime() < 6e4) throw new HttpErr(429, "Bu takip az \xF6nce tarand\u0131. Bir dakika sonra tekrar dene.");
        await admin.from("wt_targets").update({
          next_run_at: new Date(Date.now() + t.interval_min * 6e4).toISOString(),
          last_run_at: (/* @__PURE__ */ new Date()).toISOString()
        }).eq("id", t.id);
        const r = await scanTarget(t);
        return json(req, {
          ok: true,
          new: r.newCount,
          errors: r.errors
        });
      }
      // ---------- Yönetim (yalnızca yönetici) ----------
      case "admin_users": {
        if (!prof.is_admin) throw new HttpErr(403, "Bu i\u015Flem i\xE7in y\xF6netici olmal\u0131s\u0131n.");
        const { data, error } = await admin.from("wt_profiles").select("user_id,email,approved,is_admin,created_at").order("created_at", {
          ascending: false
        }).limit(500);
        if (error) throw error;
        const { data: tc } = await admin.from("wt_targets").select("user_id");
        const counts = {};
        for (const r of tc || []) counts[r.user_id] = (counts[r.user_id] || 0) + 1;
        return json(req, {
          users: (data || []).map((u) => ({
            ...u,
            targets: counts[u.user_id] || 0
          }))
        });
      }
      case "admin_set": {
        if (!prof.is_admin) throw new HttpErr(403, "Bu i\u015Flem i\xE7in y\xF6netici olmal\u0131s\u0131n.");
        const uid = String(body.user_id || "");
        if (!uid) throw new HttpErr(400, "Kullan\u0131c\u0131 se\xE7ilmedi");
        if (uid === user.id) throw new HttpErr(400, "Kendi yetkini buradan de\u011Fi\u015Ftiremezsin.");
        const upd = {};
        if (typeof body.approved === "boolean") upd.approved = body.approved;
        if (typeof body.is_admin === "boolean") upd.is_admin = body.is_admin;
        if (!Object.keys(upd).length) throw new HttpErr(400, "De\u011Fi\u015Fiklik yok");
        if (upd.approved === false) upd.is_admin = false;
        const { data, error } = await admin.from("wt_profiles").update(upd).eq("user_id", uid).select("user_id,approved,is_admin").maybeSingle();
        if (error) throw error;
        if (!data) throw new HttpErr(404, "Kullan\u0131c\u0131 bulunamad\u0131");
        return json(req, {
          ok: true,
          user: data
        });
      }
      default:
        throw new HttpErr(400, "Bilinmeyen i\u015Flem");
    }
  } catch (e) {
    if (e instanceof HttpErr) return json(req, {
      error: e.message,
      ...e.extra
    }, e.status);
    console.error(e);
    return json(req, {
      error: errMsg(e)
    }, 400);
  }
});
