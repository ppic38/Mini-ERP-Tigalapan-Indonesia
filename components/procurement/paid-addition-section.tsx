"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { SidePanel } from "@/components/ui/side-panel";
import { StatusPill } from "@/components/ui/status-pill";
import { FileDropZone } from "@/components/ui/file-drop-zone";
import { alertDialog, confirmDialog } from "@/components/ui/confirm-dialog";
import { PayingVoucherWizard } from "@/components/mrp/paying-voucher-wizard";
import { useMrpStore } from "@/lib/mrp/store";
import { unwrapAction } from "@/lib/mrp/action-result";
import { bookPaidAdditionInvoiceAction, createPaidAdditionPoAction, listPaidAdditionsAction, payPaidAdditionInvoiceAction } from "@/lib/mrp/actions";
import { formatDate, formatRupiah, materialSupplierNamesForWarna, poDisplayNo } from "@/lib/mrp/derive";
import { readProofAsDataUrl } from "@/lib/mrp/clientFiles";
import { VENDOR_PRODUKSI } from "@/lib/mrp/seed";
import type { PaidAdditionRequest } from "@/lib/mrp/mrpChange";
import type { MaterialPO, RawMaterialInvoice } from "@/lib/mrp/types";

type Proof = { dataUrl: string; fileName: string };
const vendorName = (id: string) => VENDOR_PRODUKSI[id]?.name ?? id;
const fmtRoll = (n: number) => n.toLocaleString("id-ID", { maximumFractionDigits: 2 });

async function readOneProof(files: File[]): Promise<Proof | null> {
  const f = files[0];
  if (!f) return null;
  const r = await readProofAsDataUrl(f);
  if ("error" in r) {
    void alertDialog({ title: f.name, message: r.error, tone: "danger" });
    return null;
  }
  return r;
}

/** Wadah "Tambahan warna sudah dibayar" di halaman Paying Voucher (owner 2026-12-10, migration 0099).
 *  Tambah warna dari Perubahan MRP yang SUDAH dibayar ke supplier: PPIC mengunggah form (tanpa persetujuan), lalu Procurement di sini
 *  (1) memilih supplier + entitas per warna -> PO Material langsung disetujui, (2) membuat PV dengan wizard biasa + mengunggah bukti bayar -> PV langsung Paid.
 *  Sesudah itu alurnya biasa (Set Delivery, Good Receipt) lewat Riwayat Paying Voucher. PO-nya tidak tampil di tabel PO biasa supaya tidak tertukar. */
