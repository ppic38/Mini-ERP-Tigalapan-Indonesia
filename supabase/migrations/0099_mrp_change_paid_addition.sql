-- 0099 (2026-12-10, owner): Tambah warna di Perubahan MRP kini punya dua jenis.
--   * Belum dibayar: menunggu persetujuan SCM02, lalu Procurement membuat PO lewat alur PO biasa.
--   * Sudah dibayar: TANPA persetujuan; Procurement mencatat PO baru (pilih supplier + entitas), PV, dan bukti bayar
--     di halaman Paying Voucher, wadah "Tambahan warna sudah dibayar". PO itu langsung disetujui dan PV-nya langsung lunas.
-- Kolom `change_request_id` menandai baris material dan PO Material yang berasal dari tambahan sudah dibayar, supaya
-- wadahnya terpisah dari PO biasa. Kosong = data biasa (semua data lama).
-- Hanya MENAMBAH kolom (aman dijalankan berulang, tidak mengubah data yang ada). Jalankan manual di Supabase SQL Editor
-- SEBELUM kodenya tayang (butuh migration 0097 sudah dijalankan).

alter table public.material_rows add column if not exists change_request_id text references public.mrp_change_requests(id) on delete set null;
alter table public.material_pos add column if not exists change_request_id text references public.mrp_change_requests(id) on delete set null;
create index if not exists material_rows_change_request_idx on public.material_rows (change_request_id) where change_request_id is not null;
create index if not exists material_pos_change_request_idx on public.material_pos (change_request_id) where change_request_id is not null;
