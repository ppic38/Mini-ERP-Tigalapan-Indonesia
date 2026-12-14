import type { CellFormulaValue, DataValidation, Workbook, Worksheet } from "exceljs";
import { targetSizesForBatch } from "./derive";
import { estimateRollTarget } from "./rollTarget";
import {
  PENERIMAAN_HEADERS,
  PRODUKSI_HEADERS,
  REJECT_HEADERS,
  RESTING_HEADERS,
  REWORK_HEADERS,
  SHEET_TAB_PENERIMAAN,
  SHEET_TAB_PRODUKSI,
  SHEET_TAB_REJECT,
  SHEET_TAB_RESTING,
  SHEET_TAB_REWORK,
  SHEET_TZ_OFFSET_MIN,
} from "./vendorSheet";
import type { AduanPolaRow, ProductionBatch, ProductionGroupMeta, ProductionResult, RawMaterialInvoice } from "./types";

// Template spreadsheet sinkron vendor (owner 2026-11-16/17, khusus BAYU): satu file per MRP. Tab "Penerimaan" (pengganti Good Receive, satu baris per roll invoice supplier), "Resting"
// (satu baris per roll yang kode rollnya sudah diketahui), "Produksi" (satu baris per roll x size dengan target), "Reject" (klasifikasi per warna·lengan), "Rework" (yang sudah tercatat),
// dan "Petunjuk". Terisi dengan keadaan ERP saat ini; vendor/sistemnya mengisi kolom kuning, lalu mempublikasikan spreadsheet ke web dan menempelkan tautannya di portal.
// Pembacaan memakai JUDUL KOLOM (lib/mrp/vendorSheet.ts), jadi judulnya tidak boleh diubah. Pengiriman dan pengajuan invoice tetap di ERP.

const SIZE_ORDER = ["XXS", "XS", "S", "M", "L", "XL", "2XL", "3XL", "4XL", "5XL", "6XL"];
const sizeRank = (s: string) => {
  const i = SIZE_ORDER.indexOf(s.toUpperCase());
  return i === -1 ? 999 : i;
};
const lenganLabel = (l: string) => (l === "PENDEK" ? "Pendek" : "Panjang");
const HEAD_BG = "FF2563EB";
const INPUT_BG = "FFFFF7D6";
const GREY_BG = "FFE5E7EB";
/** Jam dinding WIB (UTC+7) sebagai Date berkomponen-UTC, supaya Excel menampilkan jam WIB; pembacaan di ERP mengembalikannya ke WIB (lihat SHEET_TZ_OFFSET_MIN di vendorSheet.ts). */
const wibWall = (iso: string) => new Date(Date.parse(iso) + SHEET_TZ_OFFSET_MIN * 60000);
const FMT_DT = "yyyy-mm-dd hh:mm";
const FMT_D = "yyyy-mm-dd";

export type VendorSheetTemplateInput = {
  mrpId: string;
  vendorId: string;
  batches: ProductionBatch[];
  aduanRows: AduanPolaRow[];
  metas: ProductionGroupMeta[];
  results: ProductionResult[];
  invoices: RawMaterialInvoice[];
  /** Kategori per kelompok lengan (id kelompok -> kategori, dari detail MRP). Menentukan apakah target roll dihitung dari bruto (lib/mrp/rollTarget.ts). */
  kategoriByGroup?: Record<string, string>;
};

type RollInfo = {
  invoiceId: string;
  supplier: string;
  warna: string;
  lengan: string;
  rollIndex: number;
  grossKg: number;
  code: string;
  arrivedAt?: string;
  netKg?: number;
};

