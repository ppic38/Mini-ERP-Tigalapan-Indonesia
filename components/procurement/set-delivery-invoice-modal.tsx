"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { SuratJalanPreview, useSuratJalanFile } from "@/components/procurement/surat-jalan-modal";
import { invoiceUsesSuratJalan } from "@/lib/invoice-import/surat-jalan";
import { downpaymentForInvoice, formatRupiah, localDateString, outstandingAmountForInvoice } from "@/lib/mrp/derive";
import { useMrpStore } from "@/lib/mrp/store";
import type { RawMaterialInvoice } from "@/lib/mrp/types";

/** Popup "Set Delivery" satu invoice di Material Tracking (owner 2026-11-29, menggantikan kotak centang + Set Delivery massal):
 *  isi tanggal delivery dan, untuk invoice yang memakai alur surat jalan (KNITTO, MRP W45 ke atas), boleh sekalian mengunggah PDF surat jalan.
 *  Surat jalan OPSIONAL (supplier sering telat mengirimnya); kalau belum ada, tetap bisa diunggah nanti lewat tombol Upload di kolom Surat Jalan.
 *  Kalau PDF dipilih tetapi tidak cocok dengan invoice, tombol Set Delivery dikunci (ganti atau hapus PDF-nya) supaya salah unggah tidak lolos diam-diam. */
