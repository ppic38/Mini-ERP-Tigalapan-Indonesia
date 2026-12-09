/** Judul kelompok jenis produk (mis. "W42 REGULER") di halaman vendor: PO Produksi, Cutting, Finish Good, Reject & Rework.
 *  Hanya pembatas tampilan; lihat lib/mrp/kategoriTampilan.ts. `boxed` = kotak berdiri sendiri (di dalam panel berpadding);
 *  bawaan = pita selebar tabel (di antara baris tabel). */
export function KategoriBanner({ label, info, boxed = false }: { label: string; info?: string; boxed?: boolean }) {
  return (
    <div
      className={
        "flex items-center gap-3 bg-[#EAF2FA] px-4 py-1.5 font-sans text-[11px] font-bold uppercase tracking-wider text-info-fg " +
        (boxed ? "mb-2 rounded-md border border-[#CFE0EF]" : "border-y border-[#CFE0EF]")
      }
    >
      <span className="truncate">{label}</span>
      {info && <span className="ml-auto flex-none font-mono text-[10.5px] font-medium normal-case tracking-normal text-text-muted">{info}</span>}
    </div>
  );
}
