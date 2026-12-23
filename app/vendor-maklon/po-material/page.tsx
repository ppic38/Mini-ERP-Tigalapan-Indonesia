"use client";

import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { AppShell } from "@/components/shell/app-shell";
import { lencanaSeragam, StatusPill } from "@/components/ui/status-pill";
import { DataTable, type ColumnDef } from "@/components/mrp/data-table";
import { VendorAuthGuard } from "@/components/mrp/vendor-auth-guard";
import { useMrpStore } from "@/lib/mrp/store";
import { addDays, compareNewestFirst, formatDate, formatDecimal, formatPcs, invoiceBadge, mrpDetailFor } from "@/lib/mrp/derive";
import { VENDOR_PRODUKSI } from "@/lib/mrp/seed";
import { ownedReceivedRolls, rollMoves, summarizeRollAdjust, type RollAdjustSummary } from "@/lib/mrp/rollAdjust";
import { isSafetyStockVendor } from "@/lib/mrp/safetyStock";
import type { Lengan, RawMaterialInvoice } from "@/lib/mrp/types";
import { jenisTampilanOf, sortByJenis } from "@/lib/mrp/kategoriTampilan";
import { seenPoKey, useMarkPoSeen } from "@/lib/shell/seen-po";
// Revisi 2026-09-19: link Bukti PV & Bukti Bayar (revisi 2026-09-06) dicabut lagi dari halaman ini
// -- owner: vendor produksi tidak perlu melihat lampiran PV/bukti bayar di PO Material Saya.

/** Lencana status di halaman ini. Revisi 2026-10-12 (owner): status RECEIVING ditampilkan hijau dengan nama yang dikenal vendor, sama
 *  dengan menu Good Receive. Revisi 2026-12-21 (owner): tulisannya "GOOD RECEIVE" (bukan "GOOD RECEIPT") di modul vendor.
 *  Hanya tampilan portal vendor -- nilai status di data tidak berubah. */
function materialStatusBadge(status: string): { label: string; tone: "neutral" | "info" | "warning" | "success" | "danger" | "rework" | "active" | "locked" | "done" } {
  if (status === "RECEIVING") return { label: "GOOD RECEIVE", tone: "success" };
  return invoiceBadge(status as RawMaterialInvoice["status"]);
}

const REMARK_BY_STATUS: Record<string, string> = {
  WAITING_INVOICE: "Menunggu invoice supplier",
  INVOICED: "Menunggu payment",
  PAID: "Menunggu dikirim procurement",
  DELIVERY: "Menunggu diterima",
  RECEIVING: "Sedang diterima",
  WAITING_PRODUCTION: "Siap dipakai produksi",
  PRODUCTION_DONE: "Sudah dipakai produksi",
};

// Item revisi 2026-09-17 (owner: "PO Material Saya -- hierarki sama seperti PO Produksi Saya"):
// PO Produksi Saya (po-produksi/page.tsx) 1 baris = 1 PO (bukan 1 baris per invoice/event), dengan
// rincian aduan pola dibuka lewat expand. PO Material Saya dulu 1 baris = 1 invoice ATAU 1 PO
// yang "waiting-invoice" -- 1 PO material yang sudah diinvoice beberapa kali (mis. invoice
// susulan/PV pengganti klaim) muncul sebagai BEBERAPA baris top-level terpisah, tidak konsisten
// dengan PO Produksi Saya. Sekarang disamakan: 1 baris = 1 PO material, rincian per invoice
// (termasuk yang masih waiting-invoice) dipindah ke expand -- InvoiceSub di bawah.
//
// Item revisi 2026-09-17 lanjutan (owner: "grouping jadi level MRP dulu, baru per nomor invoice,
// diklik baru tampil detail"): satu No. MRP bisa punya beberapa PO material (kelihatan di
// screenshot -- MRP-W36 muncul 6x sebagai baris terpisah). Sekarang level top DataTable dikumpulkan
// per MRP (MrpGroup), rincian per PO+invoice dipindah ke dalam expand (InvoiceListExpanded di
// bawah) -- baris invoice di situ baru menampilkan detail (tanggal, warna, bukti) kalau diklik,
// jadi ada 2 tingkat klik: buka grup MRP -> klik salah satu invoice/PO di dalamnya.
type InvoiceSub = {
  invoiceId: string;
  /** No. invoice supplier yang diinput Procurement (Paying Voucher). */
  noInvoiceVendor?: string;
  colorDetail: { warna: string; lengan: Lengan; roll: number }[];
  /** Item tambahan (Rib/Kerah/Manset/dst) invoice ini, dipakai untuk kolom kg per warna. */
  addBuys: { item: string; warna: string; beratKg: number }[];
  roll: number;
  /** Estimasi pcs produksi dari roll invoice ini (pcs per roll aduan warna·lengan x roll invoice). 0 = belum ada aduan. */
  estPcs: number;
  /** Roll invoice ini yang sudah ditandai diterima di Good Receive. */
  rollDiterima: number;
  status: string;
  deliveredAt?: string;
  receivedAt?: string;
  productionStart?: string;
};

