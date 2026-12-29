import type { Workbook, Worksheet } from "exceljs";
import { formatDate, localDateString, materialKgPerRollForGroup, mrpDetailFor, type AduanMaterialKind } from "./derive";
import { ROLL_KG_ESTIMATE, VENDOR_PRODUKSI } from "./seed";
import type { MrpDetail } from "./store";
import type { AduanPolaRow, MaklonPO, MaterialPO, ProductionBatch, RawMaterialInvoice } from "./types";
import { poApprovalSignBoxes, type PoApprovalSignBox } from "./poApproval";
import type { PoExportVariant } from "./exportPoPdf";
import { poEntitasFinalized } from "./poApproval";
import { fakturPajakKey, fakturPajakKolom } from "./fakturPajak";

// Export PO ke Excel (owner 2026-09-26: "download PO dalam bentuk excel atau pdf ... excelnya ada template
// cantiknya, warna header, tidak tercrop, minimalis tapi memuat informasi PO, logo Tigalapan, kop tabel").
// Isi SAMA dengan PDF (exportPoPdf.ts): SEMUA nominal harga sengaja TIDAK ditampilkan (harga master tidak
// untuk ditunjukkan ke supplier/vendor) -- hanya roll/kg (material) atau qty pcs (maklon). 1 PO = 1 sheet
// A4 portrait fit-to-width; banyak PO = banyak sheet dalam 1 file. ExcelJS di-import dinamis supaya tidak
// ikut bundle awal halaman.

const TEAL = "FF0D9488";
const INK = "FF1A1A1F";
const GRAY = "FF828290";
const LINE = "FFA0A5AF";
const SOFT = "FFF0F3F6";
const GREEN = "FF16803D";
const AMBER = "FFB46E00";
const FONT = "Calibri";
const COL_WIDTHS = [6, 22, 26, 14, 16, 26];
const COLS = COL_WIDTHS.length;
// PO Material punya satu kolom lagi (Faktur Pajak) di sebelah kanan Entitas.
const MATERIAL_WIDTHS = [...COL_WIDTHS, 14];

const thin = { style: "thin" as const, color: { argb: LINE } };
const BORDER = { top: thin, left: thin, bottom: thin, right: thin };

type Logo = { buffer: ArrayBuffer; w: number; h: number };
const imageIds = new WeakMap<Workbook, number>();
let logoPromise: Promise<Logo | null> | null = null;

/** Logo kop (public/tigalapan-logo-kop.png). Gagal dimuat = kop cukup teks, export tetap jalan. */
function loadLogo(): Promise<Logo | null> {
  if (!logoPromise) {
    logoPromise = (async () => {
      try {
        const res = await fetch("/tigalapan-logo-kop.png");
        if (!res.ok) return null;
        const blob = await res.blob();
        const bmp = await createImageBitmap(blob);
        return { buffer: await blob.arrayBuffer(), w: bmp.width, h: bmp.height };
      } catch {
        return null;
      }
    })();
  }
  return logoPromise;
}

function sheetName(wb: Workbook, base: string): string {
  const clean = base.replace(/[\\/*?:[\]]/g, "-").slice(0, 28) || "PO";
  let name = clean;
  let n = 2;
  while (wb.getWorksheet(name)) {
    name = `${clean.slice(0, 26)}-${n}`;
    n++;
  }
  return name;
}

function setupSheet(ws: Worksheet, widths: number[] = COL_WIDTHS, orientation: "portrait" | "landscape" = "portrait") {
  widths.forEach((w, i) => {
    ws.getColumn(i + 1).width = w;
  });
  ws.views = [{ showGridLines: false }];
  ws.pageSetup = { paperSize: 9, orientation, fitToPage: true, fitToWidth: 1, fitToHeight: 0, horizontalCentered: true, margins: { left: 0.5, right: 0.5, top: 0.6, bottom: 0.6, header: 0.3, footer: 0.3 } };
  ws.headerFooter.oddFooter = "&L&8Tigalapan Indonesia&R&8Halaman &P dari &N";
}

function drawHeader(wb: Workbook, ws: Worksheet, logo: Logo | null, title: string, cols: number = COLS): number {
  ws.getRow(1).height = 40;
  ws.mergeCells(1, 2, 1, cols);
  const name = ws.getCell(1, 2);
  name.value = "TIGALAPAN INDONESIA";
  name.font = { name: FONT, size: 20, bold: true, color: { argb: INK } };
  name.alignment = { vertical: "middle", horizontal: "left", indent: 3 };
  if (logo) {
    // Gambar didaftarkan SEKALI per workbook lalu dipakai ulang di semua sheet (file tidak membengkak).
    let id = imageIds.get(wb);
    if (id === undefined) {
      id = wb.addImage({ buffer: logo.buffer as unknown as ExcelJS_Buffer, extension: "png" });
      imageIds.set(wb, id);
    }
    const h = 40;
    const w = Math.min(64, (logo.w / logo.h) * h);
    ws.addImage(id, { tl: { col: 0.15, row: 0.1 }, ext: { width: w, height: h - 4 } });
  }
  for (let c = 1; c <= cols; c++) ws.getCell(2, c).border = { top: { style: "medium", color: { argb: TEAL } } };
  ws.getRow(2).height = 6;
  ws.mergeCells(3, 1, 3, cols);
  const t = ws.getCell(3, 1);
  t.value = title;
  t.font = { name: FONT, size: 14, bold: true, color: { argb: INK } };
  t.alignment = { vertical: "middle", horizontal: "center" };
  ws.getRow(3).height = 30;
  return 5;
}

/** Kotak info 2 kolom (label | nilai) x 2 -- label tebal abu, nilai dibungkus supaya tidak terpotong. */
function drawInfo(ws: Worksheet, row: number, left: [string, string][], right: [string, string][], cols: number = COLS): number {
  const n = Math.max(left.length, right.length);
  for (let i = 0; i < n; i++) {
    const r = row + i;
    const l = left[i];
    const rt = right[i];
    ws.mergeCells(r, 1, r, 2);
    ws.mergeCells(r, 4, r, 5);
    if (cols > COLS) ws.mergeCells(r, 6, r, cols);
    const cells: [number, string | undefined, boolean][] = [
      [1, l?.[0], true],
      [3, l?.[1], false],
      [4, rt?.[0], true],
      [6, rt?.[1], false],
    ];
    for (const [c, v, isLabel] of cells) {
      const cell = ws.getCell(r, c);
      cell.value = v ?? "";
      cell.font = { name: FONT, size: 10, bold: isLabel, color: { argb: isLabel ? GRAY : INK } };
      cell.alignment = { vertical: "middle", horizontal: "left", wrapText: true, indent: 1 };
    }
    for (let c = 1; c <= cols; c++) ws.getCell(r, c).border = BORDER;
    const longest = Math.max(String(l?.[1] ?? "").length / 26, String(rt?.[1] ?? "").length / 26);
    ws.getRow(r).height = longest > 1 ? 34 : 22;
  }
  return row + n + 1;
}

function drawSection(ws: Worksheet, row: number, text: string, cols: number = COLS): number {
  ws.mergeCells(row, 1, row, cols);
  const c = ws.getCell(row, 1);
  c.value = text;
  c.font = { name: FONT, size: 11, bold: true, color: { argb: TEAL } };
  c.alignment = { vertical: "middle", horizontal: "left" };
  ws.getRow(row).height = 22;
  return row + 1;
}

type TableSpec = { head: string[]; body: (string | number)[][]; foot?: (string | number)[]; numFmt?: (string | undefined)[]; align?: ("left" | "center" | "right")[] };

function drawTable(ws: Worksheet, row: number, spec: TableSpec): number {
  const n = spec.head.length;
  const hr = ws.getRow(row);
  hr.height = 24;
  spec.head.forEach((h, i) => {
    const c = ws.getCell(row, i + 1);
    c.value = h;
    c.font = { name: FONT, size: 10, bold: true, color: { argb: "FFFFFFFF" } };
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: TEAL } };
    c.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
    c.border = BORDER;
  });
  let r = row + 1;
  const style = (c: ReturnType<Worksheet["getCell"]>, i: number, bold: boolean, fill?: string) => {
    c.font = { name: FONT, size: 10, bold, color: { argb: INK } };
    c.alignment = { vertical: "middle", horizontal: spec.align?.[i] ?? "left", wrapText: true, indent: (spec.align?.[i] ?? "left") === "left" ? 1 : 0 };
    c.border = BORDER;
    if (spec.numFmt?.[i] && typeof c.value === "number") c.numFmt = spec.numFmt[i]!;
    if (fill) c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: fill } };
  };
  for (const line of spec.body) {
    line.forEach((v, i) => {
      const c = ws.getCell(r, i + 1);
      c.value = v;
      style(c, i, false);
    });
    ws.getRow(r).height = 20;
    r++;
  }
  if (spec.foot) {
    spec.foot.forEach((v, i) => {
      const c = ws.getCell(r, i + 1);
      c.value = v === "" ? null : v;
      style(c, i, true, SOFT);
    });
    for (let i = spec.foot.length; i < n; i++) style(ws.getCell(r, i + 1), i, true, SOFT);
    ws.getRow(r).height = 22;
    r++;
  }
  return r + 1;
}

