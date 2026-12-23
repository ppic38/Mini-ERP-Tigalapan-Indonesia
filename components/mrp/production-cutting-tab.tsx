"use client";

import { PicText } from "@/components/mrp/actor-tag";
import { Fragment, useMemo, useState } from "react";
import { ColumnMenu, useColumnVisibility } from "@/components/ui/column-menu";
import { Info, ChevronRight, Lock, Pencil, TriangleAlert } from "lucide-react";
import { NumberInput } from "@/components/mrp/number-input";
import { StatusPill, lencanaSeragam } from "@/components/ui/status-pill";
import { RollTargetNote } from "@/components/mrp/roll-target-note";
import { RollDetailModal } from "@/components/mrp/roll-detail-modal";
import { estimateRollTarget } from "@/lib/mrp/rollTarget";
import { Button } from "@/components/ui/button";
import { Tabs } from "@/components/ui/tabs";
import { SizeQtyControl } from "@/components/mrp/size-qty-control";
import { useMrpStore } from "@/lib/mrp/store";
import { MultiFileInput } from "@/components/mrp/multi-file-input";
import { saveExtraAttachments, type AttachFile } from "@/lib/mrp/attachments";
import { useVendorAuthStore } from "@/lib/mrp/vendor-auth-store";
import { alertDialog } from "@/components/ui/confirm-dialog";
import {
  availableRollsByAduanRow,
  restingRollPoolByColor,
  rollPoolKey,
  startedRollsForAduan,
  formatDateTime,
  formatDecimal,
  formatDuration,
  lockedClaimKeys,
  colorProductionStarted,
  materialClaimsList,
  materialClaimStage,
  materialReceivedForMaklon,
  mrpProductionStarted,
  restingCandidateRolls,
  mrpIdsWithAssignedSafety,
  restingMinutes,
  restingSessionGroups,
  rollsInResi,
  SIZE_ORDER,
  KIDS_SIZES,
  sizeIndex,
  sizeShiftLabel,
  targetSizesForBatch,
  weightVariance,
  getWeightTolerancePct,
  localDateString,
  YIELD_ALERT_THRESHOLD_PCT,
  type MaterialClaimStage,
  type RestingCandidateRoll,
} from "@/lib/mrp/derive";
import { countCuttingAwaitingUpdateForMrp, pendingMarker } from "@/lib/shell/badges";
import { RESTING_TARGET_MINUTES } from "@/lib/mrp/seed";
import { SysadminBatchActions } from "@/components/sysadmin/batch-corrections";
import type { AduanPolaRow, Lengan, ProductionBatch, Usia } from "@/lib/mrp/types";
import { knownSizesForMrp } from "@/components/mrp/rework-parts";
import { KategoriBanner } from "@/components/vendor-maklon/kategori-banner";
import { compareJenis, jenisTampilanOf, kelompokLabel, sortByJenis } from "@/lib/mrp/kategoriTampilan";

/** Item 3.2 (feedback batch 2026-09-04): kompres foto bukti di BROWSER sebelum dikirim ke Server
 *  Action (limit body 1 MB default Next.js, lihat next.config.ts) -- resize ke sisi terpanjang maks
 *  1280px, JPEG quality 0.7. Dikembalikan sebagai data-URI (sama pola penyimpanan seperti
 *  buktiPvDataUrl di PV, lihat types.ts) supaya tidak butuh Supabase Storage. */
async function compressImageToDataUrl(file: File): Promise<string> {
  const raw = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error("Gagal membaca file foto."));
    reader.readAsDataURL(file);
  });
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Gagal membaca gambar."));
    el.src = raw;
  });
  const MAX_EDGE = 1280;
  let { width, height } = img;
  if (width > MAX_EDGE || height > MAX_EDGE) {
    if (width >= height) {
      height = Math.round((height / width) * MAX_EDGE);
      width = MAX_EDGE;
    } else {
      width = Math.round((width / height) * MAX_EDGE);
      height = MAX_EDGE;
    }
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Browser tidak mendukung kompresi foto (canvas).");
  ctx.drawImage(img, 0, 0, width, height);
  return canvas.toDataURL("image/jpeg", 0.7);
}

const MAX_CLAIM_PHOTO_BYTES = 700 * 1024;

function dataUrlApproxBytes(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(",");
  const b64 = commaIdx === -1 ? dataUrl : dataUrl.slice(commaIdx + 1);
  return Math.round(b64.length * 0.75);
}

/** Item 16 (Decided OQ3: per roll, grouped under warna headings) -- batch "butuh Input Hasil
 *  Cutting" kalau belum pernah dicutting SAMA SEKALI, ATAU sudah dicutting tapi hasil aduannya
 *  masih kosong/nol semua (item 18.3 "Perbaiki Hasil Cutting"). Batch yang sudah lengkap TIDAK
 *  butuh aksi lagi -- tidak ikut modal grup. */
function batchNeedsCuttingInput(b: ProductionBatch): boolean {
  if (!b.cuttingAt) return true;
  if (!b.sizeQty || Object.keys(b.sizeQty).length === 0) return true;
  return Object.values(b.sizeQty).every((v) => !v || v <= 0);
}

/** Aturan owner 2026-11-10 (menggantikan aturan 2026-10-23 "terkunci begitu Finish Good > 0 atau roll ditutup"): hasil cutting sebuah roll baru terkunci kalau roll itu sudah masuk
 *  resi pengiriman. Selama belum, cutting boleh diedit walau Finish Good sudah diisi atau roll sudah ditutup (mis. ada sisa kain sehingga hasil cutting bertambah),
 *  asal tiap size tidak lebih kecil dari Finish Good-nya (cek di modal dan di server, updateBatchesToCuttingImpl). */
function batchCuttingLocked(b: ProductionBatch, inResi: Set<string>): boolean {
  return inResi.has(b.id);
}

/** Alasan kunci untuk ditampilkan: roll sudah masuk resi pengiriman. */
function batchLockReasonText(batches: ProductionBatch[], inResi: Set<string>): string {
  const resi = batches.filter((bt) => inResi.has(bt.id)).length;
  return resi > 0 ? `${resi} roll sudah masuk resi pengiriman` : "";
}

type AduanGroup = { key: string; jenis: string; kode: string; lengan: Lengan; rows: (AduanPolaRow & { available: number })[]; totalQty: number; totalAvailable: number; totalStarted: number; totalMissing: number };

/** 1 baris di "List roll" (sebelum Resting): roll yang sudah dipilih lewat popup + isian per roll. */
type RollLine = { id: string; roll: RestingCandidateRoll; netKg: number; gramasi: number; setting: string; codeRoll: string };

/** Selisih berat vs berat kotor -- untuk roll hasil Migrasi Data Awal (isSynthetic) TIDAK pernah
 *  `claimable`: berat kotornya cuma catatan awal, bukan invoice supplier, jadi tidak ada klaim yang
 *  bisa diajukan & selisih tidak boleh memblokir Resting. */
function rollVariance(roll: RestingCandidateRoll, netKg: number) {
  // Berat bersih belum diisi (kosong = 0): belum ada selisih yang bisa dinilai -- bukan "100% lebih ringan".
  if (!(netKg > 0)) return { diff: 0, pct: 0, withinTolerance: true, claimable: false };
  const v = weightVariance(roll.grossKg, netKg);
  return roll.isSynthetic ? { ...v, claimable: false } : v;
}

// Kolom baris GRUP "Material dalam produksi" -- Kode·lengan (+ "Resting ke-N dari M" kalau kode itu
// diresting >1 kali) | Warna | Roll | Resting | Cutting | Durasi (+ peringatan kurang dari target) |
// Hasil Aduan/Yield | expander. Revisi 2026-10-07 (owner: tabel terlalu lebar): kolom MRP dibuang (MRP
// sudah dipilih lewat filter di atas), Part jadi label kecil hanya kalau perlu, Durasi & Status Resting
// digabung. Item 5 (feedback
// batch 2026-09-05): 1 baris = 1 SESI RESTING ("Part", lihat restingSessionGroups di
// lib/mrp/derive.ts); Code roll, Gramasi & Setting ada di sub-tabel per-roll (CUTTING_BATCH_COLUMNS).
// Revisi 2026-11-10 (owner): kolom tabel ini bisa ditampilkan/disembunyikan lewat menu "Kolom"; PIC Resting dan PIC Cutting tidak tampil bawaan. Kode Aduan, Cutting (tombol input/edit)
// dan Detail selalu tampil. `min` = lebar minimum kolom (px), dipakai menghitung lebar minimum tabel supaya tabel tidak digulir lebih lebar dari kolom yang tampil.
const SESSION_COLS: { key: string; label: string; width: string; min: number; fixed?: boolean }[] = [
  { key: "kode", label: "Kode", width: "minmax(90px,0.7fr)", min: 90, fixed: true },
  { key: "warna", label: "Warna", width: "minmax(200px,2fr)", min: 200 },
  { key: "roll", label: "Roll", width: "minmax(56px,0.4fr)", min: 56 },
  { key: "resting", label: "Resting", width: "minmax(110px,0.9fr)", min: 110 },
  { key: "cutting", label: "Cutting", width: "minmax(150px,1fr)", min: 150, fixed: true },
  { key: "picResting", label: "PIC Resting", width: "minmax(120px,0.7fr)", min: 120 },
  { key: "picCutting", label: "PIC Cutting", width: "minmax(120px,0.7fr)", min: 120 },
  { key: "hasil", label: "Hasil / target", width: "minmax(110px,0.9fr)", min: 110 },
  // "yield" ikut tampil/sembunyi bersama "hasil" (tidak punya pilihan sendiri di menu Kolom).
  { key: "yield", label: "Yield", width: "minmax(76px,0.6fr)", min: 76 },
  { key: "detail", label: "", width: "44px", min: 44, fixed: true },
];
const SESSION_COLS_DEFAULT = ["warna", "roll", "resting", "hasil"];
const SESSION_HEAD_ALIGN: Record<string, string> = { roll: "text-center", resting: "text-center", cutting: "text-center", hasil: "text-right", yield: "text-center" };