export function PaidAdditionSection() {
  const refresh = useMrpStore((s) => s.refresh);
  const materialPOs = useMrpStore((s) => s.materialPOs);
  const invoices = useMrpStore((s) => s.invoices);
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const hargaKain = useMrpStore((s) => s.hargaKain);
  const entitasList = useMrpStore((s) => s.entitasList);

  const [requests, setRequests] = useState<PaidAdditionRequest[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [picks, setPicks] = useState<Record<string, { supplier: string; entitas: string }>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [pvPoId, setPvPoId] = useState<string | null>(null);
  const [pvProof, setPvProof] = useState<Proof | null>(null);

  const reload = useCallback(async () => {
    try {
      setRequests(unwrapAction(await listPaidAdditionsAction()));
      setLoadError(null);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // Fitur Perubahan MRP belum aktif (migration 0097 belum dijalankan): belum mungkin ada tambahan, wadah cukup tidak tampil.
      setLoadError(/migration 0097/.test(msg) ? null : msg);
    }
  }, []);
  useEffect(() => {
    // Memuat dari server saat halaman dibuka; setState terjadi setelah await.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void reload();
  }, [reload]);

  const taggedPos = materialPOs.filter((p) => p.changeRequestId && p.status !== "CANCELLED");
  const waitingPv = taggedPos.filter((p) => p.invoicedRolls < p.rollCount);
  const taggedIds = new Set(taggedPos.map((p) => p.id));
  const unpaidInvoices = invoices.filter((i) => taggedIds.has(i.poId) && i.status === "INVOICED");
  const pvPo = pvPoId ? (waitingPv.find((p) => p.id === pvPoId) ?? null) : null;

  if (!loadError && requests.length === 0 && waitingPv.length === 0 && unpaidInvoices.length === 0) return null;

  const pickOf = (rowId: string) => picks[rowId] ?? { supplier: "", entitas: "" };
  const setPick = (rowId: string, patch: Partial<{ supplier: string; entitas: string }>) => setPicks((p) => ({ ...p, [rowId]: { ...pickOf(rowId), ...patch } }));

  async function catatPo(r: PaidAdditionRequest) {
    const missing = r.lines.filter((l) => !pickOf(l.materialRowId).supplier || !pickOf(l.materialRowId).entitas);
    if (missing.length > 0) return void alertDialog({ title: "Belum lengkap", message: `Pilih supplier dan entitas untuk: ${missing.map((l) => `${l.warna} · ${l.lengan}`).join(", ")}.` });
    const ok = await confirmDialog({
      title: `Catat PO tambahan ${r.mrpId}?`,
      message: "PO Material langsung disetujui (tanpa approval) karena tambahannya sudah dibayar. PO Produksi vendor ikut bertambah. Sesudah ini buat PV dan unggah bukti bayarnya.",
      details: r.lines.map((l) => `${l.warna} · ${l.lengan}: ${fmtRoll(l.qtyRoll)} roll, supplier ${pickOf(l.materialRowId).supplier}, entitas ${pickOf(l.materialRowId).entitas}`),
      detailsTitle: "PO yang dicatat",
      confirmLabel: "Catat PO",
    });
    if (!ok) return;
    setBusy(r.crId);
    try {
      const report = unwrapAction(await createPaidAdditionPoAction(r.crId, r.lines.map((l) => ({ materialRowId: l.materialRowId, ...pickOf(l.materialRowId) }))));
      await refresh({ full: true });
      await reload();
      void alertDialog({ title: "PO dicatat", message: [...report, "Lanjutkan: Buat PV + bukti bayar di bagian bawah wadah ini."].join("\n") });
    } catch (e) {
      void alertDialog({ title: "Gagal mencatat PO", message: e instanceof Error ? e.message : String(e), tone: "danger" });
    } finally {
      setBusy(null);
    }
  }

  async function uploadBuktiUlang(inv: RawMaterialInvoice, files: File[]) {
    const proof = await readOneProof(files);
    if (!proof) return;
    const ok = await confirmDialog({ title: `Tandai PV ${inv.noInvoiceVendor || inv.id} lunas?`, message: `Bukti bayar ${proof.fileName} disimpan dan PV ditandai Paid (tidak lewat Finance).`, confirmLabel: "Simpan" });
    if (!ok) return;
    setBusy(inv.id);
    try {
      unwrapAction(await payPaidAdditionInvoiceAction(inv.id, proof));
      await refresh({ full: true });
    } catch (e) {
      void alertDialog({ title: "Gagal menyimpan bukti bayar", message: e instanceof Error ? e.message : String(e), tone: "danger" });
    } finally {
      setBusy(null);
    }
  }

  const th = "px-3 py-2 text-left text-[10.5px] font-medium uppercase tracking-wider text-text-muted";
  const td = "px-3 py-2";

  return (
    <div className="overflow-hidden rounded-lg border-2 border-[#BFD3EA] bg-surface-card">
      <div className="flex flex-wrap items-center gap-2 border-b border-border-subtle bg-info-bg px-5 py-3">
        <span className="font-sans text-[13px] font-semibold text-info-fg">Tambahan warna sudah dibayar</span>
        <StatusPill tone="info">{requests.length + waitingPv.length + unpaidInvoices.length} perlu diproses</StatusPill>
        <span className="font-sans text-[11px] text-text-muted">Dari Perubahan MRP (PPIC). Tanpa approval: catat PO (supplier + entitas), lalu PV + bukti bayar. PV langsung berstatus Paid.</span>
        <Button size="xs" variant="muted" className="ml-auto" onClick={() => void reload()}>
          Muat ulang
        </Button>
      </div>
      <div className="flex flex-col gap-4 p-4 font-sans text-xs text-[#31414F]">
        {loadError && <div className="rounded-md border border-[#EFC9C4] bg-danger-bg px-3 py-2 text-danger-fg">{loadError}</div>}

        {requests.length > 0 && (
          <div className="flex flex-col gap-3">
            <div className="font-semibold text-text-primary">1. Catat PO (pilih supplier dan entitas)</div>
            {requests.map((r) => (
              <div key={r.crId} className="rounded-md border border-border-subtle">
                <div className="flex flex-wrap items-center gap-2 border-b border-[#F1F4F7] bg-[#F7F9FB] px-3 py-2">
                  <span className="font-mono font-semibold text-text-primary">{r.mrpId}</span>
                  <span className="font-mono text-text-muted">{r.crId}</span>
                  <span className="text-text-muted">
                    · {r.createdBy || "PPIC"} · {formatDate(r.createdAt.slice(0, 10))}
                  </span>
                  {r.alasan && <span className="text-text-muted">· {r.alasan}</span>}
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[720px] border-collapse">
                    <thead>
                      <tr>
                        <th className={th}>Warna</th>
                        <th className={th}>Lengan</th>
                        <th className={th + " text-right"}>Roll</th>
                        <th className={th}>Vendor</th>
                        <th className={th}>Supplier</th>
                        <th className={th}>Entitas</th>
                      </tr>
                    </thead>
                    <tbody>
                      {r.lines.map((l) => {
                        const p = pickOf(l.materialRowId);
                        return (
                          <tr key={l.materialRowId} className="border-t border-[#F1F4F7]">
                            <td className={td + " font-semibold"}>{l.warna}</td>
                            <td className={td}>{l.lengan}</td>
                            <td className={td + " text-right font-mono"}>{fmtRoll(l.qtyRoll)}</td>
                            <td className={td}>{l.vendors.map(vendorName).join(", ") || "—"}</td>
                            <td className={td}>
                              <select value={p.supplier} onChange={(e) => setPick(l.materialRowId, { supplier: e.target.value })} className="rounded-md border border-[#DDE4EB] px-2 py-1">
                                <option value="">— pilih supplier —</option>
                                {materialSupplierNamesForWarna(hargaKain, l.warna).map((s) => (
                                  <option key={s} value={s}>
                                    {s}
                                  </option>
                                ))}
                              </select>
                            </td>
                            <td className={td}>
                              <select value={p.entitas} onChange={(e) => setPick(l.materialRowId, { entitas: e.target.value })} className="rounded-md border border-[#DDE4EB] px-2 py-1">
                                <option value="">— pilih entitas —</option>
                                {entitasList.map((e) => (
                                  <option key={e.id} value={e.nama}>
                                    {e.nama}
                                  </option>
                                ))}
                              </select>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <div className="flex justify-end border-t border-[#F1F4F7] px-3 py-2">
                  <Button variant="primary" size="sm" disabled={busy === r.crId} onClick={() => void catatPo(r)}>
                    {busy === r.crId ? "Mencatat…" : "Catat PO (langsung disetujui)"}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}

        {waitingPv.length > 0 && (
          <div className="flex flex-col gap-2">
            <div className="font-semibold text-text-primary">2. Buat PV + unggah bukti bayar</div>
            <div className="overflow-x-auto rounded-md border border-border-subtle">
              <table className="w-full min-w-[720px] border-collapse">
                <thead>
                  <tr>
                    <th className={th}>No PO</th>
                    <th className={th}>MRP</th>
                    <th className={th}>Supplier</th>
                    <th className={th}>Vendor</th>
                    <th className={th}>Entitas</th>
                    <th className={th + " text-right"}>Roll sisa</th>
                    <th className={th + " text-right"}>Nilai</th>
                    <th className={th} />
                  </tr>
                </thead>
                <tbody>
                  {waitingPv.map((p: MaterialPO) => (
                    <tr key={p.id} className="border-t border-[#F1F4F7]">
                      <td className={td + " font-mono font-medium"} title={p.id}>
                        {poDisplayNo(p.id, p.entity)}
                      </td>
                      <td className={td + " font-mono"}>{p.mrpId}</td>
                      <td className={td}>{p.supplier}</td>
                      <td className={td}>{vendorName(p.vendorProduksi)}</td>
                      <td className={td}>{p.entity || "—"}</td>
                      <td className={td + " text-right font-mono"}>{fmtRoll(p.rollCount - p.invoicedRolls)}</td>
                      <td className={td + " text-right font-mono"}>{formatRupiah(p.amount)}</td>
                      <td className={td + " text-right"}>
                        <Button
                          variant="primary"
                          size="xs"
                          onClick={() => {
                            setPvProof(null);
                            setPvPoId(p.id);
                          }}
                        >
                          Buat PV + bukti bayar
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {unpaidInvoices.length > 0 && (
          <div className="flex flex-col gap-2">
            <div className="font-semibold text-danger-fg">PV tambahan yang bukti bayarnya belum tersimpan</div>
            {unpaidInvoices.map((inv) => (
              <div key={inv.id} className="flex flex-wrap items-center gap-3 rounded-md border border-[#EFC9C4] bg-danger-bg px-3 py-2">
                <span className="font-semibold">{inv.noInvoiceVendor || inv.id}</span>
                <span className="font-mono text-text-muted">
                  {inv.mrpId} · {inv.supplier} · {formatRupiah(inv.totalBiaya)}
                </span>
                <div className="ml-auto min-w-[260px]">
                  <FileDropZone accept=".pdf,.jpg,.jpeg,.png" disabled={busy === inv.id} onFiles={(fs) => void uploadBuktiUlang(inv, fs)} title="Upload bukti bayar" compact />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <SidePanel
        open={!!pvPo}
        onClose={() => setPvPoId(null)}
        title={pvPo ? `Buat PV tambahan sudah dibayar · ${pvPo.id}` : ""}
        subtitle={pvPo ? `${pvPo.mrpId} · ${pvPo.supplier} · ${vendorName(pvPo.vendorProduksi)}` : undefined}
        width={1180}
      >
        {pvPo && (
          <div className="flex flex-col gap-3">
            <div className="rounded-md border border-[#BFD3EA] bg-info-bg p-3 font-sans text-xs text-info-fg">
              <div className="mb-1.5 font-semibold">
                Bukti bayar <span className="text-danger-fg">*</span>
                <span className="ml-1 font-normal text-text-muted">wajib; PV langsung berstatus Paid tanpa lewat Finance</span>
              </div>
              <FileDropZone accept=".pdf,.jpg,.jpeg,.png" onFiles={(fs) => void readOneProof(fs).then((p) => p && setPvProof(p))} title="Tarik bukti bayar ke sini atau klik untuk memilih" fileLabel={pvProof?.fileName} compact />
            </div>
            <PayingVoucherWizard
              key={pvPo.id}
              po={pvPo}
              mrpDetails={mrpDetails}
              onCancel={() => setPvPoId(null)}
              onSubmit={async (input) => {
                if (!pvProof) throw new Error("Unggah bukti bayar dulu (kotak di atas formulir).");
                unwrapAction(await bookPaidAdditionInvoiceAction(pvPo.id, input, pvProof));
                await refresh({ full: true });
                setPvPoId(null);
                setPvProof(null);
              }}
            />
          </div>
        )}
      </SidePanel>
    </div>
  );
}
