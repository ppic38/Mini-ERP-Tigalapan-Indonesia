"use client";

import { useState } from "react";
import { DataTable, aggDistinct, aggSum, type ColumnDef, type FilterDef } from "@/components/mrp/data-table";
import { SidePanel } from "@/components/ui/side-panel";
import { Tabs } from "@/components/ui/tabs";
import { KeepAliveTab } from "@/components/ui/keep-alive-tab";
import { KpiCard } from "@/components/ui/kpi-card";
import { ClosePoReasonModal } from "@/components/mrp/close-po-reason-modal";
import { PilihPoBuatPvModal } from "@/components/procurement/pilih-po-buat-pv-modal";
import { PaidAdditionSection } from "@/components/procurement/paid-addition-section";
import { PayingVoucherWizard } from "@/components/mrp/paying-voucher-wizard";
import { SetDeliveryInvoiceModal } from "@/components/procurement/set-delivery-invoice-modal";
import { Button } from "@/components/ui/button";
import { alertDialog, confirmDialog } from "@/components/ui/confirm-dialog";
import { StatusPill, type PillTone } from "@/components/ui/status-pill";
import { downpaymentForInvoice, formatDate, formatDateTime, formatRupiah, invoiceAwaitingPayment, materialSupplierNamesForWarna, outstandingAmountForInvoice, poDisplayNo } from "@/lib/mrp/derive";
import { pvStatusMaterial, type PvStatus } from "@/lib/mrp/flowStatus";
import { useMrpStore } from "@/lib/mrp/store";
import { VENDOR_PRODUKSI } from "@/lib/mrp/seed";
import type { MaterialPO, MaterialPoClosure, RawMaterialInvoice } from "@/lib/mrp/types";
// Item 2.8: getInvoicePaymentProofAction dipanggil langsung (bukan lewat store), sama pola dengan
// "Lampiran Invoice" di atas -- Procurement cuma BACA bukti ini untuk diserahkan ke vendor
// material, tidak ada kontrol upload di sisi Procurement.
import { viewAttachments } from "@/lib/mrp/attachments";
// Revisi 2026-09-06: preview+download konsisten di semua modul -- lihat komentar di file ini.
// Revisi 2026-09-08 (bug fix popup blocked): openPreviewWindow/fillPreviewWindow -- lihat
// catatan panjang di lib/mrp/clientFiles.ts.
import { viewInvoiceBuktiPv } from "@/lib/mrp/viewInvoicePv";
import { SysadminActionsBar } from "@/components/sysadmin/correction-dialog";
import { exportPvRiwayatExcel, pvItemLines, type PvRiwayatExportRow } from "@/lib/mrp/exportPvRiwayatExcel";
import { materialInvoiceVoidCorrections } from "@/components/sysadmin/procurement-corrections";

// Owner 2026-12-01: di panel ini "Receiving Material" ditampilkan sebagai "Good Receive" dan tiap status punya warna sendiri
// (Not Paid ungu, Belum Set Delivery merah, Delivery Material kuning, Good Receive hijau). Owner 2026-12-14: "Paid" (sudah dibayar, belum Set Delivery)
// ditampilkan sebagai "Belum Set Delivery". Hanya tampilan di panel ini; nama status standar (`pvStatusMaterial`, `pvTone` di flowStatus.ts) dan halaman lain tidak berubah.
const GOOD_RECEIVE = "Good Receive";
const BELUM_DELIVERY = "Belum Set Delivery";
const pvLabel = (s: PvStatus): string => (s === "Receiving Material" ? GOOD_RECEIVE : s === "Paid" ? BELUM_DELIVERY : s);
function pvChipTone(label: string): PillTone {
  if (label === "Not Paid") return "rework";
  if (label === BELUM_DELIVERY) return "danger";
  if (label === "Delivery Material") return "warning";
  if (label === GOOD_RECEIVE) return "success";
  return "neutral";
}

// Tabel Riwayat PV mengikuti gaya tabel Purchase Order (owner 2026-12-09): label status selebar sama, bergaris tipis, satu status per baris
// (jumlah ditulis kalau satu kelompok berisi lebih dari satu status), judul dan isi kolom rata tengah. Warna per status tidak berubah.
const PV_STATUS_URUTAN = ["Not Paid", BELUM_DELIVERY, "Delivery Material", GOOD_RECEIVE];
function pvPill(label: string, text: string = label) {
  return (
    <StatusPill key={label} tone={pvChipTone(label)} className="w-[160px] justify-center whitespace-nowrap border border-current/40">
      {text}
    </StatusPill>
  );
}
function pvStatusTally<T>(labelOf: (row: T) => string) {
  return function PvStatusTally(rows: T[]) {
    const counts = new Map<string, number>();
    for (const r of rows) counts.set(labelOf(r), (counts.get(labelOf(r)) ?? 0) + 1);
    const entries = Array.from(counts).sort((a, b) => PV_STATUS_URUTAN.indexOf(a[0]) - PV_STATUS_URUTAN.indexOf(b[0]));
    return <span className="inline-flex flex-col items-center gap-1 align-middle">{entries.map(([label, n]) => pvPill(label, entries.length > 1 ? `${n} ${label}` : label))}</span>;
  };
}

/** Ringkasan lampiran di baris kelompok (owner 2026-12-09): berapa invoice di kelompok itu yang sudah punya lampiran / bukti bayar. */
function adaTally<T>(has: (row: T) => boolean) {
  return function AdaTally(rows: T[]) {
    const n = rows.filter(has).length;
    const text = n === 0 ? "Belum ada" : n === rows.length ? "Semua ada" : `${n} dari ${rows.length} ada`;
    return <span className={"font-sans text-[11px] " + (n === 0 ? "text-text-muted" : "")} title={`${n} dari ${rows.length} invoice`}>{text}</span>;
  };
}

/** "N Supplier" / "N Vendor": jumlah nilai berbeda di satu kelompok (nilai kosong tidak dihitung). */
const countWord = (names: string[], noun: string) => `${new Set(names.filter(Boolean)).size} ${noun}`;

function viewPaymentProof(invoiceId: string) {
  return viewAttachments("INVOICE_PAYMENT_PROOF", invoiceId, "Bukti pembayaran belum dilampirkan.");
}

