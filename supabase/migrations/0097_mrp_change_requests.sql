-- 0097 (2026-12-08, permintaan owner): perubahan MRP yang sudah berjalan diajukan PPIC lewat aplikasi (bukan SQL), disetujui SCM02, dan dicatat dari-apa-ke-apa.
-- Dua jenis: TAMBAH_WARNA (warna baru, disematkan ke PO yang ada bila bisa) dan UBAH_RASIO (rasio aduan untuk roll yang belum di-resting).
-- Hanya MENAMBAH tabel (aman dijalankan berulang, tidak mengubah data yang ada). Jalankan manual di Supabase SQL Editor SEBELUM kodenya tayang.

create table if not exists public.mrp_change_requests (
  id text primary key,
  mrp_id text not null references public.mrp(id) on delete cascade,
  jenis text not null check (jenis in ('TAMBAH_WARNA', 'UBAH_RASIO')),
  -- DRAFT: baru dibuat, lampiran sedang diunggah. WAITING_SCM: menunggu SCM02. APPROVED / REJECTED: sudah diputuskan. WITHDRAWN: ditarik PPIC.
  status text not null default 'DRAFT' check (status in ('DRAFT', 'WAITING_SCM', 'APPROVED', 'REJECTED', 'WITHDRAWN')),
  alasan text not null default '',
  -- Isi permintaan (warna, aduan, rasio, supplier, entitas, konfirmasi vendor) dan ringkasan terbaca "dari apa ke apa".
  payload jsonb not null default '{}'::jsonb,
  ringkasan jsonb not null default '[]'::jsonb,
  created_by text,
  created_at timestamptz not null default now(),
  decided_by text,
  decided_at timestamptz,
  decision_note text,
  applied_at timestamptz,
  -- Laporan penerapan: PO mana yang disematkan, warna mana yang masuk alur PO biasa, dst.
  apply_report jsonb not null default '[]'::jsonb
);
create index if not exists mrp_change_requests_mrp_idx on public.mrp_change_requests (mrp_id, created_at desc);
-- Satu MRP hanya boleh punya satu permintaan terbuka (draf atau menunggu SCM02) pada satu waktu, supaya perubahan tidak saling menimpa.
create unique index if not exists mrp_change_requests_one_open on public.mrp_change_requests (mrp_id) where status in ('DRAFT', 'WAITING_SCM');
alter table public.mrp_change_requests enable row level security;

-- Lampiran (invoice supplier, bukti bayar, bukti konfirmasi vendor) dipisah supaya tidak ikut ter-download di setiap refresh data.
create table if not exists public.mrp_change_files (
  id bigint generated always as identity primary key,
  cr_id text not null references public.mrp_change_requests(id) on delete cascade,
  kind text not null check (kind in ('INVOICE', 'BUKTI_BAYAR', 'KONFIRMASI')),
  file_name text,
  data_url text not null,
  uploaded_at timestamptz not null default now()
);
create index if not exists mrp_change_files_cr_idx on public.mrp_change_files (cr_id);
alter table public.mrp_change_files enable row level security;
