"use client";

import { Fragment, useEffect, useState } from "react";
import { KpiCard } from "@/components/ui/kpi-card";
import { EvidenceButton } from "@/components/mrp/adjustment-evidence";
import { StatusPill } from "@/components/ui/status-pill";
import { Checkbox } from "@/components/ui/checkbox";
import { DataTable, aggSum, type ColumnDef } from "@/components/mrp/data-table";
import { KoliEkspedisiCard, viewEkspedisiPhoto } from "@/components/mrp/koli-ekspedisi-card";
import { useMrpStore } from "@/lib/mrp/store";
import { useSysadminMode } from "@/lib/shell/use-sysadmin-mode";
import { readProofAsDataUrl } from "@/lib/mrp/clientFiles";
import { MultiFileInput } from "@/components/mrp/multi-file-input";
import { ProposalCell } from "@/components/finance/proposal-cell";
import { saveExtraAttachments, type AttachFile } from "@/lib/mrp/attachments";
import { viewVendorInvoicePaymentProof } from "@/lib/mrp/viewVendorInvoiceProof";
import { vendorInvoicePartView, vendorInvoiceParts, type VendorInvoicePart } from "@/lib/mrp/vendorInvoiceParts";
import {
  formatDate,
  formatPcs,
  formatRupiah,
  invoiceKategoriBreakdown,
  invoiceKoliBreakdown,
  adjustmentAmountText,
  adjustmentKindClass,
  adjustmentKindLabel,
  vendorInvoiceAdjustmentTotal,
  vendorInvoiceBadge,
  vendorInvoiceFinalAmount,
  vendorInvoicePaymentStatus,
  vendorInvoiceTotalPaid,
} from "@/lib/mrp/derive";
import { VENDOR_PRODUKSI } from "@/lib/mrp/seed";
import { SysadminActionsBar } from "@/components/sysadmin/correction-dialog";
import { vendorInvoicePaymentCorrections } from "@/components/sysadmin/finance-corrections";
import type { MrpDetail } from "@/lib/mrp/store";
import type { EkspedisiRateRow, ItemSellingPriceRow } from "@/lib/mrp/masterData";
import type { DeliveryKoli, Mrp, ProductionBatch, ProductionGroupMeta, ProductionResult, RawMaterialInvoice, VendorInvoice } from "@/lib/mrp/types";

/** Detail per-warna/lengan dari satu invoice — dropdown expand baris (pola sama dengan tabel
 *  MRP di PPIC), diminta supaya Finance bisa cek rincian tiap kode transaksi tanpa buka halaman
 *  lain. */
