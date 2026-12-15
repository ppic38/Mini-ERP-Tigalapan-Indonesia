import type { CellFormulaValue, CellValue as XlsxCellValue, Workbook, Worksheet } from "exceljs";
import { VENDOR_PRODUKSI } from "./seed";
import { koliPickKey, koliPickLabel } from "./koliPick";
import { mokaItemName, warnaWithUsia, type WarehouseReceivableGroup } from "./derive";

// Unduh Excel per resi (Warehouse > Penerimaan, owner 2026-11-04): satu file per batch pengiriman (resi) berisi dua sheet --
//  - "Rincian Item": satu baris per isi koli (koli, warna, lengan, size, jenis, qty, HPP/item, nilai HPP), blok info resi di atas.
//  - "Ringkasan Item": satu baris per warna · lengan · size, dijumlahkan lewat rumus SUMIFS dari sheet Rincian.
// Kolom "Item (MOKA)" (owner 2026-11-09) = nama item format MOKA "WARNA PDK/PJG SIZE", di samping kanan kolom Warna di kedua sheet. Sejak 2026-11-10 WARNA-nya memakai nama di Master Data SKU lewat
// Mapping Warna (mis. FUCHSIA 24S -> FANTA 24S); kolom Warna tetap nama warna di ERP.
// Revisi 2026-11-12 (owner, contoh file BY39 REG): dua kolom tambahan di ujung kanan kedua sheet -- "Kategori" (kategori item di Master SKU/MOKA, mis. COMBED 24S atau KIDS 24S) dan
// "Jenis Lengan dan Ukuran" (mis. PENDEK M), supaya isi unduhan bisa langsung disalin ke format KATEGORI / ITEM / JENIS LENGAN DAN UKURAN / QTY / COGS.
// Header berwarna biru (sama dengan tema ERP), baris berselang-seling, angka berformat. Nilai HPP, total, dan ringkasan ditulis sebagai rumus
// Excel supaya bisa ditelusuri; nilai tersimpan di tiap rumus sama dengan hasil hitung aplikasi. HPP/item berasal dari data HPP Finance
// (hppRowsForInvoicePerRoll) -- "Estimasi" = roll bahan belum ditutup.

const INK = "FF1A1A1F";
const HEAD_BG = "FF2563EB";
const SOFT = "FFF0F3F6";
const ZEBRA = "FFF8FAFF";
const TOTAL_BG = "FFDBEAFE";
const MUTED = "FF6B7280";
const LINE = "FFD3D8DF";
const FONT = "Calibri";
const thin = { style: "thin" as const, color: { argb: LINE } };
const BORDER = { top: thin, left: thin, bottom: thin, right: thin };
const FMT_INT = "#,##0";
const FMT_RP = '"Rp" #,##0';
const FMT_RP_DASH = '"Rp" #,##0;-"Rp" #,##0;"—"';

const SIZE_ORDER = ["XXS", "XS", "S", "M", "L", "XL", "2XL", "3XL", "4XL", "5XL", "6XL"];
const sizeRank = (s: string) => {
  const i = SIZE_ORDER.indexOf(s.toUpperCase());
  return i === -1 ? 999 : i;
};
const cmpSize = (a: string, b: string) => sizeRank(a) - sizeRank(b) || a.localeCompare(b, "id-ID", { numeric: true });
const cmpLengan = (a: string, b: string) => (a === b ? 0 : a === "PENDEK" ? -1 : 1);
const lenganLabel = (l: string) => (l === "PENDEK" ? "Pendek" : "Panjang");
const itemMokaOf = (warna: string, usia: string | undefined, lengan: string, size: string) => mokaItemName(warna, usia as "KIDS" | "DEWASA" | undefined, lengan, size);
const jenisLabel = (k: string) => (k === "FG" ? "Finish Good" : k === "REWORK" ? "Rework" : "Reject");

