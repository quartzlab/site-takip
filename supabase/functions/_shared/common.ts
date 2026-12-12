import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";

export const admin: SupabaseClient = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

export type Provider = "claude" | "openai" | "gemini";
export const PROVIDERS: Provider[] = ["claude", "openai", "gemini"];

// ---------- CORS ----------
const ALLOWED = (Deno.env.get("ALLOWED_ORIGINS") || "").split(",").map((s) => s.trim()).filter(Boolean);
export function cors(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") || "";
  const allow = !ALLOWED.length ? "*" : ALLOWED.includes(origin) ? origin : ALLOWED[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}
export const json = (req: Request, body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...cors(req) } });

// ---------- Anahtar şifreleme (AES-GCM, anahtar WT_ENC_KEY secret'ında) ----------
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
let keyPromise: Promise<CryptoKey> | null = null;
function encKey(): Promise<CryptoKey> {
  if (!keyPromise) {
    const raw = unb64(Deno.env.get("WT_ENC_KEY") || "");
    if (raw.length !== 32) throw new Error("WT_ENC_KEY 32 baytlık base64 olmalı");
    keyPromise = crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  }
  return keyPromise;
}
export async function encrypt(plain: string, aad: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(aad) }, await encKey(), new TextEncoder().encode(plain));
  return { ciphertext: b64(new Uint8Array(ct)), iv: b64(iv) };
}
export async function decrypt(ciphertext: string, iv: string, aad: string) {
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv), additionalData: new TextEncoder().encode(aad) }, await encKey(), unb64(ciphertext));
  return new TextDecoder().decode(pt);
}

/** Kullanıcının kayıtlı AI anahtarlarını çözer. */
export async function loadKeys(userId: string): Promise<Partial<Record<Provider, string>>> {
  const { data, error } = await admin.from("wt_keys").select("provider,ciphertext,iv").eq("user_id", userId);
  if (error) throw error;
  const out: Partial<Record<Provider, string>> = {};
  for (const r of data || []) out[r.provider as Provider] = await decrypt(r.ciphertext, r.iv, `${userId}:${r.provider}`);
  return out;
}

export function errMsg(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.length > 400 ? m.slice(0, 400) + "…" : m;
}

export async function sha256(s: string) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Tekrarları yakalamak için URL'yi sadeleştirir. */
export function normalizeUrl(u: string): string | null {
  try {
    const x = new URL(u.trim());
    if (x.protocol !== "http:" && x.protocol !== "https:") return null;
    x.hash = "";
    x.hostname = x.hostname.toLowerCase().replace(/^www\./, "");
    for (const k of [...x.searchParams.keys()]) if (/^(utm_|fbclid|gclid|yclid|mc_|ref$|ref_src$)/i.test(k)) x.searchParams.delete(k);
    x.searchParams.sort();
    if (x.pathname !== "/") x.pathname = x.pathname.replace(/\/+$/, "");
    return x.toString().replace(/^http:/, "https:");
  } catch { return null; }
}

/** fetch + zaman aşımı */
export async function fetchT(url: string, init: RequestInit = {}, ms = 30000): Promise<Response> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try { return await fetch(url, { ...init, signal: ac.signal }); }
  catch (e) { if (ac.signal.aborted) throw new Error(`Zaman aşımı (${Math.round(ms / 1000)} sn)`); throw e; }
  finally { clearTimeout(t); }
}
