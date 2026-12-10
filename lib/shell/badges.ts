import {
  availableFgToShip,
  type ClaimResolutionDicts,
  cumulativeSizeQtyForGroup,
  cutWarnaLenganGroups,
  cuttingSizesForGroup,
  invoiceableMrpIds,
  invoiceAwaitingPayment,
  vendorInvoicePaymentStatus,
  invoiceFullyArrived,
  onlyVendor,
  isBillableKoliItem,
  maklonPoInvoiceLockedBy,
  materialClaimsList,
  mrpIdsWithClosedRolls,
  mrpIdsWithRemainingReject,
  mrpIdsWithUnpackedFg,
  pendingWeighRollsCount,
  productionYieldAlertsList,
  warehouseReceivableGroupsCached,
  warnaLenganGroupsWithFg,
  rollRemainingBySizeForMrp,
} from "@/lib/mrp/derive";
import { poApprovalState, scmMayActAtStep, type ApprovalRole } from "@/lib/mrp/poApproval";
import type { MrpDetail } from "@/lib/mrp/store";
import type { EkspedisiRateRow, HargaMaklonRow, ItemSellingPriceRow } from "@/lib/mrp/masterData";
import type { DeliveryKoli, MaklonInvoice, MaklonPO, MaterialPO, Mrp, ProductionBatch, ProductionGroupMeta, ProductionResult, ProductionYieldResolution, RawMaterialInvoice, ShippableKind, VendorInvoice, WarehouseReceipt } from "@/lib/mrp/types";

/** Minimal shape yang dibutuhkan dari `MrpDetail` — dideklarasikan lokal (bukan import
 *  dari lib/mrp/store) supaya lib/shell tidak bergantung ke store, cukup ke bentuk datanya. */
type MrpPoSentShape = { poSent: boolean; ppicApproval: string };

/** Helper murni untuk menghitung badge count "item pending yang butuh aksi user" per
 *  menu/sub-tab — dihitung langsung dari data store (bukan dari `notifications[]`).
 *  Definisi "pending" di sini konsisten dengan logic existing di tiap halaman terkait. */

// Item 3 (feedback batch 2026-09-05): marker teks polos di label <option> dropdown "pilih MRP" --
// SEMUA 8 call site di bawah pakai <select><option> NATIF (tidak ada komponen dropdown custom di
// file-file itu), jadi badge/pill JSX tidak mungkin dipasang di sana (browser strip apa pun
// selain teks di dalam <option>). n<=0 -> string kosong (tidak menambah apa pun ke label).
export function pendingMarker(n: number, noun = "belum selesai"): string {
  return n > 0 ? ` — ⚠ ${n} ${noun}` : "";
}

// Matriks Approval PO (migration 0055): badge Finance hanya menghitung PO yang SEDANG GILIRAN Finance
// (langkah FAT Manager) -- PO yang masih menunggu Procurement/SCM/GM tidak dihitung; PO lama (tanpa
// level) tetap dihitung seperti dulu.
export function countPendingMaterialPO(materialPOs: MaterialPO[]): number {
  return materialPOs.filter((p) => p.status !== "CANCELLED" && !p.approved && poApprovalState(p).pendingRoles.includes("finance")).length;
}

/** Jumlah PO (Material + Produksi) yang sedang menunggu approval `role` -- badge menu "Approval PO". */
export function countPoPendingForRole(role: ApprovalRole, materialPOs: MaterialPO[], maklonPOs: MaklonPO[], scmUsername?: string | null): number {
  // Portal SCM dibedakan per username (scm02 = Asisten Manager L2, scm01 = SCM Manager L3): hanya hitung PO yang giliran jabatan akun ini.
  const waiting = (p: MaterialPO | MaklonPO) => {
    const st = poApprovalState(p);
    return st.pendingRoles.includes(role) && (role !== "scm" || scmMayActAtStep(scmUsername, st.currentStep));
  };
  return materialPOs.filter((p) => p.status !== "CANCELLED" && !p.approved && waiting(p)).length + maklonPOs.filter((p) => !p.approved && waiting(p)).length;
}

/** PO yang approval-nya MASIH BERJALAN: belum tuntas di semua level (menunggu langkah siapa pun, atau ditolak dan belum diajukan ulang). Dipakai badge menu
 *  "PO Approval" dan badge tab PO Material / PO Produksi di semua modul penyetuju (Procurement, SCM, Finance, GM), supaya badge tetap ada selama masih ada PO
 *  yang belum selesai, bukan hanya saat giliran role itu (owner 2026-11-02). `type` mempersempit ke satu jenis PO. */
export function countPoInProgress(materialPOs: MaterialPO[], maklonPOs: MaklonPO[], type?: "MATERIAL" | "MAKLON"): number {
  const material = type === "MAKLON" ? 0 : materialPOs.filter((p) => p.status !== "CANCELLED" && !p.approved && !poApprovalState(p).approved).length;
  const maklon = type === "MATERIAL" ? 0 : maklonPOs.filter((p) => !p.closedAt && !p.approved && !poApprovalState(p).approved).length;
  return material + maklon;
}

