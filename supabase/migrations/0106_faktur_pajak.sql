-- Pilihan faktur pajak (owner 2026-12-17). Dipilih Finance bersama entitas pada persetujuan PO Material (per warna), pada halaman Payment
-- untuk PV yang entitasnya dipilih di sana (PO Level 1-2), dan oleh Procurement pada PO tambahan warna sudah dibayar.
-- true = menggunakan faktur pajak, false = tidak menggunakan, NULL = belum dipilih (tidak diisi otomatis; data lama dibiarkan NULL).
alter table public.material_pos add column if not exists faktur_pajak boolean;
alter table public.material_po_color_breakdown add column if not exists faktur_pajak boolean;
alter table public.raw_material_invoices add column if not exists faktur_pajak boolean;