/** Panel "Invoice Material" — konten diekstrak dari halaman lama Paying Voucher (Invoice)
 *  (yang sekarang jadi satu sub-tab, berdampingan dengan panel monitoring Invoice Maklon).
 *
 *  Revisi 2026-09-17 (owner: "dibuat tampilannya seperti yang ada di Purchase Order" + "pisahkan
 *  antara PV yang sudah dibuat dan yang belum dibuat, saat ini kayaknya masih gabung"): tabel
 *  pohon (No MRP -> Supplier -> Vendor Produksi/PO) yang dulu digabung 1 kontainer per
 *  supplier->vendor (item revisi 2026-09-17 sebelumnya) sekarang dipecah 2 SUB-TAB terpisah, PERSIS
 *  pola PO Material/PO Produksi di app/procurement/po-approval/page.tsx: "Belum Invoice" (PO
 *  material yang masih perlu di-PV-kan, leaf row = 1 PO, aksi Buat PV/Close) dan "Riwayat PV"
 *  (PV yang sudah pernah diajukan, leaf row = 1 invoice, expand = rincian warna/lengan + lampiran).
 *  Keduanya dikelompokkan No MRP -> Supplier -> baris leaf, kolom Jumlah/Nilai/Status/Aksi -- sama
 *  gaya visual (border, StatusPill, chevron ▸/▾) dengan tabel PO Material supaya kedua halaman
 *  terasa satu keluarga desain. */
