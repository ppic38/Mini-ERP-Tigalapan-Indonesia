import type { Workbook, Worksheet } from "exceljs";
import { costRound, totalRound, type PersediaanResult, type PersediaanRow } from "./persediaanDeliveryFg";
import { VENDOR_PRODUKSI } from "./seed";

// Export persediaan barang jadi terkirim (Delivery FG) dengan HPP riil (owner 2026-12-02). Format MENGIKUTI sheet "OD VENDOR ..." di DASHBOARD PERSEDIAAN FAT:
// satu sheet per vendor; baris 1 = total (C1 total stok, E1 total persediaan, SUBTOTAL sehingga ikut berubah saat difilter), baris 2 = judul
// (Item Name, Category, Stok, COST AMOUNT, TOTAL PERSEDIAAN, PO), data mulai baris 3 diurut MRP dari W paling lama ke terbaru lalu nama item.
// PO = kode vendor + MRP ("BY W41", "GI-01 W40"). TOTAL PERSEDIAAN = IF(A<>"",C*D,"") seperti template. Kolom tambahan (ongkir/pcs, status ongkir, status HPP,
// nama dari Master SKU) di kanan setelah satu kolom kosong, supaya enam kolom template bisa langsung disalin. Sheet "Ringkasan" memuat total per vendor dan catatan.

const INK = "FF1A1A1F";
const HEAD_BG = "FFFFC000";
const TOTAL_BG = "FFD9EAD3";
const EXTRA_BG = "FFE5E7EB";
const ZEBRA = "FFF8FAFF";
const MUTED = "FF6B7280";
const LINE = "FFD3D8DF";
const WARN_BG = "FFFEF3C7";
const FONT = "Calibri";
const thin = { style: "thin" as const, color: { argb: LINE } };
const BORDER = { top: thin, left: thin, bottom: thin, right: thin };
const FMT_INT = "#,##0";
const FMT_RP = "#,##0";

// Cost amount dibulatkan ke rupiah (owner 2026-12-02: tanpa dua digit di belakang); TOTAL PERSEDIAAN = stok x cost yang sudah dibulatkan (costRound / totalRound).
const costR = costRound;
const totalR = totalRound;

const vendorName = (id: string) => VENDOR_PRODUKSI[id]?.name ?? id;

