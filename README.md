# Site Takip

Kullanıcı bir konu ve/veya site seçer, ölçütünü yazar. Seçtiği yapay zekâlar (Claude, OpenAI, Gemini) takibi belirlenen aralıkla tarar. Yeni sonuçlar tabloya eklenir, istenirse telefona/bilgisayara push bildirimi gider.

- **Arayüz:** `index.html` + `app.js` (GitHub Pages'te çalışan PWA; iPhone'da ana ekrana eklenince bildirim alır)
- **Sunucu:** Supabase (giriş, veritabanı, edge function, cron)
- **Anahtarlar:** Her kullanıcı kendi AI anahtarını girer; AES-GCM ile şifrelenip saklanır, istemci okuyamaz.

## Nasıl tarar

| Girdi | Davranış |
|---|---|
| Sadece konu | AI kendi web aramasıyla arar |
| Sadece site | Sayfa (ya da RSS) sunucuda çekilir, AI içeriği ölçüte göre süzer. Sayfa boş gelirse (JS ile yüklenen siteler, bot koruması) aynı alan adında web aramasına geçer |
| Konu + site | Sayfa çekilir, ayrıca konu yalnızca o sitelerde aranır |

Birden fazla AI seçilirse paralel çalışırlar, sonuçlar URL'ye göre birleşir ve "Bulan" sütununda hangisinin bulduğu görünür. Aynı URL aynı takipte ikinci kez eklenmez.

## Kurulum

Gerekenler: [Supabase CLI](https://supabase.com/docs/guides/cli), Node.js (VAPID anahtarı üretmek için).

### 1. Supabase projesi
Yeni proje aç (bölge: Frankfurt). **Settings → API** sayfasından `Project URL` içindeki proje kimliğini (PROJE_REF) ve `anon` anahtarını not et.

### 2. Veritabanı
SQL Editor'de `supabase/migrations/20261212000000_init.sql` dosyasının içeriğini çalıştır.

### 3. Gizli değerler
Elle girilecek gizli değer yok. Şifreleme anahtarı ve bildirim (VAPID) anahtarları edge function tarafından ilk kullanımda üretilip Supabase Vault'ta (`wt_enc_key`, `wt_vapid`) saklanır. **Bu iki Vault kaydını silme**: şifreleme anahtarı giderse kayıtlı AI anahtarları çözülemez, VAPID giderse cihazların bildirimi yeniden açması gerekir.

İsteğe bağlı secret'lar: `ALLOWED_ORIGINS` (CORS; boşsa her köken), `SCAN_BATCH` (varsayılan 3), `CRON_SECRET` (tanımlanırsa cron isteğinde `x-cron-secret` başlığı zorunlu olur).

### 4. Edge function'lar
CLI ile:
```bash
supabase functions deploy account --no-verify-jwt
supabase functions deploy scan --no-verify-jwt
```
Ya da Dashboard → Edge Functions → editörle: `supabase/dist/account.ts` ve `supabase/dist/scan.ts` tek dosyalık paketlerdir. İkisinde de "Verify JWT with legacy secret" kapalı olmalı (oturum fonksiyon içinde doğrulanır). Kaynak değişince paketleri yeniden üret:
```bash
cd supabase/functions && for f in account scan; do deno bundle --external 'npm:*' -o ../dist/$f.ts $f/index.ts; done
```

### 5. Zamanlayıcı
`supabase/cron.sql` içinde proje adresini kontrol edip SQL Editor'de çalıştır. Her 5 dakikada zamanı gelen takipler taranır.

### 6. Arayüz
`index.html` (CSP satırı) ve `app.js` içindeki `PROJE_REF` ile `ANON_KEY` değerlerini değiştir:
```bash
sed -i 's/PROJE_REF/abcdefghijklmnop/g' index.html app.js
sed -i 's/"ANON_KEY"/"eyJ..."/' app.js
```
Repoyu GitHub'a gönder, **Settings → Pages → Deploy from branch (main, /root)** ile yayınla.

### 7. Auth ayarları
Supabase **Authentication → URL Configuration**: `Site URL` = Pages adresin (ör. `https://KULLANICI.github.io/site-takip/`), aynı adresi `Redirect URLs`'e de ekle.

### 8. İlk kullanıcıyı onayla
Siteye kayıt ol, sonra SQL Editor'de:
```sql
update wt_profiles set approved = true where email = 'senin@epostan.com';
```

## Kapasite ve maliyet
- Cron 5 dakikada bir en fazla 3 takip tarar (`SCAN_BATCH` secret'ı ile değişir) → saatte ~36 tarama. Ücretsiz planda edge function süresi sınırlı olduğu için bunu çok artırma.
- Her tarama, seçilen her AI için 1 istek demektir; web aramaları sağlayıcının ayrıca ücretlendirdiği bir özelliktir. 3 AI × saatte bir tarama, tek AI × günde bir taramadan ~72 kat pahalıdır.
- Takip başına en yeni 1000 sonuç tutulur (yıldızlılar hariç), eskiler gece silinir.

## Sınırlar
- Cloudflare/bot koruması olan siteler (sahibinden.com gibi) sunucudan çekilemeyebilir; bu durumda AI web aramasına düşer ve sonuçlar arama motorunun dizinine bağlı kalır.
- Gemini'nin arama aracında alan adı filtresi yok; site kısıtı isteme yazılarak uygulanır.
- iPhone'da bildirim için iOS 16.4+ ve "Ana Ekrana Ekle" şart.

## Dosyalar
```
index.html, app.js            Arayüz
sw.js, manifest.webmanifest   PWA ve push bildirimi
icons/                        Uygulama simgeleri
supabase/migrations/          Tablolar, RLS, yardımcı fonksiyonlar
supabase/cron.sql             Zamanlayıcı
supabase/functions/account    Anahtar, model, bildirim, elle tarama işlemleri
supabase/functions/scan       Cron'un çağırdığı tarayıcı
supabase/functions/_shared    Ortak kod (AI çağrıları, sayfa çekme, push, şifreleme)
```