/** PO yang DITOLAK dan menunggu diajukan ulang Procurement. */
export function countPoRejected(materialPOs: MaterialPO[], maklonPOs: MaklonPO[]): number {
  return materialPOs.filter((p) => p.status !== "CANCELLED" && !p.approved && poApprovalState(p).rejected).length + maklonPOs.filter((p) => !p.approved && poApprovalState(p).rejected).length;
}

/** Item 3.2 — scoping 1 MRP dari countPendingMaterialPO di atas, dipakai marker dropdown "pilih
 *  MRP" di components/finance/po-material-panel.tsx. */
export function countPendingMaterialPoForMrp(mrpId: string, materialPOs: MaterialPO[]): number {
  return materialPOs.filter((p) => p.mrpId === mrpId && p.status !== "CANCELLED" && !p.approved && poApprovalState(p).pendingRoles.includes("finance")).length;
}

export function countPendingMaklonPO(maklonPOs: MaklonPO[]): number {
  return maklonPOs.filter((p) => !p.approved && poApprovalState(p).pendingRoles.includes("finance")).length;
}

export function countPoApprovalTotal(materialPOs: MaterialPO[], maklonPOs: MaklonPO[]): number {
  return countPendingMaterialPO(materialPOs) + countPendingMaklonPO(maklonPOs);
}

export function countPaymentMaterialReady(invoices: RawMaterialInvoice[]): number {
  return invoices.filter(invoiceAwaitingPayment).length;
}

export function countPaymentMaklonReady(vendorInvoices: VendorInvoice[]): number {
  return vendorInvoices.filter((i) => i.status === "APPROVED").length;
}

export function countPaymentTotal(invoices: RawMaterialInvoice[], vendorInvoices: VendorInvoice[]): number {
  return countPaymentMaterialReady(invoices) + countPaymentMaklonReady(vendorInvoices);
}

/** MRP yang SUDAH disetujui SCM tapi belum dibuatkan PO -- HARUS konsisten dengan filter
 *  `selectable` di app/procurement/po-approval/page.tsx (dulu badge ini cuma cek `!poSent`,
 *  jadi ikut menghitung MRP yang masih menunggu approval SCM / ditolak, padahal MRP itu belum
 *  bisa dipilih sama sekali di dropdown halaman itu -- badge jadi nyala tanpa ada yang bisa
 *  ditindaklanjuti). */
export function countMrpWithoutPO(mrpDetails: MrpPoSentShape[]): number {
  return mrpDetails.filter((d) => !d.poSent && d.ppicApproval === "PPIC_APPROVED").length;
}

/** Item 3.2 — bukan scoping dari countMrpWithoutPO di atas (beda dimensi: itu MENGHITUNG MRP,
 *  ini menghitung baris material TANPA vendor DI DALAM satu MRP) tapi predikat yang sama persis
 *  dengan gate nyata "Kirim PO ke Finance" di halaman itu (`allMaterialAssigned`,
 *  app/procurement/po-approval/page.tsx) — inilah yang benar-benar memblokir MRP itu di sini.
 *  Baris qtyRoll 0 (warna+lengan placeholder, tidak ada yang dipesan) dikecualikan, sama seperti
 *  di allMaterialAssigned -- supaya badge ini tidak nyala gara-gara warna yang memang kosong. */
export function countMaterialRowsWithoutSupplierForMrp(detail: Pick<MrpDetail, "materialRows">): number {
  return detail.materialRows.filter((m) => m.qtyRoll > 0 && !m.supplier).length;
}

/** MRP dari PPIC yang masih menunggu approval SCM sebelum boleh diproses Procurement — badge
 *  menu "Approval MRP" di role SCM (lihat ppicApproval di lib/mrp/store.ts). */
export function countMrpAwaitingScmApproval(mrpDetails: { ppicApproval: string }[]): number {
  return mrpDetails.filter((d) => d.ppicApproval === "WAITING_PPIC_APPROVAL").length;
}

/** PO material yang sudah disetujui Finance tapi masih ada sisa roll belum diinvoice —
 *  konsisten dengan `openPOs` di halaman Paying Voucher (Invoice). */
export function countMaterialPOsAwaitingInvoice(materialPOs: MaterialPO[]): number {
  return materialPOs.filter((po) => po.status !== "CANCELLED" && (po.approved || po.earlyRelease) && po.invoicedRolls < po.rollCount).length;
}

/** Invoice vendor produksi yang baru disubmit vendor, menunggu direview Procurement. */
export function countVendorInvoicesAwaitingReview(vendorInvoices: VendorInvoice[]): number {
  return vendorInvoices.filter((i) => i.status === "SUBMITTED").length;
}

/** Invoice maklon yang menunggu approval Finance. */
export function countMaklonInvoicesAwaitingApproval(maklonInvoices: MaklonInvoice[]): number {
  return maklonInvoices.filter((i) => i.status === "SUBMITTED").length;
}

