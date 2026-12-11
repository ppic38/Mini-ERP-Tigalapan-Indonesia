"use client";

import { Fragment, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EvidenceButton } from "@/components/mrp/adjustment-evidence";
import { StatusPill } from "@/components/ui/status-pill";
import { PicText } from "@/components/mrp/actor-tag";
import { useMrpStore } from "@/lib/mrp/store";
import { viewVendorInvoicePaymentProof } from "@/lib/mrp/viewVendorInvoiceProof";
import { vendorInvoiceParts } from "@/lib/mrp/vendorInvoiceParts";
import { viewEkspedisiPhoto } from "@/components/mrp/koli-ekspedisi-card";
import { ItemsDetailPanel, summarizeItems } from "@/components/mrp/koli-items-detail";
import {
  formatDate,
  formatDecimal,
  formatPcs,
  formatRupiah,
  hargaMaklonLineRate,
  maklonTipeForWarna,
  invoiceProductionStatus,
  invoiceYieldSummary,
  isBillableKoliItem,
  koliQtyTotals,
  shipmentInvoiceReconciliation,
  productionYieldByWarna,
  productionYieldBySize,
  resiGroupInvoiceLines,
  resiNumberKey,
  vendorCumulativeQtyByTipe,
  adjustmentAmountText,
  adjustmentKindClass,
  adjustmentKindLabel,
  vendorInvoiceAdjustmentTotal,
  vendorInvoiceBadge,
  vendorInvoiceFinalAmount,
  vendorInvoicePaymentStatus,
} from "@/lib/mrp/derive";
import { compareSize } from "@/lib/mrp/sizeOrder";
import type { Lengan, Usia } from "@/lib/mrp/types";

/** Satu NOMOR resi = satu kelompok = satu invoice (owner 2026-11-11), walau koli-kolinya tersimpan di beberapa resi_group_id (lihat resiNumberKey). */
function groupByResi<T extends { noResi?: string; resiGroupId?: string; id: string }>(items: T[]): [string, T[]][] {
  const map = new Map<string, T[]>();
  for (const it of items) {
    const key = resiNumberKey(it);
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(it);
  }
  return Array.from(map.entries());
}

function invoiceLineKeyLocal(mrpId: string, warna: string, lengan: Lengan, usia?: Usia): string {
  return mrpId + "|" + warna + "|" + lengan + "|" + (usia ?? "");
}

/** Panel "Invoice Vendor" — konten diekstrak dari halaman lama Invoice & Payment (sekarang
 *  jadi satu sub-tab di halaman yang sama, berdampingan dengan panel "Invoice Maklon"). Alur
 *  invoice PER-PCS delivered × rate (dibatasi kapasitas vendor), direview Procurement dulu
 *  sebelum dibayar Finance — beda dari "Invoice Maklon" yang per-PO base fee.
 *
 *  Item 2026-09-11 (migration 0026): section "Create Invoice" (checkbox/qty/rate manual)
 *  DIHAPUS TOTAL -- invoice diajukan per grup resi yang sudah delivered penuh (bukan lagi
 *  manual pilih baris).
 *
 *  Revisi 2026-09-23 (owner: "submit invoice itu pindahkan dari halaman Pengiriman ke halaman
 *  Invoice & Payment"): tombol "Submit Invoice" (dan dialog konfirmasinya) SEKARANG di sini,
 *  bukan lagi di app/vendor-maklon/pengiriman/page.tsx -- halaman Pengiriman sekarang cuma
 *  menampilkan status "Sudah diinvoice"/"Belum diinvoice" tanpa aksi. Logika & rumus rate
 *  (hargaMaklonRateInfo + vendorCumulativeQtyByLengan, dikunci server-side juga lewat
 *  submitResiGroupInvoiceAction) DIPINDAH APA ADANYA, tidak diubah. */
