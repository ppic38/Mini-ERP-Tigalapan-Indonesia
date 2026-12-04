"use client";

import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { StatusPill } from "@/components/ui/status-pill";
import { SysadminBatchActions } from "@/components/sysadmin/batch-corrections";
import { formatDateTime, rollTargetInfoForBatch, sizeShiftLabel, YIELD_ALERT_THRESHOLD_PCT } from "@/lib/mrp/derive";
import type { AduanPolaRow, ProductionBatch, RawMaterialInvoice } from "@/lib/mrp/types";

const sum = (r: Record<string, number> | undefined) => Object.values(r ?? {}).reduce((a, c) => a + c, 0);
const fmtKg = (n: number) => n.toLocaleString("id-ID", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function YieldPill({ actual, target }: { actual: number; target: number }) {
  if (target <= 0) return <span className="text-text-muted">—</span>;
  const pct = (actual / target) * 100;
  return <StatusPill tone={pct < YIELD_ALERT_THRESHOLD_PCT ? "danger" : "success"}>{pct.toFixed(1)}%</StatusPill>;
}

/** Popup daftar roll satu sesi resting (tombol "Lihat roll", tampilan desktop; HP memakai pop-up .vp-sheet). Isinya diringkas: yang sama untuk semua
 *  roll (warna, waktu cutting) naik ke judul, keterangan tambahan (persetujuan, sisa kain, alih size) hanya muncul pada roll yang memilikinya. */
export function RollDetailModal({
  title,
  info,
  batches,
  aduanRows,
  invoices,
  onClose,
}: {
  title: string;
  /** Baris keterangan di bawah judul. */
  info: string[];
  batches: ProductionBatch[];
  aduanRows: AduanPolaRow[];
  invoices: RawMaterialInvoice[];
  onClose: () => void;
}) {
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  if (typeof document === "undefined") return null;

  const rows = batches.map((b) => {
    const target = rollTargetInfoForBatch(b, aduanRows);
    return { b, target, targetTotal: sum(target.baru), actualTotal: sum(b.sizeQty), filled: !!(b.cuttingAt && b.sizeQty) };
  });
  const manyWarna = new Set(batches.map((b) => b.warna)).size > 1;
  const cuttingTimes = new Set(batches.map((b) => (b.cuttingAt ? formatDateTime(b.cuttingAt) : "—")));
  const filledRows = rows.filter((r) => r.filled);
  const allFilled = filledRows.length === rows.length;
  const totalTarget = rows.reduce((s, r) => s + r.targetTotal, 0);
  const totalActual = filledRows.reduce((s, r) => s + r.actualTotal, 0);
  const cuttingColumn = cuttingTimes.size > 1;
  const columns = 6 + (manyWarna ? 1 : 0) + (cuttingColumn ? 1 : 0);
  const th = "whitespace-nowrap px-3 py-2 font-sans text-[10px] font-semibold uppercase tracking-wider text-text-muted";
  const td = "px-3 py-2.5 align-top";

  return createPortal(
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-[#0B131B]/45 p-6 max-md:hidden" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={title} className="flex max-h-[86vh] w-full max-w-[860px] flex-col overflow-hidden rounded-xl bg-white shadow-[0_16px_48px_rgba(11,19,27,.25)]">
        <div className="flex items-start gap-3 border-b border-border-subtle px-5 py-3.5">
          <div className="min-w-0 flex-1">
            <div className="font-heading text-[15px] font-bold text-text-primary">{title}</div>
            <div className="mt-0.5 font-sans text-[11.5px] text-text-muted">
              {[...info, ...(cuttingColumn ? [] : [`Cutting ${Array.from(cuttingTimes)[0] ?? "—"}`])].join(" · ")}
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Tutup" className="-mr-1.5 flex h-8 w-8 flex-none items-center justify-center rounded-md text-text-muted hover:bg-[#F1F4F8] hover:text-text-primary">
            <X size={18} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-auto">
          <table className="w-full border-collapse text-[12px] text-[#31414F]">
            <thead className="sticky top-0 bg-[#F7F9FB]">
              <tr className="border-b border-border-subtle">
                <th className={th + " pl-5 text-left"}>Code roll</th>
                {manyWarna && <th className={th + " text-left"}>Warna</th>}
                <th className={th + " text-right"}>Gramasi</th>
                <th className={th + " text-right"}>Setting</th>
                {cuttingColumn && <th className={th + " text-left"}>Cutting</th>}
                <th className={th + " text-left"}>Per size</th>
                <th className={th + " text-right"}>Hasil / target</th>
                <th className={th + " pr-5 text-right"}>Yield</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ b, target, targetTotal, actualTotal, filled }) => {
                const sizes = Array.from(new Set([...Object.keys(target.baru), ...Object.keys(b.sizeQty ?? {})]));
                const extras = b.extraResults ?? [];
                const shift = filled ? sizeShiftLabel(b) : "";
                const notes = !!b.cuttingApproval || extras.length > 0 || !!shift || target.outOfRange;
                return [
                  <tr key={b.id} className={notes ? "" : "border-b border-[#F1F4F7]"}>
                    <td className={td + " pl-5"}>
                      <div className="font-mono text-[12px] font-medium text-text-primary">{b.codeRoll || "—"}</div>
                      {target.applied && target.grossKg !== null && <div className="mt-0.5 font-sans text-[10.5px] text-text-muted">Bruto {fmtKg(target.grossKg)} kg</div>}
                      <SysadminBatchActions batch={b} invoices={invoices} />
                    </td>
                    {manyWarna && <td className={td + " whitespace-nowrap"}>{b.warna}</td>}
                    <td className={td + " whitespace-nowrap text-right font-mono"}>{b.gramasi} gsm</td>
                    <td className={td + " text-right font-mono"}>{b.setting || "—"}</td>
                    {cuttingColumn && <td className={td + " whitespace-nowrap font-mono text-[11px]"}>{b.cuttingAt ? formatDateTime(b.cuttingAt) : "—"}</td>}
                    <td className={td}>
                      <div className="flex flex-wrap gap-1">
                        {sizes.map((size) => (
                          <span key={size} className="whitespace-nowrap rounded bg-[#F1F5F9] px-1.5 py-[2px] font-mono text-[11px] text-[#475569]">
                            <b className="text-text-primary">{size}</b> {filled ? `${b.sizeQty?.[size] ?? 0}/` : ""}
                            {target.baru[size] ?? 0}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className={td + " whitespace-nowrap text-right"}>
                      <div className="font-mono">
                        {filled ? actualTotal : "—"} / {targetTotal}
                      </div>
                      {target.applied && target.delta !== 0 && (
                        <div className="mt-0.5 font-sans text-[10.5px] text-text-muted">
                          target awal {target.totalAwal} ({target.delta > 0 ? "+" : ""}
                          {target.delta})
                        </div>
                      )}
                    </td>
                    <td className={td + " pr-5 text-right"}>{filled ? <YieldPill actual={actualTotal} target={targetTotal} /> : <span className="text-[11px] text-text-muted">Belum diisi</span>}</td>
                  </tr>,
                  notes && (
                    <tr key={b.id + "-note"} className="border-b border-[#F1F4F7]">
                      <td colSpan={columns} className="px-5 pb-2.5 font-sans text-[11px] text-text-muted">
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                          {b.cuttingApproval?.status === "PENDING" && <StatusPill tone="warning">Menunggu persetujuan akun utama</StatusPill>}
                          {b.cuttingApproval?.status === "APPROVED" && <StatusPill tone="success">Disetujui akun utama</StatusPill>}
                          {target.outOfRange && <span className="rounded bg-warning-bg px-1.5 py-[1px] text-warning-fg">Bruto di luar range tabel, perlu dicek</span>}
                          {extras.length > 0 && (
                            <span>
                              Hasil tambahan sisa kain:{" "}
                              {extras.map((x) => `${x.size} ${x.usia === "KIDS" ? "Kids" : "Dewasa"} ${x.lengan === "PENDEK" ? "Pendek" : "Panjang"} ${x.qty} pcs (FG ${x.fgQty ?? 0})`).join(", ")}
                              {extras.some((x) => !x.resultId) ? " — menunggu persetujuan akun utama" : ""}
                            </span>
                          )}
                          {shift && <span className="font-semibold text-info-fg">Alih size (sisa kain): {shift}</span>}
                        </div>
                      </td>
                    </tr>
                  ),
                ];
              })}
            </tbody>
          </table>
        </div>

        <div className="flex flex-none items-center justify-between gap-3 border-t border-border-subtle bg-[#FAFBFC] px-5 py-3 font-sans text-[12px] text-text-primary">
          <span className="font-semibold">Total {rows.length} roll</span>
          <span className="flex items-center gap-2 font-mono">
            {allFilled ? (
              <>
                <b>
                  {totalActual} / {totalTarget} pcs
                </b>
                <YieldPill actual={totalActual} target={totalTarget} />
              </>
            ) : (
              <span className="font-sans text-text-muted">
                {filledRows.length}/{rows.length} roll terisi · target {totalTarget} pcs
              </span>
            )}
          </span>
        </div>
      </div>
    </div>,
    document.body
  );
}
