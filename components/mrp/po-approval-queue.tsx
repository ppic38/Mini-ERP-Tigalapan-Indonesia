"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { Button } from "@/components/ui/button";
import { StatusPill } from "@/components/ui/status-pill";
import { Tabs } from "@/components/ui/tabs";
import { KpiCard } from "@/components/ui/kpi-card";
import { DataTable, aggSame, aggSum, type ColumnDef } from "@/components/mrp/data-table";
import { countPoInProgress } from "@/lib/shell/badges";
import { SysadminPanel } from "@/components/sysadmin/correction-dialog";
import { maklonPoCorrections, materialPoCorrections } from "@/components/sysadmin/procurement-corrections";
import { useMrpStore } from "@/lib/mrp/store";
import { useInternalAuthStore } from "@/lib/internal-auth-store";
import { compareNewestFirst, formatPcs, formatRupiah, formatDate, materialPoColorPcs, materialPoPcs, mrpDetailFor } from "@/lib/mrp/derive";
import { VENDOR_PRODUKSI, ROLL_KG_ESTIMATE } from "@/lib/mrp/seed";
import {
  APPROVAL_LEVEL_TABLE,
  APPROVAL_ROLE_LABEL,
  APPROVAL_STEP_LABEL,
  approvalStepsFor,
  poApprovalSignBoxes,
  poApprovalState,
  poApprovalSummary,
  SCM_POSITION_LABEL,
  scmMayActAtStep,
  scmPositionOf,
  type ApprovalRole,
  type PoApprovalSignBox,
  type PoApprovalState,
} from "@/lib/mrp/poApproval";
import type { MaklonPO, MaterialPO } from "@/lib/mrp/types";
import { useMaklonFollowSync } from "@/components/mrp/use-maklon-follow-sync";

/** `members`: PO Material satu supplier dalam satu MRP digabung jadi SATU baris (approval PO Material berlaku per supplier,
 *  levelnya dari total supplier); `id` = PO pertama (target aksi -- server menerapkannya ke semua PO satu supplier). */
type Item = { type: "MATERIAL" | "MAKLON"; id: string; mrpId: string; vendor: string; supplier?: string; amount: number; po: MaterialPO | MaklonPO; state: PoApprovalState; members?: Item[] };

/** Tombol aksi massal: putih, teks dan garis biru (Setujui MRP ini / Setujui semua). */
const OUTLINE_BTN =
  "inline-flex h-[30px] w-[124px] items-center justify-center rounded-[5px] border border-action-primary bg-white font-sans text-[11.5px] font-semibold text-action-primary hover:bg-info-bg disabled:cursor-not-allowed disabled:opacity-50";

/** Tombol sekunder (Lihat detail / Tolak): tinggi sama dengan Setujui, lebar mengikuti teks. */
const BTN_BASE = "inline-flex h-[30px] items-center justify-center rounded-[5px] border bg-white px-3 font-sans text-[11.5px] font-semibold disabled:cursor-not-allowed disabled:opacity-50";
const DETAIL_BTN = BTN_BASE + " border-action-primary text-action-primary hover:bg-info-bg";
const REJECT_BTN = BTN_BASE + " border-[#EFC9C4] text-danger-fg hover:bg-danger-bg";

/** Indikator "sedang memproses" kecil untuk tombol (berputar), supaya jelas aksi sedang berjalan dan bukan macet. */
function Spinner({ label }: { label?: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />
      {label}
    </span>
  );
}

function itemTitle(item: Item): string {
  return item.type === "MATERIAL" ? `${item.mrpId} · ${item.supplier}` : `${item.mrpId} · ${item.vendor}`;
}

/** Vendor dalam satu PO Material gabungan: roll terbanyak di atas (owner 2026-11-21); roll sama = urut nama. */
function membersByRoll(item: Item): Item[] {
  const members = item.members ?? [item];
  if (item.type !== "MATERIAL") return members;
  return [...members].sort((x, y) => (y.po as MaterialPO).rollCount - (x.po as MaterialPO).rollCount || x.vendor.localeCompare(y.vendor, "id"));
}

