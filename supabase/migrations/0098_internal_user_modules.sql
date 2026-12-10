-- 0094 (2026-12-09, owner: "satu username (satu akun) bisa akses beberapa modul sekaligus, dan diatur
-- apakah hanya bisa create / read / update / delete -- yang atur Sysadmin").
--
-- `internal_user_modules`: izin per akun bernama (internal_role_users, migration 0060) per modul.
-- Satu akun tetap punya SATU modul induk (kolom `role` di internal_role_users) -- baris di sini
-- MENAMBAH modul lain dan/atau MEMBATASI izin (C/R/U/D) di modul mana pun, termasuk modul induknya.
--   * Tidak ada baris untuk modul induk  = akses PENUH di modul induk (perilaku lama, tidak berubah).
--   * Baris modul lain                   = akun itu ikut masuk ke modul tsb dengan izin di baris itu.
--   * can_read = false                   = akun TIDAK masuk modul itu sama sekali (tidak ikut sesi login).
--   * can_create/can_update/can_delete   = dicek server pada tiap aksi tulis (lihat lib/auth/perms.ts).
-- Akun UTAMA modul (password bersama) dan Sysadmin TIDAK terpengaruh sama sekali.
-- Aman dijalankan ulang. Kode tetap jalan kalau migration belum dijalankan (akun bernama = perilaku lama).
create table if not exists public.internal_user_modules (
  user_id text not null references public.internal_role_users(id) on delete cascade,
  role text not null,
  can_create boolean not null default true,
  can_read boolean not null default true,
  can_update boolean not null default true,
  can_delete boolean not null default true,
  updated_at timestamptz not null default now(),
  primary key (user_id, role)
);
create index if not exists internal_user_modules_user_idx on public.internal_user_modules(user_id);

alter table public.internal_user_modules enable row level security;
drop policy if exists "service role full access" on public.internal_user_modules;
create policy "service role full access" on public.internal_user_modules for all
  using (auth.role() = 'service_role') with check (auth.role() = 'service_role');

-- Tabel akun/izin tidak boleh terbaca akun baca-saja mitra (pola sama tabel kredensial lain).
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'partner_ro') then
    execute 'revoke all on public.internal_user_modules from partner_ro';
  end if;
end $$;
