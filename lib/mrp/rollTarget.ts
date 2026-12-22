// Target cutting per roll berdasarkan BRUTO roll (owner 2026-11-27).
//
// Latar: target per roll di Aduan Pola (PPIC) diset dengan asumsi 1 roll = 25 kg (Combed 24S: PDK 122 pcs, PJG 100 pcs).
// Bruto roll asli dari supplier bisa 24,13 atau 26,19 kg, jadi target potong seharusnya menyesuaikan.
//
// Aturan (dari tabel "Range Berat Kain vs Qty", dicocokkan ke 46 baris tabel):
//   target roll = 2 x pembulatan(bruto x faktor / 2)      -> selalu genap, langkah 2 pcs
//   faktor: Lengan Pendek 4,9 pcs/kg, Lengan Panjang 4,0 pcs/kg
// Berlaku HANYA untuk kategori COMBED 24S. Kategori lain tidak diubah (tetap target awal dari PPIC/Aduan Pola).
//
// Penyesuaian bruto = PERGESERAN dari target awal (owner 2026-12-07): target awal tiap aduan di form rasio berasal dari acuan roll 25 kg, dan
// acuan itu tidak selalu 122 (Pendek) / 100 (Panjang): aduan 3XL Pendek hanya 84, ada aduan lain 110, dst. Tabel range hanya berlaku untuk aduan
// yang acuannya 122 / 100, jadi total target roll = target awal x (hasil tabel pada bruto roll / hasil tabel pada 25 kg), dibulatkan ke kelipatan 2.
// Untuk aduan standar (awal 122 / 100) hasilnya sama persis dengan tabel; untuk aduan 84 dst. bergeser sebanding.
//
// "Target awal" = hitungan lama (qty aduan pola diprorata jumlah roll) dan SELALU dipertahankan sebagai acuan,
// supaya terlihat berapa target berubah dari target awal ke target baru.
//
// Modul ini murni (tanpa database/jaringan) supaya mudah diuji. Indeks bruto & kategori dibangun dari data store
// (lihat registerRollTargetSource di derive.ts).
import type { AduanPolaRow, ProductionBatch, RawMaterialInvoice } from "./types";

/** Kategori yang sudah memakai target dari bruto. Dibandingkan tanpa beda huruf besar/kecil dan spasi ganda. */
export const BRUTO_TARGET_KATEGORI = ["COMBED 24S"] as const;

/** Faktor pcs per kg per lengan (Pendek / Panjang). */
export const BRUTO_TARGET_FACTOR: Record<string, number> = { PENDEK: 4.9, PANJANG: 4 };

/** Batas bruto yang tercakup tabel range (kg). Di luar ini target tetap dihitung dengan rumus yang sama, tetapi ditandai "perlu dicek". */
export const BRUTO_TARGET_RANGE_KG: Record<string, [number, number]> = { PENDEK: [19.39, 29.59], PANJANG: [19.75, 30.25] };

function normKategori(k: string | undefined | null): string {
  return (k ?? "").trim().replace(/\s+/g, " ").toUpperCase();
}

function lenganKey(lengan: string): string {
  return String(lengan ?? "").trim().toUpperCase();
}

/** Target dari bruto hanya untuk MRP minggu ini ke atas (owner 2026-12-03). */
export const BRUTO_TARGET_FROM_WEEK = 46;

/** Minggu dibaca dari nama MRP: "W46", "W_46", "W-46", "W 46" (W harus di awal atau setelah pemisah). Nama tanpa W + angka =
 *  TIDAK memakai target bruto (PPIC wajib mencantumkan nomor minggu). */
export function brutoTargetActiveForMrp(mrpId: string | null | undefined): boolean {
  const m = String(mrpId ?? "").toUpperCase().match(/(?:^|[^A-Z0-9])W[\s_-]*(\d{1,3})(?![0-9])/);
  return !!m && parseInt(m[1], 10) >= BRUTO_TARGET_FROM_WEEK;
}

export function kategoriUsesBrutoTarget(kategori: string | undefined | null): boolean {
  const k = normKategori(kategori);
  return (BRUTO_TARGET_KATEGORI as readonly string[]).includes(k);
}

/** Bruto acuan (kg) tempat target awal di form rasio ditetapkan PPIC. */
export const BRUTO_ACUAN_KG = 25;