/** Invoice material yang sudah dibayar Finance (PAID) tapi belum di-set tanggal delivery-nya
 *  oleh Procurement — inilah yang memunculkan tombol "Set Delivery" di Material Tracking. */
export function countMaterialInvoicesReadyForDelivery(invoices: RawMaterialInvoice[]): number {
  return invoices.filter((i) => i.status === "PAID" && !i.deliveredAt).length;
}

/** Klaim selisih berat (di luar toleransi) yang belum ditindaklanjuti Procurement — lihat
 *  halaman Klaim Material. */
export function countMaterialClaimsUnresolved(invoices: RawMaterialInvoice[], resolutions: Record<string, unknown>): number {
  return materialClaimsList(invoices).filter((c) => !resolutions[c.key]).length;
}

// ---- Vendor Produksi (portal eksternal) --------------------------------------------------

/** MRP/batch yang butuh aksi di halaman Produksi (tab Cutting & Reject — FG/Rework murni
 *  entri progres berkelanjutan, tidak dihitung supaya badge tidak nyala terus-menerus selama
 *  produksi berjalan normal):
 *  - Roll yang sudah diterima (Good Receive) tapi belum ditimbang di Cutting (belum jadi batch
 *    sama sekali, jadi tidak kelihatan dari productionBatches — lihat pendingWeighRollsCount).
 *  - Batch yang sudah masuk masa resting tapi belum di-"Update ke Cutting" (aksi nyata di tab Cutting).
 *  - MRP dengan sisa reject yang belum di-rework (aksi nyata di tab Reject/Rework). */
export function countVendorProduksiActionable(
  vendorId: string,
  productionBatches: ProductionBatch[],
  productionResults: ProductionResult[],
  invoices: RawMaterialInvoice[],
  productionGroupMeta: ProductionGroupMeta[],
  claimDicts: ClaimResolutionDicts = {},
  maklonPOs?: MaklonPO[]
): number {
  const awaitingWeigh = pendingWeighRollsCount(vendorId, invoices, productionBatches, undefined, claimDicts, maklonPOs);
  const awaitingCuttingUpdate = productionBatches.filter((b) => b.vendorProduksi === vendorId && !b.cuttingAt).length;
  const mrpWithRemainingReject = mrpIdsWithRemainingReject(vendorId, productionBatches, productionResults, productionGroupMeta).length;
  return awaitingWeigh + awaitingCuttingUpdate + mrpWithRemainingReject;
}

/** Roll yang sudah diterima tapi belum ditimbang, plus batch yang sudah masuk masa resting
 *  tapi belum di-"Update ke Cutting" — badge tab Cutting. */
export function countCuttingAwaitingUpdate(
  vendorId: string,
  productionBatches: ProductionBatch[],
  invoices: RawMaterialInvoice[],
  claimDicts: ClaimResolutionDicts = {},
  maklonPOs?: MaklonPO[]
): number {
  const awaitingWeigh = pendingWeighRollsCount(vendorId, invoices, productionBatches, undefined, claimDicts, maklonPOs);
  const awaitingCuttingUpdate = productionBatches.filter((b) => b.vendorProduksi === vendorId && !b.cuttingAt).length;
  return awaitingWeigh + awaitingCuttingUpdate;
}

/** Item 3.2 — scoping 1 MRP dari countCuttingAwaitingUpdate di atas, dipakai marker dropdown
 *  "pilih MRP" di components/mrp/production-cutting-tab.tsx. **Post-Tester-round-1 fix:** harus
 *  pakai `pendingWeighRollsCount(vendorId, invoices, productionBatches, mrpId)` (di-scope lewat
 *  parameter `mrpId` baru), BUKAN `pendingWeighRolls(...).length` — yang terakhir cuma menghitung
 *  roll yang belum pernah ditimbang/lagi diklaim, dan salah melewatkan roll "sudah ditimbang tapi
 *  belum dikonfirmasi" yang justru dihitung oleh `countCuttingAwaitingUpdate` di atas. Dengan
 *  bug lama, badge tab bisa nyala (mis. 1) sementara marker dropdown untuk MRP yang sama diam
 *  di 0. */
export function countCuttingAwaitingUpdateForMrp(
  mrpId: string,
  vendorId: string,
  productionBatches: ProductionBatch[],
  invoices: RawMaterialInvoice[],
  claimDicts: ClaimResolutionDicts = {},
  maklonPOs?: MaklonPO[]
): number {
  const awaitingWeigh = pendingWeighRollsCount(vendorId, invoices, productionBatches, mrpId, claimDicts, maklonPOs);
  const awaitingCuttingUpdate = productionBatches.filter((b) => b.mrpId === mrpId && b.vendorProduksi === vendorId && !b.cuttingAt).length;
  return awaitingWeigh + awaitingCuttingUpdate;
}

/** Warna/lengan yang sudah tercutting tapi belum ditandai "Done Produksi" — masih terbuka untuk
 *  input Finish Good/Reject. Dipakai badge tab Finish Good & Reject (sinyal sama: kedua tab itu
 *  aksinya sama-sama "input data produksi" selama grup belum ditutup). */
