"use client";

import { Fragment, useEffect, useRef, useState } from "react";
import { KategoriBanner } from "@/components/vendor-maklon/kategori-banner";
import { jenisTampilanOf, kelompokLabel, sortByJenis } from "@/lib/mrp/kategoriTampilan";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { GroupRejectSplitBox, GroupRemarkBox, knownSizesForMrp, ReworkHistoryCard, ReworkInlineForm } from "@/components/mrp/rework-parts";
import { NumberInput } from "@/components/mrp/number-input";
import { StatusPill } from "@/components/ui/status-pill";
import { PicText } from "@/components/mrp/actor-tag";
import { ProgressBar } from "@/components/ui/progress-bar";
import { Button } from "@/components/ui/button";
import { SizeQtyControl } from "@/components/mrp/size-qty-control";
import { SysadminActionsBar } from "@/components/sysadmin/correction-dialog";
import { fgConfirmCorrections, rollReopenCorrections } from "@/components/sysadmin/vendor-corrections";
import { useSysadminMode } from "@/lib/shell/use-sysadmin-mode";
import { useMrpStore } from "@/lib/mrp/store";
import { compareSize, sortSizes } from "@/lib/mrp/sizeOrder";
import { useVendorProduction } from "@/lib/mrp/useVendorProduction";
import { usePendingActions } from "@/lib/mrp/usePendingActions";
import {
  restingCandidateRolls,
  cumulativeSizeQtyForGroup,
  cutWarnaLenganGroups,
  expectedRejectGrossForGroup,
  fgSizesByOrigin,
  fgMurniAndReworkForGroup,
  groupCloseSummary,
  groupCloseWarningLines,
  formatDate,
  formatDateTimeShort,
  localDateString,
  EXTRA_FG_NOTE_PREFIX,
  productionGroupMetaFor,
  rejectGrossForGroup,
  rejectShippedBySize,
  reworkBySizeForGroup,
  reworkedAwayBySize,
  reworkDestinationsBySize,
  reworkQtyForGroup,
  targetDoneProduksiForGroup,
  cuttingSizesForGroup,
  warnaLenganGroupsWithFg,
  sizeShiftLabel,
  rollShippedBySize,
  compareNoKoli,
  fgAutoConfirmCandidates,
} from "@/lib/mrp/derive";
import { countFgShortfallGroupsForMrp, countRejectActionableGroupsForMrp, pendingMarker } from "@/lib/shell/badges";
import type { DeliveryKoli, Lengan, ProductionBatch, ProductionResult } from "@/lib/mrp/types";

// FG: Warna/lengan | Progres (target+terinput+bar digabung jadi satu kolom, bukan 3 kolom
// sempit terpisah — jauh lebih mudah dipindai sekilas) | Target done produksi | Aksi.
// Tombol "Selesai Produksi" DI SINI (tab Finish Good) = TAHAP 1 dari 2 -- hitung reject &
// kunci input FG, tapi BELUM mengunci Rework/Waste (itu tahap 2, tab Final Produksi, lihat
// production-final-tab.tsx). Dua tahap terpisah supaya reject yang baru dihitung masih sempat
// dirework sebelum benar-benar final.
/** Kotak "Klasifikasi reject" (material vs produksi/proses) di tab Reject vendor DISEMBUNYIKAN sementara (owner 2026-11-21). Ubah ke true untuk mengaktifkan lagi; data, aksi server, dan tampilan internal tidak berubah. */
const SHOW_REJECT_CLASSIFICATION = false;
const FG_COLUMNS = "minmax(170px,1.2fr) minmax(300px,2.2fr) minmax(130px,0.9fr) minmax(170px,1fr)";
// REJECT: tiap angka (target/awal/sisa) tetap bermakna terpisah, jadi tetap kolom angka
// masing-masing. Kolom "Sisa/Waste" DIHAPUS (item 19 -- "Buang ke Sisa" dihapus dari flow).
const REJECT_COLUMNS = "minmax(170px,1.3fr) minmax(130px,0.9fr) minmax(110px,0.7fr) minmax(110px,0.7fr) minmax(130px,0.9fr)";

/** Riwayat tiap submission Finish Good untuk 1 grup warna/lengan — diminta supaya progres
 *  pengerjaan bisa dilihat per-hari/jam (co: "Senin 60, Selasa 60"), bukan cuma total kumulatif.
 *  `recordedAt` (tanggal + jam) SELALU dari jam sistem saat submit (lihat nowIso() di
 *  lib/mrp/store.ts) — tidak ada field tanggal/jam yang bisa diisi manual di form manapun, jadi
 *  tidak mungkin backdate. Diurutkan kronologis (lama → baru) supaya kebaca sebagai timeline. */
