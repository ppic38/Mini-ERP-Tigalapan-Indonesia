import { distributeByWeights } from "./rollTarget";

/** Potongan rasio (aduan pola) akibat Close PO Material (owner 2026-12-16): target pcs MRP harus ikut turun bersama bahannya. */
export type AduanCutRow = { id: string; qtyRoll: number; qty: number; sizes: { size: string; qty: number }[]; rib?: number; rested: number };
export type AduanCut = { id: string; rolls: number; pcs: number; sizes: { size: string; qty: number }[]; rib: number };

const EPS = 1e-6;
const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** Bagi `rolls` yang ditutup ke baris aduan satu warna·lengan, sebanding roll yang BELUM di-resting (roll yang sudah dipotong tidak disentuh).
 *  Pembagian bulat (sisa terbesar) supaya tidak muncul pecahan roll baru; rasio per size dipotong sebanding isi baris itu. */
export function planAduanCut(rows: AduanCutRow[], rolls: number): AduanCut[] {
  const free = rows.map((r) => Math.max(0, r.qtyRoll - r.rested));
  const total = free.reduce((a, b) => a + b, 0);
  const amount = Math.min(rolls, total);
  if (amount <= EPS) return [];
  const exact = free.map((f) => (f / total) * amount);
  const take = exact.map((x, i) => Math.min(free[i], Math.floor(x + EPS)));
  let left = amount - take.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => ({ i, rem: x - take[i] })).sort((a, b) => b.rem - a.rem || a.i - b.i);
  while (left > EPS) {
    let moved = false;
    for (const { i } of order) {
      const add = Math.min(1, left, free[i] - take[i]);
      if (add <= EPS) continue;
      take[i] += add;
      left -= add;
      moved = true;
      if (left <= EPS) break;
    }
    if (!moved) break;
  }

  const out: AduanCut[] = [];
  rows.forEach((r, i) => {
    const n = round3(take[i]);
    if (n <= 0 || r.qtyRoll <= 0) return;
    const whole = n >= r.qtyRoll - EPS;
    const pcs = whole ? r.qty : Math.round((r.qty * n) / r.qtyRoll);
    const parts = whole ? null : distributeByWeights(r.sizes.map((s) => ({ size: s.size, w: s.qty })), pcs);
    out.push({
      id: r.id,
      rolls: n,
      pcs,
      sizes: r.sizes.map((s) => ({ size: s.size, qty: parts ? (parts[s.size] ?? 0) : s.qty })),
      rib: r.rib == null ? 0 : round3((r.rib * n) / r.qtyRoll),
    });
  });
  return out;
}

/** Baris aduan sesudah potongan (untuk perhitungan berantai dan pratinjau). */
export function applyAduanCutToRows(rows: AduanCutRow[], cuts: AduanCut[]): AduanCutRow[] {
  return rows.map((r) => {
    const c = cuts.find((x) => x.id === r.id);
    if (!c) return r;
    return {
      ...r,
      qtyRoll: round3(r.qtyRoll - c.rolls),
      qty: Math.max(0, r.qty - c.pcs),
      sizes: r.sizes.map((s) => ({ size: s.size, qty: Math.max(0, s.qty - (c.sizes.find((x) => x.size === s.size)?.qty ?? 0)) })),
      rib: r.rib == null ? undefined : round3(Math.max(0, r.rib - c.rib)),
    };
  });
}
