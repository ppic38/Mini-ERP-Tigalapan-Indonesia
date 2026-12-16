import { rollOwnerMrpId } from "./derive";
import type { MrpDetail } from "./store";
import type { Lengan, MaklonPO, MaterialClaimHistory, MaterialPO, ProductionBatch, RawMaterialInvoice } from "./types";

/** Safety material (owner 2026-12-16): percobaan di Konveksi Makassar dulu. */
export const SAFETY_STOCK_VENDORS = ["MKS"];
export const isSafetyStockVendor = (vendorId?: string | null) => !!vendorId && SAFETY_STOCK_VENDORS.includes(vendorId);

export type SafetyStage = "Belum dikirim" | "Dikirim" | "Diterima";
/** "MRP" = milik MRP pemesannya, "Safety" = ditahan PPIC, "Disematkan" = dipakai untuk MRP lain. */
export type SafetyStatus = "MRP" | "Safety" | "Disematkan";

export type SafetyRollRow = {
  key: string;
  invoiceId: string;
  noInvoice: string;
  supplier: string;
  mrpId: string;
  warna: string;
  lengan: Lengan;
  rollIndex: number;
  beratKg: number;
  codeRoll: string;
  stage: SafetyStage;
  status: SafetyStatus;
  targetMrpId?: string;
  reason?: string;
  by?: string;
  at?: string;
};

/** Roll kain satu vendor yang BELUM masuk resting: sudah punya PV, entah belum dikirim, sedang dikirim, atau sudah diterima. */
export function safetyRollRows(vendorId: string, invoices: RawMaterialInvoice[], batches: ProductionBatch[], claims: MaterialClaimHistory[]): SafetyRollRow[] {
  const used = new Set(batches.filter((b) => b.vendorProduksi === vendorId && b.codeRoll).map((b) => b.warna + "|" + b.codeRoll));
  // Sesi resting lama tanpa code roll tidak bisa ditelusuri ke roll tertentu: dikurangkan sebagai jumlah per MRP + warna.
  const untraced = new Map<string, number>();
  for (const b of batches)
    if (b.vendorProduksi === vendorId && !b.codeRoll) untraced.set(b.mrpId + "|" + b.warna, (untraced.get(b.mrpId + "|" + b.warna) ?? 0) + b.qtyRoll);
  const returned = new Set(claims.filter((c) => c.resolutionKind === "RETUR_REORDER" && c.resolvedAt).map((c) => `${c.invoiceId}|${c.warna}|${c.lengan}|${c.rollIndex}`));

  const out: SafetyRollRow[] = [];
  for (const inv of invoices) {
    if (inv.destinationVendor !== vendorId) continue;
    for (const c of inv.colorEntries) {
      const colorKey = c.warna + "|" + c.lengan;
      c.rolls.forEach((kg, idx) => {
        const key = `${inv.id}|${colorKey}|${idx}`;
        if (returned.has(key)) return;
        const arrival = inv.rollArrivals[colorKey]?.[idx];
        const codeRoll = inv.rollReceipts[colorKey]?.[idx]?.codeRoll ?? arrival?.codeRoll ?? c.codeRolls?.[idx] ?? "";
        if (codeRoll && used.has(c.warna + "|" + codeRoll)) return;
        const alloc = inv.rollSafety?.[colorKey]?.[idx] ?? undefined;
        if (!alloc) {
          const k = inv.mrpId + "|" + c.warna;
          const n = untraced.get(k) ?? 0;
          if (n > 0 && arrival) {
            untraced.set(k, n - 1);
            return;
          }
        }
        out.push({
          key,
          invoiceId: inv.id,
          noInvoice: inv.noInvoiceVendor?.trim() || inv.id,
          supplier: inv.supplier,
          mrpId: inv.mrpId,
          warna: c.warna,
          lengan: c.lengan,
          rollIndex: idx,
          beratKg: kg,
          codeRoll,
          stage: arrival ? "Diterima" : inv.status === "INVOICED" || inv.status === "PAID" ? "Belum dikirim" : "Dikirim",
          status: !alloc ? "MRP" : alloc.targetMrpId ? "Disematkan" : "Safety",
          targetMrpId: alloc?.targetMrpId,
          reason: alloc?.reason,
          by: alloc?.by,
          at: alloc?.at,
        });
      });
    }
  }
  return out;
}