const RED = "FFB91C1C";

function drawApproval(ws: Worksheet, row: number, boxes: PoApprovalSignBox[], cols: number = COLS): number {
  // 1 kotak per orang/slot persetujuan; 2 kotak per baris (tiap kotak 3 kolom).
  let cur = row;
  for (let start = 0; start < boxes.length; start += 2) {
    const rowBoxes = boxes.slice(start, start + 2).map((b, k) => {
      const st =
        b.state === "SUBMITTED" ? { text: "DIAJUKAN", color: TEAL, label: "Tanggal pengajuan" }
        : b.state === "APPROVED" ? { text: "DISETUJUI", color: GREEN, label: "Tanggal persetujuan" }
        : b.state === "REJECTED" ? { text: "DITOLAK", color: RED, label: "Tanggal penolakan" }
        : { text: "BELUM DISETUJUI", color: AMBER, label: "" };
      return {
        c1: k === 0 ? 1 : 4,
        c2: k === 0 ? 3 : cols,
        heading: b.heading,
        role: b.role,
        status: st.text,
        color: st.color,
        name: b.name,
        meta: b.state === "PENDING" ? "Menunggu persetujuan" : `${st.label}: ${b.date ? formatDate(b.date) : "—"}`,
      };
    });
    const rows = [cur, cur + 1, cur + 2, cur + 3];
    ws.getRow(rows[0]).height = 20;
    ws.getRow(rows[1]).height = 40;
    ws.getRow(rows[2]).height = 20;
    ws.getRow(rows[3]).height = 18;
    for (const b of rowBoxes) {
      for (const r of rows) {
        ws.mergeCells(r, b.c1, r, b.c2);
        for (let c = b.c1; c <= b.c2; c++) ws.getCell(r, c).border = BORDER;
      }
      const head = ws.getCell(rows[0], b.c1);
      head.value = `${b.heading}  ·  ${b.role}`;
      head.font = { name: FONT, size: 9, bold: true, color: { argb: INK } };
      head.fill = { type: "pattern", pattern: "solid", fgColor: { argb: SOFT } };
      head.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
      const status = ws.getCell(rows[1], b.c1);
      status.value = b.status;
      status.font = { name: FONT, size: 11, bold: true, color: { argb: b.color } };
      status.alignment = { vertical: "middle", horizontal: "center" };
      const nm = ws.getCell(rows[2], b.c1);
      nm.value = b.name;
      nm.font = { name: FONT, size: 10, bold: true, color: { argb: INK } };
      nm.alignment = { vertical: "middle", horizontal: "center", shrinkToFit: true };
      nm.border = { ...BORDER, top: { style: "thin", color: { argb: INK } } };
      const meta = ws.getCell(rows[3], b.c1);
      meta.value = b.meta;
      meta.font = { name: FONT, size: 8, color: { argb: GRAY } };
      meta.alignment = { vertical: "middle", horizontal: "center" };
    }
    cur += 5;
  }
  return cur;
}

function materialSheet(wb: Workbook, ws: Worksheet, logo: Logo | null, po: MaterialPO, mrpDetails: MrpDetail[], variant: PoExportVariant = "internal") {
  setupSheet(ws, MATERIAL_WIDTHS);
  const cols = MATERIAL_WIDTHS.length;
  const vendorName = VENDOR_PRODUKSI[po.vendorProduksi]?.name ?? po.vendorProduksi;
  const mrpDetail = mrpDetailFor(po.mrpId, mrpDetails);
  const kategori = mrpDetail?.mrp.kategori ?? "—";
  const totalRoll = po.colorBreakdown.reduce((s, c) => s + c.rollCount, 0);
  const totalKg = totalRoll * ROLL_KG_ESTIMATE;
  // "external" -- lihat catatan lengkap di exportPoPdf.ts (PoExportVariant): gabung PENDEK+PANJANG
  // warna yang sama jadi 1 baris.
  const colorBreakdown =
    variant === "internal"
      ? po.colorBreakdown
      : Array.from(
          po.colorBreakdown.reduce((map, c) => {
            const key = `${c.warna}|${c.entitas ?? ""}|${fakturPajakKey(c.fakturPajak)}`;
            const cur = map.get(key);
            if (cur) cur.rollCount += c.rollCount;
            else map.set(key, { warna: c.warna, lengan: c.lengan, rollCount: c.rollCount, entitas: c.entitas, fakturPajak: c.fakturPajak });
            return map;
          }, new Map<string, (typeof po.colorBreakdown)[number]>()).values()
        );

  let r = drawHeader(wb, ws, logo, "PROPOSAL PURCHASE ORDER MATERIAL BAHAN", cols);
  r = drawInfo(
    ws,
    r,
    [
      ["No. PO", po.id],
      ["No. MRP", po.mrpId],
      ["Tanggal PO", mrpDetail?.dates.poSent ? formatDate(mrpDetail.dates.poSent) : "—"],
      ["Tanggal Cetak", formatDate(localDateString(new Date()))],
      ["Status", po.approved ? "Disetujui" : "Menunggu Persetujuan"],
    ],
    [
      ["Vendor Produksi", vendorName],
      ["Vendor Material (Supplier)", po.supplier],
      ["Entitas", poEntitasFinalized(po) ? po.entity : "Menunggu input Finance"],
      ["Total Roll", `${totalRoll.toLocaleString("id-ID", { maximumFractionDigits: 1 })}`],
      ["Total Kg (estimasi)", `${totalKg.toLocaleString("id-ID", { maximumFractionDigits: 1 })}`],
    ],
    cols
  );

  r = drawSection(ws, r, `1. Rincian Bahan — ${po.supplier}`, cols);
  r = drawTable(ws, r, {
    head: ["No", "Kategori", "Warna", "Roll", "Kg", "Entitas", "Faktur Pajak"],
    body: colorBreakdown.map((c, i) => [i + 1, kategori, variant === "internal" && c.lengan ? `${c.warna} · ${c.lengan}` : c.warna, c.rollCount, c.rollCount * ROLL_KG_ESTIMATE, poEntitasFinalized(po) ? (c.entitas ?? po.entity) : "—", fakturPajakKolom(c.fakturPajak ?? po.fakturPajak)]),
    foot: ["", "", "TOTAL", totalRoll, totalKg, "", ""],
    numFmt: [undefined, undefined, undefined, "#,##0.0", "#,##0.0", undefined],
    align: ["center", "left", "left", "right", "right", "left", "center"],
  });

  let section = 1;
  const kinds: [AduanMaterialKind, string][] = [
    ["rib", "RIB"],
    ["kerah", "KERAH"],
    ["manset", "MANSET"],
  ];
  for (const [kind, label] of kinds) {
    const rawList = po.colorBreakdown.map((c) => {
      const group = mrpDetail?.lenganGroups.find((g) => g.warna === c.warna && g.lengan === c.lengan);
      const kgPerRoll = group ? materialKgPerRollForGroup(group, kind) : 0;
      // Entitas pilihan Finance; baru ditampilkan setelah Finance approve (poEntitasFinalized), tidak menunggu approval GM; sebelum itu "—".
      return { warna: c.warna, lengan: c.lengan, roll: c.rollCount, kgPerRoll, kg: kgPerRoll * c.rollCount, entitas: poEntitasFinalized(po) ? (c.entitas ?? po.entity) : "—", faktur: fakturPajakKolom(c.fakturPajak ?? po.fakturPajak) };
    });
    const list =
      variant === "internal"
        ? rawList
        : Array.from(
            rawList.reduce((map, x) => {
              const key = `${x.warna}|${x.entitas}|${x.faktur}`;
              const cur = map.get(key);
              if (cur) {
                cur.roll += x.roll;
                cur.kg += x.kg;
              } else map.set(key, { ...x });
              return map;
            }, new Map<string, (typeof rawList)[number]>()).values()
          );
    const totalKgKind = list.reduce((s, x) => s + x.kg, 0);
    if (totalKgKind <= 0) continue;
    section++;
    r = drawSection(ws, r, `${section}. Permintaan ${label}`, cols);
    const tableTop = r;
    r =
      variant === "internal"
        ? drawTable(ws, r, {
            // Lengan digabung ke kolom Warna ("TOSCA 24S · PANJANG", seperti tabel Rincian Bahan) supaya kolom Entitas muat di 6 kolom lembar.
            head: ["No", "Warna", "Roll", `${label}/roll (kg)`, `Total ${label} (kg)`, "Entitas", "Faktur Pajak"],
            body: list.map((x, i) => [i + 1, x.lengan ? `${x.warna} · ${x.lengan}` : x.warna, x.roll, x.kgPerRoll, x.kg, x.entitas, x.faktur]),
            foot: ["", "TOTAL", list.reduce((s, x) => s + x.roll, 0), "", totalKgKind, "", ""],
            numFmt: [undefined, undefined, "#,##0.0", "#,##0.00", "#,##0.00", undefined],
            align: ["center", "left", "right", "right", "right", "left", "center"],
          })
        : drawTable(ws, r, {
            head: ["No", "Warna", "Roll", `Total ${label} (kg)`, "Entitas", "", "Faktur Pajak"],
            body: list.map((x, i) => [i + 1, x.warna, x.roll, x.kg, x.entitas, "", x.faktur]),
            foot: ["", "TOTAL", list.reduce((s, x) => s + x.roll, 0), totalKgKind, "", "", ""],
            numFmt: [undefined, undefined, "#,##0.0", "#,##0.00", undefined],
            align: ["center", "left", "right", "right", "left", "left", "center"],
          });
    // Versi eksternal satu kolom lebih sedikit: Entitas digabung dua sel supaya namanya muat dan Faktur Pajak sejajar dengan tabel di atasnya.
    if (variant !== "internal") for (let row = tableTop; row <= r - 2; row++) ws.mergeCells(row, 5, row, 6);
  }
  drawApproval(ws, r + 1, poApprovalSignBoxes(po, mrpDetail?.dates.poSent, mrpDetail?.dates.poApproved), cols);
}

