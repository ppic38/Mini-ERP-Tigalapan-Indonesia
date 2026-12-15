// Pilihan koli di Warehouse Penerimaan (owner 2026-12-15): satu resi bisa memuat koli bernomor sama dari MRP berbeda (mis. koli 61 W45 dan koli 61 W43), jadi koli dikenali lewat
// NOMOR KOLI + NO MRP, bukan nomor saja. Dipakai popup Download PO / Download Excel di rincian resi dan filter koli di panel.

type KoliPickItem = { noKoli?: string; deliveryKoliId: string; mrpId?: string };
const SEP = "\u0001";

/** Kunci satu koli: nomor koli + MRP. */
export const koliPickKey = (it: KoliPickItem): string => `${it.noKoli ?? it.deliveryKoliId}${SEP}${it.mrpId ?? ""}`;
/** Teks tampilan: "61" untuk resi satu MRP, "61 (W45)" untuk resi berisi beberapa MRP. */
export const koliPickLabel = (key: string, multiMrp: boolean): string => {
  const [koli, mrp] = key.split(SEP);
  return multiMrp && mrp ? `${koli} (${mrp})` : koli;
};
/** Potongan nama file: "61-W45". */
export const koliPickTag = (key: string): string => key.split(SEP).filter(Boolean).join("-");