function itemSubtitle(item: Item): string {
  if (item.type === "MAKLON") return item.id;
  const members = membersByRoll(item);
  return members.length > 1 ? `${members.length} vendor: ${members.map((m) => m.vendor).join(", ")}` : `${item.vendor} · ${item.id}`;
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("id-ID", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** Bagan langkah approval (Level 1..N) -- hijau = selesai, kuning = sedang menunggu, abu = belum.
 *  Dipakai halaman Finance (po-material-panel, po-maklon-panel); antrean approval memakai ApprovalProgress di bawah. */
export function ApprovalChain({ state }: { state: PoApprovalState }) {
  if (state.legacy || state.level == null) return <span className="font-sans text-[10.5px] text-text-muted">{poApprovalSummary(state)}</span>;
  const steps = [1, ...approvalStepsFor(state.level, state.cycle)];
  return (
    <div className="flex flex-wrap items-center gap-1">
      {steps.map((s) => {
        const done = state.approved || s === 1 || (state.currentStep != null && s < state.currentStep);
        const current = !state.approved && !state.rejected && s === state.currentStep;
        const rejectedHere = state.rejected && state.cycle.some((e) => e.step === s && e.action === "REJECTED");
        const cls = rejectedHere ? "bg-danger-bg text-danger-fg" : done ? "bg-success-bg text-success-fg" : current ? "bg-warning-bg text-warning-fg" : "bg-[#EEF1F4] text-text-muted";
        const partial = current && s === 3 ? ` (${state.doneRolesInStep.map((r) => (r === "finance" ? "Fin" : "SCM")).join("+") || "0/2"})` : "";
        return (
          <span key={s} title={APPROVAL_STEP_LABEL[s]} className={"rounded px-1.5 py-[2px] font-mono text-[10px] font-semibold " + cls}>
            L{s} {rejectedHere ? "✕" : done ? "✓" : current ? "…" : ""}
            {partial}
          </span>
        );
      })}
    </div>
  );
}

function boxTone(b: PoApprovalSignBox, state: PoApprovalState): "done" | "current" | "todo" | "rejected" {
  if (b.state === "REJECTED") return "rejected";
  if (b.state === "SUBMITTED" || b.state === "APPROVED") return "done";
  return !state.rejected && b.step === state.currentStep ? "current" : "todo";
}

const TONE_CLASS = {
  done: "bg-success-bg text-success-fg",
  current: "bg-warning-bg text-warning-fg",
  todo: "bg-[#EEF1F4] text-text-muted",
  rejected: "bg-danger-bg text-danger-fg",
} as const;

const TONE_ICON = { done: "✓", current: "…", todo: "○", rejected: "✕" } as const;

function approvalBoxes(po: MaterialPO | MaklonPO, state: PoApprovalState): PoApprovalSignBox[] {
  const boxes = poApprovalSignBoxes(po);
  // Level 1 selesai begitu diajukan -- tidak ada penyetuju lain untuk ditampilkan.
  return !state.legacy && state.level != null && state.level <= 1 ? boxes.slice(0, 1) : boxes;
}

/** Bagan ringkas siapa saja yang harus menyetujui: "Procurement ✓ › SCM ✓ › SCM … FAT … › GM ○" (nama + tanggal di tooltip). */
function ApprovalProgress({ po, state, satuPerBaris }: { po: MaterialPO | MaklonPO; state: PoApprovalState; satuPerBaris?: boolean }) {
  const boxes = approvalBoxes(po, state);
  // Procurement (owner 2026-12-05): satu penyetuju satu baris, berurutan dari atas, lebar sama supaya ikonnya lurus.
  if (satuPerBaris) {
    return (
      <div className="inline-flex flex-col gap-[3px] text-left align-middle">
        {boxes.map((b, i) => {
          const tone = boxTone(b, state);
          return (
            <span
              key={i}
              title={`${b.role} — ${b.name}${b.date ? ` · ${formatDate(b.date)}` : ""}`}
              className={"w-[150px] whitespace-nowrap rounded px-2 py-[2px] font-sans text-[10.5px] font-semibold " + TONE_CLASS[tone]}
            >
              {TONE_ICON[tone]} {b.short}
            </span>
          );
        })}
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-x-1 gap-y-1">
      {boxes.map((b, i) => {
        const tone = boxTone(b, state);
        const prev = boxes[i - 1];
        return (
          <span key={i} className="flex items-center gap-1">
            {prev && <span className="text-[10px] text-text-muted">›</span>}
            <span
              title={`${b.role} — ${b.name}${b.date ? ` · ${formatDate(b.date)}` : ""}`}
              className={"rounded px-1.5 py-[2px] font-sans text-[10.5px] font-semibold " + TONE_CLASS[tone]}
            >
              {TONE_ICON[tone]} {b.short}
            </span>
          </span>
        );
      })}
    </div>
  );
}

/** Alur approval di popup Procurement sebagai bar status berbentuk panah (owner 2026-12-05): tiap langkah sama lebar dan bar
 *  selalu memenuhi lebar popup, berapa pun jumlah langkahnya. Warna = status langkah. */
function AlurStatus({ boxes, state }: { boxes: PoApprovalSignBox[]; state: PoApprovalState }) {
  const tones = boxes.map((b) => boxTone(b, state));
  // Level 3 berurutan (SCM Manager dulu, lalu FAT): yang sedang giliran hanya langkah "current" pertama.
  const giliran = tones.indexOf("current");
  const label = { done: "Disetujui", current: "Menunggu persetujuan", todo: "Belum giliran", rejected: "Ditolak" } as const;
  return (
    <ol className="flex flex-col gap-1 md:flex-row md:gap-0">
      {boxes.map((b, i) => {
        const tone = tones[i] === "current" && i !== giliran ? "todo" : tones[i];
        const awal = i === 0;
        const akhir = i === boxes.length - 1;
        const bentuk =
          awal && akhir
            ? ""
            : awal
              ? "md:[clip-path:polygon(0_0,calc(100%_-_14px)_0,100%_50%,calc(100%_-_14px)_100%,0_100%)]"
              : akhir
                ? "md:[clip-path:polygon(0_0,100%_0,100%_100%,0_100%,14px_50%)]"
                : "md:[clip-path:polygon(0_0,calc(100%_-_14px)_0,100%_50%,calc(100%_-_14px)_100%,0_100%,14px_50%)]";
        return (
          <li
            key={i}
            className={
              "flex min-w-0 flex-1 basis-0 flex-col items-center justify-center rounded-md px-5 py-2.5 text-center md:rounded-none " +
              (awal ? "md:rounded-l-md " : "md:-ml-[10px] ") +
              (akhir ? "md:rounded-r-md " : "") +
              TONE_CLASS[tone] +
              " " +
              bentuk
            }
          >
            <div className="font-sans text-[11.5px] font-bold">
              {TONE_ICON[tone]} {b.step === 1 && b.state === "SUBMITTED" ? "Diajukan · Procurement" : b.role}
            </div>
            <div className="mt-0.5 font-sans text-[11px] font-semibold text-text-primary">{b.state === "PENDING" ? label[tone] : b.name}</div>
            <div className="font-sans text-[10.5px] text-text-muted">{b.date ? formatDate(b.date) : b.state === "PENDING" ? b.name : "\u00a0"}</div>
          </li>
        );
      })}
    </ol>
  );
}

/** Tabel matriks (referensi) -- ditampilkan collapsible di atas antrean. */
function MatrixReference() {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-lg border border-border-subtle bg-surface-card">
      <button onClick={() => setOpen((v) => !v)} className="flex w-full items-center justify-between px-4 py-2.5 text-left font-sans text-[12px] font-semibold text-text-primary">
        <span>Matriks Approval PO (berlapis berurutan)</span>
        <span className="text-text-muted">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="overflow-x-auto border-t border-border-subtle">
          <table className="w-full border-collapse font-sans text-[11.5px]">
            <thead className="bg-[#F2F5F8]">
              <tr className="text-left uppercase tracking-wider text-text-muted">
                <th className="px-3 py-1.5">Jenjang</th>
                <th className="px-3 py-1.5">Nilai PO</th>
                <th className="px-3 py-1.5">Approver</th>
                <th className="px-3 py-1.5">SLA</th>
                <th className="px-3 py-1.5">Keterangan</th>
              </tr>
            </thead>
            <tbody>
              {APPROVAL_LEVEL_TABLE.map((l, i) => {
                const min = i === 0 ? 0 : APPROVAL_LEVEL_TABLE[i - 1].max + 1;
                return (
                  <tr key={l.level} className="border-t border-[#F1F4F7]">
                    <td className="px-3 py-1.5 font-semibold">{l.label}</td>
                    <td className="px-3 py-1.5 font-mono">{l.max === Infinity ? `> ${formatRupiah(min - 1)}` : `${formatRupiah(min)} – ${formatRupiah(l.max)}`}</td>
                    <td className="px-3 py-1.5">{l.approver}</td>
                    <td className="px-3 py-1.5">{l.slaDays} hari</td>
                    <td className="px-3 py-1.5 text-text-muted">{l.keterangan}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="border-t border-[#F1F4F7] bg-[#FBFCFD] px-3 py-2 font-sans text-[11px] text-text-muted">
            Level PO Produksi dihitung dari nilai PO tiap vendor produksi. Level PO Material dihitung dari TOTAL semua PO satu supplier dalam MRP yang sama, dan approval-nya berlaku sekaligus untuk semua PO supplier itu. Level 3 dan 4 tidak melewati Asisten Manager SCM: langsung SCM Manager.
          </div>
        </div>
      )}
    </div>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return <div className="mb-2 font-sans text-[10.5px] font-semibold uppercase tracking-wider text-text-muted">{children}</div>;
}

/** Pindah ke PO supplier (Material) / vendor (Produksi) lain di MRP yang sama tanpa menutup popup; seluruh isi popup ikut berganti. */
function PilihPihak({ item, saudara, onPilih }: { item: Item; saudara: Item[]; onPilih: (it: Item) => void }) {
  const nama = (i: Item) => (i.type === "MATERIAL" ? i.supplier ?? i.vendor : i.vendor);
  const kembar = (i: Item) => saudara.filter((x) => nama(x) === nama(i)).length > 1;
  const urut = [...saudara].sort((a, b) => nama(a).localeCompare(nama(b), "id"));
  return (
    <label className="flex items-center gap-1.5 font-sans text-[11.5px] font-semibold text-text-muted">
      {item.type === "MATERIAL" ? "Supplier" : "Vendor"}
      <select
        className="input !w-auto min-w-[180px] !py-1 !text-[12px] text-text-primary"
        value={item.id}
        onChange={(e) => {
          const pilih = saudara.find((x) => x.id === e.target.value);
          if (pilih) onPilih(pilih);
        }}
      >
        {urut.map((x) => (
          <option key={x.id} value={x.id}>
            {nama(x)}
            {kembar(x) ? ` — ${x.type === "MAKLON" ? x.id : poApprovalSummary(x.state)}` : ""}
          </option>
        ))}
      </select>
    </label>
  );
}

type KolomUrut = "nama" | "roll" | "kg" | "pcs" | "nilai";

/** Rincian PO Material di popup Procurement (owner 2026-12-05): satu tabel untuk semua PO supplier ini, bisa difilter per vendor
 *  dan diurutkan lewat judul kolom. Urutan berlaku untuk kelompok vendor DAN baris warna di dalamnya. */
function RincianMaterial({ item, aduanRows, saudara, onPilih }: { item: Item; aduanRows: Parameters<typeof materialPoPcs>[1]; saudara: Item[]; onPilih: (it: Item) => void }) {
  const [vendor, setVendor] = useState("");
  const [urut, setUrut] = useState<{ kolom: KolomUrut; arah: 1 | -1 } | null>(null);
  const members = membersByRoll(item);
  const namaVendor = Array.from(new Set(members.map((m) => m.vendor))).sort((a, b) => a.localeCompare(b, "id"));
  const banding = (a: Partial<Record<KolomUrut, string | number>>, b: Partial<Record<KolomUrut, string | number>>) => {
    if (!urut) return 0;
    const x = a[urut.kolom];
    const y = b[urut.kolom];
    if (x === undefined || y === undefined) return 0;
    return urut.arah * (typeof x === "string" ? x.localeCompare(String(y), "id") : x - Number(y));
  };
  const grup = members
    .filter((m) => !vendor || m.vendor === vendor)
    .map((m) => {
      const po = m.po as MaterialPO;
      const pcsWarna = materialPoColorPcs(po, aduanRows);
      const baris = po.colorBreakdown.map((c) => ({
        nama: `${c.warna} · ${c.lengan}`,
        roll: c.rollCount,
        kg: c.rollCount * ROLL_KG_ESTIMATE,
        pcs: pcsWarna.find((x) => x.warna === c.warna && x.lengan === c.lengan)?.pcs ?? 0,
      }));
      return {
        id: m.id,
        nama: m.vendor,
        roll: po.rollCount,
        kg: baris.reduce((n, b) => n + b.kg, 0),
        pcs: baris.reduce((n, b) => n + b.pcs, 0),
        nilai: m.amount,
        baris: [...baris].sort(banding),
      };
    })
    .sort(banding);
  const jumlah = (k: "roll" | "kg" | "pcs" | "nilai") => grup.reduce((n, g) => n + g[k], 0);
  const roll = (n: number) => n.toLocaleString("id-ID", { maximumFractionDigits: 1 });
  const bulat = (n: number) => n.toLocaleString("id-ID", { maximumFractionDigits: 0 });
  const kepala = (kolom: KolomUrut, label: string, kanan = true) => (
    <th aria-sort={urut?.kolom === kolom ? (urut.arah === 1 ? "ascending" : "descending") : "none"} className="border-r border-[#334155] p-0 font-semibold last:border-r-0">
      <button
        type="button"
        onClick={() => setUrut((u) => (u?.kolom === kolom ? { kolom, arah: u.arah === 1 ? -1 : 1 } : { kolom, arah: kolom === "nama" ? 1 : -1 }))}
        className={"flex w-full items-center gap-1.5 px-3 py-2 uppercase tracking-wider hover:text-white " + (kanan ? "justify-end" : "justify-start")}
      >
        {label}
        <span aria-hidden className={urut?.kolom === kolom ? "text-white" : "opacity-50"}>
          {urut?.kolom === kolom ? (urut.arah === 1 ? "▲" : "▼") : "↕"}
        </span>
      </button>
    </th>
  );
  const sel = "border-b border-r border-[#CBD5DF] px-3 py-1.5 last:border-r-0";
  const selTotal = "border-r border-t-2 border-r-[#CBD5DF] border-t-accent-blue px-3 py-2 last:border-r-0";
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
        <PilihPihak item={item} saudara={saudara} onPilih={onPilih} />
        <label className="flex items-center gap-1.5 font-sans text-[11.5px] font-semibold text-text-muted">
          Vendor
          <select className="input !w-auto min-w-[220px] !py-1 !text-[12px] text-text-primary" value={vendor} onChange={(e) => setVendor(e.target.value)}>
            <option value="">Semua vendor ({namaVendor.length})</option>
            {namaVendor.map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <span className="ml-auto font-sans text-[11px] text-text-muted">
          {grup.length} dari {members.length} PO
        </span>
      </div>
      <div className="overflow-x-auto rounded-md border border-[#CBD5DF]">
        <table className="w-full border-collapse font-sans text-[11.5px]">
          <thead className="bg-[#0E1525] text-[10.5px] text-[#94A3B8]">
            <tr>
              {kepala("nama", "Vendor / Warna · lengan", false)}
              {kepala("roll", "Roll")}
              {kepala("kg", "Kg (est.)")}
              {kepala("pcs", "Pcs (est.)")}
              {kepala("nilai", "Nilai")}
            </tr>
          </thead>
          <tbody>
            {grup.map((g) => (
              <Fragment key={g.id}>
                <tr className="bg-[#F2F5F8] font-semibold text-text-primary">
                  <td className={sel}>
                    {g.nama} <span className="ml-1 font-mono text-[10px] font-normal text-text-muted">{g.id}</span>
                  </td>
                  <td className={sel + " text-right font-mono"}>{roll(g.roll)}</td>
                  <td className={sel + " text-right font-mono"}>{bulat(g.kg)}</td>
                  <td className={sel + " text-right font-mono"}>{bulat(g.pcs)}</td>
                  <td className={sel + " text-right font-mono"}>{formatRupiah(g.nilai)}</td>
                </tr>
                {g.baris.map((b) => (
                  <tr key={b.nama}>
                    <td className={sel + " pl-7"}>{b.nama}</td>
                    <td className={sel + " text-right font-mono"}>{roll(b.roll)}</td>
                    <td className={sel + " text-right font-mono"}>{bulat(b.kg)}</td>
                    <td className={sel + " text-right font-mono"}>{bulat(b.pcs)}</td>
                    <td className={sel} />
                  </tr>
                ))}
              </Fragment>
            ))}
            <tr className="bg-info-bg font-semibold text-text-primary">
              <td className={selTotal}>{vendor ? `Total ${vendor}` : "Total"}</td>
              <td className={selTotal + " text-right font-mono"}>{roll(jumlah("roll"))}</td>
              <td className={selTotal + " text-right font-mono"}>{bulat(jumlah("kg"))}</td>
              <td className={selTotal + " text-right font-mono"}>{bulat(jumlah("pcs"))}</td>
              <td className={selTotal + " text-right font-mono"}>{formatRupiah(jumlah("nilai"))}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Jendela "Lihat detail": ringkasan, alur approval (siapa/kapan), dan rincian PO. `luas` (Procurement): popup lebar, pemilih
 *  supplier/vendor, dan rincian yang bisa difilter dan diurutkan. */
function DetailModal({ item, onClose, luas, saudara, onPilih }: { item: Item; onClose: () => void; luas: boolean; saudara: Item[]; onPilih: (it: Item) => void }) {
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const detail = mrpDetailFor(item.mrpId, mrpDetails);
  const st = item.state;
  const boxes = approvalBoxes(item.po, st);
  const members = membersByRoll(item);
  const totalRoll = item.type === "MATERIAL" ? members.reduce((sum, m) => sum + (m.po as MaterialPO).rollCount, 0) : 0;
  const totalPcs = item.type === "MATERIAL" ? members.reduce((sum, m) => sum + materialPoPcs(m.po as MaterialPO, detail?.aduanRows ?? []), 0) : 0;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B131B]/45 p-4" onClick={onClose}>
      <div className={"flex max-h-[88vh] w-full flex-col rounded-lg bg-white shadow-[0_8px_24px_rgba(11,19,27,.2)] " + (luas ? "max-w-[1100px]" : "max-w-[760px]")} onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3 border-b border-border-subtle px-5 py-3.5">
          <div>
            <div className="font-sans text-[14px] font-semibold text-text-primary">{itemTitle(item)}</div>
            <div className="mt-0.5 font-sans text-[11.5px] text-text-muted">{item.type === "MATERIAL" ? "PO Material" : "PO Produksi"} · {itemSubtitle(item)}</div>
          </div>
          <button onClick={onClose} className="rounded-md border border-[#CBD5DF] bg-white px-2.5 py-1 font-sans text-[11px] font-semibold text-action-primary">
            Tutup
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">
          <div className={"grid grid-cols-2 gap-3 " + (item.type === "MATERIAL" ? "md:grid-cols-5" : "md:grid-cols-4")}>
            {[
              ["Nilai PO", formatRupiah(item.amount)],
              ["Level approval", st.legacy || st.level == null ? "Alur lama" : `Level ${st.level}`],
              ["Tanggal PO", detail?.dates.poSent ? formatDate(detail.dates.poSent) : "—"],
              [item.type === "MATERIAL" ? "Total roll" : "Total qty", item.type === "MATERIAL" ? `${totalRoll.toLocaleString("id-ID", { maximumFractionDigits: 1 })} roll` : `${(item.po as MaklonPO).qty.toLocaleString("id-ID")} pcs`],
              ...(item.type === "MATERIAL" ? [["Qty produksi (est.)", `${totalPcs.toLocaleString("id-ID")} pcs`]] : []),
            ].map(([k, v]) => (
              <div key={k} className="rounded-md border border-[#E4E8EE] bg-[#FBFCFD] px-3 py-2">
                <div className="font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">{k}</div>
                <div className="mt-0.5 font-mono text-[12.5px] font-semibold text-text-primary">{v}</div>
              </div>
            ))}
          </div>
          <div className="mt-2 font-sans text-[11.5px] text-text-muted">
            Status: <span className="font-semibold text-text-primary">{poApprovalSummary(st)}</span>
            {st.slaDueAt && (
              <span className={st.overdue ? " font-semibold text-danger-fg" : ""}>
                {" "}
                · {st.overdue ? "Lewat SLA" : "Batas SLA"} {fmtTime(st.slaDueAt)}
              </span>
            )}
          </div>
          {st.rejected && st.rejectNote && (
            <div className="mt-2 rounded-md border border-[#EFC9C4] bg-danger-bg px-3 py-1.5 font-sans text-[11.5px] text-danger-fg">
              Ditolak {st.rejectedBy ? APPROVAL_ROLE_LABEL[st.rejectedBy] : ""}: {st.rejectNote}
            </div>
          )}

          <div className="mt-5">
            <SectionLabel>Alur approval</SectionLabel>
            {luas ? (
              <AlurStatus boxes={boxes} state={st} />
            ) : (
              <ol className="flex flex-col">
                {boxes.map((b, i) => {
                  const tone = boxTone(b, st);
                  return (
                    <li key={i} className="flex items-start gap-3 border-t border-[#F1F4F7] py-2 first:border-t-0">
                      <span className={"mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full font-sans text-[11px] font-bold " + TONE_CLASS[tone]}>{TONE_ICON[tone]}</span>
                      <div className="min-w-0 flex-1">
                        <div className="font-sans text-[12px] font-semibold text-text-primary">{b.step === 1 && b.state === "SUBMITTED" ? "Diajukan · Procurement" : b.role}</div>
                        <div className="font-sans text-[11.5px] text-[#31414F]">
                          {b.state === "PENDING" ? <span className="text-text-muted">Belum disetujui — menunggu {b.name}</span> : b.name}
                        </div>
                      </div>
                      <div className="shrink-0 font-sans text-[11px] text-text-muted">{b.date ? formatDate(b.date) : ""}</div>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>

          <div className="mt-5">
            <SectionLabel>Rincian PO</SectionLabel>
            {luas && item.type === "MAKLON" && (
              <div className="mb-2">
                <PilihPihak item={item} saudara={saudara} onPilih={onPilih} />
              </div>
            )}
            {luas && item.type === "MATERIAL" ? (
              <RincianMaterial item={item} aduanRows={detail?.aduanRows ?? []} saudara={saudara} onPilih={onPilih} />
            ) : item.type === "MATERIAL" ? (
              <div className="flex flex-col gap-4">
                {members.map((m) => (
                  <div key={m.id} className="overflow-hidden rounded-md border border-[#E4E8EE]">
                    <div className="flex items-baseline justify-between bg-[#F2F5F8] px-3 py-1.5 font-sans text-[11.5px]">
                      <span className="font-semibold text-text-primary">
                        {m.vendor} <span className="ml-1 font-mono text-[10px] font-normal text-text-muted">{m.id}</span>
                      </span>
                      <span className="font-mono text-[11px] text-text-muted">{formatRupiah(m.amount)}</span>
                    </div>
                    <table className="w-full border-collapse font-sans text-[11.5px]">
                      <thead>
                        <tr className="text-left text-text-muted">
                          <th className="px-3 py-1 font-medium">Warna · lengan</th>
                          <th className="px-3 py-1 text-right font-medium">Roll</th>
                          <th className="px-3 py-1 text-right font-medium">Kg (est.)</th>
                          <th className="px-3 py-1 text-right font-medium">Pcs (est.)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(m.po as MaterialPO).colorBreakdown.map((c) => (
                          <tr key={c.warna + c.lengan} className="border-t border-[#F1F4F7]">
                            <td className="px-3 py-1">
                              {c.warna} · {c.lengan}
                            </td>
                            <td className="px-3 py-1 text-right font-mono">{c.rollCount.toLocaleString("id-ID", { maximumFractionDigits: 1 })}</td>
                            <td className="px-3 py-1 text-right font-mono">{(c.rollCount * ROLL_KG_ESTIMATE).toLocaleString("id-ID", { maximumFractionDigits: 0 })}</td>
                            <td className="px-3 py-1 text-right font-mono">
                              {(materialPoColorPcs(m.po as MaterialPO, detail?.aduanRows ?? []).find((x) => x.warna === c.warna && x.lengan === c.lengan)?.pcs ?? 0).toLocaleString("id-ID")}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ))}
              </div>
            ) : (
              <div className="rounded-md border border-[#E4E8EE] px-3 py-2 font-sans text-[11.5px] text-[#31414F]">
                <div>
                  Vendor produksi: <span className="font-semibold">{item.vendor}</span>
                </div>
                <div>
                  Total qty: <span className="font-mono font-semibold">{(item.po as MaklonPO).qty.toLocaleString("id-ID")} pcs</span>
                </div>
                <div>Kategori: {detail?.mrp.kategori ?? "—"}</div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Antrean approval PO untuk satu portal (Procurement Level 2 / SCM & Finance Level 3 / GM Level 4).
 *  Dua sub-tab (PO Material / PO Produksi); tiap tab: (1) menunggu persetujuan portal ini, (2) khusus Procurement --
 *  PO ditolak yang perlu diajukan ulang, (3) sedang berjalan di langkah lain (info), (4) sudah selesai. Aksi lewat
 *  approvePoStep / rejectPoStep / resubmitPo (Matriks Approval PO, migration 0055). */
export function PoApprovalQueue({ role }: { role: ApprovalRole }) {
  useMaklonFollowSync();
  const materialPOs = useMrpStore((s) => s.materialPOs);
  const maklonPOs = useMrpStore((s) => s.maklonPOs);
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const approvePoStep = useMrpStore((s) => s.approvePoStep);
  const rejectPoStep = useMrpStore((s) => s.rejectPoStep);
  const resubmitPo = useMrpStore((s) => s.resubmitPo);

  const [tab, setTab] = useState<"MATERIAL" | "MAKLON">("MATERIAL");
  const [detailItem, setDetailItem] = useState<Item | null>(null);
  // Baris yang SEDANG diproses (per baris, bukan satu id global): tombol baris lain tetap normal; `bulk` = kemajuan "Setujui MRP ini / semua".
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [bulk, setBulk] = useState<{ done: number; total: number } | null>(null);
  const search = "";
  const [error, setError] = useState<string | null>(null);
  const markBusy = (ids: string[], on: boolean) =>
    setBusyIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  const [rejecting, setRejecting] = useState<Item | null>(null);
  const [rejectNote, setRejectNote] = useState("");

  const items = useMemo<Item[]>(() => {
    const out: Item[] = [];
    const groups = new Map<string, Item>();
    for (const p of materialPOs) {
      if (p.status === "CANCELLED") continue;
      const state = poApprovalState(p);
      const it: Item = { type: "MATERIAL", id: p.id, mrpId: p.mrpId, vendor: VENDOR_PRODUKSI[p.vendorProduksi]?.name ?? p.vendorProduksi, supplier: p.supplier, amount: p.amount, po: p, state };
      if (state.legacy) {
        out.push({ ...it, members: [it] });
        continue;
      }
      // Satu baris per MRP + supplier + posisi approval yang sama.
      const key = [p.mrpId, p.supplier, p.approved, state.rejected, state.currentStep, state.pendingRoles.join("+"), state.level].join("|");
      const g = groups.get(key);
      if (!g) {
        const grouped: Item = { ...it, members: [it] };
        groups.set(key, grouped);
        out.push(grouped);
      } else {
        g.members!.push(it);
        g.amount += it.amount;
      }
    }
    for (const p of maklonPOs) {
      out.push({ type: "MAKLON", id: p.id, mrpId: p.mrpId, vendor: VENDOR_PRODUKSI[p.vendorProduksi]?.name ?? p.vendorProduksi, amount: p.amount, po: p, state: poApprovalState(p) });
    }
    return out;
  }, [materialPOs, maklonPOs]);

  // Portal SCM dibedakan per username (scm02 = Asisten Manager L2, scm01 = SCM Manager L3); akun utama SCM tidak bisa menyetujui.
  const scmUsername = useInternalAuthStore((s) => s.actors.scm?.username);
  const scmPosition = scmPositionOf(scmUsername);
  const isMine = (i: Item) =>
    !i.po.approved && !i.state.legacy && !i.state.rejected && i.state.pendingRoles.includes(role) && (role !== "scm" || scmMayActAtStep(scmUsername, i.state.currentStep));

  // Label jabatan penyetuju di judul/konfirmasi: portal SCM memakai jabatan akun yang login (Asisten Manager / SCM Manager).
  const roleLabel = role === "scm" ? (scmPosition ? SCM_POSITION_LABEL[scmPosition] : "SCM") : APPROVAL_ROLE_LABEL[role];

  const needle = search.trim().toLowerCase();
  const matchesSearch = (i: Item) =>
    !needle || [i.mrpId, i.vendor, i.supplier ?? "", i.id, ...(i.members ?? []).flatMap((m) => [m.vendor, m.id])].some((t) => t.toLowerCase().includes(needle));
  const tabItems = items.filter((i) => i.type === tab && matchesSearch(i));
  const mine = tabItems.filter(isMine);
  const rejected = role === "procurement" ? tabItems.filter((i) => !i.po.approved && i.state.rejected) : [];
  // `state.approved` (bukan hanya flag po.approved): persetujuan terakhir yang baru dicatat secara optimistic langsung terhitung selesai.
  const others = tabItems.filter((i) => !i.state.approved && !i.state.legacy && !i.state.rejected && !isMine(i));
  // Sudah tuntas SEMUA level (approved=true). Legacy (PO sebelum matriks ini ada) TIDAK ikut -- tidak ada chain-nya.
  const done = tabItems.filter((i) => i.state.approved && !i.state.legacy);
  const totalMine = mine.reduce((s, i) => s + i.amount, 0);
  const overdueMine = mine.filter((i) => i.state.overdue).length;

  async function run(item: Item, fn: () => Promise<void>) {
    markBusy([item.id], true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Aksi gagal.");
    } finally {
      markBusy([item.id], false);
    }
  }

  // Setujui sekaligus satu daftar PO (semua yang menunggu / semua PO satu MRP). `scope` hanya untuk teks konfirmasi.
  async function approveItems(list: Item[], scope?: string) {
    if (list.length === 0) return;
    const ok = await confirmDialog({
      title: scope ? `Setujui ${list.length} PO di MRP ${scope}?` : `Setujui ${list.length} PO sekaligus?`,
      message: `Total ${formatRupiah(list.reduce((s, i) => s + i.amount, 0))}, disetujui sebagai ${roleLabel}.`,
      confirmLabel: scope ? "Setujui MRP ini" : "Setujui semua",
    });
    if (!ok) return;
    setError(null);
    markBusy(list.map((i) => i.id), true);
    setBulk({ done: 0, total: list.length });
    let finished = 0;
    for (const it of list) {
      try {
        await approvePoStep(it.type, it.id, role);
      } catch (e) {
        setError(`${it.id}: ${e instanceof Error ? e.message : "gagal"}`);
        break;
      } finally {
        markBusy([it.id], false);
      }
      finished++;
      setBulk({ done: finished, total: list.length });
    }
    // Sisa yang tidak sempat diproses (berhenti karena error) dilepas lagi.
    markBusy(list.map((i) => i.id), false);
    setBulk(null);
  }

  // Redesign 2026-11-16 (pola PPIC, owner: "SCM hanya approval dan monitoring, tampilan sama dengan modul lain"): empat bagian terpisah
  // (menunggu Anda, ditolak, langkah lain, selesai) jadi SATU tabel bersama per tab. Posisi tiap baris jadi filter "Posisi"; kartu di atas diklik
  // = filter Posisi; bawaan = "Menunggu Anda". Aksi (Lihat detail, Setujui, Tolak, Ajukan ulang) tetap per baris, logika tidak berubah.
  const qtyOfItem = (it: Item): number => (it.type === "MAKLON" ? (it.po as MaklonPO).qty : (it.members ?? [it]).reduce((s, m) => s + (m.po as MaterialPO).rollCount, 0));
  const showPcs = tab === "MATERIAL";
  const pcsOfItem = (it: Item): number =>
    it.type === "MAKLON" ? (it.po as MaklonPO).qty : (it.members ?? [it]).reduce((s, m) => s + materialPoPcs(m.po as MaterialPO, mrpDetailFor(m.mrpId, mrpDetails)?.aduanRows ?? []), 0);
  const POS_MINE = "Menunggu Anda";
  const POS_REJECTED = "Ditolak";
  const POS_OTHER = "Di langkah lain";
  const POS_DONE = "Selesai";
  const positionOf = (i: Item): string => (isMine(i) ? POS_MINE : i.state.rejected && !i.po.approved ? POS_REJECTED : i.state.approved ? POS_DONE : POS_OTHER);
  const createdOf = (id: string) => mrpDetails.find((d) => d.mrp.id === id)?.dates?.created;
  const tableItems = tabItems
    .filter((i) => !i.state.legacy)
    .sort((a, b) => compareNewestFirst(createdOf(a.mrpId), a.mrpId, createdOf(b.mrpId), b.mrpId));
  const [preset, setPreset] = useState<{ nonce: number; filters: Record<string, string[]>; card: string }>({ nonce: 0, filters: {}, card: "" });
  // Bawaan: kalau ada PO yang menunggu akun ini, tabel langsung menyaring "Menunggu Anda" (sekali saat data pertama tersedia).
  const autoPreset = useRef(false);
  const mineCount = mine.length;
  useEffect(() => {
    if (autoPreset.current || mineCount === 0) return;
    autoPreset.current = true;
    const t = setTimeout(() => setPreset((p) => ({ nonce: p.nonce + 1, filters: { Posisi: [POS_MINE] }, card: "mine" })), 0);
    return () => clearTimeout(t);
  }, [mineCount]);
  const [shownKeys, setShownKeys] = useState<Set<string> | null>(null);
  const shownMine = mine.filter((i) => !shownKeys || shownKeys.has(i.id));
  const cardClick = (card: string, pos: string) =>
    setPreset((p) => (p.card === card ? { nonce: p.nonce + 1, filters: {} as Record<string, string[]>, card: "" } : { nonce: p.nonce + 1, filters: { Posisi: [pos] }, card }));

  // Tampilan daftar rapi seperti tabel PO Material (owner 2026-12-05), hanya di halaman Purchase Order Procurement; portal SCM dan GM tetap.
  const tidy = role === "procurement";
  const angka = (teks: string, kelas = "font-mono") => (tidy ? teks : <span className={kelas}>{teks}</span>);
  const total = (n: number, format: (n: number) => string) => (tidy ? format(n) : <span className="font-semibold">{format(n)}</span>);
  // Isi Status di baris kelompok: posisi semua PO di kelompok itu, satu posisi satu baris (jumlah ditulis kalau lebih dari satu posisi).
  // PO yang sedang di langkah penyetuju lain ditulis dengan NAMA penyetuju yang ditunggu (owner 2026-12-07), mis. "Menunggu FAT Manager", bukan "Di langkah lain".
  const approverName = (r: string, step: number | null): string =>
    r === "finance" ? "FAT Manager" : r === "scm" ? (step === 2 ? "Asisten Manager SCM" : "SCM Manager") : r === "gm" ? "General Manager" : "Procurement";
  const labelOf = (i: Item): string => {
    const p = positionOf(i);
    if (p !== POS_OTHER) return p;
    const who = i.state.pendingRoles.map((r) => approverName(r, i.state.currentStep)).join(" + ");
    return who ? `Menunggu ${who}` : p;
  };
  const positionTally = (rows: Item[]) => {
    const toneOf = (label: string): "warning" | "danger" | "neutral" | "success" =>
      label === POS_MINE ? "warning" : label === POS_REJECTED ? "danger" : label === POS_DONE ? "success" : "neutral";
    // Urutan: Menunggu Anda, Ditolak, lalu tiap penyetuju yang ditunggu (urutan kemunculan), terakhir Selesai.
    const counts = new Map<string, number>();
    for (const r of rows) counts.set(labelOf(r), (counts.get(labelOf(r)) ?? 0) + 1);
    const rank = (l: string) => (l === POS_MINE ? 0 : l === POS_REJECTED ? 1 : l === POS_DONE ? 3 : 2);
    const entries = Array.from(counts.entries()).sort((a, b) => rank(a[0]) - rank(b[0]));
    return (
      <span className="inline-flex flex-col items-center gap-1 align-middle">
        {entries.map(([label, n]) => (
          <StatusPill key={label} tone={toneOf(label)} className="min-w-[128px] justify-center whitespace-nowrap border border-current/40">
            {entries.length > 1 ? `${n} ${label}` : label}
          </StatusPill>
        ))}
      </span>
    );
  };

  const sebutan = tab === "MATERIAL" ? "Supplier" : "Vendor";
  const pihak = (i: Item): string => (i.type === "MATERIAL" ? i.supplier ?? i.vendor : i.vendor);

  const columns: ColumnDef<Item>[] = [
    {
      key: "sysadmin",
      label: "Aksi Sysadmin",
      default: true,
      sysadmin: true,
      render: (it) => (it.type === "MATERIAL" ? (it.members ?? [it]).map((m) => <SysadminPanel key={m.id} actions={materialPoCorrections(m.po as MaterialPO)} />) : <SysadminPanel actions={maklonPoCorrections(it.po as MaklonPO)} />),
    },
    { key: "mrp", label: "No. MRP", default: false, aggregate: aggSame((i) => i.mrpId), render: (i) => angka(i.mrpId) },
    tidy
      ? {
          key: "jumlah",
          label: `Jumlah ${sebutan}`,
          default: true,
          aggregate: (rows: Item[]) => `${new Set(rows.map(pihak)).size} ${sebutan}`,
          render: (i: Item) => <span title={pihak(i)}>1 {sebutan}</span>,
          sortValue: pihak,
        }
      : { key: "po", label: "No PO / Vendor", default: true, render: (i: Item) => <span className="block max-w-[360px] truncate font-mono text-[11px] text-text-muted" title={itemSubtitle(i)}>{itemSubtitle(i)}</span> },
    {
      key: "qty",
      label: showPcs ? "Roll" : "Qty (pcs)",
      default: true,
      align: "right",
      aggregate: aggSum((i) => qtyOfItem(i), (n) => total(n, formatPcs)),
      render: (i) => angka(formatPcs(qtyOfItem(i))),
    },
    ...(showPcs
      ? [
          {
            key: "pcs",
            label: "Qty Produksi (pcs)",
            default: true,
            align: "right" as const,
            info: { title: "Qty Produksi", body: <p>Estimasi pcs dari roll PO ini: jumlah roll x pcs per roll di aduan pola vendor produksi yang sama (target rencana MRP).</p> },
            aggregate: aggSum<Item>((i) => pcsOfItem(i), (n) => total(n, formatPcs)),
            render: (i: Item) => angka(formatPcs(pcsOfItem(i))),
          },
        ]
      : []),
    { key: "nilai", label: "Nilai", default: true, align: "right", aggregate: aggSum((i) => i.amount, (n) => total(n, formatRupiah)), render: (i) => angka(formatRupiah(i.amount), "font-mono font-medium") },
    {
      key: "status",
      label: "Status Approval",
      default: true,
      aggregate: tidy ? positionTally : undefined,
      render: (it) => (
        <div>
          <ApprovalProgress po={it.po} state={it.state} satuPerBaris={tidy} />
          {it.state.slaDueAt && !it.state.approved && (
            <div className={"mt-1 text-[10px] " + (it.state.overdue ? "font-semibold text-danger-fg" : "text-text-muted")}>
              {it.state.overdue ? "⚠ Lewat SLA · " : "Batas SLA · "}
              {fmtTime(it.state.slaDueAt)}
            </div>
          )}
          {it.state.rejected && it.state.rejectNote && (
            <div className={(tidy ? "mx-auto " : "") + "mt-1 max-w-[320px] whitespace-normal rounded-md border border-[#EFC9C4] bg-danger-bg px-2 py-1 text-[10.5px] text-danger-fg"}>
              Ditolak {it.state.rejectedBy ? APPROVAL_ROLE_LABEL[it.state.rejectedBy] : ""}: {it.state.rejectNote}
            </div>
          )}
        </div>
      ),
    },
    {
      key: "aksi",
      label: "Aksi",
      default: true,
      // Baris MRP juga punya "Lihat detail" (owner 2026-12-05): membuka PO pertama MRP itu, supplier/vendor lain dipilih di dalam popup.
      aggregate: tidy
        ? (rows: Item[]) =>
            new Set(rows.map((r) => r.mrpId)).size === 1 ? (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  setDetailItem(rows[0]);
                }}
                className={DETAIL_BTN}
              >
                Lihat detail
              </button>
            ) : null
        : undefined,
      render: (it) => {
        const busy = busyIds.has(it.id);
        const pos = positionOf(it);
        return (
          <div className="flex items-center justify-end gap-2 whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
            <button onClick={() => setDetailItem(it)} className={DETAIL_BTN}>
              Lihat detail
            </button>
            {pos === POS_MINE && (
              <>
                <button
                  onClick={() => {
                    setRejecting(it);
                    setRejectNote("");
                  }}
                  disabled={busy}
                  className={REJECT_BTN}
                >
                  Tolak
                </button>
                <button onClick={() => run(it, async () => await approvePoStep(it.type, it.id, role))} disabled={busy} className={OUTLINE_BTN}>
                  {busy ? <Spinner label="Memproses…" /> : "Setujui"}
                </button>
              </>
            )}
            {pos === POS_REJECTED && role === "procurement" && (
              <button onClick={() => run(it, async () => await resubmitPo(it.type, it.id))} disabled={busy} className={OUTLINE_BTN}>
                {busy ? <Spinner label="Memproses…" /> : "Ajukan ulang"}
              </button>
            )}
          </div>
        );
      },
    },
  ];

  const noun = tab === "MATERIAL" ? "PO Material" : "PO Produksi";

  return (
    <div className="flex flex-col gap-4">
      <MatrixReference />
      {role === "scm" && (
        <div className="rounded-md border border-[#CFE0EF] bg-info-bg px-4 py-2.5 font-sans text-[11.5px] leading-[1.5] text-info-fg">
          {scmPosition ? (
            <>
              Anda login sebagai <b>{scmUsername}</b> — <b>{SCM_POSITION_LABEL[scmPosition]}</b>: hanya PO di langkah {scmPosition === "asisten" ? "Level 2" : "Level 3 (SCM Manager)"} yang bisa Anda setujui atau tolak.
            </>
          ) : (
            <>Akun ini tidak bisa menyetujui PO. Login dengan akun bernama: <b>scm02</b> (Asisten Manager, Level 2) atau <b>scm01</b> (SCM Manager, Level 3).</>
          )}
        </div>
      )}
      <Tabs
        items={[
          // Badge tab = PO yang approval-nya masih berjalan di semua level (bukan hanya giliran role ini), tetap ada selama belum tuntas (owner 2026-11-02).
          { key: "MATERIAL", label: "PO Material", badge: countPoInProgress(materialPOs, maklonPOs, "MATERIAL") },
          { key: "MAKLON", label: "PO Produksi", badge: countPoInProgress(materialPOs, maklonPOs, "MAKLON") },
        ]}
        active={tab}
        onChange={(key) => setTab(key as "MATERIAL" | "MAKLON")}
      />
      {error && <div className="rounded-md border border-danger bg-danger-bg px-4 py-2.5 font-sans text-[12px] text-danger-fg">{error}</div>}
      {bulk && (
        <div className="rounded-md border border-[#CFE0EF] bg-info-bg px-4 py-2.5 font-sans text-[12px] text-info-fg">
          <div className="flex items-center justify-between">
            <Spinner label={`Memproses ${bulk.done} dari ${bulk.total} PO…`} />
            <span className="text-[11px]">Jangan tutup halaman</span>
          </div>
          <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white">
            <div className="h-full rounded-full bg-accent-blue transition-all" style={{ width: `${(bulk.done / bulk.total) * 100}%` }} />
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <KpiCard label="Menunggu Anda" value={mine.length} sub={`${formatRupiah(totalMine)}${overdueMine > 0 ? ` · ${overdueMine} lewat SLA` : ""}`} accent="orange" active={preset.card === "mine"} onClick={() => cardClick("mine", POS_MINE)} />
        {role === "procurement" ? (
          <KpiCard label="Ditolak" value={rejected.length} sub="perlu diperbaiki dan diajukan ulang" accent="purple" active={preset.card === "rejected"} onClick={() => cardClick("rejected", POS_REJECTED)} />
        ) : (
          <KpiCard label="Lewat SLA" value={overdueMine} sub="dari yang menunggu Anda" accent="purple" />
        )}
        <KpiCard label="Di langkah lain" value={others.length} sub="menunggu approver lain" accent="blue" active={preset.card === "other"} onClick={() => cardClick("other", POS_OTHER)} />
        <KpiCard label="Selesai" value={done.length} sub="semua level" accent="teal" active={preset.card === "done"} onClick={() => cardClick("done", POS_DONE)} />
      </div>

      <DataTable<Item>
        title={`${noun} — persetujuan ${roleLabel}`}
        headerActions={
          shownMine.length > 1 ? (
            <button onClick={() => approveItems(shownMine)} disabled={bulk != null} className={OUTLINE_BTN + " !w-auto px-3"}>
              {bulk ? <Spinner label="Memproses…" /> : `Setujui yang tampil (${shownMine.length})`}
            </button>
          ) : undefined
        }
        columns={columns}
        rows={tableItems}
        keyOf={(i) => i.id}
        firstColumnLabel={tidy ? "No. MRP" : tab === "MATERIAL" ? "Supplier" : "Vendor Produksi"}
        firstColumnRender={(i) => <span className={tidy ? "font-medium" : "font-semibold"}>{i.type === "MATERIAL" ? i.supplier ?? i.vendor : i.vendor}</span>}
        filterDefs={[
          { label: "Posisi", options: [POS_MINE, POS_REJECTED, POS_OTHER, POS_DONE].filter((p) => tableItems.some((i) => positionOf(i) === p)), test: (i, v) => positionOf(i) === v },
          { label: "No. MRP", options: Array.from(new Set(tableItems.map((i) => i.mrpId))), test: (i, v) => i.mrpId === v },
          { label: tab === "MATERIAL" ? "Supplier" : "Vendor", options: Array.from(new Set(tableItems.map((i) => (i.type === "MATERIAL" ? i.supplier ?? "" : i.vendor)))).filter(Boolean).sort(), test: (i, v) => (i.type === "MATERIAL" ? i.supplier ?? "" : i.vendor) === v },
          { label: "Status approval", options: Array.from(new Set(tableItems.map((i) => poApprovalSummary(i.state)))), test: (i, v) => poApprovalSummary(i.state) === v },
        ]}
        filterPreset={preset}
        defaultGroupBy={["No. MRP"]}
        search={{ placeholder: "Cari No. MRP, vendor, supplier, atau No. PO…", getText: (i) => [i.mrpId, i.vendor, i.supplier ?? "", i.id, ...(i.members ?? []).flatMap((m) => [m.vendor, m.id])].join(" ") }}
        onFilteredRows={(list) => setShownKeys(new Set(list.map((i) => i.id)))}
        emptyText={`Tidak ada ${noun} untuk filter ini.`}
        nowrap={tidy}
        tidy={tidy}
      />

      {detailItem && (
        <DetailModal
          key={detailItem.id}
          item={detailItem}
          onClose={() => setDetailItem(null)}
          luas={role === "procurement"}
          saudara={tableItems.filter((i) => i.type === detailItem.type && i.mrpId === detailItem.mrpId)}
          onPilih={setDetailItem}
        />
      )}

      {rejecting && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B131B]/45 p-4" onClick={() => setRejecting(null)}>
          <div className="w-full max-w-[440px] rounded-lg bg-white shadow-[0_8px_24px_rgba(11,19,27,.2)]" onClick={(e) => e.stopPropagation()}>
            <div className="border-b border-border-subtle px-5 py-3.5 font-sans text-[13px] font-semibold text-text-primary">Tolak {noun} {itemTitle(rejecting)}</div>
            <div className="px-5 py-4">
              <div className="font-sans text-[11.5px] text-text-muted">PO kembali ke Procurement untuk diperbaiki; approval mulai lagi dari awal setelah diajukan ulang. Alasan wajib diisi.</div>
              <textarea value={rejectNote} onChange={(e) => setRejectNote(e.target.value)} rows={3} className="input mt-2 w-full" placeholder="Alasan penolakan…" autoFocus />
            </div>
            <div className="flex justify-end gap-2 border-t border-border-subtle px-5 py-3.5">
              <button onClick={() => setRejecting(null)} className="rounded-md border border-[#CBD5DF] bg-white px-3.5 py-[7px] font-sans text-xs font-semibold text-action-primary">
                Batal
              </button>
              <Button
                onClick={() => {
                  const it = rejecting;
                  const note = rejectNote.trim();
                  if (!note) return;
                  setRejecting(null);
                  void run(it, async () => {
                    await rejectPoStep(it.type, it.id, role, note);
                  });
                }}
                disabled={!rejectNote.trim()}
                variant="danger"
                size="sm"
              >
                Tolak PO
              </Button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}