type PoRow = {
  poId: string;
  supplier: string;
  totalRoll: number;
  waitingRoll: number;
  /** Roll pesanan awal per warna·lengan (PO.colorBreakdown), dasar rincian penyesuaian roll. */
  rollByColor: { warna: string; lengan: Lengan; roll: number }[];
  /** Rincian warna roll yang sudah dipesan di PO tapi belum punya invoice supplier (PO.colorBreakdown dikurangi invoicedByColor). */
  waitingByColor: { warna: string; lengan: Lengan; roll: number }[];
  /** Estimasi pcs dari roll yang masih menunggu invoice (rata-rata pcs per roll aduan vendor ini di MRP itu). */
  waitingEstPcs: number;
  invoices: InvoiceSub[];
};

type Row = {
  mrpId: string;
  poCount: number;
  invoiceCount: number;
  suppliers: string;
  /** Roll rencana (PO material MRP ini ke vendor ini). */
  totalRoll: number;
  waitingRoll: number;
  /** Roll yang sudah ditandai diterima di Good Receive. */
  rollDiterima: number;
  /** Roll yang sudah diresting (masuk produksi). */
  rollDiproduksi: number;
  /** Penyesuaian roll antar MRP (stok / pindah / tambahan); hanya terisi untuk vendor safety stock (Konveksi Makassar). */
  adjust?: RollAdjustSummary;
  /** Roll milik MRP ini (setelah penyesuaian) yang sudah diterima di Good Receive. */
  rollDiterimaSaatIni?: number;
  /** Target produksi (pcs): total qty PO Produksi vendor ini untuk MRP ini (PO awal + susulan). */
  targetPcs: number;
  status: MrpMaterialStatus;
  pos: PoRow[];
};

const STATUS_RANK = ["WAITING_INVOICE", "INVOICED", "PAID", "DELIVERY", "RECEIVING", "WAITING_PRODUCTION", "PRODUCTION_DONE"];

type MrpMaterialStatus = { label: string; tone: ReturnType<typeof materialStatusBadge>["tone"]; remark: string };

/** Status 1 No. MRP (owner 2026-12-11): dibandingkan jumlah roll MRP vs roll yang sudah diterima. Ada yang diterima tapi belum semua = SEBAGIAN
 *  DITERIMA (kuning), semua diterima = GOOD RECEIVE (hijau). Belum ada yang diterima: tahap invoice PALING AWAL (yang masih ditunggu), bukan
 *  yang paling maju -- dulu satu invoice diterima membuat seluruh MRP tampil GOOD RECEIVE walau invoice lain masih INVOICED. */
function mrpMaterialStatus(totalRoll: number, rollDiterima: number, waitingRoll: number, invoiceStatuses: string[]): MrpMaterialStatus {
  if (rollDiterima > 0) {
    return rollDiterima >= totalRoll
      ? { label: "GOOD RECEIVE", tone: "success", remark: "Semua roll sudah diterima" }
      : { label: "SEBAGIAN DITERIMA", tone: "warning", remark: `${rollDiterima} dari ${totalRoll} roll sudah diterima` };
  }
  const statuses = waitingRoll > 0 || invoiceStatuses.length === 0 ? ["WAITING_INVOICE", ...invoiceStatuses] : invoiceStatuses;
  const earliest = statuses.reduce((a, b) => (STATUS_RANK.indexOf(b) < STATUS_RANK.indexOf(a) ? b : a), statuses[0]);
  const badge = earliest === "WAITING_INVOICE" ? { label: "WAITING INVOICE", tone: "warning" as const } : materialStatusBadge(earliest);
  return { ...badge, remark: REMARK_BY_STATUS[earliest] ?? "—" };
}

