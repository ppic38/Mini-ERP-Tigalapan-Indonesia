-- 0107 (2026-12-24, owner: "akun yang bisa kasih akses juga" + "akses modul vendor, bisa diceklist vendor apa saja,
-- read atau write saja").
--
-- 1) internal_role_users.can_grant_access: akun bernama (selain Sysadmin) yang BOLEH mengatur akses akun lain.
--    Batasnya dijaga server: hanya sebatas modul/izin/vendor yang akun itu sendiri punya, tidak boleh mengubah
--    akunnya sendiri, tidak menyentuh akun Sysadmin dan akun pemberi akses lain. Hanya Sysadmin yang bisa
--    menyalakan/mematikan penanda ini.
-- 2) internal_user_vendor_access: vendor produksi yang boleh dibuka akun internal sebagai "pengawas" (tanpa password
--    vendor). can_write = false -> hanya Read (melihat); true -> Write (boleh mengerjakan aksi vendor itu).
--
-- Aman dijalankan ulang. Kode tetap jalan kalau migration belum dijalankan (fitur ini saja yang belum aktif).
alter table public.internal_role_users add column if not exists can_grant_access boolean not null default false;

create table if not exists public.internal_user_vendor_access (
  user_id text not null references public.internal_role_users(id) on delete cascade,
  vendor_id text not null references public.vendors_produksi(id) on delete cascade,
  can_write boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (user_id, vendor_id)
);
create index if not exists internal_user_vendor_access_user_idx on public.internal_user_vendor_access(user_id);

alter table public.internal_user_vendor_access enable row level security;
drop policy if exists "service role full access" on public.internal_user_vendor_access;
create policy "service role full access" on public.internal_user_vendor_access for all
  using (auth.role() = 'service_role') with check (auth.role() = 'service_role');

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'partner_ro') then
    execute 'revoke all on public.internal_user_vendor_access from partner_ro';
  end if;
end $$;
