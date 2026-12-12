// Cron her 5 dakikada bir çağırır. Zamanı gelen takipleri arka planda tarar.
import { admin } from "../_shared/common.ts";
import { scanTarget, type Target } from "../_shared/scan.ts";

const BATCH = Number(Deno.env.get("SCAN_BATCH") || 3);

function sameSecret(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function run() {
  const { data, error } = await admin.rpc("wt_claim_due", { n: BATCH });
  if (error) { console.error("claim", error.message); return; }
  const targets = (data || []) as Target[];
  const res = await Promise.all(targets.map(scanTarget));
  console.log(JSON.stringify({ scanned: targets.length, new: res.reduce((s, r) => s + r.newCount, 0) }));
}

Deno.serve(async (req) => {
  // CRON_SECRET tanımlıysa zorunlu. Tanımlı değilse de zararsız: yalnızca zamanı gelmiş takipler taranır.
  const secret = Deno.env.get("CRON_SECRET");
  if (secret && !sameSecret(req.headers.get("x-cron-secret") || "", secret)) {
    return new Response("forbidden", { status: 403 });
  }
  // Çağıranı bekletme: işi arka planda sürdür
  // deno-lint-ignore no-explicit-any
  (globalThis as any).EdgeRuntime?.waitUntil ? (globalThis as any).EdgeRuntime.waitUntil(run()) : await run();
  return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
});
