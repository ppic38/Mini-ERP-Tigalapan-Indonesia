"use client";

import { useState } from "react";
import { alertDialog } from "@/components/ui/confirm-dialog";
import Link from "next/link";
import { ChevronDown, ChevronRight, Download } from "lucide-react";
import { exportMaklonPoRasioExcel, poPartsOfVendor } from "@/lib/mrp/exportPoExcel";
import { exportVendorSheetTemplate } from "@/lib/mrp/exportVendorSheetTemplate";
import { isSheetSyncVendor } from "@/lib/mrp/vendorSheet";
import { SheetLinkCell, SheetLinkDialog, SheetSyncAllButton, useSheetLinks } from "@/components/vendor-maklon/sheet-sync-card";
import { AppShell } from "@/components/shell/app-shell";
import { StatusPill, type PillTone } from "@/components/ui/status-pill";
import { DataTable, type ColumnDef } from "@/components/mrp/data-table";
import { VendorAuthGuard } from "@/components/mrp/vendor-auth-guard";
import { useMrpStore } from "@/lib/mrp/store";
import { isSafetyStockVendor } from "@/lib/mrp/safetyStock";
import { addDays, formatDate, formatDecimal, formatPcs, formatRupiah, maklonKategoriBreakdown, maklonMaterialStageBadge, maklonPoBadgeWithApproval, maklonPoDisplayStatus, materialReceivedForMaklon, mrpDetailFor, compareNewestFirst } from "@/lib/mrp/derive";
import { VENDOR_PRODUKSI } from "@/lib/mrp/seed";
import type { AduanPolaRow, MaklonPO, MaterialPO, RawMaterialInvoice, VendorInvoice } from "@/lib/mrp/types";
import type { MrpDetail } from "@/lib/mrp/store";
import { seenPoKey, useMarkPoSeen } from "@/lib/shell/seen-po";
import { KategoriBanner } from "@/components/vendor-maklon/kategori-banner";
import { jenisTampilanOfKategori, kategoriMentahOf, kelompokLabel, sortByJenis } from "@/lib/mrp/kategoriTampilan";

/** Item revisi 2026-09-22 (owner: "astaga buat diclick baru tampil informasinya tiap hierarki") --
 *  dulu (revisi sebelumnya di hari yang sama) langsung tampil SEMUA size sekaligus begitu baris PO
 *  di-expand -- untuk PO besar (puluhan warna) itu jadi scroll panjang sekali. Sekarang pohon
 *  Warna -> Lengan -> Size collapsed by default, klik baris Warna buka daftar Lengan-nya, klik
 *  baris Lengan baru buka daftar Size-nya -- state expand PER BARIS PO (jadi komponen terpisah
 *  dengan hooks sendiri, bukan lagi inline di dalam renderExpanded seperti sebelumnya karena hooks
 *  tidak boleh dipanggil dari callback biasa). */
