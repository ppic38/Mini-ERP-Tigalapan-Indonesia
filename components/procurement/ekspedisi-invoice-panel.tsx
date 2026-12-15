"use client";

import { useMemo, useState } from "react";
import { pvStatusChip, pvStatusTally } from "@/components/procurement/pv-status-chip";
import { alertDialog, confirmDialog } from "@/components/ui/confirm-dialog";
import { DataTable, aggDistinct, aggSum, type ColumnDef, type FilterDef } from "@/components/mrp/data-table";
import { MultiFileInput } from "@/components/mrp/multi-file-input";
import { VendorPhotoLinks, VendorPhotoSummary, kirimDateText } from "@/components/mrp/ekspedisi-photo-links";
import { useMrpStore } from "@/lib/mrp/store";
import { readProofAsDataUrl } from "@/lib/mrp/clientFiles";
import { viewEkspedisiInvoiceFiles, type AttachFile } from "@/lib/mrp/attachments";
import { ekspedisiBaseKey, ekspedisiDepositBalance, ekspedisiInvoiceBadge, ekspedisiInvoiceSisa, ekspedisiResiGroups, type EkspedisiResiGroup } from "@/lib/mrp/ekspedisiInvoice";
import type { DeliveryKoli } from "@/lib/mrp/types";
import { formatDate, formatRupiah } from "@/lib/mrp/derive";
import { VENDOR_PRODUKSI } from "@/lib/mrp/seed";
import { ResiKoliDetail } from "@/components/mrp/resi-koli-detail";
import { exportKoliResiExcel } from "@/lib/mrp/exportKoliResiExcel";
import { EkspedisiKoliDownloadDialog } from "@/components/procurement/ekspedisi-koli-download-dialog";
import { Button } from "@/components/ui/button";
import { KpiCard } from "@/components/ui/kpi-card";
import { EkspedisiDepositPanel } from "@/components/procurement/ekspedisi-deposit-panel";
import { SysadminActionsBar } from "@/components/sysadmin/correction-dialog";
import { ekspedisiInvoiceCorrections } from "@/components/sysadmin/finance-corrections";

const vendorName = (id: string) => VENDOR_PRODUKSI[id]?.name ?? id;
// Urutan status di baris kelompok (owner 2026-12-15, sama dengan tab Invoice Vendor dan Invoice Material).
const EKSPEDISI_STATUS_URUTAN = ["Submitted", "Approve", "Not Paid", "Paid"];
const ekspedisiTone = (label: string) => (label === "Paid" ? "success" : label === "Not Paid" ? "warning" : label === "Approve" ? "info" : "neutral") as "success" | "warning" | "info" | "neutral";
const kg = (n: number) => n.toLocaleString("id-ID", { maximumFractionDigits: 2 }) + " kg";

async function readFile(file: File): Promise<AttachFile | { error: string }> {
  const r = await readProofAsDataUrl(file);
  return "error" in r ? { error: r.error } : { dataUrl: r.dataUrl, fileName: r.fileName };
}

/** Selisih biaya aktual terhadap estimasi tarif master. Tidak ada estimasi (ekspedisi tidak ada di Master Data) = tanpa pembanding. */
function diffText(biaya: number, estimasi: number): { text: string; tone: string } | null {
  if (!(biaya > 0) || !(estimasi > 0)) return null;
  const diff = biaya - estimasi;
  const pct = (diff / estimasi) * 100;
  const sign = diff > 0 ? "+" : diff < 0 ? "−" : "";
  return {
    text: `${sign}${formatRupiah(Math.abs(diff))} (${sign}${Math.abs(pct).toFixed(1)}%)`,
    tone: diff > 0 ? "text-danger-fg" : diff < 0 ? "text-success-fg" : "text-text-muted",
  };
}

/** Satu baris isian pengiriman operan di dialog Validasi (biaya disimpan sebagai teks angka seperti kolom biaya utama). */
type OperanDraft = { noResi: string; ekspedisi: string; biayaText: string; noNota: string };
const digitsOnly = (s: string) => s.replace(/[^0-9]/g, "");
const MAX_OPERAN = 5;

