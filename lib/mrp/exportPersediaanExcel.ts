import type { Workbook } from "exceljs";
import type { PersediaanResult } from "./persediaanDeliveryFg";

// Export persediaan barang jadi terkirim (Delivery FG) dengan HPP riil (owner 2026-12-02). Sheet "Persediaan" mengikuti susunan sheet persediaan owner
// (Item Name, Category, Stok, Cost Amount, Total Persediaan, PO) tanpa baris judul di atasnya supaya bisa langsung ditempel; kolom tambahan di kanan
// (ongkir per pcs, status ongkir, status HPP, nama dari Master SKU). Sheet "Ringkasan" memuat total, rincian per PO, dan catatan sumber angka.

const INK = "FF1A1A1F";
const HEAD_BG = "FFFFC000";
const EXTRA_BG = "FFE5E7EB";
const ZEBRA = "FFF8FAFF";
const MUTED = "FF6B7280";
const LINE = "FFD3D8DF";
const WARN_BG = "FFFEF3C7";
const FONT = "Calibri";
const thin = { style: "thin" as const, color: { argb: LINE } };
const BORDER = { top: thin, left: thin, bottom: thin, right: thin };
const FMT_INT = "#,##0";
const FMT_RP = "#,##0.00";

export async function exportPersediaanExcel(res: PersediaanResult, fileName: string, opts: { trackingQty?: number } = {}): Promise<void> {
  const ExcelJS = (await import("exceljs")).default;
  const wb: Workbook = new ExcelJS.Workbook();
  wb.creator = "Mini ERP Tigalapan";
  wb.created = new Date();
  wb.calcProperties.fullCalcOnLoad = true;

  // ---- Sheet 1: Persediaan
  const ws = wb.addWorksheet("Persediaan", { views: [{ showGridLines: true, state: "frozen", ySplit: 1 }] });
  const head: { text: string; width: number; kind: "text" | "int" | "rp"; extra?: boolean }[] = [
    { text: "Item Name", width: 34, kind: "text" },
    { text: "Category", width: 14, kind: "text" },
    { text: "Stok", width: 10, kind: "int" },
    { text: "COST AMOUNT", width: 16, kind: "rp" },
    { text: "TOTAL PERSEDIAAN", width: 20, kind: "rp" },
    { text: "PO", width: 14, kind: "text" },
    { text: "Ongkir/pcs", width: 13, kind: "rp", extra: true },
    { text: "Status Ongkir", width: 16, kind: "text", extra: true },
    { text: "Status HPP", width: 22, kind: "text", extra: true },
    { text: "Nama dari Master SKU", width: 20, kind: "text", extra: true },
  ];
  ws.columns = head.map((h) => ({ width: h.width }));
  head.forEach((h, i) => {
    const cell = ws.getCell(1, i + 1);
    cell.value = h.text;
    cell.font = { name: FONT, size: 10, bold: true, color: { argb: INK } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: h.extra ? EXTRA_BG : HEAD_BG } };
    cell.alignment = { vertical: "middle", horizontal: h.kind === "text" ? "left" : "right", wrapText: true };
    cell.border = BORDER;
  });
  ws.getRow(1).height = 24;

  res.rows.forEach((r, i) => {
    const rowNo = i + 2;
    const cost = r.costPerPcs;
    // Total = stok x cost (rumus yang sama dengan sheet owner) bila semua qty punya HPP; kalau sebagian belum punya HPP, total hanya dari qty yang punya HPP (angka tetap).
    const totalCell = cost != null && r.qtyTanpaHpp === 0 ? { formula: `C${rowNo}*D${rowNo}`, result: r.total } : cost != null ? r.total : null;
    const vals: (string | number | { formula: string; result: number } | null)[] = [
      r.itemName,
      r.category,
      r.stok,
      cost,
      totalCell,
      r.po,
      r.ongkirPerPcs > 0 ? r.ongkirPerPcs : null,
      r.ongkirStatus,
      r.hppStatus,
      r.namaDariSku ? "Ya" : "Tidak",
    ];
    vals.forEach((v, c) => {
      const cell = ws.getCell(rowNo, c + 1);
      cell.value = v;
      cell.font = { name: FONT, size: 10, color: { argb: INK } };
      cell.border = BORDER;
      const kind = head[c].kind;
      if (kind === "int") cell.numFmt = FMT_INT;
      if (kind === "rp") cell.numFmt = FMT_RP;
      cell.alignment = { vertical: "middle", horizontal: kind === "text" ? "left" : "right" };
      if (i % 2 === 1) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: ZEBRA } };
    });
    // Tandai baris yang angkanya belum final: estimasi, sebagian / belum ada HPP, ongkir masih tarif master, nama item belum ada di Master SKU.
    if (r.hppStatus !== "Final") ws.getCell(rowNo, 9).fill = { type: "pattern", pattern: "solid", fgColor: { argb: WARN_BG } };
    if (r.ongkirStatus === "Master" || r.ongkirStatus === "Campuran") ws.getCell(rowNo, 8).fill = { type: "pattern", pattern: "solid", fgColor: { argb: WARN_BG } };
    if (!r.namaDariSku) ws.getCell(rowNo, 10).fill = { type: "pattern", pattern: "solid", fgColor: { argb: WARN_BG } };
  });
  if (res.rows.length > 0) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: res.rows.length + 1, column: head.length } };

  // ---- Sheet 2: Ringkasan
  const sm = wb.addWorksheet("Ringkasan", { views: [{ showGridLines: false }] });
  sm.columns = [{ width: 46 }, { width: 20 }, { width: 22 }];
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
  sm.getCell(row, 1).value = `Diunduh ${new Date().toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "short" })}`;
  sm.getCell(row, 1).font = { name: FONT, size: 9, italic: true, color: { argb: MUTED } };
  row += 2;

  put("Total stok (pcs)", res.totalStok, FMT_INT, true);
  put("Total persediaan (Rp)", res.totalNilai, FMT_RP, true);
  put("Jumlah baris item", res.rows.length, FMT_INT);
  put("Jumlah resi yang belum diterima Warehouse", res.jumlahResi, FMT_INT);
  if (opts.trackingQty != null) {
    put("Delivery FG di Tracking Item (pcs, tanpa filter)", opts.trackingQty, FMT_INT);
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

  // Rincian per PO (vendor + MRP)
  const byPo = new Map<string, { stok: number; nilai: number }>();
  for (const r of res.rows) {
    const cur = byPo.get(r.po) ?? { stok: 0, nilai: 0 };
    cur.stok += r.stok;
    cur.nilai += r.total;
    byPo.set(r.po, cur);
  }
  ["PO (vendor + MRP)", "Stok (pcs)", "Total persediaan (Rp)"].forEach((t, i) => {
    const c = sm.getCell(row, i + 1);
    c.value = t;
    c.font = { name: FONT, size: 10, bold: true, color: { argb: INK } };
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: HEAD_BG } };
    c.border = BORDER;
    c.alignment = { horizontal: i === 0 ? "left" : "right" };
  });
  row++;
  for (const [po, v] of byPo) {
    const vals = [po, v.stok, v.nilai];
    vals.forEach((x, i) => {
      const c = sm.getCell(row, i + 1);
      c.value = x;
      c.font = { name: FONT, size: 10, color: { argb: INK } };
      c.border = BORDER;
      c.alignment = { horizontal: i === 0 ? "left" : "right" };
      if (i === 1) c.numFmt = FMT_INT;
      if (i === 2) c.numFmt = FMT_RP;
    });
    row++;
  }
  row++;
  const notes = [
    "Stok: qty item (finish good dan rework; reject tidak dihitung) pada resi yang semua kolinya sudah dikirim vendor dan belum diterima Warehouse. Sama dengan status Delivery FG di Tracking Item.",
    "COST AMOUNT: HPP riil per pcs, rata-rata tertimbang qty. Bahan memakai harga invoice material asli (dengan diskon dan rib), maklon memakai nominal invoice vendor yang sudah diajukan (estimasi dari Master Data Harga Maklon bila belum ada invoice), ongkir memakai biaya koli.",
    "Ongkir: biaya aktual Invoice Ekspedisi bila resi sudah divalidasi Procurement; bila belum, tarif per kg Master Data Ekspedisi. Baris berstatus ongkir Master atau Campuran dapat berubah setelah resinya divalidasi; unduh ulang untuk angka terbaru.",
    "Sumber hitungan sama dengan HPP di Warehouse > Penerimaan (data yang dikirim ke WMS), bukan estimasi HPP perencanaan di Tracking Item.",
    "Sel kuning: angka belum final (HPP estimasi, ongkir tarif master, atau nama item belum ada di Master SKU sehingga dibentuk dari warna + PDK/PJG + size).",
  ];
  for (const n of notes) {
    sm.mergeCells(row, 1, row, 3);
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
