import { mrpDetailFor } from "@/lib/mrp/derive";
import type { MrpDetail } from "@/lib/mrp/store";
import type { Lengan } from "@/lib/mrp/types";

/** Pengelompokan TAMPILAN di portal Vendor Produksi (owner 2026-12-09): satu MRP dibagi per jenis produk supaya target dan hasil produksi
 *  tiap jenis terbaca sendiri-sendiri, mis. "W42 REGULER", "W42 RIB", "W42 TUNIK", "W42 KIDS". Murni tampilan: nomor PO, approval, nilai,
 *  invoice, dan perhitungan tidak berubah.
 *
 *  Pemetaan dari kategori grup lengan MRP (kolom KATEGORI Excel MRP):
 *   - COMBED 24S dan COMBED 30S -> REGULER
 *   - PANJANG + RIB (kategori yang memuat RIB) -> RIB
 *   - TUNIK 24S (memuat TUNIK) -> TUNIK
 *   - KIDS 24S (memuat KID) -> KIDS
 *  Kategori lain yang belum dipetakan (mis. WANGKI MYNO) tampil sebagai kelompok sendiri dengan nama kategorinya, supaya tidak salah digabung. */
export const JENIS_TAMPILAN_URUTAN = ["REGULER", "RIB", "TUNIK", "KIDS"] as const;

/** Jenis tampilan dari teks kategori mentah. */
export function jenisTampilanOfKategori(kategori: string | undefined | null): string {
  const k = (kategori ?? "").trim().toUpperCase();
  if (!k) return "LAINNYA";
  if (k.includes("KID")) return "KIDS";
  if (k.includes("TUNIK")) return "TUNIK";
  if (k.includes("RIB")) return "RIB";
  if (k.includes("COMBED")) return "REGULER";
  return k;
}

/** Kategori mentah satu warna·lengan di satu MRP: kategori grup lengannya; kalau grup tidak ketemu, dari akhiran nama warna (" KID", " RIB", " TUNIK"),
 *  lalu kategori MRP-nya. Urutan sama dengan itemKategoriLabel (produksiInfo.ts), tanpa mengimpor modul Excel. */
export function kategoriMentahOf(mrpId: string, warna: string, lengan: Lengan | string, mrpDetails: MrpDetail[]): string {
  const detail = mrpDetailFor(mrpId, mrpDetails);
  const fromGroup = detail?.lenganGroups.find((g) => g.warna === warna && g.lengan === lengan)?.kategori?.trim();
  if (fromGroup) return fromGroup;
  if (/\sKIDS?$/i.test(warna)) return "KIDS";
  if (/\sRIB$/i.test(warna)) return "RIB";
  if (/\sTUNIK$/i.test(warna)) return "TUNIK";
  return detail?.mrp.kategori?.trim() || "";
}

/** Jenis tampilan satu warna·lengan di satu MRP. */
export function jenisTampilanOf(mrpId: string, warna: string, lengan: Lengan | string, mrpDetails: MrpDetail[]): string {
  return jenisTampilanOfKategori(kategoriMentahOf(mrpId, warna, lengan, mrpDetails));
}

/** Judul kelompok, mis. "W42 REGULER". */
export function kelompokLabel(mrpId: string, jenis: string): string {
  return mrpId + " " + jenis;
}

/** Urutan jenis: REGULER, RIB, TUNIK, KIDS, lalu jenis lain urut abjad ("LAINNYA" paling akhir). */
export function jenisRank(jenis: string): number {
  const i = (JENIS_TAMPILAN_URUTAN as readonly string[]).indexOf(jenis);
  if (i >= 0) return i;
  return jenis === "LAINNYA" ? 1000 : 100;
}

export function compareJenis(a: string, b: string): number {
  return jenisRank(a) - jenisRank(b) || a.localeCompare(b);
}

/** Urutkan daftar menurut jenis tampilannya; urutan asli tetap di dalam satu jenis (stabil). Tidak mengubah array asli. */
export function sortByJenis<T>(items: T[], jenisOf: (item: T) => string): T[] {
  return items
    .map((item, i) => ({ item, i, j: jenisOf(item) }))
    .sort((x, y) => compareJenis(x.j, y.j) || x.i - y.i)
    .map((x) => x.item);
}
