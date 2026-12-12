import webpush from "npm:web-push@3.6.7";
import { admin, vaultSecret } from "./common.ts";

type Vapid = { publicKey: string; privateKey: string };
let vapidP: Promise<Vapid> | null = null;

/** VAPID anahtarları: env'de varsa onlar, yoksa Vault'ta ilk kullanımda üretilir. */
export function getVapid(): Promise<Vapid> {
  if (!vapidP) {
    vapidP = (async () => {
      const pub = Deno.env.get("VAPID_PUBLIC_KEY"), priv = Deno.env.get("VAPID_PRIVATE_KEY");
      const v: Vapid = pub && priv
        ? { publicKey: pub, privateKey: priv }
        : JSON.parse((await vaultSecret("wt_vapid", () => JSON.stringify(webpush.generateVAPIDKeys())))!);
      webpush.setVapidDetails(Deno.env.get("VAPID_SUBJECT") || "https://quartzlab.github.io/site-takip/", v.publicKey, v.privateKey);
      return v;
    })();
    vapidP.catch(() => (vapidP = null));
  }
  return vapidP;
}

export type PushPayload = { title: string; body: string; url?: string; tag?: string };

/** Kullanıcının tüm cihazlarına bildirim yollar; ölü abonelikleri siler. Gönderilen cihaz sayısını döner. */
export async function pushToUser(userId: string, p: PushPayload): Promise<number> {
  await getVapid();
  const { data: subs } = await admin.from("wt_push_subs").select("id,endpoint,p256dh,auth").eq("user_id", userId);
  let sent = 0;
  await Promise.all((subs || []).map(async (s) => {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify(p),
        { TTL: 60 * 60 * 24, urgency: "normal", topic: (p.tag || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || undefined },
      );
      sent++;
    } catch (e: any) {
      if (e?.statusCode === 404 || e?.statusCode === 410) await admin.from("wt_push_subs").delete().eq("id", s.id);
      else console.error("push", e?.statusCode, e?.body || e?.message);
    }
  }));
  return sent;
}
