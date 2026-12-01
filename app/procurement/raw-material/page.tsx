"use client";

import { useEffect, useMemo, useState } from "react";
import { Banknote, Boxes, Factory, Percent } from "lucide-react";
import { AppShell } from "@/components/shell/app-shell";
import { Button } from "@/components/ui/button";
import { KpiCard } from "@/components/ui/kpi-card";
import { DataTable, aggSum, type ColumnDef } from "@/components/mrp/data-table";
import { MultiSelectFilter } from "@/components/mrp/multi-select-filter";
import { InfoPopover } from "@/components/ui/info-popover";
import { useMrpStore } from "@/lib/mrp/store";
import { formatDate, formatRupiah } from "@/lib/mrp/derive";
import { VENDOR_PRODUKSI } from "@/lib/mrp/seed";
import { rawMaterialLines, summarizeRawMaterial, type RawMaterialSummary } from "@/lib/mrp/rawMaterialReport";
import { exportRawMaterialExcel } from "@/lib/mrp/exportRawMaterialExcel";
import { Tabs } from "@/components/ui/tabs";
import { RawMaterialRollTab } from "@/components/procurement/raw-material-roll-tab";

const vendorName = (id: string) => VENDOR_PRODUKSI[id]?.name ?? id;
const rp = (n: number) => formatRupiah(Math.round(n));
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const BULAN = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];
const bulanLabel = (ym: string) => {
  const [y, m] = ym.split("-");
  return `${BULAN[Number(m) - 1] ?? m} ${y}`;
};

/** Penjelasan kolom berumus (ikon "i" di header): asal nilai dan rumusnya. */
const INFO = {
  rollWip: {
    title: "Roll WIP",
    body: (
      <>
        <p>Roll kain yang sudah <b>masuk produksi</b> tetapi belum ditutup.</p>
        <p className="mt-1.5"><b>Rumus:</b> jumlah roll yang code roll-nya punya batch produksi (vendor menekan Mulai Resting) dan batch itu belum ditutup.</p>
        <p className="mt-1.5 text-text-muted">Sumber: code roll di Good Receive dan penimbangan, dicocokkan ke batch produksi vendor.</p>
      </>
    ),
  },
  rollSelesai: {
    title: "Roll selesai",
    body: (
      <>
        <p>Roll kain yang produksinya sudah <b>selesai</b>.</p>
        <p className="mt-1.5"><b>Rumus:</b> jumlah roll yang batch produksinya sudah ditutup (Tutup Roll, tutup otomatis saat FG penuh, atau Selesai Produksi).</p>
      </>
    ),
  },
  rollSisa: {
    title: "Roll sisa",
    body: (
      <>
        <p>Roll kain yang <b>belum dipakai</b> produksi.</p>
        <p className="mt-1.5"><b>Rumus:</b> Roll dibeli − Roll WIP − Roll selesai.</p>
        <p className="mt-1.5 text-text-muted">Termasuk roll yang belum diterima vendor atau belum diresting.</p>
      </>
    ),
  },
  sebelum: {
    title: "Total sebelum diskon",
    body: (
      <>
        <p><b>Rumus:</b> jumlah dari (harga per kg × berat kotor tiap roll) untuk kain, ditambah total item tambahan (rib, kerah, manset).</p>
        <p className="mt-1.5 text-text-muted">Sumber: harga per kg dan berat roll dari invoice di Paying Voucher.</p>
      </>
    ),
  },
  diskon: {
    title: "Diskon",
    body: (
      <>
        <p><b>Rumus:</b> Total sebelum diskon − Total invoice setelah diskon.</p>
        <p className="mt-1.5 text-text-muted">Diskon di Paying Voucher hanya satu angka per invoice; di sini dibagi ke tiap warna dan item sebanding nilainya.</p>
      </>
    ),
  },
  setelah: {
    title: "Total invoice setelah diskon",
    body: (
      <>
        <p><b>Rumus:</b> nilai sebelum diskon × faktor.</p>
        <p className="mt-1.5">Faktor = total invoice tercatat ÷ (kain + item tambahan sebelum diskon).</p>
        <p className="mt-1.5 text-text-muted">Jumlah semua baris dalam satu invoice sama dengan total invoice di Paying Voucher.</p>
      </>
    ),
  },
  wip: {
    title: "WIP (Rp)",
    body: (
      <>
        <p>Nilai roll yang berstatus <b>WIP</b>.</p>
        <p className="mt-1.5"><b>Rumus:</b> jumlah nilai roll WIP, dengan nilai per roll = harga per kg × berat kotor roll × faktor diskon.</p>
        <p className="mt-1.5"><b>Rib / kerah / manset (≈ estimasi):</b> kg per roll = kg rib warna·lengan di MRP ÷ jumlah roll warna·lengan itu. Dikalikan roll kain WIP warna yang sama di invoice ini, lalu × harga per kg setelah diskon.</p>
      </>
    ),
  },
  selesai: {
    title: "Selesai produksi (Rp)",
    body: (
      <>
        <p>Nilai roll yang berstatus <b>selesai</b>.</p>
        <p className="mt-1.5"><b>Rumus:</b> jumlah nilai roll selesai, dengan nilai per roll = harga per kg × berat kotor roll × faktor diskon.</p>
      </>
    ),
  },
  sisa: {
    title: "Sisa bahan baku (Rp)",
    body: (
      <>
        <p>Nilai roll yang <b>belum dipakai</b> produksi.</p>
        <p className="mt-1.5"><b>Rumus:</b> jumlah nilai roll sisa, dengan nilai per roll = harga per kg × berat kotor roll × faktor diskon.</p>
        <p className="mt-1.5"><b>Rib / kerah / manset (≈ estimasi):</b> nilai dibeli − estimasi WIP − estimasi selesai.</p>
        <p className="mt-1.5 text-text-muted">Termasuk roll yang belum diterima vendor.</p>
      </>
    ),
  },
} as const;

