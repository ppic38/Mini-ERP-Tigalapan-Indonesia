import type { Workbook } from "exceljs";
import { localDateString } from "./derive";

const NAVY = "FF1F3A5F";
const RP = '"Rp" #,##0';
const DATE_FMT = "dd/mm/yyyy";
const GREEN = "FFDCFCE7";
const RED = "FFFEE2E2";

/** Satu baris Riwayat Paying Voucher (satu invoice supplier). Tanggal berbentuk ISO ("2026-11-24" atau lengkap dengan jam). */
export type PvRiwayatExportRow = {
  mrpId: string;
  supplier: string;
  vendorTujuan: string;
  noInvoice: string;
  noPo: string;
  entitas: string;
  kodeTransaksi: string;
  nilai: number;
  dp: number;
  /** Sisa yang masih harus dibayar; 0 untuk PV yang sudah dibayar. */
  sisa: number;
  /** Status PV di layar (Not Paid, Paid, Delivery Material, Good Receipt). */
  statusPv: string;
  sudahDibayar: boolean;
  /** Material sudah diantar sebelum lunas. */
  diantarSebelumLunas: boolean;
  tglPv?: string;
  tglBayar?: string;
  dibayarOleh?: string;
  buktiBayar: boolean;
  tglBukti?: string;
  lampiranPv: boolean;
  tglDelivery?: string;
  invoiceId: string;
};

const asDate = (iso?: string): Date | string => {
  if (!iso) return "";
  const d = new Date(iso.slice(0, 10) + "T00:00:00");
  return Number.isNaN(d.getTime()) ? "" : d;
};

function styleHeader(row: import("exceljs").Row) {
  row.eachCell((c) => {
    c.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 10 };
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: NAVY } };
    c.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
  });
  row.height = 32;
}

const fill = (argb: string) => ({ type: "pattern" as const, pattern: "solid" as const, fgColor: { argb } });

/** Umur PV yang belum dibayar (hari sejak PV dibuat). Kosong untuk PV yang sudah dibayar atau tanpa tanggal PV. */
export function umurBelumDibayar(r: Pick<PvRiwayatExportRow, "sudahDibayar" | "tglPv">, hariIni: string): number | "" {
  if (r.sudahDibayar || !r.tglPv) return "";
  const a = new Date(r.tglPv.slice(0, 10) + "T00:00:00").getTime();
  const b = new Date(hariIni + "T00:00:00").getTime();
  if (Number.isNaN(a) || Number.isNaN(b)) return "";
  return Math.max(0, Math.round((b - a) / 86400000));
}

/** Ringkasan per No. MRP + Supplier (nilai PV, yang sudah dibayar, sisa belum dibayar). Diurutkan MRP terbaru di atas. */
export function ringkasanPerMrpSupplier(rows: PvRiwayatExportRow[]) {
  const by = new Map<string, { mrpId: string; supplier: string; jumlah: number; belum: number; nilai: number; sisa: number }>();
  for (const r of rows) {
    const key = r.mrpId + "\u0000" + r.supplier;
    const cur = by.get(key) ?? { mrpId: r.mrpId, supplier: r.supplier, jumlah: 0, belum: 0, nilai: 0, sisa: 0 };
    cur.jumlah += 1;
    if (!r.sudahDibayar) cur.belum += 1;
    cur.nilai += r.nilai;
    cur.sisa += r.sudahDibayar ? 0 : r.sisa;
    by.set(key, cur);
  }
  return Array.from(by.values()).sort((a, b) => b.mrpId.localeCompare(a.mrpId, "id-ID", { numeric: true }) || a.supplier.localeCompare(b.supplier, "id-ID"));
}

/** Download Riwayat Paying Voucher Material ke Excel (owner 2026-12-08) untuk memantau PV mana yang sudah dibayar dan yang belum.
 *  Sheet "Riwayat PV" (satu baris per PV) dan "Ringkasan" (per No. MRP dan Supplier). `scopeLabel` dicetak di judul. */