function AduanDetailTree({ rows, showRoll = false }: { rows: AduanPolaRow[]; showRoll?: boolean }) {
  const [openWarna, setOpenWarna] = useState<Set<string>>(new Set());
  const [openLengan, setOpenLengan] = useState<Set<string>>(new Set());

  function toggleWarna(warna: string) {
    setOpenWarna((prev) => {
      const next = new Set(prev);
      if (next.has(warna)) next.delete(warna);
      else next.add(warna);
      return next;
    });
  }
  function toggleLengan(key: string) {
    setOpenLengan((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  // Grouping Warna -> Lengan -> Size, qty per size dijumlah dari SEMUA aduan yang warna+lengan+
  // size-nya sama (1 warna/lengan bisa berasal dari >1 kode aduan) -- lihat catatan lengkap di
  // commit sebelumnya (grouping-nya sendiri, bukan bagian yang diubah di sini).
  const warnaMap = new Map<string, Map<string, Map<string, number>>>();
  // Kebutuhan roll (owner 2026-12-22, Konveksi Makassar): jatah roll baris aduan, dijumlah per warna·lengan.
  const rollMap = new Map<string, number>();
  for (const a of rows) {
    rollMap.set(a.warna + "|" + a.lengan, (rollMap.get(a.warna + "|" + a.lengan) ?? 0) + a.qtyRoll);
    let lenganMap = warnaMap.get(a.warna);
    if (!lenganMap) {
      lenganMap = new Map();
      warnaMap.set(a.warna, lenganMap);
    }
    let sizeMap = lenganMap.get(a.lengan);
    if (!sizeMap) {
      sizeMap = new Map();
      lenganMap.set(a.lengan, sizeMap);
    }
    if (a.sizes.length > 0) {
      for (const s of a.sizes) sizeMap.set(s.size, (sizeMap.get(s.size) ?? 0) + s.qty);
    } else {
      // Aduan tanpa breakdown size -- tetap ikut ke total warna/lengan, size ditampilkan "—".
      sizeMap.set("—", (sizeMap.get("—") ?? 0) + a.qty);
    }
  }
  type SizeAgg = { size: string; qty: number };
  type LenganAgg = { lengan: string; qty: number; roll: number; sizes: SizeAgg[] };
  type WarnaAgg = { warna: string; qty: number; roll: number; lengans: LenganAgg[] };
  const warnaAggs: WarnaAgg[] = Array.from(warnaMap.entries()).map(([warna, lenganMap]) => {
    const lengans: LenganAgg[] = Array.from(lenganMap.entries()).map(([lengan, sizeMap]) => {
      // Ukuran, lengan, dan warna yang jumlahnya 0 tidak ditampilkan (owner 2026-12-17).
      const sizes = Array.from(sizeMap.entries()).map(([size, qty]) => ({ size, qty })).filter((x) => x.qty > 0);
      return { lengan, qty: sizes.reduce((s, x) => s + x.qty, 0), roll: rollMap.get(warna + "|" + lengan) ?? 0, sizes };
    }).filter((l) => l.qty > 0);
    return { warna, qty: lengans.reduce((s, x) => s + x.qty, 0), roll: lengans.reduce((s, x) => s + x.roll, 0), lengans };
  }).filter((w) => w.qty > 0);
  const grandTotal = warnaAggs.reduce((s, w) => s + w.qty, 0);
  const grandRoll = warnaAggs.reduce((s, w) => s + w.roll, 0);
  // Jumlah roll: bilangan bulat ditulis tanpa desimal; kosong ditulis "—".
  const fmtRoll = (n: number) => (n <= 0 ? "—" : Math.abs(n - Math.round(n)) < 0.0001 ? String(Math.round(n)) : formatDecimal(n));
  const gridCols = showRoll ? "grid-cols-4" : "grid-cols-3";

  return (
    <div className="overflow-hidden rounded-md border border-[#E4E8EE] bg-white">
      <div className={"grid gap-x-2 bg-[#F2F4F7] px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted " + gridCols}>
        <span>Warna / Lengan</span>
        <span>Size</span>
        {showRoll && <span className="text-right">Kebutuhan roll</span>}
        <span className="text-right">Qty (pcs)</span>
      </div>
      {warnaAggs.map((w) => {
        const warnaOpen = openWarna.has(w.warna);
        return (
          <div key={w.warna}>
            <button
              type="button"
              onClick={() => toggleWarna(w.warna)}
              className={"grid w-full gap-x-2 border-t border-[#E4E8EE] bg-[#FAFBFC] px-3 py-1.5 text-left font-sans text-[11.5px] font-semibold text-text-primary hover:bg-[#F2F4F7] " + gridCols}
            >
              <span className="flex items-center gap-1.5">
                {warnaOpen ? <ChevronDown className="h-3 w-3 flex-none text-text-muted" /> : <ChevronRight className="h-3 w-3 flex-none text-text-muted" />}
                {w.warna}
              </span>
              <span />
              {showRoll && <span className="text-right font-mono">{fmtRoll(w.roll)}</span>}
              <span className="text-right font-mono">{formatPcs(w.qty)}</span>
            </button>
            {warnaOpen &&
              w.lengans.map((l) => {
                const lenganKey = w.warna + "|" + l.lengan;
                const lenganOpen = openLengan.has(lenganKey);
                return (
                  <div key={l.lengan}>
                    <button
                      type="button"
                      onClick={() => toggleLengan(lenganKey)}
                      className={"grid w-full gap-x-2 border-t border-[#F1F4F7] py-1.5 pl-5 pr-3 text-left font-sans text-[11px] font-medium text-[#31414F] hover:bg-[#FAFBFC] " + gridCols}
                    >
                      <span className="flex items-center gap-1.5">
                        {lenganOpen ? <ChevronDown className="h-3 w-3 flex-none text-text-muted" /> : <ChevronRight className="h-3 w-3 flex-none text-text-muted" />}
                        {l.lengan}
                      </span>
                      <span />
                      {showRoll && <span className="text-right font-mono">{fmtRoll(l.roll)}</span>}
                      <span className="text-right font-mono">{formatPcs(l.qty)}</span>
                    </button>
                    {/* Item revisi 2026-09-22 (owner: "buat dalam satu baris saja yang size2 list
                       itu", lalu "perbaiki tampilannya, itu kayak tidak bisa didetect baik2") --
                       versi teks-gabung-koma dulu (col-span di grid-cols-3) kelihatan mengambang di
                       tengah, susah dipisahkan per size sekilas. Sekarang tiap size jadi chip
                       kecil terpisah (bukan lagi grid 3 kolom yang sempit -- baris penuh, rata kiri
                       sejajar indentasi Lengan di atasnya), wrap ke bawah kalau size-nya banyak,
                       tapi tetap 1 blok ringkas (bukan 1 baris tabel per size seperti sebelum revisi
                       ini sama sekali). */}
                    {lenganOpen && (
                      <div className="border-t border-[#F1F4F7] bg-[#FCFCFD] px-3 py-2 pl-9">
                        <div className="flex flex-wrap gap-1.5">
                          {l.sizes.map((s) => (
                            <span
                              key={s.size}
                              className="inline-flex items-center gap-1.5 rounded-md border border-[#E4E8EE] bg-white px-2 py-1 font-mono text-[11px] text-[#31414F]"
                            >
                              <span className="font-semibold text-text-primary">{s.size}</span>
                              <span className="text-text-muted">{formatPcs(s.qty)}</span>
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
          </div>
        );
      })}
      <div className={"grid gap-x-2 border-t-2 border-accent-blue bg-info-bg px-3 py-1.5 font-sans text-[11.5px] font-semibold text-info-fg " + gridCols}>
        <span>Total</span>
        <span />
        {showRoll && <span className="text-right font-mono">{fmtRoll(grandRoll)}</span>}
        <span className="text-right font-mono">{formatPcs(grandTotal)}</span>
      </div>
    </div>
  );
}

/** Qty satu PO per jenis lengan: Pendek, Panjang, Wangki Pendek, Wangki Panjang (Wangki = grup berkategori WANGKI MYNO), dari Aduan Pola vendor ini di MRP itu.
 *  Ditaruh di atas daftar warna saat baris PO dibuka, untuk menjelaskan kenapa harga maklon MRP itu sebesar itu (tarif ditentukan per lengan dari qty kumulatif). */
function LenganQtyCards({ rows, detail }: { rows: AduanPolaRow[]; detail?: MrpDetail }) {
  const totals = { pdk: 0, pjg: 0, wPdk: 0, wPjg: 0 };
  for (const a of rows) {
    const kategori = detail?.lenganGroups.find((g) => g.id === a.lenganGroupId)?.kategori ?? "";
    const wangki = /wangk[iy]/i.test(kategori);
    if (a.lengan === "PENDEK") totals[wangki ? "wPdk" : "pdk"] += a.qty;
    else totals[wangki ? "wPjg" : "pjg"] += a.qty;
  }
  const total = totals.pdk + totals.pjg + totals.wPdk + totals.wPjg;
  const cards: { label: string; value: number }[] = [
    { label: "Pendek (PDK)", value: totals.pdk },
    { label: "Panjang (PJG)", value: totals.pjg },
    { label: "Wangki Pendek", value: totals.wPdk },
    { label: "Wangki Panjang", value: totals.wPjg },
  ];
  return (
    <div className="mb-3">
      <div className="mb-2 flex items-center gap-2">
        <span className="font-sans text-[12px] font-semibold text-text-primary">Qty per jenis lengan</span>
        <span className="ml-auto font-mono text-[11px] text-text-muted">Total {formatPcs(total)} pcs</span>
      </div>
      <div className="grid grid-cols-4 gap-3 max-lg:grid-cols-2 max-sm:grid-cols-1">
        {cards.map((c) => (
          <div key={c.label} className="relative overflow-hidden rounded-xl border border-border-subtle bg-surface-card px-5 pb-4 pt-5">
            <div className="absolute inset-x-0 top-0 h-[3px] bg-[#38BDF8]" />
            <div className="truncate font-mono text-[10.5px] uppercase tracking-[0.14em] text-text-muted">{c.label}</div>
            <div className="mt-2 font-sans text-[26px] font-bold leading-none tracking-tight text-text-primary">{formatPcs(c.value)}</div>
            <div className="mt-2 truncate font-mono text-[10.5px] text-text-muted">pcs{total > 0 ? ` · ${Math.round((c.value / total) * 100)}% dari total` : ""}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

type KategoriRowData = ReturnType<typeof maklonKategoriBreakdown>[number];

const STATUS_PILL: Record<KategoriRowData["status"], { label: string; tone: PillTone }> = {
  SELESAI: { label: "SELESAI", tone: "success" },
  BERJALAN: { label: "BERJALAN", tone: "warning" },
  BELUM: { label: "BELUM MULAI", tone: "neutral" },
};

function rateOfRow(r: KategoriRowData): number {
  return r.masterRate ?? r.billedRate;
}

/** Popup rincian satu kategori: per warna x lengan -> target, hasil jadi (Finish Good), sisa, status, harga maklon,
 *  estimasi maklon (target x harga) dan maklon yang sudah jadi (jadi x harga). */
function KategoriDetailModal({ kategori, rows, onClose }: { kategori: string; rows: KategoriRowData[]; onClose: () => void }) {
  const lines = rows.flatMap((r) => r.warna.map((w) => ({ ...w, lengan: r.lengan, tipe: r.tipe, rate: rateOfRow(r), noMaster: r.masterRate === null })));
  const target = lines.reduce((n, l) => n + l.qty, 0);
  const jadi = lines.reduce((n, l) => n + l.jadi, 0);
  const estimasi = lines.reduce((n, l) => n + l.qty * l.rate, 0);
  const maklonJadi = lines.reduce((n, l) => n + l.jadi * l.rate, 0);
  const allDone = lines.length > 0 && lines.every((l) => l.status === "SELESAI");
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B131B]/45 p-4" onClick={onClose}>
      <div className="flex max-h-[88vh] w-full max-w-[980px] flex-col rounded-lg bg-white shadow-[0_8px_24px_rgba(11,19,27,.2)]" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3 border-b border-border-subtle px-5 py-3.5">
          <div>
            <div className="flex items-center gap-2">
              <span className="font-sans text-[14px] font-semibold text-text-primary">{kategori}</span>
              <StatusPill tone={allDone ? "success" : "warning"}>{allDone ? "SEMUA SELESAI" : "BELUM SELESAI SEMUA"}</StatusPill>
            </div>
            <div className="mt-0.5 font-mono text-[11px] text-text-muted">
              Jadi {formatPcs(jadi)} / target {formatPcs(target)} pcs · Estimasi {formatRupiah(estimasi)} · Maklon jadi {formatRupiah(maklonJadi)}
            </div>
          </div>
          <button onClick={onClose} className="rounded-md border border-[#CBD5DF] bg-white px-2.5 py-1 font-sans text-[11px] font-semibold text-action-primary">
            Tutup
          </button>
        </div>
        <div className="flex-1 overflow-auto px-5 py-3">
          <table className="w-full border-collapse font-sans text-[12px]">
            <thead>
              <tr className="border-b border-border-subtle text-left font-mono text-[10px] uppercase tracking-[0.08em] text-text-muted">
                <th className="py-2 pr-3 font-medium">Warna</th>
                <th className="py-2 pr-3 font-medium">Lengan</th>
                <th className="py-2 pr-3 text-right font-medium">Target</th>
                <th className="py-2 pr-3 text-right font-medium">Jadi (FG)</th>
                <th className="py-2 pr-3 text-right font-medium">Sisa</th>
                <th className="py-2 pr-3 font-medium">Status</th>
                <th className="py-2 pr-3 text-right font-medium">Harga/pc</th>
                <th className="py-2 pr-3 text-right font-medium">Estimasi maklon</th>
                <th className="py-2 text-right font-medium">Maklon jadi</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l) => (
                <tr key={l.warna + "|" + l.lengan} className="border-b border-border-subtle/60 text-text-primary">
                  <td className="py-2 pr-3 font-medium">{l.warna}</td>
                  <td className="py-2 pr-3 text-text-secondary">{l.lengan === "PENDEK" ? "Pendek" : "Panjang"}</td>
                  <td className="py-2 pr-3 text-right font-mono">{formatPcs(l.qty)}</td>
                  <td className="py-2 pr-3 text-right font-mono">{formatPcs(l.jadi)}</td>
                  <td className="py-2 pr-3 text-right font-mono text-text-muted">{formatPcs(Math.max(0, l.qty - l.jadi))}</td>
                  <td className="py-2 pr-3">
                    <StatusPill tone={STATUS_PILL[l.status].tone}>{STATUS_PILL[l.status].label}</StatusPill>
                  </td>
                  <td className={`py-2 pr-3 text-right font-mono ${l.noMaster ? "text-warning-fg" : ""}`} title={l.noMaster ? "Master Data belum punya baris " + l.tipe : l.tipe}>
                    {formatRupiah(l.rate)}
                  </td>
                  <td className="py-2 pr-3 text-right font-mono">{formatRupiah(l.qty * l.rate)}</td>
                  <td className="py-2 text-right font-mono">{formatRupiah(l.jadi * l.rate)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-accent-blue bg-info-bg font-semibold text-info-fg">
                <td className="px-1 py-2" colSpan={2}>Total</td>
                <td className="py-2 pr-3 text-right font-mono">{formatPcs(target)}</td>
                <td className="py-2 pr-3 text-right font-mono">{formatPcs(jadi)}</td>
                <td className="py-2 pr-3 text-right font-mono">{formatPcs(Math.max(0, target - jadi))}</td>
                <td colSpan={2} />
                <td className="py-2 pr-3 text-right font-mono">{formatRupiah(estimasi)}</td>
                <td className="py-2 text-right font-mono">{formatRupiah(maklonJadi)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    </div>
  );
}

/** Target hasil jadi sebuah PO per kategori (COMBED, KIDS, TUNIK, RIB, dst) x lengan, plus hasil jadi (Finish Good),
 *  status selesai, dan harga maklon Master Data per kategori. Tertutup secara default -- dibuka lewat klik; klik baris
 *  kategori membuka popup rincian per warna. "Dipakai tagihan" = harga per lengan yang saat ini dipakai PO/invoice
 *  (belum membedakan kategori), ditandai kuning kalau beda dari harga Master Data kategori itu. */
function KategoriTargetPanel({ rows, detail, vendorId, mrpId, jenis }: { rows: AduanPolaRow[]; detail?: MrpDetail; vendorId: string; mrpId: string; jenis?: string }) {
  const hargaMaklon = useMrpStore((s) => s.hargaMaklon);
  const productionResults = useMrpStore((s) => s.productionResults);
  const productionGroupMeta = useMrpStore((s) => s.productionGroupMeta);
  const [open, setOpen] = useState(false);
  const [detailKategori, setDetailKategori] = useState<string | null>(null);
  // Selalu dihitung dari SEMUA baris PO (tarif harga maklon bergantung pada qty kumulatif per lengan), lalu disaring ke satu jenis tampilan bila `jenis` diberikan.
  const allItems = maklonKategoriBreakdown(hargaMaklon, vendorId, mrpId, rows, detail?.lenganGroups ?? [], productionResults, productionGroupMeta);
  const items = jenis ? allItems.filter((r) => jenisTampilanOfKategori(r.kategori) === jenis) : allItems;
  const total = items.reduce((n, r) => n + r.qty, 0);
  const totalJadi = items.reduce((n, r) => n + r.jadi, 0);
  const estimasi = items.reduce((n, r) => n + r.qty * rateOfRow(r), 0);
  const maklonJadi = items.reduce((n, r) => n + r.jadi * rateOfRow(r), 0);
  const selesai = items.filter((r) => r.status === "SELESAI").length;
  const allDone = items.length > 0 && selesai === items.length;
  const adaBeda = items.some((r) => r.masterRate !== null && r.masterRate !== r.billedRate);
  const adaKosong = items.some((r) => r.masterRate === null);
  return (
    <div className="mb-3 rounded-xl border border-border-subtle bg-surface-card">
      <button type="button" onClick={() => setOpen((v) => !v)} className="flex w-full items-center gap-2 px-4 py-2.5 text-left">
        {open ? <ChevronDown className="h-3.5 w-3.5 text-text-muted" /> : <ChevronRight className="h-3.5 w-3.5 text-text-muted" />}
        <span className="font-sans text-[12px] font-semibold text-text-primary">Target hasil jadi per kategori &amp; harga maklon</span>
        <StatusPill tone={allDone ? "success" : "warning"}>{allDone ? "SEMUA SELESAI" : `${selesai}/${items.length} SELESAI`}</StatusPill>
        <span className="ml-auto font-mono text-[11px] text-text-muted">Jadi {formatPcs(totalJadi)} / {formatPcs(total)} pcs</span>
      </button>
      {open && (
        <div className="overflow-x-auto border-t border-border-subtle px-4 pb-3 pt-1">
          <table className="w-full min-w-[860px] border-collapse font-sans text-[12px]">
            <thead>
              <tr className="border-b border-border-subtle text-left font-mono text-[10px] uppercase tracking-[0.08em] text-text-muted">
                <th className="py-2 pr-3 font-medium">Kategori</th>
                <th className="py-2 pr-3 font-medium">Lengan</th>
                <th className="py-2 pr-3 text-right font-medium">Target</th>
                <th className="py-2 pr-3 text-right font-medium">Jadi (FG)</th>
                <th className="py-2 pr-3 font-medium">Status</th>
                <th className="py-2 pr-3 font-medium">Tipe harga</th>
                <th className="py-2 pr-3 text-right font-medium">Harga master</th>
                <th className="py-2 pr-3 text-right font-medium">Dipakai tagihan</th>
                <th className="py-2 pr-3 text-right font-medium">Estimasi maklon</th>
                <th className="py-2 text-right font-medium">Maklon jadi</th>
              </tr>
            </thead>
            <tbody>
              {items.map((r) => {
                const beda = r.masterRate !== null && r.masterRate !== r.billedRate;
                const pct = r.qty > 0 ? Math.min(100, Math.round((r.jadi / r.qty) * 100)) : 0;
                return (
                  <tr key={r.kategori + "|" + r.lengan} onClick={() => setDetailKategori(r.kategori)} className="cursor-pointer border-b border-border-subtle/60 text-text-primary hover:bg-info-bg/50" title="Klik untuk rincian per warna">
                    <td className="py-2 pr-3 font-semibold">{r.kategori}</td>
                    <td className="py-2 pr-3 text-text-secondary">{r.lengan === "PENDEK" ? "Pendek" : "Panjang"}</td>
                    <td className="py-2 pr-3 text-right font-mono">{formatPcs(r.qty)}</td>
                    <td className="py-2 pr-3 text-right">
                      <div className="font-mono">{formatPcs(r.jadi)} <span className="text-[10px] text-text-muted">{pct}%</span></div>
                      <div className="ml-auto mt-0.5 h-[3px] w-16 overflow-hidden rounded-full bg-border-subtle">
                        <div className="h-full bg-accent-blue" style={{ width: `${pct}%` }} />
                      </div>
                    </td>
                    <td className="py-2 pr-3">
                      <StatusPill tone={STATUS_PILL[r.status].tone}>{STATUS_PILL[r.status].label}</StatusPill>
                    </td>
                    <td className="py-2 pr-3">
                      <span className="rounded bg-info-bg px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-info-fg">{r.tipe}</span>
                    </td>
                    <td className="py-2 pr-3 text-right font-mono">
                      {r.masterRate === null ? <span className="text-warning-fg">belum ada</span> : formatRupiah(r.masterRate)}
                      {r.masterSource && <span className="ml-1 text-[10px] text-text-muted">{r.masterSource}</span>}
                    </td>
                    <td className={`py-2 pr-3 text-right font-mono ${beda ? "text-warning-fg" : "text-text-secondary"}`}>{formatRupiah(r.billedRate)}</td>
                    <td className="py-2 pr-3 text-right font-mono">{formatRupiah(r.qty * rateOfRow(r))}</td>
                    <td className="py-2 text-right font-mono">{formatRupiah(r.jadi * rateOfRow(r))}</td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-accent-blue bg-info-bg font-semibold text-info-fg">
                <td className="px-1 py-2" colSpan={2}>Total</td>
                <td className="py-2 pr-3 text-right font-mono">{formatPcs(total)}</td>
                <td className="py-2 pr-3 text-right font-mono">{formatPcs(totalJadi)}</td>
                <td colSpan={4} />
                <td className="py-2 pr-3 text-right font-mono">{formatRupiah(estimasi)}</td>
                <td className="py-2 text-right font-mono">{formatRupiah(maklonJadi)}</td>
              </tr>
            </tfoot>
          </table>
          {(adaBeda || adaKosong) && (
            <p className="mt-2 font-sans text-[11px] text-text-muted">
              {adaBeda && "Harga kuning = harga per lengan yang dipakai tagihan saat ini berbeda dari harga Master Data kategori itu. "}
              {adaKosong && "\"Belum ada\" = Master Data Harga Maklon vendor ini belum punya baris untuk tipe tersebut (nilai dihitung dengan harga tagihan)."}
            </p>
          )}
        </div>
      )}
      {detailKategori && <KategoriDetailModal kategori={detailKategori} rows={items.filter((r) => r.kategori === detailKategori)} onClose={() => setDetailKategori(null)} />}
    </div>
  );
}

/** Baris tabel PO Produksi vendor: satu PO, atau gabungan PO awal + susulan (qty & nilai sudah dijumlah, `parts` = PO aslinya urut kirim). */
type MergedPO = MaklonPO & { parts: MaklonPO[] };

/** Warna lencana per tahap bahan di portal vendor (owner 2026-12-11: "statusnya berbeda-beda warnanya"). */
const MATERIAL_STAGE_TONE: Record<string, PillTone> = {
  "PROSES PO MATERIAL": "neutral",
  "MENUNGGU INVOICE MATERIAL": "neutral",
  "MENUNGGU PEMBAYARAN MATERIAL": "locked",
  "MENUNGGU PENGIRIMAN MATERIAL": "locked",
  "MATERIAL DALAM PENGIRIMAN": "active",
  "MATERIAL SEBAGIAN DITERIMA": "warning",
  "SIAP PRODUKSI": "rework",
};

/** Status PO Produksi di portal vendor (owner 2026-12-11): tahap bahan selagi menunggu material, lalu PRODUCTION -- tidak lagi maju ke
 *  DELIVERY/INVOICE/PAID (tagihan dilihat di Invoice & Payment) -- dan SELESAI begitu PO di-Close di tab Final Produksi. Hanya tampilan. */
function vendorPoStatusBadge(p: MergedPO, vendorInvoices: VendorInvoice[], materialPOs: MaterialPO[], invoices: RawMaterialInvoice[]): { label: string; tone: PillTone } {
  // Close PO (tab Final Produksi) menutup satu PO per MRP x vendor; PO susulan yang digabung ikut dianggap selesai.
  if (p.parts.some((x) => x.closedAt)) return { label: "SELESAI", tone: "success" };
  const stage = maklonMaterialStageBadge(p, vendorInvoices, materialPOs, invoices);
  if (stage) return { label: stage.label, tone: MATERIAL_STAGE_TONE[stage.label] ?? stage.tone };
  const base = maklonPoBadgeWithApproval(p, vendorInvoices);
  if (p.qty === 0 || !p.approved) return base;
  const status = maklonPoDisplayStatus(p, vendorInvoices);
  if (status === "FULL_WAITING_MATERIAL" || status === "PARTIAL_WAITING_MATERIAL") return base;
  return { label: "PRODUCTION", tone: "info" };
}

function PoProduksiContent({ vendorId }: { vendorId: string }) {
  const maklonPOs = useMrpStore((s) => s.maklonPOs);
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const invoices = useMrpStore((s) => s.invoices);
  const materialPOs = useMrpStore((s) => s.materialPOs);
  const vendorInvoices = useMrpStore((s) => s.vendorInvoices);
  const vendorProduksiList = useMrpStore((s) => s.vendorProduksiList);
  // Tahap 3 skema FOB (migration 0059) -- cek per-PO apa sudah pernah diajukan invoice FOB-nya.
  const maklonInvoices = useMrpStore((s) => s.maklonInvoices);
  const submitFobMaklonInvoice = useMrpStore((s) => s.submitFobMaklonInvoice);
  const [submittingFobId, setSubmittingFobId] = useState<string | null>(null);

  async function handleAjukanFob(poId: string) {
    setSubmittingFobId(poId);
    try {
      await submitFobMaklonInvoice(poId);
    } catch (err) {
      void alertDialog({ title: "Gagal mengajukan invoice FOB", message: err instanceof Error ? err.message : String(err), tone: "danger" });
    } finally {
      setSubmittingFobId(null);
    }
  }

  // PO bertanda dispensasi Sysadmin (migration 0090: bahan sudah ada di vendor sebelum approval PO selesai) juga tampil, lengkap dengan Form Rasio.
  const visiblePOs = maklonPOs.filter((p) => p.vendorProduksi === vendorId && (p.approved || p.earlyRelease));
  // PO awal + PO susulan (id berakhiran -2, -3 ...) vendor yang sama di MRP yang sama digabung jadi satu baris (owner 2026-11-10): qty & nilai dijumlah.
  // Baris susulan baru kelihatan di Form Rasio (ditandai di sana). PO FOB tidak digabung.
  const mergedPOs: MergedPO[] = [];
  const mergedSeen = new Set<string>();
  for (const p of visiblePOs) {
    if (mergedSeen.has(p.id)) continue;
    const parts = poPartsOfVendor(p, visiblePOs);
    for (const x of parts) mergedSeen.add(x.id);
    mergedPOs.push({
      ...parts[0],
      qty: parts.reduce((s, x) => s + x.qty, 0),
      amount: parts.reduce((s, x) => s + x.amount, 0),
      cancelledLines: parts.flatMap((x) => x.cancelledLines),
      parts,
    });
  }
  // Terbaru di atas (revisi 2026-10-18): urut Tanggal PO menurun, lalu No MRP menurun.
  const myPOs = mergedPOs.sort((a, b) => compareNewestFirst(mrpDetailFor(a.mrpId, mrpDetails)?.dates.poSent, a.mrpId, mrpDetailFor(b.mrpId, mrpDetails)?.dates.poSent, b.mrpId));
  // Badge sidebar "PO Produksi Saya" hilang begitu halaman ini dibuka (lib/shell/seen-po.ts).
  useMarkPoSeen(seenPoKey(vendorId, "po-produksi"), visiblePOs.map((p) => p.id));
  // Revisi 2026-09-06: kapasitas produksi PER MINGGU vendor ini sendiri (data asli dari
  // spreadsheet Procurement, lihat migration 0019_vendor_kapasitas_asli.sql) -- dipakai di kolom
  // "Qty vs Kapasitas" di bawah supaya vendor bisa lihat seberapa besar tiap PO dibanding
  // kesanggupan normal mereka per minggu.
  const weeklyCapacity = vendorProduksiList.find((v) => v.id === vendorId)?.weeklyCapacity ?? 0;

  const [rasioBusyId, setRasioBusyId] = useState<string | null>(null);
  async function downloadRasio(p: MergedPO) {
    setRasioBusyId(p.id);
    try {
      // Semua PO gabungan ikut: satu sheet, baris PO susulan ditandai.
      // Sheet "Roll": bruto, sudah/belum diterima, aduan, dan target per roll (data invoice material + batch produksi vendor ini).
      const { invoices, productionBatches: batches } = useMrpStore.getState();
      await exportMaklonPoRasioExcel([p.parts[0]], mrpDetails, `Form-Rasio-${p.mrpId}-${p.vendorProduksi}.xlsx`, p.parts, { invoices, batches });
    } catch (err) {
      void alertDialog({ title: "Gagal membuat file", message: err instanceof Error ? err.message : String(err), tone: "danger" });
    } finally {
      setRasioBusyId(null);
    }
  }

  const productionBatches = useMrpStore((s) => s.productionBatches);
  const productionGroupMeta = useMrpStore((s) => s.productionGroupMeta);
  const productionResults = useMrpStore((s) => s.productionResults);
  const [sheetBusyId, setSheetBusyId] = useState<string | null>(null);
  // Sinkron spreadsheet per MRP (khusus vendor yang memakainya): daftar tautan + MRP yang dialognya sedang dibuka.
  const sheetLinks = useSheetLinks();
  const [sheetDialogMrp, setSheetDialogMrp] = useState<string | null>(null);
  async function downloadSheetTemplate(p: MergedPO) {
    setSheetBusyId(p.id);
    try {
      const detail = mrpDetailFor(p.mrpId, mrpDetails);
      await exportVendorSheetTemplate(
        {
          mrpId: p.mrpId,
          vendorId: p.vendorProduksi,
          batches: productionBatches,
          aduanRows: detail?.aduanRows ?? [],
          metas: productionGroupMeta,
          results: productionResults,
          invoices,
          kategoriByGroup: Object.fromEntries((detail?.lenganGroups ?? []).map((g) => [g.id, g.kategori])),
        },
        `Template-Sheet-${p.mrpId}-${p.vendorProduksi}.xlsx`
      );
    } catch (err) {
      void alertDialog({ title: "Gagal membuat file", message: err instanceof Error ? err.message : String(err), tone: "danger" });
    } finally {
      setSheetBusyId(null);
    }
  }

  const columns: ColumnDef<MergedPO>[] = [
    { key: "noPo", label: "No PO", default: false, render: (p) => <span className="font-mono font-medium">{p.parts.map((x) => x.id).join(" + ")}</span> },
    { key: "qty", label: "Qty", default: true, align: "right", render: (p) => formatPcs(p.qty) + " pcs" },
    // Revisi 2026-09-06: qty PO ini dibanding kapasitas produksi mingguan vendor sendiri (BUKAN
    // qty yang sudah selesai diproduksi -- itu progress, ini ukuran besar-kecil PO) -- supaya
    // vendor tahu sekilas apakah PO ini muat dikerjakan dalam ~1 minggu atau butuh lebih lama.
    // TIDAK dibatasi ke 100% (beda dari vendorProduksiRows di halaman PO Approval Procurement)
    // karena >100% di sini justru informasi penting: PO itu lebih besar dari kapasitas 1 minggu.
    {
      key: "qtyVsKapasitas",
      label: "Qty vs Kapasitas",
      default: false, // disembunyikan bawaan (owner 2026-12-07); tetap bisa ditampilkan lewat menu Kolom
      align: "right",
      render: (p) => {
        if (!weeklyCapacity) return <span className="font-sans text-[11px] text-text-muted">—</span>;
        const pct = Math.round((p.qty / weeklyCapacity) * 100);
        return (
          <span className={"font-mono text-[11.5px] " + (pct > 100 ? "font-semibold text-warning-fg" : "text-text-muted")}>
            {pct}% dari {formatPcs(weeklyCapacity)}/minggu
          </span>
        );
      },
    },
    { key: "nilai", label: "Nilai", default: true, align: "right", render: (p) => formatRupiah(p.amount) },
    // Entitas SENGAJA tidak ditampilkan — PO Maklon di sistem ini tidak menggunakan entitas.
    {
      key: "status",
      label: "Status",
      default: true,
      render: (p) => {
        // Tahap bahan -> PRODUCTION -> SELESAI (Close PO), lihat vendorPoStatusBadge.
        const badge = vendorPoStatusBadge(p, vendorInvoices, materialPOs, invoices);
        return <StatusPill tone={badge.tone}>{badge.label}</StatusPill>;
      },
    },
    // Tgl PO ditampilkan default (ganti No PO — vendor lebih butuh tanggal PO-nya daripada
    // nomornya) sementara Target Prod dipindah ke toggle "Kolom" (dibatasi 7 kolom total);
    // Target Deadline dipertahankan karena itu tanggal paling actionable buat vendor dikejar.
    { key: "tglPO", label: "Tanggal PO", default: true, render: (p) => formatDate(mrpDetailFor(p.mrpId, mrpDetails)?.dates.poSent) },
    {
      key: "targetProd",
      label: "Target Prod",
      default: false,
      render: (p) => {
        const poSent = mrpDetailFor(p.mrpId, mrpDetails)?.dates.poSent;
        return poSent ? formatDate(addDays(poSent, 13)) : "—";
      },
    },
    {
      key: "targetDeadline",
      label: "Target Deadline",
      default: true,
      // Target deadline = 2 minggu dari tanggal PO diterbitkan (sebelumnya 3 minggu / +13+7 hari).
      render: (p) => {
        const poSent = mrpDetailFor(p.mrpId, mrpDetails)?.dates.poSent;
        return poSent ? formatDate(addDays(poSent, 14)) : "—";
      },
    },
    {
      key: "cancelLines",
      label: "Catatan perubahan dari Procurement",
      default: false,
      render: (p) =>
        p.cancelledLines.length ? (
          <div className="flex flex-col gap-1">
            {p.cancelledLines.map((c, i) => (
              <div key={i} className="text-danger-fg">
                {c.warna ? `${c.warna} · ${c.lengan} — ` : ""}
                {c.rolls} roll{c.pcs ? ` (${c.pcs} pcs)` : ""}: {c.note}
              </div>
            ))}
          </div>
        ) : (
          "—"
        ),
    },
    {
      key: "aksi",
      label: "Aksi",
      // Disembunyikan secara default (owner 2026-10-27), tetap bisa dimunculkan lewat menu Kolom. Vendor yang punya PO FOB tetap melihatnya,
      // karena tombol "Ajukan Invoice" PO FOB ada di kolom ini.
      default: myPOs.some((p) => p.isFob),
      render: (p) => {
        // Tahap 3 skema FOB (migration 0059, owner 2026-09-27: "langsung ke invoice, tanpa
        // tracking") -- PO FOB TIDAK lewat Cutting/Good Receive sama sekali, jadi punya render
        // "Aksi" sendiri: ajukan invoice langsung dari sini begitu status DELIVERY (dari lahir)
        // dan belum pernah diajukan. Dicek per-PO (p.isFob), BUKAN per-MRP lagi -- 1 MRP sekarang
        // bisa campur PO CMT & FOB (lihat catatan CatProd, migration 0058).
        if (p.isFob) {
          const inv = maklonInvoices.find((i) => i.maklonPoId === p.id);
          if (!inv) {
            return (
              <button
                onClick={() => handleAjukanFob(p.id)}
                disabled={submittingFobId === p.id}
                className="rounded-md bg-action-primary px-2.5 py-1 font-sans text-[11px] font-semibold text-white disabled:opacity-50"
              >
                {submittingFobId === p.id ? "Mengirim…" : "Ajukan Invoice"}
              </button>
            );
          }
          if (inv.status === "SUBMITTED") return <span className="font-sans text-[11px] text-text-muted">Menunggu approval Finance</span>;
          if (inv.status === "APPROVED") return <span className="font-sans text-[11px] text-text-muted">Disetujui — menunggu pembayaran</span>;
          return <span className="font-sans text-[11px] text-success-fg">Lunas</span>;
        }
        // Halaman ini murni monitoring status produksi — tidak ada tombol aksi sama sekali.
        // "Mulai Produksi" ada di halaman Good Receive (begitu bahan diterima), "Tandai
        // Selesai & Kirim" otomatis begitu target Finish Good tercapai (halaman Produksi),
        // dan "Ajukan Invoice Maklon" sekarang di halaman Invoice & Payment (tab "Invoice
        // Maklon") — supaya semua urusan tagihan ada di satu tempat, bukan tersebar.
        // qty 0 = seluruh material PO ini sudah dipindahkan Procurement ke vendor lain (lihat
        // catatan di maklonPoBadge) — tidak ada aksi apa pun yang perlu/bisa dilakukan vendor ini
        // lagi untuk PO tsb, jadi jangan tampilkan "Menunggu bahan diterima" yang menyesatkan.
        if (p.qty === 0) return <span className="font-sans text-[11px] text-text-muted">Material sudah dipindahkan ke vendor lain</span>;
        const displayStatus = maklonPoDisplayStatus(p, vendorInvoices);
        if (displayStatus === "PARTIAL_WAITING_MATERIAL" || displayStatus === "FULL_WAITING_MATERIAL") {
          const ready = materialReceivedForMaklon(p.mrpId, p.vendorProduksi, invoices);
          return (
            <span className="font-sans text-[11px] text-text-muted">
              {ready ? "Bahan diterima — mulai produksi di Good Receive" : "Menunggu bahan diterima"}
            </span>
          );
        }
        if (displayStatus === "PRODUCTION") {
          return <span className="font-sans text-[11px] text-text-muted">Sedang produksi — catat progress di halaman Produksi</span>;
        }
        if (displayStatus === "DELIVERY") {
          return (
            <span className="font-sans text-[11px] text-text-muted">
              Siap diinvoice —{" "}
              <Link href="/vendor-maklon/invoice-payment" className="font-semibold text-action-primary underline">
                ajukan di Invoice &amp; Payment
              </Link>
            </span>
          );
        }
        if (displayStatus === "INVOICE") return <span className="font-sans text-[11px] text-text-muted">Menunggu approval/pembayaran Finance</span>;
        if (displayStatus === "PAID" || displayStatus === "FULLY_PAID") return <span className="font-sans text-[11px] text-success-fg">Lunas</span>;
        return "—";
      },
    },
    {
      key: "rasio",
      label: "Form Rasio",
      default: true,
      render: (p) => (
        <button
          onClick={() => void downloadRasio(p)}
          disabled={rasioBusyId === p.id}
          className="inline-flex items-center gap-1 rounded-md border border-[#CBD5DF] px-2.5 py-1 font-sans text-[11px] font-semibold text-action-primary hover:bg-[#F2F4F7] disabled:opacity-50"
        >
          <Download size={12} />
          {rasioBusyId === p.id ? "Membuat…" : "Excel"}
        </button>
      ),
    },
    // Khusus vendor yang memakai sinkron spreadsheet (BAYU, owner 2026-11-16): template Produksi / Reject / Rework terisi keadaan ERP saat ini.
    ...(isSheetSyncVendor(vendorId)
      ? [
          {
            key: "spreadsheet",
            label: "Spreadsheet",
            default: true,
            render: (p: MergedPO) => <SheetLinkCell link={sheetLinks.links.find((l) => l.mrpId === p.mrpId.toUpperCase())} onOpen={() => setSheetDialogMrp(p.mrpId)} />,
          } as ColumnDef<MergedPO>,
          {
            key: "templateSheet",
            label: "Template Sheet",
            default: true,
            render: (p: MergedPO) => (
              <button
                onClick={() => void downloadSheetTemplate(p)}
                disabled={sheetBusyId === p.id}
                className="inline-flex items-center gap-1 rounded-md border border-[#CBD5DF] px-2.5 py-1 font-sans text-[11px] font-semibold text-action-primary hover:bg-[#F2F4F7] disabled:opacity-50"
              >
                <Download size={12} />
                {sheetBusyId === p.id ? "Membuat…" : "Excel"}
              </button>
            ),
          } as ColumnDef<MergedPO>,
        ]
      : []),
  ];

  return (
    <AppShell
      role="vendorMaklon"
      vendorId={vendorId}
      activeHref="/vendor-maklon/po-produksi"
      breadcrumb={["Dashboard", "PO Produksi Saya"]}
      title="PO Produksi Saya"
      subtitle={`${myPOs.length} PO produksi yang sudah disetujui Finance`}
      roleOverride={VENDOR_PRODUKSI[vendorId]?.name ?? vendorId}
      entityOverride="Vendor Produksi"
    >
      <div className="vp-po-page">
      {sheetDialogMrp && (
        <SheetLinkDialog
          mrpId={sheetDialogMrp}
          link={sheetLinks.links.find((l) => l.mrpId === sheetDialogMrp.toUpperCase())}
          onClose={() => setSheetDialogMrp(null)}
          onChanged={sheetLinks.reload}
        />
      )}
      <DataTable
        title="PO produksi saya"
        headerActions={isSheetSyncVendor(vendorId) ? <SheetSyncAllButton links={sheetLinks.links} loaded={sheetLinks.loaded} error={sheetLinks.error} reload={sheetLinks.reload} /> : undefined}
        mobileCards
        rowClassName={() => "m-grid2 vp-card vp-pop vp-pop-tap vp-po-card"}
        columns={columns}
        rows={myPOs}
        keyOf={(p) => p.id}
        firstColumnLabel="No. MRP"
        firstColumnRender={(p) => (
          <span className="font-mono">
            {p.mrpId}
            {p.parts.length > 1 && <span className="ml-1.5 font-sans text-[10px] text-text-muted">gabungan {p.parts.length} PO</span>}
          </span>
        )}
        filterDefs={[
          { label: "No MRP", options: Array.from(new Set(myPOs.map((p) => p.mrpId))), test: (p, v) => p.mrpId === v },
          {
            label: "Status",
            options: Array.from(new Set(myPOs.map((p) => vendorPoStatusBadge(p, vendorInvoices, materialPOs, invoices).label))),
            test: (p, v) => vendorPoStatusBadge(p, vendorInvoices, materialPOs, invoices).label === v,
          },
        ]}
        emptyText="Belum ada PO produksi yang disetujui Finance untuk vendor Anda."
        renderExpanded={(p) => {
          const detail = mrpDetailFor(p.mrpId, mrpDetails);
          const rows = detail?.aduanRows.filter((a) => a.vendor === p.vendorProduksi) ?? [];
          // HP saja: isi pop-up (lihat .vp-po-page di globals.css) -- info yang tidak tampil di kartu, memakai render kolom yang sama.
          const mobileInfo = (
            <div className="md:hidden">
              <div className="font-mono text-[17px] font-bold text-text-primary">{p.mrpId}</div>
              <div className="mb-3 mt-0.5 font-sans text-[12px] text-text-muted">Info PO</div>
              {columns
                .filter((c) => c.key === "qtyVsKapasitas" || c.key === "nilai" || c.key === "tglPO")
                .map((c) => (
                  <div key={c.key} className="flex items-baseline justify-between gap-4 border-t border-[#E5E7EB] py-3 font-sans text-[14px] text-text-primary">
                    <span className="flex-none text-[12.5px] text-text-muted">{c.label}</span>
                    <span className="min-w-0 text-right font-medium">{c.render(p)}</span>
                  </div>
                ))}
            </div>
          );
          if (rows.length === 0) {
            return (
              <>
                {mobileInfo}
                <div className="font-sans text-[11.5px] text-text-muted max-md:hidden">Belum ada rincian aduan pola untuk PO ini.</div>
              </>
            );
          }
          return (
            <>
              {mobileInfo}
              <div className="max-md:hidden">
                {/* Pengelompokan tampilan per jenis produk (owner 2026-12-09): REGULER (COMBED 24S + 30S), RIB, TUNIK, KIDS. Satu PO tetap satu PO. */}
                {(() => {
                  const jenisOfRow = (a: AduanPolaRow) =>
                    jenisTampilanOfKategori(detail?.lenganGroups.find((g) => g.id === a.lenganGroupId)?.kategori ?? kategoriMentahOf(p.mrpId, a.warna, a.lengan, mrpDetails));
                  const byJenis = new Map<string, AduanPolaRow[]>();
                  for (const a of rows) {
                    const j = jenisOfRow(a);
                    const list = byJenis.get(j);
                    if (list) list.push(a);
                    else byJenis.set(j, [a]);
                  }
                  return sortByJenis(Array.from(byJenis.keys()), (j) => j).map((j) => {
                    const jr = byJenis.get(j) ?? [];
                    const pcs = jr.reduce((n, a) => n + a.qty, 0);
                    const nWarna = new Set(jr.map((a) => a.warna)).size;
                    return (
                      <div key={j} className="mb-5 last:mb-0">
                        <KategoriBanner boxed label={kelompokLabel(p.mrpId, j)} info={`${nWarna} warna · ${formatPcs(pcs)} pcs`} />
                        <LenganQtyCards rows={jr} detail={detail} />
                        <KategoriTargetPanel rows={rows} detail={detail} vendorId={p.vendorProduksi} mrpId={p.mrpId} jenis={j} />
                        <AduanDetailTree rows={jr} showRoll={isSafetyStockVendor(p.vendorProduksi)} />
                      </div>
                    );
                  });
                })()}
              </div>
            </>
          );
        }}
      />
      </div>
    </AppShell>
  );
}

export default function VendorPoProduksiPage() {
  return <VendorAuthGuard>{(vendorId) => <PoProduksiContent vendorId={vendorId} />}</VendorAuthGuard>;
}