function InvoiceCard({ vendorId, mrpId, inv }: { vendorId: string; mrpId: string; inv: InvoiceSub }) {
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  return (
    <div className="flex flex-col gap-2">
      <div className="vp-tabel">
      <div className="vp-tr vp-judul m-hide grid grid-cols-4 gap-x-2 bg-[#F2F4F7] px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">
        <span>Tgl Delivery</span>
        <span>Tgl Receiving</span>
        <span>Tgl Start Produksi</span>
        <span>Target Done Produksi</span>
      </div>
      <div className="vp-tr m-stack m-grid2 grid grid-cols-4 gap-x-2 border-t border-[#F1F4F7] px-3 py-1.5 font-sans text-[11.5px] text-[#31414F] max-md:py-2.5">
        <span data-label="Tgl delivery">{formatDate(inv.deliveredAt)}</span>
        <span data-label="Tgl receiving">{formatDate(inv.receivedAt)}</span>
        <span data-label="Tgl start produksi">{formatDate(inv.productionStart)}</span>
        <span data-label="Target done produksi">{inv.receivedAt ? formatDate(addDays(inv.receivedAt, VENDOR_PRODUKSI[vendorId]?.productionLeadDays ?? 7)) : "—"}</span>
      </div>
      </div>
      {(() => {
        // Revisi 2026-09-20 (owner: "fokus monitoring material"): 1 baris per WARNA -- roll dipisah
        // per lengan (Pendek/Panjang) + total roll, plus kg Rib/Kerah/Manset warna itu.
        const warnaList = Array.from(new Set([...inv.colorDetail.map((c) => c.warna), ...inv.addBuys.map((b) => b.warna || "")]));
        if (warnaList.length === 0) return null;
        const itemKg = (warna: string, item: string) =>
          inv.addBuys.filter((b) => (b.warna || "") === warna && b.item.trim().toLowerCase() === item).reduce((sum, b) => sum + b.beratKg, 0);
        const byWarna = warnaList.map((warna) => {
          const pendek = inv.colorDetail.filter((c) => c.warna === warna && c.lengan === "PENDEK").reduce((sum, c) => sum + c.roll, 0);
          const panjang = inv.colorDetail.filter((c) => c.warna === warna && c.lengan === "PANJANG").reduce((sum, c) => sum + c.roll, 0);
          return { warna, pendek, panjang, total: pendek + panjang, rib: itemKg(warna, "rib"), kerah: itemKg(warna, "kerah"), manset: itemKg(warna, "manset") };
        });
        // Urutan warna mengikuti urutan artikel (Reguler, Rib, Tunik, Kids), sama dengan PO Produksi Saya.
        const rows = sortByJenis(byWarna, (r) => jenisTampilanOf(mrpId, r.warna, r.pendek > 0 ? "PENDEK" : "PANJANG", mrpDetails));
        const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((t, r) => t + f(r), 0);
        const cols = "grid-cols-[minmax(150px,1.6fr)_repeat(6,minmax(84px,1fr))]";
        const num = (n: number, kg = false) => (n > 0 ? (kg ? formatDecimal(n) : n) : "—");
        return (
          <div className="vp-tabel">
          <div className="vp-gulir">
            <div className="m-fluid min-w-[760px]">
              <div className={"vp-tr vp-judul m-hide grid gap-x-2 border-t border-[#F1F4F7] bg-[#FAFBFC] px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted " + cols}>
                <span>Warna</span>
                <span className="text-right">Roll (Lengan Pendek)</span>
                <span className="text-right">Roll (Lengan Panjang)</span>
                <span className="text-right">Total Roll</span>
                <span className="text-right">Rib (kg)</span>
                <span className="text-right">Kerah (kg)</span>
                <span className="text-right">Manset (kg)</span>
              </div>
              {rows.map((r) => (
                <div key={r.warna || "__none"} className={"vp-tr m-stack m-grid2 grid gap-x-2 border-t border-[#F1F4F7] px-3 py-1.5 font-sans text-[11.5px] text-[#31414F] max-md:py-2.5 " + cols}>
                  <span className="font-medium">{r.warna || "Tanpa warna"}</span>
                  <span data-label="Roll pendek" className="text-right font-mono">{num(r.pendek)}</span>
                  <span data-label="Roll panjang" className="text-right font-mono">{num(r.panjang)}</span>
                  <span data-label="Total roll" className="text-right font-mono font-semibold">{num(r.total)}</span>
                  <span data-label="Rib (kg)" className="text-right font-mono">{num(r.rib, true)}</span>
                  <span data-label="Kerah (kg)" className="text-right font-mono">{num(r.kerah, true)}</span>
                  <span data-label="Manset (kg)" className="text-right font-mono">{num(r.manset, true)}</span>
                </div>
              ))}
              <div className={"vp-tr vp-total m-stack m-grid2 grid gap-x-2 border-t-2 border-[#E4E8EE] bg-[#FAFBFC] px-3 py-1.5 font-sans text-[11.5px] font-semibold text-text-primary max-md:py-2.5 " + cols}>
                <span>Total</span>
                <span data-label="Roll pendek" className="text-right font-mono">{num(sum((r) => r.pendek))}</span>
                <span data-label="Roll panjang" className="text-right font-mono">{num(sum((r) => r.panjang))}</span>
                <span data-label="Total roll" className="text-right font-mono">{num(sum((r) => r.total))}</span>
                <span data-label="Rib (kg)" className="text-right font-mono">{num(sum((r) => r.rib), true)}</span>
                <span data-label="Kerah (kg)" className="text-right font-mono">{num(sum((r) => r.kerah), true)}</span>
                <span data-label="Manset (kg)" className="text-right font-mono">{num(sum((r) => r.manset), true)}</span>
              </div>
            </div>
          </div>
          </div>
        );
      })()}
    </div>
  );
}

/** Status 1 invoice di rincian (owner 2026-12-11): aturan yang sama dengan status per MRP, dihitung dari roll invoice itu sendiri. */
function invoiceMaterialStatus(inv: InvoiceSub): MrpMaterialStatus {
  // Dibandingkan ke jumlah roll per warna invoice itu (roll yang bisa ditandai diterima satu per satu di Good Receive).
  const totalRoll = inv.colorDetail.reduce((s, c) => s + c.roll, 0) || inv.roll;
  return mrpMaterialStatus(totalRoll, inv.rollDiterima, 0, [inv.status]);
}

/** Urutan kartu (owner 2026-12-21): tahap paling awal dulu, good receive paling akhir. Tahap sesuai lencana yang tampil di kartu:
 *  menunggu invoice / invoiced / paid / delivery -> sebagian diterima -> good receive. */
function invoiceStageRank(inv: InvoiceSub): number {
  const label = invoiceMaterialStatus(inv).label;
  if (label === "GOOD RECEIVE") return 5;
  if (label === "SEBAGIAN DITERIMA") return 4;
  return Math.min(Math.max(STATUS_RANK.indexOf(inv.status), 0), 3);
}

/** Jumlah roll: bilangan bulat ditulis tanpa desimal ("2 roll", bukan "2,00 roll"). */
function fmtRoll(n: number): string {
  return Math.abs(n - Math.round(n)) < 0.0001 ? String(Math.round(n)) : formatDecimal(n);
}

