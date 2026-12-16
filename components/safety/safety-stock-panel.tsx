"use client";

import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { KpiCard } from "@/components/ui/kpi-card";
import { StatusPill } from "@/components/ui/status-pill";
import { alertDialog, confirmDialog } from "@/components/ui/confirm-dialog";
import { DataTable, aggSum, type ColumnDef, type FilterDef } from "@/components/mrp/data-table";
import { useMrpStore } from "@/lib/mrp/store";
import { formatDateTime, poDisplayNo } from "@/lib/mrp/derive";
import { orderedRollRows, safetyRollRows, safetyTargetMrps, type OrderedRow, type SafetyRollRow } from "@/lib/mrp/safetyStock";

const num = (n: number) => n.toLocaleString("id-ID", { maximumFractionDigits: 2 });
const uniq = (xs: string[]) => Array.from(new Set(xs.filter(Boolean))).sort((a, b) => a.localeCompare(b, "id-ID", { numeric: true }));
const bold = (s: string) => <span className="font-semibold">{s}</span>;
const statusLabel = (r: SafetyRollRow) => (r.status === "Safety" ? "Safety (ditahan)" : r.status === "Disematkan" ? `Untuk ${r.targetMrpId}` : "Milik MRP");

/** Raw Material / safety material (owner 2026-12-16): roll yang belum di-resting. `admin` = PPIC (bisa menahan, menyematkan, melepas);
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
  const [busy, setBusy] = useState(false);

  // Pilihan yang barisnya sudah hilang (mis. baru di-resting vendor) otomatis gugur.
  const selected = rows.filter((r) => picked.has(r.key));
  const targets = admin ? safetyTargetMrps(vendorId, selected, mrpDetails, maklonPOs, batches, invoices) : [];
  const targetOk = targets.some((t) => t.mrpId === target) ? target : "";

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
    const title = mode === "HOLD" ? `Tahan ${selected.length} roll sebagai safety?` : mode === "ASSIGN" ? `Sematkan ${selected.length} roll ke ${targetOk}?` : `Lepas ${selected.length} roll?`;
    const message =
      mode === "HOLD"
        ? "Vendor tidak bisa memasukkan roll ini ke produksi sampai Anda menyematkan atau melepasnya."
        : mode === "ASSIGN"
          ? `Roll ini hanya bisa di-resting untuk ${targetOk}. Biaya bahannya ikut ke ${targetOk}.`
          : "Roll kembali menjadi milik MRP pemesannya dan boleh diproduksi.";
    if (!(await confirmDialog({ title, message, details: perWarna, detailsTitle: "Roll per warna", confirmLabel: "Simpan" }))) return;
    setBusy(true);
    try {
      const n = await setRollSafety(
        selected.map((r) => ({ invoiceId: r.invoiceId, warna: r.warna, lengan: r.lengan, rollIndex: r.rollIndex })),
        mode,
        { targetMrpId: targetOk || undefined, reason: reason.trim() || undefined }
      );
      setPicked(new Set());
      setReason("");
      setTarget("");
      void alertDialog({ title: "Tersimpan", message: `${n} roll diperbarui.` });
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
    { key: "status", label: "Pemakaian", default: true, sortValue: (r) => statusLabel(r), render: (r) => <StatusPill tone={r.status === "Safety" ? "danger" : r.status === "Disematkan" ? "info" : "neutral"}>{statusLabel(r)}</StatusPill> },
    { key: "alasan", label: "Alasan", default: true, sortValue: (r) => r.reason ?? "", render: (r) => <span className="font-sans text-[11px]">{r.reason || "—"}</span> },
    { key: "supplier", label: "Supplier", default: false, sortValue: (r) => r.supplier, render: (r) => r.supplier },
    { key: "invoice", label: "No invoice", default: false, sortValue: (r) => r.noInvoice, render: (r) => <span className="font-mono">{r.noInvoice}</span> },
    { key: "oleh", label: "Diatur oleh", default: false, sortValue: (r) => r.by ?? "", render: (r) => <span className="font-sans text-[11px]">{r.by ? `${r.by} · ${r.at ? formatDateTime(r.at) : ""}` : "—"}</span> },
  ];

  const filters: FilterDef<SafetyRollRow>[] = [
    { label: "No. MRP", options: uniq(rows.map((r) => r.mrpId)), test: (r, v) => r.mrpId === v },
    { label: "Warna", options: uniq(rows.map((r) => r.warna)), test: (r, v) => r.warna === v },
    { label: "Tahap", options: uniq(rows.map((r) => r.stage)), test: (r, v) => r.stage === v },
    { label: "Pemakaian", options: uniq(rows.map(statusLabel)), test: (r, v) => statusLabel(r) === v },
  ];

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiCard label="Roll belum resting" value={rows.length} sub={`${num(rows.reduce((s, r) => s + r.beratKg, 0))} kg`} />
        <KpiCard label="Safety (ditahan)" value={of("Safety").length} sub="tidak boleh diproduksi" />
        <KpiCard label="Disematkan ke MRP lain" value={of("Disematkan").length} sub="roll" />
        <KpiCard label="Masih pesanan" value={num(ordered.reduce((s, r) => s + r.rolls, 0))} sub="belum ada PV" />
      </div>

      {admin && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle bg-surface-card px-4 py-3 font-sans text-xs">
          <span className="font-semibold text-text-primary">{selected.length} roll dipilih</span>
          <Button size="xs" variant="muted" disabled={shownKeys.length === 0} onClick={() => setPicked(allShownPicked ? new Set() : new Set(shownKeys))}>
            {allShownPicked ? "Batal pilih semua" : `Pilih semua yang tampil (${shownKeys.length})`}
          </Button>
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Alasan, mis. stok PO urgent" className="min-w-[220px] flex-1 rounded-md border border-[#DDE4EB] px-2 py-1" />
          <Button size="xs" variant="primary" disabled={busy || selected.length === 0 || !reason.trim()} title={!reason.trim() ? "Isi alasannya dulu" : undefined} onClick={() => void apply("HOLD")}>
            Tahan sebagai safety
          </Button>
          <select value={targetOk} onChange={(e) => setTarget(e.target.value)} disabled={selected.length === 0} className="rounded-md border border-[#DDE4EB] px-2 py-1">
            <option value="">{selected.length > 0 && targets.length === 0 ? "— tidak ada MRP dengan jatah cukup —" : "— sematkan ke MRP —"}</option>
            {targets.map((t) => (
              <option key={t.mrpId} value={t.mrpId}>
                {t.label}
              </option>
            ))}
          </select>
          <Button size="xs" variant="primary" disabled={busy || !targetOk} onClick={() => void apply("ASSIGN")}>
            Sematkan
          </Button>
          <Button size="xs" variant="muted" disabled={busy || selected.every((r) => r.status === "MRP")} onClick={() => void apply("RELEASE")}>
            Lepas
          </Button>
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
