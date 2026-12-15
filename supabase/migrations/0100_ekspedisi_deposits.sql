-- 0100 (2026-12-15, permintaan owner): Deposit Ekspedisi. Procurement membuat dan mengubah saldo deposit tiap ekspedisi (tambah, kurangi, atau atur ke nilai tertentu),
-- lalu satu invoice ekspedisi bisa dilunasi dengan memotong saldo itu (sebagian atau seluruhnya); sisanya, kalau ada, dibayar Finance langsung seperti biasa.
-- Saldo = jumlah baris CREDIT dikurangi jumlah baris DEBIT per ekspedisi, dihitung langsung dari ledger ini (tidak disimpan sebagai satu angka terpisah),
-- pola sama dengan vendor_deposits (migration 0018).
--   CREDIT = saldo masuk / dikoreksi naik oleh Procurement.
--   DEBIT  = saldo keluar: dikoreksi turun oleh Procurement, atau dipakai melunasi invoice ekspedisi (source_key = kunci resi invoice itu).
-- Catatan pemakaian pada invoice sendiri (depositUsed, paidVia) disimpan di jsonb delivery_kolis.ekspedisi_invoice (migration 0088), jadi tidak ada kolom baru di sana.
-- Hanya MENAMBAH (aman dijalankan berulang, tidak mengubah data). Jalankan manual di Supabase SQL Editor SEBELUM kodenya tayang.

create table if not exists public.ekspedisi_deposits (
  id text primary key,
  ekspedisi text not null,
  kind text not null check (kind in ('CREDIT', 'DEBIT')),
  amount numeric not null check (amount > 0), -- selalu POSITIF; arah efeknya ditentukan oleh kind
  source_key text,                            -- diisi untuk DEBIT pemakaian: kunci invoice ekspedisi (resi) yang dilunasi
  note text,
  created_by text,
  created_at timestamptz not null default now()
);
create index if not exists ekspedisi_deposits_ekspedisi_idx on public.ekspedisi_deposits (ekspedisi);
create index if not exists ekspedisi_deposits_source_key_idx on public.ekspedisi_deposits (source_key);
alter table public.ekspedisi_deposits enable row level security;

-- Tabel baru ikut penanda "ada perubahan data" (migration 0049), supaya layar pengguna lain ikut menyegarkan.
drop trigger if exists trg_bump_data_version on public.ekspedisi_deposits;
create trigger trg_bump_data_version after insert or update or delete or truncate on public.ekspedisi_deposits
  for each statement execute function public.bump_data_version();