export function InvoiceVendorPanel({ vendorId }: { vendorId: string }) {
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const productionBatches = useMrpStore((s) => s.productionBatches);
  const productionResults = useMrpStore((s) => s.productionResults);
  const productionGroupMeta = useMrpStore((s) => s.productionGroupMeta);
  const rawInvoices = useMrpStore((s) => s.invoices);
  const vendorInvoices = useMrpStore((s) => s.vendorInvoices);
  const deliveryKolis = useMrpStore((s) => s.deliveryKolis);
  const hargaMaklon = useMrpStore((s) => s.hargaMaklon);
  const submitResiGroupInvoice = useMrpStore((s) => s.submitResiGroupInvoice);

  const [expandedInvoiceId, setExpandedInvoiceId] = useState("");
  const [expandedMrpKey, setExpandedMrpKey] = useState("");
  const [expandedWarnaKey, setExpandedWarnaKey] = useState("");
  const [expandedReconKey, setExpandedReconKey] = useState("");
  // Revisi 2026-09-24 (owner: "apa bisa detail seperti [Riwayat pengiriman]?"): expand/collapse
  // rincian isi koli per item di kartu "Siap diajukan invoice" -- pola & komponen SAMA PERSIS dengan
  // "Riwayat pengiriman" di app/vendor-maklon/pengiriman/page.tsx (ItemsDetailPanel, koli-items-detail.tsx).
  const [expandedKoli, setExpandedKoli] = useState<Set<string>>(new Set());
  function toggleKoliExpanded(koliId: string) {
    setExpandedKoli((prev) => {
      const next = new Set(prev);
      if (next.has(koliId)) next.delete(koliId);
      else next.add(koliId);
      return next;
    });
  }

  const myInvoices = vendorInvoices.filter((i) => i.vendorProduksi === vendorId);

  // Grup resi yang sudah delivered TAPI belum diinvoice -- siap diajukan. Rate per baris read-only,
  // dihitung dari kapasitas kumulatif TRUE vendor ini (semua PO Produksi historisnya) + tier
  // Standar/PKS Master Data Harga Maklon -- murni pratinjau, server menghitung ulang persis sama.
  const cumulativeByTipe = vendorCumulativeQtyByTipe(vendorId, mrpDetails);
  function rateForLine(l: { mrpId: string; warna: string; lengan: Lengan; usia?: Usia }): number {
    return hargaMaklonLineRate(hargaMaklon, vendorId, maklonTipeForWarna(l.mrpId, l.warna, l.lengan, mrpDetails, l.usia), l.lengan, cumulativeByTipe).rate;
  }
  const deliveredMine = deliveryKolis.filter((k) => k.vendorProduksi === vendorId && k.deliveredAt);
  const recon = shipmentInvoiceReconciliation(vendorId, deliveryKolis, vendorInvoices);
  const reconMismatch = recon.some((r) => r.mismatches.length > 0);
  // Resi yang HANYA berisi reject tidak ditagihkan (owner 2026-10-23) -- tidak muncul sebagai "siap diajukan invoice".
  // Hanya koli yang BELUM diinvoice di tiap nomor resi yang ditawarkan (resi yang sebagian kolinya sudah diinvoice cuma menagih sisanya).
  const readyGroups = groupByResi(deliveredMine)
    .map(([key, kolis]): [string, typeof kolis] => [key, kolis.filter((k) => !k.resiInvoicedAt)])
    .filter(([, kolis]) => kolis.length > 0 && kolis.some((k) => k.items.some(isBillableKoliItem)));

  const [invoiceDialogKoliIds, setInvoiceDialogKoliIds] = useState<string[] | null>(null);
  const [invoiceSubmitting, setInvoiceSubmitting] = useState(false);
  const [invoiceError, setInvoiceError] = useState<string | null>(null);
  function openInvoiceDialog(koliIds: string[]) {
    setInvoiceDialogKoliIds(koliIds);
    setInvoiceError(null);
  }
  function closeInvoiceDialog() {
    setInvoiceDialogKoliIds(null);
    setInvoiceError(null);
  }
  const invoiceDialogLines = invoiceDialogKoliIds ? resiGroupInvoiceLines(invoiceDialogKoliIds, deliveryKolis) : [];
  const invoiceDialogTotal = invoiceDialogLines.reduce((s, l) => s + l.qty * rateForLine(l), 0);
  async function submitInvoiceConfirm() {
    if (!invoiceDialogKoliIds || invoiceSubmitting) return;
    setInvoiceSubmitting(true);
    setInvoiceError(null);
    try {
      await submitResiGroupInvoice(invoiceDialogKoliIds);
      closeInvoiceDialog();
    } catch (e) {
      setInvoiceError(e instanceof Error ? e.message : "Gagal submit invoice.");
    } finally {
      setInvoiceSubmitting(false);
    }
  }

  return (
    <>
      {readyGroups.length > 0 && (
        <div className="overflow-hidden rounded-lg border border-border-subtle bg-surface-card">
          <div className="border-b border-border-subtle px-4 py-3 font-sans text-[13px] font-semibold text-text-primary">
            Siap diajukan invoice ({readyGroups.length} resi)
            <div className="mt-0.5 font-sans text-[11.5px] font-normal text-text-muted md:hidden">Ketuk resi untuk mengajukan invoice.</div>
          </div>
          <div className="vp-ready-list flex flex-col gap-3 px-4 py-3">
            {readyGroups.map(([groupKey, kolis]) => {
              const first = kolis[0];
              const totalWeight = kolis.reduce((s, k) => s + (k.beratKoli ?? 0), 0);
              const koliIds = kolis.map((k) => k.id);
              const qtyTotals = koliQtyTotals(kolis);
              return (
                <div key={groupKey} className="vp-ready-card overflow-hidden rounded-md border border-border-subtle bg-white">
                  {/* HP: satu baris ringkas per resi (No resi + tanggal, lalu ekspedisi · berat · koli · pcs). Seluruh baris
                      adalah tombol Submit Invoice (tombolnya dibentangkan tak terlihat); daftar koli tidak tampil. */}
                  <div className="vp-resi-head vp-ready-head flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-[#F1F4F7] bg-[#F7F9FB] px-3 py-2 font-sans text-[11.5px] text-[#31414F]">
                    <span className="vp-resi-no font-mono font-semibold">{first.noResi || "—"}</span>
                    <span>
                      <span className="max-md:hidden">Ekspedisi: </span>
                      <span className="font-medium">{first.ekspedisi}</span>
                    </span>
                    <span>
                      <span className="max-md:hidden">Total berat: </span>
                      <span className="font-mono">{formatDecimal(totalWeight)} kg</span>
                    </span>
                    <span>
                      <span className="max-md:hidden">Total qty: </span>
                      <span className="font-mono font-semibold max-md:font-normal">{formatPcs(qtyTotals.billable)} pcs</span>
                      <span className="text-text-muted"> · {kolis.length} koli</span>
                    </span>
                    <span className="vp-ready-chev md:hidden" aria-hidden="true">
                      ›
                    </span>
                    <span className="vp-resi-status font-mono text-[11px] text-text-muted">{formatDate(first.deliveredAt)}</span>
                    {first.ekspedisiNoteAt && (
                      <button onClick={() => viewEkspedisiPhoto(first.id)} className="vp-ready-foto font-semibold text-action-primary underline">
                        <span className="max-md:hidden">Lihat / Download foto</span>
                        <span className="md:hidden">Lihat foto</span>
                      </button>
                    )}
                    <Button onClick={() => openInvoiceDialog(koliIds)} variant="primary" size="xs" className="vp-ready-submit ml-auto">
                      Submit Invoice →
                    </Button>
                  </div>
                  {first.ekspedisiNote && <div className="border-b border-[#F1F4F7] px-3 py-1.5 font-sans text-[10.5px] text-text-muted">Catatan: {first.ekspedisiNote}</div>}
                  <div className="m-hide grid grid-cols-4 gap-x-2 border-b border-[#F1F4F7] bg-[#FAFBFC] px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">
                    <span>No MRP</span>
                    <span>No Koli</span>
                    <span>Isi</span>
                    <span className="text-right">Berat (kg)</span>
                  </div>
                  {kolis.map((k) => {
                    const isExpanded = expandedKoli.has(k.id);
                    return (
                      <Fragment key={k.id}>
                        <div className="vp-koli vp-koli-hist m-wrap grid grid-cols-4 items-center gap-x-2 border-b border-[#F1F4F7] px-3 py-1.5 font-sans text-xs text-[#31414F] last:border-b-0 max-md:py-2.5">
                          <span className="vp-koli-mrp font-mono">{k.mrpId}</span>
                          <span className="vp-koli-no font-mono font-medium">
                            <span className="md:hidden">Koli </span>
                            {k.noKoli}
                          </span>
                          <button
                            onClick={() => toggleKoliExpanded(k.id)}
                            className="flex items-center gap-1 text-left font-sans text-xs text-[#31414F] hover:text-action-primary max-md:order-last max-md:basis-full"
                            title="Klik untuk lihat rincian isi koli per item"
                          >
                            {isExpanded ? <ChevronDown className="h-3.5 w-3.5 flex-none text-text-muted" /> : <ChevronRight className="h-3.5 w-3.5 flex-none text-text-muted" />}
                            {summarizeItems(k.items)}
                          </button>
                          <span data-label="Berat (kg)" className="text-right font-mono max-md:ml-auto">{formatDecimal(k.beratKoli ?? 0)}</span>
                        </div>
                        {isExpanded && (
                          <div className="border-b border-[#F1F4F7] bg-[#FAFBFC] px-3 py-3 last:border-b-0">
                            <ItemsDetailPanel items={k.items} />
                          </div>
                        )}
                      </Fragment>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {recon.length > 0 && (
        <div className="overflow-hidden rounded-lg border border-border-subtle bg-surface-card">
          <div className="flex items-center gap-2 border-b border-border-subtle px-4 py-3">
            <span className="font-sans text-[13px] font-semibold text-text-primary">Validasi qty: dikirim vs diinvoice</span>
            {reconMismatch ? <StatusPill tone="warning">ADA SELISIH</StatusPill> : <StatusPill tone="success">SEMUA COCOK</StatusPill>}
          </div>
          <div className="px-4 py-2">
            <div className="grid grid-cols-5 gap-2 py-1.5 font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">
              <span>MRP</span>
              <span className="text-right"><span className="max-md:hidden">Dikirim (sudah diajukan invoice)</span><span className="md:hidden">Sudah diajukan</span></span>
              <span className="text-right">Diinvoice</span>
              <span className="text-right">Selisih</span>
              <span className="text-right"><span className="max-md:hidden">Dikirim, belum diajukan</span><span className="md:hidden">Belum diajukan</span></span>
            </div>
            {recon.map((r) => {
              const diff = r.invoiced - r.shippedInvoiced;
              return (
                <div key={r.mrpId} className="border-t border-[#F1F4F7]">
                  <div className="grid grid-cols-5 items-center gap-2 py-1.5 font-mono text-[11.5px] text-[#31414F]">
                    <span className="font-semibold">{r.mrpId}</span>
                    <span className="text-right">{formatPcs(r.shippedInvoiced)}</span>
                    <span className="text-right">{formatPcs(r.invoiced)}</span>
                    <span className={"text-right font-semibold " + (diff === 0 ? "text-success-fg" : "text-danger-fg")}>{diff === 0 ? "cocok" : (diff > 0 ? "+" : "") + formatPcs(diff)}</span>
                    <span className="text-right text-text-muted">{formatPcs(r.shippedNotInvoiced)}</span>
                  </div>
                  {r.mismatches.map((m) => {
                    const reconKey = r.mrpId + "|" + m.label;
                    const open = expandedReconKey === reconKey;
                    return (
                      <Fragment key={m.label}>
                        <button
                          type="button"
                          onClick={() => setExpandedReconKey(open ? "" : reconKey)}
                          className="grid w-full grid-cols-5 gap-2 pb-1 pl-3 text-left font-mono text-[10.5px] text-danger-fg hover:bg-[#FFF5F5]"
                          title="Lihat resi dan koli yang selisih"
                        >
                          <span className="col-span-1 flex min-w-0 items-center gap-1">
                            {open ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
                            <span className="truncate" title={m.label}>{m.label}</span>
                          </span>
                          <span className="text-right">{formatPcs(m.shipped)}</span>
                          <span className="text-right">{formatPcs(m.invoiced)}</span>
                          <span className="text-right">{formatPcs(m.invoiced - m.shipped)}</span>
                          <span className="text-right font-sans text-[10px] text-text-muted">{open ? "Tutup" : "Lacak koli"}</span>
                        </button>
                        {open && (
                          <div className="mb-2 ml-3 space-y-2 rounded-md border border-[#F4D7D7] bg-[#FFFAFA] px-3 py-2 font-sans text-[11px] text-[#31414F]">
                            {m.traces.length === 0 && <div className="text-text-muted">Resi yang selisih tidak bisa dilacak dari data koli dan invoice.</div>}
                            {m.traces.map((t, ti) => (
                              <div key={t.noResi + "|" + (t.invoiceId ?? "") + "|" + ti}>
                                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
                                  <span className="font-semibold">Resi {t.noResi}</span>
                                  <span className="text-text-muted">{t.invoiceId ? `Invoice ${t.invoiceId}${t.invoiceDate ? " · " + formatDate(t.invoiceDate) : ""}` : "Invoice tidak ditemukan"}</span>
                                  <span className="font-mono">
                                    dikirim {formatPcs(t.shipped)} · diinvoice {formatPcs(t.invoiced)} ·{" "}
                                    <span className="font-semibold text-danger-fg">selisih {(t.invoiced - t.shipped > 0 ? "+" : "") + formatPcs(t.invoiced - t.shipped)}</span>
                                  </span>
                                </div>
                                {t.kolis.length > 0 ? (
                                  <div className="mt-1 overflow-hidden rounded border border-[#EEF1F4] bg-white">
                                    <div className="grid grid-cols-[70px_100px_1fr_60px] gap-2 bg-[#F7F9FB] px-2 py-1 text-[10px] font-medium uppercase tracking-wider text-text-muted">
                                      <span>No. koli</span>
                                      <span>Tgl kirim</span>
                                      <span>Isi per size (sekarang)</span>
                                      <span className="text-right">Qty</span>
                                    </div>
                                    {t.kolis.map((k) => (
                                      <div key={k.koliId} className="grid grid-cols-[70px_100px_1fr_60px] gap-2 border-t border-[#F1F4F7] px-2 py-1 font-mono text-[11px]">
                                        <span className="font-semibold">{k.noKoli}</span>
                                        <span>{formatDate(k.deliveredAt)}</span>
                                        <span>
                                          {[...k.sizes]
                                            .sort((a, b) => compareSize(a.size, b.size))
                                            .map((s) => `${s.size} ${formatPcs(s.qty)}`)
                                            .join(" · ")}
                                        </span>
                                        <span className="text-right">{formatPcs(k.qty)}</span>
                                      </div>
                                    ))}
                                  </div>
                                ) : (
                                  <div className="mt-0.5 text-text-muted">Tidak ada koli warna ini di resi tersebut, tetapi invoicenya menagih {formatPcs(t.invoiced)} pcs.</div>
                                )}
                              </div>
                            ))}
                            <div className="text-[10.5px] leading-[1.5] text-text-muted">
                              Invoice mencatat qty per warna·lengan (tanpa size dan nomor koli). Rincian size di atas adalah isi koli sekarang; bandingkan dengan barang fisik untuk
                              menemukan koli yang isinya berubah sesudah invoice diajukan.
                            </div>
                          </div>
                        )}
                      </Fragment>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="overflow-hidden rounded-lg border border-border-subtle bg-surface-card">
        <div className="border-b border-border-subtle px-4 py-3 font-sans text-[13px] font-semibold text-text-primary">Invoice yang telah dibuat</div>
        <div className="overflow-x-auto">
          <div className="m-fluid min-w-[1290px]">
            <div
              className="m-hide grid items-center gap-x-3 border-b border-border-subtle bg-[#F7F9FB] px-4 py-[9px] font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted"
              style={{ gridTemplateColumns: "110px 1fr 90px 110px 90px 120px 160px 130px 140px" }}
            >
              <span>No Invoice</span>
              <span>MRP</span>
              <span className="text-right">Total qty</span>
              <span>Status</span>
              <span>Tanggal</span>
              <span className="text-right">Total</span>
              <span>Status Payment</span>
              <span>PIC</span>
              <span>Bukti Bayar</span>
            </div>
            {myInvoices.length === 0 && <div className="px-4 py-6 text-center font-sans text-xs text-text-muted">Belum ada invoice.</div>}
            {myInvoices.map((inv) => {
              const invExpanded = expandedInvoiceId === inv.id;
              const totalQtyInv = inv.lines.reduce((s, l) => s + l.qty, 0);
              const payment = vendorInvoicePaymentStatus(inv);
              const finalAmount = vendorInvoiceFinalAmount(inv);
              const denda = vendorInvoiceAdjustmentTotal(inv, "DENDA");
              const temuan = vendorInvoiceAdjustmentTotal(inv, "TEMUAN_REJECT");
              const reward = vendorInvoiceAdjustmentTotal(inv, "REWARD");
              const yieldSummary = invoiceYieldSummary(inv, mrpDetails, productionBatches, productionResults);
              const prodStatus = invoiceProductionStatus(inv, productionGroupMeta, rawInvoices);
              // Finance membayar invoice gabungan per MRP (migration 0096): tiap MRP punya buktinya sendiri. Invoice yang lunas sebelum
              // pemisahan tetap satu bukti (proofKey = id invoice).
              const parts = vendorInvoiceParts(inv);
              const split = parts.length > 1;
              const partProofs = split ? parts.filter((p) => p.buktiBayarAt && p.proofKey !== inv.id) : [];
              return (
                <div key={inv.id}>
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => setExpandedInvoiceId(invExpanded ? "" : inv.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setExpandedInvoiceId(invExpanded ? "" : inv.id);
                      }
                    }}
                    className={
                      "vp-inv-card m-stack m-grid2 grid w-full cursor-pointer items-center gap-x-3 border-b border-[#F1F4F7] px-4 py-[11px] text-left font-sans text-xs text-[#31414F] hover:bg-[#F7F9FB] max-md:py-3" +
                      (inv.status === "PAID" ? " vp-inv-paid" : "") +
                      (inv.buktiBayarAt || partProofs.length > 0 || inv.status === "PAID" ? "" : " vp-inv-nobukti")
                    }
                    style={{ gridTemplateColumns: "110px 1fr 90px 110px 90px 120px 160px 130px 140px" }}
                  >
                    <span className="font-mono font-medium max-md:text-[13px]">{inv.id}</span>
                    <span data-label="MRP" className="max-md:col-span-full">{Array.from(new Set(inv.lines.map((l) => l.mrpId))).join(", ")}</span>
                    <span data-label="Total qty" className="text-right font-mono">{formatPcs(totalQtyInv)}</span>
                    <span data-label="Status">
                      <StatusPill tone={vendorInvoiceBadge(inv.status).tone}>{vendorInvoiceBadge(inv.status).label}</StatusPill>
                    </span>
                    <span data-label="Tanggal" className="font-mono text-[11px] text-text-muted">{inv.submittedAt}</span>
                    <span data-label="Total" className="text-right font-mono font-semibold text-[#31414F]">{formatRupiah(inv.totalTagihan)}</span>
                    <span data-label="Status payment" className="max-md:col-span-full">
                      <StatusPill tone={payment.tone}>{payment.label}</StatusPill>
                    </span>
                    <PicText label={inv.submittedBy} />
                    <span data-label="Bukti bayar" className="max-md:col-span-full" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                      {partProofs.length > 0 ? (
                        <span className="flex flex-wrap gap-1">
                          {partProofs.map((p) => (
                            <Button key={p.mrpId} onClick={() => void viewVendorInvoicePaymentProof(p.proofKey)} variant="accent" size="xs">
                              Bukti bayar {p.mrpId}
                            </Button>
                          ))}
                        </span>
                      ) : inv.buktiBayarAt ? (
                        <Button onClick={() => void viewVendorInvoicePaymentProof(inv.id)} variant="accent" size="xs">
                          Lihat bukti bayar
                        </Button>
                      ) : inv.status === "PAID" ? (
                        <span className="font-sans text-[11px] text-text-muted">Belum dilampirkan</span>
                      ) : (
                        <span className="font-sans text-[11px] text-text-muted">—</span>
                      )}
                    </span>
                  </div>
                  {invExpanded && (
                    <button type="button" aria-label="Tutup detail invoice" onClick={() => setExpandedInvoiceId("")} className="vp-inv-backdrop md:hidden" />
                  )}
                  {invExpanded && (
                    <div
                      className="vp-inv-sheet border-b border-[#F1F4F7] bg-[#FAFBFC] px-6 py-3 max-md:px-3"
                      onClick={(e) => {
                        // HP: popup tertutup saat diketuk di mana saja kecuali tombol (baris warna ›).
                        if (window.matchMedia("(width < 64rem)").matches && !(e.target as HTMLElement).closest("button")) setExpandedInvoiceId("");
                      }}
                    >
                      <div className="vp-inv-sheet-head md:hidden">
                        <span className="font-mono font-semibold">{inv.id}</span>
                        <StatusPill tone={vendorInvoiceBadge(inv.status).tone}>{vendorInvoiceBadge(inv.status).label}</StatusPill>
                      </div>
                      {/* HP: satu kotak ringkas -- Tagihan akhir sebaris dengan nilainya, denda/reward di bawahnya, lalu jatuh tempo · yield. */}
                      <div className="vp-inv-sum md:hidden">
                        <div className="vp-inv-sum-row">
                          <span className="vp-inv-sum-label">Tagihan akhir</span>
                          <span className="vp-inv-sum-total">{formatRupiah(finalAmount)}</span>
                        </div>
                        {inv.adjustments
                          ?.filter((a) => a.kind !== "TIDAK_ADA")
                          .map((a) => (
                            <div key={a.id}>
                              <div className="vp-inv-sum-adj">
                                <span className="min-w-0 truncate">
                                  <span className={adjustmentKindClass(a.kind)}>{adjustmentKindLabel(a.kind)}</span> · {a.label}
                                  {split && a.mrpId ? ` · ${a.mrpId}` : ""}
                                </span>
                                <span className={adjustmentKindClass(a.kind)}>{adjustmentAmountText(a)}</span>
                              </div>
                              <EvidenceButton adjustment={a} />
                            </div>
                          ))}
                        <div className="vp-inv-sum-meta">
                          {!split && <span>Jatuh tempo {inv.dueDate ? formatDate(inv.dueDate) : "—"}</span>}
                          <span>Yield {yieldSummary.yieldPct.toFixed(1)}%</span>
                          {prodStatus && (
                            <StatusPill tone={prodStatus.label === "DELAY" ? "danger" : prodStatus.label === "ONTIME" ? "success" : "info"}>
                              {prodStatus.label}
                              {prodStatus.days > 0 ? ` ${prodStatus.days}H` : ""}
                            </StatusPill>
                          )}
                        </div>
                      </div>
                      {(inv.adjustments?.length ?? 0) > 0 && (
                    <div className="vp-inv-adj mb-3 rounded-md border border-[#E4E9EE] bg-white p-3 max-md:hidden">
                      <div className="font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">
                        <span className="max-md:hidden">Penyesuaian dari Procurement</span>
                        <span className="md:hidden">Penyesuaian</span>
                      </div>
                      {inv.adjustments.map((a) => (
                        <div key={a.id} className="mt-1.5 flex items-center justify-between gap-2 font-sans text-[11.5px] text-[#31414F]">
                          <span>
                            <span className={adjustmentKindClass(a.kind)}>{adjustmentKindLabel(a.kind)}</span>
                            {" — "}
                            {a.label}
                            {a.note && <span className="text-text-muted"> ({a.note})</span>}
                            {split && a.mrpId && <span className="ml-1.5 font-mono text-[10.5px] text-text-muted">{a.mrpId}</span>}
                          </span>
                          <span className="flex items-center gap-2 font-mono">
                            <EvidenceButton adjustment={a} />
                            {adjustmentAmountText(a)}
                          </span>
                        </div>
                      ))}
                      <div className="mt-2 flex items-center justify-between border-t border-[#F1F4F7] pt-2 font-sans text-[11.5px] font-semibold text-[#31414F] max-md:hidden">
                        <span>Total tagihan akhir</span>
                        <span className="font-mono">{formatRupiah(finalAmount)}</span>
                      </div>
                      <div className="mt-0.5 font-sans text-[10px] text-text-muted max-md:hidden">
                        Net tagihan {formatRupiah(inv.netTagihan)} {denda > 0 && `− denda ${formatRupiah(denda)} `}
                        {temuan > 0 && `− temuan reject ${formatRupiah(temuan)} `}
                        {reward > 0 && `+ reward ${formatRupiah(reward)}`}
                      </div>
                    </div>
                  )}
                  {split && (
                    <div className="mb-3 rounded-md border border-[#E4E9EE] bg-white p-3">
                      <div className="font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">Pembayaran dipisah per MRP</div>
                      {parts.map((p) => (
                        <div key={p.mrpId} className="mt-1.5 flex flex-wrap items-center justify-between gap-2 border-t border-[#F1F4F7] pt-1.5 font-sans text-[11.5px] text-[#31414F]">
                          <span className="font-mono font-semibold">{p.mrpId}</span>
                          <span className="font-mono">{formatRupiah(p.amount)}</span>
                          <span className={p.paid ? "font-semibold text-success-fg" : "text-text-muted"}>
                            {p.paid ? `Dibayar ${p.paidAt ? formatDate(p.paidAt) : ""}` : `Belum dibayar${p.dueDate ? ` · jatuh tempo ${formatDate(p.dueDate)}` : ""}`}
                          </span>
                          {p.buktiBayarAt ? (
                            <Button onClick={() => void viewVendorInvoicePaymentProof(p.proofKey)} variant="accent" size="xs">
                              Bukti bayar {p.mrpId}
                            </Button>
                          ) : (
                            <span className="text-text-muted">—</span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">
                    <span className="max-md:hidden">Lampiran — detail per MRP</span>
                    <span className="md:hidden">Rincian per warna</span>
                  </div>
                  <div className="m-hide mt-2 grid grid-cols-4 gap-2 font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">
                    <span>MRP</span>
                    <span className="text-right">Qty diinvoice</span>
                    <span className="text-right">Harga maklon</span>
                    <span className="text-right">Nilai</span>
                  </div>
                  {inv.lines.map((line) => {
                    const mrpKey = inv.id + "|" + line.mrpId + "|" + line.warna + "|" + line.lengan + "|" + (line.usia ?? "");
                    const mrpExpanded = expandedMrpKey === mrpKey;
                    // HP: ringkasan yield warna·lengan ini ditampilkan langsung di barisnya (fungsi yang sama dengan rincian desktop).
                    const lineYield = productionYieldByWarna(line.mrpId, vendorId, mrpDetails, productionBatches, productionResults).find(
                      (r) => r.warna === line.warna && r.lengan === line.lengan,
                    );
                    return (
                      <div key={mrpKey}>
                        <button
                          onClick={() => {
                            setExpandedMrpKey(mrpExpanded ? "" : mrpKey);
                            setExpandedWarnaKey("");
                          }}
                          className={
                            "vp-inv-line m-stack m-grid2 grid w-full grid-cols-4 items-center gap-2 border-t border-[#F1F4F7] py-1.5 text-left font-mono text-[11.5px] text-action-primary max-md:py-2.5" +
                            (mrpExpanded ? " is-open" : "") +
                            (new Set(inv.lines.map((l) => l.mrpId)).size > 1 ? " vp-inv-multi" : "")
                          }
                        >
                          <span>
                            <span className="vp-inv-line-mrp">{line.mrpId}</span>{" "}
                            <span className="vp-inv-line-wl text-[#94A3B0]">
                              <span className="max-md:hidden">(</span>
                              {line.warna} · {line.lengan}
                              {line.usia ? " · " + line.usia : ""}
                              <span className="max-md:hidden">)</span>
                            </span>
                          </span>
                          <span data-label="Qty diinvoice" className="text-right">{formatPcs(line.qty)}</span>
                          <span data-label="Harga maklon" className="text-right">
                            <span className="mr-1.5 rounded bg-info-bg px-1.5 py-0.5 text-[10px] font-semibold text-info-fg">{(() => { const tipe = maklonTipeForWarna(line.mrpId, line.warna, line.lengan, mrpDetails, line.usia); return (<><span className="max-md:hidden">{tipe}</span><span className="md:hidden">{tipe === "PJG" ? "Panjang" : tipe === "PDK" ? "Pendek" : tipe}</span></>); })()}</span>
                            {formatRupiah(line.ratePerPc)}/pcs
                          </span>
                          <span data-label="Nilai" className="text-right">{formatRupiah(line.amount)}</span>
                          {lineYield && (
                            <span className="vp-inv-line-yield md:hidden">
                              Yield <b>{lineYield.yieldPct.toFixed(1)}%</b> · Reject <b className="text-danger-fg">{lineYield.reject}</b> · Rework{" "}
                              <b className="text-rework-fg">{lineYield.rework}</b>
                            </span>
                          )}
                        </button>
                        {mrpExpanded && lineYield && (
                          <div className="vp-inv-sizes md:hidden">
                            <div className="vp-inv-size-head">
                              <span>Size</span>
                              <span>PO</span>
                              <span>Cutting</span>
                              <span>Finish Good</span>
                              <span>Reject</span>
                              <span>Rework</span>
                              <span>Yield</span>
                            </div>
                            {productionYieldBySize(line.mrpId, line.warna, line.lengan, mrpDetails, productionBatches, productionResults).map((s) => (
                              <div key={s.size} className="vp-inv-size m-stack m-grid2 grid items-center font-mono text-[11px] text-[#31414F]">
                                <span className="font-semibold">{s.size}</span>
                                <span data-label="Qty PO">{s.target}</span>
                                <span data-label="Hasil cutting">{s.cutting}</span>
                                <span data-label="Finish good">{s.finishGood}</span>
                                <span data-label="Reject" className="text-danger-fg">{s.reject}</span>
                                <span data-label="Rework" className="text-rework-fg">{s.rework}</span>
                                <span data-label="Yield">{s.yieldPct.toFixed(1)}%</span>
                              </div>
                            ))}
                          </div>
                        )}
                        {mrpExpanded && (
                          <div className="vp-inv-warna-wrap ml-3 border-l border-[#DDE4EB] py-1.5 pl-3">
                            {/* Item 18.5: "Qty PO/cutting" dipecah jadi 2 kolom terpisah -- "Qty PO"
                                (rencana MRP, targetSizesForGroup) vs "Hasil Cutting" (aktual,
                                cuttingSizesForGroup) -- dulu disamakan/di-label seolah 1 angka yang
                                sama, padahal keduanya legitim beda begitu hasil cutting sudah diisi. */}
                            <div className="m-hide grid grid-cols-8 gap-2 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">
                              <span>Warna / lengan</span>
                              <span className="text-right">Qty PO</span>
                              <span className="text-right">Hasil Cutting</span>
                              <span className="text-right">Finish good</span>
                              <span className="text-right">Reject</span>
                              <span className="text-right">Rework</span>
                              <span className="text-right">Yield</span>
                              <span />
                            </div>
                            {/* BUG FIX (2026-09-10, owner-reported): productionYieldByWarna cuma difilter
                                mrpId+vendorProduksi -- mengembalikan SEMUA warna/lengan yang punya batch
                                produksi di MRP ini, bukan cuma warna/lengan baris invoice ini (`line`). Tanpa
                                filter ini, warna LAIN yang kebetulan juga sedang cutting di MRP yang sama (mis.
                                belum FG-confirmed sama sekali, belum pernah dikirim/diinvoice) ikut "bocor"
                                muncul di breakdown baris invoice yang sebenarnya cuma untuk 1 warna/lengan. */}
                            {productionYieldByWarna(line.mrpId, vendorId, mrpDetails, productionBatches, productionResults)
                              .filter((r) => r.warna === line.warna && r.lengan === line.lengan)
                              .map((r) => {
                              const warnaKey = mrpKey + "|" + r.warna + "|" + r.lengan;
                              const warnaExpanded = expandedWarnaKey === warnaKey;
                              return (
                                <div key={warnaKey}>
                                  <button
                                    onClick={() => setExpandedWarnaKey(warnaExpanded ? "" : warnaKey)}
                                    className="m-stack m-grid2 grid w-full grid-cols-8 items-center gap-2 border-t border-[#F1F4F7] py-1.5 text-left font-sans text-[11px] text-[#31414F] max-md:py-2.5"
                                  >
                                    <span className="font-medium">
                                      {r.warna} · {r.lengan}
                                    </span>
                                    <span data-label="Qty PO" className="text-right font-mono">{r.target}</span>
                                    <span data-label="Hasil cutting" className="text-right font-mono">{r.cutting}</span>
                                    <span data-label="Finish good" className="text-right font-mono">{r.finishGood}</span>
                                    <span data-label="Reject" className="text-right font-mono text-danger-fg">{r.reject}</span>
                                    <span data-label="Rework" className="text-right font-mono text-rework-fg">{r.rework}</span>
                                    <span data-label="Yield" className="text-right font-mono">{r.yieldPct.toFixed(1)}%</span>
                                    <span className="text-right font-semibold text-action-primary">{warnaExpanded ? "Sembunyikan" : "By size →"}</span>
                                  </button>
                                  {warnaExpanded && (
                                    <div className="ml-3 border-l border-[#DDE4EB] pl-3">
                                      <div className="m-hide grid grid-cols-7 gap-2 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">
                                        <span>Size</span>
                                        <span className="text-right">Qty PO</span>
                                        <span className="text-right">Hasil Cutting</span>
                                        <span className="text-right">Finish good</span>
                                        <span className="text-right">Reject</span>
                                        <span className="text-right">Rework</span>
                                        <span className="text-right">Yield</span>
                                      </div>
                                      {productionYieldBySize(line.mrpId, r.warna, r.lengan as Lengan, mrpDetails, productionBatches, productionResults).map((s) => (
                                        <div key={s.size} className="m-stack m-grid2 grid grid-cols-7 items-center gap-2 border-t border-[#F1F4F7] py-1 font-mono text-[11px] text-[#31414F] max-md:py-2">
                                          <span className="font-semibold">Size {s.size}</span>
                                          <span data-label="Qty PO" className="text-right">{s.target}</span>
                                          <span data-label="Hasil cutting" className="text-right">{s.cutting}</span>
                                          <span data-label="Finish good" className="text-right">{s.finishGood}</span>
                                          <span data-label="Reject" className="text-right text-danger-fg">{s.reject}</span>
                                          <span data-label="Rework" className="text-right text-rework-fg">{s.rework}</span>
                                          <span data-label="Yield" className="text-right">{s.yieldPct.toFixed(1)}%</span>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
          </div>
        </div>
      </div>

      {/* Dialog "Submit Invoice" -- qty & rate read-only (dihitung ulang server-side juga, lihat
          submitResiGroupInvoiceAction), rate terkunci ke tier Standar/PKS Harga Maklon dari
          kapasitas kumulatif vendor. */}
      {invoiceDialogKoliIds && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-[#0B131B]/45 p-4">
          <div className="vp-sub-dialog max-h-[92vh] w-full max-w-[720px] overflow-y-auto rounded-lg bg-white shadow-[0_8px_24px_rgba(11,19,27,.2)] max-md:rounded-2xl">
            <div className="border-b border-border-subtle px-5 py-3.5">
              <span className="font-sans text-[13px] font-semibold text-text-primary max-md:hidden">Submit Invoice — {invoiceDialogKoliIds.length} koli</span>
              {/* HP: popup dibuka dari baris resi, jadi No resi ditampilkan supaya jelas resi mana yang diajukan. */}
              <div className="md:hidden">
                <div className="font-sans text-[15px] font-semibold text-text-primary">Submit Invoice</div>
                <div className="mt-0.5 font-sans text-[12px] text-text-muted">
                  <span className="font-mono font-semibold text-text-primary">{deliveryKolis.find((k) => k.id === invoiceDialogKoliIds[0])?.noResi || "—"}</span>
                  {" · "}
                  {invoiceDialogKoliIds.length} koli
                </div>
              </div>
            </div>
            <div className="px-5 py-4">
              <div className="overflow-hidden rounded-md border border-[#E4E9EE]">
                <div className="m-hide grid grid-cols-[1fr_1.2fr_0.9fr_70px_100px_120px] gap-x-2 bg-[#F2F5F8] px-3 py-1.5 font-sans text-[10px] font-semibold uppercase tracking-wider text-text-muted">
                  <span>MRP</span>
                  <span>Warna</span>
                  <span>Lengan</span>
                  <span className="text-right">Qty</span>
                  <span className="text-right">Rate/pc</span>
                  <span className="text-right">Nilai</span>
                </div>
                {invoiceDialogLines.map((l) => (
                  <div key={invoiceLineKeyLocal(l.mrpId, l.warna, l.lengan, l.usia)} className="vp-sub-line m-stack m-grid2 grid grid-cols-[1fr_1.2fr_0.9fr_70px_100px_120px] items-center gap-x-2 border-t border-[#EEF1F4] px-3 py-1.5 font-sans text-[11.5px] text-[#31414F] max-md:py-2.5">
                    <span className="font-mono">{l.mrpId}</span>
                    <span data-label="Warna">
                      {l.warna}
                      {l.usia ? ` (${l.usia})` : ""}
                    </span>
                    <span data-label="Lengan">{l.lengan}</span>
                    <span data-label="Qty" className="text-right font-mono">{l.qty} pcs</span>
                    <span data-label="Rate/pc" className="text-right font-mono">{formatRupiah(rateForLine(l))}</span>
                    <span data-label="Nilai" className="text-right font-mono">{formatRupiah(l.qty * rateForLine(l))}</span>
                  </div>
                ))}
                <div className="m-wrap grid grid-cols-[1fr_1.2fr_0.9fr_70px_100px_120px] gap-x-2 border-t border-[#EEF1F4] bg-[#F7F9FB] px-3 py-1.5 font-sans text-[11.5px] font-semibold text-[#31414F] max-md:justify-between max-md:py-2.5">
                  <span className="col-span-3">Total invoice</span>
                  <span className="text-right font-mono">{invoiceDialogLines.reduce((sum, l) => sum + l.qty, 0)} pcs</span>
                  <span className="col-span-2 text-right font-mono">{formatRupiah(invoiceDialogTotal)}</span>
                </div>
              </div>
              {invoiceError && <div className="mt-2 font-sans text-[10.5px] text-danger-fg">{invoiceError}</div>}
            </div>
            <div className="flex justify-end gap-2 border-t border-border-subtle px-5 py-3.5">
              <button onClick={closeInvoiceDialog} className="rounded-md border border-[#CBD5DF] bg-white px-3.5 py-[7px] font-sans text-xs font-semibold text-action-primary max-md:min-h-11 max-md:rounded-full max-md:px-5 max-md:text-[13px]">
                Batal
              </button>
              <Button onClick={submitInvoiceConfirm} disabled={invoiceSubmitting} variant="primary" size="sm" className="max-md:min-h-11 max-md:flex-1 max-md:rounded-full max-md:text-[13px]">
                Submit Invoice
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
