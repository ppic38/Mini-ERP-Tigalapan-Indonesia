-- Pembatalan Close PO Material (owner 2026-12-16): tandai penutupan yang dibatalkan, riwayatnya tetap ada. Aman dijalankan berulang.
alter table public.material_po_closures
  add column if not exists reopened_at timestamptz,
  add column if not exists reopened_by text;
