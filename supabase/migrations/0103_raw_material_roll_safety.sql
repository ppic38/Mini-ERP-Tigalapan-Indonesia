-- Safety material per roll (owner 2026-12-16, percobaan Konveksi Makassar). Aman dijalankan berulang.
-- Satu baris = satu roll yang diatur PPIC: target_mrp_id kosong = ditahan sebagai safety (tidak boleh masuk produksi);
-- terisi = disematkan ke MRP itu. Roll tanpa baris di sini tetap milik MRP pemesannya.
create table if not exists public.raw_material_roll_safety (
  invoice_id text not null references public.raw_material_invoices(id) on delete cascade,
  warna text not null,
  lengan text not null,
  roll_index integer not null,
  target_mrp_id text references public.mrp(id) on delete set null,
  reason text,
  updated_by text,
  updated_at timestamptz not null default now(),
  primary key (invoice_id, warna, lengan, roll_index)
);
alter table public.raw_material_roll_safety enable row level security;

drop trigger if exists trg_bump_data_version on public.raw_material_roll_safety;
create trigger trg_bump_data_version after insert or update or delete or truncate on public.raw_material_roll_safety
  for each statement execute function public.bump_data_version();
