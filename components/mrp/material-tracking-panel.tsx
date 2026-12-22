"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { alertDialog } from "@/components/ui/confirm-dialog";
import { DataTable, aggSame, aggSum, type ColumnDef, type FilterDef } from "@/components/mrp/data-table";
import { StageBadge } from "@/components/ui/stage-badge";
import { SEGMEN_PRODUK, formatDate, formatPcs, localDateString, segmenProdukOf } from "@/lib/mrp/derive";
import { VENDOR_PRODUKSI } from "@/lib/mrp/seed";
import { TRACK_STAGES, TRACK_STATUSES, type TrackStage } from "@/lib/mrp/itemTracking";
import type { MaterialLine } from "@/lib/mrp/materialTracking";
import { exportMaterialLinesExcel } from "@/lib/mrp/exportMaterialLinesExcel";
import { compareTextNumeric } from "@/lib/mrp/textCompare";
import { cn } from "@/lib/utils";

const vendorLabel = (id: string) => (id ? VENDOR_PRODUKSI[id]?.name ?? id : "Belum dialokasikan");
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const uniq = (xs: string[]) => Array.from(new Set(xs.filter(Boolean))).sort((a, b) => compareTextNumeric(a, b));
const FLOW: readonly string[] = TRACK_STAGES;
const kgLabel = (n: number) => n.toLocaleString("id-ID", { maximumFractionDigits: 2 });

/** Kartu sama dengan Monitoring Pcs, angkanya roll (dan kg) bahan. */
const CARDS: { key: string; label: string; stages: TrackStage[] }[] = [
  { key: "wpv", label: "Wait PV", stages: ["Wait PV"] },
  { key: "bayar", label: "PV & Paid", stages: ["PV", "Paid"] },
  { key: "del", label: "Del Mat", stages: ["Del Mat"] },
  { key: "gr", label: "GR Mat", stages: ["GR Mat"] },
  { key: "cut", label: "Resting & Cut", stages: ["Resting", "Cutting"] },
  { key: "fg", label: "FG & Done FG", stages: ["FG", "Done FG"] },
  { key: "koli", label: "Packing", stages: ["Packing"] },
  { key: "kirim", label: "Delivery FG", stages: ["Delivery FG"] },
  { key: "dc", label: "GR DC", stages: ["GR DC"] },
];