function maklonSheet(wb: Workbook, ws: Worksheet, logo: Logo | null, po: MaklonPO, mrpDetails: MrpDetail[], variant: PoExportVariant = "internal", allPos: MaklonPO[] = [po]) {
  setupSheet(ws);
  const vendorName = VENDOR_PRODUKSI[po.vendorProduksi]?.name ?? po.vendorProduksi;
  const detail = mrpDetailFor(po.mrpId, mrpDetails);
  const kategori = detail?.mrp.kategori ?? "—";
  const aduanRows = aduanRowsOfPo(detail, po, allPos);
  const byWarna = new Map<string, { warna: string; pdk: number; pjg: number }>();
  for (const a of aduanRows) {
    const cur = byWarna.get(a.warna) ?? { warna: a.warna, pdk: 0, pjg: 0 };
    if (a.lengan === "PENDEK") cur.pdk += a.qty;
    else cur.pjg += a.qty;
    byWarna.set(a.warna, cur);
  }
  const warnaRows = Array.from(byWarna.values());

  let r = drawHeader(wb, ws, logo, "PROPOSAL PURCHASE ORDER PRODUKSI");
  r = drawInfo(
    ws,
    r,
    [
      ["No. PO", po.id],
      ["No. MRP", po.mrpId],
      ["Tanggal PO", detail?.dates.poSent ? formatDate(detail.dates.poSent) : "—"],
      ["Tanggal Cetak", formatDate(localDateString(new Date()))],
      ["Status", po.approved ? "Disetujui" : "Menunggu Persetujuan"],
    ],
    [
      ["Vendor Produksi", vendorName],
      ["Kategori", kategori],
      ["Jumlah Warna", String(warnaRows.length)],
      ["Total Qty", `${po.qty.toLocaleString("id-ID")} pcs`],
    ]
  );
  r = drawSection(ws, r, `1. ${vendorName}`);
  if (warnaRows.length > 0) {
    r =
      variant === "internal"
        ? drawTable(ws, r, {
            head: ["No", "Kategori", "Warna", "Qty PDK", "Qty PJG", "No. MRP"],
            body: warnaRows.map((x, i) => [i + 1, kategori, x.warna, x.pdk || "—", x.pjg || "—", po.mrpId]),
            foot: ["", "", "TOTAL", warnaRows.reduce((s, x) => s + x.pdk, 0), warnaRows.reduce((s, x) => s + x.pjg, 0), ""],
            numFmt: [undefined, undefined, undefined, "#,##0", "#,##0", undefined],
            align: ["center", "left", "left", "right", "right", "left"],
          })
        : drawTable(ws, r, {
            head: ["No", "Kategori", "Warna", "Qty", "No. MRP"],
            body: warnaRows.map((x, i) => [i + 1, kategori, x.warna, x.pdk + x.pjg, po.mrpId]),
            foot: ["", "", "TOTAL", warnaRows.reduce((s, x) => s + x.pdk + x.pjg, 0), ""],
            numFmt: [undefined, undefined, undefined, "#,##0", undefined],
            align: ["center", "left", "left", "right", "left"],
          });
  } else {
    const c = ws.getCell(r, 1);
    c.value = "Tidak ada rincian aduan pola untuk vendor ini.";
    c.font = { name: FONT, size: 9, italic: true, color: { argb: GRAY } };
    r += 2;
  }
  drawApproval(ws, r + 1, poApprovalSignBoxes(po, detail?.dates.poSent, detail?.dates.poApproved));
}