/** Rincian penyesuaian roll satu No. MRP (owner 2026-12-22, Konveksi Makassar): dari roll awal sampai roll saat ini, per warna·lengan, supaya jumlah roll
 *  di PO Material / Good Receive bisa dicocokkan dengan Resting dan Cutting. Roll yang ditahan atau dipindah tetap tercatat di invoice MRP pemesannya. */
function RollAdjustCard({ row }: { row: Row }) {
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const adj = row.adjust;
  if (!adj) return null;
  const list = (m: Record<string, number>) =>
    Object.entries(m)
      .map(([mrp, n]) => `${mrp} × ${n}`)
      .join(", ") || "—";
  const cols = "grid-cols-[minmax(150px,1.6fr)_repeat(5,minmax(84px,1fr))]";
  const belumDiterima = Math.max(0, adj.saatIni - (row.rollDiterimaSaatIni ?? 0));
  return (
    <div className="vp-tabel mb-2.5 overflow-hidden rounded-md border border-[#E4E8EE] bg-white max-md:hidden">
      <div className="bg-[#F2F4F7] px-3 py-1.5 font-sans text-[11px] font-medium text-text-primary">
        Penyesuaian roll {row.mrpId}
        <span className="ml-2 font-normal text-text-muted">Roll yang ditahan jadi stok atau dipindah ke MRP lain tetap tercatat di invoice MRP ini, tapi tidak lagi dihitung sebagai roll MRP ini.</span>
      </div>
      <div className="vp-gulir">
        <div className="min-w-[720px]">
          <div className={"vp-tr vp-judul grid gap-x-2 bg-[#FAFBFC] px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted " + cols}>
            <span>Warna · Lengan</span>
            <span className="text-right">Roll awal</span>
            <span className="text-right">Jadi stok</span>
            <span className="text-right">Dipindah ke</span>
            <span className="text-right">Ditambah dari</span>
            <span className="text-right">Roll saat ini</span>
          </div>
          {sortByJenis(adj.lines, (l) => jenisTampilanOf(row.mrpId, l.warna, l.lengan, mrpDetails)).map((l) => {
            const keluar = l.stok + Object.values(l.pindah).reduce((s, n) => s + n, 0);
            const masuk = Object.values(l.masuk).reduce((s, n) => s + n, 0);
            return (
              <div key={l.warna + "|" + l.lengan} className={"vp-tr grid gap-x-2 border-t border-[#F1F4F7] px-3 py-1.5 font-sans text-[11.5px] text-[#31414F] " + cols}>
                <span className="font-medium">
                  {l.warna} · {l.lengan === "PANJANG" ? "Panjang" : "Pendek"}
                </span>
                <span className="text-right font-mono">{fmtRoll(l.awal)}</span>
                <span className="text-right font-mono">{l.stok > 0 ? l.stok : "—"}</span>
                <span className="text-right font-mono">{list(l.pindah)}</span>
                <span className="text-right font-mono">{list(l.masuk)}</span>
                <span className="text-right font-mono font-semibold">{fmtRoll(Math.max(0, l.awal - keluar + masuk))}</span>
              </div>
            );
          })}
          <div className={"vp-tr vp-total grid gap-x-2 border-t-2 border-[#E4E8EE] bg-[#FAFBFC] px-3 py-1.5 font-sans text-[11.5px] font-semibold text-text-primary " + cols}>
            <span>Total {row.mrpId}</span>
            <span className="text-right font-mono">{fmtRoll(row.totalRoll)}</span>
            <span className="text-right font-mono">{adj.stok > 0 ? adj.stok : "—"}</span>
            <span className="text-right font-mono">{adj.pindah > 0 ? adj.pindah : "—"}</span>
            <span className="text-right font-mono">{adj.masuk > 0 ? adj.masuk : "—"}</span>
            <span className="text-right font-mono">{fmtRoll(adj.saatIni)}</span>
          </div>
        </div>
      </div>
      <div className="border-t border-[#F1F4F7] px-3 py-1.5 font-sans text-[11px] text-text-muted">
        Roll saat ini {fmtRoll(adj.saatIni)} = diterima belum diproduksi {fmtRoll(Math.max(0, (row.rollDiterimaSaatIni ?? 0) - row.rollDiproduksi))} + diproduksi (resting) {row.rollDiproduksi} + belum diterima {fmtRoll(belumDiterima)}.
      </div>
    </div>
  );
}

