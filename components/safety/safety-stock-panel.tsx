"use client";

import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { KpiCard } from "@/components/ui/kpi-card";
import { StatusPill } from "@/components/ui/status-pill";
import { alertDialog, confirmDialog } from "@/components/ui/confirm-dialog";
import { DataTable, aggSum, type ColumnDef, type FilterDef } from "@/components/mrp/data-table";
import { useMrpStore } from "@/lib/mrp/store";
import { SIZE_ORDER, formatDateTime, poDisplayNo } from "@/lib/mrp/derive";
import type { Lengan } from "@/lib/mrp/types";
import { orderedRollRows, safetyRollRows, safetyTargetMrps, type OrderedRow, type SafetyRollRow } from "@/lib/mrp/safetyStock";

const num = (n: number) => n.toLocaleString("id-ID", { maximumFractionDigits: 2 });
const uniq = (xs: string[]) => Array.from(new Set(xs.filter(Boolean))).sort((a, b) => a.localeCompare(b, "id-ID", { numeric: true }));
const bold = (s: string) => <span className="font-semibold">{s}</span>;
const statusLabel = (r: SafetyRollRow, admin?: boolean) =>
  !admin && r.openQuota ? "Bisa dipakai" : r.status === "Safety" ? "Stok (ditahan)" : r.status === "Disematkan" ? `Untuk ${r.targetMrpId}` : "Milik MRP";

/** Raw Material / stok roll (owner 2026-12-16): roll yang belum di-resting. `admin` = PPIC (bisa menjadikan stok, menambahkan ke MRP, mengembalikan);
 *  tanpa `admin` = portal vendor, hanya melihat. */