type GroupGap = { groupKey: string; totalTarget: number; totalFg: number; sisaReject: number; fgConfirmed: boolean; done: boolean; remarked: boolean };

function productionGroupGaps(
  vendorId: string,
  productionBatches: ProductionBatch[],
  productionResults: ProductionResult[],
  productionGroupMeta: ProductionGroupMeta[],
  mrpDetails: MrpDetail[],
  // Item 3: filter opsional supaya versi per-MRP (dipakai marker "belum selesai" di dropdown
  // "pilih MRP") bisa REUSE fungsi ini langsung alih-alih menduplikasi loopnya -- kalau di-isi,
  // cuma MRP itu yang dihitung (bukan semua MRP milik vendor).
  onlyMrpId?: string
): GroupGap[] {
  // Satu warna·lengan bisa dikerjakan beberapa vendor: hitung hanya data vendor ini.
  productionBatches = onlyVendor(productionBatches, vendorId);
  productionResults = onlyVendor(productionResults, vendorId);
  productionGroupMeta = onlyVendor(productionGroupMeta, vendorId);
  const mrpIds = Array.from(new Set(productionBatches.filter((b) => b.vendorProduksi === vendorId && b.cuttingAt && (!onlyMrpId || b.mrpId === onlyMrpId)).map((b) => b.mrpId)));
  const out: GroupGap[] = [];
  for (const mrpId of mrpIds) {
    for (const g of warnaLenganGroupsWithFg(mrpId, vendorId, productionBatches, productionResults)) {
      const groupKey = mrpId + "|" + g.warna + "|" + g.lengan;
      // Target dari hasil CUTTING AKTUAL (bukan rencana MRP) -- konsisten dengan
      // production-result-panel.tsx & confirmFgDoneAction, supaya badge ini tidak ikut
      // menghitung selisih rencana-vs-cutting sebagai "kekurangan Finish Good" yang sebetulnya
      // bukan (lihat catatan di cuttingSizesForGroup, lib/mrp/derive.ts).
      const target = cuttingSizesForGroup(mrpId, g.warna, g.lengan, mrpDetails, productionBatches);
      const totalTarget = Object.values(target).reduce((a, b) => a + b, 0);
      const totalFg = Object.values(cumulativeSizeQtyForGroup(groupKey, "FG", productionResults)).reduce((a, b) => a + b, 0);
      const sisaReject = Object.values(cumulativeSizeQtyForGroup(groupKey, "REJECT", productionResults)).reduce((a, b) => a + b, 0);
      const meta = productionGroupMeta.find((m) => m.groupKey === groupKey);
      out.push({ groupKey, totalTarget, totalFg, sisaReject, fgConfirmed: !!meta?.fgConfirmedAt, done: !!meta?.doneAt, remarked: !!meta?.remarkSisaReject?.trim() });
    }
  }
  return out;
}

/** Warna/lengan yang Finish Good-nya belum menutup seluruh target cutting DAN belum "Selesai
 *  Produksi" (tahap 1, tab Finish Good) — badge tab Finish Good. Begitu fg-confirmed, tidak ada
 *  lagi yang bisa diinput di tab ini, jadi badge berhenti nyala meski masih ada selisih (itu
 *  sudah jadi tanggung jawab reject/rework). */
export function countFgShortfallGroups(
  vendorId: string,
  productionBatches: ProductionBatch[],
  productionResults: ProductionResult[],
  productionGroupMeta: ProductionGroupMeta[],
  mrpDetails: MrpDetail[]
): number {
  return productionGroupGaps(vendorId, productionBatches, productionResults, productionGroupMeta, mrpDetails).filter((g) => !g.fgConfirmed && g.totalFg < g.totalTarget).length;
}

/** Item 3.2 — scoping 1 MRP dari countFgShortfallGroups di atas, dipakai marker dropdown "pilih
 *  MRP" (kind="FG") di components/mrp/production-result-panel.tsx. */
export function countFgShortfallGroupsForMrp(
  mrpId: string,
  vendorId: string,
  productionBatches: ProductionBatch[],
  productionResults: ProductionResult[],
  productionGroupMeta: ProductionGroupMeta[],
  mrpDetails: MrpDetail[]
): number {
  return productionGroupGaps(vendorId, productionBatches, productionResults, productionGroupMeta, mrpDetails, mrpId).filter((g) => !g.fgConfirmed && g.totalFg < g.totalTarget).length;
}

/** Badge tab Reject — nyala begitu grup sudah "Selesai Produksi" di tab Finish Good (fg-confirmed,
 *  reject-nya baru benar-benar dihitung & tersimpan di titik itu -- lihat confirmFgDoneAction)
 *  DAN masih ada sisa reject yang belum dirework/dibuang ke sisa. Sebelum fg-confirmed, belum ada
 *  dasar bilang "reject perlu ditindak" -- angkanya belum tersimpan sama sekali. */
