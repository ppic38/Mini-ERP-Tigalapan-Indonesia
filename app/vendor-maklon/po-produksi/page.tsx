"use client";

import { useState } from "react";
import { alertDialog } from "@/components/ui/confirm-dialog";
import Link from "next/link";
import { ChevronDown, ChevronRight, Download } from "lucide-react";
import { exportMaklonPoRasioExcel, poPartsOfVendor } from "@/lib/mrp/exportPoExcel";
import { exportVendorSheetTemplate } from "@/lib/mrp/exportVendorSheetTemplate";
import { draftPlanningPos } from "@/lib/mrp/draftPlanning";
import { isSheetSyncVendor } from "@/lib/mrp/vendorSheet";
import { SheetLinkCell, SheetLinkDialog, SheetStatusLegend, SheetSyncAllButton, useSheetLinks } from "@/components/vendor-maklon/sheet-sync-card";
import { AppShell } from "@/components/shell/app-shell";
import { lencanaSeragam, StatusPill, type PillTone } from "@/components/ui/status-pill";
import { DataTable, type ColumnDef } from "@/components/mrp/data-table";
import { VendorAuthGuard } from "@/components/mrp/vendor-auth-guard";
import { useMrpStore } from "@/lib/mrp/store";
import { addDays, formatDate, formatDecimal, formatPcs, formatRupiah, maklonMaterialStageBadge, maklonPoBadgeWithApproval, maklonPoDisplayStatus, materialReceivedForMaklon, mrpDetailFor, compareNewestFirst } from "@/lib/mrp/derive";
import { VENDOR_PRODUKSI } from "@/lib/mrp/seed";
import type { AduanPolaRow, MaklonPO, MaterialPO, RawMaterialInvoice, VendorInvoice } from "@/lib/mrp/types";
import type { MrpDetail } from "@/lib/mrp/store";
import { seenPoKey, useMarkPoSeen } from "@/lib/shell/seen-po";
import { Tabs } from "@/components/ui/tabs";
import { jenisTampilanOfKategori, kategoriMentahOf, sortByJenis } from "@/lib/mrp/kategoriTampilan";

/** Item revisi 2026-09-22 (owner: "astaga buat diclick baru tampil informasinya tiap hierarki") --
 *  dulu (revisi sebelumnya di hari yang sama) langsung tampil SEMUA size sekaligus begitu baris PO
 *  di-expand -- untuk PO besar (puluhan warna) itu jadi scroll panjang sekali. Sekarang pohon
 *  Warna -> Lengan -> Size collapsed by default, klik baris Warna buka daftar Lengan-nya, klik
 *  baris Lengan baru buka daftar Size-nya -- state expand PER BARIS PO (jadi komponen terpisah
 *  dengan hooks sendiri, bukan lagi inline di dalam renderExpanded seperti sebelumnya karena hooks
 *  tidak boleh dipanggil dari callback biasa). */
