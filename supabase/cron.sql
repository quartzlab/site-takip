-- Site Takip: zamanlayıcı
-- Migration'dan SONRA, edge function'lar deploy edildikten sonra SQL Editor'de bir kez çalıştır.
-- İki yeri doldur: PROJE_REF ve CRON_SECRET (edge function secret'ı ile aynı değer).

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Gizli değerleri Vault'ta tut (SQL geçmişinde düz metin kalmasın diye sonra bu satırları silebilirsin)
select vault.create_secret('https://PROJE_REF.supabase.co/functions/v1/scan', 'wt_scan_url');
select vault.create_secret('CRON_SECRET', 'wt_cron_secret');

-- 5 dakikada bir: zamanı gelen takipleri tara
select cron.unschedule('wt-scan') where exists (select 1 from cron.job where jobname = 'wt-scan');
select cron.schedule('wt-scan', '*/5 * * * *', $$
  select net.http_post(
    url     := (select decrypted_secret from vault.decrypted_secrets where name = 'wt_scan_url'),
    headers := jsonb_build_object(
                 'Content-Type', 'application/json',
                 'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'wt_cron_secret')),
    body    := '{}'::jsonb,
    timeout_milliseconds := 10000)
$$);

-- Günde bir: eski sonuçları buda
select cron.unschedule('wt-trim') where exists (select 1 from cron.job where jobname = 'wt-trim');
select cron.schedule('wt-trim', '17 3 * * *', $$ select public.wt_trim_results() $$);

-- Kontrol: select * from cron.job_run_details order by start_time desc limit 10;
