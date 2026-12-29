"use server";

// Server Actions untuk alur inti MRP -> PO -> Invoice -> Produksi -> Delivery -> Invoice Vendor.
//
// POLA YANG DIPAKAI DI SETIAP ACTION (lihat catatan keamanan di proxy.ts & docs Next.js
// guides/server-actions.md#security -- proxy TIDAK cukup untuk melindungi Server Function):
//   1. requireSession() / requireInternalRole() / requireVendorSession() di baris PALING AWAL.
//   2. Kalau perlu data lintas-entitas untuk kalkulasi (status turunan, target produksi, dst),
//      fetch snapshot penuh lewat getFlowSnapshot() dan pakai fungsi murni dari derive.ts APA
//      ADANYA (tidak ditulis ulang) -- persis logika yang dulu jalan di lib/mrp/store.ts, cuma
//      sumber datanya sekarang snapshot Supabase, bukan state Zustand in-memory.
//   3. Generate id (kalau perlu) lewat nextReadableId() SEBELUM langkah 2/4 (async, harus di luar
//      bagian yang meniru logika sinkron lama).
//   4. Tulis HANYA baris yang benar-benar berubah balik ke Supabase (bukan full-table resync).
//
// Business logic di sini mengikuti PERSIS lib/mrp/store.ts (dibaca penuh saat migrasi) -- lihat
// komentar di masing-masing fungsi kalau ada penyesuaian dari bentuk aslinya.

import type { SupabaseClient } from "@supabase/supabase-js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { ActionResult } from "./action-result";
import { SHEET_SYNC_VENDORS, filterSheetToMrp, isSheetSyncVendor, normalizeSheetUrl, parseSheetTabs, pendingBatchRef, planSheetSync, reworkKey, type ErpInvoiceRoll, type ErpState, type MoveLine, type RestLine, type SheetIssue, type SheetOp, type SheetSyncSummary, type VendorMrpSheetLink } from "./vendorSheet";

/** Bungkus aksi supaya alasan gagalnya sampai ke user di production (lihat action-result.ts). */
async function toActionResult<T>(fn: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
/** Seperti toActionResult, tapi galat sesi/hak akses ("Unauthorized"/"Forbidden") dilempar ulang apa adanya supaya guardAction di store.ts
 *  tetap mengarahkan ke login ulang seperti sebelumnya; galat lain (aturan bisnis, database) dikembalikan sebagai nilai supaya pesannya sampai ke vendor. */
async function toActionResultKeepAuth<T>(fn: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith("Unauthorized") || message.startsWith("Forbidden")) throw err;
    return { ok: false, error: message };
  }
}
import { requireSession, requireInternalRole, requireAnyInternalRole, internalActorForRole } from "../auth/session";
import type { InternalOp } from "../auth/perms";
import { internalAccountFor, type InternalRole } from "../internal-auth";
import { supabaseServer } from "../supabase/server";
import { after } from "next/server";
import { notifyWosResisReady } from "./wosPush";
import { nextReadableId, nextPoDisplayId } from "./repo/ids";
import { fakturPajakFromDb, fakturPajakRequired } from "./fakturPajak";
import { rollCap, rebalanceInvoiced } from "./rollJatah";
import { getFlowSnapshot, getFlowSnapshotWithMeta } from "./repo/snapshot";
import { scopeStateToVendor, stripVendorActorNames } from "./vendorScope";
import { loadWeightTolerancePct, WEIGHT_TOLERANCE_KEY } from "./weightToleranceServer";
import { brutoTargetActiveForMrp, brutoTargetTotalFromAwal, distributeByWeights, kategoriUsesBrutoTarget } from "./rollTarget";
import { assertRollCodesUnique } from "./rollCodeServer";
import { invoiceUsesSuratJalan, suratJalanActiveForMrp } from "../invoice-import/surat-jalan";
import { normalizeProposal, validateProposal } from "./proposal";
import { detachBatchExtras, normalizeExtras, persistBatchExtras, removeBatchExtras, saveBatchExtraFg } from "./cuttingExtras";
import type { CuttingExtra, CuttingExtraStored, EkspedisiInvoice, EkspedisiOperan } from "./types";
import { aduanKodeFromSizes, aduanKodeMatchesSizes } from "./sizeOrder";
import {
  MRP_CHANGE_OPEN_STATUSES,
  PAID_ADDITION_DECIDER,
  colorKey as mrpChangeColorKey,
  rollsAvailableForRasio,
  splitAduanRowForRasio,
  rasioHasGroup,
  rasioTargetLengan,
  pickRasioTargetGroup,
  summarizeAddColors,
  summarizeRasio,
  validateAddColors,
  validateRasio,
  type AddColorsPayload,
  type MrpChangeFileKind,
  type MrpChangePayload,
  type MrpChangeRecord,
  type MrpChangeStatus,
  type PaidAdditionPick,
  type PaidAdditionRequest,
  type RasioPayload,
  type RasioRowState,
} from "./mrpChange";
import { isEkspedisiBerbiaya } from "./ekspedisiInvoice";
import {
  localDateString,
  maklonAmountForLenganBuckets,
  maklonAmountForVendor,
  hargaMaklonRate,
  materialAmountForPo,
  materialClaimsList,
  materialPoFullStatus,
  splitMaterialPoByEntitas,
  materialPoSplitGroups,
  advanceMaklonToDeliveryIfFullyDone,
  reassignAduanRowsVendor,
  cuttingSizesForGroup,
  actualCutSizesForGroup,
  reworkQtyForGroup,
  wasteQtyForGroup,
  availableRejectToShip,
  cumulativeSizeQtyForGroup,
  rejectShippedBySize,
  expectedRejectGrossForGroup,
  weightVariance,
  movableRollCountForInvoiceColor,
  warnaLenganGroupsWithFg,
  reworkSizeAllowed,
  reworkTargetSizeAllowed,
  KIDS_SIZES,
  rollRemainingBySizeForMrp,
  resiGroupInvoiceLines,
  resiNumberKey,
  duplicateKoliNumbers,
  warehouseReceivableGroups,
  hargaMaklonLineRate,
  maklonTipeForWarna,
  vendorCumulativeQtyByTipe,
  isSyntheticSupplier,
  DEFAULT_WEIGHT_TOLERANCE_PCT,
  setWarnaAliasesForPricing,
  invoiceAwaitingPayment,
  adjustmentKindLabel,
  materialSupplierNamesForWarna,
  claimDepositPlan,
  LUAR_ERP_PREFIX,
  isPaidOutsideErp,
  type ClaimDepositInput,
} from "./derive";
import { ADJUSTMENT_IMAGE_KIND, ADJUSTMENT_IMAGE_MAX_ENCODED, ADJUSTMENT_MAX_IMAGES, ADJUSTMENT_MAX_VIDEOS, ADJUSTMENT_MAX_VIDEO_BYTES, ADJUSTMENT_VIDEO_BUCKET, ADJUSTMENT_VIDEO_KIND, ADJUSTMENT_VIDEO_TYPES } from "./adjustmentMedia";
import { purgeAdjustmentEvidenceOfInvoices } from "./adjustmentPurge";
import { parsePartKey, isSplitInvoice, vendorInvoiceMrpIds, vendorInvoiceParts } from "./vendorInvoiceParts";
import { invoicesWithPaidPart, loadVendorInvoicesForParts, partTableError, readMrpPayments, seedMrpPaymentRows } from "./vendorInvoiceMrpServer";
import { buildHppContext, liveMaterialPoLines, toFrozenLine } from "./poHppEstimate";
import { RESTING_TARGET_MINUTES, VENDOR_PRODUKSI } from "./seed";
import { planRollRoundingByWarna } from "./rollRounding";
import {
  APPROVAL_ROLE_LABEL,
  APPROVAL_STEP_LABEL,
  APPROVAL_STEP_SLA_DAYS,
  approvalLevelForAmount,
  maklonFollowStep,
  poApprovalState,
  SCM_POSITION_FOR_STEP,
  SCM_POSITION_LABEL,
  scmMayActAtStep,
  scmMayApproveMrp,
  type ApprovalRole,
  type PoApprovalEntry,
  type PoApprovalState,
} from "./poApproval";
import { MIGRASI_SUPPLIER, MIGRASI_VENDOR_ID, type MigrationImportSummary, type MigrationLine, type MigrationMrp, type MigrationRoll } from "./migrationTypes";
import type { ParsedMrpImport } from "./parseImport";
import { applyAduanCutToRows, planAduanCut, type AduanCut, type AduanCutRow } from "./closeAduan";
import { isSafetyStockVendor } from "./safetyStock";
import { isStockKode, mergeCuts, nextStockKode, planRollCut, type StockEffect } from "./stockRoll";
import type { FlowState, MrpDetail } from "./store";
import { diffSlices, type SliceTokens } from "./sliceSync";
import type {
  AddBuyItem,
  AduanPolaRow,
  ColorBreakdown,
  ColorEntry,
  DeliveryKoli,
  DeliveryKoliItem,
  Lengan,
  MaklonPO,
  MaterialPO,
  MaterialRow,
  Notification,
  NotificationAudience,
  ProductionBatch,
  ProductionResult,
  RawMaterialInvoice,
  RollReceipt,
  Usia,
  VendorInvoiceAdjustmentKind,
} from "./types";

function today() {
  return localDateString(new Date());
}
function nowIso() {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${localDateString(d)} ${hh}:${mm}`;
}
/** Jam saja ("HH:mm") -- persis helper now() lama di lib/mrp/store.ts, dipakai utk field
 *  `time` notifikasi & cancelledLines (lihat catatan tipe kolom di migrasi 0004). */
function nowClock() {
  const d = new Date();
  return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
}

/** Pesan penolakan aksi vendor: Sysadmin bisa MELIHAT portal vendor tapi bukan menjalankan transaksinya. */
function vendorOnlyError(session: { internalRoles: string[] }): Error {
  if (session.internalRoles.includes("sysadmin")) {
    return new Error("Mode Sysadmin hanya untuk melihat & mengoreksi -- aksi ini milik vendor produksi. Untuk koreksi data pakai tombol Sysadmin di halaman.");
  }
  return new Error("Forbidden: aksi ini hanya untuk vendor produksi.");
}

/** Sinkronisasi spreadsheet vendor (owner 2026-11-16): kode server menjalankan aksi vendor yang sudah ada (cutting, finish good, reject, rework) ATAS NAMA vendor tanpa cookie sesi,
 *  sehingga aturan validasi dan penguncinya persis sama dengan input lewat portal. Hanya diisi oleh `runVendorSheetSync` di bawah (variabel ini tidak diekspor, jadi tidak bisa
 *  dipakai dari browser); di luar blok itu `getStore()` undefined dan semua pemeriksaan sesi berjalan seperti biasa. */
const vendorActorOverride = new AsyncLocalStorage<{ vendorId: string; actorName: string; actorLabel: string }>();

async function requireVendorSession(): Promise<string> {
  const forced = vendorActorOverride.getStore();
  if (forced) return forced.vendorId;
  const session = await requireSession();
  if (!session.vendorId) throw vendorOnlyError(session);
  assertSupervisorMayWrite(session.vendorActor);
  return session.vendorId;
}

/** Pengawas vendor (akun internal yang membuka portal vendor, migration 0107) dengan akses Read saja tidak boleh menjalankan aksi vendor apa pun. */
function assertSupervisorMayWrite(actor: { supervisor?: { canWrite: boolean } } | null): void {
  if (actor?.supervisor && !actor.supervisor.canWrite) {
    throw new Error("Forbidden: akses Anda ke vendor ini hanya Read (melihat). Minta Sysadmin memberi akses Write kalau perlu mengerjakan aksi.");
  }
}

/** Sama seperti requireVendorSession, TAPI juga mengembalikan identitas anggota tim yang login
 *  (migration 0057, owner 2026-09-27: "catat juga nama anggota yang login") -- `actorName` = nama
 *  anggota tim kalau login lewat akun sub-user, atau nama vendor sendiri kalau login lewat akun
 *  utama (vendors_produksi.name, di-fetch sekali karena sesi utama tidak menyimpan nama). Dipakai
 *  HANYA di action yang ingin dicatat ke vendor_action_log (lihat logVendorAction) -- action lain
 *  yang tidak butuh jejak "siapa klik apa" tetap pakai requireVendorSession biasa, tidak berubah. */
async function requireVendorSessionWithActor(): Promise<{ vendorId: string; vendorUserId: string | null; actorName: string; actorLabel: string }> {
  const forced = vendorActorOverride.getStore();
  if (forced) return { vendorId: forced.vendorId, vendorUserId: null, actorName: forced.actorName, actorLabel: forced.actorLabel };
  const session = await requireSession();
  if (!session.vendorId) throw vendorOnlyError(session);
  assertSupervisorMayWrite(session.vendorActor);
  // `actorLabel` = teks yang disematkan di baris data (migration 0078) supaya daftar di portal vendor bisa menampilkan "oleh siapa".
  if (session.vendorActor?.supervisor) {
    // Pengawas bukan baris vendor_users: tanpa id anggota tim, tapi namanya tetap tercatat sebagai pelaku.
    return { vendorId: session.vendorId, vendorUserId: null, actorName: session.vendorActor.name, actorLabel: `${session.vendorActor.name} (@${session.vendorActor.username}, pengawas)` };
  }
  if (session.vendorActor) {
    return { vendorId: session.vendorId, vendorUserId: session.vendorActor.vendorUserId, actorName: session.vendorActor.name, actorLabel: `${session.vendorActor.name} (@${session.vendorActor.username})` };
  }
  const { data } = await supabaseServer().from("vendors_produksi").select("name").eq("id", session.vendorId).maybeSingle();
  const name = data?.name ?? session.vendorId;
  return { vendorId: session.vendorId, vendorUserId: null, actorName: name, actorLabel: `${name} (akun utama)` };
}

/** Sematkan nama pelaku di baris data (migration 0078) -- BEST-EFFORT dan terpisah dari aksi utamanya: gagal (mis. migration belum jalan)
 *  tidak boleh menggagalkan aksi vendor, hanya namanya tidak tersimpan. */
async function stampActor(db: ReturnType<typeof supabaseServer>, table: string, ids: string[], patch: Record<string, string>): Promise<void> {
  if (ids.length === 0) return;
  try {
    await db.from(table).update(patch).in("id", ids);
  } catch {
    // diabaikan dengan sengaja -- lihat catatan di atas.
  }
}

/** Tulis 1 baris ke vendor_action_log (migration 0057) -- best-effort, TIDAK melempar error kalau
 *  gagal (aksi utamanya sudah tersimpan; kehilangan 1 baris log bukan alasan menggagalkan seluruh
 *  aksi vendor). */
async function logVendorAction(actor: { vendorId: string; vendorUserId: string | null; actorName: string }, action: string, targetType?: string, targetId?: string): Promise<void> {
  try {
    const id = await nextReadableId("VAL");
    await supabaseServer()
      .from("vendor_action_log")
      .insert({ id, vendor_produksi: actor.vendorId, vendor_user_id: actor.vendorUserId, actor_name: actor.actorName, action, target_type: targetType ?? null, target_id: targetId ?? null });
  } catch {
    // diabaikan dengan sengaja -- lihat catatan di atas.
  }
}

/** ISOLASI ANTAR VENDOR (owner 2026-10-24: "jangan sampai data satu vendor bisa pengaruhi vendor lain"): setiap aksi vendor HARUS memastikan
 *  data yang disentuh milik vendor yang sedang login -- id/vendor yang dikirim browser tidak pernah dipercaya begitu saja. */
function assertSameVendor(sessionVendorId: string, claimedVendorId: string | null | undefined, what = "Data ini"): void {
  if (claimedVendorId !== sessionVendorId) throw new Error(`${what} bukan milik vendor Anda.`);
}

async function assertInvoiceOwnedByVendor(db: ReturnType<typeof supabaseServer>, invoiceId: string, vendorId: string): Promise<void> {
  const { data } = await db.from("raw_material_invoices").select("destination_vendor").eq("id", invoiceId).maybeSingle();
  if (!data) throw new Error("Invoice bahan tidak ditemukan.");
  assertSameVendor(vendorId, data.destination_vendor, "Invoice bahan ini");
}

async function assertBatchesOwnedByVendor(db: ReturnType<typeof supabaseServer>, batchIds: string[], vendorId: string): Promise<void> {
  if (batchIds.length === 0) return;
  const { data } = await db.from("production_batches").select("id,vendor_produksi").in("id", batchIds);
  const rows = data ?? [];
  if (rows.length !== new Set(batchIds).size) throw new Error("Sebagian roll tidak ditemukan.");
  if (rows.some((r) => r.vendor_produksi !== vendorId)) throw new Error("Sebagian roll bukan milik vendor Anda.");
}

async function assertMaklonPoOwnedByVendor(db: ReturnType<typeof supabaseServer>, poId: string, vendorId: string): Promise<void> {
  const { data } = await db.from("maklon_pos").select("vendor_produksi").eq("id", poId).maybeSingle();
  if (!data) throw new Error("PO Produksi tidak ditemukan.");
  assertSameVendor(vendorId, data.vendor_produksi, "PO Produksi ini");
}

/** Code roll yang di-resting harus roll yang dikirim ke vendor ini (invoice bahan dengan destination_vendor = vendor login). Code roll
 *  yang tidak ada di tabel roll (data lama/migrasi) dibiarkan lolos. */
async function assertRollCodesOwnedByVendor(db: ReturnType<typeof supabaseServer>, codes: string[], vendorId: string): Promise<void> {
  if (codes.length === 0) return;
  const { data: rolls } = await db.from("raw_material_invoice_rolls").select("code_roll,invoice_color_id").in("code_roll", codes);
  if (!rolls || rolls.length === 0) return;
  const colorIds = Array.from(new Set(rolls.map((r) => r.invoice_color_id as string)));
  const { data: colors } = await db.from("raw_material_invoice_colors").select("id,invoice_id").in("id", colorIds);
  const invIds = Array.from(new Set((colors ?? []).map((c) => c.invoice_id as string)));
  const { data: invs } = await db.from("raw_material_invoices").select("id,destination_vendor").in("id", invIds);
  const invVendor = new Map((invs ?? []).map((i) => [i.id as string, i.destination_vendor as string]));
  const colorVendor = new Map((colors ?? []).map((c) => [c.id as string, invVendor.get(c.invoice_id as string)]));
  const ownedCodes = new Set<string>();
  const foreignCodes = new Set<string>();
  for (const r of rolls) {
    const code = String(r.code_roll);
    if (colorVendor.get(r.invoice_color_id as string) === vendorId) ownedCodes.add(code);
    else foreignCodes.add(code);
  }
  const bad = Array.from(foreignCodes).filter((c) => !ownedCodes.has(c));
  if (bad.length > 0) throw new Error(`Roll ${bad.join(", ")} bukan milik vendor Anda.`);
}

/** Sama seperti requireInternalRole, TAPI juga mengembalikan identitas anggota tim yang login
 *  (migration 0060, owner 2026-09-29: "biar tau siapa PIC-nya") -- `actorName` = nama anggota tim
 *  kalau login lewat akun sub-user (internal_role_users), atau label modul (mis. "Procurement")
 *  kalau login lewat akun utama (password bersama, sesi tidak menyimpan nama personal). Dipakai
 *  HANYA di action yang ingin dicatat ke internal_action_log/approval_log (lihat logInternalAction
 *  & recordApprovalStep) -- action lain yang tidak butuh jejak "siapa klik" tetap pakai
 *  requireInternalRole biasa, tidak berubah. */
async function requireInternalRoleWithActor(role: InternalRole, op?: InternalOp): Promise<{ role: InternalRole; internalUserId: string | null; actorName: string }> {
  const session = await requireSession();
  requireInternalRole(session, role, op);
  const actor = internalActorForRole(session, role);
  if (actor) return { role, internalUserId: actor.internalUserId, actorName: actor.name };
  return { role, internalUserId: null, actorName: internalAccountFor(role)?.label ?? role };
}

/** Tulis 1 baris ke internal_action_log (migration 0060) -- best-effort, pola PERSIS logVendorAction
 *  di atas (tidak melempar error kalau gagal). */
async function logInternalAction(actor: { role: InternalRole; internalUserId: string | null; actorName: string }, action: string, targetType?: string, targetId?: string): Promise<void> {
  try {
    const id = await nextReadableId("IAL");
    await supabaseServer()
      .from("internal_action_log")
      .insert({ id, role: actor.role, internal_user_id: actor.internalUserId, actor_name: actor.actorName, action, target_type: targetType ?? null, target_id: targetId ?? null });
  } catch {
    // diabaikan dengan sengaja -- lihat catatan di atas.
  }
}

async function insertNotification(n: Omit<Notification, "id"> & { id?: string }) {
  const id = n.id ?? (await nextReadableId("NTF"));
  const { error } = await supabaseServer()
    .from("notifications")
    .insert({ id, text: n.text, time: n.time, audience: n.audience, vendor_id: n.vendorId ?? null, read: n.read });
  if (error) throw new Error(`Gagal menyimpan notifikasi: ${error.message}`);
}

function notif(text: string, audience: NotificationAudience[], vendorId?: string): Omit<Notification, "id"> {
  return { text, time: nowClock(), audience, vendorId, read: false };
}

/** PV pengganti klaim mencatat nilai roll lama sebagai KREDIT supplier (uang yang dianggap sudah dibayar). Invoice asal yang belum dibayar (diantar sebelum lunas)
 *  tidak boleh dipakai, supaya tidak muncul saldo deposit dari uang yang belum keluar. */
async function assertClaimSourcePaid(db: ReturnType<typeof supabaseServer>, invoiceId: string) {
  const { data, error } = await db.from("raw_material_invoices").select("*").eq("id", invoiceId).maybeSingle();
  if (error) throw new Error(error.message);
  if (data && invoiceAwaitingPayment({ status: data.status, earlyRelease: !!data.early_release, paidAt: data.paid_at ?? undefined })) {
    throw new Error("Invoice asal klaim belum dibayar Finance. Bayar dulu, baru buat PV pengganti.");
  }
}

/** Sama seperti checkPoApproved di lib/mrp/store.ts lama -- kalau semua PO material & maklon
 *  milik satu MRP sudah approved/cancelled, catat tanggal PO Approved (sekali saja). */
async function checkPoApproved(mrpId: string) {
  const db = supabaseServer();
  const [materialRes, maklonRes, mrpRes] = await Promise.all([
    db.from("material_pos").select("approved,status").eq("mrp_id", mrpId),
    db.from("maklon_pos").select("approved").eq("mrp_id", mrpId),
    db.from("mrp").select("po_approved_at").eq("id", mrpId).single(),
  ]);
  if (materialRes.error || maklonRes.error || mrpRes.error) return;
  const materialDone = (materialRes.data ?? []).every((p) => p.approved || p.status === "CANCELLED");
  const maklonDone = (maklonRes.data ?? []).every((p) => p.approved);
  if (materialDone && maklonDone && !mrpRes.data?.po_approved_at) {
    await db.from("mrp").update({ po_approved_at: today() }).eq("id", mrpId);
  }
}

// =========================================================================
// MRP / import / approval
// =========================================================================

// PERFORMA (2026-09-06): dulu 9 round-trip Supabase BERURUTAN (generate id, cek entitas, insert
// mrp, insert lengan_groups, insert size-nya, insert aduan_pola_rows, insert size-nya, insert
// material_rows, kirim notifikasi) -- di project ini biaya SATU round-trip saja terukur
// 300-700ms (region Supabase jauh dari region default Vercel, lihat vercel.json), jadi 9
// berurutan gampang jadi beberapa detik. Sekarang dipisah jadi 3 "gelombang" sesuai foreign key
// yang BENAR-BENAR wajib berurutan (mrp harus ada duluan sebelum lengan_groups, dan lengan_groups
// harus ada duluan sebelum aduan_pola_rows/material_rows -- keduanya referensi lengan_group_id,
// lihat supabase/migrations/0001_init.sql) -- semua yang TIDAK punya hubungan foreign key
// langsung dijalankan paralel dalam gelombang yang sama.
export async function importMrpAction(parsed: ParsedMrpImport, customId?: string): Promise<string> {
  await requireInternalRole(await requireSession(), "ppic", "create");
  const db = supabaseServer();

  // Gelombang 1: generate id (kalau belum dikasih customId). Entitas default tidak lagi diambil (owner 2026-12-10, lihat di bawah).
  const id = customId?.trim() ? customId.trim() : await nextReadableId("MRP");
  const idMap = new Map<string, string>();
  const lenganGroups = parsed.lenganGroups.map((g) => {
    const newId = id + "-" + g.id;
    idMap.set(g.id, newId);
    return { ...g, id: newId };
  });
  const aduanRows = parsed.aduanRows.map((a, i) => ({ ...a, id: id + "-ad-" + i, lenganGroupId: idMap.get(a.lenganGroupId) ?? a.lenganGroupId }));
  // Entitas TIDAK diisi sistem (owner 2026-12-10: "hanya user finance yang bisa isi entitas"). Dulu diisi entitas pertama secara abjad.
  const materialRows = parsed.materialRows.map((m) => ({ ...m, id: id + "-" + m.id, lenganGroupId: idMap.get(m.lenganGroupId) ?? m.lenganGroupId, entitas: undefined }));

  // Gelombang 2: insert mrp -- WAJIB selesai duluan (lengan_groups.mrp_id references mrp(id)).
  const { error: mrpErr } = await db.from("mrp").insert({
    id,
    kategori: parsed.kategori,
    warna: parsed.warna,
    target_date: "-",
    live: true,
    qty: parsed.qty,
    is_fob: parsed.isFob ?? false,
    brand: parsed.brand ?? null,
    ppic_approval: "WAITING_PPIC_APPROVAL",
    po_sent: false,
    created_at: today(),
    ppic_submitted_at: today(),
  });
  if (mrpErr) throw new Error(`Gagal membuat MRP: ${mrpErr.message}`);

  // Gelombang 3: insert lengan_groups -- WAJIB selesai duluan (aduan_pola_rows.lengan_group_id
  // DAN material_rows.lengan_group_id sama-sama references lengan_groups(id)).
  if (lenganGroups.length > 0) {
    await db.from("lengan_groups").insert(
      lenganGroups.map((g) => ({
        id: g.id,
        mrp_id: id,
        warna: g.warna,
        lengan: g.lengan,
        total_qty: g.totalQty,
        rib_kg: g.ribKg,
        kerah_kg: g.kerahKg,
        manset_kg: g.mansetKg,
        roll_estimate: g.rollEstimate,
        vendor_default: g.vendorDefault,
        cat_prod: g.catProd,
        kategori: g.kategori || null,
      }))
    );
  }

  // Gelombang 4: lengan_group_sizes, aduan_pola_rows(+size-nya), material_rows, dan notifikasi --
  // KEEMPATNYA cuma butuh lengan_groups (gelombang 3) sudah ada, TIDAK saling butuh satu sama
  // lain, jadi paralel penuh.
  await Promise.all([
    (async () => {
      const sizeRows = lenganGroups.flatMap((g) => g.sizes.map((s) => ({ lengan_group_id: g.id, size: s.size, qty: s.qty })));
      if (sizeRows.length > 0) await db.from("lengan_group_sizes").insert(sizeRows);
    })(),
    (async () => {
      if (aduanRows.length === 0) return;
      await db.from("aduan_pola_rows").insert(
        aduanRows.map((a) => ({ id: a.id, lengan_group_id: a.lenganGroupId, mrp_id: id, warna: a.warna, lengan: a.lengan, kode: a.kode, qty_roll: a.qtyRoll, qty: a.qty, vendor: a.vendor, rib_allocated_roll: a.ribAllocatedRoll ?? null }))
      );
      const aduanSizeRows = aduanRows.flatMap((a) => a.sizes.map((s) => ({ aduan_row_id: a.id, size: s.size, qty: s.qty })));
      if (aduanSizeRows.length > 0) await db.from("aduan_pola_sizes").insert(aduanSizeRows);
    })(),
    (async () => {
      if (materialRows.length === 0) return;
      await db.from("material_rows").insert(
        materialRows.map((m) => ({
          id: m.id,
          lengan_group_id: m.lenganGroupId,
          mrp_id: id,
          warna: m.warna,
          lengan: m.lengan,
          qty_roll: m.qtyRoll,
          rib_kg: m.ribKg,
          kerah_kg: m.kerahKg,
          manset_kg: m.mansetKg,
          supplier: m.supplier,
          entitas: m.entitas ?? null,
        }))
      );
    })(),
    insertNotification(notif(`MRP ${id} diajukan PPIC — menunggu approval SCM sebelum diproses Procurement`, ["scm"])),
  ]);

  return id;
}

/** Approval MRP hanya untuk akun SCM bernama scm02 (Asisten Manager) -- revisi 2026-10-29, owner. */
async function requireScmMrpApprover(): Promise<void> {
  const session = await requireSession();
  requireInternalRole(session, "scm", "update");
  const username = internalActorForRole(session, "scm")?.username;
  if (!scmMayApproveMrp(username)) {
    throw new Error(`Approval MRP khusus ${SCM_POSITION_LABEL.asisten} (scm02)${username ? ` -- akun ${username} tidak berwenang` : " -- akun utama SCM tidak bisa menyetujui MRP, login dengan akun scm02"}.`);
  }
}

export async function approvePpicMrpAction(mrpId: string): Promise<void> {
  await requireScmMrpApprover();
  const db = supabaseServer();
  const { error } = await db.from("mrp").update({ ppic_approval: "PPIC_APPROVED", ppic_approved_at: today() }).eq("id", mrpId);
  if (error) throw new Error(error.message);
  await insertNotification(notif(`MRP ${mrpId} disetujui SCM — siap diproses Procurement`, ["ppic", "procurement"]));
}

/** Terima array materialRowIds (bukan satu id) -- 1 warna bisa punya beberapa baris (per lengan),
 *  dan dulu dipanggil sekali per baris lewat `.forEach()` di UI (page.tsx), masing-masing dengan
 *  refresh() snapshot penuhnya sendiri-sendiri -- selain lambat (N round-trip buat 1 klik), juga
 *  race condition (beberapa refresh() saling susul-menyusul, urutan selesainya tidak terjamin).
 *  Sekarang 1 UPDATE untuk semua baris sekaligus, 1 refresh() saja. */
export async function assignMaterialSupplierAction(mrpId: string, materialRowIds: string[], supplier: string): Promise<void> {
  await requireInternalRole(await requireSession(), "procurement", "update");
  if (materialRowIds.length === 0) return;
  const { error } = await supabaseServer().from("material_rows").update({ supplier }).in("id", materialRowIds).eq("mrp_id", mrpId);
  if (error) throw new Error(error.message);
}

export async function assignMaterialEntitasAction(mrpId: string, materialRowId: string, entitas: string): Promise<void> {
  await requireInternalRole(await requireSession(), "procurement", "update");
  const { error } = await supabaseServer().from("material_rows").update({ entitas }).eq("id", materialRowId).eq("mrp_id", mrpId);
  if (error) throw new Error(error.message);
}

/** Pindah aduan pola berdasarkan JUMLAH ROLL per warna+lengan (owner 2026-09-18: "procurement
 *  langsung pilih warna terus berapa roll yang mau dipindahkan ... tidak perlu sedetail aduan
 *  pola" -- menggantikan switchAduanVendorAction lama yang memindah 1 baris kode aduan utuh).
 *  Pakai `reassignAduanRowsVendor` yang SUDAH ADA (persis fungsi yang dipakai
 *  transferMaterialAction untuk split roll material antar vendor) -- kalau roll yang diminta
 *  lebih kecil dari qtyRoll baris aduan asalnya, baris itu di-split proporsional (bukan digabung
 *  rata, konsisten dengan pola split yang sudah ada), sisanya tetap di vendor asal. */
export async function switchAduanVendorByRollAction(mrpId: string, warna: string, lengan: Lengan, fromVendor: string, toVendor: string, rollCount: number): Promise<void> {
  await requireInternalRole(await requireSession(), "procurement", "update");
  if (fromVendor === toVendor) throw new Error("Vendor tujuan harus berbeda dari vendor asal.");
  if (!Number.isInteger(rollCount) || rollCount <= 0) throw new Error("Jumlah roll harus bilangan bulat positif.");
  const db = supabaseServer();
  const aduanRows = await fetchAduanRowsForMrp(db, mrpId);
  const scoped = aduanRows.filter((a) => a.vendor === fromVendor && a.warna === warna && a.lengan === lengan);
  const available = scoped.reduce((s, a) => s + a.qtyRoll, 0);
  if (rollCount > available) throw new Error(`Roll yang diminta (${rollCount}) melebihi roll tersedia (${available}) untuk warna ini di vendor asal.`);
  const newIds = await Promise.all(scoped.map(() => nextReadableId("AD")));
  const nextRows = reassignAduanRowsVendor(aduanRows, fromVendor, toVendor, warna, lengan, rollCount, newIds);
  const before = new Map(aduanRows.map((a) => [a.id, a]));
  for (const a of nextRows) {
    const prev = before.get(a.id);
    if (!prev) {
      const { error } = await db
        .from("aduan_pola_rows")
        .insert({ id: a.id, lengan_group_id: a.lenganGroupId, mrp_id: mrpId, warna: a.warna, lengan: a.lengan, kode: a.kode, qty_roll: a.qtyRoll, qty: a.qty, vendor: a.vendor, rib_allocated_roll: a.ribAllocatedRoll ?? null });
      if (error) throw new Error(error.message);
      if (a.sizes.length > 0) {
        const { error: sizeErr } = await db.from("aduan_pola_sizes").insert(a.sizes.map((s) => ({ aduan_row_id: a.id, size: s.size, qty: s.qty })));
        if (sizeErr) throw new Error(sizeErr.message);
      }
    } else if (prev.vendor !== a.vendor || prev.qtyRoll !== a.qtyRoll || prev.qty !== a.qty) {
      const { error } = await db.from("aduan_pola_rows").update({ vendor: a.vendor, qty_roll: a.qtyRoll, qty: a.qty }).eq("id", a.id);
      if (error) throw new Error(error.message);
    }
  }
}

export async function rejectPpicMrpAction(mrpId: string, reason: string): Promise<void> {
  await requireScmMrpApprover();
  const db = supabaseServer();
  const { error } = await db.from("mrp").update({ ppic_approval: "REJECTED", ppic_rejection_note: reason }).eq("id", mrpId);
  if (error) throw new Error(error.message);
  await insertNotification(notif(`MRP ${mrpId} DITOLAK SCM — alasan: ${reason}. Cek kembali datanya lalu impor ulang kalau perlu.`, ["ppic"]));
}

// =========================================================================
// PO generation / approval
// =========================================================================

// PERFORMA (2026-09-06): return value ditambahkan supaya store.ts bisa patch materialPOs/maklonPOs
// SEKETIKA dari hasil insert yang sebenarnya (bukan menebak/optimistic -- PO baru ini memang BENAR
// sudah tersimpan di titik return ini), tanpa perlu menunggu backgroundRefresh (snapshot penuh)
// juga selesai sebelum baris PO baru kelihatan di layar Procurement. Beda dari action lain yang
// membuat record baru (bookInvoice dkk) -- di sini SEMUA field yang dibutuhkan MaterialPO/MaklonPO
// sudah 100% diketahui begitu insert sukses (tidak ada nilai turunan lain yang baru dihitung
// trigger/RPC di server), jadi aman dikembalikan apa adanya.
export async function sendPoToFinanceAction(mrpId: string): Promise<{ materialPOs: MaterialPO[]; maklonPOs: MaklonPO[]; mrpFullySent: boolean }> {
  const submitter = await requireInternalRoleWithActor("procurement", "create");
  const db = supabaseServer();
  // Targeted (bukan getFlowSnapshot() penuh): aduanRows/materialRows di-scope ke mrpId ini saja;
  // hargaMaklon/hargaKain/hargaKainPks/entitasList tabel lookup GLOBAL kecil, tetap di-fetch
  // penuh tapi cuma tabel-tabel itu (bukan 32 tabel seluruh app). lenganGroupsRes/hargaFobRes
  // (migration 0058/0059, tahap 3 skema FOB) -- lihat blok "PO Produksi FOB" di bawah.
  const [aduanRows, materialRowsRes, hargaMaklonRes, harga, lenganGroupsRes, hargaFobRes] = await Promise.all([
    fetchAduanRowsForMrp(db, mrpId),
    db.from("material_rows").select("*").eq("mrp_id", mrpId),
    db.from("harga_maklon").select("*"),
    fetchHargaTables(db),
    db.from("lengan_groups").select("id,warna,lengan,total_qty,vendor_default,cat_prod,kategori,sent_to_po_at").eq("mrp_id", mrpId),
    db.from("harga_fob").select("*"),
  ]);
  const lenganGroupRows = lenganGroupsRes.data ?? [];
  // Dulu cek `aduanRows.length === 0` saja (kalau MRP ini murni belum punya baris aduan sama
  // sekali, dianggap "tidak ditemukan") -- sekarang MRP bisa murni FOB (tidak pernah punya
  // aduanRows sama sekali, lihat parseImport.ts) jadi cek keberadaannya lewat lengan_groups juga.
  if (aduanRows.length === 0 && lenganGroupRows.length === 0) throw new Error("MRP tidak ditemukan.");
  const materialRows: MaterialRow[] = (materialRowsRes.data ?? []).map((r) => ({
    id: r.id,
    lenganGroupId: r.lengan_group_id,
    warna: r.warna,
    lengan: r.lengan,
    qtyRoll: Number(r.qty_roll),
    ribKg: Number(r.rib_kg),
    kerahKg: Number(r.kerah_kg),
    mansetKg: Number(r.manset_kg),
    supplier: r.supplier,
    entitas: r.entitas ?? undefined,
    sentToPoAt: r.sent_to_po_at ?? undefined,
  }));
  const hargaMaklon: HargaMaklonRow[] = (hargaMaklonRes.data ?? []).map((r) => ({
    id: r.id,
    kodeVendor: r.kode_vendor,
    namaVendor: r.nama_vendor,
    tipeLengan: r.tipe_lengan,
    jenisHarga: r.jenis_harga,
    kapasitasMin: r.kapasitas_min ?? undefined,
    kapasitasMax: r.kapasitas_max ?? undefined,
    harga: Number(r.harga),
  }));
  const hargaFob: HargaFobRow[] = (hargaFobRes.data ?? []).map((r) => ({ id: r.id, vendorProduksi: r.vendor_produksi, item: r.item, hargaPerPcs: Number(r.harga_per_pcs) }));

  // Tahap 3 skema FOB (migration 0058/0059) -- grup catProd "FOB" yang belum pernah terkirim
  // (sent_to_po_at kosong) DAN benar-benar ada pemesanan (total_qty > 0). Grup ini TIDAK PERNAH
  // punya MaterialRow (lihat parseImport.ts), jadi tracking "sudah terkirim?"-nya lewat kolom
  // sendiri di lengan_groups, bukan lewat materialRows.sentToPoAt seperti CMT.
  const fobGroups = lenganGroupRows.filter((g) => g.cat_prod === "FOB" && Number(g.total_qty) > 0 && !g.sent_to_po_at);

  // Item 2026-09-18 (owner: "tetap bisa ajukan PO meskipun ada beberapa warna yang belum dipilih
  // suppliernya, jangan bocor ke Finance untuk warna yang belum dipilih") -- HANYA aduan pola yang
  // materialRow-nya SUDAH punya supplier DAN BELUM PERNAH ikut PO sebelumnya (sentToPoAt kosong)
  // yang diproses di sini. Warna yang belum ke-assign supplier TIDAK ikut qty PO Vendor Produksi
  // SAMA SEKALI (dulu ikut lewat vendorRows dari SEMUA aduanRows -- itu penyebab "bocor": vendor
  // disuruh produksi bahan yang tidak pernah dipesan) -- otomatis diproses lagi di panggilan
  // sendPoToFinanceAction BERIKUTNYA begitu supplier-nya sudah diisi.
  const sendableAduanRows = aduanRows.filter((a) => {
    const mr = materialRows.find((m) => m.lenganGroupId === a.lenganGroupId);
    return !!mr?.supplier && !mr.sentToPoAt;
  });
  if (sendableAduanRows.length === 0 && fobGroups.length === 0) {
    throw new Error("Belum ada warna dengan vendor material yang siap dikirim -- pilih vendor material dulu untuk minimal 1 warna.");
  }

  // Tahap 3 skema FOB -- 1 PO Produksi per (vendor, kategori), harga = qty x Harga FOB (Master
  // Data). Beda TOTAL dari alur CMT di atas: tidak ada roll/Aduan Pola sama sekali, harga sudah
  // fix dari Master Data (bukan hitung tiering seperti Harga Maklon) -- kalau kombinasi vendor+
  // kategori belum ada di Harga FOB, GAGALKAN seluruh pengajuan (termasuk bagian CMT-nya kalau ada)
  // dengan pesan jelas, supaya Procurement mengisi Master Data dulu alih-alih PO FOB diam-diam
  // tidak pernah terbit / terbit dengan harga 0.
  const fobGroupKey = (g: (typeof fobGroups)[number]) => `${g.vendor_default}|${g.kategori ?? ""}`;
  const fobBuckets = new Map<string, { vendor: string; kategori: string; qty: number; ids: string[] }>();
  for (const g of fobGroups) {
    const key = fobGroupKey(g);
    const cur = fobBuckets.get(key) ?? { vendor: g.vendor_default, kategori: g.kategori ?? "", qty: 0, ids: [] as string[] };
    cur.qty += Number(g.total_qty);
    cur.ids.push(g.id);
    fobBuckets.set(key, cur);
  }
  const fobEntries = Array.from(fobBuckets.values());
  const fobRateFor = (vendor: string, kategori: string): number => {
    const row = hargaFob.find((h) => h.vendorProduksi === vendor && h.item.trim().toLowerCase() === kategori.trim().toLowerCase());
    if (!row) {
      const vendorName = VENDOR_PRODUKSI[vendor]?.name ?? vendor;
      const available = hargaFob.filter((h) => h.vendorProduksi === vendor).map((h) => h.item);
      throw new Error(
        `Harga FOB untuk vendor ${vendorName} · item "${kategori || "(kosong)"}" belum ada di Master Data.` +
          (available.length > 0 ? ` Item yang sudah ada untuk vendor ini: ${available.join(", ")}.` : " Vendor ini belum punya baris Harga FOB sama sekali.") +
          ` Isi dulu di Master Data > Harga FOB.`
      );
    }
    return row.hargaPerPcs;
  };
  const fobMaklonPoIds = await Promise.all(fobEntries.map((e) => nextPoDisplayId("maklon_pos", "PO-MKL", [mrpId, e.vendor, e.kategori])));
  const fobMaklonPOs: MaklonPO[] = fobEntries.map((e, idx) => ({
    id: fobMaklonPoIds[idx],
    mrpId,
    vendorProduksi: e.vendor,
    qty: e.qty,
    amount: Math.round(e.qty * fobRateFor(e.vendor, e.kategori)),
    entity: "Tigalapan Indonesia",
    // Langsung "DELIVERY" (owner 2026-09-27: "langsung ke invoice, tanpa tracking") -- skip
    // FULL_WAITING_MATERIAL/PRODUCTION sepenuhnya, tidak ada PO Material/Good Receive/Cutting untuk
    // PO ini. Status ini TIDAK PERNAH berubah lagi setelah ini (sama seperti CMT sejak jalur lama
    // di-deprecate, lihat catatan maklonPoDisplayStatus di derive.ts) -- progres invoice-nya
    // dibaca dari MaklonInvoice yang match maklonPoId, bukan dari status mentah ini.
    status: "DELIVERY" as const,
    approved: false,
    cancelledLines: [],
    isFob: true,
    kategori: e.kategori,
  }));
  // approvalLevel/approvalLog/approvalSubmittedAt (matriks approval PO, migration 0055) diisi
  // BARENG cmtMaklonPOs lewat loop bersama di bawah (const submittedAt = ...) -- TIDAK diisi di
  // sini supaya timestamp-nya konsisten 1 nilai untuk seluruh pengajuan ini (CMT maupun FOB).

  const vendorRows = new Map<string, typeof aduanRows>();
  for (const a of sendableAduanRows) vendorRows.set(a.vendor, [...(vendorRows.get(a.vendor) ?? []), a]);

  const pairTotals = new Map<string, { vendor: string; supplier: string; rolls: number; colorMap: Map<string, ColorBreakdown> }>();
  // Entitas TIDAK diisi sistem (owner 2026-12-10): rincian warna dan entitas utama PO kosong sampai Finance memilih (PO Approval untuk Level 3-4,
  // halaman Payment untuk PO Level 1-2 yang tidak lewat Finance). Dulu diisi entitas pertama secara abjad (CV TIGALAPAN SUKSES INDO).
  const sentMaterialRowIds = new Set<string>();
  for (const a of sendableAduanRows) {
    const mr = materialRows.find((m) => m.lenganGroupId === a.lenganGroupId);
    const supplier = mr?.supplier;
    if (!supplier) continue;
    sentMaterialRowIds.add(mr!.id);
    const key = a.vendor + "|" + supplier;
    const cur = pairTotals.get(key) ?? { vendor: a.vendor, supplier, rolls: 0, colorMap: new Map<string, ColorBreakdown>() };
    cur.rolls += a.qtyRoll;
    const colorKey = a.warna + "|" + a.lengan;
    const cc = cur.colorMap.get(colorKey) ?? { warna: a.warna, lengan: a.lengan, rollCount: 0, entitas: undefined };
    cc.rollCount += a.qtyRoll;
    cur.colorMap.set(colorKey, cc);
    pairTotals.set(key, cur);
  }

  // PERFORMA: dulu 2 batch id generation terpisah (Promise.all maklonPoIds, BARU SETELAH itu
  // selesai, Promise.all materialPoIds) -- 2 round-trip berurutan padahal keduanya sama sekali
  // tidak saling bergantung (satu dari vendorRows, satu dari pairTotals, keduanya sudah dihitung
  // murni di atas tanpa I/O). Digabung jadi SATU Promise.all -- aman karena setiap panggilan
  // nextPoDisplayId (lib/mrp/repo/ids.ts, item 2026-09-13 "format ID PO deskriptif") sudah
  // menargetkan kombinasi (mrpId, vendor) / (mrpId, vendor, supplier) yang BERBEDA-BEDA per entry
  // (vendorEntries/pairEntries hasil grouping di atas, tidak pernah ada kombinasi yang sama 2x
  // dalam 1 batch ini), jadi tidak ada 2 candidate ID yang sama-sama "diperebutkan" secara
  // paralel -- pengecekan tabrakan per candidate (loop suffix -2/-3) tetap independen aman.
  const vendorEntries = Array.from(vendorRows.entries());
  const pairEntries = Array.from(pairTotals.values());
  const [maklonPoIds, materialPoIds] = await Promise.all([
    Promise.all(vendorEntries.map(([vendor]) => nextPoDisplayId("maklon_pos", "PO-MKL", [mrpId, vendor]))),
    Promise.all(pairEntries.map((p) => nextPoDisplayId("material_pos", "PO-SUP", [mrpId, p.vendor, p.supplier]))),
  ]);
  // Field2 di bawah (cancelledLines/invoicedByColor/availableRolls/invoicedRolls/status/approved/
  // daysSincePO) sengaja LANGSUNG diisi bentuk final MaklonPO/MaterialPO (bukan cuma kolom yang
  // dikirim ke database) -- dipakai bareng untuk payload insert MAUPUN return value ke store.ts.
  const cmtMaklonPOs: MaklonPO[] = vendorEntries.map(([vendor, rows], idx) => ({
    id: maklonPoIds[idx],
    mrpId,
    vendorProduksi: vendor,
    qty: rows.reduce((s, r) => s + r.qty, 0),
    amount: maklonAmountForVendor(hargaMaklon, vendor, rows),
    entity: "Tigalapan Indonesia",
    status: "FULL_WAITING_MATERIAL" as const,
    approved: false,
    cancelledLines: [],
  }));
  // Tahap 3 skema FOB -- gabung PO Produksi FOB (fobMaklonPOs, dihitung SEBELUM blok ini) dengan
  // PO Produksi CMT di atas, supaya insert/finalize/return di bawah menangani KEDUANYA sekaligus
  // tanpa duplikasi logika.
  const maklonPOs: MaklonPO[] = [...cmtMaklonPOs, ...fobMaklonPOs];
  const materialPOs: MaterialPO[] = pairEntries.map((p, idx) => {
    const colorBreakdown = Array.from(p.colorMap.values());
    const entitasCounts = new Map<string, number>();
    for (const c of colorBreakdown) if (c.entitas) entitasCounts.set(c.entitas, (entitasCounts.get(c.entitas) ?? 0) + c.rollCount);
    const majorityEntitas = Array.from(entitasCounts.entries()).sort((a2, b2) => b2[1] - a2[1])[0]?.[0] ?? "";
    return {
      id: materialPoIds[idx],
      mrpId,
      vendorProduksi: p.vendor,
      supplier: p.supplier,
      warna: colorBreakdown.length === 1 ? colorBreakdown[0].warna : colorBreakdown.map((c) => c.warna).join(", "),
      lengan: colorBreakdown[0].lengan,
      colorBreakdown,
      invoicedByColor: {},
      rollCount: p.rolls,
      availableRolls: p.rolls,
      invoicedRolls: 0,
      amount: materialAmountForPo(harga.hargaKain, harga.hargaKainPks, p.supplier, colorBreakdown),
      entity: majorityEntitas,
      status: "WAITING_INVOICE",
      approved: false,
      daysSincePO: 0,
    };
  });

  // Matriks Approval PO (migration 0055): level dari NILAI PO; pengajuan ini = langkah 1 (Procurement).
  const submittedAt = new Date().toISOString();
  for (const p of maklonPOs) Object.assign(p, initialApprovalFields(p.amount, submittedAt, submitter.actorName));
  // PO Material: LEVEL dari TOTAL per supplier di MRP ini (PO lama yang belum dibatalkan + PO baru), bukan nilai tiap PO.
  // PO lama yang belum disetujui di supplier yang sama ikut dinaikkan bila totalnya melewati batas level berikutnya.
  const supplierTotals = new Map<string, number>();
  {
    const { data: existingMat, error: existingMatErr } = await db.from("material_pos").select("supplier,amount").eq("mrp_id", mrpId).neq("status", "CANCELLED");
    if (existingMatErr) throw new Error(existingMatErr.message);
    for (const r of existingMat ?? []) supplierTotals.set(r.supplier, (supplierTotals.get(r.supplier) ?? 0) + Number(r.amount ?? 0));
    for (const p of materialPOs) supplierTotals.set(p.supplier, (supplierTotals.get(p.supplier) ?? 0) + p.amount);
    for (const [supplier, total] of supplierTotals) {
      const lvl = approvalLevelForAmount(total);
      await db.from("material_pos").update({ approval_level: lvl }).eq("mrp_id", mrpId).eq("supplier", supplier).eq("approved", false).neq("status", "CANCELLED").lt("approval_level", lvl);
    }
  }
  for (const p of materialPOs) Object.assign(p, initialApprovalFields(p.amount, submittedAt, submitter.actorName, supplierTotals.get(p.supplier)));

  // PERFORMA: maklon_pos & material_pos independen satu sama lain (tabel beda, tidak ada FK
  // antar keduanya) -- dulu ditulis berurutan (await, await), sekarang paralel. Insert
  // material_po_color_breakdown TETAP menunggu material_pos selesai lebih dulu (FK
  // material_po_id -- baris breakdown butuh PO induknya sudah ada di database).
  await Promise.all([
    maklonPOs.length > 0
      ? db.from("maklon_pos").insert(
          maklonPOs.map((p) => ({
            id: p.id,
            mrp_id: p.mrpId,
            vendor_produksi: p.vendorProduksi,
            qty: p.qty,
            amount: p.amount,
            entity: p.entity,
            status: p.status,
            approved: p.approved,
            approval_level: p.approvalLevel ?? null,
            approval_log: p.approvalLog ?? [],
            approval_submitted_at: p.approvalSubmittedAt ?? null,
            is_fob: p.isFob ?? false,
            kategori: p.kategori ?? null,
          }))
        )
      : Promise.resolve(),
    (async () => {
      if (materialPOs.length === 0) return;
      await db.from("material_pos").insert(
        materialPOs.map((p) => ({
          id: p.id,
          mrp_id: p.mrpId,
          vendor_produksi: p.vendorProduksi,
          supplier: p.supplier,
          warna: p.warna,
          lengan: p.lengan,
          roll_count: p.rollCount,
          available_rolls: p.rollCount,
          invoiced_rolls: 0,
          amount: p.amount,
          entity: p.entity || null,
          status: "WAITING_INVOICE",
          approved: false,
          days_since_po: 0,
          approval_level: p.approvalLevel ?? null,
          approval_log: p.approvalLog ?? [],
          approval_submitted_at: p.approvalSubmittedAt ?? null,
        }))
      );
      await db.from("material_po_color_breakdown").insert(
        materialPOs.flatMap((p) => p.colorBreakdown.map((c) => ({ material_po_id: p.id, warna: c.warna, lengan: c.lengan, roll_count: c.rollCount, entitas: c.entitas ?? null })))
      );
    })(),
  ]);

  // Sisa baris material (qty_roll>0) yang BELUM ikut PO manapun -- dari batch ini (belum ada
  // supplier) MAUPUN dari batch sebelumnya (kalau ada). mrp.po_sent cuma boleh true begitu tidak
  // ada sisa sama sekali -- selama masih ada sisa, MRP ini TETAP muncul di "MRP tanpa PO"
  // Procurement (lihat `selectable` di app/procurement/po-approval/page.tsx, filter `!poSent`)
  // supaya warna yang belum ke-assign bisa diproses lagi nanti, tidak hilang selamanya.
  // PO Level 1 (nilai kecil, <= Rp 2 juta): pengajuan Procurement = persetujuan final, langsung disetujui.
  for (const p of materialPOs) {
    if (p.approvalLevel === 1) {
      await finalizeMaterialPo(db, p.id);
      p.approved = true;
    }
  }
  for (const p of maklonPOs) {
    if (p.approvalLevel === 1) {
      await finalizeMaklonPo(db, p.id);
      p.approved = true;
    }
  }
  const needReview = [...materialPOs, ...maklonPOs].filter((p) => (p.approvalLevel ?? 1) >= 2).length;
  const outstandingAfter = materialRows.some((m) => m.qtyRoll > 0 && !m.sentToPoAt && !sentMaterialRowIds.has(m.id));
  const notifText = outstandingAfter
    ? `PO untuk ${mrpId} diajukan SEBAGIAN — ${materialPOs.length} PO material, ${maklonPOs.length} PO maklon (masih ada warna yang belum dipilih vendor material)`
    : `PO untuk ${mrpId} diajukan — ${materialPOs.length} PO material, ${maklonPOs.length} PO maklon`;
  const notifFull = notifText + (needReview > 0 ? ` — ${needReview} PO menunggu approval bertingkat (portal SCM)` : " — semua PO bernilai kecil (Level 1) langsung disetujui");

  // PERFORMA: tandai material_rows terkirim, tandai lengan_groups FOB terkirim (tahap 3), update
  // mrp.po_sent (kalau semua sudah tuntas), & notifikasi -- independen satu sama lain, paralel.
  const fobGroupIdsSent = fobEntries.flatMap((e) => e.ids);
  await Promise.all([
    db.from("material_rows").update({ sent_to_po_at: nowIso() }).in("id", Array.from(sentMaterialRowIds)),
    fobGroupIdsSent.length > 0 ? db.from("lengan_groups").update({ sent_to_po_at: nowIso() }).in("id", fobGroupIdsSent) : Promise.resolve(),
    outstandingAfter ? Promise.resolve() : db.from("mrp").update({ po_sent: true, po_sent_at: today() }).eq("id", mrpId),
    insertNotification(notif(notifFull, ["procurement"])),
  ]);

  // Kunci estimasi HPP PO Material yang baru diajukan (sesudah respons, tidak menahan Procurement).
  if (materialPOs.length > 0) after(() => freezeMaterialPoHpp([mrpId]));

  return { materialPOs, maklonPOs, mrpFullySent: !outstandingAfter };
}

/** Fetch SATU MaterialPO by id (+colorBreakdown & invoicedByColor-nya) -- targeted 3-tabel query
 *  paralel, bukan getFlowSnapshot() penuh (32 tabel). Pemetaan kolom persis
 *  lib/mrp/repo/snapshot.ts (dibaca ulang saat menulis ini) supaya bentuk objeknya identik dengan
 *  yang dulu dari snapshot -- caller-nya (splitMaterialPoByEntitas dkk, semua fungsi murni di
 *  derive.ts) tidak berubah sama sekali. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapMaterialPoRow(p: any, colorRows: any[], invoicedRows: any[]): MaterialPO {
  const colorBreakdown: ColorBreakdown[] = colorRows.map((c) => ({
    warna: c.warna,
    lengan: c.lengan,
    rollCount: Number(c.roll_count),
    entitas: c.entitas ?? undefined,
    fakturPajak: fakturPajakFromDb(c.faktur_pajak),
    originalRollCount: c.original_roll_count == null ? undefined : Number(c.original_roll_count),
  }));
  const invoicedByColor: Record<string, number> = {};
  for (const row of invoicedRows) invoicedByColor[row.color_key] = Number(row.invoiced_rolls);
  return {
    id: p.id,
    mrpId: p.mrp_id,
    vendorProduksi: p.vendor_produksi,
    supplier: p.supplier,
    warna: p.warna,
    lengan: p.lengan,
    colorBreakdown,
    invoicedByColor,
    rollCount: Number(p.roll_count),
    availableRolls: Number(p.available_rolls),
    invoicedRolls: Number(p.invoiced_rolls),
    amount: Number(p.amount),
    entity: p.entity ?? "",
    fakturPajak: fakturPajakFromDb(p.faktur_pajak),
    status: p.status,
    approved: p.approved,
    earlyRelease: p.early_release ? true : undefined,
    daysSincePO: p.days_since_po,
    approvalLevel: p.approval_level ?? undefined,
    approvalLog: (p.approval_log ?? []) as PoApprovalEntry[],
    approvalSubmittedAt: p.approval_submitted_at ?? undefined,
    changeRequestId: p.change_request_id ?? undefined,
  };
}

async function fetchOneMaterialPo(db: SupabaseClient, id: string): Promise<MaterialPO | undefined> {
  const [poRes, colorRes, invoicedRes] = await Promise.all([
    db.from("material_pos").select("*").eq("id", id).maybeSingle(),
    db.from("material_po_color_breakdown").select("*").eq("material_po_id", id),
    db.from("material_po_invoiced_by_color").select("*").eq("material_po_id", id),
  ]);
  if (!poRes.data) return undefined;
  return mapMaterialPoRow(poRes.data, colorRes.data ?? [], invoicedRes.data ?? []);
}

/** Fetch materialPOs yang cocok filter (mis. belum approved & belum cancelled, untuk 1
 *  mrp+vendor atau seluruh app) -- 3 query (bukan getFlowSnapshot() 32-tabel): baris PO yang
 *  match `whereApproved`/`whereMrpVendor`, LALU color-breakdown/invoiced-by-color-nya di-scope
 *  ke id PO yang ketemu itu saja (`.in("material_po_id", ids)`). Dipakai
 *  approveAllMaterialPosAction (seluruh app) & approveVendorMaterialPosAction (1 mrp+vendor). */
async function fetchUnapprovedMaterialPos(db: SupabaseClient, scope: { mrpId: string; vendorProduksi: string } | undefined): Promise<MaterialPO[]> {
  let q = db.from("material_pos").select("*").eq("approved", false).neq("status", "CANCELLED");
  if (scope) q = q.eq("mrp_id", scope.mrpId).eq("vendor_produksi", scope.vendorProduksi);
  const poRes = await q;
  const rows = poRes.data ?? [];
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [colorRes, invoicedRes] = await Promise.all([
    db.from("material_po_color_breakdown").select("*").in("material_po_id", ids),
    db.from("material_po_invoiced_by_color").select("*").in("material_po_id", ids),
  ]);
  const colorByPo = new Map<string, typeof colorRes.data>();
  for (const c of colorRes.data ?? []) colorByPo.set(c.material_po_id, [...(colorByPo.get(c.material_po_id) ?? []), c]);
  const invoicedByPo = new Map<string, typeof invoicedRes.data>();
  for (const i of invoicedRes.data ?? []) invoicedByPo.set(i.material_po_id, [...(invoicedByPo.get(i.material_po_id) ?? []), i]);
  return rows.map((p) => mapMaterialPoRow(p, colorByPo.get(p.id) ?? [], invoicedByPo.get(p.id) ?? []));
}

/** Fitur "Bulatkan Roll" (owner 2026-09-18): roll_count di material_po_color_breakdown kadang
 *  pecahan (mis. 4.98) -- apa adanya dari kolom "QTY ROLL" sheet Aduan Pola Excel yang di-upload
 *  (parseImport.ts TIDAK membulatkan), bukan bug. Owner ingin bisa membulatkan PO yang SUDAH
 *  terbuat, tapi tetap bisa dikembalikan ke pecahan semula SELAMA Finance belum approve PO itu --
 *  scope KEDUA fungsi di bawah SELALU `!approved && status!=CANCELLED` (lewat
 *  fetchUnapprovedMaterialPos yang sudah ada), jadi PO yang sudah di-approve otomatis tidak
 *  pernah tersentuh sama sekali, tidak perlu guard tambahan.
 *
 *  Nilai asli disimpan di original_roll_count (migration 0047) SELAMA proses pembulatan aktif --
 *  null berarti "tidak sedang dibulatkan" (baik karena memang bulat, atau belum disentuh/sudah
 *  dikembalikan). material_pos.roll_count/available_rolls ikut disesuaikan ke SUM roll_count baru
 *  supaya tetap konsisten (invoiced_rolls dibiarkan apa adanya -- PO belum approved harusnya belum
 *  pernah diinvoice, tapi tetap dihitung dari situ untuk jaga-jaga). */
export async function roundMaterialPoRollCountsAction(): Promise<{ affectedPoIds: string[] }> {
  await requireInternalRole(await requireSession(), "procurement", "update");
  const db = supabaseServer();
  const pos = await fetchUnapprovedMaterialPos(db, undefined);
  const affectedPoIds: string[] = [];
  for (const po of pos) {
    if (!po.colorBreakdown.some((c) => c.originalRollCount == null && !Number.isInteger(c.rollCount))) continue;
    // Revisi 2026-11-26 (owner, template KID 0,5 + 0,5 roll per warna): dibulatkan per WARNA (total warna dibulatkan, roll utuh dibagi ke lengan
    // dengan pecahan/qty terbesar), bukan per baris warna·lengan yang membuat 0,5 + 0,5 menjadi 1 + 1. Seri pecahan dipecahkan lewat qty Aduan Pola.
    const { data: aduanQty } = await db.from("aduan_pola_rows").select("warna,lengan,qty").eq("mrp_id", po.mrpId).eq("vendor", po.vendorProduksi);
    const qtyByKey = new Map<string, number>();
    for (const a of aduanQty ?? []) qtyByKey.set(`${a.warna}|${a.lengan}`, (qtyByKey.get(`${a.warna}|${a.lengan}`) ?? 0) + Number(a.qty ?? 0));
    const plan = planRollRoundingByWarna(po.colorBreakdown, (c) => qtyByKey.get(`${c.warna}|${c.lengan}`) ?? 0);
    if (plan.size === 0) continue;
    affectedPoIds.push(po.id);
    await Promise.all(
      Array.from(plan.entries()).map(([c, rolled]) =>
        db
          .from("material_po_color_breakdown")
          .update({ roll_count: rolled, original_roll_count: c.rollCount })
          .eq("material_po_id", po.id)
          .eq("warna", c.warna)
          .eq("lengan", c.lengan)
      )
    );
    const newRollCount = po.colorBreakdown.reduce((sum, c) => sum + (plan.get(c) ?? c.rollCount), 0);
    const { error } = await db.from("material_pos").update({ roll_count: newRollCount, available_rolls: newRollCount - po.invoicedRolls }).eq("id", po.id);
    if (error) throw new Error(error.message);
  }
  // Roll berubah: estimasi HPP terkunci PO itu dihitung ulang.
  if (affectedPoIds.length > 0) {
    const mrps = Array.from(new Set(pos.filter((p) => affectedPoIds.includes(p.id)).map((p) => p.mrpId)));
    after(() => freezeMaterialPoHpp(mrps, affectedPoIds));
  }
  return { affectedPoIds };
}

/** Kembalikan ke pecahan semula (kebalikan roundMaterialPoRollCountsAction) -- lihat catatan di
 *  atas untuk penjelasan lengkap & alasan scope `!approved`. */
export async function revertMaterialPoRollRoundingAction(): Promise<{ affectedPoIds: string[] }> {
  await requireInternalRole(await requireSession(), "procurement", "delete");
  const db = supabaseServer();
  const pos = await fetchUnapprovedMaterialPos(db, undefined);
  const affectedPoIds: string[] = [];
  for (const po of pos) {
    const toRevert = po.colorBreakdown.filter((c) => c.originalRollCount != null);
    if (toRevert.length === 0) continue;
    affectedPoIds.push(po.id);
    await Promise.all(
      toRevert.map((c) =>
        db
          .from("material_po_color_breakdown")
          .update({ roll_count: c.originalRollCount, original_roll_count: null })
          .eq("material_po_id", po.id)
          .eq("warna", c.warna)
          .eq("lengan", c.lengan)
      )
    );
    const newRollCount = po.colorBreakdown.reduce((sum, c) => sum + (toRevert.includes(c) ? c.originalRollCount! : c.rollCount), 0);
    const { error } = await db.from("material_pos").update({ roll_count: newRollCount, available_rolls: newRollCount - po.invoicedRolls }).eq("id", po.id);
    if (error) throw new Error(error.message);
  }
  if (affectedPoIds.length > 0) {
    const mrps = Array.from(new Set(pos.filter((p) => affectedPoIds.includes(p.id)).map((p) => p.mrpId)));
    after(() => freezeMaterialPoHpp(mrps, affectedPoIds));
  }
  return { affectedPoIds };
}

export async function approveMaterialPoAction(id: string): Promise<void> {
  const actor = await requireInternalRoleWithActor("finance", "update");
  const db = supabaseServer();
  const po = await fetchOneMaterialPo(db, id);
  if (!po) return;
  // Matriks Approval PO (migration 0055): ini = persetujuan langkah Finance (FAT Manager); PO lama
  // (tanpa level) tetap langsung final. Lihat financeApproveMaterialPo.
  await financeApproveMaterialPo(db, po, actor.actorName);
}

/** Dipakai approveMaterialPoAction: kalau splitMaterialPoByEntitas menghasilkan >1 PO baru,
 *  hapus PO lama & insert semua bagian hasil split (dengan children color_breakdown +
 *  invoiced_by_color-nya) -- kalau cuma 1 bagian (tidak ke-split), cukup UPDATE approved=true. */
async function writeMaterialPoSplit(db: ReturnType<typeof supabaseServer>, originalId: string, parts: MaterialPO[]) {
  if (parts.length === 1 && parts[0].id === originalId) {
    // Entitas ikut disimpan: PO satu entitas mengambil entitas warnanya (splitMaterialPoByEntitas), bukan entitas utama yang lama.
    await db.from("material_pos").update({ approved: true, entity: parts[0].entity || null, ...(parts[0].fakturPajak === undefined ? {} : { faktur_pajak: parts[0].fakturPajak }) }).eq("id", originalId);
    return;
  }
  await db.from("material_pos").delete().eq("id", originalId);
  await db.from("material_pos").insert(
    parts.map((p) => ({
      id: p.id,
      mrp_id: p.mrpId,
      vendor_produksi: p.vendorProduksi,
      supplier: p.supplier,
      warna: p.warna,
      lengan: p.lengan,
      roll_count: p.rollCount,
      available_rolls: p.availableRolls,
      invoiced_rolls: p.invoicedRolls,
      amount: p.amount,
      entity: p.entity,
      ...(p.fakturPajak === undefined ? {} : { faktur_pajak: p.fakturPajak }),
      status: p.status,
      approved: p.approved,
      days_since_po: p.daysSincePO,
      approval_level: p.approvalLevel ?? null,
      approval_log: p.approvalLog ?? [],
      approval_submitted_at: p.approvalSubmittedAt ?? null,
    }))
  );
  await db.from("material_po_color_breakdown").insert(
    parts.flatMap((p) => p.colorBreakdown.map((c) => ({ material_po_id: p.id, warna: c.warna, lengan: c.lengan, roll_count: c.rollCount, entitas: c.entitas ?? null, ...(c.fakturPajak === undefined ? {} : { faktur_pajak: c.fakturPajak }) })))
  );
  const invoicedRows = parts.flatMap((p) => Object.entries(p.invoicedByColor).map(([colorKey, rolls]) => ({ material_po_id: p.id, color_key: colorKey, invoiced_rolls: rolls })));
  if (invoicedRows.length > 0) await db.from("material_po_invoiced_by_color").insert(invoicedRows);
}

export async function approveMaklonPoAction(id: string): Promise<void> {
  const actor = await requireInternalRoleWithActor("finance", "update");
  const db = supabaseServer();
  // Approve HANYA mengubah `approved` -- status FULL/PARTIAL_WAITING_MATERIAL dipertahankan
  // apa adanya (lihat finalizeMaklonPo). Matriks Approval PO (migration 0055): ini = persetujuan
  // langkah Finance; PO lama (tanpa level) tetap langsung final.
  await financeApproveMaklonPo(db, id, actor.actorName);
}

/** Finance membatalkan persetujuan PO Produksi yang SUDAH disetujui (satu PO atau semua PO satu vendor), supaya kembali ke daftar
 *  menunggu approval Finance. Hanya selagi vendor belum bergerak: PO belum dimulai/ditutup, belum ada roll resting/cutting, belum ada koli.
 *  Persetujuan Finance dihapus dari approval_log (persetujuan SCM/GM tetap); PO di bawah Level 3 (tanpa langkah Finance) menarik persetujuan
 *  terakhir yang menutupnya sehingga kembali ke antrean approver itu (mis. SCM); PO lama tanpa matriks cukup approved=false. Semua-atau-tidak:
 *  satu PO yang tidak memenuhi syarat menggagalkan seluruh permintaan. Alasan ditolak dikembalikan sebagai nilai (ActionResult). */
export async function cancelMaklonPoApprovalAction(ids: string[], reason: string): Promise<ActionResult<{ cancelled: number }>> {
  return toActionResult(async () => {
    const actor = await requireInternalRoleWithActor("finance", "delete");
    if (!reason.trim()) throw new Error("Alasan pembatalan wajib diisi.");
    const poIds = Array.from(new Set(ids));
    if (poIds.length === 0) throw new Error("Tidak ada PO yang dipilih.");
    const db = supabaseServer();
    const { data: pos, error } = await db
      .from("maklon_pos")
      .select("id,mrp_id,vendor_produksi,status,approved,approval_level,approval_log,started_colors,closed_at")
      .in("id", poIds);
    if (error) throw new Error(error.message);
    if ((pos?.length ?? 0) !== poIds.length) throw new Error("Ada PO yang tidak ditemukan.");

    const plans: { po: NonNullable<typeof pos>[number]; nextLog: PoApprovalEntry[] | null }[] = [];
    for (const po of pos ?? []) {
      const label = `PO ${po.id}`;
      if (!po.approved) throw new Error(`${label} belum disetujui.`);
      if (po.closed_at) throw new Error(`${label} sudah ditutup/dibatalkan.`);
      if (po.status !== "FULL_WAITING_MATERIAL" && po.status !== "PARTIAL_WAITING_MATERIAL") throw new Error(`${label} sudah berstatus ${po.status} -- produksi sudah berjalan, tidak bisa dibatalkan approval-nya.`);
      if (Array.isArray(po.started_colors) && po.started_colors.length > 0) throw new Error(`${label} sudah mulai produksi untuk sebagian warna.`);
      const [batches, kolis] = await Promise.all([
        db.from("production_batches").select("id", { count: "exact", head: true }).eq("mrp_id", po.mrp_id).eq("vendor_produksi", po.vendor_produksi),
        db.from("delivery_kolis").select("id", { count: "exact", head: true }).eq("mrp_id", po.mrp_id).eq("vendor_produksi", po.vendor_produksi),
      ]);
      if (batches.error) throw new Error(batches.error.message);
      if (kolis.error) throw new Error(kolis.error.message);
      if ((batches.count ?? 0) > 0) throw new Error(`${label}: vendor sudah punya roll di Resting/Cutting.`);
      if ((kolis.count ?? 0) > 0) throw new Error(`${label}: vendor sudah membuat koli pengiriman.`);

      if (po.approval_level == null) {
        plans.push({ po, nextLog: null });
        continue;
      }
      const log = (po.approval_log ?? []) as PoApprovalEntry[];
      // Hanya persetujuan Finance pada siklus berjalan (sejak pengajuan terakhir) yang dihapus.
      let start = 0;
      for (let i = log.length - 1; i >= 0; i--) {
        if (log[i].step === 1 && log[i].action === "APPROVED") {
          start = i;
          break;
        }
      }
      // PO Level 3-4: hapus persetujuan Finance (PO kembali ke antrean Finance). PO di bawah Level 3 tidak melewati langkah Finance:
      // yang ditarik adalah persetujuan terakhir yang menutup PO itu (mis. SCM di Level 2), jadi PO kembali ke antrean approver itu.
      let nextLog = log.filter((e, i) => !(i >= start && e.role === "finance" && e.action === "APPROVED"));
      if (nextLog.length === log.length) {
        const steps = log.filter((e, i) => i >= start && e.action === "APPROVED" && e.step > 1).map((e) => e.step);
        if (steps.length === 0) throw new Error(`${label} berada di Level 1 (disetujui otomatis saat diajukan Procurement) -- tidak ada langkah persetujuan yang bisa ditarik. Gunakan Tarik kembali/Batalkan dari Procurement atau Sysadmin.`);
        const lastStep = Math.max(...steps);
        nextLog = log.filter((e, i) => !(i >= start && e.action === "APPROVED" && e.step === lastStep));
      }
      plans.push({ po, nextLog });
    }

    for (const { po, nextLog } of plans) {
      const patch: { approved: boolean; approval_log?: PoApprovalEntry[] } = { approved: false };
      if (nextLog) patch.approval_log = nextLog;
      const { error: updErr } = await db.from("maklon_pos").update(patch).eq("id", po.id).eq("approved", true);
      if (updErr) throw new Error(updErr.message);
      await logInternalAction(actor, `CANCEL_MAKLON_PO_APPROVAL: ${reason.trim()}`, "maklon_po", po.id);
      await insertNotification(notif(`Persetujuan PO Produksi ${po.id} (${po.mrp_id}) dibatalkan Finance — alasan: ${reason.trim()}. PO ditarik dari PO Produksi Saya sampai disetujui lagi.`, ["vendorMaklon"], po.vendor_produksi));
    }
    // Tanggal "PO Approved" MRP = saat SEMUA PO-nya approved; begitu ada yang ditarik, kosongkan (terisi lagi otomatis saat semuanya approved).
    for (const mrpId of new Set(plans.map((p) => p.po.mrp_id))) await db.from("mrp").update({ po_approved_at: null }).eq("id", mrpId);
    await insertNotification(notif(`Persetujuan ${plans.length} PO Produksi dibatalkan Finance (${plans.map((p) => p.po.id).join(", ")}) — alasan: ${reason.trim()}. PO kembali menunggu approval ulang.`, ["procurement", "scm", "finance"]));
    return { cancelled: plans.length };
  });
}

// =========================================================================
// Invoicing (raw material)
// =========================================================================

/** Simpan lampiran PV ke invoice_pv_files (migration 0066). Kalau tabelnya belum ada (migration belum dijalankan),
 *  jatuh ke kolom lama raw_material_invoices.bukti_pv_storage_path supaya fitur tetap jalan. Dipanggil SETELAH baris
 *  invoice berhasil di-insert (FK). */
async function saveInvoicePvFile(db: ReturnType<typeof supabaseServer>, invoiceId: string, dataUrl?: string | null, fileName?: string | null): Promise<void> {
  if (!dataUrl) return;
  const { error } = await db.from("invoice_pv_files").upsert({ invoice_id: invoiceId, data_url: dataUrl, file_name: fileName ?? null });
  if (!error) return;
  const { error: fallbackErr } = await db.from("raw_material_invoices").update({ bukti_pv_storage_path: dataUrl }).eq("id", invoiceId);
  if (fallbackErr) throw new Error(`Gagal menyimpan lampiran Paying Voucher: ${fallbackErr.message}`);
}

/** Ambil PDF lampiran PV 1 invoice on-demand (tidak ikut snapshot, lihat migration 0066) -- pola & hak akses SAMA
 *  dengan getInvoicePaymentProofAction: Finance/Procurement/Sysadmin, atau vendor tujuan invoice itu sendiri. */
export async function getInvoiceBuktiPvAction(invoiceId: string): Promise<ActionResult<{ dataUrl: string; fileName?: string } | null>> {
  // Revisi 2026-10-22: alasan penolakan dikembalikan sebagai NILAI -- di production Next.js menyembunyikan pesan Error
  // yang di-throw Server Action (klien hanya melihat "Minified React error #441"), jadi pengguna tidak tahu sebabnya.
  try {
    return { ok: true, data: await getInvoiceBuktiPvImpl(invoiceId) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function getInvoiceBuktiPvImpl(invoiceId: string): Promise<{ dataUrl: string; fileName?: string } | null> {
  const session = await requireSession();
  const db = supabaseServer();
  // Sesi bisa memuat login internal DAN login vendor sekaligus (satu browser, dua login). Akses internal diperiksa DULU:
  // dulu sesi yang kebetulan juga login sebagai vendor selalu dicek sebagai vendor, sehingga Finance/Procurement yang
  // masih punya login vendor di browser yang sama ditolak "bukan milik vendor Anda".
  const internalOk = ["finance", "procurement", "sysadmin"].some((r) => session.internalRoles.includes(r as (typeof session.internalRoles)[number]));
  if (!internalOk) {
    if (!session.vendorId) requireAnyInternalRole(session, ["finance", "procurement", "sysadmin"]);
    const { data: inv } = await db.from("raw_material_invoices").select("destination_vendor").eq("id", invoiceId).maybeSingle();
    if (inv?.destination_vendor !== session.vendorId) throw new Error("Forbidden: invoice ini bukan milik vendor Anda.");
  }
  const { data } = await db.from("invoice_pv_files").select("data_url,file_name").eq("invoice_id", invoiceId).maybeSingle();
  if (data) return { dataUrl: data.data_url, fileName: data.file_name ?? undefined };
  // Fallback: invoice lama / migration 0066 belum dijalankan -- PDF masih di kolom lama.
  const { data: old } = await db.from("raw_material_invoices").select("bukti_pv_storage_path,bukti_pv_file_name").eq("id", invoiceId).maybeSingle();
  if (!old?.bukti_pv_storage_path) return null;
  return { dataUrl: old.bukti_pv_storage_path, fileName: old.bukti_pv_file_name ?? undefined };
}

type BookInvoiceInput = { colorEntries: ColorEntry[]; addBuys: AddBuyItem[]; diskon: number; kodeTransaksi: string; noInvoiceVendor: string; downpayment?: number; buktiPvDataUrl?: string; buktiPvFileName?: string };

/** Revisi 2026-10-20: alasan penolakan dikembalikan sebagai NILAI ({ ok: false, error }) -- di production Next.js
 *  menyembunyikan pesan Error yang di-throw Server Action, jadi pesan jatah PO di bawah tidak akan sampai ke
 *  Procurement kalau dilempar. Store memanggil `unwrapAction` yang melempar ulang di sisi klien. */
export async function bookInvoiceAction(poId: string, input: BookInvoiceInput): Promise<ActionResult<void>> {
  try {
    await bookInvoiceImpl(poId, input);
    return { ok: true, data: undefined };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Mengembalikan id invoice (PV) yang baru dibuat. */
async function bookInvoiceImpl(poId: string, input: BookInvoiceInput, opts: { paidAddition?: boolean } = {}): Promise<string> {
  await requireInternalRole(await requireSession(), "procurement", "create");
  // Item revisi 2026-09-17 (owner: "action create invoice/payment invoice tidak bisa dilakukan
  // kalau tidak upload lampiran invoice/bukti pembayaran"): dulu CUMA dicek client-side
  // (canSubmit di paying-voucher-wizard.tsx) -- server percaya begitu saja kalau field ini kosong
  // (`?? null`). Sekarang ditegakkan ULANG di sini, sama prinsipnya dengan qty/rate yang sudah
  // lebih dulu tidak dipercaya dari client di action-action lain.
  if (!input.buktiPvDataUrl) throw new Error("Bukti Paying Voucher (PDF) wajib diupload sebelum invoice bisa diajukan.");
  const db = supabaseServer();
  const { data: po, error: poErr } = await db.from("material_pos").select("*").eq("id", poId).single();
  if (poErr || !po) throw new Error("PO material tidak ditemukan.");
  // Paying Voucher hanya untuk PO yang sudah disetujui, kecuali PO bertanda dispensasi Sysadmin (migration 0090: bahan sudah ada di vendor).
  if (!po.approved && !po.early_release) throw new Error(`PO ${poId} belum disetujui, belum bisa dibuatkan Paying Voucher.`);
  // Tambahan warna sudah dibayar (migration 0099): PV-nya wajib lewat wadah tersendiri yang sekaligus mencatat bukti bayar, supaya tidak masuk antrean bayar Finance.
  if (po.change_request_id && !opts.paidAddition) throw new Error(`PO ${poId} berasal dari tambahan warna yang sudah dibayar. Buat PV-nya di wadah "Tambahan warna sudah dibayar" (bukti bayar ikut diunggah).`);
  if (opts.paidAddition && !po.change_request_id) throw new Error(`PO ${poId} bukan PO tambahan warna sudah dibayar.`);

  // Pengaman jatah PO (owner 2026-10-20): jumlah roll yang ditagihkan per warna·LENGAN tidak boleh melebihi sisa
  // jatah PO. Kasus nyata (W38_MKS, BURGUNDY): dua invoice dibukukan berurutan memakai sisa jatah yang SAMA (data
  // klien basi) sehingga 8 roll Pendek tercatat padahal PO hanya 4 -- vendor lalu melihat "belum diterima 4" di Panjang.
  // Dicek ulang di sini dari data server, bukan dari hitungan klien.
  {
    const [{ data: breakdown }, { data: invoicedRows }] = await Promise.all([
      db.from("material_po_color_breakdown").select("warna,lengan,roll_count").eq("material_po_id", poId),
      db.from("material_po_invoiced_by_color").select("color_key,invoiced_rolls").eq("material_po_id", poId),
    ]);
    const invoicedByKey = new Map((invoicedRows ?? []).map((r) => [r.color_key as string, Number(r.invoiced_rolls)]));
    const wanted = new Map<string, number>();
    for (const c of input.colorEntries) {
      const k = `${c.warna}|${c.lengan}`;
      wanted.set(k, (wanted.get(k) ?? 0) + c.rolls.length);
    }
    // Jatah PECAHAN (owner 2026-12-01, W46_NEW_COLOUR: 0,5 Pendek + 0,5 Panjang = 1 roll nyata): roll fisik tidak bisa dipecah, jadi satu lengan boleh menampung
    // roll UTUH di atas jatahnya asalkan kelebihannya kurang dari 1 roll (`rollCap` membulatkan sisa jatah ke atas) DAN total roll warna itu tidak melebihi
    // total jatah warna (dibulatkan ke atas). Kelebihan sungguhan (mis. 8 Pendek untuk jatah 4) tetap ditolak. Sesudah tersimpan, kelebihan dipindah ke lengan
    // yang masih kurang (`rebalanceInvoiced`, di bawah) supaya jatah per lengan tetap sama dengan pesanan.
    const wantedByWarna = new Map<string, number>();
    for (const [k, qty] of wanted) {
      if (qty <= 0) continue;
      const [warna, lengan] = k.split("|");
      const row = (breakdown ?? []).find((b) => b.warna === warna && b.lengan === lengan);
      if (!row) throw new Error(`Warna ${warna} · ${lengan} tidak ada di PO ${poId}. Periksa lengan roll di invoice ini.`);
      const ordered = Number(row.roll_count);
      const invoiced = invoicedByKey.get(k) ?? 0;
      const remaining = ordered - invoiced;
      if (qty > rollCap(remaining)) {
        throw new Error(
          `Jatah PO ${poId} untuk ${warna} · ${lengan} hanya tersisa ${Math.max(0, remaining)} roll (dipesan ${ordered}, sudah ditagih ${invoiced}), tetapi invoice ini mengisi ${qty} roll. ` +
            `Pindahkan kelebihannya ke lengan lain yang masih punya sisa jatah, lalu simpan ulang.`
        );
      }
      wantedByWarna.set(warna, (wantedByWarna.get(warna) ?? 0) + qty);
    }
    for (const [warna, qty] of wantedByWarna) {
      const rowsW = (breakdown ?? []).filter((b) => b.warna === warna);
      const remainingW = rowsW.reduce((a, b) => a + Number(b.roll_count) - (invoicedByKey.get(`${warna}|${b.lengan}`) ?? 0), 0);
      if (qty > rollCap(remainingW)) {
        throw new Error(`Jatah PO ${poId} untuk warna ${warna} hanya tersisa ${Math.max(0, remainingW)} roll, tetapi invoice ini mengisi ${qty} roll.`);
      }
    }
  }

  const qtyReady = input.colorEntries.reduce((a, c) => a + c.rolls.length, 0);
  const materialTotal = input.colorEntries.reduce((a, c) => a + c.hargaPerRoll * c.rolls.reduce((s, w) => s + w, 0), 0);
  const addBuyTotal = input.addBuys.reduce((a, b) => a + b.totalHarga, 0);
  const totalBiaya = materialTotal + addBuyTotal - input.diskon;
  // Downpayment (uang muka) dari invoice supplier template baru (FABRIKU, 2026-11-20): total_biaya TETAP nilai penuh PV (dasar HPP per roll,
  // Posisi Stok, laporan bahan), sedangkan yang dibayar Finance hanya sisanya: DP dicatat sebagai kredit deposit supplier yang LANGSUNG
  // diterapkan ke invoice ini (DEBIT source_invoice_id), persis pola PV pengganti klaim -- outstandingAmountForInvoice (derive.ts) dan
  // setInvoicesPaidAction sudah menetto DEBIT itu dari tagihan.
  const downpayment = Math.round(Number(input.downpayment ?? 0));
  if (!Number.isFinite(downpayment) || downpayment < 0) throw new Error("Downpayment tidak valid.");
  if (downpayment > 0 && downpayment >= Math.round(totalBiaya)) {
    throw new Error(`Downpayment (Rp ${downpayment.toLocaleString("id-ID")}) harus lebih kecil dari total PV (Rp ${Math.round(totalBiaya).toLocaleString("id-ID")}).`);
  }
  const invoiceId = await nextReadableId("INV");

  // Kode roll dari invoice supplier (upload FABRIKU): hanya dipakai kalau paralel ke rolls; harus unik di seluruh ERP -- dicek SEBELUM
  // invoice ditulis, supaya kode yang sudah dipakai roll lain menggagalkan pembukuan dengan pesan jelas (bukan di Good Receive).
  const rollCodeOf = (c: ColorEntry, idx: number): string | null => {
    if (!c.codeRolls || c.codeRolls.length !== c.rolls.length) return null;
    return c.codeRolls[idx]?.trim() || null;
  };
  {
    const entries = input.colorEntries.flatMap((c) =>
      c.rolls.map((_, idx) => ({ invoiceId, warna: c.warna, lengan: c.lengan, rollIndex: idx, codeRoll: rollCodeOf(c, idx) ?? "" })).filter((e) => e.codeRoll)
    );
    if (entries.length > 0) await assertRollCodesUnique(db, entries);
  }

  const { error: insErr } = await db.from("raw_material_invoices").insert({
    id: invoiceId,
    po_id: poId,
    mrp_id: po.mrp_id,
    vendor_produksi: po.vendor_produksi,
    supplier: po.supplier,
    qty_ready: qtyReady,
    diskon: input.diskon,
    total_biaya: totalBiaya,
    kode_transaksi: input.kodeTransaksi,
    no_invoice_vendor: input.noInvoiceVendor,
    entity: po.entity,
    ...(po.faktur_pajak == null ? {} : { faktur_pajak: po.faktur_pajak }),
    status: "INVOICED",
    destination_vendor: po.vendor_produksi,
    booked_at: today(),
    bukti_pv_file_name: input.buktiPvFileName ?? "bukti-pv.pdf",
  });
  if (insErr) throw new Error(`Gagal booking invoice: ${insErr.message}`);
  if (downpayment > 0) {
    // Dicatat SEGERA setelah invoice (sebelum langkah lain): kalau gagal, invoice dibatalkan supaya tidak ada PV tanpa DP yang terbayar penuh.
    const creditId = await nextReadableId("VDP");
    const debitId = await nextReadableId("VDP");
    const ref = input.noInvoiceVendor || input.kodeTransaksi || invoiceId;
    const rollback = async (msg: string): Promise<never> => {
      await db.from("vendor_deposits").delete().in("id", [creditId, debitId]);
      await db.from("raw_material_invoices").delete().eq("id", invoiceId);
      throw new Error(`Downpayment gagal dicatat, PV dibatalkan (tidak ada yang tersimpan): ${msg}`);
    };
    const { error: crErr } = await db.from("vendor_deposits").insert({
      id: creditId,
      supplier: po.supplier,
      kind: "CREDIT",
      amount: downpayment,
      note: `Downpayment invoice ${ref} (PO ${poId}, vendor produksi ${po.vendor_produksi}), dibayar sebelum PV.`,
    });
    if (crErr) await rollback(crErr.message);
    const { error: dbErr } = await db.from("vendor_deposits").insert({
      id: debitId,
      supplier: po.supplier,
      kind: "DEBIT",
      amount: downpayment,
      source_invoice_id: invoiceId,
      note: `Otomatis diterapkan: downpayment invoice ${ref} ke PV ${invoiceId}. Sisa yang dibayar Rp ${Math.round(totalBiaya - downpayment).toLocaleString("id-ID")}.`,
    });
    if (dbErr) await rollback(dbErr.message);
  }
  await saveInvoicePvFile(db, invoiceId, input.buktiPvDataUrl, input.buktiPvFileName ?? "bukti-pv.pdf");

  for (const c of input.colorEntries) {
    const colorId = `${invoiceId}-${c.warna}-${c.lengan}`;
    await db.from("raw_material_invoice_colors").insert({ id: colorId, invoice_id: invoiceId, warna: c.warna, lengan: c.lengan, harga_per_roll: c.hargaPerRoll });
    if (c.rolls.length > 0) {
      // Item revisi 2026-09-08 (owner: "Belum ada input kode lot per rollnya"): kode lot sekarang
      // diinput Procurement DI SINI (paying-voucher-wizard.tsx, ColorEntry.lots -- paralel index
      // ke rolls) alih-alih di-generate random nanti di Good Receive vendor (lihat catatan di
      // markRollArrivedAction & receiving/page.tsx).
      await db
        .from("raw_material_invoice_rolls")
        .insert(c.rolls.map((grossKg, idx) => ({ invoice_color_id: colorId, roll_index: idx, gross_kg: grossKg, code_lot: c.lots?.[idx]?.trim() || null, code_roll: rollCodeOf(c, idx) })));
    }
  }
  if (input.addBuys.length > 0) {
    await db
      .from("raw_material_invoice_addbuys")
      .insert(input.addBuys.map((b) => ({ id: b.id, invoice_id: invoiceId, item: b.item, warna: b.warna || null, berat_kg: b.beratKg, harga_per_kg: b.hargaPerKg ?? null, total_harga: b.totalHarga, remark: b.remark || null })));
  }

  const invoicedByColor: Record<string, number> = {};
  for (const c of input.colorEntries) {
    const key = `${c.warna}|${c.lengan}`;
    invoicedByColor[key] = c.rolls.length;
  }
  const { data: existingInvoiced } = await db.from("material_po_invoiced_by_color").select("color_key,invoiced_rolls").eq("material_po_id", poId);
  for (const [colorKey, addRolls] of Object.entries(invoicedByColor)) {
    const prior = existingInvoiced?.find((r) => r.color_key === colorKey)?.invoiced_rolls ?? 0;
    await db.from("material_po_invoiced_by_color").upsert({ material_po_id: poId, color_key: colorKey, invoiced_rolls: prior + addRolls });
  }
  // Jatah pecahan (lihat pengaman di atas): roll utuh yang melebihi jatah satu lengan (< 1 roll) dipindahkan ke lengan lain warna yang sama yang masih kurang,
  // mis. 1 roll di Panjang dari jatah 0,5 + 0,5 menjadi tercatat 0,5 Panjang + 0,5 Pendek. Total ditagih tidak berubah; hanya dilakukan kalau ada pecahan.
  {
    const { data: bd } = await db.from("material_po_color_breakdown").select("warna,lengan,roll_count").eq("material_po_id", poId);
    const { data: invNow } = await db.from("material_po_invoiced_by_color").select("color_key,invoiced_rolls").eq("material_po_id", poId);
    const nowByKey = new Map((invNow ?? []).map((r) => [r.color_key as string, Number(r.invoiced_rolls)]));
    for (const warna of new Set(input.colorEntries.filter((c) => c.rolls.length > 0).map((c) => c.warna))) {
      const rowsW = (bd ?? []).filter((b) => b.warna === warna);
      if (rowsW.length < 2) continue;
      const before = rowsW.map((b) => ({ ordered: Number(b.roll_count), invoiced: nowByKey.get(`${warna}|${b.lengan}`) ?? 0 }));
      const after = rebalanceInvoiced(before);
      for (let i = 0; i < rowsW.length; i++) {
        if (Math.abs(after[i] - before[i].invoiced) > 1e-9) {
          await db.from("material_po_invoiced_by_color").upsert({ material_po_id: poId, color_key: `${warna}|${rowsW[i].lengan}`, invoiced_rolls: after[i] });
        }
      }
    }
  }
  const newInvoicedRolls = Number(po.invoiced_rolls) + qtyReady;
  await db
    .from("material_pos")
    .update({ invoiced_rolls: newInvoicedRolls, status: newInvoicedRolls >= Number(po.roll_count) ? "INVOICE" : po.status })
    .eq("id", poId);

  // Kunci alokasi roll Aduan Pola per warna (rib_allocated_roll) -- persis logika asli.
  const rollsByWarna = new Map<string, number>();
  for (const c of input.colorEntries) rollsByWarna.set(c.warna, (rollsByWarna.get(c.warna) ?? 0) + c.rolls.length);
  const { data: aduanRows } = await db.from("aduan_pola_rows").select("id,warna,qty_roll,rib_allocated_roll").eq("mrp_id", po.mrp_id);
  if (aduanRows) {
    for (const [warna, rollQty] of rollsByWarna.entries()) {
      let remainingQty = rollQty;
      for (const a of aduanRows) {
        if (remainingQty <= 0 || a.warna !== warna) continue;
        const avail = Number(a.qty_roll) - Number(a.rib_allocated_roll ?? 0);
        if (avail <= 0) continue;
        const use = Math.min(avail, remainingQty);
        remainingQty -= use;
        await db.from("aduan_pola_rows").update({ rib_allocated_roll: Number(a.rib_allocated_roll ?? 0) + use }).eq("id", a.id);
      }
    }
  }

  const { data: mrpRow } = await db.from("mrp").select("first_invoice_at").eq("id", po.mrp_id).single();
  if (mrpRow && !mrpRow.first_invoice_at) await db.from("mrp").update({ first_invoice_at: today() }).eq("id", po.mrp_id);
  return invoiceId;
}

export async function transferMaterialAction(
  items: { invoiceId: string; warna: string; lengan: Lengan; qty: number }[],
  toVendor: string,
  deliveryDate: string
): Promise<void> {
  await requireInternalRole(await requireSession(), "procurement", "update");
  const db = supabaseServer();
  const snapshot = await getFlowSnapshot();

  // Item 2 (feedback batch 2026-09-10, owner: "Buat agar procurement bisa memindahkan warna saja
  // juga"): dulu 1 item = {invoiceId, qty} lalu semua colorEntries invoice itu di-consume greedy
  // berurutan (array order) sampai qty habis -- tidak ada cara pilih warna tertentu. Sekarang
  // 1 item = {invoiceId, warna, lengan, qty} -- dikelompokkan per invoice dulu (1 invoice bisa
  // punya beberapa baris warna diminta pindah sekaligus), lalu per invoice HANYA colorEntry yang
  // diminta yang diproses (bukan lagi seluruh colorEntries invoice itu).
  const byInvoice = new Map<string, { warna: string; lengan: Lengan; qty: number }[]>();
  for (const it of items) {
    if (it.qty <= 0) continue;
    const arr = byInvoice.get(it.invoiceId) ?? [];
    arr.push({ warna: it.warna, lengan: it.lengan, qty: it.qty });
    byInvoice.set(it.invoiceId, arr);
  }

  // Pengaturan safety menempel pada nomor urut roll, yang berubah saat roll dipindah vendor.
  for (const invoiceId of byInvoice.keys()) {
    const inv = snapshot.invoices.find((i) => i.id === invoiceId);
    if (inv?.rollSafety) throw new Error(`Invoice ${inv.noInvoiceVendor || inv.id} punya roll safety material. Minta PPIC melepasnya dulu sebelum dipindah vendor.`);
  }

  for (const [invoiceId, colorRequests] of byInvoice) {
    const inv = snapshot.invoices.find((i) => i.id === invoiceId);
    if (!inv) continue;
    const fromVendor = inv.destinationVendor;
    if (fromVendor === toVendor) continue;
    // Item 1 (feedback batch 2026-09-04): transfer sekarang dibolehkan sampai tahap PRODUCTION
    // (dulu diblokir dari PRODUCTION ke atas) -- batas baru cuma begitu material sudah masuk
    // FINISH_GOOD (barang jadi, bukan roll lagi) ke atas. UI (Material Tracking) sudah menyaring
    // ini dari daftar yang bisa dipilih, dicek lagi di sini sebagai jaring pengaman kalau ada yang
    // lolos.
    const po = snapshot.materialPOs.find((p) => p.id === inv.poId);
    if (po) {
      const status = materialPoFullStatus(po, snapshot.invoices, snapshot.productionBatches, snapshot.productionResults, snapshot.mrpDetails, snapshot.deliveryKolis, snapshot.vendorInvoices, snapshot.maklonPOs);
      if (["FINISH_GOOD", "DELIVERED_FROM_VENDOR", "SELESAI"].includes(status)) continue;
    }

    const movedColorEntries: ColorEntry[] = [];
    const keptColorEntries: ColorEntry[] = [];
    // Item 1.4: roll_index ASLI (di DB) yang benar-benar ikut pindah per warna|lengan -- BUKAN
    // lagi selalu 0..N-1 seperti dulu (dulu moved SELALU N roll pertama), karena sekarang roll
    // yang movableIdx-nya bisa "berlubang" (mis. index 0 dipakai batch, yang movable 1 & 2).
    // Dipakai di bawah untuk DELETE by-index yang benar (bukan asumsi range kontigu).
    const movedIdxByColor = new Map<string, number[]>();
    for (const c of inv.colorEntries) {
      const req = colorRequests.find((r) => r.warna === c.warna && r.lengan === c.lengan);
      const key = c.warna + "|" + c.lengan;
      if (!req) {
        keptColorEntries.push(c);
        continue;
      }
      // Item 1.4: karena transfer sekarang dibolehkan SAMPAI tahap PRODUCTION, roll yang code_roll-
      // nya SUDAH dipakai suatu ProductionBatch (sudah benar-benar dipotong) tidak boleh ikut
      // pindah -- clamp ke movableRollCountForInvoiceColor (exclusion logic sama seperti
      // availableCodeRollsForColor).
      const movableCap = movableRollCountForInvoiceColor(inv, snapshot.productionBatches, c.warna, c.lengan);
      const takeCount = Math.max(0, Math.min(req.qty, c.rolls.length, movableCap));
      if (takeCount <= 0) {
        keptColorEntries.push(c);
        continue;
      }
      const receipts = inv.rollReceipts[key] ?? [];
      const usedCodeRolls = new Set(
        snapshot.productionBatches
          .filter((b) => b.mrpId === inv.mrpId && b.vendorProduksi === fromVendor && b.warna === c.warna && b.codeRoll)
          .map((b) => b.codeRoll!)
      );
      // Pilih index roll yang MOVABLE saja (code_roll belum dipakai batch manapun) -- bukan lagi
      // sekadar "N roll pertama" seperti dulu, supaya roll yang sudah dipotong tidak pernah ikut
      // kepilih walau ada roll movable di belakangnya.
      const movableIdx: number[] = [];
      for (let idx = 0; idx < c.rolls.length; idx++) {
        const cr = receipts[idx]?.codeRoll;
        if (cr && usedCodeRolls.has(cr)) continue;
        movableIdx.push(idx);
      }
      const takeIdx = new Set(movableIdx.slice(0, takeCount));
      const movedRolls: number[] = [];
      const keptRolls: number[] = [];
      for (let idx = 0; idx < c.rolls.length; idx++) {
        if (takeIdx.has(idx)) movedRolls.push(c.rolls[idx]);
        else keptRolls.push(c.rolls[idx]);
      }
      if (movedRolls.length > 0) {
        movedColorEntries.push({ ...c, rolls: movedRolls });
        movedIdxByColor.set(key, Array.from(takeIdx).sort((a, b) => a - b));
      }
      if (keptRolls.length > 0) keptColorEntries.push({ ...c, rolls: keptRolls });
    }
    const actualMoved = movedColorEntries.reduce((s, c) => s + c.rolls.length, 0);
    if (actualMoved <= 0) continue;

    const detail = snapshot.mrpDetails.find((d) => d.mrp.id === inv.mrpId);
    let pcsMoved = 0;
    const pcsMovedByLengan = new Map<Lengan, number>();
    let nextAduanRows = detail?.aduanRows ?? [];
    for (const c of movedColorEntries) {
      if (!detail) continue;
      const rows = detail.aduanRows.filter((a) => a.vendor === fromVendor && a.warna === c.warna && a.lengan === c.lengan);
      const totalRolls = rows.reduce((s, a) => s + a.qtyRoll, 0);
      const totalQty = rows.reduce((s, a) => s + a.qty, 0);
      if (totalRolls > 0) {
        const moved = Math.round(totalQty * (c.rolls.length / totalRolls));
        pcsMoved += moved;
        pcsMovedByLengan.set(c.lengan, (pcsMovedByLengan.get(c.lengan) ?? 0) + moved);
      }
      const splitCount = nextAduanRows.filter((a) => a.vendor === fromVendor && a.warna === c.warna && a.lengan === c.lengan).length;
      const newAduanIds = await Promise.all(Array.from({ length: splitCount }).map(() => nextReadableId("AD")));
      nextAduanRows = reassignAduanRowsVendor(nextAduanRows, fromVendor, toVendor, c.warna, c.lengan, c.rolls.length, newAduanIds);
    }

    // Tulis balik baris aduan pola yang berubah (vendor pindah, atau row baru hasil split).
    if (detail) {
      const before = new Map(detail.aduanRows.map((a) => [a.id, a]));
      for (const a of nextAduanRows) {
        const prev = before.get(a.id);
        if (!prev) {
          await db.from("aduan_pola_rows").insert({ id: a.id, lengan_group_id: a.lenganGroupId, mrp_id: inv.mrpId, warna: a.warna, lengan: a.lengan, kode: a.kode, qty_roll: a.qtyRoll, qty: a.qty, vendor: a.vendor, rib_allocated_roll: a.ribAllocatedRoll ?? null });
          if (a.sizes.length > 0) await db.from("aduan_pola_sizes").insert(a.sizes.map((s) => ({ aduan_row_id: a.id, size: s.size, qty: s.qty })));
        } else if (prev.vendor !== a.vendor || prev.qtyRoll !== a.qtyRoll || prev.qty !== a.qty) {
          await db.from("aduan_pola_rows").update({ vendor: a.vendor, qty_roll: a.qtyRoll, qty: a.qty }).eq("id", a.id);
        }
      }
    }

    if (keptColorEntries.length === 0) {
      // BUG lama: baris raw_material_invoice_rolls di-DELETE tanpa pernah di-insert ulang —
      // invoice yang sama tetap dipakai (cuma destination_vendor-nya diganti), jadi gross_kg tiap
      // roll (dari invoice supplier asli) semestinya TIDAK berubah sama sekali saat material
      // dipindah antar vendor produksi. Akibatnya colorEntries[].rolls invoice ini jadi kosong
      // selamanya di Good Receive vendor tujuan ("BEIGE 24S · PANJANG (0 roll)" walau qty_ready-nya
      // tetap 4) — tidak ada apa-apa lagi yang bisa ditimbang/di-cutting untuk warna itu. Yang
      // benar: RESET saja kolom-kolom hasil timbang vendor SEBELUMNYA (net_kg, code_roll/lot,
      // status klaim) supaya vendor baru menimbang ulang dari awal, tapi roll_index & gross_kg
      // (data invoice asli dari supplier) tetap dipertahankan.
      // Item 1.5: cabang ini (SELURUH roll invoice ikut pindah) cuma bisa kejadian kalau
      // movableCount di atas mencakup semua roll invoice ini -- artinya TIDAK ADA roll di invoice
      // ini yang sudah dipakai batch (kalau ada, moveQty di-clamp jadi lebih kecil dari qtyReady,
      // sehingga keptColorEntries pasti tidak kosong). Jadi RESET total di sini tetap benar/aman.
      await db
        .from("raw_material_invoice_rolls")
        .update({
          net_kg: null,
          received_at: null,
          code_roll: null,
          // code_lot SENGAJA TIDAK direset (item revisi 2026-09-08) -- sejak kode lot diinput
          // Procurement saat Paying Voucher (data lot fisik dari supplier), bukan lagi vendor
          // produksi saat Good Receive, kode lot TIDAK terikat ke vendor produksi mana pun --
          // pindah vendor tidak mengubah roll fisik/lot aslinya, jadi tidak perlu direset.
          claim_resolved_note: null,
          claim_resolved_at: null,
          claim_retur_note: null,
          claim_retur_requested_at: null,
          weigh_confirmed_at: null,
          claim_photo_at: null,
        })
        .in("invoice_color_id", inv.colorEntries.map((c) => `${inv.id}-${c.warna}-${c.lengan}`));
      await db.from("raw_material_invoice_addbuys").update({ received_at: null }).eq("invoice_id", inv.id);
      await db
        .from("raw_material_invoices")
        .update({ destination_vendor: toVendor, status: "DELIVERY", delivered_at: deliveryDate, received_at: null, production_start: null, production_end: null })
        .eq("id", inv.id);
    } else {
      const keptCount = keptColorEntries.reduce((a, c) => a + c.rolls.length, 0);
      await db.from("raw_material_invoices").update({ qty_ready: keptCount }).eq("id", inv.id);
      for (const c of movedColorEntries) {
        const colorId = `${inv.id}-${c.warna}-${c.lengan}`;
        // Item 1.4: pakai roll_index ASLI yang benar-benar dipindah (movedIdxByColor), BUKAN
        // asumsi "N roll pertama" -- roll yang sudah dipakai batch bisa membuat movable index
        // berlubang (mis. 1,2 dipindah, 0 tetap karena sudah dipotong).
        const movedIdx = movedIdxByColor.get(c.warna + "|" + c.lengan) ?? [];
        await db.from("raw_material_invoice_rolls").delete().eq("invoice_color_id", colorId).in("roll_index", movedIdx);
        // Sisa roll yang TIDAK ikut pindah kehilangan kontinuitas roll_index (dulu mis. 2,3,4,5
        // setelah 0,1 dihapus) -- geser ulang ke 0..N-1 supaya tetap kompatibel dengan cara
        // receiveRawMaterialRollAction mengacu roll_index sebagai posisi array di UI.
        const { data: remainingRolls } = await db.from("raw_material_invoice_rolls").select("id,roll_index").eq("invoice_color_id", colorId).order("roll_index", { ascending: true });
        for (let i = 0; i < (remainingRolls ?? []).length; i++) {
          const r = remainingRolls![i];
          if (r.roll_index !== i) await db.from("raw_material_invoice_rolls").update({ roll_index: i }).eq("id", r.id);
        }
      }
      const newInvoiceId = await nextReadableId("INV");
      await db.from("raw_material_invoices").insert({
        id: newInvoiceId,
        po_id: inv.poId,
        mrp_id: inv.mrpId,
        vendor_produksi: inv.vendorProduksi,
        supplier: inv.supplier,
        qty_ready: actualMoved,
        diskon: 0,
        total_biaya: inv.totalBiaya,
        kode_transaksi: inv.kodeTransaksi,
        no_invoice_vendor: inv.noInvoiceVendor,
        entity: inv.entity,
        status: "DELIVERY",
        destination_vendor: toVendor,
        booked_at: today(),
        delivered_at: deliveryDate,
      });
      for (const c of movedColorEntries) {
        const colorId = `${newInvoiceId}-${c.warna}-${c.lengan}`;
        await db.from("raw_material_invoice_colors").insert({ id: colorId, invoice_id: newInvoiceId, warna: c.warna, lengan: c.lengan, harga_per_roll: c.hargaPerRoll });
        await db.from("raw_material_invoice_rolls").insert(c.rolls.map((grossKg, idx) => ({ invoice_color_id: colorId, roll_index: idx, gross_kg: grossKg })));
      }
    }

    if (pcsMoved > 0) {
      const fromMaklon = snapshot.maklonPOs.find((m) => m.mrpId === inv.mrpId && m.vendorProduksi === fromVendor);
      if (fromMaklon) {
        const newQty = Math.max(0, fromMaklon.qty - pcsMoved);
        await db.from("maklon_pos").update({ qty: newQty, amount: fromMaklon.qty > 0 ? Math.round((fromMaklon.amount / fromMaklon.qty) * newQty) : 0 }).eq("id", fromMaklon.id);
        await db.from("maklon_po_cancelled_lines").insert({ maklon_po_id: fromMaklon.id, note: `Material dipindahkan ke vendor lain`, rolls: actualMoved, pcs: pcsMoved, from_vendor: "Procurement", time: nowClock() });
      }
      const toMaklon = snapshot.maklonPOs.find((m) => m.mrpId === inv.mrpId && m.vendorProduksi === toVendor);
      if (toMaklon) {
        const newQty = toMaklon.qty + pcsMoved;
        await db.from("maklon_pos").update({ qty: newQty, amount: toMaklon.qty > 0 ? Math.round((toMaklon.amount / toMaklon.qty) * newQty) : pcsMoved * 7000 }).eq("id", toMaklon.id);
        await db.from("maklon_po_cancelled_lines").insert({ maklon_po_id: toMaklon.id, note: `Material diterima dari vendor lain`, rolls: actualMoved, pcs: pcsMoved, from_vendor: "Procurement", time: nowClock() });
      } else {
        const newMaklonId = await nextPoDisplayId("maklon_pos", "PO-MKL", [inv.mrpId, toVendor]);
        await db.from("maklon_pos").insert({
          id: newMaklonId,
          mrp_id: inv.mrpId,
          vendor_produksi: toVendor,
          qty: pcsMoved,
          amount: maklonAmountForLenganBuckets(snapshot.hargaMaklon, toVendor, Array.from(pcsMovedByLengan.entries()).map(([lengan, q]) => ({ lengan, qty: q }))),
          entity: "Tigalapan Indonesia",
          status: "PARTIAL_WAITING_MATERIAL",
          approved: true,
        });
        await db.from("maklon_po_cancelled_lines").insert({ maklon_po_id: newMaklonId, note: `Material diterima dari vendor lain`, rolls: actualMoved, pcs: pcsMoved, from_vendor: "Procurement", time: nowClock() });
      }
    }

    await insertNotification(notif(`${actualMoved} roll (${pcsMoved} pcs) material ${inv.mrpId} dipindahkan antar vendor`, ["procurement", "finance"]));
    await insertNotification(notif(`PO Produksi Anda berkurang ${pcsMoved} pcs — sebagian material dipindahkan ke vendor lain`, ["vendorMaklon"], fromVendor));
    await insertNotification(notif(`PO Produksi Anda bertambah ${pcsMoved} pcs — menerima material dipindahkan dari vendor lain`, ["vendorMaklon"], toVendor));
  }
}

const MAKLON_PO_ACTIVE_STATUSES: MaklonPO["status"][] = ["FULL_WAITING_MATERIAL", "PARTIAL_WAITING_MATERIAL", "PRODUCTION", "PARTIAL_PRODUCTION"];

/** Vendor produksi tiba-tiba berhenti mid-produksi (kasus jarang tapi nyata) -- pindahkan SISA
 *  pekerjaan 1 PO Produksi (mrpId+fromVendor) penuh ke vendor lain: bahan mentah yang belum
 *  disentuh produksi (lewat transferMaterialAction yang sudah ada, TIDAK ditulis ulang) DAN roll
 *  yang sudah di-Resting/Cutting tapi belum jadi Finish Good (reassign
 *  ProductionBatch.vendorProduksi -- lihat plan "Vendor Produksi berhenti mid-produksi").
 *
 *  Finish Good yang SUDAH ada (roll sudah "Tutup Roll", atau grup sudah fgConfirmedAt) TETAP di
 *  vendor lama -- tidak disentuh sama sekali, tetap bisa dikirim/ditagih seperti biasa lewat
 *  sistem. Vendor lama otomatis jadi "read-only" untuk produksi BARU begitu ProductionBatch/
 *  aduan_pola_rows-nya pindah, karena SEMUA query tab Cutting/Finish Good vendor (cutWarnaLenganGroups
 *  dkk, lib/mrp/derive.ts) selalu difilter by vendorProduksi -- TIDAK perlu flag "locked" baru sama
 *  sekali. Reject/yield/FG per grup (groupKey = mrpId|warna|lengan, TANPA vendor) juga otomatis
 *  tetap benar menjumlah kontribusi vendor lama (yang sudah closed) + vendor baru.
 *
 *  Vendor B (penerima) dapat tarif maklon PENUH untuk pcs yang dia selesaikan (keputusan user) --
 *  vendor A TIDAK dapat kompensasi apa pun dari sistem untuk roll yang sudah sempat dia potong. */
export async function withdrawVendorProductionAction(mrpId: string, fromVendor: string, toVendor: string): Promise<void> {
  await requireInternalRole(await requireSession(), "procurement", "delete");
  if (fromVendor === toVendor) throw new Error("Vendor tujuan harus berbeda dari vendor asal.");
  const db = supabaseServer();
  // BUG FIX (2026-09-11, sama akar dengan fix dropdown vendor code di UI): teks notifikasi/catatan
  // audit di bawah dulu embed KODE vendor mentah (mis. "GI-01") -- disamakan dengan pola
  // VENDOR_PRODUKSI[id]?.name ?? id yang dipakai di seluruh tampilan lain.
  const fromVendorName = VENDOR_PRODUKSI[fromVendor]?.name ?? fromVendor;
  const toVendorName = VENDOR_PRODUKSI[toVendor]?.name ?? toVendor;

  const snapshot1 = await getFlowSnapshot();
  const maklonPO = snapshot1.maklonPOs.find((p) => p.mrpId === mrpId && p.vendorProduksi === fromVendor);
  if (!maklonPO) throw new Error("PO Produksi tidak ditemukan.");
  if (!maklonPO.approved) throw new Error("PO Produksi ini belum di-approve Finance.");
  if (maklonPO.closedAt) throw new Error("PO Produksi ini sudah ditutup (Close PO) -- tidak ada lagi yang bisa dipindahkan.");
  if (!MAKLON_PO_ACTIVE_STATUSES.includes(maklonPO.status)) {
    throw new Error("PO Produksi ini sudah tidak dalam tahap produksi aktif (sudah masuk Delivery/Invoice/Payment) -- tidak ada lagi yang bisa dipindahkan.");
  }

  // 1) Bahan mentah yang belum disentuh produksi -- pakai transferMaterialAction yang sudah ada
  // APA ADANYA (bukan ditulis ulang). qty diisi qtyReady (coba pindah SEMUA) -- fungsi itu sendiri
  // yang clamp ke movableRollCountForInvoice, jadi roll yang sudah dipakai ProductionBatch OTOMATIS
  // tidak ikut (persis yang dibutuhkan di sini, sisanya ditangani langkah 2 di bawah).
  const rawItems = snapshot1.invoices
    .filter((i) => i.mrpId === mrpId && i.destinationVendor === fromVendor && i.qtyReady > 0)
    .flatMap((i) => i.colorEntries.map((c) => ({ invoiceId: i.id, warna: c.warna, lengan: c.lengan, qty: c.rolls.length })));
  if (rawItems.length > 0) {
    await transferMaterialAction(rawItems, toVendor, today());
  }

  // 2) Roll yang SUDAH di-Resting/Cutting (ProductionBatch ada) tapi BELUM ditutup/di-FG-kan --
  // fetch snapshot BARU (setelah langkah 1) supaya lihat state ter-update. Grup yang sudah
  // fgConfirmedAt dianggap "sudah selesai" (bukan WIP lagi) -- tidak diutak-atik, sama seperti guard
  // di confirmFgDoneAction/closeProductionBatchAction.
  const snapshot2 = await getFlowSnapshot();
  const groupConfirmed = new Set(snapshot2.productionGroupMeta.filter((g) => g.mrpId === mrpId && g.fgConfirmedAt).map((g) => g.warna + "|" + g.lengan));
  const wipBatches = snapshot2.productionBatches.filter(
    (b) => b.mrpId === mrpId && b.vendorProduksi === fromVendor && !b.closedAt && !groupConfirmed.has(b.warna + "|" + b.lengan)
  );

  if (wipBatches.length > 0) {
    const { error: batchErr } = await db
      .from("production_batches")
      .update({ vendor_produksi: toVendor })
      .in(
        "id",
        wipBatches.map((b) => b.id)
      );
    if (batchErr) throw new Error(batchErr.message);

    // 3) Sinkronkan aduan pola -- blanket, aman dipanggil walau sebagian baris sudah kena
    // reassign oleh transferMaterialAction di langkah 1 (no-op untuk baris yang sudah toVendor).
    await db.from("aduan_pola_rows").update({ vendor: toVendor }).eq("mrp_id", mrpId).eq("vendor", fromVendor);

    // 4) Sesuaikan billing PO Produksi untuk porsi WIP ini (porsi bahan mentah sudah disesuaikan
    // sendiri oleh transferMaterialAction di langkah 1) -- pola SAMA seperti akhir
    // transferMaterialAction (proporsional untuk fromMaklon, insert-atau-update untuk toMaklon).
    const detail = snapshot2.mrpDetails.find((d) => d.mrp.id === mrpId);
    let pcsMoved = 0;
    const pcsMovedByLengan = new Map<Lengan, number>();
    for (const b of wipBatches) {
      const sizeSource = (b.fgSizeQty && Object.keys(b.fgSizeQty).length > 0 ? b.fgSizeQty : b.sizeQty) ?? {};
      let pcsForBatch = Object.values(sizeSource).reduce((a, c) => a + c, 0);
      if (pcsForBatch <= 0) {
        // Roll baru Resting, belum py hasil cutting -- estimasi dari rasio qty/qtyRoll baris aduan
        // pola asalnya (semangat sama dengan estimasi pcsMoved di transferMaterialAction).
        const row = detail?.aduanRows.find((a) => a.id === b.aduanRowId);
        pcsForBatch = row && row.qtyRoll > 0 ? Math.round(row.qty / row.qtyRoll) : 0;
      }
      pcsMoved += pcsForBatch;
      pcsMovedByLengan.set(b.lengan, (pcsMovedByLengan.get(b.lengan) ?? 0) + pcsForBatch);
    }

    if (pcsMoved > 0) {
      const snapshot3 = await getFlowSnapshot();
      const lenganBuckets = Array.from(pcsMovedByLengan.entries()).map(([lengan, qty]) => ({ lengan, qty }));
      const fromMaklon = snapshot3.maklonPOs.find((m) => m.mrpId === mrpId && m.vendorProduksi === fromVendor);
      if (fromMaklon) {
        const newQty = Math.max(0, fromMaklon.qty - pcsMoved);
        await db.from("maklon_pos").update({ qty: newQty, amount: fromMaklon.qty > 0 ? Math.round((fromMaklon.amount / fromMaklon.qty) * newQty) : 0 }).eq("id", fromMaklon.id);
        await db.from("maklon_po_cancelled_lines").insert({
          maklon_po_id: fromMaklon.id,
          note: `Vendor berhenti produksi — WIP (${pcsMoved} pcs) dipindahkan ke ${toVendorName}`,
          rolls: wipBatches.length,
          pcs: pcsMoved,
          from_vendor: "Procurement",
          time: nowClock(),
        });
      }
      const toMaklon = snapshot3.maklonPOs.find((m) => m.mrpId === mrpId && m.vendorProduksi === toVendor);
      if (toMaklon) {
        const newQty = toMaklon.qty + pcsMoved;
        await db
          .from("maklon_pos")
          .update({ qty: newQty, amount: toMaklon.qty > 0 ? Math.round((toMaklon.amount / toMaklon.qty) * newQty) : maklonAmountForLenganBuckets(snapshot3.hargaMaklon, toVendor, lenganBuckets) })
          .eq("id", toMaklon.id);
        await db.from("maklon_po_cancelled_lines").insert({
          maklon_po_id: toMaklon.id,
          note: `Menerima WIP (${pcsMoved} pcs) dari vendor lain (${fromVendorName} berhenti produksi)`,
          rolls: wipBatches.length,
          pcs: pcsMoved,
          from_vendor: "Procurement",
          time: nowClock(),
        });
      } else {
        const newMaklonId = await nextPoDisplayId("maklon_pos", "PO-MKL", [mrpId, toVendor]);
        await db.from("maklon_pos").insert({
          id: newMaklonId,
          mrp_id: mrpId,
          vendor_produksi: toVendor,
          qty: pcsMoved,
          amount: maklonAmountForLenganBuckets(snapshot3.hargaMaklon, toVendor, lenganBuckets),
          entity: fromMaklon?.entity ?? "Tigalapan Indonesia",
          status: "PARTIAL_WAITING_MATERIAL",
          approved: true,
        });
        await db.from("maklon_po_cancelled_lines").insert({
          maklon_po_id: newMaklonId,
          note: `Menerima WIP (${pcsMoved} pcs) dari vendor lain (${fromVendorName} berhenti produksi)`,
          rolls: wipBatches.length,
          pcs: pcsMoved,
          from_vendor: "Procurement",
          time: nowClock(),
        });
      }
    }
  }

  await insertNotification(notif(`Vendor ${fromVendorName} berhenti produksi untuk ${mrpId} — sisa pekerjaan dipindahkan ke ${toVendorName}.`, ["procurement", "finance"]));
  await insertNotification(
    notif(`PO Produksi ${mrpId} Anda dihentikan — sisa bahan/WIP dipindahkan ke vendor lain. Finish Good yang sudah ada tetap bisa Anda kirim & tagih.`, ["vendorMaklon"], fromVendor)
  );
  await insertNotification(notif(`Anda menerima tambahan produksi untuk ${mrpId} (vendor sebelumnya berhenti produksi) — cek tab Cutting/Finish Good.`, ["vendorMaklon"], toVendor));
}

/** Tandai / batalkan penanda "transaksi sudah dibuat" (migration 0071) pada invoice material yang masih INVOICED
 *  (siap dibayar). Hanya Finance. TIDAK mengubah status invoice. Yang sudah ditandai orang lain tidak ditimpa (nama &
 *  waktu penanda pertama dipertahankan); invoice yang sudah lunas dilewati. */
export async function setInvoicesTxnCreatedAction(invoiceIds: string[], created: boolean): Promise<ActionResult<void>> {
  try {
    const actor = await requireInternalRoleWithActor("finance", "update");
    if (invoiceIds.length === 0) return { ok: true, data: undefined };
    const db = supabaseServer();
    const { data: rows, error: selErr } = await db.from("raw_material_invoices").select("id,status,txn_created_at,no_invoice_vendor,early_release,paid_at").in("id", invoiceIds);
    if (selErr) throw new Error(selErr.message.includes("txn_created") ? "Jalankan migration 0071 (kolom txn_created_at/txn_created_by) di Supabase dulu." : selErr.message);
    const open = (rows ?? []).filter((r) => r.status === "INVOICED" || (!!r.early_release && !r.paid_at));
    const targets = created ? open.filter((r) => !r.txn_created_at) : open.filter((r) => !!r.txn_created_at);
    if (targets.length === 0) return { ok: true, data: undefined };
    const patch = created ? { txn_created_at: nowIso(), txn_created_by: actor.actorName } : { txn_created_at: null, txn_created_by: null };
    const { error } = await db.from("raw_material_invoices").update(patch).in("id", targets.map((r) => r.id));
    if (error) throw new Error(error.message.includes("txn_created") ? "Jalankan migration 0071 (kolom txn_created_at/txn_created_by) di Supabase dulu." : error.message);
    const refs = targets.map((r) => r.no_invoice_vendor || r.id).join(", ");
    await logInternalAction(actor, `${created ? "Tandai transaksi dibuat" : "Batalkan tanda transaksi dibuat"}: ${refs}`, "raw_material_invoices", targets[0].id);
    return { ok: true, data: undefined };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function setInvoicesPaidAction(
  invoiceIds: string[],
  paid: boolean,
  proof?: { dataUrl: string; fileName?: string },
  extra?: { transferAmount?: number; depositUsed?: number; support?: { dataUrl: string; fileName?: string } }
): Promise<void> {
  const actor = await requireInternalRoleWithActor("finance", "update");
  // Item revisi 2026-09-17 (owner: "action payment invoice tidak bisa dilakukan kalau tidak
  // upload bukti pembayaran"): dulu action ini & setInvoicePaymentProofAction dipanggil terpisah
  // dari client (payment-panel.tsx) -- client SUDAH menggerbang lewat canPay (!!proofDataUrl),
  // tapi SERVER-nya sendiri tidak pernah menolak kalau proof-nya kosong (bisa dipanggil langsung
  // tanpa lewat UI). Sekarang ditegakkan ULANG di sini: menandai PAID (bukan "Batalkan Bayar")
  // WAJIB menyertakan bukti, dan disimpan dalam operasi yang SAMA (bukan 2 round-trip terpisah
  // lagi) supaya tidak ada celah invoice sempat PAID tanpa bukti walau cuma sesaat.
  // Pengecualian (owner 2026-12-24): tagihan yang lunas PENUH dari saldo deposit tidak perlu bukti, karena tidak ada uang yang ditransfer.
  // Syaratnya diperiksa di server di bawah, dan pada jalur itu saldo dipotong DI SINI (bukan lewat panggilan terpisah).
  const tanpaBukti = paid && !proof?.dataUrl;
  const BUKTI_WAJIB = "Bukti pembayaran (PDF/JPG/PNG) wajib diupload sebelum invoice bisa ditandai lunas, kecuali tagihan lunas penuh dari saldo deposit.";
  if (tanpaBukti && extra?.transferAmount !== undefined) throw new Error(BUKTI_WAJIB);
  const db = supabaseServer();
  const { data: invoices } = await db.from("raw_material_invoices").select("id,status,po_id,total_biaya,supplier,entity,faktur_pajak,booked_at,kode_transaksi,early_release,paid_at,no_invoice_vendor").in("id", invoiceIds);
  const uploadedAt = nowIso();
  // "Terima lebih awal" (migration 0089): invoice yang dimajukan Sysadmin ke DELIVERY sebelum dibayar tetap bisa dibayar; statusnya TIDAK mundur ke
  // INVOICED/PAID, cuma tanggal bayar + bukti yang terisi (belum dibayar = early_release && !paid_at).
  const isEarlyUnpaid = (i: { status: string; early_release?: boolean | null; paid_at?: string | null }) => !!i.early_release && !i.paid_at && i.status !== "INVOICED";

  // Revisi 2026-10-17 (owner: nota sementara vs final): Finance boleh mengisi "Nominal ditransfer". Kurang dari tagihan = ditolak;
  // lebih = selisihnya dicatat sebagai saldo deposit (CREDIT) supplier itu setelah invoice ditandai lunas. Semua pemeriksaan
  // dilakukan SEBELUM ada invoice yang diubah, supaya penolakan tidak meninggalkan data setengah jalan.
  const payable = paid ? (invoices ?? []).filter((i) => i.status === "INVOICED" || isEarlyUnpaid(i)) : [];
  // Invoice dari PO yang belum disetujui (dispensasi migration 0090) belum boleh dibayar: approval PO tetap berjalan normal dulu.
  if (payable.length > 0) {
    const { data: poRows } = await db.from("material_pos").select("id,approved").in("id", Array.from(new Set(payable.map((i) => i.po_id))));
    const unapproved = (poRows ?? []).filter((p) => !p.approved).map((p) => p.id);
    if (unapproved.length > 0) throw new Error(`Invoice dari PO ${unapproved.join(", ")} belum bisa dibayar: PO-nya belum disetujui penuh.`);
    // Entitas hanya dipilih Finance (owner 2026-12-10). PO Level 1-2 tidak lewat Finance saat approval, jadi entitas PV-nya dipilih di halaman Payment dulu.
    const noEntity = payable.filter((i) => !i.entity).map((i) => i.no_invoice_vendor || i.id);
    if (noEntity.length > 0) throw new Error(`Pilih entitas dulu untuk PV ${noEntity.join(", ")} (kolom Entitas) sebelum dibayar.`);
    // Faktur pajak wajib dipilih untuk PV yang dibukukan sejak fitur ini berlaku (owner 2026-12-17); PV lama tidak diwajibkan.
    const noFaktur = payable.filter((i) => i.faktur_pajak == null && fakturPajakRequired(i.booked_at)).map((i) => i.no_invoice_vendor || i.id);
    if (noFaktur.length > 0) throw new Error(`Pilih faktur pajak dulu untuk PV ${noFaktur.join(", ")} (kolom Faktur pajak) sebelum dibayar.`);
  }
  let overpay = 0;
  if (paid && payable.length > 0 && extra?.transferAmount !== undefined) {
    const { data: debitRows, error: debitErr } = await db.from("vendor_deposits").select("amount").eq("kind", "DEBIT").in("source_invoice_id", payable.map((i) => i.id));
    if (debitErr) throw new Error(debitErr.message);
    const alreadyApplied = (debitRows ?? []).reduce((s, r) => s + Number(r.amount), 0);
    const due = Math.max(0, payable.reduce((s, i) => s + Number(i.total_biaya), 0) - alreadyApplied - (extra.depositUsed ?? 0));
    if (extra.transferAmount < due - 0.5) {
      throw new Error(`Nominal ditransfer (Rp ${Math.round(extra.transferAmount).toLocaleString("id-ID")}) kurang dari tagihan (Rp ${Math.round(due).toLocaleString("id-ID")}). Pembayaran sebagian belum didukung.`);
    }
    overpay = Math.round(extra.transferAmount - due);
    if (overpay > 0 && new Set(payable.map((i) => i.supplier)).size > 1) {
      throw new Error("Kelebihan bayar hanya bisa dicatat kalau semua invoice terpilih dari satu supplier yang sama.");
    }
  }
  // Dokumen pendukung disimpan lebih dulu: kalau gagal (mis. migration 0070 belum dijalankan), pembayaran tidak diproses.
  if (paid && payable.length > 0 && extra?.support?.dataUrl) {
    for (const inv of payable) {
      const { error: supErr } = await db.from("invoice_support_files").upsert({ invoice_id: inv.id, data_url: extra.support.dataUrl, file_name: extra.support.fileName ?? null, uploaded_at: uploadedAt });
      if (supErr) throw new Error(`Gagal menyimpan dokumen pendukung (sudah menjalankan migration 0070?): ${supErr.message}`);
      const { error: supNameErr } = await db.from("raw_material_invoices").update({ support_file_name: extra.support.fileName ?? "dokumen-pendukung" }).eq("id", inv.id);
      if (supNameErr) throw new Error(`Gagal menyimpan dokumen pendukung (sudah menjalankan migration 0070?): ${supNameErr.message}`);
    }
  }

  // Lunas dari deposit tanpa bukti: sisa tiap invoice harus tertutup saldo supplier-nya. DEBIT ditulis SEBELUM invoice ditandai lunas; kalau penandaan
  // gagal, invoice tetap belum lunas dengan sisa Rp 0 dan bisa dibayar ulang tanpa memotong saldo dua kali.
  if (tanpaBukti && payable.length > 0) {
    const { data: debitRows, error: debitErr } = await db.from("vendor_deposits").select("amount,source_invoice_id").eq("kind", "DEBIT").in("source_invoice_id", payable.map((i) => i.id));
    if (debitErr) throw new Error(debitErr.message);
    const sisa = payable
      .map((i) => ({ inv: i, amount: Number(i.total_biaya) - (debitRows ?? []).filter((r) => r.source_invoice_id === i.id).reduce((s, r) => s + Number(r.amount), 0) }))
      .filter((x) => x.amount > 0.5);
    const totalSisa = sisa.reduce((s, x) => s + x.amount, 0);
    if (totalSisa > 0) {
      if ((extra?.depositUsed ?? 0) < totalSisa - 0.5) throw new Error(BUKTI_WAJIB);
      const supplier = sisa[0].inv.supplier;
      if (sisa.some((x) => x.inv.supplier !== supplier)) throw new Error("Pembayaran dengan saldo deposit hanya bisa untuk invoice dari satu supplier.");
      await requireInternalRole(await requireSession(), "finance", "create");
      const { data: ledgerRows, error: ledgerErr } = await db.from("vendor_deposits").select("kind,amount").eq("supplier", supplier);
      if (ledgerErr) throw new Error(ledgerErr.message);
      const balance = (ledgerRows ?? []).reduce((a, r) => a + (r.kind === "CREDIT" ? Number(r.amount) : -Number(r.amount)), 0);
      if (totalSisa > balance + 0.5) throw new Error(`Saldo deposit ${supplier} tidak cukup (tersedia Rp ${Math.round(balance).toLocaleString("id-ID")}).`);
      const rows = [];
      for (const x of sisa) rows.push({ id: await nextReadableId("VDP"), supplier, kind: "DEBIT", amount: x.amount, source_invoice_id: x.inv.id, note: `Dipakai untuk bayar invoice ${x.inv.id}.` });
      const { error: insErr } = await db.from("vendor_deposits").insert(rows);
      if (insErr) throw new Error(`Gagal mencatat pemakaian saldo deposit: ${insErr.message}`);
    }
  }

  for (const inv of invoices ?? []) {
    if (paid && (inv.status === "INVOICED" || isEarlyUnpaid(inv))) {
      if (inv.status === "INVOICED") {
        // Bersyarat: Procurement bisa "Set Delivery sebelum lunas" tepat di sela pembacaan dan penulisan ini. Kalau status sudah pindah, cukup isi tanggal
        // bayar, jangan mundurkan DELIVERY menjadi PAID (material akan hilang dari Good Receive).
        const { data: moved, error: payErr } = await db.from("raw_material_invoices").update({ status: "PAID", paid_at: today() }).eq("id", inv.id).eq("status", "INVOICED").select("id");
        if (payErr) throw new Error(payErr.message);
        if (!moved?.length) await db.from("raw_material_invoices").update({ paid_at: today() }).eq("id", inv.id).is("paid_at", null);
      } else {
        await db.from("raw_material_invoices").update({ paid_at: today() }).eq("id", inv.id);
      }
      // PIC pembayaran (migration 0082): best-effort, terpisah dari status PAID.
      await stampActor(db, "raw_material_invoices", [inv.id], { paid_by: actor.actorName });
      if (proof) {
        const { error: proofErr } = await db
          .from("invoice_payment_proofs")
          .upsert({ invoice_id: inv.id, data_url: proof.dataUrl, file_name: proof.fileName ?? null, uploaded_at: uploadedAt });
        if (proofErr) throw new Error(`Gagal menyimpan bukti pembayaran: ${proofErr.message}`);
        await db.from("raw_material_invoices").update({ bukti_bayar_at: uploadedAt, bukti_bayar_file_name: proof.fileName ?? null }).eq("id", inv.id);
      }
    }
    // Item 2: "Batalkan Bayar" SENGAJA tidak menghapus invoice_payment_proofs -- file itu bukti
    // audit yang sudah pernah diserahkan, dan Status pill sudah cukup menunjukkan status aslinya
    // sekarang (INVOICED lagi). Menghapusnya cuma menghilangkan jejak tanpa manfaat.
    if (!paid && inv.status === "PAID") {
      await db.from("raw_material_invoices").update({ status: "INVOICED", paid_at: null }).eq("id", inv.id);
      await db.from("raw_material_invoices").update({ paid_by: null }).eq("id", inv.id); // migration 0082, best-effort
    }
  }
  if (overpay > 0 && payable.length > 0) {
    const refs = payable.map((i) => i.kode_transaksi || i.id).join(", ");
    const depositId = await nextReadableId("VDP");
    const { error: overErr } = await db.from("vendor_deposits").insert({
      id: depositId,
      supplier: payable[0].supplier,
      kind: "CREDIT",
      amount: overpay,
      note: `Kelebihan bayar ${refs} (entitas ${payable[0].entity || "—"}): ditransfer Rp ${Math.round(extra!.transferAmount!).toLocaleString("id-ID")}, tagihan Rp ${Math.round(extra!.transferAmount! - overpay).toLocaleString("id-ID")}. Dicatat ${actor.actorName}.`,
    });
    if (overErr) throw new Error(`Invoice sudah ditandai lunas, tetapi gagal mencatat kelebihan bayar sebagai saldo deposit: ${overErr.message}`);
    await logInternalAction(actor, `Bayar invoice ${refs} dengan kelebihan bayar Rp ${overpay.toLocaleString("id-ID")} menjadi saldo deposit`, "raw_material_invoices", payable[0].id);
  }
  if (paid && invoices && invoices.length > 0) {
    const { data: po } = await db.from("material_pos").select("mrp_id").eq("id", invoices[0].po_id).single();
    if (po) {
      const { data: mrpRow } = await db.from("mrp").select("first_payment_at").eq("id", po.mrp_id).single();
      if (mrpRow && !mrpRow.first_payment_at) await db.from("mrp").update({ first_payment_at: today() }).eq("id", po.mrp_id);
    }
  }
}

/** Item 2.5: Finance melampirkan bukti pembayaran (PDF) untuk 1+ invoice sekaligus -- diterima
 *  sebagai array karena satu transfer bank sering melunasi beberapa invoice sekaligus, jadi 1
 *  file yang sama perlu nempel ke semua invoice itu dalam SATU round-trip (alur kerja Finance
 *  yang sebenarnya), bukan upload berulang per invoice. */
export async function setInvoicePaymentProofAction(invoiceIds: string[], dataUrl: string, fileName?: string): Promise<void> {
  await requireInternalRole(await requireSession(), "finance", "update");
  const db = supabaseServer();
  const uploadedAt = nowIso();
  // Invoice yang belum dibayar (termasuk yang sudah diantar sebelum lunas) tidak boleh punya bukti bayar lewat jalur ini: bukti masuk bersama tombol Bayar.
  const { data: targets, error: targetErr } = await db.from("raw_material_invoices").select("*").in("id", invoiceIds);
  if (targetErr) throw new Error(targetErr.message);
  if ((targets ?? []).some((t) => invoiceAwaitingPayment({ status: t.status, earlyRelease: !!t.early_release, paidAt: t.paid_at ?? undefined }))) {
    throw new Error("Invoice ini belum dibayar. Lampirkan bukti lewat tombol Bayar.");
  }
  for (const invoiceId of invoiceIds) {
    const { error: proofErr } = await db.from("invoice_payment_proofs").upsert({
      invoice_id: invoiceId,
      data_url: dataUrl,
      file_name: fileName ?? null,
      uploaded_at: uploadedAt,
    });
    if (proofErr) throw new Error(`Gagal menyimpan bukti pembayaran: ${proofErr.message}`);
    const { error: invErr } = await db
      .from("raw_material_invoices")
      .update({ bukti_bayar_at: uploadedAt, bukti_bayar_file_name: fileName ?? null })
      .eq("id", invoiceId);
    if (invErr) throw new Error(invErr.message);
  }
}

/** Dokumen pendukung pembayaran (mis. nota sementara) -- diambil on-demand (migration 0070), hanya untuk peran internal. */
export async function getInvoiceSupportFileAction(invoiceId: string): Promise<{ dataUrl: string; fileName?: string } | null> {
  requireAnyInternalRole(await requireSession(), ["finance", "procurement", "sysadmin"]);
  const { data } = await supabaseServer().from("invoice_support_files").select("data_url,file_name").eq("invoice_id", invoiceId).maybeSingle();
  if (!data) return null;
  return { dataUrl: data.data_url, fileName: data.file_name ?? undefined };
}

/** Item 2.5: ambil BYTE bukti pembayaran 1 invoice on-demand -- `invoice_payment_proofs` sengaja
 *  DIKELUARKAN dari get_flow_snapshot_raw() (migration 0017) supaya payloadnya tidak ikut
 *  re-download di setiap refresh snapshot. Dibaca Finance MAUPUN Procurement (Procurement
 *  menyerahkan bukti ini ke vendor material) -- DAN sekarang vendor produksi TUJUAN invoice itu
 *  sendiri (revisi 2026-09-06, item "preview & download file di semua modul") -- vendor cuma
 *  boleh lihat bukti invoice yang benar-benar ditujukan ke dia (dicek destination_vendor),
 *  bukan avainvoice manapun. */
export async function getInvoicePaymentProofAction(invoiceId: string): Promise<{ dataUrl: string; fileName?: string } | null> {
  const session = await requireSession();
  // "sysadmin" ikut (baca-saja, sidebar bertumpuk Sysadmin melihat halaman Finance/Procurement). Akses internal diperiksa
  // DULU (sesi bisa memuat login internal dan login vendor sekaligus), sama seperti getInvoiceBuktiPvAction.
  const internalOk = ["finance", "procurement", "sysadmin"].some((r) => session.internalRoles.includes(r as (typeof session.internalRoles)[number]));
  if (!internalOk) {
    if (!session.vendorId) requireAnyInternalRole(session, ["finance", "procurement", "sysadmin"]);
    const { data: inv } = await supabaseServer().from("raw_material_invoices").select("destination_vendor").eq("id", invoiceId).maybeSingle();
    if (inv?.destination_vendor !== session.vendorId) throw new Error("Forbidden: invoice ini bukan milik vendor Anda.");
  }
  const db = supabaseServer();
  const { data } = await db.from("invoice_payment_proofs").select("data_url,file_name").eq("invoice_id", invoiceId).maybeSingle();
  if (!data) return null;
  return { dataUrl: data.data_url, fileName: data.file_name ?? undefined };
}

export async function setInvoicesDeliveryAction(invoiceIds: string[], deliveryDate: string): Promise<void> {
  await requireInternalRole(await requireSession(), "procurement", "update");
  const db = supabaseServer();
  const { data: invoices } = await db.from("raw_material_invoices").select("id,status").in("id", invoiceIds);
  for (const inv of invoices ?? []) {
    if (inv.status === "PAID") await db.from("raw_material_invoices").update({ status: "DELIVERY", delivered_at: deliveryDate }).eq("id", inv.id);
  }
}

/** Set Delivery SEBELUM lunas (owner 2026-12-03): supplier sudah mengantar material (mis. baru dibayar DP) tetapi Finance belum memproses pelunasan, sehingga vendor
 *  tidak bisa Good Receive. Mekanismenya sama dengan "terima lebih awal" Sysadmin (migration 0089): INVOICED -> DELIVERY dengan `early_release`. Invoice TETAP ada di
 *  antrean bayar Finance (invoiceAwaitingPayment); saat dibayar hanya tanggal bayar + bukti yang terisi, status tidak mundur, jadi tidak perlu Set Delivery lagi.
 *  Pengaman: hanya invoice INVOICED, PO Material sudah disetujui penuh, bukan PV pengganti klaim, alasan wajib. Salah klik dibatalkan lewat Sysadmin (Kembalikan Delivery). */
export async function setInvoiceEarlyDeliveryAction(invoiceId: string, deliveryDate: string, reason: string): Promise<ActionResult<void>> {
  return toActionResultKeepAuth(async () => {
    const actor = await requireInternalRoleWithActor("procurement", "update");
    const alasan = reason.trim();
    if (!alasan) throw new Error("Alasan wajib diisi.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate)) throw new Error("Tanggal delivery tidak valid.");
    const db = supabaseServer();
    const { data: inv, error } = await db.from("raw_material_invoices").select("id,status,po_id,mrp_id,supplier,destination_vendor,no_invoice_vendor,total_biaya,source_claim_id").eq("id", invoiceId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!inv) throw new Error("Invoice tidak ditemukan.");
    if (inv.status !== "INVOICED") throw new Error("Status invoice sudah berubah (sudah dibayar atau sudah dikirim). Muat ulang halaman.");
    if (inv.source_claim_id) throw new Error("PV pengganti klaim harus dibayar dulu; kirimnya ditandai dari halaman Klaim Material.");
    if (!inv.destination_vendor) throw new Error("Invoice ini belum punya vendor tujuan.");
    const { data: po, error: poErr } = await db.from("material_pos").select("id,approved").eq("id", inv.po_id).maybeSingle();
    if (poErr) throw new Error(poErr.message);
    if (!po?.approved) throw new Error("PO Material invoice ini belum disetujui penuh.");
    const { data: moved, error: updErr } = await db
      .from("raw_material_invoices")
      .update({ status: "DELIVERY", delivered_at: deliveryDate, early_release: true })
      .eq("id", inv.id)
      .eq("status", "INVOICED")
      .select("id");
    if (updErr) throw new Error(updErr.message.includes("early_release") ? "Jalankan migration 0089 (kolom early_release) di Supabase dulu." : updErr.message);
    if (!moved?.length) throw new Error("Status invoice sudah berubah. Muat ulang halaman.");

    const ref = inv.no_invoice_vendor || inv.id;
    const { data: debits } = await db.from("vendor_deposits").select("amount").eq("kind", "DEBIT").eq("source_invoice_id", inv.id);
    const sisa = Math.max(0, Number(inv.total_biaya) - (debits ?? []).reduce((s, r) => s + Number(r.amount), 0));
    await logInternalAction(actor, `Set Delivery sebelum lunas invoice ${ref} (tanggal ${deliveryDate}): ${alasan}`, "raw_material_invoices", inv.id);
    await insertNotification(
      notif(`Material invoice ${ref} (${inv.mrp_id}, ${inv.supplier}) sudah diantar ${deliveryDate} SEBELUM lunas. Sisa yang harus dibayar Rp ${Math.round(sisa).toLocaleString("id-ID")}. Alasan: ${alasan} (${actor.actorName}).`, ["finance"])
    );
    await insertNotification(notif(`Material ${inv.mrp_id} (invoice ${ref}) sudah dikirim dan bisa Anda terima di Good Receive.`, ["vendorMaklon"], inv.destination_vendor));
  });
}

/** Surat jalan supplier (KNITTO "Bukti Keluar Barang", owner 2026-11-19): Procurement mengunggahnya SETELAH invoice dibayar; isinya (code roll + bruto per roll) dicocokkan ke roll invoice di browser
 *  (lib/invoice-import/surat-jalan.ts) dan hasilnya disimpan di sini sebagai code roll, supaya vendor tidak mengetik code roll di Good Receive. Server MEMVALIDASI ULANG semuanya (klien tidak
 *  dipercaya): nomor invoice supplier harus sama dengan No Order surat jalan, tiap roll harus ada dan brutonya persis sama dengan bruto di database, roll yang sudah diterima dengan code
 *  lain tidak diubah, dan code roll tidak boleh dipakai roll lain. Idempoten: unggah ulang surat jalan yang sama hanya mengembalikan jumlah "sudah sama". */
type SuratJalanApplyInput = {
  invoiceId: string;
  noOrder: string;
  fileName: string;
  assignments: { warna: string; lengan: Lengan; rollIndex: number; codeRoll: string; bruto: number }[];
};

export async function applySuratJalanAction(input: SuratJalanApplyInput): Promise<ActionResult<{ updated: number; unchanged: number }>> {
  return toActionResultKeepAuth(async () => {
    const actor = await requireInternalRoleWithActor("procurement", "create");
    const db = supabaseServer();
    const res = await applySuratJalanCore(db, input, null);
    await logInternalAction(actor, `Surat jalan ${input.noOrder}: ${res.updated} code roll disimpan${res.unchanged > 0 ? `, ${res.unchanged} sudah sama` : ""} (${input.fileName})`, "raw_material_invoices", input.invoiceId);
    return res;
  });
}

/** Scan kamera surat jalan cetak oleh VENDOR di Good Receive (owner 2026-11-23): KNITTO bisa telat mengirim surat jalan ke Procurement, padahal roll sudah tiba di konveksi dengan surat jalan cetak.
 *  Foto dibaca (OCR) di browser vendor; di sini server memvalidasi ulang dengan aturan yang SAMA dengan unggahan Procurement (No Order = nomor invoice, bruto persis, code roll unik, tidak menimpa),
 *  ditambah: invoice harus milik vendor yang login, sudah dikirim (DELIVERY/RECEIVING), memakai alur surat jalan, dan code roll berformat kode KNITTO. Roll yang sudah punya code roll TIDAK pernah
 *  ditimpa; kalau surat jalan Procurement datang belakangan dengan code berbeda, unggahan itu ditolak dengan alasan roll sudah berkode (jejak asal ada di log aksi vendor). */
export async function applySuratJalanVendorAction(input: SuratJalanApplyInput): Promise<ActionResult<{ updated: number; unchanged: number }>> {
  return toActionResultKeepAuth(async () => {
    const actor = await requireVendorSessionWithActor();
    const db = supabaseServer();
    await assertInvoiceOwnedByVendor(db, input.invoiceId, actor.vendorId);
    const res = await applySuratJalanCore(db, input, { vendorOnly: true });
    await logVendorAction(actor, `Scan/unggah surat jalan invoice ${input.noOrder || "(No Order tidak terbaca; dicocokkan lewat bruto)"}: ${res.updated} code roll disimpan${res.unchanged > 0 ? `, ${res.unchanged} sudah sama` : ""} (${input.fileName}, dibaca di perangkat vendor)`, "raw_material_invoices", input.invoiceId);
    return res;
  });
}

async function applySuratJalanCore(db: ReturnType<typeof supabaseServer>, input: SuratJalanApplyInput, vendorMode: { vendorOnly: true } | null): Promise<{ updated: number; unchanged: number }> {
  {
    if (input.assignments.length === 0) throw new Error("Tidak ada roll yang dicocokkan dari surat jalan.");
    const { data: inv, error: invErr } = await db.from("raw_material_invoices").select("id,status,supplier,no_invoice_vendor,mrp_id").eq("id", input.invoiceId).maybeSingle();
    if (invErr) throw new Error(invErr.message);
    if (!inv) throw new Error("Invoice tidak ditemukan.");
    if (inv.status === "INVOICED" || inv.status === "WAITING_INVOICE") throw new Error("Surat jalan hanya bisa dipasang pada invoice yang sudah dibayar.");
    if (vendorMode) {
      if (inv.status !== "DELIVERY" && inv.status !== "RECEIVING") throw new Error("Scan surat jalan hanya untuk invoice yang sudah dikirim supplier (status Delivery / Receiving).");
      if (!invoiceUsesSuratJalan(inv.supplier, inv.mrp_id)) throw new Error("Invoice ini tidak memakai alur surat jalan; code roll diisi langsung di Good Receive.");
    }
    const norm = (x: unknown) => String(x ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    // Vendor memindai HANYA daftar roll (owner 2026-11-23): No Order sering tidak ikut terpotret, dan vendor sendiri yang memilih invoice-nya. Kalau No Order tidak terbaca (kosong) pada jalur
    // vendor, penjaganya = SETIAP bruto harus persis sama dengan roll invoice yang dipilih (dicek di bawah); kalau No Order terbaca, tetap harus sama dengan nomor invoice.
    if (!(vendorMode && !norm(input.noOrder)) && (!norm(inv.no_invoice_vendor) || norm(inv.no_invoice_vendor) !== norm(input.noOrder))) {
      throw new Error(`Surat jalan ini untuk invoice ${input.noOrder}, bukan invoice ${inv.no_invoice_vendor || "(tanpa nomor)"}. Tidak disimpan.`);
    }
    const colorIds = Array.from(new Set(input.assignments.map((a) => `${input.invoiceId}-${a.warna}-${a.lengan}`)));
    const { data: rows, error: rollErr } = await db.from("raw_material_invoice_rolls").select("invoice_color_id,roll_index,gross_kg,code_roll,received_at").in("invoice_color_id", colorIds);
    if (rollErr) throw new Error(rollErr.message);
    const byKey = new Map((rows ?? []).map((r) => [`${r.invoice_color_id}|${r.roll_index}`, r]));
    const toSet: typeof input.assignments = [];
    let unchanged = 0;
    for (const a of input.assignments) {
      const code = a.codeRoll.trim();
      if (!code) throw new Error("Ada code roll kosong di hasil pencocokan.");
      if (vendorMode && !/^[A-Z]\d{8,12}$/.test(code.toUpperCase())) throw new Error(`Code roll "${code}" tidak berformat kode roll KNITTO (1 huruf + 8-12 angka). Periksa hasil baca foto.`);
      const row = byKey.get(`${input.invoiceId}-${a.warna}-${a.lengan}|${a.rollIndex}`);
      if (!row) throw new Error(`Roll ${a.rollIndex + 1} ${a.warna} ${a.lengan} tidak ada di invoice ${input.invoiceId}.`);
      if (Math.abs(Number(row.gross_kg) - a.bruto) > 0.004) throw new Error(`Roll ${code}: bruto surat jalan ${a.bruto} kg tidak sama dengan bruto invoice ${Number(row.gross_kg)} kg (${a.warna} ${a.lengan}, roll ${a.rollIndex + 1}). Tidak disimpan.`);
      const cur = String(row.code_roll ?? "").trim();
      if (cur && cur.toLowerCase() === code.toLowerCase()) {
        unchanged++;
        continue;
      }
      if (cur) throw new Error(`Roll ${a.rollIndex + 1} ${a.warna} ${a.lengan} sudah punya code roll ${cur}; tidak ditimpa oleh ${code}.`);
      toSet.push({ ...a, codeRoll: code });
    }
    if (toSet.length > 0) {
      await assertRollCodesUnique(db, toSet.map((a) => ({ invoiceId: input.invoiceId, warna: a.warna, lengan: a.lengan, rollIndex: a.rollIndex, codeRoll: a.codeRoll })));
      for (const a of toSet) {
        const { error } = await db.from("raw_material_invoice_rolls").update({ code_roll: a.codeRoll }).eq("invoice_color_id", `${input.invoiceId}-${a.warna}-${a.lengan}`).eq("roll_index", a.rollIndex).is("code_roll", null);
        if (error) throw new Error(error.message);
      }
    }
    return { updated: toSet.length, unchanged };
  }
}

/** Tandai 1 roll FISIK DITERIMA di Good Receive — TIDAK menimbang (lihat
 *  receiveRawMaterialRollAction untuk itu, sekarang dipanggil dari halaman Cutting). Ini yang
 *  memindahkan status invoice DELIVERY → RECEIVING (dulu dipicu oleh penimbangan roll pertama). */
export async function markRollArrivedAction(invoiceId: string, warna: string, lengan: Lengan, rollIndex: number, codeRoll?: string, codeLot?: string): Promise<ActionResult<void>> {
  // Dibungkus supaya alasan penolakan (mis. code roll sudah dipakai invoice lain) sampai ke vendor di production;
  // tanpa ini Next hanya mengirim "Minified React error #441" (pesan error server disembunyikan).
  return toActionResultKeepAuth(() => markRollArrivedImpl(invoiceId, warna, lengan, rollIndex, codeRoll, codeLot));
}

/** Code roll yang dipakai saat vendor menerima roll (owner 2026-11-19: vendor tidak lagi mengetik code roll). Code yang SUDAH ada di roll (dari invoice supplier atau surat jalan) selalu dipakai dan tidak bisa
 *  diubah vendor. Roll tanpa code dari supplier yang memakai surat jalan (KNITTO) menunggu surat jalan diunggah Procurement. Selain itu (input manual / supplier lain) vendor tetap boleh mengisinya. */
async function resolveReceiveCodes(
  db: ReturnType<typeof supabaseServer>,
  invoiceId: string,
  warna: string,
  lengan: Lengan,
  rolls: { rollIndex: number; codeRoll?: string }[]
): Promise<string[]> {
  const colorId = `${invoiceId}-${warna}-${lengan}`;
  const [{ data: inv }, { data: rows, error }] = await Promise.all([
    db.from("raw_material_invoices").select("supplier,mrp_id").eq("id", invoiceId).maybeSingle(),
    db.from("raw_material_invoice_rolls").select("roll_index,code_roll").eq("invoice_color_id", colorId).in("roll_index", rolls.map((r) => r.rollIndex)),
  ]);
  if (error) throw new Error(error.message);
  const existing = new Map((rows ?? []).map((r) => [Number(r.roll_index), String(r.code_roll ?? "").trim()]));
  // MRP W44 ke bawah: alur lama (vendor mengisi code roll, boleh mengubah yang bawaan invoice). Alur surat jalan berlaku mulai W45.
  if (!suratJalanActiveForMrp(inv?.mrp_id)) {
    return rolls.map((r) => {
      const typed = r.codeRoll?.trim();
      if (!typed) throw new Error("Code roll wajib diisi sebelum roll diterima.");
      return typed;
    });
  }
  const viaSj = invoiceUsesSuratJalan(inv?.supplier, inv?.mrp_id);
  return rolls.map((r) => {
    const have = existing.get(r.rollIndex) ?? "";
    if (have) return have;
    const typed = r.codeRoll?.trim();
    // Owner 2026-11-23: roll KNITTO W45+ tanpa code dari surat jalan TETAP bisa diterima lewat code roll yang diketik vendor (jalur cadangan: surat jalan belum ada / foto tidak terbaca), supaya Good
    // Receive tidak tertahan. Jalur utama tetap scan/unggah surat jalan. Format dijaga (1 huruf + 8-12 angka) untuk mengurangi salah ketik; code yang sudah ada di roll tidak pernah diganti.
    if (viaSj) {
      if (!typed) throw new Error(`Roll ${r.rollIndex + 1} ${warna} ${lengan}: code roll belum ada. Scan/unggah surat jalan ${inv?.supplier ?? "supplier"} untuk invoice ini, atau isi code roll manual.`);
      if (!/^[A-Z]\d{8,12}$/.test(typed.toUpperCase())) throw new Error(`Code roll "${typed}" (Roll ${r.rollIndex + 1} ${warna} ${lengan}) tidak berformat kode roll ${inv?.supplier ?? "supplier"} (1 huruf + 8-12 angka, mis. R2611101758). Periksa penulisannya.`);
      return typed.toUpperCase();
    }
    if (!typed) throw new Error("Code roll wajib diisi sebelum roll diterima.");
    return typed;
  });
}

async function markRollArrivedImpl(invoiceId: string, warna: string, lengan: Lengan, rollIndex: number, codeRoll?: string, codeLot?: string): Promise<void> {
  const actor = await requireVendorSessionWithActor();
  const db = supabaseServer();
  await assertInvoiceOwnedByVendor(db, invoiceId, actor.vendorId);
  const colorId = `${invoiceId}-${warna}-${lengan}`;
  // Code roll dipakai dari data roll (invoice supplier / surat jalan); vendor hanya mengetik untuk supplier tanpa keduanya (resolveReceiveCodes).
  codeRoll = (await resolveReceiveCodes(db, invoiceId, warna, lengan, [{ rollIndex, codeRoll }]))[0];
  await assertRollCodesUnique(db, [{ invoiceId, warna, lengan, rollIndex, codeRoll }]);
  // Code lot tidak lagi wajib (owner 2026-11-05: acuan sekarang code roll saja). Parameter `codeLot` tetap diterima (opsional) untuk kompatibilitas.
  // Item revisi 2026-09-08: code_lot awalnya CUMA diinput Procurement saat Paying Voucher
  // (bookInvoiceAction) -- di sini SENGAJA TIDAK menyentuhnya kalau vendor tidak kirim apa pun,
  // supaya tidak MENIMPA nilai yang sudah benar dengan `null`.
  // Revisi 2026-09-29 (owner: "buat untuk vendor produksi bisa input code lot") -- vendor SEKARANG
  // boleh mengisi code_lot di sini KALAU rollnya belum punya (UI di receiving/page.tsx cuma
  // menampilkan input kalau kosong, jadi ini jaring pengaman kedua): key `code_lot` cuma dimasukkan
  // ke update kalau `codeLot` terisi -- kalau tidak, kolom itu TETAP TIDAK TERSENTUH sama sekali
  // (bukan di-set ke null), sama seperti perilaku lama. Penulisannya lewat fillEmptyCodeLot (filter
  // `code_lot is null` di DB) -- lot Procurement yang sudah ada TIDAK BISA tertimpa dari jalur ini.
  const { error } = await db
    .from("raw_material_invoice_rolls")
    .update({ received_at: today(), code_roll: codeRoll ?? null })
    .eq("invoice_color_id", colorId)
    .eq("roll_index", rollIndex);
  if (error) throw new Error(error.message);
  await db.from("raw_material_invoice_rolls").update({ received_by: actor.actorLabel }).eq("invoice_color_id", colorId).eq("roll_index", rollIndex);
  await fillEmptyCodeLot(db, colorId, rollIndex, codeLot);

  const { data: inv } = await db.from("raw_material_invoices").select("id,status,received_at").eq("id", invoiceId).single();
  if (inv) {
    await db
      .from("raw_material_invoices")
      .update({ status: inv.status === "DELIVERY" ? "RECEIVING" : inv.status, received_at: inv.received_at ?? today() })
      .eq("id", invoiceId);
  }
  await logVendorAction(actor, `Good Receive 1 roll ${warna} · ${lengan}`, "raw_material_invoice_rolls", `${invoiceId}|${warna}|${lengan}|${rollIndex}`);
}

/** "Terima semua" di Good Receive: banyak roll (1 warna·lengan) + item tambahan (add buy) 1 invoice
 *  sekaligus dalam 1 round-trip -- pengganti N kali markRollArrivedAction/receiveRawMaterialAddBuyAction
 *  berurutan (N tulisan + N refresh = sumber flicker & lambat). Semantik per roll/add buy SAMA persis
 *  dengan kedua action tunggal itu (code_lot cuma diisi kalau masih kosong, lihat fillEmptyCodeLot). */
export async function receiveMaterialBatchAction(
  invoiceId: string,
  warna: string,
  lengan: Lengan,
  rolls: { rollIndex: number; codeRoll?: string; codeLot?: string }[],
  addBuyIds: string[]
): Promise<ActionResult<void>> {
  // Lihat catatan di markRollArrivedAction: pesan penolakan harus sampai ke vendor, bukan "error #441".
  return toActionResultKeepAuth(() => receiveMaterialBatchImpl(invoiceId, warna, lengan, rolls, addBuyIds));
}

async function receiveMaterialBatchImpl(
  invoiceId: string,
  warna: string,
  lengan: Lengan,
  rolls: { rollIndex: number; codeRoll?: string; codeLot?: string }[],
  addBuyIds: string[]
): Promise<void> {
  const actor = await requireVendorSessionWithActor();
  const db = supabaseServer();
  await assertInvoiceOwnedByVendor(db, invoiceId, actor.vendorId);
  const colorId = `${invoiceId}-${warna}-${lengan}`;
  const receivedAt = today();
  const codesUsed = await resolveReceiveCodes(db, invoiceId, warna, lengan, rolls);
  rolls = rolls.map((r, i) => ({ ...r, codeRoll: codesUsed[i] }));
  await assertRollCodesUnique(db, rolls.map((r) => ({ invoiceId, warna, lengan, rollIndex: r.rollIndex, codeRoll: r.codeRoll! })));
  // Code lot tidak lagi wajib (owner 2026-11-05: acuan sekarang code roll saja).
  // codeLot: sama aturan dengan markRollArrivedAction -- cuma disentuh kalau vendor mengisinya
  // (rollnya belum punya code_lot dari Procurement), TIDAK PERNAH ditimpa jadi null.
  const results = await Promise.all(
    rolls.map((r) =>
      db.from("raw_material_invoice_rolls").update({ received_at: receivedAt, code_roll: r.codeRoll ?? null }).eq("invoice_color_id", colorId).eq("roll_index", r.rollIndex)
    )
  );
  const failed = results.find((r) => r.error);
  if (failed?.error) throw new Error(failed.error.message);
  if (rolls.length > 0) await db.from("raw_material_invoice_rolls").update({ received_by: actor.actorLabel }).eq("invoice_color_id", colorId).in("roll_index", rolls.map((r) => r.rollIndex));
  await Promise.all(rolls.map((r) => fillEmptyCodeLot(db, colorId, r.rollIndex, r.codeLot)));
  if (addBuyIds.length > 0) {
    const { error } = await db.from("raw_material_invoice_addbuys").update({ received_at: receivedAt }).in("id", addBuyIds).eq("invoice_id", invoiceId);
    if (error) throw new Error(error.message);
  }
  const { data: inv } = await db.from("raw_material_invoices").select("id,status,received_at").eq("id", invoiceId).single();
  if (inv) {
    await db
      .from("raw_material_invoices")
      .update({ status: inv.status === "DELIVERY" ? "RECEIVING" : inv.status, received_at: inv.received_at ?? receivedAt })
      .eq("id", invoiceId);
  }
  await logVendorAction(actor, `Good Receive ${rolls.length} roll ${warna} · ${lengan}`, "raw_material_invoices", invoiceId);
}

/** Isi code_lot 1 roll HANYA kalau masih kosong (null) -- filter `is null` di level DB, jadi lot yang
 *  sudah diinput Procurement saat Paying Voucher tidak pernah tertimpa vendor. Mengembalikan true
 *  kalau baris benar-benar terisi, false kalau lot-nya ternyata sudah ada (atau codeLot kosong). */
async function fillEmptyCodeLot(db: ReturnType<typeof supabaseServer>, colorId: string, rollIndex: number, codeLot?: string): Promise<boolean> {
  const lot = codeLot?.trim();
  if (!lot) return false;
  const { data, error } = await db
    .from("raw_material_invoice_rolls")
    .update({ code_lot: lot })
    .eq("invoice_color_id", colorId)
    .eq("roll_index", rollIndex)
    .is("code_lot", null)
    .select("roll_index");
  if (error) throw new Error(error.message);
  return (data?.length ?? 0) > 0;
}

/** Revisi 2026-09-29 (owner: "vendor produksi bisa input code lot jika code lot tidak diinput sama
 *  sekali oleh procurement (jika statusnya -)"): isi code lot roll yang SUDAH ditandai diterima tapi
 *  lot-nya masih "—" (Procurement tidak mengisinya saat Paying Voucher, dan vendor juga belum mengisi
 *  saat Terima). Lot yang sudah terisi DITOLAK, tidak ditimpa. */
export async function setRollCodeLotAction(invoiceId: string, warna: string, lengan: Lengan, rollIndex: number, codeLot: string): Promise<void> {
  const actor = await requireVendorSessionWithActor();
  const db = supabaseServer();
  await assertInvoiceOwnedByVendor(db, invoiceId, actor.vendorId);
  if (!codeLot.trim()) throw new Error("Code lot tidak boleh kosong.");
  const colorId = `${invoiceId}-${warna}-${lengan}`;
  const filled = await fillEmptyCodeLot(db, colorId, rollIndex, codeLot);
  if (!filled) throw new Error("Code lot roll ini sudah terisi -- tidak bisa diubah dari Good Receive.");
  await logVendorAction(actor, `Isi code lot roll ${rollIndex + 1} ${warna} · ${lengan}`, "raw_material_invoice_rolls", `${invoiceId}|${warna}|${lengan}|${rollIndex}`);
}

/** Timbang 1 roll yang SUDAH ditandai diterima — dipanggil dari halaman Cutting (lihat
 *  pendingWeighRolls). Code roll biasanya sudah diisi saat markRollArrivedAction dan tidak
 *  diubah lagi di sini, KECUALI roll ini sedang ditimbang ulang setelah retur (`codeRoll`
 *  diisi) -- roll penggantinya bisa saja punya code roll fisik yang berbeda dari roll lama.
 *
 *  Roll yang masih punya klaim selisih berat AKTIF (di luar toleransi, belum diselesaikan) DIKUNCI
 *  di sini juga (bukan cuma di UI) -- tidak boleh ditimbang ulang sampai Procurement atur retur &
 *  vendor konfirmasi roll pengganti sudah diterima (`claim_retur_received_at` terisi), sesuai
 *  alur di app/procurement/material-claims/page.tsx. Vendor secara fisik tidak boleh "memperbaiki"
 *  angka roll yang salah kirim/rusak begitu saja -- harus lewat proses retur beneran. */
export async function receiveRawMaterialRollAction(
  invoiceId: string,
  warna: string,
  lengan: Lengan,
  rollIndex: number,
  netKg: number,
  claim?: { diffKg: number; pct: number },
  codeRoll?: string,
  photo?: { dataUrl: string; fileName?: string }
): Promise<void> {
  const vendorId = await requireVendorSession();
  const db = supabaseServer();
  await assertInvoiceOwnedByVendor(db, invoiceId, vendorId);
  // Toleransi selisih berat diatur SCM (Master Data SCM) -- selalu dibaca segar dari database di sini.
  const tolerancePct = await loadWeightTolerancePct();
  const colorId = `${invoiceId}-${warna}-${lengan}`;
  const { data: rollRow } = await db
    .from("raw_material_invoice_rolls")
    .select("code_roll,code_lot,gross_kg,net_kg,claim_resolved_at,claim_retur_received_at,claim_defect_at")
    .eq("invoice_color_id", colorId)
    .eq("roll_index", rollIndex)
    .single();

  // Penegakan di server (owner 2026-09-30: berat bersih yang diinput vendor HARUS mengikuti toleransi dari
  // SCM): berat yang lebih ringan dari toleransi tidak boleh disimpan sebagai berat "normal" tanpa klaim --
  // UI vendor sudah menghitung hal yang sama, ini mencegah celah kalau UI-nya basi (toleransi baru diubah)
  // atau aksi dipanggil langsung. Bahan hasil migrasi (supplier "MIGRASI") dikecualikan, sama seperti klaimnya.
  if (!claim && rollRow?.gross_kg != null && Number.isFinite(netKg)) {
    const { data: supRow } = await db.from("raw_material_invoices").select("supplier").eq("id", invoiceId).maybeSingle();
    if (!isSyntheticSupplier(supRow?.supplier) && weightVariance(Number(rollRow.gross_kg), netKg, tolerancePct).claimable) {
      throw new Error(
        `Berat bersih ${netKg} kg lebih ringan dari toleransi ${tolerancePct}% terhadap berat kotor ${rollRow.gross_kg} kg -- harus diajukan sebagai klaim selisih berat (muat ulang halaman kalau toleransi baru saja diubah SCM).`
      );
    }
  }

  if (rollRow && rollRow.net_kg != null && rollRow.gross_kg != null) {
    // Item 4.4: SEKARANG cuma roll yang lebih RINGAN dari toleransi ("claimable") yang mengunci --
    // lebih berat dari invoice bukan klaim, tidak pernah bikin roll terkunci.
    // Item 13 (feedback batch 2026-09-10): ATAU roll ini sudah diklaim FISIK (claim_defect_at,
    // shading/kotor/dll dari production-cutting-tab.tsx) -- roll ini bisa saja beratnya TETAP
    // dalam toleransi, tapi tetap harus terkunci sampai Procurement atur retur, sama seperti
    // klaim berat.
    const variance = weightVariance(Number(rollRow.gross_kg), Number(rollRow.net_kg));
    // Bahan hasil Migrasi Data Awal (supplier "MIGRASI"): selisih berat bukan klaim ke supplier.
    const { data: invSupplierRow } = await db.from("raw_material_invoices").select("supplier").eq("id", invoiceId).maybeSingle();
    const isSyntheticRoll = isSyntheticSupplier(invSupplierRow?.supplier);
    const isActiveClaim = ((!isSyntheticRoll && variance.claimable) || !!rollRow.claim_defect_at) && !rollRow.claim_resolved_at;
    if (isActiveClaim && !rollRow.claim_retur_received_at) {
      throw new Error(
        "Roll ini masih diklaim (selisih berat atau cacat fisik) -- menunggu Procurement atur retur & kirim roll pengganti (lihat Klaim Material). Konfirmasi 'diterima' dulu di sini setelah roll penggantinya sampai, baru bisa ditimbang ulang."
      );
    }
  }

  // Item 13: setiap kali roll ini ditimbang (baik pertama kali, edit di "Sudah ditimbang - belum
  // dikonfirmasi", ATAU claim baru dari roll yang tadinya SUDAH dikonfirmasi -- item 13.6) status
  // konfirmasinya SELALU kembali kosong -- cuma confirmRollWeighAction yang boleh mengisinya lagi.
  // Revisi 2026-09-19 (owner: "hilangkan fitur konfirmasi, langsung penimbangan saja"): tahap
  // "Konfirmasi" DIHAPUS dari UI -- menyimpan hasil timbang yang BUKAN klaim (dalam toleransi atau
  // lebih berat) SEKALIGUS mengisi weigh_confirmed_at (roll langsung masuk pool Resting). Roll yang
  // claimable tetap null (alur klaim/retur tidak berubah). confirmRollWeighAction dibiarkan ada
  // (tidak dipakai UI lagi).
  const update: Record<string, unknown> = { net_kg: netKg, weigh_confirmed_at: claim ? null : nowIso() };
  if (codeRoll && codeRoll.trim()) {
    await assertRollCodesUnique(db, [{ invoiceId, warna, lengan, rollIndex, codeRoll }]);
    update.code_roll = codeRoll.trim();
  }
  const claimKey = `${invoiceId}|${warna}|${lengan}|${rollIndex}`;
  if (!claim) {
    // Ditimbang & hasilnya sekarang sesuai toleransi (atau lebih BERAT dari invoice, item 4 --
    // disimpan normal, bukan klaim) -- kalau roll ini tadinya diklaim, klaimnya resmi tuntas di
    // sini. Bersihkan sisa catatan retur lama supaya tidak nyangkut/orphan kalau roll_index yang
    // sama suatu saat kena klaim lagi (baris baru harus mulai dari "BELUM"). Foto bukti (item 2/3)
    // TETAP ADA di material_claim_photos (arsip klaim lama), cuma flag di roll ini yang dibersihkan.
    update.claim_retur_note = null;
    update.claim_retur_requested_at = null;
    update.claim_retur_delivered_note = null;
    update.claim_retur_delivered_at = null;
    update.claim_retur_received_at = null;
    update.claim_resolved_note = null;
    update.claim_resolved_at = null;
    update.claim_photo_at = null;
    // Item 13: klaim FISIK (kalau ada) ikut dianggap tuntas di titik yang sama seperti klaim
    // berat -- roll pengganti sudah ditimbang & disimpan normal.
    update.claim_defect_note = null;
    update.claim_defect_at = null;
  } else if (photo) {
    // Validasi server-side -- kompresi/ukuran/tipe gambar di client (production-cutting-tab.tsx)
    // cuma konvensi UI, siapa pun yang manggil Server Action ini langsung (skip UI) bisa kirim
    // string apa saja. Tanpa cek ini, string non-gambar (mis. data:text/html,...) bisa tersimpan
    // lalu dibuka via window.open() oleh staf Procurement di halaman Klaim Material -- risiko
    // konten disuntik yang terbuka sebagai halaman hidup, bukan sekadar foto.
    if (!photo.dataUrl.startsWith("data:image/")) {
      throw new Error("Foto bukti tidak valid -- harus berupa gambar.");
    }
    const base64Part = photo.dataUrl.slice(photo.dataUrl.indexOf(",") + 1);
    const approxBytes = Math.floor((base64Part.length * 3) / 4);
    if (approxBytes > 700 * 1024) {
      throw new Error("Foto bukti terlalu besar -- ambil ulang dengan resolusi lebih kecil.");
    }
    // Item 3.3: urutan WAJIB -- upsert material_claim_photos DULU, baru tandai claim_photo_at di
    // raw_material_invoice_rolls (lewat `update` yang ditulis setelah ini). Gagal di sini HARUS
    // menggagalkan seluruh aksi (beda dari insert material_claim_history di bawah yang opsional)
    // supaya vendor tahu foto buktinya tidak tersimpan, bukan diam-diam hilang.
    const { error: photoErr } = await db.from("material_claim_photos").upsert({
      claim_key: claimKey,
      invoice_id: invoiceId,
      warna,
      lengan,
      roll_index: rollIndex,
      data_url: photo.dataUrl,
      file_name: photo.fileName ?? null,
      uploaded_at: nowIso(),
    });
    if (photoErr) throw new Error(`Gagal menyimpan foto bukti: ${photoErr.message}`);
    update.claim_photo_at = nowIso();
  }
  const { error } = await db.from("raw_material_invoice_rolls").update(update).eq("invoice_color_id", colorId).eq("roll_index", rollIndex);
  if (error) throw new Error(error.message);

  if (claim) {
    const { data: inv } = await db.from("raw_material_invoices").select("po_id,mrp_id,supplier,destination_vendor").eq("id", invoiceId).single();
    await insertNotification(
      notif(
        `Claim selisih berat — ${inv?.po_id ?? ""} ${warna} · ${lengan} roll ${rollIndex + 1}: selisih ${claim.diffKg >= 0 ? "+" : ""}${claim.diffKg.toFixed(2)} kg (${claim.pct.toFixed(1)}%) di luar toleransi. Kode roll: ${codeRoll?.trim() || rollRow?.code_roll || "-"}, lot: ${rollRow?.code_lot || "-"}.`,
        ["procurement"]
      )
    );
    // Catat ke arsip klaim (lihat findOpenClaimHistoryId) -- gagal di sini TIDAK menggagalkan
    // aksi utama (claim di raw_material_invoice_rolls sudah tersimpan di atas).
    try {
      const historyId = await nextReadableId("MCH");
      await db.from("material_claim_history").insert({
        id: historyId,
        invoice_id: invoiceId,
        po_id: inv?.po_id ?? null,
        mrp_id: inv?.mrp_id ?? null,
        supplier: inv?.supplier ?? null,
        vendor_produksi: inv?.destination_vendor ?? null,
        warna,
        lengan,
        roll_index: rollIndex,
        code_roll: codeRoll?.trim() || rollRow?.code_roll || null,
        code_lot: rollRow?.code_lot ?? null,
        gross_kg: rollRow?.gross_kg ?? null,
        claimed_net_kg: netKg,
        diff_kg: claim.diffKg,
        pct: claim.pct,
        claim_photo_at: photo ? update.claim_photo_at : null,
      });
    } catch {
      // tabel arsip belum ada (migration 0011 belum di-apply) -- diamkan, bukan fitur inti.
    }
  } else {
    // Roll ditimbang & hasilnya sesuai toleransi -- kalau ada baris arsip TERBUKA untuk roll ini,
    // tutup di sini (auto-resolve lewat timbang ulang, beda dari resolveMaterialClaimAction yang
    // manual "Selesai" tanpa retur).
    try {
      const openId = await findOpenClaimHistoryId(db, invoiceId, warna, lengan, rollIndex);
      if (openId) {
        await db
          .from("material_claim_history")
          .update({ resolved_at: today(), resolution_kind: "AUTO_REWEIGH", resolved_net_kg: netKg, resolved_code_roll: codeRoll?.trim() || rollRow?.code_roll || null })
          .eq("id", openId);
      }
    } catch {
      // idem -- arsip opsional.
    }
  }
  void vendorId;
}

/** Item 13 (feedback batch 2026-09-10, owner: "bisa di select rollnya (checkbox dan bisa diajukan
 *  claim) karena di proses resting ini itu kita menghamparkan kain jadi bisa cek jika ada cacat
 *  material selain dari claim berat toleransi (shading, kotor, dll)"): klaim FISIK untuk roll yang
 *  SUDAH masuk ProductionBatch (sudah lewat timbang, sedang/sudah resting) -- dipicu checkbox +
 *  foto + keterangan di production-cutting-tab.tsx.
 *
 *  Setiap batch di-resolve balik ke (invoiceId, warna, lengan, rollIndex) lewat pencocokan
 *  code_roll (pola sama seperti usedCodeRolls di transferMaterialAction) -- ProductionBatch
 *  sendiri tidak menyimpan invoiceId/rollIndex langsung. claim_defect_at/claim_defect_note
 *  ditulis ke raw_material_invoice_rolls (kolom baru, migration 0023) supaya materialClaimsList
 *  (lib/mrp/derive.ts) otomatis menyertakan roll ini -- termasuk otomatis muncul lagi di
 *  pendingWeighRolls (Timbang roll) TERKUNCI, tanpa perlu logic tambahan di sana (sudah dicek
 *  lewat activeClaimKeys, tidak bergantung ProductionBatch ada/tidak). Batch itu sendiri
 *  DIHAPUS (+ production_batch_sizes-nya) -- fisiknya cacat, tidak bisa lanjut cutting/resting,
 *  jadi tidak boleh nyangkut di tabel "Material dalam produksi" lagi.
 *
 *  Batch yang gagal di-resolve (code_roll kosong, atau tidak ketemu roll aslinya -- seharusnya
 *  tidak terjadi kalau UI konsisten) di-skip & dilaporkan balik, sama pola dengan
 *  confirmRollWeighAction, bukan diam-diam gagal semua. */
export async function submitCuttingDefectClaimAction(
  batchIds: string[],
  note: string,
  photo: { dataUrl: string; fileName?: string }
): Promise<{ claimed: number; skipped: string[] }> {
  const vendorId = await requireVendorSession();
  if (!note.trim()) throw new Error("Keterangan cacat wajib diisi.");
  if (!photo.dataUrl.startsWith("data:image/")) {
    throw new Error("Foto bukti tidak valid -- harus berupa gambar.");
  }
  const base64Part = photo.dataUrl.slice(photo.dataUrl.indexOf(",") + 1);
  const approxBytes = Math.floor((base64Part.length * 3) / 4);
  if (approxBytes > 700 * 1024) {
    throw new Error("Foto bukti terlalu besar -- ambil ulang dengan resolusi lebih kecil.");
  }
  if (batchIds.length === 0) return { claimed: 0, skipped: [] };

  const db = supabaseServer();
  const snapshot = await getFlowSnapshot();
  const batches = snapshot.productionBatches.filter((b) => batchIds.includes(b.id) && b.vendorProduksi === vendorId);
  const skipped: string[] = [];
  let claimed = 0;
  const claimedAt = nowIso();

  for (const b of batches) {
    if (!b.codeRoll) {
      skipped.push(b.id);
      continue;
    }
    // Roll bisa dibukukan di lengan yang beda dari aduan batch ini (owner 2026-12-05): cari di semua lengan warna itu, klaim memakai lengan roll-nya.
    let found: { invoiceId: string; rollIndex: number; invoice: RawMaterialInvoice; codeLot?: string; lengan: Lengan } | null = null;
    for (const inv of snapshot.invoices) {
      // Roll safety yang disematkan PPIC berasal dari invoice MRP lain.
      if (inv.destinationVendor !== vendorId || (inv.mrpId !== b.mrpId && !inv.rollSafety)) continue;
      for (const c of inv.colorEntries) {
        if (c.warna !== b.warna) continue;
        const receipts = inv.rollReceipts[c.warna + "|" + c.lengan] ?? [];
        const idx = receipts.findIndex((r) => r?.codeRoll === b.codeRoll);
        if (idx !== -1) {
          found = { invoiceId: inv.id, rollIndex: idx, invoice: inv, codeLot: receipts[idx]?.codeLot, lengan: c.lengan };
          break;
        }
      }
      if (found) break;
    }
    if (!found) {
      skipped.push(b.id);
      continue;
    }
    const claimKey = `${found.invoiceId}|${b.warna}|${found.lengan}|${found.rollIndex}`;
    const { error: photoErr } = await db.from("material_claim_photos").upsert({
      claim_key: claimKey,
      invoice_id: found.invoiceId,
      warna: b.warna,
      lengan: found.lengan,
      roll_index: found.rollIndex,
      data_url: photo.dataUrl,
      file_name: photo.fileName ?? null,
      uploaded_at: claimedAt,
    });
    if (photoErr) throw new Error("Gagal menyimpan foto bukti klaim: " + photoErr.message);

    const colorId = `${found.invoiceId}-${b.warna}-${found.lengan}`;
    const { error: updErr } = await db
      .from("raw_material_invoice_rolls")
      .update({ claim_defect_note: note.trim(), claim_defect_at: claimedAt, claim_photo_at: claimedAt })
      .eq("invoice_color_id", colorId)
      .eq("roll_index", found.rollIndex);
    if (updErr) throw new Error("Gagal menyimpan klaim fisik: " + updErr.message);

    // BUG FIX (2026-09-10, owner-reported): fungsi ini dulu TIDAK PERNAH menulis ke
    // material_claim_history (arsip klaim, migration 0011) sama sekali -- cuma
    // raw_material_invoice_rolls (live) di atas. `createClaimReplacementInvoiceAction`
    // ("Buat PV Pengganti") MEWAJIBKAN baris arsip ada (findOpenClaimHistoryId), jadi klaim
    // fisik SELALU gagal dibuatkan PV pengganti -- "Klaim ini tidak ditemukan di arsip atau
    // sudah selesai" -- meski di daftar Klaim Material kelihatan aktif & normal. Sekarang
    // ditulis juga, pola SAMA PERSIS jalur klaim berat (lihat receiveRawMaterialRollAction) --
    // soft-fail (try/catch, TIDAK menggagalkan aksi utama) supaya "Ajukan Claim Fisik" (dipakai
    // vendor SETIAP hari) tidak ikut gagal cuma karena migration 0025 belum ter-apply.
    // claimed_net_kg/diff_kg/pct dibiarkan kosong (tidak berarti utk klaim fisik, lihat migration
    // 0025) -- `reason`+`defect_note` jadi penanda/keterangannya sebagai ganti.
    try {
      const colorEntry = found.invoice.colorEntries.find((c) => c.warna === b.warna && c.lengan === found.lengan);
      const grossKg = colorEntry?.rolls[found.rollIndex];
      const historyId = await nextReadableId("MCH");
      await db.from("material_claim_history").insert({
        id: historyId,
        invoice_id: found.invoiceId,
        po_id: found.invoice.poId ?? null,
        mrp_id: found.invoice.mrpId ?? null,
        supplier: found.invoice.supplier ?? null,
        vendor_produksi: found.invoice.destinationVendor ?? null,
        warna: b.warna,
        lengan: found.lengan,
        roll_index: found.rollIndex,
        code_roll: b.codeRoll,
        code_lot: found.codeLot ?? null,
        gross_kg: grossKg ?? null,
        reason: "FISIK",
        defect_note: note.trim(),
        claim_photo_at: claimedAt,
      });
    } catch {
      // arsip opsional (migration 0025 belum ter-apply, atau data roll tidak lengkap) -- klaim
      // fisik utamanya (raw_material_invoice_rolls di atas) SUDAH tersimpan, tidak boleh ikut
      // gagal cuma karena arsip tambahan ini.
    }

    await db.from("production_batch_sizes").delete().eq("production_batch_id", b.id);
    const { error: delErr } = await db.from("production_batches").delete().eq("id", b.id);
    if (delErr) throw new Error("Gagal menghapus batch resting: " + delErr.message);

    claimed++;
  }

  if (claimed > 0) {
    await insertNotification(notif(`${claimed} roll diklaim cacat fisik oleh vendor produksi -- cek Klaim Material`, ["procurement"]));
  }

  return { claimed, skipped };
}

/** Revisi 2026-09-19 (owner, alur Cutting baru): klaim FISIK (shading, kotor, dll) untuk roll yang
 *  MASIH di list roll sebelum Resting -- belum menjadi ProductionBatch, jadi diidentifikasi langsung
 *  lewat (invoiceId, warna, lengan, rollIndex), BUKAN lewat batch seperti submitCuttingDefectClaimAction.
 *  Efek ke data SAMA: claim_defect_* di raw_material_invoice_rolls (materialClaimsList otomatis
 *  memasukkannya, roll terkunci sampai Procurement atur retur) + foto + arsip klaim + notifikasi. */
export async function submitRollDefectClaimAction(
  rolls: { invoiceId: string; warna: string; lengan: Lengan; rollIndex: number; netKg: number }[],
  note: string,
  photo: { dataUrl: string; fileName?: string }
): Promise<ActionResult<{ claimed: number }>> {
  return toActionResult(() => submitRollDefectClaimImpl(rolls, note, photo));
}

async function submitRollDefectClaimImpl(
  rolls: { invoiceId: string; warna: string; lengan: Lengan; rollIndex: number; netKg: number }[],
  note: string,
  photo: { dataUrl: string; fileName?: string }
): Promise<{ claimed: number }> {
  const vendorId = await requireVendorSession();
  if (!note.trim()) throw new Error("Keterangan cacat wajib diisi.");
  if (!photo.dataUrl.startsWith("data:image/")) throw new Error("Foto bukti tidak valid -- harus berupa gambar.");
  const base64Part = photo.dataUrl.slice(photo.dataUrl.indexOf(",") + 1);
  if (Math.floor((base64Part.length * 3) / 4) > 700 * 1024) throw new Error("Foto bukti terlalu besar -- ambil ulang dengan resolusi lebih kecil.");
  if (rolls.length === 0) return { claimed: 0 };

  const db = supabaseServer();
  const claimedAt = nowIso();
  let claimed = 0;
  const invCache = new Map<string, { po_id: string | null; mrp_id: string | null; supplier: string | null; destination_vendor: string | null } | null>();
  for (const r of rolls) {
    if (!invCache.has(r.invoiceId)) {
      const { data } = await db.from("raw_material_invoices").select("po_id,mrp_id,supplier,destination_vendor").eq("id", r.invoiceId).maybeSingle();
      invCache.set(r.invoiceId, data ?? null);
    }
    const inv = invCache.get(r.invoiceId);
    // Kepemilikan: hanya roll milik invoice yang ditujukan ke vendor sesi ini.
    if (!inv || inv.destination_vendor !== vendorId) continue;

    const colorId = `${r.invoiceId}-${r.warna}-${r.lengan}`;
    const { data: rollRow } = await db.from("raw_material_invoice_rolls").select("code_roll,code_lot,gross_kg").eq("invoice_color_id", colorId).eq("roll_index", r.rollIndex).maybeSingle();
    if (!rollRow) continue;

    const claimKey = `${r.invoiceId}|${r.warna}|${r.lengan}|${r.rollIndex}`;
    const { error: photoErr } = await db.from("material_claim_photos").upsert({
      claim_key: claimKey,
      invoice_id: r.invoiceId,
      warna: r.warna,
      lengan: r.lengan,
      roll_index: r.rollIndex,
      data_url: photo.dataUrl,
      file_name: photo.fileName ?? null,
      uploaded_at: claimedAt,
    });
    if (photoErr) throw new Error("Gagal menyimpan foto bukti klaim: " + photoErr.message);
    const { error: updErr } = await db
      .from("raw_material_invoice_rolls")
      // net_kg WAJIB ikut terisi: materialClaimsList/snapshot hanya membentuk "receipt" (dan karenanya
      // mengenali klaim) untuk roll yang net_kg-nya tidak null -- tanpa ini klaim fisik pada roll yang
      // belum ditimbang tidak akan pernah kelihatan. weigh_confirmed_at dikosongkan (roll terkunci).
      .update({ claim_defect_note: note.trim(), claim_defect_at: claimedAt, claim_photo_at: claimedAt, net_kg: r.netKg, weigh_confirmed_at: null })
      .eq("invoice_color_id", colorId)
      .eq("roll_index", r.rollIndex);
    if (updErr) throw new Error("Gagal menyimpan klaim fisik: " + updErr.message);

    try {
      const historyId = await nextReadableId("MCH");
      await db.from("material_claim_history").insert({
        id: historyId,
        invoice_id: r.invoiceId,
        po_id: inv.po_id,
        mrp_id: inv.mrp_id,
        supplier: inv.supplier,
        vendor_produksi: inv.destination_vendor,
        warna: r.warna,
        lengan: r.lengan,
        roll_index: r.rollIndex,
        code_roll: rollRow.code_roll ?? null,
        code_lot: rollRow.code_lot ?? null,
        gross_kg: rollRow.gross_kg ?? null,
        reason: "FISIK",
        defect_note: note.trim(),
        claim_photo_at: claimedAt,
      });
    } catch {
      // arsip opsional -- klaim utamanya sudah tersimpan di atas (pola sama submitCuttingDefectClaimAction).
    }
    claimed++;
  }
  if (claimed > 0) await insertNotification(notif(`${claimed} roll diklaim cacat fisik oleh vendor produksi -- cek Klaim Material`, ["procurement"]));
  return { claimed };
}

/** Item 13.2: tutup tahap "timbang" -- roll yang sudah ditimbang (net_kg terisi) & TIDAK claimable
 *  (item 4, lebih ringan dari toleransi) baru bisa masuk pool Resting setelah dikonfirmasi di sini
 *  (lihat gate weigh_confirmed_at di availableCodeRollsForColor/receivedRollCountWithCodeForColor,
 *  derive.ts). Dipanggil per GRUP (satu klik "Konfirmasi (n)" untuk semua roll warna·lengan yang
 *  sama, item 14.1) -- roll yang gagal syarat (belum ditimbang, atau masih claimable) di-skip &
 *  dilaporkan balik supaya UI bisa bilang apa yang ke-skip, bukan diam-diam gagal semua. */
export async function confirmRollWeighAction(
  items: { invoiceId: string; warna: string; lengan: Lengan; rollIndex: number }[]
): Promise<{ confirmed: number; skipped: { invoiceId: string; warna: string; lengan: Lengan; rollIndex: number }[] }> {
  const vendorId = await requireVendorSession();
  const db = supabaseServer();
  await loadWeightTolerancePct();
  const skipped: { invoiceId: string; warna: string; lengan: Lengan; rollIndex: number }[] = [];
  let confirmed = 0;
  // Kepemilikan: pastikan tiap invoiceId yang diminta memang milik vendor sesi ini -- tanpa ini,
  // vendor A yang tahu/tebak ID invoice vendor B bisa ikut men-"Konfirmasi" roll timbang B (bukan
  // datanya sendiri). Di-cache per invoiceId supaya tidak query berulang kalau items berisi
  // banyak roll dari invoice yang sama (kasus umum: konfirmasi 1 grup warna sekaligus).
  const ownedInvoiceIds = new Map<string, boolean>();
  for (const item of items) {
    if (!ownedInvoiceIds.has(item.invoiceId)) {
      const { data: invRow } = await db.from("raw_material_invoices").select("destination_vendor").eq("id", item.invoiceId).maybeSingle();
      ownedInvoiceIds.set(item.invoiceId, invRow?.destination_vendor === vendorId);
    }
    if (!ownedInvoiceIds.get(item.invoiceId)) {
      skipped.push(item);
      continue;
    }
    const colorId = `${item.invoiceId}-${item.warna}-${item.lengan}`;
    const { data: rollRow } = await db
      .from("raw_material_invoice_rolls")
      .select("gross_kg,net_kg")
      .eq("invoice_color_id", colorId)
      .eq("roll_index", item.rollIndex)
      .maybeSingle();
    if (!rollRow || rollRow.net_kg == null) {
      skipped.push(item);
      continue;
    }
    const variance = weightVariance(Number(rollRow.gross_kg ?? 0), Number(rollRow.net_kg));
    if (variance.claimable) {
      skipped.push(item);
      continue;
    }
    const { error } = await db
      .from("raw_material_invoice_rolls")
      .update({ weigh_confirmed_at: nowIso() })
      .eq("invoice_color_id", colorId)
      .eq("roll_index", item.rollIndex);
    if (error) {
      skipped.push(item);
      continue;
    }
    confirmed++;
  }
  return { confirmed, skipped };
}

/** Item 2.4: ambil BYTE foto bukti berat bersih 1 klaim on-demand -- `material_claim_photos`
 *  sengaja DIKELUARKAN dari get_flow_snapshot_raw() (migration 0014) supaya payloadnya tidak ikut
 *  re-download di setiap refresh snapshot. Dipanggil LANGSUNG dari halaman Klaim Material
 *  (bukan lewat store/snapshot) cuma saat user klik "Lihat / Download". */
export async function getMaterialClaimPhotoAction(claimKey: string): Promise<{ dataUrl: string; fileName?: string } | null> {
  // Baca-saja: Sysadmin ikut boleh (lihat halaman Klaim Material lewat sidebar bertumpuk).
  requireAnyInternalRole(await requireSession(), ["procurement", "sysadmin"]);
  const db = supabaseServer();
  const { data } = await db.from("material_claim_photos").select("data_url,file_name").eq("claim_key", claimKey).maybeSingle();
  if (!data) return null;
  return { dataUrl: data.data_url, fileName: data.file_name ?? undefined };
}

export async function setMaterialPoEntityAction(poId: string, entitas: string): Promise<void> {
  await requireInternalRole(await requireSession(), "finance", "update");
  const db = supabaseServer();
  const { error } = await db.from("material_pos").update({ entity: entitas }).eq("id", poId);
  if (error) throw new Error(error.message);
  await db.from("material_po_color_breakdown").update({ entitas }).eq("material_po_id", poId);
  // Invoice yang dibuat sebelum entitas PO diisi (dispensasi migration 0090, entitasnya disalin kosong) ikut disamakan. Untuk PO biasa tidak ada efeknya
  // (entitas invoice sudah sama dengan entitas PO).
  await db.from("raw_material_invoices").update({ entity: entitas }).eq("po_id", poId);
}

/** Entitas PO "tambahan warna sudah dibayar" dipilih Procurement di Paying Voucher (owner 2026-12-16). Pengecualian dari aturan "entitas hanya Finance", KHUSUS PO yang
 *  berasal dari tambahan warna sudah dibayar (`change_request_id`) dan belum punya PV; PO lain tetap hanya Finance. */
export async function setPaidAdditionPoEntityAction(poId: string, entitas: string): Promise<ActionResult<void>> {
  return toActionResultKeepAuth(async () => {
    const actor = await requireInternalRoleWithActor("procurement", "update");
    const db = supabaseServer();
    const name = (entitas ?? "").trim();
    const { data: ent, error: entErr } = await db.from("entitas").select("nama").eq("nama", name).maybeSingle();
    if (entErr) throw new Error(entErr.message);
    if (!ent) throw new Error(`Entitas ${name || "(kosong)"} tidak ada di Master Data.`);
    const { data: po, error: poErr } = await db.from("material_pos").select("id,status,change_request_id").eq("id", poId).maybeSingle();
    if (poErr) throw new Error(missingColumn(poErr.message) ? PAID_ADDITION_COLUMN_MISSING : poErr.message);
    if (!po || po.status === "CANCELLED") throw new Error("PO tidak ditemukan atau sudah dibatalkan.");
    if (!po.change_request_id) throw new Error("Hanya PO tambahan warna sudah dibayar yang entitasnya bisa dipilih Procurement. PO lain dipilih Finance.");
    const { data: pvs, error: pvErr } = await db.from("raw_material_invoices").select("id").eq("po_id", poId).limit(1);
    if (pvErr) throw new Error(pvErr.message);
    if ((pvs ?? []).length > 0) throw new Error("PO ini sudah punya PV, entitasnya tidak bisa diubah dari sini.");
    mustWrite(await db.from("material_pos").update({ entity: name }).eq("id", poId), "Gagal menyimpan entitas PO");
    mustWrite(await db.from("material_po_color_breakdown").update({ entitas: name }).eq("material_po_id", poId), "Gagal menyimpan entitas per warna");
    await logInternalAction(actor, `Pilih entitas ${name} untuk PO tambahan warna sudah dibayar ${poId}`, "material_pos", poId);
  });
}

/** Finance memilih entitas PV di halaman Payment (owner 2026-12-10): untuk PO Level 1-2 yang disetujui tanpa lewat Finance, entitasnya kosong
 *  dan harus dipilih sebelum dibayar. Hanya PV yang belum dibayar dan entitasnya masih kosong. Bila entitas PO-nya juga kosong, PO dan rincian
 *  warnanya ikut diisi supaya PV berikutnya dari PO yang sama memakai entitas yang sama. */
export async function setInvoiceEntityAction(invoiceId: string, entitas: string): Promise<ActionResult<void>> {
  return toActionResultKeepAuth(async () => {
    const actor = await requireInternalRoleWithActor("finance", "update");
    const db = supabaseServer();
    const name = (entitas ?? "").trim();
    const { data: ent, error: entErr } = await db.from("entitas").select("nama").eq("nama", name).maybeSingle();
    if (entErr) throw new Error(entErr.message);
    if (!ent) throw new Error(`Entitas ${name || "(kosong)"} tidak ada di Master Data.`);
    const { data: inv, error } = await db.from("raw_material_invoices").select("id,po_id,entity,status,early_release,paid_at,no_invoice_vendor").eq("id", invoiceId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!inv) throw new Error("PV tidak ditemukan.");
    if (inv.entity) throw new Error("Entitas PV ini sudah terisi.");
    if (!invoiceAwaitingPayment({ status: inv.status, earlyRelease: !!inv.early_release, paidAt: inv.paid_at ?? undefined })) throw new Error("PV ini sudah dibayar.");
    mustWrite(await db.from("raw_material_invoices").update({ entity: name }).eq("id", invoiceId).or("entity.is.null,entity.eq."), "Gagal menyimpan entitas PV");
    const { data: po } = await db.from("material_pos").select("id,entity").eq("id", inv.po_id).maybeSingle();
    if (po && !po.entity) {
      await db.from("material_pos").update({ entity: name }).eq("id", po.id);
      await db.from("material_po_color_breakdown").update({ entitas: name }).eq("material_po_id", po.id).is("entitas", null);
    }
    await logInternalAction(actor, `Pilih entitas ${name} untuk PV ${inv.no_invoice_vendor || invoiceId} (PO ${inv.po_id})`, "raw_material_invoices", invoiceId);
  });
}

const FAKTUR_COLUMN_MISSING = "Jalankan migration 0106 (kolom faktur_pajak) di Supabase dulu.";
const fakturColumnMissing = (msg: string) => /faktur_pajak/i.test(msg);

/** Finance memilih faktur pajak SEMUA warna satu PO sekaligus (owner 2026-12-17). PV PO itu yang belum dibayar ikut disamakan. */
export async function setMaterialPoFakturAction(poId: string, fakturPajak: boolean): Promise<void> {
  await requireInternalRole(await requireSession(), "finance", "update");
  if (typeof fakturPajak !== "boolean") throw new Error("Pilihan faktur pajak tidak valid.");
  const db = supabaseServer();
  const { error } = await db.from("material_pos").update({ faktur_pajak: fakturPajak }).eq("id", poId);
  if (error) throw new Error(fakturColumnMissing(error.message) ? FAKTUR_COLUMN_MISSING : error.message);
  const { error: bdErr } = await db.from("material_po_color_breakdown").update({ faktur_pajak: fakturPajak }).eq("material_po_id", poId);
  if (bdErr) throw new Error(bdErr.message);
  await db.from("raw_material_invoices").update({ faktur_pajak: fakturPajak }).eq("po_id", poId).is("paid_at", null);
}

/** Finance memilih faktur pajak untuk SATU warna PO. */
export async function setMaterialPoColorFakturAction(poId: string, warna: string, lengan: Lengan, fakturPajak: boolean): Promise<void> {
  await requireInternalRole(await requireSession(), "finance", "update");
  if (typeof fakturPajak !== "boolean") throw new Error("Pilihan faktur pajak tidak valid.");
  const { error } = await supabaseServer().from("material_po_color_breakdown").update({ faktur_pajak: fakturPajak }).eq("material_po_id", poId).eq("warna", warna).eq("lengan", lengan);
  if (error) throw new Error(fakturColumnMissing(error.message) ? FAKTUR_COLUMN_MISSING : error.message);
}

/** Finance memilih faktur pajak PV di halaman Payment (PO Level 1-2 yang disetujui tanpa lewat Finance; PV lama juga boleh). Hanya PV yang belum dibayar.
 *  Bila PO-nya belum punya pilihan, PO dan rincian warnanya ikut diisi supaya PV berikutnya dari PO yang sama memakai pilihan yang sama. */
export async function setInvoiceFakturAction(invoiceId: string, fakturPajak: boolean): Promise<ActionResult<void>> {
  return toActionResultKeepAuth(async () => {
    const actor = await requireInternalRoleWithActor("finance", "update");
    if (typeof fakturPajak !== "boolean") throw new Error("Pilihan faktur pajak tidak valid.");
    const db = supabaseServer();
    const { data: inv, error } = await db.from("raw_material_invoices").select("id,po_id,status,early_release,paid_at,no_invoice_vendor,faktur_pajak").eq("id", invoiceId).maybeSingle();
    if (error) throw new Error(fakturColumnMissing(error.message) ? FAKTUR_COLUMN_MISSING : error.message);
    if (!inv) throw new Error("PV tidak ditemukan.");
    if (inv.faktur_pajak != null) throw new Error("Pilihan faktur pajak PV ini sudah terisi.");
    if (!invoiceAwaitingPayment({ status: inv.status, earlyRelease: !!inv.early_release, paidAt: inv.paid_at ?? undefined })) throw new Error("PV ini sudah dibayar.");
    mustWrite(await db.from("raw_material_invoices").update({ faktur_pajak: fakturPajak }).eq("id", invoiceId), "Gagal menyimpan pilihan faktur pajak PV");
    const { data: po } = await db.from("material_pos").select("id,faktur_pajak").eq("id", inv.po_id).maybeSingle();
    if (po && po.faktur_pajak == null) {
      await db.from("material_pos").update({ faktur_pajak: fakturPajak }).eq("id", po.id);
      await db.from("material_po_color_breakdown").update({ faktur_pajak: fakturPajak }).eq("material_po_id", po.id).is("faktur_pajak", null);
    }
    await logInternalAction(actor, `Pilih faktur pajak (${fakturPajak ? "menggunakan" : "tidak menggunakan"}) untuk PV ${inv.no_invoice_vendor || invoiceId} (PO ${inv.po_id})`, "raw_material_invoices", invoiceId);
  });
}

/** Procurement memilih faktur pajak PO tambahan warna sudah dibayar (bersama entitasnya), selama PO belum punya PV. */
export async function setPaidAdditionPoFakturAction(poId: string, fakturPajak: boolean): Promise<ActionResult<void>> {
  return toActionResultKeepAuth(async () => {
    const actor = await requireInternalRoleWithActor("procurement", "update");
    if (typeof fakturPajak !== "boolean") throw new Error("Pilihan faktur pajak tidak valid.");
    const db = supabaseServer();
    const { data: po, error: poErr } = await db.from("material_pos").select("id,status,change_request_id").eq("id", poId).maybeSingle();
    if (poErr) throw new Error(missingColumn(poErr.message) ? PAID_ADDITION_COLUMN_MISSING : poErr.message);
    if (!po || po.status === "CANCELLED") throw new Error("PO tidak ditemukan atau sudah dibatalkan.");
    if (!po.change_request_id) throw new Error("Hanya PO tambahan warna sudah dibayar yang faktur pajaknya bisa dipilih Procurement. PO lain dipilih Finance.");
    const { data: pvs, error: pvErr } = await db.from("raw_material_invoices").select("id").eq("po_id", poId).limit(1);
    if (pvErr) throw new Error(pvErr.message);
    if ((pvs ?? []).length > 0) throw new Error("PO ini sudah punya PV, pilihan faktur pajaknya tidak bisa diubah dari sini.");
    const { error } = await db.from("material_pos").update({ faktur_pajak: fakturPajak }).eq("id", poId);
    if (error) throw new Error(fakturColumnMissing(error.message) ? FAKTUR_COLUMN_MISSING : error.message);
    mustWrite(await db.from("material_po_color_breakdown").update({ faktur_pajak: fakturPajak }).eq("material_po_id", poId), "Gagal menyimpan faktur pajak per warna");
    await logInternalAction(actor, `Pilih faktur pajak (${fakturPajak ? "menggunakan" : "tidak menggunakan"}) untuk PO tambahan warna sudah dibayar ${poId}`, "material_pos", poId);
  });
}

export async function setMaterialPoColorEntityAction(poId: string, warna: string, lengan: Lengan, entitas: string): Promise<void> {
  await requireInternalRole(await requireSession(), "finance", "update");
  const { error } = await supabaseServer().from("material_po_color_breakdown").update({ entitas }).eq("material_po_id", poId).eq("warna", warna).eq("lengan", lengan);
  if (error) throw new Error(error.message);
}

export async function approveAllMaterialPosAction(): Promise<void> {
  const actor = await requireInternalRoleWithActor("finance", "update");
  const db = supabaseServer();
  const toApprove = await fetchUnapprovedMaterialPos(db, undefined);
  const mrpIds = Array.from(new Set(toApprove.map((po) => po.mrpId)));
  for (const po of toApprove) {
    await financeApproveMaterialPo(db, po, actor.actorName);
  }
  for (const mrpId of mrpIds) await checkPoApproved(mrpId);
}

export async function approveVendorMaterialPosAction(mrpId: string, vendor: string): Promise<void> {
  const actor = await requireInternalRoleWithActor("finance", "update");
  const db = supabaseServer();
  const toApprove = await fetchUnapprovedMaterialPos(db, { mrpId, vendorProduksi: vendor });
  for (const po of toApprove) {
    await financeApproveMaterialPo(db, po, actor.actorName);
  }
  await checkPoApproved(mrpId);
}

/** Approve PO Material berdasarkan DAFTAR ID PO persis (owner 2026-09-19: "approve PO per level
 *  supplier"). approveVendorMaterialPosAction di atas approve SEMUA PO belum-approved milik
 *  mrp+vendor tanpa peduli supplier -- kalau 1 vendor produksi punya PO dari >1 supplier (mis. BAYU
 *  dapat kain dari KNITTO & FABRIKU), approve "per supplier" lewat fungsi itu ikut menyetujui PO
 *  supplier lain yang belum dicek Finance. Di sini cuma id yang dikirim yang diproses -- logika
 *  split per entitas SAMA persis dengan approveVendorMaterialPosAction/approveMaterialPoAction. */
export async function approveMaterialPosByIdsAction(mrpId: string, poIds: string[]): Promise<void> {
  const actor = await requireInternalRoleWithActor("finance", "update");
  if (poIds.length === 0) return;
  const db = supabaseServer();
  for (const id of poIds) {
    const po = await fetchOneMaterialPo(db, id);
    if (!po || po.mrpId !== mrpId || po.approved || po.status === "CANCELLED") continue;
    await financeApproveMaterialPo(db, po, actor.actorName);
  }
  await checkPoApproved(mrpId);
}

/** PERFORMA: mengembalikan cuttingAt/sizeQty yang baru ditulis supaya store.ts bisa nge-patch
 *  baris ProductionBatch ini LANGSUNG di client (optimistic), tanpa nunggu backgroundRefresh
 *  (snapshot 32-tabel) buat lihat roll-nya sudah "Cutting" -- ini yang secara konkret diminta user
 *  (kasus "10 roll, 5-10 detik per roll" harus kerasa ~instan per klik). Query di fungsi ini
 *  sendiri sudah selalu murah (2 tulis kecil, tidak pernah pakai getFlowSnapshot()) -- baru berasa
 *  lambat kalau UI-nya nunggu refresh penuh sesudahnya, itu yang dipotong di sini. */
export async function updateBatchToCuttingAction(batchId: string, cuttingAt: string, sizeQty: Record<string, number> = {}): Promise<{ cuttingAt: string; sizeQty?: Record<string, number> }> {
  const actor = await requireVendorSessionWithActor();
  const vendorId = actor.vendorId;
  const db = supabaseServer();

  // Item 18.3: batch ini boleh diedit/"diperbaiki" berulang kali (Input Hasil Cutting SEKARANG
  // bukan sekali-jalan) SELAMA grup warna/lengannya belum benar-benar final (production_group_meta
  // .done_at, TAHAP 2). Kalau grupnya sudah fg_confirmed_at (TAHAP 1) tapi belum done_at, edit ini
  // tetap boleh jalan TAPI reject otomatis grup itu harus dihitung ULANG (recomputeAutoRejectForGroup)
  // supaya angka reject di tab Reject/Final Produksi tidak basi.
  const { data: batchRow } = await db.from("production_batches").select("mrp_id,vendor_produksi,warna,lengan").eq("id", batchId).single();
  let groupKey: string | null = null;
  if (!batchRow) throw new Error("Roll tidak ditemukan.");
  assertSameVendor(vendorId, batchRow.vendor_produksi, "Roll ini");
  if (batchRow) {
    groupKey = `${batchRow.mrp_id}|${batchRow.warna}|${batchRow.lengan}`;
    const { data: meta } = await db.from("production_group_meta").select("fg_confirmed_at,done_at").eq("group_key", groupKey).eq("vendor_produksi", batchRow.vendor_produksi).maybeSingle();
    if (meta?.done_at) {
      // BUG FIX (2026-09-09, user-reported: "kenapa tidak bisa input hasil cutting?" -- roll BARU
      // muncul untuk warna/lengan yang grupnya SUDAH terlanjur dikunci Final Produksi, mis. karena
      // sebagian sudah sampai tahap payment/invoice sebelum roll baru ini ada, lihat fix
      // maklonProductionFullyDone/readyMrpIds di lib/mrp/derive.ts & production-cutting-tab.tsx):
      // dulu pesan ini TIDAK menyebutkan jalan keluarnya (harus "Buka kunci" dulu di Final Produksi)
      // -- pesan generik begini sendirian juga sempat GAGAL sampai ke user (saveGroup di
      // production-cutting-tab.tsx tidak menangkap error sama sekali, lihat fix di file itu).
      throw new Error(
        `Grup ${batchRow.warna} · ${batchRow.lengan} sudah "Selesai Produksi" (Final Produksi) -- hasil cutting tidak bisa diedit lagi. Buka kunci dulu di tab Final Produksi ("Buka kunci ↺") kalau memang masih ada roll baru untuk warna/lengan ini yang perlu diproses.`
      );
    }
  }

  await assertCuttingSizesInTarget(db, [{ id: batchId, code_roll: null }], { [batchId]: sizeQty }, {});
  const { error } = await db.from("production_batches").update({ cutting_at: cuttingAt }).eq("id", batchId);
  if (!error) await stampActor(db, "production_batches", [batchId], { cutting_by: actor.actorLabel });
  if (error) throw new Error(error.message);
  // Hasil aduan AKTUAL roll ini (lihat komentar ProductionBatch.sizeQty di types.ts) — tabel
  // production_batch_sizes belum tentu ada (butuh migration 0006_production_batch_output.sql).
  // Errornya SENGAJA tidak dilempar (cuma dicatat) supaya "Input Hasil Cutting" di atas (aksi
  // utamanya, sudah berhasil) tidak ikut gagal hanya karena fitur tambahan ini belum ter-migrate
  // di environment tertentu.
  // Item 18.3: HAPUS dulu baris lama batch ini sebelum insert -- dulu insert-only, jadi panggilan
  // KEDUA ("Perbaiki Hasil Cutting") menumpuk baris duplikat alih-alih menggantikannya.
  const { error: delErr } = await db.from("production_batch_sizes").delete().eq("production_batch_id", batchId);
  if (delErr) console.error("updateBatchToCuttingAction: gagal hapus hasil aduan lama", delErr.message);
  const rows = Object.entries(sizeQty).filter(([, qty]) => qty > 0);
  if (rows.length > 0) {
    const { error: sizeErr } = await db.from("production_batch_sizes").insert(rows.map(([size, qty]) => ({ production_batch_id: batchId, size, qty })));
    if (sizeErr) console.error("updateBatchToCuttingAction: gagal simpan hasil aduan (migration 0006 sudah jalan?)", sizeErr.message);
  }

  if (batchRow && groupKey) {
    const { data: metaAfter } = await db.from("production_group_meta").select("fg_confirmed_at,done_at").eq("group_key", groupKey).eq("vendor_produksi", batchRow.vendor_produksi).maybeSingle();
    if (metaAfter?.fg_confirmed_at && !metaAfter.done_at) {
      await recomputeAutoRejectForGroup(db, groupKey, batchRow.mrp_id, batchRow.vendor_produksi, batchRow.warna, batchRow.lengan as Lengan);
    }
  }

  return { cuttingAt, sizeQty: rows.length > 0 ? Object.fromEntries(rows) : undefined };
}

type SizeShift = { from: string; to: string; qty: number };

/** Hasil cutting hanya boleh berisi size yang menjadi target roll itu (size baris Aduan Pola tempat roll di-Resting). Dikecualikan: size hasil alih size
 *  (`to`) dan size yang sudah tersimpan di roll itu (data lama tidak ikut terkunci saat diedit). Kain sisa untuk baju lain dicatat sebagai hasil tambahan, bukan di sini.
 *  Tanpa pemeriksaan ini, baris Aduan Pola yang isinya berubah (atau data dari spreadsheet) membuat hasil cutting menyimpang dari target tanpa ada yang tahu. */
async function assertCuttingSizesInTarget(
  db: ReturnType<typeof supabaseServer>,
  batchRows: { id: string; code_roll: string | null }[],
  sizeQtyByBatchId: Record<string, Record<string, number>>,
  sizeShiftsByBatchId: Record<string, SizeShift[]>
): Promise<void> {
  const ids = batchRows.map((b) => b.id);
  const { data: rolls, error } = await db.from("production_batches").select("id,aduan_row_id").in("id", ids);
  if (error) throw new Error(error.message);
  const rowIds = Array.from(new Set((rolls ?? []).map((r) => r.aduan_row_id as string).filter(Boolean)));
  if (rowIds.length === 0) return;
  const [targetRes, storedRes] = await Promise.all([
    db.from("aduan_pola_sizes").select("aduan_row_id,size,qty").in("aduan_row_id", rowIds),
    db.from("production_batch_sizes").select("production_batch_id,size,qty").in("production_batch_id", ids).gt("qty", 0),
  ]);
  if (targetRes.error) throw new Error(targetRes.error.message);
  if (storedRes.error) throw new Error(storedRes.error.message);
  const rowOf = new Map((rolls ?? []).map((r) => [r.id as string, r.aduan_row_id as string]));
  const targetByRow = new Map<string, Set<string>>();
  for (const s of targetRes.data ?? []) {
    if (!(Number(s.qty) > 0)) continue;
    const set = targetByRow.get(s.aduan_row_id as string) ?? new Set<string>();
    set.add(String(s.size).trim().toUpperCase());
    targetByRow.set(s.aduan_row_id as string, set);
  }
  for (const b of batchRows) {
    const target = targetByRow.get(rowOf.get(b.id) ?? "");
    if (!target || target.size === 0) continue; // baris tanpa size (data lama): tidak ada acuan, tidak diperiksa
    const allowed = new Set(target);
    for (const s of storedRes.data ?? []) if (s.production_batch_id === b.id) allowed.add(String(s.size).trim().toUpperCase());
    for (const x of sizeShiftsByBatchId[b.id] ?? []) {
      allowed.add(String(x.from).trim().toUpperCase());
      allowed.add(String(x.to).trim().toUpperCase());
    }
    const outside = Object.entries(sizeQtyByBatchId[b.id] ?? {}).filter(([size, qty]) => Number(qty) > 0 && !allowed.has(size.trim().toUpperCase())).map(([size]) => size);
    if (outside.length > 0) {
      throw new Error(
        `Roll ${b.code_roll || b.id}: size ${outside.join(", ")} bukan target roll ini (target: ${Array.from(target).join(", ")}). Hasil cutting hanya boleh diisi untuk size target. ` +
          `Kalau kain sisa dipakai untuk baju lain, catat sebagai hasil tambahan; kalau rasio yang salah, minta PPIC mengubah rasio aduan.`
      );
    }
  }
}

/** Validasi alih size sisa kain (owner 2026-10-04): hanya ke size LEBIH KECIL, qty bulat positif, pcs hasil
 *  alih harus benar-benar ada di hasil cutting size tujuan, dan total yang dialihkan dari satu size
 *  tidak boleh melebihi KEKURANGAN hasil cutting size itu terhadap targetnya (kain sisa, bukan tambahan). */
/** Target hasil cutting per size untuk 1 roll (sama dengan targetSizesForBatch di derive.ts, versi server): target awal dari Aduan Pola,
 *  lalu -- untuk kategori yang memakai bruto (COMBED 24S, lihat lib/mrp/rollTarget.ts) -- disesuaikan bruto roll dari invoice material. */
async function loadBatchTargetSizes(db: ReturnType<typeof supabaseServer>, batchId: string): Promise<Record<string, number>> {
  const { data: batch } = await db.from("production_batches").select("mrp_id,aduan_row_id,qty_roll,code_roll,vendor_produksi,warna,lengan").eq("id", batchId).maybeSingle();
  if (!batch) return {};
  const [{ data: row }, { data: rowSizes }] = await Promise.all([
    db.from("aduan_pola_rows").select("qty_roll,lengan_group_id").eq("id", batch.aduan_row_id).maybeSingle(),
    db.from("aduan_pola_sizes").select("size,qty").eq("aduan_row_id", batch.aduan_row_id),
  ]);
  const ratio = row && Number(row.qty_roll) > 0 ? Number(batch.qty_roll) / Number(row.qty_roll) : 0;
  const target: Record<string, number> = {};
  for (const s of rowSizes ?? []) target[s.size] = Math.round(Number(s.qty) * ratio);

  // Penyesuaian bruto: hanya MRP W46 ke atas, 1 roll ber-code roll, grup kategori yang diterapkan, dan bruto ketemu di invoice material.
  if (!brutoTargetActiveForMrp(batch.mrp_id) || !row || !batch.code_roll || Number(batch.qty_roll) !== 1 || Number(row.qty_roll) <= 0) return target;
  const { data: grp } = await db.from("lengan_groups").select("kategori").eq("id", row.lengan_group_id).maybeSingle();
  if (!kategoriUsesBrutoTarget(grp?.kategori)) return target;
  const { data: rolls } = await db.from("raw_material_invoice_rolls").select("gross_kg,invoice_color_id").eq("code_roll", batch.code_roll);
  if (!rolls || rolls.length === 0) return target;
  const { data: colors } = await db.from("raw_material_invoice_colors").select("id,invoice_id,warna").in("id", rolls.map((r) => r.invoice_color_id));
  const matchedColors = (colors ?? []).filter((c) => c.warna === batch.warna);
  if (matchedColors.length === 0) return target;
  const { data: invs } = await db.from("raw_material_invoices").select("id,destination_vendor").in("id", matchedColors.map((c) => c.invoice_id));
  const ownInvoiceIds = new Set((invs ?? []).filter((i) => i.destination_vendor === batch.vendor_produksi).map((i) => i.id));
  const colorIds = new Set(matchedColors.filter((c) => ownInvoiceIds.has(c.invoice_id)).map((c) => c.id));
  const gross = Number(rolls.find((r) => colorIds.has(r.invoice_color_id))?.gross_kg ?? 0);
  const total = brutoTargetTotalFromAwal(batch.lengan, gross, Object.values(target).reduce((a, b) => a + b, 0));
  if (total === null) return target;
  return distributeByWeights((rowSizes ?? []).map((s) => ({ size: s.size, w: Number(s.qty) })), total);
}

/** Setting vendor: apakah hasil cutting yang kurang dari target wajib disetujui akun utama. Kolom belum ada (migration
 *  0068 belum dijalankan) = dianggap mati, alur lama tidak terganggu. */
async function loadCuttingApprovalRequired(db: ReturnType<typeof supabaseServer>, vendorId: string): Promise<boolean> {
  const { data, error } = await db.from("vendors_produksi").select("cutting_approval_required").eq("id", vendorId).maybeSingle();
  if (error) return false;
  return !!data?.cutting_approval_required;
}

/** Dipanggil di akhir simpan hasil cutting. Ada size di bawah target (setelah sisa kain yang dialihkan size diperhitungkan)
 *  DAN penyimpannya anggota tim DAN vendor mewajibkan persetujuan -> roll itu PENDING. Selain itu (akun utama, tidak ada
 *  kekurangan, atau pengaturan mati) status persetujuan dibersihkan seperti alur biasa. */
async function applyCuttingApproval(
  db: ReturnType<typeof supabaseServer>,
  actor: { vendorId: string; vendorUserId: string | null; actorName: string },
  batchIds: string[],
  sizeQtyByBatchId: Record<string, Record<string, number>>,
  shiftsByBatchId: Record<string, SizeShift[]>,
  extraBatchIds: Set<string> = new Set()
): Promise<void> {
  const required = actor.vendorUserId != null && (await loadCuttingApprovalRequired(db, actor.vendorId));
  const pending: { id: string; short: string[] }[] = [];
  // Hasil tambahan dari sisa kain yang disimpan anggota tim SELALU menunggu persetujuan akun utama (tidak tergantung pengaturan vendor).
  for (const id of extraBatchIds) pending.push({ id, short: ["hasil tambahan dari sisa kain"] });
  if (required) {
    for (const id of batchIds) {
      const target = await loadBatchTargetSizes(db, id);
      const actual = sizeQtyByBatchId[id] ?? {};
      const shiftedFrom: Record<string, number> = {};
      for (const x of shiftsByBatchId[id] ?? []) if (x.qty > 0) shiftedFrom[x.from] = (shiftedFrom[x.from] ?? 0) + x.qty;
      const short = Object.entries(target)
        .filter(([size, t]) => t - (actual[size] ?? 0) - (shiftedFrom[size] ?? 0) > 0)
        .map(([size, t]) => `${size} ${actual[size] ?? 0}/${t}`);
      if (short.length > 0) {
        const already = pending.find((p) => p.id === id);
        if (already) already.short.push(...short);
        else pending.push({ id, short });
      }
    }
  }
  const pendingIds = new Set(pending.map((p) => p.id));
  const clearIds = batchIds.filter((id) => !pendingIds.has(id));
  if (clearIds.length > 0) {
    // Hanya baris yang memang punya status; error diabaikan kalau migration 0068 belum jalan.
    const { error } = await db
      .from("production_batches")
      .update({ cutting_approval_status: null, cutting_submitted_by: null, cutting_submitted_at: null, cutting_decided_by: null, cutting_decided_at: null, cutting_decision_note: null })
      .in("id", clearIds)
      .not("cutting_approval_status", "is", null);
    if (error) console.error("applyCuttingApproval: gagal membersihkan status (migration 0068 sudah jalan?)", error.message);
  }
  if (pending.length > 0) {
    const { error } = await db
      .from("production_batches")
      .update({ cutting_approval_status: "PENDING", cutting_submitted_by: actor.actorName, cutting_submitted_at: new Date().toISOString(), cutting_decided_by: null, cutting_decided_at: null, cutting_decision_note: null })
      .in("id", pending.map((p) => p.id));
    if (error) throw new Error("Gagal mengajukan persetujuan hasil cutting -- jalankan migration 0068 di Supabase dulu. " + error.message);
    const { data: labels } = await db.from("production_batches").select("id,code_roll,warna,lengan").in("id", pending.map((p) => p.id));
    const names = (labels ?? []).map((b) => `${b.code_roll ?? b.id} (${b.warna} · ${b.lengan})`).join(", ");
    await insertNotification(notif(`Hasil cutting dari ${actor.actorName} kurang dari target atau berisi hasil tambahan sisa kain, dan menunggu persetujuan akun utama: ${names}`, ["vendorMaklon"], actor.vendorId));
    await logVendorAction(actor, `Ajukan persetujuan hasil cutting ${pending.length} roll (kurang dari target / hasil tambahan sisa kain)`, "production_batches", pending.map((p) => p.id).join(","));
  }
}

/** Input Finish Good hasil tambahan dari sisa kain sebuah roll (tab Finish Good). fgQty per baris, 0..hasil cutting; selisihnya jadi reject saat
 *  roll ditutup dan grup tujuan diselesaikan. Ditolak selama hasil cutting roll masih menunggu persetujuan akun utama. */
export async function saveBatchExtraFgAction(batchId: string, entries: { lengan: string; usia: string; size: string; fgQty: number }[]): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const actor = await requireVendorSessionWithActor();
    const db = supabaseServer();
    const { data: batch, error } = await db.from("production_batches").select("id,mrp_id,vendor_produksi,warna,lengan,code_roll").eq("id", batchId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!batch) throw new Error("Roll tidak ditemukan.");
    assertSameVendor(actor.vendorId, batch.vendor_produksi, "Roll ini");
    await assertCuttingNotPending(db, batchId);
    // Grup tujuan yang sudah "Finish Good Selesai" (tahap 1) tetap boleh menerima FG hasil tambahan (sama seperti roll baru): reject otomatis grup itu
    // dihitung ulang sesudahnya. Kalau reject grup itu sudah pernah dirework/dibuang, ditolak supaya hitungan reject tidak kehilangan dasarnya
    // (sama dengan aturan "Buka lagi" roll). Final Produksi (tahap 2) tetap mengunci (diperiksa di saveBatchExtraFg).
    const confirmedGroupKeys: { groupKey: string; lengan: Lengan }[] = [];
    for (const lg of Array.from(new Set(entries.map((e) => e.lengan)))) {
      const groupKey = `${batch.mrp_id}|${batch.warna}|${lg}`;
      const { data: meta } = await db.from("production_group_meta").select("fg_confirmed_at").eq("group_key", groupKey).eq("vendor_produksi", batch.vendor_produksi).maybeSingle();
      if (!meta?.fg_confirmed_at) continue;
      if (await groupHasReworkOrWaste(db, groupKey, batch.vendor_produksi)) {
        throw new Error(`Reject ${batch.warna} · ${lg} sudah dirework/dibuang -- Finish Good hasil tambahan tidak bisa diubah lagi supaya hitungan reject tetap konsisten.`);
      }
      confirmedGroupKeys.push({ groupKey, lengan: lg as Lengan });
    }
    await saveBatchExtraFg(db, batch, entries);
    for (const g of confirmedGroupKeys) await recomputeAutoRejectForGroup(db, g.groupKey, batch.mrp_id, batch.vendor_produksi, batch.warna, g.lengan);
    await logVendorAction(actor, `Input Finish Good hasil tambahan sisa kain roll ${batch.code_roll ?? batch.id}`, "production_batches", batchId);
  });
}

/** Finish Good roll yang hasil cuttingnya masih menunggu persetujuan akun utama ditolak. */
async function assertCuttingNotPending(db: ReturnType<typeof supabaseServer>, batchId: string): Promise<void> {
  const { data, error } = await db.from("production_batches").select("cutting_approval_status").eq("id", batchId).maybeSingle();
  if (error) return; // kolom belum ada = fitur belum aktif
  if (data?.cutting_approval_status === "PENDING") {
    throw new Error("Hasil cutting roll ini masih menunggu persetujuan akun utama vendor -- Finish Good baru bisa diisi setelah disetujui.");
  }
}

/** Akun UTAMA vendor menyetujui / menolak hasil cutting (anggota tim) yang menunggu persetujuan. Tolak = hasil cutting roll
 *  dikosongkan lagi (roll kembali ke Input Hasil Cutting) dengan alasan yang tampil ke tim. */
export async function decideCuttingApprovalAction(batchIds: string[], decision: "APPROVE" | "REJECT", note?: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const actor = await requireVendorSessionWithActor();
    if (actor.vendorUserId) throw new Error("Hanya akun utama vendor yang bisa menyetujui atau menolak hasil cutting.");
    if (batchIds.length === 0) return;
    const reason = (note ?? "").trim();
    if (decision === "REJECT" && !reason) throw new Error("Alasan penolakan wajib diisi.");
    const db = supabaseServer();
    const { data: rows, error } = await db
      .from("production_batches")
      .select("id,vendor_produksi,code_roll,warna,lengan,mrp_id,cutting_approval_status,closed_at")
      .in("id", batchIds);
    if (error) throw new Error(error.message);
    if (!rows || rows.length !== batchIds.length) throw new Error("Sebagian roll tidak ditemukan.");
    for (const b of rows) {
      if (b.vendor_produksi !== actor.vendorId) throw new Error("Roll ini bukan milik vendor Anda.");
      if (b.cutting_approval_status !== "PENDING") throw new Error(`Roll ${b.code_roll ?? b.id} sudah diputuskan (atau tidak lagi menunggu persetujuan) -- data terbaru dimuat ulang.`);
    }
    const now = new Date().toISOString();
    if (decision === "APPROVE") {
      const { error: upErr } = await db
        .from("production_batches")
        .update({ cutting_approval_status: "APPROVED", cutting_decided_by: actor.actorName, cutting_decided_at: now, cutting_decision_note: reason || null })
        .in("id", batchIds);
      if (upErr) throw new Error(upErr.message);
    } else {
      await removeBatchExtras(db, rows);
      const { error: delErr } = await db.from("production_batch_sizes").delete().in("production_batch_id", batchIds);
      if (delErr) throw new Error(delErr.message);
      const { error: upErr } = await db
        .from("production_batches")
        .update({ cutting_at: null, size_shifts: null, cutting_approval_status: "REJECTED", cutting_decided_by: actor.actorName, cutting_decided_at: now, cutting_decision_note: reason })
        .in("id", batchIds);
      if (upErr) throw new Error(upErr.message);
      await db.from("production_yield_resolutions").delete().in("production_batch_id", batchIds);
    }
    const names = rows.map((b) => `${b.code_roll ?? b.id} (${b.warna} · ${b.lengan})`).join(", ");
    await insertNotification(
      notif(
        decision === "APPROVE"
          ? `Hasil cutting disetujui akun utama (${actor.actorName}): ${names}. Finish Good sudah bisa diisi.`
          : `Hasil cutting DITOLAK akun utama (${actor.actorName}): ${names} -- alasan: ${reason}. Input ulang hasil cutting.`,
        ["vendorMaklon"],
        actor.vendorId
      )
    );
    await logVendorAction(actor, `${decision === "APPROVE" ? "Setujui" : "Tolak"} hasil cutting ${rows.length} roll${reason ? " -- " + reason : ""}`, "production_batches", batchIds.join(","));
  });
}

async function validateSizeShifts(db: ReturnType<typeof supabaseServer>, batchId: string, sizeQty: Record<string, number>, shifts: SizeShift[]): Promise<void> {
  const { data: batch } = await db.from("production_batches").select("aduan_row_id,qty_roll,code_roll").eq("id", batchId).single();
  if (!batch) throw new Error("Roll tidak ditemukan.");
  const label = batch.code_roll ?? batchId;
  const [{ data: row }, { data: rowSizes }] = await Promise.all([
    db.from("aduan_pola_rows").select("qty_roll").eq("id", batch.aduan_row_id).maybeSingle(),
    db.from("aduan_pola_sizes").select("size,qty").eq("aduan_row_id", batch.aduan_row_id),
  ]);
  const ratio = row && Number(row.qty_roll) > 0 ? Number(batch.qty_roll) / Number(row.qty_roll) : 0;
  const target: Record<string, number> = {};
  for (const s of rowSizes ?? []) target[s.size] = Math.round(Number(s.qty) * ratio);
  const shiftedFrom: Record<string, number> = {};
  const shiftedTo: Record<string, number> = {};
  for (const x of shifts) {
    if (!Number.isInteger(x.qty) || x.qty <= 0) throw new Error(`Roll ${label}: qty alih size harus bilangan bulat positif.`);
    if (x.from === x.to || !reworkSizeAllowed(x.from, x.to)) throw new Error(`Roll ${label}: sisa kain size ${x.from} hanya boleh dialihkan ke size yang lebih kecil, bukan ${x.to}.`);
    shiftedFrom[x.from] = (shiftedFrom[x.from] ?? 0) + x.qty;
    shiftedTo[x.to] = (shiftedTo[x.to] ?? 0) + x.qty;
  }
  for (const [size, qty] of Object.entries(shiftedFrom)) {
    const shortfall = (target[size] ?? 0) - (sizeQty[size] ?? 0);
    if (qty > shortfall) throw new Error(`Roll ${label}: alih size dari ${size} (${qty} pcs) melebihi kekurangan hasil cutting ${size} (${Math.max(0, shortfall)} pcs).`);
  }
  for (const [size, qty] of Object.entries(shiftedTo)) {
    if ((sizeQty[size] ?? 0) < qty) throw new Error(`Roll ${label}: hasil cutting size ${size} (${sizeQty[size] ?? 0} pcs) lebih kecil dari yang dialihkan ke sana (${qty} pcs).`);
  }
}

/** Versi BATCHED dari updateBatchToCuttingAction di atas (JANGAN ubah yang lama, fungsi ini
 *  tambahan paralel) -- root cause flicker & lambat tombol "Simpan" di modal Hasil Cutting adalah
 *  saveGroup yang LOOP client memanggil versi single N kali (N round-trip berurutan, tiap panggilan
 *  trigger backgroundRefresh sendiri-sendiri, snapshot READ dari iterasi awal bisa datang belakangan
 *  & overwrite state yang sudah dipatch optimistic dari iterasi berikutnya -- lihat catatan di
 *  spec/changes.md). Fix-nya: 1 round-trip untuk SEMUA roll dalam grup sekaligus, 1 kali gate
 *  "Selesai Produksi", 1 kali recomputeAutoRejectForGroup -- store.ts cukup panggil
 *  backgroundRefresh() SATU KALI di akhir, bukan N kali. */
/** KEADAAN roll yang DILIHAT pemakai saat mulai mengedit -- dipakai untuk mencegah dua tim saling menimpa (revisi
 *  2026-10-08, "dua tim cutting bersama tidak saling bentrok"). Dibandingkan dengan isi database tepat sebelum
 *  menulis; kalau sudah berbeda (anggota tim lain baru saja mengubahnya), simpanan DITOLAK alih-alih menimpa. */
type BatchExpectation = { cuttingAt?: string | null; sizeQty?: Record<string, number>; fgSizeQty?: Record<string, number> };

function sameQty(a: Record<string, number> | undefined, b: Record<string, number>): boolean {
  const ea = Object.entries(a ?? {}).filter(([, v]) => v > 0);
  const eb = new Map(Object.entries(b).filter(([, v]) => v > 0));
  return ea.length === eb.size && ea.every(([k, v]) => eb.get(k) === v);
}

async function assertBatchesUnchanged(db: ReturnType<typeof supabaseServer>, expected: Record<string, BatchExpectation> | undefined): Promise<void> {
  const ids = Object.keys(expected ?? {});
  if (!expected || ids.length === 0) return;
  const needSizes = ids.filter((id) => expected[id].sizeQty !== undefined);
  const needFg = ids.filter((id) => expected[id].fgSizeQty !== undefined);
  const [batches, sizes, fg] = await Promise.all([
    db.from("production_batches").select("id,code_roll,cutting_at").in("id", ids),
    needSizes.length ? db.from("production_batch_sizes").select("production_batch_id,size,qty").in("production_batch_id", needSizes) : Promise.resolve({ data: [] as { production_batch_id: string; size: string; qty: number }[], error: null }),
    needFg.length ? db.from("production_batch_fg_sizes").select("production_batch_id,size,qty").in("production_batch_id", needFg) : Promise.resolve({ data: [] as { production_batch_id: string; size: string; qty: number }[], error: null }),
  ]);
  if (batches.error) throw new Error(batches.error.message);
  const group = (rows: { production_batch_id: string; size: string; qty: number }[] | null) => {
    const m = new Map<string, Record<string, number>>();
    for (const r of rows ?? []) m.set(r.production_batch_id, { ...(m.get(r.production_batch_id) ?? {}), [r.size]: Number(r.qty) });
    return m;
  };
  const curSizes = group(sizes.data);
  const curFg = group(fg.data);
  const changed: string[] = [];
  for (const b of batches.data ?? []) {
    const e = expected[b.id];
    let diff = false;
    if (e.cuttingAt !== undefined) {
      const was = e.cuttingAt ? Date.parse(e.cuttingAt) : null;
      const now = b.cutting_at ? Date.parse(b.cutting_at) : null;
      if (was !== now) diff = true;
    }
    if (e.sizeQty !== undefined && !sameQty(e.sizeQty, curSizes.get(b.id) ?? {})) diff = true;
    if (e.fgSizeQty !== undefined && !sameQty(e.fgSizeQty, curFg.get(b.id) ?? {})) diff = true;
    if (diff) changed.push(b.code_roll || b.id);
  }
  if (changed.length > 0) {
    throw new Error(
      `Roll ${changed.join(", ")} baru saja diubah oleh anggota tim lain, jadi simpanan Anda dibatalkan supaya tidak menimpa kerja mereka. Data terbaru sudah dimuat -- periksa dulu lalu simpan lagi.`
    );
  }
}

export async function updateBatchesToCuttingAction(
  batchIds: string[],
  cuttingAt: string,
  sizeQtyByBatchId: Record<string, Record<string, number>>,
  sizeShiftsByBatchId: Record<string, SizeShift[]> = {},
  expectedByBatchId?: Record<string, { cuttingAt?: string | null; sizeQty?: Record<string, number> }>,
  extrasByBatchId: Record<string, CuttingExtra[]> = {}
): Promise<ActionResult<{ batchId: string; cuttingAt: string; sizeQty?: Record<string, number> }[]>> {
  // Revisi 2026-09-19: di production Next.js MENYEMBUNYIKAN pesan Error yang di-throw Server Action
  // (klien hanya menerima "Minified React error #441" -- alasan sebenarnya, mis. 'grup sudah Selesai
  // Produksi', tidak pernah sampai ke user). Makanya alasan penolakan dikembalikan sebagai nilai
  // ({ ok: false, error }) dan store yang melempar ulang di sisi klien.
  try {
    return { ok: true, data: await updateBatchesToCuttingImpl(batchIds, cuttingAt, sizeQtyByBatchId, sizeShiftsByBatchId, expectedByBatchId, extrasByBatchId) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function updateBatchesToCuttingImpl(
  batchIds: string[],
  cuttingAt: string,
  sizeQtyByBatchId: Record<string, Record<string, number>>,
  sizeShiftsByBatchId: Record<string, SizeShift[]> = {},
  expectedByBatchId?: Record<string, { cuttingAt?: string | null; sizeQty?: Record<string, number> }>,
  extrasByBatchId: Record<string, CuttingExtra[]> = {}
): Promise<{ batchId: string; cuttingAt: string; sizeQty?: Record<string, number> }[]> {
  const actor = await requireVendorSessionWithActor();
  if (batchIds.length === 0) return [];
  const db = supabaseServer();
  // Dua tim di sesi resting yang sama: tolak kalau roll-nya sudah diubah orang lain sejak modal ini dibuka.
  await assertBatchesUnchanged(db, expectedByBatchId);

  // Validasi SEMUA batchId dari 1 groupKey yang sama -- server TIDAK percaya urutan/isi array dari
  // client begitu saja (client bisa saja salah kirim campuran grup warna/lengan berbeda).
  const { data: batchRows, error: batchErr } = await db
    .from("production_batches")
    .select("id,mrp_id,vendor_produksi,warna,lengan,code_roll,closed_at")
    .in("id", batchIds);
  if (batchErr) throw new Error(batchErr.message);
  if (!batchRows || batchRows.length !== batchIds.length) throw new Error("Sebagian roll tidak ditemukan.");
  // Hasil tambahan dari sisa kain (migration 0084): validasi SEBELUM ada yang ditulis; grup tujuan tidak boleh sudah "Selesai Produksi".
  const cleanExtras: Record<string, CuttingExtra[]> = {};
  for (const b of batchRows) {
    const list = normalizeExtras(extrasByBatchId[b.id], b.code_roll ?? b.id);
    if (list.length > 0) cleanExtras[b.id] = list;
  }
  for (const b of batchRows) {
    for (const x of cleanExtras[b.id] ?? []) {
      const { data: meta } = await db.from("production_group_meta").select("done_at").eq("group_key", `${b.mrp_id}|${b.warna}|${x.lengan}`).eq("vendor_produksi", b.vendor_produksi).maybeSingle();
      if (meta?.done_at) throw new Error(`Grup ${b.warna} · ${x.lengan} sudah "Selesai Produksi" -- hasil tambahan sisa kain untuk grup itu tidak bisa disimpan. Buka kunci dulu di tab Final Produksi.`);
    }
  }
  if (batchRows.some((b) => b.vendor_produksi !== actor.vendorId)) throw new Error("Sebagian roll bukan milik vendor Anda.");
  // Aturan owner 2026-11-10 (menggantikan aturan 2026-10-23 "terkunci begitu Finish Good > 0"): hasil cutting sebuah roll baru terkunci kalau roll itu
  // sudah masuk RESI pengiriman (ada item-nya di koli yang sudah punya resi/tanggal kirim, atau koli level-koli lama). Selama belum, cutting boleh diedit
  // walau Finish Good sudah diisi ATAU roll sudah ditutup (mis. ada sisa kain sehingga hasil cutting bertambah), asal tiap size tidak lebih kecil dari
  // Finish Good-nya (FG tidak boleh melebihi cutting).
  {
    const [fgRes, koliItemRes, legacyRes, extraRes] = await Promise.all([
      db.from("production_batch_fg_sizes").select("production_batch_id,size,qty").in("production_batch_id", batchIds).gt("qty", 0),
      db.from("delivery_koli_items").select("source_batch_id,delivery_koli_id").in("source_batch_id", batchIds),
      db.from("delivery_koli_batches").select("production_batch_id").in("production_batch_id", batchIds),
      db.from("production_batches").select("id,extra_results").in("id", batchIds),
    ]);
    if (fgRes.error) throw new Error(fgRes.error.message);
    if (koliItemRes.error) throw new Error(koliItemRes.error.message);
    if (legacyRes.error) throw new Error(legacyRes.error.message);
    const koliIds = Array.from(new Set((koliItemRes.data ?? []).map((r) => r.delivery_koli_id as string)));
    const koliRes = koliIds.length > 0 ? await db.from("delivery_kolis").select("id,resi_group_id,delivered_at").in("id", koliIds) : { data: [], error: null };
    if (koliRes.error) throw new Error(koliRes.error.message);
    const koliInResi = new Set((koliRes.data ?? []).filter((k) => k.resi_group_id || k.delivered_at).map((k) => k.id as string));
    const inResi = new Set<string>();
    for (const r of koliItemRes.data ?? []) if (koliInResi.has(r.delivery_koli_id as string)) inResi.add(r.source_batch_id as string);
    for (const r of legacyRes.data ?? []) inResi.add(r.production_batch_id as string);
    const locked = batchRows.filter((b) => inResi.has(b.id));
    if (locked.length > 0) {
      throw new Error(`Hasil cutting roll ${locked.map((b) => b.code_roll || b.id).join(", ")} tidak bisa diedit karena sudah masuk resi pengiriman. Perubahan harus lewat Sysadmin.`);
    }
    // Hasil tambahan sisa kain yang sudah punya Finish Good dibuat ulang saat cutting disimpan, jadi tidak boleh disentuh selama FG-nya ada.
    const extraWithFg = batchRows.filter((b) => {
      const list = ((extraRes.data ?? []).find((x) => x.id === b.id)?.extra_results ?? []) as { fgQty?: number }[];
      return Array.isArray(list) && list.some((e) => (e.fgQty ?? 0) > 0);
    });
    if (extraWithFg.length > 0) {
      throw new Error(`Hasil cutting roll ${extraWithFg.map((b) => b.code_roll || b.id).join(", ")} tidak bisa diedit karena hasil tambahan sisa kainnya sudah punya Finish Good.`);
    }
    // Lantai per size: hasil cutting baru (sudah termasuk alih size) tidak boleh di bawah Finish Good yang sudah diinput.
    for (const r of fgRes.data ?? []) {
      const b = batchRows.find((x) => x.id === r.production_batch_id);
      const next = Number(sizeQtyByBatchId[r.production_batch_id as string]?.[r.size as string] ?? 0);
      if (b && next < Number(r.qty)) {
        throw new Error(`Roll ${b.code_roll || b.id} size ${r.size}: hasil cutting ${next} pcs tidak boleh kurang dari Finish Good yang sudah diinput (${Number(r.qty)} pcs). Koreksi Finish Good-nya (Edit FG) dulu kalau memang salah.`);
      }
    }
    // Roll yang sudah ditutup: hasil cutting boleh BERTAMBAH (sisa kain). Kalau reject grupnya sudah sempat dirework/dibuang, hasil cutting tidak boleh
    // BERKURANG (reject dasar yang dipakai deduksi rework akan hilang); reject otomatis grup dihitung ulang di bawah seperti biasa.
    const closedBatches = batchRows.filter((b) => b.closed_at);
    if (closedBatches.length > 0) {
      const oldSizeRes = await db.from("production_batch_sizes").select("production_batch_id,size,qty").in("production_batch_id", closedBatches.map((b) => b.id));
      if (oldSizeRes.error) throw new Error(oldSizeRes.error.message);
      const checked = new Map<string, boolean>();
      for (const b of closedBatches) {
        const groupKey = `${b.mrp_id}|${b.warna}|${b.lengan}`;
        if (!checked.has(groupKey)) {
          const { data: meta } = await db.from("production_group_meta").select("fg_confirmed_at").eq("group_key", groupKey).eq("vendor_produksi", b.vendor_produksi).maybeSingle();
          checked.set(groupKey, !!meta?.fg_confirmed_at && (await groupHasReworkOrWaste(db, groupKey, b.vendor_produksi)));
        }
        if (!checked.get(groupKey)) continue;
        for (const r of (oldSizeRes.data ?? []).filter((x) => x.production_batch_id === b.id)) {
          const next = Number(sizeQtyByBatchId[b.id]?.[r.size as string] ?? 0);
          if (next < Number(r.qty)) {
            throw new Error(`Roll ${b.code_roll || b.id} size ${r.size}: reject warna ini sudah dirework/dibuang, jadi hasil cutting roll yang sudah ditutup hanya boleh bertambah (sekarang ${Number(r.qty)} pcs, tidak boleh jadi ${next}).`);
          }
        }
      }
    }
  }
  // Revisi 2026-09-19 (bug: "tidak bisa input hasil cutting"): modal Input Hasil Cutting bekerja
  // per SESI RESTING (kode aduan + lengan + jam resting, lihat restingSessionGroups) -- 1 sesi
  // bisa berisi roll dari BEBERAPA warna (mis. ORANGE BATA + TOFFEE), artinya beberapa grup
  // warna/lengan. Dulu di sini semua roll WAJIB 1 grup, jadi sesi multi-warna SELALU ditolak.
  // Sekarang tiap grup divalidasi (gate "Selesai Produksi") & dihitung ulang rejectnya sendiri-sendiri.
  const groups = new Map<string, { mrp_id: string; vendor_produksi: string; warna: string; lengan: string }>();
  for (const b of batchRows) groups.set(`${b.mrp_id}|${b.warna}|${b.lengan}`, b);

  const metaByGroup = new Map<string, { fg_confirmed_at: string | null; done_at: string | null }>();
  for (const [groupKey, g] of groups) {
    const { data: meta } = await db.from("production_group_meta").select("fg_confirmed_at,done_at").eq("group_key", groupKey).eq("vendor_produksi", g.vendor_produksi).maybeSingle();
    if (meta?.done_at) {
      throw new Error(
        `Grup ${g.warna} · ${g.lengan} sudah "Selesai Produksi" (Final Produksi) -- hasil cutting tidak bisa diedit lagi. Buka kunci dulu di tab Final Produksi ("Buka kunci ↺") kalau memang masih ada roll baru untuk warna/lengan ini yang perlu diproses.`
      );
    }
    if (meta) metaByGroup.set(groupKey, meta);
  }

  // Size yang diisi harus size target roll itu (baris Aduan Pola-nya), supaya target per roll dan hasil cutting selalu sama.
  await assertCuttingSizesInTarget(db, batchRows, sizeQtyByBatchId, sizeShiftsByBatchId);

  // Validasi alih size SEBELUM ada yang ditulis, supaya penolakan tidak meninggalkan data setengah jadi.
  for (const batchId of batchIds) {
    const shifts = (sizeShiftsByBatchId[batchId] ?? []).filter((x) => x.qty > 0);
    if (shifts.length > 0) await validateSizeShifts(db, batchId, sizeQtyByBatchId[batchId] ?? {}, shifts);
  }

  // Hasil tambahan sisa kain lama roll-roll ini dihapus SEBELUM hasil cutting ditulis (ditolak kalau grup tujuannya sudah dikonfirmasi
  // Selesai Produksi), supaya penolakan tidak meninggalkan data setengah jadi; yang baru dicatat setelah hasil cutting tersimpan.
  const oldExtras = await detachBatchExtras(db, batchRows);

  // 1 UPDATE untuk SEMUA batchId sekaligus (cuttingAt seragam untuk 1 grup, lihat komentar
  // saveGroup di production-cutting-tab.tsx) -- bukan N update terpisah seperti versi single.
  const { error } = await db.from("production_batches").update({ cutting_at: cuttingAt }).in("id", batchIds);
  if (!error) await stampActor(db, "production_batches", batchIds, { cutting_by: actor.actorLabel });
  if (error) throw new Error(error.message);

  // 1 DELETE untuk semua batchId, lalu 1 INSERT gabungan semua baris sizeQty dari semua batch --
  // bukan N delete + N insert terpisah. Error di sini SENGAJA tidak dilempar (sama seperti versi
  // single) -- fitur tambahan, tidak boleh menggagalkan aksi utama kalau migration 0006 belum ada.
  const { error: delErr } = await db.from("production_batch_sizes").delete().in("production_batch_id", batchIds);
  if (delErr) console.error("updateBatchesToCuttingAction: gagal hapus hasil aduan lama", delErr.message);
  const results: { batchId: string; cuttingAt: string; sizeQty?: Record<string, number> }[] = [];
  const allRows: { production_batch_id: string; size: string; qty: number }[] = [];
  for (const batchId of batchIds) {
    const rows = Object.entries(sizeQtyByBatchId[batchId] ?? {}).filter(([, qty]) => qty > 0);
    if (rows.length > 0) allRows.push(...rows.map(([size, qty]) => ({ production_batch_id: batchId, size, qty })));
    results.push({ batchId, cuttingAt, sizeQty: rows.length > 0 ? Object.fromEntries(rows) : undefined });
  }
  if (allRows.length > 0) {
    const { error: sizeErr } = await db.from("production_batch_sizes").insert(allRows);
    if (sizeErr) console.error("updateBatchesToCuttingAction: gagal simpan hasil aduan (migration 0006 sudah jalan?)", sizeErr.message);
  }

  // Alih size sisa kain (migration 0062): validasi ketat di server lalu simpan penandanya per roll.
  // Roll tanpa alih size menimpa kolom jadi null (edit ulang "Perbaiki Hasil Cutting" membersihkan
  // penanda lama) -- error pada jalur null DIABAIKAN supaya aman kalau migration 0062 belum jalan.
  for (const batchId of batchIds) {
    const shifts = (sizeShiftsByBatchId[batchId] ?? []).filter((x) => x.qty > 0);
    const { error: shiftErr } = await db.from("production_batches").update({ size_shifts: shifts.length > 0 ? shifts : null }).eq("id", batchId);
    if (shiftErr) {
      if (shifts.length > 0) throw new Error("Gagal menyimpan alih size -- jalankan migration 0062 (production_batches.size_shifts) di Supabase dulu. " + shiftErr.message);
      console.error("updateBatchesToCuttingAction: gagal mengosongkan size_shifts (migration 0062 sudah jalan?)", shiftErr.message);
    }
  }

  // Hasil tambahan sisa kain (migration 0084): hasil lama roll ini diganti. Akun utama = langsung sah (tercatat sebagai Finish Good);
  // anggota tim = disimpan menunggu persetujuan akun utama (lihat applyCuttingApproval di bawah).
  const pendingExtraBatchIds = new Set<string>();
  {
    const recordedAt = new Date().toISOString();
    for (const b of batchRows) {
      const list = cleanExtras[b.id] ?? [];
      if (list.length === 0) continue;
      // qty = hasil cutting hasil tambahan; Finish Good-nya diinput belakangan di tab Finish Good (fgQty yang lama dipertahankan).
      await persistBatchExtras(db, b, list, oldExtras.get(b.id) ?? [], recordedAt);
      if (actor.vendorUserId != null) pendingExtraBatchIds.add(b.id);
    }
  }

  // Persetujuan akun utama (migration 0068, opsional per vendor): hasil cutting anggota tim yang ada size di bawah target
  // menunggu persetujuan; Finish Good roll itu terkunci sampai diputuskan. Hasil tambahan sisa kain dari anggota tim selalu menunggu.
  await applyCuttingApproval(db, actor, batchIds, sizeQtyByBatchId, sizeShiftsByBatchId, pendingExtraBatchIds);

  // recomputeAutoRejectForGroup 1x untuk groupKey ini (bukan N kali seperti kalau ini dipanggil
  // lewat loop versi single) -- fungsi ini SUDAH ada & dipakai versi single, reuse apa adanya.
  for (const [groupKey, g] of groups) {
    if (metaByGroup.get(groupKey)?.fg_confirmed_at) {
      await recomputeAutoRejectForGroup(db, groupKey, g.mrp_id, g.vendor_produksi, g.warna, g.lengan as Lengan);
    }
  }

  return results;
}

/** Tandai alert yield <99% roll ini sudah ditindaklanjuti/di-approve dari portal internal
 *  Produksi (audience "produksi" — BUKAN Procurement, beda dari material claim berat). */
export async function resolveProductionYieldAction(batchId: string, note: string): Promise<void> {
  await requireInternalRole(await requireSession(), "produksi", "update");
  const { error } = await supabaseServer().from("production_yield_resolutions").upsert({ production_batch_id: batchId, note, resolved_at: today() });
  if (error) throw new Error(error.message);
}

export async function unresolveProductionYieldAction(batchId: string): Promise<void> {
  await requireInternalRole(await requireSession(), "produksi", "delete");
  await supabaseServer().from("production_yield_resolutions").delete().eq("production_batch_id", batchId);
}

export async function updateDeliveryKoliAction(koliId: string, patch: { ekspedisi: string; noKoli: string; items: DeliveryKoliItem[] }): Promise<ActionResult<void>> {
  return toActionResultKeepAuth(() => updateDeliveryKoliImpl(koliId, patch));
}

async function updateDeliveryKoliImpl(koliId: string, patch: { ekspedisi: string; noKoli: string; items: DeliveryKoliItem[] }): Promise<void> {
  const noKoli = normalizeNoKoliOrThrow(patch.noKoli);
  const vendorId = await requireVendorSession();
  const db = supabaseServer();
  const { data: koli } = await db.from("delivery_kolis").select("delivered_at,mrp_id,vendor_produksi,ekspedisi,no_koli").eq("id", koliId).maybeSingle();
  if (!koli || koli.delivered_at) return;
  assertSameVendor(vendorId, koli.vendor_produksi, "Koli ini");
  // Isi koli SEBELUM diedit -- dipulihkan kalau pemeriksaan sesudah simpan (di bawah) menemukan bentrok antar-roll.
  const { data: prevItems } = await db.from("delivery_koli_items").select("warna,lengan,size,qty,kind,usia,source_batch_id").eq("delivery_koli_id", koliId);
  // `excludeKoliId: koliId` -- sisa roll dihitung TANPA menganggap qty koli ini sendiri (versi
  // LAMA sebelum edit) sebagai "sudah terpakai", supaya qty yang sudah ada di koli ini bisa
  // dipertahankan/diedit bebas (bukan cuma bisa berkurang).
  const items = await clampDeliveryItemsBySourceBatch(patch.items, koli.mrp_id, koli.vendor_produksi, koliId);
  await db.from("delivery_kolis").update({ ekspedisi: patch.ekspedisi, no_koli: noKoli }).eq("id", koliId);
  await db.from("delivery_koli_items").delete().eq("delivery_koli_id", koliId);
  if (items.length > 0) {
    // BUG FIX SEKALIAN (ditemukan saat menambah `source_batch_id`, migration 0024): insert ini dulu
    // TIDAK PERNAH dicek error-nya -- items LAMA sudah TERLANJUR di-delete di atas, jadi kalau
    // insert baris PENGGANTI ini gagal diam-diam (mis. migration belum di-apply), koli berakhir
    // KOSONG SAMA SEKALI (lebih parah dari createDeliveryKoliAction -- di sini bahkan data yang
    // SUDAH ada sebelum edit ikut hilang). Sekarang dicek & di-throw -- lihat catatan lebih
    // panjang di createDeliveryKoliAction.
    const { error: itemsErr } = await db
      .from("delivery_koli_items")
      .insert(items.map((it) => ({ delivery_koli_id: koliId, warna: it.warna, lengan: it.lengan, size: it.size, qty: it.qty, kind: it.kind, usia: it.usia ?? null, source_batch_id: it.sourceBatchId ?? null })));
    if (itemsErr) throw new Error(itemsErr.message);
    // Pemeriksaan sesudah simpan: dua penyimpanan koli yang berjalan hampir bersamaan bisa sama-sama lolos dari clamp di atas.
    const overbooked = await findKoliRollOverbooking(db, items);
    if (overbooked.length > 0) {
      await db.from("delivery_koli_items").delete().eq("delivery_koli_id", koliId);
      if ((prevItems ?? []).length > 0) await db.from("delivery_koli_items").insert((prevItems ?? []).map((it) => ({ ...it, delivery_koli_id: koliId })));
      await db.from("delivery_kolis").update({ ekspedisi: koli.ekspedisi, no_koli: koli.no_koli }).eq("id", koliId);
      throw new Error(koliOverbookMessage(overbooked));
    }
  }
}

/** Hapus koli yang BELUM dikirim (owner 2026-10-24: "tambahkan fitur untuk bisa hapus koli"). Qty di dalamnya otomatis tersedia lagi untuk
 *  koli berikutnya, karena sisa per warna·lengan·size selalu dihitung dari isi koli yang ada (availableFgToShip / rollRemainingBySizeForMrp /
 *  availableRejectToShip) -- tidak ada angka yang perlu dikembalikan manual. Hanya koli milik vendor sendiri dan belum delivered; koli yang
 *  sudah dikirim dibatalkan lewat koreksi Sysadmin. Alasan penolakan dikembalikan sebagai nilai (Next menyembunyikan pesan Error di production). */
export async function deleteDeliveryKoliAction(koliId: string): Promise<ActionResult<void>> {
  try {
    const actor = await requireVendorSessionWithActor();
    const db = supabaseServer();
    const { data: koli, error } = await db.from("delivery_kolis").select("id,vendor_produksi,no_koli,mrp_id,delivered_at,resi_invoiced_at").eq("id", koliId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!koli) return { ok: true, data: undefined }; // sudah terhapus (klik dobel / tim lain) -- anggap berhasil
    if (koli.vendor_produksi !== actor.vendorId) throw new Error("Forbidden: koli ini bukan milik vendor Anda.");
    if (koli.delivered_at || koli.resi_invoiced_at) throw new Error("Koli ini sudah dikirim, jadi tidak bisa dihapus dari sini.");
    const { data: items, error: itemsErr } = await db.from("delivery_koli_items").select("warna,lengan,size,qty,kind,usia,source_batch_id").eq("delivery_koli_id", koliId);
    if (itemsErr) throw new Error(itemsErr.message);
    // Tabel penunjuk koli dihapus dulu (foto ekspedisi, tautan batch lama), baru isi, baru koli.
    await db.from("delivery_koli_ekspedisi_photos").delete().eq("delivery_koli_id", koliId);
    await db.from("delivery_koli_batches").delete().eq("delivery_koli_id", koliId);
    const { error: itemDelErr } = await db.from("delivery_koli_items").delete().eq("delivery_koli_id", koliId);
    if (itemDelErr) throw new Error(itemDelErr.message);
    const { error: delErr } = await db.from("delivery_kolis").delete().eq("id", koliId);
    if (delErr) {
      // Pulihkan isi yang sudah terhapus supaya koli tidak tertinggal kosong.
      if ((items ?? []).length > 0) await db.from("delivery_koli_items").insert((items ?? []).map((it) => ({ ...it, delivery_koli_id: koliId })));
      throw new Error(`Gagal menghapus koli (isinya dikembalikan seperti semula): ${delErr.message}`);
    }
    await logVendorAction(actor, `Hapus koli ${koli.no_koli ?? koliId} (${(items ?? []).reduce((sum, it) => sum + Number(it.qty), 0)} pcs kembali tersedia)`, "delivery_kolis", koliId);
    return { ok: true, data: undefined };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function setVendorInvoiceDueDateAction(invoiceId: string, dueDate: string, mrpId?: string): Promise<void> {
  await requireInternalRole(await requireSession(), "finance", "update");
  const db = supabaseServer();
  // Invoice multi-MRP (migration 0096): tanggal bayar disimpan per MRP.
  if (mrpId) {
    const [inv] = await loadVendorInvoicesForParts(db, [invoiceId]);
    if (inv && isSplitInvoice(inv)) {
      if (!vendorInvoiceMrpIds(inv).includes(mrpId)) throw new Error(`${mrpId} tidak ada di invoice ${invoiceId}.`);
      await seedMrpPaymentRows(db, inv);
      const { error } = await db.from("vendor_invoice_mrp_payments").update({ due_date: dueDate }).eq("invoice_id", invoiceId).eq("mrp_id", mrpId);
      if (error) throw new Error(partTableError(error.message));
      return;
    }
  }
  const { error } = await db.from("vendor_invoices").update({ due_date: dueDate }).eq("id", invoiceId);
  if (error) throw new Error(error.message);
}

export async function setVendorInvoiceOngkirAction(invoiceId: string, ongkirTotal: number): Promise<void> {
  await requireInternalRole(await requireSession(), "procurement", "update");
  const { error } = await supabaseServer().from("vendor_invoices").update({ ongkir_total: Math.max(0, ongkirTotal) }).eq("id", invoiceId);
  if (error) throw new Error(error.message);
}

/** Remark sisa reject PER WARNA/LENGAN (production_group_meta.remark_sisa_reject) -- direvisi 2026-10-07 (owner: "hilang ketika remark
 *  sudah diinput, butuh tombol konfirmasi di remark suatu warna"). Remark terisi = sisa reject warna itu dianggap sudah ditangani vendor
 *  (tidak lagi dihitung badge "perlu aksi"). Kosong = konfirmasi dibatalkan. Baris meta sudah ada begitu Finish Good grup ini diselesaikan
 *  (reject baru ada sesudah itu). */
export async function setGroupRejectRemarkAction(groupKey: string, remark: string): Promise<void> {
  const vendorId = await requireVendorSession();
  const db = supabaseServer();
  const { data: meta, error: readErr } = await db.from("production_group_meta").select("group_key,vendor_produksi").eq("group_key", groupKey).eq("vendor_produksi", vendorId).maybeSingle();
  if (readErr) throw new Error(readErr.message);
  if (!meta) throw new Error("Reject warna ini belum dihitung — klik Selesai Produksi di tab Finish Good dulu.");
  if (meta.vendor_produksi !== vendorId) throw new Error("Grup ini bukan milik vendor Anda.");
  const text = remark.trim();
  const { error } = await db.from("production_group_meta").update({ remark_sisa_reject: text || null }).eq("group_key", groupKey).eq("vendor_produksi", vendorId);
  if (error) throw new Error(error.message);
}

/** Klasifikasi reject per warna·lengan (migration 0087, owner 2026-11-02): total reject = selisih target dan Finish Good (reject otomatis, SEBELUM rework);
 *  vendor membaginya jadi reject MATERIAL (cacat bahan) dan reject PRODUKSI / PROSES. Jumlah keduanya WAJIB sama dengan total reject -- dihitung ulang di
 *  server dari hasil produksi vendor ini, angka dari browser tidak dipercaya. Dikunci saat grup sudah Final Produksi. */
export async function setGroupRejectSplitAction(groupKey: string, rejectMaterial: number, rejectProses: number): Promise<ActionResult<{ total: number }>> {
  return toActionResult(() => setGroupRejectSplitImpl(groupKey, rejectMaterial, rejectProses));
}
async function setGroupRejectSplitImpl(groupKey: string, rejectMaterial: number, rejectProses: number): Promise<{ total: number }> {
  const actor = await requireVendorSessionWithActor();
  const vendorId = actor.vendorId;
  if (!Number.isInteger(rejectMaterial) || !Number.isInteger(rejectProses) || rejectMaterial < 0 || rejectProses < 0) {
    throw new Error("Reject material dan reject produksi harus bilangan bulat 0 atau lebih.");
  }
  const db = supabaseServer();
  const { data: meta, error: metaErr } = await db.from("production_group_meta").select("group_key,vendor_produksi,done_at").eq("group_key", groupKey).eq("vendor_produksi", vendorId).maybeSingle();
  if (metaErr) throw new Error(metaErr.message);
  if (!meta) throw new Error("Reject warna ini belum dihitung — klik Selesai Produksi di tab Finish Good dulu.");
  if (meta.done_at) throw new Error("Grup ini sudah Final Produksi — buka kunci Final dulu untuk mengubah klasifikasi reject.");
  // Total reject = reject otomatis (baris REJECT tanpa catatan: bukan rework / buang), sama dengan rejectGrossForGroup di derive.ts.
  const { data: results, error: resErr } = await db.from("production_results").select("id,note").eq("group_key", groupKey).eq("vendor_produksi", vendorId).eq("kind", "REJECT");
  if (resErr) throw new Error(resErr.message);
  const autoIds = (results ?? []).filter((r) => !r.note).map((r) => r.id);
  let total = 0;
  if (autoIds.length > 0) {
    const { data: sizes, error: sizeErr } = await db.from("production_result_sizes").select("qty").in("production_result_id", autoIds);
    if (sizeErr) throw new Error(sizeErr.message);
    total = (sizes ?? []).reduce((a, s) => a + (s.qty ?? 0), 0);
  }
  if (total <= 0) throw new Error("Tidak ada reject di warna ini yang perlu diklasifikasi.");
  if (rejectMaterial + rejectProses !== total) {
    throw new Error(`Reject material (${rejectMaterial}) + reject produksi (${rejectProses}) harus sama dengan total reject (${total} pcs).`);
  }
  const { error } = await db.from("production_group_meta").update({ reject_material_qty: rejectMaterial, reject_proses_qty: rejectProses }).eq("group_key", groupKey).eq("vendor_produksi", vendorId);
  if (error) throw new Error(/reject_material_qty|reject_proses_qty/.test(error.message) ? "Jalankan migration 0087 (klasifikasi reject) di Supabase dulu." : error.message);
  await logVendorAction(actor, "SET_REJECT_SPLIT", "production_group", groupKey);
  return { total };
}

export async function setRejectRemarkAction(poId: string, remark: string): Promise<void> {
  const vendorId = await requireVendorSession();
  await assertMaklonPoOwnedByVendor(supabaseServer(), poId, vendorId);
  const { error } = await supabaseServer().from("maklon_pos").update({ reject_remark: remark }).eq("id", poId);
  if (error) throw new Error(error.message);
}

/** Key format: "invoiceId|warna|lengan|rollIndex" (lihat materialClaimsList di derive.ts) --
 *  di-parse balik ke lokasi baris raw_material_invoice_rolls yang bersangkutan. */
function parseClaimKey(key: string): { invoiceId: string; warna: string; lengan: Lengan; invoiceColorId: string; rollIndex: number } | null {
  const parts = key.split("|");
  if (parts.length !== 4) return null;
  const [invoiceId, warna, lengan, rollIndexStr] = parts;
  return { invoiceId, warna, lengan: lengan as Lengan, invoiceColorId: `${invoiceId}-${warna}-${lengan}`, rollIndex: parseInt(rollIndexStr, 10) };
}

/** Cari baris material_claim_history yang masih TERBUKA (resolved_at kosong) untuk 1 roll --
 *  dipakai buat update progres (retur diminta/dikirim/diterima/selesai) ke baris arsip yang
 *  sama persis dengan progres yang ditulis ke kolom claim_retur_.../claim_resolved_... di
 *  raw_material_invoice_rolls (lihat migration 0011_material_claim_history.sql). Kalau
 *  tabelnya belum ada (migration belum di-apply) atau baris terbuka tidak ketemu, return null
 *  diam-diam -- arsip ini fitur TAMBAHAN, gagal update di sini TIDAK BOLEH menggagalkan aksi
 *  utamanya (mis. Minta Retur tetap harus jalan meski baris arsipnya entah kenapa tidak ada). */
async function findOpenClaimHistoryId(db: ReturnType<typeof supabaseServer>, invoiceId: string, warna: string, lengan: Lengan, rollIndex: number): Promise<string | null> {
  try {
    const { data } = await db
      .from("material_claim_history")
      .select("id")
      .eq("invoice_id", invoiceId)
      .eq("warna", warna)
      .eq("lengan", lengan)
      .eq("roll_index", rollIndex)
      .is("resolved_at", null)
      .order("claimed_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    return data?.id ?? null;
  } catch {
    return null;
  }
}

export async function resolveMaterialClaimAction(key: string, note: string): Promise<void> {
  await requireInternalRole(await requireSession(), "procurement", "update");
  const parsed = parseClaimKey(key);
  if (!parsed) return;
  const db = supabaseServer();
  const { error } = await db
    .from("raw_material_invoice_rolls")
    .update({ claim_resolved_note: note, claim_resolved_at: today() })
    .eq("invoice_color_id", parsed.invoiceColorId)
    .eq("roll_index", parsed.rollIndex);
  if (error) throw new Error(error.message);
  try {
    const openId = await findOpenClaimHistoryId(db, parsed.invoiceId, parsed.warna, parsed.lengan, parsed.rollIndex);
    if (openId) await db.from("material_claim_history").update({ resolved_at: today(), resolved_note: note, resolution_kind: "MANUAL" }).eq("id", openId);
  } catch {
    // arsip opsional.
  }
}

export async function unresolveMaterialClaimAction(key: string): Promise<void> {
  await requireInternalRole(await requireSession(), "procurement", "delete");
  const parsed = parseClaimKey(key);
  if (!parsed) return;
  const db = supabaseServer();
  await db.from("raw_material_invoice_rolls").update({ claim_resolved_note: null, claim_resolved_at: null }).eq("invoice_color_id", parsed.invoiceColorId).eq("roll_index", parsed.rollIndex);
  try {
    // "Buka lagi" cuma bisa dipanggil untuk klaim yang statusnya masih SELESAI -- baris arsip
    // yang relevan justru yang SUDAH resolved (bukan openId), jadi dicari langsung tanpa
    // findOpenClaimHistoryId (yang khusus baris resolved_at kosong).
    const { data } = await db
      .from("material_claim_history")
      .select("id")
      .eq("invoice_id", parsed.invoiceId)
      .eq("warna", parsed.warna)
      .eq("lengan", parsed.lengan)
      .eq("roll_index", parsed.rollIndex)
      .eq("resolution_kind", "MANUAL")
      .not("resolved_at", "is", null)
      .order("resolved_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (data?.id) await db.from("material_claim_history").update({ resolved_at: null, resolved_note: null, resolution_kind: null }).eq("id", data.id);
  } catch {
    // arsip opsional.
  }
}

/** Fetch SATU RawMaterialInvoice by id -- CUMA field yang dibaca materialClaimsList (colorEntries
 *  + rollReceipts, plus id/poId/mrpId/supplier/destinationVendor buat isi MaterialClaimRow) --
 *  bukan getFlowSnapshot() penuh (32 tabel). Field lain (addBuys/status pembayaran/dst) sengaja
 *  di-stub kosong -- 3 pemanggilnya (request/markDelivered/confirmReceived retur klaim) semua
 *  cuma butuh materialClaimsList([inv]).find((c) => c.key === key), tidak baca field lain. */
async function fetchOneInvoiceForClaims(db: SupabaseClient, invoiceId: string): Promise<RawMaterialInvoice | undefined> {
  // Pemanggilnya memakai materialClaimsList([inv]) -- pastikan toleransi aktif = nilai terbaru dari SCM.
  await loadWeightTolerancePct();
  const [invRes, colorRes] = await Promise.all([
    db.from("raw_material_invoices").select("*").eq("id", invoiceId).maybeSingle(),
    db.from("raw_material_invoice_colors").select("*, raw_material_invoice_rolls(*)").eq("invoice_id", invoiceId),
  ]);
  const inv = invRes.data;
  if (!inv) return undefined;
  const colorEntries: ColorEntry[] = [];
  const rollReceipts: Record<string, (RollReceipt | null)[]> = {};
  for (const c of colorRes.data ?? []) {
    const colorKey = `${c.warna}|${c.lengan}`;
    const rolls = (c.raw_material_invoice_rolls ?? []).sort((a: { roll_index: number }, b: { roll_index: number }) => a.roll_index - b.roll_index);
    colorEntries.push({ warna: c.warna, lengan: c.lengan, hargaPerRoll: Number(c.harga_per_roll), rolls: rolls.map((r: { gross_kg: number }) => Number(r.gross_kg)) });
    rollReceipts[colorKey] = rolls.map((r: { net_kg: number | null; received_at: string | null; code_roll: string | null; code_lot: string | null }) =>
      r.net_kg == null ? null : { netKg: Number(r.net_kg), receivedAt: r.received_at ?? "", codeRoll: r.code_roll ?? undefined, codeLot: r.code_lot ?? undefined }
    );
  }
  return {
    id: inv.id,
    poId: inv.po_id,
    mrpId: inv.mrp_id,
    vendorProduksi: inv.vendor_produksi,
    supplier: inv.supplier,
    colorEntries,
    addBuys: [],
    qtyReady: 0,
    diskon: 0,
    totalBiaya: 0,
    kodeTransaksi: "",
    noInvoiceVendor: "",
    entity: "",
    status: inv.status,
    destinationVendor: inv.destination_vendor ?? "",
    bookedAt: inv.booked_at,
    rollReceipts,
    rollArrivals: {},
    addBuyReceipts: {},
  };
}

/** Step 1 flow klaim bertahap (2026-09-11): Procurement "Terima Klaim" -- gerbang wajib sebelum
 *  "Buat PV Pengganti" bisa dipakai (lihat gate baru di createClaimReplacementInvoiceAction).
 *  Tanpa notifikasi, tanpa catatan tambahan -- murni penanda "sudah dilihat/ditindaklanjuti". */
export async function acceptMaterialClaimAction(key: string): Promise<void> {
  await requireInternalRole(await requireSession(), "procurement", "update");
  const parsed = parseClaimKey(key);
  if (!parsed) return;
  const db = supabaseServer();
  const { error } = await db
    .from("raw_material_invoice_rolls")
    .update({ claim_accepted_at: today() })
    .eq("invoice_color_id", parsed.invoiceColorId)
    .eq("roll_index", parsed.rollIndex);
  if (error) throw new Error(error.message);
  try {
    const openId = await findOpenClaimHistoryId(db, parsed.invoiceId, parsed.warna, parsed.lengan, parsed.rollIndex);
    if (openId) await db.from("material_claim_history").update({ accepted_at: today() }).eq("id", openId);
  } catch {
    // arsip opsional.
  }
}

/** @deprecated — jalur lama, tidak lagi dipicu dari UI sejak flow bertahap 2026-09-11 (Terima
 *  Klaim -> Buat PV Pengganti -> Tandai Sudah Dikirim, lihat acceptMaterialClaimAction &
 *  markClaimReplacementShippedAction). Dibiarkan hidup APA ADANYA (tidak dihapus) supaya klaim
 *  yang masih in-flight di stage RETUR_DIMINTA/RETUR_DIKIRIM/RETUR_DITERIMA dari sebelum flow ini
 *  tetap bisa diselesaikan lewat jalur lamanya -- lihat keputusan desain D1 di spec. */
export async function requestMaterialClaimReturAction(key: string, note: string): Promise<void> {
  await requireInternalRole(await requireSession(), "procurement", "create");
  const parsed = parseClaimKey(key);
  if (!parsed) return;
  const db = supabaseServer();
  await db.from("raw_material_invoice_rolls").update({ claim_retur_note: note, claim_retur_requested_at: today() }).eq("invoice_color_id", parsed.invoiceColorId).eq("roll_index", parsed.rollIndex);
  try {
    const openId = await findOpenClaimHistoryId(db, parsed.invoiceId, parsed.warna, parsed.lengan, parsed.rollIndex);
    if (openId) await db.from("material_claim_history").update({ retur_note: note, retur_requested_at: today() }).eq("id", openId);
  } catch {
    // arsip opsional.
  }
  const inv = await fetchOneInvoiceForClaims(db, parsed.invoiceId);
  const claim = inv && materialClaimsList([inv]).find((c) => c.key === key);
  if (claim) {
    await insertNotification(
      notif(
        `Retur diminta ke supplier ${claim.supplier} untuk roll #${claim.rollIndex + 1} (${claim.warna} · ${claim.lengan}, invoice ${claim.invoiceId}). Timbang ulang roll ini begitu penggantinya sampai — catatan: ${note}`,
        ["vendorMaklon"],
        claim.vendorProduksi
      )
    );
  }
}

/** "Batalkan" di Klaim Material: mereset seluruh progres klaim. Revisi 2026-12-29 (owner: "ketika dibatalkan datanya tetap ada di finance, create ulang jadi
 *  duplikat, bisa double payment"): PV pengganti klaim ini beserta catatan depositnya IKUT DIHAPUS. Termasuk PV lama yang tertinggal dari pembatalan
 *  sebelumnya, dan semua klaim lain dalam PV gabungan yang sama. Ditolak kalau PV sudah dibayar dengan uang atau sudah dikirim. */
export async function cancelMaterialClaimReturRequestAction(key: string): Promise<ActionResult<void>> {
  return toActionResult(() => cancelMaterialClaimImpl(key));
}

/** ID PV pengganti dari catatan baris kredit retur ("... -- diganti PV INV-1." / "... -- diganti PV gabungan INV-1."). */
function replacementPvIdFromNote(note: string | null | undefined): string | null {
  return /diganti PV (?:gabungan )?([A-Za-z]+-\d+)/.exec(note ?? "")?.[1] ?? null;
}

/** PV pengganti baru ditolak selama PV pengganti sebelumnya (atau kredit returnya) untuk klaim yang sama masih ada, supaya Finance tidak melihat tagihan dobel. */
async function assertNoReplacementPv(db: ReturnType<typeof supabaseServer>, keys: string[]) {
  const [{ data: pvs, error: pvErr }, { data: credits, error: crErr }, rolls] = await Promise.all([
    db.from("raw_material_invoices").select("id").in("source_claim_id", keys),
    db.from("vendor_deposits").select("note").eq("kind", "CREDIT").in("source_claim_id", keys),
    // Penunjuk di roll: satu-satunya jejak untuk klaim kedua dst. dalam PV gabungan yang dibayar di luar ERP (tanpa baris kredit).
    Promise.all(
      keys.map((key) => {
        const c = parseClaimKey(key);
        return db.from("raw_material_invoice_rolls").select("claim_replacement_invoice_id").eq("invoice_color_id", c?.invoiceColorId ?? "").eq("roll_index", c?.rollIndex ?? -1).maybeSingle();
      })
    ),
  ]);
  if (pvErr || crErr) throw new Error((pvErr ?? crErr)!.message);
  const ids = Array.from(
    new Set([
      ...(pvs ?? []).map((p) => p.id as string),
      ...(credits ?? []).map((c) => replacementPvIdFromNote(c.note) ?? "(tidak diketahui)"),
      ...(rolls.map((r) => r.data?.claim_replacement_invoice_id).filter(Boolean) as string[]),
    ])
  );
  if (ids.length > 0) {
    throw new Error(`Klaim ini masih punya PV pengganti sebelumnya (${ids.join(", ")}). Klik "Batalkan" pada klaim ini dulu supaya PV lama dan catatan depositnya terhapus, lalu buat ulang.`);
  }
}

async function cancelMaterialClaimImpl(key: string): Promise<void> {
  const actor = await requireInternalRoleWithActor("procurement", "delete");
  const parsed = parseClaimKey(key);
  if (!parsed) throw new Error("Klaim tidak valid.");
  const db = supabaseServer();
  const rp = (n: number) => `Rp ${Math.round(n).toLocaleString("id-ID")}`;

  // 1. Kumpulkan SEMUA PV pengganti klaim ini: yang tertaut di roll, plus yang tertinggal dari pembatalan lama.
  const [{ data: roll, error: rollErr }, { data: ownPvs, error: ownErr }, { data: ownCredits, error: creditErr }] = await Promise.all([
    db.from("raw_material_invoice_rolls").select("claim_replacement_invoice_id").eq("invoice_color_id", parsed.invoiceColorId).eq("roll_index", parsed.rollIndex).maybeSingle(),
    db.from("raw_material_invoices").select("id").eq("source_claim_id", key),
    db.from("vendor_deposits").select("note").eq("kind", "CREDIT").eq("source_claim_id", key),
  ]);
  if (rollErr || ownErr || creditErr) throw new Error((rollErr ?? ownErr ?? creditErr)!.message);
  const pvIds = Array.from(
    new Set(
      [roll?.claim_replacement_invoice_id, ...(ownPvs ?? []).map((p) => p.id), ...(ownCredits ?? []).map((c) => replacementPvIdFromNote(c.note))].filter(Boolean) as string[]
    )
  );

  const claimKeys = new Set([key]);
  let ledgerIds: string[] = [];
  let supplier = "";
  let pvRows: { id: string; status: string; luarErp: boolean }[] = [];

  if (pvIds.length > 0) {
    const { data: invs, error: invErr } = await db.from("raw_material_invoices").select("*").in("id", pvIds);
    if (invErr) throw new Error(invErr.message);
    pvRows = (invs ?? []).map((i) => ({ id: i.id as string, status: i.status as string, luarErp: isPaidOutsideErp({ kodeTransaksi: i.kode_transaksi }) }));
    supplier = invs?.[0]?.supplier ?? "";
    if (!supplier) {
      const { data: h } = await db.from("material_claim_history").select("supplier").eq("invoice_id", parsed.invoiceId).eq("warna", parsed.warna).limit(1);
      supplier = h?.[0]?.supplier ?? "";
    }
    const { data: ledger, error: ledgerErr } = await db.from("vendor_deposits").select("*").eq("supplier", supplier);
    if (ledgerErr) throw new Error(ledgerErr.message);
    const rows = ledger ?? [];

    // 2. Hanya PV yang belum menyentuh uang dan barang yang boleh dihapus.
    for (const inv of invs ?? []) {
      if (inv.status !== "INVOICED" && inv.status !== "PAID") throw new Error(`PV pengganti ${inv.id} sudah diproses pengiriman (status ${inv.status}), tidak bisa dibatalkan.`);
      if (inv.early_release) throw new Error(`PV pengganti ${inv.id} sudah dikirim sebelum lunas, tidak bisa dibatalkan.`);
      // PV yang dibayar di luar ERP berstatus PAID tanpa uang keluar di sistem, jadi boleh dibatalkan selama belum dikirim.
      if (isPaidOutsideErp({ kodeTransaksi: inv.kode_transaksi })) continue;
      const dariDeposit = rows.filter((e) => e.kind === "DEBIT" && e.source_invoice_id === inv.id).reduce((a, e) => a + Number(e.amount), 0);
      if (inv.bukti_bayar_at || (inv.status === "PAID" && dariDeposit < Number(inv.total_biaya) - 0.5)) {
        throw new Error(`PV pengganti ${inv.id} sudah dibayar Finance (ada uang keluar), tidak bisa dibatalkan.`);
      }
    }

    // 3. Baris deposit yang ditulis oleh PV tersebut: kredit retur, potongan PV, dan pemakaian di luar ERP.
    const milik = rows.filter((e) =>
      e.kind === "CREDIT"
        ? pvIds.includes(replacementPvIdFromNote(e.note) ?? "")
        : pvIds.includes(e.source_invoice_id ?? "") || pvIds.some((id) => String(e.note ?? "").includes(`bersama PV pengganti ${id})`))
    );
    const nilai = (list: typeof rows) => list.reduce((a, e) => a + (e.kind === "CREDIT" ? Number(e.amount) : -Number(e.amount)), 0);
    const sisa = nilai(rows) - nilai(milik);
    if (sisa < -0.5 && nilai(milik) > 0) {
      throw new Error(`Kredit retur dari PV ini sudah terpakai untuk pembayaran lain (saldo ${supplier} akan menjadi ${rp(sisa)}). Minta Finance membatalkan pemakaiannya dulu.`);
    }
    ledgerIds = milik.map((e) => e.id as string);
    for (const e of milik) if (e.kind === "CREDIT" && e.source_claim_id) claimKeys.add(e.source_claim_id);

    // Klaim lain dalam PV gabungan yang sama ikut direset.
    const { data: linked, error: linkErr } = await db.from("raw_material_invoice_rolls").select("invoice_color_id,roll_index").in("claim_replacement_invoice_id", pvIds);
    if (linkErr) throw new Error(linkErr.message);
    for (const l of linked ?? []) {
      // id warna = "{invoiceId}-{warna}-{lengan}"; invoiceId sendiri memuat tanda "-".
      const m = /^([A-Za-z]+-\d+)-(.+)-([^-]+)$/.exec(l.invoice_color_id);
      if (m) claimKeys.add(`${m[1]}|${m[2]}|${m[3]}|${l.roll_index}`);
    }

    // 4. Hapus PV (warna, roll, dan lampiran ikut terhapus lewat cascade), lalu baris depositnya. Penunjuk di roll baru direset
    //    paling akhir, jadi kalau ada langkah yang gagal, "Batalkan" bisa diklik ulang.
    for (const inv of pvRows) {
      const { data: gone, error: delErr } = await db.from("raw_material_invoices").delete().eq("id", inv.id).eq("status", inv.status).select("id");
      if (delErr) throw new Error(`Gagal menghapus PV pengganti ${inv.id}: ${delErr.message}`);
      if ((gone?.length ?? 0) === 0) throw new Error(`Status PV pengganti ${inv.id} berubah saat dibatalkan. Muat ulang halaman.`);
    }
    if (ledgerIds.length > 0) {
      const { error: depErr } = await db.from("vendor_deposits").delete().in("id", ledgerIds);
      if (depErr) throw new Error(`PV terhapus tapi catatan deposit gagal dihapus: ${depErr.message}. Klik "Batalkan" sekali lagi.`);
    }
  }

  // 5. Reset progres klaim (retur, diterima, PV pengganti) di roll dan di arsip.
  for (const claimKey of claimKeys) {
    const c = parseClaimKey(claimKey);
    if (!c) continue;
    const { error } = await db
      .from("raw_material_invoice_rolls")
      .update({ claim_retur_note: null, claim_retur_requested_at: null, claim_retur_delivered_note: null, claim_retur_delivered_at: null, claim_retur_received_at: null })
      .eq("invoice_color_id", c.invoiceColorId)
      .eq("roll_index", c.rollIndex);
    if (error) throw new Error(error.message);
    // Query terpisah: kolom ini berasal dari migration 0028.
    await db
      .from("raw_material_invoice_rolls")
      .update({ claim_accepted_at: null, claim_replacement_invoice_id: null, claim_replacement_at: null })
      .eq("invoice_color_id", c.invoiceColorId)
      .eq("roll_index", c.rollIndex);
    const openId = await findOpenClaimHistoryId(db, c.invoiceId, c.warna, c.lengan, c.rollIndex);
    if (openId) {
      await db
        .from("material_claim_history")
        .update({ retur_note: null, retur_requested_at: null, retur_delivered_note: null, retur_delivered_at: null, retur_received_at: null })
        .eq("id", openId);
      // Tanpa ini klaim tidak bisa digabung lagi (PV gabungan hanya mengunci arsip yang replacement_invoice_id-nya kosong).
      await db.from("material_claim_history").update({ accepted_at: null, replacement_invoice_id: null, resolution_kind: null }).eq("id", openId);
    }
  }

  if (pvIds.length > 0) {
    const ringkas = `PV pengganti ${pvIds.join(", ")} dibatalkan Procurement (klaim ${parsed.warna} · ${parsed.lengan}, invoice ${parsed.invoiceId}) -- PV dan catatan depositnya sudah dihapus, jangan dibayar.`;
    // PV yang dibayar di luar ERP tidak pernah sampai ke Finance, jadi Finance tidak perlu diberi tahu.
    if (pvRows.some((p) => !p.luarErp)) await insertNotification(notif(ringkas, ["finance"]));
    await logInternalAction(actor, pvRows.every((p) => p.luarErp) && pvRows.length > 0 ? `PV pengganti ${pvIds.join(", ")} (dibayar di luar ERP) dibatalkan Procurement, invoice ${parsed.invoiceId}.` : ringkas, "raw_material_invoices", pvIds[0]);
  }
}

/** Procurement menandai roll pengganti (hasil "Minta Retur") sudah dikirim ke vendor -- biasanya
 *  dipicu setelah supplier mengabari lewat WA. Tahap antara "Retur diminta" dan vendor benar2
 *  timbang ulang di Cutting, supaya progresnya kelihatan di ERP bukan cuma di chat WA. */
/** @deprecated — jalur lama, tidak lagi dipicu dari UI sejak flow bertahap 2026-09-11. Lihat
 *  komentar @deprecated di requestMaterialClaimReturAction & keputusan desain D1 di spec. */
export async function markMaterialClaimReturDeliveredAction(key: string, note?: string): Promise<void> {
  await requireInternalRole(await requireSession(), "procurement", "update");
  const parsed = parseClaimKey(key);
  if (!parsed) return;
  const db = supabaseServer();
  await db
    .from("raw_material_invoice_rolls")
    .update({ claim_retur_delivered_note: note ?? null, claim_retur_delivered_at: today() })
    .eq("invoice_color_id", parsed.invoiceColorId)
    .eq("roll_index", parsed.rollIndex);
  try {
    const openId = await findOpenClaimHistoryId(db, parsed.invoiceId, parsed.warna, parsed.lengan, parsed.rollIndex);
    if (openId) await db.from("material_claim_history").update({ retur_delivered_note: note ?? null, retur_delivered_at: today() }).eq("id", openId);
  } catch {
    // arsip opsional.
  }
  const invForNotif = await fetchOneInvoiceForClaims(db, parsed.invoiceId);
  const claim = invForNotif && materialClaimsList([invForNotif]).find((c) => c.key === key);
  if (claim) {
    await insertNotification(
      notif(
        `Roll pengganti untuk klaim retur roll #${claim.rollIndex + 1} (${claim.warna} · ${claim.lengan}, invoice ${claim.invoiceId}) sudah dikirim Procurement. Konfirmasi setelah diterima di halaman Produksi (tab Cutting).${note ? " Catatan: " + note : ""}`,
        ["vendorMaklon"],
        claim.vendorProduksi
      )
    );
  }
}

/** Vendor mengonfirmasi roll pengganti (hasil "Minta Retur") sudah diterima secara fisik --
 *  dicatat terpisah dari timbang ulang (net_kg) karena konfirmasi terima bisa duluan sebelum
 *  sempat ditimbang. Tombolnya ada di halaman Produksi > Cutting, section "Timbang roll". */
/** @deprecated — jalur lama, tidak lagi dipicu dari UI sejak flow bertahap 2026-09-11. Lihat
 *  komentar @deprecated di requestMaterialClaimReturAction & keputusan desain D1 di spec. Tombol
 *  "Tandai Diterima" di production-cutting-tab.tsx TETAP memanggil ini -- satu-satunya jalur
 *  keluar untuk klaim yang sudah terlanjur di stage RETUR_DIKIRIM dari sebelum flow ini. */
export async function confirmMaterialClaimReturReceivedAction(key: string): Promise<void> {
  const vendorId = await requireVendorSession();
  const parsed = parseClaimKey(key);
  if (!parsed) return;
  const db = supabaseServer();
  await assertInvoiceOwnedByVendor(db, parsed.invoiceId, vendorId);
  await db.from("raw_material_invoice_rolls").update({ claim_retur_received_at: today() }).eq("invoice_color_id", parsed.invoiceColorId).eq("roll_index", parsed.rollIndex);
  try {
    const openId = await findOpenClaimHistoryId(db, parsed.invoiceId, parsed.warna, parsed.lengan, parsed.rollIndex);
    if (openId) await db.from("material_claim_history").update({ retur_received_at: today() }).eq("id", openId);
  } catch {
    // arsip opsional.
  }
  const invForNotif = await fetchOneInvoiceForClaims(db, parsed.invoiceId);
  const claim = invForNotif && materialClaimsList([invForNotif]).find((c) => c.key === key);
  if (claim) {
    await insertNotification(
      notif(
        `Vendor konfirmasi roll pengganti untuk klaim retur roll #${claim.rollIndex + 1} (${claim.warna} · ${claim.lengan}, invoice ${claim.invoiceId}) sudah diterima -- tinggal ditimbang ulang.`,
        ["procurement"]
      )
    );
  }
  void vendorId;
}

/** Revisi 2026-09-06: selesaikan klaim selisih berat lewat "retur + pesan ulang" -- BEDA dari
 *  resolveMaterialClaimAction (manual, tanpa retur) & AUTO_REWEIGH (timbang ulang sesuai
 *  toleransi): di sini procurement benar-benar memesan ulang bahan yang diretur dengan RATE &
 *  BERAT TERKINI (bisa beda dari PV lama), membuat invoice baru (PV pengganti) yang dibayar PENUH
 *  lewat alur Payment normal seperti invoice lain manapun (lihat payment-panel.tsx) -- bukan
 *  otomatis dipotong di sini.
 *
 *  Nilai retur (rate LAMA x berat LAMA yang sudah dibayar Finance untuk roll yang diretur) SELALU
 *  dicatat penuh sebagai 1 baris CREDIT ke ledger vendor_deposits milik supplier itu -- TIDAK
 *  dikurangi/dinetkan otomatis terhadap PV pengganti ini, baik PV pengganti ini lebih mahal ATAUPUN
 *  lebih murah dari nilai retur. Kredit ini FUNGIBLE (lihat migration
 *  0018_claim_reorder_vendor_deposit.sql & VendorDepositEntry di types.ts): baru benar-benar
 *  "dipakai" (jadi baris DEBIT) kapan pun & untuk invoice APA PUN ke supplier itu, begitu Finance
 *  memilihnya secara manual saat membayar (lihat applyVendorDepositAction di bawah). Ini keputusan
 *  eksplisit dari diskusi konsep dengan owner (saldo deposit wajib dipilih manual, tidak pernah
 *  otomatis), bukan penyederhanaan teknis.
 *
 *  Revisi kedua (2026-09-06): TIDAK ADA LAGI precondition "Minta Retur" dulu -- awalnya diwajibkan,
 *  tapi owner minta disederhanakan supaya "Buat PV Pengganti" langsung bisa diklik dari klaim mana
 *  pun yang masih aktif (belum resolved), tanpa perlu melalui tahap retur fisik manapun dulu.
 *  Tracking retur fisik (Minta Retur/Tandai Dikirim/dst, lihat requestMaterialClaimReturAction dkk)
 *  tetap ada sebagai jalur TERPISAH & OPSIONAL untuk klaim yang memang perlu dilacak logistiknya --
 *  tidak lagi jadi syarat untuk penyelesaian finansial di sini.
 *
 *  Revisi 2026-12-29 (owner: "procurement bisa input nilai deposit yang terpakai, pilih lewat finance atau tidak"): nilai deposit yang
 *  dipakai dan alurnya kini diisi Procurement di popup (lihat ClaimDepositAlur di derive.ts), tidak lagi selalu diterapkan otomatis. */
export async function createClaimReplacementInvoiceAction(
  key: string,
  rateBaru: number,
  beratBaruKg: number,
  buktiInvoiceDataUrl?: string,
  buktiInvoiceFileName?: string,
  deposit?: ClaimDepositInput
): Promise<ActionResult<string>> {
  return toActionResult(() => createClaimReplacementInvoiceImpl(key, rateBaru, beratBaruKg, buktiInvoiceDataUrl, buktiInvoiceFileName, deposit));
}

/** Periksa isian deposit terhadap saldo supplier di database -- dipanggil SEBELUM baris apa pun ditulis. */
async function planClaimDeposit(db: ReturnType<typeof supabaseServer>, supplier: string, deposit: ClaimDepositInput | undefined, kredit: number, nilaiBaru: number) {
  const alur = deposit?.alur ?? "LUNAS";
  if (!["FINANCE", "LUNAS"].includes(alur)) throw new Error("Alur pemakaian deposit tidak dikenal.");
  const amount = deposit?.amount;
  if (amount !== undefined && !(amount >= 0)) throw new Error("Nilai deposit yang dipakai tidak valid.");
  const { data: ledgerRows, error } = await db.from("vendor_deposits").select("kind,amount").eq("supplier", supplier);
  if (error) throw new Error(error.message);
  const saldo = (ledgerRows ?? []).reduce((a, r) => a + (r.kind === "CREDIT" ? Number(r.amount) : -Number(r.amount)), 0);
  const plan = claimDepositPlan(alur, amount, saldo, kredit, nilaiBaru);
  // Toleransi Rp 0,5 untuk pembulatan; lebih dari itu berarti saldo sudah berubah sejak popup dibuka.
  if (amount !== undefined && amount > plan.maks + 0.5) {
    throw new Error(`Deposit yang dipakai melebihi batas Rp ${Math.round(plan.maks).toLocaleString("id-ID")} (saldo ${supplier} mungkin sudah berubah). Muat ulang halaman.`);
  }
  return plan;
}

async function createClaimReplacementInvoiceImpl(
  key: string,
  rateBaru: number,
  beratBaruKg: number,
  buktiInvoiceDataUrl?: string,
  buktiInvoiceFileName?: string,
  deposit?: ClaimDepositInput
): Promise<string> {
  const actor = await requireInternalRoleWithActor("procurement", "create");
  const parsed = parseClaimKey(key);
  if (!parsed) throw new Error("Klaim tidak valid.");
  if (!(rateBaru > 0) || !(beratBaruKg > 0)) throw new Error("Rate & berat roll pengganti harus lebih dari 0.");
  // Item revisi 2026-09-17 (owner): PV pengganti TETAP invoice sungguhan -- lampiran wajib sama
  // seperti bookInvoiceAction, dulu opsional di sini (`?? null`) & di UI (claim-replacement-modal.tsx
  // canSubmit tidak mengecek field ini sama sekali).
  if (!buktiInvoiceDataUrl) throw new Error("Bukti PV pengganti (PDF) wajib diupload.");
  const db = supabaseServer();

  // A7 (flow bertahap 2026-09-11): step 1 ("Terima Klaim", lihat acceptMaterialClaimAction) wajib
  // dulu sebelum PV pengganti bisa dibuat -- ditegakkan di server, bukan sekadar sembunyikan
  // tombol di UI (pola sama seperti gate klaim aktif di receiveRawMaterialRollAction:1160-1164).
  // Kalau kolom `claim_accepted_at` belum ada sama sekali (migration 0028 belum di-apply user),
  // query di bawah akan gagal & `rollRow` jadi null/undefined -- jatuh ke pesan error yang sama,
  // bukan crash React minified.
  // Klaim LEGACY (dibuat sebelum flow bertahap ini ada, sudah di salah satu stage retur fisik
  // RETUR_DIMINTA/RETUR_DIKIRIM/RETUR_DITERIMA) tidak pernah punya cara mengisi `claim_accepted_at`
  // dari UI -- tombol "Terima Klaim" cuma ada untuk klaim yang masih di stage BELUM. Anggap klaim
  // yang sudah sampai retur diminta (`claim_retur_requested_at` terisi) implicitly "sudah diterima
  // Procurement", karena Procurement pasti sudah melihat lampirannya sebelum meminta retur.
  const { data: rollRow } = await db
    .from("raw_material_invoice_rolls")
    .select("claim_accepted_at, claim_retur_requested_at")
    .eq("invoice_color_id", parsed.invoiceColorId)
    .eq("roll_index", parsed.rollIndex)
    .maybeSingle();
  if (!rollRow?.claim_accepted_at && !rollRow?.claim_retur_requested_at) {
    throw new Error("Klaim ini belum diterima Procurement — klik 'Terima Klaim' dulu.");
  }

  await assertClaimSourcePaid(db, parsed.invoiceId);
  await assertNoReplacementPv(db, [key]);
  const openId = await findOpenClaimHistoryId(db, parsed.invoiceId, parsed.warna, parsed.lengan, parsed.rollIndex);
  if (!openId) throw new Error("Klaim ini tidak ditemukan di arsip atau sudah selesai -- tidak bisa dibuat PV pengganti.");
  const { data: claimRow, error: claimErr } = await db.from("material_claim_history").select("*").eq("id", openId).single();
  if (claimErr || !claimRow) throw new Error("Gagal membaca arsip klaim.");

  // Rate invoice ASLI diambil dari DB (bukan dari input user) -- nilai kredit HARUS berdasarkan
  // yang benar-benar sudah dibayar di invoice lama, bukan angka yang bisa diketik ulang dari
  // client. `entity` juga ikut invoice asal supaya PV pengganti konsisten entitasnya.
  const [{ data: origInv }, { data: origColor }] = await Promise.all([
    db.from("raw_material_invoices").select("entity").eq("id", parsed.invoiceId).single(),
    db.from("raw_material_invoice_colors").select("harga_per_roll").eq("id", parsed.invoiceColorId).single(),
  ]);
  if (!origInv || !origColor) throw new Error("Invoice asal klaim tidak ditemukan.");
  const rateLama = Number(origColor.harga_per_roll);
  const beratLamaKg = Number(claimRow.gross_kg);
  const kredit = rateLama * beratLamaKg;
  const nilaiBaru = rateBaru * beratBaruKg;
  // Dibayar di luar ERP: tidak ada transaksi di sini (tanpa Finance, tanpa kredit/pemakaian deposit).
  const pakai = deposit?.alur === "LUAR_ERP" ? null : await planClaimDeposit(db, claimRow.supplier, deposit, kredit, nilaiBaru);

  // PV pengganti = invoice biasa (1 warna/lengan, 1 roll) -- REUSE bentuk row bookInvoiceAction
  // tapi TANPA menyentuh material_pos.invoiced_rolls/rollCount atau aduan_pola_rows.rib_allocated_roll
  // PO asal (ini bukan kuantitas kontrak baru, cuma re-sourcing roll yang sudah diretur -- kalau
  // ikut menambah invoicedRolls/alokasi, kebutuhan MRP akan kehitung dobel).
  const invoiceId = await nextReadableId("INV");
  const colorId = `${invoiceId}-${claimRow.warna}-${claimRow.lengan}`;
  const { error: insErr } = await db.from("raw_material_invoices").insert({
    id: invoiceId,
    po_id: claimRow.po_id,
    mrp_id: claimRow.mrp_id,
    vendor_produksi: claimRow.vendor_produksi,
    supplier: claimRow.supplier,
    qty_ready: 1,
    diskon: 0,
    total_biaya: nilaiBaru,
    kode_transaksi: `${pakai ? "" : LUAR_ERP_PREFIX}KLAIM-${openId}`,
    no_invoice_vendor: "",
    entity: origInv.entity,
    status: pakai ? "INVOICED" : "PAID",
    destination_vendor: claimRow.vendor_produksi,
    booked_at: today(),
    source_claim_id: key,
    bukti_pv_file_name: buktiInvoiceDataUrl ? (buktiInvoiceFileName ?? "bukti-pv.pdf") : (buktiInvoiceFileName ?? null),
  });
  if (insErr) throw new Error(`Gagal membuat PV pengganti: ${insErr.message}`);
  await saveInvoicePvFile(db, invoiceId, buktiInvoiceDataUrl, buktiInvoiceFileName ?? "bukti-pv.pdf");
  await db.from("raw_material_invoice_colors").insert({ id: colorId, invoice_id: invoiceId, warna: claimRow.warna, lengan: claimRow.lengan, harga_per_roll: rateBaru });
  await db.from("raw_material_invoice_rolls").insert({ invoice_color_id: colorId, roll_index: 0, gross_kg: beratBaruKg });

  if (pakai) {
    const depositId = await nextReadableId("VDP");
    const { error: depErr } = await db.from("vendor_deposits").insert({
      id: depositId,
      supplier: claimRow.supplier,
      kind: "CREDIT",
      amount: kredit,
      source_claim_id: key,
      note: `Kredit retur roll #${claimRow.roll_index + 1} (${claimRow.warna} · ${claimRow.lengan}, invoice ${parsed.invoiceId}) -- diganti PV ${invoiceId}.`,
    });
    if (depErr) throw new Error(`PV pengganti terbuat tapi gagal mencatat kredit deposit: ${depErr.message}`);

    // Pemakaian deposit (owner 2026-09-07, direvisi 2026-12-29): potongan PV dicatat sebagai DEBIT ber-`source_invoice_id` SAAT INI JUGA, jadi
    // Payment otomatis hanya menagih sisanya (outstandingAmountForInvoice). total_biaya SENGAJA tetap nilaiBaru penuh (nilai PV asli untuk
    // Material Tracking, riwayat, dan HPP). Besarnya dan alurnya diisi Procurement; pemakaian di luar ERP dicatat tanpa `source_invoice_id`.
    await writeClaimDepositDebit(db, claimRow.supplier, invoiceId, pakai, actor.actorName);
    if (pakai.lunas) {
      await db.from("raw_material_invoices").update({ status: "PAID", paid_at: today() }).eq("id", invoiceId);
      // Side-effect yang sama seperti setInvoicesPaidAction -- tandai first_payment_at MRP ini kalau
      // ini pembayaran pertamanya, supaya logic lain yang bergantung pada field itu tidak salah
      // asumsi cuma karena pelunasannya lewat jalur ini.
      const { data: mrpRow } = await db.from("mrp").select("first_payment_at").eq("id", claimRow.mrp_id).single();
      if (mrpRow && !mrpRow.first_payment_at) await db.from("mrp").update({ first_payment_at: today() }).eq("id", claimRow.mrp_id);
    }
  }

  // A7 (flow bertahap 2026-09-11): `resolved_at` arsip TIDAK ditulis di sini lagi -- klaim baru
  // benar-benar SELESAI (arsip tertutup) di step 3 ("Tandai Sudah Dikirim", lihat
  // markClaimReplacementShippedAction), bukan begitu PV pengganti dibuat.
  await db.from("material_claim_history").update({ resolution_kind: "RETUR_REORDER", replacement_invoice_id: invoiceId }).eq("id", openId);

  // Item 3 (feedback batch 2026-09-07), direvisi A7 (flow bertahap 2026-09-11): dulu langsung
  // menulis `claim_resolved_at` di sini (roll LAMA langsung dianggap SELESAI begitu PV pengganti
  // dibuat) -- itu penyebab akar keluhan user (PV pengganti auto-LUNAS tapi tidak pernah di-set
  // DELIVERY, roll pengganti tidak pernah sampai ke Good Receive vendor). Sekarang cuma menulis
  // `claim_replacement_invoice_id`/`claim_replacement_at` -- stage klaim ini jadi PV_DIBUAT (bukan
  // SELESAI), roll LAMA TETAP muncul di "Timbang roll" Cutting sampai step 3 (lihat C3 di spec)
  // menutupnya bersamaan dengan set invoice ke DELIVERY, supaya tidak pernah ada duplikat 2 roll.
  await db
    .from("raw_material_invoice_rolls")
    .update({ claim_replacement_invoice_id: invoiceId, claim_replacement_at: today() })
    .eq("invoice_color_id", parsed.invoiceColorId)
    .eq("roll_index", parsed.rollIndex);

  if (pakai) {
    await insertNotification(
      notif(
        `Klaim retur roll #${claimRow.roll_index + 1} (${claimRow.warna} · ${claimRow.lengan}, invoice ${parsed.invoiceId}) diselesaikan lewat pesan ulang -- ${claimDepositSummary(invoiceId, claimRow.supplier, nilaiBaru, pakai)}`,
        ["finance"]
      )
    );
  }
  await logInternalAction(actor, `Buat PV pengganti ${invoiceId}: ${claimDepositSummary(invoiceId, claimRow.supplier, nilaiBaru, pakai)}`, "raw_material_invoices", invoiceId);

  return invoiceId;
}

/** Baris DEBIT pemakaian deposit untuk satu PV pengganti. Catatan sengaja tidak memuat kata "downpayment" (lihat downpaymentForInvoice). */
async function writeClaimDepositDebit(
  db: ReturnType<typeof supabaseServer>,
  supplier: string,
  invoiceId: string,
  pakai: { dipakai: number },
  actorName: string
): Promise<void> {
  if (!(pakai.dipakai > 0)) return;
  const { error } = await db.from("vendor_deposits").insert({
    id: await nextReadableId("VDP"),
    supplier,
    kind: "DEBIT",
    amount: pakai.dipakai,
    source_invoice_id: invoiceId,
    note: `Dipotong dari saldo deposit ke PV pengganti ${invoiceId} (diisi ${actorName}).`,
  });
  if (error) throw new Error(`PV pengganti & kredit terbuat tapi gagal mencatat pemakaian deposit: ${error.message}`);
}

/** Kalimat ringkas hasil PV pengganti untuk notifikasi Finance dan log. */
function claimDepositSummary(
  invoiceId: string,
  supplier: string,
  nilaiBaru: number,
  pakai: { lunas: boolean; dipakai: number; sisaPv: number; sisaSaldo: number } | null
): string {
  const rp = (n: number) => `Rp ${Math.round(n).toLocaleString("id-ID")}`;
  if (!pakai) return `PV pengganti ${invoiceId} (${rp(nilaiBaru)}) dibayar di luar ERP: tidak masuk Finance dan deposit tidak berubah.`;
  const hasil = pakai.lunas
    ? `LUNAS dari deposit ${rp(pakai.dipakai)} (tidak perlu dibayar)`
    : `dipotong deposit ${rp(pakai.dipakai)}, ${pakai.sisaPv <= 0.5 ? "sisa Rp 0, tinggal dikonfirmasi Finance di Payment" : `sisa ${rp(pakai.sisaPv)} dibayar di Payment`}`;
  return `PV pengganti ${invoiceId} (${rp(nilaiBaru)}) ${hasil}. Sisa saldo deposit ${supplier} ${rp(pakai.sisaSaldo)}.`;
}

/** Versi GABUNGAN dari createClaimReplacementInvoiceAction di atas (2026-09-14, fitur "PV Pengganti
 *  gabungan") -- PARALEL, bukan pengganti: fungsi lama TIDAK disentuh sama sekali, dipertahankan
 *  untuk klik satu-satu per roll seperti sekarang. Fungsi ini dipakai kalau Procurement mencentang
 *  >=2 klaim roll SEKALIGUS dari 1 invoice asal yang sama, supaya cuma perlu 1 PV pengganti (1
 *  upload bukti, 1 kali dibayar Finance) alih-alih N PV terpisah.
 *
 *  Beda kunci dari versi single:
 *  - Rate (Rp/kg) PER WARNA (bukan per roll) -- `ratesByWarnaLengan` key-nya `"${warna}|${lengan}"`,
 *    dipakai bersama oleh semua roll dengan warna/lengan yang sama dalam bundle ini. Berat (kg)
 *    TETAP per roll individual (`beratByKey`, key-nya claim key) -- fisik, tidak bisa digabung.
 *  - Kredit lama & debit (penerapan otomatis) dihitung dari TOTAL gabungan semua roll di bundle,
 *    BUKAN per-roll independen (lihat 1.7 di bawah) -- ini konsekuensi alami dari "1 invoice
 *    pengganti gabungan, 1 kali bayar" (roll yang nilai barunya di atas kredit ROLL ITU SENDIRI
 *    bisa "ketutup" oleh roll lain dalam bundle yang kreditnya lebih dari cukup).
 *  - `raw_material_invoice_rolls.claim_replacement_invoice_id` tetap diisi PER ROLL ASAL (bukan
 *    field baru) -- cuma nilainya SAMA (invoice gabungan) untuk semua roll yang ikut bundle ini,
 *    jadi markClaimReplacementShippedAction (step 3, per klaim) otomatis tetap benar tanpa
 *    perubahan apa pun (lihat komentar di fungsi itu). */
export async function createClaimReplacementInvoiceBundleAction(
  keys: string[],
  ratesByWarnaLengan: Record<string, number>,
  beratByKey: Record<string, number>,
  buktiInvoiceDataUrl?: string,
  buktiInvoiceFileName?: string,
  deposit?: ClaimDepositInput
): Promise<ActionResult<string>> {
  return toActionResult(() => createClaimReplacementInvoiceBundleImpl(keys, ratesByWarnaLengan, beratByKey, buktiInvoiceDataUrl, buktiInvoiceFileName, deposit));
}

async function createClaimReplacementInvoiceBundleImpl(
  keys: string[],
  ratesByWarnaLengan: Record<string, number>,
  beratByKey: Record<string, number>,
  buktiInvoiceDataUrl?: string,
  buktiInvoiceFileName?: string,
  deposit?: ClaimDepositInput
): Promise<string> {
  const actor = await requireInternalRoleWithActor("procurement", "create");

  // 1.1 Validasi awal -- server tidak pernah percaya input client apa pun, termasuk validasi yang
  // sudah dilakukan UI (checkbox disable dkk, lihat material-claims/page.tsx).
  if (keys.length < 2) {
    throw new Error("Pilih minimal 2 klaim untuk PV gabungan -- kalau cuma 1, pakai tombol 'Buat PV Pengganti' biasa.");
  }
  // Item revisi 2026-09-17 (owner): sama seperti createClaimReplacementInvoiceAction (versi
  // single) -- lampiran wajib, tidak lagi opsional.
  if (!buktiInvoiceDataUrl) throw new Error("Bukti PV pengganti (PDF) wajib diupload.");
  const parsedList = keys.map((key) => ({ key, parsed: parseClaimKey(key) }));
  for (const { key, parsed } of parsedList) {
    if (!parsed) throw new Error(`Klaim tidak valid: ${key}`);
  }
  const parsedEntries = parsedList as { key: string; parsed: NonNullable<ReturnType<typeof parseClaimKey>> }[];
  const invoiceId = parsedEntries[0].parsed.invoiceId;
  for (const { parsed } of parsedEntries) {
    if (parsed.invoiceId !== invoiceId) throw new Error("Semua klaim yang digabung harus dari invoice asal yang sama.");
  }

  const db = supabaseServer();
  await assertClaimSourcePaid(db, invoiceId);
  await assertNoReplacementPv(db, keys);

  // Per key: gate "sudah diterima Procurement" (sama persis gate versi single) + cari openId arsip
  // + validasi rate/berat > 0 dari client.
  const rollRows = await Promise.all(
    parsedEntries.map(({ parsed }) =>
      db
        .from("raw_material_invoice_rolls")
        .select("claim_accepted_at, claim_retur_requested_at")
        .eq("invoice_color_id", parsed.invoiceColorId)
        .eq("roll_index", parsed.rollIndex)
        .maybeSingle()
    )
  );
  parsedEntries.forEach(({ parsed }, i) => {
    const rollRow = rollRows[i].data;
    if (!rollRow?.claim_accepted_at && !rollRow?.claim_retur_requested_at) {
      throw new Error(`Klaim ${parsed.warna} · ${parsed.lengan} roll #${parsed.rollIndex + 1} belum diterima Procurement -- klik 'Terima Klaim' dulu.`);
    }
  });

  const openIds = await Promise.all(
    parsedEntries.map(({ parsed }) => findOpenClaimHistoryId(db, parsed.invoiceId, parsed.warna, parsed.lengan, parsed.rollIndex))
  );
  parsedEntries.forEach(({ parsed }, i) => {
    if (!openIds[i]) throw new Error(`Klaim ${parsed.warna} · ${parsed.lengan} roll #${parsed.rollIndex + 1} tidak ditemukan di arsip atau sudah selesai.`);
  });

  parsedEntries.forEach(({ key, parsed }) => {
    const rate = ratesByWarnaLengan[`${parsed.warna}|${parsed.lengan}`];
    if (!(rate > 0)) throw new Error(`Rate pengganti untuk warna ${parsed.warna} · ${parsed.lengan} harus lebih dari 0.`);
    if (!(beratByKey[key] > 0)) throw new Error(`Berat roll pengganti untuk ${parsed.warna} · ${parsed.lengan} roll #${parsed.rollIndex + 1} harus lebih dari 0.`);
  });

  // 1.2 Data yang dibagi bersama (sama untuk semua key karena 1 invoice asal yang sama).
  const { data: origInv } = await db.from("raw_material_invoices").select("entity").eq("id", invoiceId).single();
  if (!origInv) throw new Error("Invoice asal klaim tidak ditemukan.");

  // 1.3 Per key: rate lama (dari raw_material_invoice_colors, BUKAN dari input user) + arsip klaim
  // lengkap (gross_kg dkk) -- query read-only, aman diparalelkan (pola sama seperti di atas).
  const [origColors, claimRowsRes] = await Promise.all([
    Promise.all(parsedEntries.map(({ parsed }) => db.from("raw_material_invoice_colors").select("harga_per_roll").eq("id", parsed.invoiceColorId).single())),
    Promise.all(openIds.map((openId) => db.from("material_claim_history").select("*").eq("id", openId as string).single())),
  ]);
  claimRowsRes.forEach(({ data, error }, i) => {
    if (error || !data) throw new Error(`Gagal membaca arsip klaim untuk ${parsedEntries[i].parsed.warna} · ${parsedEntries[i].parsed.lengan}.`);
  });
  origColors.forEach(({ data, error }, i) => {
    if (error || !data) throw new Error(`Data rate lama tidak ditemukan untuk ${parsedEntries[i].parsed.warna} · ${parsedEntries[i].parsed.lengan}.`);
  });

  // claimRow untyped (any) -- sama seperti versi single (baris ~2021, .select("*").single() tanpa
  // generic type dari Supabase client di sini).
  type PerKeyCalc = { key: string; parsed: NonNullable<ReturnType<typeof parseClaimKey>>; openId: string; claimRow: any; rateLama: number; kredit: number; nilaiBaru: number };
  const perKey: PerKeyCalc[] = parsedEntries.map(({ key, parsed }, i) => {
    const claimRow = claimRowsRes[i].data;
    const rateLama = Number(origColors[i].data!.harga_per_roll);
    const kredit = rateLama * Number(claimRow.gross_kg);
    const nilaiBaru = ratesByWarnaLengan[`${parsed.warna}|${parsed.lengan}`] * beratByKey[key];
    return { key, parsed, openId: openIds[i] as string, claimRow, rateLama, kredit, nilaiBaru };
  });

  const totalKredit = perKey.reduce((sum, p) => sum + p.kredit, 0);
  const totalNilaiBaru = perKey.reduce((sum, p) => sum + p.nilaiBaru, 0);
  // Diperiksa SEBELUM klaim dikunci, supaya isian deposit yang ditolak tidak membuat klaim tersangkut.
  const pakai = deposit?.alur === "LUAR_ERP" ? null : await planClaimDeposit(db, perKey[0].claimRow.supplier, deposit, totalKredit, totalNilaiBaru);

  // 1.3b FIX (review 2026-09-14, "double-credit lewat race condition"): sebelum ini, arsip klaim
  // (material_claim_history.replacement_invoice_id) baru ditutup PALING TERAKHIR (setelah invoice +
  // SEMUA kredit + debit selesai ditulis) -- jendela antara findOpenClaimHistoryId() di atas (baca)
  // sampai penutupan itu (tulis) bisa diisi PULUHAN round-trip sequential untuk bundle besar, jauh
  // lebih lebar dari versi single. Kalau user klik 2x / submit dari 2 tab dengan overlap klaim yang
  // sama dalam jendela itu, KEDUANYA lolos gate baca (openId masih "terbuka" buat keduanya) ->
  // kredit vendor_deposits DOBEL untuk roll yang sama, gagal senyap tanpa error apa pun.
  // Sekarang klaim DIKUNCI DI SINI, SEBELUM satu pun baris invoice/kredit/debit ditulis -- 1 UPDATE
  // ber-syarat (WHERE id IN (...) AND resolved_at IS NULL AND replacement_invoice_id IS NULL),
  // dieksekusi Postgres sebagai SATU statement atomik (bukan loop per-baris) -- kalau baris yang
  // ke-UPDATE lebih sedikit dari openIds.length, berarti ADA klaim yang sudah "direbut" panggilan
  // lain (curiga submit ganda) -- langsung throw & batalkan SEBELUM uang bergerak sama sekali.
  // Trade-off yang disadari: kalau proses SETELAH ini gagal di tengah (mis. insert kredit roll ke-3
  // dari 5 gagal), klaim yang sudah terkunci TIDAK BISA di-retry lewat tombol manapun di UI (bukan
  // "terbuka" lagi) -- perlu campur tangan manual (lihat replacement_invoice_id di material_claim_
  // history untuk cari invoice pengganti yang "setengah jadi" itu). Ini SENGAJA dipilih di atas
  // kredit dobel senyap -- state macet itu TERLIHAT (klaim nyangkut di stage PV_DIBUAT dengan
  // invoice yang jelas timpang), kredit dobel senyap TIDAK TERLIHAT sampai direkonsiliasi manual.
  const newInvoiceId = await nextReadableId("INV");
  const { data: lockedRows, error: lockErr } = await db
    .from("material_claim_history")
    .update({ resolution_kind: "RETUR_REORDER", replacement_invoice_id: newInvoiceId })
    .in(
      "id",
      perKey.map((p) => p.openId)
    )
    .is("resolved_at", null)
    .is("replacement_invoice_id", null)
    .select("id");
  if (lockErr) throw new Error(`Gagal mengunci klaim untuk PV gabungan: ${lockErr.message}`);
  if ((lockedRows?.length ?? 0) !== perKey.length) {
    throw new Error("Sebagian klaim ini sudah diproses lewat PV Pengganti lain (kemungkinan submit ganda) -- muat ulang halaman & cek status klaimnya sebelum coba lagi.");
  }

  // 1.4 SATU invoice pengganti baru menaungi semua roll di bundle ini.
  const claimRowFirst = perKey[0].claimRow;
  const { error: insErr } = await db.from("raw_material_invoices").insert({
    id: newInvoiceId,
    po_id: claimRowFirst.po_id,
    mrp_id: claimRowFirst.mrp_id,
    vendor_produksi: claimRowFirst.vendor_produksi,
    supplier: claimRowFirst.supplier,
    qty_ready: keys.length, // konvensi qty_ready = total roll count (sama seperti bookInvoiceAction)
    diskon: 0,
    total_biaya: totalNilaiBaru,
    // Beda dari versi single (kode_transaksi = "KLAIM-" + openId TUNGGAL) -- di sini banyak openId,
    // jangan paksa satu kolom kode_transaksi memuat semuanya. Sumber kebenaran keterkaitan tiap
    // roll asal tetap di raw_material_invoice_rolls.claim_replacement_invoice_id (langkah 1.9).
    kode_transaksi: `${pakai ? "" : LUAR_ERP_PREFIX}KLAIM-BUNDLE-${newInvoiceId}`,
    no_invoice_vendor: "",
    entity: origInv.entity,
    status: pakai ? "INVOICED" : "PAID",
    destination_vendor: claimRowFirst.vendor_produksi,
    booked_at: today(),
    source_claim_id: keys[0], // 1 sumber utama disimpan (pola lama) -- semua key tetap tertaut lewat langkah 1.9.
    bukti_pv_file_name: buktiInvoiceDataUrl ? (buktiInvoiceFileName ?? "bukti-pv.pdf") : (buktiInvoiceFileName ?? null),
  });
  if (insErr) throw new Error(`Gagal membuat PV pengganti gabungan: ${insErr.message}`);
  await saveInvoicePvFile(db, newInvoiceId, buktiInvoiceDataUrl, buktiInvoiceFileName ?? "bukti-pv.pdf");

  // 1.5 Per DISTINCT (warna,lengan): 1 raw_material_invoice_colors row (rate PER WARNA) + roll_index
  // BARU mulai dari 0 per grup warna (ikuti pola bookInvoiceAction, BUKAN rollIndex roll asal).
  const groupsMap = new Map<string, PerKeyCalc[]>();
  for (const p of perKey) {
    const groupKey = `${p.parsed.warna}|${p.parsed.lengan}`;
    const list = groupsMap.get(groupKey) ?? [];
    list.push(p);
    groupsMap.set(groupKey, list);
  }
  for (const [groupKey, items] of groupsMap) {
    const [warna, lengan] = groupKey.split("|");
    const colorId = `${newInvoiceId}-${warna}-${lengan}`;
    const { error: colorErr } = await db
      .from("raw_material_invoice_colors")
      .insert({ id: colorId, invoice_id: newInvoiceId, warna, lengan, harga_per_roll: ratesByWarnaLengan[groupKey] });
    if (colorErr) throw new Error(`PV pengganti terbuat tapi gagal mencatat warna ${warna} · ${lengan}: ${colorErr.message}`);
    const rollsPayload = items.map((p, idx) => ({ invoice_color_id: colorId, roll_index: idx, gross_kg: beratByKey[p.key] }));
    const { error: rollErr } = await db.from("raw_material_invoice_rolls").insert(rollsPayload);
    if (rollErr) throw new Error(`PV pengganti terbuat tapi gagal mencatat roll ${warna} · ${lengan}: ${rollErr.message}`);
  }

  if (pakai) {
    // 1.6 Kredit lama TETAP dicatat 1 baris PER ROLL ASLI (bukan digabung) supaya jejak audit di
    // Saldo Deposit Vendor tetap bisa ditelusuri ke roll spesifik mana pun -- sama pola seperti versi
    // single, cuma untuk semua roll dalam bundle. FIX (review 2026-09-14): dulu di-loop 1 insert per
    // roll (N round-trip berurutan, N titik gagal) -- sekarang ID-nya digenerate dulu (nextReadableId
    // tetap harus dipanggil berurutan, itu sequence server), TAPI baris kreditnya di-insert SEKALIGUS
    // lewat 1 panggilan `.insert([...])` (Postgres eksekusi sebagai 1 statement) -- mengecilkan jumlah
    // titik potensial gagal-di-tengah dari N jadi 1, tanpa mengubah jejak audit "1 baris per roll".
    const depositIds = await Promise.all(perKey.map(() => nextReadableId("VDP")));
    const { error: depErr } = await db.from("vendor_deposits").insert(
      perKey.map((p, i) => ({
        id: depositIds[i],
        supplier: p.claimRow.supplier,
        kind: "CREDIT" as const,
        amount: p.kredit,
        source_claim_id: p.key,
        note: `Kredit retur roll #${p.claimRow.roll_index + 1} (${p.claimRow.warna} · ${p.claimRow.lengan}, invoice ${p.parsed.invoiceId}) -- diganti PV gabungan ${newInvoiceId}.`,
      }))
    );
    if (depErr) throw new Error(`PV pengganti terbuat tapi gagal mencatat kredit deposit: ${depErr.message}`);

    // 1.7 Pemakaian deposit -- SATU baris untuk seluruh bundle (beda dari 1.6 yang per-roll), besarnya & alurnya diisi Procurement.
    await writeClaimDepositDebit(db, claimRowFirst.supplier, newInvoiceId, pakai, actor.actorName);
    if (pakai.lunas) {
      await db.from("raw_material_invoices").update({ status: "PAID", paid_at: today() }).eq("id", newInvoiceId);
      const { data: mrpRow } = await db.from("mrp").select("first_payment_at").eq("id", claimRowFirst.mrp_id).single();
      if (mrpRow && !mrpRow.first_payment_at) await db.from("mrp").update({ first_payment_at: today() }).eq("id", claimRowFirst.mrp_id);
    }
  }

  // 1.9 Per key: tandai roll ASAL (claim_replacement_invoice_id/claim_replacement_at) -- SAMA
  // PERSIS pola versi single, cuma di-loop untuk semua key & invoiceId-nya SAMA (invoice gabungan)
  // untuk semua key. Status per-klaim (stage) tetap PER ROLL sendiri-sendiri setelah ini (bukan
  // ikut digabung) -- lihat markClaimReplacementShippedAction yang otomatis tetap benar tanpa
  // perubahan. `material_claim_history` (resolution_kind + replacement_invoice_id) SUDAH ditulis
  // lebih awal di 1.3b (langkah kunci anti-race) -- SENGAJA TIDAK ditulis ulang di sini.
  for (const p of perKey) {
    await db
      .from("raw_material_invoice_rolls")
      .update({ claim_replacement_invoice_id: newInvoiceId, claim_replacement_at: today() })
      .eq("invoice_color_id", p.parsed.invoiceColorId)
      .eq("roll_index", p.parsed.rollIndex);
  }

  // 1.10 Notifikasi Finance SATU KALI (bukan per roll).
  const warnaList = Array.from(new Set(perKey.map((p) => `${p.parsed.warna} · ${p.parsed.lengan}`))).join(", ");
  if (pakai) {
    await insertNotification(
      notif(
        `Klaim retur ${perKey.length} roll (${warnaList}, invoice ${invoiceId}) diselesaikan lewat pesan ulang gabungan -- ${claimDepositSummary(newInvoiceId, claimRowFirst.supplier, totalNilaiBaru, pakai)}`,
        ["finance"]
      )
    );
  }
  await logInternalAction(actor, `Buat PV pengganti gabungan ${newInvoiceId}: ${claimDepositSummary(newInvoiceId, claimRowFirst.supplier, totalNilaiBaru, pakai)}`, "raw_material_invoices", newInvoiceId);

  return newInvoiceId;
}

/** Step 3 flow klaim bertahap (2026-09-11): Procurement "Tandai Sudah Dikirim" -- SATU klik yang
 *  melakukan DUA hal sekaligus (keputusan desain D3 di spec, sengaja tidak dipecah jadi 2 aksi
 *  UI terpisah -- itulah akar keluhan user, langkah kedua selalu terlupa):
 *  (a) memindahkan invoice PV pengganti dari PAID ke DELIVERY (logika sama persis
 *  setInvoicesDeliveryAction) supaya roll pengganti langsung muncul di Good Receive vendor untuk
 *  diisi code roll barunya, lalu
 *  (b) menutup klaim (roll LAMA jadi SELESAI + arsip ditutup) -- lihat C3 di spec kenapa urutan
 *  ini (DELIVERY dulu baru resolve, dalam SATU transaksi/aksi) mencegah roll lama & roll pengganti
 *  tampil dobel di Cutting. */
export async function markClaimReplacementShippedAction(key: string): Promise<void> {
  await requireInternalRole(await requireSession(), "procurement", "update");
  const parsed = parseClaimKey(key);
  if (!parsed) throw new Error("Klaim tidak valid.");
  const db = supabaseServer();

  const { data: rollRow } = await db
    .from("raw_material_invoice_rolls")
    .select("claim_replacement_invoice_id")
    .eq("invoice_color_id", parsed.invoiceColorId)
    .eq("roll_index", parsed.rollIndex)
    .maybeSingle();
  const replacementInvoiceId: string | null = rollRow?.claim_replacement_invoice_id ?? null;
  if (!replacementInvoiceId) throw new Error("Klaim ini belum punya PV pengganti.");

  const { data: replInv } = await db.from("raw_material_invoices").select("id,status").eq("id", replacementInvoiceId).maybeSingle();
  if (!replInv) throw new Error(`PV pengganti ${replacementInvoiceId} tidak ditemukan.`);
  if (replInv.status === "PAID") {
    await db.from("raw_material_invoices").update({ status: "DELIVERY", delivered_at: today() }).eq("id", replInv.id);
  } else if (replInv.status === "INVOICED") {
    throw new Error(`PV pengganti ${replInv.id} belum dibayar Finance — bayar dulu di Payment sebelum menandai pengiriman.`);
  }
  // status DELIVERY/RECEIVING/dst -- sudah lewat tahap PAID, lewati saja (idempotent).

  const { error } = await db
    .from("raw_material_invoice_rolls")
    .update({ claim_resolved_note: `Roll pengganti PV ${replacementInvoiceId} dikirim`, claim_resolved_at: today() })
    .eq("invoice_color_id", parsed.invoiceColorId)
    .eq("roll_index", parsed.rollIndex);
  if (error) throw new Error(error.message);

  try {
    const openId = await findOpenClaimHistoryId(db, parsed.invoiceId, parsed.warna, parsed.lengan, parsed.rollIndex);
    if (openId) await db.from("material_claim_history").update({ resolved_at: today() }).eq("id", openId);
  } catch {
    // arsip opsional.
  }
}

/** Pakai sebagian/semua saldo deposit vendor (supplier) untuk mengurangi pembayaran invoice yang
 *  dipilih -- SELALU dipilih manual oleh Finance (lihat payment-panel.tsx "Saldo Deposit
 *  Tersedia"), server memvalidasi ULANG `amount <= saldo tersedia` (jangan percaya angka dari
 *  client) dengan menghitung ulang seluruh ledger existing untuk supplier itu. TIDAK mengubah
 *  raw_material_invoices.total_biaya -- jumlah yang benar-benar ditransfer (net) itu murni hasil
 *  kalkulasi UI (total tagihan - saldo dipakai), bukan field tersimpan baru di invoice, supaya
 *  histori "invoice ini nilainya segini" tetap konsisten dengan PV aslinya.
 *
 *  1 baris DEBIT per invoice yang dipilih (bukan 1 baris gabungan), dialokasikan PROPORSIONAL ke
 *  total_biaya masing-masing invoice -- supaya breakdown-nya tetap rapi & bisa ditelusuri per
 *  invoice dari halaman Saldo Deposit Vendor, walau `amount` yang dipilih user itu 1 angka
 *  gabungan untuk semua invoice terpilih sekaligus. */
export async function applyVendorDepositAction(supplier: string, amount: number, invoiceIds: string[], note?: string): Promise<void> {
  await requireInternalRole(await requireSession(), "finance", "create");
  if (!(amount > 0)) throw new Error("Jumlah saldo yang dipakai harus lebih dari 0.");
  if (invoiceIds.length === 0) throw new Error("Pilih minimal 1 invoice.");
  const db = supabaseServer();

  const [{ data: ledgerRows, error: ledgerErr }, { data: invRows, error: invErr }] = await Promise.all([
    db.from("vendor_deposits").select("kind,amount").eq("supplier", supplier),
    db.from("raw_material_invoices").select("id,total_biaya").in("id", invoiceIds),
  ]);
  if (ledgerErr) throw new Error(ledgerErr.message);
  if (invErr) throw new Error(invErr.message);
  const balance = (ledgerRows ?? []).reduce((a, r) => a + (r.kind === "CREDIT" ? Number(r.amount) : -Number(r.amount)), 0);
  // Toleransi kecil (Rp 0.5) untuk pembulatan floating point, bukan celah bisnis.
  if (amount > balance + 0.5) throw new Error(`Saldo deposit ${supplier} tidak cukup (tersedia Rp ${Math.round(balance).toLocaleString("id-ID")}).`);
  const totalTagihan = (invRows ?? []).reduce((a, r) => a + Number(r.total_biaya), 0);
  if (totalTagihan <= 0) throw new Error("Invoice tidak ditemukan.");

  const rows = await Promise.all(
    (invRows ?? []).map(async (r) => ({
      id: await nextReadableId("VDP"),
      supplier,
      kind: "DEBIT",
      amount: amount * (Number(r.total_biaya) / totalTagihan),
      source_invoice_id: r.id,
      note: note || `Dipakai untuk bayar invoice ${r.id}.`,
    }))
  );
  const { error: insErr } = await db.from("vendor_deposits").insert(rows);
  if (insErr) throw new Error(`Gagal mencatat pemakaian saldo deposit: ${insErr.message}`);
}

/** Revisi 2026-09-07: halaman Saldo Deposit Vendor tadinya murni read-only (lihat komentar di
 *  app/finance/vendor-deposit/page.tsx) -- ditambahkan supaya Finance bisa membersihkan baris
 *  ledger yang keliru/yatim (mis. sisa dari "Reset Data" sebelum vendor_deposits ikut dihapus di
 *  resetAllAction, atau salah catat manual) tanpa perlu reset seluruh aplikasi. Hapus PERMANEN 1
 *  baris ledger (CREDIT atau DEBIT) -- tidak ada guard "sudah dipakai/belum" karena saldo SELALU
 *  dihitung live dari SUM seluruh baris (vendorDepositBalance), jadi menghapus baris otomatis
 *  mengoreksi saldo berjalan tanpa perlu migrasi/kompensasi baris lain. */
export async function deleteVendorDepositEntryAction(id: string): Promise<void> {
  await requireInternalRole(await requireSession(), "finance", "delete");
  const { error } = await supabaseServer().from("vendor_deposits").delete().eq("id", id);
  if (error) throw new Error(error.message);
}

/** Revisi 2026-09-07: sama alasannya dengan deleteVendorDepositEntryAction di atas --
 *  material_claim_history (arsip Riwayat Klaim Material) standalone, tidak ikut cascade terhapus
 *  waktu resetAllAction menghapus mrp (baru dibetulkan di action itu sendiri, tapi baris LAMA yang
 *  sudah terlanjur "yatim" dari sebelum perbaikan itu tetap butuh cara dibersihkan manual). */
export async function deleteMaterialClaimHistoryAction(id: string): Promise<void> {
  await requireInternalRole(await requireSession(), "procurement", "delete");
  const { error } = await supabaseServer().from("material_claim_history").delete().eq("id", id);
  if (error) throw new Error(error.message);
}

/** Fetch aduan_pola_rows (+sizes) untuk SATU mrpId -- targeted, dipakai
 *  fetchProductionScopeForMrp maupun closePoWithReasonAction/reassignMaterialToSupplierAction di
 *  bawah (dua-duanya cuma butuh potongan .aduanRows ini, bukan MrpDetail penuh). */
async function fetchAduanRowsForMrp(db: SupabaseClient, mrpId: string): Promise<AduanPolaRow[]> {
  const { data } = await db.from("aduan_pola_rows").select("*, aduan_pola_sizes(size,qty)").eq("mrp_id", mrpId);
  return (data ?? []).map((a) => ({
    id: a.id,
    lenganGroupId: a.lengan_group_id,
    warna: a.warna,
    lengan: a.lengan,
    kode: a.kode,
    qtyRoll: Number(a.qty_roll),
    sizes: (a.aduan_pola_sizes ?? []).map((s: { size: string; qty: number }) => ({ size: s.size, qty: s.qty })),
    qty: a.qty,
    vendor: a.vendor,
    ribAllocatedRoll: a.rib_allocated_roll == null ? undefined : Number(a.rib_allocated_roll),
  }));
}

/** Fetch tabel rate harga kain (harga_kain + harga_kain_pks) -- dipakai materialAmountForPo.
 *  Tabel LOOKUP GLOBAL kecil (harga per supplier/kategori/warna, bukan per-MRP), jadi tetap
 *  di-fetch penuh (bukan getFlowSnapshot() 32-tabel, tapi 2 tabel kecil ini saja). */
async function fetchHargaTables(db: SupabaseClient): Promise<{ hargaKain: HargaKainRow[]; hargaKainPks: HargaKainPksRow[] }> {
  const [kainRes, pksRes] = await Promise.all([db.from("harga_kain").select("*"), db.from("harga_kain_pks").select("*")]);
  const hargaKain: HargaKainRow[] = (kainRes.data ?? []).map((r) => ({
    id: r.id,
    kodeSupplier: r.kode_supplier,
    namaSupplier: r.nama_supplier,
    kategori: r.kategori,
    warna: r.warna,
    hargaPerKg: Number(r.harga_per_kg),
  }));
  const hargaKainPks: HargaKainPksRow[] = (pksRes.data ?? []).map((r) => ({
    id: r.id,
    kodeSupplier: r.kode_supplier,
    kategori: r.kategori,
    warna: r.warna,
    satuan: r.satuan,
    tonaseMin: r.tonase_min == null ? undefined : Number(r.tonase_min),
    tonaseMax: r.tonase_max == null ? undefined : Number(r.tonase_max),
    hargaPerKg: Number(r.harga_per_kg),
  }));
  return { hargaKain, hargaKainPks };
}

/** Catat riwayat PO Material ditutup / dialihkan (migration 0101). Penutupannya sendiri sudah tersimpan saat ini, jadi kegagalan mencatat (mis. tabel belum dibuat)
 *  hanya ditulis ke log server, tidak membatalkan aksinya. */
async function recordMaterialPoClosure(
  db: ReturnType<typeof supabaseServer>,
  po: { id: string; mrpId: string; vendorProduksi: string; supplier: string },
  entry: { warna: string; lengan: Lengan; rolls: number; pcs?: number; reason: string; newSupplier?: string; actor: string; aduanCut?: AduanCut[] }
): Promise<void> {
  try {
    const { error } = await db.from("material_po_closures").insert({
      id: await nextReadableId("PCL"),
      material_po_id: po.id,
      mrp_id: po.mrpId,
      vendor_produksi: po.vendorProduksi,
      supplier: po.supplier,
      warna: entry.warna,
      lengan: entry.lengan,
      rolls: entry.rolls,
      pcs: entry.pcs ?? null,
      reason: entry.reason,
      new_supplier: entry.newSupplier ?? null,
      ...(entry.aduanCut ? { aduan_cut: entry.aduanCut } : {}),
      closed_by: entry.actor,
      closed_at: new Date().toISOString(),
    });
    if (error) console.error("Gagal mencatat riwayat Close PO Material", error.message);
  } catch (e) {
    console.error("Gagal mencatat riwayat Close PO Material", e);
  }
}

const ADUAN_CUT_COLUMN_MISSING = "Jalankan migration 0104 (material_po_closure_aduan) di Supabase dulu.";

/** Baris aduan satu warna·lengan milik vendor, beserta roll yang sudah di-resting. */
async function aduanCutRows(db: SupabaseClient, mrpId: string, vendorId: string, warna: string, lengan: Lengan, aduan?: AduanPolaRow[]): Promise<AduanCutRow[]> {
  const all = aduan ?? (await fetchAduanRowsForMrp(db, mrpId));
  // Baris STOK (tambahan dari stok roll) tidak ikut dipotong: bahannya bukan bagian pesanan MRP ini.
  const rows = all.filter((a) => a.vendor === vendorId && a.warna === warna && a.lengan === lengan && !isStockKode(a.kode));
  if (rows.length === 0) return [];
  const { data, error } = await db.from("production_batches").select("aduan_row_id,qty_roll").in("aduan_row_id", rows.map((r) => r.id));
  if (error) throw new Error(`Gagal membaca roll yang sudah di-resting: ${error.message}`);
  return rows.map((r) => ({
    id: r.id,
    qtyRoll: r.qtyRoll,
    qty: r.qty,
    sizes: r.sizes,
    rib: r.ribAllocatedRoll,
    rested: (data ?? []).filter((b) => b.aduan_row_id === r.id).reduce((s, b) => s + (Number(b.qty_roll) || 0), 0),
  }));
}

/** Tulis potongan rasio ke database (`sign` -1 = potong, +1 = kembalikan). Baris yang sudah tidak ada dilewati. */
async function writeAduanCut(db: SupabaseClient, cuts: AduanCut[], sign: 1 | -1): Promise<void> {
  const round3 = (n: number) => Math.round(n * 1000) / 1000;
  for (const cut of cuts) {
    const { data: row, error } = await db.from("aduan_pola_rows").select("qty_roll,qty,rib_allocated_roll,aduan_pola_sizes(id,size,qty)").eq("id", cut.id).maybeSingle();
    if (error) throw new Error(`Gagal membaca aduan pola: ${error.message}`);
    if (!row) continue;
    mustWrite(
      await db
        .from("aduan_pola_rows")
        .update({
          qty_roll: round3(Math.max(0, Number(row.qty_roll) + sign * cut.rolls)),
          qty: Math.max(0, Number(row.qty) + sign * cut.pcs),
          ...(row.rib_allocated_roll == null ? {} : { rib_allocated_roll: round3(Math.max(0, Number(row.rib_allocated_roll) + sign * cut.rib)) }),
        })
        .eq("id", cut.id),
      "Gagal memperbarui aduan pola"
    );
    const sizes = (row.aduan_pola_sizes ?? []) as { id: number; size: string; qty: number }[];
    for (const s of cut.sizes) {
      if (s.qty === 0) continue;
      const cur = sizes.find((x) => x.size === s.size);
      if (cur) mustWrite(await db.from("aduan_pola_sizes").update({ qty: Math.max(0, Number(cur.qty) + sign * s.qty) }).eq("id", cur.id), "Gagal memperbarui rasio size");
      else if (sign > 0) mustWrite(await db.from("aduan_pola_sizes").insert({ aduan_row_id: cut.id, size: s.size, qty: s.qty }), "Gagal mengembalikan rasio size");
    }
  }
}

/** Roll yang boleh ditutup/dialihkan: paling banyak sisa warna yang belum diinvoice. Sisa 0 ditolak --
 *  tampilan yang belum dimuat ulang tidak boleh memotong roll lagi (roll_count jadi minus). */
function closableRolls(requested: number, remaining: number, warna: string, lengan: Lengan): number {
  if (!(remaining > 0)) throw new Error(`Tidak ada sisa roll ${warna} · ${lengan} di PO ini (sudah ditutup atau sudah dibuatkan PV). Muat ulang halaman.`);
  return Math.min(Math.max(1, requested), remaining);
}

/** Tulis roll warna hanya kalau belum berubah sejak dibaca, supaya dua proses bersamaan tidak memotong dua kali. */
async function claimColorRolls(db: SupabaseClient, poId: string, warna: string, lengan: Lengan, from: number, to: number): Promise<void> {
  const { data, error } = await db.from("material_po_color_breakdown").update({ roll_count: to }).eq("material_po_id", poId).eq("warna", warna).eq("lengan", lengan).eq("roll_count", from).select("id");
  if (error) throw new Error(`Gagal memperbarui roll PO Material: ${error.message}`);
  if (!data || data.length === 0) throw new Error("PO ini baru saja diubah. Muat ulang halaman lalu coba lagi.");
}

export async function closePoWithReasonAction(poId: string, reason: string, warna: string, lengan: Lengan, closeQty: number): Promise<ActionResult<void>> {
  return toActionResultKeepAuth(async () => {
    const closer = await requireInternalRoleWithActor("procurement", "update");
    const db = supabaseServer();
    const probe = await db.from("material_po_closures").select("aduan_cut").limit(1);
    if (probe.error) throw new Error(ADUAN_CUT_COLUMN_MISSING);
    const po = await fetchOneMaterialPo(db, poId);
    if (!po) return;
    const colorKey = `${warna}|${lengan}`;
    const colorEntry = po.colorBreakdown.find((c) => c.warna === warna && c.lengan === lengan);
    if (!colorEntry) return;
    const invoicedForColor = po.invoicedByColor[colorKey] ?? 0;
    const colorRemaining = colorEntry.rollCount - invoicedForColor;
    const qty = closableRolls(closeQty, colorRemaining, warna, lengan);

    const newColorBreakdown = po.colorBreakdown.map((c) => (c.warna === warna && c.lengan === lengan ? { ...c, rollCount: c.rollCount - qty } : c));
    const newRollCount = po.rollCount - qty;
    const fullyClosed = newRollCount <= po.invoicedRolls;

    const [aduanRows, { hargaKain, hargaKainPks }, maklonRes] = await Promise.all([
      fetchAduanRowsForMrp(db, po.mrpId),
      fetchHargaTables(db),
      // PO awal + susulan: potong dari PO Produksi dengan qty terbesar.
      db.from("maklon_pos").select("id,qty,amount,status").eq("mrp_id", po.mrpId).eq("vendor_produksi", po.vendorProduksi).order("qty", { ascending: false }).limit(1).maybeSingle(),
    ]);
    // Target MRP (rasio) dan PO Produksi dipotong dengan angka yang sama.
    const aduanCut = planAduanCut(await aduanCutRows(db, po.mrpId, po.vendorProduksi, warna, lengan, aduanRows), qty);
    const pcsRemoved = aduanCut.reduce((s, c) => s + c.pcs, 0);

    await claimColorRolls(db, poId, warna, lengan, colorEntry.rollCount, colorEntry.rollCount - qty);
    await db
      .from("material_pos")
      .update({ roll_count: newRollCount, amount: materialAmountForPo(hargaKain, hargaKainPks, po.supplier, newColorBreakdown), status: fullyClosed ? "CANCELLED" : po.status })
      .eq("id", poId);

    await writeAduanCut(db, aduanCut, -1);

    const maklon = maklonRes.data;
    if (maklon) {
      const newQty = Math.max(0, maklon.qty - pcsRemoved);
      await db
        .from("maklon_pos")
        .update({
          qty: newQty,
          amount: maklon.qty > 0 ? Math.round((maklon.amount / maklon.qty) * newQty) : 0,
          status: pcsRemoved > 0 && maklon.status === "FULL_WAITING_MATERIAL" ? "PARTIAL_WAITING_MATERIAL" : maklon.status,
        })
        .eq("id", maklon.id);
      await db.from("maklon_po_cancelled_lines").insert({ maklon_po_id: maklon.id, note: reason, rolls: qty, warna, lengan, pcs: pcsRemoved, from_vendor: "Procurement", time: nowClock() });
    }

    await recordMaterialPoClosure(db, po, { warna, lengan, rolls: qty, pcs: pcsRemoved, reason, actor: closer.actorName, aduanCut });

    await insertNotification(
      notif(
        `PO ${poId} (${warna} · ${lengan}) ditutup ${fullyClosed ? "penuh" : "sebagian"} (${qty} roll) — alasan: ${reason}. PO Vendor Produksi ikut terpotong ${pcsRemoved} pcs.`,
        ["finance", "vendorMaklon"],
        po.vendorProduksi
      )
    );
  });
}

/** Penutupan PO lama (sebelum migration 0104) hanya memotong PO Produksi. `closureIds` = penutupan yang dipilih (per MRP, per PO, atau semua).
 *  `apply` false = pratinjau target MRP sebelum dan sesudah; true = potong rasionya. MRP × vendor yang targetnya sudah tidak melebihi PO Produksi
 *  tidak dipotong, hanya ditandai selesai. */
export async function syncClosureAduanAction(apply: boolean, closureIds: string[]): Promise<ActionResult<string[]>> {
  return toActionResultKeepAuth(async () => {
    const actor = await requireInternalRoleWithActor("procurement", "update");
    const db = supabaseServer();
    const { data, error } = await db.from("material_po_closures").select("*").order("id");
    if (error) throw new Error(error.message);
    if ((data ?? []).length > 0 && !("aduan_cut" in data![0])) throw new Error(ADUAN_CUT_COLUMN_MISSING);
    const chosen = new Set(closureIds);
    const pending = (data ?? []).filter((c) => chosen.has(c.id) && c.aduan_cut == null && !c.reopened_at && !c.new_supplier && Number(c.pcs) > 0 && c.mrp_id && c.vendor_produksi);
    if (pending.length === 0) throw new Error("Tidak ada penutupan lama yang perlu disesuaikan.");

    const groups = new Map<string, typeof pending>();
    for (const c of pending) groups.set(`${c.mrp_id}|${c.vendor_produksi}`, [...(groups.get(`${c.mrp_id}|${c.vendor_produksi}`) ?? []), c]);
    const report: string[] = [];
    const fmt = (n: number) => Math.round(n).toLocaleString("id-ID");
    for (const [key, closures] of groups) {
      const [mrpId, vendorId] = key.split("|");
      const aduan = await fetchAduanRowsForMrp(db, mrpId);
      const before = aduan.filter((a) => a.vendor === vendorId).reduce((s, a) => s + a.qty, 0);
      const { data: pos, error: poErr } = await db.from("maklon_pos").select("qty").eq("mrp_id", mrpId).eq("vendor_produksi", vendorId);
      if (poErr) throw new Error(poErr.message);
      const poQty = (pos ?? []).reduce((s, p) => s + Number(p.qty), 0);
      const name = `${mrpId} · ${VENDOR_PRODUKSI[vendorId]?.name ?? vendorId}`;
      if (before <= poQty) {
        if (apply)
          for (const c of closures) mustWrite(await db.from("material_po_closures").update({ aduan_cut: [] }).eq("id", c.id), "Gagal menandai riwayat penutupan");
        report.push(`${name}: target MRP ${fmt(before)} pcs sudah tidak melebihi PO Produksi ${fmt(poQty)} pcs, tidak dipotong (hanya ditandai selesai)`);
        continue;
      }
      const state = new Map<string, AduanCutRow[]>();
      let removed = 0;
      for (const c of closures) {
        const colorKey = `${c.warna}|${c.lengan}`;
        const rows = state.get(colorKey) ?? (await aduanCutRows(db, mrpId, vendorId, c.warna, c.lengan as Lengan, aduan));
        const cuts = planAduanCut(rows, Number(c.rolls));
        state.set(colorKey, applyAduanCutToRows(rows, cuts));
        removed += cuts.reduce((s, x) => s + x.pcs, 0);
        if (apply) {
          await writeAduanCut(db, cuts, -1);
          mustWrite(await db.from("material_po_closures").update({ aduan_cut: cuts }).eq("id", c.id), "Gagal menandai riwayat penutupan");
        }
      }
      const warning = before - removed < poQty - 5 ? " — PERHATIAN: target akan di bawah PO Produksi" : "";
      report.push(`${name}: target MRP ${fmt(before)} menjadi ${fmt(before - removed)} pcs (PO Produksi ${fmt(poQty)} pcs)${warning}`);
    }
    if (apply) await logInternalAction(actor, `Sesuaikan rasio dengan penutupan PO lama: ${report.join("; ")}`, "material_po_closures", pending[0].id);
    return report;
  });
}

/** Batalkan satu penutupan PO Material (owner 2026-12-16): roll warna × lengan itu dikembalikan ke PO Material (bisa di-PV lagi), dan potongan pcs di PO Vendor Produksi dikembalikan.
 *  Kebalikan `closePoWithReasonAction`. Penutupan yang dialihkan ke supplier lain tidak ditangani di sini (sudah terbit PO baru). */
export async function reopenMaterialPoClosureAction(closureId: string): Promise<ActionResult<{ pcsRestored: number }>> {
  return toActionResult(async () => {
    const actor = await requireInternalRoleWithActor("procurement", "update");
    const db = supabaseServer();
    const { data: row, error } = await db.from("material_po_closures").select("*").eq("id", closureId).maybeSingle();
    if (error) throw new Error(`Gagal membaca riwayat penutupan: ${error.message}`);
    if (!row) throw new Error("Riwayat penutupan tidak ditemukan.");
    if (row.reopened_at) throw new Error("Penutupan ini sudah dibatalkan.");
    if (row.new_supplier) throw new Error("Penutupan yang dialihkan ke supplier lain belum bisa dibatalkan dari sini.");
    const po = await fetchOneMaterialPo(db, row.material_po_id);
    if (!po) throw new Error("PO Material ini sudah tidak ada.");
    const warna = row.warna as string;
    const lengan = row.lengan as Lengan;
    const rolls = Number(row.rolls);
    const color = po.colorBreakdown.find((c) => c.warna === warna && c.lengan === lengan);
    if (!color || !(rolls > 0)) throw new Error("Rincian warna PO Material tidak cocok dengan riwayat penutupan ini.");
    // Close PO hanya membuat CANCELLED kalau seluruh sisa roll habis; CANCELLED dengan sisa roll berarti dibatalkan lewat jalur lain.
    if (po.status === "CANCELLED" && po.rollCount > po.invoicedRolls) throw new Error("PO Material ini dibatalkan lewat jalur lain (bukan Close PO), jadi tidak bisa dibuka dari sini.");

    // PO Vendor Produksi yang benar-benar dipotong = yang punya catatan cancel yang cocok.
    const { data: maklons, error: maklonErr } = await db.from("maklon_pos").select("id,qty,amount,status,closed_at").eq("mrp_id", po.mrpId).eq("vendor_produksi", po.vendorProduksi);
    if (maklonErr) throw new Error(`Gagal membaca PO Vendor Produksi: ${maklonErr.message}`);
    const maklonIds = (maklons ?? []).map((m) => m.id);
    const { data: lines, error: lineErr } =
      maklonIds.length > 0
        ? await db
            .from("maklon_po_cancelled_lines")
            .select("id,maklon_po_id,pcs")
            .in("maklon_po_id", maklonIds)
            .eq("from_vendor", "Procurement")
            .eq("warna", warna)
            .eq("lengan", lengan)
            .eq("rolls", rolls)
            .eq("note", row.reason ?? "")
            .order("id", { ascending: false })
            .limit(1)
        : { data: [] as { id: number; maklon_po_id: string; pcs: number | null }[], error: null };
    if (lineErr) throw new Error(`Gagal membaca catatan cancel: ${lineErr.message}`);
    const line = lines?.[0];
    const maklon = line ? (maklons ?? []).find((m) => m.id === line.maklon_po_id) : undefined;
    if (maklon?.closed_at) throw new Error("PO Vendor Produksi pasangannya sudah ditutup (Close PO). Buka lagi PO Produksinya dulu.");

    // Klaim dulu supaya dua kali klik tidak menambah roll dua kali.
    const { data: claimed, error: claimErr } = await db
      .from("material_po_closures")
      .update({ reopened_at: new Date().toISOString(), reopened_by: actor.actorName })
      .eq("id", closureId)
      .is("reopened_at", null)
      .select("id");
    if (claimErr) throw new Error(/reopened_/.test(claimErr.message) ? "Jalankan migration 0102 (material_po_closure_reopen) di Supabase dulu." : `Gagal membatalkan penutupan: ${claimErr.message}`);
    if (!claimed || claimed.length === 0) throw new Error("Penutupan ini sudah dibatalkan.");

    const newColorBreakdown = po.colorBreakdown.map((c) => (c.warna === warna && c.lengan === lengan ? { ...c, rollCount: c.rollCount + rolls } : c));
    const { hargaKain, hargaKainPks } = await fetchHargaTables(db);
    const colorUpdate = await db.from("material_po_color_breakdown").update({ roll_count: color.rollCount + rolls }).eq("material_po_id", po.id).eq("warna", warna).eq("lengan", lengan);
    if (colorUpdate.error) {
      await db.from("material_po_closures").update({ reopened_at: null, reopened_by: null }).eq("id", closureId);
      throw new Error(`Gagal mengembalikan roll: ${colorUpdate.error.message}`);
    }
    const poUpdate = await db
      .from("material_pos")
      .update({
        roll_count: po.rollCount + rolls,
        available_rolls: po.rollCount + rolls - po.invoicedRolls,
        amount: materialAmountForPo(hargaKain, hargaKainPks, po.supplier, newColorBreakdown),
        status: po.status === "CANCELLED" ? "WAITING_INVOICE" : po.status,
      })
      .eq("id", po.id);
    if (poUpdate.error) throw new Error(`Roll per warna sudah dikembalikan, tetapi total PO Material gagal diperbarui: ${poUpdate.error.message}`);

    // Rasio yang dipotong saat penutupan dikembalikan (penutupan lama yang belum disesuaikan tidak punya catatan potongan).
    if (Array.isArray(row.aduan_cut)) await writeAduanCut(db, row.aduan_cut as AduanCut[], 1);

    let pcsRestored = 0;
    if (line && maklon) {
      pcsRestored = Number(line.pcs ?? 0);
      const oldQty = Number(maklon.qty);
      const newQty = oldQty + pcsRestored;
      // Harga rata-rata PO dipertahankan (kebalikan cara Close PO memotong); kalau qty-nya sudah 0, dihitung ulang dari harga maklon.
      const amount =
        oldQty > 0
          ? Math.round((Number(maklon.amount) / oldQty) * newQty)
          : newQty > 0
            ? maklonAmountForLenganBuckets((await getFlowSnapshot()).hargaMaklon, po.vendorProduksi, [{ lengan, qty: newQty }])
            : 0;
      let status = maklon.status as string;
      if (status === "PARTIAL_WAITING_MATERIAL") {
        const [others, received] = await Promise.all([
          db.from("maklon_po_cancelled_lines").select("id").eq("maklon_po_id", maklon.id).neq("id", line.id).limit(1),
          db.from("raw_material_invoices").select("id").eq("mrp_id", po.mrpId).eq("destination_vendor", po.vendorProduksi).not("received_at", "is", null).limit(1),
        ]);
        if (!others.error && !received.error && (others.data ?? []).length === 0 && (received.data ?? []).length === 0) status = "FULL_WAITING_MATERIAL";
      }
      const maklonUpdate = await db.from("maklon_pos").update({ qty: newQty, amount, status }).eq("id", maklon.id);
      if (maklonUpdate.error) throw new Error(`PO Material sudah dikembalikan, tetapi PO Vendor Produksi gagal diperbarui: ${maklonUpdate.error.message}`);
      await db.from("maklon_po_cancelled_lines").delete().eq("id", line.id);
    }

    await logInternalAction(actor, `Batalkan Close PO Material ${po.id}: ${warna} · ${lengan} +${rolls} roll, PO Produksi +${pcsRestored} pcs`, "material_po", po.id);
    await insertNotification(
      notif(`Penutupan PO ${po.id} (${warna} · ${lengan}, ${rolls} roll) dibatalkan Procurement. PO Vendor Produksi kembali bertambah ${pcsRestored} pcs.`, ["finance", "vendorMaklon"], po.vendorProduksi)
    );
    return { pcsRestored };
  });
}

export async function reassignMaterialToSupplierAction(poId: string, warna: string, lengan: Lengan, moveQty: number, newSupplier: string, reason: string): Promise<ActionResult<void>> {
  return toActionResultKeepAuth(async () => {
    const submitter = await requireInternalRoleWithActor("procurement", "update");
    const db = supabaseServer();
    const po = await fetchOneMaterialPo(db, poId);
    if (!po) return;
    const colorKey = `${warna}|${lengan}`;
    const colorEntry = po.colorBreakdown.find((c) => c.warna === warna && c.lengan === lengan);
    if (!colorEntry) return;
    const invoicedForColor = po.invoicedByColor[colorKey] ?? 0;
    const colorRemaining = colorEntry.rollCount - invoicedForColor;
    const qty = closableRolls(moveQty, colorRemaining, warna, lengan);

    const newColorBreakdown = po.colorBreakdown.map((c) => (c.warna === warna && c.lengan === lengan ? { ...c, rollCount: c.rollCount - qty } : c));
    const newRollCount = po.rollCount - qty;
    const fullyClosed = newRollCount <= po.invoicedRolls;

    const { hargaKain, hargaKainPks } = await fetchHargaTables(db);
    const newPoColorBreakdown = [{ warna, lengan, rollCount: qty, entitas: colorEntry.entitas ?? po.entity }];
    const newPoId = await nextPoDisplayId("material_pos", "PO-SUP", [po.mrpId, po.vendorProduksi, newSupplier]);
    const newPoAmount = materialAmountForPo(hargaKain, hargaKainPks, newSupplier, newPoColorBreakdown);

    await claimColorRolls(db, poId, warna, lengan, colorEntry.rollCount, colorEntry.rollCount - qty);
    await db
      .from("material_pos")
      .update({ roll_count: newRollCount, amount: materialAmountForPo(hargaKain, hargaKainPks, po.supplier, newColorBreakdown), status: fullyClosed ? "CANCELLED" : po.status })
      .eq("id", poId);

    // PO pengganti supplier ikut Matriks Approval PO (migration 0055) -- pengajuan ulang oleh Procurement.
    const newSupplierTotal = (await materialSupplierTotal(db, po.mrpId, newSupplier)) + newPoAmount;
    const newPoApproval = initialApprovalFields(newPoAmount, new Date().toISOString(), submitter.actorName, newSupplierTotal);
    await db.from("material_pos").insert({
      id: newPoId,
      mrp_id: po.mrpId,
      vendor_produksi: po.vendorProduksi,
      supplier: newSupplier,
      warna,
      lengan,
      roll_count: qty,
      available_rolls: qty,
      invoiced_rolls: 0,
      amount: newPoAmount,
      entity: colorEntry.entitas ?? po.entity,
      status: "WAITING_INVOICE",
      approved: false,
      days_since_po: 0,
      approval_level: newPoApproval.approvalLevel,
      approval_log: newPoApproval.approvalLog,
      approval_submitted_at: newPoApproval.approvalSubmittedAt,
    });
    await db.from("material_po_color_breakdown").insert({ material_po_id: newPoId, warna, lengan, roll_count: qty, entitas: colorEntry.entitas ?? po.entity });
    if (newPoApproval.approvalLevel === 1) await finalizeMaterialPo(db, newPoId);

    await recordMaterialPoClosure(db, po, { warna, lengan, rolls: qty, reason, newSupplier, actor: submitter.actorName });

    await insertNotification(
      notif(`PO ${poId} (${warna} · ${lengan}, ${qty} roll) dialihkan dari supplier ${po.supplier} ke ${newSupplier} — alasan: ${reason}. PO material baru ${newPoId} menunggu approval (Level ${newPoApproval.approvalLevel}).`, ["procurement"])
    );
  });
}

export async function receiveRawMaterialAddBuyAction(invoiceId: string, addBuyId: string): Promise<void> {
  const vendorId = await requireVendorSession();
  const db = supabaseServer();
  await assertInvoiceOwnedByVendor(db, invoiceId, vendorId);
  await db.from("raw_material_invoice_addbuys").update({ received_at: today() }).eq("id", addBuyId).eq("invoice_id", invoiceId);
  const { data: inv } = await db.from("raw_material_invoices").select("status,received_at").eq("id", invoiceId).single();
  if (inv) {
    await db.from("raw_material_invoices").update({ status: inv.status === "DELIVERY" ? "RECEIVING" : inv.status, received_at: inv.received_at ?? today() }).eq("id", invoiceId);
  }
}

/** Mulai produksi PER WARNA (owner 2026-10-22, migration 0072): vendor memilih warna|lengan yang bahannya sudah diterima
 *  dan mau dimulai sekarang; warna lain tetap menunggu. `"ALL"` = mulai semua (juga warna yang belum diterima nanti), sama
 *  seperti tombol "Mulai Produksi" lama. Hanya roll yang code rollnya terisi yang boleh dimulai. Alasan penolakan
 *  dikembalikan sebagai nilai (pesan Error yang dilempar disembunyikan Next.js di production). */
export async function startProductionColorsAction(poId: string, colors: { warna: string; lengan: Lengan }[] | "ALL"): Promise<ActionResult<void>> {
  try {
    const actor = await requireVendorSessionWithActor();
    const db = supabaseServer();
    const { data: po } = await db.from("maklon_pos").select("id,status,mrp_id,vendor_produksi,approved,closed_at,early_release").eq("id", poId).maybeSingle();
    if (!po) throw new Error("PO Produksi tidak ditemukan.");
    if (po.vendor_produksi !== actor.vendorId) throw new Error("PO Produksi ini bukan milik vendor Anda.");
    // Dispensasi Sysadmin (migration 0090): bahan sudah ada di vendor walau approval PO belum selesai.
    if (!po.approved && !po.early_release) throw new Error("PO Produksi ini belum disetujui.");
    if (po.closed_at) throw new Error("PO Produksi ini sudah ditutup.");
    const waiting = po.status === "FULL_WAITING_MATERIAL" || po.status === "PARTIAL_WAITING_MATERIAL";
    if (!waiting && po.status !== "PRODUCTION") throw new Error("PO Produksi ini sudah tidak dalam tahap produksi.");

    let existing: string[] | null = null;
    if (!waiting) {
      const { data: cur, error: curErr } = await db.from("maklon_pos").select("started_colors").eq("id", poId).maybeSingle();
      if (!curErr && Array.isArray(cur?.started_colors) && cur.started_colors.length > 0) existing = cur.started_colors as string[];
      // Status produksi tanpa daftar = semua warna sudah dimulai (perilaku lama) -- tidak ada yang perlu dikerjakan.
      if (!existing) return { ok: true, data: undefined };
    }

    // Roll yang sudah diterima tapi code rollnya kosong menghalangi mulai produksi (per warna kalau mulai per warna).
    const { data: invs } = await db.from("raw_material_invoices").select("id").eq("mrp_id", po.mrp_id).eq("destination_vendor", po.vendor_produksi);
    const invIds = (invs ?? []).map((i) => i.id);
    const { data: cols } = invIds.length > 0 ? await db.from("raw_material_invoice_colors").select("id,warna,lengan").in("invoice_id", invIds) : { data: [] as { id: string; warna: string; lengan: string }[] };
    const colorMeta = new Map((cols ?? []).map((c) => [c.id, c]));
    const { data: rolls } = (cols ?? []).length > 0
      ? await db.from("raw_material_invoice_rolls").select("invoice_color_id,code_roll").in("invoice_color_id", (cols ?? []).map((c) => c.id)).not("received_at", "is", null)
      : { data: [] as { invoice_color_id: string; code_roll: string | null }[] };
    const receivedKeys = new Set<string>();
    const noCodeKeys = new Set<string>();
    for (const r of rolls ?? []) {
      const m = colorMeta.get(r.invoice_color_id);
      if (!m) continue;
      const key = `${m.warna}|${m.lengan}`;
      receivedKeys.add(key);
      if (!r.code_roll || !String(r.code_roll).trim()) noCodeKeys.add(key);
    }

    if (colors === "ALL") {
      if (noCodeKeys.size > 0) throw new Error("Belum bisa mulai produksi: ada roll yang sudah diterima tapi belum punya code roll.");
      if (waiting) {
        const { error } = await db.from("maklon_pos").update({ status: "PRODUCTION" }).eq("id", poId);
        if (error) throw new Error(error.message);
      }
      // Hapus daftar warna (best-effort, kolom baru dari migration 0072) -- semua warna terbuka, termasuk yang diterima nanti.
      await db.from("maklon_pos").update({ started_colors: null }).eq("id", poId);
      await logVendorAction(actor, "Mulai Produksi (semua warna)", "maklon_pos", poId);
      return { ok: true, data: undefined };
    }

    if (colors.length === 0) throw new Error("Pilih minimal satu warna.");
    const keys = colors.map((c) => `${c.warna}|${c.lengan}`);
    for (const k of keys) {
      if (!receivedKeys.has(k)) throw new Error(`Bahan ${k.replace("|", " · ")} belum diterima di Good Receive.`);
      if (noCodeKeys.has(k)) throw new Error(`Belum bisa mulai produksi ${k.replace("|", " · ")}: ada roll diterima yang belum punya code roll.`);
    }
    const next = Array.from(new Set([...(existing ?? []), ...keys]));
    const { error } = await db.from("maklon_pos").update({ started_colors: next, ...(waiting ? { status: "PRODUCTION" } : {}) }).eq("id", poId);
    if (error) throw new Error(error.message.includes("started_colors") ? "Jalankan migration 0072 (maklon_pos.started_colors) di Supabase dulu." : error.message);
    await logVendorAction(actor, `Mulai Produksi per warna: ${keys.map((k) => k.replace("|", " · ")).join(", ")}`, "maklon_pos", poId);
    return { ok: true, data: undefined };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function advanceMaklonProductionAction(id: string): Promise<void> {
  const vendorId = await requireVendorSession();
  const db = supabaseServer();
  const { data: po } = await db.from("maklon_pos").select("status,mrp_id,vendor_produksi").eq("id", id).single();
  if (!po) return;
  assertSameVendor(vendorId, po.vendor_produksi, "PO Produksi ini");
  let next: string | null = null;
  if (po.status === "FULL_WAITING_MATERIAL" || po.status === "PARTIAL_WAITING_MATERIAL") {
    // Revisi 2026-09-19: tidak boleh lanjut ke produksi kalau ada roll yang sudah diterima tapi code rollnya kosong.
    const { data: invs } = await db.from("raw_material_invoices").select("id").eq("mrp_id", po.mrp_id).eq("destination_vendor", po.vendor_produksi);
    const invIds = (invs ?? []).map((i) => i.id);
    if (invIds.length > 0) {
      const { data: colors } = await db.from("raw_material_invoice_colors").select("id").in("invoice_id", invIds);
      const colorIds = (colors ?? []).map((c) => c.id);
      if (colorIds.length > 0) {
        const { data: rolls } = await db.from("raw_material_invoice_rolls").select("code_roll").in("invoice_color_id", colorIds).not("received_at", "is", null);
        const missing = (rolls ?? []).filter((r) => !r.code_roll || !String(r.code_roll).trim()).length;
        if (missing > 0) throw new Error(`Belum bisa mulai produksi: ${missing} roll yang sudah diterima belum punya code roll.`);
      }
    }
    next = "PRODUCTION";
  }
  else if (po.status === "PRODUCTION") next = "DELIVERY";
  if (next) await db.from("maklon_pos").update({ status: next }).eq("id", id);
  // Mulai produksi per warna (migration 0072): "Mulai Produksi" lama membuka SEMUA warna -- daftar warna dibersihkan (best-effort).
  if (next === "PRODUCTION") await db.from("maklon_pos").update({ started_colors: null }).eq("id", id);
}

/** Tahap 3 skema FOB -- "hidupkan lagi" tabel maklon_invoices (jalur lama per-PO base-fee, sudah
 *  ditutup untuk CMT sejak pindah ke Invoice Vendor per-pcs, lihat app/finance/invoice-maklon/
 *  page.tsx) TAPI KHUSUS PO Produksi FOB (owner 2026-09-27). 1 PO = 1 invoice flat (amount PO itu
 *  sendiri, sudah fix dari Master Data Harga FOB sejak PO dibuat -- TIDAK ada penalty/bonus/
 *  retention seperti jalur lama, semuanya 0). Vendor cuma bisa ajukan SEKALI per PO (dicek lewat
 *  keberadaan baris maklon_invoices untuk maklon_po_id ini, BUKAN lewat maklon_pos.status --
 *  status mentahnya SENGAJA dibiarkan "DELIVERY" terus sampai nanti dibayar, approveMaklonInvoiceAction
 *  TIDAK menyentuhnya, payMaklonInvoiceAction yang akhirnya flip ke FULLY_PAID). */
export async function submitFobMaklonInvoiceAction(maklonPoId: string, note?: string): Promise<void> {
  const actor = await requireVendorSessionWithActor();
  const db = supabaseServer();
  const { data: po, error } = await db
    .from("maklon_pos")
    .select("id,mrp_id,vendor_produksi,amount,entity,status,approved,is_fob")
    .eq("id", maklonPoId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!po) throw new Error("PO Produksi tidak ditemukan.");
  if (po.vendor_produksi !== actor.vendorId) throw new Error("Forbidden: PO ini bukan milik vendor Anda.");
  if (!po.is_fob) throw new Error("PO ini bukan PO Produksi FOB -- ajukan invoice lewat Invoice & Payment (per pcs) seperti biasa.");
  if (!po.approved) throw new Error("PO ini belum disetujui -- tunggu approval selesai dulu.");
  const { data: existing } = await db.from("maklon_invoices").select("id").eq("maklon_po_id", maklonPoId).maybeSingle();
  if (existing) throw new Error("Invoice untuk PO ini sudah pernah diajukan.");
  const id = await nextReadableId("INVMKL");
  const submittedAt = nowIso();
  const { error: insErr } = await db.from("maklon_invoices").insert({
    id,
    maklon_po_id: po.id,
    mrp_id: po.mrp_id,
    vendor_produksi: po.vendor_produksi,
    base_fee: po.amount,
    penalty: 0,
    bonus: 0,
    retention_pct: 0,
    net_amount: po.amount,
    entity: po.entity,
    status: "SUBMITTED",
    note: note?.trim() || "",
    submitted_at: submittedAt,
  });
  if (insErr) throw new Error(insErr.message);
  await logVendorAction(actor, "Ajukan Invoice FOB", "maklon_po", po.id);
  await insertNotification(notif(`Invoice PO Produksi FOB ${po.id} diajukan vendor — menunggu approval Finance`, ["finance"]));
}

export async function approveMaklonInvoiceAction(invoiceId: string): Promise<void> {
  await requireInternalRole(await requireSession(), "finance", "update");
  const db = supabaseServer();
  const { data: inv } = await db.from("maklon_invoices").select("id,vendor_produksi").eq("id", invoiceId).single();
  await db.from("maklon_invoices").update({ status: "APPROVED", approved_at: today() }).eq("id", invoiceId);
  if (inv) await insertNotification(notif(`Invoice maklon ${inv.id} disetujui Finance — menunggu payment`, ["vendorMaklon"], inv.vendor_produksi));
}

export async function payMaklonInvoiceAction(invoiceId: string): Promise<void> {
  await requireInternalRole(await requireSession(), "finance", "update");
  const db = supabaseServer();
  const { data: inv } = await db.from("maklon_invoices").select("id,vendor_produksi,maklon_po_id").eq("id", invoiceId).single();
  if (!inv) return;
  await db.from("maklon_invoices").update({ status: "PAID", paid_at: today() }).eq("id", invoiceId);
  await db.from("maklon_pos").update({ status: "FULLY_PAID" }).eq("id", inv.maklon_po_id);
  await insertNotification(notif(`Invoice maklon ${inv.id} telah dibayar Finance`, ["vendorMaklon"], inv.vendor_produksi));
}

export async function undoProductionGroupDoneAction(groupKey: string): Promise<void> {
  const vendorId = await requireVendorSession();
  const { error } = await supabaseServer().from("production_group_meta").update({ done_at: null }).eq("group_key", groupKey).eq("vendor_produksi", vendorId);
  if (error) throw new Error(error.message);
}

// =========================================================================
// Produksi
// =========================================================================

/** Safety material: tolak roll yang ditahan PPIC atau disematkan ke MRP lain. Mengembalikan true kalau ada roll safety yang dipakai MRP ini. */
async function assertRollSafetyAllows(db: SupabaseClient, codes: string[], mrpId: string, vendorId: string, allowHeld = false): Promise<boolean> {
  if (!isSafetyStockVendor(vendorId) || codes.length === 0) return false;
  const { data: rolls, error } = await db.from("raw_material_invoice_rolls").select("code_roll,invoice_color_id,roll_index").in("code_roll", codes);
  if (error) throw new Error(error.message);
  if (!rolls || rolls.length === 0) return false;
  const { data: colors, error: colErr } = await db.from("raw_material_invoice_colors").select("id,invoice_id,warna,lengan").in("id", Array.from(new Set(rolls.map((r) => r.invoice_color_id as string))));
  if (colErr) throw new Error(colErr.message);
  const invIds = Array.from(new Set((colors ?? []).map((c) => c.invoice_id as string)));
  const [invRes, safetyRes] = await Promise.all([
    db.from("raw_material_invoices").select("id,mrp_id,destination_vendor").in("id", invIds),
    db.from("raw_material_roll_safety").select("invoice_id,warna,lengan,roll_index,target_mrp_id").in("invoice_id", invIds),
  ]);
  if (invRes.error) throw new Error(invRes.error.message);
  // Migration 0103 belum dijalankan = belum ada roll yang diatur.
  if (safetyRes.error && !/could not find the table|does not exist/i.test(safetyRes.error.message)) throw new Error(safetyRes.error.message);
  const colorOf = new Map((colors ?? []).map((c) => [c.id as string, c]));
  const invOf = new Map((invRes.data ?? []).map((i) => [i.id as string, i]));
  const safetyOf = new Map((safetyRes.data ?? []).map((s) => [`${s.invoice_id}|${s.warna}|${s.lengan}|${s.roll_index}`, s]));
  let usesSafety = false;
  for (const code of codes) {
    let blocked = "";
    let allowed = false;
    for (const r of rolls.filter((x) => x.code_roll === code)) {
      const c = colorOf.get(r.invoice_color_id as string);
      const inv = c && invOf.get(c.invoice_id as string);
      if (!c || !inv || inv.destination_vendor !== vendorId) continue;
      const s = safetyOf.get(`${c.invoice_id}|${c.warna}|${c.lengan}|${r.roll_index}`);
      // Roll bertanda safety yang tidak dipatok PPIC boleh dipilih MRP-nya sendiri (jumlahnya dijaga jatah aduan).
      const floating = !!s && !s.target_mrp_id && allowHeld && inv.mrp_id === mrpId;
      if (floating || (s ? s.target_mrp_id === mrpId : inv.mrp_id === mrpId)) {
        allowed = true;
        if (s?.target_mrp_id) usesSafety = true;
        break;
      }
      blocked = s ? (s.target_mrp_id ? `disematkan PPIC ke ${s.target_mrp_id}` : "ditahan PPIC sebagai safety material") : `milik ${inv.mrp_id}`;
    }
    if (!allowed && blocked) throw new Error(`Roll ${code} ${blocked}, jadi tidak bisa di-resting untuk ${mrpId}. Muat ulang halaman.`);
  }
  return usesSafety;
}

/** Sesudah roll bertanda safety di-resting, tandanya dipindah ke roll lain (MRP + warna sama) yang belum bertanda dan belum di-resting,
 *  yang belum datang didahulukan. Jumlah roll stok tetap; code rollnya mengikuti pilihan vendor. */
async function moveHoldsOffRestedRolls(db: SupabaseClient, codes: string[], mrpId: string, vendorId: string): Promise<void> {
  if (codes.length === 0) return;
  try {
    const invRes = await db.from("raw_material_invoices").select("id").eq("mrp_id", mrpId).eq("destination_vendor", vendorId);
    if (invRes.error) throw new Error(invRes.error.message);
    const invIds = (invRes.data ?? []).map((i) => i.id as string);
    if (invIds.length === 0) return;
    const [colorRes, safetyRes] = await Promise.all([
      db.from("raw_material_invoice_colors").select("id,invoice_id,warna,lengan").in("invoice_id", invIds),
      db.from("raw_material_roll_safety").select("*").in("invoice_id", invIds),
    ]);
    if (colorRes.error) throw new Error(colorRes.error.message);
    if (safetyRes.error || (safetyRes.data ?? []).length === 0) return;
    const colors = new Map((colorRes.data ?? []).map((c) => [c.id as string, c]));
    const rollRes = await db.from("raw_material_invoice_rolls").select("invoice_color_id,roll_index,code_roll,received_at").in("invoice_color_id", Array.from(colors.keys()));
    if (rollRes.error) throw new Error(rollRes.error.message);
    const rolls = (rollRes.data ?? []).map((r) => ({ ...r, color: colors.get(r.invoice_color_id as string)! }));
    const keyOf = (invoiceId: string, warna: string, lengan: string, idx: number) => `${invoiceId}|${warna}|${lengan}|${idx}`;
    const rollKey = (r: (typeof rolls)[number]) => keyOf(r.color.invoice_id, r.color.warna, r.color.lengan, r.roll_index);
    const held = new Map((safetyRes.data ?? []).map((s) => [keyOf(s.invoice_id, s.warna, s.lengan, s.roll_index), s]));

    const warnaList = Array.from(new Set(rolls.map((r) => r.color.warna as string)));
    const usedRes = await db.from("production_batches").select("warna,code_roll").eq("vendor_produksi", vendorId).in("warna", warnaList).not("code_roll", "is", null);
    if (usedRes.error) throw new Error(usedRes.error.message);
    const used = new Set((usedRes.data ?? []).map((b) => `${b.warna}|${b.code_roll}`));
    const free = rolls
      .filter((r) => !held.has(rollKey(r)) && !(r.code_roll && used.has(`${r.color.warna}|${r.code_roll}`)))
      .sort((a, b) => Number(!!a.received_at) - Number(!!b.received_at));

    for (const rested of rolls.filter((r) => r.code_roll && codes.includes(r.code_roll as string))) {
      const hold = held.get(rollKey(rested));
      if (!hold || hold.target_mrp_id) continue;
      while (free.length > 0) {
        const at = free.findIndex((r) => r.color.warna === rested.color.warna);
        if (at < 0) break;
        const [next] = free.splice(at, 1);
        // insert (bukan upsert): kalau roll itu baru saja ditandai proses lain, pakai roll berikutnya.
        const ins = await db.from("raw_material_roll_safety").insert({ ...hold, invoice_id: next.color.invoice_id, warna: next.color.warna, lengan: next.color.lengan, roll_index: next.roll_index });
        if (ins.error) continue;
        await db.from("raw_material_roll_safety").delete().match({ invoice_id: hold.invoice_id, warna: hold.warna, lengan: hold.lengan, roll_index: hold.roll_index });
        break;
      }
    }
  } catch (e) {
    // Resting sudah tersimpan; yang meleset hanya letak tanda stok, jadi tidak digagalkan.
    console.error("Gagal memindahkan tanda stok roll:", e);
  }
}

export type SafetyRollRef = { invoiceId: string; warna: string; lengan: Lengan; rollIndex: number };
export type SafetyOpts = { targetMrpId?: string; reason?: string; lengan?: Lengan; perRoll?: { size: string; qty: number }[] };

const SAFETY_MIGRATION_MISSING = "Jalankan migration 0103 (raw_material_roll_safety) dan 0105 (roll_safety_effect) di Supabase dulu.";

/** Naik/turunkan kebutuhan satu grup warna·lengan MRP (total, roll, dan per size). */
async function adjustLenganGroup(db: SupabaseClient, groupId: string, rolls: number, sizes: Map<string, number>, undo: UndoStep[]): Promise<void> {
  const { data: group, error } = await db.from("lengan_groups").select("total_qty,roll_estimate").eq("id", groupId).maybeSingle();
  if (error) throw new Error(`Gagal membaca kebutuhan warna: ${error.message}`);
  if (!group) return;
  const pcs = Array.from(sizes.values()).reduce((a, q) => a + q, 0);
  mustWrite(
    await db.from("lengan_groups").update({ total_qty: Math.max(0, Number(group.total_qty) + pcs), roll_estimate: Math.max(0, Math.round((Number(group.roll_estimate) + rolls) * 1000) / 1000) }).eq("id", groupId),
    "Gagal memperbarui kebutuhan warna"
  );
  undo.push(async () => {
    await db.from("lengan_groups").update({ total_qty: group.total_qty, roll_estimate: group.roll_estimate }).eq("id", groupId);
  });
  const { data: rows, error: sizeErr } = await db.from("lengan_group_sizes").select("id,size,qty").eq("lengan_group_id", groupId);
  if (sizeErr) throw new Error(`Gagal membaca size warna: ${sizeErr.message}`);
  for (const [size, delta] of sizes) {
    let left = delta;
    const mine = (rows ?? []).filter((r) => r.size === size);
    for (const r of mine) {
      if (left === 0) break;
      const next = Math.max(0, Number(r.qty) + left);
      left -= next - Number(r.qty);
      mustWrite(await db.from("lengan_group_sizes").update({ qty: next }).eq("id", r.id), "Gagal memperbarui size warna");
      undo.push(async () => {
        await db.from("lengan_group_sizes").update({ qty: r.qty }).eq("id", r.id);
      });
    }
    if (mine.length === 0 && left > 0) {
      mustWrite(await db.from("lengan_group_sizes").insert({ lengan_group_id: groupId, size, qty: left }), "Gagal menambah size warna");
      undo.push(async () => {
        await db.from("lengan_group_sizes").delete().eq("lengan_group_id", groupId).eq("size", size);
      });
    }
  }
}

/** Safety material / stok roll (owner 2026-12-16). HOLD = jadikan stok: rasio, target, dan PO Produksi MRP asal turun. ASSIGN = tambahkan ke MRP tujuan
 *  dengan rasio baru (target dan PO Produksi tujuan naik; pesanan bahan tidak berubah). RELEASE = kembalikan ke MRP asal. */
export async function setRollSafetyAction(items: SafetyRollRef[], mode: "HOLD" | "ASSIGN" | "RELEASE", opts: SafetyOpts = {}): Promise<ActionResult<string>> {
  return toActionResultKeepAuth(async () => {
    const actor = await requireInternalRoleWithActor("ppic", "update");
    const db = supabaseServer();
    if (items.length === 0) throw new Error("Belum ada roll yang dipilih.");
    const target = (opts.targetMrpId ?? "").trim();
    const reason = (opts.reason ?? "").trim();
    const lengan = opts.lengan;
    const perRoll = (opts.perRoll ?? []).map((x) => ({ size: x.size, qty: Math.round(Number(x.qty) || 0) })).filter((x) => x.qty > 0);
    if (mode === "HOLD" && !reason) throw new Error("Isi alasannya.");
    if (mode === "ASSIGN" && (!target || (lengan !== "PENDEK" && lengan !== "PANJANG"))) throw new Error("Pilih MRP tujuan dan lengannya.");
    if (mode === "ASSIGN" && perRoll.length === 0) throw new Error("Isi rasio (pcs per roll per size).");
    const probe = await db.from("raw_material_roll_safety").select("effect").limit(1);
    if (probe.error) throw new Error(SAFETY_MIGRATION_MISSING);

    const snap = await getFlowSnapshot();
    const rolls = items.map((it) => {
      const inv = snap.invoices.find((i) => i.id === it.invoiceId);
      const colorKey = `${it.warna}|${it.lengan}`;
      const c = inv?.colorEntries.find((x) => x.warna === it.warna && x.lengan === it.lengan);
      if (!inv || !c || !(it.rollIndex >= 0 && it.rollIndex < c.rolls.length)) throw new Error("Roll tidak ditemukan. Muat ulang halaman.");
      if (!isSafetyStockVendor(inv.destinationVendor)) throw new Error("Safety material baru berlaku untuk Konveksi Makassar.");
      const codeRoll = inv.rollReceipts[colorKey]?.[it.rollIndex]?.codeRoll ?? inv.rollArrivals[colorKey]?.[it.rollIndex]?.codeRoll;
      if (codeRoll && snap.productionBatches.some((b) => b.vendorProduksi === inv.destinationVendor && b.warna === it.warna && b.codeRoll === codeRoll))
        throw new Error(`Roll ${codeRoll} sudah di-resting, tidak bisa diatur lagi.`);
      return { it, inv };
    });
    const vendorId = rolls[0].inv.destinationVendor;
    if (rolls.some((r) => r.inv.destinationVendor !== vendorId)) throw new Error("Pilih roll dari satu vendor saja.");

    const keyOf = (invoiceId: string, warna: string, len: string, idx: number) => `${invoiceId}|${warna}|${len}|${idx}`;
    const stored = await db.from("raw_material_roll_safety").select("*").in("invoice_id", Array.from(new Set(rolls.map((r) => r.inv.id))));
    if (stored.error) throw new Error(stored.error.message);
    const storedOf = new Map((stored.data ?? []).map((s) => [keyOf(s.invoice_id, s.warna, s.lengan, s.roll_index), s]));

    const poOf = (mrpId: string) =>
      snap.maklonPOs.filter((p) => p.mrpId === mrpId && p.vendorProduksi === vendorId && !p.isFob).sort((a, b) => b.qty - a.qty)[0];
    if (mode === "ASSIGN") {
      const po = poOf(target);
      if (!po || !(po.approved || po.earlyRelease) || po.closedAt) throw new Error(`${target} tidak punya PO Produksi aktif di vendor ini.`);
      const done = snap.productionGroupMeta.find(
        (g) => g.mrpId === target && g.vendorProduksi === vendorId && g.lengan === lengan && (g.doneAt || g.fgConfirmedAt) && rolls.some((r) => r.it.warna === g.warna)
      );
      if (done) throw new Error(`${done.warna} · ${done.lengan} di ${target} sudah "Selesai Produksi", tidak bisa ditambah roll.`);
    }

    // Aduan pola semua MRP yang terlibat, beserta roll yang sudah di-resting.
    const mrpIds = new Set<string>(rolls.map((r) => r.inv.mrpId));
    for (const s of stored.data ?? []) {
      const t = (s.effect as StockEffect | null)?.target;
      if (t) mrpIds.add(t.mrpId);
    }
    if (mode === "ASSIGN") mrpIds.add(target);
    const aduan = (await Promise.all(Array.from(mrpIds).map(async (id) => (await fetchAduanRowsForMrp(db, id)).map((a) => ({ ...a, mrpId: id }))))).flat();
    const rested = await db.from("production_batches").select("aduan_row_id,qty_roll").in("aduan_row_id", aduan.map((a) => a.id));
    if (rested.error) throw new Error(rested.error.message);
    const state = new Map<string, AduanCutRow>(
      aduan.map((a) => [
        a.id,
        { id: a.id, qtyRoll: a.qtyRoll, qty: a.qty, sizes: a.sizes, rib: a.ribAllocatedRoll, rested: (rested.data ?? []).filter((b) => b.aduan_row_id === a.id).reduce((s, b) => s + (Number(b.qty_roll) || 0), 0) },
      ])
    );
    const stateOf = (list: typeof aduan) => list.map((a) => state.get(a.id)!);
    const applyCuts = (cuts: AduanCut[]) => {
      for (const c of cuts) state.set(c.id, applyAduanCutToRows([state.get(c.id)!], [c])[0]);
    };
    const groupIdOf = (rowId: string) => aduan.find((a) => a.id === rowId)!.lenganGroupId;

    const cutsOut: AduanCut[] = [];
    const cutsBack: AduanCut[] = [];
    const groupDelta = new Map<string, { rolls: number; sizes: Map<string, number> }>();
    const addGroup = (groupId: string, sign: 1 | -1, n: number, sizes: { size: string; qty: number }[]) => {
      const g = groupDelta.get(groupId) ?? { rolls: 0, sizes: new Map<string, number>() };
      g.rolls += sign * n;
      for (const x of sizes) g.sizes.set(x.size, (g.sizes.get(x.size) ?? 0) + sign * x.qty);
      groupDelta.set(groupId, g);
    };
    const poDelta = new Map<string, { pcs: number; amount: number }>();
    const mrpDelta = new Map<string, number>();
    const addPo = (mrpId: string, poId: string | undefined, pcs: number, amount: number) => {
      mrpDelta.set(mrpId, (mrpDelta.get(mrpId) ?? 0) + pcs);
      if (!poId) return;
      const d = poDelta.get(poId) ?? { pcs: 0, amount: 0 };
      poDelta.set(poId, { pcs: d.pcs + pcs, amount: d.amount + amount });
    };

    const effects = new Map<string, StockEffect>();
    for (const { it, inv } of rolls) {
      const key = keyOf(it.invoiceId, it.warna, it.lengan, it.rollIndex);
      const effect: StockEffect = { ...((storedOf.get(key)?.effect as StockEffect | null) ?? {}) };

      // 1. Cabut dari MRP tujuan lama (dikembalikan, ditahan lagi, atau dipindah).
      if (effect.target) {
        const t = effect.target;
        const sameWarna = aduan.filter((a) => a.mrpId === t.mrpId && a.vendor === vendorId && a.warna === it.warna);
        const order = [...sameWarna.filter((a) => a.id === t.aduanRowId), ...sameWarna.filter((a) => a.id !== t.aduanRowId && isStockKode(a.kode))];
        const cuts = planRollCut(stateOf(order), stateOf(sameWarna.filter((a) => !order.includes(a))));
        if (cuts.reduce((s, c) => s + c.rolls, 0) < 1 - 1e-6) throw new Error(`Jatah ${it.warna} di ${t.mrpId} sudah terpakai semua oleh resting, roll tidak bisa dicabut.`);
        applyCuts(cuts);
        cutsOut.push(...cuts);
        for (const c of cuts) addGroup(groupIdOf(c.id), -1, c.rolls, c.sizes);
        const pcs = cuts.reduce((s, c) => s + c.pcs, 0);
        addPo(t.mrpId, t.poId, -pcs, -Math.round(pcs * t.rate));
        delete effect.target;
      }

      // 2. Keluarkan dari MRP asal (sekali saja), atau kembalikan.
      if (mode !== "RELEASE" && !effect.origin) {
        const mine = aduan.filter((a) => a.mrpId === inv.mrpId && a.vendor === vendorId && a.warna === it.warna && !isStockKode(a.kode));
        const cuts = planRollCut(stateOf(mine.filter((a) => a.lengan === it.lengan)), stateOf(mine.filter((a) => a.lengan !== it.lengan)));
        applyCuts(cuts);
        cutsOut.push(...cuts);
        const withGroup = cuts.map((c) => ({ ...c, groupId: groupIdOf(c.id) }));
        for (const c of withGroup) addGroup(c.groupId, -1, c.rolls, c.sizes);
        const po = poOf(inv.mrpId);
        const pcs = cuts.reduce((s, c) => s + c.pcs, 0);
        const amount = po && po.qty > 0 ? Math.round((po.amount / po.qty) * pcs) : 0;
        addPo(inv.mrpId, po?.id, -pcs, -amount);
        effect.origin = { cuts: withGroup, poId: po?.id, pcs, amount };
      } else if (mode === "RELEASE" && effect.origin) {
        const o = effect.origin;
        cutsBack.push(...o.cuts);
        for (const c of o.cuts) addGroup(c.groupId, 1, c.rolls, c.sizes);
        addPo(inv.mrpId, o.poId, o.pcs, o.amount);
        delete effect.origin;
      }
      effects.set(key, effect);
    }

    // 3. Tambahkan ke MRP tujuan: satu baris aduan STOK per warna dengan rasio baru.
    const newRows: { id: string; groupId: string; warna: string; kode: string; n: number; sizes: { size: string; qty: number }[]; createGroup: boolean }[] = [];
    const targetDetail = mode === "ASSIGN" ? snap.mrpDetails.find((d) => d.mrp.id === target) : undefined;
    if (mode === "ASSIGN") {
      const po = poOf(target)!;
      const { data: hm, error: hmErr } = await db.from("harga_maklon").select("*");
      if (hmErr) throw new Error(hmErr.message);
      const hargaMaklon: HargaMaklonRow[] = (hm ?? []).map((r) => ({
        id: r.id, kodeVendor: r.kode_vendor, namaVendor: r.nama_vendor, tipeLengan: r.tipe_lengan, jenisHarga: r.jenis_harga,
        kapasitasMin: r.kapasitas_min ?? undefined, kapasitasMax: r.kapasitas_max ?? undefined, harga: Number(r.harga),
      }));
      const kodes = aduan.filter((a) => a.mrpId === target).map((a) => a.kode);
      for (const warna of Array.from(new Set(rolls.map((r) => r.it.warna)))) {
        const mine = rolls.filter((r) => r.it.warna === warna);
        const n = mine.length;
        const sizes = perRoll.map((x) => ({ size: x.size, qty: x.qty * n }));
        const id = await nextReadableId("AD");
        const group = targetDetail?.lenganGroups.find((g) => g.warna === warna && g.lengan === lengan);
        const groupId = group?.id ?? `${target}-stok-${id}`;
        const kode = nextStockKode(kodes);
        kodes.push(kode);
        newRows.push({ id, groupId, warna, kode, n, sizes, createGroup: !group });
        addGroup(groupId, 1, n, sizes);
        const pcs = sizes.reduce((s, x) => s + x.qty, 0);
        const rate = hargaMaklonRate(hargaMaklon, vendorId, lengan!, po.qty + pcs) || (po.qty > 0 ? po.amount / po.qty : 0);
        addPo(target, po.id, pcs, Math.round(pcs * rate));
        for (const r of mine) {
          const key = keyOf(r.it.invoiceId, r.it.warna, r.it.lengan, r.it.rollIndex);
          effects.set(key, { ...effects.get(key), target: { mrpId: target, aduanRowId: id, poId: po.id, rate } });
        }
      }
    }

    const undo: UndoStep[] = [];
    try {
      for (const row of newRows) {
        if (row.createGroup) {
          const kategori = targetDetail?.lenganGroups.find((g) => g.warna === row.warna)?.kategori || targetDetail?.lenganGroups[0]?.kategori || targetDetail?.mrp.kategori || null;
          mustWrite(
            await db.from("lengan_groups").insert({ id: row.groupId, mrp_id: target, warna: row.warna, lengan, total_qty: 0, rib_kg: 0, kerah_kg: 0, manset_kg: 0, roll_estimate: 0, vendor_default: vendorId, kategori, sent_to_po_at: new Date().toISOString() }),
            "Gagal membuat warna di MRP tujuan"
          );
          undo.push(async () => {
            await db.from("lengan_groups").delete().eq("id", row.groupId);
          });
        }
        mustWrite(
          await db.from("aduan_pola_rows").insert({ id: row.id, lengan_group_id: row.groupId, mrp_id: target, warna: row.warna, lengan, kode: row.kode, qty_roll: row.n, qty: row.sizes.reduce((s, x) => s + x.qty, 0), vendor: vendorId, rib_allocated_roll: row.n }),
          "Gagal membuat aduan stok"
        );
        undo.push(async () => {
          await db.from("aduan_pola_sizes").delete().eq("aduan_row_id", row.id);
          await db.from("aduan_pola_rows").delete().eq("id", row.id);
        });
        mustWrite(await db.from("aduan_pola_sizes").insert(row.sizes.map((s) => ({ aduan_row_id: row.id, size: s.size, qty: s.qty }))), "Gagal menulis rasio stok");
      }
      const back = mergeCuts(cutsBack);
      await writeAduanCut(db, back, 1);
      undo.push(() => writeAduanCut(db, back, -1));
      const out = mergeCuts(cutsOut);
      await writeAduanCut(db, out, -1);
      undo.push(() => writeAduanCut(db, out, 1));
      for (const [groupId, d] of groupDelta) await adjustLenganGroup(db, groupId, d.rolls, d.sizes, undo);
      for (const [poId, d] of poDelta) {
        const { data: po, error } = await db.from("maklon_pos").select("qty,amount").eq("id", poId).maybeSingle();
        if (error) throw new Error(`Gagal membaca PO Produksi: ${error.message}`);
        if (!po) continue;
        mustWrite(await db.from("maklon_pos").update({ qty: Math.max(0, Number(po.qty) + d.pcs), amount: Math.max(0, Math.round(Number(po.amount) + d.amount)) }).eq("id", poId), "Gagal memperbarui PO Produksi");
        undo.push(async () => {
          await db.from("maklon_pos").update({ qty: po.qty, amount: po.amount }).eq("id", poId);
        });
      }

      const at = new Date().toISOString();
      for (const { it } of rolls) {
        const key = keyOf(it.invoiceId, it.warna, it.lengan, it.rollIndex);
        const match = { invoice_id: it.invoiceId, warna: it.warna, lengan: it.lengan, roll_index: it.rollIndex };
        const before = storedOf.get(key);
        if (mode === "RELEASE") mustWrite(await db.from("raw_material_roll_safety").delete().match(match), "Gagal mengembalikan roll");
        else
          mustWrite(
            await db.from("raw_material_roll_safety").upsert(
              { ...match, target_mrp_id: mode === "ASSIGN" ? target : null, reason: reason || before?.reason || null, updated_by: actor.actorName, updated_at: at, effect: effects.get(key) ?? {} },
              { onConflict: "invoice_id,warna,lengan,roll_index" }
            ),
            "Gagal menyimpan stok roll"
          );
        undo.push(async () => {
          if (before) await db.from("raw_material_roll_safety").upsert(before, { onConflict: "invoice_id,warna,lengan,roll_index" });
          else await db.from("raw_material_roll_safety").delete().match(match);
        });
      }
    } catch (e) {
      await runUndo(undo);
      throw new Error(`Perubahan stok TIDAK disimpan (data dikembalikan): ${e instanceof Error ? e.message : String(e)}`);
    }

    // Baris STOK yang sudah kosong dibuang supaya tidak tampil sebagai aduan 0 roll.
    const emptied = aduan.filter((a) => isStockKode(a.kode) && (state.get(a.id)?.qtyRoll ?? 1) <= 0 && !(rested.data ?? []).some((b) => b.aduan_row_id === a.id));
    for (const a of emptied) {
      await db.from("aduan_pola_sizes").delete().eq("aduan_row_id", a.id);
      await db.from("aduan_pola_rows").delete().eq("id", a.id);
      if (a.lenganGroupId.includes("-stok-")) {
        const { count } = await db.from("aduan_pola_rows").select("id", { count: "exact", head: true }).eq("lengan_group_id", a.lenganGroupId);
        if (!count) {
          await db.from("lengan_group_sizes").delete().eq("lengan_group_id", a.lenganGroupId);
          await db.from("lengan_groups").delete().eq("id", a.lenganGroupId);
        }
      }
    }

    const fmt = (n: number) => Math.abs(Math.round(n)).toLocaleString("id-ID");
    const perMrp = Array.from(mrpDelta, ([mrpId, pcs]) => (pcs === 0 ? `${mrpId} tetap` : `${mrpId} ${pcs > 0 ? "naik" : "turun"} ${fmt(pcs)} pcs`)).join(", ");
    const summary = Array.from(rolls.reduce((m, r) => m.set(r.it.warna, (m.get(r.it.warna) ?? 0) + 1), new Map<string, number>()), ([w, n]) => `${w} ${n} roll`).join(", ");
    const head =
      mode === "HOLD" ? `PPIC menjadikan roll sebagai stok (jangan diproduksi): ${summary}. Alasan: ${reason}.`
      : mode === "ASSIGN" ? `PPIC menambahkan roll stok ke ${target} (${lengan}): ${summary}.`
      : `PPIC mengembalikan roll stok ke MRP asal: ${summary}.`;
    const text = perMrp ? `${head} Target dan PO Produksi: ${perMrp}.` : head;
    await logInternalAction(actor, text, "raw_material_roll_safety", target || rolls[0].it.invoiceId);
    await insertNotification(notif(text, ["vendorMaklon", "procurement"], vendorId));
    return text;
  });
}

export async function startProductionBatchAction(input: { mrpId: string; aduanRowId: string; qtyRoll: number; gramasi: number; restingAt: string; codeRoll?: string }): Promise<void> {
  const vendorId = await requireVendorSession();
  if (!(input.gramasi > 0)) throw new Error("Gramasi wajib diisi sebelum Resting.");
  const db = supabaseServer();
  const { data: aduanRow } = await db.from("aduan_pola_rows").select("vendor,kode,warna,lengan").eq("id", input.aduanRowId).single();
  if (!aduanRow) throw new Error("Baris Aduan Pola tidak ditemukan.");
  assertSameVendor(vendorId, aduanRow.vendor, "Baris Aduan Pola ini");
  if (input.codeRoll?.trim()) {
    await assertRollCodesOwnedByVendor(db, [input.codeRoll.trim()], vendorId);
    await assertRollSafetyAllows(db, [input.codeRoll.trim()], input.mrpId, vendorId);
  }
  const id = await nextReadableId("BATCH");
  const { error } = await db.from("production_batches").insert({
    id,
    mrp_id: input.mrpId,
    vendor_produksi: aduanRow.vendor,
    aduan_row_id: input.aduanRowId,
    kode: aduanRow.kode,
    warna: aduanRow.warna,
    lengan: aduanRow.lengan,
    qty_roll: input.qtyRoll,
    gramasi: input.gramasi,
    resting_at: input.restingAt,
    created_at: today(),
    code_roll: input.codeRoll ?? null,
  });
  if (error) throw new Error(error.message);
}

/** PERFORMA (owner-reported: tombol "Resting" freeze tanpa tanda apa pun kalau user isi banyak
 *  roll sekaligus -- submitResting di production-cutting-tab.tsx dulu memanggil
 *  startProductionBatchAction SATU PER SATU dengan `await` berurutan, jadi N roll = N round-trip
 *  client<->server BERURUTAN sebelum tombolnya "selesai"). Pengganti: SEMUA baris di-insert dalam
 *  SATU pemanggilan Server Action (masih N query ke DB, tapi cuma 1 round-trip browser<->server) --
 *  pola sama seperti updateBatchesToCuttingAction (dulu juga per-baris, disatukan untuk alasan
 *  sama). Mengembalikan ProductionBatch yang baru dibuat (lengkap, termasuk id readable-nya) supaya
 *  store.ts bisa nge-patch LANGSUNG ke state (pola sama updateBatchToCuttingAction/sendPoToFinance)
 *  tanpa menunggu backgroundRefresh (snapshot 32-tabel) untuk baris ini muncul. */
export async function startProductionBatchesAction(input: {
  mrpId: string;
  restingAt: string;
  lines: { aduanRowId: string; gramasi: number; codeRoll?: string; setting?: string }[];
}): Promise<ActionResult<ProductionBatch[]>> {
  // Alasan gagal dikembalikan sebagai nilai (bukan throw) -- di production Next.js menyembunyikan
  // pesan Error dari Server Action ("Minified React error #441"), lihat action-result.ts.
  return toActionResult(() => startProductionBatchesImpl(input));
}

async function startProductionBatchesImpl(input: {
  mrpId: string;
  restingAt: string;
  lines: { aduanRowId: string; gramasi: number; codeRoll?: string; setting?: string }[];
}): Promise<ProductionBatch[]> {
  const actor = await requireVendorSessionWithActor();
  // Gramasi dan Setting wajib untuk setiap roll (Produksi 2026-10-28); UI sudah menahan tombol Resting, ini penjaga server.
  if (input.lines.some((l) => !(l.gramasi > 0) || !l.setting?.trim())) {
    throw new Error("Gramasi dan Setting wajib diisi untuk setiap roll sebelum Resting.");
  }
  const db = supabaseServer();
  const createdAt = today();
  const created: ProductionBatch[] = [];
  // Satu roll fisik (code_roll) hanya boleh di-resting SEKALI -- kalau dua tim memilih roll yang sama dari layar
  // yang sama-sama belum diperbarui, yang kedua ditolak di sini (indeks unik migration 0067 = jaring terakhir).
  const rollCodes = input.lines.map((l) => l.codeRoll?.trim()).filter((c): c is string => !!c);
  if (new Set(rollCodes.map((c) => c.toLowerCase())).size !== rollCodes.length) throw new Error("Ada roll yang sama dua kali di daftar Resting.");
  await assertRollCodesOwnedByVendor(db, rollCodes, actor.vendorId);
  const usesSafety = await assertRollSafetyAllows(db, rollCodes, input.mrpId, actor.vendorId, true);
  if (rollCodes.length > 0) {
    const { data: used } = await db.from("production_batches").select("code_roll").in("code_roll", rollCodes);
    if (used && used.length > 0) {
      throw new Error(`Roll ${used.map((u) => u.code_roll).join(", ")} sudah di-resting (kemungkinan oleh anggota tim lain barusan). Data terbaru sudah dimuat -- pilih roll lain.`);
    }
  }
  // Jatah roll per baris aduan (2026-11-29, owner: "saling mengunci supaya tidak ada miss data"): roll belum terikat ke kode aduan mana pun sampai di-Resting,
  // lalu terkunci ke kode itu. Jumlah roll yang sudah di-Resting ke satu baris aduan + yang baru masuk tidak boleh melebihi jumlah roll baris itu di Aduan Pola.
  // Dicek SEBELUM ada batch yang dibuat. Sebelumnya batas ini hanya dijaga di layar.
  const quotaRowIds = Array.from(new Set(input.lines.map((l) => l.aduanRowId)));
  if (quotaRowIds.length > 0) {
    const [{ data: quotaRows }, { data: quotaUsed }] = await Promise.all([
      db.from("aduan_pola_rows").select("id,kode,warna,qty_roll").in("id", quotaRowIds),
      db.from("production_batches").select("aduan_row_id,qty_roll").in("aduan_row_id", quotaRowIds),
    ]);
    for (const q of quotaRows ?? []) {
      const quota = Math.ceil(Number(q.qty_roll) || 0);
      const used = (quotaUsed ?? []).filter((b) => b.aduan_row_id === q.id).reduce((s, b) => s + (Number(b.qty_roll) || 0), 0);
      const adding = input.lines.filter((l) => l.aduanRowId === q.id).length;
      if (used + adding > quota) {
        throw new Error(
          `Jatah roll aduan ${q.kode} (${q.warna}) hanya ${quota} roll: sudah di-resting ${used}, tidak bisa menambah ${adding} roll lagi. Muat ulang halaman, lalu pilih kode aduan lain atau kurangi jumlah roll.`
        );
      }
    }
  }
  const rollbackCreated = async () => {
    if (created.length > 0) await db.from("production_batches").delete().in("id", created.map((c) => c.id));
  };
  for (const line of input.lines) {
    const { data: aduanRow } = await db.from("aduan_pola_rows").select("vendor,kode,warna,lengan").eq("id", line.aduanRowId).single();
    if (!aduanRow) throw new Error("Baris Aduan Pola tidak ditemukan.");
    if (aduanRow.vendor !== actor.vendorId) {
      await rollbackCreated();
      throw new Error("Baris Aduan Pola ini bukan milik vendor Anda.");
    }
    const id = await nextReadableId("BATCH");
    const { error } = await db.from("production_batches").insert({
      id,
      mrp_id: input.mrpId,
      vendor_produksi: aduanRow.vendor,
      aduan_row_id: line.aduanRowId,
      kode: aduanRow.kode,
      warna: aduanRow.warna,
      lengan: aduanRow.lengan,
      qty_roll: 1,
      gramasi: line.gramasi,
      resting_at: input.restingAt,
      created_at: createdAt,
      code_roll: line.codeRoll ?? null,
      setting: line.setting!.trim(),
    });
    if (error) {
      // Gagal di tengah daftar: batalkan yang sudah terlanjur dibuat di panggilan ini (jangan tinggalkan separuh jadi).
      await rollbackCreated();
      if (/production_batches_code_roll_uniq|duplicate key/i.test(error.message)) {
        throw new Error("Roll ini baru saja di-resting oleh anggota tim lain. Data terbaru sudah dimuat -- pilih roll lain.");
      }
      if (/setting/i.test(error.message)) {
        throw new Error(
          'Kolom "Setting" belum ada di database (migration 0048 belum dijalankan). Kosongkan isian Setting lalu klik Resting lagi, atau minta admin menjalankan migration 0048.'
        );
      }
      throw new Error(error.message);
    }
    created.push({
      id,
      mrpId: input.mrpId,
      vendorProduksi: aduanRow.vendor,
      aduanRowId: line.aduanRowId,
      kode: aduanRow.kode,
      warna: aduanRow.warna,
      lengan: aduanRow.lengan,
      qtyRoll: 1,
      gramasi: line.gramasi,
      restingAt: input.restingAt,
      createdAt,
      codeRoll: line.codeRoll,
      setting: line.setting?.trim() || undefined,
    });
  }
  // Roll safety dipakai MRP yang bahannya sendiri belum diterima: PO Produksinya ikut masuk produksi, hanya untuk warna yang di-resting.
  if (usesSafety && created.length > 0) {
    const { data: po } = await db.from("maklon_pos").select("id,status").eq("mrp_id", input.mrpId).eq("vendor_produksi", actor.vendorId).maybeSingle();
    if (po && (po.status === "FULL_WAITING_MATERIAL" || po.status === "PARTIAL_WAITING_MATERIAL")) {
      await db.from("maklon_pos").update({ status: "PRODUCTION" }).eq("id", po.id);
      await db.from("maklon_pos").update({ started_colors: Array.from(new Set(created.map((c) => `${c.warna}|${c.lengan}`))) }).eq("id", po.id);
    }
  }
  await moveHoldsOffRestedRolls(db, rollCodes, input.mrpId, actor.vendorId);
  await stampActor(db, "production_batches", created.map((c) => c.id), { resting_by: actor.actorLabel });
  if (created.length > 0) await logVendorAction(actor, `Mulai Resting ${created.length} roll (${input.mrpId})`, "production_batches", created.map((c) => c.id).join(","));
  return created.map((c) => ({ ...c, restingBy: actor.actorLabel }));
}

/** Item 14 (feedback batch 2026-09-10, owner: "Tambahkan fitur untuk bisa edit hasil input ulang
 *  (takutnya salah isi jam resting atau qty cutting)") -- edit `resting_at` batch yang sudah ada,
 *  dipanggil dari modal "Input/Perbaiki Hasil Cutting" (production-cutting-tab.tsx) saat dibuka
 *  dalam mode edit untuk 1 SESI RESTING ("Part") sekaligus, karena semua batch di sesi itu selalu
 *  berbagi satu resting_at yang sama (restingSessionGroups, lib/mrp/derive.ts). Gating SAMA
 *  seperti updateBatchToCuttingAction (blocked kalau grup warna/lengan-nya sudah "Selesai Produksi"
 *  Final -- production_group_meta.done_at) -- resting_at ikut jadi basis durasi resting/status
 *  tepat waktu yang dikunci di tahap itu, jadi tidak boleh diubah lagi setelahnya. */
export async function updateBatchRestingAtAction(batchIds: string[], restingAt: string): Promise<void> {
  const vendorId = await requireVendorSession();
  if (batchIds.length === 0) return;
  const db = supabaseServer();
  await assertBatchesOwnedByVendor(db, batchIds, vendorId);
  const { data: batchRows } = await db.from("production_batches").select("id,mrp_id,vendor_produksi,warna,lengan").in("id", batchIds);
  for (const batchRow of batchRows ?? []) {
    const groupKey = `${batchRow.mrp_id}|${batchRow.warna}|${batchRow.lengan}`;
    const { data: meta } = await db.from("production_group_meta").select("done_at").eq("group_key", groupKey).eq("vendor_produksi", batchRow.vendor_produksi).maybeSingle();
    if (meta?.done_at) {
      throw new Error(
        `Grup ${batchRow.warna} · ${batchRow.lengan} sudah "Selesai Produksi" (Final Produksi) -- tanggal/jam resting tidak bisa diedit lagi. Buka kunci dulu di tab Final Produksi ("Buka kunci ↺") kalau memang perlu.`
      );
    }
  }
  const { error } = await db.from("production_batches").update({ resting_at: restingAt }).in("id", batchIds);
  if (error) throw new Error(error.message);
}

/** Item revisi 2026-09-08 (owner: input FG "seperti sebelumnya" -- per size, terakumulasi ke
 *  target, tiap "Simpan progres" tercatat ke riwayat) -- dipanggil dari saveFgProgressAction DAN
 *  closeProductionBatchAction supaya SEMUA jalur simpan (per-roll manual maupun quick-fill by
 *  size di level grup) sama-sama tercatat ke ProductionResult (dibaca FgProgressHistory di
 *  production-result-panel.tsx, tidak diubah).
 *
 *  KENAPA DELTA, bukan insert `newSizeQty` apa adanya: cumulativeSizeQtyForGroup (progress bar,
 *  target reject, HPP) MENJUMLAHKAN SEMUA baris production_results kind FG per groupKey -- kalau
 *  tiap "Simpan progres" insert FULL qty, lalu roll itu akhirnya ditutup dan insert FULL qty lagi,
 *  angkanya dobel. `batch.fg_logged_snapshot` (migration 0022) adalah baseline "apa yang sudah
 *  tercatat ke riwayat" per roll -- cuma SELISIH (positif = baris "Roll X", negatif = baris "Roll X (koreksi)") sejak baseline itu yang di-log
 *  sebagai baris baru, lalu baseline di-update ke `newSizeQty`.
 *
 *  Note format HARUS PERSIS `"Roll " + (codeRoll ?? batchId)` (sama utk delta antara maupun
 *  final) -- isRollClosureResult (derive.ts) mengecualikan baris dgn prefix ini dari pool
 *  shippable "Isi Koli" (fix PR #37: roll yang belum ditutup tidak boleh kelihatan shippable).
 *  Baris ini TETAP ikut kehitung di cumulativeSizeQtyForGroup (progress bar/reject) -- basis
 *  shippable roll murni ProductionBatch.closedAt, tidak disentuh di sini. */
async function logFgProgressDelta(
  db: SupabaseClient,
  batch: { id: string; mrp_id: string; vendor_produksi: string; warna: string; lengan: string; code_roll: string | null; fg_logged_snapshot: Record<string, number> | null },
  newSizeQty: Record<string, number>
): Promise<void> {
  const baseline = batch.fg_logged_snapshot ?? {};
  const sizes = new Set([...Object.keys(baseline), ...Object.keys(newSizeQty)]);
  const allDeltas = Array.from(sizes)
    .map((size) => [size, (newSizeQty[size] ?? 0) - (baseline[size] ?? 0)] as const)
    .filter(([, delta]) => delta !== 0);

  if (allDeltas.length > 0) {
    const groupKey = `${batch.mrp_id}|${batch.warna}|${batch.lengan}`;
    const { data: maklon } = await db.from("maklon_pos").select("id").eq("mrp_id", batch.mrp_id).eq("vendor_produksi", batch.vendor_produksi).order("id").limit(1).maybeSingle();
    const rollNote = `Roll ${batch.code_roll ?? batch.id}`;
    // Kenaikan dicatat sebagai baris "Roll X"; koreksi TURUN (2026-10-24) dicatat sebagai baris "Roll X (koreksi)" ber-qty negatif --
    // pola sama editRollFgAction. Dulu koreksi turun tidak dicatat sama sekali, jadi FG yang naik-turun-naik terhitung dua kali di riwayat.
    const writeRow = async (rows: (readonly [string, number])[], note: string) => {
      if (rows.length === 0) return;
      const resultId = await nextReadableId("PR");
      const { error: resultErr } = await db.from("production_results").insert({
        id: resultId,
        group_key: groupKey,
        mrp_id: batch.mrp_id,
        vendor_produksi: batch.vendor_produksi,
        po_id: maklon?.id ?? "",
        warna: batch.warna,
        lengan: batch.lengan,
        kind: "FG",
        recorded_at: nowIso(),
        note,
      });
      if (resultErr) throw new Error(resultErr.message);
      const { error: sizeErr } = await db.from("production_result_sizes").insert(rows.map(([size, qty]) => ({ production_result_id: resultId, size, qty })));
      if (sizeErr) throw new Error(sizeErr.message);
    };
    await writeRow(allDeltas.filter(([, d]) => d > 0), rollNote);
    await writeRow(allDeltas.filter(([, d]) => d < 0), `${rollNote} (koreksi)`);
  }
  // Baseline SELALU diupdate ke nilai baru supaya delta berikutnya dihitung dari kondisi TERKINI, bukan angka lama.
  const { error: baselineErr } = await db.from("production_batches").update({ fg_logged_snapshot: newSizeQty }).eq("id", batch.id);
  if (baselineErr) throw new Error(baselineErr.message);
}

/** "Tutup Roll" (HPP per roll, migration 0020) -- kunci hasil Finish Good AKTUAL 1 roll SPESIFIK
 *  (fgSizeQty, tabel baru production_batch_fg_sizes -- beda dari production_batch_sizes yang itu
 *  TARGET cutting), lalu log ke riwayat lewat logFgProgressDelta (di atas) -- supaya semua alur
 *  lama yang baca pool production_results (tab Reject/Rework, badge, "Selesai Produksi" tahap 1/2,
 *  Pengiriman Rework) tetap jalan tanpa disentuh sama sekali. Lihat plan HPP per roll untuk desain
 *  lengkap. */
export async function closeProductionBatchAction(batchId: string, fgSizeQty: Record<string, number>, expectedFg?: Record<string, number>): Promise<ActionResult<void>> {
  return toActionResult(() => closeProductionBatchImpl(batchId, fgSizeQty, expectedFg));
}

async function closeProductionBatchImpl(batchId: string, fgSizeQty: Record<string, number>, expectedFg?: Record<string, number>): Promise<void> {
  const actor = await requireVendorSessionWithActor();
  const db = supabaseServer();
  const { data: batch } = await db
    .from("production_batches")
    .select("id,mrp_id,vendor_produksi,warna,lengan,code_roll,cutting_at,closed_at,fg_logged_snapshot")
    .eq("id", batchId)
    .single();
  if (!batch) throw new Error("Roll tidak ditemukan.");
  if (batch.vendor_produksi !== actor.vendorId) throw new Error("Roll ini bukan milik vendor Anda.");
  if (!batch.cutting_at) throw new Error("Roll ini belum dicutting — isi Hasil Cutting dulu di tab Cutting.");
  if (batch.closed_at) return;
  await assertCuttingNotPending(db, batchId);
  await assertFgBounds(db, batchId, fgSizeQty);
  if (expectedFg) await assertBatchesUnchanged(db, { [batchId]: { fgSizeQty: expectedFg } });
  const groupKey = `${batch.mrp_id}|${batch.warna}|${batch.lengan}`;
  // Revisi 2026-09-20: roll baru BOLEH ditutup walau warnanya sudah pernah "Selesai" (gelombang berikutnya) -- yang
  // dikunci hanya Final Produksi (done_at).
  const { data: meta } = await db.from("production_group_meta").select("done_at").eq("group_key", groupKey).eq("vendor_produksi", batch.vendor_produksi).maybeSingle();
  if (meta?.done_at) throw new Error(`Grup ${batch.warna} · ${batch.lengan} sudah Final Produksi — tidak bisa menutup roll lagi. Buka kunci Final dulu.`);

  // Replace (bukan tambah) -- hapus dulu baris progres yang mungkin sudah tersimpan dari
  // "Simpan progres" (saveFgProgressAction, di bawah) sebelum roll ini ditutup, supaya tidak
  // menumpuk baris duplikat per size (production_batch_fg_sizes tidak punya unique constraint
  // per size, murni riwayat insert -- lihat catatan sama di saveFgProgressAction).
  const { error: delErr } = await db.from("production_batch_fg_sizes").delete().eq("production_batch_id", batchId);
  if (delErr) throw new Error(delErr.message);
  const rows = Object.entries(fgSizeQty).filter(([, qty]) => qty > 0);
  if (rows.length > 0) {
    const { error: sizeErr } = await db.from("production_batch_fg_sizes").insert(rows.map(([size, qty]) => ({ production_batch_id: batchId, size, qty })));
    if (sizeErr) throw new Error(sizeErr.message);
  }
  const { error } = await db.from("production_batches").update({ closed_at: today() }).eq("id", batchId);
  if (error) throw new Error(error.message);
  await stampActor(db, "production_batches", [batchId], { closed_by: actor.actorLabel, fg_by: actor.actorLabel });

  // Log ke riwayat -- HANYA delta yang belum pernah tercatat (mis. dari "Simpan progres"
  // sebelumnya), bukan `fgSizeQty` penuh lagi -- lihat catatan panjang di logFgProgressDelta.
  await logFgProgressDelta(db, batch, fgSizeQty);

  await maybeAdvanceMaklonToDelivery(batch.mrp_id, batch.vendor_produksi);
  await logVendorAction(actor, `Tutup Roll (FG) ${batch.code_roll ?? batchId} — ${batch.warna} · ${batch.lengan}`, "production_batches", batchId);
}

/** Revisi 2026-09-20 (owner: "Edit FG"): koreksi Finish Good AKTUAL 1 roll per size -- boleh MENAIKKAN maupun
 *  MENURUNKAN (salah input). Status roll (terbuka/tertutup) TIDAK berubah. Ditolak kalau grup warna/lengan-nya sudah
 *  "Selesai Produksi" (Buka kunci dulu), qty kurang dari yang sudah masuk koli pengiriman, atau qty melebihi hasil cutting size itu.
 *  Riwayat FG (production_results, dasar progres/reject) dikoreksi lewat 1 baris FG dengan selisih (bisa NEGATIF),
 *  catatan "Roll {code} (koreksi)" -- supaya jumlah kumulatif grup tetap sama dengan angka roll. */
export async function editRollFgAction(batchId: string, sizeQty: Record<string, number>): Promise<ActionResult<void>> {
  return toActionResult(() => editRollFgImpl(batchId, sizeQty));
}

/** Batas Finish Good 1 roll (owner 2026-10-24: FG yang sudah diinput langsung bisa dikirim tanpa menutup roll): tidak boleh melebihi hasil
 *  cutting size itu, dan tidak boleh KURANG dari qty yang sudah masuk koli (supaya data yang sudah dikirim tidak berubah/terdobel).
 *  Roll yang terkirim lewat koli lama (level-koli, migration 0020) dianggap terkirim utuh -- FG-nya dikunci. */
async function assertFgBounds(db: SupabaseClient, batchId: string, fg: Record<string, number>): Promise<void> {
  const [{ data: sizes }, { data: items }, { data: legacy }] = await Promise.all([
    db.from("production_batch_sizes").select("size,qty").eq("production_batch_id", batchId),
    db.from("delivery_koli_items").select("size,qty").eq("source_batch_id", batchId),
    db.from("delivery_koli_batches").select("production_batch_id").eq("production_batch_id", batchId).limit(1),
  ]);
  const target: Record<string, number> = {};
  for (const t of sizes ?? []) target[t.size] = Number(t.qty);
  for (const [size, qty] of Object.entries(fg)) {
    if (size in target && qty > target[size]) throw new Error(`Size ${size}: Finish Good ${qty} melebihi hasil cutting roll ini (${target[size]}).`);
  }
  if ((legacy ?? []).length > 0) throw new Error("Roll ini sudah terkirim lewat koli lama -- Finish Good-nya tidak bisa diubah lagi.");
  const shipped: Record<string, number> = {};
  for (const it of items ?? []) shipped[it.size] = (shipped[it.size] ?? 0) + Number(it.qty);
  for (const [size, sent] of Object.entries(shipped)) {
    if ((fg[size] ?? 0) < sent) throw new Error(`Size ${size}: sudah dikirim ${sent} pcs di koli, jadi Finish Good tidak bisa kurang dari itu.`);
  }
}

async function editRollFgImpl(batchId: string, sizeQty: Record<string, number>): Promise<void> {
  const actor = await requireVendorSessionWithActor();
  const vendorId = actor.vendorId;
  const db = supabaseServer();
  const { data: batch } = await db
    .from("production_batches")
    .select("id,mrp_id,vendor_produksi,warna,lengan,code_roll,cutting_at,closed_at,fg_logged_snapshot,production_batch_sizes(size,qty)")
    .eq("id", batchId)
    .single();
  if (!batch) throw new Error("Roll tidak ditemukan.");
  if (batch.vendor_produksi !== vendorId) throw new Error("Roll ini bukan milik vendor Anda.");
  if (!batch.cutting_at) throw new Error("Roll ini belum dicutting.");
  await assertCuttingNotPending(db, batchId);
  const groupKey = `${batch.mrp_id}|${batch.warna}|${batch.lengan}`;
  const { data: meta } = await db.from("production_group_meta").select("fg_confirmed_at,done_at").eq("group_key", groupKey).eq("vendor_produksi", batch.vendor_produksi).maybeSingle();
  if (meta?.done_at) throw new Error(`Grup ${batch.warna} · ${batch.lengan} sudah Final Produksi -- buka kunci Final dulu sebelum mengedit FG.`);
  // Roll TERTUTUP yang FG-nya diubah memengaruhi reject; kalau reject warna ini sudah dirework/dibuang, ditolak.
  if (batch.closed_at && meta?.fg_confirmed_at && (await groupHasReworkOrWaste(db, groupKey, batch.vendor_produksi))) {
    throw new Error("Reject warna ini sudah dirework/dibuang -- FG roll yang sudah ditutup tidak bisa diubah lagi.");
  }
  const target: Record<string, number> = {};
  for (const t of batch.production_batch_sizes ?? []) target[t.size] = t.qty;
  const clean: Record<string, number> = {};
  for (const [size, raw] of Object.entries(sizeQty)) {
    const n = Math.round(Number(raw));
    if (!(size in target)) throw new Error(`Size ${size} tidak ada di hasil cutting roll ini.`);
    if (!Number.isFinite(n) || n < 0) throw new Error(`Qty size ${size} tidak valid.`);
    if (n > target[size]) throw new Error(`Size ${size} melebihi hasil cutting roll ini (${target[size]}).`);
    if (n > 0) clean[size] = n;
  }
  // FG yang sudah masuk koli tidak boleh dikurangi (naik tetap boleh).
  await assertFgBounds(db, batchId, clean);

  // Koreksi riwayat FG: selisih terhadap baseline yang SUDAH tercatat (fg_logged_snapshot) -- bisa negatif.
  const baseline: Record<string, number> = batch.fg_logged_snapshot ?? {};
  const sizes = Array.from(new Set([...Object.keys(baseline), ...Object.keys(clean)]));
  const deltaRows = sizes.map((sz) => [sz, (clean[sz] ?? 0) - (baseline[sz] ?? 0)] as const).filter(([, d]) => d !== 0);
  if (deltaRows.length > 0) {
    const { data: maklon } = await db.from("maklon_pos").select("id").eq("mrp_id", batch.mrp_id).eq("vendor_produksi", batch.vendor_produksi).order("id").limit(1).maybeSingle();
    const resultId = await nextReadableId("PR");
    const { error: resErr } = await db.from("production_results").insert({
      id: resultId,
      group_key: groupKey,
      mrp_id: batch.mrp_id,
      vendor_produksi: batch.vendor_produksi,
      po_id: maklon?.id ?? "",
      warna: batch.warna,
      lengan: batch.lengan,
      kind: "FG",
      recorded_at: nowIso(),
      note: `Roll ${batch.code_roll ?? batch.id} (koreksi)`,
    });
    if (resErr) throw new Error(resErr.message);
    const { error: sizeErr } = await db.from("production_result_sizes").insert(deltaRows.map(([size, qty]) => ({ production_result_id: resultId, size, qty })));
    if (sizeErr) throw new Error(sizeErr.message);
  }

  const { error: delErr } = await db.from("production_batch_fg_sizes").delete().eq("production_batch_id", batchId);
  if (delErr) throw new Error(delErr.message);
  const rows = Object.entries(clean);
  if (rows.length > 0) {
    const { error: insErr } = await db.from("production_batch_fg_sizes").insert(rows.map(([size, qty]) => ({ production_batch_id: batchId, size, qty })));
    if (insErr) throw new Error(insErr.message);
  }
  const { error: snapErr } = await db.from("production_batches").update({ fg_logged_snapshot: clean }).eq("id", batchId);
  if (snapErr) throw new Error(snapErr.message);
  await stampActor(db, "production_batches", [batchId], { fg_by: actor.actorLabel });
  // Roll terbuka yang FG-nya jadi penuh (semua size >= hasil cutting) ditutup otomatis, seperti simpanan qty per size: kalau dibiarkan
  // terbuka, HPP-nya tetap "Estimasi" padahal FG sudah sama dengan target cutting.
  const nowFull = !batch.closed_at && Object.entries(target).every(([size, tQty]) => tQty <= 0 || (clean[size] ?? 0) >= tQty) && Object.values(target).some((q) => q > 0);
  if (nowFull) {
    const { error: closeErr } = await db.from("production_batches").update({ closed_at: today() }).eq("id", batchId);
    if (closeErr) throw new Error(closeErr.message);
    await stampActor(db, "production_batches", [batchId], { closed_by: actor.actorLabel });
    await logVendorAction(actor, `Tutup Roll otomatis (Edit FG penuh) ${batch.code_roll ?? batchId} — ${batch.warna} · ${batch.lengan}`, "production_batches", batchId);
  }
  if ((batch.closed_at || nowFull) && meta?.fg_confirmed_at) await recomputeAutoRejectForGroup(db, groupKey, batch.mrp_id, batch.vendor_produksi, batch.warna, batch.lengan as Lengan);
  await maybeAdvanceMaklonToDelivery(batch.mrp_id, batch.vendor_produksi);
}

/** True kalau reject grup ini SUDAH sempat dirework/dibuang -- dipakai sebagai pengaman: membuka/mengubah roll yang sudah
 *  ditutup akan menghitung ulang reject, dan itu tidak boleh membuat deduksi rework kehilangan reject dasarnya. */
async function groupHasReworkOrWaste(db: SupabaseClient, groupKey: string, vendorProduksi: string): Promise<boolean> {
  const { data } = await db.from("production_results").select("group_key, kind, note, production_result_sizes(size,qty)").eq("group_key", groupKey).eq("vendor_produksi", vendorProduksi);
  const rs = (data ?? []).map((r) => {
    const sizeQty: Record<string, number> = {};
    for (const sz of r.production_result_sizes ?? []) sizeQty[sz.size] = sz.qty;
    return { groupKey: r.group_key, kind: r.kind, note: r.note ?? undefined, sizeQty };
  }) as unknown as ProductionResult[];
  return reworkQtyForGroup(groupKey, rs) > 0 || wasteQtyForGroup(groupKey, rs) > 0;
}

/** Revisi 2026-09-20 (owner: "sisa jadi reject" bisa dibatalkan): buka lagi roll yang sudah ditutup (Tutup Roll /
 *  penutupan otomatis), selama grup warna/lengannya BELUM "Selesai Produksi".
 *  FG yang sudah tersimpan tetap utuh; roll kembali bisa diisi. */
export async function reopenProductionBatchAction(batchId: string): Promise<ActionResult<void>> {
  return toActionResult(() => reopenProductionBatchImpl(batchId));
}

async function reopenProductionBatchImpl(batchId: string): Promise<void> {
  const vendorId = await requireVendorSession();
  const { data: owner } = await supabaseServer().from("production_batches").select("vendor_produksi").eq("id", batchId).single();
  if (!owner) throw new Error("Roll tidak ditemukan.");
  if (owner.vendor_produksi !== vendorId) throw new Error("Roll ini bukan milik vendor Anda.");
  await reopenProductionBatchCore(batchId);
}

/** Isi "Buka lagi roll" -- dipisah dari reopenProductionBatchImpl supaya dipakai juga oleh
 *  sysadminReopenRollAction. TIDAK di-export dan TIDAK memeriksa sesi/kepemilikan -- pemanggil WAJIB
 *  sudah memeriksanya. */
async function reopenProductionBatchCore(batchId: string): Promise<void> {
  const db = supabaseServer();
  const { data: batch } = await db.from("production_batches").select("id,mrp_id,vendor_produksi,warna,lengan,closed_at").eq("id", batchId).single();
  if (!batch) throw new Error("Roll tidak ditemukan.");
  if (!batch.closed_at) return;
  const groupKey = `${batch.mrp_id}|${batch.warna}|${batch.lengan}`;
  const { data: meta } = await db.from("production_group_meta").select("fg_confirmed_at,done_at").eq("group_key", groupKey).eq("vendor_produksi", batch.vendor_produksi).maybeSingle();
  if (meta?.done_at) throw new Error(`Grup ${batch.warna} · ${batch.lengan} sudah Final Produksi -- buka kunci Final dulu.`);
  if (meta?.fg_confirmed_at && (await groupHasReworkOrWaste(db, groupKey, batch.vendor_produksi))) {
    throw new Error("Reject warna ini sudah dirework/dibuang -- roll tidak bisa dibuka lagi supaya hitungan reject tetap konsisten.");
  }
  // Owner 2026-10-24: roll yang sebagian FG-nya sudah dikirim boleh dibuka lagi (Finish Good tidak bisa kurang dari yang terkirim, lihat
  // assertFgBounds). Hanya roll yang terkirim lewat koli lama (utuh, level-koli) yang tetap dikunci.
  const { data: legacyShipped } = await db.from("delivery_koli_batches").select("production_batch_id").eq("production_batch_id", batchId).limit(1);
  if ((legacyShipped ?? []).length > 0) throw new Error("Roll ini sudah terkirim lewat koli lama -- tidak bisa dibuka lagi.");
  const { error } = await db.from("production_batches").update({ closed_at: null }).eq("id", batchId);
  if (error) throw new Error(error.message);
  // Reject warna yang sudah pernah "Selesai" dihitung ulang (roll ini tidak lagi dihitung sebagai roll tertutup).
  if (meta?.fg_confirmed_at) await recomputeAutoRejectForGroup(db, groupKey, batch.mrp_id, batch.vendor_produksi, batch.warna, batch.lengan as Lengan);
}

/** Item revisi 2026-09-12 (owner: "kenapa tidak bisa klik selesai produksi jika qtynya tidak
 *  maksimal... jadikan tombol selesai produksi trigger untuk selesaikan finish good, selisih size
 *  yang tidak terpenuhi jadi reject") -- dipanggil dari confirmFgDoneAction SEBELUM
 *  recomputeAutoRejectForGroup, GANTI dari (bukan tambahan di samping) guard lama yang menolak
 *  "Selesai Produksi" kalau ada roll grup ini yang belum "Tutup Roll" manual. Sekarang "Selesai
 *  Produksi" SENDIRI yang menutup roll-roll itu -- pakai FG yang SUDAH tersimpan apa adanya di
 *  production_batch_fg_sizes (dari "Simpan" quick-save/progress sebelumnya, TIDAK ditambah/dikurangi
 *  di sini), baru set closed_at. Pola replace+insert production_batch_fg_sizes yang ada di
 *  closeProductionBatchAction TIDAK dipakai ulang di sini karena kita justru mau MEMPERTAHANKAN
 *  baris yang sudah ada apa adanya (bukan replace dengan payload baru dari client) -- cukup
 *  logFgProgressDelta dipanggil dengan qty yang sudah ada supaya baseline/riwayat tetap konsisten
 *  (delta biasanya 0 karena "Simpan" sudah mencatatnya duluan). */
async function autoCloseOpenBatchesForGroup(db: SupabaseClient, groupBatches: ProductionBatch[], actorLabel?: string): Promise<void> {
  const openIds = groupBatches.filter((b) => !b.closedAt).map((b) => b.id);
  if (openIds.length === 0) return;
  const { data: rows } = await db
    .from("production_batches")
    .select("id,mrp_id,vendor_produksi,warna,lengan,code_roll,fg_logged_snapshot,production_batch_fg_sizes(size,qty)")
    .in("id", openIds);
  for (const b of rows ?? []) {
    const fgSizeQty: Record<string, number> = {};
    for (const s of b.production_batch_fg_sizes ?? []) fgSizeQty[s.size] = s.qty;
    const { error } = await db.from("production_batches").update({ closed_at: today() }).eq("id", b.id);
    if (error) throw new Error(error.message);
    if (actorLabel) await stampActor(db, "production_batches", [b.id], { closed_by: actorLabel });
    await logFgProgressDelta(db, b, fgSizeQty);
  }
}

/** Item revisi 2026-09-08 (owner: "apa tidak bisa untuk saat input misal hari ini berapa terus
 *  simpan nanti akan tersave... akan lanjut lagi untuk memenuhi target") -- simpan progres FG 1
 *  roll TANPA menutup roll (beda dari closeProductionBatchAction yang final, set `closed_at` &
 *  mencatat `production_results`/`production_result_sizes` buat riwayat/reject). Sebelum ini
 *  draft qty per size MURNI React state di browser (fgSizeDraft di production-result-panel.tsx)
 *  -- hilang begitu refresh/pindah halaman, jadi kalau 1 roll butuh beberapa hari untuk selesai
 *  dikerjakan, progres hari-hari sebelumnya tidak pernah benar2 tersimpan. Sekarang tersimpan ke
 *  production_batch_fg_sizes betulan, dibaca lagi sebagai draft awal begitu grup dibuka ulang
 *  (lihat production-result-panel.tsx). */
export async function saveFgProgressAction(batchId: string, sizeQty: Record<string, number>, expectedFg?: Record<string, number>): Promise<ActionResult<void>> {
  return toActionResult(() => saveFgProgressImpl(batchId, sizeQty, expectedFg));
}

async function saveFgProgressImpl(batchId: string, sizeQty: Record<string, number>, expectedFg?: Record<string, number>): Promise<void> {
  const actor = await requireVendorSessionWithActor();
  const vendorId = actor.vendorId;
  const db = supabaseServer();
  const { data: batch } = await db
    .from("production_batches")
    .select("id,mrp_id,vendor_produksi,warna,lengan,code_roll,cutting_at,closed_at,fg_logged_snapshot")
    .eq("id", batchId)
    .single();
  if (!batch) throw new Error("Roll tidak ditemukan.");
  if (batch.vendor_produksi !== vendorId) throw new Error("Roll ini bukan milik vendor Anda.");
  if (!batch.cutting_at) throw new Error("Roll ini belum dicutting — isi Hasil Cutting dulu di tab Cutting.");
  if (batch.closed_at) throw new Error("Roll ini sudah ditutup — tidak bisa diubah lagi.");
  await assertCuttingNotPending(db, batchId);
  await assertFgBounds(db, batchId, sizeQty);
  // Dua tim mengisi Finish Good roll yang sama: tolak kalau angkanya sudah berubah sejak layar ini memuatnya.
  if (expectedFg) await assertBatchesUnchanged(db, { [batchId]: { fgSizeQty: expectedFg } });

  // Log ke riwayat DULU (delta terhadap fg_logged_snapshot) -- lihat catatan panjang di
  // logFgProgressDelta -- baru replace production_batch_fg_sizes, supaya kalau insert riwayat
  // gagal, state tersimpan (fg_logged_snapshot & production_batch_fg_sizes) tidak sempat berubah.
  await logFgProgressDelta(db, batch, sizeQty);

  // Replace (bukan tambah) -- hapus dulu baris progres LAMA batch ini sebelum insert yang baru,
  // supaya "Simpan progres" berkali-kali tidak menumpuk baris duplikat per size (tabel ini tidak
  // punya unique constraint per size, murni snapshot nilai TERKINI -- beda dari production_results
  // yang murni riwayat delta, lihat logFgProgressDelta).
  const { error: delErr } = await db.from("production_batch_fg_sizes").delete().eq("production_batch_id", batchId);
  if (delErr) throw new Error(delErr.message);
  const rows = Object.entries(sizeQty).filter(([, qty]) => qty > 0);
  if (rows.length > 0) {
    const { error: insErr } = await db.from("production_batch_fg_sizes").insert(rows.map(([size, qty]) => ({ production_batch_id: batchId, size, qty })));
    if (insErr) throw new Error(insErr.message);
  }
  await stampActor(db, "production_batches", [batchId], { fg_by: actor.actorLabel });
}

export async function submitProductionResultAction(input: { mrpId: string; vendorProduksi: string; warna: string; lengan: Lengan; kind: "FG" | "REJECT"; sizeQty: Record<string, number>; note?: string }): Promise<void> {
  const vendorId = await requireVendorSession();
  assertSameVendor(vendorId, input.vendorProduksi, "Hasil produksi ini");
  const db = supabaseServer();
  const groupKey = `${input.mrpId}|${input.warna}|${input.lengan}`;
  const { data: meta } = await db.from("production_group_meta").select("done_at").eq("group_key", groupKey).eq("vendor_produksi", input.vendorProduksi).maybeSingle();
  if (meta?.done_at) return;

  const { data: maklon } = await db.from("maklon_pos").select("id").eq("mrp_id", input.mrpId).eq("vendor_produksi", input.vendorProduksi).order("id").limit(1).maybeSingle();
  const id = await nextReadableId("PR");
  const { error } = await db.from("production_results").insert({
    id,
    group_key: groupKey,
    mrp_id: input.mrpId,
    vendor_produksi: input.vendorProduksi,
    po_id: maklon?.id ?? "",
    warna: input.warna,
    lengan: input.lengan,
    kind: input.kind,
    recorded_at: nowIso(),
    note: input.note ?? null,
  });
  if (error) throw new Error(error.message);
  const sizeRows = Object.entries(input.sizeQty).map(([size, qty]) => ({ production_result_id: id, size, qty }));
  if (sizeRows.length > 0) await db.from("production_result_sizes").insert(sizeRows);

  await maybeAdvanceMaklonToDelivery(input.mrpId, input.vendorProduksi);
}

/** Data pendukung TARGETED (bukan getFlowSnapshot() penuh) untuk 1 mrpId+vendorProduksi -- persis
 *  yang dibutuhkan cuttingSizesForGroup/targetSizesForGroup/cumulativeSizeQtyForGroup
 *  (lib/mrp/derive.ts), yang terbukti CUMA PERNAH baca data untuk SATU mrp (+vendor untuk
 *  batch/hasil), tidak pernah lintas-MRP. Dipakai bareng oleh confirmFgDoneAction &
 *  maybeAdvanceMaklonToDelivery -- dua-duanya jalur Produksi paling sering diklik.
 *
 *  PERFORMA: dulu masing-masing fetch lewat getFlowSnapshot() (32 tabel, ratusan KB, ~0.6-1.4
 *  detik terukur langsung ke Supabase). Sekarang 3 query kecil paralel, di-scope ke 1 mrp+vendor.
 *
 *  Pemetaan kolom persis lib/mrp/repo/snapshot.ts (dibaca ulang saat menulis ini) supaya bentuk
 *  objeknya SAMA dengan yang dipakai getFlowSnapshot() -- fungsi murni derive.ts-nya tidak
 *  berubah sama sekali, cuma sumber datanya yang di-target-kan. `MrpDetail` yang dikembalikan
 *  CUMA benar untuk field `.aduanRows` (satu-satunya yang dibaca fungsi2 di atas lewat
 *  mrpDetailFor) -- field lain (lenganGroups/materialRows/dates/dst) sengaja kosong/dummy, JANGAN
 *  dipakai untuk keperluan lain.
 *
 *  BUG FIX (2026-09-06): `batches[].sizeQty` WAJIB ikut ter-fetch (lihat query production_batches
 *  di bawah) -- fungsi ini dulu sengaja tidak mengikutkannya (komentar lama beralasan
 *  targetSizesForGroup/maklonProductionFullyDone tidak membacanya), tapi cuttingSizesForGroup
 *  SEJAK item 18 (batch revisi 2026-09-04) SELALU = actualCutSizesForGroup, yang WAJIB baca
 *  sizeQty. Tanpanya, confirmFgDoneAction SELALU menolak "Selesai Produksi" (baseline dikira
 *  kosong padahal sudah diisi) dan recomputeAutoRejectForGroup SELALU menghitung reject 0 apapun
 *  hasil cutting sebenarnya -- lihat detail lengkap di komentar query production_batches. */
async function fetchProductionScopeForMrp(
  db: SupabaseClient,
  mrpId: string,
  vendorProduksi: string
): Promise<{ mrpDetail: MrpDetail; batches: ProductionBatch[]; results: ProductionResult[] }> {
  const [aduanRows, batchRes, resultRes] = await Promise.all([
    fetchAduanRowsForMrp(db, mrpId),
    // BUG FIX (2026-09-06): dulu cuma `select("*")` -- TIDAK ikut production_batch_sizes (hasil
    // aduan aktual per roll). Komentar lama di bawah bilang ini aman karena
    // targetSizesForGroup/maklonProductionFullyDone tidak baca sizeQty -- BENAR waktu ditulis,
    // tapi item 18 (batch revisi 2026-09-04) mengubah cuttingSizesForGroup jadi SELALU
    // actualCutSizesForGroup (lib/mrp/derive.ts), yang WAJIB baca b.sizeQty. Akibatnya SEJAK ITU:
    // baseline di confirmFgDoneAction SELALU kosong ({}) -- "Selesai Produksi" SELALU menolak
    // dengan error 'Isi "Input Hasil Cutting"...' walau hasil cutting sudah benar-benar diisi
    // (errornya tidak pernah kelihatan user karena tombolnya fire-and-forget, lihat fix di
    // production-result-panel.tsx). DAN recomputeAutoRejectForGroup (dipanggil dari
    // closeProductionPoAction, yang TIDAK punya guard ini, makanya "Close PO" tetap bisa
    // "berhasil") SELALU menghitung reject = 0 apapun selisih cutting-vs-FG yang sebenarnya --
    // reject sisanya diam-diam salah/hilang. Sekarang di-embed persis pola yang sama dengan
    // production_results+production_result_sizes di baris bawah (dan pola sizeQty yang sudah
    // benar di lib/mrp/repo/snapshot.ts, dibaca ulang saat menulis fix ini untuk memastikan
    // pemetaannya identik).
    db.from("production_batches").select("*, production_batch_sizes(size,qty), production_batch_fg_sizes(size,qty)").eq("mrp_id", mrpId).eq("vendor_produksi", vendorProduksi),
    db.from("production_results").select("*, production_result_sizes(size,qty)").eq("mrp_id", mrpId).eq("vendor_produksi", vendorProduksi).eq("kind", "FG"),
  ]);

  const mrpDetail: MrpDetail = {
    mrp: { id: mrpId, kategori: "", warna: "", targetDate: "", live: true, qty: 0 },
    lenganGroups: [],
    aduanRows,
    materialRows: [],
    poSent: false,
    dates: { created: "" },
    ppicApproval: "DRAFT",
  };

  const batches: ProductionBatch[] = (batchRes.data ?? []).map((b) => {
    const sizeRows = b.production_batch_sizes ?? [];
    const sizeQty: Record<string, number> = {};
    for (const s of sizeRows) sizeQty[s.size] = s.qty;
    return {
      id: b.id,
      mrpId: b.mrp_id,
      vendorProduksi: b.vendor_produksi,
      aduanRowId: b.aduan_row_id,
      kode: b.kode ?? "",
      warna: b.warna,
      lengan: b.lengan,
      qtyRoll: Number(b.qty_roll),
      gramasi: b.gramasi == null ? 0 : Number(b.gramasi),
      restingAt: b.resting_at ?? "",
      cuttingAt: b.cutting_at ?? undefined,
      createdAt: b.created_at,
      codeRoll: b.code_roll ?? undefined,
      // BUG FIX (2026-09-09, owner: "Selesai Produksi" SELALU gagal dengan error "Tutup semua
      // roll grup ini dulu" walau semua roll sudah benar-benar "Tutup Roll"): `closedAt` dulu
      // TIDAK PERNAH dipetakan di sini sama sekali -- padahal `select("*")` di atas SUDAH ikut
      // `closed_at`, cuma tidak pernah dibaca ke object yang di-return. Akibatnya guard
      // `groupBatches.some((b) => !b.closedAt)` di confirmFgDoneAction SELALU true (closedAt
      // selalu undefined di sini), jadi "Selesai Produksi" tidak akan PERNAH bisa berhasil sejak
      // guard itu ditambahkan (item 9, PR #38) -- lubang ini sudah ada dari situ, bukan regresi
      // dari perubahan sesi ini.
      closedAt: b.closed_at ?? undefined,
      // Hasil tambahan sisa kain (migration 0084): dipakai expectedRejectGrossForGroup untuk reject grup tujuan.
      extraResults: Array.isArray(b.extra_results) && b.extra_results.length > 0 ? (b.extra_results as CuttingExtraStored[]) : undefined,
      // Pola sama persis dengan lib/mrp/repo/snapshot.ts -- undefined (bukan {}) kalau belum ada
      // hasil aduan sama sekali, supaya `!b.sizeQty` di actualCutSizesForGroup (derive.ts) tetap
      // konsisten membedakan "belum diisi" vs "diisi tapi semua size kebetulan 0".
      sizeQty: sizeRows.length > 0 ? sizeQty : undefined,
      // FG aktual per roll -- dipakai recomputeAutoRejectForGroup (reject dihitung dari roll yang sudah ditutup).
      fgSizeQty: (() => {
        const fgRows = b.production_batch_fg_sizes ?? [];
        if (fgRows.length === 0) return undefined;
        const out: Record<string, number> = {};
        for (const f of fgRows) out[f.size] = f.qty;
        return out;
      })(),
    };
  });

  const results: ProductionResult[] = (resultRes.data ?? []).map((r) => {
    const sizeQty: Record<string, number> = {};
    for (const s of r.production_result_sizes ?? []) sizeQty[s.size] = s.qty;
    return {
      id: r.id,
      groupKey: r.group_key,
      mrpId: r.mrp_id,
      vendorProduksi: r.vendor_produksi,
      poId: r.po_id,
      warna: r.warna,
      lengan: r.lengan,
      kind: r.kind,
      sizeQty,
      recordedAt: r.recorded_at,
      note: r.note ?? undefined,
      usia: r.usia ?? undefined,
    };
  });

  return { mrpDetail, batches, results };
}

/** Jalankan derive.advanceMaklonToDeliveryIfFullyDone (fungsi murni yang sama persis dipakai UI
 *  lama) -- kalau hasilnya bilang PO maklon harus pindah ke DELIVERY, tulis balik status itu.
 *  Dipanggil setelah tiap kali ada ProductionResult baru (submitProductionResult, rework/waste,
 *  confirmFgDone, markProductionGroupDone -- 4 action Produksi paling sering diklik). Begitu
 *  status PO BUKAN "PRODUCTION" (early-return pertama fungsi murninya), berhenti setelah 1 query
 *  kecil tanpa perlu fetchProductionScopeForMrp sama sekali. */
async function maybeAdvanceMaklonToDelivery(mrpId: string, vendorProduksi: string) {
  const db = supabaseServer();

  const { data: poRow } = await db.from("maklon_pos").select("*").eq("mrp_id", mrpId).eq("vendor_produksi", vendorProduksi).maybeSingle();
  if (!poRow || poRow.status !== "PRODUCTION") return;

  const [cancelledRes, scope] = await Promise.all([
    db.from("maklon_po_cancelled_lines").select("*").eq("maklon_po_id", poRow.id),
    fetchProductionScopeForMrp(db, mrpId, vendorProduksi),
  ]);

  const po: MaklonPO = {
    id: poRow.id,
    mrpId: poRow.mrp_id,
    vendorProduksi: poRow.vendor_produksi,
    qty: poRow.qty,
    amount: Number(poRow.amount),
    entity: poRow.entity ?? "",
    status: poRow.status,
    approved: poRow.approved,
    cancelledLines: (cancelledRes.data ?? []).map((c) => ({
      note: c.note,
      rolls: Number(c.rolls),
      warna: c.warna ?? undefined,
      lengan: c.lengan ?? undefined,
      pcs: c.pcs ?? undefined,
      from: c.from_vendor ?? undefined,
      time: c.time,
    })),
  };

  const updated = advanceMaklonToDeliveryIfFullyDone(mrpId, vendorProduksi, [po], [scope.mrpDetail], scope.batches, scope.results);
  const after = updated.find((m) => m.id === po.id);
  if (after && after.status !== po.status) {
    await db.from("maklon_pos").update({ status: after.status }).eq("id", after.id);
  }
}

type ReworkRejectSizeInput = { mrpId: string; vendorProduksi: string; warna: string; lengan: Lengan; fromSize: string; qty: number; toLengan: Lengan; toSize: string; usia: Usia };

/** Dibungkus ActionResult: di production Next menyembunyikan pesan galat yang dilempar langsung (vendor hanya melihat "Minified React error #441"),
 *  sedangkan alasan penolakan di sini penting (grup sudah Selesai Produksi, melebihi sisa reject, reject sudah masuk pengiriman, dst.). */
export async function reworkRejectSizeAction(input: ReworkRejectSizeInput): Promise<ActionResult<void>> {
  return toActionResultKeepAuth(() => reworkRejectSizeImpl(input));
}

async function reworkRejectSizeImpl(input: ReworkRejectSizeInput): Promise<void> {
  assertSameVendor(await requireVendorSession(), input.vendorProduksi, "Data rework ini");
  // Rework fisik cuma bisa memotong lengan PANJANG jadi PENDEK (sisa potongan lengan), tidak bisa
  // sebaliknya (lengan PENDEK tidak bisa "dipanjangkan" lagi) — dulu tidak ada guard sama sekali,
  // baik di UI (dropdown bebas pilih) maupun di sini, jadi rework PENDEK→PANJANG bisa kesimpan.
  if (input.lengan === "PENDEK" && input.toLengan === "PANJANG") {
    throw new Error("Rework PENDEK ke PANJANG tidak valid — lengan yang sudah dipotong pendek tidak bisa dipanjangkan lagi.");
  }
  // Item revisi 2026-09-08 (owner: "Yang bisa dirework adalah size yang sama ukurannya dengan
  // juga yang ada dibawah size yang ingin dirework tersebut") -- guard yang sama dengan lengan di
  // atas, dicek ulang server-side (UI production-rework-tab.tsx sudah memfilter dropdown-nya).
  if (!reworkTargetSizeAllowed(input.fromSize, input.toSize, input.usia)) {
    throw new Error(
      input.usia === "KIDS"
        ? `Rework ke size ${input.toSize} (Kids) tidak valid — size Kids yang tersedia: ${KIDS_SIZES.join(", ")}.`
        : `Rework ${input.fromSize} ke ${input.toSize} tidak valid — size tujuan cuma boleh sama atau lebih kecil dari size asal.`
    );
  }
  const db = supabaseServer();
  const sourceGroupKey = `${input.mrpId}|${input.warna}|${input.lengan}`;
  const outputGroupKey = `${input.mrpId}|${input.warna}|${input.toLengan}`;
  // Dulu diam-diam `return` di sini kalau grup sumber/tujuan sudah "Selesai Produksi" -- dari sisi
  // UI itu tampak seperti tombol "Simpan Rework" tidak melakukan apa-apa sama sekali (dialog
  // ditutup, tapi tidak ada yang tersimpan, tanpa pesan error apa pun). Sekarang dilempar sebagai
  // error supaya UI (production-rework-tab.tsx) bisa menampilkannya ke user.
  const { data: metas } = await db.from("production_group_meta").select("group_key,done_at").in("group_key", [sourceGroupKey, outputGroupKey]).eq("vendor_produksi", input.vendorProduksi);
  if ((metas ?? []).some((g) => g.done_at)) {
    throw new Error(
      `Grup ${input.warna} · ${sourceGroupKey === outputGroupKey ? input.lengan : `${input.lengan} atau ${input.toLengan}`} sudah ditandai "Selesai Produksi" -- buka kunci dulu di tab Final Produksi sebelum bisa rework.`
    );
  }

  // Rework tidak boleh melebihi sisa reject yang BELUM dikirim (owner 2026-10-23: reject yang sudah masuk koli tidak bisa dirework lagi).
  {
    const snapshot = await getFlowSnapshot();
    const sisa = cumulativeSizeQtyForGroup(sourceGroupKey, "REJECT", snapshot.productionResults.filter((r) => r.vendorProduksi === input.vendorProduksi))[input.fromSize] ?? 0;
    const shipped = rejectShippedBySize(input.mrpId, input.vendorProduksi, snapshot.deliveryKolis).get(`${input.warna}|${input.lengan}|${input.fromSize}|`) ?? 0;
    if (input.qty > sisa - shipped) {
      throw new Error(
        shipped > 0
          ? `Reject size ${input.fromSize} yang bisa dirework tinggal ${Math.max(0, sisa - shipped)} pieces, karena ${shipped} pieces sudah masuk pengiriman.`
          : `Rework size ${input.fromSize} melebihi sisa reject (${sisa}).`
      );
    }
  }
  const { data: maklon } = await db.from("maklon_pos").select("id").eq("mrp_id", input.mrpId).eq("vendor_produksi", input.vendorProduksi).order("id").limit(1).maybeSingle();
  const rejectId = await nextReadableId("PR");
  const fgId = await nextReadableId("PR");
  const recordedAt = nowIso();
  await db.from("production_results").insert([
    {
      id: rejectId,
      group_key: sourceGroupKey,
      mrp_id: input.mrpId,
      vendor_produksi: input.vendorProduksi,
      po_id: maklon?.id ?? "",
      warna: input.warna,
      lengan: input.lengan,
      kind: "REJECT",
      recorded_at: recordedAt,
      note: `Rework ${input.qty} pcs ke ${input.toLengan} size ${input.toSize} (${input.usia})`,
    },
    {
      id: fgId,
      group_key: outputGroupKey,
      mrp_id: input.mrpId,
      vendor_produksi: input.vendorProduksi,
      po_id: maklon?.id ?? "",
      warna: input.warna,
      lengan: input.toLengan,
      kind: "FG",
      recorded_at: recordedAt,
      note: `Rework dari ${input.lengan} size ${input.fromSize} (${input.usia})`,
      usia: input.usia,
    },
  ]);
  await db.from("production_result_sizes").insert([
    { production_result_id: rejectId, size: input.fromSize, qty: -input.qty },
    { production_result_id: fgId, size: input.toSize, qty: input.qty },
  ]);

  await maybeAdvanceMaklonToDelivery(input.mrpId, input.vendorProduksi);
}

// Item 19 (feedback batch 2026-09-04): "Buang ke Sisa" dihapus dari UI & flow -- wasteRejectSizeAction
// (dulu di sini) sudah tidak dipakai lagi & dihapus. wasteQtyForGroup (derive.ts) TETAP dipertahankan
// (masih dipakai sebagai guard di undoFgConfirmAction di bawah) dan baris WASTE lama (kalau ada)
// tetap valid secara historis -- tidak ada migration yang menghapus enum 'WASTE'/data lama.

/** Item 18.4: hitung ulang reject OTOMATIS (kind='REJECT' dan note null -- beda dari reject hasil
 *  rework manual) 1 grup warna/lengan dari SELISIH hasil cutting AKTUAL (cuttingSizesForGroup, ==
 *  actualCutSizesForGroup sejak item 18.1 -- fallback ke target rencana MRP sudah dihapus) dikurangi
 *  Finish Good yang sudah tercatat. Dipakai bareng oleh confirmFgDoneAction (TAHAP 1),
 *  updateBatchToCuttingAction (kalau hasil cutting diedit SETELAH tahap 1, lihat item 18.3), dan
 *  closeProductionPoAction (item 21, Close PO per PO Produksi). SELALU hapus dulu baris auto-reject
 *  lama grup ini sebelum insert yang baru, supaya tidak menumpuk (mis. Selesai -> Buka kunci ->
 *  Selesai lagi, atau edit hasil cutting berkali-kali). `scope` boleh dioper dari pemanggil yang
 *  sudah fetch duluan (mis. confirmFgDoneAction) supaya tidak query 2x. */
async function recomputeAutoRejectForGroup(
  db: SupabaseClient,
  groupKey: string,
  mrpId: string,
  vendorProduksi: string,
  warna: string,
  lengan: Lengan,
  scope?: { mrpDetail: MrpDetail; batches: ProductionBatch[]; results: ProductionResult[] }
): Promise<void> {
  const s = scope ?? (await fetchProductionScopeForMrp(db, mrpId, vendorProduksi));
  // Revisi 2026-09-20 (alur "Selesai per gelombang"): reject KOTOR dihitung dari roll yang sudah DITUTUP saja (lihat
  // expectedRejectGrossForGroup) -- roll yang masih terbuka/belum dicutting belum final. Baris reject otomatis lama
  // (note kosong) diganti hasil hitung ulang; baris rework/waste (ber-note) tidak disentuh, jadi reject yang sudah
  // dirework dari gelombang sebelumnya tetap tercatat.
  const rejectSizeQty = expectedRejectGrossForGroup(mrpId, warna, lengan, s.batches, s.results);

  const { data: oldAutoRejects } = await db.from("production_results").select("id").eq("group_key", groupKey).eq("vendor_produksi", vendorProduksi).eq("kind", "REJECT").is("note", null);
  if (oldAutoRejects && oldAutoRejects.length > 0) {
    await db.from("production_results").delete().in("id", oldAutoRejects.map((r) => r.id));
  }

  if (Object.keys(rejectSizeQty).length > 0) {
    const { data: maklonRow } = await db.from("maklon_pos").select("id").eq("mrp_id", mrpId).eq("vendor_produksi", vendorProduksi).order("id").limit(1).maybeSingle();
    const id = await nextReadableId("PR");
    await db.from("production_results").insert({ id, group_key: groupKey, mrp_id: mrpId, vendor_produksi: vendorProduksi, po_id: maklonRow?.id ?? "", warna, lengan, kind: "REJECT", recorded_at: nowIso() });
    await db.from("production_result_sizes").insert(Object.entries(rejectSizeQty).map(([size, qty]) => ({ production_result_id: id, size, qty })));
  }
}

/** TAHAP 1 dari 2 -- diklik dari tab FINISH GOOD begitu input Finish Good untuk 1 warna/lengan
 *  memang sudah final (tidak akan nambah lagi). Menghitung reject otomatis (cutting AKTUAL
 *  dikurangi Finish Good yang sudah diinput, lewat recomputeAutoRejectForGroup) dan menyimpannya
 *  ke production_results, TAPI SENGAJA belum mengunci Rework/Buang ke Sisa -- itu baru dikunci di
 *  TAHAP 2 (markProductionGroupDoneAction, tab Final Produksi), supaya reject yang baru dihitung di
 *  sini masih sempat dirework jadi baju (ukuran/lengan lain) sebelum benar-benar final. Lihat
 *  migration 0013_production_group_fg_confirmed.sql untuk kolom fg_confirmed_at.
 *
 *  Item 18.2: baseline reject SEKARANG SELALU hasil cutting AKTUAL (actualCutSizesForGroup, lewat
 *  cuttingSizesForGroup yang sejak item 18.1 tidak fallback ke target rencana MRP lagi). Kalau
 *  grup ini punya batch yang SUDAH dicutting tapi belum SATU PUN diisi hasil cuttingnya (baseline
 *  kosong padahal ada batch tercutting), TOLAK -- dulu ini diam-diam jatuh balik ke target rencana
 *  MRP, itu ROOT CAUSE reject dobel-hitung (target 10, cutting aktual 8, FG 6 -> reject tampil 4,
 *  seharusnya 2). Grup TANPA batch cutting sama sekali (murni grup TUJUAN rework lintas lengan,
 *  lihat warnaLenganGroupsWithFg) baseline-nya memang kosong -- itu SAH, reject 0, tetap boleh
 *  confirm. */
export async function confirmFgDoneAction(groupKey: string, mrpId: string, vendorProduksi: string, warna: string, lengan: Lengan): Promise<ActionResult<void>> {
  return toActionResult(() => confirmFgDoneImpl(groupKey, mrpId, vendorProduksi, warna, lengan));
}

async function confirmFgDoneImpl(groupKey: string, mrpId: string, vendorProduksi: string, warna: string, lengan: Lengan): Promise<void> {
  const actor = await requireVendorSessionWithActor();
  assertSameVendor(actor.vendorId, vendorProduksi, "Grup produksi ini");
  const db = supabaseServer();
  const scope = await fetchProductionScopeForMrp(db, mrpId, vendorProduksi);

  const groupBatches = scope.batches.filter((b) => b.mrpId === mrpId && b.warna === warna && b.lengan === lengan && b.cuttingAt);
  const hasCutBatches = groupBatches.length > 0;
  const baseline = actualCutSizesForGroup(mrpId, warna, lengan, scope.batches);
  if (hasCutBatches && Object.keys(baseline).length === 0) {
    throw new Error('Isi "Input Hasil Cutting" untuk semua roll grup ini dulu — reject dihitung dari hasil cutting aktual, bukan dari target PO/MRP.');
  }
  // Revisi 2026-09-20 (owner: "Selesai" = menyelesaikan roll di gelombang itu saja, warna tidak dikunci): yang ditutup
  // HANYA roll terbuka yang SUDAH punya Finish Good (>0). Roll yang belum diisi sama sekali tetap terbuka (bisa dikerjakan
  // nanti), dan roll baru yang masuk sesudahnya tetap bisa diisi tanpa "Buka kunci". Pengiriman cukup butuh roll ditutup.
  const fgTotal = (b: ProductionBatch) => Object.values(b.fgSizeQty ?? {}).reduce((sum, q) => sum + q, 0);
  const toClose = groupBatches.filter((b) => !b.closedAt && fgTotal(b) > 0);
  const hasClosed = groupBatches.some((b) => !!b.closedAt);
  if (hasCutBatches && toClose.length === 0 && !hasClosed) {
    throw new Error("Belum ada roll dengan Finish Good untuk diselesaikan -- isi Finish Good dulu.");
  }
  await autoCloseOpenBatchesForGroup(db, toClose, actor.actorLabel);

  // Refetch scope (bukan reuse yang di atas) -- groupBatches/closedAt & production_results di atas
  // sudah berubah setelah autoCloseOpenBatchesForGroup (roll baru ditutup + kemungkinan baris FG
  // baru ter-log lewat logFgProgressDelta), recomputeAutoRejectForGroup harus baca kondisi TERKINI.
  await recomputeAutoRejectForGroup(db, groupKey, mrpId, vendorProduksi, warna, lengan);

  const { data: existing } = await db.from("production_group_meta").select("group_key").eq("group_key", groupKey).eq("vendor_produksi", vendorProduksi).maybeSingle();
  if (existing) await db.from("production_group_meta").update({ fg_confirmed_at: today() }).eq("group_key", groupKey).eq("vendor_produksi", vendorProduksi);
  else await db.from("production_group_meta").insert({ group_key: groupKey, mrp_id: mrpId, vendor_produksi: vendorProduksi, warna, lengan, fg_confirmed_at: today() });

  await maybeAdvanceMaklonToDelivery(mrpId, vendorProduksi);
}

/** Kebalikan confirmFgDoneAction -- buka kunci Finish Good grup ini supaya bisa input lagi.
 *  Ditolak kalau: (a) TAHAP 2 (Final Produksi) sudah dikunci duluan -- harus dibuka dulu di sana
 *  (undoProductionGroupDoneAction) sebelum bisa buka tahap 1; atau (b) reject hasil hitungan di
 *  sini SUDAH SEMPAT dirework/dibuang -- membuka lagi bisa bikin data reject/rework tidak
 *  konsisten (deduksi rework tanpa reject dasar yang jelas), jadi diblokir sebagai pengaman. */
export async function undoFgConfirmAction(groupKey: string): Promise<ActionResult<void>> {
  return toActionResult(() => undoFgConfirmImpl(groupKey));
}

async function undoFgConfirmImpl(groupKey: string): Promise<void> {
  const vendorId = await requireVendorSession();
  await undoFgConfirmCore(groupKey, vendorId);
}

/** Isi "Buka kunci Finish Good" -- dipisah dari undoFgConfirmImpl supaya dipakai juga oleh
 *  sysadminUndoFgConfirmAction. TIDAK di-export dan TIDAK memeriksa sesi -- pemanggil WAJIB sudah
 *  memeriksanya. */
async function undoFgConfirmCore(groupKey: string, vendorProduksi: string): Promise<void> {
  const db = supabaseServer();
  const { data: meta } = await db.from("production_group_meta").select("done_at,fg_confirmed_at").eq("group_key", groupKey).eq("vendor_produksi", vendorProduksi).maybeSingle();
  if (meta?.done_at) {
    throw new Error('Grup ini sudah "Selesai Produksi" di tab Final Produksi -- buka kunci itu dulu sebelum bisa buka kunci Finish Good.');
  }
  // reworkQtyForGroup/wasteQtyForGroup cuma butuh production_results GRUP INI (kind/groupKey/
  // sizeQty/note) -- di-scope by group_key langsung, bukan getFlowSnapshot() penuh.
  const { data: groupResultRows } = await db
    .from("production_results")
    .select("group_key, kind, note, production_result_sizes(size,qty)")
    .eq("group_key", groupKey)
    .eq("vendor_produksi", vendorProduksi);
  const groupResults: Pick<ProductionResult, "groupKey" | "kind" | "note" | "sizeQty">[] = (groupResultRows ?? []).map((r) => {
    const sizeQty: Record<string, number> = {};
    for (const s of r.production_result_sizes ?? []) sizeQty[s.size] = s.qty;
    return { groupKey: r.group_key, kind: r.kind, note: r.note ?? undefined, sizeQty };
  });
  if (reworkQtyForGroup(groupKey, groupResults as ProductionResult[]) > 0 || wasteQtyForGroup(groupKey, groupResults as ProductionResult[]) > 0) {
    throw new Error("Sebagian reject grup ini sudah dirework/dibuang ke sisa -- tidak bisa dibuka lagi supaya data reject tidak jadi tidak konsisten.");
  }
  const { data: oldAutoRejects } = await db.from("production_results").select("id").eq("group_key", groupKey).eq("vendor_produksi", vendorProduksi).eq("kind", "REJECT").is("note", null);
  if (oldAutoRejects && oldAutoRejects.length > 0) {
    await db.from("production_results").delete().in("id", oldAutoRejects.map((r) => r.id));
  }
  await db.from("production_group_meta").update({ fg_confirmed_at: null }).eq("group_key", groupKey).eq("vendor_produksi", vendorProduksi);

  // Revisi 2026-09-19 (bug: "klik Selesai Produksi salah / Buka kunci, roll tetap tertutup, tidak bisa
  // input lagi"): confirmFgDoneAction menutup SEMUA roll yang masih terbuka (autoCloseOpenBatchesForGroup),
  // tapi dulu "Buka kunci" cuma menghapus fg_confirmed_at -- roll-rollnya tetap tertutup selamanya
  // ("Semua roll grup ini sudah tertutup", form input FG hilang, tidak ada jalan membukanya lagi).
  // Sekarang roll yang ditutup pada tanggal konfirmasi itu ikut dibuka lagi, KECUALI yang sudah masuk
  // koli pengiriman (FG-nya sudah terkirim, tidak boleh dibuka lagi). FG yang sudah tersimpan tetap utuh.
  if (meta?.fg_confirmed_at) {
    const [mrpId, warna, lengan] = groupKey.split("|");
    const day = String(meta.fg_confirmed_at).slice(0, 10);
    const { data: closedRolls } = await db
      .from("production_batches")
      .select("id,closed_at")
      .eq("mrp_id", mrpId)
      .eq("warna", warna)
      .eq("lengan", lengan)
      .not("closed_at", "is", null);
    const candidateIds = (closedRolls ?? []).filter((b) => String(b.closed_at).slice(0, 10) === day).map((b) => b.id);
    if (candidateIds.length > 0) {
      const { data: shipped } = await db.from("delivery_koli_items").select("source_batch_id").in("source_batch_id", candidateIds);
      const shippedIds = new Set((shipped ?? []).map((r) => r.source_batch_id));
      const reopenIds = candidateIds.filter((id) => !shippedIds.has(id));
      if (reopenIds.length > 0) {
        const { error: reopenErr } = await db.from("production_batches").update({ closed_at: null }).in("id", reopenIds);
        if (reopenErr) throw new Error(reopenErr.message);
      }
    }
  }
}

/** TAHAP 2 dari 2 -- diklik dari tab FINAL PRODUKSI, SETELAH rework/buang ke sisa (kalau ada)
 *  juga sudah selesai. Ini yang benar-benar mengunci grup (Finish Good/Reject/Rework/Waste tidak
 *  bisa berubah lagi -- lihat guard di reworkRejectSizeAction/wasteRejectSizeAction). Butuh
 *  fg_confirmed_at (TAHAP 1) sudah terisi duluan -- reject tidak dihitung ulang di sini lagi,
 *  itu sudah tugas confirmFgDoneAction. PENTING (item 22, direvisi dari desain awal sesi ini):
 *  `done_at` di sini BUKAN LAGI gate Pengiriman -- FG sudah shippable begitu fg_confirmed_at
 *  (TAHAP 1) terisi (lihat gate di availableFgToShip di lib/mrp/derive.ts). `done_at` sekarang
 *  murni kunci final + basis status tepat-waktu/telat (productionStatusFromDates). */
export async function markProductionGroupDoneAction(groupKey: string, mrpId: string, vendorProduksi: string, warna: string, lengan: Lengan): Promise<void> {
  assertSameVendor(await requireVendorSession(), vendorProduksi, "Grup produksi ini");
  const db = supabaseServer();
  const { data: existing } = await db.from("production_group_meta").select("group_key,fg_confirmed_at").eq("group_key", groupKey).eq("vendor_produksi", vendorProduksi).maybeSingle();
  if (!existing?.fg_confirmed_at) {
    throw new Error('Selesaikan dulu Finish Good ("Selesai Produksi" di tab Finish Good) sebelum bisa Selesai Produksi di sini -- supaya reject sempat dihitung & dirework dulu kalau perlu.');
  }
  // Revisi 2026-09-20 (owner: Final = konfirmasi terakhir vendor): tidak boleh masih ada roll yang belum ditutup.
  const { data: openRolls } = await db
    .from("production_batches")
    .select("id")
    .eq("mrp_id", mrpId)
    .eq("vendor_produksi", vendorProduksi)
    .eq("warna", warna)
    .eq("lengan", lengan)
    .is("closed_at", null);
  if ((openRolls ?? []).length > 0) {
    throw new Error(`Masih ada ${(openRolls ?? []).length} roll di warna ini yang belum selesai -- selesaikan di tab Finish Good dulu sebelum Final Produksi.`);
  }
  await db.from("production_group_meta").update({ done_at: today() }).eq("group_key", groupKey).eq("vendor_produksi", vendorProduksi);
  await maybeAdvanceMaklonToDelivery(mrpId, vendorProduksi);
}

/** Final Produksi OTOMATIS (owner 2026-12-11) -- dipanggil ProductionAutoComplete di portal vendor untuk warna·lengan yang sudah Selesai Produksi,
 *  semua rollnya tertutup, dan rejectnya tuntas (lihat autoFinalCandidates di derive.ts). Guard sama dengan markProductionGroupDoneAction, ditambah:
 *  sisa reject > 0 tanpa remark ditolak. Bedanya: done_at = tanggal aktivitas produksi TERAKHIR grup ini (Selesai Produksi, roll ditutup,
 *  FG/reject/rework/buang tercatat), bukan hari ini -- supaya warna lama yang baru terselesaikan otomatis tidak tercatat DELAY berminggu-minggu
 *  di status ONTIME/DELAY internal (productionStatusFromDates). Tidak pernah lebih dari hari ini. */
export async function autoFinalizeProductionGroupAction(groupKey: string, mrpId: string, vendorProduksi: string, warna: string, lengan: Lengan): Promise<ActionResult<{ doneAt: string }>> {
  return toActionResult(() => autoFinalizeProductionGroupImpl(groupKey, mrpId, vendorProduksi, warna, lengan));
}
async function autoFinalizeProductionGroupImpl(groupKey: string, mrpId: string, vendorProduksi: string, warna: string, lengan: Lengan): Promise<{ doneAt: string }> {
  const actor = await requireVendorSessionWithActor();
  assertSameVendor(actor.vendorId, vendorProduksi, "Grup produksi ini");
  if (groupKey !== `${mrpId}|${warna}|${lengan}`) throw new Error("Grup produksi tidak cocok.");
  const db = supabaseServer();
  const { data: meta, error: metaErr } = await db
    .from("production_group_meta")
    .select("fg_confirmed_at,done_at,remark_sisa_reject")
    .eq("group_key", groupKey)
    .eq("vendor_produksi", vendorProduksi)
    .maybeSingle();
  if (metaErr) throw new Error(metaErr.message);
  if (!meta?.fg_confirmed_at) throw new Error("Warna ini belum Selesai Produksi.");
  if (meta.done_at) return { doneAt: String(meta.done_at).slice(0, 10) };
  const { data: rolls, error: rollErr } = await db
    .from("production_batches")
    .select("closed_at")
    .eq("mrp_id", mrpId)
    .eq("vendor_produksi", vendorProduksi)
    .eq("warna", warna)
    .eq("lengan", lengan);
  if (rollErr) throw new Error(rollErr.message);
  if ((rolls ?? []).some((r) => !r.closed_at)) throw new Error("Masih ada roll warna ini yang belum ditutup.");
  const { data: results, error: resErr } = await db
    .from("production_results")
    .select("kind,recorded_at,production_result_sizes(qty)")
    .eq("group_key", groupKey)
    .eq("vendor_produksi", vendorProduksi);
  if (resErr) throw new Error(resErr.message);
  const sisaReject = (results ?? [])
    .filter((r) => r.kind === "REJECT")
    .reduce((n, r) => n + ((r.production_result_sizes as { qty: number }[] | null) ?? []).reduce((a, s) => a + Number(s.qty ?? 0), 0), 0);
  if (sisaReject > 0 && !String(meta.remark_sisa_reject ?? "").trim()) throw new Error("Sisa reject warna ini belum dikonfirmasi.");
  const dates = [String(meta.fg_confirmed_at).slice(0, 10)];
  for (const r of rolls ?? []) if (r.closed_at) dates.push(String(r.closed_at).slice(0, 10));
  for (const r of results ?? []) if (r.recorded_at) dates.push(localDateString(new Date(r.recorded_at)));
  const todayStr = today();
  const doneAt = dates.reduce((a, b) => (b > a ? b : a), dates[0]);
  const finalDate = doneAt > todayStr ? todayStr : doneAt;
  const { error } = await db.from("production_group_meta").update({ done_at: finalDate }).eq("group_key", groupKey).eq("vendor_produksi", vendorProduksi).is("done_at", null);
  if (error) throw new Error(error.message);
  await maybeAdvanceMaklonToDelivery(mrpId, vendorProduksi);
  await logVendorAction(actor, `Final Produksi otomatis ${warna} · ${lengan} (${mrpId}), tanggal ${finalDate}`, "production_group_meta", groupKey);
  return { doneAt: finalDate };
}

/** Item 21 (feedback batch 2026-09-04): "Close PO" untuk siklus produksi PARSIAL -- menutup SATU
 *  PO Produksi (mrpId+vendorProduksi) sekaligus, SEMUA warna/lengan-nya bersamaan (bukan satu per
 *  satu, sesuai keputusan OQ6a). Reference pattern: closePoWithReasonAction (Procurement, PO
 *  Material) -- reason wajib, audit row `maklon_po_cancelled_lines`, notifikasi.
 *
 *  Langkah: (a) reason wajib; (b) tiap grup warna/lengan PO ini yang BELUM `done_at` -- kalau
 *  belum `fg_confirmed_at` juga, hitung reject dulu (recomputeAutoRejectForGroup, item 18.4) baru
 *  isi fg_confirmed_at, lalu set done_at (mengunci grup itu, sama seperti TAHAP 2 biasa); (c) set
 *  closed_at/close_reason di maklon_pos; (d) audit row; (e) notifikasi procurement+finance+vendor.
 *
 *  Item 22 (REVISI dari draft awal): closed_at di sini JUGA memblokir Pengiriman -- termasuk FG
 *  yang SUDAH fgConfirmed sebelum ditutup tapi belum sempat masuk koli (lihat gate di
 *  availableFgToShip, derive.ts). Koli yang sudah dibuat/terkirim SEBELUM PO ditutup tidak
 *  terpengaruh (itu sudah masa lalu). */
export async function closeProductionPoAction(maklonPoId: string, reason: string): Promise<void> {
  const vendorId = await requireVendorSession();
  if (!reason || !reason.trim()) throw new Error("Alasan penutupan PO wajib diisi.");
  const db = supabaseServer();
  const { data: po } = await db.from("maklon_pos").select("id,mrp_id,vendor_produksi,closed_at").eq("id", maklonPoId).maybeSingle();
  if (!po) throw new Error("PO Produksi tidak ditemukan.");
  if (po.vendor_produksi !== vendorId) throw new Error("PO ini bukan milik vendor Anda.");
  if (po.closed_at) return;

  const scope = await fetchProductionScopeForMrp(db, po.mrp_id, po.vendor_produksi);
  const groups = warnaLenganGroupsWithFg(po.mrp_id, po.vendor_produksi, scope.batches, scope.results);
  for (const g of groups) {
    const groupKey = `${po.mrp_id}|${g.warna}|${g.lengan}`;
    const { data: meta } = await db.from("production_group_meta").select("group_key,fg_confirmed_at,done_at").eq("group_key", groupKey).eq("vendor_produksi", po.vendor_produksi).maybeSingle();
    if (meta?.done_at) continue;
    // Revisi 2026-09-20: reject dihitung dari roll TERTUTUP -- roll terbuka yang sudah punya Finish Good ditutup dulu
    // (yang belum diisi sama sekali dibiarkan, sisa PO memang tidak diproduksi), baru reject dihitung dari kondisi terkini.
    const openWithFg = scope.batches.filter(
      (b) => b.warna === g.warna && b.lengan === g.lengan && b.cuttingAt && !b.closedAt && Object.values(b.fgSizeQty ?? {}).reduce((sum, q) => sum + q, 0) > 0
    );
    await autoCloseOpenBatchesForGroup(db, openWithFg);
    await recomputeAutoRejectForGroup(db, groupKey, po.mrp_id, po.vendor_produksi, g.warna, g.lengan);
    if (meta) {
      await db.from("production_group_meta").update({ fg_confirmed_at: meta.fg_confirmed_at ?? today(), done_at: today() }).eq("group_key", groupKey).eq("vendor_produksi", po.vendor_produksi);
    } else {
      await db
        .from("production_group_meta")
        .insert({ group_key: groupKey, mrp_id: po.mrp_id, vendor_produksi: po.vendor_produksi, warna: g.warna, lengan: g.lengan, fg_confirmed_at: today(), done_at: today() });
    }
  }

  await db.from("maklon_pos").update({ closed_at: today(), close_reason: reason.trim() }).eq("id", maklonPoId);
  await db.from("maklon_po_cancelled_lines").insert({ maklon_po_id: maklonPoId, note: `Close PO: ${reason.trim()}`, rolls: 0, from_vendor: "Vendor Produksi", time: nowClock() });
  await insertNotification(
    notif(`PO Produksi ${maklonPoId} (${po.mrp_id}) ditutup oleh vendor — alasan: ${reason.trim()}. Sisa Finish Good yang belum masuk koli tidak bisa dikirim lagi.`, ["procurement", "finance"])
  );
  await insertNotification(notif(`PO Produksi ${maklonPoId} (${po.mrp_id}) sudah Anda tutup (Close PO) — alasan: ${reason.trim()}.`, ["vendorMaklon"], po.vendor_produksi));
}

/** Kebalikan closeProductionPoAction (2026-09-06) -- sengaja TIDAK ada sebelumnya (Close PO
 *  didesain sebagai penutupan yang deliberate/final, lihat komentar closeProductionPoAction).
 *  Ditambahkan karena bug fetchProductionScopeForMrp (lihat komentar di fungsi itu) sempat bikin
 *  "Selesai Produksi" biasa selalu gagal diam-diam, jadi vendor terpaksa pakai Close PO sebagai
 *  jalan pintas -- tanpa ini, PO yang kelanjur ditutup gara-gara bug itu TIDAK PERNAH bisa dikirim
 *  lagi walau bug-nya sudah diperbaiki. Cuma membuka gerbang Pengiriman lagi (`closed_at`/
 *  `close_reason` dikosongkan) -- TIDAK menyentuh fg_confirmed_at/done_at per grup warna/lengan
 *  yang sudah dikunci Close PO; kalau reject grup tertentu perlu dihitung ulang (mis. gara-gara
 *  bug di atas), buka kunci granular per grup lewat "Buka kunci ↺" di tab Final Produksi/Finish
 *  Good seperti biasa, baru "Selesai Produksi" lagi. */
export async function reopenProductionPoAction(maklonPoId: string): Promise<void> {
  const vendorId = await requireVendorSession();
  const db = supabaseServer();
  const { data: po } = await db.from("maklon_pos").select("id,mrp_id,vendor_produksi,closed_at").eq("id", maklonPoId).maybeSingle();
  if (!po) throw new Error("PO Produksi tidak ditemukan.");
  if (po.vendor_produksi !== vendorId) throw new Error("PO ini bukan milik vendor Anda.");
  if (!po.closed_at) return;
  await db.from("maklon_pos").update({ closed_at: null, close_reason: null }).eq("id", maklonPoId);
  await insertNotification(notif(`PO Produksi ${maklonPoId} (${po.mrp_id}) dibuka kembali oleh vendor — Pengiriman untuk sisa Finish Good bisa dilanjutkan lagi.`, ["procurement", "finance"]));
}

// =========================================================================
// Delivery
// =========================================================================

/** Item 2026-09-10 (migration 0024, "roll boleh dikirim sebagian"): pertahanan berlapis SISI
 *  SERVER terhadap balapan antar-tab/vendor -- klien (halaman Pengiriman) sudah men-clamp qty ke
 *  sisa roll yang dilihatnya SAAT input, tapi snapshot itu bisa basi begitu request lain (tab lain,
 *  atau koli lain yang baru saja disimpan) mengklaim sisa yang sama lebih dulu. Di sini snapshot
 *  di-fetch ULANG (fresh) tepat sebelum insert, sisa per (roll,size) dihitung lewat fungsi yang
 *  SAMA (`rollRemainingBySizeForMrp`) yang dipakai UI utk menampilkan sisa -- tiap item ber-
 *  `sourceBatchId` di-clamp ke sisa itu (dikurangi berjalan kalau 1 submission py >1 item roll+size
 *  yang sama), item yang qty-nya jadi 0 dibuang. `excludeKoliId` diteruskan APA ADANYA supaya edit
 *  koli yang sudah ada tidak salah menganggap qty koli itu sendiri sebagai "sudah terpakai orang
 *  lain" (lihat pemanggil). Item TANPA `sourceBatchId` (Rework/legacy) tidak disentuh sama sekali. */
async function clampDeliveryItemsBySourceBatch(items: DeliveryKoliItem[], mrpId: string, vendorProduksi: string, excludeKoliId: string | undefined): Promise<DeliveryKoliItem[]> {
  if (!items.some((it) => it.sourceBatchId || it.kind === "REJECT")) return items;
  const snapshot = await getFlowSnapshot();
  const remainingRows = rollRemainingBySizeForMrp(mrpId, vendorProduksi, snapshot.productionBatches, snapshot.deliveryKolis, snapshot.maklonPOs, snapshot.productionGroupMeta, excludeKoliId);
  const remainingByRoll = new Map(remainingRows.map((r) => [r.roll.id, { ...r.remaining }]));
  // Reject (owner 2026-10-23): hanya sisa reject yang remark-nya sudah dikonfirmasi -- dihitung ULANG di server, bukan dari klien.
  const maklonPO = snapshot.maklonPOs.find((p) => p.mrpId === mrpId && p.vendorProduksi === vendorProduksi);
  const rejectRemaining = new Map<string, number>();
  if (!maklonPO?.closedAt) {
    for (const r of availableRejectToShip(mrpId, vendorProduksi, snapshot.productionResults, snapshot.deliveryKolis, snapshot.productionGroupMeta, excludeKoliId)) {
      rejectRemaining.set(r.warna + "|" + r.lengan + "|" + r.size, r.available);
    }
  }
  return items
    .map((it) => {
      if (it.kind === "REJECT") {
        const key = it.warna + "|" + it.lengan + "|" + it.size;
        const avail = rejectRemaining.get(key) ?? 0;
        const qty = Math.min(it.qty, avail);
        rejectRemaining.set(key, avail - qty);
        return { ...it, qty, sourceBatchId: undefined };
      }
      if (!it.sourceBatchId) return it;
      const remaining = remainingByRoll.get(it.sourceBatchId);
      const avail = remaining?.[it.size] ?? 0;
      const qty = Math.min(it.qty, avail);
      if (remaining) remaining[it.size] = avail - qty;
      return { ...it, qty };
    })
    .filter((it) => it.qty > 0);
}

/** PERFORMA (owner-reported: tombol "Simpan koli" terasa nge-freeze): mengembalikan DeliveryKoli
 *  yang baru dibuat (id-nya baru diketahui SETELAH nextReadableId di sini, jadi tidak bisa
 *  ditebak optimistic di client SEBELUM ini selesai -- lihat catatan serupa di
 *  addVendorInvoiceAdjustment/store.ts) supaya store.ts bisa langsung nge-patch state DARI HASIL
 *  NYATA ini (pola sama updateBatchToCuttingAction/sendPoToFinanceAction), TANPA menunggu
 *  backgroundRefresh (snapshot 32-tabel) cuma untuk koli baru ini muncul di daftar. */
/** Nomor koli hanya boleh angka (owner 2026-10-27) dan tanpa angka 0 di depan (owner 2026-11-11: 1, 2, ... 10, ... 100, bukan 001); dicek dan dinormalkan di server, bukan hanya
 *  di kolom isian. Mengembalikan nomor yang disimpan ("007" -> "7"). */
function normalizeNoKoliOrThrow(noKoli: string): string {
  const s = noKoli.trim();
  if (!/^\d+$/.test(s)) throw new Error("Nomor koli hanya boleh berisi angka (mis. 1, 2, 10).");
  const n = s.replace(/^0+/, "");
  if (!n) throw new Error("Nomor koli harus 1 atau lebih.");
  return n;
}

/** Pemeriksaan SESUDAH simpan koli (owner 2026-11-06, kasus W40 PUTIH BLUISH 2XL: dua koli tersimpan berurutan memakai asal roll yang sama, 230 pcs
 *  tercatat dua kali): clamp di clampDeliveryItemsBySourceBatch membaca data lalu menulis tanpa kunci, jadi dua penyimpanan yang berjalan hampir
 *  bersamaan (atau pembacaan yang basi) sama-sama lolos. Di sini DIBACA LANGSUNG dari database (bukan snapshot) tepat setelah insert: untuk tiap
 *  roll+size yang disentuh koli ini, total qty di SEMUA koli tidak boleh melebihi Finish Good roll itu. Roll yang terkirim lewat koli lama
 *  (level-koli) dilewati. Kembalian = daftar keterangan pelanggaran (kosong = aman). Kalau pembacaan gagal, pemeriksaan dilewati (tidak
 *  memblokir vendor karena gangguan sesaat). */
async function findKoliRollOverbooking(db: SupabaseClient, items: DeliveryKoliItem[]): Promise<string[]> {
  const touched = new Set<string>();
  for (const it of items) if (it.sourceBatchId && it.qty > 0) touched.add(`${it.sourceBatchId}|${it.size}`);
  if (touched.size === 0) return [];
  const batchIds = Array.from(new Set(Array.from(touched, (k) => k.split("|")[0])));
  const [fgRes, shipRes, rollRes, legacyRes] = await Promise.all([
    db.from("production_batch_fg_sizes").select("production_batch_id,size,qty").in("production_batch_id", batchIds),
    db.from("delivery_koli_items").select("source_batch_id,size,qty").in("source_batch_id", batchIds),
    db.from("production_batches").select("id,code_roll").in("id", batchIds),
    db.from("delivery_koli_batches").select("production_batch_id").in("production_batch_id", batchIds),
  ]);
  if (fgRes.error || shipRes.error || rollRes.error || legacyRes.error) {
    console.warn("findKoliRollOverbooking: pembacaan gagal, pemeriksaan dilewati —", fgRes.error?.message ?? shipRes.error?.message ?? rollRes.error?.message ?? legacyRes.error?.message);
    return [];
  }
  const legacy = new Set((legacyRes.data ?? []).map((r) => r.production_batch_id as string));
  const codeById = new Map((rollRes.data ?? []).map((r) => [r.id as string, (r.code_roll as string | null) ?? (r.id as string)]));
  const fg = new Map<string, number>();
  for (const r of fgRes.data ?? []) fg.set(`${r.production_batch_id}|${r.size}`, (fg.get(`${r.production_batch_id}|${r.size}`) ?? 0) + Number(r.qty));
  const shipped = new Map<string, number>();
  for (const r of shipRes.data ?? []) shipped.set(`${r.source_batch_id}|${r.size}`, (shipped.get(`${r.source_batch_id}|${r.size}`) ?? 0) + Number(r.qty));
  const problems: string[] = [];
  for (const key of touched) {
    const [batchId, size] = key.split("|");
    if (legacy.has(batchId)) continue;
    const have = fg.get(key) ?? 0;
    const used = shipped.get(key) ?? 0;
    if (used > have) problems.push(`roll ${codeById.get(batchId) ?? batchId} size ${size}: tercatat ${used} pcs di koli, padahal Finish Good roll ini ${have} pcs`);
  }
  return problems;
}

function koliOverbookMessage(problems: string[]): string {
  return (
    "Koli tidak disimpan karena bentrok dengan koli lain yang baru saja disimpan (" +
    problems.join("; ") +
    "). Isi koli sudah dikembalikan seperti semula. Muat ulang halaman (Ctrl+Shift+R), lalu isi koli lagi."
  );
}

export async function createDeliveryKoliAction(input: { mrpId: string; vendorProduksi: string; ekspedisi: string; noKoli: string; items: DeliveryKoliItem[] }): Promise<ActionResult<DeliveryKoli>> {
  return toActionResultKeepAuth(() => createDeliveryKoliImpl(input));
}

async function createDeliveryKoliImpl(input: { mrpId: string; vendorProduksi: string; ekspedisi: string; noKoli: string; items: DeliveryKoliItem[] }): Promise<DeliveryKoli> {
  const noKoli = normalizeNoKoliOrThrow(input.noKoli);
  const actor = await requireVendorSessionWithActor();
  assertSameVendor(actor.vendorId, input.vendorProduksi, "Koli ini");
  const db = supabaseServer();
  const items = await clampDeliveryItemsBySourceBatch(input.items, input.mrpId, input.vendorProduksi, undefined);
  const id = await nextReadableId("KOLI");
  const createdAt = today();
  const { error } = await db.from("delivery_kolis").insert({ id, mrp_id: input.mrpId, vendor_produksi: input.vendorProduksi, ekspedisi: input.ekspedisi, no_koli: noKoli, created_at: createdAt });
  if (error) throw new Error(error.message);
  if (items.length > 0) {
    // BUG FIX SEKALIAN (ditemukan saat menambah `source_batch_id`, migration 0024): insert ini dulu
    // TIDAK PERNAH dicek error-nya sama sekali -- gagal (mis. migration belum di-apply, kolom
    // `source_batch_id` belum ada) berarti koli tersimpan KOSONG (delivery_kolis ada, items-nya
    // NOL) TANPA vendor tahu sama sekali "Simpan koli" sebenarnya gagal separuh jalan. Sekarang
    // dicek & di-throw -- pola sama material_claim_photos (HARUS menggagalkan seluruh aksi supaya
    // user tahu, bukan diam-diam hilang), krusial di sini karena source_batch_id JUGA basis
    // pelacakan "roll sudah kepakai koli mana" (rollRemainingBySizeForMrp) -- kalau diam-diam gagal
    // tersimpan, roll yang SUDAH terkirim bisa muncul lagi sebagai "tersedia" di koli berikutnya.
    const { error: itemsErr } = await db
      .from("delivery_koli_items")
      .insert(items.map((it) => ({ delivery_koli_id: id, warna: it.warna, lengan: it.lengan, size: it.size, qty: it.qty, kind: it.kind, usia: it.usia ?? null, source_batch_id: it.sourceBatchId ?? null })));
    if (itemsErr) throw new Error(itemsErr.message);
    // Pemeriksaan sesudah simpan (lihat findKoliRollOverbooking): bentrok antar-roll -> koli dibatalkan seluruhnya.
    const overbooked = await findKoliRollOverbooking(db, items);
    if (overbooked.length > 0) {
      await db.from("delivery_koli_items").delete().eq("delivery_koli_id", id);
      await db.from("delivery_kolis").delete().eq("id", id);
      throw new Error(koliOverbookMessage(overbooked));
    }
  }
  await stampActor(db, "delivery_kolis", [id], { created_by: actor.actorLabel });
  await logVendorAction(actor, `Buat koli ${noKoli} (${items.length} item)`, "delivery_kolis", id);
  return { id, mrpId: input.mrpId, vendorProduksi: input.vendorProduksi, ekspedisi: input.ekspedisi, noKoli, items, createdAt, createdBy: actor.actorLabel };
}

/** Item 2026-09-11 (feedback: "Checkbox Koli yang mau dikirim (disamakan ekspedisinya - jadi satu
 *  resi)", migration 0026) -- pengganti setKoliEkspedisiAction lama (migration 0024): SATU aksi
 *  atomik yang set `ekspedisi`+catatan+foto+no resi utk >=1 koli SEKALIGUS, SEMUANYA dapat
 *  `resiGroupId` BARU yang sama (SETIAP koli, termasuk yang dikirim sendirian, SELALU lewat jalur
 *  ini begitu ekspedisinya di-set -- "grup isi 1" bukan jalur khusus terpisah, lihat
 *  koliOngkirShare di derive.ts). Foto (SAMA persis utk semua koli dalam grup) diduplikasi ke
 *  tiap baris `delivery_koli_ekspedisi_photos` (pola sama material_claim_photos -- 1 baris per
 *  koli, bukan per grup) supaya `getDeliveryKoliEkspedisiPhotoAction` (dipanggil per koliId di
 *  seluruh app) tetap jalan apa adanya. Validasi foto server-side sama persis pola
 *  material_claim_photos.
 *
 *  Revisi 2026-09-12 (user-reported): `note` (catatan ekspedisi) DIBUAT OPSIONAL -- dulu wajib
 *  diisi sama seperti no resi/foto, terlalu memberatkan untuk kasus yang memang tidak ada catatan
 *  tambahan. `noResi` & foto TETAP wajib (tidak disentuh). */
export async function setKoliEkspedisiResiGroupAction(
  koliIds: string[],
  ekspedisi: string,
  note: string,
  noResi: string,
  photo: { dataUrl: string; fileName?: string },
  beratByKoli: Record<string, number> = {}
): Promise<ActionResult<void>> {
  // Dikembalikan sebagai nilai (bukan dilempar) supaya pesan "No resi sudah ada" sampai ke vendor di production.
  return toActionResultKeepAuth(() => setKoliEkspedisiResiGroupImpl(koliIds, ekspedisi, note, noResi, photo, beratByKoli));
}

async function setKoliEkspedisiResiGroupImpl(
  koliIds: string[],
  ekspedisi: string,
  note: string,
  noResi: string,
  photo: { dataUrl: string; fileName?: string },
  // Revisi 2026-09-19 (owner: "flow di ekspedisi harus timbang dulu baru keluar resinya"): berat
  // TIAP koli sekarang diinput di dialog ini (dulu di tabel "Sudah ada ekspedisi" sebelum Delivery)
  // dan disimpan bareng ekspedisi+resi. Wajib > 0 untuk SEMUA koli yang diproses.
  beratByKoli: Record<string, number>
): Promise<void> {
  const actor = await requireVendorSessionWithActor();
  const vendorId = actor.vendorId;
  if (koliIds.length === 0) return;
  if (!ekspedisi.trim()) throw new Error("Pilih ekspedisi dulu.");
  if (!noResi.trim()) throw new Error("No resi wajib diisi.");
  if (koliIds.some((id) => !(Number(beratByKoli[id]) > 0))) throw new Error("Berat semua koli harus diisi (> 0) sebelum set ekspedisi & resi.");
  if (!photo.dataUrl.startsWith("data:image/")) throw new Error("Foto lampiran tidak valid -- harus berupa gambar.");
  const base64Part = photo.dataUrl.slice(photo.dataUrl.indexOf(",") + 1);
  const approxBytes = Math.floor((base64Part.length * 3) / 4);
  if (approxBytes > 700 * 1024) throw new Error("Foto lampiran terlalu besar -- ambil ulang dengan resolusi lebih kecil.");
  const db = supabaseServer();

  // Kepemilikan + belum delivered -- cegah vendor A menyentuh koli vendor B, & cegah ekspedisi/
  // resi koli yang SUDAH terkirim diubah lewat sini (harusnya sudah final).
  const { data: rows } = await db.from("delivery_kolis").select("id,vendor_produksi,delivered_at,no_koli,mrp_id").in("id", koliIds);
  const validRows = (rows ?? []).filter((r) => r.vendor_produksi === vendorId && !r.delivered_at);
  const validIds = validRows.map((r) => r.id);
  if (validIds.length === 0) return;

  // Owner 2026-11-13: nomor koli tidak boleh sama di dalam satu resi. Koli yang dicentang untuk satu resi (bisa dari beberapa MRP) harus bernomor berbeda; yang
  // kembar ditolak sebelum ada yang ditulis. Nomor yang sama di resi BERBEDA tetap boleh.
  // Revisi owner 2026-12-08: nomor yang sama pada MRP BERBEDA dalam satu resi boleh; kembar hanya kalau nomor dan MRP sama.
  const dupNos = duplicateKoliNumbers(validRows.map((r) => ({ noKoli: r.no_koli, mrpId: r.mrp_id })));
  if (dupNos.length > 0) {
    throw new Error(
      `Nomor koli ${dupNos.map((d) => `${d.no}${d.mrpIds.length > 0 ? ` (MRP ${d.mrpIds.join(", ")})` : ""}`).join(", ")} dipakai lebih dari satu koli pada MRP yang sama dalam resi ini. Nomor koli tidak boleh sama untuk MRP yang sama dalam satu resi. Ubah nomor koli lewat Edit, atau kirim koli yang bernomor sama dengan resi terpisah.`
    );
  }

  // Owner 2026-11-06: satu nomor resi hanya boleh dipakai SATU kali -- ditolak kalau sudah ada di koli lain (huruf besar/kecil dan spasi di
  // ujung tidak dibedakan). Semua koli yang memang satu resi harus dipilih bersamaan lalu di-set sekali. Dicek lintas SEMUA vendor (resi
  // dari ekspedisi unik), tapi rincian koli hanya disebut kalau milik vendor ini sendiri.
  const resiWanted = noResi.trim();
  const likePattern = resiWanted.replace(/[\\%_]/g, (c) => "\\" + c);
  const { data: dupRows, error: dupErr } = await db.from("delivery_kolis").select("id,vendor_produksi,no_koli,mrp_id").ilike("no_resi", likePattern).limit(20);
  if (dupErr) throw new Error(`Gagal memeriksa nomor resi: ${dupErr.message}`);
  const clash = (dupRows ?? []).filter((r) => !validIds.includes(r.id));
  if (clash.length > 0) {
    const own = clash.filter((r) => r.vendor_produksi === vendorId);
    throw new Error(
      own.length > 0
        ? `No resi "${resiWanted}" sudah dipakai untuk koli ${own.map((r) => `${r.no_koli ?? r.id} (MRP ${r.mrp_id})`).join(", ")}. Nomor resi tidak boleh sama. Kalau beberapa koli dikirim dengan satu resi, centang semua koli itu lalu isi resi satu kali saja.`
        : `No resi "${resiWanted}" sudah terdaftar di sistem. Nomor resi tidak boleh sama, periksa kembali nomor dari ekspedisi.`
    );
  }

  const resiGroupId = await nextReadableId("RESI");
  const notedAt = nowIso();
  const { error: photoErr } = await db
    .from("delivery_koli_ekspedisi_photos")
    .upsert(validIds.map((koliId) => ({ delivery_koli_id: koliId, data_url: photo.dataUrl, file_name: photo.fileName ?? null, uploaded_at: notedAt })));
  if (photoErr) throw new Error(`Gagal menyimpan foto lampiran: ${photoErr.message}`);
  const { error } = await db
    .from("delivery_kolis")
    .update({ ekspedisi, ekspedisi_note: note.trim(), ekspedisi_note_at: notedAt, no_resi: noResi.trim(), resi_group_id: resiGroupId })
    .in("id", validIds);
  if (error) throw new Error(error.message);
  await stampActor(db, "delivery_kolis", validIds, { shipped_by: actor.actorLabel });
  // Revisi 2026-09-19 (owner: "hilangkan fitur Delivery -- begitu ekspedisi & resi disimpan langsung
  // masuk Riwayat Pengiriman, tinggal Submit Invoice"): berat koli + delivered_at + notifikasi
  // Warehouse yang dulu dikerjakan deliverKoliResiGroupAction (tombol Delivery, sekarang dihapus
  // dari UI untuk alur normal) SEKARANG ikut di sini -- efeknya identik.
  const deliveredAt = today();
  for (const koliId of validIds) {
    const { error: weightErr } = await db.from("delivery_kolis").update({ berat_koli: Number(beratByKoli[koliId]), delivered_at: deliveredAt }).eq("id", koliId);
    if (weightErr) throw new Error(weightErr.message);
  }
  const noKoliLabel = validRows.map((r) => r.no_koli ?? r.id).join(", ");
  await insertNotification(notif(`Koli ${noKoliLabel} dari ${VENDOR_PRODUKSI[vendorId]?.name ?? vendorId} sedang dikirim`, ["warehouse"]));
  await logVendorAction(actor, `Set ekspedisi & resi ${noResi.trim()} untuk koli ${noKoliLabel}`, "delivery_kolis", validIds.join(","));
  // Integrasi WOS (2026-10-28, diubah 2026-11-06): resi berekspedisi berbiaya TIDAK dikirim di sini -- baru dikirim setelah Procurement memvalidasi Invoice
  // Ekspedisi-nya (saveEkspedisiInvoiceAction). Di sini hanya pengiriman internal (tanpa biaya ekspedisi) yang lolos dan langsung dikirim. Setelah respons selesai
  // (tidak menahan vendor) dan BEST-EFFORT -- kegagalan tidak pernah menggagalkan aksi ini. Mati kalau env WOS belum diisi.
  after(() => notifyWosResisReady([resiGroupId], { waitForPhotos: true }));
}

/** Ambil BYTE foto lampiran ekspedisi 1 koli on-demand -- `delivery_koli_ekspedisi_photos` sengaja
 *  DIKELUARKAN dari get_flow_snapshot_raw() (migration 0024, pola sama material_claim_photos)
 *  supaya payloadnya tidak ikut re-download di setiap refresh snapshot.
 *
 *  Item 2026-09-10 (Procurement "Invoice Vendor" & Finance "Payment Maklon" minta bisa lihat
 *  lampiran ekspedisi sebelum approve/bayar): dulu HANYA `requireVendorSession()` (cuma dipanggil
 *  dari Riwayat Pengiriman vendor sendiri) -- sekarang dibuka juga untuk procurement/finance,
 *  pola SAMA PERSIS `getInvoicePaymentProofAction` di atas (vendor dicek KEPEMILIKAN koli-nya,
 *  internal role dicek lewat requireAnyInternalRole). */
export async function getDeliveryKoliEkspedisiPhotoAction(koliId: string): Promise<{ dataUrl: string; fileName?: string } | null> {
  const session = await requireSession();
  // Akses internal diperiksa DULU: satu browser bisa memuat login internal dan login vendor sekaligus (sama seperti getInvoicePaymentProofAction),
  // dan dulu sesi yang kebetulan juga login sebagai vendor selalu dicek sebagai vendor sehingga Procurement/Finance ditolak "bukan milik vendor Anda".
  const internalOk = ["procurement", "finance", "sysadmin"].some((r) => session.internalRoles.includes(r as (typeof session.internalRoles)[number]));
  if (!internalOk) {
    if (!session.vendorId) requireAnyInternalRole(session, ["procurement", "finance", "sysadmin"]);
    const { data: koli } = await supabaseServer().from("delivery_kolis").select("vendor_produksi").eq("id", koliId).maybeSingle();
    if (koli?.vendor_produksi !== session.vendorId) throw new Error("Forbidden: koli ini bukan milik vendor Anda.");
  }
  const db = supabaseServer();
  const { data } = await db.from("delivery_koli_ekspedisi_photos").select("data_url,file_name").eq("delivery_koli_id", koliId).maybeSingle();
  if (!data) return null;
  return { dataUrl: data.data_url, fileName: data.file_name ?? undefined };
}

/** Item 2026-09-11 (feedback: "berat dan delivery itu digabung jadi satu aksi ... berat per koli
 *  tetap dihitung per koli", migration 0026) -- pengganti setKoliWeightAction+markKoliDeliveredAction
 *  lama (dulu dipanggil berurutan per koli dari UI) -- sekarang SATU aksi utk SELURUH grup resi
 *  sekaligus: berat TIAP koli (fisiknya beda-beda) disimpan satu-satu, lalu SEMUA koli dalam
 *  grup ditandai `delivered_at` BARENG. Ongkir yang DIBAYAR (dihitung dari total berat segrup,
 *  diprorata balik per koli) murni derived read-time lewat koliOngkirShare (derive.ts) -- TIDAK
 *  ada apa pun yang perlu dihitung/disimpan khusus di sini selain berat mentah tiap koli. */
export async function deliverKoliResiGroupAction(items: { koliId: string; beratKoli: number }[]): Promise<void> {
  const vendorId = await requireVendorSession();
  if (items.length === 0) return;
  if (items.some((it) => !(it.beratKoli > 0))) throw new Error("Berat semua koli dalam grup ini harus diisi (> 0) sebelum Delivery.");
  const db = supabaseServer();
  const koliIds = items.map((it) => it.koliId);
  const { data: rows } = await db.from("delivery_kolis").select("id,vendor_produksi,ekspedisi,resi_group_id,delivered_at,no_koli").in("id", koliIds);
  if (!rows || rows.length !== koliIds.length) throw new Error("Sebagian koli tidak ditemukan.");
  if (rows.some((r) => r.vendor_produksi !== vendorId)) throw new Error("Forbidden: sebagian koli bukan milik vendor Anda.");
  if (rows.some((r) => r.delivered_at)) return; // sudah delivered semua -- no-op, idempotent
  if (rows.some((r) => !r.ekspedisi)) throw new Error("Pilih ekspedisi dulu untuk semua koli di grup ini.");
  // Koli TANPA resi_group_id (data lama sebelum migration 0026) dianggap grup isi-dirinya-sendiri
  // (fallback ke id sendiri) -- mencegah client kirim campuran koli lama yang tidak benar2 satu
  // grup fisik yang sama.
  const groupIds = new Set(rows.map((r) => r.resi_group_id ?? r.id));
  if (groupIds.size > 1) throw new Error("Koli yang dipilih bukan dari grup resi yang sama.");

  for (const it of items) {
    const { error } = await db.from("delivery_kolis").update({ berat_koli: it.beratKoli }).eq("id", it.koliId);
    if (error) throw new Error(error.message);
  }
  const { error: deliverErr } = await db.from("delivery_kolis").update({ delivered_at: today() }).in("id", koliIds);
  if (deliverErr) throw new Error(deliverErr.message);

  // Spec Portal Warehouse R18 -- Warehouse butuh tahu begitu ada koli baru "sedang dikirim" (siap
  // ditunggu di /warehouse/penerimaan begitu invoice-nya PAID nanti).
  const noKoliLabel = rows.map((r) => r.no_koli ?? r.id).join(", ");
  await insertNotification(notif(`Koli ${noKoliLabel} dari ${VENDOR_PRODUKSI[vendorId]?.name ?? vendorId} sedang dikirim`, ["warehouse"]));
}

// =========================================================================
// Vendor invoice (billing aktif)
// =========================================================================

export async function createVendorInvoiceAction(input: { vendorProduksi: string; lines: { mrpId: string; warna: string; lengan: Lengan; usia?: Usia; qty: number; ratePerPc: number }[]; note?: string }): Promise<void> {
  const actor = await requireVendorSessionWithActor();
  assertSameVendor(actor.vendorId, input.vendorProduksi, "Invoice ini");
  const db = supabaseServer();
  if (input.lines.length === 0) return;
  const id = await nextReadableId("VINV");
  const totalTagihan = input.lines.reduce((s, l) => s + l.qty * l.ratePerPc, 0);
  const { error } = await db.from("vendor_invoices").insert({
    id,
    vendor_produksi: input.vendorProduksi,
    total_tagihan: totalTagihan,
    net_tagihan: totalTagihan,
    status: "SUBMITTED",
    note: input.note ?? null,
    submitted_at: today(),
  });
  if (error) throw new Error(error.message);
  await stampActor(db, "vendor_invoices", [id], { submitted_by: actor.actorLabel });
  await db.from("vendor_invoice_lines").insert(
    input.lines.map((l) => ({ vendor_invoice_id: id, mrp_id: l.mrpId, warna: l.warna, lengan: l.lengan, usia: l.usia ?? null, qty: l.qty, rate_per_pc: l.ratePerPc, amount: l.qty * l.ratePerPc }))
  );
  await insertNotification(notif(`Invoice vendor baru ${id} menunggu review Procurement`, ["procurement"]));
}

/** Item 2026-09-11 (feedback: "ketika sudah final pengiriman nanti akan ada button submit
 *  invoice, jadi tidak ada lagi action apa2 di halaman Invoice & Payment", migration 0026) --
 *  pengganti alur "Create Invoice" manual (checkbox+qty+rate) yang DIHAPUS dari
 *  invoice-vendor-panel.tsx -- invoice sekarang diajukan LANGSUNG dari grup resi yang sudah
 *  delivered penuh, di halaman Pengiriman.
 *
 *  qty TIDAK PERNAH dipercaya dari client -- dihitung ULANG dari snapshot fresh
 *  (`resiGroupInvoiceLines`, derive.ts), pola sama `clampDeliveryItemsBySourceBatch` -- cuma
 *  `ratePerPc` per baris yang dipercaya dari client (keputusan bisnis, tidak bisa diturunkan
 *  otomatis dari data manapun). Reuse `createVendorInvoiceAction` APA ADANYA (bukan menulis ulang
 *  logic insert invoice) untuk baris hasil gabungan qty riil + rate dari client, lalu tandai
 *  SEMUA koliIds `resi_invoiced_at` supaya grup yang sama tidak bisa disubmit dua kali. */
export async function submitResiGroupInvoiceAction(koliIds: string[]): Promise<void> {
  const vendorId = await requireVendorSession();
  if (koliIds.length === 0) return;
  const db = supabaseServer();
  const { data: rows } = await db.from("delivery_kolis").select("id,vendor_produksi,delivered_at,resi_invoiced_at,resi_group_id,no_resi").in("id", koliIds);
  if (!rows || rows.length !== koliIds.length) throw new Error("Sebagian koli tidak ditemukan.");
  if (rows.some((r) => r.vendor_produksi !== vendorId)) throw new Error("Forbidden: sebagian koli bukan milik vendor Anda.");
  if (rows.some((r) => !r.delivered_at)) throw new Error("Semua koli dalam grup ini harus sudah Delivery dulu sebelum submit invoice.");
  if (rows.some((r) => r.resi_invoiced_at)) throw new Error("Grup pengiriman ini sudah pernah diajukan invoice-nya.");
  // Satu NOMOR resi = satu invoice (owner 2026-11-11): koli dari beberapa resi_group_id boleh digabung selama nomor resinya sama.
  const groupIds = new Set(rows.map((r) => resiNumberKey({ noResi: r.no_resi, resiGroupId: r.resi_group_id, id: r.id })));
  if (groupIds.size > 1) throw new Error("Koli yang dipilih bukan dari grup resi yang sama.");

  const snapshot = await getFlowSnapshot();
  const lines = resiGroupInvoiceLines(koliIds, snapshot.deliveryKolis);
  if (lines.length === 0) return;
  // Item revisi 2026-09-17 (owner: "kunci Harga Maklon di invoice vendor -- jangan bisa diketik
  // manual"): rate per pc TIDAK PERNAH lagi dipercaya dari client -- dihitung ULANG di sini dari
  // kapasitas kumulatif TRUE vendor ini (semua PO Produksi historisnya, lihat
  // vendorCumulativeQtyByLengan) + tier Standar/PKS Master Data Harga Maklon
  // (hargaMaklonRateInfo), PERSIS logika yang sama dipakai untuk badge estimasi di PO Approval
  // Procurement -- sekarang dijadikan otoritatif untuk invoice sungguhan (sama prinsipnya dengan
  // qty yang sudah lebih dulu tidak dipercaya dari client di action ini).
  const cumulativeByTipe = vendorCumulativeQtyByTipe(vendorId, snapshot.mrpDetails);
  const invoiceLines = lines.map((l) => ({
    mrpId: l.mrpId,
    warna: l.warna,
    lengan: l.lengan,
    usia: l.usia,
    qty: l.qty,
    ratePerPc: hargaMaklonLineRate(snapshot.hargaMaklon, vendorId, maklonTipeForWarna(l.mrpId, l.warna, l.lengan, snapshot.mrpDetails, l.usia), l.lengan, cumulativeByTipe).rate,
  }));

  await createVendorInvoiceAction({ vendorProduksi: vendorId, lines: invoiceLines });

  const { error } = await db.from("delivery_kolis").update({ resi_invoiced_at: nowIso() }).in("id", koliIds);
  if (error) throw new Error(error.message);
}

/** Dulu (SEMENTARA, owner 2026-10-30, selama Master Data Harga Maklon belum final) invoice vendor yang BELUM DIBAYAR (SUBMITTED, REVISION,
 *  APPROVED) dihitung ulang dari Master Data TERBARU. Owner 2026-11-14: pakai nilai nominal maklon yang diajukan vendor ke Finance, jadi
 *  harga baris invoice DIKUNCI saat vendor mengajukan (`submitResiGroupInvoiceAction`) dan tidak berubah lagi walau Master Data diubah.
 *  Fungsi hitung ulang di bawah tetap ada tetapi tidak berjalan selama flag ini false; ubah ke true untuk mengembalikan perilaku lama. */
const MAKLON_RATE_LIVE_UNTIL_PAID = false;

/** Hitung ulang rate per pc + total semua invoice vendor yang belum PAID dari Master Data Harga Maklon sekarang (per tipe kategori+lengan).
 *  Mengembalikan jumlah invoice yang berubah. */
async function repriceUnpaidVendorInvoices(): Promise<number> {
  if (!MAKLON_RATE_LIVE_UNTIL_PAID) return 0;
  const db = supabaseServer();
  const { data: invs, error: invErr } = await db.from("vendor_invoices").select("id,vendor_produksi").neq("status", "PAID");
  if (invErr) throw new Error(invErr.message);
  if (!invs || invs.length === 0) return 0;
  const partlyPaid = await invoicesWithPaidPart(db, invs.map((i) => i.id));
  const vendorByInvoice = new Map(invs.filter((i) => !partlyPaid.has(i.id)).map((i) => [i.id, i.vendor_produksi as string]));
  const { data: lines, error: lineErr } = await db
    .from("vendor_invoice_lines")
    .select("id,vendor_invoice_id,mrp_id,warna,lengan,usia,qty,rate_per_pc")
    .in("vendor_invoice_id", Array.from(vendorByInvoice.keys()));
  if (lineErr) throw new Error(lineErr.message);
  const snapshot = await getFlowSnapshot();
  if (snapshot.hargaMaklon.length === 0) return 0; // master belum termuat -- jangan menimpa dengan harga fallback
  const cumByVendor = new Map<string, Record<string, number>>();
  const totals = new Map<string, number>();
  const changed = new Set<string>();
  const updates: PromiseLike<unknown>[] = [];
  for (const l of lines ?? []) {
    const vendor = vendorByInvoice.get(l.vendor_invoice_id);
    if (!vendor) continue;
    let cum = cumByVendor.get(vendor);
    if (!cum) {
      cum = vendorCumulativeQtyByTipe(vendor, snapshot.mrpDetails);
      cumByVendor.set(vendor, cum);
    }
    const tipe = maklonTipeForWarna(l.mrp_id, l.warna, l.lengan, snapshot.mrpDetails, (l.usia ?? undefined) as Usia | undefined);
    const rate = hargaMaklonLineRate(snapshot.hargaMaklon, vendor, tipe, l.lengan, cum).rate;
    totals.set(l.vendor_invoice_id, (totals.get(l.vendor_invoice_id) ?? 0) + l.qty * rate);
    if (rate !== Number(l.rate_per_pc)) {
      changed.add(l.vendor_invoice_id);
      updates.push(db.from("vendor_invoice_lines").update({ rate_per_pc: rate, amount: l.qty * rate }).eq("id", l.id).then((r) => { if (r.error) throw new Error(r.error.message); }));
    }
  }
  await Promise.all(updates);
  for (const id of changed) {
    const total = totals.get(id) ?? 0;
    const { error } = await db.from("vendor_invoices").update({ total_tagihan: total, net_tagihan: total }).eq("id", id);
    if (error) throw new Error(error.message);
  }
  return changed.size;
}

/** Tombol "Terapkan harga master terbaru" di Procurement/Finance -- menjalankan repriceUnpaidVendorInvoices secara manual. */
export async function repriceVendorInvoicesAction(): Promise<ActionResult<number>> {
  try {
    requireAnyInternalRole(await requireSession(), ["procurement", "finance"]);
    return { ok: true, data: await repriceUnpaidVendorInvoices() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Setelah Master Data Harga Maklon berubah: invoice yang belum dibayar ikut dihitung ulang. Gagal di sini TIDAK menggagalkan edit master
 *  (tombol manual masih bisa dipakai), cuma dicatat. */
async function repriceAfterMasterChange(): Promise<void> {
  try {
    await repriceUnpaidVendorInvoices();
  } catch (e) {
    console.error("[repriceAfterMasterChange]", e);
  }
}

export async function setVendorInvoiceStatusAction(invoiceId: string, status: "SUBMITTED" | "REVISION" | "APPROVED" | "PAID"): Promise<void> {
  const actor = await requireInternalRoleWithActor("procurement", "update");
  const db = supabaseServer();
  const { data: invoice } = await db.from("vendor_invoices").select("id,vendor_produksi").eq("id", invoiceId).single();
  if ((await invoicesWithPaidPart(db, [invoiceId])).has(invoiceId)) throw new Error(`Invoice ${invoiceId} sudah dibayar sebagian oleh Finance, statusnya tidak bisa diubah.`);
  // Keluar dari APPROVED: jatuh tempo / penanda transaksi per MRP dibuang, supaya sesudah disetujui ulang mulai dari awal (tabel belum ada = diabaikan).
  if (status === "SUBMITTED" || status === "REVISION") await db.from("vendor_invoice_mrp_payments").delete().eq("invoice_id", invoiceId);
  await db
    .from("vendor_invoices")
    .update({ status, approved_at: status === "APPROVED" ? today() : undefined, paid_at: status === "PAID" ? today() : undefined })
    .eq("id", invoiceId);
  // PIC Procurement yang menyetujui (migration 0083): best-effort, terpisah dari status. Kembali ke SUBMITTED/REVISION = PIC dikosongkan.
  if (status === "APPROVED") await stampActor(db, "vendor_invoices", [invoiceId], { approved_by: actor.actorName });
  else if (status === "SUBMITTED" || status === "REVISION") await db.from("vendor_invoices").update({ approved_by: null }).eq("id", invoiceId);
  if (invoice && status === "APPROVED") await insertNotification(notif(`Invoice vendor ${invoice.id} disetujui Procurement — menunggu payment Finance`, ["finance", "vendorMaklon"], invoice.vendor_produksi));
  if (invoice && status === "PAID") await insertNotification(notif(`Invoice vendor ${invoice.id} telah dibayar Finance`, ["vendorMaklon"], invoice.vendor_produksi));
}

const PROPOSAL_COLUMN_MISSING = "Jalankan migration 0082 (kolom proposal dan paid_by di vendor_invoices) di Supabase dulu.";

export type SavePaymentProposalInput = {
  /** Invoice vendor yang dinaungi proposal ini (satu vendor produksi, belum lunas). */
  invoiceIds: string[];
  /** Nomor proposal yang sedang diedit; kosong untuk proposal baru. Invoice lama bernomor ini yang tidak ada di `invoiceIds` dilepas. */
  previousNo?: string;
  proposal: { no: string; date: string; location: string; activity: string; rekTujuan: string; tagihan: number; dpPercent: number; startDate: string };
};

/** Procurement membuat/mengubah Proposal Pembayaran untuk invoice vendor produksi (migration 0082). DP dan sisa selalu dihitung ulang di
 *  server. Nomor proposal harus unik (nomor yang sama hanya boleh dipakai invoice milik proposal itu sendiri). Invoice yang sudah lunas
 *  tidak bisa dimasukkan/dilepas. Alasan penolakan dikembalikan sebagai nilai (Next menyembunyikan pesan Error di production). */
export async function savePaymentProposalAction(input: SavePaymentProposalInput): Promise<ActionResult<void>> {
  try {
    const actor = await requireInternalRoleWithActor("procurement", "create");
    const ids = Array.from(new Set(input.invoiceIds));
    if (ids.length === 0) throw new Error("Pilih minimal satu invoice vendor untuk proposal ini.");
    const proposal = normalizeProposal(input.proposal);
    const invalid = validateProposal(proposal);
    if (invalid) throw new Error(invalid);
    const db = supabaseServer();
    const { data: invs, error } = await db.from("vendor_invoices").select("id,vendor_produksi,status").in("id", ids);
    if (error) throw new Error(error.message);
    if ((invs ?? []).length !== ids.length) throw new Error("Sebagian invoice vendor tidak ditemukan.");
    if (new Set((invs ?? []).map((i) => i.vendor_produksi)).size > 1) throw new Error("Satu proposal hanya boleh menaungi invoice dari satu vendor produksi.");
    const paid = (invs ?? []).filter((i) => i.status === "PAID");
    if (paid.length > 0) throw new Error(`Invoice ${paid.map((i) => i.id).join(", ")} sudah lunas, jadi tidak bisa dimasukkan ke proposal.`);
    // Nomor unik: baris lain (di luar invoice terpilih) yang sudah memakai nomor ini hanya boleh yang milik proposal yang sedang diedit.
    const { data: sameNo, error: noErr } = await db.from("vendor_invoices").select("id").eq("proposal->>no", proposal.no);
    if (noErr) throw new Error(noErr.message.includes("proposal") ? PROPOSAL_COLUMN_MISSING : noErr.message);
    const idSet = new Set(ids);
    const foreign = (sameNo ?? []).filter((r) => !idSet.has(r.id));
    if (foreign.length > 0 && proposal.no !== input.previousNo) throw new Error(`Nomor proposal ${proposal.no} sudah dipakai invoice lain (${foreign.map((r) => r.id).join(", ")}). Gunakan nomor lain.`);
    // Invoice lama milik proposal yang diedit tetapi sekarang tidak dipilih lagi: dilepas.
    if (input.previousNo) {
      const { data: prevRows, error: prevErr } = await db.from("vendor_invoices").select("id,status").eq("proposal->>no", input.previousNo);
      if (prevErr) throw new Error(prevErr.message);
      const drop = (prevRows ?? []).filter((r) => !idSet.has(r.id) && r.status !== "PAID").map((r) => r.id);
      if (drop.length > 0) {
        const { error: dropErr } = await db.from("vendor_invoices").update({ proposal: null }).in("id", drop);
        if (dropErr) throw new Error(dropErr.message);
      }
    }
    const createdAt = nowIso();
    const { error: updErr } = await db.from("vendor_invoices").update({ proposal: { ...proposal, createdBy: actor.actorName, createdAt } }).in("id", ids);
    if (updErr) throw new Error(updErr.message.includes("proposal") ? PROPOSAL_COLUMN_MISSING : updErr.message);
    await logInternalAction(actor, `Simpan proposal pembayaran ${proposal.no} untuk invoice vendor ${ids.join(", ")}`, "vendor_invoices", ids[0]);
    await insertNotification(notif(`Proposal pembayaran ${proposal.no} (${proposal.activity}) dibuat ${actor.actorName} untuk invoice vendor ${ids.join(", ")}`, ["finance"]));
    return { ok: true, data: undefined };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Hapus proposal dari semua invoice yang belum lunas bernomor itu. Invoice yang sudah lunas tetap menyimpan proposalnya sebagai arsip. */
export async function deletePaymentProposalAction(no: string): Promise<ActionResult<void>> {
  try {
    const actor = await requireInternalRoleWithActor("procurement", "delete");
    const db = supabaseServer();
    const { data: rows, error } = await db.from("vendor_invoices").select("id,status").eq("proposal->>no", no);
    if (error) throw new Error(error.message.includes("proposal") ? PROPOSAL_COLUMN_MISSING : error.message);
    const ids = (rows ?? []).filter((r) => r.status !== "PAID").map((r) => r.id);
    if (ids.length === 0) throw new Error((rows ?? []).length > 0 ? "Semua invoice proposal ini sudah lunas, proposal disimpan sebagai arsip." : "Proposal tidak ditemukan.");
    const { error: updErr } = await db.from("vendor_invoices").update({ proposal: null }).in("id", ids);
    if (updErr) throw new Error(updErr.message);
    await logInternalAction(actor, `Hapus proposal pembayaran ${no} dari invoice vendor ${ids.join(", ")}`, "vendor_invoices", ids[0]);
    return { ok: true, data: undefined };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Bukti pembayaran invoice vendor produksi (migration 0075). Format dicek di server juga (klien sudah membatasi tipe dan ukuran). */
function assertVendorInvoiceProof(proof: { dataUrl?: string; fileName?: string } | undefined): asserts proof is { dataUrl: string; fileName?: string } {
  if (!proof?.dataUrl) throw new Error("Bukti pembayaran (PDF/JPG/PNG) wajib diupload sebelum invoice bisa dibayar.");
  if (!/^data:(application\/pdf|image\/jpeg|image\/png);base64,/.test(proof.dataUrl)) throw new Error("Bukti pembayaran harus berformat PDF, JPG, atau PNG.");
}

const VENDOR_PROOF_TABLE_MISSING = "Jalankan migration 0075 (tabel vendor_invoice_payment_proofs) di Supabase dulu.";

/** Finance membayar invoice vendor produksi. Bukti pembayaran WAJIB (owner 2026-10-24, pola sama pembayaran invoice material):
 *  bukti disimpan DULU, baru ditandai lunas, jadi tidak pernah ada tagihan lunas tanpa bukti. Satu bukti boleh dipakai untuk beberapa
 *  tagihan yang dibayar bersamaan. `payKeys`: id invoice (satu MRP) atau "VINV-1|W43" (invoice multi-MRP dibayar per MRP, migration 0096;
 *  invoice baru PAID setelah semua MRP-nya dibayar). Alasan penolakan dikembalikan sebagai nilai (Next menyembunyikan pesan Error di production). */
export async function payVendorInvoicesAction(payKeys: string[], proof: { dataUrl: string; fileName?: string }): Promise<ActionResult<void>> {
  try {
    const actor = await requireInternalRoleWithActor("finance", "update");
    assertVendorInvoiceProof(proof);
    const keys = Array.from(new Set(payKeys)).map(parsePartKey);
    const ids = Array.from(new Set(keys.map((k) => k.invoiceId)));
    if (ids.length === 0) return { ok: true, data: undefined };
    const db = supabaseServer();
    // Hitung ulang dari Master Data hanya berjalan kalau MAKLON_RATE_LIVE_UNTIL_PAID = true; sejak 2026-11-14 false, jadi harga yang dikunci = harga saat vendor mengajukan.
    await repriceUnpaidVendorInvoices();
    const invs = await loadVendorInvoicesForParts(db, ids);
    if (invs.length !== ids.length) throw new Error("Sebagian invoice vendor tidak ditemukan.");
    const notApproved = invs.filter((i) => i.status !== "APPROVED" && i.status !== "PAID");
    if (notApproved.length > 0) throw new Error(`Invoice ${notApproved.map((i) => i.id).join(", ")} belum disetujui Procurement, jadi belum bisa dibayar.`);

    // Semua pemeriksaan dulu, baru menulis: satu tagihan bermasalah tidak boleh membuat sebagian saja yang terbayar.
    const jobs = invs
      .filter((i) => i.status === "APPROVED")
      .map((inv) => {
        if (!isSplitInvoice(inv)) return { inv, parts: null };
        const mine = keys.filter((k) => k.invoiceId === inv.id);
        if (mine.some((k) => !k.mrpId || !vendorInvoiceMrpIds(inv).includes(k.mrpId))) {
          throw new Error(`Invoice ${inv.id} berisi lebih dari satu MRP dan dibayar per MRP. Muat ulang halaman lalu pilih MRP-nya.`);
        }
        const parts = vendorInvoiceParts(inv).filter((p) => !p.paid && mine.some((k) => k.mrpId === p.mrpId));
        if (parts.some((p) => p.needsMrp)) throw new Error(`Invoice ${inv.id} punya denda / reward yang belum ditentukan MRP-nya. Minta Procurement memilih MRP-nya dulu.`);
        return { inv, parts };
      });

    const uploadedAt = nowIso();
    for (const { inv, parts } of jobs) {
      if (!parts) {
        const { error: proofErr } = await db.from("vendor_invoice_payment_proofs").upsert({ invoice_id: inv.id, data_url: proof.dataUrl, file_name: proof.fileName ?? null, uploaded_at: uploadedAt });
        if (proofErr) throw new Error(proofErr.message.includes("vendor_invoice_payment_proofs") ? VENDOR_PROOF_TABLE_MISSING : `Gagal menyimpan bukti pembayaran: ${proofErr.message}`);
        const { error: updErr } = await db.from("vendor_invoices").update({ status: "PAID", paid_at: today(), bukti_bayar_at: uploadedAt, bukti_bayar_file_name: proof.fileName ?? null }).eq("id", inv.id);
        if (updErr) throw new Error(updErr.message);
        // PIC pembayaran (migration 0082): best-effort, terpisah supaya pembayaran tidak gagal kalau migration belum jalan.
        await stampActor(db, "vendor_invoices", [inv.id], { paid_by: actor.actorName });
        await insertNotification(notif(`Invoice vendor ${inv.id} telah dibayar lunas oleh Finance — bukti pembayaran tersedia di Invoice & Payment`, ["vendorMaklon"], inv.vendorProduksi));
        continue;
      }
      if (parts.length === 0) continue;
      await seedMrpPaymentRows(db, inv);
      for (const part of parts) {
        const { error: proofErr } = await db
          .from("vendor_invoice_mrp_proofs")
          .upsert({ invoice_id: inv.id, mrp_id: part.mrpId, data_url: proof.dataUrl, file_name: proof.fileName ?? null, uploaded_at: uploadedAt }, { onConflict: "invoice_id,mrp_id" });
        if (proofErr) throw new Error(`Gagal menyimpan bukti pembayaran: ${partTableError(proofErr.message)}`);
        const { error: updErr } = await db
          .from("vendor_invoice_mrp_payments")
          .update({ paid_at: today(), paid_by: actor.actorName, bukti_bayar_at: uploadedAt, bukti_bayar_file_name: proof.fileName ?? null })
          .eq("invoice_id", inv.id)
          .eq("mrp_id", part.mrpId)
          .is("paid_at", null);
        if (updErr) throw new Error(partTableError(updErr.message));
      }
      const rows = await readMrpPayments(db, inv.id);
      const allPaid = vendorInvoiceMrpIds(inv).every((m) => rows.some((r) => r.mrpId === m && r.paidAt));
      if (allPaid) {
        const { error: updErr } = await db.from("vendor_invoices").update({ status: "PAID", paid_at: today() }).eq("id", inv.id);
        if (updErr) throw new Error(updErr.message);
        await stampActor(db, "vendor_invoices", [inv.id], { paid_by: actor.actorName });
      }
      for (const part of parts) {
        await insertNotification(
          notif(
            `Invoice vendor ${inv.id} bagian ${part.mrpId} (Rp ${part.amount.toLocaleString("id-ID")}) telah dibayar Finance — bukti pembayaran tersedia di Invoice & Payment${allPaid ? " (semua MRP lunas)" : ""}`,
            ["vendorMaklon"],
            inv.vendorProduksi
          )
        );
      }
      await logInternalAction(actor, `Bayar invoice vendor ${inv.id} bagian ${parts.map((p) => p.mrpId).join(", ")}`, "vendor_invoices", inv.id);
    }
    return { ok: true, data: undefined };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Tandai / batalkan penanda "transaksi sudah dibuat" (migration 0091) pada invoice vendor produksi yang sudah APPROVED Procurement (siap dibayar).
 *  Hanya Finance. TIDAK mengubah status invoice. Yang sudah ditandai orang lain tidak ditimpa (nama dan waktu penanda pertama dipertahankan);
 *  invoice yang sudah lunas dilewati. Pola sama setInvoicesTxnCreatedAction (invoice material). */
export async function setVendorInvoicesTxnCreatedAction(payKeys: string[], created: boolean): Promise<ActionResult<void>> {
  const MIGRATION_MISSING = "Jalankan migration 0091 (kolom txn_created_at/txn_created_by di vendor_invoices) di Supabase dulu.";
  try {
    const actor = await requireInternalRoleWithActor("finance", "update");
    const keys = Array.from(new Set(payKeys)).map(parsePartKey);
    if (keys.length === 0) return { ok: true, data: undefined };
    const db = supabaseServer();
    const patch = created ? { txn_created_at: nowIso(), txn_created_by: actor.actorName } : { txn_created_at: null, txn_created_by: null };
    const done: string[] = [];

    // Invoice satu MRP (kunci tanpa MRP): penanda tingkat invoice.
    const wholeIds = keys.filter((k) => !k.mrpId).map((k) => k.invoiceId);
    if (wholeIds.length > 0) {
      const { data: rows, error: selErr } = await db.from("vendor_invoices").select("id,status,txn_created_at").in("id", wholeIds);
      if (selErr) throw new Error(selErr.message.includes("txn_created") ? MIGRATION_MISSING : selErr.message);
      const open = (rows ?? []).filter((r) => r.status === "APPROVED");
      const targets = created ? open.filter((r) => !r.txn_created_at) : open.filter((r) => !!r.txn_created_at);
      if (targets.length > 0) {
        const { error } = await db.from("vendor_invoices").update(patch).in("id", targets.map((r) => r.id));
        if (error) throw new Error(error.message.includes("txn_created") ? MIGRATION_MISSING : error.message);
        done.push(...targets.map((r) => r.id));
      }
    }

    // Invoice multi-MRP: penanda per MRP (migration 0096). Yang sudah lunas dilewati, penanda pertama tidak ditimpa.
    const partKeys = keys.filter((k) => !!k.mrpId);
    const invs = await loadVendorInvoicesForParts(db, Array.from(new Set(partKeys.map((k) => k.invoiceId))));
    for (const inv of invs.filter((i) => i.status === "APPROVED")) {
      await seedMrpPaymentRows(db, inv);
      const mrpIds = partKeys.filter((k) => k.invoiceId === inv.id).map((k) => k.mrpId!);
      const query = db.from("vendor_invoice_mrp_payments").update(patch).eq("invoice_id", inv.id).in("mrp_id", mrpIds).is("paid_at", null);
      const { data, error } = await (created ? query.is("txn_created_at", null) : query.not("txn_created_at", "is", null)).select("mrp_id");
      if (error) throw new Error(partTableError(error.message));
      done.push(...(data ?? []).map((r) => `${inv.id} ${r.mrp_id}`));
    }

    if (done.length > 0) await logInternalAction(actor, `${created ? "Tandai transaksi dibuat" : "Batalkan tanda transaksi dibuat"} (invoice vendor): ${done.join(", ")}`, "vendor_invoices", done[0].split(" ")[0]);
    return { ok: true, data: undefined };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Lampirkan / ganti bukti pembayaran untuk invoice vendor yang SUDAH lunas (mis. yang dibayar sebelum aturan bukti wajib berlaku). */
export async function setVendorInvoicePaymentProofAction(invoiceIds: string[], proof: { dataUrl: string; fileName?: string }): Promise<ActionResult<void>> {
  try {
    await requireInternalRole(await requireSession(), "finance", "update");
    assertVendorInvoiceProof(proof);
    const ids = Array.from(new Set(invoiceIds));
    if (ids.length === 0) return { ok: true, data: undefined };
    const db = supabaseServer();
    const { data: invs, error } = await db.from("vendor_invoices").select("id,status").in("id", ids);
    if (error) throw new Error(error.message);
    if ((invs ?? []).length !== ids.length) throw new Error("Sebagian invoice vendor tidak ditemukan.");
    if ((invs ?? []).some((i) => i.status !== "PAID")) throw new Error("Bukti hanya bisa dilampirkan untuk invoice yang sudah lunas. Untuk invoice yang belum dibayar, lampirkan saat membayar.");
    const uploadedAt = nowIso();
    for (const id of ids) {
      const { error: proofErr } = await db.from("vendor_invoice_payment_proofs").upsert({ invoice_id: id, data_url: proof.dataUrl, file_name: proof.fileName ?? null, uploaded_at: uploadedAt });
      if (proofErr) throw new Error(proofErr.message.includes("vendor_invoice_payment_proofs") ? VENDOR_PROOF_TABLE_MISSING : `Gagal menyimpan bukti pembayaran: ${proofErr.message}`);
    }
    const { error: updErr } = await db.from("vendor_invoices").update({ bukti_bayar_at: uploadedAt, bukti_bayar_file_name: proof.fileName ?? null }).in("id", ids);
    if (updErr) throw new Error(updErr.message);
    return { ok: true, data: undefined };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Ambil bukti pembayaran 1 invoice vendor on-demand (tidak ikut snapshot). Boleh dibaca Finance/Procurement/Sysadmin, atau vendor pemilik
 *  invoice itu. Akses internal diperiksa DULU karena satu browser bisa memuat login internal dan login vendor sekaligus. */
export async function getVendorInvoicePaymentProofAction(proofKey: string): Promise<ActionResult<{ dataUrl: string; fileName?: string } | null>> {
  try {
    const session = await requireSession();
    const db = supabaseServer();
    // "VINV-1|W43" = bukti satu MRP dari invoice multi-MRP (migration 0096).
    const { invoiceId, mrpId } = parsePartKey(proofKey);
    const internalOk = ["finance", "procurement", "sysadmin"].some((r) => session.internalRoles.includes(r as (typeof session.internalRoles)[number]));
    if (!internalOk) {
      if (!session.vendorId) requireAnyInternalRole(session, ["finance", "procurement", "sysadmin"]);
      const { data: inv } = await db.from("vendor_invoices").select("vendor_produksi").eq("id", invoiceId).maybeSingle();
      if (inv?.vendor_produksi !== session.vendorId) throw new Error("Forbidden: invoice ini bukan milik vendor Anda.");
    }
    const { data, error } = mrpId
      ? await db.from("vendor_invoice_mrp_proofs").select("data_url,file_name").eq("invoice_id", invoiceId).eq("mrp_id", mrpId).maybeSingle()
      : await db.from("vendor_invoice_payment_proofs").select("data_url,file_name").eq("invoice_id", invoiceId).maybeSingle();
    if (error) throw new Error(error.message.includes("vendor_invoice_payment_proofs") ? VENDOR_PROOF_TABLE_MISSING : partTableError(error.message));
    return { ok: true, data: data ? { dataUrl: data.data_url, fileName: data.file_name ?? undefined } : null };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// =========================================================================
// Lampiran LEBIH DARI SATU file (migration 0080): bukti bayar, foto resi, foto klaim.
// File pertama tetap di tabel lama masing-masing; file ke-2 dan seterusnya di `attachment_files`. Satu tombol "Lihat / Download" membuka semuanya.
// =========================================================================

export type AttachmentKind = "INVOICE_PAYMENT_PROOF" | "VENDOR_INVOICE_PROOF" | "EKSPEDISI_PHOTO" | "CLAIM_PHOTO" | "INVOICE_DP_PROOF";
export type AttachmentFileInput = { dataUrl: string; fileName?: string };

const MAX_EXTRA_ATTACHMENTS = 4; // ditambah file utama = maksimal 5 file per lampiran
const ATTACHMENT_TABLE_MISSING = "Jalankan migration 0080 (tabel attachment_files) di Supabase dulu.";

function checkAttachmentFile(kind: AttachmentKind, file: AttachmentFileInput): void {
  const proofKind = kind === "INVOICE_PAYMENT_PROOF" || kind === "VENDOR_INVOICE_PROOF" || kind === "INVOICE_DP_PROOF";
  const okMime = proofKind ? /^data:(application\/pdf|image\/jpeg|image\/png);base64,/ : /^data:image\/(jpeg|png|webp);base64,/;
  if (!okMime.test(file.dataUrl)) throw new Error(proofKind ? "Lampiran harus berformat PDF, JPG, atau PNG." : "Lampiran harus berupa gambar (JPG atau PNG).");
  const approxBytes = Math.floor(((file.dataUrl.length - file.dataUrl.indexOf(",") - 1) * 3) / 4);
  if (approxBytes > (kind === "CLAIM_PHOTO" ? 700 * 1024 : 1.3 * 1024 * 1024)) throw new Error("File terlalu besar -- kecilkan dulu ukurannya.");
}

/** Kunci penyimpanan file tambahan: foto resi dibagi satu grup resi (bukan per koli, supaya tidak digandakan ke semua koli satu resi). */
async function attachmentRefId(db: ReturnType<typeof supabaseServer>, kind: AttachmentKind, refId: string): Promise<string> {
  if (kind !== "EKSPEDISI_PHOTO") return refId;
  const { data } = await db.from("delivery_kolis").select("resi_group_id").eq("id", refId).maybeSingle();
  return data?.resi_group_id ?? refId;
}

/** Siapa yang boleh menambah/mengganti file tambahan, dan file utamanya harus sudah ada. */
async function assertAttachmentWritable(db: ReturnType<typeof supabaseServer>, kind: AttachmentKind, refId: string): Promise<void> {
  if (kind === "INVOICE_PAYMENT_PROOF" || kind === "VENDOR_INVOICE_PROOF") {
    await requireInternalRole(await requireSession(), "finance", "update");
    const part = kind === "VENDOR_INVOICE_PROOF" ? parsePartKey(refId) : { invoiceId: refId, mrpId: undefined };
    const table = kind === "INVOICE_PAYMENT_PROOF" ? "invoice_payment_proofs" : part.mrpId ? "vendor_invoice_mrp_proofs" : "vendor_invoice_payment_proofs";
    const query = db.from(table).select("invoice_id").eq("invoice_id", part.invoiceId);
    const { data } = await (part.mrpId ? query.eq("mrp_id", part.mrpId) : query).maybeSingle();
    if (!data) throw new Error("File utama bukti pembayaran belum ada.");
    return;
  }
  const vendorId = await requireVendorSession();
  if (kind === "EKSPEDISI_PHOTO") {
    const { data: koli } = await db.from("delivery_kolis").select("vendor_produksi").eq("id", refId).maybeSingle();
    if (!koli) throw new Error("Koli tidak ditemukan.");
    assertSameVendor(vendorId, koli.vendor_produksi, "Koli ini");
    const { data: photo } = await db.from("delivery_koli_ekspedisi_photos").select("delivery_koli_id").eq("delivery_koli_id", refId).maybeSingle();
    if (!photo) throw new Error("Foto utama lampiran ekspedisi belum ada.");
    return;
  }
  await assertInvoiceOwnedByVendor(db, refId.split("|")[0], vendorId);
  const { data: claimPhoto } = await db.from("material_claim_photos").select("claim_key").eq("claim_key", refId).maybeSingle();
  if (!claimPhoto) throw new Error("Foto utama klaim belum ada.");
}

/** Hapus semua file TAMBAHAN satu lampiran (dipanggil sebelum mengunggah ulang, supaya file lama tidak ikut muncul di lampiran yang baru). */
export async function clearAttachmentExtrasAction(kind: AttachmentKind, refId: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const db = supabaseServer();
    await assertAttachmentWritable(db, kind, refId);
    const ref = await attachmentRefId(db, kind, refId);
    const { error } = await db.from("attachment_files").delete().eq("kind", kind).eq("ref_id", ref);
    if (error) throw new Error(error.message.includes("attachment_files") ? ATTACHMENT_TABLE_MISSING : error.message);
  });
}

/** Tambah SATU file tambahan (satu panggilan per file, supaya tiap panggilan tetap di bawah batas ukuran Server Action). */
export async function addAttachmentExtraAction(kind: AttachmentKind, refId: string, file: AttachmentFileInput): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const db = supabaseServer();
    await assertAttachmentWritable(db, kind, refId);
    checkAttachmentFile(kind, file);
    const ref = await attachmentRefId(db, kind, refId);
    const { count, error: countErr } = await db.from("attachment_files").select("id", { count: "exact", head: true }).eq("kind", kind).eq("ref_id", ref);
    if (countErr) throw new Error(countErr.message.includes("attachment_files") ? ATTACHMENT_TABLE_MISSING : countErr.message);
    if ((count ?? 0) >= MAX_EXTRA_ATTACHMENTS) throw new Error(`Lampiran maksimal ${MAX_EXTRA_ATTACHMENTS + 1} file.`);
    const { error } = await db.from("attachment_files").insert({ kind, ref_id: ref, data_url: file.dataUrl, file_name: file.fileName ?? null });
    if (error) throw new Error(`Gagal menyimpan file tambahan: ${error.message}`);
  });
}

/** Semua file satu lampiran (file utama + file tambahan) untuk satu tombol "Lihat / Download". Akses mengikuti aturan getter lama tiap jenis lampiran. */
export async function getAttachmentFilesAction(kind: AttachmentKind, refId: string): Promise<ActionResult<AttachmentFileInput[]>> {
  return toActionResult(async () => {
    if (kind === "INVOICE_DP_PROOF") {
      // Bukti DP PV tambahan sudah dibayar (owner 2026-12-17): hanya internal (Procurement/Finance); semua file ada di attachment_files.
      requireAnyInternalRole(await requireSession(), ["finance", "procurement", "sysadmin"]);
      const { data, error } = await supabaseServer().from("attachment_files").select("data_url,file_name").eq("kind", kind).eq("ref_id", refId).order("id");
      if (error) throw new Error(error.message.includes("attachment_files") ? ATTACHMENT_TABLE_MISSING : error.message);
      return (data ?? []).map((r) => ({ dataUrl: r.data_url as string, fileName: (r.file_name as string | null) ?? undefined }));
    }
    let first: AttachmentFileInput | null = null;
    if (kind === "INVOICE_PAYMENT_PROOF") first = await getInvoicePaymentProofAction(refId);
    else if (kind === "EKSPEDISI_PHOTO") first = await getDeliveryKoliEkspedisiPhotoAction(refId);
    else if (kind === "CLAIM_PHOTO") first = await getMaterialClaimPhotoAction(refId);
    else {
      const res = await getVendorInvoicePaymentProofAction(refId);
      if (!res.ok) throw new Error(res.error);
      first = res.data;
    }
    if (!first) return [];
    const db = supabaseServer();
    const ref = await attachmentRefId(db, kind, refId);
    const { data } = await db.from("attachment_files").select("data_url,file_name").eq("kind", kind).eq("ref_id", ref).order("id");
    return [first, ...(data ?? []).map((r) => ({ dataUrl: r.data_url as string, fileName: (r.file_name as string | null) ?? undefined }))];
  });
}

// =========================================================================
// Invoice Ekspedisi (migration 0088): Procurement memvalidasi biaya ekspedisi AKTUAL per resi dari nota ekspedisi (boleh menyesuaikan no resi),
// mengajukannya ke Finance, Finance membayar dengan bukti. Biaya tervalidasi menggantikan tarif master sebagai ongkir HPP untuk resi itu
// (`ekspedisiActualBiaya`, derive.ts). Satu resi = satu invoice; datanya jsonb `delivery_kolis.ekspedisi_invoice` identik di semua koli resi itu.
// File nota dan bukti bayar di `attachment_files` (kind EKSPEDISI_NOTA / EKSPEDISI_BUKTI, ref_id = kunci resi).
// =========================================================================

type EkspedisiKind = "NOTA" | "BUKTI";
const EKSPEDISI_COLUMN_MISSING = "Jalankan migration 0088 (kolom delivery_kolis.ekspedisi_invoice) di Supabase dulu.";
const EKSPEDISI_MAX_FILES = 5;

function ekspedisiFileKind(kind: EkspedisiKind): string {
  return kind === "NOTA" ? "EKSPEDISI_NOTA" : "EKSPEDISI_BUKTI";
}

type EkspedisiGroupRow = {
  id: string;
  mrp_id: string;
  vendor_produksi: string;
  ekspedisi: string;
  no_resi: string | null;
  berat_koli: number | null;
  delivered_at: string | null;
  resi_group_id: string | null;
  ekspedisi_invoice: EkspedisiInvoice | null;
};

const EKSPEDISI_ROW_COLUMNS = "id,mrp_id,vendor_produksi,ekspedisi,no_resi,berat_koli,delivered_at,resi_group_id,ekspedisi_invoice";
const EKSPEDISI_KEY_RE = /^[A-Za-z0-9_-]{1,80}$/;

/** Semua koli yang tercakup SATU invoice ekspedisi dengan kunci `key`: satu grup resi (resi_group_id, atau id koli untuk koli lama tanpa grup), ditambah -- untuk invoice
 *  GABUNGAN -- semua koli yang membawa `ekspedisi_invoice.groupKey = key`. Kunci divalidasi ketat karena masuk ke filter PostgREST. */
async function loadEkspedisiGroup(db: ReturnType<typeof supabaseServer>, key: string): Promise<EkspedisiGroupRow[]> {
  if (!EKSPEDISI_KEY_RE.test(key)) throw new Error("Kunci resi tidak valid.");
  const [base, merged] = await Promise.all([
    db.from("delivery_kolis").select(EKSPEDISI_ROW_COLUMNS).or(`resi_group_id.eq.${key},id.eq.${key}`),
    db.from("delivery_kolis").select(EKSPEDISI_ROW_COLUMNS).eq("ekspedisi_invoice->>groupKey", key),
  ]);
  for (const res of [base, merged]) if (res.error) throw new Error(res.error.message.includes("ekspedisi_invoice") ? EKSPEDISI_COLUMN_MISSING : res.error.message);
  const byId = new Map<string, EkspedisiGroupRow>();
  for (const r of (base.data ?? []) as EkspedisiGroupRow[]) if ((r.resi_group_id ?? r.id) === key) byId.set(r.id, r);
  for (const r of (merged.data ?? []) as EkspedisiGroupRow[]) byId.set(r.id, r);
  const rows = Array.from(byId.values());
  if (rows.length === 0) throw new Error("Resi tidak ditemukan.");
  // Kunci ini ternyata anggota invoice gabungan lain (tampilan di browser sudah usang): jangan menyentuh sebagian koli saja.
  const other = rows.find((r) => r.ekspedisi_invoice?.groupKey && r.ekspedisi_invoice.groupKey !== key);
  if (other) throw new Error(`Resi ini sudah digabung ke invoice ekspedisi lain (${other.ekspedisi_invoice?.noResi ?? other.ekspedisi_invoice?.groupKey}) -- muat ulang halaman.`);
  if (rows.some((r) => !r.delivered_at)) throw new Error("Resi ini belum dikirim (Delivery) oleh vendor.");
  return rows;
}

/** Koli dari beberapa grup resi sekaligus (untuk menyimpan invoice GABUNGAN pengiriman bernomor resi sama), ditambah koli yang sudah membawa invoice gabungan dengan kunci utama `primaryKey`. */
async function loadEkspedisiRows(db: ReturnType<typeof supabaseServer>, primaryKey: string, keys: string[]): Promise<EkspedisiGroupRow[]> {
  const all = Array.from(new Set([primaryKey, ...keys]));
  if (all.length > 40) throw new Error("Terlalu banyak pengiriman digabung sekaligus.");
  const byId = new Map<string, EkspedisiGroupRow>();
  for (const key of all) {
    if (!EKSPEDISI_KEY_RE.test(key)) throw new Error("Kunci resi tidak valid.");
  }
  const baseFilter = all.map((k) => `resi_group_id.eq.${k},id.eq.${k}`).join(",");
  const [base, merged] = await Promise.all([
    db.from("delivery_kolis").select(EKSPEDISI_ROW_COLUMNS).or(baseFilter),
    db.from("delivery_kolis").select(EKSPEDISI_ROW_COLUMNS).eq("ekspedisi_invoice->>groupKey", primaryKey),
  ]);
  for (const res of [base, merged]) if (res.error) throw new Error(res.error.message.includes("ekspedisi_invoice") ? EKSPEDISI_COLUMN_MISSING : res.error.message);
  for (const r of (base.data ?? []) as EkspedisiGroupRow[]) if (all.includes(r.resi_group_id ?? r.id)) byId.set(r.id, r);
  for (const r of (merged.data ?? []) as EkspedisiGroupRow[]) byId.set(r.id, r);
  const rows = Array.from(byId.values());
  if (rows.length === 0) throw new Error("Resi tidak ditemukan.");
  if (rows.some((r) => !r.delivered_at)) throw new Error("Sebagian koli resi ini belum dikirim (Delivery) oleh vendor.");
  return rows;
}

async function writeEkspedisiInvoice(db: ReturnType<typeof supabaseServer>, ids: string[], inv: EkspedisiInvoice | null, extra?: Record<string, unknown>): Promise<void> {
  const { error } = await db.from("delivery_kolis").update({ ekspedisi_invoice: inv, ...(extra ?? {}) }).in("id", ids);
  if (error) throw new Error(error.message.includes("ekspedisi_invoice") ? EKSPEDISI_COLUMN_MISSING : error.message);
}

function checkEkspedisiFile(file: AttachmentFileInput | undefined): asserts file is AttachmentFileInput {
  if (!file?.dataUrl) throw new Error("File wajib dipilih (PDF, JPG, atau PNG).");
  if (!/^data:(application\/pdf|image\/jpeg|image\/png);base64,/.test(file.dataUrl)) throw new Error("File harus berformat PDF, JPG, atau PNG.");
  const approxBytes = Math.floor(((file.dataUrl.length - file.dataUrl.indexOf(",") - 1) * 3) / 4);
  if (approxBytes > 1.3 * 1024 * 1024) throw new Error("File terlalu besar -- kecilkan dulu ukurannya.");
}

async function countEkspedisiFiles(db: ReturnType<typeof supabaseServer>, kind: EkspedisiKind, key: string): Promise<number> {
  const { count, error } = await db.from("attachment_files").select("id", { count: "exact", head: true }).eq("kind", ekspedisiFileKind(kind)).eq("ref_id", key);
  if (error) throw new Error(error.message.includes("attachment_files") ? ATTACHMENT_TABLE_MISSING : error.message);
  return count ?? 0;
}

const rupiahText = (n: number) => "Rp " + Math.round(n).toLocaleString("id-ID");

/** Procurement: simpan (validasi) biaya ekspedisi aktual satu resi + sesuaikan no resi. Mengubah ongkir HPP resi ini SEKARANG JUGA (status DRAFT sudah dipakai HPP).
 *  SATU panggilan untuk kasus umum: `nota` (file nota pertama, MENGGANTI nota lama) ikut disimpan, dan `submit` langsung mengajukan ke Finance. Server Action satu browser
 *  berjalan berurutan, jadi menggabungkan langkah-langkah ini menghindari antrean beberapa kali ambil-ulang data (dulu simpan, unggah, ajukan = 3 panggilan + 3 snapshot).
 *  File nota ke-2 dan seterusnya (jarang) menyusul lewat `addEkspedisiInvoiceFileAction`. */
const EKSPEDISI_MAX_OPERAN = 5;

/** Rapikan dan periksa pengiriman operan dari klien: no resi wajib, biaya > 0, tidak boleh kembar satu sama lain atau dengan resi utama. */
function normalizeEkspedisiOperan(raw: { noResi: string; ekspedisi?: string; biaya: number; noNota?: string }[] | undefined, noResiUtama: string): EkspedisiOperan[] {
  const list = raw ?? [];
  if (list.length > EKSPEDISI_MAX_OPERAN) throw new Error(`Maksimal ${EKSPEDISI_MAX_OPERAN} pengiriman operan.`);
  const seen = new Set<string>([noResiUtama.trim().toLowerCase()]);
  return list.map((o, i) => {
    const noResi = (o.noResi ?? "").trim();
    const biaya = Math.round(Number(o.biaya));
    if (!noResi) throw new Error(`No resi pengiriman operan ${i + 1} wajib diisi.`);
    if (noResi.length > 80) throw new Error(`No resi pengiriman operan ${i + 1} terlalu panjang.`);
    if (!Number.isFinite(biaya) || biaya <= 0) throw new Error(`Biaya pengiriman operan ${i + 1} harus lebih dari 0.`);
    if (biaya > 10_000_000_000) throw new Error(`Biaya pengiriman operan ${i + 1} tidak masuk akal -- periksa lagi angkanya.`);
    const k = noResi.toLowerCase();
    if (seen.has(k)) throw new Error(`No resi ${noResi} dipakai lebih dari sekali di invoice ekspedisi ini.`);
    seen.add(k);
    return { noResi, ekspedisi: (o.ekspedisi ?? "").trim().slice(0, 80) || undefined, biaya, noNota: (o.noNota ?? "").trim().slice(0, 80) || undefined };
  });
}

export async function saveEkspedisiInvoiceAction(
  input: {
    key: string;
    keys?: string[];
    noResi: string;
    /** Biaya pengiriman PERTAMA (resi vendor). Kalau ada `operan`, total yang tersimpan = biaya ini + jumlah biaya operan. */
    biaya: number;
    operan?: { noResi: string; ekspedisi?: string; biaya: number; noNota?: string }[];
    noNota?: string;
    catatan?: string;
    submit?: boolean;
  },
  nota?: AttachmentFileInput
): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const actor = await requireInternalRoleWithActor("procurement", "update");
    const noResi = (input.noResi ?? "").trim();
    const biayaUtama = Math.round(Number(input.biaya));
    if (!noResi) throw new Error("No resi wajib diisi.");
    if (noResi.length > 80) throw new Error("No resi terlalu panjang.");
    if (!Number.isFinite(biayaUtama) || biayaUtama <= 0) throw new Error("Biaya ekspedisi harus lebih dari 0.");
    const operan = normalizeEkspedisiOperan(input.operan, noResi);
    // `biaya` tersimpan = TOTAL semua pengiriman (utama + operan): HPP, Finance, dan gerbang WOS membaca angka ini apa adanya.
    const biaya = biayaUtama + operan.reduce((s, o) => s + o.biaya, 0);
    if (biaya > 10_000_000_000) throw new Error("Biaya ekspedisi tidak masuk akal -- periksa lagi angkanya.");
    const noNota = (input.noNota ?? "").trim().slice(0, 80);
    const catatan = (input.catatan ?? "").trim().slice(0, 500);
    const db = supabaseServer();
    // `keys` = semua grup resi vendor yang digabung di baris ini (pengiriman bernomor resi sama); tanpa itu hanya satu grup (`key`).
    const keys = Array.from(new Set(input.keys && input.keys.length > 0 ? input.keys : [input.key]));
    const rows = await loadEkspedisiRows(db, input.key, keys);
    if (!isEkspedisiBerbiaya(rows[0].ekspedisi)) throw new Error("Pengiriman internal tidak punya biaya ekspedisi.");
    if (rows.some((r) => r.vendor_produksi !== rows[0].vendor_produksi || r.ekspedisi !== rows[0].ekspedisi)) throw new Error("Pengiriman yang digabung harus dari vendor dan ekspedisi yang sama.");
    const locked = rows.find((r) => r.ekspedisi_invoice && r.ekspedisi_invoice.status !== "DRAFT");
    if (locked?.ekspedisi_invoice?.status === "SUBMITTED") throw new Error("Invoice ekspedisi ini sudah diajukan ke Finance -- Tarik kembali dulu kalau mau mengubahnya.");
    if (locked?.ekspedisi_invoice?.status === "PAID") throw new Error("Invoice ekspedisi ini sudah dibayar Finance dan terkunci.");
    // Invoice lama baris ini = milik kunci utama (invoice gabungan, atau invoice satu grup). Invoice tersimpan per pengiriman sebelum digabung ikut diganti.
    const existing = rows.find((r) => r.ekspedisi_invoice && (r.ekspedisi_invoice.groupKey === input.key || (!r.ekspedisi_invoice.groupKey && (r.resi_group_id ?? r.id) === input.key)))?.ekspedisi_invoice ?? undefined;
    const merging = new Set(rows.map((r) => r.resi_group_id ?? r.id)).size > 1;
    if (nota) checkEkspedisiFile(nota);
    const [{ data: rate }, existingNotaCount] = await Promise.all([
      db.from("ekspedisi_rates").select("price_per_kg").eq("nama", rows[0].ekspedisi).maybeSingle(),
      input.submit && !nota ? countEkspedisiFiles(db, "NOTA", input.key) : Promise.resolve(existing?.notaCount ?? 0),
    ]);
    // Syarat pengajuan dicek SEBELUM ada yang ditulis, supaya gagal tidak meninggalkan setengah tersimpan.
    if (input.submit && !nota && existingNotaCount === 0) throw new Error("Upload nota/lampiran ekspedisi dulu sebelum diajukan ke Finance.");
    if (nota) {
      const { error: delErr } = await db.from("attachment_files").delete().eq("kind", ekspedisiFileKind("NOTA")).eq("ref_id", input.key);
      if (delErr) throw new Error(delErr.message.includes("attachment_files") ? ATTACHMENT_TABLE_MISSING : delErr.message);
      const { error: insErr } = await db.from("attachment_files").insert({ kind: ekspedisiFileKind("NOTA"), ref_id: input.key, data_url: nota.dataUrl, file_name: nota.fileName ?? null });
      if (insErr) throw new Error(`Gagal menyimpan nota: ${insErr.message}`);
    }
    const beratResi = rows.reduce((s, r) => s + (Number(r.berat_koli) || 0), 0);
    const noResiVendor = existing?.noResiAsli ?? rows[0].no_resi ?? "";
    const next: EkspedisiInvoice = {
      status: input.submit ? "SUBMITTED" : "DRAFT",
      groupKey: merging ? input.key : undefined,
      noResi,
      noResiAsli: noResi !== noResiVendor ? noResiVendor : undefined,
      biaya,
      biayaUtama: operan.length > 0 ? biayaUtama : undefined,
      operan: operan.length > 0 ? operan : undefined,
      tarifMasterPerKg: rate?.price_per_kg == null ? undefined : Number(rate.price_per_kg),
      beratResi,
      noNota: noNota || undefined,
      catatan: catatan || undefined,
      notaCount: nota ? 1 : existingNotaCount,
      buktiCount: existing?.buktiCount,
      savedBy: actor.actorName,
      savedAt: nowIso(),
      ...(input.submit ? { submittedBy: actor.actorName, submittedAt: nowIso() } : {}),
    };
    await writeEkspedisiInvoice(db, rows.map((r) => r.id), next, rows.some((r) => (r.no_resi ?? "") !== noResi) ? { no_resi: noResi } : undefined);
    // Pengiriman yang digabung: nota/bukti yang tersimpan di kunci grup lain (dari validasi terpisah sebelumnya) dibuang; yang berlaku hanya di kunci utama.
    const otherKeys = keys.filter((k) => k !== input.key);
    if (merging && otherKeys.length > 0) await db.from("attachment_files").delete().in("kind", [ekspedisiFileKind("NOTA"), ekspedisiFileKind("BUKTI")]).in("ref_id", otherKeys);
    const resiNote = next.noResiAsli ? ` (no resi vendor ${next.noResiAsli} diubah)` : "";
    const mergeNote = merging ? ` [gabungan ${keys.length} pengiriman, ${rows.length} koli]` : "";
    const operanNote = operan.length > 0 ? ` [+${operan.length} operan: ${operan.map((o) => `${o.noResi} ${rupiahText(o.biaya)}`).join(", ")}]` : "";
    await logInternalAction(actor, `${input.submit ? "Validasi dan ajukan" : "Validasi"} invoice ekspedisi resi ${noResi}: ${rupiahText(biaya)}${resiNote}${mergeNote}${operanNote}`, "delivery_kolis", input.key);
    if (input.submit) await insertNotification(notif(`Invoice ekspedisi resi ${noResi} (${rupiahText(biaya)}) menunggu pembayaran Finance`, ["finance"]));
    // Integrasi WOS (2026-11-06): resi yang ongkirnya baru tervalidasi -- termasuk semua pengiriman yang digabung dalam invoice ini -- dikirim ke tab ERP_INCOMING
    // sekarang; resi yang sudah pernah terkirim (atau sudah antre) dilewati. Setelah respons selesai dan BEST-EFFORT.
    const resiToSend = rows.map((r) => r.resi_group_id ?? "").filter(Boolean);
    after(() => notifyWosResisReady(resiToSend));
  });
}

/** Procurement: ajukan invoice ekspedisi yang sudah tervalidasi ke Finance. Nota ekspedisi minimal satu file. */
export async function submitEkspedisiInvoiceAction(key: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const actor = await requireInternalRoleWithActor("procurement", "update");
    const db = supabaseServer();
    const rows = await loadEkspedisiGroup(db, key);
    const inv = rows[0].ekspedisi_invoice;
    if (!inv) throw new Error("Simpan (validasi) dulu biaya ekspedisi resi ini sebelum diajukan.");
    if (inv.status !== "DRAFT") throw new Error(inv.status === "PAID" ? "Invoice ini sudah dibayar." : "Invoice ini sudah diajukan ke Finance.");
    const notaCount = await countEkspedisiFiles(db, "NOTA", key);
    if (notaCount === 0) throw new Error("Upload nota/lampiran ekspedisi dulu sebelum diajukan ke Finance.");
    await writeEkspedisiInvoice(db, rows.map((r) => r.id), { ...inv, status: "SUBMITTED", notaCount, submittedBy: actor.actorName, submittedAt: nowIso() });
    await logInternalAction(actor, `Ajukan invoice ekspedisi resi ${inv.noResi} (${rupiahText(inv.biaya)}) ke Finance`, "delivery_kolis", key);
    await insertNotification(notif(`Invoice ekspedisi resi ${inv.noResi} (${rupiahText(inv.biaya)}) menunggu pembayaran Finance`, ["finance"]));
  });
}

/** Procurement: tarik kembali invoice ekspedisi yang sudah diajukan (belum dibayar) supaya bisa diperbaiki. */
export async function withdrawEkspedisiInvoiceAction(key: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const actor = await requireInternalRoleWithActor("procurement", "delete");
    const db = supabaseServer();
    const rows = await loadEkspedisiGroup(db, key);
    const inv = rows[0].ekspedisi_invoice;
    if (!inv || inv.status !== "SUBMITTED") throw new Error(inv?.status === "PAID" ? "Invoice ini sudah dibayar dan tidak bisa ditarik." : "Invoice ini tidak sedang diajukan ke Finance.");
    // Kalau sebagian biaya sudah dilunasi dengan deposit, potongan itu dikembalikan ke saldo ekspedisi (baris DEBIT pemakaiannya dihapus dari ledger).
    let refunded: Record<string, unknown>[] = [];
    if ((inv.depositUsed ?? 0) > 0) {
      const { data: del, error: delErr } = await db.from("ekspedisi_deposits").delete().eq("kind", "DEBIT").eq("source_key", key).select("*");
      if (delErr) throw new Error(delErr.message.includes("ekspedisi_deposits") ? DEPOSIT_TABLE_MISSING : delErr.message);
      refunded = del ?? [];
    }
    try {
      await writeEkspedisiInvoice(db, rows.map((r) => r.id), { ...inv, status: "DRAFT", submittedBy: undefined, submittedAt: undefined, depositUsed: undefined });
    } catch (err) {
      if (refunded.length > 0) await db.from("ekspedisi_deposits").insert(refunded);
      throw err;
    }
    await logInternalAction(actor, `Tarik kembali invoice ekspedisi resi ${inv.noResi} dari Finance`, "delivery_kolis", key);
  });
}

/** Unggah SATU file nota ekspedisi (Procurement) atau bukti bayar (Finance) untuk satu resi. `replace` menghapus file lama jenis itu dulu (dipakai untuk file pertama
 *  saat mengunggah ulang). Satu panggilan per file supaya tetap di bawah batas ukuran Server Action. */
export async function addEkspedisiInvoiceFileAction(key: string, kind: EkspedisiKind, file: AttachmentFileInput, replace: boolean): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const actor = await requireInternalRoleWithActor(kind === "NOTA" ? "procurement" : "finance", "create");
    checkEkspedisiFile(file);
    const db = supabaseServer();
    const rows = await loadEkspedisiGroup(db, key);
    const inv = rows[0].ekspedisi_invoice;
    if (!inv) throw new Error("Simpan (validasi) dulu biaya ekspedisi resi ini sebelum mengunggah file.");
    if (kind === "NOTA" && inv.status !== "DRAFT") throw new Error("Nota hanya bisa diganti selagi invoice belum diajukan -- Tarik kembali dulu.");
    if (kind === "BUKTI" && inv.status === "DRAFT") throw new Error("Bukti bayar hanya untuk invoice yang sudah diajukan ke Finance.");
    const fk = ekspedisiFileKind(kind);
    if (replace) {
      const { error: delErr } = await db.from("attachment_files").delete().eq("kind", fk).eq("ref_id", key);
      if (delErr) throw new Error(delErr.message.includes("attachment_files") ? ATTACHMENT_TABLE_MISSING : delErr.message);
    } else if ((await countEkspedisiFiles(db, kind, key)) >= EKSPEDISI_MAX_FILES) {
      throw new Error(`Maksimal ${EKSPEDISI_MAX_FILES} file.`);
    }
    const { error } = await db.from("attachment_files").insert({ kind: fk, ref_id: key, data_url: file.dataUrl, file_name: file.fileName ?? null });
    if (error) throw new Error(`Gagal menyimpan file: ${error.message.includes("attachment_files") ? ATTACHMENT_TABLE_MISSING : error.message}`);
    const count = await countEkspedisiFiles(db, kind, key);
    await writeEkspedisiInvoice(db, rows.map((r) => r.id), kind === "NOTA" ? { ...inv, notaCount: count } : { ...inv, buktiCount: count });
    if (replace) await logInternalAction(actor, `${kind === "NOTA" ? "Upload nota" : "Upload bukti bayar"} invoice ekspedisi resi ${inv.noResi}`, "delivery_kolis", key);
  });
}

/** Semua file nota atau bukti bayar satu resi, untuk tombol "Lihat / Download". Hanya Procurement, Finance, dan Sysadmin. */
export async function getEkspedisiInvoiceFilesAction(key: string, kind: EkspedisiKind): Promise<ActionResult<AttachmentFileInput[]>> {
  return toActionResult(async () => {
    requireAnyInternalRole(await requireSession(), ["procurement", "finance", "sysadmin"]);
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(key)) throw new Error("Kunci resi tidak valid.");
    const { data, error } = await supabaseServer().from("attachment_files").select("data_url,file_name").eq("kind", ekspedisiFileKind(kind)).eq("ref_id", key).order("id");
    if (error) throw new Error(error.message.includes("attachment_files") ? ATTACHMENT_TABLE_MISSING : error.message);
    return (data ?? []).map((r) => ({ dataUrl: r.data_url as string, fileName: (r.file_name as string | null) ?? undefined }));
  });
}

/** Finance: bayar lunas satu atau beberapa invoice ekspedisi yang sudah diajukan. Bukti bayar WAJIB (disimpan dulu, baru status PAID). Satu bukti boleh dipakai
 *  beberapa resi yang dibayar bersamaan. File bukti ke-2 dan seterusnya diunggah klien lewat `addEkspedisiInvoiceFileAction`. */
export async function payEkspedisiInvoicesAction(keys: string[], proof: AttachmentFileInput): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const actor = await requireInternalRoleWithActor("finance", "update");
    checkEkspedisiFile(proof);
    const unique = Array.from(new Set(keys));
    if (unique.length === 0) return;
    const db = supabaseServer();
    const loaded: { key: string; rows: EkspedisiGroupRow[]; inv: EkspedisiInvoice }[] = [];
    for (const key of unique) {
      const rows = await loadEkspedisiGroup(db, key);
      const inv = rows[0].ekspedisi_invoice;
      if (!inv || inv.status === "DRAFT") throw new Error(`Invoice ekspedisi resi ${inv?.noResi ?? key} belum diajukan Procurement, jadi belum bisa dibayar.`);
      loaded.push({ key, rows, inv });
    }
    const paidAt = nowIso();
    for (const { key, rows, inv } of loaded) {
      if (inv.status === "PAID") continue;
      const fk = ekspedisiFileKind("BUKTI");
      const { error: delErr } = await db.from("attachment_files").delete().eq("kind", fk).eq("ref_id", key);
      if (delErr) throw new Error(delErr.message.includes("attachment_files") ? ATTACHMENT_TABLE_MISSING : delErr.message);
      const { error: insErr } = await db.from("attachment_files").insert({ kind: fk, ref_id: key, data_url: proof.dataUrl, file_name: proof.fileName ?? null });
      if (insErr) throw new Error(`Gagal menyimpan bukti pembayaran: ${insErr.message}`);
      await writeEkspedisiInvoice(db, rows.map((r) => r.id), { ...inv, status: "PAID", paidBy: actor.actorName, paidAt, buktiCount: 1 });
      await logInternalAction(actor, `Bayar invoice ekspedisi resi ${inv.noResi} (${rupiahText(inv.biaya - (inv.depositUsed ?? 0))})`, "delivery_kolis", key);
      await insertNotification(notif(`Invoice ekspedisi resi ${inv.noResi} (${rupiahText(inv.biaya - (inv.depositUsed ?? 0))}) telah dibayar Finance`, ["procurement"]));
    }
  });
}

// ---------------------------------------------------------------- Deposit Ekspedisi (migration 0100) ----------------------------------------------------------
// Procurement mengelola saldo deposit tiap ekspedisi (ledger `ekspedisi_deposits`) dan bisa melunasi invoice ekspedisi dengan memotong saldo itu, sebagian atau
// seluruhnya. Lunas seluruhnya = status PAID (`paidVia: "DEPOSIT"`, tanpa bukti bayar); sebagian = SUBMITTED dengan `depositUsed`, dan Finance membayar sisanya.

const DEPOSIT_TABLE_MISSING = "Jalankan migration 0100 (tabel ekspedisi_deposits) di Supabase dulu.";
const roundRupiah = (n: number) => Math.round(n * 100) / 100;

async function readEkspedisiBalance(db: ReturnType<typeof supabaseServer>, ekspedisi: string): Promise<number> {
  const { data, error } = await db.from("ekspedisi_deposits").select("kind,amount").eq("ekspedisi", ekspedisi);
  if (error) throw new Error(error.message.includes("ekspedisi_deposits") ? DEPOSIT_TABLE_MISSING : error.message);
  return (data ?? []).reduce((a, r) => a + (r.kind === "CREDIT" ? Number(r.amount) : -Number(r.amount)), 0);
}

export type EkspedisiDepositMode = "TAMBAH" | "KURANGI" | "ATUR";

/** Procurement: tambah, kurangi, atau atur saldo deposit satu ekspedisi. Tiap perubahan jadi satu baris ledger (tidak ada yang ditimpa), lengkap dengan catatan.
 *  ATUR = saldo diatur ke nilai tertentu (selisihnya dicatat sebagai tambah atau kurang). */
export async function adjustEkspedisiDepositAction(input: { ekspedisi: string; mode: EkspedisiDepositMode; amount: number; note?: string }): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const actor = await requireInternalRoleWithActor("procurement", "create");
    const ekspedisi = (input.ekspedisi ?? "").trim();
    if (!ekspedisi || ekspedisi.length > 120) throw new Error("Pilih ekspedisinya dulu.");
    if (!isEkspedisiBerbiaya(ekspedisi)) throw new Error("Ekspedisi ini tidak menimbulkan biaya, jadi tidak perlu deposit.");
    if (!["TAMBAH", "KURANGI", "ATUR"].includes(input.mode)) throw new Error("Jenis perubahan deposit tidak dikenal.");
    const amount = roundRupiah(Number(input.amount));
    if (!Number.isFinite(amount)) throw new Error("Jumlah tidak valid.");
    if (input.mode === "ATUR" ? amount < 0 : !(amount > 0)) throw new Error(input.mode === "ATUR" ? "Saldo tujuan tidak boleh negatif." : "Jumlah harus lebih dari 0.");
    const note = (input.note ?? "").trim().slice(0, 300);
    const db = supabaseServer();
    const balance = await readEkspedisiBalance(db, ekspedisi);
    let kind: "CREDIT" | "DEBIT";
    let delta: number;
    if (input.mode === "TAMBAH") {
      kind = "CREDIT";
      delta = amount;
    } else if (input.mode === "KURANGI") {
      kind = "DEBIT";
      delta = amount;
      if (delta > balance + 0.5) throw new Error(`Saldo deposit ${ekspedisi} tidak cukup untuk dikurangi (tersedia ${rupiahText(balance)}).`);
    } else {
      delta = roundRupiah(amount - balance);
      if (Math.abs(delta) < 0.5) throw new Error(`Saldo deposit ${ekspedisi} sudah ${rupiahText(balance)}.`);
      kind = delta > 0 ? "CREDIT" : "DEBIT";
      delta = Math.abs(delta);
    }
    const id = await nextReadableId("EDP");
    const label = input.mode === "TAMBAH" ? "Tambah deposit" : input.mode === "KURANGI" ? "Kurangi deposit" : `Atur saldo ke ${rupiahText(amount)}`;
    const { error } = await db.from("ekspedisi_deposits").insert({ id, ekspedisi, kind, amount: delta, note: note || label, created_by: actor.actorName });
    if (error) throw new Error(error.message.includes("ekspedisi_deposits") ? DEPOSIT_TABLE_MISSING : error.message);
    await logInternalAction(actor, `${label} ekspedisi ${ekspedisi} (${kind === "CREDIT" ? "+" : "-"}${rupiahText(delta)})`, "ekspedisi_deposits", id);
  });
}

/** Procurement: lunasi invoice ekspedisi yang sudah tervalidasi (DRAFT, nota ada) dengan memotong saldo deposit ekspedisinya. Saldo cukup = PAID seluruhnya; saldo kurang =
 *  dipakai sebagian, invoice otomatis diajukan ke Finance dengan sisanya. */
export async function payEkspedisiInvoiceWithDepositAction(key: string): Promise<ActionResult<{ paidFully: boolean; used: number; sisa: number }>> {
  return toActionResult(async () => {
    const actor = await requireInternalRoleWithActor("procurement", "update");
    const db = supabaseServer();
    const rows = await loadEkspedisiGroup(db, key);
    const inv = rows[0].ekspedisi_invoice;
    if (!inv) throw new Error("Simpan (validasi) dulu biaya ekspedisi resi ini sebelum dilunasi.");
    if (inv.status !== "DRAFT") throw new Error(inv.status === "PAID" ? "Invoice ini sudah dibayar." : "Invoice ini sudah diajukan ke Finance.");
    if (!(inv.biaya > 0)) throw new Error("Biaya invoice ini belum diisi.");
    const notaCount = await countEkspedisiFiles(db, "NOTA", key);
    if (notaCount === 0) throw new Error("Upload nota/lampiran ekspedisi dulu sebelum dilunasi.");
    const ekspedisi = rows[0].ekspedisi;
    const balance = await readEkspedisiBalance(db, ekspedisi);
    if (balance < 0.5) throw new Error(`Saldo deposit ${ekspedisi} kosong.`);
    const used = roundRupiah(Math.min(balance, inv.biaya));
    const paidFully = used >= inv.biaya - 0.5;
    const debitId = await nextReadableId("EDP");
    const { error: insErr } = await db.from("ekspedisi_deposits").insert({
      id: debitId,
      ekspedisi,
      kind: "DEBIT",
      amount: used,
      source_key: key,
      note: `Dipakai ${paidFully ? "melunasi" : "membayar sebagian"} invoice ekspedisi resi ${inv.noResi}.`,
      created_by: actor.actorName,
    });
    if (insErr) throw new Error(insErr.message.includes("ekspedisi_deposits") ? DEPOSIT_TABLE_MISSING : insErr.message);
    const at = nowIso();
    const next: EkspedisiInvoice = paidFully
      ? { ...inv, status: "PAID", notaCount, depositUsed: inv.biaya, paidVia: "DEPOSIT", submittedBy: actor.actorName, submittedAt: at, paidBy: actor.actorName, paidAt: at }
      : { ...inv, status: "SUBMITTED", notaCount, depositUsed: used, submittedBy: actor.actorName, submittedAt: at };
    try {
      await writeEkspedisiInvoice(db, rows.map((r) => r.id), next);
    } catch (err) {
      await db.from("ekspedisi_deposits").delete().eq("id", debitId);
      throw err;
    }
    const sisa = paidFully ? 0 : roundRupiah(inv.biaya - used);
    await logInternalAction(actor, `${paidFully ? "Lunasi" : "Bayar sebagian"} invoice ekspedisi resi ${inv.noResi} dengan deposit ${ekspedisi} (${rupiahText(used)})`, "delivery_kolis", key);
    if (!paidFully) await insertNotification(notif(`Invoice ekspedisi resi ${inv.noResi} menunggu pembayaran Finance: sisa ${rupiahText(sisa)} (deposit ${rupiahText(used)} sudah dipotong dari biaya ${rupiahText(inv.biaya)})`, ["finance"]));
    return { paidFully, used, sisa };
  });
}

// =========================================================================
// Warehouse (Spec Portal Warehouse bagian B) — Penerimaan & Bongkar koli barang jadi.
// =========================================================================

/** "Bongkar Koli" -- SELALU per RESI GROUP dan SELALU UTUH (Q5 final, non-goal: tidak ada bongkar
 *  sebagian/koreksi qty/klaim selisih). Payload dari client SENGAJA cuma `{ resiGroupId, note? }`
 *  -- qty & hpp_per_item TIDAK PERNAH dipercaya dari client, server membangun ulang daftar item
 *  dari snapshot FRESH (`warehouseReceivableGroups`, derive.ts) yang APA ADANYA memanggil
 *  `hppRowsForInvoicePerRoll` (pola sama `submitResiGroupInvoiceAction` yang juga tidak percaya
 *  qty dari client). Gate invoice PAID (R9) divalidasi ULANG di sini (bukan cuma di UI) lewat
 *  `group.gateReason`. */
export async function receiveWarehouseResiGroupAction(resiGroupId: string, note?: string): Promise<void> {
  await requireInternalRole(await requireSession(), "warehouse", "update");
  const db = supabaseServer();

  // Idempotent -- resi group ini sudah pernah dibongkar sebelumnya (klik dobel/replay action) ->
  // no-op, bukan error.
  const { data: existing } = await db.from("warehouse_receipts").select("id").eq("resi_group_id", resiGroupId).maybeSingle();
  if (existing) return;

  const snapshot = await getFlowSnapshot();
  const groups = warehouseReceivableGroups(
    snapshot.deliveryKolis,
    snapshot.vendorInvoices,
    snapshot.mrpDetails,
    snapshot.staticMrps,
    snapshot.productionBatches,
    snapshot.productionResults,
    snapshot.productionGroupMeta,
    snapshot.invoices,
    snapshot.warehouseReceipts,
    snapshot.ekspedisiRates,
    snapshot.itemSellingPrices
  );
  const group = groups.find((g) => g.resiGroupId === resiGroupId);
  // Validasi server-side ulang (R11): grup tidak ditemukan berarti resi ini sudah tidak eligible
  // lagi (mis. koli belum delivered semua, atau resiGroupId salah) -- no-op, jangan tampilkan
  // error membingungkan untuk kondisi race yang wajar (mis. koli baru saja ditambahkan lagi).
  if (!group) return;
  if (group.gateReason) throw new Error(group.gateReason);

  const id = await nextReadableId("WHR");
  const receivedAt = nowIso();
  // Kolom `vendor_invoice_id` di warehouse_receipts cuma 1 (bukan array) -- diisi kalau SELURUH
  // item grup ini bisa ditelusuri ke TEPAT SATU invoice (kasus umum), kosong kalau gabungan >1
  // invoice (tetap valid, cuma tidak ada 1 nomor invoice representatif tunggal untuk kolom ini).
  const vendorInvoiceId = group.invoiceIds.length === 1 ? group.invoiceIds[0] : null;

  const { error } = await db.from("warehouse_receipts").insert({
    id,
    resi_group_id: group.resiGroupId,
    mrp_id: group.mrpId,
    vendor_produksi: group.vendorProduksi,
    vendor_invoice_id: vendorInvoiceId,
    received_at: receivedAt,
    note: note?.trim() || null,
    created_at: receivedAt,
  });
  if (error) {
    // Race condition: request lain untuk resi group yang sama sudah menang duluan di antara cek
    // idempotency di atas dan insert ini -- unique constraint (resi_group_id) di DB menolak baris
    // kita. Perlakukan sama seperti early-return `if (existing) return` di atas: no-op, bukan error.
    if ((error as { code?: string }).code === "23505") return;
    throw new Error(error.message);
  }

  const { error: koliErr } = await db.from("warehouse_receipt_kolis").insert(group.koliIds.map((koliId) => ({ warehouse_receipt_id: id, delivery_koli_id: koliId })));
  if (koliErr) throw new Error(`Gagal menyimpan koli penerimaan: ${koliErr.message}`);

  if (group.items.length > 0) {
    const { error: itemsErr } = await db.from("warehouse_receipt_items").insert(
      group.items.map((it) => ({
        warehouse_receipt_id: id,
        delivery_koli_id: it.deliveryKoliId,
        warna: it.warna,
        lengan: it.lengan,
        size: it.size,
        kind: it.kind,
        qty: it.qty,
        hpp_per_item: it.hppPerItem,
        source_batch_id: it.sourceBatchId ?? null,
      }))
    );
    if (itemsErr) throw new Error(`Gagal menyimpan item penerimaan: ${itemsErr.message}`);
  }

  await insertNotification(notif(`Warehouse membongkar koli resi ${group.noResi ?? group.noKoli} (${group.mrpLabel})`, ["finance", "produksi"]));
}

/** Good Receive Warehouse (owner 2026-12-02, migration 0094): Warehouse mengonfirmasi koli SUDAH TIBA fisik di gudang, terpisah dari "Bongkar Koli".
 *  Sesudah itu koli dianggap diterima DC (status "GR DC" di Tracking Item mengikuti ini) dan resinya baru boleh dibongkar (gate di warehouseReceivableGroups).
 *  Per koli (resi kadang tidak datang utuh), boleh tanggal tiba yang sudah lewat (barang sering sudah lama tiba sebelum sempat dicatat) tetapi tidak sebelum
 *  tanggal kirim koli dan tidak di masa depan. Idempotent: koli yang sudah Good Receive (atau sudah dibongkar) dilewati. Dibungkus ActionResult supaya alasan
 *  penolakan sampai ke layar di production. */
export async function goodReceiveKolisAction(input: { koliIds: string[]; receivedOn: string; note?: string }): Promise<ActionResult<{ received: number; alreadyDone: number; resi: number }>> {
  return toActionResultKeepAuth(async () => {
    const actor = await requireInternalRoleWithActor("warehouse", "update");
    const db = supabaseServer();
    const ids = Array.from(new Set((input.koliIds ?? []).filter(Boolean)));
    if (ids.length === 0) throw new Error("Pilih minimal satu koli.");
    if (ids.length > 3000) throw new Error("Terlalu banyak koli dalam satu kali Good Receive (maksimal 3000).");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.receivedOn ?? "")) throw new Error("Tanggal tiba tidak valid.");
    if (input.receivedOn > today()) throw new Error("Tanggal tiba tidak boleh di masa depan.");

    const parts: string[][] = [];
    for (let i = 0; i < ids.length; i += 100) parts.push(ids.slice(i, i + 100));
    type KoliRow = { id: string; no_koli: string | null; delivered_at: string | null; gr_at: string | null; resi_group_id: string | null };
    const rows: KoliRow[] = [];
    for (const part of parts) {
      const { data, error } = await db.from("delivery_kolis").select("id,no_koli,delivered_at,gr_at,resi_group_id").in("id", part);
      if (error) throw new Error(error.message.includes("gr_at") ? "Kolom Good Receive belum ada di database (migration 0094 belum dijalankan)." : error.message);
      rows.push(...((data ?? []) as KoliRow[]));
    }
    if (rows.length !== ids.length) throw new Error("Sebagian koli tidak ditemukan.");
    const label = (r: KoliRow) => r.no_koli ?? r.id;
    const notShipped = rows.filter((r) => !r.delivered_at);
    if (notShipped.length > 0) throw new Error(`Koli ${notShipped.slice(0, 5).map(label).join(", ")}${notShipped.length > 5 ? " dst." : ""} belum dikirim vendor, belum bisa Good Receive.`);

    // Koli yang sudah dibongkar (ada di warehouse_receipt_kolis) dianggap sudah Good Receive.
    const inReceipt = new Set<string>();
    for (const part of parts) {
      const { data, error } = await db.from("warehouse_receipt_kolis").select("delivery_koli_id").in("delivery_koli_id", part);
      if (error) throw new Error(error.message);
      for (const r of data ?? []) inReceipt.add(r.delivery_koli_id as string);
    }
    const todo = rows.filter((r) => !r.gr_at && !inReceipt.has(r.id));
    if (todo.length === 0) return { received: 0, alreadyDone: rows.length, resi: 0 };
    const early = todo.filter((r) => String(r.delivered_at).slice(0, 10) > input.receivedOn);
    if (early.length > 0) throw new Error(`Tanggal tiba ${input.receivedOn} lebih awal dari tanggal kirim koli ${early.slice(0, 5).map(label).join(", ")}${early.length > 5 ? " dst." : ""}. Barang tidak bisa tiba sebelum dikirim.`);

    const grAt = `${input.receivedOn}T12:00:00Z`;
    const note = input.note?.trim() || null;
    const todoIds = todo.map((r) => r.id);
    for (let i = 0; i < todoIds.length; i += 100) {
      const { error } = await db.from("delivery_kolis").update({ gr_at: grAt, gr_by: actor.actorName, gr_note: note }).in("id", todoIds.slice(i, i + 100)).is("gr_at", null);
      if (error) throw new Error(`Gagal menyimpan Good Receive: ${error.message}`);
    }
    const resi = new Set(todo.map((r) => r.resi_group_id ?? r.id)).size;
    await logInternalAction(actor, `Good Receive ${todo.length} koli (${resi} resi), tanggal tiba ${input.receivedOn}${note ? ` — ${note}` : ""}`, "delivery_kolis", todoIds[0]);
    return { received: todo.length, alreadyDone: rows.length - todo.length, resi };
  });
}

/** Batalkan Good Receive (salah klik / salah tanggal) selama koli belum dibongkar. Koli yang sudah dibongkar tidak bisa: batalkan Bongkar Koli dulu (Sysadmin). */
export async function undoGoodReceiveKolisAction(koliIds: string[]): Promise<ActionResult<{ undone: number }>> {
  return toActionResultKeepAuth(async () => {
    const actor = await requireInternalRoleWithActor("warehouse", "delete");
    const db = supabaseServer();
    const ids = Array.from(new Set((koliIds ?? []).filter(Boolean)));
    if (ids.length === 0) throw new Error("Pilih minimal satu koli.");
    const parts: string[][] = [];
    for (let i = 0; i < ids.length; i += 100) parts.push(ids.slice(i, i + 100));
    const rows: { id: string; no_koli: string | null; gr_at: string | null }[] = [];
    const bongkar = new Set<string>();
    for (const part of parts) {
      const { data, error } = await db.from("delivery_kolis").select("id,no_koli,gr_at").in("id", part);
      if (error) throw new Error(error.message.includes("gr_at") ? "Kolom Good Receive belum ada di database (migration 0094 belum dijalankan)." : error.message);
      rows.push(...((data ?? []) as { id: string; no_koli: string | null; gr_at: string | null }[]));
      const { data: rk, error: rkErr } = await db.from("warehouse_receipt_kolis").select("delivery_koli_id").in("delivery_koli_id", part);
      if (rkErr) throw new Error(rkErr.message);
      for (const r of rk ?? []) bongkar.add(r.delivery_koli_id as string);
    }
    const blocked = rows.filter((r) => bongkar.has(r.id));
    if (blocked.length > 0) throw new Error(`Koli ${blocked.slice(0, 5).map((r) => r.no_koli ?? r.id).join(", ")}${blocked.length > 5 ? " dst." : ""} sudah dibongkar; batalkan Bongkar Koli dulu (Sysadmin) sebelum membatalkan Good Receive.`);
    const todo = rows.filter((r) => !!r.gr_at).map((r) => r.id);
    for (let i = 0; i < todo.length; i += 100) {
      const { error } = await db.from("delivery_kolis").update({ gr_at: null, gr_by: null, gr_note: null }).in("id", todo.slice(i, i + 100));
      if (error) throw new Error(`Gagal membatalkan Good Receive: ${error.message}`);
    }
    if (todo.length > 0) await logInternalAction(actor, `Batalkan Good Receive ${todo.length} koli`, "delivery_kolis", todo[0]);
    return { undone: todo.length };
  });
}

const ADJUSTMENT_MIGRATION_MISSING = "Jalankan migration 0095 (jenis Temuan Reject dan bukti gambar/video) di Supabase dulu.";

export async function addVendorInvoiceAdjustmentAction(invoiceId: string, input: { kind: VendorInvoiceAdjustmentKind; label: string; amount: number; note?: string; mrpId?: string }): Promise<ActionResult<{ id: string }>> {
  return toActionResult(async () => {
  await requireInternalRole(await requireSession(), "procurement", "create");
  if (!input.label.trim()) throw new Error("Label wajib diisi.");
  if (!Number.isFinite(input.amount) || input.amount < 0) throw new Error("Nominal tidak valid.");
  if ((input.kind === "DENDA" || input.kind === "REWARD") && input.amount <= 0) throw new Error("Nominal wajib lebih dari 0.");
  const db = supabaseServer();
  // BUG FIX 2026-09-12 (user-reported: pilih Denda/Reward tapi nilai invoice tidak berubah) --
  // dua panggilan Supabase di bawah ini SEBELUMNYA tidak pernah dicek errornya (pola bug yang
  // sama seperti CRUD Master Data, lihat catatan di requireMasterDataRole di atas) -- kalau
  // insert ke vendor_invoice_adjustments gagal (mis. network flaky), fungsi ini tetap resolve
  // tanpa throw, jadi Procurement mengira sudah menambahkan denda/reward padahal tidak pernah
  // benar-benar tersimpan, dan vendorInvoiceFinalAmount (dihitung live dari inv.adjustments)
  // tidak pernah berubah karena baris adjustment-nya memang tidak ada di DB.
  const { data: invoice, error: lookupErr } = await db.from("vendor_invoices").select("id,vendor_produksi").eq("id", invoiceId).single();
  if (lookupErr) throw new Error(lookupErr.message);
  if (!invoice) throw new Error(`Invoice ${invoiceId} tidak ditemukan.`);
  // Invoice multi-MRP dibayar per MRP, jadi potongan / tambahan harus tahu MRP mana yang menanggung (owner 2026-12-05).
  const [full] = await loadVendorInvoicesForParts(db, [invoiceId]);
  let mrpId: string | undefined;
  if (full && isSplitInvoice(full) && input.kind !== "TIDAK_ADA") {
    mrpId = input.mrpId;
    if (!mrpId || !vendorInvoiceMrpIds(full).includes(mrpId)) throw new Error("Invoice ini berisi lebih dari satu MRP: pilih MRP yang menanggung.");
    if (vendorInvoiceParts(full).some((p) => p.mrpId === mrpId && p.paid)) throw new Error(`${mrpId} di invoice ini sudah dibayar Finance, pilih MRP lain.`);
  }
  const id = await nextReadableId("ADJ");
  const { error } = await db.from("vendor_invoice_adjustments").insert({ id, vendor_invoice_id: invoiceId, kind: input.kind, label: input.label, amount: input.amount, note: input.note ?? null, added_at: today(), ...(mrpId ? { mrp_id: mrpId } : {}) });
  if (error) throw new Error(input.kind === "TEMUAN_REJECT" && error.message.includes("TEMUAN_REJECT") ? ADJUSTMENT_MIGRATION_MISSING : partTableError(error.message));
  const text =
    input.kind === "TIDAK_ADA"
      ? `Catatan ditambahkan Procurement pada invoice ${invoice.id}: ${input.label} (tanpa sanksi)`
      : `${adjustmentKindLabel(input.kind)} ditambahkan Procurement pada invoice ${invoice.id}: ${input.label} (Rp ${input.amount.toLocaleString("id-ID")})`;
  await insertNotification(notif(text, ["vendorMaklon"], invoice.vendor_produksi));
  return { id };
  });
}

/** Tentukan / ganti MRP yang menanggung satu denda / reward / temuan (invoice multi-MRP, termasuk item yang dibuat sebelum pemisahan). */
export async function setVendorInvoiceAdjustmentMrpAction(adjustmentId: string, mrpId: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const actor = await requireInternalRoleWithActor("procurement", "update");
    const db = supabaseServer();
    const { data: adj, error: adjErr } = await db.from("vendor_invoice_adjustments").select("*").eq("id", adjustmentId).maybeSingle();
    if (adjErr) throw new Error(adjErr.message);
    if (!adj) throw new Error("Item denda/reward tidak ditemukan.");
    const [inv] = await loadVendorInvoicesForParts(db, [adj.vendor_invoice_id as string]);
    if (!inv || !isSplitInvoice(inv)) throw new Error("Hanya invoice berisi lebih dari satu MRP yang perlu memilih MRP.");
    if (!vendorInvoiceMrpIds(inv).includes(mrpId)) throw new Error(`${mrpId} tidak ada di invoice ${inv.id}.`);
    const parts = vendorInvoiceParts(inv);
    const paid = (m: string | null | undefined) => !!m && parts.some((p) => p.mrpId === m && p.paid);
    if (inv.status === "PAID" || paid(mrpId) || paid(adj.mrp_id as string | null)) throw new Error("Bagian yang sudah dibayar Finance tidak bisa diubah lagi.");
    const { error } = await db.from("vendor_invoice_adjustments").update({ mrp_id: mrpId }).eq("id", adjustmentId);
    if (error) throw new Error(partTableError(error.message));
    await logInternalAction(actor, `Denda/reward ${adj.label} pada invoice ${inv.id} dibebankan ke ${mrpId}`, "vendor_invoices", inv.id);
  });
}

// ---- Bukti denda / temuan reject (migration 0095). Gambar = data URL di attachment_files; video = file di Storage (bucket privat),
// diunggah browser langsung lewat URL bertanda tangan supaya tidak melewati batas ukuran Server Action. Jumlahnya disimpan di baris
// adjustment (image_count / video_count) supaya snapshot tidak perlu memuat filenya.

async function adjustmentForEvidence(db: ReturnType<typeof supabaseServer>, adjustmentId: string) {
  const { data, error } = await db.from("vendor_invoice_adjustments").select("*").eq("id", adjustmentId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Item denda/reward tidak ditemukan.");
  if (data.image_count === undefined) throw new Error(ADJUSTMENT_MIGRATION_MISSING);
  return data as { id: string; vendor_invoice_id: string; image_count: number; video_count: number };
}

/** Hitung ulang jumlah file bukti dari attachment_files (bukan +1, supaya dua unggahan bersamaan tidak saling menimpa). */
async function syncEvidenceCounts(db: ReturnType<typeof supabaseServer>, adjustmentId: string): Promise<void> {
  const count = async (kind: string) => {
    const { count, error } = await db.from("attachment_files").select("id", { count: "exact", head: true }).eq("kind", kind).eq("ref_id", adjustmentId);
    if (error) throw new Error(error.message);
    return count ?? 0;
  };
  const { error } = await db
    .from("vendor_invoice_adjustments")
    .update({ image_count: await count(ADJUSTMENT_IMAGE_KIND), video_count: await count(ADJUSTMENT_VIDEO_KIND) })
    .eq("id", adjustmentId);
  if (error) throw new Error(error.message);
}

export async function addAdjustmentImageAction(adjustmentId: string, file: { dataUrl: string; fileName: string }): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireInternalRole(await requireSession(), "procurement", "create");
    const db = supabaseServer();
    const adj = await adjustmentForEvidence(db, adjustmentId);
    if (!/^data:image\/(jpeg|png|webp);base64,/.test(file.dataUrl)) throw new Error("Bukti gambar harus JPG, PNG, atau WEBP.");
    if (file.dataUrl.length > ADJUSTMENT_IMAGE_MAX_ENCODED) throw new Error("Gambar terlalu besar -- kecilkan dulu ukurannya.");
    if (adj.image_count >= ADJUSTMENT_MAX_IMAGES) throw new Error(`Gambar maksimal ${ADJUSTMENT_MAX_IMAGES}.`);
    const { error } = await db.from("attachment_files").insert({ kind: ADJUSTMENT_IMAGE_KIND, ref_id: adjustmentId, data_url: file.dataUrl, file_name: file.fileName });
    if (error) throw new Error(`Gagal menyimpan gambar: ${error.message.includes("attachment_files") ? ATTACHMENT_TABLE_MISSING : error.message}`);
    await syncEvidenceCounts(db, adjustmentId);
  });
}

/** Langkah 1 unggah video: server memeriksa, lalu memberi URL unggah sekali pakai. */
export async function createAdjustmentVideoUploadAction(adjustmentId: string, file: { fileName: string; mime: string; size: number }): Promise<ActionResult<{ signedUrl: string; path: string }>> {
  return toActionResult(async () => {
    await requireInternalRole(await requireSession(), "procurement", "create");
    const db = supabaseServer();
    const adj = await adjustmentForEvidence(db, adjustmentId);
    if (!ADJUSTMENT_VIDEO_TYPES.includes(file.mime)) throw new Error("Video harus MP4, MOV, WEBM, atau 3GP.");
    if (file.size > ADJUSTMENT_MAX_VIDEO_BYTES) throw new Error(`Video maksimal ${ADJUSTMENT_MAX_VIDEO_BYTES / 1024 / 1024} MB.`);
    if (adj.video_count >= ADJUSTMENT_MAX_VIDEOS) throw new Error(`Video maksimal ${ADJUSTMENT_MAX_VIDEOS}.`);
    const ext = (file.fileName.split(".").pop() ?? "").toLowerCase().replace(/[^a-z0-9]/g, "") || "mp4";
    const path = `${adjustmentId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const { data, error } = await db.storage.from(ADJUSTMENT_VIDEO_BUCKET).createSignedUploadUrl(path);
    if (error || !data) throw new Error(/bucket|not found/i.test(error?.message ?? "") ? ADJUSTMENT_MIGRATION_MISSING : `Gagal menyiapkan unggahan: ${error?.message}`);
    return { signedUrl: data.signedUrl, path };
  });
}

/** Langkah 2 unggah video: catat setelah file benar-benar ada di Storage. */
export async function confirmAdjustmentVideoAction(adjustmentId: string, path: string, fileName: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireInternalRole(await requireSession(), "procurement", "update");
    const db = supabaseServer();
    await adjustmentForEvidence(db, adjustmentId);
    const [folder, name, ...rest] = path.split("/");
    if (folder !== adjustmentId || !name || rest.length > 0) throw new Error("Lokasi file tidak valid.");
    const { data: found, error: listErr } = await db.storage.from(ADJUSTMENT_VIDEO_BUCKET).list(adjustmentId);
    if (listErr) throw new Error(listErr.message);
    if (!found?.some((f) => f.name === name)) throw new Error("File video belum sampai di penyimpanan, coba unggah ulang.");
    const { error } = await db.from("attachment_files").insert({ kind: ADJUSTMENT_VIDEO_KIND, ref_id: adjustmentId, data_url: path, file_name: fileName });
    if (error) throw new Error(`Gagal mencatat video: ${error.message}`);
    await syncEvidenceCounts(db, adjustmentId);
  });
}

export type AdjustmentEvidenceFile = { dataUrl?: string; videoUrl?: string; downloadUrl?: string; fileName: string };

/** Semua bukti satu item (diambil hanya saat diklik). Procurement / Finance / Sysadmin, atau vendor pemilik invoice. */
export async function getAdjustmentEvidenceAction(adjustmentId: string): Promise<ActionResult<AdjustmentEvidenceFile[]>> {
  return toActionResult(async () => {
    const session = await requireSession();
    const db = supabaseServer();
    const internalOk = ["finance", "procurement", "sysadmin"].some((r) => session.internalRoles.includes(r as (typeof session.internalRoles)[number]));
    if (!internalOk) {
      if (!session.vendorId) requireAnyInternalRole(session, ["finance", "procurement", "sysadmin"]);
      const adj = await adjustmentForEvidence(db, adjustmentId);
      const { data: inv } = await db.from("vendor_invoices").select("vendor_produksi").eq("id", adj.vendor_invoice_id).maybeSingle();
      if (inv?.vendor_produksi !== session.vendorId) throw new Error("Forbidden: invoice ini bukan milik vendor Anda.");
    }
    const { data, error } = await db.from("attachment_files").select("kind,data_url,file_name").in("kind", [ADJUSTMENT_IMAGE_KIND, ADJUSTMENT_VIDEO_KIND]).eq("ref_id", adjustmentId).order("id");
    if (error) throw new Error(error.message);
    const out: AdjustmentEvidenceFile[] = [];
    for (const [i, row] of (data ?? []).entries()) {
      const fileName = (row.file_name as string | null) ?? `bukti-${i + 1}`;
      if (row.kind === ADJUSTMENT_IMAGE_KIND) {
        out.push({ dataUrl: row.data_url as string, fileName });
        continue;
      }
      const bucket = db.storage.from(ADJUSTMENT_VIDEO_BUCKET);
      const view = await bucket.createSignedUrl(row.data_url as string, 3600);
      if (view.error || !view.data) throw new Error(`Gagal membuka video: ${view.error?.message}`);
      const download = await bucket.createSignedUrl(row.data_url as string, 3600, { download: fileName });
      out.push({ videoUrl: view.data.signedUrl, downloadUrl: download.data?.signedUrl, fileName });
    }
    return out;
  });
}

// =========================================================================
// Notifikasi
// =========================================================================

export async function markNotificationReadAction(id: string): Promise<void> {
  await requireSession();
  const { error } = await supabaseServer().from("notifications").update({ read: true }).eq("id", id);
  if (error) throw new Error(error.message);
}

export async function markAllNotificationsReadAction(ids: string[]): Promise<void> {
  await requireSession();
  if (ids.length === 0) return;
  const { error } = await supabaseServer().from("notifications").update({ read: true }).in("id", ids);
  if (error) throw new Error(error.message);
}

export async function dismissNotificationAction(id: string): Promise<void> {
  await requireSession();
  const { error } = await supabaseServer().from("notifications").delete().eq("id", id);
  if (error) throw new Error(error.message);
}

/** Hapus semua data yang terkait SATU MRP saja (bukan seluruh data bisnis) -- khusus PPIC.
 *  Ganti total fitur "Reset data" lama (resetAllAction, dihapus) yang menghapus SEMUA MRP/modul
 *  sekaligus.
 *
 *  BUG FIX 2026-09-13 #3 (tester-reported, giliran ketiga): fungsi ini TIDAK dibungkus transaksi
 *  (Supabase JS client tidak punya multi-statement transaction) -- kalau guard/validasi (cek
 *  lintas-MRP) dan DELETE sungguhan diselang-seling seperti versi sebelumnya, guard yang gagal DI
 *  TENGAH JALAN membuat sebagian data SUDAH TERLANJUR TERHAPUS padahal fungsi akhirnya throw
 *  (dilaporkan gagal ke user, tapi sebagian data sudah hilang permanen -- persis skenario yang mau
 *  dicegah). Sekarang fungsi ini dibagi TEGAS 2 FASE:
 *  FASE VALIDASI (baca-saja, TIDAK ADA delete APA PUN) -- kumpulkan SEMUA id yang akan dihapus &
 *  jalankan SEMUA pengecekan lintas-MRP dulu; kalau ADA SATU SAJA yang gagal, throw DI SINI, sebelum
 *  baris kode delete pertama sekalipun dieksekusi.
 *  FASE HAPUS (cuma jalan kalau FASE VALIDASI lolos semua) -- urutan hapus PENTING, jangan diubah
 *  tanpa alasan kuat: (1) vendor_invoices, (2) warehouse_receipt_items -> warehouse_receipt_kolis ->
 *  warehouse_receipts, (3) material_claim_photos & invoice_payment_proofs (pakai id raw_material_
 *  invoices yang sudah dikumpulkan di fase validasi -- SEBELUM mrp dihapus, karena raw_material_
 *  invoices ikut cascade begitu mrp dihapus), (4) material_claim_history, (5) TERAKHIR baris `mrp`
 *  (memicu cascade FK ON DELETE CASCADE untuk lengan_groups, aduan_pola_rows, material_rows,
 *  material_pos, maklon_pos, raw_material_invoices, maklon_invoices, production_batches,
 *  production_results, production_group_meta, delivery_kolis, vendor_invoice_lines).
 *  `vendor_deposits` dan `notifications` SENGAJA TIDAK disentuh -- vendor_deposits adalah ledger
 *  KUMULATIF PER SUPPLIER (bukan per MRP), dan notifications tidak punya kolom mrp_id sama sekali.
 */
export async function resetMrpAction(mrpId: string): Promise<void> {
  await requireInternalRole(await requireSession(), "ppic", "delete");
  await resetMrpCore(mrpId);
}

/** Isi penghapusan MRP (2 fase validasi + hapus, lihat komentar di atas) -- dipisah dari resetMrpAction
 *  supaya bisa dipakai juga oleh sysadminDeleteMrpAction. TIDAK di-export (di file "use server" setiap
 *  export jadi endpoint yang bisa dipanggil klien) dan TIDAK memeriksa sesi -- pemanggil WAJIB sudah
 *  memeriksa hak akses. */
async function resetMrpCore(mrpId: string): Promise<void> {
  const db = supabaseServer();

  const { data: mrpRow, error: mrpFetchErr } = await db.from("mrp").select("id").eq("id", mrpId).maybeSingle();
  if (mrpFetchErr) throw new Error(`Gagal memvalidasi MRP ${mrpId} sebelum reset: ${mrpFetchErr.message}`);
  if (!mrpRow) throw new Error(`MRP ${mrpId} tidak ditemukan.`);

  // ===== FASE VALIDASI -- baca-saja, TIDAK ADA delete di bawah sampai bagian "FASE HAPUS" =====
  //
  // BUG FIX 2026-09-13 #4 (reviewer-reported): SEMUA query select di fase ini sekarang WAJIB cek
  // `{ error }` dan throw -- sebelumnya cuma destructure `{ data }` lalu fallback `?? []` kalau
  // query gagal, jadi query yang GAGAL (network blip, dst) tidak bisa dibedakan dari "memang tidak
  // ada baris lintas-MRP". Itu artinya guard bisa diam-diam menyimpulkan "aman" padahal sebenarnya
  // TIDAK TAHU -- melanggar tujuan utama fase ini (mendeteksi kondisi tidak aman SEBELUM hapus
  // apa pun). Sekarang query gagal = throw jelas, bukan lolos diam-diam sebagai array kosong.

  // Cegah invoice vendor lintas-MRP ikut rusak -- satu vendor_invoice bisa berisi lines dari LEBIH
  // DARI SATU MRP sekaligus (fitur gabung resi pengiriman, lihat submitResiGroupInvoiceAction).
  const { data: linesForThisMrp, error: linesErr } = await db.from("vendor_invoice_lines").select("vendor_invoice_id").eq("mrp_id", mrpId);
  if (linesErr) throw new Error(`Gagal memvalidasi invoice vendor sebelum reset MRP ${mrpId}: ${linesErr.message}`);
  const affectedInvoiceIds = Array.from(new Set((linesForThisMrp ?? []).map((r) => r.vendor_invoice_id)));
  if (affectedInvoiceIds.length > 0) {
    const { data: crossLines, error: crossLinesErr } = await db.from("vendor_invoice_lines").select("vendor_invoice_id,mrp_id").in("vendor_invoice_id", affectedInvoiceIds).neq("mrp_id", mrpId);
    if (crossLinesErr) throw new Error(`Gagal memvalidasi invoice vendor lintas-MRP sebelum reset MRP ${mrpId}: ${crossLinesErr.message}`);
    if (crossLines && crossLines.length > 0) {
      const crossIds = Array.from(new Set(crossLines.map((r) => r.vendor_invoice_id)));
      throw new Error(
        `Tidak bisa reset MRP ${mrpId} -- invoice vendor ${crossIds.join(", ")} juga berisi baris dari MRP lain (dibuat lewat gabungan resi pengiriman). Selesaikan/pisahkan invoice itu dulu secara manual sebelum reset MRP ini.`
      );
    }
  }

  // Cegah resi Warehouse lintas-MRP ikut rusak -- `warehouse_receipts.mrp_id` HANYA representatif
  // (koli PERTAMA dalam grup, lihat WarehouseReceivableGroup.mrpId di lib/mrp/derive.ts), SATU resi
  // bongkar Warehouse BISA mencakup koli dari LEBIH DARI SATU MRP sekaligus (vendor boleh gabung
  // koli MRP mana pun ke 1 resi, lihat setKoliEkspedisiResiGroupAction, TIDAK ada syarat koli-koli
  // itu harus 1 MRP yang sama). Di-scope lewat KEANGGOTAAN KOLI (delivery_kolis.mrp_id, BUKAN
  // warehouse_receipts.mrp_id yang cuma representatif) supaya kedua arah (MRP representatif MAUPUN
  // MRP non-representatif di resi gabungan yang sama) sama-sama terdeteksi & ditolak.
  const { data: koliRowsForThisMrp, error: koliErr } = await db.from("delivery_kolis").select("id").eq("mrp_id", mrpId);
  if (koliErr) throw new Error(`Gagal memvalidasi koli pengiriman sebelum reset MRP ${mrpId}: ${koliErr.message}`);
  const koliIdsForThisMrp = (koliRowsForThisMrp ?? []).map((r) => r.id);
  // Invoice Ekspedisi (migration 0088): yang sudah diajukan/dibayar tidak boleh ikut hilang; yang masih tervalidasi dibersihkan filenya. Kolom belum ada = dilewati.
  let ekspedisiResiKeys: string[] = [];
  let ekspedisiMergedKeys: string[] = [];
  if (koliIdsForThisMrp.length > 0) {
    const { data: eksRows, error: eksErr } = await db.from("delivery_kolis").select("id,resi_group_id,ekspedisi_invoice").in("id", koliIdsForThisMrp);
    if (!eksErr) {
      const locked = (eksRows ?? []).find((r) => r.ekspedisi_invoice && (r.ekspedisi_invoice as EkspedisiInvoice).status !== "DRAFT");
      if (locked) {
        throw new Error(`Tidak bisa reset MRP ${mrpId} -- invoice ekspedisi resi ${(locked.ekspedisi_invoice as EkspedisiInvoice).noResi} sudah diajukan/dibayar. Tarik kembali atau koreksi dulu lewat Procurement/Sysadmin.`);
      }
      ekspedisiResiKeys = Array.from(
        new Set((eksRows ?? []).filter((r) => r.ekspedisi_invoice).flatMap((r) => [(r.resi_group_id ?? r.id) as string, (r.ekspedisi_invoice as EkspedisiInvoice).groupKey].filter((k): k is string => !!k)))
      );
      // Invoice gabungan yang masih tervalidasi dan juga mencakup koli MRP lain: angkanya tidak berlaku lagi setelah koli MRP ini dihapus, jadi koli lain itu kembali belum divalidasi.
      ekspedisiMergedKeys = Array.from(new Set((eksRows ?? []).map((r) => (r.ekspedisi_invoice as EkspedisiInvoice | null)?.groupKey).filter((k): k is string => !!k)));
    }
  }
  let warehouseReceiptIds: string[] = [];
  if (koliIdsForThisMrp.length > 0) {
    const { data: whKoliRows, error: whKoliErr } = await db.from("warehouse_receipt_kolis").select("warehouse_receipt_id").in("delivery_koli_id", koliIdsForThisMrp);
    if (whKoliErr) throw new Error(`Gagal memvalidasi resi Warehouse sebelum reset MRP ${mrpId}: ${whKoliErr.message}`);
    const candidateReceiptIds = Array.from(new Set((whKoliRows ?? []).map((r) => r.warehouse_receipt_id)));
    if (candidateReceiptIds.length > 0) {
      const { data: allKolisInCandidates, error: allKolisErr } = await db.from("warehouse_receipt_kolis").select("warehouse_receipt_id,delivery_koli_id").in("warehouse_receipt_id", candidateReceiptIds);
      if (allKolisErr) throw new Error(`Gagal memvalidasi anggota resi Warehouse sebelum reset MRP ${mrpId}: ${allKolisErr.message}`);
      const allKoliIds = Array.from(new Set((allKolisInCandidates ?? []).map((r) => r.delivery_koli_id)));
      const { data: koliMrpRows, error: koliMrpErr } = await db.from("delivery_kolis").select("id,mrp_id").in("id", allKoliIds);
      if (koliMrpErr) throw new Error(`Gagal memvalidasi MRP asal koli sebelum reset MRP ${mrpId}: ${koliMrpErr.message}`);
      const mrpIdByKoli = new Map((koliMrpRows ?? []).map((r) => [r.id, r.mrp_id]));
      const crossReceiptIds = new Set(
        (allKolisInCandidates ?? []).filter((r) => mrpIdByKoli.get(r.delivery_koli_id) !== mrpId).map((r) => r.warehouse_receipt_id)
      );
      if (crossReceiptIds.size > 0) {
        throw new Error(
          `Tidak bisa reset MRP ${mrpId} -- resi Warehouse ${Array.from(crossReceiptIds).join(", ")} juga berisi koli dari MRP lain (dikirim gabungan). Selesaikan/pisahkan resi itu dulu secara manual sebelum reset MRP ini.`
        );
      }
      warehouseReceiptIds = candidateReceiptIds;
    }
  }

  // Tabel dengan kolom referensi TANPA FK constraint ke raw_material_invoices -- kumpulkan ID
  // invoice-nya DI FASE VALIDASI (sebelum mrp dihapus, karena cascade bakal menghapus
  // raw_material_invoices duluan begitu baris `mrp` dihapus di FASE HAPUS langkah terakhir).
  const { data: rawInvoices, error: rawInvoicesErr } = await db.from("raw_material_invoices").select("id").eq("mrp_id", mrpId);
  if (rawInvoicesErr) throw new Error(`Gagal memvalidasi invoice material sebelum reset MRP ${mrpId}: ${rawInvoicesErr.message}`);
  const rawInvoiceIds = (rawInvoices ?? []).map((r) => r.id);

  // Penanda untuk membersihkan notifikasi lama milik MRP ini setelah reset (notifikasi hanya berupa teks, tidak punya kolom
  // mrp_id): nomor MRP, nomor PO material/produksi, dan nomor invoice yang akan ikut terhapus. Dikumpulkan SEKARANG karena
  // barisnya hilang bersama cascade. Gagal mengumpulkan = notifikasi saja yang tidak terbersihkan, reset tetap jalan.
  const [matPoRefs, makPoRefs] = await Promise.all([db.from("material_pos").select("id").eq("mrp_id", mrpId), db.from("maklon_pos").select("id").eq("mrp_id", mrpId)]);
  const notificationRefs = [mrpId, mrpId.replace(/_/g, "-"), ...(matPoRefs.data ?? []).map((p) => p.id), ...(makPoRefs.data ?? []).map((p) => p.id), ...rawInvoiceIds, ...affectedInvoiceIds];

  // ===== FASE HAPUS -- semua guard di atas sudah lolos, baru mulai ada operasi delete ===== //

  if (affectedInvoiceIds.length > 0) {
    await purgeAdjustmentEvidenceOfInvoices(db, affectedInvoiceIds);
    const { error: delInvErr } = await db.from("vendor_invoices").delete().in("id", affectedInvoiceIds);
    if (delInvErr) throw new Error(`Reset MRP gagal di tabel "vendor_invoices": ${delInvErr.message}`);
  }

  if (warehouseReceiptIds.length > 0) {
    const { error: whItemsErr } = await db.from("warehouse_receipt_items").delete().in("warehouse_receipt_id", warehouseReceiptIds);
    if (whItemsErr) throw new Error(`Reset MRP gagal di tabel "warehouse_receipt_items": ${whItemsErr.message}`);
    const { error: whKolisErr } = await db.from("warehouse_receipt_kolis").delete().in("warehouse_receipt_id", warehouseReceiptIds);
    if (whKolisErr) throw new Error(`Reset MRP gagal di tabel "warehouse_receipt_kolis": ${whKolisErr.message}`);
    const { error: whReceiptsErr } = await db.from("warehouse_receipts").delete().in("id", warehouseReceiptIds);
    if (whReceiptsErr) throw new Error(`Reset MRP gagal di tabel "warehouse_receipts": ${whReceiptsErr.message}`);
  }

  if (rawInvoiceIds.length > 0) {
    const { error: photoErr } = await db.from("material_claim_photos").delete().in("invoice_id", rawInvoiceIds);
    if (photoErr) throw new Error(`Reset MRP gagal di tabel "material_claim_photos": ${photoErr.message}`);
    const { error: proofErr } = await db.from("invoice_payment_proofs").delete().in("invoice_id", rawInvoiceIds);
    if (proofErr) throw new Error(`Reset MRP gagal di tabel "invoice_payment_proofs": ${proofErr.message}`);
    // File tambahan lampiran (migration 0080): bukti bayar per invoice dan foto klaim per roll (kunci diawali id invoice). Best-effort, tabel mungkin belum ada.
    try {
      await db.from("attachment_files").delete().eq("kind", "INVOICE_PAYMENT_PROOF").in("ref_id", rawInvoiceIds);
      for (const invId of rawInvoiceIds) await db.from("attachment_files").delete().eq("kind", "CLAIM_PHOTO").like("ref_id", `${invId}|%`);
    } catch {
      // diabaikan dengan sengaja
    }
  }

  if (ekspedisiResiKeys.length > 0) {
    try {
      for (const gk of ekspedisiMergedKeys) await db.from("delivery_kolis").update({ ekspedisi_invoice: null }).eq("ekspedisi_invoice->>groupKey", gk);
      await db.from("attachment_files").delete().in("kind", ["EKSPEDISI_NOTA", "EKSPEDISI_BUKTI"]).in("ref_id", ekspedisiResiKeys);
    } catch {
      // diabaikan dengan sengaja (best-effort)
    }
  }

  const { error: claimHistErr } = await db.from("material_claim_history").delete().eq("mrp_id", mrpId);
  if (claimHistErr) throw new Error(`Reset MRP gagal di tabel "material_claim_history": ${claimHistErr.message}`);

  // Hapus baris mrp TERAKHIR -- cascade FK (ON DELETE CASCADE, lihat migration 0001 dkk) otomatis
  // menghapus lengan_groups, aduan_pola_rows, material_rows, material_pos, maklon_pos,
  // raw_material_invoices, maklon_invoices, production_batches, production_results,
  // production_group_meta, delivery_kolis, dan vendor_invoice_lines milik MRP ini.
  const { error: mrpErr } = await db.from("mrp").delete().eq("id", mrpId);
  if (mrpErr) throw new Error(`Reset MRP gagal di tabel "mrp": ${mrpErr.message}`);

  await deleteNotificationsMentioning(db, notificationRefs);
}

/** Hapus notifikasi yang teksnya menyebut salah satu nomor di `refs` (nomor MRP / PO / invoice milik MRP yang baru direset).
 *  Pencocokan memakai batas nomor penuh (huruf/angka/garis penghubung dianggap bagian nomor), supaya "MRP-W36" tidak
 *  ikut menghapus notifikasi milik "MRP-W36-B" yang masih ada. Best-effort: kegagalan di sini tidak menggagalkan reset. */
async function deleteNotificationsMentioning(db: ReturnType<typeof supabaseServer>, refs: string[]): Promise<void> {
  try {
    const ids = Array.from(new Set(refs.filter((r) => r && r.length >= 4)));
    if (ids.length === 0) return;
    const pattern = ids.map((i) => i.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    const exact = new RegExp(`(?<![A-Za-z0-9_-])(?:${pattern})(?![A-Za-z0-9_-])`, "i");
    const hits = new Set<string>();
    for (let i = 0; i < ids.length; i += 15) {
      const filter = ids.slice(i, i + 15).map((c) => `text.ilike."%${c}%"`).join(",");
      const { data, error } = await db.from("notifications").select("id,text").or(filter);
      if (error) throw new Error(error.message);
      for (const n of data ?? []) if (exact.test(n.text)) hits.add(n.id);
    }
    const hitIds = Array.from(hits);
    for (let i = 0; i < hitIds.length; i += 100) {
      const { error } = await db.from("notifications").delete().in("id", hitIds.slice(i, i + 100));
      if (error) throw new Error(error.message);
    }
  } catch (err) {
    console.error("deleteNotificationsMentioning: notifikasi lama gagal dibersihkan", err instanceof Error ? err.message : err);
  }
}

// -------------------------------------------------------------------------
// Koreksi Sysadmin untuk Finish Good vendor produksi (owner 2026-09-30). Sysadmin melakukan atas nama
// vendor persis langkah "undo" yang sudah dimiliki vendor -- dengan ATURAN PENGAMAN YANG SAMA (inti
// reopenProductionBatchCore / undoFgConfirmCore dipakai bersama, tidak diduplikasi), plus alasan wajib,
// Log Audit, dan notifikasi vendor. Ada di file ini (bukan sysadminActions.ts) karena inti-intinya tidak
// di-export (di file "use server" setiap export jadi endpoint).
// -------------------------------------------------------------------------

async function requireSysadminSession(reason: string): Promise<void> {
  requireInternalRole(await requireSession(), "sysadmin");
  if (!reason.trim()) throw new Error("Alasan wajib diisi.");
}

async function writeSysadminAudit(action: string, targetType: string, targetId: string, reason: string, before: unknown, after: unknown): Promise<void> {
  const id = await nextReadableId("AUD");
  const { error } = await supabaseServer()
    .from("sysadmin_audit_log")
    .insert({ id, action, target_type: targetType, target_id: targetId, reason: reason.trim(), before: before ?? null, after: after ?? null });
  if (error) throw new Error(`Aksi berhasil tapi gagal menulis log audit: ${error.message}`);
}

/** Buka lagi 1 roll yang sudah ditutup (Tutup Roll) atas nama vendor. */
export async function sysadminReopenRollAction(batchId: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadminSession(reason);
    const { data: batch } = await supabaseServer().from("production_batches").select("mrp_id,vendor_produksi,warna,lengan,code_roll,closed_at").eq("id", batchId).maybeSingle();
    if (!batch) throw new Error("Roll tidak ditemukan.");
    if (!batch.closed_at) throw new Error("Roll ini belum ditutup.");
    await reopenProductionBatchCore(batchId);
    await writeSysadminAudit("REOPEN_ROLL", "production_batches", batchId, reason, { closedAt: batch.closed_at }, { closedAt: null });
    await insertNotification(
      notif(`Roll ${batch.code_roll ?? batchId} (${batch.mrp_id} · ${batch.warna} · ${batch.lengan}) dibuka lagi oleh Sysadmin — alasan: ${reason.trim()}. Finish Good yang tersimpan tetap utuh; silakan lanjutkan/koreksi lalu Tutup Roll lagi.`, ["vendorMaklon"], batch.vendor_produksi)
    );
  });
}

/** Buka kunci "Selesai Produksi" tahap 1 (Finish Good) sebuah grup warna·lengan atas nama vendor. */
export async function sysadminUndoFgConfirmAction(groupKey: string, vendorProduksi: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadminSession(reason);
    const { data: meta } = await supabaseServer().from("production_group_meta").select("vendor_produksi,warna,lengan,mrp_id,fg_confirmed_at").eq("group_key", groupKey).eq("vendor_produksi", vendorProduksi).maybeSingle();
    if (!meta?.fg_confirmed_at) throw new Error("Grup ini belum ditandai Selesai Produksi (Finish Good).");
    await undoFgConfirmCore(groupKey, vendorProduksi);
    await writeSysadminAudit("UNDO_FG_CONFIRM", "production_group_meta", groupKey, reason, { fgConfirmedAt: meta.fg_confirmed_at }, { fgConfirmedAt: null });
    await insertNotification(
      notif(`Selesai Produksi (Finish Good) ${meta.mrp_id} · ${meta.warna} · ${meta.lengan} dibuka kuncinya oleh Sysadmin — alasan: ${reason.trim()}. Reject dihitung ulang saat Anda menandai Selesai lagi.`, ["vendorMaklon"], meta.vendor_produksi)
    );
  });
}

/** Buka kunci Final Produksi (tahap 2) sebuah grup atas nama vendor. Beda dari versi vendor
 *  (undoProductionGroupDoneAction, tanpa syarat): ditolak kalau PO Produksi-nya sudah ditutup (Close PO),
 *  karena Close PO mengunci grup lewat jalur yang sama dan membukanya sebagian membuat data tidak konsisten. */
export async function sysadminUndoFinalAction(groupKey: string, vendorProduksi: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadminSession(reason);
    const db = supabaseServer();
    const { data: meta } = await db.from("production_group_meta").select("vendor_produksi,warna,lengan,mrp_id,done_at").eq("group_key", groupKey).eq("vendor_produksi", vendorProduksi).maybeSingle();
    if (!meta?.done_at) throw new Error("Grup ini belum di-Final Produksi.");
    const { data: po } = await db.from("maklon_pos").select("id,closed_at").eq("mrp_id", meta.mrp_id).eq("vendor_produksi", meta.vendor_produksi).not("closed_at", "is", null).limit(1);
    if ((po ?? []).length > 0) throw new Error(`PO Produksi ${po![0].id} sudah ditutup (Close PO) -- buka lagi PO-nya dulu sebelum Final Produksi grup ini dibuka.`);
    const { error } = await db.from("production_group_meta").update({ done_at: null }).eq("group_key", groupKey).eq("vendor_produksi", vendorProduksi);
    if (error) throw new Error(error.message);
    await writeSysadminAudit("UNDO_FINAL_PRODUKSI", "production_group_meta", groupKey, reason, { doneAt: meta.done_at }, { doneAt: null });
    await insertNotification(
      notif(`Final Produksi ${meta.mrp_id} · ${meta.warna} · ${meta.lengan} dibuka kuncinya oleh Sysadmin — alasan: ${reason.trim()}. Silakan koreksi lalu Selesai Produksi lagi.`, ["vendorMaklon"], meta.vendor_produksi)
    );
  });
}

/** Revisi 2026-09-30 (owner: Sysadmin "punya akses lebih seperti cancel, hapus, edit", modul PPIC): hapus
 *  1 MRP versi Sysadmin. Beda dari "Reset MRP" milik PPIC (resetMrpAction, tanpa syarat selain validasi
 *  lintas-MRP): di sini ada PENGAMAN TAMBAHAN -- MRP yang sudah punya jejak UANG atau FISIK tidak boleh
 *  dihapus (invoice sudah dibayar/berjalan, invoice vendor/maklon disetujui/dibayar, produksi sudah
 *  mulai, koli sudah dikirim, ada riwayat klaim, ada pemakaian deposit). Sysadmin harus mengembalikan
 *  langkah-langkah itu dulu lewat tombol koreksi masing-masing -- supaya penghapusan tidak menghilangkan
 *  jejak keuangan. Yang boleh: MRP yang baru sampai tahap MRP/PO/invoice belum dibayar. Wajib alasan,
 *  ketik ulang No. MRP di UI, dan tercatat lengkap ke Log Audit. */
export async function sysadminDeleteMrpAction(mrpId: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    requireInternalRole(await requireSession(), "sysadmin");
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();

    const { data: mrp, error: mrpErr } = await db.from("mrp").select("*").eq("id", mrpId).maybeSingle();
    if (mrpErr) throw new Error(mrpErr.message);
    if (!mrp) throw new Error(`MRP ${mrpId} tidak ditemukan (mungkin sudah dihapus).`);

    // ===== PENGAMAN: jejak uang/fisik -- baca-saja, sebelum ada yang dihapus =====
    const [rawInv, matPos, maklonPos, batches, kolis, claims, lines, maklonInv] = await Promise.all([
      db.from("raw_material_invoices").select("id,status").eq("mrp_id", mrpId),
      db.from("material_pos").select("id", { count: "exact", head: true }).eq("mrp_id", mrpId),
      db.from("maklon_pos").select("id", { count: "exact", head: true }).eq("mrp_id", mrpId),
      db.from("production_batches").select("id", { count: "exact", head: true }).eq("mrp_id", mrpId),
      db.from("delivery_kolis").select("id", { count: "exact", head: true }).eq("mrp_id", mrpId),
      db.from("material_claim_history").select("id", { count: "exact", head: true }).eq("mrp_id", mrpId),
      db.from("vendor_invoice_lines").select("vendor_invoice_id").eq("mrp_id", mrpId),
      db.from("maklon_invoices").select("id,status").eq("mrp_id", mrpId),
    ]);
    for (const r of [rawInv, matPos, maklonPos, batches, kolis, claims, lines, maklonInv]) if (r.error) throw new Error(`Gagal memvalidasi MRP ${mrpId}: ${r.error.message}`);

    const started = (rawInv.data ?? []).find((i) => i.status !== "INVOICED" && i.status !== "WAITING_INVOICE");
    if (started) throw new Error(`Invoice material ${started.id} sudah berstatus ${started.status} (dibayar/berjalan) -- kembalikan dulu (Batalkan pembayaran / Kembalikan Delivery) sebelum MRP dihapus.`);
    if ((batches.count ?? 0) > 0) throw new Error("Produksi sudah berjalan untuk MRP ini -- MRP tidak bisa dihapus.");
    if ((kolis.count ?? 0) > 0) throw new Error("Sudah ada koli pengiriman untuk MRP ini (termasuk yang mungkin sudah dibongkar Warehouse) -- MRP tidak bisa dihapus.");
    if ((claims.count ?? 0) > 0) throw new Error("Ada riwayat klaim material untuk MRP ini -- MRP tidak bisa dihapus.");
    const paidMaklon = (maklonInv.data ?? []).find((i) => i.status === "APPROVED" || i.status === "PAID");
    if (paidMaklon) throw new Error(`Invoice PO Produksi ${paidMaklon.id} sudah ${paidMaklon.status} -- mundurkan dulu sebelum MRP dihapus.`);
    const vendorInvIds = Array.from(new Set((lines.data ?? []).map((l) => l.vendor_invoice_id)));
    if (vendorInvIds.length > 0) {
      const { data: vInv, error: vErr } = await db.from("vendor_invoices").select("id,status").in("id", vendorInvIds);
      if (vErr) throw new Error(`Gagal memvalidasi invoice vendor: ${vErr.message}`);
      const approved = (vInv ?? []).find((i) => i.status === "APPROVED" || i.status === "PAID");
      if (approved) throw new Error(`Invoice vendor ${approved.id} sudah ${approved.status} -- mundurkan dulu sebelum MRP dihapus.`);
    }
    const rawIds = (rawInv.data ?? []).map((i) => i.id);
    if (rawIds.length > 0) {
      const { count: depCount, error: depErr } = await db.from("vendor_deposits").select("id", { count: "exact", head: true }).in("source_invoice_id", rawIds);
      if (depErr) throw new Error(`Gagal memvalidasi deposit: ${depErr.message}`);
      if ((depCount ?? 0) > 0) throw new Error("Ada pemakaian saldo deposit untuk invoice MRP ini -- pulihkan deposit dulu (Batalkan + pulihkan deposit) sebelum MRP dihapus.");
    }

    const summary = { materialPos: matPos.count ?? 0, maklonPos: maklonPos.count ?? 0, invoicesMaterial: rawIds.length, invoicesVendor: vendorInvIds.length };
    await resetMrpCore(mrpId);

    const auditId = await nextReadableId("AUD");
    const { error: auditErr } = await db
      .from("sysadmin_audit_log")
      .insert({ id: auditId, action: "DELETE_MRP", target_type: "mrp", target_id: mrpId, reason: reason.trim(), before: { mrp, ...summary }, after: { deleted: true } });
    if (auditErr) throw new Error(`MRP sudah dihapus, tapi gagal menulis log audit: ${auditErr.message}`);
    await insertNotification(notif(`MRP ${mrpId} dihapus Sysadmin — alasan: ${reason.trim()}. PO/invoice terkait ikut terhapus; impor ulang MRP yang benar kalau diperlukan.`, ["ppic", "scm", "procurement"]));
  });
}

/** Item revisi 2026-09-13 (owner-reported, security review): snapshot penuh ini dulu dikirim APA
 *  ADANYA ke SIAPA PUN yang punya sesi valid -- termasuk sesi Vendor Produksi eksternal. Beberapa
 *  tabel Master Data (harga maklon/kain/kain PKS, harga jual item -- semua data costing/margin
 *  INTERNAL) sama sekali tidak dipakai di halaman vendor manapun (diverifikasi lewat grep
 *  menyeluruh app/vendor-maklon/**), tapi tetap ikut terkirim ke browser vendor lewat snapshot
 *  ini. Sekarang di-strip KHUSUS untuk sesi vendor, di level SERVER (bukan disembunyikan di UI
 *  doang) -- supaya datanya memang tidak pernah keluar ke browser vendor sama sekali.
 *  `ekspedisiRates` SENGAJA TIDAK di-strip -- itu dipakai LIVE di halaman Pengiriman vendor
 *  (dropdown ekspedisi + kalkulasi ongkir yang ditampilkan ke vendor), beda dari 4 tabel costing
 *  internal di atas. Sesi internal (Procurement/Finance/dst) TIDAK terpengaruh sama sekali --
 *  tetap dapat snapshot penuh seperti sebelumnya, CRUD Master Data (addHargaMaklonRowAction dkk)
 *  juga tidak disentuh sama sekali (fungsi terpisah, independen dari sini).
 *
 *  BUG FIX 2026-09-14 (owner-reported: "% HPP & Harga Jual tidak muncul" -- padahal data Master
 *  Data-nya ada): kondisi di atas cuma cek `session.vendorId` TANPA mempertimbangkan `session.
 *  internalRoles` -- padahal cookie internal (`erp_internal_session`) dan cookie vendor
 *  (`erp_vendor_session`) SENGAJA TERPISAH TOTAL & BISA HIDUP BERSAMAAN di 1 browser (lihat
 *  catatan desain di lib/auth/session.ts -- ini memang didukung untuk skenario 1 browser dipakai
 *  gonta-ganti banyak role/vendor buat testing). Akibatnya: user yang login sebagai Finance TAPI
 *  browser-nya masih menyimpan cookie vendor LAMA dari sesi testing sebelumnya (belum expired/
 *  logout) ikut kena strip juga -- padahal dia jelas-jelas staff internal yang sedang aktif di
 *  halaman Finance. Sekarang cuma di-strip kalau BENAR-BENAR sesi vendor MURNI (tidak punya role
 *  internal apa pun sama sekali) -- begitu ada 1 saja internal role aktif, snapshot penuh tetap
 *  dikirim (sesuai jaminan komentar di atas: "sesi internal TIDAK terpengaruh sama sekali"). */
/** [hemat-egress] Angka versi data (migration 0049) -- naik setiap ada tulisan di tabel manapun.
 *  null = tidak bisa dibaca (migration belum dijalankan / error) -> pemanggil WAJIB jatuh ke
 *  perilaku lama (ambil snapshot penuh), jangan pernah dianggap "tidak ada perubahan". */
async function readDataVersion(): Promise<number | null> {
  try {
    const { data, error } = await supabaseServer().rpc("get_data_version");
    if (error || data === null || data === undefined) return null;
    const n = Number(data);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

export async function getDataVersionAction(): Promise<number | null> {
  await requireSession();
  return readDataVersion();
}

/** [hemat-egress] Versi tabel master harga (migration 0050). null = tidak bisa dibaca -> pemanggil
 *  WAJIB menganggap master "mungkin berubah" (ambil penuh). */
async function readMasterDataVersion(): Promise<number | null> {
  try {
    const { data, error } = await supabaseServer().rpc("get_master_data_version");
    if (error || data === null || data === undefined) return null;
    const n = Number(data);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/** `clientMasterVersion` = versi master harga yang SUDAH dipegang browser (dari snapshot sebelumnya).
 *  Kalau sama dengan versi di server, 6 tabel master harga (item_selling_prices dkk) tidak ditarik
 *  ulang dan field-nya dibuang dari hasil sehingga data master di browser tidak tertimpa. Perubahan
 *  harga menaikkan versi (trigger migration 0050) -> refresh berikutnya otomatis membawa harga baru. */
/** Balasan snapshot: bagian data (FlowState) yang BERUBAH saja (lihat `lib/mrp/sliceSync.ts`) + penanda terbaru semua bagian. */
export type FlowSnapshotPayload = Partial<FlowState> & {
  dataVersion: number | null;
  masterVersion: number | null;
  weightTolerancePct: number;
  /** Penanda isi terbaru tiap bagian yang ada di balasan ini DAN yang dilewati karena sama dengan yang dipegang browser. */
  sliceTokens: SliceTokens;
};

/** `clientSliceTokens` = penanda isi bagian yang SUDAH dipegang browser dan belum diubah lokal (lihat store.refresh). Tanpa itu (muat pertama, login, muat ulang paksa)
 *  semua bagian dikirim penuh. Bagian yang isinya sama dengan penanda browser tidak dikirim; browser mempertahankan objek lamanya. */
export async function getFlowSnapshotAction(clientMasterVersion?: number | null, clientSliceTokens?: SliceTokens | null, asVendor?: boolean): Promise<FlowSnapshotPayload> {
  const payload = await buildFlowSnapshotPayload(clientMasterVersion, asVendor);
  const { dataVersion, masterVersion, weightTolerancePct, ...state } = payload;
  const { changed, tokens } = diffSlices(state as Record<string, unknown>, clientSliceTokens);
  return { ...(changed as Partial<FlowState>), dataVersion, masterVersion, weightTolerancePct, sliceTokens: tokens };
}

async function buildFlowSnapshotPayload(clientMasterVersion?: number | null, asVendor?: boolean): Promise<Omit<FlowSnapshotPayload, "sliceTokens">> {
  const session = await requireSession();
  // `asVendor` (browser sedang menampilkan portal vendor): pengawas vendor (akun internal, migration 0107) yang membuka portal vendor
  // menerima data seperti vendor itu sendiri -- dipotong ke vendor tersebut, tanpa tabel harga. Hanya dihormati untuk sesi pengawas; parameter ini hanya bisa MENGURANGI data.
  const vendorOnly = !!session.vendorId && (session.internalRoles.length === 0 || (asVendor === true && !!session.vendorActor?.supervisor));
  // Versi dibaca SEBELUM snapshot: kalau ada tulisan di sela-selanya, versi yang tersimpan di client
  // lebih lama dari data sebenarnya -> pengecekan berikutnya melihat "berubah" dan refetch (aman).
  const dataVersion = await readDataVersion();
  const masterVersion = vendorOnly ? null : await readMasterDataVersion();
  const masterUnchanged = masterVersion !== null && clientMasterVersion !== null && clientMasterVersion !== undefined && masterVersion === clientMasterVersion;
  const { state, masterIncluded, servedVersion } = await getFlowSnapshotWithMeta({ skipMaster: vendorOnly || masterUnchanged, version: dataVersion });
  // Kalau yang dikirim salinan LAMA (database sedang kewalahan), laporkan versi salinan itu -- bukan versi terbaru --
  // supaya browser mengambil ulang pada pengecekan berikutnya; versi master juga dikosongkan agar master ikut diambil ulang.
  const servedStale = servedVersion !== undefined && dataVersion !== null && servedVersion !== dataVersion;
  const reportedVersion = servedStale ? servedVersion : dataVersion;
  const reportedMasterVersion = servedStale && masterIncluded ? null : masterVersion;
  // Toleransi selisih berat (Master Data SCM) ikut dikirim bersama snapshot supaya browser semua vendor &
  // modul memakai angka yang sama (dipasang ke derive.ts oleh store.refresh).
  const weightTolerancePct = await loadWeightTolerancePct();
  if (vendorOnly) {
    // Sesi vendor MURNI tidak pernah butuh tabel harga (dulu dibuang di sini setelah ditarik; sekarang
    // tidak ditarik sama sekali kalau migration 0050 sudah jalan). Data dibatasi ke vendor yang login
    // (lib/mrp/vendorScope.ts): browser vendor tidak boleh menerima data vendor lain.
    return { ...scopeStateToVendor(state, session.vendorId!), hargaMaklon: [], hargaKain: [], hargaKainPks: [], hargaRib: [], hargaKerahManset: [], itemSellingPrices: [], hargaFob: [], dataVersion: reportedVersion, masterVersion: null as number | null, weightTolerancePct };
  }
  // Nama pelaku vendor (migration 0078) hanya untuk vendor itu sendiri dan Sysadmin.
  const visibleState = session.internalRoles.includes("sysadmin") ? state : stripVendorActorNames(state, session.vendorId ?? undefined);
  if (!masterIncluded) {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { hargaMaklon, hargaKain, hargaKainPks, hargaRib, hargaKerahManset, itemSellingPrices, hargaFob, ...rest } = visibleState;
    return { ...rest, dataVersion: reportedVersion, masterVersion: reportedMasterVersion as number | null, weightTolerancePct };
  }
  return { ...visibleState, dataVersion: reportedVersion, masterVersion: reportedMasterVersion, weightTolerancePct };
}

// =========================================================================
// Master Data CRUD (lib/mrp/masterData.ts) -- satu tabel per fungsi, tanpa business logic,
// dipakai halaman Master Data (add/update/delete satu baris) & tombol "Import dari Google
// Sheets" (replaceX -- ganti SELURUH tabel, bukan merge, persis perilaku lama).
// =========================================================================
import type { EkspedisiRateRow, EntitasRow, HargaFobRow, HargaKainPksRow, HargaKainRow, HargaKerahMansetRow, HargaMaklonRow, HargaRibRow, ItemSellingPriceRow, KerahMansetSettingRow, SupplierRow, WarnaAliasRow } from "./masterData";

async function requireMasterDataRole() {
  const session = await requireSession();
  if (!session.internalRoles.some((r) => r === "procurement" || r === "finance")) {
    throw new Error("Forbidden: Master Data hanya bisa diubah dari modul Procurement/Finance.");
  }
}

// Master Data "SKU (Harga Jual per Item)" ini milik PPIC (bukan Procurement/Finance seperti master
// data lain di file ini) -- role check TERPISAH dari requireMasterDataRole di atas.
async function requirePpicRole() {
  const session = await requireSession();
  if (!session.internalRoles.some((r) => r === "ppic")) {
    throw new Error("Forbidden: Master Data SKU hanya bisa diubah dari modul PPIC.");
  }
}

// BUG FIX 2026-09-12 (user-reported: edit Master Data "balik lagi" ke nilai lama setelah refresh):
// SEMUA fungsi CRUD Master Data di bawah ini sebelumnya tidak pernah mengecek `{ error }` dari
// balasan Supabase (`.update()`/`.insert()`/`.delete()` client Supabase TIDAK throw sendiri kalau
// gagal -- selalu resolve dengan `{ data, error }`, error-nya harus dicek manual). Efeknya: kalau
// panggilan ke Supabase gagal (mis. network flaky -- lihat catatan ECONNRESET di getFlowSnapshot),
// fungsi ini tetap "sukses" (promise resolve tanpa throw), jadi store.ts (yang HANYA rollback +
// window.alert kalau action ini throw) tidak pernah tahu update-nya sebenarnya gagal -- baris
// optimistic di UI kelihatan sudah berubah, tapi begitu halaman di-refresh dan snapshot asli
// dari Supabase di-fetch ulang, nilai lama muncul lagi (kelihatan seperti "edit hilang sendiri").
// Sekarang setiap panggilan Supabase di sini dicek errornya dan di-throw dengan pesan jelas, sama
// seperti pola actions.ts lain (mis. finalizeHppForInvoiceAction lama).
// Revisi 2026-09-17 (owner: "tambah/edit lewat popup form, bukan baris kosong dulu baru diisi") --
// dulu addXRowAction() TANPA argumen (insert baris KOSONG, diisi belakangan lewat updateXRowAction
// satu-per-satu field saat user klik "Edit" di tabel) -- sekarang terima payload lengkap dari
// modal form, langsung insert dengan nilai final (baris kosong tidak pernah ada di DB sama sekali).
export async function addHargaMaklonRowAction(data: Omit<HargaMaklonRow, "id">): Promise<void> {
  await requireMasterDataRole();
  const id = await nextReadableId("HMKL");
  const { error } = await supabaseServer()
    .from("harga_maklon")
    .insert({
      id,
      kode_vendor: data.kodeVendor,
      nama_vendor: data.namaVendor,
      tipe_lengan: data.tipeLengan,
      jenis_harga: data.jenisHarga,
      kapasitas_min: data.kapasitasMin ?? null,
      kapasitas_max: data.kapasitasMax ?? null,
      harga: data.harga,
    });
  if (error) throw new Error(error.message);
  await repriceAfterMasterChange();
}
export async function updateHargaMaklonRowAction(id: string, patch: Partial<HargaMaklonRow>): Promise<void> {
  await requireMasterDataRole();
  const p: Record<string, unknown> = {};
  if (patch.kodeVendor !== undefined) p.kode_vendor = patch.kodeVendor;
  if (patch.namaVendor !== undefined) p.nama_vendor = patch.namaVendor;
  if (patch.tipeLengan !== undefined) p.tipe_lengan = patch.tipeLengan;
  if (patch.jenisHarga !== undefined) p.jenis_harga = patch.jenisHarga;
  if (patch.kapasitasMin !== undefined) p.kapasitas_min = patch.kapasitasMin;
  if (patch.kapasitasMax !== undefined) p.kapasitas_max = patch.kapasitasMax;
  if (patch.harga !== undefined) p.harga = patch.harga;
  const { error } = await supabaseServer().from("harga_maklon").update(p).eq("id", id);
  if (error) throw new Error(error.message);
  await repriceAfterMasterChange();
}
export async function deleteHargaMaklonRowAction(id: string): Promise<void> {
  await requireMasterDataRole();
  const { error } = await supabaseServer().from("harga_maklon").delete().eq("id", id);
  if (error) throw new Error(error.message);
  await repriceAfterMasterChange();
}

export async function addHargaKainRowAction(data: Omit<HargaKainRow, "id">): Promise<void> {
  await requireMasterDataRole();
  const id = await nextReadableId("HKAIN");
  const { error } = await supabaseServer()
    .from("harga_kain")
    .insert({ id, kode_supplier: data.kodeSupplier, nama_supplier: data.namaSupplier, kategori: data.kategori, warna: data.warna, harga_per_kg: data.hargaPerKg });
  if (error) throw new Error(error.message);
}
export async function updateHargaKainRowAction(id: string, patch: Partial<HargaKainRow>): Promise<void> {
  await requireMasterDataRole();
  const p: Record<string, unknown> = {};
  if (patch.kodeSupplier !== undefined) p.kode_supplier = patch.kodeSupplier;
  if (patch.namaSupplier !== undefined) p.nama_supplier = patch.namaSupplier;
  if (patch.kategori !== undefined) p.kategori = patch.kategori;
  if (patch.warna !== undefined) p.warna = patch.warna;
  if (patch.hargaPerKg !== undefined) p.harga_per_kg = patch.hargaPerKg;
  const { error } = await supabaseServer().from("harga_kain").update(p).eq("id", id);
  if (error) throw new Error(error.message);
}
export async function deleteHargaKainRowAction(id: string): Promise<void> {
  await requireMasterDataRole();
  const { error } = await supabaseServer().from("harga_kain").delete().eq("id", id);
  if (error) throw new Error(error.message);
}

export type HargaKainImportInputRow = { kodeSupplier: string; namaSupplier: string; kategori: string; warna: string; hargaPerKg: number };

/** Import massal Harga Kain dari popup "Import Data" (owner 2026-09-24) -- UPSERT by kombinasi
 *  kodeSupplier+kategori+warna (tidak ada unique constraint di DB utk kombinasi ini, dicocokkan di
 *  level aplikasi seperti bulkUpsertItemSellingPricesAction). TIDAK menghapus baris lama yang tidak
 *  disebut di file, cuma menambah/memperbarui yang disebut. (Jalur "Import dari Google Sheets" yang
 *  menghapus seluruh tabel sudah dihapus 2026-12-18.) */
export async function bulkUpsertHargaKainAction(rows: HargaKainImportInputRow[]): Promise<ActionResult<SkuImportSummary>> {
  return toActionResult(() => bulkUpsertHargaKainImpl(rows));
}
async function bulkUpsertHargaKainImpl(rows: HargaKainImportInputRow[]): Promise<SkuImportSummary> {
  await requireMasterDataRole();
  if (rows.length === 0) return { inserted: 0, updated: 0, total: 0 };
  const db = supabaseServer();
  const { data: existing, error: fetchErr } = await db.from("harga_kain").select("id,kode_supplier,kategori,warna");
  if (fetchErr) throw new Error(fetchErr.message);
  const byKey = new Map<string, string>();
  for (const r of existing ?? []) byKey.set(`${r.kode_supplier}|${r.kategori}|${r.warna}`, r.id);
  const resolved = rows.map((r) => ({ row: r, id: byKey.get(`${r.kodeSupplier}|${r.kategori}|${r.warna}`) ?? null }));
  const needNewId = resolved.filter((r) => !r.id);
  const newIds = await Promise.all(needNewId.map(() => nextReadableId("HKAIN")));
  let idx = 0;
  const payload = resolved.map(({ row, id }) => ({
    id: id ?? newIds[idx++],
    kode_supplier: row.kodeSupplier,
    nama_supplier: row.namaSupplier,
    kategori: row.kategori,
    warna: row.warna,
    harga_per_kg: row.hargaPerKg,
  }));
  const updated = resolved.filter((r) => r.id).length;
  const inserted = payload.length - updated;
  const BATCH_SIZE = 500;
  for (let i = 0; i < payload.length; i += BATCH_SIZE) {
    const chunk = payload.slice(i, i + BATCH_SIZE);
    const { error } = await db.from("harga_kain").upsert(chunk, { onConflict: "id" });
    if (error) throw new Error(`Gagal menyimpan baris ${i + 1}-${i + chunk.length}: ${error.message}`);
  }
  return { inserted, updated, total: payload.length };
}

// Master Data "Harga RIB" (per supplier + warna, migration 0037) -- pola sama seperti Harga Kain.
export async function addHargaRibRowAction(data: Omit<HargaRibRow, "id">): Promise<void> {
  await requireMasterDataRole();
  const id = await nextReadableId("HRIB");
  const { error } = await supabaseServer()
    .from("harga_rib")
    .insert({ id, kode_supplier: data.kodeSupplier, nama_supplier: data.namaSupplier, warna: data.warna, harga_per_kg: data.hargaPerKg });
  if (error) throw new Error(error.message);
}
export async function updateHargaRibRowAction(id: string, patch: Partial<HargaRibRow>): Promise<void> {
  await requireMasterDataRole();
  const p: Record<string, unknown> = {};
  if (patch.kodeSupplier !== undefined) p.kode_supplier = patch.kodeSupplier;
  if (patch.namaSupplier !== undefined) p.nama_supplier = patch.namaSupplier;
  if (patch.warna !== undefined) p.warna = patch.warna;
  if (patch.hargaPerKg !== undefined) p.harga_per_kg = patch.hargaPerKg;
  const { error } = await supabaseServer().from("harga_rib").update(p).eq("id", id);
  if (error) throw new Error(error.message);
}
export async function deleteHargaRibRowAction(id: string): Promise<void> {
  await requireMasterDataRole();
  const { error } = await supabaseServer().from("harga_rib").delete().eq("id", id);
  if (error) throw new Error(error.message);
}

// Master Data "Harga FOB" (per vendor produksi + item, migration 0058) -- pola sama seperti Harga RIB.
export async function addHargaFobRowAction(data: Omit<HargaFobRow, "id">): Promise<void> {
  await requireMasterDataRole();
  const id = await nextReadableId("HFOB");
  const { error } = await supabaseServer()
    .from("harga_fob")
    .insert({ id, vendor_produksi: data.vendorProduksi, item: data.item, harga_per_pcs: data.hargaPerPcs });
  if (error) throw new Error(error.message);
}
export async function updateHargaFobRowAction(id: string, patch: Partial<HargaFobRow>): Promise<void> {
  await requireMasterDataRole();
  const p: Record<string, unknown> = {};
  if (patch.vendorProduksi !== undefined) p.vendor_produksi = patch.vendorProduksi;
  if (patch.item !== undefined) p.item = patch.item;
  if (patch.hargaPerPcs !== undefined) p.harga_per_pcs = patch.hargaPerPcs;
  const { error } = await supabaseServer().from("harga_fob").update(p).eq("id", id);
  if (error) throw new Error(error.message);
}
export async function deleteHargaFobRowAction(id: string): Promise<void> {
  await requireMasterDataRole();
  const { error } = await supabaseServer().from("harga_fob").delete().eq("id", id);
  if (error) throw new Error(error.message);
}

// Master Data "Harga Kerah/Manset per Supplier" (migration 0038) -- satu baris per supplier.
export async function addHargaKerahMansetRowAction(data: Omit<HargaKerahMansetRow, "id">): Promise<void> {
  await requireMasterDataRole();
  const id = await nextReadableId("HKM");
  const { error } = await supabaseServer()
    .from("harga_kerah_manset")
    .insert({ id, kode_supplier: data.kodeSupplier, nama_supplier: data.namaSupplier, harga_kerah_per_kg: data.hargaKerahPerKg, harga_manset_per_kg: data.hargaMansetPerKg });
  if (error) throw new Error(error.message);
}
export async function updateHargaKerahMansetRowAction(id: string, patch: Partial<HargaKerahMansetRow>): Promise<void> {
  await requireMasterDataRole();
  const p: Record<string, unknown> = {};
  if (patch.kodeSupplier !== undefined) p.kode_supplier = patch.kodeSupplier;
  if (patch.namaSupplier !== undefined) p.nama_supplier = patch.namaSupplier;
  if (patch.hargaKerahPerKg !== undefined) p.harga_kerah_per_kg = patch.hargaKerahPerKg;
  if (patch.hargaMansetPerKg !== undefined) p.harga_manset_per_kg = patch.hargaMansetPerKg;
  const { error } = await supabaseServer().from("harga_kerah_manset").update(p).eq("id", id);
  if (error) throw new Error(error.message);
}
export async function deleteHargaKerahMansetRowAction(id: string): Promise<void> {
  await requireMasterDataRole();
  const { error } = await supabaseServer().from("harga_kerah_manset").delete().eq("id", id);
  if (error) throw new Error(error.message);
}

// Master Data "Supplier Kain" (migration 0042) -- daftar pilihan dropdown Harga Kain/Kain PKS,
// dipakai bersama (owner 2026-09-16). Cuma add/delete (tidak ada "update" -- kalau nama salah
// ketik, hapus lalu tambah baris baru; baris harga_kain/harga_kain_pks lama TIDAK ikut berubah
// otomatis karena kode_supplier/nama_supplier di situ tetap string bebas, bukan foreign key).
export async function addMaterialSupplierAction(nama: string): Promise<void> {
  await requireMasterDataRole();
  const trimmedNama = nama.trim();
  if (!trimmedNama) throw new Error("Nama supplier wajib diisi.");
  const id = await nextReadableId("MSUP");
  const { error } = await supabaseServer().from("material_suppliers").insert({ id, nama: trimmedNama });
  if (error) throw new Error(error.message);
}
export async function deleteMaterialSupplierAction(id: string): Promise<void> {
  await requireMasterDataRole();
  const { error } = await supabaseServer().from("material_suppliers").delete().eq("id", id);
  if (error) throw new Error(error.message);
}

// Edit/Hapus Vendor Produksi dari Master Data Procurement (owner 2026-09-24: "ada juga action edit
// atau hapus untuk yang di master data vendor produksi") -- tabel `vendors_produksi` sebelumnya
// READ-ONLY di panel ini (lihat catatan lama di vendor-supplier-panel.tsx, akun vendor dikelola
// lewat login vendor sendiri). Dua action baru ini SENGAJA cuma menyentuh 3 kolom non-rahasia
// (name/kategori/base_capacity) -- TIDAK PERNAH menyentuh password_hash/kredensial login vendor.
// Hapus dibiarkan mengandalkan FK constraint biasa (references vendors_produksi(id) di banyak
// tabel transaksi, migration 0001) -- Postgres otomatis menolak hapus vendor yang masih punya
// data terkait (PO Maklon/pengiriman/invoice/dll), pesannya diperjelas di bawah.
export async function updateVendorProduksiMasterAction(id: string, patch: { name?: string; kategori?: string; weeklyCapacity?: number }): Promise<void> {
  await requireMasterDataRole();
  const p: Record<string, unknown> = {};
  if (patch.name !== undefined) {
    const trimmed = patch.name.trim();
    if (!trimmed) throw new Error("Nama vendor produksi wajib diisi.");
    p.name = trimmed;
  }
  if (patch.kategori !== undefined) p.kategori = patch.kategori.trim() || null;
  if (patch.weeklyCapacity !== undefined) p.base_capacity = patch.weeklyCapacity;
  const { error } = await supabaseServer().from("vendors_produksi").update(p).eq("id", id);
  if (error) throw new Error(error.message);
}
/** Rekening tujuan pembayaran vendor produksi (migration 0085) untuk Proposal Pembayaran. */
export type VendorBankAccount = { bankName: string; accountNo: string; accountName: string };
const BANK_COLUMN_MISSING = "Jalankan migration 0085 (kolom rekening di vendors_produksi) di Supabase dulu.";

/** Daftar rekening semua vendor produksi (id vendor -> rekening). Hanya Procurement/Finance/Sysadmin; tidak ikut snapshot. */
export async function listVendorBankAccountsAction(): Promise<ActionResult<Record<string, VendorBankAccount>>> {
  return toActionResult(async () => {
    const session = await requireSession();
    if (!session.internalRoles.some((r) => r === "procurement" || r === "finance" || r === "sysadmin")) throw new Error("Forbidden: rekening vendor hanya untuk Procurement/Finance.");
    const { data, error } = await supabaseServer().from("vendors_produksi").select("id,bank_name,bank_account_no,bank_account_name");
    if (error) throw new Error(error.message.includes("bank_") ? BANK_COLUMN_MISSING : error.message);
    const out: Record<string, VendorBankAccount> = {};
    for (const r of data ?? []) out[r.id] = { bankName: r.bank_name ?? "", accountNo: r.bank_account_no ?? "", accountName: r.bank_account_name ?? "" };
    return out;
  });
}

export async function updateVendorBankAccountAction(id: string, acct: VendorBankAccount): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireMasterDataRole();
    const { error } = await supabaseServer()
      .from("vendors_produksi")
      .update({ bank_name: acct.bankName.trim() || null, bank_account_no: acct.accountNo.trim() || null, bank_account_name: acct.accountName.trim() || null })
      .eq("id", id);
    if (error) throw new Error(error.message.includes("bank_") ? BANK_COLUMN_MISSING : error.message);
  });
}

export async function deleteVendorProduksiMasterAction(id: string): Promise<void> {
  await requireMasterDataRole();
  const { error } = await supabaseServer().from("vendors_produksi").delete().eq("id", id);
  if (error) throw new Error(error.message.includes("foreign key") ? "Vendor produksi ini masih punya data terkait (PO Maklon/pengiriman/invoice/dll) -- tidak bisa dihapus." : error.message);
}

export async function addHargaKainPksRowAction(data: Omit<HargaKainPksRow, "id">): Promise<void> {
  await requireMasterDataRole();
  const id = await nextReadableId("HKPKS");
  const { error } = await supabaseServer()
    .from("harga_kain_pks")
    .insert({
      id,
      kode_supplier: data.kodeSupplier,
      kategori: data.kategori,
      warna: data.warna,
      satuan: data.satuan,
      tonase_min: data.tonaseMin ?? null,
      tonase_max: data.tonaseMax ?? null,
      harga_per_kg: data.hargaPerKg,
    });
  if (error) throw new Error(error.message);
}
export async function updateHargaKainPksRowAction(id: string, patch: Partial<HargaKainPksRow>): Promise<void> {
  await requireMasterDataRole();
  const p: Record<string, unknown> = {};
  if (patch.kodeSupplier !== undefined) p.kode_supplier = patch.kodeSupplier;
  if (patch.kategori !== undefined) p.kategori = patch.kategori;
  if (patch.warna !== undefined) p.warna = patch.warna;
  if (patch.satuan !== undefined) p.satuan = patch.satuan;
  if (patch.tonaseMin !== undefined) p.tonase_min = patch.tonaseMin;
  if (patch.tonaseMax !== undefined) p.tonase_max = patch.tonaseMax;
  if (patch.hargaPerKg !== undefined) p.harga_per_kg = patch.hargaPerKg;
  const { error } = await supabaseServer().from("harga_kain_pks").update(p).eq("id", id);
  if (error) throw new Error(error.message);
}
export async function deleteHargaKainPksRowAction(id: string): Promise<void> {
  await requireMasterDataRole();
  const { error } = await supabaseServer().from("harga_kain_pks").delete().eq("id", id);
  if (error) throw new Error(error.message);
}

export async function addEntitasAction(nama: string): Promise<void> {
  await requireMasterDataRole();
  const id = await nextReadableId("ENT");
  const { error } = await supabaseServer().from("entitas").insert({ id, nama });
  if (error) throw new Error(error.message);
}
export async function updateEntitasAction(id: string, nama: string): Promise<void> {
  await requireMasterDataRole();
  const { error } = await supabaseServer().from("entitas").update({ nama }).eq("id", id);
  if (error) throw new Error(error.message);
}
export async function deleteEntitasAction(id: string): Promise<void> {
  await requireMasterDataRole();
  const { error } = await supabaseServer().from("entitas").delete().eq("id", id);
  if (error) throw new Error(error.message);
}

export async function addSupplierAction(nama: string): Promise<void> {
  await requireMasterDataRole();
  const id = await nextReadableId("SUP");
  const { error } = await supabaseServer().from("suppliers").insert({ id, nama });
  if (error) throw new Error(error.message);
}
export async function updateSupplierAction(id: string, nama: string): Promise<void> {
  await requireMasterDataRole();
  const { error } = await supabaseServer().from("suppliers").update({ nama }).eq("id", id);
  if (error) throw new Error(error.message);
}
export async function deleteSupplierAction(id: string): Promise<void> {
  await requireMasterDataRole();
  const { error } = await supabaseServer().from("suppliers").delete().eq("id", id);
  if (error) throw new Error(error.message);
}
export async function replaceSupplierAction(rows: SupplierRow[]): Promise<void> {
  await requireMasterDataRole();
  const db = supabaseServer();
  const del = await db.from("suppliers").delete().neq("id", "");
  if (del.error) throw new Error(del.error.message);
  if (rows.length === 0) return;
  const ids = await Promise.all(rows.map(() => nextReadableId("SUP")));
  const { error } = await db.from("suppliers").insert(rows.map((r, i) => ({ id: ids[i], nama: r.nama })));
  if (error) throw new Error(error.message);
}

// Master Data "Ekspedisi" (tarif ongkir flat per kg, DIPAKAI LIVE, lihat masterData.ts) -- tanpa
// replaceXAction (tidak ada import Google Sheets untuk tabel ini, lihat spec).
// Revisi 2026-09-17: dulu insert placeholder (nama = id sendiri, lihat catatan lama) karena baris
// dibuat KOSONG dulu baru diisi lewat "Edit" -- sekarang nama asli sudah wajib diisi di modal form
// SEBELUM baris ini pernah dipanggil, jadi tidak ada lagi risiko 2 baris kosong bentrok constraint
// unique(nama).
export async function addEkspedisiRateAction(data: Omit<EkspedisiRateRow, "id">): Promise<void> {
  await requireMasterDataRole();
  const id = await nextReadableId("EKS");
  const { error } = await supabaseServer().from("ekspedisi_rates").insert({ id, nama: data.nama, price_per_kg: data.pricePerKg });
  if (error) throw new Error(error.message);
}
export async function updateEkspedisiRateAction(id: string, patch: Partial<EkspedisiRateRow>): Promise<void> {
  await requireMasterDataRole();
  const p: Record<string, unknown> = {};
  if (patch.nama !== undefined) p.nama = patch.nama;
  if (patch.pricePerKg !== undefined) p.price_per_kg = patch.pricePerKg;
  const { error } = await supabaseServer().from("ekspedisi_rates").update(p).eq("id", id);
  if (error) throw new Error(error.message);
}
export async function deleteEkspedisiRateAction(id: string): Promise<void> {
  await requireMasterDataRole();
  const { error } = await supabaseServer().from("ekspedisi_rates").delete().eq("id", id);
  if (error) throw new Error(error.message);
}

// Master Data "Kerah/Manset" (konversi pcs->kg + harga/kg, GLOBAL, migration 0036) -- SELALU
// PERSIS 2 baris (KERAH & MANSET), tidak ada add/delete, cuma update.
export async function updateKerahMansetSettingAction(kind: "KERAH" | "MANSET" | "RIB", patch: Partial<Pick<KerahMansetSettingRow, "kgPerPcs" | "hargaPerKg">>): Promise<void> {
  await requireMasterDataRole();
  const p: Record<string, unknown> = {};
  if (patch.kgPerPcs !== undefined) p.kg_per_pcs = patch.kgPerPcs;
  if (patch.hargaPerKg !== undefined) p.harga_per_kg = patch.hargaPerKg;
  const { error } = await supabaseServer().from("kerah_manset_settings").update(p).eq("kind", kind);
  if (error) throw new Error(error.message);
}

// Master Data "SKU (Harga Jual per Item)" (migration 0035 seed awal, 0043 dibikin live) -- dipakai
// LIVE oleh sellingPriceFor (lib/mrp/derive.ts, kolom "% HPP" di Laporan HPP) DAN oleh RPC
// wms_resi_snapshot/wms_master_sku_snapshot (integrasi WMS, migration 0039/0043) -- SKU di sini
// yang dicocokkan WMS ke katalog Master SKU-nya sendiri. `updated_at` di-set manual di sini
// (bukan trigger Postgres -- tidak ada pola trigger updated_at lain di codebase ini) supaya
// wms_master_sku_snapshot bisa deteksi baris yang berubah lewat snapshotId-nya.
export async function addItemSellingPriceRowAction(data: Omit<ItemSellingPriceRow, "id">): Promise<void> {
  await requirePpicRole();
  const id = await nextReadableId("HJ");
  const { error } = await supabaseServer()
    .from("item_selling_prices")
    .insert({
      id,
      kategori: data.kategori,
      sku: data.sku,
      item_name: data.itemName,
      warna: data.warna,
      lengan: data.lengan,
      size: data.size,
      price: data.price,
      updated_at: new Date().toISOString(),
    });
  if (error) throw new Error(error.message);
}
export async function updateItemSellingPriceRowAction(id: string, patch: Partial<ItemSellingPriceRow>): Promise<void> {
  await requirePpicRole();
  const p: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (patch.kategori !== undefined) p.kategori = patch.kategori;
  if (patch.sku !== undefined) p.sku = patch.sku;
  if (patch.itemName !== undefined) p.item_name = patch.itemName;
  if (patch.warna !== undefined) p.warna = patch.warna;
  if (patch.lengan !== undefined) p.lengan = patch.lengan;
  if (patch.size !== undefined) p.size = patch.size;
  if (patch.price !== undefined) p.price = patch.price;
  const { error } = await supabaseServer().from("item_selling_prices").update(p).eq("id", id);
  if (error) throw new Error(error.message);
}
export async function deleteItemSellingPriceRowAction(id: string): Promise<void> {
  await requirePpicRole();
  const { error } = await supabaseServer().from("item_selling_prices").delete().eq("id", id);
  if (error) throw new Error(error.message);
}

export type SkuImportInputRow = { kategori: string; sku: string | null; itemName: string; warna: string; lengan: Lengan; size: string; price: number };
export type SkuImportSummary = { inserted: number; updated: number; total: number };

/** Import massal Master Data SKU dari popup "Import Data" (owner 2026-09-24) -- UPSERT, BUKAN
 *  replace-all (tidak ada jalur yang menghapus seluruh tabel master): baris yang
 *  sudah pernah disimpan lewat "+ Tambah SKU" satu-satu TIDAK ikut terhapus cuma karena ada import
 *  massal berikutnya. Kecocokan baris lama vs baru: SKU dulu kalau ada isinya, kalau tidak baru
 *  kombinasi warna+lengan+size -- ketemu berarti UPDATE baris itu (kategori/nama/harga bisa
 *  berubah), tidak ketemu berarti INSERT baris baru. Dikelompokkan per BATCH_SIZE supaya request
 *  ke Postgres tidak sekali kirim ribuan baris (import referensi owner: 2139 baris). */
export async function bulkUpsertItemSellingPricesAction(rows: SkuImportInputRow[]): Promise<ActionResult<SkuImportSummary>> {
  return toActionResult(() => bulkUpsertItemSellingPricesImpl(rows));
}
async function bulkUpsertItemSellingPricesImpl(rows: SkuImportInputRow[]): Promise<SkuImportSummary> {
  await requirePpicRole();
  if (rows.length === 0) return { inserted: 0, updated: 0, total: 0 };
  const db = supabaseServer();
  const { data: existing, error: fetchErr } = await db.from("item_selling_prices").select("id,sku,warna,lengan,size");
  if (fetchErr) throw new Error(fetchErr.message);
  const bySku = new Map<string, string>();
  const byWls = new Map<string, string>();
  for (const r of existing ?? []) {
    if (r.sku && String(r.sku).trim()) bySku.set(String(r.sku).trim(), r.id);
    byWls.set(`${r.warna}|${r.lengan}|${r.size}`, r.id);
  }
  const resolved = rows.map((r) => {
    const skuKey = r.sku?.trim();
    const existingId = (skuKey && bySku.get(skuKey)) || byWls.get(`${r.warna}|${r.lengan}|${r.size}`) || null;
    return { row: r, id: existingId };
  });
  const needNewId = resolved.filter((r) => !r.id);
  const newIds = await Promise.all(needNewId.map(() => nextReadableId("HJ")));
  let idx = 0;
  const nowIso = new Date().toISOString();
  const payload = resolved.map(({ row, id }) => ({
    id: id ?? newIds[idx++],
    kategori: row.kategori,
    sku: row.sku,
    item_name: row.itemName,
    warna: row.warna,
    lengan: row.lengan,
    size: row.size,
    price: row.price,
    updated_at: nowIso,
  }));
  const updated = resolved.filter((r) => r.id).length;
  const inserted = payload.length - updated;
  const BATCH_SIZE = 500;
  for (let i = 0; i < payload.length; i += BATCH_SIZE) {
    const chunk = payload.slice(i, i + BATCH_SIZE);
    const { error } = await db.from("item_selling_prices").upsert(chunk, { onConflict: "id" });
    if (error) throw new Error(`Gagal menyimpan baris ${i + 1}-${i + chunk.length}: ${error.message}`);
  }
  return { inserted, updated, total: payload.length };
}

// Master Data "Alias Warna" (migration 0051) -- lihat catatan lengkap di WarnaAliasRow (masterData.ts).
// Milik PPIC juga (sumber & tujuan pemetaan sama-sama data PPIC), jadi role guard sama dengan SKU.
export async function addWarnaAliasAction(data: Omit<WarnaAliasRow, "id">): Promise<void> {
  await requirePpicRole();
  const mrpWarna = data.mrpWarna.trim();
  const skuWarna = data.skuWarna.trim();
  if (!mrpWarna || !skuWarna) throw new Error("Nama di MRP dan Nama di SKU wajib diisi.");
  const id = await nextReadableId("WAL");
  const { error } = await supabaseServer()
    .from("warna_aliases")
    .insert({ id, mrp_warna: mrpWarna, sku_warna: skuWarna, catatan: data.catatan?.trim() || null });
  if (error) throw new Error(error.message.includes("duplicate key") ? `Nama MRP "${mrpWarna}" sudah punya alias -- edit baris yang ada, bukan tambah baru.` : error.message);
}
export async function updateWarnaAliasAction(id: string, patch: Partial<WarnaAliasRow>): Promise<void> {
  await requirePpicRole();
  const p: Record<string, unknown> = {};
  if (patch.mrpWarna !== undefined) p.mrp_warna = patch.mrpWarna.trim();
  if (patch.skuWarna !== undefined) p.sku_warna = patch.skuWarna.trim();
  if (patch.catatan !== undefined) p.catatan = patch.catatan?.trim() || null;
  const { error } = await supabaseServer().from("warna_aliases").update(p).eq("id", id);
  if (error) throw new Error(error.message.includes("duplicate key") ? `Nama MRP "${patch.mrpWarna}" sudah punya alias di baris lain.` : error.message);
}
export async function deleteWarnaAliasAction(id: string): Promise<void> {
  await requirePpicRole();
  const { error } = await supabaseServer().from("warna_aliases").delete().eq("id", id);
  if (error) throw new Error(error.message);
}

export type WarnaAliasImportInputRow = { mrpWarna: string; skuWarna: string; catatan?: string };

/** Import massal Mapping Warna dari popup "Import Data" (owner 2026-09-24) -- UPSERT by
 *  `mrpWarna` (kolom `mrp_warna` UNIQUE di DB, lihat migration 0051), pola sama persis dengan
 *  bulkUpsertItemSellingPricesAction. */
export async function bulkUpsertWarnaAliasesAction(rows: WarnaAliasImportInputRow[]): Promise<ActionResult<SkuImportSummary>> {
  return toActionResult(() => bulkUpsertWarnaAliasesImpl(rows));
}
async function bulkUpsertWarnaAliasesImpl(rows: WarnaAliasImportInputRow[]): Promise<SkuImportSummary> {
  await requirePpicRole();
  if (rows.length === 0) return { inserted: 0, updated: 0, total: 0 };
  const db = supabaseServer();
  const { data: existing, error: fetchErr } = await db.from("warna_aliases").select("id,mrp_warna");
  if (fetchErr) throw new Error(fetchErr.message);
  const byMrpWarna = new Map<string, string>();
  for (const r of existing ?? []) byMrpWarna.set(r.mrp_warna, r.id);
  const resolved = rows.map((r) => ({ row: r, id: byMrpWarna.get(r.mrpWarna) ?? null }));
  const needNewId = resolved.filter((r) => !r.id);
  const newIds = await Promise.all(needNewId.map(() => nextReadableId("WAL")));
  let idx = 0;
  const payload = resolved.map(({ row, id }) => ({
    id: id ?? newIds[idx++],
    mrp_warna: row.mrpWarna,
    sku_warna: row.skuWarna,
    catatan: row.catatan?.trim() || null,
  }));
  const updated = resolved.filter((r) => r.id).length;
  const inserted = payload.length - updated;
  const BATCH_SIZE = 500;
  for (let i = 0; i < payload.length; i += BATCH_SIZE) {
    const chunk = payload.slice(i, i + BATCH_SIZE);
    const { error } = await db.from("warna_aliases").upsert(chunk, { onConflict: "id" });
    if (error) throw new Error(`Gagal menyimpan baris ${i + 1}-${i + chunk.length}: ${error.message}`);
  }
  return { inserted, updated, total: payload.length };
}

// Master Data "App Settings" -- tabel generik key/value boolean (migration 0052, owner 2026-09-24:
// "disable saja juga untuk yang di master data. hide saja (tapi bisa diaktifkan kembali melalui
// erp untuk master datanya)") -- dipakai PERTAMA untuk toggle visibilitas tab "Harga Kain PKS" di
// Master Data Procurement (lihat app/procurement/master-data/page.tsx), TANPA perlu deploy kode
// baru untuk menampilkannya lagi. Key lain di masa depan bisa reuse tabel & action yang sama.
export async function getAppSettingAction(key: string): Promise<ActionResult<boolean | null>> {
  return toActionResult(() => getAppSettingImpl(key));
}
async function getAppSettingImpl(key: string): Promise<boolean | null> {
  await requireSession();
  const { data, error } = await supabaseServer().from("app_settings").select("value").eq("key", key).maybeSingle();
  if (error) throw new Error(error.message);
  return data?.value ?? null;
}
/** Revisi 2026-09-30 (owner: "toleransi ditambahkan di master data SCM ... berlaku di semua vendor produksi"):
 *  ubah toleransi selisih berat (%) antara berat kotor invoice dan berat bersih hasil timbang vendor --
 *  HANYA role SCM. Satu angka untuk SEMUA vendor produksi; langsung dipakai vendor saat menginput berat bersih
 *  (UI Cutting) dan ditegakkan server (receiveRawMaterialRollAction). Disimpan di app_number_settings
 *  (migration 0061). Dicatat ke internal_action_log (siapa yang mengubah) + notifikasi ke Procurement & semua
 *  vendor. PERHATIAN: klaim selisih berat diturunkan LIVE dari berat tersimpan vs toleransi ini, jadi mengubah
 *  angka memengaruhi roll yang SUDAH ditimbang -- halaman Master Data SCM menampilkan simulasi dampaknya dan
 *  memblokir kalau ada klaim yang sedang diproses akan berubah status. */
export async function setWeightTolerancePctAction(pct: number): Promise<ActionResult<{ pct: number }>> {
  return toActionResult(async () => {
    const actor = await requireInternalRoleWithActor("scm", "update");
    if (!Number.isFinite(pct)) throw new Error("Toleransi harus berupa angka.");
    const value = Math.round(pct * 100) / 100;
    if (value < 0 || value > 50) throw new Error("Toleransi harus antara 0% dan 50%.");
    const db = supabaseServer();
    const { data: old } = await db.from("app_number_settings").select("value").eq("key", WEIGHT_TOLERANCE_KEY).maybeSingle();
    const previous = old ? Number(old.value) : DEFAULT_WEIGHT_TOLERANCE_PCT;
    const { error } = await db
      .from("app_number_settings")
      .upsert({ key: WEIGHT_TOLERANCE_KEY, value, updated_at: new Date().toISOString(), updated_by: actor.actorName }, { onConflict: "key" });
    if (error) {
      if (/app_number_settings|relation|does not exist|schema cache/i.test(error.message)) {
        throw new Error("Tabel pengaturan belum ada di database -- jalankan migration 0061_weight_tolerance_setting.sql di Supabase SQL Editor dulu.");
      }
      throw new Error(error.message);
    }
    await loadWeightTolerancePct();
    await logInternalAction(actor, `Ubah toleransi selisih berat ${previous}% -> ${value}%`, "app_number_settings", WEIGHT_TOLERANCE_KEY);
    if (value !== previous) {
      await insertNotification(
        notif(`Toleransi selisih berat diubah SCM dari ${previous}% menjadi ${value}% -- berlaku untuk semua vendor produksi (berat bersih lebih ringan dari ${value}% berat kotor = klaim).`, ["procurement", "vendorMaklon"])
      );
    }
    return { pct: value };
  });
}

export async function setAppSettingAction(key: string, value: boolean): Promise<ActionResult<void>> {
  return toActionResult(() => setAppSettingImpl(key, value));
}
async function setAppSettingImpl(key: string, value: boolean): Promise<void> {
  await requireMasterDataRole();
  const { error } = await supabaseServer().from("app_settings").upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: "key" });
  if (error) throw new Error(error.message);
}

// =========================================================================
// Migrasi Data Awal Konveksi Makassar (owner 2026-09-25)
// =========================================================================
// Memasukkan pekerjaan yang MASIH BERJALAN dari catatan manual langsung di tahap terakhirnya
// (A di gudang / B sudah dipotong / C sudah jadi FG / D sudah dikirim belum diinvoice), TANPA
// mengulang siklus PPIC -> SCM -> Procurement -> Finance. Tiap No MRP di file menjadi 1 MRP yang
// langkah-langkah awalnya sudah ditandai selesai (approval, PO terkirim & disetujui) supaya tidak ada
// tugas menggantung; bahan dicatat lewat 1 PO Material + invoice bertanda supplier "MIGRASI"
// (MIGRASI_SUPPLIER -- disaring dari layar Finance, tidak ada tagihan). Selebihnya memakai tabel &
// alur yang SAMA dengan siklus normal, jadi Cutting/Final/Pengiriman/HPP/monitoring langsung
// membacanya. Tanggal langkah awal = tanggal impor (bukan tanggal aslinya).

export type MigrationImportResult = {
  created: { mrpId: string; rolls: number; batches: number; kolis: number }[];
  summary: MigrationImportSummary;
};

export async function importMigrationAction(mrps: MigrationMrp[]): Promise<ActionResult<MigrationImportResult>> {
  return toActionResult(() => importMigrationImpl(mrps));
}

async function importMigrationImpl(mrps: MigrationMrp[]): Promise<MigrationImportResult> {
  requireInternalRole(await requireSession(), "ppic", "create");
  if (mrps.length === 0) throw new Error("Tidak ada MRP untuk diimpor.");
  const db = supabaseServer();

  // ---- Validasi global (sebelum menulis apa pun) ----
  const ids = mrps.map((m) => m.mrpId.trim());
  if (ids.some((id) => !id)) throw new Error("Ada No MRP yang kosong.");
  if (new Set(ids).size !== ids.length) throw new Error("Ada No MRP yang dobel di data yang dikirim.");
  const { data: existingMrp, error: exErr } = await db.from("mrp").select("id").in("id", ids);
  if (exErr) throw new Error(exErr.message);
  if ((existingMrp ?? []).length > 0) throw new Error(`No MRP sudah ada di ERP: ${(existingMrp ?? []).map((r) => r.id).join(", ")}. Pakai nomor lain (mis. MRP-MIG-001).`);

  // Tahap G (menunggu Good Receive) belum punya kode roll -- vendor mengisinya saat Good Receive.
  const allCodes = mrps.flatMap((m) => m.rolls.filter((r) => r.tahap !== "G").map((r) => r.codeRoll.trim()));
  if (allCodes.some((c) => !c)) throw new Error("Ada roll (selain tahap G) tanpa kode roll.");
  if (new Set(allCodes).size !== allCodes.length) throw new Error("Ada kode roll yang dobel di data yang dikirim.");
  const { data: existingRolls, error: codeErr } = await db.from("raw_material_invoice_rolls").select("code_roll").in("code_roll", allCodes);
  if (codeErr) throw new Error(codeErr.message);
  if ((existingRolls ?? []).length > 0) throw new Error(`Kode roll sudah dipakai di ERP: ${(existingRolls ?? []).map((r) => r.code_roll).join(", ")}.`);

  const { data: vendorRow } = await db.from("vendors_produksi").select("id").eq("id", MIGRASI_VENDOR_ID).maybeSingle();
  if (!vendorRow) throw new Error(`Vendor produksi ${MIGRASI_VENDOR_ID} (Konveksi Makassar) tidak ditemukan.`);

  for (const m of mrps) {
    if (m.lines.length === 0) throw new Error(`${m.mrpId}: tidak punya baris warna.`);
    for (const l of m.lines) {
      const count = m.rolls.filter((r) => r.warna === l.warna && r.lengan === l.lengan).length;
      if (count === 0) throw new Error(`${m.mrpId}: ${l.warna} · ${l.lengan} belum punya roll.`);
      if (Object.values(l.sizes).reduce((a, b) => a + b, 0) <= 0) throw new Error(`${m.mrpId}: ${l.warna} · ${l.lengan} belum punya rencana pcs.`);
    }
    for (const r of m.rolls) {
      if (!m.lines.some((l) => l.warna === r.warna && l.lengan === r.lengan)) throw new Error(`${m.mrpId}: roll ${r.codeRoll} tidak cocok dengan baris warna/lengan manapun.`);
      if (!(r.grossKg > 0) || !(r.hargaPerKg > 0)) throw new Error(`${m.mrpId}: roll ${r.codeRoll} wajib punya berat dan harga per kg.`);
      if (r.tahap !== "A" && r.tahap !== "G" && (!r.cutting || !r.cutting.restingAt || !(r.cutting.netKg > 0))) throw new Error(`${m.mrpId}: roll ${r.codeRoll} (tahap ${r.tahap}) wajib punya data resting & berat bersih.`);
      if ((r.tahap === "C" || r.tahap === "D") && !r.fg) throw new Error(`${m.mrpId}: roll ${r.codeRoll} (tahap ${r.tahap}) wajib punya data FG.`);
      if (r.tahap === "D" && !r.ship) throw new Error(`${m.mrpId}: roll ${r.codeRoll} (tahap D) wajib punya data pengiriman.`);
    }
  }

  const hargaMaklonRes = await db.from("harga_maklon").select("*");
  const hargaMaklon: HargaMaklonRow[] = (hargaMaklonRes.data ?? []).map((r) => ({
    id: r.id,
    kodeVendor: r.kode_vendor,
    namaVendor: r.nama_vendor,
    tipeLengan: r.tipe_lengan,
    jenisHarga: r.jenis_harga,
    kapasitasMin: r.kapasitas_min ?? undefined,
    kapasitasMax: r.kapasitas_max ?? undefined,
    harga: Number(r.harga),
  }));
  // Entitas tidak diisi sistem (owner 2026-12-10): Finance memilihnya di Payment untuk PV yang belum dibayar.
  const entity: string | null = null;

  const created: MigrationImportResult["created"] = [];
  for (const m of mrps) {
    try {
      created.push(await createMigrationMrp(db, m, hargaMaklon, entity));
    } catch (err) {
      // Hapus MRP setengah jadi ini -- semua tabel turunan ikut terhapus lewat ON DELETE CASCADE.
      await db.from("mrp").delete().eq("id", m.mrpId);
      const done = created.length > 0 ? ` (MRP yang sudah berhasil tersimpan: ${created.map((c) => c.mrpId).join(", ")})` : "";
      throw new Error(`${m.mrpId}: ${err instanceof Error ? err.message : String(err)}${done}`);
    }
  }
  return {
    created,
    summary: {
      mrpCount: created.length,
      lineCount: mrps.reduce((s, m) => s + m.lines.length, 0),
      rollCount: created.reduce((s, c) => s + c.rolls, 0),
      batchCount: created.reduce((s, c) => s + c.batches, 0),
      koliCount: created.reduce((s, c) => s + c.kolis, 0),
    },
  };
}

function must(res: { error: { message: string } | null }, what: string) {
  if (res.error) throw new Error(`${what}: ${res.error.message}`);
}

async function createMigrationMrp(db: SupabaseClient, m: MigrationMrp, hargaMaklon: HargaMaklonRow[], entity: string | null): Promise<MigrationImportResult["created"][number]> {
  const vendor = MIGRASI_VENDOR_ID;
  const mrpId = m.mrpId.trim();
  const todayStr = today();
  const nowStr = nowIso();
  const planPcs = (l: MigrationLine) => Object.values(l.sizes).reduce((a, b) => a + b, 0);
  const totalPcs = m.lines.reduce((s, l) => s + planPcs(l), 0);
  const totalRolls = m.rolls.length;

  // ---- MRP + rencana (lengan group, aduan pola, material row) ----
  must(
    await db.from("mrp").insert({
      id: mrpId,
      kategori: m.lines[0].kategori,
      warna: Array.from(new Set(m.lines.map((l) => l.warna))).join(", "),
      target_date: "-",
      live: true,
      qty: totalPcs,
      is_fob: false,
      ppic_approval: "PPIC_APPROVED",
      po_sent: true,
      created_at: todayStr,
      ppic_submitted_at: todayStr,
      ppic_approved_at: todayStr,
      po_sent_at: todayStr,
      po_approved_at: todayStr,
      first_invoice_at: todayStr,
    }),
    "Gagal membuat MRP"
  );

  // Aduan pola: rincian per kode pairing dari sheet Aduan_Pola kalau ada, kalau tidak 1 baris ringkasan
  // (kode "MIGRASI") dengan qty roll = jumlah roll di sheet 2 dan pcs = rencana di sheet 1.
  const sumSizes = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
  const lineInfo = m.lines.map((l, i) => {
    const rolls = m.rolls.filter((r) => r.warna === l.warna && r.lengan === l.lengan);
    const aduanRows =
      l.aduan && l.aduan.length > 0
        ? l.aduan.map((a, ai) => ({ id: `${mrpId}-ad-${i}-${ai}`, kode: a.kode, qtyRoll: a.qtyRoll, sizes: a.sizes, pcs: sumSizes(a.sizes) }))
        : [{ id: `${mrpId}-ad-${i}`, kode: "MIGRASI", qtyRoll: rolls.length, sizes: l.sizes, pcs: planPcs(l) }];
    return { line: l, rolls, lgId: `${mrpId}-mg${i}`, aduanRows, mrId: `${mrpId}-mr${i}`, count: rolls.length, pcs: planPcs(l) };
  });
  const adIdFor = (info: (typeof lineInfo)[number], roll: MigrationRoll): string => {
    if (info.aduanRows.length === 1) return info.aduanRows[0].id;
    const hit = info.aduanRows.find((a) => a.kode === roll.kodePairing);
    if (!hit) throw new Error(`roll ${roll.codeRoll}: Kode Pairing ${roll.kodePairing ?? "(kosong)"} tidak cocok dengan aduan pola ${info.line.warna} · ${info.line.lengan}`);
    return hit.id;
  };

  must(
    await db.from("lengan_groups").insert(
      lineInfo.map((x) => ({ id: x.lgId, mrp_id: mrpId, warna: x.line.warna, lengan: x.line.lengan, total_qty: x.pcs, rib_kg: 0, kerah_kg: 0, manset_kg: 0, roll_estimate: x.count, vendor_default: vendor }))
    ),
    "Gagal membuat lengan group"
  );
  must(
    await db.from("lengan_group_sizes").insert(lineInfo.flatMap((x) => Object.entries(x.line.sizes).map(([size, qty]) => ({ lengan_group_id: x.lgId, size, qty })))),
    "Gagal membuat size lengan group"
  );
  must(
    await db.from("aduan_pola_rows").insert(
      lineInfo.flatMap((x) =>
        x.aduanRows.map((a) => ({ id: a.id, lengan_group_id: x.lgId, mrp_id: mrpId, warna: x.line.warna, lengan: x.line.lengan, kode: a.kode, qty_roll: a.qtyRoll, qty: a.pcs, vendor, rib_allocated_roll: a.qtyRoll }))
      )
    ),
    "Gagal membuat aduan pola"
  );
  must(
    await db.from("aduan_pola_sizes").insert(lineInfo.flatMap((x) => x.aduanRows.flatMap((a) => Object.entries(a.sizes).map(([size, qty]) => ({ aduan_row_id: a.id, size, qty }))))),
    "Gagal membuat size aduan pola"
  );
  must(
    await db.from("material_rows").insert(
      lineInfo.map((x) => ({
        id: x.mrId,
        lengan_group_id: x.lgId,
        mrp_id: mrpId,
        warna: x.line.warna,
        lengan: x.line.lengan,
        qty_roll: x.count,
        rib_kg: 0,
        kerah_kg: 0,
        manset_kg: 0,
        supplier: MIGRASI_SUPPLIER,
        entitas: entity,
        sent_to_po_at: nowStr,
      }))
    ),
    "Gagal membuat baris material"
  );

  // ---- PO Produksi (maklon) -- sudah disetujui & langsung PRODUCTION (bahan sudah di vendor) ----
  const aduanForAmount: AduanPolaRow[] = lineInfo.flatMap((x) =>
    x.aduanRows.map((a) => ({
      id: a.id,
      lenganGroupId: x.lgId,
      warna: x.line.warna,
      lengan: x.line.lengan,
      kode: a.kode,
      qtyRoll: a.qtyRoll,
      sizes: Object.entries(a.sizes).map(([size, qty]) => ({ size, qty })),
      qty: a.pcs,
      vendor,
      ribAllocatedRoll: a.qtyRoll,
    }))
  );
  let maklonAmount = 0;
  try {
    maklonAmount = maklonAmountForVendor(hargaMaklon, vendor, aduanForAmount);
  } catch {
    maklonAmount = 0;
  }
  const maklonPoId = await nextPoDisplayId("maklon_pos", "PO-MKL", [mrpId, vendor]);
  // Ada roll yang masih menunggu Good Receive (tahap G): PO belum boleh langsung PRODUCTION -- vendor
  // memulai produksi sendiri setelah Good Receive (advanceMaklonProductionAction), seperti alur biasa.
  const waitingRolls = m.rolls.filter((r) => r.tahap === "G").length;
  const maklonStatus = waitingRolls === 0 ? "PRODUCTION" : waitingRolls === totalRolls ? "FULL_WAITING_MATERIAL" : "PARTIAL_WAITING_MATERIAL";
  must(
    await db.from("maklon_pos").insert({ id: maklonPoId, mrp_id: mrpId, vendor_produksi: vendor, qty: totalPcs, amount: maklonAmount, entity: "Tigalapan Indonesia", status: maklonStatus, approved: true }),
    "Gagal membuat PO Produksi"
  );

  // ---- PO Material (supplier MIGRASI) + invoice + roll (sudah diterima) ----
  const materialPoId = await nextPoDisplayId("material_pos", "PO-SUP", [mrpId, vendor, MIGRASI_SUPPLIER]);
  const totalAmount = m.rolls.reduce((s, r) => s + r.grossKg * r.hargaPerKg, 0);
  must(
    await db.from("material_pos").insert({
      id: materialPoId,
      mrp_id: mrpId,
      vendor_produksi: vendor,
      supplier: MIGRASI_SUPPLIER,
      warna: Array.from(new Set(m.lines.map((l) => l.warna))).join(", "),
      lengan: m.lines[0].lengan,
      roll_count: totalRolls,
      available_rolls: totalRolls,
      invoiced_rolls: totalRolls,
      amount: totalAmount,
      entity,
      status: "INVOICE",
      approved: true,
      days_since_po: 0,
    }),
    "Gagal membuat PO Material"
  );
  must(await db.from("material_po_color_breakdown").insert(lineInfo.map((x) => ({ material_po_id: materialPoId, warna: x.line.warna, lengan: x.line.lengan, roll_count: x.count, entitas: entity }))), "Gagal membuat rincian PO Material");
  must(await db.from("material_po_invoiced_by_color").insert(lineInfo.map((x) => ({ material_po_id: materialPoId, color_key: `${x.line.warna}|${x.line.lengan}`, invoiced_rolls: x.count }))), "Gagal membuat status invoice PO Material");

  // 1 invoice per warna+lengan+harga/kg (id warna invoice menyimpan SATU harga_per_roll = Rp/kg).
  const groups = new Map<string, MigrationRoll[]>();
  for (const r of m.rolls) {
    const k = `${r.warna}|${r.lengan}|${r.hargaPerKg}|${r.tahap === "G" ? "G" : "R"}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  for (const rolls of groups.values()) {
    const first = rolls[0];
    const waiting = first.tahap === "G";
    const invoiceId = await nextReadableId("INV");
    must(
      await db.from("raw_material_invoices").insert({
        id: invoiceId,
        po_id: materialPoId,
        mrp_id: mrpId,
        vendor_produksi: vendor,
        supplier: MIGRASI_SUPPLIER,
        qty_ready: rolls.length,
        diskon: 0,
        total_biaya: rolls.reduce((s, r) => s + r.grossKg * r.hargaPerKg, 0),
        kode_transaksi: "MIGRASI",
        no_invoice_vendor: null,
        entity,
        // Tahap G: invoice berstatus DELIVERY (sudah dikirim ke vendor, roll belum ditandai diterima) --
        // muncul di Good Receive vendor; sisanya RECEIVING (roll sudah diterima).
        status: waiting ? "DELIVERY" : "RECEIVING",
        destination_vendor: vendor,
        booked_at: todayStr,
        ...(waiting ? { paid_at: todayStr, delivered_at: todayStr } : { received_at: todayStr }),
      }),
      "Gagal membuat invoice bahan"
    );
    const colorId = `${invoiceId}-${first.warna}-${first.lengan}`;
    must(await db.from("raw_material_invoice_colors").insert({ id: colorId, invoice_id: invoiceId, warna: first.warna, lengan: first.lengan, harga_per_roll: first.hargaPerKg }), "Gagal membuat warna invoice");
    must(
      await db.from("raw_material_invoice_rolls").insert(
        rolls.map((r, idx) => ({
          invoice_color_id: colorId,
          roll_index: idx,
          gross_kg: r.grossKg,
          net_kg: r.tahap !== "A" && r.tahap !== "G" && r.cutting ? r.cutting.netKg : null,
          weigh_confirmed_at: r.tahap !== "A" && r.tahap !== "G" ? nowStr : null,
          code_lot: r.codeLot ?? null,
          code_roll: waiting ? null : r.codeRoll.trim(),
          received_at: waiting ? null : todayStr,
        }))
      ),
      "Gagal membuat roll bahan"
    );
  }

  // ---- Batch cutting per roll (tahap B/C/D) + FG (C/D) ----
  const batchIdByCode = new Map<string, string>();
  let batchCount = 0;
  for (const r of m.rolls) {
    if (r.tahap === "A" || r.tahap === "G" || !r.cutting) continue;
    const info = lineInfo.find((x) => x.line.warna === r.warna && x.line.lengan === r.lengan)!;
    const batchId = await nextReadableId("BATCH");
    batchIdByCode.set(r.codeRoll.trim(), batchId);
    const restingIso = `${r.cutting.restingAt}T08:00:00+07:00`;
    const cuttingSizes = Object.entries(r.cutting.sizes).filter(([, q]) => q > 0);
    const cuttingIso = cuttingSizes.length > 0 ? new Date(Date.parse(restingIso) + RESTING_TARGET_MINUTES * 60000).toISOString() : null;
    const fgSizes = Object.entries(r.fg ?? {}).filter(([, q]) => q > 0);
    const closed = r.tahap === "C" || r.tahap === "D";
    must(
      await db.from("production_batches").insert({
        id: batchId,
        mrp_id: mrpId,
        vendor_produksi: vendor,
        aduan_row_id: adIdFor(info, r),
        kode: "MIGRASI",
        warna: r.warna,
        lengan: r.lengan,
        qty_roll: 1,
        gramasi: r.cutting.gramasi ?? null,
        resting_at: restingIso,
        cutting_at: cuttingIso,
        created_at: todayStr,
        code_roll: r.codeRoll.trim(),
        ...(r.cutting.setting ? { setting: r.cutting.setting } : {}),
        ...(closed ? { closed_at: todayStr, fg_logged_snapshot: Object.fromEntries(fgSizes) } : {}),
      }),
      `Gagal membuat batch cutting roll ${r.codeRoll}`
    );
    batchCount++;
    if (cuttingSizes.length > 0) must(await db.from("production_batch_sizes").insert(cuttingSizes.map(([size, qty]) => ({ production_batch_id: batchId, size, qty }))), "Gagal menyimpan hasil potong");
    if (closed && fgSizes.length > 0) {
      must(await db.from("production_batch_fg_sizes").insert(fgSizes.map(([size, qty]) => ({ production_batch_id: batchId, size, qty }))), "Gagal menyimpan hasil FG");
      const resultId = await nextReadableId("PR");
      must(
        await db.from("production_results").insert({
          id: resultId,
          group_key: `${mrpId}|${r.warna}|${r.lengan}`,
          mrp_id: mrpId,
          vendor_produksi: vendor,
          po_id: maklonPoId,
          warna: r.warna,
          lengan: r.lengan,
          kind: "FG",
          recorded_at: nowStr,
          note: `Roll ${r.codeRoll.trim()}`,
        }),
        "Gagal menyimpan riwayat FG"
      );
      must(await db.from("production_result_sizes").insert(fgSizes.map(([size, qty]) => ({ production_result_id: resultId, size, qty }))), "Gagal menyimpan size riwayat FG");
    }
  }

  // ---- Pengiriman (tahap D) -- dikelompokkan per resi + koli ----
  let koliCount = 0;
  const shipped = m.rolls.filter((r) => r.tahap === "D" && r.ship);
  const koliGroups = new Map<string, MigrationRoll[]>();
  for (const r of shipped) {
    const k = `${r.ship!.noResi}||${r.ship!.noKoli}`;
    koliGroups.set(k, [...(koliGroups.get(k) ?? []), r]);
  }
  const resiGroupByResi = new Map<string, string>();
  for (const rolls of koliGroups.values()) {
    const s = rolls[0].ship!;
    let resiGroupId = resiGroupByResi.get(s.noResi);
    if (!resiGroupId) {
      resiGroupId = await nextReadableId("RESI");
      resiGroupByResi.set(s.noResi, resiGroupId);
    }
    const koliId = await nextReadableId("KOLI");
    const berat = Math.max(0, ...rolls.map((r) => r.ship?.beratKoli ?? 0));
    must(
      await db.from("delivery_kolis").insert({
        id: koliId,
        mrp_id: mrpId,
        vendor_produksi: vendor,
        ekspedisi: s.ekspedisi,
        no_koli: s.noKoli,
        berat_koli: berat > 0 ? berat : null,
        delivered_at: s.tanggalKirim,
        created_at: s.tanggalKirim,
        no_resi: s.noResi,
        resi_group_id: resiGroupId,
      }),
      "Gagal membuat koli"
    );
    const items = rolls.flatMap((r) =>
      Object.entries(r.fg ?? {})
        .filter(([, q]) => q > 0)
        .map(([size, qty]) => ({ delivery_koli_id: koliId, warna: r.warna, lengan: r.lengan, size, qty, kind: "FG", usia: null, source_batch_id: batchIdByCode.get(r.codeRoll.trim()) ?? null }))
    );
    if (items.length > 0) must(await db.from("delivery_koli_items").insert(items), "Gagal menyimpan isi koli");
    koliCount++;
  }

  return { mrpId, rolls: totalRolls, batches: batchCount, kolis: koliCount };
}

// =========================================================================
// Matriks Approval PO (migration 0055, owner 2026-09-26 -- lihat lib/mrp/poApproval.ts)
// =========================================================================
// Level 1-4 dari NILAI PO (sebelum dipecah per entitas), berlapis berurutan, MENGGANTIKAN approval
// Finance tunggal untuk PO Material & PO Produksi. PO lama (approval_level kosong) tetap alur lama.
// "Kirim PO ke Finance" (sendPoToFinanceAction) = langkah 1; Level 1 langsung disetujui final.

type PoType = "MATERIAL" | "MAKLON";
const PO_TABLE = { MATERIAL: "material_pos", MAKLON: "maklon_pos" } as const;

/** `levelAmount` (opsional): nilai yang menentukan LEVEL kalau beda dari nilai PO-nya sendiri -- PO Material memakai TOTAL
 *  semua PO satu supplier dalam MRP yang sama (revisi 2026-10-16, mengikuti skema company); PO Produksi tetap per vendor. */
function initialApprovalFields(amount: number, at: string, actorName?: string, levelAmount?: number) {
  return {
    approvalLevel: approvalLevelForAmount(levelAmount ?? amount) as number,
    // actorName = PIC Procurement yang mengajukan (tampil di cetakan PO); opsional supaya pemanggil lain tetap valid.
    approvalLog: [{ step: 1, role: "procurement", action: "APPROVED", at, note: "Diajukan", ...(actorName ? { actorName } : {}) }] as PoApprovalEntry[],
    approvalSubmittedAt: at,
  };
}

/** Mengunci estimasi HPP PO Material (owner 2026-11-27, lib/mrp/poHppEstimate.ts): estimasi per warna x lengan disimpan di entri pengajuan TERAKHIR
 *  (langkah 1) kolom approval_log yang sudah ada, tanpa kolom baru. Dipanggil sesudah PO diajukan, diajukan ulang, atau rollnya dibulatkan / dikembalikan.
 *  Hanya PO yang entri pengajuan terakhirnya belum berisi estimasi, kecuali id di `force` (roll berubah = hitung ulang). Best-effort: galat dicatat di log
 *  server, tidak pernah menggagalkan aksi pemanggil. Membaca snapshot penuh sekali (dijalankan lewat after(), tidak menahan pengguna). */
async function freezeMaterialPoHpp(mrpIds: string[], force: string[] = []): Promise<void> {
  try {
    const snap = await getFlowSnapshot();
    setWarnaAliasesForPricing(snap.warnaAliases ?? []);
    const ctx = buildHppContext(snap);
    const db = supabaseServer();
    const forceSet = new Set(force);
    const mrpSet = new Set(mrpIds);
    for (const p of snap.materialPOs) {
      if (!mrpSet.has(p.mrpId) || p.status === "CANCELLED") continue;
      const log = p.approvalLog ?? [];
      let idx = -1;
      for (let i = 0; i < log.length; i++) if (log[i].step === 1) idx = i;
      if (idx < 0) continue;
      if ((log[idx].hpp?.length ?? 0) > 0 && !forceSet.has(p.id)) continue;
      const lines = liveMaterialPoLines(p, ctx).map(toFrozenLine);
      // Baca ulang approval_log tepat sebelum menulis supaya persetujuan yang baru masuk tidak tertimpa.
      const { data: fresh, error: readErr } = await db.from("material_pos").select("approval_log").eq("id", p.id).maybeSingle();
      if (readErr || !fresh) continue;
      const cur = (fresh.approval_log ?? []) as PoApprovalEntry[];
      let j = -1;
      for (let i = 0; i < cur.length; i++) if (cur[i].step === 1) j = i;
      if (j < 0) continue;
      const next = cur.map((e, i) => (i === j ? { ...e, hpp: lines } : e));
      const { error } = await db.from("material_pos").update({ approval_log: next }).eq("id", p.id);
      if (error) console.error("[freezeMaterialPoHpp]", p.id, error.message);
    }
  } catch (e) {
    console.error("[freezeMaterialPoHpp]", e instanceof Error ? e.message : e);
  }
}

/** Total nilai semua PO Material (belum dibatalkan) satu supplier dalam satu MRP -- dasar LEVEL approval PO Material. */
async function materialSupplierTotal(db: SupabaseClient, mrpId: string, supplier: string): Promise<number> {
  const { data, error } = await db.from("material_pos").select("amount").eq("mrp_id", mrpId).eq("supplier", supplier).neq("status", "CANCELLED");
  if (error) throw new Error(error.message);
  return (data ?? []).reduce((sum, r) => sum + Number(r.amount ?? 0), 0);
}

/** PO Material yang BELUM disetujui penuh dan satu grup dengan PO `id` (MRP + supplier sama), termasuk PO itu sendiri.
 *  Approval PO Material berlaku per supplier (bukan per vendor produksi), jadi satu aksi menyetujui/menolak semuanya. */
async function materialGroupSubjects(db: SupabaseClient, id: string): Promise<ApprovalSubject[]> {
  const { data: base, error: baseErr } = await db.from("material_pos").select("mrp_id,supplier").eq("id", id).maybeSingle();
  if (baseErr) throw new Error(baseErr.message);
  if (!base) return [];
  const { data, error } = await db
    .from("material_pos")
    .select("id,mrp_id,amount,approved,status,approval_level,approval_log,approval_submitted_at")
    .eq("mrp_id", base.mrp_id)
    .eq("supplier", base.supplier)
    .neq("status", "CANCELLED")
    .eq("approved", false)
    .order("id");
  if (error) throw new Error(error.message);
  return (data ?? []).map((d) => ({
    id: d.id,
    mrpId: d.mrp_id,
    amount: Number(d.amount),
    approved: d.approved,
    status: d.status,
    approvalLevel: d.approval_level ?? undefined,
    approvalLog: (d.approval_log ?? []) as PoApprovalEntry[],
    approvalSubmittedAt: d.approval_submitted_at ?? undefined,
  }));
}

/** Persetujuan FINAL PO Material: dipecah per entitas + approved=true (logika lama approve Finance). */
async function finalizeMaterialPo(db: SupabaseClient, id: string): Promise<void> {
  const po = await fetchOneMaterialPo(db, id);
  if (!po) return;
  const splitGroups = materialPoSplitGroups(po);
  const entitasOrder = Array.from(new Set(po.colorBreakdown.map((c) => c.entitas ?? po.entity)));
  // PO yang sudah punya invoice (dispensasi "terima lebih awal", migration 0090) TIDAK boleh dipecah per entitas: pemecahan menghapus baris PO
  // lalu membuatnya ulang, dan invoice terhubung ke PO dengan ON DELETE CASCADE -- invoice, roll, dan receiving vendor ikut terhapus. Dalam kasus itu
  // PO cukup ditandai approved apa adanya dan entitas invoice disamakan dengan entitas PO.
  const { count: invoiceCount } = await db.from("raw_material_invoices").select("id", { count: "exact", head: true }).eq("po_id", id);
  if ((invoiceCount ?? 0) > 0) {
    await db.from("material_pos").update({ approved: true }).eq("id", id);
    if (entitasOrder.length > 1) {
      await insertNotification(notif(`PO ${id} (${po.mrpId}) disetujui TANPA dipecah per entitas karena sudah punya invoice (terima lebih awal) — entitas per warna: ${entitasOrder.join(", ")}.`, ["procurement", "finance"]));
    }
    // Semua warna satu entitas: entitas utama PO dan PV ikut entitas warna itu (owner 2026-12-10: PO Approval menampilkan PT, Payment menampilkan CV).
    // Lebih dari satu entitas: tidak bisa dipecah (lihat di atas), entitas utama PO dipertahankan seperti dulu.
    const entity = entitasOrder.length === 1 && entitasOrder[0] ? entitasOrder[0] : po.entity;
    if (entity && entity !== po.entity) await db.from("material_pos").update({ entity }).eq("id", id);
    if (entity) await db.from("raw_material_invoices").update({ entity }).eq("po_id", id);
    // Faktur pajak: PO tidak dipecah, jadi hanya bila seluruh warna sama pilihannya PO dan PV ikut; bila berbeda, PO tetap tanpa pilihan tunggal dan Finance diberi tahu.
    const fakturSet = new Set(po.colorBreakdown.map((c) => c.fakturPajak));
    if (fakturSet.size === 1 && !fakturSet.has(undefined)) {
      const fp = po.colorBreakdown[0].fakturPajak as boolean;
      await db.from("material_pos").update({ faktur_pajak: fp }).eq("id", id);
      await db.from("raw_material_invoices").update({ faktur_pajak: fp }).eq("po_id", id).is("paid_at", null);
    } else if (fakturSet.size > 1) {
      await insertNotification(notif(`PO ${id} (${po.mrpId}) disetujui TANPA dipecah karena sudah punya invoice (terima lebih awal) — pilihan faktur pajak per warna berbeda-beda, PV-nya tidak memiliki pilihan tunggal.`, ["procurement", "finance"]));
    }
    await checkPoApproved(po.mrpId);
    return;
  }
  const newIds = await Promise.all(
    splitGroups.slice(1).map((g) => nextPoDisplayId("material_pos", "PO-SUP", [po.mrpId, po.vendorProduksi, po.supplier, g.entitas, ...(g.fakturPajak === undefined ? [] : [g.fakturPajak ? "FP" : "NFP"])]))
  );
  const parts = splitMaterialPoByEntitas(po, newIds).map((p) => ({ ...p, approved: true }));
  await writeMaterialPoSplit(db, id, parts);
  await checkPoApproved(po.mrpId);
}

/** PO Produksi mengikuti PO Material TIAP TAHAP approval (owner 2026-11-08; disusulkan ulang 2026-12-08): kalau SEMUA PO Material (semua supplier, tanpa yang CANCELLED)
 *  satu vendor produksi di satu MRP sudah melewati langkah yang sedang ditunggu PO Produksi vendor itu (peran dan langkah yang sama), PO Produksi ikut disetujui di
 *  langkah itu, lalu lanjut ke langkah berikutnya bila PO Material juga sudah melewatinya. Aturannya murni di lib/mrp/poApproval.ts (`maklonFollowStep`): level PO Produksi
 *  sendiri tetap dihormati, PO Produksi yang DITOLAK / PO lama / FOB tidak disentuh, dan persetujuan PO Material harus terjadi SETELAH PO Produksi diajukan (PO Produksi yang
 *  diajukan ulang sesudah ditolak tidak lolos otomatis). Dulu hanya dicoba sekali tepat saat PO Material disetujui, jadi satu syarat yang belum terpenuhi saat itu membuat PO
 *  Produksi tertahan sampai disetujui manual; kini juga dipanggil dari layar (syncMaklonPoApprovalsAction) sehingga urutan klik tidak lagi menentukan hasil.
 *  `vendorProduksi` kosong = semua vendor di MRP itu. Mengembalikan jumlah langkah yang disusulkan. Kegagalan tidak menggagalkan pemanggil; Procurement diberi notifikasi. */
async function syncMaklonApprovalWithMaterial(db: SupabaseClient, mrpId: string, vendorProduksi?: string, fallbackActor?: string): Promise<number> {
  let applied = 0;
  try {
    let q = db.from("maklon_pos").select("id,vendor_produksi,is_fob").eq("mrp_id", mrpId).eq("approved", false);
    if (vendorProduksi) q = q.eq("vendor_produksi", vendorProduksi);
    const { data: maklons, error: mkErr } = await q;
    if (mkErr) throw new Error(mkErr.message);
    const candidates = (maklons ?? []).filter((m) => !m.is_fob);
    if (candidates.length === 0) return 0;
    const vendors = Array.from(new Set(candidates.map((m) => m.vendor_produksi as string)));
    const { data: mats, error } = await db
      .from("material_pos")
      .select("id,mrp_id,vendor_produksi,approved,status,approval_level,approval_log,approval_submitted_at")
      .eq("mrp_id", mrpId)
      .in("vendor_produksi", vendors);
    if (error) throw new Error(error.message);
    const matsByVendor = new Map<string, { mrpId: string; vendorProduksi: string; status?: string; approved: boolean; approvalLevel?: number; approvalLog?: PoApprovalEntry[]; approvalSubmittedAt?: string }[]>();
    for (const p of mats ?? []) {
      const arr = matsByVendor.get(p.vendor_produksi) ?? [];
      arr.push({
        mrpId: p.mrp_id,
        vendorProduksi: p.vendor_produksi,
        status: p.status,
        approved: p.approved,
        approvalLevel: p.approval_level ?? undefined,
        approvalLog: (p.approval_log ?? []) as PoApprovalEntry[],
        approvalSubmittedAt: p.approval_submitted_at ?? undefined,
      });
      matsByVendor.set(p.vendor_produksi, arr);
    }
    for (const m of candidates) {
      const materials = matsByVendor.get(m.vendor_produksi) ?? [];
      if (materials.length === 0) continue;
      // Maksimal 4 langkah per PO (Level 1-4); batas ini hanya pengaman supaya tidak berputar selamanya.
      for (let guard = 0; guard < 6; guard++) {
        const subject = await loadApprovalSubject(db, "MAKLON", m.id);
        if (!subject || subject.approved) break;
        const next = maklonFollowStep({ ...subject, vendorProduksi: m.vendor_produksi }, materials);
        if (!next) break;
        await recordApprovalStep(db, "MAKLON", subject, next.role, "APPROVED", `Mengikuti persetujuan seluruh PO Material vendor ${m.vendor_produksi} (${mrpId})`, next.actorName ?? fallbackActor);
        applied++;
      }
    }
  } catch (err) {
    // Dua penyusulan bersamaan (mis. dua pengguna membuka halaman yang sama): yang kedua mendapati PO sudah tidak menunggu approval -- bukan masalah, jangan diberitakan.
    if (err instanceof Error && /tidak sedang menunggu approval/.test(err.message)) return applied;
    await insertNotification(
      notif(`PO Produksi vendor ${vendorProduksi ?? "(semua)"} (${mrpId}) GAGAL mengikuti persetujuan PO Material (${err instanceof Error ? err.message : String(err)}) — setujui manual dari menu Approval PO`, ["procurement"])
    );
  }
  return applied;
}

/** Dipanggil layar approval PO: susulkan persetujuan PO Produksi yang sudah berhak ikut PO Material (lihat syncMaklonApprovalWithMaterial). Aman dipanggil berulang (idempoten) dan
 *  oleh peran approval mana pun: aksi ini TIDAK memberi hak baru, hanya menerapkan persetujuan PO Material yang sudah tercatat atas nama penyetujunya. Mengembalikan jumlah langkah yang disusulkan. */
export async function syncMaklonPoApprovalsAction(mrpIds: string[]): Promise<number> {
  requireAnyInternalRole(await requireSession(), ["procurement", "finance", "scm", "gm"]);
  const ids = Array.from(new Set(mrpIds.filter((x) => typeof x === "string" && x.length > 0))).slice(0, 20);
  if (ids.length === 0) return 0;
  const db = supabaseServer();
  let total = 0;
  for (const id of ids) total += await syncMaklonApprovalWithMaterial(db, id);
  return total;
}

/** Persetujuan FINAL PO Produksi: cuma flip `approved` (status produksi dipertahankan) + kabari vendor. */
async function finalizeMaklonPo(db: SupabaseClient, id: string): Promise<void> {
  const { data: po, error } = await db.from("maklon_pos").select("id,mrp_id,vendor_produksi").eq("id", id).single();
  if (error || !po) return;
  await db.from("maklon_pos").update({ approved: true }).eq("id", id);
  await insertNotification(notif(`PO Produksi ${po.id} untuk ${po.mrp_id} telah disetujui — cek menu PO Produksi Saya`, ["vendorMaklon"], po.vendor_produksi));
  await checkPoApproved(po.mrp_id);
}

type ApprovalSubject = {
  id: string;
  mrpId: string;
  amount: number;
  approved: boolean;
  status?: string;
  approvalLevel?: number;
  approvalLog?: PoApprovalEntry[];
  approvalSubmittedAt?: string;
};

async function loadApprovalSubject(db: SupabaseClient, type: PoType, id: string): Promise<ApprovalSubject | null> {
  const { data, error } = await db.from(PO_TABLE[type]).select("id,mrp_id,amount,approved,status,approval_level,approval_log,approval_submitted_at").eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  return {
    id: data.id,
    mrpId: data.mrp_id,
    amount: Number(data.amount),
    approved: data.approved,
    status: data.status,
    approvalLevel: data.approval_level ?? undefined,
    approvalLog: (data.approval_log ?? []) as PoApprovalEntry[],
    approvalSubmittedAt: data.approval_submitted_at ?? undefined,
  };
}

async function notifyNextApprovers(subject: ApprovalSubject, state: PoApprovalState): Promise<void> {
  if (state.currentStep == null || state.pendingRoles.length === 0) return;
  const label = APPROVAL_STEP_LABEL[state.currentStep] ?? `Level ${state.currentStep}`;
  await insertNotification(notif(`PO ${subject.id} (${subject.mrpId}) menunggu approval ${label} — SLA ${APPROVAL_STEP_SLA_DAYS[state.currentStep] ?? 1} hari`, state.pendingRoles));
}

/** Catat 1 langkah (setuju/tolak) ke approval_log, lalu finalisasi kalau semua langkah selesai. */
async function recordApprovalStep(
  db: SupabaseClient,
  type: PoType,
  subject: ApprovalSubject,
  role: ApprovalRole,
  action: "APPROVED" | "REJECTED",
  note?: string,
  actorName?: string,
  notify = true
): Promise<void> {
  const state = poApprovalState(subject);
  if (state.currentStep == null) throw new Error("PO ini tidak sedang menunggu approval.");
  // Vendor produksi PO Material dicatat sebelum finalisasi (pemecahan per entitas bisa mengganti id baris), untuk menyamakan PO Produksi vendor itu di bawah.
  let materialVendor: string | undefined;
  if (type === "MATERIAL" && action === "APPROVED") {
    const { data: vrow } = await db.from("material_pos").select("vendor_produksi").eq("id", subject.id).maybeSingle();
    materialVendor = vrow?.vendor_produksi ?? undefined;
  }
  const entry: PoApprovalEntry = {
    step: state.currentStep,
    role,
    action,
    at: new Date().toISOString(),
    ...(note?.trim() ? { note: note.trim() } : {}),
    ...(actorName ? { actorName } : {}),
  };
  const log = [...(subject.approvalLog ?? []), entry];
  const { error } = await db.from(PO_TABLE[type]).update({ approval_log: log }).eq("id", subject.id);
  if (error) throw new Error(error.message);
  const next = poApprovalState({ ...subject, approvalLog: log });
  if (action === "REJECTED") {
    if (notify) await insertNotification(notif(`PO ${subject.id} (${subject.mrpId}) DITOLAK ${APPROVAL_ROLE_LABEL[role]} — alasan: ${note?.trim()}. Perbaiki lalu ajukan ulang dari menu Approval PO.`, ["procurement"]));
    return;
  }
  if (next.approved) {
    if (type === "MATERIAL") await finalizeMaterialPo(db, subject.id);
    else await finalizeMaklonPo(db, subject.id);
    if (notify) await insertNotification(notif(`PO ${subject.id} (${subject.mrpId}) DISETUJUI penuh (Level ${next.level})`, ["procurement"]));
  } else if (notify) {
    await notifyNextApprovers(subject, next);
  }
  // PO Produksi vendor yang sama ikut tahap ini kalau semua PO Material vendor itu sudah melewatinya (lihat syncMaklonApprovalWithMaterial).
  if (materialVendor) await syncMaklonApprovalWithMaterial(db, subject.mrpId, materialVendor, actorName);
}

/** Approval Finance (FAT Manager) untuk PO Material -- dipakai tombol "Approve" lama Finance (tunggal & massal).
 *  `actorName` opsional (migration 0060) -- diteruskan ke approval_log kalau pemanggilnya sudah tahu
 *  siapa yang klik (lihat requireInternalRoleWithActor). */
async function financeApproveMaterialPo(db: SupabaseClient, po: MaterialPO, actorName?: string): Promise<void> {
  if (po.approved || po.status === "CANCELLED") return;
  const state = poApprovalState(po);
  // Pilihan faktur pajak wajib sebelum Finance menyetujui (owner 2026-12-17), sama seperti entitas dipilih Finance di layar ini; PO supplier sintetis tidak lewat layar ini.
  if (!isSyntheticSupplier(po.supplier) && (state.legacy || (!state.rejected && state.pendingRoles.includes("finance")))) {
    const tanpaFaktur = po.colorBreakdown.filter((c) => c.fakturPajak === undefined);
    if (tanpaFaktur.length > 0) throw new Error(`PO ${po.id}: pilih faktur pajak (menggunakan atau tidak menggunakan) untuk ${tanpaFaktur.map((c) => `${c.warna} · ${c.lengan}`).join(", ")} sebelum disetujui.`);
  }
  if (state.legacy) {
    await finalizeMaterialPo(db, po.id);
    return;
  }
  if (state.rejected || !state.pendingRoles.includes("finance")) return; // bukan giliran Finance
  await recordApprovalStep(
    db,
    "MATERIAL",
    { id: po.id, mrpId: po.mrpId, amount: po.amount, approved: po.approved, approvalLevel: po.approvalLevel, approvalLog: po.approvalLog, approvalSubmittedAt: po.approvalSubmittedAt },
    "finance",
    "APPROVED",
    undefined,
    actorName
  );
}

async function financeApproveMaklonPo(db: SupabaseClient, id: string, actorName?: string): Promise<void> {
  const subject = await loadApprovalSubject(db, "MAKLON", id);
  if (!subject || subject.approved) return;
  const state = poApprovalState(subject);
  if (state.legacy) {
    await finalizeMaklonPo(db, id);
    return;
  }
  if (state.rejected || !state.pendingRoles.includes("finance")) return;
  await recordApprovalStep(db, "MAKLON", subject, "finance", "APPROVED", undefined, actorName);
}

async function poStepImpl(type: PoType, id: string, asRole: ApprovalRole, action: "APPROVED" | "REJECTED", note?: string): Promise<void> {
  const actor = await requireInternalRoleWithActor(asRole, "update");
  const db = supabaseServer();
  const subject = await loadApprovalSubject(db, type, id);
  if (!subject) throw new Error("PO tidak ditemukan.");
  if (subject.approved) throw new Error("PO ini sudah disetujui penuh.");
  if (subject.status === "CANCELLED") throw new Error("PO ini sudah dibatalkan.");
  const state = poApprovalState(subject);
  if (state.legacy) {
    if (asRole !== "finance" || action !== "APPROVED") throw new Error("PO ini dibuat sebelum matriks approval berlaku -- hanya bisa disetujui Finance.");
    if (type === "MATERIAL") await finalizeMaterialPo(db, id);
    else await finalizeMaklonPo(db, id);
    return;
  }
  if (state.rejected) throw new Error("PO ini sedang ditolak -- menunggu diajukan ulang oleh Procurement.");
  if (!state.pendingRoles.includes(asRole)) {
    throw new Error(`Bukan giliran ${APPROVAL_ROLE_LABEL[asRole]} -- PO menunggu ${APPROVAL_STEP_LABEL[state.currentStep ?? 0] ?? "langkah lain"}.`);
  }
  if (action === "REJECTED" && !note?.trim()) throw new Error("Alasan penolakan wajib diisi.");
  // Portal SCM dibedakan per username (revisi 2026-10-28): scm02 = Asisten Manager (Level 2), scm01 = SCM Manager (Level 3).
  // Akun utama SCM (tanpa username) dan username lain tidak boleh menyetujui/menolak.
  if (asRole === "scm") {
    const scmActor = internalActorForRole(await requireSession(), "scm");
    if (!scmMayActAtStep(scmActor?.username, state.currentStep)) {
      const need = SCM_POSITION_FOR_STEP[state.currentStep ?? 0];
      throw new Error(
        `Langkah ini khusus ${need ? SCM_POSITION_LABEL[need] : "approver lain"}${scmActor ? ` -- akun ${scmActor.username} tidak berwenang` : " -- akun utama SCM tidak bisa menyetujui PO, login dengan akun bernama (scm01 / scm02)"}.`
      );
    }
  }
  if (type === "MATERIAL") {
    // Approval PO Material berlaku PER SUPPLIER (MRP + supplier sama): satu aksi diterapkan ke semua PO vendor produksi
    // di grup itu yang SEDANG menunggu peran ini di langkah yang sama; PO lain di grup (mis. sudah beda langkah) dilewati.
    const group = await materialGroupSubjects(db, id);
    for (const sub of group) {
      if (sub.id !== id) {
        const st = poApprovalState(sub);
        if (st.legacy || st.rejected || !st.pendingRoles.includes(asRole) || st.currentStep !== state.currentStep) continue;
      }
      await recordApprovalStep(db, type, sub, asRole, action, note, actor.actorName, sub.id === id);
    }
  } else {
    await recordApprovalStep(db, type, subject, asRole, action, note, actor.actorName);
  }
  await logInternalAction(actor, `${action === "APPROVED" ? "Setujui" : "Tolak"} PO ${id}`, type === "MATERIAL" ? "material_pos" : "maklon_pos", id);
}

/** Setujui langkah approval PO sebagai `asRole` (harus giliran role itu). */
export async function approvePoStepAction(type: PoType, id: string, asRole: ApprovalRole, note?: string): Promise<ActionResult<void>> {
  return toActionResult(() => poStepImpl(type, id, asRole, "APPROVED", note));
}

/** Tolak PO di langkah yang sedang menunggu `asRole` -- alasan wajib; PO kembali ke Procurement. */
export async function rejectPoStepAction(type: PoType, id: string, asRole: ApprovalRole, note: string): Promise<ActionResult<void>> {
  return toActionResult(() => poStepImpl(type, id, asRole, "REJECTED", note));
}

/** Procurement mengajukan ulang PO yang ditolak: level dihitung ulang dari nilai PO sekarang, approval mulai lagi. */
export async function resubmitPoAction(type: PoType, id: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const submitter = await requireInternalRoleWithActor("procurement", "update");
    const db = supabaseServer();
    const subject = await loadApprovalSubject(db, type, id);
    if (!subject) throw new Error("PO tidak ditemukan.");
    const state = poApprovalState(subject);
    if (!state.rejected) throw new Error("Hanya PO yang ditolak yang bisa diajukan ulang.");
    // PO Material: semua PO satu supplier (MRP sama) yang ditolak diajukan ulang bersama, level dari total supplier.
    let targets: ApprovalSubject[] = [subject];
    let levelAmount: number | undefined;
    if (type === "MATERIAL") {
      const group = await materialGroupSubjects(db, id);
      targets = group.filter((g) => g.id === id || poApprovalState(g).rejected);
      const { data: base } = await db.from("material_pos").select("supplier").eq("id", id).maybeSingle();
      if (base) levelAmount = await materialSupplierTotal(db, subject.mrpId, base.supplier);
    }
    const at = new Date().toISOString();
    for (const t of targets) {
      const f = initialApprovalFields(t.amount, at, submitter.actorName, levelAmount);
      const log = [...(t.approvalLog ?? []), { ...f.approvalLog[0], note: "Diajukan ulang" }];
      const { error } = await db.from(PO_TABLE[type]).update({ approval_level: f.approvalLevel, approval_log: log, approval_submitted_at: at }).eq("id", t.id);
      if (error) throw new Error(error.message);
      const next = poApprovalState({ ...t, approvalLevel: f.approvalLevel, approvalLog: log, approvalSubmittedAt: at });
      if (next.approved || f.approvalLevel === 1) {
        if (type === "MATERIAL") await finalizeMaterialPo(db, t.id);
        else await finalizeMaklonPo(db, t.id);
      } else if (t.id === id) {
        await notifyNextApprovers(t, next);
      }
    }
    // PO Material yang diajukan ulang dapat estimasi HPP terkunci baru (entri pengajuan baru belum berisi estimasi).
    if (type === "MATERIAL") after(() => freezeMaterialPoHpp([subject.mrpId]));
  });
}
// =========================================================================================================================================================
// Sinkronisasi spreadsheet vendor (owner 2026-11-16, khusus vendor BAYU). BAYU punya sistem ERP sendiri yang mengisi spreadsheet (template dari ERP kita), spreadsheet
// di-"Publish to web", dan ERP kita membaca isinya (Hasil Cutting + Finish Good per roll x size, klasifikasi Reject, Rework) supaya tidak diinput dua kali.
// SATU SPREADSHEET = SATU MRP (tabel vendor_mrp_sheets, migration 0093). Isi sheet = keadaan yang diinginkan; perubahan dihitung murni di vendorSheet.ts (idempoten)
// lalu dijalankan lewat Impl aksi vendor yang sama dengan portal (aturan validasi dan penguncinya TIDAK dilonggarkan: baris yang ditolak ERP dilaporkan, baris lain
// tetap masuk). Gerbang Good Receive PER ROLL: data sebuah roll baru diterima setelah roll itu di-Good Receive (dan di-Resting) di ERP, jadi pengiriman material
// parsial (satu invoice supplier sudah tiba, yang lain belum) tidak menghalangi roll yang sudah tiba.
// =========================================================================================================================================================

/** Sinkron berikutnya paling cepat sekian ms setelah yang terakhir dimulai (pemicu otomatis dari halaman). */
const SHEET_SYNC_MIN_INTERVAL_MS = 5 * 60_000;
/** Jarak minimum untuk tombol "Sinkron" (mencegah dobel klik / dua pemicu bersamaan untuk MRP yang sama). */
const SHEET_SYNC_MANUAL_GUARD_MS = 20_000;
/** Batas perubahan per sinkron supaya satu proses tidak kehabisan waktu; sisanya dikerjakan pada sinkron berikutnya (sheet tetap = keadaan yang diinginkan). */
const SHEET_SYNC_MAX_OPS_AUTO = 12;
const SHEET_SYNC_MAX_OPS_MANUAL = 25;
const SHEET_MAX_BYTES = 8 * 1024 * 1024;
const SHEET_TABLE_HINT = "Jalankan migration 0093 (vendor_mrp_sheets) di Supabase dulu.";
const sheetTableError = (msg: string) => (/vendor_mrp_sheets/.test(msg) ? SHEET_TABLE_HINT : msg);

function plainSheetCell(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    if ("result" in o) return plainSheetCell(o.result);
    if (Array.isArray(o.richText)) return (o.richText as { text?: string }[]).map((t) => t.text ?? "").join("");
    if ("text" in o) return plainSheetCell(o.text);
    if ("error" in o) return null;
    return String(v);
  }
  return v;
}

/** Unduh XLSX seluruh dokumen yang dipublikasikan ke web lalu ubah tiap tab jadi baris-baris sel. Alamat dibentuk dari id yang sudah divalidasi (bukan URL mentah dari pengguna). */
async function fetchPublishedSheetTabs(fetchUrl: string): Promise<Record<string, unknown[][]>> {
  let res: Response;
  try {
    res = await fetch(fetchUrl, { cache: "no-store", redirect: "follow", signal: AbortSignal.timeout(20_000), headers: { "User-Agent": "Mozilla/5.0 (ERP sheet sync)" } });
  } catch (e) {
    throw new Error(`Spreadsheet tidak bisa dijangkau: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res.ok) throw new Error(`Google Sheets menolak permintaan (HTTP ${res.status}). Pastikan dokumen masih dipublikasikan ke web dan tautannya benar.`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > SHEET_MAX_BYTES) throw new Error("Spreadsheet terlalu besar (maksimal 8 MB).");
  if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    throw new Error('Isi tautan bukan file Excel. Saat "Publikasikan ke web", pilih "Seluruh dokumen" dan format "Microsoft Excel (.xlsx)" (bukan satu sheet / halaman web).');
  }
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  const tabs: Record<string, unknown[][]> = {};
  wb.eachSheet((ws) => {
    const rows: unknown[][] = [];
    ws.eachRow({ includeEmpty: false }, (row, n) => {
      const vals = (row.values as unknown[]).slice(1).map(plainSheetCell);
      rows[n - 1] = vals;
    });
    tabs[ws.name] = Array.from(rows, (r) => r ?? []);
  });
  return tabs;
}

/** Semua roll di invoice material MRP itu yang tujuannya vendor ini (dasar tab Penerimaan dan Resting): status invoice, berat, penerimaan, dan penimbangan. */
async function loadInvoiceRolls(db: SupabaseClient, vendorId: string, mrpId: string): Promise<ErpInvoiceRoll[]> {
  const { data: invs, error } = await db.from("raw_material_invoices").select("id,status").eq("mrp_id", mrpId).or(`destination_vendor.eq.${vendorId},and(destination_vendor.is.null,vendor_produksi.eq.${vendorId})`);
  if (error) throw new Error(error.message);
  const statusOf = new Map((invs ?? []).map((i) => [i.id as string, String(i.status)]));
  if (statusOf.size === 0) return [];
  const { data: colors, error: cErr } = await db.from("raw_material_invoice_colors").select("id,invoice_id,warna,lengan").in("invoice_id", Array.from(statusOf.keys()));
  if (cErr) throw new Error(cErr.message);
  const colorOf = new Map((colors ?? []).map((c) => [c.id as string, c]));
  if (colorOf.size === 0) return [];
  const { data: rolls, error: rErr } = await db
    .from("raw_material_invoice_rolls")
    .select("invoice_color_id,roll_index,gross_kg,net_kg,received_at,code_roll,weigh_confirmed_at")
    .in("invoice_color_id", Array.from(colorOf.keys()));
  if (rErr) throw new Error(rErr.message);
  const out: ErpInvoiceRoll[] = [];
  for (const r of rolls ?? []) {
    const c = colorOf.get(r.invoice_color_id as string);
    if (!c) continue;
    out.push({
      invoiceId: c.invoice_id as string,
      invoiceStatus: statusOf.get(c.invoice_id as string) ?? "",
      warna: c.warna as string,
      lengan: c.lengan as string,
      rollIndex: Number(r.roll_index),
      grossKg: Number(r.gross_kg ?? 0),
      netKg: r.net_kg === null || r.net_kg === undefined ? null : Number(r.net_kg),
      weighConfirmed: !!r.weigh_confirmed_at,
      receivedAt: (r.received_at as string | null) ?? null,
      codeRoll: (r.code_roll as string | null) ?? null,
    });
  }
  return out;
}

/** Keadaan ERP yang relevan dengan isi sheet satu MRP: roll invoice (penerimaan, penimbangan), baris Aduan Pola, batch (resting, hasil cutting, Finish Good, tanda alih size/hasil tambahan),
 *  klasifikasi reject, dan rework yang sudah tercatat. */
async function loadErpStateForSheet(db: SupabaseClient, vendorId: string, mrpId: string): Promise<ErpState> {
  const [batchRes, metaRes, reworkRes, invoiceRolls, aduanRes] = await Promise.all([
    db
      .from("production_batches")
      .select("id,mrp_id,code_roll,warna,lengan,kode,aduan_row_id,resting_at,cutting_at,closed_at,size_shifts,extra_results,production_batch_sizes(size,qty),production_batch_fg_sizes(size,qty)")
      .eq("vendor_produksi", vendorId)
      .eq("mrp_id", mrpId),
    db.from("production_group_meta").select("group_key,reject_material_qty,reject_proses_qty,fg_confirmed_at,done_at").eq("vendor_produksi", vendorId).eq("mrp_id", mrpId),
    db.from("production_results").select("mrp_id,warna,lengan,note,production_result_sizes(size,qty)").eq("vendor_produksi", vendorId).eq("mrp_id", mrpId).eq("kind", "REJECT").like("note", "Rework %"),
    loadInvoiceRolls(db, vendorId, mrpId),
    db.from("aduan_pola_rows").select("id,kode,warna,lengan,qty_roll,aduan_pola_sizes(size,qty)").eq("vendor", vendorId).eq("mrp_id", mrpId),
  ]);
  if (batchRes.error) throw new Error(batchRes.error.message);
  if (metaRes.error) throw new Error(metaRes.error.message);
  if (reworkRes.error) throw new Error(reworkRes.error.message);
  if (aduanRes.error) throw new Error(aduanRes.error.message);
  const sizesByAduan = new Map<string, string[]>(
    (aduanRes.data ?? []).map((a) => [a.id as string, ((a.aduan_pola_sizes as { size: string; qty: number }[] | null) ?? []).filter((s) => Number(s.qty) > 0).map((s) => String(s.size))])
  );
  const qtyMap = (rows: { size: string; qty: number }[] | null) => Object.fromEntries((rows ?? []).filter((r) => Number(r.qty) > 0).map((r) => [r.size as string, Number(r.qty)]));
  // Roll yang sudah masuk koli tidak boleh dipindah lewat sheet.
  const batchIds = (batchRes.data ?? []).map((b) => b.id as string);
  const koliRes = batchIds.length > 0 ? await db.from("delivery_koli_items").select("source_batch_id").in("source_batch_id", batchIds) : { data: [], error: null };
  if (koliRes.error) throw new Error(koliRes.error.message);
  const inKoli = new Set((koliRes.data ?? []).map((k) => k.source_batch_id as string));
  const batches: ErpState["batches"] = (batchRes.data ?? [])
    .filter((b) => !!b.code_roll)
    .map((b) => ({
      id: b.id as string,
      mrpId: String(b.mrp_id).toUpperCase(),
      codeRoll: String(b.code_roll).toUpperCase(),
      warna: b.warna as string,
      lengan: b.lengan as string,
      aduanRowId: (b.aduan_row_id as string | null) ?? "",
      kode: String(b.kode ?? ""),
      moveBlock: b.closed_at
        ? "roll sudah ditutup (Tutup Roll)"
        : inKoli.has(b.id as string)
          ? "roll sudah masuk koli pengiriman"
          : (Array.isArray(b.size_shifts) && b.size_shifts.length > 0) || (Array.isArray(b.extra_results) && b.extra_results.length > 0)
            ? "roll punya alih size / hasil tambahan sisa kain"
            : undefined,
      restingAt: (b.resting_at as string | null) ?? null,
      cuttingAt: (b.cutting_at as string | null) ?? null,
      closed: !!b.closed_at,
      cut: qtyMap(b.production_batch_sizes as { size: string; qty: number }[] | null),
      fg: qtyMap(b.production_batch_fg_sizes as { size: string; qty: number }[] | null),
      hasShiftsOrExtras: (Array.isArray(b.size_shifts) && b.size_shifts.length > 0) || (Array.isArray(b.extra_results) && b.extra_results.length > 0),
      targetSizes: sizesByAduan.get((b.aduan_row_id as string | null) ?? ""),
    }));
  const usedByAduan = new Map<string, number>();
  for (const b of batchRes.data ?? []) if (b.aduan_row_id) usedByAduan.set(b.aduan_row_id as string, (usedByAduan.get(b.aduan_row_id as string) ?? 0) + 1);
  const aduanRows: ErpState["aduanRows"] = (aduanRes.data ?? []).map((a) => ({ id: a.id as string, kode: String(a.kode), warna: a.warna as string, lengan: a.lengan as string, qtyRoll: Number(a.qty_roll ?? 0), used: usedByAduan.get(a.id as string) ?? 0, sizes: sizesByAduan.get(a.id as string) }));
  const metas: ErpState["metas"] = (metaRes.data ?? []).map((m) => ({
    groupKey: m.group_key as string,
    rejectMaterial: m.reject_material_qty === null || m.reject_material_qty === undefined ? null : Number(m.reject_material_qty),
    rejectProses: m.reject_proses_qty === null || m.reject_proses_qty === undefined ? null : Number(m.reject_proses_qty),
    locked: !!(m.fg_confirmed_at || m.done_at),
  }));
  const rework: Record<string, number> = {};
  for (const r of reworkRes.data ?? []) {
    const m = /^Rework (\d+) pcs ke (PENDEK|PANJANG) size (\S+) \((KIDS|DEWASA)\)$/.exec(String(r.note ?? ""));
    if (!m) continue;
    const from = ((r.production_result_sizes as { size: string; qty: number }[] | null) ?? []).find((s) => Number(s.qty) < 0);
    if (!from) continue;
    const key = reworkKey({ mrpId: String(r.mrp_id).toUpperCase(), warna: r.warna as string, fromLengan: r.lengan as string, fromSize: String(from.size).toUpperCase(), usia: m[4], toLengan: m[2], toSize: m[3].toUpperCase() });
    rework[key] = (rework[key] ?? 0) + Number(m[1]);
  }
  return { batches, metas, rework, invoiceRolls, aduanRows };
}

/** Pindahkan roll yang sudah di-Resting ke baris Aduan Pola lain (lengan / kode aduan mengikuti spreadsheet, owner 2026-12-14). Finish Good yang sudah
 *  tercatat ikut pindah di riwayat (dikoreksi turun di lengan lama, dicatat lagi di lengan baru). Semua baris diperiksa dulu sebelum ada yang diubah. */
async function moveRestedBatchesImpl(mrpId: string, lines: MoveLine[]): Promise<void> {
  const actor = await requireVendorSessionWithActor();
  const db = supabaseServer();
  const ids = lines.map((l) => l.batchId);
  const targetIds = Array.from(new Set(lines.map((l) => l.aduanRowId)));
  const [batchRes, rowRes, koliRes, usedRes, cutRes, targetSizeRes] = await Promise.all([
    db.from("production_batches").select("id,mrp_id,vendor_produksi,warna,lengan,code_roll,aduan_row_id,closed_at,fg_logged_snapshot").in("id", ids),
    db.from("aduan_pola_rows").select("id,vendor,mrp_id,kode,warna,lengan,qty_roll").in("id", targetIds),
    db.from("delivery_koli_items").select("source_batch_id").in("source_batch_id", ids),
    db.from("production_batches").select("id,aduan_row_id,qty_roll").in("aduan_row_id", targetIds),
    db.from("production_batch_sizes").select("production_batch_id,size,qty").in("production_batch_id", ids).gt("qty", 0),
    db.from("aduan_pola_sizes").select("aduan_row_id,size,qty").in("aduan_row_id", targetIds).gt("qty", 0),
  ]);
  for (const res of [batchRes, rowRes, koliRes, usedRes, cutRes, targetSizeRes]) if (res.error) throw new Error(res.error.message);
  const batches = new Map((batchRes.data ?? []).map((b) => [b.id as string, b]));
  const targets = new Map((rowRes.data ?? []).map((r) => [r.id as string, r]));
  if ((koliRes.data ?? []).length > 0) throw new Error("Ada roll yang sudah masuk koli pengiriman -- tidak bisa dipindah.");
  for (const line of lines) {
    const b = batches.get(line.batchId);
    const t = targets.get(line.aduanRowId);
    if (!b || !t) throw new Error("Roll atau baris Aduan Pola tidak ditemukan -- muat ulang lalu sinkron lagi.");
    if (b.vendor_produksi !== actor.vendorId || t.vendor !== actor.vendorId || t.mrp_id !== b.mrp_id || t.warna !== b.warna) throw new Error("Baris Aduan Pola tujuan tidak cocok dengan roll ini.");
    if (b.closed_at) throw new Error(`Roll ${b.code_roll} sudah ditutup (Tutup Roll) -- tidak bisa dipindah.`);
    // Roll yang sudah dicutting tidak boleh pindah ke baris yang size-nya tidak memuat hasil cuttingnya: target per roll dan hasil cutting harus tetap sama.
    const sizeTujuan = new Set((targetSizeRes.data ?? []).filter((s) => s.aduan_row_id === t.id).map((s) => String(s.size).trim().toUpperCase()));
    const luar = (cutRes.data ?? []).filter((s) => s.production_batch_id === b.id && !sizeTujuan.has(String(s.size).trim().toUpperCase())).map((s) => String(s.size));
    if (sizeTujuan.size > 0 && luar.length > 0) {
      throw new Error(`Roll ${b.code_roll} sudah dicutting dengan size ${luar.join(", ")} yang tidak ada di baris tujuan ${t.kode} (${Array.from(sizeTujuan).join(", ")}) -- tidak bisa dipindah.`);
    }
    const groupKeys = [`${b.mrp_id}|${b.warna}|${b.lengan}`, `${b.mrp_id}|${b.warna}|${t.lengan}`];
    const { data: metas, error: metaErr } = await db.from("production_group_meta").select("fg_confirmed_at,done_at").eq("vendor_produksi", actor.vendorId).in("group_key", groupKeys);
    if (metaErr) throw new Error(metaErr.message);
    if ((metas ?? []).some((m) => m.fg_confirmed_at || m.done_at)) throw new Error(`${b.warna} sudah Selesai / Final Produksi -- roll ${b.code_roll} tidak bisa dipindah.`);
  }
  // Jatah roll tujuan dihitung setelah semua perpindahan (dua roll boleh bertukar lengan).
  for (const t of targets.values()) {
    const staying = (usedRes.data ?? []).filter((u) => u.aduan_row_id === t.id && !ids.includes(u.id as string)).reduce((a, u) => a + (Number(u.qty_roll) || 0), 0);
    const entering = lines.filter((l) => l.aduanRowId === t.id).length;
    if (staying + entering > Math.ceil(Number(t.qty_roll) || 0)) throw new Error(`Jatah roll aduan ${t.kode} (${t.warna}) sudah penuh.`);
  }
  for (const line of lines) {
    const b = batches.get(line.batchId)!;
    const t = targets.get(line.aduanRowId)!;
    const logged = (b.fg_logged_snapshot ?? {}) as Record<string, number>;
    const hasFg = Object.values(logged).some((q) => Number(q) !== 0);
    const asal = b as Parameters<typeof logFgProgressDelta>[1];
    if (hasFg) await logFgProgressDelta(db, asal, {});
    const { error } = await db.from("production_batches").update({ aduan_row_id: t.id, kode: t.kode, lengan: t.lengan }).eq("id", line.batchId).is("closed_at", null);
    if (error) {
      if (hasFg) await logFgProgressDelta(db, { ...asal, fg_logged_snapshot: {} }, logged);
      throw new Error(error.message);
    }
    if (hasFg) await logFgProgressDelta(db, { ...asal, lengan: t.lengan as string, fg_logged_snapshot: {} }, logged);
  }
  await logVendorAction(actor, `Pindah roll mengikuti spreadsheet (${mrpId}): ${lines.map((l) => l.label).join("; ")}`, "production_batches", ids.join(","));
}

async function saveSheetSyncResult(db: SupabaseClient, vendorId: string, mrpId: string, patch: { status: string; summary: SheetSyncSummary; hash?: string | null }) {
  const row: Record<string, unknown> = { last_status: patch.status, last_summary: patch.summary, updated_at: new Date().toISOString() };
  if (patch.hash !== undefined) row.content_hash = patch.hash;
  await db.from("vendor_mrp_sheets").update(row).eq("vendor_produksi", vendorId).eq("mrp_id", mrpId);
}

/** Satu putaran sinkron untuk satu MRP satu vendor: unduh, baca, rencanakan, jalankan (maksimal `maxOps`), simpan hasilnya. Tidak melempar galat; kegagalan dicatat di tabel dan dikembalikan. */
async function runVendorSheetSync(vendorId: string, mrpId: string, maxOps: number): Promise<{ mrpId: string; status: string; summary: SheetSyncSummary }> {
  const db = supabaseServer();
  const empty: SheetSyncSummary = { applied: 0, appliedLabels: [], unchanged: 0, pending: 0, issues: [], tabsFound: [] };
  try {
    const { data: link, error } = await db.from("vendor_mrp_sheets").select("sheet_url,enabled,content_hash,last_status").eq("vendor_produksi", vendorId).eq("mrp_id", mrpId).maybeSingle();
    if (error) throw new Error(sheetTableError(error.message));
    if (!link || !link.enabled) return { mrpId, status: "OK", summary: { ...empty, note: "Sinkron spreadsheet tidak aktif." } };
    const url = normalizeSheetUrl(link.sheet_url as string);
    if (!url.ok) throw new Error(url.error);

    const tabs = await fetchPublishedSheetTabs(url.fetchUrl);
    const hash = createHash("sha256").update(JSON.stringify(tabs)).digest("hex");
    if (link.last_status === "OK" && link.content_hash === hash) {
      // Isi sheet sama dengan yang terakhir berhasil diterapkan: tidak ada yang dikerjakan (juga supaya perubahan yang dibuat vendor langsung di portal tidak ditimpa sheet lama).
      const summary: SheetSyncSummary = { ...empty, tabsFound: Object.keys(tabs), note: "Isi spreadsheet tidak berubah sejak sinkron terakhir." };
      await saveSheetSyncResult(db, vendorId, mrpId, { status: "OK", summary });
      return { mrpId, status: "OK", summary };
    }
    const parsed = filterSheetToMrp(parseSheetTabs(tabs), mrpId);
    const erp = await loadErpStateForSheet(db, vendorId, mrpId.toUpperCase());
    const plan = planSheetSync(parsed, erp);

    const issues: SheetIssue[] = [...parsed.issues, ...plan.issues];
    const toRun: SheetOp[] = plan.ops.slice(0, maxOps);
    const pending = plan.ops.length - toRun.length;
    const appliedLabels: string[] = [];
    const vendorName = VENDOR_PRODUKSI[vendorId]?.name ?? vendorId;
    await vendorActorOverride.run({ vendorId, actorName: "Sinkron spreadsheet", actorLabel: `Sinkron spreadsheet (${vendorName})` }, async () => {
      // Roll yang gagal diterima/di-Resting menahan operasi lanjutannya; batch yang baru dibuat Resting dicatat supaya Cutting/FG di putaran yang sama bisa memakainya.
      const failedRolls = new Set<string>();
      // Roll yang gagal dipindah lengan: hasil cutting / FG-nya ikut ditahan supaya tidak masuk ke lengan yang salah.
      const failedMoves = new Set<string>();
      const pendingIds = new Map<string, string>();
      const resolveRef = (ref: string): string | undefined => (ref.startsWith("pending:") ? pendingIds.get(ref) : ref);
      const registerBatches = (mrp: string, created: { id: string; codeRoll?: string }[]) => {
        for (const c of created) if (c.codeRoll) pendingIds.set(pendingBatchRef(mrp, c.codeRoll), c.id);
      };
      for (const op of toRun) {
        const tabOf = op.kind === "RECEIVE" ? "Penerimaan" : op.kind === "REST" || op.kind === "MOVE" ? "Resting" : op.kind === "REJECT_SPLIT" ? "Reject" : op.kind === "REWORK" ? "Rework" : "Produksi";
        const kindLabel = { RECEIVE: "Penerimaan", MOVE: "Resting", REST: "Resting", CUTTING: "Cutting", FG: "Finish Good", REJECT_SPLIT: "Klasifikasi reject", REWORK: "Rework" }[op.kind];
        try {
          if (op.kind === "RECEIVE") {
            await receiveMaterialBatchImpl(op.invoiceId, op.warna, op.lengan as Lengan, op.rolls, []);
            // Impl mencatat tanggal terima = hari ini; tanggal yang benar adalah tanggal di sheet.
            const { error: dErr } = await db.from("raw_material_invoice_rolls").update({ received_at: op.date }).eq("invoice_color_id", `${op.invoiceId}-${op.warna}-${op.lengan}`).in("roll_index", op.rolls.map((r) => r.rollIndex));
            if (dErr) throw new Error(dErr.message);
          } else if (op.kind === "MOVE") {
            await moveRestedBatchesImpl(op.mrpId, op.lines);
          } else if (op.kind === "REST") {
            const okLines: RestLine[] = [];
            for (const line of op.lines) {
              const code = line.codeRoll.toUpperCase();
              if (failedRolls.has(code)) {
                issues.push({ tab: "Resting", message: `Resting roll ${line.codeRoll}: ditahan karena penerimaan roll ini gagal.` });
                continue;
              }
              if (line.needsWeigh) {
                try {
                  // Sama dengan layar Resting di portal: berat bersih disimpan dulu (server menolak selisih berat di luar toleransi / roll yang masih diklaim).
                  await receiveRawMaterialRollAction(line.invoiceId, line.warna, line.lengan as Lengan, line.rollIndex, line.netKg);
                } catch (e) {
                  failedRolls.add(code);
                  issues.push({ tab: "Resting", message: `Resting roll ${line.codeRoll}: ${e instanceof Error ? e.message : String(e)}` });
                  continue;
                }
              }
              okLines.push(line);
            }
            if (okLines.length > 0) {
              const toInput = (l: RestLine) => ({ aduanRowId: l.aduanRowId, gramasi: l.gramasi, codeRoll: l.codeRoll, setting: l.setting });
              try {
                registerBatches(op.mrpId, await startProductionBatchesImpl({ mrpId: op.mrpId, restingAt: op.restingAt, lines: okLines.map(toInput) }));
                for (const l of okLines) appliedLabels.push(`Resting: roll ${l.codeRoll} (${op.mrpId})`);
              } catch (e) {
                // Satu roll bermasalah menggagalkan seluruh sesi (dibatalkan Impl); ulangi satu per satu supaya yang lain tetap masuk dan yang bermasalah terlapor.
                for (const l of okLines) {
                  try {
                    registerBatches(op.mrpId, await startProductionBatchesImpl({ mrpId: op.mrpId, restingAt: op.restingAt, lines: [toInput(l)] }));
                    appliedLabels.push(`Resting: roll ${l.codeRoll} (${op.mrpId})`);
                  } catch (e2) {
                    failedRolls.add(l.codeRoll.toUpperCase());
                    issues.push({ tab: "Resting", message: `Resting roll ${l.codeRoll}: ${e2 instanceof Error ? e2.message : String(e2)}` });
                  }
                }
                if (okLines.length === 0) throw e;
              }
            }
            continue; // label diterapkan per roll di atas
          } else if (op.kind === "CUTTING" || op.kind === "FG") {
            const id = resolveRef(op.batchRef);
            if (!id) throw new Error("roll ini belum di-Resting (Resting-nya gagal atau belum terjadi), jadi belum bisa diisi hasilnya");
            if (failedMoves.has(id)) throw new Error("ditahan karena roll ini gagal dipindah mengikuti lengan di spreadsheet");
            if (op.kind === "CUTTING") await updateBatchesToCuttingImpl([id], op.cuttingAt, { [id]: op.sizeQty });
            else await saveFgProgressImpl(id, op.sizeQty);
          } else if (op.kind === "REJECT_SPLIT") {
            await setGroupRejectSplitImpl(op.groupKey, op.material, op.proses);
          } else {
            await reworkRejectSizeImpl({ ...op.input, vendorProduksi: vendorId, lengan: op.input.lengan as Lengan, toLengan: op.input.toLengan as Lengan, usia: op.input.usia as Usia });
          }
          appliedLabels.push(`${kindLabel}: ${op.label}`);
        } catch (e) {
          if (op.kind === "RECEIVE") for (const r of op.rolls) failedRolls.add(r.codeRoll.toUpperCase());
          if (op.kind === "MOVE") for (const l of op.lines) failedMoves.add(l.batchId);
          issues.push({ tab: tabOf, message: `${op.label}: ${e instanceof Error ? e.message : String(e)}` });
        }
      }
    });
    const summary: SheetSyncSummary = {
      applied: appliedLabels.length,
      appliedLabels: appliedLabels.slice(0, 40),
      unchanged: plan.unchanged,
      pending,
      issues: issues.slice(0, 80),
      tabsFound: parsed.tabsFound,
      note: pending > 0 ? `${pending} perubahan lagi menunggu (dikerjakan pada sinkron berikutnya).` : parsed.tabsFound.length === 0 ? 'Tab "Penerimaan", "Resting", "Produksi", "Reject", atau "Rework" tidak ditemukan di spreadsheet.' : undefined,
    };
    const status = issues.length > 0 || pending > 0 || parsed.tabsFound.length === 0 ? "ADA_MASALAH" : "OK";
    // Hash hanya disimpan bila semuanya bersih; kalau ada masalah/tertunda, sinkron berikutnya memproses ulang (keadaan ERP bisa sudah berubah, mis. roll baru di-Good Receive).
    await saveSheetSyncResult(db, vendorId, mrpId, { status, summary, hash: status === "OK" ? hash : null });
    return { mrpId, status, summary };
  } catch (e) {
    const summary: SheetSyncSummary = { ...empty, issues: [{ tab: "-", message: e instanceof Error ? e.message : String(e) }] };
    try {
      await saveSheetSyncResult(db, vendorId, mrpId, { status: "GAGAL", summary, hash: null });
    } catch {
      /* pencatatan hasil tidak boleh menutupi galat aslinya */
    }
    return { mrpId, status: "GAGAL", summary };
  }
}

async function requireSheetSyncVendor(): Promise<string> {
  const vendorId = await requireVendorSession();
  if (!isSheetSyncVendor(vendorId)) throw new Error("Forbidden: sinkron spreadsheet hanya tersedia untuk vendor tertentu.");
  return vendorId;
}

/** Semua tautan spreadsheet (satu per MRP) milik vendor yang login beserta hasil sinkron terakhirnya. */
export async function getVendorSheetLinksAction(): Promise<ActionResult<VendorMrpSheetLink[]>> {
  return toActionResultKeepAuth(async () => {
    const vendorId = await requireSheetSyncVendor();
    const { data, error } = await supabaseServer().from("vendor_mrp_sheets").select("mrp_id,sheet_url,enabled,last_sync_at,last_status,last_summary").eq("vendor_produksi", vendorId);
    if (error) throw new Error(sheetTableError(error.message));
    return (data ?? []).map((d) => ({
      mrpId: d.mrp_id as string,
      url: d.sheet_url as string,
      enabled: !!d.enabled,
      lastSyncAt: (d.last_sync_at as string | null) ?? null,
      lastStatus: (d.last_status as string | null) ?? null,
      summary: (d.last_summary as SheetSyncSummary | null) ?? null,
    }));
  });
}

/** Simpan (atau ganti) tautan publish-to-web untuk SATU MRP. Syarat: MRP itu PO produksi vendor ini DAN minimal satu rollnya sudah di-Good Receive. Tautan dicoba dulu
 *  (diunduh dan dibaca); tersimpan hanya kalau terbaca dan memuat minimal satu tab template. Belum menerapkan data apa pun. */
export async function saveVendorSheetLinkAction(mrpId: string, rawUrl: string): Promise<ActionResult<{ tabsFound: string[]; issues: SheetIssue[]; rows: number }>> {
  return toActionResultKeepAuth(async () => {
    const actor = await requireVendorSessionWithActor();
    if (!isSheetSyncVendor(actor.vendorId)) throw new Error("Forbidden: sinkron spreadsheet hanya tersedia untuk vendor tertentu.");
    const mrp = (mrpId ?? "").trim().toUpperCase();
    if (!mrp) throw new Error("No MRP wajib diisi.");
    const url = normalizeSheetUrl(rawUrl);
    if (!url.ok) throw new Error(url.error);
    const db = supabaseServer();
    const { data: po, error: poErr } = await db.from("maklon_pos").select("id").eq("mrp_id", mrp).eq("vendor_produksi", actor.vendorId).limit(1);
    if (poErr) throw new Error(poErr.message);
    if (!po || po.length === 0) throw new Error(`MRP ${mrp} bukan PO produksi vendor Anda.`);
    // Gerbang: tautan baru boleh disimpan setelah MRP ini punya invoice material yang sudah bisa diterima (status Delivery/Receiving) -- penerimaan roll itu sendiri sekarang bisa
    // lewat tab Penerimaan di spreadsheet, jadi syaratnya bukan lagi "sudah ada roll yang diterima".
    const rollsOfMrp = await loadInvoiceRolls(db, actor.vendorId, mrp);
    if (!rollsOfMrp.some((r) => r.receivedAt || r.invoiceStatus === "DELIVERY" || r.invoiceStatus === "RECEIVING")) {
      throw new Error(`MRP ${mrp} belum punya invoice material berstatus Delivery. Tautan spreadsheet baru bisa disimpan setelah materialnya siap diterima (invoice supplier sudah dibayar dan diset Delivery oleh Procurement).`);
    }
    const tabs = await fetchPublishedSheetTabs(url.fetchUrl);
    const parsed = filterSheetToMrp(parseSheetTabs(tabs), mrp);
    if (parsed.tabsFound.length === 0) throw new Error(`Spreadsheet terbaca, tetapi tidak ada tab "Penerimaan", "Resting", "Produksi", "Reject", atau "Rework". Tab yang ada: ${Object.keys(tabs).join(", ") || "(kosong)"}. Pakai template dari ERP.`);
    const { error } = await db.from("vendor_mrp_sheets").upsert({
      vendor_produksi: actor.vendorId,
      mrp_id: mrp,
      sheet_url: `https://docs.google.com/spreadsheets/d/e/${url.id}/pub`,
      enabled: true,
      last_sync_at: null,
      last_status: null,
      last_summary: null,
      content_hash: null,
      updated_at: new Date().toISOString(),
      updated_by: actor.actorLabel,
    });
    if (error) throw new Error(sheetTableError(error.message));
    await logVendorAction(actor, "SET_SHEET_LINK", "vendor_mrp_sheets", `${actor.vendorId}|${mrp}`);
    return { tabsFound: parsed.tabsFound, issues: parsed.issues.slice(0, 40), rows: parsed.produksi.length + parsed.reject.length + parsed.rework.length };
  });
}

/** Lepas tautan satu MRP (berhenti membaca spreadsheet; data yang sudah masuk ke ERP tetap). */
export async function removeVendorSheetLinkAction(mrpId: string): Promise<ActionResult<void>> {
  return toActionResultKeepAuth(async () => {
    const actor = await requireVendorSessionWithActor();
    if (!isSheetSyncVendor(actor.vendorId)) throw new Error("Forbidden: sinkron spreadsheet hanya tersedia untuk vendor tertentu.");
    const { error } = await supabaseServer().from("vendor_mrp_sheets").delete().eq("vendor_produksi", actor.vendorId).eq("mrp_id", (mrpId ?? "").trim().toUpperCase());
    if (error) throw new Error(sheetTableError(error.message));
    await logVendorAction(actor, "REMOVE_SHEET_LINK", "vendor_mrp_sheets", `${actor.vendorId}|${mrpId}`);
  });
}

/** Tombol "Sinkron" di portal vendor: dijalankan dan ditunggu. `mrpId` null = semua MRP yang sudah punya tautan (satu per satu; maksimal 25 perubahan per MRP per klik). */
export async function syncVendorSheetNowAction(mrpId: string | null): Promise<ActionResult<{ mrpId: string; status: string; summary: SheetSyncSummary }[]>> {
  return toActionResultKeepAuth(async () => {
    const vendorId = await requireSheetSyncVendor();
    const db = supabaseServer();
    let q = db.from("vendor_mrp_sheets").select("mrp_id,last_sync_at").eq("vendor_produksi", vendorId).eq("enabled", true);
    if (mrpId) q = q.eq("mrp_id", mrpId.trim().toUpperCase());
    const { data: links, error } = await q;
    if (error) throw new Error(sheetTableError(error.message));
    if (!links || links.length === 0) throw new Error(mrpId ? `MRP ${mrpId} belum punya tautan spreadsheet.` : "Belum ada tautan spreadsheet yang tersimpan.");
    const out: { mrpId: string; status: string; summary: SheetSyncSummary }[] = [];
    for (const l of links) {
      const last = l.last_sync_at ? Date.parse(l.last_sync_at as string) : 0;
      if (Date.now() - last < SHEET_SYNC_MANUAL_GUARD_MS) {
        if (mrpId) throw new Error("Sinkron MRP ini baru saja berjalan. Tunggu beberapa detik lalu coba lagi.");
        continue; // "semua MRP": yang baru saja berjalan dilewati
      }
      await db.from("vendor_mrp_sheets").update({ last_sync_at: new Date().toISOString() }).eq("vendor_produksi", vendorId).eq("mrp_id", l.mrp_id as string);
      out.push(await runVendorSheetSync(vendorId, l.mrp_id as string, SHEET_SYNC_MAX_OPS_MANUAL));
    }
    return out;
  });
}

/** Dipanggil dari halaman (vendor yang punya tautan, atau pengguna internal): tiap MRP yang sudah lewat 5 menit dari sinkron terakhir dibaca DI LATAR BELAKANG
 *  (`after`) sehingga halaman tidak menunggu; hasilnya muncul lewat pengecekan versi data biasa. Tanpa tautan = hanya satu query kecil. */
export async function syncVendorSheetsIfDueAction(): Promise<ActionResult<{ started: string[] }>> {
  return toActionResultKeepAuth(async () => {
    const session = await requireSession();
    const vendorIds = session.vendorId ? (isSheetSyncVendor(session.vendorId) ? [session.vendorId] : []) : SHEET_SYNC_VENDORS;
    if (vendorIds.length === 0) return { started: [] };
    const db = supabaseServer();
    const { data, error } = await db.from("vendor_mrp_sheets").select("vendor_produksi,mrp_id,last_sync_at").in("vendor_produksi", vendorIds).eq("enabled", true);
    if (error) return { started: [] }; // tabel belum ada (migration 0093 belum dijalankan): diam saja, bukan galat untuk halaman biasa
    const claimed: { vendorId: string; mrpId: string }[] = [];
    for (const row of data ?? []) {
      const last = row.last_sync_at ? Date.parse(row.last_sync_at as string) : 0;
      if (Date.now() - last < SHEET_SYNC_MIN_INTERVAL_MS) continue;
      // Rebut giliran: hanya satu pemicu yang berhasil memajukan last_sync_at dari nilai yang sama.
      let claim = db.from("vendor_mrp_sheets").update({ last_sync_at: new Date().toISOString() }).eq("vendor_produksi", row.vendor_produksi as string).eq("mrp_id", row.mrp_id as string);
      claim = row.last_sync_at ? claim.eq("last_sync_at", row.last_sync_at as string) : claim.is("last_sync_at", null);
      const { data: won } = await claim.select("mrp_id");
      if (won && won.length > 0) claimed.push({ vendorId: row.vendor_produksi as string, mrpId: row.mrp_id as string });
    }
    if (claimed.length > 0) {
      after(async () => {
        for (const c of claimed) await runVendorSheetSync(c.vendorId, c.mrpId, SHEET_SYNC_MAX_OPS_AUTO);
      });
    }
    return { started: claimed.map((c) => `${c.vendorId}|${c.mrpId}`) };
  });
}


// =========================================================================
// Perubahan MRP berjalan (owner 2026-12-08, migration 0097) -- aturan murni dan tipe ada di lib/mrp/mrpChange.ts.
// PPIC mengajukan (DRAFT -> lampiran -> WAITING_SCM), SCM02 menyetujui; perubahan baru ditulis ke data saat disetujui.
// Penulisan memakai daftar "pemulihan" (undo): kalau satu langkah gagal, langkah sebelumnya dikembalikan, jadi tidak ada perubahan setengah jalan.
// =========================================================================

const MRP_CHANGE_TABLE_MISSING = "Jalankan migration 0097 (tabel mrp_change_requests) di Supabase dulu.";
const MRP_CHANGE_MAX_FILES_PER_KIND = 3;
type UndoStep = () => Promise<void>;

/** Jalankan daftar pemulihan dari belakang ke depan; kegagalan satu langkah tidak menghentikan yang lain. */
async function runUndo(undo: UndoStep[]): Promise<void> {
  for (let i = undo.length - 1; i >= 0; i--) {
    try {
      await undo[i]();
    } catch (e) {
      console.error("[mrp-change undo]", e instanceof Error ? e.message : e);
    }
  }
}

/** Bungkus satu penulisan Supabase: galat dilempar sebagai Error berpesan jelas. */
function mustWrite(res: { error: { message: string } | null }, what: string): void {
  if (res.error) throw new Error(`${what}: ${res.error.message}`);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapMrpChangeRow(r: any, files: { kind: MrpChangeFileKind; fileName: string }[]): MrpChangeRecord {
  return {
    id: r.id,
    mrpId: r.mrp_id,
    jenis: r.jenis,
    status: r.status,
    alasan: r.alasan ?? "",
    ringkasan: (r.ringkasan ?? []) as string[],
    createdBy: r.created_by ?? "",
    createdAt: r.created_at,
    decidedBy: r.decided_by ?? undefined,
    decidedAt: r.decided_at ?? undefined,
    decisionNote: r.decision_note ?? undefined,
    appliedAt: r.applied_at ?? undefined,
    applyReport: (r.apply_report ?? []) as string[],
    files,
    sudahDibayar: r.jenis === "TAMBAH_WARNA" && !!r.payload?.sudahDibayar,
  };
}

/** Baris ringkasan pertama yang berisi perubahan (melewati baris jenis "Tambahan SUDAH/BELUM DIBAYAR" di permintaan tambah warna baru), untuk teks notifikasi. */
function headlineOfChange(ringkasan: unknown): string {
  const lines = (Array.isArray(ringkasan) ? ringkasan : []) as string[];
  return lines.find((l) => !/^Tambahan (SUDAH|BELUM) DIBAYAR/.test(l)) ?? lines[0] ?? "";
}

/** Roll per warna·lengan yang sudah ada di MRP (jumlah roll baris aduan), untuk ringkasan "sudah ada N roll, menjadi M roll". */
async function existingColorRollsOf(db: SupabaseClient, mrpId: string): Promise<Map<string, number>> {
  const { data, error } = await db.from("aduan_pola_rows").select("warna,lengan,qty_roll").eq("mrp_id", mrpId);
  if (error) throw new Error(error.message);
  const m = new Map<string, number>();
  for (const a of data ?? []) {
    const k = mrpChangeColorKey(a.warna, a.lengan);
    m.set(k, (m.get(k) ?? 0) + Number(a.qty_roll ?? 0));
  }
  return m;
}

/** Catatan perubahan (terbaru di atas). `mrpId` kosong = semua MRP. Boleh dibaca semua modul internal yang terkait. */
export async function listMrpChangesAction(mrpId: string | null): Promise<ActionResult<MrpChangeRecord[]>> {
  return toActionResultKeepAuth(async () => {
    requireAnyInternalRole(await requireSession(), ["ppic", "scm", "procurement", "finance", "gm", "sysadmin"]);
    const db = supabaseServer();
    let q = db.from("mrp_change_requests").select("*").order("created_at", { ascending: false }).limit(300);
    if (mrpId) q = q.eq("mrp_id", mrpId);
    const { data, error } = await q;
    if (error) throw new Error(/does not exist|schema cache/i.test(error.message) ? MRP_CHANGE_TABLE_MISSING : error.message);
    const rows = data ?? [];
    const filesByCr = new Map<string, { kind: MrpChangeFileKind; fileName: string }[]>();
    if (rows.length > 0) {
      const { data: files } = await db.from("mrp_change_files").select("cr_id,kind,file_name").in("cr_id", rows.map((r) => r.id as string));
      for (const f of files ?? []) filesByCr.set(f.cr_id, [...(filesByCr.get(f.cr_id) ?? []), { kind: f.kind as MrpChangeFileKind, fileName: f.file_name ?? "" }]);
    }
    return rows.map((r) => mapMrpChangeRow(r, filesByCr.get(r.id as string) ?? []));
  });
}

/** Keadaan baris aduan MRP untuk pemeriksaan perubahan rasio: roll yang sudah di-resting menurut ERP (jumlah roll semua batch baris itu). */
async function loadRasioStates(db: SupabaseClient, mrpId: string): Promise<{ states: Map<string, RasioRowState>; rows: AduanPolaRow[]; groups: { id: string; warna: string; lengan: string; kategori: string | null }[] }> {
  const [rows, batchRes, groupRes] = await Promise.all([
    fetchAduanRowsForMrp(db, mrpId),
    db.from("production_batches").select("aduan_row_id,qty_roll").eq("mrp_id", mrpId),
    db.from("lengan_groups").select("id,warna,lengan,kategori").eq("mrp_id", mrpId),
  ]);
  if (batchRes.error) throw new Error(batchRes.error.message);
  if (groupRes.error) throw new Error(groupRes.error.message);
  const groups = (groupRes.data ?? []).map((g) => ({ id: g.id as string, warna: g.warna as string, lengan: String(g.lengan), kategori: (g.kategori as string | null) ?? null }));
  const rested = new Map<string, number>();
  for (const b of batchRes.data ?? []) rested.set(b.aduan_row_id as string, (rested.get(b.aduan_row_id as string) ?? 0) + Number(b.qty_roll ?? 0));
  const states = new Map<string, RasioRowState>();
  for (const a of rows) states.set(a.id, { id: a.id, kode: a.kode, warna: a.warna, lengan: a.lengan, vendor: a.vendor, qtyRoll: a.qtyRoll, sizes: a.sizes, rested: rested.get(a.id) ?? 0 });
  return { states, rows, groups };
}

// Lima aksi Perubahan MRP di bawah memakai toActionResult (bukan KeepAuth): panelnya memanggil langsung tanpa guardAction, jadi penolakan sesi/izin
// yang dilempar ulang hanya muncul sebagai "Minified React error #441". Dengan cara ini alasannya tampil apa adanya.
/** Buat permintaan perubahan (status DRAFT). Lampiran diunggah sesudahnya, lalu `submitMrpChangeAction`. */
export async function createMrpChangeAction(mrpId: string, payload: MrpChangePayload, alasan: string): Promise<ActionResult<string>> {
  return toActionResult(async () => {
    const actor = await requireInternalRoleWithActor("ppic", "create");
    const db = supabaseServer();
    if (!alasan.trim()) throw new Error("Alasan perubahan wajib diisi.");
    const { data: mrp, error: mrpErr } = await db.from("mrp").select("id,ppic_approval").eq("id", mrpId).maybeSingle();
    if (mrpErr) throw new Error(mrpErr.message);
    if (!mrp) throw new Error("MRP tidak ditemukan.");
    if (mrp.ppic_approval !== "PPIC_APPROVED") throw new Error("Perubahan hanya untuk MRP yang sudah disetujui SCM. MRP yang belum disetujui diperbaiki lewat impor ulang.");
    const { data: open, error: openErr } = await db.from("mrp_change_requests").select("id,status").eq("mrp_id", mrpId).in("status", MRP_CHANGE_OPEN_STATUSES);
    if (openErr) throw new Error(/does not exist|schema cache/i.test(openErr.message) ? MRP_CHANGE_TABLE_MISSING : openErr.message);
    if ((open ?? []).length > 0) throw new Error(`MRP ini masih punya permintaan perubahan yang belum diputuskan (${open![0].id}). Tarik atau tunggu keputusan SCM02 dulu.`);

    let ringkasan: string[];
    if (payload.jenis === "TAMBAH_WARNA") {
      // Revisi owner 2026-12-10: PPIC hanya mengunggah form. Tambahan sudah dibayar tidak membawa supplier/entitas/pembayaran dari PPIC (dicatat Procurement).
      if (payload.sudahDibayar) {
        payload.colors = [];
        delete payload.bayar;
      }
      const errs = validateAddColors(payload);
      if (errs.length > 0) throw new Error(errs.join("\n"));
      for (const a of payload.aduanRows) if (a.vendor !== "-" && !VENDOR_PRODUKSI[a.vendor]) throw new Error(`Vendor ${a.vendor} tidak dikenal.`);
      ringkasan = summarizeAddColors(payload, await existingColorRollsOf(db, mrpId));
    } else {
      const { states, groups } = await loadRasioStates(db, mrpId);
      const errs = validateRasio(payload, states, rasioHasGroup(groups));
      if (errs.length > 0) throw new Error(errs.join("\n"));
      ringkasan = summarizeRasio(payload, states);
    }
    const id = await nextReadableId("CR");
    const { error } = await db.from("mrp_change_requests").insert({ id, mrp_id: mrpId, jenis: payload.jenis, status: "DRAFT", alasan: alasan.trim(), payload, ringkasan, created_by: actor.actorName });
    if (error) throw new Error(error.message);
    return id;
  });
}

async function loadMrpChangeRow(db: SupabaseClient, crId: string) {
  const { data, error } = await db.from("mrp_change_requests").select("*").eq("id", crId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Permintaan perubahan tidak ditemukan.");
  return data;
}

/** Tambah satu lampiran ke permintaan yang masih DRAFT (invoice supplier, bukti bayar, bukti konfirmasi vendor). */
export async function addMrpChangeFileAction(crId: string, kind: MrpChangeFileKind, file: AttachmentFileInput): Promise<ActionResult<void>> {
  return toActionResultKeepAuth(async () => {
    await requireInternalRole(await requireSession(), "ppic", "create");
    const db = supabaseServer();
    const cr = await loadMrpChangeRow(db, crId);
    if (cr.status !== "DRAFT") throw new Error("Lampiran hanya bisa ditambah saat permintaan masih draf.");
    if (!file.dataUrl.startsWith("data:")) throw new Error("File tidak valid.");
    const { count } = await db.from("mrp_change_files").select("id", { count: "exact", head: true }).eq("cr_id", crId).eq("kind", kind);
    if ((count ?? 0) >= MRP_CHANGE_MAX_FILES_PER_KIND) throw new Error(`Maksimal ${MRP_CHANGE_MAX_FILES_PER_KIND} file untuk satu jenis lampiran.`);
    mustWrite(await db.from("mrp_change_files").insert({ cr_id: crId, kind, file_name: file.fileName ?? null, data_url: file.dataUrl }), "Gagal menyimpan lampiran");
  });
}

/** Isi file lampiran sebuah permintaan (untuk "Lihat / Download"). */
export async function getMrpChangeFilesAction(crId: string, kind?: MrpChangeFileKind): Promise<ActionResult<AttachmentFileInput[]>> {
  return toActionResultKeepAuth(async () => {
    requireAnyInternalRole(await requireSession(), ["ppic", "scm", "procurement", "finance", "gm", "sysadmin"]);
    let q = supabaseServer().from("mrp_change_files").select("data_url,file_name").eq("cr_id", crId).order("id");
    if (kind) q = q.eq("kind", kind);
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    return (data ?? []).map((f) => ({ dataUrl: f.data_url as string, fileName: (f.file_name as string | null) ?? undefined }));
  });
}

/** Hapus lampiran draf (mis. salah unggah) sebelum diajukan. */
export async function clearMrpChangeFilesAction(crId: string, kind: MrpChangeFileKind): Promise<ActionResult<void>> {
  return toActionResultKeepAuth(async () => {
    await requireInternalRole(await requireSession(), "ppic", "update");
    const db = supabaseServer();
    const cr = await loadMrpChangeRow(db, crId);
    if (cr.status !== "DRAFT") throw new Error("Lampiran hanya bisa diubah saat permintaan masih draf.");
    mustWrite(await db.from("mrp_change_files").delete().eq("cr_id", crId).eq("kind", kind), "Gagal menghapus lampiran");
  });
}

/** Ajukan ke SCM02. Warna yang sudah dibayar (permintaan lama) wajib melampirkan invoice dan bukti bayar.
 *  Revisi owner 2026-12-10: tambah warna yang SUDAH DIBAYAR tidak perlu persetujuan -- langsung diterapkan ke MRP di sini, lalu Procurement
 *  mencatat PO, PV, dan bukti bayarnya di Paying Voucher. Kalau penerapan gagal, data dikembalikan dan permintaan tetap draf (lalu ditarik klien). */
export async function submitMrpChangeAction(crId: string): Promise<ActionResult<string[]>> {
  return toActionResult(async () => {
    await requireInternalRoleWithActor("ppic", "create");
    const db = supabaseServer();
    const cr = await loadMrpChangeRow(db, crId);
    if (cr.status !== "DRAFT") throw new Error("Permintaan ini sudah diajukan atau ditutup.");
    const payload = cr.payload as MrpChangePayload;
    if (payload.jenis === "TAMBAH_WARNA" && payload.sudahDibayar) {
      const { data: claimed, error: claimErr } = await db.from("mrp_change_requests").update({ status: "APPROVED", decided_by: PAID_ADDITION_DECIDER, decided_at: nowIso() }).eq("id", crId).eq("status", "DRAFT").select("id");
      if (claimErr) throw new Error(claimErr.message);
      if (!claimed || claimed.length === 0) throw new Error("Permintaan ini baru saja diproses.");
      const undo: UndoStep[] = [];
      try {
        const report = await applyAddColorsChange(db, cr.mrp_id as string, crId, payload, undo);
        mustWrite(await db.from("mrp_change_requests").update({ applied_at: nowIso(), apply_report: report }).eq("id", crId), "Gagal mencatat penerapan");
        await insertNotification(notif(`Tambahan warna SUDAH DIBAYAR untuk MRP ${cr.mrp_id} (${crId}) masuk MRP tanpa persetujuan. Catat PO, PV, dan bukti bayarnya di Paying Voucher → Tambahan warna sudah dibayar.`, ["procurement"]));
        await insertNotification(notif(`Perubahan MRP ${cr.mrp_id} (${crId}) diterapkan tanpa persetujuan karena tambahannya sudah dibayar: ${headlineOfChange(cr.ringkasan)}`, ["scm", "finance", "gm"]));
        return report;
      } catch (e) {
        await runUndo(undo);
        await db.from("mrp_change_requests").update({ status: "DRAFT", decided_by: null, decided_at: null }).eq("id", crId);
        throw new Error(`Perubahan TIDAK diterapkan (data dikembalikan): ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (payload.jenis === "TAMBAH_WARNA" && payload.colors.some((c) => c.sudahDibayar)) {
      const { data: files } = await db.from("mrp_change_files").select("kind").eq("cr_id", crId);
      const kinds = new Set((files ?? []).map((f) => f.kind as string));
      const missing = [!kinds.has("INVOICE") && "invoice supplier", !kinds.has("BUKTI_BAYAR") && "bukti bayar"].filter(Boolean);
      if (missing.length > 0) throw new Error(`Warna yang sudah dibayar wajib melampirkan: ${missing.join(", ")}.`);
    }
    mustWrite(await db.from("mrp_change_requests").update({ status: "WAITING_SCM" }).eq("id", crId).eq("status", "DRAFT"), "Gagal mengajukan");
    await insertNotification(notif(`Permintaan perubahan MRP ${cr.mrp_id} (${crId}) menunggu persetujuan SCM02: ${headlineOfChange(cr.ringkasan)}`, ["scm"]));
    return [];
  });
}

export async function withdrawMrpChangeAction(crId: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireInternalRole(await requireSession(), "ppic", "delete");
    const db = supabaseServer();
    const cr = await loadMrpChangeRow(db, crId);
    if (!MRP_CHANGE_OPEN_STATUSES.includes(cr.status as MrpChangeStatus)) throw new Error("Permintaan ini sudah diputuskan atau ditarik.");
    mustWrite(await db.from("mrp_change_requests").update({ status: "WITHDRAWN", decided_at: nowIso() }).eq("id", crId).in("status", MRP_CHANGE_OPEN_STATUSES), "Gagal menarik permintaan");
  });
}

export async function rejectMrpChangeAction(crId: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireScmMrpApprover();
    if (!reason.trim()) throw new Error("Alasan penolakan wajib diisi.");
    const actor = await requireInternalRoleWithActor("scm", "update");
    const db = supabaseServer();
    const cr = await loadMrpChangeRow(db, crId);
    if (cr.status !== "WAITING_SCM") throw new Error("Permintaan ini tidak sedang menunggu keputusan.");
    mustWrite(
      await db.from("mrp_change_requests").update({ status: "REJECTED", decided_by: actor.actorName, decided_at: nowIso(), decision_note: reason.trim() }).eq("id", crId).eq("status", "WAITING_SCM"),
      "Gagal menolak"
    );
    await insertNotification(notif(`Perubahan MRP ${cr.mrp_id} (${crId}) DITOLAK SCM02 — alasan: ${reason.trim()}`, ["ppic"]));
  });
}

/** Setujui dan TERAPKAN perubahan. Pemeriksaan dilakukan ulang terhadap data terkini; kalau gagal, status kembali menunggu dan data tidak berubah. */
export async function approveMrpChangeAction(crId: string): Promise<ActionResult<string[]>> {
  return toActionResult(async () => {
    await requireScmMrpApprover();
    const actor = await requireInternalRoleWithActor("scm", "update");
    const db = supabaseServer();
    const cr = await loadMrpChangeRow(db, crId);
    if (cr.status !== "WAITING_SCM") throw new Error("Permintaan ini tidak sedang menunggu keputusan.");
    // Rebut giliran: hanya satu persetujuan yang boleh menerapkan.
    const { data: claimed, error: claimErr } = await db.from("mrp_change_requests").update({ status: "APPROVED", decided_by: actor.actorName, decided_at: nowIso() }).eq("id", crId).eq("status", "WAITING_SCM").select("id");
    if (claimErr) throw new Error(claimErr.message);
    if (!claimed || claimed.length === 0) throw new Error("Permintaan ini baru saja diputuskan oleh orang lain.");
    const undo: UndoStep[] = [];
    try {
      const payload = cr.payload as MrpChangePayload;
      const report = payload.jenis === "TAMBAH_WARNA" ? await applyAddColorsChange(db, cr.mrp_id as string, crId, payload, undo) : await applyRasioChange(db, cr.mrp_id as string, payload, undo);
      mustWrite(await db.from("mrp_change_requests").update({ applied_at: nowIso(), apply_report: report }).eq("id", crId), "Gagal mencatat penerapan");
      await insertNotification(notif(`Perubahan MRP ${cr.mrp_id} (${crId}) DISETUJUI SCM02 dan sudah diterapkan: ${headlineOfChange(cr.ringkasan)}`, ["ppic", "procurement", "finance", "gm"]));
      return report;
    } catch (e) {
      await runUndo(undo);
      await db.from("mrp_change_requests").update({ status: "WAITING_SCM", decided_by: null, decided_at: null }).eq("id", crId);
      throw new Error(`Perubahan TIDAK diterapkan (data dikembalikan): ${e instanceof Error ? e.message : String(e)}`);
    }
  });
}

/** Tambah warna ke MRP yang berjalan. Baris MRP (grup warna, aduan, material) selalu ditambah; bila supplier + PO yang cocok ada, warna DISEMATKAN ke PO Produksi
 *  dan PO Material yang sudah ada (tanpa PO baru, tanpa mengulang approval). Selain itu warna hanya masuk MRP dan diproses Procurement lewat alur PO biasa. */
//  Revisi owner 2026-12-10: (1) warna yang sudah ada di MRP boleh ditambah -- tambahannya jadi grup warna BARU dengan warna/lengan yang sama, jadi
//  PO lama tidak tersentuh dan tambahannya mendapat PO sendiri; (2) tambahan SUDAH DIBAYAR: baris material ditandai `change_request_id` dan
//  `sent_to_po_at` (keluar dari alur PO biasa), tanpa supplier -- Procurement mencatat PO-nya di Paying Voucher (createPaidAdditionPoAction).
async function applyAddColorsChange(db: SupabaseClient, mrpId: string, crId: string, p: AddColorsPayload, undo: UndoStep[]): Promise<string[]> {
  const report: string[] = [];
  const paid = !!p.sudahDibayar;
  const errs = validateAddColors(p);
  if (errs.length > 0) throw new Error(errs.join(" "));

  const [existingAduan, matRowsRes, maklonRes, matPoRes, hargaMaklonRes, harga, mrpRes] = await Promise.all([
    fetchAduanRowsForMrp(db, mrpId),
    db.from("material_rows").select("lengan_group_id,sent_to_po_at").eq("mrp_id", mrpId),
    db.from("maklon_pos").select("id,vendor_produksi,qty,amount,approved,approval_level,is_fob").eq("mrp_id", mrpId),
    db.from("material_pos").select("id,vendor_produksi,supplier,warna,lengan,roll_count,available_rolls,invoiced_rolls,amount,entity,approved,status,approval_level").eq("mrp_id", mrpId).neq("status", "CANCELLED"),
    db.from("harga_maklon").select("*"),
    fetchHargaTables(db),
    db.from("mrp").select("qty,po_sent").eq("id", mrpId).single(),
  ]);
  for (const r of [matRowsRes, maklonRes, matPoRes, hargaMaklonRes, mrpRes]) if (r.error) throw new Error(r.error.message);
  const hargaMaklon: HargaMaklonRow[] = (hargaMaklonRes.data ?? []).map((r) => ({
    id: r.id, kodeVendor: r.kode_vendor, namaVendor: r.nama_vendor, tipeLengan: r.tipe_lengan, jenisHarga: r.jenis_harga,
    kapasitasMin: r.kapasitas_min ?? undefined, kapasitasMax: r.kapasitas_max ?? undefined, harga: Number(r.harga),
  }));

  // ID baru: unik per permintaan, jadi tidak pernah bentrok dengan baris MRP yang ada.
  const prefix = `${mrpId}-${crId}`;
  const gid = new Map(p.groups.map((g) => [g.id, `${prefix}-${g.id}`] as const));
  const newAduan = p.aduanRows.map((a, i) => ({ ...a, id: `${prefix}-ad-${i}`, lenganGroupId: gid.get(a.lenganGroupId) ?? a.lenganGroupId }));
  const infoOf = (g: { warna: string; lengan: string }) => p.colors.find((c) => mrpChangeColorKey(c.warna, c.lengan) === mrpChangeColorKey(g.warna, g.lengan));

  // --- Rencana penyematan per warna: semua vendor warna itu harus punya tepat satu PO Produksi (bukan FOB) dan PO Material yang cocok.
  const maklonByVendor = new Map<string, typeof maklonRes.data>();
  for (const m of maklonRes.data ?? []) if (!m.is_fob) maklonByVendor.set(m.vendor_produksi, [...(maklonByVendor.get(m.vendor_produksi) ?? []), m]);
  const matPoByPair = new Map<string, NonNullable<typeof matPoRes.data>>();
  for (const m of matPoRes.data ?? []) matPoByPair.set(`${m.vendor_produksi}|${m.supplier}`, [...(matPoByPair.get(`${m.vendor_produksi}|${m.supplier}`) ?? []), m]);
  type Target = { poId: string; approved: boolean };
  const embedPlan = new Map<string, { targets: Map<string, Target>; reason: string }>(); // kunci = id grup baru
  for (const g of p.groups) {
    const info = infoOf(g);
    const newId = gid.get(g.id)!;
    const rows = newAduan.filter((a) => a.lenganGroupId === newId && a.qtyRoll > 0);
    const targets = new Map<string, Target>();
    let reason = "";
    if (paid) reason = "sudah dibayar";
    else if (!info?.supplier) reason = "supplier belum dipilih";
    else if (rows.length === 0) reason = "tidak ada roll";
    else {
      for (const a of rows) {
        const mk = maklonByVendor.get(a.vendor) ?? [];
        if (mk.length !== 1) {
          reason = mk.length === 0 ? `vendor ${a.vendor} belum punya PO Produksi di MRP ini` : `vendor ${a.vendor} punya lebih dari satu PO Produksi`;
          break;
        }
        // PO Material yang semua rollnya sudah di-invoice tidak dipakai untuk penyematan (sudah masuk PV): warna masuk alur PO biasa.
        const pos = (matPoByPair.get(`${a.vendor}|${info.supplier}`) ?? []).filter((x) => Number(x.invoiced_rolls ?? 0) < Number(x.roll_count ?? 0));
        const open = pos.find((x) => !x.approved);
        const sameEntity = info.entitas ? pos.find((x) => x.approved && (x.entity ?? "") === info.entitas) : undefined;
        const t = open ?? sameEntity;
        if (!t) {
          reason = pos.length === 0 ? `belum ada PO Material ${info.supplier} untuk vendor ${a.vendor}` : "PO Material yang cocok dengan entitasnya belum ada";
          break;
        }
        targets.set(a.vendor, { poId: t.id, approved: !!t.approved });
      }
    }
    embedPlan.set(newId, { targets: reason ? new Map() : targets, reason });
  }
  const embedded = (newId: string) => (embedPlan.get(newId)?.reason ?? "x") === "";

  // --- 1) Tambah baris MRP (grup warna, ukuran, aduan, material). Pemulihan = hapus grup baru (anak ikut terhapus lewat cascade).
  const newGroupIds = Array.from(gid.values());
  undo.push(async () => {
    await db.from("lengan_groups").delete().in("id", newGroupIds);
  });
  mustWrite(
    await db.from("lengan_groups").insert(
      p.groups.map((g) => ({ id: gid.get(g.id)!, mrp_id: mrpId, warna: g.warna, lengan: g.lengan, total_qty: g.totalQty, rib_kg: g.ribKg, kerah_kg: g.kerahKg, manset_kg: g.mansetKg, roll_estimate: g.rollEstimate, vendor_default: g.vendorDefault, cat_prod: g.catProd, kategori: g.kategori || null }))
    ),
    "Gagal menambah grup warna"
  );
  const sizeRows = p.groups.flatMap((g) => g.sizes.map((s) => ({ lengan_group_id: gid.get(g.id)!, size: s.size, qty: s.qty })));
  if (sizeRows.length > 0) mustWrite(await db.from("lengan_group_sizes").insert(sizeRows), "Gagal menambah ukuran warna");
  if (newAduan.length > 0) {
    mustWrite(
      await db.from("aduan_pola_rows").insert(newAduan.map((a) => ({ id: a.id, lengan_group_id: a.lenganGroupId, mrp_id: mrpId, warna: a.warna, lengan: a.lengan, kode: a.kode, qty_roll: a.qtyRoll, qty: a.qty, vendor: a.vendor, rib_allocated_roll: a.ribAllocatedRoll ?? null }))),
      "Gagal menambah aduan pola"
    );
    const aduanSizeRows = newAduan.flatMap((a) => a.sizes.map((s) => ({ aduan_row_id: a.id, size: s.size, qty: s.qty })));
    if (aduanSizeRows.length > 0) mustWrite(await db.from("aduan_pola_sizes").insert(aduanSizeRows), "Gagal menambah ukuran aduan pola");
  }
  const sentAt = nowIso();
  const newMaterial = p.materialRows.map((m) => {
    const g = p.groups.find((x) => x.id === m.lenganGroupId);
    const info = g ? infoOf(g) : undefined;
    const newGid = gid.get(m.lenganGroupId) ?? m.lenganGroupId;
    return {
      id: `${prefix}-${m.id}`, lengan_group_id: newGid, mrp_id: mrpId, warna: m.warna, lengan: m.lengan, qty_roll: m.qtyRoll, rib_kg: m.ribKg, kerah_kg: m.kerahKg, manset_kg: m.mansetKg,
      supplier: paid ? null : (info?.supplier ?? null), entitas: null, sent_to_po_at: paid || embedded(newGid) ? sentAt : null,
      // Kolom migration 0099 hanya ditulis untuk tambahan sudah dibayar, supaya tambahan belum dibayar tetap jalan walau migration itu belum dijalankan.
      ...(paid ? { change_request_id: crId } : {}),
    };
  });
  if (newMaterial.length > 0)
    mustWrite(await db.from("material_rows").insert(newMaterial), paid ? "Gagal menambah baris material (sudah menjalankan migration 0099?)" : "Gagal menambah baris material");

  // --- 2) Qty MRP, dan MRP kembali "belum selesai dikirim PO" bila ada warna baru yang belum disematkan.
  const oldQty = Number(mrpRes.data!.qty ?? 0);
  const oldPoSent = !!mrpRes.data!.po_sent;
  // Tambahan sudah dibayar tidak lewat alur PO biasa, jadi status "PO terkirim" MRP tidak dibuka ulang.
  const notEmbeddedWithRoll = !paid && p.groups.some((g) => !embedded(gid.get(g.id)!) && newAduan.some((a) => a.lenganGroupId === gid.get(g.id) && a.qtyRoll > 0));
  undo.push(async () => {
    await db.from("mrp").update({ qty: oldQty, po_sent: oldPoSent }).eq("id", mrpId);
  });
  mustWrite(await db.from("mrp").update({ qty: oldQty + p.qty, ...(oldPoSent && notEmbeddedWithRoll ? { po_sent: false } : {}) }).eq("id", mrpId), "Gagal memperbarui qty MRP");

  // --- 3) Sematkan ke PO Material: tambah roll ke baris warna di PO tujuan, hitung ulang nilai PO.
  const touchedMatPos = new Set<string>();
  const addByPo = new Map<string, Map<string, { warna: string; lengan: Lengan; rolls: number; entitas: string }>>();
  for (const g of p.groups) {
    const newId = gid.get(g.id)!;
    const plan = embedPlan.get(newId)!;
    if (plan.reason !== "") continue;
    for (const a of newAduan.filter((x) => x.lenganGroupId === newId && x.qtyRoll > 0)) {
      const poId = plan.targets.get(a.vendor)!.poId;
      const bucket = addByPo.get(poId) ?? new Map();
      const key = `${a.warna}|${a.lengan}`;
      const cur = bucket.get(key) ?? { warna: a.warna, lengan: a.lengan as Lengan, rolls: 0, entitas: null };
      cur.rolls += a.qtyRoll;
      bucket.set(key, cur);
      addByPo.set(poId, bucket);
    }
  }
  for (const [poId, adds] of addByPo) {
    const po = (matPoRes.data ?? []).find((x) => x.id === poId)!;
    const { data: bdRows, error: bdErr } = await db.from("material_po_color_breakdown").select("id,warna,lengan,roll_count,entitas").eq("material_po_id", poId);
    if (bdErr) throw new Error(bdErr.message);
    const breakdown: ColorBreakdown[] = (bdRows ?? []).map((b) => ({ warna: b.warna, lengan: b.lengan, rollCount: Number(b.roll_count), entitas: b.entitas ?? undefined }));
    const insertedKeys: { warna: string; lengan: Lengan; rollCount: number; entitas: string | null }[] = [];
    const changedBd: { id: number; rollCount: number }[] = [];
    let addedRolls = 0;
    for (const [key, add] of adds) {
      addedRolls += add.rolls;
      const existing = (bdRows ?? []).find((b) => `${b.warna}|${b.lengan}` === key);
      if (existing) {
        const idx = breakdown.findIndex((b) => `${b.warna}|${b.lengan}` === key);
        changedBd.push({ id: existing.id as number, rollCount: Number(existing.roll_count) });
        breakdown[idx] = { ...breakdown[idx], rollCount: breakdown[idx].rollCount + add.rolls };
        mustWrite(await db.from("material_po_color_breakdown").update({ roll_count: breakdown[idx].rollCount }).eq("id", existing.id), "Gagal memperbarui rincian warna PO Material");
      } else {
        breakdown.push({ warna: add.warna, lengan: add.lengan, rollCount: add.rolls, entitas: add.entitas });
        insertedKeys.push({ warna: add.warna, lengan: add.lengan, rollCount: add.rolls, entitas: add.entitas });
        mustWrite(await db.from("material_po_color_breakdown").insert({ material_po_id: poId, warna: add.warna, lengan: add.lengan, roll_count: add.rolls, entitas: add.entitas }), "Gagal menambah rincian warna PO Material");
      }
    }
    const newAmount = materialAmountForPo(harga.hargaKain, harga.hargaKainPks, po.supplier, breakdown);
    const warnaLabel = breakdown.length === 1 ? breakdown[0].warna : breakdown.map((c) => c.warna).join(", ");
    const old = { roll_count: po.roll_count, available_rolls: po.available_rolls, amount: po.amount, warna: po.warna };
    undo.push(async () => {
      await db.from("material_pos").update(old).eq("id", poId);
      for (const k of insertedKeys) await db.from("material_po_color_breakdown").delete().eq("material_po_id", poId).eq("warna", k.warna).eq("lengan", k.lengan);
      for (const c of changedBd) await db.from("material_po_color_breakdown").update({ roll_count: c.rollCount }).eq("id", c.id);
    });
    mustWrite(
      await db.from("material_pos").update({ roll_count: Number(po.roll_count) + addedRolls, available_rolls: Number(po.available_rolls) + addedRolls, amount: newAmount, warna: warnaLabel }).eq("id", poId),
      "Gagal memperbarui PO Material"
    );
    touchedMatPos.add(poId);
    report.push(`PO Material ${poId}: +${addedRolls.toLocaleString("id-ID")} roll, nilai Rp ${Math.round(Number(po.amount)).toLocaleString("id-ID")} menjadi Rp ${Math.round(newAmount).toLocaleString("id-ID")}${po.approved ? " (PO sudah disetujui, tanpa approval ulang)" : " (ikut sisa approval)"}.`);
    // PO yang belum disetujui: level approval ikut naik bila total supplier melewati batas level berikutnya (aturan sama dengan pengajuan PO).
    if (!po.approved) {
      const lvl = approvalLevelForAmount(await materialSupplierTotal(db, mrpId, po.supplier));
      if (lvl > Number(po.approval_level ?? 0)) {
        undo.push(async () => {
          await db.from("material_pos").update({ approval_level: po.approval_level }).eq("id", poId);
        });
        mustWrite(await db.from("material_pos").update({ approval_level: lvl }).eq("id", poId), "Gagal memperbarui level approval PO Material");
        report.push(`PO Material ${poId}: level approval naik ke Level ${lvl} karena nilai bertambah.`);
      }
    }
  }

  // --- 4) Sematkan ke PO Produksi (maklon): qty bertambah, nilai bertambah sebesar selisih hitungan tarif bertingkat.
  const sentGroupIds = new Set((matRowsRes.data ?? []).filter((m) => m.sent_to_po_at).map((m) => m.lengan_group_id as string));
  const addedByVendor = new Map<string, AduanPolaRow[]>();
  for (const a of newAduan) if (embedded(a.lenganGroupId) && a.qtyRoll > 0) addedByVendor.set(a.vendor, [...(addedByVendor.get(a.vendor) ?? []), a]);
  for (const [vendor, added] of addedByVendor) {
    const mk = maklonByVendor.get(vendor)![0]!;
    const before = existingAduan.filter((a) => a.vendor === vendor && sentGroupIds.has(a.lenganGroupId));
    const addedQty = added.reduce((s, a) => s + a.qty, 0);
    const newAmount = Number(mk.amount) + (maklonAmountForVendor(hargaMaklon, vendor, [...before, ...added]) - maklonAmountForVendor(hargaMaklon, vendor, before));
    const old = { qty: mk.qty, amount: mk.amount };
    undo.push(async () => {
      await db.from("maklon_pos").update(old).eq("id", mk.id);
    });
    mustWrite(await db.from("maklon_pos").update({ qty: Number(mk.qty) + addedQty, amount: newAmount }).eq("id", mk.id), "Gagal memperbarui PO Produksi");
    report.push(`PO Produksi ${mk.id}: +${addedQty.toLocaleString("id-ID")} pcs, nilai Rp ${Math.round(Number(mk.amount)).toLocaleString("id-ID")} menjadi Rp ${Math.round(newAmount).toLocaleString("id-ID")}${mk.approved ? " (PO sudah disetujui, tanpa approval ulang)" : " (ikut sisa approval)"}.`);
    if (!mk.approved) {
      const lvl = approvalLevelForAmount(newAmount);
      if (lvl > Number(mk.approval_level ?? 0)) {
        undo.push(async () => {
          await db.from("maklon_pos").update({ approval_level: mk.approval_level }).eq("id", mk.id);
        });
        mustWrite(await db.from("maklon_pos").update({ approval_level: lvl }).eq("id", mk.id), "Gagal memperbarui level approval PO Produksi");
        report.push(`PO Produksi ${mk.id}: level approval naik ke Level ${lvl} karena nilai bertambah.`);
      }
    }
  }

  for (const g of p.groups) {
    const plan = embedPlan.get(gid.get(g.id)!)!;
    report.push(
      paid
        ? `Warna ${g.warna} · ${g.lengan}: masuk MRP. Procurement mencatat PO (supplier + entitas), PV, dan bukti bayarnya di Paying Voucher → Tambahan warna sudah dibayar.`
        : plan.reason === ""
          ? `Warna ${g.warna} · ${g.lengan}: disematkan ke PO yang sudah ada.`
          : p.colors.length === 0
            ? `Warna ${g.warna} · ${g.lengan}: masuk MRP. Procurement memilih supplier dan membuat PO-nya lewat alur PO biasa.`
            : `Warna ${g.warna} · ${g.lengan}: masuk MRP, belum disematkan ke PO (${plan.reason}). Procurement memprosesnya lewat alur PO biasa.`
    );
  }
  if (touchedMatPos.size > 0) after(() => freezeMaterialPoHpp([mrpId], Array.from(touchedMatPos)));
  return report;
}

/** Ubah rasio aduan untuk roll yang belum di-resting. Baris dipecah: roll lama tetap rasio lama, roll terpilih memakai rasio baru. */
async function applyRasioChange(db: SupabaseClient, mrpId: string, p: RasioPayload, undo: UndoStep[]): Promise<string[]> {
  const report: string[] = [];
  const { states, rows, groups } = await loadRasioStates(db, mrpId);
  const errs = validateRasio(p, states, rasioHasGroup(groups));
  if (errs.length > 0) throw new Error(errs.join(" "));
  const [matRowsRes, maklonRes, hargaMaklonRes] = await Promise.all([
    db.from("material_rows").select("lengan_group_id,sent_to_po_at").eq("mrp_id", mrpId),
    db.from("maklon_pos").select("id,vendor_produksi,qty,amount,approved,approval_level,is_fob").eq("mrp_id", mrpId),
    db.from("harga_maklon").select("*"),
  ]);
  for (const r of [matRowsRes, maklonRes, hargaMaklonRes]) if (r.error) throw new Error(r.error.message);
  const hargaMaklon: HargaMaklonRow[] = (hargaMaklonRes.data ?? []).map((r) => ({
    id: r.id, kodeVendor: r.kode_vendor, namaVendor: r.nama_vendor, tipeLengan: r.tipe_lengan, jenisHarga: r.jenis_harga,
    kapasitasMin: r.kapasitas_min ?? undefined, kapasitasMax: r.kapasitas_max ?? undefined, harga: Number(r.harga),
  }));
  const sentGroupIds = new Set((matRowsRes.data ?? []).filter((m) => m.sent_to_po_at).map((m) => m.lengan_group_id as string));
  const sumQty = (xs: { size: string; qty: number }[]) => xs.reduce((s, x) => s + x.qty, 0);
  const afterRows: AduanPolaRow[] = rows.map((a) => ({ ...a }));

  for (const change of p.rows) {
    const orig = rows.find((a) => a.id === change.aduanRowId)!;
    const split = splitAduanRowForRasio(orig, change);
    // Pindah lengan (owner 2026-12-17): roll terpilih masuk ke grup warna yang sama di lengan tujuan; kebutuhan MRP per lengan ikut pindah.
    const tujuan = rasioTargetLengan(orig, change) as Lengan;
    const moves = tujuan !== orig.lengan;
    const targetGroup = moves ? pickRasioTargetGroup(groups, orig, tujuan) : undefined;
    if (moves && !targetGroup) throw new Error(`${orig.warna} belum punya lengan ${tujuan} di MRP ini.`);
    const targetGroupId = targetGroup?.id ?? orig.lenganGroupId;
    const { data: origDb, error: origErr } = await db.from("aduan_pola_rows").select("qty_roll,qty,rib_allocated_roll,lengan_group_id,lengan").eq("id", orig.id).single();
    if (origErr) throw new Error(origErr.message);
    const rewriteSizes = async (rowId: string, sizes: { size: string; qty: number }[]) => {
      mustWrite(await db.from("aduan_pola_sizes").delete().eq("aduan_row_id", rowId), "Gagal menghapus ukuran aduan lama");
      if (sizes.length > 0) mustWrite(await db.from("aduan_pola_sizes").insert(sizes.map((s) => ({ aduan_row_id: rowId, size: s.size, qty: s.qty }))), "Gagal menulis ukuran aduan baru");
    };
    undo.push(async () => {
      await db.from("aduan_pola_rows").update({ qty_roll: origDb.qty_roll, qty: origDb.qty, rib_allocated_roll: origDb.rib_allocated_roll, lengan_group_id: origDb.lengan_group_id, lengan: origDb.lengan, kode: orig.kode }).eq("id", orig.id);
      await db.from("aduan_pola_sizes").delete().eq("aduan_row_id", orig.id);
      if (orig.sizes.length > 0) await db.from("aduan_pola_sizes").insert(orig.sizes.map((s) => ({ aduan_row_id: orig.id, size: s.size, qty: s.qty })));
    });
    const idx = afterRows.findIndex((a) => a.id === orig.id);
    // Kode aduan mengikuti isi size: kalau rasio baru memakai size lain, kode lama (mis. "M-XL") tidak boleh tersisa di baris yang berisi M, L, XL.
    const sizeBaru = split.moved.sizes.filter((s) => s.qty > 0).map((s) => s.size);
    const kodeBaru = aduanKodeMatchesSizes(orig.kode, sizeBaru) ? orig.kode : aduanKodeFromSizes(sizeBaru);
    if (split.keep === null) {
      // Seluruh roll yang tersisa memakai rasio baru: baris asli ditulis ulang.
      mustWrite(await db.from("aduan_pola_rows").update({ qty: sumQty(split.moved.sizes), kode: kodeBaru, ...(moves ? { lengan: tujuan, lengan_group_id: targetGroupId } : {}) }).eq("id", orig.id), "Gagal memperbarui aduan pola");
      await rewriteSizes(orig.id, split.moved.sizes);
      afterRows[idx] = { ...orig, kode: kodeBaru, lengan: tujuan, lenganGroupId: targetGroupId, sizes: split.moved.sizes, qty: sumQty(split.moved.sizes) };
    } else {
      const newId = await nextReadableId("AD");
      const rib = origDb.rib_allocated_roll == null ? null : Number(origDb.rib_allocated_roll);
      const ribKeep = rib == null ? null : Math.round(((rib * split.keep.qtyRoll) / orig.qtyRoll) * 1000) / 1000;
      const ribMoved = rib == null || ribKeep == null ? null : Math.round((rib - ribKeep) * 1000) / 1000;
      undo.push(async () => {
        await db.from("aduan_pola_rows").delete().eq("id", newId);
      });
      mustWrite(
        await db.from("aduan_pola_rows").insert({ id: newId, lengan_group_id: targetGroupId, mrp_id: mrpId, warna: orig.warna, lengan: tujuan, kode: kodeBaru, qty_roll: split.moved.qtyRoll, qty: sumQty(split.moved.sizes), vendor: orig.vendor, rib_allocated_roll: ribMoved }),
        "Gagal membuat baris aduan baru"
      );
      mustWrite(await db.from("aduan_pola_sizes").insert(split.moved.sizes.map((s) => ({ aduan_row_id: newId, size: s.size, qty: s.qty }))), "Gagal menulis ukuran aduan baru");
      mustWrite(await db.from("aduan_pola_rows").update({ qty_roll: split.keep.qtyRoll, qty: sumQty(split.keep.sizes), rib_allocated_roll: ribKeep }).eq("id", orig.id), "Gagal memperbarui aduan pola");
      await rewriteSizes(orig.id, split.keep.sizes);
      afterRows[idx] = { ...orig, qtyRoll: split.keep.qtyRoll, sizes: split.keep.sizes, qty: sumQty(split.keep.sizes), ribAllocatedRoll: ribKeep ?? undefined };
      afterRows.push({ ...orig, id: newId, kode: kodeBaru, lengan: tujuan, lenganGroupId: targetGroupId, qtyRoll: split.moved.qtyRoll, sizes: split.moved.sizes, qty: sumQty(split.moved.sizes), ribAllocatedRoll: ribMoved ?? undefined });
    }
    if (moves) {
      // Kebutuhan MRP per lengan ikut pindah: grup asal turun sebesar rasio LAMA roll itu, grup tujuan naik sebesar rasio baru.
      const lama = new Map(orig.sizes.map((s) => [s.size, -Math.round((s.qty * change.rolls) / orig.qtyRoll)]));
      await adjustLenganGroup(db, orig.lenganGroupId, -change.rolls, lama, undo);
      await adjustLenganGroup(db, targetGroupId, change.rolls, new Map(split.moved.sizes.map((s) => [s.size, s.qty])), undo);
    }
    const st = states.get(orig.id)!;
    report.push(`Aduan ${orig.kode} (${orig.warna} · ${moves ? `${orig.lengan} pindah ke ${tujuan}` : orig.lengan}, ${orig.vendor}): ${change.rolls.toLocaleString("id-ID")} dari ${rollsAvailableForRasio(st, change.lapangan).toLocaleString("id-ID")} roll yang belum di-resting memakai rasio baru.`);
  }

  // PO Produksi: qty dan nilai ikut bila total pcs berubah (hanya baris yang materialnya sudah ikut PO).
  for (const vendor of new Set(p.rows.map((r) => rows.find((a) => a.id === r.aduanRowId)!.vendor))) {
    const mk = (maklonRes.data ?? []).filter((m) => m.vendor_produksi === vendor && !m.is_fob);
    if (mk.length !== 1) continue;
    const beforeRows = rows.filter((a) => a.vendor === vendor && sentGroupIds.has(a.lenganGroupId));
    const afterV = afterRows.filter((a) => a.vendor === vendor && sentGroupIds.has(a.lenganGroupId));
    const dQty = afterV.reduce((s, a) => s + a.qty, 0) - beforeRows.reduce((s, a) => s + a.qty, 0);
    const dAmount = maklonAmountForVendor(hargaMaklon, vendor, afterV) - maklonAmountForVendor(hargaMaklon, vendor, beforeRows);
    if (dQty === 0 && Math.abs(dAmount) < 1) continue;
    const m = mk[0];
    const newAmount = Number(m.amount) + dAmount;
    undo.push(async () => {
      await db.from("maklon_pos").update({ qty: m.qty, amount: m.amount, approval_level: m.approval_level }).eq("id", m.id);
    });
    const lvl = !m.approved ? approvalLevelForAmount(newAmount) : null;
    mustWrite(
      await db.from("maklon_pos").update({ qty: Number(m.qty) + dQty, amount: newAmount, ...(lvl !== null && lvl > Number(m.approval_level ?? 0) ? { approval_level: lvl } : {}) }).eq("id", m.id),
      "Gagal memperbarui PO Produksi"
    );
    report.push(`PO Produksi ${m.id}: ${dQty >= 0 ? "+" : ""}${dQty.toLocaleString("id-ID")} pcs, nilai Rp ${Math.round(Number(m.amount)).toLocaleString("id-ID")} menjadi Rp ${Math.round(newAmount).toLocaleString("id-ID")}.`);
  }
  await insertNotification(notif(`Rasio produksi MRP ${mrpId} berubah untuk roll yang belum di-resting. Cek Form Rasio terbaru di PO Produksi Saya.`, ["vendorMaklon"], p.konfirmasi.vendor));
  return report;
}

// =========================================================================
// Tambahan warna SUDAH DIBAYAR (owner 2026-12-10, migration 0099) -- wadah tersendiri di halaman Paying Voucher.
// PPIC mengunggah form (tanpa persetujuan SCM02, warna langsung masuk MRP, lihat submitMrpChangeAction). Procurement lalu:
//   1) memilih supplier + entitas per warna -> PO Material baru LANGSUNG disetujui (tanpa matriks approval), PO Produksi vendor ikut bertambah;
//   2) membuat PV dengan wizard biasa + mengunggah bukti bayar -> PV langsung berstatus Paid (tidak masuk antrean bayar Finance).
// Sesudah itu alurnya biasa: Set Delivery, Good Receipt, dst.
// =========================================================================

const PAID_ADDITION_COLUMN_MISSING = "Jalankan migration 0099 (kolom change_request_id) di Supabase dulu.";
const missingColumn = (msg: string) => /change_request_id|does not exist|schema cache/i.test(msg);
/** Penanda di approval_log PO yang dilebur ke PO lain (mergePaidAdditionPosAction). PO-nya CANCELLED, tetapi tambahannya tetap dianggap sudah dicatat. */
const MERGED_PO_NOTE = "Digabung ke ";
const countsAsRecorded = (p: { status: string; approval_log: unknown }) =>
  p.status !== "CANCELLED" || ((p.approval_log ?? []) as PoApprovalEntry[]).some((e) => e.note?.startsWith(MERGED_PO_NOTE));

/** Tambahan sudah dibayar yang sudah masuk MRP tetapi PO-nya belum dicatat Procurement. */
export async function listPaidAdditionsAction(): Promise<ActionResult<PaidAdditionRequest[]>> {
  return toActionResultKeepAuth(async () => {
    requireAnyInternalRole(await requireSession(), ["procurement", "finance", "ppic", "scm", "gm", "sysadmin"]);
    const db = supabaseServer();
    const { data: crs, error } = await db
      .from("mrp_change_requests")
      .select("id,mrp_id,created_by,created_at,alasan")
      .eq("jenis", "TAMBAH_WARNA")
      .eq("status", "APPROVED")
      .eq("payload->>sudahDibayar", "true")
      .order("created_at", { ascending: false })
      .limit(200);
    if (error) throw new Error(/does not exist|schema cache/i.test(error.message) ? MRP_CHANGE_TABLE_MISSING : error.message);
    if (!crs || crs.length === 0) return [];
    const crIds = crs.map((c) => c.id as string);
    const [matRes, poRes] = await Promise.all([
      db.from("material_rows").select("id,lengan_group_id,warna,lengan,qty_roll,change_request_id").in("change_request_id", crIds),
      db.from("material_pos").select("change_request_id,status,approval_log").in("change_request_id", crIds),
    ]);
    for (const r of [matRes, poRes]) if (r.error) throw new Error(missingColumn(r.error.message) ? PAID_ADDITION_COLUMN_MISSING : r.error.message);
    const done = new Set((poRes.data ?? []).filter(countsAsRecorded).map((p) => p.change_request_id as string));
    const rows = (matRes.data ?? []).filter((m) => !done.has(m.change_request_id as string) && Number(m.qty_roll) > 0);
    if (rows.length === 0) return [];
    const { data: aduan, error: aduanErr } = await db.from("aduan_pola_rows").select("lengan_group_id,vendor,qty_roll").in("lengan_group_id", Array.from(new Set(rows.map((m) => m.lengan_group_id as string))));
    if (aduanErr) throw new Error(aduanErr.message);
    const vendorsOf = (gid: string) => Array.from(new Set((aduan ?? []).filter((a) => a.lengan_group_id === gid && Number(a.qty_roll) > 0).map((a) => a.vendor as string)));
    return crs
      .map((c) => ({
        crId: c.id as string,
        mrpId: c.mrp_id as string,
        createdBy: (c.created_by as string | null) ?? "",
        createdAt: c.created_at as string,
        alasan: (c.alasan as string | null) ?? "",
        lines: rows
          .filter((m) => m.change_request_id === c.id)
          .map((m) => ({ materialRowId: m.id as string, warna: m.warna as string, lengan: m.lengan as string, qtyRoll: Number(m.qty_roll), vendors: vendorsOf(m.lengan_group_id as string) })),
      }))
      .filter((r) => r.lines.length > 0);
  });
}

/** Langkah 1 Procurement: catat PO Material tambahan sudah dibayar (supplier + entitas per warna). PO langsung disetujui; PO Produksi vendor
 *  bertambah (disematkan ke satu-satunya PO Produksi vendor itu di MRP ini, atau PO Produksi susulan yang langsung disetujui). Semua langkah punya
 *  pemulihan: kalau satu gagal, data dikembalikan. */
export async function createPaidAdditionPoAction(crId: string, picks: PaidAdditionPick[]): Promise<ActionResult<string[]>> {
  return toActionResultKeepAuth(async () => {
    const actor = await requireInternalRoleWithActor("procurement", "create");
    const db = supabaseServer();
    const cr = await loadMrpChangeRow(db, crId);
    const payload = cr.payload as MrpChangePayload;
    if (cr.status !== "APPROVED" || payload.jenis !== "TAMBAH_WARNA" || !payload.sudahDibayar) throw new Error("Permintaan ini bukan tambahan warna sudah dibayar yang sudah masuk MRP.");
    const mrpId = cr.mrp_id as string;
    const [matRes, poTagRes, entitasRes, harga, hargaMaklonRes, maklonRes, allMatRes] = await Promise.all([
      db.from("material_rows").select("id,lengan_group_id,warna,lengan,qty_roll,supplier,entitas").eq("change_request_id", crId),
      db.from("material_pos").select("id,status,approval_log").eq("change_request_id", crId),
      db.from("entitas").select("nama"),
      fetchHargaTables(db),
      db.from("harga_maklon").select("*"),
      db.from("maklon_pos").select("id,vendor_produksi,qty,amount,approved,is_fob").eq("mrp_id", mrpId),
      db.from("material_rows").select("lengan_group_id,sent_to_po_at,change_request_id").eq("mrp_id", mrpId),
    ]);
    for (const r of [matRes, poTagRes, allMatRes]) if (r.error) throw new Error(missingColumn(r.error.message) ? PAID_ADDITION_COLUMN_MISSING : r.error.message);
    for (const r of [entitasRes, hargaMaklonRes, maklonRes]) if (r.error) throw new Error(r.error.message);
    if ((poTagRes.data ?? []).some(countsAsRecorded)) throw new Error(`PO untuk tambahan ${crId} sudah dicatat.`);
    const rows = (matRes.data ?? []).filter((m) => Number(m.qty_roll) > 0);
    if (rows.length === 0) throw new Error("Tidak ada warna tambahan yang menunggu PO.");

    // --- Periksa pilihan Procurement.
    // Entitas tidak diisi saat PO dicatat: Procurement memilihnya di wadah yang sama sebelum membuat PV (owner 2026-12-16, lihat setPaidAdditionPoEntityAction).
    const pickOf = new Map(picks.map((p) => [p.materialRowId, { supplier: (p.supplier ?? "").trim() }]));
    const problems: string[] = [];
    for (const m of rows) {
      const p = pickOf.get(m.id as string);
      const label = `${m.warna} · ${m.lengan}`;
      if (!p?.supplier) problems.push(`${label}: pilih supplier.`);
      else if (!materialSupplierNamesForWarna(harga.hargaKain, m.warna as string).includes(p.supplier)) problems.push(`${label}: supplier ${p.supplier} tidak punya harga kain untuk warna ini di Master Data.`);
    }
    if (problems.length > 0) throw new Error(problems.join("\n"));

    const groupIds = new Set(rows.map((m) => m.lengan_group_id as string));
    const allAduan = await fetchAduanRowsForMrp(db, mrpId);
    const added = allAduan.filter((a) => groupIds.has(a.lenganGroupId) && a.qtyRoll > 0);
    if (added.length === 0) throw new Error("Warna tambahan ini belum punya baris aduan pola dengan roll.");
    const rowOfGroup = new Map(rows.map((m) => [m.lengan_group_id as string, m]));

    // --- Kelompok PO Material: vendor produksi x supplier. Entitas kosong sampai Finance memilih (satu entitas per PO).
    type Bucket = { vendor: string; supplier: string; rolls: number; colors: Map<string, ColorBreakdown> };
    const buckets = new Map<string, Bucket>();
    for (const a of added) {
      const m = rowOfGroup.get(a.lenganGroupId)!;
      const pick = pickOf.get(m.id as string)!;
      const key = `${a.vendor}|${pick.supplier}`;
      const b = buckets.get(key) ?? { vendor: a.vendor, supplier: pick.supplier, rolls: 0, colors: new Map<string, ColorBreakdown>() };
      b.rolls += a.qtyRoll;
      const ck = `${a.warna}|${a.lengan}`;
      const c = b.colors.get(ck) ?? { warna: a.warna, lengan: a.lengan, rollCount: 0 };
      c.rollCount += a.qtyRoll;
      b.colors.set(ck, c);
      buckets.set(key, b);
    }
    const bucketList = Array.from(buckets.values());
    const poIds = await Promise.all(bucketList.map((b) => nextPoDisplayId("material_pos", "PO-SUP", [mrpId, b.vendor, b.supplier])));

    const undo: UndoStep[] = [];
    const report: string[] = [];
    const at = nowIso();
    try {
      // 1) Supplier di baris material tambahan.
      for (const m of rows) {
        const pick = pickOf.get(m.id as string)!;
        const old = { supplier: m.supplier ?? null };
        undo.push(async () => {
          await db.from("material_rows").update(old).eq("id", m.id);
        });
        mustWrite(await db.from("material_rows").update({ supplier: pick.supplier }).eq("id", m.id), "Gagal menyimpan supplier");
      }

      // 2) PO Material, langsung disetujui.
      undo.push(async () => {
        await db.from("material_pos").delete().in("id", poIds);
      });
      const log: PoApprovalEntry[] = [{ step: 1, role: "procurement", action: "APPROVED", at, note: `Tambahan warna sudah dibayar (${crId}), tanpa approval`, actorName: actor.actorName }];
      for (let i = 0; i < bucketList.length; i++) {
        const b = bucketList[i];
        const colorBreakdown = Array.from(b.colors.values());
        const amount = materialAmountForPo(harga.hargaKain, harga.hargaKainPks, b.supplier, colorBreakdown);
        mustWrite(
          await db.from("material_pos").insert({
            id: poIds[i],
            mrp_id: mrpId,
            vendor_produksi: b.vendor,
            supplier: b.supplier,
            warna: colorBreakdown.length === 1 ? colorBreakdown[0].warna : colorBreakdown.map((c) => c.warna).join(", "),
            lengan: colorBreakdown[0].lengan,
            roll_count: b.rolls,
            available_rolls: b.rolls,
            invoiced_rolls: 0,
            amount,
            entity: null,
            status: "WAITING_INVOICE",
            approved: true,
            days_since_po: 0,
            approval_level: 1,
            approval_log: log,
            approval_submitted_at: at,
            change_request_id: crId,
          }),
          "Gagal membuat PO Material"
        );
        mustWrite(
          await db.from("material_po_color_breakdown").insert(colorBreakdown.map((c) => ({ material_po_id: poIds[i], warna: c.warna, lengan: c.lengan, roll_count: c.rollCount, entitas: c.entitas ?? null }))),
          "Gagal menulis rincian warna PO Material"
        );
        report.push(`PO Material ${poIds[i]} (${b.supplier} → ${VENDOR_PRODUKSI[b.vendor]?.name ?? b.vendor}): ${b.rolls.toLocaleString("id-ID")} roll, Rp ${Math.round(amount).toLocaleString("id-ID")}, langsung disetujui. Pilih entitasnya sebelum membuat PV.`);
      }

      // 3) PO Produksi: qty dan nilai vendor bertambah.
      const hargaMaklon: HargaMaklonRow[] = (hargaMaklonRes.data ?? []).map((r) => ({
        id: r.id, kodeVendor: r.kode_vendor, namaVendor: r.nama_vendor, tipeLengan: r.tipe_lengan, jenisHarga: r.jenis_harga,
        kapasitasMin: r.kapasitas_min ?? undefined, kapasitasMax: r.kapasitas_max ?? undefined, harga: Number(r.harga),
      }));
      // Grup yang sudah ikut PO sebelumnya (dasar tarif bertingkat), di luar tambahan sudah dibayar yang belum punya PO.
      const sentGroupIds = new Set((allMatRes.data ?? []).filter((m) => m.sent_to_po_at && !(m.change_request_id && groupIds.has(m.lengan_group_id as string))).map((m) => m.lengan_group_id as string));
      const addedByVendor = new Map<string, AduanPolaRow[]>();
      for (const a of added) addedByVendor.set(a.vendor, [...(addedByVendor.get(a.vendor) ?? []), a]);
      for (const [vendor, rowsV] of addedByVendor) {
        const addedQty = rowsV.reduce((s, a) => s + a.qty, 0);
        const mk = (maklonRes.data ?? []).filter((m) => m.vendor_produksi === vendor && !m.is_fob);
        if (mk.length === 1) {
          const m = mk[0];
          const before = allAduan.filter((a) => a.vendor === vendor && sentGroupIds.has(a.lenganGroupId));
          const newAmount = Number(m.amount) + (maklonAmountForVendor(hargaMaklon, vendor, [...before, ...rowsV]) - maklonAmountForVendor(hargaMaklon, vendor, before));
          const old = { qty: m.qty, amount: m.amount };
          undo.push(async () => {
            await db.from("maklon_pos").update(old).eq("id", m.id);
          });
          mustWrite(await db.from("maklon_pos").update({ qty: Number(m.qty) + addedQty, amount: newAmount }).eq("id", m.id), "Gagal memperbarui PO Produksi");
          report.push(`PO Produksi ${m.id}: +${addedQty.toLocaleString("id-ID")} pcs, nilai Rp ${Math.round(Number(m.amount)).toLocaleString("id-ID")} menjadi Rp ${Math.round(newAmount).toLocaleString("id-ID")} (tanpa approval ulang).`);
        } else {
          const id = await nextPoDisplayId("maklon_pos", "PO-MKL", [mrpId, vendor]);
          const amount = maklonAmountForVendor(hargaMaklon, vendor, rowsV);
          undo.push(async () => {
            await db.from("maklon_pos").delete().eq("id", id);
          });
          mustWrite(
            await db.from("maklon_pos").insert({
              id, mrp_id: mrpId, vendor_produksi: vendor, qty: addedQty, amount, entity: "Tigalapan Indonesia", status: "FULL_WAITING_MATERIAL", approved: true,
              approval_level: 1, approval_log: [{ ...log[0] }], approval_submitted_at: at, is_fob: false, kategori: null,
            }),
            "Gagal membuat PO Produksi"
          );
          report.push(`PO Produksi ${id} (${VENDOR_PRODUKSI[vendor]?.name ?? vendor}): ${addedQty.toLocaleString("id-ID")} pcs, Rp ${Math.round(amount).toLocaleString("id-ID")}, langsung disetujui.`);
          await insertNotification(notif(`PO Produksi ${id} untuk ${mrpId} (tambahan warna) telah disetujui — cek menu PO Produksi Saya`, ["vendorMaklon"], vendor));
        }
      }
    } catch (e) {
      await runUndo(undo);
      throw new Error(`PO TIDAK dicatat (data dikembalikan): ${e instanceof Error ? e.message : String(e)}`);
    }
    await checkPoApproved(mrpId);
    await logInternalAction(actor, `Catat PO tambahan warna sudah dibayar ${crId} (${mrpId}): ${poIds.join(", ")}`, "material_pos", poIds[0]);
    await insertNotification(notif(`PO tambahan warna sudah dibayar untuk ${mrpId} (${crId}) dicatat Procurement: ${poIds.join(", ")}. Entitas dipilih Procurement di Paying Voucher sebelum PV + bukti bayar dibuat.`, ["finance"]));
    await insertNotification(notif(`PO tambahan warna sudah dibayar ${poIds.join(", ")} (${mrpId}) menunggu Procurement memilih entitas sebelum PV + bukti bayar bisa dibuat.`, ["procurement"]));
    after(() => freezeMaterialPoHpp([mrpId], poIds));
    return report;
  });
}

/** Gabungkan beberapa PO tambahan warna sudah dibayar jadi satu PO (owner 2026-12-16: supplier menagih satu invoice, sedangkan PO-nya terpisah per permintaan PPIC).
 *  Hanya PO dengan MRP, vendor produksi, dan supplier yang sama serta belum punya PV. Rincian warna dipindah ke PO bernomor paling dasar; PO lainnya jadi CANCELLED
 *  bernilai 0 bertanda "Digabung ke ...". PO Produksi tidak berubah (pcs-nya sudah ditambahkan saat PO dicatat). */
export async function mergePaidAdditionPosAction(poIds: string[]): Promise<ActionResult<string>> {
  return toActionResultKeepAuth(async () => {
    const actor = await requireInternalRoleWithActor("procurement", "update");
    const db = supabaseServer();
    const ids = Array.from(new Set(poIds));
    if (ids.length < 2) throw new Error("Pilih minimal 2 PO untuk digabung.");
    const [poRes, colorRes, pvRes] = await Promise.all([
      db.from("material_pos").select("id,mrp_id,vendor_produksi,supplier,status,entity,warna,lengan,invoiced_rolls,roll_count,available_rolls,amount,change_request_id,approval_log").in("id", ids),
      db.from("material_po_color_breakdown").select("material_po_id,warna,lengan,roll_count,entitas").in("material_po_id", ids),
      db.from("raw_material_invoices").select("id,po_id").in("po_id", ids),
    ]);
    if (poRes.error) throw new Error(missingColumn(poRes.error.message) ? PAID_ADDITION_COLUMN_MISSING : poRes.error.message);
    for (const r of [colorRes, pvRes]) if (r.error) throw new Error(r.error.message);
    // Nomor paling dasar (tanpa akhiran -2, -3) yang dipertahankan.
    const pos = (poRes.data ?? []).sort((a, b) => a.id.length - b.id.length || a.id.localeCompare(b.id));
    if (pos.length !== ids.length) throw new Error("Ada PO yang tidak ditemukan. Muat ulang halaman.");
    if (pos.some((p) => !p.change_request_id)) throw new Error("Hanya PO tambahan warna sudah dibayar yang bisa digabung di sini.");
    if (pos.some((p) => p.status === "CANCELLED")) throw new Error("Ada PO yang sudah dibatalkan. Muat ulang halaman.");
    if ((pvRes.data ?? []).length > 0 || pos.some((p) => Number(p.invoiced_rolls) > 0)) throw new Error("Ada PO yang sudah punya PV, jadi tidak bisa digabung.");
    const [target, ...sources] = pos;
    if (sources.some((p) => p.mrp_id !== target.mrp_id || p.vendor_produksi !== target.vendor_produksi || p.supplier !== target.supplier))
      throw new Error("PO yang digabung harus MRP, vendor produksi, dan supplier yang sama.");
    const entities = Array.from(new Set(pos.map((p) => p.entity).filter(Boolean))) as string[];
    if (entities.length > 1) throw new Error(`Entitas PO berbeda (${entities.join(" dan ")}). Samakan dulu sebelum digabung.`);
    const entity = entities[0] ?? null;

    const combined = new Map<string, ColorBreakdown>();
    for (const c of colorRes.data ?? []) {
      if (!(Number(c.roll_count) > 0)) continue;
      const key = `${c.warna}|${c.lengan}`;
      const cur = combined.get(key) ?? { warna: c.warna as string, lengan: c.lengan as Lengan, rollCount: 0 };
      cur.rollCount += Number(c.roll_count);
      combined.set(key, cur);
    }
    const colors = Array.from(combined.values());
    if (colors.length === 0) throw new Error("Tidak ada rincian warna untuk digabung.");
    const rolls = colors.reduce((s, c) => s + c.rollCount, 0);
    const { hargaKain, hargaKainPks } = await fetchHargaTables(db);
    const amount = materialAmountForPo(hargaKain, hargaKainPks, target.supplier, colors);
    const sourceIds = sources.map((p) => p.id);
    const at = nowIso();

    const undo: UndoStep[] = [];
    try {
      const originalTargetColors = (colorRes.data ?? []).filter((c) => c.material_po_id === target.id);
      undo.push(async () => {
        await db.from("material_po_color_breakdown").delete().eq("material_po_id", target.id);
        if (originalTargetColors.length > 0) await db.from("material_po_color_breakdown").insert(originalTargetColors);
      });
      mustWrite(await db.from("material_po_color_breakdown").delete().eq("material_po_id", target.id), "Gagal menyusun ulang rincian warna");
      mustWrite(
        await db.from("material_po_color_breakdown").insert(colors.map((c) => ({ material_po_id: target.id, warna: c.warna, lengan: c.lengan, roll_count: c.rollCount, entitas: entity }))),
        "Gagal menulis rincian warna gabungan"
      );

      undo.push(async () => {
        await db.from("material_pos").update({ warna: target.warna, lengan: target.lengan, roll_count: target.roll_count, available_rolls: target.available_rolls, amount: target.amount, entity: target.entity }).eq("id", target.id);
      });
      mustWrite(
        await db
          .from("material_pos")
          .update({ warna: colors.length === 1 ? colors[0].warna : colors.map((c) => c.warna).join(", "), lengan: colors[0].lengan, roll_count: rolls, available_rolls: rolls, amount, entity })
          .eq("id", target.id),
        "Gagal memperbarui PO gabungan"
      );

      for (const s of sources) {
        undo.push(async () => {
          await db.from("material_pos").update({ status: s.status, roll_count: s.roll_count, available_rolls: s.available_rolls, amount: s.amount, approval_log: s.approval_log }).eq("id", s.id);
          for (const c of (colorRes.data ?? []).filter((x) => x.material_po_id === s.id))
            await db.from("material_po_color_breakdown").update({ roll_count: c.roll_count }).eq("material_po_id", s.id).eq("warna", c.warna).eq("lengan", c.lengan);
        });
        const log = [...((s.approval_log ?? []) as PoApprovalEntry[]), { step: 2, role: "procurement", action: "APPROVED", at, note: `${MERGED_PO_NOTE}${target.id}`, actorName: actor.actorName }];
        mustWrite(await db.from("material_pos").update({ status: "CANCELLED", roll_count: 0, available_rolls: 0, amount: 0, approval_log: log }).eq("id", s.id), `Gagal menutup PO ${s.id}`);
        mustWrite(await db.from("material_po_color_breakdown").update({ roll_count: 0 }).eq("material_po_id", s.id), `Gagal memindahkan rincian warna ${s.id}`);
      }
    } catch (e) {
      await runUndo(undo);
      throw new Error(`PO TIDAK digabung (data dikembalikan): ${e instanceof Error ? e.message : String(e)}`);
    }

    await logInternalAction(actor, `Gabung PO tambahan warna sudah dibayar ${sourceIds.join(", ")} ke ${target.id} (${rolls} roll)`, "material_pos", target.id);
    await insertNotification(notif(`PO ${sourceIds.join(", ")} digabung ke ${target.id} (${rolls} roll) oleh Procurement karena satu invoice supplier.`, ["finance"]));
    after(() => freezeMaterialPoHpp([target.mrp_id], [target.id]));
    return target.id;
  });
}

/** Tandai PV tambahan sudah dibayar sebagai lunas + simpan bukti bayarnya (dipakai saat PV dibuat dan untuk mengunggah ulang bila gagal). */
async function markPaidAdditionInvoicePaid(db: SupabaseClient, invoiceId: string, proof: AttachmentFileInput, actorName: string): Promise<void> {
  const uploadedAt = nowIso();
  const { error: proofErr } = await db.from("invoice_payment_proofs").upsert({ invoice_id: invoiceId, data_url: proof.dataUrl, file_name: proof.fileName ?? null, uploaded_at: uploadedAt });
  if (proofErr) throw new Error(`Gagal menyimpan bukti bayar: ${proofErr.message}`);
  mustWrite(
    await db.from("raw_material_invoices").update({ status: "PAID", paid_at: today(), bukti_bayar_at: uploadedAt, bukti_bayar_file_name: proof.fileName ?? null }).eq("id", invoiceId).eq("status", "INVOICED"),
    "Gagal menandai PV lunas"
  );
  await stampActor(db, "raw_material_invoices", [invoiceId], { paid_by: actorName });
  const { data: inv } = await db.from("raw_material_invoices").select("mrp_id").eq("id", invoiceId).maybeSingle();
  if (inv?.mrp_id) {
    const { data: mrpRow } = await db.from("mrp").select("first_payment_at").eq("id", inv.mrp_id).single();
    if (mrpRow && !mrpRow.first_payment_at) await db.from("mrp").update({ first_payment_at: today() }).eq("id", inv.mrp_id);
  }
}

/** Simpan (ganti) bukti DP satu PV. Satu PV = satu set file DP di attachment_files (kind INVOICE_DP_PROOF). */
async function saveInvoiceDpProof(db: SupabaseClient, invoiceId: string, proof: AttachmentFileInput): Promise<void> {
  checkAttachmentFile("INVOICE_DP_PROOF", proof);
  const { error: delErr } = await db.from("attachment_files").delete().eq("kind", "INVOICE_DP_PROOF").eq("ref_id", invoiceId);
  if (delErr) throw new Error(delErr.message.includes("attachment_files") ? ATTACHMENT_TABLE_MISSING : delErr.message);
  const { error } = await db.from("attachment_files").insert({ kind: "INVOICE_DP_PROOF", ref_id: invoiceId, data_url: proof.dataUrl, file_name: proof.fileName ?? null });
  if (error) throw new Error(`Gagal menyimpan bukti DP: ${error.message}`);
}

/** Langkah 2 Procurement: buat PV (isi sama dengan wizard PV biasa) untuk PO tambahan sudah dibayar.
 *  mode LUNAS (default): bukti = pelunasan, PV langsung Paid tanpa Finance.
 *  mode DP (owner 2026-12-17): yang sudah dibayar baru DP. Bukti yang diunggah = bukti DP; DP dicatat sebagai kredit deposit yang langsung dipotong dari PV
 *  (bookInvoiceImpl), PV TETAP INVOICED sehingga Finance membayar SISA-nya lewat alur Payment biasa dan mengunggah bukti pelunasan. */
export async function bookPaidAdditionInvoiceAction(poId: string, input: BookInvoiceInput, proof: AttachmentFileInput, mode: "LUNAS" | "DP" = "LUNAS"): Promise<ActionResult<string>> {
  return toActionResultKeepAuth(async () => {
    const actor = await requireInternalRoleWithActor("procurement", "create");
    if (!proof?.dataUrl?.startsWith("data:")) throw new Error(mode === "DP" ? "Bukti DP wajib diunggah." : "Bukti bayar wajib diunggah untuk tambahan warna yang sudah dibayar.");
    if (mode === "DP") {
      if (!(Math.round(Number(input.downpayment ?? 0)) > 0)) throw new Error('Pilihan "Baru DP": isi nominal Downpayment yang sudah dibayar.');
      checkAttachmentFile("INVOICE_DP_PROOF", proof);
    }
    const { data: poEnt, error: poEntErr } = await supabaseServer().from("material_pos").select("entity,faktur_pajak").eq("id", poId).maybeSingle();
    if (poEntErr) throw new Error(fakturColumnMissing(poEntErr.message) ? FAKTUR_COLUMN_MISSING : poEntErr.message);
    if (!poEnt?.entity) throw new Error("Entitas PO ini belum dipilih. Pilih dulu di wadah Tambahan warna sudah dibayar.");
    if (poEnt.faktur_pajak == null) throw new Error("Pilihan faktur pajak PO ini belum dipilih. Pilih dulu di wadah Tambahan warna sudah dibayar.");
    const invoiceId = await bookInvoiceImpl(poId, input, { paidAddition: true });
    if (mode === "DP") {
      try {
        await saveInvoiceDpProof(supabaseServer(), invoiceId, proof);
      } catch (e) {
        throw new Error(`PV ${invoiceId} sudah tercatat (menunggu pelunasan Finance), tetapi bukti DP gagal disimpan: ${e instanceof Error ? e.message : String(e)}. Unggah ulang lewat tombol "Ganti bukti DP" di wadah Tambahan warna sudah dibayar.`);
      }
      await logInternalAction(actor, `PV tambahan warna sudah dibayar ${invoiceId} (PO ${poId}) dicatat dengan DP Rp ${Math.round(Number(input.downpayment)).toLocaleString("id-ID")}; menunggu pelunasan Finance`, "raw_material_invoices", invoiceId);
      return invoiceId;
    }
    try {
      await markPaidAdditionInvoicePaid(supabaseServer(), invoiceId, proof, actor.actorName);
    } catch (e) {
      throw new Error(`PV ${invoiceId} sudah tercatat, tetapi bukti bayar gagal disimpan: ${e instanceof Error ? e.message : String(e)}. Unggah ulang lewat tombol "Upload bukti bayar" di wadah Tambahan warna sudah dibayar.`);
    }
    await logInternalAction(actor, `PV tambahan warna sudah dibayar ${invoiceId} (PO ${poId}) dicatat lunas dengan bukti bayar`, "raw_material_invoices", invoiceId);
    return invoiceId;
  });
}

/** Ganti bukti DP PV tambahan sudah dibayar yang masih menunggu pelunasan Finance (mis. langkah simpan bukti DP sempat gagal). */
export async function replaceInvoiceDpProofAction(invoiceId: string, proof: AttachmentFileInput): Promise<ActionResult<void>> {
  return toActionResultKeepAuth(async () => {
    const actor = await requireInternalRoleWithActor("procurement", "update");
    if (!proof?.dataUrl?.startsWith("data:")) throw new Error("Bukti DP wajib diunggah.");
    const db = supabaseServer();
    const { data: inv, error } = await db.from("raw_material_invoices").select("id,status,po_id").eq("id", invoiceId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!inv) throw new Error("PV tidak ditemukan.");
    if (inv.status !== "INVOICED") throw new Error("PV ini sudah dibayar Finance; bukti DP tidak bisa diganti lagi.");
    const { data: po, error: poErr } = await db.from("material_pos").select("change_request_id").eq("id", inv.po_id).maybeSingle();
    if (poErr) throw new Error(missingColumn(poErr.message) ? PAID_ADDITION_COLUMN_MISSING : poErr.message);
    if (!po?.change_request_id) throw new Error("PV ini bukan dari tambahan warna sudah dibayar.");
    const { count, error: dpErr } = await db.from("vendor_deposits").select("id", { count: "exact", head: true }).eq("kind", "DEBIT").eq("source_invoice_id", invoiceId);
    if (dpErr) throw new Error(dpErr.message);
    if (!count) throw new Error("PV ini tidak punya downpayment.");
    await saveInvoiceDpProof(db, invoiceId, proof);
    await logInternalAction(actor, `Bukti DP PV tambahan warna sudah dibayar ${invoiceId} diganti`, "raw_material_invoices", invoiceId);
  });
}

/** Unggah ulang bukti bayar PV tambahan sudah dibayar yang masih belum lunas (mis. langkah bukti bayar sempat gagal). */
export async function payPaidAdditionInvoiceAction(invoiceId: string, proof: AttachmentFileInput): Promise<ActionResult<void>> {
  return toActionResultKeepAuth(async () => {
    const actor = await requireInternalRoleWithActor("procurement", "update");
    if (!proof?.dataUrl?.startsWith("data:")) throw new Error("Bukti bayar wajib diunggah.");
    const db = supabaseServer();
    const { data: inv, error } = await db.from("raw_material_invoices").select("id,status,po_id").eq("id", invoiceId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!inv) throw new Error("PV tidak ditemukan.");
    if (inv.status !== "INVOICED") throw new Error("PV ini sudah lunas atau sudah berjalan.");
    const { data: po, error: poErr } = await db.from("material_pos").select("change_request_id").eq("id", inv.po_id).maybeSingle();
    if (poErr) throw new Error(missingColumn(poErr.message) ? PAID_ADDITION_COLUMN_MISSING : poErr.message);
    if (!po?.change_request_id) throw new Error("PV ini bukan dari tambahan warna sudah dibayar; pembayarannya lewat Finance.");
    await markPaidAdditionInvoicePaid(db, invoiceId, proof, actor.actorName);
    await logInternalAction(actor, `Bukti bayar PV tambahan warna sudah dibayar ${invoiceId} diunggah`, "raw_material_invoices", invoiceId);
  });
}
