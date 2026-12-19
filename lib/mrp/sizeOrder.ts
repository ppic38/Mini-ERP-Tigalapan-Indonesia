// Urutan size dari kecil ke besar (XXS, XS, S, M, L, XL, 2XL, 3XL, ...) untuk tampilan. Ringan dan murni, aman diimpor dari komponen layar
// (tidak menarik exceljs seperti `compareSize` di exportPoExcel.ts). Size yang tidak dikenal ditaruh paling akhir, urut abjad.

export function sizeRank(size: string): number {
  const s = size.trim().toUpperCase();
  const base = ["XXS", "XS", "S", "M", "L", "XL"].indexOf(s);
  if (base >= 0) return base;
  const n = /^(\d+)XL$/.exec(s);
  if (n) return 4 + Number(n[1]);
  const xs = /^(X{2,})L$/.exec(s);
  if (xs) return 4 + xs[1].length;
  return 99;
}

export function compareSize(a: string, b: string): number {
  return sizeRank(a) - sizeRank(b) || a.localeCompare(b, "id", { numeric: true });
}

export function sortSizes(sizes: Iterable<string>): string[] {
  return Array.from(sizes).sort(compareSize);
}

/** Kode aduan dibuat dari isi size: size diurut kecil ke besar dan dipisah "-"; satu size saja menjadi pasangan ("L" -> "L-L"), sama dengan kode dari Excel PPIC. */
export function aduanKodeFromSizes(sizes: Iterable<string>): string {
  const list = sortSizes(new Set(Array.from(sizes, (s) => s.trim().toUpperCase()).filter(Boolean)));
  if (list.length === 0) return "";
  return list.length === 1 ? `${list[0]}-${list[0]}` : list.join("-");
}

/** Kode khusus (stok roll, langsung) bukan gabungan size, jadi tidak diperiksa terhadap isi size. */
export function isSpecialAduanKode(kode: string): boolean {
  return /^(STOK|LANGSUNG)/i.test(kode.trim());
}

/** Apakah kode aduan menyebut persis size yang ada di baris itu (urutan dan pengulangan seperti "L-L" tidak dipersoalkan). */
export function aduanKodeMatchesSizes(kode: string, sizes: Iterable<string>): boolean {
  if (isSpecialAduanKode(kode)) return true;
  const fromKode = new Set(kode.split("-").map((s) => s.trim().toUpperCase()).filter(Boolean));
  const fromSizes = new Set(Array.from(sizes, (s) => s.trim().toUpperCase()).filter(Boolean));
  if (fromKode.size !== fromSizes.size) return false;
  for (const s of fromSizes) if (!fromKode.has(s)) return false;
  return true;
}