// BUG FIX (2026-09-09, live-verified): begitu grup dikunci Final Produksi (`g.done`), sisa reject
// yang tercatat memang sudah tidak bisa ditindak lagi (rework ditolak server begitu doneAt
// terisi) -- jadi tidak lagi dihitung "perlu aksi" di sini, sama seperti mrpIdsWithRemainingReject.
export function countRejectActionableGroups(
  vendorId: string,
  productionBatches: ProductionBatch[],
  productionResults: ProductionResult[],
  productionGroupMeta: ProductionGroupMeta[],
  mrpDetails: MrpDetail[]
): number {
  return productionGroupGaps(vendorId, productionBatches, productionResults, productionGroupMeta, mrpDetails).filter((g) => g.fgConfirmed && !g.done && g.sisaReject > 0 && !g.remarked).length;
}

/** Item 3.2 — scoping 1 MRP dari countRejectActionableGroups di atas, dipakai marker dropdown
 *  "pilih MRP" (kind="REJECT") di components/mrp/production-result-panel.tsx. */
export function countRejectActionableGroupsForMrp(
  mrpId: string,
  vendorId: string,
  productionBatches: ProductionBatch[],
  productionResults: ProductionResult[],
  productionGroupMeta: ProductionGroupMeta[],
  mrpDetails: MrpDetail[]
): number {
  return productionGroupGaps(vendorId, productionBatches, productionResults, productionGroupMeta, mrpDetails, mrpId).filter((g) => g.fgConfirmed && !g.done && g.sisaReject > 0 && !g.remarked).length;
}

/** Roll dengan alert yield <99% yang belum ditindaklanjuti — badge menu Yield Alert (portal
 *  internal Produksi). */
export function countProductionYieldUnresolved(
  productionBatches: ProductionBatch[],
  mrpDetails: MrpDetail[],
  productionYieldResolutions: Record<string, ProductionYieldResolution>
): number {
  return productionYieldAlertsList(productionBatches, mrpDetails, productionYieldResolutions).filter((r) => !r.resolved).length;
}

/** MRP dengan sisa reject yang belum di-rework — badge tab Rework. Grup yang sudah dikunci Final
 *  Produksi (`doneAt` terisi) dikecualikan oleh `mrpIdsWithRemainingReject` sendiri (lihat
 *  catatannya di lib/mrp/derive.ts) — rework memang sudah tidak mungkin lagi untuk grup begitu. */
export function countRemainingRework(
  vendorId: string,
  productionBatches: ProductionBatch[],
  productionResults: ProductionResult[],
  productionGroupMeta: ProductionGroupMeta[]
): number {
  return mrpIdsWithRemainingReject(vendorId, productionBatches, productionResults, productionGroupMeta).length;
}

/** Item 3.2 — scoping 1 MRP dari countRemainingRework di atas, dipakai marker dropdown "pilih
 *  MRP" di components/mrp/production-rework-tab.tsx. Beda unit dari counterpart-nya: di sini
 *  dihitung PER warna/lengan yang masih ada sisa reject (bukan per-MRP), sama dengan test di
 *  dalam mrpIdsWithRemainingReject (lihat lib/mrp/derive.ts). */
export function countRemainingRejectGroupsForMrp(
  mrpId: string,
  vendorId: string,
  productionBatches: ProductionBatch[],
  productionResults: ProductionResult[],
  productionGroupMeta: ProductionGroupMeta[]
): number {
  productionBatches = onlyVendor(productionBatches, vendorId);
  productionResults = onlyVendor(productionResults, vendorId);
  productionGroupMeta = onlyVendor(productionGroupMeta, vendorId);
  return cutWarnaLenganGroups(mrpId, vendorId, productionBatches).filter((g) => {
    const groupKey = mrpId + "|" + g.warna + "|" + g.lengan;
    // BUG FIX (2026-09-09): konsisten dengan mrpIdsWithRemainingReject/countRejectActionableGroups
    // -- grup yang sudah dikunci Final Produksi tidak lagi dihitung "perlu aksi" di sini juga,
    // supaya marker dropdown ini tidak nyala sendirian sementara badge tab sudah padam (lihat
    // catatan "Post-Tester-round-1 fix" di countCuttingAwaitingUpdateForMrp untuk pola yang sama).
    const gm = productionGroupMeta.find((m) => m.groupKey === groupKey);
    if (gm?.doneAt) return false;
    if (gm?.remarkSisaReject?.trim()) return false; // remark sudah dikonfirmasi = sudah ditangani
    const sisaReject = Object.values(cumulativeSizeQtyForGroup(groupKey, "REJECT", productionResults)).reduce((a, b) => a + b, 0);
    return sisaReject > 0;
  }).length;
}

/** Warna/lengan yang sudah "Selesai Produksi" di tab Finish Good (tahap 1, fg-confirmed) tapi
 *  belum ditandai "Selesai Produksi" di tab Final Produksi (tahap 2, final lock) — badge tab
 *  Final Produksi, sinyal "siap direview & ditutup final, tinggal Anda konfirmasi (rework dulu
 *  kalau masih perlu)". */
