import { planAduanCut, type AduanCut, type AduanCutRow } from "./closeAduan";

/** Stok roll (owner 2026-12-16): roll yang dijadikan stok keluar dari MRP asal (rasio, target, PO Produksi turun); disematkan ke MRP lain = TAMBAHAN
 *  dengan rasio baru, tanpa mengubah pesanan bahan. Modul ini hanya berisi hitungan murni. */
export const STOCK_KODE = "STOK";
export const isStockKode = (kode: string) => /^STOK(-\d+)?$/i.test(kode.trim());
export const nextStockKode = (kodes: string[]) =>
  `${STOCK_KODE}-${1 + kodes.filter(isStockKode).reduce((max, k) => Math.max(max, Number(k.split("-")[1]) || 0), 0)}`;

export type OriginCut = AduanCut & { groupId: string };
/** Disimpan di raw_material_roll_safety.effect. */
export type StockEffect = {
  origin?: { cuts: OriginCut[]; poId?: string; pcs: number; amount: number };
  target?: { mrpId: string; aduanRowId: string; poId: string; rate: number };
};

/** Potong `rolls` roll: dari baris utama dulu, kekurangannya dari baris cadangan. */
export function planRollCut(preferred: AduanCutRow[], fallback: AduanCutRow[], rolls = 1): AduanCut[] {
  const first = planAduanCut(preferred, rolls);
  const left = rolls - first.reduce((s, c) => s + c.rolls, 0);
  return left > 1e-6 ? [...first, ...planAduanCut(fallback, left)] : first;
}

/** Gabungkan potongan per baris aduan supaya tiap baris cukup ditulis sekali. */
export function mergeCuts(cuts: AduanCut[]): AduanCut[] {
  const byRow = new Map<string, AduanCut>();
  for (const c of cuts) {
    const cur = byRow.get(c.id);
    if (!cur) {
      byRow.set(c.id, { ...c, sizes: c.sizes.map((s) => ({ ...s })) });
      continue;
    }
    cur.rolls = Math.round((cur.rolls + c.rolls) * 1000) / 1000;
    cur.pcs += c.pcs;
    cur.rib = Math.round((cur.rib + c.rib) * 1000) / 1000;
    for (const s of c.sizes) {
      const hit = cur.sizes.find((x) => x.size === s.size);
      if (hit) hit.qty += s.qty;
      else cur.sizes.push({ ...s });
    }
  }
  return Array.from(byRow.values());
}
