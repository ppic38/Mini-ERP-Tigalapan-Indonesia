import type { SupabaseClient } from "@supabase/supabase-js";
import type { Lengan, VendorInvoice, VendorInvoiceAdjustmentKind, VendorInvoiceMrpPayment } from "./types";
import { isSplitInvoice, vendorInvoiceMrpIds } from "./vendorInvoiceParts";

// Pembantu server untuk pembayaran invoice vendor per MRP (migration 0096). BUKAN Server Action: hanya dipanggil dari actions.ts dan
// sysadminActions.ts sesudah pemeriksaan hak akses di sana.

export const PART_MIGRATION_MISSING = "Jalankan migration 0096 (pembayaran invoice vendor per MRP) di Supabase dulu.";

export function partTableError(message: string): string {
  return /vendor_invoice_mrp_|mrp_id/.test(message) && /does not exist|not find|schema cache/i.test(message) ? PART_MIGRATION_MISSING : message;
}

type Row = Record<string, unknown>;
const str = (v: unknown) => (v === null || v === undefined || v === "" ? undefined : String(v));

/** Invoice vendor dalam bentuk minimal yang dibutuhkan `vendorInvoiceParts` (baris, penyesuaian, baris bayar per MRP). Tabel per MRP hanya
 *  dibaca untuk invoice multi-MRP, jadi invoice satu MRP tetap jalan walau migration 0096 belum dijalankan. */
export async function loadVendorInvoicesForParts(db: SupabaseClient, ids: string[]): Promise<VendorInvoice[]> {
  const out = await Promise.all(
    ids.map(async (id): Promise<VendorInvoice | null> => {
      const [head, lines, adjs] = await Promise.all([
        db.from("vendor_invoices").select("*").eq("id", id).maybeSingle(),
        db.from("vendor_invoice_lines").select("*").eq("vendor_invoice_id", id),
        db.from("vendor_invoice_adjustments").select("*").eq("vendor_invoice_id", id),
      ]);
      const error = head.error ?? lines.error ?? adjs.error;
      if (error) throw new Error(error.message);
      if (!head.data) return null;
      const h = head.data as Row;
      const inv: VendorInvoice = {
        id,
        vendorProduksi: String(h.vendor_produksi),
        lines: ((lines.data ?? []) as Row[]).map((l) => ({
          mrpId: String(l.mrp_id),
          warna: String(l.warna),
          lengan: l.lengan as Lengan,
          qty: Number(l.qty),
          ratePerPc: Number(l.rate_per_pc),
          amount: Number(l.amount),
        })),
        adjustments: ((adjs.data ?? []) as Row[]).map((a) => ({
          id: String(a.id),
          kind: a.kind as VendorInvoiceAdjustmentKind,
          label: String(a.label),
          amount: Number(a.amount),
          addedAt: String(a.added_at),
          mrpId: str(a.mrp_id),
        })),
        totalTagihan: Number(h.total_tagihan),
        netTagihan: Number(h.net_tagihan),
        status: h.status as VendorInvoice["status"],
        submittedAt: String(h.submitted_at ?? ""),
        dueDate: str(h.due_date),
        txnCreatedAt: str(h.txn_created_at),
        txnCreatedBy: str(h.txn_created_by),
        paidAt: str(h.paid_at),
        paidBy: str(h.paid_by),
        buktiBayarAt: str(h.bukti_bayar_at),
        buktiBayarFileName: str(h.bukti_bayar_file_name),
      };
      if (isSplitInvoice(inv)) inv.mrpPayments = await readMrpPayments(db, id);
      return inv;
    })
  );
  return out.filter((i): i is VendorInvoice => i !== null);
}

export async function readMrpPayments(db: SupabaseClient, invoiceId: string): Promise<VendorInvoiceMrpPayment[]> {
  const { data, error } = await db.from("vendor_invoice_mrp_payments").select("*").eq("invoice_id", invoiceId);
  if (error) throw new Error(partTableError(error.message));
  return ((data ?? []) as Row[]).map((r) => ({
    mrpId: String(r.mrp_id),
    dueDate: str(r.due_date),
    txnCreatedAt: str(r.txn_created_at),
    txnCreatedBy: str(r.txn_created_by),
    paidAt: str(r.paid_at),
    paidBy: str(r.paid_by),
    buktiBayarAt: str(r.bukti_bayar_at),
    buktiBayarFileName: str(r.bukti_bayar_file_name),
  }));
}

/** Buat baris bayar untuk SEMUA MRP invoice yang belum punya, membawa jatuh tempo dan penanda transaksi tingkat invoice. Dipanggil sebelum
 *  mengubah satu bagian, supaya bagian lain tidak kehilangan nilai yang sudah ada. Baris yang sudah ada tidak disentuh. */
export async function seedMrpPaymentRows(db: SupabaseClient, inv: VendorInvoice): Promise<void> {
  const rows = vendorInvoiceMrpIds(inv).map((mrpId) => ({
    invoice_id: inv.id,
    mrp_id: mrpId,
    due_date: inv.dueDate ?? null,
    txn_created_at: inv.txnCreatedAt ?? null,
    txn_created_by: inv.txnCreatedBy ?? null,
  }));
  const { error } = await db.from("vendor_invoice_mrp_payments").upsert(rows, { onConflict: "invoice_id,mrp_id", ignoreDuplicates: true });
  if (error) throw new Error(partTableError(error.message));
}

/** Invoice (dari daftar `ids`) yang sudah punya minimal satu bagian terbayar. Tabel belum ada (0096 belum dijalankan) = tidak ada. */
export async function invoicesWithPaidPart(db: SupabaseClient, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { data, error } = await db.from("vendor_invoice_mrp_payments").select("invoice_id").in("invoice_id", ids).not("paid_at", "is", null);
  if (error) {
    if (partTableError(error.message) === PART_MIGRATION_MISSING) return new Set();
    throw new Error(error.message);
  }
  return new Set(((data ?? []) as Row[]).map((r) => String(r.invoice_id)));
}
