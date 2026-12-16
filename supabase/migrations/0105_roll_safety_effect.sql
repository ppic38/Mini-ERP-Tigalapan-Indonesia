-- Stok roll (owner 2026-12-16): catat potongan rasio MRP asal dan tambahan di MRP tujuan tiap roll supaya bisa dikembalikan.
-- Aman dijalankan berulang. Butuh tabel dari migration 0103.
alter table public.raw_material_roll_safety
  add column if not exists effect jsonb;