async function download(wb: Workbook, fileName: string) {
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

async function newWorkbook(): Promise<{ wb: Workbook; logo: Logo | null }> {
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  wb.creator = "Tigalapan Indonesia";
  wb.created = new Date();
  return { wb, logo: await loadLogo() };
}

/** 1 PO Material = 1 sheet; banyak PO = banyak sheet dalam 1 file. No-op kalau `pos` kosong. */
export async function exportMaterialPoExcel(pos: MaterialPO[], mrpDetails: MrpDetail[], fileName: string, variant: PoExportVariant = "internal") {
  if (pos.length === 0) return;
  const { wb, logo } = await newWorkbook();
  for (const po of pos) materialSheet(wb, wb.addWorksheet(sheetName(wb, `PO ${po.id.replace(/^PO-(SUP-)?/, "")}`)), logo, po, mrpDetails, variant);
  await download(wb, fileName);
}

// Versi SATU SHEET (owner 2026-10-19: "download PO jadi satu sheet, ada kolom tambahan vendor tujuan"): semua PO
// Material yang dipilih digabung jadi SATU lembar landscape -- baris tiap PO diberi kolom No. PO, Vendor Tujuan
// (vendor produksi) dan Supplier. Isi & aturan variant SAMA dengan lembar per-PO (tanpa harga); kotak persetujuan
// tidak dibuat karena status tiap PO bisa berbeda -- cetak per PO kalau butuh lembar tanda tangan.
// Revisi 2026-11-10 (owner): (1) kolom Entitas dilebarkan supaya nama entitas terpanjang muat satu baris (dulu terlalu sempit, teks terpotong); (2) Rincian Bahan dan
// Permintaan RIB/KERAH/MANSET digabung jadi SATU tabel: kolom Kg (bahan) diikuti kolom Total RIB (kg) -- dan KERAH/MANSET hanya kalau ada isinya di PO yang dipilih.
const SINGLE_BASE_WIDTHS = [6, 32, 22, 14, 16, 28, 10, 13];
const SINGLE_EXTRA_WIDTH = 16;
const SINGLE_ENTITAS_WIDTH = 36;
const SINGLE_FAKTUR_WIDTH = 14;
const KG_DASH = '#,##0.00;-#,##0.00;"-"';

export async function exportMaterialPoExcelSingleSheet(pos: MaterialPO[], mrpDetails: MrpDetail[], fileName: string, variant: PoExportVariant = "internal") {
  if (pos.length === 0) return;
  const { wb, logo } = await newWorkbook();
  const ws = wb.addWorksheet("PO Material");
  const vendorOf = (po: MaterialPO) => VENDOR_PRODUKSI[po.vendorProduksi]?.name ?? po.vendorProduksi;
  const kategoriOf = (po: MaterialPO) => mrpDetailFor(po.mrpId, mrpDetails)?.mrp.kategori ?? "—";
  const entOf = (po: MaterialPO, e?: string) => (poEntitasFinalized(po) ? (e ?? po.entity) : "—");

  // Satu baris per PO x warna (x lengan untuk variant internal): bahan (roll, kg) dan kebutuhan RIB / KERAH / MANSET dalam kg.
  type Line = { po: MaterialPO; warna: string; lengan?: string; roll: number; kg: number; rib: number; kerah: number; manset: number; entitas: string; faktur: string };
  const lines: Line[] = [];
  for (const po of pos) {
    const mrpDetail = mrpDetailFor(po.mrpId, mrpDetails);
    const raw: Line[] = po.colorBreakdown.map((c) => {
      const group = mrpDetail?.lenganGroups.find((g) => g.warna === c.warna && g.lengan === c.lengan);
      const perRoll = (kind: AduanMaterialKind) => (group ? materialKgPerRollForGroup(group, kind) : 0) * c.rollCount;
      return { po, warna: c.warna, lengan: c.lengan, roll: c.rollCount, kg: c.rollCount * ROLL_KG_ESTIMATE, rib: perRoll("rib"), kerah: perRoll("kerah"), manset: perRoll("manset"), entitas: entOf(po, c.entitas), faktur: fakturPajakKolom(c.fakturPajak ?? po.fakturPajak) };
    });
    // variant eksternal: PENDEK + PANJANG warna yang sama digabung jadi satu baris (sama seperti lembar per-PO).
    const list =
      variant === "internal"
        ? raw
        : Array.from(
            raw.reduce((map, x) => {
              const key = `${x.warna}|${x.entitas}|${x.faktur}`;
              const cur = map.get(key);
              if (cur) {
                cur.roll += x.roll;
                cur.kg += x.kg;
                cur.rib += x.rib;
                cur.kerah += x.kerah;
                cur.manset += x.manset;
              } else map.set(key, { ...x, lengan: undefined });
              return map;
            }, new Map<string, Line>()).values()
          );
    lines.push(...list);
  }
  const totalRoll = lines.reduce((s, x) => s + x.roll, 0);
  const totalKg = totalRoll * ROLL_KG_ESTIMATE;
  // Kolom RIB selalu tampil kalau ada kebutuhan RIB; KERAH / MANSET hanya kalau ada isinya (supaya tabel tidak penuh kolom kosong).
  const kinds = ([
    ["rib", "RIB"],
    ["kerah", "KERAH"],
    ["manset", "MANSET"],
  ] as [AduanMaterialKind, string][]).filter(([kind]) => lines.some((x) => x[kind] > 0));

  const widths = [...SINGLE_BASE_WIDTHS, ...kinds.map(() => SINGLE_EXTRA_WIDTH), SINGLE_ENTITAS_WIDTH, SINGLE_FAKTUR_WIDTH];
  const cols = widths.length;
  setupSheet(ws, widths, "landscape");

  let r = drawHeader(wb, ws, logo, "PROPOSAL PURCHASE ORDER MATERIAL BAHAN", cols);
  const mrpIds = Array.from(new Set(pos.map((p) => p.mrpId))).join(", ");
  const info: [string, string, string, string][] = [
    ["No. MRP", mrpIds, "Jumlah PO", String(pos.length)],
    ["Tanggal Cetak", formatDate(localDateString(new Date())), "Total Roll", totalRoll.toLocaleString("id-ID", { maximumFractionDigits: 1 })],
    ["Vendor Material (Supplier)", Array.from(new Set(pos.map((p) => p.supplier))).join(", "), "Total Kg (estimasi)", totalKg.toLocaleString("id-ID", { maximumFractionDigits: 1 })],
  ];
  for (const [l1, v1, l2, v2] of info) {
    ws.mergeCells(r, 1, r, 2);
    ws.mergeCells(r, 3, r, 5);
    ws.mergeCells(r, 7, r, cols);
    const cells: [number, string, boolean][] = [[1, l1, true], [3, v1, false], [6, l2, true], [7, v2, false]];
    for (const [c, v, isLabel] of cells) {
      const cell = ws.getCell(r, c);
      cell.value = v;
      cell.font = { name: FONT, size: 10, bold: isLabel, color: { argb: isLabel ? GRAY : INK } };
      cell.alignment = { vertical: "middle", horizontal: "left", wrapText: true, indent: 1 };
    }
    for (let c = 1; c <= cols; c++) ws.getCell(r, c).border = BORDER;
    ws.getRow(r).height = String(v1).length > 60 ? 34 : 22;
    r++;
  }
  r++;

  r = drawSection(ws, r, kinds.length > 0 ? `1. Rincian Bahan dan Permintaan ${kinds.map(([, label]) => label).join(" / ")}` : "1. Rincian Bahan", cols);
  r = drawTable(ws, r, {
    head: ["No", "No. PO", "Vendor Tujuan", "Supplier", "Kategori", "Warna", "Roll", "Kg", ...kinds.map(([, label]) => `Total ${label} (kg)`), "Entitas", "Faktur Pajak"],
    body: lines.map((x, i) => [
      i + 1,
      x.po.id,
      vendorOf(x.po),
      x.po.supplier,
      kategoriOf(x.po),
      variant === "internal" && x.lengan ? `${x.warna} · ${x.lengan}` : x.warna,
      x.roll,
      x.kg,
      ...kinds.map(([kind]) => x[kind]),
      x.entitas,
      x.faktur,
    ]),
    foot: ["", "", "", "", "", "TOTAL", totalRoll, totalKg, ...kinds.map(([kind]) => Math.round(lines.reduce((s, x) => s + x[kind], 0) * 1000) / 1000), "", ""],
    numFmt: [undefined, undefined, undefined, undefined, undefined, undefined, "#,##0.0", "#,##0.0", ...kinds.map(() => KG_DASH), undefined],
    align: ["center", "left", "left", "left", "left", "left", "right", "right", ...kinds.map(() => "right" as const), "left", "center"],
  });
  await download(wb, fileName);
}

/** 1 PO Produksi (maklon) = 1 sheet; banyak PO = banyak sheet dalam 1 file. No-op kalau `pos` kosong. */
export async function exportMaklonPoExcel(pos: MaklonPO[], mrpDetails: MrpDetail[], fileName: string, variant: PoExportVariant = "internal", allPos: MaklonPO[] = pos) {
  if (pos.length === 0) return;
  const { wb, logo } = await newWorkbook();
  for (const po of pos) maklonSheet(wb, wb.addWorksheet(sheetName(wb, `PO ${po.id.replace(/^PO-(MKL-)?/, "")}`)), logo, po, mrpDetails, variant, allPos);
  await download(wb, fileName);
}

// ---------------------------------------------------------------------------------------------------------------
// Form Rasio PO Produksi (permintaan vendor 2026-10-09: "export form PO dengan format [tabel MRP] untuk informasi
// rasio, semua informasi ada di situ tanpa buka satu-satu di ERP"). Susunan kolom meniru template MRP: per warna ->
// per lengan -> per size, dengan Total / Total Roll / Rib Total digabung per grup (warna+lengan) dan Kerah/Manset
// per lengan + total per warna. TANPA harga. Kebutuhan roll & rib per item dibagi proporsional dari angka grup/aduan
// (sama dengan pembagian di template): roll per size = qtyRoll aduan x (qty size / qty aduan), rib per size =
// ribKg grup x (qty size / total grup). Kategori diambil per GRUP (parser menyimpan kategori baris pertama grup).
const RASIO_HEAD = [
  "KATEGORI", "WARNA", "ITEM", "JENIS LENGAN DAN UKURAN", "QTY", "TOTAL", "KEBUTUHAN ROLL PER ITEM", "TOTAL ROLL", "ADUAN POLA", "VENDOR",
  "KEBUTUHAN RIB PER ITEM", "RIB TOTAL", "KERAH (PDK)", "MANSET (PDK)", "KERAH (PJG)", "MANSET (PJG)", "KERAH (TOTAL)", "MANSET (TOTAL)",
];
const RASIO_WIDTHS = [14, 22, 30, 24, 8, 9, 14, 10, 12, 16, 14, 10, 11, 11, 11, 11, 12, 12];
const ORANGE = "FFFFC000";
const KIDS_FILL = "FFFFF2CC";
const SUSULAN_FILL = "FFBDD7EE";

/** PO Produksi satu vendor di satu MRP bisa terbit lebih dari sekali (PO awal + PO susulan: warna yang vendor materialnya baru dipilih belakangan dikirim di
 *  pengiriman PO berikutnya, id berakhiran -2, -3, dst). Form Rasio menggabungkan semuanya dalam satu sheet dan menandai baris susulan. Urut dari yang terawal dikirim. */
export function poPartsOfVendor(po: MaklonPO, allPos: MaklonPO[]): MaklonPO[] {
  if (po.isFob) return [po];
  const same = allPos.filter((p) => !p.isFob && p.mrpId === po.mrpId && p.vendorProduksi === po.vendorProduksi);
  if (same.length === 0) same.push(po);
  return same.sort((a, b) => (a.approvalSubmittedAt ?? "").localeCompare(b.approvalSubmittedAt ?? "") || a.id.localeCompare(b.id, "id-ID", { numeric: true }));
}

/** PO mana (indeks di `parts`) yang memuat grup warna·lengan ini: PO yang waktu pengirimannya paling dekat dengan waktu baris material grup itu ditandai terkirim (sentToPoAt). */
function poPartIndexOfGroup(detail: MrpDetail | undefined, parts: MaklonPO[], lenganGroupId: string): number {
  if (parts.length < 2) return 0;
  const sentAt = detail?.materialRows.find((m) => m.lenganGroupId === lenganGroupId)?.sentToPoAt;
  const t = sentAt ? Date.parse(sentAt) : NaN;
  if (!Number.isFinite(t)) return 0;
  let best = 0;
  let bestD = Infinity;
  parts.forEach((p, i) => {
    const pt = p.approvalSubmittedAt ? Date.parse(p.approvalSubmittedAt) : NaN;
    if (!Number.isFinite(pt)) return;
    const d = Math.abs(t - pt);
    if (d < bestD) {
      best = i;
      bestD = d;
    }
  });
  return best;
}

/** Aduan Pola milik SATU PO produksi. Kalau vendor ini hanya punya satu PO di MRP itu: semua Aduan Pola vendor di MRP itu. Kalau ada PO awal + susulan:
 *  hanya warna yang terkirim bersama PO ini (lihat poPartIndexOfGroup). `allPos` = daftar PO di store (tanpa itu, PO dianggap satu-satunya). */
export function aduanRowsOfPo(detail: MrpDetail | undefined, po: MaklonPO, allPos: MaklonPO[] = [po]): AduanPolaRow[] {
  const rows = detail?.aduanRows.filter((a) => a.vendor === po.vendorProduksi) ?? [];
  const parts = poPartsOfVendor(po, allPos);
  if (parts.length < 2) return rows;
  const idx = parts.findIndex((p) => p.id === po.id);
  if (idx < 0) return rows;
  return rows.filter((a) => poPartIndexOfGroup(detail, parts, a.lenganGroupId) === idx);
}

function poPartLabel(parts: MaklonPO[], i: number): string {
  if (i === 0) return "PO awal";
  const at = parts[i].approvalSubmittedAt ? new Date(parts[i].approvalSubmittedAt as string) : null;
  return "SUSULAN " + parts[i].id.replace(/^PO-(MKL-)?/, "") + (at && !Number.isNaN(at.getTime()) ? " (" + formatDate(localDateString(at)) + ")" : "");
}

function poPartsNote(parts: MaklonPO[]): string {
  return "Gabungan " + parts.length + " PO: " + parts.map((p, i) => p.id + (i === 0 ? " (awal)" : " (susulan)")).join(" + ") + ". Baris biru = warna PO susulan.";
}

/** Urutan size dari kecil ke besar: XXS, XS, S, M, L, XL, 2XL, 3XL, 4XL, ... (XXL dibaca 2XL). Size yang tidak dikenal ditaruh paling akhir. */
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

/** Urutan warna di Form Rasio: abjad (A-Z), tanpa membedakan huruf besar/kecil. */
export function compareWarna(a: string, b: string): number {
  return a.localeCompare(b, "id", { numeric: true, sensitivity: "base" });
}

export function rasioSheet(ws: Worksheet, po: MaklonPO, mrpDetails: MrpDetail[], parts: MaklonPO[] = [po], draft = false) {
  const multi = parts.length > 1;
  const L = (n: number) => ws.getColumn(n).letter;
  const headCols = RASIO_HEAD;
  const widthCols = RASIO_WIDTHS;
  // Header (baris 4) dibekukan: topLeftCell/activeCell eksplisit supaya Excel menggambar baris header dengan benar saat digulir.
  ws.views = [{ showGridLines: false, state: "frozen", xSplit: 0, ySplit: 4, topLeftCell: "A5", activeCell: "A5" }];
  ws.pageSetup = { paperSize: 9, orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
  widthCols.forEach((w, i) => (ws.getColumn(i + 1).width = w));
  if (multi) ws.getColumn(headCols.length + 1).width = 26;
  const vendorName = VENDOR_PRODUKSI[po.vendorProduksi]?.name ?? po.vendorProduksi;
  const detail = mrpDetailFor(po.mrpId, mrpDetails);

  ws.mergeCells(1, 1, 1, 8);
  const t = ws.getCell(1, 1);
  t.value = draft ? "DRAFT PLANNING PRODUKSI (PO BELUM DISETUJUI)  |  " + po.mrpId : "FORM RASIO PO PRODUKSI  |  " + parts.map((p) => p.id).join(" + ") + "  |  " + po.mrpId;
  t.font = { name: FONT, size: 13, bold: true, color: { argb: INK } };
  ws.mergeCells(2, 1, 2, 8);
  const sub = ws.getCell(2, 1);
  sub.value = "Vendor: " + vendorName + "   |   Total qty: " + po.qty.toLocaleString("id-ID") + " pcs   |   Tanggal cetak: " + formatDate(localDateString(new Date()));
  sub.font = { name: FONT, size: 10, color: { argb: GRAY } };

  if (multi) {
    ws.mergeCells(3, 1, 3, 12);
    const note = ws.getCell(3, 1);
    note.value = poPartsNote(parts);
    note.font = { name: FONT, size: 10, italic: true, color: { argb: INK } };
  }
  const hr = 4;
  (multi ? [...headCols, "PO"] : headCols).forEach((h, i) => {
    const c = ws.getCell(hr, i + 1);
    c.value = h;
    c.font = { name: FONT, size: 10, bold: true, color: { argb: INK } };
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: ORANGE } };
    c.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
    c.border = BORDER;
  });
  ws.getRow(hr).height = 30;

  const groups = (detail?.lenganGroups ?? []).filter(
    (g) => (g.totalQty > 0 || (detail?.aduanRows ?? []).some((a) => a.lenganGroupId === g.id && a.qty > 0)) && (g.vendorDefault === po.vendorProduksi || (detail?.aduanRows ?? []).some((a) => a.lenganGroupId === g.id && a.vendor === po.vendorProduksi))
  );
  const warnaOrder: string[] = [];
  for (const g of groups) if (!warnaOrder.includes(g.warna)) warnaOrder.push(g.warna);
  // Warna diurutkan abjad (permintaan owner 2026-11-20); di dalam warna: Pendek dulu lalu Panjang, tiap lengan size dari kecil ke besar.
  warnaOrder.sort(compareWarna);

  let r = hr + 1;
  const put = (row: number, col: number, v: string | number | { formula: string; result: number }, o: { align?: "left" | "right" | "center"; fmt?: string; bold?: boolean; fill?: string } = {}) => {
    const c = ws.getCell(row, col);
    c.value = v;
    c.font = { name: FONT, size: 10, bold: o.bold ?? false, color: { argb: INK } };
    c.alignment = { vertical: "middle", horizontal: o.align ?? "left" };
    c.border = BORDER;
    if (o.fmt) c.numFmt = o.fmt;
    if (o.fill) c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: o.fill } };
    return c;
  };
  const merge = (r1: number, r2: number, col: number) => {
    if (r2 > r1) ws.mergeCells(r1, col, r2, col);
  };

  for (const warna of warnaOrder) {
    const warnaStart = r;
    const ofWarna = groups.filter((g) => g.warna === warna).sort((a, b) => (a.lengan === b.lengan ? 0 : a.lengan === "PENDEK" ? -1 : 1));
    let kerahTotal = 0;
    let mansetTotal = 0;
    for (const g of ofWarna) {
      const gStart = r;
      const lenganShort = g.lengan === "PENDEK" ? "PDK" : "PJG";
      const partIdx = poPartIndexOfGroup(detail, parts, g.id);
      // Hanya Aduan Pola milik vendor PO ini: satu warna·lengan bisa dikerjakan beberapa vendor, dan `g.sizes` memuat SEMUA baris Excel grup itu (semua vendor,
      // size yang sama bisa muncul beberapa kali). Qty per size vendor ini diambil dari Aduan Pola-nya sendiri, supaya total sama dengan qty PO (`po.qty`).
      const aduan = (detail?.aduanRows ?? []).filter((a) => a.lenganGroupId === g.id && a.vendor === po.vendorProduksi);
      const sumQty = g.sizes.reduce((s, x) => s + x.qty, 0);
      const vendorQtyBySize = new Map<string, number>();
      for (const a of aduan) for (const x of a.sizes) vendorQtyBySize.set(x.size, (vendorQtyBySize.get(x.size) ?? 0) + x.qty);
      // Grup lama tanpa Aduan Pola sama sekali (vendor default saja): pakai baris grup apa adanya, size kembar dijumlahkan.
      if (aduan.length === 0) for (const x of g.sizes) vendorQtyBySize.set(x.size, (vendorQtyBySize.get(x.size) ?? 0) + x.qty);
      const sizeOrder: string[] = [];
      for (const x of [...g.sizes, ...aduan.flatMap((a) => a.sizes)]) if (!sizeOrder.includes(x.size)) sizeOrder.push(x.size);
      const rows = sizeOrder.map((size) => ({ size, qty: vendorQtyBySize.get(size) ?? 0 })).filter((x) => x.qty > 0).sort((x, y) => compareSize(x.size, y.size));
      let sumRoll = 0;
      let sumRib = 0;
      for (const sz of rows) {
        // Kategori per grup (data lama / grup tanpa kategori memakai kategori MRP-nya).
        const kategori = g.kategori || detail?.mrp.kategori || "—";
        const fill = /KIDS/i.test(kategori) ? KIDS_FILL : undefined;
        const withSize = aduan.filter((a) => a.sizes.some((x) => x.size === sz.size && x.qty > 0));
        const rollPerItem = withSize.reduce((s, a) => {
          const q = a.sizes.find((x) => x.size === sz.size)?.qty ?? 0;
          return s + (a.qty > 0 ? a.qtyRoll * (q / a.qty) : 0);
        }, 0);
        const ribPerItem = sumQty > 0 ? g.ribKg * (sz.qty / sumQty) : 0;
        put(r, 1, kategori, { fill });
        put(r, 2, g.warna, { fill });
        put(r, 3, g.warna + " " + lenganShort + " " + sz.size, { fill });
        put(r, 4, g.lengan + " " + sz.size, { fill });
        put(r, 5, sz.qty, { align: "right", fmt: "#,##0", fill });
        put(r, 7, rollPerItem, { align: "right", fmt: "0.00", fill });
        put(r, 9, withSize.length > 0 ? withSize.map((a) => a.kode).join(", ") : "-", { align: "center", fill });
        put(r, 10, vendorName, { fill });
        put(r, 11, ribPerItem, { align: "right", fmt: "0.00", fill });
        if (multi) put(r, headCols.length + 1, poPartLabel(parts, partIdx), { align: "center", bold: partIdx > 0, fill: partIdx > 0 ? SUSULAN_FILL : undefined });
        sumRoll += rollPerItem;
        sumRib += ribPerItem;
        r++;
      }
      if (rows.length === 0) continue;
      const gEnd = r - 1;
      // Total, Total Roll, dan Rib Total berupa RUMUS (jumlah baris di atasnya), bukan angka mati -- ikut berubah kalau diedit.
      put(gStart, 6, { formula: `SUM(E${gStart}:E${gEnd})`, result: rows.reduce((t, x) => t + x.qty, 0) }, { align: "center", fmt: "#,##0", bold: true });
      put(gStart, 8, { formula: `SUM(${L(7)}${gStart}:${L(7)}${gEnd})`, result: sumRoll }, { align: "center", fmt: "0.00", bold: true });
      put(gStart, 12, { formula: `SUM(${L(11)}${gStart}:${L(11)}${gEnd})`, result: sumRib }, { align: "center", fmt: "0.00", bold: true });
      for (const col of [6, 8, 12]) merge(gStart, gEnd, col);
      const kc = g.lengan === "PENDEK" ? [13, 14] : [15, 16];
      // Kerah/manset grup dibagi menurut porsi vendor ini (sama seperti rib per item).
      const share = sumQty > 0 ? Math.min(1, rows.reduce((t, x) => t + x.qty, 0) / sumQty) : 1;
      const kerahShare = (g.kerahKg || 0) * share;
      const mansetShare = (g.mansetKg || 0) * share;
      put(gStart, kc[0], kerahShare || "", { align: "center", fmt: "0.00" });
      put(gStart, kc[1], mansetShare || "", { align: "center", fmt: "0.00" });
      for (const col of [13, 14, 15, 16]) {
        for (let rr = gStart; rr <= gEnd; rr++) if (!ws.getCell(rr, col).border?.top) put(rr, col, "", {});
        merge(gStart, gEnd, col);
      }
      kerahTotal += kerahShare;
      mansetTotal += mansetShare;
    }
    const warnaEnd = r - 1;
    put(warnaStart, 17, { formula: `SUM(${L(13)}${warnaStart}:${L(13)}${warnaEnd},${L(15)}${warnaStart}:${L(15)}${warnaEnd})`, result: kerahTotal }, { align: "center", fmt: "0.00" });
    put(warnaStart, 18, { formula: `SUM(${L(14)}${warnaStart}:${L(14)}${warnaEnd},${L(16)}${warnaStart}:${L(16)}${warnaEnd})`, result: mansetTotal }, { align: "center", fmt: "0.00" });
    for (const col of [17, 18]) {
      for (let rr = warnaStart; rr <= warnaEnd; rr++) if (rr !== warnaStart) put(rr, col, "", {});
      merge(warnaStart, warnaEnd, col);
    }
  }
  if (warnaOrder.length === 0) {
    const c = ws.getCell(hr + 1, 1);
    c.value = "Tidak ada rincian MRP untuk vendor ini.";
    c.font = { name: FONT, size: 10, italic: true, color: { argb: GRAY } };
  }
}

