-- 0095 (2026-12-03): jenis "Temuan Reject" pada denda/reward invoice vendor, plus bukti gambar dan video.
-- Hanya MENAMBAH (aman dijalankan berulang, tidak mengubah data). Jalankan manual di Supabase SQL Editor SEBELUM kodenya tayang.
-- Gambar disimpan di attachment_files (migration 0080); video di bucket Storage privat, dibuka lewat URL bertanda tangan.

alter type vendor_invoice_adjustment_kind_t add value if not exists 'TEMUAN_REJECT';

alter table public.vendor_invoice_adjustments
  add column if not exists image_count int not null default 0,
  add column if not exists video_count int not null default 0;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('adjustment-media', 'adjustment-media', false, 52428800, array['video/mp4', 'video/quicktime', 'video/webm', 'video/3gpp'])
on conflict (id) do nothing;
