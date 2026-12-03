"use client";

import { rollTargetInfoForBatch } from "@/lib/mrp/derive";
import type { AduanPolaRow, ProductionBatch } from "@/lib/mrp/types";

const fmtKg = (n: number) => n.toLocaleString("id-ID", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Keterangan target roll yang menyesuaikan BRUTO (saat ini COMBED 24S; aturan di lib/mrp/rollTarget.ts):
 *  "Bruto 26,19 kg · target awal 122 → 128 (+6 pcs)". Target awal (acuan PPIC) selalu ditampilkan supaya terlihat
 *  berapa targetnya berubah. Tidak menampilkan apa-apa kalau roll ini tidak memakai target dari bruto. */
export function RollTargetNote({ batch, aduanRows, className = "" }: { batch: ProductionBatch; aduanRows: AduanPolaRow[]; className?: string }) {
  const info = rollTargetInfoForBatch(batch, aduanRows);
  if (!info.applied || info.grossKg === null) return null;
  const sign = info.delta > 0 ? "+" : "";
  const tone = info.delta === 0 ? "text-text-muted" : info.delta > 0 ? "text-success-fg" : "text-warning-fg";
  return (
    <span
      className={`flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-sans text-[10.5px] ${className}`}
      title="Target roll ini dihitung dari bruto roll (berat dari invoice supplier). Target awal = target dari PPIC (asumsi 1 roll = 25 kg)."
    >
      <span className="text-text-muted">Bruto {fmtKg(info.grossKg)} kg</span>
      <span className="text-text-muted">· target awal {info.totalAwal}</span>
      <span className={`font-semibold ${tone}`}>
        → {info.totalBaru} pcs{info.delta !== 0 ? ` (${sign}${info.delta})` : ""}
      </span>
      {info.outOfRange && <span className="rounded bg-warning-bg px-1.5 py-[1px] text-warning-fg">bruto di luar range tabel, perlu dicek</span>}
    </span>
  );
}
