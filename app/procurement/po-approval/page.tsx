"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AppShell } from "@/components/shell/app-shell";
import { StatusPill } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { Tabs } from "@/components/ui/tabs";
import { VendorSwitchModal } from "@/components/mrp/vendor-switch-modal";
import { MaklonPoWarnaLenganTable } from "@/components/mrp/maklon-po-warna-lengan-table";
import { DataTable, aggSame, aggSum, type ColumnDef, type FilterDef } from "@/components/mrp/data-table";
import { SidePanel } from "@/components/ui/side-panel";
import { KpiCard } from "@/components/ui/kpi-card";
import type { PillTone } from "@/components/ui/status-pill";
import { useMrpStore } from "@/lib/mrp/store";
import { aduanRowsOfPo } from "@/lib/mrp/exportPoExcel";
import {
  aduanRowsForVendor,
  formatDate,
  formatPcs,
  formatRupiah,
  hargaKainRate,
  hargaKerahMansetRateInfo,
  hargaRibRateInfo,
  hasRoundedRollPendingRevert,
  hasUnroundedFractionalRoll,
  inferMaterialKategori,
  MATERIAL_KATEGORI_URUTAN,
  invoiceAwaitingPayment,
  maklonPoDisplayStatus,
  maklonPoDeliveryProgress,
  maklonPoInvoiceLockedBy,
  maklonRateExplanation,
  poDisplayNo,
  materialGroupsByWarna,
  materialRateExplanation,
  materialSupplierNamesForWarna,
  mrpDetailFor,
  summarizeRateSources,
  vendorProduksiRows,
} from "@/lib/mrp/derive";
import { countMaterialRowsWithoutSupplierForMrp, countPoInProgress, pendingMarker } from "@/lib/shell/badges";
import { PoApprovalQueue } from "@/components/mrp/po-approval-queue";
import { useMaklonFollowSync } from "@/components/mrp/use-maklon-follow-sync";
import { SysadminActionsBar } from "@/components/sysadmin/correction-dialog";
import { useSysadminMode } from "@/lib/shell/use-sysadmin-mode";
import { sysadminSwitchAduanVendorAction } from "@/lib/mrp/sysadminActions";
import { maklonPoCorrections, materialPoCorrections } from "@/components/sysadmin/procurement-corrections";
import { PoDownloadModal, type PoDownloadRequest } from "@/components/procurement/po-download-modal";
import { ROLL_KG_ESTIMATE, VENDOR_PRODUKSI } from "@/lib/mrp/seed";
import type { MaklonPO, MaterialPO, RawMaterialInvoice, VendorInvoice } from "@/lib/mrp/types";
import { poEntitasFinalized } from "@/lib/mrp/poApproval";

/** Badge kecil "Standar"/"PKS"/"Estimasi" di sebelah nilai Rupiah — hover untuk lihat rincian
 *  per lengan/warna (kenapa dapat harga itu, tonase/kapasitas berapa). Dipakai di 3 tempat:
 *  preview "Est. biaya" vendor produksi, kolom "Nilai" tabel PO Material, kolom "Nilai" tabel
 *  PO Vendor Produksi — semua bersumber dari fungsi yang sama di lib/mrp/derive.ts supaya label
 *  selalu konsisten dengan angka yang benar-benar dipakai. */
function RateBadge({ explanation }: { explanation: { sources: ("PKS" | "Standar" | "Estimasi")[]; lines: string[] } }) {
  if (explanation.lines.length === 0) return null;
  const summary = summarizeRateSources(explanation.sources);
  return (
    <span title={explanation.lines.join("\n")}>
      <StatusPill tone={summary.tone}>{summary.label}</StatusPill>
    </span>
  );
}

// Tint latar per jenis bahan di tabel Material (owner 2026-09-18: "ada pemisah" antara kg/Rp Rib,
// Kerah, Manset) -- dipasangkan ke kolom kg-nya SENDIRI dan kolom Est.(Rp)-nya supaya kelihatan
// jelas 1 pasang, TIDAK dipakai untuk kolom Roll/Est. Kain (warna default, dianggap "kolom utama").
const MATERIAL_GROUP_BG = { rib: "bg-[#F5F8FF]", kerah: "bg-[#F5FBF7]", manset: "bg-[#FFF8F0]" };

// Tabel PO (owner 2026-12-04): tombol Aksi hijau berlatar putih dengan ukuran sama, saat disorot terisi hijau.
const DOWNLOAD_BTN =
  "h-[26px] w-[128px] whitespace-nowrap border-[#16A34A] py-0 text-[#16A34A] hover:border-[#16A34A] hover:bg-[#16A34A] hover:text-white disabled:hover:bg-white disabled:hover:text-[#16A34A]";

// Status tabel PO (owner 2026-12-04): cukup tahu sudah di-approve atau belum, dan sudah dibayar atau belum. Hanya tampilan halaman ini;
// status tahapan di halaman lain (materialPoFullStatus, maklonPoBadgeWithApproval) tidak diubah. Urutan kunci = urutan di baris kelompok.
const STATUS_TONE: Record<string, PillTone> = {
  "Belum Approve": "danger",
  "Sudah Approve": "warning",
  "Sudah Dibayar": "success",
  Dipindahkan: "neutral",
};

/** Sudah Dibayar = semua roll PO sudah ada Paying Voucher dan tidak satu pun yang masih menunggu bayar (termasuk yang diantar sebelum lunas). */
function materialPoPayStatus(po: MaterialPO, poInvoices: RawMaterialInvoice[]): string {
  const lunas = poInvoices.length > 0 && po.invoicedRolls >= po.rollCount - 1e-6 && poInvoices.every((i) => i.status !== "WAITING_INVOICE" && !invoiceAwaitingPayment(i));
  if (lunas) return "Sudah Dibayar";
  return po.approved ? "Sudah Approve" : "Belum Approve";
}

/** Sudah Dibayar = status "FULLY PAID" yang sudah dipakai halaman lain (semua invoice vendor MRP + vendor itu lunas sesudah pengiriman). */
function maklonPoPayStatus(po: MaklonPO, vendorInvoices: VendorInvoice[]): string {
  if (po.qty === 0) return "Dipindahkan";
  if (maklonPoDisplayStatus(po, vendorInvoices) === "FULLY_PAID") return "Sudah Dibayar";
  return po.approved ? "Sudah Approve" : "Belum Approve";
}

function statusPill(label: string, text: string = label) {
  return (
    <StatusPill key={label} tone={STATUS_TONE[label] ?? "neutral"} className="w-[128px] justify-center whitespace-nowrap border border-current/40">
      {text}
    </StatusPill>
  );
}

/** Isi kolom Status di baris kelompok: semua status di dalamnya terlihat tanpa membuka kelompok, satu status satu baris (jumlah PO ditulis kalau lebih dari satu status). */
function statusTally<T>(labelOf: (row: T) => string) {
  return function StatusTally(rows: T[]) {
    const counts = new Map<string, number>();
    for (const r of rows) counts.set(labelOf(r), (counts.get(labelOf(r)) ?? 0) + 1);
    const order = Object.keys(STATUS_TONE);
    const entries = Array.from(counts).sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
    return (
      <span className="inline-flex flex-col items-center gap-1 align-middle">
        {entries.map(([label, n]) => statusPill(label, entries.length > 1 ? `${n} ${label}` : label))}
      </span>
    );
  };
}

