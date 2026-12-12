// Arayüzün sunucu tarafı işlemleri: anahtarlar, modeller, push abonelikleri, elle tarama.
import { admin, cors, encrypt, errMsg, json, loadKeys, PROVIDERS, type Provider } from "../_shared/common.ts";
import { defaultModel, listModels } from "../_shared/ai.ts";
import { getVapid, pushToUser } from "../_shared/push.ts";
import { scanTarget, type Target } from "../_shared/scan.ts";

class HttpErr extends Error { constructor(public status: number, msg: string, public extra: Record<string, unknown> = {}) { super(msg); } }
const isProvider = (p: unknown): p is Provider => PROVIDERS.includes(p as Provider);

function claims(token: string): Record<string, any> {
  try { return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))); } catch { return {}; }
}

async function authUser(req: Request) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data.user) throw new HttpErr(401, "Oturum geçersiz, yeniden giriş yap.");
  // İki adımlı doğrulama açıksa aal2 iste
  const verified = (data.user.factors || []).some((f: any) => f.status === "verified");
  if (verified && claims(token).aal !== "aal2") throw new HttpErr(401, "Doğrulama kodu gerekli.", { mfa_required: true });
  return data.user;
}

async function profile(userId: string, email?: string) {
  let { data } = await admin.from("wt_profiles").select("*").eq("user_id", userId).maybeSingle();
  if (!data) { // tetikleyiciden önce açılmış hesaplar için
    ({ data } = await admin.from("wt_profiles").insert({ user_id: userId, email }).select("*").single());
  }
  return data!;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors(req) });
  if (req.method !== "POST") return json(req, { error: "POST bekleniyor" }, 405);
  try {
    const user = await authUser(req);
    const body = await req.json().catch(() => ({}));
    const prof = await profile(user.id, user.email);

    if (body.action === "status") {
      const [{ data: keys }, { count }] = await Promise.all([
        admin.from("wt_keys").select("provider").eq("user_id", user.id),
        admin.from("wt_push_subs").select("id", { count: "exact", head: true }).eq("user_id", user.id),
      ]);
      const has = Object.fromEntries(PROVIDERS.map((p) => [p, (keys || []).some((k) => k.provider === p)]));
      return json(req, {
        approved: prof.approved, is_admin: !!prof.is_admin, keys: has, models: prof.models, model_cache: prof.model_cache,
        push_devices: count || 0, vapid_public: await getVapid().then((v) => v.publicKey).catch(() => null),
      });
    }

    if (!prof.approved) throw new HttpErr(403, "Hesabın henüz onaylanmadı.");
    const p = body.provider;

    switch (body.action) {
      case "save_key": {
        if (!isProvider(p)) throw new HttpErr(400, "Geçersiz sağlayıcı");
        const key = String(body.api_key || "").trim();
        if (key.length < 20 || key.length > 300 || /\s/.test(key)) throw new HttpErr(400, "Anahtar biçimi hatalı.");
        const ids = await listModels(p, key); // geçersizse burada hata verir
        if (!ids.length) throw new HttpErr(400, "Anahtar geçerli ama kullanılabilir model bulunamadı.");
        const enc = await encrypt(key, `${user.id}:${p}`);
        const { error } = await admin.from("wt_keys").upsert({ user_id: user.id, provider: p, ...enc, created_at: new Date().toISOString() });
        if (error) throw error;
        const models = { ...prof.models };
        if (!models[p] || !ids.includes(models[p])) models[p] = defaultModel(p, ids);
        await admin.from("wt_profiles").update({ models, model_cache: { ...prof.model_cache, [p]: ids.slice(0, 80) } }).eq("user_id", user.id);
        return json(req, { ok: true, model: models[p], models: ids.slice(0, 80) });
      }
      case "delete_key": {
        if (!isProvider(p)) throw new HttpErr(400, "Geçersiz sağlayıcı");
        await admin.from("wt_keys").delete().eq("user_id", user.id).eq("provider", p);
        return json(req, { ok: true });
      }
      case "refresh_models": {
        if (!isProvider(p)) throw new HttpErr(400, "Geçersiz sağlayıcı");
        const key = (await loadKeys(user.id))[p];
        if (!key) throw new HttpErr(400, "Önce anahtarı kaydet.");
        const ids = await listModels(p, key);
        await admin.from("wt_profiles").update({ model_cache: { ...prof.model_cache, [p]: ids.slice(0, 80) } }).eq("user_id", user.id);
        return json(req, { ok: true, models: ids.slice(0, 80) });
      }
      case "set_model": {
        if (!isProvider(p)) throw new HttpErr(400, "Geçersiz sağlayıcı");
        const m = String(body.model || "");
        if (!(prof.model_cache?.[p] || []).includes(m)) throw new HttpErr(400, "Bu model listede yok. Listeyi yenile.");
        await admin.from("wt_profiles").update({ models: { ...prof.models, [p]: m } }).eq("user_id", user.id);
        return json(req, { ok: true });
      }
      case "push_subscribe": {
        const s = body.subscription || {};
        const endpoint = String(s.endpoint || "");
        if (!/^https:\/\//.test(endpoint) || endpoint.length > 1000 || !s.keys?.p256dh || !s.keys?.auth) throw new HttpErr(400, "Geçersiz abonelik");
        const { error } = await admin.from("wt_push_subs").upsert(
          { user_id: user.id, endpoint, p256dh: String(s.keys.p256dh), auth: String(s.keys.auth), ua: String(body.ua || "").slice(0, 200) },
          { onConflict: "endpoint" });
        if (error) throw error;
        return json(req, { ok: true });
      }
      case "push_unsubscribe": {
        await admin.from("wt_push_subs").delete().eq("user_id", user.id).eq("endpoint", String(body.endpoint || ""));
        return json(req, { ok: true });
      }
      case "push_test": {
        const n = await pushToUser(user.id, { title: "Site Takip", body: "Bildirimler çalışıyor.", url: "./#sonuclar", tag: "test" });
        if (!n) throw new HttpErr(400, "Kayıtlı cihaz yok ya da gönderim başarısız.");
        return json(req, { ok: true, sent: n });
      }
      case "scan_now": {
        const { data: t } = await admin.from("wt_targets").select("*").eq("id", Number(body.id)).eq("user_id", user.id).maybeSingle();
        if (!t) throw new HttpErr(404, "Takip bulunamadı");
        if (t.last_run_at && Date.now() - new Date(t.last_run_at).getTime() < 60_000) throw new HttpErr(429, "Bu takip az önce tarandı. Bir dakika sonra tekrar dene.");
        // Cron aynı anda almasın diye önce bir sonraki zamanı ileri at
        await admin.from("wt_targets").update({ next_run_at: new Date(Date.now() + t.interval_min * 60_000).toISOString(), last_run_at: new Date().toISOString() }).eq("id", t.id);
        const r = await scanTarget(t as Target);
        return json(req, { ok: true, new: r.newCount, errors: r.errors });
      }
      // ---------- Yönetim (yalnızca yönetici) ----------
      case "admin_users": {
        if (!prof.is_admin) throw new HttpErr(403, "Bu işlem için yönetici olmalısın.");
        const { data, error } = await admin.from("wt_profiles").select("user_id,email,approved,is_admin,created_at").order("created_at", { ascending: false }).limit(500);
        if (error) throw error;
        const { data: tc } = await admin.from("wt_targets").select("user_id");
        const counts: Record<string, number> = {};
        for (const r of tc || []) counts[r.user_id] = (counts[r.user_id] || 0) + 1;
        return json(req, { users: (data || []).map((u) => ({ ...u, targets: counts[u.user_id] || 0 })) });
      }
      case "admin_set": {
        if (!prof.is_admin) throw new HttpErr(403, "Bu işlem için yönetici olmalısın.");
        const uid = String(body.user_id || "");
        if (!uid) throw new HttpErr(400, "Kullanıcı seçilmedi");
        if (uid === user.id) throw new HttpErr(400, "Kendi yetkini buradan değiştiremezsin.");
        const upd: Record<string, boolean> = {};
        if (typeof body.approved === "boolean") upd.approved = body.approved;
        if (typeof body.is_admin === "boolean") upd.is_admin = body.is_admin;
        if (!Object.keys(upd).length) throw new HttpErr(400, "Değişiklik yok");
        if (upd.approved === false) upd.is_admin = false;
        const { data, error } = await admin.from("wt_profiles").update(upd).eq("user_id", uid).select("user_id,approved,is_admin").maybeSingle();
        if (error) throw error;
        if (!data) throw new HttpErr(404, "Kullanıcı bulunamadı");
        return json(req, { ok: true, user: data });
      }
      default:
        throw new HttpErr(400, "Bilinmeyen işlem");
    }
  } catch (e) {
    if (e instanceof HttpErr) return json(req, { error: e.message, ...e.extra }, e.status);
    console.error(e);
    return json(req, { error: errMsg(e) }, 400);
  }
});
