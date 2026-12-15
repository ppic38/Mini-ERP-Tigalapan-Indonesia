"use client";

import { useMemo, useState } from "react";
import { SidePanel } from "@/components/ui/side-panel";
import { Button } from "@/components/ui/button";
import { alertDialog } from "@/components/ui/confirm-dialog";
import { useMrpStore } from "@/lib/mrp/store";
import { ekspedisiDepositBalance, ekspedisiDepositEntriesFor } from "@/lib/mrp/ekspedisiInvoice";
import { formatDateTime, formatRupiah, isEkspedisiBerbiaya } from "@/lib/mrp/derive";

type Mode = "TAMBAH" | "KURANGI" | "ATUR";

const MODE_LABEL: Record<Mode, string> = {
  TAMBAH: "Tambah deposit",
  KURANGI: "Kurangi deposit",
  ATUR: "Atur saldo ke nilai",
};

const digitsOnly = (s: string) => s.replace(/\D/g, "");

/** Panel samping "Deposit Ekspedisi" (Procurement, migration 0100): saldo tiap ekspedisi, form tambah / kurangi / atur saldo, dan riwayat perubahannya. Saldo dipakai
 *  melunasi invoice ekspedisi lewat tombol "Bayar Deposit" di tabel Invoice Ekspedisi. */
