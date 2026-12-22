import { TRACK_STATUSES, unrestedInvoiceRolls, lenganShort, type TrackLine, type TrackStage } from "./itemTracking";
import type { Lengan, RawMaterialInvoice } from "./types";

// Monitoring Material (owner 2026-12-22): data yang sama dengan Monitoring Pcs, satuannya roll bahan.
//   - Roll yang sudah di-resting: satu baris per roll; statusnya = tahap paling awal yang masih memegang pcs dari roll itu.
//   - Roll di invoice yang belum di-resting: satu baris per roll fisik (PV, Paid, Del Mat, GR Mat), termasuk roll stok/safety.
//   - Roll rencana yang belum ada di invoice mana pun: satu baris per aduan berisi jumlah roll, status Wait PV (berat belum ada).
// Pcs tanpa roll (rework / sisa kain, target belum dialokasikan vendor) tidak muncul di sini.

const MAT_STAGES: TrackStage[] = ["Wait PV", "PV", "Paid", "Del Mat", "GR Mat"];

export type MaterialLine = {
  key: string;
  mrpId: string;
  vendorProduksi: string;
  warna: string;
  lengan: Lengan;
  kategori: string;
  itemName: string;
  /** Kode aduan; kosong untuk roll yang belum di-resting dan belum ditentukan aduannya. */
  kode: string;
  codeRoll: string;
  stage: TrackStage;
  rolls: number;
  /** Berat bahan baris ini (kg); null kalau rollnya belum ada di invoice. */
  kg: number | null;
  /** Roll stok: "Safety" (ditahan) atau asal MRP kalau dipindah ke MRP lain. */
  note: string;
  shipDates: string[];
  estKirim?: string;
  estTibaDc?: string;
};

export function buildMaterialLines(lines: TrackLine[], ctx: { invoices: RawMaterialInvoice[]; batches: { codeRoll?: string }[]; returned?: Set<string> }): MaterialLine[] {
  const out: MaterialLine[] = [];
  const nameOf = (warna: string, lengan: Lengan) => `${warna} ${lenganShort(lengan)}`;

  // Berat per code roll: berat bersih Good Receive, kalau belum ada berat di invoice.
  const kgByCode = new Map<string, number>();
  for (const inv of ctx.invoices) {
    for (const c of inv.colorEntries) {
      const key = `${c.warna}|${c.lengan}`;
      c.rolls.forEach((kg, i) => {
        const code = inv.rollArrivals[key]?.[i]?.codeRoll || inv.rollReceipts[key]?.[i]?.codeRoll || c.codeRolls?.[i];
        if (code) kgByCode.set(`${inv.destinationVendor}|${code}`, inv.rollReceipts[key]?.[i]?.netKg || kg);
      });
    }
  }

  const kategoriOf = new Map<string, string>();
  const activeMrps = new Set<string>();
  const byRoll = new Map<string, TrackLine[]>();
  const planned = new Map<string, TrackLine>();
  for (const l of lines) {
    activeMrps.add(l.mrpId);
    if (l.kategori) {
      kategoriOf.set(`${l.mrpId}|${l.warna}`, l.kategori);
      kategoriOf.set(l.warna, l.kategori);
    }
    if (l.jenis === "roll") {
      const id = l.rsKey.slice(0, l.rsKey.lastIndexOf("|"));
      const list = byRoll.get(id);
      if (list) list.push(l);
      else byRoll.set(id, [l]);
    } else if (l.jenis === "rencana" && l.stage === "Wait PV") planned.set(l.rollKey, l);
  }

  const rank = (s: TrackStage) => TRACK_STATUSES.indexOf(s);
  for (const [id, list] of byRoll) {
    const live = list.filter((l) => l.qty > 0 && l.stage !== "Reject").sort((a, b) => rank(a.stage) - rank(b.stage));
    const pick = live[0] ?? list.find((l) => l.qty > 0) ?? list[0];
    out.push({
      key: `roll|${id}`, mrpId: pick.mrpId, vendorProduksi: pick.vendorProduksi, warna: pick.warna, lengan: pick.lengan, kategori: pick.kategori,
      itemName: nameOf(pick.warna, pick.lengan), kode: pick.kode, codeRoll: pick.codeRoll, stage: pick.stage, rolls: 1,
      kg: kgByCode.get(`${pick.vendorProduksi}|${pick.codeRoll}`) ?? null, note: "",
      shipDates: Array.from(new Set(list.flatMap((l) => l.shipDates))), estKirim: pick.estKirim, estTibaDc: pick.estTibaDc,
    });
  }

  const batchCodes = new Set(ctx.batches.map((b) => b.codeRoll).filter(Boolean) as string[]);
  const unrested = unrestedInvoiceRolls(ctx.invoices, batchCodes, ctx.returned).filter((x) => activeMrps.has(x.mrpId));

  // Roll invoice TANPA code roll tidak bisa dicocokkan dengan roll produksi lewat kode. Supaya tidak terhitung dua kali, buang
  // sebanyak roll produksi (MRP x vendor x warna x lengan sama) yang kodenya tidak ada di invoice mana pun.
  const invoiceCodes = new Set<string>(Array.from(kgByCode.keys(), (k) => k.slice(k.indexOf("|") + 1)));
  const unmatched = new Map<string, number>();
  for (const list of byRoll.values()) {
    const r = list[0];
    if (r.codeRoll && invoiceCodes.has(r.codeRoll)) continue;
    const gk = `${r.mrpId}|${r.vendorProduksi}|${r.warna}|${r.lengan}`;
    unmatched.set(gk, (unmatched.get(gk) ?? 0) + 1);
  }

  for (const x of unrested) {
    const gk = `${x.mrpId}|${x.vendor}|${x.warna}|${x.lengan}`;
    const skip = unmatched.get(gk) ?? 0;
    if (!x.codeRoll && skip > 0) {
      unmatched.set(gk, skip - 1);
      continue;
    }
    out.push({
      key: `inv|${x.key}`, mrpId: x.mrpId, vendorProduksi: x.vendor, warna: x.warna, lengan: x.lengan,
      kategori: kategoriOf.get(`${x.mrpId}|${x.warna}`) ?? kategoriOf.get(x.warna) ?? "",
      itemName: nameOf(x.warna, x.lengan), kode: "", codeRoll: x.codeRoll, stage: MAT_STAGES[x.stage], rolls: 1, kg: x.kg,
      note: x.safety && !x.safety.targetMrpId ? "Safety" : x.mrpId !== x.originMrpId ? `Stok ${x.originMrpId}` : "",
      shipDates: [],
    });
  }

  for (const [rollKey, l] of planned) {
    out.push({
      key: `plan|${rollKey}`, mrpId: l.mrpId, vendorProduksi: l.vendorProduksi, warna: l.warna, lengan: l.lengan, kategori: l.kategori,
      itemName: nameOf(l.warna, l.lengan), kode: l.kode, codeRoll: "", stage: "Wait PV", rolls: l.qtyRoll, kg: null, note: "",
      shipDates: [], estKirim: l.estKirim, estTibaDc: l.estTibaDc,
    });
  }

  return out.sort((a, b) => a.mrpId.localeCompare(b.mrpId, "id", { numeric: true }) || a.itemName.localeCompare(b.itemName, "id") || rank(a.stage) - rank(b.stage));
}