/** Tanggal tanpa tahun + jam ("08/12 11.10"); tanggal lengkap muncul saat disorot. */
function TglJam({ iso }: { iso: string }) {
  const d = new Date(iso);
  return (
    <span title={formatDateTime(iso)} className="whitespace-nowrap">
      {d.toLocaleDateString("id-ID", { day: "2-digit", month: "2-digit" })} <span className="text-text-muted">{d.toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" })}</span>
    </span>
  );
}

// Kolom sub-tabel PER ROLL (ditampilkan begitu 1 baris grup di atas di-expand) -- Warna | Code
// roll | Gramasi | Setting | Cutting | Hasil Aduan/Yield | Detail Size.
const CUTTING_BATCH_COLUMNS = "minmax(150px,1fr) minmax(130px,0.8fr) minmax(90px,0.5fr) minmax(110px,0.7fr) minmax(150px,0.9fr) minmax(170px,1fr) minmax(230px,1.4fr)";

// Kolom "List roll": Roll (warna + code roll) | Berat kotor | Target cutting | Berat bersih (+ selisih) | Gramasi | Setting | Aksi.
const LIST_GRID = "minmax(170px,1.1fr) minmax(110px,0.7fr) minmax(250px,1.5fr) minmax(140px,0.9fr) minmax(100px,0.6fr) minmax(140px,0.9fr) minmax(130px,0.8fr)";

/** Nama pelaku unik dari beberapa roll (satu sesi resting bisa dikerjakan >1 orang), digabung " | " (ditampilkan sebagai daftar username oleh PicText); kosong = tampil "-". */
function uniqueNames(xs: (string | undefined)[]): string | undefined {
  const u = Array.from(new Set(xs.filter((x): x is string => !!x)));
  return u.length > 0 ? u.join(" | ") : undefined;
}

export function ProductionCuttingTab({ vendorId }: { vendorId: string }) {
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const deliveryKolis = useMrpStore((s) => s.deliveryKolis);
  // Roll yang sudah masuk resi pengiriman: hasil cuttingnya tidak bisa diedit lagi (lihat batchCuttingLocked).
  const rollsInResiSet = useMemo(() => rollsInResi(deliveryKolis), [deliveryKolis]);
  // Kolom tabel "Input Resting dan Cutting" yang tampil (diingat di browser). Kolom yang disembunyikan hanya hilang di layar lebar; tampilan HP tidak berubah.
  const [sessionCols, toggleSessionCol] = useColumnVisibility("cutting-sesi-kolom-v1", SESSION_COLS_DEFAULT);
  const visibleSessionCols = SESSION_COLS.filter((c) => c.fixed || sessionCols.has(c.key === "yield" ? "hasil" : c.key));
  const sessionGrid = visibleSessionCols.map((c) => c.width).join(" ");
  const sessionMinW = visibleSessionCols.reduce((sum, c) => sum + c.min, 0) + (visibleSessionCols.length - 1) * 20 + 32;
  const hideCol = (key: string) => (sessionCols.has(key) ? "" : " lg:hidden");
  const maklonPOs = useMrpStore((s) => s.maklonPOs);
  const invoices = useMrpStore((s) => s.invoices);
  const productionBatches = useMrpStore((s) => s.productionBatches);
  const startProductionBatches = useMrpStore((s) => s.startProductionBatches);
  // Persetujuan akun utama atas hasil cutting kurang dari target (migration 0068, opsional per vendor).
  const isMainAccount = !useVendorAuthStore((s) => s.actor);
  const decideCuttingApproval = useMrpStore((s) => s.decideCuttingApproval);
  const [rejectTarget, setRejectTarget] = useState<{ ids: string[]; label: string } | null>(null);
  const [rejectNote, setRejectNote] = useState("");
  const [decidingKey, setDecidingKey] = useState<string | null>(null);
  // saveGroup pakai updateBatchesToCutting (1 round-trip utk semua roll grup, lihat komentar
  // saveGroup di bawah). Fungsi single-nya (updateBatchToCutting) tidak dipakai di sini.
  const updateBatchesToCutting = useMrpStore((s) => s.updateBatchesToCutting);
  const receiveRawMaterialRoll = useMrpStore((s) => s.receiveRawMaterialRoll);
  const submitRollDefectClaim = useMrpStore((s) => s.submitRollDefectClaim);
  const materialClaimResolutions = useMrpStore((s) => s.materialClaimResolutions);
  const materialClaimReturRequests = useMrpStore((s) => s.materialClaimReturRequests);
  const materialClaimReturDeliveries = useMrpStore((s) => s.materialClaimReturDeliveries);
  const materialClaimReturReceipts = useMrpStore((s) => s.materialClaimReturReceipts);
  // Flow bertahap 2026-09-11 (C1 di spec) -- dipakai hanya untuk teks banner (KLAIM_DITERIMA /
  // PV_DIBUAT), TIDAK mengubah status terkunci/tidaknya roll.
  const materialClaimAcceptances = useMrpStore((s) => s.materialClaimAcceptances);
  const materialClaimReplacements = useMrpStore((s) => s.materialClaimReplacements);
  const confirmMaterialClaimReturReceived = useMrpStore((s) => s.confirmMaterialClaimReturReceived);

  const [selectedMrpId, setSelectedMrpId] = useState("");
  const [selectedGroupKey, setSelectedGroupKey] = useState("");
  // Tab lengan di tabel Aduan pola (sama seperti Good Receive): Pendek dulu, Panjang kalau hanya itu.
  const [aduanLengan, setAduanLengan] = useState<"PENDEK" | "PANJANG">("PENDEK");
  // Revisi 2026-09-20 (owner): mode tampilan tabel Aduan pola -- "ADUAN" (default, seperti semula: mulai dari aduan
  // pola) atau "WARNA" (mulai dari warna yang bahannya sudah diterima, baru pilih aduan polanya).
  const [aduanView, setAduanView] = useState<"ADUAN" | "WARNA">("ADUAN");
  const [warnaOpen, setWarnaOpen] = useState("");
  // Tab lengan untuk tabel "Input Resting dan Cutting" (terpisah dari tab tabel Aduan pola).
  // null = otomatis (Pendek kalau ada sesinya, kalau tidak Panjang); terisi begitu user mengklik tab.
  const [sessionLengan, setSessionLengan] = useState<"PENDEK" | "PANJANG" | null>(null);
  // Filter kategori tabel itu (owner 2026-12-23): null = otomatis (kategori pertama), "SEMUA" = semua kategori.
  const [sessionKategori, setSessionKategori] = useState<string | null>(null);
  // Filter kode aduan pola tabel itu; "" = semua.
  const [sessionKode, setSessionKode] = useState("");
  // HP (owner 2026-10-30): filter status cutting & tanggal resting di daftar sesi. Hanya penyaring tampilan; kontrolnya
  // disembunyikan di tablet/desktop, jadi di sana nilainya tetap bawaan (semua).
  const [sessionStatusFilter, setSessionStatusFilter] = useState<"ALL" | "BELUM" | "SUDAH">("ALL");
  const [sessionDateFilter, setSessionDateFilter] = useState("");
  // Daftar roll dalam proses klaim dibuka lewat popup (bukan container yang selalu terbuka).
  const [claimListOpen, setClaimListOpen] = useState(false);
  // Revisi 2026-09-19 (owner, alur Cutting baru): tahap "Timbang roll" yang berdiri sendiri DIHAPUS.
  // Begitu Good Receive selesai, roll langsung masuk pilihan aduan pola. Di sini user memilih warna ->
  // mencentang roll di popup -> roll masuk "List roll", tempat berat bersih (kg), gramasi, setting &
  // pengajuan claim diisi. Waktu MULAI resting dicatat otomatis saat tombol Resting diklik (tidak ada
  // lagi field tanggal/jam manual).
  const [lines, setLines] = useState<RollLine[]>([]);
  // Popup form "Tambah roll": langkah 1 pilih warna (hanya yang bahannya sudah diterima), langkah 2 tentukan jumlah roll.
  const [pickOpen, setPickOpen] = useState(false);
  // Revisi 2026-10-05 (owner): popup "Tambah roll" boleh memilih LEBIH DARI SATU warna sekaligus (satu aduan pola
  // bisa mencakup beberapa warna) -- urutan = prioritas pengisian saat jumlah roll < total.
  const [pickWarnas, setPickWarnas] = useState<string[]>([]);
  const [pickChecked, setPickChecked] = useState<Set<string>>(new Set());
  const [pickQuery, setPickQuery] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [restingError, setRestingError] = useState<string | null>(null);

  // Dialog claim per roll di List roll: "BERAT" (selisih berat bersih vs kotor di luar toleransi) atau
  // "FISIK" (cacat: shading/kotor/dll) -- foto bukti WAJIB untuk keduanya.
  const [claimLineId, setClaimLineId] = useState<string | null>(null);
  const [claimKind, setClaimKind] = useState<"BERAT" | "FISIK">("BERAT");
  const [claimNote, setClaimNote] = useState("");
  // Foto bukti klaim: boleh lebih dari satu (maks 5); Procurement membukanya lewat satu tombol "Lihat / Download".
  const [claimFiles, setClaimFiles] = useState<AttachFile[]>([]);
  const [claimSubmitting, setClaimSubmitting] = useState(false);
  const [claimError, setClaimError] = useState<string | null>(null);
  // Ref ke <input type="file"> supaya "Ganti foto" bisa ikut mengosongkan value DOM-nya, bukan cuma
  // state React -- tanpa ini memilih file YANG SAMA lagi tidak memicu onChange.

  // Modal "Input Hasil Cutting" di-scope ke SATU SESI RESTING ("Part") -- `activeCuttingGroupKey`
  // berisi RestingSessionGroup.key penuh (mrpId|kode|lengan|restingAt).
  const [activeCuttingGroupKey, setActiveCuttingGroupKey] = useState<string | null>(null);
  // Hasil aduan AKTUAL per roll (qty per size), keyed per batch id.
  const [cuttingSizeDraft, setCuttingSizeDraft] = useState<Record<string, Record<string, number>>>({});
  // Keadaan roll saat modal Input/Edit Hasil Cutting dibuka (anti-timpa antar tim, lihat openCuttingGroupModal).
  const [cuttingBase, setCuttingBase] = useState<Record<string, { cuttingAt: string | null; sizeQty: Record<string, number> }>>({});
  // Alih size sisa kain (owner 2026-10-04, migration 0062): per roll, per size ASAL -> { size tujuan, qty }.
  // `cuttingSizeDraft` hanya berisi hasil di size-nya sendiri (TANPA pcs hasil alih); pcs alih ditambahkan
  // ke size tujuan saat Simpan (mergedSizeQty), dan dikurangkan lagi saat modal dibuka untuk edit.
  const [cuttingShiftDraft, setCuttingShiftDraft] = useState<Record<string, Record<string, { to: string; qty: number }>>>({});
  // Hasil tambahan dari sisa kain per roll (migration 0084): lengan, usia, size, qty -- baju lain dari kain yang bersisa setelah target tercapai.
  const [cuttingExtraDraft, setCuttingExtraDraft] = useState<Record<string, { lengan: Lengan; usia: Usia; size: string; qty: number }[]>>({});
  // BUG FIX (2026-09-09): error server (mis. grup sudah dikunci "Final Produksi") ditangkap &
  // ditampilkan di modal supaya user tahu PERSIS kenapa gagal.
  const [cuttingGroupError, setCuttingGroupError] = useState<string | null>(null);
  // Item 14: mode "edit" (dibuka lewat "Edit ✎") mencakup SEMUA roll sesi ini, bukan cuma yang belum diisi.
  const [cuttingGroupEditAll, setCuttingGroupEditAll] = useState(false);
  // Item 5: expand/collapse per SESI RESTING ("Part") di tabel "Material dalam produksi".
  const [expandedSessions, setExpandedSessions] = useState<Set<string>>(new Set());
  function toggleSessionExpanded(key: string) {
    setExpandedSessions((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  const claimDicts = {
    resolutions: materialClaimResolutions,
    returRequests: materialClaimReturRequests,
    returDeliveries: materialClaimReturDeliveries,
    returReceipts: materialClaimReturReceipts,
  };
  // Roll yang terkunci klaim (atau klaimnya sudah selesai & digantikan) tidak boleh muncul di pilihan.
  const lockedKeys = lockedClaimKeys(invoices, claimDicts);

  const activeStages: string[] = ["PARTIAL_WAITING_MATERIAL", "FULL_WAITING_MATERIAL", "PRODUCTION", "PARTIAL_PRODUCTION"];
  // BUG FIX (2026-09-09): status PO maklon bisa auto-advance LEWAT "PRODUCTION", tapi kalau masih ada
  // roll yang belum di-resting / belum diisi hasil cutting-nya, MRP itu TETAP harus muncul di dropdown
  // ini -- terlepas dari status resmi PO-nya.
  const assignedSafety = mrpIdsWithAssignedSafety(vendorId, invoices);
  const readyMrpIds = Array.from(
    new Set(
      maklonPOs
        .filter(
          (p) =>
            p.vendorProduksi === vendorId &&
            p.approved &&
            // Revisi 2026-09-20: roll yang sudah diterima BARU muncul di sini setelah "Mulai Produksi" ditekan
            // di Good Receive (PO tidak lagi *_WAITING_MATERIAL). Pekerjaan yang sudah berjalan (batch yang
            // masih butuh input cutting) tetap tampil apa pun status PO-nya.
            ((mrpProductionStarted(p.mrpId, vendorId, maklonPOs) &&
              ((activeStages.includes(p.status) && materialReceivedForMaklon(p.mrpId, vendorId, invoices)) ||
                restingCandidateRolls(p.mrpId, vendorId, invoices, productionBatches, lockedKeys, maklonPOs).length > 0)) ||
              // Roll safety yang disematkan PPIC bisa di-resting walau bahan MRP ini sendiri belum diterima.
              (assignedSafety.has(p.mrpId) && restingCandidateRolls(p.mrpId, vendorId, invoices, productionBatches, lockedKeys, maklonPOs).length > 0) ||
              productionBatches.some((b) => b.mrpId === p.mrpId && b.vendorProduksi === vendorId && batchNeedsCuttingInput(b)))
        )
        .map((p) => p.mrpId)
    )
  );
  // MRP yang SUDAH selesai (semua target tercapai, status PO pindah ke DELIVERY, tidak ada roll tersisa) tetap bisa dibuka untuk melihat riwayat
  // dan mengedit hasil cutting (selama roll belum masuk resi), seperti dropdown "sudah tercutting" di tab Finish Good. Tampil sebagai item biasa, satu daftar
  // dengan MRP yang masih berjalan, diurutkan dari MRP paling lama dibuat sampai terbaru (tanggal sama: nomor MRP).
  const doneMrpIdSet = new Set(productionBatches.filter((b) => b.vendorProduksi === vendorId).map((b) => b.mrpId));
  const dropdownMrps = mrpDetails
    .filter((d) => readyMrpIds.includes(d.mrp.id) || doneMrpIdSet.has(d.mrp.id))
    .sort((a, b) => {
      const ca = a.dates?.created ?? "";
      const cb = b.dates?.created ?? "";
      return ca !== cb ? (ca < cb ? -1 : 1) : a.mrp.id.localeCompare(b.mrp.id, undefined, { numeric: true });
    });

  const selectedDetail = mrpDetails.find((d) => d.mrp.id === selectedMrpId);
  const aduanRows = (selectedDetail?.aduanRows ?? []).filter((a) => a.vendor === vendorId);

  // Roll yang sedang DALAM PROSES KLAIM untuk MRP ini (terkunci) -- tetap ditampilkan supaya vendor
  // bisa mengonfirmasi roll pengganti yang sudah sampai ("Tandai Diterima"). Roll pengganti yang
  // sudah diterima (RETUR_DITERIMA) langsung muncul di pilihan aduan pola untuk ditimbang ulang.
  const claimRolls = selectedMrpId
    ? materialClaimsList(invoices)
        .filter((c) => c.mrpId === selectedMrpId && c.vendorProduksi === vendorId)
        .map((c) => ({
          claim: c,
          stage: materialClaimStage(
            c.key,
            materialClaimResolutions,
            materialClaimReturRequests,
            materialClaimReturDeliveries,
            materialClaimReturReceipts,
            materialClaimReplacements,
            materialClaimAcceptances
          ) as MaterialClaimStage,
        }))
        .filter((x) => x.stage !== "SELESAI" && x.stage !== "RETUR_DITERIMA")
    : [];
  function stageBanner(stage: MaterialClaimStage, isDefect: boolean, deliveryNote?: string): string {
    switch (stage) {
      case "BELUM":
        return isDefect
          ? "Diklaim CACAT FISIK -- sudah dikirim ke Procurement (lihat Klaim Material). Roll TERKUNCI sampai Procurement atur retur & kirim roll pengganti."
          : "Selisih berat kurang dari toleransi -- sudah dikirim ke Procurement (lihat Klaim Material). Roll TERKUNCI sampai Procurement atur retur & kirim roll pengganti.";
      case "RETUR_DIMINTA":
        return "Retur sudah diminta Procurement ke supplier -- menunggu roll pengganti dikirim.";
      case "RETUR_DIKIRIM":
        return `Roll pengganti sudah dikirim Procurement${deliveryNote ? ` (${deliveryNote})` : ""} -- sudah diterima fisik?`;
      case "KLAIM_DITERIMA":
        return "Klaim sudah diterima Procurement -- menunggu PV pengganti dibuat.";
      case "PV_DIBUAT":
        return "PV pengganti sudah dibuat Procurement -- roll pengganti akan datang sebagai roll BARU di Good Receive.";
      default:
        return "";
    }
  }

  // Jatah tiap baris = min(sisa kebutuhan baris, kolam roll bebas warna itu), TIDAK bergantung urutan baris (vendor bebas memprioritaskan kode
  // aduan); semua baris satu warna (Pendek maupun Panjang) berbagi satu kolam roll fisik, lihat availableRollsByAduanRow. Jumlah gabungan per warna
  // diambil dari kolam (rollPoolByColor), bukan dengan menjumlahkan jatah antar baris.
  const availableByRow = selectedMrpId ? availableRollsByAduanRow(aduanRows, invoices, productionBatches, selectedMrpId, lockedKeys, maklonPOs) : {};
  const rollPoolByColor = selectedMrpId ? restingRollPoolByColor(aduanRows, invoices, productionBatches, selectedMrpId, lockedKeys, maklonPOs) : new Map<string, number>();
  const groups = new Map<string, AduanGroup>();
  for (const row of aduanRows) {
    const available = availableByRow[row.id] ?? 0;
    // Kode aduan yang sama di kategori berbeda (mis. "M-XL" REGULER dan TUNIK) jadi kelompok sendiri-sendiri (owner 2026-12-23): dulu digabung dan
    // seluruhnya masuk kategori warna PERTAMA, sehingga jumlah per kategori berbeda dengan mode Per Warna.
    const jenis = jenisTampilanOf(selectedMrpId, row.warna, row.lengan, mrpDetails);
    const key = jenis + "|" + row.kode + "|" + row.lengan;
    const g = groups.get(key) ?? { key, jenis, kode: row.kode, lengan: row.lengan, rows: [], totalQty: 0, totalAvailable: 0, totalStarted: 0, totalMissing: 0 };
    // Revisi 2026-09-20 (owner): roll yang SUDAH di-resting dicatat terpisah supaya kelihatan sisa yang
    // masih harus diterima -- belum diterima = kebutuhan aduan - sudah diresting - tersedia sekarang.
    const started = startedRollsForAduan(row.id, productionBatches);
    const missing = Math.max(0, row.qtyRoll - started - available);
    g.rows.push({ ...row, available });
    g.totalQty += row.qtyRoll;
    g.totalAvailable += available;
    g.totalStarted += started;
    g.totalMissing += missing;
    groups.set(key, g);
  }
  const groupList = Array.from(groups.values());
  const selectedGroup = groups.get(selectedGroupKey) ?? null;

  const candidates = selectedMrpId ? restingCandidateRolls(selectedMrpId, vendorId, invoices, productionBatches, lockedKeys, maklonPOs) : [];

  // Mulai produksi per warna (2026-10-22): bahan sudah diterima tapi belum dimulai. Dicek di kedua lengan karena roll warna yang sama dipakai bersama.
  function notStartedHint(warna: string): string | null {
    if (!selectedMrpId) return null;
    const menunggu = (["PENDEK", "PANJANG"] as const).filter(
      (l) =>
        !colorProductionStarted(selectedMrpId, vendorId, warna, l, maklonPOs) &&
        invoices.some((inv) => inv.mrpId === selectedMrpId && inv.destinationVendor === vendorId && (inv.rollArrivals[warna + "|" + l] ?? []).some((a) => !!a))
    );
    return menunggu.length > 0
      ? `${warna} · ${menunggu.join(" & ")}: bahan sudah diterima tetapi produksinya belum dimulai -- tekan "Mulai" untuk warna ini di Good Receive.`
      : null;
  }
  // Baris list yang rollnya sudah tidak tersedia lagi (mis. baru saja diklaim/terkunci) gugur otomatis.
  const visibleLines = lines.filter((l) => candidates.some((c) => c.claimKey === l.id));

  function pickMrp(mrpId: string) {
    setSelectedMrpId(mrpId);
    setSelectedGroupKey("");
    setLines([]);
    closePick();
    setRestingError(null);
    setSessionLengan(null);
    setSessionKategori(null);
    setSessionKode("");
  }

  function pickGroup(key: string) {
    if (selectedGroupKey === key) {
      setSelectedGroupKey("");
      setLines([]);
      closePick();
      return;
    }
    setSelectedGroupKey(key);
    setLines([]);
    closePick();
    setRestingError(null);
    // Revisi 2026-10-18 (owner): langsung buka popup "Tambah roll" -- tidak ada container kosong dulu. Container List roll baru
    // muncul setelah ada roll yang disimpan ke list (lihat builderPanel).
    // Revisi 2026-10-22 (owner): popup dibuka TANPA warna terpilih -- user harus memilih warna dulu, baru jumlah dan code roll muncul.
    const g = groups.get(key);
    const hasOpts = !!g && g.rows.some((r) => r.available > 0);
    if (hasOpts) {
      setPickOpen(true);
      setPickWarnas([]);
      setPickChecked(new Set());
      setPickQuery("");
    }
  }

  // Popup form "Tambah roll": hanya warna yang bahannya SUDAH diterima & masih punya sisa yang bisa
  // dipakai (belum diterima = tidak ditampilkan). Setelah warna dipilih, user menentukan JUMLAH roll
  // (stepper) -- code roll terpilih mengikuti urutan, dan bisa disesuaikan dengan centang manual.
  // Satu kode aduan bisa punya >1 baris dengan warna yang sama (mis. dua baris "S-XL" Burgundy): jatah dijumlahkan per warna, bukan diambil dari baris pertama saja.
  const warnaOptions = selectedGroup
    ? Array.from(new Set(selectedGroup.rows.map((r) => r.warna)))
        .map((warna) => ({
          warna,
          free: selectedGroup.rows.filter((r) => r.warna === warna).reduce((sum, r) => sum + r.available, 0) - visibleLines.filter((l) => l.roll.warna === warna).length,
        }))
        .filter((o) => o.free > 0)
    : [];
  // Roll BEBAS per warna (owner 2026-10-22): daftar menampilkan SEMUA roll yang masih bebas untuk warna itu (roll dipakai
  // bersama semua kode aduan warna ini sampai di-resting), sedangkan jatah aduan pola hanya membatasi JUMLAH yang boleh
  // dicentang per warna. Dulu daftar dipotong ke N roll pertama, sehingga operator tidak bisa memilih roll lain.
  const pickGroupsData = selectedGroup
    ? pickWarnas.flatMap((w) => {
        const rowsOfWarna = selectedGroup.rows.filter((r) => r.warna === w);
        if (rowsOfWarna.length === 0) return [];
        const available = rowsOfWarna.reduce((sum, r) => sum + r.available, 0);
        // Semua code roll warna ini, lengan mana pun (owner 2026-12-05). Yang selengan dengan aduan didahulukan supaya pilihan otomatis (jumlah) tidak
        // mengambil roll lengan lain selama masih ada yang selengan.
        const cands = candidates
          .filter((c) => c.warna === w && !visibleLines.some((l) => l.id === c.claimKey))
          .sort((a, b) => Number(a.lengan !== selectedGroup.lengan) - Number(b.lengan !== selectedGroup.lengan) || Number(!!a.floating) - Number(!!b.floating));
        const quota = Math.max(0, Math.min(cands.length, available - visibleLines.filter((l) => l.roll.warna === w).length));
        return [{ warna: w, cands, quota }];
      })
    : [];
  const pickCandidates = pickGroupsData.flatMap((g) => g.cands);
  const pickQuotaOf = (w: string) => pickGroupsData.find((g) => g.warna === w)?.quota ?? 0;
  const pickMax = pickGroupsData.reduce((sum, g) => sum + g.quota, 0);
  // Pencarian code roll: daftar langsung menyempit mengikuti ketikan (hanya tampilan; jumlah/jatah tetap dihitung dari semua roll).
  const pickTerm = pickQuery.trim().toLowerCase();
  const pickShown = pickTerm ? pickCandidates.filter((c) => `${c.codeRoll} ${c.warna}`.toLowerCase().includes(pickTerm)) : pickCandidates;
  const pickedCountOf = (w: string) => pickCandidates.filter((c) => c.warna === w && pickChecked.has(c.claimKey)).length;

  function openPick() {
    setPickOpen(true);
    // Default: belum ada warna terpilih (owner 2026-10-22) -- user memilih warna dulu.
    setPickWarnas([]);
    setPickChecked(new Set());
    setPickQuery("");
  }
  function closePick() {
    setPickOpen(false);
    setPickWarnas([]);
    setPickChecked(new Set());
    setPickQuery("");
  }
  function choosePickWarna(warna: string) {
    setPickWarnas((prev) => (prev.includes(warna) ? prev.filter((w) => w !== warna) : [...prev, warna]));
    setPickChecked(new Set());
  }
  function setPickCount(n: number) {
    let remaining = Math.max(0, Math.min(pickMax, Math.floor(n) || 0));
    const keys: string[] = [];
    for (const g of pickGroupsData) {
      const take = Math.min(g.quota, remaining);
      keys.push(...g.cands.slice(0, take).map((c) => c.claimKey));
      remaining -= take;
      if (remaining <= 0) break;
    }
    setPickChecked(new Set(keys));
  }
  function togglePick(key: string) {
    const roll = pickCandidates.find((c) => c.claimKey === key);
    if (!roll) return;
    setPickChecked((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else if (pickedCountOf(roll.warna) < pickQuotaOf(roll.warna)) next.add(key);
      return next;
    });
  }
  function addPickedToList() {
    const picked = pickCandidates.filter((c) => pickChecked.has(c.claimKey));
    if (picked.length === 0) return;
    setLines((prev) => [
      ...prev.filter((l) => candidates.some((c) => c.claimKey === l.id)),
      ...picked.map((roll) => ({
        id: roll.claimKey,
        roll,
        // Berat bersih dikosongkan (revisi 2026-10-09, owner): operator mengisi hasil timbangan sendiri.
        // Resting baru bisa diklik setelah semua roll terisi (canRest). Roll yang sudah pernah ditimbang tetap terisi.
        netKg: roll.netKg ?? 0,
        gramasi: 0,
        setting: "",
        codeRoll: roll.codeRoll,
      })),
    ]);
    closePick();
  }

  // Mode Per Warna: pilih aduan pola untuk warna tertentu -> langsung buka popup "Tambah roll" dengan warna itu.
  function startPickForWarna(key: string, warna: string) {
    setSelectedGroupKey(key);
    setLines([]);
    setRestingError(null);
    setPickOpen(true);
    setPickWarnas([warna]);
    setPickChecked(new Set());
    setPickQuery("");
  }

  function updateLine(id: string, patch: Partial<RollLine>) {
    setLines((prev) => prev.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  }
  function removeLine(id: string) {
    setLines((prev) => prev.filter((l) => l.id !== id));
  }

  const claimableLines = visibleLines.filter((l) => rollVariance(l.roll, l.netKg).claimable);
  // Berat bersih, gramasi, dan setting WAJIB terisi di setiap roll (Produksi 2026-10-28: data ini dipakai memvalidasi penyebab yield rendah, dan tidak bisa diedit sesudah Resting).
  const missingNet = visibleLines.filter((l) => !(l.netKg > 0)).length;
  const missingGramasi = visibleLines.filter((l) => !(l.gramasi > 0)).length;
  const missingSetting = visibleLines.filter((l) => !l.setting.trim()).length;
  const canRest = visibleLines.length > 0 && claimableLines.length === 0 && missingNet === 0 && missingGramasi === 0 && missingSetting === 0;

  async function submitResting() {
    if (!selectedGroup || submitting || !canRest) return;
    setSubmitting(true);
    setRestingError(null);
    try {
      // 1) simpan berat bersih tiap roll (tahap timbang lama, sekarang bagian dari Resting) --
      // roll pengganti klaim boleh ganti code roll; roll lain code-nya tidak diubah.
      await Promise.all(
        visibleLines.map((l) =>
          receiveRawMaterialRoll(l.roll.invoiceId, l.roll.warna, l.roll.lengan, l.roll.rollIndex, l.netKg, undefined, l.roll.isReplacement ? l.codeRoll : undefined)
        )
      );
      // 2) buat batch resting -- waktu MULAI resting = saat tombol ini diklik (otomatis).
      // Baris aduan dengan warna sama dipakai berurutan: roll masuk ke baris yang masih punya jatah, bukan selalu baris pertama.
      const rowRemaining = new Map(selectedGroup.rows.map((r) => [r.id, r.available]));
      const resolved = visibleLines.map((l) => {
        const rowsOfWarna = selectedGroup.rows.filter((r) => r.warna === l.roll.warna);
        const row = rowsOfWarna.find((r) => (rowRemaining.get(r.id) ?? 0) > 0) ?? rowsOfWarna[0];
        if (row) rowRemaining.set(row.id, (rowRemaining.get(row.id) ?? 0) - 1);
        return row ? { aduanRowId: row.id, gramasi: l.gramasi, codeRoll: l.roll.isReplacement ? l.codeRoll : l.roll.codeRoll, setting: l.setting } : null;
      });
      const validLines = resolved.filter((x): x is NonNullable<typeof x> => x !== null);
      if (validLines.length > 0) {
        await startProductionBatches({ mrpId: selectedMrpId, restingAt: new Date().toISOString(), lines: validLines });
      }
      setLines([]);
      setSelectedGroupKey("");
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Gagal memulai resting.";
      // Pop-up (bukan kotak kecil di bawah daftar yang mudah terlewat) -- sama seperti Simpan Hasil Cutting & FG.
      const takenByOthers = /di-resting/.test(msg);
      void alertDialog({ title: takenByOthers ? "Resting dibatalkan" : "Resting gagal", message: msg, tone: "danger" });
      // Roll diambil tim lain: daftar lama tidak berlaku lagi -- pilih ulang dari data terbaru (isian lain dibiarkan).
      if (takenByOthers) setLines([]);
    } finally {
      setSubmitting(false);
    }
  }

  // ---- Dialog claim (per roll di List roll) ----
  const claimLine = claimLineId ? (visibleLines.find((l) => l.id === claimLineId) ?? null) : null;
  const claimVariance = claimLine ? rollVariance(claimLine.roll, claimLine.netKg) : null;
  function openClaim(line: RollLine) {
    setClaimLineId(line.id);
    setClaimKind(rollVariance(line.roll, line.netKg).claimable ? "BERAT" : "FISIK");
    setClaimNote("");
    setClaimError(null);
    resetClaimPhoto();
  }
  function closeClaim() {
    setClaimLineId(null);
    setClaimNote("");
    setClaimError(null);
    resetClaimPhoto();
  }
  function resetClaimPhoto() {
    setClaimFiles([]);
  }
  // Satu foto klaim: dikecilkan di browser dan dicek ukurannya (batas lama tetap berlaku per foto).
  async function readClaimPhoto(file: File): Promise<AttachFile | { error: string }> {
    try {
      const compressed = await compressImageToDataUrl(file);
      if (dataUrlApproxBytes(compressed) > MAX_CLAIM_PHOTO_BYTES) return { error: "Foto terlalu besar, ambil ulang dengan resolusi lebih kecil" };
      return { dataUrl: compressed, fileName: file.name };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "Gagal memproses foto." };
    }
  }
  const claimTypeInvalid = claimKind === "BERAT" ? !claimVariance?.claimable : !claimNote.trim();
  async function submitClaim() {
    if (!claimLine || claimFiles.length === 0 || claimTypeInvalid || claimSubmitting) return;
    setClaimSubmitting(true);
    setClaimError(null);
    const photo = { dataUrl: claimFiles[0].dataUrl, fileName: claimFiles[0].fileName };
    const r = claimLine.roll;
    try {
      if (claimKind === "BERAT" && claimVariance) {
        await receiveRawMaterialRoll(r.invoiceId, r.warna, r.lengan, r.rollIndex, claimLine.netKg, { diffKg: claimVariance.diff, pct: claimVariance.pct }, undefined, photo);
      } else {
        await submitRollDefectClaim([{ invoiceId: r.invoiceId, warna: r.warna, lengan: r.lengan, rollIndex: r.rollIndex, netKg: claimLine.netKg > 0 ? claimLine.netKg : r.grossKg }], claimNote.trim(), photo);
      }
      // Foto ke-2 dan seterusnya disimpan setelah klaim tercatat; kegagalannya hanya diberi tahu (klaim sudah terkirim).
      const extraError = await saveExtraAttachments("CLAIM_PHOTO", [r.claimKey], claimFiles);
      if (extraError) window.alert("Claim terkirim, tetapi foto tambahan gagal diunggah: " + extraError + "\nFoto utama sudah tersimpan.");
      removeLine(claimLine.id);
      closeClaim();
    } catch (e) {
      setClaimError(e instanceof Error ? e.message : "Gagal mengajukan claim.");
    } finally {
      setClaimSubmitting(false);
    }
  }

  const myBatches = productionBatches.filter((b) => b.vendorProduksi === vendorId);
  // Item 5: satu-satunya sumber "sesi resting" (Part) untuk tabel "Material dalam produksi" DAN
  // modal Input Hasil Cutting -- dihitung sekali di sini supaya keduanya selalu konsisten.
  const sessionGroups = restingSessionGroups(myBatches);

  // Buka modal "Input/Perbaiki/Edit Hasil Cutting" untuk SATU SESI RESTING ("Part"). `editAll=true`
  // (tombol "Edit ✎" pada sesi yang sudah selesai) membuka SEMUA roll sesi ini dengan nilai yang sudah
  // tersimpan. Alur input baru mulai KOSONG (tidak lagi terisi otomatis dengan target).
  function openCuttingGroupModal(sessionKey: string, editAll = false) {
    const session = sessionGroups.find((g) => g.key === sessionKey);
    const groupBatches = editAll ? (session?.batches ?? []).filter((b) => !batchCuttingLocked(b, rollsInResiSet)) : (session?.batches ?? []).filter(batchNeedsCuttingInput);
    // Keadaan roll yang DILIHAT pemakai saat mulai mengedit -- dikirim ke server saat Simpan supaya hasil cutting yang
    // baru diisi tim lain tidak tertimpa (lihat assertBatchesUnchanged di actions.ts).
    setCuttingBase(Object.fromEntries(groupBatches.map((b) => [b.id, { cuttingAt: b.cuttingAt ?? null, sizeQty: { ...(b.sizeQty ?? {}) } }])));
    setCuttingSizeDraft((prev) => {
      const next = { ...prev };
      for (const b of groupBatches) {
        const base = { ...(b.sizeQty ?? {}) };
        for (const sh of b.sizeShifts ?? []) {
          base[sh.to] = (base[sh.to] ?? 0) - sh.qty;
          if (base[sh.to] <= 0) delete base[sh.to];
        }
        next[b.id] = base;
      }
      return next;
    });
    setCuttingShiftDraft((prev) => {
      const next = { ...prev };
      for (const b of groupBatches) next[b.id] = Object.fromEntries((b.sizeShifts ?? []).map((sh) => [sh.from, { to: sh.to, qty: sh.qty }]));
      return next;
    });
    setCuttingExtraDraft((prev) => {
      const next = { ...prev };
      for (const b of groupBatches) next[b.id] = (b.extraResults ?? []).map((x) => ({ lengan: x.lengan, usia: x.usia, size: x.size, qty: x.qty }));
      return next;
    });
    setCuttingGroupEditAll(editAll);
    setCuttingGroupError(null);
    setActiveCuttingGroupKey(sessionKey);
  }
  function closeCuttingGroupModal() {
    setActiveCuttingGroupKey(null);
    setCuttingGroupError(null);
    setCuttingGroupEditAll(false);
  }

  // Revisi 2026-09-19 (owner): tabel Aduan pola dibagi 2 (lengan PENDEK dulu, baru PANJANG), tanpa filter.
  // Tabel "Input Resting dan Cutting" TIDAK dibagi.
  // Revisi 2026-09-20 (owner: "pisah tabel panjang & pendek seperti di Good Receive"): tabel Aduan pola
  // ditampilkan per TAB lengan (satu tabel sekali tampil), default Pendek; kalau hanya ada Panjang ya Panjang.
  const lenganWithAduan = (["PENDEK", "PANJANG"] as const).filter((l) => groupList.some((g) => g.lengan === l));
  const activeLengan = lenganWithAduan.includes(aduanLengan) ? aduanLengan : lenganWithAduan[0];
  const visibleLengan = activeLengan ? [activeLengan] : [];
  // Per warna: kolam roll bebas vs total sisa kebutuhan kode aduan warna itu (satu lengan, atau keduanya kalau `len` kosong). Jatah antar kode aduan
  // tidak saling mengurangi, jadi jumlah yang benar-benar siap di-Resting = min(kolam, total kebutuhan), bukan jumlah jatah per baris.
  const colorNeeds = (len?: "PENDEK" | "PANJANG") => {
    const byColor = new Map<string, { warna: string; pool: number; need: number; rows: number }>();
    for (const g of groupList) {
      if (len && g.lengan !== len) continue;
      for (const r of g.rows) {
        const k = rollPoolKey(r.vendor, r.warna);
        const e = byColor.get(k) ?? { warna: r.warna, pool: rollPoolByColor.get(k) ?? 0, need: 0, rows: 0 };
        const remaining = Math.max(0, r.qtyRoll - startedRollsForAduan(r.id, productionBatches));
        e.need += remaining;
        if (remaining > 0) e.rows += 1;
        byColor.set(k, e);
      }
    }
    return Array.from(byColor.values());
  };
  const lenganTabsAduan = lenganWithAduan.map((l) => ({
    key: l,
    label: l === "PENDEK" ? "Lengan Pendek" : "Lengan Panjang",
    badge: colorNeeds(l).reduce((sum, c) => sum + Math.min(c.pool, c.need), 0),
  }));
  // Tabel "Input Resting dan Cutting" KOSONG sampai MRP dipilih.
  const scopedSessions = selectedMrpId ? sessionGroups.filter((g) => g.mrpId === selectedMrpId) : [];
  // Sub-tab lengan (Pendek dulu, Panjang kalau hanya itu); badge = sesi yang masih butuh input hasil cutting.
  // Revisi 2026-09-20 (owner): kedua tab (Pendek & Panjang) SELALU tampil begitu MRP dipilih, walau hanya
  // salah satu lengan yang sudah punya sesi resting -- tab tanpa sesi menampilkan keterangan kosong.
  const lenganWithSessions = (["PENDEK", "PANJANG"] as const).filter((l) => scopedSessions.some((g) => g.lengan === l));
  const activeSessionLengan: "PENDEK" | "PANJANG" = sessionLengan ?? lenganWithSessions[0] ?? "PENDEK";
  const lenganSessions = scopedSessions.filter((g) => g.lengan === activeSessionLengan);
  // Kategori dilihat per ROLL: sesi lama yang mencampur kategori muncul di tiap kategori yang rollnya ada di situ.
  const jenisRoll = (g: (typeof lenganSessions)[number], b: ProductionBatch) => jenisTampilanOf(g.mrpId, b.warna, g.lengan, mrpDetails);
  const sessionKategoriList = Array.from(new Set(lenganSessions.flatMap((g) => g.batches.map((b) => jenisRoll(g, b))))).sort(compareJenis);
  const activeKategori = sessionKategori === "SEMUA" || (sessionKategori && sessionKategoriList.includes(sessionKategori)) ? sessionKategori : (sessionKategoriList[0] ?? "SEMUA");
  const kategoriSessions = lenganSessions.filter((g) => activeKategori === "SEMUA" || g.batches.some((b) => jenisRoll(g, b) === activeKategori));
  // Pilihan kode aduan mengikuti lengan + kategori, urut per kategori lalu kode; kode yang tidak ada lagi di situ dianggap "semua".
  const sessionKodeOptions = Array.from(new Set(sortByJenis(kategoriSessions, (g) => jenisRoll(g, g.batches[0])).map((g) => g.kode))).map((kode) => ({
    kode,
    belum: kategoriSessions.filter((g) => g.kode === kode && g.batches.some(batchNeedsCuttingInput)).length,
  }));
  const activeKode = sessionKodeOptions.some((o) => o.kode === sessionKode) ? sessionKode : "";
  const visibleSessions = kategoriSessions.filter((g) => !activeKode || g.kode === activeKode);
  // Badge merah = jumlah sesi resting (baris) yang hasil cuttingnya belum diinput.
  const kategoriOptions = [...sessionKategoriList, "SEMUA"].map((k) => ({
    key: k,
    label: k.charAt(0) + k.slice(1).toLowerCase(),
    badge: lenganSessions.filter((g) => g.batches.some((b) => batchNeedsCuttingInput(b) && (k === "SEMUA" || jenisRoll(g, b) === k))).length,
  }));
  const sessionCuttingDone = (g: (typeof visibleSessions)[number]) => g.batches.every((b) => !!b.cuttingAt && !batchNeedsCuttingInput(b));
  const sessionRestingDates = Array.from(new Set(visibleSessions.map((g) => localDateString(new Date(g.restingAt))))).sort().reverse();
  // Yang paling baru dimasukkan ke resting di paling atas (owner 2026-12-23); di "Semua" tetap dikelompokkan per kategori.
  const filteredSessions = visibleSessions
    .filter(
      (g) =>
        (sessionStatusFilter === "ALL" || (sessionStatusFilter === "SUDAH") === sessionCuttingDone(g)) &&
        (!sessionDateFilter || localDateString(new Date(g.restingAt)) === sessionDateFilter)
    )
    .sort((a, b) => (Date.parse(b.restingAt) || 0) - (Date.parse(a.restingAt) || 0));
  const sessionLenganTabs = (["PENDEK", "PANJANG"] as const).map((l) => ({
    key: l,
    label: l === "PENDEK" ? "Lengan Pendek" : "Lengan Panjang",
    badge: scopedSessions.filter((g) => g.lengan === l && g.batches.some(batchNeedsCuttingInput)).length,
  }));

  // Mode Per Warna: agregasi per WARNA untuk lengan aktif -- total kebutuhan/sudah diresting/tersedia/belum diterima
  // (angka yang sama dengan mode Per Aduan Pola, hanya dikelompokkan per warna) + daftar aduan pola yang butuh warna itu.
  const warnaTableFor = (len: "PENDEK" | "PANJANG") => {
    const map = new Map<string, { warna: string; total: number; started: number; available: number; missing: number; needs: { key: string; kode: string; total: number; started: number; available: number; missing: number }[] }>();
    for (const g of groupList) {
      if (g.lengan !== len) continue;
      for (const r of g.rows) {
        const started = startedRollsForAduan(r.id, productionBatches);
        const missing = Math.max(0, r.qtyRoll - started - r.available);
        const w = map.get(r.warna) ?? { warna: r.warna, total: 0, started: 0, available: 0, missing: 0, needs: [] };
        w.total += r.qtyRoll;
        w.started += started;
        w.needs.push({ key: g.key, kode: g.kode, total: r.qtyRoll, started, available: r.available, missing });
        map.set(r.warna, w);
      }
    }
    // Jumlah per warna dari kolam roll bebas (jatah antar kode aduan tidak saling mengurangi, jadi tidak boleh dijumlah).
    for (const w of map.values()) {
      const need = w.needs.reduce((sum, n) => sum + Math.max(0, n.total - n.started), 0);
      const pool = colorNeeds(len).find((c) => c.warna === w.warna)?.pool ?? 0;
      w.available = Math.min(pool, need);
      w.missing = Math.max(0, need - pool);
    }
    return Array.from(map.values()).sort((a, b) => a.warna.localeCompare(b.warna, "id-ID"));
  };

  // Target cutting tiap roll di List roll: baris aduan yang dipakai sama dengan saat tombol Resting ditekan (submitResting), target dihitung dari
  // berat kotor (bruto) roll itu bila kategorinya memakai target bruto (lib/mrp/rollTarget.ts), selain itu target awal dari aduan.
  const lineTargets = new Map<string, { info: ReturnType<typeof estimateRollTarget>; sizesText: string }>();
  if (selectedGroup) {
    const rowRemaining = new Map(selectedGroup.rows.map((r) => [r.id, r.available]));
    for (const l of visibleLines) {
      const rowsOfWarna = selectedGroup.rows.filter((r) => r.warna === l.roll.warna);
      const row = rowsOfWarna.find((r) => (rowRemaining.get(r.id) ?? 0) > 0) ?? rowsOfWarna[0];
      if (!row) continue;
      rowRemaining.set(row.id, (rowRemaining.get(row.id) ?? 0) - 1);
      const kategori = selectedDetail?.lenganGroups.find((g) => g.id === row.lenganGroupId)?.kategori;
      const info = estimateRollTarget(row, row.lengan, l.roll.grossKg, kategori, selectedMrpId);
      const sizesText = Array.from(new Set(row.sizes.map((s) => s.size)))
        .filter((sz) => (info.baru[sz] ?? 0) > 0)
        .map((sz) => `${sz} ${info.baru[sz]}`)
        .join(" · ");
      lineTargets.set(l.id, { info, sizesText });
    }
  }

  // Panel "List roll" untuk aduan pola terpilih -- dirender tepat di bawah tabel lengan-nya.
  const builderPanel =selectedGroup && visibleLines.length > 0 ? (
            <div className="border-t border-[#CFE0EF] bg-info-bg p-4 max-md:p-3">
              <div className="font-sans text-xs font-semibold text-info-fg">
                {selectedGroup.kode} · {selectedGroup.lengan} · {selectedGroup.jenis} — roll yang akan di-resting
              </div>

              <div className="mt-2.5 flex flex-wrap items-end justify-between gap-2">
                <div className="flex items-center gap-3 max-md:w-full max-md:flex-wrap max-md:justify-between">
                  <div className="font-sans text-xs font-semibold text-info-fg max-md:whitespace-nowrap max-md:text-[14px]">List roll ({visibleLines.length})</div>
                  <Button onClick={openPick} disabled={warnaOptions.length === 0} variant="primary" size="sm" className="max-md:min-h-9 max-md:whitespace-nowrap max-md:rounded-full max-md:text-[12.5px]">
                    + Tambah roll
                  </Button>
                  {warnaOptions.length === 0 && <span className="font-sans text-[11px] text-text-muted max-md:w-full">Tidak ada roll yang tersedia untuk aduan pola ini.</span>}
                </div>
              </div>

              <div className="vp-line-list mt-2 overflow-x-auto rounded-md border border-[#CFE0EF] bg-white max-md:mt-3 max-md:rounded-2xl max-md:border-[#E5E7EB]">
                <div
                  className="m-hide grid min-w-[1130px] gap-x-4 bg-[#F7F9FB] px-4 py-2 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted"
                  style={{ gridTemplateColumns: LIST_GRID }}
                >
                  <span>Roll</span>
                  <span className="text-center">Berat kotor (kg)</span>
                  <span className="text-center">Target cutting</span>
                  <span className="text-center">Berat bersih (kg)</span>
                  <span className="text-center">Gramasi (gsm)</span>
                  <span className="text-center">Setting</span>
                  <span className="text-right">Aksi</span>
                </div>
                {visibleLines.length === 0 && (
                  <div className="px-3 py-4 text-center font-sans text-[11px] text-text-muted">Belum ada roll di list — klik &quot;+ Tambah roll&quot; untuk memilih warna dan jumlah roll.</div>
                )}
                {visibleLines.map((l, lineIndex) => {
                  const variance = rollVariance(l.roll, l.netKg);
                  const target = lineTargets.get(l.id);
                  return (
                    <div key={l.id} className="vp-line m-stack grid min-w-[1130px] items-center gap-x-4 border-t border-[#F1F4F7] px-4 py-3 font-sans text-xs text-[#31414F] max-md:gap-y-2 max-md:py-3" style={{ gridTemplateColumns: LIST_GRID }}>
                      <span data-label="Roll" className="flex min-w-0 flex-col gap-0.5">
                        <span className="font-medium">
                          <span className="mr-1.5 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-[#EEF2F7] px-1 font-mono text-[10px] text-text-muted md:hidden">{lineIndex + 1}</span>
                          {l.roll.warna}
                          {l.roll.isReplacement && <span className="ml-1.5 font-mono text-[10px] text-success-fg">(roll pengganti)</span>}
                          {l.roll.originMrpId && <span className="ml-1.5 font-mono text-[10px] text-warning-fg">(safety dari {l.roll.originMrpId})</span>}
                        </span>
                        {l.roll.isReplacement ? (
                          <input
                            value={l.codeRoll}
                            onChange={(e) => updateLine(l.id, { codeRoll: e.target.value })}
                            placeholder="Code roll pengganti"
                            className="w-full min-w-0 rounded-md border border-[#DDE4EB] px-1.5 py-1 font-mono text-[11px]"
                          />
                        ) : (
                          <span className="truncate font-mono text-[11px] text-text-muted">{l.roll.codeRoll}</span>
                        )}
                      </span>
                      <span data-label="Berat kotor (kg)" className="text-center font-mono">{formatDecimal(l.roll.grossKg)}</span>
                      <span
                        data-label="Target cutting"
                        className="flex flex-nowrap items-baseline justify-center gap-x-1.5 whitespace-nowrap leading-tight"
                        title={target?.info.applied ? `Target dihitung dari berat kotor (bruto) roll ini. Target awal (rencana PPIC) = ${target.info.totalAwal} pcs.` : "Target dari rencana aduan pola (roll ini tidak memakai target dari bruto)."}
                      >
                        {target ? (
                          <>
                            {target.sizesText && (
                              <>
                                <span className="font-mono text-[12px] text-[#31414F]">{target.sizesText}</span>
                                <span aria-hidden className="mx-1 inline-block h-4 w-px self-center bg-[#B8C6D3]" />
                              </>
                            )}
                            <span className="font-mono text-[12px] text-[#31414F]">Total {target.info.totalBaru} pcs</span>
                            {target.info.outOfRange && <span className="rounded bg-warning-bg px-1.5 py-[1px] text-[10px] text-warning-fg">bruto di luar range, perlu dicek</span>}
                          </>
                        ) : (
                          <span className="text-text-muted">—</span>
                        )}
                      </span>
                      <span data-label="Berat bersih (kg)" className="flex flex-col items-center gap-1">
                        <NumberInput value={l.netKg} decimals={2} emptyWhenZero placeholder="mis. 25,50" onChange={(v) => updateLine(l.id, { netKg: v })} className="input w-[110px] text-right" />
                        {l.netKg > 0 && (
                          <span className={"font-mono text-[11px] " + (variance.claimable ? "text-danger-fg" : variance.withinTolerance ? "text-success-fg" : "text-warning-fg")}>
                            selisih {variance.diff >= 0 ? "+" : ""}
                            {formatDecimal(variance.diff)} ({variance.pct.toFixed(1)}%)
                          </span>
                        )}
                      </span>
                      <span data-label="Gramasi (gsm)" className="flex items-center justify-center">
                        <NumberInput value={l.gramasi} onChange={(v) => updateLine(l.id, { gramasi: v })} decimals={2} commaOnly emptyWhenZero placeholder="mis. 180" className="input w-[90px] text-right" />
                      </span>
                      <span data-label="Setting" className="flex justify-center">
                        <input value={l.setting} onChange={(e) => updateLine(l.id, { setting: e.target.value })} placeholder="Setting" className="w-full min-w-0 rounded-md border border-[#DDE4EB] px-2 py-1.5 text-[11.5px]" />
                      </span>
                      <span className="flex justify-end gap-1.5">
                        {!l.roll.isSynthetic && (
                          <Button onClick={() => openClaim(l)} variant="danger" size="xs" title={variance.claimable ? "Selisih berat di luar toleransi -- ajukan claim" : "Ajukan claim (selisih berat / cacat fisik)"}>
                            {variance.claimable ? "Claim ⚠" : "Claim"}
                          </Button>
                        )}
                        <Button onClick={() => removeLine(l.id)} variant="muted" size="xs">
                          Hapus
                        </Button>
                      </span>
                    </div>
                  );
                })}
              </div>

              {claimableLines.length > 0 && (
                <div className="mt-2.5 rounded-md border border-[#F0DFC2] bg-warning-bg px-3 py-2 font-sans text-[11px] leading-[1.5] text-warning-fg">
                  {claimableLines.length} roll selisih beratnya di luar toleransi {getWeightTolerancePct()}% (lebih ringan dari berat kotor). Ajukan Claim untuk roll itu, atau koreksi berat bersihnya, sebelum Resting.
                </div>
              )}
              {visibleLines.length > 0 && (missingNet > 0 || missingGramasi > 0 || missingSetting > 0) && (
                <div className="mt-2.5 rounded-md border border-[#F0DFC2] bg-warning-bg px-3 py-2 font-sans text-[11px] leading-[1.5] text-warning-fg">
                  Lengkapi dulu sebelum Resting (wajib untuk setiap roll):
                  {missingNet > 0 && <> berat bersih {missingNet} roll,</>}
                  {missingGramasi > 0 && <> gramasi {missingGramasi} roll,</>}
                  {missingSetting > 0 && <> setting {missingSetting} roll,</>} belum diisi. Data ini tidak bisa diubah setelah Resting.
                </div>
              )}
              {restingError && <div className="mt-2.5 rounded-md border border-danger bg-danger-bg px-3 py-2 font-sans text-[11px] leading-[1.5] text-danger-fg">{restingError}</div>}

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  onClick={submitResting}
                  disabled={!canRest || submitting}
                  aria-busy={submitting}
                  className={
                    "inline-flex items-center gap-2 rounded-md bg-action-primary px-3.5 py-2 font-sans text-xs font-semibold text-white max-md:min-h-11 max-md:flex-1 max-md:justify-center max-md:rounded-full max-md:text-[13px] " +
                    (submitting ? "cursor-wait" : "disabled:cursor-not-allowed disabled:opacity-50")
                  }
                >
                  {submitting && <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/40 border-t-white" />}
                  {submitting ? "Memproses resting…" : `Resting (${visibleLines.length})`}
                </button>
                <button
                  onClick={() => {
                    setSelectedGroupKey("");
                    setLines([]);
                  }}
                  disabled={submitting}
                  className="rounded-md border border-[#CBD5DF] bg-white px-3.5 py-2 font-sans text-xs font-semibold text-action-primary disabled:cursor-not-allowed disabled:opacity-50 max-md:min-h-11 max-md:rounded-full max-md:px-5 max-md:text-[13px]"
                >
                  Batal
                </button>
                <span className={"font-sans text-[11px] text-text-muted " + (submitting ? "" : "max-md:hidden")}>
                  {submitting ? "Menyimpan berat bersih dan memulai resting, mohon tunggu sebentar…" : "Waktu mulai resting dicatat otomatis saat tombol Resting diklik."}
                </span>
              </div>
            </div>
  ) : null;

  const pendingApprovalGroups = (() => {
    const m = new Map<string, ProductionBatch[]>();
    for (const b of productionBatches) {
      if (b.vendorProduksi !== vendorId || b.cuttingApproval?.status !== "PENDING") continue;
      const key = `${b.mrpId}|${b.kode}|${b.lengan}|${b.cuttingApproval.submittedBy ?? ""}|${b.cuttingApproval.submittedAt ?? ""}`;
      m.set(key, [...(m.get(key) ?? []), b]);
    }
    return Array.from(m.entries());
  })();
  const rejectedApprovals = productionBatches.filter((b) => b.vendorProduksi === vendorId && b.cuttingApproval?.status === "REJECTED" && !b.cuttingAt);
  async function decideApproval(key: string, ids: string[], decision: "APPROVE" | "REJECT", note?: string) {
    setDecidingKey(key);
    try {
      await decideCuttingApproval(ids, decision, note);
    } catch (err) {
      void alertDialog({ title: decision === "APPROVE" ? "Persetujuan tidak berhasil" : "Penolakan tidak berhasil", message: err instanceof Error ? err.message : String(err), tone: "danger" });
    } finally {
      setDecidingKey(null);
    }
  }

  return (
    <>
      <div className="vp-sticky-pick rounded-lg border border-border-subtle bg-surface-card px-4 py-3.5">
        <div className="font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted"><span className="max-md:hidden">Mulai Produksi — </span>pilih MRP</div>
        <select
          value={selectedMrpId}
          onChange={(e) => pickMrp(e.target.value)}
          className="mt-1 w-full max-w-[420px] rounded-md border border-[#DDE4EB] px-[11px] py-[9px] font-sans text-[12.5px] font-medium text-text-primary"
        >
          <option value="">— pilih MRP —</option>
          {dropdownMrps.map((d) => (
            <option key={d.mrp.id} value={d.mrp.id}>
              {d.mrp.id}
              {readyMrpIds.includes(d.mrp.id) ? pendingMarker(countCuttingAwaitingUpdateForMrp(d.mrp.id, vendorId, productionBatches, invoices, claimDicts, maklonPOs), "roll belum selesai") : ""}
            </option>
          ))}
        </select>
        {dropdownMrps.length === 0 && <div className="mt-2 font-sans text-xs text-text-muted">Belum ada MRP dengan bahan siap dan pekerjaan belum selesai.</div>}
      </div>

      {pendingApprovalGroups.length > 0 && (
        <div className="mt-3 rounded-lg border border-[#F0DFC2] bg-warning-bg px-4 py-3">
          <div className="font-sans text-[12.5px] font-semibold text-warning-fg">
            {isMainAccount ? "Menunggu persetujuan Anda" : "Menunggu persetujuan akun utama"} — {pendingApprovalGroups.reduce((s, [, bs]) => s + bs.length, 0)} roll
          </div>
          <div className="mt-0.5 font-sans text-[11px] text-warning-fg">
            Hasil cutting di bawah ini kurang dari target atau berisi hasil tambahan dari sisa kain. Finish Good roll-nya (dan hasil tambahan) baru sah setelah disetujui akun utama.
          </div>
          <div className="mt-2.5 flex flex-col gap-2">
            {pendingApprovalGroups.map(([key, bs]) => {
              const first = bs[0];
              const aduanRows = mrpDetails.find((d) => d.mrp.id === first.mrpId)?.aduanRows ?? [];
              const label = `${first.mrpId} · ${first.kode} · ${first.lengan}`;
              return (
                <div key={key} className="rounded-md border border-[#F0DFC2] bg-white px-3 py-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-sans text-[12px] font-semibold text-text-primary">{label}</span>
                    <span className="font-sans text-[11px] text-text-muted">
                      diinput {first.cuttingApproval?.submittedBy ?? "anggota tim"}
                      {first.cuttingApproval?.submittedAt ? " · " + formatDateTime(first.cuttingApproval.submittedAt) : ""}
                    </span>
                    {isMainAccount && (
                      <span className="ml-auto flex gap-1.5">
                        <Button onClick={() => void decideApproval(key, bs.map((b) => b.id), "APPROVE")} disabled={decidingKey === key} variant="success" size="xs">
                          {decidingKey === key ? "Memproses…" : "Setujui"}
                        </Button>
                        <Button
                          onClick={() => {
                            setRejectNote("");
                            setRejectTarget({ ids: bs.map((b) => b.id), label });
                          }}
                          disabled={decidingKey === key}
                          variant="danger"
                          size="xs"
                        >
                          Tolak
                        </Button>
                      </span>
                    )}
                  </div>
                  <div className="mt-1.5 flex flex-col gap-1">
                    {bs.map((b) => {
                      const target = targetSizesForBatch(b, aduanRows);
                      const short = Object.entries(target).filter(([size, t]) => t - (b.sizeQty?.[size] ?? 0) > 0);
                      return (
                        <div key={b.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 font-sans text-[11px] text-[#31414F]">
                          <span className="font-mono">{b.codeRoll || b.id}</span>
                          <span className="text-text-muted">{b.warna}</span>
                          {short.map(([size, t]) => (
                            <span key={size} className="rounded bg-danger-bg px-1.5 py-[1px] font-mono text-[10.5px] text-danger-fg">
                              {size} {b.sizeQty?.[size] ?? 0}/{t}
                            </span>
                          ))}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {rejectedApprovals.length > 0 && (
        <div className="mt-3 rounded-lg border border-danger bg-danger-bg px-4 py-3 font-sans text-[11.5px] text-danger-fg">
          <div className="text-[12.5px] font-semibold">Hasil cutting ditolak akun utama — input ulang</div>
          <div className="mt-1.5 flex flex-col gap-1">
            {rejectedApprovals.map((b) => (
              <div key={b.id}>
                <span className="font-mono">{b.codeRoll || b.id}</span> ({b.warna} · {b.lengan}) — {b.cuttingApproval?.decidedBy ?? "akun utama"}: {b.cuttingApproval?.note || "tanpa alasan"}
              </div>
            ))}
          </div>
        </div>
      )}

      {selectedMrpId && claimRolls.length > 0 && (
        <button
          onClick={() => setClaimListOpen(true)}
          className="flex w-full items-center justify-between gap-3 rounded-lg border border-[#F0DFC2] bg-warning-bg px-4 py-2.5 text-left"
        >
          <span className="font-sans text-[13px] font-semibold text-warning-fg">Roll dalam proses klaim — {claimRolls.length} roll (terkunci)</span>
          <span className="font-sans text-[11px] font-semibold text-warning-fg underline">Lihat detail →</span>
        </button>
      )}

      {selectedDetail && (
        <div className="overflow-hidden rounded-lg border border-border-subtle bg-surface-card">
          <div className="flex items-center justify-between gap-3 border-b border-border-subtle px-4 py-3">
            <span className="font-sans text-[13px] font-semibold text-text-primary max-md:text-[15px]">Aduan pola<span className="max-md:hidden"> — {selectedDetail.mrp.id}</span></span>
            <span className="ml-auto flex items-center gap-1 rounded-md border border-[#CBD5DF] bg-white p-0.5 max-md:rounded-full max-md:border-0 max-md:bg-[#E5E9F0]">
              {(
                [
                  { key: "ADUAN", label: "Per Aduan Pola" },
                  { key: "WARNA", label: "Per Warna" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => {
                    setAduanView(opt.key);
                    // ganti mode -> tutup pilihan/List roll yang sedang terbuka supaya tidak menggantung.
                    setSelectedGroupKey("");
                    setLines([]);
                    closePick();
                    setWarnaOpen("");
                  }}
                  className={
                    "rounded-[5px] px-2.5 py-[4px] font-sans text-[11px] font-semibold max-md:min-h-8 max-md:whitespace-nowrap max-md:rounded-full max-md:px-3 max-md:text-[12px] " +
                    (aduanView === opt.key ? "bg-action-primary text-white max-md:bg-white max-md:text-action-primary max-md:shadow-sm" : "text-text-muted hover:text-text-primary")
                  }
                >
                  {opt.label}
                </button>
              ))}
            </span>
            {/* Revisi 2026-09-20 (owner): catatan cara pakai dipindah jadi ikon info di kanan judul (muncul saat
                di-hover / difokuskan / diklik) supaya tidak memakan satu baris penuh. HP: tidak ditampilkan. */}
            <span className="group relative max-md:hidden">
              <button
                type="button"
                aria-label="Petunjuk aduan pola"
                className="flex h-6 w-6 items-center justify-center rounded-full text-info-fg hover:bg-info-bg focus:bg-info-bg focus:outline-none"
              >
                <Info size={16} strokeWidth={2} />
              </button>
              <span className="pointer-events-none absolute right-0 top-full z-20 mt-1 hidden w-[320px] rounded-md border border-[#CFE0EF] bg-white px-3 py-2 font-sans text-[11.5px] font-normal leading-[1.5] text-[#31414F] shadow-[0_6px_18px_rgba(11,19,27,.12)] group-focus-within:block group-hover:block">
                Roll yang sudah diterima di Good Receive otomatis masuk di sini. Pilih aduan pola untuk melihat materialnya, lalu pilih warna &amp; roll yang akan di-resting.
              </span>
            </span>
          </div>
          {/* Tab lengan di dalam container tabel -- hanya kalau MRP ini punya aduan Pendek DAN Panjang. Badge = roll tersedia. */}
          {lenganTabsAduan.length > 1 && (
            <div className="border-b border-border-subtle px-4">
              <Tabs
                items={lenganTabsAduan}
                active={activeLengan ?? ""}
                onChange={(key) => {
                  setAduanLengan(key as "PENDEK" | "PANJANG");
                  // aduan pola terpilih di lengan lain ikut ditutup supaya panel List roll tidak "menggantung".
                  if (selectedGroup && selectedGroup.lengan !== key) {
                    setSelectedGroupKey("");
                    setLines([]);
                    closePick();
                  }
                }}
              />
            </div>
          )}
          {visibleLengan.map((len) => {
            const gl = groupList.filter((g) => g.lengan === len);
            // Roll dipakai bersama semua kode aduan satu warna: kalau roll yang sudah ada kurang dari total kebutuhan beberapa kode aduan, jelaskan supaya
            // vendor memilih kode aduan yang diprioritaskan (jatah per kode tidak saling mengurangi, lihat availableRollsByAduanRow).
            const warnaTabIni = new Set(colorNeeds(len).filter((c) => c.need > 0).map((c) => c.warna));
            const sharedShort = colorNeeds().filter((c) => warnaTabIni.has(c.warna) && c.rows >= 2 && c.pool > 0 && c.need > c.pool);
            return (
              <div key={len} className="border-b border-[#CFE0EF] last:border-b-0">
                {sharedShort.length > 0 && (
                  <div className="border-b border-[#F0DFC2] bg-warning-bg px-4 py-2 font-sans text-[11px] leading-[1.5] text-warning-fg">
                    Roll dipakai bersama semua kode aduan satu warna (lengan Pendek dan Panjang), jadi pilih kode aduan yang diprioritaskan:{" "}
                    {sharedShort.map((c, i) => (
                      <span key={c.warna}>
                        {i > 0 && "; "}
                        <b>{c.warna}</b> {c.pool} roll siap untuk kebutuhan {c.need} roll ({c.need - c.pool} roll belum diterima)
                      </span>
                    ))}
                    .
                  </div>
                )}
                {aduanView === "WARNA" ? (
                  (() => {
                    const wt = warnaTableFor(len);
                    return (
                      <>
                        <div className="m-hide grid grid-cols-6 gap-2 border-b-2 border-accent-blue bg-info-bg px-4 py-[9px] font-sans text-[10.5px] font-medium uppercase tracking-wider text-info-fg">
                          <span>Warna (Lengan {len === "PENDEK" ? "Pendek" : "Panjang"})</span>
                          <span className="text-right">Total roll aduan MRP</span>
                          <span className="text-right">Total roll diterima</span>
                          <span className="text-right">Belum diterima</span>
                          <span className="text-right">Sudah diresting</span>
                          <span />
                        </div>
                        {wt.length === 0 && <div className="px-4 py-4 text-center font-sans text-xs text-text-muted">Tidak ada warna lengan {len} di MRP ini.</div>}
                        {/* HP: daftar maksimal 5 baris, sisanya digulir di dalam kotak (lihat .vp-aduan-list). */}
                        <div className="vp-aduan-list">
                        {sortByJenis(wt, (w) => jenisTampilanOf(selectedMrpId, w.warna, len, mrpDetails)).map((w, wi, wtSorted) => {
                          const jenisW = jenisTampilanOf(selectedMrpId, w.warna, len, mrpDetails);
                          const bannerW = wi === 0 || jenisTampilanOf(selectedMrpId, wtSorted[wi - 1].warna, len, mrpDetails) !== jenisW;
                          const open = warnaOpen === len + "|" + w.warna;
                          return (
                            <Fragment key={w.warna}>
                            {bannerW && <KategoriBanner label={kelompokLabel(selectedMrpId, jenisW)} />}
                            <div className="border-b border-[#F1F4F7] last:border-b-0">
                              <div className={"vp-aduan m-stack m-grid2 grid grid-cols-6 items-center gap-2 px-4 py-[11px] font-sans text-xs text-[#31414F] " + (open ? "bg-[#F3F8FE]" : "")}>
                                <span className="font-medium">{w.warna}</span>
                                <span data-label="Roll aduan MRP" className="text-right font-mono font-semibold text-info-fg">{w.total}</span>
                                <span data-label="Roll diterima" className={"text-right font-mono font-semibold " + (w.available > 0 ? "text-info-fg" : "text-danger-fg")}>{w.available}</span>
                                <span data-label="Belum diterima" className={"text-right font-mono " + (w.missing > 0 ? "font-semibold text-warning-fg" : "text-text-muted")}>{w.missing}</span>
                                <span data-label="Sudah diresting" className={"text-right font-mono " + (w.started > 0 ? "font-semibold text-success-fg" : "text-text-muted")}>{w.started}</span>
                                <span className="text-right">
                                  <button
                                    onClick={() => setWarnaOpen(open ? "" : len + "|" + w.warna)}
                                    disabled={w.available <= 0 && !open}
                                    className="font-sans text-[11px] font-semibold text-action-primary disabled:cursor-not-allowed disabled:opacity-40 max-md:min-h-9 max-md:whitespace-nowrap max-md:rounded-full max-md:border max-md:border-[#D9E0E8] max-md:px-3.5 max-md:text-[12.5px]"
                                  >
                                    {open ? "Tutup ✕" : "Pilih"}
                                  </button>
                                </span>
                              </div>
                              {open && (
                                <div className="border-t border-[#CFE0EF] bg-info-bg px-4 py-3">
                                  <div className="mb-1.5 font-sans text-[11px] font-semibold text-info-fg">Pilih aduan pola yang akan memakai {w.warna}</div>
                                  <div className="overflow-hidden rounded-md border border-[#CFE0EF] bg-white">
                                    <div className="m-hide grid grid-cols-6 gap-2 bg-[#F7F9FB] px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">
                                      <span>Kode aduan</span>
                                      <span className="text-right">Roll aduan</span>
                                      <span className="text-right">Tersedia</span>
                                      <span className="text-right">Belum diterima</span>
                                      <span className="text-right">Sudah diresting</span>
                                      <span />
                                    </div>
                                    {w.needs.map((n) => (
                                      <div key={n.key} className="vp-aduan m-stack m-grid2 grid grid-cols-6 items-center gap-2 border-t border-[#F1F4F7] px-3 py-2 font-sans text-xs text-[#31414F]">
                                        <span className="font-mono font-medium">{n.kode}</span>
                                        <span data-label="Roll aduan" className="text-right font-mono">{n.total}</span>
                                        <span data-label="Tersedia" className={"text-right font-mono font-semibold " + (n.available > 0 ? "text-info-fg" : "text-danger-fg")}>{n.available}</span>
                                        <span data-label="Belum diterima" className={"text-right font-mono " + (n.missing > 0 ? "text-warning-fg" : "text-text-muted")}>{n.missing}</span>
                                        <span data-label="Sudah diresting" className="text-right font-mono text-text-muted">{n.started}</span>
                                        <span className="text-right max-md:[&>button]:w-full">
                                          <Button onClick={() => startPickForWarna(n.key, w.warna)} disabled={n.available <= 0} variant="primary" size="xs">
                                            Pilih roll →
                                          </Button>
                                        </span>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </div>
                            </Fragment>
                          );
                        })}
                        </div>
                      </>
                    );
                  })()
                ) : (
                  <>
                <div className="m-hide grid grid-cols-6 gap-2 border-b-2 border-accent-blue bg-info-bg px-4 py-[9px] font-sans text-[10.5px] font-medium uppercase tracking-wider text-info-fg">
                  <span>Kode Aduan (Lengan {len === "PENDEK" ? "Pendek" : "Panjang"})</span>
                  <span className="text-right">Total roll aduan MRP</span>
                  <span className="text-right">Total roll diterima</span>
                  <span className="text-right">Belum diterima</span>
                  <span className="text-right">Sudah diresting</span>
                  <span />
                </div>
                {gl.length === 0 && <div className="px-4 py-4 text-center font-sans text-xs text-text-muted">Tidak ada aduan pola lengan {len} di MRP ini.</div>}
                <div className="vp-aduan-list">
                {sortByJenis(gl, (g) => g.jenis).map((g, gi, glSorted) => {
                  // Pengelompokan tampilan per jenis produk (REGULER / RIB / TUNIK / KIDS), owner 2026-12-09.
                  const bannerG = gi === 0 || glSorted[gi - 1].jenis !== g.jenis;
                  const key = g.key;
                  const isSel = selectedGroupKey === key;
                  const mismatchHint = g.totalMissing > 0 ? (g.rows.map((r) => notStartedHint(r.warna)).find((h) => !!h) ?? null) : null;
                  return (
                    <Fragment key={key}>
                    {bannerG && <KategoriBanner label={kelompokLabel(selectedMrpId, g.jenis)} />}
                    <div className={"vp-aduan m-stack m-grid2 grid grid-cols-6 items-center gap-2 border-b border-[#F1F4F7] px-4 py-[11px] font-sans text-xs text-[#31414F] last:border-b-0 " + (isSel ? "bg-[#F3F8FE]" : "")}>
                      <span className="font-mono font-medium">{g.kode}</span>
                      <span data-label="Roll aduan MRP" className="text-right font-mono font-semibold text-info-fg">{g.totalQty}</span>
                      <span data-label="Roll diterima" className={"text-right font-mono font-semibold " + (g.totalAvailable > 0 ? "text-info-fg" : "text-danger-fg")}>{g.totalAvailable}</span>
                      <span data-label="Belum diterima" className={"text-right font-mono " + (g.totalMissing > 0 ? "font-semibold text-warning-fg" : "text-text-muted")}>{mismatchHint && (
                          <span title={mismatchHint} aria-label={mismatchHint} className="mr-1 cursor-help text-warning-fg">
                            ⚠
                          </span>
                        )}
                        {g.totalMissing}
                      </span>
                      <span data-label="Sudah diresting" className={"text-right font-mono " + (g.totalStarted > 0 ? "font-semibold text-success-fg" : "text-text-muted")}>{g.totalStarted}</span>
                      <span className="text-right">
                        <button
                          onClick={() => pickGroup(key)}
                          disabled={g.totalAvailable <= 0 && !isSel}
                          className="font-sans text-[11px] font-semibold text-action-primary disabled:cursor-not-allowed disabled:opacity-40 max-md:min-h-9 max-md:whitespace-nowrap max-md:rounded-full max-md:border max-md:border-[#D9E0E8] max-md:px-3.5 max-md:text-[12.5px]"
                        >
                          {isSel ? "Tutup ✕" : "Pilih"}
                        </button>
                      </span>
                    </div>
                    </Fragment>
                  );
                })}
                </div>
                  </>
                )}
                {selectedGroup?.lengan === len && builderPanel}
              </div>
            );
          })}
        </div>
      )}

      {/* Tanpa overflow-hidden supaya menu Kolom tidak terpotong saat barisnya sedikit; sudut bawah dibulatkan oleh pembungkus tabel. */}
      <div className="rounded-lg border border-border-subtle bg-surface-card">
        <div className={"flex items-center justify-between gap-3 px-4 py-3 font-sans text-[13px] font-semibold text-text-primary " + (selectedMrpId ? "" : "border-b border-border-subtle")}>
          <span>Input Resting dan Cutting</span>
        </div>
        {selectedMrpId && (
          // Satu baris (owner 2026-12-23): tab lengan di kiri; filter kategori dan Kolom di paling kanan.
          <div className="flex flex-wrap items-stretch justify-between gap-x-3 border-b border-border-subtle px-4 [&>div:first-child]:self-end [&>div:first-child]:border-b-0">
            <Tabs items={sessionLenganTabs} active={activeSessionLengan} onChange={(key) => setSessionLengan(key as "PENDEK" | "PANJANG")} />
            <div className="ml-auto flex items-center gap-2 py-1.5 max-md:w-full max-md:flex-wrap">
              {sessionKategoriList.length > 0 && (
                <span role="group" aria-label="Filter kategori" className="inline-flex gap-0.5 rounded-md border border-[#CBD5DF] bg-white p-[2px]">
                  {kategoriOptions.map((opt) => (
                    <button
                      key={opt.key}
                      type="button"
                      // Filter tampilan, tetap bisa dipakai di "Mode lihat saja".
                      data-ro-keep=""
                      aria-pressed={activeKategori === opt.key}
                      onClick={() => setSessionKategori(opt.key)}
                      className={
                        "flex items-center gap-1.5 whitespace-nowrap rounded-[5px] px-2.5 py-[4px] font-sans text-[11px] font-semibold max-md:min-h-9 max-md:px-3 max-md:text-[12px] " +
                        (activeKategori === opt.key ? "bg-action-primary text-white" : "text-text-muted hover:text-text-primary")
                      }
                    >
                      {opt.label}
                      {opt.badge > 0 && <span className="rounded-full bg-danger px-[5px] py-px font-mono text-[9px] font-semibold text-white">{opt.badge}</span>}
                    </button>
                  ))}
                </span>
              )}
              {sessionKodeOptions.length > 0 && (
                <select
                  value={activeKode}
                  onChange={(e) => setSessionKode(e.target.value)}
                  data-ro-keep=""
                  aria-label="Filter aduan pola"
                  className="rounded-md border border-[#CBD5DF] bg-white px-2 py-[5px] font-sans text-[11px] font-semibold text-text-primary max-md:min-h-10 max-md:w-full max-md:text-[13px]"
                >
                  <option value="">Semua aduan pola</option>
                  {sessionKodeOptions.map((o) => (
                    <option key={o.kode} value={o.kode}>
                      {o.kode}
                      {o.belum > 0 ? ` · ${o.belum} belum input` : ""}
                    </option>
                  ))}
                </select>
              )}
              <span className="max-lg:hidden">
                <ColumnMenu columns={SESSION_COLS.filter((c) => !c.fixed && c.key !== "yield")} visible={sessionCols} onToggle={toggleSessionCol} />
              </span>
            </div>
          </div>
        )}
        {/* HP saja: filter status cutting (ketuk lagi chip aktif = semua) dan tanggal resting. */}
        {selectedMrpId && visibleSessions.length > 0 && (
          <div className="flex flex-col gap-2 border-b border-border-subtle px-4 py-3 md:hidden">
            <div className="vp-chips flex gap-2">
              {(
                [
                  { key: "BELUM" as const, label: `Belum cutting (${visibleSessions.filter((g) => !sessionCuttingDone(g)).length})` },
                  { key: "SUDAH" as const, label: `Sudah cutting (${visibleSessions.filter((g) => sessionCuttingDone(g)).length})` },
                ]
              ).map((opt) => (
                <button
                  key={opt.key}
                  onClick={() => setSessionStatusFilter(sessionStatusFilter === opt.key ? "ALL" : opt.key)}
                  className={
                    "min-h-9 rounded-full border px-3.5 font-sans text-[12.5px] font-semibold " +
                    (sessionStatusFilter === opt.key ? "border-action-primary bg-action-primary text-white" : "border-[#D9E0E8] bg-white text-text-primary")
                  }
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <select
              value={sessionDateFilter}
              onChange={(e) => setSessionDateFilter(e.target.value)}
              aria-label="Tanggal resting"
              className="min-h-10 w-full rounded-full border border-[#D9E0E8] bg-white px-4 font-sans text-text-primary"
            >
              <option value="">Semua tanggal resting</option>
              {sessionRestingDates.map((d) => (
                <option key={d} value={d}>
                  Resting {formatDateTime(d).split(",")[0]}
                </option>
              ))}
            </select>
          </div>
        )}
        {/* Digulir di dalam kartu (layar lebar) dengan judul kolom menempel di atas; ganti filter = kembali ke baris pertama. */}
        <div key={`${selectedMrpId}|${activeSessionLengan}|${activeKategori}|${activeKode}`} className="overflow-x-auto rounded-b-lg md:max-h-[min(560px,70vh)] md:overflow-auto">
          {/* Revisi 2026-09-19: wrapper ini min-width dinamis (sessionMinW, tergantung kolom yang tampil) -- header, baris grup, dan sub-tabel per-roll
              semua berbagi lebar yang SAMA sehingga latar/border-nya tidak terpotong saat digulir. */}
          <div className="m-fluid" style={{ minWidth: sessionMinW }}>
            {!selectedMrpId && (
              <div className="px-4 py-8 text-center font-sans text-xs text-text-muted">
                Pilih MRP di atas untuk menampilkan kode aduan, progres input resting &amp; cutting, dan riwayatnya.
              </div>
            )}
            {selectedMrpId && (
              <>
            <div className="md:sticky md:top-0 md:z-10 md:bg-surface-card">
              <div
                className="m-hide grid gap-x-5 border-b-2 border-accent-blue bg-info-bg px-4 py-[9px] font-sans text-[10.5px] font-medium uppercase tracking-wider text-info-fg"
                style={{ gridTemplateColumns: sessionGrid, minWidth: sessionMinW }}
              >
                {visibleSessionCols.map((c) => (
                  <span key={c.key} className={SESSION_HEAD_ALIGN[c.key]}>
                    {c.label}
                  </span>
                ))}
              </div>
            </div>
                    {visibleSessions.length === 0 && (
                      <div className="px-4 py-5 text-center font-sans text-xs text-text-muted">
                        Belum ada batch resting lengan {activeSessionLengan === "PENDEK" ? "Pendek" : "Panjang"} untuk MRP ini.
                      </div>
                    )}
                    {visibleSessions.length > 0 && filteredSessions.length === 0 && (
                      <div className="px-4 py-5 text-center font-sans text-[13px] text-text-muted">Tidak ada sesi resting yang cocok dengan filter.</div>
                    )}
                    {sortByJenis(filteredSessions, (g) => jenisTampilanOf(g.mrpId, g.batches[0]?.warna ?? "", g.lengan, mrpDetails)).map((g, gi, fsSorted) => {
              const jenisS = jenisTampilanOf(g.mrpId, g.batches[0]?.warna ?? "", g.lengan, mrpDetails);
              const bannerS = gi === 0 || jenisTampilanOf(fsSorted[gi - 1].mrpId, fsSorted[gi - 1].batches[0]?.warna ?? "", fsSorted[gi - 1].lengan, mrpDetails) !== jenisS;
              const isExpanded = expandedSessions.has(g.key);
              const detail = mrpDetails.find((d) => d.mrp.id === g.mrpId);
              const distinctWarna = Array.from(new Set(g.batches.map((b) => b.warna))).join(", ");
              const anyMissingCuttingAt = g.batches.some((b) => !b.cuttingAt);
              const anyNeedsInput = g.batches.some((b) => batchNeedsCuttingInput(b));
              const sessionComplete = !anyMissingCuttingAt && !anyNeedsInput;
              const cuttingAts = g.batches.map((b) => b.cuttingAt).filter((c): c is string => !!c);
              // "Kalau mereka pernah berbeda, tampilkan yang paling awal" (5.2) -- normalnya semua
              // identik karena saveGroup menyetempel SATU cuttingAt untuk semua batch di grup ini.
              const earliestCuttingAt = cuttingAts.length > 0 ? cuttingAts.reduce((min, c) => (Date.parse(c) < Date.parse(min) ? c : min)) : undefined;
              const durasiKurang = g.batches.some((b) => b.cuttingAt && restingMinutes(g.restingAt, b.cuttingAt) < RESTING_TARGET_MINUTES);
              const filledCount = g.batches.filter((b) => !!b.sizeQty).length;
              const totalTarget = g.batches.reduce((sum, b) => sum + Object.values(targetSizesForBatch(b, detail?.aduanRows ?? [])).reduce((a, c) => a + c, 0), 0);
              const totalActual = g.batches.reduce((sum, b) => sum + (b.sizeQty ? Object.values(b.sizeQty).reduce((a, c) => a + c, 0) : 0), 0);
              const groupYieldPct = filledCount === g.batches.length && totalTarget > 0 ? (totalActual / totalTarget) * 100 : null;
              const groupYieldAlert = groupYieldPct !== null && groupYieldPct < YIELD_ALERT_THRESHOLD_PCT;
              return (
                <Fragment key={g.key}>
                {bannerS && activeKategori === "SEMUA" && <KategoriBanner label={kelompokLabel(g.mrpId, jenisS)} />}
                <div className="border-b border-[#F1F4F7] last:border-b-0">
                  {/* Layar lebar: klik di mana saja pada baris (selain tombol) membuka daftar roll. HP: tetap lewat tombol "Lihat roll". */}
                  <div
                    onClick={(e) => {
                      if ((e.target as HTMLElement).closest("button, a, input, select, label") || !window.matchMedia("(min-width: 64rem)").matches) return;
                      toggleSessionExpanded(g.key);
                    }}
                    className="vp-sess m-stack m-grid2 grid items-center gap-x-5 bg-surface-card px-4 py-[13px] font-sans text-xs text-[#31414F] transition-colors md:cursor-pointer md:hover:bg-[#EEF4FF] dark:md:hover:bg-white/5"
                    style={{ gridTemplateColumns: sessionGrid, minWidth: sessionMinW }}
                  >
                    <span className="font-mono font-medium">
                      {g.kode}
                      {g.partTotal > 1 && (
                        <span title={`Resting ke-${g.partNo} dari ${g.partTotal}`} className="ml-1.5 font-normal text-text-muted">
                          #{g.partNo}
                        </span>
                      )}
                    </span>
                    <span data-label="Warna" className={"max-md:col-span-full" + hideCol("warna")}>{distinctWarna}</span>
                    <span data-label="Roll" className={"text-center font-mono" + hideCol("roll")}>{g.batches.length}</span>
                    <span data-label="Resting" className={"font-mono text-[11px] md:text-center" + hideCol("resting")}>
                      <TglJam iso={g.restingAt} />
                    </span>
                    <span data-label="Cutting" className="font-mono text-[11px] max-md:col-span-full md:text-center">
                      {sessionComplete ? (
                        <span className="inline-flex items-center gap-1.5">
                          <TglJam iso={earliestCuttingAt ?? g.restingAt} />
                          {(() => {
                            const lockedBatches = g.batches.filter((b) => batchCuttingLocked(b, rollsInResiSet));
                            const lockedCount = lockedBatches.length;
                            const lockReason = batchLockReasonText(lockedBatches, rollsInResiSet);
                            if (lockedCount === g.batches.length) {
                              return (
                                <span role="img" aria-label="Terkunci" title={`Terkunci: ${lockReason}. Hasil cutting tidak bisa diedit lagi.`} className="text-text-muted opacity-60">
                                  <Lock size={12} />
                                </span>
                              );
                            }
                            return (
                              <>
                                <button
                                  onClick={() => openCuttingGroupModal(g.key, true)}
                                  aria-label="Edit hasil cutting sesi ini"
                                  title="Edit hasil cutting sesi ini"
                                  className="rounded p-1 text-action-primary max-md:p-2"
                                >
                                  <Pencil size={12} />
                                </button>
                                {lockedCount > 0 && (
                                  <span title={`${lockedCount} roll tidak bisa diedit: ${lockReason}.`} className="inline-flex items-center gap-0.5 text-[10px] text-text-muted">
                                    <Lock size={11} />
                                    {lockedCount}
                                  </span>
                                )}
                              </>
                            );
                          })()}
                        </span>
                      ) : (
                        <Button onClick={() => openCuttingGroupModal(g.key)} variant="primary" size="xs" className="max-md:min-h-10 max-md:w-full max-md:rounded-full max-md:text-[12.5px]">
                          {anyMissingCuttingAt ? "Input Hasil Cutting" : "Perbaiki Hasil Cutting"}
                        </Button>
                      )}
                      {durasiKurang && (
                        <span
                          role="img"
                          aria-label="Durasi resting kurang dari target"
                          title={`Durasi resting kurang dari target: ${formatDuration(g.restingAt, earliestCuttingAt ?? g.restingAt)}`}
                          className="ml-1.5 inline-block align-middle text-warning-fg"
                        >
                          <TriangleAlert size={13} />
                        </span>
                      )}
                    </span>
                    {sessionCols.has("picResting") && <PicText label={uniqueNames(g.batches.map((b) => b.restingBy))} />}
                    {sessionCols.has("picCutting") && <PicText label={sessionComplete ? uniqueNames(g.batches.map((b) => b.cuttingBy)) : undefined} />}
                    <span data-label="Hasil / Yield" className={"flex items-center gap-1.5 font-mono text-[11.5px] md:justify-end" + hideCol("hasil")}>
                      {filledCount > 0 && filledCount < g.batches.length ? (
                        <span className="text-text-muted">
                          {filledCount}/{g.batches.length} roll terisi
                        </span>
                      ) : (
                        <span className="whitespace-nowrap">
                          <b className="font-semibold">{filledCount === 0 ? "–" : totalActual}</b> <span className="text-text-muted">/ {totalTarget}</span>
                        </span>
                      )}
                      {groupYieldPct !== null && (
                        <span className="md:hidden">
                          <StatusPill tone={groupYieldAlert ? "danger" : "success"} className="justify-center border" style={lencanaSeragam(6)}>{groupYieldPct.toFixed(1)}%</StatusPill>
                        </span>
                      )}
                    </span>
                    <span className={"text-center max-md:hidden" + hideCol("hasil")}>
                      {groupYieldPct !== null ? (
                        <StatusPill tone={groupYieldAlert ? "danger" : "success"} className="justify-center border" style={lencanaSeragam(6)}>{groupYieldPct.toFixed(1)}%</StatusPill>
                      ) : (
                        <span className="text-text-muted">–</span>
                      )}
                    </span>
                    <span className="text-center max-md:[&>button]:w-full">
                      <Button
                        onClick={() => toggleSessionExpanded(g.key)}
                        variant="accent"
                        size="xs"
                        aria-label="Lihat roll"
                        className="max-md:min-h-10 max-md:rounded-full max-md:text-[12.5px] md:border-transparent md:bg-transparent md:text-text-muted"
                      >
                        {/* Desktop membuka popup (RollDetailModal); HP tombol yang sama menjadi latar "Tutup" pop-up .vp-sheet. */}
                        <span className="md:hidden">{isExpanded ? "Tutup" : "Lihat roll →"}</span>
                        <ChevronRight size={15} className="max-md:hidden" />
                      </Button>
                    </span>
                  </div>
                  {isExpanded && (
                    // HP: daftar roll jadi pop-up di tengah layar (lihat .vp-sheet di globals.css); ketuk di luar = Tutup. Desktop: RollDetailModal di bawah.
                    <div className="vp-sheet bg-[#FAFBFC] md:hidden">
                      <div className="sticky top-0 z-10 flex items-baseline justify-between gap-3 border-b border-[#E5E7EB] bg-white px-4 pb-3 pt-4 font-sans md:hidden">
                        <span className="text-[16px] font-bold text-text-primary">{distinctWarna}</span>
                        <span className="text-[12px] text-text-muted">
                          {g.kode} · {g.batches.length} roll
                        </span>
                      </div>
                      <div
                        className="m-hide grid gap-x-5 border-y border-[#CFE0EF] bg-info-bg/60 px-8 py-[7px] font-sans text-[10px] font-medium uppercase tracking-wider text-info-fg"
                        style={{ gridTemplateColumns: CUTTING_BATCH_COLUMNS, minWidth: sessionMinW }}
                      >
                        <span>Warna</span>
                        <span>Code roll</span>
                        <span className="text-center">Gramasi</span>
                        <span>Setting</span>
                        <span>Cutting</span>
                        <span>Hasil Aduan / Yield</span>
                        <span>Detail Size</span>
                      </div>
                      {g.batches.map((b) => {
                        const targetSizes = targetSizesForBatch(b, detail?.aduanRows ?? []);
                        const targetTotal = Object.values(targetSizes).reduce((a, c) => a + c, 0);
                        const actualTotal = b.sizeQty ? Object.values(b.sizeQty).reduce((a, c) => a + c, 0) : 0;
                        const yieldPct = targetTotal > 0 && b.sizeQty ? (actualTotal / targetTotal) * 100 : null;
                        const yieldAlert = yieldPct !== null && yieldPct < YIELD_ALERT_THRESHOLD_PCT;
                        const sizesForDetail = Array.from(new Set([...Object.keys(targetSizes), ...Object.keys(b.sizeQty ?? {})]));
                        return (
                          <div
                            key={b.id}
                            className="vp-batch m-stack m-grid2 grid items-center gap-x-5 border-b border-[#F1F4F7] px-8 py-[9px] font-sans text-xs text-[#31414F] last:border-b-0 max-md:px-4 max-md:py-3"
                            style={{ gridTemplateColumns: CUTTING_BATCH_COLUMNS, minWidth: sessionMinW }}
                          >
                            <span data-label="Warna" className="max-md:col-span-full">{b.warna}</span>
                            <span data-label="Code roll" className="font-mono text-[11px]">{b.codeRoll || "—"}</span>
                            <span data-label="Gramasi" className="text-center font-mono">{b.gramasi} gsm</span>
                            <span data-label="Setting" className="text-[11.5px]">{b.setting || "—"}</span>
                            <span data-label="Cutting" className="font-mono text-[11px]">{b.cuttingAt ? formatDateTime(b.cuttingAt) : "—"}</span>
                            <span data-label="Hasil / Yield" className="flex flex-col gap-0.5 font-mono text-[11px]">
                              {b.cuttingAt ? (
                                b.sizeQty ? (
                                  <span className="flex flex-wrap items-center gap-1">
                                    <span>
                                      {actualTotal} / {targetTotal} pcs
                                    </span>
                                    {yieldPct !== null && <StatusPill tone={yieldAlert ? "danger" : "success"}>{yieldPct.toFixed(1)}%</StatusPill>}
                                  </span>
                                ) : (
                                  <span className="text-text-muted">— (belum diisi)</span>
                                )
                              ) : (
                                <span className="text-text-muted">Target: {targetTotal} pcs</span>
                              )}
                              <RollTargetNote batch={b} aduanRows={detail?.aduanRows ?? []} />
                              {b.cuttingApproval?.status === "PENDING" && <StatusPill tone="warning">Menunggu persetujuan akun utama</StatusPill>}
                              {b.cuttingApproval?.status === "APPROVED" && <StatusPill tone="success">Disetujui akun utama</StatusPill>}
                              <SysadminBatchActions batch={b} invoices={invoices} />
                            </span>
                            <span data-label="Detail size" className="flex flex-col gap-1 max-md:col-span-full">
                              {b.cuttingAt && b.sizeQty && sizesForDetail.length > 0 ? (
                                <span className="flex flex-wrap gap-1">
                                  {sizesForDetail.map((size) => (
                                    <span key={size} className="rounded bg-[#F1F5F9] px-1.5 py-[2px] font-mono text-[10.5px] text-[#475569]">
                                      <b className="text-text-primary">{size}</b> {b.sizeQty?.[size] ?? 0}/{targetSizes[size] ?? 0}
                                    </span>
                                  ))}
                                </span>
                              ) : (
                                <span className="font-mono text-[11px] text-text-muted">—</span>
                              )}
                              {b.extraResults && b.extraResults.length > 0 && (
                                <div className="mt-0.5 font-sans text-[10.5px] text-text-muted">
                                  Hasil tambahan sisa kain (cutting):{" "}
                                  {b.extraResults.map((x) => `${x.size} ${x.usia === "KIDS" ? "Kids" : "Dewasa"} ${x.lengan === "PENDEK" ? "Pendek" : "Panjang"} ${x.qty} pcs (FG ${x.fgQty ?? 0})`).join(", ")}
                                  {b.extraResults.some((x) => !x.resultId) ? " — menunggu persetujuan akun utama" : ""}
                                </div>
                              )}
                              {b.cuttingAt && b.sizeQty && sizeShiftLabel(b) && (
                                <span className="font-sans text-[10px] font-semibold text-info-fg" title="Sisa kain roll ini dialihkan ke size lain saat Input Hasil Cutting">
                                  Alih size (sisa kain): {sizeShiftLabel(b)}
                                </span>
                              )}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {isExpanded && (
                    <RollDetailModal
                      title={`${g.kode} · ${g.lengan === "PENDEK" ? "Pendek" : "Panjang"} · ${distinctWarna}`}
                      info={[...(g.partTotal > 1 ? [`Resting ke-${g.partNo} dari ${g.partTotal}`] : []), `Resting ${formatDateTime(g.restingAt)}`]}
                      batches={g.batches}
                      aduanRows={detail?.aduanRows ?? []}
                      invoices={invoices}
                      onClose={() => toggleSessionExpanded(g.key)}
                    />
                  )}
                </div>
                </Fragment>
              );
                    })}
              </>
            )}
          </div>
        </div>
      </div>

      {/* Popup daftar roll dalam proses klaim -- dibuka dari baris ringkasan di atas. */}
      {claimListOpen && claimRolls.length > 0 && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B131B]/45 p-4">
          <div className="flex max-h-[88vh] w-full max-w-[640px] flex-col rounded-lg bg-white shadow-[0_8px_24px_rgba(11,19,27,.2)]">
            <div className="border-b border-border-subtle px-5 py-3.5">
              <div className="font-sans text-[13px] font-semibold text-text-primary">Roll dalam proses klaim — {selectedMrpId}</div>
              <div className="mt-0.5 font-sans text-[11px] text-text-muted">{claimRolls.length} roll terkunci, tidak bisa dipilih untuk resting sampai klaimnya selesai.</div>
            </div>
            <div className="flex-1 overflow-y-auto px-5 py-3">
              {Array.from(new Set(claimRolls.map((x) => x.claim.warna + "|" + x.claim.lengan))).map((wk) => {
                const [warna, lengan] = wk.split("|");
                const items = claimRolls.filter((x) => x.claim.warna === warna && x.claim.lengan === lengan);
                return (
                  <div key={wk} className="mb-4 last:mb-0">
                    <div className="mb-1.5 flex items-center justify-between border-b border-[#F0DFC2] pb-1 font-sans text-[12px] font-semibold text-warning-fg">
                      <span>
                        {warna} · {lengan}
                      </span>
                      <span className="font-mono text-[10.5px] font-normal">{items.length} roll</span>
                    </div>
                    <div className="flex flex-col gap-2">
                      {items.map(({ claim, stage }) => (
                        <div key={claim.key} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#F0DFC2] bg-[#FFFBF3] px-3 py-2">
                          <div className="font-sans text-[11.5px] text-[#31414F]">
                            <span className="font-semibold">Roll {claim.rollIndex + 1}</span>{" "}
                            <span className="font-mono text-[10.5px] text-text-muted">{claim.codeRoll || "—"}</span>
                            <span className="ml-2 rounded bg-danger-bg px-1.5 py-px font-sans text-[10px] font-semibold text-danger-fg">{claim.reason === "FISIK" ? "CACAT FISIK" : "SELISIH BERAT"}</span>
                            <div className="mt-0.5 text-[11px] text-text-muted">{stageBanner(stage, claim.reason === "FISIK", materialClaimReturDeliveries[claim.key]?.note)}</div>
                          </div>
                          {stage === "RETUR_DIKIRIM" && (
                            <Button onClick={() => confirmMaterialClaimReturReceived(claim.key)} variant="primary" size="xs">
                              Tandai Diterima
                            </Button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="flex justify-end border-t border-border-subtle px-5 py-3.5">
              <button onClick={() => setClaimListOpen(false)} className="rounded-md border border-[#CBD5DF] bg-white px-3.5 py-[7px] font-sans text-xs font-semibold text-action-primary">
                Tutup
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Popup form "Tambah roll" -- 1) pilih warna (hanya yang sudah diterima), 2) tentukan jumlah roll yang
          masuk tahap resting (ditimbang, dll di List roll). */}
      {pickOpen && selectedGroup && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B131B]/45 p-4">
          <div className="flex max-h-[88vh] w-full max-w-[480px] flex-col rounded-lg bg-white shadow-[0_8px_24px_rgba(11,19,27,.2)]">
            <div className="border-b border-border-subtle px-5 py-3.5">
              <div className="font-sans text-[13px] font-semibold text-text-primary">Tambah roll ke resting</div>
              <div className="mt-0.5 font-sans text-[11px] text-text-muted">
                {selectedGroup.kode} · {selectedGroup.lengan} · {selectedGroup.jenis}
              </div>
            </div>
            <div className="flex-1 overflow-y-auto px-5 py-4">
              <div className="font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">1. Pilih warna (boleh lebih dari satu)</div>
              <div className="mt-1.5 flex flex-wrap gap-2">
                {warnaOptions.map((o) => (
                  <button
                    key={o.warna}
                    onClick={() => choosePickWarna(o.warna)}
                    className={
                      "rounded-md border px-3 py-[7px] font-sans text-[11.5px] font-semibold " +
                      (pickWarnas.includes(o.warna) ? "border-action-primary bg-action-primary text-white" : "border-[#CBD5DF] bg-white text-action-primary")
                    }
                  >
                    {o.warna} <span className="font-mono text-[10.5px] font-normal opacity-80">({o.free} roll)</span>
                  </button>
                ))}
              </div>

              {pickWarnas.length > 0 && (
                <>
                  <div className="mt-4 font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">2. Jumlah roll yang dimasukkan</div>
                  <div className="mt-1.5 flex items-center gap-2">
                    <div className="flex items-stretch overflow-hidden rounded-md border border-[#DDE4EB]">
                      <button
                        type="button"
                        onClick={() => setPickCount(pickChecked.size - 1)}
                        disabled={pickChecked.size <= 0}
                        className="w-8 border-r border-[#DDE4EB] text-[11px] text-text-muted hover:bg-[#F2F4F7] disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        −
                      </button>
                      <input
                        value={pickChecked.size > 0 ? String(pickChecked.size) : ""}
                        onChange={(e) => setPickCount(parseInt(e.target.value.replace(/[^0-9]/g, ""), 10) || 0)}
                        inputMode="numeric"
                        placeholder="0"
                        className="w-14 px-1 py-1.5 text-center font-mono text-[13px] font-semibold outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => setPickCount(pickChecked.size + 1)}
                        disabled={pickChecked.size >= pickMax}
                        className="w-8 border-l border-[#DDE4EB] text-[11px] text-text-muted hover:bg-[#F2F4F7] disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        +
                      </button>
                    </div>
                    <Button onClick={() => setPickCount(pickMax)} disabled={pickMax <= 0} variant="accent" size="sm">
                      Semua ({pickMax})
                    </Button>
                    <span className="font-sans text-[11px] text-text-muted">maks {pickMax} roll</span>
                  </div>

                  <div className="mt-3 font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">Code roll (pilih maksimal {pickMax} · {pickChecked.size} dipilih · {pickCandidates.length} tersedia)</div>
                  <div className="mt-0.5 font-sans text-[11px] text-text-muted">Roll dipakai bersama semua kode aduan warna ini sampai di-resting. Pilih roll mana pun yang akan dikerjakan.</div>
                  <input
                    type="search"
                    value={pickQuery}
                    onChange={(e) => setPickQuery(e.target.value)}
                    placeholder="Cari code roll…"
                    className="mt-2 w-full rounded-md border border-[#CBD5DF] bg-white px-3 py-1.5 font-sans text-xs outline-none focus:border-action-primary"
                  />
                  <div className="mt-1.5 flex flex-col gap-1.5">
                    {pickTerm && pickShown.length === 0 && <div className="py-3 text-center font-sans text-[11.5px] text-text-muted">Tidak ada code roll yang cocok dengan “{pickQuery.trim()}”.</div>}
                    {pickShown.map((c) => {
                      const checked = pickChecked.has(c.claimKey);
                      const disabled = !checked && pickedCountOf(c.warna) >= pickQuotaOf(c.warna);
                      return (
                        <label
                          key={c.claimKey}
                          className={
                            "flex items-center gap-2.5 rounded-md border px-3 py-1.5 font-sans text-xs " +
                            (checked ? "border-action-primary bg-[#F3F8FE]" : "border-[#E4E8EE] bg-white") +
                            (disabled ? " opacity-50" : " cursor-pointer")
                          }
                        >
                          <input type="checkbox" checked={checked} disabled={disabled} onChange={() => togglePick(c.claimKey)} className="h-3.5 w-3.5" />
                          <span className="font-mono font-medium">{c.codeRoll}</span>
                          <span className="rounded bg-[#EEF3F8] px-1.5 py-px font-sans text-[10.5px] font-semibold text-info-fg">{c.warna}</span>
                          <span className="ml-auto font-mono text-[10.5px] text-text-muted">
                            {formatDecimal(c.grossKg)} kg{c.isReplacement ? " · pengganti" : ""}{c.originMrpId ? ` · safety ${c.originMrpId}` : ""}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
            <div className="flex justify-end gap-2 border-t border-border-subtle px-5 py-3.5">
              <button
                onClick={() => {
                  closePick();
                  // Belum ada roll di list: batal = tidak jadi memilih aduan pola ini.
                  if (visibleLines.length === 0) setSelectedGroupKey("");
                }}
                className="rounded-md border border-[#CBD5DF] bg-white px-3.5 py-[7px] font-sans text-xs font-semibold text-action-primary"
              >
                Batal
              </button>
              <Button onClick={addPickedToList} disabled={pickChecked.size === 0} variant="primary" size="md">
                Simpan ke list ({pickChecked.size})
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Dialog claim per roll (selisih berat / cacat fisik) -- foto bukti wajib. */}
      {claimLine && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B131B]/45 p-4">
          <div className="w-full max-w-[470px] rounded-lg bg-white shadow-[0_8px_24px_rgba(11,19,27,.2)]">
            <div className="border-b border-danger-bg bg-danger-bg px-5 py-3.5">
              <span className="font-sans text-[13px] font-semibold text-danger-fg">
                Ajukan Claim — {claimLine.roll.warna} · {claimLine.roll.lengan} · {claimLine.roll.codeRoll}
              </span>
            </div>
            <div className="px-5 py-4">
              <div className="flex gap-2">
                <button
                  onClick={() => setClaimKind("BERAT")}
                  className={
                    "flex-1 rounded-md border px-3 py-2 text-left font-sans text-[11.5px] " +
                    (claimKind === "BERAT" ? "border-danger bg-danger-bg text-danger-fg" : "border-[#DDE4EB] bg-white text-text-muted")
                  }
                >
                  <div className="font-semibold">Selisih berat</div>
                  <div className="text-[10.5px]">
                    {claimVariance?.claimable
                      ? `${claimVariance.diff >= 0 ? "+" : ""}${formatDecimal(claimVariance.diff)} kg (${claimVariance.pct.toFixed(1)}%)`
                      : "Berat bersih masih dalam toleransi"}
                  </div>
                </button>
                <button
                  onClick={() => setClaimKind("FISIK")}
                  className={
                    "flex-1 rounded-md border px-3 py-2 text-left font-sans text-[11.5px] " +
                    (claimKind === "FISIK" ? "border-danger bg-danger-bg text-danger-fg" : "border-[#DDE4EB] bg-white text-text-muted")
                  }
                >
                  <div className="font-semibold">Cacat fisik</div>
                  <div className="text-[10.5px]">Shading, kotor, dll</div>
                </button>
              </div>
              {claimKind === "BERAT" && !claimVariance?.claimable && (
                <div className="mt-2 font-sans text-[11px] text-danger-fg">Claim selisih berat hanya bisa diajukan kalau berat bersih lebih ringan dari toleransi. Koreksi berat bersih dulu, atau pilih Cacat fisik.</div>
              )}
              {claimKind === "FISIK" && (
                <>
                  <div className="mt-3 font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">Keterangan cacat (wajib)</div>
                  <textarea
                    value={claimNote}
                    onChange={(e) => setClaimNote(e.target.value)}
                    placeholder="Contoh: warna belang/shading di bagian tengah roll, kain kotor terkena oli..."
                    rows={3}
                    className="input mt-1 w-full"
                  />
                </>
              )}
              <div className="mt-3 font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">
                Foto bukti — <span className="text-danger-fg">wajib</span> <span className="font-normal normal-case text-text-muted">(boleh lebih dari satu)</span>
              </div>
              <div className="mt-1.5 rounded-md border border-dashed border-[#CBD5DF] bg-[#FAFBFC] p-3">
                <MultiFileInput
                  files={claimFiles}
                  onChange={setClaimFiles}
                  readFile={readClaimPhoto}
                  accept="image/*"
                  inputClassName="input w-full file:mr-2.5 file:rounded file:border-0 file:bg-info-bg file:px-2.5 file:py-1 file:font-sans file:text-[11px] file:font-semibold file:text-info-fg"
                />
                {claimFiles.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-2">
                    {claimFiles.map((f, i) => (
                      // eslint-disable-next-line @next/next/no-img-element -- preview data URI base64, bukan aset statis
                      <img key={`${f.fileName}-${i}`} src={f.dataUrl} alt={`Foto bukti claim ${i + 1}`} className="h-16 w-16 rounded-md border border-[#E4E8EE] object-cover" />
                    ))}
                  </div>
                )}
              </div>
              <div className="mt-2 font-sans text-[10.5px] text-text-muted">Roll yang diklaim langsung TERKUNCI dan keluar dari list sampai Procurement atur retur.</div>
              {claimError && <div className="mt-2 font-sans text-[11px] text-danger-fg">{claimError}</div>}
            </div>
            <div className="flex justify-end gap-2 border-t border-border-subtle px-5 py-3.5">
              <button onClick={closeClaim} className="rounded-md border border-[#CBD5DF] bg-white px-3.5 py-[7px] font-sans text-xs font-semibold text-action-primary">
                Batal
              </button>
              <button
                onClick={submitClaim}
                disabled={claimFiles.length === 0 || claimTypeInvalid || claimSubmitting}
                className="rounded-md bg-danger px-3.5 py-[7px] font-sans text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
              >
                {claimSubmitting ? "Mengirim…" : "Ya, Kirim Claim"}
              </button>
            </div>
          </div>
        </div>
      )}

      {activeCuttingGroupKey &&
        (() => {
          // Modal di-scope ke SATU SESI RESTING ("Part") -- cari sesinya dari sessionGroups, lalu filter
          // roll yang masih butuh aksi (atau SEMUA roll di mode edit).
          const session = sessionGroups.find((g) => g.key === activeCuttingGroupKey);
          if (!session) return null;
          const { kode, lengan, partNo, partTotal } = session;
          const groupBatches = cuttingGroupEditAll ? session.batches.filter((b) => !batchCuttingLocked(b, rollsInResiSet)) : session.batches.filter(batchNeedsCuttingInput);
          const lockedInSession = cuttingGroupEditAll ? session.batches.length - groupBatches.length : 0;
          if (groupBatches.length === 0) return null;
          const byWarna = new Map<string, typeof groupBatches>();
          for (const b of groupBatches) byWarna.set(b.warna, [...(byWarna.get(b.warna) ?? []), b]);
          // Item 16.3: tidak bisa Simpan sampai SEMUA roll di modal ini punya minimal 1 size bukan-nol.
          const incompleteIds = groupBatches.filter((b) => Object.values(cuttingSizeDraft[b.id] ?? {}).every((v) => !v || v <= 0));
          const canSaveGroup = incompleteIds.length === 0;
          const modalDetail = mrpDetails.find((d) => d.mrp.id === session.mrpId);
          const grandTarget = groupBatches.reduce((sum, b) => sum + Object.values(targetSizesForBatch(b, modalDetail?.aduanRows ?? [])).reduce((a, c) => a + c, 0), 0);
          // Alih size sisa kain: qty efektif dibatasi KEKURANGAN size asal terhadap target (kain sisa, bukan tambahan).
          const effectiveShifts = (b: ProductionBatch) => {
            const target = targetSizesForBatch(b, modalDetail?.aduanRows ?? []);
            const base = cuttingSizeDraft[b.id] ?? {};
            return Object.entries(cuttingShiftDraft[b.id] ?? {})
              .map(([from, v]) => ({ from, to: v.to, qty: Math.min(v.qty, Math.max(0, (target[from] ?? 0) - (base[from] ?? 0))) }))
              .filter((x) => x.to && x.qty > 0 && sizeIndex(x.to) !== -1 && sizeIndex(x.to) < sizeIndex(x.from));
          };
          const mergedSizeQty = (b: ProductionBatch) => {
            const out: Record<string, number> = { ...(cuttingSizeDraft[b.id] ?? {}) };
            for (const sh of effectiveShifts(b)) out[sh.to] = (out[sh.to] ?? 0) + sh.qty;
            return out;
          };
          const grandActual = groupBatches.reduce((sum, b) => sum + Object.values(mergedSizeQty(b)).reduce((a, c) => a + c, 0), 0);
          async function saveGroup() {
            if (!canSaveGroup) return;
            setCuttingGroupError(null);
            try {
              // Revisi 2026-09-19 (owner): waktu cutting dicatat OTOMATIS saat Simpan diklik (dari situ
              // durasi resting dihitung) -- tidak ada lagi input tanggal/jam manual, dan jam resting
              // tidak bisa diedit dari sini. Kalau semua roll di modal ini SUDAH pernah punya waktu
              // cutting (mode Edit/Perbaiki), waktu aslinya dipertahankan -- yang dikoreksi cuma qty.
              const existing = groupBatches.map((b) => b.cuttingAt).filter((c): c is string => !!c);
              const effectiveCuttingAt =
                existing.length === groupBatches.length ? existing.reduce((min, c) => (Date.parse(c) < Date.parse(min) ? c : min)) : new Date().toISOString();
              const sizeQtyByBatchId = Object.fromEntries(groupBatches.map((b) => [b.id, mergedSizeQty(b)]));
              // Selama belum masuk resi, cutting boleh diedit walau Finish Good sudah diisi, tetapi tiap size tidak boleh di bawah Finish Good-nya.
              for (const b of groupBatches) {
                for (const [size, fgQty] of Object.entries(b.fgSizeQty ?? {})) {
                  const next = sizeQtyByBatchId[b.id]?.[size] ?? 0;
                  if (fgQty > 0 && next < fgQty) throw new Error(`Roll ${b.codeRoll || b.id} size ${size}: hasil cutting ${next} pcs tidak boleh kurang dari Finish Good yang sudah diinput (${fgQty} pcs).`);
                }
              }
              const sizeShiftsByBatchId = Object.fromEntries(groupBatches.map((b) => [b.id, effectiveShifts(b)]));
              const extrasByBatchId = Object.fromEntries(groupBatches.map((b) => [b.id, (cuttingExtraDraft[b.id] ?? []).filter((x) => x.size && x.qty > 0)]));
              // Opsi A ("tidak ada loading, kerja di belakang layar"): updateBatchesToCutting SENGAJA
              // TIDAK di-`await` -- sudah optimistic penuh & meng-alert/revert sendiri kalau server
              // menolak (lihat store.ts), jadi `.catch()` di sini cuma bikin alert dobel.
              updateBatchesToCutting(
                groupBatches.map((b) => b.id),
                effectiveCuttingAt,
                sizeQtyByBatchId,
                sizeShiftsByBatchId,
                Object.fromEntries(groupBatches.map((b) => [b.id, cuttingBase[b.id] ?? { cuttingAt: b.cuttingAt ?? null, sizeQty: { ...(b.sizeQty ?? {}) } }])),
                extrasByBatchId
              ).catch(() => {}); // pesan gagal sudah ditampilkan store (notifyError) + data dimuat ulang
              closeCuttingGroupModal();
            } catch (err) {
              setCuttingGroupError(err instanceof Error ? err.message : "Gagal menyimpan hasil cutting.");
            }
          }
          return (
            // HP: layar penuh -- judul di atas, daftar roll digulir, total + tombol tetap di bawah.
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B131B]/45 p-4 max-md:p-0">
              <div className="flex max-h-[90vh] w-full max-w-[760px] flex-col rounded-lg bg-white shadow-[0_8px_24px_rgba(11,19,27,.2)] max-md:h-full max-md:max-h-none max-md:rounded-none">
                <div className="border-b border-border-subtle px-5 py-3.5 max-md:px-4">
                  <div className="font-sans text-[13px] font-semibold text-text-primary max-md:text-[16px]">
                    {cuttingGroupEditAll ? "Edit" : "Input"} Hasil Cutting<span className="max-md:hidden"> — </span>
                    <span className="max-md:block max-md:font-mono max-md:text-[12.5px] max-md:font-medium max-md:text-text-muted">
                      {kode}
                      <span className="max-md:hidden"> · {lengan}</span>
                      {partTotal > 1 ? ` · Resting ke-${partNo}` : ""}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 font-sans text-[11px] text-text-muted">
                    <span>
                      <span className="max-md:hidden">Mulai resting: </span>
                      <span className="md:hidden">Resting </span>
                      <span className="font-mono font-semibold text-[#31414F]">{formatDateTime(session.restingAt)}</span>
                    </span>
                    <span>{groupBatches.length} roll</span>
                    <span className="max-md:hidden">Waktu cutting dicatat otomatis saat Simpan</span>
                    {lockedInSession > 0 && (
                      <span className="text-warning-fg">
                        {lockedInSession} roll tidak ditampilkan ({batchLockReasonText(session.batches.filter((b) => batchCuttingLocked(b, rollsInResiSet)), rollsInResiSet)})
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex-1 overflow-y-auto px-5 py-3 max-md:bg-[#F3F4F7] max-md:px-3">
                  {Array.from(byWarna.entries()).map(([warna, batches]) => (
                    <div key={warna} className="mb-4 last:mb-0">
                      <div className="mb-2 border-b border-[#CFE0EF] pb-1 font-sans text-[12px] font-semibold text-info-fg max-md:border-0 max-md:px-1 max-md:text-[13px]">{warna}</div>
                      <div className="flex flex-col gap-2.5">
                        {batches.map((b) => {
                          const targetSizes = targetSizesForBatch(b, modalDetail?.aduanRows ?? []);
                          const sizeDraft = cuttingSizeDraft[b.id] ?? {};
                          const sizes = Array.from(new Set([...Object.keys(targetSizes), ...Object.keys(sizeDraft)]));
                          const targetTotal = Object.values(targetSizes).reduce((a, c) => a + c, 0);
                          const shiftsNow = effectiveShifts(b);
                          const actualTotal = Object.values(sizeDraft).reduce((a, c) => a + c, 0) + shiftsNow.reduce((a, c) => a + c.qty, 0);
                          const isIncomplete = incompleteIds.some((x) => x.id === b.id);
                          return (
                            <div key={b.id} className="rounded-md border border-[#E4E8EE] bg-[#FAFBFC] px-3 py-2.5 max-md:rounded-2xl max-md:border-[#E5E7EB] max-md:bg-white max-md:px-3.5 max-md:py-3">
                              <div className="mb-2 flex items-center justify-between gap-2 max-md:mb-2.5">
                                <span className="flex items-baseline gap-1.5">
                                  <span className="font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted max-md:hidden">Code roll</span>
                                  <span className="font-mono text-[11.5px] font-semibold text-[#31414F] max-md:text-[14px]">{b.codeRoll || "—"}</span>
                                </span>
                                <span className="font-mono text-[11px] text-text-muted max-md:text-[12.5px]">
                                  {actualTotal} / {targetTotal} pcs
                                </span>
                                <RollTargetNote batch={b} aduanRows={modalDetail?.aduanRows ?? []} className="basis-full" />
                                {b.closedAt && (
                                  <span className="font-sans text-[10.5px] text-text-muted">Roll sudah ditutup: kalau cutting bertambah, Finish Good tambahannya diinput lewat Edit FG</span>
                                )}
                                {Object.values(b.fgSizeQty ?? {}).some((q) => q > 0) && (
                                  <span className="font-sans text-[10.5px] text-warning-fg">
                                    FG sudah diisi ({Object.entries(b.fgSizeQty ?? {}).filter(([, q]) => q > 0).map(([sz, q]) => `${sz} ${q}`).join(", ")}): cutting tiap size tidak boleh di bawah itu
                                  </span>
                                )}
                              </div>
                              {sizes.length === 0 ? (
                                <span className="font-sans text-[11px] text-text-muted">Aduan pola untuk roll ini tidak punya rincian size.</span>
                              ) : (
                                <div className="grid grid-cols-[repeat(auto-fill,minmax(178px,1fr))] gap-2.5 max-md:grid-cols-2 max-md:gap-x-2.5 max-md:gap-y-3">
                                  {sizes.map((size) => (
                                    <SizeQtyControl
                                      key={size}
                                      size={size}
                                      max={targetSizes[size] ?? 0}
                                      // Revisi 2026-09-30 (owner): di lapangan hasil cutting bisa melebihi target MRP --
                                      // target hanya acuan (tombol Maks tetap mengisi sebesar target), bukan batas.
                                      allowExceed
                                      value={sizeDraft[size] ?? 0}
                                      onChange={(v) => setCuttingSizeDraft((prev) => ({ ...prev, [b.id]: { ...(prev[b.id] ?? {}), [size]: v } }))}
                                    />
                                  ))}
                                </div>
                              )}
                              {sizes
                                .filter((from) => (targetSizes[from] ?? 0) - (sizeDraft[from] ?? 0) > 0 && (sizeDraft[from] ?? 0) > 0)
                                .map((from) => {
                                  const shortfall = (targetSizes[from] ?? 0) - (sizeDraft[from] ?? 0);
                                  const smaller = SIZE_ORDER.filter((x) => sizeIndex(from) !== -1 && sizeIndex(x) < sizeIndex(from));
                                  if (smaller.length === 0) return null;
                                  const cur = cuttingShiftDraft[b.id]?.[from] ?? { to: "", qty: 0 };
                                  const setCur = (next: { to: string; qty: number }) =>
                                    setCuttingShiftDraft((prev) => ({ ...prev, [b.id]: { ...(prev[b.id] ?? {}), [from]: next } }));
                                  return (
                                    <div key={from} className="mt-2 rounded-md border border-dashed border-[#CFE0EF] bg-white px-2.5 py-2">
                                      <div className="mb-1.5 font-sans text-[10.5px] text-text-muted">
                                        Sisa kain {from} kurang <span className="font-mono font-semibold text-[#31414F]">{shortfall}</span> pcs — opsional: alihkan ke size lebih kecil
                                      </div>
                                      <div className="flex flex-wrap items-end gap-2.5">
                                        <select
                                          value={cur.to}
                                          onChange={(e) => setCur({ to: e.target.value, qty: e.target.value ? cur.qty : 0 })}
                                          className="rounded-md border border-[#DDE4EB] bg-white px-2 py-1.5 font-sans text-[11.5px]"
                                          aria-label={`Alihkan sisa kain ${from} ke size`}
                                        >
                                          <option value="">Tidak dialihkan</option>
                                          {smaller.map((x) => (
                                            <option key={x} value={x}>
                                              Alihkan ke {x}
                                            </option>
                                          ))}
                                        </select>
                                        {cur.to && (
                                          <div className="w-[178px]">
                                            <SizeQtyControl size={cur.to} max={shortfall} value={Math.min(cur.qty, shortfall)} onChange={(v) => setCur({ to: cur.to, qty: v })} />
                                          </div>
                                        )}
                                      </div>
                                    </div>
                                  );
                                })}
                              {(() => {
                                const extras = cuttingExtraDraft[b.id] ?? [];
                                const setExtras = (next: typeof extras) => setCuttingExtraDraft((prev) => ({ ...prev, [b.id]: next }));
                                const knownSizes = knownSizesForMrp(session.mrpId, mrpDetails);
                                return (
                                  <div className="mt-2 rounded-md border border-dashed border-[#CFE0EF] bg-white px-2.5 py-2">
                                    <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                                      <span className="font-sans text-[10.5px] text-text-muted">
                                        Kain masih bersisa setelah target tercapai? Opsional: catat HASIL CUTTING baju lain dari sisa kain (lengan, usia, dan size apa pun). Finish Good-nya diinput nanti di tab Finish Good (bisa lebih kecil; selisihnya jadi reject).
                                        {isMainAccount ? "" : " Hasil tambahan menunggu persetujuan akun utama."}
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() => setExtras([...extras, { lengan: b.lengan, usia: "DEWASA", size: "", qty: 0 }])}
                                        className="rounded-md border border-[#CBD5DF] bg-white px-2 py-1 font-sans text-[10.5px] font-semibold text-action-primary"
                                      >
                                        + Hasil tambahan
                                      </button>
                                    </div>
                                    {extras.length > 0 && (
                                      <div className="mt-2 grid grid-cols-[1fr_1fr_1fr_1.1fr_64px] gap-2 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">
                                        <span>Lengan</span>
                                        <span>Usia</span>
                                        <span>Size</span>
                                        <span className="text-right">Qty (pcs)</span>
                                        <span />
                                      </div>
                                    )}
                                    {extras.map((x, i) => {
                                      const sizeOptions = x.usia === "KIDS" ? KIDS_SIZES : Array.from(new Set(["XS", ...SIZE_ORDER, ...knownSizes]));
                                      const patch = (p: Partial<typeof x>) => setExtras(extras.map((y, j) => (j === i ? { ...y, ...p } : y)));
                                      return (
                                        <div key={i} className="mt-1 grid grid-cols-[1fr_1fr_1fr_1.1fr_64px] items-center gap-2">
                                          <select value={x.lengan} onChange={(e) => patch({ lengan: e.target.value as Lengan })} className="h-9 w-full rounded-md border border-[#DDE4EB] bg-white px-2.5 font-sans text-[12px] text-text-primary" aria-label="Lengan hasil tambahan">
                                            <option value="PENDEK">Pendek</option>
                                            <option value="PANJANG">Panjang</option>
                                          </select>
                                          <select
                                            value={x.usia}
                                            onChange={(e) => {
                                              const usia = e.target.value as Usia;
                                              patch({ usia, size: usia === "KIDS" && !KIDS_SIZES.includes(x.size) ? "" : x.size });
                                            }}
                                            className="h-9 w-full rounded-md border border-[#DDE4EB] bg-white px-2.5 font-sans text-[12px] text-text-primary"
                                            aria-label="Usia hasil tambahan"
                                          >
                                            <option value="DEWASA">Dewasa</option>
                                            <option value="KIDS">Kids</option>
                                          </select>
                                          <select value={x.size} onChange={(e) => patch({ size: e.target.value })} className="h-9 w-full rounded-md border border-[#DDE4EB] bg-white px-2.5 font-sans text-[12px] text-text-primary" aria-label="Size hasil tambahan">
                                            <option value="">Pilih size</option>
                                            {sizeOptions.map((sz) => (
                                              <option key={sz} value={sz}>
                                                {sz}
                                              </option>
                                            ))}
                                          </select>
                                          <NumberInput value={x.qty} onChange={(v) => patch({ qty: v })} emptyWhenZero placeholder="0" className="h-9 w-full rounded-md border border-[#DDE4EB] bg-white px-2.5 text-right font-mono text-[12px] font-medium text-text-primary" />
                                          <button type="button" onClick={() => setExtras(extras.filter((_, j) => j !== i))} className="h-9 rounded-md border border-[#E7C9C9] bg-white font-sans text-[11px] font-semibold text-danger-fg">
                                            Hapus
                                          </button>
                                        </div>
                                      );
                                    })}
                                  </div>
                                );
                              })()}
                              {isIncomplete && <div className="mt-1.5 font-sans text-[10.5px] text-danger-fg">Isi minimal satu size</div>}
                              {!isIncomplete && targetTotal > 0 && actualTotal / targetTotal < YIELD_ALERT_THRESHOLD_PCT / 100 && (
                                <div className="mt-1.5 font-sans text-[10.5px] text-danger-fg">
                                  Yield {((actualTotal / targetTotal) * 100).toFixed(1)}% — di bawah baseline {YIELD_ALERT_THRESHOLD_PCT}%, akan masuk alert yield ke portal Produksi.
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
                {cuttingGroupError && (
                  <div className="border-t border-[#F0DFC2] bg-danger-bg px-5 py-2.5 font-sans text-[11px] leading-[1.5] text-danger-fg">{cuttingGroupError}</div>
                )}
                <div className="flex items-center justify-between gap-2 border-t border-border-subtle px-5 py-3.5 max-md:px-4 max-md:pb-[max(14px,env(safe-area-inset-bottom))]">
                  <span className="font-mono text-[11.5px] text-text-muted max-md:text-[12.5px]">
                    Total {grandActual} / {grandTarget} pcs
                  </span>
                  <div className="flex gap-2">
                    <button onClick={closeCuttingGroupModal} className="rounded-md border border-[#CBD5DF] bg-white px-3.5 py-[7px] font-sans text-xs font-semibold text-action-primary max-md:min-h-11 max-md:rounded-full max-md:px-4 max-md:text-[13px]">
                      Batal
                    </button>
                    <Button onClick={saveGroup} disabled={!canSaveGroup} variant="success" size="sm" className="max-md:min-h-11 max-md:rounded-full max-md:px-6 max-md:text-[13px]">
                      Simpan
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          );
        })()}

      {rejectTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B131B]/45 p-4">
          <div className="w-full max-w-[420px] rounded-lg bg-white shadow-[0_8px_24px_rgba(11,19,27,.2)]">
            <div className="border-b border-border-subtle px-5 py-3.5 font-sans text-[13px] font-semibold text-text-primary">Tolak hasil cutting</div>
            <div className="px-5 py-4">
              <div className="font-sans text-[11.5px] text-text-muted">{rejectTarget.label} · {rejectTarget.ids.length} roll. Hasil cutting dikosongkan lagi dan tim diminta menginput ulang.</div>
              <div className="mt-3 font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">Alasan (wajib)</div>
              <textarea
                value={rejectNote}
                onChange={(e) => setRejectNote(e.target.value)}
                placeholder="Contoh: size L kurang 12 pcs, cek ulang hitungan"
                rows={3}
                autoFocus
                className="input mt-1 w-full"
              />
            </div>
            <div className="flex justify-end gap-2 border-t border-border-subtle px-5 py-3.5">
              <Button onClick={() => setRejectTarget(null)} variant="ghost" size="sm">
                Batal
              </Button>
              <Button
                onClick={() => {
                  const t = rejectTarget;
                  const note = rejectNote.trim();
                  setRejectTarget(null);
                  void decideApproval("reject:" + t.ids.join(","), t.ids, "REJECT", note);
                }}
                disabled={!rejectNote.trim()}
                variant="danger"
                size="sm"
              >
                Tolak hasil cutting
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
