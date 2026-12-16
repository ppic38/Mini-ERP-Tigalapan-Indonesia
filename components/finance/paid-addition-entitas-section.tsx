"use client";

import { useState } from "react";
import { StatusPill } from "@/components/ui/status-pill";
import { useMrpStore } from "@/lib/mrp/store";
import { formatRupiah, poDisplayNo } from "@/lib/mrp/derive";
import { VENDOR_PRODUKSI } from "@/lib/mrp/seed";
import type { MaterialPO } from "@/lib/mrp/types";

/** "Entitas PO tambahan warna sudah dibayar" di PO Approval Finance (owner 2026-12-10: hanya Finance yang boleh mengisi entitas).
 *  PO dari tambahan warna yang sudah dibayar (Perubahan MRP, migration 0099) langsung disetujui tanpa lewat Finance, jadi entitasnya kosong.
 *  Sejak 2026-12-16 Procurement memilihnya sendiri di Paying Voucher; wadah ini tetap ada sebagai cadangan kalau Finance yang ingin mengisi. Hanya tampil bila ada yang perlu dipilih. */
export function PaidAdditionEntitasSection() {
  const materialPOs = useMrpStore((s) => s.materialPOs);
  const entitasList = useMrpStore((s) => s.entitasList);
  const setMaterialPoEntity = useMrpStore((s) => s.setMaterialPoEntity);
  const [saving, setSaving] = useState<string | null>(null);

  const rows = materialPOs.filter((p) => p.changeRequestId && p.status !== "CANCELLED" && !p.entity);
  if (rows.length === 0) return null;

  async function choose(po: MaterialPO, entitas: string) {
    if (!entitas) return;
    if (!window.confirm(`Pilih entitas ${entitas} untuk ${po.id}?`)) return;
    setSaving(po.id);
    try {
      await setMaterialPoEntity(po.id, entitas);
    } catch {
      // Pesan galat sudah ditampilkan store (notifyError).
    } finally {
      setSaving(null);
    }
  }

  const th = "px-3 py-2 text-left text-[10.5px] font-medium uppercase tracking-wider text-text-muted";
  const td = "px-3 py-2";
  return (
    <div className="overflow-hidden rounded-lg border-2 border-[#F0DFC2] bg-surface-card">
      <div className="flex flex-wrap items-center gap-2 border-b border-border-subtle bg-warning-bg px-5 py-3">
        <span className="font-sans text-[13px] font-semibold text-warning-fg">Entitas PO tambahan warna sudah dibayar</span>
        <StatusPill tone="warning">{rows.length} PO belum ada entitas</StatusPill>
        <span className="font-sans text-[11px] text-text-muted">PO ini langsung disetujui karena sudah dibayar di luar ERP. Procurement bisa memilihnya sendiri di Paying Voucher; Finance juga bisa dari sini.</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] border-collapse font-sans text-xs text-[#31414F]">
          <thead>
            <tr>
              <th className={th}>No PO</th>
              <th className={th}>MRP</th>
              <th className={th}>Warna</th>
              <th className={th}>Supplier</th>
              <th className={th}>Vendor</th>
              <th className={th + " text-right"}>Roll</th>
              <th className={th + " text-right"}>Nilai</th>
              <th className={th}>Entitas</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.id} className="border-t border-[#F1F4F7]">
                <td className={td + " font-mono font-medium"} title={p.id}>
                  {poDisplayNo(p.id, p.entity)}
                </td>
                <td className={td + " font-mono"}>{p.mrpId}</td>
                <td className={td}>{p.colorBreakdown.map((c) => `${c.warna} · ${c.lengan}`).join(", ") || p.warna}</td>
                <td className={td}>{p.supplier}</td>
                <td className={td}>{VENDOR_PRODUKSI[p.vendorProduksi]?.name ?? p.vendorProduksi}</td>
                <td className={td + " text-right font-mono"}>{p.rollCount.toLocaleString("id-ID")}</td>
                <td className={td + " text-right font-mono"}>{formatRupiah(p.amount)}</td>
                <td className={td}>
                  <select value="" disabled={saving === p.id} onChange={(e) => void choose(p, e.target.value)} className="rounded-md border border-warning px-2 py-1">
                    <option value="">{saving === p.id ? "Menyimpan…" : "— pilih entitas —"}</option>
                    {entitasList.map((e) => (
                      <option key={e.id} value={e.nama}>
                        {e.nama}
                      </option>
                    ))}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
