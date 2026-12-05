import type { VendorInvoice, VendorInvoiceAdjustment, VendorInvoiceMrpPayment } from "./types";

// Pembayaran invoice vendor produksi PER MRP (migration 0096, owner 2026-12-05): vendor membuat satu invoice gabungan beberapa MRP,
// Finance membayarnya per MRP. Fungsi murni, dipakai layar dan server. Invoice satu MRP menghasilkan satu bagian dengan nilai tingkat
// invoice, jadi pemanggil tidak perlu membedakan keduanya.

export type VendorInvoicePart = {
  invoiceId: string;
  mrpId: string;
  /** Kunci bayar / bukti: id invoice (satu MRP) atau "VINV-1|W43" (invoice multi-MRP). */
  key: string;
  split: boolean;
  qty: number;
  /** Nilai baris invoice MRP ini, sebelum denda / reward. */
  lineAmount: number;
  denda: number;
  temuan: number;
  reward: number;
  /** Yang harus dibayar untuk bagian ini. */
  amount: number;
  adjustments: VendorInvoiceAdjustment[];
  dueDate?: string;
  txnCreatedAt?: string;
  txnCreatedBy?: string;
  paid: boolean;
  paidAt?: string;
  paidBy?: string;
  buktiBayarAt?: string;
  buktiBayarFileName?: string;
  /** Kunci untuk mengambil file bukti. Invoice yang lunas sebelum pemisahan memakai bukti tingkat invoice (id saja). */
  proofKey: string;
  /** Masih ada denda / reward / temuan bernilai yang belum ditentukan MRP-nya (hanya invoice multi-MRP). */
  needsMrp: boolean;
};

export const PART_KEY_SEPARATOR = "|";

export function parsePartKey(key: string): { invoiceId: string; mrpId?: string } {
  const at = key.indexOf(PART_KEY_SEPARATOR);
  return at < 0 ? { invoiceId: key } : { invoiceId: key.slice(0, at), mrpId: key.slice(at + 1) };
}