// Rincian per invoice (owner 2026-12-11): nama supplier + No. invoice supplier + status invoice itu; nomor PO tidak ditampilkan.
function InvoiceListExpanded({ vendorId, group }: { vendorId: string; group: Row }) {
  const [openInvoiceId, setOpenInvoiceId] = useState<string | null>(null);
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  // Lencana tiap invoice selebar label terpanjang di daftar MRP ini.
  const statusChars = Math.max(0, ...group.pos.flatMap((po) => [...(po.waitingRoll > 0 ? ["PROSES PESANAN"] : []), ...po.invoices.map((inv) => invoiceMaterialStatus(inv).label)]).map((l) => l.length));

  // Revisi 2026-12-21 (owner): roll yang sudah dipesan tapi belum ada nomor invoice supplier tetap tampil (kartu PROSES PESANAN), juga
  // kalau PO itu sudah punya invoice lain. Urutan kartu: dari tahap paling awal (proses pesanan) sampai paling akhir (good receive).
  const items = group.pos
    .flatMap((po) => [
      ...(po.waitingRoll > 0 ? [{ kind: "wait" as const, po, rank: -1 }] : []),
      ...po.invoices.map((inv) => ({ kind: "inv" as const, po, inv, rank: invoiceStageRank(inv) })),
    ])
    .sort((a, b) => a.rank - b.rank);

  return (
    <div className="flex flex-col gap-2.5">
      {items.map((it) => {
          if (it.kind === "wait") {
            const po = it.po;
            const waitKey = "wait-" + po.poId;
            const isOpen = openInvoiceId === waitKey;
            const warnaList = Array.from(new Set(po.waitingByColor.map((c) => c.warna)));
            const byWarna = warnaList.map((warna) => {
              const pendek = po.waitingByColor.filter((c) => c.warna === warna && c.lengan === "PENDEK").reduce((s, c) => s + c.roll, 0);
              const panjang = po.waitingByColor.filter((c) => c.warna === warna && c.lengan === "PANJANG").reduce((s, c) => s + c.roll, 0);
              return { warna, pendek, panjang, total: pendek + panjang };
            });
            const rows = sortByJenis(byWarna, (r) => jenisTampilanOf(group.mrpId, r.warna, r.pendek > 0 ? "PENDEK" : "PANJANG", mrpDetails));
            const num = (n: number) => (n > 0 ? fmtRoll(n) : "—");
            const cols = "grid-cols-[minmax(150px,1.6fr)_repeat(3,minmax(84px,1fr))]";
            return (
              <div key={waitKey} className="overflow-hidden rounded-md border border-[#E4E8EE] bg-white max-md:rounded-xl max-md:border-[#E5E7EB]">
                <button
                  type="button"
                  onClick={() => setOpenInvoiceId(isOpen ? null : waitKey)}
                  className="flex w-full flex-wrap items-center gap-2 bg-[#F2F4F7] px-3 py-1.5 text-left font-sans text-[11px] font-medium text-text-primary max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:gap-x-3 max-md:gap-y-1.5 max-md:bg-[#F3F4F7] max-md:py-3 max-md:text-[13px]"
                >
                  {isOpen ? <ChevronDown className="h-3.5 w-3.5 flex-none text-text-muted max-md:hidden" /> : <ChevronRight className="h-3.5 w-3.5 flex-none text-text-muted max-md:hidden" />}
                  <span className="max-md:col-start-1 max-md:row-start-1">{po.supplier}</span>
                  <StatusPill tone="warning" className="justify-center border max-md:col-start-1 max-md:row-start-3 max-md:justify-self-start" style={lencanaSeragam(statusChars)}>
                    PROSES PESANAN
                  </StatusPill>
                  <span className="text-text-muted max-md:hidden">Menunggu invoice supplier</span>
                  <span className="ml-auto font-mono text-text-muted max-md:col-start-2 max-md:row-start-1">
                    {fmtRoll(po.waitingRoll)} roll{po.waitingEstPcs > 0 ? " · ≈ " + formatPcs(po.waitingEstPcs) + " pcs" : ""}
                  </span>
                </button>
                {isOpen && rows.length > 0 && (
                  <div className="border-t border-[#F1F4F7] px-3 py-2 max-md:hidden">
                    <div className="vp-tabel">
                      <div className="vp-gulir">
                        <div className={"vp-tr vp-judul grid font-sans text-[10px] uppercase tracking-wider " + cols}>
                          <span>Warna</span>
                          <span>Roll (Lengan Pendek)</span>
                          <span>Roll (Lengan Panjang)</span>
                          <span>Total Roll</span>
                        </div>
                        {rows.map((r) => (
                          <div key={r.warna} className={"vp-tr grid font-sans text-[11.5px] text-[#31414F] " + cols}>
                            <span className="font-medium">{r.warna}</span>
                            <span className="font-mono">{num(r.pendek)}</span>
                            <span className="font-mono">{num(r.panjang)}</span>
                            <span className="font-mono font-semibold">{num(r.total)}</span>
                          </div>
                        ))}
                        <div className={"vp-tr vp-total grid font-sans text-[11.5px] font-semibold " + cols}>
                          <span>Total</span>
                          <span className="font-mono">{num(rows.reduce((t, r) => t + r.pendek, 0))}</span>
                          <span className="font-mono">{num(rows.reduce((t, r) => t + r.panjang, 0))}</span>
                          <span className="font-mono">{num(rows.reduce((t, r) => t + r.total, 0))}</span>
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          }
          const { po, inv } = it;
            const isOpen = openInvoiceId === inv.invoiceId;
            return (
              <div key={inv.invoiceId} className="overflow-hidden rounded-md border border-[#E4E8EE] bg-white max-md:rounded-xl max-md:border-[#E5E7EB]">
                <button
                  type="button"
                  onClick={() => setOpenInvoiceId(isOpen ? null : inv.invoiceId)}
                  className="flex w-full flex-wrap items-center gap-2 bg-[#F2F4F7] px-3 py-1.5 text-left font-sans text-[11px] font-medium text-text-primary max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:gap-x-3 max-md:gap-y-1.5 max-md:bg-[#F3F4F7] max-md:py-3 max-md:text-[13px]"
                >
                  {/* HP: tanpa drill-down (chevron & rincian disembunyikan). Baris atas: No. invoice + roll; baris bawah: status. */}
                  {isOpen ? <ChevronDown className="h-3.5 w-3.5 flex-none text-text-muted max-md:hidden" /> : <ChevronRight className="h-3.5 w-3.5 flex-none text-text-muted max-md:hidden" />}
                  {/* Nomor internal sistem (INV-K...) dan nomor PO sengaja tidak ditampilkan; yang dikenali vendor: supplier + No. invoice supplier. */}
                  <span className={inv.noInvoiceVendor ? "max-md:col-start-1 max-md:row-start-2 max-md:text-text-muted" : "max-md:col-start-1 max-md:row-start-1"}>{po.supplier}</span>
                  {inv.noInvoiceVendor && (
                    <span className="text-text-muted max-md:col-start-1 max-md:row-start-1">
                      <span className="max-md:hidden">No. Invoice: </span>
                      <span className="font-mono font-medium text-text-primary">{inv.noInvoiceVendor}</span>
                    </span>
                  )}
                  <StatusPill tone={invoiceMaterialStatus(inv).tone} className="justify-center border max-md:col-start-1 max-md:row-start-3 max-md:justify-self-start" style={lencanaSeragam(statusChars)}>
                    {invoiceMaterialStatus(inv).label}
                  </StatusPill>
                  <span className="text-text-muted max-md:hidden">{invoiceMaterialStatus(inv).remark}</span>
                  <span className="ml-auto font-mono text-text-muted max-md:col-start-2 max-md:row-start-1">
                    {inv.roll} roll{inv.estPcs > 0 ? " · ≈ " + formatPcs(inv.estPcs) + " pcs" : ""}
                  </span>
                  {/* HP saja: tanggal delivery (di desktop ada di rincian invoice). */}
                  <span className="text-right font-sans text-[12px] text-text-muted md:hidden max-md:col-start-2 max-md:row-start-2">Delivery {formatDate(inv.deliveredAt)}</span>
                </button>
                {isOpen && (
                  <div className="border-t border-[#F1F4F7] px-3 py-2 max-md:hidden">
                    <InvoiceCard vendorId={vendorId} mrpId={group.mrpId} inv={inv} />
                  </div>
                )}
              </div>
            );
      })}
    </div>
  );
}

function PoMaterialContent({ vendorId }: { vendorId: string }) {
  const materialPOs = useMrpStore((s) => s.materialPOs);
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const invoices = useMrpStore((s) => s.invoices);
  const productionBatches = useMrpStore((s) => s.productionBatches);
  const maklonPOs = useMrpStore((s) => s.maklonPOs);

  // PO yang ditutup lewat Close PO (sisa roll belum-invoice dihabiskan) jadi CANCELLED, padahal rollnya yang sudah di-invoice tetap berjalan
  // (owner 2026-12-22: W47 MKS hilang dari sini). PO CANCELLED tetap tampil selama masih punya roll ter-invoice; yang tanpa invoice (mis. PO yang digabung) tetap disembunyikan.
  const myPOs = materialPOs.filter((p) => p.vendorProduksi === vendorId && (p.approved || p.earlyRelease) && (p.status !== "CANCELLED" || p.invoicedRolls > 0));
  // Badge sidebar "PO Material Saya" hilang begitu halaman ini dibuka (lib/shell/seen-po.ts).
  useMarkPoSeen(seenPoKey(vendorId, "po-material"), myPOs.map((p) => p.id));
  const myInvoices = invoices.filter((i) => i.destinationVendor === vendorId);

  // Estimasi pcs produksi per roll: qty aduan / roll aduan untuk warna·lengan itu (rumus yang sama dengan estimasi di Good Receive).
  const aduanOfMrp = (mrpId: string) => mrpDetailFor(mrpId, mrpDetails)?.aduanRows.filter((a) => a.vendor === vendorId) ?? [];
  const pcsPerRoll = (mrpId: string, warna: string, lengan: Lengan) => {
    const rows = aduanOfMrp(mrpId).filter((a) => a.warna === warna && a.lengan === lengan);
    const roll = rows.reduce((s, a) => s + a.qtyRoll, 0);
    return roll > 0 ? rows.reduce((s, a) => s + a.qty, 0) / roll : 0;
  };
  const avgPcsPerRoll = (mrpId: string) => {
    const rows = aduanOfMrp(mrpId);
    const roll = rows.reduce((s, a) => s + a.qtyRoll, 0);
    return roll > 0 ? rows.reduce((s, a) => s + a.qty, 0) / roll : 0;
  };

  const poRows: (PoRow & { mrpId: string })[] = myPOs.map((p) => {
    const poInvoices = myInvoices.filter((i) => i.poId === p.id);
    const invoiceSubs: InvoiceSub[] = poInvoices.map((i) => {
      return {
        invoiceId: i.id,
        noInvoiceVendor: i.noInvoiceVendor?.trim() || undefined,
        addBuys: i.addBuys.map((b) => ({ item: b.item, warna: b.warna, beratKg: b.beratKg })),
        colorDetail: i.colorEntries.map((c) => ({ warna: c.warna, lengan: c.lengan, roll: c.rolls.length })),
        roll: i.qtyReady,
        estPcs: Math.round(i.colorEntries.reduce((s, c) => s + c.rolls.length * pcsPerRoll(p.mrpId, c.warna, c.lengan), 0)),
        rollDiterima: Object.values(i.rollArrivals).reduce((n, list) => n + list.filter((r) => r != null).length, 0),
        status: i.status,
        deliveredAt: i.deliveredAt,
        receivedAt: i.receivedAt,
        productionStart: i.productionStart,
      };
    });
    const waitingByColor = p.colorBreakdown
      .map((c) => ({ warna: c.warna, lengan: c.lengan, roll: c.rollCount - (p.invoicedByColor[c.warna + "|" + c.lengan] ?? 0) }))
      .filter((c) => c.roll > 0.0001);
    return {
      poId: p.id,
      mrpId: p.mrpId,
      supplier: p.supplier,
      totalRoll: p.rollCount,
      waitingRoll: p.rollCount - p.invoicedRolls,
      rollByColor: p.colorBreakdown.map((c) => ({ warna: c.warna, lengan: c.lengan, roll: c.rollCount })),
      waitingByColor,
      waitingEstPcs: Math.round(
        waitingByColor.length > 0
          ? waitingByColor.reduce((sum, c) => sum + c.roll * pcsPerRoll(p.mrpId, c.warna, c.lengan), 0)
          : Math.max(0, p.rollCount - p.invoicedRolls) * avgPcsPerRoll(p.mrpId)
      ),
      invoices: invoiceSubs,
    };
  });

  // Item revisi 2026-09-17 lanjutan: dikumpulkan per No. MRP (bukan per PO lagi) -- 1 No. MRP bisa
  // punya beberapa PO material, semuanya sekarang jadi 1 baris top-level, rinciannya (per PO, per
  // invoice) ada di InvoiceListExpanded lewat expand baris.
  // Penyesuaian roll antar MRP (owner 2026-12-22, khusus Konveksi Makassar): roll ditahan jadi stok / dipindah ke MRP lain / ditambah dari MRP lain.
  const showRollAdjust = isSafetyStockVendor(vendorId);
  const moves = showRollAdjust ? rollMoves(vendorId, myInvoices) : [];
  const ownedReceived = showRollAdjust ? ownedReceivedRolls(vendorId, myInvoices) : new Map<string, number>();

  const rows: Row[] = Array.from(new Set(poRows.map((p) => p.mrpId))).map((mrpId): Row => {
    const pos = poRows.filter((p) => p.mrpId === mrpId);
    const allInvoices = pos.flatMap((p) => p.invoices);
    const totalRoll = pos.reduce((s, p) => s + p.totalRoll, 0);
    const waitingRoll = pos.reduce((s, p) => s + p.waitingRoll, 0);
    // Dihitung langsung per MRP (dulu dijumlah per invoice x warna, sehingga warna yang ada di beberapa invoice terhitung dobel -- mis. 96 roll
    // diproduksi dari 86 roll PO). Diterima = roll bertanda diterima di Good Receive; diproduksi = roll yang sudah diresting.
    const rollDiterima = myInvoices
      .filter((i) => i.mrpId === mrpId)
      .reduce((s, i) => s + Object.values(i.rollArrivals).reduce((n, list) => n + list.filter((r) => r != null).length, 0), 0);
    const rollDiproduksi = productionBatches.filter((b) => b.vendorProduksi === vendorId && b.mrpId === mrpId).reduce((s, b) => s + b.qtyRoll, 0);
    // Target produksi = total qty PO Produksi vendor ini untuk MRP ini (sama dengan "total PO ... pcs" di Good Receive); PO susulan ikut dijumlah.
    const targetPcs = maklonPOs.filter((p) => p.vendorProduksi === vendorId && p.mrpId === mrpId).reduce((s, p) => s + p.qty, 0);
    return {
      mrpId,
      poCount: pos.length,
      invoiceCount: allInvoices.length,
      suppliers: Array.from(new Set(pos.map((p) => p.supplier))).join(", "),
      totalRoll,
      waitingRoll,
      rollDiterima,
      rollDiproduksi,
      ...(showRollAdjust
        ? {
            adjust: summarizeRollAdjust(mrpId, pos.flatMap((p) => p.rollByColor), totalRoll, moves),
            rollDiterimaSaatIni: ownedReceived.get(mrpId) ?? 0,
          }
        : {}),
      targetPcs,
      status: mrpMaterialStatus(totalRoll, rollDiterima, waitingRoll, allInvoices.map((x) => x.status)),
      pos,
    };
  });

  // Terbaru di atas (revisi 2026-10-18): urut Tanggal PO MRP menurun, lalu No MRP menurun.
  rows.sort((a, b) => compareNewestFirst(mrpDetailFor(a.mrpId, mrpDetails)?.dates.poSent, a.mrpId, mrpDetailFor(b.mrpId, mrpDetails)?.dates.poSent, b.mrpId));

  // Item revisi 2026-09-17: kolom sekarang di level No. MRP (bukan per PO/invoice lagi, lihat
  // catatan Row/PoRow/InvoiceSub di atas) -- rincian per PO & per invoice dipindah ke expand.
  // Lencana status selebar status terpanjang di daftar.
  const statusChars = Math.max(0, ...rows.map((r) => r.status.label.length));

  const columns: ColumnDef<Row>[] = [
    { key: "supplier", label: "Supplier", default: false, render: (r) => r.suppliers },
    // Owner 2026-12-11: jumlah roll MRP vs diterima vs diproduksi (diresting).
    { key: "totalRoll", label: showRollAdjust ? "Jumlah roll awal" : "Jumlah roll MRP", default: !showRollAdjust, align: "right", render: (r) => r.totalRoll + " roll" },
    // Konveksi Makassar saja (owner 2026-12-22): roll awal -> dikurangi (stok / dipindah) -> ditambah (dari MRP lain) -> roll MRP saat ini.
    ...(showRollAdjust
      ? ([
          { key: "rollDikurangi", label: "Roll dikurangi", default: false, align: "right", render: (r) => (r.adjust && r.adjust.stok + r.adjust.pindah > 0 ? "−" + (r.adjust.stok + r.adjust.pindah) : "—") },
          { key: "rollDitambah", label: "Roll ditambah", default: false, align: "right", render: (r) => (r.adjust && r.adjust.masuk > 0 ? "+" + r.adjust.masuk : "—") },
          { key: "rollSaatIni", label: "Jumlah roll MRP", default: true, align: "right", render: (r) => <span className="font-semibold">{r.adjust ? fmtRoll(r.adjust.saatIni) : r.totalRoll} roll</span> },
        ] satisfies ColumnDef<Row>[])
      : []),
    { key: "waitingRoll", label: "Belum diinvoice", default: false, align: "right", render: (r) => (r.waitingRoll > 0 ? fmtRoll(r.waitingRoll) + " roll" : "—") },
    // Owner 2026-12-22: roll yang sudah masuk resting pindah ke "Jumlah roll diproduksi", jadi tidak lagi dihitung di kolom Diterima.
    { key: "rollDiterima", label: showRollAdjust ? "Jumlah roll diterima (semua invoice MRP)" : "Diterima, belum diproduksi", default: !showRollAdjust, align: "right", render: (r) => (showRollAdjust ? r.rollDiterima : fmtRoll(Math.max(0, r.rollDiterima - r.rollDiproduksi))) },
    ...(showRollAdjust
      ? ([{ key: "rollDiterimaSaatIni", label: "Diterima, belum diproduksi", default: true, align: "right", render: (r) => fmtRoll(Math.max(0, (r.rollDiterimaSaatIni ?? 0) - r.rollDiproduksi)) }] satisfies ColumnDef<Row>[])
      : []),
    { key: "rollDiproduksi", label: "Jumlah roll diproduksi", default: true, align: "right", render: (r) => r.rollDiproduksi },
    { key: "targetPcs", label: "Target produksi (pcs)", default: true, align: "right", render: (r) => (r.targetPcs > 0 ? formatPcs(r.targetPcs) + " pcs" : "—") },
    { key: "status", label: "Status", default: true, render: (r) => (
      <StatusPill tone={r.status.tone} className="justify-center border" style={lencanaSeragam(statusChars)}>
        {r.status.label}
      </StatusPill>
    ) },
    { key: "remark", label: "Remark", default: false, render: (r) => r.status.remark },
    { key: "poCount", label: "Jumlah PO", default: false, align: "right", render: (r) => r.poCount },
    { key: "invoiceCount", label: "Jumlah Invoice", default: false, align: "right", render: (r) => r.invoiceCount },
  ];

  return (
    <AppShell
      role="vendorMaklon"
      vendorId={vendorId}
      activeHref="/vendor-maklon/po-material"
      breadcrumb={["Dashboard", "PO Material Saya"]}
      title="PO Material Saya"
      subtitle={`${rows.length} No. MRP material yang ditujukan ke vendor Anda, sudah disetujui Finance`}
      roleOverride={VENDOR_PRODUKSI[vendorId]?.name ?? vendorId}
      entityOverride="Vendor Produksi"
    >
      <div className="vp-mat-page">
      <DataTable
        title="PO material tujuan saya"
        mobileCards
        spreadAlign
        rowClassName={() => "m-grid2 vp-card vp-pop vp-pop-tap vp-mat-card"}
        columns={columns}
        rows={rows}
        keyOf={(r) => r.mrpId}
        firstColumnLabel="No. MRP"
        firstColumnRender={(r) => <span className="font-mono">{r.mrpId}</span>}
        filterDefs={[
          { label: "No MRP", options: Array.from(new Set(rows.map((r) => r.mrpId))), test: (r, v) => r.mrpId === v },
          { label: "Status", options: Array.from(new Set(rows.map((r) => r.status.label))), test: (r, v) => r.status.label === v },
        ]}
        emptyText="Belum ada PO material yang disetujui Finance untuk vendor Anda."
        // Hanya satu No. MRP terbuka sekaligus (owner 2026-12-11): membuka MRP lain menutup yang sebelumnya.
        singleExpand
        renderExpanded={(r) => (
          <>
            {/* HP saja: judul pop-up rincian (lihat .vp-pop di globals.css). */}
            <div className="mb-3 md:hidden">
              <div className="font-mono text-[17px] font-bold text-text-primary">{r.mrpId}</div>
              <div className="mt-0.5 font-sans text-[12px] text-text-muted">Rincian invoice material</div>
            </div>
            {r.adjust && r.adjust.stok + r.adjust.pindah + r.adjust.masuk > 0 && <RollAdjustCard row={r} />}
            <InvoiceListExpanded vendorId={vendorId} group={r} />
          </>
        )}
      />
      </div>
    </AppShell>
  );
}

export default function VendorPoMaterialPage() {
  return <VendorAuthGuard>{(vendorId) => <PoMaterialContent vendorId={vendorId} />}</VendorAuthGuard>;
}
