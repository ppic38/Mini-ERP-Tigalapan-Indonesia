import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { ADJUSTMENT_IMAGE_KIND, ADJUSTMENT_VIDEO_BUCKET, ADJUSTMENT_VIDEO_KIND } from "./adjustmentMedia";

/** Hapus file bukti item denda/temuan (baris attachment_files dan video di Storage). Best-effort: gagal membersihkan tidak menggagalkan penghapusan itemnya. */
export async function purgeAdjustmentEvidence(db: SupabaseClient, adjustmentIds: string[]): Promise<void> {
  if (adjustmentIds.length === 0) return;
  const kinds = [ADJUSTMENT_IMAGE_KIND, ADJUSTMENT_VIDEO_KIND];
  const { data } = await db.from("attachment_files").select("data_url").eq("kind", ADJUSTMENT_VIDEO_KIND).in("ref_id", adjustmentIds);
  const paths = (data ?? []).map((r) => r.data_url as string);
  if (paths.length > 0) await db.storage.from(ADJUSTMENT_VIDEO_BUCKET).remove(paths);
  await db.from("attachment_files").delete().in("kind", kinds).in("ref_id", adjustmentIds);
}

/** Sama, untuk semua item di beberapa invoice vendor. Dipanggil SEBELUM invoicenya dihapus (cascade menghapus baris itemnya). */
export async function purgeAdjustmentEvidenceOfInvoices(db: SupabaseClient, invoiceIds: string[]): Promise<void> {
  if (invoiceIds.length === 0) return;
  const { data } = await db.from("vendor_invoice_adjustments").select("id").in("vendor_invoice_id", invoiceIds);
  await purgeAdjustmentEvidence(db, (data ?? []).map((r) => r.id as string));
}