export function vendorInvoiceMrpIds(inv: Pick<VendorInvoice, "lines">): string[] {
  return Array.from(new Set(inv.lines.map((l) => l.mrpId))).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

export function isSplitInvoice(inv: Pick<VendorInvoice, "lines">): boolean {
  return vendorInvoiceMrpIds(inv).length > 1;
}

/** Denda / reward / temuan yang nilainya memengaruhi tagihan. */
const hasValue = (a: VendorInvoiceAdjustment) => a.kind !== "TIDAK_ADA" && !!a.amount;

export function vendorInvoiceParts(inv: VendorInvoice): VendorInvoicePart[] {
  const mrpIds = vendorInvoiceMrpIds(inv);
  const split = mrpIds.length > 1;
  const ids = mrpIds.length > 0 ? mrpIds : [""];
  const rawAmount = ids.map((m) => inv.lines.filter((l) => !split || l.mrpId === m).reduce((s, l) => s + l.amount, 0));
  // Selisih antara total invoice dan jumlah baris (pembulatan / data lama) dibebankan ke bagian terakhir supaya jumlah bagian = total invoice.
  const diff = inv.netTagihan - rawAmount.reduce((s, n) => s + n, 0);
  const lineAmount = rawAmount.map((n, i) => (i === ids.length - 1 ? n + diff : n));
  const largest = lineAmount.reduce((best, n, i) => (n > lineAmount[best] ? i : best), 0);
  const adjustments = inv.adjustments ?? [];
  const assigned = (a: VendorInvoiceAdjustment) => !split || (!!a.mrpId && ids.includes(a.mrpId));
  const unassigned = adjustments.filter((a) => !assigned(a));

  return ids.map((mrpId, i) => {
    const key = split ? `${inv.id}${PART_KEY_SEPARATOR}${mrpId}` : inv.id;
    const row = split ? inv.mrpPayments?.find((p) => p.mrpId === mrpId) : undefined;
    // Tanpa baris per MRP: invoice satu MRP, atau invoice gabungan yang sudah lunas sebelum pemisahan.
    const fromInvoice = !split || (inv.status === "PAID" && !row?.paidAt);
    const paid = fromInvoice ? inv.status === "PAID" : !!row?.paidAt;
    // Penyesuaian yang belum ditentukan MRP-nya ditampilkan di bagian terbesar (dan menahan pembayaran, lihat needsMrp).
    const mine = adjustments.filter((a) => (split ? a.mrpId === mrpId : true)).concat(i === largest ? unassigned : []);
    const sum = (kind: VendorInvoiceAdjustment["kind"]) => mine.filter((a) => a.kind === kind).reduce((s, a) => s + a.amount, 0);
    const denda = sum("DENDA");
    const temuan = sum("TEMUAN_REJECT");
    const reward = sum("REWARD");
    // Baris per MRP (bila sudah ada) yang berlaku; kalau belum, jatuh tempo dan penanda transaksi tingkat invoice.
    const plan = row ?? inv;
    const settled = fromInvoice ? inv : row;
    return {
      invoiceId: inv.id,
      mrpId,
      key,
      split,
      qty: inv.lines.filter((l) => !split || l.mrpId === mrpId).reduce((s, l) => s + l.qty, 0),
      lineAmount: lineAmount[i],
      denda,
      temuan,
      reward,
      amount: lineAmount[i] + reward - denda - temuan,
      adjustments: mine,
      dueDate: plan.dueDate,
      txnCreatedAt: plan.txnCreatedAt,
      txnCreatedBy: plan.txnCreatedBy,
      paid,
      paidAt: paid ? settled?.paidAt : undefined,
      paidBy: paid ? settled?.paidBy : undefined,
      buktiBayarAt: paid ? settled?.buktiBayarAt : undefined,
      buktiBayarFileName: paid ? settled?.buktiBayarFileName : undefined,
      proofKey: fromInvoice ? inv.id : key,
      needsMrp: !paid && unassigned.some(hasValue),
    };
  });
}

export function vendorInvoicePart(inv: VendorInvoice, mrpId: string | undefined): VendorInvoicePart | undefined {
  const parts = vendorInvoiceParts(inv);
  return parts.length === 1 ? parts[0] : parts.find((p) => p.mrpId === mrpId);
}

/** Baris bayar per MRP sesudah `patch` diterapkan ke `mrpIds` (patch optimistic di browser). Baris yang belum ada dibuat membawa jatuh tempo
 *  dan penanda transaksi tingkat invoice, sama seperti yang dilakukan server. */
export function patchMrpPayments(inv: VendorInvoice, mrpIds: string[], patch: Partial<VendorInvoiceMrpPayment>): VendorInvoiceMrpPayment[] {
  return vendorInvoiceMrpIds(inv).map((mrpId) => {
    const row = inv.mrpPayments?.find((p) => p.mrpId === mrpId) ?? { mrpId, dueDate: inv.dueDate, txnCreatedAt: inv.txnCreatedAt, txnCreatedBy: inv.txnCreatedBy };
    return mrpIds.includes(mrpId) && !row.paidAt ? { ...row, ...patch } : row;
  });
}

/** Invoice "seolah hanya berisi MRP ini" (baris, total, penyesuaian, status bayar) -- dipakai untuk Proposal Pembayaran per MRP. */
export function vendorInvoicePartView(inv: VendorInvoice, mrpId: string): VendorInvoice {
  if (!isSplitInvoice(inv)) return inv;
  const part = vendorInvoicePart(inv, mrpId);
  if (!part) return inv;
  return {
    ...inv,
    lines: inv.lines.filter((l) => l.mrpId === mrpId),
    totalTagihan: part.lineAmount,
    netTagihan: part.lineAmount,
    adjustments: part.adjustments,
    status: part.paid ? "PAID" : inv.status === "PAID" ? "APPROVED" : inv.status,
    dueDate: part.dueDate,
    txnCreatedAt: part.txnCreatedAt,
    txnCreatedBy: part.txnCreatedBy,
    paidAt: part.paidAt,
    paidBy: part.paidBy,
    buktiBayarAt: part.buktiBayarAt,
    buktiBayarFileName: part.buktiBayarFileName,
    mrpPayments: undefined,
  };
}
