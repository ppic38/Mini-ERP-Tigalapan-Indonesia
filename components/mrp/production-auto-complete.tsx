"use client";

import { useEffect, useRef, useState } from "react";
import { useMrpStore } from "@/lib/mrp/store";
import { useVendorProduction } from "@/lib/mrp/useVendorProduction";
import { useSysadminMode } from "@/lib/shell/use-sysadmin-mode";
import { autoFinalCandidates, completeOpenRolls, fgAutoConfirmCandidates } from "@/lib/mrp/derive";

/** Penyelesaian otomatis produksi vendor (owner 2026-12-11), dipasang sekali di halaman Produksi portal vendor (tidak tergantung tab yang
 *  terbuka, tidak menggambar apa pun). Urutannya sama dengan klik manual vendor, satu langkah per putaran data:
 *   1. roll terbuka yang Finish Good-nya sudah lengkap (termasuk size tambahan) ditutup -- completeOpenRolls;
 *   2. warna·lengan yang FG-nya 100% hasil cutting -> "Selesai Produksi" -- fgAutoConfirmCandidates;
 *   3. warna·lengan yang sudah Selesai Produksi dan rejectnya sudah tuntas (sisa 0 atau remark dikonfirmasi) -> Final Produksi, supaya tim
 *      internal (Monitor Ops, status ONTIME/DELAY) melihatnya selesai -- autoFinalCandidates. Tanggal Final = aktivitas produksi terakhir
 *      grup itu (autoFinalizeProductionGroupAction), bukan hari ini.
 *  Berlaku untuk semua MRP vendor ini. Tidak jalan di Mode Sysadmin. Tiap roll/grup dicoba sekali per halaman; kalau server menolak, galat
 *  hanya dicatat di console dan tombol manual tetap ada. */
export function ProductionAutoComplete({ vendorId }: { vendorId: string }) {
  const sysadmin = useSysadminMode();
  const { productionBatches, productionResults, productionGroupMeta } = useVendorProduction(vendorId);
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const rawInvoices = useMrpStore((s) => s.invoices);
  const resolutions = useMrpStore((s) => s.materialClaimResolutions);
  const returRequests = useMrpStore((s) => s.materialClaimReturRequests);
  const returDeliveries = useMrpStore((s) => s.materialClaimReturDeliveries);
  const returReceipts = useMrpStore((s) => s.materialClaimReturReceipts);
  const replacements = useMrpStore((s) => s.materialClaimReplacements);
  const acceptances = useMrpStore((s) => s.materialClaimAcceptances);
  const closeProductionBatch = useMrpStore((s) => s.closeProductionBatch);
  const confirmFgDone = useMrpStore((s) => s.confirmFgDone);
  const autoFinalizeProductionGroup = useMrpStore((s) => s.autoFinalizeProductionGroup);

  const tried = useRef<Set<string>>(new Set());
  const running = useRef(false);
  // Dinaikkan sesudah satu putaran selesai, supaya langkah berikutnya dihitung ulang walau data berubah saat putaran masih berjalan.
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (sysadmin || !vendorId || running.current) return;
    const fresh = <T,>(items: T[], key: (x: T) => string) => items.filter((x) => !tried.current.has(key(x)));
    type Step = { key: string; run: () => Promise<void> };
    let steps: Step[] = fresh(completeOpenRolls(vendorId, productionBatches, productionGroupMeta), (b) => "roll:" + b.id).map((b) => ({
      key: "roll:" + b.id,
      run: () => closeProductionBatch(b.id, { ...(b.fgSizeQty ?? {}) }, { ...(b.fgSizeQty ?? {}) }),
    }));
    if (steps.length === 0) {
      steps = fresh(fgAutoConfirmCandidates(vendorId, rawInvoices, productionBatches, productionGroupMeta), (c) => "fg:" + c.groupKey).map((c) => ({
        key: "fg:" + c.groupKey,
        run: () => confirmFgDone(c.groupKey, c.mrpId, vendorId, c.warna, c.lengan),
      }));
    }
    if (steps.length === 0) {
      const claims = { resolutions, returRequests, returDeliveries, returReceipts, replacements, acceptances };
      steps = fresh(autoFinalCandidates(vendorId, mrpDetails, rawInvoices, productionBatches, productionResults, productionGroupMeta, claims), (c) => "final:" + c.groupKey).map(
        (c) => ({ key: "final:" + c.groupKey, run: () => autoFinalizeProductionGroup(c.groupKey, c.mrpId, vendorId, c.warna, c.lengan) })
      );
    }
    if (steps.length === 0) return;
    for (const s of steps) tried.current.add(s.key);
    running.current = true;
    void (async () => {
      for (const s of steps) {
        try {
          await s.run();
        } catch (e) {
          console.warn("Penyelesaian produksi otomatis gagal untuk", s.key, e);
        }
      }
      running.current = false;
      setTick((t) => t + 1);
    })();
  }, [
    tick,
    sysadmin,
    vendorId,
    mrpDetails,
    rawInvoices,
    productionBatches,
    productionResults,
    productionGroupMeta,
    resolutions,
    returRequests,
    returDeliveries,
    returReceipts,
    replacements,
    acceptances,
    closeProductionBatch,
    confirmFgDone,
    autoFinalizeProductionGroup,
  ]);

  return null;
}
