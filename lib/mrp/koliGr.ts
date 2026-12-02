// Good Receive Warehouse (owner 2026-12-02, migration 0094): koli dianggap SUDAH DITERIMA DC (status "GR DC", keluar dari "Delivery FG") begitu Warehouse
// menandai Good Receive, tanpa menunggu "Bongkar Koli". Satu sumber untuk Tracking Item, status alur roll/invoice/MRP, kendala SLA, dan export persediaan.
//
// Koli yang sudah dibongkar SEBELUM langkah Good Receive ada tidak punya `grAt`: dianggap Good Receive pada tanggal bongkarnya (`WarehouseReceipt.receivedAt`).

import type { DeliveryKoli, WarehouseReceipt } from "./types";

/** Id koli -> stempel waktu Good Receive (`grAt`, cadangan tanggal bongkar). Koli yang tidak ada di peta = belum diterima DC. */
export function koliGrMap(kolis: DeliveryKoli[], receipts: WarehouseReceipt[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const k of kolis) if (k.grAt) out.set(k.id, k.grAt);
  for (const rc of receipts) for (const id of rc.koliIds) if (!out.has(id)) out.set(id, rc.receivedAt);
  return out;
}
