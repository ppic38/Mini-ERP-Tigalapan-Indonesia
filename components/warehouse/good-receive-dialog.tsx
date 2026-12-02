"use client";

import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { formatDate, localDateString, type WarehouseReceivableGroup } from "@/lib/mrp/derive";

const byText = (a: string, b: string) => a.localeCompare(b, "id-ID", { numeric: true });
const resiOf = (g: WarehouseReceivableGroup) => g.noResi ?? g.resiGroupId;
const fmt = (n: number) => n.toLocaleString("id-ID");

/** Popup "Good Receive" Penerimaan Warehouse (owner 2026-12-02): Warehouse mengonfirmasi beberapa resi SEKALIGUS sudah tiba di gudang, dengan satu tanggal tiba
 *  (boleh yang sudah lewat, barang sering sudah lama tiba sebelum dicatat). Yang dikirim = semua koli resi terpilih yang belum Good Receive. Tidak ada resi yang dicentang
 *  dari awal, supaya Good Receive massal tidak terjadi karena salah klik. Sesudah Good Receive barang tidak lagi "Delivery FG" di Tracking Item dan resi boleh dibongkar. */
export function GoodReceiveDialog({
  groups,
  vendorName,
  onSubmit,
  onClose,
}: {
  /** Resi yang belum Good Receive penuh (BELUM atau SEBAGIAN). */
  groups: WarehouseReceivableGroup[];
  vendorName: (g: WarehouseReceivableGroup) => string;
  onSubmit: (koliIds: string[], receivedOn: string, note?: string) => Promise<{ received: number; alreadyDone: number; resi: number }>;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const todayStr = localDateString(new Date());
  const [mrp, setMrp] = useState("");
  const [vendor, setVendor] = useState("");
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [receivedOn, setReceivedOn] = useState(todayStr);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const mrpIds = useMemo(() => Array.from(new Set(groups.flatMap((g) => g.mrpIds))).sort((a, b) => byText(b, a)), [groups]);
  const vendors = useMemo(() => Array.from(new Set(groups.map(vendorName))).sort(byText), [groups, vendorName]);
  const q = search.trim().toLowerCase();
  const visible = useMemo(
    () =>
      groups.filter(
        (g) =>
          (!mrp || g.mrpIds.includes(mrp)) &&
          (!vendor || vendorName(g) === vendor) &&
          (!q || [resiOf(g), g.noKoli, g.ekspedisi, g.mrpIds.join(" "), vendorName(g)].join(" ").toLowerCase().includes(q))
      ),
    [groups, mrp, vendor, q, vendorName]
  );
  const todoKoli = (g: WarehouseReceivableGroup) => g.kolis.filter((k) => !k.grAt);
  const selected = groups.filter((g) => picked.has(g.resiGroupId));
  const allVisible = visible.length > 0 && visible.every((g) => picked.has(g.resiGroupId));
  const totals = {
    koli: selected.reduce((s, g) => s + todoKoli(g).length, 0),
    pcs: selected.reduce((s, g) => s + todoKoli(g).reduce((a, k) => a + k.pcs, 0), 0),
  };
  // Tanggal tiba tidak boleh lebih awal dari tanggal kirim resi mana pun yang dipilih (server memeriksa ulang per koli).
  const latestSent = selected.reduce((m, g) => ((g.deliveredAt ?? "").slice(0, 10) > m ? (g.deliveredAt ?? "").slice(0, 10) : m), "");
  const dateProblem = !receivedOn ? "Isi tanggal tiba." : receivedOn > todayStr ? "Tanggal tiba tidak boleh di masa depan." : latestSent && receivedOn < latestSent ? `Tanggal tiba tidak boleh sebelum tanggal kirim (${formatDate(latestSent)}).` : "";
  const canSubmit = !busy && selected.length > 0 && !dateProblem;

  function toggle(id: string) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function submit() {
    if (!canSubmit) return;
    setBusy(true);
    setError("");
    try {
      await onSubmit(selected.flatMap((g) => todoKoli(g).map((k) => k.id)), receivedOn, note.trim() || undefined);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const label = "block font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted";
  const sel = "mt-1 w-full rounded-md border border-[#DDE4EB] px-[11px] py-[9px] font-sans text-[12.5px] font-medium text-text-primary";
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B131B]/45 p-4" onClick={onClose}>
      <div className="flex max-h-[92vh] w-full max-w-[600px] flex-col overflow-hidden rounded-[9px] bg-surface-card shadow-[0_12px_32px_rgba(11,19,27,.28)]" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2.5 bg-info-bg px-5 py-3">
          <span className="h-2 w-2 rounded-full bg-accent-blue" />
          <span className="font-sans text-xs font-semibold text-info-fg">Good Receive: konfirmasi resi sudah tiba di Warehouse</span>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <p className="mb-3 font-sans text-[11px] text-text-muted">
            Centang resi yang barangnya sudah tiba fisik di gudang. Sesudah Good Receive, barang tidak lagi tampil sebagai Delivery FG di Tracking Item dan resinya boleh dibongkar (Bongkar Koli).
          </p>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={label}>No. MRP</label>
              <select value={mrp} onChange={(e) => setMrp(e.target.value)} className={sel}>
                <option value="">Semua MRP</option>
                {mrpIds.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={label}>Vendor produksi</label>
              <select value={vendor} onChange={(e) => setVendor(e.target.value)} className={sel}>
                <option value="">Semua vendor</option>
                {vendors.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="mt-4 flex items-center justify-between">
            <span className={label}>No. resi</span>
            <span className="font-sans text-[10.5px] text-text-muted">
              {selected.length} dari {groups.length} dipilih
            </span>
          </div>
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Cari no resi, no koli, ekspedisi, vendor…"
            className="mt-1.5 w-full rounded-md border border-[#DDE4EB] px-[11px] py-[7px] font-sans text-[12px] text-text-primary"
          />
          <div className="mt-1.5 rounded-md border border-[#DDE4EB]">
            <label className="flex cursor-pointer items-center gap-2 border-b border-[#EEF1F4] bg-[#F7F9FB] px-3 py-2">
              <Checkbox
                checked={allVisible}
                onChange={() => {
                  setPicked((prev) => {
                    const next = new Set(prev);
                    for (const g of visible) {
                      if (allVisible) next.delete(g.resiGroupId);
                      else next.add(g.resiGroupId);
                    }
                    return next;
                  });
                }}
              />
              <span className="font-sans text-[12px] font-semibold text-text-primary">{q || mrp || vendor ? "Semua yang tampil" : "Semua resi"}</span>
              <span className="ml-auto font-sans text-[10.5px] text-text-muted">{visible.length} resi</span>
            </label>
            <div className="max-h-72 overflow-y-auto">
              {visible.map((g) => {
                const todo = todoKoli(g);
                const partial = g.grStatus === "SEBAGIAN";
                return (
                  <label key={g.resiGroupId} className="flex cursor-pointer items-center gap-2 border-b border-[#EEF1F4] px-3 py-2 last:border-b-0 hover:bg-[#FAFBFC]">
                    <Checkbox checked={picked.has(g.resiGroupId)} onChange={() => toggle(g.resiGroupId)} />
                    <span className="min-w-0 flex-1 font-sans text-[12px] font-medium text-[#31414F]">
                      <span className="font-mono">{resiOf(g)}</span>
                      <span className="text-text-muted">
                        {" "}
                        · {g.mrpIds.join(", ")} · {vendorName(g)} · kirim {formatDate(g.deliveredAt)}
                      </span>
                      {partial && <span className="ml-1.5 rounded bg-warning-bg px-1.5 py-0.5 text-[9.5px] font-semibold text-warning-fg">sebagian ({g.grKoliCount} koli sudah)</span>}
                    </span>
                    <span className="flex-none font-mono text-[11px] text-text-muted">
                      {todo.length} koli · {fmt(todo.reduce((s, k) => s + k.pcs, 0))} pcs
                    </span>
                  </label>
                );
              })}
              {visible.length === 0 && <div className="px-3 py-4 text-center font-sans text-[11.5px] text-text-muted">{groups.length === 0 ? "Semua resi sudah Good Receive." : "Tidak ada resi yang cocok."}</div>}
            </div>
          </div>

          <div className="mt-4 grid grid-cols-[170px_1fr] gap-3">
            <div>
              <label className={label}>Tanggal tiba</label>
              <input type="date" value={receivedOn} max={todayStr} onChange={(e) => setReceivedOn(e.target.value)} className={sel} />
            </div>
            <div>
              <label className={label}>Catatan (opsional)</label>
              <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Mis. diterima lengkap, kondisi baik…" className={sel} />
            </div>
          </div>
          {selected.length > 0 && dateProblem && <p className="mt-2 font-sans text-[11px] font-medium text-danger-fg">{dateProblem}</p>}
          {error && <p className="mt-2 font-sans text-[11px] font-medium text-danger-fg">{error}</p>}
        </div>
        <div className="flex items-center justify-between gap-2 border-t border-[#EEF1F4] px-5 py-3">
          <span className="font-sans text-[11px] text-text-muted">
            {selected.length} resi · {fmt(totals.koli)} koli · {fmt(totals.pcs)} pcs
          </span>
          <div className="flex gap-2">
            <Button onClick={onClose} variant="ghost" size="md">
              Batal
            </Button>
            <Button onClick={() => void submit()} variant="primary" size="md" disabled={!canSubmit}>
              {busy ? "Menyimpan…" : `Good Receive${selected.length > 0 ? ` (${selected.length} resi)` : ""}`}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
