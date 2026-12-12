-- Site Takip: veritabanı şeması
-- Supabase SQL Editor'de bir kez çalıştır (ya da `supabase db push`).

-- ---------- Profil ----------
create table if not exists public.wt_profiles (
  user_id     uuid primary key references auth.users(id) on delete cascade,
  email       text,
  approved    boolean not null default false,          -- yönetici onayı (SQL ile verilir)
  models      jsonb   not null default '{}'::jsonb,    -- {"claude":"model-id","openai":"...","gemini":"..."}
  model_cache jsonb   not null default '{}'::jsonb,    -- sağlayıcıdan çekilen model listeleri
  created_at  timestamptz not null default now()
);

-- Yeni kullanıcı kaydolunca profil satırı aç
create or replace function public.wt_on_signup() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.wt_profiles (user_id, email) values (new.id, new.email)
  on conflict (user_id) do nothing;
  return new;
end $$;

drop trigger if exists wt_on_signup on auth.users;
create trigger wt_on_signup after insert on auth.users
  for each row execute function public.wt_on_signup();

-- ---------- AI anahtarları (şifreli; istemci hiç okuyamaz) ----------
create table if not exists public.wt_keys (
  user_id    uuid not null references auth.users(id) on delete cascade,
  provider   text not null check (provider in ('claude','openai','gemini')),
  ciphertext text not null,
  iv         text not null,
  created_at timestamptz not null default now(),
  primary key (user_id, provider)
);

-- ---------- Takipler ----------
create table if not exists public.wt_targets (
  id             bigint generated always as identity primary key,
  user_id        uuid not null references auth.users(id) on delete cascade default auth.uid(),
  name           text not null check (char_length(name) between 1 and 120),
  topic          text check (char_length(topic) <= 1000),
  sites          text[] not null default '{}',
  filter         text check (char_length(filter) <= 2000),
  providers      text[] not null default '{claude}',
  interval_min   int  not null default 360 check (interval_min in (30,60,180,360,720,1440)),
  notify         boolean not null default true,
  active         boolean not null default true,
  last_run_at    timestamptz,
  next_run_at    timestamptz not null default now(),
  last_error     text,
  last_new_count int,
  created_at     timestamptz not null default now(),
  constraint wt_targets_has_input check (coalesce(trim(topic),'') <> '' or cardinality(sites) > 0),
  constraint wt_targets_sites_max check (cardinality(sites) <= 10),
  constraint wt_targets_providers_ok check (
    cardinality(providers) between 1 and 3
    and providers <@ array['claude','openai','gemini']::text[])
);
create index if not exists wt_targets_due on public.wt_targets (next_run_at) where active;
create index if not exists wt_targets_user on public.wt_targets (user_id);

-- ---------- Sonuçlar ----------
create table if not exists public.wt_results (
  id           bigint generated always as identity primary key,
  user_id      uuid not null references auth.users(id) on delete cascade,
  target_id    bigint not null references public.wt_targets(id) on delete cascade,
  url          text not null,
  url_hash     text not null,
  title        text,
  summary      text,
  source       text,
  published_at text,
  found_by     text[] not null default '{}',
  is_read      boolean not null default false,
  starred      boolean not null default false,
  created_at   timestamptz not null default now(),
  unique (target_id, url_hash)
);
create index if not exists wt_results_user_time on public.wt_results (user_id, created_at desc);

-- ---------- Push abonelikleri (cihaz başına bir satır) ----------
create table if not exists public.wt_push_subs (
  id         bigint generated always as identity primary key,
  user_id    uuid not null references auth.users(id) on delete cascade,
  endpoint   text not null unique,
  p256dh     text not null,
  auth       text not null,
  ua         text,
  created_at timestamptz not null default now()
);

-- ---------- Tablo yetkileri (proje "API erişimini otomatik verme" ayarı kapalı olsa da çalışsın) ----------
grant usage on schema public to anon, authenticated, service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant select, delete on public.wt_targets, public.wt_results, public.wt_push_subs to authenticated;
grant select on public.wt_profiles to authenticated;
revoke all on public.wt_keys from anon, authenticated;
revoke all on public.wt_profiles, public.wt_targets, public.wt_results, public.wt_push_subs from anon;

-- ---------- RLS ----------
alter table public.wt_profiles  enable row level security;
alter table public.wt_keys      enable row level security;
alter table public.wt_targets   enable row level security;
alter table public.wt_results   enable row level security;
alter table public.wt_push_subs enable row level security;

-- Profil: sadece kendi satırını okur; değişiklik yalnızca edge function (service role) üzerinden
drop policy if exists wt_profiles_sel on public.wt_profiles;
create policy wt_profiles_sel on public.wt_profiles for select to authenticated using (user_id = auth.uid());

-- Anahtarlar: istemciye hiçbir politika yok => okunamaz, yazılamaz

-- Takipler: onaylı kullanıcı kendi takiplerini yönetir
create or replace function public.wt_is_approved() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select approved from public.wt_profiles where user_id = auth.uid()), false)
$$;