export function MaterialTrackingPanel({ lines }: { lines: MaterialLine[] }) {
  const today = localDateString(new Date());
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [shownKeys, setShownKeys] = useState<Set<string> | null>(null);
  const [preset, setPreset] = useState<{ nonce: number; filters: Record<string, string[]>; card: string }>({ nonce: 0, filters: {}, card: "" });

  const rows = !dateFrom && !dateTo ? lines : lines.filter((r) => r.shipDates.some((d) => (!dateFrom || d >= dateFrom) && (!dateTo || d <= dateTo)));
  const shown = shownKeys ? rows.filter((r) => shownKeys.has(r.key)) : rows;

  const lenganLabel = (r: MaterialLine) => (r.lengan === "PENDEK" ? "Pendek" : "Panjang");
  const segOf = (r: MaterialLine) => segmenProdukOf(r.kategori, r.warna);
  const filterDefs: FilterDef<MaterialLine>[] = [
    { label: "Status", options: TRACK_STATUSES.filter((s) => rows.some((r) => r.stage === s)), test: (r, v) => r.stage === v },
    { label: "No MRP", options: uniq(rows.map((r) => r.mrpId)).reverse(), test: (r, v) => r.mrpId === v },
    { label: "Vendor", options: uniq(rows.map((r) => vendorLabel(r.vendorProduksi))), test: (r, v) => vendorLabel(r.vendorProduksi) === v },
    { label: "Warna", options: uniq(rows.map((r) => r.warna)), test: (r, v) => r.warna === v },
    { label: "Lengan", options: ["Pendek", "Panjang"], test: (r, v) => lenganLabel(r) === v },
    { label: "Kategori", options: uniq(rows.map((r) => r.kategori)), test: (r, v) => r.kategori === v },
    { label: "Segmen", options: SEGMEN_PRODUK.filter((s) => rows.some((r) => segOf(r) === s)), test: (r, v) => segOf(r) === v },
    { label: "Aduan", options: uniq(rows.map((r) => r.kode)), test: (r, v) => r.kode === v },
  ];

  const dash = <span className="text-text-muted">-</span>;
  const sumRolls = (get: (r: MaterialLine) => number) => aggSum<MaterialLine>(get, (n) => <span className="font-semibold">{formatPcs(n)}</span>);
  const sameText = (get: (r: MaterialLine) => string) => aggSame<MaterialLine>(get);
  const dateCell = (iso: string | undefined, late = false) =>
    iso ? <span className={cn("whitespace-nowrap", late && "font-semibold text-[#B91C1C]")}>{formatDate(iso)}</span> : dash;
  const columns: ColumnDef<MaterialLine>[] = [
    { key: "mrp", aggregate: sameText((r) => r.mrpId), label: "No MRP", default: true, render: (r) => <span className="font-mono">{r.mrpId}</span> },
    { key: "vendor", aggregate: sameText((r) => vendorLabel(r.vendorProduksi)), label: "Vendor", default: true, render: (r) => vendorLabel(r.vendorProduksi) },
    { key: "kategori", aggregate: sameText((r) => r.kategori), label: "Kategori", default: true, render: (r) => r.kategori || "-" },
    { key: "segmen", aggregate: sameText((r) => segOf(r)), label: "Segmen", default: true, render: (r) => segOf(r) },
    { key: "warna", aggregate: sameText((r) => r.warna), label: "Warna", default: true, render: (r) => r.warna },
    { key: "lengan", aggregate: sameText((r) => lenganLabel(r)), label: "Lengan", default: true, render: (r) => lenganLabel(r) },
    { key: "aduan", aggregate: sameText((r) => r.kode), label: "Aduan", default: true, render: (r) => r.kode || dash },
    {
      key: "codeRoll",
      label: "Code Roll",
      default: true,
      render: (r) => (r.codeRoll ? <span className="font-mono">{r.codeRoll}</span> : <span className="text-text-muted">{r.stage === "Wait PV" ? "belum ada invoice" : "-"}</span>),
    },
    { key: "note", aggregate: sameText((r) => r.note), label: "Keterangan", default: true, render: (r) => r.note || dash },
    {
      key: "kg",
      aggregate: aggSum<MaterialLine>((r) => r.kg ?? 0, (n) => <span className="font-semibold">{kgLabel(n)}</span>),
      label: "Berat (kg)",
      default: true,
      align: "right",
      info: { title: "Berat bahan", body: "Berat bersih saat Good Receive; kalau belum ditimbang, berat di invoice. Kosong untuk roll yang belum ada di invoice." },
      render: (r) => (r.kg == null ? dash : kgLabel(r.kg)),
    },
    { key: "rolls", aggregate: sumRolls((r) => r.rolls), label: "Jumlah Roll", default: true, align: "right", render: (r) => formatPcs(r.rolls) },
    ...TRACK_STATUSES.map(
      (st): ColumnDef<MaterialLine> => ({
        key: "st:" + st,
        aggregate: sumRolls((r) => (r.stage === st ? r.rolls : 0)),
        label: st,
        default: true,
        align: "right",
        render: (r) => (r.stage === st ? <span className="font-semibold">{formatPcs(r.rolls)}</span> : null),
      })
    ),
    {
      key: "status",
      aggregate: aggSame<MaterialLine>((r) => r.stage, (v) => <StageBadge stages={FLOW} current={v} tone={v === "Reject" ? "danger" : v === "GR DC" ? "done" : undefined} />),
      label: "Status",
      default: true,
      render: (r) => <StageBadge stages={FLOW} current={r.stage} tone={r.stage === "Reject" ? "danger" : r.stage === "GR DC" ? "done" : undefined} />,
    },
    { key: "estKirim", label: "ETD", default: true, render: (r) => dateCell(r.estKirim, r.stage !== "Delivery FG" && !!r.estKirim && r.estKirim <= today) },
    { key: "estTibaDc", label: "ETA", default: true, render: (r) => dateCell(r.estTibaDc, !!r.estTibaDc && r.estTibaDc < today) },
  ];

  async function exportExcel() {
    const parts: string[] = [];
    if (shown.length !== lines.length) parts.push(`${shown.length} dari ${lines.length} baris`);
    if (dateFrom || dateTo) parts.push(`tanggal kirim ${dateFrom ? formatDate(dateFrom) : "…"} s/d ${dateTo ? formatDate(dateTo) : "…"}`);
    try {
      await exportMaterialLinesExcel(
        shown.map((r) => ({ ...r, vendorName: vendorLabel(r.vendorProduksi), segmen: segOf(r) })),
        `Monitoring-Material-${today}.xlsx`,
        parts.length > 0 ? "Filter: " + parts.join(" · ") : undefined
      );
    } catch (e) {
      await alertDialog({ title: "Gagal membuat Excel", message: e instanceof Error ? e.message : "Terjadi kesalahan saat membuat file Excel.", tone: "danger" });
    }
  }

  const dateCls = "rounded-md border border-border-subtle bg-white px-2 py-[5px] font-sans text-[11.5px] text-[#31414F]";
  return (
    <>
      <div className="grid grid-cols-9 gap-2.5 max-xl:grid-cols-5 max-sm:grid-cols-2">
        {CARDS.map((c) => {
          const inCard = shown.filter((r) => c.stages.includes(r.stage));
          const active = preset.card === c.key;
          return (
            <button
              key={c.key}
              type="button"
              aria-pressed={active}
              data-ro-keep=""
              onClick={() =>
                setPreset((p) =>
                  p.card === c.key
                    ? { nonce: p.nonce + 1, filters: {} as Record<string, string[]>, card: "" }
                    : { nonce: p.nonce + 1, filters: { Status: c.stages.filter((s) => rows.some((r) => r.stage === s)) as string[] }, card: c.key }
                )
              }
              className={cn(
                "min-w-0 rounded-[10px] border bg-surface-card px-3.5 py-3 text-left hover:border-accent-blue",
                active ? "border-accent-blue ring-1 ring-accent-blue" : "border-border-subtle"
              )}
            >
              <div className="truncate font-sans text-[10.5px] font-semibold uppercase tracking-wider text-text-muted">{c.label}</div>
              <div className="mt-1.5 truncate font-mono text-[20px] font-bold leading-none text-text-primary">{formatPcs(sum(inCard.map((r) => r.rolls)))}</div>
              <div className="mt-1 truncate font-sans text-[10.5px] text-text-muted">roll · {kgLabel(sum(inCard.map((r) => r.kg ?? 0)))} kg</div>
            </button>
          );
        })}
      </div>

      <DataTable<MaterialLine>
        title="Monitoring material per roll"
        titleOwnRow
        headerActions={
          <>
            <span className="flex items-center gap-1.5 font-sans text-[11.5px] text-text-muted" title="Tampilkan baris yang punya pengiriman pada rentang tanggal ini">
              Tgl kirim
              <input type="date" value={dateFrom} max={dateTo || undefined} onChange={(e) => setDateFrom(e.target.value)} className={dateCls} aria-label="Tanggal kirim dari" />
              s/d
              <input type="date" value={dateTo} min={dateFrom || undefined} onChange={(e) => setDateTo(e.target.value)} className={dateCls} aria-label="Tanggal kirim sampai" />
            </span>
            <Button onClick={() => void exportExcel()} disabled={shown.length === 0} variant="muted" size="xs" title="Excel monitoring material (mengikuti baris yang tampil)">
              Export Excel
            </Button>
          </>
        }
        columns={columns}
        rows={rows}
        keyOf={(r) => r.key}
        firstColumnLabel="Item"
        firstColumnRender={(r) => <span className="whitespace-nowrap font-semibold">{r.itemName}</span>}
        filterDefs={filterDefs}
        filterPreset={preset}
        onFilteredRows={(list) => setShownKeys(new Set(list.map((r) => r.key)))}
        search={{ placeholder: "Cari item, MRP, vendor, aduan, code roll…", getText: (r) => `${r.itemName} ${r.mrpId} ${vendorLabel(r.vendorProduksi)} ${r.kode} ${r.codeRoll} ${r.stage} ${r.kategori} ${r.note}` }}
        emptyText="Belum ada baris untuk filter ini."
        nowrap
      />
    </>
  );
}