function AduanDetailTree({ rows }: { rows: AduanPolaRow[] }) {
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
  // Kebutuhan roll: jatah roll baris aduan, dijumlah per warna·lengan (semua vendor sejak owner 2026-12-23).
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
  // Tampilan mengikuti tabel di panel samping (owner 2026-12-23): judul gelap, garis antarkolom dan antarbaris. Judul dan Total tetap terlihat saat digulir.
  const gridCols = "grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]";
  const th = "border-r border-[#334155] px-3 py-2 last:border-r-0";
  const td = "border-r border-[#CBD5DF] px-3 py-2 last:border-r-0";

  return (
    <div className="overflow-hidden rounded-md border border-[#CBD5DF] bg-white">
      <div className="max-h-[min(460px,60vh)] overflow-y-auto">
        <div className={"sticky top-0 z-10 bg-[#0E1525] font-sans text-[10px] font-semibold uppercase tracking-wider text-white " + gridCols}>
          <span className={th}>Warna / Lengan</span>
          <span className={th + " text-center"}>Kebutuhan roll</span>
          <span className={th + " text-right"}>Qty (pcs)</span>
        </div>
        {warnaAggs.map((w) => {
          const warnaOpen = openWarna.has(w.warna);
          return (
            <div key={w.warna}>
              <button
                type="button"
                onClick={() => toggleWarna(w.warna)}
                className={"w-full border-b border-[#CBD5DF] text-left font-sans text-[11.5px] font-semibold text-text-primary hover:bg-[#F2F4F7] " + gridCols}
              >
                <span className={td + " flex items-center gap-1.5"}>
                  {warnaOpen ? <ChevronDown className="h-3 w-3 flex-none text-text-muted" /> : <ChevronRight className="h-3 w-3 flex-none text-text-muted" />}
                  {w.warna}
                </span>
                <span className={td + " text-center font-mono"}>{fmtRoll(w.roll)}</span>
                <span className={td + " text-right font-mono"}>{formatPcs(w.qty)}</span>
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
                        className={"w-full border-b border-[#CBD5DF] bg-[#FAFBFC] text-left font-sans text-[11px] font-medium text-[#31414F] hover:bg-[#F2F4F7] " + gridCols}
                      >
                        <span className={td + " flex items-center gap-1.5 !pl-7"}>
                          {lenganOpen ? <ChevronDown className="h-3 w-3 flex-none text-text-muted" /> : <ChevronRight className="h-3 w-3 flex-none text-text-muted" />}
                          {l.lengan}
                        </span>
                        <span className={td + " text-center font-mono"}>{fmtRoll(l.roll)}</span>
                        <span className={td + " text-right font-mono"}>{formatPcs(l.qty)}</span>
                      </button>
                      {/* Item revisi 2026-09-22 (owner): tiap size jadi chip kecil terpisah, satu blok ringkas di bawah baris Lengan. */}
                      {lenganOpen && (
                        <div className="border-b border-[#CBD5DF] bg-[#FCFCFD] px-3 py-2 pl-11">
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
        <div className={"sticky bottom-0 border-t-2 border-accent-blue bg-info-bg font-sans text-[11.5px] font-semibold text-info-fg " + gridCols}>
          <span className={td}>Total</span>
          <span className={td + " text-center font-mono"}>{fmtRoll(grandRoll)}</span>
          <span className={td + " text-right font-mono"}>{formatPcs(grandTotal)}</span>
        </div>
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
  const nWarna = new Set(rows.filter((a) => a.qty > 0).map((a) => a.warna)).size;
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
        <span className="ml-auto font-mono text-[11px] text-text-muted">{nWarna} warna · Total {formatPcs(total)} pcs</span>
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

/** Rincian satu PO (owner 2026-12-23): tab "{No MRP} (Total)" lalu satu tab per jenis artikel (Reguler, Rib, Tunik, Kids, dst).
 *  Kartu qty per jenis lengan dan pohon warna mengikuti tab yang dipilih. Murni tampilan; PO tetap satu. */
function PoArtikelTabs({ mrpId, rows, jenisOfRow, detail }: { mrpId: string; rows: AduanPolaRow[]; jenisOfRow: (a: AduanPolaRow) => string; detail?: MrpDetail }) {
  const [active, setActive] = useState("TOTAL");
  const byJenis = new Map<string, AduanPolaRow[]>();
  for (const a of rows) {
    const j = jenisOfRow(a);
    const list = byJenis.get(j);
    if (list) list.push(a);
    else byJenis.set(j, [a]);
  }
  const judul = (j: string) => j.toLowerCase().replace(/(^|\s)\S/g, (c) => c.toUpperCase());
  const items = [
    { key: "TOTAL", label: `${mrpId} (Total)` },
    ...sortByJenis(Array.from(byJenis.keys()), (j) => j).map((j) => ({ key: j, label: `${mrpId} ${judul(j)}` })),
  ];
  const key = byJenis.has(active) ? active : "TOTAL";
  // Tab Total: warna diurutkan mengikuti urutan tab artikel (Reguler, Rib, Tunik, Kids).
  const shown = byJenis.get(key) ?? sortByJenis(rows, jenisOfRow);
  return (
    <>
      <div className="mb-3 overflow-x-auto whitespace-nowrap">
        <Tabs items={items} active={key} onChange={setActive} />
      </div>
      <LenganQtyCards rows={shown} detail={detail} />
      <AduanDetailTree key={key} rows={shown} />
    </>
  );
}

/** Baris tabel PO Produksi vendor: satu PO, atau gabungan PO awal + susulan (qty & nilai sudah dijumlah, `parts` = PO aslinya urut kirim).
 *  `draft` = draft planning: MRP sudah disetujui SCM tetapi PO-nya belum disetujui (lib/mrp/draftPlanning.ts). */
type MergedPO = MaklonPO & { parts: MaklonPO[]; draft?: boolean };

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
  if (p.draft) return { label: "DRAFT PLANNING", tone: "warning" };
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
  // Draft planning (owner 2026-12-28): rencana MRP yang sudah disetujui SCM, sebelum PO-nya disetujui.
  for (const p of draftPlanningPos(vendorId, mrpDetails, maklonPOs)) mergedPOs.push({ ...p, parts: [p], draft: true });
  // Terbaru di atas (revisi 2026-10-18): urut Tanggal PO menurun, lalu No MRP menurun. Draft memakai tanggal persetujuan SCM.
  const tglUrut = (p: MergedPO) => {
    const dates = mrpDetailFor(p.mrpId, mrpDetails)?.dates;
    return p.draft ? dates?.ppicApproved : dates?.poSent;
  };
  const myPOs = mergedPOs.sort((a, b) => compareNewestFirst(tglUrut(a), a.mrpId, tglUrut(b), b.mrpId));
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
      // Draft planning: belum ada data roll, dan filenya diberi judul draft.
      if (p.draft) await exportMaklonPoRasioExcel([p.parts[0]], mrpDetails, `Draft-Planning-${p.mrpId}-${p.vendorProduksi}.xlsx`, p.parts, undefined, true);
      else await exportMaklonPoRasioExcel([p.parts[0]], mrpDetails, `Form-Rasio-${p.mrpId}-${p.vendorProduksi}.xlsx`, p.parts, { invoices, batches });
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

  // Lencana status dibuat selebar status terpanjang di daftar (font mono, jadi 1ch = 1 huruf).
  const statusChars = Math.max(0, ...myPOs.map((p) => vendorPoStatusBadge(p, vendorInvoices, materialPOs, invoices).label.length));

  const columns: ColumnDef<MergedPO>[] = [
    { key: "noPo", label: "No PO", default: false, render: (p) => <span className="font-mono font-medium">{p.draft ? "—" : p.parts.map((x) => x.id).join(" + ")}</span> },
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
    { key: "nilai", label: "Nilai", default: true, align: "right", render: (p) => (p.draft ? "—" : formatRupiah(p.amount)) },
    // Entitas SENGAJA tidak ditampilkan — PO Maklon di sistem ini tidak menggunakan entitas.
    {
      key: "status",
      label: "Status",
      default: true,
      render: (p) => {
        // Tahap bahan -> PRODUCTION -> SELESAI (Close PO), lihat vendorPoStatusBadge.
        const badge = vendorPoStatusBadge(p, vendorInvoices, materialPOs, invoices);
        return (
          <StatusPill tone={badge.tone} className="justify-center border" style={lencanaSeragam(statusChars)}>
            {badge.label}
          </StatusPill>
        );
      },
    },
    // Tgl PO ditampilkan default (ganti No PO — vendor lebih butuh tanggal PO-nya daripada
    // nomornya) sementara Target Prod dipindah ke toggle "Kolom" (dibatasi 7 kolom total);
    // Target Deadline dipertahankan karena itu tanggal paling actionable buat vendor dikejar.
    { key: "tglPO", label: "Tanggal PO", default: true, render: (p) => formatDate(p.draft ? undefined : mrpDetailFor(p.mrpId, mrpDetails)?.dates.poSent) },
    {
      key: "targetProd",
      label: "Target Prod",
      default: false,
      render: (p) => {
        const poSent = p.draft ? undefined : mrpDetailFor(p.mrpId, mrpDetails)?.dates.poSent;
        return poSent ? formatDate(addDays(poSent, 13)) : "—";
      },
    },
    {
      key: "targetDeadline",
      label: "Target Deadline",
      default: true,
      // Target deadline = 2 minggu dari tanggal PO diterbitkan (sebelumnya 3 minggu / +13+7 hari).
      render: (p) => {
        const poSent = p.draft ? undefined : mrpDetailFor(p.mrpId, mrpDetails)?.dates.poSent;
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
        if (p.draft) return "—";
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
            info: { title: "Arti simbol spreadsheet", body: <SheetStatusLegend /> },
            render: (p: MergedPO) => (p.draft ? "—" : <SheetLinkCell link={sheetLinks.links.find((l) => l.mrpId === p.mrpId.toUpperCase())} onOpen={() => setSheetDialogMrp(p.mrpId)} />),
          } as ColumnDef<MergedPO>,
          {
            key: "templateSheet",
            label: "Template Sheet",
            default: true,
            render: (p: MergedPO) => p.draft ? "—" : (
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
        spreadAlign
        singleExpand
        rowClassName={() => "m-grid2 vp-card vp-pop vp-pop-tap vp-po-card"}
        columns={columns}
        rows={myPOs}
        keyOf={(p) => p.id}
        firstColumnLabel="No. MRP"
        firstColumnRender={(p) => (
          <span className="font-mono">{p.mrpId}</span>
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
          const catatanDraft = p.draft ? (
            <div className="mb-3 font-sans text-[11.5px] text-warning-fg">Draft planning: PO belum disetujui, angka masih dapat berubah.</div>
          ) : null;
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
              {catatanDraft}
              <div className="max-md:hidden">
                {/* Jenis artikel (owner 2026-12-09): REGULER (COMBED 24S + 30S), RIB, TUNIK, KIDS -- dipilih lewat tab (owner 2026-12-23). */}
                <PoArtikelTabs
                  mrpId={p.mrpId}
                  rows={rows}
                  detail={detail}
                  jenisOfRow={(a) => jenisTampilanOfKategori(detail?.lenganGroups.find((g) => g.id === a.lenganGroupId)?.kategori ?? kategoriMentahOf(p.mrpId, a.warna, a.lengan, mrpDetails))}
                />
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
