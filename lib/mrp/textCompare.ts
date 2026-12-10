/** [ppic-cepat 2026-12-10] Pembanding teks untuk pengurutan tabel besar (Tracking Item puluhan ribu baris, tabel umum).
 *  `a.localeCompare(b, locales, options)` membuat ulang aturan pembanding di SETIAP panggilan; di Tracking Item pengurutan saja memakan ~70% waktu
 *  hitung. Menurut spesifikasi ECMA-402, `localeCompare(b, locales, options)` = `new Intl.Collator(locales, options).compare(a, b)`, jadi pembanding
 *  di bawah (dibuat sekali) memberi urutan yang SAMA PERSIS. */
const plain = new Intl.Collator();
const numeric = new Intl.Collator(undefined, { numeric: true });
const idPlain = new Intl.Collator("id-ID");
const idNumericBase = new Intl.Collator("id-ID", { numeric: true, sensitivity: "base" });

/** = `a.localeCompare(b)` */
export const compareText = (a: string, b: string): number => plain.compare(a, b);
/** = `a.localeCompare(b, undefined, { numeric: true })` */
export const compareTextNumeric = (a: string, b: string): number => numeric.compare(a, b);
/** = `a.localeCompare(b, "id-ID")` */
export const compareTextId = (a: string, b: string): number => idPlain.compare(a, b);
/** = `a.localeCompare(b, "id-ID", { numeric: true, sensitivity: "base" })` */
export const compareTextIdNumericBase = (a: string, b: string): number => idNumericBase.compare(a, b);