function EkspedisiInvoiceModal({ group, onClose }: { group: EkspedisiResiGroup; onClose: () => void }) {
  const saveEkspedisiInvoice = useMrpStore((s) => s.saveEkspedisiInvoice);
  const ekspedisiRates = useMrpStore((s) => s.ekspedisiRates);
  const inv = group.invoice;
  const [noResi, setNoResi] = useState(inv?.noResi ?? group.noResi);
  const [noNota, setNoNota] = useState(inv?.noNota ?? "");
  // Kalau invoice punya pengiriman operan, kolom biaya ini hanya pengiriman PERTAMA (`biayaUtama`); total ada di inv.biaya.
  const [biayaText, setBiayaText] = useState(inv ? String(Math.round(inv.biayaUtama ?? inv.biaya)) : "");
  const [operan, setOperan] = useState<OperanDraft[]>(
    (inv?.operan ?? []).map((o) => ({ noResi: o.noResi, ekspedisi: o.ekspedisi ?? "", biayaText: String(Math.round(o.biaya)), noNota: o.noNota ?? "" }))
  );
  const [catatan, setCatatan] = useState(inv?.catatan ?? "");
  const [files, setFiles] = useState<AttachFile[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const biayaUtama = Number(digitsOnly(biayaText)) || 0;
  const operanTotal = operan.reduce((s, o) => s + (Number(digitsOnly(o.biayaText)) || 0), 0);
  const biaya = biayaUtama + operanTotal; // TOTAL ongkir resi ini (pengiriman pertama + semua operan)
  const perKg = group.beratResi > 0 && biaya > 0 ? biaya / group.beratResi : 0;
  const diff = diffText(biaya, group.estimasiMaster);
  const hasNota = files.length > 0 || (inv?.notaCount ?? 0) > 0;
  const vendorNoResi = inv?.noResiAsli ?? group.noResi;
  const resiChanged = noResi.trim() !== vendorNoResi;
  const updateOperan = (i: number, patch: Partial<OperanDraft>) => setOperan((rows) => rows.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));

  async function run(submitAfter: boolean) {
    if (busy) return;
    if (!noResi.trim()) return setError("No resi wajib diisi.");
    if (biayaUtama <= 0) return setError(operan.length > 0 ? "Biaya pengiriman pertama harus lebih dari 0." : "Biaya ekspedisi harus lebih dari 0.");
    for (const [i, o] of operan.entries()) {
      if (!o.noResi.trim()) return setError(`No resi pengiriman operan ${i + 1} wajib diisi (atau hapus barisnya).`);
      if ((Number(digitsOnly(o.biayaText)) || 0) <= 0) return setError(`Biaya pengiriman operan ${i + 1} harus lebih dari 0.`);
    }
    if (submitAfter && !hasNota) return setError("Upload nota/lampiran ekspedisi dulu sebelum diajukan ke Finance.");
    setBusy(true);
    setError("");
    try {
      // Satu alur: simpan + unggah nota + (ajukan), satu kali ambil-ulang data di akhir (sebelumnya tiga langkah dengan tiga kali ambil-ulang, sehingga lama).
      const res = await saveEkspedisiInvoice(
        {
          key: group.key,
          keys: group.keys,
          noResi: noResi.trim(),
          biaya: biayaUtama,
          operan: operan.map((o) => ({ noResi: o.noResi.trim(), ekspedisi: o.ekspedisi.trim(), biaya: Number(digitsOnly(o.biayaText)) || 0, noNota: o.noNota.trim() })),
          noNota: noNota.trim(),
          catatan: catatan.trim(),
          submit: submitAfter,
        },
        files
      );
      if (res.extraError) {
        setError("Biaya tersimpan, tetapi langkah berikutnya gagal: " + res.extraError);
        return;
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-[#0B131B]/45 p-4" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()} role="presentation">
      <div role="dialog" aria-modal="true" className="flex max-h-[92vh] w-full max-w-[640px] flex-col overflow-hidden rounded-xl bg-white shadow-[0_12px_32px_rgba(11,19,27,.25)]">
        <div className="border-b border-[#E4E9EE] px-6 py-4">
          <div className="font-sans text-[15px] font-semibold text-text-primary">Validasi invoice ekspedisi</div>
          <div className="mt-0.5 font-sans text-[11.5px] text-text-muted">
            Biaya yang disimpan di sini menggantikan tarif master sebagai ongkir HPP untuk resi ini.
          </div>
        </div>

        <div className="flex flex-col gap-4 overflow-y-auto px-6 py-4">
          <div className="grid grid-cols-2 gap-x-6 gap-y-2 rounded-md border border-[#E4E9EE] bg-[#FAFBFC] p-3 font-sans text-[11.5px] text-[#31414F]">
            {group.keys.length > 1 && (
              <div className="col-span-2 rounded-md border border-[#BFD7EE] bg-info-bg px-3 py-2 font-sans text-[11.5px] text-info-fg">
                <span className="font-semibold">Gabungan {group.keys.length} pengiriman vendor</span> dengan no resi yang sama, total <span className="font-mono font-semibold">{group.koliIds.length} koli</span> dan{" "}
                <span className="font-mono font-semibold">{kg(group.beratResi)}</span>. Cocokkan dengan jumlah koli dan berat di nota ekspedisi; satu nota ini divalidasi sebagai satu data.
              </div>
            )}
            {group.staleBiaya != null && (
              <div className="col-span-2 rounded-md border border-[#F0DFC2] bg-warning-bg px-3 py-2 font-sans text-[11.5px] text-warning-fg">
                Sebagian pengiriman ini sudah divalidasi terpisah sebelumnya (total <span className="font-mono font-semibold">{formatRupiah(group.staleBiaya)}</span>). Menyimpan di sini menggantinya dengan satu invoice gabungan.
              </div>
            )}
            <div>
              MRP: <span className="font-mono font-semibold">{group.mrpIds.join(", ")}</span>
            </div>
            <div>
              Vendor: <span className="font-semibold">{vendorName(group.vendorProduksi)}</span>
            </div>
            <div>
              Ekspedisi: <span className="font-semibold">{group.ekspedisi}</span>
            </div>
            <div>
              Tgl kirim: <span className="font-mono">{kirimDateText(group)}</span>
            </div>
            <div className="col-span-2">
              No koli ({group.koliIds.length} koli): <span className="font-mono">{group.noKolis.join(", ")}</span>
            </div>
            <div>
              No resi dari vendor: <span className="font-mono font-semibold">{vendorNoResi || "—"}</span>
            </div>
            <div>
              Lampiran vendor: <VendorPhotoLinks ids={group.photoKoliIds} className="font-semibold text-action-primary underline" />
            </div>
            <div>
              Berat resi: <span className="font-mono font-semibold">{kg(group.beratResi)}</span>
            </div>
            <div>
              Tarif master: <span className="font-mono">{group.tarifMasterPerKg > 0 ? `${formatRupiah(group.tarifMasterPerKg)}/kg` : "tidak ada di Master Data"}</span>
            </div>
            <div className="col-span-2">
              Estimasi ongkir (tarif master x berat): <span className="font-mono font-semibold">{group.estimasiMaster > 0 ? formatRupiah(group.estimasiMaster) : "—"}</span>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1 font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">
              No resi (sesuai nota ekspedisi)
              <input
                value={noResi}
                onChange={(e) => setNoResi(e.target.value)}
                maxLength={80}
                className="rounded-md border border-[#DDE4EB] px-3 py-2 font-mono text-[12.5px] normal-case tracking-normal text-text-primary"
              />
              {resiChanged && <span className="font-sans text-[10.5px] font-medium normal-case tracking-normal text-warning-fg">Berbeda dari resi vendor — no resi di data pengiriman ikut diubah.</span>}
            </label>
            <label className="flex flex-col gap-1 font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">
              No nota/invoice ekspedisi (opsional)
              <input
                value={noNota}
                onChange={(e) => setNoNota(e.target.value)}
                maxLength={80}
                className="rounded-md border border-[#DDE4EB] px-3 py-2 font-mono text-[12.5px] normal-case tracking-normal text-text-primary"
              />
            </label>
            <label className="col-span-2 flex flex-col gap-1 font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">
              {operan.length > 0 ? "Biaya pengiriman pertama / resi vendor (Rp)" : "Biaya ekspedisi aktual, total resi ini (Rp)"}
              <span className="flex items-stretch gap-2">
                <input
                  value={biayaText ? Number(digitsOnly(biayaText)).toLocaleString("id-ID") : ""}
                  onChange={(e) => setBiayaText(digitsOnly(e.target.value))}
                  inputMode="numeric"
                  placeholder="0"
                  className="min-w-0 flex-1 rounded-md border border-[#DDE4EB] px-3 py-2 font-mono text-[14px] font-semibold normal-case tracking-normal text-text-primary"
                />
                {group.estimasiMaster > 0 && (
                  <button
                    type="button"
                    onClick={() => setBiayaText(String(Math.round(group.estimasiMaster)))}
                    disabled={biayaUtama === Math.round(group.estimasiMaster)}
                    title="Isi biaya dengan estimasi tarif master x berat resi, kalau nota ekspedisi sesuai tarif master"
                    className="flex-none rounded-md border border-action-primary bg-white px-3 font-sans text-[11.5px] font-semibold normal-case tracking-normal text-action-primary hover:bg-info-bg disabled:cursor-default disabled:border-[#CBD5DF] disabled:bg-[#F2F5F8] disabled:text-success-fg"
                  >
                    {biayaUtama === Math.round(group.estimasiMaster) ? "✓ Sesuai estimasi master" : `Valid sesuai master (${formatRupiah(group.estimasiMaster)})`}
                  </button>
                )}
              </span>
              <span className="font-sans text-[11px] font-normal normal-case tracking-normal text-text-muted">
                {perKg > 0 ? (
                  <>
                    {operan.length > 0 ? "Total semua pengiriman setara " : "Setara "}
                    <span className="font-mono">{formatRupiah(Math.round(perKg))}/kg</span>
                    {diff && (
                      <>
                        {" · selisih dari estimasi master: "}
                        <span className={"font-mono font-semibold " + diff.tone}>{diff.text}</span>
                      </>
                    )}
                  </>
                ) : (
                  "Isi total biaya sesuai nota ekspedisi."
                )}
              </span>
            </label>
            <div className="col-span-2 flex flex-col gap-2 rounded-md border border-[#E4E9EE] bg-[#FAFBFC] p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">Pengiriman operan (resi kedua dst.)</div>
                <button
                  type="button"
                  onClick={() => setOperan((rows) => [...rows, { noResi: "", ekspedisi: "", biayaText: "", noNota: "" }])}
                  disabled={operan.length >= MAX_OPERAN}
                  className="flex-none rounded-md border border-action-primary bg-white px-3 py-1 font-sans text-[11.5px] font-semibold normal-case tracking-normal text-action-primary hover:bg-info-bg disabled:cursor-not-allowed disabled:opacity-50"
                >
                  + Tambah pengiriman operan
                </button>
              </div>
              {operan.length === 0 ? (
                <div className="font-sans text-[11px] font-normal normal-case tracking-normal text-text-muted">
                  Kalau barang dioper ke ekspedisi lain sehingga terbit resi kedua, tambahkan di sini. Ongkirnya dijumlahkan dengan pengiriman pertama dan dibagi ke semua koli resi ini.
                </div>
              ) : (
                operan.map((o, i) => (
                  <div key={i} className="grid grid-cols-2 gap-2 rounded-md border border-[#E4E9EE] bg-white p-2.5">
                    <div className="col-span-2 flex items-center justify-between font-sans text-[11.5px] font-semibold normal-case tracking-normal text-[#31414F]">
                      <span>Pengiriman operan {i + 1}</span>
                      <button type="button" onClick={() => setOperan((rows) => rows.filter((_, idx) => idx !== i))} className="font-sans text-[11px] font-semibold text-danger-fg underline">
                        Hapus
                      </button>
                    </div>
                    <label className="flex flex-col gap-1 font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">
                      No resi operan
                      <input
                        value={o.noResi}
                        onChange={(e) => updateOperan(i, { noResi: e.target.value })}
                        maxLength={80}
                        className="rounded-md border border-[#DDE4EB] px-3 py-2 font-mono text-[12.5px] normal-case tracking-normal text-text-primary"
                      />
                    </label>
                    <label className="flex flex-col gap-1 font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">
                      Ekspedisi operan (opsional)
                      <input
                        value={o.ekspedisi}
                        onChange={(e) => updateOperan(i, { ekspedisi: e.target.value })}
                        list="ekspedisi-operan-options"
                        maxLength={80}
                        className="rounded-md border border-[#DDE4EB] px-3 py-2 font-sans text-[12.5px] normal-case tracking-normal text-text-primary"
                      />
                    </label>
                    <label className="flex flex-col gap-1 font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">
                      Biaya pengiriman operan (Rp)
                      <input
                        value={o.biayaText ? Number(digitsOnly(o.biayaText)).toLocaleString("id-ID") : ""}
                        onChange={(e) => updateOperan(i, { biayaText: digitsOnly(e.target.value) })}
                        inputMode="numeric"
                        placeholder="0"
                        className="rounded-md border border-[#DDE4EB] px-3 py-2 font-mono text-[13px] font-semibold normal-case tracking-normal text-text-primary"
                      />
                    </label>
                    <label className="flex flex-col gap-1 font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">
                      No nota operan (opsional)
                      <input
                        value={o.noNota}
                        onChange={(e) => updateOperan(i, { noNota: e.target.value })}
                        maxLength={80}
                        className="rounded-md border border-[#DDE4EB] px-3 py-2 font-mono text-[12.5px] normal-case tracking-normal text-text-primary"
                      />
                    </label>
                  </div>
                ))
              )}
              <datalist id="ekspedisi-operan-options">
                {ekspedisiRates.map((r) => (
                  <option key={r.id} value={r.nama} />
                ))}
              </datalist>
              {operan.length > 0 && (
                <div className="flex items-center justify-between rounded-md bg-info-bg px-3 py-2 font-sans text-[12px] normal-case tracking-normal text-info-fg">
                  <span>
                    Total ongkir (pertama + {operan.length} operan): <span className="font-mono font-semibold">{formatRupiah(biayaUtama)}</span> + <span className="font-mono font-semibold">{formatRupiah(operanTotal)}</span>
                  </span>
                  <span className="font-mono text-[14px] font-semibold">{formatRupiah(biaya)}</span>
                </div>
              )}
            </div>
            <label className="col-span-2 flex flex-col gap-1 font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">
              Catatan (opsional)
              <input
                value={catatan}
                onChange={(e) => setCatatan(e.target.value)}
                maxLength={500}
                className="rounded-md border border-[#DDE4EB] px-3 py-2 font-sans text-[12.5px] normal-case tracking-normal text-text-primary"
              />
            </label>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">
              Nota / lampiran ekspedisi (wajib sebelum diajukan){operan.length > 0 ? " — termasuk resi pengiriman operan" : ""}
            </div>
            {(inv?.notaCount ?? 0) > 0 && (
              <div className="flex items-center gap-2 font-sans text-[11.5px] text-[#31414F]">
                <span>{inv?.notaCount} file sudah diunggah.</span>
                <button onClick={() => void viewEkspedisiInvoiceFiles(group.key, "NOTA")} className="font-semibold text-action-primary underline">
                  Lihat / Download
                </button>
                <span className="text-text-muted">Memilih file baru di bawah akan mengganti semuanya.</span>
              </div>
            )}
            <MultiFileInput files={files} onChange={setFiles} readFile={readFile} accept="application/pdf,image/jpeg,image/png" />
          </div>

          {error && <div className="rounded-md border border-[#F1C9C9] bg-danger-bg px-3 py-2 font-sans text-[11.5px] font-medium text-danger-fg">{error}</div>}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[#E4E9EE] px-6 py-3.5">
          <button onClick={onClose} disabled={busy} className="rounded-md border border-[#CBD5DF] bg-white px-4 py-2 font-sans text-xs font-semibold text-[#31414F] hover:bg-[#F7F9FB] disabled:opacity-50">
            Batal
          </button>
          <button onClick={() => void run(false)} disabled={busy} className="rounded-md border border-action-primary bg-white px-4 py-2 font-sans text-xs font-semibold text-action-primary disabled:opacity-50">
            {busy ? "Menyimpan…" : "Simpan"}
          </button>
          <button
            onClick={() => void run(true)}
            disabled={busy || !hasNota}
            title={!hasNota ? "Upload nota ekspedisi dulu" : undefined}
            className="rounded-md bg-action-primary px-4 py-2 font-sans text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
          >
            Simpan &amp; Ajukan ke Finance
          </button>
        </div>
      </div>
    </div>
  );
}

/** Rincian pengiriman yang digabung dalam satu baris resi (nomor resi sama dipakai beberapa pengiriman vendor). Dulu berupa teks biru "gabungan N pengiriman"
 *  di bawah nomor resi; sekarang hanya tampil saat baris dibuka (owner 2026-11-06). */
function GabunganPengirimanList({ g }: { g: EkspedisiResiGroup }) {
  const byShipment = new Map<string, DeliveryKoli[]>();
  for (const k of g.kolis) {
    const key = ekspedisiBaseKey(k);
    byShipment.set(key, [...(byShipment.get(key) ?? []), k]);
  }
  const rows = Array.from(byShipment.values()).sort((a, b) => (a[0].deliveredAt ?? "").localeCompare(b[0].deliveredAt ?? ""));
  return (
    <div className="overflow-hidden rounded-md border border-[#E4E9EE] bg-white">
      <div className="border-b border-[#E4E9EE] bg-[#F2F5F8] px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">Gabungan {rows.length} pengiriman</div>
      {rows.map((ks, i) => (
        <div key={ekspedisiBaseKey(ks[0])} className="flex items-center gap-x-4 border-b border-[#F1F4F7] px-3 py-1.5 font-sans text-[11.5px] text-[#31414F] last:border-b-0">
          <span className="w-[100px] flex-none font-semibold">Pengiriman {i + 1}</span>
          <span className="w-[110px] flex-none">kirim {formatDate(ks[0].deliveredAt)}</span>
          <span className="min-w-0 flex-1 font-mono text-[11px]">koli {ks.map((k) => k.noKoli || k.id).join(", ")}</span>
          <span className="flex-none font-mono">{ks.length} koli</span>
        </div>
      ))}
    </div>
  );
}

/** Rincian ongkir per pengiriman kalau invoice punya pengiriman operan: pengiriman pertama (resi vendor) + tiap operan, dan totalnya. */
function OperanList({ inv, ekspedisi }: { inv: NonNullable<EkspedisiResiGroup["invoice"]>; ekspedisi: string }) {
  const operan = inv.operan ?? [];
  const rows = [{ label: "Pengiriman pertama", noResi: inv.noResi, ekspedisi, biaya: inv.biayaUtama ?? inv.biaya - operan.reduce((s, o) => s + o.biaya, 0) }, ...operan.map((o, i) => ({ label: `Operan ${i + 1}`, noResi: o.noResi, ekspedisi: o.ekspedisi ?? "—", biaya: o.biaya }))];
  return (
    <div className="overflow-hidden rounded-md border border-[#E4E9EE] bg-white">
      <div className="border-b border-[#E4E9EE] bg-[#F2F5F8] px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">Ongkir per pengiriman (operan dijumlahkan)</div>
      {rows.map((r) => (
        <div key={r.label} className="flex items-center gap-x-4 border-b border-[#F1F4F7] px-3 py-1.5 font-sans text-[11.5px] text-[#31414F]">
          <span className="w-[130px] flex-none font-semibold">{r.label}</span>
          <span className="w-[140px] flex-none font-mono">{r.noResi}</span>
          <span className="min-w-0 flex-1">{r.ekspedisi}</span>
          <span className="flex-none font-mono">{formatRupiah(r.biaya)}</span>
        </div>
      ))}
      <div className="flex items-center justify-between px-3 py-1.5 font-sans text-[11.5px] font-semibold text-[#31414F]">
        <span>Total ongkir resi</span>
        <span className="font-mono">{formatRupiah(inv.biaya)}</span>
      </div>
    </div>
  );
}

/** Panel "Invoice Ekspedisi" di Paying Voucher (Invoice), Procurement. Satu baris per resi yang sudah terkirim: Procurement mencocokkan nota ekspedisi dengan
 *  lampiran vendor, menyesuaikan no resi dan biaya aktual, lalu mengajukannya ke Finance. Biaya tervalidasi dipakai sebagai ongkir HPP resi itu (derive.ts). */
export function EkspedisiInvoicePanel() {
  const deliveryKolis = useMrpStore((s) => s.deliveryKolis);
  const ekspedisiRates = useMrpStore((s) => s.ekspedisiRates);
  const submitEkspedisiInvoice = useMrpStore((s) => s.submitEkspedisiInvoice);
  const withdrawEkspedisiInvoice = useMrpStore((s) => s.withdrawEkspedisiInvoice);
  const payWithDeposit = useMrpStore((s) => s.payEkspedisiInvoiceWithDeposit);
  const ekspedisiDeposits = useMrpStore((s) => s.ekspedisiDeposits);
  const groups = useMemo(() => ekspedisiResiGroups(deliveryKolis, ekspedisiRates), [deliveryKolis, ekspedisiRates]);
  const [editKey, setEditKey] = useState<string | null>(null);
  const [downloadOpen, setDownloadOpen] = useState(false);
  const [depositOpen, setDepositOpen] = useState(false);

  /** Unduh Excel rincian koli satu resi: satu sheet berisi semua koli, satu baris per koli dan size (bisa difilter). */
  async function downloadKoliExcel(g: EkspedisiResiGroup) {
    const noResi = g.invoice?.noResi ?? g.noResi;
    try {
      const safe = (noResi || "resi").replace(/[^\w.-]+/g, "_");
      await exportKoliResiExcel({ resis: [{ noResi, ekspedisi: g.ekspedisi, vendorName: vendorName(g.vendorProduksi), kolis: g.kolis }] }, `Rincian-Koli-Resi-${safe}.xlsx`);
    } catch (e) {
      await alertDialog({ title: "Gagal membuat Excel", message: e instanceof Error ? e.message : "Terjadi kesalahan saat membuat file Excel.", tone: "danger" });
    }
  }
  const editing = editKey ? groups.find((g) => g.key === editKey) : undefined;

  const toProcess = groups.filter((g) => !g.invoice || g.invoice.status === "DRAFT").length;

  // Kartu ringkasan (owner 2026-12-15): saldo Deposit Ekspedisi, resi yang menunggu diproses, yang menunggu pembayaran Finance, dan yang dilunasi lewat deposit.
  const ekspedisiNames = Array.from(new Set([...ekspedisiDeposits.map((d) => d.ekspedisi), ...groups.map((g) => g.ekspedisi)])).filter(Boolean);
  const totalSaldo = ekspedisiNames.reduce((s, n) => s + ekspedisiDepositBalance(n, ekspedisiDeposits), 0);
  const saldoCount = ekspedisiNames.filter((n) => ekspedisiDepositBalance(n, ekspedisiDeposits) > 0.5).length;
  const waitingFinance = groups.filter((g) => g.invoice?.status === "SUBMITTED");
  const paidByDeposit = groups.filter((g) => g.invoice?.paidVia === "DEPOSIT");

  async function bayarDeposit(g: EkspedisiResiGroup) {
    const biaya = g.invoice?.biaya ?? 0;
    const saldo = ekspedisiDepositBalance(g.ekspedisi, ekspedisiDeposits);
    const dipakai = Math.min(saldo, biaya);
    const penuh = dipakai >= biaya - 0.5;
    const ok = await confirmDialog({
      title: "Bayar dengan deposit?",
      message: penuh
        ? `Invoice ekspedisi resi ${g.invoice?.noResi ?? g.noResi} sebesar ${formatRupiah(biaya)} dilunasi dari saldo deposit ${g.ekspedisi} (${formatRupiah(saldo)}). Saldo menjadi ${formatRupiah(saldo - biaya)}. Invoice langsung berstatus Paid dan tidak perlu dibayar Finance.`
        : `Saldo deposit ${g.ekspedisi} (${formatRupiah(saldo)}) lebih kecil dari biaya invoice resi ${g.invoice?.noResi ?? g.noResi} (${formatRupiah(biaya)}). Seluruh saldo dipakai, lalu sisanya ${formatRupiah(biaya - dipakai)} diajukan ke Finance untuk dibayar.`,
      confirmLabel: penuh ? "Lunasi dengan deposit" : "Pakai saldo dan ajukan sisanya",
    });
    if (!ok) return;
    try {
      const r = await payWithDeposit(g.key);
      await alertDialog({
        title: r.paidFully ? "Lunas dengan deposit" : "Deposit dipakai sebagian",
        message: r.paidFully ? `Invoice resi ${g.invoice?.noResi ?? g.noResi} lunas: ${formatRupiah(r.used)} dipotong dari deposit ${g.ekspedisi}.` : `Deposit ${formatRupiah(r.used)} sudah dipotong. Sisa ${formatRupiah(r.sisa)} diajukan ke Finance untuk dibayar.`,
      });
    } catch {
      // pesan gagal sudah ditampilkan store
    }
  }

  async function submit(g: EkspedisiResiGroup) {
    const ok = await confirmDialog({
      title: "Ajukan ke Finance?",
      message: `Invoice ekspedisi resi ${g.invoice?.noResi ?? g.noResi} sebesar ${formatRupiah(g.invoice?.biaya ?? 0)} akan diajukan ke Finance untuk dibayar.`,
      confirmLabel: "Ajukan",
    });
    if (!ok) return;
    try {
      await submitEkspedisiInvoice(g.key);
    } catch {
      // pesan gagal sudah ditampilkan store
    }
  }

  async function withdraw(g: EkspedisiResiGroup) {
    const ok = await confirmDialog({
      title: "Tarik kembali dari Finance?",
      message: `Invoice ekspedisi resi ${g.invoice?.noResi ?? g.noResi} kembali ke status tervalidasi supaya bisa diperbaiki, lalu diajukan lagi.`,
      confirmLabel: "Tarik kembali",
    });
    if (!ok) return;
    try {
      await withdrawEkspedisiInvoice(g.key);
    } catch {
      // pesan gagal sudah ditampilkan store
    }
  }

  const columns: ColumnDef<EkspedisiResiGroup>[] = [
    { key: "sysadmin", label: "Aksi Sysadmin", default: true, sysadmin: true, render: (g) => <SysadminActionsBar compact actions={ekspedisiInvoiceCorrections(g.key, g.invoice)} /> },
    // Owner 2026-12-15: No MRP dan Vendor disembunyikan bawaan (sudah jadi kelompok), tetap bisa dinyalakan dari menu Kolom.
    { key: "mrp", label: "No MRP", default: false, aggregate: aggDistinct((g) => g.mrpIds.join(", "), "MRP"), render: (g) => <span className="font-mono">{g.mrpIds.join(", ")}</span> },
    { key: "jumlah", label: "Jumlah Invoice", default: true, aggregate: (rows) => `${rows.length} Invoice`, render: () => "1 Invoice" },
    { key: "vendor", label: "Vendor", default: false, aggregate: aggDistinct((g) => vendorName(g.vendorProduksi), "Vendor"), render: (g) => vendorName(g.vendorProduksi) },
    { key: "ekspedisi", label: "Ekspedisi", default: true, aggregate: aggDistinct((g) => g.ekspedisi, "Ekspedisi"), render: (g) => g.ekspedisi },
    // Daftar nomor koli disembunyikan secara default (owner 2026-11-05): nomornya terlihat saat baris dibuka (klik nomor untuk melihat isinya), atau tampilkan lewat menu Kolom.
    { key: "koli", label: "No Koli", default: false, render: (g) => <span className="font-mono text-[11px]">{g.noKolis.join(", ")}</span> },
    { key: "jumlahKoli", aggregate: aggSum((g) => g.koliIds.length, (n) => <span className="font-semibold">{n}</span>), label: "Jumlah Koli", default: true, align: "right", render: (g) => <span className="font-mono font-semibold">{g.koliIds.length}</span> },
    // Tgl Kirim dan Estimasi Master disembunyikan secara bawaan (owner 2026-11-06); tetap ada di menu Kolom, dan tanggal per pengiriman terlihat saat baris dibuka.
    { key: "tgl", label: "Tgl Kirim", default: false, render: (g) => <span className="whitespace-nowrap">{kirimDateText(g)}</span> },
    { key: "berat", aggregate: aggSum((g) => g.beratResi, (n) => <span className="font-semibold">{kg(n)}</span>), label: "Berat Resi", default: true, align: "right", render: (g) => <span className="font-mono">{kg(g.beratResi)}</span> },
    {
      key: "estimasi", aggregate: aggSum((g) => g.estimasiMaster, (n) => <span className="font-semibold">{formatRupiah(n)}</span>),
      label: "Estimasi Master",
      default: false,
      align: "right",
      render: (g) => <span className="font-mono">{g.estimasiMaster > 0 ? formatRupiah(g.estimasiMaster) : "—"}</span>,
    },
    {
      key: "biaya",
      label: "Biaya Aktual",
      default: true,
      align: "right",
      aggregate: aggSum((g) => g.invoice?.biaya ?? 0, (n) => <span className="font-mono font-semibold">{formatRupiah(n)}</span>),
      // Selisih terhadap estimasi master (teks merah "+Rp ... (+x%)") dihapus dari sel ini (owner 2026-11-06); selisihnya tetap terlihat di dialog Validasi/Ubah.
      render: (g) =>
        g.invoice ? (
          <div className="flex flex-col items-center">
            <span className="font-mono font-semibold">{formatRupiah(g.invoice.biaya)}</span>
            {(g.invoice.operan?.length ?? 0) > 0 && <span className="font-sans text-[10px] text-info-fg">termasuk {g.invoice.operan?.length} operan</span>}
            {(g.invoice.depositUsed ?? 0) > 0 && <span className="font-sans text-[10px] text-info-fg">deposit {formatRupiah(g.invoice.depositUsed ?? 0)}</span>}
          </div>
        ) : (
          <span className="text-text-muted">—</span>
        ),
    },
    {
      key: "lampiranVendor",
      label: "Lampiran Vendor",
      default: true,
      // Satu tombol saja; lampiran lengkap (kalau lebih dari satu pengiriman) dibuka lewat daftar kecil saat diklik.
      render: (g) => (
        <VendorPhotoSummary
          ids={g.photoKoliIds}
          labelOf={(id, i) => {
            const k = g.kolis.find((x) => x.id === id);
            return `Pengiriman ${i + 1} · koli ${k?.noKoli || id} · kirim ${formatDate(k?.deliveredAt)}`;
          }}
        />
      ),
    },
    {
      key: "nota",
      label: "Nota Ekspedisi",
      default: true,
      render: (g) =>
        (g.invoice?.notaCount ?? 0) > 0 ? (
          <span onClick={(e) => e.stopPropagation()}>
            <button onClick={() => void viewEkspedisiInvoiceFiles(g.key, "NOTA")} className="font-sans text-[11px] font-semibold text-action-primary underline">
              Lihat ({g.invoice?.notaCount})
            </button>
          </span>
        ) : (
          <span className="text-text-muted">—</span>
        ),
    },
    {
      key: "status",
      label: "Status",
      default: true,
      sortValue: (g) => EKSPEDISI_STATUS_URUTAN.indexOf(ekspedisiInvoiceBadge(g.invoice?.status).label),
      aggregate: pvStatusTally((g: EkspedisiResiGroup) => ekspedisiInvoiceBadge(g.invoice?.status).label, ekspedisiTone, EKSPEDISI_STATUS_URUTAN),
      render: (g) => pvStatusChip(ekspedisiInvoiceBadge(g.invoice?.status).label, ekspedisiInvoiceBadge(g.invoice?.status).tone),
    },
    {
      key: "aksi",
      label: "Aksi",
      default: true,
      render: (g) => {
        const s = g.invoice?.status;
        return (
          <span onClick={(e) => e.stopPropagation()} className="inline-flex items-center gap-2">
            <button onClick={() => void downloadKoliExcel(g)} className="font-sans text-[11px] font-semibold text-action-primary underline" title="Unduh Excel rincian koli (satu sheet, semua koli)">
              Excel
            </button>
            {s !== "SUBMITTED" && s !== "PAID" && (
              <button onClick={() => setEditKey(g.key)} className="font-sans text-[11px] font-semibold text-action-primary underline">
                {s ? "Ubah" : "Validasi"}
              </button>
            )}
            {s === "DRAFT" && (
              <button
                onClick={() => void submit(g)}
                disabled={(g.invoice?.notaCount ?? 0) === 0}
                title={(g.invoice?.notaCount ?? 0) === 0 ? "Upload nota ekspedisi dulu (lewat Ubah)" : undefined}
                className="rounded bg-action-primary px-2 py-0.5 font-sans text-[10.5px] font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
              >
                Ajukan
              </button>
            )}
            {s === "DRAFT" && (g.invoice?.biaya ?? 0) > 0 && (
              <button
                onClick={() => void bayarDeposit(g)}
                disabled={(g.invoice?.notaCount ?? 0) === 0 || ekspedisiDepositBalance(g.ekspedisi, ekspedisiDeposits) < 0.5}
                title={
                  (g.invoice?.notaCount ?? 0) === 0
                    ? "Upload nota ekspedisi dulu (lewat Ubah)"
                    : ekspedisiDepositBalance(g.ekspedisi, ekspedisiDeposits) < 0.5
                      ? `Saldo deposit ${g.ekspedisi} kosong`
                      : `Saldo deposit ${g.ekspedisi}: ${formatRupiah(ekspedisiDepositBalance(g.ekspedisi, ekspedisiDeposits))}`
                }
                className="rounded border border-accent-blue px-2 py-0.5 font-sans text-[10.5px] font-semibold text-accent-blue-2 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Bayar Deposit
              </button>
            )}
            {s === "SUBMITTED" && (
              <button onClick={() => void withdraw(g)} className="font-sans text-[11px] font-semibold text-warning-fg underline">
                Tarik kembali
              </button>
            )}
            {s === "SUBMITTED" && (g.invoice?.depositUsed ?? 0) > 0 && (
              <span className="font-sans text-[10.5px] text-text-muted">sisa {formatRupiah(ekspedisiInvoiceSisa(g.invoice))}</span>
            )}
            {s === "PAID" && (
              <span className="font-sans text-[10.5px] text-text-muted">{g.invoice?.paidVia === "DEPOSIT" ? "Lunas via deposit" : "Lunas"} {formatDate(g.invoice?.paidAt)}</span>
            )}
          </span>
        );
      },
    },
  ];

  // Pembagian dua tabel: belum punya invoice ekspedisi (belum divalidasi Procurement) dan sudah punya (Approve, Not Paid, Paid).
  const belumDivalidasi = groups.filter((g) => !g.invoice);
  const riwayatInvoice = groups.filter((g) => !!g.invoice);
  const col = (key: string, over?: Partial<ColumnDef<EkspedisiResiGroup>>): ColumnDef<EkspedisiResiGroup> => ({ ...columns.find((c) => c.key === key)!, ...over });
  const openColumns: ColumnDef<EkspedisiResiGroup>[] = [
    col("mrp"),
    { key: "jumlah", label: "Jumlah Resi", default: true, aggregate: (rows) => `${rows.length} Resi`, render: () => "1 Resi" },
    col("vendor"),
    col("ekspedisi"),
    col("jumlahKoli"),
    col("tgl", { default: true }),
    col("berat"),
    col("estimasi", { default: true }),
    col("lampiranVendor"),
    col("aksi"),
  ];
  const searchDef = {
    placeholder: "Cari no resi, no koli, no MRP, vendor…",
    getText: (g: EkspedisiResiGroup) => [g.noResi, g.invoice?.noResi, g.invoice?.noNota, ...(g.invoice?.operan ?? []).flatMap((o) => [o.noResi, o.noNota]), g.noKolis.join(" "), g.mrpIds.join(" "), vendorName(g.vendorProduksi), g.ekspedisi].filter(Boolean).join(" "),
  };
  const filtersFor = (list: EkspedisiResiGroup[], withStatus: boolean): FilterDef<EkspedisiResiGroup>[] => [
    { label: "No MRP", options: Array.from(new Set(list.flatMap((g) => g.mrpIds))).sort().reverse(), test: (g, v) => g.mrpIds.includes(v) },
    { label: "Vendor", options: Array.from(new Set(list.map((g) => vendorName(g.vendorProduksi)))).sort(), test: (g, v) => vendorName(g.vendorProduksi) === v },
    { label: "Ekspedisi", options: Array.from(new Set(list.map((g) => g.ekspedisi))).sort(), test: (g, v) => g.ekspedisi === v },
    // No resi yang tampil di tabel (sudah termasuk penyesuaian Procurement). Satu nomor resi bisa dipakai beberapa pengiriman, jadi satu pilihan bisa memunculkan beberapa baris.
    { label: "No Resi", options: Array.from(new Set(list.map((g) => g.invoice?.noResi ?? g.noResi).filter(Boolean))).sort((a, b) => a.localeCompare(b, "id-ID", { numeric: true })), test: (g, v) => (g.invoice?.noResi ?? g.noResi) === v },
    ...(withStatus ? [{ label: "Status", options: ["Submitted", "Approve", "Not Paid", "Paid"], test: (g: EkspedisiResiGroup, v: string) => ekspedisiInvoiceBadge(g.invoice?.status).label === v }] : []),
  ];
  const firstColumnRender = (g: EkspedisiResiGroup) => (
    <span className="flex flex-col">
      <span className="font-mono font-medium">{g.invoice?.noResi ?? g.noResi}</span>
      {g.invoice?.noResiAsli && <span className="font-sans text-[10px] text-warning-fg">diubah dari {g.invoice.noResiAsli}</span>}
      {(g.invoice?.operan?.length ?? 0) > 0 && <span className="font-mono text-[10.5px] text-info-fg">+ operan {g.invoice?.operan?.map((o) => o.noResi).join(", ")}</span>}
    </span>
  );
  // Daftar "gabungan N pengiriman" tampil hanya saat baris dibuka.
  const renderExpanded = (g: EkspedisiResiGroup) => (
    <div className="flex flex-col gap-2">
      {g.keys.length > 1 && <GabunganPengirimanList g={g} />}
      {g.invoice && (g.invoice.operan?.length ?? 0) > 0 && <OperanList inv={g.invoice} ekspedisi={g.ekspedisi} />}
      <ResiKoliDetail kolis={g.kolis} onExport={() => downloadKoliExcel(g)} />
    </div>
  );

  return (
    <>
      <div className="grid grid-cols-4 gap-3 max-lg:grid-cols-2">
        <KpiCard label="Saldo deposit ekspedisi" value={formatRupiah(totalSaldo)} valueClassName="text-[20px]" sub={saldoCount > 0 ? `${saldoCount} ekspedisi punya saldo · klik untuk kelola` : "klik untuk kelola deposit"} accent="teal" onClick={() => setDepositOpen(true)} />
        <KpiCard label="Resi belum diproses" value={toProcess} sub="belum divalidasi atau belum diajukan" accent="orange" />
        <KpiCard label="Menunggu Finance" value={waitingFinance.length} sub={`sisa dibayar ${formatRupiah(waitingFinance.reduce((s, g) => s + ekspedisiInvoiceSisa(g.invoice), 0))}`} accent="purple" />
        <KpiCard label="Lunas via deposit" value={paidByDeposit.length} sub={`${formatRupiah(paidByDeposit.reduce((s, g) => s + (g.invoice?.biaya ?? 0), 0))} dipotong dari deposit`} accent="blue" />
      </div>
      {toProcess > 0 && (
        <div className="rounded-lg border border-[#F0DFC2] bg-warning-bg px-5 py-[10px] font-sans text-xs font-medium text-warning-fg">
          {toProcess} resi belum divalidasi atau belum diajukan ke Finance. Selama belum divalidasi, ongkir HPP resi memakai tarif per kg Master Data Ekspedisi.
        </div>
      )}
      {/* Dua tabel seperti Paying Voucher Invoice Material (owner 2026-12-15): resi yang BELUM divalidasi (belum punya invoice ekspedisi) dan riwayat invoice yang sudah divalidasi,
          supaya langsung kelihatan mana yang masih perlu ditangani. */}
      <DataTable<EkspedisiResiGroup>
        title="Resi belum divalidasi"
        // Tampilan sama dengan tab Invoice Vendor dan Invoice Material: hanya tabel yang menggulir, baris lurus di bawah nama kelompok, latar putih, satu MRP terbuka.
        tidy
        whiteRows
        gridScroll
        nowrap
        defaultGroupBy={["No MRP", "Vendor"]}
        headerActions={
          <Button onClick={() => setDownloadOpen(true)} variant="muted" size="xs" disabled={groups.length === 0} title="Unduh Excel rincian koli: pilih MRP, vendor, dan resi, satu file">
            Download Excel
          </Button>
        }
        columns={openColumns}
        rows={belumDivalidasi}
        keyOf={(g) => g.key}
        search={searchDef}
        filterDefs={filtersFor(belumDivalidasi, false)}
        firstColumnLabel="No Resi (MRP)"
        firstColumnRender={firstColumnRender}
        renderExpanded={renderExpanded}
        emptyText="Semua resi yang sudah dikirim vendor sudah divalidasi."
      />
      <DataTable<EkspedisiResiGroup>
        title="Riwayat invoice ekspedisi"
        tidy
        whiteRows
        gridScroll
        nowrap
        defaultGroupBy={["No MRP", "Vendor"]}
        headerActions={
          <Button onClick={() => setDepositOpen(true)} variant="muted" size="xs" title="Lihat dan ubah saldo deposit tiap ekspedisi">
            Deposit Ekspedisi
          </Button>
        }
        columns={columns}
        rows={riwayatInvoice}
        keyOf={(g) => g.key}
        search={searchDef}
        filterDefs={filtersFor(riwayatInvoice, true)}
        firstColumnLabel="No Resi (MRP)"
        firstColumnRender={firstColumnRender}
        renderExpanded={renderExpanded}
        emptyText="Belum ada invoice ekspedisi yang divalidasi."
      />
      <EkspedisiDepositPanel open={depositOpen} onClose={() => setDepositOpen(false)} />
      {editing && <EkspedisiInvoiceModal group={editing} onClose={() => setEditKey(null)} />}
      {downloadOpen && <EkspedisiKoliDownloadDialog groups={groups} onClose={() => setDownloadOpen(false)} />}
    </>
  );
}