type CellValue = string | number | null | { formula: string; result: string | number | null };
const f = (formula: string, result: string | number | null): CellValue => ({ formula, result });
const toXlsx = (v: CellValue): XlsxCellValue => (v !== null && typeof v === "object" ? ({ formula: v.formula, result: v.result ?? undefined } as CellFormulaValue) : v);

function styleHeader(ws: Worksheet, rowNo: number, heads: { text: string; numeric: boolean }[]) {
  const row = ws.getRow(rowNo);
  row.height = 28;
  heads.forEach((h, i) => {
    const cell = row.getCell(i + 1);
    cell.value = h.text;
    cell.font = { name: FONT, size: 10, bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: HEAD_BG } };
    cell.alignment = { vertical: "middle", horizontal: h.numeric ? "right" : "left", wrapText: true, indent: h.numeric ? 2 : 0 };
    cell.border = BORDER;
  });
}

function styleBody(ws: Worksheet, rowNo: number, idx: number, fmts: (string | null)[], bold = false, fillArgb?: string) {
  const row = ws.getRow(rowNo);
  row.height = 18;
  fmts.forEach((fmt, i) => {
    const cell = row.getCell(i + 1);
    cell.font = { name: FONT, size: 10, bold, color: { argb: INK } };
    cell.border = BORDER;
    cell.alignment = { vertical: "middle", horizontal: fmt ? "right" : "left" };
    if (fmt) cell.numFmt = fmt;
    const bg = fillArgb ?? (idx % 2 === 1 ? ZEBRA : undefined);
    if (bg) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: bg } };
  });
}

/** `kategoriOf`: kategori item dari Master SKU (lihat skuKategoriLookup di derive.ts); kosong kalau item tidak ada di Master SKU.
 *  `koli`: nomor koli yang diunduh (owner 2026-11-16: unduh satu koli atau seluruh koli); kosong/tidak diisi = seluruh koli resi. */
export type ResiExportOptions = { kategoriOf?: (warna: string, usia: string | undefined, lengan: string, size: string) => string; koli?: string[] };

const jenisLenganUkuran = (lengan: string, size: string) => `${lengan === "PENDEK" ? "PENDEK" : "PANJANG"} ${size}`;

type ResiItem = WarehouseReceivableGroup["items"][number];
const koliOf = (it: ResiItem) => it.noKoli ?? it.deliveryKoliId;

/** Item kembar dalam satu koli digabung jadi satu baris (owner 2026-11-16, keluhan Moka: koli 7 memuat NAVY 24S PDK S lima baris karena berasal dari beberapa roll).
 *  Kunci = koli + warna (dengan usia) + lengan + size + jenis. Qty dijumlahkan; HPP/item = rata-rata tertimbang qty, sehingga Qty x HPP/item tetap sama dengan jumlah
 *  nilai per roll. Baris tanpa HPP (reject, atau HPP belum ada) tidak digabung dengan yang ber-HPP supaya nilainya tidak bergeser. "Estimasi" kalau salah satu baris estimasi. */
export function mergeResiItems(items: ResiItem[]): ResiItem[] {
  const out = new Map<string, ResiItem & { nilai: number }>();
  for (const it of items) {
    const withHpp = it.kind !== "REJECT" && it.hppPerItem > 0;
    // Kunci memakai id koli (bukan nomor): satu resi boleh memuat nomor koli yang sama dari MRP berbeda (owner 2026-12-08) dan itu koli yang berbeda.
    const key = [it.deliveryKoliId ?? koliOf(it), warnaWithUsia(it.warna, it.usia), it.lengan, it.size, it.kind, withHpp ? "H" : "-"].join("|");
    const cur = out.get(key);
    if (cur) {
      cur.qty += it.qty;
      cur.nilai += withHpp ? it.qty * it.hppPerItem : 0;
      cur.sementara = cur.sementara || it.sementara;
    } else {
      out.set(key, { ...it, nilai: withHpp ? it.qty * it.hppPerItem : 0 });
    }
  }
  return Array.from(out.values()).map(({ nilai, ...it }) => ({ ...it, hppPerItem: it.qty > 0 && nilai > 0 ? nilai / it.qty : it.hppPerItem }));
}