/** Sheet detail Aduan Pola vendor PO ini: satu baris per Aduan Pola (kode pola) dengan jumlah roll, qty per size (total), dan rasio per roll (pcs per size per 1 roll). */
function aduanSheet(ws: Worksheet, po: MaklonPO, mrpDetails: MrpDetail[], parts: MaklonPO[] = [po], draft = false) {
  const multi = parts.length > 1;
  const vendorName = VENDOR_PRODUKSI[po.vendorProduksi]?.name ?? po.vendorProduksi;
  const detail = mrpDetailFor(po.mrpId, mrpDetails);
  const rows = (detail?.aduanRows ?? []).filter((a) => a.vendor === po.vendorProduksi);
  const sizeSet = new Set<string>();
  for (const a of rows) for (const x of a.sizes) if (x.qty > 0) sizeSet.add(x.size);
  // Kecil ke besar, termasuk XS (dulu XS dan 4XL jatuh ke paling akhir karena tidak ada di SIZE_ORDER).
  const sizes = [...sizeSet].sort(compareSize);
  const nSize = sizes.length;
  // Kolom: No, Warna, Lengan, Kode Aduan Pola, Roll, [PO kalau gabungan], [size...] Total Qty, [size per roll...], Pcs/Roll
  const fixed = multi ? 6 : 5;
  const totalCol = fixed + nSize + 1;
  const perRollStart = totalCol + 1;
  const lastCol = perRollStart + nSize;
  ws.views = [{ showGridLines: false, state: "frozen", xSplit: 0, ySplit: 5, topLeftCell: "A6", activeCell: "A6" }];
  ws.pageSetup = { paperSize: 9, orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
  (multi ? [5, 22, 10, 16, 8, 24] : [5, 22, 10, 16, 8]).forEach((w, i) => (ws.getColumn(i + 1).width = w));
  for (let c = fixed + 1; c <= lastCol; c++) ws.getColumn(c).width = c === totalCol || c === lastCol ? 11 : 9;

  ws.mergeCells(1, 1, 1, 8);
  const t = ws.getCell(1, 1);
  t.value = "DETAIL ADUAN POLA PER ROLL  |  " + (draft ? "DRAFT PLANNING" : parts.map((p) => p.id).join(" + ")) + "  |  " + po.mrpId;
  t.font = { name: FONT, size: 13, bold: true, color: { argb: INK } };
  ws.mergeCells(2, 1, 2, 8);
  const sub = ws.getCell(2, 1);
  sub.value = "Vendor: " + vendorName + "   |   Tanggal cetak: " + formatDate(localDateString(new Date()));
  sub.font = { name: FONT, size: 10, color: { argb: GRAY } };

  const head = (row: number, col: number, v: string, fill = ORANGE) => {
    const c = ws.getCell(row, col);
    c.value = v;
    c.font = { name: FONT, size: 10, bold: true, color: { argb: INK } };
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: fill } };
    c.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
    c.border = BORDER;
  };
  // Baris 4 = judul kelompok kolom, baris 5 = judul kolom.
  (multi ? ["NO", "WARNA", "LENGAN", "KODE ADUAN POLA", "ROLL", "PO"] : ["NO", "WARNA", "LENGAN", "KODE ADUAN POLA", "ROLL"]).forEach((h, i) => {
    head(4, i + 1, h);
    head(5, i + 1, "");
    ws.mergeCells(4, i + 1, 5, i + 1);
  });
  head(4, fixed + 1, "QTY PER SIZE (TOTAL)");
  for (let c = fixed + 2; c <= totalCol; c++) head(4, c, "");
  ws.mergeCells(4, fixed + 1, 4, totalCol);
  sizes.forEach((s, i) => head(5, fixed + 1 + i, s));
  head(5, totalCol, "TOTAL");
  head(4, perRollStart, "RASIO PER 1 ROLL (PCS)", "FFBDD7EE");
  for (let c = perRollStart + 1; c <= lastCol; c++) head(4, c, "", "FFBDD7EE");
  ws.mergeCells(4, perRollStart, 4, lastCol);
  sizes.forEach((s, i) => head(5, perRollStart + i, s, "FFBDD7EE"));
  head(5, lastCol, "PCS/ROLL", "FFBDD7EE");
  ws.getRow(4).height = 20;
  ws.getRow(5).height = 20;

  const put = (row: number, col: number, v: string | number | { formula: string; result: number }, o: { align?: "left" | "right" | "center"; fmt?: string; bold?: boolean } = {}) => {
    const c = ws.getCell(row, col);
    c.value = v;
    c.font = { name: FONT, size: 10, bold: o.bold ?? false, color: { argb: INK } };
    c.alignment = { vertical: "middle", horizontal: o.align ?? "left" };
    c.border = BORDER;
    if (o.fmt) c.numFmt = o.fmt;
    return c;
  };

  const ordered = [...rows].sort((a, b) => (a.warna === b.warna ? (a.lengan === b.lengan ? a.kode.localeCompare(b.kode) : a.lengan === "PENDEK" ? -1 : 1) : compareWarna(a.warna, b.warna)));
  let r = 6;
  ordered.forEach((a, idx) => {
    put(r, 1, idx + 1, { align: "center" });
    put(r, 2, a.warna);
    put(r, 3, a.lengan === "PENDEK" ? "Pendek" : "Panjang", { align: "center" });
    put(r, 4, a.kode, { align: "center" });
    put(r, 5, a.qtyRoll, { align: "right", fmt: "General" });
    if (multi) {
      const pi = poPartIndexOfGroup(detail, parts, a.lenganGroupId);
      const c = put(r, 6, poPartLabel(parts, pi), { align: "center", bold: pi > 0 });
      if (pi > 0) c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: SUSULAN_FILL } };
    }
    const total = sizes.reduce((s, sz) => s + (a.sizes.filter((x) => x.size === sz).reduce((q, x) => q + x.qty, 0)), 0);
    sizes.forEach((sz, i) => {
      const q = a.sizes.filter((x) => x.size === sz).reduce((s, x) => s + x.qty, 0);
      put(r, fixed + 1 + i, q || "", { align: "right", fmt: "#,##0" });
      // Rasio per roll = qty size / jumlah roll Aduan Pola itu (pola yang sama dipotong tiap roll).
      put(r, perRollStart + i, q && a.qtyRoll > 0 ? q / a.qtyRoll : "", { align: "right", fmt: "#,##0" });
    });
    const first = ws.getCell(r, fixed + 1).address.replace(/\d+/, "");
    const lastSz = ws.getCell(r, fixed + nSize).address.replace(/\d+/, "");
    put(r, totalCol, nSize > 0 ? { formula: `SUM(${first}${r}:${lastSz}${r})`, result: total } : total, { align: "right", fmt: "#,##0", bold: true });
    put(r, lastCol, a.qtyRoll > 0 ? total / a.qtyRoll : "", { align: "right", fmt: "#,##0", bold: true });
    r++;
  });
  if (ordered.length === 0) {
    const c = ws.getCell(6, 1);
    c.value = "Tidak ada Aduan Pola untuk vendor ini.";
    c.font = { name: FONT, size: 10, italic: true, color: { argb: GRAY } };
    return;
  }
  // Baris total: roll dan qty per size dijumlahkan (rasio per roll tidak dijumlahkan).
  put(r, 1, "", {});
  put(r, 2, "TOTAL", { bold: true });
  put(r, 3, "", {});
  put(r, 4, "", {});
  if (multi) put(r, 6, "", {});
  const colLetter = (c: number) => ws.getCell(1, c).address.replace(/\d+/, "");
  const sumCol = (c: number, fmt: string, result: number) =>
    put(r, c, { formula: `SUM(${colLetter(c)}6:${colLetter(c)}${r - 1})`, result }, { align: "right", fmt, bold: true });
  const sizeTotal = (sz: string) => ordered.reduce((s, a) => s + a.sizes.filter((x) => x.size === sz).reduce((q, x) => q + x.qty, 0), 0);
  sumCol(5, "General", ordered.reduce((s, a) => s + a.qtyRoll, 0));
  sizes.forEach((sz, i) => sumCol(fixed + 1 + i, "#,##0", sizeTotal(sz)));
  sumCol(totalCol, "#,##0", sizes.reduce((s, sz) => s + sizeTotal(sz), 0));
  for (let c = perRollStart; c <= lastCol; c++) put(r, c, "", {});
}

