import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseServer } from "../../supabase/server";
import { fakturPajakFromDb } from "../fakturPajak";
import type {
  AddBuyItem,
  AduanPolaRow,
  ColorBreakdown,
  ColorEntry,
  DeliveryKoli,
  DeliveryKoliItem,
  LenganGroup,
  MaklonInvoice,
  MaklonPO,
  MaterialClaimHistory,
  MaterialPO,
  MaterialRow,
  Mrp,
  Notification,
  ProductionBatch,
  ProductionGroupMeta,
  ProductionResult,
  ProductionYieldResolution,
  RawMaterialInvoice,
  RollArrival,
  RollReceipt,
  RollSafety,
  VendorDepositEntry,
  EkspedisiDepositEntry,
  MaterialPoClosure,
  VendorInvoice,
  VendorInvoiceAdjustment,
  VendorInvoiceLine,
  VendorInvoiceMrpPayment,
  WarehouseReceipt,
  WarehouseReceiptItem,
} from "../types";
import type { EkspedisiRateRow, EntitasRow, HargaFobRow, HargaKainPksRow, HargaKainRow, HargaKerahMansetRow, HargaMaklonRow, HargaRibRow, ItemSellingPriceRow, KerahMansetSettingRow, MaterialSupplierRow, SupplierRow, VendorProduksiMasterRow, WarnaAliasRow } from "../masterData";
import type { FlowState, MrpDates, MrpDetail } from "../store";
import type { PoApprovalEntry } from "../poApproval";

/** Ambil SEMUA data flow dari Supabase dan bentuk ulang jadi `FlowState` -- bentuk persis yang
 *  dipakai lib/mrp/store.ts & lib/mrp/derive.ts (TIDAK diubah), supaya 43 file consumer lama
 *  nyaris tidak perlu disentuh (lihat keputusan arsitektur #3 di plan migrasi). Dipanggil sekali
 *  saat StoreHydrator mount, dan lagi setiap kali ada mutasi (lihat lib/mrp/actions.ts) atau
 *  notifikasi Realtime masuk. */
/** Baris tiap tabel, dibungkus persis bentuk `{data, error}` yang dikembalikan supabase-js query
 *  builder -- supaya SELURUH kode di bawah (loop error-check, `.data ?? []` di mana-mana) tidak
 *  perlu tahu/berubah entah datanya datang dari RPC (cepat) atau query per-tabel (lambat,
 *  fallback). Ini SATU-SATUNYA kontrak yang harus dipenuhi kedua cara fetch di bawah. */
// `any` sengaja dipakai di sini -- sama seperti tipe row yang sudah diam-diam dipakai di seluruh
// file ini (supabaseServer() tidak pakai generic Database type), supaya kedua cara fetch (RPC vs
// query per-tabel) benar-benar cocok bentuknya.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TableResult = { data: any[] | null; error: { message: string } | null };
type RawTables = Record<
  | "mrpRows"
  | "lenganGroupRows"
  | "lenganGroupSizeRows"
  | "aduanRows"
  | "aduanSizeRows"
  | "materialRowRows"
  | "materialPoRows"
  | "materialPoColorRows"
  | "materialPoInvoicedRows"
  | "maklonPoRows"
  | "maklonPoCancelledRows"
  | "invoiceRows"
  | "invoiceColorRows"
  | "invoiceRollRows"
  | "invoiceAddBuyRows"
  | "maklonInvoiceRows"
  | "productionBatchRows"
  | "productionBatchSizeRows"
  | "productionBatchFgSizeRows"
  | "productionYieldResolutionRows"
  | "productionResultRows"
  | "productionResultSizeRows"
  | "productionGroupMetaRows"
  | "deliveryKoliRows"
  | "deliveryKoliItemRows"
  | "deliveryKoliBatchRows"
  | "vendorInvoiceRows"
  | "vendorInvoiceLineRows"
  | "vendorInvoiceAdjustmentRows"
  | "vendorInvoiceMrpPaymentRows"
  | "ekspedisiDepositRows"
  | "materialPoClosureRows"
  | "rollSafetyRows"
  | "warehouseReceiptRows"
  | "warehouseReceiptKoliRows"
  | "warehouseReceiptItemRows"
  | "materialClaimHistoryRows"
  | "vendorDepositRows"
  | "notificationRows"
  | "hargaMaklonRows"
  | "hargaKainRows"
  | "hargaKainPksRows"
  | "entitasRows"
  | "supplierRows"
  | "vendorProduksiMasterRows"
  | "ekspedisiRateRows"
  | "itemSellingPriceRows"
  | "kerahMansetSettingRows"
  | "hargaRibRows"
  | "hargaKerahMansetRows"
  | "materialSupplierRows"
  | "warnaAliasRows"
  | "hargaFobRows",
  TableResult
>;

/** PostgREST membatasi satu respons maksimal 1.000 baris (max-rows bawaan Supabase) TANPA error. Jalur per-tabel dulu memanggil
 *  `select *` sekali per tabel, jadi tabel yang lebih dari 1.000 baris (roll 2.146, batch produksi 1.090, ukuran lengan 3.814,
 *  hasil produksi 1.761, item koli 1.674, dst.) DIAM-DIAM terpotong -- gejalanya roll "0/0" dan data hilang di layar vendor setiap kali jalur
 *  ini terpakai. Sekarang dibaca per halaman 1.000 baris (urutan sudah stabil karena tiap query punya order by id/kunci). */
const LEGACY_PAGE_SIZE = 1000;
// [snapshot-tabel 2026-11-20] Halaman pertama dibaca sendiri; kalau penuh, halaman berikutnya diminta PARALEL per blok (bukan satu per satu seperti dulu),
// supaya tabel besar (hasil produksi 4.870 baris, item koli 5.640, ukuran hasil 6.305) tidak menunggu 5-7 putaran jaringan berurutan.
const PAGE_BLOCK = 3;
async function paged(build: (from: number, to: number) => PromiseLike<TableResult>): Promise<TableResult> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const all: any[] = [];
  const first = await build(0, LEGACY_PAGE_SIZE - 1);
  if (first.error) return { data: null, error: first.error };
  const firstRows = first.data ?? [];
  for (const r of firstRows) all.push(r);
  if (firstRows.length < LEGACY_PAGE_SIZE) return { data: all, error: null };
  for (let page = 1; ; page += PAGE_BLOCK) {
    const block = await Promise.all(
      Array.from({ length: PAGE_BLOCK }, (_, i) => {
        const from = (page + i) * LEGACY_PAGE_SIZE;
        return build(from, from + LEGACY_PAGE_SIZE - 1);
      })
    );
    // Urutan halaman dijaga (blok dibaca berurutan dari halaman terkecil); berhenti di halaman pertama yang tidak penuh.
    for (const res of block) {
      if (res.error) return { data: null, error: res.error };
      const rows = res.data ?? [];
      for (const r of rows) all.push(r);
      if (rows.length < LEGACY_PAGE_SIZE) return { data: all, error: null };
    }
  }
}

/** Cara LAMA -- 32 query terpisah ke PostgREST lewat Promise.all. Tetap dipertahankan sebagai
 *  fallback (lihat fetchFlowRows) supaya app tidak pernah benar-benar berhenti bisa muat data
 *  cuma karena migration 0008 (RPC get_flow_snapshot_raw) belum sempat di-apply -- urutan deploy
 *  kode vs migration jadi tidak penting. */
// Tujuh tabel master harga yang dibuang dari get_flow_snapshot_core (migration 0050/0058). Dengan `skipMaster` jalur per-tabel juga tidak membacanya
// (hasil kosong; pemanggil WAJIB menghapus field harga dari state, sama seperti jalur RPC core).
const noRows = (): Promise<TableResult> => Promise.resolve({ data: [], error: null });

// Migration 0096. Dipakai kedua jalur baca: RPC snapshot cadangan tidak memuat tabel ini, jadi dibaca terpisah juga di sana.
const readMrpPaymentRows = (db: SupabaseClient): Promise<TableResult> =>
  paged((a, b) => db.from("vendor_invoice_mrp_payments").select("*").order("invoice_id").order("mrp_id").range(a, b));

// Migration 0100 (Deposit Ekspedisi). Tabel belum ada (migration belum dijalankan) = belum ada deposit; galat lain dilempar supaya saldo tidak tampil keliru.
// Dipakai kedua jalur baca (RPC snapshot cadangan tidak memuat tabel ini).
const readEkspedisiDepositRows = async (db: SupabaseClient): Promise<TableResult> => {
  const res = await paged((a, b) => db.from("ekspedisi_deposits").select("*").order("created_at").order("id").range(a, b));
  const err = res.error as { code?: string; message: string } | null;
  if (!err) return res;
  if (err.code === "42P01" || err.code === "PGRST205" || /could not find the table|does not exist/i.test(err.message)) return { data: [], error: null };
  throw new Error(`pembacaan tabel gagal (ekspedisiDepositRows): ${err.message}`);
};

// Migration 0101 (Riwayat PO Material ditutup): sama seperti deposit, tabel belum ada = kosong.
const readMaterialPoClosureRows = async (db: SupabaseClient): Promise<TableResult> => {
  const res = await paged((a, b) => db.from("material_po_closures").select("*").order("id").range(a, b));
  const err = res.error as { code?: string; message: string } | null;
  if (!err) return res;
  if (err.code === "42P01" || err.code === "PGRST205" || /could not find the table|does not exist/i.test(err.message)) return { data: [], error: null };
  throw new Error(`pembacaan tabel gagal (materialPoClosureRows): ${err.message}`);
};

// Migration 0103 (safety material): tabel belum ada = belum ada roll yang diatur.
const readRollSafetyRows = async (db: SupabaseClient): Promise<TableResult> => {
  const res = await paged((a, b) => db.from("raw_material_roll_safety").select("*").order("invoice_id").order("warna").order("lengan").order("roll_index").range(a, b));
  const err = res.error as { code?: string; message: string } | null;
  if (!err) return res;
  if (err.code === "42P01" || err.code === "PGRST205" || /could not find the table|does not exist/i.test(err.message)) return { data: [], error: null };
  throw new Error(`pembacaan tabel gagal (rollSafetyRows): ${err.message}`);
};