function sheetNameFor(vendor: string, used: Set<string>): string {
  const base = `OD ${vendorName(vendor)}`.toUpperCase().replace(/[\\/?*[\]:]/g, " ").trim().slice(0, 31) || "OD VENDOR";
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base.slice(0, 31 - String(n).length - 1)} ${n}`;
  used.add(name.toLowerCase());
  return name;
}

const HEAD: { text: string; width: number; kind: "text" | "int" | "rp"; extra?: boolean }[] = [
  { text: "Item Name", width: 34, kind: "text" },
  { text: "Category", width: 14, kind: "text" },
  { text: "Stok", width: 10, kind: "int" },
  { text: "COST AMOUNT", width: 16, kind: "rp" },
  { text: "TOTAL PERSEDIAAN", width: 20, kind: "rp" },
  { text: "PO", width: 22, kind: "text" },
  { text: "", width: 3, kind: "text", extra: true },
  { text: "Ongkir/pcs", width: 13, kind: "rp", extra: true },
  { text: "Status Ongkir", width: 16, kind: "text", extra: true },
  { text: "Status HPP", width: 22, kind: "text", extra: true },
  { text: "Nama dari Master SKU", width: 20, kind: "text", extra: true },
];

function writeVendorSheet(wb: Workbook, name: string, vendor: string, rows: PersediaanRow[]): Worksheet {
  const ws = wb.addWorksheet(name, { views: [{ showGridLines: true, state: "frozen", ySplit: 2 }] });
  ws.columns = HEAD.map((h) => ({ width: h.width }));
  const first = 3;
  const last = first + rows.length - 1;
  const stok = rows.reduce((s, r) => s + r.stok, 0);
  const nilai = rows.reduce((s, r) => s + totalR(r), 0);

  // Baris 1: total (SUBTOTAL, seperti template).
  ws.getCell(1, 1).value = `Delivery FG · ${vendorName(vendor)}`;
  ws.getCell(1, 1).font = { name: FONT, size: 10, bold: true, color: { argb: INK } };
  const t1 = ws.getCell(1, 3);
  t1.value = { formula: `SUBTOTAL(9,C${first}:C${last})`, result: stok };
  t1.numFmt = FMT_INT;
  const t5 = ws.getCell(1, 5);
  t5.value = { formula: `SUBTOTAL(9,E${first}:E${last})`, result: nilai };
  t5.numFmt = FMT_RP;
  for (let c = 1; c <= 6; c++) {
    const cell = ws.getCell(1, c);
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: TOTAL_BG } };
    cell.font = { name: FONT, size: 10, bold: true, color: { argb: INK } };
    cell.border = BORDER;
    if (c === 3 || c === 5) cell.alignment = { horizontal: "right" };
  }

  // Baris 2: judul kolom.
  HEAD.forEach((h, i) => {
    if (!h.text) return;
    const cell = ws.getCell(2, i + 1);
    cell.value = h.text;
    cell.font = { name: FONT, size: 10, bold: true, color: { argb: INK } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: h.extra ? EXTRA_BG : HEAD_BG } };
    cell.alignment = { vertical: "middle", horizontal: h.kind === "text" ? "left" : "right", wrapText: true };
    cell.border = BORDER;
  });
  ws.getRow(2).height = 22;

  rows.forEach((r, i) => {
    const rowNo = first + i;
    const cost = costR(r);
    // Total = rumus template bila semua qty punya HPP; kalau sebagian belum punya HPP, angka tetap dari qty yang punya HPP.
    const totalCell = cost != null && r.qtyTanpaHpp === 0 ? { formula: `IF(A${rowNo}<>"",C${rowNo}*D${rowNo},"")`, result: totalR(r) } : cost != null ? totalR(r) : null;
    const vals: (string | number | { formula: string; result: number } | null)[] = [
      r.itemName,
      r.category,
      r.stok,
      cost,
      totalCell,
      r.po,
      null,
      r.ongkirPerPcs > 0 ? Math.round(r.ongkirPerPcs) : null,
      r.ongkirStatus,
      r.hppStatus,
      r.namaDariSku ? "Ya" : "Tidak",
    ];
    vals.forEach((v, c) => {
      if (HEAD[c].text === "") return;
      const cell = ws.getCell(rowNo, c + 1);
      cell.value = v;
      cell.font = { name: FONT, size: 10, color: { argb: INK } };
      cell.border = BORDER;
      const kind = HEAD[c].kind;
      if (kind === "int") cell.numFmt = FMT_INT;
      if (kind === "rp") cell.numFmt = FMT_RP;
      cell.alignment = { vertical: "middle", horizontal: kind === "text" ? "left" : "right" };
      if (i % 2 === 1) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: ZEBRA } };
    });
    // Tandai baris yang angkanya belum final: HPP estimasi / sebagian / belum ada, ongkir masih tarif master, nama item belum ada di Master SKU.
    if (r.hppStatus !== "Final") ws.getCell(rowNo, 10).fill = { type: "pattern", pattern: "solid", fgColor: { argb: WARN_BG } };
    if (r.ongkirStatus === "Master" || r.ongkirStatus === "Campuran") ws.getCell(rowNo, 9).fill = { type: "pattern", pattern: "solid", fgColor: { argb: WARN_BG } };
    if (!r.namaDariSku) ws.getCell(rowNo, 11).fill = { type: "pattern", pattern: "solid", fgColor: { argb: WARN_BG } };
  });
  ws.autoFilter = { from: { row: 2, column: 1 }, to: { row: Math.max(last, 2), column: 6 } };
  return ws;
}

export async function exportPersediaanExcel(res: PersediaanResult, fileName: string, opts: { trackingQty?: number; filterLabel?: string } = {}): Promise<void> {
  const ExcelJS = (await import("exceljs")).default;
  const wb: Workbook = new ExcelJS.Workbook();
  wb.creator = "Mini ERP Tigalapan";
  wb.created = new Date();
  wb.calcProperties.fullCalcOnLoad = true;

  // ---- Sheet Ringkasan (dibuat lebih dulu supaya jadi sheet pertama; isinya diisi setelah sheet vendor tahu namanya)
  const sm = wb.addWorksheet("Ringkasan", { views: [{ showGridLines: false }] });

  const byVendor = new Map<string, PersediaanRow[]>();
  for (const r of res.rows) {
    const list = byVendor.get(r.vendor);
    if (list) list.push(r);
    else byVendor.set(r.vendor, [r]);
  }
  const vendors = Array.from(byVendor.keys()).sort((a, b) => vendorName(a).localeCompare(vendorName(b), undefined, { numeric: true }));
  const used = new Set<string>(["ringkasan"]);
  const sheetOf = new Map<string, string>();
  for (const v of vendors) {
    const name = sheetNameFor(v, used);
    sheetOf.set(v, name);
    writeVendorSheet(wb, name, v, byVendor.get(v) ?? []);
  }

  sm.columns = [{ width: 50 }, { width: 18 }, { width: 24 }, { width: 22 }];
  let row = 1;
  const put = (label: string, value: string | number | null, fmt?: string, bold = false) => {
    const a = sm.getCell(row, 1);
    const b = sm.getCell(row, 2);
    a.value = label;
    a.font = { name: FONT, size: 10, bold, color: { argb: INK } };
    b.value = value;
    b.font = { name: FONT, size: 10, bold, color: { argb: INK } };
    b.alignment = { horizontal: "right" };
    if (fmt) b.numFmt = fmt;
    row++;
  };
  sm.getCell(row, 1).value = "Persediaan barang jadi terkirim (Delivery FG)";
  sm.getCell(row, 1).font = { name: FONT, size: 15, bold: true, color: { argb: INK } };
  row++;
  sm.getCell(row, 1).value = `Diunduh ${new Date().toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "short" })}${opts.filterLabel ? ` · ${opts.filterLabel}` : ""}`;
  sm.getCell(row, 1).font = { name: FONT, size: 9, italic: true, color: { argb: MUTED } };
  row += 2;

  put("Total stok (pcs)", res.totalStok, FMT_INT, true);
  put("Total persediaan (Rp)", res.totalNilai, FMT_RP, true);
  put("Jumlah baris item", res.rows.length, FMT_INT);
  put("Jumlah vendor", vendors.length, FMT_INT);
  if (opts.trackingQty != null) {
    put("Delivery FG di Tracking Item (pcs, pilihan MRP dan vendor yang sama)", opts.trackingQty, FMT_INT);
    put("Selisih terhadap total stok di atas (pcs)", opts.trackingQty - res.totalStok, FMT_INT, true);
  }
  row++;
  put("Status ongkir (qty pcs)", null, undefined, true);
  put("  Aktual: resi sudah divalidasi Procurement (Invoice Ekspedisi)", res.qtyOngkir.Aktual, FMT_INT);
  put("  Master: belum divalidasi, memakai tarif per kg Master Data Ekspedisi", res.qtyOngkir.Master, FMT_INT);
  put("  Tanpa ongkir (pengiriman internal)", res.qtyOngkir["Tanpa ongkir"], FMT_INT);
  row++;
  put("Status HPP (qty pcs)", null, undefined, true);
  put("  Estimasi (belum ada invoice vendor atau roll masih terbuka)", res.qtyEstimasi, FMT_INT);
  put("  Belum ada HPP (tidak ikut total persediaan)", res.qtyTanpaHpp, FMT_INT);
  row++;

  // Rincian per vendor dan per PO.
  const th = (c: number, t: string) => {
    const cell = sm.getCell(row, c);
    cell.value = t;
    cell.font = { name: FONT, size: 10, bold: true, color: { argb: INK } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: HEAD_BG } };
    cell.border = BORDER;
    cell.alignment = { horizontal: c <= 1 ? "left" : "right" };
  };
  th(1, "Vendor / PO");
  th(2, "Stok (pcs)");
  th(3, "Total persediaan (Rp)");
  th(4, "Sheet");
  row++;
  const cellLine = (label: string, stok: number, nilai: number, sheet: string, bold: boolean) => {
    [label, stok, nilai, sheet].forEach((x, i) => {
      const c = sm.getCell(row, i + 1);
      c.value = x;
      c.font = { name: FONT, size: 10, bold, color: { argb: INK } };
      c.border = BORDER;
      c.alignment = { horizontal: i === 0 || i === 3 ? "left" : "right" };
      if (i === 1) c.numFmt = FMT_INT;
      if (i === 2) c.numFmt = FMT_RP;
    });
    row++;
  };
  for (const v of vendors) {
    const list = byVendor.get(v) ?? [];
    cellLine(`${vendorName(v)}`, list.reduce((s, r) => s + r.stok, 0), list.reduce((s, r) => s + totalR(r), 0), sheetOf.get(v) ?? "", true);
    const byPo = new Map<string, { stok: number; nilai: number }>();
    for (const r of list) {
      const cur = byPo.get(r.po) ?? { stok: 0, nilai: 0 };
      cur.stok += r.stok;
      cur.nilai += totalR(r);
      byPo.set(r.po, cur);
    }
    for (const [po, x] of byPo) cellLine(`    ${po}`, x.stok, x.nilai, "", false);
  }
  row++;
  const notes = [
    "Format tiap sheet OD mengikuti template DASHBOARD PERSEDIAAN FAT: baris 1 total (SUBTOTAL), baris 2 judul, data dari baris 3 diurut dari MRP paling lama ke terbaru. Kolom kanan setelah PO adalah tambahan (tidak ada di template).",
    "Stok: qty item (finish good dan rework; reject tidak dihitung) pada koli yang sudah dikirim vendor dan belum Good Receive di Warehouse. Sama dengan status Delivery FG di Tracking Item; koli yang sudah Good Receive tidak ikut walau belum dibongkar.",
    "COST AMOUNT: HPP riil per pcs, rata-rata tertimbang qty, dibulatkan ke rupiah; TOTAL PERSEDIAAN = stok x cost yang sudah dibulatkan. Bahan memakai harga invoice material asli (dengan diskon dan rib), maklon memakai nominal invoice vendor yang sudah diajukan (estimasi dari Master Data Harga Maklon bila belum ada invoice), ongkir memakai biaya koli.",
    "Ongkir: biaya aktual Invoice Ekspedisi bila resi sudah divalidasi Procurement; bila belum, tarif per kg Master Data Ekspedisi. Baris berstatus ongkir Master atau Campuran dapat berubah setelah resinya divalidasi; unduh ulang untuk angka terbaru.",
    "Sumber hitungan sama dengan HPP di Warehouse > Penerimaan (data yang dikirim ke WMS), bukan estimasi HPP perencanaan di Tracking Item.",
    "Sel kuning: angka belum final (HPP estimasi, ongkir tarif master, atau nama item belum ada di Master SKU sehingga dibentuk dari warna + PDK/PJG + size).",
  ];
  for (const n of notes) {
    sm.mergeCells(row, 1, row, 4);
    const c = sm.getCell(row, 1);
    c.value = n;
    c.font = { name: FONT, size: 9, italic: true, color: { argb: MUTED } };
    c.alignment = { wrapText: true, vertical: "top" };
    sm.getRow(row).height = 38;
    row++;
  }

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
