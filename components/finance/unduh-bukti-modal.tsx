"use client";

import { useRef, useState } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { downloadBuktiBayarZip, type BuktiProgress, type BuktiResult, type BuktiTarget } from "@/lib/mrp/downloadBuktiBayar";

type Scope = "ALL" | "MRP";

/** Popup "Unduh Bukti Bayar" (Riwayat Pembayaran Finance): semua MRP atau MRP yang dipilih, hasilnya satu file ZIP berfolder MRP / Supplier / Vendor Produksi / No Invoice. */
export function UnduhBuktiModal({ targets, onClose }: { targets: BuktiTarget[]; onClose: () => void }) {
  const mrpCounts = new Map<string, number>();
  for (const t of targets) mrpCounts.set(t.mrpId, (mrpCounts.get(t.mrpId) ?? 0) + 1);
  const mrpList = Array.from(mrpCounts.keys()).sort((a, b) => b.localeCompare(a, "id-ID", { numeric: true }));

  const [scope, setScope] = useState<Scope>("MRP");
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [phase, setPhase] = useState<"PILIH" | "JALAN" | "SELESAI">("PILIH");
  const [progress, setProgress] = useState<BuktiProgress>({ done: 0, total: 0, files: 0 });
  const [result, setResult] = useState<BuktiResult | null>(null);
  const cancelRef = useRef(false);

  const picked = scope === "ALL" ? targets : targets.filter((t) => chosen.has(t.mrpId));
  const toggle = (mrp: string) => setChosen((prev) => { const n = new Set(prev); if (n.has(mrp)) n.delete(mrp); else n.add(mrp); return n; });

  async function start() {
    cancelRef.current = false;
    setPhase("JALAN");
    setProgress({ done: 0, total: picked.length, files: 0 });
    const res = await downloadBuktiBayarZip(picked, setProgress, () => cancelRef.current);
    setResult(res);
    if (res.blob) {
      const label = scope === "ALL" ? "Semua-MRP" : Array.from(chosen).sort().join("_");
      const url = URL.createObjectURL(res.blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `Bukti-Bayar_${label}_${new Date().toISOString().slice(0, 10)}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }
    setPhase("SELESAI");
  }

  const pct = progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;
  const optCls = (on: boolean) => "flex cursor-pointer items-start gap-2.5 rounded-md border px-3 py-2.5 " + (on ? "border-action-primary bg-[#F3F8FE]" : "border-[#E4E8EE] bg-white");

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B131B]/45 p-4">
      <div className="flex max-h-[88vh] w-full max-w-[520px] flex-col overflow-hidden rounded-[9px] bg-surface-card shadow-[0_12px_32px_rgba(11,19,27,.28)]">
        <div className="flex items-center gap-2.5 bg-info-bg px-5 py-3">
          <span className="h-2 w-2 rounded-full bg-accent-blue" />
          <span className="font-sans text-xs font-semibold text-info-fg">Unduh Bukti Bayar</span>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 font-sans text-xs text-text-primary">
          {phase === "PILIH" && (
            <>
              <div className="flex flex-col gap-2">
                <label className={optCls(scope === "ALL")}>
                  <input type="radio" checked={scope === "ALL"} onChange={() => setScope("ALL")} className="mt-0.5" />
                  <span>
                    <span className="font-semibold">Semua MRP</span>
                    <span className="block text-[11px] text-text-muted">{targets.length} invoice dari {mrpList.length} MRP. Bisa lama dan besar; MRP yang dipilih lebih cepat.</span>
                  </span>
                </label>
                <label className={optCls(scope === "MRP")}>
                  <input type="radio" checked={scope === "MRP"} onChange={() => setScope("MRP")} className="mt-0.5" />
                  <span>
                    <span className="font-semibold">Per MRP</span>
                    <span className="block text-[11px] text-text-muted">Pilih satu atau beberapa MRP.</span>
                  </span>
                </label>
              </div>

              {scope === "MRP" && (
                <div className="mt-3 max-h-[240px] overflow-y-auto rounded-md border border-[#E4E8EE]">
                  {mrpList.map((m) => (
                    <label key={m} className="flex cursor-pointer items-center gap-2.5 border-b border-[#F1F4F7] px-3 py-1.5 last:border-b-0 hover:bg-[#FAFBFC]">
                      <Checkbox checked={chosen.has(m)} onChange={() => toggle(m)} />
                      <span className="font-mono font-medium">{m}</span>
                      <span className="ml-auto text-[11px] text-text-muted">{mrpCounts.get(m)} invoice</span>
                    </label>
                  ))}
                </div>
              )}

              <div className="mt-3 rounded-md bg-[#F7F9FB] px-3 py-2 text-[11px] leading-[1.55] text-text-muted">
                Hasilnya satu file <span className="font-semibold text-text-primary">ZIP</span> dengan folder bertingkat:
                <div className="mt-1 font-mono text-[10.5px] text-text-primary">No MRP / Supplier / Vendor Produksi / No Invoice / bukti-1.pdf</div>
                Hanya invoice yang bukti bayarnya sudah diunggah yang ikut.
              </div>
            </>
          )}

          {phase === "JALAN" && (
            <>
              <div className="font-semibold">Mengambil bukti bayar…</div>
              <div className="mt-2 h-2 overflow-hidden rounded-full bg-[#E4E8EE]">
                <div className="h-full rounded-full bg-accent-blue transition-all" style={{ width: pct + "%" }} />
              </div>
              <div className="mt-1.5 text-[11px] text-text-muted">{progress.done} dari {progress.total} invoice · {progress.files} file terkumpul</div>
              <div className="mt-2 text-[11px] text-text-muted">Biarkan jendela ini terbuka sampai unduhan selesai.</div>
            </>
          )}

          {phase === "SELESAI" && result && (
            <>
              {result.cancelled ? (
                <div className="font-semibold text-warning-fg">Dibatalkan. Tidak ada file yang diunduh.</div>
              ) : result.blob ? (
                <div className="font-semibold text-success-fg">Selesai: {result.files} file dari {result.invoices} invoice sudah diunduh sebagai ZIP.</div>
              ) : (
                <div className="font-semibold text-warning-fg">Tidak ada file bukti bayar yang ditemukan.</div>
              )}
              {result.empty.length > 0 && (
                <div className="mt-2 text-[11px] text-text-muted">
                  Tanpa file ({result.empty.length}): {result.empty.slice(0, 20).join(", ")}{result.empty.length > 20 ? ", …" : ""}
                </div>
              )}
              {result.failed.length > 0 && (
                <div className="mt-2 text-[11px] text-danger-fg">
                  Gagal diambil ({result.failed.length}): {result.failed.slice(0, 10).map((f) => `${f.noInvoice} (${f.error})`).join("; ")}{result.failed.length > 10 ? "; …" : ""}. Jalankan lagi untuk invoice tersebut.
                </div>
              )}
            </>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-border-subtle px-5 py-3.5">
          {phase === "PILIH" && (
            <>
              <button onClick={onClose} className="rounded-md border border-[#CBD5DF] bg-white px-3.5 py-[7px] font-sans text-xs font-semibold text-action-primary">
                Batal
              </button>
              <button
                onClick={() => void start()}
                disabled={picked.length === 0}
                className="rounded-md bg-action-primary px-3.5 py-[7px] font-sans text-xs font-semibold text-white disabled:opacity-50"
              >
                Unduh ZIP ({picked.length} invoice)
              </button>
            </>
          )}
          {phase === "JALAN" && (
            <button onClick={() => { cancelRef.current = true; }} className="rounded-md border border-[#CBD5DF] bg-white px-3.5 py-[7px] font-sans text-xs font-semibold text-action-primary">
              Batalkan
            </button>
          )}
          {phase === "SELESAI" && (
            <button onClick={onClose} className="rounded-md bg-action-primary px-3.5 py-[7px] font-sans text-xs font-semibold text-white">
              Tutup
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