function FgProgressHistory({ poId, results }: { poId: string; results: ProductionResult[] }) {
  // Di-scope per PO Produksi -- 1 PO bisa punya beberapa warna, jadi riwayat dikelompokkan per warna/lengan
  // (revisi 2026-09-22, owner): urut warna A-Z, di dalam warna Pendek dulu baru Panjang, tiap grup punya
  // judul + total qty, dan di dalam grup entri tetap kronologis. Tanggal & jam ada di paling kanan.
  // Revisi 2026-09-22: grup tertutup secara default (list warna saja); klik baris warna untuk membuka riwayatnya.
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set());
  const entries = results.filter((r) => r.poId === poId && r.kind === "FG").sort((a, b) => (a.recordedAt < b.recordedAt ? -1 : 1));
  if (entries.length === 0) return null;
  const groups = new Map<string, { warna: string; lengan: string; items: ProductionResult[] }>();
  for (const r of entries) {
    const key = r.warna + "|" + r.lengan;
    if (!groups.has(key)) groups.set(key, { warna: r.warna, lengan: r.lengan, items: [] });
    groups.get(key)!.items.push(r);
  }
  const orderedGroups = Array.from(groups.values()).sort(
    (x, y) => x.warna.localeCompare(y.warna) || (x.lengan === y.lengan ? 0 : x.lengan === "PENDEK" ? -1 : 1)
  );
  return (
    <div className="flex flex-col gap-1.5">
      {orderedGroups.map((g) => {
        const groupKeyStr = g.warna + "|" + g.lengan;
        const isOpen = openGroups.has(groupKeyStr);
        const groupTotal = g.items.reduce((sum, r) => sum + Object.values(r.sizeQty).reduce((a, b) => a + b, 0), 0);
        return (
          <div key={g.warna + "|" + g.lengan} className="overflow-hidden rounded-md border border-[#E4E9EE] bg-white">
            <button
              type="button"
              onClick={() =>
                setOpenGroups((prev) => {
                  const next = new Set(prev);
                  if (next.has(groupKeyStr)) next.delete(groupKeyStr);
                  else next.add(groupKeyStr);
                  return next;
                })
              }
              className={"flex w-full items-center justify-between gap-2 bg-[#F2F5F8] px-3 py-2 text-left font-sans text-[11.5px] hover:bg-[#EAEFF4] " + (isOpen ? "border-b border-[#E4E9EE]" : "")}
            >
              <span className="font-semibold text-text-primary">
                <span className="mr-1.5 text-text-muted">{isOpen ? "▾" : "▸"}</span>
                {g.warna} · {g.lengan}
              </span>
              <span className="font-mono font-semibold text-[#31414F]">
                {groupTotal > 0 ? "+" : ""}
                {groupTotal} pcs
                <span className="ml-1.5 font-sans text-[10px] font-normal text-text-muted">({g.items.length} catatan)</span>
              </span>
            </button>
            {isOpen && g.items.map((r) => {
              const qty = Object.values(r.sizeQty).reduce((a, b) => a + b, 0);
              // Rincian size mana saja yang ke-input di submission ini -- 1 klik "Simpan hasil produksi" bisa sekaligus
              // isi beberapa size, jadi total qty saja tidak cukup untuk tahu size apa yang benar-benar dikerjakan.
              const sizeBreakdown = Object.entries(r.sizeQty)
                .filter(([, q]) => q !== 0)
                .map(([size, q]) => `${size} ${q > 0 ? "+" : ""}${q}`)
                .join(", ");
              return (
                // HP: baris 1 = catatan (roll) + tanggal, baris 2 = qty + rincian size.
                <div key={r.id} className="flex items-center gap-3 border-b border-[#F1F4F7] px-3 py-1.5 font-sans text-[11.5px] text-[#31414F] last:border-b-0 max-md:flex-wrap max-md:gap-x-3 max-md:gap-y-1 max-md:py-2.5">
                  <span className="min-w-0 flex-1 text-[11px] text-text-muted max-md:order-1 max-md:text-[12.5px] max-md:font-medium max-md:text-text-primary">{r.note ?? "—"}</span>
                  <span className="flex flex-none flex-col items-end max-md:order-3 max-md:w-full max-md:flex-row max-md:items-baseline max-md:justify-between">
                    <span className={"font-mono font-semibold " + (qty < 0 ? "text-danger-fg" : "text-success-fg")}>
                      {qty > 0 ? "+" : ""}
                      {qty} pcs
                    </span>
                    <span className="font-mono text-[10px] text-text-muted max-md:text-[11px]">{sizeBreakdown}</span>
                  </span>
                  <span className="w-[150px] flex-none whitespace-nowrap text-right font-mono text-[11px] text-text-muted max-md:order-2 max-md:w-auto">{formatDateTimeShort(r.recordedAt)}</span>
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

const HARI_SINGKAT = ["Min", "Sen", "Sel", "Rab", "Kam", "Jum", "Sab"];

/** Output Finish Good PER HARI untuk satu PO Produksi (owner 2026-11-21, vendor): jumlah semua catatan FG (progres roll, rework, sisa kain;
 *  koreksi turun = negatif) per tanggal. Tanggal = tanggal catatan tersimpan (jam sistem, tidak bisa diubah), BUKAN tanggal barang selesai
 *  dijahit: kalau vendor menyimpan FG dua hari sekaligus, angkanya masuk ke hari penyimpanan. Hari tanpa catatan tidak ditampilkan dan tidak
 *  dihitung dalam rata-rata. Baris hari bisa dibuka untuk rincian per warna·lengan dan size. */
function FgDailyOutput({ poId, results }: { poId: string; results: ProductionResult[] }) {
  const [openDay, setOpenDay] = useState<string | null>(null);
  const entries = results.filter((r) => r.poId === poId && r.kind === "FG");
  if (entries.length === 0) return null;
  type Line = { warna: string; lengan: string; qty: number; sizes: Record<string, number>; rework: number; sisa: number };
  const byDay = new Map<string, { qty: number; count: number; lines: Map<string, Line> }>();
  for (const r of entries) {
    const d = new Date(r.recordedAt);
    if (Number.isNaN(d.getTime())) continue;
    const dayKey = localDateString(d);
    const day = byDay.get(dayKey) ?? { qty: 0, count: 0, lines: new Map<string, Line>() };
    byDay.set(dayKey, day);
    const qty = Object.values(r.sizeQty).reduce((a, b) => a + b, 0);
    day.qty += qty;
    day.count += 1;
    const lk = r.warna + "|" + r.lengan;
    const line = day.lines.get(lk) ?? { warna: r.warna, lengan: r.lengan, qty: 0, sizes: {}, rework: 0, sisa: 0 };
    day.lines.set(lk, line);
    line.qty += qty;
    for (const [size, q] of Object.entries(r.sizeQty)) line.sizes[size] = (line.sizes[size] ?? 0) + q;
    if (r.note?.startsWith("Rework dari")) line.rework += qty;
    else if (r.note?.startsWith(EXTRA_FG_NOTE_PREFIX)) line.sisa += qty;
  }
  const days = Array.from(byDay.entries()).sort((a, b) => (a[0] < b[0] ? 1 : -1)); // terbaru di atas
  const total = days.reduce((sum, [, d]) => sum + d.qty, 0);
  const activeDays = days.filter(([, d]) => d.qty > 0);
  const avg = activeDays.length > 0 ? Math.round(activeDays.reduce((sum, [, d]) => sum + d.qty, 0) / activeDays.length) : 0;
  const best = activeDays.reduce<[string, number] | null>((b, [k, d]) => (b === null || d.qty > b[1] ? [k, d.qty] : b), null);
  const maxAbs = Math.max(1, ...days.map(([, d]) => Math.abs(d.qty)));
  const dayLabel = (key: string) => {
    const dt = new Date(key + "T00:00:00");
    return `${HARI_SINGKAT[dt.getDay()]}, ${formatDate(key)}`;
  };
  return (
    <div className="flex flex-col gap-2">
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        {[
          ["Total FG PO ini", `${total.toLocaleString("id-ID")} pcs`],
          ["Hari ada output", `${activeDays.length} hari`],
          ["Rata-rata / hari", `${avg.toLocaleString("id-ID")} pcs`],
          ["Hari terbaik", best ? `${best[1].toLocaleString("id-ID")} pcs · ${formatDate(best[0])}` : "—"],
        ].map(([k, v]) => (
          <div key={k} className="rounded-md border border-[#E4E9EE] bg-white px-3 py-2">
            <div className="font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">{k}</div>
            <div className="mt-0.5 font-mono text-[12.5px] font-semibold text-text-primary">{v}</div>
          </div>
        ))}
      </div>
      <div className="overflow-hidden rounded-md border border-[#E4E9EE] bg-white">
        {days.map(([key, d]) => {
          const isOpen = openDay === key;
          const pct = Math.max(2, Math.round((Math.abs(d.qty) / maxAbs) * 100));
          return (
            <div key={key} className="border-b border-[#F1F4F7] last:border-b-0">
              <button
                type="button"
                onClick={() => setOpenDay(isOpen ? null : key)}
                className="flex w-full items-center gap-3 px-3 py-2 text-left font-sans text-[11.5px] hover:bg-[#F7F9FB] max-md:flex-wrap max-md:gap-y-1"
              >
                <span className="w-[120px] flex-none whitespace-nowrap font-mono text-[11px] text-[#31414F]">
                  <span className="mr-1.5 text-text-muted">{isOpen ? "▾" : "▸"}</span>
                  {dayLabel(key)}
                </span>
                <span className="h-3 min-w-[60px] flex-1 overflow-hidden rounded-sm bg-[#EEF2F6] max-md:order-3 max-md:basis-full">
                  <span className={"block h-full rounded-sm " + (d.qty < 0 ? "bg-danger-fg" : "bg-success-fg")} style={{ width: pct + "%" }} />
                </span>
                <span className={"w-[110px] flex-none text-right font-mono font-semibold " + (d.qty < 0 ? "text-danger-fg" : "text-success-fg")}>
                  {d.qty > 0 ? "+" : ""}
                  {d.qty.toLocaleString("id-ID")} pcs
                </span>
                <span className="w-[70px] flex-none text-right font-sans text-[10px] text-text-muted">{d.count} catatan</span>
              </button>
              {isOpen && (
                <div className="flex flex-col gap-1 border-t border-[#F1F4F7] bg-[#FAFBFC] px-3 py-2">
                  {Array.from(d.lines.values())
                    .sort((x, y) => x.warna.localeCompare(y.warna) || (x.lengan === y.lengan ? 0 : x.lengan === "PENDEK" ? -1 : 1))
                    .map((l) => (
                      <div key={l.warna + "|" + l.lengan} className="flex items-baseline justify-between gap-3 font-sans text-[11.5px] text-[#31414F] max-md:flex-wrap">
                        <span className="min-w-0 flex-1">
                          <span className="font-medium">
                            {l.warna} · {l.lengan}
                          </span>
                          {l.rework !== 0 && (
                            <span className="ml-1.5 rounded bg-[#EEF2F6] px-1.5 py-0.5 text-[10px] text-text-muted">
                              rework {l.rework > 0 ? "+" : ""}
                              {l.rework}
                            </span>
                          )}
                          {l.sisa !== 0 && (
                            <span className="ml-1.5 rounded bg-[#EEF2F6] px-1.5 py-0.5 text-[10px] text-text-muted">
                              sisa kain {l.sisa > 0 ? "+" : ""}
                              {l.sisa}
                            </span>
                          )}
                          <span className="ml-2 font-mono text-[10px] text-text-muted">
                            {Object.entries(l.sizes)
                              .filter(([, q]) => q !== 0)
                              .map(([size, q]) => `${size} ${q > 0 ? "+" : ""}${q}`)
                              .join(", ")}
                          </span>
                        </span>
                        <span className={"flex-none font-mono font-semibold " + (l.qty < 0 ? "text-danger-fg" : "text-success-fg")}>
                          {l.qty > 0 ? "+" : ""}
                          {l.qty} pcs
                        </span>
                      </div>
                    ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div className="font-sans text-[10.5px] leading-snug text-text-muted">
        Tanggal = saat catatan FG tersimpan di sistem. Koreksi turun (Edit FG) tercatat negatif di hari koreksi. Hari tanpa catatan tidak ditampilkan dan tidak masuk rata-rata.
      </div>
    </div>
  );
}

/** Pilihan tampilan riwayat FG satu PO: per warna (catatan satu per satu) atau per hari (output harian). */
function FgHistoryTabs({ poId, results }: { poId: string; results: ProductionResult[] }) {
  const [view, setView] = useState<"WARNA" | "HARI">("WARNA");
  const tab = (v: "WARNA" | "HARI", label: string) => (
    <button
      type="button"
      onClick={() => setView(v)}
      className={"rounded-full border px-3 py-1 font-sans text-[11px] font-semibold " + (view === v ? "border-action-primary bg-action-primary text-white" : "border-[#CBD5DF] bg-white text-action-primary")}
    >
      {label}
    </button>
  );
  return (
    <div className="flex flex-col gap-2">
      <div className="flex gap-1.5">
        {tab("WARNA", "Per warna")}
        {tab("HARI", "Per hari")}
      </div>
      {view === "WARNA" ? <FgProgressHistory poId={poId} results={results} /> : <FgDailyOutput poId={poId} results={results} />}
    </div>
  );
}

/** Popup "Detail pengiriman" untuk satu warna·lengan di tab Finish Good (owner 2026-10-28): per size, berapa Finish Good yang sudah
 *  masuk koli (belum dikirim) dan yang sudah terkirim; klik satu size untuk melihat rincian per koli (nomor koli, qty, status,
 *  ekspedisi dan resi). Reject tidak dihitung; qty size yang sama dalam satu koli (dari beberapa roll/usia) dijumlah. */
function FgShippingDetailButton({
  mrpId,
  vendorId,
  warna,
  lengan,
  sizes,
  recorded,
  kolis,
}: {
  mrpId: string;
  vendorId: string;
  warna: string;
  lengan: Lengan;
  sizes: string[];
  recorded: Record<string, number>;
  kolis: DeliveryKoli[];
}) {
  const [open, setOpen] = useState(false);
  const [openSize, setOpenSize] = useState<string | null>(null);

  const perKoli: Record<string, { koli: DeliveryKoli; qty: number }[]> = {};
  for (const k of [...kolis].sort((a, b) => compareNoKoli(a.noKoli, b.noKoli))) {
    if (k.mrpId !== mrpId || k.vendorProduksi !== vendorId) continue;
    for (const it of k.items) {
      if ((it.kind ?? "FG") === "REJECT" || it.warna !== warna || it.lengan !== lengan) continue;
      const list = (perKoli[it.size] ??= []);
      const existing = list.find((x) => x.koli.id === k.id);
      if (existing) existing.qty += it.qty;
      else list.push({ koli: k, qty: it.qty });
    }
  }
  const rows = sizes.map((size) => {
    const list = perKoli[size] ?? [];
    return {
      size,
      fg: recorded[size] ?? 0,
      list,
      inKoli: list.filter((x) => !x.koli.deliveredAt).reduce((a, x) => a + x.qty, 0),
      sent: list.filter((x) => !!x.koli.deliveredAt).reduce((a, x) => a + x.qty, 0),
    };
  });
  const total = rows.reduce((a, r) => ({ fg: a.fg + r.fg, inKoli: a.inKoli + r.inKoli, sent: a.sent + r.sent }), { fg: 0, inKoli: 0, sent: 0 });

  const MAIN_COLS = "grid-cols-[1fr_1fr_1.4fr_1fr]";
  const KOLI_COLS = "grid-cols-[1fr_0.8fr_1.5fr_2fr]";

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="rounded-md border border-[#CBD5DF] bg-white px-2.5 py-1 font-sans text-[11px] font-semibold text-action-primary"
      >
        Cek Koli
      </button>
      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B131B]/45 p-4">
          <div className="flex max-h-[88vh] w-full max-w-[920px] flex-col rounded-lg bg-white shadow-[0_8px_24px_rgba(11,19,27,.2)]">
            <div className="border-b border-border-subtle px-6 py-4">
              <div className="font-sans text-[14px] font-semibold text-text-primary">Detail pengiriman — {warna} · {lengan}</div>
              <div className="mt-0.5 font-sans text-[11px] text-text-muted">Klik satu size untuk melihat isi per koli.</div>
            </div>
            <div className="flex-1 overflow-y-auto px-6 py-4">
              <div className="overflow-hidden rounded-md border border-[#CFE0EF]">
                <div className={"grid " + MAIN_COLS + " gap-x-6 border-b-2 border-accent-blue bg-info-bg px-4 py-[9px] text-center font-sans text-[10.5px] font-medium uppercase tracking-wider text-info-fg"}>
                  <span>Size</span>
                  <span>Finish Good</span>
                  <span>Di koli (belum dikirim)</span>
                  <span>Terkirim</span>
                </div>
                {rows.map((r) => {
                  const isOpen = openSize === r.size;
                  return (
                    <div key={r.size} className="border-b border-[#F1F4F7] last:border-b-0">
                      <button
                        onClick={() => setOpenSize(isOpen ? null : r.size)}
                        disabled={r.list.length === 0}
                        className={"grid w-full items-center gap-x-6 px-4 py-2.5 text-center font-sans text-xs text-[#31414F] enabled:hover:bg-[#F3F8FE] " + MAIN_COLS + " " + (isOpen ? "bg-[#F3F8FE]" : "")}
                      >
                        <span className="font-mono font-medium">
                          <span className="mr-1.5 inline-block w-3 text-text-muted">{r.list.length === 0 ? "" : isOpen ? "▾" : "▸"}</span>
                          {r.size}
                        </span>
                        <span className="font-mono font-semibold">{r.fg}</span>
                        <span className={"font-mono " + (r.inKoli > 0 ? "font-semibold text-info-fg" : "text-text-muted")}>{r.inKoli > 0 ? r.inKoli : "—"}</span>
                        <span className={"font-mono " + (r.sent > 0 ? "font-semibold text-success-fg" : "text-text-muted")}>{r.sent > 0 ? r.sent : "—"}</span>
                      </button>
                      {isOpen && (
                        <div className="border-t border-[#E4E8EE] bg-[#F7F9FB] px-4 py-3">
                          <div className="overflow-hidden rounded-md border border-[#E4E8EE] bg-white">
                            <div className={"grid " + KOLI_COLS + " gap-x-6 bg-[#F1F4F7] px-4 py-1.5 text-center font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted"}>
                              <span>No. koli</span>
                              <span>Qty</span>
                              <span>Status</span>
                              <span>Ekspedisi / resi</span>
                            </div>
                            {r.list.map(({ koli, qty }) => (
                              <div key={koli.id} className={"grid " + KOLI_COLS + " items-center gap-x-6 border-t border-[#EEF1F5] px-4 py-2 text-center font-sans text-[11.5px] text-[#31414F]"}>
                                <span className="font-mono font-medium">{koli.noKoli}</span>
                                <span className="font-mono font-semibold">{qty}</span>
                                <span className={koli.deliveredAt ? "text-success-fg" : "text-info-fg"}>
                                  {koli.deliveredAt ? `Terkirim ${formatDate(koli.deliveredAt.slice(0, 10))}` : "Belum dikirim"}
                                </span>
                                <span className="text-text-muted">{koli.deliveredAt ? [koli.ekspedisi, koli.noResi].filter(Boolean).join(" · ") || "—" : "—"}</span>
                              </div>
                            ))}
                          </div>
                          <div className="mt-2 text-center font-sans text-[11px] text-text-muted">
                            Size {r.size}: <span className="font-mono font-semibold text-[#31414F]">{r.inKoli + r.sent}</span> pcs di {r.list.length} koli
                            {r.sent > 0 ? ` · ${r.sent} pcs terkirim` : ""}
                            {r.inKoli > 0 ? ` · ${r.inKoli} pcs belum dikirim` : ""}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
                <div className={"grid " + MAIN_COLS + " gap-x-6 border-t-2 border-accent-blue bg-info-bg px-4 py-2.5 text-center font-sans text-xs font-semibold text-info-fg"}>
                  <span className="uppercase tracking-wider">Total semua size</span>
                  <span className="font-mono">{total.fg}</span>
                  <span className="font-mono">{total.inKoli}</span>
                  <span className="font-mono">{total.sent}</span>
                </div>
              </div>
            </div>
            <div className="flex justify-end border-t border-border-subtle px-6 py-3.5">
              <button onClick={() => setOpen(false)} className="rounded-md border border-[#CBD5DF] bg-white px-3.5 py-[7px] font-sans text-xs font-semibold text-action-primary">
                Tutup
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

export function ProductionResultPanel({ vendorId, kind, title, canRework = false }: { vendorId: string; kind: "FG" | "REJECT"; title: string; canRework?: boolean }) {
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  // Hanya data vendor ini: satu warna·lengan bisa dikerjakan beberapa vendor (lihat useVendorProduction).
  const { productionBatches, productionResults, productionGroupMeta } = useVendorProduction(vendorId);
  const deliveryKolis = useMrpStore((s) => s.deliveryKolis);
  const rawInvoices = useMrpStore((s) => s.invoices);
  const rejectRemarks = useMrpStore((s) => s.rejectRemarks);
  const setRejectRemark = useMrpStore((s) => s.setRejectRemark);
  const confirmFgDone = useMrpStore((s) => s.confirmFgDone);
  // Revisi 2026-09-07 (HPP per roll) -- "Tutup Roll" per ProductionBatch (roll), lihat
  // closeProductionBatchAction. Menggantikan input size bebas per grup untuk kind="FG".
  const closeProductionBatch = useMrpStore((s) => s.closeProductionBatch);
  const reopenProductionBatch = useMrpStore((s) => s.reopenProductionBatch);
  const sysadmin = useSysadminMode();
  const editRollFg = useMrpStore((s) => s.editRollFg);
  // Modal "Edit FG" per roll (koreksi Finish Good aktual, naik/turun).
  const [editFgBatchId, setEditFgBatchId] = useState<string | null>(null);
  const [editFgDraft, setEditFgDraft] = useState<Record<string, number>>({});
  // Revisi 2026-09-08 -- "Simpan progres" (belum menutup roll), lihat saveFgProgressAction.
  const saveFgProgress = useMrpStore((s) => s.saveFgProgress);

  const [selectedMrpId, setSelectedMrpId] = useState("");
  // Sub-tab di tab Finish Good (2026-10-30, owner): Finish Good murni vs Finish Good hasil rework dipisah.
  const [fgView, setFgView] = useState<"MURNI" | "REWORK">("MURNI");
  const [expandedGroupKey, setExpandedGroupKey] = useState("");
  // Tab gabungan Reject & Rework (2026-10-07): size yang form reworknya sedang terbuka (kosong = tidak ada).
  const [reworkOpen, setReworkOpen] = useState<{ groupKey: string; size: string } | null>(null);
  // HP (owner 2026-10-31): filter daftar Progres per roll, bawaan = roll yang belum ditutup. Hanya menyembunyikan baris lewat
  // kelas CSS khusus HP (.vp-hide-m) -- tablet/desktop tetap menampilkan semua roll.
  const [rollFilter, setRollFilter] = useState<"OPEN" | "CLOSED" | "ALL">("OPEN");
  // Item 15 (feedback batch 2026-09-10): input total per size di level grup -- MURNI client-side
  // (draft angka yang mau diisi), disimpan ke roll otomatis (roll pertama dulu, penuh -> ditutup)
  // begitu "Simpan" diklik. Sejak input per-roll dihapus, ini satu-satunya draft input FG yang
  // tersisa di komponen ini -- roll TETAP sumber kebenaran untuk HPP, cuma tidak lagi punya UI
  // draft tersendiri (lihat saveSizeTotals di bawah).
  const [sizeTotalDraft, setSizeTotalDraft] = useState<Record<string, number>>({});
  // Finish Good hasil tambahan dari sisa kain (migration 0084) yang sedang diisi, kunci "roll|lengan|usia|size". Disimpan bareng tombol Simpan "Input qty per size".
  const [extraFgDraft, setExtraFgDraft] = useState<Record<string, number>>({});
  const saveBatchExtraFg = useMrpStore((s) => s.saveBatchExtraFg);
  const extraKey = (b: { id: string }, x: { lengan: string; usia: string; size: string }) => b.id + "|" + x.lengan + "|" + x.usia + "|" + x.size;
  const [expandedPoId, setExpandedPoId] = useState("");
  // Item 2026-09-12 (user-requested): tabel "Roll" (daftar roll + tombol Tutup Roll) di bawah
  // form "Isi qty per size" default TERSEMBUNYI -- dulu selalu tampil, bikin panel FG kepanjangan
  // & (user-reported) sempat disalahartikan sebagai satu-satunya cara "menyelesaikan" produksi.
  // Cuma 1 grup yang bisa expanded sekaligus (lihat expandedGroupKey), jadi 1 boolean komponen-level
  // sudah cukup -- direset ke false tiap toggleGroup pindah grup (lihat toggleGroup di bawah).
  // Bug fix (2026-09-06): confirmFgDone/undoFgConfirm dulu dipanggil fire-and-forget (tanpa
  // .catch) -- kalau server menolak (mis. baseline hasil cutting dikira kosong, lihat fix di
  // lib/mrp/actions.ts fetchProductionScopeForMrp), promise-nya cuma jadi unhandled rejection di
  // console browser, TIDAK PERNAH terlihat user -- tombol "Selesai Produksi" tampak seperti tidak
  // melakukan apa-apa sama sekali. Sekarang errornya ditangkap & ditampilkan di banner.
  const [actionError, setActionError] = useState<string | null>(null);
  // Item revisi 2026-09-07 (owner: "Tutup Roll" & aksi lain terasa lambat -- tidak ada tanda
  // loading sama sekali sebelum ini): runAction dulu MURNI penangkap error, sekarang pakai
  // usePendingActions supaya tombol yang memicunya bisa di-disable + tampil "…" selama request
  // masih berjalan (per-key, bukan 1 flag global -- banyak roll/grup independen di daftar yang
  // sama tidak saling mengunci). `key` = identitas unik aksi itu (mis. batch id / groupKey).
  const { isPending, run: runKeyed } = usePendingActions();
  function runAction(key: string, promise: Promise<unknown>) {
    setActionError(null);
    runKeyed(key, promise, setActionError);
  }

  // Selesai Produksi otomatis (owner 2026-12-11): warna·lengan yang Finish Good-nya sudah 100% hasil cutting, semua roll tertutup, dan
  // tidak ada roll yang masih menunggu diproses, diselesaikan sendiri tanpa klik vendor (lihat fgAutoConfirmCandidates). Berlaku untuk
  // semua MRP vendor ini (bukan hanya MRP yang sedang dipilih), jadi warna lama yang sudah 100% ikut terselesaikan saat halaman dibuka.
  // Hanya di sesi vendor (bukan Mode Sysadmin) dan hanya dari tab Finish Good. Tiap grup dicoba sekali per halaman; kalau server menolak
  // (mis. hasil cutting belum lengkap), tombol "Selesai Produksi" manual tetap ada.
  const autoConfirmTried = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (kind !== "FG" || sysadmin || !vendorId) return;
    const todo = fgAutoConfirmCandidates(vendorId, rawInvoices, productionBatches, productionGroupMeta).filter((c) => !autoConfirmTried.current.has(c.groupKey));
    if (todo.length === 0) return;
    for (const c of todo) autoConfirmTried.current.add(c.groupKey);
    void (async () => {
      for (const c of todo) {
        try {
          await confirmFgDone(c.groupKey, c.mrpId, vendorId, c.warna, c.lengan);
        } catch (e) {
          console.warn("Selesai Produksi otomatis gagal untuk", c.groupKey, e);
        }
      }
    })();
  }, [kind, sysadmin, vendorId, rawInvoices, productionBatches, productionGroupMeta, confirmFgDone]);

  const mrpIds = Array.from(new Set(productionBatches.filter((b) => b.vendorProduksi === vendorId && b.cuttingAt && b.cuttingApproval?.status !== "PENDING").map((b) => b.mrpId)));
  // warnaLenganGroupsWithFg (bukan cutWarnaLenganGroups) -- ikutkan grup TUJUAN rework lintas
  // lengan yang tidak pernah dicutting sendiri (lihat catatan di lib/mrp/derive.ts), supaya FG
  // hasil rework itu punya baris sendiri yang bisa di-"Selesai Produksi"-kan juga.
  const allGroups = selectedMrpId ? warnaLenganGroupsWithFg(selectedMrpId, vendorId, productionBatches, productionResults) : [];
  // Revisi 2026-09-20 (owner): tab Reject hanya menampilkan warna/lengan yang ADA rejectnya (reject kotor > 0, termasuk yang
  // sudah dirework); warna tanpa reject tidak perlu tampil. Tab Finish Good tetap menampilkan semua.
  const cutKeys = new Set(cutWarnaLenganGroups(selectedMrpId, vendorId, productionBatches).map((g) => g.warna + "|" + g.lengan));
  const fgOrigin = (g: { warna: string; lengan: string }) => fgMurniAndReworkForGroup(selectedMrpId + "|" + g.warna + "|" + g.lengan, productionResults);
  // Sub-tab "Finish Good": grup yang dicutting (atau punya FG murni). Sub-tab "Finish Good (Rework)": grup yang punya FG hasil rework.
  const fgMurniGroups = kind === "FG" ? allGroups.filter((g) => cutKeys.has(g.warna + "|" + g.lengan) || fgOrigin(g).murni > 0) : [];
  const fgReworkGroups = kind === "FG" ? allGroups.filter((g) => fgOrigin(g).rework > 0) : [];
  const groupsRaw =
    kind === "REJECT"
      ? allGroups.filter((g) => Object.values(rejectGrossForGroup(selectedMrpId + "|" + g.warna + "|" + g.lengan, productionResults)).some((q) => q > 0))
      : fgView === "REWORK"
        ? fgReworkGroups
        : fgMurniGroups;
  // Pengelompokan tampilan per jenis produk (REGULER / RIB / TUNIK / KIDS), owner 2026-12-09; urutan di dalam satu jenis tidak berubah.
  const groups = sortByJenis(groupsRaw, (g) => jenisTampilanOf(selectedMrpId, g.warna, g.lengan, mrpDetails));
  const gridColumns = kind === "FG" ? FG_COLUMNS : REJECT_COLUMNS;
  // Revisi 2026-09-19 (owner: "Selesai Produksi di paling kanan, level judul tabel"): tombol pindah
  // ke header tabel Finish Good -- menutup SEMUA grup warna/lengan MRP ini yang belum "FG Selesai"
  // sekaligus (action per grup-nya sama persis: confirmFgDone). Kalau ada >1 grup, per-baris masih
  // ada tombol "Selesai" kecil supaya 1 warna bisa diselesaikan lebih dulu.
  // Revisi 2026-09-20 (owner, alur "Selesai per gelombang"): "Selesai" menyelesaikan roll yang SUDAH punya Finish Good
  // (ditutup -> langsung bisa dikirim, rejectnya bisa dirework) TANPA mengunci warna -- roll baru tetap bisa diisi. Sebuah
  // warna/lengan "perlu diselesaikan" kalau: ada roll terbuka yang sudah ada FG-nya; ATAU belum pernah Selesai tapi sudah
  // punya roll tertutup / FG hasil rework; ATAU reject-nya belum sinkron dengan roll yang sudah ditutup.
  function groupNeedsFinish(g: { warna: string; lengan: string }): boolean {
    const gk = selectedMrpId + "|" + g.warna + "|" + g.lengan;
    const meta = productionGroupMetaFor(gk, productionGroupMeta);
    if (meta?.doneAt) return false;
    const gb = productionBatches.filter((b) => b.mrpId === selectedMrpId && b.warna === g.warna && b.lengan === g.lengan && b.cuttingAt && b.cuttingApproval?.status !== "PENDING");
    const openWithFg = gb.some((b) => !b.closedAt && Object.values(b.fgSizeQty ?? {}).some((q) => q > 0));
    if (openWithFg) return true;
    if (!meta?.fgConfirmedAt) {
      if (gb.some((b) => b.closedAt)) return true;
      if (gb.length === 0) return Object.values(cumulativeSizeQtyForGroup(gk, "FG", productionResults)).some((q) => q > 0);
      return false;
    }
    const expected = expectedRejectGrossForGroup(selectedMrpId, g.warna, g.lengan as Lengan, productionBatches, productionResults);
    const actual = rejectGrossForGroup(gk, productionResults);
    return Array.from(new Set([...Object.keys(expected), ...Object.keys(actual)])).some((sz) => (expected[sz] ?? 0) !== (actual[sz] ?? 0));
  }
  // Revisi 2026-09-19 (bug: "klik Simpan langsung tutup roll, tidak bisa input lagi"): "Selesai
  // Produksi" menutup SEMUA roll yang masih terbuka & selisih target-vs-FG langsung jadi reject --
  // tombolnya sebelumnya bisa terklik tanpa konfirmasi (dekat tombol Simpan). Sekarang selalu tanya dulu.
  // Revisi 2026-09-19 (owner): dialog juga merinci bahan yang belum diterima / belum diproduksi &
  // Finish Good yang masih di bawah qty rencana MRP, per warna/lengan yang akan ditutup.
  function confirmFinish(toClose: { warna: string; lengan: string }[]): Promise<boolean> {
    const scope = toClose.length > 1 ? `${toClose.length} warna/lengan sekaligus` : `${toClose[0]?.warna} · ${toClose[0]?.lengan}`;
    const detail = toClose.flatMap((g) =>
      groupCloseWarningLines(
        `${g.warna} · ${g.lengan}`,
        groupCloseSummary(selectedMrpId, vendorId, g.warna, g.lengan as Lengan, mrpDetails, rawInvoices, productionBatches, productionResults)
      )
    );
    return confirmDialog({
      title: `Selesaikan Finish Good ${scope}?`,
      message:
        'Roll yang sudah punya Finish Good akan ditutup (Finish Good yang sudah diinput sudah bisa dikirim sebelumnya); kekurangan qty-nya dihitung sebagai reject (bisa dirework). Roll yang belum diisi tetap terbuka, dan roll baru masih bisa ditambahkan nanti.\n\nKalau hanya ingin menyimpan progres, pilih Batal lalu klik "Simpan →".',
      details: detail,
      detailsTitle: "Masih ada yang belum tuntas",
      confirmLabel: "Selesai Produksi",
    });
  }

  function toggleGroup(warna: string, lengan: string) {
    const key = selectedMrpId + "|" + warna + "|" + lengan;
    if (expandedGroupKey === key) {
      setExpandedGroupKey("");
    } else {
      setExpandedGroupKey(key);
      setSizeTotalDraft({});
    }
  }

  const myResults = productionResults.filter((r) => r.vendorProduksi === vendorId && r.kind === kind);
  const poIds = Array.from(new Set(myResults.map((r) => r.poId).filter(Boolean)));

  return (
    <>
      <div className="vp-sticky-pick rounded-lg border border-border-subtle bg-surface-card px-4 py-3.5">
        <div className="font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">Pilih MRP<span className="max-md:hidden"> (sudah tercutting)</span></div>
        <select
          value={selectedMrpId}
          onChange={(e) => {
            setSelectedMrpId(e.target.value);
            setExpandedGroupKey("");
          }}
          className="mt-1 w-full max-w-[420px] rounded-md border border-[#DDE4EB] px-[11px] py-[9px] font-sans text-[12.5px] font-medium text-text-primary"
        >
          <option value="">— pilih MRP —</option>
          {mrpIds.map((id) => {
            // Item 3: unit/predikat beda per kind -- FG pakai countFgShortfallGroupsForMrp
            // ("warna/lengan belum lengkap"), REJECT pakai countRejectActionableGroupsForMrp
            // ("warna/lengan ada sisa reject") -- sama predikat dengan badge tab masing-masing.
            const n =
              kind === "FG"
                ? countFgShortfallGroupsForMrp(id, vendorId, productionBatches, productionResults, productionGroupMeta, mrpDetails)
                : countRejectActionableGroupsForMrp(id, vendorId, productionBatches, productionResults, productionGroupMeta, mrpDetails);
            return (
              <option key={id} value={id}>
                {id}
                {pendingMarker(n, kind === "FG" ? "warna/lengan belum lengkap" : "warna/lengan ada sisa reject")}
              </option>
            );
          })}
        </select>
        {mrpIds.length === 0 && <div className="mt-2 font-sans text-xs text-text-muted">Belum ada MRP yang sudah dicutting.</div>}
      </div>

      {actionError && (
        <div className="flex items-start justify-between gap-3 rounded-lg border border-danger bg-danger-bg px-5 py-3 font-sans text-[11.5px] leading-[1.5] text-danger-fg">
          <span>{actionError}</span>
          <button onClick={() => setActionError(null)} className="flex-none font-semibold underline">
            Tutup
          </button>
        </div>
      )}

      {/* Item 15 (feedback batch 2026-09-10, owner: "Hilangkan teks panjang..."): banner panduan
         2-tahap dihapus -- badge "FG Selesai"/"Final" di tiap baris & tombol aksi sendiri sudah
         cukup jelas menunjukkan tahap mana yang aktif. */}

      {selectedMrpId && (
        <div className="overflow-hidden rounded-lg border border-border-subtle bg-surface-card">
          <div className="flex items-center justify-between gap-3 border-b border-border-subtle px-4 py-3">
            <span className="font-sans text-[13px] font-semibold text-text-primary">
              {title}
              <span className="max-md:hidden"> — {selectedMrpId}</span>
            </span>
            {kind === "FG" && (
              <div className="flex gap-1 rounded-md bg-[#EEF0F3] p-0.5">
                {(
                  [
                    ["MURNI", "Finish Good", fgMurniGroups.length],
                    ["REWORK", "Finish Good (Rework)", fgReworkGroups.length],
                  ] as const
                ).map(([key, label, n]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => {
                      setFgView(key);
                      setExpandedGroupKey("");
                    }}
                    className={"rounded px-3 py-1 font-sans text-[11.5px] font-semibold " + (fgView === key ? "bg-white text-action-primary shadow-sm" : "text-text-muted")}
                  >
                    {label} <span className="font-mono text-[10px] opacity-70">{n}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="overflow-x-auto">
            <div className="min-w-[820px] m-fluid">
              <div
                className="m-hide grid items-center gap-x-3 border-b-2 border-accent-blue bg-info-bg px-4 py-[9px] font-sans text-[10.5px] font-medium uppercase tracking-wider text-info-fg"
                style={{ gridTemplateColumns: gridColumns }}
              >
                <span>Warna / lengan</span>
                {kind === "REJECT" ? (
                  <>
                    <span className="text-right">Qty reject</span>
                    <span className="text-right">Qty rework</span>
                    <span className="text-right">Qty sisa reject</span>
                  </>
                ) : (
                  <>
                    <span className="text-center">Progres</span>
                    <span className="text-center">Target done produksi</span>
                  </>
                )}
                <span className="text-right">Aksi</span>
              </div>
              {groups.length === 0 && (
                <div className="px-4 py-6 text-center font-sans text-xs text-text-muted">
                  {kind === "REJECT" ? "Belum ada reject untuk MRP ini." : fgView === "REWORK" ? "Belum ada Finish Good hasil rework untuk MRP ini." : "Belum ada warna yang tercutting untuk MRP ini."}
                </div>
              )}
              {groups.map((g, gi) => {
                const groupKey = selectedMrpId + "|" + g.warna + "|" + g.lengan;
                // Pembatas tipis antar WARNA (mis. HITAM Pendek/Panjang -> warna berikutnya) supaya kelompok warna terbaca.
                const jenisG = jenisTampilanOf(selectedMrpId, g.warna, g.lengan, mrpDetails);
                const bannerG = gi === 0 || jenisTampilanOf(selectedMrpId, groups[gi - 1].warna, groups[gi - 1].lengan, mrpDetails) !== jenisG;
                const newWarna = gi > 0 && !bannerG && groups[gi - 1].warna !== g.warna;
                // Total Qty sekarang dari hasil aduan AKTUAL yang diinput vendor per roll di
                // Cutting (cuttingSizesForGroup), bukan lagi murni estimasi rasio dari target MRP —
                // fallback otomatis ke estimasi lama kalau grup ini belum ada batch yang diisi.
                const target = cuttingSizesForGroup(selectedMrpId, g.warna, g.lengan, mrpDetails, productionBatches);
                // Total semua Finish Good (murni + rework) -- tetap dipakai ringkasan pengiriman; `recorded` per sub-tab saja.
                const recordedAll = cumulativeSizeQtyForGroup(groupKey, kind, productionResults);
                const recorded = kind === "FG" ? fgSizesByOrigin(groupKey, productionResults, fgView === "REWORK") : recordedAll;
                const totalCuttingTarget = Object.values(target).reduce((a, b) => a + b, 0);
                const totalRecorded = Object.values(recorded).reduce((a, b) => a + b, 0);
                const totalFgRecorded = Object.values(cumulativeSizeQtyForGroup(groupKey, "FG", productionResults)).reduce((a, b) => a + b, 0);
                // Target reject = sisa dari target finish good (target cutting dikurangi FG yang sudah diinput).
                const totalTarget = kind === "REJECT" ? Math.max(0, totalCuttingTarget - totalFgRecorded) : totalCuttingTarget;
                const grossReject = kind === "REJECT" ? Object.values(rejectGrossForGroup(groupKey, productionResults)).reduce((a, b) => a + b, 0) : 0;
                const sizes = sortSizes(new Set([...Object.keys(target), ...Object.keys(recorded)]));
                const expanded = expandedGroupKey === groupKey;
                const meta = productionGroupMetaFor(groupKey, productionGroupMeta);
                // isFgConfirmed = TAHAP 1 (tab ini) sudah diklik -- reject sudah dihitung, input FG
                // dikunci, tapi Rework/Waste TETAP bisa jalan. isFinalDone = TAHAP 2 (Final Produksi)
                // sudah diklik -- semuanya benar-benar dikunci.
                const isFgConfirmed = !!meta?.fgConfirmedAt;
                const isFinalDone = !!meta?.doneAt;
                const targetDoneAt = kind === "FG" ? targetDoneProduksiForGroup(selectedMrpId, vendorId, g.warna, rawInvoices) : undefined;
                const progressPct = totalTarget > 0 ? Math.min(100, Math.round((totalRecorded / totalTarget) * 100)) : 0;
                // Revisi 2026-09-07 (HPP per roll) -- roll (ProductionBatch) tercutting grup ini,
                // dipakai buat daftar "Tutup Roll" (opsional, boleh dikunci manual per roll kapan
                // saja). Sejak revisi 2026-09-12, tombol "Selesai Produksi" TIDAK lagi menunggu
                // semua roll ditutup manual -- server (confirmFgDoneAction) otomatis menutup roll
                // yang masih terbuka begitu tombol itu diklik.
                const groupBatches = kind === "FG" ? productionBatches.filter((b) => b.mrpId === selectedMrpId && b.warna === g.warna && b.lengan === g.lengan && b.cuttingAt && b.cuttingApproval?.status !== "PENDING") : [];
                // Roll warna/lengan ini yang SUDAH DITERIMA di Good Receive tapi belum selesai diproses (belum diresting, atau sudah
                // diresting tapi belum dicutting) -- selama masih ada, warna ini belum boleh tampil "Finish Good Selesai".
                const unprocessedRolls =
                  kind === "FG"
                    ? restingCandidateRolls(selectedMrpId, vendorId, rawInvoices, productionBatches).filter((r) => r.warna === g.warna && r.lengan === g.lengan).length +
                      productionBatches.filter((b) => b.mrpId === selectedMrpId && b.vendorProduksi === vendorId && b.warna === g.warna && b.lengan === g.lengan && !b.cuttingAt).length
                    : 0;
                return (
                  <Fragment key={groupKey}>
                  {bannerG && <KategoriBanner label={kelompokLabel(selectedMrpId, jenisG)} />}
                  <div className={newWarna ? "border-t border-t-[#C9D3DF]" : undefined}>
                    <div
                      className={"vp-full-row m-stack grid items-center gap-x-3 border-b border-[#F1F4F7] px-4 py-[11px] font-sans text-xs text-[#31414F]" + (kind === "REJECT" ? " vp-rjrow" : "")}
                      style={{ gridTemplateColumns: gridColumns }}
                    >
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="font-medium">
                          {g.warna} · {g.lengan}
                        </span>
                        {isFgConfirmed &&
                          ((groupBatches.length === 0 || groupBatches.every((b) => b.closedAt)) && unprocessedRolls === 0 ? (
                            <StatusPill tone="success">Finish Good Selesai</StatusPill>
                          ) : (
                            <>
                              <StatusPill tone="info">Sebagian selesai</StatusPill>
                              {unprocessedRolls > 0 && <span className="font-sans text-[10.5px] text-text-muted">{unprocessedRolls} roll belum diproses</span>}
                            </>
                          ))}
                        {isFinalDone && <StatusPill tone="success">Final</StatusPill>}
                      </span>
                      {kind === "REJECT" ? (
                        <>
                          <span data-label="Qty reject" className="text-right font-mono">{grossReject}</span>
                          <span data-label="Qty rework" className="text-right font-mono text-success-fg">
                            {Object.values(reworkedAwayBySize(groupKey, productionResults)).reduce((a, b) => a + b, 0)}
                          </span>
                          <span data-label="Qty sisa reject" className="text-right font-mono text-danger-fg">{totalRecorded}</span>
                        </>
                      ) : (
                        <>
                          <div className="flex flex-col items-center gap-1">
                            {/* Revisi 2026-09-19: bar progres di SAMPING KANAN qty finish good (satu baris).
                                Revisi 2026-10-07 (owner: center): lebar tiap bagian TETAP supaya bar antar baris sejajar. */}
                            <div className="flex items-center justify-center gap-3 max-md:w-full max-md:justify-start max-md:gap-2">
                              <div className="flex w-[130px] shrink-0 items-baseline justify-end gap-1 font-mono text-[12px] max-md:w-auto max-md:justify-start">
                                <span className="font-semibold text-[#31414F]">{totalRecorded}</span>
                                <span className="text-text-muted">{fgView === "REWORK" ? "pcs dari rework" : `/ ${totalTarget} pcs`}</span>
                              </div>
                              {fgView === "MURNI" && (
                                <>
                                  <span className="h-1.5 w-[150px] shrink-0 overflow-hidden rounded-full bg-[#EEF0F3] max-md:w-auto max-md:flex-1">
                                    <span className="block h-full rounded-full bg-success" style={{ width: `${progressPct}%` }} />
                                  </span>
                                  <span className="w-9 shrink-0 text-left font-mono text-[10.5px] text-text-muted">{progressPct}%</span>
                                </>
                              )}
                            </div>
                          </div>
                          <span data-label="Target done" className="vp-label-target text-center font-mono text-[11px] text-text-muted">{targetDoneAt ? formatDate(targetDoneAt) : "— (belum ada material diterima)"}</span>
                        </>
                      )}
                      <span className="flex items-center justify-end gap-2 max-md:[&>button]:w-full">
                        {/* Revisi 2026-10-07 (owner: "buka kunci per warna tidak perlu, per roll saja"): tombol vendor
                            "Buka kunci" per warna DIHAPUS -- roll baru (bahan menyusul) tetap bisa diisi tanpa membuka
                            kunci, dan roll yang sudah ditutup dibuka lewat "Buka lagi" per roll. Sysadmin tetap punya
                            jalan darurat (alasan wajib & Log Audit). */}
                        {kind === "FG" && isFgConfirmed && sysadmin && (
                          <SysadminActionsBar actions={fgConfirmCorrections({ groupKey, vendorProduksi: vendorId, warna: g.warna, lengan: g.lengan, isFinalDone })} />
                        )}
                        <Button onClick={() => toggleGroup(g.warna, g.lengan)} variant="accent" size="xs" className="vp-full-x">
                          {expanded ? (
                            "Tutup"
                          ) : kind === "FG" && fgView === "MURNI" ? (
                            "Input Finish Good →"
                          ) : kind === "REJECT" ? (
                            <>
                              <span className="max-md:hidden">Lihat by size →</span>
                              <span className="md:hidden">Rework →</span>
                            </>
                          ) : (
                            "Lihat by size →"
                          )}
                        </Button>
                      </span>
                    </div>
                    {expanded && !isFgConfirmed && kind === "REJECT" && (
                      <div className="vp-full-body border-b border-[#F0DFC2] bg-warning-bg px-4 py-3 font-sans text-[11.5px] leading-[1.5] text-warning-fg">
                        <div className="vp-full-head md:hidden">
                          <div className="font-sans text-[16px] font-bold text-text-primary">
                            {g.warna} · {g.lengan}
                          </div>
                        </div>
                        Reject grup ini belum dihitung — tidak ada input manual lagi. Tandai {g.warna} · {g.lengan} &quot;Selesai Produksi&quot; di tab Finish
                        Good supaya reject dihitung otomatis dari hasil cutting dikurangi finish good.
                      </div>
                    )}
                    {expanded && isFgConfirmed && kind === "REJECT" && (
                      // HP: pop-up layar penuh, sama seperti Isi FG.
                      <div className="vp-full-body border-b border-[#CFE0EF] bg-info-bg p-4">
                        <div className="vp-full-head md:hidden">
                          <div className="font-sans text-[16px] font-bold text-text-primary">
                            {g.warna} · {g.lengan}
                          </div>
                          <div className="mt-0.5 font-mono text-[12px] text-text-muted">
                            Reject {grossReject} · sisa {totalRecorded}
                          </div>
                        </div>
                        <div className="overflow-hidden rounded-md border border-[#CFE0EF] bg-white max-md:rounded-2xl max-md:border-[#E5E7EB]">
                          <div className="m-hide grid grid-cols-5 gap-x-2 bg-[#F7F9FB] px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">
                            <span>Size</span>
                            <span className="text-right">Reject (otomatis)</span>
                            <span className="text-right">Rework</span>
                            <span className="text-right">Sisa reject</span>
                            <span className="text-right">Aksi</span>
                          </div>
                          {(() => {
                            const grossPerSize = rejectGrossForGroup(groupKey, productionResults);
                            const reworkPerSize = reworkedAwayBySize(groupKey, productionResults);
                            const reworkDestPerSize = reworkDestinationsBySize(groupKey, productionResults);
                            const rejectSizes = sizes.filter((size) => (grossPerSize[size] ?? 0) > 0 || (reworkPerSize[size] ?? 0) > 0);
                            if (rejectSizes.length === 0) {
                              return <div className="px-3 py-3 text-center font-sans text-[11px] text-text-muted">Tidak ada reject — finish good sudah mencapai target.</div>;
                            }
                            const sizeRows = rejectSizes.map((size) => {
                              const sisaReject = recorded[size] ?? 0;
                              // Reject yang sudah masuk koli pengiriman tidak bisa dirework lagi.
                              const shippedReject = rejectShippedBySize(selectedMrpId, vendorId, deliveryKolis).get(`${g.warna}|${g.lengan}|${size}|`) ?? 0;
                              const sisa = Math.max(0, sisaReject - shippedReject);
                              const isOpen = reworkOpen?.groupKey === groupKey && reworkOpen.size === size;
                              // Rework butuh izin REWORK & grup belum dikunci Final Produksi (server menolak kalau sudah).
                              const canDoRework = canRework && !sysadmin && !isFinalDone && sisa > 0;
                              return (
                                <div key={size}>
                                  <div className={"vp-rjsize m-stack grid grid-cols-5 items-center gap-x-2 border-t border-[#F1F4F7] px-3 py-2 font-sans text-xs text-[#31414F] " + (isOpen ? "bg-info-bg" : "")}>
                                    <span data-label="Size" className="font-mono font-medium">{size}</span>
                                    <span data-label="Reject (otomatis)" className="text-right font-mono">{grossPerSize[size] ?? 0}</span>
                                    <span data-label="Rework" className="text-right font-mono text-success-fg">
                                      {reworkPerSize[size] ?? 0}
                                      {(reworkDestPerSize[size] ?? []).length > 0 && (
                                        <span className="mt-0.5 block font-sans text-[10.5px] font-normal leading-snug text-text-muted" title="Rework ke size/lengan apa">
                                          →{" "}
                                          {(reworkDestPerSize[size] ?? [])
                                            .map((d) => `${d.toLengan !== g.lengan ? d.toLengan + " " : ""}${d.toSize}${d.usia === "KIDS" ? " (Kids)" : ""} ${d.qty}`)
                                            .join(", ")}
                                        </span>
                                      )}
                                    </span>
                                    <span data-label="Sisa reject" className="text-right font-mono text-danger-fg">
                                      {sisaReject}
                                      {shippedReject > 0 && <span className="ml-1 font-sans text-[10px] font-normal text-text-muted">({shippedReject} dikirim)</span>}
                                    </span>
                                    <span className="text-right max-md:[&>button]:w-full">
                                      {canDoRework ? (
                                        isOpen ? (
                                          <Button onClick={() => setReworkOpen(null)} variant="accent" size="xs" className="max-md:min-h-10 max-md:rounded-full max-md:text-[12.5px]">
                                            Tutup
                                          </Button>
                                        ) : (
                                          <Button
                                            onClick={() => setReworkOpen({ groupKey, size })}
                                            variant="primary"
                                            size="xs"
                                            className="max-md:min-h-9 max-md:rounded-full max-md:border max-md:border-action-primary max-md:bg-white max-md:text-[12.5px] max-md:text-action-primary"
                                          >
                                            <span className="max-md:hidden">Rework jadi baju →</span>
                                            <span className="md:hidden">Rework {size} →</span>
                                          </Button>
                                        )
                                      ) : sisa > 0 && isFinalDone ? (
                                        <span className="font-sans text-[10px] text-text-muted">Final — buka kunci dulu</span>
                                      ) : null}
                                    </span>
                                  </div>
                                  {isOpen && (
                                    <ReworkInlineForm
                                      key={groupKey + size}
                                      mrpId={selectedMrpId}
                                      vendorId={vendorId}
                                      warna={g.warna}
                                      lengan={g.lengan as Lengan}
                                      size={size}
                                      max={sisa}
                                      knownSizes={knownSizesForMrp(selectedMrpId, mrpDetails)}
                                      onDone={() => setReworkOpen(null)}
                                    />
                                  )}
                                </div>
                              );
                            });
                            // HP (owner 2026-11-01): satu tampilan saja -- pilih size lewat chip (dengan sisa reject-nya), form
                            // rework size itu langsung di bawahnya. Daftar baris per size di atas hanya untuk tablet/desktop.
                            const shippedMap = rejectShippedBySize(selectedMrpId, vendorId, deliveryKolis);
                            const sisaOf = (size: string) => Math.max(0, (recorded[size] ?? 0) - (shippedMap.get(`${g.warna}|${g.lengan}|${size}|`) ?? 0));
                            const canRw = canRework && !sysadmin && !isFinalDone;
                            const pickable = rejectSizes.filter((size) => sisaOf(size) > 0);
                            const mobileSize = reworkOpen?.groupKey === groupKey && pickable.includes(reworkOpen.size) ? reworkOpen.size : pickable[0];
                            return (
                              <>
                                <div className="max-md:hidden">{sizeRows}</div>
                                <div className="px-3.5 pb-1 pt-3.5 md:hidden">
                                  <div className="font-sans text-[10.5px] font-semibold uppercase tracking-wider text-text-muted">Size reject</div>
                                  <div className="mt-2 flex flex-wrap gap-2">
                                    {rejectSizes.map((size) => {
                                      const s = sisaOf(size);
                                      const active = size === mobileSize;
                                      return (
                                        <button
                                          key={size}
                                          type="button"
                                          onClick={() => setReworkOpen({ groupKey, size })}
                                          disabled={s <= 0 || !canRw}
                                          className={
                                            "flex min-h-12 min-w-[68px] flex-col items-center justify-center rounded-xl border px-3 py-1 font-sans disabled:opacity-40 " +
                                            (active ? "border-action-primary bg-action-primary text-white" : "border-[#D9E0E8] bg-white text-text-primary")
                                          }
                                        >
                                          <span className="text-[15px] font-bold leading-tight">{size}</span>
                                          <span className={"text-[10.5px] " + (active ? "text-white/85" : "text-text-muted")}>sisa {s}</span>
                                        </button>
                                      );
                                    })}
                                  </div>
                                </div>
                                <div className="md:hidden">
                                  {!canRw ? (
                                    <div className="px-3.5 py-3 font-sans text-[12.5px] text-text-muted">
                                      {isFinalDone ? "Sudah Final — buka kunci Final dulu untuk rework." : "Akun ini tidak punya izin rework."}
                                    </div>
                                  ) : mobileSize ? (
                                    <ReworkInlineForm
                                      key={"m-" + groupKey + mobileSize}
                                      mrpId={selectedMrpId}
                                      vendorId={vendorId}
                                      warna={g.warna}
                                      lengan={g.lengan as Lengan}
                                      size={mobileSize}
                                      max={sisaOf(mobileSize)}
                                      knownSizes={knownSizesForMrp(selectedMrpId, mrpDetails)}
                                      onDone={() => setReworkOpen(null)}
                                      compact
                                    />
                                  ) : (
                                    <div className="px-3.5 py-3 font-sans text-[12.5px] text-text-muted">Tidak ada sisa reject yang bisa dirework.</div>
                                  )}
                                </div>
                              </>
                            );
                          })()}
                        </div>
                        {SHOW_REJECT_CLASSIFICATION && grossReject > 0 && <GroupRejectSplitBox groupKey={groupKey} vendorProduksi={vendorId} total={grossReject} locked={isFinalDone || sysadmin} />}
                        <GroupRemarkBox
                          groupKey={groupKey}
                          vendorProduksi={vendorId}
                          fallback={(() => {
                            // Remark LAMA per PO Produksi (sebelum remark per warna) dipakai sebagai isian awal supaya tinggal dikonfirmasi.
                            const poId = productionResults.find((r) => r.groupKey === groupKey && r.kind === "REJECT" && r.poId)?.poId;
                            return poId ? rejectRemarks[poId] : undefined;
                          })()}
                        />
                      </div>
                    )}
                    {expanded && kind === "FG" && fgView === "REWORK" && (
                      <div className="border-b border-[#CFE0EF] bg-info-bg p-4">
                        <div className="overflow-hidden rounded-md border border-[#CFE0EF] bg-white">
                          <div className="flex items-center justify-between gap-2 border-b border-[#CFE0EF] px-4 py-2 font-sans text-[11.5px] font-semibold text-text-primary">
                            <span>Finish Good hasil rework per size</span>
                            <FgShippingDetailButton mrpId={selectedMrpId} vendorId={vendorId} warna={g.warna} lengan={g.lengan as Lengan} sizes={Array.from(new Set([...sizes, ...Object.keys(recordedAll)]))} recorded={recordedAll} kolis={deliveryKolis} />
                          </div>
                          <div className="grid grid-cols-2 gap-x-2 bg-[#F7F9FB] px-4 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">
                            <span>Size</span>
                            <span className="text-right">Finish Good (rework)</span>
                          </div>
                          {Object.entries(recorded)
                            .filter(([, q]) => q > 0)
                            .sort(([a], [b]) => compareSize(a, b))
                            .map(([size, q]) => (
                              <div key={size} className="grid grid-cols-2 items-center gap-x-2 border-t border-[#F1F4F7] px-4 py-1.5 font-sans text-xs text-[#31414F]">
                                <span className="font-mono font-medium">{size}</span>
                                <span className="text-right font-mono font-semibold">{q}</span>
                              </div>
                            ))}
                        </div>
                        {cutKeys.has(g.warna + "|" + g.lengan) ? (
                          <div className="mt-2 font-sans text-[11px] text-text-muted">Warna/lengan ini juga punya Finish Good murni -- selesaikan lewat sub-tab Finish Good.</div>
                        ) : (
                          !isFinalDone &&
                          groupNeedsFinish(g) && (
                            <div className="mt-3 flex items-center justify-between gap-4 rounded-md border border-[#CFE0EF] bg-[#F3F8FD] px-4 py-3 max-md:flex-col max-md:items-stretch max-md:gap-2.5">
                              <span className="font-sans text-[11px] leading-[1.5] text-text-muted">Finish Good hasil rework ini sudah bisa dikirim setelah diselesaikan.</span>
                              <Button
                                onClick={async () => {
                                  if (await confirmFinish([g])) runAction(groupKey, confirmFgDone(groupKey, selectedMrpId, vendorId, g.warna, g.lengan));
                                }}
                                disabled={isPending(groupKey)}
                                variant="primary"
                                size="md"
                                className="min-w-[160px] border-transparent bg-success hover:opacity-90"
                              >
                                {isPending(groupKey) ? "Menyimpan…" : "Selesai Produksi ✓"}
                              </Button>
                            </div>
                          )
                        )}
                      </div>
                    )}
                    {expanded && kind === "FG" && fgView === "MURNI" && (
                      // HP: jadi pop-up layar penuh (lihat .vp-full-body di globals.css); tombol Tutup baris ini pindah ke pojok kanan atas.
                      <div className="vp-full-body border-b border-[#CFE0EF] bg-info-bg p-4">
                        <div className="vp-full-head md:hidden">
                          <div className="font-sans text-[16px] font-bold text-text-primary">
                            {g.warna} · {g.lengan}
                          </div>
                          <div className="mt-0.5 flex items-center justify-between gap-2">
                            <span className="font-mono text-[12px] text-text-muted">
                              {totalRecorded} / {totalTarget} pcs · {progressPct}%
                            </span>
                            {/* HP: tabel FG per size disembunyikan (isinya ada di kartu Isi FG), jadi Cek Koli pindah ke sini. */}
                            {sizes.length > 0 && <FgShippingDetailButton mrpId={selectedMrpId} vendorId={vendorId} warna={g.warna} lengan={g.lengan as Lengan} sizes={Array.from(new Set([...sizes, ...Object.keys(recordedAll)]))} recorded={recordedAll} kolis={deliveryKolis} />}
                          </div>
                        </div>
                        {/* Revisi 2026-09-20 (owner): rekap Finish Good PER SIZE untuk monitoring -- selalu tampil begitu
                            baris dibuka (juga saat semua roll sudah tertutup tapi warna belum diklik Selesai).
                            HP (owner 2026-10-31): tabel ini disembunyikan -- target, FG, dan kurang tampil di kartu Isi FG. */}
                        {sizes.length > 0 && (
                          <div className="mb-3 overflow-hidden rounded-md border border-[#CFE0EF] bg-white max-md:hidden">
                            <div className="flex items-center justify-between gap-2 border-b border-[#CFE0EF] bg-white px-4 py-2 font-sans text-[11.5px] font-semibold text-text-primary">
                              <span>Finish Good per size</span>
                              <FgShippingDetailButton mrpId={selectedMrpId} vendorId={vendorId} warna={g.warna} lengan={g.lengan as Lengan} sizes={Array.from(new Set([...sizes, ...Object.keys(recordedAll)]))} recorded={recordedAll} kolis={deliveryKolis} />
                            </div>
                            <div className="grid grid-cols-4 gap-x-2 bg-[#F7F9FB] px-4 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">
                              <span>Size</span>
                              <span className="text-right">
                                Target<span className="max-md:hidden"> (hasil cutting)</span>
                              </span>
                              <span className="text-right">
                                <span className="max-md:hidden">Finish Good</span>
                                <span className="md:hidden">FG</span>
                              </span>
                              <span className="text-right">
                                <span className="max-md:hidden">Selisih</span>
                                <span className="md:hidden">Kurang</span>
                              </span>
                            </div>
                            {sizes.map((size) => {
                              const tgt = target[size] ?? 0;
                              const rec = recorded[size] ?? 0;
                              const kurang = tgt - rec;
                              return (
                                <div key={size} className="grid grid-cols-4 items-center gap-x-2 border-t border-[#F1F4F7] px-4 py-1.5 font-sans text-xs text-[#31414F]">
                                  <span className="font-mono font-medium">{size}</span>
                                  <span className="text-right font-mono">{tgt}</span>
                                  <span className="text-right font-mono font-semibold">{rec}</span>
                                  <span className={"text-right font-mono " + (kurang > 0 ? "font-semibold text-danger-fg" : "text-success-fg")}>{kurang > 0 ? kurang : kurang < 0 ? `+${-kurang}` : "—"}</span>
                                </div>
                              );
                            })}
                          </div>
                        )}
                        {groupBatches.length === 0 && (
                          <div className="rounded-md border border-[#CFE0EF] bg-white px-3 py-3 text-center font-sans text-[11.5px] text-text-muted">
                            Belum ada roll tercutting untuk grup ini.
                          </div>
                        )}
                        {(() => {
                          // Item 15 (feedback batch 2026-09-10, owner: "Apa bisa inputnya yang per
                          // roll itu dihilangkan? jadi nanti input per size saja langsung tapi qty
                          // targetnya itu totalan dari seluruh roll di size itu ... hasilnya nanti
                          // dipetakan ke per roll"): input per-roll (kartu + Simpan progres/Tutup
                          // Roll manual per kartu) DIHAPUS -- "Isi cepat by size" (dulu cuma alat
                          // bantu opsional) sekarang jadi SATU-SATUNYA cara input. Distribusinya
                          // TIDAK berubah (roll pertama dulu, isi sisa kapasitasnya) -- yang baru
                          // di sini cuma auto-close: roll yang SETELAH distribusi ini sudah
                          // mencapai penuh target di SEMUA size-nya otomatis "Tutup Roll" (bukan
                          // lagi menunggu klik manual), roll yang masih sisa tetap "Simpan progres"
                          // biasa. Roll tetap sumber kebenaran untuk HPP -- cuma sudah tidak ada
                          // lagi UI editnya di sini, murni dipetakan otomatis dari input by size.
                          const openBatches = groupBatches.filter((b) => !b.closedAt);
                          const sizesOpen = sortSizes(new Set(openBatches.flatMap((b) => Object.keys(b.sizeQty ?? {}))));
                          const quickSaveKey = groupKey + "-quicksave";
                          // Kapasitas SISA (target dikurangi progres yang SUDAH tersimpan) per
                          // roll TERBUKA -- ini batas maksimal yang BISA diisi sekarang. Target
                          // KESELURUHAN grup (semua roll, termasuk yang sudah ditutup) & progres
                          // sejauh ini dari `target`/`recorded` di scope luar (sudah dihitung utk
                          // ringkasan baris grup) supaya angka yang tampil di sini konsisten.
                          const totalCapacity: Record<string, number> = {};
                          for (const size of sizesOpen) {
                            totalCapacity[size] = openBatches.reduce((a, b) => a + Math.max(0, (b.sizeQty?.[size] ?? 0) - (b.fgSizeQty?.[size] ?? 0)), 0);
                          }
                          const overflow = sizesOpen.filter((size) => (sizeTotalDraft[size] ?? 0) > totalCapacity[size]);
                          // Size tambahan dari sisa kain: tiap baris = 1 card di samping card size biasa, disimpan bareng tombol Simpan.
                          const extraRows = groupBatches.flatMap((rb) => (rb.extraResults ?? []).map((x) => ({ rb, x })));
                          // FG size tambahan hanya terkunci setelah Final Produksi: sesudah "Finish Good Selesai" tetap bisa diisi (reject grup dihitung ulang server).
                          const extraLocked = isFinalDone;
                          const extraChanged = extraRows.filter(({ rb, x }) => extraFgDraft[extraKey(rb, x)] !== undefined && extraFgDraft[extraKey(rb, x)] !== (x.fgQty ?? 0) && rb.cuttingApproval?.status !== "PENDING");
                          async function saveExtras() {
                            const byBatch = new Map<string, { lengan: Lengan; usia: "KIDS" | "DEWASA"; size: string; fgQty: number }[]>();
                            for (const { rb, x } of extraChanged) byBatch.set(rb.id, [...(byBatch.get(rb.id) ?? []), { lengan: x.lengan, usia: x.usia, size: x.size, fgQty: extraFgDraft[extraKey(rb, x)] }]);
                            await Promise.all(Array.from(byBatch.entries()).map(([id, entries]) => saveBatchExtraFg(id, entries)));
                            setExtraFgDraft((prev) => {
                              const next = { ...prev };
                              for (const { rb, x } of extraChanged) delete next[extraKey(rb, x)];
                              return next;
                            });
                          }
                          // Item 2026-09-12 (user-reported, gambar 2): size yang sizesOpen-nya
                          // "pairing" (1 roll dicutting untuk 2 size sekaligus, mis. M-XL) tapi
                          // salah satu size-nya sudah full (totalCapacity 0 karena FG size itu di
                          // semua roll terbuka sudah capai target) TIDAK PERLU ditampilkan lagi di
                          // form input -- tidak ada gunanya diisi (remaining selalu 0). Cuma
                          // memfilter TAMPILAN (sizesToShow) -- sizesOpen asli TETAP dipakai apa
                          // adanya di saveSizeTotals() supaya distribusi tidak berubah perilaku.
                          const sizesToShow = sizesOpen.filter((size) => totalCapacity[size] > 0);
                          // BUG FIX (ditemukan lewat verifikasi live, 2026-09-10): fungsi ini dulu
                          // (dari desain kartu-per-roll lama) fallback ke `b.sizeQty` (TARGET hasil
                          // cutting) kalau `fgSizeQty` masih kosong -- benar untuk desain lama (input
                          // per-roll pre-filled ke target penuh sebagai default), tapi SALAH di sini:
                          // dipakai sebagai baseline "berapa yang SUDAH tersimpan" untuk menghitung
                          // sisa kapasitas roll (`remaining` di bawah). Fallback ke target membuat
                          // `remaining` SELALU 0 untuk roll yang belum pernah disimpan sama sekali
                          // (target - target = 0) -- saveSizeTotals() diam-diam tidak pernah
                          // mendistribusikan apa pun ke roll manapun. Baseline yang benar: 0 (kosong)
                          // sampai benar-benar ada progres tersimpan -- sama seperti totalCapacity di
                          // atas, yang sudah pakai `b.fgSizeQty?.[size] ?? 0` (bukan fallback ke target).
                          function defaultSizeQtyFor(b: (typeof openBatches)[number]): Record<string, number> {
                            return b.fgSizeQty ?? {};
                          }
                          // Distribusi (roll pertama dulu, isi sisa kapasitasnya) LANGSUNG jadi sizeQty absolute
                          // baru per roll yang tersentuh -- dipakai "Simpan".
                          function computeTouched(): Record<string, Record<string, number>> {
                            const touched: Record<string, Record<string, number>> = {};
                            for (const size of sizesOpen) {
                              let sisa = sizeTotalDraft[size] ?? 0;
                              if (sisa <= 0) continue;
                              for (const b of openBatches) {
                                if (sisa <= 0) break;
                                const already = touched[b.id] ?? defaultSizeQtyFor(b);
                                const remaining = Math.max(0, (b.sizeQty?.[size] ?? 0) - (already[size] ?? 0));
                                if (remaining <= 0) continue;
                                const isi = Math.min(sisa, remaining);
                                touched[b.id] = { ...already, [size]: (already[size] ?? 0) + isi };
                                sisa -= isi;
                              }
                            }
                            return touched;
                          }
                          async function saveSizeTotals() {
                            const touched = computeTouched();
                            const batchIds = Object.keys(touched);
                            if (batchIds.length === 0) return;
                            // Revisi 2026-09-20 (owner): kalau simpan ini membuat SEMUA roll terbuka grup ini
                            // penuh (maks) & otomatis tertutup, daftar/isian grup warna ini langsung disembunyikan
                            // (tidak perlu klik "Sembunyikan" lagi). Ditentukan dari angka yang akan disimpan --
                            // penutupan roll sendiri sudah optimistic di store, jadi tidak menunggu server.
                            const allWillClose = openBatches.every(
                              (b) => !!touched[b.id] && Object.entries(b.sizeQty ?? {}).every(([size, tQty]) => (touched[b.id][size] ?? 0) >= tQty)
                            );
                            if (allWillClose) setExpandedGroupKey("");
                            await Promise.all(
                              batchIds.map((id) => {
                                const b = openBatches.find((x) => x.id === id);
                                const finalQty = touched[id];
                                // Roll ini sekarang sudah lengkap (setiap size di target rollnya
                                // sudah tercapai) -- tutup otomatis, TIDAK menunggu klik manual.
                                const isFullyDone = !!b && Object.entries(b.sizeQty ?? {}).every(([size, tQty]) => (finalQty[size] ?? 0) >= tQty);
                                // Kirim juga angka FG roll ini yang dilihat layar -- server menolak kalau tim lain sudah mengubahnya.
                                const expectedFg = { ...(b?.fgSizeQty ?? {}) };
                                return isFullyDone ? closeProductionBatch(id, finalQty, expectedFg) : saveFgProgress(id, finalQty, expectedFg);
                              })
                            );
                            setSizeTotalDraft({});
                          }
                          // HP saja: ringkasan FG/target per size untuk size yang tidak punya kotak isian (pengganti tabel FG per size).
                          const mobileSizeSummary = (list: string[]) =>
                            list.length > 0 ? (
                              <div className="flex flex-wrap gap-1.5 border-t border-[#E5E7EB] px-3 py-2.5 md:hidden">
                                {list.map((size) => {
                                  const rec = recorded[size] ?? 0;
                                  const tgt = target[size] ?? 0;
                                  return (
                                    <span key={size} className={"rounded-md border px-2 py-[3px] font-mono text-[11px] " + (rec >= tgt ? "border-[#BFE3CF] bg-success-bg text-success-fg" : "border-[#EFC9C4] bg-danger-bg text-danger-fg")}>
                                      <b>{size}</b> {rec}/{tgt}
                                    </span>
                                  );
                                })}
                              </div>
                            ) : null;
                          if (sizesOpen.length === 0 && extraRows.length === 0) {
                            return groupBatches.length > 0 ? (
                              <div className="overflow-hidden rounded-md border border-[#CFE0EF] bg-white">
                                <div className="px-3 py-3 text-center font-sans text-[11.5px] text-text-muted">Semua roll grup ini sudah tertutup.</div>
                                {mobileSizeSummary(sizes)}
                              </div>
                            ) : null;
                          }
                          return (
                            <div className="overflow-hidden rounded-md border border-[#A8C5DF] bg-white">
                              <div className="border-b border-[#CFE0EF] bg-info-bg px-4 py-2.5 font-sans text-[11.5px] font-semibold leading-[1.5] text-info-fg">
                                <span className="max-md:hidden">Input qty per size</span>
                                <span className="md:hidden">Isi FG</span>
                              </div>
                              {sizesToShow.length === 0 && extraRows.length === 0 ? (
                                <div className="px-3 py-3 text-center font-sans text-[11.5px] text-text-muted">
                                  Semua size sudah mencapai target finish good — tinggal Tutup Roll (lihat di bawah) untuk menyelesaikan roll yang tersisa.
                                </div>
                              ) : (
                                // Revisi 2026-09-19 (owner: "perbaiki tampilan card biru"): label size dulu
                                // kotak 36x36 tetap -> size panjang seperti "S-2XL, S-XL" terpotong jadi 3
                                // baris. Sekarang tiap size = 1 kartu (grid auto-fill): pill label size
                                // selebar teksnya (nowrap) + "sisa maks" di baris atas, input di tengah
                                // (lebar penuh kartu), progres kecil di bawah.
                                // HP: 2 kolom, kartu lebih ringkas.
                                <div className="grid grid-cols-[repeat(auto-fit,minmax(210px,1fr))] gap-3 px-4 py-3 max-md:grid-cols-2 max-md:gap-2.5 max-md:px-3">
                                  {sizesToShow.map((size) => {
                                    const rec = recorded[size] ?? 0;
                                    const tgt = target[size] ?? 0;
                                    const pct = tgt > 0 ? Math.min(100, Math.round((rec / tgt) * 100)) : 0;
                                    return (
                                      <div key={size} className="flex flex-col gap-2.5 rounded-lg border-2 border-[#BCD3E8] bg-white px-3.5 py-3 shadow-[0_1px_3px_rgba(11,19,27,.08)] max-md:gap-2 max-md:rounded-xl max-md:border max-md:border-[#E5E7EB] max-md:px-2.5 max-md:py-2.5 max-md:shadow-none">
                                        <div className="flex items-center justify-between gap-2">
                                          <span className="whitespace-nowrap rounded-md border-[1.5px] border-[#8FB3D3] bg-info-bg px-2.5 py-1 font-sans text-[12.5px] font-bold text-info-fg">{size}</span>
                                          <span className="whitespace-nowrap font-mono text-[10px] text-text-muted max-md:hidden">
                                            sisa maks <span className="font-semibold text-[#31414F]">{totalCapacity[size]}</span>
                                          </span>
                                          {/* HP: pojok kanan = kekurangan FG size ini (pengganti kolom Selisih di tabel). */}
                                          <span className={"whitespace-nowrap font-mono text-[11.5px] font-semibold md:hidden " + (tgt - rec > 0 ? "text-danger-fg" : "text-success-fg")}>
                                            {tgt - rec > 0 ? `kurang ${tgt - rec}` : "penuh"}
                                          </span>
                                        </div>
                                        <NumberInput
                                          value={sizeTotalDraft[size] ?? 0}
                                          decimals={0}
                                          emptyWhenZero
                                          placeholder="Contoh: 24"
                                          onChange={(v) => setSizeTotalDraft((prev) => ({ ...prev, [size]: v }))}
                                          className="input h-9 w-full text-right text-[13px] font-semibold max-md:h-11 max-md:rounded-xl"
                                        />
                                        <div className="flex items-center gap-2">
                                          <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#EEF0F3]">
                                            <span className="block h-full rounded-full bg-success" style={{ width: `${pct}%` }} />
                                          </span>
                                          <span className="whitespace-nowrap font-mono text-[10px] text-text-muted max-md:text-[11px]">
                                            <span className="md:hidden">FG </span>
                                            {rec}/{tgt}
                                            <span className="max-md:hidden"> pcs</span>
                                          </span>
                                        </div>
                                        <div className="font-sans text-[11px] text-text-muted md:hidden">
                                          bisa isi maks <b className="font-mono text-[#31414F]">{totalCapacity[size]}</b>
                                        </div>
                                      </div>
                                    );
                                  })}
                                  {extraRows.map(({ rb, x }) => {
                                    const k = extraKey(rb, x);
                                    const fgNow = extraFgDraft[k] ?? x.fgQty ?? 0;
                                    const pendingApproval = rb.cuttingApproval?.status === "PENDING";
                                    const pctX = x.qty > 0 ? Math.min(100, Math.round((fgNow / x.qty) * 100)) : 0;
                                    const rejectX = rb.closedAt ? Math.max(0, x.qty - fgNow) : null;
                                    return (
                                      <div key={k} className="flex flex-col gap-2.5 rounded-lg border-2 border-[#BCD3E8] bg-white px-3.5 py-3 shadow-[0_1px_3px_rgba(11,19,27,.08)]">
                                        <div className="flex items-center justify-between gap-2">
                                          <span className="flex items-center gap-1.5">
                                            <span className="whitespace-nowrap rounded-md border-[1.5px] border-[#8FB3D3] bg-info-bg px-2.5 py-1 font-sans text-[12.5px] font-bold text-info-fg">{x.size}</span>
                                            <span className="font-sans text-[10.5px] text-text-muted">
                                              {x.usia === "KIDS" ? "Kids" : "Dewasa"} · {x.lengan === "PENDEK" ? "Pendek" : "Panjang"}
                                            </span>
                                          </span>
                                          <span className="whitespace-nowrap rounded-full bg-warning-bg px-2 py-0.5 font-mono text-[9.5px] font-semibold uppercase tracking-wide text-warning-fg">Size tambahan</span>
                                        </div>
                                        <div className="flex items-baseline justify-between font-mono text-[10px] text-text-muted">
                                          <span>
                                            roll <span className="font-semibold text-[#31414F]">{rb.codeRoll || rb.id}</span>
                                          </span>
                                          <span>
                                            hasil cutting <span className="font-semibold text-[#31414F]">{x.qty}</span> · maks <span className="font-semibold text-[#31414F]">{x.qty}</span>
                                          </span>
                                        </div>
                                        <NumberInput
                                          value={fgNow}
                                          decimals={0}
                                          emptyWhenZero
                                          placeholder="Finish Good"
                                          onChange={(v) => setExtraFgDraft((prev) => ({ ...prev, [k]: Math.min(Math.max(0, v), x.qty) }))}
                                          disabled={pendingApproval || extraLocked}
                                          className="input h-9 w-full text-right text-[13px] font-semibold"
                                        />
                                        <div className="flex items-center gap-2">
                                          <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#EEF0F3]">
                                            <span className="block h-full rounded-full bg-success" style={{ width: `${pctX}%` }} />
                                          </span>
                                          <span className="whitespace-nowrap font-mono text-[10px] text-text-muted">
                                            {fgNow}/{x.qty} pcs
                                          </span>
                                        </div>
                                        {pendingApproval && <span className="font-sans text-[10px] text-warning-fg">menunggu persetujuan akun utama</span>}
                                        {rejectX !== null && rejectX > 0 && <span className="font-mono text-[10px] text-danger-fg">reject {rejectX} pcs</span>}
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                              {mobileSizeSummary(sizes.filter((size) => !sizesToShow.includes(size)))}
                              <div className="flex items-center justify-between gap-4 border-t border-[#CFE0EF] bg-[#F3F8FD] px-4 py-3 max-md:flex-col max-md:items-stretch max-md:gap-2.5">
                                {/* saveFgProgress & closeProductionBatch (dipanggil saveSizeTotals)
                                   sudah optimistic penuh di store.ts -- isPending/teks "Menyimpan…"
                                   dilepas, disabled cukup dari sizesToShow saja. Revisi 2026-09-23
                                   (owner): tombol "Selesai Produksi" dipindah ke kartu roll per batch
                                   di bawah (lihat "Progres per batch") -- di sini cuma "Simpan". */}
                                <span className="font-sans text-[11px] text-text-muted max-md:hidden">Simpan progres Finish Good tanpa menutup roll — masih bisa diisi lagi nanti.</span>
                                <Button onClick={() => runAction(quickSaveKey, (async () => { await saveSizeTotals(); await saveExtras(); })())} disabled={sizesToShow.length === 0 && extraChanged.length === 0} variant="primary" size="md" className="min-w-[120px] max-md:min-h-11 max-md:rounded-full">
                                  Simpan →
                                </Button>
                              </div>
                              {overflow.length > 0 && (
                                <div className="border-t border-[#F0DFC2] bg-warning-bg px-3 py-1.5 font-sans text-[10.5px] text-warning-fg">
                                  Size {overflow.join(", ")} melebihi SISA kapasitas roll terbuka — kelebihannya tidak ikut terisi ke roll mana pun.
                                </div>
                              )}
                            </div>
                          );
                        })()}
                        {/* Status roll read-only untuk transparansi soal isian by size di atas,
                           TAPI kolom Aksi tetap ada -- "Tutup Roll" manual (bug fix 2026-09-11,
                           user-reported: sejak item 15 menghapus tombol tutup-roll-manual, roll
                           HANYA bisa tertutup kalau FG mencapai 100% hasil cutting-nya, jadi
                           reject = cutting aktual - FG SELALU 0 begitu "Selesai Produksi" bisa
                           diklik -- lebih parah, grup dengan reject sungguhan tidak akan PERNAH
                           bisa "Selesai Produksi" sama sekali karena rollnya tidak akan pernah
                           capai 100%). Tombol ini menutup roll dengan FG APA ADANYA sekarang
                           (closeProductionBatchAction tidak pernah mensyaratkan FG=target, itu
                           murni gate sisi UI yang dihapus -- lihat komentar di atas) -- sisa
                           selisih cutting-vs-FG roll ini otomatis terhitung reject saat grup
                           di-"Selesai Produksi"-kan (recomputeAutoRejectForGroup, actions.ts). */}
                        {/* Revisi 2026-09-23 (owner: "buat per batch saja ... begitu suatu warna diklik akan
                           dropdown progres atau berkas per batch dari resting ke hasil jadi finish good"):
                           daftar roll (dulu "Lihat daftar roll", toggle tersembunyi) SEKARANG SELALU tampil
                           begitu grup warna/lengan ini dibuka -- ini jadi tampilan utama progres per batch
                           (bukan lagi bagian opsional). Tombol "Selesai Produksi" juga DIPINDAH ke sini
                           (footer kartu ini, gantikan posisi lamanya di bawah "Input qty per size") supaya
                           aksi penyelesaian selalu berdampingan dengan daftar roll/batch yang jadi dasarnya --
                           tetap 1 aksi per grup (confirmFgDone), TIDAK ada lagi versi "sekaligus banyak warna". */}
                        {groupBatches.length > 0 && (
                          <div className="mt-4 overflow-hidden rounded-lg border border-[#CFE0EF] bg-white shadow-[0_1px_3px_rgba(11,19,27,.06)]">
                            <div className="flex items-center gap-2.5 border-b border-[#CFE0EF] bg-info-bg px-4 py-2.5">
                              <span className="font-sans text-[12px] font-semibold text-info-fg max-md:text-[13px]">Progres per <span className="max-md:hidden">batch</span><span className="md:hidden">roll</span></span>
                              <span className="whitespace-nowrap rounded-full bg-white px-2 py-[1px] font-mono text-[10.5px] font-semibold text-info-fg">{groupBatches.length} roll</span>
                              <span className="font-sans text-[11px] text-text-muted max-md:hidden">Resting → Finish Good</span>
                            </div>
                            {/* HP saja: filter status roll. */}
                            <div className="vp-chips flex gap-2 border-b border-[#E5E7EB] px-3 py-2.5 md:hidden">
                              {(
                                [
                                  { key: "OPEN" as const, label: `Terbuka (${groupBatches.filter((x) => !x.closedAt).length})` },
                                  { key: "CLOSED" as const, label: `Ditutup (${groupBatches.filter((x) => !!x.closedAt).length})` },
                                  { key: "ALL" as const, label: `Semua (${groupBatches.length})` },
                                ]
                              ).map((opt) => (
                                <button
                                  key={opt.key}
                                  onClick={() => setRollFilter(opt.key)}
                                  className={
                                    "min-h-9 rounded-full border px-3.5 font-sans text-[12.5px] font-semibold " +
                                    (rollFilter === opt.key ? "border-action-primary bg-action-primary text-white" : "border-[#D9E0E8] bg-white text-text-primary")
                                  }
                                >
                                  {opt.label}
                                </button>
                              ))}
                            </div>
                            {!groupBatches.some((x) => rollFilter === "ALL" || (rollFilter === "OPEN") === !x.closedAt) && (
                              <div className="px-4 py-5 text-center font-sans text-[13px] text-text-muted md:hidden">
                                {rollFilter === "OPEN" ? "Semua roll sudah ditutup." : "Belum ada roll yang ditutup."}
                              </div>
                            )}
                            {(() => {
                              const nOpenShipped = groupBatches.filter((x) => !x.closedAt && Object.values(rollShippedBySize(x, deliveryKolis)).some((q) => q > 0)).length;
                              return nOpenShipped > 0 ? (
                                <div className="border-b border-[#F0DFC2] bg-warning-bg px-4 py-2 font-sans text-[11px] text-warning-fg">
                                  {nOpenShipped} roll masih terbuka tetapi sebagian Finish Good-nya sudah dikirim. Tutup roll atau klik Selesai Produksi supaya sisa dihitung reject dan HPP-nya final.
                                </div>
                              ) : null;
                            })()}
                            <div className="m-hide grid grid-cols-[1.1fr_2.2fr_0.9fr_1.1fr_0.8fr_1fr_1.3fr] gap-x-3 border-b border-[#E4E8EE] bg-[#F7F9FB] px-4 py-2 font-sans text-[10px] font-semibold uppercase tracking-wider text-text-muted">
                              <span>Roll</span>
                              <span>Size &amp; qty (FG / hasil cutting)</span>
                              <span className="text-center">Total FG / cutting</span>
                              <span className="text-center">Reject</span>
                              <span className="text-center">Status</span>
                              <span>PIC FG</span>
                              <span className="text-right">Aksi</span>
                            </div>
                            {groupBatches.map((b) => {
                              const rollTarget = b.sizeQty ?? {};
                              const totalTarget = Object.values(rollTarget).reduce((a, c) => a + c, 0);
                              const totalFg = Object.values(b.fgSizeQty ?? {}).reduce((a, c) => a + c, 0);
                              const closeKey = "close-" + b.id;
                              const shippedTotal = Object.values(rollShippedBySize(b, deliveryKolis)).reduce((a, c) => a + c, 0);
                              // Reject roll ini = selisih target-vs-FG per size; baru final kalau roll sudah DITUTUP (angka resmi
                              // dihitung server saat "Selesai Produksi"). Roll terbuka belum punya reject.
                              const rollReject = b.closedAt
                                ? Object.entries(rollTarget)
                                    .map(([sz, t]) => [sz, Math.max(0, t - ((b.fgSizeQty ?? {})[sz] ?? 0))] as const)
                                    .filter(([, v]) => v > 0)
                                : [];
                              return (
                                <div
                                  key={b.id}
                                  className={
                                    "vp-fgroll m-stack grid grid-cols-[1.1fr_2.2fr_0.9fr_1.1fr_0.8fr_1fr_1.3fr] items-center gap-x-3 border-b border-[#EEF1F4] px-4 py-3 font-sans text-[11.5px] text-[#31414F] last:border-b-0 hover:bg-[#F8FBFE]" +
                                    (rollFilter === "ALL" || (rollFilter === "OPEN") === !b.closedAt ? "" : " vp-hide-m")
                                  }
                                >
                                  <span className="flex flex-col">
                                    <span className="font-mono text-[12px] font-medium text-text-primary">{b.codeRoll || b.id}</span>
                                    {sizeShiftLabel(b) && <span className="font-sans text-[9.5px] font-semibold text-info-fg">Alih size (sisa kain): {sizeShiftLabel(b)}</span>}
                                  </span>
                                  <span data-label="Size & qty" className="flex flex-wrap items-center gap-1.5">
                                    {sizes
                                      .filter((sz) => sz in rollTarget || sz in (b.fgSizeQty ?? {}))
                                      .map((sz) => {
                                        const fg = (b.fgSizeQty ?? {})[sz] ?? 0;
                                        const tg = rollTarget[sz] ?? 0;
                                        const full = tg > 0 && fg >= tg;
                                        return (
                                          <span
                                            key={sz}
                                            className={"rounded-md border px-2 py-[3px] font-mono text-[10.5px] " + (full ? "border-[#BFE3CF] bg-success-bg text-success-fg" : "border-[#DDE5EE] bg-[#F8FAFC] text-[#475569]")}
                                          >
                                            <b className={full ? "" : "text-text-primary"}>{sz}</b> {fg}/{tg}
                                          </span>
                                        );
                                      })}
                                    {(b.extraResults ?? []).map((x) => (
                                      <span
                                        key={x.lengan + x.usia + x.size}
                                        className={"rounded-md border px-2 py-[3px] font-mono text-[10.5px] " + ((x.fgQty ?? 0) >= x.qty ? "border-[#BFE3CF] bg-success-bg text-success-fg" : "border-[#F0DFC2] bg-warning-bg text-warning-fg")}
                                        title="Size tambahan dari sisa kain (hasil cutting dan Finish Good)"
                                      >
                                        <b>{x.size}</b> {x.usia === "KIDS" ? "Kids" : "Dewasa"} · {x.lengan === "PENDEK" ? "Pdk" : "Pjg"} {x.fgQty ?? 0}/{x.qty}
                                      </span>
                                    ))}
                                  </span>
                                  <span data-label="Total FG" className="text-center font-mono text-[12px]">
                                    <b className="text-text-primary">{totalFg}</b> <span className="text-text-muted">/ {totalTarget}</span>
                                  </span>
                                  <span data-label="Reject" className="flex flex-wrap items-center justify-center gap-1">
                                    {!b.closedAt ? (
                                      <span className="font-mono text-[11px] text-text-muted" title="Reject dihitung setelah roll ditutup">—</span>
                                    ) : rollReject.length === 0 && (b.extraResults ?? []).every((x) => (x.fgQty ?? 0) >= x.qty) ? (
                                      <span className="font-mono text-[11px] text-text-muted">0</span>
                                    ) : (
                                      <>
                                        {rollReject.map(([sz, v]) => (
                                          <span key={sz} className="rounded-md border border-[#EFC9C4] bg-danger-bg px-2 py-[3px] font-mono text-[10.5px] text-danger-fg">
                                            <b>{sz}</b> {v}
                                          </span>
                                        ))}
                                        {(b.extraResults ?? [])
                                          .filter((x) => (x.fgQty ?? 0) < x.qty)
                                          .map((x) => (
                                            <span key={"x" + x.lengan + x.usia + x.size} className="rounded-md border border-[#EFC9C4] bg-danger-bg px-2 py-[3px] font-mono text-[10.5px] text-danger-fg">
                                              <b>{x.size}</b> {x.usia === "KIDS" ? "Kids" : "Dewasa"} {x.qty - (x.fgQty ?? 0)}
                                            </span>
                                          ))}
                                      </>
                                    )}
                                  </span>
                                  <span data-label="Status" className="text-center">
                                    {b.closedAt ? <StatusPill tone="success">Ditutup</StatusPill> : <StatusPill tone="neutral">Terbuka</StatusPill>}
                                    {!b.closedAt && shippedTotal > 0 && (
                                      <span className="mt-0.5 block font-sans text-[9.5px] font-semibold text-warning-fg" title="Sebagian Finish Good roll ini sudah masuk koli pengiriman">
                                        dikirim {shippedTotal} pcs
                                      </span>
                                    )}
                                  </span>
                                  <PicText label={b.fgBy ?? b.closedBy} />
                                  <span className="flex items-center justify-end gap-2">
                                    <Button
                                      onClick={() => {
                                        setEditFgBatchId(b.id);
                                        setEditFgDraft({ ...(b.fgSizeQty ?? {}) });
                                      }}
                                      title="Koreksi Finish Good roll ini per size (bisa menaikkan atau menurunkan)"
                                      variant="muted"
                                      size="xs"
                                    >
                                      Edit FG
                                    </Button>
                                    {/* closeProductionBatch sudah optimistic penuh -- isPending/teks
                                       "Menutup…" dilepas. */}
                                    {b.closedAt &&
                                      (sysadmin ? (
                                        <SysadminActionsBar actions={rollReopenCorrections(b, isFinalDone)} />
                                      ) : (
                                        <Button onClick={() => runAction("reopen-" + b.id, reopenProductionBatch(b.id))} variant="muted" size="xs">
                                          Buka lagi
                                        </Button>
                                      ))}
                                    {!b.closedAt && (
                                      <Button
                                        onClick={async () => {
                                          if (totalFg < totalTarget) {
                                            const sisaEntries = Object.entries(rollTarget)
                                              .map(([sz, t]) => [sz, Math.max(0, t - ((b.fgSizeQty ?? {})[sz] ?? 0))] as const)
                                              .filter(([, v]) => v > 0);
                                            const sisa = sisaEntries.map(([sz, v]) => `${sz} ${v}`).join(", ");
                                            const messageText = `Finish Good roll ini dikunci. Sisa ${sisa} (${totalTarget - totalFg} pcs) akan dicatat sebagai reject saat Selesai Produksi. Finish Good yang sudah diinput tetap bisa dikirim.`;
                                            const ok = await confirmDialog({
                                              title: `Tutup roll ${b.codeRoll || b.id}?`,
                                              // HP (owner 2026-11-01): fokus ke sisa yang masuk reject, angka & kata reject ditebalkan. Desktop: teks lama.
                                              message: (
                                                <>
                                                  <span className="max-md:hidden">{messageText}</span>
                                                  <span className="block md:hidden">
                                                    Sisa yang masuk <b className="font-bold text-danger-fg">reject</b>:
                                                    <span className="mt-2 flex flex-wrap gap-1.5">
                                                      {sisaEntries.map(([sz, v]) => (
                                                        <span key={sz} className="rounded-md border border-[#EFC9C4] bg-danger-bg px-2.5 py-1 font-mono text-[14px] font-bold text-danger-fg">
                                                          {sz} {v}
                                                        </span>
                                                      ))}
                                                    </span>
                                                    <span className="mt-2 block text-[14px]">
                                                      Total <b className="font-bold text-danger-fg">{totalTarget - totalFg} pcs</b> jadi <b className="font-bold text-danger-fg">reject</b>
                                                    </span>
                                                  </span>
                                                </>
                                              ),
                                              messageText,
                                              confirmLabel: "Tutup Roll",
                                            });
                                            if (!ok) return;
                                          }
                                          runAction(closeKey, closeProductionBatch(b.id, b.fgSizeQty ?? {}, { ...(b.fgSizeQty ?? {}) }));
                                        }}
                                        title={
                                          totalFg < totalTarget
                                            ? `Sisa ${totalTarget - totalFg} pcs roll ini akan tercatat reject saat grup "Selesai Produksi".`
                                            : undefined
                                        }
                                        variant="accent"
                                        size="xs"
                                      >
                                        Tutup Roll
                                      </Button>
                                    )}
                                  </span>
                                </div>
                              );
                            })}
                            {!isFinalDone && groupNeedsFinish(g) && (
                              <div className="flex items-center justify-between gap-4 border-t border-[#CFE0EF] bg-[#F3F8FD] px-4 py-3 max-md:flex-col max-md:items-stretch max-md:gap-2.5">
                                <span className="font-sans text-[11px] leading-[1.5] text-text-muted">
                                  <span className="max-md:hidden">
                                    Roll yang sudah punya Finish Good ditutup; kekurangan qty dihitung reject. Finish Good yang sudah diinput sudah bisa dikirim tanpa menunggu ini.
                                  </span>
                                  <span className="md:hidden">Sisa qty yang kurang jadi reject.</span>
                                </span>
                                <Button
                                  onClick={async () => {
                                    if (await confirmFinish([g])) runAction(groupKey, confirmFgDone(groupKey, selectedMrpId, vendorId, g.warna, g.lengan));
                                  }}
                                  disabled={isPending(groupKey)}
                                  title="Selesaikan Finish Good grup ini -- roll yang masih terbuka otomatis ditutup, selisih target vs FG jadi reject"
                                  variant="primary"
                                  size="md"
                                  className="min-w-[160px] border-transparent bg-success hover:opacity-90 max-md:min-h-11 max-md:rounded-full"
                                >
                                  {isPending(groupKey) ? "Menyimpan…" : "Selesai Produksi ✓"}
                                </Button>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                  </Fragment>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {kind === "REJECT" && <ReworkHistoryCard vendorId={vendorId} />}

      {/* Tabel "by PO" hanya untuk Finish Good; di tab Reject disembunyikan (revisi 2026-09-22) -- kolom Qty reject/rework/sisa
          sudah ada di tabel per warna/lengan di atas. `as string` menjaga cabang REJECT di bawah tetap valid secara tipe. */}
      {(kind as string) === "FG" && (
      <div className="overflow-hidden rounded-lg border border-border-subtle bg-surface-card">
        <div className="border-b border-border-subtle px-4 py-3 font-sans text-[13px] font-semibold text-text-primary">
          {kind === "REJECT" ? (
            "Detail Reject — by PO"
          ) : (
            <>
              <span className="max-md:hidden">Riwayat &amp; Hasil Finish Good — by PO</span>
              <span className="md:hidden">Riwayat FG</span>
            </>
          )}
        </div>
        <div className="overflow-x-auto">
          <div className={(kind === "REJECT" ? "min-w-[900px]" : "min-w-[600px]") + " m-fluid"}>
            <div
              className="m-hide grid items-center gap-x-3 border-b-2 border-accent-blue bg-info-bg px-4 py-[9px] font-sans text-[10.5px] font-medium uppercase tracking-wider text-info-fg"
              style={{
                gridTemplateColumns:
                  kind === "REJECT"
                    ? "minmax(90px,0.7fr) minmax(120px,0.9fr) minmax(90px,0.7fr) minmax(90px,0.7fr) minmax(110px,0.8fr) minmax(160px,1.5fr) minmax(90px,0.7fr)"
                    : "minmax(100px,0.9fr) minmax(120px,1fr) minmax(220px,1.6fr) minmax(90px,0.7fr)",
              }}
            >
              <span>No MRP</span>
              <span>No PO Produksi</span>
              {kind === "REJECT" ? (
                <>
                  <span className="text-right">Qty reject</span>
                  <span className="text-right">Qty rework</span>
                  <span className="text-right">Qty sisa reject</span>
                  <span>Remark sisa reject</span>
                </>
              ) : (
                <span>Progres FG</span>
              )}
              <span className="text-right">Detail</span>
            </div>
            {poIds.length === 0 && <div className="px-4 py-6 text-center font-sans text-xs text-text-muted">Belum ada hasil produksi tercatat.</div>}
            {poIds.map((poId) => {
              const rows = myResults.filter((r) => r.poId === poId);
              const total = rows.reduce((sum, r) => sum + Object.values(r.sizeQty).reduce((a, b) => a + b, 0), 0);
              const expanded = expandedPoId === poId;
              const mrpId = rows[0]?.mrpId ?? "—";
              const byWarna = new Map<string, number>();
              for (const r of rows) {
                const key = r.warna + " · " + r.lengan;
                const qty = Object.values(r.sizeQty).reduce((a, b) => a + b, 0);
                byWarna.set(key, (byWarna.get(key) ?? 0) + qty);
              }
              // Qty reject (gross, sebelum rework): entri REJECT tanpa note (submission asli, bukan penyesuaian rework).
              const qtyRejectGross = kind === "REJECT" ? rows.filter((r) => !r.note).reduce((sum, r) => sum + Object.values(r.sizeQty).reduce((a, b) => a + b, 0), 0) : 0;
              // Qty rework: jumlah warna/lengan unik pada PO ini dijumlahkan via reworkQtyForGroup.
              const qtyRework =
                kind === "REJECT"
                  ? Array.from(new Set(rows.map((r) => r.groupKey))).reduce((sum, gk) => sum + reworkQtyForGroup(gk, productionResults), 0)
                  : 0;
              const qtySisaReject = total; // net (gross - rework) — sama dengan total sizeQty semua entri REJECT PO ini.
              // Item 17: denominator progres FG = total hasil cutting AKTUAL (cuttingSizesForGroup,
              // sudah termasuk grup tujuan rework lintas lengan lewat warnaLenganGroupsWithFg) dari
              // SEMUA warna/lengan mrpId row ini, bukan cuma yang tercatat di PO ini saja.
              // Hasil tambahan dari sisa kain (migration 0084): qty cutting-nya juga jadi target, persis seperti di expectedRejectGrossForGroup (derive.ts);
              // tanpa ini FG hasil tambahan (fgQty) selalu dianggap kelebihan dan bar jadi merah walau cutting + sisa kain belum terpenuhi.
              const extraTargetPo =
                kind === "FG"
                  ? productionBatches
                      .filter((b) => b.mrpId === mrpId && b.vendorProduksi === vendorId && b.cuttingAt)
                      .reduce((sum, b) => sum + (b.extraResults ?? []).reduce((s, x) => s + x.qty, 0), 0)
                  : 0;
              const fgTargetPo =
                kind === "FG"
                  ? warnaLenganGroupsWithFg(mrpId, vendorId, productionBatches, productionResults).reduce(
                      (sum, g) => sum + Object.values(cuttingSizesForGroup(mrpId, g.warna, g.lengan, mrpDetails, productionBatches)).reduce((a, b) => a + b, 0),
                      0
                    ) + extraTargetPo
                  : 0;
              const fgPct = fgTargetPo > 0 ? Math.min(100, Math.round((total / fgTargetPo) * 100)) : 0;
              const fgTone = fgTargetPo > 0 && total > fgTargetPo ? "over" : fgPct >= 100 ? "done" : "active";
              // Keterangan di bawah bar (owner 2026-11-11: "kenapa bisa lebih"): dari mana total FG dan target berasal. Baris FG hasil tambahan sisa kain
              // bercatatan berawalan "Sisa kain", hasil rework "Rework dari"; sisanya FG roll (termasuk koreksi).
              const qtyOfRow = (r: (typeof rows)[number]) => Object.values(r.sizeQty).reduce((a, b) => a + b, 0);
              const fgSisaKain = kind === "FG" ? rows.filter((r) => r.note?.startsWith("Sisa kain")).reduce((s, r) => s + qtyOfRow(r), 0) : 0;
              const fgRework = kind === "FG" ? rows.filter((r) => r.note?.startsWith("Rework dari")).reduce((s, r) => s + qtyOfRow(r), 0) : 0;
              const fgRoll = total - fgSisaKain - fgRework;
              const fgCutting = fgTargetPo - extraTargetPo;
              const fgBreakdown = [`roll ${fgRoll}`, ...(fgRework !== 0 ? [`rework ${fgRework}`] : []), ...(fgSisaKain !== 0 ? [`sisa kain ${fgSisaKain}`] : [])].join(" + ");
              const showFgNote = kind === "FG" && (fgSisaKain !== 0 || fgRework !== 0 || extraTargetPo > 0 || total > fgTargetPo);
              return (
                <div key={poId}>
                  <div
                    className="vp-modal-row m-stack m-grid2 grid items-center gap-x-3 border-b border-[#F1F4F7] px-4 py-[11px] font-sans text-xs text-[#31414F]"
                    style={{
                      gridTemplateColumns:
                        kind === "REJECT"
                          ? "minmax(90px,0.7fr) minmax(120px,0.9fr) minmax(90px,0.7fr) minmax(90px,0.7fr) minmax(110px,0.8fr) minmax(160px,1.5fr) minmax(90px,0.7fr)"
                          : "minmax(100px,0.9fr) minmax(120px,1fr) minmax(220px,1.6fr) minmax(90px,0.7fr)",
                    }}
                  >
                    <span data-label="No MRP" className="font-mono">{mrpId}</span>
                    <span data-label="No PO Produksi" className="vp-label-po font-mono font-medium">{poId}</span>
                    {kind === "REJECT" ? (
                      <>
                        <span data-label="Qty reject" className="text-right font-mono">{qtyRejectGross}</span>
                        <span data-label="Qty rework" className="text-right font-mono">{qtyRework}</span>
                        <span data-label="Qty sisa reject" className="text-right font-mono text-danger-fg">{qtySisaReject}</span>
                        <input
                          value={rejectRemarks[poId] ?? ""}
                          onChange={(e) => setRejectRemark(poId, e.target.value)}
                          placeholder="Catatan sisa reject…"
                          className="input text-[11.5px]"
                        />
                      </>
                    ) : (
                      <span data-label="Progres FG" className="flex flex-col gap-1 max-md:col-span-2">
                        <span className="flex items-center gap-2">
                          <span className="font-mono">
                            {total} / {fgTargetPo} pcs
                          </span>
                          <ProgressBar pct={Math.min(100, fgPct)} tone={fgTone} className="w-[80px]" />
                          <span className="font-mono text-[10.5px] text-text-muted">{fgPct}%</span>
                        </span>
                        {showFgNote && (
                          <span
                            className="font-sans text-[10.5px] leading-snug text-text-muted"
                            title="Sisa kain = kain roll yang masih bersisa setelah target tercapai, dipakai memotong baju tambahan (lengan, usia, atau size lain). Pcs ini tidak ada di rencana PO, tetapi FG-nya dihitung dan hasil cutting-nya ikut dihitung sebagai target."
                          >
                            FG {total} = {fgBreakdown}
                            {extraTargetPo > 0 && ` · Target ${fgTargetPo} = cutting ${fgCutting} + hasil tambahan sisa kain ${extraTargetPo}`}
                            {total > fgTargetPo && <span className="font-semibold text-danger-fg"> · melebihi target {total - fgTargetPo} pcs — periksa Edit FG / hasil cutting</span>}
                          </span>
                        )}
                      </span>
                    )}
                    <span className="text-right">
                      <button onClick={() => setExpandedPoId(expanded ? "" : poId)} className="vp-modal-x font-sans text-[11px] font-semibold text-action-primary max-md:min-h-10 max-md:w-full max-md:rounded-full max-md:border max-md:border-[#D9E0E8] max-md:text-[12.5px]">
                        {expanded ? "Sembunyikan" : "Detail →"}
                      </button>
                    </span>
                  </div>
                  {expanded && kind === "REJECT" && (
                    <div className="border-b border-[#F1F4F7] bg-[#FAFBFC] px-6 py-2">
                      {Array.from(byWarna.entries()).map(([warna, qty]) => (
                        <div key={warna} className="flex justify-between py-1 font-sans text-[11.5px] text-[#31414F]">
                          <span>{warna}</span>
                          <span className="font-mono">{qty}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  {expanded && kind === "FG" && (
                    // HP: jadi pop-up di tengah layar (lihat .vp-modal-body); ketuk di luar = Sembunyikan.
                    <div className="vp-modal-body border-b border-[#F1F4F7] bg-[#FAFBFC] px-6 py-2.5">
                      <div className="sticky top-0 z-10 -mx-4 -mt-4 mb-3 border-b border-[#E5E7EB] bg-white px-4 pb-3 pt-4 md:hidden">
                        <div className="font-sans text-[16px] font-bold text-text-primary">Riwayat FG</div>
                        <div className="mt-0.5 font-mono text-[12px] text-text-muted">
                          {poId} · {total} pcs
                        </div>
                      </div>
                      <div className="mb-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted max-md:hidden">
                        Tanggal &amp; jam tercatat otomatis oleh sistem, tidak bisa diubah/backdate
                      </div>
                      <FgHistoryTabs poId={poId} results={productionResults} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
      )}
      {/* Modal Edit FG per roll (revisi 2026-09-20): koreksi Finish Good aktual, naik maupun turun. */}
      {editFgBatchId &&
        (() => {
          const eb = productionBatches.find((x) => x.id === editFgBatchId);
          if (!eb) return null;
          const ebTarget = eb.sizeQty ?? {};
          const ebSizes = Object.keys(ebTarget);
          const ebTotal = ebSizes.reduce((sum, sz) => sum + (editFgDraft[sz] ?? 0), 0);
          const ebTargetTotal = ebSizes.reduce((sum, sz) => sum + (ebTarget[sz] ?? 0), 0);
          const ebShipped = rollShippedBySize(eb, deliveryKolis);
          const ebHasShipped = Object.values(ebShipped).some((q) => q > 0);
          return (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B131B]/45 p-4">
              <div className="flex max-h-[88vh] w-full max-w-[560px] flex-col rounded-lg bg-white shadow-[0_8px_24px_rgba(11,19,27,.2)]">
                <div className="border-b border-border-subtle px-5 py-3.5">
                  <div className="font-sans text-[13px] font-semibold text-text-primary">Edit Finish Good — {eb.codeRoll || eb.id}</div>
                  <div className="mt-0.5 font-sans text-[11px] text-text-muted">
                    {eb.warna} · {eb.lengan} · {eb.closedAt ? "roll sudah ditutup" : "roll masih terbuka"} — angka boleh dinaikkan atau diturunkan (maksimal sebesar hasil cutting, minimal sebesar yang sudah dikirim).
                  </div>
                </div>
                <div className="flex-1 overflow-y-auto px-5 py-4">
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(190px,1fr))] gap-3">
                    {ebSizes.map((sz) => (
                      <SizeQtyControl key={sz} size={sz} max={ebTarget[sz] ?? 0} min={ebShipped[sz] ?? 0} value={editFgDraft[sz] ?? 0} onChange={(v) => setEditFgDraft((prev) => ({ ...prev, [sz]: v }))} />
                    ))}
                  </div>
                  {ebHasShipped && (
                    <div className="mt-3 rounded-md border border-[#CFE0EF] bg-info-bg px-3 py-2 font-sans text-[11px] text-info-fg">
                      Sebagian Finish Good roll ini sudah masuk koli pengiriman ({Object.entries(ebShipped).filter(([, q]) => q > 0).map(([sz, q]) => `${sz} ${q}`).join(", ")}). Qty yang sudah dikirim tidak bisa dikurangi.
                    </div>
                  )}
                  {eb.closedAt && ebTotal < ebTargetTotal && (
                    <div className="mt-3 rounded-md border border-[#F0DFC2] bg-warning-bg px-3 py-2 font-sans text-[11px] text-warning-fg">
                      Roll ini sudah ditutup: kekurangan {ebTargetTotal - ebTotal} pcs akan tercatat sebagai reject sementara.
                    </div>
                  )}
                </div>
                <div className="flex items-center justify-between gap-2 border-t border-border-subtle px-5 py-3.5">
                  <span className="font-mono text-[11.5px] text-text-muted">
                    Total {ebTotal} / {ebTargetTotal} pcs
                  </span>
                  <div className="flex gap-2">
                    <button onClick={() => setEditFgBatchId(null)} className="rounded-md border border-[#CBD5DF] bg-white px-3.5 py-[7px] font-sans text-xs font-semibold text-action-primary">
                      Batal
                    </button>
                    <Button
                      onClick={() => {
                        runAction("editfg-" + eb.id, editRollFg(eb.id, editFgDraft));
                        setEditFgBatchId(null);
                      }}
                      variant="success"
                      size="sm"
                    >
                      Simpan
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          );
        })()}
    </>
  );
}