export function countProductionFinalReady(
  vendorId: string,
  productionBatches: ProductionBatch[],
  productionResults: ProductionResult[],
  productionGroupMeta: ProductionGroupMeta[],
  mrpDetails: MrpDetail[]
): number {
  return productionGroupGaps(vendorId, productionBatches, productionResults, productionGroupMeta, mrpDetails).filter((g) => g.fgConfirmed && !g.done).length;
}

/** Item 3.2 — scoping 1 MRP dari countProductionFinalReady di atas, dipakai marker dropdown
 *  "pilih MRP" di components/mrp/production-final-tab.tsx. */
export function countProductionFinalReadyForMrp(
  mrpId: string,
  vendorId: string,
  productionBatches: ProductionBatch[],
  productionResults: ProductionResult[],
  productionGroupMeta: ProductionGroupMeta[],
  mrpDetails: MrpDetail[]
): number {
  return productionGroupGaps(vendorId, productionBatches, productionResults, productionGroupMeta, mrpDetails, mrpId).filter((g) => g.fgConfirmed && !g.done).length;
}

/** Invoice raw material yang masih ada roll/add-buy belum ditandai diterima di halaman Good
 *  Receive (sekarang cuma tanggung jawab "tandai diterima" — menimbang pindah ke Cutting). Tidak
 *  cukup cek `status === "RECEIVING"` — status itu cuma berubah sekali saat roll pertama ditandai
 *  diterima dan tidak pernah balik lagi walau semua roll sudah lengkap (lihat
 *  `invoiceFullyArrived`), jadi badge harus cek kelengkapan asli datanya. */
export function countVendorGoodReceiveEligible(vendorId: string, invoices: RawMaterialInvoice[]): number {
  return invoices.filter(
    (i) => i.destinationVendor === vendorId && (i.status === "DELIVERY" || i.status === "RECEIVING") && !invoiceFullyArrived(i)
  ).length;
}

/** Item 3.2 — scoping 1 MRP dari countVendorGoodReceiveEligible di atas, dipakai marker dropdown
 *  "pilih MRP" di app/vendor-maklon/receiving/page.tsx. Unit = PO/invoice. */
export function countGoodReceiveEligibleForMrp(mrpId: string, vendorId: string, invoices: RawMaterialInvoice[]): number {
  return invoices.filter(
    (i) => i.mrpId === mrpId && i.destinationVendor === vendorId && (i.status === "DELIVERY" || i.status === "RECEIVING") && !invoiceFullyArrived(i)
  ).length;
}

/** MRP dengan hasil produksi (FG/rework -- item 20: Reject bukan lagi shippable) yang belum
 *  dikemas ke koli pengiriman -- hanya menghitung warna/lengan yang sudah tahap 1 "Selesai
 *  Produksi" (fgConfirmedAt) DAN PO Produksinya belum di-Close (item 21/22, lihat gate di
 *  availableFgToShip). Tahap 2 (doneAt/Final Produksi) TIDAK lagi jadi syarat di sini. */
export function countVendorPengirimanReady(
  vendorId: string,
  productionResults: ProductionResult[],
  deliveryKolis: DeliveryKoli[],
  productionGroupMeta: ProductionGroupMeta[],
  maklonPOs: MaklonPO[],
  productionBatches: ProductionBatch[]
): number {
  // BUG FIX (2026-09-09): union dengan mrpIdsWithClosedRolls -- lihat catatan panjang di
  // definisinya (lib/mrp/derive.ts). Tanpa ini, badge sidebar Pengiriman tidak pernah naik untuk
  // MRP yang FG-nya semua lewat jalur "Tutup Roll" (paling umum sekarang).
  return new Set([
    ...mrpIdsWithUnpackedFg(vendorId, productionResults, deliveryKolis, productionGroupMeta, maklonPOs),
    ...mrpIdsWithClosedRolls(vendorId, productionBatches, deliveryKolis, maklonPOs, productionGroupMeta),
  ]).size;
}

// Reject ikut (owner 2026-10-23, hanya yang remark-nya sudah dikonfirmasi), sama seperti mrpIdsWithUnpackedFg.
const SHIPPABLE_SOURCES: ShippableKind[] = ["FG", "REWORK", "REJECT"];

/** Item 3.2 — beda dari countVendorPengirimanReady di atas (yang cuma MENGHITUNG MRP), ini
 *  menjumlahkan PCS yang masih belum dikemas untuk SATU MRP, dipakai marker dropdown "pilih MRP"
 *  di app/vendor-maklon/pengiriman/page.tsx. Unit = pcs (beda dari counterpart-nya yang unitnya
 *  "MRP"), supaya marker-nya informatif ("berapa banyak" bukan cuma "MRP ini punya sisa"). */
/** Spec Portal Warehouse, requirement 16 -- resi group yang butuh aksi Warehouse: belum Good Receive (owner 2026-12-02; konfirmasi tiba tidak menunggu syarat apa pun),
 *  atau sudah Good Receive dan LOLOS gate Bongkar (invoice vendor ada dan tidak direvisi, ongkir tervalidasi; pembayaran invoice bukan syarat lagi sejak 2026-11-09).
 *  Grup yang sudah Good Receive tetapi masih tertahan syarat Bongkar (gateReason terisi) TIDAK dihitung -- Warehouse belum bisa berbuat apa-apa untuk grup itu. */
