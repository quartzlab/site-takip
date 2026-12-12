-- Site Takip: zamanlayıcı
-- Edge function'lar deploy edildikten sonra SQL Editor'de bir kez çalıştır. ozfebclvlwgntlponlfi'i doldur.

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- 5 dakikada bir: zamanı gelen takipleri tara
select cron.unschedule('wt-scan') where exists (select 1 from cron.job where jobname = 'wt-scan');
select cron.schedule('wt-scan', '*/5 * * * *', $$
  select net.http_post(
    url     := 'https://ozfebclvlwgntlponlfi.supabase.co/functions/v1/scan',
    headers := '{"Content-Type":"application/json"}'::jsonb,
    body    := '{}'::jsonb,
    timeout_milliseconds := 10000)
$$);

-- Günde bir: eski sonuçları buda
select cron.unschedule('wt-trim') where exists (select 1 from cron.job where jobname = 'wt-trim');
select cron.schedule('wt-trim', '17 3 * * *', $$ select public.wt_trim_results(); select public.wt_trim_seen(); $$);

-- Kontrol: select * from cron.job_run_details order by start_time desc limit 10;
