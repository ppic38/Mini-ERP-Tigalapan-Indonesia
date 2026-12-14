import type { Workbook } from "exceljs";
import { localDateString } from "./derive";
import type { RawMaterialInvoice } from "./types";

const NAVY = "FF1F3A5F";
const RP = '"Rp" #,##0';
const DATE_FMT = "dd/mm/yyyy";
const GREEN = "FFDCFCE7";
const RED = "FFFEE2E2";

/** Satu item di dalam invoice PV: baris kain (warna x lengan), item tambahan (rib, kerah, manset, dst), atau potongan diskon. */
export type PvItemLine = {
  jenis: "Kain" | "Item tambahan" | "Diskon";
  /** Nama tampilan item, mis. "BEIGE 24S · Pendek", "Rib · BEIGE", "Diskon invoice". */
  item: string;
  warna: string;
  lengan: string;
  /** Jumlah roll (hanya baris kain). */
  roll: number | "";
  /** Berat kg (kain: jumlah berat kotor roll; item tambahan: beratKg). */
  kg: number | "";
  hargaPerKg: number | "";
  /** Nominal baris dalam rupiah; diskon negatif. Jumlah semua baris satu invoice = Nilai PV. */
  nominal: number;
  remark: string;
};

/** Rincian item satu invoice PV (kain per warna x lengan, item tambahan, diskon) dengan nominalnya. Aturan hitungnya sama dengan
 *  pembukuan PV di server: nilai PV = sum(harga/kg x berat roll) + item tambahan - diskon, jadi jumlah nominal baris = Nilai PV. */
export function pvItemLines(inv: Pick<RawMaterialInvoice, "colorEntries" | "addBuys" | "diskon">): PvItemLine[] {
  const out: PvItemLine[] = [];
  for (const c of inv.colorEntries) {
    const kg = c.rolls.reduce((s, w) => s + w, 0);
    out.push({
      jenis: "Kain",
      item: `${c.warna} · ${c.lengan}`,
      warna: c.warna,
      lengan: c.lengan,
      roll: c.rolls.length,
      kg: Math.round(kg * 1000) / 1000,
      hargaPerKg: c.hargaPerRoll,
      nominal: c.hargaPerRoll * kg,
      remark: "",
    });
  }
  for (const b of inv.addBuys) {
    out.push({
      jenis: "Item tambahan",
      item: b.warna ? `${b.item} · ${b.warna}` : b.item,
      warna: b.warna ?? "",
      lengan: "",
      roll: "",
      kg: b.beratKg,
      hargaPerKg: b.hargaPerKg ?? "",
      nominal: b.totalHarga,
      remark: b.remark ?? "",
    });
  }
  if (inv.diskon) {
    out.push({ jenis: "Diskon", item: "Diskon invoice", warna: "", lengan: "", roll: "", kg: "", hargaPerKg: "", nominal: -inv.diskon, remark: "" });
  }
  return out;
}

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
  /** Status PV di layar (Not Paid, Belum Set Delivery, Delivery Material, Good Receipt). */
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
  /** Rincian item invoice (sheet "Rincian Item"); kosong = sheet itu tidak memuat invoice ini. */
  items?: PvItemLine[];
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
 *  Sheet "Riwayat PV" (satu baris per PV), "Rincian Item" (satu baris per item di dalam PV beserta nominalnya, owner 2026-12-09, supaya bisa
 *  difilter per warna / lengan / jenis) dan "Ringkasan" (per No. MRP dan Supplier). `scopeLabel` dicetak di judul. */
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

  // ---- Sheet 2: Rincian Item (satu baris per item di dalam PV) ----
  // Setiap baris membawa kolom PV-nya (MRP, supplier, no. invoice, status) supaya filter di Excel bisa bekerja sendiri-sendiri
  // (mis. warna BEIGE + status Belum dibayar). Baris 1 memakai SUBTOTAL, jadi total nominal ikut berubah saat difilter.
  const wi = wb.addWorksheet("Rincian Item", { views: [{ state: "frozen", ySplit: 4, xSplit: 5 }] });
  const itemRows = rows.flatMap((r) => (r.items ?? []).map((it) => ({ r, it })));
  const firstI = 5;
  const lastI = 4 + itemRows.length;
  wi.getCell("A1").value = "Rincian item per Paying Voucher";
  wi.getCell("A1").font = { bold: true, size: 13 };
  wi.getCell("A2").value = `Dibuat ${today} · ${scopeLabel} · ${itemRows.length} baris item dari ${rows.length} PV · jumlah nominal per PV = Nilai PV di sheet Riwayat PV`;
  wi.getCell("A2").font = { italic: true, size: 9, color: { argb: "FF6B7280" } };
  wi.getCell("K1").value = "Total (ikut filter):";
  wi.getCell("K1").font = { bold: true };
  wi.getCell("K1").alignment = { horizontal: "right" };
  wi.getCell("M1").value =
    itemRows.length > 0
      ? { formula: `SUBTOTAL(9,M${firstI}:M${lastI})`, result: sum(itemRows.map((x) => x.it.nominal)) }
      : 0;
  wi.getCell("M1").font = { bold: true };
  wi.getCell("M1").numFmt = RP;
  wi.getCell("I1").value = itemRows.length > 0 ? { formula: `SUBTOTAL(9,I${firstI}:I${lastI})`, result: sum(itemRows.map((x) => Number(x.it.roll) || 0)) } : 0;
  wi.getCell("I1").font = { bold: true };
  wi.getCell("J1").value = itemRows.length > 0 ? { formula: `SUBTOTAL(9,J${firstI}:J${lastI})`, result: sum(itemRows.map((x) => Number(x.it.kg) || 0)) } : 0;
  wi.getCell("J1").font = { bold: true };
  wi.getCell("J1").numFmt = "#,##0.00";
  wi.addRow([]);
  styleHeader(
    wi.addRow(["No. MRP", "Supplier", "Vendor Tujuan", "No. Invoice Supplier", "No. PO", "Status PV", "Pembayaran", "Jenis", "Roll", "Berat (kg)", "Harga / kg (Rp)", "Item", "Nominal (Rp)", "Warna", "Lengan", "Catatan", "ID invoice internal"]),
  );
  for (const { r, it } of itemRows) {
    const row = wi.addRow([
      r.mrpId, r.supplier, r.vendorTujuan, r.noInvoice, r.noPo, r.statusPv, r.sudahDibayar ? "Sudah dibayar" : "Belum dibayar",
      it.jenis, it.roll, it.kg, it.hargaPerKg, it.item, it.nominal, it.warna, it.lengan, it.remark, r.invoiceId,
    ]);
    row.getCell(7).fill = fill(r.sudahDibayar ? GREEN : RED);
    if (it.jenis === "Diskon") row.getCell(13).font = { color: { argb: "FFB91C1C" } };
  }
  wi.getColumn(10).numFmt = "#,##0.00";
  wi.getColumn(11).numFmt = RP;
  wi.getColumn(13).numFmt = RP;
  wi.columns.forEach((cl, i) => (cl.width = i === 3 ? 24 : i === 11 ? 30 : i === 1 || i === 2 || i === 4 ? 20 : i === 10 || i === 12 ? 18 : i === 15 || i === 16 ? 22 : 14));
  wi.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: 17 } };

  // ---- Sheet 3: Ringkasan per MRP + Supplier ----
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
