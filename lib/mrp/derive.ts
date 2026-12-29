import { MATERIAL_RATE_PER_ROLL, ROLL_KG_ESTIMATE, VENDOR_PRODUKSI } from "./seed";
import type { MrpDetail, PpicApprovalStatus } from "./store";
import type { EkspedisiRateRow, HargaKainPksRow, HargaKainRow, HargaKerahMansetRow, HargaMaklonRow, HargaRibRow, ItemSellingPriceRow, KerahMansetSettingRow, SupplierRow, VendorProduksiMasterRow } from "./masterData";
import { MIGRASI_SUPPLIER } from "./migrationTypes";
import { isSplitInvoice, vendorInvoicePart, vendorInvoiceParts } from "./vendorInvoiceParts";
import { buildRollTargetIndex, rollTargetInfo, standardTargetSizes, type RollTargetIndex, type RollTargetInfo } from "./rollTarget";
import { compareTextNumeric } from "./textCompare";
import type { AduanPolaRow, ColorBreakdown, DeliveryItemKind, DeliveryKoli, DeliveryKoliItem, Lengan, LenganGroup, MaklonInvoice, MaklonPO, MaterialPO, MaterialRow, Mrp, ProductionBatch, ProductionGroupMeta, ProductionResult, ProductionResultKind, ProductionYieldResolution, RawMaterialInvoice, ShippableKind, Usia, VendorDepositEntry, VendorInvoice, VendorInvoiceAdjustmentKind, VendorInvoiceLine, WarehouseReceipt } from "./types";

export function formatRupiah(n: number) {
  return "Rp " + Math.round(n).toLocaleString("id-ID");
}

export function formatPcs(n: number) {
  return n.toLocaleString("id-ID");
}

/** Daftar nama supplier material untuk dropdown "Vendor material" saat bikin PO — digabung dari
 *  DUA sumber: nama supplier unik yang sudah ada di Master Data "Harga Kain" (sumber utama,
 *  otomatis ikut bertambah begitu import/edit Harga Kain), DITAMBAH daftar manual di tab
 *  "Supplier" (untuk supplier yang belum sempat masuk Harga Kain). Dulu dropdown ini cuma pakai
 *  daftar manual terpisah, jadi 468 baris supplier real dari import Harga Kain tidak pernah
 *  muncul di sini — bikin user bingung kenapa listnya "masih yang lama". */
export function materialSupplierNames(hargaKain: HargaKainRow[], supplierList: SupplierRow[]): string[] {
  const names = new Set<string>();
  for (const r of hargaKain) if (r.namaSupplier) names.add(r.namaSupplier);
  for (const r of supplierList) if (r.nama) names.add(r.nama);
  return Array.from(names).sort((a, b) => a.localeCompare(b, "id-ID"));
}

/** Sama seperti materialSupplierNames, tapi DIPERSEMPIT ke supplier yang benar-benar punya
 *  harga untuk `warna` tertentu di Harga Kain — supaya Procurement tidak bisa memilih kombinasi
 *  supplier+warna yang tidak ada harganya sama sekali (yang berujung PO jatuh ke fallback
 *  "Estimasi" pakai angka flat lama yang jauh di bawah harga pasar, lihat hargaKainRateInfo).
 *  Revisi 2026-09-15 (owner: "hilangkan opsi Supplier ABC/Cemerlang/Rajut Jaya"): daftar manual
 *  tab "Supplier" (tabel `suppliers`, isinya cuma data dummy seed 0002 & tab-nya sudah
 *  disembunyikan) TIDAK LAGI digabung ke sini -- sumbernya murni Harga Kain. */
export function materialSupplierNamesForWarna(hargaKain: HargaKainRow[], warna: string): string[] {
  const names = new Set<string>();
  const baseWarna = baseWarnaForKainFallback(warna);
  for (const r of hargaKain) {
    if (!r.namaSupplier) continue;
    if (normKey(r.warna) === normKey(warna)) names.add(r.namaSupplier);
    else if (baseWarna && normKey(r.warna) === normKey(baseWarna)) names.add(r.namaSupplier);
  }
  return Array.from(names).sort((a, b) => a.localeCompare(b, "id-ID"));
}

export type MaterialGroupByWarna = {
  warna: string;
  totalRoll: number;
  totalRibKg: number;
  /** Item BAGIAN 2 (Req 20) — agregat kerah/manset per warna, sama pola dengan totalRibKg. 0
   *  untuk MRP kategori selain "WANGKI MYNO". PENAMBAHAN FIELD SAJA -- filter `qtyRoll > 0` di
   *  bawah TIDAK diubah. */
  totalKerahKg: number;
  totalMansetKg: number;
  supplier: string | null;
  rowIds: string[];
};

/** Gabungkan materialRows per WARNA (bukan per warna+lengan lagi) — bahan baku dipesan dari 1
 *  supplier per warna terlepas dari lengan-nya pendek/panjang, jadi pemilihan vendor material di
 *  PO Approval juga digabung jadi 1 keputusan per warna, roll & rib kg-nya dijumlahkan. Kalau
 *  baris2 dalam 1 warna kebetulan sudah punya supplier BEDA (mis. sisa dari sebelum digabung),
 *  supplier pertama yang non-null dipakai sebagai representasi tampilan — begitu user pilih
 *  ulang, assignMaterialSupplier diterapkan ke semua rowIds sekaligus supaya konsisten lagi. */
// Owner 2026-09-16 (PO Approval terlalu panjang kalau 1 MRP campur banyak kategori kain -- warna
// "... WK MYNO"/"... 30S"/"... KID" dsb SEMUA ikut satu tabel Material tanpa pengelompokan): kategori
// TIDAK tersimpan eksplisit di MaterialRow, cuma tersirat lewat akhiran nama warna (pola yang sama
// dipakai KAIN_VARIANT_SUFFIXES di atas & data live Master Data Harga Kain) -- fungsi ini menebak
// kategori MURNI untuk pengelompokan tampilan (filter/checkbox bulk-assign), TIDAK memengaruhi
// hargaKainRateInfo atau perhitungan lain yang sudah ada.
export const MATERIAL_KATEGORI_URUTAN = ["COMBED 24S", "COMBED 30S", "KIDS 24S", "PANJANG + RIB", "TUNIK 24S", "WANGKI MYNO"] as const;
export function inferMaterialKategori(warna: string): (typeof MATERIAL_KATEGORI_URUTAN)[number] {
  const w = warna.toUpperCase();
  if (w.includes("WK MYNO") || w.includes("WANGKI")) return "WANGKI MYNO";
  if (w.includes("TUNIK")) return "TUNIK 24S";
  if (w.includes("RIB")) return "PANJANG + RIB";
  if (w.includes("KID")) return "KIDS 24S";
  if (w.includes("30S")) return "COMBED 30S";
  return "COMBED 24S";
}

export function materialGroupsByWarna(materialRows: MaterialRow[]): MaterialGroupByWarna[] {
  const map = new Map<string, MaterialGroupByWarna>();
  // Baris qtyRoll 0 = kombinasi warna+lengan placeholder dari template Excel (tidak benar-benar
  // dipesan/diproduksi di MRP ini) -- jangan sampai muncul di tabel Material Procurement atau ikut
  // memblokir "Kirim PO ke Finance" lewat gate assign-vendor, karena memang tidak ada apa-apa yang
  // perlu dipesan untuk warna itu.
  for (const m of materialRows.filter((r) => r.qtyRoll > 0)) {
    const cur = map.get(m.warna) ?? { warna: m.warna, totalRoll: 0, totalRibKg: 0, totalKerahKg: 0, totalMansetKg: 0, supplier: null, rowIds: [] };
    cur.totalRoll += m.qtyRoll;
    cur.totalRibKg += m.ribKg;
    cur.totalKerahKg += m.kerahKg;
    cur.totalMansetKg += m.mansetKg;
    if (!cur.supplier && m.supplier) cur.supplier = m.supplier;
    cur.rowIds.push(m.id);
    map.set(m.warna, cur);
  }
  // Sort eksplisit by warna -- Map insertion order sebelumnya dipakai apa adanya, yang berarti
  // urutannya cuma sama dengan urutan `materialRows` datang dari Supabase. Query-nya sendiri
  // TIDAK punya `.order()` (lihat snapshot.ts), jadi urutan fisik baris di Postgres bisa berubah
  // stelah UPDATE (mis. assignMaterialSupplierAction) -- bikin daftar warna kelihatan "acak
  // ulang" urutannya cuma karena user pilih vendor untuk satu warna. Sort di sini menjamin
  // urutan selalu sama terlepas dari urutan fetch.
  // Roll boleh pecahan (template KID 0,5 + 0,5, owner 2026-11-26): jumlah dirapikan ke 3 desimal supaya tidak tampil 0.30000000000000004.
  return Array.from(map.values())
    .map((g) => ({ ...g, totalRoll: Math.round(g.totalRoll * 1000) / 1000 }))
    .sort((a, b) => a.warna.localeCompare(b.warna));
}

/** Fitur "Bulatkan Roll" (owner 2026-09-18) -- dipakai tombol di halaman Purchase Order untuk
 *  tahu apakah ada PO Material yang MASIH pecahan (belum pernah dibulatkan) dan/atau sudah
 *  dibulatkan (bisa dikembalikan). Selalu hanya PO belum-approved, sama seperti scope
 *  roundMaterialPoRollCountsAction/revertMaterialPoRollRoundingAction sendiri di actions.ts. */
export function hasUnroundedFractionalRoll(materialPOs: MaterialPO[]): boolean {
  return materialPOs.some((p) => !p.approved && p.status !== "CANCELLED" && p.colorBreakdown.some((c) => c.originalRollCount == null && !Number.isInteger(c.rollCount)));
}
export function hasRoundedRollPendingRevert(materialPOs: MaterialPO[]): boolean {
  return materialPOs.some((p) => !p.approved && p.status !== "CANCELLED" && p.colorBreakdown.some((c) => c.originalRollCount != null));
}

// ===== Fase 2: kalkulasi PO Bahan & PO Maklon dari Master Data =====
// Menggantikan estimasi flat lama (MATERIAL_RATE_PER_ROLL/roll, VENDOR_PRODUKSI.ratePerPc/pc)
// dengan lookup ke Master Data (Harga Kain/Harga Kain PKS, Harga Maklon) yang sudah diimpor dari
// Google Sheets. Lihat lib/mrp/masterData.ts untuk penjelasan tipe & batasan scope fase ini.

function normKey(s: string): string {
  return s.trim().toUpperCase().replace(/[\s-]/g, "");
}

// Item revisi 2026-09-14 (owner: "KID/TUNIK/RIB sebenarnya bahan yang sama"): varian warna ini
// SELALU berpola "{WARNA DASAR} {AKHIRAN}" (dikonfirmasi lewat data live -- "ABU MUDA 24S KID"
// dari "ABU MUDA 24S", dst, konsisten untuk puluhan warna, TANPA pengecualian format yang
// ditemukan) -- owner konfirmasi eksplisit bahan & harganya SAMA PERSIS dengan warna dasarnya
// (termasuk RIB, BUKAN cuma KID/TUNIK). Dipakai sebagai fallback SAJA di hargaKainRateInfo &
// materialSupplierNamesForWarna di bawah -- match PERSIS untuk warna varian itu sendiri TETAP
// diutamakan kalau suatu saat ada yang menambahkannya secara eksplisit.
const KAIN_VARIANT_SUFFIXES = [" KID", " RIB", " TUNIK"];
// Item revisi 2026-09-14 (lanjutan, owner: "ada beberapa warna varian kids yang beda namanya
// dengan warna 24S biasa"): SEBAGIAN varian (dicek data live, 11 dari 64) TIDAK sekadar
// "{warna dasar} {akhiran}" -- namanya sendiri MENYIMPANG dari warna dasar yang benar-benar
// dipakai (mis. "KUNING KNR 24S KID" itu singkatan dari "KUNING KENARI 24S", "HIJAU ARMY 24S
// KID" itu Indonesia utk "ARMY GREEN 24S") -- strip akhiran otomatis TIDAK BISA menebak ini
// (butuh pengetahuan domain, bukan pola string). Dikonfirmasi SATU PER SATU oleh owner (bukan
// tebakan) -- alias EKSPLISIT ini dicek DULUAN, sebelum strip akhiran generik di bawah. Warna
// yang TIDAK ada di sini & TIDAK match strip akhiran generik (mis. "DENIM BLUE 24S KID") SENGAJA
// dibiarkan TIDAK ada fallback sama sekali (owner: "biarkan kosong") -- base-nya memang belum
// punya padanan warna 24S manapun di Master Data, jangan menebak-nebak sendiri.
// Revisi 2026-09-18 (owner: alias "FUCHSIA 24S KID" -> "FANTA 24S" sudah tidak berlaku, dihapus
// dari tabel) -- fallback generik (strip akhiran " KID") yang berlaku sekarang untuk warna ini,
// sama seperti varian lain yang tidak butuh alias eksplisit.
const KAIN_WARNA_ALIAS: Record<string, string> = {
  "BENHUR 24S KID": "BENHUR SPECIAL 24S",
  "BENHUR 24S RIB": "BENHUR SPECIAL 24S",
  "HIJAU ARMY 24S KID": "ARMY GREEN 24S",
  "KUNING KNR 24S KID": "KUNING KENARI 24S",
  "PINK SOFT 24S KID": "PINK 24S",
  "PUTIH 24S KID": "PUTIH BLUISH 24S",
  "PUTIH 24S RIB": "PUTIH BLUISH 24S",
  "MERAH 24S KID": "MERAH CABE 24S",
  "MERAH 24S RIB": "MERAH CABE 24S",
};
function baseWarnaForKainFallback(warna: string): string | null {
  const trimmed = warna.trim();
  const upper = trimmed.toUpperCase();
  const alias = KAIN_WARNA_ALIAS[upper];
  if (alias) return alias;
  // MLS (owner 2026-12-17): kainnya sama dengan warna dasarnya, harga memakai warna dasar ("HITAM MLS 24S" -> "HITAM 24S"; "HITAM MLS 24S KID" -> "HITAM 24S KID", lalu akhiran KID dilepas di panggilan berikutnya).
  // Harga MLS yang tertulis sendiri di Master Data tetap diutamakan, karena fallback ini hanya dipakai kalau tidak ada baris persis.
  const noMls = trimmed.replace(/\s+MLS\b/i, "").replace(/\s{2,}/g, " ").trim();
  if (noMls !== trimmed && noMls.length > 0) return noMls;
  for (const suf of KAIN_VARIANT_SUFFIXES) {
    if (upper.endsWith(suf)) {
      const base = trimmed.slice(0, trimmed.length - suf.length).trim();
      return base.length > 0 ? base : null;
    }
  }
  return null;
}

/** Match Harga Maklon row ke vendor key internal app (mis. "BAYU","GI-01") — cocokkan ke
 *  KODE VENDOR atau NAMA VENDOR mana saja yang match, karena sheet sumber TIDAK konsisten kolom
 *  mana yang sama dengan key app (GI-01: kodeVendor="GI-01" match; BAYU: namaVendor="BAYU"
 *  match, kodeVendor-nya malah "BY"). */
export function hargaMaklonRowMatchesVendor(row: HargaMaklonRow, vendorKey: string): boolean {
  const k = normKey(vendorKey);
  return normKey(row.kodeVendor) === k || normKey(row.namaVendor) === k;
}

function matchesLengan(tipeLengan: string, lengan: Lengan): boolean {
  const t = normKey(tipeLengan);
  return lengan === "PENDEK" ? t === "PDK" || t === "PENDEK" : t === "PJG" || t === "PANJANG";
}
// Exact-match (bukan includes) — tipeLengan seperti "Wangky PDK" jadi "WANGKYPDK" setelah
// dinormalisasi, tidak pernah persis sama dengan "PDK", jadi baris itu otomatis inert (tidak
// pernah cocok apapun) tanpa perlu ditolak eksplisit — lihat catatan di HargaMaklonRow.

/** PO/invoice bahan hasil Migrasi Data Awal (supplier "MIGRASI", lihat importMigrationAction) bukan
 *  tagihan supplier -- disaring dari layar & angka Finance dan dari alur klaim ke supplier. */
export function isSyntheticSupplier(supplier: string | undefined | null): boolean {
  return supplier === MIGRASI_SUPPLIER;
}

/** Sumber rate yang kepakai — dipakai untuk label "Standar"/"PKS" di UI (lihat
 *  maklonRateExplanation/materialRateExplanation) supaya user tahu KENAPA suatu PO dapat harga
 *  tertentu, bukan cuma angka akhirnya. "Estimasi" = tidak ada row Master Data yang cocok sama
 *  sekali, jadi jatuh ke fallback flat lama. */
export type RateSource = "PKS" | "Standar" | "Estimasi";

export type MaklonRateInfo = { rate: number; source: RateSource; cumulativeQty: number; band?: HargaMaklonRow };

/** Cari rate Harga Maklon untuk vendor+lengan+kapasitas kumulatif — pilih band PKS dengan
 *  kapasitasMin TERTINGGI yang masih terpenuhi (band paling spesifik/tinggi yang tercapai),
 *  fallback ke baris Standar vendor itu, fallback terakhir ke VENDOR_PRODUKSI.ratePerPc kalau
 *  vendor itu sama sekali tidak ada row-nya di Master Data. */
export function hargaMaklonRateInfo(hargaMaklon: HargaMaklonRow[], vendorKey: string, lengan: Lengan, cumulativeQty: number): MaklonRateInfo {
  const rows = hargaMaklon.filter((r) => hargaMaklonRowMatchesVendor(r, vendorKey) && matchesLengan(r.tipeLengan, lengan));
  const pks = rows.filter((r) => r.jenisHarga === "PKS" && cumulativeQty >= (r.kapasitasMin ?? 0) && cumulativeQty < (r.kapasitasMax ?? Infinity));
  if (pks.length > 0) {
    const best = pks.reduce((a, b) => ((b.kapasitasMin ?? 0) > (a.kapasitasMin ?? 0) ? b : a));
    return { rate: best.harga, source: "PKS", cumulativeQty, band: best };
  }
  const standar = rows.find((r) => r.jenisHarga === "Standar");
  if (standar) return { rate: standar.harga, source: "Standar", cumulativeQty, band: standar };
  return { rate: VENDOR_PRODUKSI[vendorKey]?.ratePerPc ?? 7000, source: "Estimasi", cumulativeQty };
}

/** Item revisi 2026-09-17 (owner: "kunci Harga Maklon di invoice vendor -- pakai rate Standar/PKS
 *  otomatis dari kapasitas kumulatif vendor, bukan input manual"): kapasitas kumulatif TRUE dari
 *  awal -- dijumlah dari aduanRows SEMUA MRP historis vendor ini (bukan cuma 1 PO/MRP yang sedang
 *  dilihat, beda dari cara `maklonRateExplanation` dipakai di PO Approval yang cuma estimasi per-
 *  PO) -- dikelompokkan per lengan karena tier PKS/Standar di Master Data Harga Maklon memang per
 *  tipe lengan (lihat matchesLengan). Dipakai server-side (submitResiGroupInvoiceAction) supaya
 *  rate invoice vendor produksi TIDAK BISA diketik manual lagi, sama prinsipnya dengan qty yang
 *  sudah lebih dulu tidak dipercaya dari client di action itu.
 */
export function vendorCumulativeQtyByLengan(vendorKey: string, mrpDetails: MrpDetail[]): Partial<Record<Lengan, number>> {
  const totals: Partial<Record<Lengan, number>> = {};
  for (const detail of mrpDetails) {
    for (const a of detail.aduanRows) {
      if (a.vendor !== vendorKey) continue;
      totals[a.lengan] = (totals[a.lengan] ?? 0) + a.qty;
    }
  }
  return totals;
}

/** Nama `tipeLengan` di Master Data Harga Maklon untuk kombinasi kategori MRP + lengan (revisi
 *  2026-10-30, owner: harga maklon beda per kategori DAN tipe lengan). Contoh: "COMBED 24S" PENDEK
 *  -> "PDK", "KIDS 24S" PANJANG -> "PJG KIDS", "PANJANG + RIB" -> "PJG RIB", "TUNIK 24S" -> "TUNIK",
 *  kategori WANGKI/WANGKY -> "Wangky PDK"/"Wangky PJG". Hanya dipakai untuk INFORMASI monitoring
 *  (lihat maklonKategoriBreakdown) -- perhitungan PO/invoice tetap per lengan saja. */
export function hargaMaklonTipeFor(kategori: string, lengan: Lengan): string {
  const abbr = lenganAbbr(lengan);
  const k = kategori.toUpperCase();
  if (/WANGK[IY]/.test(k)) return `Wangky ${abbr}`;
  if (/TUNIK/.test(k)) return "TUNIK";
  if (/RIB/.test(k)) return `${abbr} RIB`;
  if (/KID/.test(k)) return `${abbr} KIDS`;
  return abbr;
}

/** Sama seperti hargaMaklonRateInfo tapi kunci barisnya `tipeLengan` persis (bukan hanya PDK/PJG)
 *  -- null kalau vendor tidak punya baris PKS/Standar sama sekali untuk tipe itu. */
export function hargaMaklonRateInfoByTipe(hargaMaklon: HargaMaklonRow[], vendorKey: string, tipeLengan: string, cumulativeQty: number): MaklonRateInfo | null {
  const t = normKey(tipeLengan);
  const rows = hargaMaklon.filter((r) => hargaMaklonRowMatchesVendor(r, vendorKey) && normKey(r.tipeLengan) === t);
  const pks = rows.filter((r) => r.jenisHarga === "PKS" && cumulativeQty >= (r.kapasitasMin ?? 0) && cumulativeQty < (r.kapasitasMax ?? Infinity));
  if (pks.length > 0) {
    const best = pks.reduce((a, b) => ((b.kapasitasMin ?? 0) > (a.kapasitasMin ?? 0) ? b : a));
    return { rate: best.harga, source: "PKS", cumulativeQty, band: best };
  }
  const standar = rows.find((r) => r.jenisHarga === "Standar");
  return standar ? { rate: standar.harga, source: "Standar", cumulativeQty, band: standar } : null;
}

export type MaklonProgressStatus = "SELESAI" | "BERJALAN" | "BELUM";

export type MaklonWarnaRow = {
  warna: string;
  qty: number;
  jadi: number;
  status: MaklonProgressStatus;
};

export type MaklonKategoriRow = {
  kategori: string;
  lengan: Lengan;
  /** Target hasil jadi (dari Aduan Pola vendor ini di MRP itu). */
  qty: number;
  /** Finish Good yang sudah tercatat (Input Hasil Cutting) untuk kategori+lengan ini. */
  jadi: number;
  /** SELESAI = semua warna di baris ini sudah "Selesai Produksi" (FG terkunci) atau jadi >= target. */
  status: MaklonProgressStatus;
  /** Rincian per warna (untuk popup detail kategori). */
  warna: MaklonWarnaRow[];
  /** Tipe di Master Data yang dicocokkan (hargaMaklonTipeFor). */
  tipe: string;
  /** Harga Master Data untuk kategori+lengan ini; null = tidak ada barisnya di Master Data vendor ini. */
  masterRate: number | null;
  masterSource: RateSource | null;
  /** Harga yang dipakai perhitungan PO/invoice saat ini (hanya per lengan, tanpa kategori). */
  billedRate: number;
};

function progressStatus(qty: number, jadi: number, confirmed: boolean): MaklonProgressStatus {
  if (confirmed || (qty > 0 && jadi >= qty)) return "SELESAI";
  return jadi > 0 ? "BERJALAN" : "BELUM";
}

/** Rincian target & hasil jadi sebuah PO per kategori (kolom KATEGORI Excel MRP) x lengan x warna, lengkap
 *  dengan status selesai dan harga maklon Master Data per kategori vs harga yang saat ini dipakai tagihan.
 *  Qty tier PKS dihitung per PO (sama seperti estimasi di PO Approval). Kategori tanpa target tidak muncul. */
export function maklonKategoriBreakdown(
  hargaMaklon: HargaMaklonRow[],
  vendorKey: string,
  mrpId: string,
  aduanRows: AduanPolaRow[],
  lenganGroups: LenganGroup[],
  results: ProductionResult[],
  metas: ProductionGroupMeta[]
): MaklonKategoriRow[] {
  const groupKategori = new Map(lenganGroups.map((g) => [g.id, g.kategori]));
  const kategoriByWarnaLengan = new Map(lenganGroups.map((g) => [g.warna + "|" + g.lengan, g.kategori]));
  const byLengan = new Map<Lengan, number>();
  type Cell = { kategori: string; lengan: Lengan; warna: Map<string, { qty: number; jadi: number }> };
  const cells = new Map<string, Cell>();
  const cellFor = (kategori: string, lengan: Lengan) => {
    const key = kategori + "|" + lengan;
    let cell = cells.get(key);
    if (!cell) {
      cell = { kategori, lengan, warna: new Map() };
      cells.set(key, cell);
    }
    return cell;
  };
  const warnaFor = (cell: Cell, warna: string) => {
    let w = cell.warna.get(warna);
    if (!w) {
      w = { qty: 0, jadi: 0 };
      cell.warna.set(warna, w);
    }
    return w;
  };
  for (const a of aduanRows) {
    if (a.qty <= 0) continue;
    byLengan.set(a.lengan, (byLengan.get(a.lengan) ?? 0) + a.qty);
    warnaFor(cellFor(groupKategori.get(a.lenganGroupId) || "(tanpa kategori)", a.lengan), a.warna).qty += a.qty;
  }
  for (const r of results) {
    if (r.mrpId !== mrpId || r.vendorProduksi !== vendorKey || r.kind !== "FG") continue;
    const kategori = kategoriByWarnaLengan.get(r.warna + "|" + r.lengan) || "(tanpa kategori)";
    // Finish Good tanpa target di warna+lengan itu (mis. hasil rework dari reject lengan lain) TETAP dihitung,
    // sebagai baris target 0 -- sama seperti tab Produksi > Finish Good yang menampilkannya sebagai "n dari rework".
    const w = warnaFor(cellFor(kategori, r.lengan), r.warna);
    for (const q of Object.values(r.sizeQty)) w.jadi += q;
  }
  const out: MaklonKategoriRow[] = [];
  for (const c of cells.values()) {
    const warna: MaklonWarnaRow[] = Array.from(c.warna.entries())
      .map(([name, w]) => {
        const meta = productionGroupMetaFor(mrpId + "|" + name + "|" + c.lengan, metas, vendorKey);
        return { warna: name, qty: w.qty, jadi: w.jadi, status: progressStatus(w.qty, w.jadi, !!(meta?.fgConfirmedAt || meta?.doneAt)) };
      })
      .sort((x, y) => x.warna.localeCompare(y.warna));
    const qty = warna.reduce((n, w) => n + w.qty, 0);
    const jadi = warna.reduce((n, w) => n + w.jadi, 0);
    const status: MaklonProgressStatus = warna.every((w) => w.status === "SELESAI") ? "SELESAI" : warna.some((w) => w.status !== "BELUM") ? "BERJALAN" : "BELUM";
    const tipe = hargaMaklonTipeFor(c.kategori, c.lengan);
    const master = hargaMaklonRateInfoByTipe(hargaMaklon, vendorKey, tipe, qty);
    out.push({
      kategori: c.kategori,
      lengan: c.lengan,
      qty,
      jadi,
      status,
      warna,
      tipe,
      masterRate: master?.rate ?? null,
      masterSource: master?.source ?? null,
      billedRate: hargaMaklonRate(hargaMaklon, vendorKey, c.lengan, byLengan.get(c.lengan) ?? 0),
    });
  }
  return out.sort((x, y) => x.kategori.localeCompare(y.kategori) || (x.lengan === y.lengan ? 0 : x.lengan === "PENDEK" ? -1 : 1));
}

/** Tipe harga Master Data untuk satu baris invoice/PO (warna + lengan di MRP itu): diambil dari kategori grup MRP-nya
 *  (KIDS 24S -> PDK/PJG KIDS, PANJANG + RIB -> PJG RIB, TUNIK 24S -> TUNIK, COMBED -> PDK/PJG), dengan fallback dari akhiran
 *  nama warna (" KID", " RIB", " TUNIK") kalau grupnya tidak ditemukan. */
export function maklonTipeForWarna(mrpId: string, warna: string, lengan: Lengan, mrpDetails: MrpDetail[], usia?: Usia): string {
  const group = mrpDetailFor(mrpId, mrpDetails)?.lenganGroups.find((g) => g.warna === warna && g.lengan === lengan);
  const suffix = /\sKIDS?$/i.test(warna) ? "KIDS" : /\sRIB$/i.test(warna) ? "RIB" : /\sTUNIK$/i.test(warna) ? "TUNIK" : "";
  // Baju Kids (mis. dari sisa kain atau rework) ditagih dengan tipe Kids walau warnanya bukan warna Kids.
  return hargaMaklonTipeFor(usia === "KIDS" ? "KIDS" : group?.kategori || suffix, lengan);
}

/** Kapasitas kumulatif TRUE vendor per TIPE harga (kategori + lengan) dari Aduan Pola semua MRP historisnya. Baris Master Data
 *  Harga Maklon per tipe, jadi tier PKS tiap tipe dihitung dari volume tipe itu sendiri. */
export function vendorCumulativeQtyByTipe(vendorKey: string, mrpDetails: MrpDetail[]): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const detail of mrpDetails) {
    const kategoriByGroup = new Map(detail.lenganGroups.map((g) => [g.id, g.kategori]));
    for (const a of detail.aduanRows) {
      if (a.vendor !== vendorKey) continue;
      const tipe = normKey(hargaMaklonTipeFor(kategoriByGroup.get(a.lenganGroupId) ?? "", a.lengan));
      totals[tipe] = (totals[tipe] ?? 0) + a.qty;
    }
  }
  return totals;
}

export type MaklonLineRate = MaklonRateInfo & {
  tipe: string;
  /** true = vendor tidak punya baris untuk tipe ini di Master Data, dipakai harga PDK/PJG biasa. */
  fallbackBase: boolean;
};

/** Harga maklon satu baris invoice per TIPE (revisi 2026-10-30): baris Master Data tipe itu dulu (PKS kalau kapasitas tipe
 *  terpenuhi, kalau tidak Standar -- baris Standar boleh berkapasitas kosong, dipakai walau produksi belum mencapai kapasitas),
 *  kalau tipe itu tidak ada di Master Data vendor ini jatuh ke harga PDK/PJG biasa. */
export function hargaMaklonLineRate(hargaMaklon: HargaMaklonRow[], vendorKey: string, tipe: string, lengan: Lengan, cumulativeByTipe: Record<string, number>): MaklonLineRate {
  const own = hargaMaklonRateInfoByTipe(hargaMaklon, vendorKey, tipe, cumulativeByTipe[normKey(tipe)] ?? 0);
  if (own) return { ...own, tipe, fallbackBase: false };
  const baseTipe = lenganAbbr(lengan);
  const base = hargaMaklonRateInfo(hargaMaklon, vendorKey, lengan, cumulativeByTipe[normKey(baseTipe)] ?? 0);
  return { ...base, tipe, fallbackBase: normKey(tipe) !== normKey(baseTipe) };
}

export function hargaMaklonRate(hargaMaklon: HargaMaklonRow[], vendorKey: string, lengan: Lengan, cumulativeQty: number): number {
  return hargaMaklonRateInfo(hargaMaklon, vendorKey, lengan, cumulativeQty).rate;
}

export type MaterialRateInfo = { rate: number; source: RateSource; totalKg: number; band?: HargaKainPksRow };

/** Cari rate Harga Kain untuk supplier+warna+total kg — pola sama seperti hargaMaklonRateInfo:
 *  band PKS (unit-aware TON/KG lewat kolom `satuan`) dengan tonaseMin TERTINGGI yang terpenuhi,
 *  fallback ke harga flat Harga Kain, fallback terakhir ke MATERIAL_RATE_PER_ROLL/25 (setara
 *  per-kg) kalau supplier+warna itu sama sekali tidak ada di Master Data manapun. Kolom
 *  `kategori` SENGAJA diabaikan — ColorBreakdown/MaterialPO tidak punya field kategori, warna
 *  string di data yang ada sudah unik mencakup itu (mis. "ABU MUDA 24S"). */
// Owner 2026-09-24: nonaktifkan SEMENTARA pemakaian Harga Kain PKS di semua perhitungan --
// harga PKS rencananya akan diinput manual sebagai diskon di Paying Voucher, masih perlu
// dikonfirmasi ke internal dulu. SENGAJA cuma di-disable (bukan dihapus): tabel `harga_kain_pks`,
// panel Master Data "Harga Kain PKS", dan seed Google Sheets-nya TETAP ada apa adanya supaya bisa
// diaktifkan lagi kapan saja tinggal ganti `false` -> `true` di bawah ini tanpa perlu tulis ulang
// kode/migration apa pun.
const HARGA_KAIN_PKS_ENABLED = false;

export function hargaKainRateInfo(hargaKain: HargaKainRow[], hargaKainPks: HargaKainPksRow[], supplierName: string, warna: string, totalKg: number): MaterialRateInfo {
  const flatMatches = hargaKain.filter((r) => normKey(r.namaSupplier) === normKey(supplierName) && normKey(r.warna) === normKey(warna));
  // HargaKainPksRow tidak punya namaSupplier (cuma kodeSupplier) — jembatani lewat tabel flat;
  // kalau tidak ada match sama sekali di situ, coba anggap supplierName sendiri sebagai kode.
  const kodeCandidates = new Set<string>(flatMatches.map((r) => normKey(r.kodeSupplier)));
  if (kodeCandidates.size === 0) kodeCandidates.add(normKey(supplierName));
  const pks = !HARGA_KAIN_PKS_ENABLED ? [] : hargaKainPks.filter((r) => {
    if (!kodeCandidates.has(normKey(r.kodeSupplier)) || normKey(r.warna) !== normKey(warna)) return false;
    const compareQty = normKey(r.satuan) === "TON" ? totalKg / 1000 : totalKg;
    return compareQty >= (r.tonaseMin ?? 0) && compareQty < (r.tonaseMax ?? Infinity);
  });
  if (pks.length > 0) {
    const best = pks.reduce((a, b) => ((b.tonaseMin ?? 0) > (a.tonaseMin ?? 0) ? b : a));
    return { rate: best.hargaPerKg, source: "PKS", totalKg, band: best };
  }
  if (flatMatches.length > 0) return { rate: flatMatches[0].hargaPerKg, source: "Standar", totalKg };
  // Fallback (lihat baseWarnaForKainFallback) -- CUMA dipakai kalau warna varian ini SENDIRI
  // benar-benar tidak ada entri sama sekali (PKS maupun flat) di atas. Rekursi di sini SELALU
  // berhenti (setiap panggilan ulang warna-nya STRICTLY lebih pendek, minimal berkurang 4
  // karakter dari salah satu akhiran di KAIN_VARIANT_SUFFIXES) -- di data nyata cuma 1 tingkat
  // (tidak ada warna berakhiran >1 suffix bertumpuk, mis. "X KID RIB"), TAPI kalau suatu saat ada
  // kasus begitu, fungsi ini tetap aman & benar lewat 2+ tingkat rekursi (baseWarnaForKainFallback
  // sendiri cuma strip SATU akhiran per panggilan, bukan langsung ke warna paling dasar).
  const baseWarna = baseWarnaForKainFallback(warna);
  if (baseWarna) return hargaKainRateInfo(hargaKain, hargaKainPks, supplierName, baseWarna, totalKg);
  return { rate: MATERIAL_RATE_PER_ROLL / 25, source: "Estimasi", totalKg };
}

export function hargaKainRate(hargaKain: HargaKainRow[], hargaKainPks: HargaKainPksRow[], supplierName: string, warna: string, totalKg: number): number {
  return hargaKainRateInfo(hargaKain, hargaKainPks, supplierName, warna, totalKg).rate;
}

// Owner (2026-09-15): harga RIB supplier lain "samakan saja dengan punya KNITTO" -- supplier yang
// belum punya baris sendiri di Master Data Harga RIB memakai baris KNITTO untuk warna yang sama.
const HARGA_RIB_REFERENCE_SUPPLIER = "KNITTO";

export type RibRateInfo = { rate: number; sourceSupplier: string; viaReference: boolean };

/** Cari harga RIB per kg untuk supplier+warna (Master Data Harga RIB, migration 0037): baris milik
 *  supplier itu sendiri dulu, lalu baris KNITTO (acuan) untuk warna yang sama, lalu ulangi untuk
 *  warna dasar varian (KID/RIB/TUNIK + alias, lihat baseWarnaForKainFallback). `null` kalau warna
 *  itu sama sekali tidak ada -- SENGAJA tidak ada angka fallback flat, supaya estimasi Rp tidak
 *  tampil seolah-olah valid. */
export function hargaRibRateInfo(hargaRib: HargaRibRow[], supplierName: string | null | undefined, warna: string): RibRateInfo | null {
  const byWarna = hargaRib.filter((r) => normKey(r.warna) === normKey(warna));
  if (supplierName) {
    const own = byWarna.find((r) => normKey(r.namaSupplier) === normKey(supplierName) || normKey(r.kodeSupplier) === normKey(supplierName));
    if (own) return { rate: own.hargaPerKg, sourceSupplier: own.namaSupplier || own.kodeSupplier, viaReference: false };
  }
  const reference = byWarna.find((r) => normKey(r.kodeSupplier) === HARGA_RIB_REFERENCE_SUPPLIER || normKey(r.namaSupplier) === HARGA_RIB_REFERENCE_SUPPLIER);
  if (reference) return { rate: reference.hargaPerKg, sourceSupplier: reference.namaSupplier || reference.kodeSupplier, viaReference: true };
  const baseWarna = baseWarnaForKainFallback(warna);
  if (baseWarna) return hargaRibRateInfo(hargaRib, supplierName, baseWarna);
  return null;
}

export type KerahMansetRateInfo = { rate: number; sourceLabel: string; viaFallback: boolean };

/** Cari harga Kerah/Manset per kg (Master Data Harga Kerah/Manset per Supplier, migration 0038):
 *  baris supplier itu sendiri, lalu baris KNITTO (acuan, sama seperti Harga RIB), lalu harga GLOBAL
 *  lama di Master Data Kerah/Manset (`kerah_manset_settings.harga_per_kg`, migration 0036). */
export function hargaKerahMansetRateInfo(
  rows: HargaKerahMansetRow[],
  settings: KerahMansetSettingRow[],
  supplierName: string | null | undefined,
  kind: "KERAH" | "MANSET"
): KerahMansetRateInfo {
  const pick = (r: HargaKerahMansetRow) => (kind === "KERAH" ? r.hargaKerahPerKg : r.hargaMansetPerKg);
  if (supplierName) {
    const own = rows.find((r) => normKey(r.namaSupplier) === normKey(supplierName) || normKey(r.kodeSupplier) === normKey(supplierName));
    if (own) return { rate: pick(own), sourceLabel: own.namaSupplier || own.kodeSupplier, viaFallback: false };
  }
  const reference = rows.find((r) => normKey(r.kodeSupplier) === HARGA_RIB_REFERENCE_SUPPLIER || normKey(r.namaSupplier) === HARGA_RIB_REFERENCE_SUPPLIER);
  if (reference) return { rate: pick(reference), sourceLabel: reference.namaSupplier || reference.kodeSupplier, viaFallback: true };
  return { rate: settings.find((s) => s.kind === kind)?.hargaPerKg ?? 0, sourceLabel: "harga global Kerah/Manset", viaFallback: true };
}

function lenganAbbr(lengan: Lengan): string {
  return lengan === "PENDEK" ? "PDK" : "PJG";
}

/** Rincian per lengan kenapa PO Maklon dapat harga sekian — 1 baris teks per lengan (kalau PO
 *  campuran PDK+PJG, bisa beda sumber per lengan), plus daftar source-nya untuk badge ringkas
 *  (lihat summarizeRateSources). Dipakai di UI untuk tooltip/label "Standar"/"PKS" + alasannya. */
export function maklonRateExplanation(hargaMaklon: HargaMaklonRow[], vendorKey: string, aduanRows: AduanPolaRow[]): { sources: RateSource[]; lines: string[] } {
  const byLengan = new Map<Lengan, number>();
  for (const a of aduanRows) byLengan.set(a.lengan, (byLengan.get(a.lengan) ?? 0) + a.qty);
  const sources: RateSource[] = [];
  const lines: string[] = [];
  for (const [lengan, qty] of byLengan) {
    if (qty <= 0) continue;
    const info = hargaMaklonRateInfo(hargaMaklon, vendorKey, lengan, qty);
    sources.push(info.source);
    const l = lenganAbbr(lengan);
    if (info.source === "PKS" && info.band) {
      const max = info.band.kapasitasMax != null ? formatPcs(info.band.kapasitasMax) : "ke atas";
      lines.push(`${l}: kumulatif ${formatPcs(qty)} pcs — masuk tier PKS ${formatPcs(info.band.kapasitasMin ?? 0)}–${max} pcs → ${formatRupiah(info.rate)}/pc`);
    } else if (info.source === "Standar") {
      lines.push(`${l}: kumulatif ${formatPcs(qty)} pcs — belum capai tier PKS manapun, pakai Standar → ${formatRupiah(info.rate)}/pc`);
    } else {
      lines.push(`${l}: vendor tidak ada di Master Data Harga Maklon, pakai estimasi flat → ${formatRupiah(info.rate)}/pc`);
    }
  }
  return { sources, lines };
}

/** Sama seperti maklonRateExplanation tapi untuk PO Material — rincian per warna (tonase
 *  dijumlah lintas lengan, sama seperti materialAmountForPo). */
export function materialRateExplanation(hargaKain: HargaKainRow[], hargaKainPks: HargaKainPksRow[], supplierName: string, colorBreakdown: ColorBreakdown[]): { sources: RateSource[]; lines: string[] } {
  const kgByWarna = new Map<string, number>();
  for (const c of colorBreakdown) kgByWarna.set(c.warna, (kgByWarna.get(c.warna) ?? 0) + c.rollCount * 25);
  const sources: RateSource[] = [];
  const lines: string[] = [];
  for (const [warna, kg] of kgByWarna) {
    const info = hargaKainRateInfo(hargaKain, hargaKainPks, supplierName, warna, kg);
    sources.push(info.source);
    const tonLabel = (kg / 1000).toLocaleString("id-ID", { maximumFractionDigits: 2 });
    if (info.source === "PKS" && info.band) {
      const max = info.band.tonaseMax != null ? formatPcs(info.band.tonaseMax) : "ke atas";
      lines.push(`${warna}: total ${formatPcs(kg)} kg (≈${tonLabel} ton) — masuk tier PKS ${formatPcs(info.band.tonaseMin ?? 0)}–${max} ${info.band.satuan} → ${formatRupiah(info.rate)}/kg`);
    } else if (info.source === "Standar") {
      lines.push(`${warna}: total ${formatPcs(kg)} kg (≈${tonLabel} ton) — belum capai tonase PKS manapun, pakai harga Standar → ${formatRupiah(info.rate)}/kg`);
    } else {
      lines.push(`${warna}: supplier+warna tidak ada di Master Data Harga Kain, pakai estimasi flat → ${formatRupiah(info.rate)}/kg`);
    }
  }
  return { sources, lines };
}

/** Ringkasan badge dari daftar source (buat 1 PO bisa campuran per lengan/warna) — "Campuran"
 *  kalau bedanya lebih dari satu jenis sumber. */
export function summarizeRateSources(sources: RateSource[]): { label: string; tone: "success" | "info" | "warning" | "neutral" } {
  const uniq = Array.from(new Set(sources));
  if (uniq.length === 0) return { label: "—", tone: "neutral" };
  if (uniq.length > 1) return { label: "Campuran", tone: "warning" };
  const s = uniq[0];
  if (s === "PKS") return { label: "PKS", tone: "success" };
  if (s === "Standar") return { label: "Standar", tone: "info" };
  return { label: "Estimasi", tone: "warning" };
}

/** Orkestrasi Maklon: buckets sudah dikelompokkan per lengan (kumulatif qty PER LENGAN dalam
 *  satu MRP/pemanggilan ini saja — BUKAN akumulasi lifetime lintas PO lain, lihat catatan scope
 *  di lib/mrp/masterData.ts), jumlahkan amount tiap bucket pakai rate masing-masing. */
export function maklonAmountForLenganBuckets(hargaMaklon: HargaMaklonRow[], vendorKey: string, buckets: { lengan: Lengan; qty: number }[]): number {
  let total = 0;
  for (const b of buckets) if (b.qty > 0) total += b.qty * hargaMaklonRate(hargaMaklon, vendorKey, b.lengan, b.qty);
  return Math.round(total);
}

/** Sama seperti di atas tapi input-nya AduanPolaRow mentah (sudah difilter ke 1 vendor) — dipakai
 *  saat PO Maklon pertama kali dibuat (sendPoToFinance), yang punya breakdown lengan lengkap. */
export function maklonAmountForVendor(hargaMaklon: HargaMaklonRow[], vendorKey: string, aduanRows: AduanPolaRow[]): number {
  const byLengan = new Map<Lengan, number>();
  for (const a of aduanRows) byLengan.set(a.lengan, (byLengan.get(a.lengan) ?? 0) + a.qty);
  return maklonAmountForLenganBuckets(hargaMaklon, vendorKey, Array.from(byLengan.entries()).map(([lengan, qty]) => ({ lengan, qty })));
}

// CATATAN MIGRASI SUPABASE: dua fungsi di bawah ini (splitMaterialPoByEntitas &
// advanceMaklonToDeliveryIfFullyDone) DIPINDAH dari lib/mrp/store.ts (bukan ditulis ulang)
// supaya bisa dipakai bareng dari Server Action di lib/mrp/actions.ts, tanpa duplikasi
// logika bisnis. Satu-satunya perubahan: splitMaterialPoByEntitas dulu generate id baru
// lewat nextId() in-memory synchronous, sekarang id-nya HARUS sudah di-generate lebih
// dulu oleh pemanggil (lewat next_readable_id() di Postgres, yang async) dan dioper lewat
// parameter `newIds` (urut sesuai grup entitas ke-2, ke-3, dst — grup pertama pakai id PO asal).
/** Kelompok pemecahan PO Material: satu kelompok = satu pasangan (entitas, faktur pajak) -- urutan kemunculan pertama. Pilihan faktur pajak ikut memecah PO
 *  (owner 2026-12-17) supaya tiap PO, dan PV turunannya, seragam: satu entitas dan satu pilihan faktur pajak. */
export function materialPoSplitGroups(po: MaterialPO): { entitas: string; fakturPajak: boolean | undefined; colors: ColorBreakdown[] }[] {
  const groups = new Map<string, { entitas: string; fakturPajak: boolean | undefined; colors: ColorBreakdown[] }>();
  for (const c of po.colorBreakdown) {
    const ent = c.entitas ?? po.entity;
    const key = `${ent}\u0001${c.fakturPajak === true ? "1" : c.fakturPajak === false ? "0" : ""}`;
    const g = groups.get(key) ?? { entitas: ent, fakturPajak: c.fakturPajak, colors: [] };
    g.colors.push(c);
    groups.set(key, g);
  }
  return Array.from(groups.values());
}

export function splitMaterialPoByEntitas(po: MaterialPO, newIds: string[]): MaterialPO[] {
  const groups = materialPoSplitGroups(po);
  // Semua warna satu entitas dan satu pilihan faktur pajak: PO tidak dipecah, tapi entitas utama PO ikut entitas warna (owner 2026-12-10). Dulu PO dikembalikan apa adanya, jadi
  // kalau Finance mengganti entitas semua warna (mis. CV -> PT), entitas utama PO tetap yang lama dan PV yang dibuat sesudahnya menyalin entitas lama itu.
  if (groups.length <= 1) {
    const only = groups[0];
    return [only?.entitas ? { ...po, entity: only.entitas, fakturPajak: only.fakturPajak } : { ...po, fakturPajak: only?.fakturPajak ?? po.fakturPajak }];
  }
  // Sisa (remainder) dari pembulatan dilempar ke grup TERAKHIR — bukan Math.round independen per
  // grup — supaya total amount hasil split selalu PERSIS sama dengan po.amount asli.
  const entries = groups;
  let amountRemaining = po.amount;
  let idCursor = 0;
  return entries.map(({ entitas, fakturPajak, colors: colorBreakdown }, idx) => {
    const rollCount = colorBreakdown.reduce((a, c) => a + c.rollCount, 0);
    const ratio = po.rollCount > 0 ? rollCount / po.rollCount : 0;
    const invoicedByColor: Record<string, number> = {};
    for (const c of colorBreakdown) {
      const key = c.warna + "|" + c.lengan;
      if (po.invoicedByColor[key] != null) invoicedByColor[key] = po.invoicedByColor[key];
    }
    const invoicedRolls = colorBreakdown.reduce((a, c) => a + (invoicedByColor[c.warna + "|" + c.lengan] ?? 0), 0);
    const isLast = idx === entries.length - 1;
    const amount = isLast ? amountRemaining : Math.round(po.amount * ratio);
    amountRemaining -= amount;
    return {
      ...po,
      id: idx === 0 ? po.id : newIds[idCursor++],
      warna: colorBreakdown.length === 1 ? colorBreakdown[0].warna : colorBreakdown.map((c) => c.warna).join(", "),
      lengan: colorBreakdown[0].lengan,
      colorBreakdown,
      invoicedByColor,
      rollCount,
      availableRolls: rollCount,
      invoicedRolls,
      amount,
      entity: entitas,
      fakturPajak,
    };
  });
}

/** Pindahkan `moveQtyRoll` roll aduan pola (warna+lengan tertentu, milik fromVendor) ke toVendor
 *  -- dipakai transferMaterial. Row yang qty roll-nya lebih besar dari yang perlu dipindah
 *  di-SPLIT jadi 2 (sisa tetap di fromVendor, potongan pindah ke toVendor). `newIds` = id
 *  pre-generated (next_readable_id "AD") buat baris hasil split, dikonsumsi berurutan. */
export function reassignAduanRowsVendor(rows: AduanPolaRow[], fromVendor: string, toVendor: string, warna: string, lengan: Lengan, moveQtyRoll: number, newIds: string[]): AduanPolaRow[] {
  let remaining = moveQtyRoll;
  let idCursor = 0;
  const next: AduanPolaRow[] = [];
  for (const row of rows) {
    if (remaining <= 0 || row.vendor !== fromVendor || row.warna !== warna || row.lengan !== lengan) {
      next.push(row);
      continue;
    }
    if (row.qtyRoll <= remaining) {
      next.push({ ...row, vendor: toVendor });
      remaining -= row.qtyRoll;
    } else {
      const moveFrac = remaining / row.qtyRoll;
      const movedQty = Math.round(row.qty * moveFrac);
      next.push({ ...row, qtyRoll: row.qtyRoll - remaining, qty: row.qty - movedQty });
      next.push({ ...row, id: newIds[idCursor++], qtyRoll: remaining, qty: movedQty, vendor: toVendor });
      remaining = 0;
    }
  }
  return next;
}

/** Auto-advance status PO maklon dari PRODUCTION ke DELIVERY begitu semua target Finish Good
 *  tercapai. Dipanggil setelah tiap kali hasil produksi (FG) baru dicatat. */
export function advanceMaklonToDeliveryIfFullyDone(
  mrpId: string,
  vendorProduksi: string,
  maklonPOs: MaklonPO[],
  mrpDetails: MrpDetail[],
  batches: ProductionBatch[],
  results: ProductionResult[]
): MaklonPO[] {
  const po = maklonPOs.find((m) => m.mrpId === mrpId && m.vendorProduksi === vendorProduksi);
  if (!po || po.status !== "PRODUCTION") return maklonPOs;
  if (!maklonProductionFullyDone(mrpId, vendorProduksi, mrpDetails, batches, results)) return maklonPOs;
  return maklonPOs.map((m) => (m.id === po.id ? { ...m, status: "DELIVERY" } : m));
}

/** Orkestrasi Material: tonase dihitung SEKALI per warna (dijumlah lintas lengan dalam PO yang
 *  sama supplier-nya — 1 roll kain fisik warna X harganya sama mau nanti dipotong PENDEK atau
 *  PANJANG), rate hasil lookup itu baru diterapkan ke kontribusi rollCount×25kg tiap baris
 *  colorBreakdown untuk dijumlah jadi total amount PO. */
export function materialAmountForPo(hargaKain: HargaKainRow[], hargaKainPks: HargaKainPksRow[], supplierName: string, colorBreakdown: ColorBreakdown[]): number {
  const kgByWarna = new Map<string, number>();
  for (const c of colorBreakdown) kgByWarna.set(c.warna, (kgByWarna.get(c.warna) ?? 0) + c.rollCount * ROLL_KG_ESTIMATE);
  const rateByWarna = new Map<string, number>();
  for (const [warna, kg] of kgByWarna) rateByWarna.set(warna, hargaKainRate(hargaKain, hargaKainPks, supplierName, warna, kg));
  let total = 0;
  for (const c of colorBreakdown) total += c.rollCount * ROLL_KG_ESTIMATE * (rateByWarna.get(c.warna) ?? 0);
  return Math.round(total);
}

export type VendorProduksiRow = {
  vendor: string;
  name: string;
  qty: number;
  /** Kapasitas produksi PER MINGGU vendor ini (sumber: vendorProduksiList, lihat di bawah) --
   *  ditambahkan di sini (revisi 2026-09-06) supaya UI pemanggil tidak perlu lookup terpisah lagi
   *  ke VENDOR_PRODUKSI/vendorProduksiList sendiri (lihat app/procurement/po-approval/page.tsx). */
  baseCapacity: number;
  capacityPct: number;
  fee: number;
  estDays: number;
};

/** Revisi 2026-09-06: `name`+`baseCapacity` sekarang dari `vendorProduksiList` (data ASLI dari
 *  spreadsheet Procurement, lihat migration 0019_vendor_kapasitas_asli.sql & masterData.ts) --
 *  BUKAN lagi dari VENDOR_PRODUKSI (seed.ts), yang untuk 8 dari 10 vendor cuma placeholder.
 *  `estDays` TETAP dari VENDOR_PRODUKSI (belum diminta pindah ke DB). Fallback ke VENDOR_PRODUKSI
 *  murni jaga-jaga kalau baris DB entah kenapa belum ke-load (snapshot masih kosong saat render
 *  pertama) -- BUKAN sumber utama lagi. */
export function vendorProduksiRows(detail: MrpDetail, hargaMaklon: HargaMaklonRow[], vendorProduksiList: VendorProduksiMasterRow[]): VendorProduksiRow[] {
  const rowsByVendor = new Map<string, AduanPolaRow[]>();
  // Baris aduan qty 0 = kombinasi warna+lengan placeholder (tidak ada yang dipesan, sama pola
  // dengan materialRows qtyRoll 0 di po-approval/page.tsx) -- SENGAJA dibuang di sini supaya
  // vendor yang cuma punya placeholder kosong (mis. vendor "-" hasil import lama) tidak lolos
  // sebagai baris vendor 0 qty (owner 2026-09-18: "kenapa bisa ada lolos yang roll dan qty-nya 0?
  // harusnya tidak usah dimasukkan").
  for (const a of detail.aduanRows) {
    if (a.qty <= 0) continue;
    const arr = rowsByVendor.get(a.vendor) ?? [];
    arr.push(a);
    rowsByVendor.set(a.vendor, arr);
  }
  return Array.from(rowsByVendor.entries()).map(([vendor, rows]) => {
    const dbMeta = vendorProduksiList.find((v) => v.id === vendor);
    const name = dbMeta?.name ?? VENDOR_PRODUKSI[vendor]?.name ?? vendor;
    const baseCapacity = dbMeta?.weeklyCapacity || VENDOR_PRODUKSI[vendor]?.baseCapacity || 5000;
    const estDays = VENDOR_PRODUKSI[vendor]?.estDays ?? 12;
    const qty = rows.reduce((s, r) => s + r.qty, 0);
    return {
      vendor,
      name,
      qty,
      baseCapacity,
      capacityPct: Math.min(100, Math.round((qty / baseCapacity) * 100)),
      // Fase 2: sama seperti sendPoToFinance — lookup bertingkat Master Data > Harga Maklon,
      // bukan flat ratePerPc lagi, supaya preview "Est. Biaya" ini sama persis dengan PO yang
      // benar-benar dibuat nanti (lihat maklonAmountForVendor).
      fee: maklonAmountForVendor(hargaMaklon, vendor, rows),
      estDays,
    };
  });
}

/** BUG FIX (2026-09-11, user-reported: SCM Approval MRP masih menampilkan "BAYU, GI-01" -- kode
 *  mentah, bukan "BAYU, YOGI 01") -- fungsi ini dulu mengembalikan KODE vendor mentah
 *  (`AduanPolaRow.vendor`/`LenganGroup.vendorDefault`), dipakai LANGSUNG sebagai teks tampilan di
 *  3 halaman (SCM Approval MRP, SCM Monitoring, MRP Saya PPIC) tanpa pernah lewat lookup nama
 *  seperti pola `VENDOR_PRODUKSI[id]?.name ?? id` yang dipakai konsisten di tempat lain. Sekarang
 *  mengembalikan NAMA (uppercase, ikut VENDOR_PRODUKSI) -- aman karena ketiga pemanggilnya HANYA
 *  memakai hasil ini untuk tampilan & filter yang membandingkan terhadap dirinya sendiri (bukan
 *  terhadap kode vendorId di tempat lain), jadi tidak ada yang bergantung pada nilai KODE mentah. */
export function vendorsForMrp(detail: MrpDetail | undefined): string[] {
  if (!detail) return [];
  const fromAduan = detail.aduanRows.map((a) => a.vendor);
  const fromDefault = detail.lenganGroups.map((g) => g.vendorDefault);
  const codes = Array.from(new Set([...fromAduan, ...fromDefault])).filter(Boolean);
  return codes.map((v) => VENDOR_PRODUKSI[v]?.name ?? v);
}

/** Bagian satu vendor di satu warna: qty dan roll dari Aduan Pola vendor itu (dipecah panjang/pendek); rib, kerah, manset = kg grup warna·lengan dikali porsi qty vendor itu
 *  terhadap total grup (jumlah semua vendor = kg grup). */
export type MrpWarnaVendorPart = {
  vendor: string;
  qty: number;
  roll: number;
  qtyPanjang: number;
  qtyPendek: number;
  rollPanjang: number;
  rollPendek: number;
  ribPanjang: number;
  ribPendek: number;
  kerahPanjang: number;
  kerahPendek: number;
  mansetPanjang: number;
  mansetPendek: number;
};

export type MrpWarnaBreakdown = {
  warna: string;
  qtyPanjang: number;
  qtyPendek: number;
  qtyTotal: number;
  rollPanjang: number;
  rollPendek: number;
  rollTotal: number;
  ribPanjang: number;
  ribPendek: number;
  ribTotal: number;
  /** Item BAGIAN 2 (Kerah/Manset, khusus kategori "WANGKI MYNO") — 0 untuk MRP kategori lain,
   *  sama pola dengan ribPanjang/ribPendek/ribTotal di atas. */
  kerahPanjang: number;
  kerahPendek: number;
  kerahTotal: number;
  mansetPanjang: number;
  mansetPendek: number;
  mansetTotal: number;
  /** Vendor yang mengerjakan warna ini (dari baris aduan pola MRP): satu warna bisa dibagi ke beberapa vendor sekaligus
   *  (revisi 2026-10-14, owner: "PPIC bisa lihat vendor-vendor apa saja yang mengerjakan warna yang sama"). Urut qty terbesar. */
  vendors: MrpWarnaVendorPart[];
  /** Item BAGIAN 1 (histori qty=0) — true kalau SEMUA lengan warna ini qty 0 (tidak ada
   *  pemesanan/produksi sama sekali) -- dipakai UI untuk penanda visual "Tidak ada pemesanan" &
   *  oleh `includeZeroQty: false` untuk membuang baris ini dari tampilan "Menunggu approval". */
  isEmpty: boolean;
};

/** Rincian per warna (qty/roll/rib/kerah/manset, dipecah PANJANG vs PENDEK + total) untuk detail
 *  baris MRP di halaman PPIC — bersumber langsung dari lenganGroups (hasil sheet "MRP Template"
 *  saat import), bukan dari aduanRows/materialPOs, supaya tetap menampilkan rincian asli MRP walau
 *  sebagian sudah di-switch vendor/dibatalkan Procurement setelahnya.
 *
 *  `opts.includeZeroQty` (default true = perilaku lama) — kalau `false`, buang entri HASIL AKHIR
 *  per warna yang `qtyTotal === 0` (dibuang di level warna, bukan per lenganGroup, supaya warna
 *  yang punya 1 lengan qty 0 dan 1 lengan qty > 0 tetap tampil utuh). Dipakai SCM "Menunggu
 *  approval" (`includeZeroQty: false`) supaya baris warna yang memang tidak ada pemesanan tidak
 *  ikut menunggu keputusan — "Riwayat keputusan" & PPIC tetap default (tampil semua). */
export function mrpWarnaBreakdown(detail: MrpDetail | undefined, opts?: { includeZeroQty?: boolean }): MrpWarnaBreakdown[] {
  if (!detail) return [];
  const includeZeroQty = opts?.includeZeroQty ?? true;
  const map = new Map<string, MrpWarnaBreakdown>();
  for (const g of detail.lenganGroups) {
    const cur = map.get(g.warna) ?? {
      warna: g.warna,
      qtyPanjang: 0,
      qtyPendek: 0,
      qtyTotal: 0,
      rollPanjang: 0,
      rollPendek: 0,
      rollTotal: 0,
      ribPanjang: 0,
      ribPendek: 0,
      ribTotal: 0,
      kerahPanjang: 0,
      kerahPendek: 0,
      kerahTotal: 0,
      mansetPanjang: 0,
      mansetPendek: 0,
      mansetTotal: 0,
      vendors: [],
      isEmpty: false,
    };
    if (g.lengan === "PANJANG") {
      cur.qtyPanjang += g.totalQty;
      cur.rollPanjang += g.rollEstimate;
      cur.ribPanjang += g.ribKg;
      cur.kerahPanjang += g.kerahKg;
      cur.mansetPanjang += g.mansetKg;
    } else {
      cur.qtyPendek += g.totalQty;
      cur.rollPendek += g.rollEstimate;
      cur.ribPendek += g.ribKg;
      cur.kerahPendek += g.kerahKg;
      cur.mansetPendek += g.mansetKg;
    }
    cur.qtyTotal += g.totalQty;
    cur.rollTotal += g.rollEstimate;
    cur.ribTotal += g.ribKg;
    cur.kerahTotal += g.kerahKg;
    cur.mansetTotal += g.mansetKg;
    map.set(g.warna, cur);
  }
  // Vendor per warna dari baris aduan pola (qty + roll yang dipegang tiap vendor).
  const vendorsByWarna = new Map<string, Map<string, Omit<MrpWarnaVendorPart, "vendor">>>();
  const groupOf = (warna: string, lengan: Lengan, id: string) => detail.lenganGroups.find((g) => g.id === id) ?? detail.lenganGroups.find((g) => g.warna === warna && g.lengan === lengan);
  for (const a of detail.aduanRows) {
    if (!a.vendor || a.vendor === "-") continue;
    const byV = vendorsByWarna.get(a.warna) ?? new Map<string, Omit<MrpWarnaVendorPart, "vendor">>();
    const cur =
      byV.get(a.vendor) ??
      { qty: 0, roll: 0, qtyPanjang: 0, qtyPendek: 0, rollPanjang: 0, rollPendek: 0, ribPanjang: 0, ribPendek: 0, kerahPanjang: 0, kerahPendek: 0, mansetPanjang: 0, mansetPendek: 0 };
    cur.qty += a.qty;
    cur.roll += a.qtyRoll;
    const g = groupOf(a.warna, a.lengan, a.lenganGroupId);
    const share = g && g.totalQty > 0 ? a.qty / g.totalQty : 0;
    if (a.lengan === "PANJANG") {
      cur.qtyPanjang += a.qty;
      cur.rollPanjang += a.qtyRoll;
      cur.ribPanjang += (g?.ribKg ?? 0) * share;
      cur.kerahPanjang += (g?.kerahKg ?? 0) * share;
      cur.mansetPanjang += (g?.mansetKg ?? 0) * share;
    } else {
      cur.qtyPendek += a.qty;
      cur.rollPendek += a.qtyRoll;
      cur.ribPendek += (g?.ribKg ?? 0) * share;
      cur.kerahPendek += (g?.kerahKg ?? 0) * share;
      cur.mansetPendek += (g?.mansetKg ?? 0) * share;
    }
    byV.set(a.vendor, cur);
    vendorsByWarna.set(a.warna, byV);
  }
  const all = Array.from(map.values()).map((w) => ({
    ...w,
    vendors: Array.from(vendorsByWarna.get(w.warna) ?? [])
      .map(([code, x]) => ({ vendor: VENDOR_PRODUKSI[code]?.name ?? code, ...x }))
      .sort((p, q) => q.qty - p.qty),
    isEmpty: w.qtyTotal === 0,
  }));
  return includeZeroQty ? all : all.filter((w) => w.qtyTotal !== 0);
}

export type MaklonPoWarnaBreakdown = { warna: string; lengan: Lengan; qty: number; qtyRoll: number };

/** Rincian per warna/lengan (qty pcs & estimasi roll) untuk SATU PO Produksi (mrpId+vendor) --
 *  item revisi 2026-09-06: Finance minta bisa klik baris PO Maklon untuk lihat detail, sama
 *  seperti PPIC/SCM (lihat mrpWarnaBreakdown di atas), tapi MaklonPO sendiri tidak punya
 *  colorBreakdown (beda dari MaterialPO) -- di-derive dari aduanRows MRP ini yang vendor-nya
 *  cocok, karena itu satu-satunya sumber "warna apa saja & berapa qty yang jadi tanggung jawab
 *  vendor produksi ini". */
export function maklonPoWarnaBreakdown(detail: MrpDetail | undefined, vendorId: string): MaklonPoWarnaBreakdown[] {
  if (!detail) return [];
  const map = new Map<string, MaklonPoWarnaBreakdown>();
  for (const a of detail.aduanRows) {
    if (a.vendor !== vendorId) continue;
    const key = a.warna + "|" + a.lengan;
    const cur = map.get(key) ?? { warna: a.warna, lengan: a.lengan, qty: 0, qtyRoll: 0 };
    cur.qty += a.qty;
    cur.qtyRoll += a.qtyRoll;
    map.set(key, cur);
  }
  return Array.from(map.values());
}

export function effectiveMrpQty(mrpId: string, fallbackQty: number, maklonPOs: MaklonPO[]): number {
  const related = maklonPOs.filter((p) => p.mrpId === mrpId);
  if (related.length === 0) return fallbackQty;
  return related.reduce((s, p) => s + p.qty, 0);
}

/** "No PO" tampilan: nomor PO Material yang dipecah per entitas (splitMaterialPoByEntitas) berakhiran nama entitas
 *  (mis. "PO-SUP-W38-MKS-MKS-KNITTO-PT-ASPIRASI-SUKSES-APPAREL") -- primary key-nya harus unik, tapi untuk dibaca
 *  PO yang satu supplier/MRP/vendor tujuan cukup satu nama. Fungsi ini membuang akhiran entitas (+ penghitung "-2")
 *  dari id; id aslinya ("No PO ID") tetap dipakai sebagai kunci. Tanpa entitas yang cocok = id apa adanya. */
/** Minggu MRP dari nomor MRP ("W40", "MRP_W36_MKS" -> 40); null kalau tidak berpola W<angka> (mis. MRP uji "TEST-AWL"). */
export function mrpWeekNumber(mrpId: string): number | null {
  const m = mrpId.toUpperCase().match(/(?:^|[^A-Z0-9])W(\d{1,3})(?![0-9])/);
  return m ? parseInt(m[1], 10) : null;
}

/** Owner 2026-10-22: mulai MRP W40 dan seterusnya, Good Receive TIDAK lagi mengisi code roll otomatis (kolom mulai
 *  kosong) dan roll baru bisa diterima hanya kalau code roll DAN code lot terisi. MRP lama (W39 ke bawah) dan MRP uji
 *  tanpa pola W<angka> tidak berubah. */
export const STRICT_GOOD_RECEIVE_FROM_WEEK = 40;
export function goodReceiveInputRequiredForMrp(mrpId: string): boolean {
  // MRP simulasi vendor AWAL (akhiran _AWL, mis. W38_AWL) untuk video panduan: selalu wajib input, apa pun nomor minggunya,
  // supaya rekaman memperlihatkan alur W40+ yang sebenarnya. MRP vendor nyata tidak terpengaruh.
  if (/_AWL$/i.test(mrpId.trim())) return true;
  const w = mrpWeekNumber(mrpId);
  return w != null && w >= STRICT_GOOD_RECEIVE_FROM_WEEK;
}

export function poDisplayNo(id: string, entity?: string | null): string {
  if (!entity) return id;
  const seg = entity.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  if (!seg) return id;
  const marker = "-" + seg;
  const at = id.lastIndexOf(marker);
  if (at <= 0) return id;
  const tail = id.slice(at + marker.length);
  if (tail !== "" && !/^-\d+$/.test(tail)) return id;
  return id.slice(0, at);
}

/** Pembanding "terbaru di atas": tanggal PO (yyyy-mm-dd) menurun; tanpa tanggal = paling bawah; tanggal sama -> No MRP menurun
 *  (urutan alami, jadi W39 di atas W38). Dipakai daftar PO di portal Vendor Produksi. */
export function compareNewestFirst(aDate: string | undefined, aKey: string, bDate: string | undefined, bKey: string): number {
  if (aDate !== bDate) {
    if (!aDate) return 1;
    if (!bDate) return -1;
    return aDate < bDate ? 1 : -1;
  }
  return bKey.localeCompare(aKey, "id-ID", { numeric: true });
}

export function formatDate(iso?: string): string {
  if (!iso) return "—";
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

export function aduanRowsForVendor(detail: MrpDetail, vendor: string): (AduanPolaRow & { movable: boolean })[] {
  const rows = detail.aduanRows.filter((a) => a.vendor === vendor);
  return rows.map((a) => ({ ...a, movable: true }));
}

export function mrpDetailFor(mrpId: string, mrpDetails: MrpDetail[]): MrpDetail | undefined {
  return mrpDetails.find((d) => d.mrp.id === mrpId);
}

/** Item BAGIAN 2 (Kerah/Manset) — generalisasi dari alur RIB (blueprint yang sudah ada). Ketiga
 *  kind dialokasikan dari ROLL YANG SAMA (ribAllocatedRoll dipakai sebagai basis "roll terpakai"
 *  untuk ketiganya, tidak ada counter terpisah per kind) -- diterima apa adanya, konsisten karena
 *  ketiganya memang berasal dari roll yang sama. */
export type AduanMaterialKind = "rib" | "kerah" | "manset";

function materialKgFieldForKind(kind: AduanMaterialKind): "ribKg" | "kerahKg" | "mansetKg" {
  if (kind === "rib") return "ribKg";
  if (kind === "kerah") return "kerahKg";
  return "mansetKg";
}

export function materialKgPerRollForGroup(group: LenganGroup, kind: AduanMaterialKind): number {
  return group.rollEstimate > 0 ? group[materialKgFieldForKind(kind)] / group.rollEstimate : 0;
}

export function ribKgPerRollForGroup(group: LenganGroup): number {
  return materialKgPerRollForGroup(group, "rib");
}

export type RibAllocation = { aduanRowId: string; rollUsed: number; ribKg: number };
export type MaterialAllocation = { aduanRowId: string; rollUsed: number; kg: number };

export function aduanMaterialAllocationPreview(
  kind: AduanMaterialKind,
  mrpId: string,
  warna: string,
  rollQty: number,
  mrpDetails: MrpDetail[]
): { totalKg: number; allocations: MaterialAllocation[] } {
  const detail = mrpDetailFor(mrpId, mrpDetails);
  if (!detail || rollQty <= 0) return { totalKg: 0, allocations: [] };
  let remainingQty = rollQty;
  const allocations: MaterialAllocation[] = [];
  for (const a of detail.aduanRows) {
    if (remainingQty <= 0) break;
    if (a.warna !== warna) continue;
    const avail = a.qtyRoll - (a.ribAllocatedRoll ?? 0);
    if (avail <= 0) continue;
    const use = Math.min(avail, remainingQty);
    const group = detail.lenganGroups.find((g) => g.id === a.lenganGroupId);
    const perRoll = group ? materialKgPerRollForGroup(group, kind) : 0;
    allocations.push({ aduanRowId: a.id, rollUsed: use, kg: perRoll * use });
    remainingQty -= use;
  }
  const totalKg = allocations.reduce((s, a) => s + a.kg, 0);
  return { totalKg, allocations };
}

/** Wrapper tipis di atas `aduanMaterialAllocationPreview("rib", ...)` — signature & bentuk return
 *  DIPERTAHANKAN persis sama (nama field `totalRibKg`/`ribKg`) supaya nol perubahan perilaku RIB &
 *  nol perubahan di consumer yang sudah ada (paying-voucher-wizard.tsx, exportPoPdf.ts). */
export function aduanRibAllocationPreview(
  mrpId: string,
  warna: string,
  rollQty: number,
  mrpDetails: MrpDetail[]
): { totalRibKg: number; allocations: RibAllocation[] } {
  const { totalKg, allocations } = aduanMaterialAllocationPreview("rib", mrpId, warna, rollQty, mrpDetails);
  return { totalRibKg: totalKg, allocations: allocations.map((a) => ({ aduanRowId: a.aduanRowId, rollUsed: a.rollUsed, ribKg: a.kg })) };
}

function earliest(dates: (string | undefined)[]): string | undefined {
  const vals = dates.filter((d): d is string => !!d).sort();
  return vals[0];
}

export function poInvoiceDates(poId: string, invoices: RawMaterialInvoice[]) {
  const mine = invoices.filter((i) => i.poId === poId);
  return {
    tglInvoice: earliest(mine.map((i) => i.bookedAt)),
    tglPayment: earliest(mine.filter((i) => i.paidAt).map((i) => i.paidAt)),
    tglPenerimaan: earliest(mine.filter((i) => i.receivedAt).map((i) => i.receivedAt)),
  };
}

export function maklonFeeForColorLine(po: MaterialPO, entry: ColorBreakdown, maklonPOs: MaklonPO[], mrpDetails: MrpDetail[]): number {
  // PO awal + PO susulan (id -2, -3 ...) vendor yang sama di MRP yang sama: nilai semuanya dijumlah, karena pembaginya (totalVendorQty) juga qty gabungan seluruh Aduan Pola vendor.
  const maklons = maklonPOs.filter((m) => m.mrpId === po.mrpId && m.vendorProduksi === po.vendorProduksi && !m.isFob);
  if (maklons.length === 0) return 0;
  const maklonAmount = maklons.reduce((s, m) => s + m.amount, 0);
  const detail = mrpDetailFor(po.mrpId, mrpDetails);
  if (!detail) return 0;
  const totalVendorQty = detail.aduanRows.filter((a) => a.vendor === po.vendorProduksi).reduce((s, a) => s + a.qty, 0);
  const lineQty = detail.aduanRows
    .filter((a) => a.vendor === po.vendorProduksi && a.warna === entry.warna && a.lengan === entry.lengan)
    .reduce((s, a) => s + a.qty, 0);
  return totalVendorQty > 0 ? maklonAmount * (lineQty / totalVendorQty) : 0;
}

export function formatDecimal(n: number, decimals = 2): string {
  return n.toLocaleString("id-ID", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

const RAW_MATERIAL_LABEL: Record<string, string> = {
  BELUM_MULAI: "BELUM MULAI",
  WAITING_INVOICE: "WAITING INVOICE",
  INVOICED: "INVOICED",
  PAID: "PAID",
  DELIVERY: "DELIVERY",
  RECEIVING: "RECEIVING",
  WAITING_PRODUCTION: "WAITING PRODUCTION",
  PRODUCTION_DONE: "PRODUCTION DONE",
};

const PRODUKSI_LABEL: Record<string, string> = {
  FULL_WAITING_MATERIAL: "WAITING MATERIAL",
  PARTIAL_WAITING_MATERIAL: "PARTIAL WAITING MATERIAL",
  PRODUCTION: "PRODUCTION",
  PARTIAL_PRODUCTION: "PARTIAL PRODUCTION",
  DELIVERY: "DELIVERY",
  INVOICE: "INVOICE",
  PAID: "PAID",
  FULLY_PAID: "FULLY PAID",
};

/** Tone StatusPill untuk label status ringkasan MRP (statusPO/statusRawMaterial/statusProduksi
 *  dari mrpStatusBadges) — dipakai halaman MRP PPIC & Monitoring SCM supaya warnanya konsisten
 *  di kedua tempat. */
export function mrpStatusBadgeTone(label: string): "neutral" | "info" | "success" | "warning" {
  if (label.includes("APPROVED") || label.includes("PAID") || label === "PRODUCTION DONE" || label === "SELESAI") return "success";
  if (label === "DRAFT" || label === "BELUM MULAI") return "neutral";
  if (label.includes("WAITING") || label === "PARTIAL PRODUCTION") return "warning";
  return "info";
}

export function mrpStatusBadges(
  mrpId: string,
  detail: MrpDetail | undefined,
  materialPOs: MaterialPO[],
  maklonPOs: MaklonPO[],
  invoices: RawMaterialInvoice[],
  vendorInvoices: VendorInvoice[]
) {
  const myMaterialPOs = materialPOs.filter((p) => p.mrpId === mrpId);
  const myMaklonPOs = maklonPOs.filter((p) => p.mrpId === mrpId);
  const myInvoices = invoices.filter((i) => myMaterialPOs.some((p) => p.id === i.poId));

  let statusPO = "DRAFT";
  if (detail?.poSent) {
    const allApproved = myMaterialPOs.length > 0 && myMaterialPOs.every((p) => p.approved || p.status === "CANCELLED") && myMaklonPOs.every((p) => p.approved);
    statusPO = allApproved ? "PO APPROVED" : "PO SENT";
  }

  let statusRawMaterial = "BELUM MULAI";
  const invOrder = ["INVOICED", "PAID", "DELIVERY", "RECEIVING", "WAITING_PRODUCTION", "PRODUCTION_DONE"];
  const bestInv = myInvoices.reduce<string | null>((best, i) => {
    if (!best) return i.status;
    return invOrder.indexOf(i.status) > invOrder.indexOf(best) ? i.status : best;
  }, null);
  if (bestInv) statusRawMaterial = RAW_MATERIAL_LABEL[bestInv];
  else if (myMaterialPOs.some((p) => p.approved)) statusRawMaterial = "WAITING INVOICE";

  let statusProduksi = "BELUM MULAI";
  const prodOrder = ["FULL_WAITING_MATERIAL", "PARTIAL_WAITING_MATERIAL", "PARTIAL_PRODUCTION", "PRODUCTION", "DELIVERY", "INVOICE", "PAID", "FULLY_PAID"];
  // maklonPoDisplayStatus, BUKAN p.status mentah — p.status berhenti maju di DELIVERY selamanya
  // begitu billing pindah ke jalur VendorInvoice baru (lihat catatan panjang di
  // maklonPoDisplayStatus). Bug ini sudah kejadian 4x di halaman lain (PO Produksi vendor,
  // Monitoring Produksi, PO Approval Procurement, PO Maklon Finance) — halaman ini (dipakai PPIC &
  // SCM Monitoring) kelewatan waktu itu karena mrpStatusBadges belum menerima vendorInvoices sama
  // sekali.
  const bestProd = myMaklonPOs.reduce<string | null>((best, p) => {
    const status = maklonPoDisplayStatus(p, vendorInvoices);
    if (!best) return status;
    return prodOrder.indexOf(status) > prodOrder.indexOf(best) ? status : best;
  }, null);
  if (bestProd) statusProduksi = PRODUKSI_LABEL[bestProd];

  return { statusPO, statusRawMaterial, statusProduksi };
}

export function materialPoBadge(status: MaterialPO["status"]) {
  const map: Record<MaterialPO["status"], { label: string; tone: "neutral" | "info" | "warning" | "success" | "danger" | "rework" }> = {
    WAITING_INVOICE: { label: "WAITING INVOICE", tone: "warning" },
    INVOICE: { label: "INVOICE", tone: "info" },
    PAYMENT: { label: "PAYMENT", tone: "info" },
    DELIVERY_MATERIAL: { label: "DELIVERY MATERIAL", tone: "info" },
    PROSES_PRODUKSI: { label: "PROSES PRODUKSI", tone: "rework" },
    CANCELLED: { label: "CANCELLED", tone: "neutral" },
  };
  return map[status];
}

export type MaterialPoFullStatus =
  | "WAITING_APPROVAL"
  | "WAITING_INVOICE"
  | "WAITING_INVOICE_PARTIAL"
  | "INVOICE"
  | "PAID"
  | "CANCEL"
  | "DELIVERY"
  | "RECEIVING"
  | "PRODUCTION"
  | "FINISH_GOOD"
  | "DELIVERED_FROM_VENDOR"
  | "SELESAI";

/** Status gabungan 1 PO material dari awal (approval) sampai BENAR-BENAR selesai — dulu berhenti
 *  di FINISH_GOOD (target Finish Good tercapai), padahal itu belum berarti barangnya sudah
 *  keluar dari vendor produksi ATAU vendor produksinya sudah dibayar lunas. Sekarang lanjut ke:
 *  - DELIVERED_FROM_VENDOR: FG untuk MRP+vendor produksi ini sudah ada koli yang `deliveredAt`
 *    (lihat createDeliveryKoli/deliverKoliResiGroup di store.ts) — barang sudah keluar dari vendor.
 *  - SELESAI: DAN invoice vendor (maklon) untuk MRP+vendor itu sudah lunas (retensi+tahap1
 *    terbayar, lihat vendorInvoicePaymentStatus) — baru dianggap benar-benar tuntas end-to-end. */
export function materialPoFullStatus(
  po: MaterialPO,
  invoices: RawMaterialInvoice[],
  productionBatches: ProductionBatch[] = [],
  productionResults: ProductionResult[] = [],
  mrpDetails: MrpDetail[] = [],
  deliveryKolis: DeliveryKoli[] = [],
  vendorInvoices: VendorInvoice[] = [],
  maklonPOs: MaklonPO[] = []
): MaterialPoFullStatus {
  productionBatches = onlyVendor(productionBatches, po.vendorProduksi);
  productionResults = onlyVendor(productionResults, po.vendorProduksi);
  if (po.status === "CANCELLED") return "CANCEL";
  if (!po.approved) return "WAITING_APPROVAL";
  if (po.invoicedRolls === 0) return "WAITING_INVOICE";
  if (po.invoicedRolls < po.rollCount) return "WAITING_INVOICE_PARTIAL";

  const rank = ["INVOICED", "PAID", "DELIVERY", "RECEIVING", "WAITING_PRODUCTION", "PRODUCTION_DONE"];
  let bestIdx = -1;
  for (const inv of invoices) {
    if (inv.poId !== po.id) continue;
    const idx = rank.indexOf(inv.status);
    if (idx > bestIdx) bestIdx = idx;
  }
  const bestStatus = bestIdx >= 0 ? rank[bestIdx] : "INVOICED";

  // INVOICED (sudah dibuatkan Paying Voucher, belum dibayar Finance) dan PAID (sudah dibayar)
  // dulu digabung jadi satu label "INVOICE" -- Finance klik "Bayar" tidak kelihatan bedanya sama
  // sekali di Material Tracking. Sekarang dipisah jadi 2 status.
  if (bestStatus === "INVOICED") return "INVOICE";
  if (bestStatus === "PAID") return "PAID";
  if (bestStatus === "DELIVERY") return "DELIVERY";

  // "Sudah mulai produksi" sekarang juga dianggap benar begitu vendor klik "Mulai Produksi" di
  // portalnya (MaklonPO.status jadi PRODUCTION/PARTIAL_PRODUCTION lewat advanceMaklonProductionAction,
  // dipanggil dari Good Receive) -- TIDAK cuma menunggu roll benar-benar di-cutting. Dulu status di
  // sini nyangkut di RECEIVING walau vendor sudah kelihatan "sedang produksi" di portalnya sendiri,
  // bikin Procurement/Finance yang cuma lihat Material Tracking mengira belum ada progres apa-apa.
  const vendorStartedProduction = maklonPOs.some(
    (m) => m.mrpId === po.mrpId && m.vendorProduksi === po.vendorProduksi && (m.status === "PRODUCTION" || m.status === "PARTIAL_PRODUCTION")
  );
  const startedProduction =
    vendorStartedProduction ||
    po.colorBreakdown.some((c) => productionBatches.some((b) => b.mrpId === po.mrpId && b.warna === c.warna && b.lengan === c.lengan && b.cuttingAt));
  if (!startedProduction) return "RECEIVING";

  const finished = po.colorBreakdown.every((c) => {
    const target = targetSizesForGroup(po.mrpId, c.warna, c.lengan, mrpDetails, productionBatches);
    const targetTotal = Object.values(target).reduce((a, b) => a + b, 0);
    if (targetTotal <= 0) return false;
    const groupKey = po.mrpId + "|" + c.warna + "|" + c.lengan;
    const fgTotal = Object.values(cumulativeSizeQtyForGroup(groupKey, "FG", productionResults)).reduce((a, b) => a + b, 0);
    return fgTotal >= targetTotal;
  });
  if (!finished) return "PRODUCTION";

  const delivered = deliveryKolis.some((k) => k.mrpId === po.mrpId && k.vendorProduksi === po.vendorProduksi && k.deliveredAt);
  if (!delivered) return "FINISH_GOOD";

  // Invoice gabungan dibayar per MRP: yang dinilai hanya pembayaran bagian MRP PO ini.
  const vendorFullyPaid = vendorInvoices.some((vi) => vi.vendorProduksi === po.vendorProduksi && vi.lines.some((l) => l.mrpId === po.mrpId) && !!vendorInvoicePart(vi, po.mrpId)?.paid);
  return vendorFullyPaid ? "SELESAI" : "DELIVERED_FROM_VENDOR";
}

export function materialPoFullStatusBadge(status: MaterialPoFullStatus) {
  const map: Record<MaterialPoFullStatus, { label: string; tone: "neutral" | "info" | "warning" | "success" | "danger" | "rework" | "active" | "locked" | "done" }> = {
    // Label = status staging standar (lib/mrp/flowStatus.ts FLOW_STAGES, owner 2026-11-16). Kunci internal tidak berubah.
    WAITING_APPROVAL: { label: "Approval PO", tone: "warning" },
    WAITING_INVOICE: { label: "Approval PO", tone: "neutral" },
    WAITING_INVOICE_PARTIAL: { label: "PV Material", tone: "rework" },
    INVOICE: { label: "PV Material", tone: "info" },
    PAID: { label: "Paid", tone: "success" },
    CANCEL: { label: "Dibatalkan", tone: "danger" },
    // Revisi 2026-09-28 (owner: "bedakan warna status delivery dan paid") -- tone "active" (teal)
    // dan "success" (hijau) di TONE_CLASSES (components/ui/status-pill.tsx) sama-sama pastel &
    // kelewat mirip di badge kecil. DELIVERY dipindah ke "info" (biru) supaya kontras jelas
    // terhadap PAID (hijau) sekilas pandang, tanpa perlu ubah tone lain yang juga pakai "active"
    // (DELIVERED_FROM_VENDOR di bawah -- disengaja dibiarkan, itu tahap SETELAH RECEIVING/PRODUCTION,
    // tidak pernah muncul berdampingan langsung dengan PAID di 1 tabel yang sama seperti DELIVERY).
    DELIVERY: { label: "Delivery Material", tone: "info" },
    RECEIVING: { label: "Receiving Material", tone: "rework" },
    PRODUCTION: { label: "Cutting", tone: "locked" },
    FINISH_GOOD: { label: "Done FG", tone: "success" },
    DELIVERED_FROM_VENDOR: { label: "Delivery FG", tone: "active" },
    SELESAI: { label: "Delivery FG", tone: "done" },
  };
  return map[status];
}

export type MaterialPoStageBreakdown = {
  totalRolls: number;
  /** Belum diinvoice ATAU sudah diinvoice tapi roll-nya belum ditandai datang (Good Receive) --
   *  gabungan "belum sampai vendor" tanpa membedakan tahap invoice/bayar/kirim, karena dari sisi
   *  Produksi yang penting cuma "sudah di tangan vendor atau belum". */
  waitingRolls: number;
  /** Sudah di-Good Receive vendor (rollArrivalProgress arrived) TAPI warna/lengan itu belum masuk
   *  cutting/produksi sama sekali. */
  receivedRolls: number;
  /** Sudah di-Good Receive DAN warna/lengan itu sudah mulai cutting/produksi -- pakai kriteria
   *  SAMA PERSIS dengan `startedProduction` di materialPoFullStatus (vendor klik "Mulai Produksi"
   *  ATAU ada batch ber-cuttingAt), supaya kedua tampilan selalu konsisten. Granularitas per PO
   *  material (bukan per warna/lengan) -- kalau PO ini mencakup >1 warna/lengan dan HANYA
   *  sebagian yang sudah cutting, roll yang sudah datang tetap dihitung "sudah masuk produksi"
   *  semua (approksimasi yang sama dipakai materialPoFullStatus, bukan pelacakan per roll fisik).
   */
  productionRolls: number;
};

export function materialPoStageBreakdown(po: MaterialPO, invoices: RawMaterialInvoice[], maklonPOs: MaklonPO[] = [], productionBatches: ProductionBatch[] = []): MaterialPoStageBreakdown {
  const invoicesForPo = invoices.filter((i) => i.poId === po.id);
  const arrivedRolls = invoicesForPo.reduce((n, inv) => n + rollArrivalProgress(inv).arrived, 0);
  const totalRolls = po.rollCount;
  const waitingRolls = Math.max(0, totalRolls - arrivedRolls);

  const vendorStartedProduction = maklonPOs.some((m) => m.mrpId === po.mrpId && m.vendorProduksi === po.vendorProduksi && (m.status === "PRODUCTION" || m.status === "PARTIAL_PRODUCTION"));
  const startedProduction = vendorStartedProduction || po.colorBreakdown.some((c) => productionBatches.some((b) => b.mrpId === po.mrpId && b.warna === c.warna && b.lengan === c.lengan && b.cuttingAt));

  return {
    totalRolls,
    waitingRolls,
    receivedRolls: startedProduction ? 0 : arrivedRolls,
    productionRolls: startedProduction ? arrivedRolls : 0,
  };
}

/** Tarif ongkir FLAT per kg dari Master Data "Ekspedisi" (`ekspedisi_rates`, lihat
 *  EkspedisiRateRow di masterData.ts) -- MENGGANTIKAN tarif tier/berjenjang hardcode lama
 *  (EKSPEDISI_RATES di lib/mrp/seed.ts, sudah dihapus). Matching nama EXACT (case-sensitive,
 *  tanpa trim) -- ekspedisi yang namanya tidak ketemu di `rates` SENGAJA menghasilkan ongkir 0
 *  (bukan fallback tarif lama), supaya Procurement sadar harus menambahkan barisnya di Master
 *  Data. `rates` di-thread dari pemanggil (fungsi ini harus tetap pure, tidak boleh baca store). */
export function ekspedisiPrice(ekspedisi: string, beratKg: number, rates: EkspedisiRateRow[]): number {
  const rate = rates.find((r) => r.nama === ekspedisi);
  if (!rate) return 0;
  return Math.round(rate.pricePerKg * beratKg);
}

/** Item 2026-09-11 (feedback: "Checkbox Koli yang mau dikirim (disamakan ekspedisinya - jadi satu
 *  resi)" -- migration 0026): ongkir RIIL 1 koli. Kalau koli ini bagian dari grup resi
 *  (`resiGroupId`, >=1 koli dikirim bareng lewat SATU aksi "Set Ekspedisi & Resi"), tarif
 *  ekspedisi (flat per kg, lihat ekspedisiPrice) dihitung dari BERAT TOTAL seluruh koli SEGRUP
 *  (1 resi = SATU KALI timbang riil di ekspedisi, `Math.round` sekali di level grup -- bukan
 *  dijumlah dari tarif per-koli terpisah) -- lalu DIPRORATA BALIK ke koli ini berdasar porsi
 *  beratnya dari total grup, supaya "ongkir per koli" (yang owner minta tetap ada sebagai
 *  catatan/histori) tetap masuk akal & jumlah semua koli dalam 1 grup PERSIS balik ke ongkir riil
 *  1 resi itu (tidak lebih/kurang dari yang benar-benar dibayar).
 *
 *  Koli TANPA `resiGroupId` (data lama sebelum migration 0026, atau -- karena SEKARANG setiap
 *  koli SELALU dapat resiGroupId begitu ekspedisinya di-set -- pada praktiknya cuma kasus data
 *  lama) dihitung APA ADANYA seperti sebelumnya (grup isinya cuma dirinya sendiri, portion = 1) --
 *  MENGGANTIKAN semua pemanggilan `ekspedisiPrice(k.ekspedisi, k.beratKoli ?? 0)` langsung di
 *  seluruh app (autoOngkirForInvoice, hppRowsForInvoicePerRoll, halaman Pengiriman). */
/** Ekspedisi yang menimbulkan biaya (pengiriman internal vendor, mis. MKS, tidak). Dipakai Invoice Ekspedisi dan gate Bongkar Koli. */
export function isEkspedisiBerbiaya(ekspedisi: string): boolean {
  return !!ekspedisi && !/^pengiriman internal/i.test(ekspedisi.trim());
}

/** Biaya ekspedisi AKTUAL (Rp, total satu resi) hasil validasi Procurement lewat Invoice Ekspedisi (migration 0088), atau null kalau resi ini belum divalidasi. */
export function ekspedisiActualBiaya(koli: DeliveryKoli): number | null {
  const inv = koli.ekspedisiInvoice;
  return inv && Number.isFinite(inv.biaya) && inv.biaya > 0 ? inv.biaya : null;
}

/** Koli-koli yang menanggung SATU biaya aktual: semua koli dengan `ekspedisiInvoice.groupKey` yang sama (invoice gabungan), atau satu grup resi (`resiGroupId`),
 *  atau koli itu sendiri (koli lama tanpa grup). Koli yang dioper wajib sudah punya `ekspedisiInvoice`. */
function ekspedisiInvoiceMembers(koli: DeliveryKoli, allKolis: DeliveryKoli[]): DeliveryKoli[] {
  const gk = koli.ekspedisiInvoice?.groupKey;
  if (gk) return koliIndex(allKolis).byEkspedisiGroup.get(gk) ?? [];
  if (koli.resiGroupId) return resiGroupMembers(koli.resiGroupId, allKolis);
  return [koli];
}

/** [wh-cepat 2026-12-10] Indeks daftar koli pengiriman, dibuat SEKALI per array `deliveryKolis` (store selalu mengganti array, tidak pernah mengubah isinya di tempat).
 *  Dulu tiap baris HPP menyaring ULANG seluruh koli (semua vendor, semua riwayat) untuk mencari koli segrup resi, koli yang membawa satu roll+size, dan
 *  roll yang sudah dikirim -- dikalikan semua baris invoice vendor, halaman Penerimaan Warehouse (dan badge-nya) jadi sangat lambat dimuat.
 *  Hasil indeks SAMA PERSIS dengan penyaringan lama (urutan koli dipertahankan sesuai urutan array). */
type KoliIndex = {
  byResiGroup: Map<string, DeliveryKoli[]>;
  byEkspedisiGroup: Map<string, DeliveryKoli[]>;
  /** vendorProduksi + "\u0000" + mrpId -> koli. */
  byVendorMrp: Map<string, DeliveryKoli[]>;
  /** Roll yang dibawa minimal satu koli (lewat `sourceBatchIds` koli atau `sourceBatchId` item). */
  shippedBatchIds: Set<string>;
  /** roll + size -> klaim per koli (qty item ber-`sourceBatchId` > 0), sudah diurutkan seperti `koliClaimsForRollSize`. */
  claimsByRollSize: Map<string, { koli: DeliveryKoli; qty: number }[]>;
  /** Koli PERTAMA yang mencantumkan roll di `sourceBatchIds` (koli lama). */
  legacyKoliByRoll: Map<string, DeliveryKoli>;
  /** [finance-cepat] id -> koli PERTAMA ber-id itu (= `kolis.find((k) => k.id === id)`). */
  byId: Map<string, DeliveryKoli>;
};
const koliIndexCache = new WeakMap<DeliveryKoli[], KoliIndex>();
const rollSizeKey = (rollId: string, size: string) => rollId + "\u0000" + size;
function pushTo<K, V>(m: Map<K, V[]>, key: K, v: V) {
  const arr = m.get(key);
  if (arr) arr.push(v);
  else m.set(key, [v]);
}
function koliIndex(kolis: DeliveryKoli[]): KoliIndex {
  const hit = koliIndexCache.get(kolis);
  if (hit) return hit;
  const idx: KoliIndex = { byResiGroup: new Map(), byEkspedisiGroup: new Map(), byVendorMrp: new Map(), shippedBatchIds: new Set(), claimsByRollSize: new Map(), legacyKoliByRoll: new Map(), byId: new Map() };
  for (const k of kolis) {
    if (!idx.byId.has(k.id)) idx.byId.set(k.id, k);
    if (k.resiGroupId) pushTo(idx.byResiGroup, k.resiGroupId, k);
    pushTo(idx.byVendorMrp, k.vendorProduksi + "\u0000" + k.mrpId, k);
    const gk = k.ekspedisiInvoice?.groupKey;
    if (gk) pushTo(idx.byEkspedisiGroup, gk, k);
    for (const rollId of k.sourceBatchIds ?? []) {
      idx.shippedBatchIds.add(rollId);
      if (!idx.legacyKoliByRoll.has(rollId)) idx.legacyKoliByRoll.set(rollId, k);
    }
    const qtyByKey = new Map<string, number>();
    for (const it of k.items) {
      if (it.sourceBatchId === undefined || it.sourceBatchId === null) continue;
      idx.shippedBatchIds.add(it.sourceBatchId);
      if (it.qty > 0) {
        const key = rollSizeKey(it.sourceBatchId, it.size);
        qtyByKey.set(key, (qtyByKey.get(key) ?? 0) + it.qty);
      }
    }
    for (const [key, qty] of qtyByKey) if (qty > 0) pushTo(idx.claimsByRollSize, key, { koli: k, qty });
  }
  for (const claims of idx.claimsByRollSize.values()) {
    claims.sort((a, b) => (a.koli.createdAt !== b.koli.createdAt ? (a.koli.createdAt < b.koli.createdAt ? -1 : 1) : a.koli.id < b.koli.id ? -1 : a.koli.id > b.koli.id ? 1 : 0));
  }
  koliIndexCache.set(kolis, idx);
  return idx;
}
/** Sama dengan `allKolis.filter((k) => k.resiGroupId === resiGroupId)` (resiGroupId tidak kosong). */
function resiGroupMembers(resiGroupId: string, allKolis: DeliveryKoli[]): DeliveryKoli[] {
  return koliIndex(allKolis).byResiGroup.get(resiGroupId) ?? [];
}

export function koliOngkirShare(koli: DeliveryKoli, allKolis: DeliveryKoli[], rates: EkspedisiRateRow[]): number {
  if (!koli.ekspedisi) return 0;
  // Biaya AKTUAL hasil validasi Procurement (Invoice Ekspedisi, migration 0088) menggantikan tarif master untuk resi ini; dibagi ke koli menurut berat
  // (berat semua 0 = dibagi rata). Resi yang belum divalidasi tetap memakai tarif per kg Master Data Ekspedisi (vendor tidak mengisi biaya sendiri).
  const actual = ekspedisiActualBiaya(koli);
  if (actual != null) {
    const members = ekspedisiInvoiceMembers(koli, allKolis);
    const weight = members.reduce((s, k) => s + (k.beratKoli ?? 0), 0);
    return weight > 0 ? actual * ((koli.beratKoli ?? 0) / weight) : actual / Math.max(1, members.length);
  }
  if (!koli.resiGroupId) return ekspedisiPrice(koli.ekspedisi, koli.beratKoli ?? 0, rates);
  const group = resiGroupMembers(koli.resiGroupId, allKolis);
  const totalWeight = group.reduce((s, k) => s + (k.beratKoli ?? 0), 0);
  if (totalWeight <= 0) return 0;
  const totalOngkir = ekspedisiPrice(koli.ekspedisi, totalWeight, rates);
  return totalOngkir * ((koli.beratKoli ?? 0) / totalWeight);
}

/** Rincian `koliOngkirShare` untuk unduhan HPP (rumus Excel yang bisa ditelusuri): ongkir koli = ongkirResi x beratKoli / beratResi. Angka akhir
 *  SAMA dengan `koliOngkirShare` (koli tanpa grup resi: resi = koli itu sendiri; ekspedisi kosong atau berat resi 0 = semua 0). */
export function koliOngkirBreakdown(koli: DeliveryKoli, allKolis: DeliveryKoli[], rates: EkspedisiRateRow[]): { ongkirResi: number; beratResi: number; beratKoli: number } {
  const beratKoli = koli.beratKoli ?? 0;
  if (!koli.ekspedisi) return { ongkirResi: 0, beratResi: koli.resiGroupId ? resiGroupMembers(koli.resiGroupId, allKolis).reduce((s, k) => s + (k.beratKoli ?? 0), 0) : beratKoli, beratKoli };
  const actual = ekspedisiActualBiaya(koli);
  // Biaya aktual (Invoice Ekspedisi) dipakai apa adanya; share koli = ongkirResi x beratKoli / beratResi, sama dengan koliOngkirShare.
  // Invoice gabungan (beberapa grup resi bernomor sama): beratResi = berat SEMUA koli yang tercakup invoice itu.
  if (actual != null) return { ongkirResi: actual, beratResi: ekspedisiInvoiceMembers(koli, allKolis).reduce((s, k) => s + (k.beratKoli ?? 0), 0), beratKoli };
  if (!koli.resiGroupId) return { ongkirResi: ekspedisiPrice(koli.ekspedisi, beratKoli, rates), beratResi: beratKoli, beratKoli };
  const beratResi = resiGroupMembers(koli.resiGroupId, allKolis).reduce((s, k) => s + (k.beratKoli ?? 0), 0);
  return { ongkirResi: beratResi > 0 ? ekspedisiPrice(koli.ekspedisi, beratResi, rates) : 0, beratResi, beratKoli };
}

function koliOngkirDetail(koli: DeliveryKoli, allKolis: DeliveryKoli[], rates: EkspedisiRateRow[], pcsKoli: number) {
  return { ...koliOngkirBreakdown(koli, allKolis, rates), pcsKoli };
}

/** Status approval SCM untuk MRP yang diajukan PPIC — gerbang sebelum Procurement bisa bikin PO
 *  (lihat selectable di app/procurement/po-approval/page.tsx). Dipakai di halaman PPIC (kolom
 *  "Status SCM"), halaman approval & monitoring SCM. */
export function ppicApprovalBadge(status: PpicApprovalStatus): { label: string; tone: "neutral" | "warning" | "success" | "danger" } {
  const map: Record<PpicApprovalStatus, { label: string; tone: "neutral" | "warning" | "success" | "danger" }> = {
    DRAFT: { label: "DRAFT", tone: "neutral" },
    WAITING_PPIC_APPROVAL: { label: "MENUNGGU APPROVAL SCM", tone: "warning" },
    PPIC_APPROVED: { label: "DISETUJUI SCM", tone: "success" },
    REJECTED: { label: "DITOLAK SCM", tone: "danger" },
  };
  return map[status];
}

/** Tahapan MRP (owner 2026-11-16: "status 1 saja, by staging progress seperti Odoo"): satu status per MRP yang menggabungkan
 *  Status SCM, Status PO, Status Raw Material, dan Status Produksi menjadi posisi di alur. Diturunkan dari label yang sama
 *  dengan kolom-kolom status itu (mrpStatusBadges + ppicApprovalBadge), tidak ada rumus baru:
 *   Approval SCM  : MRP belum disetujui SCM (draft / menunggu)
 *   PO            : disetujui SCM, PO belum disetujui semua
 *   Material      : PO disetujui, produksi belum mulai / menunggu material
 *   Produksi      : produksi berjalan (sebagian atau penuh)
 *   Pengiriman    : status produksi DELIVERY
 *   Tagihan       : sudah ditagih vendor (INVOICE / PAID sebagian)
 *   Selesai       : FULLY PAID
 *  MRP yang ditolak SCM berstatus "Ditolak SCM" (di luar alur). */
export const MRP_STAGES = ["Approval SCM", "PO", "Material", "Produksi", "Pengiriman", "Tagihan", "Selesai"] as const;
export type MrpStage = (typeof MRP_STAGES)[number] | "Ditolak SCM";

export function mrpStage(ppicApproval: PpicApprovalStatus | undefined, badges: { statusPO: string; statusRawMaterial: string; statusProduksi: string }): MrpStage {
  if (ppicApproval === "REJECTED") return "Ditolak SCM";
  const prod = badges.statusProduksi;
  if (prod === "FULLY PAID") return "Selesai";
  if (prod === "INVOICE" || prod === "PAID") return "Tagihan";
  if (prod === "DELIVERY") return "Pengiriman";
  if (prod === "PRODUCTION" || prod === "PARTIAL PRODUCTION") return "Produksi";
  if (ppicApproval === "DRAFT" || ppicApproval === "WAITING_PPIC_APPROVAL") return "Approval SCM";
  if (badges.statusPO !== "PO APPROVED") return "PO";
  return "Material";
}

export function maklonPoBadge(po: Pick<MaklonPO, "status" | "qty">) {
  // qty bisa turun ke 0 lewat transferMaterial/closePoWithReason (seluruh material dipindahkan
  // ke vendor lain) — status ASLI (mis. FULL_WAITING_MATERIAL) sengaja dipertahankan sebagai
  // histori di store (lihat transferMaterial di store.ts), tapi kalau ditampilkan apa adanya di
  // tabel jadi menyesatkan: PO Vendor Produksi dengan qty 0 seolah masih ada kerjaan pending,
  // padahal materialnya sudah sepenuhnya dialihkan. Override LABEL TAMPILAN saja di sini (bukan
  // status yang tersimpan) begitu qty sudah 0, supaya baris cancelledLines/histori tetap utuh.
  if (po.qty === 0) return { label: "DIPINDAHKAN — QTY KOSONG", tone: "neutral" as const };
  const map: Record<MaklonPO["status"], { label: string; tone: "neutral" | "info" | "warning" | "success" | "danger" }> = {
    FULL_WAITING_MATERIAL: { label: "WAITING MATERIAL", tone: "warning" },
    PARTIAL_WAITING_MATERIAL: { label: "PARTIAL WAITING MATERIAL", tone: "warning" },
    PRODUCTION: { label: "PRODUCTION", tone: "info" },
    PARTIAL_PRODUCTION: { label: "PARTIAL PRODUCTION", tone: "info" },
    DELIVERY: { label: "DELIVERY", tone: "info" },
    INVOICE: { label: "INVOICE", tone: "warning" },
    PAID: { label: "PAID", tone: "success" },
    FULLY_PAID: { label: "FULLY PAID", tone: "success" },
  };
  return map[po.status];
}

/** Status "logis" 1 PO Maklon buat ditampilkan — `po.status` MENTAH sekarang berhenti maju di
 *  DELIVERY selamanya: jalur billing LAMA (`submitMaklonInvoice`, per-PO) yang dulu memajukan
 *  status ini ke INVOICE/PAID/FULLY_PAID sudah di-deprecate jadi no-op (lihat catatan di
 *  lib/mrp/store.ts), sementara jalur BARU (`createVendorInvoice`/`payVendorInvoice`, per-pcs via
 *  `VendorInvoice`) tidak pernah menyentuh field `MaklonPO.status` sama sekali. Efeknya: PO yang
 *  sudah full diinvoice + dibayar lunas lewat Invoice Vendor tetap kelihatan "DELIVERY" selamanya
 *  di halaman manapun yang baca `po.status` mentah — padahal Finance/Procurement sudah benar
 *  nampilin "Lunas"/"PAID" di panel invoice vendor-nya sendiri (`VendorInvoice`, lihat
 *  vendorInvoicePaymentStatus). Fungsi ini menyatukan keduanya supaya SEMUA halaman yang nampilin
 *  status PO Maklon (PO Produksi Saya vendor, Monitoring Produksi, PO Approval Procurement, PO
 *  Maklon Finance) konsisten dengan status invoice yang sesungguhnya — bukan cuma di panel
 *  invoice itu sendiri. Status produksi (WAITING_MATERIAL..PRODUCTION) apa adanya (masih akurat,
 *  masih di-drive advanceMaklonProduction); begitu sampai DELIVERY, dicek lagi ke VendorInvoice
 *  yang match mrpId+vendorProduksi buat tahu sejauh mana proses invoice-nya. */
export function maklonPoDisplayStatus(po: Pick<MaklonPO, "mrpId" | "vendorProduksi" | "status">, vendorInvoices: VendorInvoice[]): MaklonPO["status"] {
  if (po.status !== "DELIVERY") return po.status;
  const related = vendorInvoices.filter((inv) => inv.vendorProduksi === po.vendorProduksi && inv.lines.some((l) => l.mrpId === po.mrpId));
  if (related.length === 0) return "DELIVERY";
  if (related.every((inv) => vendorInvoicePart(inv, po.mrpId)?.paid)) return "FULLY_PAID";
  return "INVOICE"; // SUBMITTED/REVISION/APPROVED — sudah diajukan, masih dalam proses review/pembayaran Finance.
}

/** Badge status PO Maklon yang BENAR-BENAR bedain "menunggu approval Finance" dari "sudah
 *  di-approve, tinggal menunggu material/produksi" — `maklonPoBadge`/`maklonPoDisplayStatus`
 *  murni baca `status` (FULL_WAITING_MATERIAL dst), yang TIDAK berubah begitu di-approve (lihat
 *  approveMaklonPoAction, cuma flip `approved`, status produksi dipertahankan apa adanya).
 *  Sebelumnya label FULL_WAITING_MATERIAL sempat diganti jadi "WAITING APPROVAL" langsung (atas
 *  permintaan awal), tapi itu jadi SELALU nyangkut di situ walau PO sudah di-approve dan
 *  materialnya sudah di-set delivery segala macam — membingungkan (lihat feedback: "approval
 *  darimana? padahal sudah diset delivery"). Sekarang: cuma tampilkan "WAITING APPROVAL" kalau
 *  MEMANG `!po.approved`; begitu sudah di-approve, langsung ke status produksi asli
 *  (WAITING MATERIAL dst) dari maklonPoBadge seperti biasa. */
export function maklonPoBadgeWithApproval(po: Pick<MaklonPO, "mrpId" | "vendorProduksi" | "status" | "qty" | "approved">, vendorInvoices: VendorInvoice[]) {
  if (!po.approved) return { label: "WAITING APPROVAL", tone: "warning" as const };
  return maklonPoBadge({ ...po, status: maklonPoDisplayStatus(po, vendorInvoices) });
}

/** Status PO Produksi untuk portal vendor selagi masih menunggu bahan (revisi 2026-10-28, owner): menggantikan "WAITING MATERIAL" /
 *  "PARTIAL WAITING MATERIAL" dengan tahap bahan MRP yang SAMA dengan PO itu (PO Material, invoice, pembayaran, pengiriman, penerimaan),
 *  supaya vendor tahu bahan mana yang ditunggu. Mengembalikan null kalau PO tidak sedang menunggu bahan (pakai badge biasa). Hanya tampilan. */
export function maklonMaterialStageBadge(
  po: Pick<MaklonPO, "mrpId" | "vendorProduksi" | "status" | "qty" | "approved" | "startedColors">,
  vendorInvoices: VendorInvoice[],
  materialPOs: MaterialPO[],
  invoices: RawMaterialInvoice[]
): { label: string; tone: "warning" | "info" | "success" } | null {
  if (!po.approved || po.qty === 0) return null;
  const status = maklonPoDisplayStatus(po, vendorInvoices);
  if (status !== "FULL_WAITING_MATERIAL" && status !== "PARTIAL_WAITING_MATERIAL") return null;
  const mine = invoices.filter((i) => i.mrpId === po.mrpId && i.destinationVendor === po.vendorProduksi);
  const hasApprovedMaterialPo = materialPOs.some((p) => p.mrpId === po.mrpId && p.vendorProduksi === po.vendorProduksi && p.status !== "CANCELLED" && p.approved);
  if (mine.length === 0) return hasApprovedMaterialPo ? { label: "MENUNGGU INVOICE MATERIAL", tone: "warning" } : { label: "PROSES PO MATERIAL", tone: "warning" };
  const received = (i: RawMaterialInvoice) => i.status === "RECEIVING" || i.status === "WAITING_PRODUCTION" || i.status === "PRODUCTION_DONE";
  if (mine.some(received)) {
    return mine.every((i) => received(i) && invoiceFullyArrived(i)) ? { label: "SIAP PRODUKSI", tone: "success" } : { label: "MATERIAL SEBAGIAN DITERIMA", tone: "info" };
  }
  // Belum ada yang diterima: pakai tahap invoice yang paling awal (bahan baru dianggap siap kalau semuanya sudah sampai tahap itu).
  if (mine.some((i) => i.status === "INVOICED")) return { label: "MENUNGGU PEMBAYARAN MATERIAL", tone: "warning" };
  if (mine.some((i) => i.status === "PAID")) return { label: "MENUNGGU PENGIRIMAN MATERIAL", tone: "warning" };
  if (mine.some((i) => i.status === "DELIVERY")) return { label: "MATERIAL DALAM PENGIRIMAN", tone: "info" };
  return { label: "MENUNGGU INVOICE MATERIAL", tone: "warning" };
}

/** Invoice material yang MENUNGGU PEMBAYARAN: berstatus INVOICED, atau sudah dimajukan Sysadmin ke DELIVERY sebelum dibayar ("terima lebih awal",
 *  migration 0089) dan belum punya tanggal bayar. Satu-satunya definisi "belum dibayar" untuk Finance (antrean bayar, badge, dashboard). */
export function invoiceAwaitingPayment(i: Pick<RawMaterialInvoice, "status" | "earlyRelease" | "paidAt">): boolean {
  return i.status === "INVOICED" || (!!i.earlyRelease && !i.paidAt);
}

/** Status bayar 1 PO material (owner 2026-12-12, Riwayat PO Material Finance): "PAID" kalau SEMUA roll PO sudah diinvoice dan setiap invoice-nya sudah
 *  dibayar; selain itu "UNPAID" (belum diinvoice, sebagian roll diinvoice, atau ada invoice yang masih menunggu pembayaran). Hanya dua keadaan. */
export function materialPoPaymentStatus(po: Pick<MaterialPO, "id" | "rollCount" | "invoicedRolls">, invoices: RawMaterialInvoice[]): "PAID" | "UNPAID" {
  const mine = invoices.filter((i) => i.poId === po.id && i.status !== "WAITING_INVOICE");
  if (mine.length === 0 || po.invoicedRolls < po.rollCount) return "UNPAID";
  return mine.every((i) => !invoiceAwaitingPayment(i)) ? "PAID" : "UNPAID";
}

export function invoiceBadge(status: RawMaterialInvoice["status"]) {
  const map: Record<
    RawMaterialInvoice["status"],
    { label: string; tone: "neutral" | "info" | "warning" | "success" | "danger" | "rework" | "active" | "locked" | "done" }
  > = {
    WAITING_INVOICE: { label: "WAITING INVOICE", tone: "warning" },
    INVOICED: { label: "INVOICED", tone: "neutral" },
    PAID: { label: "PAID", tone: "info" },
    DELIVERY: { label: "DELIVERY", tone: "active" },
    RECEIVING: { label: "RECEIVING", tone: "rework" },
    WAITING_PRODUCTION: { label: "WAITING PRODUCTION", tone: "locked" },
    PRODUCTION_DONE: { label: "PRODUCTION DONE", tone: "success" },
  };
  return map[status];
}

export function maklonInvoiceBadge(status: MaklonInvoice["status"]) {
  const map: Record<MaklonInvoice["status"], { label: string; tone: "neutral" | "info" | "warning" | "success" | "danger" | "rework" }> = {
    SUBMITTED: { label: "SUBMITTED", tone: "warning" },
    APPROVED: { label: "APPROVED", tone: "info" },
    PAID: { label: "PAID", tone: "success" },
  };
  return map[status];
}

export function materialReceivedForMaklon(mrpId: string, vendorProduksi: string, invoices: RawMaterialInvoice[]): boolean {
  const receivedStages = ["RECEIVING", "WAITING_PRODUCTION", "PRODUCTION_DONE"];
  return invoices.some((i) => i.mrpId === mrpId && i.destinationVendor === vendorProduksi && receivedStages.includes(i.status));
}

// Revisi 2026-09-30 (owner: "toleransi ditambahkan di master data SCM ... berlaku di semua vendor produksi
// ... sekarang ganti jadi 8%"): toleransi selisih berat TIDAK lagi konstanta 2% -- diatur SCM di Master Data
// SCM (tabel app_number_settings, key "weight_tolerance_pct", migration 0061) dan berlaku untuk SEMUA vendor
// produksi. `DEFAULT_WEIGHT_TOLERANCE_PCT` (8) dipakai sampai nilai dari database sampai (migration belum
// dijalankan / belum dimuat). Nilai AKTIF disimpan di variabel modul ini supaya puluhan pemanggil
// weightVariance/materialClaimsList (client & server) tidak perlu diubah satu-satu: browser mengisinya dari
// snapshot (lib/mrp/store.ts refresh), server mengisinya dari database di awal aksi yang memakainya
// (loadWeightTolerancePct, lib/mrp/weightToleranceServer.ts).
export const DEFAULT_WEIGHT_TOLERANCE_PCT = 8;

let activeWeightTolerancePct = DEFAULT_WEIGHT_TOLERANCE_PCT;

export function setWeightTolerancePct(pct: number): void {
  if (Number.isFinite(pct) && pct >= 0) activeWeightTolerancePct = pct;
}

export function getWeightTolerancePct(): number {
  return activeWeightTolerancePct;
}

// Item 4 (feedback batch 2026-09-04): klaim cuma masuk akal kalau material datang LEBIH RINGAN
// dari yang diinvoice -- kalau lebih BERAT dari invoice, itu bukan kerugian, jadi tidak perlu
// diklaim (disimpan normal, roll tetap bisa dipakai). `withinTolerance` sengaja dipertahankan
// apa adanya (dua arah) supaya konsumen lama yang masih memakainya tidak berubah perilaku --
// `claimable` adalah field TAMBAHAN yang searah, dipakai buat gate klaim/roll-lock yang baru.
// `tolerancePct` opsional -- dipakai untuk simulasi dampak perubahan toleransi (halaman Master Data SCM);
// kalau kosong memakai toleransi aktif.
export function weightVariance(grossKg: number, netKg: number, tolerancePct: number = activeWeightTolerancePct) {
  const diff = netKg - grossKg;
  const pct = grossKg > 0 ? (diff / grossKg) * 100 : 0;
  const withinTolerance = Math.abs(pct) <= tolerancePct;
  const claimable = !withinTolerance && diff < 0;
  return { diff, pct, withinTolerance, claimable };
}

export type MaterialClaimRow = {
  /** invoiceId+"|"+warna+"|"+lengan+"|"+rollIndex — stable id dipakai sebagai key resolusi
   *  klaim (lihat materialClaimResolutions di lib/mrp/store.ts). */
  key: string;
  invoiceId: string;
  poId: string;
  mrpId: string;
  supplier: string;
  vendorProduksi: string;
  warna: string;
  lengan: Lengan;
  rollIndex: number;
  codeRoll?: string;
  codeLot?: string;
  grossKg: number;
  netKg: number;
  diffKg: number;
  pct: number;
  receivedAt: string;
  /** Ada tidaknya foto bukti berat bersih (item 2/3) -- `!!receipt.claimPhotoAt`. Byte foto
   *  sendiri diambil terpisah lewat getMaterialClaimPhotoAction, tidak ada di sini. */
  hasPhoto: boolean;
  /** Item 13 (feedback batch 2026-09-10): "BERAT" = selisih berat di luar toleransi (perilaku
   *  lama, satu-satunya reason sebelum item ini) -- `diffKg`/`pct` bermakna. "FISIK" = cacat
   *  fisik (shading/kotor/dll) diajukan dari resting/cutting, TIDAK ADA selisih berat (`diffKg`/
   *  `pct` selalu 0) -- `note` berisi keterangan cacatnya, ditampilkan sebagai ganti kolom
   *  Selisih di UI. */
  reason: "BERAT" | "FISIK";
  note?: string;
};

/** Tahap alur klaim selisih berat — dipakai di halaman Procurement (Klaim Material) DAN di tab
 *  Cutting vendor (buat mengunci/membuka aksi timbang ulang roll yang diklaim, lihat
 *  production-cutting-tab.tsx). Satu sumber kebenaran supaya kedua sisi selalu sinkron.
 *
 *  JALUR AKTIF (satu-satunya yang bisa dicapai klaim BARU, sejak flow bertahap 2026-09-11):
 *  BELUM (baru terkirim, belum ada tindakan) -> KLAIM_DITERIMA (Procurement klik "Terima Klaim")
 *  -> PV_DIBUAT (Procurement klik "Buat PV Pengganti", lihat createClaimReplacementInvoiceAction)
 *  -> SELESAI (Procurement klik "Tandai Sudah Dikirim" -- sekaligus memindahkan invoice PV
 *  pengganti ke DELIVERY, lihat markClaimReplacementShippedAction) atau otomatis hilang dari
 *  materialClaimsList begitu roll ditimbang ulang & hasilnya sesuai toleransi.
 *
 *  JALUR LEGACY (mekanismenya TIDAK diubah -- cuma untuk baris yang sudah terlanjur ada di DB
 *  dari sebelum flow bertahap ini, tidak ada transisi baru yang bisa masuk ke sini lagi):
 *  RETUR_DIMINTA (Procurement sudah minta retur ke supplier) -> RETUR_DIKIRIM (Procurement tandai
 *  roll pengganti sudah dikirim) -> RETUR_DITERIMA (vendor konfirmasi terima fisik -- BARU di
 *  titik ini vendor boleh timbang ulang) -> SELESAI. */
export type MaterialClaimStage = "BELUM" | "KLAIM_DITERIMA" | "PV_DIBUAT" | "RETUR_DIMINTA" | "RETUR_DIKIRIM" | "RETUR_DITERIMA" | "SELESAI";

export function materialClaimStage(
  key: string,
  resolutions: Record<string, unknown>,
  returRequests: Record<string, unknown>,
  returDeliveries: Record<string, unknown>,
  returReceipts: Record<string, unknown>,
  replacements: Record<string, unknown> = {},
  acceptances: Record<string, unknown> = {}
): MaterialClaimStage {
  // Urutan prioritas: legacy (retur) didahulukan supaya klaim in-flight dari sebelum flow
  // bertahap ini tidak berubah artinya, baru jalur aktif (PV_DIBUAT/KLAIM_DITERIMA) di bawahnya.
  if (resolutions[key]) return "SELESAI";
  if (returReceipts[key]) return "RETUR_DITERIMA";
  if (returDeliveries[key]) return "RETUR_DIKIRIM";
  if (returRequests[key]) return "RETUR_DIMINTA";
  if (replacements[key]) return "PV_DIBUAT";
  if (acceptances[key]) return "KLAIM_DITERIMA";
  return "BELUM";
}

/** Daftar klaim selisih berat KURANG dari toleransi (item 4: cuma roll yang datang LEBIH RINGAN
 *  dari invoice yang diklaim, lihat `weightVariance().claimable`; lebih berat dari invoice bukan
 *  klaim) — diturunkan langsung dari `invoices` (gross per roll ada di `colorEntries[].rolls[idx]`,
 *  net ada di `rollReceipts`), bukan dari field tersendiri — setiap roll yang berhasil disimpan
 *  dengan selisih di luar toleransi & lebih ringan PASTI sudah lewat dialog "Kirim Claim" di Cutting
 *  vendor (lihat components/mrp/production-cutting-tab.tsx), jadi tidak butuh flag terpisah untuk
 *  tahu roll mana yang "diklaim". Dipakai halaman Procurement > Klaim Material. */
export function materialClaimsList(invoices: RawMaterialInvoice[], tolerancePct?: number): MaterialClaimRow[] {
  const out: MaterialClaimRow[] = [];
  for (const inv of invoices) {
    // Bahan hasil migrasi tidak punya supplier yang bisa diklaim -- berat kotornya cuma catatan awal.
    if (isSyntheticSupplier(inv.supplier)) continue;
    for (const c of inv.colorEntries) {
      const colorKey = c.warna + "|" + c.lengan;
      const receipts = inv.rollReceipts[colorKey] ?? [];
      c.rolls.forEach((grossKg, idx) => {
        const receipt = receipts[idx];
        if (!receipt) return;
        const variance = weightVariance(grossKg, receipt.netKg, tolerancePct);
        // Item 13 (feedback batch 2026-09-10): roll ini masuk daftar klaim kalau selisih
        // beratnya claimable (perilaku lama, reason "BERAT") ATAU sudah diklaim FISIK (shading/
        // kotor/dll, tidak ada selisih berat sama sekali, reason "FISIK") -- lihat
        // claimDefectAt/submitCuttingDefectClaimAction. Roll yang sudah pernah diklaim fisik TAPI
        // sudah diresolve (claim_resolved_at, dicek lewat materialClaimStage di UI) TETAP muncul
        // di sini (sama seperti klaim berat lama) -- stage-nya yang menandakan sudah selesai.
        if (!variance.claimable && !receipt.claimDefectAt) return;
        const reason: "BERAT" | "FISIK" = variance.claimable ? "BERAT" : "FISIK";
        out.push({
          key: inv.id + "|" + colorKey + "|" + idx,
          invoiceId: inv.id,
          poId: inv.poId,
          mrpId: inv.mrpId,
          supplier: inv.supplier,
          vendorProduksi: inv.destinationVendor,
          warna: c.warna,
          lengan: c.lengan,
          rollIndex: idx,
          codeRoll: receipt.codeRoll,
          codeLot: receipt.codeLot,
          grossKg,
          netKg: receipt.netKg,
          diffKg: reason === "BERAT" ? variance.diff : 0,
          pct: reason === "BERAT" ? variance.pct : 0,
          receivedAt: receipt.receivedAt,
          hasPhoto: !!receipt.claimPhotoAt,
          reason,
          note: reason === "FISIK" ? receipt.claimDefectNote : undefined,
        });
      });
    }
  }
  return out.sort((a, b) => (a.receivedAt < b.receivedAt ? 1 : -1));
}

/** BUG FIX (2026-09-12, user-reported: roll pengganti klaim tidak bisa di-cutting karena grup
 *  warna/lenganNya sudah "Selesai Produksi" -- Final Produksi tahap 2 terlanjur dikunci SEBELUM
 *  roll pengganti klaim sempat tiba & di-cutting). "Final Produksi" (tahap 2) BUKAN gate
 *  Pengiriman lagi (FG sudah shippable sejak tahap 1) -- jadi TIDAK ADA alasan buru-buru
 *  mengunci tahap 2 selama masih ada klaim material yang belum selesai untuk warna/lengan itu
 *  (rollnya bisa jadi masih "dalam perjalanan" lewat proses klaim). Dipakai sebagai WARNING
 *  (window.confirm di production-final-tab.tsx), BUKAN hard-block server -- vendor tetap boleh
 *  lanjut kalau memang yakin (mis. klaim itu untuk roll yang sudah tidak relevan lagi). */
export function openMaterialClaimsForGroup(
  mrpId: string,
  vendorProduksi: string,
  warna: string,
  lengan: Lengan,
  invoices: RawMaterialInvoice[],
  resolutions: Record<string, unknown>,
  returRequests: Record<string, unknown>,
  returDeliveries: Record<string, unknown>,
  returReceipts: Record<string, unknown>,
  replacements: Record<string, unknown> = {},
  acceptances: Record<string, unknown> = {}
): MaterialClaimRow[] {
  return materialClaimsList(invoices).filter(
    (c) =>
      c.mrpId === mrpId &&
      c.vendorProduksi === vendorProduksi &&
      c.warna === warna &&
      c.lengan === lengan &&
      materialClaimStage(c.key, resolutions, returRequests, returDeliveries, returReceipts, replacements, acceptances) !== "SELESAI"
  );
}

/** Revisi 2026-09-06: saldo deposit VENDOR (supplier) berjalan -- SUM(amount CREDIT) dikurangi
 *  SUM(amount DEBIT) untuk supplier itu. Sengaja dihitung LIVE dari seluruh baris ledger (bukan 1
 *  kolom running-total tersendiri) supaya tidak ada 2 sumber kebenaran saldo yang bisa selisih --
 *  lihat VendorDepositEntry di types.ts. */
export function vendorDepositBalance(supplier: string, entries: VendorDepositEntry[]): number {
  let balance = 0;
  for (const e of entries) {
    if (e.supplier !== supplier) continue;
    balance += e.kind === "CREDIT" ? e.amount : -e.amount;
  }
  return balance;
}

/** Rincian ledger saldo deposit 1 supplier, terurut TERBARU DULU -- dipakai untuk "Lihat rincian"
 *  di Payment (asal-usul saldo, bukan angka blackbox) & halaman Saldo Deposit Vendor. */
export function vendorDepositEntriesFor(supplier: string, entries: VendorDepositEntry[]): VendorDepositEntry[] {
  return entries.filter((e) => e.supplier === supplier).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

/** Semua supplier yang punya minimal 1 baris ledger (aktif maupun saldo sudah 0 lagi karena habis
 *  dipakai) -- dipakai untuk daftar baris di halaman Saldo Deposit Vendor. */
export function vendorDepositSuppliers(entries: VendorDepositEntry[]): string[] {
  return Array.from(new Set(entries.map((e) => e.supplier)));
}

/** Aritmatika "retur + pesan ulang" (lihat createClaimReplacementInvoiceAction) -- helper kecil
 *  murni, dipakai untuk preview live di modal "Buat PV Pengganti" SEBELUM submit, supaya user
 *  paham konsekuensinya (kekurangan bayar vs jadi saldo deposit) sebelum klik. `kredit` = nilai
 *  retur (rate lama x berat lama, per warna/lengan/roll yang diretur -- BUKAN total PV lama).
 *  `selisih` positif berarti kekurangan yang ditagih, negatif berarti jadi saldo deposit. */
export function claimReplacementValue(rateBaru: number, beratBaruKg: number, rateLama: number, beratLamaKg: number): { nilaiBaru: number; kredit: number; selisih: number } {
  const nilaiBaru = rateBaru * beratBaruKg;
  const kredit = rateLama * beratLamaKg;
  return { nilaiBaru, kredit, selisih: nilaiBaru - kredit };
}

/** Alur pemakaian deposit yang dipilih Procurement saat membuat PV pengganti (owner 2026-12-29):
 *  FINANCE = deposit memotong PV, PV tetap diselesaikan Finance di Payment (walau sisanya Rp 0);
 *  LUNAS = deposit memotong PV, PV langsung PAID kalau tertutup penuh, sisanya dibayar Finance;
 *  LUAR_ERP = pembayarannya sepenuhnya di luar ERP (owner 2026-12-29): PV pengganti hanya mencatat lampiran, harga, dan berat -- tanpa Finance dan tanpa deposit. */
export type ClaimDepositAlur = "FINANCE" | "LUNAS" | "LUAR_ERP";
export type ClaimDepositInput = { alur: ClaimDepositAlur; amount: number };

/** Hitungan pemakaian deposit untuk PV pengganti -- dipakai popup (preview) DAN server (validasi), supaya angkanya tidak bisa beda.
 *  `saldo` = saldo deposit supplier SEBELUM kredit retur PV ini masuk; `amount` kosong = bawaan (kredit retur dipakai untuk PV pengganti). */
export function claimDepositPlan(alur: ClaimDepositAlur, amount: number | undefined, saldo: number, kredit: number, nilaiBaru: number) {
  const tersedia = saldo + kredit;
  const maks = Math.max(0, Math.min(tersedia, nilaiBaru));
  const dipakai = Math.min(amount ?? Math.min(maks, kredit), maks);
  const sisaPv = Math.max(0, nilaiBaru - dipakai);
  return { tersedia, maks, dipakai, sisaPv, sisaSaldo: tersedia - dipakai, lunas: alur === "LUNAS" && sisaPv <= 0.5 };
}

/** Awalan kode transaksi PV pengganti yang dibayar di luar ERP: tidak dihitung di pembayaran Finance dan tidak punya catatan deposit. */
export const LUAR_ERP_PREFIX = "LUAR-ERP-";
export function isPaidOutsideErp(i: { kodeTransaksi?: string | null }): boolean {
  return !!i.kodeTransaksi?.startsWith(LUAR_ERP_PREFIX);
}

/** invoiceId asal dari 1 claim key ("invoiceId|warna|lengan|rollIndex", lihat materialClaimsList)
 *  -- dipakai untuk kolom "PO Reference (lama)" di payment-panel.tsx tanpa perlu parseClaimKey
 *  sisi server (yang juga butuh warna/lengan/rollIndex, di sini cukup invoiceId-nya saja). */
export function claimKeySourceInvoiceId(claimKey: string): string {
  return claimKey.split("|")[0] ?? claimKey;
}

/** Nilai kredit (CREDIT) yang tercatat di ledger saldo deposit untuk 1 claim key tertentu -- 0
 *  kalau belum ada (mis. ledger belum sempat ke-refresh). Dipakai di payment-panel.tsx untuk
 *  kolom "Pembayaran Sebelumnya" & "Selisih" pada invoice hasil klaim (RawMaterialInvoice.sourceClaimId). */
export function vendorDepositCreditForClaim(claimKey: string, entries: VendorDepositEntry[]): number {
  const entry = entries.find((e) => e.kind === "CREDIT" && e.sourceClaimId === claimKey);
  return entry?.amount ?? 0;
}

/** Item revisi 2026-09-07 (owner: "kenapa masih harus bayar dengan nilai pv terbaru? kan kita
 *  cuman harus bayar selisihnya saja"): sisa TAGIHAN RIIL 1 invoice, dikurangi DEBIT deposit yang
 *  SUDAH diterapkan langsung ke invoice ini (`source_invoice_id`) -- bukan `totalBiaya` mentah.
 *  Dipakai payment-panel.tsx untuk kotak "Bayar" supaya PV pengganti klaim yang kreditnya sudah
 *  otomatis diterapkan (lihat createClaimReplacementInvoiceAction) cuma minta SELISIHNYA, bukan
 *  nilai penuh PV baru. `totalBiaya` sendiri SENGAJA tidak diubah/dikurangi di manapun -- field itu
 *  tetap merepresentasikan nilai ASLI PV ini (dipakai Material Tracking, riwayat Paying Voucher,
 *  HPP, dst sebagai "nilai PV"), jadi netting-nya dihitung di sini secara terpisah, bukan menimpa
 *  data sumbernya.
 *
 *  Aman dipakai untuk SEMUA invoice (bukan cuma PV pengganti klaim): sebelum revisi ini, satu-
 *  satunya jalan bikin DEBIT `source_invoice_id` menunjuk ke invoice yang MASIH berstatus INVOICED
 *  (bukan langsung PAID di klik yang sama) adalah lewat jalur otomatis baru ini -- alur manual lama
 *  (applyVendorDepositAction lewat kotak "Saldo Deposit" Payment) SELALU dipanggil BARENGAN dengan
 *  setInvoicesPaid di klik "Bayar" yang sama, jadi invoice-nya langsung PAID juga, tidak pernah
 *  nyangkut INVOICED dengan DEBIT parsial. Makanya untuk invoice lama/biasa, hasilnya SELALU sama
 *  persis dengan totalBiaya (tidak ada regresi). */
export function outstandingAmountForInvoice(invoice: RawMaterialInvoice, entries: VendorDepositEntry[]): number {
  const applied = entries.filter((e) => e.kind === "DEBIT" && e.sourceInvoiceId === invoice.id).reduce((a, e) => a + e.amount, 0);
  return Math.max(0, invoice.totalBiaya - applied);
}

/** Downpayment yang tercatat di PV ini (baris DEBIT otomatis dari kolom Downpayment saat PV dibuat). Hanya untuk label; sisa tagihan tetap dari outstandingAmountForInvoice. */
export function downpaymentForInvoice(invoiceId: string, entries: VendorDepositEntry[]): number {
  return entries.filter((e) => e.kind === "DEBIT" && e.sourceInvoiceId === invoiceId && /downpayment/i.test(e.note ?? "")).reduce((a, e) => a + e.amount, 0);
}

export function receivedRollCountForColor(mrpId: string, vendorProduksi: string, warna: string, lengan: Lengan, invoices: RawMaterialInvoice[]): number {
  const key = warna + "|" + lengan;
  let count = 0;
  for (const i of invoices) {
    if (i.mrpId !== mrpId || i.destinationVendor !== vendorProduksi) continue;
    // Revisi 2026-09-20: "diterima" = roll yang sudah ditandai diterima di Good Receive (rollArrivals), BUKAN
    // roll yang sudah ditimbang (rollReceipts) -- penimbangan sekarang terjadi belakangan, saat Resting.
    count += (i.rollArrivals[key] ?? []).filter((r) => r != null).length;
  }
  return count;
}

/** Lengan tempat tiap code roll dibukukan di invoice material (kunci "mrpId|vendor|codeRoll"). */
function bookedLenganByCode(invoices: RawMaterialInvoice[]): Map<string, Lengan> {
  const map = new Map<string, Lengan>();
  for (const inv of invoices) {
    for (const c of inv.colorEntries) {
      const key = c.warna + "|" + c.lengan;
      c.rolls.forEach((_, idx) => {
        const code = inv.rollReceipts[key]?.[idx]?.codeRoll ?? inv.rollArrivals[key]?.[idx]?.codeRoll;
        const owner = rollOwnerMrpId(inv, key, idx);
        if (code && owner) map.set(owner + "|" + inv.destinationVendor + "|" + code, c.lengan);
      });
    }
  }
  return map;
}

/** Roll boleh dipakai aduan lengan lain di warna yang sama (owner 2026-12-05). Selisih roll yang berpindah untuk 1 warna·lengan:
 *  + roll lengan lain yang dipakai aduan lengan ini, - roll lengan ini yang dipakai aduan lengan lain. 0 kalau tidak ada pemakaian silang. */
export function crossLenganRollShift(mrpId: string, vendorProduksi: string, warna: string, lengan: Lengan, invoices: RawMaterialInvoice[], batches: ProductionBatch[]): number {
  const booked = bookedLenganByCode(invoices);
  let shift = 0;
  for (const b of batches) {
    if (b.mrpId !== mrpId || b.vendorProduksi !== vendorProduksi || b.warna !== warna || !b.codeRoll) continue;
    const asal = booked.get(mrpId + "|" + vendorProduksi + "|" + b.codeRoll);
    if (!asal || asal === b.lengan) continue;
    if (b.lengan === lengan) shift += b.qtyRoll;
    else if (asal === lengan) shift -= b.qtyRoll;
  }
  return shift;
}

/** Total roll (diterima ATAU belum) untuk 1 warna·lengan, dijumlah dari semua invoice bahan mentah
 *  MRP·vendor ini -- pasangan `receivedRollCountForColor` di atas buat pembilangnya. Owner 2026-09-30
 *  ("progres pengerjaan rol ... sejalan tuh yang qty dengan roll ... tambahkan kolom material itu
 *  0/n"): dipakai di Monitoring Produksi supaya progres qty FG ada pendampingnya "berapa roll bahan
 *  yang sudah diterima dari total roll yang dipesan" per warna·lengan. */
export function totalRollCountForColor(mrpId: string, vendorProduksi: string, warna: string, lengan: Lengan, invoices: RawMaterialInvoice[], batches: ProductionBatch[]): number {
  let count = 0;
  for (const i of invoices) {
    if (i.destinationVendor !== vendorProduksi) continue;
    // Roll safety tidak dihitung di MRP pemesannya; yang disematkan dihitung di MRP tujuan.
    if (i.mrpId !== mrpId && !i.rollSafety) continue;
    count += i.colorEntries.filter((c) => c.warna === warna && c.lengan === lengan).reduce((a, c) => a + c.rolls.filter((_, idx) => rollOwnerMrpId(i, c.warna + "|" + c.lengan, idx) === mrpId).length, 0);
  }
  return count + crossLenganRollShift(mrpId, vendorProduksi, warna, lengan, invoices, batches);
}

/** Roll yang SUDAH selesai diproduksi (di-"Tutup Roll" -> qty FG-nya terisi) untuk 1 warna·lengan.
 *  Owner 2026-09-30: kolom Material (Roll) di Monitoring Produksi harus mulai 0/n dan naik sejalan
 *  pengisian qty produksi -- BUKAN roll yang sekadar diterima (itu sudah n/n begitu Good Receive). */
export function completedRollCountForColor(mrpId: string, vendorProduksi: string, warna: string, lengan: Lengan, batches: ProductionBatch[]): number {
  return batches.filter((b) => b.mrpId === mrpId && b.vendorProduksi === vendorProduksi && b.warna === warna && b.lengan === lengan && b.closedAt).length;
}

/** Roll lain yang SUDAH memakai code roll yang sama (owner 2026-10-05: code roll harus unik -- ada 2 roll fisik
 *  dengan code sama yang membuat roll kedua tidak bisa di-resting). Dipakai klien (pengecekan instan sebelum
 *  menyimpan) dan server (lib/mrp/rollCodeServer.ts memakai describeRollCodeConflict yang sama). */
export type RollCodeConflict = {
  codeRoll: string;
  invoiceId: string;
  poId?: string;
  mrpId?: string;
  warna: string;
  lengan: Lengan;
  rollNo: number;
  grossKg?: number;
  codeLot?: string;
  receivedAt?: string;
};

export function describeRollCodeConflict(c: RollCodeConflict): string {
  const date = c.receivedAt ? formatDate(c.receivedAt.slice(0, 10)) : null;
  const parts = [
    `roll ke-${c.rollNo} ${c.warna} · ${c.lengan} (invoice ${c.invoiceId}${c.mrpId ? `, ${c.mrpId}` : ""})`,
    date ? `diterima pada ${date}` : "belum ditandai diterima",
    c.grossKg != null ? `berat kotor ${formatDecimal(c.grossKg)} kg` : null,
    `code lot ${c.codeLot || "—"}`,
  ].filter(Boolean);
  return `Code roll ${c.codeRoll} sudah terdaftar: ${parts.join(", ")}. Code roll tidak boleh sama dengan roll lain -- periksa lagi label fisik roll ini.`;
}

/** Cari roll LAIN (bukan `self`) yang sudah memakai `code` di data invoice yang dimuat klien. */
export function findRollCodeConflict(
  code: string,
  invoices: RawMaterialInvoice[],
  self?: { invoiceId: string; warna: string; lengan: Lengan; rollIndex: number }
): RollCodeConflict | null {
  const target = code.trim().toLowerCase();
  if (!target) return null;
  for (const inv of invoices) {
    for (const c of inv.colorEntries) {
      const key = c.warna + "|" + c.lengan;
      const arrivals = inv.rollArrivals[key] ?? [];
      const receipts = inv.rollReceipts[key] ?? [];
      for (let idx = 0; idx < c.rolls.length; idx++) {
        if (self && self.invoiceId === inv.id && self.warna === c.warna && self.lengan === c.lengan && self.rollIndex === idx) continue;
        const existing = receipts[idx]?.codeRoll ?? arrivals[idx]?.codeRoll;
        if (!existing || existing.trim().toLowerCase() !== target) continue;
        return {
          codeRoll: existing,
          invoiceId: inv.id,
          poId: inv.poId,
          mrpId: inv.mrpId,
          warna: c.warna,
          lengan: c.lengan,
          rollNo: idx + 1,
          grossKg: c.rolls[idx],
          codeLot: arrivals[idx]?.codeLot ?? receipts[idx]?.codeLot ?? c.lots?.[idx],
          receivedAt: arrivals[idx]?.arrivedAt ?? receipts[idx]?.receivedAt,
        };
      }
    }
  }
  return null;
}

/** Key klaim (`invoiceId|warna|lengan|rollIndex`) roll yang SEDANG TERKUNCI klaim -- klaim aktif
 *  (berat/fisik) yang belum "diterima roll penggantinya" (RETUR_DITERIMA, boleh dipakai lagi setelah
 *  ditimbang ulang) DAN klaim yang sudah SELESAI (roll lama digantikan invoice baru). Roll di set ini
 *  tidak boleh muncul di pilihan Resting. */
export function lockedClaimKeys(invoices: RawMaterialInvoice[], claimDicts: ClaimResolutionDicts = {}): Set<string> {
  const { resolutions = {}, returRequests = {}, returDeliveries = {}, returReceipts = {} } = claimDicts;
  const out = new Set<string>();
  for (const c of materialClaimsList(invoices)) {
    if (materialClaimStage(c.key, resolutions, returRequests, returDeliveries, returReceipts) !== "RETUR_DITERIMA") out.add(c.key);
  }
  return out;
}

/** Roll yang BISA dimasukkan ke list Resting: sudah diterima (Good Receive) + punya code roll + belum
 *  dipakai ProductionBatch manapun + tidak terkunci klaim. `netKg` terisi kalau roll pernah ditimbang
 *  (mis. roll pengganti klaim yang sedang ditimbang ulang). */
export type RestingCandidateRoll = {
  invoiceId: string;
  poId: string;
  warna: string;
  lengan: Lengan;
  rollIndex: number;
  grossKg: number;
  codeRoll: string;
  codeLot?: string;
  netKg?: number;
  /** Roll pengganti klaim yang sudah diterima -- perlu ditimbang ulang (klaim lama ditutup saat disimpan). */
  isReplacement: boolean;
  claimKey: string;
  /** Roll dari Migrasi Data Awal -- selisih berat vs catatan awal BUKAN klaim ke supplier, jadi tidak
   *  boleh memblokir Resting. */
  isSynthetic: boolean;
  /** Terisi kalau roll ini safety material dari MRP lain yang disematkan PPIC ke MRP ini. */
  originMrpId?: string;
  /** Roll yang dipatok PPIC ke MRP ini (tidak dihitung dalam jatah roll MRP sendiri). */
  pinned?: boolean;
  /** Roll bertanda safety yang masih boleh dipilih karena jatah warnanya belum penuh; tandanya pindah ke roll lain sesudah di-resting. */
  floating?: boolean;
};

/** Safety "mengambang" (owner 2026-12-17): jumlah roll stok tetap, code rollnya tidak dikunci. Jatah roll yang masih boleh di-resting per warna =
 *  roll MRP itu yang tidak bertanda dan belum di-resting (sudah diterima atau belum). Begitu 0, sisa roll bertanda itulah safety. */
export function openRollQuotaByColor(mrpId: string, vendorId: string, invoices: RawMaterialInvoice[], batches: ProductionBatch[]): Map<string, number> {
  const mine = batches.filter((b) => b.vendorProduksi === vendorId);
  const used = new Set(mine.filter((b) => b.codeRoll).map((b) => b.warna + "|" + b.codeRoll));
  const out = new Map<string, number>();
  for (const inv of invoices) {
    if (inv.destinationVendor !== vendorId || inv.mrpId !== mrpId) continue;
    for (const c of inv.colorEntries) {
      const key = c.warna + "|" + c.lengan;
      c.rolls.forEach((_, idx) => {
        if (inv.rollSafety?.[key]?.[idx]) return;
        const code = inv.rollReceipts[key]?.[idx]?.codeRoll ?? inv.rollArrivals[key]?.[idx]?.codeRoll ?? c.codeRolls?.[idx];
        if (code && used.has(c.warna + "|" + code)) return;
        out.set(c.warna, (out.get(c.warna) ?? 0) + 1);
      });
    }
  }
  // Sesi resting lama tanpa code roll tidak bisa ditelusuri ke roll tertentu: dikurangkan sebagai jumlah.
  for (const b of mine) if (b.mrpId === mrpId && !b.codeRoll) out.set(b.warna, Math.max(0, (out.get(b.warna) ?? 0) - b.qtyRoll));
  return out;
}

/** Banyak roll satu warna yang benar-benar bisa di-resting dari daftar pilihan: kalau ada roll bertanda, pilihannya lebih banyak daripada jatahnya. */
function restableCount(ofColor: RestingCandidateRoll[], quota: number, untraced = 0): number {
  if (!ofColor.some((r) => r.floating)) return Math.max(0, ofColor.length - untraced);
  const pinned = ofColor.filter((r) => r.pinned).length;
  return Math.min(Math.max(0, ofColor.length - pinned - untraced), quota) + pinned;
}

/** MRP tempat satu roll boleh diproduksi: MRP invoicenya, kecuali PPIC menahannya sebagai safety (null) atau menyematkannya ke MRP lain. */
export function rollOwnerMrpId(inv: RawMaterialInvoice, colorKey: string, rollIndex: number): string | null {
  const alloc = inv.rollSafety?.[colorKey]?.[rollIndex];
  return alloc ? (alloc.targetMrpId ?? null) : inv.mrpId;
}

/** MRP (vendor ini) yang mendapat roll safety. Penyematan PPIC dianggap tanda produksi boleh jalan walau bahan MRP itu sendiri belum diterima. */
export function mrpIdsWithAssignedSafety(vendorId: string, invoices: RawMaterialInvoice[]): Set<string> {
  const out = new Set<string>();
  for (const inv of invoices) {
    if (inv.destinationVendor !== vendorId || !inv.rollSafety) continue;
    for (const list of Object.values(inv.rollSafety)) for (const a of list) if (a?.targetMrpId) out.add(a.targetMrpId);
  }
  return out;
}

export function restingCandidateRolls(
  mrpId: string,
  vendorId: string,
  invoices: RawMaterialInvoice[],
  batches: ProductionBatch[],
  lockedKeys: Set<string> = new Set(),
  maklonPOs?: MaklonPO[]
): RestingCandidateRoll[] {
  const activeClaimKeys = new Set(materialClaimsList(invoices).map((c) => c.key));
  const openQuota = openRollQuotaByColor(mrpId, vendorId, invoices, batches);
  const out: RestingCandidateRoll[] = [];
  for (const inv of invoices) {
    if (inv.destinationVendor !== vendorId) continue;
    // Invoice MRP lain hanya relevan kalau ada rollnya yang disematkan ke MRP ini (safety material).
    const foreign = inv.mrpId !== mrpId;
    if (foreign && !inv.rollSafety) continue;
    for (const c of inv.colorEntries) {
      // Mulai produksi per warna (2026-10-22): kalau daftar PO diberikan, hanya warna yang sudah dimulai yang boleh diresting.
      // Roll safety yang disematkan PPIC tidak menunggu "Mulai Produksi".
      const started = !maklonPOs || colorProductionStarted(mrpId, vendorId, c.warna, c.lengan, maklonPOs);
      const key = c.warna + "|" + c.lengan;
      const receipts = inv.rollReceipts[key] ?? [];
      const arrivals = inv.rollArrivals[key] ?? [];
      // Roll boleh dipakai aduan lengan mana pun di warna yang sama (owner 2026-12-05), jadi "sudah dipakai" dicek tanpa lengan.
      const used = new Set(batches.filter((b) => b.mrpId === mrpId && b.vendorProduksi === vendorId && b.warna === c.warna && b.codeRoll).map((b) => b.codeRoll!));
      c.rolls.forEach((grossKg, idx) => {
        const a = arrivals[idx];
        if (!a) return;
        const alloc = inv.rollSafety?.[key]?.[idx];
        const pinned = alloc?.targetMrpId;
        const floating = !!alloc && !pinned;
        if (pinned ? pinned !== mrpId : foreign || !started) return;
        if (floating && !((openQuota.get(c.warna) ?? 0) > 0)) return;
        const receipt = receipts[idx];
        const code = receipt?.codeRoll ?? a.codeRoll;
        if (!code || used.has(code)) return;
        const claimKey = inv.id + "|" + key + "|" + idx;
        if (lockedKeys.has(claimKey)) return;
        out.push({
          invoiceId: inv.id,
          poId: inv.poId,
          warna: c.warna,
          lengan: c.lengan,
          rollIndex: idx,
          grossKg,
          codeRoll: code,
          codeLot: receipt?.codeLot ?? a.codeLot,
          netKg: receipt?.netKg,
          isReplacement: activeClaimKeys.has(claimKey),
          claimKey,
          isSynthetic: isSyntheticSupplier(inv.supplier),
          ...(alloc && foreign ? { originMrpId: inv.mrpId } : {}),
          ...(pinned ? { pinned: true } : {}),
          ...(floating ? { floating: true } : {}),
        });
      });
    }
  }
  return out;
}

/** True kalau SEMUA roll (di semua warna/lengan) & semua add-buy dari invoice ini sudah
 *  ditimbang/diinput di Good Receive. `RawMaterialInvoice.status` sendiri TIDAK bisa dipakai
 *  untuk ini — status cuma berpindah dari DELIVERY ke RECEIVING sekali saat roll pertama
 *  diinput, lalu tidak pernah berubah lagi walau roll-roll berikutnya sudah lengkap semua. */
export function invoiceFullyReceived(inv: RawMaterialInvoice): boolean {
  const allRollsReceived = inv.colorEntries.every((c) => {
    const key = c.warna + "|" + c.lengan;
    const receipts = inv.rollReceipts[key] ?? [];
    return c.rolls.every((_, idx) => receipts[idx] != null);
  });
  const allAddBuysReceived = inv.addBuys.every((b) => inv.addBuyReceipts[b.id] != null);
  return allRollsReceived && allAddBuysReceived;
}

/** True kalau SEMUA roll invoice ini sudah ditandai diterima (fisik datang) di Good Receive —
 *  BELUM TENTU sudah ditimbang (lihat invoiceFullyReceived untuk itu; sekarang ditimbang di
 *  halaman Cutting). Dipakai buat badge sidebar Good Receive, yang sekarang cuma tanggung jawab
 *  "tandai diterima", bukan lagi menimbang. */
export function invoiceFullyArrived(inv: RawMaterialInvoice): boolean {
  const allRollsArrived = inv.colorEntries.every((c) => {
    const key = c.warna + "|" + c.lengan;
    const arrivals = inv.rollArrivals[key] ?? [];
    return c.rolls.every((_, idx) => arrivals[idx] != null);
  });
  const allAddBuysReceived = inv.addBuys.every((b) => inv.addBuyReceipts[b.id] != null);
  return allRollsArrived && allAddBuysReceived;
}

/** Roll count "X sudah diterima / Y total" per invoice — dipakai untuk indikator progres parsial
 *  di Good Receive & Material Tracking (roll yang dikirim/diterima cuma sebagian). */
export function rollArrivalProgress(inv: RawMaterialInvoice): { arrived: number; total: number } {
  let arrived = 0;
  let total = 0;
  for (const c of inv.colorEntries) {
    const key = c.warna + "|" + c.lengan;
    const arrivals = inv.rollArrivals[key] ?? [];
    total += c.rolls.length;
    arrived += c.rolls.filter((_, idx) => arrivals[idx] != null).length;
  }
  return { arrived, total };
}

/** Status ringkas kedatangan roll satu invoice (item 11), diturunkan MURNI dari
 *  `rollArrivalProgress` — tidak ada field DB baru. Dipakai di kedua sisi (Good Receive & Material
 *  Tracking) supaya keduanya selalu sinkron. */
export type RollArrivalStatus = "BELUM" | "PARSIAL" | "LENGKAP";

export function rollArrivalStatus(inv: RawMaterialInvoice): RollArrivalStatus {
  const { arrived, total } = rollArrivalProgress(inv);
  if (total === 0 || arrived === 0) return "BELUM";
  if (arrived < total) return "PARSIAL";
  return "LENGKAP";
}

export function rollArrivalStatusBadge(s: RollArrivalStatus): { label: string; tone: "neutral" | "warning" | "success" } {
  const map: Record<RollArrivalStatus, { label: string; tone: "neutral" | "warning" | "success" }> = {
    BELUM: { label: "BELUM DITERIMA", tone: "neutral" },
    PARSIAL: { label: "PARSIAL", tone: "warning" },
    LENGKAP: { label: "LENGKAP", tone: "success" },
  };
  return map[s];
}

/** Item 2 (feedback batch 2026-09-10, owner: "Buat agar procurement bisa memindahkan warna saja
 *  juga"): pecahan per-(warna,lengan) dari movableRollCountForInvoice di bawah -- dipakai
 *  TransferMaterialModal untuk menampilkan cap "roll belum dipotong" PER WARNA (bukan cuma total
 *  1 invoice), supaya user bisa pilih pindahkan 1 warna saja dari invoice multi-warna. */
export function movableRollCountForInvoiceColor(inv: RawMaterialInvoice, batches: ProductionBatch[], warna: string, lengan: Lengan): number {
  const c = inv.colorEntries.find((e) => e.warna === warna && e.lengan === lengan);
  if (!c) return 0;
  const key = c.warna + "|" + c.lengan;
  const receipts = inv.rollReceipts[key] ?? [];
  const usedCodeRolls = new Set(
    batches
      .filter((b) => b.mrpId === inv.mrpId && b.vendorProduksi === inv.destinationVendor && b.warna === c.warna && b.codeRoll)
      .map((b) => b.codeRoll!)
  );
  let count = 0;
  for (let idx = 0; idx < c.rolls.length; idx++) {
    const cr = receipts[idx]?.codeRoll;
    if (cr && usedCodeRolls.has(cr)) continue;
    count++;
  }
  return count;
}

/** Item 1.4 (feedback batch 2026-09-04): begitu transfer material dibolehkan sampai ke tahap
 *  PRODUCTION (item 1.1), roll yang code_roll-nya SUDAH dipakai suatu ProductionBatch (sudah
 *  dipilih untuk Resting -- fisiknya sudah dipotong) tidak boleh ikut pindah vendor lagi. Hitungan
 *  "roll bisa dipindahkan" per invoice ini pakai exclusion logic yang SAMA seperti
 *  `availableCodeRollsForColor` (roll dengan codeRoll yang dipakai batch mana pun MRP+vendor+
 *  warna+lengan yang sama dikeluarkan) -- dipakai untuk clamp `moveQty` di transferMaterialAction
 *  DAN untuk cap "roll belum dipotong" yang ditampilkan di TransferMaterialModal. Sekarang murni
 *  penjumlahan movableRollCountForInvoiceColor per warna/lengan (lihat di atas). */
export function movableRollCountForInvoice(inv: RawMaterialInvoice, batches: ProductionBatch[]): number {
  let count = 0;
  for (const c of inv.colorEntries) count += movableRollCountForInvoiceColor(inv, batches, c.warna, c.lengan);
  return count;
}

export type PendingWeighRoll = {
  invoiceId: string;
  poId: string;
  warna: string;
  lengan: Lengan;
  rollIndex: number;
  grossKg: number;
  codeRoll?: string;
  codeLot?: string;
  arrivedAt: string;
  /** Roll ini sudah pernah ditimbang tapi selisihnya KURANG dari toleransi (item 4) & belum
   *  ditimbang ulang sesuai — perlu ditimbang ULANG (lihat materialClaimsList), bukan ditimbang
   *  pertama kali. */
  netKg?: number;
  weighConfirmedAt?: string;
};

// Item 12/13 (feedback batch 2026-09-04) — model 3 daftar di tab Cutting, semua diturunkan dari
// arrival/receipt yang sama, TIDAK ADA field DB baru selain weigh_confirmed_at (migration 0015):
//   1. pendingWeighRolls        -- arrival ada, BELUM ditimbang, ATAU sedang butuh timbang ULANG
//      (klaim aktif). Roll dengan net_kg tersimpan & tanpa klaim aktif SUDAH TIDAK muncul di sini
//      lagi (dulu tetap tampil sampai terpakai batch — sekarang pindah ke daftar 2/3 di bawah).
//   2. weighedUnconfirmedRolls  -- net_kg terisi, bebas klaim, TAPI `weighConfirmedAt` masih
//      kosong & code roll belum terpakai batch manapun -- ini yang masih bisa dikoreksi (Simpan)
//      dan yang punya tombol "Konfirmasi" (confirmRollWeighAction) sebelum bisa dipilih di
//      Resting (lihat availableCodeRollsForColor, yang mensyaratkan weighConfirmedAt != null).
//   3. (read-only, lihat production-cutting-tab.tsx "Riwayat timbang — sudah dikonfirmasi") --
//      net_kg terisi, `weighConfirmedAt` terisi, code roll belum terpakai batch -- claim masih
//      bisa diajukan dari sini (mengosongkan weighConfirmedAt lagi, balik ke daftar 1).
/** Roll yang sudah ditandai diterima (Good Receive) untuk MRP+vendor ini tapi BELUM ditimbang —
 *  atau sudah ditimbang tapi masih ada klaim selisih berat aktif (kurang dari toleransi, perlu
 *  ditimbang ulang) — dipakai di halaman Cutting sebagai daftar "Timbang roll". Roll yang sudah
 *  tersimpan net_kg-nya & bebas klaim TIDAK lagi muncul di sini (lihat weighedUnconfirmedRolls). */
/** Item 3 (feedback batch 2026-09-07): 4 dict status resolusi klaim (satu sumber kebenaran yang
 *  sama dipakai `materialClaimStage`, lihat production-cutting-tab.tsx) -- opsional & default
 *  kosong supaya caller lama (mis. badge sidebar di lib/shell/badges.ts) yang belum sempat
 *  diteruskan dict-nya tetap jalan PERSIS seperti sebelumnya (materialClaimStage dengan 4 dict
 *  kosong selalu balik "BELUM", jadi exclusion baru di bawah tidak pernah kepicu). */
export type ClaimResolutionDicts = {
  resolutions?: Record<string, unknown>;
  returRequests?: Record<string, unknown>;
  returDeliveries?: Record<string, unknown>;
  returReceipts?: Record<string, unknown>;
};

export function pendingWeighRolls(
  mrpId: string,
  vendorId: string,
  invoices: RawMaterialInvoice[],
  batches: ProductionBatch[],
  claimDicts: ClaimResolutionDicts = {}
): PendingWeighRoll[] {
  // `batches` dipertahankan di signature (dipanggil dgn argumen yang sama seperti
  // weighedUnconfirmedRolls/confirmedWeighedRolls dari UI) walau tidak dipakai lagi di sini --
  // exclusion "sudah dipakai batch" tidak lagi relevan untuk daftar 1 (lihat catatan di atas).
  void batches;
  const { resolutions = {}, returRequests = {}, returDeliveries = {}, returReceipts = {} } = claimDicts;
  const activeClaimKeys = new Set(materialClaimsList(invoices).map((c) => c.key));
  const out: PendingWeighRoll[] = [];
  for (const inv of invoices) {
    if (inv.mrpId !== mrpId || inv.destinationVendor !== vendorId) continue;
    for (const c of inv.colorEntries) {
      const key = c.warna + "|" + c.lengan;
      const arrivals = inv.rollArrivals[key] ?? [];
      const receipts = inv.rollReceipts[key] ?? [];
      c.rolls.forEach((grossKg, idx) => {
        const arrival = arrivals[idx];
        if (!arrival) return;
        const receipt = receipts[idx];
        const claimKey = `${inv.id}|${key}|${idx}`;
        if (receipt != null) {
          // Roll sudah ditimbang: tetap tampil di sini SELAMA klaimnya masih aktif (perlu timbang
          // ulang) -- tapi begitu klaim itu ditutup (mis. "Buat PV Pengganti", lihat
          // createClaimReplacementInvoiceAction), stage-nya jadi SELESAI & roll LAMA ini harus
          // berhenti muncul di sini (roll penggantinya sudah masuk lewat invoice baru terpisah) --
          // sebelum fix ini, roll lama nyangkut selamanya & tampak "duplikat" dgn roll pengganti.
          const stage = materialClaimStage(claimKey, resolutions, returRequests, returDeliveries, returReceipts);
          if (!activeClaimKeys.has(claimKey) || stage === "SELESAI") return;
        }
        out.push({
          invoiceId: inv.id,
          poId: inv.poId,
          warna: c.warna,
          lengan: c.lengan,
          rollIndex: idx,
          grossKg,
          codeRoll: arrival.codeRoll,
          codeLot: arrival.codeLot,
          arrivedAt: arrival.arrivedAt,
          netKg: receipt?.netKg,
        });
      });
    }
  }
  return out;
}

/** Daftar 2 (item 12/13): roll yang sudah ditimbang, bebas klaim, TAPI belum "Konfirmasi"
 *  (`weighConfirmedAt` kosong) — masih bisa dikoreksi (Simpan per baris) dan punya tombol
 *  "Konfirmasi (n)" per grup warna·lengan (confirmRollWeighAction) sebelum bisa dipilih untuk
 *  Resting. Berhenti muncul begitu code roll-nya sudah terpakai di suatu ProductionBatch. */
export function weighedUnconfirmedRolls(mrpId: string, vendorId: string, invoices: RawMaterialInvoice[], batches: ProductionBatch[]): PendingWeighRoll[] {
  const activeClaimKeys = new Set(materialClaimsList(invoices).map((c) => c.key));
  const out: PendingWeighRoll[] = [];
  for (const inv of invoices) {
    if (inv.mrpId !== mrpId || inv.destinationVendor !== vendorId) continue;
    for (const c of inv.colorEntries) {
      const key = c.warna + "|" + c.lengan;
      const arrivals = inv.rollArrivals[key] ?? [];
      const receipts = inv.rollReceipts[key] ?? [];
      const usedCodeRolls = new Set(batches.filter((b) => b.mrpId === mrpId && b.vendorProduksi === vendorId && b.warna === c.warna && b.codeRoll).map((b) => b.codeRoll!));
      c.rolls.forEach((grossKg, idx) => {
        const receipt = receipts[idx];
        if (!receipt) return;
        const claimKey = `${inv.id}|${key}|${idx}`;
        if (activeClaimKeys.has(claimKey)) return;
        if (receipt.weighConfirmedAt) return;
        if (receipt.codeRoll && usedCodeRolls.has(receipt.codeRoll)) return;
        const arrival = arrivals[idx];
        out.push({
          invoiceId: inv.id,
          poId: inv.poId,
          warna: c.warna,
          lengan: c.lengan,
          rollIndex: idx,
          grossKg,
          codeRoll: receipt.codeRoll ?? arrival?.codeRoll,
          codeLot: receipt.codeLot ?? arrival?.codeLot,
          arrivedAt: arrival?.arrivedAt ?? receipt.receivedAt,
          netKg: receipt.netKg,
          weighConfirmedAt: receipt.weighConfirmedAt,
        });
      });
    }
  }
  return out;
}

/** Daftar 3 (item 13.6): roll yang sudah "Konfirmasi" (`weighConfirmedAt` terisi) & belum
 *  terpakai di batch manapun — read-only kecuali tombol "Ajukan Claim" (membuka dialog klaim yang
 *  sama seperti item 3, dan begitu diajukan `weighConfirmedAt` di-null-kan lagi supaya roll balik
 *  ke pendingWeighRolls / masuk alur retur klaim). */
export function confirmedWeighedRolls(mrpId: string, vendorId: string, invoices: RawMaterialInvoice[], batches: ProductionBatch[]): PendingWeighRoll[] {
  const out: PendingWeighRoll[] = [];
  for (const inv of invoices) {
    if (inv.mrpId !== mrpId || inv.destinationVendor !== vendorId) continue;
    for (const c of inv.colorEntries) {
      const key = c.warna + "|" + c.lengan;
      const arrivals = inv.rollArrivals[key] ?? [];
      const receipts = inv.rollReceipts[key] ?? [];
      const usedCodeRolls = new Set(batches.filter((b) => b.mrpId === mrpId && b.vendorProduksi === vendorId && b.warna === c.warna && b.codeRoll).map((b) => b.codeRoll!));
      c.rolls.forEach((grossKg, idx) => {
        const receipt = receipts[idx];
        if (!receipt || !receipt.weighConfirmedAt) return;
        if (receipt.codeRoll && usedCodeRolls.has(receipt.codeRoll)) return;
        const arrival = arrivals[idx];
        out.push({
          invoiceId: inv.id,
          poId: inv.poId,
          warna: c.warna,
          lengan: c.lengan,
          rollIndex: idx,
          grossKg,
          codeRoll: receipt.codeRoll ?? arrival?.codeRoll,
          codeLot: receipt.codeLot ?? arrival?.codeLot,
          arrivedAt: arrival?.arrivedAt ?? receipt.receivedAt,
          netKg: receipt.netKg,
          weighConfirmedAt: receipt.weighConfirmedAt,
        });
      });
    }
  }
  return out;
}

/** Total roll yang muncul di section "Timbang roll" + "Sudah ditimbang — belum dikonfirmasi"
 *  Cutting (daftar 1 & 2 dari pendingWeighRolls/weighedUnconfirmedRolls di atas), dihitung lintas
 *  SEMUA MRP untuk vendor ini — dipakai badge sidebar "Produksi" dan tab "Cutting"
 *  (lib/shell/badges.ts) supaya roll yang nyangkut di salah satu dari kedua daftar itu ikut
 *  kelihatan & badge tidak "diam" padahal masih ada kerjaan tersisa (item 12.3). Daftar 3 (sudah
 *  dikonfirmasi) sengaja TIDAK ikut dihitung — itu bukan kerjaan tertunda.
 *  `mrpId` opsional (item 3.2, post-Tester-round-1 fix): kalau diisi, hitungan di-scope ke SATU
 *  MRP saja supaya marker dropdown "pilih MRP" di tab Cutting bisa mencerminkan definisi yang
 *  sama persis dengan badge menu-level di atas (termasuk roll "sudah ditimbang tapi belum
 *  dikonfirmasi", yang sebelumnya salah dihitung pakai `pendingWeighRolls` yang TIDAK mencakup
 *  kasus itu). Kalau tidak diisi, perilaku sama seperti sebelumnya (semua MRP vendor ini). */
/** Revisi 2026-09-20 (bug: "belum klik Mulai Produksi tapi sudah masuk tahap produksi"): bahan yang sudah
 *  diterima di Good Receive BARU boleh masuk tab Cutting setelah vendor menekan "Mulai Produksi" di
 *  Good Receive (PO Maklon berpindah dari *_WAITING_MATERIAL ke PRODUCTION). Sebelum itu roll hanya
 *  "diterima", belum "siap diproduksi". */
export function mrpProductionStarted(mrpId: string, vendorId: string, maklonPOs: MaklonPO[]): boolean {
  return maklonPOs.some(
    (p) => p.mrpId === mrpId && p.vendorProduksi === vendorId && p.status !== "FULL_WAITING_MATERIAL" && p.status !== "PARTIAL_WAITING_MATERIAL"
  );
}

/** Apakah produksi warna|lengan ini SUDAH dimulai (owner 2026-10-22: mulai produksi per warna). PO masih menunggu bahan =
 *  belum. PO berstatus produksi tanpa daftar `startedColors` = semua warna sudah (perilaku lama); dengan daftar = hanya
 *  warna di daftar. Dipakai membatasi roll yang boleh masuk resting/cutting. */
export function colorProductionStarted(mrpId: string, vendorId: string, warna: string, lengan: string, maklonPOs: MaklonPO[]): boolean {
  const po = maklonPOs.find((p) => p.mrpId === mrpId && p.vendorProduksi === vendorId);
  if (!po) return false;
  if (po.status === "FULL_WAITING_MATERIAL" || po.status === "PARTIAL_WAITING_MATERIAL") return false;
  if (po.startedColors && po.startedColors.length > 0) return po.startedColors.includes(warna + "|" + lengan);
  return true;
}

export function pendingWeighRollsCount(
  vendorId: string,
  invoices: RawMaterialInvoice[],
  batches: ProductionBatch[],
  mrpId?: string,
  claimDicts: ClaimResolutionDicts = {},
  maklonPOs?: MaklonPO[]
): number {
  // Revisi 2026-09-19 (alur Cutting baru): nama fungsi dipertahankan (dipakai badge sidebar/tab
  // Cutting di lib/shell/badges.ts), tapi artinya sekarang "roll yang sudah diterima & siap dimasukkan
  // ke Resting" -- tidak ada lagi tahap timbang terpisah sebelum itu.
  const locked = lockedClaimKeys(invoices, claimDicts);
  const assigned = mrpIdsWithAssignedSafety(vendorId, invoices);
  const mrpIds = new Set(invoices.filter((i) => i.destinationVendor === vendorId && (!mrpId || i.mrpId === mrpId)).map((i) => i.mrpId));
  for (const id of assigned) if (!mrpId || id === mrpId) mrpIds.add(id);
  let count = 0;
  for (const id of mrpIds) {
    // Kalau daftar PO Maklon diberikan, roll MRP yang produksinya BELUM dimulai tidak dihitung (kecuali ada roll safety yang disematkan).
    if (maklonPOs && !assigned.has(id) && !mrpProductionStarted(id, vendorId, maklonPOs)) continue;
    const free = restingCandidateRolls(id, vendorId, invoices, batches, locked, maklonPOs);
    const openQuota = openRollQuotaByColor(id, vendorId, invoices, batches);
    for (const warna of new Set(free.map((r) => r.warna))) count += restableCount(free.filter((r) => r.warna === warna), openQuota.get(warna) ?? 0);
  }
  return count;
}

export function startedRollsForAduan(aduanRowId: string, batches: ProductionBatch[]): number {
  return batches.filter((b) => b.aduanRowId === aduanRowId).reduce((s, b) => s + b.qtyRoll, 0);
}

/** Kunci kolam roll bebas: per vendor + warna. Lengan TIDAK ikut -- roll warna yang sama boleh dipakai aduan Pendek maupun Panjang (owner 2026-12-05). */
export function rollPoolKey(vendor: string, warna: string): string {
  return vendor + "|" + warna;
}

/** Kolam roll fisik yang MASIH BEBAS per vendor + warna satu MRP (kunci `rollPoolKey`): roll yang sudah diterima di Good Receive (semua invoice MRP itu,
 *  lengan mana pun), punya code roll, tidak terkunci klaim, produksinya sudah dimulai, dan belum di-Resting ke kode aduan mana pun. */
export function restingRollPoolByColor(
  aduanRows: AduanPolaRow[],
  invoices: RawMaterialInvoice[],
  batches: ProductionBatch[],
  mrpId: string,
  lockedKeys: Set<string> = new Set(),
  maklonPOs?: MaklonPO[]
): Map<string, number> {
  const pool = new Map<string, number>();
  for (const vendor of new Set(aduanRows.map((a) => a.vendor))) {
    const free = restingCandidateRolls(mrpId, vendor, invoices, batches, lockedKeys, maklonPOs);
    for (const row of aduanRows) {
      const key = rollPoolKey(vendor, row.warna);
      if (row.vendor !== vendor || pool.has(key)) continue;
      // Sesi resting lama tanpa code roll tidak bisa ditelusuri ke roll tertentu, jadi dikurangkan sebagai jumlah.
      const tanpaCode = batches
        .filter((b) => b.mrpId === mrpId && b.vendorProduksi === vendor && b.warna === row.warna && !b.codeRoll)
        .reduce((sum, b) => sum + b.qtyRoll, 0);
      const openQuota = openRollQuotaByColor(mrpId, vendor, invoices, batches).get(row.warna) ?? 0;
      pool.set(key, restableCount(free.filter((r) => r.warna === row.warna), openQuota, tanpaCode));
    }
  }
  return pool;
}

/** Jatah roll yang BISA di-Resting sekarang untuk tiap baris aduan pola = yang lebih kecil antara sisa kebutuhan baris itu (roll aduan - yang sudah di-Resting)
 *  dan kolam roll fisik bebas warna itu (lengan mana pun). Dihitung INDEPENDEN per baris, TIDAK bergantung urutan baris (revisi 2026-11-29, owner): roll belum "milik"
 *  kode aduan mana pun sampai benar-benar dipilih dan di-Resting, jadi vendor bebas memprioritaskan kode aduan yang mana (mis. 6 roll datang untuk aduan
 *  S-2XL 6 roll dan M-L 3 roll: M-L boleh di-Resting 3 roll lebih dulu dan S-2XL 3 roll, sisanya menunggu invoice berikutnya).
 *  Konsekuensi: jumlah jatah antar baris satu warna bisa melebihi kolam fisik (angka ini bukan alokasi). Yang menjaga data tetap utuh: (1) satu roll hanya bisa di-Resting
 *  SEKALI (code roll unik) dan langsung terkunci ke kode aduan pemakainya (ProductionBatch.aduanRowId), (2) tiap Resting mengurangi kolam sehingga jatah baris
 *  lain dihitung ulang, (3) jumlah roll tiap baris dibatasi jatahnya di layar dan di server (startProductionBatchesImpl). Untuk jumlah gabungan per warna pakai
 *  restingRollPoolByColor (bukan menjumlahkan angka ini). */
export function availableRollsByAduanRow(
  aduanRows: AduanPolaRow[],
  invoices: RawMaterialInvoice[],
  batches: ProductionBatch[],
  mrpId: string,
  lockedKeys: Set<string> = new Set(),
  maklonPOs?: MaklonPO[]
): Record<string, number> {
  const pool = restingRollPoolByColor(aduanRows, invoices, batches, mrpId, lockedKeys, maklonPOs);
  const out: Record<string, number> = {};
  for (const row of aduanRows) {
    const remainingForRow = Math.max(0, row.qtyRoll - startedRollsForAduan(row.id, batches));
    out[row.id] = Math.min(remainingForRow, pool.get(rollPoolKey(row.vendor, row.warna)) ?? 0);
  }
  return out;
}

export function restingMinutes(fromIso: string, toIso: string): number {
  const from = new Date(fromIso).getTime();
  const to = new Date(toIso).getTime();
  return Math.max(0, Math.round((to - from) / 60000));
}

export function formatDuration(fromIso: string, toIso: string): string {
  const mins = restingMinutes(fromIso, toIso);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h}j ${m}m`;
}

export function availableCodeRollsForColor(
  mrpId: string,
  warna: string,
  lengan: Lengan,
  vendorId: string,
  invoices: RawMaterialInvoice[],
  batches: ProductionBatch[],
  lockedKeys: Set<string> = new Set()
): string[] {
  return restingCandidateRolls(mrpId, vendorId, invoices, batches, lockedKeys)
    .filter((r) => r.warna === warna && r.lengan === lengan)
    .map((r) => r.codeRoll);
}

/** Nomor koli untuk TAMPILAN (owner 2026-11-11: hanya angka, tanpa angka 0 di depan): "001" -> "1", "027" -> "27", data lama "koli 001" -> "1". Kalau nama tidak mengandung
 *  tepat satu rangkaian angka (mis. kosong atau "1-2"), dikembalikan apa adanya. Data di database tidak diubah oleh fungsi ini. */
export function formatNoKoli(raw?: string | null): string {
  const s = (raw ?? "").trim();
  const runs = s.match(/\d+/g);
  if (!runs || runs.length !== 1) return s;
  return runs[0].replace(/^0+(?=\d)/, "");
}

/** Pembanding nomor koli: angka dibandingkan sebagai angka (2 sebelum 10, "0010" dan "koli 010" sama dengan 10), yang bukan angka (data lama) menurut urutan natural. */
export function compareNoKoli(a?: string, b?: string): number {
  const x = formatNoKoli(a);
  const y = formatNoKoli(b);
  const numeric = /^\d+$/;
  if (numeric.test(x) && numeric.test(y)) return Number(x) - Number(y);
  return compareTextNumeric(x, y);
}

/** Nomor koli yang kembar di antara koli yang akan dikirim dalam SATU resi (owner 2026-11-13: nomor koli tidak boleh sama di resi yang sama). Dibandingkan lewat
 *  `formatNoKoli` ("007", "7", "koli 7" dianggap sama). Mengembalikan satu entri per nomor yang muncul lebih dari sekali, berurutan menurut nomor. Nomor kosong dilewati.
 *  Revisi owner 2026-12-08: nomor yang sama pada MRP BERBEDA boleh (mis. koli 32 W42 dan koli 32 W44 dalam satu resi); kembar hanya kalau nomor DAN MRP sama. */
export function duplicateKoliNumbers(kolis: { noKoli?: string | null; mrpId?: string | null }[]): { no: string; count: number; mrpIds: string[] }[] {
  const byNo = new Map<string, { no: string; count: number; mrpIds: string[] }>();
  for (const k of kolis) {
    const no = formatNoKoli(k.noKoli).toLowerCase();
    if (!no) continue;
    const key = `${no}||${k.mrpId ?? ""}`;
    const cur = byNo.get(key) ?? { no, count: 0, mrpIds: [] };
    cur.count += 1;
    if (k.mrpId && !cur.mrpIds.includes(k.mrpId)) cur.mrpIds.push(k.mrpId);
    byNo.set(key, cur);
  }
  return Array.from(byNo.values())
    .filter((v) => v.count > 1)
    .sort((a, b) => compareNoKoli(a.no, b.no) || (a.mrpIds[0] ?? "").localeCompare(b.mrpIds[0] ?? ""));
}

export function formatDateTime(iso?: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleString("id-ID", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** Format tanggal `yy-mm-dd` + jam 12-jam `hh:mm AM/PM`, mis. "26-09-02 03:45 PM" — dipakai di
 *  riwayat pencatatan Finish Good/Reject supaya konsisten sortable-by-text dan jamnya tidak
 *  ambigu (beda dari formatDateTime yang 24 jam ala id-ID). */
export function formatDateTimeShort(iso?: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const yy = String(d.getFullYear()).slice(-2);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  let hours = d.getHours();
  const minutes = String(d.getMinutes()).padStart(2, "0");
  const ampm = hours >= 12 ? "PM" : "AM";
  hours = hours % 12;
  if (hours === 0) hours = 12;
  return `${yy}-${mm}-${dd} ${String(hours).padStart(2, "0")}:${minutes} ${ampm}`;
}

export function cutWarnaLenganGroups(mrpId: string, vendorProduksi: string, batches: ProductionBatch[]): { warna: string; lengan: Lengan }[] {
  const seen = new Map<string, { warna: string; lengan: Lengan }>();
  for (const b of batches) {
    if (b.mrpId !== mrpId || b.vendorProduksi !== vendorProduksi || !b.cuttingAt) continue;
    const key = b.warna + "|" + b.lengan;
    if (!seen.has(key)) seen.set(key, { warna: b.warna, lengan: b.lengan });
  }
  return sortWarnaLengan(Array.from(seen.values()));
}

/** Urut per warna (A-Z), di dalam tiap warna PENDEK dulu baru PANJANG (revisi 2026-09-20, owner):
 *  mis. Burgundy Pendek, Burgundy Panjang, Cream Pendek, Cream Panjang. */
function sortWarnaLengan(groups: { warna: string; lengan: Lengan }[]): { warna: string; lengan: Lengan }[] {
  return groups.sort((x, y) => x.warna.localeCompare(y.warna) || (x.lengan === y.lengan ? 0 : x.lengan === "PENDEK" ? -1 : 1));
}

export type RestingSessionGroup = {
  key: string; // `${mrpId}|${kode}|${lengan}|${restingEpochMs}` (atau string resting_at mentah kalau NaN, lihat catatan di bawah)
  mrpId: string;
  kode: string;
  lengan: Lengan;
  restingAt: string; // ISO -- identik untuk semua batch di sesi ini
  partNo: number; // 1-based, kronologis per (mrpId|kode|lengan)
  partTotal: number;
  batches: ProductionBatch[];
};

/** Item 5 (feedback batch 2026-09-05): kelompokkan ProductionBatch jadi "sesi resting" ("Part")
 *  untuk tabel "Material dalam produksi" (production-cutting-tab.tsx) -- 1 baris per
 *  (mrpId, kode, lengan, waktu resting), bukan lagi 1 baris per ROLL.
 *
 *  Bucket by EXACT timestamp equality (`Date.parse`), TANPA tolerance window -- ini aman karena
 *  `submitResting` (production-cutting-tab.tsx) menghitung `effectiveRestingAt` SATU KALI sebelum
 *  loop per-roll, dan `startProductionBatchAction` (lib/mrp/actions.ts:1630) menyimpan string itu
 *  APA ADANYA ke kolom `resting_at` -- jadi semua roll dari SATU submission dijamin byte-identical.
 *  Tolerance window (mis. +-1 menit) justru SALAH di sini: 2 stack roll yang disubmit terpisah
 *  semenit kemudian akan salah tergabung jadi satu Part, padahal itu 2 stack fisik berbeda.
 *
 *  Kalau `Date.parse` menghasilkan NaN, fallback ke string resting_at mentah sebagai bucket id
 *  (defensif -- jangan pernah crash gara-gara data lama yang aneh).
 *
 *  Edge case terdokumentasi (bukan bug):
 *  - Batch yang ditulis SEBELUM migration 0010 (resting_at masih date-only, jam 00:00) akan
 *    collapse jadi SATU Part per HARI untuk kode+lengan yang sama -- cuma memengaruhi data
 *    historis, diterima sebagai trade-off.
 *  - 2 submission yang di-backdate MANUAL ke datetime yang PERSIS sama akan tergabung jadi satu
 *    Part -- ini disengaja/diinginkan (bukan bug). */
export function restingSessionGroups(batches: ProductionBatch[]): RestingSessionGroup[] {
  type Bucket = { mrpId: string; kode: string; lengan: Lengan; restingAt: string; sortKey: number | string; batches: ProductionBatch[] };
  const buckets = new Map<string, Bucket>();
  for (const b of batches) {
    const parsed = Date.parse(b.restingAt);
    const sortKey: number | string = Number.isNaN(parsed) ? b.restingAt : parsed;
    const bucketKey = `${b.mrpId}|${b.kode}|${b.lengan}|${sortKey}`;
    const bucket = buckets.get(bucketKey);
    if (bucket) bucket.batches.push(b);
    else buckets.set(bucketKey, { mrpId: b.mrpId, kode: b.kode, lengan: b.lengan, restingAt: b.restingAt, sortKey, batches: [b] });
  }

  const byTriple = new Map<string, Bucket[]>();
  for (const bucket of buckets.values()) {
    const tripleKey = `${bucket.mrpId}|${bucket.kode}|${bucket.lengan}`;
    const arr = byTriple.get(tripleKey) ?? [];
    arr.push(bucket);
    byTriple.set(tripleKey, arr);
  }

  const out: RestingSessionGroup[] = [];
  for (const arr of byTriple.values()) {
    arr.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
    const partTotal = arr.length;
    arr.forEach((bucket, idx) => {
      const sortedBatches = [...bucket.batches].sort((a, b) => a.warna.localeCompare(b.warna) || (a.codeRoll ?? "").localeCompare(b.codeRoll ?? ""));
      out.push({
        key: `${bucket.mrpId}|${bucket.kode}|${bucket.lengan}|${bucket.sortKey}`,
        mrpId: bucket.mrpId,
        kode: bucket.kode,
        lengan: bucket.lengan,
        restingAt: bucket.restingAt,
        partNo: idx + 1,
        partTotal,
        batches: sortedBatches,
      });
    });
  }

  out.sort((a, b) => a.mrpId.localeCompare(b.mrpId) || a.kode.localeCompare(b.kode) || a.lengan.localeCompare(b.lengan) || a.partNo - b.partNo);
  return out;
}

/** Sama seperti cutWarnaLenganGroups, TAPI juga menyertakan grup warna/lengan yang TIDAK PERNAH
 *  dicutting tapi punya Finish Good tercatat -- ini bisa terjadi karena rework lintas lengan
 *  (reject PANJANG dirework jadi baju di lengan PENDEK, lihat reworkRejectSizeAction) menghasilkan
 *  FG dengan groupKey TUJUAN yang boleh jadi belum pernah punya batch cutting sendiri. Tanpa ini,
 *  grup tujuan itu jadi "hantu" -- tidak pernah muncul di tab Finish Good/Final Produksi, sehingga
 *  TIDAK PERNAH bisa di-"Selesai Produksi"-kan / masuk Pengiriman selamanya (availableFgToShip
 *  mensyaratkan productionGroupMeta.doneAt per groupKey, yang tidak akan pernah bisa diisi kalau
 *  grupnya sendiri tidak pernah tampil di UI). Dipakai di tab Finish Good/Final Produksi & badges
 *  supaya grup tujuan rework begini tetap kelihatan dan bisa diselesaikan seperti grup biasa. */
export function warnaLenganGroupsWithFg(mrpId: string, vendorProduksi: string, batches: ProductionBatch[], results: ProductionResult[]): { warna: string; lengan: Lengan }[] {
  const seen = new Map<string, { warna: string; lengan: Lengan }>();
  for (const g of cutWarnaLenganGroups(mrpId, vendorProduksi, batches)) seen.set(g.warna + "|" + g.lengan, g);
  for (const r of results) {
    if (r.mrpId !== mrpId || r.vendorProduksi !== vendorProduksi || r.kind !== "FG") continue;
    const key = r.warna + "|" + r.lengan;
    if (!seen.has(key)) seen.set(key, { warna: r.warna, lengan: r.lengan });
  }
  // Grup tujuan hasil tambahan sisa kain (migration 0084) tetap terlihat walau Finish Good-nya belum diinput, supaya rejectnya bisa diselesaikan.
  for (const b of batches) {
    if (b.mrpId !== mrpId || b.vendorProduksi !== vendorProduksi) continue;
    for (const x of b.extraResults ?? []) {
      const key = b.warna + "|" + x.lengan;
      if (!seen.has(key)) seen.set(key, { warna: b.warna, lengan: x.lengan });
    }
  }
  return sortWarnaLengan(Array.from(seen.values()));
}

export function targetSizesForGroup(mrpId: string, warna: string, lengan: Lengan, mrpDetails: MrpDetail[], batches: ProductionBatch[]): Record<string, number> {
  const detail = mrpDetailFor(mrpId, mrpDetails);
  if (!detail) return {};
  const out: Record<string, number> = {};
  for (const b of batches) {
    if (b.mrpId !== mrpId || b.warna !== warna || b.lengan !== lengan || !b.cuttingAt) continue;
    // Target per roll (sudah menyesuaikan bruto untuk kategori yang diterapkan; selain itu = target awal).
    for (const [size, qty] of Object.entries(targetSizesForBatch(b, detail.aduanRows))) out[size] = (out[size] ?? 0) + qty;
  }
  return out;
}

// ─── Target cutting dari BRUTO roll (owner 2026-11-27; aturan & penjelasan: lib/mrp/rollTarget.ts) ───
// Sumber data (invoice material + grup lengan) didaftarkan oleh store browser, jadi puluhan pemanggil
// targetSizesForBatch/targetSizesForGroup tidak perlu mengubah tanda tangan fungsinya dan selalu memakai data terbaru
// (termasuk perubahan optimistic). Di server tidak ada sumber terdaftar -> target awal; aksi server yang butuh target dari bruto
// memanggil rollTargetInfo sendiri dengan indeks dari database (lihat loadBatchTargetSizes di actions.ts).
type RollTargetSource = () => { invoices: RawMaterialInvoice[]; mrpDetails: MrpDetail[] };
let rollTargetSource: RollTargetSource | null = null;
let rollTargetCache: { invoices: RawMaterialInvoice[]; mrpDetails: MrpDetail[]; index: RollTargetIndex } | null = null;

export function registerRollTargetSource(source: RollTargetSource | null): void {
  rollTargetSource = source;
  rollTargetCache = null;
}

function activeRollTargetIndex(): RollTargetIndex | null {
  if (!rollTargetSource) return null;
  const { invoices, mrpDetails } = rollTargetSource();
  if (!rollTargetCache || rollTargetCache.invoices !== invoices || rollTargetCache.mrpDetails !== mrpDetails) {
    rollTargetCache = {
      invoices,
      mrpDetails,
      index: buildRollTargetIndex(
        invoices,
        mrpDetails.flatMap((d) => d.lenganGroups)
      ),
    };
  }
  return rollTargetCache.index;
}

/** Target awal (acuan PPIC) + target dari bruto + selisihnya untuk 1 roll. Dipakai tampilan "target awal → target baru". */
export function rollTargetInfoForBatch(batch: ProductionBatch, aduanRows: AduanPolaRow[]): RollTargetInfo {
  return rollTargetInfo(batch, aduanRows, activeRollTargetIndex());
}

/** Target qty per SIZE untuk 1 roll/batch tertentu. Untuk kategori yang memakai bruto (saat ini COMBED 24S) hasilnya
 *  menyesuaikan bruto roll (lihat rollTarget.ts); selain itu = target awal: aduanRow.sizes diprorate dengan rasio
 *  qtyRoll batch ini terhadap total qtyRoll rencana aduan itu. Dipakai untuk menampilkan target di form "Timbang roll"/
 *  "Update ke Cutting" Cutting tab, dan sebagai penyebut yield per roll (lihat productionYieldAlertsList). */
export function targetSizesForBatch(batch: ProductionBatch, aduanRows: AduanPolaRow[]): Record<string, number> {
  return rollTargetInfoForBatch(batch, aduanRows).baru;
}

/** Target AWAL (sebelum penyesuaian bruto) per size untuk 1 roll -- acuan perubahan target. */
export function standardTargetSizesForBatch(batch: ProductionBatch, aduanRows: AduanPolaRow[]): Record<string, number> {
  return standardTargetSizes(batch, aduanRows);
}

/** Yield CUTTING 1 warna·lengan satu vendor di 1 MRP (owner 2026-10-06: "hasil cutting juga
 *  ditampilkan dan yieldnya") -- definisi SAMA dengan Yield Alert (productionYieldAlertsList): hasil
 *  aduan aktual / target rencana, tapi dijumlah hanya dari roll yang SUDAH dicutting & diisi hasilnya
 *  (target dihitung per roll lewat targetSizesForBatch). Dengan begitu grup yang baru separuh
 *  dicutting tidak kelihatan yield-nya rendah hanya karena roll lainnya belum jalan. */
export function cuttingYieldForGroup(
  mrpId: string,
  vendorProduksi: string,
  warna: string,
  lengan: Lengan,
  mrpDetails: MrpDetail[],
  batches: ProductionBatch[]
): { actual: number; target: number; yieldPct: number | null } {
  const aduanRows = mrpDetailFor(mrpId, mrpDetails)?.aduanRows ?? [];
  let actual = 0;
  let target = 0;
  for (const b of batches) {
    if (b.mrpId !== mrpId || b.vendorProduksi !== vendorProduksi || b.warna !== warna || b.lengan !== lengan || !b.cuttingAt || !b.sizeQty) continue;
    actual += Object.values(b.sizeQty).reduce((a, c) => a + c, 0);
    target += Object.values(targetSizesForBatch(b, aduanRows)).reduce((a, c) => a + c, 0);
  }
  return { actual, target, yieldPct: target > 0 ? (actual / target) * 100 : null };
}

/** Hasil aduan AKTUAL (bukan estimasi) per size untuk 1 grup warna/lengan — dijumlah dari
 *  ProductionBatch.sizeQty semua roll yang sudah dicutting DAN sudah diisi hasil aduannya.
 *  Kosong kalau belum ada batch yang diisi (batch lama sebelum fitur ini, atau migration 0006
 *  belum jalan) — lihat cuttingSizesForGroup untuk fallback ke estimasi lama. */
export function actualCutSizesForGroup(mrpId: string, warna: string, lengan: Lengan, batches: ProductionBatch[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const b of batches) {
    if (b.mrpId !== mrpId || b.warna !== warna || b.lengan !== lengan || !b.cuttingAt || !b.sizeQty) continue;
    for (const [size, qty] of Object.entries(b.sizeQty)) out[size] = (out[size] ?? 0) + qty;
  }
  return out;
}

/** "Total Qty" hasil cutting per grup warna/lengan — item 18.1 (feedback batch 2026-09-04):
 *  SELALU hasil aduan AKTUAL yang diinput vendor per roll (actualCutSizesForGroup). Dulu ada
 *  fallback ke estimasi rasio rencana MRP (targetSizesForGroup) kalau belum ada satu pun batch
 *  yang diisi hasil aduannya — itu ROOT CAUSE bug reject dobel-hitung (mis. target 10, cutting
 *  aktual 8, FG 6, reject seharusnya 2 tapi tampil 4): begitu hasil cutting belum diisi,
 *  confirmFgDoneAction diam-diam memakai target 10 sebagai baseline, jadi gap rencana-vs-cutting
 *  (2) ikut terhitung sebagai reject. Sekarang fallback itu DIHAPUS — grup yang punya batch cutting
 *  tapi belum ada satupun yang diisi hasil aduannya akan mengembalikan `{}` (kosong), dan
 *  confirmFgDoneAction (lihat actions.ts) menolak "Selesai Produksi" untuk kasus itu sampai
 *  "Input Hasil Cutting" diisi — bukan lagi diam-diam memakai angka rencana PO/MRP.
 *  `targetSizesForGroup` (rencana PO/MRP) tetap ada sebagai figur TERPISAH untuk perbandingan
 *  "Qty PO" (lihat productionYieldByWarna/BySize) — tidak lagi dipakai sebagai basis reject. */
export function cuttingSizesForGroup(mrpId: string, warna: string, lengan: Lengan, _mrpDetails: MrpDetail[], batches: ProductionBatch[]): Record<string, number> {
  return actualCutSizesForGroup(mrpId, warna, lengan, batches);
}

export const YIELD_ALERT_THRESHOLD_PCT = 99;

export type ProductionYieldAlertRow = {
  batchId: string;
  mrpId: string;
  vendorProduksi: string;
  warna: string;
  lengan: Lengan;
  codeRoll?: string;
  gramasi: number;
  cuttingAt: string;
  targetQty: number;
  actualQty: number;
  yieldPct: number;
  resolved: boolean;
  /** Baris Aduan Pola asal roll ini, jumlah roll batch ini, dan rincian per size (target prorata aduan vs hasil cutting aktual) -- untuk rincian di halaman Yield Alert. */
  aduanRowId?: string;
  qtyRoll?: number;
  targetBySize?: Record<string, number>;
  actualBySize?: Record<string, number>;
  /** Target dari BRUTO roll (lib/mrp/rollTarget.ts): `targetBySize` sudah target baru; di sini target awal (acuan PPIC), bruto, dan penanda diterapkan/di luar range. */
  targetAwalBySize?: Record<string, number>;
  grossKg?: number | null;
  targetFromBruto?: boolean;
  grossOutOfRange?: boolean;
};

/** Roll yang sudah dicutting & diisi hasil aduannya tapi yield-nya (aktual/target) di bawah
 *  YIELD_ALERT_THRESHOLD_PCT — mirip pola materialClaimsList (weight tolerance) tapi untuk yield
 *  qty, dan dilempar ke portal internal Produksi (bukan Procurement) via
 *  resolveProductionYieldAction/productionYieldResolutions. */
export function productionYieldAlertsList(
  batches: ProductionBatch[],
  mrpDetails: MrpDetail[],
  resolutions: Record<string, ProductionYieldResolution> = {}
): ProductionYieldAlertRow[] {
  const out: ProductionYieldAlertRow[] = [];
  for (const b of batches) {
    if (!b.cuttingAt || !b.sizeQty) continue;
    const detail = mrpDetailFor(b.mrpId, mrpDetails);
    const targetInfo = rollTargetInfoForBatch(b, detail?.aduanRows ?? []);
    const target = targetInfo.baru;
    const targetQty = targetInfo.totalBaru;
    if (targetQty <= 0) continue;
    const actualQty = Object.values(b.sizeQty).reduce((a, c) => a + c, 0);
    const yieldPct = (actualQty / targetQty) * 100;
    if (yieldPct >= YIELD_ALERT_THRESHOLD_PCT) continue;
    out.push({
      batchId: b.id,
      mrpId: b.mrpId,
      vendorProduksi: b.vendorProduksi,
      warna: b.warna,
      lengan: b.lengan,
      codeRoll: b.codeRoll,
      gramasi: b.gramasi,
      cuttingAt: b.cuttingAt,
      targetQty,
      actualQty,
      yieldPct,
      resolved: !!resolutions[b.id],
      aduanRowId: b.aduanRowId,
      qtyRoll: b.qtyRoll,
      targetBySize: target,
      actualBySize: { ...b.sizeQty },
      targetAwalBySize: targetInfo.awal,
      grossKg: targetInfo.grossKg,
      targetFromBruto: targetInfo.applied,
      grossOutOfRange: targetInfo.outOfRange,
    });
  }
  return out.sort((a, b) => (a.cuttingAt < b.cuttingAt ? 1 : -1));
}

export function cumulativeSizeQtyForGroup(groupKey: string, kind: ProductionResultKind, results: ProductionResult[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of results) {
    if (r.kind !== kind || r.groupKey !== groupKey) continue;
    for (const [size, qty] of Object.entries(r.sizeQty)) out[size] = (out[size] ?? 0) + qty;
  }
  return out;
}

/** True kalau SEMUA grup warna/lengan yang sudah di-cutting untuk PO maklon ini sudah
 *  mencapai target qty Finish Good-nya — dipakai untuk auto-advance status PO maklon dari
 *  PRODUCTION ke DELIVERY begitu semua target tercapai (bukan tombol manual lagi). Kalau
 *  belum ada satupun grup yang di-cutting, atau targetnya belum diketahui (mis. aduan pola
 *  belum lengkap), dianggap belum selesai.
 *
 *  BUG FIX (2026-09-09, user-reported: "kenapa hilang list MRP-nya ... padahal masih ada
 *  beberapa yang belum saya masukkan ke finish good ... karena ada beberapa roll yang saya
 *  masukkan sampai ke tahap akhir (payment dan invoice)"): `cutWarnaLenganGroups` di bawah cuma
 *  mengembalikan grup warna/lengan yang SUDAH py `cuttingAt` -- roll yang MASIH resting (belum
 *  sempat cutting sama sekali) tidak pernah ikut diperiksa `groups.every(...)`. Akibatnya: begitu
 *  SEMUA grup yang SUDAH selesai cutting+FG mencapai target (mis. karena sudah dikirim & full
 *  diinvoice), fungsi ini menganggap PO ini "selesai total" & auto-advance status ke DELIVERY --
 *  padahal ada roll BARU (baru masuk resting SETELAH grup2 lain kelar) yang belum sempat
 *  diproses sama sekali. Begitu status PO pindah dari PRODUCTION, MRP ini hilang dari dropdown
 *  "pilih MRP" di SEMUA tab Produksi (readyMrpIds di masing2 tab cuma terima status PRODUCTION/
 *  *_WAITING_MATERIAL) -- vendor jadi tidak bisa lagi input apa pun untuk roll baru itu, meski
 *  datanya sendiri masih kelihatan di tabel "Material dalam produksi" (query terpisah, tidak
 *  digembok status PO). Fix: roll yang masih resting (belum cuttingAt) untuk mrpId+vendor ini
 *  membuat fungsi langsung return false (belum selesai), sebelum sempat cuma melihat grup yang
 *  sudah cutting saja. */
export function maklonProductionFullyDone(
  mrpId: string,
  vendorProduksi: string,
  mrpDetails: MrpDetail[],
  batches: ProductionBatch[],
  results: ProductionResult[]
): boolean {
  batches = onlyVendor(batches, vendorProduksi);
  results = onlyVendor(results, vendorProduksi);
  const hasUncutBatch = batches.some((b) => b.mrpId === mrpId && b.vendorProduksi === vendorProduksi && !b.cuttingAt);
  if (hasUncutBatch) return false;

  const groups = cutWarnaLenganGroups(mrpId, vendorProduksi, batches);
  if (groups.length === 0) return false;
  return groups.every((g) => {
    const target = targetSizesForGroup(mrpId, g.warna, g.lengan, mrpDetails, batches);
    const targetTotal = Object.values(target).reduce((a, b) => a + b, 0);
    if (targetTotal <= 0) return false;
    const groupKey = mrpId + "|" + g.warna + "|" + g.lengan;
    const fgTotal = Object.values(cumulativeSizeQtyForGroup(groupKey, "FG", results)).reduce((a, b) => a + b, 0);
    return fgTotal >= targetTotal;
  });
}

// BUG FIX (2026-09-09, live-verified: grup ABU MUDA 24S · PENDEK PO-01 sudah "Final" -- doneAt
// terisi, reworkRejectSizeAction MENOLAK rework begitu done_at terisi -- tapi badge Reject/Rework
// & sidebar Produksi tetap nyala terus karena fungsi ini tidak pernah cek `done`). Begitu grup
// dikunci Final Produksi, sisa reject-nya memang sudah tidak bisa ditindak apa pun lagi (bukan
// "belum sempat", tapi "sudah tidak mungkin") -- jadi TIDAK lagi dihitung "perlu aksi" di sini.
// `productionGroupMeta` jadi parameter baru (dulu tidak butuh, fungsi ini cuma dari batches+results)
// supaya bisa cek `doneAt` per groupKey, sama seperti `productionGroupGaps` di lib/shell/badges.ts.
export function mrpIdsWithRemainingReject(
  vendorProduksi: string,
  batches: ProductionBatch[],
  results: ProductionResult[],
  productionGroupMeta: ProductionGroupMeta[]
): string[] {
  batches = onlyVendor(batches, vendorProduksi);
  results = onlyVendor(results, vendorProduksi);
  productionGroupMeta = onlyVendor(productionGroupMeta, vendorProduksi);
  const mrpIds = Array.from(new Set(batches.filter((b) => b.vendorProduksi === vendorProduksi && b.cuttingAt).map((b) => b.mrpId)));
  return mrpIds.filter((mrpId) => {
    const groups = cutWarnaLenganGroups(mrpId, vendorProduksi, batches);
    return groups.some((g) => {
      const groupKey = mrpId + "|" + g.warna + "|" + g.lengan;
      const meta = productionGroupMetaFor(groupKey, productionGroupMeta);
      if (meta?.doneAt) return false;
      // Remark sisa reject sudah dikonfirmasi vendor (2026-10-07) = sisa reject warna ini dianggap sudah ditangani.
      if (meta?.remarkSisaReject?.trim()) return false;
      return Object.values(cumulativeSizeQtyForGroup(groupKey, "REJECT", results)).some((v) => v > 0);
    });
  });
}

// Format sebagai YYYY-MM-DD berdasarkan komponen tanggal LOKAL (bukan toISOString/UTC), supaya
// tidak mundur satu hari di timezone UTC+ (mis. WIB) ketika tengah malam lokal jatuh di hari
// sebelumnya menurut UTC.
export function localDateString(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function addDays(iso: string, days: number): string {
  const d = new Date(iso + "T00:00:00");
  d.setDate(d.getDate() + days);
  return localDateString(d);
}

/** Data produksi dikelompokkan per `mrp|warna|lengan` TANPA vendor, sedangkan satu warna·lengan bisa dikerjakan beberapa vendor sekaligus.
 *  Tanpa penyaringan, target/Finish Good/reject satu vendor ikut menjumlahkan milik vendor lain (kasus W39 Hitam 30S Pendek, 2026-10-24).
 *  Fungsi perhitungan per vendor memanggil ini di titik masuk supaya hanya baris milik vendor itu yang terhitung. */
export function onlyVendor<T extends { vendorProduksi: string }>(rows: T[], vendorId: string): T[] {
  return rows.filter((r) => r.vendorProduksi === vendorId);
}

/** Status grup (Selesai Produksi, remark reject). Satu grup `mrp|warna|lengan` punya satu baris PER VENDOR (migration 0076) -- sertakan
 *  `vendorProduksi` supaya status vendor lain tidak terbaca. Tanpa vendor: baris pertama yang cocok (perilaku lama, untuk tampilan lintas vendor). */
export function productionGroupMetaFor(groupKey: string, metas: ProductionGroupMeta[], vendorProduksi?: string): ProductionGroupMeta | undefined {
  return metas.find((m) => m.groupKey === groupKey && (vendorProduksi === undefined || m.vendorProduksi === vendorProduksi));
}

export type ProductionStatusInfo = { label: string; days: number } | null;

export function invoiceYieldSummary(inv: VendorInvoice, mrpDetails: MrpDetail[], batches: ProductionBatch[], results: ProductionResult[]): { target: number; finishGood: number; yieldPct: number } {
  batches = onlyVendor(batches, inv.vendorProduksi);
  results = onlyVendor(results, inv.vendorProduksi);
  let target = 0;
  let finishGood = 0;
  for (const line of inv.lines) {
    const t = targetSizesForGroup(line.mrpId, line.warna, line.lengan, mrpDetails, batches);
    const groupKey = line.mrpId + "|" + line.warna + "|" + line.lengan;
    const fg = cumulativeSizeQtyForGroup(groupKey, "FG", results);
    target += Object.values(t).reduce((a, b) => a + b, 0);
    finishGood += Object.values(fg).reduce((a, b) => a + b, 0);
  }
  return { target, finishGood, yieldPct: target > 0 ? (finishGood / target) * 100 : 0 };
}

export function targetDoneProduksiForGroup(mrpId: string, vendorProduksi: string, warna: string, invoices: RawMaterialInvoice[]): string | undefined {
  const leadDays = VENDOR_PRODUKSI[vendorProduksi]?.productionLeadDays ?? 7;
  const receivedDates = invoices
    .filter((i) => i.destinationVendor === vendorProduksi && i.mrpId === mrpId && i.receivedAt && i.colorEntries.some((c) => c.warna === warna))
    .map((i) => i.receivedAt as string);
  if (receivedDates.length === 0) return undefined;
  const latest = receivedDates.reduce((a, b) => (a > b ? a : b));
  return addDays(latest, leadDays);
}

export function productionStatusFromDates(targetDoneAt: string | undefined, doneAt: string | undefined): ProductionStatusInfo {
  if (!targetDoneAt || !doneAt) return null;
  const target = new Date(targetDoneAt + "T00:00:00").getTime();
  const done = new Date(doneAt + "T00:00:00").getTime();
  const diffDays = Math.round((done - target) / 86400000);
  if (diffDays > 0) return { label: "DELAY", days: diffDays };
  if (diffDays < 0) return { label: "LEBIH CEPAT", days: -diffDays };
  return { label: "ONTIME", days: 0 };
}

export function invoiceProductionStatus(inv: VendorInvoice, metas: ProductionGroupMeta[], invoices: RawMaterialInvoice[]): ProductionStatusInfo {
  for (const line of inv.lines) {
    const groupKey = line.mrpId + "|" + line.warna + "|" + line.lengan;
    const meta = productionGroupMetaFor(groupKey, metas, inv.vendorProduksi);
    const target = targetDoneProduksiForGroup(line.mrpId, inv.vendorProduksi, line.warna, invoices);
    const status = productionStatusFromDates(target, meta?.doneAt);
    if (status) return status;
  }
  return null;
}

export function sizeTotalForKind(vendorProduksi: string, kind: ProductionResultKind, results: ProductionResult[]): number {
  return results
    .filter((r) => r.vendorProduksi === vendorProduksi && r.kind === kind)
    .reduce((sum, r) => sum + Object.values(r.sizeQty).reduce((a, b) => a + b, 0), 0);
}

export type ReceivedNotProducedRow = { mrpId: string; warna: string; lengan: Lengan; received: number; used: number; remaining: number };

export function receivedNotYetProducedRows(vendorId: string, invoices: RawMaterialInvoice[], batches: ProductionBatch[]): ReceivedNotProducedRow[] {
  const receivedMap = new Map<string, { mrpId: string; warna: string; lengan: Lengan; count: number }>();
  for (const inv of invoices) {
    if (inv.destinationVendor !== vendorId) continue;
    // Revisi 2026-09-20: dasar "diterima" = rollArrivals (Good Receive). Dulu rollReceipts (sudah ditimbang) --
    // sejak penimbangan pindah ke Resting, roll yang diterima tapi belum ditimbang tidak terhitung sama
    // sekali (mis. peringatan "bahan belum diterima 3 roll" padahal 5 dari 5 sudah diterima).
    for (const [key, arrivals] of Object.entries(inv.rollArrivals)) {
      const count = arrivals.filter((r) => r != null).length;
      if (count === 0) continue;
      const [warna, lengan] = key.split("|");
      const mapKey = inv.mrpId + "|" + key;
      const cur = receivedMap.get(mapKey) ?? { mrpId: inv.mrpId, warna, lengan: lengan as Lengan, count: 0 };
      cur.count += count;
      receivedMap.set(mapKey, cur);
    }
  }
  const usedMap = new Map<string, number>();
  const booked = bookedLenganByCode(invoices);
  for (const b of batches) {
    if (b.vendorProduksi !== vendorId) continue;
    // Pemakaian dihitung di lengan tempat roll itu dibukukan (bisa beda dari lengan aduannya).
    const lengan = (b.codeRoll ? booked.get(b.mrpId + "|" + vendorId + "|" + b.codeRoll) : undefined) ?? b.lengan;
    const key = b.mrpId + "|" + b.warna + "|" + lengan;
    usedMap.set(key, (usedMap.get(key) ?? 0) + b.qtyRoll);
  }
  const out: ReceivedNotProducedRow[] = [];
  for (const [key, v] of receivedMap.entries()) {
    const used = usedMap.get(key) ?? 0;
    out.push({ mrpId: v.mrpId, warna: v.warna, lengan: v.lengan, received: v.count, used, remaining: v.count - used });
  }
  return out;
}

/** Daftar warna/lengan RENCANA MRP untuk 1 vendor produksi (dari aduanRows, BUKAN dari roll yang
 *  sudah dicutting / FG yang sudah diinput) + qty rencananya. Dipakai tab Final Produksi supaya
 *  warna yang belum sempat dicutting/diterima bahannya tetap kelihatan. */
export type MrpPlannedGroup = { warna: string; lengan: Lengan; plannedPcs: number; plannedRoll: number };

export function mrpPlannedGroupsForVendor(mrpId: string, vendorProduksi: string, mrpDetails: MrpDetail[]): MrpPlannedGroup[] {
  const detail = mrpDetailFor(mrpId, mrpDetails);
  const map = new Map<string, MrpPlannedGroup>();
  for (const a of detail?.aduanRows ?? []) {
    if (a.vendor !== vendorProduksi) continue;
    const key = a.warna + "|" + a.lengan;
    const cur = map.get(key) ?? { warna: a.warna, lengan: a.lengan, plannedPcs: 0, plannedRoll: 0 };
    cur.plannedPcs += a.qty;
    cur.plannedRoll += a.qtyRoll;
    map.set(key, cur);
  }
  return Array.from(map.values());
}

/** Ringkasan "apa yang belum tuntas" untuk 1 warna/lengan -- dipakai sebagai peringatan sebelum user
 *  menutup ("Selesai Produksi") warna itu, supaya tidak tertutup padahal bahannya belum datang atau
 *  produksinya masih jalan. Semua angka dibandingkan ke RENCANA MRP (aduanRows vendor ini). */
export type GroupCloseSummary = {
  plannedRoll: number;
  receivedRoll: number;
  /** Roll rencana MRP yang bahannya belum diterima vendor (0 kalau sudah lengkap / melebihi). */
  notReceivedRoll: number;
  /** Roll yang sudah diterima tapi belum dipakai (dicutting) sama sekali. */
  receivedNotUsedRoll: number;
  plannedPcs: number;
  fgPcs: number;
  /** Pcs rencana MRP yang belum jadi Finish Good (0 kalau sudah tercapai). */
  fgShortfallPcs: number;
  hasWarning: boolean;
};

export function groupCloseSummary(
  mrpId: string,
  vendorProduksi: string,
  warna: string,
  lengan: Lengan,
  mrpDetails: MrpDetail[],
  invoices: RawMaterialInvoice[],
  batches: ProductionBatch[],
  results: ProductionResult[]
): GroupCloseSummary {
  batches = onlyVendor(batches, vendorProduksi);
  results = onlyVendor(results, vendorProduksi);
  const planned = mrpPlannedGroupsForVendor(mrpId, vendorProduksi, mrpDetails).find((g) => g.warna === warna && g.lengan === lengan);
  const plannedRoll = planned?.plannedRoll ?? 0;
  const plannedPcs = planned?.plannedPcs ?? 0;
  const row = receivedNotYetProducedRows(vendorProduksi, invoices, batches).find((r) => r.mrpId === mrpId && r.warna === warna && r.lengan === lengan);
  const receivedRoll = Math.max(0, (row?.received ?? 0) + crossLenganRollShift(mrpId, vendorProduksi, warna, lengan, invoices, batches));
  const receivedNotUsedRoll = Math.max(0, row?.remaining ?? 0);
  const fgPcs = Object.values(cumulativeSizeQtyForGroup(mrpId + "|" + warna + "|" + lengan, "FG", results)).reduce((a, b) => a + b, 0);
  const notReceivedRoll = Math.max(0, plannedRoll - receivedRoll);
  const fgShortfallPcs = Math.max(0, plannedPcs - fgPcs);
  return {
    plannedRoll,
    receivedRoll,
    notReceivedRoll,
    receivedNotUsedRoll,
    plannedPcs,
    fgPcs,
    fgShortfallPcs,
    hasWarning: notReceivedRoll > 0 || receivedNotUsedRoll > 0 || fgShortfallPcs > 0,
  };
}

/** Teks peringatan (baris per baris) dari groupCloseSummary -- dipakai window.confirm di tab Finish
 *  Good & Final Produksi. Kosong kalau tidak ada yang perlu diperingatkan. */
export function groupCloseWarningLines(label: string, s: GroupCloseSummary): string[] {
  const lines: string[] = [];
  if (s.notReceivedRoll > 0) lines.push(`• Bahan BELUM diterima: ${s.notReceivedRoll} roll (diterima ${s.receivedRoll} dari ${s.plannedRoll} roll rencana MRP)`);
  if (s.receivedNotUsedRoll > 0) lines.push(`• Bahan sudah diterima tapi BELUM diproduksi: ${s.receivedNotUsedRoll} roll`);
  if (s.fgShortfallPcs > 0) lines.push(`• Produksi BELUM selesai: Finish Good ${s.fgPcs} dari ${s.plannedPcs} pcs rencana MRP (kurang ${s.fgShortfallPcs} pcs)`);
  return lines.length > 0 ? [label, ...lines] : [];
}

/** 1 PO maklon (mrpId+vendorProduksi) cuma boleh ditagihkan lewat SATU jalur invoice —
 *  "maklon" (per-PO, base fee, lunas sekaligus) ATAU "vendor" (per-pcs, bisa dicicil) — bukan
 *  dua-duanya, supaya vendor tidak dibayar dobel untuk pekerjaan yang sama. Siapa yang submit
 *  duluan mengunci PO itu ke jalur tsb. Catatan: `MaklonInvoice` tidak punya status
 *  dibatalkan/ditolak (cuma maju SUBMITTED→APPROVED→PAID), jadi begitu terkunci, kuncinya
 *  permanen selama belum ada mekanisme pembatalan invoice di sistem ini — `VendorInvoice`
 *  berstatus REVISION tetap dianggap mengunci (belum dibatalkan, cuma diminta perbaikan). */
export function maklonPoInvoiceLockedBy(
  mrpId: string,
  vendorProduksi: string,
  maklonInvoices: MaklonInvoice[],
  vendorInvoices: VendorInvoice[]
): "maklon" | "vendor" | null {
  if (maklonInvoices.some((i) => i.mrpId === mrpId && i.vendorProduksi === vendorProduksi)) return "maklon";
  if (vendorInvoices.some((i) => i.vendorProduksi === vendorProduksi && i.lines.some((l) => l.mrpId === mrpId))) return "vendor";
  return null;
}

export type MaklonPoProgress = { targetQty: number; deliveredQty: number; invoicedQty: number; deliveredPct: number; invoicedPct: number };

/** Progress pengiriman & penagihan 1 PO maklon terhadap target qty-nya (`po.qty`) — dipakai
 *  untuk indikator "X dari Y pcs sudah dikirim/ditagih" di halaman Purchase Order, supaya
 *  Procurement/Finance tidak perlu hitung manual. Ini MURNI indikator visibilitas, BUKAN
 *  gerbang/validasi — sistem sengaja tidak mewajibkan PO 100% selesai dulu baru boleh
 *  dikirim/ditagih (produksi garmen wajar selesai bergelombang per size/warna, lihat diskusi
 *  terkait konsolidasi jalur invoice).
 *  - `deliveredQty` cuma menghitung item berkind "FG" (barang jadi) dari koli yang sudah
 *    `deliveredAt` — reject/rework yang belum diproses ulang jadi FG tidak dihitung sebagai
 *    "terkirim memenuhi PO", karena rework yang sudah jadi FG lagi otomatis tercatat balik
 *    sebagai entri kind "FG" (lihat `reworkRejectSize` di store.ts).
 *  - `invoicedQty` menjumlahkan baris `VendorInvoice` (jalur per-pcs) untuk PO ini, invoice
 *    berstatus REVISION tidak dihitung (belum final). Kalau PO ini ternyata ditagih lewat
 *    jalur Invoice Maklon lama (lump sum, lihat `maklonPoInvoiceLockedBy`), angka ini akan
 *    selalu 0 walau PO-nya sudah lunas — pemanggil perlu cek lock itu secara terpisah untuk
 *    menampilkan pesan yang sesuai, bukan langsung menganggap 0% berarti belum dibayar. */
export function maklonPoDeliveryProgress(po: MaklonPO, deliveryKolis: DeliveryKoli[], vendorInvoices: VendorInvoice[]): MaklonPoProgress {
  const targetQty = po.qty;
  const deliveredQty = deliveryKolis
    .filter((k) => k.mrpId === po.mrpId && k.vendorProduksi === po.vendorProduksi && k.deliveredAt)
    .flatMap((k) => k.items)
    .filter((it) => (it.kind ?? "FG") === "FG")
    .reduce((s, it) => s + it.qty, 0);
  const invoicedQty = vendorInvoices
    .filter((i) => i.vendorProduksi === po.vendorProduksi && i.status !== "REVISION")
    .flatMap((i) => i.lines)
    .filter((l) => l.mrpId === po.mrpId)
    .reduce((s, l) => s + l.qty, 0);
  return {
    targetQty,
    deliveredQty,
    invoicedQty,
    deliveredPct: targetQty > 0 ? Math.min(100, Math.round((deliveredQty / targetQty) * 100)) : 0,
    invoicedPct: targetQty > 0 ? Math.min(100, Math.round((invoicedQty / targetQty) * 100)) : 0,
  };
}

// Item revisi 2026-09-08 (owner, tab Rework: "Yang bisa dirework adalah size yang sama ukurannya
// dengan juga yang ada dibawah size yang ingin dirework tersebut" -- BUG NYATA, dropdown "Size
// baru" dulu menampilkan SEMUA size MRP tanpa filter sama sekali, termasuk size LEBIH BESAR dari
// size asal -- mustahil secara fisik (motong kain reject cuma bisa mengecilkan potongan, tidak
// bisa "menambah kain"). Satu-satunya urutan size canonical di app ini -- dipakai client
// (production-rework-tab.tsx, filter dropdown) DAN server (reworkRejectSizeAction, validasi
// ulang) supaya satu sumber kebenaran. Size di luar daftar ini (custom/tidak dikenal) SENGAJA
// tidak diblokir (fail-open, lihat reworkSizeAllowed) -- daripada diam-diam menghilangkan opsi
// yang mungkin valid dari data yang tidak terduga.
export const SIZE_ORDER = ["S", "M", "L", "XL", "2XL", "3XL"];

export function sizeIndex(size: string): number {
  return SIZE_ORDER.indexOf(size.trim().toUpperCase());
}

/** True kalau `toSize` boleh jadi tujuan rework dari `fromSize` -- size dikenal: cuma boleh sama
 *  atau lebih kecil (index lebih rendah/sama) di SIZE_ORDER. Size TIDAK dikenal (custom, bukan
 *  bagian SIZE_ORDER) di salah satu sisi: fail-open (selalu diizinkan) -- lihat catatan di atas. */
export function reworkSizeAllowed(fromSize: string, toSize: string): boolean {
  const fromIdx = sizeIndex(fromSize);
  const toIdx = sizeIndex(toSize);
  if (fromIdx === -1 || toIdx === -1) return true;
  return toIdx <= fromIdx;
}

/** Semua size Kids (rentang XS - 2XL). Rework kain Dewasa -> Kids selalu memotong ke ukuran yang LEBIH KECIL,
 *  jadi untuk hasil Kids seluruh size Kids boleh dipilih, tidak dibatasi size asal (revisi 2026-10-07). */
export const KIDS_SIZES = ["XS", "S", "M", "L", "XL", "2XL"];

/** Size tujuan rework yang sah. Hasil KIDS: salah satu dari KIDS_SIZES (apa pun size asalnya). Hasil DEWASA: aturan lama
 *  (sama atau lebih kecil dari size asal, lihat reworkSizeAllowed). */
export function reworkTargetSizeAllowed(fromSize: string, toSize: string, usia: Usia): boolean {
  if (usia === "KIDS") return KIDS_SIZES.includes(toSize.trim().toUpperCase());
  return reworkSizeAllowed(fromSize, toSize);
}

export type AvailableFgRow = { warna: string; lengan: Lengan; size: string; usia?: Usia; available: number };

function isReworkResult(r: ProductionResult): boolean {
  return !!r.note && r.note.startsWith("Rework dari");
}

// Item revisi 2026-09-07 (owner: "Apa yang terjadi jika saya klik kirim per roll dan per size?
// apakah akan double?" -- BUG NYATA, dikonfirmasi lewat trace kode): closeProductionBatchAction
// ("Tutup Roll") DUAL-WRITE 1 ProductionResult (note "Roll {codeRoll}") ke pool production_results
// yang SAMA dipakai fgProducedBySize/availableFgToShip -- tanpa exclusion ini, roll yang sudah
// "Tutup Roll" & BELUM masuk koli manapun akan muncul DUA KALI sebagai "bisa dikirim": sekali di
// "Pilih Roll Finish Good" (closedUnshippedRollsForMrp, basis ProductionBatch.closedAt) DAN sekali
// lagi di tabel "Isi Koli" (availableFgToShip, basis pool production_results) -- kalau vendor
// pilih roll itu VIA CHECKBOX *dan* ISI QTY-nya manual di "Isi Koli" dalam satu "Simpan koli" yang
// sama, roll_items (dari checkbox) DAN validItems (dari Isi Koli) SAMA-SAMA masuk koli.items ->
// pcs roll itu tercatat 2x di koli yang sama. Fix: exclude entry dual-write "Roll ..." dari basis
// FG "Isi Koli" -- roll yang sudah ditutup HANYA shippable lewat checkbox "dikirim utuh"
// (closedUnshippedRollsForMrp), TIDAK lagi ikut campur ke pool "Isi Koli" (yang sesuai namanya --
// "REWORK & SISA FG LAMA" -- sekarang MEMANG murni untuk itu: rework + FG lama dari sebelum fitur
// HPP per roll ada, bukan roll baru).
function isRollClosureResult(r: ProductionResult): boolean {
  return !!r.note && r.note.startsWith("Roll ");
}

// Item 20: Reject bukan lagi produk yang bisa dikirim -- resultMatchesShippableKind sekarang cuma
// membedakan FG "murni" (hasil cutting langsung) vs REWORK (reject yang dipotong ulang jadi FG).
function resultMatchesShippableKind(r: ProductionResult, source: ShippableKind): boolean {
  if (source === "REJECT") return false; // reject dihitung lewat availableRejectToShip, bukan dari baris FG
  if (source === "REWORK") return r.kind === "FG" && isReworkResult(r);
  return r.kind === "FG" && !isReworkResult(r) && !isRollClosureResult(r);
}

/** Catatan FG hasil tambahan sisa kain (migration 0084) -- sama dengan EXTRA_NOTE_PREFIX di lib/mrp/cuttingExtras.ts (file server-only, jadi tidak diimpor di sini). */
export const EXTRA_FG_NOTE_PREFIX = "Sisa kain";
function isExtraFgResult(r: ProductionResult): boolean {
  return r.kind === "FG" && !!r.note && r.note.startsWith(EXTRA_FG_NOTE_PREFIX);
}

/** `extras`: "include" (bawaan) = semua FG; "only" = hanya FG hasil tambahan sisa kain; "exclude" = semua kecuali hasil tambahan sisa kain. */
export function fgProducedBySize(
  mrpId: string,
  vendorProduksi: string,
  results: ProductionResult[],
  source: ShippableKind = "FG",
  extras: "include" | "only" | "exclude" = "include"
): Map<string, number> {
  const map = new Map<string, number>();
  for (const r of results) {
    if (r.mrpId !== mrpId || r.vendorProduksi !== vendorProduksi || !resultMatchesShippableKind(r, source)) continue;
    if (extras === "only" && !isExtraFgResult(r)) continue;
    if (extras === "exclude" && isExtraFgResult(r)) continue;
    for (const [size, qty] of Object.entries(r.sizeQty)) {
      const key = r.warna + "|" + r.lengan + "|" + size + "|" + (r.usia ?? "");
      map.set(key, (map.get(key) ?? 0) + qty);
    }
  }
  return map;
}

export function fgPackedBySize(mrpId: string, vendorProduksi: string, kolis: DeliveryKoli[], excludeKoliId?: string, source: ShippableKind = "FG"): Map<string, number> {
  const map = new Map<string, number>();
  for (const k of kolis) {
    if (k.mrpId !== mrpId || k.vendorProduksi !== vendorProduksi || k.id === excludeKoliId) continue;
    for (const item of k.items) {
      if ((item.kind ?? "FG") !== source) continue;
      const key = item.warna + "|" + item.lengan + "|" + item.size + "|" + (item.usia ?? "");
      map.set(key, (map.get(key) ?? 0) + item.qty);
    }
  }
  return map;
}

// Item 22 (feedback batch 2026-09-04, merevisi gate yang dibangun di sesi ini juga): FG sudah
// "terkunci" dan reject-nya sudah dihitung final begitu tahap 1 ("Selesai Produksi" di tab FINISH
// GOOD, `fgConfirmedAt`) diklik -- jadi AMAN dikirim dari titik itu, tidak perlu menunggu tahap 2
// (`doneAt`, "Selesai Produksi" di tab FINAL PRODUKSI) lagi seperti desain sebelumnya. Konsekuensi
// yang DIINGINKAN: FG yang ditambahkan ke grup yang SUDAH fgConfirmed sebelumnya (mis. hasil
// rework dari lengan lain) otomatis ikut shippable begitu tersimpan, tanpa perlu re-confirm --
// akan masuk ke koli BERIKUTNYA secara alami. `doneAt` tetap ada sebagai KUNCI FINAL (freeze
// FG/reject/rework, basis on-time/delay) tapi BUKAN LAGI gate Pengiriman.
// Yang MASIH bisa memblokir pengiriman: Close PO (item 21, `MaklonPO.closedAt`) -- begitu PO
// Produksi (mrpId+vendorProduksi) ditutup, SEMUA Finish Good yang belum masuk koli langsung tidak
// shippable lagi, termasuk yang sudah fgConfirmed sebelum ditutup.
/** Item koli yang DITAGIHKAN & ikut HPP/ongkir. Reject yang dikirim (owner 2026-10-23) tidak ditagihkan, tidak ikut hitungan HPP,
 *  dan tidak dikirim ke WMS -- hanya dicatat di pengiriman dan Warehouse. */
export function isBillableKoliItem(it: Pick<DeliveryKoliItem, "kind">): boolean {
  return (it.kind ?? "FG") !== "REJECT";
}

/** Reject yang boleh dikirim (owner 2026-10-23): sisa reject (reject otomatis dikurangi yang sudah dirework) per size, hanya untuk
 *  warna·lengan yang REMARK sisa reject-nya sudah DIKONFIRMASI di tab Reject & Rework, dikurangi reject yang sudah masuk koli
 *  lain. Remark dibatalkan = reject yang belum dikemas tidak tersedia lagi (yang sudah terkirim tetap tercatat). */
export function availableRejectToShip(
  mrpId: string,
  vendorProduksi: string,
  results: ProductionResult[],
  kolis: DeliveryKoli[],
  productionGroupMeta: ProductionGroupMeta[],
  excludeKoliId?: string
): AvailableFgRow[] {
  const packed = fgPackedBySize(mrpId, vendorProduksi, kolis, excludeKoliId, "REJECT");
  const groupKeys = new Set(results.filter((r) => r.mrpId === mrpId && r.vendorProduksi === vendorProduksi && r.kind === "REJECT").map((r) => r.groupKey));
  const out: AvailableFgRow[] = [];
  for (const groupKey of groupKeys) {
    if (!productionGroupMetaFor(groupKey, productionGroupMeta, vendorProduksi)?.remarkSisaReject?.trim()) continue;
    const [, warna, lengan] = groupKey.split("|");
    for (const [size, qty] of Object.entries(cumulativeSizeQtyForGroup(groupKey, "REJECT", results))) {
      const available = qty - (packed.get(warna + "|" + lengan + "|" + size + "|") ?? 0);
      if (available > 0) out.push({ warna, lengan: lengan as Lengan, size, available });
    }
  }
  return out;
}

/** Reject yang sudah masuk koli (selain koli `excludeKoliId`) per warna|lengan|size -- dipakai membatasi rework supaya reject yang
 *  sudah dikirim tidak bisa dirework lagi. */
export function rejectShippedBySize(mrpId: string, vendorProduksi: string, kolis: DeliveryKoli[]): Map<string, number> {
  return fgPackedBySize(mrpId, vendorProduksi, kolis, undefined, "REJECT");
}

export function availableFgToShip(
  mrpId: string,
  vendorProduksi: string,
  results: ProductionResult[],
  kolis: DeliveryKoli[],
  productionGroupMeta: ProductionGroupMeta[],
  maklonPOs: MaklonPO[],
  excludeKoliId?: string,
  source: ShippableKind = "FG"
): AvailableFgRow[] {
  const maklonPO = maklonPOs.find((p) => p.mrpId === mrpId && p.vendorProduksi === vendorProduksi);
  if (maklonPO?.closedAt) return [];
  if (source === "REJECT") return availableRejectToShip(mrpId, vendorProduksi, results, kolis, productionGroupMeta, excludeKoliId);
  // Owner 2026-11-11: FG hasil tambahan sisa kain (size tambahan, catatan "Sisa kain ...") langsung bisa dikirim begitu diinput, seperti FG roll biasa --
  // TIDAK menunggu grup tujuannya "Finish Good Selesai". FG lainnya di kolam ini (rework, FG lama) tetap menunggu tahap 1 (fgConfirmedAt).
  const producedGated = fgProducedBySize(mrpId, vendorProduksi, results, source, "exclude");
  const producedExtras = source === "FG" ? fgProducedBySize(mrpId, vendorProduksi, results, source, "only") : new Map<string, number>();
  const packed = fgPackedBySize(mrpId, vendorProduksi, kolis, excludeKoliId, source);
  const out: AvailableFgRow[] = [];
  const keys = new Set<string>([...producedGated.keys(), ...producedExtras.keys()]);
  for (const key of keys) {
    const [warna, lengan, size, usia] = key.split("|");
    // Tahap 1 saja (fgConfirmedAt) sudah cukup untuk shippable -- lihat catatan di atas fungsi ini.
    const confirmed = !!productionGroupMetaFor(mrpId + "|" + warna + "|" + lengan, productionGroupMeta, vendorProduksi)?.fgConfirmedAt;
    const producedQty = (confirmed ? producedGated.get(key) ?? 0 : 0) + (producedExtras.get(key) ?? 0);
    const available = producedQty - (packed.get(key) ?? 0);
    if (available > 0) {
      out.push({ warna, lengan: lengan as Lengan, size, usia: (usia || undefined) as Usia | undefined, available });
    }
  }
  return out;
}

export type RollRemainingRow = { roll: ProductionBatch; remaining: Record<string, number> };

/** Roll sudah punya Finish Good (progres atau final) dan sudah dicutting. */
export function rollHasFg(b: ProductionBatch): boolean {
  return !!b.cuttingAt && Object.values(b.fgSizeQty ?? {}).some((q) => q > 0);
}

/** Qty per size yang sudah masuk koli dari 1 roll -- batas BAWAH Finish Good roll itu (owner 2026-10-24: FG yang sudah dikirim tidak
 *  boleh dikurangi). Koli lama (level-koli, migration 0020) dianggap membawa roll itu utuh, jadi batas bawahnya = FG roll saat ini. */
export function rollShippedBySize(roll: ProductionBatch, deliveryKolis: DeliveryKoli[]): Record<string, number> {
  const out: Record<string, number> = {};
  let legacy = false;
  for (const k of deliveryKolis) {
    if ((k.sourceBatchIds ?? []).includes(roll.id)) legacy = true;
    for (const it of k.items) {
      if (it.sourceBatchId !== roll.id) continue;
      out[it.size] = (out[it.size] ?? 0) + it.qty;
    }
  }
  return legacy ? { ...(roll.fgSizeQty ?? {}) } : out;
}

/** Item 2026-09-10 (feedback: "input per size ... qty di roll yang telah ditentukan akan
 *  berkurang", dikonfirmasi lewat AskUserQuestion: 1 roll BOLEH dikirim SEBAGIAN): sisa qty FG
 *  yang BELUM masuk koli manapun, PER SIZE, untuk tiap roll (ProductionBatch) yang sudah "Tutup
 *  Roll". Menggantikan `closedUnshippedRollsForMrp` di bawah sebagai basis utama Pengiriman --
 *  dulu binary (roll sudah "kepakai" atau belum, whole-roll), sekarang roll bisa MUNCUL LAGI kalau
 *  masih ada sisa size yang belum dikirim di koli manapun, walau size LAIN dari roll yang sama
 *  sudah habis.
 *
 *  Sisa dihitung dari `DeliveryKoliItem.sourceBatchId` (baru, migration 0024, granularitas SIZE) --
 *  dijumlah lintas SEMUA koli vendor ini (kecuali `excludeKoliId`, sama pola dengan
 *  `availableFgToShip`/`closedUnshippedRollsForMrp` lama, supaya saat EDIT 1 koli, qty yang SUDAH
 *  ada di koli itu sendiri tetap terhitung "tersedia" bukan "sudah terpakai di koli lain"). Koli
 *  LAMA (sebelum migration 0024, item-nya belum punya `sourceBatchId`) fallback ke
 *  `DeliveryKoli.sourceBatchIds` level-koli -- kalau roll id ADA di situ, seluruh size roll itu
 *  dianggap habis (perilaku whole-roll lama, demi kompatibilitas data lama).
 *
 *  Gate status (fgConfirmedAt tahap 1, PO belum di-Close) SAMA PERSIS `closedUnshippedRollsForMrp`
 *  lama -- lihat catatan REVISI 2026-09-09 di situ untuk alasannya. */
export function rollRemainingBySizeForMrp(
  mrpId: string,
  vendorProduksi: string,
  batches: ProductionBatch[],
  deliveryKolis: DeliveryKoli[],
  maklonPOs: MaklonPO[],
  productionGroupMeta: ProductionGroupMeta[],
  excludeKoliId?: string
): RollRemainingRow[] {
  const maklonPO = maklonPOs.find((p) => p.mrpId === mrpId && p.vendorProduksi === vendorProduksi);
  if (maklonPO?.closedAt) return [];
  const otherKolis = deliveryKolis.filter((k) => k.id !== excludeKoliId);
  const legacyShippedElsewhere = new Set(otherKolis.flatMap((k) => k.sourceBatchIds ?? []));
  // Revisi 2026-09-20 (owner, alur "Selesai per gelombang"): roll yang SUDAH DITUTUP langsung bisa dikirim -- tidak
  // lagi menunggu warna/lengannya berstatus "Selesai" (fgConfirmedAt). `productionGroupMeta` dipertahankan di signature
  // (dipanggil dengan argumen yang sama oleh banyak pemanggil) walau tidak dipakai lagi di sini.
  void productionGroupMeta;
  // Owner 2026-10-24 (permintaan vendor: "FG yang sudah diinput langsung bisa masuk pengiriman"): roll TERBUKA yang sudah punya FG
  // per size juga jadi sumber pengiriman; sisa kirim = FG roll dikurangi yang sudah masuk koli. Roll tidak lagi harus ditutup dulu.
  const closedRolls = batches.filter((b) => b.mrpId === mrpId && b.vendorProduksi === vendorProduksi && (b.closedAt || rollHasFg(b)));
  const out: RollRemainingRow[] = [];
  for (const roll of closedRolls) {
    const fgSizeQty = roll.fgSizeQty ?? {};
    if (legacyShippedElsewhere.has(roll.id)) continue; // koli lama -- roll ini sudah "habis" total.
    const shippedBySize: Record<string, number> = {};
    for (const k of otherKolis) {
      for (const it of k.items) {
        if (it.sourceBatchId !== roll.id) continue;
        shippedBySize[it.size] = (shippedBySize[it.size] ?? 0) + it.qty;
      }
    }
    const remaining: Record<string, number> = {};
    for (const [size, totalQty] of Object.entries(fgSizeQty)) {
      const r = totalQty - (shippedBySize[size] ?? 0);
      if (r > 0) remaining[size] = r;
    }
    if (Object.keys(remaining).length > 0) out.push({ roll, remaining });
  }
  return out;
}

/** LEGACY -- roll (ProductionBatch) yang MASIH punya sisa qty (di size manapun) belum terkirim,
 *  dipakai badge/dropdown (`mrpIdsWithClosedRolls` di bawah) yang cuma perlu tahu "apa masih ada
 *  yang bisa dikirim untuk MRP ini", bukan rincian per size -- lihat `rollRemainingBySizeForMrp`
 *  untuk itu (dipakai langsung oleh Pengiriman, app/vendor-maklon/pengiriman/page.tsx). */
export function closedUnshippedRollsForMrp(
  mrpId: string,
  vendorProduksi: string,
  batches: ProductionBatch[],
  deliveryKolis: DeliveryKoli[],
  maklonPOs: MaklonPO[],
  productionGroupMeta: ProductionGroupMeta[],
  excludeKoliId?: string
): ProductionBatch[] {
  return rollRemainingBySizeForMrp(mrpId, vendorProduksi, batches, deliveryKolis, maklonPOs, productionGroupMeta, excludeKoliId).map((r) => r.roll);
}

export function mrpIdsWithUnpackedFg(
  vendorProduksi: string,
  results: ProductionResult[],
  kolis: DeliveryKoli[],
  productionGroupMeta: ProductionGroupMeta[],
  maklonPOs: MaklonPO[]
): string[] {
  // Reject ikut (owner 2026-10-23) selama remark sisa reject-nya sudah dikonfirmasi.
  const sources: ShippableKind[] = ["FG", "REWORK", "REJECT"];
  const mrpIds = Array.from(new Set(results.filter((r) => r.vendorProduksi === vendorProduksi).map((r) => r.mrpId)));
  return mrpIds.filter((mrpId) =>
    sources.some((source) => availableFgToShip(mrpId, vendorProduksi, results, kolis, productionGroupMeta, maklonPOs, undefined, source).length > 0)
  );
}

/** BUG FIX (2026-09-09, owner: "kenapa yang finish good dan sudah selesai produksi itu tidak
 *  masuk datanya ke halaman pengiriman?"): `mrpIdsWithUnpackedFg` di atas (basis dropdown "Pilih
 *  MRP" DAN badge sidebar Pengiriman) cuma baca `availableFgToShip`/`fgProducedBySize`, yang
 *  SENGAJA mengecualikan hasil roll (`isRollClosureResult`, fix PR #37 -- roll yang belum ditutup
 *  tidak boleh shippable lewat pool umum). Basis shippable UTAMA sejak fitur "HPP per roll"
 *  (migration 0020) justru `closedUnshippedRollsForMrp` (murni `ProductionBatch.closedAt`) --
 *  tapi fungsi itu TIDAK PERNAH diikutkan ke `mrpIdsWithUnpackedFg`. Akibatnya: MRP yang SEMUA
 *  FG-nya lewat jalur roll (paling umum sekarang) tidak akan PERNAH muncul di dropdown/badge
 *  Pengiriman -- roll-nya sendiri sebenarnya sudah shippable, cuma MRP-nya tidak pernah bisa
 *  dipilih karena tidak pernah kelihatan. Dipakai di-UNION dengan `mrpIdsWithUnpackedFg` di kedua
 *  pemanggilnya (pengiriman/page.tsx & lib/shell/badges.ts), bukan menggantikannya -- MRP dengan
 *  rework/sisa FG lama (jalur pool umum) tetap harus ikut muncul juga. */
export function mrpIdsWithClosedRolls(
  vendorProduksi: string,
  batches: ProductionBatch[],
  deliveryKolis: DeliveryKoli[],
  maklonPOs: MaklonPO[],
  productionGroupMeta: ProductionGroupMeta[]
): string[] {
  const candidateMrpIds = Array.from(new Set(batches.filter((b) => b.vendorProduksi === vendorProduksi && (b.closedAt || rollHasFg(b))).map((b) => b.mrpId)));
  return candidateMrpIds.filter((mrpId) => closedUnshippedRollsForMrp(mrpId, vendorProduksi, batches, deliveryKolis, maklonPOs, productionGroupMeta).length > 0);
}

export type DeliveredQtyRow = { mrpId: string; warna: string; lengan: Lengan; usia?: Usia; qty: number };

function invoiceLineKey(mrpId: string, warna: string, lengan: Lengan, usia?: Usia): string {
  return mrpId + "|" + warna + "|" + lengan + "|" + (usia ?? "");
}

export function deliveredQtyByMrp(vendorProduksi: string, kolis: DeliveryKoli[]): DeliveredQtyRow[] {
  const map = new Map<string, DeliveredQtyRow>();
  for (const k of kolis) {
    if (k.vendorProduksi !== vendorProduksi || !k.deliveredAt) continue;
    for (const it of k.items.filter(isBillableKoliItem)) {
      const key = invoiceLineKey(k.mrpId, it.warna, it.lengan, it.usia);
      const cur = map.get(key) ?? { mrpId: k.mrpId, warna: it.warna, lengan: it.lengan, usia: it.usia, qty: 0 };
      cur.qty += it.qty;
      map.set(key, cur);
    }
  }
  return Array.from(map.values());
}

/** Kunci pengelompokan resi di sisi vendor (halaman Pengiriman dan pengajuan invoice) -- owner 2026-11-11: satu NOMOR resi = satu kelompok = satu invoice, walau koli-kolinya
 *  tersimpan di beberapa `resi_group_id` (data lama dari sebelum nomor resi dibuat unik, 2026-11-06). Huruf besar/kecil dan spasi di ujung tidak dibedakan. Tanpa nomor
 *  resi: `resiGroupId`, lalu id koli (kelakuan lama). */
export function resiNumberKey(k: { noResi?: string | null; resiGroupId?: string | null; id: string }): string {
  const no = (k.noResi ?? "").trim().toLowerCase();
  return no ? "no:" + no : (k.resiGroupId ?? k.id);
}

/** Item 2026-09-11 (feedback: "ketika sudah final pengiriman nanti akan ada button submit
 *  invoice", migration 0026) -- agregasi `DeliveryKoliItem[]` SEMUA koli dalam `koliIds` (1 grup
 *  resi), dikelompokkan per (mrpId,warna,lengan,usia) SEMUA kind (pola SAMA `deliveredQtyByMrp`
 *  di atas -- FG/REWORK/REJECT ditagih sama, rate maklon, bukan per jenis). Dipakai isi awal
 *  dialog "Submit Invoice" (client, qty read-only) DAN divalidasi ULANG server-side di
 *  submitResiGroupInvoiceAction (actions.ts) -- qty TIDAK PERNAH dipercaya dari client, cuma
 *  `ratePerPc` per baris yang dipercaya (defense-in-depth, pola sama
 *  clampDeliveryItemsBySourceBatch). */
export function resiGroupInvoiceLines(koliIds: string[], allKolis: DeliveryKoli[]): DeliveredQtyRow[] {
  const idSet = new Set(koliIds);
  const map = new Map<string, DeliveredQtyRow>();
  for (const k of allKolis) {
    if (!idSet.has(k.id)) continue;
    for (const it of k.items.filter(isBillableKoliItem)) {
      const key = invoiceLineKey(k.mrpId, it.warna, it.lengan, it.usia);
      const cur = map.get(key) ?? { mrpId: k.mrpId, warna: it.warna, lengan: it.lengan, usia: it.usia, qty: 0 };
      cur.qty += it.qty;
      map.set(key, cur);
    }
  }
  return Array.from(map.values());
}

/** Total qty satu kumpulan koli: yang ditagihkan (FG/Rework, bukan reject) dan reject (tidak ditagihkan). */
export function koliQtyTotals(kolis: DeliveryKoli[]): { billable: number; reject: number } {
  let billable = 0;
  let reject = 0;
  for (const k of kolis) for (const it of k.items) (isBillableKoliItem(it) ? (billable += it.qty) : (reject += it.qty));
  return { billable, reject };
}

export type ShipmentInvoiceReconRow = {
  mrpId: string;
  /** Qty ditagihkan di koli yang sudah Delivery DAN sudah diajukan invoicenya. */
  shippedInvoiced: number;
  /** Total qty di semua baris invoice vendor ini untuk MRP itu. */
  invoiced: number;
  /** Qty ditagihkan di koli yang sudah Delivery tapi invoicenya belum diajukan. */
  shippedNotInvoiced: number;
  /** Selisih per warna/lengan/usia antara yang dikirim (sudah diajukan invoice) dan yang diinvoice. */
  mismatches: { label: string; shipped: number; invoiced: number; traces: ReconTrace[] }[];
};

/** Isi satu koli untuk satu warna·lengan yang selisih: qty per size (isi koli SEKARANG). */
export type ReconTraceKoli = { koliId: string; noKoli: string; deliveredAt?: string; qty: number; sizes: { size: string; qty: number }[] };

/** Pelacakan selisih per resi (owner 2026-12-11): resi mana dan invoice mana yang tidak sama untuk satu warna·lengan, plus koli-kolinya.
 *  Invoice vendor tidak menyimpan nomor resi maupun size, jadi invoice dipasangkan ke resi lewat isinya (lihat `pairInvoicesToResi`). */
export type ReconTrace = { noResi: string; resiInvoicedAt?: string; invoiceId?: string; invoiceDate?: string; shipped: number; invoiced: number; kolis: ReconTraceKoli[] };

/** Pasangkan tiap invoice vendor ke grup resi yang sudah diajukan invoice. Satu nomor resi = satu invoice (submitResiGroupInvoiceAction), tetapi invoice tidak
 *  menyimpan nomor resinya, jadi dipasangkan lewat isi: (1) isi persis sama, lalu (2) irisan qty terbesar, seri dipecah oleh tanggal pengajuan yang sama.
 *  Pasangan tahap (2) adalah perkiraan terbaik -- cukup untuk melacak resi yang isinya berubah sesudah diajukan. */
function pairInvoicesToResi(
  groups: { key: string; date?: string; lines: Map<string, number> }[],
  invoices: { id: string; date?: string; lines: Map<string, number> }[]
): Map<string, string> {
  const same = (a: Map<string, number>, b: Map<string, number>) => a.size === b.size && Array.from(a).every(([k, q]) => b.get(k) === q);
  const overlap = (a: Map<string, number>, b: Map<string, number>) => Array.from(a).reduce((n, [k, q]) => n + Math.min(q, b.get(k) ?? 0), 0);
  const pair = new Map<string, string>(); // resi key -> invoice id
  const freeGroups = new Set(groups.map((g) => g.key));
  const rest: typeof invoices = [];
  for (const inv of invoices) {
    const g = groups.find((x) => freeGroups.has(x.key) && same(x.lines, inv.lines));
    if (g) {
      pair.set(g.key, inv.id);
      freeGroups.delete(g.key);
    } else rest.push(inv);
  }
  for (const inv of rest) {
    let best: { key: string; score: number; sameDate: boolean } | null = null;
    for (const g of groups) {
      if (!freeGroups.has(g.key)) continue;
      const score = overlap(g.lines, inv.lines);
      const sameDate = !!g.date && g.date === inv.date;
      if (score > 0 && (!best || score > best.score || (score === best.score && sameDate && !best.sameDate))) best = { key: g.key, score, sameDate };
    }
    if (best) {
      pair.set(best.key, inv.id);
      freeGroups.delete(best.key);
    }
  }
  return pair;
}

/** Validasi qty: yang DIKIRIM (koli Delivery, sudah diajukan invoice) vs yang DIINVOICEKAN, per MRP, plus daftar warna/lengan yang
 *  tidak cocok. Reject tidak ditagihkan sehingga tidak ikut dihitung. Seharusnya selalu cocok (invoice dibuat dari koli yang sama);
 *  selisih berarti ada koli yang diedit atau invoice yang diubah sesudah diajukan. */
export function shipmentInvoiceReconciliation(vendorProduksi: string, kolis: DeliveryKoli[], vendorInvoices: VendorInvoice[]): ShipmentInvoiceReconRow[] {
  const shipped = new Map<string, number>();
  const pending = new Map<string, number>();
  const invoiced = new Map<string, number>();
  const mrpIds = new Set<string>();
  const add = (m: Map<string, number>, key: string, qty: number) => m.set(key, (m.get(key) ?? 0) + qty);
  for (const k of kolis) {
    if (k.vendorProduksi !== vendorProduksi || !k.deliveredAt) continue;
    for (const it of k.items.filter(isBillableKoliItem)) {
      mrpIds.add(k.mrpId);
      add(k.resiInvoicedAt ? shipped : pending, invoiceLineKey(k.mrpId, it.warna, it.lengan, it.usia), it.qty);
    }
  }
  for (const inv of vendorInvoices) {
    if (inv.vendorProduksi !== vendorProduksi) continue;
    for (const l of inv.lines) {
      mrpIds.add(l.mrpId);
      add(invoiced, invoiceLineKey(l.mrpId, l.warna, l.lengan, l.usia), l.qty);
    }
  }
  // Pelacakan per resi hanya dihitung kalau ada selisih (jarang), supaya halaman tidak bertambah berat saat semua cocok.
  let tracesOf: ((key: string) => ReconTrace[]) | null = null;
  const traceFor = (key: string): ReconTrace[] => {
    if (!tracesOf) tracesOf = buildReconTraces(vendorProduksi, kolis, vendorInvoices);
    return tracesOf(key);
  };
  const rows: ShipmentInvoiceReconRow[] = [];
  for (const mrpId of Array.from(mrpIds).sort()) {
    const prefix = mrpId + "|";
    const sumOf = (m: Map<string, number>) => Array.from(m.entries()).filter(([k]) => k.startsWith(prefix)).reduce((n, [, q]) => n + q, 0);
    const keys = new Set([...shipped.keys(), ...invoiced.keys()].filter((k) => k.startsWith(prefix)));
    const mismatches = Array.from(keys)
      .filter((k) => (shipped.get(k) ?? 0) !== (invoiced.get(k) ?? 0))
      .map((k) => ({ label: k.slice(prefix.length).split("|").filter(Boolean).join(" · "), shipped: shipped.get(k) ?? 0, invoiced: invoiced.get(k) ?? 0, traces: traceFor(k) }));
    rows.push({ mrpId, shippedInvoiced: sumOf(shipped), invoiced: sumOf(invoiced), shippedNotInvoiced: sumOf(pending), mismatches });
  }
  return rows;
}

/** Bangun pelacak selisih per resi untuk satu vendor: kunci baris invoice (`invoiceLineKey`) -> resi + invoice yang qty-nya tidak sama, beserta koli
 *  dan isi per size. Invoice yang tidak punya pasangan resi juga dilaporkan (resi "—"). */
function buildReconTraces(vendorProduksi: string, kolis: DeliveryKoli[], vendorInvoices: VendorInvoice[]): (key: string) => ReconTrace[] {
  type Group = { key: string; noResi: string; date?: string; resiInvoicedAt?: string; kolis: DeliveryKoli[]; lines: Map<string, number> };
  const groups = new Map<string, Group>();
  for (const k of kolis) {
    if (k.vendorProduksi !== vendorProduksi || !k.deliveredAt || !k.resiInvoicedAt) continue;
    const key = resiNumberKey(k);
    const g: Group = groups.get(key) ?? { key, noResi: k.noResi?.trim() || "—", date: k.resiInvoicedAt.slice(0, 10), resiInvoicedAt: k.resiInvoicedAt, kolis: [], lines: new Map() };
    g.kolis.push(k);
    for (const it of k.items.filter(isBillableKoliItem)) {
      const lk = invoiceLineKey(k.mrpId, it.warna, it.lengan, it.usia);
      g.lines.set(lk, (g.lines.get(lk) ?? 0) + it.qty);
    }
    groups.set(key, g);
  }
  const invs = vendorInvoices
    .filter((inv) => inv.vendorProduksi === vendorProduksi)
    .map((inv) => {
      const lines = new Map<string, number>();
      for (const l of inv.lines) {
        const lk = invoiceLineKey(l.mrpId, l.warna, l.lengan, l.usia);
        lines.set(lk, (lines.get(lk) ?? 0) + l.qty);
      }
      return { id: inv.id, date: inv.submittedAt?.slice(0, 10), lines };
    });
  const groupList = Array.from(groups.values());
  const pair = pairInvoicesToResi(groupList, invs);
  const invById = new Map(invs.map((i) => [i.id, i]));
  const paired = new Set(pair.values());
  return (key: string) => {
    const out: ReconTrace[] = [];
    for (const g of groupList) {
      const inv = pair.has(g.key) ? invById.get(pair.get(g.key)!) : undefined;
      const s = g.lines.get(key) ?? 0;
      const i = inv?.lines.get(key) ?? 0;
      if (s === i) continue;
      const kolisOut: ReconTraceKoli[] = [];
      for (const k of g.kolis) {
        const sizes = new Map<string, number>();
        for (const it of k.items.filter(isBillableKoliItem)) {
          if (invoiceLineKey(k.mrpId, it.warna, it.lengan, it.usia) === key) sizes.set(it.size, (sizes.get(it.size) ?? 0) + it.qty);
        }
        const qty = Array.from(sizes.values()).reduce((n, q) => n + q, 0);
        if (qty > 0) kolisOut.push({ koliId: k.id, noKoli: k.noKoli, deliveredAt: k.deliveredAt, qty, sizes: Array.from(sizes, ([size, q]) => ({ size, qty: q })) });
      }
      kolisOut.sort((a, b) => compareTextNumeric(a.noKoli, b.noKoli));
      out.push({ noResi: g.noResi, resiInvoicedAt: g.resiInvoicedAt, invoiceId: inv?.id, invoiceDate: inv?.date, shipped: s, invoiced: i, kolis: kolisOut });
    }
    for (const inv of invs) {
      if (paired.has(inv.id)) continue;
      const i = inv.lines.get(key) ?? 0;
      if (i > 0) out.push({ noResi: "—", invoiceId: inv.id, invoiceDate: inv.date, shipped: 0, invoiced: i, kolis: [] });
    }
    return out;
  };
}

export type KoliBreakdownRow = { koliId: string; noKoli: string; deliveredAt?: string; qty: number };

/** Rincian qty per NOMOR KOLI untuk 1 baris "sudah dikirim, belum diinvoice" (mrpId+warna+lengan
 *  +usia) — dipakai tombol "Detail →" di tabel "Create Invoice" (Invoice & Payment, Vendor
 *  Produksi, feedback 2026-09-09: "Vendor bisa klik detail nanti data per row untuk lihat detail
 *  qty per nomor koli di warna itu"). Predikat filter/jumlah PERSIS SAMA seperti
 *  `deliveredQtyByMrp` (basis angka yang sudah tampil di kolom itu) supaya total baris detail di
 *  sini SELALU rekonsil pas dengan angka "sudah dikirim, belum diinvoice" yang sudah ada — bukan
 *  definisi baru. */
export function koliBreakdownForLine(mrpId: string, warna: string, lengan: Lengan, usia: Usia | undefined, vendorProduksi: string, kolis: DeliveryKoli[]): KoliBreakdownRow[] {
  const out: KoliBreakdownRow[] = [];
  for (const k of kolis) {
    if (k.vendorProduksi !== vendorProduksi || k.mrpId !== mrpId || !k.deliveredAt) continue;
    const qty = k.items.filter((it) => isBillableKoliItem(it) && it.warna === warna && it.lengan === lengan && it.usia === usia).reduce((s, it) => s + it.qty, 0);
    if (qty > 0) out.push({ koliId: k.id, noKoli: k.noKoli, deliveredAt: k.deliveredAt, qty });
  }
  return out;
}

export function invoicedQtyByMrp(vendorProduksi: string, invoices: VendorInvoice[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const inv of invoices) {
    if (inv.vendorProduksi !== vendorProduksi || inv.status === "REVISION") continue;
    for (const line of inv.lines) {
      const key = invoiceLineKey(line.mrpId, line.warna, line.lengan, line.usia);
      map.set(key, (map.get(key) ?? 0) + line.qty);
    }
  }
  return map;
}

export type InvoiceableLine = { mrpId: string; warna: string; lengan: Lengan; usia?: Usia; uninvoicedQty: number };

export function invoiceableMrpIds(vendorProduksi: string, kolis: DeliveryKoli[], invoices: VendorInvoice[]): InvoiceableLine[] {
  const delivered = deliveredQtyByMrp(vendorProduksi, kolis);
  const invoiced = invoicedQtyByMrp(vendorProduksi, invoices);
  const out: InvoiceableLine[] = [];
  for (const row of delivered) {
    const key = invoiceLineKey(row.mrpId, row.warna, row.lengan, row.usia);
    const uninvoicedQty = row.qty - (invoiced.get(key) ?? 0);
    if (uninvoicedQty > 0) out.push({ mrpId: row.mrpId, warna: row.warna, lengan: row.lengan, usia: row.usia, uninvoicedQty });
  }
  return out;
}

// ===== Invoice Maklon basis PLANNED (bukan delivered) — hasil konsultasi tim produksi =====
// Invoice sekarang diajukan untuk SELURUH qty planned (PO), bukan cuma yang sudah delivery,
// begitu delivery PERTAMA sudah mulai. Retensi sudah dihapus dari alur (keputusan bisnis
// terbaru) — begitu Procurement approve invoice, Finance tinggal bayar lunas sekaligus, lihat
// lib/mrp/store.ts `payVendorInvoice`.

/** True kalau minimal 1 koli untuk mrpId+vendor ini sudah delivered — syarat invoice mulai
 *  boleh diajukan (bukan langsung begitu PO approved). */
export function hasDeliveryStarted(mrpId: string, vendorProduksi: string, deliveryKolis: DeliveryKoli[]): boolean {
  return deliveryKolis.some((k) => k.mrpId === mrpId && k.vendorProduksi === vendorProduksi && k.deliveredAt);
}

/** Basis qty invoice yang baru: qty PLANNED dari aduanRows (sumber yang sama dipakai
 *  sendPoToFinance saat PO pertama dibuat — otomatis reflect qty TERKINI kalau ada pembatalan
 *  lewat closePoWithReason, karena qty planned MaklonPO sendiri sudah dikurangi di sana),
 *  DIGEMBOK per-MRP oleh hasDeliveryStarted (MRP yang belum ada delivery sama sekali tidak
 *  muncul). Bentuk output sama seperti deliveredQtyByMrp supaya dipakai pola yang sama di
 *  invoiceableMrpIdsFullQty. */
export function plannedQtyByMrp(vendorProduksi: string, mrpDetails: MrpDetail[], deliveryKolis: DeliveryKoli[]): DeliveredQtyRow[] {
  const map = new Map<string, DeliveredQtyRow>();
  for (const detail of mrpDetails) {
    const rows = detail.aduanRows.filter((a) => a.vendor === vendorProduksi);
    if (rows.length === 0 || !hasDeliveryStarted(detail.mrp.id, vendorProduksi, deliveryKolis)) continue;
    for (const a of rows) {
      const key = invoiceLineKey(detail.mrp.id, a.warna, a.lengan, undefined);
      const cur = map.get(key) ?? { mrpId: detail.mrp.id, warna: a.warna, lengan: a.lengan, usia: undefined, qty: 0 };
      cur.qty += a.qty;
      map.set(key, cur);
    }
  }
  return Array.from(map.values());
}

/** Sama seperti invoiceableMrpIds tapi basis PLANNED, bukan delivered — dipakai
 *  InvoiceVendorPanel menggantikan invoiceableMrpIds. "Sudah diinvoice" dihitung usia-agnostic
 *  (gabung semua usia jadi satu, TIDAK exact-match ke invoicedQtyByMrp) supaya invoice LAMA yang
 *  kebetulan punya usia ter-tag (dari basis delivered sebelum perubahan ini) tetap kehitung
 *  dengan benar, tidak dianggap "belum diinvoice" lagi gara-gara key usia beda. */
export function invoiceableMrpIdsFullQty(
  vendorProduksi: string,
  mrpDetails: MrpDetail[],
  deliveryKolis: DeliveryKoli[],
  invoices: VendorInvoice[]
): InvoiceableLine[] {
  const planned = plannedQtyByMrp(vendorProduksi, mrpDetails, deliveryKolis);
  const invoicedByKey = new Map<string, number>();
  for (const inv of invoices) {
    if (inv.vendorProduksi !== vendorProduksi || inv.status === "REVISION") continue;
    for (const line of inv.lines) {
      const key = line.mrpId + "|" + line.warna + "|" + line.lengan;
      invoicedByKey.set(key, (invoicedByKey.get(key) ?? 0) + line.qty);
    }
  }
  const out: InvoiceableLine[] = [];
  for (const row of planned) {
    const key = row.mrpId + "|" + row.warna + "|" + row.lengan;
    const uninvoicedQty = row.qty - (invoicedByKey.get(key) ?? 0);
    if (uninvoicedQty > 0) out.push({ mrpId: row.mrpId, warna: row.warna, lengan: row.lengan, usia: undefined, uninvoicedQty });
  }
  return out;
}

/** True kalau SEMUA baris invoice ini sudah delivery penuh (qty delivered >= qty diinvoice per
 *  mrpId+warna+lengan) — MURNI indikator informasi di halaman Payment Maklon sekarang (retensi
 *  sudah dihapus dari alur, jadi ini tidak lagi menggembok pembayaran apa pun, lihat
 *  payVendorInvoice di lib/mrp/store.ts). Delivered dihitung usia-agnostic (gabung semua usia)
 *  dengan alasan sama seperti invoiceableMrpIdsFullQty. */
export function vendorInvoiceFullyDelivered(invoice: VendorInvoice, deliveryKolis: DeliveryKoli[]): boolean {
  const delivered = deliveredQtyByMrp(invoice.vendorProduksi, deliveryKolis);
  const deliveredByKey = new Map<string, number>();
  for (const r of delivered) {
    const key = r.mrpId + "|" + r.warna + "|" + r.lengan;
    deliveredByKey.set(key, (deliveredByKey.get(key) ?? 0) + r.qty);
  }
  return invoice.lines.every((l) => (deliveredByKey.get(l.mrpId + "|" + l.warna + "|" + l.lengan) ?? 0) >= l.qty);
}

export function mrpMetaFor(mrpId: string, mrpDetails: MrpDetail[], staticMrps: Mrp[]): Mrp | undefined {
  return mrpDetails.find((d) => d.mrp.id === mrpId)?.mrp ?? staticMrps.find((m) => m.id === mrpId);
}

// ===== Dashboard end-to-end progress (MRP -> vendor -> warna) =====

export type MrpProgressStage = {
  po: number;
  invoice: number;
  paidMaterial: number;
  rcvMaterial: number;
  cutting: number;
  fg: number;
  delivery: number;
};

const PAID_OR_LATER: RawMaterialInvoice["status"][] = ["PAID", "DELIVERY", "RECEIVING", "WAITING_PRODUCTION", "PRODUCTION_DONE"];

function emptyProgressStage(): MrpProgressStage {
  return { po: 0, invoice: 0, paidMaterial: 0, rcvMaterial: 0, cutting: 0, fg: 0, delivery: 0 };
}

function sumProgressStages(rows: MrpProgressStage[]): MrpProgressStage {
  return rows.reduce(
    (acc, r) => ({
      po: acc.po + r.po,
      invoice: acc.invoice + r.invoice,
      paidMaterial: acc.paidMaterial + r.paidMaterial,
      rcvMaterial: acc.rcvMaterial + r.rcvMaterial,
      cutting: acc.cutting + r.cutting,
      fg: acc.fg + r.fg,
      delivery: acc.delivery + r.delivery,
    }),
    emptyProgressStage()
  );
}

export type MrpProgressWarnaRow = MrpProgressStage & { warna: string; lengan: Lengan };
export type MrpProgressVendorRow = MrpProgressStage & { vendorProduksi: string; warnaRows: MrpProgressWarnaRow[] };
export type MrpProgressRow = MrpProgressStage & { mrpId: string; mrpQty: number; vendorRows: MrpProgressVendorRow[] };

export function mrpProgressRows(
  mrpDetails: MrpDetail[],
  staticMrps: Mrp[],
  materialPOs: MaterialPO[],
  maklonPOs: MaklonPO[],
  invoices: RawMaterialInvoice[],
  productionBatches: ProductionBatch[],
  productionResults: ProductionResult[],
  deliveryKolis: DeliveryKoli[]
): MrpProgressRow[] {
  const mrpIds = Array.from(new Set([...mrpDetails.map((d) => d.mrp.id), ...maklonPOs.map((p) => p.mrpId)]));

  // [ppic-cepat 2026-12-10] Data dikelompokkan SEKALI per MRP x vendor (x warna x lengan) -- dulu tiap baris warna menyaring ulang SELURUH PO, invoice,
  // roll, hasil produksi, dan koli. Urutan di tiap kelompok = urutan array asal, jadi angka (termasuk urutan penjumlahan) sama persis.
  const sep = "\u0000";
  const group = <T,>(list: T[], key: (x: T) => string) => {
    const m = new Map<string, T[]>();
    for (const x of list) {
      const k = key(x);
      const arr = m.get(k);
      if (arr) arr.push(x);
      else m.set(k, [x]);
    }
    return m;
  };
  const maklonByMrp = group(maklonPOs, (p) => p.mrpId);
  const matPoByMrpVendor = group(materialPOs, (p) => p.mrpId + sep + p.vendorProduksi);
  const invByMrpVendor = group(invoices, (i) => i.mrpId + sep + i.destinationVendor);
  const batchByColor = group(productionBatches, (b) => b.mrpId + sep + b.vendorProduksi + sep + b.warna + sep + b.lengan);
  const resultsByGroup = group(productionResults, (r) => r.groupKey);
  const koliByMrpVendor = group(deliveryKolis, (k) => k.mrpId + sep + k.vendorProduksi);

  return mrpIds.map((mrpId) => {
    const mrp = mrpMetaFor(mrpId, mrpDetails, staticMrps);
    const detail = mrpDetailFor(mrpId, mrpDetails);
    const vendors = Array.from(new Set((maklonByMrp.get(mrpId) ?? []).map((p) => p.vendorProduksi)));

    const vendorRows: MrpProgressVendorRow[] = vendors.map((vendorProduksi) => {
      const aduanRowsForVendor = (detail?.aduanRows ?? []).filter((a) => a.vendor === vendorProduksi);
      const warnaKeys = Array.from(new Set(aduanRowsForVendor.map((a) => a.warna + "|" + a.lengan)));

      const warnaRows: MrpProgressWarnaRow[] = warnaKeys.map((key) => {
        const [warna, lengan] = key.split("|") as [string, Lengan];
        const po = aduanRowsForVendor.filter((a) => a.warna === warna && a.lengan === lengan).reduce((s, a) => s + a.qty, 0);

        const matPOsForColor = (matPoByMrpVendor.get(mrpId + sep + vendorProduksi) ?? []).filter((p) => p.colorBreakdown.some((c) => c.warna === warna && c.lengan === lengan));
        const invoiceRoll = matPOsForColor.reduce((s, p) => s + (p.invoicedByColor[key] ?? 0), 0);

        const invoicesForMrpVendor = invByMrpVendor.get(mrpId + sep + vendorProduksi) ?? [];
        const paidMaterial = invoicesForMrpVendor
          .filter((i) => PAID_OR_LATER.includes(i.status) && !invoiceAwaitingPayment(i))
          .reduce((s, i) => s + i.colorEntries.filter((c) => c.warna === warna && c.lengan === lengan).reduce((a, c) => a + c.rolls.length, 0), 0);

        // Fungsi yang sama, hanya diberi invoice MRP x vendor ini (fungsi itu sendiri menyaring MRP x vendor yang sama).
        const rcvMaterial = receivedRollCountForColor(mrpId, vendorProduksi, warna, lengan, invoicesForMrpVendor);

        const cutting = (batchByColor.get(mrpId + sep + vendorProduksi + sep + warna + sep + lengan) ?? []).reduce((s, b) => s + b.qtyRoll, 0);

        const groupKey = mrpId + "|" + warna + "|" + lengan;
        const fg = Object.values(cumulativeSizeQtyForGroup(groupKey, "FG", resultsByGroup.get(groupKey) ?? [])).reduce((a, b) => a + b, 0);

        const delivery = (koliByMrpVendor.get(mrpId + sep + vendorProduksi) ?? [])
          .filter((k) => k.deliveredAt)
          .flatMap((k) => k.items)
          .filter((it) => it.warna === warna && it.lengan === lengan && (it.kind ?? "FG") === "FG")
          .reduce((s, it) => s + it.qty, 0);

        return { warna, lengan, po, invoice: invoiceRoll, paidMaterial, rcvMaterial, cutting, fg, delivery };
      });

      const vendorTotal = sumProgressStages(warnaRows);
      const maklonPo = (maklonByMrp.get(mrpId) ?? []).find((p) => p.vendorProduksi === vendorProduksi);
      return { vendorProduksi, warnaRows, ...vendorTotal, po: maklonPo?.qty ?? vendorTotal.po };
    });

    const mrpTotal = sumProgressStages(vendorRows);
    return { mrpId, mrpQty: mrp?.qty ?? mrpTotal.po, vendorRows, ...mrpTotal };
  });
}

export function invoiceCategoryLabel(mrp: Mrp | undefined, usia?: Usia): string {
  if (!mrp) return "—";
  if (usia !== "KIDS") return mrp.kategori;
  const rest = mrp.kategori.split(" ").slice(1).join(" ");
  return rest ? `KIDS ${rest}` : `KIDS ${mrp.kategori}`;
}

export function adjustmentKindLabel(kind: VendorInvoiceAdjustmentKind): string {
  return kind === "DENDA" ? "Denda" : kind === "REWARD" ? "Reward" : kind === "TEMUAN_REJECT" ? "Temuan Reject" : "Tidak ada sanksi";
}
export function adjustmentKindClass(kind: VendorInvoiceAdjustmentKind): string {
  return kind === "REWARD" ? "text-success-fg" : kind === "TIDAK_ADA" ? "text-text-muted" : "text-danger-fg";
}
/** Nominal bertanda untuk tampilan: potongan (Denda, Temuan Reject) minus, Reward plus; tanpa nominal = "—". */
export function adjustmentAmountText(a: { kind: VendorInvoiceAdjustmentKind; amount: number }): string {
  if (a.kind === "TIDAK_ADA" || !a.amount) return "—";
  return (a.kind === "REWARD" ? "+" : "−") + formatRupiah(a.amount);
}

export function vendorInvoiceAdjustmentTotal(inv: VendorInvoice, kind: "DENDA" | "REWARD" | "TEMUAN_REJECT"): number {
  return (inv.adjustments ?? []).filter((a) => a.kind === kind).reduce((s, a) => s + a.amount, 0);
}

/** Selisih tagihan karena denda / temuan reject (mengurangi) dan reward (menambah). */
export function vendorInvoiceNetAdjustment(inv: VendorInvoice): number {
  return vendorInvoiceAdjustmentTotal(inv, "REWARD") - vendorInvoiceAdjustmentTotal(inv, "DENDA") - vendorInvoiceAdjustmentTotal(inv, "TEMUAN_REJECT");
}

export function vendorInvoiceFinalAmount(inv: VendorInvoice): number {
  return inv.netTagihan + vendorInvoiceNetAdjustment(inv);
}

export function vendorInvoiceTotalPaid(inv: VendorInvoice): number {
  return inv.totalTagihan + vendorInvoiceNetAdjustment(inv);
}

/** Kategori produk untuk tampilan pembayaran historis (Finance > Payment Maklon > Riwayat > Per Kategori Produk): tipe harga maklon
 *  (`maklonTipeForWarna`) tanpa lengan -- "PDK"/"PJG" = Reguler, "* KIDS" = Kids, "* RIB" = Rib, "TUNIK" = Tunik, "Wangky *" = Wangky. */
export function kategoriProdukLabel(tipe: string): string {
  const t = tipe.toUpperCase();
  if (/WANGK/.test(t)) return "Wangky";
  if (/TUNIK/.test(t)) return "Tunik";
  if (/RIB/.test(t)) return "Rib";
  if (/KID/.test(t)) return "Kids";
  return "Reguler";
}
const KATEGORI_PRODUK_ORDER = ["Reguler", "Kids", "Rib", "Tunik", "Wangky"];

/** Segmen produk (owner 2026-11-20): Dewasa, Kids, atau Tunik, untuk filter dan urut di Laporan HPP, Tracking Item, Material Tracking.
 *  Sumber: kategori grup warna x lengan di MRP (KIDS 24S, TUNIK 24S, COMBED 24S, PANJANG + RIB, WANGKI MYNO, ...); kategori kosong memakai
 *  akhiran nama warna ("... KID", "... TUNIK"). Usia item koli (rework / sisa kain) menang: KIDS = Kids, DEWASA dari grup Kids = Dewasa.
 *  Rib dan Wangki dihitung Dewasa. */
export type SegmenProduk = "Dewasa" | "Kids" | "Tunik";
export const SEGMEN_PRODUK: SegmenProduk[] = ["Dewasa", "Kids", "Tunik"];
export function segmenProdukOf(kategori: string | undefined, warna: string, usia?: Usia): SegmenProduk {
  const k = (kategori ?? "").toUpperCase();
  if (usia === "KIDS") return "Kids";
  if (usia !== "DEWASA" && (/KID/.test(k) || /\sKIDS?$/i.test(warna.trim()))) return "Kids";
  if (/TUNIK/.test(k) || /\sTUNIK$/i.test(warna.trim())) return "Tunik";
  return "Dewasa";
}
/** Pencari segmen per MRP x warna x lengan (kategori grup, cadangan kategori MRP), diindeks sekali per daftar MRP. */
export function segmenProdukLookup(mrpDetails: MrpDetail[]): (mrpId: string, warna: string, lengan: Lengan, usia?: Usia) => SegmenProduk {
  const kat = new Map<string, string>();
  for (const d of mrpDetails) for (const g of d.lenganGroups) kat.set(`${d.mrp.id}|${g.warna}|${g.lengan}`, g.kategori || d.mrp.kategori || "");
  return (mrpId, warna, lengan, usia) => segmenProdukOf(kat.get(`${mrpId}|${warna}|${lengan}`), warna, usia);
}

export type InvoiceKategoriRow = {
  kategori: string;
  qtyPendek: number;
  qtyPanjang: number;
  qty: number;
  amount: number;
  invoiceIds: string[];
  /** Harga maklon per pcs yang tersimpan di baris invoice (`ratePerPc`), per lengan; satu entri per kombinasi lengan + harga dengan qty-nya. */
  rates: { lengan: Lengan; rate: number; qty: number }[];
};
export type InvoiceKategoriBreakdown = {
  rows: InvoiceKategoriRow[];
  qty: number;
  /** Jumlah nilai baris invoice (qty x harga maklon) di MRP ini. */
  subtotal: number;
  /** Denda/reward tingkat invoice (reward - denda), diprorata menurut nilai baris MRP ini bila invoice menyentuh beberapa MRP. */
  adjustment: number;
  /** subtotal + adjustment = nilai yang dibayar untuk MRP ini. */
  total: number;
  invoiceCount: number;
};

/** Pembayaran invoice vendor per KATEGORI PRODUK untuk satu MRP (owner 2026-11-14): baris invoice yang MRP-nya sama dikelompokkan menurut
 *  kategori produknya, jadi tagihan campur (reguler + tunik / rib) tetap terbaca per kategori. Pemanggil menyaring invoice (mis. PAID satu vendor). */
export function invoiceKategoriBreakdown(invoices: VendorInvoice[], mrpId: string, mrpDetails: MrpDetail[]): InvoiceKategoriBreakdown {
  const byKat = new Map<string, InvoiceKategoriRow>();
  const invoiceIds = new Set<string>();
  let adjustment = 0;
  for (const inv of invoices) {
    const mine = inv.lines.filter((l) => l.mrpId === mrpId);
    if (mine.length === 0) continue;
    invoiceIds.add(inv.id);
    for (const l of mine) {
      const kategori = kategoriProdukLabel(maklonTipeForWarna(l.mrpId, l.warna, l.lengan, mrpDetails, l.usia));
      const row = byKat.get(kategori) ?? { kategori, qtyPendek: 0, qtyPanjang: 0, qty: 0, amount: 0, invoiceIds: [], rates: [] };
      if (l.lengan === "PENDEK") row.qtyPendek += l.qty;
      else row.qtyPanjang += l.qty;
      row.qty += l.qty;
      row.amount += l.amount;
      const sameRate = row.rates.find((r) => r.lengan === l.lengan && r.rate === l.ratePerPc);
      if (sameRate) sameRate.qty += l.qty;
      else row.rates.push({ lengan: l.lengan, rate: l.ratePerPc, qty: l.qty });
      if (!row.invoiceIds.includes(inv.id)) row.invoiceIds.push(inv.id);
      byKat.set(kategori, row);
    }
    // Invoice gabungan: denda / reward milik MRP yang dipilih Procurement, bukan dibagi rata.
    const part = isSplitInvoice(inv) ? vendorInvoicePart(inv, mrpId) : undefined;
    const adj = part ? 0 : vendorInvoiceNetAdjustment(inv);
    if (part) adjustment += part.reward - part.denda - part.temuan;
    if (adj !== 0) {
      const mineAmount = mine.reduce((s, l) => s + l.amount, 0);
      const allAmount = inv.lines.reduce((s, l) => s + l.amount, 0);
      if (allAmount > 0) adjustment += Math.round((adj * mineAmount) / allAmount);
    }
  }
  for (const r of byKat.values()) r.rates.sort((a, b) => (a.lengan === b.lengan ? a.rate - b.rate : a.lengan === "PENDEK" ? -1 : 1));
  const rows = Array.from(byKat.values()).sort((a, b) => {
    const ia = KATEGORI_PRODUK_ORDER.indexOf(a.kategori);
    const ib = KATEGORI_PRODUK_ORDER.indexOf(b.kategori);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.kategori.localeCompare(b.kategori);
  });
  const subtotal = rows.reduce((s, r) => s + r.amount, 0);
  return { rows, qty: rows.reduce((s, r) => s + r.qty, 0), subtotal, adjustment, total: subtotal + adjustment, invoiceCount: invoiceIds.size };
}

/** Retensi sudah dihapus dari alur — pembayaran sekarang cuma 1 tahap (lunas penuh sekaligus),
 *  jadi status-nya biner saja: sudah dibayar atau belum. */
export function vendorInvoicePaymentStatus(inv: VendorInvoice): { label: string; tone: "neutral" | "warning" | "success" | "info" } {
  if (inv.status === "PAID") return { label: "Lunas", tone: "success" };
  // Invoice gabungan beberapa MRP dibayar per MRP (migration 0096).
  const parts = vendorInvoiceParts(inv);
  const paid = parts.filter((p) => p.paid).length;
  if (paid > 0) return { label: `Dibayar sebagian (${paid}/${parts.length})`, tone: "info" };
  return { label: "Belum dibayar", tone: "warning" };
}

export type ProductionYieldRow = {
  warna: string;
  lengan: Lengan;
  size?: string;
  target: number;
  cutting: number;
  finishGood: number;
  reject: number;
  rework: number;
  yieldPct: number;
};

/** Total reject GRUP INI yang sudah dirework jadi baju -- dihitung dari sisi ASAL (deduksi
 *  reject-nya, lewat reworkedAwayBySize), BUKAN dari sisi hasil FG-nya. Ini penting karena rework
 *  boleh lintas lengan (reject PANJANG -> baju PENDEK, lihat reworkRejectSizeAction) sehingga FG
 *  hasil rework itu tercatat dengan groupKey TUJUAN yang beda dari groupKey grup ini -- kalau
 *  dihitung dari sisi FG (groupKey tujuan) maka rework lintas-lengan salah dianggap 0 padahal
 *  reject-nya sudah berkurang. Dipakai juga sebagai pengaman `undoFgConfirmAction` (menolak buka
 *  kunci kalau reject grup ini sudah dirework), jadi harus benar-benar mencerminkan sisi asal. */
export function reworkQtyForGroup(groupKey: string, results: ProductionResult[]): number {
  return Object.values(reworkedAwayBySize(groupKey, results)).reduce((a, b) => a + b, 0);
}

/** Total reject yang dibuang jadi sisa/waste (majun, kain perca) — TIDAK bisa dirework jadi baju,
 *  beda dari reworkQtyForGroup. Dijumlah langsung dari entri kind "WASTE" (positif), bukan dari
 *  deduksi REJECT-nya (itu negatif, cuma buat ngurangi "sisa reject" — lihat wastedAwayBySize). */
export function wasteQtyForGroup(groupKey: string, results: ProductionResult[]): number {
  return results
    .filter((r) => r.groupKey === groupKey && r.kind === "WASTE")
    .reduce((sum, r) => sum + Object.values(r.sizeQty).reduce((a, b) => a + b, 0), 0);
}

/** Revisi 2026-09-20 (alur "Selesai per gelombang", owner): reject KOTOR yang SEHARUSNYA tercatat untuk 1 warna/lengan =
 *  selisih hasil cutting vs Finish Good dari roll yang sudah DITUTUP saja (roll yang masih terbuka/belum dicutting belum
 *  final, jadi belum dihitung), dikurangi FG hasil rework yang masuk ke grup ini. Dipakai server (recomputeAutoRejectForGroup)
 *  DAN client (deteksi reject belum tersinkron) supaya angkanya SATU sumber. */
export function expectedRejectGrossForGroup(
  mrpId: string,
  warna: string,
  lengan: Lengan,
  batches: ProductionBatch[],
  results: ProductionResult[]
): Record<string, number> {
  const groupKey = mrpId + "|" + warna + "|" + lengan;
  const target: Record<string, number> = {};
  const fg: Record<string, number> = {};
  for (const b of batches) {
    if (b.mrpId !== mrpId || b.warna !== warna || b.lengan !== lengan || !b.cuttingAt || !b.closedAt) continue;
    for (const [size, qty] of Object.entries(b.sizeQty ?? {})) target[size] = (target[size] ?? 0) + qty;
    for (const [size, qty] of Object.entries(b.fgSizeQty ?? {})) fg[size] = (fg[size] ?? 0) + qty;
  }
  // Hasil tambahan dari sisa kain (migration 0084) roll yang SUDAH ditutup: hasil cutting-nya jadi target, Finish Good-nya (fgQty) jadi FG,
  // jadi selisihnya ikut menjadi reject grup warna·lengan tujuannya -- sama seperti size biasa.
  for (const b of batches) {
    if (b.mrpId !== mrpId || b.warna !== warna || !b.cuttingAt || !b.closedAt) continue;
    for (const x of b.extraResults ?? []) {
      if (x.lengan !== lengan) continue;
      target[x.size] = (target[x.size] ?? 0) + x.qty;
      fg[x.size] = (fg[x.size] ?? 0) + (x.fgQty ?? 0);
    }
  }
  const rework = reworkBySizeForGroup(groupKey, results);
  const out: Record<string, number> = {};
  for (const size of Object.keys(target)) {
    const shortfall = target[size] - ((fg[size] ?? 0) + (rework[size] ?? 0));
    if (shortfall > 0) out[size] = shortfall;
  }
  return out;
}

export function rejectGrossForGroup(groupKey: string, results: ProductionResult[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of results) {
    if (r.kind !== "REJECT" || r.groupKey !== groupKey || r.note) continue;
    for (const [size, qty] of Object.entries(r.sizeQty)) out[size] = (out[size] ?? 0) + qty;
  }
  return out;
}

/** Per-size: berapa reject yang SUDAH dipindah ke rework (dari `reworkRejectSize`, yang menulis
 *  entri REJECT ber-note dengan sizeQty negatif untuk size ASAL). Dipakai bareng
 *  `rejectGrossForGroup` + `cumulativeSizeQtyForGroup(..., "REJECT", ...)` di tab Reject supaya
 *  "reject tercatat / sudah dirework / sisa reject" kelihatan sekaligus tanpa pindah ke tab
 *  Rework terpisah. */
export function reworkedAwayBySize(groupKey: string, results: ProductionResult[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of results) {
    // Note dicek prefix "Rework" secara eksplisit — sejak ada wasteRejectSizeAction, deduksi
    // REJECT ber-note juga bisa berarti "dibuang ke sisa/waste" (note diawali "Waste"), bukan
    // cuma rework, jadi tidak cukup cek `!r.note` saja lagi (lihat wastedAwayBySize).
    if (r.kind !== "REJECT" || r.groupKey !== groupKey || !r.note?.startsWith("Rework")) continue;
    for (const [size, qty] of Object.entries(r.sizeQty)) {
      if (qty < 0) out[size] = (out[size] ?? 0) + -qty;
    }
  }
  return out;
}

export type ReworkDestination = { toLengan: string; toSize: string; usia?: string; qty: number };

/** Ke size/lengan mana reject tiap size ASAL dirework (owner 2026-11-05: "XL rework 2 tapi tidak tahu jadi size apa dan berapa").
 *  `groupKey` = grup ASAL (mrp|warna|lengan). Dibaca dari baris FG hasil rework di grup tujuan: lengan+size asal ada di teks note
 *  ("Rework dari {lengan} size {size} ({usia})"), size tujuan = kunci `sizeQty`, lengan tujuan = lengan baris itu (lihat reworkRejectSizeAction).
 *  Tujuan yang sama (lengan+size+usia) dijumlahkan. Kembalian: size ASAL -> daftar tujuan. */
export function reworkDestinationsBySize(groupKey: string, results: ProductionResult[]): Record<string, ReworkDestination[]> {
  const [mrpId, warna, lengan] = groupKey.split("|");
  const out: Record<string, ReworkDestination[]> = {};
  for (const r of results) {
    if (r.kind !== "FG" || r.mrpId !== mrpId || r.warna !== warna || !r.note?.startsWith("Rework dari")) continue;
    const m = r.note.match(/^Rework dari (PENDEK|PANJANG) size (\S+)/i);
    if (!m || m[1].toUpperCase() !== lengan) continue;
    const fromSize = m[2];
    for (const [toSize, qty] of Object.entries(r.sizeQty)) {
      if (!(qty > 0)) continue;
      const list = (out[fromSize] ??= []);
      const existing = list.find((d) => d.toLengan === r.lengan && d.toSize === toSize && d.usia === (r.usia ?? undefined));
      if (existing) existing.qty += qty;
      else list.push({ toLengan: r.lengan, toSize, usia: r.usia ?? undefined, qty });
    }
  }
  return out;
}

// Item 19 (feedback batch 2026-09-04): "Buang ke Sisa" dihapus dari UI & flow — `wastedAwayBySize`
// (dulu dipakai kolom "Sisa/Waste" di production-result-panel.tsx/production-final-tab.tsx) sudah
// tidak dipakai lagi, jadi dihapus di sini juga. `wasteQtyForGroup` di atas SENGAJA DIPERTAHANKAN
// — masih dipakai sebagai guard di undoFgConfirmAction (actions.ts) dan baris WASTE lama (legacy)
// tetap mungkin ada di DB. Enum "WASTE" (ProductionResultKind, production_kind_t) juga tetap ada,
// tidak dihapus (lihat catatan di actions.ts wasteRejectSizeAction — action-nya sendiri dihapus,
// tapi nilai enum & data historis dibiarkan apa adanya, tidak ada migration baru untuk ini).

// Item 18.5 (feedback batch 2026-09-04): "target" (rencana PO/MRP) dan "cutting" (hasil cutting
// AKTUAL) sekarang DIPISAH jadi 2 kolom ("Qty PO" vs "Hasil Cutting") di invoice-vendor-panel.tsx
// & invoice-vendor-review-panel.tsx, bukan disamakan seperti dulu — yieldPct dihitung dari cutting
// aktual (fg/cutting), bukan dari target rencana lagi.
export function productionYieldByWarna(mrpId: string, vendorProduksi: string, mrpDetails: MrpDetail[], batches: ProductionBatch[], results: ProductionResult[]): ProductionYieldRow[] {
  batches = onlyVendor(batches, vendorProduksi);
  results = onlyVendor(results, vendorProduksi);
  const groups = cutWarnaLenganGroups(mrpId, vendorProduksi, batches);
  return groups.map((g) => {
    const target = Object.values(targetSizesForGroup(mrpId, g.warna, g.lengan, mrpDetails, batches)).reduce((a, b) => a + b, 0);
    const cutting = Object.values(cuttingSizesForGroup(mrpId, g.warna, g.lengan, mrpDetails, batches)).reduce((a, b) => a + b, 0);
    const groupKey = mrpId + "|" + g.warna + "|" + g.lengan;
    const fg = Object.values(cumulativeSizeQtyForGroup(groupKey, "FG", results)).reduce((a, b) => a + b, 0);
    const reject = Object.values(cumulativeSizeQtyForGroup(groupKey, "REJECT", results)).reduce((a, b) => a + b, 0);
    const rework = reworkQtyForGroup(groupKey, results);
    return { warna: g.warna, lengan: g.lengan, target, cutting, finishGood: fg, reject, rework, yieldPct: cutting > 0 ? (fg / cutting) * 100 : 0 };
  });
}

/** Item 2026-09-12 (user-requested): breakdown progres PER SIZE (bukan cuma total per warna/lengan
 *  seperti productionYieldByWarna) untuk 1 vendor di 1 MRP -- dan, beda dari productionYieldByWarna,
 *  daftar warna/lengan/size-nya bersumber dari RENCANA (Aduan Pola milik vendor ini), BUKAN dari
 *  batch cutting yang sudah ada. Alasannya: productionYieldByWarna (lewat cutWarnaLenganGroups)
 *  cuma menampilkan grup yang SUDAH punya minimal 1 batch ber-cuttingAt -- sebelum vendor mulai
 *  cutting sama sekali, tabelnya kosong total, padahal user ingin lihat target dari awal (progress
 *  0/0 -> naik seiring cutting/FG diinput), bukan menunggu sampai ada aktivitas dulu baru muncul.
 *
 *  Cutting/FG/Reject/Rework tetap dihitung dari fungsi actual yang sama (cuttingSizesForGroup/
 *  cumulativeSizeQtyForGroup/reworkBySizeForGroup) -- fungsi-fungsi itu sendiri sudah aman dipanggil
 *  untuk grup yang belum punya batch/result sama sekali (return {} kosong, bukan error), jadi tidak
 *  perlu logika baru untuk sisi actual-nya. */
export type VendorItemSizeProgress = {
  warna: string;
  lengan: Lengan;
  size: string;
  target: number;
  cutting: number;
  finishGood: number;
  reject: number;
  rework: number;
};

/** `opts.semuaHasil` (owner 2026-12-14, Monitoring Produksi): (1) cutting ikut menghitung hasil tambahan dari sisa kain (`extraResults`) di grup warna·lengan
 *  tujuannya; (2) warna·lengan di luar rencana yang punya cutting / FG / reject (hasil sisa kain atau rework ke lengan lain) ikut ditampilkan. Tidak diisi =
 *  perilaku lama (halaman Monitoring Reject). */
export function vendorItemSizeProgress(mrpId: string, vendorProduksi: string, mrpDetails: MrpDetail[], batches: ProductionBatch[], results: ProductionResult[], opts?: { semuaHasil?: boolean }): VendorItemSizeProgress[] {
  batches = onlyVendor(batches, vendorProduksi);
  results = onlyVendor(results, vendorProduksi);
  const detail = mrpDetailFor(mrpId, mrpDetails);
  if (!detail) return [];

  // Target per warna+lengan+size dari rencana Aduan Pola vendor ini -- 1 warna+lengan bisa
  // punya beberapa baris Aduan Pola (kode aduan berbeda), size yang sama di baris berbeda
  // dijumlahkan (sama seperti aduanRow.sizes ditotal di targetSizesForGroup).
  const targetMap = new Map<string, { warna: string; lengan: Lengan; size: string; target: number }>();
  for (const a of detail.aduanRows) {
    if (a.vendor !== vendorProduksi) continue;
    for (const s of a.sizes) {
      const key = a.warna + "|" + a.lengan + "|" + s.size;
      const cur = targetMap.get(key);
      if (cur) cur.target += s.qty;
      else targetMap.set(key, { warna: a.warna, lengan: a.lengan, size: s.size, target: s.qty });
    }
  }

  // Hasil cutting dari sisa kain per grup tujuan ("warna|lengan" -> size -> qty).
  const sisaKain = new Map<string, Record<string, number>>();
  const keys = new Set(Array.from(targetMap.values()).map((v) => v.warna + "|" + v.lengan));
  if (opts?.semuaHasil) {
    for (const b of batches) {
      if (b.mrpId !== mrpId || !b.cuttingAt) continue;
      if (b.sizeQty && Object.values(b.sizeQty).some((q) => q > 0)) keys.add(b.warna + "|" + b.lengan);
      for (const x of b.extraResults ?? []) {
        if (!(x.qty > 0)) continue;
        const key = b.warna + "|" + x.lengan;
        const bySize = sisaKain.get(key) ?? {};
        bySize[x.size] = (bySize[x.size] ?? 0) + x.qty;
        sisaKain.set(key, bySize);
        keys.add(key);
      }
    }
    for (const r of results) {
      const [mrp, warna, lengan] = r.groupKey.split("|");
      if (mrp === mrpId) keys.add(warna + "|" + lengan);
    }
  }
  const groupKeys = Array.from(keys);
  const rows: VendorItemSizeProgress[] = [];
  for (const gk of groupKeys) {
    const sepIdx = gk.indexOf("|");
    const warna = gk.slice(0, sepIdx);
    const lengan = gk.slice(sepIdx + 1) as Lengan;
    const cuttingBySize = cuttingSizesForGroup(mrpId, warna, lengan, mrpDetails, batches);
    for (const [size, qty] of Object.entries(sisaKain.get(gk) ?? {})) cuttingBySize[size] = (cuttingBySize[size] ?? 0) + qty;
    const groupKey = mrpId + "|" + warna + "|" + lengan;
    const fgBySize = cumulativeSizeQtyForGroup(groupKey, "FG", results);
    const rejectBySize = cumulativeSizeQtyForGroup(groupKey, "REJECT", results);
    const reworkSizeMap = reworkBySizeForGroup(groupKey, results);
    for (const t of targetMap.values()) {
      if (t.warna !== warna || t.lengan !== lengan) continue;
      rows.push({
        warna,
        lengan,
        size: t.size,
        target: t.target,
        cutting: cuttingBySize[t.size] ?? 0,
        finishGood: fgBySize[t.size] ?? 0,
        reject: rejectBySize[t.size] ?? 0,
        rework: reworkSizeMap[t.size] ?? 0,
      });
    }
    // Size yang punya hasil cutting/FG/reject/rework TAPI tidak ada di rencana (mis. hasil alih size sisa kain,
    // 2026-10-04) tetap diberi baris (target 0) supaya qty-nya tidak hilang dari monitoring.
    const known = new Set(rows.filter((r) => r.warna === warna && r.lengan === lengan).map((r) => r.size));
    const extraSizes = new Set([...Object.keys(cuttingBySize), ...Object.keys(fgBySize), ...Object.keys(rejectBySize), ...Object.keys(reworkSizeMap)]);
    for (const size of extraSizes) {
      if (known.has(size)) continue;
      const row = { warna, lengan, size, target: 0, cutting: cuttingBySize[size] ?? 0, finishGood: fgBySize[size] ?? 0, reject: rejectBySize[size] ?? 0, rework: reworkSizeMap[size] ?? 0 };
      if (row.cutting + row.finishGood + row.reject + row.rework > 0) rows.push(row);
    }
  }
  return rows.sort((a, b) => a.warna.localeCompare(b.warna) || a.lengan.localeCompare(b.lengan) || a.size.localeCompare(b.size));
}

/** Teks ringkas alih size sisa kain 1 roll, mis. "1 pcs L → S" (kosong kalau tidak ada) -- dipakai tab Cutting & Finish Good vendor. */
export function sizeShiftLabel(batch: ProductionBatch): string {
  return (batch.sizeShifts ?? []).map((sh) => `${sh.qty} pcs ${sh.from} → ${sh.to}`).join(" · ");
}

/** Alih size sisa kain per roll (migration 0062) untuk 1 grup warna·lengan -- dipakai Monitoring Produksi
 *  sebagai tempat info "hasil cutting roll ini berubah dari rencana". Bukan rework: tidak ada reject. */
export function sizeShiftsForGroup(mrpId: string, vendorProduksi: string, warna: string, lengan: Lengan, batches: ProductionBatch[]): { codeRoll: string; from: string; to: string; qty: number }[] {
  const out: { codeRoll: string; from: string; to: string; qty: number }[] = [];
  for (const b of batches) {
    if (b.mrpId !== mrpId || b.vendorProduksi !== vendorProduksi || b.warna !== warna || b.lengan !== lengan || !b.cuttingAt) continue;
    for (const sh of b.sizeShifts ?? []) out.push({ codeRoll: b.codeRoll ?? "—", from: sh.from, to: sh.to, qty: sh.qty });
  }
  return out;
}

/** Per size: Finish Good yang berasal dari REWORK (reject dipotong ulang jadi baju size/lengan
 *  lain) untuk 1 grup -- subset dari cumulativeSizeQtyForGroup(groupKey,"FG",...), dibedakan dari
 *  Finish Good "murni" (hasil cutting langsung) lewat isReworkResult (note diawali "Rework
 *  dari..."). Dipakai buat kasih label mana Finish Good asli, mana hasil rework -- lihat juga
 *  fgMurniAndReworkForGroup untuk versi totalnya. */
export function reworkBySizeForGroup(groupKey: string, results: ProductionResult[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of results) {
    if (r.groupKey !== groupKey || r.kind !== "FG" || !isReworkResult(r)) continue;
    for (const [size, qty] of Object.entries(r.sizeQty)) out[size] = (out[size] ?? 0) + qty;
  }
  return out;
}

/** Total Finish Good 1 grup, dipecah "murni" (hasil cutting langsung) vs "dari rework" (reject
 *  yang dipotong ulang jadi baju) -- murni + rework = totalFg dari cumulativeSizeQtyForGroup.
 *  Contoh kasus yang diminta: Finish Good murni 100, lalu 3 reject di-rework jadi baju -> total
 *  Finish Good tampil 103, dengan rincian "100 murni + 3 dari rework". */
/** Finish Good per size untuk satu grup, dipisah asalnya: rework=true -> hanya hasil rework (reject dipotong ulang jadi
 *  baju), rework=false -> Finish Good murni (hasil cutting langsung). Dipakai sub-tab Finish Good vs Finish Good (Rework). */
export function fgSizesByOrigin(groupKey: string, results: ProductionResult[], rework: boolean): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of results) {
    if (r.groupKey !== groupKey || r.kind !== "FG" || isReworkResult(r) !== rework) continue;
    for (const [size, qty] of Object.entries(r.sizeQty)) out[size] = (out[size] ?? 0) + qty;
  }
  return out;
}

export function fgMurniAndReworkForGroup(groupKey: string, results: ProductionResult[]): { murni: number; rework: number } {
  let murni = 0;
  let rework = 0;
  for (const r of results) {
    if (r.groupKey !== groupKey || r.kind !== "FG") continue;
    const qty = Object.values(r.sizeQty).reduce((a, b) => a + b, 0);
    if (isReworkResult(r)) rework += qty;
    else murni += qty;
  }
  return { murni, rework };
}

export function productionYieldBySize(mrpId: string, warna: string, lengan: Lengan, mrpDetails: MrpDetail[], batches: ProductionBatch[], results: ProductionResult[], vendorProduksi?: string): ProductionYieldRow[] {
  if (vendorProduksi !== undefined) {
    batches = onlyVendor(batches, vendorProduksi);
    results = onlyVendor(results, vendorProduksi);
  }
  const target = targetSizesForGroup(mrpId, warna, lengan, mrpDetails, batches);
  const cutting = cuttingSizesForGroup(mrpId, warna, lengan, mrpDetails, batches);
  const groupKey = mrpId + "|" + warna + "|" + lengan;
  const fg = cumulativeSizeQtyForGroup(groupKey, "FG", results);
  const reject = cumulativeSizeQtyForGroup(groupKey, "REJECT", results);
  const rework = reworkBySizeForGroup(groupKey, results);
  const sizes = Array.from(new Set([...Object.keys(target), ...Object.keys(cutting), ...Object.keys(fg), ...Object.keys(reject), ...Object.keys(rework)]));
  return sizes.map((size) => {
    const t = target[size] ?? 0;
    const c = cutting[size] ?? 0;
    const f = fg[size] ?? 0;
    const r = reject[size] ?? 0;
    const rw = rework[size] ?? 0;
    return { warna, lengan, size, target: t, cutting: c, finishGood: f, reject: r, rework: rw, yieldPct: c > 0 ? (f / c) * 100 : 0 };
  });
}

export function vendorInvoiceBadge(status: VendorInvoice["status"]) {
  const map: Record<VendorInvoice["status"], { label: string; tone: "neutral" | "info" | "warning" | "success" | "danger" | "rework" }> = {
    SUBMITTED: { label: "SUBMITTED", tone: "warning" },
    REVISION: { label: "REVISI", tone: "danger" },
    APPROVED: { label: "APPROVED", tone: "info" },
    PAID: { label: "LUNAS", tone: "success" }, // owner 2026-10-24: label diganti dari "PAID"; nilai status di data tetap PAID
  };
  return map[status];
}

// ===== HPP (harga pokok penjualan) per item — dipakai bareng oleh export Lampiran Invoice
// (Procurement > Invoice Vendor) dan halaman Laporan HPP, supaya rumusnya satu sumber saja. =====

const HPP_LENGAN_ABBR: Record<Lengan, string> = { PENDEK: "PDK", PANJANG: "PJG" };

// [finance-cepat 2026-12-10] Indeks/hasil per array (WeakMap) untuk hppRowsForInvoicePerRoll, yang dipanggil untuk SETIAP invoice vendor (Dashboard,
// Laporan HPP) dengan array yang sama -- dulu tiap baris invoice menyisir ulang seluruh invoice bahan, roll, dan hasil produksi. Store selalu mengganti
// array (tidak mengubah isinya di tempat), jadi aman disimpan per identitas array. Urutan elemen di setiap kelompok = urutan asal, jadi hasil
// (termasuk urutan penjumlahan) identik dengan penyisiran lama.
type MaterialCostPool = { rollCount: number; totalNetWeight: number; hargaBahanTotal: number };
const materialCostCache = new WeakMap<RawMaterialInvoice[], Map<string, MaterialCostPool>>();
function materialCostForWarna(warna: string, vendorProduksi: string, rawInvoices: RawMaterialInvoice[]): MaterialCostPool {
  let byKey = materialCostCache.get(rawInvoices);
  if (!byKey) {
    byKey = new Map();
    materialCostCache.set(rawInvoices, byKey);
  }
  const key = vendorProduksi + "\u0000" + warna;
  let hit = byKey.get(key);
  if (!hit) {
    hit = materialCostForWarnaScan(warna, vendorProduksi, rawInvoices);
    byKey.set(key, hit);
  }
  return { ...hit };
}
function materialCostForWarnaScan(warna: string, vendorProduksi: string, rawInvoices: RawMaterialInvoice[]): MaterialCostPool {
  let rollCount = 0;
  let totalNetWeight = 0;
  let hargaBahanTotal = 0;
  for (const rawInv of rawInvoices) {
    if (rawInv.destinationVendor !== vendorProduksi) continue;
    for (const c of rawInv.colorEntries) {
      if (c.warna !== warna) continue;
      rollCount += c.rolls.length;
      // BUG FIX 2026-09-07: `hargaPerRoll` (nama field historis, ColorEntry.hargaPerRoll) ITU
      // SEBENARNYA HARGA PER KG -- lihat label input aslinya ("Harga / kg") di
      // paying-voucher-wizard.tsx, dan cara Payment/PV menghitung subtotal (harga x TOTAL KG,
      // bukan x jumlah roll). Baris ini dulu salah kali jumlah roll (`c.rolls.length`, angka
      // kecil mis. 4-8) alih-alih total kg (`c.rolls` isinya berat gross per roll dalam kg, bisa
      // ~25kg/roll) -- akibatnya hargaBahanTotal (dipakai Laporan HPP & fallback pool HPP per
      // roll) understated sampai puluhan kali lipat. Gross kg (bukan net hasil timbang ulang)
      // dipakai supaya konsisten dengan nilai yang benar-benar ditagih ke supplier (PV/invoice).
      hargaBahanTotal += c.hargaPerRoll * c.rolls.reduce((s, w) => s + w, 0);
      const receipts = rawInv.rollReceipts[c.warna + "|" + c.lengan] ?? [];
      c.rolls.forEach((grossKg, idx) => {
        totalNetWeight += receipts[idx]?.netKg ?? grossKg;
      });
    }
    for (const b of rawInv.addBuys) {
      if (b.warna === warna) hargaBahanTotal += b.totalHarga;
    }
  }
  return { rollCount, totalNetWeight, hargaBahanTotal };
}

/** Cari roll bahan baku ASAL 1 roll produksi (ProductionBatch) lewat pencocokan `codeRoll` ke
 *  `RollReceipt.codeRoll` (diisi Good Receive/Cutting) -- dipakai hppRowsForInvoicePerRoll untuk
 *  mengambil harga & berat ROLL INI SPESIFIK (bisa beda dari roll lain kalau ini roll pengganti
 *  klaim retur, lihat createClaimReplacementInvoiceAction), persis pendekatan "Detail HPP" di
 *  Template Excel Finance -- beda dari materialCostForWarna di atas yang MENGUMPULKAN semua roll
 *  1 warna+lengan jadi satu pool. Return null kalau tidak ketemu (roll belum py codeRoll, atau
 *  data lama sebelum fitur pencocokan ini ada) -- caller fallback ke rata-rata pool
 *  (materialCostForWarna).
 *
 *  `hargaPerKg` (nama field asli di ColorEntry: `hargaPerRoll`, TAPI ITU HARGA PER KG -- lihat
 *  catatan bug fix di materialCostForWarna) dikembalikan APA ADANYA (belum dikali berat) --
 *  caller yang mengalikan dengan `grossKg` roll ini sendiri untuk dapat total biaya roll itu. */
export function findRawMaterialRollForBatch(batch: ProductionBatch, rawInvoices: RawMaterialInvoice[]): { hargaPerKg: number; grossKg: number; netKg: number } | null {
  const hit = rawRollSource(batch, rawInvoices);
  if (!hit) return null;
  const { rawInv, c, idx } = hit;
  const receipts = rawInv.rollReceipts[c.warna + "|" + c.lengan] ?? [];
  const grossKg = c.rolls[idx] ?? 0;
  return { hargaPerKg: c.hargaPerRoll, grossKg, netKg: receipts[idx]?.netKg ?? grossKg };
}

/** [finance-cepat] Asal roll bahan baku sebuah roll produksi: invoice bahan PERTAMA (urutan array) ke vendor yang sama, warna yang sama, yang
 *  penerimaan rollnya mencantumkan `codeRoll` itu, dan indeks PERTAMA di dalamnya -- persis hasil penyisiran lama (loop invoice -> warna ->
 *  `receipts.findIndex`), hanya dibangun sekali per array invoice bahan. */
type RawRollSource = { rawInv: RawMaterialInvoice; c: RawMaterialInvoice["colorEntries"][number]; idx: number };
const rawRollSourceCache = new WeakMap<RawMaterialInvoice[], Map<string, RawRollSource>>();
function rawRollSource(batch: ProductionBatch, rawInvoices: RawMaterialInvoice[]): RawRollSource | null {
  if (!batch.codeRoll) return null;
  let index = rawRollSourceCache.get(rawInvoices);
  if (!index) {
    index = new Map();
    for (const rawInv of rawInvoices) {
      for (const c of rawInv.colorEntries) {
        const receipts = rawInv.rollReceipts[c.warna + "|" + c.lengan] ?? [];
        for (let i = 0; i < receipts.length; i++) {
          const code = receipts[i]?.codeRoll;
          if (!code) continue;
          const key = rawInv.destinationVendor + "\u0000" + c.warna + "\u0000" + code;
          if (!index.has(key)) index.set(key, { rawInv, c, idx: i });
        }
      }
    }
    rawRollSourceCache.set(rawInvoices, index);
  }
  return index.get(batch.vendorProduksi + "\u0000" + batch.warna + "\u0000" + batch.codeRoll) ?? null;
}

/** Porsi biaya SATU roll dari invoice materialnya (template CAL HPP ERP, revisi 2026-11-02):
 *  - body     = harga/kg x berat kotor roll
 *  - diskon   = diskon invoice dibagi per KG kain seluruh invoice (semua warna), dikali berat roll -- hanya mengurangi biaya bahan
 *  - rib      = biaya item tambahan (rib/kerah/manset) warna itu di invoice, dibagi per kg kain warna itu (semua lengan), dikali berat roll
 *  Dihitung dari berat KOTOR (sama dasar dengan nilai yang ditagih supplier). null kalau roll tidak bisa ditelusuri ke invoice material. */
export function rawRollCostShares(
  batch: ProductionBatch,
  rawInvoices: RawMaterialInvoice[]
): { invoiceNo: string; hargaPerKg: number; grossKg: number; body: number; diskonShare: number; ribShare: number; invoiceDiskon: number; invoiceKg: number; warnaRibCost: number; warnaKg: number } | null {
  const hit = rawRollSource(batch, rawInvoices);
  if (!hit) return null;
  const { rawInv, c, idx } = hit;
  const grossKg = c.rolls[idx] ?? 0;
  const sumKg = (rows: typeof rawInv.colorEntries) => rows.reduce((t, e) => t + e.rolls.reduce((a, w) => a + w, 0), 0);
  const fabricKg = sumKg(rawInv.colorEntries);
  const colorKg = sumKg(rawInv.colorEntries.filter((e) => e.warna === batch.warna));
  const ribCost = rawInv.addBuys.filter((a) => a.warna === batch.warna).reduce((t, a) => t + a.totalHarga, 0);
  return {
    invoiceNo: rawInv.noInvoiceVendor?.trim() || rawInv.id,
    hargaPerKg: c.hargaPerRoll,
    grossKg,
    body: c.hargaPerRoll * grossKg,
    diskonShare: fabricKg > 0 ? (rawInv.diskon * grossKg) / fabricKg : 0,
    ribShare: colorKg > 0 ? (ribCost * grossKg) / colorKg : 0,
    // Pembilang dan penyebut porsi di atas, supaya unduhan Excel bisa menuliskannya sebagai rumus yang bisa ditelusuri.
    invoiceDiskon: rawInv.diskon,
    invoiceKg: fabricKg,
    warnaRibCost: ribCost,
    warnaKg: colorKg,
  };
}

export type HppRow = {
  invoiceId: string;
  vendorProduksi: string;
  /** No koli pengiriman asal baris ini -- diisi kalau baris ini bisa ditelusuri ke SATU koli
   *  spesifik (baris roll & baris rework baru, lib/mrp/derive.ts hppRowsForInvoicePerRoll).
   *  Kosong untuk baris pool lama (hppRowsForInvoice) yang menggabungkan >1 koli sekaligus. */
  noKoli?: string;
  /** Item 2026-09-10 (Procurement/Finance: info lampiran ekspedisi sebelum approve/bayar) -- id
   *  DeliveryKoli asal baris ini (BEDA dari `noKoli` yang cuma label bebas yang diketik vendor,
   *  tidak dijamin unik) -- dipakai `invoiceKoliBreakdown` di bawah untuk lookup balik ke
   *  `DeliveryKoli` (ekspedisi/catatan/foto/tanggal kirim) secara PASTI. Sama syarat kosongnya
   *  dengan `noKoli` di atas. */
  koliId?: string;
  mrpId: string;
  mrpLabel: string;
  warna: string;
  lengan: Lengan;
  item: string;
  jenis: string;
  qtyPo: number;
  cutting: number;
  fg: number;
  reject: number;
  rework: number;
  statusLabel: string;
  yieldPct: number;
  maklonRate: number;
  jumlahRoll: number;
  totalBeratBahan: number;
  faktorProduksi: number;
  aktualBeratTerpakai: number;
  persentase: number;
  hargaBahanTotal: number;
  cogsBahan: number;
  cogsBahanPerItem: number;
  pemotonganDenda: number;
  biayaProduksiTotal: number;
  biayaProduksiPerItem: number;
  ongkirPerItem: number;
  totalOngkirRow: number;
  /** Rincian ongkir untuk sheet Detail Roll (ongkir per pcs = ongkirResi x beratKoli / beratResi / pcsKoli). Hanya baris yang bisa ditelusuri ke satu koli. */
  ongkirResi?: number;
  beratResi?: number;
  beratKoli?: number;
  pcsKoli?: number;
  /** Baris dari roll yang MASIH TERBUKA: kain per pcs = biaya roll / FG yang sudah diinput sejauh ini (sisa menggantung dianggap reject
   *  dulu), jadi angkanya bisa turun sampai roll ditutup. Setelah roll ditutup baris ini final. */
  sementara?: boolean;
  hppPerItem: number;
  /** Rincian biaya bahan per pcs (template CAL HPP ERP, 2026-11-02): bahan setelah diskon + rib = cogsBahanPerItem. Hanya baris roll. */
  bahanPerItem?: number;
  diskonPerItem?: number;
  ribPerItem?: number;
  /** Roll asal baris ini (kosong untuk baris rework / pool lama) beserta rinciannya, untuk sheet Detail Roll. */
  rollId?: string;
  rollCode?: string;
  rawInvoiceNo?: string;
  rollGrossKg?: number;
  rollHargaPerKg?: number;
  rollBody?: number;
  rollDiskon?: number;
  rollRib?: number;
  /** Dasar porsi diskon dan rib roll (template CAL HPP ERP): diskon dan total kg kain invoice, biaya rib dan total kg kain warna itu. */
  rollInvDiskon?: number;
  rollInvKg?: number;
  rollWarnaRib?: number;
  rollWarnaKg?: number;
  /** Pembagi biaya roll: roll ditutup = Finish Good aktual; roll terbuka (estimasi) = hasil cutting. */
  divisorQty?: number;
  /** Size ASLI baris ini (variabel yang sudah ada di scope tempat `item`/`jenis` dikonstruksi,
   *  BUKAN hasil parse ulang dari `jenis`) -- dipakai lookup `sellingPriceFor` di bawah. */
  size: string;
  /** Harga jual per item, hasil lookup `sellingPriceFor` ke Master Data seed `itemSellingPrices`
   *  (warna+lengan+size EXACT match) -- `null` kalau tidak ketemu (BUKAN 0, beda makna: 0 berarti
   *  harga jual memang Rp 0 di data sumber). */
  sellingPricePerItem: number | null;
  /** % HPP = hppPerItem / sellingPricePerItem x 100 -- `null` kalau sellingPricePerItem tidak
   *  ketemu atau <= 0 (supaya tidak dibagi nol/negatif). */
  hppPercentage: number | null;
  /** Usia barang (KIDS/DEWASA) kalau diketahui dari item koli (baris rework). Dipakai `segmenProdukOf`. */
  usia?: Usia;
};

/** Ongkir 1 invoice vendor — dihitung OTOMATIS dari koli pengiriman (deliveryKolis) milik
 *  vendor+MRP invoice ini, pakai tarif FLAT per kg dari Master Data "Ekspedisi" (`ekspedisiRates`
 *  via ekspedisiPrice) berdasarkan berat koli AKTUAL. Sebelumnya field ini diisi manual oleh
 *  Finance padahal data berat+ekspedisi-nya sudah ada dari halaman Pengiriman vendor — sekarang
 *  selalu dihitung LIVE dari data terbaru (bukan snapshot yang disimpan), jadi otomatis ikut
 *  berubah kalau delivery-nya berubah (koli baru ditambah, berat direvisi, dst). Koli yang
 *  beratnya belum diisi vendor (beratKoli undefined) dianggap 0 sampai ditimbang. */
export function autoOngkirForInvoice(inv: VendorInvoice, deliveryKolis: DeliveryKoli[], ekspedisiRates: EkspedisiRateRow[]): number {
  const mrpIdsInInvoice = Array.from(new Set(inv.lines.map((l) => l.mrpId)));
  return deliveryKolis
    .filter((k) => k.vendorProduksi === inv.vendorProduksi && mrpIdsInInvoice.includes(k.mrpId))
    // `deliveryKolis` UTUH (bukan hasil filter di atas) diteruskan sebagai basis grup resi --
    // 1 resi/grup BISA mencakup koli dari MRP LAIN yang tidak ikut invoice ini (migration 0026,
    // koliOngkirShare butuh SEMUA anggota grup buat hitung total berat & prorata yang benar).
    .reduce((sum, k) => sum + koliOngkirShare(k, deliveryKolis, ekspedisiRates), 0);
}

/** Harga jual per item, lookup EXACT (case-sensitive, tanpa trim) ke Master Data seed
 *  `itemSellingPrices` (lihat ItemSellingPriceRow di masterData.ts, migration 0035) -- pola
 *  matching sama persis seperti `ekspedisiPrice` di atas. `null` kalau tidak ketemu (BUKAN 0,
 *  supaya kolom "% HPP" di UI tampil "—" alih-alih 0% yang menyesatkan). */
export function sellingPriceFor(warna: string, lengan: Lengan, size: string, rates: ItemSellingPriceRow[]): number | null {
  return sellingPriceInfoFor(warna, lengan, size, rates).price;
}

/** Sama dengan `sellingPriceFor`, ditambah warna acuan kalau harga diambil dari warna dasar (owner 2026-11-27):
 *  warna yang harga jualnya kosong / Rp 0 memakai harga warna dasarnya di jenis (kategori Master SKU) yang sama, lengan dan size yang sama.
 *  Contoh: HITAM MLS 24S PDK L (COMBED 24S) memakai HITAM 24S PDK L (COMBED 24S); HITAM MLS KID 24S (KIDS 24S) memakai HITAM KID 24S.
 *  Warna dasar = warna lain di jenis itu yang semua katanya ada di nama warna ini (yang paling banyak katanya menang). */
export function sellingPriceInfoFor(warna: string, lengan: Lengan, size: string, rates: ItemSellingPriceRow[]): { price: number | null; viaWarna?: string } {
  const index = sellingPriceIndex(rates);
  let skuWarna = warna;
  let price = index.get(warna + "|" + lengan + "|" + size);
  // Nama warna di MRP beda dari Master Data SKU (mis. ELECTRIC LIME 24S vs ELECTRIC LM 24S): pakai Master Data Mapping Warna (owner 2026-11-02).
  if (price === undefined) {
    const alias = pricingWarnaAliases.get(warna);
    if (alias) {
      skuWarna = alias;
      price = index.get(alias + "|" + lengan + "|" + size);
    }
  }
  if (price != null && price > 0) return { price };
  const base = baseSellingPrice(skuWarna, lengan, size, rates) ?? (skuWarna !== warna ? baseSellingPrice(warna, lengan, size, rates) : null);
  if (base) return { price: base.price, viaWarna: base.warna };
  return { price: price ?? null };
}

const BASE_WARNA_KEEP = new Set(["KID", "KIDS", "TUNIK", "RIB", "+"]);
const wordsOf = (w: string) => w.trim().toUpperCase().split(/\s+/).filter(Boolean);

/** Warna dasar dalam satu jenis: semua kata calon ada di nama warna, dan calon lebih pendek. Yang paling banyak katanya menang (urut nama kalau sama). */
export function pickBaseWarna<T extends { warna: string }>(warna: string, candidates: T[]): T | null {
  const own = new Set(wordsOf(warna));
  const ownLen = own.size;
  let best: T | null = null;
  let bestLen = 0;
  for (const c of candidates) {
    const ws = wordsOf(c.warna);
    if (ws.length === 0 || ws.length >= ownLen || !ws.every((x) => own.has(x))) continue;
    // Kata penanda jenis/usia tidak boleh dibuang: barang Kids tidak memakai harga dewasa, Tunik/RIB tidak memakai harga biasa.
    const cs = new Set(ws);
    if ([...own].some((x) => BASE_WARNA_KEEP.has(x) && !cs.has(x))) continue;
    if (ws.length > bestLen || (ws.length === bestLen && best && c.warna < best.warna)) {
      best = c;
      bestLen = ws.length;
    }
  }
  return best;
}

type SellingJenisIndex = { kategoriByWarna: Map<string, string>; byKey: Map<string, { warna: string; price: number }[]>; memo: Map<string, { warna: string; price: number } | null> };
const sellingJenisCache = new WeakMap<ItemSellingPriceRow[], SellingJenisIndex>();
function baseSellingPrice(warna: string, lengan: Lengan, size: string, rates: ItemSellingPriceRow[]): { warna: string; price: number } | null {
  let ix = sellingJenisCache.get(rates);
  if (!ix) {
    ix = { kategoriByWarna: new Map(), byKey: new Map(), memo: new Map() };
    for (const r of rates) {
      const kat = (r.kategori ?? "").trim().toUpperCase();
      if (!ix.kategoriByWarna.has(r.warna)) ix.kategoriByWarna.set(r.warna, kat);
      if (!(r.price > 0)) continue;
      const key = kat + "|" + r.lengan + "|" + r.size;
      const list = ix.byKey.get(key);
      if (list) list.push({ warna: r.warna, price: r.price });
      else ix.byKey.set(key, [{ warna: r.warna, price: r.price }]);
    }
    sellingJenisCache.set(rates, ix);
  }
  const kat = ix.kategoriByWarna.get(warna);
  if (!kat) return null;
  const memoKey = warna + "|" + lengan + "|" + size;
  if (ix.memo.has(memoKey)) return ix.memo.get(memoKey) ?? null;
  const hit = pickBaseWarna(warna, ix.byKey.get(kat + "|" + lengan + "|" + size) ?? []);
  ix.memo.set(memoKey, hit);
  return hit;
}

/** Indeks harga jual per warna|lengan|size (baris pertama menang, sama seperti pencarian linear sebelumnya), dibuat sekali per larik `rates` -- Master Data
 *  SKU berisi ribuan baris dan `sellingPriceFor` dipanggil per baris HPP. */
const sellingPriceIndexCache = new WeakMap<ItemSellingPriceRow[], Map<string, number>>();
function sellingPriceIndex(rates: ItemSellingPriceRow[]): Map<string, number> {
  let index = sellingPriceIndexCache.get(rates);
  if (!index) {
    index = new Map();
    for (const r of rates) {
      const key = r.warna + "|" + r.lengan + "|" + r.size;
      if (!index.has(key)) index.set(key, r.price);
    }
    sellingPriceIndexCache.set(rates, index);
  }
  return index;
}

/** Master Data Mapping Warna (nama warna MRP -> nama warna di Master Data SKU) yang dipakai `sellingPriceFor` sebagai cadangan kedua saat nama persis tidak
 *  ketemu. Disimpan di modul (pola sama toleransi berat) supaya puluhan pemanggil HPP tidak perlu diubah; diisi store setiap snapshot dimuat. */
let pricingWarnaAliases = new Map<string, string>();
export function setWarnaAliasesForPricing(rows: { mrpWarna: string; skuWarna: string }[]): void {
  pricingWarnaAliases = new Map(rows.map((r) => [r.mrpWarna, r.skuWarna]));
}

/** Nama warna di Master Data SKU (Mapping Warna: mis. "FUCHSIA 24S" -> "FANTA 24S"); sama dengan nama MRP kalau tidak ada mapping. Dipakai kolom "Item (MOKA)" di Excel Warehouse
 *  (owner 2026-11-10): nama item MOKA mengikuti nama warna di SKU, bukan nama warna di MRP. */
export function skuWarnaFor(warna: string, usia?: Usia | null): string {
  const isKid = /\sKID$/.test(warna);
  if (!isKid && usia !== "KIDS") return pricingWarnaAliases.get(warna) ?? warna;
  // Varian Kids: mapping eksplisit "{warna} KID" menang; kalau tidak ada, turunkan dari nama dewasa di SKU (hasil mapping warna dasarnya), mis.
  // "BENHUR SPECIAL 24S" (Kids) -> dewasa "BENHUR 24S" -> "BENHUR KID 24S".
  const base = isKid ? warna.slice(0, -4) : warna;
  return pricingWarnaAliases.get(isKid ? warna : `${warna} KID`) ?? kidVariantOf(pricingWarnaAliases.get(base) ?? base);
}

/** Warna MLS yang Mapping Warna-nya mengarah ke warna dasar (HITAM MLS 24S -> "HITAM 24S"): di Moka item-nya berstrip dan TERPISAH dari item reguler warna dasar itu. */
export function isMlsOnBaseWarna(warna: string, usia?: Usia | null): boolean {
  return /\bMLS\b/i.test(warna) && !/\bMLS\b/i.test(skuWarnaFor(warna, usia));
}

/** Nama "Item (MOKA)" unduhan Warehouse (Download PO dan Download Excel): "{warna SKU} PDK|PJG {size}"; MLS memakai ejaan berstrip Moka ("HITAM-24S-PDK L",
 *  "HITAM-KID-24S-PDK XS") supaya tidak jatuh ke item hitam reguler. */
export function mokaItemName(warna: string, usia: Usia | null | undefined, lengan: string, size: string): string {
  const skuWarna = skuWarnaFor(warna, usia);
  const kode = lengan === "PENDEK" ? "PDK" : "PJG";
  return isMlsOnBaseWarna(warna, usia) ? `${skuWarna.replace(/ +/g, "-")}-${kode} ${size}` : `${skuWarna} ${kode} ${size}`;
}

/** Nama varian Kids di Moka dari nama dewasa di SKU: "X 24S" -> "X KID 24S"; "X 30S" -> "X KID" (Kids 30S di Moka tanpa angka benang, kategori KIDS); "X + RIB" -> "X KID + RIB". */
function kidVariantOf(base: string): string {
  // Nama yang sudah memuat KID (mis. "HITAM KID 24S") tidak diberi KID kedua kali.
  if (/\bKID\b/.test(base)) return base;
  const rib = /^(.*\S)\s+\+\s+RIB$/.exec(base);
  if (rib) return `${rib[1]} KID + RIB`;
  const m = /^(.*\S)\s+(\d+S)$/.exec(base);
  if (m) return m[2] === "30S" ? `${m[1]} KID` : `${m[1]} KID ${m[2]}`;
  return `${base} KID`;
}

/** Estimasi pcs yang dihasilkan sebuah PO Material (owner 2026-11-12, antrean Approval PO): untuk tiap warna dan lengan di PO, jumlah roll x pcs per roll dari aduan pola vendor produksi
 *  yang sama (total pcs aduan dibagi total roll aduan warna dan lengan itu). Ini target pcs dari rencana MRP, bukan hasil produksi aktual (PO belum berjalan di produksi). */
export function materialPoColorPcs(po: MaterialPO, aduanRows: AduanPolaRow[]): { warna: string; lengan: Lengan; pcs: number }[] {
  return po.colorBreakdown.map((c) => {
    const rows = aduanRows.filter((a) => a.vendor === po.vendorProduksi && a.warna === c.warna && a.lengan === c.lengan);
    const roll = rows.reduce((sum, a) => sum + a.qtyRoll, 0);
    const pcs = rows.reduce((sum, a) => sum + a.qty, 0);
    return { warna: c.warna, lengan: c.lengan, pcs: roll > 0 ? Math.round((c.rollCount * pcs) / roll) : 0 };
  });
}

export function materialPoPcs(po: MaterialPO, aduanRows: AduanPolaRow[]): number {
  return materialPoColorPcs(po, aduanRows).reduce((sum, x) => sum + x.pcs, 0);
}

/** Kategori item (Master SKU / MOKA, mis. "COMBED 24S", "KIDS 24S") untuk sebuah item koli, dicari lewat Master SKU dengan nama warna ERP (varian Kids diberi akhiran KID) lalu nama warna hasil
 *  Mapping Warna, sama dengan pencarian nama item di unduhan Warehouse. Kosong kalau item tidak ada di Master SKU. */
export function skuKategoriLookup(rows: ItemSellingPriceRow[]): (warna: string, usia: string | undefined, lengan: string, size: string) => string {
  const byKey = new Map<string, string>();
  for (const r of rows) {
    const key = `${r.warna}|${r.lengan}|${r.size}`;
    if (r.kategori && !byKey.has(key)) byKey.set(key, r.kategori);
  }
  return (warna, usia, lengan, size) => {
    const u = usia as Usia | undefined;
    return byKey.get(`${warnaWithUsia(warna, u)}|${lengan}|${size}`) ?? byKey.get(`${skuWarnaFor(warna, u)}|${lengan}|${size}`) ?? "";
  };
}

/** Nama item di Master SKU (`item_name`, mis. "MLS PUTIH 24S PDK L") untuk warna ERP + lengan + size, dicari dengan nama warna ERP lalu nama warna hasil Mapping Warna
 *  (varian Kids lewat akhiran " KID"), sama dengan pencarian nama item di unduhan Warehouse. Kosong kalau item tidak ada di Master SKU (tidak ditebak). Dipakai kolom "Item (SKU)"
 *  di export Tracking Item (owner 2026-11-16). */
export function skuItemNameLookup(rows: ItemSellingPriceRow[]): (warna: string, lengan: string, size: string) => string {
  const byKey = new Map<string, string>();
  for (const r of rows) {
    const key = `${r.warna}|${r.lengan}|${r.size}`;
    if (r.itemName && !byKey.has(key)) byKey.set(key, r.itemName);
  }
  return (warna, lengan, size) => byKey.get(`${warna}|${lengan}|${size}`) ?? byKey.get(`${skuWarnaFor(warna)}|${lengan}|${size}`) ?? "";
}

/** Id roll (ProductionBatch) yang sudah MASUK RESI pengiriman (owner 2026-11-10: hasil cutting roll terkunci saat itu, bukan lagi saat Finish Good diisi): ada item-nya di koli yang
 *  sudah punya grup resi atau tanggal kirim, atau roll itu tercatat lewat koli level-koli lama (sourceBatchIds, dianggap terkirim utuh). Koli yang baru dibuat tanpa resi tidak dihitung. */
export function rollsInResi(kolis: DeliveryKoli[]): Set<string> {
  const out = new Set<string>();
  for (const k of kolis) {
    for (const id of k.sourceBatchIds ?? []) out.add(id);
    if (!k.resiGroupId && !k.deliveredAt) continue;
    for (const it of k.items) if (it.sourceBatchId) out.add(it.sourceBatchId);
  }
  return out;
}

/** Warna sebuah item koli untuk tujuan nama item/SKU: item Kids di ERP memakai nama warna dewasa ("BEIGE 24S") dan dibedakan lewat penanda usia (KIDS), sedangkan
 *  Mapping Warna dan Moka memakai nama varian Kids ("BEIGE 24S KID" -> "BEIGE KID 24S"). Item Kids diberi akhiran " KID" (kalau belum ada); dewasa tidak berubah. */
export function warnaWithUsia(warna: string, usia?: Usia | null): string {
  return usia === "KIDS" && !/\sKID$/.test(warna) ? `${warna} KID` : warna;
}

export function hppRowsForInvoice(
  inv: VendorInvoice,
  ongkirTotal: number,
  mrpDetails: MrpDetail[],
  staticMrps: Mrp[],
  productionBatches: ProductionBatch[],
  productionResults: ProductionResult[],
  productionGroupMeta: ProductionGroupMeta[],
  rawInvoices: RawMaterialInvoice[],
  deliveryKolis: DeliveryKoli[],
  itemSellingPrices: ItemSellingPriceRow[]
): HppRow[] {
  productionBatches = onlyVendor(productionBatches, inv.vendorProduksi);
  productionResults = onlyVendor(productionResults, inv.vendorProduksi);
  productionGroupMeta = onlyVendor(productionGroupMeta, inv.vendorProduksi);
  const mrpIdsInInvoice = Array.from(new Set(inv.lines.map((l) => l.mrpId)));
  const totalPcsInKoli = deliveryKolis
    .filter((k) => k.vendorProduksi === inv.vendorProduksi && mrpIdsInInvoice.includes(k.mrpId))
    .flatMap((k) => k.items.filter(isBillableKoliItem))
    .reduce((s, it) => s + it.qty, 0);

  const netAdjustment = vendorInvoiceNetAdjustment(inv);

  type Draft = {
    mrpId: string;
    mrpLabel: string;
    warna: string;
    lengan: Lengan;
    item: string;
    jenis: string;
    size: string;
    qtyPo: number;
    cutting: number;
    fg: number;
    reject: number;
    rework: number;
    statusLabel: string;
    yieldPct: number;
    maklonRate: number;
    jumlahRoll: number;
    totalBeratBahan: number;
    faktorProduksi: number;
    aktualBeratTerpakai: number;
    hargaBahanTotal: number;
    groupKey: string;
  };

  const drafts: Draft[] = [];
  for (const line of inv.lines) {
    const groupKey = line.mrpId + "|" + line.warna + "|" + line.lengan;
    const bySize = productionYieldBySize(line.mrpId, line.warna, line.lengan, mrpDetails, productionBatches, productionResults, inv.vendorProduksi);
    const meta = productionGroupMetaFor(groupKey, productionGroupMeta);
    const target = targetDoneProduksiForGroup(line.mrpId, inv.vendorProduksi, line.warna, rawInvoices);
    const status = productionStatusFromDates(target, meta?.doneAt);
    const statusLabel = status ? (status.label === "DELAY" ? "Delay" : status.label === "ONTIME" ? "Ontime" : "Lebih Cepat") : "—";
    const jumlahRoll = productionBatches
      .filter((b) => b.mrpId === line.mrpId && b.warna === line.warna && b.lengan === line.lengan)
      .reduce((s, b) => s + b.qtyRoll, 0);
    const { totalNetWeight, hargaBahanTotal: hargaBahanTotalGroup } = materialCostForWarna(line.warna, inv.vendorProduksi, rawInvoices);

    // `bySize[].finishGood` (dari productionYieldBySize) itu total FG KUMULATIF sepanjang umur
    // grup warna/lengan ini — BUKAN qty yang ditagih di invoice ini secara khusus. Satu grup bisa
    // ditagih lewat BEBERAPA VendorInvoice terpisah (dipecah bertahap karena dibatasi kapasitas
    // vendor per invoice, lihat invoice-vendor-panel.tsx) — kalau fg & hargaBahanTotal dipakai
    // apa adanya di sini, tiap invoice yang menagih grup yang sama akan melaporkan BIAYA PRODUKSI
    // & COGS BAHAN SEBESAR GRUP UTUH itu berulang, dobel-hitung tiap kali grupnya muncul di
    // invoice lain (total Laporan HPP jadi kelipatan N kalau grup ditagih N kali). `lineShare` =
    // proporsi qty yang DITAGIH invoice ini (`line.qty`) dari total FG grup — dipakai untuk
    // menyusutkan fg per size & porsi biaya bahan supaya masing-masing invoice cuma melaporkan
    // porsinya sendiri (jumlah semua invoice untuk grup yang sama akan kembali pas ke totalnya).
    const groupTotalFg = bySize.reduce((s, x) => s + x.finishGood, 0);
    const lineShare = groupTotalFg > 0 ? Math.min(1, line.qty / groupTotalFg) : 0;
    const hargaBahanTotal = hargaBahanTotalGroup * lineShare;

    for (const s of bySize) {
      const beratBahanPerPc = s.target > 0 ? totalNetWeight / s.target : 0;
      const faktorProduksi = s.target > 0 ? s.finishGood / s.target : 0;
      const aktualBeratTerpakai = faktorProduksi * beratBahanPerPc;
      drafts.push({
        mrpId: line.mrpId,
        // Item revisi 2026-09-18 (owner: "kenapa di nomor MRP ada kategori bahan kayak COMBED 24S?
        // jangan, pure No. MRP saja") -- dulu digabung dengan mrp.kategori. Laporan HPP sekarang
        // murni No. MRP di baris tree-nya (lihat app/finance/laporan-hpp/page.tsx).
        mrpLabel: line.mrpId,
        warna: line.warna,
        lengan: line.lengan,
        item: `${line.warna} ${HPP_LENGAN_ABBR[line.lengan]} ${s.size}`,
        jenis: `${line.lengan} ${s.size}`,
        size: s.size ?? "",
        qtyPo: s.target,
        cutting: s.cutting,
        fg: s.finishGood * lineShare,
        reject: s.reject,
        rework: s.rework,
        statusLabel,
        yieldPct: s.yieldPct,
        maklonRate: line.ratePerPc,
        jumlahRoll,
        totalBeratBahan: totalNetWeight,
        faktorProduksi,
        aktualBeratTerpakai,
        hargaBahanTotal,
        groupKey,
      });
    }
  }

  const fgTotalInvoice = drafts.reduce((s, d) => s + d.fg, 0);
  const aktualSumByGroup = new Map<string, number>();
  for (const d of drafts) aktualSumByGroup.set(d.groupKey, (aktualSumByGroup.get(d.groupKey) ?? 0) + d.aktualBeratTerpakai);
  const ongkirPerPc = totalPcsInKoli > 0 ? ongkirTotal / totalPcsInKoli : 0;

  return drafts.map((d) => {
    const aktualSum = aktualSumByGroup.get(d.groupKey) ?? 0;
    const persentase = aktualSum > 0 ? d.aktualBeratTerpakai / aktualSum : 0;
    const cogsBahan = persentase * d.hargaBahanTotal;
    const cogsBahanPerItem = d.fg > 0 ? cogsBahan / d.fg : 0;
    const pemotonganDenda = fgTotalInvoice > 0 ? netAdjustment * (d.fg / fgTotalInvoice) : 0;
    const biayaProduksiTotal = d.maklonRate * d.fg + pemotonganDenda;
    const biayaProduksiPerItem = d.fg > 0 ? biayaProduksiTotal / d.fg : d.maklonRate;
    const totalOngkirRow = ongkirPerPc * d.fg;
    const hppPerItem = biayaProduksiPerItem + cogsBahanPerItem + ongkirPerPc;
    const sellingPricePerItem = sellingPriceFor(d.warna, d.lengan, d.size, itemSellingPrices);
    const hppPercentage = sellingPricePerItem != null && sellingPricePerItem > 0 ? (hppPerItem / sellingPricePerItem) * 100 : null;
    return {
      invoiceId: inv.id,
      vendorProduksi: inv.vendorProduksi,
      mrpId: d.mrpId,
      mrpLabel: d.mrpLabel,
      warna: d.warna,
      lengan: d.lengan,
      item: d.item,
      jenis: d.jenis,
      qtyPo: d.qtyPo,
      cutting: d.cutting,
      fg: d.fg,
      reject: d.reject,
      rework: d.rework,
      statusLabel: d.statusLabel,
      yieldPct: d.yieldPct,
      maklonRate: d.maklonRate,
      jumlahRoll: d.jumlahRoll,
      totalBeratBahan: d.totalBeratBahan,
      faktorProduksi: d.faktorProduksi,
      aktualBeratTerpakai: d.aktualBeratTerpakai,
      persentase,
      hargaBahanTotal: d.hargaBahanTotal,
      cogsBahan,
      cogsBahanPerItem,
      pemotonganDenda,
      biayaProduksiTotal,
      biayaProduksiPerItem,
      ongkirPerItem: ongkirPerPc,
      totalOngkirRow,
      hppPerItem,
      size: d.size,
      sellingPricePerItem,
      hppPercentage,
    };
  });
}

/** HPP per ROLL (Revisi 2026-09-07, sesuai Template HPP.xlsx Finance & plan "HPP per roll") --
 *  menggantikan pemakaian hppRowsForInvoice lama di app/finance/laporan-hpp/page.tsx. Beda dari
 *  hppRowsForInvoice (yang MENGUMPULKAN semua roll 1 warna+lengan jadi satu pool lalu
 *  mengalokasikan ulang ke size lewat heuristik yield), fungsi ini menelusuri biaya SAMPAI KE ROLL
 *  SPESIFIK (ProductionBatch yang sudah "Tutup Roll" & masuk 1 koli) -- harga bahan roll itu
 *  (findRawMaterialRollForBatch) dibagi rata ke KEDUA size hasil aduan-pola roll itu (blended,
 *  formula sama persis Excel: R = harga roll / SUM(fg kedua size)), lalu ongkir dibagi rata pcs
 *  koli itu -- diambil dari DeliveryKoli.ongkirBatch KALAU diisi manual (nilai riil dari invoice
 *  ekspedisi), kalau tidak fallback ke ekspedisiPrice(ekspedisi, beratKoli) (tarif standar x berat,
 *  formula sama seperti hppRowsForInvoice lama -- ekspedisi/beratKoli sudah wajib diisi vendor
 *  sebelum koli "Delivery", jadi TIDAK PERNAH butuh input manual tambahan). Denda/reward vendor
 *  SENGAJA TIDAK masuk (dikeluarkan dari HPP sesuai keputusan user, ikut Excel yang juga tidak
 *  punya kolom ini) -- beda dari hppRowsForInvoice lama yang masih memotongkannya.
 *
 *  Baris invoice yang GRUP warna+lengannya belum py roll ber-`closedAt` & terkirim (MRP lama,
 *  sebelum fitur "Tutup Roll" ada) di-fallback ke hppRowsForInvoice lama (pool, TERMASUK denda/
 *  reward seperti sebelumnya) supaya histori HPP MRP lama tidak hilang/kosong -- lihat plan.
 *
 *  BUG FIX (2026-09-09, live-verified — PO-01 ABU MUDA · PENDEK ditagih lewat 2 invoice terpisah,
 *  VINV-296524 qty 320 = pas 3 roll penuh & VINV-296528 qty 30 = sisa hasil rework yang TIDAK
 *  terikat roll manapun): dulu tiap baris invoice untuk 1 groupKey mengambil SEMUA roll
 *  closed+terkirim groupKey itu tanpa peduli roll itu SUDAH "diklaim" invoice LAIN yang groupKey-
 *  nya sama -- baris VINV-296528 ikut menampilkan 3 roll yang SAMA seperti VINV-296524 (duplikat
 *  total di Laporan HPP), dan qty 30 rework-nya sendiri tidak pernah dihitung sama sekali. Fix:
 *  parameter baru `allVendorInvoices` dipakai untuk hitung berapa banyak "pool roll" groupKey ini
 *  sudah diklaim invoice yang urutannya (submittedAt lalu id) lebih dulu -- baris invoice ini cuma
 *  dapat SISA pool yang belum diklaim (`rollPortion`), kelebihannya (`legacyPortion`, mis. qty
 *  hasil rework yang tidak terikat roll) fallback ke `hppRowsForInvoice` (pool lama) yang SUDAH
 *  BENAR untuk kasus ini (reject net & rework berlabel, dikenai tarif maklon normal).
 *
 *  Reject per (roll,size) SEKARANG JUGA di-netting FIFO pakai `reworkedAwayBySize(groupKey)` (fix
 *  yang sama, dikonfirmasi user) — baris roll yang rejectnya sebagian sudah dirework tampil BERSIH
 *  (mis. 10, bukan 40 mentah), dengan `rework` kolom baru menunjukkan berapa dari reject roll itu
 *  yang sudah dirework. Baris legacy/pool yang muncul BERBARENGAN dengan roll untuk groupKey yang
 *  sama (brace `groupKeyHasRolls`) di-nolkan reject-nya (supaya tidak dobel-tampil angka net yang
 *  sama di 2 baris berbeda — `s.reject` dari hppRowsForInvoice adalah angka GROUP yang identik
 *  dengan yang sudah dijumlah dari netting per-roll) — rework tetap tampil apa adanya di sana.
 *
 *  BUG FIX (2026-09-09, user-reported lewat live screenshot Laporan HPP): qty hasil rework
 *  ("legacyPortion" di atas) dulu jatuh ke `hppRowsForInvoice`, yang MENYEBAR fg-nya ke SEMUA size
 *  grup secara proporsional (`lineShare`, heuristik lama) -- padahal size ASLI qty rework itu SUDAH
 *  DIKETAHUI PERSIS (tercatat di size tujuan rework, `production_results`, DAN di item koli
 *  pengiriman yang membawanya). Live case: rework 30 pcs size M SEHARUSNYA cuma muncul di size M,
 *  bukan tersebar ke M/XL/S/2XL. Fix: baris size ASLI dari `production_results` (kind FG, note
 *  "Rework dari...") diikuti sampai ke KOLI PENGIRIMAN yang membawanya (item `kind==="REWORK"` di
 *  `deliveryKolis`, size & koli-nya sudah tercatat asli di sana) -- dibangun jadi "rework chunk"
 *  (paralel dengan "roll chunk" di atas, dialokasikan FIFO lintas-invoice dengan cara yang SAMA),
 *  jadi baris rework HPP sekarang: (a) size-nya PERSIS sama seperti yang dikirim, (b) tahu koli
 *  pengiriman asalnya (`noKoli`), (c) COGS bahan = 0 (kain rework itu REJECT dari roll lain yang
 *  biaya bahannya SUDAH sepenuhnya terserap ke baris FG roll asal itu -- dihitung lagi di sini
 *  akan dobel-hitung bahan yang sama), (d) ongkir dihitung dari koli SPESIFIK yang membawanya
 *  (`koliOngkirTotal / totalPcsInKoli`, formula SAMA seperti baris roll -- bukan lagi pool
 *  campur-semua-koli-mrpId yang jadi akar bug ongkir sebelumnya). `hppRowsForInvoice` (pool lama)
 *  sekarang HANYA jadi fallback untuk sisa qty yang genuinely tidak ketemu di roll pool ATAUPUN
 *  rework pool (data lama/anomali) -- seharusnya jarang/tidak pernah kejadian untuk groupKey yang
 *  sudah pakai roll tracking. */
/** Item 2026-09-10 (migration 0024, "roll boleh dikirim sebagian"): untuk 1 (roll,size), cari
 *  SEMUA koli yang mengklaimnya lewat item BERGAYA BARU (`DeliveryKoliItem.sourceBatchId`,
 *  granularitas size) -- kalau ADA (satu atau lebih), pakai itu APA ADANYA (mendukung 1 roll+size
 *  kepecah ke >1 koli, ATAU baru terkirim SEBAGIAN sejauh ini). Urut deterministik (`createdAt`
 *  lalu `id`) supaya alokasi FIFO di `hppRowsForInvoicePerRoll` konsisten dipanggil ulang. Kalau
 *  TIDAK ADA item bergaya baru SAMA SEKALI utk roll ini (data lama, sebelum migration 0024),
 *  fallback ke SATU "klaim" utuh dari koli yang tercatat di `sourceBatchIds` level-koli (perilaku
 *  identik sebelum perubahan ini -- whole-roll, tidak berubah demi kompatibilitas histori HPP). */
function koliClaimsForRollSize(roll: ProductionBatch, size: string, deliveryKolis: DeliveryKoli[]): { koli: DeliveryKoli; qty: number }[] {
  // [wh-cepat] Dibaca dari indeks (lihat koliIndex): klaim per koli = jumlah qty item ber-sourceBatchId roll ini + size ini (qty > 0), urut createdAt lalu id koli.
  const idx = koliIndex(deliveryKolis);
  const newStyle = idx.claimsByRollSize.get(rollSizeKey(roll.id, size));
  if (newStyle && newStyle.length > 0) return newStyle.slice();
  const legacyKoli = idx.legacyKoliByRoll.get(roll.id);
  if (!legacyKoli) return [];
  const fgQty = (roll.fgSizeQty ?? {})[size] ?? 0;
  return fgQty > 0 ? [{ koli: legacyKoli, qty: fgQty }] : [];
}

/** Total pcs di koli `k` yang berasal dari roll manapun (bukan legacy/rework tanpa roll) -- dipakai
 *  utk prorata ongkir baris legacy (lihat catatan panjang di bawah fungsi `hppRowsForInvoicePerRoll`).
 *  Cek dulu item bergaya baru (`sourceBatchId`, migration 0024) -- kalau koli ini PUNYA item
 *  bergaya baru, jumlahkan qty-nya langsung (sudah presisi per item, mendukung koli campuran roll
 *  baru + legacy/rework). Kalau TIDAK ADA item bergaya baru sama sekali (koli lama), fallback ke
 *  `sourceBatchIds` level-koli (perilaku identik sebelum perubahan ini). */
function rollCoveredPcsForKoli(koli: DeliveryKoli, productionBatches: ProductionBatch[]): number {
  const newStyleQty = koli.items.reduce((s, it) => s + (it.sourceBatchId ? it.qty : 0), 0);
  if (newStyleQty > 0) return newStyleQty;
  return (koli.sourceBatchIds ?? []).reduce((s, rollId) => {
    const roll = productionBatches.find((b) => b.id === rollId);
    return s + (roll ? Object.values(roll.fgSizeQty ?? {}).reduce((a, b) => a + b, 0) : 0);
  }, 0);
}

/** [finance-cepat] Indeks pembantu hppRowsForInvoicePerRoll (lihat catatan materialCostForWarna). Semua kelompok mempertahankan urutan array asal. */
const vendorRowsCache = new WeakMap<object[], Map<string, unknown[]>>();
/** = `onlyVendor(rows, vendorId)`, disimpan per array. Hasilnya dipakai bersama -- jangan diubah. */
function onlyVendorShared<T extends { vendorProduksi: string }>(rows: T[], vendorId: string): T[] {
  let byVendor = vendorRowsCache.get(rows);
  if (!byVendor) {
    byVendor = new Map();
    vendorRowsCache.set(rows, byVendor);
  }
  let hit = byVendor.get(vendorId) as T[] | undefined;
  if (!hit) {
    hit = onlyVendor(rows, vendorId);
    byVendor.set(vendorId, hit);
  }
  return hit;
}
const hppGroupKey = (mrpId: string, warna: string, lengan: string) => mrpId + "\u0000" + warna + "\u0000" + lengan;
const batchesByGroupCache = new WeakMap<ProductionBatch[], Map<string, ProductionBatch[]>>();
/** = `batches.filter((b) => b.mrpId === mrpId && b.warna === warna && b.lengan === lengan)`. */
function batchesOfGroup(batches: ProductionBatch[], mrpId: string, warna: string, lengan: string): ProductionBatch[] {
  let index = batchesByGroupCache.get(batches);
  if (!index) {
    index = new Map();
    for (const b of batches) pushTo(index, hppGroupKey(b.mrpId, b.warna, b.lengan), b);
    batchesByGroupCache.set(batches, index);
  }
  return index.get(hppGroupKey(mrpId, warna, lengan)) ?? [];
}
type InvoiceGroupEntry = { invId: string; submittedAt: string; qty: number };
const invoiceLinesByGroupCache = new WeakMap<VendorInvoice[], Map<string, InvoiceGroupEntry[]>>();
/** = baris semua invoice non-REVISION milik vendor itu untuk mrp·warna·lengan ini, urut invoice lalu baris (sama seperti filter+flatMap lama). */
function invoiceLinesOfGroup(allVendorInvoices: VendorInvoice[], vendorProduksi: string, mrpId: string, warna: string, lengan: string): InvoiceGroupEntry[] {
  let index = invoiceLinesByGroupCache.get(allVendorInvoices);
  if (!index) {
    index = new Map();
    for (const o of allVendorInvoices) {
      if (o.status === "REVISION") continue;
      for (const l of o.lines) pushTo(index, o.vendorProduksi + "\u0000" + hppGroupKey(l.mrpId, l.warna, l.lengan), { invId: o.id, submittedAt: o.submittedAt, qty: l.qty });
    }
    invoiceLinesByGroupCache.set(allVendorInvoices, index);
  }
  return index.get(vendorProduksi + "\u0000" + hppGroupKey(mrpId, warna, lengan)) ?? [];
}
const reworkedAwayCache = new WeakMap<ProductionResult[], Map<string, Record<string, number>>>();
/** = `reworkedAwayBySize(groupKey, results)`, disimpan per array. Hasilnya dipakai bersama -- salin sebelum diubah. */
function reworkedAwayBySizeShared(groupKey: string, results: ProductionResult[]): Record<string, number> {
  let byGroup = reworkedAwayCache.get(results);
  if (!byGroup) {
    byGroup = new Map();
    reworkedAwayCache.set(results, byGroup);
  }
  let hit = byGroup.get(groupKey);
  if (!hit) {
    hit = reworkedAwayBySize(groupKey, results);
    byGroup.set(groupKey, hit);
  }
  return hit;
}

export function hppRowsForInvoicePerRoll(
  inv: VendorInvoice,
  allVendorInvoices: VendorInvoice[],
  mrpDetails: MrpDetail[],
  staticMrps: Mrp[],
  productionBatches: ProductionBatch[],
  productionResults: ProductionResult[],
  productionGroupMeta: ProductionGroupMeta[],
  rawInvoices: RawMaterialInvoice[],
  deliveryKolis: DeliveryKoli[],
  ekspedisiRates: EkspedisiRateRow[],
  itemSellingPrices: ItemSellingPriceRow[]
): HppRow[] {
  // [finance-cepat] Hasil saringan per vendor dipakai bersama antar invoice (tidak diubah di fungsi ini maupun yang dipanggilnya).
  productionBatches = onlyVendorShared(productionBatches, inv.vendorProduksi);
  productionResults = onlyVendorShared(productionResults, inv.vendorProduksi);
  productionGroupMeta = onlyVendorShared(productionGroupMeta, inv.vendorProduksi);
  const rows: HppRow[] = [];
  const legacyLines: VendorInvoiceLine[] = [];
  const groupKeyHasRolls = new Map<string, boolean>();

  type RollChunk = { roll: ProductionBatch; koli: DeliveryKoli; size: string; fgQty: number; cuttingQty: number; rejectQty: number; reworkQty: number };
  type ReworkChunk = { koli: DeliveryKoli; size: string; usia?: Usia; qty: number };

  // Baris tanpa usia (baris utama) diproses lebih dulu, baris ber-usia (KIDS/DEWASA, biasanya sisa hasil rework di ujung pool) sesudahnya;
  // sort stabil, jadi urutan asli tetap dipertahankan di dalam tiap kelompok. Lihat BUG FIX sameInvoiceBefore di bawah.
  const orderedLines = [...inv.lines].sort((a, b) => (a.usia ? 1 : 0) - (b.usia ? 1 : 0));
  for (const [lineIdx, line] of orderedLines.entries()) {
    const groupKey = line.mrpId + "|" + line.warna + "|" + line.lengan;
    const shippedBatchIds = koliIndex(deliveryKolis).shippedBatchIds;
    const shippedRolls = batchesOfGroup(productionBatches, line.mrpId, line.warna, line.lengan).filter(
      (b) => b.vendorProduksi === inv.vendorProduksi && b.fgSizeQty && shippedBatchIds.has(b.id)
    );

    // Chunk kanonik per (roll,size), reject sudah dinetting FIFO -- murni fungsi dari
    // productionBatches/productionResults, SELALU sama persis untuk groupKey yang sama apa pun
    // invoice yang sedang diproses (lihat catatan di atas).
    //
    // Item 2026-09-10 (migration 0024, "roll boleh dikirim sebagian"): 1 (roll,size) sekarang bisa
    // kepecah ke >1 koli (atau baru terkirim SEBAGIAN sejauh ini) -- jadi SEBELUM chunk ini masuk ke
    // alokasi FIFO lintas-invoice di bawah, chunk-nya di-fragmentasi LAGI per KOLI lewat
    // `koliClaimsForRollSize`, reuse teknik pecah-proporsional yang SAMA (qty & turunannya
    // diskalakan `claim.qty / fgQtyRaw`, rate per pc tidak berubah) -- tiap sub-chunk jadi bawa
    // `koli`-nya sendiri, jadi baris konsumsi di bawah baca `c.koli` langsung (bukan `.find()` lagi,
    // yang salah begitu 1 roll+size dibawa >1 koli).
    const chunks: RollChunk[] = [];
    const reworkPoolRemaining: Record<string, number> = { ...reworkedAwayBySizeShared(groupKey, productionResults) };
    for (const roll of shippedRolls) {
      const fgSizeQty = roll.fgSizeQty ?? {};
      const targetSizes = roll.sizeQty ?? {};
      for (const [size, fgQtyRaw] of Object.entries(fgSizeQty)) {
        if (fgQtyRaw <= 0) continue;
        const cuttingQty = targetSizes[size] ?? fgQtyRaw;
        // Roll terbuka: sisa yang belum diisi masih menggantung (belum reject) -- reject baru terbentuk setelah roll ditutup.
        const rejectRaw = roll.closedAt ? Math.max(0, cuttingQty - fgQtyRaw) : 0;
        const reworkQty = Math.min(rejectRaw, reworkPoolRemaining[size] ?? 0);
        reworkPoolRemaining[size] = (reworkPoolRemaining[size] ?? 0) - reworkQty;
        const netRejectQty = rejectRaw - reworkQty;
        const claims = koliClaimsForRollSize(roll, size, deliveryKolis);
        for (const claim of claims) {
          // Hanya koli yang SUDAH terkirim yang jadi sumber alokasi invoice (2026-10-30): invoice hanya mencakup barang terkirim, jadi koli yang
          // baru dikemas (belum diberi resi/ekspedisi) tidak boleh ikut dialokasikan -- dulu koli belum dikirim bisa "dimakan" alokasi FIFO
          // dan muncul di lampiran invoice tanpa resi/ekspedisi ("019 · — · —").
          if (!claim.koli.deliveredAt) continue;
          const portion = claim.qty / fgQtyRaw;
          chunks.push({
            roll,
            koli: claim.koli,
            size,
            fgQty: claim.qty,
            cuttingQty: cuttingQty * portion,
            rejectQty: netRejectQty * portion,
            reworkQty: reworkQty * portion,
          });
        }
      }
    }
    const totalRollFgForGroup = chunks.reduce((s, c) => s + c.fgQty, 0);
    groupKeyHasRolls.set(groupKey, totalRollFgForGroup > 0);

    // Chunk kanonik hasil REWORK yang sudah terkirim -- size & koli asalnya diambil LANGSUNG dari
    // item koli pengiriman (kind==="REWORK", sudah tercatat asli di sana), BUKAN disebar
    // proporsional lewat heuristik lama (lihat catatan bug fix di atas fungsi). Urutan array
    // deliveryKolis/k.items sudah deterministik (fix ORDER BY PR #39), jadi alokasi FIFO di bawah
    // konsisten tiap dipanggil ulang untuk groupKey yang sama.
    const reworkChunks: ReworkChunk[] = [];
    // [wh-cepat] Hanya koli vendor + MRP ini (indeks, urutan sama dengan deliveryKolis), bukan seluruh koli semua vendor.
    for (const k of koliIndex(deliveryKolis).byVendorMrp.get(inv.vendorProduksi + "\u0000" + line.mrpId) ?? []) {
      if (!k.deliveredAt) continue;
      for (const it of k.items) {
        if (it.kind === "REWORK" && it.warna === line.warna && it.lengan === line.lengan && it.qty > 0) {
          reworkChunks.push({ koli: k, size: it.size, usia: it.usia, qty: it.qty });
        }
      }
    }
    const totalReworkForGroup = reworkChunks.reduce((s, c) => s + c.qty, 0);

    // Berapa banyak pool (roll DULU, baru rework -- diperlakukan sebagai SATU pool berkelanjutan)
    // groupKey ini SUDAH diklaim invoice lain yang urutannya lebih dulu.
    const totalPool = totalRollFgForGroup + totalReworkForGroup;
    const invoicesForGroup = invoiceLinesOfGroup(allVendorInvoices, inv.vendorProduksi, line.mrpId, line.warna, line.lengan);
    // BUG FIX 2026-11-04 (W39 YOGI 02, VINV-13102): satu invoice boleh punya LEBIH DARI SATU baris untuk warna·lengan yang sama (mis. baris
    // utama + baris KIDS/DEWASA). Dulu hanya invoice LAIN yang dihitung sebagai "sudah mengklaim", jadi baris kedua mulai dari titik yang sama
    // dengan baris pertama: pcs roll di awal pool ditagih dua kali (baris roll kelebihan) dan pcs rework di ujung pool tidak pernah tertagih.
    // Sekarang baris sebelumnya di invoice ini (urutan `orderedLines`) ikut dihitung.
    const sameInvoiceBefore = orderedLines
      .slice(0, lineIdx)
      .filter((l) => l.mrpId === line.mrpId && l.warna === line.warna && l.lengan === line.lengan)
      .reduce((s, l) => s + l.qty, 0);
    const priorQty =
      invoicesForGroup
        .filter((e) => e.submittedAt < inv.submittedAt || (e.submittedAt === inv.submittedAt && e.invId < inv.id))
        .reduce((s, e) => s + e.qty, 0) + sameInvoiceBefore;
    const before = Math.min(priorQty, totalPool);
    const after = Math.min(priorQty + line.qty, totalPool);
    const combinedPortion = Math.max(0, after - before);
    const trueLegacyPortion = line.qty - combinedPortion;

    if (trueLegacyPortion > 0) legacyLines.push({ ...line, qty: trueLegacyPortion });
    if (combinedPortion <= 0) continue;

    // Dalam window [before,after) gabungan, pisahkan lagi jadi porsi roll (ruang
    // [0,totalRollFgForGroup)) dan porsi rework (ruang [totalRollFgForGroup,totalPool), digeser
    // -totalRollFgForGroup supaya reworkChunks bisa di-slice dengan basis 0 yang sama seperti chunks).
    const rollBefore = Math.min(before, totalRollFgForGroup);
    const rollAfter = Math.min(after, totalRollFgForGroup);
    const reworkBefore = Math.max(0, before - totalRollFgForGroup);
    const reworkAfter = Math.max(0, after - totalRollFgForGroup);

    const meta = productionGroupMetaFor(groupKey, productionGroupMeta);
    const target = targetDoneProduksiForGroup(line.mrpId, inv.vendorProduksi, line.warna, rawInvoices);
    const status = productionStatusFromDates(target, meta?.doneAt);
    const statusLabel = status ? (status.label === "DELAY" ? "Delay" : status.label === "ONTIME" ? "Ontime" : "Lebih Cepat") : "—";
    const jumlahRoll = batchesOfGroup(productionBatches, line.mrpId, line.warna, line.lengan).reduce((s, b) => s + b.qtyRoll, 0);

    // Ambil chunk roll pada rentang qty [rollBefore, rollAfter) -- kalau batas jatuh di tengah 1
    // chunk, chunk itu dipecah proporsional (qty & turunannya diskalakan takeQty/fgQty, rate PER
    // PC tidak berubah).
    let pos = 0;
    for (const c of chunks) {
      const chunkStart = pos;
      pos += c.fgQty;
      const takeStart = Math.max(rollBefore, chunkStart);
      const takeEnd = Math.min(rollAfter, pos);
      if (takeEnd <= takeStart) continue;
      const takeQty = takeEnd - takeStart;
      const portion = takeQty / c.fgQty;

      const roll = c.roll;
      const rawRoll = findRawMaterialRollForBatch(roll, rawInvoices);
      const pool = rawRoll ? null : materialCostForWarna(line.warna, inv.vendorProduksi, rawInvoices);
      // BUG FIX 2026-09-07: `hargaPerKg` (dari codeRoll yang match) itu harga PER KG, bukan harga
      // TOTAL roll -- dulu dipakai langsung seolah sudah jadi biaya total 1 roll (persis bug yang
      // sama seperti materialCostForWarna). Biaya total roll ini SPESIFIK = hargaPerKg x berat
      // GROSS roll ini (gross, bukan net -- konsisten dengan nilai yang ditagih supplier, lihat
      // catatan di materialCostForWarna). Fallback pool (`pool.hargaBahanTotal / pool.rollCount`)
      // sudah otomatis benar sekarang setelah materialCostForWarna dibetulkan -- itu rata-rata
      // biaya TOTAL per roll, bukan per kg, jadi tidak perlu dikali apa pun lagi di sini.
      const rollTotalCost = rawRoll ? rawRoll.hargaPerKg * rawRoll.grossKg : pool && pool.rollCount > 0 ? pool.hargaBahanTotal / pool.rollCount : 0;
      const netKg = rawRoll ? rawRoll.netKg : pool && pool.rollCount > 0 ? pool.totalNetWeight / pool.rollCount : 0;
      const totalFgRoll = Object.values(roll.fgSizeQty ?? {}).reduce((a, b) => a + b, 0);
      // Template CAL HPP ERP (revisi 2026-11-02): biaya per pcs = (bahan - porsi diskon + porsi rib) / pembagi. Pembagi roll TERTUTUP = Finish Good
      // aktual (final); roll TERBUKA = hasil cutting (estimasi, supaya tidak turun-naik selama Finish Good masih diinput).
      const shares = rawRoll ? rawRollCostShares(roll, rawInvoices) : null;
      const totalCuttingRoll = Object.values(roll.sizeQty ?? {}).reduce((a, b) => a + b, 0);
      const divisorQty = roll.closedAt ? totalFgRoll : totalCuttingRoll > 0 ? totalCuttingRoll : totalFgRoll;
      const diskonShare = shares?.diskonShare ?? 0;
      const ribShare = shares?.ribShare ?? 0;
      const bahanPerPc = divisorQty > 0 ? (rollTotalCost - diskonShare) / divisorQty : 0;
      const ribPerPc = divisorQty > 0 ? ribShare / divisorQty : 0;
      const diskonPerPc = divisorQty > 0 ? diskonShare / divisorQty : 0;
      const materialCostPerPcRoll = bahanPerPc + ribPerPc;

      // Item 2026-09-10 (migration 0024): `koli` sekarang dibaca LANGSUNG dari chunk (`c.koli`,
      // sudah ditetapkan saat fragmentasi per-koli di atas) -- bukan `.find()` lagi, yang salah
      // begitu 1 roll+size dibawa >1 koli (bisa nemu koli yang salah, atau nemu koli PERTAMA saja
      // padahal chunk ini sedang mewakili koli LAIN).
      const koli = c.koli;
      const totalPcsInKoli = koli.items.filter(isBillableKoliItem).reduce((s, it) => s + it.qty, 0);
      // Revisi 2026-09-10: field manual "Ongkir batch ini" (`ongkirBatch`) DIHAPUS dari aplikasi
      // (owner minta ongkir SELALU otomatis dari tarif ekspedisi x berat koli, lihat migration
      // 0024). Revisi 2026-09-11 (migration 0026): kalau koli ini bagian dari grup resi (>1 koli
      // dikirim bareng), ongkir dihitung dari TOTAL berat segrup lalu diprorata balik -- lihat
      // koliOngkirShare.
      const koliOngkirTotal = koliOngkirShare(koli, deliveryKolis, ekspedisiRates);
      const ongkirPerPc = totalPcsInKoli > 0 ? koliOngkirTotal / totalPcsInKoli : 0;

      // Denda/reward TIDAK masuk HPP di jalur baru ini (keputusan user, ikut Excel) -- biaya
      // produksi per pc murni tarif maklon, tanpa pemotonganDenda seperti hppRowsForInvoice lama.
      const biayaProduksiPerItem = line.ratePerPc;
      const hppPerItem = materialCostPerPcRoll + biayaProduksiPerItem + ongkirPerPc;

      const fgQty = takeQty;
      const cuttingQty = c.cuttingQty * portion;
      const rejectQty = c.rejectQty * portion;
      const reworkQty = c.reworkQty * portion;
      const sellingPricePerItem = sellingPriceFor(line.warna, line.lengan, c.size, itemSellingPrices);
      const hppPercentage = sellingPricePerItem != null && sellingPricePerItem > 0 ? (hppPerItem / sellingPricePerItem) * 100 : null;
      rows.push({
        invoiceId: inv.id,
        vendorProduksi: inv.vendorProduksi,
        noKoli: koli?.noKoli,
        koliId: koli?.id,
        mrpId: line.mrpId,
        mrpLabel: line.mrpId,
        warna: line.warna,
        lengan: line.lengan,
        item: `${line.warna} ${HPP_LENGAN_ABBR[line.lengan]} ${c.size} · roll ${roll.codeRoll ?? roll.id}`,
        jenis: `${line.lengan} ${c.size}`,
        qtyPo: cuttingQty,
        cutting: cuttingQty,
        fg: fgQty,
        reject: rejectQty,
        rework: reworkQty,
        statusLabel,
        yieldPct: cuttingQty > 0 ? (fgQty / cuttingQty) * 100 : 0,
        maklonRate: line.ratePerPc,
        jumlahRoll,
        totalBeratBahan: netKg,
        faktorProduksi: cuttingQty > 0 ? fgQty / cuttingQty : 0,
        aktualBeratTerpakai: totalFgRoll > 0 ? netKg * (fgQty / totalFgRoll) : 0,
        persentase: totalFgRoll > 0 ? fgQty / totalFgRoll : 0,
        hargaBahanTotal: rollTotalCost,
        cogsBahan: materialCostPerPcRoll * fgQty,
        cogsBahanPerItem: materialCostPerPcRoll,
        pemotonganDenda: 0,
        biayaProduksiTotal: biayaProduksiPerItem * fgQty,
        biayaProduksiPerItem,
        ongkirPerItem: ongkirPerPc,
        totalOngkirRow: ongkirPerPc * fgQty,
        ...koliOngkirDetail(koli, deliveryKolis, ekspedisiRates, totalPcsInKoli),
        sementara: !roll.closedAt,
        hppPerItem,
        bahanPerItem: bahanPerPc,
        diskonPerItem: diskonPerPc,
        ribPerItem: ribPerPc,
        rollId: roll.id,
        rollCode: roll.codeRoll ?? roll.id,
        rawInvoiceNo: shares?.invoiceNo,
        rollGrossKg: rawRoll?.grossKg,
        rollHargaPerKg: rawRoll?.hargaPerKg,
        rollBody: rollTotalCost,
        rollDiskon: diskonShare,
        rollRib: ribShare,
        rollInvDiskon: shares?.invoiceDiskon,
        rollInvKg: shares?.invoiceKg,
        rollWarnaRib: shares?.warnaRibCost,
        rollWarnaKg: shares?.warnaKg,
        divisorQty,
        size: c.size,
        sellingPricePerItem,
        hppPercentage,
      });
    }

    // Ambil chunk rework pada rentang qty [reworkBefore, reworkAfter) -- size & koli asal PERSIS
    // dari item koli pengiriman (bukan disebar proporsional seperti dulu). COGS bahan = 0 (lihat
    // catatan panjang di atas fungsi -- kainnya REJECT yang biayanya sudah terserap penuh ke baris
    // FG roll asalnya, dihitung lagi di sini akan dobel-hitung bahan yang sama). Ongkir dihitung
    // dari koli SPESIFIK yang membawanya, formula SAMA seperti baris roll di atas.
    let rpos = 0;
    for (const c of reworkChunks) {
      const chunkStart = rpos;
      rpos += c.qty;
      const takeStart = Math.max(reworkBefore, chunkStart);
      const takeEnd = Math.min(reworkAfter, rpos);
      if (takeEnd <= takeStart) continue;
      const takeQty = takeEnd - takeStart;

      const totalPcsInKoli = c.koli.items.filter(isBillableKoliItem).reduce((s, it) => s + it.qty, 0);
      const koliOngkirTotal = koliOngkirShare(c.koli, deliveryKolis, ekspedisiRates);
      const ongkirPerPc = totalPcsInKoli > 0 ? koliOngkirTotal / totalPcsInKoli : 0;

      const biayaProduksiPerItem = line.ratePerPc;
      const hppPerItem = biayaProduksiPerItem + ongkirPerPc;
      const usiaLabel = c.usia === "KIDS" ? "Kids" : c.usia === "DEWASA" ? "Dewasa" : "";
      const sellingPricePerItem = sellingPriceFor(line.warna, line.lengan, c.size, itemSellingPrices);
      const hppPercentage = sellingPricePerItem != null && sellingPricePerItem > 0 ? (hppPerItem / sellingPricePerItem) * 100 : null;

      rows.push({
        invoiceId: inv.id,
        vendorProduksi: inv.vendorProduksi,
        noKoli: c.koli.noKoli,
        koliId: c.koli.id,
        mrpId: line.mrpId,
        mrpLabel: line.mrpId,
        warna: line.warna,
        lengan: line.lengan,
        usia: c.usia,
        item: `${line.warna} ${HPP_LENGAN_ABBR[line.lengan]} ${c.size} · Rework${usiaLabel ? " (" + usiaLabel + ")" : ""} · koli ${c.koli.noKoli}`,
        jenis: `${line.lengan} ${c.size}`,
        qtyPo: takeQty,
        cutting: takeQty,
        fg: takeQty,
        reject: 0,
        rework: takeQty,
        statusLabel,
        yieldPct: 100,
        maklonRate: line.ratePerPc,
        jumlahRoll,
        totalBeratBahan: 0,
        faktorProduksi: 1,
        aktualBeratTerpakai: 0,
        persentase: 0,
        hargaBahanTotal: 0,
        cogsBahan: 0,
        cogsBahanPerItem: 0,
        pemotonganDenda: 0,
        biayaProduksiTotal: biayaProduksiPerItem * takeQty,
        biayaProduksiPerItem,
        ongkirPerItem: ongkirPerPc,
        totalOngkirRow: ongkirPerPc * takeQty,
        ...koliOngkirDetail(c.koli, deliveryKolis, ekspedisiRates, totalPcsInKoli),
        hppPerItem,
        size: c.size,
        sellingPricePerItem,
        hppPercentage,
      });
    }
  }

  // Baris yang grup warna+lengannya belum punya roll ber-closedAt & terkirim sama sekali (MRP
  // lama), ATAU porsi qty yang melebihi pool roll groupKey ini (mis. hasil rework yang tidak
  // terikat roll manapun) -- fallback ke jalur pool lama APA ADANYA (termasuk denda/reward) untuk
  // biaya produksi/COGS bahan (TIDAK terpengaruh bug ongkir di bawah, aman dipakai apa adanya).
  if (legacyLines.length > 0) {
    const legacyInv: VendorInvoice = { ...inv, lines: legacyLines };
    const ongkirTotal = autoOngkirForInvoice(legacyInv, deliveryKolis, ekspedisiRates);
    const legacyRows = hppRowsForInvoice(legacyInv, ongkirTotal, mrpDetails, staticMrps, productionBatches, productionResults, productionGroupMeta, rawInvoices, deliveryKolis, itemSellingPrices);

    // BUG FIX (2026-09-09, user-reported): `autoOngkirForInvoice` (dipakai `ongkirTotal` di atas)
    // menjumlahkan ongkir SEMUA koli milik mrpId ini apa adanya -- benar untuk invoice yang 100%
    // legacy (tidak ada roll sama sekali), tapi SALAH begitu groupKey-nya JUGA punya baris roll
    // (kasus baru sejak fix duplikasi HPP di atas): koli yang ongkirnya SUDAH lunas "dipakai" penuh
    // oleh baris roll (lihat perhitungan roll di atas -- `koliOngkirTotal / totalPcsInKoli` per pc)
    // ikut kepool lagi di sini, jadi porsi ongkirnya "dibagi ulang" ke baris legacy padahal sudah
    // kepakai di baris roll -- totalnya jadi TIDAK SAMA dengan jumlah ongkir riil semua koli (live-
    // verified: Rp 474.000 di Riwayat Pengiriman vendor vs Rp 416.600 di Laporan HPP).
    //
    // Fix: hitung ulang ongkir baris legacy per koli, PRORATA berdasar porsi pcs koli itu yang
    // BUKAN dari roll (`nonRollPcs`) -- bukan exclude-semua-atau-tidak-sama-sekali, supaya kalau
    // suatu saat 1 koli berisi CAMPURAN item dari roll & item legacy/rework (mungkin lewat "Isi
    // koli (Rework & sisa FG lama)" di halaman Pengiriman) porsi ongkirnya tetap kebagi benar ke
    // kedua sisi, bukan hilang atau dobel. Dihitung LANGSUNG dari productionBatches+deliveryKolis
    // (bukan dari baris roll yang sudah di-emit di atas) supaya TIDAK bergantung invoice mana yang
    // sedang diproses saat ini -- 1 roll bisa jadi baru diklaim rollPortion-nya oleh invoice LAIN
    // (lihat alokasi FIFO di atas), jadi baris roll UNTUK roll itu belum tentu ikut ke-emit di
    // pemanggilan fungsi ini secara khusus, padahal koli-nya tetap harus dianggap "sudah kepakai".
    // Untuk invoice yang groupKey-nya 100% legacy (tidak ada roll sama sekali), tiap koli terkait
    // otomatis nonRollPcs = totalPcsInKoli (rollCoveredPcs = 0) -- identik dengan ongkirTotal/
    // totalPcsInKoli yang sudah dihitung hppRowsForInvoice di atas (no-op, aman).
    const legacyMrpIds = new Set(legacyLines.map((l) => l.mrpId));
    const relevantKolis = deliveryKolis.filter((k) => k.vendorProduksi === inv.vendorProduksi && legacyMrpIds.has(k.mrpId));
    let correctOngkirTotal = 0;
    let correctTotalPcs = 0;
    for (const k of relevantKolis) {
      const totalPcsInKoli = k.items.filter(isBillableKoliItem).reduce((s, it) => s + it.qty, 0);
      if (totalPcsInKoli <= 0) continue;
      const koliOngkirTotal = koliOngkirShare(k, deliveryKolis, ekspedisiRates);
      const rollCoveredPcs = Math.min(totalPcsInKoli, rollCoveredPcsForKoli(k, productionBatches));
      const nonRollPcs = totalPcsInKoli - rollCoveredPcs;
      correctOngkirTotal += koliOngkirTotal * (nonRollPcs / totalPcsInKoli);
      correctTotalPcs += nonRollPcs;
    }
    const correctOngkirPerPc = correctTotalPcs > 0 ? correctOngkirTotal / correctTotalPcs : 0;

    for (const r of legacyRows) {
      // Kalau groupKey ini SUDAH punya roll (baris roll di atas sudah menampilkan reject bersih
      // untuk grup ini), reject di baris legacy dinolkan supaya tidak dobel-tampil angka net yang
      // sama di 2 baris berbeda -- lihat catatan di atas.
      if (groupKeyHasRolls.get(r.mrpId + "|" + r.warna + "|" + r.lengan)) r.reject = 0;
      r.hppPerItem = r.hppPerItem - r.ongkirPerItem + correctOngkirPerPc;
      r.ongkirPerItem = correctOngkirPerPc;
      r.totalOngkirRow = correctOngkirPerPc * r.fg;
    }
    rows.push(...legacyRows);
  }

  return rows;
}

export type InvoiceKoliBreakdownRow = { warna: string; lengan: Lengan; size: string; qty: number; nominal: number };

export type InvoiceKoliGroup = {
  /** Koli REPRESENTATIF grup ini (yang pertama ditemukan) -- cuma dipakai untuk lookup foto
   *  ekspedisi (getDeliveryKoliEkspedisiPhotoAction), aman dipakai koli manapun dalam grup karena
   *  foto/ekspedisi/resi ditulis identik ke SEMUA koli segrup lewat satu aksi atomik
   *  (setKoliEkspedisiResiGroupAction) -- lihat catatan grouping di bawah. */
  koliId: string;
  /** Gabungan noKoli semua koli dalam grup resi ini, mis. "Koli 1, 2" -- lihat catatan grouping. */
  noKoli: string;
  ekspedisi: string;
  deliveredAt?: string;
  ekspedisiNote?: string;
  ekspedisiNoteAt?: string;
  /** Item 2026-09-11 (migration 0026) -- nomor resi/tracking ekspedisi, sekarang field
   *  tersendiri (dulu tergabung di ekspedisiNote). */
  noResi?: string;
  rows: InvoiceKoliBreakdownRow[];
  totalQty: number;
  totalNominal: number;
};

/** Item 2026-09-10 (Procurement "Invoice Vendor" & Finance "Payment Maklon": info lampiran
 *  ekspedisi sebelum approve/bayar): rincian 1 invoice vendor, DIKELOMPOKKAN PER RESI pengiriman
 *  asalnya -- reuse `hppRowsForInvoicePerRoll` APA ADANYA (fungsi yang SAMA dipakai Laporan HPP,
 *  sudah punya alokasi FIFO-per-koli yang benar & live-verified, lihat catatan panjang di
 *  fungsi itu) alih-alih menulis ulang logic alokasinya di sini.
 *
 *  `nominal` per baris = `biayaProduksiTotal` (rate maklon x qty) -- BUKAN `hppPerItem` (yang
 *  termasuk COGS bahan + ongkir, itu basis Laporan HPP internal) -- karena `biayaProduksiTotal`
 *  PERSIS basis `VendorInvoiceLine.amount` yang sebenarnya ditagih vendor produksi & dibayar
 *  Finance (lihat createVendorInvoiceAction/createDeliveryKoliAction) -- vendor produksi TIDAK
 *  dibayar untuk bahan (itu invoice terpisah ke supplier bahan) atau ongkir (itu biaya ekspedisi,
 *  bukan komponen tagihan maklon).
 *
 *  BUG FIX (2026-09-11, user-reported: "kolinya ada dua jadinya lampirannya ada dua" -- lampiran
 *  ekspedisi di Finance/Procurement muncul dobel walau 2 koli itu dikirim dalam SATU resi yang
 *  sama): dulu dikelompokkan per `koliId` mentah -- begitu 1 resi (`resiGroupId`, migration 0026)
 *  berisi >1 koli, tiap koli dapat kartu lampiran sendiri walau ekspedisi/resi/foto/tanggalnya
 *  identik (ditulis sekaligus ke semua koli segrup oleh `setKoliEkspedisiResiGroupAction`).
 *  Halaman Pengiriman (vendor) sudah benar mengelompokkan per `resiGroupId` (`resiKeyFor` di
 *  app/vendor-maklon/pengiriman/page.tsx) -- fungsi ini sekarang dibuat KONSISTEN dengan itu:
 *  kunci grup = `resiGroupId` kalau ada, fallback ke `koliId` sendiri untuk koli lama (sebelum
 *  migration 0026, sama seperti `resiKeyFor`). Baris dari semua koli dalam 1 resi digabung jadi
 *  SATU `InvoiceKoliGroup` (1 kartu lampiran), `noKoli` jadi gabungan label semua koli-nya.
 *
 *  Baris yang TIDAK bisa ditelusuri ke satu koli (fallback pool lama, `hppRowsForInvoice` --
 *  lihat catatan `HppRow.koliId`) dikumpulkan terpisah di `legacyRows`, TIDAK dipaksa masuk grup
 *  koli manapun -- data lama ini genuinely tidak tahu koli asalnya. */
export function invoiceKoliBreakdown(
  inv: VendorInvoice,
  allVendorInvoices: VendorInvoice[],
  mrpDetails: MrpDetail[],
  staticMrps: Mrp[],
  productionBatches: ProductionBatch[],
  productionResults: ProductionResult[],
  productionGroupMeta: ProductionGroupMeta[],
  rawInvoices: RawMaterialInvoice[],
  deliveryKolis: DeliveryKoli[],
  ekspedisiRates: EkspedisiRateRow[],
  itemSellingPrices: ItemSellingPriceRow[]
): { groups: InvoiceKoliGroup[]; legacyRows: InvoiceKoliBreakdownRow[] } {
  const hppRows = hppRowsForInvoicePerRoll(inv, allVendorInvoices, mrpDetails, staticMrps, productionBatches, productionResults, productionGroupMeta, rawInvoices, deliveryKolis, ekspedisiRates, itemSellingPrices);
  const groupsByResi = new Map<string, InvoiceKoliGroup & { noKoliList: string[] }>();
  const legacyRows: InvoiceKoliBreakdownRow[] = [];
  for (const r of hppRows) {
    // `jenis` SELALU "`${lengan} ${size}`" (lihat hppRowsForInvoicePerRoll/hppRowsForInvoice) --
    // potong prefix "LENGAN " (pakai `r.lengan` yang sudah ada di baris ini, bukan split by
    // space, supaya tetap benar kalaupun size punya spasi) untuk dapat size mentahnya kembali
    // tanpa perlu HppRow bawa field `size` terpisah.
    const row: InvoiceKoliBreakdownRow = { warna: r.warna, lengan: r.lengan, size: r.jenis.slice(r.lengan.length + 1), qty: r.fg, nominal: r.biayaProduksiTotal };
    if (!r.koliId) {
      legacyRows.push(row);
      continue;
    }
    const koli = koliIndex(deliveryKolis).byId.get(r.koliId);
    // Sama seperti `resiKeyFor` di halaman Pengiriman -- resiGroupId kalau ada, fallback ke
    // koliId sendiri (koli lama sebelum migration 0026, tetap tampil sebagai "grup isi 1" wajar).
    const resiKey = koli?.resiGroupId ?? r.koliId;
    const noKoliLabel = koli?.noKoli ?? r.noKoli ?? r.koliId;
    let group = groupsByResi.get(resiKey);
    if (!group) {
      group = {
        koliId: r.koliId,
        noKoli: noKoliLabel,
        noKoliList: [noKoliLabel],
        ekspedisi: koli?.ekspedisi ?? "",
        deliveredAt: koli?.deliveredAt,
        ekspedisiNote: koli?.ekspedisiNote,
        ekspedisiNoteAt: koli?.ekspedisiNoteAt,
        noResi: koli?.noResi,
        rows: [],
        totalQty: 0,
        totalNominal: 0,
      };
      groupsByResi.set(resiKey, group);
    } else if (!group.noKoliList.includes(noKoliLabel)) {
      group.noKoliList.push(noKoliLabel);
      group.noKoli = "Koli " + group.noKoliList.join(", ");
    }
    group.rows.push(row);
    group.totalQty += row.qty;
    group.totalNominal += row.nominal;
  }
  const groups: InvoiceKoliGroup[] = Array.from(groupsByResi.values())
    .map(({ noKoliList: _noKoliList, ...g }) => g)
    .sort((a, b) => (a.noKoli < b.noKoli ? -1 : a.noKoli > b.noKoli ? 1 : 0));
  return { groups, legacyRows };
}

/** Isi satu koli yang menjadi dasar sebuah invoice vendor (hanya bagian yang ditagihkan di invoice itu). */
export type InvoiceKoliContent = {
  koliId: string;
  noKoli: string;
  resiGroupId?: string;
  noResi?: string;
  ekspedisi: string;
  deliveredAt?: string;
  ekspedisiNoteAt?: string;
  beratKoli?: number;
  /** Item koli apa adanya (jenis produk, warna, lengan, size, usia, roll asal); qty = bagian yang masuk invoice ini. */
  items: DeliveryKoliItem[];
  totalQty: number;
  totalNominal: number;
};
export type InvoiceWarnaSizeRow = { size: string; qty: number; ratePerPc: number; nilai: number; perKoli: { label: string; qty: number }[] };
export type InvoiceWarnaGroup = {
  key: string;
  mrpId: string;
  warna: string;
  lengan: Lengan;
  usia?: Usia;
  /** Qty baris invoice (yang ditagih) dan qty yang berhasil ditelusuri ke koli (sama, kecuali ada data lama yang belum tertaut koli). */
  invoiceQty: number;
  qty: number;
  ratePerPc: number;
  nilai: number;
  sizes: InvoiceWarnaSizeRow[];
};
export type InvoiceKoliItemsView = { kolis: InvoiceKoliContent[]; warna: InvoiceWarnaGroup[]; unallocated: { label: string; qty: number }[]; unallocatedQty: number };

const SIZE_RANK = ["XS", "S", "M", "L", "XL", "2XL", "3XL", "4XL", "5XL"];
function sizeRank(size: string): number {
  const i = SIZE_RANK.indexOf(size.trim().toUpperCase());
  return i < 0 ? 99 : i;
}

/** Rincian isi koli per invoice vendor (owner 2026-11-12, tab "Per Warna" dan "Per Koli" di Paying Voucher Invoice Vendor): koli mana saja yang jadi dasar
 *  invoice ini, item dan qty-nya, langsung dari item koli (bukan dari target MRP). Baris invoice per warna·lengan·usia dialokasikan FIFO ke item koli yang
 *  sudah dikirim, dengan cara yang sama seperti alokasi HPP (invoice yang lebih dulu mengklaim urutan pertama; urutan koli = waktu koli diinvoice lalu dibuat),
 *  jadi tidak butuh kolom baru di database. Item reject tidak ikut (tidak ditagihkan). Qty baris invoice yang tidak punya koli (data lama sebelum pelacakan
 *  pengiriman) dikembalikan di `unallocated`. */
export function invoiceKoliItemsView(inv: VendorInvoice, allVendorInvoices: VendorInvoice[], deliveryKolis: DeliveryKoli[]): InvoiceKoliItemsView {
  const earlier = allVendorInvoices.filter(
    (o) => o.id !== inv.id && o.status !== "REVISION" && o.vendorProduksi === inv.vendorProduksi && (o.submittedAt < inv.submittedAt || (o.submittedAt === inv.submittedAt && o.id < inv.id))
  );
  const pool = deliveryKolis
    .filter((k) => k.vendorProduksi === inv.vendorProduksi && !!k.deliveredAt)
    .sort((a, b) => {
      const ra = a.resiInvoicedAt ?? "9999";
      const rb = b.resiInvoicedAt ?? "9999";
      if (ra !== rb) return ra < rb ? -1 : 1;
      if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

  type LineAgg = { mrpId: string; warna: string; lengan: Lengan; usia?: Usia; qty: number; amount: number };
  const mine = new Map<string, LineAgg>();
  for (const l of inv.lines) {
    const key = invoiceLineKey(l.mrpId, l.warna, l.lengan, l.usia);
    const cur = mine.get(key) ?? { mrpId: l.mrpId, warna: l.warna, lengan: l.lengan, usia: l.usia, qty: 0, amount: 0 };
    cur.qty += l.qty;
    cur.amount += l.amount;
    mine.set(key, cur);
  }

  const koliMap = new Map<string, InvoiceKoliContent>();
  const warna: InvoiceWarnaGroup[] = [];
  const unallocated: { label: string; qty: number }[] = [];
  for (const [key, agg] of mine) {
    const ratePerPc = agg.qty > 0 ? agg.amount / agg.qty : 0;
    const start = earlier.reduce((s, o) => s + o.lines.filter((l) => invoiceLineKey(l.mrpId, l.warna, l.lengan, l.usia) === key).reduce((a, l) => a + l.qty, 0), 0);
    const end = start + agg.qty;
    const sizeMap = new Map<string, { qty: number; perKoli: Map<string, number> }>();
    let pos = 0;
    let allocated = 0;
    for (const k of pool) {
      if (k.mrpId !== agg.mrpId) continue;
      const koliLabel = formatNoKoli(k.noKoli) + (k.noResi ? " (resi " + k.noResi + ")" : "");
      for (const it of k.items) {
        if (!isBillableKoliItem(it) || !(it.qty > 0) || it.warna !== agg.warna || it.lengan !== agg.lengan || (it.usia ?? "") !== (agg.usia ?? "")) continue;
        const itemStart = pos;
        pos += it.qty;
        const take = Math.min(end, pos) - Math.max(start, itemStart);
        if (take <= 0) continue;
        allocated += take;
        let kc = koliMap.get(k.id);
        if (!kc) {
          kc = {
            koliId: k.id,
            noKoli: k.noKoli,
            resiGroupId: k.resiGroupId,
            noResi: k.noResi,
            ekspedisi: k.ekspedisi,
            deliveredAt: k.deliveredAt,
            ekspedisiNoteAt: k.ekspedisiNoteAt,
            beratKoli: k.beratKoli,
            items: [],
            totalQty: 0,
            totalNominal: 0,
          };
          koliMap.set(k.id, kc);
        }
        kc.items.push({ ...it, qty: take });
        kc.totalQty += take;
        kc.totalNominal += take * ratePerPc;
        const sz = sizeMap.get(it.size) ?? { qty: 0, perKoli: new Map<string, number>() };
        sz.qty += take;
        sz.perKoli.set(koliLabel, (sz.perKoli.get(koliLabel) ?? 0) + take);
        sizeMap.set(it.size, sz);
      }
      if (pos >= end) break;
    }
    if (agg.qty > allocated) unallocated.push({ label: `${agg.warna} · ${agg.lengan}${agg.usia ? " · " + agg.usia : ""}`, qty: agg.qty - allocated });
    warna.push({
      key,
      mrpId: agg.mrpId,
      warna: agg.warna,
      lengan: agg.lengan,
      usia: agg.usia,
      invoiceQty: agg.qty,
      qty: allocated,
      ratePerPc,
      nilai: allocated * ratePerPc,
      sizes: Array.from(sizeMap.entries())
        .sort((a, b) => sizeRank(a[0]) - sizeRank(b[0]) || a[0].localeCompare(b[0]))
        .map(([size, v]) => ({ size, qty: v.qty, ratePerPc, nilai: v.qty * ratePerPc, perKoli: Array.from(v.perKoli.entries()).map(([label, qty]) => ({ label, qty })) })),
    });
  }

  const kolis = Array.from(koliMap.values())
    .map((k) => ({
      ...k,
      items: [...k.items].sort((a, b) => a.warna.localeCompare(b.warna) || a.lengan.localeCompare(b.lengan) || sizeRank(a.size) - sizeRank(b.size) || a.size.localeCompare(b.size)),
    }))
    .sort((a, b) => (a.noResi ?? "").localeCompare(b.noResi ?? "", undefined, { numeric: true }) || compareNoKoli(a.noKoli, b.noKoli));
  warna.sort((a, b) => a.mrpId.localeCompare(b.mrpId) || a.warna.localeCompare(b.warna) || a.lengan.localeCompare(b.lengan) || (a.usia ?? "").localeCompare(b.usia ?? ""));
  return { kolis, warna, unallocated, unallocatedQty: unallocated.reduce((s, u) => s + u.qty, 0) };
}

// =========================================================================
// Spec Portal Warehouse — Penerimaan & Bongkar koli barang jadi dari Vendor Produksi.
// =========================================================================

export type WarehouseReceivableItem = {
  /** No MRP koli asal baris ini (satu koli selalu satu MRP); dipakai tampilan resi yang memuat lebih dari satu MRP. */
  mrpId?: string;
  /** Nomor koli yang diketik vendor (BEDA dari `deliveryKoliId` = id internal KOLI-xxxx) -- dipakai tampilan dan filter Warehouse. */
  noKoli?: string;
  /** HPP baris ini masih sementara (roll belum ditutup) -- angkanya belum final. */
  sementara?: boolean;
  /** Item 2026-09-12 (R10 di spec: "warehouse_receipt_items.qty SELALU sama dengan qty di
   *  DeliveryKoliItem") -- SATU baris di sini = SATU `DeliveryKoliItem` apa adanya (TIDAK
   *  dijumlahkan lintas koli/kind meskipun warna+lengan+size-nya kebetulan sama), supaya qty
   *  di sini identik persis dengan qty aslinya & `deliveryKoliId`/`sourceBatchId` tetap bisa
   *  ditelusuri ke koli spesifiknya (lihat kolom warehouse_receipt_items di migration 0031). */
  deliveryKoliId: string;
  warna: string;
  lengan: Lengan;
  size: string;
  /** Penanda usia item koli (KIDS/DEWASA); item Kids memakai nama warna dewasa di ERP (lihat `warnaWithUsia`). */
  usia?: Usia;
  kind: DeliveryItemKind;
  qty: number;
  sourceBatchId?: string;
  /** SUMBER dari `HppRow.hppPerItem` (hppRowsForInvoicePerRoll), TIDAK dihitung ulang -- kalau
   *  item ini kena >1 baris HPP yang cocok (mis. qty-nya terpecah ke >1 invoice lewat alokasi
   *  FIFO), nilainya rata-rata TERTIMBANG qty per baris. 0 kalau item ini genuinely tidak ketemu
   *  baris HPP-nya (lihat gateReason grup -- 0 di sini TIDAK PERNAH tersimpan ke DB, gate akan
   *  memblokir "Bongkar" duluan). */
  hppPerItem: number;
};

export type WarehouseReceivableGroup = {
  /** `resiGroupId ?? koliId` -- kunci grup batch pengiriman, konvensi yang SAMA dipakai di seluruh
   *  app (lihat catatan invoiceKoliBreakdown di atas). */
  resiGroupId: string;
  koliIds: string[];
  /** Gabungan noKoli semua koli dalam grup ini, format sama invoiceKoliBreakdown ("Koli A, B"). */
  noKoli: string;
  ekspedisi: string;
  deliveredAt?: string;
  noResi?: string;
  /** Representatif (koli pertama dalam grup) -- warehouse_receipts hanya punya 1 kolom mrp_id
   *  (lihat migration 0031), jadi kasus normal (1 grup = 1 MRP) disimpan apa adanya. `mrpLabel`
   *  TETAP menggabungkan SEMUA mrpId berbeda dalam grup (kalau ada) supaya tidak menyembunyikan
   *  info ke gudang, walau `mrpId` yang disimpan cuma yang representatif. */
  mrpId: string;
  mrpLabel: string;
  /** Semua No MRP berbeda dalam grup, tanpa kategori (mis. ["W39", "W40"]); `mrpLabel` di atas memuat kategori juga. */
  mrpIds: string[];
  /** Validasi ongkir resi oleh Procurement (Invoice Ekspedisi): VALIDATED = semua koli berbiaya sudah punya biaya aktual; PENDING = belum; NA = pengiriman internal tanpa ongkir.
   *  Murni informasi untuk tampilan (owner 2026-11-09); syarat Bongkar tetap `gateReason`. */
  ongkirValidasi: "VALIDATED" | "PENDING" | "NA";
  vendorProduksi: string;
  /** Himpunan invoiceId yang menaungi item-item grup ini (lihat gatePassed di spec) -- kosong
   *  berarti belum ada invoice vendor sama sekali untuk resi ini. */
  invoiceIds: string[];
  totalQty: number;
  /** Σ (qty × hppPerItem) seluruh item grup ini. */
  totalNilai: number;
  items: WarehouseReceivableItem[];
  /** null = lolos gate, boleh "Bongkar". Non-null = alasan spesifik kenapa tombol Bongkar
   *  disabled (lihat R9 di spec) -- baris TETAP tampil biar gudang tahu barang fisiknya sudah
   *  datang, cuma belum boleh dibongkar. */
  gateReason: string | null;
  /** Migration 0041 -- status TERPISAH dari gate di atas, murni informasional: terisi kalau WMS
   *  (aplikasi gudang eksternal) sudah mengonfirmasi koli-koli grup ini diterima fisik di sana.
   *  TIDAK memengaruhi gateReason/tombol "Bongkar" sama sekali -- 2 hal yang independen sengaja
   *  (owner 2026-09-16: gudang fisik vs pencatatan HPP/invoice ERP adalah proses yang berbeda). */
  wmsReceivedAt?: string;
  /** Good Receive Warehouse (owner 2026-12-02, migration 0094): BELUM = belum ada koli resi ini yang dikonfirmasi tiba; SEBAGIAN = sebagian koli; SUDAH = semua koli.
   *  "Bongkar Koli" hanya boleh kalau SUDAH (dicek lewat `gateReason`, juga di server). Status "GR DC" di Tracking Item mengikuti Good Receive, bukan Bongkar. */
  grStatus: "BELUM" | "SEBAGIAN" | "SUDAH";
  /** Jumlah koli grup ini yang sudah Good Receive. */
  grKoliCount: number;
  /** Tanggal Good Receive paling akhir di grup ini (hanya kalau SUDAH). */
  grAt?: string;
  /** Koli dalam grup dengan pcs (tanpa reject) dan tanggal Good Receive-nya, urut nomor koli. */
  kolis: { id: string; mrpId: string; noKoli: string; pcs: number; grAt?: string }[];
};

/** Baris HPP ini "kind"-nya REWORK kalau ditelusuri lewat reworkChunks (bukan roll chunk) --
 *  hppRowsForInvoicePerRoll TIDAK menyimpan flag ini eksplisit di HppRow, tapi `item` selalu
 *  memuat literal " · Rework" HANYA untuk baris asal reworkChunks (lihat penulisannya di fungsi
 *  itu) -- baris roll & baris pool legacy tidak pernah memuat kata itu. */
function isReworkHppRow(r: HppRow): boolean {
  return r.item.includes("Rework");
}

/** HPP ESTIMASI untuk item koli hasil tambahan sisa kain (owner 2026-11-13): item ini tidak punya roll asal (`sourceBatchId` kosong, `usia` terisi), jadi tidak punya baris HPP
 *  per roll dan dulu membuat gate Bongkar Warehouse menolak resi ("HPP item ini tidak bisa ditelusuri ke koli"). Nilainya = COGS bahan per pcs rata-rata tertimbang baris
 *  roll yang mencatat hasil tambahan itu (`extraResults`; cadangan: warna yang sama di MRP + vendor itu, lalu semua warna MRP itu), ditambah tarif maklon baris invoice vendor untuk kunci
 *  MRP·warna·lengan·usia yang sama (cadangan: rata-rata maklon baris roll), ditambah ongkir per pcs koli. `sementara` (estimasi) = roll asal tidak ketemu, masih terbuka, atau HPP-nya
 *  dari invoice estimasi. `invoiceId` terisi kalau ada baris invoice vendor (bukan REVISION) untuk kunci itu; kosong = belum
 *  ada invoice, sehingga gate memberi alasan "Sebagian item resi ini belum ada invoice vendor". */
export function extraKoliItemHpp(
  vendorHppRows: HppRow[],
  invoices: VendorInvoice[],
  koli: DeliveryKoli,
  it: DeliveryKoliItem,
  allKolis: DeliveryKoli[],
  ekspedisiRates: EkspedisiRateRow[],
  batches: ProductionBatch[] = []
): { hppPerItem: number; invoiceId?: string; sementara: boolean } {
  const rollRows = vendorHppRows.filter((r) => r.mrpId === koli.mrpId && !isReworkHppRow(r) && r.fg > 0 && r.cogsBahanPerItem > 0);
  // Roll asal: roll yang mencatat hasil tambahan ini (`extraResults` dengan lengan·usia·size yang sama dan Finish Good terisi). Kalau rollnya punya baris HPP
  // (sudah ikut kirim), bahan per pcs memakai baris roll itu saja; kalau tidak, rata-rata warna yang sama, lalu rata-rata semua warna MRP itu.
  const extraRollIds = new Set(
    batches
      .filter((b) => b.mrpId === koli.mrpId && b.vendorProduksi === koli.vendorProduksi && b.warna === it.warna)
      .filter((b) => (b.extraResults ?? []).some((x) => x.lengan === it.lengan && x.usia === it.usia && x.size === it.size && (x.fgQty ?? 0) > 0))
      .map((b) => b.id)
  );
  const traced = rollRows.filter((r) => !!r.rollId && extraRollIds.has(r.rollId));
  const sameWarna = rollRows.filter((r) => r.warna === it.warna);
  const pool = traced.length > 0 ? traced : sameWarna.length > 0 ? sameWarna : rollRows;
  // Estimasi kalau tidak bisa ditelusuri ke roll asal, atau roll asal masih terbuka / HPP-nya masih dari invoice estimasi.
  const sementara = traced.length === 0 || traced.some((r) => r.sementara || r.invoiceId.startsWith("EST-"));
  const fgSum = pool.reduce((s, r) => s + r.fg, 0);
  const cogs = fgSum > 0 ? pool.reduce((s, r) => s + r.cogsBahanPerItem * r.fg, 0) / fgSum : 0;
  let rate = fgSum > 0 ? pool.reduce((s, r) => s + r.biayaProduksiPerItem * r.fg, 0) / fgSum : 0;
  let invoiceId: string | undefined;
  for (const inv of invoices) {
    if (inv.vendorProduksi !== koli.vendorProduksi || inv.status === "REVISION") continue;
    const line = inv.lines.find((l) => l.mrpId === koli.mrpId && l.warna === it.warna && l.lengan === it.lengan && (l.usia ?? "") === (it.usia ?? "") && l.qty > 0);
    if (line) {
      invoiceId = inv.id;
      rate = line.ratePerPc;
      break;
    }
  }
  const pcs = koli.items.filter(isBillableKoliItem).reduce((s, i) => s + i.qty, 0);
  const ongkir = pcs > 0 ? koliOngkirShare(koli, allKolis, ekspedisiRates) / pcs : 0;
  return { hppPerItem: cogs + rate + ongkir, invoiceId, sementara };
}

/** Spec Portal Warehouse, requirement 15 -- daftar batch pengiriman (resi group) siap dibongkar,
 *  dibangun dengan memanggil `hppRowsForInvoicePerRoll` APA ADANYA (fungsi & alokasi FIFO yang
 *  SAMA dipakai Laporan HPP & invoiceKoliBreakdown, TIDAK dihitung ulang) lalu regroup per
 *  `resiGroupId ?? koliId` -- struktur & gaya mengikuti `invoiceKoliBreakdown` di atas. Beda dari
 *  fungsi itu: (a) granularitas grup di sini per RESI GROUP (bukan per invoice — eligibility &
 *  gate Warehouse memang per resi group, lihat R9/R10), (b) `hppPerItem` dipakai sebagai basis
 *  nilai (bukan `biayaProduksiTotal`/nominal tagihan vendor — nilai stok gudang harus mencerminkan
 *  HPP penuh: biaya produksi + COGS bahan + ongkir), (c) membawa `gateReason` per grup.
 *
 *  Gate (final): grup boleh "Bongkar" HANYA kalau (a) SETIAP item koli dalam grup ketemu baris
 *  HPP-nya (bisa ditelusuri lewat koliId+warna+lengan+size), (b) himpunan invoiceId dari baris-baris
 *  itu TIDAK kosong, (c) SEMUA invoice dalam himpunan itu sudah berstatus `PAID`. Baris yang gagal
 *  gate TETAP tampil (item TIDAK disembunyikan) dengan `gateReason` spesifik -- gudang harus tetap
 *  tahu barang fisiknya sudah datang walau belum boleh dibongkar. */
export function warehouseReceivableGroups(
  deliveryKolis: DeliveryKoli[],
  vendorInvoices: VendorInvoice[],
  mrpDetails: MrpDetail[],
  staticMrps: Mrp[],
  productionBatches: ProductionBatch[],
  productionResults: ProductionResult[],
  productionGroupMeta: ProductionGroupMeta[],
  rawInvoices: RawMaterialInvoice[],
  warehouseReceipts: WarehouseReceipt[],
  ekspedisiRates: EkspedisiRateRow[],
  itemSellingPrices: ItemSellingPriceRow[],
  /** Kalau diisi, koli terkirim yang belum masuk invoice vendor tetap dapat HPP ESTIMASI dari Master Data Harga Maklon (sama dengan
   *  harga yang dipakai saat vendor mengajukan invoice). Gate Bongkar tidak berubah: tetap butuh invoice vendor PAID. */
  hargaMaklon?: HargaMaklonRow[]
): WarehouseReceivableGroup[] {
  // R8: kandidat = SEMUA koli dalam grup sudah delivered, DAN grup belum pernah diterima penuh
  // oleh Warehouse (1 resi group = tepat 1 warehouse_receipt, lihat R10/R12) -- grup yang sudah
  // ada di warehouseReceipts TIDAK ditampilkan lagi di sini (arsipnya ada di /warehouse/riwayat).
  const receivedResiGroupIds = new Set(warehouseReceipts.map((r) => r.resiGroupId));
  const groupsByResi = new Map<string, DeliveryKoli[]>();
  for (const k of deliveryKolis) {
    const key = k.resiGroupId ?? k.id;
    const arr = groupsByResi.get(key);
    if (arr) arr.push(k);
    else groupsByResi.set(key, [k]);
  }

  const nonRevisionInvoices = vendorInvoices.filter((i) => i.status !== "REVISION");
  const invoiceById = new Map(vendorInvoices.map((i) => [i.id, i]));
  // Cache hppRows PER VENDOR (dipanggil sekali per vendor, bukan berulang per grup) -- beberapa
  // grup resi biasanya berasal dari vendor yang sama.
  const hppRowsByVendor = new Map<string, HppRow[]>();
  // Invoice BAYANGAN (hanya di memori, tidak pernah disimpan) untuk qty terkirim yang belum diinvoice vendor, supaya HPP-nya sudah tampil.
  // submittedAt dibuat paling akhir: alokasi FIFO memberi invoice asli duluan, bayangan hanya kebagian sisanya.
  const estimateIds = new Set<string>();
  function estimateInvoicesForVendor(vendorProduksi: string): VendorInvoice[] {
    if (!hargaMaklon) return [];
    const invoiced = invoicedQtyByMrp(vendorProduksi, vendorInvoices);
    const cumulativeByTipe = vendorCumulativeQtyByTipe(vendorProduksi, mrpDetails);
    const out: VendorInvoice[] = [];
    for (const d of deliveredQtyByMrp(vendorProduksi, deliveryKolis)) {
      const qty = d.qty - (invoiced.get(invoiceLineKey(d.mrpId, d.warna, d.lengan, d.usia)) ?? 0);
      if (qty <= 0) continue;
      const ratePerPc = hargaMaklonLineRate(hargaMaklon, vendorProduksi, maklonTipeForWarna(d.mrpId, d.warna, d.lengan, mrpDetails, d.usia), d.lengan, cumulativeByTipe).rate;
      const id = `EST-${vendorProduksi}-${out.length + 1}`;
      estimateIds.add(id);
      out.push({
        id,
        vendorProduksi,
        lines: [{ mrpId: d.mrpId, warna: d.warna, lengan: d.lengan, usia: d.usia, qty, ratePerPc, amount: qty * ratePerPc }],
        totalTagihan: qty * ratePerPc,
        netTagihan: qty * ratePerPc,
        adjustments: [],
        status: "SUBMITTED",
        submittedAt: `9999-12-31T23:59:59.${String(out.length + 1).padStart(3, "0")}Z`,
      });
    }
    return out;
  }
  function hppRowsForVendor(vendorProduksi: string): HppRow[] {
    const cached = hppRowsByVendor.get(vendorProduksi);
    if (cached) return cached;
    // SEMUA invoice vendor ini (termasuk REVISION -- perlu tahu keberadaannya untuk gateReason
    // "masih dalam revisi", lihat catatan HppRow.invoiceId di derive.ts). `allVendorInvoices` param
    // tetap non-REVISION (basis alokasi FIFO yang benar, konsisten dgn pemanggilan lain di app).
    const invoicesForVendor = vendorInvoices.filter((i) => i.vendorProduksi === vendorProduksi);
    const estimates = hargaMaklon ? estimateInvoicesForVendor(vendorProduksi) : [];
    const allocationBase = estimates.length > 0 ? [...nonRevisionInvoices, ...estimates] : nonRevisionInvoices;
    const rows = [...invoicesForVendor, ...estimates].flatMap((inv) =>
      hppRowsForInvoicePerRoll(inv, allocationBase, mrpDetails, staticMrps, productionBatches, productionResults, productionGroupMeta, rawInvoices, deliveryKolis, ekspedisiRates, itemSellingPrices)
    );
    hppRowsByVendor.set(vendorProduksi, rows);
    return rows;
  }

  const result: WarehouseReceivableGroup[] = [];
  for (const [resiKey, kolis] of groupsByResi) {
    if (receivedResiGroupIds.has(resiKey)) continue;
    if (kolis.some((k) => !k.deliveredAt)) continue;

    const koliIds = new Set(kolis.map((k) => k.id));
    const rep = kolis[0];
    const vendorProduksi = rep.vendorProduksi;
    const mrpIds = Array.from(new Set(kolis.map((k) => k.mrpId)));
    const mrpLabel = mrpIds
      .map((id) => `${id} ${mrpMetaFor(id, mrpDetails, staticMrps)?.kategori ?? ""}`.trim())
      .join(", ");

    const hppRowsInGroup = hppRowsForVendor(vendorProduksi).filter((r) => r.koliId && koliIds.has(r.koliId));
    const noKoliList = Array.from(new Set(kolis.map((k) => k.noKoli)));

    const items: WarehouseReceivableItem[] = [];
    const invoiceIdSet = new Set<string>();
    let anyUntraceable = false;
    let anyNoInvoice = false;

    for (const koli of kolis) {
      for (const it of koli.items) {
        if (it.kind === "REJECT") {
          // Reject (owner 2026-10-23): hanya dicatat -- tanpa HPP, tidak ikut gate invoice, tidak dikirim ke WMS.
          items.push({ mrpId: koli.mrpId, deliveryKoliId: koli.id, noKoli: koli.noKoli, warna: it.warna, lengan: it.lengan, size: it.size, usia: it.usia, kind: it.kind, qty: it.qty, sourceBatchId: it.sourceBatchId, hppPerItem: 0 });
          continue;
        }
        const isRework = it.kind === "REWORK";
        const matches = hppRowsInGroup.filter(
          (r) => r.koliId === koli.id && r.warna === it.warna && r.lengan === it.lengan && r.jenis.slice(r.lengan.length + 1) === it.size && isReworkHppRow(r) === isRework
        );
        let hppPerItem = 0;
        // Hasil tambahan sisa kain (tanpa roll asal, berusia) tidak punya baris HPP per roll: pakai HPP estimasi, jangan dianggap "tidak bisa ditelusuri".
        if (matches.length === 0 && !isRework && !it.sourceBatchId && it.usia) {
          const ex = extraKoliItemHpp(hppRowsForVendor(vendorProduksi), nonRevisionInvoices, koli, it, deliveryKolis, ekspedisiRates, productionBatches);
          if (ex.invoiceId) invoiceIdSet.add(ex.invoiceId);
          else anyNoInvoice = true;
          items.push({ mrpId: koli.mrpId, deliveryKoliId: koli.id, noKoli: koli.noKoli, warna: it.warna, lengan: it.lengan, size: it.size, usia: it.usia, kind: it.kind, qty: it.qty, sourceBatchId: it.sourceBatchId, hppPerItem: ex.hppPerItem, sementara: ex.sementara || undefined });
          continue;
        }
        if (matches.length === 0) {
          anyUntraceable = true;
        } else {
          const totalFg = matches.reduce((s, r) => s + r.fg, 0);
          hppPerItem = totalFg > 0 ? matches.reduce((s, r) => s + r.hppPerItem * r.fg, 0) / totalFg : matches[0].hppPerItem;
          for (const r of matches) {
            if (estimateIds.has(r.invoiceId)) anyNoInvoice = true;
            else invoiceIdSet.add(r.invoiceId);
          }
        }
        items.push({ mrpId: koli.mrpId, deliveryKoliId: koli.id, noKoli: koli.noKoli, warna: it.warna, lengan: it.lengan, size: it.size, usia: it.usia, kind: it.kind, qty: it.qty, sourceBatchId: it.sourceBatchId, hppPerItem, sementara: matches.some((r) => r.sementara || estimateIds.has(r.invoiceId)) || undefined });
      }
    }

    const invoiceIds = Array.from(invoiceIdSet);

    let gateReason: string | null = null;
    const hasBillableItems = kolis.some((k) => k.items.some(isBillableKoliItem));
    if (!hasBillableItems) {
      // Resi yang HANYA berisi reject tidak punya invoice -- Warehouse boleh langsung mencatat penerimaannya.
      gateReason = null;
    } else if (invoiceIds.length === 0) {
      gateReason = "Belum ada invoice vendor untuk resi ini";
    } else {
      const invoicesInGroup = invoiceIds.map((id) => invoiceById.get(id)).filter((i): i is VendorInvoice => !!i);
      const revisionInv = invoicesInGroup.find((i) => i.status === "REVISION");
      // Pembayaran invoice vendor oleh Finance BUKAN lagi syarat Bongkar (owner 2026-11-09): barang fisik tidak perlu menunggu pembayaran. Yang tetap disyaratkan:
      // invoice vendor sudah ada dan tidak sedang direvisi, serta ongkir resi sudah divalidasi Procurement (di bawah).
      if (revisionInv) {
        gateReason = `Invoice ${revisionInv.id} masih dalam revisi`;
      } else if (anyNoInvoice) {
        gateReason = "Sebagian item resi ini belum ada invoice vendor";
      } else if (anyUntraceable) {
        gateReason = "HPP item ini tidak bisa ditelusuri ke koli (data lama)";
      }
    }
    // Gate ongkir (owner 2026-11-05): resi baru boleh dibongkar setelah Procurement membuat Invoice Ekspedisi-nya (tervalidasi, diajukan, atau lunas),
    // supaya ongkir yang masuk snapshot HPP saat Bongkar sudah pasti, bukan estimasi tarif master. DITAMBAH ke gate invoice vendor di atas (keduanya
    // harus lolos). Pengecualian: pengiriman internal tanpa biaya ekspedisi dan resi yang hanya berisi reject (hasBillableItems false).
    if (hasBillableItems && kolis.some((k) => isEkspedisiBerbiaya(k.ekspedisi) && ekspedisiActualBiaya(k) == null)) {
      const ongkirReason = "Menunggu Procurement memvalidasi invoice ekspedisi resi ini";
      gateReason = gateReason ? `${gateReason}; ${ongkirReason}` : ongkirReason;
    }
    // Good Receive Warehouse (owner 2026-12-02): Bongkar Koli baru boleh sesudah SEMUA koli resi dikonfirmasi tiba. Alasan ini ditaruh paling depan karena
    // Good Receive tidak menunggu syarat apa pun (invoice vendor / ongkir), jadi itulah langkah pertama yang bisa dikerjakan Warehouse.
    const grKolis = kolis.filter((k) => !!k.grAt);
    const grStatus: "BELUM" | "SEBAGIAN" | "SUDAH" = grKolis.length === 0 ? "BELUM" : grKolis.length === kolis.length ? "SUDAH" : "SEBAGIAN";
    if (grStatus !== "SUDAH") {
      const grReason = grStatus === "BELUM" ? "Belum Good Receive" : `Good Receive baru ${grKolis.length} dari ${kolis.length} koli`;
      gateReason = gateReason ? `${grReason}; ${gateReason}` : grReason;
    }

    result.push({
      resiGroupId: resiKey,
      koliIds: kolis.map((k) => k.id),
      noKoli: "Koli " + noKoliList.join(", "),
      ekspedisi: rep.ekspedisi,
      deliveredAt: rep.deliveredAt,
      noResi: rep.noResi,
      mrpId: rep.mrpId,
      mrpLabel,
      mrpIds,
      ongkirValidasi: (() => {
        const berbiaya = kolis.filter((k) => isEkspedisiBerbiaya(k.ekspedisi));
        if (berbiaya.length === 0) return "NA" as const;
        return berbiaya.every((k) => ekspedisiActualBiaya(k) != null) ? ("VALIDATED" as const) : ("PENDING" as const);
      })(),
      vendorProduksi,
      invoiceIds,
      totalQty: items.reduce((s, i) => s + i.qty, 0),
      totalNilai: items.reduce((s, i) => s + i.qty * i.hppPerItem, 0),
      items,
      gateReason,
      // Terisi kalau SEMUA koli grup ini sudah ditandai WMS (bukan cuma sebagian) -- integrasi WMS
      // menulis wms_received_at ke seluruh koli 1 resi group sekaligus (lihat migration 0041), jadi
      // beda antar koli dalam grup yang sama seharusnya tidak pernah terjadi di data baru; kalau
      // toh terjadi (data lama/race), tampilkan sebagai belum lengkap (undefined) daripada klaim
      // status yang belum tentu benar untuk semua koli.
      wmsReceivedAt: kolis.every((k) => k.wmsReceivedAt) ? kolis.map((k) => k.wmsReceivedAt).sort().at(-1) : undefined,
      grStatus,
      grKoliCount: grKolis.length,
      grAt: grStatus === "SUDAH" ? grKolis.map((k) => k.grAt as string).sort().at(-1) : undefined,
      kolis: kolis
        .map((k) => ({ id: k.id, mrpId: k.mrpId, noKoli: k.noKoli, pcs: k.items.filter(isBillableKoliItem).reduce((s, it) => s + it.qty, 0), grAt: k.grAt }))
        .sort((a, b) => compareNoKoli(a.noKoli, b.noKoli)),
    });
  }

  return result.sort((a, b) => (a.deliveredAt ?? "").localeCompare(b.deliveredAt ?? ""));
}

/** [wh-cepat 2026-12-10] `warehouseReceivableGroups` dengan cache satu entri (argumen dibandingkan per referensi -- array store hanya diganti, tidak diubah di tempat).
 *  Halaman Penerimaan dan badge sidebar Warehouse memanggil perhitungan berat yang SAMA; dengan ini dihitung sekali, bukan dua kali, dan tidak diulang selama
 *  data store tidak berubah. Khusus browser (halaman/badge): hasilnya dipakai bersama, JANGAN diubah oleh pemanggil. */
let wrgLastArgs: Parameters<typeof warehouseReceivableGroups> | null = null;
let wrgLastResult: WarehouseReceivableGroup[] = [];
export function warehouseReceivableGroupsCached(...args: Parameters<typeof warehouseReceivableGroups>): WarehouseReceivableGroup[] {
  const prev = wrgLastArgs;
  if (prev && prev.length === args.length && args.every((a, i) => a === prev[i])) return wrgLastResult;
  wrgLastResult = warehouseReceivableGroups(...args);
  wrgLastArgs = args;
  return wrgLastResult;
}

/** Warna·lengan yang Finish Good-nya sudah 100% tapi belum "Selesai Produksi" (owner 2026-12-11: "ketika 100% progres FG suatu warna
 *  maka otomatis tertutup ... vendor tidak perlu klik manual"). Syarat, per MRP x warna x lengan milik vendor ini:
 *  - sudah ada roll yang dicutting, dan TIDAK ada roll yang masih menunggu: belum diresting, sudah diresting tapi belum dicutting,
 *    hasil cutting menunggu persetujuan, atau sudah diterima di Good Receive tapi belum diproses;
 *  - SEMUA roll yang dicutting sudah ditutup dan Finish Good tiap size = hasil cutting size itu (tidak ada kekurangan yang jadi reject);
 *  - belum Selesai Produksi (fgConfirmedAt) dan belum Final (doneAt).
 *  Warna yang FG-nya kurang dari hasil cutting tetap diselesaikan manual, karena kekurangannya menjadi reject. */
export function fgAutoConfirmCandidates(
  vendorId: string,
  invoices: RawMaterialInvoice[],
  batches: ProductionBatch[],
  metas: ProductionGroupMeta[]
): { groupKey: string; mrpId: string; warna: string; lengan: Lengan }[] {
  const mine = batches.filter((b) => b.vendorProduksi === vendorId);
  const keys = new Map<string, { mrpId: string; warna: string; lengan: Lengan }>();
  for (const b of mine) if (b.cuttingAt) keys.set(`${b.mrpId}|${b.warna}|${b.lengan}`, { mrpId: b.mrpId, warna: b.warna, lengan: b.lengan });
  const waitingByMrp = new Map<string, Set<string>>();
  const waitingOf = (mrpId: string) => {
    let s = waitingByMrp.get(mrpId);
    if (!s) {
      s = new Set(restingCandidateRolls(mrpId, vendorId, invoices, batches).map((r) => `${r.warna}|${r.lengan}`));
      waitingByMrp.set(mrpId, s);
    }
    return s;
  };
  const out: { groupKey: string; mrpId: string; warna: string; lengan: Lengan }[] = [];
  for (const [groupKey, g] of keys) {
    const meta = productionGroupMetaFor(groupKey, metas, vendorId);
    if (meta?.fgConfirmedAt || meta?.doneAt) continue;
    const gb = mine.filter((b) => b.mrpId === g.mrpId && b.warna === g.warna && b.lengan === g.lengan);
    if (gb.some((b) => !b.cuttingAt || b.cuttingApproval?.status === "PENDING" || !b.closedAt)) continue;
    if (!gb.every(rollFgComplete)) continue;
    if (waitingOf(g.mrpId).has(`${g.warna}|${g.lengan}`)) continue;
    out.push({ groupKey, mrpId: g.mrpId, warna: g.warna, lengan: g.lengan });
  }
  return out;
}

/** Finish Good 1 roll sudah lengkap: tiap size hasil cutting DAN tiap size tambahan (sisa kain) sudah terisi penuh. */
export function rollFgComplete(b: ProductionBatch): boolean {
  const cut = Object.entries(b.sizeQty ?? {}).filter(([, q]) => q > 0);
  const extras = (b.extraResults ?? []).filter((x) => x.qty > 0);
  if (cut.length === 0 && extras.length === 0) return false;
  return cut.every(([size, q]) => (b.fgSizeQty?.[size] ?? 0) >= q) && extras.every((x) => (x.fgQty ?? 0) >= x.qty);
}

/** Roll vendor ini yang masih TERBUKA padahal Finish Good-nya sudah lengkap (owner 2026-12-11: DENIM BLUE 24S PJG W40 CECEP tertahan
 *  "Sebagian selesai" karena roll berisi size tambahan yang FG-nya sudah penuh tapi rollnya tidak ikut tertutup). Ditutup otomatis oleh
 *  ProductionAutoComplete -- sama dengan klik "Tutup", tidak ada angka yang berubah. Grup yang sudah Final dilewati (server menolak). */
export function completeOpenRolls(vendorId: string, batches: ProductionBatch[], metas: ProductionGroupMeta[]): ProductionBatch[] {
  return batches.filter(
    (b) =>
      b.vendorProduksi === vendorId &&
      !!b.cuttingAt &&
      !b.closedAt &&
      b.cuttingApproval?.status !== "PENDING" &&
      !productionGroupMetaFor(`${b.mrpId}|${b.warna}|${b.lengan}`, metas, vendorId)?.doneAt &&
      rollFgComplete(b)
  );
}

/** Final Produksi otomatis (owner 2026-12-11: "biar di tim internal seperti ppic itu ketahuan progres suatu mrp sudah selesai atau tidak";
 *  status selesai/ONTIME/DELAY internal dibaca dari doneAt). Warna·lengan vendor ini yang:
 *  - sudah Selesai Produksi (fgConfirmedAt) tapi belum Final;
 *  - semua rollnya sudah dicutting (tidak ada yang menunggu persetujuan cutting) dan sudah tertutup;
 *  - tidak ada roll yang sudah diterima tapi belum diproses, dan bahan rencana MRP sudah diterima semua (supaya roll yang masih di jalan
 *    tidak terkunci -- sesudah Final roll baru tidak bisa dicutting lagi);
 *  - sisa reject 0 (semua sudah dirework/dibuang) ATAU remark sisa reject sudah dikonfirmasi;
 *  - tidak ada klaim material yang belum selesai.
 *  Kekurangan Finish Good terhadap RENCANA MRP (pcs) tidak menahan: target yang dipakai adalah hasil cutting, sama seperti tombol manual. */
export function autoFinalCandidates(
  vendorId: string,
  mrpDetails: MrpDetail[],
  invoices: RawMaterialInvoice[],
  batches: ProductionBatch[],
  results: ProductionResult[],
  metas: ProductionGroupMeta[],
  claims: {
    resolutions: Record<string, unknown>;
    returRequests: Record<string, unknown>;
    returDeliveries: Record<string, unknown>;
    returReceipts: Record<string, unknown>;
    replacements: Record<string, unknown>;
    acceptances: Record<string, unknown>;
  }
): { groupKey: string; mrpId: string; warna: string; lengan: Lengan }[] {
  const mine = onlyVendor(batches, vendorId);
  const myResults = onlyVendor(results, vendorId);
  const waitingByMrp = new Map<string, Set<string>>();
  const waitingOf = (mrpId: string) => {
    let s = waitingByMrp.get(mrpId);
    if (!s) {
      s = new Set(restingCandidateRolls(mrpId, vendorId, invoices, batches).map((r) => `${r.warna}|${r.lengan}`));
      waitingByMrp.set(mrpId, s);
    }
    return s;
  };
  const out: { groupKey: string; mrpId: string; warna: string; lengan: Lengan }[] = [];
  for (const meta of onlyVendor(metas, vendorId)) {
    if (!meta.fgConfirmedAt || meta.doneAt) continue;
    const { groupKey, mrpId, warna, lengan } = meta;
    const gb = mine.filter((b) => b.mrpId === mrpId && b.warna === warna && b.lengan === lengan);
    if (gb.length === 0) continue;
    if (gb.some((b) => !b.cuttingAt || b.cuttingApproval?.status === "PENDING" || !b.closedAt)) continue;
    if (waitingOf(mrpId).has(`${warna}|${lengan}`)) continue;
    const sisaReject = Object.values(cumulativeSizeQtyForGroup(groupKey, "REJECT", myResults)).reduce((a, b) => a + b, 0);
    if (sisaReject > 0 && !meta.remarkSisaReject?.trim()) continue;
    const summary = groupCloseSummary(mrpId, vendorId, warna, lengan, mrpDetails, invoices, batches, results);
    if (summary.notReceivedRoll > 0 || summary.receivedNotUsedRoll > 0) continue;
    const openClaims = openMaterialClaimsForGroup(
      mrpId,
      vendorId,
      warna,
      lengan,
      invoices,
      claims.resolutions,
      claims.returRequests,
      claims.returDeliveries,
      claims.returReceipts,
      claims.replacements,
      claims.acceptances
    );
    if (openClaims.length > 0) continue;
    out.push({ groupKey, mrpId, warna, lengan });
  }
  return out;
}
