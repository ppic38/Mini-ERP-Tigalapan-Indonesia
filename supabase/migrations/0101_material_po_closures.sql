-- Riwayat PO Material yang ditutup / dialihkan oleh Procurement (Paying Voucher > Invoice Material).
-- Owner 2026-12-16. Aman dijalankan berulang.
create table if not exists public.material_po_closures (
  id text primary key,
  material_po_id text not null,
  mrp_id text,
  vendor_produksi text,
  supplier text,
  warna text not null,
  lengan text not null,
  rolls numeric not null default 0,
  pcs integer,
  reason text,
  new_supplier text,
  closed_by text,
  closed_at timestamptz
);
create index if not exists material_po_closures_po_idx on public.material_po_closures (material_po_id);
alter table public.material_po_closures enable row level security;

drop trigger if exists trg_bump_data_version on public.material_po_closures;
create trigger trg_bump_data_version after insert or update or delete or truncate on public.material_po_closures
  for each statement execute function public.bump_data_version();

-- Isi riwayat lama dari notifikasi "ditutup" (tanggal dan pelaku tidak pernah dicatat, jadi dibiarkan kosong).
insert into public.material_po_closures (id, material_po_id, mrp_id, vendor_produksi, supplier, warna, lengan, rolls, pcs, reason)
select 'PCL-H-' || x.id, x.g[1], p.mrp_id, p.vendor_produksi, p.supplier, x.g[2], x.g[3], x.g[4]::numeric, x.g[6]::integer, x.g[5]
from (
  select n.id,
         regexp_match(n.text, '^PO (.+?) \((.+) · (PENDEK|PANJANG)\) ditutup (?:penuh|sebagian) \((\d+) roll\) — alasan: (.*)\. PO Vendor Produksi ikut terpotong (\d+) pcs\.$') as g
  from public.notifications n
) x
left join public.material_pos p on p.id = x.g[1]
where x.g is not null
  -- Jangan isi ulang kalau aplikasi sudah mencatat sendiri (baris bertanggal): notifikasinya akan terhitung dua kali.
  and not exists (select 1 from public.material_po_closures c where c.closed_at is not null)
on conflict (id) do nothing;

-- Sama, untuk Close PO yang sisanya dialihkan ke supplier lain.
insert into public.material_po_closures (id, material_po_id, mrp_id, vendor_produksi, supplier, warna, lengan, rolls, reason, new_supplier)
select 'PCL-H-' || x.id, x.g[1], p.mrp_id, p.vendor_produksi, x.g[5], x.g[2], x.g[3], x.g[4]::numeric, x.g[7], x.g[6]
from (
  select n.id,
         regexp_match(n.text, '^PO (.+?) \((.+) · (PENDEK|PANJANG), (\d+) roll\) dialihkan dari supplier (.+) ke (.+) — alasan: (.*)\. PO material baru ') as g
  from public.notifications n
) x
left join public.material_pos p on p.id = x.g[1]
where x.g is not null
  -- Jangan isi ulang kalau aplikasi sudah mencatat sendiri (baris bertanggal): notifikasinya akan terhitung dua kali.
  and not exists (select 1 from public.material_po_closures c where c.closed_at is not null)
on conflict (id) do nothing;
