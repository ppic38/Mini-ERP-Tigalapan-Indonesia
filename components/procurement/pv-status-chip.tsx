import { StatusPill, type PillTone } from "@/components/ui/status-pill";

/** Label status tabel Paying Voucher (owner 2026-12-15): selebar sama (160 px), bergaris tipis, satu status per baris. Dipakai tab Invoice Vendor
 *  dan Invoice Ekspedisi, tampilannya sama dengan Riwayat Paying Voucher di Invoice Material. */
export function pvStatusChip(label: string, tone: PillTone, text: string = label) {
  return (
    <StatusPill key={label} tone={tone} className="w-[160px] justify-center whitespace-nowrap border border-current/40">
      {text}
    </StatusPill>
  );
}

/** Isi sel status di baris kelompok: satu label per status, dengan jumlahnya kalau kelompok berisi lebih dari satu status. `order` = urutan tampil. */
export function pvStatusTally<T>(labelOf: (row: T) => string, toneOf: (label: string) => PillTone, order: string[]) {
  return function PvStatusTally(rows: T[]) {
    const counts = new Map<string, number>();
    for (const r of rows) counts.set(labelOf(r), (counts.get(labelOf(r)) ?? 0) + 1);
    const entries = Array.from(counts).sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
    return <span className="inline-flex flex-col items-center gap-1 align-middle">{entries.map(([label, n]) => pvStatusChip(label, toneOf(label), entries.length > 1 ? `${n} ${label}` : label))}</span>;
  };
}