function InfoTip({ k }: { k: keyof typeof INFO }) {
  return <InfoPopover title={INFO[k].title}>{INFO[k].body}</InfoPopover>;
}

const selectCls = "rounded-md border border-border-subtle bg-white px-2.5 py-[6px] font-sans text-[11.5px] font-medium text-[#31414F]";

/** Popup penuh rincian satu MRP x vendor (owner 2026-10-26): tabel per warna dan jenis bahan dengan filter sendiri dan total yang mengikuti filter. */
function RawMaterialDetailModal({ summary, mrpCreated, onClose }: { summary: RawMaterialSummary; mrpCreated: Map<string, string>; onClose: () => void }) {
  const [warna, setWarna] = useState<string[]>([]);
  const [jenis, setJenis] = useState<string[]>([]);
  const [noInvoice, setNoInvoice] = useState<string[]>([]);
  const [q, setQ] = useState("");
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const all = summary.lines;
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return all
      .filter((l) => (warna.length === 0 || warna.includes(l.warna)) && (jenis.length === 0 || jenis.includes(l.jenis)) && (noInvoice.length === 0 || noInvoice.includes(l.noInvoice)) && (!needle || `${l.warna} ${l.jenis} ${l.noInvoice} ${l.kategori}`.toLowerCase().includes(needle)))
      .sort((a, b) => (a.bookedAt < b.bookedAt ? 1 : a.bookedAt > b.bookedAt ? -1 : 0) || a.warna.localeCompare(b.warna) || a.jenis.localeCompare(b.jenis));
  }, [all, warna, jenis, noInvoice, q]);
  const kainRows = rows.filter((l) => l.kind === "KAIN");
  const num = "whitespace-nowrap px-3 py-2 text-right font-mono";
  const hasFilter = warna.length > 0 || jenis.length > 0 || noInvoice.length > 0 || !!q.trim();

  async function doExport() {
    setExporting(true);
    try {
      await exportRawMaterialExcel(summarizeRawMaterial(rows, mrpCreated), rows, [`MRP ${summary.mrpId}`, `vendor ${vendorName(summary.vendorProduksi)}`, warna.length > 0 && `warna ${warna.join("/")}`, jenis.length > 0 && `jenis ${jenis.join("/")}`, noInvoice.length > 0 && `invoice ${noInvoice.join("/")}`, q.trim() && `cari "${q.trim()}"`].filter(Boolean).join(", "));
    } finally {
      setExporting(false);
    }
  }

  return (
    // Redesign 2026-11-16 (pola PPIC): rincian dibuka sebagai panel samping kanan, isinya sama.
    <div className="fixed inset-0 z-50 flex justify-end bg-[#0B131B]/35" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        className="flex h-full w-full max-w-[1180px] flex-col overflow-hidden bg-white shadow-[-12px_0_32px_rgba(11,19,27,.18)] motion-safe:animate-in motion-safe:slide-in-from-right-8 motion-safe:fade-in motion-safe:duration-200"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-border-subtle px-5 py-3">
          <div className="font-sans text-[15px] font-semibold text-text-primary">
            Rincian raw material · <span className="font-mono">{summary.mrpId}</span> · {vendorName(summary.vendorProduksi)}
          </div>
          <div className="font-sans text-[11.5px] text-text-muted">
            {summary.kategori} · {summary.invoiceCount} invoice
          </div>
          <div className="ml-auto flex items-center gap-2">
            <Button onClick={() => void doExport()} disabled={exporting || rows.length === 0} variant="muted" size="xs">
              {exporting ? "Menyiapkan…" : "Export Excel"}
            </Button>
            <button onClick={onClose} aria-label="Tutup" className="rounded-md border border-[#CBD5DF] bg-white px-3 py-[6px] font-sans text-xs font-semibold text-action-primary">
              Tutup
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-b border-border-subtle bg-[#FAFBFC] px-5 py-2.5">
          <MultiSelectFilter label="Warna" options={Array.from(new Set(all.map((l) => l.warna))).sort()} value={warna} onChange={setWarna} />
          <MultiSelectFilter label="Jenis bahan" options={Array.from(new Set(all.map((l) => l.jenis))).sort()} value={jenis} onChange={setJenis} />
          <MultiSelectFilter label="No. invoice supplier" options={Array.from(new Set(all.map((l) => l.noInvoice))).sort()} value={noInvoice} onChange={setNoInvoice} />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Cari warna, jenis, atau invoice…" className={selectCls + " min-w-[220px] flex-1 max-w-[320px] font-normal"} />
          {hasFilter && (
            <button
              onClick={() => {
                setWarna([]);
                setJenis([]);
                setNoInvoice([]);
                setQ("");
              }}
              className="font-sans text-[11.5px] font-semibold text-action-primary underline"
            >
              Hapus filter
            </button>
          )}
          <span className="ml-auto font-sans text-[11px] text-text-muted">
            {rows.length} dari {all.length} baris
          </span>
        </div>

        <div className="min-h-0 flex-1 overflow-auto">
          <table className="w-full min-w-[1180px] border-collapse font-sans text-[12px] text-[#31414F]">
            <thead className="sticky top-0 z-10">
              <tr className="border-b-2 border-accent-blue bg-info-bg text-[10.5px] font-medium uppercase tracking-wider text-info-fg">
                <th className="px-3 py-2.5 text-left">Warna</th>
                <th className="px-3 py-2.5 text-left">Jenis bahan</th>
                <th className="px-3 py-2.5 text-left" title="Nomor invoice dari supplier">No. invoice supplier</th>
                <th className="px-3 py-2.5 text-left">Tanggal</th>
                <th className="px-3 py-2.5 text-right">Roll dibeli</th>
                <th className="px-3 py-2.5 text-right">WIP<InfoTip k="rollWip" /></th>
                <th className="px-3 py-2.5 text-right">Selesai<InfoTip k="rollSelesai" /></th>
                <th className="px-3 py-2.5 text-right">Sisa<InfoTip k="rollSisa" /></th>
                <th className="px-3 py-2.5 text-right">Setelah diskon<InfoTip k="setelah" /></th>
                <th className="px-3 py-2.5 text-right">WIP (Rp)<InfoTip k="wip" /></th>
                <th className="px-3 py-2.5 text-right">Sisa (Rp)<InfoTip k="sisa" /></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((l) => (
                <tr key={l.key} className="border-b border-[#EEF1F4] hover:bg-[#FAFBFC]">
                  <td className="px-3 py-2">{l.warna}</td>
                  <td className="px-3 py-2">
                    {l.jenis}
                    {l.kind !== "KAIN" && <span className="block text-[10px] text-text-muted">{l.kategori}</span>}
                  </td>
                  <td className="px-3 py-2 font-mono" title={`ID invoice internal: ${l.invoiceId}`}>{l.noInvoice}</td>
                  <td className="px-3 py-2 font-mono text-text-muted">{formatDate(l.bookedAt)}</td>
                  {l.kind === "KAIN" ? (
                    <>
                      <td className={num}>{l.rollBeli}</td>
                      <td className={num}>{l.rollWip}</td>
                      <td className={num}>{l.rollSelesai}</td>
                      <td className={num}>{l.rollSisa}</td>
                    </>
                  ) : (
                    <td
                      colSpan={4}
                      className="px-3 py-2 text-right font-mono text-text-muted"
                      title={l.estimasi ? "Estimasi: kg per roll di MRP x roll kain warna ini yang sudah WIP / selesai" : "Pemakaian item ini tidak dilacak per roll"}
                    >
                      {l.beratKg} kg{l.estimasi ? ` · est. WIP ${(l.kgWip ?? 0).toFixed(1)} · selesai ${(l.kgSelesai ?? 0).toFixed(1)}` : " · hanya pembelian"}
                    </td>
                  )}
                  <td className={num + " font-semibold"}>{rp(l.nilaiSetelahDiskon)}</td>
                  <td className={num}>{l.kind === "KAIN" || l.estimasi ? <>{l.estimasi && <span className="text-text-muted">≈ </span>}{rp(l.nilaiWip)}</> : "—"}</td>
                  <td className={num}>{l.kind === "KAIN" || l.estimasi ? <>{l.estimasi && <span className="text-text-muted">≈ </span>}{rp(l.nilaiSisa)}</> : "—"}</td>
                </tr>
              ))}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={11} className="px-3 py-8 text-center text-text-muted">Tidak ada baris yang cocok dengan filter.</td>
                </tr>
              )}
            </tbody>
            {rows.length > 0 && (
              <tfoot className="sticky bottom-0">
                <tr className="border-t-2 border-[#CFE0EF] bg-info-bg font-semibold text-info-fg">
                  <td className="px-3 py-2.5" colSpan={4}>Total (sesuai filter)</td>
                  <td className={num}>{sum(kainRows.map((l) => l.rollBeli))}</td>
                  <td className={num}>{sum(kainRows.map((l) => l.rollWip))}</td>
                  <td className={num}>{sum(kainRows.map((l) => l.rollSelesai))}</td>
                  <td className={num}>{sum(kainRows.map((l) => l.rollSisa))}</td>
                  <td className={num}>{rp(sum(rows.map((l) => l.nilaiSetelahDiskon)))}</td>
                  <td className={num}>{rp(sum(rows.map((l) => l.nilaiWip)))}</td>
                  <td className={num}>{rp(sum(rows.map((l) => l.nilaiSisa)))}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
        <div className="border-t border-border-subtle px-5 py-2 font-sans text-[10.5px] text-text-muted">
          WIP = roll yang sudah masuk produksi tetapi belum ditutup · Selesai = roll ditutup · Sisa = dibeli dikurangi WIP dan selesai (termasuk yang belum diterima vendor). Nilai per roll = harga per kg x berat kotor, setelah diskon invoice dibagi
          sebanding nilai.
        </div>
      </div>
    </div>
  );
}