function InvoiceLinesDetail({
  inv,
  vendorInvoices,
  mrpDetails,
  staticMrps,
  productionBatches,
  productionResults,
  productionGroupMeta,
  rawInvoices,
  deliveryKolis,
  ekspedisiRates,
  itemSellingPrices,
}: {
  inv: VendorInvoice;
  vendorInvoices: VendorInvoice[];
  mrpDetails: MrpDetail[];
  staticMrps: Mrp[];
  productionBatches: ProductionBatch[];
  productionResults: ProductionResult[];
  productionGroupMeta: ProductionGroupMeta[];
  rawInvoices: RawMaterialInvoice[];
  deliveryKolis: DeliveryKoli[];
  ekspedisiRates: EkspedisiRateRow[];
  itemSellingPrices: ItemSellingPriceRow[];
}) {
  // Item 2026-09-10 (feedback: "tampilkan informasi yang lebih detail, meliputi Item, Size,
  // Kategori Lengan, Qty, serta nominal ... Tambahkan informasi Nama Vendor dan Tanggal
  // Pengiriman dari ekspedisi ... lampiran ekspedisi ... sebelum melakukan payment") -- reuse
  // `invoiceKoliBreakdown` (SAMA fungsi yang dipakai Procurement "Invoice Vendor", lihat
  // catatan panjang di lib/mrp/derive.ts) supaya breakdown per size + info koli di sini SELALU
  // konsisten dengan yang sudah dicek Procurement, bukan sumber kebenaran kedua yang berbeda.
  const breakdown = invoiceKoliBreakdown(inv, vendorInvoices, mrpDetails, staticMrps, productionBatches, productionResults, productionGroupMeta, rawInvoices, deliveryKolis, ekspedisiRates, itemSellingPrices);
  const vendorName = VENDOR_PRODUKSI[inv.vendorProduksi]?.name ?? inv.vendorProduksi;
  return (
    <div className="flex flex-col gap-3">
      {/* Item 2026-09-12 (user-reported: Finance cuma lihat ANGKA denda/reward tanpa tahu
       *  alasannya) -- sebelumnya panel ini cuma menampilkan totalnya (lihat kolom "Total
       *  tagihan" di readyColumns/paidColumns), rincian label/catatan per adjustment cuma
       *  kelihatan di panel review Procurement. Sekarang ditampilkan juga di sini supaya Finance
       *  tahu persis kenapa nilai invoice-nya berbeda dari net tagihan asli. */}
      {(inv.adjustments?.length ?? 0) > 0 && (
        <div className="rounded-md border border-[#E4E9EE] bg-white p-3">
          <div className="font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">Denda / reward sesuai kontrak</div>
          <div className="mt-2">
            {inv.adjustments.map((a) => (
              <div key={a.id} className="mt-1 flex items-center justify-between gap-2 font-sans text-[11.5px] text-[#31414F]">
                <span>
                  <span className={adjustmentKindClass(a.kind)}>{adjustmentKindLabel(a.kind)}</span>
                  {" — "}
                  {a.label}
                  {a.note && <span className="text-text-muted"> ({a.note})</span>}
                </span>
                <span className="flex items-center gap-2 font-mono">
                  <EvidenceButton adjustment={a} />
                  {adjustmentAmountText(a)}
                </span>
              </div>
            ))}
          </div>
          <div className="mt-2 flex items-center justify-between border-t border-[#F1F4F7] pt-2 font-sans text-[11.5px] font-semibold text-[#31414F]">
            <span>Total tagihan akhir</span>
            <span className="font-mono">{formatRupiah(vendorInvoiceFinalAmount(inv))}</span>
          </div>
        </div>
      )}
      <table className="w-full border-collapse overflow-hidden rounded-md border border-[#E4E9EE] bg-white">
        <thead>
          <tr className="border-b border-[#E4E9EE] bg-[#F2F5F8] font-sans text-[10px] font-semibold uppercase tracking-wider text-text-muted">
            <th className="px-3 py-2 text-left">MRP</th>
            <th className="px-3 py-2 text-left">Warna</th>
            <th className="px-3 py-2 text-left">Lengan</th>
            <th className="px-3 py-2 text-right">Qty</th>
            <th className="px-3 py-2 text-right">Rate/pc</th>
            <th className="px-3 py-2 text-right">Jumlah</th>
          </tr>
        </thead>
        <tbody>
          {inv.lines.map((l, idx) => (
            <tr key={idx} className="border-b border-[#EEF1F4] font-sans text-[11.5px] text-[#31414F] last:border-b-0">
              <td className="px-3 py-1.5 font-mono">{l.mrpId}</td>
              <td className="px-3 py-1.5">
                {l.warna}
                {l.usia ? ` (${l.usia})` : ""}
              </td>
              <td className="px-3 py-1.5">{l.lengan}</td>
              <td className="px-3 py-1.5 text-right font-mono">{formatPcs(l.qty)}</td>
              <td className="px-3 py-1.5 text-right font-mono">{formatRupiah(l.ratePerPc)}</td>
              <td className="px-3 py-1.5 text-right font-mono">{formatRupiah(l.amount)}</td>
            </tr>
          ))}
          <tr className="bg-[#F7F9FB] font-sans text-[11.5px] font-semibold text-[#31414F]">
            <td className="px-3 py-1.5" colSpan={3}>
              Total semua warna
            </td>
            <td className="px-3 py-1.5 text-right font-mono">{formatPcs(inv.lines.reduce((s, l) => s + l.qty, 0))}</td>
            <td className="px-3 py-1.5" />
            <td className="px-3 py-1.5 text-right font-mono">{formatRupiah(inv.lines.reduce((s, l) => s + l.amount, 0))}</td>
          </tr>
        </tbody>
      </table>

      <div className="overflow-hidden rounded-md border border-[#E4E9EE] bg-white">
        <div className="bg-[#F2F4F7] px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">Rincian per size &amp; pengiriman</div>
        {breakdown.groups.length === 0 && breakdown.legacyRows.length === 0 && (
          <div className="border-t border-[#F1F4F7] px-3 py-2 font-sans text-[11.5px] text-text-muted">Belum ada data pengiriman untuk invoice ini.</div>
        )}
        <div className="flex flex-col gap-2 border-t border-[#F1F4F7] p-3">
          {breakdown.groups.map((g) => (
            <div key={g.koliId} className="flex flex-col gap-1.5">
              <KoliEkspedisiCard
                koliId={g.koliId}
                noKoli={g.noKoli}
                ekspedisi={g.ekspedisi}
                deliveredAt={g.deliveredAt}
                ekspedisiNote={g.ekspedisiNote}
                ekspedisiNoteAt={g.ekspedisiNoteAt}
                noResi={g.noResi}
                vendorName={vendorName}
              />
              <table className="w-full border-collapse overflow-hidden rounded border border-[#EEF1F4]">
                <thead>
                  <tr className="bg-[#FAFBFC] font-sans text-[9.5px] font-medium uppercase tracking-wider text-text-muted">
                    <th className="px-2.5 py-1 text-left">Item</th>
                    <th className="px-2.5 py-1 text-left">Size</th>
                    <th className="px-2.5 py-1 text-left">Kategori Lengan</th>
                    <th className="px-2.5 py-1 text-right">Qty</th>
                    <th className="px-2.5 py-1 text-right">Nominal</th>
                  </tr>
                </thead>
                <tbody>
                  {g.rows.map((r, idx) => (
                    <tr key={idx} className="border-t border-[#F1F4F7] font-sans text-[11px] text-[#31414F]">
                      <td className="px-2.5 py-1">{r.warna}</td>
                      <td className="px-2.5 py-1 font-mono">{r.size}</td>
                      <td className="px-2.5 py-1">{r.lengan}</td>
                      <td className="px-2.5 py-1 text-right font-mono">{formatPcs(r.qty)}</td>
                      <td className="px-2.5 py-1 text-right font-mono">{formatRupiah(r.nominal)}</td>
                    </tr>
                  ))}
                  <tr className="border-t border-[#F1F4F7] bg-[#FAFBFC] font-sans text-[11px] font-semibold text-[#31414F]">
                    <td className="px-2.5 py-1" colSpan={3}>
                      Subtotal koli ini
                    </td>
                    <td className="px-2.5 py-1 text-right font-mono">{formatPcs(g.totalQty)}</td>
                    <td className="px-2.5 py-1 text-right font-mono">{formatRupiah(g.totalNominal)}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          ))}
          {breakdown.legacyRows.length > 0 && (
            <div className="font-sans text-[10.5px] text-text-muted">
              {formatPcs(breakdown.legacyRows.reduce((s, r) => s + r.qty, 0))} pcs dari data lama (belum tertaut koli, sebelum migrasi pelacakan pengiriman) — lihat tabel ringkas di atas.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** Pembayaran historis satu vendor di satu MRP per KATEGORI PRODUK (Reguler / Kids / Rib / Tunik / Wangky), dari baris invoice yang sudah dibayar.
 *  Tagihan yang mencampur beberapa kategori (satu resi) tetap terbaca per kategori. */
function KategoriHistoryTable({ invoices, mrpId, mrpDetails }: { invoices: VendorInvoice[]; mrpId: string; mrpDetails: MrpDetail[] }) {
  const b = invoiceKategoriBreakdown(invoices, mrpId, mrpDetails);
  const th = "px-3 py-2 text-right";
  // Harga maklon per pcs yang dipakai di invoice (tersimpan di baris invoice), per lengan; kalau satu lengan punya beberapa harga, tiap harga diberi qty-nya.
  const rateCell = (rates: { lengan: string; rate: number; qty: number }[]) => (
    <div className="flex flex-col items-end gap-0.5">
      {(["PENDEK", "PANJANG"] as const).map((l) => {
        const items = rates.filter((r) => r.lengan === l);
        if (items.length === 0) return null;
        return (
          <span key={l} className="whitespace-nowrap font-mono text-[11px]">
            <span className="mr-1.5 font-sans text-[10px] font-medium text-text-muted">{l === "PENDEK" ? "PDK" : "PJG"}</span>
            {items.map((i) => formatRupiah(i.rate) + (items.length > 1 ? ` (${formatPcs(i.qty)})` : "")).join(" · ")}
          </span>
        );
      })}
    </div>
  );
  return (
    <div className="overflow-hidden rounded-md border border-[#E4E9EE] bg-white">
      <table className="w-full border-collapse">
        <thead>
          <tr className="border-b border-[#E4E9EE] bg-[#F2F5F8] font-sans text-[10px] font-semibold uppercase tracking-wider text-text-muted">
            <th className="px-3 py-2 text-left">Kategori produk</th>
            <th className={th}>Pendek</th>
            <th className={th}>Panjang</th>
            <th className={th}>Total qty</th>
            <th className={th} title="Harga maklon per pcs yang tersimpan di baris invoice (dipakai untuk mengajukan tagihan)">
              Harga maklon / pcs
            </th>
            <th className={th}>Nilai</th>
            <th className="px-3 py-2 text-left">Invoice</th>
          </tr>
        </thead>
        <tbody>
          {b.rows.length === 0 && (
            <tr>
              <td colSpan={7} className="px-3 py-3 font-sans text-[11.5px] text-text-muted">
                Tidak ada baris invoice untuk {mrpId} di vendor ini.
              </td>
            </tr>
          )}
          {b.rows.map((r) => (
            <tr key={r.kategori} className="border-b border-[#EEF1F4] font-sans text-[11.5px] text-[#31414F]">
              <td className="px-3 py-1.5 font-semibold text-text-primary">{r.kategori}</td>
              <td className="px-3 py-1.5 text-right font-mono">{formatPcs(r.qtyPendek)}</td>
              <td className="px-3 py-1.5 text-right font-mono">{formatPcs(r.qtyPanjang)}</td>
              <td className="px-3 py-1.5 text-right font-mono">{formatPcs(r.qty)}</td>
              <td className="px-3 py-1.5 text-right">{rateCell(r.rates)}</td>
              <td className="px-3 py-1.5 text-right font-mono">{formatRupiah(r.amount)}</td>
              <td className="px-3 py-1.5 font-mono text-[10.5px] text-text-muted">{r.invoiceIds.join(", ")}</td>
            </tr>
          ))}
          {b.rows.length > 0 && (
            <>
              <tr className="bg-[#F7F9FB] font-sans text-[11.5px] font-semibold text-[#31414F]">
                <td className="px-3 py-1.5">Subtotal</td>
                <td colSpan={2} />
                <td className="px-3 py-1.5 text-right font-mono">{formatPcs(b.qty)}</td>
                <td />
                <td className="px-3 py-1.5 text-right font-mono">{formatRupiah(b.subtotal)}</td>
                <td className="px-3 py-1.5 font-mono text-[10.5px] font-normal text-text-muted">{b.invoiceCount} invoice</td>
              </tr>
              {b.adjustment !== 0 && (
                <tr className="font-sans text-[11.5px] text-[#31414F]">
                  <td className="px-3 py-1.5" colSpan={5}>
                    Denda / reward <span className="text-text-muted">(tingkat invoice, tidak per kategori)</span>
                  </td>
                  <td className={"px-3 py-1.5 text-right font-mono " + (b.adjustment < 0 ? "text-danger-fg" : "text-success-fg")}>
                    {b.adjustment < 0 ? "−" : "+"}
                    {formatRupiah(Math.abs(b.adjustment))}
                  </td>
                  <td />
                </tr>
              )}
              <tr className="border-t border-[#E4E9EE] bg-[#F2F5F8] font-sans text-[11.5px] font-semibold text-text-primary">
                <td className="px-3 py-1.5" colSpan={5}>
                  Total dibayar
                </td>
                <td className="px-3 py-1.5 text-right font-mono">{formatRupiah(b.total)}</td>
                <td />
              </tr>
            </>
          )}
        </tbody>
      </table>
    </div>
  );
}

/** Item 2026-09-10 (feedback: "di payment maklon sertakan no po di list card serta lampiran
 *  foto ekspedisi") -- dulu No PO/MRP & lampiran ekspedisi cuma kelihatan setelah baris
 *  di-expand (lihat InvoiceLinesDetail di atas) -- Finance minta itu langsung terlihat di baris
 *  ringkas, tanpa perlu expand dulu. Kolom ini dipakai KEDUA tabel (siap dibayar & sudah
 *  dibayar) -- reuse `invoiceKoliBreakdown` yang SAMA (bukan pool "semua koli MRP ini" yang
 *  longgar) supaya lampiran yang ditampilkan di sini PASTI koli yang benar-benar menjadi dasar
 *  invoice ini, bukan koli lain yang kebetulan sama MRP-nya (lihat bug fix "warna/lengan lain
 *  bocor" sebelumnya -- prinsip yang sama). Ditaruh di module scope (bukan nested function di
 *  dalam PaymentMaklonPanel) supaya identitas komponennya stabil antar render -- pola sama
 *  InvoiceLinesDetail di atas. */
function LampiranEkspedisiCell({
  inv,
  vendorInvoices,
  mrpDetails,
  staticMrps,
  productionBatches,
  productionResults,
  productionGroupMeta,
  rawInvoices,
  deliveryKolis,
  ekspedisiRates,
  itemSellingPrices,
}: {
  inv: VendorInvoice;
  vendorInvoices: VendorInvoice[];
  mrpDetails: MrpDetail[];
  staticMrps: Mrp[];
  productionBatches: ProductionBatch[];
  productionResults: ProductionResult[];
  productionGroupMeta: ProductionGroupMeta[];
  rawInvoices: RawMaterialInvoice[];
  deliveryKolis: DeliveryKoli[];
  ekspedisiRates: EkspedisiRateRow[];
  itemSellingPrices: ItemSellingPriceRow[];
}) {
  const breakdown = invoiceKoliBreakdown(inv, vendorInvoices, mrpDetails, staticMrps, productionBatches, productionResults, productionGroupMeta, rawInvoices, deliveryKolis, ekspedisiRates, itemSellingPrices);
  if (breakdown.groups.length === 0) {
    return <span className="font-sans text-[11px] text-text-muted">—</span>;
  }
  return (
    <span onClick={(e) => e.stopPropagation()} className="flex flex-col items-start gap-1">
      {breakdown.groups.map((g) => (
        <span key={g.koliId} className="flex items-center gap-1.5 font-sans text-[10.5px] text-[#31414F]">
          <span className="font-medium">{g.ekspedisi || "—"}</span>
          {g.ekspedisiNoteAt ? (
            <button onClick={() => viewEkspedisiPhoto(g.koliId)} className="font-semibold text-action-primary underline">
              Lihat foto
            </button>
          ) : (
            <span className="text-text-muted">foto —</span>
          )}
        </span>
      ))}
    </span>
  );
}

/** Satu baris di Payment Maklon = satu MRP dari satu invoice vendor (migration 0096). Kolom invoicenya berisi tampilan "hanya MRP ini"
 *  (baris, total, penyesuaian, tanggal bayar, penanda transaksi, status bayar); `full` = invoice aslinya. Invoice satu MRP = invoice itu sendiri. */
type PayRow = VendorInvoice & { rowKey: string; part: VendorInvoicePart; full: VendorInvoice };

function payRows(inv: VendorInvoice): PayRow[] {
  return vendorInvoiceParts(inv).map((part) => ({ ...vendorInvoicePartView(inv, part.mrpId), rowKey: `${inv.id}|${part.mrpId}`, part, full: inv }));
}

/** Nomor invoice di kolom pertama; invoice gabungan diberi keterangan bagian MRP ke berapa. */
function InvoiceNo({ row }: { row: PayRow }) {
  const mrpIds = Array.from(new Set(row.full.lines.map((l) => l.mrpId)));
  return (
    <span className="flex flex-col">
      <span className="font-mono font-medium">{row.id}</span>
      {row.part.split && (
        <span className="font-sans text-[10px] text-text-muted" title={`Satu invoice berisi ${mrpIds.join(", ")}; dibayar per MRP`}>
          bagian {row.part.mrpId} dari {mrpIds.length} MRP
        </span>
      )}
    </span>
  );
}

/** Panel "Payment Maklon" — konten diekstrak dari halaman lama /finance/payment-maklon,
 *  sekarang dipakai sebagai satu sub-tab di halaman gabungan /finance/payment.
 *  Retensi sudah dihapus dari alur (keputusan bisnis terbaru) — pembayaran sekarang cuma
 *  1 tahap: lunas penuh sekaligus, lewat payVendorInvoice. */
export function PaymentMaklonPanel() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const vendorInvoices = useMrpStore((s) => s.vendorInvoices);
  const setVendorInvoiceDueDate = useMrpStore((s) => s.setVendorInvoiceDueDate);
  const payVendorInvoices = useMrpStore((s) => s.payVendorInvoices);
  const setVendorInvoicesTxnCreated = useMrpStore((s) => s.setVendorInvoicesTxnCreated);
  const sysadminView = useSysadminMode();
  const setVendorInvoicePaymentProof = useMrpStore((s) => s.setVendorInvoicePaymentProof);
  // Item 2026-09-10 (feedback: breakdown per size + info pengiriman/ekspedisi di detail invoice)
  // -- dibutuhkan `invoiceKoliBreakdown` (lihat InvoiceLinesDetail di atas).
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const staticMrps = useMrpStore((s) => s.staticMrps);
  const productionBatches = useMrpStore((s) => s.productionBatches);
  const productionResults = useMrpStore((s) => s.productionResults);
  const productionGroupMeta = useMrpStore((s) => s.productionGroupMeta);
  const rawInvoices = useMrpStore((s) => s.invoices);
  const deliveryKolis = useMrpStore((s) => s.deliveryKolis);
  const ekspedisiRates = useMrpStore((s) => s.ekspedisiRates);
  const itemSellingPrices = useMrpStore((s) => s.itemSellingPrices);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [actionResult, setActionResult] = useState<string | null>(null);
  const [paying, setPaying] = useState(false);
  // Bukti pembayaran WAJIB sebelum "Bayar Penuh" bisa diklik (owner 2026-10-24, pola sama pembayaran invoice material).
  const [proofFiles, setProofFiles] = useState<AttachFile[]>([]);
  const [rowProofError, setRowProofError] = useState("");
  // Lampirkan bukti belakangan (invoice yang sudah lunas tanpa bukti): baris yang sedang membuka kotak unggahnya.
  const [rowUploadFor, setRowUploadFor] = useState<string | null>(null);
  const [rowFiles, setRowFiles] = useState<AttachFile[]>([]);
  const [rowSaving, setRowSaving] = useState(false);
  // Revisi 2026-09-17 (owner: "ikuti konsep PO Approval -- filter MRP untuk yang akan dipayment,
  // begitu dibayar turun ke tabel di bawah yang di-grouping per MRP", diterapkan sama seperti
  // payment-panel.tsx materi): bagian ATAS = dropdown "No MRP (siap dibayar)" + DataTable invoice
  // APPROVED (checkbox + "Bayar Penuh"). Bagian BAWAH = tabel pohon riwayat (MRP -> Vendor
  // Produksi) untuk invoice yang SUDAH PAID -- state navigasinya independen dari selector atas.
  const [selectedMrpId, setSelectedMrpId] = useState<string>("");
  const [expandedMrpHistory, setExpandedMrpHistory] = useState<string | null>(null);
  const [expandedVendorHistory, setExpandedVendorHistory] = useState<string | null>(null);
  // Sub tab Riwayat Pembayaran: "invoice" = daftar invoice per vendor (semula), "kategori" = pembayaran per kategori produk (owner 2026-11-14).
  const [historyTab, setHistoryTab] = useState<"invoice" | "kategori">("invoice");
  const [shownReadyIds, setShownReadyIds] = useState<Set<string> | null>(null);

  if (!mounted) return null;

  // Satu invoice BISA menyentuh lebih dari 1 MRP sekaligus; Finance membayarnya per MRP, jadi tiap MRP jadi barisnya sendiri dengan
  // nilai, tanggal bayar, penanda transaksi, dan bukti bayar sendiri.
  const allRows = vendorInvoices.flatMap(payRows);
  const readyAll = allRows.filter((r) => r.full.status === "APPROVED" && !r.part.paid);
  const readyMrpIds = Array.from(new Set(readyAll.map((r) => r.part.mrpId))).sort((a, b) => b.localeCompare(a, "id-ID"));
  const effectiveMrpId = selectedMrpId && readyMrpIds.includes(selectedMrpId) ? selectedMrpId : readyMrpIds[0] ?? "";
  const readyRows = readyAll.filter((r) => r.part.mrpId === effectiveMrpId).sort((a, b) => (a.submittedAt < b.submittedAt ? 1 : -1));

  // Riwayat (bagian bawah) -- semua bagian yang sudah dibayar (termasuk dari invoice yang belum lunas semua), MRP -> Vendor Produksi.
  const paidRows = allRows.filter((r) => r.part.paid);
  const historyHierarchy = (() => {
    const map = new Map<string, Map<string, PayRow[]>>();
    for (const row of paidRows) {
      if (!map.has(row.part.mrpId)) map.set(row.part.mrpId, new Map());
      const vendorMap = map.get(row.part.mrpId)!;
      if (!vendorMap.has(row.vendorProduksi)) vendorMap.set(row.vendorProduksi, []);
      vendorMap.get(row.vendorProduksi)!.push(row);
    }
    return map;
  })();
  const historyMrpSummaries = Array.from(historyHierarchy.entries())
    .map(([mrpId, vendorMap]) => ({
      mrpId,
      vendorCount: vendorMap.size,
      invoiceCount: Array.from(vendorMap.values()).reduce((s, l) => s + l.length, 0),
      total: Array.from(vendorMap.values()).reduce((s, l) => s + l.reduce((s2, i) => s2 + vendorInvoiceFinalAmount(i), 0), 0),
    }))
    .sort((a, b) => b.mrpId.localeCompare(a.mrpId, "id-ID"));
  const historyRows = [...paidRows].sort((a, b) => ((a.paidAt ?? "") < (b.paidAt ?? "") ? 1 : -1));
  function historyVendorSummariesForMrp(mrpId: string) {
    return Array.from(historyHierarchy.get(mrpId)?.entries() ?? [])
      .map(([vendor, list]) => ({
        vendor,
        vendorName: VENDOR_PRODUKSI[vendor]?.name ?? vendor,
        list: [...list].sort((a, b) => (a.paidAt ?? "" < (b.paidAt ?? "") ? 1 : -1)),
        invoiceCount: list.length,
        total: list.reduce((s, i) => s + vendorInvoiceFinalAmount(i), 0),
      }))
      .sort((a, b) => a.vendorName.localeCompare(b.vendorName, "id-ID"));
  }

  function toggle(id: string) {
    setActionResult(null);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  // Pilihan bertahan saat pindah MRP, supaya satu transfer untuk dua MRP cukup satu kali bayar dengan satu bukti; isinya selalu
  // ditulis di bar pilihan supaya tidak ada yang ikut terbayar tanpa terlihat.
  const selectedList = readyAll.filter((i) => selected.has(i.part.key));
  // Denda / reward pada invoice gabungan belum diberi MRP: bagian itu tidak bisa dibayar sampai Procurement memilihnya.
  const blockedList = selectedList.filter((i) => i.part.needsMrp);

  // Pembaca file bukti untuk kotak unggah multi-file (PDF/JPG/PNG; gambar besar dikecilkan otomatis).
  async function readProofFile(file: File): Promise<AttachFile | { error: string }> {
    const r = await readProofAsDataUrl(file);
    return "error" in r ? { error: r.error } : { dataUrl: r.dataUrl, fileName: r.fileName };
  }

  // Lampirkan bukti belakangan untuk invoice yang sudah lunas tetapi belum punya bukti (dibayar sebelum aturan ini berlaku).
  async function saveRowProof(invoiceId: string) {
    if (rowFiles.length === 0 || rowSaving) return;
    setRowSaving(true);
    setRowProofError("");
    try {
      await setVendorInvoicePaymentProof([invoiceId], { dataUrl: rowFiles[0].dataUrl, fileName: rowFiles[0].fileName });
      const extraError = await saveExtraAttachments("VENDOR_INVOICE_PROOF", [invoiceId], rowFiles);
      if (extraError) {
        setRowProofError("File utama tersimpan, tetapi file tambahan gagal: " + extraError);
        return;
      }
      setRowFiles([]);
      setRowUploadFor(null);
    } catch {
      // pesan gagal sudah ditampilkan store
    } finally {
      setRowSaving(false);
    }
  }

  async function payAll() {
    // CATATAN: dulu payVendorInvoice dipanggil tanpa `await` di dalam loop -- notifikasi "sukses"
    // & pengosongan seleksi langsung tampil sebelum pembayarannya benar-benar tersimpan, jadi
    // baris masih sempat tampak "Belum dibayar" sampai halaman di-reload manual (pola bug yang
    // sama dengan paying-voucher-wizard.tsx / production-cutting-tab.tsx). Sekarang di-await satu
    // per satu supaya notifikasi baru muncul setelah semuanya benar-benar lunas.
    if (paying || proofFiles.length === 0 || blockedList.length > 0) return;
    setPaying(true);
    try {
      const paidKeys = selectedList.map((i) => i.part.key);
      await payVendorInvoices(paidKeys, { dataUrl: proofFiles[0].dataUrl, fileName: proofFiles[0].fileName });
      // File ke-2 dan seterusnya (kalau ada) disimpan setelah pembayaran tercatat; kegagalannya hanya diberi tahu.
      const extraError = await saveExtraAttachments("VENDOR_INVOICE_PROOF", paidKeys, proofFiles);
      const done = `${paidKeys.length} tagihan dibayar`;
      setActionResult(extraError ? `${done}, tetapi file tambahan gagal diunggah: ${extraError}` : `${done}.`);
      setSelected(new Set());
      setProofFiles([]);
    } catch {
      // pesan gagal sudah ditampilkan store dan perubahan dibatalkan; bukti tetap terisi supaya bisa dicoba lagi
    } finally {
      setPaying(false);
    }
  }

  const readyColumns: ColumnDef<PayRow>[] = [
    { key: "sysadmin", label: "Aksi Sysadmin", default: true, sysadmin: true, render: (inv) => <SysadminActionsBar compact actions={vendorInvoicePaymentCorrections(inv.full, inv.part)} /> },
    { key: "vendor", label: "Vendor", default: true, render: (inv) => VENDOR_PRODUKSI[inv.vendorProduksi]?.name ?? inv.vendorProduksi },
    { key: "noPo", label: "No PO", default: true, render: (inv) => <span className="font-mono">{Array.from(new Set(inv.lines.map((l) => l.mrpId))).join(", ")}</span> },
    {
      key: "total",
      label: "Total tagihan",
      default: true,
      align: "right",
      render: (inv) => {
        const denda = vendorInvoiceAdjustmentTotal(inv, "DENDA");
        const temuan = vendorInvoiceAdjustmentTotal(inv, "TEMUAN_REJECT");
        const reward = vendorInvoiceAdjustmentTotal(inv, "REWARD");
        const finalAmount = vendorInvoiceFinalAmount(inv);
        return (
          <>
            <div className="font-mono font-semibold">{formatRupiah(finalAmount)}</div>
            {inv.part.split && <div className="font-sans text-[10px] text-text-muted">dari total invoice {formatRupiah(vendorInvoiceFinalAmount(inv.full))}</div>}
            {inv.part.needsMrp && <div className="font-sans text-[10px] font-semibold text-danger-fg">Denda / reward belum diberi MRP</div>}
            {(denda > 0 || temuan > 0 || reward > 0) && (
              <div className="font-mono text-[10px] text-text-muted">
                net {formatRupiah(inv.netTagihan)}
                {denda > 0 && ` − denda ${formatRupiah(denda)}`}
                {temuan > 0 && ` − temuan reject ${formatRupiah(temuan)}`}
                {reward > 0 && ` + reward ${formatRupiah(reward)}`}
              </div>
            )}
          </>
        );
      },
    },
    {
      key: "dueDate",
      label: "Tanggal Pembayaran",
      default: true,
      render: (inv) => (
        <span onClick={(e) => e.stopPropagation()}>
          <input
            type="date"
            value={inv.dueDate ?? ""}
            onChange={(e) => setVendorInvoiceDueDate(inv.id, e.target.value, inv.part.split ? inv.part.mrpId : undefined)}
            className="rounded-md border border-[#DDE4EB] px-2 py-1 font-mono text-[11px]"
          />
        </span>
      ),
    },
    { key: "status", label: "Status", default: true, render: (inv) => <StatusPill tone={vendorInvoiceBadge(inv.status).tone}>{vendorInvoiceBadge(inv.status).label}</StatusPill> },
    {
      key: "payment",
      label: "Status Payment",
      default: true,
      render: (inv) => {
        const payment = vendorInvoicePaymentStatus(inv);
        return <StatusPill tone={payment.tone}>{payment.label}</StatusPill>;
      },
    },
    // Penanda Finance "transaksi sudah dibuat" (migration 0091, pola sama Payment Material): transaksi sudah dibuat di bank tetapi bukti bayar belum ada.
    // Invoice TETAP di tabel ini sampai dibayar penuh dengan bukti.
    {
      key: "txnCreated",
      label: "Transaksi",
      default: true,
      render: (inv) => {
        const done = !!inv.txnCreatedAt;
        const info = done ? `Transaksi dibuat${inv.txnCreatedBy ? ` oleh ${inv.txnCreatedBy}` : ""} pada ${formatDate(inv.txnCreatedAt!.slice(0, 10))}` : "Belum ditandai -- klik kalau transaksi (transfer) sudah dibuat";
        return (
          <button
            type="button"
            title={info}
            disabled={sysadminView}
            onClick={(e) => {
              e.stopPropagation();
              void setVendorInvoicesTxnCreated([inv.part.key], !done).catch(() => {});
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
    {
      key: "lampiranEkspedisi",
      label: "Lampiran Ekspedisi",
      // Disembunyikan secara default (owner 2026-10-30): resi dan lampirannya sudah ada di rincian saat baris invoice dibuka.
      default: false,
      render: (inv) => (
        <LampiranEkspedisiCell
          inv={inv}
          vendorInvoices={vendorInvoices}
          mrpDetails={mrpDetails}
          staticMrps={staticMrps}
          productionBatches={productionBatches}
          productionResults={productionResults}
          productionGroupMeta={productionGroupMeta}
          rawInvoices={rawInvoices}
          deliveryKolis={deliveryKolis}
          ekspedisiRates={ekspedisiRates}
          itemSellingPrices={itemSellingPrices}
        />
      ),
    },
    { key: "proposal", label: "Proposal/Invoice", default: true, render: (inv) => <ProposalCell inv={inv.full} mrpId={inv.part.mrpId} vendorInvoices={vendorInvoices} /> },
  ];

  const paidColumns: ColumnDef<PayRow>[] = [
    { key: "sysadmin", label: "Aksi Sysadmin", default: true, sysadmin: true, render: (inv) => <SysadminActionsBar compact actions={vendorInvoicePaymentCorrections(inv.full, inv.part)} /> },
    { key: "vendor", label: "Vendor", default: true, render: (inv) => VENDOR_PRODUKSI[inv.vendorProduksi]?.name ?? inv.vendorProduksi },
    { key: "mrp", label: "MRP", default: true, render: (inv) => inv.part.mrpId },
    { key: "totalQty", aggregate: aggSum((inv) => inv.lines.reduce((s, l) => s + l.qty, 0), (n) => <span className="font-semibold">{formatPcs(n)}</span>), label: "Total qty", default: true, align: "right", render: (inv) => formatPcs(inv.lines.reduce((s, l) => s + l.qty, 0)) },
    { key: "totalPaid", aggregate: aggSum((inv) => vendorInvoiceTotalPaid(inv), (n) => <span className="font-semibold">{formatRupiah(n)}</span>), label: "Total dibayar", default: true, align: "right", render: (inv) => formatRupiah(vendorInvoiceTotalPaid(inv)) },
    { key: "tglLunas", label: "Tanggal Lunas", default: true, render: (inv) => formatDate(inv.paidAt) },
    { key: "pic", label: "PIC Pembayaran", default: true, render: (inv) => <span className="font-sans text-[11px]">{inv.paidBy ?? "-"}</span> },
    {
      key: "buktiBayar",
      label: "Bukti Bayar",
      default: true,
      render: (inv) =>
        inv.buktiBayarAt ? (
          <span onClick={(e) => e.stopPropagation()}>
            <button onClick={() => void viewVendorInvoicePaymentProof(inv.part.proofKey)} className="font-sans text-[11px] font-semibold text-action-primary underline">
              Lihat / Download
            </button>
          </span>
        ) : inv.part.proofKey !== inv.id ? (
          // Bayar per MRP selalu disertai bukti; unggah susulan hanya untuk pembayaran tingkat invoice.
          <span className="font-sans text-[11px] text-text-muted">—</span>
        ) : rowUploadFor === inv.rowKey ? (
          <span onClick={(e) => e.stopPropagation()} className="flex w-[220px] flex-col gap-1">
            <MultiFileInput
              files={rowFiles}
              onChange={setRowFiles}
              readFile={readProofFile}
              accept="application/pdf,image/jpeg,image/png"
              inputClassName="w-full text-[10.5px] file:mr-1.5 file:rounded file:border-0 file:bg-info-bg file:px-2 file:py-0.5 file:font-sans file:text-[10.5px] file:font-semibold file:text-info-fg"
            />
            {rowProofError && <span className="font-sans text-[10px] text-danger-fg">{rowProofError}</span>}
            <span className="flex items-center gap-2">
              <button onClick={() => void saveRowProof(inv.id)} disabled={rowFiles.length === 0 || rowSaving} className="rounded bg-action-primary px-2 py-0.5 font-sans text-[10.5px] font-semibold text-white disabled:opacity-50">
                {rowSaving ? "Menyimpan…" : "Simpan"}
              </button>
              <button onClick={() => { setRowUploadFor(null); setRowFiles([]); setRowProofError(""); }} className="font-sans text-[10.5px] text-text-muted underline">
                Batal
              </button>
            </span>
          </span>
        ) : (
          <span onClick={(e) => e.stopPropagation()} className="flex flex-col gap-0.5">
            <button onClick={() => { setRowUploadFor(inv.rowKey); setRowFiles([]); setRowProofError(""); }} className="text-left font-sans text-[11px] font-semibold text-action-primary underline">
              Upload
            </button>
          </span>
        ),
    },
    {
      key: "lampiranEkspedisi",
      label: "Lampiran Ekspedisi",
      // Disembunyikan secara default (owner 2026-10-30): resi dan lampirannya sudah ada di rincian saat baris invoice dibuka.
      default: false,
      render: (inv) => (
        <LampiranEkspedisiCell
          inv={inv}
          vendorInvoices={vendorInvoices}
          mrpDetails={mrpDetails}
          staticMrps={staticMrps}
          productionBatches={productionBatches}
          productionResults={productionResults}
          productionGroupMeta={productionGroupMeta}
          rawInvoices={rawInvoices}
          deliveryKolis={deliveryKolis}
          ekspedisiRates={ekspedisiRates}
          itemSellingPrices={itemSellingPrices}
        />
      ),
    },
    {
      key: "status",
      label: "Status",
      default: true,
      render: (inv) => {
        const payment = vendorInvoicePaymentStatus(inv);
        return <StatusPill tone={payment.tone}>{payment.label}</StatusPill>;
      },
    },
    { key: "proposal", label: "Proposal/Invoice", default: true, render: (inv) => <ProposalCell inv={inv.full} mrpId={inv.part.mrpId} vendorInvoices={vendorInvoices} /> },
  ];

  function renderInvoiceLinesDetail(inv: PayRow) {
    return (
      <div>
        <InvoiceLinesDetail
          inv={inv}
          vendorInvoices={vendorInvoices}
          mrpDetails={mrpDetails}
          staticMrps={staticMrps}
          productionBatches={productionBatches}
          productionResults={productionResults}
          productionGroupMeta={productionGroupMeta}
          rawInvoices={rawInvoices}
          deliveryKolis={deliveryKolis}
          ekspedisiRates={ekspedisiRates}
          itemSellingPrices={itemSellingPrices}
        />
      </div>
    );
  }

  const shownReady = shownReadyIds ? readyRows.filter((i) => shownReadyIds.has(i.rowKey)) : readyRows;
  const invTotal = (list: VendorInvoice[]) => list.reduce((t, i) => t + vendorInvoiceTotalPaid(i), 0);

  return (
    <>
      {/* Kartu angka (pola PPIC): mengikuti filter tabel siap bayar. */}
      <div className="grid grid-cols-4 gap-3 max-lg:grid-cols-2">
        <KpiCard label="Siap dibayar" value={shownReady.length} sub={`${effectiveMrpId || "semua MRP"} · ${formatRupiah(invTotal(shownReady))}`} accent="orange" />
        <KpiCard label="Dipilih untuk bayar" value={selectedList.length} sub={formatRupiah(invTotal(selectedList))} accent="blue" />
        <KpiCard label="Transaksi belum dibuat" value={shownReady.filter((i) => !i.txnCreatedAt).length} sub="dari invoice yang tampil" accent="purple" />
        <KpiCard label="MRP menunggu bayar" value={readyMrpIds.length} sub={`${readyAll.length} tagihan di semua MRP`} accent="teal" />
      </div>

      <div className="flex items-center gap-3 rounded-lg border border-border-subtle bg-surface-card px-4 py-3.5">
        <div>
          <div className="font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">No MRP (siap dibayar)</div>
          <select
            value={effectiveMrpId}
            onChange={(e) => setSelectedMrpId(e.target.value)}
            className="mt-1 rounded-md border border-[#DDE4EB] px-[11px] py-[9px] font-sans text-[12.5px] font-medium text-text-primary"
          >
            <option value="">— pilih MRP —</option>
            {readyMrpIds.map((id) => (
              <option key={id} value={id}>
                {id} · {readyAll.filter((i) => i.part.mrpId === id).length} invoice siap bayar
              </option>
            ))}
          </select>
        </div>
      </div>

      {!effectiveMrpId && (
        <div className="rounded-lg border border-border-subtle bg-surface-card px-5 py-8 text-center font-sans text-xs text-text-muted">
          Tidak ada invoice vendor yang siap dibayar saat ini.
        </div>
      )}

      {actionResult && (
        <div className="flex items-center gap-2 rounded-lg border border-[#F0DFC2] bg-warning-bg px-5 py-[10px] font-sans text-xs font-medium text-warning-fg">
          {actionResult}
          <button onClick={() => setActionResult(null)} className="ml-auto font-sans text-[11px] font-semibold underline">
            Tutup
          </button>
        </div>
      )}

      {selectedList.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[#CFE0EF] bg-info-bg px-5 py-[10px]">
          <div className="flex w-full flex-wrap items-center gap-1.5">
            {selectedList.map((i) => (
              <span key={i.rowKey} className="flex items-center gap-1.5 rounded border border-[#A8C5DF] bg-white px-2 py-1 font-mono text-[11px] text-text-primary">
                {i.id} · {i.part.mrpId} · {formatRupiah(vendorInvoiceTotalPaid(i))}
                <button type="button" onClick={() => toggle(i.part.key)} aria-label={`Batalkan pilihan ${i.id} ${i.part.mrpId}`} className="font-sans font-semibold text-text-muted">
                  ×
                </button>
              </span>
            ))}
          </div>
          <span className="font-sans text-xs font-medium text-info-fg">
            {selectedList.length} dipilih · {formatRupiah(invTotal(selectedList))}
          </span>
          {!sysadminView && (
            <span className="flex items-center gap-2">
              {selectedList.some((i) => !i.txnCreatedAt) && (
                <button
                  onClick={() => void setVendorInvoicesTxnCreated(selectedList.filter((i) => !i.txnCreatedAt).map((i) => i.part.key), true).catch(() => {})}
                  className="rounded-md border border-[#B7DFC5] bg-white px-2.5 py-[6px] font-sans text-[11.5px] font-semibold text-success-fg"
                >
                  ✓ Tandai transaksi dibuat ({selectedList.filter((i) => !i.txnCreatedAt).length})
                </button>
              )}
              {selectedList.some((i) => !!i.txnCreatedAt) && (
                <button
                  onClick={() => void setVendorInvoicesTxnCreated(selectedList.filter((i) => !!i.txnCreatedAt).map((i) => i.part.key), false).catch(() => {})}
                  className="rounded-md border border-[#CBD5DF] bg-white px-2.5 py-[6px] font-sans text-[11.5px] font-semibold text-text-muted"
                >
                  Batal tandai ({selectedList.filter((i) => !!i.txnCreatedAt).length})
                </button>
              )}
            </span>
          )}
          <div className="flex items-start gap-2 font-sans text-[11.5px] text-info-fg">
            <span className="pt-1 font-semibold">Bukti pembayaran (wajib):</span>
            <div className="w-[260px]">
              <MultiFileInput
                files={proofFiles}
                onChange={setProofFiles}
                readFile={readProofFile}
                accept="application/pdf,image/jpeg,image/png"
                inputClassName="w-full rounded-md border border-[#A8C5DF] bg-white px-2 py-1 text-[11px] file:mr-2 file:rounded file:border-0 file:bg-info-bg file:px-2 file:py-0.5 file:text-[11px] file:font-semibold file:text-info-fg"
              />
            </div>
          </div>
          <button
            onClick={payAll}
            disabled={paying || proofFiles.length === 0 || blockedList.length > 0}
            title={blockedList.length > 0 ? "Procurement belum memilih MRP untuk denda / reward invoice yang dipilih" : proofFiles.length === 0 ? "Upload bukti pembayaran (PDF/JPG/PNG) dulu" : undefined}
            className="rounded-md border border-[#A8C5DF] bg-white px-2.5 py-[6px] font-sans text-[11.5px] font-semibold text-success-fg disabled:cursor-not-allowed disabled:opacity-50"
          >
            {/* Item revisi 2026-09-05: tombol tidak lagi menampilkan status "Memproses..." --
               `disabled={paying}` di atas tetap mencegah dobel klik, cuma tidak lagi terlihat
               user; hasilnya tampil begitu backgroundRefresh selesai (lihat store.ts). */}
            Bayar Penuh
          </button>
          {blockedList.length > 0 && (
            <span className="font-sans text-[11px] font-medium text-danger-fg">
              {blockedList.map((i) => i.id).join(", ")}: minta Procurement memilih MRP untuk denda / reward-nya dulu.
            </span>
          )}
        </div>
      )}

      {effectiveMrpId && (
        <DataTable
          title={`Invoice vendor siap dibayar — ${effectiveMrpId}`}
          columns={readyColumns}
          rows={readyRows}
          keyOf={(inv) => inv.rowKey}
          search={{
            placeholder: "Cari no invoice, vendor, no PO…",
            getText: (inv) => inv.id + " " + (VENDOR_PRODUKSI[inv.vendorProduksi]?.name ?? inv.vendorProduksi) + " " + Array.from(new Set(inv.full.lines.map((l) => l.mrpId))).join(" "),
          }}
          filterDefs={[
            {
              label: "Vendor",
              options: Array.from(new Set(readyRows.map((inv) => VENDOR_PRODUKSI[inv.vendorProduksi]?.name ?? inv.vendorProduksi))).sort(),
              test: (inv, v) => (VENDOR_PRODUKSI[inv.vendorProduksi]?.name ?? inv.vendorProduksi) === v,
            },
            {
              label: "Status",
              options: Array.from(new Set(readyRows.map((inv) => vendorInvoiceBadge(inv.status).label))),
              test: (inv, v) => vendorInvoiceBadge(inv.status).label === v,
            },
            {
              label: "Status Payment",
              options: Array.from(new Set(readyRows.map((inv) => vendorInvoicePaymentStatus(inv).label))),
              test: (inv, v) => vendorInvoicePaymentStatus(inv).label === v,
            },
            { label: "Transaksi", options: ["Sudah dibuat", "Belum dibuat"], test: (inv, v) => (v === "Sudah dibuat" ? !!inv.txnCreatedAt : !inv.txnCreatedAt) },
          ]}
          firstColumnLabel="No Invoice"
          firstColumnRender={(inv) => (
            <span className="flex items-center gap-2.5">
              <span onClick={(e) => e.stopPropagation()}>
                <Checkbox checked={selected.has(inv.part.key)} onChange={() => toggle(inv.part.key)} />
              </span>
              <InvoiceNo row={inv} />
            </span>
          )}
          renderExpanded={renderInvoiceLinesDetail}
          emptyText="Belum ada invoice vendor yang disetujui Procurement untuk MRP ini."
          onFilteredRows={(list) => setShownReadyIds(new Set(list.map((i) => i.rowKey)))}
        />
      )}

      {/* Revisi 2026-09-17 (owner: "jika sudah dipayment maka turun ke tabel di bawah, mencakup
         konsep grouping MRP"): begitu invoice APPROVED dibayar (PAID), otomatis hilang dari daftar
         "siap dibayar" di atas & muncul di sini -- tabel pohon MRP -> Vendor Produksi, MENCAKUP
         SEMUA MRP (bukan cuma yang lagi dipilih di dropdown atas), murni status/histori (tidak ada
         checkbox -- Payment Maklon tidak punya alur "Batalkan Bayar"). */}
      <div className="overflow-hidden border border-border-subtle bg-surface-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-3">
          <span className="font-sans text-[13px] font-semibold text-text-primary">Riwayat Pembayaran</span>
          <span className="flex items-center gap-1 rounded-md border border-[#DDE4EB] bg-white p-0.5 font-sans text-[11.5px] font-semibold">
            {(
              [
                ["invoice", "Per Invoice"],
                ["kategori", "Per Kategori Produk"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setHistoryTab(key)}
                className={"rounded px-2.5 py-1 " + (historyTab === key ? "bg-action-primary text-white" : "text-text-muted hover:text-text-primary")}
              >
                {label}
              </button>
            ))}
          </span>
        </div>
        {historyMrpSummaries.length === 0 && (
          <div className="px-5 py-8 text-center font-sans text-xs text-text-muted">Belum ada invoice vendor yang telah dibayar.</div>
        )}
        {/* Per Invoice (pola PPIC): satu tabel bersama, satu baris per invoice x MRP, kelompok bawaan No. MRP > Vendor. */}
        {historyTab === "invoice" && historyMrpSummaries.length > 0 && (
          <DataTable<PayRow>
            title="Invoice vendor telah dibayar"
            columns={paidColumns}
            rows={historyRows}
            keyOf={(r) => r.rowKey}
            firstColumnLabel="No Invoice"
            firstColumnRender={(inv) => <InvoiceNo row={inv} />}
            defaultGroupBy={["No. MRP", "Vendor"]}
            filterDefs={[
              { label: "No. MRP", options: historyMrpSummaries.map((m) => m.mrpId), test: (r, v) => r.part.mrpId === v },
              { label: "Vendor", options: Array.from(new Set(historyRows.map((r) => VENDOR_PRODUKSI[r.vendorProduksi]?.name ?? r.vendorProduksi))).sort(), test: (r, v) => (VENDOR_PRODUKSI[r.vendorProduksi]?.name ?? r.vendorProduksi) === v },
            ]}
            search={{ placeholder: "Cari no invoice, vendor, MRP…", getText: (r) => r.id + " " + (VENDOR_PRODUKSI[r.vendorProduksi]?.name ?? r.vendorProduksi) + " " + r.part.mrpId }}
            renderExpanded={renderInvoiceLinesDetail}
            emptyText="Belum ada invoice vendor yang telah dibayar."
          />
        )}
        {historyTab === "kategori" && historyMrpSummaries.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead>
                <tr className="border-b-2 border-accent-blue bg-info-bg font-sans text-[10.5px] font-medium uppercase tracking-wider text-info-fg">
                  <th className="px-5 py-[9px] text-left">No MRP / Vendor Produksi</th>
                  <th className="px-3 py-[9px] text-right">Invoice</th>
                  <th className="px-3 py-[9px] text-right">Nilai</th>
                </tr>
              </thead>
              <tbody>
                {historyMrpSummaries.map((m) => {
                  const mrpActive = expandedMrpHistory === m.mrpId;
                  return (
                    <Fragment key={m.mrpId}>
                      <tr
                        onClick={() => {
                          const next = mrpActive ? null : m.mrpId;
                          setExpandedMrpHistory(next);
                          setExpandedVendorHistory(null);
                        }}
                        className={"cursor-pointer border-b border-[#F1F4F7] font-sans text-xs text-[#31414F] hover:bg-[#FAFBFC] " + (mrpActive ? "bg-info-bg" : "")}
                      >
                        <td className="px-5 py-[11px]">
                          <span className="mr-1.5 text-text-muted">{mrpActive ? "▾" : "▸"}</span>
                          <span className="font-mono font-semibold text-text-primary">{m.mrpId}</span>
                          <span className="ml-1.5 font-sans text-[10.5px] text-text-muted">{m.vendorCount} vendor produksi</span>
                        </td>
                        <td className="px-3 py-[11px] text-right font-mono tabular-nums">{m.invoiceCount}</td>
                        <td className="px-3 py-[11px] text-right font-mono tabular-nums font-medium">{formatRupiah(m.total)}</td>
                      </tr>
                      {mrpActive &&
                        historyVendorSummariesForMrp(m.mrpId).map((v) => {
                          const vendorKey = `${m.mrpId}::${v.vendor}`;
                          const vendorActive = expandedVendorHistory === vendorKey;
                          return (
                            <Fragment key={vendorKey}>
                              <tr
                                onClick={() => setExpandedVendorHistory(vendorActive ? null : vendorKey)}
                                className={"cursor-pointer border-b border-[#F1F4F7] bg-[#FBFCFD] font-sans text-[11.5px] text-[#31414F] hover:bg-[#F2F5F8] " + (vendorActive ? "bg-info-bg" : "")}
                              >
                                <td className="py-[10px] pl-10 pr-3">
                                  <span className="mr-1.5 text-text-muted">{vendorActive ? "▾" : "▸"}</span>
                                  <span className="font-medium text-text-primary">{v.vendorName}</span>
                                </td>
                                <td className="px-3 py-[10px] text-right font-mono tabular-nums">{v.invoiceCount}</td>
                                <td className="px-3 py-[10px] text-right font-mono tabular-nums font-medium">{formatRupiah(v.total)}</td>
                              </tr>
                              {vendorActive && (
                                <tr>
                                  <td colSpan={3} className="border-b border-[#F1F4F7] bg-white px-4 py-4 pl-10">
                                    {historyTab === "kategori" ? (
                                      <KategoriHistoryTable invoices={v.list} mrpId={m.mrpId} mrpDetails={mrpDetails} />
                                    ) : (
                                      <DataTable
                                        title="Invoice vendor telah dibayar"
                                        columns={paidColumns}
                                        rows={v.list}
                                        keyOf={(inv) => inv.rowKey}
                                        firstColumnLabel="No Invoice"
                                        firstColumnRender={(inv) => <InvoiceNo row={inv} />}
                                        renderExpanded={renderInvoiceLinesDetail}
                                        emptyText="Belum ada invoice vendor yang telah dibayar."
                                      />
                                    )}
                                  </td>
                                </tr>
                              )}
                            </Fragment>
                          );
                        })}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