export default function PoApprovalPage() {
  useMaklonFollowSync();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const materialPOs = useMrpStore((s) => s.materialPOs);
  const maklonPOs = useMrpStore((s) => s.maklonPOs);
  const invoices = useMrpStore((s) => s.invoices);
  const deliveryKolis = useMrpStore((s) => s.deliveryKolis);
  const vendorInvoices = useMrpStore((s) => s.vendorInvoices);
  const maklonInvoices = useMrpStore((s) => s.maklonInvoices);
  const switchAduanVendorByRoll = useMrpStore((s) => s.switchAduanVendorByRoll);
  const sysadminMode = useSysadminMode();
  const refreshStore = useMrpStore((s) => s.refresh);
  const assignMaterialSupplier = useMrpStore((s) => s.assignMaterialSupplier);
  const sendPoToFinance = useMrpStore((s) => s.sendPoToFinance);
  const roundMaterialPoRollCounts = useMrpStore((s) => s.roundMaterialPoRollCounts);
  const revertMaterialPoRollRounding = useMrpStore((s) => s.revertMaterialPoRollRounding);
  const hargaKain = useMrpStore((s) => s.hargaKain);
  const hargaKainPks = useMrpStore((s) => s.hargaKainPks);
  const hargaMaklon = useMrpStore((s) => s.hargaMaklon);
  const vendorProduksiList = useMrpStore((s) => s.vendorProduksiList);
  const hargaRib = useMrpStore((s) => s.hargaRib);
  const hargaKerahManset = useMrpStore((s) => s.hargaKerahManset);
  const kerahMansetSettings = useMrpStore((s) => s.kerahMansetSettings);

  const [selectedId, setSelectedId] = useState<string>("");
  // Popup pilihan format download PO (PDF / Excel) -- lihat PoDownloadModal.
  const [downloadReq, setDownloadReq] = useState<PoDownloadRequest | null>(null);
  const [drillVendor, setDrillVendor] = useState<string | null>(null);
  // Revisi 2026-09-17 (owner: "buatkan tab halaman terpisah seperti di Paying Voucher") -- Material
  // (assign supplier kain + histori PO Material) dan Produksi (assign vendor produksi maklon +
  // histori PO Vendor Produksi) dipisah jadi sub-tab, pola sama seperti Tabs di /raw-material.
  // Selector "— pilih MRP —" & tombol "Kirim PO ke Finance" tetap di luar tab (dipakai bareng oleh
  // keduanya -- 1x kirim PO mencakup material & vendor produksi sekaligus, bukan 2 aksi terpisah).
  // Revisi 2026-09-28 (owner: "hilangkan menu Approval PO terpisah, approve langsung di sini, tapi
  // tetap kelihatan siapa2 sudah approve") -- tab "Approval PO Saya" (Level 2) DIGABUNG ke halaman
  // "Purchase Order" ini (dulu halaman/menu terpisah `/procurement/approval-po`, sudah dihapus) --
  // reuse PoApprovalQueue APA ADANYA (approve/reject/resubmit/ApprovalChain, semua logic-nya tidak
  // berubah), cuma dipindah jadi tab ketiga di sini supaya Procurement tidak perlu pindah menu.
  type PoApprovalTab = "material" | "produksi" | "approval";
  const [tab, setTab] = useState<PoApprovalTab>("material");
  // Owner 2026-09-16: tabel Material dikelompokkan per kategori kain + checkbox bulk-assign
  // supplier untuk banyak warna sekaligus. State ini di-reset di onChange dropdown MRP di bawah
  // (bukan useEffect, supaya tidak melanggar react-hooks/set-state-in-effect) supaya centangan/
  // filter MRP sebelumnya tidak "nempel" ke MRP lain yang baru dipilih.
  const [materialKategoriFilter, setMaterialKategoriFilter] = useState<string>("");
  const [selectedWarna, setSelectedWarna] = useState<Set<string>>(new Set());
  const [bulkSupplier, setBulkSupplier] = useState<string>("");
  // Pola PPIC (owner 2026-11-16): panel "Buat PO", kartu mengikuti filter, filter dari kartu.
  const [buatPoOpen, setBuatPoOpen] = useState(false);
  const [shownMaterialIds, setShownMaterialIds] = useState<Set<string> | null>(null);
  const [shownMaklonIds, setShownMaklonIds] = useState<Set<string> | null>(null);
  const [poPreset, setPoPreset] = useState<{ nonce: number; filters: Record<string, string[]>; card: string }>({ nonce: 0, filters: {}, card: "" });

  // MRP baru bisa dibuatkan PO setelah disetujui SCM (lihat approvePpicMrp di lib/mrp/store.ts) —
  // ini gerbang yang sengaja ditambahkan supaya PPIC tidak langsung "tembus" ke Procurement tanpa
  // direview atasan dulu.
  const selectable = mrpDetails.filter((d) => !d.poSent && d.ppicApproval === "PPIC_APPROVED");
  const awaitingScm = mrpDetails.filter((d) => !d.poSent && d.ppicApproval === "WAITING_PPIC_APPROVAL").length;

  useEffect(() => {
    if (!selectedId && selectable.length > 0) setSelectedId(selectable[0].mrp.id);
  }, [selectable, selectedId]);

  if (!mounted) return null;

  const detail = mrpDetails.find((d) => d.mrp.id === selectedId && !d.poSent);
  const vendorRows = detail ? vendorProduksiRows(detail, hargaMaklon, vendorProduksiList) : [];
  // Baris qtyRoll 0 = kombinasi warna+lengan placeholder (tidak ada yang dipesan) -- jangan ikut
  // dihitung "outstanding" gara-gara belum ada vendor untuk warna yang memang kosong.
  // Revisi 2026-09-18 (owner: "tetap bisa ajukan PO meskipun ada beberapa warna yang belum
  // dipilih suppliernya"): dulu "Kirim PO ke Finance" diblokir TOTAL sampai SEMUA warna assigned
  // (allMaterialAssigned, all-or-nothing) -- sekarang tombol aktif begitu ADA MINIMAL 1 warna
  // yang siap (sudah pilih vendor material & belum pernah dikirim), sisanya yang belum siap tetap
  // outstanding dan bisa dikirim menyusul kapan saja tanpa perlu MRP ini dipilih ulang dari awal
  // (lihat sentToPoAt, sendPoToFinanceAction — MRP TIDAK hilang dari "MRP tanpa PO" sampai semua
  // warna tuntas terkirim).
  const outstandingMaterialRows = detail ? detail.materialRows.filter((m) => m.qtyRoll > 0 && !m.sentToPoAt) : [];
  // Tahap 3 skema FOB (migration 0058/0059) -- grup catProd "FOB" TIDAK PUNYA MaterialRow sama
  // sekali (tidak butuh vendor material), jadi "siap dikirim"-nya dicek terpisah lewat lenganGroups
  // langsung: ada pemesanan (totalQty>0) & belum pernah terkirim (sentToPoAt kosong). Tombol "Kirim
  // PO ke Finance" harus tetap aktif kalau MRP ini murni/sebagian FOB, walau tidak ada satu pun
  // warna CMT yang sudah dipilih vendor materialnya.
  const pendingFobGroups = detail ? detail.lenganGroups.filter((g) => g.catProd === "FOB" && g.totalQty > 0 && !g.sentToPoAt) : [];
  const hasSendableMaterial = outstandingMaterialRows.some((m) => m.supplier) || pendingFobGroups.length > 0;

  // Dulu cuma menampilkan status WAITING_APPROVAL — begitu Finance approve, row (dan tombol
  // Download PO-nya) hilang dari tabel, padahal Procurement justru BUTUH download PDF-nya
  // SETELAH disetujui (untuk dikirim ke pihak luar/vendor via WA, dsb). Sekarang tampilkan
  // semua PO material (kecuali yang dibatalkan), konsisten dengan tabel PO Vendor Produksi di
  // bawah yang memang sudah begini dari awal — filter Status tersedia kalau cuma mau lihat
  // yang masih pending.
  const allMaterialPOs = materialPOs.filter((p) => p.status !== "CANCELLED");

  // Rincian per-warna (leaf tingkat 4, dibuka dari baris vendor produksi) -- dulu ini
  // renderExpanded milik DataTable kartu-per-supplier, sekarang jadi fungsi biasa karena
  // pohonnya custom (bukan DataTable lagi). Formula rate PERSIS sama dengan materialAmountForPo
  // (dipakai hitung p.amount sendiri) supaya baris "Total" selalu cocok dengan kolom Nilai.
  function materialPoColorBreakdown(p: MaterialPO) {
    const kgByWarna = new Map<string, number>();
    for (const c of p.colorBreakdown) kgByWarna.set(c.warna, (kgByWarna.get(c.warna) ?? 0) + c.rollCount * ROLL_KG_ESTIMATE);
    const rateByWarna = new Map<string, number>();
    for (const [warna, kg] of kgByWarna) rateByWarna.set(warna, hargaKainRate(hargaKain, hargaKainPks, p.supplier, warna, kg));
    const entitasShown = poEntitasFinalized(p);
    const sel = "border-b border-r border-[#CBD5DF] px-3 py-2 last:border-r-0";
    const selTotal = "border-r border-t-2 border-r-[#CBD5DF] border-t-accent-blue px-3 py-2 last:border-r-0";
    return (
      // Tabel asli (bukan baris grid): di popup samping baris grid diubah CSS jadi sel tabel sehingga baris Total tidak bisa melebar penuh.
      // Garis kolom/baris mengikuti contoh dari owner (2026-12-05); header putih sesuai permintaan owner (2026-12-15).
      <div className="overflow-hidden rounded-md border border-[#CBD5DF] bg-white">
        <table className="w-full border-collapse font-sans text-[11.5px] text-[#31414F]">
          <thead>
            <tr className="bg-white text-[10px] font-semibold uppercase tracking-wider text-[#31414F]">
              {["Warna", "Lengan", "Roll", "Harga/Kg", "Subtotal", "Entitas"].map((h, i) => (
                <th key={h} className={"border-b border-r border-[#CBD5DF] px-3 py-2.5 font-semibold last:border-r-0 " + (i >= 2 && i <= 4 ? "text-right" : "text-left")}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {p.colorBreakdown.map((c, i) => {
              const rate = rateByWarna.get(c.warna) ?? 0;
              const subtotal = c.rollCount * ROLL_KG_ESTIMATE * rate;
              return (
                <tr key={i}>
                  <td className={sel + " font-medium"}>{c.warna}</td>
                  <td className={sel}>{c.lengan}</td>
                  <td className={sel + " text-right font-mono"}>{c.rollCount}</td>
                  <td className={sel + " text-right font-mono"}>{formatRupiah(rate)}</td>
                  <td className={sel + " text-right font-mono"}>{formatRupiah(subtotal)}</td>
                  {/* Fix 2026-09-05: dulu langsung render `c.entitas` -- karena colorBreakdown[].entitas
                     sudah diisi DEFAULT sejak PO dibuat (lihat sendPoToFinanceAction), Procurement
                     kelihatan seolah entitas per-warna sudah final padahal Finance belum input/approve
                     apa-apa. Revisi 2026-10-19 (owner): dulu menunggu `p.approved` (SELURUH approval, termasuk
                     GM di Level 4); sekarang cukup Finance sudah approve (poEntitasFinalized) karena entitas
                     sudah final sejak itu. */}
                  <td className={sel + (entitasShown ? "" : " text-text-muted")} title={entitasShown ? undefined : "Menunggu input & approval dari Finance"}>
                    {entitasShown ? (c.entitas ?? "—") : "-"}
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr className="bg-info-bg font-semibold text-info-fg">
              <td className={selTotal}>Total</td>
              <td className={selTotal} />
              <td className={selTotal + " text-right font-mono"}>{Math.round(p.colorBreakdown.reduce((n, c) => n + c.rollCount, 0) * 100) / 100}</td>
              <td className={selTotal} />
              <td className={selTotal + " text-right font-mono"}>{formatRupiah(p.amount)}</td>
              <td className={selTotal} />
            </tr>
          </tfoot>
        </table>
      </div>
    );
  }

  const vendorName = (id: string) => VENDOR_PRODUKSI[id]?.name ?? id;
  const shownMaterial = shownMaterialIds ? allMaterialPOs.filter((p) => shownMaterialIds.has(p.id)) : allMaterialPOs;
  const shownMaklon = shownMaklonIds ? maklonPOs.filter((p) => shownMaklonIds.has(p.id)) : maklonPOs;
  const invoicesByPo = new Map<string, RawMaterialInvoice[]>();
  for (const inv of invoices) invoicesByPo.set(inv.poId, [...(invoicesByPo.get(inv.poId) ?? []), inv]);
  const materialStatus = (p: MaterialPO) => materialPoPayStatus(p, invoicesByPo.get(p.id) ?? []);
  const maklonStatus = (p: MaklonPO) => maklonPoPayStatus(p, vendorInvoices);
  const uniqSorted = (xs: string[]) => Array.from(new Set(xs.filter(Boolean))).sort((a, b) => a.localeCompare(b, "id-ID", { numeric: true }));
  const approvalLabel = (p: { approved: boolean }) => (p.approved ? "Sudah" : "Menunggu");
  const materialFilterDefs: FilterDef<MaterialPO>[] = [
    { label: "No. MRP", options: uniqSorted(allMaterialPOs.map((p) => p.mrpId)).reverse(), test: (p, v) => p.mrpId === v },
    { label: "Supplier", options: uniqSorted(allMaterialPOs.map((p) => p.supplier || "Belum ada supplier")), test: (p, v) => (p.supplier || "Belum ada supplier") === v },
    { label: "Vendor", options: uniqSorted(allMaterialPOs.map((p) => vendorName(p.vendorProduksi))), test: (p, v) => vendorName(p.vendorProduksi) === v },
    { label: "Status", options: uniqSorted(allMaterialPOs.map(materialStatus)), test: (p, v) => materialStatus(p) === v },
    { label: "Approval", options: ["Menunggu", "Sudah"], test: (p, v) => approvalLabel(p) === v },
  ];
  const materialColumns: ColumnDef<MaterialPO>[] = [
    { key: "sysadmin", label: "Aksi Sysadmin", default: true, sysadmin: true, render: (p) => <SysadminActionsBar compact actions={materialPoCorrections(p)} /> },
    { key: "mrp", label: "No. MRP", default: false, aggregate: aggSame((p) => p.mrpId), render: (p) => p.mrpId },
    {
      key: "supplier",
      label: "Jumlah Supplier",
      default: true,
      sortValue: (p) => p.supplier,
      aggregate: (rows) => `${new Set(rows.map((p) => p.supplier).filter(Boolean)).size} Supplier`,
      render: (p) => (p.supplier ? <span title={p.supplier}>1 Supplier</span> : <span className="text-text-muted">Belum ada supplier</span>),
    },
    { key: "vendor", label: "Vendor", default: true, aggregate: aggSame((p) => vendorName(p.vendorProduksi)), render: (p) => vendorName(p.vendorProduksi) },
    { key: "roll", label: "Roll", default: true, aggregate: aggSum((p) => p.rollCount), render: (p) => p.rollCount },
    { key: "nilai", label: "Nilai", default: true, aggregate: aggSum((p) => p.amount, formatRupiah), render: (p) => formatRupiah(p.amount) },
    { key: "entitas", label: "Entitas", default: true, aggregate: aggSame((p) => (poEntitasFinalized(p) ? p.entity : "")), render: (p) => (poEntitasFinalized(p) && p.entity ? p.entity : <span className="text-text-muted">—</span>) },
    { key: "sumber", label: "Sumber", default: false, render: (p) => <RateBadge explanation={materialRateExplanation(hargaKain, hargaKainPks, p.supplier, p.colorBreakdown)} /> },
    { key: "approval", label: "Approval", default: false, aggregate: aggSame((p) => approvalLabel(p)), render: (p) => <StatusPill tone={p.approved ? "success" : "warning"}>{approvalLabel(p)}</StatusPill> },
    {
      key: "status",
      label: "Status",
      default: true,
      aggregate: statusTally(materialStatus),
      render: (p) => statusPill(materialStatus(p)),
    },
    {
      key: "aksi",
      label: "Aksi",
      default: true,
      // Baris kelompok (per No. MRP / per Supplier): unduh semua PO Material di kelompok itu sekaligus jadi 1 file (owner 2026-11-19). PO tanpa vendor material belum bisa diunduh, jadi tidak ikut.
      aggregate: (rows) => {
        const pos = rows.filter((p) => p.supplier);
        const mrps = Array.from(new Set(pos.map((p) => p.mrpId)));
        const sups = Array.from(new Set(pos.map((p) => p.supplier)));
        return (
          <span onClick={(e) => e.stopPropagation()}>
            <Button
              onClick={() => setDownloadReq({ kind: "material", pos, baseName: ["PO-Material", mrps.length === 1 ? mrps[0] : "", sups.length === 1 ? sups[0] : ""].filter(Boolean).join("-") })}
              disabled={pos.length === 0}
              title="Download semua PO Material di kelompok ini jadi 1 file"
              variant="ghost"
              size="xs"
              className={DOWNLOAD_BTN}
            >
              Download PO ({pos.length})
            </Button>
          </span>
        );
      },
      render: (p) => (
        <span onClick={(e) => e.stopPropagation()}>
          <Button onClick={() => setDownloadReq({ kind: "material", pos: [p], baseName: `PO-${p.id}` })} disabled={!p.supplier} title={!p.supplier ? "Tetapkan vendor material dulu" : undefined} variant="ghost" size="xs" className={DOWNLOAD_BTN}>
            Download PO
          </Button>
        </span>
      ),
    },
  ];
  const maklonFilterDefs: FilterDef<MaklonPO>[] = [
    { label: "No. MRP", options: uniqSorted(maklonPOs.map((p) => p.mrpId)).reverse(), test: (p, v) => p.mrpId === v },
    { label: "Vendor", options: uniqSorted(maklonPOs.map((p) => vendorName(p.vendorProduksi))), test: (p, v) => vendorName(p.vendorProduksi) === v },
    { label: "Status", options: uniqSorted(maklonPOs.map(maklonStatus)), test: (p, v) => maklonStatus(p) === v },
    { label: "Approval", options: ["Menunggu", "Sudah"], test: (p, v) => approvalLabel(p) === v },
  ];
  const maklonColumns: ColumnDef<MaklonPO>[] = [
    { key: "mrp", label: "No. MRP", default: false, aggregate: aggSame((p) => p.mrpId), render: (p) => p.mrpId },
    {
      // Sama dengan "Jumlah Supplier" di PO Material (owner 2026-12-05); nama vendor terlihat sebagai kelompok tingkat kedua.
      key: "vendor",
      label: "Jumlah Vendor",
      default: true,
      sortValue: (p) => vendorName(p.vendorProduksi),
      aggregate: (rows) => `${new Set(rows.map((p) => p.vendorProduksi)).size} Vendor`,
      render: (p) => <span title={vendorName(p.vendorProduksi)}>1 Vendor</span>,
    },
    { key: "qty", label: "Qty", default: true, aggregate: aggSum((p) => p.qty, formatPcs), render: (p) => formatPcs(p.qty) },
    { key: "nilai", label: "Nilai", default: true, aggregate: aggSum((p) => p.amount, formatRupiah), render: (p) => formatRupiah(p.amount) },
    {
      key: "sumber",
      label: "Sumber",
      // Item revisi 2026-09-17 (owner): disembunyikan default, bisa ditampilkan lewat toggle
      // "⊞ Kolom" bawaan DataTable (lihat components/mrp/data-table.tsx) -- konsisten dengan
      // kolom "Sumber" di tabel pohon PO Material di atas yang juga default:false.
      default: false,
      render: (p) => {
        // Rincian dihitung ulang dari aduanRows saat ini (via mrpDetails) — akurat untuk PO yang
        // belum pernah disesuaikan (kasus paling umum). Kalau PO ini sempat kena
        // closePoWithReason/transferMaterial, angka p.amount sendiri sudah benar (pola "rate
        // efektif dipertahankan", lihat lib/mrp/store.ts) tapi rincian di sini bisa sedikit
        // meleset dari histori aslinya — tetap berguna sebagai gambaran umum.
        const aduanRows = aduanRowsOfPo(mrpDetailFor(p.mrpId, mrpDetails), p, maklonPOs);
        return <RateBadge explanation={maklonRateExplanation(hargaMaklon, p.vendorProduksi, aduanRows)} />;
      },
    },
    { key: "tglMrp", label: "Tgl MRP", default: false, render: (p) => formatDate(mrpDetailFor(p.mrpId, mrpDetails)?.dates.created) },
    { key: "tglPO", label: "Tgl PO", default: false, render: (p) => formatDate(mrpDetailFor(p.mrpId, mrpDetails)?.dates.poSent) },
    {
      // default:false — sudah terwakili "Status" (begitu status maju dari FULL_WAITING_MATERIAL
      // dst, PO itu pasti approved), jadi kolom ini murni berguna SEBELUM approve saja.
      key: "approved",
      label: "Approval",
      default: false,
      render: (p) => <StatusPill tone={p.approved ? "success" : "warning"}>{p.approved ? "Ya" : "Menunggu"}</StatusPill>,
    },
    {
      key: "status",
      label: "Status",
      default: true,
      aggregate: statusTally(maklonStatus),
      render: (p) => statusPill(maklonStatus(p)),
    },
    {
      key: "progress",
      label: "Kirim / tagih",
      // default:false — visual 2-bar ini bagus untuk deep-dive tapi berat (multi-baris per
      // sel), jadi dijadikan opsional lewat toggle "Kolom" supaya tabel tetap ringkas &
      // presisi sebagai default (lihat pembatasan 7 kolom total termasuk kolom identitas).
      default: false,
      render: (p) => {
        // Kalau PO ini terlanjur ditagih lewat jalur Invoice Maklon lama (lump sum), progress
        // qty-per-pcs di bawah tidak relevan — invoicedQty akan selalu 0 walau sudah lunas,
        // jadi tampilkan label lain daripada menyesatkan (lihat catatan di maklonPoDeliveryProgress).
        const lockedBy = maklonPoInvoiceLockedBy(p.mrpId, p.vendorProduksi, maklonInvoices, vendorInvoices);
        if (lockedBy === "maklon") {
          return <span className="font-sans text-[11px] font-medium text-text-muted">Ditagih via Invoice Maklon (lump sum)</span>;
        }
        const prog = maklonPoDeliveryProgress(p, deliveryKolis, vendorInvoices);
        return (
          <div className="flex flex-col gap-1.5 min-w-[150px]">
            <div className="flex items-baseline gap-1 font-mono text-[11px]">
              <span className="text-text-muted">Kirim</span>
              <span className="font-semibold text-[#31414F]">{formatPcs(prog.deliveredQty)}</span>
              <span className="text-text-muted">/ {formatPcs(prog.targetQty)} pcs</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="h-1.5 w-full max-w-[110px] flex-1 overflow-hidden rounded-full bg-[#EEF0F3]">
                <span className="block h-full rounded-full bg-success" style={{ width: `${prog.deliveredPct}%` }} />
              </span>
              <span className="font-mono text-[10.5px] text-text-muted">{prog.deliveredPct}%</span>
            </div>
            <div className="flex items-baseline gap-1 font-mono text-[11px]">
              <span className="text-text-muted">Tagih</span>
              <span className="font-semibold text-[#31414F]">{formatPcs(prog.invoicedQty)}</span>
              <span className="text-text-muted">/ {formatPcs(prog.targetQty)} pcs</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="h-1.5 w-full max-w-[110px] flex-1 overflow-hidden rounded-full bg-[#EEF0F3]">
                <span className="block h-full rounded-full bg-accent-blue" style={{ width: `${prog.invoicedPct}%` }} />
              </span>
              <span className="font-mono text-[10.5px] text-text-muted">{prog.invoicedPct}%</span>
            </div>
          </div>
        );
      },
    },
    {
      // default:false — hampir selalu "—" (cuma terisi kalau ada line yang dibatalkan), jadi
      // dijadikan opsional lewat toggle "Kolom" biar tidak jadi kolom dash kosong terus-menerus.
      key: "cancelLines",
      label: "Cancel line",
      default: false,
      render: (p) =>
        p.cancelledLines.length
          ? p.cancelledLines.map((c, i) => (
              <div key={i} className="text-danger-fg">
                {c.warna ? `${c.warna} · ${c.lengan} — ` : ""}
                {c.rolls} roll{c.pcs ? ` (${c.pcs} pcs)` : ""}: {c.note}
              </div>
            ))
          : "—",
    },
    {
      key: "aksi",
      label: "Aksi",
      default: true,
      // Baris kelompok (per No. MRP): unduh semua PO Produksi di kelompok itu sekaligus jadi 1 file.
      aggregate: (rows) => {
        const mrps = Array.from(new Set(rows.map((p) => p.mrpId)));
        return (
          <span onClick={(e) => e.stopPropagation()}>
            <Button
              onClick={() => setDownloadReq({ kind: "maklon", pos: rows, baseName: mrps.length === 1 ? `PO-Produksi-${mrps[0]}` : "PO-Produksi" })}
              disabled={rows.length === 0}
              title="Download semua PO Produksi di kelompok ini jadi 1 file"
              variant="ghost"
              size="xs"
              className={DOWNLOAD_BTN}
            >
              Download PO ({rows.length})
            </Button>
          </span>
        );
      },
      render: (p) => (
        <div>
          <Button onClick={() => setDownloadReq({ kind: "maklon", pos: [p], baseName: `PO-${p.id}` })} variant="ghost" size="xs" className={DOWNLOAD_BTN}>
            Download PO
          </Button>
          <SysadminActionsBar actions={maklonPoCorrections(p)} />
        </div>
      ),
    },
  ];

  return (
    <AppShell
      role="procurement"
      activeHref="/procurement/po-approval"
      breadcrumb={["Dashboard", "Purchase Order"]}
      title="Purchase Order"
      actions={
        <button onClick={() => setBuatPoOpen(true)} className="flex items-center gap-2 rounded-[5px] bg-action-primary px-3 py-[7px] font-sans text-xs font-semibold text-white">
          Buat PO
          {selectable.length > 0 && <span className="rounded-full bg-white/25 px-1.5 font-mono text-[10.5px]">{selectable.length} MRP</span>}
        </button>
      }
    >
      {/* Pembuatan PO (pola PPIC: form besar di panel samping, daftar PO tetap di halaman). Isi panel = alat yang sama
          seperti sebelumnya: pilih MRP, pilih vendor material per warna, vendor produksi, lalu "Kirim PO ke Finance". */}
      <SidePanel open={buatPoOpen} onClose={() => setBuatPoOpen(false)} title="Buat PO" subtitle="Pilih MRP yang sudah disetujui SCM, tetapkan vendor material dan vendor produksi, lalu kirim ke Finance." width={1180}>
        <div className="flex flex-col gap-3.5">
        <div className="flex items-center gap-3 rounded-lg border border-border-subtle bg-surface-card px-4 py-3.5">
          <div>
            <div className="flex items-center gap-2">
              <div className="font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">MRP tanpa PO</div>
              {selectable.length > 0 && (
                <StatusPill tone="warning">{selectable.length} MRP belum dibuatkan PO</StatusPill>
              )}
              {awaitingScm > 0 && (
                <span title="MRP dari PPIC yang belum disetujui SCM — belum bisa diproses di sini">
                  <StatusPill tone="neutral">{awaitingScm} MRP menunggu approval SCM</StatusPill>
                </span>
              )}
            </div>
            <select
              value={selectedId}
              onChange={(e) => {
                setSelectedId(e.target.value);
                setDrillVendor(null);
                setMaterialKategoriFilter("");
                setSelectedWarna(new Set());
                setBulkSupplier("");
              }}
              className="mt-1 rounded-md border border-[#DDE4EB] px-[11px] py-[9px] font-sans text-[12.5px] font-medium text-text-primary"
            >
              <option value="">— pilih MRP —</option>
              {selectable.map((d) => (
                <option key={d.mrp.id} value={d.mrp.id}>
                  {d.mrp.id} · {formatPcs(d.mrp.qty)} pcs{pendingMarker(countMaterialRowsWithoutSupplierForMrp(d), "material belum ada vendor")}
                </option>
              ))}
            </select>
          </div>
          {detail && (
            <div className="ml-auto flex items-center gap-2">
              {outstandingMaterialRows.length > 0 && (
                <span title="Warna yang belum dipilih vendor material ATAU belum pernah dikirim ke PO">
                  <StatusPill tone="warning">{outstandingMaterialRows.length} warna outstanding</StatusPill>
                </span>
              )}
              {pendingFobGroups.length > 0 && (
                <span title="Grup FOB yang siap dikirim jadi PO Produksi (harga jadi per pcs, tanpa PO Material)">
                  <StatusPill tone="info">{pendingFobGroups.length} grup FOB siap kirim</StatusPill>
                </span>
              )}
              <button
                onClick={() => hasSendableMaterial && sendPoToFinance(detail.mrp.id)}
                disabled={!hasSendableMaterial}
                title={!hasSendableMaterial ? "Pilih vendor material untuk minimal 1 warna CMT, atau pastikan ada grup FOB yang siap dikirim" : undefined}
                className="rounded-md bg-action-primary px-3.5 py-[9px] font-sans text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
              >
                {outstandingMaterialRows.length > 0 && outstandingMaterialRows.some((m) => !m.supplier) ? "Kirim PO ke Finance (parsial)" : "Kirim PO ke Finance"}
              </button>
            </div>
          )}
        </div>

        {!detail && selectable.length === 0 && (
          <div className="rounded-lg border border-border-subtle bg-surface-card px-5 py-8 text-center font-sans text-xs text-text-muted">
            {awaitingScm > 0 ? (
              <>
                {awaitingScm} MRP dari PPIC sedang menunggu approval SCM — belum bisa dibuatkan PO sampai disetujui.
              </>
            ) : (
              <>
                Belum ada MRP yang perlu dibuatkan PO.{" "}
                <Link href="/mrp/ppic" className="font-semibold text-action-primary">
                  Import MRP baru dari halaman MRP Saya.
                </Link>
              </>
            )}
          </div>
        )}

        {!detail && selectable.length > 0 && (
          <div className="rounded-lg border border-border-subtle bg-surface-card px-5 py-8 text-center font-sans text-xs text-text-muted">
            Pilih salah satu MRP di atas untuk mulai membuat PO.
          </div>
        )}

        {detail && (
            <div className="overflow-hidden rounded-lg border border-border-subtle bg-surface-card">
              <div className="border-b border-border-subtle px-4 py-3 font-sans text-[13px] font-semibold text-text-primary">Vendor produksi</div>
              {/* Item 2026-09-13 (user-reported): kolom "%" (persentase kapasitas terpakai) dihapus
                 -- tidak relevan buat keputusan di halaman ini, cuma bikin tabel penuh.
                 Revisi 2026-09-18 (owner: "buat tampilannya seperti PO Material, kolomnya terlalu
                 jauh"): header disamakan (biru, border-accent-blue) dengan tabel Material, dan
                 "Nama vendor" TIDAK LAGI minmax(0,1fr) (dulu memaksa nama merentang penuh lebar
                 tabel, mendorong 3 kolom angka terisolasi jauh ke kanan) -- sekarang lebar tetap
                 wajar, sisa ruang kosong di ujung kanan (bukan disebar ke celah antar kolom). */}
              <div
                className="grid gap-x-3 border-b-2 border-accent-blue bg-info-bg px-4 py-[9px] font-sans text-[10.5px] font-medium uppercase tracking-wider text-info-fg"
                style={{ gridTemplateColumns: "260px 90px 100px 140px" }}
              >
                <span className="whitespace-nowrap">Nama vendor</span>
                <span className="whitespace-nowrap text-right">Qty plan</span>
                <span className="whitespace-nowrap text-right">Kapasitas</span>
                <span className="whitespace-nowrap text-right">Est. biaya</span>
              </div>
              {vendorRows.map((v) => {
                const aduanRows = detail?.aduanRows.filter((a) => a.vendor === v.vendor) ?? [];
                return (
                  <button
                    key={v.vendor}
                    onClick={() => setDrillVendor(v.vendor)}
                    className="grid items-center gap-x-3 border-b border-[#F1F4F7] px-4 py-[11px] text-left font-sans text-xs text-[#31414F] last:border-b-0 hover:bg-[#F7F9FB]"
                    style={{ gridTemplateColumns: "260px 90px 100px 140px" }}
                  >
                    <span className="font-medium">{v.name}</span>
                    <span className="text-right font-mono">{formatPcs(v.qty)}</span>
                    <span className="text-right font-mono">{formatPcs(v.baseCapacity)}</span>
                    <span className="flex flex-col items-end gap-0.5 font-mono">
                      <span>{formatRupiah(v.fee)}</span>
                      <RateBadge explanation={maklonRateExplanation(hargaMaklon, v.vendor, aduanRows)} />
                    </span>
                  </button>
                );
              })}
            </div>
        )}

        {detail && (
            <div className="overflow-hidden rounded-lg border border-border-subtle bg-surface-card">
              <div className="border-b border-border-subtle px-4 py-3 font-sans text-[13px] font-semibold text-text-primary">Material</div>
              {(() => {
                // Item 2026-09-18 ("Kirim PO ke Finance" parsial): baris yang SUDAH ikut PO
                // (sentToPoAt terisi) dikeluarkan dari tabel ini -- tidak ada lagi yang perlu
                // dilakukan Procurement untuk warna itu. Sisa yang tampil di sini otomatis JADI
                // daftar "outstanding" (belum dipilih vendor material / belum dikirim).
                const materialGroups = materialGroupsByWarna(detail.materialRows.filter((m) => !m.sentToPoAt));
                // Item BAGIAN 2 (Req 20) — kolom Kerah/Manset kg cuma ditampilkan kalau ADA material
                // row MRP ini yang benar-benar punya nilai (kategori "WANGKI MYNO").
                const showKerahManset = materialGroups.some((g) => g.totalKerahKg > 0 || g.totalMansetKg > 0);
                // + 2 kolom "Est. Kerah (Rp)"/"Est. Manset (Rp)" (PURELY DISPLAY, tidak mengubah nilai
                // PO Bahan aktual) -- gated kondisi SAMA seperti kolom kg (showKerahManset).
                // Kolom "Est. Rib (Rp)" (Master Data Harga RIB, migration 0037) SELALU tampil -- rib
                // ada di semua kategori, bukan cuma WANGKI MYNO.
                // Kolom Warna diberi lebar minimum supaya nama warna tidak patah per kata (revisi
                // 2026-09-15, owner: tabel Material terlalu sempit).
                // Lebar kolom Kerah/Manset kg & Est. (Rp) dilebarkan (revisi 2026-09-18, owner:
                // "header-nya jangan 2 baris") supaya label header ("MANSET KG", "EST. MANSET (RP)")
                // muat 1 baris tanpa patah kata -- lihat whitespace-nowrap di header di bawah.
                // Revisi 2026-09-18 (owner: "tambah kolom estimasi harga roll" + "pisahkan kg dan
                // harga per jenis bahan biar kelihatan pasangannya") -- kolom kg & Est.(Rp) SEKARANG
                // BERPASANGAN bersebelahan per jenis bahan (Roll+EstKain, RibKg+EstRib, dst, bukan
                // lagi semua kg dulu baru semua Est. di akhir) + 1 kolom baru "Est. Kain (Rp)" untuk
                // harga kain utamanya sendiri (sebelumnya cuma RIB/Kerah/Manset yang ada estimasinya,
                // padahal harga kain-nya sendiri yang paling besar porsinya). Pemisah visual antar
                // jenis bahan pakai warna latar (lihat MATERIAL_GROUP_BG di bawah), bukan cuma grid gap.
                const cols = showKerahManset
                  ? "20px minmax(120px, 1.3fr) 44px 104px 64px 104px 70px 104px 76px 104px minmax(150px, 1fr)"
                  : "20px minmax(140px, 1.5fr) 44px 104px 64px 104px minmax(160px, 1fr)";
                // Owner 2026-09-16: kelompokkan per kategori kain (WANGKI MYNO/30S/KID/dsb sering
                // campur dalam 1 MRP, lihat inferMaterialKategori) + filter kategori + checkbox
                // bulk-assign supplier untuk banyak warna sekaligus (bukan 1-per-1 seperti dulu).
                const kategoriHadir = MATERIAL_KATEGORI_URUTAN.filter((k) => materialGroups.some((g) => inferMaterialKategori(g.warna) === k));
                const visibleGroups = materialKategoriFilter ? materialGroups.filter((g) => inferMaterialKategori(g.warna) === materialKategoriFilter) : materialGroups;
                const groupsByKategori = MATERIAL_KATEGORI_URUTAN.map((k) => ({ kategori: k, groups: visibleGroups.filter((g) => inferMaterialKategori(g.warna) === k) })).filter(
                  (k) => k.groups.length > 0
                );
                function toggleWarna(warna: string) {
                  setSelectedWarna((prev) => {
                    const next = new Set(prev);
                    if (next.has(warna)) next.delete(warna);
                    else next.add(warna);
                    return next;
                  });
                }
                function applyBulkSupplier() {
                  if (!bulkSupplier || selectedWarna.size === 0 || !detail) return;
                  const rowIds = materialGroups.filter((g) => selectedWarna.has(g.warna)).flatMap((g) => g.rowIds);
                  assignMaterialSupplier(detail.mrp.id, rowIds, bulkSupplier);
                  setSelectedWarna(new Set());
                  setBulkSupplier("");
                }
                return (
                  <>
                    {kategoriHadir.length > 1 && (
                      <div className="flex items-center gap-1.5 border-b border-border-subtle px-4 py-2">
                        <span className="font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">Filter kategori:</span>
                        <select value={materialKategoriFilter} onChange={(e) => setMaterialKategoriFilter(e.target.value)} className="input w-auto !py-1 !text-[11px]">
                          <option value="">Semua kategori ({materialGroups.length} warna)</option>
                          {kategoriHadir.map((k) => (
                            <option key={k} value={k}>
                              {k} ({materialGroups.filter((g) => inferMaterialKategori(g.warna) === k).length})
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                    {selectedWarna.size > 0 && (
                      <div className="flex flex-wrap items-center gap-2 border-b border-border-subtle bg-info-bg px-4 py-2">
                        <span className="font-sans text-[11px] font-semibold text-info-fg">{selectedWarna.size} warna dipilih —</span>
                        <select value={bulkSupplier} onChange={(e) => setBulkSupplier(e.target.value)} className="input w-auto !py-1 !text-[11px]">
                          <option value="">— samakan ke supplier —</option>
                          {Array.from(new Set(Array.from(selectedWarna).flatMap((w) => materialSupplierNamesForWarna(hargaKain, w)))).map((s) => (
                            <option key={s} value={s}>
                              {s}
                            </option>
                          ))}
                        </select>
                        <Button onClick={applyBulkSupplier} variant="primary" size="xs" disabled={!bulkSupplier}>
                          Terapkan
                        </Button>
                        <Button onClick={() => setSelectedWarna(new Set())} variant="ghost" size="xs">
                          Batal pilih
                        </Button>
                      </div>
                    )}
                    <div
                      className="grid gap-x-3 border-b-2 border-accent-blue bg-info-bg px-4 py-[9px] font-sans text-[10.5px] font-medium uppercase tracking-wider text-info-fg"
                      style={{ gridTemplateColumns: cols }}
                    >
                      <input
                        type="checkbox"
                        checked={visibleGroups.length > 0 && visibleGroups.every((g) => selectedWarna.has(g.warna))}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setSelectedWarna((prev) => {
                            const next = new Set(prev);
                            for (const g of visibleGroups) {
                              if (checked) next.add(g.warna);
                              else next.delete(g.warna);
                            }
                            return next;
                          });
                        }}
                        className="h-3.5 w-3.5"
                        aria-label={materialKategoriFilter ? `Pilih semua warna kategori ${materialKategoriFilter}` : "Pilih semua warna"}
                      />
                      <span className="whitespace-nowrap">Warna</span>
                      <span className="whitespace-nowrap text-right">Roll</span>
                      <span className="whitespace-nowrap text-right">Est. Kain (Rp)</span>
                      <span className={MATERIAL_GROUP_BG.rib + " whitespace-nowrap border-l border-[#E4E9EE] pl-2 text-right"}>Rib kg</span>
                      <span className={MATERIAL_GROUP_BG.rib + " whitespace-nowrap text-right"}>Est. Rib (Rp)</span>
                      {showKerahManset && <span className={MATERIAL_GROUP_BG.kerah + " whitespace-nowrap border-l border-[#E4E9EE] pl-2 text-right"}>Kerah kg</span>}
                      {showKerahManset && <span className={MATERIAL_GROUP_BG.kerah + " whitespace-nowrap text-right"}>Est. Kerah (Rp)</span>}
                      {showKerahManset && <span className={MATERIAL_GROUP_BG.manset + " whitespace-nowrap border-l border-[#E4E9EE] pl-2 text-right"}>Manset kg</span>}
                      {showKerahManset && <span className={MATERIAL_GROUP_BG.manset + " whitespace-nowrap text-right"}>Est. Manset (Rp)</span>}
                      <span className="whitespace-nowrap">Vendor material</span>
                    </div>
                    {groupsByKategori.map(({ kategori, groups }) => (
                      <div key={kategori}>
                        {kategoriHadir.length > 1 && !materialKategoriFilter && (
                          <div className="border-b border-border-subtle bg-[#FBFCFD] px-4 py-1.5 font-sans text-[10.5px] font-semibold text-text-muted">{kategori}</div>
                        )}
                        {groups.map((g) => {
                      // Dipersempit ke supplier yang benar-benar punya harga untuk warna ini di Harga
                      // Kain — supaya tidak bisa pilih kombinasi supplier+warna yang harganya tidak ada
                      // sama sekali (yang berujung PO jatuh ke fallback "Estimasi" pakai angka flat jauh
                      // di bawah harga pasar). Daftar dummy tab Supplier sudah TIDAK ikut (2026-09-15).
                      const optionsForWarna = materialSupplierNamesForWarna(hargaKain, g.warna);
                      // Fix (review 2026-09-14): MRP WANGKI MYNO yang di-import SEBELUM fitur konversi
                      // pcs->kg ini (lihat parseImport.ts) masih punya kerah_kg/manset_kg berisi ANGKA
                      // PCS MENTAH (bukan kg -- data lama SENGAJA tidak dimigrasi, lihat spec Non-goals).
                      // Tanpa penanda apa pun, itu kelihatan "sama sahnya" dengan kg yang sudah benar --
                      // heuristik murah di sini: kg per roll yang MASUK AKAL untuk Kerah/Manset ada di
                      // kisaran ~117 pcs/roll x 0.02-0.03 kg/pcs = 2-4 kg/roll (lihat rollEstimate di
                      // parseImport.ts) -- kalau lebih dari 10x lipat itu, kemungkinan besar angkanya
                      // masih pcs mentah (bukan bug perhitungan baru, cuma data historis yang belum
                      // pernah lewat konversi ini). Estimasi Rp di kolom sebelah jadi ikut TIDAK MASUK
                      // AKAL kalau ini terjadi -- badge ini murni sinyal visual, TIDAK mengubah angka
                      // apa pun, TIDAK memblokir apa pun.
                      const kerahLooksUnconverted = g.totalRoll > 0 && g.totalKerahKg / g.totalRoll > 10;
                      const mansetLooksUnconverted = g.totalRoll > 0 && g.totalMansetKg / g.totalRoll > 10;
                      // Harga RIB/kg dari Master Data Harga RIB -- supplier terpilih dulu, lalu acuan
                      // KNITTO (lihat hargaRibRateInfo). Belum pilih supplier pun tetap dapat estimasi.
                      const ribRate = hargaRibRateInfo(hargaRib, g.supplier, g.warna);
                      // Harga Kerah/Manset per kg -- Master Data per Supplier (migration 0038), fallback
                      // KNITTO lalu harga global lama (lihat hargaKerahMansetRateInfo).
                      const kerahRate = hargaKerahMansetRateInfo(hargaKerahManset, kerahMansetSettings, g.supplier, "KERAH");
                      const mansetRate = hargaKerahMansetRateInfo(hargaKerahManset, kerahMansetSettings, g.supplier, "MANSET");
                      // Estimasi Harga Kain (Rp) -- owner 2026-09-18: "tambah kolom estimasi harga
                      // roll" -- sebelumnya cuma RIB/Kerah/Manset yang ada estimasinya, padahal kain
                      // utamanya sendiri yang paling besar porsi biayanya. Rumus SAMA dengan
                      // materialAmountForPo (dipakai p.amount PO Material sungguhan) supaya angka di
                      // sini tidak menyesatkan -- kg dari roll x ROLL_KG_ESTIMATE, rate dari
                      // hargaKainRate (Harga Kain PKS by tonase, fallback Harga Kain flat). Perlu
                      // supplier dulu (tidak ada fallback tanpa supplier, beda dari RIB/Kerah/Manset
                      // yang punya acuan KNITTO) -- tampilkan "—" kalau belum dipilih.
                      const kainKg = g.totalRoll * ROLL_KG_ESTIMATE;
                      const kainRate = g.supplier ? hargaKainRate(hargaKain, hargaKainPks, g.supplier, g.warna, kainKg) : null;
                      return (
                        <div key={g.warna} className="grid gap-x-3 items-center border-b border-[#F1F4F7] px-4 py-[11px] font-sans text-xs text-[#31414F] last:border-b-0" style={{ gridTemplateColumns: cols }}>
                          <input type="checkbox" checked={selectedWarna.has(g.warna)} onChange={() => toggleWarna(g.warna)} className="h-3.5 w-3.5" aria-label={`Pilih warna ${g.warna}`} />
                          <span>{g.warna}</span>
                          <span className="text-right font-mono">{g.totalRoll}</span>
                          <span className="text-right font-mono" title={kainRate != null ? `${kainKg.toLocaleString("id-ID", { maximumFractionDigits: 2 })} kg x ${formatRupiah(kainRate)}/kg` : "Pilih vendor material dulu untuk lihat estimasi."}>
                            {kainRate != null ? formatRupiah(kainKg * kainRate) : "—"}
                          </span>
                          <span className={MATERIAL_GROUP_BG.rib + " border-l border-[#F1F4F7] pl-2 text-right font-mono"}>{g.totalRibKg.toLocaleString("id-ID", { maximumFractionDigits: 2 })}</span>
                          {/* Estimasi Rp (kg terkonversi x harga/kg dari Master Data RIB/Kerah/Manset) --
                              PURELY DISPLAY, tidak mengubah total_biaya/nilai PO Bahan aktual manapun. */}
                          <span
                            className={MATERIAL_GROUP_BG.rib + " text-right font-mono"}
                            title={
                              ribRate
                                ? `Rib ${g.totalRibKg.toLocaleString("id-ID", { maximumFractionDigits: 2 })} kg x ${formatRupiah(ribRate.rate)}/kg (Master Data Harga RIB, ${ribRate.sourceSupplier}${ribRate.viaReference ? " — acuan, supplier ini belum punya harga RIB sendiri" : ""})`
                                : `Belum ada harga RIB untuk warna ${g.warna} di Master Data Harga RIB.`
                            }
                          >
                            {ribRate ? formatRupiah(g.totalRibKg * ribRate.rate) : "—"}
                          </span>
                          {showKerahManset && (
                            <span
                              className={MATERIAL_GROUP_BG.kerah + " border-l border-[#F1F4F7] pl-2 text-right font-mono"}
                              title={kerahLooksUnconverted ? "Angka ini tampak jauh di luar wajar (kg per roll terlalu besar) -- kemungkinan MRP lama yang di-import sebelum Master Data Kerah/Manset ada, belum pernah terkonversi ke kg sungguhan." : undefined}
                            >
                              {kerahLooksUnconverted && <span className="text-warning-fg">⚠ </span>}
                              {g.totalKerahKg.toLocaleString("id-ID", { maximumFractionDigits: 2 })}
                            </span>
                          )}
                          {showKerahManset && (
                            <span
                              className={MATERIAL_GROUP_BG.kerah + " text-right font-mono"}
                              title={`Kerah ${g.totalKerahKg.toLocaleString("id-ID", { maximumFractionDigits: 2 })} kg x ${formatRupiah(kerahRate.rate)}/kg (${kerahRate.sourceLabel}${kerahRate.viaFallback ? " — acuan, supplier ini belum punya harga Kerah sendiri" : ""})`}
                            >
                              {formatRupiah(g.totalKerahKg * kerahRate.rate)}
                            </span>
                          )}
                          {showKerahManset && (
                            <span
                              className={MATERIAL_GROUP_BG.manset + " border-l border-[#F1F4F7] pl-2 text-right font-mono"}
                              title={mansetLooksUnconverted ? "Angka ini tampak jauh di luar wajar (kg per roll terlalu besar) -- kemungkinan MRP lama yang di-import sebelum Master Data Kerah/Manset ada, belum pernah terkonversi ke kg sungguhan." : undefined}
                            >
                              {mansetLooksUnconverted && <span className="text-warning-fg">⚠ </span>}
                              {g.totalMansetKg.toLocaleString("id-ID", { maximumFractionDigits: 2 })}
                            </span>
                          )}
                          {showKerahManset && (
                            <span
                              className={MATERIAL_GROUP_BG.manset + " text-right font-mono"}
                              title={`Manset ${g.totalMansetKg.toLocaleString("id-ID", { maximumFractionDigits: 2 })} kg x ${formatRupiah(mansetRate.rate)}/kg (${mansetRate.sourceLabel}${mansetRate.viaFallback ? " — acuan, supplier ini belum punya harga Manset sendiri" : ""})`}
                            >
                              {formatRupiah(g.totalMansetKg * mansetRate.rate)}
                            </span>
                          )}
                          <select
                            value={g.supplier ?? ""}
                            onChange={(e) => {
                              // Satu pilihan supplier berlaku untuk SEMUA lengan warna ini (pendek +
                              // panjang digabung jadi satu keputusan bahan) — bukan per lengan lagi.
                              // Dikirim sebagai SATU panggilan (bukan .forEach per rowId) supaya cuma 1
                              // update + 1 refresh, bukan N yang saling susul-menyusul.
                              assignMaterialSupplier(detail.mrp.id, g.rowIds, e.target.value);
                            }}
                            className="rounded-md border border-[#DDE4EB] px-2 py-[5px] font-sans text-[11.5px] font-medium text-text-primary"
                          >
                            <option value="">— pilih vendor —</option>
                            {optionsForWarna.map((s) => (
                              <option key={s} value={s}>
                                {s}
                              </option>
                            ))}
                          </select>
                          {optionsForWarna.length === 0 && (
                            <div className={(showKerahManset ? "col-span-11" : "col-span-7") + " -mt-1.5 pb-0.5 font-sans text-[10.5px] font-medium text-warning-fg"}>
                              ⚠ Belum ada supplier dengan harga untuk warna {g.warna} di Master Data Harga Kain.
                            </div>
                          )}
                        </div>
                      );
                    })}
                      </div>
                    ))}
                  </>
                );
              })()}
            </div>
        )}

        </div>
      </SidePanel>

      <Tabs
        items={[
          // Badge = PO yang approval-nya masih berjalan (belum tuntas di semua level), tetap ada selama belum selesai (owner 2026-11-02).
          { key: "material", label: "PO Material", badge: countPoInProgress(materialPOs, maklonPOs, "MATERIAL") },
          { key: "produksi", label: "PO Produksi", badge: countPoInProgress(materialPOs, maklonPOs, "MAKLON") },
          { key: "approval", label: "Status Approval PO", badge: countPoInProgress(materialPOs, maklonPOs) },
        ]}
        active={tab}
        onChange={(k) => setTab(k as PoApprovalTab)}
      />

      {/* TIDAK butuh `detail`/MRP terpilih -- beda dari 2 tab lain, ini antrean LINTAS MRP. */}
      {tab === "approval" && <PoApprovalQueue role="procurement" />}

      {tab !== "approval" && (
        // Kartu angka (pola PPIC): dihitung dari baris yang sedang lolos filter tabel; "Menunggu approval" diklik = filter.
        <div className="grid grid-cols-4 gap-3 max-lg:grid-cols-2">
          {(() => {
            const list = tab === "material" ? shownMaterial : shownMaklon;
            const waiting = list.filter((p) => !p.approved).length;
            const qtyLabel = tab === "material" ? "Total roll" : "Total qty";
            const qtyValue =
              tab === "material"
                ? (list as MaterialPO[]).reduce((s, p) => s + p.rollCount, 0).toLocaleString("id-ID", { maximumFractionDigits: 2 })
                : formatPcs((list as MaklonPO[]).reduce((s, p) => s + p.qty, 0));
            return (
              <>
                <KpiCard label="Jumlah PO" value={list.length} sub={tab === "material" ? "PO Material yang tampil" : "PO Produksi yang tampil"} accent="blue" />
                <KpiCard
                  label="Menunggu approval"
                  value={waiting}
                  sub="klik untuk menyaring"
                  accent="orange"
                  active={poPreset.card === tab}
                  onClick={() =>
                    setPoPreset((p) => (p.card === tab ? { nonce: p.nonce + 1, filters: {} as Record<string, string[]>, card: "" } : { nonce: p.nonce + 1, filters: { Approval: ["Menunggu"] }, card: tab }))
                  }
                />
                <KpiCard label={qtyLabel} value={qtyValue} sub={tab === "material" ? "roll" : "pcs"} accent="purple" />
                <KpiCard label="Total nilai" value={formatRupiah(list.reduce((s, p) => s + p.amount, 0))} valueClassName="text-[20px]" sub="nilai PO yang tampil" accent="teal" />
              </>
            );
          })()}
        </div>
      )}

      {tab === "material" && (
        <DataTable<MaterialPO>
          title="PO Material"
          headerActions={
            <>
              {/* Item 2026-09-18 (owner): Bulatkan Roll / Kembalikan ke Pecahan selama PO belum di-approve Finance. */}
              {hasUnroundedFractionalRoll(allMaterialPOs) && (
                <Button onClick={() => roundMaterialPoRollCounts()} variant="muted" size="xs" title="Bulatkan roll yang masih pecahan pada PO Material yang belum di-approve Finance. Dibulatkan per WARNA (mis. 0,5 PENDEK + 0,5 PANJANG = 1 roll), bukan per baris lengan.">
                  Bulatkan Roll
                </Button>
              )}
              {hasRoundedRollPendingRevert(allMaterialPOs) && (
                <Button onClick={() => revertMaterialPoRollRounding()} variant="ghost" size="xs" title="Kembalikan roll_count yang sudah dibulatkan ke pecahan semula">
                  Kembalikan ke Pecahan
                </Button>
              )}
              <Button
                onClick={() => {
                  const pos = shownMaterial.filter((p) => p.supplier);
                  const mrps = Array.from(new Set(pos.map((p) => p.mrpId)));
                  setDownloadReq({ kind: "material", pos, baseName: mrps.length === 1 ? `PO-Material-${mrps[0]}` : "PO-Material" });
                }}
                disabled={!shownMaterial.some((p) => p.supplier)}
                title="Download semua PO Material yang sedang tampil (ikut filter) jadi 1 file"
                variant="muted"
                size="xs"
              >
                Download PO ({shownMaterial.filter((p) => p.supplier).length})
              </Button>
            </>
          }
          columns={materialColumns}
          rows={allMaterialPOs}
          keyOf={(p) => p.id}
          firstColumnLabel="No PO"
          // Nomor PO tampilan tanpa akhiran entitas (poDisplayNo); id asli tetap kunci. Kolom Entitas membedakan PO yang dipecah per entitas.
          firstColumnRender={(p) => <span className="font-medium" title={p.id}>{poDisplayNo(p.id, p.entity)}</span>}
          filterDefs={materialFilterDefs}
          filterPreset={poPreset}
          defaultGroupBy={["No. MRP", "Supplier"]}
          search={{ placeholder: "Cari no PO, MRP, supplier, vendor…", getText: (p) => `${p.id} ${p.mrpId} ${p.supplier} ${vendorName(p.vendorProduksi)} ${materialStatus(p)}` }}
          renderExpanded={(p) => materialPoColorBreakdown(p)}
          onFilteredRows={(list) => setShownMaterialIds(new Set(list.map((p) => p.id)))}
          emptyText="Belum ada PO material."
          nowrap
          tidy
        />
      )}

      {tab === "produksi" && (
        <DataTable<MaklonPO>
          title="PO Produksi"
          headerActions={
            <Button
              onClick={() => {
                const mrps = Array.from(new Set(shownMaklon.map((p) => p.mrpId)));
                setDownloadReq({ kind: "maklon", pos: shownMaklon, baseName: mrps.length === 1 ? `PO-Produksi-${mrps[0]}` : "PO-Produksi" });
              }}
              disabled={shownMaklon.length === 0}
              title="Download semua PO Produksi yang sedang tampil (ikut filter) jadi 1 file"
              variant="muted"
              size="xs"
            >
              Download PO ({shownMaklon.length})
            </Button>
          }
          columns={maklonColumns}
          rows={maklonPOs}
          keyOf={(p) => p.id}
          firstColumnLabel="No PO"
          firstColumnRender={(p) => <span className="font-medium">{p.id}</span>}
          filterDefs={maklonFilterDefs}
          filterPreset={poPreset}
          defaultGroupBy={["No. MRP", "Vendor"]}
          search={{ placeholder: "Cari no PO, MRP, vendor…", getText: (p) => `${p.id} ${p.mrpId} ${vendorName(p.vendorProduksi)} ${maklonStatus(p)}` }}
          renderExpanded={(p) => (
            // Rincian per warna x lengan (qty PDK/PJG, harga maklon per tipe, total) -- komponen yang sama dengan Finance > PO Approval > PO Maklon.
            <>
              <MaklonPoWarnaLenganTable headerGelap vendorProduksi={p.vendorProduksi} amount={p.amount} aduanRows={aduanRowsOfPo(mrpDetailFor(p.mrpId, mrpDetails), p, maklonPOs)} hargaMaklon={hargaMaklon} />
              {p.cancelledLines.length > 0 && (
                <div className="mt-2 font-sans text-[11px] text-danger-fg">
                  {p.cancelledLines.map((c, i) => (
                    <div key={i}>
                      Cancel: {c.warna ? `${c.warna} · ${c.lengan} — ` : ""}
                      {c.rolls} roll{c.pcs ? ` (${c.pcs} pcs)` : ""}: {c.note}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
          onFilteredRows={(list) => setShownMaklonIds(new Set(list.map((p) => p.id)))}
          emptyText="Belum ada PO vendor produksi."
          nowrap
          tidy
        />
      )}
      {downloadReq && <PoDownloadModal request={downloadReq} mrpDetails={mrpDetails} onClose={() => setDownloadReq(null)} />}

      {detail && drillVendor && (
        <VendorSwitchModal
          vendorName={VENDOR_PRODUKSI[drillVendor]?.name ?? drillVendor}
          rows={aduanRowsForVendor(detail, drillVendor)}
          otherVendors={Object.keys(VENDOR_PRODUKSI)
            .filter((v) => v !== drillVendor)
            .map((v) => ({ id: v, name: VENDOR_PRODUKSI[v].name }))}
          requireReason={sysadminMode}
          onSwitch={async (warna, lengan, toVendor, rollCount, reason) => {
            // Mode Sysadmin: aksi Sysadmin (alasan wajib, log audit, penolakan kalau data turunan sudah ada).
            if (sysadminMode) {
              const res = await sysadminSwitchAduanVendorAction(detail.mrp.id, warna, lengan, drillVendor, toVendor, rollCount, reason ?? "");
              if (!res.ok) throw new Error(res.error);
              await refreshStore();
              return;
            }
            await switchAduanVendorByRoll(detail.mrp.id, warna, lengan, drillVendor, toVendor, rollCount);
          }}
          onClose={() => setDrillVendor(null)}
        />
      )}
    </AppShell>
  );
}
