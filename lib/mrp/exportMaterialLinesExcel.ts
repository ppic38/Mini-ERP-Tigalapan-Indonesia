import type { Workbook } from "exceljs";
import { TRACK_STATUSES } from "./itemTracking";
import type { MaterialLine } from "./materialTracking";

// Export Monitoring Material (owner 2026-12-22): kolom sama dengan tabel di layar, satu baris = satu roll (baris Wait PV = jumlah roll rencana).

export type MaterialExportRow = MaterialLine & { vendorName: string; segmen: string };

export async function exportMaterialLinesExcel(rows: MaterialExportRow[], fileName: string, filterLabel?: string): Promise<void> {
  const ExcelJS = (await import("exceljs")).default;
  const wb: Workbook = new ExcelJS.Workbook();
  wb.creator = "Mini ERP Tigalapan";
  wb.created = new Date();
  wb.calcProperties.fullCalcOnLoad = true;

  const head = ["Item", "No MRP", "Vendor", "Kategori", "Segmen", "Warna", "Lengan", "Aduan", "Code Roll", "Keterangan", "Berat (kg)", "Jumlah Roll", ...TRACK_STATUSES, "Status"];
  const widths = [28, 10, 20, 16, 10, 22, 9, 9, 18, 12, 11, 11, ...TRACK_STATUSES.map(() => 10), 12];
  const FIRST_STAGE = 13; // kolom (basis 1) status pertama
  const HEAD = 3;

  const ws = wb.addWorksheet("Monitoring Material", { views: [{ state: "frozen", ySplit: HEAD, showGridLines: false }] });
  ws.columns = widths.map((width) => ({ width }));
  ws.getCell(1, 1).value = "Monitoring Material per roll";
  ws.getCell(1, 1).font = { name: "Calibri", size: 15, bold: true };
  ws.getCell(2, 1).value =
    `Diunduh ${new Date().toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "short" })} · ${rows.length} baris` + (filterLabel ? ` · ${filterLabel}` : "");
  ws.getCell(2, 1).font = { name: "Calibri", size: 9, italic: true, color: { argb: "FF6B7280" } };

  head.forEach((text, i) => {
    const cell = ws.getCell(HEAD, i + 1);
    cell.value = text;
    cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF2563EB" } };
  });

  rows.forEach((r, i) => {
    const values = [
      r.itemName, r.mrpId, r.vendorName, r.kategori, r.segmen, r.warna, r.lengan === "PENDEK" ? "Pendek" : "Panjang", r.kode, r.codeRoll, r.note,
      r.kg, r.rolls, ...TRACK_STATUSES.map((s) => (r.stage === s ? r.rolls : null)), r.stage,
    ];
    values.forEach((v, col) => {
      const cell = ws.getCell(HEAD + 1 + i, col + 1);
      cell.value = v ?? null;
      cell.font = { name: "Calibri", size: 10 };
      if (col === 10) cell.numFmt = "#,##0.00";
    });
  });

  const last = HEAD + Math.max(1, rows.length);
  const total = last + 1;
  ws.getCell(total, 1).value = "Total";
  ws.getCell(total, 1).font = { name: "Calibri", size: 10, bold: true };
  const colLetter = (n: number) => ws.getColumn(n).letter;
  for (const col of [11, 12, ...TRACK_STATUSES.map((_, i) => FIRST_STAGE + i)]) {
    const cell = ws.getCell(total, col);
    cell.value = { formula: `SUBTOTAL(109,${colLetter(col)}${HEAD + 1}:${colLetter(col)}${last})` };
    cell.font = { name: "Calibri", size: 10, bold: true };
    if (col === 11) cell.numFmt = "#,##0.00";
  }
  ws.autoFilter = { from: { row: HEAD, column: 1 }, to: { row: last, column: head.length } };

  const buf = await wb.xlsx.writeBuffer();
  const url = URL.createObjectURL(new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}