export function countWarehousePendingReceipt(
  deliveryKolis: DeliveryKoli[],
  vendorInvoices: VendorInvoice[],
  mrpDetails: MrpDetail[],
  staticMrps: Mrp[],
  productionBatches: ProductionBatch[],
  productionResults: ProductionResult[],
  productionGroupMeta: ProductionGroupMeta[],
  rawInvoices: RawMaterialInvoice[],
  warehouseReceipts: WarehouseReceipt[],
  ekspedisiRates: EkspedisiRateRow[],
  itemSellingPrices: ItemSellingPriceRow[],
  /** [wh-cepat] Diisi sama dengan halaman Penerimaan supaya keduanya memakai SATU hasil hitung yang di-cache (lihat warehouseReceivableGroupsCached).
   *  Tidak mengubah angka badge: estimasi Harga Maklon hanya mengisi HPP item yang belum diinvoice, grup seperti itu tetap tertahan gate. */
  hargaMaklon?: HargaMaklonRow[]
): number {
  return warehouseReceivableGroupsCached(
    deliveryKolis,
    vendorInvoices,
    mrpDetails,
    staticMrps,
    productionBatches,
    productionResults,
    productionGroupMeta,
    rawInvoices,
    warehouseReceipts,
    ekspedisiRates,
    itemSellingPrices,
    hargaMaklon
  ).filter((g) => g.grStatus !== "SUDAH" || !g.gateReason).length;
}

export function countPengirimanPendingForMrp(
  mrpId: string,
  vendorId: string,
  productionResults: ProductionResult[],
  deliveryKolis: DeliveryKoli[],
  productionGroupMeta: ProductionGroupMeta[],
  maklonPOs: MaklonPO[],
  productionBatches: ProductionBatch[] = []
): number {
  const pool = SHIPPABLE_SOURCES.reduce((sum, source) => {
    const rows = availableFgToShip(mrpId, vendorId, productionResults, deliveryKolis, productionGroupMeta, maklonPOs, undefined, source);
    return sum + rows.reduce((s, r) => s + r.available, 0);
  }, 0);
  // FG dari roll (jalur utama sejak HPP per roll, kini termasuk roll terbuka) tidak ada di pool di atas -- ikut dihitung di sini,
  // kalau tidak penanda dropdown hanya menghitung rework/reject/sisa FG lama (mis. "10 pcs" padahal ada ribuan pcs siap kirim).
  const rolls = rollRemainingBySizeForMrp(mrpId, vendorId, productionBatches, deliveryKolis, maklonPOs, productionGroupMeta).reduce(
    (sum, r) => sum + Object.values(r.remaining).reduce((a, b) => a + b, 0),
    0
  );
  return pool + rolls;
}

/** MRP yang sudah delivered tapi masih ada qty belum diinvoice. Dedupe per MRP (bukan per baris
 *  warna/lengan) supaya angkanya masuk akal sebagai "jumlah MRP yang perlu dicek", konsisten
 *  dengan gaya badge lain. MRP yang sudah terkunci ke jalur Invoice Maklon (lihat
 *  `maklonPoInvoiceLockedBy`) dikecualikan — jalur ini sudah tidak bisa dipakai lagi untuk MRP
 *  itu, jadi tidak masuk hitungan "perlu dicek".
 *
 *  Item migration 0026: TIDAK lagi dipakai langsung untuk badge apa pun ("Submit Invoice"
 *  sekarang aksinya per resi-group di halaman Pengiriman, bukan per-MRP di sini) — dipertahankan
 *  sebagai util hitung murni (masih benar secara definisi), dipanggil dari
 *  `countVendorInvoicePaymentTotal` di bawah yang sekarang men-nol-kan hasilnya untuk badge. */
export function countVendorInvoiceableMrp(
  vendorId: string,
  mrpDetails: MrpDetail[],
  deliveryKolis: DeliveryKoli[],
  vendorInvoices: VendorInvoice[],
  maklonInvoices: MaklonInvoice[]
): number {
  // Item revisi 2026-09-07 (owner: "kenapa yang diinvoicekan itu yang totalan dari PO? kenapa
  // bukan yang sudah dipacking atau yang ada list2 di pengiriman saja?"): dibalik dari basis
  // PLANNED (invoiceableMrpIdsFullQty, hasil konsultasi tim produksi sebelumnya) balik ke basis
  // DELIVERED (invoiceableMrpIds -- fungsi lama, sudah ada dari awal, sebelumnya jadi dead code
  // setelah beralih ke basis planned) -- lihat catatan lengkap di invoice-vendor-panel.tsx.
  // `mrpDetails` TIDAK dipakai lagi di sini (basis delivered murni dari deliveryKolis), tapi
  // dipertahankan di signature supaya caller (app/vendor-maklon/invoice-payment/page.tsx) tidak
  // perlu ikut diubah.
  const lines = invoiceableMrpIds(vendorId, deliveryKolis, vendorInvoices).filter(
    (l) => maklonPoInvoiceLockedBy(l.mrpId, vendorId, maklonInvoices, vendorInvoices) !== "maklon"
  );
  return new Set(lines.map((l) => l.mrpId)).size;
}

