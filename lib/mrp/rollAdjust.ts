import { rollOwnerMrpId } from "./derive";
import type { Lengan, RawMaterialInvoice } from "./types";

/** Penyesuaian roll antar MRP (owner 2026-12-22, khusus vendor safety stock / Konveksi Makassar).
 *  Roll tetap tercatat di invoice MRP pemesannya, tapi PPIC bisa menahannya jadi stok atau menyematkannya ke MRP lain.
 *  Modul ini hanya berisi hitungan murni dari data invoice (`rollSafety`), dipakai halaman PO Material Saya
 *  supaya jumlah roll di sana bisa dicocokkan dengan jumlah roll di Resting/Cutting. */
export type RollMove = {
  /** MRP pemesan roll (MRP invoicenya). */
  fromMrp: string;
  /** MRP tujuan; null = ditahan jadi stok. */
  toMrp: string | null;
  warna: string;
  lengan: Lengan;
};

/** Semua roll vendor ini yang ditahan jadi stok atau disematkan ke MRP lain. */
export function rollMoves(vendorId: string, invoices: RawMaterialInvoice[]): RollMove[] {
  const out: RollMove[] = [];
  for (const inv of invoices) {
    if (inv.destinationVendor !== vendorId || !inv.rollSafety) continue;
    for (const c of inv.colorEntries) {
      const list = inv.rollSafety[c.warna + "|" + c.lengan];
      if (!list) continue;
      c.rolls.forEach((_, idx) => {
        const alloc = list[idx];
        if (!alloc) return;
        const toMrp = alloc.targetMrpId ?? null;
        if (toMrp === inv.mrpId) return;
        out.push({ fromMrp: inv.mrpId, toMrp, warna: c.warna, lengan: c.lengan });
      });
    }
  }
  return out;
}

/** Roll yang sudah diterima (Good Receive) menurut MRP pemilik roll saat ini: roll stok tidak dihitung ke MRP mana pun,
 *  roll yang disematkan dihitung di MRP tujuan. */
export function ownedReceivedRolls(vendorId: string, invoices: RawMaterialInvoice[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const inv of invoices) {
    if (inv.destinationVendor !== vendorId) continue;
    for (const c of inv.colorEntries) {
      const key = c.warna + "|" + c.lengan;
      const arrivals = inv.rollArrivals[key] ?? [];
      c.rolls.forEach((_, idx) => {
        if (arrivals[idx] == null) return;
        const owner = rollOwnerMrpId(inv, key, idx);
        if (owner) out.set(owner, (out.get(owner) ?? 0) + 1);
      });
    }
  }
  return out;
}

export type RollAdjustLine = {
  warna: string;
  lengan: Lengan;
  /** Roll pesanan awal warna·lengan ini di MRP. */
  awal: number;
  /** Roll ditahan jadi stok. */
  stok: number;
  /** Roll dipindah ke MRP lain: MRP tujuan -> jumlah roll. */
  pindah: Record<string, number>;
  /** Roll tambahan dari MRP lain: MRP asal -> jumlah roll. */
  masuk: Record<string, number>;
};

export type RollAdjustSummary = {
  stok: number;
  pindah: number;
  masuk: number;
  /** Roll awal dikurangi (stok + pindah) ditambah masuk. */
  saatIni: number;
  /** Hanya warna·lengan yang mengalami penyesuaian. */
  lines: RollAdjustLine[];
};

export function summarizeRollAdjust(mrpId: string, awalByColor: { warna: string; lengan: Lengan; roll: number }[], totalAwal: number, moves: RollMove[]): RollAdjustSummary {
  const lines = new Map<string, RollAdjustLine>();
  const lineOf = (warna: string, lengan: Lengan) => {
    const key = warna + "|" + lengan;
    let l = lines.get(key);
    if (!l) {
      l = { warna, lengan, awal: 0, stok: 0, pindah: {}, masuk: {} };
      lines.set(key, l);
    }
    return l;
  };
  for (const c of awalByColor) lineOf(c.warna, c.lengan).awal += c.roll;
  let stok = 0;
  let pindah = 0;
  let masuk = 0;
  for (const m of moves) {
    if (m.fromMrp === mrpId) {
      const l = lineOf(m.warna, m.lengan);
      if (m.toMrp === null) {
        l.stok += 1;
        stok += 1;
      } else {
        l.pindah[m.toMrp] = (l.pindah[m.toMrp] ?? 0) + 1;
        pindah += 1;
      }
    }
    if (m.toMrp === mrpId) {
      const l = lineOf(m.warna, m.lengan);
      l.masuk[m.fromMrp] = (l.masuk[m.fromMrp] ?? 0) + 1;
      masuk += 1;
    }
  }
  const adjusted = Array.from(lines.values())
    .filter((l) => l.stok > 0 || Object.keys(l.pindah).length > 0 || Object.keys(l.masuk).length > 0)
    .sort((a, b) => a.warna.localeCompare(b.warna) || a.lengan.localeCompare(b.lengan));
  return { stok, pindah, masuk, saatIni: Math.max(0, totalAwal - stok - pindah + masuk), lines: adjusted };
}