export function SetDeliveryInvoiceModal({ invoice, beforePayment = false, onClose }: { invoice: RawMaterialInvoice; beforePayment?: boolean; onClose: () => void }) {
  const setInvoicesDelivery = useMrpStore((s) => s.setInvoicesDelivery);
  const setInvoiceEarlyDelivery = useMrpStore((s) => s.setInvoiceEarlyDelivery);
  const vendorDeposits = useMrpStore((s) => s.vendorDeposits);
  const [reason, setReason] = useState("");
  // Jalur sebelum lunas: delivery sudah tersimpan tetapi surat jalan gagal -> tombol dikunci supaya tidak dikirim dua kali.
  const [delivered, setDelivered] = useState(false);
  const dp = downpaymentForInvoice(invoice.id, vendorDeposits);
  const sisa = outstandingAmountForInvoice(invoice, vendorDeposits);
  const [date, setDate] = useState(() => localDateString(new Date()));
  const [saving, setSaving] = useState<string | null>(null);
  const [saveError, setSaveError] = useState("");
  const sj = useSuratJalanFile(invoice);
  const { parsed, result, inputRef, fileName, busy, error } = sj;
  const usesSj = invoiceUsesSuratJalan(invoice.supplier, invoice.mrpId);
  const working = !!busy || !!saving;
  // PDF sudah dipilih tetapi belum cocok (atau masih dibaca) = jangan boleh lanjut.
  const sjBlocking = !!fileName && (!parsed || !result || !result.ok);
  const sjHasNew = !!result && result.ok && result.matches.some((m) => !m.alreadySet);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !working) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, working]);

  async function confirm() {
    if (!date) return;
    setSaveError("");
    if (beforePayment) {
      // Delivery dulu: surat jalan hanya diterima server untuk invoice yang sudah tidak berstatus INVOICED.
      let saved = false;
      try {
        setSaving("Menyimpan tanggal delivery…");
        await setInvoiceEarlyDelivery(invoice.id, date, reason);
        saved = true;
        setDelivered(true);
        if (sjHasNew) {
          setSaving("Menyimpan code roll dari surat jalan…");
          await sj.apply();
        }
        onClose();
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setSaveError(saved ? "Set Delivery sudah tersimpan, tetapi surat jalan gagal: " + msg + " Unggah lagi dari Material Tracking." : msg);
      } finally {
        setSaving(null);
      }
      return;
    }
    try {
      if (sjHasNew) {
        setSaving("Menyimpan code roll dari surat jalan…");
        await sj.apply();
      }
      setSaving("Menyimpan tanggal delivery…");
      await setInvoicesDelivery([invoice.id], date);
      onClose();
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(null);
    }
  }

  const totalRoll = invoice.colorEntries.reduce((n, c) => n + c.rolls.length, 0);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B131B]/45 p-4" onClick={() => !working && onClose()}>
      <div className="flex max-h-[90vh] w-full max-w-[640px] flex-col overflow-hidden rounded-[9px] bg-surface-card shadow-[0_12px_32px_rgba(11,19,27,.28)]" onClick={(e) => e.stopPropagation()}>
        <div className="px-5 py-4">
          <div className="font-sans text-[17px] font-bold text-text-primary">Set Delivery{beforePayment ? " sebelum lunas" : ""} · invoice {invoice.noInvoiceVendor || invoice.id}</div>
          <div className="mt-0.5 font-sans text-[11.5px] text-text-muted">
            {invoice.mrpId} · {invoice.supplier} → {invoice.destinationVendor} · {totalRoll} roll. {beforePayment ? "Vendor bisa langsung Good Receive; pembayaran tetap menunggu Finance." : "Status berubah dari Paid menjadi Delivery Material."}
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-3 font-sans text-[12px] text-[#31414F]">
          {beforePayment && (
            <div className="mb-4 rounded-md border border-[#F0DFC2] bg-warning-bg px-3.5 py-3 text-warning-fg">
              <div className="font-semibold">Invoice ini BELUM lunas.</div>
              <div className="mt-1">
                Nilai PV {formatRupiah(invoice.totalBiaya)}
                {dp > 0 ? " · DP " + formatRupiah(dp) : ""} · sisa yang harus dibayar <span className="font-semibold">{formatRupiah(sisa)}</span>.
              </div>
              <div className="mt-1">
                Lakukan hanya kalau material benar-benar sudah atau sedang diantar supplier. Finance tetap membayar dan mengunggah bukti bayar; sesudah dibayar tidak perlu Set Delivery lagi. Salah klik hanya bisa
                dibatalkan Sysadmin, selama vendor belum menerima rollnya.
              </div>
              <label className="mt-3 block font-sans text-[11px] font-medium uppercase tracking-wider">Alasan (wajib)</label>
              <textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                disabled={working || delivered}
                rows={2}
                placeholder="mis. DP sudah dibayar, material sudah tiba di vendor"
                className="mt-1 w-full rounded-md border border-[#DDE4EB] bg-white px-[11px] py-[8px] font-sans text-[12px] text-text-primary"
              />
            </div>
          )}
          <label className="font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">Tanggal delivery</label>
          <input
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            disabled={working}
            className="mt-1.5 w-full rounded-md border border-[#DDE4EB] px-[11px] py-[9px] font-mono text-[12.5px] font-medium text-text-primary"
          />

          {usesSj ? (
            <div className="mt-5 rounded-md border border-[#E4E9EE] bg-[#FAFBFC] px-3.5 py-3">
              <div className="font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">Surat jalan (opsional)</div>
              <p className="mt-1 text-text-muted">
                Unggah PDF &quot;Bukti Keluar Barang&quot; {invoice.supplier} kalau sudah ada: ERP memasang code roll-nya ke roll invoice ini sehingga vendor tidak perlu mengetik. Belum ada? Langsung Set Delivery saja: vendor
                WAJIB mengisi code roll sendiri di Good Receive. Surat jalan tetap bisa diunggah nanti dari kolom Surat Jalan.
              </p>
              <div className="mt-2.5 flex items-center gap-2">
                <input ref={inputRef} type="file" accept="application/pdf,.pdf" className="hidden" onChange={(e) => void sj.pick(e.target.files?.[0])} />
                <Button variant="ghost" size="md" disabled={working} onClick={() => inputRef.current?.click()}>
                  {fileName ? "Ganti PDF" : "Pilih PDF surat jalan"}
                </Button>
                {fileName && (
                  <Button variant="ghost" size="md" disabled={working} onClick={sj.reset}>
                    Hapus PDF
                  </Button>
                )}
                <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-text-muted">{fileName || "Belum ada berkas"}</span>
              </div>
              {busy && <div className="mt-2 text-info-fg">{busy}</div>}
              {error && <div className="mt-2 rounded-md border border-[#EFC9C4] bg-[#FCF3F1] px-3 py-2 font-medium text-danger-fg">{error}</div>}
              {parsed && result && <SuratJalanPreview parsed={parsed} result={result} />}
            </div>
          ) : (
            <p className="mt-4 text-text-muted">Invoice ini tidak memakai alur surat jalan (code roll diisi vendor di Good Receive), jadi cukup tanggal delivery.</p>
          )}

          {saving && <div className="mt-3 text-info-fg">{saving}</div>}
          {saveError && <div className="mt-3 rounded-md border border-[#EFC9C4] bg-[#FCF3F1] px-3 py-2 font-medium text-danger-fg">{saveError}</div>}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-border-subtle px-5 py-4">
          {sjBlocking && !working && <span className="mr-auto font-sans text-[11px] text-danger-fg">PDF belum cocok dengan invoice ini: ganti atau hapus PDF untuk lanjut.</span>}
          <Button variant="ghost" size="md" onClick={onClose} disabled={working}>
            {delivered ? "Tutup" : "Batal"}
          </Button>
          <Button variant="primary" size="md" onClick={() => void confirm()} disabled={working || !date || sjBlocking || delivered || (beforePayment && !reason.trim())}>
            {sjHasNew ? "Set Delivery + simpan code roll" : beforePayment ? "Set Delivery sebelum lunas" : "Set Delivery"}
          </Button>
        </div>
      </div>
    </div>
  );
}
