-- Yönetici rolü: arayüzden kullanıcı onaylama
alter table public.wt_profiles add column if not exists is_admin boolean not null default false;

-- Yönetici de onaylı sayılır; onaysız yönetici olmasın
create or replace function public.wt_admin_implies_approved() returns trigger
language plpgsql as $$
begin
  if new.is_admin then new.approved := true; end if;
  return new;
end $$;
drop trigger if exists wt_admin_implies_approved on public.wt_profiles;
create trigger wt_admin_implies_approved before insert or update on public.wt_profiles
  for each row execute function public.wt_admin_implies_approved();