/** Total target 1 roll (pcs) menurut TABEL RANGE (acuan aduan standar: 122 Pendek / 100 Panjang pada 25 kg). null = lengan tidak punya faktor atau bruto tidak valid. */
export function brutoTargetTotal(lengan: string, grossKg: number): number | null {
  const factor = BRUTO_TARGET_FACTOR[lenganKey(lengan)];
  if (!factor || !Number.isFinite(grossKg) || grossKg <= 0) return null;
  return 2 * Math.round((grossKg * factor) / 2);
}

/** Total target 1 roll bila target awal aduan = `totalAwal` pada acuan 25 kg: digeser sebanding dengan tabel range. Aduan standar (122 / 100) = hasil tabel;
 *  aduan lain (mis. 3XL Pendek 84) bergeser sebanding. null = lengan tidak punya faktor, bruto tidak valid, atau target awal kosong.
 *  Batas atas (owner 2026-12-22): hasil geser tidak pernah melebihi nilai tabel pada bruto roll itu. Kain 1 roll tidak bisa menghasilkan lebih dari tabel;
 *  target awal aduan di atas standar (mis. COKLAT KOPI Panjang L-L 129 pcs/roll karena sisa kebutuhan size) dulu ikut membesar jadi 130 padahal tabel 100. */
export function brutoTargetTotalFromAwal(lengan: string, grossKg: number, totalAwal: number): number | null {
  const now = brutoTargetTotal(lengan, grossKg);
  const ref = brutoTargetTotal(lengan, BRUTO_ACUAN_KG);
  if (now === null || ref === null || ref <= 0 || !(totalAwal > 0)) return null;
  return Math.min(now, 2 * Math.round((totalAwal * now) / ref / 2));
}

export function brutoOutOfRange(lengan: string, grossKg: number): boolean {
  const r = BRUTO_TARGET_RANGE_KG[lenganKey(lengan)];
  return !r || grossKg < r[0] || grossKg > r[1];
}

/** Bagi `total` pcs ke size menurut perbandingan `weights`, jumlah akhir PERSIS = total (metode sisa terbesar; seri -> urutan awal). */
export function distributeByWeights(weights: { size: string; w: number }[], total: number): Record<string, number> {
  const sum = weights.reduce((a, x) => a + x.w, 0);
  const out: Record<string, number> = {};
  if (sum <= 0 || total <= 0) return out;
  const parts = weights.map((x, i) => {
    const exact = (x.w / sum) * total;
    return { size: x.size, i, base: Math.floor(exact), rem: exact - Math.floor(exact) };
  });
  let left = total - parts.reduce((a, p) => a + p.base, 0);
  [...parts].sort((a, b) => b.rem - a.rem || a.i - b.i).forEach((p) => {
    if (left > 0) {
      p.base += 1;
      left -= 1;
    }
  });
  for (const p of parts) out[p.size] = (out[p.size] ?? 0) + p.base;
  return out;
}

/** Target awal (lama): qty tiap size di Aduan Pola diprorata jumlah roll batch ini terhadap total roll aduan itu. */
export function standardTargetSizes(batch: ProductionBatch, aduanRows: AduanPolaRow[]): Record<string, number> {
  const aduanRow = aduanRows.find((a) => a.id === batch.aduanRowId);
  if (!aduanRow || aduanRow.qtyRoll <= 0) return {};
  const ratio = batch.qtyRoll / aduanRow.qtyRoll;
  const out: Record<string, number> = {};
  for (const s of aduanRow.sizes) out[s.size] = Math.round(s.qty * ratio);
  return out;
}

export type RollTargetIndex = {
  /** "vendor|warna|codeRoll" -> bruto (kg) dari invoice material. Tanpa lengan: roll boleh dipakai aduan lengan mana pun (faktor target ikut lengan aduan). */
  grossByRoll: Map<string, number>;
  /** id grup lengan -> kategori. */
  kategoriByGroup: Map<string, string>;
};

export function rollGrossKey(vendor: string, warna: string, codeRoll: string): string {
  return vendor + "|" + warna + "|" + codeRoll;
}

/** Bangun indeks dari invoice material (bruto per roll via code roll di rollReceipts) dan grup lengan (kategori). */
export function buildRollTargetIndex(
  invoices: RawMaterialInvoice[],
  groups: { id: string; kategori: string }[]
): RollTargetIndex {
  const grossByRoll = new Map<string, number>();
  for (const inv of invoices) {
    for (const c of inv.colorEntries) {
      const receipts = inv.rollReceipts?.[c.warna + "|" + c.lengan] ?? [];
      receipts.forEach((r, idx) => {
        if (!r?.codeRoll) return;
        const gross = c.rolls[idx];
        if (typeof gross === "number" && gross > 0) grossByRoll.set(rollGrossKey(inv.destinationVendor, c.warna, r.codeRoll), gross);
      });
    }
  }
  const kategoriByGroup = new Map<string, string>();
  for (const g of groups) kategoriByGroup.set(g.id, g.kategori);
  return { grossByRoll, kategoriByGroup };
}