export function SafetyStockPanel({ vendorId, admin = false }: { vendorId: string; admin?: boolean }) {
  const invoices = useMrpStore((s) => s.invoices);
  const batches = useMrpStore((s) => s.productionBatches);
  const claims = useMrpStore((s) => s.materialClaimHistory);
  const materialPOs = useMrpStore((s) => s.materialPOs);
  const maklonPOs = useMrpStore((s) => s.maklonPOs);
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const setRollSafety = useMrpStore((s) => s.setRollSafety);

  const rows = useMemo(() => safetyRollRows(vendorId, invoices, batches, claims), [vendorId, invoices, batches, claims]);
  const ordered = useMemo(() => orderedRollRows(vendorId, materialPOs), [vendorId, materialPOs]);

  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [shownKeys, setShownKeys] = useState<string[]>([]);
  const [target, setTarget] = useState("");
  const [reason, setReason] = useState("");
  const [lengan, setLengan] = useState<Lengan>("PENDEK");
  const [ratio, setRatio] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  // Pilihan yang barisnya sudah hilang (mis. baru di-resting vendor) otomatis gugur.
  const selected = rows.filter((r) => picked.has(r.key));
  const targets = admin ? safetyTargetMrps(vendorId, maklonPOs) : [];
  const targetOk = targets.includes(target) ? target : "";

  // Rasio baru (pcs per roll per size) untuk roll yang ditambahkan ke MRP tujuan.
  const targetRows = (mrpDetails.find((d) => d.mrp.id === targetOk)?.aduanRows ?? []).filter((a) => a.vendor === vendorId);
  const rank = (s: string) => (SIZE_ORDER.indexOf(s) >= 0 ? SIZE_ORDER.indexOf(s) : SIZE_ORDER.length);
  const sizes = Array.from(new Set([...SIZE_ORDER, ...targetRows.flatMap((a) => a.sizes.map((s) => s.size))])).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, "id-ID", { numeric: true }));
  const perRoll = sizes.map((size) => ({ size, qty: Math.max(0, Math.round(Number(ratio[size]) || 0)) })).filter((x) => x.qty > 0);
  const pcsPerRoll = perRoll.reduce((s, x) => s + x.qty, 0);

  // Isi awal dari rasio MRP tujuan: warna yang sama didahulukan, kalau tidak ada pakai semua warna di lengan itu.
  function salinRasio() {
    const sameLengan = targetRows.filter((a) => a.lengan === lengan && a.qtyRoll > 0);
    const warna = new Set(selected.map((r) => r.warna));
    const sameWarna = sameLengan.filter((a) => warna.has(a.warna));
    const from = sameWarna.length > 0 ? sameWarna : sameLengan;
    const rolls = from.reduce((s, a) => s + a.qtyRoll, 0);
    if (rolls <= 0) {
      void alertDialog({ title: "Belum ada rasio", message: `${targetOk} belum punya aduan pola lengan ${lengan}. Isi manual.` });
      return;
    }
    const next: Record<string, string> = {};
    for (const size of sizes) {
      const qty = Math.round(from.reduce((s, a) => s + (a.sizes.find((x) => x.size === size)?.qty ?? 0), 0) / rolls);
      if (qty > 0) next[size] = String(qty);
    }
    setRatio(next);
  }

  const of = (status: SafetyRollRow["status"]) => rows.filter((r) => r.status === status);
  const toggle = (key: string, on: boolean) =>
    setPicked((p) => {
      const next = new Set(p);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  const allShownPicked = shownKeys.length > 0 && shownKeys.every((k) => picked.has(k));

  async function apply(mode: "HOLD" | "ASSIGN" | "RELEASE") {
    const perWarna = Array.from(selected.reduce((m, r) => m.set(r.warna, (m.get(r.warna) ?? 0) + 1), new Map<string, number>()), ([w, n]) => `${w}: ${n} roll`);
    const title = mode === "HOLD" ? `Jadikan ${selected.length} roll sebagai stok?` : mode === "ASSIGN" ? `Tambahkan ${selected.length} roll ke ${targetOk}?` : `Kembalikan ${selected.length} roll ke MRP asal?`;
    const message =
      mode === "HOLD"
        ? "Rasio, target pcs, dan PO Produksi MRP asal ikut turun sebanyak roll ini. Vendor bebas memilih code roll warna itu sampai jatahnya penuh; sisanya menjadi stok."
        : mode === "ASSIGN"
          ? `${targetOk} bertambah ${selected.length} roll lengan ${lengan} (${pcsPerRoll} pcs per roll, total ${num(pcsPerRoll * selected.length)} pcs). PO Produksinya ikut naik; pesanan bahan tidak berubah.`
          : "Rasio, target pcs, dan PO Produksi MRP asal dikembalikan. Kalau roll sedang ditambahkan ke MRP lain, tambahannya dicabut.";
    if (!(await confirmDialog({ title, message, details: perWarna, detailsTitle: "Roll per warna", confirmLabel: "Simpan" }))) return;
    setBusy(true);
    try {
      const done = await setRollSafety(
        selected.map((r) => ({ invoiceId: r.invoiceId, warna: r.warna, lengan: r.lengan, rollIndex: r.rollIndex })),
        mode,
        { targetMrpId: targetOk || undefined, reason: reason.trim() || undefined, lengan, perRoll }
      );
      setPicked(new Set());
      setReason("");
      setTarget("");
      setRatio({});
      void alertDialog({ title: "Tersimpan", message: done });
    } catch {
      // Pesan kegagalan sudah ditampilkan store.
    } finally {
      setBusy(false);
    }
  }

  const columns: ColumnDef<SafetyRollRow>[] = [
    { key: "mrp", label: "MRP asal", default: true, sortValue: (r) => r.mrpId, render: (r) => <span className="font-mono">{r.mrpId}</span> },
    { key: "warna", label: "Warna · Lengan", default: true, sortValue: (r) => r.warna, render: (r) => `${r.warna} · ${r.lengan}` },
    { key: "roll", label: "Roll", default: true, align: "right", sortValue: () => 1, aggregate: aggSum(() => 1, (n) => bold(num(n))), render: () => "1" },
    { key: "berat", label: "Berat (kg)", default: true, align: "right", sortValue: (r) => r.beratKg, aggregate: aggSum((r) => r.beratKg, (n) => bold(num(n))), render: (r) => num(r.beratKg) },
    { key: "tahap", label: "Tahap", default: true, sortValue: (r) => r.stage, render: (r) => <StatusPill tone={r.stage === "Diterima" ? "success" : r.stage === "Dikirim" ? "warning" : "neutral"}>{r.stage}</StatusPill> },
    { key: "status", label: "Pemakaian", default: true, sortValue: (r) => statusLabel(r, admin), render: (r) => <StatusPill tone={!admin && r.openQuota ? "success" : r.status === "Safety" ? "danger" : r.status === "Disematkan" ? "info" : "neutral"}>{!admin && r.openQuota ? `Bisa dipakai · jatah ${r.openQuota} roll` : statusLabel(r, admin)}</StatusPill> },
    { key: "alasan", label: "Alasan", default: true, sortValue: (r) => r.reason ?? "", render: (r) => <span className="font-sans text-[11px]">{r.reason || "—"}</span> },
    { key: "supplier", label: "Supplier", default: false, sortValue: (r) => r.supplier, render: (r) => r.supplier },
    { key: "invoice", label: "No invoice", default: false, sortValue: (r) => r.noInvoice, render: (r) => <span className="font-mono">{r.noInvoice}</span> },
    { key: "oleh", label: "Diatur oleh", default: false, sortValue: (r) => r.by ?? "", render: (r) => <span className="font-sans text-[11px]">{r.by ? `${r.by} · ${r.at ? formatDateTime(r.at) : ""}` : "—"}</span> },
  ];

  const filters: FilterDef<SafetyRollRow>[] = [
    { label: "No. MRP", options: uniq(rows.map((r) => r.mrpId)), test: (r, v) => r.mrpId === v },
    { label: "Warna", options: uniq(rows.map((r) => r.warna)), test: (r, v) => r.warna === v },
    { label: "Tahap", options: uniq(rows.map((r) => r.stage)), test: (r, v) => r.stage === v },
    { label: "Pemakaian", options: uniq(rows.map((r) => statusLabel(r, admin))), test: (r, v) => statusLabel(r, admin) === v },
  ];

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiCard label="Roll belum resting" value={rows.length} sub={`${num(rows.reduce((s, r) => s + r.beratKg, 0))} kg`} />
        <KpiCard label="Stok (ditahan)" value={of("Safety").length} sub={admin ? "jumlah yang tidak boleh diproduksi" : "sisa setelah jatah terpenuhi"} />
        <KpiCard label="Ditambahkan ke MRP" value={of("Disematkan").length} sub="roll" />
        <KpiCard label="Masih pesanan" value={num(ordered.reduce((s, r) => s + r.rolls, 0))} sub="belum ada PV" />
      </div>

      {admin && rows.some((r) => r.status !== "MRP" && !r.originCut) && (
        <div className="rounded-md border border-[#F0DFC2] bg-warning-bg px-4 py-2 font-sans text-xs text-warning-fg">
          {rows.filter((r) => r.status !== "MRP" && !r.originCut).length} roll stok belum memotong MRP asal. Pilih roll itu, isi alasan, lalu klik &quot;Jadikan stok&quot; sekali lagi.
        </div>
      )}

      {admin && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle bg-surface-card px-4 py-3 font-sans text-xs">
          <span className="font-semibold text-text-primary">{selected.length} roll dipilih</span>
          <Button size="xs" variant="muted" disabled={shownKeys.length === 0} onClick={() => setPicked(allShownPicked ? new Set() : new Set(shownKeys))}>
            {allShownPicked ? "Batal pilih semua" : `Pilih semua yang tampil (${shownKeys.length})`}
          </Button>
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Alasan, mis. stok PO urgent" className="min-w-[220px] flex-1 rounded-md border border-[#DDE4EB] px-2 py-1" />
          <Button size="xs" variant="primary" disabled={busy || selected.length === 0 || !reason.trim()} title={!reason.trim() ? "Isi alasannya dulu" : undefined} onClick={() => void apply("HOLD")}>
            Jadikan stok
          </Button>
          <select value={targetOk} onChange={(e) => setTarget(e.target.value)} disabled={selected.length === 0} className="rounded-md border border-[#DDE4EB] px-2 py-1">
            <option value="">{targets.length === 0 ? "— tidak ada MRP aktif —" : "— tambahkan ke MRP —"}</option>
            {targets.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
          <Button size="xs" variant="muted" disabled={busy || selected.every((r) => r.status === "MRP")} onClick={() => void apply("RELEASE")}>
            Kembalikan ke MRP asal
          </Button>
          {targetOk && (
            <div className="flex w-full flex-wrap items-end gap-2 border-t border-border-subtle pt-2">
              <label className="flex flex-col gap-0.5 text-text-muted">
                Lengan
                <select value={lengan} onChange={(e) => setLengan(e.target.value as Lengan)} className="rounded-md border border-[#DDE4EB] px-2 py-1 text-text-primary">
                  <option value="PENDEK">PENDEK</option>
                  <option value="PANJANG">PANJANG</option>
                </select>
              </label>
              {sizes.map((size) => (
                <label key={size} className="flex w-14 flex-col gap-0.5 text-text-muted">
                  {size}
                  <input inputMode="numeric" value={ratio[size] ?? ""} onChange={(e) => setRatio((r) => ({ ...r, [size]: e.target.value.replace(/\D/g, "") }))} className="rounded-md border border-[#DDE4EB] px-2 py-1 text-text-primary" />
                </label>
              ))}
              <span className="pb-1 text-text-primary">
                <b>{num(pcsPerRoll)}</b> pcs per roll · total <b>{num(pcsPerRoll * selected.length)}</b> pcs
              </span>
              <Button size="xs" variant="muted" onClick={salinRasio}>
                Salin rasio {targetOk}
              </Button>
              <Button size="xs" variant="primary" className="ml-auto" disabled={busy || selected.length === 0 || pcsPerRoll <= 0} onClick={() => void apply("ASSIGN")}>
                Tambahkan ke {targetOk}
              </Button>
            </div>
          )}
        </div>
      )}

      <DataTable<SafetyRollRow>
        title="Roll belum masuk resting"
        tidy
        whiteRows
        gridScroll
        nowrap
        columns={columns}
        rows={rows}
        keyOf={(r) => r.key}
        firstColumnLabel="Code roll"
        firstColumnRender={(r) => (
          <span className="inline-flex items-center gap-2 font-mono font-medium" onClick={(e) => e.stopPropagation()}>
            {admin && <input type="checkbox" aria-label={`Pilih roll ${r.codeRoll || r.noInvoice}`} checked={picked.has(r.key)} onChange={(e) => toggle(r.key, e.target.checked)} />}
            {r.codeRoll || <span className="font-sans font-normal text-text-muted">belum ada kode</span>}
          </span>
        )}
        filterDefs={filters}
        defaultGroupBy={["No. MRP", "Warna"]}
        onFilteredRows={(list) => setShownKeys(list.map((r) => r.key))}
        search={{ placeholder: "Cari code roll, MRP, warna, supplier…", getText: (r) => `${r.codeRoll} ${r.mrpId} ${r.targetMrpId ?? ""} ${r.warna} ${r.supplier} ${r.noInvoice}` }}
        emptyText="Tidak ada roll yang menunggu resting."
      />

      {ordered.length > 0 && (
        <DataTable<OrderedRow>
          title="Masih pesanan (belum ada PV)"
          tidy
          whiteRows
          nowrap
          columns={[
            { key: "mrp", label: "MRP", default: true, sortValue: (r) => r.mrpId, render: (r) => <span className="font-mono">{r.mrpId}</span> },
            { key: "warna", label: "Warna · Lengan", default: true, sortValue: (r) => r.warna, render: (r) => `${r.warna} · ${r.lengan}` },
            { key: "supplier", label: "Supplier", default: true, sortValue: (r) => r.supplier, render: (r) => r.supplier },
            { key: "roll", label: "Roll", default: true, align: "right", sortValue: (r) => r.rolls, aggregate: aggSum((r) => r.rolls, (n) => bold(num(n))), render: (r) => num(r.rolls) },
          ]}
          rows={ordered}
          keyOf={(r) => r.key}
          firstColumnLabel="No PO"
          firstColumnRender={(r) => <span className="font-mono font-medium">{poDisplayNo(r.poId)}</span>}
          emptyText="Tidak ada."
        />
      )}
    </div>
  );
}