drop policy if exists wt_targets_sel on public.wt_targets;
drop policy if exists wt_targets_ins on public.wt_targets;
drop policy if exists wt_targets_upd on public.wt_targets;
drop policy if exists wt_targets_del on public.wt_targets;
create policy wt_targets_sel on public.wt_targets for select to authenticated using (user_id = auth.uid());
create policy wt_targets_ins on public.wt_targets for insert to authenticated with check (user_id = auth.uid() and public.wt_is_approved());
create policy wt_targets_upd on public.wt_targets for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy wt_targets_del on public.wt_targets for delete to authenticated using (user_id = auth.uid());

-- İstemci çalışma durumu sütunlarını değiştiremesin
revoke insert, update on public.wt_targets from authenticated;
grant insert (name, topic, sites, filter, providers, interval_min, notify, active) on public.wt_targets to authenticated;
grant update (name, topic, sites, filter, providers, interval_min, notify, active, next_run_at) on public.wt_targets to authenticated;

-- Sonuçlar: okur, okundu/yıldız işaretler, siler; ekleme yalnızca edge function
drop policy if exists wt_results_sel on public.wt_results;
drop policy if exists wt_results_upd on public.wt_results;
drop policy if exists wt_results_del on public.wt_results;
create policy wt_results_sel on public.wt_results for select to authenticated using (user_id = auth.uid());
create policy wt_results_upd on public.wt_results for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy wt_results_del on public.wt_results for delete to authenticated using (user_id = auth.uid());
revoke insert, update on public.wt_results from authenticated;
grant update (is_read, starred) on public.wt_results to authenticated;

-- Push abonelikleri: kendi cihazlarını görür ve siler; ekleme edge function üzerinden
drop policy if exists wt_push_sel on public.wt_push_subs;
drop policy if exists wt_push_del on public.wt_push_subs;
create policy wt_push_sel on public.wt_push_subs for select to authenticated using (user_id = auth.uid());
create policy wt_push_del on public.wt_push_subs for delete to authenticated using (user_id = auth.uid());
revoke insert, update on public.wt_push_subs from authenticated;

-- next_run_at istemciden yalnızca "şimdi"ye çekilebilsin (sıra atlatma yok, geleceğe atma serbest)
create or replace function public.wt_guard_next_run() returns trigger
language plpgsql as $$
begin
  if current_user = 'authenticated' and new.next_run_at < now() - interval '1 minute' then
    new.next_run_at := now();
  end if;
  return new;
end $$;
drop trigger if exists wt_guard_next_run on public.wt_targets;
create trigger wt_guard_next_run before update on public.wt_targets
  for each row execute function public.wt_guard_next_run();

-- ---------- Zamanı gelen takipleri al (aynı anda iki çalışma aynı işi almasın) ----------
create or replace function public.wt_claim_due(n int) returns setof public.wt_targets
language plpgsql security definer set search_path = public as $$
begin
  return query
  with due as (
    select t.id from public.wt_targets t
    join public.wt_profiles p on p.user_id = t.user_id and p.approved
    where t.active and t.next_run_at <= now()
    order by t.next_run_at
    limit n
    for update of t skip locked
  )
  update public.wt_targets t
     set next_run_at = now() + make_interval(mins => t.interval_min)
    from due where t.id = due.id
  returning t.*;
end $$;
revoke all on function public.wt_claim_due(int) from public, anon, authenticated;

-- Eski sonuçları temizle (takip başına en yeni 1000 kayıt kalır)
create or replace function public.wt_trim_results() returns void
language sql security definer set search_path = public as $$
  delete from public.wt_results r using (
    select id from (
      select id, row_number() over (partition by target_id order by created_at desc) rn
      from public.wt_results where not starred
    ) x where rn > 1000
  ) old where r.id = old.id;
$$;
revoke all on function public.wt_trim_results() from public, anon, authenticated;

-- ---------- Sunucu gizli değerleri (Supabase Vault) ----------
-- Şifreleme ve bildirim anahtarları edge function tarafından ilk kullanımda üretilip burada saklanır.
-- Yalnızca service_role (edge function) çağırabilir.
create or replace function public.wt_secret(p_name text) returns text
language sql stable security definer set search_path = public, vault as $$
  select decrypted_secret from vault.decrypted_secrets where name = p_name limit 1
$$;

create or replace function public.wt_secret_init(p_name text, p_value text) returns text
language plpgsql security definer set search_path = public, vault as $$
declare v text;
begin
  if p_name not like 'wt\_%' then raise exception 'izin verilmeyen ad'; end if;
  select decrypted_secret into v from vault.decrypted_secrets where name = p_name;
  if v is null then
    begin
      perform vault.create_secret(p_value, p_name);
      v := p_value;
    exception when unique_violation then
      select decrypted_secret into v from vault.decrypted_secrets where name = p_name;
    end;
  end if;
  return v;
end $$;

revoke all on function public.wt_secret(text) from public, anon, authenticated;
revoke all on function public.wt_secret_init(text, text) from public, anon, authenticated;
grant execute on function public.wt_secret(text) to service_role;
grant execute on function public.wt_secret_init(text, text) to service_role;

grant execute on function public.wt_claim_due(int) to service_role;
grant execute on function public.wt_trim_results() to service_role;