export type RollTargetInfo = {
  /** Target awal per size (acuan dari PPIC). */
  awal: Record<string, number>;
  /** Target yang berlaku sekarang per size (= awal kalau tidak diterapkan). */
  baru: Record<string, number>;
  totalAwal: number;
  totalBaru: number;
  /** totalBaru - totalAwal. */
  delta: number;
  /** Bruto roll (kg) kalau diketahui. */
  grossKg: number | null;
  /** true = target baru dihitung dari bruto. */
  applied: boolean;
  /** Bruto di luar tabel range: tetap dihitung, tetapi perlu dicek. */
  outOfRange: boolean;
};

const sumOf = (r: Record<string, number>) => Object.values(r).reduce((a, c) => a + c, 0);

/** Target 1 roll untuk SATU baris Aduan Pola tertentu dari bruto (tanpa harus ada batch/code roll) -- dipakai Form Rasio untuk roll
 *  yang belum di-Resting. `awal` = qty aduan / jumlah roll aduan; `baru` = dari bruto kalau kategori diterapkan dan bruto valid, selain itu = awal. */
export function estimateRollTarget(aduanRow: AduanPolaRow, lengan: string, grossKg: number | null, kategori: string | undefined | null, mrpId: string): RollTargetInfo {
  const awal: Record<string, number> = {};
  if (aduanRow.qtyRoll > 0) for (const s of aduanRow.sizes) awal[s.size] = Math.round(s.qty / aduanRow.qtyRoll);
  const totalAwal = sumOf(awal);
  const plain: RollTargetInfo = { awal, baru: awal, totalAwal, totalBaru: totalAwal, delta: 0, grossKg, applied: false, outOfRange: false };
  if (grossKg === null || totalAwal <= 0 || !brutoTargetActiveForMrp(mrpId) || !kategoriUsesBrutoTarget(kategori)) return plain;
  const total = brutoTargetTotalFromAwal(lengan, grossKg, totalAwal);
  if (total === null) return plain;
  const baru = distributeByWeights(
    aduanRow.sizes.map((s) => ({ size: s.size, w: s.qty })),
    total
  );
  const totalBaru = sumOf(baru);
  return { ...plain, baru, totalBaru, delta: totalBaru - totalAwal, applied: true, outOfRange: brutoOutOfRange(lengan, grossKg) };
}

/** Target awal + target dari bruto untuk 1 roll/batch. Tanpa indeks (mis. di server tanpa konteks) = target awal saja. */
export function rollTargetInfo(batch: ProductionBatch, aduanRows: AduanPolaRow[], index: RollTargetIndex | null): RollTargetInfo {
  const awal = standardTargetSizes(batch, aduanRows);
  const totalAwal = sumOf(awal);
  const plain: RollTargetInfo = { awal, baru: awal, totalAwal, totalBaru: totalAwal, delta: 0, grossKg: null, applied: false, outOfRange: false };
  if (!index || !batch.codeRoll || totalAwal <= 0 || !brutoTargetActiveForMrp(batch.mrpId)) return plain;

  const grossKg = index.grossByRoll.get(rollGrossKey(batch.vendorProduksi, batch.warna, batch.codeRoll)) ?? null;
  if (grossKg === null) return plain;
  const info: RollTargetInfo = { ...plain, grossKg };

  const aduanRow = aduanRows.find((a) => a.id === batch.aduanRowId);
  if (!aduanRow || batch.qtyRoll !== 1) return info; // bruto hanya berlaku untuk 1 roll
  if (!kategoriUsesBrutoTarget(index.kategoriByGroup.get(aduanRow.lenganGroupId))) return info;

  const total = brutoTargetTotalFromAwal(batch.lengan, grossKg, totalAwal);
  if (total === null) return info;
  const baru = distributeByWeights(
    aduanRow.sizes.map((s) => ({ size: s.size, w: s.qty })),
    total
  );
  const totalBaru = sumOf(baru);
  return { ...info, baru, totalBaru, delta: totalBaru - totalAwal, applied: true, outOfRange: brutoOutOfRange(batch.lengan, grossKg) };
}
