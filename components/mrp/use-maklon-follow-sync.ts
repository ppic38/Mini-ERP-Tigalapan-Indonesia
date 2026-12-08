"use client";

import { useEffect, useMemo } from "react";
import { useMrpStore } from "@/lib/mrp/store";
import { maklonFollowCandidates } from "@/lib/mrp/poApproval";
import { syncMaklonPoApprovalsAction } from "@/lib/mrp/actions";

/** Kunci "PO Produksi|langkah|peran" yang sudah dicoba disusulkan di halaman ini. Disimpan di luar komponen supaya pindah tab / halaman approval tidak mengulang
 *  panggilan yang sama; muat ulang browser = dicoba lagi. */
const tried = new Set<string>();

/** Penyusulan persetujuan PO Produksi yang sudah berhak ikut PO Material (owner 2026-12-08): kalau data di layar menunjukkan ada PO Produksi yang tertahan padahal semua
 *  PO Material vendornya sudah melewati langkah yang sama (aturan di lib/mrp/poApproval.ts, `maklonFollowCandidates`), minta server menyusulkannya lalu segarkan data.
 *  Murni baca di browser; panggilan server hanya terjadi kalau ada yang perlu disusulkan. Galat (mis. Mode Sysadmin) diabaikan dan tidak diulang. */
export function useMaklonFollowSync(): void {
  const materialPOs = useMrpStore((s) => s.materialPOs);
  const maklonPOs = useMrpStore((s) => s.maklonPOs);
  const candidates = useMemo(() => maklonFollowCandidates(materialPOs, maklonPOs), [materialPOs, maklonPOs]);
  useEffect(() => {
    const fresh = candidates.keys.filter((k) => !tried.has(k));
    if (fresh.length === 0) return;
    for (const k of fresh) tried.add(k);
    syncMaklonPoApprovalsAction(candidates.mrpIds)
      .then((n) => {
        if (n > 0) void useMrpStore.getState().refresh();
      })
      .catch(() => {});
  }, [candidates]);
}
