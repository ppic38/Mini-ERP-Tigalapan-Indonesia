"use client";

import { useEffect, useState } from "react";
import { AppShell } from "@/components/shell/app-shell";
import { StatusPill } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { DataTable, aggSame, aggSum, type ColumnDef, type FilterDef } from "@/components/mrp/data-table";
import { KpiCard } from "@/components/ui/kpi-card";
import { Tabs } from "@/components/ui/tabs";
import { MATERIAL_ROLL_STAGES, buildMaterialRolls, type MaterialRollRow } from "@/lib/mrp/materialRolls";
import { FLOW_STAGES, batchShippingMap, flowTone, invoiceColorFlowBreakdown, invoiceFlowStage, returnedRollKeys, rollsByStageText, type FlowStage } from "@/lib/mrp/flowStatus";
import { TransferMaterialModal, type TransferCandidate } from "@/components/mrp/transfer-material-modal";
import { SetDeliveryInvoiceModal } from "@/components/procurement/set-delivery-invoice-modal";
import { SuratJalanModal } from "@/components/procurement/surat-jalan-modal";
import { MaterialTrackingDownloadDialog, type MtDownloadMrpOption, type MtDownloadScope } from "@/components/procurement/material-tracking-download-dialog";
import { exportMaterialTrackingExcel, type MaterialTrackingExportInvoice, type MaterialTrackingExportRoll } from "@/lib/mrp/exportMaterialTrackingExcel";
import { invoiceUsesSuratJalan } from "@/lib/invoice-import/surat-jalan";
import { WithdrawVendorModal } from "@/components/mrp/withdraw-vendor-modal";
import { SysadminActionsBar } from "@/components/sysadmin/correction-dialog";
import { invoiceDeliveryCorrections } from "@/components/sysadmin/procurement-corrections";
import { RollCodeEditor } from "@/components/sysadmin/roll-code-editor";
import { useMrpStore } from "@/lib/mrp/store";
import {
  formatDate,
  formatPcs,
  formatRupiah,
  maklonPoBadgeWithApproval,
  materialPoFullStatus,
  movableRollCountForInvoiceColor,
  mrpDetailFor,
  poDisplayNo,
  rollArrivalProgress,
  rollArrivalStatus,
  SEGMEN_PRODUK,
  segmenProdukLookup,
  type MaterialPoFullStatus,
} from "@/lib/mrp/derive";
import { VENDOR_PRODUKSI } from "@/lib/mrp/seed";
import type { MaklonPO, MaklonPoStatus, RawMaterialInvoice } from "@/lib/mrp/types";

// PO Produksi masih "aktif" (belum sampai tahap kirim/tagih) -- eligible untuk "Vendor Berhenti
// Produksi", SAMA PERSIS gate MAKLON_PO_ACTIVE_STATUSES di withdrawVendorProductionAction
// (lib/mrp/actions.ts) supaya baris yang ditampilkan di UI konsisten dengan yang diterima server.
const MAKLON_PO_ACTIVE_STATUSES: MaklonPoStatus[] = ["FULL_WAITING_MATERIAL", "PARTIAL_WAITING_MATERIAL", "PRODUCTION", "PARTIAL_PRODUCTION"];

type TrackingRow = {
  id: string;
  kind: "invoice" | "pending";
  mrpId: string;
  poId: string;
  supplier: string;
  vendorProduksi: string;
  roll: number;
  nilai: number | null;
  warna: string;
  entitas: string;
  kodeTransaksi?: string;
  tglMrp?: string;
  tglInvoice?: string;
  tglPayment?: string;
  tglDelivery?: string;
  tglReceiving?: string;
  tglProduksi?: string;
  status: MaterialPoFullStatus;
  /** Status staging standar kiriman ini (lib/mrp/flowStatus.ts): tahap paling awal roll-rollnya. */
  flow: FlowStage;
  flowRolls: Partial<Record<FlowStage, number>>;
  invoice?: RawMaterialInvoice;
};

/** Status kiriman di halaman ini (revisi 2026-10-13, owner): GOOD RECEIPT (hijau) kalau SEMUA roll kiriman itu sudah diterima vendor;
 *  selama belum lengkap -- sudah dikirim tapi belum diterima atau baru diterima sebagian -- tampil DELIVERY (ungu). Tahap lain
 *  (PAID, PRODUCTION, dst.) memakai lencana bawaan. Hanya tampilan; nilai status di data tidak berubah. */
// Revisi 2026-11-16 (owner: "status hanya sampai good receipt, belum berubah"): status kiriman kini status staging standar dari roll-rollnya
// (Paid ... Receiving Material, Resting, Cutting, Finish Good, Done FG, Packing, Delivery, GR DC), bukan lagi field status invoice yang berhenti di RECEIVING.
function trackingStatusBadge(r: { flow: FlowStage; flowRolls?: Partial<Record<FlowStage, number>> }) {
  return { label: r.flow, tone: flowTone(r.flow), title: r.flowRolls ? rollsByStageText(r.flowRolls) : undefined };
}

/** Tanggal satu kiriman (satu invoice): kapan dikirim (Set Delivery), kapan roll pertama diterima vendor, dan kapan roll TERAKHIR
 *  diterima (hanya kalau semua roll sudah masuk). Diturunkan dari data yang sudah ada (deliveredAt, receivedAt, rollArrivals) --
 *  revisi 2026-10-13, owner: Procurement perlu tahu kapan dikirim dan diterima di vendor; satu PO bisa dikirim parsial,
 *  jadi ditampilkan per baris kiriman saat dibuka. */
function shipmentDates(inv: RawMaterialInvoice) {
  const dates: string[] = [];
  for (const list of Object.values(inv.rollArrivals ?? {})) for (const a of list) if (a?.arrivedAt) dates.push(a.arrivedAt);
  dates.sort();
  const { arrived, total } = rollArrivalProgress(inv);
  return {
    sent: inv.deliveredAt,
    firstReceived: dates[0] ?? inv.receivedAt,
    lastReceived: total > 0 && arrived === total ? dates[dates.length - 1] : undefined,
    arrived,
    total,
  };
}

/** Penerimaan satu warna/lengan dalam satu kiriman: "5/5 roll · 12/10/2026" atau rentang tanggal kalau diterima bertahap. */
function colorArrivalText(inv: RawMaterialInvoice, warna: string, lengan: string, rollCount: number): string {
  const list = inv.rollArrivals?.[warna + "|" + lengan] ?? [];
  const dates = list.filter((a): a is NonNullable<typeof a> => !!a?.arrivedAt).map((a) => a.arrivedAt).sort();
  if (dates.length === 0) return "Belum diterima";
  const first = formatDate(dates[0]);
  const last = formatDate(dates[dates.length - 1]);
  return `${dates.length}/${rollCount} roll · ${first === last ? first : first + " – " + last}`;
}