/** Data roll untuk sheet "Roll" di Form Rasio: invoice material (bruto, penerimaan) dan batch produksi (resting, cutting). */
export type RasioRollData = { invoices: RawMaterialInvoice[]; batches: ProductionBatch[] };

export type RasioRollRow = {
  warna: string;
  lengan: string;
  invoiceNo: string;
  supplier: string;
  codeRoll: string;
  brutoKg: number;
  nettoKg: number | null;
  diterima: boolean;
  tglTerima: string | null;
  statusProduksi: string;
  /** Kode aduan pola: hanya terisi kalau roll sudah di-Resting (kode aduan dipilih vendor saat Resting, roll boleh dipilih bebas dari warna itu). */
  kodeAduan: string;
  hasilCutting: number | null;
  catatan: string;
};

/** Satu baris per roll kain di invoice material vendor+MRP PO ini: bruto, sudah/belum diterima, status produksi, dan (kalau sudah Resting) kode aduannya.
 *  Target potong di Form Rasio tetap target PPIC; target dari bruto roll hanya dihitung di menu Cutting ERP (keputusan owner 2026-11-29). */
export function buildRasioRollRows(po: MaklonPO, mrpDetails: MrpDetail[], data: RasioRollData): RasioRollRow[] {
  const detail = mrpDetailFor(po.mrpId, mrpDetails);
  const aduanRows = detail?.aduanRows ?? [];
  const out: RasioRollRow[] = [];
  for (const inv of data.invoices) {
    if (inv.mrpId !== po.mrpId || inv.destinationVendor !== po.vendorProduksi) continue;
    for (const c of inv.colorEntries) {
      const key = c.warna + "|" + c.lengan;
      c.rolls.forEach((gross, idx) => {
        const arrival = inv.rollArrivals?.[key]?.[idx] ?? null;
        const receipt = inv.rollReceipts?.[key]?.[idx] ?? null;
        const codeRoll = arrival?.codeRoll || receipt?.codeRoll || c.codeRolls?.[idx] || "";
        const batch = codeRoll
          ? data.batches.find((b) => b.mrpId === po.mrpId && b.vendorProduksi === po.vendorProduksi && b.warna === c.warna && b.codeRoll === codeRoll)
          : undefined;
        const tglRaw = arrival?.arrivedAt ?? receipt?.receivedAt ?? null;
        const tglDate = tglRaw ? new Date(tglRaw) : null;
        out.push({
          warna: c.warna,
          lengan: c.lengan,
          invoiceNo: inv.noInvoiceVendor || inv.id,
          supplier: inv.supplier,
          codeRoll,
          brutoKg: gross,
          nettoKg: receipt?.netKg ?? null,
          diterima: !!(arrival || receipt),
          tglTerima: tglDate && !Number.isNaN(tglDate.getTime()) ? formatDate(localDateString(tglDate)) : null,
          statusProduksi: batch ? (batch.closedAt ? "Roll ditutup" : batch.cuttingAt ? "Sudah cutting" : "Resting") : "Belum resting",
          kodeAduan: batch ? (aduanRows.find((a) => a.id === batch.aduanRowId)?.kode ?? batch.kode ?? "") : "",
          hasilCutting: batch?.cuttingAt && batch.sizeQty ? Object.values(batch.sizeQty).reduce((a, q) => a + q, 0) : null,
          catatan: batch ? "Sudah dipasang ke aduan saat Resting" : "",
        });
      });
    }
  }
  return out.sort(
    (a, b) =>
      compareWarna(a.warna, b.warna) ||
      (a.lengan === b.lengan ? 0 : a.lengan === "PENDEK" ? -1 : 1) ||
      a.invoiceNo.localeCompare(b.invoiceNo, "id", { numeric: true }) ||
      a.codeRoll.localeCompare(b.codeRoll, "id", { numeric: true })
  );
}