/** DEPRECATED — jalur Invoice Maklon (per-PO) sudah ditutup untuk pengajuan baru (konsolidasi
 *  ke Invoice Vendor per-pcs, lihat submitMaklonInvoice di lib/mrp/store.ts), jadi tidak ada
 *  lagi PO yang "siap diajukan" lewat jalur ini — selalu 0. Fungsi ini dipertahankan (bukan
 *  dihapus) supaya pemanggil lama tidak perlu diubah lagi kalau nanti dibutuhkan lagi. */
export function countVendorMaklonInvoiceReady(): number {
  return 0;
}

/** Token "keadaan terakhir" 1 invoice untuk badge Invoice & Payment vendor -- berubah kalau invoice
 *  baru terbit atau statusnya berubah (mis. disetujui, revisi, lunas), lihat lib/shell/seen-po.ts. */
export function vendorInvoiceSeenToken(inv: VendorInvoice): string {
  return `V:${inv.id}#${inv.status}|${vendorInvoicePaymentStatus(inv).label}`;
}

/** Semua token invoice milik vendor ini (tab Invoice Maklon arsip sudah dihapus dari halaman, jadi
 *  tidak ikut dihitung). */
export function vendorInvoicePaymentTokens(vendorId: string, vendorInvoices: VendorInvoice[]): string[] {
  return vendorInvoices.filter((i) => i.vendorProduksi === vendorId).map(vendorInvoiceSeenToken);
}

/** Badge Invoice & Payment (revisi 2026-09-20): jumlah invoice yang BARU terbit atau BERUBAH STATUS
 *  sejak halamannya terakhir dibuka. Hilang begitu halaman Invoice & Payment dikunjungi. */
export function countVendorInvoicePaymentUpdates(vendorId: string, vendorInvoices: VendorInvoice[], seen: Set<string>): number {
  return vendorInvoicePaymentTokens(vendorId, vendorInvoices).filter((t) => !seen.has(t)).length;
}

/** Badge Invoice & Payment (owner 2026-10-24): jumlah RESI yang sudah terkirim tetapi belum diajukan invoice-nya -- persis daftar
 *  "Siap diajukan invoice" di halaman itu. Berbeda dari `countVendorInvoicePaymentUpdates` (berbasis "sudah dilihat"), angka ini
 *  tetap tampil sampai Submit Invoice diklik. Resi yang isinya hanya reject tidak dihitung (tidak ditagihkan). */
export function countVendorResiReadyToInvoice(vendorId: string, deliveryKolis: DeliveryKoli[]): number {
  const groups = new Map<string, DeliveryKoli[]>();
  for (const k of deliveryKolis) {
    if (k.vendorProduksi !== vendorId || !k.deliveredAt) continue;
    const key = k.resiGroupId ?? k.id;
    const arr = groups.get(key);
    if (arr) arr.push(k);
    else groups.set(key, [k]);
  }
  let n = 0;
  for (const kolis of groups.values()) {
    if (kolis.every((k) => !k.resiInvoicedAt) && kolis.some((k) => k.items.some(isBillableKoliItem))) n++;
  }
  return n;
}

/** DEPRECATED (migration 0026) — dulu total badge untuk halaman gabungan Invoice & Payment.
 *  Section "Create Invoice" manual di sub-tab Invoice Vendor sudah dihapus total (submit invoice
 *  sekarang aksinya per resi-group di halaman Pengiriman, lihat `submitResiGroupInvoiceAction`),
 *  jadi halaman ini sekarang 100% arsip read-only untuk KEDUA sub-tab — tidak ada lagi satu pun
 *  aksi yang bisa dipicu dari sini. Selalu 0 sekarang, pola sama `countVendorMaklonInvoiceReady`
 *  di atas (dipertahankan, bukan dihapus, supaya pemanggil lama — app-shell.tsx & halaman
 *  invoice-payment sendiri — tidak perlu ikut diubah kalau nanti dibutuhkan lagi). */
export function countVendorInvoicePaymentTotal(
  vendorId: string,
  mrpDetails: MrpDetail[],
  deliveryKolis: DeliveryKoli[],
  vendorInvoices: VendorInvoice[],
  maklonInvoices: MaklonInvoice[]
): number {
  // Signature dipertahankan (bukan cuma `(): number`) supaya pemanggil lama tidak perlu diubah --
  // parameter memang tidak dipakai lagi sekarang, di-`void` di sini biar bukan dead param yang
  // membingungkan tapi juga tidak kena warning unused-vars.
  void vendorId;
  void mrpDetails;
  void deliveryKolis;
  void vendorInvoices;
  void maklonInvoices;
  return 0;
}