export async function buildVendorSheetTemplate(input: VendorSheetTemplateInput): Promise<Workbook> {
  const ExcelJS = (await import("exceljs")).default;
  const wb: Workbook = new ExcelJS.Workbook();
  wb.creator = "Mini ERP Tigalapan";
  wb.created = new Date();

  const head = (ws: Worksheet, headers: string[], inputCols: number[], widths: number[]) => {
    ws.columns = widths.map((w) => ({ width: w }));
    const row = ws.getRow(1);
    headers.forEach((h, i) => {
      const c = row.getCell(i + 1);
      c.value = h;
      c.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
      c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: inputCols.includes(i + 1) ? "FFB45309" : HEAD_BG } };
      c.alignment = { vertical: "middle", horizontal: "left" };
    });
    row.height = 22;
    ws.views = [{ state: "frozen", ySplit: 1 }];
  };
  const shadeInputs = (ws: Worksheet, rowNo: number, cols: number[]) => {
    for (const c of cols) ws.getRow(rowNo).getCell(c).fill = { type: "pattern", pattern: "solid", fgColor: { argb: INPUT_BG } };
  };
  const put = (ws: Worksheet, rowNo: number, values: (string | number | Date | null)[]) => {
    values.forEach((v, i) => {
      if (v !== null && v !== "") ws.getRow(rowNo).getCell(i + 1).value = v as string | number | Date;
    });
  };

  /** Catatan kecil (muncul saat kursor di judul kolom) berisi format isian. Judul kolom sendiri TIDAK diubah (dipakai pembacaan). */
  const noteHeader = (ws: Worksheet, col: number, text: string) => {
    ws.getRow(1).getCell(col).note = text;
  };
  /** Contoh pengisian di baris 1, DI KANAN kolom data (kolom ber-judul tak dikenal diabaikan pembacaan, dan baris 1 bukan baris data), jadi aman. */
  const exampleCell = (ws: Worksheet, col: number, text: string) => {
    const c = ws.getRow(1).getCell(col);
    c.value = text;
    c.font = { name: "Calibri", size: 10, italic: true, color: { argb: "FF92400E" } };
    c.alignment = { vertical: "middle", horizontal: "left", wrapText: false };
  };
  /** Kolom isian berlatar abu-abu selama kolom B (Code Roll) kosong = roll belum diterima. */
  const greyUnreceived = (ws: Worksheet, ref: string) => {
    ws.addConditionalFormatting({
      ref,
      rules: [{ type: "expression", priority: 1, formulae: ['$B2=""'], style: { fill: { type: "pattern", pattern: "solid", bgColor: { argb: GREY_BG } } } }],
    });
  };
  /** Validasi isian bergaya PERINGATAN (tidak memblokir tulisan dari sistem vendor): petunjuk muncul saat sel dipilih, peringatan saat format salah. */
  const validate = (ws: Worksheet, ref: string, v: { type: DataValidation["type"]; operator?: DataValidation["operator"]; formulae: unknown[]; title: string; prompt: string; error: string }) => {
    (ws as unknown as { dataValidations: { add: (address: string, model: DataValidation) => void } }).dataValidations.add(ref, {
      type: v.type,
      operator: v.operator,
      formulae: v.formulae,
      allowBlank: true,
      showInputMessage: true,
      promptTitle: v.title,
      prompt: v.prompt,
      showErrorMessage: true,
      errorStyle: "warning",
      errorTitle: "Format isian",
      error: v.error,
    });
  };

  const batches = input.batches.filter((b) => b.mrpId === input.mrpId && b.vendorProduksi === input.vendorId && b.codeRoll);
  const batchByCode = new Map(batches.map((b) => [(b.codeRoll ?? "").toUpperCase(), b]));

  // Semua roll invoice material MRP ini yang tujuannya vendor ini (urut invoice, warna, lengan, roll).
  const rolls: RollInfo[] = [];
  for (const inv of input.invoices) {
    if (inv.mrpId !== input.mrpId || inv.destinationVendor !== input.vendorId) continue;
    for (const entry of inv.colorEntries) {
      const key = `${entry.warna}|${entry.lengan}`;
      const arrivals = inv.rollArrivals[key] ?? [];
      const receipts = inv.rollReceipts[key] ?? [];
      entry.rolls.forEach((gross, i) => {
        const arrival = arrivals[i] ?? null;
        const receipt = receipts[i] ?? null;
        rolls.push({
          invoiceId: inv.id,
          supplier: inv.supplier,
          warna: entry.warna,
          lengan: entry.lengan,
          rollIndex: i,
          grossKg: gross,
          code: receipt?.codeRoll ?? arrival?.codeRoll ?? entry.codeRolls?.[i] ?? "",
          arrivedAt: arrival?.arrivedAt,
          netKg: receipt?.netKg,
        });
      });
    }
  }
  rolls.sort((a, b) => a.invoiceId.localeCompare(b.invoiceId, "id-ID", { numeric: true }) || a.warna.localeCompare(b.warna, "id-ID") || a.lengan.localeCompare(b.lengan) || a.rollIndex - b.rollIndex);

  // ---------- Penerimaan ----------
  const pen = wb.addWorksheet(SHEET_TAB_PENERIMAAN);
  head(pen, PENERIMAAN_HEADERS, [8, 9], [10, 20, 18, 24, 10, 8, 16, 18, 14, 3, 120]);
  let r = 2;
  for (const x of rolls) {
    put(pen, r, [input.mrpId, x.invoiceId, x.supplier, x.warna, lenganLabel(x.lengan), x.rollIndex + 1, x.grossKg, x.code, x.arrivedAt ? wibWall(x.arrivedAt) : null]);
    shadeInputs(pen, r, [8, 9]);
    pen.getRow(r).getCell(9).numFmt = FMT_D;
    r++;
  }
  if (r > 2) pen.autoFilter = { from: { row: 1, column: 1 }, to: { row: r - 1, column: PENERIMAAN_HEADERS.length } };
  const penLast = Math.max(r - 1, 2);
  noteHeader(pen, 8, "Code roll pada label roll fisik: 1 huruf + 8-12 angka. Contoh: R2611101758.");
  noteHeader(pen, 9, "Tanggal roll diterima. Contoh: 2026-12-07. Tab Resting dan Produksi terisi otomatis setelah Code Roll DAN Tgl Terima keduanya diisi.");
  validate(pen, `H2:H${penLast}`, { type: "custom", formulae: ['OR(H2="",AND(LEN(H2)>=9,LEN(H2)<=13))'], title: "Code Roll", prompt: "1 huruf + 8-12 angka. Contoh: R2611101758", error: "Format code roll: 1 huruf + 8-12 angka, mis. R2611101758." });
  exampleCell(pen, 11, "CONTOH PENGISIAN (bukan data) — Code Roll: R2611101758 (1 huruf + 8-12 angka) | Tgl Terima: 2026-12-07. Setelah keduanya terisi, roll itu muncul otomatis di tab Resting dan Produksi.");

  // ---------- Resting: satu baris per roll, SEJAJAR dengan tab Penerimaan ----------
  // Baris ke-N di Resting dan Produksi mengacu ke baris ke-N di Penerimaan lewat rumus (owner 2026-12-07): begitu sebuah roll punya Code Roll DAN Tgl Terima di Penerimaan,
  // Code Roll, Warna, Lengan (dan Size, Target di Produksi) muncul sendiri di tab-tab lain. Roll yang belum diterima = baris kosong berlatar abu-abu. Roll yang sudah punya
  // batch di ERP (sudah di-Resting) ditulis sebagai nilai tetap seperti sebelumnya.
  const mrp = input.mrpId;
  const recvCond = (n: number) => `AND(${SHEET_TAB_PENERIMAAN}!$H${n}<>"",${SHEET_TAB_PENERIMAAN}!$I${n}<>"")`;
  const fx = (formula: string, result: string | number) => ({ formula, result }) as CellFormulaValue;
  /** Isi A (No MRP), B (Code Roll), C (Warna), D (Lengan) sebuah baris dengan rumus yang mengikuti baris Penerimaan ke-n. */
  const linkRoll = (ws: Worksheet, rowNo: number, n: number, x: RollInfo, ok: boolean) => {
    const row = ws.getRow(rowNo);
    row.getCell(2).value = fx(`IF(${recvCond(n)},${SHEET_TAB_PENERIMAAN}!$H${n},"")`, ok ? x.code : "");
    row.getCell(1).value = fx(`IF($B${rowNo}="","",${SHEET_TAB_PENERIMAAN}!$A${n})`, ok ? mrp : "");
    row.getCell(3).value = fx(`IF($B${rowNo}="","",${SHEET_TAB_PENERIMAAN}!$D${n})`, ok ? x.warna : "");
    row.getCell(4).value = fx(`IF($B${rowNo}="","",${SHEET_TAB_PENERIMAAN}!$E${n})`, ok ? lenganLabel(x.lengan) : "");
  };

  const rest = wb.addWorksheet(SHEET_TAB_RESTING);
  head(rest, RESTING_HEADERS, [6, 7, 8, 9], [10, 18, 24, 10, 16, 16, 10, 14, 18, 12, 3, 120]);
  rolls.forEach((x, i) => {
    const n = i + 2;
    const b = x.code ? batchByCode.get(x.code.toUpperCase()) : undefined;
    if (b) {
      put(rest, n, [mrp, x.code, x.warna, lenganLabel(b.lengan), x.grossKg, x.netKg ?? null, b.gramasi ?? null, b.setting ?? null, b.restingAt ? wibWall(b.restingAt) : null, b.kode ?? null]);
    } else {
      const ok = !!x.code && !!x.arrivedAt;
      linkRoll(rest, n, n, x, ok);
      rest.getRow(n).getCell(5).value = fx(`IF($B${n}="","",${SHEET_TAB_PENERIMAAN}!$G${n})`, ok ? x.grossKg : "");
      if (ok && x.netKg != null) rest.getRow(n).getCell(6).value = x.netKg;
    }
    shadeInputs(rest, n, [6, 7, 8, 9]);
    rest.getRow(n).getCell(9).numFmt = FMT_DT;
  });
  const restLast = Math.max(rolls.length + 1, 2);
  if (rolls.length > 0) rest.autoFilter = { from: { row: 1, column: 1 }, to: { row: restLast, column: RESTING_HEADERS.length } };
  greyUnreceived(rest, `F2:I${restLast}`);
  noteHeader(rest, 2, "Terisi otomatis dari tab Penerimaan begitu roll itu punya Code Roll DAN Tgl Terima. Jangan diketik di sini.");
  noteHeader(rest, 4, "Lengan PRODUKSI roll ini. Terisi otomatis dari lengan kain; kalau roll dipakai untuk lengan lain, ganti jadi Pendek / Panjang. Roll yang sudah masuk ERP ikut dipindah mengikuti kolom ini selama belum ditutup / masuk koli / warnanya belum Selesai Produksi.");
  noteHeader(rest, 6, "Berat bersih hasil timbang, kg. Contoh: 25,50 (titik atau koma). Harus lebih dari 0.");
  noteHeader(rest, 7, "Gramasi kain (gsm). Contoh: 180. Harus lebih dari 0.");
  noteHeader(rest, 8, "Isian bebas (teks) seperti kolom Setting di ERP. Wajib diisi bila roll di-Resting.");
  noteHeader(rest, 9, "Tanggal + jam WIB. Contoh: 2026-11-10 14:30. Hanya tanggal tanpa jam akan ditolak.");
  noteHeader(rest, 10, "Boleh dikosongkan. Isi hanya bila satu warna·lengan ada di beberapa kode aduan.");
  validate(rest, `D2:D${restLast}`, { type: "list", formulae: ['"Pendek,Panjang"'], title: "Lengan", prompt: "Ganti hanya kalau roll dipakai untuk lengan lain.", error: "Isi Pendek atau Panjang." });
  validate(rest, `F2:F${restLast}`, { type: "decimal", operator: "greaterThan", formulae: [0], title: "Berat Bersih (kg)", prompt: "Contoh: 25,50", error: "Isi angka lebih dari 0, mis. 25,50." });
  validate(rest, `G2:G${restLast}`, { type: "decimal", operator: "greaterThan", formulae: [0], title: "Gramasi (gsm)", prompt: "Contoh: 180", error: "Isi angka lebih dari 0, mis. 180." });
  exampleCell(
    rest,
    12,
    "CONTOH PENGISIAN (bukan data) — Berat Bersih: 25,50 | Gramasi: 180 | Setting: teks bebas | Waktu Resting: 2026-11-10 14:30 (tanggal + jam WIB) | Kode Aduan: boleh kosong. Kolom A–E terisi otomatis (kolom Lengan boleh diganti bila roll dipakai untuk lengan lain); baris abu-abu = roll belum diterima, jangan diisi.",
  );

  // ---------- Produksi (roll x size; sejajar dengan Penerimaan lewat rumus; roll yang belum di-Resting memakai target dari baris Aduan Pola) ----------
  const prod = wb.addWorksheet(SHEET_TAB_PRODUKSI);
  head(prod, PRODUKSI_HEADERS, [7, 8, 9], [10, 18, 24, 10, 8, 9, 18, 14, 14, 3, 120]);
  const usedByAduan = new Map<string, number>();
  for (const b of batches) usedByAduan.set(b.aduanRowId, (usedByAduan.get(b.aduanRowId) ?? 0) + 1);
  type ProdItem = { n: number | null; roll?: RollInfo; ok: boolean; code: string; warna: string; lengan: string; cuttingAt?: string; target: Record<string, number>; cut: Record<string, number>; fg: Record<string, number> };
  const items: ProdItem[] = [];
  const seenCodes = new Set<string>();
  rolls.forEach((x, i) => {
    const b = x.code ? batchByCode.get(x.code.toUpperCase()) : undefined;
    if (b) {
      seenCodes.add((b.codeRoll ?? "").toUpperCase());
      items.push({ n: null, ok: true, code: b.codeRoll!, warna: b.warna, lengan: b.lengan, cuttingAt: b.cuttingAt, target: targetSizesForBatch(b, input.aduanRows), cut: b.sizeQty ?? {}, fg: b.fgSizeQty ?? {} });
      return;
    }
    // Belum di-Resting: pilih baris Aduan Pola seperti layar Resting (warna·lengan sama, yang masih punya jatah roll lebih dulu) dan bagi targetnya per roll.
    const cands = input.aduanRows.filter((a) => a.vendor === input.vendorId && a.warna === x.warna && a.lengan === x.lengan);
    const pick = cands.find((a) => (usedByAduan.get(a.id) ?? 0) < a.qtyRoll) ?? cands[0];
    if (!pick || pick.qtyRoll <= 0) return;
    usedByAduan.set(pick.id, (usedByAduan.get(pick.id) ?? 0) + 1);
    // Sama dengan layar Resting / Form Rasio: kategori COMBED 24S di MRP minggu >= 46 memakai target dari bruto, selain itu target awal dari aduan.
    const target: Record<string, number> = { ...estimateRollTarget(pick, x.lengan, x.grossKg, input.kategoriByGroup?.[pick.lenganGroupId], input.mrpId).baru };
    items.push({ n: i + 2, roll: x, ok: !!x.code && !!x.arrivedAt, code: x.code, warna: x.warna, lengan: x.lengan, target, cut: {}, fg: {} });
  });
  // Batch yang kodenya tidak ada di invoice mana pun (mis. roll pengganti): tetap ditulis sebagai nilai tetap.
  for (const b of [...batches].sort((a, c) => (a.codeRoll ?? "").localeCompare(c.codeRoll ?? "", "id-ID", { numeric: true }))) {
    if (seenCodes.has((b.codeRoll ?? "").toUpperCase())) continue;
    items.push({ n: null, ok: true, code: b.codeRoll!, warna: b.warna, lengan: b.lengan, cuttingAt: b.cuttingAt, target: targetSizesForBatch(b, input.aduanRows), cut: b.sizeQty ?? {}, fg: b.fgSizeQty ?? {} });
  }
  r = 2;
  for (const it of items) {
    const sizes = Array.from(new Set([...Object.keys(it.target), ...Object.keys(it.cut), ...Object.keys(it.fg)])).sort((a, c) => sizeRank(a) - sizeRank(c) || a.localeCompare(c, "id-ID", { numeric: true }));
    for (const size of sizes) {
      const cut = it.cut[size];
      const fg = it.fg[size];
      if (it.n === null || !it.roll) {
        put(prod, r, [mrp, it.code, it.warna, lenganLabel(it.lengan), size, it.target[size] ?? null, it.cuttingAt ? wibWall(it.cuttingAt) : null, cut && cut > 0 ? cut : null, fg && fg > 0 ? fg : null]);
      } else {
        linkRoll(prod, r, it.n, it.roll, it.ok);
        // Lengan di Produksi mengikuti tab Resting (baris sejajar), supaya pergantian lengan cukup diisi di satu tempat.
        prod.getRow(r).getCell(4).value = fx(`IF($B${r}="","",${SHEET_TAB_RESTING}!$D${it.n})`, it.ok ? lenganLabel(it.lengan) : "");
        prod.getRow(r).getCell(5).value = fx(`IF($B${r}="","","${size.replace(/"/g, "")}")`, it.ok ? size : "");
        const tg = it.target[size];
        if (tg !== undefined) prod.getRow(r).getCell(6).value = fx(`IF($B${r}="","",${tg})`, it.ok ? tg : "");
      }
      shadeInputs(prod, r, [7, 8, 9]);
      prod.getRow(r).getCell(7).numFmt = FMT_DT;
      r++;
    }
  }
  const prodLast = Math.max(r - 1, 2);
  if (r > 2) prod.autoFilter = { from: { row: 1, column: 1 }, to: { row: prodLast, column: PRODUKSI_HEADERS.length } };
  greyUnreceived(prod, `G2:I${prodLast}`);
  noteHeader(prod, 2, "Terisi otomatis dari tab Penerimaan begitu roll itu punya Code Roll DAN Tgl Terima. Jangan diketik di sini.");
  noteHeader(prod, 6, "Target potong per size, hanya acuan (tidak dibaca ERP). Kategori COMBED 24S di MRP minggu 46 ke atas: total target roll = bruto x 4,9 (Pendek) atau x 4,0 (Panjang), dibulatkan ke kelipatan 2, dibagi ke size menurut rasio aduan. Kategori lain: target awal dari aduan.");
  noteHeader(prod, 7, "Tanggal + jam WIB. Contoh: 2026-11-10 14:30. Wajib untuk hasil cutting baru.");
  noteHeader(prod, 8, "Jumlah pcs hasil cutting (bilangan bulat 0 atau lebih). Contoh: 64.");
  noteHeader(prod, 9, "Jumlah pcs finish good (bilangan bulat, tidak boleh lebih dari Hasil Cutting). Contoh: 60.");
  validate(prod, `H2:I${prodLast}`, { type: "whole", operator: "greaterThanOrEqual", formulae: [0], title: "Jumlah pcs", prompt: "Bilangan bulat 0 atau lebih. Contoh: 64", error: "Isi bilangan bulat 0 atau lebih." });
  exampleCell(
    prod,
    11,
    "CONTOH PENGISIAN (bukan data) — Waktu Cutting: 2026-11-10 14:30 | Hasil Cutting: 64 | Finish Good: 60 (tidak boleh lebih dari Hasil Cutting). Kolom A–F terisi otomatis; baris abu-abu = roll belum diterima, jangan diisi.",
  );

  // ---------- Reject ----------
  const rej = wb.addWorksheet(SHEET_TAB_REJECT);
  head(rej, REJECT_HEADERS, [4, 5], [10, 24, 10, 16, 16, 3, 120]);
  const groups = new Map<string, { warna: string; lengan: string }>();
  for (const x of rolls) groups.set(`${mrp}|${x.warna}|${x.lengan}`, { warna: x.warna, lengan: x.lengan });
  for (const it of items) groups.set(`${mrp}|${it.warna}|${it.lengan}`, { warna: it.warna, lengan: it.lengan });
  r = 2;
  for (const [key, g] of Array.from(groups.entries()).sort((a, b) => a[0].localeCompare(b[0], "id-ID"))) {
    const meta = input.metas.find((m) => m.groupKey === key && m.vendorProduksi === input.vendorId);
    put(rej, r, [mrp, g.warna, lenganLabel(g.lengan), meta?.rejectMaterialQty ?? null, meta?.rejectProsesQty ?? null]);
    shadeInputs(rej, r, [4, 5]);
    r++;
  }
  const rejLast = Math.max(r + 49, 60);
  noteHeader(rej, 4, "Jumlah pcs reject material (bilangan bulat 0 atau lebih). Contoh: 3.");
  noteHeader(rej, 5, "Jumlah pcs reject produksi (bilangan bulat 0 atau lebih). Contoh: 2. Isi keduanya.");
  validate(rej, `D2:E${rejLast}`, { type: "whole", operator: "greaterThanOrEqual", formulae: [0], title: "Jumlah pcs", prompt: "Bilangan bulat 0 atau lebih. Contoh: 3", error: "Isi bilangan bulat 0 atau lebih." });
  exampleCell(rej, 7, "CONTOH PENGISIAN (bukan data) — Reject Material: 3 | Reject Produksi: 2. Isi KEDUANYA (bilangan bulat); jumlahnya harus sama dengan total reject warna·lengan itu di ERP.");

  // ---------- Rework (yang sudah tercatat di ERP) ----------
  const rw = wb.addWorksheet(SHEET_TAB_REWORK);
  head(rw, REWORK_HEADERS, [8], [10, 24, 14, 11, 10, 15, 13, 12, 3, 140]);
  const agg = new Map<string, { warna: string; fromLengan: string; fromSize: string; usia: string; toLengan: string; toSize: string; qty: number }>();
  for (const res of input.results) {
    if (res.mrpId !== input.mrpId || res.vendorProduksi !== input.vendorId || res.kind !== "REJECT") continue;
    const m = /^Rework (\d+) pcs ke (PENDEK|PANJANG) size (\S+) \((KIDS|DEWASA)\)$/.exec(res.note ?? "");
    if (!m) continue;
    const from = Object.entries(res.sizeQty).find(([, q]) => q < 0);
    if (!from) continue;
    const key = [res.warna, res.lengan, from[0], m[4], m[2], m[3]].join("|");
    const cur = agg.get(key) ?? { warna: res.warna, fromLengan: res.lengan, fromSize: from[0], usia: m[4], toLengan: m[2], toSize: m[3], qty: 0 };
    cur.qty += Number(m[1]);
    agg.set(key, cur);
  }
  r = 2;
  for (const a of agg.values()) {
    put(rw, r, [mrp, a.warna, lenganLabel(a.fromLengan), a.fromSize, a.usia === "KIDS" ? "Kids" : "Dewasa", lenganLabel(a.toLengan), a.toSize, a.qty]);
    shadeInputs(rw, r, [8]);
    r++;
  }
  const rwLast = Math.max(r + 49, 60);
  noteHeader(rw, 3, "Lengan roll asal: Pendek atau Panjang.");
  noteHeader(rw, 4, "Size asal. Contoh: L.");
  noteHeader(rw, 5, "Kids atau Dewasa (kosong = Dewasa).");
  noteHeader(rw, 6, "Lengan tujuan: Pendek atau Panjang.");
  noteHeader(rw, 7, "Size tujuan. Contoh: M.");
  noteHeader(rw, 8, "TOTAL rework untuk kombinasi ini (bilangan bulat), bukan tambahan. Contoh: 5.");
  validate(rw, `C2:C${rwLast}`, { type: "list", formulae: ['"Pendek,Panjang"'], title: "Lengan Asal", prompt: "Pendek atau Panjang", error: "Isi Pendek atau Panjang." });
  validate(rw, `E2:E${rwLast}`, { type: "list", formulae: ['"Dewasa,Kids"'], title: "Usia", prompt: "Dewasa atau Kids", error: "Isi Dewasa atau Kids." });
  validate(rw, `F2:F${rwLast}`, { type: "list", formulae: ['"Pendek,Panjang"'], title: "Lengan Tujuan", prompt: "Pendek atau Panjang", error: "Isi Pendek atau Panjang." });
  validate(rw, `H2:H${rwLast}`, { type: "whole", operator: "greaterThanOrEqual", formulae: [0], title: "Qty Rework", prompt: "Total rework kombinasi ini (bilangan bulat). Contoh: 5", error: "Isi bilangan bulat 0 atau lebih." });
  exampleCell(
    rw,
    10,
    `CONTOH PENGISIAN (bukan data) — satu baris per kombinasi: Warna: ${rolls[0]?.warna ?? "NAMA WARNA"} | Lengan Asal: Pendek | Size Asal: L | Usia: Dewasa | Lengan Tujuan: Panjang | Size Tujuan: M | Qty Rework: 5 (TOTAL kombinasi itu, bukan tambahan).`,
  );

  // ---------- Petunjuk ----------
  const help = wb.addWorksheet("Petunjuk");
  help.columns = [{ width: 120 }];
  const lines = [
    `Template sinkron ERP Tigalapan — MRP ${input.mrpId}`,
    "",
    "Cara pakai:",
    "1. Unggah file ini ke Google Sheets. JANGAN ubah nama tab (Penerimaan / Resting / Produksi / Reject / Rework) dan JANGAN ubah judul kolom di baris 1. Satu spreadsheet = satu MRP.",
    "2. Sistem Anda mengisi kolom berwarna kuning. Waktu = tanggal + jam WIB (mis. 2026-11-10 14:30); Tgl Terima cukup tanggal.",
    "3. Google Sheets: File > Bagikan > Publikasikan ke web > pilih \"Seluruh dokumen\" dan format \"Microsoft Excel (.xlsx)\" > Publikasikan. Salin tautannya.",
    "4. Portal ERP > PO Produksi Saya > kolom Spreadsheet (baris MRP ini) > Tambah: tempel tautan dan Simpan. Selanjutnya ERP membaca spreadsheet otomatis; pakai tombol Sinkron kalau ada data yang belum sinkron.",
    "",
    "Urutan tahap (satu putaran baca mengerjakan semuanya berurutan): Penerimaan -> Resting -> Cutting -> Finish Good -> Reject -> Rework. Pengiriman (koli, resi), pengajuan invoice, Tutup Roll, dan Selesai Produksi tetap di ERP.",
    "",
    "Tab Penerimaan (pengganti Good Receive): isi Code Roll dan Tgl Terima per roll. Hanya untuk invoice yang sudah berstatus Delivery (sudah dibayar dan diset Delivery oleh Procurement); roll dari invoice lain ditahan sampai statusnya Delivery. Item tambahan (add buy) dan klaim cutting tetap di ERP.",
    "Tab Resting dan Produksi TERISI OTOMATIS dari Penerimaan: satu baris per roll, sejajar dengan baris yang sama di Penerimaan. Begitu sebuah roll punya Code Roll DAN Tgl Terima di Penerimaan, Code Roll, Warna, Lengan (dan Size, Target di Produksi) muncul sendiri; jangan diketik di kolom itu, KECUALI kolom Lengan di tab Resting bila roll dipakai untuk lengan lain. Baris berlatar abu-abu = roll belum diterima, jangan diisi. Jangan mengurutkan (sort), menyisipkan, atau menghapus baris di tab Penerimaan / Resting / Produksi karena barisnya terhubung lewat rumus; pakai filter saja.",
    "Setiap tab punya CONTOH PENGISIAN di sel paling kanan baris 1 (di kanan kolom data) dan catatan format di judul kolom kuning (arahkan kursor); sel kuning juga menampilkan petunjuk format saat dipilih.",
    "Tab Resting: isi Berat Bersih, Gramasi, Setting, dan Waktu Resting (tanggal + jam) per roll yang sudah diterima. Selisih berat bersih yang lebih ringan dari toleransi SCM harus diajukan sebagai klaim di ERP lebih dulu (baris ditahan). Kode Aduan boleh dikosongkan; ERP memilih baris Aduan Pola otomatis seperti layar Resting.",
    "Kolom Lengan = lengan PRODUKSI. Bawaannya lengan kain; kalau roll dipakai untuk lengan lain, ganti di tab Resting SEBELUM mengisi Waktu Resting. ERP mengikuti kolom Lengan (dan Kode Aduan) di tab Resting, termasuk untuk roll yang sudah di-Resting; yang tidak bisa dipindah dilaporkan beserta alasannya.",
    "Tab Produksi: satu baris per roll x size. Isi Waktu Cutting (tanggal + jam, wajib untuk hasil cutting baru), Hasil Cutting, dan Finish Good. Finish Good tidak boleh melebihi Hasil Cutting. Data sebuah roll baru diterima setelah rollnya diterima dan di-Resting.",
    "Tab Reject: isi Reject Material DAN Reject Produksi; jumlahnya harus sama dengan total reject warna·lengan itu di ERP (reject dihitung setelah Selesai Produksi di tab Finish Good ERP).",
    "Tab Rework: tulis total rework per kombinasi (asal -> tujuan). ERP hanya menambah selisihnya; mengurangi rework tidak dilakukan otomatis.",
    "",
    "Aturan baca: sel kosong = tidak diubah; angka 0 berarti nol. Roll yang sudah ditutup, sudah masuk resi, atau punya alih size/hasil tambahan sisa kain tidak diubah dari spreadsheet (dilaporkan di portal). Roll/invoice baru yang datang belakangan: unduh template baru atau tambahkan baris dengan kolom yang sama.",
    "Publish to web memakan waktu beberapa menit untuk memuat perubahan terbaru dari Google.",
  ];
  lines.forEach((t, i) => {
    const c = help.getCell(i + 1, 1);
    c.value = t;
    c.alignment = { wrapText: true, vertical: "top" };
    if (i === 0) c.font = { name: "Calibri", size: 13, bold: true };
  });
  return wb;
}

export async function exportVendorSheetTemplate(input: VendorSheetTemplateInput, fileName: string): Promise<void> {
  const wb = await buildVendorSheetTemplate(input);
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