export function PayingVoucherMaterialPanel() {
  const materialPOs = useMrpStore((s) => s.materialPOs);
  const materialPoClosures = useMrpStore((s) => s.materialPoClosures);
  const reopenMaterialPoClosure = useMrpStore((s) => s.reopenMaterialPoClosure);
  const [reopeningId, setReopeningId] = useState<string | null>(null);
  const syncClosureAduan = useMrpStore((s) => s.syncClosureAduan);
  const [syncing, setSyncing] = useState(false);
  const [syncScope, setSyncScope] = useState("");
  const invoices = useMrpStore((s) => s.invoices);
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const bookInvoice = useMrpStore((s) => s.bookInvoice);
  const closePoWithReason = useMrpStore((s) => s.closePoWithReason);
  const reassignMaterialToSupplier = useMrpStore((s) => s.reassignMaterialToSupplier);
  const hargaKain = useMrpStore((s) => s.hargaKain);
  const vendorDeposits = useMrpStore((s) => s.vendorDeposits);

  // Sub halaman (owner 2026-12-16): riwayat PO Material ditutup dipisah dari pekerjaan Paying Voucher.
  const [subTab, setSubTab] = useState<"pv" | "ditutup">("pv");
  const [selectedPoId, setSelectedPoId] = useState<string | null>(null);
  const [afterSubmitPoId, setAfterSubmitPoId] = useState<string | null>(null);
  const [closingPoId, setClosingPoId] = useState<string | null>(null);
  // Buat PV dari baris kelompok (No. MRP / Supplier): pilih PO dulu lewat popup (owner 2026-12-09); kelompok yang hanya berisi satu PO langsung dibuka.
  const [pickPos, setPickPos] = useState<{ title: string; poIds: string[] } | null>(null);
  // Set Delivery dari panel rincian invoice (owner 2026-12-01): invoice yang popup-nya sedang dibuka. Popup dan aksinya sama dengan di Material Tracking.
  const [deliverInvoice, setDeliverInvoice] = useState<RawMaterialInvoice | null>(null);
  // Upload banyak invoice (2026-10-18): antrean PDF untuk SATU PO. Invoice diproses satu per satu -- begitu PV tersimpan,
  // wizard dibuka lagi untuk PO yang sama dengan file berikutnya (sisa roll PO sudah diperbarui). `current` = file yang
  // sedang dikerjakan; `seq` memaksa wizard di-remount (key) supaya state-nya segar tiap invoice.
  const [queue, setQueue] = useState<{ poId: string; files: File[]; total: number; done: number; current: File | null; seq: number } | null>(null);
  // Antrean dibuang saat wizard dibatalkan atau "Buat PV" dibuka lagi (lihat onCancel & tombol Buat PV).
  function advanceQueue(poId: string): boolean {
    if (!queue || queue.poId !== poId || queue.files.length === 0) return false;
    const [next, ...rest] = queue.files;
    setQueue({ ...queue, files: rest, done: queue.done + 1, current: next, seq: queue.seq + 1 });
    return true;
  }

  // Pola PPIC (owner 2026-11-16): dua pohon tabel lama (No MRP -> Supplier -> PO / PV) diganti tabel bersama dengan kelompok
  // bawaan No. MRP > Supplier, rincian di panel samping, kartu mengikuti filter. Wizard Buat PV dibuka di panel samping.
  const [shownOpenIds, setShownOpenIds] = useState<Set<string> | null>(null);
  const [shownInvIds, setShownInvIds] = useState<Set<string> | null>(null);

  // PO dari tambahan warna sudah dibayar (migration 0099) punya wadah sendiri (PaidAdditionSection) dan tidak ikut tabel ini.
  const openPOs = materialPOs.filter((po) => po.status !== "CANCELLED" && !po.changeRequestId && (po.approved || po.earlyRelease) && po.invoicedRolls < po.rollCount);
  const vendorName = (id: string) => VENDOR_PRODUKSI[id]?.name ?? id;
  const supplierOf = (s: string) => s || "Belum ada supplier";
  const uniqSorted = (xs: string[]) => Array.from(new Set(xs.filter(Boolean))).sort((a, b) => a.localeCompare(b, "id-ID", { numeric: true }));
  // MRP terbaru dulu; di dalam satu MRP yang belum diantar di atas (owner 2026-12-14): Not Paid, Belum Set Delivery, Delivery Material, lalu Good Receive.
  const urutanStatus = (i: RawMaterialInvoice) => PV_STATUS_URUTAN.indexOf(pvLabel(pvStatusMaterial(i)));
  const sortedInvoices = [...invoices].sort((a, b) => b.mrpId.localeCompare(a.mrpId, "id-ID", { numeric: true }) || urutanStatus(a) - urutanStatus(b));

  function invoiceColorBreakdown(inv: RawMaterialInvoice) {
    return (
      <div className="overflow-hidden rounded-md border border-[#E4E8EE] bg-white">
        <div className="grid grid-cols-4 gap-x-2 bg-[#F2F4F7] px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">
          <span>Warna / Lengan</span>
          <span className="text-right">Roll</span>
          <span className="text-right">Harga/Kg</span>
          <span className="text-right">Subtotal</span>
        </div>
        {inv.colorEntries.map((c, i) => {
          const totalKg = c.rolls.reduce((s, w) => s + w, 0);
          return (
            <div key={i} className="grid grid-cols-4 gap-x-2 border-t border-[#F1F4F7] px-3 py-1.5 font-sans text-[11.5px] text-[#31414F]">
              <span className="font-medium">
                {c.warna} · {c.lengan}
              </span>
              <span className="text-right font-mono">{c.rolls.length}</span>
              <span className="text-right font-mono">{formatRupiah(c.hargaPerRoll)}</span>
              <span className="text-right font-mono">{formatRupiah(c.hargaPerRoll * totalKg)}</span>
            </div>
          );
        })}
        <div className="grid grid-cols-4 gap-x-2 border-t-2 border-accent-blue bg-info-bg px-3 py-1.5 font-sans text-[11.5px] font-semibold text-info-fg">
          <span>Total PV</span>
          <span />
          <span />
          <span className="text-right font-mono">{formatRupiah(inv.totalBiaya)}</span>
        </div>
      </div>
    );
  }

  /** Rincian warna PO yang belum di-PV-kan: total roll, yang sudah di-PV-kan, sisa, dan entitasnya (owner 2026-10-18). */
  function poColorBreakdown(p: MaterialPO) {
    const remaining = p.rollCount - p.invoicedRolls;
    return (
      <div className="overflow-hidden rounded-md border border-[#E4E8EE] bg-white">
        <table className="w-full border-collapse font-sans text-[11.5px] text-[#31414F]">
          <thead>
            <tr className="bg-[#F2F4F7] text-[10px] font-medium uppercase tracking-wider text-text-muted">
              <th className="px-3 py-1.5 text-left">Warna · lengan</th>
              <th className="px-3 py-1.5 text-right">Roll total</th>
              <th className="px-3 py-1.5 text-right">Sudah di-PV</th>
              <th className="px-3 py-1.5 text-right">Sisa</th>
              <th className="px-3 py-1.5 text-left">Entitas</th>
            </tr>
          </thead>
          <tbody>
            {p.colorBreakdown.map((c) => {
              const done = p.invoicedByColor[`${c.warna}|${c.lengan}`] ?? 0;
              const sisa = Math.max(0, c.rollCount - done);
              return (
                <tr key={c.warna + c.lengan} className="border-t border-[#F1F4F7]">
                  <td className="px-3 py-1.5 font-medium text-text-primary">
                    {c.warna} · {c.lengan}
                  </td>
                  <td className="px-3 py-1.5 text-right font-mono tabular-nums">{c.rollCount}</td>
                  <td className="px-3 py-1.5 text-right font-mono tabular-nums text-text-muted">{done}</td>
                  <td className={"px-3 py-1.5 text-right font-mono tabular-nums " + (sisa === 0 ? "text-success-fg" : "font-semibold text-text-primary")}>{sisa}</td>
                  <td className="px-3 py-1.5 text-text-muted">{c.entitas ?? "—"}</td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-accent-blue bg-info-bg font-semibold text-info-fg">
              <td className="px-3 py-1.5">{p.colorBreakdown.length} baris warna</td>
              <td className="px-3 py-1.5 text-right font-mono tabular-nums">{p.rollCount}</td>
              <td className="px-3 py-1.5 text-right font-mono tabular-nums">{p.invoicedRolls}</td>
              <td className="px-3 py-1.5 text-right font-mono tabular-nums">{remaining}</td>
              <td className="px-3 py-1.5" />
            </tr>
          </tfoot>
        </table>
      </div>
    );
  }

  function unpaidAmountText(inv: RawMaterialInvoice) {
    const dp = downpaymentForInvoice(inv.id, vendorDeposits);
    return (dp > 0 ? "DP " + formatRupiah(dp) + ", sisa " : "Sisa ") + "yang harus dibayar " + formatRupiah(outstandingAmountForInvoice(inv, vendorDeposits)) + ".";
  }

  /** Invoice belum dibayar: tawaran Set Delivery sebelum lunas, atau alasan kenapa belum bisa (aturan sama dengan setInvoiceEarlyDeliveryAction). */
  function earlyDeliveryBox(inv: RawMaterialInvoice) {
    const blocked = inv.sourceClaimId
      ? "PV pengganti klaim harus dibayar dulu."
      : !inv.destinationVendor
        ? "Invoice belum punya vendor tujuan."
        : !materialPOs.find((p) => p.id === inv.poId)?.approved
          ? "PO Material belum disetujui penuh."
          : "";
    return (
      <div className="flex items-center justify-between gap-3 rounded-md border border-[#E4E8EE] bg-[#FAFBFC] px-3.5 py-2.5">
        <span className="font-sans text-[11.5px] text-text-muted">
          Belum dibayar Finance. {unpaidAmountText(inv)}{" "}
          {blocked ? "Set Delivery belum bisa: " + blocked : "Kalau supplier sudah mengantar material (mis. sudah DP), Set Delivery bisa dilakukan sekarang."}
        </span>
        {!blocked && (
          <Button variant="primary" size="md" className="whitespace-nowrap" onClick={() => setDeliverInvoice(inv)}>
            Set Delivery sebelum lunas
          </Button>
        )}
      </div>
    );
  }

  const selectedPo = openPOs.find((p) => p.id === selectedPoId) ?? null;
  const afterSubmitPo = afterSubmitPoId ? materialPOs.find((p) => p.id === afterSubmitPoId) : null;
  const closingPo = closingPoId ? materialPOs.find((p) => p.id === closingPoId) : null;
  const remainingAfter = afterSubmitPo ? afterSubmitPo.rollCount - afterSubmitPo.invoicedRolls : 0;

  const shownOpen = shownOpenIds ? openPOs.filter((p) => shownOpenIds.has(p.id)) : openPOs;
  const shownInv = shownInvIds ? sortedInvoices.filter((i) => shownInvIds.has(i.id)) : sortedInvoices;
  const fmtRoll = (n: number) => n.toLocaleString("id-ID", { maximumFractionDigits: 2 });
  const bold = (x: React.ReactNode) => <span className="font-semibold">{x}</span>;

  const openFilters: FilterDef<MaterialPO>[] = [
    { label: "No. MRP", options: uniqSorted(openPOs.map((p) => p.mrpId)).reverse(), test: (p, v) => p.mrpId === v },
    { label: "Supplier", options: uniqSorted(openPOs.map((p) => supplierOf(p.supplier))), test: (p, v) => supplierOf(p.supplier) === v },
    { label: "Vendor", options: uniqSorted(openPOs.map((p) => vendorName(p.vendorProduksi))), test: (p, v) => vendorName(p.vendorProduksi) === v },
  ];
  const openBuatPv = (poId: string) => {
    setPickPos(null);
    setQueue(null);
    setSelectedPoId(poId);
    setAfterSubmitPoId(null);
  };
  const buatPvDariKelompok = (rows: MaterialPO[]) => {
    if (rows.length === 1) return openBuatPv(rows[0].id);
    const mrps = uniqSorted(rows.map((p) => p.mrpId));
    const sups = uniqSorted(rows.map((p) => supplierOf(p.supplier)));
    const title = [mrps.length === 1 ? mrps[0] : `${mrps.length} MRP`, sups.length === 1 ? sups[0] : ""].filter(Boolean).join(" · ");
    setPickPos({ title, poIds: rows.map((p) => p.id) });
  };
  const openColumns: ColumnDef<MaterialPO>[] = [
    // Owner 2026-12-03: No. MRP disembunyikan bawaan (sudah jadi kelompok), tetap bisa dinyalakan dari menu Kolom.
    { key: "mrp", label: "No. MRP", default: false, aggregate: aggDistinct((p) => p.mrpId, "MRP"), render: (p) => <span className="font-mono">{p.mrpId}</span> },
    // Baris kelompok menulis jumlah ("2 Supplier", "3 Vendor"); baris PO / invoice menulis NAMA-nya (vendor: owner 2026-12-10, supplier: owner 2026-12-14).
    { key: "supplier", label: "Supplier", default: true, sortValue: (p) => supplierOf(p.supplier), aggregate: (rows) => countWord(rows.map((p) => supplierOf(p.supplier)), "Supplier"), render: (p) => supplierOf(p.supplier) },
    { key: "vendor", label: "Vendor", default: true, sortValue: (p) => vendorName(p.vendorProduksi), aggregate: (rows) => countWord(rows.map((p) => vendorName(p.vendorProduksi)), "Vendor"), render: (p) => vendorName(p.vendorProduksi) },
    { key: "sisa", label: "Roll sisa", default: true, align: "right", aggregate: aggSum((p) => p.rollCount - p.invoicedRolls, (n) => bold(fmtRoll(n))), render: (p) => <span className="font-mono">{fmtRoll(p.rollCount - p.invoicedRolls)}</span> },
    { key: "roll", label: "Roll total", default: true, align: "right", aggregate: aggSum((p) => p.rollCount, (n) => bold(fmtRoll(n))), render: (p) => <span className="font-mono text-text-muted">{fmtRoll(p.rollCount)}</span> },
    { key: "nilai", label: "Nilai", default: true, align: "right", aggregate: aggSum((p) => p.amount, (n) => bold(formatRupiah(n))), render: (p) => <span className="font-mono">{formatRupiah(p.amount)}</span> },
    {
      key: "aksi",
      label: "Aksi",
      default: true,
      // Baris kelompok: Buat PV membuka popup pilih supplier / PO dulu (Close tetap hanya per PO).
      aggregate: (rows) => (
        <span className="inline-flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
          <Button onClick={() => buatPvDariKelompok(rows)} variant="primary" size="xs" title="Pilih supplier / PO dulu, lalu buat Paying Voucher-nya">
            Buat PV ({rows.length})
          </Button>
        </span>
      ),
      render: (p) => (
        <span className="inline-flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
          <Button onClick={() => openBuatPv(p.id)} variant="primary" size="xs">
            Buat PV
          </Button>
          <Button onClick={() => setClosingPoId(p.id)} variant="danger" size="xs">
            Close
          </Button>
        </span>
      ),
    },
  ];

  // Riwayat PO Material yang ditutup / dialihkan (owner 2026-12-16, migration 0101). Terbaru di atas; baris lama (dari notifikasi) tanpa tanggal.
  const closures = [...materialPoClosures].sort(
    (a, b) => (b.mrpId ?? "").localeCompare(a.mrpId ?? "", "id-ID", { numeric: true }) || (b.closedAt ?? "").localeCompare(a.closedAt ?? "") || a.materialPoId.localeCompare(b.materialPoId)
  );
  const closureVendor = (c: MaterialPoClosure) => (c.vendorProduksi ? vendorName(c.vendorProduksi) : "—");
  const closureJenis = (c: MaterialPoClosure) => (c.reopenedAt ? "Dibatalkan" : c.newSupplier ? "Dialihkan" : "Ditutup");
  const closurePoNo = (c: MaterialPoClosure) => poDisplayNo(c.materialPoId, materialPOs.find((p) => p.id === c.materialPoId)?.entity ?? "");
  const closureFilters: FilterDef<MaterialPoClosure>[] = [
    { label: "No. MRP", options: uniqSorted(closures.map((c) => c.mrpId ?? "")).reverse(), test: (c, v) => c.mrpId === v },
    { label: "Supplier", options: uniqSorted(closures.map((c) => supplierOf(c.supplier ?? ""))), test: (c, v) => supplierOf(c.supplier ?? "") === v },
    { label: "Vendor", options: uniqSorted(closures.map(closureVendor)), test: (c, v) => closureVendor(c) === v },
    { label: "Jenis", options: ["Ditutup", "Dialihkan", "Dibatalkan"], test: (c, v) => closureJenis(c) === v },
  ];
  const closureColumns: ColumnDef<MaterialPoClosure>[] = [
    { key: "mrp", label: "No. MRP", default: false, aggregate: aggDistinct((c) => c.mrpId ?? "", "MRP"), render: (c) => <span className="font-mono">{c.mrpId ?? "—"}</span> },
    { key: "supplier", label: "Supplier", default: true, sortValue: (c) => supplierOf(c.supplier ?? ""), aggregate: (rows) => countWord(rows.map((c) => supplierOf(c.supplier ?? "")), "Supplier"), render: (c) => supplierOf(c.supplier ?? "") },
    { key: "vendor", label: "Vendor", default: true, sortValue: closureVendor, aggregate: (rows) => countWord(rows.map(closureVendor), "Vendor"), render: closureVendor },
    { key: "warna", label: "Warna · lengan", default: true, sortValue: (c) => `${c.warna} ${c.lengan}`, render: (c) => `${c.warna} · ${c.lengan}` },
    { key: "roll", label: "Roll ditutup", default: true, align: "right", aggregate: aggSum((c) => (c.reopenedAt ? 0 : c.rolls), (n) => bold(fmtRoll(n))), render: (c) => <span className="font-mono">{fmtRoll(c.rolls)}</span> },
    { key: "pcs", label: "Pcs terpotong", default: true, align: "right", aggregate: aggSum((c) => (c.reopenedAt ? 0 : (c.pcs ?? 0)), (n) => bold(fmtRoll(n))), render: (c) => <span className="font-mono">{c.pcs == null ? "—" : fmtRoll(c.pcs)}</span> },
    {
      key: "jenis",
      label: "Jenis",
      default: true,
      sortValue: closureJenis,
      render: (c) => (c.reopenedAt ? <StatusPill tone="neutral">Dibatalkan</StatusPill> : c.newSupplier ? `Dialihkan ke ${c.newSupplier}` : "Ditutup"),
    },
    { key: "alasan", label: "Alasan", default: true, render: (c) => <span className="font-sans text-[11px]">{c.reason || "—"}</span> },
    { key: "tanggal", label: "Tanggal", default: true, sortValue: (c) => c.closedAt ?? "", render: (c) => <span className="font-sans text-[11px]">{c.closedAt ? formatDateTime(c.closedAt) : "—"}</span> },
    { key: "oleh", label: "Oleh", default: true, sortValue: (c) => c.closedBy ?? "", render: (c) => <span className="font-sans text-[11px]">{c.closedBy ?? "—"}</span> },
    {
      key: "aksi",
      label: "Aksi",
      default: true,
      render: (c) =>
        c.reopenedAt ? (
          <span className="font-sans text-[10.5px] text-text-muted">
            {formatDateTime(c.reopenedAt)} · {c.reopenedBy ?? "-"}
          </span>
        ) : c.newSupplier ? (
          <span className="text-text-muted" title="Sisa rollnya sudah menjadi PO baru ke supplier lain, jadi tidak bisa dibatalkan dari sini">
            —
          </span>
        ) : (
          <span onClick={(e) => e.stopPropagation()}>
            <Button onClick={() => void batalkanPenutupan(c)} variant="muted" size="xs" disabled={reopeningId !== null} title="Kembalikan roll ini ke PO Material supaya bisa dibuat PV lagi">
              {reopeningId === c.id ? "Memproses…" : "Batalkan"}
            </Button>
          </span>
        ),
    },
  ];

  // Penutupan yang dicatat sebelum rasio ikut dipotong.
  const belumDisesuaikan = materialPoClosures.filter((c) => !c.aduanAdjusted && !c.reopenedAt && !c.newSupplier && (c.pcs ?? 0) > 0);

  // Lingkup penyesuaian: satu MRP, satu PO Material, atau semuanya (owner 2026-12-16).
  const syncMrps = Array.from(new Set(belumDisesuaikan.map((c) => c.mrpId ?? ""))).filter(Boolean).sort((a, b) => a.localeCompare(b, "id-ID", { numeric: true }));
  const syncPos = Array.from(new Map(belumDisesuaikan.map((c) => [c.materialPoId, c])).values()).sort((a, b) => a.materialPoId.localeCompare(b.materialPoId, "id-ID", { numeric: true }));
  const syncTargets = belumDisesuaikan.filter((c) => syncScope === "all" || syncScope === `mrp:${c.mrpId}` || syncScope === `po:${c.materialPoId}`);

  async function sesuaikanRasio() {
    const ids = syncTargets.map((c) => c.id);
    if (ids.length === 0) return;
    setSyncing(true);
    try {
      const preview = await syncClosureAduan(false, ids);
      const ok = await confirmDialog({
        title: "Sesuaikan rasio dengan penutupan lama?",
        message:
          "Target MRP (aduan pola) dipotong sesuai roll yang sudah ditutup. PO Produksi tidak diubah lagi. Periksa dulu angkanya: kalau target sesudahnya jauh berbeda dari PO Produksi, batalkan dan tanyakan penyebabnya.",
        details: preview,
        detailsTitle: "Perubahan target",
        confirmLabel: "Sesuaikan",
      });
      if (!ok) return;
      const done = await syncClosureAduan(true, ids);
      setSyncScope("");
      await alertDialog({ title: "Rasio disesuaikan", message: done.join("\n") });
    } catch {
      // Pesan kegagalan sudah ditampilkan store.
    } finally {
      setSyncing(false);
    }
  }

  async function batalkanPenutupan(c: MaterialPoClosure) {
    const ok = await confirmDialog({
      title: "Batalkan penutupan PO?",
      message: `${fmtRoll(c.rolls)} roll ${c.warna} · ${c.lengan} dikembalikan ke ${closurePoNo(c)}, sehingga bisa dibuat PV lagi.${c.pcs ? ` PO Vendor Produksi juga bertambah kembali ${fmtRoll(c.pcs)} pcs.` : ""}`,
      confirmLabel: "Batalkan penutupan",
    });
    if (!ok) return;
    setReopeningId(c.id);
    try {
      const r = await reopenMaterialPoClosure(c.id);
      const kurang = (c.pcs ?? 0) > 0 && r.pcsRestored === 0;
      await alertDialog({
        title: "Penutupan dibatalkan",
        message: `${fmtRoll(c.rolls)} roll sudah kembali ke ${closurePoNo(c)} dan muncul lagi di "PO Material belum invoice".${
          kurang ? " Catatan potongan di PO Vendor Produksi tidak ditemukan, jadi qty PO Produksi TIDAK diubah. Periksa PO Produksinya." : ""
        }`,
      });
    } catch {
      // Pesan kegagalan sudah ditampilkan store.
    } finally {
      setReopeningId(null);
    }
  }

  // Status Paying Voucher standar (lib/mrp/flowStatus.ts): Not Paid, Paid, Delivery Material, Receiving Material; label di panel ini lewat `pvLabel`.
  const invStatus = (inv: RawMaterialInvoice) => {
    const label = pvLabel(pvStatusMaterial(inv));
    return { label, tone: pvChipTone(label) };
  };
  // Sudah diantar sebelum lunas (Set Delivery dari sini atau "terima lebih awal" Sysadmin).
  const deliveredUnpaid = (i: RawMaterialInvoice) => i.status !== "INVOICED" && invoiceAwaitingPayment(i);
  const invFilters: FilterDef<RawMaterialInvoice>[] = [
    { label: "Pengiriman", options: ["Sudah diantar, belum lunas"], test: (i) => deliveredUnpaid(i) },
    { label: "No. MRP", options: uniqSorted(invoices.map((i) => i.mrpId)).reverse(), test: (i, v) => i.mrpId === v },
    { label: "Supplier", options: uniqSorted(invoices.map((i) => supplierOf(i.supplier))), test: (i, v) => supplierOf(i.supplier) === v },
    { label: "Vendor", options: uniqSorted(invoices.map((i) => vendorName(i.destinationVendor))), test: (i, v) => vendorName(i.destinationVendor) === v },
    { label: "Status", options: uniqSorted(invoices.map((i) => invStatus(i).label)), test: (i, v) => invStatus(i).label === v },
    { label: "Bukti bayar", options: ["Ada", "Belum"], test: (i, v) => (i.buktiBayarAt ? "Ada" : "Belum") === v },
  ];
  const invColumns: ColumnDef<RawMaterialInvoice>[] = [
    { key: "sysadmin", label: "Aksi Sysadmin", default: true, sysadmin: true, render: (inv) => <SysadminActionsBar compact actions={materialInvoiceVoidCorrections(inv)} /> },
    { key: "mrp", label: "No. MRP", default: false, aggregate: aggDistinct((i) => i.mrpId, "MRP"), render: (i) => i.mrpId },
    { key: "jumlah", label: "Jumlah Invoice", default: true, aggregate: (rows) => `${rows.length} Invoice`, render: () => "1 Invoice" },
    {
      // Sama dengan kolom Supplier di tabel PO Material.
      key: "supplier",
      label: "Supplier",
      default: true,
      sortValue: (i) => supplierOf(i.supplier),
      aggregate: (rows) => countWord(rows.map((i) => supplierOf(i.supplier)), "Supplier"),
      render: (i) => supplierOf(i.supplier),
    },
    { key: "vendor", label: "Vendor", default: true, sortValue: (i) => vendorName(i.destinationVendor), aggregate: (rows) => countWord(rows.map((i) => vendorName(i.destinationVendor)), "Vendor"), render: (i) => vendorName(i.destinationVendor) },
    { key: "nilai", label: "Nilai", default: true, aggregate: aggSum((i) => i.totalBiaya, formatRupiah), render: (i) => formatRupiah(i.totalBiaya) },
    {
      key: "lampiran",
      label: "Lampiran Invoice",
      default: true,
      aggregate: adaTally((i) => !!i.buktiPvAvailable),
      render: (inv) =>
        inv.buktiPvAvailable ? (
          <button
            onClick={(e) => {
              e.stopPropagation();
              void viewInvoiceBuktiPv(inv.id);
            }}
            className="font-sans text-[11px] font-semibold text-action-primary underline"
          >
            Lihat / Download
          </button>
        ) : (
          <span className="font-sans text-[11px] text-text-muted">—</span>
        ),
    },
    {
      key: "bukti",
      label: "Bukti Bayar",
      default: true,
      aggregate: adaTally((i) => !!i.buktiBayarAt),
      render: (inv) =>
        inv.buktiBayarAt ? (
          <button
            onClick={(e) => {
              e.stopPropagation();
              viewPaymentProof(inv.id);
            }}
            className="font-sans text-[11px] font-semibold text-action-primary underline"
          >
            Lihat / Download
          </button>
        ) : (
          <span className="font-sans text-[11px] text-text-muted">—</span>
        ),
    },
    {
      key: "tglBukti",
      label: "Tgl Upload Bukti",
      default: true,
      // Baris kelompok: upload bukti bayar yang paling baru di kelompok itu.
      aggregate: (rows) => {
        const latest = rows.reduce((m, i) => (i.buktiBayarAt && i.buktiBayarAt > m ? i.buktiBayarAt : m), "");
        return latest ? <span className="font-sans text-[11px]" title="Upload bukti bayar terbaru di kelompok ini">{formatDateTime(latest)}</span> : <span className="font-sans text-[11px] text-text-muted">—</span>;
      },
      render: (inv) => <span className="font-sans text-[11px]">{inv.buktiBayarAt ? formatDateTime(inv.buktiBayarAt) : "—"}</span>,
    },
    {
      key: "status",
      label: "Status",
      default: true,
      sortValue: (i) => PV_STATUS_URUTAN.indexOf(invStatus(i).label),
      aggregate: pvStatusTally((i) => invStatus(i).label),
      render: (inv) => (
        <span className="inline-flex flex-col items-center gap-1">
          {pvPill(invStatus(inv).label)}
          {deliveredUnpaid(inv) && (
            <span title="Material sudah diantar sebelum lunas; tagihan belum dibayar Finance">
              <StatusPill tone="warning" className="w-[160px] justify-center whitespace-nowrap border border-current/40">Sudah diantar</StatusPill>
            </span>
          )}
        </span>
      ),
    },
  ];

  // Download Excel Riwayat PV (owner 2026-12-08): memantau PV yang sudah dibayar dan yang belum. Isinya baris yang sedang tampil (mengikuti filter dan pencarian tabel).
  const [downloading, setDownloading] = useState(false);
  const pvExportRow = (i: RawMaterialInvoice): PvRiwayatExportRow => {
    const sudahDibayar = !invoiceAwaitingPayment(i);
    return {
      mrpId: i.mrpId,
      supplier: supplierOf(i.supplier),
      vendorTujuan: vendorName(i.destinationVendor),
      noInvoice: i.noInvoiceVendor || i.id,
      noPo: poDisplayNo(i.poId, i.entity),
      entitas: i.entity,
      kodeTransaksi: i.kodeTransaksi,
      nilai: i.totalBiaya,
      dp: downpaymentForInvoice(i.id, vendorDeposits),
      sisa: sudahDibayar ? 0 : outstandingAmountForInvoice(i, vendorDeposits),
      statusPv: invStatus(i).label,
      sudahDibayar,
      diantarSebelumLunas: deliveredUnpaid(i),
      tglPv: i.bookedAt,
      tglBayar: i.paidAt,
      dibayarOleh: i.paidBy,
      buktiBayar: !!i.buktiBayarAt,
      tglBukti: i.buktiBayarAt,
      lampiranPv: !!i.buktiPvAvailable,
      tglDelivery: i.deliveredAt,
      invoiceId: i.id,
      items: pvItemLines(i),
    };
  };
  async function downloadPvExcel() {
    setDownloading(true);
    try {
      const all = shownInv.length === sortedInvoices.length;
      await exportPvRiwayatExcel(shownInv.map(pvExportRow), all ? "semua PV" : "sesuai filter dan pencarian tabel");
    } finally {
      setDownloading(false);
    }
  }

  return (
    <>
      <Tabs
        items={[
          { key: "pv", label: "Paying Voucher" },
          { key: "ditutup", label: "PO Material ditutup" },
        ]}
        active={subTab}
        onChange={(k) => setSubTab(k as "pv" | "ditutup")}
      />

      <KeepAliveTab active={subTab === "pv"}>
      <div className="grid grid-cols-4 gap-3 max-lg:grid-cols-2">
        <KpiCard label="PO belum invoice" value={shownOpen.length} sub="PO Material yang tampil" accent="orange" />
        <KpiCard label="Roll belum di-PV" value={fmtRoll(shownOpen.reduce((s, p) => s + p.rollCount - p.invoicedRolls, 0))} sub="roll" accent="purple" />
        <KpiCard label="PV tercatat" value={shownInv.length} sub="riwayat yang tampil" accent="blue" />
        <KpiCard label="Nilai PV" value={formatRupiah(shownInv.reduce((s, i) => s + i.totalBiaya, 0))} valueClassName="text-[20px]" sub="riwayat yang tampil" accent="teal" />
      </div>

      {/* Wadah tambahan warna sudah dibayar (owner 2026-12-10): hanya tampil kalau ada yang perlu diproses. */}
      <PaidAdditionSection />

      <DataTable<MaterialPO>
        title="PO Material belum invoice"
        // Gaya sama dengan Riwayat PV (owner 2026-12-14): baris lurus di bawah nama kelompok, latar kartu kelompok, hanya satu MRP terbuka.
        tidy
        whiteRows
        gridScroll
        columns={openColumns}
        rows={openPOs}
        keyOf={(p) => p.id}
        firstColumnLabel="No PO"
        firstColumnRender={(p) => <span className="font-mono font-medium" title={p.id}>{poDisplayNo(p.id, p.entity)}</span>}
        filterDefs={openFilters}
        defaultGroupBy={["No. MRP", "Supplier"]}
        search={{ placeholder: "Cari no PO, MRP, supplier, vendor…", getText: (p) => `${p.id} ${p.mrpId} ${p.supplier} ${vendorName(p.vendorProduksi)}` }}
        renderExpanded={(p) => poColorBreakdown(p)}
        onFilteredRows={(list) => setShownOpenIds(new Set(list.map((p) => p.id)))}
        emptyText="Tidak ada PO material yang perlu diinvoice."
        nowrap
      />

      {afterSubmitPo && remainingAfter > 0 && (
        <div className="rounded-lg border border-[#F0DFC2] bg-warning-bg px-5 py-4">
          <div className="font-sans text-xs font-semibold text-warning-fg">
            {afterSubmitPo.id}: sisa {remainingAfter} roll belum tercover invoice ini.
          </div>
          <div className="mt-2 flex gap-2">
            <button
              onClick={() => {
                setSelectedPoId(afterSubmitPo.id);
                setAfterSubmitPoId(null);
              }}
              className="rounded-md bg-action-primary px-3.5 py-[7px] font-sans text-xs font-semibold text-white"
            >
              Buat invoice sisa
            </button>
            <button onClick={() => setAfterSubmitPoId(null)} className="rounded-md border border-[#CBD5DF] px-3.5 py-[7px] font-sans text-xs font-semibold text-action-primary">
              Nanti saja
            </button>
          </div>
        </div>
      )}

      <DataTable<RawMaterialInvoice>
        title="Riwayat Paying Voucher"
        gridScroll
        headerActions={
          <Button onClick={() => void downloadPvExcel()} disabled={downloading || shownInv.length === 0} variant="muted" size="xs" title="Download Riwayat PV ke Excel (baris yang sedang tampil): status sudah dibayar atau belum, sisa tagihan, tanggal bayar, dan ringkasan per MRP dan supplier">
            {downloading ? "Menyiapkan…" : "Download Excel"}
          </Button>
        }
        columns={invColumns}
        rows={sortedInvoices}
        keyOf={(i) => i.id}
        firstColumnLabel="No Invoice (MRP)"
        firstColumnRender={(i) => <span className="font-medium">{i.noInvoiceVendor || i.id}</span>}
        filterDefs={invFilters}
        defaultGroupBy={["No. MRP", "Supplier"]}
        search={{ placeholder: "Cari no invoice, MRP, supplier, vendor…", getText: (i) => `${i.noInvoiceVendor} ${i.id} ${i.mrpId} ${i.supplier} ${vendorName(i.destinationVendor)} ${invStatus(i).label}` }}
        renderExpanded={(inv) => (
          <div className="flex flex-col gap-3">
            {/* Aturan sama dengan tombol Set Delivery di Material Tracking: invoice sudah dibayar (PAID) dan belum punya tanggal delivery. */}
            {inv.status === "PAID" && !inv.deliveredAt && (
              <div className="flex items-center justify-between gap-3 rounded-md border border-[#F0DFC2] bg-warning-bg px-3.5 py-2.5">
                <span className="font-sans text-[11.5px] text-warning-fg">Invoice sudah dibayar dan belum dikirim supplier. Set Delivery mengubah statusnya menjadi Delivery Material.</span>
                <Button variant="primary" size="md" onClick={() => setDeliverInvoice(inv)}>
                  Set Delivery
                </Button>
              </div>
            )}
            {inv.status === "INVOICED" && earlyDeliveryBox(inv)}
            {deliveredUnpaid(inv) && (
              <div className="rounded-md border border-[#F0DFC2] bg-warning-bg px-3.5 py-2.5 font-sans text-[11.5px] text-warning-fg">
                <span className="font-semibold">Sudah diantar {inv.deliveredAt ? formatDate(inv.deliveredAt) : ""}, belum lunas.</span> {unpaidAmountText(inv)} Finance tetap membayar dan mengunggah bukti bayar; sesudah dibayar tidak perlu Set
                Delivery lagi.
              </div>
            )}
            {invoiceColorBreakdown(inv)}
          </div>
        )}
        onFilteredRows={(list) => setShownInvIds(new Set(list.map((i) => i.id)))}
        emptyText="Belum ada PV yang pernah diajukan."
        nowrap
        tidy
        whiteRows
      />

      <div className="rounded-lg border border-border-subtle bg-surface-card px-5 py-4 text-center font-sans text-xs text-text-muted">
        Status lengkap tiap PO material (invoice, delivery, receiving, dst) ada di halaman{" "}
        <a href="/procurement/material-tracking" className="font-semibold text-action-primary">
          Material Tracking
        </a>
        .
      </div>
      </KeepAliveTab>

      <KeepAliveTab active={subTab === "ditutup"}>
      {belumDisesuaikan.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-md border border-[#F0DFC2] bg-warning-bg px-4 py-2 font-sans text-xs text-warning-fg">
          <span>{belumDisesuaikan.length} penutupan lama belum memotong rasio (target MRP masih lebih besar dari PO Produksi).</span>
          <select value={syncTargets.length > 0 ? syncScope : ""} onChange={(e) => setSyncScope(e.target.value)} className="ml-auto rounded-md border border-[#DDE4EB] bg-white px-2 py-1 text-text-primary">
            <option value="">— pilih MRP atau PO —</option>
            <optgroup label="Per MRP">
              {syncMrps.map((m) => (
                <option key={m} value={`mrp:${m}`}>
                  {m} ({belumDisesuaikan.filter((c) => c.mrpId === m).length} penutupan)
                </option>
              ))}
            </optgroup>
            <optgroup label="Per PO Material">
              {syncPos.map((c) => (
                <option key={c.materialPoId} value={`po:${c.materialPoId}`}>
                  {closurePoNo(c)} ({belumDisesuaikan.filter((x) => x.materialPoId === c.materialPoId).length} penutupan)
                </option>
              ))}
            </optgroup>
            <option value="all">Semua ({belumDisesuaikan.length} penutupan)</option>
          </select>
          <Button size="xs" variant="primary" disabled={syncing || syncTargets.length === 0} onClick={() => void sesuaikanRasio()}>
            {syncing ? "Menghitung…" : "Sesuaikan rasio"}
          </Button>
        </div>
      )}
      <DataTable<MaterialPoClosure>
        title="Riwayat PO Material ditutup"
        tidy
        whiteRows
        gridScroll
        nowrap
        columns={closureColumns}
        rows={closures}
        keyOf={(c) => c.id}
        firstColumnLabel="No PO"
        firstColumnRender={(c) => <span className="font-mono font-medium" title={c.materialPoId}>{closurePoNo(c)}</span>}
        filterDefs={closureFilters}
        defaultGroupBy={["No. MRP", "Supplier"]}
        search={{ placeholder: "Cari no PO, MRP, supplier, vendor, warna, alasan…", getText: (c) => `${c.materialPoId} ${c.mrpId ?? ""} ${c.supplier ?? ""} ${closureVendor(c)} ${c.warna} ${c.reason ?? ""} ${c.newSupplier ?? ""}` }}
        emptyText="Belum ada PO material yang ditutup."
      />
      </KeepAliveTab>

      {/* Wizard Buat PV di panel samping (pola PPIC: form besar di panel). Isi wizard dan alurnya tidak berubah. */}
      <SidePanel
        open={!!selectedPo}
        onClose={() => {
          setQueue(null);
          setSelectedPoId(null);
        }}
        title={selectedPo ? `Buat PV · ${selectedPo.id}` : ""}
        subtitle={selectedPo ? `${selectedPo.mrpId} · ${supplierOf(selectedPo.supplier)} · ${vendorName(selectedPo.vendorProduksi)}` : undefined}
        width={1180}
      >
        {selectedPo && (
          <PayingVoucherWizard
            // key=po.id -- WAJIB supaya wizard di-remount tiap kali PO yang dipilih berganti (state di dalam wizard
            // diinisialisasi dari `po` hanya saat mount).
            key={`${selectedPo.id}:${queue?.poId === selectedPo.id ? queue.seq : 0}`}
            po={selectedPo}
            mrpDetails={mrpDetails}
            onCancel={() => {
              setQueue(null);
              setSelectedPoId(null);
            }}
            autoFile={queue?.poId === selectedPo.id ? queue.current : null}
            onQueue={(rest) => setQueue({ poId: selectedPo.id, files: rest, total: rest.length + 1, done: 0, current: null, seq: 0 })}
            queueInfo={queue?.poId === selectedPo.id ? { position: queue.done + 1, total: queue.total, remaining: queue.files.length } : null}
            onSkipQueued={() => {
              advanceQueue(selectedPo.id);
            }}
            onCancelQueue={() => setQueue(null)}
            onBookDirect={(input) => bookInvoice(selectedPo.id, input)}
            onBatchDone={(leftover) => {
              // Ringkasan banyak invoice selesai: sisa yang belum tersimpan dikerjakan satu per satu; kalau tidak ada, tutup wizard.
              if (leftover.length > 0) {
                const [first, ...rest] = leftover;
                setQueue({ poId: selectedPo.id, files: rest, total: leftover.length, done: 0, current: first, seq: 1 });
              } else {
                setAfterSubmitPoId(selectedPo.id);
                setSelectedPoId(null);
              }
            }}
            onSubmit={async (input) => {
              // WAJIB di-await (lihat paying-voucher-wizard.tsx): kalau bookInvoice gagal, error naik ke wizard.
              await bookInvoice(selectedPo.id, input);
              // Masih ada invoice di antrean untuk PO ini -> buka wizard lagi dengan file berikutnya (tanpa menutup).
              if (advanceQueue(selectedPo.id)) return;
              setAfterSubmitPoId(selectedPo.id);
              setSelectedPoId(null);
            }}
          />
        )}
      </SidePanel>

      {pickPos && (
        <PilihPoBuatPvModal
          title={pickPos.title}
          pos={openPOs.filter((p) => pickPos.poIds.includes(p.id))}
          supplierOf={supplierOf}
          vendorName={vendorName}
          onPick={openBuatPv}
          onClose={() => setPickPos(null)}
        />
      )}

      {deliverInvoice && <SetDeliveryInvoiceModal invoice={deliverInvoice} beforePayment={deliverInvoice.status === "INVOICED"} onClose={() => setDeliverInvoice(null)} />}

      {closingPo && (
        <ClosePoReasonModal
          po={closingPo}
          supplierOptionsForWarna={(warna) => materialSupplierNamesForWarna(hargaKain, warna)}
          onNo={() => setClosingPoId(null)}
          onYes={(reason, warna, lengan, closeQty, newSupplier) => {
            if (newSupplier) {
              reassignMaterialToSupplier(closingPo.id, warna, lengan, closeQty, newSupplier, reason);
            } else {
              closePoWithReason(closingPo.id, reason, warna, lengan, closeQty);
            }
            setClosingPoId(null);
            setAfterSubmitPoId(null);
          }}
        />
      )}
    </>
  );
}