/** Sheet "Roll": daftar roll di invoice material dengan bruto, status terima, status produksi, dan kode aduan (kalau sudah Resting). Tanpa target. */
function rollSheet(ws: Worksheet, po: MaklonPO, rows: RasioRollRow[], parts: MaklonPO[]) {
  const vendorName = VENDOR_PRODUKSI[po.vendorProduksi]?.name ?? po.vendorProduksi;
  const HEAD = ["NO", "WARNA", "LENGAN", "INVOICE SUPPLIER", "CODE ROLL", "BRUTO (KG)", "NETTO (KG)", "STATUS TERIMA", "TGL TERIMA", "STATUS PRODUKSI", "KODE ADUAN", "HASIL CUTTING (PCS)", "CATATAN"];
  [5, 22, 10, 18, 16, 11, 11, 16, 13, 16, 14, 14, 40].forEach((w, i) => (ws.getColumn(i + 1).width = w));
  ws.views = [{ showGridLines: false, state: "frozen", xSplit: 0, ySplit: 5, topLeftCell: "A6", activeCell: "A6" }];
  ws.pageSetup = { paperSize: 9, orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 };

  ws.mergeCells(1, 1, 1, 8);
  const t = ws.getCell(1, 1);
  t.value = "DETAIL ROLL (BRUTO DAN PENERIMAAN)  |  " + parts.map((p) => p.id).join(" + ") + "  |  " + po.mrpId;
  t.font = { name: FONT, size: 13, bold: true, color: { argb: INK } };
  ws.mergeCells(2, 1, 2, 12);
  const sub = ws.getCell(2, 1);
  sub.value = "Vendor: " + vendorName + "   |   Tanggal cetak: " + formatDate(localDateString(new Date()));
  sub.font = { name: FONT, size: 10, color: { argb: GRAY } };
  const diterima = rows.filter((r) => r.diterima).length;
  const resting = rows.filter((r) => r.statusProduksi !== "Belum resting").length;
  ws.mergeCells(3, 1, 3, 12);
  const sum = ws.getCell(3, 1);
  sum.value = `Roll di invoice: ${rows.length}   |   Sudah diterima vendor: ${diterima}   |   Belum diterima: ${rows.length - diterima}   |   Sudah resting: ${resting}`;
  sum.font = { name: FONT, size: 10, bold: true, color: { argb: INK } };
  ws.mergeCells(4, 1, 4, 13);
  const note = ws.getCell(4, 1);
  note.value = "Kode aduan dipilih saat Resting; roll boleh dipilih bebas dari warna yang sama. Target potong mengikuti rencana PPIC (sheet Rasio); target dari bruto roll yang dipilih ditampilkan di menu Cutting ERP.";
  note.font = { name: FONT, size: 9.5, italic: true, color: { argb: GRAY } };

  HEAD.forEach((h, i) => {
    const c = ws.getCell(5, i + 1);
    c.value = h;
    c.font = { name: FONT, size: 10, bold: true, color: { argb: INK } };
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: ORANGE } };
    c.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
    c.border = BORDER;
  });
  ws.getRow(5).height = 30;

  if (rows.length === 0) {
    const c = ws.getCell(6, 1);
    c.value = "Belum ada roll di invoice material untuk vendor ini.";
    c.font = { name: FONT, size: 10, italic: true, color: { argb: GRAY } };
    return;
  }
  const put = (r: number, col: number, v: string | number | { formula: string; result?: number } | null, o: { align?: "left" | "right" | "center"; fmt?: string; bold?: boolean; fill?: string } = {}) => {
    const c = ws.getCell(r, col);
    c.value = v === null ? "" : v;
    c.font = { name: FONT, size: 10, bold: o.bold ?? false, color: { argb: INK } };
    c.alignment = { vertical: "middle", horizontal: o.align ?? "left", wrapText: col === 13 };
    c.border = BORDER;
    if (o.fmt) c.numFmt = o.fmt;
    if (o.fill) c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: o.fill } };
  };
  const GREEN = "FFE2F0D9";
  const RED = "FFFCE4D6";
  rows.forEach((x, i) => {
    const r = 6 + i;
    put(r, 1, i + 1, { align: "center" });
    put(r, 2, x.warna);
    put(r, 3, x.lengan === "PENDEK" ? "Pendek" : "Panjang", { align: "center" });
    put(r, 4, x.invoiceNo);
    put(r, 5, x.codeRoll || "—", { align: "center" });
    put(r, 6, x.brutoKg, { align: "right", fmt: "0.00" });
    put(r, 7, x.nettoKg, { align: "right", fmt: "0.00" });
    put(r, 8, x.diterima ? "Sudah diterima" : "Belum diterima", { align: "center", bold: true, fill: x.diterima ? GREEN : RED });
    put(r, 9, x.tglTerima, { align: "center" });
    put(r, 10, x.statusProduksi, { align: "center" });
    put(r, 11, x.kodeAduan || "—", { align: "center" });
    put(r, 12, x.hasilCutting, { align: "right", fmt: "#,##0" });
    put(r, 13, x.catatan);
  });
  const last = 5 + rows.length;
  const tr = last + 1;
  put(tr, 1, "", {});
  put(tr, 2, "TOTAL (mengikuti filter)", { bold: true });
  for (let c = 3; c <= 13; c++) put(tr, c, "", {});
  const st = (col: string, c: number, fmt: string, result: number) => put(tr, c, { formula: `SUBTOTAL(109,${col}6:${col}${last})`, result }, { align: "right", fmt, bold: true });
  st("F", 6, "0.00", rows.reduce((a, x) => a + x.brutoKg, 0));
  st("L", 12, "#,##0", rows.reduce((a, x) => a + (x.hasilCutting ?? 0), 0));
  ws.autoFilter = { from: { row: 5, column: 1 }, to: { row: last, column: 13 } };
}

