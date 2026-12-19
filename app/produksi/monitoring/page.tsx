"use client";

import { Fragment, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Factory, Layers, Palette } from "lucide-react";
import { AppShell } from "@/components/shell/app-shell";
import { StatusPill } from "@/components/ui/status-pill";
import { KpiCard } from "@/components/ui/kpi-card";
import { SidePanel } from "@/components/ui/side-panel";
import { Tabs } from "@/components/ui/tabs";
import { DataTable, aggSum, type ColumnDef } from "@/components/mrp/data-table";
import { useMrpStore } from "@/lib/mrp/store";
import {
  formatDate,
  formatPcs,
  formatRupiah,
  maklonPoBadgeWithApproval,
  sizeShiftsForGroup,
  completedRollCountForColor,
  cuttingYieldForGroup,
  findRawMaterialRollForBatch,
  mrpDetailFor,
  targetSizesForBatch,
  YIELD_ALERT_THRESHOLD_PCT,
  targetDoneProduksiForGroup,
  totalRollCountForColor,
  vendorItemSizeProgress,
  crossLenganRollShift,
  mrpPlannedGroupsForVendor,
  receivedNotYetProducedRows,
} from "@/lib/mrp/derive";
import { exportMonitoringProduksiExcel, type MonitoringExportGroup, type MonitoringExportRoll } from "@/lib/mrp/exportMonitoringProduksiExcel";
import { VENDOR_PRODUKSI } from "@/lib/mrp/seed";
import { itemKategoriLabel, poOwnGroupKeys } from "@/lib/mrp/produksiInfo";
import type { Lengan, MaklonPO, RawMaterialInvoice } from "@/lib/mrp/types";

/** Item 2026-09-18 (owner: "gabung saja Monitoring Produksi dengan Deadline Produksi") --
 *  halaman "Deadline Produksi" yang tadinya terpisah DIHAPUS, deadline (bahan diterima + lead time
 *  vendor, lihat targetDoneProduksiForGroup) sekarang jadi bagian dari baris progres per item di
 *  sini, bukan halaman/menu sendiri.
 *
 *  Item 2026-09-18 (owner): bar Cutting DISEMBUNYIKAN dari tampilan ringkas ini untuk sekarang --
 *  cuma bar Finish Good yang ditampilkan (dibanding hasil CUTTING AKTUAL, bukan target rencana --
 *  keputusan sebelumnya di halaman Deadline, dibawa ke sini juga). Angka % SELALU tampil angka
 *  (0% kalau belum ada progres), TIDAK LAGI pakai "—"/"-" supaya konsisten kelihatan sebagai
 *  persentase, bukan kelihatan seperti data hilang. */
type DeadlineInfo = { deadline: string | undefined; daysLeft: number | null };

/** Gaya tabel daftar vendor dan daftar warna (owner 2026-12-14): sama dengan rincian PO Material (header gelap, judul putih, garis tiap kolom dan baris,
 *  baris Total biru). */
const TB = {
  wrap: "overflow-x-auto rounded-md border border-[#CBD5DF] bg-white",
  /** Tabel di panel samping (owner 2026-12-19): hanya tabelnya yang menggulung (atas-bawah dan kanan-kiri), judul kolom tetap menempel di atas. */
  scroll: "max-h-[calc(100vh-430px)] min-h-[240px] overflow-auto rounded-md border border-[#CBD5DF] bg-white",
  table: "w-full border-collapse font-sans text-[11.5px] text-[#31414F]",
  head: "bg-[#0E1525] text-[10px] font-semibold uppercase tracking-wider text-white",
  th: "sticky top-0 z-10 whitespace-nowrap border-r border-[#334155] bg-[#0E1525] px-3 py-2.5 font-semibold last:border-r-0",
  td: "border-b border-r border-[#CBD5DF] px-3 py-2 last:border-r-0",
  foot: "bg-info-bg font-semibold text-info-fg",
  tf: "whitespace-nowrap border-r border-t-2 border-r-[#CBD5DF] border-t-accent-blue px-3 py-2 last:border-r-0",
};

/** Progres 1 PO vendor (owner 2026-12-14): cutting = hasil cutting aktual = **Qty Target** (pembagi persen progres); finishGood = **Qty Produksi**.
 *  **Qty MRP** = qty PO dari MRP (po.qty), hampir selalu beda dari hasil cutting. */
type PoProgress = { finishGood: number; cutting: number };
const sumProgress = (pos: MaklonPO[], progress: Map<string, PoProgress>): PoProgress =>
  pos.reduce((a, p) => ({ finishGood: a.finishGood + (progress.get(p.id)?.finishGood ?? 0), cutting: a.cutting + (progress.get(p.id)?.cutting ?? 0) }), { finishGood: 0, cutting: 0 });

/** Label status PO selebar sama dan bergaris (owner 2026-12-14), tidak terlalu panjang: label yang lebih panjang (mis. "PARTIAL WAITING MATERIAL") turun ke
 *  baris kedua. */
const STATUS_PILL = "w-[125px] justify-center border border-current/40 text-center leading-tight";

/** Status 1 MRP (owner 2026-12-14): semua vendor sama = satu label; berbeda-beda = satu label per status dengan jumlah vendornya, mis. "1 PRODUCTION" dan
 *  "2 SELESAI", bertumpuk, SELESAI paling bawah. */
function StatusMrp({ badges }: { badges: { label: string; tone: React.ComponentProps<typeof StatusPill>["tone"] }[] }) {
  const perLabel = new Map<string, { badge: (typeof badges)[number]; jumlah: number }>();
  for (const badge of badges) perLabel.set(badge.label, { badge, jumlah: (perLabel.get(badge.label)?.jumlah ?? 0) + 1 });
  const list = Array.from(perLabel.values()).sort((a, b) => Number(a.badge.label === "SELESAI") - Number(b.badge.label === "SELESAI") || b.jumlah - a.jumlah);
  return (
    <span className="inline-flex flex-col items-center gap-1 align-middle">
      {list.map((x) => (
        <StatusPill key={x.badge.label} tone={x.badge.tone} className={STATUS_PILL}>
          {list.length > 1 ? `${x.jumlah} ${x.badge.label}` : x.badge.label}
        </StatusPill>
      ))}
    </span>
  );
}

/** Persen Finish Good terhadap hasil cutting, satu angka di belakang koma, dibulatkan ke BAWAH supaya "100,0%" hanya muncul kalau benar-benar tercapai.
 *  Tanpa cutting tapi ada FG (hasil rework) = "—". */