async function fetchFlowRowsLegacy(db: SupabaseClient, skipMaster = false): Promise<RawTables> {
  const [
    mrpRows,
    lenganGroupRows,
    lenganGroupSizeRows,
    aduanRows,
    aduanSizeRows,
    materialRowRows,
    materialPoRows,
    materialPoColorRows,
    materialPoInvoicedRows,
    maklonPoRows,
    maklonPoCancelledRows,
    invoiceRows,
    invoiceColorRows,
    invoiceRollRows,
    invoiceAddBuyRows,
    maklonInvoiceRows,
    productionBatchRows,
    productionBatchSizeRows,
    productionBatchFgSizeRows,
    productionYieldResolutionRows,
    productionResultRows,
    productionResultSizeRows,
    productionGroupMetaRows,
    deliveryKoliRows,
    deliveryKoliItemRows,
    deliveryKoliBatchRows,
    vendorInvoiceRows,
    vendorInvoiceLineRows,
    vendorInvoiceAdjustmentRows,
    vendorInvoiceMrpPaymentRows,
    ekspedisiDepositRows,
    materialPoClosureRows,
    rollSafetyRows,
    warehouseReceiptRows,
    warehouseReceiptKoliRows,
    warehouseReceiptItemRows,
    materialClaimHistoryRows,
    vendorDepositRows,
    notificationRows,
    hargaMaklonRows,
    hargaKainRows,
    hargaKainPksRows,
    entitasRows,
    supplierRows,
    vendorProduksiMasterRows,
    ekspedisiRateRows,
    itemSellingPriceRows,
    kerahMansetSettingRows,
    hargaRibRows,
    hargaKerahMansetRows,
    materialSupplierRows,
    warnaAliasRows,
    hargaFobRows,
  ] = await Promise.all([
    // Fix "list melompat" (lihat migration 0021_stable_snapshot_order.sql untuk penjelasan akar
    // masalahnya) -- `select *` TANPA `.order()` tidak dijamin urutannya oleh Postgres, dan bisa
    // berubah begitu ada baris yang di-UPDATE (mis. field dropdown yang disentuh, belum tentu
    // actionnya sendiri) -- setiap tabel di bawah SEKARANG diurutkan stabil & deterministik
    // (timestamp "sekali isi saat insert" kalau ada, else primary key), SAMA PERSIS kolom yang
    // dipakai jalur cepat (RPC get_flow_snapshot_raw) supaya kedua jalur konsisten.
    paged((a, b) => db.from("mrp").select("*").order("created_at").order("id").range(a, b)),
    paged((a, b) => db.from("lengan_groups").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("lengan_group_sizes").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("aduan_pola_rows").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("aduan_pola_sizes").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("material_rows").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("material_pos").select("*").order("created_at").order("id").range(a, b)),
    paged((a, b) => db.from("material_po_color_breakdown").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("material_po_invoiced_by_color").select("*").order("material_po_id").order("color_key").range(a, b)),
    paged((a, b) => db.from("maklon_pos").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("maklon_po_cancelled_lines").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("raw_material_invoices").select("*").order("booked_at").order("id").range(a, b)),
    paged((a, b) => db.from("raw_material_invoice_colors").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("raw_material_invoice_rolls").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("raw_material_invoice_addbuys").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("maklon_invoices").select("*").order("submitted_at").order("id").range(a, b)),
    paged((a, b) => db.from("production_batches").select("*").order("created_at").order("id").range(a, b)),
    paged((a, b) => db.from("production_batch_sizes").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("production_batch_fg_sizes").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("production_yield_resolutions").select("*").order("production_batch_id").range(a, b)),
    paged((a, b) => db.from("production_results").select("*").order("recorded_at").order("id").range(a, b)),
    paged((a, b) => db.from("production_result_sizes").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("production_group_meta").select("*").order("group_key").range(a, b)),
    paged((a, b) => db.from("delivery_kolis").select("*").order("created_at").order("id").range(a, b)),
    paged((a, b) => db.from("delivery_koli_items").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("delivery_koli_batches").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("vendor_invoices").select("*").order("submitted_at").order("id").range(a, b)),
    paged((a, b) => db.from("vendor_invoice_lines").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("vendor_invoice_adjustments").select("*").order("added_at").order("id").range(a, b)),
    readMrpPaymentRows(db),
    readEkspedisiDepositRows(db),
    readMaterialPoClosureRows(db),
    readRollSafetyRows(db),
    // Migration 0031 (Portal Warehouse) -- tabel belum tentu ada di environment yang belum
    // di-migrate, `.data ?? []` di bawah gracefully jadi kosong sama seperti tabel opsional lain.
    paged((a, b) => db.from("warehouse_receipts").select("*").order("created_at").order("id").range(a, b)),
    paged((a, b) => db.from("warehouse_receipt_kolis").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("warehouse_receipt_items").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("material_claim_history").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("vendor_deposits").select("*").order("created_at").order("id").range(a, b)),
    paged((a, b) => db.from("notifications").select("*").order("time").order("id").range(a, b)),
    skipMaster ? noRows() : paged((a, b) => db.from("harga_maklon").select("*").order("id").range(a, b)),
    skipMaster ? noRows() : paged((a, b) => db.from("harga_kain").select("*").order("id").range(a, b)),
    skipMaster ? noRows() : paged((a, b) => db.from("harga_kain_pks").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("entitas").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("suppliers").select("*").order("id").range(a, b)),
    // SENGAJA select kolom spesifik (bukan "*") -- tabel ini juga punya password_hash (bcrypt,
    // lihat loginVendorAction di lib/auth/actions.ts) yang TIDAK BOLEH pernah ikut snapshot yang
    // sampai ke client/browser.
    paged((a, b) => db.from("vendors_produksi").select("id,name,kategori,base_capacity").order("id").range(a, b)),
    paged((a, b) => db.from("ekspedisi_rates").select("*").order("id").range(a, b)),
    skipMaster ? noRows() : paged((a, b) => db.from("item_selling_prices").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("kerah_manset_settings").select("*").order("kind").range(a, b)),
    skipMaster ? noRows() : paged((a, b) => db.from("harga_rib").select("*").order("id").range(a, b)),
    skipMaster ? noRows() : paged((a, b) => db.from("harga_kerah_manset").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("material_suppliers").select("*").order("id").range(a, b)),
    paged((a, b) => db.from("warna_aliases").select("*").order("mrp_warna").range(a, b)),
    skipMaster ? noRows() : paged((a, b) => db.from("harga_fob").select("*").order("id").range(a, b)),
  ]);
  return {
    mrpRows,
    lenganGroupRows,
    lenganGroupSizeRows,
    aduanRows,
    aduanSizeRows,
    materialRowRows,
    materialPoRows,
    materialPoColorRows,
    materialPoInvoicedRows,
    maklonPoRows,
    maklonPoCancelledRows,
    invoiceRows,
    invoiceColorRows,
    invoiceRollRows,
    invoiceAddBuyRows,
    maklonInvoiceRows,
    productionBatchRows,
    productionBatchSizeRows,
    productionBatchFgSizeRows,
    productionYieldResolutionRows,
    productionResultRows,
    productionResultSizeRows,
    productionGroupMetaRows,
    deliveryKoliRows,
    deliveryKoliItemRows,
    deliveryKoliBatchRows,
    vendorInvoiceRows,
    vendorInvoiceLineRows,
    vendorInvoiceAdjustmentRows,
    vendorInvoiceMrpPaymentRows,
    ekspedisiDepositRows,
    materialPoClosureRows,
    rollSafetyRows,
    warehouseReceiptRows,
    warehouseReceiptKoliRows,
    warehouseReceiptItemRows,
    materialClaimHistoryRows,
    vendorDepositRows,
    notificationRows,
    hargaMaklonRows,
    hargaKainRows,
    hargaKainPksRows,
    entitasRows,
    supplierRows,
    vendorProduksiMasterRows,
    ekspedisiRateRows,
    itemSellingPriceRows,
    kerahMansetSettingRows,
    hargaRibRows,
    hargaKerahMansetRows,
    materialSupplierRows,
    warnaAliasRows,
    hargaFobRows,
  };
}

/** Cara BARU (cepat) -- satu panggilan RPC (get_flow_snapshot_raw, lihat migration
 *  0008_flow_snapshot_rpc.sql) yang menggabungkan 32 tabel jadi satu objek JSON di DALAM
 *  Postgres, jadi cuma 1 round-trip jaringan total (dulu: 32 round-trip paralel, tiap satu
 *  tetap punya overhead koneksi/HTTP sendiri-sendiri). Throw kalau RPC-nya belum ada/gagal --
 *  fetchFlowRows di bawah yang menangkap ini dan fallback ke cara lama. */
/** RPC-nya memang belum ada (migration belum dijalankan) -- satu-satunya kasus yang wajar untuk jatuh ke jalur lama. Error lain (timeout 57014, database sibuk)
 *  BUKAN alasan menjalankan ulang pekerjaan yang lebih berat: itu membuat database yang sedang lambat makin lambat. */
function isMissingFunctionError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  if (!e) return false;
  if (e.code === "PGRST202" || e.code === "42883") return true;
  return /could not find the function|function .* does not exist/i.test(e.message ?? "");
}