/** Pilih MRP yang akan diunduh ke Excel (boleh lebih dari satu). Pilihan awal: semua MRP yang sedang tampil di tabel. */
function ExportMrpDialog({ options, onCancel, onConfirm, busy }: { options: { mrpId: string; vendors: number; nilai: number }[]; onCancel: () => void; onConfirm: (mrpIds: string[]) => void; busy: boolean }) {
  const [picked, setPicked] = useState<Set<string>>(new Set(options.map((o) => o.mrpId)));
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);
  const allOn = picked.size === options.length;
  function toggle(id: string) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B131B]/45 p-4" onClick={onCancel}>
      <div className="flex max-h-[80vh] w-full max-w-[440px] flex-col overflow-hidden rounded-lg bg-white shadow-[0_8px_24px_rgba(11,19,27,.25)]" onClick={(e) => e.stopPropagation()}>
        <div className="border-b border-border-subtle px-5 py-3.5">
          <div className="font-sans text-[14px] font-semibold text-text-primary">Export Excel: pilih No. MRP</div>
          <div className="mt-0.5 font-sans text-[11.5px] text-text-muted">Pilih satu atau beberapa MRP yang mau diunduh. Filter di halaman tetap berlaku.</div>
        </div>
        <div className="flex items-center justify-between border-b border-[#EEF1F4] px-5 py-2 font-sans text-[11px]">
          <button type="button" onClick={() => setPicked(new Set(allOn ? [] : options.map((o) => o.mrpId)))} className="font-semibold text-action-primary hover:underline">
            {allOn ? "Hapus semua pilihan" : "Pilih semua"}
          </button>
          <span className="text-text-muted">{picked.size} dari {options.length} MRP dipilih</span>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto py-1">
          {options.map((o) => (
            <label key={o.mrpId} className="flex cursor-pointer items-center gap-2.5 px-5 py-2 font-sans text-[12.5px] text-[#31414F] hover:bg-[#F7F9FB]">
              <input type="checkbox" checked={picked.has(o.mrpId)} onChange={() => toggle(o.mrpId)} className="h-3.5 w-3.5 accent-accent-blue" />
              <span className="font-mono font-medium">{o.mrpId}</span>
              <span className="ml-auto text-[11px] text-text-muted">{o.vendors} vendor · {rp(o.nilai)}</span>
            </label>
          ))}
        </div>
        <div className="flex justify-end gap-2 border-t border-border-subtle px-5 py-3">
          <button onClick={onCancel} className="rounded-md border border-[#CBD5DF] bg-white px-3.5 py-[7px] font-sans text-xs font-semibold text-action-primary">
            Batal
          </button>
          <Button onClick={() => onConfirm(options.map((o) => o.mrpId).filter((id) => picked.has(id)))} disabled={picked.size === 0 || busy} variant="primary" size="sm">
            {busy ? "Menyiapkan…" : `Download (${picked.size} MRP)`}
          </Button>
        </div>
      </div>
    </div>
  );
}

