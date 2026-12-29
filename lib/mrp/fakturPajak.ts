// Pilihan faktur pajak (owner 2026-12-17): dipilih Finance bersama entitas pada persetujuan PO Material (per warna), pada halaman Payment untuk PV yang entitasnya
// dipilih di sana (PO Level 1-2), dan oleh Procurement pada PO tambahan warna sudah dibayar. Nilai: true = menggunakan, false = tidak menggunakan,
// undefined = belum dipilih (sistem tidak mengisi otomatis). Modul MURNI (tanpa database/jaringan).

export const FAKTUR_PAJAK_YA = "Menggunakan faktur pajak";
export const FAKTUR_PAJAK_TIDAK = "Tidak menggunakan faktur pajak";

/** PV yang dibukukan sejak tanggal ini wajib punya pilihan faktur pajak sebelum dibayar. PV lama (sebelum fitur ini) tetap bisa dibayar tanpa pilihan. */
export const FAKTUR_PAJAK_WAJIB_MULAI = "2026-12-17";

export type FakturPajak = boolean | undefined;

/** Nilai kolom database (boolean / null) -> nilai aplikasi. */
export const fakturPajakFromDb = (v: unknown): FakturPajak => (v === true ? true : v === false ? false : undefined);

export const fakturPajakLabel = (v?: boolean | null): string => (v === true ? FAKTUR_PAJAK_YA : v === false ? FAKTUR_PAJAK_TIDAK : "Belum dipilih");

/** Isi kolom "Faktur Pajak" di unduhan PO Material (owner 2026-12-29): singkat, karena nama kolomnya sudah menjelaskan. */
export const fakturPajakKolom = (v?: boolean | null): string => (v === true ? "Ya" : v === false ? "Tidak" : "—");

/** Nilai <select>: "" (belum dipilih) | "ya" | "tidak". */
export const fakturPajakToSelect = (v?: boolean | null): "" | "ya" | "tidak" => (v === true ? "ya" : v === false ? "tidak" : "");
export const fakturPajakFromSelect = (s: string): FakturPajak => (s === "ya" ? true : s === "tidak" ? false : undefined);

export const FAKTUR_PAJAK_OPTIONS: { value: "ya" | "tidak"; label: string }[] = [
  { value: "ya", label: FAKTUR_PAJAK_YA },
  { value: "tidak", label: FAKTUR_PAJAK_TIDAK },
];

/** Kunci pengelompokan untuk pemecahan PO: "1" menggunakan, "0" tidak, "" belum dipilih. */
export const fakturPajakKey = (v?: boolean | null): string => (v === true ? "1" : v === false ? "0" : "");

/** Apakah PV ini WAJIB sudah punya pilihan faktur pajak sebelum dibayar (hanya PV yang dibukukan sejak FAKTUR_PAJAK_WAJIB_MULAI). */
export const fakturPajakRequired = (bookedAt?: string | null): boolean => !!bookedAt && bookedAt.slice(0, 10) >= FAKTUR_PAJAK_WAJIB_MULAI;
