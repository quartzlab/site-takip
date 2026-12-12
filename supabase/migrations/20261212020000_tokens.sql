-- Token tasarrufu: görülen bağlantılar + kullanım sayaçları

-- Bir takipte sayfada daha önce görülmüş bağlantılar (yeni bağlantı yoksa AI çağrılmaz)
create table if not exists public.wt_seen (
  target_id bigint not null references public.wt_targets(id) on delete cascade,
  url_hash  text   not null,
  seen_at   timestamptz not null default now(),
  primary key (target_id, url_hash)
);
alter table public.wt_seen enable row level security;   -- istemci politikası yok: yalnızca edge function
revoke all on public.wt_seen from anon, authenticated;
grant all on public.wt_seen to service_role;

alter table public.wt_targets add column if not exists last_tokens   int;
alter table public.wt_targets add column if not exists last_searches int;
alter table public.wt_targets add column if not exists last_skipped  boolean not null default false;
alter table public.wt_targets add column if not exists total_tokens  bigint  not null default 0;

create or replace function public.wt_add_usage(p_id bigint, p_tokens int) returns void
language sql security definer set search_path = public as $$
  update public.wt_targets set total_tokens = total_tokens + greatest(p_tokens, 0) where id = p_id;
$$;
revoke all on function public.wt_add_usage(bigint, int) from public, anon, authenticated;
grant execute on function public.wt_add_usage(bigint, int) to service_role;

-- Eski "görüldü" kayıtlarını temizle (90 gün)
create or replace function public.wt_trim_seen() returns void
language sql security definer set search_path = public as $$
  delete from public.wt_seen where seen_at < now() - interval '90 days';
$$;
revoke all on function public.wt_trim_seen() from public, anon, authenticated;
grant execute on function public.wt_trim_seen() to service_role;

-- Gece temizliğine "görüldü" kayıtlarını da ekle
select cron.schedule('wt-trim', '17 3 * * *', $$ select public.wt_trim_results(); select public.wt_trim_seen(); $$);