export default function RawMaterialPage() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const invoices = useMrpStore((s) => s.invoices);
  const productionBatches = useMrpStore((s) => s.productionBatches);
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const staticMrps = useMrpStore((s) => s.staticMrps);
  const deliveryKolis = useMrpStore((s) => s.deliveryKolis);

  const [bulan, setBulan] = useState<string[]>([]);
  const [kategori, setKategori] = useState<string[]>([]);
  const [jenis, setJenis] = useState<string[]>([]);
  const [exporting, setExporting] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [detailKey, setDetailKey] = useState<string | null>(null);
  const [tab, setTab] = useState<"roll" | "mrp">("roll");

  const allLines = useMemo(() => rawMaterialLines(invoices, productionBatches, mrpDetails, staticMrps, deliveryKolis), [invoices, productionBatches, mrpDetails, staticMrps, deliveryKolis]);
  const lines = useMemo(
    () =>
      allLines.filter(
        (l) =>
          (bulan.length === 0 || bulan.includes(l.bookedAt.slice(0, 7))) &&
          (kategori.length === 0 || kategori.includes(l.kategori)) &&
          (jenis.length === 0 || jenis.includes(l.jenis))
      ),
    [allLines, bulan, kategori, jenis]
  );
  // Urutan MRP mengikuti tanggal MRP dibuat (terbaru di atas), sama seperti halaman MRP di PPIC.
  const mrpCreated = useMemo(() => new Map(mrpDetails.map((d) => [d.mrp.id, d.dates?.created ?? ""])), [mrpDetails]);
  const allSummaries = useMemo(() => summarizeRawMaterial(lines, mrpCreated), [lines, mrpCreated]);
  // No. MRP dan Vendor kini filter gaya Odoo di tabel; kartu dan export mengikuti baris yang lolos filter tabel.
  const [shownKeys, setShownKeys] = useState<Set<string> | null>(null);

  if (!mounted) return null;
  const summaries = shownKeys ? allSummaries.filter((s) => shownKeys.has(s.key)) : allSummaries;

  const bulanOptions = Array.from(new Set(allLines.map((l) => l.bookedAt.slice(0, 7)).filter(Boolean))).sort().reverse();
  const totalSetelah = sum(summaries.map((s) => s.nilaiSetelahDiskon));
  const totalSebelum = sum(summaries.map((s) => s.nilaiSebelumDiskon));
  const totalDiskon = sum(summaries.map((s) => s.diskon));
  const nilaiWip = sum(summaries.map((s) => s.nilaiWip));
  const nilaiSisa = sum(summaries.map((s) => s.nilaiSisa));
  const rollBeli = sum(summaries.map((s) => s.rollBeli));
  const rollWip = sum(summaries.map((s) => s.rollWip));
  const rollSelesai = sum(summaries.map((s) => s.rollSelesai));
  const rollSisa = sum(summaries.map((s) => s.rollSisa));

  const filterLabel = [bulan.length > 0 && `bulan ${bulan.map(bulanLabel).join("/")}`, shownKeys && shownKeys.size < allSummaries.length && `${shownKeys.size} baris MRP x vendor tersaring`, kategori.length > 0 && `kategori ${kategori.join("/")}`, jenis.length > 0 && `jenis ${jenis.join("/")}`].filter(Boolean).join(", ");

  const columns: ColumnDef<RawMaterialSummary>[] = [
    { key: "mrp", label: "No. MRP", default: false, render: (s) => <span className="font-mono">{s.mrpId}</span> },
    { key: "kategori", label: "Kategori produk", default: true, render: (s) => s.kategori },
    { key: "jenis", label: "Jenis bahan", default: false, render: (s) => s.jenis },
    { key: "invoice", aggregate: aggSum((s) => s.invoiceCount, (n) => <span className="font-semibold">{n}</span>), label: "Invoice", default: false, align: "right", render: (s) => s.invoiceCount },
    { key: "rollBeli", aggregate: aggSum((s) => s.rollBeli, (n) => <span className="font-semibold">{n}</span>), label: "Roll dibeli", default: true, align: "right", render: (s) => s.rollBeli },
    { key: "rollWip", aggregate: aggSum((s) => s.rollWip, (n) => <span className="font-semibold">{n}</span>), label: "Roll WIP", default: true, align: "right", info: INFO.rollWip, render: (s) => s.rollWip },
    { key: "rollSelesai", aggregate: aggSum((s) => s.rollSelesai, (n) => <span className="font-semibold">{n}</span>), label: "Roll selesai", default: true, align: "right", info: INFO.rollSelesai, render: (s) => s.rollSelesai },
    { key: "rollSisa", aggregate: aggSum((s) => s.rollSisa, (n) => <span className="font-semibold">{n}</span>), label: "Roll sisa", default: true, align: "right", info: INFO.rollSisa, render: (s) => s.rollSisa },
    { key: "sebelum", aggregate: aggSum((s) => s.nilaiSebelumDiskon, (n) => <span className="font-semibold">{rp(n)}</span>), label: "Total sebelum diskon", default: false, align: "right", info: INFO.sebelum, render: (s) => rp(s.nilaiSebelumDiskon) },
    { key: "diskon", aggregate: aggSum((s) => s.diskon, (n) => <span className="font-semibold">{rp(n)}</span>), label: "Diskon", default: true, align: "right", info: INFO.diskon, render: (s) => rp(s.diskon) },
    { key: "setelah", aggregate: aggSum((s) => s.nilaiSetelahDiskon, (n) => <span className="font-semibold">{rp(n)}</span>), label: "Total invoice setelah diskon", default: true, align: "right", info: INFO.setelah, render: (s) => <span className="font-semibold">{rp(s.nilaiSetelahDiskon)}</span> },
    { key: "wip", aggregate: aggSum((s) => s.nilaiWip, (n) => <span className="font-semibold">{rp(n)}</span>), label: "WIP (Rp)", default: true, align: "right", info: INFO.wip, render: (s) => rp(s.nilaiWip) },
    { key: "selesai", aggregate: aggSum((s) => s.nilaiSelesai, (n) => <span className="font-semibold">{rp(n)}</span>), label: "Selesai produksi (Rp)", default: false, align: "right", info: INFO.selesai, render: (s) => rp(s.nilaiSelesai) },
    { key: "sisa", aggregate: aggSum((s) => s.nilaiSisa, (n) => <span className="font-semibold">{rp(n)}</span>), label: "Sisa bahan baku (Rp)", default: true, align: "right", info: INFO.sisa, render: (s) => rp(s.nilaiSisa) },
  ];

  async function doExport(mrpIds: string[]) {
    const chosen = new Set(mrpIds);
    const chosenSummaries = summaries.filter((x) => chosen.has(x.mrpId));
    const shownSet = new Set(summaries.map((x) => x.key));
    const chosenLines = lines.filter((l) => chosen.has(l.mrpId) && shownSet.has(`${l.mrpId}|${l.vendorProduksi}`));
    setExporting(true);
    try {
      await exportRawMaterialExcel(chosenSummaries, chosenLines, [filterLabel, `MRP diunduh: ${mrpIds.join(", ")}`].filter(Boolean).join(" · "));
      setExportOpen(false);
    } finally {
      setExporting(false);
    }
  }
  // Pilihan MRP untuk dialog export: MRP yang sedang tampil di tabel (urutan sama), beserta jumlah vendor dan total tagihannya.
  const exportOptions = Array.from(new Set(summaries.map((x) => x.mrpId))).map((id) => {
    const rowsOfMrp = summaries.filter((x) => x.mrpId === id);
    return { mrpId: id, vendors: rowsOfMrp.length, nilai: sum(rowsOfMrp.map((x) => x.nilaiSetelahDiskon)) };
  });

  return (
    <AppShell
      role="procurement"
      activeHref="/procurement/raw-material"
      breadcrumb={["Dashboard", "Raw Material"]}
      title="Raw Material"
      subtitle="Pembelian dan penggunaan bahan baku per roll, per MRP dan vendor produksi"
    >
      <Tabs
        items={[
          { key: "roll", label: "Per Roll" },
          { key: "mrp", label: "Per MRP dan vendor" },
        ]}
        active={tab}
        onChange={(k) => setTab(k as "roll" | "mrp")}
      />
      {tab === "roll" && <RawMaterialRollTab focus="roll" />}
      {tab === "mrp" && (
      <>
      <div className="grid grid-cols-4 gap-3.5 max-lg:grid-cols-2 max-sm:grid-cols-1">
        <KpiCard label="Total invoice setelah diskon" value={rp(totalSetelah)} valueClassName="text-[20px]" sub={`Sebelum diskon ${rp(totalSebelum)}`} accent="blue" icon={Banknote} />
        <KpiCard label="Total diskon" value={rp(totalDiskon)} valueClassName="text-[20px]" sub={totalSebelum > 0 ? `${((totalDiskon / totalSebelum) * 100).toFixed(2).replace(".", ",")}% dari total sebelum diskon` : undefined} accent="teal" icon={Percent} />
        <KpiCard label="Nilai WIP" value={rp(nilaiWip)} valueClassName="text-[20px]" sub={`${rollWip} roll sedang diproduksi`} accent="orange" icon={Factory} />
        <KpiCard label="Sisa bahan baku" value={rp(nilaiSisa)} valueClassName="text-[20px]" sub={`${rollSisa} roll belum dipakai · ${rollSelesai} selesai dari ${rollBeli} dibeli`} accent="purple" icon={Boxes} />
      </div>

      <div>
        <DataTable
          title="Raw material per MRP dan vendor"
          subtitle={
            bulan.length > 0
              ? `Bulan ${bulan.map(bulanLabel).join(", ")}: invoice yang dibuat pada bulan itu; WIP dan sisa adalah kondisi saat ini.`
              : `${summaries.length} baris · klik baris untuk membuka rincian per warna dan jenis bahan`
          }
          headerActions={
            <>
            <MultiSelectFilter label="Bulan invoice" options={bulanOptions} value={bulan} onChange={setBulan} labelOf={bulanLabel} />
            <MultiSelectFilter label="Kategori produk" options={Array.from(new Set(allLines.map((l) => l.kategori))).sort()} value={kategori} onChange={setKategori} />
            <MultiSelectFilter label="Jenis bahan" options={Array.from(new Set(allLines.map((l) => l.jenis))).sort()} value={jenis} onChange={setJenis} />
            {bulan.length + kategori.length + jenis.length > 0 && (
              <button
                onClick={() => {
                  setBulan([]);
                  setKategori([]);
                  setJenis([]);
                }}
                className="font-sans text-[11.5px] font-semibold text-action-primary underline"
              >
                Hapus filter
              </button>
            )}
              <Button onClick={() => setExportOpen(true)} disabled={summaries.length === 0} variant="muted" size="xs">
                Export Excel
              </Button>
            </>
          }
          columns={columns}
          rows={allSummaries}
          keyOf={(s) => s.key}
          firstColumnLabel="Vendor"
          firstColumnRender={(s) => <span className="font-medium">{vendorName(s.vendorProduksi)}</span>}
          filterDefs={[
            { label: "No. MRP", options: Array.from(new Set(allSummaries.map((s) => s.mrpId))), test: (s, v) => s.mrpId === v },
            { label: "Vendor", options: Array.from(new Set(allSummaries.map((s) => vendorName(s.vendorProduksi)))).sort(), test: (s, v) => vendorName(s.vendorProduksi) === v },
          ]}
          defaultGroupBy={["No. MRP"]}
          onFilteredRows={(list) => setShownKeys(new Set(list.map((s) => s.key)))}
          onRowClick={(s) => setDetailKey(s.key)}
          emptyText="Belum ada invoice bahan untuk filter ini."
        />
      </div>
      </>
      )}
      {exportOpen && <ExportMrpDialog options={exportOptions} onCancel={() => setExportOpen(false)} onConfirm={(ids) => void doExport(ids)} busy={exporting} />}
      {detailKey && summaries.find((x) => x.key === detailKey) && (
        <RawMaterialDetailModal summary={summaries.find((x) => x.key === detailKey) as RawMaterialSummary} mrpCreated={mrpCreated} onClose={() => setDetailKey(null)} />
      )}
    </AppShell>
  );
}
