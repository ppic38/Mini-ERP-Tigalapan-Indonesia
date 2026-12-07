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