export function EkspedisiDepositPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const deposits = useMrpStore((s) => s.ekspedisiDeposits);
  const rates = useMrpStore((s) => s.ekspedisiRates);
  const deliveryKolis = useMrpStore((s) => s.deliveryKolis);
  const adjust = useMrpStore((s) => s.adjustEkspedisiDeposit);

  // Semua ekspedisi yang dikenal: Master Data Ekspedisi, yang sudah punya ledger, dan yang dipakai pengiriman (resi) -- pengiriman internal tanpa biaya tidak ikut.
  const names = useMemo(() => {
    const set = new Set<string>();
    for (const r of rates) if (r.nama) set.add(r.nama);
    for (const d of deposits) set.add(d.ekspedisi);
    for (const k of deliveryKolis) if (k.ekspedisi) set.add(k.ekspedisi);
    return Array.from(set)
      .filter(isEkspedisiBerbiaya)
      .sort((a, b) => a.localeCompare(b, "id-ID", { numeric: true }));
  }, [rates, deposits, deliveryKolis]);

  const [selected, setSelected] = useState("");
  const [mode, setMode] = useState<Mode>("TAMBAH");
  const [amountText, setAmountText] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);

  const current = selected && names.includes(selected) ? selected : "";
  const balance = current ? ekspedisiDepositBalance(current, deposits) : 0;
  const amount = Number(digitsOnly(amountText) || "0");
  const entries = current ? ekspedisiDepositEntriesFor(current, deposits) : [];
  const after = mode === "TAMBAH" ? balance + amount : mode === "KURANGI" ? balance - amount : amount;
  const invalid = !current || (mode === "ATUR" ? amountText === "" : amount <= 0) || (mode === "KURANGI" && amount > balance + 0.5);

  async function submit() {
    if (invalid || saving) return;
    setSaving(true);
    try {
      await adjust({ ekspedisi: current, mode, amount, note: note.trim() || undefined });
      setAmountText("");
      setNote("");
    } catch (err) {
      void alertDialog({ title: "Deposit tidak tersimpan", message: err instanceof Error ? err.message : String(err), tone: "danger" });
    } finally {
      setSaving(false);
    }
  }

  const field = "rounded-md border border-[#DDE4EB] px-3 py-2 font-sans text-[12.5px] text-text-primary";
  const label = "flex flex-col gap-1 font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted";

  return (
    <SidePanel open={open} onClose={onClose} title="Deposit Ekspedisi" subtitle="Saldo deposit tiap ekspedisi. Invoice ekspedisi bisa dilunasi dengan memotong saldo ini; sisanya dibayar Finance." width={860}>
      <div className="flex flex-col gap-5">
        <div className="overflow-hidden rounded-md border border-[#CBD5DF] bg-white">
          <table className="w-full border-collapse font-sans text-[11.5px] text-[#31414F]">
            <thead>
              <tr>
                <th className="text-left">Ekspedisi</th>
                <th className="text-right">Saldo</th>
                <th className="text-right">Aksi</th>
              </tr>
            </thead>
            <tbody>
              {names.length === 0 && (
                <tr>
                  <td colSpan={3} className="px-3 py-3 text-center text-text-muted">
                    Belum ada ekspedisi. Tambahkan dulu di Master Data Ekspedisi.
                  </td>
                </tr>
              )}
              {names.map((n) => {
                const saldo = ekspedisiDepositBalance(n, deposits);
                return (
                  <tr key={n} className={current === n ? "bg-info-bg" : undefined}>
                    <td className="px-3 py-2 font-medium">{n}</td>
                    <td className={"px-3 py-2 text-right font-mono " + (saldo > 0 ? "font-semibold" : "text-text-muted")}>{formatRupiah(saldo)}</td>
                    <td className="px-3 py-2 text-right">
                      <Button variant="muted" size="xs" onClick={() => setSelected(n)}>
                        Ubah saldo
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {current ? (
          <div className="rounded-md border border-[#CBD5DF] bg-white p-4">
            <div className="font-sans text-[13px] font-semibold text-text-primary">
              {current} <span className="font-mono font-medium text-text-muted">· saldo {formatRupiah(balance)}</span>
            </div>
            <div className="mt-3 flex flex-wrap gap-4 font-sans text-[12px] text-[#31414F]">
              {(Object.keys(MODE_LABEL) as Mode[]).map((m) => (
                <label key={m} className="flex cursor-pointer items-center gap-1.5">
                  <input type="radio" name="mode-deposit" checked={mode === m} onChange={() => setMode(m)} />
                  {MODE_LABEL[m]}
                </label>
              ))}
            </div>
            <div className="mt-3 grid grid-cols-2 gap-3">
              <label className={label}>
                {mode === "ATUR" ? "Saldo yang diinginkan (Rp)" : "Jumlah (Rp)"}
                <input
                  value={amountText ? Number(digitsOnly(amountText)).toLocaleString("id-ID") : ""}
                  onChange={(e) => setAmountText(digitsOnly(e.target.value))}
                  inputMode="numeric"
                  placeholder="0"
                  className={field + " font-mono text-[14px] font-semibold"}
                />
              </label>
              <label className={label}>
                Catatan (opsional)
                <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="Mis. transfer deposit tanggal ..." className={field} />
              </label>
            </div>
            <div className="mt-2 font-sans text-[11.5px] text-text-muted">
              {mode === "KURANGI" && amount > balance + 0.5 ? (
                <span className="font-semibold text-danger-fg">Jumlah melebihi saldo yang tersedia.</span>
              ) : amountText !== "" ? (
                <>
                  Saldo menjadi <span className="font-mono font-semibold text-text-primary">{formatRupiah(after)}</span>
                </>
              ) : (
                "Isi jumlahnya dulu."
              )}
            </div>
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="ghost" size="md" onClick={() => setSelected("")}>
                Batal
              </Button>
              <Button variant="primary" size="md" disabled={invalid || saving} onClick={() => void submit()}>
                {saving ? "Menyimpan…" : "Simpan"}
              </Button>
            </div>
          </div>
        ) : (
          <div className="rounded-md border border-dashed border-[#CBD5DF] px-4 py-3 text-center font-sans text-[12px] text-text-muted">Pilih ekspedisi di tabel di atas untuk menambah, mengurangi, atau mengatur saldonya.</div>
        )}

        {current && (
          <div>
            <div className="mb-1.5 font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">Riwayat deposit {current}</div>
            <div className="overflow-hidden rounded-md border border-[#CBD5DF] bg-white">
              <table className="w-full border-collapse font-sans text-[11.5px] text-[#31414F]">
                <thead>
                  <tr>
                    <th className="text-left">Tanggal</th>
                    <th className="text-left">Jenis</th>
                    <th className="text-right">Jumlah</th>
                    <th className="text-left">Catatan</th>
                    <th className="text-left">Oleh</th>
                  </tr>
                </thead>
                <tbody>
                  {entries.length === 0 && (
                    <tr>
                      <td colSpan={5} className="px-3 py-3 text-center text-text-muted">
                        Belum ada riwayat.
                      </td>
                    </tr>
                  )}
                  {entries.map((e) => (
                    <tr key={e.id}>
                      <td className="px-3 py-2">{formatDateTime(e.createdAt)}</td>
                      <td className="px-3 py-2">{e.kind === "CREDIT" ? "Masuk" : e.sourceKey ? "Dipakai bayar invoice" : "Keluar"}</td>
                      <td className={"px-3 py-2 text-right font-mono " + (e.kind === "CREDIT" ? "text-success-fg" : "text-danger-fg")}>
                        {e.kind === "CREDIT" ? "+" : "−"}
                        {formatRupiah(e.amount)}
                      </td>
                      <td className="px-3 py-2">{e.note ?? "—"}</td>
                      <td className="px-3 py-2">{e.createdBy ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </SidePanel>
  );
}
