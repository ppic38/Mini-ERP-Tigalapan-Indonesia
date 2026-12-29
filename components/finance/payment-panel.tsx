"use client";

import { useEffect, useState } from "react";
import { KpiCard } from "@/components/ui/kpi-card";
import { pvStatusMaterial, pvTone } from "@/lib/mrp/flowStatus";
import { StatusPill } from "@/components/ui/status-pill";
import { Checkbox } from "@/components/ui/checkbox";
import { NumberInput } from "@/components/mrp/number-input";
import { DataTable, aggSum, type ColumnDef } from "@/components/mrp/data-table";
import { useMrpStore } from "@/lib/mrp/store";
import {
  claimKeySourceInvoiceId,
  downpaymentForInvoice,
  formatDate,
  formatDateTime,
  formatDecimal,
  formatRupiah,
  invoiceAwaitingPayment,
  outstandingAmountForInvoice,
  vendorDepositBalance,
  vendorDepositCreditForClaim,
  vendorDepositEntriesFor,
  isSyntheticSupplier,
  isPaidOutsideErp,
  poDisplayNo,
} from "@/lib/mrp/derive";
import { VENDOR_PRODUKSI } from "@/lib/mrp/seed";
import { supplierBranchFromInvoiceNo } from "@/lib/mrp/supplierBranch";

/** Teks pilihan filter "Kode Cabang", mis. "OH · Holis (Bandung)". */
function cabangFilterLabel(i: { noInvoiceVendor?: string | null }): string {
  const r = supplierBranchFromInvoiceNo(i.noInvoiceVendor);
  if (!r) return "—";
  return r.branch ? `${r.code} · ${r.branch.nama} (${r.branch.kota})` : `${r.code} · belum terdaftar`;
}
import { mergeColorEntriesByWarna } from "@/lib/mrp/mergeColorEntries";
import { SysadminActionsBar } from "@/components/sysadmin/correction-dialog";
import { useSysadminMode } from "@/lib/shell/use-sysadmin-mode";
import { materialInvoicePaymentCorrections } from "@/components/sysadmin/finance-corrections";
import type { RawMaterialInvoice } from "@/lib/mrp/types";
// Item 2.7: getInvoicePaymentProofAction DIPANGGIL LANGSUNG dari komponen ini (bukan lewat store)
// -- sama pola dengan getMaterialClaimPhotoAction (material-claims/page.tsx), payload PDF-nya
// sengaja dikeluarkan dari snapshot (migration 0017), jadi cuma fetch on-demand saat user klik
// "Lihat bukti".
import { getInvoiceSupportFileAction, setInvoiceEntityAction, setInvoiceFakturAction } from "@/lib/mrp/actions";
import { FAKTUR_PAJAK_OPTIONS, fakturPajakFromSelect, fakturPajakLabel, fakturPajakRequired } from "@/lib/mrp/fakturPajak";
import { unwrapAction } from "@/lib/mrp/action-result";
import { MultiFileInput } from "@/components/mrp/multi-file-input";
import { UnduhBuktiModal } from "@/components/finance/unduh-bukti-modal";
import { saveExtraAttachments, viewAttachments, type AttachFile } from "@/lib/mrp/attachments";
// Revisi 2026-09-06: preview+download konsisten di semua modul -- lihat komentar di file ini.
// Revisi 2026-09-08 (bug fix popup blocked): openPreviewWindow/fillPreviewWindow -- lihat
// catatan panjang di lib/mrp/clientFiles.ts.
import { openPreviewWindow, fillPreviewWindow, readProofAsDataUrl } from "@/lib/mrp/clientFiles";
import { viewInvoiceBuktiPv } from "@/lib/mrp/viewInvoicePv";

// Batas ukuran & pembacaan file bukti (PDF/JPG/PNG) ada di readProofAsDataUrl (lib/mrp/clientFiles.ts) -- batas dicek pada ukuran hasil encode base64, di bawah body limit Server Action 2 MB.

function viewPaymentProof(invoiceId: string) {
  return viewAttachments("INVOICE_PAYMENT_PROOF", invoiceId, "Bukti pembayaran belum dilampirkan.");
}

// Pembaca file bukti untuk kotak unggah multi-file (PDF/JPG/PNG; gambar besar dikecilkan otomatis).
async function readProofFile(file: File): Promise<AttachFile | { error: string }> {
  const r = await readProofAsDataUrl(file);
  return "error" in r ? { error: r.error } : { dataUrl: r.dataUrl, fileName: r.fileName };
}

async function viewSupportFile(invoiceId: string) {
  const win = openPreviewWindow();
  try {
    const file = await getInvoiceSupportFileAction(invoiceId);
    if (!file) {
      win?.close();
      return;
    }
    fillPreviewWindow(win, file.dataUrl);
  } catch (err) {
    win?.close();
    throw err;
  }
}

/** Panel "Payment" (material) — konten diekstrak dari halaman lama /finance/payment,
 *  sekarang dipakai sebagai satu sub-tab di halaman gabungan /finance/payment. */