export default function MaterialTrackingPage() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const invoices = useMrpStore((s) => s.invoices);
  const materialPOs = useMrpStore((s) => s.materialPOs);
  const maklonPOs = useMrpStore((s) => s.maklonPOs);
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const productionBatches = useMrpStore((s) => s.productionBatches);
  const productionResults = useMrpStore((s) => s.productionResults);
  const deliveryKolis = useMrpStore((s) => s.deliveryKolis);
  const warehouseReceipts = useMrpStore((s) => s.warehouseReceipts);
  const materialClaimHistory = useMrpStore((s) => s.materialClaimHistory);
  const vendorInvoices = useMrpStore((s) => s.vendorInvoices);
  const transferMaterial = useMrpStore((s) => s.transferMaterial);
  const withdrawVendorProduction = useMrpStore((s) => s.withdrawVendorProduction);

  // Set Delivery dan Pindahkan ke vendor lain kini per baris lewat tombol di kolom Aksi paling kanan (owner 2026-11-29, tanpa kotak centang):
  // invoice yang popup-nya sedang dibuka.
  const [deliverInvoice, setDeliverInvoice] = useState<RawMaterialInvoice | null>(null);
  const [transferInvoice, setTransferInvoice] = useState<RawMaterialInvoice | null>(null);
  // Upload Surat Jalan supplier (code roll dari surat jalan, owner 2026-11-19): invoice yang popup-nya sedang dibuka.
  const [sjInvoice, setSjInvoice] = useState<RawMaterialInvoice | null>(null);
  // "Vendor Berhenti Produksi" -- PO Produksi yang lagi dipilih untuk dipindahkan sisa
  // pekerjaannya, lihat WithdrawVendorModal & withdrawVendorProductionAction.
  const [withdrawTarget, setWithdrawTarget] = useState<MaklonPO | null>(null);
  // Item 4 (feedback batch 2026-09-07): "Material per line" & "PO Produksi aktif" dulu ditumpuk
  // vertikal di 1 halaman -- owner khawatir makin lama makin banyak baris di keduanya jadi
  // menumpuk & membingungkan. Dipisah jadi 2 tab, murni pembungkus navigasi (isi/logic tiap
  // section tidak berubah).
  const [tab, setTab] = useState<"material" | "roll" | "produksi-aktif">("material");
  const [shownRollKeys, setShownRollKeys] = useState<Set<string> | null>(null);
  const [rollPreset, setRollPreset] = useState<{ nonce: number; filters: Record<string, string[]>; card: string }>({ nonce: 0, filters: {}, card: "" });
  // Revisi 2026-09-17 (owner: "Material Tracking: card-select, lalu breakdown warna/roll", lalu
  // "pakai konsep row-tree seperti PO Material") -- "Material per line" dikelompokkan Supplier ->
  // Vendor Produksi (baris memanjang dalam SATU container, bukan kartu grid), klik baris invoice
  // (leaf) untuk membuka rincian warna/roll (dari colorEntries). Checkbox tetap dipakai untuk
  // bulk-select (Set Delivery / Pindahkan ke vendor lain) tanpa ikut membuka rincian.
  // Revisi 2026-09-17 (owner: "belum ada grouping per MRP-nya") -- level "No MRP" TADINYA sengaja
  // dilewati (FilterBar sudah punya filter No. MRP sendiri), tapi owner tetap mau tree 3 tingkat
  // PERSIS PO Material: No MRP -> Supplier -> Vendor Produksi (leaf). FilterBar No. MRP
  // dipertahankan (tetap berguna untuk lompat langsung ke 1 MRP tanpa scroll cari di tree).
  // Dua tabel (owner 2026-11-29): "Belum Set Delivery" (sudah dibayar, belum dikirim supplier) dan "Riwayat" (sudah Set Delivery); masing-masing punya filter sendiri.
  const [shownBelumIds, setShownBelumIds] = useState<Set<string> | null>(null);
  const [shownSudahIds, setShownSudahIds] = useState<Set<string> | null>(null);
  // Download Excel (owner 2026-11-26): popup pilih MRP / yang belum di-set delivery / sesuai filter tabel.
  const [downloadOpen, setDownloadOpen] = useState(false);

  if (!mounted) return null;

  // Item revisi 2026-09-07 (owner: "kenapa sudah status production untuk roll... yang dibuat baru
  // (berdasarkan claim) padahal belum di set delivery"): materialPoFullStatus dihitung PER MaterialPO
  // (`po.id`), bukan per invoice -- SEMUA invoice yang berbagi po.id yang sama ikut "mewarisi" status
  // PALING MAJU di antara SEMUA invoice PO itu (lihat `rank`/`bestIdx` di materialPoFullStatus) PLUS
  // progres produksi keseluruhan PO.
  //
  // Revisi 2026-09-28 (owner-reported, screenshot: 3 baris PV/batch beda dari PO+supplier+vendor
  // yang SAMA, set delivery 1 baris malah bikin 2 baris LAIN ikut kelihatan DELIVERY juga) --
  // fix 2026-09-07 di atas TERNYATA cuma digeser (bukan diselesaikan): hanya digate ke PV pengganti
  // klaim (`i.sourceClaimId`), padahal bug PERSIS SAMA juga kejadian untuk PV BIASA -- 1 PO Material
  // wajar diinvoice bertahap jadi BEBERAPA batch PV (lihat WAITING_INVOICE_PARTIAL), dan tiap batch
  // itu barang fisiknya BENAR-BENAR bisa dikirim/diterima terpisah-pisah (owner: "case pengiriman
  // berbeda dari masing2 batch"). `materialPoFullStatus` yang mengambil status PALING MAJU dari
  // SEMUA invoice ber-po.id sama itulah yang bikin ke-3 baris "ikut" status batch paling maju.
  //
  // Sekarang digeneralisasi: SEMUA baris invoice (bukan cuma yang sourceClaimId) memakai status
  // BATCH ITU SENDIRI selama batch itu belum genuinely masuk produksi (WAITING_INVOICE/INVOICED/
  // PAID/DELIVERY/RECEIVING -- field `RawMaterialInvoice.status` untuk tahap ini murni fisik roll
  // batch itu, tidak pernah "ketularan" batch lain). Begitu batch itu SENDIRI sudah masuk tahap
  // produksi (WAITING_PRODUCTION/PRODUCTION_DONE -- rollnya sudah ikut dipotong), BARU dialihkan ke
  // materialPoFullStatus (status produksi/FG/pengiriman vendor memang genuinely level PO/MRP+warna+
  // lengan, bukan per-batch lagi -- cutting mencampur roll dari batch manapun yang sudah diterima).
  const invoiceOwnStatus: Record<RawMaterialInvoice["status"], MaterialPoFullStatus> = {
    WAITING_INVOICE: "WAITING_INVOICE",
    INVOICED: "INVOICE",
    PAID: "PAID",
    DELIVERY: "DELIVERY",
    RECEIVING: "RECEIVING",
    WAITING_PRODUCTION: "RECEIVING",
    PRODUCTION_DONE: "RECEIVING",
  };
  const flowBatchByCode = new Map(productionBatches.filter((b) => b.codeRoll).map((b) => [b.codeRoll as string, b]));
  const flowShipping = batchShippingMap(deliveryKolis, warehouseReceipts);
  const flowReturned = returnedRollKeys(materialClaimHistory);
  const invoiceRows: TrackingRow[] = invoices.map((i) => {
    const po = materialPOs.find((p) => p.id === i.poId);
    const batchStartedProduction = i.status === "WAITING_PRODUCTION" || i.status === "PRODUCTION_DONE";
    return {
      id: i.id,
      kind: "invoice",
      mrpId: i.mrpId,
      poId: i.poId,
      supplier: i.supplier || "— Belum ada supplier —",
      vendorProduksi: i.destinationVendor,
      roll: i.qtyReady,
      nilai: i.totalBiaya,
      warna: i.colorEntries.map((c) => c.warna).join(", ") || "—",
      entitas: i.entity,
      kodeTransaksi: i.kodeTransaksi,
      tglMrp: mrpDetailFor(i.mrpId, mrpDetails)?.dates.created,
      tglInvoice: i.bookedAt,
      tglPayment: i.paidAt,
      tglDelivery: i.deliveredAt,
      tglReceiving: i.receivedAt,
      tglProduksi: i.productionStart,
      status:
        batchStartedProduction && po
          ? materialPoFullStatus(po, invoices, productionBatches, productionResults, mrpDetails, deliveryKolis, vendorInvoices, maklonPOs)
          : invoiceOwnStatus[i.status],
      ...(() => {
        const f = invoiceFlowStage(i, flowBatchByCode, flowShipping, flowReturned);
        return { flow: f.stage, flowRolls: f.rollsByStage };
      })(),
      invoice: i,
    };
  });

  // Material Tracking sekarang KHUSUS material yang sudah dibayar (Finance) ke atas —
  // "belum dibayar" (materialPO yang belum diinvoice sama sekali, ATAU invoice yang sudah
  // dibuat tapi statusnya masih INVOICED/belum PAID) sengaja tidak ditampilkan di sini, supaya
  // halaman ini fokus ke tracking fisik material yang sudah pasti jadi (dibayar), bukan yang
  // masih dalam proses invoice/approval. Baris "pending" (materialPO belum diinvoice) yang
  // sebelumnya ikut ditampilkan sudah dihapus dari sini.
  const rows: TrackingRow[] = invoiceRows.filter((r) => r.invoice && r.invoice.status !== "INVOICED");

  // Item 1 (feedback batch 2026-09-04): pindah ke vendor lain sekarang dibolehkan SAMPAI tahap
  // PRODUCTION (roll individual yang sudah dipotong tetap dilindungi lewat cap "roll belum
  // dipotong" di TransferMaterialModal, lihat movableRollCountForInvoice) -- begitu status sudah
  // FINISH_GOOD ke atas (barang jadi, bukan roll lagi, lihat materialPoFullStatus), material itu
  // baru benar-benar tidak bisa dipindahkan lagi.
  const TRANSFER_BLOCKED_STATUSES = new Set<MaterialPoFullStatus>(["FINISH_GOOD", "DELIVERED_FROM_VENDOR", "SELESAI"]);
  const canTransfer = (r: TrackingRow) => r.kind === "invoice" && !!r.invoice && !TRANSFER_BLOCKED_STATUSES.has(r.status);
  const needsDelivery = (r: TrackingRow) => !!r.invoice && r.invoice.status === "PAID" && !r.invoice.deliveredAt;

  // Pola PPIC (owner 2026-11-16): pohon No MRP -> Supplier -> Vendor -> PO diganti tabel bersama (kelompok bawaan No. MRP >
  // Supplier), rincian invoice di panel samping, kartu mengikuti filter. Centang baris tetap dipakai untuk Set Delivery dan
  // Pindahkan ke vendor lain.
  const vendorName = (id: string) => VENDOR_PRODUKSI[id]?.name ?? id;
  const uniqSorted = (xs: string[]) => Array.from(new Set(xs.filter(Boolean))).sort((a, b) => a.localeCompare(b, "id-ID", { numeric: true }));
  const bold = (x: React.ReactNode) => <span className="font-semibold">{x}</span>;
  const deliveryLabel = (r: TrackingRow) => (r.invoice && r.invoice.status === "PAID" && !r.invoice.deliveredAt ? "Belum delivery" : "Sudah delivery");
  const arrivalLabel = (r: TrackingRow) => {
    if (!r.invoice) return "—";
    const st = rollArrivalStatus(r.invoice);
    return st === "BELUM" ? "Belum" : st === "PARSIAL" ? "Parsial" : "Lengkap";
  };
  const sortedRows = [...rows].sort((a, b) => b.mrpId.localeCompare(a.mrpId, "id-ID", { numeric: true }));
  // Dua tabel: belum Set Delivery (sudah dibayar, belum dikirim supplier) dan riwayat (sudah Set Delivery).
  const belumRows = sortedRows.filter(needsDelivery);
  const sudahRows = sortedRows.filter((r) => !needsDelivery(r));
  const belumShown = shownBelumIds ? belumRows.filter((r) => shownBelumIds.has(r.id)) : belumRows;
  const sudahShown = shownSudahIds ? sudahRows.filter((r) => shownSudahIds.has(r.id)) : sudahRows;
  // Baris yang lolos filter di kedua tabel (kartu angka dan "Download sesuai filter").
  const shownRows = [...belumShown, ...sudahShown].sort((a, b) => b.mrpId.localeCompare(a.mrpId, "id-ID", { numeric: true }));

  // Warna (owner 2026-11-19): satu invoice bisa memuat beberapa warna. Filter = invoice yang memuat warna itu; kelompok = warna pertama
  // (urut abjad) yang dimuat invoice. Untuk rincian per warna yang tepat, pakai tab Per Roll.
  // Segmen produk (owner 2026-11-20): Dewasa / Kids / Tunik per warna x lengan invoice, dari kategori grup warna MRP.
  // Satu invoice bisa memuat beberapa segmen; filter = invoice yang memuat segmen itu.
  const segOf = segmenProdukLookup(mrpDetails);
  const segList = (r: TrackingRow) =>
    r.invoice ? SEGMEN_PRODUK.filter((s) => r.invoice!.colorEntries.some((c) => segOf(r.mrpId, c.warna, c.lengan) === s)) : [];
  const warnaList = (r: TrackingRow) => (r.invoice ? r.invoice.colorEntries.map((c) => c.warna) : r.warna.split(", ").filter((w) => w && w !== "—"));
  // Tanggal delivery (owner 2026-11-19): label sama dengan kolom Tgl Delivery; urutan terbaru dulu, invoice belum delivery di akhir.
  const delivLabel = (r: TrackingRow) => (r.tglDelivery ? formatDate(r.tglDelivery) : "Belum dikirim");
  // Filter per tabel: opsi dihitung dari baris tabel itu sendiri. Tabel "belum" tidak punya filter Tgl Delivery (semuanya belum dikirim).
  const trackingFiltersFor = (list: TrackingRow[], withDelivery: boolean): FilterDef<TrackingRow>[] => {
    const delivOptions = (() => {
      const first = new Map<string, string>();
      for (const r of list) if (r.tglDelivery) first.set(delivLabel(r), r.tglDelivery);
      const dates = [...first.entries()].sort((a, b) => b[1].localeCompare(a[1])).map(([l]) => l);
      return list.some((r) => !r.tglDelivery) ? [...dates, "Belum dikirim"] : dates;
    })();
    return [
      { label: "No. MRP", options: uniqSorted(list.map((r) => r.mrpId)).reverse(), test: (r, v) => r.mrpId === v },
      { label: "Supplier", options: uniqSorted(list.map((r) => r.supplier)), test: (r, v) => r.supplier === v },
      { label: "Vendor", options: uniqSorted(list.map((r) => vendorName(r.vendorProduksi))), test: (r, v) => vendorName(r.vendorProduksi) === v },
      { label: "No. Invoice", options: uniqSorted(list.map((r) => r.invoice?.noInvoiceVendor ?? "")), test: (r, v) => r.invoice?.noInvoiceVendor === v },
      { label: "No. PO", options: uniqSorted(list.map((r) => r.poId)), test: (r, v) => r.poId === v },
      { label: "Warna", options: uniqSorted(list.flatMap(warnaList)), test: (r, v) => warnaList(r).includes(v) },
      { label: "Segmen", options: SEGMEN_PRODUK.filter((s) => list.some((r) => segList(r).includes(s))), test: (r, v) => (segList(r) as string[]).includes(v) },
      { label: "Entitas", options: uniqSorted(list.map((r) => r.entitas)), test: (r, v) => r.entitas === v },
      { label: "Status", options: uniqSorted(list.map((r) => trackingStatusBadge(r).label)), test: (r, v) => trackingStatusBadge(r).label === v },
      ...(withDelivery ? [{ label: "Tgl Delivery Material", options: delivOptions, test: (r: TrackingRow, v: string) => delivLabel(r) === v }] : []),
      { label: "Roll diterima", options: ["Belum", "Parsial", "Lengkap"], test: (r, v) => arrivalLabel(r) === v },
    ];
  };
  const belumFilters = trackingFiltersFor(belumRows, false);
  const sudahFilters = trackingFiltersFor(sudahRows, true);
  // Kolom bawaan (owner 2026-11-29): No Invoice, No. MRP, Supplier, Vendor, Surat Jalan, Roll, Status, Tgl Delivery Material, lalu tombol Aksi paling kanan; sisanya tersembunyi
  // (menu Kolom). Di tabel "belum" Tgl Delivery selalu kosong, jadi diganti Tgl Bayar (sejak kapan menunggu Set Delivery).
  // Kolom Surat Jalan tidak ada di tabel "belum" (owner 2026-11-29: unggah surat jalan sudah di popup Set Delivery); di Riwayat tetap ada untuk surat jalan yang datang belakangan.
  const buildTrackingColumns = (variant: "belum" | "sudah"): ColumnDef<TrackingRow>[] =>
    trackingColumns
      .filter((c) => !(variant === "belum" && c.key === "sj"))
      .map((c) => (variant === "belum" && c.key === "tglDelivery" ? { ...c, default: false } : variant === "belum" && c.key === "tglBayar" ? { ...c, default: true } : c));
  const trackingColumns: ColumnDef<TrackingRow>[] = [
    { key: "sysadmin", label: "Aksi Sysadmin", default: true, sysadmin: true, render: (r) => (r.invoice ? <SysadminActionsBar compact actions={invoiceDeliveryCorrections(r.invoice)} /> : null) },
    { key: "mrp", label: "No. MRP", default: true, aggregate: aggSame((r) => r.mrpId), render: (r) => <span className="font-mono">{r.mrpId}</span> },
    { key: "supplier", label: "Supplier", default: true, aggregate: aggSame((r) => r.supplier), render: (r) => r.supplier },
    { key: "vendor", label: "Vendor", default: true, aggregate: aggSame((r) => vendorName(r.vendorProduksi)), render: (r) => vendorName(r.vendorProduksi) },
    { key: "po", label: "No PO", default: false, render: (r) => <span className="font-mono" title={r.poId}>{poDisplayNo(r.poId, r.entitas)}</span> },
    {
      // Surat jalan supplier (KNITTO): code roll roll-roll invoice datang dari surat jalan yang diunggah Procurement, bukan diketik vendor.
      key: "sj",
      label: "Surat Jalan",
      default: true,
      render: (r) => {
        const inv = r.invoice;
        // Hanya KNITTO dan MRP W45 ke atas (alur surat jalan mulai W45; MRP lama tetap code roll dari vendor).
        if (!inv || !invoiceUsesSuratJalan(inv.supplier, inv.mrpId)) return <span className="text-text-muted">—</span>;
        const total = inv.colorEntries.reduce((n, c) => n + c.rolls.length, 0);
        const coded = inv.colorEntries.reduce(
          (n, c) => n + c.rolls.filter((_, i) => !!(c.codeRolls?.[i] ?? inv.rollArrivals?.[c.warna + "|" + c.lengan]?.[i]?.codeRoll ?? "").trim()).length,
          0
        );
        const full = total > 0 && coded >= total;
        return (
          <span className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
            <StatusPill tone={full ? "success" : coded > 0 ? "warning" : "neutral"}>
              {full ? "Lengkap" : coded > 0 ? "Sebagian" : "Belum ada"} {coded}/{total}
            </StatusPill>
            {!full && (
              <button onClick={() => setSjInvoice(inv)} className="rounded-md border border-[#A8C5DF] bg-white px-2 py-[3px] font-sans text-[10.5px] font-semibold text-action-primary hover:bg-[#F2F7FC]">
                Upload
              </button>
            )}
          </span>
        );
      },
    },
    { key: "roll", label: "Roll", default: true, align: "right", aggregate: aggSum((r) => r.roll, (n) => bold(n.toLocaleString("id-ID", { maximumFractionDigits: 2 }))), render: (r) => <span className="font-mono">{r.roll}</span> },
    {
      key: "diterima",
      label: "Diterima",
      default: false,
      align: "right",
      aggregate: (list) => {
        const p = list.reduce((acc, r) => {
          const x = r.invoice ? rollArrivalProgress(r.invoice) : { arrived: 0, total: 0 };
          return { arrived: acc.arrived + x.arrived, total: acc.total + x.total };
        }, { arrived: 0, total: 0 });
        return bold(`${p.arrived}/${p.total}`);
      },
      render: (r) => {
        const progress = r.invoice ? rollArrivalProgress(r.invoice) : null;
        return progress && progress.total > 0 ? <span className="font-mono">{progress.arrived}/{progress.total}</span> : <span className="text-text-muted">—</span>;
      },
    },
    { key: "nilai", label: "Nilai", default: false, align: "right", aggregate: aggSum((r) => r.nilai ?? 0, (n) => bold(formatRupiah(n))), render: (r) => <span className="font-mono">{r.nilai != null ? formatRupiah(r.nilai) : "—"}</span> },
    {
      key: "status",
      label: "Status",
      default: true,
      aggregate: aggSame((r) => trackingStatusBadge(r).label, (v) => <StatusPill tone={rows.map(trackingStatusBadge).find((b) => b.label === v)?.tone ?? "neutral"}>{v}</StatusPill>),
      render: (r) => {
        const b = trackingStatusBadge(r);
        // Rincian roll per tahap (owner 2026-11-16): status = tahap paling AWAL, jadi tampilkan juga berapa roll yang sudah lebih maju.
        // Rincian terlihat langsung (owner 2026-11-20): jumlah roll per tahap, supaya jelas roll mana sudah Receiving / Resting / Cutting / Delivery FG.
        const parts = (FLOW_STAGES as readonly string[]).map((st) => [st, r.flowRolls[st as FlowStage] ?? 0] as const).filter(([, n]) => n > 0);
        return (
          <span className="flex items-center gap-1.5 whitespace-nowrap" title={b.title}>
            <StatusPill tone={b.tone}>{b.label}</StatusPill>
            {parts.length > 1 && <span className="font-sans text-[10.5px] text-text-muted">{parts.map(([st, n]) => st + " " + n).join(" · ")}</span>}
          </span>
        );
      },
    },
    { key: "tglInvoice", label: "Tgl Invoice", default: false, render: (r) => formatDate(r.tglInvoice) },
    { key: "tglBayar", label: "Tgl Bayar", default: false, render: (r) => formatDate(r.tglPayment) },
    { key: "tglDelivery", label: "Tgl Delivery Material", default: true, render: (r) => formatDate(r.tglDelivery) },
    { key: "tglTerima", label: "Tgl Terima", default: false, render: (r) => formatDate(r.tglReceiving) },
    { key: "warna", label: "Warna", default: false, aggregate: aggSame((r) => r.warna), render: (r) => r.warna },
    { key: "segmen", label: "Segmen", default: false, aggregate: aggSame((r) => segList(r).join(", ")), render: (r) => segList(r).join(", ") || "—" },
    { key: "entitas", label: "Entitas", default: false, aggregate: aggSame((r) => r.entitas), render: (r) => r.entitas || "—" },
    {
      // Tombol aksi paling kanan (owner 2026-11-29): Set Delivery (invoice yang sudah dibayar dan belum dikirim) membuka popup tanggal + upload surat jalan;
      // Pindahkan = pindah ke vendor lain (dulu lewat kotak centang) untuk invoice yang masih bisa dipindahkan.
      key: "aksi",
      label: "Aksi",
      default: true,
      render: (r) => (
        <span className="flex items-center gap-1.5 whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
          {needsDelivery(r) && (
            <Button onClick={() => setDeliverInvoice(r.invoice!)} variant="primary" size="xs">
              Set Delivery
            </Button>
          )}
          {canTransfer(r) && (
            <Button onClick={() => setTransferInvoice(r.invoice!)} variant="ghost" size="xs" title="Pindahkan roll invoice ini ke vendor produksi lain">
              Pindahkan
            </Button>
          )}
        </span>
      ),
    },
  ];

  function trackingDetail(r: TrackingRow) {
    if (!r.invoice) return null;
    const inv = r.invoice;
    const d = shipmentDates(inv);
    // Status per warna x lengan (owner 2026-11-20): jumlah roll per tahap, supaya terlihat warna mana yang sudah Delivery FG dan mana yang masih tertahan.
    const colorFlow = invoiceColorFlowBreakdown(inv, flowBatchByCode, flowShipping, flowReturned);
    const box = (label: string, value: string, hint?: string) => (
      <div className="rounded-md border border-[#E4E8EE] bg-[#FAFBFC] px-3 py-2">
        <div className="font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">{label}</div>
        <div className="mt-0.5 font-mono text-[12px] font-semibold text-text-primary">{value}</div>
        {hint && <div className="font-sans text-[10.5px] text-text-muted">{hint}</div>}
      </div>
    );
    return (
      <div>
        <div className="mb-2 grid grid-cols-4 gap-2 max-md:grid-cols-1">
          {box("No. invoice supplier", inv.noInvoiceVendor || "—", inv.supplier)}
          {box("Tgl dikirim", d.sent ? formatDate(d.sent) : "Belum di-set delivery")}
          {box("Mulai diterima vendor", d.firstReceived ? formatDate(d.firstReceived) : "Belum ada roll diterima", d.total > 0 ? `${d.arrived}/${d.total} roll sudah diterima` : undefined)}
          {box("Lengkap diterima", d.lastReceived ? formatDate(d.lastReceived) : "Belum lengkap", d.lastReceived ? undefined : d.total > 0 ? `Sisa ${d.total - d.arrived} roll` : undefined)}
        </div>
        <div className="overflow-hidden rounded-md border border-[#E4E8EE] bg-white">
          <div className="grid grid-cols-[1.3fr_0.5fr_0.8fr_2fr_0.9fr] gap-x-2 bg-[#F2F4F7] px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">
            <span>Warna / Lengan</span>
            <span className="text-right">Roll</span>
            <span className="text-right">Diterima vendor</span>
            <span>Status roll</span>
            <span className="text-right">Harga/Roll</span>
          </div>
          {inv.colorEntries.map((c, i) => (
            <div key={i} className="grid grid-cols-[1.3fr_0.5fr_0.8fr_2fr_0.9fr] gap-x-2 border-t border-[#F1F4F7] px-3 py-1.5 font-sans text-[11.5px] text-[#31414F]">
              <span>
                {c.warna} · {c.lengan}
              </span>
              <span className="text-right font-mono">{c.rolls.length}</span>
              <span className="text-right font-mono text-[11px]">{colorArrivalText(inv, c.warna, c.lengan, c.rolls.length)}</span>
              <span className="font-sans text-[11px]">
                {(() => {
                  const by = colorFlow.get(c.warna + "|" + c.lengan) ?? {};
                  const parts = (FLOW_STAGES as readonly string[]).map((st) => [st, by[st as FlowStage] ?? 0] as const).filter(([, n]) => n > 0);
                  return parts.length === 0 ? "—" : parts.map(([st, n]) => st + " " + n).join(" · ");
                })()}
              </span>
              <span className="text-right font-mono">{formatRupiah(c.hargaPerRoll)}</span>
            </div>
          ))}
        </div>
        <RollCodeEditor invoice={inv} />
      </div>
    );
  }

  const activePOs = maklonPOs.filter((p) => p.approved && !p.closedAt && p.qty > 0 && MAKLON_PO_ACTIVE_STATUSES.includes(p.status));
  const activeStatus = (p: MaklonPO) => maklonPoBadgeWithApproval(p, vendorInvoices);
  const activeFilters: FilterDef<MaklonPO>[] = [
    { label: "No. MRP", options: uniqSorted(activePOs.map((p) => p.mrpId)).reverse(), test: (p, v) => p.mrpId === v },
    { label: "Vendor", options: uniqSorted(activePOs.map((p) => vendorName(p.vendorProduksi))), test: (p, v) => vendorName(p.vendorProduksi) === v },
    { label: "Status", options: uniqSorted(activePOs.map((p) => activeStatus(p).label)), test: (p, v) => activeStatus(p).label === v },
  ];
  const activeColumns: ColumnDef<MaklonPO>[] = [
    { key: "mrp", label: "No. MRP", default: true, aggregate: aggSame((p) => p.mrpId), render: (p) => <span className="font-mono">{p.mrpId}</span> },
    { key: "vendor", label: "Vendor", default: true, aggregate: aggSame((p) => vendorName(p.vendorProduksi)), render: (p) => vendorName(p.vendorProduksi) },
    { key: "qty", label: "Qty", default: true, align: "right", aggregate: aggSum((p) => p.qty, (n) => bold(formatPcs(n))), render: (p) => <span className="font-mono">{formatPcs(p.qty)}</span> },
    { key: "nilai", label: "Nilai", default: true, align: "right", aggregate: aggSum((p) => p.amount, (n) => bold(formatRupiah(n))), render: (p) => <span className="font-mono">{formatRupiah(p.amount)}</span> },
    { key: "status", label: "Status", default: true, render: (p) => <StatusPill tone={activeStatus(p).tone}>{activeStatus(p).label}</StatusPill> },
    {
      key: "aksi",
      label: "Aksi",
      default: true,
      render: (p) => (
        <span onClick={(e) => e.stopPropagation()}>
          <Button onClick={() => setWithdrawTarget(p)} variant="danger" size="xs">
            Vendor Berhenti Produksi →
          </Button>
        </span>
      ),
    },
  ];

  // ---- Tab Per Roll (owner 2026-11-16): satu baris per roll kain, status sampai roll dipakai produksi ----
  const allRolls = buildMaterialRolls(
    rows.filter((r) => r.invoice).map((r) => r.invoice!),
    productionBatches,
    deliveryKolis,
    warehouseReceipts
  );
  const shownRolls = shownRollKeys ? allRolls.filter((r) => shownRollKeys.has(r.key)) : allRolls;
  const kgFmt = (n: number) => n.toLocaleString("id-ID", { maximumFractionDigits: 1 });
  const rollFilters: FilterDef<MaterialRollRow>[] = [
    { label: "Status", options: [...MATERIAL_ROLL_STAGES].filter((st) => allRolls.some((r) => r.status === st)), test: (r, v) => r.status === v },
    { label: "No. MRP", options: uniqSorted(allRolls.map((r) => r.mrpId)).reverse(), test: (r, v) => r.mrpId === v },
    { label: "Supplier", options: uniqSorted(allRolls.map((r) => r.supplier)), test: (r, v) => r.supplier === v },
    { label: "Vendor", options: uniqSorted(allRolls.map((r) => vendorName(r.vendorProduksi))), test: (r, v) => vendorName(r.vendorProduksi) === v },
    { label: "Warna", options: uniqSorted(allRolls.map((r) => r.warna)), test: (r, v) => r.warna === v },
    { label: "Segmen", options: SEGMEN_PRODUK.filter((s) => allRolls.some((r) => segOf(r.mrpId, r.warna, r.lengan) === s)), test: (r, v) => segOf(r.mrpId, r.warna, r.lengan) === v },
    { label: "Lengan", options: ["PENDEK", "PANJANG"], test: (r, v) => r.lengan === v },
    { label: "Invoice", options: uniqSorted(allRolls.map((r) => r.noInvoice)), test: (r, v) => r.noInvoice === v },
  ];
  const rollColumns: ColumnDef<MaterialRollRow>[] = [
    { key: "mrp", label: "No. MRP", default: true, aggregate: aggSame((r) => r.mrpId), render: (r) => <span className="font-mono">{r.mrpId}</span> },
    { key: "supplier", label: "Supplier", default: true, aggregate: aggSame((r) => r.supplier), render: (r) => r.supplier },
    { key: "vendor", label: "Vendor", default: true, aggregate: aggSame((r) => vendorName(r.vendorProduksi)), render: (r) => vendorName(r.vendorProduksi) },
    { key: "warna", label: "Warna", default: true, aggregate: aggSame((r) => r.warna), render: (r) => r.warna },
    { key: "segmen", label: "Segmen", default: true, aggregate: aggSame((r) => segOf(r.mrpId, r.warna, r.lengan)), render: (r) => segOf(r.mrpId, r.warna, r.lengan) },
    { key: "lengan", label: "Lengan", default: true, aggregate: aggSame((r) => r.lengan), render: (r) => (r.lengan === "PENDEK" ? "PDK" : "PJG") },
    { key: "invoice", label: "Invoice", default: false, aggregate: aggSame((r) => r.noInvoice), render: (r) => <span className="font-mono">{r.noInvoice || "—"}</span> },
    { key: "po", label: "No PO", default: false, render: (r) => <span className="font-mono" title={r.poId}>{poDisplayNo(r.poId, r.entitas)}</span> },
    { key: "kotor", label: "Berat kotor (kg)", default: true, align: "right", aggregate: aggSum((r) => r.beratKotor, (n) => bold(kgFmt(n))), render: (r) => <span className="font-mono">{kgFmt(r.beratKotor)}</span> },
    { key: "bersih", label: "Berat bersih (kg)", default: true, align: "right", aggregate: aggSum((r) => r.beratBersih ?? 0, (n) => bold(kgFmt(n))), render: (r) => <span className="font-mono">{r.beratBersih != null ? kgFmt(r.beratBersih) : <span className="text-text-muted">—</span>}</span> },
    {
      key: "status",
      label: "Status",
      default: true,
      aggregate: aggSame((r) => r.status, (v) => <StatusPill tone={flowTone(v)}>{v}</StatusPill>),
      render: (r) => (
        <span title={r.tahapProduksi ? `Tahap produksi: ${r.tahapProduksi}` : undefined}>
          <StatusPill tone={flowTone(r.status)}>{r.status}</StatusPill>
        </span>
      ),
    },
    { key: "tahap", label: "Tahap produksi", default: false, aggregate: aggSame((r) => r.tahapProduksi ?? ""), render: (r) => r.tahapProduksi ?? <span className="text-text-muted">—</span> },
    { key: "tglBayar", label: "Tgl Bayar", default: false, render: (r) => formatDate(r.paidAt) },
    { key: "tglDelivery", label: "Tgl Delivery Material", default: true, render: (r) => formatDate(r.deliveryAt) },
    { key: "tglGr", label: "Tgl GR", default: true, render: (r) => formatDate(r.grAt) },
    { key: "tglResting", label: "Tgl Resting", default: true, render: (r) => formatDate(r.restingAt) },
    { key: "tglCutting", label: "Tgl Cutting", default: false, render: (r) => formatDate(r.cuttingAt) },
  ];

  // ---- Download Excel (owner 2026-11-26) ----
  const suratJalanStatus = (inv: RawMaterialInvoice): string => {
    if (!invoiceUsesSuratJalan(inv.supplier, inv.mrpId)) return "—";
    const total = inv.colorEntries.reduce((n, c) => n + c.rolls.length, 0);
    const coded = inv.colorEntries.reduce((n, c) => n + c.rolls.filter((_, i) => !!(c.codeRolls?.[i] ?? inv.rollArrivals?.[c.warna + "|" + c.lengan]?.[i]?.codeRoll ?? "").trim()).length, 0);
    return total > 0 && coded >= total ? "Lengkap" : coded > 0 ? "Sebagian" : "Belum ada";
  };
  // "Sesuai filter tabel": di tab Per Roll yang diikuti adalah filter tabel roll itu (hanya roll yang tampil), di tab lain filter tabel Material.
  const rollTabFilter = (scope: MtDownloadScope) => scope.mode === "filter" && tab === "roll";
  const exportRowsFor = (scope: MtDownloadScope): TrackingRow[] => {
    if (rollTabFilter(scope)) {
      const ids = new Set(shownRolls.map((r) => r.invoiceId));
      return sortedRows.filter((r) => ids.has(r.id));
    }
    if (scope.mode === "filter") return shownRows;
    if (scope.mode === "belum") return sortedRows.filter((r) => deliveryLabel(r) === "Belum delivery");
    const mrps = new Set(scope.mrpIds);
    return sortedRows.filter((r) => mrps.has(r.mrpId) && (!scope.onlyBelumDelivery || deliveryLabel(r) === "Belum delivery"));
  };
  const rollsOfRows = (list: TrackingRow[], scope: MtDownloadScope) => {
    if (rollTabFilter(scope)) return shownRolls;
    const ids = new Set(list.map((r) => r.id));
    return allRolls.filter((r) => ids.has(r.invoiceId));
  };
  const downloadPreview = (scope: MtDownloadScope) => {
    const list = exportRowsFor(scope);
    if (rollTabFilter(scope)) return { invoices: list.length, rolls: shownRolls.length };
    return { invoices: list.length, rolls: list.reduce((s, r) => s + r.roll, 0) };
  };
  const downloadMrpOptions: MtDownloadMrpOption[] = (() => {
    const by = new Map<string, MtDownloadMrpOption>();
    for (const r of sortedRows) {
      const cur = by.get(r.mrpId) ?? { mrpId: r.mrpId, invoices: 0, rolls: 0, belumDelivery: 0 };
      cur.invoices += 1;
      cur.rolls += r.roll;
      if (deliveryLabel(r) === "Belum delivery") cur.belumDelivery += 1;
      by.set(r.mrpId, cur);
    }
    return Array.from(by.values()).sort((a, b) => b.mrpId.localeCompare(a.mrpId, "id-ID", { numeric: true }));
  })();
  async function runDownload(scope: MtDownloadScope) {
    const list = exportRowsFor(scope);
    const scopeLabel =
      scope.mode === "filter"
        ? "Sesuai filter tabel"
        : scope.mode === "belum"
          ? "Belum di-set delivery (semua MRP)"
          : `MRP ${scope.mrpIds.slice().sort((a, b) => a.localeCompare(b, "id-ID", { numeric: true })).join(", ")}${scope.onlyBelumDelivery ? " · hanya belum di-set delivery" : ""}`;
    const invoiceExport: MaterialTrackingExportInvoice[] = list
      .filter((r) => r.invoice)
      .map((r) => {
        const inv = r.invoice!;
        const progress = rollArrivalProgress(inv);
        const d = shipmentDates(inv);
        const parts = (FLOW_STAGES as readonly string[]).map((st) => [st, r.flowRolls[st as FlowStage] ?? 0] as const).filter(([, n]) => n > 0);
        return {
          mrpId: r.mrpId,
          supplier: r.supplier,
          vendorProduksi: r.vendorProduksi,
          noInvoice: inv.noInvoiceVendor || "",
          noPo: poDisplayNo(r.poId, r.entitas),
          entitas: r.entitas,
          kodeTransaksi: r.kodeTransaksi ?? "",
          warna: r.warna,
          roll: r.roll,
          rollDiterima: progress.arrived,
          rollTotal: progress.total,
          nilai: r.nilai ?? 0,
          status: trackingStatusBadge(r).label,
          statusRoll: parts.map(([st, n]) => st + " " + n).join(" · "),
          sudahDelivery: deliveryLabel(r) === "Sudah delivery",
          tglInvoice: r.tglInvoice,
          tglBayar: r.tglPayment,
          tglDelivery: r.tglDelivery,
          tglTerimaPertama: d.firstReceived,
          tglLengkapDiterima: d.lastReceived,
          suratJalan: suratJalanStatus(inv),
          invoiceId: inv.id,
        };
      });
    const rollExport: MaterialTrackingExportRoll[] = rollsOfRows(list, scope).map((r) => ({
      mrpId: r.mrpId,
      supplier: r.supplier,
      vendorProduksi: r.vendorProduksi,
      warna: r.warna,
      lengan: r.lengan,
      noInvoice: r.noInvoice,
      noPo: poDisplayNo(r.poId, r.entitas),
      codeRoll: r.codeRoll,
      noRoll: r.no,
      beratKotor: r.beratKotor,
      beratBersih: r.beratBersih,
      status: r.status,
      tahapProduksi: r.tahapProduksi,
      tglBayar: r.paidAt,
      tglDelivery: r.deliveryAt,
      tglGr: r.grAt,
      tglResting: r.restingAt,
      tglCutting: r.cuttingAt,
      invoiceId: r.invoiceId,
    }));
    await exportMaterialTrackingExcel(invoiceExport, rollExport, scopeLabel, vendorName);
  }
  const downloadButton = (
    <Button onClick={() => setDownloadOpen(true)} variant="muted" size="xs" title="Download Material Tracking ke Excel: pilih MRP, yang belum di-set delivery, atau sesuai filter">
      Download Excel
    </Button>
  );

  const arrivedTotals = shownRows.reduce(
    (acc, r) => {
      const x = r.invoice ? rollArrivalProgress(r.invoice) : { arrived: 0, total: 0 };
      return { arrived: acc.arrived + x.arrived, total: acc.total + x.total };
    },
    { arrived: 0, total: 0 }
  );

  return (
    <AppShell
      role="procurement"
      activeHref="/procurement/material-tracking"
      breadcrumb={["Dashboard", "Material Tracking"]}
      title="Material tracking"
      subtitle={`${rows.length} baris material — invoice yang sudah dibayar Finance ke atas`}
    >
      <Tabs
        items={[
          { key: "material", label: "Material", badge: belumRows.length },
          { key: "roll", label: "Per Roll" },
          { key: "produksi-aktif", label: "PO Produksi aktif" },
        ]}
        active={tab}
        onChange={(k) => setTab(k as "material" | "roll" | "produksi-aktif")}
      />

      {tab === "material" && (
        <div className="grid grid-cols-4 gap-3 max-lg:grid-cols-2">
          <KpiCard label="Belum Set Delivery" value={belumShown.length} sub={`${belumShown.reduce((s, r) => s + r.roll, 0).toLocaleString("id-ID", { maximumFractionDigits: 2 })} roll sudah dibayar, belum dikirim`} accent="orange" />
          <KpiCard label="Roll diterima vendor" value={`${arrivedTotals.arrived}/${arrivedTotals.total}`} sub="baris yang tampil" accent="purple" />
          <KpiCard label="Total roll" value={shownRows.reduce((s, r) => s + r.roll, 0).toLocaleString("id-ID", { maximumFractionDigits: 2 })} sub="baris yang tampil" accent="blue" />
          <KpiCard label="Total nilai" value={formatRupiah(shownRows.reduce((s, r) => s + (r.nilai ?? 0), 0))} valueClassName="text-[20px]" sub="baris yang tampil" accent="teal" />
        </div>
      )}

      {tab === "material" && (
        <DataTable<TrackingRow>
          title="Belum Set Delivery"
          subtitle="Sudah dibayar Finance, belum dikirim supplier. Klik Set Delivery di kanan untuk mengisi tanggal dan mengunggah surat jalan."
          headerActions={downloadButton}
          columns={buildTrackingColumns("belum")}
          rows={belumRows}
          keyOf={(r) => r.id}
          firstColumnLabel="No Invoice"
          firstColumnRender={(r) => (
            // Nomor invoice supplier (owner 2026-11-19, menggantikan No PO); nomor PO ada di tooltip dan kolom opsional "No PO".
            <span className="font-mono font-medium" title={"PO " + poDisplayNo(r.poId, r.entitas)}>{r.invoice?.noInvoiceVendor || r.invoice?.id || poDisplayNo(r.poId, r.entitas)}</span>
          )}
          filterDefs={belumFilters}
          defaultGroupBy={["No. MRP", "Supplier"]}
          search={{ placeholder: "Cari no invoice, PO, MRP, supplier, vendor…", getText: (r) => `${r.poId} ${r.invoice?.noInvoiceVendor ?? ""} ${r.mrpId} ${r.supplier} ${vendorName(r.vendorProduksi)} ${r.warna} ${trackingStatusBadge(r).label}` }}
          renderExpanded={(r) => trackingDetail(r)}
          onFilteredRows={(list) => setShownBelumIds(new Set(list.map((r) => r.id)))}
          emptyText="Semua invoice yang sudah dibayar sudah di-Set Delivery."
          nowrap
        />
      )}

      {tab === "material" && (
        <DataTable<TrackingRow>
          title="Riwayat Material (sudah Set Delivery)"
          subtitle="Invoice yang sudah dikirim supplier, lengkap dengan status roll sampai produksi dan pengiriman."
          headerActions={downloadButton}
          columns={buildTrackingColumns("sudah")}
          rows={sudahRows}
          keyOf={(r) => r.id}
          firstColumnLabel="No Invoice"
          firstColumnRender={(r) => (
            <span className="font-mono font-medium" title={"PO " + poDisplayNo(r.poId, r.entitas)}>{r.invoice?.noInvoiceVendor || r.invoice?.id || poDisplayNo(r.poId, r.entitas)}</span>
          )}
          filterDefs={sudahFilters}
          defaultGroupBy={["No. MRP", "Supplier"]}
          search={{ placeholder: "Cari no invoice, PO, MRP, supplier, vendor…", getText: (r) => `${r.poId} ${r.invoice?.noInvoiceVendor ?? ""} ${r.mrpId} ${r.supplier} ${vendorName(r.vendorProduksi)} ${r.warna} ${trackingStatusBadge(r).label}` }}
          renderExpanded={(r) => trackingDetail(r)}
          onFilteredRows={(list) => setShownSudahIds(new Set(list.map((r) => r.id)))}
          emptyText="Belum ada invoice yang di-Set Delivery."
          nowrap
        />
      )}

      {tab === "roll" && (
        <div className="grid grid-cols-4 gap-3 max-lg:grid-cols-2">
          {(
            [
              { key: "bayar", label: "PV Material dan Paid", sub: "belum Delivery Material", stages: ["PV Material", "Paid"], accent: "orange" },
              { key: "kirim", label: "Delivery Material", sub: "belum Receiving Material", stages: ["Delivery Material"], accent: "blue" },
              { key: "terima", label: "Receiving Material", sub: "belum Resting", stages: ["Receiving Material"], accent: "purple" },
              { key: "prod", label: "Produksi s/d GR DC", sub: "Resting sampai GR DC", stages: ["Resting", "Cutting", "Finish Good", "Done FG", "Packing", "Delivery FG", "GR DC"], accent: "teal" },
            ] as const
          ).map((c) => {
            const list = shownRolls.filter((r) => (c.stages as readonly string[]).includes(r.status));
            return (
              <KpiCard
                key={c.key}
                label={c.label}
                value={list.length}
                sub={`${c.sub} · ${kgFmt(list.reduce((s, r) => s + r.beratKotor, 0))} kg`}
                accent={c.accent}
                active={rollPreset.card === c.key}
                onClick={() =>
                  setRollPreset((p) =>
                    p.card === c.key
                      ? { nonce: p.nonce + 1, filters: {} as Record<string, string[]>, card: "" }
                      : { nonce: p.nonce + 1, filters: { Status: c.stages.filter((st) => allRolls.some((r) => r.status === st)) as string[] }, card: c.key }
                  )
                }
              />
            );
          })}
        </div>
      )}

      {tab === "roll" && (
        <DataTable<MaterialRollRow>
          title="Material per roll"
          subtitle="Satu baris per roll kain, dari dibayar sampai dipakai produksi"
          headerActions={downloadButton}
          columns={rollColumns}
          rows={allRolls}
          keyOf={(r) => r.key}
          firstColumnLabel="Code Roll"
          firstColumnRender={(r) => (r.codeRoll ? <span className="font-mono font-medium">{r.codeRoll}</span> : <span className="font-mono text-text-muted">roll {r.no}</span>)}
          filterDefs={rollFilters}
          filterPreset={rollPreset}
          defaultGroupBy={["No. MRP", "Supplier"]}
          search={{ placeholder: "Cari code roll, invoice, MRP, supplier, vendor, warna…", getText: (r) => `${r.codeRoll} ${r.noInvoice} ${r.poId} ${r.mrpId} ${r.supplier} ${vendorName(r.vendorProduksi)} ${r.warna} ${r.status}` }}
          onFilteredRows={(list) => setShownRollKeys(new Set(list.map((r) => r.key)))}
          emptyText="Belum ada roll untuk filter ini."
        />
      )}

      {tab === "produksi-aktif" && (
        <DataTable<MaklonPO>
          title="PO Produksi aktif"
          subtitle="Vendor tiba-tiba berhenti mid-produksi? Pindahkan sisa pekerjaannya (bahan mentah + WIP belum Finish Good) ke vendor lain sekaligus."
          columns={activeColumns}
          rows={activePOs}
          keyOf={(p) => p.id}
          firstColumnLabel="No PO"
          firstColumnRender={(p) => <span className="font-mono font-medium">{p.id}</span>}
          filterDefs={activeFilters}
          defaultGroupBy={["No. MRP"]}
          search={{ placeholder: "Cari no PO, MRP, vendor…", getText: (p) => `${p.id} ${p.mrpId} ${vendorName(p.vendorProduksi)}` }}
          emptyText="Tidak ada PO Produksi aktif."
          nowrap
        />
      )}

      {withdrawTarget && (
        <WithdrawVendorModal
          mrpId={withdrawTarget.mrpId}
          fromVendorName={VENDOR_PRODUKSI[withdrawTarget.vendorProduksi]?.name ?? withdrawTarget.vendorProduksi}
          qty={withdrawTarget.qty}
          amount={withdrawTarget.amount}
          otherVendors={Object.entries(VENDOR_PRODUKSI)
            .filter(([id]) => id !== withdrawTarget.vendorProduksi)
            .map(([id, v]) => ({ id, name: v.name }))}
          onConfirm={(toVendor) => withdrawVendorProduction(withdrawTarget.mrpId, withdrawTarget.vendorProduksi, toVendor)}
          onClose={() => setWithdrawTarget(null)}
        />
      )}

      {sjInvoice && <SuratJalanModal invoice={sjInvoice} onClose={() => setSjInvoice(null)} />}

      {downloadOpen && <MaterialTrackingDownloadDialog mrpOptions={downloadMrpOptions} previewFor={downloadPreview} onDownload={runDownload} onClose={() => setDownloadOpen(false)} />}

      {deliverInvoice && <SetDeliveryInvoiceModal invoice={deliverInvoice} onClose={() => setDeliverInvoice(null)} />}

      {transferInvoice && (
        <TransferMaterialModal
          // Item 2 (feedback batch 2026-09-10): 1 baris per (invoice, warna, lengan) -- bukan lagi
          // 1 baris per invoice dengan warna digabung jadi 1 string -- supaya user bisa pilih
          // pindahkan 1 warna saja dari invoice multi-warna, dengan cap "roll belum dipotong"
          // sendiri per warna (movableRollCountForInvoiceColor).
          items={[transferInvoice].flatMap((i) =>
            i.colorEntries.map(
              (c): TransferCandidate => ({
                id: `${i.id}|${c.warna}|${c.lengan}`,
                invoiceId: i.id,
                mrpId: i.mrpId,
                poId: i.poId,
                warna: c.warna,
                lengan: c.lengan,
                qtyReady: movableRollCountForInvoiceColor(i, productionBatches, c.warna, c.lengan),
              })
            ).filter((c) => c.qtyReady > 0)
          )}
          vendors={Object.keys(VENDOR_PRODUKSI).map((v) => ({ id: v, name: VENDOR_PRODUKSI[v].name }))}
          onCancel={() => setTransferInvoice(null)}
          onConfirm={(toVendor, items, deliveryDate) => {
            transferMaterial(items, toVendor, deliveryDate);
            setTransferInvoice(null);
          }}
        />
      )}
    </AppShell>
  );
}
