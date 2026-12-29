"use client";

import { useState } from "react";
import { NumberInput } from "@/components/mrp/number-input";
import { claimDepositPlan, formatRupiah, type ClaimDepositAlur, type ClaimDepositInput } from "@/lib/mrp/derive";

const ALUR: { key: ClaimDepositAlur; label: string; hint: string }[] = [
  { key: "FINANCE", label: "Lewat Finance", hint: "Deposit memotong PV, lalu Finance yang menyelesaikan." },
  { key: "LUNAS", label: "Langsung lunas", hint: "Lunas tanpa Finance jika deposit menutup seluruh PV." },
  { key: "LUAR_ERP", label: "Di luar ERP", hint: "Saldo dipotong, PV pengganti dibayar penuh oleh Finance." },
];

/** Isian deposit di popup PV pengganti (satu roll maupun gabungan). `saldo` = saldo deposit supplier saat popup dibuka. */
export function useClaimDeposit(saldo: number, kredit: number, nilaiBaru: number) {
  const [alur, setAlur] = useState<ClaimDepositAlur>("LUNAS");
  const [amount, setAmount] = useState<number | undefined>(undefined);
  const [keterangan, setKeterangan] = useState("");
  const plan = claimDepositPlan(alur, amount, saldo, kredit, nilaiBaru);
  return {
    saldo,
    alur,
    // Ganti alur = kembali ke nilai bawaan, supaya angka untuk PV tidak terbawa jadi pemakaian di luar ERP (atau sebaliknya).
    setAlur: (next: ClaimDepositAlur) => {
      setAlur(next);
      setAmount(undefined);
    },
    setAmount,
    keterangan,
    setKeterangan,
    plan,
    valid: alur !== "LUAR_ERP" || (plan.dipakai > 0 && keterangan.trim().length > 0),
    input: { alur, amount: plan.dipakai, keterangan: alur === "LUAR_ERP" ? keterangan.trim() : undefined } as ClaimDepositInput,
  };
}

function Baris({ label, nilai, tebal }: { label: string; nilai: string; tebal?: boolean }) {
  return (
    <div className={"flex items-center justify-between font-sans text-[11.5px] text-[#31414F]" + (tebal ? " font-semibold" : "")}>
      <span>{label}</span>
      <span className="font-mono">{nilai}</span>
    </div>
  );
}

export function ClaimDepositSection({ supplier, deposit }: { supplier: string; deposit: ReturnType<typeof useClaimDeposit> }) {
  const { alur, plan } = deposit;
  return (
    <div className="mt-3 rounded-md border border-[#E4E8EE] bg-white px-3 py-2.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">Deposit {supplier}</span>
        <span className="font-sans text-[11px] text-text-muted">
          Tersedia <span className="font-mono font-semibold text-success-fg">{formatRupiah(plan.tersedia)}</span>
        </span>
      </div>

      <div className="mt-2 grid grid-cols-3 overflow-hidden rounded-md border border-[#CBD5DF]">
        {ALUR.map((a) => (
          <button
            key={a.key}
            type="button"
            aria-pressed={alur === a.key}
            onClick={() => deposit.setAlur(a.key)}
            className={"border-r border-[#CBD5DF] px-1 py-1.5 font-sans text-[11px] font-semibold last:border-r-0 " + (alur === a.key ? "bg-action-primary text-white" : "bg-white text-action-primary")}
          >
            {a.label}
          </button>
        ))}
      </div>
      <div className="mt-1 font-sans text-[10.5px] text-text-muted">{ALUR.find((a) => a.key === alur)?.hint}</div>

      <label className="mt-2 block font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">Deposit dipakai</label>
      <NumberInput value={plan.dipakai} onChange={(v) => deposit.setAmount(Math.min(v, plan.maks))} currency placeholder="Rp 0" className="input mt-1 w-full" />
      <div className="mt-1 font-sans text-[10.5px] text-text-muted">Maksimal {formatRupiah(plan.maks)}</div>

      {alur === "LUAR_ERP" && (
        <>
          <label className="mt-2 block font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">
            Keterangan <span className="text-danger-fg">*wajib</span>
          </label>
          <input value={deposit.keterangan} onChange={(e) => deposit.setKeterangan(e.target.value)} placeholder="Dipakai untuk apa" className="input mt-1 w-full" />
        </>
      )}

      <div className="mt-2 flex flex-col gap-1 border-t border-[#F1F4F7] pt-2">
        <Baris label="Dibayar Finance" nilai={formatRupiah(plan.sisaPv)} tebal />
        <Baris label="Sisa saldo deposit" nilai={formatRupiah(plan.sisaSaldo)} />
      </div>
    </div>
  );
}