export function PaymentPanel() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const [unduhBuktiOpen, setUnduhBuktiOpen] = useState(false);

  const invoices = useMrpStore((s) => s.invoices);
  const setInvoicesPaid = useMrpStore((s) => s.setInvoicesPaid);
  const materialPOs = useMrpStore((s) => s.materialPOs);
  const setInvoicesTxnCreated = useMrpStore((s) => s.setInvoicesTxnCreated);
  const sysadminView = useSysadminMode();
  const setInvoicePaymentProof = useMrpStore((s) => s.setInvoicePaymentProof);
  // Item revisi 2026-09-06: dipakai untuk detail biaya maklon terkait begitu baris invoice
  // di-expand (lihat renderExpanded di bawah) -- Finance minta lihat "detail maklon" juga, bukan
  // cuma rincian material invoice-nya sendiri.
  const maklonPOs = useMrpStore((s) => s.maklonPOs);
  // Revisi 2026-09-06: saldo deposit vendor (dari klaim yang diselesaikan lewat "retur + pesan
  // ulang", lihat material-claims/page.tsx) -- fungible per supplier, dipakai manual di sini untuk
  // mengurangi pembayaran invoice APA PUN ke supplier yang sama.
  const vendorDeposits = useMrpStore((s) => s.vendorDeposits);
  const applyVendorDeposit = useMrpStore((s) => s.applyVendorDeposit);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // Entitas hanya dipilih Finance (owner 2026-12-10). PO Level 1-2 disetujui tanpa lewat Finance, jadi entitas PV-nya kosong dan dipilih di sini
  // sebelum bisa dibayar. PV yang entitasnya sudah dari PO Approval tetap tampil sebagai teks.
  const entitasList = useMrpStore((s) => s.entitasList);
  const refreshStore = useMrpStore((s) => s.refresh);
  const [entitySaving, setEntitySaving] = useState<string | null>(null);
  async function chooseInvoiceEntity(inv: RawMaterialInvoice, entitas: string) {
    if (!entitas) return;
    if (!window.confirm(`Pilih entitas ${entitas} untuk PV ${inv.noInvoiceVendor || inv.id}? Entitas tidak bisa diganti dari halaman ini sesudahnya.`)) return;
    setEntitySaving(inv.id);
    try {
      unwrapAction(await setInvoiceEntityAction(inv.id, entitas));
      await refreshStore({ full: true });
    } catch (e) {
      window.alert("Gagal menyimpan entitas: " + (e instanceof Error ? e.message : String(e)));
    } finally {
      setEntitySaving(null);
    }
  }

  const [fakturSaving, setFakturSaving] = useState<string | null>(null);
  async function chooseInvoiceFaktur(inv: RawMaterialInvoice, value: string) {
    const pilihan = fakturPajakFromSelect(value);
    if (pilihan === undefined) return;
    if (!window.confirm(`Pilih "${fakturPajakLabel(pilihan)}" untuk PV ${inv.noInvoiceVendor || inv.id}? Pilihan tidak dapat diganti dari halaman ini sesudahnya.`)) return;
    setFakturSaving(inv.id);
    try {
      unwrapAction(await setInvoiceFakturAction(inv.id, pilihan));
      await refreshStore({ full: true });
    } catch (e) {
      window.alert("Gagal menyimpan pilihan faktur pajak: " + (e instanceof Error ? e.message : String(e)));
    } finally {
      setFakturSaving(null);
    }
  }

  // Bukti pembayaran opsional yang dipilih SEBELUM klik "Bayar" — dipasangkan ke semua invoice
  // yang dibayar di klik itu (item 2.7).
  const [proofFiles, setProofFiles] = useState<AttachFile[]>([]);
  // Upload/ganti bukti INLINE per-baris (setelah invoice sudah PAID) — null = tidak ada baris yang
  // sedang membuka file picker-nya.
  const [uploadingFor, setUploadingFor] = useState<string | null>(null);
  const [rowProofError, setRowProofError] = useState("");
  const [rowFiles, setRowFiles] = useState<AttachFile[]>([]);
  const [rowSaving, setRowSaving] = useState(false);

  // Revisi 2026-09-06: jumlah saldo deposit yang mau dipakai untuk pembayaran ini -- SELALU
  // kosong/0 di awal (harus diisi manual oleh Finance, tidak pernah auto-terisi dari saldo yang
  // tersedia) & di-reset lagi setiap ganti seleksi invoice, supaya tidak kebawa nyangkut ke
  // seleksi berikutnya yang beda supplier/tagihan.
  const [depositAmount, setDepositAmount] = useState(0);
  const [showDepositDetail, setShowDepositDetail] = useState(false);
  // Revisi 2026-10-17 (owner: nota sementara vs final): nominal yang benar-benar ditransfer (0 = sama dengan tagihan) dan
  // dokumen pendukung opsional (mis. nota awal). Lebih dari tagihan -> selisih jadi saldo deposit supplier.
  const [transferAmount, setTransferAmount] = useState(0);
  const [supportDataUrl, setSupportDataUrl] = useState<string | undefined>(undefined);
  const [supportFileName, setSupportFileName] = useState<string | undefined>(undefined);
  const [supportError, setSupportError] = useState("");
  // B2: increment ini setelah "Bayar" sukses untuk memaksa DataTable menutup baris yang sedang
  // ter-expand (lihat collapseSignal di data-table.tsx) -- TIDAK mereset filter/kolom tabel.
  const [collapseSignal, setCollapseSignal] = useState(0);
  // Revisi 2026-09-17 (owner: "ikuti konsep PO Approval -- filter MRP untuk yang akan dipayment,
  // begitu dibayar turun ke tabel di bawah yang di-grouping per MRP"): dipecah jadi 2 bagian
  // seperti po-material-panel.tsx -- bagian ATAS (dropdown "No MRP (siap dibayar)" + DataTable
  // invoice berstatus INVOICED, checkbox + kotak Bayar) SAMA PERSIS pola "No MRP (menunggu
  // approval)" di PO Approval; bagian BAWAH tabel pohon riwayat (MRP -> Supplier -> invoice) untuk
  // invoice yang SUDAH lewat status INVOICED (PAID/DELIVERY/RECEIVING/dst) -- state navigasinya
  // sengaja dipisah dari selector atas supaya keduanya independen (sama seperti selectedMrpId vs
  // expandedMrpApproved di po-material-panel.tsx).
  const [selectedMrpId, setSelectedMrpId] = useState<string>("");
  const [shownReadyIds, setShownReadyIds] = useState<Set<string> | null>(null);
  const [shownHistoryIds, setShownHistoryIds] = useState<Set<string> | null>(null);

  if (!mounted) return null;

  // Termasuk invoice "terima lebih awal" (dimajukan Sysadmin ke DELIVERY dst sebelum dibayar, migration 0089) selama belum dibayar.
  const readyInvoices = invoices.filter((i) => invoiceAwaitingPayment(i) && !isSyntheticSupplier(i.supplier));
  const readyMrpIds = Array.from(new Set(readyInvoices.map((i) => i.mrpId))).sort((a, b) => b.localeCompare(a, "id-ID"));
  // Dihitung langsung saat render (bukan lewat useEffect, sama pola dengan po-maklon-panel.tsx) --
  // begitu MRP terpilih sudah tidak ada lagi invoice siap-bayarnya (semua sudah dibayar), otomatis
  // "jatuh" ke MRP siap-bayar pertama berikutnya.
  const effectiveMrpId = selectedMrpId && readyMrpIds.includes(selectedMrpId) ? selectedMrpId : readyMrpIds[0] ?? "";
  const scopedReadyInvoices = readyInvoices.filter((i) => i.mrpId === effectiveMrpId);

  // Riwayat (bagian bawah) -- SEMUA invoice yang statusnya sudah lewat INVOICED (siap-bayar sudah
  // ditangani di bagian atas), dikelompokkan MRP -> Supplier untuk tabel pohon status/histori.
  const historyInvoices = invoices.filter((i) => !invoiceAwaitingPayment(i) && !isSyntheticSupplier(i.supplier) && !isPaidOutsideErp(i));
  const historyRows = historyInvoices.map((i) => ({ ...i, supplier: i.supplier || "— Belum ada supplier —" }));
  const rupiahSum = (list: RawMaterialInvoice[]) => list.reduce((t, i) => t + i.totalBiaya, 0);
  const shownReady = shownReadyIds ? scopedReadyInvoices.filter((i) => shownReadyIds.has(i.id)) : scopedReadyInvoices;
  const shownHistory = shownHistoryIds ? historyRows.filter((i) => shownHistoryIds.has(i.id)) : historyRows;

  const selectedList = invoices.filter((i) => selected.has(i.id));
  // Invoice dari PO Material yang belum disetujui (dispensasi Sysadmin, migration 0090) belum bisa dibayar sampai PO-nya approved.
  const poNotApproved = (i: RawMaterialInvoice) => {
    const po = materialPOs.find((p) => p.id === i.poId);
    return !!po && !po.approved;
  };
  const selectableToPay = selectedList.filter((i) => invoiceAwaitingPayment(i) && !poNotApproved(i));
  const selectableToUnpay = selectedList.filter((i) => i.status === "PAID");
  // Saldo deposit cuma relevan kalau SEMUA invoice yang mau dibayar berasal dari supplier yang
  // SAMA (ledger-nya per supplier, lihat vendor_deposits) -- kalau campur, sembunyikan kotaknya
  // dengan catatan, jangan tebak-tebak alokasi ke supplier mana.
  const paySuppliers = new Set(selectableToPay.map((i) => i.supplier));
  const depositSupplier = paySuppliers.size === 1 ? selectableToPay[0]?.supplier : undefined;
  const depositBalance = depositSupplier ? vendorDepositBalance(depositSupplier, vendorDeposits) : 0;
  // Item revisi 2026-09-07 (owner: "kenapa masih harus bayar dengan nilai pv terbaru? kan kita
  // cuman harus bayar selisihnya saja"): totalTagihan sekarang pakai SISA tagihan riil per invoice
  // (outstandingAmountForInvoice, sudah netting DEBIT deposit yang otomatis diterapkan saat PV
  // pengganti klaim dibuat -- lihat createClaimReplacementInvoiceAction), bukan totalBiaya mentah
  // lagi -- supaya kotak "Bayar" otomatis cuma minta selisihnya untuk PV pengganti yang kreditnya
  // sudah diterapkan otomatis. Untuk invoice biasa (atau PV pengganti LAMA dari sebelum revisi ini
  // yang belum sempat di-auto-apply), hasilnya identik dengan totalBiaya seperti sebelumnya.
  const totalTagihan = selectableToPay.reduce((a, i) => a + outstandingAmountForInvoice(i, vendorDeposits), 0);
  const depositCap = Math.max(0, Math.min(depositBalance, totalTagihan));
  const depositEntries = depositSupplier ? vendorDepositEntriesFor(depositSupplier, vendorDeposits) : [];
  // Revisi 2026-09-06 (v2): kalau yang dipilih PERSIS 1 invoice & itu PV pengganti hasil klaim,
  // tunjukkan selisihnya langsung (bukan minta Finance menghitung sendiri dari 2 angka) -- tombol
  // "Isi otomatis" tetap klik eksplisit, bukan auto-terisi (aturan "harus manual" tidak berubah).
  const singleClaimInvoice = selectableToPay.length === 1 && selectableToPay[0].sourceClaimId ? selectableToPay[0] : undefined;
  const claimCredit = singleClaimInvoice ? vendorDepositCreditForClaim(singleClaimInvoice.sourceClaimId!, vendorDeposits) : 0;
  const claimSelisih = singleClaimInvoice ? singleClaimInvoice.totalBiaya - claimCredit : 0;
  // Revisi 2026-09-07: sisa tagihan RIIL invoice ini (sudah netting DEBIT yang sudah diterapkan,
  // baik otomatis waktu dibuat MAUPUN manual dari sebelumnya) -- kalau sudah < totalBiaya berarti
  // kreditnya SUDAH diterapkan, "Isi otomatis" di bawah jadi tidak relevan lagi (disembunyikan).
  const claimOutstanding = singleClaimInvoice ? outstandingAmountForInvoice(singleClaimInvoice, vendorDeposits) : 0;
  const claimCreditAlreadyApplied = singleClaimInvoice ? singleClaimInvoice.totalBiaya - claimOutstanding : 0;

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    // Ganti seleksi -- reset jumlah saldo deposit yang mau dipakai, supaya tidak kebawa nyangkut
    // ke tagihan/supplier baru (bisa jadi cap-nya sudah beda).
    setDepositAmount(0);
    setTransferAmount(0);
  }

  async function handleSupportFileChange(file: File | null) {
    setSupportError("");
    if (!file) {
      setSupportDataUrl(undefined);
      setSupportFileName(undefined);
      return;
    }
    const r = await readProofAsDataUrl(file);
    if ("error" in r) {
      setSupportError(r.error);
      setSupportDataUrl(undefined);
      setSupportFileName(undefined);
      return;
    }
    setSupportDataUrl(r.dataUrl);
    setSupportFileName(r.fileName);
  }

  // Item revisi 2026-09-06: bukti pembayaran SEKARANG WAJIB sebelum tombol "Bayar" bisa diklik --
  // dulu opsional (bisa dilampirkan belakangan lewat kolom "Bukti Pembayaran"), tapi Finance minta
  // dibalik supaya tidak ada invoice yang ke-PAID tanpa bukti transfer sama sekali. Upload
  // belakangan lewat kolom di tabel (openRowUpload) TETAP ada untuk kasus invoice lama yang
  // terlanjur PAID sebelum aturan ini berlaku.
  // Nominal ditransfer: kosong/0 = sama dengan tagihan. Kurang dari tagihan ditolak; lebih = selisih jadi saldo deposit supplier.
  const dueNet = Math.max(0, totalTagihan - Math.min(depositAmount, depositCap));
  const transferNum = transferAmount > 0 ? transferAmount : undefined;
  const underpay = transferNum !== undefined && transferNum < dueNet - 0.5;
  const overpay = transferNum !== undefined && !underpay ? Math.round(transferNum - dueNet) : 0;
  const overpayBlocked = overpay > 0 && paySuppliers.size > 1;
  const noEntityToPay = selectableToPay.filter((i) => !i.entity);
  // Faktur pajak wajib dipilih untuk PV yang dibukukan sejak fitur ini berlaku (owner 2026-12-17); PV lama tetap bisa dibayar tanpa pilihan.
  const noFakturToPay = selectableToPay.filter((i) => i.fakturPajak === undefined && fakturPajakRequired(i.bookedAt));
  // Lunas penuh dari deposit (owner 2026-12-24): tidak ada uang yang ditransfer, jadi bukti bayar tidak diminta.
  const paidByDeposit = selectableToPay.length > 0 && dueNet <= 0.5 && transferNum === undefined;
  const canPay = (proofFiles.length > 0 || paidByDeposit) && selectableToPay.length > 0 && !underpay && !overpayBlocked && noEntityToPay.length === 0 && noFakturToPay.length === 0;

  async function handlePay() {
    if (proofFiles.length === 0 && !paidByDeposit) return;
    const ids = selectableToPay.map((i) => i.id);
    // Item revisi 2026-09-17 (owner: "action payment tidak bisa dilakukan kalau tidak upload
    // bukti pembayaran"): proof sekarang dikirim BERSAMAAN dengan penandaan lunas (1 panggilan,
    // bukan 2 round-trip terpisah lagi) -- server (setInvoicesPaidAction) menolak menandai PAID
    // sama sekali kalau proof-nya kosong, jadi tidak ada lagi celah invoice sempat PAID tanpa
    // bukti walau cuma sesaat di antara 2 await terpisah.
    // Revisi 2026-09-06: pakai saldo deposit HANYA kalau Finance benar-benar mengisi jumlahnya
    // (default 0, tidak pernah auto) -- di-clamp lagi ke depositCap di sini sebagai jaring
    // pengaman terakhir sebelum dikirim (server sendiri tetap validasi ulang, lihat
    // applyVendorDepositAction), untuk jaga-jaga kalau cap sempat berubah antara input & klik.
    const amountToApply = Math.min(depositAmount, depositCap);
    const proof = proofFiles[0] ? { dataUrl: proofFiles[0].dataUrl, fileName: proofFiles[0].fileName } : undefined;
    await setInvoicesPaid(
      ids,
      true,
      proof,
      { transferAmount: transferNum, depositUsed: amountToApply, support: supportDataUrl ? { dataUrl: supportDataUrl, fileName: supportFileName } : undefined }
    );
    // Tanpa bukti (lunas dari deposit), saldo sudah dipotong server bersamaan dengan penandaan lunas.
    if (proof && depositSupplier && amountToApply > 0) {
      await applyVendorDeposit(depositSupplier, amountToApply, ids);
    }
    // File ke-2 dan seterusnya (kalau ada) disimpan setelah pembayaran tercatat; kegagalan hanya diberi tahu, pembayaran tidak dibatalkan.
    const extraError = proof ? await saveExtraAttachments("INVOICE_PAYMENT_PROOF", ids, proofFiles) : null;
    if (extraError) window.alert("Pembayaran tersimpan, tetapi file tambahan gagal diunggah: " + extraError + "\nUnggah ulang lewat kolom Bukti Pembayaran > Ganti.");
    setSelected(new Set());
    setProofFiles([]);
    setDepositAmount(0);
    setTransferAmount(0);
    setSupportDataUrl(undefined);
    setSupportFileName(undefined);
    setSupportError("");
    // B2: seluruh await di atas sukses (tidak throw) -- picu auto-collapse baris yang sedang
    // ter-expand (lihat collapseSignal di data-table.tsx). Kalau salah satu await di atas throw,
    // fungsi ini berhenti lebih awal & baris tidak (t)erkolaps.
    setCollapseSignal((v) => v + 1);
  }

  // Round-3 fix (Reviewer should-fix #2): "Ganti"/"Upload" dulu langsung setUploadingFor(i.id)
  // tanpa membersihkan rowProofError -- kalau baris A sempat error (mis. pilih file bukan-PDF)
  // lalu user pindah ke "Ganti"/"Upload" baris B TANPA klik "Batal" dulu, pesan error baris A
  // masih nempel tampil di baris B padahal belum ada file apapun yang dipilih untuk B. rowProofError
  // sengaja tetap satu state global (bukan di-key per invoice) karena cuma satu baris yang bisa
  // dalam mode upload sekaligus (uploadingFor cuma satu id) -- jadi cukup dibersihkan di SETIAP
  // titik masuk mode upload, bukan cuma di "Batal".
  function openRowUpload(invoiceId: string) {
    setRowProofError("");
    setRowFiles([]);
    setUploadingFor(invoiceId);
  }

  async function saveRowProof(invoiceId: string) {
    if (rowFiles.length === 0 || rowSaving) return;
    setRowSaving(true);
    setRowProofError("");
    try {
      await setInvoicePaymentProof([invoiceId], rowFiles[0].dataUrl, rowFiles[0].fileName);
      const extraError = await saveExtraAttachments("INVOICE_PAYMENT_PROOF", [invoiceId], rowFiles);
      if (extraError) {
        setRowProofError("File utama tersimpan, tetapi file tambahan gagal: " + extraError);
        return;
      }
      setRowFiles([]);
      setUploadingFor(null);
    } finally {
      setRowSaving(false);
    }
  }

  // Revisi 2026-09-07: susunan default diminta ulang jadi fokus ke rekonsiliasi klaim -- No MRP,
  // No PO, PO Reference, Harga, Pembayaran Sebelumnya, Selisih, Status (+ Lampiran/Bukti Pembayaran
  // tetap default di ujung karena keduanya aksi inti alur Bayar, bukan cuma info). Kode Transaksi/
  // Supplier/No Invoice Supplier pindah ke toggle "Kolom" (tetap ada, cuma tidak lagi kolom
  // pertama yang kelihatan). Status Klaim (badge "Deposit +Rp...") DIHAPUS sebagai kolom terpisah
  // -- badge-nya sekarang menyatu di kolom "Status" (lihat render "status" di bawah) supaya
  // langsung kelihatan baris mana yang jadi saldo deposit tanpa buka kolom tambahan.
  const vendorProduksiName = (i: RawMaterialInvoice) => VENDOR_PRODUKSI[i.destinationVendor]?.name ?? i.destinationVendor;
  const columns: ColumnDef<RawMaterialInvoice>[] = [
    { key: "sysadmin", label: "Aksi Sysadmin", default: true, sysadmin: true, render: (i) => <SysadminActionsBar compact actions={materialInvoicePaymentCorrections(i, vendorDeposits)} /> },
    { key: "noMrp", label: "No MRP", default: true, render: (i) => <span className="font-mono">{i.mrpId}</span> },
    // "No PO" = nama PO tanpa akhiran entitas (PO yang dipecah per entitas terbaca sama); "No PO ID" = primary key asli, disembunyikan lewat Kolom.
    { key: "noPo", label: "No PO", default: false, render: (i) => <span className="font-mono font-medium">{poDisplayNo(i.poId, i.entity)}</span> },
    { key: "noPoId", label: "No PO ID", default: false, render: (i) => <span className="font-mono">{i.poId}</span> },
    { key: "vendorProduksi", label: "Vendor Produksi", default: true, render: (i) => vendorProduksiName(i) },
    // Revisi 2026-09-06 (v2): "PO Reference" ke invoice LAMA yang diretur (cuma terisi untuk PV
    // pengganti hasil klaim, lihat sourceClaimId di types.ts) -- "—" untuk invoice biasa.
    {
      key: "poReferenceLama",
      label: "PO Reference",
      default: false, // Revisi 2026-11-06 (owner): kolom khusus PV pengganti klaim, disembunyikan secara bawaan (tetap ada di toggle "Kolom").
      render: (i) => (i.sourceClaimId ? <span className="font-mono">{claimKeySourceInvoiceId(i.sourceClaimId)}</span> : <span className="font-sans text-[11px] text-text-muted">—</span>),
    },
    { key: "nilai", aggregate: aggSum((i) => i.totalBiaya, (n) => <span className="font-semibold">{formatRupiah(n)}</span>), label: "Harga", default: true, align: "right", render: (i) => {
      // Invoice dengan downpayment/kredit deposit yang sudah diterapkan: Harga = nilai PV penuh, yang dibayar hanya sisanya.
      const sisa = outstandingAmountForInvoice(i, vendorDeposits);
      if (!invoiceAwaitingPayment(i)) return formatRupiah(i.totalBiaya);
      const dp = downpaymentForInvoice(i.id, vendorDeposits);
      return (
        <span>
          {formatRupiah(i.totalBiaya)}
          {sisa < i.totalBiaya && (
            <span className="block font-sans text-[10px] font-semibold text-warning-fg">
              {dp > 0 ? "DP " + formatRupiah(dp) + " · " : ""}bayar sisa {formatRupiah(sisa)}
            </span>
          )}
          {i.status !== "INVOICED" && <span className="block font-sans text-[10px] font-semibold text-danger-fg">Sudah diantar {i.deliveredAt ? formatDate(i.deliveredAt) : ""} · belum lunas</span>}
        </span>
      );
    } },
    {
      key: "pembayaranSebelumnya",
      label: "Pembayaran Sebelumnya",
      default: false, // Revisi 2026-11-06 (owner): lihat catatan "PO Reference".
      align: "right",
      render: (i) =>
        i.sourceClaimId ? <span className="font-mono">{formatRupiah(vendorDepositCreditForClaim(i.sourceClaimId, vendorDeposits))}</span> : <span className="font-sans text-[11px] text-text-muted">—</span>,
    },
    {
      key: "selisihKlaim",
      label: "Selisih",
      default: false, // Revisi 2026-11-06 (owner): lihat catatan "PO Reference".
      align: "right",
      render: (i) => {
        if (!i.sourceClaimId) return <span className="font-sans text-[11px] text-text-muted">—</span>;
        const selisih = i.totalBiaya - vendorDepositCreditForClaim(i.sourceClaimId, vendorDeposits);
        return (
          <span className={"font-mono font-medium " + (selisih < 0 ? "text-success-fg" : "text-warning-fg")}>
            {selisih >= 0 ? "+" : "−"}
            {formatRupiah(Math.abs(selisih))}
          </span>
        );
      },
    },
    {
      key: "status",
      label: "Status",
      default: true,
      render: (i) => {
        // "Deposit" cuma untuk kasus PV pengganti klaim yang LEBIH MURAH dari PV lama (selisih
        // negatif) -- sesuai kesepakatan dengan owner. Ditumpuk di bawah badge status biasa supaya
        // langsung kelihatan baris mana yang jadi saldo deposit tanpa buka kolom terpisah lagi.
        const selisih = i.sourceClaimId ? i.totalBiaya - vendorDepositCreditForClaim(i.sourceClaimId, vendorDeposits) : 0;
        const isDeposit = !!i.sourceClaimId && selisih < 0;
        return (
          <div className="flex flex-col items-start gap-1">
            <StatusPill tone={pvTone(pvStatusMaterial(i))}>{pvStatusMaterial(i)}</StatusPill>
            {i.status !== "INVOICED" && invoiceAwaitingPayment(i) && (
              <span title="Material sudah diantar sebelum lunas; tagihan belum dibayar">
                <StatusPill tone="warning">Sudah diantar</StatusPill>
              </span>
            )}
            {invoiceAwaitingPayment(i) && poNotApproved(i) && (
              <span title="PO Material belum disetujui penuh; invoice dibuat lebih awal (dispensasi Sysadmin). Baru bisa dibayar setelah PO approved.">
                <StatusPill tone="danger">MENUNGGU APPROVAL PO</StatusPill>
              </span>
            )}
            {isDeposit && <StatusPill tone="success">Deposit +{formatRupiah(-selisih)}</StatusPill>}
          </div>
        );
      },
    },
    // Penanda "transaksi sudah dibuat" (permintaan user Finance 2026-10-20, migration 0071): centang untuk invoice yang
    // transaksinya sudah dibuat di bank/sistem pembayaran tapi bukti bayarnya belum ada. Invoice TETAP di tabel ini.
    {
      key: "txnCreated",
      label: "Transaksi",
      default: true,
      render: (i) => {
        if (!invoiceAwaitingPayment(i)) return <span className="text-text-muted">—</span>;
        const done = !!i.txnCreatedAt;
        const info = done ? `Transaksi dibuat${i.txnCreatedBy ? ` oleh ${i.txnCreatedBy}` : ""}${i.txnCreatedAt ? ` pada ${formatDate(i.txnCreatedAt.slice(0, 10))}` : ""}` : "Belum ditandai -- klik kalau transaksi sudah dibuat";
        return (
          <button
            type="button"
            title={info}
            disabled={sysadminView}
            onClick={(e) => {
              e.stopPropagation();
              void setInvoicesTxnCreated([i.id], !done).catch(() => {});
            }}
            className={
              "inline-flex items-center gap-1 rounded-md border px-2 py-[3px] font-sans text-[10.5px] font-semibold disabled:cursor-default " +
              (done ? "border-[#B7DFC5] bg-[#EAF7EF] text-success-fg" : "border-[#CBD5DF] bg-white text-text-muted hover:border-accent-blue hover:text-action-primary")
            }
          >
            {done ? "✓ Dibuat" : "Belum"}
          </button>
        );
      },
    },
    { key: "kodeTransaksi", label: "Kode Transaksi", default: false, render: (i) => <span className="font-mono font-medium">{i.kodeTransaksi}</span> },
    // Revisi 2026-10-17 (owner): kolom "Supplier / Vendor" dipisah jadi dua kolom; Vendor Produksi tampil default.
    { key: "supplier", label: "Supplier", default: false, render: (i) => i.supplier },
    { key: "noInvVendor", label: "No Invoice Supplier", default: false, render: (i) => i.noInvoiceVendor || "—" },
    // Kode cabang supplier (owner 2026-10-20): dua huruf pertama No Invoice Supplier (OH = Holis Bandung, OR = Kebon Jukut
    // Bandung, OB = Soekarno Surabaya) -- daftar kode di lib/mrp/supplierBranch.ts.
    {
      key: "kodeCabang",
      label: "Kode Cabang",
      default: true,
      render: (i) => {
        const r = supplierBranchFromInvoiceNo(i.noInvoiceVendor);
        if (!r) return "—";
        return (
          <span className="inline-flex items-center gap-1.5">
            <span className="rounded bg-[#EEF3F8] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-info-fg">{r.code}</span>
            <span>{r.branch ? `${r.branch.nama} (${r.branch.kota})` : "belum terdaftar"}</span>
          </span>
        );
      },
    },
    {
      key: "sumber",
      label: "Sumber",
      default: false,
      render: (i) => (i.sourceClaimId ? <StatusPill tone="info">Reorder klaim</StatusPill> : <span className="font-sans text-[11px] text-text-muted">PO biasa</span>),
    },
    { key: "roll", aggregate: aggSum((i) => i.qtyReady, (n) => <span className="font-semibold">{n}</span>), label: "Roll", default: false, align: "right", render: (i) => i.qtyReady },
    {
      key: "entitas",
      label: "Entitas",
      default: false,
      render: (i) =>
        i.entity ? (
          i.entity
        ) : invoiceAwaitingPayment(i) && !sysadminView ? (
          <select
            value=""
            disabled={entitySaving === i.id}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => void chooseInvoiceEntity(i, e.target.value)}
            className="rounded-md border border-warning bg-warning-bg px-2 py-1 font-sans text-xs"
            title="PO ini tidak lewat approval Finance (Level 1-2): pilih entitas dulu sebelum dibayar"
          >
            <option value="">{entitySaving === i.id ? "Menyimpan…" : "— pilih entitas —"}</option>
            {entitasList.map((e) => (
              <option key={e.id} value={e.nama}>
                {e.nama}
              </option>
            ))}
          </select>
        ) : (
          <span className="text-text-muted">—</span>
        ),
    },
    {
      key: "faktur",
      label: "Faktur pajak",
      default: true,
      render: (i) =>
        i.fakturPajak !== undefined ? (
          fakturPajakLabel(i.fakturPajak)
        ) : invoiceAwaitingPayment(i) && !sysadminView ? (
          <select
            value=""
            disabled={fakturSaving === i.id}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => void chooseInvoiceFaktur(i, e.target.value)}
            className={"rounded-md border px-2 py-1 font-sans text-xs " + (fakturPajakRequired(i.bookedAt) ? "border-warning bg-warning-bg" : "border-[#DDE4EB]")}
            title={fakturPajakRequired(i.bookedAt) ? "Pilih faktur pajak dulu sebelum dibayar" : "PV lama: pilihan faktur pajak tidak diwajibkan"}
          >
            <option value="">{fakturSaving === i.id ? "Menyimpan…" : "— pilih faktur pajak —"}</option>
            {FAKTUR_PAJAK_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        ) : (
          <span className="text-text-muted">—</span>
        ),
    },
    {
      key: "bukti",
      label: "Lampiran Invoice",
      default: true,
      render: (i) =>
        i.buktiPvAvailable ? (
          <button onClick={() => void viewInvoiceBuktiPv(i.id)} className="font-sans text-[11px] font-semibold text-action-primary underline">
            Lihat / Download
          </button>
        ) : (
          <span className="font-sans text-[11px] text-text-muted">—</span>
        ),
    },
    {
      key: "buktiBayar",
      label: "Bukti Pembayaran",
      default: true,
      render: (i) => {
        if (uploadingFor === i.id) {
          return (
            <div className="flex flex-col items-start gap-1">
              <div className="w-48">
                <MultiFileInput
                  files={rowFiles}
                  onChange={setRowFiles}
                  readFile={readProofFile}
                  accept="application/pdf,image/jpeg,image/png"
                  inputClassName="w-full text-[10.5px] file:mr-1.5 file:rounded file:border-0 file:bg-info-bg file:px-2 file:py-0.5 file:font-sans file:text-[10.5px] file:font-semibold file:text-info-fg"
                />
              </div>
              {rowProofError && <span className="font-sans text-[10.5px] text-danger-fg">{rowProofError}</span>}
              <div className="flex items-center gap-2">
                <button
                  onClick={() => void saveRowProof(i.id)}
                  disabled={rowFiles.length === 0 || rowSaving}
                  className="rounded bg-action-primary px-2 py-0.5 font-sans text-[10.5px] font-semibold text-white disabled:opacity-50"
                >
                  {rowSaving ? "Menyimpan…" : "Simpan"}
                </button>
                <button onClick={() => { setUploadingFor(null); setRowProofError(""); setRowFiles([]); }} className="font-sans text-[10.5px] text-text-muted underline">
                  Batal
                </button>
              </div>
            </div>
          );
        }
        if (i.buktiBayarAt) {
          return (
            <div className="flex items-center gap-2">
              <button onClick={() => viewPaymentProof(i.id)} className="font-sans text-[11px] font-semibold text-action-primary underline">
                Lihat / Download
              </button>
              {!invoiceAwaitingPayment(i) && (
                <button onClick={() => openRowUpload(i.id)} className="font-sans text-[11px] text-text-muted underline">
                  Ganti
                </button>
              )}
              {i.supportFileName && (
                <button onClick={() => viewSupportFile(i.id)} className="font-sans text-[11px] font-semibold text-action-primary underline" title={i.supportFileName}>
                  Nota pendukung
                </button>
              )}
            </div>
          );
        }
        // Lunas penuh dari saldo deposit: memang tidak ada bukti transfer.
        if (!invoiceAwaitingPayment(i) && outstandingAmountForInvoice(i, vendorDeposits) <= 0.5 && vendorDeposits.some((e) => e.kind === "DEBIT" && e.sourceInvoiceId === i.id)) {
          return <span className="font-sans text-[11px] text-text-muted">Lunas via deposit</span>;
        }
        // "PAID atau setelahnya" -- sebelum PAID belum ada apapun yang dibayar jadi belum relevan
        // untuk upload bukti pembayaran.
        // Yang belum dibayar (termasuk yang sudah diantar sebelum lunas) melampirkan bukti lewat tombol Bayar, bukan dari kolom ini.
        if (i.status !== "WAITING_INVOICE" && !invoiceAwaitingPayment(i)) {
          return (
            <button onClick={() => openRowUpload(i.id)} className="font-sans text-[11px] font-semibold text-action-primary underline">
              Upload
            </button>
          );
        }
        return <span className="font-sans text-[11px] text-text-muted">—</span>;
      },
    },
    // Tanggal + jam bukti pembayaran diupload (bukti_bayar_at); kalau bukti diganti, yang tampil waktu unggahan terakhir. Kosong kalau belum ada bukti.
    { key: "buktiBayarAt", label: "Tgl Upload Bukti", default: false, render: (i) => <span className="font-sans text-[11px]">{i.buktiBayarAt ? formatDateTime(i.buktiBayarAt) : "—"}</span> },
    // PIC Finance yang memproses pembayaran (migration 0082); kosong untuk invoice yang belum dibayar.
    { key: "paidBy", label: "PIC Pembayaran", default: true, render: (i) => <span className="font-sans text-[11px]">{i.status === "PAID" || i.paidAt ? i.paidBy ?? "-" : "—"}</span> },
  ];
  // Tabel "Invoice siap dibayar" belum ada yang dibayar, jadi PIC Pembayaran selalu kosong di sana -- disembunyikan secara bawaan (owner 2026-11-06).
  // Tabel riwayat tetap menampilkannya. Keduanya masih bisa diubah lewat tombol "Kolom".
  // Urutan dan kolom bawaan tabel "Invoice siap dibayar" (owner 2026-11-08): No MRP, Supplier, Vendor Produksi, Harga, No Invoice Supplier, Kode Transaksi, Transaksi,
  // Entitas, Lampiran Invoice, Bukti Pembayaran. Kolom lain (Status, Kode Cabang, PIC Pembayaran, dst.) tetap ada di tombol "Kolom", tidak tampil bawaan.
  const READY_ORDER = ["sysadmin", "noMrp", "supplier", "vendorProduksi", "nilai", "noInvVendor", "kodeTransaksi", "txnCreated", "entitas", "bukti", "buktiBayar"];
  const readyColumns: ColumnDef<RawMaterialInvoice>[] = [
    ...READY_ORDER.map((k) => columns.find((c) => c.key === k)).filter((c): c is ColumnDef<RawMaterialInvoice> => !!c),
    ...columns.filter((c) => !READY_ORDER.includes(c.key)),
  ].map((c) => (c.sysadmin ? c : { ...c, default: READY_ORDER.includes(c.key) }));

  // Item revisi 2026-09-06: klik baris untuk lihat detail material (rincian per warna + add buy)
  // DAN detail maklon (biaya PO Produksi terkait) sekaligus -- diekstrak jadi fungsi biasa (dulu
  // inline di dalam satu-satunya DataTable) supaya bisa dipakai ULANG di dua DataTable terpisah
  // (siap-bayar di atas & riwayat di bawah, lihat revisi 2026-09-17) tanpa duplikasi ~150 baris.
  function renderInvoiceDetail(i: RawMaterialInvoice) {
    const relatedMaklon = maklonPOs.find((p) => p.mrpId === i.mrpId && p.vendorProduksi === i.destinationVendor);
    const materialSubtotal = i.colorEntries.reduce((a, c) => a + c.hargaPerRoll * c.rolls.reduce((s, w) => s + w, 0), 0);
    const addBuyTotal = i.addBuys.reduce((a, b) => a + b.totalHarga, 0);
    const claimCreditForRow = i.sourceClaimId ? vendorDepositCreditForClaim(i.sourceClaimId, vendorDeposits) : 0;
    const claimSelisihForRow = i.totalBiaya - claimCreditForRow;
    const outstandingForRow = outstandingAmountForInvoice(i, vendorDeposits);
    const creditAlreadyAppliedForRow = i.totalBiaya - outstandingForRow;
    return (
      <div className="flex flex-col gap-3">
        {i.status !== "INVOICED" && invoiceAwaitingPayment(i) && (
          <div className="rounded-md border border-[#F0DFC2] bg-warning-bg px-3.5 py-2.5 font-sans text-[11.5px] text-warning-fg">
            <span className="font-semibold">Material sudah diantar {i.deliveredAt ? formatDate(i.deliveredAt) : ""} sebelum lunas.</span> Yang perlu dibayar {formatRupiah(outstandingForRow)}; unggah bukti lewat tombol Bayar.
          </div>
        )}
        {i.sourceClaimId && (
          <div className="overflow-hidden rounded-md border border-[#E4E8EE] bg-white">
            <div className="bg-[#F2F4F7] px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">Detail Klaim (PV Pengganti)</div>
            <div className="grid grid-cols-2 gap-x-2 border-t border-[#F1F4F7] px-3 py-1.5 font-sans text-[11.5px] text-[#31414F]">
              <span>PO Reference (lama)</span>
              <span className="text-right font-mono">{claimKeySourceInvoiceId(i.sourceClaimId)}</span>
            </div>
            <div className="grid grid-cols-2 gap-x-2 border-t border-[#F1F4F7] px-3 py-1.5 font-sans text-[11.5px] text-[#31414F]">
              <span>PO Terbaru (PV pengganti ini)</span>
              <span className="text-right font-mono">{i.id}</span>
            </div>
            <div className="grid grid-cols-2 gap-x-2 border-t border-[#F1F4F7] px-3 py-1.5 font-sans text-[11.5px] text-[#31414F]">
              <span>Pembayaran sebelumnya (nilai PV lama)</span>
              <span className="text-right font-mono">{formatRupiah(claimCreditForRow)}</span>
            </div>
            <div className="grid grid-cols-2 gap-x-2 border-t border-[#F1F4F7] px-3 py-1.5 font-sans text-[11.5px] text-[#31414F]">
              <span>Nilai PV pengganti ini</span>
              <span className="text-right font-mono">{formatRupiah(i.totalBiaya)}</span>
            </div>
            <div className={"grid grid-cols-2 gap-x-2 border-t border-[#F1F4F7] px-3 py-1.5 font-sans text-[11.5px] font-semibold " + (claimSelisihForRow < 0 ? "bg-success-bg text-success-fg" : "bg-warning-bg text-warning-fg")}>
              <span>Selisih terhadap PV lama</span>
              <span className="text-right font-mono">
                {claimSelisihForRow >= 0 ? "+" : "−"}
                {formatRupiah(Math.abs(claimSelisihForRow))}
              </span>
            </div>
          </div>
        )}
        <div className="overflow-hidden rounded-md border border-[#E4E8EE] bg-white">
          <div className="bg-[#F2F4F7] px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">Detail Material — {i.id}</div>
          {/* BUG FIX 2026-09-07: kolom "Harga/roll" dulu salah label -- field-nya (ColorEntry.
              hargaPerRoll) ITU HARGA PER KG (lihat label input aslinya "Harga / kg" di
              paying-voucher-wizard.tsx), dan Subtotal SUDAH DIHITUNG benar (harga x TOTAL KG
              semua roll warna itu, bukan x jumlah roll) -- cuma labelnya menyesatkan seolah
              dikali jumlah roll. Sekarang jumlah roll & total berat (kg) ditampilkan sebagai
              2 kolom terpisah supaya kelihatan jelas subtotal = Total Berat x Harga/Kg. */}
          <div className="grid grid-cols-5 gap-x-2 border-t border-[#F1F4F7] bg-[#FAFBFC] px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">
            <span>Warna</span>
            <span className="text-right">Roll</span>
            <span className="text-right">Total Berat (kg)</span>
            <span className="text-right">Harga/Kg</span>
            <span className="text-right">Subtotal</span>
          </div>
          {/* Revisi 2026-10-07 (owner: "gabung saja, tidak usah terbagi panjang dan pendek ... jangan
              sampai ada miss kg, harga, subtotal"): PENDEK + PANJANG digabung per warna (roll, kg, subtotal
              = penjumlahan persis; kalau harga/kg satu warna berbeda, barisnya tetap terpisah -- lihat
              mergeColorEntriesByWarna). Nilai PV total di bawah tidak terpengaruh (dihitung dari entri asli). */}
          {mergeColorEntriesByWarna(i.colorEntries).map((c, idx) => (
            <div key={idx} className="grid grid-cols-5 items-center gap-x-2 border-t border-[#F1F4F7] px-3 py-1.5 font-sans text-[11.5px] text-[#31414F]">
              <span className="font-medium">{c.warna}</span>
              <span className="text-right font-mono">{c.rollCount}</span>
              <span className="text-right font-mono">{formatDecimal(c.totalKg)}</span>
              <span className="text-right font-mono">{formatRupiah(c.hargaPerKg)}</span>
              <span className="text-right font-mono">{formatRupiah(c.subtotal)}</span>
            </div>
          ))}
          {i.addBuys.length > 0 && (
            <>
              <div className="grid grid-cols-5 gap-x-2 border-t border-[#F1F4F7] bg-[#FAFBFC] px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">
                <span>Add buy</span>
                <span />
                <span className="text-right">Berat (kg)</span>
                <span className="text-right">Harga/Kg</span>
                <span className="text-right">Subtotal</span>
              </div>
              {i.addBuys.map((b) => (
                <div key={b.id} className="grid grid-cols-5 items-center gap-x-2 border-t border-[#F1F4F7] px-3 py-1.5 font-sans text-[11.5px] text-[#31414F]">
                  <span className="font-medium">
                    {b.item} · {b.warna}
                  </span>
                  <span />
                  <span className="text-right font-mono">{formatDecimal(b.beratKg)}</span>
                  <span className="text-right font-mono">{b.hargaPerKg != null ? formatRupiah(b.hargaPerKg) : "—"}</span>
                  <span className="text-right font-mono">{formatRupiah(b.totalHarga)}</span>
                </div>
              ))}
            </>
          )}
          <div className="grid grid-cols-5 gap-x-2 border-t-2 border-accent-blue bg-info-bg px-3 py-1.5 font-sans text-[11.5px] font-semibold text-info-fg">
            <span>Material + add buy</span>
            <span />
            <span />
            <span />
            <span className="text-right font-mono">{formatRupiah(materialSubtotal + addBuyTotal)}</span>
          </div>
          {i.diskon > 0 && (
            <div className="grid grid-cols-5 gap-x-2 border-t border-[#F1F4F7] px-3 py-1.5 font-sans text-[11.5px] text-danger-fg">
              <span>Diskon</span>
              <span />
              <span />
              <span />
              <span className="text-right font-mono">-{formatRupiah(i.diskon)}</span>
            </div>
          )}
          <div className="grid grid-cols-5 gap-x-2 border-t-2 border-accent-blue bg-info-bg px-3 py-1.5 font-sans text-[12px] font-bold text-info-fg">
            <span>Nilai PV ini</span>
            <span />
            <span />
            <span />
            <span className="text-right font-mono">{formatRupiah(i.totalBiaya)}</span>
          </div>
          {/* Revisi 2026-09-07: "Total yang harus dibayar" dulu SELALU sama dengan nilai PV
              mentah (i.totalBiaya) -- salah untuk PV pengganti klaim yang kreditnya sudah
              diterapkan (auto atau manual), karena tagihan RIIL yang perlu dibayar sudah
              dikurangi kredit itu (lihat outstandingAmountForInvoice). Baris "Nilai PV ini" di
              atas tetap tampilkan nilai ASLI (untuk histori/HPP), baris ini baru tunjukkan
              sisa tagihan RIIL yang dipakai kotak "Bayar" -- cuma beda kalau ada kredit yang
              sudah diterapkan, kalau tidak ada dua baris ini akan sama persis. */}
          {creditAlreadyAppliedForRow > 0.5 && (
            <div className="grid grid-cols-5 gap-x-2 border-t border-[#F1F4F7] px-3 py-1.5 font-sans text-[11.5px] text-success-fg">
              <span>{downpaymentForInvoice(i.id, vendorDeposits) > 0 ? "Downpayment / kredit yang sudah dipotong" : "Dipotong dari saldo deposit"}</span>
              <span>
                {downpaymentForInvoice(i.id, vendorDeposits) > 0 && (
                  <button type="button" className="text-info-fg underline" onClick={() => void viewAttachments("INVOICE_DP_PROOF", i.id, "Bukti DP belum dilampirkan.")}>
                    Lihat bukti DP
                  </button>
                )}
              </span>
              <span />
              <span />
              <span className="text-right font-mono">−{formatRupiah(creditAlreadyAppliedForRow)}</span>
            </div>
          )}
          <div className="grid grid-cols-5 gap-x-2 border-t-2 border-accent-blue bg-info-bg px-3 py-1.5 font-sans text-[12px] font-bold text-info-fg">
            <span>Total yang harus dibayar (invoice ini)</span>
            <span />
            <span />
            <span />
            <span className="text-right font-mono">{formatRupiah(outstandingForRow)}</span>
          </div>
        </div>
        <div className="overflow-hidden rounded-md border border-[#E4E8EE] bg-white">
          <div className="bg-[#F2F4F7] px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">
            Detail Maklon (PO Produksi terkait)
          </div>
          {relatedMaklon ? (
            <div className="grid grid-cols-3 items-center gap-x-2 border-t border-[#F1F4F7] px-3 py-1.5 font-sans text-[11.5px] text-[#31414F]">
              <span className="font-mono font-medium">{relatedMaklon.id}</span>
              <span>{VENDOR_PRODUKSI[relatedMaklon.vendorProduksi]?.name ?? relatedMaklon.vendorProduksi}</span>
              <span className="text-right font-mono">Biaya maklon: {formatRupiah(relatedMaklon.amount)}</span>
            </div>
          ) : (
            <div className="border-t border-[#F1F4F7] px-3 py-2 font-sans text-[11.5px] text-text-muted">Belum ada PO Produksi terkait untuk MRP/vendor ini.</div>
          )}
        </div>
      </div>
    );
  }

  return (
    <>
      {/* Item 5 (feedback batch 2026-09-10, owner: "Hilangkan saja yang teks guide itu"): banner
         panduan panjang dihapus -- alur Bayar/Bukti Pembayaran sudah cukup jelas dari label kolom
         & tombol aksi sendiri. */}

      {/* Kartu angka (pola PPIC): mengikuti filter tabel yang sedang tampil. */}
      <div className="grid grid-cols-4 gap-3 max-lg:grid-cols-2">
        <KpiCard label="Siap dibayar" value={shownReady.length} sub={`${effectiveMrpId || "semua MRP"} · ${formatRupiah(rupiahSum(shownReady))}`} accent="orange" />
        <KpiCard label="Dipilih untuk bayar" value={selected.size} sub={formatRupiah(rupiahSum(selectedList))} accent="blue" />
        <KpiCard label="Sudah dibayar" value={shownHistory.length} sub={formatRupiah(rupiahSum(shownHistory))} accent="teal" />
        <KpiCard label="MRP menunggu bayar" value={readyMrpIds.length} sub={`${readyInvoices.length} invoice di semua MRP`} accent="purple" />
      </div>

      <div className="flex items-center gap-3 rounded-lg border border-border-subtle bg-surface-card px-4 py-3.5">
        <div>
          <div className="font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">No MRP (siap dibayar)</div>
          <select
            value={effectiveMrpId}
            onChange={(e) => {
              setSelectedMrpId(e.target.value);
              setSelected(new Set());
            }}
            className="mt-1 rounded-md border border-[#DDE4EB] px-[11px] py-[9px] font-sans text-[12.5px] font-medium text-text-primary"
          >
            <option value="">— pilih MRP —</option>
            {readyMrpIds.map((id) => (
              <option key={id} value={id}>
                {id} · {readyInvoices.filter((i) => i.mrpId === id).length} invoice siap bayar
                {readyInvoices.some((i) => i.mrpId === id && i.status !== "INVOICED") ? " · " + readyInvoices.filter((i) => i.mrpId === id && i.status !== "INVOICED").length + " sudah diantar" : ""}
              </option>
            ))}
          </select>
        </div>
      </div>

      {!effectiveMrpId && (
        <div className="rounded-lg border border-border-subtle bg-surface-card px-5 py-8 text-center font-sans text-xs text-text-muted">
          Tidak ada invoice yang siap dibayar saat ini.
        </div>
      )}

      {effectiveMrpId && (
        <DataTable
          title={`Invoice siap dibayar — ${effectiveMrpId}`}
          nowrap
          columns={readyColumns}
          rows={scopedReadyInvoices}
          keyOf={(i) => i.id}
          firstColumnLabel=""
          // Revisi 2026-09-20 (owner): klik checkbox HANYA memilih invoice (untuk bayar banyak sekaligus),
          // tidak ikut membuka detail baris -- stopPropagation supaya klik ke <tr> (expand) tidak terpicu.
          firstColumnRender={(i) => (
            <span onClick={(e) => e.stopPropagation()}>
              <Checkbox checked={selected.has(i.id)} onChange={() => toggle(i.id)} disabled={poNotApproved(i)} title={poNotApproved(i) ? "PO Material belum disetujui penuh -- belum bisa dibayar" : undefined} />
            </span>
          )}
          filterDefs={[
            { label: "No PO", options: Array.from(new Set(scopedReadyInvoices.map((i) => poDisplayNo(i.poId, i.entity)))), test: (i, v) => poDisplayNo(i.poId, i.entity) === v },
            { label: "Supplier", options: Array.from(new Set(scopedReadyInvoices.map((i) => i.supplier))), test: (i, v) => i.supplier === v },
            { label: "Vendor Produksi", options: Array.from(new Set(scopedReadyInvoices.map(vendorProduksiName))), test: (i, v) => vendorProduksiName(i) === v },
            { label: "Entitas", options: Array.from(new Set(scopedReadyInvoices.map((i) => i.entity))), test: (i, v) => i.entity === v },
            { label: "Kode Cabang", options: Array.from(new Set(scopedReadyInvoices.map(cabangFilterLabel))), test: (i, v) => cabangFilterLabel(i) === v },
            { label: "Pengiriman", options: ["Sudah diantar", "Belum diantar"], test: (i, v) => (v === "Sudah diantar" ? i.status !== "INVOICED" : i.status === "INVOICED") },
            { label: "Transaksi", options: ["Sudah dibuat", "Belum dibuat"], test: (i, v) => (v === "Sudah dibuat" ? !!i.txnCreatedAt : !i.txnCreatedAt) },
          ]}
          emptyText="Tidak ada invoice siap dibayar untuk MRP ini."
          onFilteredRows={(list) => setShownReadyIds(new Set(list.map((i) => i.id)))}
          collapseSignal={collapseSignal}
          renderExpanded={renderInvoiceDetail}
        />
      )}

      {selected.size > 0 && (
        <div className="rounded-lg border border-border-subtle bg-surface-card p-4">
          <div className="flex items-center justify-between">
            <span className="font-sans text-[13px] font-semibold text-text-primary">{selected.size} dipilih</span>
            {!sysadminView && selectableToPay.length > 0 && (
              <span className="flex items-center gap-2">
                {selectableToPay.some((i) => !i.txnCreatedAt) && (
                  <button
                    onClick={() => void setInvoicesTxnCreated(selectableToPay.filter((i) => !i.txnCreatedAt).map((i) => i.id), true).catch(() => {})}
                    className="rounded-md border border-[#B7DFC5] bg-white px-2.5 py-[6px] font-sans text-[11.5px] font-semibold text-success-fg"
                  >
                    ✓ Tandai transaksi dibuat ({selectableToPay.filter((i) => !i.txnCreatedAt).length})
                  </button>
                )}
                {selectableToPay.some((i) => !!i.txnCreatedAt) && (
                  <button
                    onClick={() => void setInvoicesTxnCreated(selectableToPay.filter((i) => !!i.txnCreatedAt).map((i) => i.id), false).catch(() => {})}
                    className="rounded-md border border-[#CBD5DF] bg-white px-2.5 py-[6px] font-sans text-[11.5px] font-semibold text-text-muted"
                  >
                    Batal tandai ({selectableToPay.filter((i) => !!i.txnCreatedAt).length})
                  </button>
                )}
              </span>
            )}
            {selectableToUnpay.length > 0 && (
              <button
                onClick={() => {
                  setInvoicesPaid(selectableToUnpay.map((i) => i.id), false);
                  setSelected(new Set());
                }}
                className="rounded-md border border-[#EFC9C4] bg-white px-2.5 py-[6px] font-sans text-[11.5px] font-semibold text-danger-fg"
              >
                Batalkan Bayar ({selectableToUnpay.length})
              </button>
            )}
          </div>

          {selectableToPay.length > 0 && (
            <>
              {/* Revisi 2026-09-06 (v2): dulu flex-wrap items-end -- box bukti pembayaran & box
                 saldo deposit jadi tidak presisi (lebar & tinggi beda-beda tergantung isi), dan
                 tombol Bayar ikut kena bottom-align jadi kelihatan aneh. Sekarang grid 2 kolom
                 SAMA LEBAR (h-full menyamakan tinggi keduanya ke baris tertinggi), tombol Bayar
                 dipindah ke barisnya sendiri di bawah supaya tidak perlu ikut menyesuaikan tinggi
                 box sama sekali. */}
              {/* Revisi 2026-09-20 (owner): container putih (bukan biru), judul hitam; kotak Bukti Pembayaran
                 memakai LEBAR PENUH selama tidak ada kotak Saldo Deposit (dulu selalu 50% dengan kolom
                 kosong di kanan) -- baru dibagi 2 kolom kalau saldo deposit memang tampil. Tombol Bayar
                 selebar container supaya presisi dengan kotak di atasnya. */}
              <div className={"mt-3 grid gap-3 " + (depositSupplier && depositBalance > 0 ? "lg:grid-cols-2" : "")}>
                <div className="flex h-full flex-col gap-1.5 rounded-md border border-dashed border-[#CBD5DF] bg-[#FAFBFC] px-4 py-3.5">
                  <label className="font-sans text-[11px] font-semibold uppercase tracking-wider text-text-primary">
                    Bukti Pembayaran (PDF / JPG / PNG){" "}
                    {paidByDeposit ? <span className="font-normal normal-case text-text-muted">(tidak wajib, lunas dari deposit)</span> : <span className="text-danger-fg">*wajib</span>}
                  </label>
                  <MultiFileInput files={proofFiles} onChange={setProofFiles} readFile={readProofFile} accept="application/pdf,image/jpeg,image/png" />
                  <div className="mt-2 border-t border-dashed border-[#CBD5DF] pt-2">
                    <label className="font-sans text-[10.5px] font-semibold uppercase tracking-wider text-text-primary">
                      Nota / dokumen pendukung <span className="font-normal normal-case text-text-muted">(opsional, mis. nota sementara)</span>
                    </label>
                    <input
                      type="file"
                      accept="application/pdf,image/jpeg,image/png"
                      onChange={(e) => handleSupportFileChange(e.target.files?.[0] ?? null)}
                      className="mt-1 w-full text-[11.5px] file:mr-2 file:rounded-md file:border-0 file:bg-[#EEF1F4] file:px-3 file:py-1.5 file:font-sans file:text-[11.5px] file:font-semibold file:text-text-primary"
                    />
                    {supportFileName && !supportError && <span className="font-sans text-[11px] font-medium text-success-fg">✓ {supportFileName} terlampir.</span>}
                    {supportError && <span className="font-sans text-[11px] font-medium text-danger-fg">{supportError}</span>}
                  </div>
                </div>

                {/* Saldo deposit vendor (dari klaim yang diselesaikan lewat "retur + pesan ulang")
                   -- SELALU kosong di awal & dipilih manual (bukan auto mengurangi tagihan),
                   dengan rincian asal saldo yang bisa dibuka supaya tidak jadi angka blackbox.
                   Kotak ini cuma muncul kalau seluruh invoice terpilih dari SATU supplier yang
                   sama & supplier itu punya saldo > 0 -- kalau tidak, kolom kedua kosong (bukan
                   dipaksa 1 kolom penuh) supaya grid tetap presisi & tidak "loncat" lebar. */}
                {depositSupplier && depositBalance > 0 ? (
                  <div className="flex h-full flex-col gap-1.5 rounded-md border border-dashed border-[#B7DFC5] bg-[#FAFBFC] px-4 py-3.5">
                    <div className="flex items-center gap-1.5">
                      <label className="font-sans text-[10.5px] font-semibold uppercase tracking-wider text-success-fg">Saldo Deposit {depositSupplier}</label>
                      <button type="button" onClick={() => setShowDepositDetail((v) => !v)} className="font-sans text-[10px] font-semibold text-action-primary underline">
                        {showDepositDetail ? "Sembunyikan" : "Lihat rincian"}
                      </button>
                    </div>
                    <div className="font-sans text-[11px] text-text-muted">
                      Tersedia: <span className="font-mono font-semibold text-success-fg">{formatRupiah(depositBalance)}</span>
                    </div>
                    {showDepositDetail && (
                      <div className="max-h-24 overflow-y-auto rounded border border-[#E4E8EE] bg-[#FAFBFC] px-2 py-1.5">
                        {depositEntries.length === 0 ? (
                          <div className="font-sans text-[10.5px] text-text-muted">Belum ada riwayat.</div>
                        ) : (
                          depositEntries.map((e) => (
                            <div key={e.id} className="flex items-center justify-between gap-2 border-b border-[#F1F4F7] py-1 font-sans text-[10.5px] text-[#31414F] last:border-b-0">
                              <span>
                                {formatDate(e.createdAt)} — {e.kind === "CREDIT" ? `kredit dari klaim ${e.sourceClaimId ?? "—"}` : e.sourceInvoiceId ? `dipakai bayar ${e.sourceInvoiceId}` : (e.note ?? "dipakai di luar ERP")}
                              </span>
                              <span className={"flex-none font-mono font-medium " + (e.kind === "CREDIT" ? "text-success-fg" : "text-danger-fg")}>
                                {e.kind === "CREDIT" ? "+" : "−"}
                                {formatRupiah(e.amount)}
                              </span>
                            </div>
                          ))
                        )}
                      </div>
                    )}
                    {/* Kalau invoice terpilih PERSIS PV pengganti klaim, tunjukkan selisihnya
                       langsung -- Finance tidak perlu hitung manual dari 2 angka terpisah.
                       Revisi 2026-09-07: PV pengganti BARU (dibuat setelah revisi ini) sudah
                       auto-terapkan kreditnya sendiri saat dibuat (lihat
                       createClaimReplacementInvoiceAction) -- box di sini jadi MURNI informasi,
                       tombol "Isi otomatis" cuma muncul untuk PV pengganti LAMA (dari sebelum
                       revisi ini) yang kreditnya belum sempat diterapkan otomatis. */}
                    {singleClaimInvoice && (
                      <div className="rounded border border-[#E4E8EE] bg-[#FAFBFC] px-2 py-1.5 font-sans text-[10.5px] text-text-muted">
                        Invoice ini PV pengganti klaim — nilai lama {formatRupiah(claimCredit)}, nilai baru {formatRupiah(singleClaimInvoice.totalBiaya)},{" "}
                        <span className={claimSelisih < 0 ? "font-semibold text-success-fg" : "font-semibold text-warning-fg"}>
                          selisih {claimSelisih >= 0 ? "+" : "−"}
                          {formatRupiah(Math.abs(claimSelisih))}
                        </span>
                        .{" "}
                        {claimCreditAlreadyApplied > 0.5 ? (
                          <span>
                            Deposit {formatRupiah(claimCreditAlreadyApplied)} <span className="font-semibold text-success-fg">sudah dipotong</span> dari invoice ini — sisa
                            yang perlu dibayar cuma <span className="font-semibold text-info-fg">{formatRupiah(claimOutstanding)}</span>.
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setDepositAmount(Math.max(0, Math.min(claimCredit, singleClaimInvoice.totalBiaya, depositCap)))}
                            className="font-semibold text-action-primary underline"
                            title="Isi sebanyak kredit yang bisa dipakai untuk invoice ini -- kalau kredit lebih besar dari tagihan ini, sisanya tetap tersimpan sebagai saldo deposit untuk invoice lain nanti."
                          >
                            Isi otomatis
                          </button>
                        )}
                      </div>
                    )}
                    <div className="mt-auto flex flex-col gap-1">
                      <label className="font-sans text-[10.5px] font-medium text-text-muted">Pakai untuk pembayaran ini (isi manual, opsional)</label>
                      <NumberInput value={depositAmount} onChange={(v) => setDepositAmount(Math.max(0, Math.min(v, depositCap)))} currency placeholder="Rp 0" className="input w-full text-[11px]" />
                      <div className="font-sans text-[10px] text-text-muted">Maks {formatRupiah(depositCap)} untuk {selectableToPay.length} invoice terpilih ini.</div>
                    </div>
                  </div>
                ) : (
                  paySuppliers.size > 1 && (
                    <div className="font-sans text-[11px] text-text-muted">Catatan: pilih invoice dari 1 supplier yang sama kalau ingin memakai saldo deposit.</div>
                  )
                )}
              </div>

              <div className="mt-3 flex flex-col gap-2">
                <div className="flex flex-col gap-1 rounded-md border border-[#E4E8EE] bg-[#FAFBFC] px-4 py-3">
                  <label className="font-sans text-[10.5px] font-semibold uppercase tracking-wider text-text-primary">
                    Nominal ditransfer <span className="font-normal normal-case text-text-muted">(opsional -- isi kalau berbeda dari tagihan, sesuai bukti transfer)</span>
                  </label>
                  <NumberInput value={transferAmount} onChange={(v) => setTransferAmount(Math.max(0, v))} currency placeholder={formatRupiah(dueNet)} className="input w-full text-[11px]" />
                  {underpay && <span className="font-sans text-[11px] font-medium text-danger-fg">Kurang dari tagihan ({formatRupiah(dueNet)}). Pembayaran sebagian belum didukung.</span>}
                  {overpay > 0 && !overpayBlocked && (
                    <span className="font-sans text-[11px] font-medium text-success-fg">
                      Lebih bayar {formatRupiah(overpay)} → otomatis masuk Saldo Deposit {depositSupplier ?? [...paySuppliers][0]}.
                    </span>
                  )}
                  {overpayBlocked && <span className="font-sans text-[11px] font-medium text-danger-fg">Kelebihan bayar hanya bisa dicatat untuk invoice dari satu supplier yang sama.</span>}
                </div>
                <div className="flex items-baseline justify-between gap-3 font-sans text-[12px] text-text-muted">
                  <span>
                    Total tagihan <span className="font-mono font-semibold text-text-primary">{formatRupiah(totalTagihan)}</span>
                  </span>
                  {depositAmount > 0 && (
                    <span>
                      − saldo {formatRupiah(depositAmount)} = <span className="font-semibold text-text-primary">net {formatRupiah(Math.max(0, totalTagihan - depositAmount))}</span>
                    </span>
                  )}
                </div>
                {noFakturToPay.length > 0 && (
                  <div className="mb-2 rounded-md border border-warning bg-warning-bg px-3 py-2 font-sans text-xs text-warning-fg">
                    Pilih faktur pajak dulu di kolom Faktur pajak untuk: {noFakturToPay.map((i) => i.noInvoiceVendor || i.id).join(", ")}.
                  </div>
                )}
                {noEntityToPay.length > 0 && (
                  <div className="mb-2 rounded-md border border-warning bg-warning-bg px-3 py-2 font-sans text-xs text-warning-fg">
                    Pilih entitas dulu di kolom Entitas untuk: {noEntityToPay.map((i) => i.noInvoiceVendor || i.id).join(", ")}. PO-nya disetujui tanpa lewat Finance (Level 1–2).
                  </div>
                )}
                <button
                  onClick={handlePay}
                  disabled={!canPay}
                  title={noEntityToPay.length > 0 ? "Pilih entitas dulu" : noFakturToPay.length > 0 ? "Pilih faktur pajak dulu" : proofFiles.length === 0 && !paidByDeposit ? "Upload bukti pembayaran (PDF/JPG/PNG) dulu" : undefined}
                  className="w-full rounded-md bg-success px-4 py-3 font-sans text-[13px] font-semibold text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Bayar ({selectableToPay.length} invoice)
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* Revisi 2026-09-17 (owner: "jika sudah dipayment maka turun ke tabel di bawah, mencakup
         konsep grouping MRP"): begitu invoice keluar dari status INVOICED (dibayar), otomatis
         hilang dari daftar "siap dibayar" di atas & muncul di sini -- tabel pohon MRP -> Supplier,
         MENCAKUP SEMUA MRP (bukan cuma yang lagi dipilih di dropdown atas), murni status/histori. */}
      {historyRows.length === 0 ? (
        <div className="rounded-lg border border-border-subtle bg-surface-card px-5 py-8 text-center font-sans text-xs text-text-muted">Belum ada invoice yang sudah dibayar.</div>
      ) : (
        <DataTable
          title="Riwayat Pembayaran"
          headerActions={
            <button
              onClick={() => setUnduhBuktiOpen(true)}
              className="rounded-md border border-[#CBD5DF] bg-white px-3 py-[6px] font-sans text-[11.5px] font-semibold text-action-primary hover:bg-[#F3F8FE]"
            >
              Unduh Bukti Bayar
            </button>
          }
          // Dikelompokkan per No MRP, jadi kolom No MRP disembunyikan bawaan (masih bisa dimunculkan lewat "Kolom").
          columns={columns.map((c) => (c.key === "noMrp" ? { ...c, default: false } : c))}
          rows={historyRows}
          keyOf={(i) => i.id}
          firstColumnLabel="No Invoice (MRP)"
          // Checkbox HANYA untuk status PAID (masih bisa "Batalkan Bayar"); status lain sudah tidak ada aksi.
          firstColumnRender={(i) => (
            <span className="inline-flex items-center gap-2">
              <span className="inline-flex w-4 flex-none" onClick={(e) => e.stopPropagation()}>
                {i.status === "PAID" && <Checkbox checked={selected.has(i.id)} onChange={() => toggle(i.id)} />}
              </span>
              <span className="font-mono font-medium">{i.noInvoiceVendor || i.id}</span>
            </span>
          )}
          firstColumnSortValue={(i) => i.noInvoiceVendor || i.id}
          defaultGroupBy={["No MRP", "Supplier"]}
          filterDefs={[
            { label: "No MRP", options: Array.from(new Set(historyRows.map((i) => i.mrpId))).sort((a, b) => b.localeCompare(a, "id-ID")), test: (i, v) => i.mrpId === v },
            { label: "Supplier", options: Array.from(new Set(historyRows.map((i) => i.supplier))).sort(), test: (i, v) => i.supplier === v },
            { label: "No PO", options: Array.from(new Set(historyRows.map((i) => poDisplayNo(i.poId, i.entity)))), test: (i, v) => poDisplayNo(i.poId, i.entity) === v },
            { label: "Vendor Produksi", options: Array.from(new Set(historyRows.map(vendorProduksiName))), test: (i, v) => vendorProduksiName(i) === v },
            { label: "Entitas", options: Array.from(new Set(historyRows.map((i) => i.entity))), test: (i, v) => i.entity === v },
            { label: "Status", options: Array.from(new Set(historyRows.map((i) => pvStatusMaterial(i)))), test: (i, v) => pvStatusMaterial(i) === v },
          ]}
          emptyText="Belum ada invoice yang sudah dibayar."
          collapseSignal={collapseSignal}
          renderExpanded={renderInvoiceDetail}
          onFilteredRows={(list) => setShownHistoryIds(new Set(list.map((i) => i.id)))}
        />
      )}
      {unduhBuktiOpen && (
        <UnduhBuktiModal
          targets={historyRows
            .filter((i) => i.buktiBayarAt)
            .map((i) => ({ id: i.id, mrpId: i.mrpId, supplier: i.supplier, vendor: vendorProduksiName(i), noInvoice: i.noInvoiceVendor || i.id }))}
          onClose={() => setUnduhBuktiOpen(false)}
        />
      )}
    </>
  );
}
