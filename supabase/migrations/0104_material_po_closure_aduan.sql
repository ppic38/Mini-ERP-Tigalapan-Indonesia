-- Close PO Material ikut memotong rasio/aduan pola (owner 2026-12-16): catat potongannya supaya bisa dikembalikan. Aman dijalankan berulang.
alter table public.material_po_closures
  add column if not exists aduan_cut jsonb;
