-- 0096 (2026-12-05, permintaan owner): pembayaran invoice vendor produksi DIPISAH PER MRP.
-- Vendor tetap membuat SATU invoice (VINV) yang boleh menggabungkan beberapa MRP; Finance membayarnya per MRP (FAT tidak bisa membayar
-- gabungan sekaligus), masing-masing dengan tanggal bayar, penanda transaksi, dan bukti bayar sendiri. Invoice baru berstatus PAID setelah
-- semua MRP di dalamnya dibayar. Invoice satu MRP tidak memakai tabel ini (alurnya tetap seperti sebelumnya), dan invoice yang sudah lunas
-- sebelum migration ini tidak diubah (bukti lamanya berlaku untuk semua MRP di dalamnya).
-- Hanya MENAMBAH (aman dijalankan berulang, tidak mengubah data). Jalankan manual di Supabase SQL Editor SEBELUM kodenya tayang.

create table if not exists public.vendor_invoice_mrp_payments (
  invoice_id text not null references public.vendor_invoices(id) on delete cascade,
  mrp_id text not null,
  due_date date,
  txn_created_at timestamptz,
  txn_created_by text,
  paid_at date,
  paid_by text,
  bukti_bayar_at timestamptz,
  bukti_bayar_file_name text,
  primary key (invoice_id, mrp_id)
);
alter table public.vendor_invoice_mrp_payments enable row level security;

-- File bukti (data URI, bisa ratusan KB) dipisah supaya tidak ikut ter-download di setiap refresh data -- sama seperti vendor_invoice_payment_proofs.
create table if not exists public.vendor_invoice_mrp_proofs (
  invoice_id text not null references public.vendor_invoices(id) on delete cascade,
  mrp_id text not null,
  data_url text not null,
  file_name text,
  uploaded_at timestamptz not null default now(),
  primary key (invoice_id, mrp_id)
);
alter table public.vendor_invoice_mrp_proofs enable row level security;

-- MRP yang menanggung denda / reward / temuan reject (dipilih Procurement; hanya dipakai pada invoice berisi lebih dari satu MRP).
alter table public.vendor_invoice_adjustments add column if not exists mrp_id text;

-- Tabel baru ikut penanda "ada perubahan data" (migration 0049), supaya layar pengguna lain ikut menyegarkan setelah Finance membayar.
drop trigger if exists trg_bump_data_version on public.vendor_invoice_mrp_payments;
create trigger trg_bump_data_version after insert or update or delete or truncate on public.vendor_invoice_mrp_payments
  for each statement execute function public.bump_data_version();
drop trigger if exists trg_bump_data_version on public.vendor_invoice_mrp_proofs;
create trigger trg_bump_data_version after insert or update or delete or truncate on public.vendor_invoice_mrp_proofs
  for each statement execute function public.bump_data_version();
