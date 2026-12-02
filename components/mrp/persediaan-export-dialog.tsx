"use client";

import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { formatRupiah } from "@/lib/mrp/derive";
import { VENDOR_PRODUKSI } from "@/lib/mrp/seed";
import { filterPersediaan, mrpWeek, type PersediaanFilter, type PersediaanResult } from "@/lib/mrp/persediaanDeliveryFg";

const fmt = (n: number) => n.toLocaleString("id-ID", { maximumFractionDigits: 0 });
const vendorName = (id: string) => VENDOR_PRODUKSI[id]?.name ?? id;

/** Pilihan isi Export Persediaan (owner 2026-12-02): rentang MRP (minggu W paling lama ke terbaru) dan vendor mana saja. Ringkasan jumlah di bawah dihitung dari hasil yang
 *  sudah dihitung sekali (`result`), jadi mengganti pilihan tidak menghitung ulang HPP. */
export function PersediaanExportDialog({ result, onDownload, onClose }: { result: PersediaanResult; onDownload: (filter: PersediaanFilter) => Promise<void>; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const weeks = useMemo(() => Array.from(new Set(result.rows.map((r) => mrpWeek(r.mrpId)).filter((w) => w !== Number.MAX_SAFE_INTEGER))).sort((a, b) => a - b), [result]);
  const vendorIds = useMemo(() => Array.from(new Set(result.rows.map((r) => r.vendor))).sort((a, b) => vendorName(a).localeCompare(vendorName(b), undefined, { numeric: true })), [result]);

  const [weekFrom, setWeekFrom] = useState<number | undefined>(weeks[0]);
  const [weekTo, setWeekTo] = useState<number | undefined>(weeks[weeks.length - 1]);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(vendorIds));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // Rentang terbalik dirapikan: "Dari" tidak boleh melewati "Sampai".
  function changeFrom(w: number) {
    setWeekFrom(w);
    if (weekTo != null && w > weekTo) setWeekTo(w);
  }
  function changeTo(w: number) {
    setWeekTo(w);
    if (weekFrom != null && w < weekFrom) setWeekFrom(w);
  }

  const rangeOnly = useMemo(() => filterPersediaan(result, { weekFrom, weekTo }), [result, weekFrom, weekTo]);
  const stokByVendor = useMemo(() => {
    const m = new Map<string, { stok: number; nilai: number }>();
    for (const r of rangeOnly.rows) {
      const cur = m.get(r.vendor) ?? { stok: 0, nilai: 0 };
      cur.stok += r.stok;
      cur.nilai += r.total;
      m.set(r.vendor, cur);
    }
    return m;
  }, [rangeOnly]);
  const filter: PersediaanFilter = useMemo(() => ({ weekFrom, weekTo, vendors: picked }), [weekFrom, weekTo, picked]);
  const preview = useMemo(() => filterPersediaan(result, filter), [result, filter]);
  const allPicked = vendorIds.length > 0 && picked.size === vendorIds.length;
  const canDownload = preview.rows.length > 0;

  function toggle(id: string) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function download() {
    if (!canDownload) return;
    setBusy(true);
    setError("");
    try {
      await onDownload(filter);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const selectCls = "rounded-md border border-border-subtle bg-white px-2 py-[5px] font-mono text-[12px] text-[#31414F]";
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B131B]/45 p-4" onClick={onClose}>
      <div className="flex max-h-[90vh] w-full max-w-[520px] flex-col overflow-hidden rounded-[9px] bg-surface-card shadow-[0_12px_32px_rgba(11,19,27,.28)]" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2.5 bg-info-bg px-5 py-3">
          <span className="h-2 w-2 rounded-full bg-accent-blue" />
          <span className="font-sans text-xs font-semibold text-info-fg">Export Persediaan (Delivery FG, HPP riil)</span>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <p className="mb-3 font-sans text-[11px] text-text-muted">Satu sheet per vendor dengan susunan seperti sheet OD di DASHBOARD PERSEDIAAN, diurut dari MRP paling lama ke terbaru. Pilih MRP dan vendor yang mau diunduh.</p>

          <div className="mb-1 font-sans text-[11px] font-semibold uppercase tracking-wider text-text-muted">MRP</div>
          {weeks.length === 0 ? (
            <div className="rounded-md border border-[#DDE4EB] px-3 py-3 font-sans text-[11.5px] text-text-muted">Belum ada barang berstatus Delivery FG.</div>
          ) : (
            <div className="flex flex-wrap items-center gap-2 font-sans text-[12px] text-[#31414F]">
              Dari
              <select value={weekFrom} onChange={(e) => changeFrom(Number(e.target.value))} className={selectCls} aria-label="MRP dari">
                {weeks.map((w) => (
                  <option key={w} value={w}>
                    W{w}
                  </option>
                ))}
              </select>
              sampai
              <select value={weekTo} onChange={(e) => changeTo(Number(e.target.value))} className={selectCls} aria-label="MRP sampai">
                {weeks.map((w) => (
                  <option key={w} value={w}>
                    W{w}
                  </option>
                ))}
              </select>
              <span className="text-[10.5px] text-text-muted">MRP bernama W42_HITAM_MLS ikut W42.</span>
            </div>
          )}

          <div className="mb-1 mt-4 font-sans text-[11px] font-semibold uppercase tracking-wider text-text-muted">Vendor</div>
          <div className="rounded-md border border-[#DDE4EB]">
            <label className="flex cursor-pointer items-center gap-2 border-b border-[#EEF1F4] bg-[#F7F9FB] px-3 py-2">
              <Checkbox checked={allPicked} onChange={() => setPicked(allPicked ? new Set() : new Set(vendorIds))} />
              <span className="font-sans text-[12px] font-semibold text-text-primary">Semua vendor</span>
              <span className="ml-auto font-sans text-[10.5px] text-text-muted">
                {picked.size} dari {vendorIds.length} dipilih
              </span>
            </label>
            <div className="max-h-56 overflow-y-auto">
              {vendorIds.map((id) => {
                const s = stokByVendor.get(id);
                return (
                  <label key={id} className="flex cursor-pointer items-center gap-2 border-b border-[#EEF1F4] px-3 py-2 last:border-b-0 hover:bg-[#FAFBFC]">
                    <Checkbox checked={picked.has(id)} onChange={() => toggle(id)} />
                    <span className="min-w-0 flex-1 font-sans text-[12px] font-medium text-[#31414F]">{vendorName(id)}</span>
                    <span className="flex-none font-mono text-[10.5px] text-text-muted">{s ? `${fmt(s.stok)} pcs · ${formatRupiah(Math.round(s.nilai))}` : "tidak ada di rentang MRP ini"}</span>
                  </label>
                );
              })}
              {vendorIds.length === 0 && <div className="px-3 py-4 text-center font-sans text-[11.5px] text-text-muted">Belum ada barang berstatus Delivery FG.</div>}
            </div>
          </div>
          {error && <p className="mt-3 font-sans text-[11px] text-danger-fg">{error}</p>}
        </div>
        <div className="flex items-center justify-between gap-2 border-t border-[#EEF1F4] px-5 py-3">
          <span className="font-sans text-[11px] text-text-muted">
            {fmt(preview.rows.length)} item · {fmt(preview.totalStok)} pcs · {formatRupiah(Math.round(preview.totalNilai))}
          </span>
          <div className="flex gap-2">
            <Button onClick={onClose} variant="ghost" size="md">
              Batal
            </Button>
            <Button onClick={() => void download()} variant="primary" size="md" disabled={busy || !canDownload}>
              {busy ? "Menyiapkan…" : "Download"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