export type OrderedRow = { key: string; poId: string; mrpId: string; supplier: string; warna: string; lengan: Lengan; rolls: number };

/** Roll yang masih berupa pesanan (PO Material belum ada PV): belum punya berat atau nomor, jadi hanya ditampilkan sebagai jumlah. */
export function orderedRollRows(vendorId: string, materialPOs: MaterialPO[]): OrderedRow[] {
  const out: OrderedRow[] = [];
  for (const p of materialPOs) {
    if (p.vendorProduksi !== vendorId || p.status === "CANCELLED") continue;
    for (const c of p.colorBreakdown) {
      const rolls = c.rollCount - (p.invoicedByColor[c.warna + "|" + c.lengan] ?? 0);
      if (rolls > 0.001) out.push({ key: `${p.id}|${c.warna}|${c.lengan}`, poId: p.id, mrpId: p.mrpId, supplier: p.supplier, warna: c.warna, lengan: c.lengan, rolls });
    }
  }
  return out;
}

/** Sisa jatah roll satu warna di aduan pola MRP tujuan = roll aduan - sudah di-resting - roll safety yang sudah disematkan tetapi belum di-resting. */
export function safetyQuotaLeft(vendorId: string, mrpId: string, warna: string, mrpDetails: MrpDetail[], batches: ProductionBatch[], invoices: RawMaterialInvoice[]): number {
  const detail = mrpDetails.find((d) => d.mrp.id === mrpId);
  if (!detail) return 0;
  const need = detail.aduanRows.filter((a) => a.vendor === vendorId && a.warna === warna).reduce((s, a) => s + Math.ceil(a.qtyRoll), 0);
  if (need <= 0) return 0;
  const mine = batches.filter((b) => b.mrpId === mrpId && b.vendorProduksi === vendorId && b.warna === warna);
  const rested = mine.reduce((s, b) => s + b.qtyRoll, 0);
  const codes = new Set(mine.map((b) => b.codeRoll).filter(Boolean));
  let waiting = 0;
  for (const inv of invoices) {
    if (inv.destinationVendor !== vendorId || !inv.rollSafety) continue;
    for (const c of inv.colorEntries) {
      if (c.warna !== warna) continue;
      const colorKey = c.warna + "|" + c.lengan;
      c.rolls.forEach((_, idx) => {
        if (!inv.rollSafety?.[colorKey]?.[idx] || rollOwnerMrpId(inv, colorKey, idx) !== mrpId) return;
        const code = inv.rollReceipts[colorKey]?.[idx]?.codeRoll ?? inv.rollArrivals[colorKey]?.[idx]?.codeRoll;
        if (!code || !codes.has(code)) waiting++;
      });
    }
  }
  return Math.max(0, need - rested - waiting);
}

/** MRP yang bisa menerima roll safety terpilih: PO Produksi vendor itu disetujui dan belum ditutup, dan sisa jatah tiap warna cukup. */
export function safetyTargetMrps(
  vendorId: string,
  selected: SafetyRollRow[],
  mrpDetails: MrpDetail[],
  maklonPOs: MaklonPO[],
  batches: ProductionBatch[],
  invoices: RawMaterialInvoice[]
): { mrpId: string; label: string }[] {
  if (selected.length === 0) return [];
  const perWarna = new Map<string, number>();
  for (const r of selected) perWarna.set(r.warna, (perWarna.get(r.warna) ?? 0) + 1);
  const open = new Set(maklonPOs.filter((p) => p.vendorProduksi === vendorId && (p.approved || p.earlyRelease) && !p.closedAt).map((p) => p.mrpId));
  const out: { mrpId: string; label: string }[] = [];
  for (const mrpId of open) {
    const quotas = Array.from(perWarna, ([warna, n]) => ({ warna, n, left: safetyQuotaLeft(vendorId, mrpId, warna, mrpDetails, batches, invoices) }));
    if (quotas.every((q) => q.left >= q.n)) out.push({ mrpId, label: `${mrpId} (${quotas.map((q) => `${q.warna}: sisa jatah ${q.left}`).join(", ")})` });
  }
  return out.sort((a, b) => a.mrpId.localeCompare(b.mrpId, "id-ID", { numeric: true }));
}