export async function exportPvRiwayatExcel(rows: PvRiwayatExportRow[], scopeLabel: string): Promise<void> {
  const ExcelJS = (await import("exceljs")).default;
  const wb: Workbook = new ExcelJS.Workbook();
  wb.creator = "Tigalapan Indonesia";
  wb.created = new Date();
  const today = localDateString(new Date());
  const belum = rows.filter((r) => !r.sudahDibayar);
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

  // ---- Sheet 1: Riwayat PV ----
  const ws = wb.addWorksheet("Riwayat PV", { views: [{ state: "frozen", ySplit: 4, xSplit: 4 }] });
  ws.getCell("A1").value = "Riwayat Paying Voucher Material";
  ws.getCell("A1").font = { bold: true, size: 13 };
  ws.getCell("A2").value = `Dibuat ${today} · ${scopeLabel} · ${rows.length} PV, ${belum.length} belum dibayar (sisa Rp ${sum(belum.map((r) => r.sisa)).toLocaleString("id-ID")})`;
  ws.getCell("A2").font = { italic: true, size: 9, color: { argb: "FF6B7280" } };
  ws.addRow([]);
  const head = ws.addRow([
    "No. MRP", "Supplier", "Vendor Tujuan", "No. Invoice Supplier", "No. PO", "Entitas", "Kode Transaksi",
    "Nilai PV (Rp)", "DP (Rp)", "Sisa Belum Dibayar (Rp)", "Status PV", "Pembayaran", "Diantar Sebelum Lunas",
    "Tgl PV", "Tgl Bayar", "Dibayar Oleh", "Umur Belum Dibayar (hari)", "Bukti Bayar", "Tgl Upload Bukti", "Lampiran PV", "Tgl Delivery Material", "ID invoice internal",
  ]);
  styleHeader(head);
  for (const r of rows) {
    const row = ws.addRow([
      r.mrpId, r.supplier, r.vendorTujuan, r.noInvoice, r.noPo, r.entitas, r.kodeTransaksi,
      r.nilai, r.dp, r.sisa, r.statusPv, r.sudahDibayar ? "Sudah dibayar" : "Belum dibayar", r.diantarSebelumLunas ? "Ya" : "",
      asDate(r.tglPv), asDate(r.tglBayar), r.dibayarOleh ?? "", umurBelumDibayar(r, today), r.buktiBayar ? "Ada" : "Belum", asDate(r.tglBukti), r.lampiranPv ? "Ada" : "Belum", asDate(r.tglDelivery), r.invoiceId,
    ]);
    row.getCell(12).fill = fill(r.sudahDibayar ? GREEN : RED);
  }
  if (rows.length > 0) {
    const first = 5;
    const last = 4 + rows.length;
    const total = ws.addRow([
      "TOTAL", "", "", "", "", "", "",
      { formula: `SUM(H${first}:H${last})`, result: sum(rows.map((r) => r.nilai)) },
      { formula: `SUM(I${first}:I${last})`, result: sum(rows.map((r) => r.dp)) },
      { formula: `SUM(J${first}:J${last})`, result: sum(rows.map((r) => r.sisa)) },
    ]);
    total.font = { bold: true };
    total.eachCell({ includeEmpty: true }, (c) => (c.fill = fill("FFF2F5F8")));
  }
  for (const c of [8, 9, 10]) ws.getColumn(c).numFmt = RP;
  for (const c of [14, 15, 19, 21]) ws.getColumn(c).numFmt = DATE_FMT;
  ws.columns.forEach((cl, i) => (cl.width = i === 3 ? 24 : i === 1 || i === 2 || i === 4 ? 20 : i >= 7 && i <= 9 ? 18 : i === 21 ? 16 : i === 16 ? 14 : 15));
  ws.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: 22 } };

  // ---- Sheet 2: Ringkasan per MRP + Supplier ----
  const wr = wb.addWorksheet("Ringkasan", { views: [{ state: "frozen", ySplit: 4 }] });
  wr.getCell("A1").value = "Ringkasan pembayaran PV per No. MRP dan Supplier";
  wr.getCell("A1").font = { bold: true, size: 13 };
  wr.getCell("A2").value = `Dibuat ${today} · ${scopeLabel} · mengikuti baris di sheet Riwayat PV`;
  wr.getCell("A2").font = { italic: true, size: 9, color: { argb: "FF6B7280" } };
  wr.addRow([]);
  styleHeader(wr.addRow(["No. MRP", "Supplier", "Jumlah PV", "PV Belum Dibayar", "Nilai PV (Rp)", "Sudah Dibayar (Rp)", "Sisa Belum Dibayar (Rp)", "% Terbayar"]));
  const ringkas = ringkasanPerMrpSupplier(rows);
  ringkas.forEach((g, i) => {
    const r = 5 + i;
    const row = wr.addRow([
      g.mrpId, g.supplier, g.jumlah, g.belum, g.nilai,
      { formula: `E${r}-G${r}`, result: g.nilai - g.sisa },
      g.sisa,
      { formula: `IF(E${r}=0,0,F${r}/E${r})`, result: g.nilai === 0 ? 0 : (g.nilai - g.sisa) / g.nilai },
    ]);
    if (g.belum > 0) row.getCell(4).fill = fill(RED);
  });
  if (ringkas.length > 0) {
    const first = 5;
    const last = 4 + ringkas.length;
    const nilai = sum(ringkas.map((g) => g.nilai));
    const sisa = sum(ringkas.map((g) => g.sisa));
    const total = wr.addRow([
      "TOTAL", "",
      { formula: `SUM(C${first}:C${last})`, result: sum(ringkas.map((g) => g.jumlah)) },
      { formula: `SUM(D${first}:D${last})`, result: sum(ringkas.map((g) => g.belum)) },
      { formula: `SUM(E${first}:E${last})`, result: nilai },
      { formula: `SUM(F${first}:F${last})`, result: nilai - sisa },
      { formula: `SUM(G${first}:G${last})`, result: sisa },
      { formula: `IF(E${last + 1}=0,0,F${last + 1}/E${last + 1})`, result: nilai === 0 ? 0 : (nilai - sisa) / nilai },
    ]);
    total.font = { bold: true };
    total.eachCell({ includeEmpty: true }, (c) => (c.fill = fill("FFF2F5F8")));
  }
  for (const c of [5, 6, 7]) wr.getColumn(c).numFmt = RP;
  wr.getColumn(8).numFmt = "0%";
  wr.columns.forEach((cl, i) => (cl.width = i === 0 ? 24 : i === 1 ? 22 : i >= 4 && i <= 6 ? 22 : 15));
  wr.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: 8 } };

  const buf = await wb.xlsx.writeBuffer();
  const blob = new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `riwayat-paying-voucher-${today}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