export async function buildResiWorkbook(group: WarehouseReceivableGroup, opts: ResiExportOptions = {}): Promise<Workbook> {
  const kategoriOf = opts.kategoriOf ?? (() => "");
  const ExcelJS = (await import("exceljs")).default;
  const wb: Workbook = new ExcelJS.Workbook();
  wb.creator = "Mini ERP Tigalapan";
  wb.created = new Date();
  wb.calcProperties.fullCalcOnLoad = true;

  const noResi = group.noResi ?? group.resiGroupId;
  const vendor = VENDOR_PRODUKSI[group.vendorProduksi]?.name ?? group.vendorProduksi;
  const stamp = new Date().toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "short" });

  // Baris item: koli (angka dulu), warna, lengan, size, lalu jenis (FG, Rework, Reject).
  const kindRank = (k: string) => (k === "FG" ? 0 : k === "REWORK" ? 1 : 2);
  // `opts.koli` = kunci koli (nomor koli + MRP, lihat koliPick.ts): koli bernomor sama dari MRP berbeda dipilih dan ditulis terpisah.
  const multiMrp = group.mrpIds.length > 1;
  const koliPicked = opts.koli && opts.koli.length > 0 ? new Set(opts.koli) : null;
  const scoped = koliPicked ? group.items.filter((it) => koliPicked.has(koliPickKey(it))) : group.items;
  const koliLabel = koliPicked ? Array.from(koliPicked).map((k) => koliPickLabel(k, multiMrp)).sort((a, b) => a.localeCompare(b, "id-ID", { numeric: true })).join(", ") : "";
  const items = mergeResiItems(scoped).sort(
    (a, b) =>
      (a.noKoli ?? a.deliveryKoliId).localeCompare(b.noKoli ?? b.deliveryKoliId, "id-ID", { numeric: true }) ||
      (a.mrpId ?? "").localeCompare(b.mrpId ?? "", "id-ID", { numeric: true }) ||
      a.warna.localeCompare(b.warna, "id-ID") ||
      cmpLengan(a.lengan, b.lengan) ||
      cmpSize(a.size, b.size) ||
      kindRank(a.kind) - kindRank(b.kind)
  );
  const hasHpp = (it: (typeof items)[number]) => it.kind !== "REJECT" && it.hppPerItem > 0;

  // ---------- Sheet 1: Rincian Item ----------
  const rin = wb.addWorksheet("Rincian Item", { views: [{ showGridLines: false }] });
  const RIN = "'Rincian Item'";
  rin.columns = [{ width: 20 }, { width: 26 }, { width: 32 }, { width: 12 }, { width: 10 }, { width: 14 }, { width: 14 }, { width: 18 }, { width: 20 }, { width: 22 }, { width: 16 }, { width: 24 }];
  rin.mergeCells(1, 1, 1, 12);
  rin.getCell(1, 1).value = `Penerimaan Warehouse — Resi ${noResi}${koliPicked ? ` · Koli ${koliLabel}` : ""}`;
  rin.getCell(1, 1).font = { name: FONT, size: 15, bold: true, color: { argb: INK } };
  rin.getRow(1).height = 26;
  rin.mergeCells(2, 1, 2, 12);
  rin.getCell(2, 1).value = `Diunduh ${stamp} · HPP/item dari data HPP Finance; "Estimasi" = roll bahan belum ditutup, angkanya masih bisa berubah. Item yang sama dalam satu koli digabung jadi satu baris (qty dijumlah, HPP/item = rata-rata tertimbang). Nilai HPP = Qty x HPP/item (rumus).`;
  rin.getCell(2, 1).font = { name: FONT, size: 9, italic: true, color: { argb: MUTED } };
  rin.getCell(2, 1).alignment = { wrapText: true, vertical: "top" };
  rin.getRow(2).height = 28;

  const status = group.gateReason ?? "Siap dibongkar";
  const info: [string, string][] = [
    ["No Resi", noResi],
    ["Ekspedisi", group.ekspedisi || "—"],
    ["Tanggal Kirim", group.deliveredAt ? new Date(group.deliveredAt).toLocaleDateString("id-ID", { day: "2-digit", month: "2-digit", year: "numeric" }) : "—"],
    ["No MRP", group.mrpLabel || group.mrpId],
    ["Vendor Produksi", vendor],
    ["No Koli", koliPicked ? `Koli ${koliLabel}` : group.noKoli],
    ["No Invoice Vendor", group.invoiceIds.length > 0 ? group.invoiceIds.join(", ") : "—"],
    ["Status", status],
    ["Status WMS", group.wmsReceivedAt ? `Diterima WMS · ${new Date(group.wmsReceivedAt).toLocaleDateString("id-ID")}` : "Belum dikonfirmasi WMS"],
  ];
  const INFO_FIRST = 4;
  info.forEach(([label, value], i) => {
    const r = INFO_FIRST + i;
    const l = rin.getCell(r, 1);
    l.value = label;
    l.font = { name: FONT, size: 10, bold: true, color: { argb: INK } };
    l.fill = { type: "pattern", pattern: "solid", fgColor: { argb: SOFT } };
    l.border = BORDER;
    l.alignment = { vertical: "middle" };
    rin.mergeCells(r, 2, r, 5);
    const v = rin.getCell(r, 2);
    v.value = value;
    v.font = { name: FONT, size: 10, color: { argb: label === "Status" && group.gateReason ? "FFB91C1C" : INK }, bold: label === "Status" };
    v.alignment = { vertical: "middle", wrapText: true };
    for (let c = 2; c <= 5; c++) rin.getCell(r, c).border = BORDER;
  });

  const HEAD_ROW = INFO_FIRST + info.length + 1;
  const FIRST = HEAD_ROW + 1;
  styleHeader(rin, HEAD_ROW, [
    { text: "No Koli", numeric: false },
    { text: "Warna", numeric: false },
    { text: "Item (MOKA)", numeric: false },
    { text: "Lengan", numeric: false },
    { text: "Size", numeric: false },
    { text: "Jenis", numeric: false },
    { text: "Qty (pcs)", numeric: true },
    { text: "HPP / item", numeric: true },
    { text: "Nilai HPP", numeric: true },
    { text: "Catatan", numeric: false },
    { text: "Kategori", numeric: false },
    { text: "Jenis Lengan dan Ukuran", numeric: false },
  ]);
  let totalQty = 0;
  let totalNilai = 0;
  items.forEach((it, i) => {
    const r = FIRST + i;
    const hpp = hasHpp(it) ? it.hppPerItem : null;
    const nilai = hpp != null ? it.qty * hpp : null;
    totalQty += it.qty;
    if (nilai != null) totalNilai += nilai;
    const note = it.kind === "REJECT" ? "Reject (tanpa HPP)" : hpp == null ? "HPP belum tersedia" : it.sementara ? "Estimasi" : "";
    const vals: CellValue[] = [
      "Koli " + (it.noKoli ?? it.deliveryKoliId) + (multiMrp && it.mrpId ? ` (${it.mrpId})` : ""),
      warnaWithUsia(it.warna, it.usia),
      itemMokaOf(it.warna, it.usia, it.lengan, it.size),
      lenganLabel(it.lengan),
      it.size,
      jenisLabel(it.kind),
      it.qty,
      hpp,
      nilai == null ? null : f(`G${r}*H${r}`, nilai),
      note,
      kategoriOf(it.warna, it.usia, it.lengan, it.size),
      jenisLenganUkuran(it.lengan, it.size),
    ];
    vals.forEach((v, c) => {
      rin.getCell(r, c + 1).value = toXlsx(v);
    });
    styleBody(rin, r, i, [null, null, null, null, null, null, FMT_INT, FMT_RP, FMT_RP, null, null, null]);
    // Sel masukan (angka dari data) biru, sel rumus hitam -- konsisten dengan unduhan Laporan HPP.
    for (const c of [7, 8]) rin.getCell(r, c).font = { name: FONT, size: 10, color: { argb: "FF1D4ED8" } };
    if (it.sementara && hpp != null) rin.getCell(r, 10).font = { name: FONT, size: 10, bold: true, color: { argb: "FFB45309" } };
  });
  const LAST = FIRST + items.length - 1;
  const TOTAL_ROW = LAST + 1;
  const totalCells: CellValue[] = ["Total", null, null, null, null, null, items.length > 0 ? f(`SUM(G${FIRST}:G${LAST})`, totalQty) : 0, null, items.length > 0 ? f(`SUM(I${FIRST}:I${LAST})`, totalNilai) : 0, "", "", ""];
  totalCells.forEach((v, c) => {
    rin.getCell(TOTAL_ROW, c + 1).value = toXlsx(v);
  });
  styleBody(rin, TOTAL_ROW, 0, [null, null, null, null, null, null, FMT_INT, null, FMT_RP, null, null, null], true, TOTAL_BG);
  if (items.length > 0) rin.autoFilter = { from: { row: HEAD_ROW, column: 1 }, to: { row: LAST, column: 12 } };
  rin.pageSetup = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 };

  // ---------- Sheet 2: Ringkasan Item ----------
  const sum = wb.addWorksheet("Ringkasan Item", { views: [{ showGridLines: false }] });
  sum.columns = [{ width: 26 }, { width: 32 }, { width: 12 }, { width: 10 }, { width: 16 }, { width: 14 }, { width: 14 }, { width: 16 }, { width: 20 }, { width: 22 }, { width: 16 }, { width: 24 }];
  sum.mergeCells(1, 1, 1, 12);
  sum.getCell(1, 1).value = `Ringkasan per warna · lengan · size — Resi ${noResi}`;
  sum.getCell(1, 1).font = { name: FONT, size: 15, bold: true, color: { argb: INK } };
  sum.getRow(1).height = 26;
  sum.mergeCells(2, 1, 2, 12);
  sum.getCell(2, 1).value = "Dijumlahkan dari sheet Rincian Item lewat rumus SUMIFS. HPP/item rata-rata = Total HPP / (Finish Good + Rework); reject tidak punya HPP.";
  sum.getCell(2, 1).font = { name: FONT, size: 9, italic: true, color: { argb: MUTED } };
  sum.getRow(2).height = 18;
  styleHeader(sum, 4, [
    { text: "Warna", numeric: false },
    { text: "Item (MOKA)", numeric: false },
    { text: "Lengan", numeric: false },
    { text: "Size", numeric: false },
    { text: "Finish Good", numeric: true },
    { text: "Rework", numeric: true },
    { text: "Reject", numeric: true },
    { text: "Total Qty", numeric: true },
    { text: "Total HPP", numeric: true },
    { text: "HPP / item rata-rata", numeric: true },
    { text: "Kategori", numeric: false },
    { text: "Jenis Lengan dan Ukuran", numeric: false },
  ]);
  const groups = new Map<string, { warna: string; usia?: string; lengan: string; size: string; fg: number; rw: number; rj: number; nilai: number }>();
  for (const it of items) {
    const warna = warnaWithUsia(it.warna, it.usia);
    const k = warna + "|" + it.lengan + "|" + it.size;
    const g = groups.get(k) ?? { warna, usia: it.usia, lengan: it.lengan, size: it.size, fg: 0, rw: 0, rj: 0, nilai: 0 };
    if (it.kind === "FG") g.fg += it.qty;
    else if (it.kind === "REWORK") g.rw += it.qty;
    else g.rj += it.qty;
    if (hasHpp(it)) g.nilai += it.qty * it.hppPerItem;
    groups.set(k, g);
  }
  const lines = Array.from(groups.values()).sort((a, b) => a.warna.localeCompare(b.warna, "id-ID") || cmpLengan(a.lengan, b.lengan) || cmpSize(a.size, b.size));
  const rng = (col: string) => `${RIN}!$${col}$${FIRST}:$${col}$${Math.max(LAST, FIRST)}`;
  const S_FIRST = 5;
  lines.forEach((g, i) => {
    const r = S_FIRST + i;
    const crit = `${rng("B")},$A${r},${rng("D")},$C${r},${rng("E")},$D${r}`;
    const total = g.fg + g.rw + g.rj;
    const hppPcs = g.fg + g.rw > 0 ? g.nilai / (g.fg + g.rw) : 0;
    const vals: CellValue[] = [
      g.warna,
      itemMokaOf(g.warna, g.usia, g.lengan, g.size),
      lenganLabel(g.lengan),
      g.size,
      f(`SUMIFS(${rng("G")},${crit},${rng("F")},"Finish Good")`, g.fg),
      f(`SUMIFS(${rng("G")},${crit},${rng("F")},"Rework")`, g.rw),
      f(`SUMIFS(${rng("G")},${crit},${rng("F")},"Reject")`, g.rj),
      f(`SUM(E${r}:G${r})`, total),
      f(`SUMIFS(${rng("I")},${crit})`, g.nilai),
      f(`IFERROR(I${r}/(E${r}+F${r}),0)`, hppPcs),
      kategoriOf(g.warna, g.usia, g.lengan, g.size),
      jenisLenganUkuran(g.lengan, g.size),
    ];
    vals.forEach((v, c) => {
      sum.getCell(r, c + 1).value = toXlsx(v);
    });
    styleBody(sum, r, i, [null, null, null, null, FMT_INT, FMT_INT, FMT_INT, FMT_INT, FMT_RP_DASH, FMT_RP_DASH, null, null]);
  });
  if (lines.length > 0) {
    const S_LAST = S_FIRST + lines.length - 1;
    const T = S_LAST + 1;
    const sumOf = (pick: (g: (typeof lines)[number]) => number) => lines.reduce((s, g) => s + pick(g), 0);
    const tFg = sumOf((g) => g.fg);
    const tRw = sumOf((g) => g.rw);
    const tNilai = sumOf((g) => g.nilai);
    const cells: CellValue[] = [
      "Total",
      null,
      null,
      null,
      f(`SUM(E${S_FIRST}:E${S_LAST})`, tFg),
      f(`SUM(F${S_FIRST}:F${S_LAST})`, tRw),
      f(`SUM(G${S_FIRST}:G${S_LAST})`, sumOf((g) => g.rj)),
      f(`SUM(H${S_FIRST}:H${S_LAST})`, sumOf((g) => g.fg + g.rw + g.rj)),
      f(`SUM(I${S_FIRST}:I${S_LAST})`, tNilai),
      f(`IFERROR(I${T}/(E${T}+F${T}),0)`, tFg + tRw > 0 ? tNilai / (tFg + tRw) : 0),
      null,
      null,
    ];
    cells.forEach((v, c) => {
      sum.getCell(T, c + 1).value = toXlsx(v);
    });
    styleBody(sum, T, 0, [null, null, null, null, FMT_INT, FMT_INT, FMT_INT, FMT_INT, FMT_RP, FMT_RP, null, null], true, TOTAL_BG);
    sum.autoFilter = { from: { row: 4, column: 1 }, to: { row: S_LAST, column: 12 } };
  }
  sum.pageSetup = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
  return wb;
}

export async function exportResiExcel(group: WarehouseReceivableGroup, fileName: string, opts: ResiExportOptions = {}): Promise<void> {
  const wb = await buildResiWorkbook(group, opts);
  const buf = await wb.xlsx.writeBuffer();
  const blob = new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