function persenFg(finishGood: number, cutting: number): string {
  if (cutting <= 0) return finishGood > 0 ? "—" : "0,0%";
  return (Math.floor((finishGood * 1000) / cutting) / 10).toLocaleString("id-ID", { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + "%";
}

/** Selisih Qty Produksi − Qty Target (Cutting): merah kalau kurang, kuning kalau lebih. */
function Selisih({ finishGood, cutting }: PoProgress) {
  const d = finishGood - cutting;
  return <span className={d < 0 ? "text-danger-fg" : d > 0 ? "text-warning-fg" : "text-text-muted"}>{(d > 0 ? "+" : d < 0 ? "−" : "") + formatPcs(Math.abs(d))}</span>;
}

/** Baris milik 1 PO. PO tunggal = semua baris vendor. PO awal + susulan: warna·lengan miliknya, ditambah hasil di luar rencana (sisa kain / rework) untuk
 *  warna yang ia kerjakan. */
function barisMilikPo<T extends { warna: string; lengan: string }>(rows: T[], po: MaklonPO, mrpDetails: ReturnType<typeof useMrpStore.getState>["mrpDetails"], maklonPOs: MaklonPO[]): T[] {
  const own = poOwnGroupKeys(po, mrpDetails, maklonPOs);
  if (!own) return rows;
  const rencana = new Set((mrpDetailFor(po.mrpId, mrpDetails)?.aduanRows ?? []).filter((a) => a.vendor === po.vendorProduksi).map((a) => a.warna + "|" + a.lengan));
  const warnaSaya = new Set(Array.from(own).map((k) => k.split("|")[0]));
  return rows.filter((r) => own.has(r.warna + "|" + r.lengan) || (!rencana.has(r.warna + "|" + r.lengan) && warnaSaya.has(r.warna)));
}

function FgBar({ value }: { value: PoProgress }) {
  const pct = value.cutting > 0 ? Math.min(100, (value.finishGood / value.cutting) * 100) : 0;
  return (
    <span className="flex items-center justify-end gap-2" title={`Finish Good ${formatPcs(value.finishGood)} dari hasil cutting ${formatPcs(value.cutting)} pcs`}>
      <span className="relative block h-1.5 w-full min-w-[120px] overflow-hidden rounded-full bg-[#EEF0F3]">
        <span className="absolute inset-y-0 left-0 rounded-full bg-success" style={{ width: `${pct}%` }} />
      </span>
      <span className="w-[46px] flex-none text-right font-mono text-[10.5px]">{persenFg(value.finishGood, value.cutting)}</span>
    </span>
  );
}

/** Status PO setelah produksi tuntas. Di Monitoring semuanya ditampilkan SELESAI (owner 2026-12-14: "sampai status selesai saja"). */
const STATUS_SETELAH_PRODUKSI: MaklonPO["status"][] = ["DELIVERY", "INVOICE", "PAID", "FULLY_PAID"];

/** PO selesai kalau produksinya sudah tuntas, atau sudah di-Close di tab Final Produksi vendor. Satu Close berlaku untuk MRP x vendor, jadi PO susulan
 *  ikut dianggap selesai (sama dengan portal vendor). */
function poSelesai(po: MaklonPO, maklonPOs: MaklonPO[]): boolean {
  if (po.approved && po.qty > 0 && STATUS_SETELAH_PRODUKSI.includes(po.status)) return true;
  return maklonPOs.some((x) => x.mrpId === po.mrpId && x.vendorProduksi === po.vendorProduksi && x.closedAt);
}

/** Label status PO dalam bahasa Indonesia untuk modul Produksi (owner 2026-12-19). Hanya tampilan: status yang tersimpan dan badge di modul lain tidak berubah. */
const STATUS_PO_INDONESIA: Record<string, string> = {
  "WAITING APPROVAL": "MENUNGGU PERSETUJUAN",
  "WAITING MATERIAL": "MENUNGGU BAHAN",
  "PARTIAL WAITING MATERIAL": "SEBAGIAN MENUNGGU BAHAN",
  PRODUCTION: "PRODUKSI",
  "PARTIAL PRODUCTION": "SEBAGIAN PRODUKSI",
  DELIVERY: "PENGIRIMAN",
  INVOICE: "TAGIHAN",
  PAID: "DIBAYAR",
  "FULLY PAID": "LUNAS",
};

/** Status PO di Monitoring: berhenti di SELESAI, tidak diteruskan ke tahap tagihan / pembayaran. */
function poStatusBadge(po: MaklonPO, maklonPOs: MaklonPO[], vendorInvoices: ReturnType<typeof useMrpStore.getState>["vendorInvoices"]) {
  if (poSelesai(po, maklonPOs)) return { label: "SELESAI", tone: "success" as const };
  const badge = maklonPoBadgeWithApproval(po, vendorInvoices);
  return { ...badge, label: STATUS_PO_INDONESIA[badge.label] ?? badge.label };
}

function statusFor(finishGood: number, cuttingOrTarget: number, hasStarted: boolean, info: DeadlineInfo, selesai = false): { label: string; tone: "neutral" | "info" | "warning" | "success" | "danger" } {
  // PO sudah selesai: tidak ada lagi yang ditunggu, walau Finish Good-nya kurang dari cutting.
  if (selesai) return { label: "SELESAI", tone: "success" };
  // Grup tanpa cutting dan tanpa target tapi sudah ada Finish Good = hasil rework dari lengan lain; tidak ada yang ditunggu.
  if (cuttingOrTarget === 0 && finishGood > 0) return { label: "SELESAI", tone: "success" };
  if (!info.deadline) return { label: "MENUNGGU BAHAN", tone: "neutral" };
  const done = hasStarted && cuttingOrTarget > 0 && finishGood >= cuttingOrTarget;
  if (done) return { label: "SELESAI", tone: "success" };
  if ((info.daysLeft ?? 0) < 0) return { label: "TERLAMBAT", tone: "danger" };
  if ((info.daysLeft ?? 99) <= 2) return { label: "MENDEKATI DEADLINE", tone: "warning" };
  return { label: "BERJALAN", tone: "info" };
}

function deadlineInfoFor(mrpId: string, vendorProduksi: string, warna: string, invoices: RawMaterialInvoice[]): DeadlineInfo {
  const deadline = targetDoneProduksiForGroup(mrpId, vendorProduksi, warna, invoices);
  const daysLeft = deadline ? Math.round((new Date(deadline + "T00:00:00").getTime() - new Date(new Date().toDateString()).getTime()) / 86400000) : null;
  return { deadline, daysLeft };
}

/** Susun baris export Excel (lib/mrp/exportMonitoringProduksiExcel.ts) dari PO vendor -- angka memakai fungsi turunan yang sama
 *  dengan tampilan layar, jadi Excel selalu sama dengan yang terlihat. */
function buildExportGroups(
  pos: MaklonPO[],
  mrpDetails: ReturnType<typeof useMrpStore.getState>["mrpDetails"],
  batches: ReturnType<typeof useMrpStore.getState>["productionBatches"],
  results: ReturnType<typeof useMrpStore.getState>["productionResults"],
  invoices: RawMaterialInvoice[]
): MonitoringExportGroup[] {
  const out: MonitoringExportGroup[] = [];
  const maklonPOs = useMrpStore.getState().maklonPOs;
  for (const po of pos) {
    const rows = barisMilikPo(vendorItemSizeProgress(po.mrpId, po.vendorProduksi, mrpDetails, batches, results, { semuaHasil: true }), po, mrpDetails, maklonPOs);
    const byGroup = new Map<string, typeof rows>();
    for (const r of rows) {
      const key = r.warna + "|" + r.lengan;
      if (!byGroup.has(key)) byGroup.set(key, []);
      byGroup.get(key)!.push(r);
    }
    const aduanRows = mrpDetailFor(po.mrpId, mrpDetails)?.aduanRows ?? [];
    for (const groupRows of byGroup.values()) {
      const { warna, lengan } = groupRows[0];
      const rolls: MonitoringExportRoll[] = batches
        .filter((b) => b.mrpId === po.mrpId && b.vendorProduksi === po.vendorProduksi && b.warna === warna && b.lengan === lengan)
        .map((b) => {
          const raw = findRawMaterialRollForBatch(b, invoices);
          const sum = (q?: Record<string, number>) => (q ? Object.values(q).reduce((a, c) => a + c, 0) : 0);
          return {
            codeRoll: b.codeRoll ?? b.kode,
            aduanKode: b.kode,
            status: b.closedAt ? "Selesai" : b.cuttingAt ? "Cutting" : "Resting",
            restingAt: b.restingAt ? b.restingAt.slice(0, 10) : "",
            grossKg: raw ? raw.grossKg : null,
            netKg: raw ? raw.netKg : null,
            gramasi: b.gramasi || 0,
            setting: b.setting?.trim() ?? "",
            target: sum(targetSizesForBatch(b, aduanRows)),
            cutting: b.cuttingAt && b.sizeQty ? sum(b.sizeQty) : null,
            finishGood: b.fgSizeQty ? sum(b.fgSizeQty) : null,
            shiftNote: (b.sizeShifts ?? []).map((sh) => `${sh.qty} pcs ${sh.from} → ${sh.to}`).join("; "),
          };
        });
      const s = groupRows.reduce((a, r) => ({ target: a.target + r.target, cutting: a.cutting + r.cutting, finishGood: a.finishGood + r.finishGood }), { target: 0, cutting: 0, finishGood: 0 });
      const info = deadlineInfoFor(po.mrpId, po.vendorProduksi, warna, invoices);
      out.push({
        mrpId: po.mrpId,
        vendor: VENDOR_PRODUKSI[po.vendorProduksi]?.name ?? po.vendorProduksi,
        warna,
        lengan,
        deadline: info.deadline ?? "",
        daysLeft: info.daysLeft,
        status: statusFor(s.finishGood, s.cutting > 0 ? s.cutting : s.target, s.cutting > 0, info, poSelesai(po, maklonPOs)).label,
        rollReceived: completedRollCountForColor(po.mrpId, po.vendorProduksi, warna, lengan as Lengan, batches),
        rollTotal: totalRollCountForColor(po.mrpId, po.vendorProduksi, warna, lengan as Lengan, invoices, batches),
        yieldCuttingPct: cuttingYieldForGroup(po.mrpId, po.vendorProduksi, warna, lengan as Lengan, mrpDetails, batches).yieldPct,
        shiftNote: sizeShiftsForGroup(po.mrpId, po.vendorProduksi, warna, lengan as Lengan, batches)
          .map((sh) => `${sh.codeRoll}: ${sh.qty} pcs ${sh.from} → ${sh.to}`)
          .join("; "),
        sizes: groupRows.map((r) => ({ size: r.size, target: r.target, cutting: r.cutting, finishGood: r.finishGood, reject: r.reject, rework: r.rework })),
        rolls,
      });
    }
  }
  return out;
}

function ExportExcelButton({ pos, fileName, label = "⤓ Download Excel" }: { pos: MaklonPO[]; fileName: string; label?: string }) {
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const productionBatches = useMrpStore((s) => s.productionBatches);
  const productionResults = useMrpStore((s) => s.productionResults);
  const invoices = useMrpStore((s) => s.invoices);
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      disabled={busy || pos.length === 0}
      onClick={async () => {
        setBusy(true);
        try {
          await exportMonitoringProduksiExcel(buildExportGroups(pos, mrpDetails, productionBatches, productionResults, invoices), fileName);
        } finally {
          setBusy(false);
        }
      }}
      className="rounded-md border border-[#CBD5DF] bg-white px-2.5 py-[6px] font-sans text-[11.5px] font-semibold text-action-primary disabled:opacity-50"
    >
      {busy ? "Menyiapkan…" : label}
    </button>
  );
}

type RollDetail = { id: string; codeRoll: string; gramasi: number; setting: string; restingAt: string; status: string };

/** Daftar roll (batch) 1 warna·lengan satu vendor di 1 MRP dengan gramasi (gsm) dan Setting kain yang diisi vendor saat Resting. Gramasi 0 / setting kosong = belum diisi. */
function rollDetailsForGroup(batches: ReturnType<typeof useMrpStore.getState>["productionBatches"], mrpId: string, vendor: string, warna: string, lengan: string): RollDetail[] {
  return batches
    .filter((b) => b.mrpId === mrpId && b.vendorProduksi === vendor && b.warna === warna && b.lengan === lengan)
    .map((b) => ({
      id: b.id,
      codeRoll: b.codeRoll ?? b.kode,
      gramasi: b.gramasi || 0,
      setting: b.setting?.trim() ?? "",
      restingAt: b.restingAt,
      status: b.closedAt ? "Selesai" : b.cuttingAt ? "Cutting" : "Resting",
    }))
    .sort((a, b) => a.codeRoll.localeCompare(b.codeRoll, undefined, { numeric: true }));
}

/** Popup daftar roll satu warna·lengan: code roll, gramasi, setting, mulai resting, dan status. */
function RollDetailModal({ title, rolls, onClose }: { title: string; rolls: RollDetail[]; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const tone = (st: string) => (st === "Selesai" ? "success" : st === "Cutting" ? "info" : "neutral");
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B131B]/45 p-4" onClick={onClose}>
      <div className="flex max-h-[80vh] w-full max-w-[720px] flex-col overflow-hidden rounded-lg bg-white shadow-[0_8px_24px_rgba(11,19,27,.25)]" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3 border-b border-border-subtle px-5 py-3.5">
          <div>
            <div className="font-sans text-[14px] font-semibold text-text-primary">Detail roll</div>
            <div className="mt-0.5 font-sans text-[11.5px] text-text-muted">{title} · {rolls.length} roll</div>
          </div>
          <button onClick={onClose} className="rounded-md border border-[#CBD5DF] bg-white px-3 py-[6px] font-sans text-xs font-semibold text-action-primary">
            Tutup
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <table className="w-full border-collapse font-sans text-[11.5px]">
            <thead className="sticky top-0 bg-info-bg text-[10.5px] font-medium uppercase tracking-wider text-info-fg">
              <tr>
                <th className="px-4 py-2 text-left">No.</th>
                <th className="px-3 py-2 text-left">Code roll</th>
                <th className="px-3 py-2 text-right">Gramasi (gsm)</th>
                <th className="px-3 py-2 text-left">Setting</th>
                <th className="px-3 py-2 text-left">Mulai resting</th>
                <th className="px-3 py-2 text-center">Status</th>
              </tr>
            </thead>
            <tbody>
              {rolls.map((r, i) => (
                <tr key={r.id} className="border-t border-[#EEF1F4]">
                  <td className="px-4 py-2 font-mono text-text-muted">{i + 1}</td>
                  <td className="px-3 py-2 font-mono font-medium">{r.codeRoll}</td>
                  <td className="px-3 py-2 text-right font-mono">{r.gramasi > 0 ? r.gramasi.toLocaleString("id-ID", { maximumFractionDigits: 2 }) : <span className="text-text-muted">—</span>}</td>
                  <td className="px-3 py-2">{r.setting || <span className="text-text-muted">—</span>}</td>
                  <td className="px-3 py-2 font-mono text-text-muted">{r.restingAt ? formatDate(r.restingAt.slice(0, 10)) : "—"}</td>
                  <td className="px-3 py-2 text-center">
                    <StatusPill tone={tone(r.status)}>{r.status}</StatusPill>
                  </td>
                </tr>
              ))}
              {rolls.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-text-muted">Belum ada roll yang di-resting.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

/** Tiga kartu ringkasan di atas tabel panel vendor (owner 2026-12-19): angka utama (total produksi / total roll), jumlah warna, dan jumlah kategori. */
function KartuRingkasan({ utamaLabel, utama, utamaSub, jumlahWarna, kategori }: { utamaLabel: string; utama: string; utamaSub: string; jumlahWarna: number; kategori: string[] }) {
  return (
    <div className="grid grid-cols-3 gap-3 max-md:grid-cols-1">
      <KpiCard label={utamaLabel} value={utama} sub={utamaSub} accent="teal" icon={Factory} />
      <KpiCard label="Jumlah Warna" value={jumlahWarna} sub="warna berbeda di PO ini" accent="purple" icon={Palette} />
      <KpiCard label="Jumlah Kategori" value={kategori.length} sub={kategori.length > 0 ? kategori.join(" · ") : "—"} accent="orange" icon={Layers} />
    </div>
  );
}

function MaklonPoItemProgress({ po }: { po: MaklonPO }) {
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const productionBatches = useMrpStore((s) => s.productionBatches);
  const productionResults = useMrpStore((s) => s.productionResults);
  const invoices = useMrpStore((s) => s.invoices);
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set());
  const [rollDetailKey, setRollDetailKey] = useState<string | null>(null);

  const maklonPOs = useMrpStore((s) => s.maklonPOs);
  // PO awal + susulan satu vendor: tiap PO hanya menampilkan warna·lengan miliknya (bukan semua warna vendor di MRP itu).
  const rows = barisMilikPo(vendorItemSizeProgress(po.mrpId, po.vendorProduksi, mrpDetails, productionBatches, productionResults, { semuaHasil: true }), po, mrpDetails, maklonPOs);

  const groups = new Map<string, { warna: string; lengan: string; rows: typeof rows }>();
  for (const r of rows) {
    const key = r.warna + "|" + r.lengan;
    if (!groups.has(key)) groups.set(key, { warna: r.warna, lengan: r.lengan, rows: [] });
    groups.get(key)!.rows.push(r);
  }

  // Baris Total tabel: jumlah semua warna · lengan yang tampil.
  const totals = Array.from(groups.values()).reduce(
    (a, g) => {
      const x = g.rows.reduce(
        (n, r) => ({ target: n.target + r.target, cutting: n.cutting + r.cutting, finishGood: n.finishGood + r.finishGood, reject: n.reject + r.reject, rework: n.rework + r.rework }),
        { target: 0, cutting: 0, finishGood: 0, reject: 0, rework: 0 }
      );
      return {
        target: a.target + x.target,
        cutting: a.cutting + x.cutting,
        finishGood: a.finishGood + x.finishGood,
        reject: a.reject + x.reject,
        rework: a.rework + x.rework,
        rollReceived: a.rollReceived + completedRollCountForColor(po.mrpId, po.vendorProduksi, g.warna, g.lengan as Lengan, productionBatches),
        rollTotal: a.rollTotal + totalRollCountForColor(po.mrpId, po.vendorProduksi, g.warna, g.lengan as Lengan, invoices, productionBatches),
      };
    },
    { target: 0, cutting: 0, finishGood: 0, reject: 0, rework: 0, rollReceived: 0, rollTotal: 0 }
  );

  const jumlahWarna = new Set(Array.from(groups.values()).map((g) => g.warna)).size;
  const kategoriList = Array.from(new Set(Array.from(groups.values()).map((g) => itemKategoriLabel(po.mrpId, g.warna, g.lengan as Lengan, mrpDetails)))).sort((a, b) => a.localeCompare(b, "id"));

  function toggle(key: string) {
    setOpenGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  return (
    <div className="flex flex-col gap-3">
      <KartuRingkasan
        utamaLabel="Total Produksi"
        utama={`${formatPcs(totals.finishGood)} pcs`}
        utamaSub={`Finish Good dari hasil cutting ${formatPcs(totals.cutting)} pcs (${persenFg(totals.finishGood, totals.cutting)})`}
        jumlahWarna={jumlahWarna}
        kategori={kategoriList}
      />
      <div className={TB.scroll}>
      {rows.length === 0 ? (
        <div className="px-3 py-2 font-sans text-[11.5px] text-text-muted">Belum ada rencana Aduan Pola untuk vendor ini di PO tsb.</div>
      ) : (
        // Item 2026-09-18 (owner: "samakan panjang bar & posisi semua kolom, hilangkan teks
        // deskripsi, ganti jadi header tabel"): <table> HTML asli dipakai di sini (bukan grid/flex
        // per baris) -- tabel SELALU menyamakan lebar tiap kolom di SELURUH baris secara alami
        // (itu cara kerja dasar <table>), jadi bar & posisi angka pasti sejajar tanpa perlu
        // trik CSS, dan nama item (kolom "Warna/Lengan") tidak pernah terpotong karena kolomnya
        // ikut melebar ke konten terpanjang. Header kolom yang sebelumnya teks deskripsi biasa
        // sekarang jadi <thead> beneran.
        <table className={TB.table}>
          <thead>
            <tr className={TB.head}>
              <th className={TB.th + " w-6"}></th>
              <th className={TB.th + " text-left"}>Warna / Lengan</th>
              <th className={TB.th + " text-left"}>Kategori</th>
              <th className={TB.th + " text-left"}>Deadline</th>
              <th className={TB.th + " text-left"}>Sisa Waktu</th>
              <th className={TB.th + " w-full text-left"}>Progres FG (dari hasil cutting aktual)</th>
              <th className={TB.th + " text-right"}>Qty PO</th>
              <th className={TB.th + " text-right"} title="Hasil cutting aktual">Qty Target (Cutting)</th>
              <th className={TB.th + " text-right"} title="Finish Good">Qty Produksi</th>
              <th className={TB.th + " text-right"} title="Qty Produksi − Qty Target">Selisih</th>
              <th className={TB.th + " text-right"}>Material (Roll)</th>
              <th className={TB.th + " text-right"}>Yield Cutting</th>
              <th className={TB.th + " text-left"}>Reject / Rework</th>
              <th className={TB.th + " text-right"}>Yield FG</th>
              <th className={TB.th + " text-center"}>Status</th>
              <th className={TB.th}></th>
            </tr>
          </thead>
          <tbody>
            {Array.from(groups.values()).map((g) => {
              const key = g.warna + "|" + g.lengan;
              const open = openGroups.has(key);
              const s = g.rows.reduce(
                (a, r) => ({ target: a.target + r.target, cutting: a.cutting + r.cutting, finishGood: a.finishGood + r.finishGood, reject: a.reject + r.reject, rework: a.rework + r.rework }),
                { target: 0, cutting: 0, finishGood: 0, reject: 0, rework: 0 }
              );
              const denom = s.cutting > 0 ? s.cutting : s.target;
              const rollReceived = completedRollCountForColor(po.mrpId, po.vendorProduksi, g.warna, g.lengan as Lengan, productionBatches);
              const rollTotal = totalRollCountForColor(po.mrpId, po.vendorProduksi, g.warna, g.lengan as Lengan, invoices, productionBatches);
              const shifts = sizeShiftsForGroup(po.mrpId, po.vendorProduksi, g.warna, g.lengan as Lengan, productionBatches);
              const cut = cuttingYieldForGroup(po.mrpId, po.vendorProduksi, g.warna, g.lengan as Lengan, mrpDetails, productionBatches);
              const info = deadlineInfoFor(po.mrpId, po.vendorProduksi, g.warna, invoices);
              const status = statusFor(s.finishGood, denom, s.cutting > 0, info, poSelesai(po, maklonPOs));
              return (
                <Fragment key={key}>
                  <tr onClick={() => toggle(key)} className="cursor-pointer hover:bg-[#F6F9FC]">
                    <td className={TB.td + " text-text-muted"}>{open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</td>
                    <td className={TB.td + " whitespace-nowrap font-medium"}>
                      {g.warna} · {g.lengan}
                      {shifts.length > 0 && (
                        <span title="Ada sisa kain yang dialihkan ke size lain -- buka baris untuk detail" className="ml-1.5 rounded bg-info-bg px-1.5 py-0.5 font-sans text-[9.5px] font-semibold text-info-fg">
                          ALIH SIZE
                        </span>
                      )}
                    </td>
                    <td className={TB.td + " whitespace-nowrap text-[10.5px]"}>{itemKategoriLabel(po.mrpId, g.warna, g.lengan as Lengan, mrpDetails)}</td>
                    <td className={TB.td + " whitespace-nowrap font-mono text-[10.5px]"}>{info.deadline ? formatDate(info.deadline) : "—"}</td>
                    <td className={TB.td + " whitespace-nowrap font-mono text-[10.5px]"}>
                      {info.daysLeft != null ? (info.daysLeft < 0 ? `${-info.daysLeft} hari lewat` : `${info.daysLeft} hari lagi`) : "—"}
                    </td>
                    <td className={TB.td + " w-full"}>
                      <FgBar value={{ finishGood: s.finishGood, cutting: s.cutting }} />
                    </td>
                    <td className={TB.td + " whitespace-nowrap text-right font-mono text-[11px]"}>{formatPcs(s.target)}</td>
                    <td className={TB.td + " whitespace-nowrap text-right font-mono text-[11px]"}>{formatPcs(s.cutting)}</td>
                    <td className={TB.td + " whitespace-nowrap text-right font-mono text-[11px]"}>{formatPcs(s.finishGood)}</td>
                    <td className={TB.td + " whitespace-nowrap text-right font-mono text-[11px] font-semibold"}>
                      <Selisih finishGood={s.finishGood} cutting={s.cutting} />
                    </td>
                    <td className={TB.td + " whitespace-nowrap text-right font-mono text-[11px]"}>
                      {rollTotal > 0 ? `${rollReceived}/${rollTotal}` : "—"}
                    </td>
                    <td
                      className={TB.td + " whitespace-nowrap text-right font-mono text-[11px] font-semibold " + (cut.yieldPct == null ? "text-text-muted" : cut.yieldPct < YIELD_ALERT_THRESHOLD_PCT ? "text-warning-fg" : "text-success-fg")}
                      title="Yield cutting = hasil aktual / target rencana, hanya dari roll yang sudah dicutting & diisi hasilnya (sama dengan Yield Alert)"
                    >
                      {cut.yieldPct == null ? "—" : `${cut.yieldPct.toFixed(1)}%`}
                    </td>
                    <td className={TB.td + " whitespace-nowrap text-[10px]"}>
                      {s.reject > 0 && <span className="text-danger-fg">−{formatPcs(s.reject)} reject</span>}
                      {s.reject > 0 && s.rework > 0 && " · "}
                      {s.rework > 0 && <span className="text-warning-fg">{formatPcs(s.rework)} rework</span>}
                    </td>
                    <td className={TB.td + " whitespace-nowrap text-right font-mono text-[11px] font-semibold"}>{persenFg(s.finishGood, s.cutting)}</td>
                    <td className={TB.td + " whitespace-nowrap text-center"}>
                      <StatusPill tone={status.tone} className="flex-none">
                        {status.label}
                      </StatusPill>
                    </td>
                    <td className={TB.td + " whitespace-nowrap text-right"}>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setRollDetailKey(key);
                        }}
                        className="rounded border border-[#CBD5DF] bg-white px-2 py-0.5 font-sans text-[10px] font-semibold text-action-primary hover:bg-[#F2F5F8]"
                        title="Lihat gramasi dan setting per roll"
                      >
                        Detail roll
                      </button>
                    </td>
                  </tr>
                  {open && (
                    <tr className="bg-[#FAFBFC]">
                      <td colSpan={16} className={TB.td + " pl-9"}>
                        {shifts.length > 0 && (
                          <div className="mb-2 flex flex-col gap-0.5 font-sans text-[11px] text-[#31414F]">
                            <span className="text-[10px] font-medium uppercase tracking-wider text-text-muted">Alih size (sisa kain)</span>
                            {shifts.map((sh, i) => (
                              <span key={i}>
                                <span className="font-mono font-semibold">{sh.codeRoll}</span> · {formatPcs(sh.qty)} pcs {sh.from} → {sh.to} <span className="text-text-muted">(sisa kain, bukan rework)</span>
                              </span>
                            ))}
                          </div>
                        )}
                        <div className="flex flex-wrap gap-1.5">
                          {g.rows.map((r) => {
                            const sizeDenom = r.cutting > 0 ? r.cutting : r.target;
                            return (
                              <span
                                key={r.size}
                                title={`${r.target === 0 ? "Di luar rencana · " : ""}Target ${r.target} · Cutting ${r.cutting} · FG ${r.finishGood}${r.reject ? ` · Reject ${r.reject}` : ""}${r.rework ? ` · Rework ${r.rework}` : ""}`}
                                className="rounded border border-[#E4E9EE] bg-white px-2 py-1 font-mono text-[10.5px] text-[#31414F]"
                              >
                                <span className="font-semibold">{r.size}</span> {formatPcs(r.finishGood)}/{formatPcs(sizeDenom)}
                                {r.reject > 0 && <span className="text-danger-fg"> −{r.reject}</span>}
                                {r.rework > 0 && <span className="text-warning-fg"> +{r.rework}rw</span>}
                              </span>
                            );
                          })}
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
          <tfoot>
            <tr className={TB.foot}>
              <td className={TB.tf} />
              <td className={TB.tf}>Total</td>
              <td className={TB.tf} />
              <td className={TB.tf} />
              <td className={TB.tf} />
              <td className={TB.tf}>
                <FgBar value={totals} />
              </td>
              <td className={TB.tf + " text-right font-mono"}>{formatPcs(totals.target)}</td>
              <td className={TB.tf + " text-right font-mono"}>{formatPcs(totals.cutting)}</td>
              <td className={TB.tf + " text-right font-mono"}>{formatPcs(totals.finishGood)}</td>
              <td className={TB.tf + " text-right font-mono"}>
                <Selisih finishGood={totals.finishGood} cutting={totals.cutting} />
              </td>
              <td className={TB.tf + " text-right font-mono"}>{totals.rollTotal > 0 ? `${totals.rollReceived}/${totals.rollTotal}` : "—"}</td>
              <td className={TB.tf} />
              <td className={TB.tf + " text-[10px]"}>
                {totals.reject > 0 && <span className="text-danger-fg">−{formatPcs(totals.reject)} reject</span>}
                {totals.reject > 0 && totals.rework > 0 && " · "}
                {totals.rework > 0 && <span className="text-warning-fg">{formatPcs(totals.rework)} rework</span>}
              </td>
              <td className={TB.tf + " text-right font-mono"}>{persenFg(totals.finishGood, totals.cutting)}</td>
              <td className={TB.tf} />
              <td className={TB.tf} />
            </tr>
          </tfoot>
        </table>
      )}
      </div>
      {rollDetailKey && (
        <RollDetailModal
          title={`${rollDetailKey.replace("|", " · ")} · ${VENDOR_PRODUKSI[po.vendorProduksi]?.name ?? po.vendorProduksi} · ${po.mrpId}`}
          rolls={rollDetailsForGroup(productionBatches, po.mrpId, po.vendorProduksi, rollDetailKey.split("|")[0], rollDetailKey.split("|")[1])}
          onClose={() => setRollDetailKey(null)}
        />
      )}
    </div>
  );
}

type MaterialRow = {
  warna: string;
  lengan: Lengan;
  rollMrp: number;
  rollTiba: number;
  belumTiba: number;
  masukProduksi: number;
  sudahCutting: number;
  sisa: number;
  yieldPct: number | null;
};

const formatRoll = (n: number) => n.toLocaleString("id-ID", { maximumFractionDigits: 2 });

/** Alasan selisih Qty MRP dengan hasil cutting, per warna · lengan: bahan belum tiba, sudah tiba tapi belum diresting, masih resting, atau hasil cutting rendah. */
function alasanMaterial(r: MaterialRow): { label: string; tone: "warning" | "info" | "danger" | "success" | "neutral" }[] {
  if (r.rollMrp === 0 && r.rollTiba === 0 && r.masukProduksi === 0) return [{ label: "Di luar rencana", tone: "neutral" }];
  const out: ReturnType<typeof alasanMaterial> = [];
  if (r.belumTiba > 0) out.push({ label: `${formatRoll(r.belumTiba)} roll belum tiba`, tone: "warning" });
  if (r.sisa > 0) out.push({ label: `${formatRoll(r.sisa)} roll belum diresting`, tone: "info" });
  if (r.masukProduksi - r.sudahCutting > 0) out.push({ label: `${formatRoll(r.masukProduksi - r.sudahCutting)} roll masih resting`, tone: "info" });
  if (r.yieldPct != null && r.yieldPct < YIELD_ALERT_THRESHOLD_PCT) out.push({ label: `Hasil cutting rendah ${r.yieldPct.toFixed(1).replace(".", ",")}%`, tone: "danger" });
  return out.length > 0 ? out : [{ label: "Lengkap", tone: "success" }];
}

/** Sub-halaman "Material per Warna" di panel vendor (owner 2026-12-14): roll rencana MRP, roll yang sudah tiba (Good Receive), roll yang masuk produksi
 *  (resting / cutting) per warna · lengan, supaya terlihat apakah selisih terjadi karena bahan belum tiba atau karena hasil cutting. */
function MaterialPerWarna({ po }: { po: MaklonPO }) {
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const productionBatches = useMrpStore((s) => s.productionBatches);
  const invoices = useMrpStore((s) => s.invoices);
  const maklonPOs = useMrpStore((s) => s.maklonPOs);
  const planned = mrpPlannedGroupsForVendor(po.mrpId, po.vendorProduksi, mrpDetails);
  const received = receivedNotYetProducedRows(po.vendorProduksi, invoices, productionBatches).filter((r) => r.mrpId === po.mrpId);
  const batches = productionBatches.filter((b) => b.mrpId === po.mrpId && b.vendorProduksi === po.vendorProduksi);

  const keys = new Map<string, { warna: string; lengan: Lengan }>();
  for (const g of [...planned, ...received, ...batches]) keys.set(g.warna + "|" + g.lengan, { warna: g.warna, lengan: g.lengan });

  const rows: MaterialRow[] = barisMilikPo(Array.from(keys.values()), po, mrpDetails, maklonPOs)
    .map(({ warna, lengan }) => {
      const plan = planned.find((g) => g.warna === warna && g.lengan === lengan);
      const gr = received.find((g) => g.warna === warna && g.lengan === lengan);
      const mine = batches.filter((b) => b.warna === warna && b.lengan === lengan);
      const rollMrp = plan?.plannedRoll ?? 0;
      // Roll yang dipakai aduan lengan lain di warna yang sama ikut pindah ke lengan itu (sama dengan peringatan "Selesai Produksi" di vendor).
      const rollTiba = Math.max(0, (gr?.received ?? 0) + crossLenganRollShift(po.mrpId, po.vendorProduksi, warna, lengan, invoices, productionBatches));
      return {
        warna,
        lengan,
        rollMrp,
        rollTiba,
        belumTiba: Math.max(0, rollMrp - rollTiba),
        masukProduksi: mine.reduce((a, b) => a + b.qtyRoll, 0),
        sudahCutting: mine.filter((b) => b.cuttingAt).reduce((a, b) => a + b.qtyRoll, 0),
        sisa: Math.max(0, gr?.remaining ?? 0),
        yieldPct: cuttingYieldForGroup(po.mrpId, po.vendorProduksi, warna, lengan, mrpDetails, productionBatches).yieldPct,
      };
    })
    .sort((a, b) => a.warna.localeCompare(b.warna) || a.lengan.localeCompare(b.lengan));

  const sum = (f: (r: MaterialRow) => number) => rows.reduce((a, r) => a + f(r), 0);
  const num = TB.td + " whitespace-nowrap text-center font-mono";
  const numTotal = TB.tf + " text-center font-mono";
  const jumlahWarna = new Set(rows.map((r) => r.warna)).size;
  const kategoriList = Array.from(new Set(rows.map((r) => itemKategoriLabel(po.mrpId, r.warna, r.lengan, mrpDetails)))).sort((a, b) => a.localeCompare(b, "id"));
  return (
    <div className="flex flex-col gap-3">
      <KartuRingkasan
        utamaLabel="Total Roll"
        utama={`${formatRoll(sum((r) => r.rollMrp))} roll`}
        utamaSub={`${formatRoll(sum((r) => r.rollTiba))} tiba · ${formatRoll(sum((r) => r.masukProduksi))} masuk produksi`}
        jumlahWarna={jumlahWarna}
        kategori={kategoriList}
      />
      <div className={TB.scroll}>
      {rows.length === 0 ? (
        <div className="px-3 py-2 font-sans text-[11.5px] text-text-muted">Belum ada rencana Aduan Pola untuk vendor ini di PO tsb.</div>
      ) : (
        <table className={TB.table}>
          <thead>
            <tr className={TB.head}>
              <th className={TB.th + " text-left"}>Warna / Lengan</th>
              <th className={TB.th + " text-center"} title="Roll rencana PO (Aduan Pola)">Roll PO</th>
              <th className={TB.th + " text-center"} title="Sudah diterima vendor (Good Receive)">Roll Tiba</th>
              <th className={TB.th + " text-center"} title="Roll PO − Roll Tiba">Belum Tiba</th>
              <th className={TB.th + " text-center"} title="Sudah diresting atau dicutting">Masuk Produksi</th>
              <th className={TB.th + " text-center"}>Sudah Cutting</th>
              <th className={TB.th + " text-center"} title="Sudah tiba tapi belum diresting">Belum Diproduksi</th>
              <th className={TB.th + " text-center"}>Keterangan</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.warna + "|" + r.lengan}>
                <td className={TB.td + " whitespace-nowrap font-medium"}>
                  {r.warna} · {r.lengan}
                </td>
                <td className={num}>{formatRoll(r.rollMrp)}</td>
                <td className={num}>{formatRoll(r.rollTiba)}</td>
                <td className={num + (r.belumTiba > 0 ? " font-semibold text-danger-fg" : " text-text-muted")}>{formatRoll(r.belumTiba)}</td>
                <td className={num}>{formatRoll(r.masukProduksi)}</td>
                <td className={num}>{formatRoll(r.sudahCutting)}</td>
                <td className={num + (r.sisa > 0 ? " font-semibold text-warning-fg" : " text-text-muted")}>{formatRoll(r.sisa)}</td>
                <td className={TB.td + " whitespace-nowrap text-center"}>
                  <span className="inline-flex flex-col items-center gap-1 align-middle">
                    {alasanMaterial(r).map((a) => (
                      <StatusPill key={a.label} tone={a.tone} className="w-[170px] justify-center whitespace-nowrap border border-current/40">
                        {a.label}
                      </StatusPill>
                    ))}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className={TB.foot}>
              <td className={TB.tf}>Total</td>
              <td className={numTotal}>{formatRoll(sum((r) => r.rollMrp))}</td>
              <td className={numTotal}>{formatRoll(sum((r) => r.rollTiba))}</td>
              <td className={numTotal}>{formatRoll(sum((r) => r.belumTiba))}</td>
              <td className={numTotal}>{formatRoll(sum((r) => r.masukProduksi))}</td>
              <td className={numTotal}>{formatRoll(sum((r) => r.sudahCutting))}</td>
              <td className={numTotal}>{formatRoll(sum((r) => r.sisa))}</td>
              <td className={TB.tf} />
            </tr>
          </tfoot>
        </table>
      )}
      </div>
    </div>
  );
}

type MrpGroup = { mrpId: string; vendorPOs: MaklonPO[] };

/** Satu baris = satu item (warna · lengan) di satu PO vendor, untuk daftar "Per Item": bisa dicari, diurutkan, dan difilter (No. Order, MRP, vendor, kategori, lengan, status). */
type ItemRow = {
  key: string;
  poId: string;
  /** No. Invoice Supplier (nomor dari supplier) invoice bahan MRP + vendor ini yang memuat warna·lengan itu; ini yang tampil sebagai "No. Order" (owner 2026-11-19). */
  invoiceNos: string[];
  mrpId: string;
  vendorKey: string;
  vendorName: string;
  kategori: string;
  warna: string;
  lengan: Lengan;
  sizes: ReturnType<typeof vendorItemSizeProgress>;
  target: number;
  cutting: number;
  finishGood: number;
  reject: number;
  rework: number;
  rollReceived: number;
  rollTotal: number;
  yieldPct: number | null;
  info: DeadlineInfo;
  status: { label: string; tone: "neutral" | "info" | "warning" | "success" | "danger" };
};

function ItemListView({ pos }: { pos: MaklonPO[] }) {
  const maklonPOs = useMrpStore((s) => s.maklonPOs);
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const productionBatches = useMrpStore((s) => s.productionBatches);
  const productionResults = useMrpStore((s) => s.productionResults);
  const invoices = useMrpStore((s) => s.invoices);
  const [rollDetail, setRollDetail] = useState<ItemRow | null>(null);

  const rows = useMemo(() => {
    const out: ItemRow[] = [];
    const sizesCache = new Map<string, ReturnType<typeof vendorItemSizeProgress>>();
    // Indeks sekali: mrp|vendor|warna|lengan -> nomor invoice supplier (tanpa duplikat, urut).
    const invoiceNosOf = new Map<string, Set<string>>();
    for (const inv of invoices) {
      const no = (inv.noInvoiceVendor ?? "").trim();
      if (!no) continue;
      for (const c of inv.colorEntries) {
        const k = inv.mrpId + "|" + inv.destinationVendor + "|" + c.warna + "|" + c.lengan;
        const set = invoiceNosOf.get(k) ?? new Set<string>();
        set.add(no);
        invoiceNosOf.set(k, set);
      }
    }
    for (const po of pos) {
      const ck = po.mrpId + "|" + po.vendorProduksi;
      if (!sizesCache.has(ck)) sizesCache.set(ck, vendorItemSizeProgress(po.mrpId, po.vendorProduksi, mrpDetails, productionBatches, productionResults, { semuaHasil: true }));
      const byGroup = new Map<string, ReturnType<typeof vendorItemSizeProgress>>();
      for (const r of barisMilikPo(sizesCache.get(ck)!, po, mrpDetails, maklonPOs)) {
        const gk = r.warna + "|" + r.lengan;
        if (!byGroup.has(gk)) byGroup.set(gk, []);
        byGroup.get(gk)!.push(r);
      }
      for (const [gk, groupRows] of byGroup) {
        const { warna, lengan } = groupRows[0];
        const s = groupRows.reduce(
          (a, r) => ({ target: a.target + r.target, cutting: a.cutting + r.cutting, finishGood: a.finishGood + r.finishGood, reject: a.reject + r.reject, rework: a.rework + r.rework }),
          { target: 0, cutting: 0, finishGood: 0, reject: 0, rework: 0 }
        );
        const info = deadlineInfoFor(po.mrpId, po.vendorProduksi, warna, invoices);
        out.push({
          key: po.id + "|" + gk,
          poId: po.id,
          invoiceNos: Array.from(invoiceNosOf.get(po.mrpId + "|" + po.vendorProduksi + "|" + warna + "|" + lengan) ?? []).sort((a, b) => a.localeCompare(b, "id", { numeric: true })),
          mrpId: po.mrpId,
          vendorKey: po.vendorProduksi,
          vendorName: VENDOR_PRODUKSI[po.vendorProduksi]?.name ?? po.vendorProduksi,
          kategori: itemKategoriLabel(po.mrpId, warna, lengan as Lengan, mrpDetails),
          warna,
          lengan: lengan as Lengan,
          sizes: groupRows,
          ...s,
          rollReceived: completedRollCountForColor(po.mrpId, po.vendorProduksi, warna, lengan as Lengan, productionBatches),
          rollTotal: totalRollCountForColor(po.mrpId, po.vendorProduksi, warna, lengan as Lengan, invoices, productionBatches),
          yieldPct: cuttingYieldForGroup(po.mrpId, po.vendorProduksi, warna, lengan as Lengan, mrpDetails, productionBatches).yieldPct,
          info,
          status: statusFor(s.finishGood, s.cutting > 0 ? s.cutting : s.target, s.cutting > 0, info, poSelesai(po, maklonPOs)),
        });
      }
    }
    return out;
  }, [pos, maklonPOs, mrpDetails, productionBatches, productionResults, invoices]);

  const fgPct = (r: ItemRow) => (r.cutting > 0 ? Math.min(100, (r.finishGood / r.cutting) * 100) : 0);
  const columns: ColumnDef<ItemRow>[] = [
    {
      // No. Order = No. Invoice Supplier invoice bahan warna·lengan ini (bisa lebih dari satu kalau bahannya datang dari beberapa invoice). Nomor PO produksi tetap ada di pencarian.
      key: "po",
      label: "No. Order",
      default: true,
      sortValue: (r) => r.invoiceNos.join(", "),
      render: (r) =>
        r.invoiceNos.length === 0 ? (
          <span className="text-text-muted">—</span>
        ) : (
          <span className="inline-block max-w-[240px] truncate align-bottom font-mono" title={"No. Invoice Supplier: " + r.invoiceNos.join(", ") + " · PO " + r.poId}>
            {r.invoiceNos.join(", ")}
          </span>
        ),
    },
    { key: "vendor", label: "Vendor", default: true, sortValue: (r) => r.vendorName, render: (r) => r.vendorName },
    { key: "kategori", label: "Kategori", default: true, sortValue: (r) => r.kategori, render: (r) => r.kategori },
    { key: "warna", label: "Warna", default: true, sortValue: (r) => r.warna, render: (r) => <span className="font-medium">{r.warna}</span> },
    { key: "lengan", label: "Lengan", default: true, sortValue: (r) => r.lengan, render: (r) => r.lengan },
    { key: "target", label: "Qty PO", default: true, align: "right", sortValue: (r) => r.target, render: (r) => <span className="font-mono">{formatPcs(r.target)}</span> },
    { key: "cutting", label: "Hasil Cutting", default: true, align: "right", sortValue: (r) => r.cutting, render: (r) => <span className="font-mono">{formatPcs(r.cutting)}</span> },
    { key: "fg", label: "Finish Good", default: true, align: "right", sortValue: (r) => r.finishGood, render: (r) => <span className="font-mono">{formatPcs(r.finishGood)}</span> },
    { key: "fgPct", label: "% FG", default: true, align: "right", sortValue: fgPct, render: (r) => <span className="font-mono font-semibold">{persenFg(r.finishGood, r.cutting)}</span> },
    {
      key: "yield",
      label: "Yield Cutting",
      default: true,
      align: "right",
      sortValue: (r) => r.yieldPct,
      render: (r) => (
        <span className={"font-mono font-semibold " + (r.yieldPct == null ? "text-text-muted" : r.yieldPct < YIELD_ALERT_THRESHOLD_PCT ? "text-warning-fg" : "text-success-fg")}>
          {r.yieldPct == null ? "—" : `${r.yieldPct.toFixed(1)}%`}
        </span>
      ),
    },
    { key: "roll", label: "Roll selesai/total", default: true, align: "right", sortValue: (r) => (r.rollTotal > 0 ? r.rollReceived / r.rollTotal : null), render: (r) => <span className="font-mono">{r.rollTotal > 0 ? `${r.rollReceived}/${r.rollTotal}` : "—"}</span> },
    { key: "deadline", label: "Deadline", default: true, sortValue: (r) => r.info.deadline ?? null, render: (r) => <span className="font-mono">{r.info.deadline ? formatDate(r.info.deadline) : "—"}</span> },
    {
      key: "sisa",
      label: "Sisa Waktu",
      default: true,
      sortValue: (r) => r.info.daysLeft,
      render: (r) => <span className="font-mono">{r.info.daysLeft == null ? "—" : r.info.daysLeft < 0 ? `${-r.info.daysLeft} hari lewat` : `${r.info.daysLeft} hari lagi`}</span>,
    },
    { key: "rr", label: "Reject / Rework", default: false, sortValue: (r) => r.reject + r.rework, render: (r) => `${r.reject > 0 ? `−${formatPcs(r.reject)} reject` : ""}${r.reject > 0 && r.rework > 0 ? " · " : ""}${r.rework > 0 ? `${formatPcs(r.rework)} rework` : ""}` || "—" },
    { key: "status", label: "Status", default: true, align: "center", sortValue: (r) => r.status.label, render: (r) => <StatusPill tone={r.status.tone}>{r.status.label}</StatusPill> },
  ];

  const uniq = (f: (r: ItemRow) => string) => Array.from(new Set(rows.map(f))).sort((a, b) => a.localeCompare(b, "id", { numeric: true }));
  return (
    <>
      <DataTable
        gridScroll
        title="Item per PO vendor"
        subtitle="Satu baris per warna · lengan di satu No. Order. Klik judul kolom untuk mengurutkan, klik baris untuk rincian size."
        columns={columns}
        rows={rows}
        keyOf={(r) => r.key}
        firstColumnLabel="No. PO"
        firstColumnRender={(r) => <span className="font-mono">{r.mrpId}</span>}
        firstColumnSortValue={(r) => r.mrpId}
        nowrap
        search={{
          placeholder: "Cari no. order, PO, vendor, kategori, warna, lengan…",
          getText: (r) => [r.invoiceNos.join(" "), r.poId, r.mrpId, r.vendorName, r.kategori, r.warna, r.lengan].join(" "),
        }}
        filterDefs={[
          { label: "No. PO", options: uniq((r) => r.mrpId), test: (r, v) => r.mrpId === v },
          { label: "No. Order", options: Array.from(new Set(rows.flatMap((r) => r.invoiceNos))).sort((a, b) => a.localeCompare(b, "id", { numeric: true })), test: (r, v) => r.invoiceNos.includes(v) },
          { label: "Vendor", options: uniq((r) => r.vendorName), test: (r, v) => r.vendorName === v },
          { label: "Kategori", options: uniq((r) => r.kategori), test: (r, v) => r.kategori === v },
          { label: "Lengan", options: uniq((r) => r.lengan), test: (r, v) => r.lengan === v },
          { label: "Status", options: uniq((r) => r.status.label), test: (r, v) => r.status.label === v },
        ]}
        renderExpanded={(r) => (
          <div className="flex flex-col gap-2 font-sans text-[11.5px] text-[#31414F]">
            <div className="flex flex-wrap gap-1.5">
              {r.sizes.map((s) => {
                const sizeDenom = s.cutting > 0 ? s.cutting : s.target;
                return (
                  <span
                    key={s.size}
                    title={`${s.target === 0 ? "Di luar rencana · " : ""}Target ${s.target} · Cutting ${s.cutting} · FG ${s.finishGood}${s.reject ? ` · Reject ${s.reject}` : ""}${s.rework ? ` · Rework ${s.rework}` : ""}`}
                    className="rounded border border-[#E4E9EE] bg-white px-2 py-1 font-mono text-[10.5px]"
                  >
                    <span className="font-semibold">{s.size}</span> {formatPcs(s.finishGood)}/{formatPcs(sizeDenom)}
                    {s.reject > 0 && <span className="text-danger-fg"> −{s.reject}</span>}
                    {s.rework > 0 && <span className="text-warning-fg"> +{s.rework}rw</span>}
                  </span>
                );
              })}
            </div>
            <div>
              <button type="button" onClick={() => setRollDetail(r)} className="rounded border border-[#CBD5DF] bg-white px-2 py-0.5 text-[10.5px] font-semibold text-action-primary hover:bg-[#F2F5F8]">
                Detail roll
              </button>
            </div>
          </div>
        )}
        emptyText="Belum ada item di PO vendor produksi yang disetujui."
      />
      {rollDetail && (
        <RollDetailModal
          title={`${rollDetail.warna} · ${rollDetail.lengan} · ${rollDetail.vendorName} · ${rollDetail.poId}`}
          rolls={rollDetailsForGroup(productionBatches, rollDetail.mrpId, rollDetail.vendorKey, rollDetail.warna, rollDetail.lengan)}
          onClose={() => setRollDetail(null)}
        />
      )}
    </>
  );
}

/** Baris 1 vendor di tabel dropdown MRP: target qty, qty produksi, nilai, status PO, dan progres Finish Good. Klik baris membuka panel samping rincian warna. */
function VendorPoRow({
  po,
  progress,
  selected,
  onSelect,
  vendorInvoices,
}: {
  po: MaklonPO;
  progress: PoProgress;
  selected: boolean;
  onSelect: () => void;
  vendorInvoices: ReturnType<typeof useMrpStore.getState>["vendorInvoices"];
}) {
  const maklonPOs = useMrpStore((s) => s.maklonPOs);
  const badge = poStatusBadge(po, maklonPOs, vendorInvoices);
  return (
    <tr
      onClick={onSelect}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
      className={"cursor-pointer " + (selected ? "bg-info-bg" : "hover:bg-[#F6F9FC]")}
    >
      <td className={TB.td + " whitespace-nowrap font-semibold"}>{VENDOR_PRODUKSI[po.vendorProduksi]?.name ?? po.vendorProduksi}</td>
      <td className={TB.td + " whitespace-nowrap text-center font-mono"}>{formatPcs(po.qty)} pcs</td>
      <td className={TB.td + " whitespace-nowrap text-center font-mono"}>{formatPcs(progress.cutting)} pcs</td>
      <td className={TB.td + " whitespace-nowrap text-center font-mono"}>{formatPcs(progress.finishGood)} pcs</td>
      <td className={TB.td + " whitespace-nowrap text-center font-mono font-semibold"}>
        <Selisih {...progress} />
      </td>
      <td className={TB.td + " whitespace-nowrap text-center font-mono"}>{formatRupiah(po.amount)}</td>
      <td className={TB.td + " whitespace-nowrap text-center"}>
        <StatusPill tone={badge.tone} className={STATUS_PILL}>
          {badge.label}
        </StatusPill>
      </td>
      <td className={TB.td + " w-[28%]"}>
        <FgBar value={progress} />
      </td>
      <td className={TB.td + " whitespace-nowrap text-right"}>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onSelect();
          }}
          className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-[#CBD5DF] bg-white px-2.5 py-[5px] font-sans text-[11px] font-semibold text-action-primary hover:bg-[#F2F5F8]"
        >
          Lihat detail <ChevronRight size={13} />
        </button>
      </td>
    </tr>
  );
}

/** Isi dropdown satu baris MRP (owner 2026-12-14): tabel vendor yang mengerjakan MRP itu. Rincian per warna · lengan · size baru muncul di panel samping
 *  setelah vendor diklik. Panelnya milik halaman, di luar tabel, supaya tidak terjepit baris yang melebar. */
function MrpVendorDrilldown({ group, progress, selectedPoId, onSelectPo }: { group: MrpGroup; progress: Map<string, PoProgress>; selectedPoId: string | null; onSelectPo: (poId: string) => void }) {
  const vendorInvoices = useMrpStore((s) => s.vendorInvoices);
  const total = sumProgress(group.vendorPOs, progress);
  return (
    <div className="flex flex-col gap-2">
      <span className="font-sans text-[11px] text-text-muted">Klik vendor atau Lihat detail untuk melihat progres per warna · lengan · size</span>
      <div className={TB.wrap}>
        <table className={TB.table}>
          <thead>
            <tr className={TB.head}>
              <th className={TB.th + " text-left"}>Vendor</th>
              <th className={TB.th + " text-center"}>Qty PO</th>
              <th className={TB.th + " text-center"} title="Hasil cutting aktual">Qty Target (Cutting)</th>
              <th className={TB.th + " text-center"} title="Finish Good">Qty Produksi</th>
              <th className={TB.th + " text-center"} title="Qty Produksi − Qty Target">Selisih</th>
              <th className={TB.th + " text-center"}>Total Nilai</th>
              <th className={TB.th + " text-center"}>Status</th>
              <th className={TB.th + " text-center"}>Progres Finish Good</th>
              <th className={TB.th + " text-right"}>Detail</th>
            </tr>
          </thead>
          <tbody>
            {group.vendorPOs.map((po) => (
              <VendorPoRow key={po.id} po={po} progress={progress.get(po.id) ?? { finishGood: 0, cutting: 0 }} selected={po.id === selectedPoId} onSelect={() => onSelectPo(po.id)} vendorInvoices={vendorInvoices} />
            ))}
          </tbody>
          <tfoot>
            <tr className={TB.foot}>
              <td className={TB.tf}>Total</td>
              <td className={TB.tf + " text-center font-mono"}>{formatPcs(group.vendorPOs.reduce((a, p) => a + p.qty, 0))} pcs</td>
              <td className={TB.tf + " text-center font-mono"}>{formatPcs(total.cutting)} pcs</td>
              <td className={TB.tf + " text-center font-mono"}>{formatPcs(total.finishGood)} pcs</td>
              <td className={TB.tf + " text-center font-mono"}>
                <Selisih {...total} />
              </td>
              <td className={TB.tf + " text-center font-mono"}>{formatRupiah(group.vendorPOs.reduce((a, p) => a + p.amount, 0))}</td>
              <td className={TB.tf} />
              <td className={TB.tf}>
                <FgBar value={total} />
              </td>
              <td className={TB.tf} />
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}

/** Popup Download Excel satu MRP (owner 2026-12-14): pilih semua vendor sekaligus atau satu vendor. */
function ExportMrpModal({ group, onClose }: { group: MrpGroup; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const vendorName = (po: MaklonPO) => VENDOR_PRODUKSI[po.vendorProduksi]?.name ?? po.vendorProduksi;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B131B]/45 p-4" onClick={onClose}>
      <div className="flex max-h-[80vh] w-full max-w-[440px] flex-col overflow-hidden rounded-lg bg-white shadow-[0_8px_24px_rgba(11,19,27,.25)]" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3 border-b border-border-subtle px-5 py-3.5">
          <div>
            <div className="font-sans text-[14px] font-semibold text-text-primary">Download Excel · {group.mrpId}</div>
            <div className="mt-0.5 font-sans text-[11.5px] text-text-muted">Pilih semua vendor sekaligus atau satu vendor.</div>
          </div>
          <button type="button" onClick={onClose} className="rounded-md border border-[#CBD5DF] bg-white px-3 py-[6px] font-sans text-xs font-semibold text-action-primary">
            Tutup
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
          <div className="flex items-center justify-between gap-3 rounded-md bg-info-bg px-3 py-2.5">
            <span className="font-sans text-[12px] font-semibold text-info-fg">Semua vendor ({group.vendorPOs.length} PO)</span>
            <ExportExcelButton pos={group.vendorPOs} fileName={`Monitoring-Produksi-${group.mrpId}.xlsx`} label="⤓ Download" />
          </div>
          {group.vendorPOs.map((po) => (
            <div key={po.id} className="flex items-center justify-between gap-3 border-b border-[#EEF1F4] px-3 py-2.5 last:border-b-0">
              <div className="min-w-0">
                <div className="font-sans text-[12px] font-medium text-text-primary">{vendorName(po)}</div>
                <div className="truncate font-mono text-[10.5px] text-text-muted">{po.id}</div>
              </div>
              <ExportExcelButton pos={[po]} fileName={`Monitoring-Produksi-${group.mrpId}-${vendorName(po).replace(/\s+/g, "-")}.xlsx`} label="⤓ Download" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export default function ProduksiMonitoringPage() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const maklonPOs = useMrpStore((s) => s.maklonPOs);
  const vendorInvoices = useMrpStore((s) => s.vendorInvoices);
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const productionBatches = useMrpStore((s) => s.productionBatches);
  const productionResults = useMrpStore((s) => s.productionResults);
  const invoices = useMrpStore((s) => s.invoices);
  // Halaman pertama Monitoring Produksi = Per MRP (ringkas) (owner 2026-11-29); Per Item tetap tab kedua.
  const [view, setView] = useState<"mrp" | "item">("mrp");
  // Vendor yang rinciannya sedang dibuka di panel samping (id PO produksi).
  const [openPoId, setOpenPoId] = useState<string | null>(null);
  // Sub-halaman di panel vendor.
  const [panelTab, setPanelTab] = useState<"produksi" | "material">("produksi");
  // MRP yang popup Download Excel-nya sedang terbuka.
  const [exportMrpId, setExportMrpId] = useState<string | null>(null);
  // Qty produksi (Finish Good) dan hasil cutting per PO, dihitung sekali untuk tabel MRP, tabel vendor, dan baris Total.
  const poProgress = useMemo(() => {
    const out = new Map<string, PoProgress>();
    const sizesCache = new Map<string, ReturnType<typeof vendorItemSizeProgress>>();
    for (const po of maklonPOs) {
      if (!po.approved) continue;
      const ck = po.mrpId + "|" + po.vendorProduksi;
      if (!sizesCache.has(ck)) sizesCache.set(ck, vendorItemSizeProgress(po.mrpId, po.vendorProduksi, mrpDetails, productionBatches, productionResults, { semuaHasil: true }));
      // PO awal + susulan satu vendor: tiap PO hanya menghitung warna·lengan miliknya.
      out.set(
        po.id,
        barisMilikPo(sizesCache.get(ck)!, po, mrpDetails, maklonPOs).reduce((a, r) => ({ finishGood: a.finishGood + r.finishGood, cutting: a.cutting + r.cutting }), { finishGood: 0, cutting: 0 })
      );
    }
    return out;
  }, [maklonPOs, mrpDetails, productionBatches, productionResults]);

  if (!mounted) return null;

  const approved = maklonPOs.filter((p) => p.approved);
  const openPo = approved.find((p) => p.id === openPoId) ?? null;
  const exportGroup = exportMrpId ? { mrpId: exportMrpId, vendorPOs: approved.filter((p) => p.mrpId === exportMrpId) } : null;
  const openVendorName = openPo ? (VENDOR_PRODUKSI[openPo.vendorProduksi]?.name ?? openPo.vendorProduksi) : "";
  const mrpMap = new Map<string, MrpGroup>();
  for (const p of approved) {
    if (!mrpMap.has(p.mrpId)) mrpMap.set(p.mrpId, { mrpId: p.mrpId, vendorPOs: [] });
    mrpMap.get(p.mrpId)!.vendorPOs.push(p);
  }
  // Urutan: MRP terbaru (tanggal MRP dibuat) di paling atas, sama seperti daftar MRP di PPIC; tanggal sama atau kosong: nomor MRP terbesar dulu.
  const mrpCreated = new Map(mrpDetails.map((d) => [d.mrp.id, d.dates?.created ?? ""]));
  const rows = Array.from(mrpMap.values()).sort((a, b) => {
    const ca = mrpCreated.get(a.mrpId) ?? "";
    const cb = mrpCreated.get(b.mrpId) ?? "";
    if (ca !== cb) return ca < cb ? 1 : -1;
    return b.mrpId.localeCompare(a.mrpId, undefined, { numeric: true });
  });

  function worstStatusFor(group: MrpGroup) {
    const worst = group.vendorPOs
      .flatMap((po) => {
        const items = vendorItemSizeProgress(po.mrpId, po.vendorProduksi, mrpDetails, productionBatches, productionResults, { semuaHasil: true });
        const warnaSet = Array.from(new Set(items.map((it) => it.warna)));
        return warnaSet.map((warna) => {
          const s = items.filter((it) => it.warna === warna).reduce((a, r) => ({ cutting: a.cutting + r.cutting, finishGood: a.finishGood + r.finishGood, target: a.target + r.target }), { cutting: 0, finishGood: 0, target: 0 });
          const info = deadlineInfoFor(po.mrpId, po.vendorProduksi, warna, invoices);
          const denom = s.cutting > 0 ? s.cutting : s.target;
          return { info, status: statusFor(s.finishGood, denom, s.cutting > 0, info, poSelesai(po, maklonPOs)) };
        });
      })
      .filter((r) => r.info.deadline)
      .sort((a, b) => (a.info.daysLeft ?? 0) - (b.info.daysLeft ?? 0))[0];
    return worst ?? null;
  }

  const vendorLabel = (g: MrpGroup) => (g.vendorPOs.length === 1 ? (VENDOR_PRODUKSI[g.vendorPOs[0].vendorProduksi]?.name ?? g.vendorPOs[0].vendorProduksi) : `${g.vendorPOs.length} vendor`);
  const columns: ColumnDef<MrpGroup>[] = [
    {
      key: "noOrder",
      label: "No. Order",
      default: true,
      align: "center",
      width: "20%",
      sortValue: (g) => g.vendorPOs[0]?.id ?? "",
      render: (g) => <span className="font-mono text-[11px]">{g.vendorPOs.length <= 2 ? g.vendorPOs.map((p) => p.id).join(", ") : `${g.vendorPOs.length} PO`}</span>,
    },
    { key: "vendorCount", label: "Vendor", default: true, align: "center", width: "14%", sortValue: vendorLabel, render: vendorLabel },
    { key: "qty", aggregate: aggSum((g) => g.vendorPOs.reduce((a, p) => a + p.qty, 0), (n) => <span className="font-semibold">{formatPcs(n) + " pcs"}</span>), label: "Qty PO", default: true, align: "center", width: "16%", sortValue: (g) => g.vendorPOs.reduce((a, p) => a + p.qty, 0), render: (g) => formatPcs(g.vendorPOs.reduce((a, p) => a + p.qty, 0)) + " pcs" },
    {
      key: "qtyTarget",
      label: "Qty Target (Cutting)",
      default: true,
      align: "center",
      width: "16%",
      info: { title: "Qty Target (Cutting)", body: "Hasil cutting aktual semua vendor di PO ini. Roll yang belum dicutting belum terhitung. Persen progres = Qty Produksi dibagi Qty Target." },
      sortValue: (g) => sumProgress(g.vendorPOs, poProgress).cutting,
      aggregate: aggSum((g) => sumProgress(g.vendorPOs, poProgress).cutting, (n) => <span className="font-semibold">{formatPcs(n) + " pcs"}</span>),
      render: (g) => formatPcs(sumProgress(g.vendorPOs, poProgress).cutting) + " pcs",
    },
    {
      key: "qtyProduksi",
      label: "Qty Produksi",
      default: true,
      align: "center",
      width: "16%",
      info: { title: "Qty Produksi", body: "Jumlah Finish Good yang sudah diisi vendor, untuk semua vendor di PO ini." },
      sortValue: (g) => sumProgress(g.vendorPOs, poProgress).finishGood,
      aggregate: aggSum((g) => sumProgress(g.vendorPOs, poProgress).finishGood, (n) => <span className="font-semibold">{formatPcs(n) + " pcs"}</span>),
      render: (g) => formatPcs(sumProgress(g.vendorPOs, poProgress).finishGood) + " pcs",
    },
    {
      key: "selisih",
      label: "Selisih",
      default: true,
      align: "center",
      width: "10%",
      info: { title: "Selisih", body: "Qty Produksi dikurangi Qty Target (Cutting). Merah = masih kurang, kuning = lebih." },
      sortValue: (g) => sumProgress(g.vendorPOs, poProgress).finishGood - sumProgress(g.vendorPOs, poProgress).cutting,
      render: (g) => <Selisih {...sumProgress(g.vendorPOs, poProgress)} />,
    },
    { key: "nilai", aggregate: aggSum((g) => g.vendorPOs.reduce((a, p) => a + p.amount, 0), (n) => <span className="font-semibold">{formatRupiah(n)}</span>), label: "Total Nilai", default: true, align: "center", width: "16%", sortValue: (g) => g.vendorPOs.reduce((a, p) => a + p.amount, 0), render: (g) => formatRupiah(g.vendorPOs.reduce((a, p) => a + p.amount, 0)) },
    {
      key: "status",
      label: "Status",
      default: true,
      align: "center",
      width: "16%",
      render: (g) => {
        return <StatusMrp badges={g.vendorPOs.map((p) => poStatusBadge(p, maklonPOs, vendorInvoices))} />;
      },
    },
    {
      key: "deadline",
      label: "Deadline paling mendesak",
      // Disembunyikan (owner 2026-12-14); masih bisa ditampilkan lewat tombol Kolom.
      default: false,
      align: "center",
      width: "22%",
      render: (g) => {
        const worst = worstStatusFor(g);
        if (!worst) return <span className="font-sans text-[11px] text-text-muted">Menunggu bahan</span>;
        const { info, status } = worst;
        const days = info.daysLeft;
        const sisa = days == null ? "" : days < 0 ? `${-days} hari lewat` : `${days} hari lagi`;
        return (
          <StatusPill tone={status.tone}>
            {status.label === "SELESAI" ? "SELESAI" : `${info.deadline ? formatDate(info.deadline) : "—"} · ${sisa}`}
          </StatusPill>
        );
      },
    },
    {
      key: "excel",
      label: "Excel",
      default: true,
      align: "center",
      width: "10%",
      render: (g) => (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setExportMrpId(g.mrpId);
          }}
          className="whitespace-nowrap rounded-md border border-[#CBD5DF] bg-white px-2.5 py-[5px] font-sans text-[11px] font-semibold text-action-primary hover:bg-[#F2F5F8]"
        >
          ⤓ Download
        </button>
      ),
    },
  ];

  return (
    <AppShell
      role="produksi"
      activeHref="/produksi/monitoring"
      breadcrumb={["Dashboard", "Monitoring Produksi"]}
      title="Monitoring Produksi"
      subtitle={`${rows.length} PO dengan vendor produksi — progres kirim & tagih, deadline & progres per item`}
    >
      <div className="mb-3 inline-flex overflow-hidden rounded-md border border-[#CBD5DF] bg-white font-sans text-[12px] font-semibold">
        {([
          ["mrp", "Per PO (ringkas)"],
          ["item", "Per Item (cari & urutkan)"],
        ] as const).map(([k, label]) => (
          <button
            key={k}
            type="button"
            onClick={() => setView(k)}
            className={"px-3.5 py-[7px] " + (view === k ? "bg-action-primary text-white" : "text-action-primary hover:bg-[#F2F5F8]")}
          >
            {label}
          </button>
        ))}
      </div>
      {view === "item" ? (
        <>
          <div className="mb-2 flex justify-end">
            <ExportExcelButton pos={approved} fileName={`Monitoring-Produksi-${new Date().toISOString().slice(0, 10)}.xlsx`} label="⤓ Download Excel (semua PO)" />
          </div>
          <ItemListView pos={approved} />
        </>
      ) : (
        <DataTable
          gridScroll
          title="PO dengan vendor produksi"
          titleOwnRow
          columns={columns}
          rows={rows}
          keyOf={(g) => g.mrpId}
          headerActions={<ExportExcelButton pos={approved} fileName={`Monitoring-Produksi-${new Date().toISOString().slice(0, 10)}.xlsx`} label="⤓ Download Excel (semua PO)" />}
          firstColumnLabel="No. PO"
          firstColumnRender={(g) => <span className="font-mono">{g.mrpId}</span>}
          firstColumnSortValue={(g) => g.mrpId}
          renderExpanded={(g) => <MrpVendorDrilldown group={g} progress={poProgress} selectedPoId={openPoId} onSelectPo={setOpenPoId} />}
          expandIn="row"
          singleExpand
          search={{
            placeholder: "Cari no. order, PO, vendor…",
            getText: (g) => [g.mrpId, ...g.vendorPOs.map((p) => `${p.id} ${VENDOR_PRODUKSI[p.vendorProduksi]?.name ?? p.vendorProduksi}`)].join(" "),
          }}
          filterDefs={[{ label: "No. PO", options: Array.from(new Set(rows.map((g) => g.mrpId))), test: (g, v) => g.mrpId === v }]}
          emptyText="Belum ada PO vendor produksi yang disetujui Finance."
        />
      )}
      {exportGroup && <ExportMrpModal group={exportGroup} onClose={() => setExportMrpId(null)} />}
      <SidePanel open={view === "mrp" && !!openPo} onClose={() => setOpenPoId(null)} title={openVendorName} subtitle={openPo ? `${openPo.mrpId} · progres per warna · lengan · size` : ""} width={1280}>
        {openPo && (
          <div className="flex flex-col gap-2">
            <Tabs
              items={[
                { key: "produksi", label: "Produksi" },
                { key: "material", label: "Material Bahan" },
              ]}
              active={panelTab}
              onChange={(k) => setPanelTab(k as "produksi" | "material")}
            />
            {panelTab === "produksi" ? (
              <>
                <div className="flex justify-end">
                  <ExportExcelButton pos={[openPo]} fileName={`Monitoring-Produksi-${openPo.mrpId}-${openVendorName.replace(/\s+/g, "-")}.xlsx`} label="⤓ Excel vendor ini" />
                </div>
                <MaklonPoItemProgress key={openPo.id} po={openPo} />
              </>
            ) : (
              <MaterialPerWarna po={openPo} />
            )}
          </div>
        )}
      </SidePanel>
    </AppShell>
  );
}
