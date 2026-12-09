"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { formatRupiah, poDisplayNo } from "@/lib/mrp/derive";
import type { MaterialPO } from "@/lib/mrp/types";

/** Pilih PO dulu sebelum Buat PV, dipakai tombol Buat PV di baris kelompok (No. MRP / Supplier) tabel "PO Material belum invoice"
 *  (owner 2026-12-09). Pilih supplier (kalau kelompok memuat lebih dari satu), lalu klik PO-nya; sesudah itu pemanggil membuka
 *  wizard Buat PV untuk PO tersebut. Murni pemilih: tidak mengubah data. */
export function PilihPoBuatPvModal({
  title,
  pos,
  supplierOf,
  vendorName,
  onPick,
  onClose,
}: {
  title: string;
  pos: MaterialPO[];
  supplierOf: (supplier: string) => string;
  vendorName: (vendorId: string) => string;
  onPick: (poId: string) => void;
  onClose: () => void;
}) {
  const suppliers = Array.from(new Set(pos.map((p) => supplierOf(p.supplier)))).sort((a, b) => a.localeCompare(b, "id-ID"));
  const [supplier, setSupplier] = useState<string>(suppliers.length === 1 ? suppliers[0] : "");
  const list = pos.filter((p) => !supplier || supplierOf(p.supplier) === supplier);
  const sisa = (p: MaterialPO) => Math.round((p.rollCount - p.invoicedRolls) * 100) / 100;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B131B]/45 p-4" onClick={onClose}>
      <div className="flex max-h-[85vh] w-full max-w-[720px] flex-col overflow-hidden rounded-[9px] bg-surface-card shadow-[0_12px_32px_rgba(11,19,27,.28)]" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between gap-3 bg-info-bg px-5 py-3">
          <span className="font-sans text-xs font-semibold text-info-fg">Buat PV · {title}</span>
          <button onClick={onClose} className="font-sans text-xs font-semibold text-info-fg" aria-label="Tutup">
            ✕
          </button>
        </div>
        <div className="flex flex-col gap-3 overflow-y-auto px-5 py-4">
          <div className="font-sans text-[11.5px] text-text-muted">
            Pilih {suppliers.length > 1 ? "supplier dan " : ""}PO yang mau dibuatkan Paying Voucher. Setelah dipilih, form Buat PV untuk PO itu terbuka.
          </div>

          {suppliers.length > 1 && (
            <div>
              <div className="font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">Supplier</div>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {["", ...suppliers].map((s) => {
                  const n = pos.filter((p) => !s || supplierOf(p.supplier) === s).length;
                  const active = supplier === s;
                  return (
                    <button
                      key={s || "semua"}
                      onClick={() => setSupplier(s)}
                      className={"rounded-md border px-2.5 py-[5px] font-sans text-[11.5px] font-semibold " + (active ? "border-action-primary bg-action-primary text-white" : "border-[#CBD5DF] bg-white text-action-primary hover:bg-[#F2F6FA]")}
                    >
                      {s || "Semua supplier"} ({n})
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div>
            <div className="font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">PO ({list.length})</div>
            <div className="mt-1.5 overflow-hidden rounded-md border border-[#E4E8EE]">
              <table className="w-full border-collapse font-sans text-[11.5px] text-[#31414F]">
                <thead>
                  <tr className="bg-[#F2F4F7] text-[10px] font-medium uppercase tracking-wider text-text-muted">
                    <th className="px-3 py-1.5 text-left">No PO</th>
                    {suppliers.length > 1 && <th className="px-3 py-1.5 text-left">Supplier</th>}
                    <th className="px-3 py-1.5 text-left">Vendor</th>
                    <th className="px-3 py-1.5 text-right">Roll sisa</th>
                    <th className="px-3 py-1.5 text-right">Nilai</th>
                    <th className="px-3 py-1.5" />
                  </tr>
                </thead>
                <tbody>
                  {list.map((p) => (
                    <tr key={p.id} className="cursor-pointer border-t border-[#F1F4F7] hover:bg-[#F7F9FB]" onClick={() => onPick(p.id)}>
                      <td className="px-3 py-2 font-medium text-text-primary" title={p.id}>
                        {poDisplayNo(p.id, p.entity)}
                      </td>
                      {suppliers.length > 1 && <td className="px-3 py-2">{supplierOf(p.supplier)}</td>}
                      <td className="px-3 py-2">{vendorName(p.vendorProduksi)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{sisa(p).toLocaleString("id-ID", { maximumFractionDigits: 2 })}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{formatRupiah(p.amount)}</td>
                      <td className="px-3 py-2 text-right">
                        <Button
                          variant="primary"
                          size="xs"
                          onClick={(e) => {
                            e.stopPropagation();
                            onPick(p.id);
                          }}
                        >
                          Buat PV
                        </Button>
                      </td>
                    </tr>
                  ))}
                  {list.length === 0 && (
                    <tr>
                      <td colSpan={6} className="px-3 py-4 text-center text-text-muted">
                        Tidak ada PO.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
        <div className="flex justify-end border-t border-[#E4E8EE] px-5 py-3">
          <Button variant="muted" size="md" onClick={onClose}>
            Batal
          </Button>
        </div>
      </div>
    </div>
  );
}