async function fetchFlowRowsFast(db: SupabaseClient, skipMaster: boolean): Promise<{ tables: RawTables; masterIncluded: boolean }> {
  // [hemat-egress] skipMaster: coba get_flow_snapshot_core (migration 0050, tanpa 6 tabel master harga).
  // Kalau RPC-nya belum ada / gagal, jatuh ke snapshot penuh (masterIncluded = true).
  let masterIncluded = true;
  let data: unknown = null;
  if (skipMaster) {
    const core = await db.rpc("get_flow_snapshot_core");
    if (!core.error && core.data) {
      data = core.data;
      masterIncluded = false;
    } else if (core.error && !isMissingFunctionError(core.error)) {
      // Timeout/beban: jangan lanjut ke snapshot penuh (lebih berat lagi) -- biar fetchFlowRows mencoba ulang yang ringan dulu.
      throw core.error;
    }
  }
  if (!data) {
    const full = await db.rpc("get_flow_snapshot_raw");
    if (full.error || !full.data) throw full.error ?? new Error("get_flow_snapshot_raw: hasil kosong");
    data = full.data;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const raw = data as Record<string, any[]>;
  const wrap = (key: string): TableResult => ({ data: raw[key] ?? [], error: null });
  const tables: RawTables = {
    mrpRows: wrap("mrp"),
    lenganGroupRows: wrap("lengan_groups"),
    lenganGroupSizeRows: wrap("lengan_group_sizes"),
    aduanRows: wrap("aduan_pola_rows"),
    aduanSizeRows: wrap("aduan_pola_sizes"),
    materialRowRows: wrap("material_rows"),
    materialPoRows: wrap("material_pos"),
    materialPoColorRows: wrap("material_po_color_breakdown"),
    materialPoInvoicedRows: wrap("material_po_invoiced_by_color"),
    maklonPoRows: wrap("maklon_pos"),
    maklonPoCancelledRows: wrap("maklon_po_cancelled_lines"),
    invoiceRows: wrap("raw_material_invoices"),
    invoiceColorRows: wrap("raw_material_invoice_colors"),
    invoiceRollRows: wrap("raw_material_invoice_rolls"),
    invoiceAddBuyRows: wrap("raw_material_invoice_addbuys"),
    maklonInvoiceRows: wrap("maklon_invoices"),
    productionBatchRows: wrap("production_batches"),
    productionBatchSizeRows: wrap("production_batch_sizes"),
    productionBatchFgSizeRows: wrap("production_batch_fg_sizes"),
    productionYieldResolutionRows: wrap("production_yield_resolutions"),
    productionResultRows: wrap("production_results"),
    productionResultSizeRows: wrap("production_result_sizes"),
    productionGroupMetaRows: wrap("production_group_meta"),
    deliveryKoliRows: wrap("delivery_kolis"),
    deliveryKoliItemRows: wrap("delivery_koli_items"),
    deliveryKoliBatchRows: wrap("delivery_koli_batches"),
    vendorInvoiceRows: wrap("vendor_invoices"),
    vendorInvoiceLineRows: wrap("vendor_invoice_lines"),
    vendorInvoiceAdjustmentRows: wrap("vendor_invoice_adjustments"),
    vendorInvoiceMrpPaymentRows: await readMrpPaymentRows(db),
    ekspedisiDepositRows: await readEkspedisiDepositRows(db),
    materialPoClosureRows: await readMaterialPoClosureRows(db),
    rollSafetyRows: await readRollSafetyRows(db),
    warehouseReceiptRows: wrap("warehouse_receipts"),
    warehouseReceiptKoliRows: wrap("warehouse_receipt_kolis"),
    warehouseReceiptItemRows: wrap("warehouse_receipt_items"),
    materialClaimHistoryRows: wrap("material_claim_history"),
    vendorDepositRows: wrap("vendor_deposits"),
    notificationRows: wrap("notifications"),
    hargaMaklonRows: wrap("harga_maklon"),
    hargaKainRows: wrap("harga_kain"),
    hargaKainPksRows: wrap("harga_kain_pks"),
    entitasRows: wrap("entitas"),
    supplierRows: wrap("suppliers"),
    vendorProduksiMasterRows: wrap("vendors_produksi"),
    ekspedisiRateRows: wrap("ekspedisi_rates"),
    itemSellingPriceRows: wrap("item_selling_prices"),
    kerahMansetSettingRows: wrap("kerah_manset_settings"),
    hargaRibRows: wrap("harga_rib"),
    hargaKerahMansetRows: wrap("harga_kerah_manset"),
    materialSupplierRows: wrap("material_suppliers"),
    warnaAliasRows: wrap("warna_aliases"),
    hargaFobRows: wrap("harga_fob"),
  };
  assertMrpPaymentRows(tables);
  return { tables, masterIncluded };
}

// [snapshot-tabel 2026-11-20] JALUR UTAMA pembacaan snapshot = query PER TABEL, paralel (bukan RPC get_flow_snapshot_raw). Diukur baca-saja ke database live
// (2026-11-20): RPC snapshot 5,1-6,4 dtk (10 MB JSON, fungsi menyusun 42 tabel jadi satu jsonb di dalam Postgres), sedangkan seluruh tabel inti dibaca
// per tabel secara paralel hanya ~0,9-1,1 dtk. RPC tetap ada sebagai cadangan kalau pembacaan per tabel gagal. Dampak ke semua pemanggil
// getFlowSnapshot()/getFlowSnapshotWithMeta(): tiap aksi tulis yang membaca snapshot di dalamnya juga ikut lebih cepat.
const REQUIRED_TABLE_KEYS: (keyof RawTables)[] = [
  "mrpRows",
  "lenganGroupRows",
  "aduanRows",
  "materialRowRows",
  "materialPoRows",
  "maklonPoRows",
  "invoiceRows",
  "maklonInvoiceRows",
  "productionBatchRows",
  "productionResultRows",
  "deliveryKoliRows",
  "vendorInvoiceRows",
  "notificationRows",
  "hargaMaklonRows",
  "hargaKainRows",
  "hargaKainPksRows",
  "entitasRows",
  "supplierRows",
  "ekspedisiRateRows",
  "itemSellingPriceRows",
  "kerahMansetSettingRows",
  "hargaRibRows",
  "hargaKerahMansetRows",
  "materialSupplierRows",
  "warnaAliasRows",
  "hargaFobRows",
];

/** Tabel pembayaran per MRP belum ada (migration 0096 belum dijalankan) = tidak ada pembayaran per MRP. Galat LAIN harus dilempar: kalau dianggap kosong, MRP yang
 *  sudah dibayar akan tampil "Belum dibayar" dan bisa dibayar dua kali. */
function assertMrpPaymentRows(tables: RawTables): void {
  const err = tables.vendorInvoiceMrpPaymentRows.error as { code?: string; message: string } | null;
  if (!err) return;
  if (err.code === "42P01" || err.code === "PGRST205" || /could not find the table|does not exist/i.test(err.message)) return;
  throw new Error(`pembacaan tabel gagal (vendorInvoiceMrpPaymentRows): ${err.message}`);
}

async function readFlowTablesOnce(db: SupabaseClient, skipMaster: boolean): Promise<{ tables: RawTables; masterIncluded: boolean }> {
  const tables = await fetchFlowRowsLegacy(db, skipMaster);
  // Galat di tabel wajib dilempar SEKARANG (bukan nanti di pemetaan) supaya hasil yang rusak tidak sempat tersimpan di cache per versi.
  for (const key of REQUIRED_TABLE_KEYS) {
    const err = tables[key].error;
    if (err) throw new Error(`pembacaan tabel gagal (${key}): ${err.message}`);
  }
  assertMrpPaymentRows(tables);
  return { tables, masterIncluded: !skipMaster };
}

async function readDataVersionDirect(db: SupabaseClient): Promise<number | null> {
  try {
    const { data, error } = await db.rpc("get_data_version");
    if (error || data === null || data === undefined) return null;
    const n = Number(data);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/** Pembacaan per tabel BUKAN satu potret atomik (RPC lama: satu pernyataan SQL = satu potret). Kalau ada tulisan masuk di tengah pembacaan, tabel yang berbeda bisa
 *  dibaca di keadaan yang berbeda (mis. baris roll sudah ada tetapi ukurannya belum) atau satu tabel besar kehilangan/menggandakan baris di batas halaman.
 *  Pengaman: angka versi data (naik tiap ada tulisan, migration 0049) dibaca SEBELUM dan SESUDAH; kalau berubah, bacaan diulang satu kali.
 *  - `strict` (pembacaan di dalam aksi TULIS, yang memutuskan tulisan dari data ini): masih berubah sesudah ulang = lempar galat -> fetchFlowRows memakai RPC
 *    (atomik), bukan data yang mungkin tidak konsisten.
 *  - tidak strict (pemuatan layar): hasil tetap dipakai; versi yang dilaporkan ke browser adalah versi SEBELUM pembacaan, jadi browser mengambil ulang pada
 *    pengecekan versi berikutnya (bukan menunggu perubahan lain).
 *  Versi tidak bisa dibaca (migration 0049 belum jalan) = tidak ada yang bisa diperiksa, perilaku sama seperti sebelumnya. */
async function fetchFlowRowsTables(db: SupabaseClient, skipMaster: boolean, strict: boolean): Promise<{ tables: RawTables; masterIncluded: boolean }> {
  let result: { tables: RawTables; masterIncluded: boolean } | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = await readDataVersionDirect(db);
    result = await readFlowTablesOnce(db, skipMaster);
    if (before === null) return result;
    const after = await readDataVersionDirect(db);
    if (after === null || after === before) return result;
    console.warn(`getFlowSnapshot: ada tulisan masuk selama pembacaan per-tabel (versi ${before} -> ${after})${attempt === 0 ? ", membaca ulang" : ""}`);
  }
  if (strict) throw new Error("Data sedang diperbarui pengguna lain, aksi ini dibatalkan supaya tidak memakai data yang setengah berubah. Mohon ulangi dalam beberapa detik.");
  return result as { tables: RawTables; masterIncluded: boolean };
}

// Pemutus sirkuit RPC (2026-11-10): RPC snapshot sering kena batas waktu 8 dtk. Sejak jalur per-tabel menjadi jalur utama, RPC hanya dicoba kalau
// pembacaan per tabel gagal; begitu RPC kena timeout ia dilewati 5 menit supaya tidak membuang 8 dtk lagi.
const RPC_BREAKER_MS = 5 * 60_000;
let rpcSlowUntil = 0;
function rpcBreakerOpen(): boolean {
  return Date.now() < rpcSlowUntil;
}
function isTimeoutError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  if (!e) return false;
  return e.code === "57014" || /statement timeout|canceling statement|timed? ?out/i.test(e.message ?? "");
}

async function fetchFlowRows(db: SupabaseClient, skipMaster: boolean, strict = false): Promise<{ tables: RawTables; masterIncluded: boolean }> {
  let primaryFailure: unknown;
  try {
    return await fetchFlowRowsTables(db, skipMaster, strict);
  } catch (err) {
    primaryFailure = err;
  }
  console.warn("getFlowSnapshot: pembacaan per-tabel gagal, mencoba RPC snapshot —", primaryFailure instanceof Error ? primaryFailure.message : primaryFailure);
  if (rpcBreakerOpen()) throw primaryFailure;
  try {
    return await fetchFlowRowsFast(db, skipMaster);
  } catch (err) {
    if (isTimeoutError(err)) rpcSlowUntil = Date.now() + RPC_BREAKER_MS;
    console.warn("getFlowSnapshot: RPC snapshot cadangan juga gagal —", err instanceof Error ? err.message : JSON.stringify(err));
    // Yang dilaporkan adalah galat jalur utama (penyebab sebenarnya), bukan galat cadangan.
    throw primaryFailure;
  }
}

export async function getFlowSnapshot(): Promise<FlowState> {
  return (await getFlowSnapshotWithMeta({})).state;
}

/** [hemat-egress] Sama seperti getFlowSnapshot, tapi `skipMaster` boleh melewati 6 tabel master harga
 *  (hasilnya `masterIncluded: false` -> field harga di `state` KOSONG, pemanggil WAJIB menghapusnya dari hasil
 *  supaya tidak menimpa data yang sudah dipegang client). */
// [hemat-io] Cache baris snapshot di memori server, kunci = angka versi data (get_data_version, naik setiap ada tulisan).
// Versi sama => isi database identik, jadi puluhan tab/vendor yang memuat bersamaan cukup 1 kali baca database (dulu
// tiap pemuatan = 1 RPC ~2,6 dtk berisi 32 tabel; 344 kali dalam satu jam => ~15 menit waktu database). Pemuatan yang
// datang saat RPC yang sama masih berjalan ikut menunggu hasilnya (tidak memulai RPC baru). Hanya dipakai kalau pemanggil
// memberi `version` (getFlowSnapshotAction); pemanggil lain (baca-setelah-tulis di server action) tetap membaca langsung.
type FlowFetch = { tables: RawTables; masterIncluded: boolean };
type FlowCacheEntry = { version: number; wantsMaster: boolean; at: number; promise: Promise<FlowFetch> };
const FLOW_CACHE_MAX_AGE_MS = 5 * 60_000; // batas aman walau versi sama
const FLOW_STALE_MAX_AGE_MS = 15 * 60_000; // salinan lama boleh dipakai HANYA kalau pembacaan baru gagal
let flowCache: FlowCacheEntry | null = null;
let flowLastGood: { version: number; masterIncluded: boolean; at: number; fetched: FlowFetch } | null = null;

async function fetchFlowRowsCached(db: SupabaseClient, skipMaster: boolean, version: number): Promise<FlowFetch & { servedVersion: number }> {
  const now = Date.now();
  const hit = flowCache;
  if (hit && hit.version === version && (skipMaster || hit.wantsMaster) && now - hit.at < FLOW_CACHE_MAX_AGE_MS) {
    return { ...(await hit.promise), servedVersion: version };
  }
  const promise = fetchFlowRows(db, skipMaster);
  const entry: FlowCacheEntry = { version, wantsMaster: !skipMaster, at: now, promise };
  flowCache = entry;
  try {
    const fetched = await promise;
    flowLastGood = { version, masterIncluded: fetched.masterIncluded, at: Date.now(), fetched };
    return { ...fetched, servedVersion: version };
  } catch (err) {
    if (flowCache === entry) flowCache = null;
    // Database sedang kewalahan: pakai salinan terakhir yang berhasil (versi LAMA dilaporkan apa adanya supaya browser
    // mengambil ulang pada pengecekan berikutnya). Jalur per-tabel dan RPC sudah dicoba di fetchFlowRows, jadi kalau tidak ada salinan lama galat diteruskan.
    const good = flowLastGood;
    if (good && Date.now() - good.at < FLOW_STALE_MAX_AGE_MS && (skipMaster || good.masterIncluded)) {
      console.warn("getFlowSnapshot: pembacaan baru gagal, memakai salinan lama v" + good.version + " —", err instanceof Error ? err.message : err);
      return { ...good.fetched, servedVersion: good.version };
    }
    throw err;
  }
}

export async function getFlowSnapshotWithMeta(opts: { skipMaster?: boolean; version?: number | null }): Promise<{ state: FlowState; masterIncluded: boolean; servedVersion?: number }> {
  const db = supabaseServer();
  const cachedFetch = typeof opts.version === "number" ? await fetchFlowRowsCached(db, !!opts.skipMaster, opts.version) : null;
  // Tanpa `version` = pembacaan di dalam aksi tulis (keputusan tulis diambil dari data ini) -> strict. Dengan `version` = pemuatan layar.
  const fetched = cachedFetch ?? (await fetchFlowRows(db, !!opts.skipMaster, true));
  const servedVersion = cachedFetch?.servedVersion;
  const masterIncluded = fetched.masterIncluded;

  const {
    mrpRows,
    lenganGroupRows,
    lenganGroupSizeRows,
    aduanRows,
    aduanSizeRows,
    materialRowRows,
    materialPoRows,
    materialPoColorRows,
    materialPoInvoicedRows,
    maklonPoRows,
    maklonPoCancelledRows,
    invoiceRows,
    invoiceColorRows,
    invoiceRollRows,
    invoiceAddBuyRows,
    maklonInvoiceRows,
    productionBatchRows,
    productionBatchSizeRows,
    productionBatchFgSizeRows,
    productionYieldResolutionRows,
    productionResultRows,
    productionResultSizeRows,
    productionGroupMetaRows,
    deliveryKoliRows,
    deliveryKoliItemRows,
    deliveryKoliBatchRows,
    vendorInvoiceRows,
    vendorInvoiceLineRows,
    vendorInvoiceAdjustmentRows,
    vendorInvoiceMrpPaymentRows,
    ekspedisiDepositRows,
    materialPoClosureRows,
    rollSafetyRows,
    warehouseReceiptRows,
    warehouseReceiptKoliRows,
    warehouseReceiptItemRows,
    materialClaimHistoryRows,
    vendorDepositRows,
    notificationRows,
    hargaMaklonRows,
    hargaKainRows,
    hargaKainPksRows,
    entitasRows,
    supplierRows,
    vendorProduksiMasterRows,
    ekspedisiRateRows,
    itemSellingPriceRows,
    kerahMansetSettingRows,
    hargaRibRows,
    hargaKerahMansetRows,
    materialSupplierRows,
    warnaAliasRows,
    hargaFobRows,
  } = fetched.tables;

  for (const [name, res] of Object.entries({
    mrpRows,
    lenganGroupRows,
    aduanRows,
    materialRowRows,
    materialPoRows,
    maklonPoRows,
    invoiceRows,
    maklonInvoiceRows,
    productionBatchRows,
    productionResultRows,
    deliveryKoliRows,
    vendorInvoiceRows,
    notificationRows,
    hargaMaklonRows,
    hargaKainRows,
    hargaKainPksRows,
    entitasRows,
    supplierRows,
    ekspedisiRateRows,
    itemSellingPriceRows,
    kerahMansetSettingRows,
    hargaRibRows,
    hargaKerahMansetRows,
    materialSupplierRows,
    warnaAliasRows,
    hargaFobRows,
  })) {
    if (res.error) throw new Error(`getFlowSnapshot: gagal fetch ${name}: ${res.error.message}`);
  }

  // ---- MRP core: mrp + lengan_groups(+sizes) + aduan_pola_rows(+sizes) + material_rows ----
  const sizesByGroup = groupBy(lenganGroupSizeRows.data ?? [], (r) => r.lengan_group_id);
  const lenganGroupsByMrp = groupBy(lenganGroupRows.data ?? [], (r) => r.mrp_id);
  const sizesByAduan = groupBy(aduanSizeRows.data ?? [], (r) => r.aduan_row_id);
  const aduanByMrp = groupBy(aduanRows.data ?? [], (r) => r.mrp_id);
  const materialRowsByMrp = groupBy(materialRowRows.data ?? [], (r) => r.mrp_id);

  const mrpDetails: MrpDetail[] = (mrpRows.data ?? []).map((m) => {
    const mrp: Mrp = { id: m.id, kategori: m.kategori, warna: m.warna, targetDate: m.target_date, live: m.live, qty: m.qty, isFob: m.is_fob ?? undefined, brand: m.brand ?? undefined };
    const lenganGroups: LenganGroup[] = (lenganGroupsByMrp[m.id] ?? []).map((g) => ({
      id: g.id,
      warna: g.warna,
      lengan: g.lengan,
      sizes: (sizesByGroup[g.id] ?? []).map((s) => ({ size: s.size, qty: s.qty })),
      totalQty: g.total_qty,
      ribKg: Number(g.rib_kg),
      kerahKg: Number(g.kerah_kg),
      mansetKg: Number(g.manset_kg),
      rollEstimate: Number(g.roll_estimate),
      vendorDefault: g.vendor_default ?? "",
      // Migration 0058 -- kolom belum tentu ada kalau migration belum jalan; fallback "CMT" (sama
      // seperti default kolomnya di DB) supaya tidak pernah undefined di tipe LenganGroup.
      catProd: g.cat_prod === "FOB" ? "FOB" : "CMT",
      // Migration 0059.
      kategori: g.kategori ?? "",
      sentToPoAt: g.sent_to_po_at ?? undefined,
    }));
    const aduanRowsForMrp: AduanPolaRow[] = (aduanByMrp[m.id] ?? []).map((a) => ({
      id: a.id,
      lenganGroupId: a.lengan_group_id,
      warna: a.warna,
      lengan: a.lengan,
      kode: a.kode,
      qtyRoll: Number(a.qty_roll),
      sizes: (sizesByAduan[a.id] ?? []).map((s) => ({ size: s.size, qty: s.qty })),
      qty: a.qty,
      vendor: a.vendor,
      ribAllocatedRoll: a.rib_allocated_roll == null ? undefined : Number(a.rib_allocated_roll),
    }));
    const materialRows: MaterialRow[] = (materialRowsByMrp[m.id] ?? []).map((r) => ({
      id: r.id,
      lenganGroupId: r.lengan_group_id,
      warna: r.warna,
      lengan: r.lengan,
      qtyRoll: Number(r.qty_roll),
      ribKg: Number(r.rib_kg),
      kerahKg: Number(r.kerah_kg),
      mansetKg: Number(r.manset_kg),
      supplier: r.supplier,
      entitas: r.entitas ?? undefined,
      sentToPoAt: r.sent_to_po_at ?? undefined,
    }));
    const dates: MrpDates = {
      created: m.created_at,
      ppicSubmitted: m.ppic_submitted_at ?? undefined,
      ppicApproved: m.ppic_approved_at ?? undefined,
      poSent: m.po_sent_at ?? undefined,
      poApproved: m.po_approved_at ?? undefined,
      firstInvoice: m.first_invoice_at ?? undefined,
      firstPayment: m.first_payment_at ?? undefined,
    };
    return {
      mrp,
      lenganGroups,
      aduanRows: aduanRowsForMrp,
      materialRows,
      poSent: m.po_sent,
      dates,
      ppicApproval: m.ppic_approval,
      ppicRejectionNote: m.ppic_rejection_note ?? undefined,
    };
  });
  // CATATAN MIGRASI: `staticMrps` di app ASLI tidak pernah diisi oleh action manapun di
  // lib/mrp/store.ts (tetap [] selamanya, semacam state vestigial) -- beberapa halaman (mis.
  // app/mrp/ppic/page.tsx) menggabungkan `mrpDetails` + `staticMrps` jadi satu daftar baris
  // tabel, jadi kalau ini diisi mirror dari mrpDetails, setiap MRP akan tampil DOBEL (satu dari
  // mrpDetails dengan status lengkap, satu lagi dari staticMrps tanpa detail -> badge "—").
  // SENGAJA dibiarkan kosong supaya perilakunya identik dengan app lama.
  const staticMrps: Mrp[] = [];

  // ---- Material PO ----
  const colorBreakdownByPo = groupBy(materialPoColorRows.data ?? [], (r) => r.material_po_id);
  const invoicedByColorByPo = groupBy(materialPoInvoicedRows.data ?? [], (r) => r.material_po_id);
  const materialPOs: MaterialPO[] = (materialPoRows.data ?? []).map((p) => {
    const colorBreakdown: ColorBreakdown[] = (colorBreakdownByPo[p.id] ?? []).map((c) => ({
      warna: c.warna,
      lengan: c.lengan,
      rollCount: Number(c.roll_count),
      entitas: c.entitas ?? undefined,
      fakturPajak: fakturPajakFromDb(c.faktur_pajak),
      originalRollCount: c.original_roll_count == null ? undefined : Number(c.original_roll_count),
    }));
    const invoicedByColor: Record<string, number> = {};
    for (const row of invoicedByColorByPo[p.id] ?? []) invoicedByColor[row.color_key] = Number(row.invoiced_rolls);
    return {
      id: p.id,
      mrpId: p.mrp_id,
      vendorProduksi: p.vendor_produksi,
      supplier: p.supplier,
      warna: p.warna,
      lengan: p.lengan,
      colorBreakdown,
      invoicedByColor,
      rollCount: Number(p.roll_count),
      availableRolls: Number(p.available_rolls),
      invoicedRolls: Number(p.invoiced_rolls),
      amount: Number(p.amount),
      entity: p.entity ?? "",
      fakturPajak: fakturPajakFromDb(p.faktur_pajak),
      status: p.status,
      approved: p.approved,
      earlyRelease: p.early_release ? true : undefined,
      daysSincePO: p.days_since_po,
      approvalLevel: p.approval_level ?? undefined,
      approvalLog: (p.approval_log ?? []) as PoApprovalEntry[],
      approvalSubmittedAt: p.approval_submitted_at ?? undefined,
      createdAt: p.created_at ?? undefined,
      changeRequestId: p.change_request_id ?? undefined,
    };
  });

  // ---- Maklon PO ----
  const cancelledByPo = groupBy(maklonPoCancelledRows.data ?? [], (r) => r.maklon_po_id);
  const rejectRemarks: Record<string, string> = {};
  const maklonPOs: MaklonPO[] = (maklonPoRows.data ?? []).map((p) => {
    if (p.reject_remark) rejectRemarks[p.id] = p.reject_remark;
    return {
      id: p.id,
      mrpId: p.mrp_id,
      vendorProduksi: p.vendor_produksi,
      qty: p.qty,
      amount: Number(p.amount),
      entity: p.entity ?? "",
      status: p.status,
      approved: p.approved,
      earlyRelease: p.early_release ? true : undefined,
      approvalLevel: p.approval_level ?? undefined,
      approvalLog: (p.approval_log ?? []) as PoApprovalEntry[],
      approvalSubmittedAt: p.approval_submitted_at ?? undefined,
      startedColors: Array.isArray(p.started_colors) && p.started_colors.length > 0 ? (p.started_colors as string[]) : undefined,
      cancelledLines: (cancelledByPo[p.id] ?? []).map((c) => ({
        note: c.note,
        rolls: Number(c.rolls),
        warna: c.warna ?? undefined,
        lengan: c.lengan ?? undefined,
        pcs: c.pcs ?? undefined,
        from: c.from_vendor ?? undefined,
        time: c.time,
      })),
      closedAt: p.closed_at ?? undefined,
      closeReason: p.close_reason ?? undefined,
      // Migration 0059 (tahap 3 skema FOB).
      isFob: p.is_fob ?? undefined,
      kategori: p.kategori ?? undefined,
    };
  });

  // ---- Raw material invoices ----
  const colorsByInvoice = groupBy(invoiceColorRows.data ?? [], (r) => r.invoice_id);
  const rollsByColor = groupBy(invoiceRollRows.data ?? [], (r) => r.invoice_color_id);
  const addBuysByInvoice = groupBy(invoiceAddBuyRows.data ?? [], (r) => r.invoice_id);
  const materialClaimResolutions: FlowState["materialClaimResolutions"] = {};
  const materialClaimReturRequests: FlowState["materialClaimReturRequests"] = {};
  const materialClaimReturDeliveries: FlowState["materialClaimReturDeliveries"] = {};
  const materialClaimReturReceipts: FlowState["materialClaimReturReceipts"] = {};
  // A2 (flow klaim bertahap 2026-09-11): dari kolom baru claim_accepted_at / claim_replacement_*
  // (migration 0028) -- kalau migration belum di-apply, kolomnya tidak ada di `r` (undefined),
  // dict-nya tetap kosong (soft-fail, bukan crash) sampai user apply migration-nya.
  const materialClaimAcceptances: FlowState["materialClaimAcceptances"] = {};
  const materialClaimReplacements: FlowState["materialClaimReplacements"] = {};

  const safetyByRoll = new Map<string, RollSafety>();
  for (const r of rollSafetyRows.data ?? [])
    safetyByRoll.set(`${r.invoice_id}|${r.warna}|${r.lengan}|${r.roll_index}`, { targetMrpId: r.target_mrp_id ?? undefined, reason: r.reason ?? undefined, by: r.updated_by ?? undefined, at: r.updated_at ?? undefined, originCut: !!(r.effect as { origin?: unknown } | null)?.origin });
  const invoices: RawMaterialInvoice[] = (invoiceRows.data ?? []).map((inv) => {
    const colors = colorsByInvoice[inv.id] ?? [];
    const colorEntries: ColorEntry[] = [];
    const rollReceipts: Record<string, (RollReceipt | null)[]> = {};
    const rollArrivals: Record<string, (RollArrival | null)[]> = {};
    const rollSafety: Record<string, (RollSafety | null)[]> = {};
    for (const c of colors) {
      const colorKey = `${c.warna}|${c.lengan}`;
      const rolls = (rollsByColor[c.id] ?? []).sort((a, b) => a.roll_index - b.roll_index);
      // lots: kode lot per roll (item revisi 2026-09-08) -- SEKARANG diisi Procurement saat Paying
      // Voucher (lihat bookInvoiceAction), bukan lagi di-generate random di Good Receive vendor.
      colorEntries.push({
        warna: c.warna,
        lengan: c.lengan,
        hargaPerRoll: Number(c.harga_per_roll),
        rolls: rolls.map((r) => Number(r.gross_kg)),
        lots: rolls.map((r) => r.code_lot ?? ""),
        // Kode roll dari invoice supplier (FABRIKU) tersimpan sejak Paying Voucher -- Good Receive memakainya sebagai isian awal.
        ...(rolls.some((r) => r.code_roll) ? { codeRolls: rolls.map((r) => r.code_roll ?? "") } : {}),
      });
      // received_at = ditandai diterima (Good Receive, lihat markRollArrivedAction) — TIDAK lagi
      // berarti "sudah ditimbang" (itu net_kg, sekarang diisi dari Cutting lewat
      // receiveRawMaterialRollAction). Satu roll bisa "arrived" (received_at ada) tapi belum
      // "receipt" (net_kg masih null) sambil menunggu ditimbang di Cutting.
      if (safetyByRoll.size > 0 && rolls.some((r) => safetyByRoll.has(`${inv.id}|${colorKey}|${r.roll_index}`)))
        rollSafety[colorKey] = rolls.map((r) => safetyByRoll.get(`${inv.id}|${colorKey}|${r.roll_index}`) ?? null);
      rollReceipts[colorKey] = rolls.map((r) =>
        r.net_kg == null
          ? null
          : {
              netKg: Number(r.net_kg),
              receivedAt: r.received_at ?? "",
              codeRoll: r.code_roll ?? undefined,
              codeLot: r.code_lot ?? undefined,
              claimPhotoAt: r.claim_photo_at ?? undefined,
              weighConfirmedAt: r.weigh_confirmed_at ?? undefined,
              claimDefectNote: r.claim_defect_note ?? undefined,
              claimDefectAt: r.claim_defect_at ?? undefined,
            }
      );
      rollArrivals[colorKey] = rolls.map((r) =>
        r.received_at == null ? null : { arrivedAt: r.received_at, codeRoll: r.code_roll ?? undefined, codeLot: r.code_lot ?? undefined, receivedBy: r.received_by ?? undefined }
      );
      for (const r of rolls) {
        const claimKey = `${inv.id}|${c.warna}|${c.lengan}|${r.roll_index}`;
        if (r.claim_resolved_note != null) materialClaimResolutions[claimKey] = { note: r.claim_resolved_note, resolvedAt: r.claim_resolved_at ?? "" };
        if (r.claim_retur_note != null) materialClaimReturRequests[claimKey] = { note: r.claim_retur_note, requestedAt: r.claim_retur_requested_at ?? "" };
        if (r.claim_retur_delivered_at != null) materialClaimReturDeliveries[claimKey] = { note: r.claim_retur_delivered_note ?? "", deliveredAt: r.claim_retur_delivered_at };
        if (r.claim_retur_received_at != null) materialClaimReturReceipts[claimKey] = { receivedAt: r.claim_retur_received_at };
        if (r.claim_accepted_at != null) materialClaimAcceptances[claimKey] = { acceptedAt: r.claim_accepted_at };
        if (r.claim_replacement_invoice_id != null) materialClaimReplacements[claimKey] = { invoiceId: r.claim_replacement_invoice_id, at: r.claim_replacement_at ?? "" };
      }
    }
    const addBuys: AddBuyItem[] = (addBuysByInvoice[inv.id] ?? []).map((a) => ({
      id: a.id,
      item: a.item,
      warna: a.warna ?? "",
      beratKg: Number(a.berat_kg),
      hargaPerKg: a.harga_per_kg == null ? undefined : Number(a.harga_per_kg),
      totalHarga: Number(a.total_harga),
      remark: a.remark ?? "",
    }));
    const addBuyReceipts: Record<string, { receivedAt: string }> = {};
    for (const a of addBuysByInvoice[inv.id] ?? []) if (a.received_at) addBuyReceipts[a.id] = { receivedAt: a.received_at };

    return {
      id: inv.id,
      poId: inv.po_id,
      mrpId: inv.mrp_id,
      vendorProduksi: inv.vendor_produksi,
      supplier: inv.supplier,
      colorEntries,
      addBuys,
      qtyReady: Number(inv.qty_ready),
      diskon: Number(inv.diskon),
      totalBiaya: Number(inv.total_biaya),
      kodeTransaksi: inv.kode_transaksi ?? "",
      noInvoiceVendor: inv.no_invoice_vendor ?? "",
      entity: inv.entity ?? "",
      fakturPajak: fakturPajakFromDb(inv.faktur_pajak),
      status: inv.status,
      destinationVendor: inv.destination_vendor ?? "",
      bookedAt: inv.booked_at,
      // PDF-nya SENGAJA tidak ikut snapshot (13 MB dari 13,5 MB!) -- cukup penanda ada/tidaknya; isinya diambil saat
      // diklik lewat getInvoiceBuktiPvAction (migration 0066).
      buktiPvAvailable: !!(inv.bukti_pv_storage_path || inv.bukti_pv_file_name),
      buktiPvFileName: inv.bukti_pv_file_name ?? undefined,
      buktiBayarAt: inv.bukti_bayar_at ?? undefined,
      buktiBayarFileName: inv.bukti_bayar_file_name ?? undefined,
      supportFileName: inv.support_file_name ?? undefined,
      sourceClaimId: inv.source_claim_id ?? undefined,
      paidAt: inv.paid_at ?? undefined,
      paidBy: inv.paid_by ?? undefined,
      earlyRelease: inv.early_release ? true : undefined,
      txnCreatedAt: inv.txn_created_at ?? undefined,
      txnCreatedBy: inv.txn_created_by ?? undefined,
      deliveredAt: inv.delivered_at ?? undefined,
      receivedAt: inv.received_at ?? undefined,
      productionStart: inv.production_start ?? undefined,
      productionEnd: inv.production_end ?? undefined,
      rollReceipts,
      rollArrivals,
      ...(Object.keys(rollSafety).length > 0 ? { rollSafety } : {}),
      addBuyReceipts,
    };
  });

  // ---- Maklon invoice (legacy) ----
  const maklonInvoices: MaklonInvoice[] = (maklonInvoiceRows.data ?? []).map((i) => ({
    id: i.id,
    maklonPoId: i.maklon_po_id,
    mrpId: i.mrp_id,
    vendorProduksi: i.vendor_produksi,
    baseFee: Number(i.base_fee),
    penalty: Number(i.penalty),
    bonus: Number(i.bonus),
    retentionPct: Number(i.retention_pct),
    netAmount: Number(i.net_amount),
    entity: i.entity ?? "",
    status: i.status,
    note: i.note ?? "",
    submittedAt: i.submitted_at,
    approvedAt: i.approved_at ?? undefined,
    paidAt: i.paid_at ?? undefined,
  }));

  // ---- Produksi ----
  // production_batch_sizes/production_yield_resolutions belum tentu ada (butuh migration
  // 0006_production_batch_output.sql) — `.data ?? []` di bawah gracefully jadi kosong kalau
  // tabelnya belum ada, jadi TIDAK ditambahkan ke daftar error-check di atas (lihat komentar
  // serupa di query lain yang juga tidak wajib ada).
  const batchSizesByBatch = groupBy(productionBatchSizeRows.data ?? [], (r) => r.production_batch_id);
  // Revisi 2026-09-07 (HPP per roll, migration 0020) -- hasil FG AKTUAL per roll, paralel persis
  // batchSizesByBatch di atas (yang itu TARGET cutting). Tabel belum tentu ada di environment yang
  // belum di-migrate, sama seperti production_batch_sizes -- `.data ?? []` gracefully jadi kosong.
  const fgSizesByBatch = groupBy(productionBatchFgSizeRows.data ?? [], (r) => r.production_batch_id);
  const productionBatches: ProductionBatch[] = (productionBatchRows.data ?? []).map((b) => {
    const sizeRows = batchSizesByBatch[b.id] ?? [];
    const sizeQty: Record<string, number> = {};
    for (const s of sizeRows) sizeQty[s.size] = s.qty;
    const fgSizeRows = fgSizesByBatch[b.id] ?? [];
    const fgSizeQty: Record<string, number> = {};
    for (const s of fgSizeRows) fgSizeQty[s.size] = s.qty;
    return {
      id: b.id,
      mrpId: b.mrp_id,
      vendorProduksi: b.vendor_produksi,
      aduanRowId: b.aduan_row_id,
      kode: b.kode ?? "",
      warna: b.warna,
      lengan: b.lengan,
      qtyRoll: Number(b.qty_roll),
      gramasi: b.gramasi == null ? 0 : Number(b.gramasi),
      restingAt: b.resting_at ?? "",
      cuttingAt: b.cutting_at ?? undefined,
      createdAt: b.created_at,
      codeRoll: b.code_roll ?? undefined,
      setting: b.setting ?? undefined,
      sizeShifts: Array.isArray(b.size_shifts) && b.size_shifts.length > 0 ? (b.size_shifts as { from: string; to: string; qty: number }[]) : undefined,
      extraResults: Array.isArray(b.extra_results) && b.extra_results.length > 0 ? (b.extra_results as { lengan: "PENDEK" | "PANJANG"; usia: "KIDS" | "DEWASA"; size: string; qty: number; fgQty?: number; resultId?: string }[]) : undefined,
      sizeQty: sizeRows.length > 0 ? sizeQty : undefined,
      fgSizeQty: fgSizeRows.length > 0 ? fgSizeQty : undefined,
      closedAt: b.closed_at ?? undefined,
      restingBy: b.resting_by ?? undefined,
      cuttingBy: b.cutting_by ?? undefined,
      fgBy: b.fg_by ?? undefined,
      closedBy: b.closed_by ?? undefined,
      cuttingApproval: b.cutting_approval_status
        ? {
            status: b.cutting_approval_status as "PENDING" | "APPROVED" | "REJECTED",
            submittedBy: b.cutting_submitted_by ?? undefined,
            submittedAt: b.cutting_submitted_at ?? undefined,
            decidedBy: b.cutting_decided_by ?? undefined,
            decidedAt: b.cutting_decided_at ?? undefined,
            note: b.cutting_decision_note ?? undefined,
          }
        : undefined,
    };
  });
  const productionYieldResolutions: Record<string, ProductionYieldResolution> = {};
  for (const r of productionYieldResolutionRows.data ?? []) {
    productionYieldResolutions[r.production_batch_id] = { note: r.note, resolvedAt: r.resolved_at };
  }

  const sizesByResult = groupBy(productionResultSizeRows.data ?? [], (r) => r.production_result_id);
  const productionResults: ProductionResult[] = (productionResultRows.data ?? []).map((r) => {
    const sizeQty: Record<string, number> = {};
    for (const s of sizesByResult[r.id] ?? []) sizeQty[s.size] = s.qty;
    return {
      id: r.id,
      groupKey: r.group_key,
      mrpId: r.mrp_id,
      vendorProduksi: r.vendor_produksi,
      poId: r.po_id,
      warna: r.warna,
      lengan: r.lengan,
      kind: r.kind,
      sizeQty,
      recordedAt: r.recorded_at,
      note: r.note ?? undefined,
      usia: r.usia ?? undefined,
    };
  });

  const productionGroupMeta: ProductionGroupMeta[] = (productionGroupMetaRows.data ?? []).map((g) => ({
    groupKey: g.group_key,
    mrpId: g.mrp_id,
    vendorProduksi: g.vendor_produksi,
    warna: g.warna,
    lengan: g.lengan,
    fgConfirmedAt: g.fg_confirmed_at ?? undefined,
    doneAt: g.done_at ?? undefined,
    remarkSisaReject: g.remark_sisa_reject ?? undefined,
    rejectMaterialQty: g.reject_material_qty ?? undefined,
    rejectProsesQty: g.reject_proses_qty ?? undefined,
  }));

  // ---- Delivery ----
  const itemsByKoli = groupBy(deliveryKoliItemRows.data ?? [], (r) => r.delivery_koli_id);
  // Revisi 2026-09-07 (HPP per roll, migration 0020) -- roll (ProductionBatch) mana saja yang
  // masuk koli ini. Tabel belum tentu ada di environment yang belum di-migrate, `.data ?? []`
  // gracefully jadi kosong sama seperti tabel opsional lain di file ini.
  const batchIdsByKoli = groupBy(deliveryKoliBatchRows.data ?? [], (r) => r.delivery_koli_id);
  const deliveryKolis: DeliveryKoli[] = (deliveryKoliRows.data ?? []).map((k) => ({
    id: k.id,
    mrpId: k.mrp_id,
    vendorProduksi: k.vendor_produksi,
    ekspedisi: k.ekspedisi ?? "",
    noKoli: k.no_koli ?? "",
    items: (itemsByKoli[k.id] ?? []).map<DeliveryKoliItem>((it) => ({
      warna: it.warna,
      lengan: it.lengan,
      size: it.size,
      qty: it.qty,
      kind: it.kind,
      usia: it.usia ?? undefined,
      sourceBatchId: it.source_batch_id ?? undefined,
    })),
    beratKoli: k.berat_koli == null ? undefined : Number(k.berat_koli),
    createdBy: k.created_by ?? undefined,
    shippedBy: k.shipped_by ?? undefined,
    deliveredAt: k.delivered_at ?? undefined,
    createdAt: k.created_at,
    sourceBatchIds: (batchIdsByKoli[k.id] ?? []).map((r) => r.production_batch_id),
    ekspedisiNote: k.ekspedisi_note ?? undefined,
    ekspedisiNoteAt: k.ekspedisi_note_at ?? undefined,
    resiGroupId: k.resi_group_id ?? undefined,
    noResi: k.no_resi ?? undefined,
    resiInvoicedAt: k.resi_invoiced_at ?? undefined,
    wmsReceivedAt: k.wms_received_at ?? undefined,
    grAt: k.gr_at ?? undefined,
    grBy: k.gr_by ?? undefined,
    grNote: k.gr_note ?? undefined,
    ekspedisiInvoice: k.ekspedisi_invoice ?? undefined,
  }));

  // ---- Vendor invoice ----
  const linesByInvoice = groupBy(vendorInvoiceLineRows.data ?? [], (r) => r.vendor_invoice_id);
  const adjustmentsByInvoice = groupBy(vendorInvoiceAdjustmentRows.data ?? [], (r) => r.vendor_invoice_id);
  const mrpPaymentsByInvoice = groupBy(vendorInvoiceMrpPaymentRows.data ?? [], (r) => r.invoice_id);
  const vendorInvoices: VendorInvoice[] = (vendorInvoiceRows.data ?? []).map((v) => ({
    id: v.id,
    vendorProduksi: v.vendor_produksi,
    lines: (linesByInvoice[v.id] ?? []).map<VendorInvoiceLine>((l) => ({
      mrpId: l.mrp_id,
      warna: l.warna,
      lengan: l.lengan,
      usia: l.usia ?? undefined,
      qty: l.qty,
      ratePerPc: Number(l.rate_per_pc),
      amount: Number(l.amount),
    })),
    totalTagihan: Number(v.total_tagihan),
    netTagihan: Number(v.net_tagihan),
    adjustments: (adjustmentsByInvoice[v.id] ?? []).map<VendorInvoiceAdjustment>((a) => ({
      id: a.id,
      kind: a.kind,
      label: a.label,
      amount: Number(a.amount),
      note: a.note ?? undefined,
      addedAt: a.added_at,
      imageCount: Number(a.image_count ?? 0),
      videoCount: Number(a.video_count ?? 0),
      mrpId: a.mrp_id ?? undefined,
    })),
    status: v.status,
    note: v.note ?? undefined,
    submittedAt: v.submitted_at,
    submittedBy: v.submitted_by ?? undefined,
    approvedAt: v.approved_at ?? undefined,
    paidAt: v.paid_at ?? undefined,
    dueDate: v.due_date ?? undefined,
    ongkirTotal: v.ongkir_total == null ? undefined : Number(v.ongkir_total),
    buktiBayarAt: v.bukti_bayar_at ?? undefined,
    buktiBayarFileName: v.bukti_bayar_file_name ?? undefined,
    proposal: v.proposal ?? undefined,
    paidBy: v.paid_by ?? undefined,
    approvedBy: v.approved_by ?? undefined,
    txnCreatedAt: v.txn_created_at ?? undefined,
    txnCreatedBy: v.txn_created_by ?? undefined,
    mrpPayments: mrpPaymentsByInvoice[v.id]?.map<VendorInvoiceMrpPayment>((p) => ({
      mrpId: p.mrp_id,
      dueDate: p.due_date ?? undefined,
      txnCreatedAt: p.txn_created_at ?? undefined,
      txnCreatedBy: p.txn_created_by ?? undefined,
      paidAt: p.paid_at ?? undefined,
      paidBy: p.paid_by ?? undefined,
      buktiBayarAt: p.bukti_bayar_at ?? undefined,
      buktiBayarFileName: p.bukti_bayar_file_name ?? undefined,
    })),
  }));

  // ---- Warehouse (migration 0031) -- pola sama deliveryKoliBatchRows di atas, tabel belum tentu
  // ada di environment yang belum di-migrate, `.data ?? []` gracefully jadi kosong. ----
  const koliIdsByReceipt = groupBy(warehouseReceiptKoliRows.data ?? [], (r) => r.warehouse_receipt_id);
  const itemsByReceipt = groupBy(warehouseReceiptItemRows.data ?? [], (r) => r.warehouse_receipt_id);
  const warehouseReceipts: WarehouseReceipt[] = (warehouseReceiptRows.data ?? []).map((r) => ({
    id: r.id,
    resiGroupId: r.resi_group_id,
    mrpId: r.mrp_id,
    vendorProduksi: r.vendor_produksi,
    vendorInvoiceId: r.vendor_invoice_id ?? undefined,
    receivedAt: r.received_at,
    note: r.note ?? undefined,
    createdAt: r.created_at,
    koliIds: (koliIdsByReceipt[r.id] ?? []).map((k) => k.delivery_koli_id),
    items: (itemsByReceipt[r.id] ?? []).map<WarehouseReceiptItem>((it) => ({
      warna: it.warna,
      lengan: it.lengan,
      size: it.size,
      kind: it.kind,
      qty: it.qty,
      hppPerItem: Number(it.hpp_per_item),
      deliveryKoliId: it.delivery_koli_id ?? undefined,
      sourceBatchId: it.source_batch_id ?? undefined,
    })),
  }));

  // ---- Arsip/histori klaim selisih berat (lihat migration 0011_material_claim_history.sql) ----
  const materialClaimHistory: MaterialClaimHistory[] = (materialClaimHistoryRows.data ?? []).map((h) => ({
    id: h.id,
    invoiceId: h.invoice_id,
    poId: h.po_id ?? undefined,
    mrpId: h.mrp_id ?? undefined,
    supplier: h.supplier ?? undefined,
    vendorProduksi: h.vendor_produksi ?? undefined,
    warna: h.warna,
    lengan: h.lengan,
    rollIndex: h.roll_index,
    codeRoll: h.code_roll ?? undefined,
    codeLot: h.code_lot ?? undefined,
    grossKg: Number(h.gross_kg),
    claimedNetKg: h.claimed_net_kg == null ? undefined : Number(h.claimed_net_kg),
    diffKg: h.diff_kg == null ? undefined : Number(h.diff_kg),
    pct: h.pct == null ? undefined : Number(h.pct),
    reason: h.reason ?? "BERAT",
    defectNote: h.defect_note ?? undefined,
    claimedAt: h.claimed_at,
    returNote: h.retur_note ?? undefined,
    returRequestedAt: h.retur_requested_at ?? undefined,
    returDeliveredNote: h.retur_delivered_note ?? undefined,
    returDeliveredAt: h.retur_delivered_at ?? undefined,
    returReceivedAt: h.retur_received_at ?? undefined,
    resolvedAt: h.resolved_at ?? undefined,
    resolvedNote: h.resolved_note ?? undefined,
    resolutionKind: h.resolution_kind ?? undefined,
    resolvedNetKg: h.resolved_net_kg == null ? undefined : Number(h.resolved_net_kg),
    resolvedCodeRoll: h.resolved_code_roll ?? undefined,
    claimPhotoAt: h.claim_photo_at ?? undefined,
    replacementInvoiceId: h.replacement_invoice_id ?? undefined,
  }));

  // ---- Saldo deposit vendor (lihat migration 0018_claim_reorder_vendor_deposit.sql) ----
  const vendorDeposits: VendorDepositEntry[] = (vendorDepositRows.data ?? []).map((d) => ({
    id: d.id,
    supplier: d.supplier,
    kind: d.kind,
    amount: Number(d.amount),
    sourceClaimId: d.source_claim_id ?? undefined,
    sourceInvoiceId: d.source_invoice_id ?? undefined,
    note: d.note ?? undefined,
    createdAt: d.created_at,
  }));

  // ---- Deposit Ekspedisi (migration 0100) ----
  const materialPoClosures: MaterialPoClosure[] = (materialPoClosureRows.data ?? []).map((c) => ({
    id: c.id,
    materialPoId: c.material_po_id,
    mrpId: c.mrp_id ?? undefined,
    vendorProduksi: c.vendor_produksi ?? undefined,
    supplier: c.supplier ?? undefined,
    warna: c.warna,
    lengan: c.lengan,
    rolls: Number(c.rolls ?? 0),
    pcs: c.pcs == null ? undefined : Number(c.pcs),
    reason: c.reason ?? undefined,
    newSupplier: c.new_supplier ?? undefined,
    closedBy: c.closed_by ?? undefined,
    closedAt: c.closed_at ?? undefined,
    reopenedAt: c.reopened_at ?? undefined,
    reopenedBy: c.reopened_by ?? undefined,
    aduanAdjusted: c.aduan_cut != null,
  }));
  const ekspedisiDeposits: EkspedisiDepositEntry[] = (ekspedisiDepositRows.data ?? []).map((d) => ({
    id: d.id,
    ekspedisi: d.ekspedisi,
    kind: d.kind,
    amount: Number(d.amount),
    sourceKey: d.source_key ?? undefined,
    note: d.note ?? undefined,
    createdBy: d.created_by ?? undefined,
    createdAt: d.created_at,
  }));

  // ---- Notifikasi ----
  const notifications: Notification[] = (notificationRows.data ?? []).map((n) => ({
    id: n.id,
    text: n.text,
    time: n.time,
    audience: n.audience ?? [],
    vendorId: n.vendor_id ?? undefined,
    read: n.read,
  }));

  // ---- Master data ----
  const hargaMaklon: HargaMaklonRow[] = (hargaMaklonRows.data ?? []).map((r) => ({
    id: r.id,
    kodeVendor: r.kode_vendor,
    namaVendor: r.nama_vendor,
    tipeLengan: r.tipe_lengan,
    jenisHarga: r.jenis_harga,
    kapasitasMin: r.kapasitas_min ?? undefined,
    kapasitasMax: r.kapasitas_max ?? undefined,
    harga: Number(r.harga),
    updatedAt: r.updated_at ?? undefined,
  }));
  const hargaKain: HargaKainRow[] = (hargaKainRows.data ?? []).map((r) => ({
    id: r.id,
    kodeSupplier: r.kode_supplier,
    namaSupplier: r.nama_supplier,
    kategori: r.kategori,
    warna: r.warna,
    hargaPerKg: Number(r.harga_per_kg),
    updatedAt: r.updated_at ?? undefined,
  }));
  const hargaKainPks: HargaKainPksRow[] = (hargaKainPksRows.data ?? []).map((r) => ({
    id: r.id,
    kodeSupplier: r.kode_supplier,
    kategori: r.kategori,
    warna: r.warna,
    satuan: r.satuan,
    tonaseMin: r.tonase_min == null ? undefined : Number(r.tonase_min),
    tonaseMax: r.tonase_max == null ? undefined : Number(r.tonase_max),
    hargaPerKg: Number(r.harga_per_kg),
    updatedAt: r.updated_at ?? undefined,
  }));
  const entitasList: EntitasRow[] = (entitasRows.data ?? []).map((r) => ({ id: r.id, nama: r.nama, updatedAt: r.updated_at ?? undefined }));
  const supplierList: SupplierRow[] = (supplierRows.data ?? []).map((r) => ({ id: r.id, nama: r.nama, updatedAt: r.updated_at ?? undefined }));
  // Kolom `price_per_kg` bertipe `numeric` Postgres -- bisa datang sebagai string lewat PostgREST,
  // `Number(...)` wajib di sini (sama seperti kolom numeric lain di file ini).
  const ekspedisiRates: EkspedisiRateRow[] = (ekspedisiRateRows.data ?? []).map((r) => ({ id: r.id, nama: r.nama, pricePerKg: Number(r.price_per_kg), updatedAt: r.updated_at ?? undefined }));
  // Harga jual per item, seed sekali (lihat migration 0035) -- `price` numeric Postgres, `Number(...)`
  // wajib sama seperti kolom numeric lain di file ini.
  const itemSellingPrices: ItemSellingPriceRow[] = (itemSellingPriceRows.data ?? []).map((r) => ({
    id: r.id,
    kategori: r.kategori,
    sku: r.sku,
    itemName: r.item_name,
    warna: r.warna,
    lengan: r.lengan as ItemSellingPriceRow["lengan"],
    size: r.size,
    price: Number(r.price),
    updatedAt: r.updated_at ?? undefined,
  }));
  // Master Data "Harga RIB" (migration 0037) -- `harga_per_kg` numeric Postgres, `Number(...)` wajib.
  const hargaRib: HargaRibRow[] = (hargaRibRows.data ?? []).map((r) => ({
    id: r.id,
    kodeSupplier: r.kode_supplier,
    namaSupplier: r.nama_supplier,
    warna: r.warna,
    hargaPerKg: Number(r.harga_per_kg),
    updatedAt: r.updated_at ?? undefined,
  }));
  // Master Data "Harga Kerah/Manset per Supplier" (migration 0038) -- kolom harga numeric, `Number(...)` wajib.
  const hargaKerahManset: HargaKerahMansetRow[] = (hargaKerahMansetRows.data ?? []).map((r) => ({
    id: r.id,
    kodeSupplier: r.kode_supplier,
    namaSupplier: r.nama_supplier,
    hargaKerahPerKg: Number(r.harga_kerah_per_kg),
    hargaMansetPerKg: Number(r.harga_manset_per_kg),
    updatedAt: r.updated_at ?? undefined,
  }));
  // Master Data "Vendor & Supplier" > Supplier Material (migration 0042, kolom `kode` dihapus di
  // 0043 -- lihat catatan di masterData.ts) -- daftar pilihan dropdown Harga Kain/Kain PKS/RIB/
  // Kerah-Manset.
  const materialSuppliers: MaterialSupplierRow[] = (materialSupplierRows.data ?? []).map((r) => ({
    id: r.id,
    nama: r.nama,
    updatedAt: r.updated_at ?? undefined,
  }));
  // Master Data "Harga FOB" (migration 0058) -- `harga_per_pcs` numeric Postgres, `Number(...)` wajib.
  const hargaFob: HargaFobRow[] = (hargaFobRows.data ?? []).map((r) => ({
    id: r.id,
    vendorProduksi: r.vendor_produksi,
    item: r.item,
    hargaPerPcs: Number(r.harga_per_pcs),
    updatedAt: r.updated_at ?? undefined,
  }));
  // Master Data "Alias Warna" (migration 0051) -- lihat catatan lengkap di WarnaAliasRow (masterData.ts).
  const warnaAliases: WarnaAliasRow[] = (warnaAliasRows.data ?? []).map((r) => ({
    id: r.id,
    mrpWarna: r.mrp_warna,
    skuWarna: r.sku_warna,
    catatan: r.catatan ?? undefined,
    updatedAt: r.updated_at ?? undefined,
  }));
  // Master Data "Kerah/Manset" (konversi pcs->kg + harga/kg, migration 0036) -- `kg_per_pcs`/
  // `harga_per_kg` numeric Postgres, `Number(...)` wajib sama seperti kolom numeric lain di file ini.
  const kerahMansetSettings: KerahMansetSettingRow[] = (kerahMansetSettingRows.data ?? []).map((r) => ({
    kind: r.kind as "KERAH" | "MANSET" | "RIB",
    kgPerPcs: Number(r.kg_per_pcs),
    hargaPerKg: Number(r.harga_per_kg),
    updatedAt: r.updated_at ?? undefined,
  }));
  // ---- Vendor produksi (kategori & kapasitas mingguan asli, lihat migration 0019) ----
  const vendorProduksiList: VendorProduksiMasterRow[] = (vendorProduksiMasterRows.data ?? []).map((r) => ({
    id: r.id,
    name: r.name,
    kategori: r.kategori ?? undefined,
    weeklyCapacity: Number(r.base_capacity ?? 0),
    updatedAt: r.updated_at ?? undefined,
  }));

  const state: FlowState = {
    mrpDetails,
    staticMrps,
    materialPOs,
    maklonPOs,
    invoices,
    maklonInvoices,
    productionBatches,
    productionResults,
    deliveryKolis,
    vendorInvoices,
    warehouseReceipts,
    notifications,
    productionGroupMeta,
    rejectRemarks,
    materialClaimResolutions,
    materialClaimReturRequests,
    materialClaimReturDeliveries,
    materialClaimReturReceipts,
    materialClaimAcceptances,
    materialClaimReplacements,
    materialClaimHistory,
    vendorDeposits,
    ekspedisiDeposits,
    materialPoClosures,
    vendorProduksiList,
    productionYieldResolutions,
    hargaMaklon,
    hargaKain,
    hargaKainPks,
    entitasList,
    supplierList,
    ekspedisiRates,
    itemSellingPrices,
    kerahMansetSettings,
    hargaRib,
    hargaKerahManset,
    materialSuppliers,
    warnaAliases,
    hargaFob,
    hydrated: true,
    // `busy` bukan bagian data Supabase -- ini murni flag client-side (lihat withBusyTracking di
    // lib/mrp/store.ts). Nilainya di sini tidak penting: hydrate()/refresh() selalu men-spread
    // snapshot penuh, tapi refresh() SENGAJA menyalin field lain (bukan busy) supaya tidak
    // menimpa flag yang lagi di-set true oleh action pemanggilnya -- lihat komentar di refresh().
    busy: false,
  };
  return { state, masterIncluded, servedVersion };
}

function groupBy<T, K extends string | number>(rows: T[], keyFn: (row: T) => K): Record<K, T[]> {
  const out = {} as Record<K, T[]>;
  for (const row of rows) {
    const key = keyFn(row);
    (out[key] ??= []).push(row);
  }
  return out;
}
