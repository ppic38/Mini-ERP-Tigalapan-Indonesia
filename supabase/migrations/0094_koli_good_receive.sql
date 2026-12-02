-- Good Receive Warehouse (owner 2026-12-02): langkah KONFIRMASI BARANG TIBA di Warehouse, terpisah dari "Bongkar Koli".
--
-- Alur baru di Warehouse > Penerimaan: (1) Good Receive = Warehouse menandai koli sudah tiba fisik di gudang (boleh per koli, boleh tanggal tiba
-- yang sudah lewat); (2) Bongkar Koli (warehouse_receipts, tidak berubah) HANYA boleh sesudah semua koli resi itu Good Receive. Status "GR DC" di
-- Tracking Item / status alur / export persediaan kini mengikuti Good Receive (bukan lagi Bongkar), supaya barang yang sudah tiba tidak menggantung
-- di "Delivery FG" selama Bongkar masih menunggu syarat invoice / ongkir.
--
-- Hanya MENAMBAH kolom nullable di delivery_kolis (aman dijalankan sebelum kode baru tayang; kode lama mengabaikan kolom ini).
alter table public.delivery_kolis add column if not exists gr_at timestamptz;   -- tanggal koli tiba di Warehouse (tanggal polos disimpan pukul 12:00 UTC supaya tanggal lokal tidak bergeser)
alter table public.delivery_kolis add column if not exists gr_by text;          -- nama pelaku Warehouse (atau penanda migrasi)
alter table public.delivery_kolis add column if not exists gr_note text;        -- catatan opsional

-- Resi yang SUDAH dibongkar sebelum langkah Good Receive ada dianggap sudah Good Receive pada tanggal bongkarnya.
-- (Kode juga memakai tanggal bongkar sebagai cadangan kalau kolom ini kosong; backfill ini supaya data konsisten,
--  termasuk kalau suatu hari bongkar dibatalkan Sysadmin: barangnya tetap tercatat sudah tiba.)
update public.delivery_kolis k
   set gr_at = r.received_at,
       gr_by = 'Migrasi (sudah dibongkar sebelum Good Receive)'
  from public.warehouse_receipt_kolis rk
  join public.warehouse_receipts r on r.id = rk.warehouse_receipt_id
 where rk.delivery_koli_id = k.id
   and k.gr_at is null;
