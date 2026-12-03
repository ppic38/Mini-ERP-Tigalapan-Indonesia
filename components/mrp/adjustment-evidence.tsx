"use client";

import { Button } from "@/components/ui/button";
import { getAdjustmentEvidenceAction } from "@/lib/mrp/actions";
import { fillPreviewWindowMulti, openPreviewWindow } from "@/lib/mrp/clientFiles";
import type { VendorInvoiceAdjustment } from "@/lib/mrp/types";

/** Semua bukti satu item denda/temuan di tab baru. Tab dibuka SEBELUM await supaya tidak diblokir popup blocker. */
async function openEvidence(adjustmentId: string) {
  const win = openPreviewWindow();
  try {
    const res = await getAdjustmentEvidenceAction(adjustmentId);
    if (!res.ok) throw new Error(res.error);
    if (res.data.length === 0) throw new Error("Bukti belum ada.");
    if (!win) throw new Error("Tab baru diblokir browser. Izinkan pop-up untuk situs ini lalu klik lagi.");
    fillPreviewWindowMulti(win, res.data);
  } catch (err) {
    win?.close();
    window.alert("Gagal membuka bukti: " + (err instanceof Error ? err.message : String(err)));
  }
}

/** Tombol "Lihat bukti". Tidak ada file yang dimuat sebelum diklik; tanpa bukti = tidak tampil. */
export function EvidenceButton({ adjustment }: { adjustment: VendorInvoiceAdjustment }) {
  const images = adjustment.imageCount ?? 0;
  const videos = adjustment.videoCount ?? 0;
  if (images + videos === 0) return null;
  const parts = [images > 0 ? `${images} gambar` : "", videos > 0 ? `${videos} video` : ""].filter(Boolean).join(", ");
  return (
    <Button variant="ghost" size="xs" onClick={() => void openEvidence(adjustment.id)}>
      Lihat bukti ({parts})
    </Button>
  );
}