/** Form Rasio PO Produksi: 1 PO = 2 sheet (rasio + detail Aduan Pola per roll, landscape), banyak PO = banyak sheet dalam 1 file. Dengan `rollData`, ditambah sheet "Roll"
 *  (bruto, sudah/belum diterima, status produksi, kode aduan setelah Resting). Target potong di sheet Rasio/Aduan tetap rencana PPIC; target dari bruto hanya di menu Cutting ERP. No-op kalau `pos` kosong. */
export async function exportMaklonPoRasioExcel(pos: MaklonPO[], mrpDetails: MrpDetail[], fileName: string, allPos: MaklonPO[] = pos, rollData?: RasioRollData, draft = false) {
  if (pos.length === 0) return;
  const { wb } = await newWorkbook();
  // PO awal + PO susulan vendor yang sama di MRP yang sama digabung jadi satu sheet (baris susulan ditandai).
  const done = new Set<string>();
  for (const picked of pos) {
    const parts = poPartsOfVendor(picked, allPos);
    if (parts.some((p) => done.has(p.id))) continue;
    for (const p of parts) done.add(p.id);
    const po: MaklonPO = parts.length > 1 ? { ...parts[0], qty: parts.reduce((s, p) => s + p.qty, 0), amount: parts.reduce((s, p) => s + p.amount, 0) } : parts[0];
    const tag = po.id.replace(/^PO-(MKL-)?/, "");
    rasioSheet(wb.addWorksheet(sheetName(wb, "Rasio " + tag)), po, mrpDetails, parts, draft);
    aduanSheet(wb.addWorksheet(sheetName(wb, "Aduan " + tag)), po, mrpDetails, parts, draft);
    if (rollData && !po.isFob) rollSheet(wb.addWorksheet(sheetName(wb, "Roll " + tag)), po, buildRasioRollRows(po, mrpDetails, rollData), parts);
  }
  await download(wb, fileName);
}

type ExcelJS_Buffer = Parameters<Workbook["addImage"]>[0]["buffer"];
