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
  /** True kalau roll ini sudah dikeluarkan dari rasio MRP asal. */
  originCut: boolean;
  /** Terisi selama jatah warna ini belum penuh: vendor boleh memilih roll ini atau roll lain sewarna sebanyak jatah tersebut. */
  openQuota?: number;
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
          originCut: !!alloc?.originCut,
          reason: alloc?.reason,
          by: alloc?.by,
          at: alloc?.at,
        });
      });
    }
  }
  // Safety "mengambang": selama masih ada roll tak bertanda di warna itu, code roll bertanda belum pasti jadi safety.
  const groupOf = (r: SafetyRollRow) => r.mrpId + "|" + r.warna;
  const open = new Map<string, number>();
  for (const r of out) if (r.status === "MRP") open.set(groupOf(r), (open.get(groupOf(r)) ?? 0) + 1);
  const held = new Set(out.filter((r) => r.status === "Safety").map(groupOf));
  for (const r of out) if (r.status !== "Disematkan" && held.has(groupOf(r))) r.openQuota = open.get(groupOf(r));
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

/** MRP tujuan roll stok: PO Produksi vendor itu disetujui dan belum ditutup. Roll stok adalah TAMBAHAN, jadi tidak perlu sisa jatah. */
export function safetyTargetMrps(vendorId: string, maklonPOs: MaklonPO[]): string[] {
  const open = maklonPOs.filter((p) => p.vendorProduksi === vendorId && !p.isFob && (p.approved || p.earlyRelease) && !p.closedAt).map((p) => p.mrpId);
  return Array.from(new Set(open)).sort((a, b) => a.localeCompare(b, "id-ID", { numeric: true }));
}
