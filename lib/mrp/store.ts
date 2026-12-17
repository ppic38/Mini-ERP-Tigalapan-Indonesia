import { create } from "zustand";
import { alertDialog } from "@/components/ui/confirm-dialog";
import type {
  AddBuyItem,
  AduanPolaRow,
  ColorEntry,
  DeliveryKoli,
  DeliveryKoliItem,
  Lengan,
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
  Usia,
  VendorDepositEntry,
  EkspedisiDepositEntry,
  MaterialPoClosure,
  VendorInvoice,
  VendorInvoiceAdjustmentKind,
  WarehouseReceipt,
  CuttingExtra,
} from "./types";
import type { ParsedMrpImport } from "./parseImport";
import type { EkspedisiRateRow, EntitasRow, HargaFobRow, HargaKainPksRow, HargaKainRow, HargaKerahMansetRow, HargaMaklonRow, HargaRibRow, ItemSellingPriceRow, KerahMansetSettingRow, MaterialSupplierRow, SupplierRow, VendorProduksiMasterRow, WarnaAliasRow } from "./masterData";
import { DEFAULT_WEIGHT_TOLERANCE_PCT, invoiceAwaitingPayment, localDateString, registerRollTargetSource, setWarnaAliasesForPricing, setWeightTolerancePct } from "./derive";

/** Pesan gagal aksi (dulu window.alert) -- dialog buatan sendiri, tidak memblokir alur kode. */
function notifyError(message: string): void {
  void alertDialog({ title: "Perhatian", message, tone: "danger" });
}
import * as rawActions from "./actions";
import { isSplitInvoice, parsePartKey, patchMrpPayments, vendorInvoiceMrpIds } from "./vendorInvoiceParts";
import { poApprovalState, type ApprovalRole, type PoApprovalEntry } from "./poApproval";
import type { SkuImportInputRow, SkuImportSummary, WarnaAliasImportInputRow, HargaKainImportInputRow, SavePaymentProposalInput, SafetyRollRef, SafetyOpts } from "./actions";
import { unwrapAction } from "./action-result";

// Setiap Server Action di lib/mrp/actions.ts lempar Error("Unauthorized: ...") / Error("Forbidden:
// ...") kalau sesi login tidak valid/kedaluwarsa/salah role (lihat requireSession/
// requireInternalRole di lib/auth/session.ts). Tanpa penanganan ini, error itu jadi unhandled
// promise rejection di event handler halaman -> Next.js dev overlay nge-crash SELURUH halaman
// (bukan cuma gagal aksi yang barusan diklik).
//
// PERNAH dicoba pakai `new Proxy(rawActions, {...})` supaya tidak perlu ubah satu-satu di ~40
// tempat -- TERNYATA CRASH TOTAL di production build (tidak kelihatan di `next dev`/`tsc`!):
// export Server Action hasil bundling "use server" di production adalah properti non-writable +
// non-configurable pada namespace modul, dan spesifikasi Proxy MEWAJIBKAN `get` trap mengembalikan
// NILAI PERSIS SAMA untuk properti seperti itu -- Proxy saya mengembalikan fungsi WRAPPER (beda
// referensi), jadi browser melempar
// `TypeError: 'get' on proxy: property 'xxxAction' is a read-only and non-configurable data
// property on the proxy target but the proxy did not return its actual value`
// untuk SETIAP pemanggilan actions.xxxAction(...) -- akibatnya semua Server Action gagal total di
// production walau `npm run build` & `tsc --noEmit` sama sekali tidak mendeteksinya (murni runtime
// invariant JS, bukan type error). Diganti objek BIASA (bukan Proxy) berisi salinan tiap fungsi
// yang sudah dibungkus try/catch -- tidak men-trap akses ke modul asli sama sekali, jadi tidak
// kena invariant itu.
let redirectingForAuthError = false;
// Logout disengaja (revisi 2026-10-12, owner: "saat logout dari vendor produksi dilempar ke halaman pilih modul, harusnya ke login
// vendor"): cookie sesi sengaja dihapus, jadi aksi yang masih berjalan/antre pada saat itu akan gagal "Unauthorized" -- itu BUKAN
// sesi kedaluwarsa, tidak boleh memunculkan dialog "Sesi berakhir" maupun menyeret halaman ke "/". Penanda ini berlaku 10 detik.
let intentionalLogoutUntil = 0;
export function markIntentionalLogout(): void {
  intentionalLogoutUntil = Date.now() + 10_000;
}
export function clearIntentionalLogout(): void {
  intentionalLogoutUntil = 0;
}
// Bug fix (2026-09-06): race condition "Tandai diterima 4 baris cepat-cepat -> 2 baris sempat
// balik lagi jadi belum diterima, lalu balik sendiri jadi diterima". Root cause: tiap action
// optimistic (assignMaterialSupplier, markRollArrived, dkk) memanggil backgroundRefresh() begitu
// TULISANNYA SENDIRI selesai -- kalau user klik beberapa roll berdekatan, klik roll-3 bisa selesai
// (server confirm) DULUAN dan langsung fetch ulang snapshot PENUH, padahal tulisan roll-4 (dari
// klik berikutnya) masih di tengah jalan di server. Snapshot yang diambil saat itu masih versi
// LAMA (belum ikut roll-4), dan `set()`-nya MENIMPA BALIK state Zustand -- termasuk patch
// optimistic roll-4 yang sudah benar duluan di layar -- sampai refresh KEDUA (dipicu oleh
// backgroundRefresh milik klik roll-4 sendiri) datang membetulkannya lagi beberapa saat kemudian.
// Ini bukan soal 1 action tertentu, tapi soal KAPAN snapshot boleh diambil relatif ke SEMUA
// action lain yang mungkin masih berjalan bersamaan -- makanya di-perbaiki di sini (guardAction,
// satu-satunya titik yang membungkus SEMUA pemanggilan actions.xxxAction(...) tanpa kecuali),
// bukan diulang manual di setiap action satu-satu. Counter di bawah menghitung "berapa banyak
// actions.xxxAction() yang tulisannya masih berjalan SEKARANG" (getFlowSnapshotAction sengaja
// TIDAK dihitung -- itu baca, bukan tulis, dan refresh() sendiri lewat sini juga; menghitungnya
// bikin backgroundRefresh menunggu dirinya sendiri).
let inFlightWriteCount = 0;
// Fix flicker (2026-09-19, owner: "tombol Terima masih flicker"): guard inFlightWriteCount di atas
// cuma melindungi SEBELUM fetch snapshot dimulai. Kalau user klik roll berikutnya SAAT snapshot
// masih di perjalanan (fetch ~0,6-1,4 detik), snapshot itu diambil sebelum tulisan barunya ada,
// lalu set()-nya menimpa patch optimistic klik terbaru -> baris sempat balik "belum diterima"
// sampai refresh berikutnya datang. writeEpoch naik SETIAP ada tulisan baru dimulai; refresh()
// membuang snapshot yang diambil selama epoch berubah (tulisan itu punya refresh sendiri).
let writeEpoch = 0;
// [hemat-egress] Angka versi data (migration 0049) pada snapshot terakhir yang berhasil dimuat. null =
// belum diketahui / migration belum jalan -> refreshIfChanged() selalu ambil snapshot penuh.
let lastDataVersion: number | null = null;
// [hemat-egress] Versi tabel master harga (migration 0050) yang datanya SUDAH dipegang store. Dikirim ke
// server supaya 6 tabel master harga tidak ditarik ulang kalau tidak berubah. null = belum diketahui.
let lastMasterVersion: number | null = null;
// [refresh-per-bagian 2026-11-20] Penanda isi (hash) tiap bagian snapshot yang sudah dipegang store, dan objek bagian itu SAAT diterima dari server.
// refresh() hanya mengirim penanda untuk bagian yang objeknya MASIH sama dengan yang diterima (berarti belum diubah lokal, mis. oleh patch optimistic);
// server membalas hanya bagian yang isinya beda, jadi bagian lain tetap objek yang sama (turunan yang bergantung padanya tidak dihitung ulang).
// Bagian yang pernah diubah lokal selalu diminta ulang penuh -- patch sementara tidak mungkin tertinggal. Lihat lib/mrp/sliceSync.ts.
let lastSliceTokens: Record<string, string> = {};
let appliedSliceRefs: Record<string, unknown> = {};
// Naik setiap penanda/state hasil server diterapkan atau dilupakan. Dua refresh() yang berjalan bersamaan (poll + refresh setelah aksi) bisa selesai terbalik urutan:
// balasan yang menghilangkan bagian "sama dengan penanda" itu dihitung terhadap penanda LAMA, padahal refresh lain sudah mengganti bagian itu. refresh() membuang balasan
// yang penandanya sudah kedaluwarsa (generasi berubah selagi balasan di perjalanan) dan mengulang dengan penanda baru.
let sliceGeneration = 0;
function trustedSliceTokens(state: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, token] of Object.entries(lastSliceTokens)) {
    if (key in state && state[key] === appliedSliceRefs[key]) out[key] = token;
  }
  return out;
}
function rememberAppliedSlices(tokens: Record<string, string>, state: Record<string, unknown>) {
  lastSliceTokens = { ...lastSliceTokens, ...tokens };
  for (const key of Object.keys(tokens)) appliedSliceRefs[key] = state[key];
  sliceGeneration++;
}
function forgetAppliedSlices() {
  lastSliceTokens = {};
  appliedSliceRefs = {};
  sliceGeneration++;
}
// Fix (feedback batch 2026-09-10, item 6/10 "tombol ngeflick"): dipakai oleh refresh() di bawah
// supaya SEMUA pemanggilnya (bukan cuma scheduleRefresh/backgroundRefresh) menunggu semua tulisan
// yang sedang berlangsung selesai dulu sebelum fetch snapshot -- lihat catatan panjang di refresh().
function waitForNoInFlightWrites(): Promise<void> {
  return new Promise((resolve) => {
    function check() {
      if (inFlightWriteCount <= 0) {
        resolve();
        return;
      }
      setTimeout(check, 120);
    }
    check();
  });
}
// BUG FIX 2026-09-11 (owner: "kenapa fitur reset data tidak bisa bekerja?"): `alertOnAuthError`
// param baru -- SEBELUMNYA guardAction selalu memicu alert+redirect untuk SEMUA action begitu
// errornya "Unauthorized"/"Forbidden", TERMASUK getFlowSnapshotAction (dipanggil dari
// StoreHydrator saat mount/focus/poll -- lihat components/shell/store-hydrator.tsx). Snapshot itu
// SENGAJA gagal diam-diam di halaman publik (mis. "/" sebelum login sama sekali) -- komentar
// store-hydrator.tsx sendiri bilang begitu -- tapi guardAction MENYELA error itu duluan sebelum
// sempat sampai ke `.catch(() => {})` milik StoreHydrator, jadi malah muncul alert "sesi
// kedaluwarsa" + `window.location.href = "/"` di halaman "/" itu SENDIRI -- yang karena sudah di
// "/", ganti jadi RELOAD, me-remount StoreHydrator, memicu fetchNow(force=true) lagi, Unauthorized
// lagi, alert lagi -- infinite reload loop tiap kunjungan anonim/sesi kedaluwarsa, bukan cuma soal
// reset data (tapi bikin apa pun yang butuh sesi valid, termasuk klik "Reset data" sendiri, terasa
// "tidak bekerja" karena halaman keburu reload sebelum aksinya sempat diproses). Sekarang
// getFlowSnapshotAction TIDAK memicu alert -- errornya di-throw apa adanya, dibiarkan diserap
// pemanggilnya sendiri (StoreHydrator/scheduleRefresh, keduanya sudah py try/catch sendiri).
// Action LAIN (termasuk resetAllAction) TETAP memicu alert seperti sebelumnya -- itu memang
// signal yang benar kalau sesi mati DI TENGAH pemakaian aktif.
function guardAction<Args extends unknown[], R>(
  fn: (...args: Args) => Promise<R>,
  countInFlight: boolean,
  alertOnAuthError: boolean
): (...args: Args) => Promise<R> {
  return async (...args: Args) => {
    if (countInFlight) {
      inFlightWriteCount++;
      writeEpoch++;
    }
    try {
      return await fn(...args);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (alertOnAuthError && typeof window !== "undefined" && (message.startsWith("Unauthorized") || message.startsWith("Forbidden")) && Date.now() < intentionalLogoutUntil) {
        // Logout yang disengaja sedang berjalan: abaikan senyap, halaman sudah diarahkan ke login oleh pemanggil logout.
        return undefined as R;
      }
      if (alertOnAuthError && typeof window !== "undefined" && (message.startsWith("Unauthorized") || message.startsWith("Forbidden"))) {
        // Aksi yang gagal biasanya diikuti get().refresh() (juga dibungkus guardAction) -- tanpa
        // guard ini, refresh() akan gagal dengan error sesi yang SAMA lagi dan memicu alert +
        // redirect kedua. Cukup sekali per navigasi.
        if (!redirectingForAuthError) {
          redirectingForAuthError = true;
          await alertDialog({ title: "Sesi berakhir", message: "Sesi login Anda sudah tidak valid/kedaluwarsa. Anda akan diarahkan ke halaman login ulang.", tone: "danger" });
          // Portal vendor punya halaman login sendiri; modul internal memakai halaman pilih modul ("/").
          window.location.href = window.location.pathname.startsWith("/vendor-maklon") ? "/vendor-maklon/login" : "/";
        }
        return undefined as R;
      }
      throw err;
    } finally {
      if (countInFlight) inFlightWriteCount--;
    }
  };
}

const actions = Object.fromEntries(
  Object.entries(rawActions).map(([key, fn]) => [
    key,
    guardAction(fn as (...args: unknown[]) => Promise<unknown>, key !== "getFlowSnapshotAction" && key !== "getDataVersionAction", key !== "getFlowSnapshotAction" && key !== "getDataVersionAction"),
  ])
) as typeof rawActions;

export type MrpDates = {
  created: string;
  ppicSubmitted?: string;
  ppicApproved?: string;
  poSent?: string;
  poApproved?: string;
  firstInvoice?: string;
  firstPayment?: string;
};

export type PpicApprovalStatus = "DRAFT" | "WAITING_PPIC_APPROVAL" | "PPIC_APPROVED" | "REJECTED";

export type MrpDetail = {
  mrp: Mrp;
  lenganGroups: LenganGroup[];
  aduanRows: AduanPolaRow[];
  materialRows: MaterialRow[];
  poSent: boolean;
  dates: MrpDates;
  ppicApproval: PpicApprovalStatus;
  ppicRejectionNote?: string;
};

export type FlowState = {
  mrpDetails: MrpDetail[];
  staticMrps: Mrp[];
  materialPOs: MaterialPO[];
  maklonPOs: MaklonPO[];
  invoices: RawMaterialInvoice[];
  maklonInvoices: MaklonInvoice[];
  productionBatches: ProductionBatch[];
  productionResults: ProductionResult[];
  deliveryKolis: DeliveryKoli[];
  vendorInvoices: VendorInvoice[];
  /** Spec Portal Warehouse (migration 0031) -- arsip penerimaan gudang, 1 entri = 1 resi group
   *  yang sudah "Bongkar" (lihat receiveWarehouseResiGroupAction). */
  warehouseReceipts: WarehouseReceipt[];
  notifications: Notification[];
  productionGroupMeta: ProductionGroupMeta[];
  rejectRemarks: Record<string, string>;
  materialClaimResolutions: Record<string, { note: string; resolvedAt: string }>;
  materialClaimReturRequests: Record<string, { note: string; requestedAt: string }>;
  /** Procurement menandai roll pengganti (hasil "Minta Retur") sudah dikirim ke vendor — tahap
   *  antara "Retur diminta" dan vendor benar2 timbang ulang di Cutting (lihat
   *  markMaterialClaimReturDeliveredAction). */
  materialClaimReturDeliveries: Record<string, { note: string; deliveredAt: string }>;
  /** Vendor mengonfirmasi roll pengganti sudah diterima fisik — dicatat terpisah dari timbang
   *  ulang karena konfirmasi terima bisa duluan sebelum sempat ditimbang (lihat
   *  confirmMaterialClaimReturReceivedAction). */
  materialClaimReturReceipts: Record<string, { receivedAt: string }>;
  /** Procurement menandai klaim sudah DITERIMA (step 1 dari flow bertahap 2026-09-11, sebelum
   *  "Buat PV Pengganti" bisa diklik) -- lihat acceptMaterialClaimAction. Stage KLAIM_DITERIMA. */
  materialClaimAcceptances: Record<string, { acceptedAt: string }>;
  /** Procurement sudah membuat PV pengganti untuk klaim ini (step 2) TAPI belum menandai
   *  "Sudah Dikirim" (step 3) -- lihat createClaimReplacementInvoiceAction &
   *  markClaimReplacementShippedAction. Stage PV_DIBUAT; `invoiceId` dipakai UI untuk menampilkan
   *  nomor PV pengganti & status pembayarannya (dari `invoices`). */
  materialClaimReplacements: Record<string, { invoiceId: string; at: string }>;
  /** Arsip/histori permanen tiap siklus klaim selisih berat, termasuk yang SUDAH SELESAI (auto
   *  atau manual) -- lihat migration 0011_material_claim_history.sql & tab "Riwayat/Arsip" di
   *  app/procurement/material-claims/page.tsx. Beda dari materialClaimResolutions/
   *  materialClaimReturRequests/dst di atas (yang cuma menyimpan status TERAKHIR untuk klaim yang
   *  MASIH AKTIF, langsung di kolom raw_material_invoice_rolls) -- begitu klaim tuntas & roll
   *  ditimbang ulang, kolom-kolom itu di-null-kan lagi (supaya roll_index yang sama bisa mulai
   *  bersih kalau kena klaim lagi), jadi tidak ada jejak historis di sana. */
  materialClaimHistory: MaterialClaimHistory[];
  /** Ledger saldo deposit vendor (per supplier, fungible) -- lihat VendorDepositEntry di types.ts
   *  & vendorDepositBalance/vendorDepositEntriesFor di derive.ts. */
  vendorDeposits: VendorDepositEntry[];
  /** Ledger saldo Deposit Ekspedisi (migration 0100), lihat EkspedisiDepositEntry di types.ts. */
  ekspedisiDeposits: EkspedisiDepositEntry[];
  /** Riwayat PO Material ditutup / dialihkan (migration 0101). */
  materialPoClosures: MaterialPoClosure[];
  /** Keyed by ProductionBatch.id — resolusi alert yield <99% (lihat productionYieldAlertsList di
   *  derive.ts), ditindaklanjuti dari portal internal Produksi (bukan Procurement). */
  productionYieldResolutions: Record<string, ProductionYieldResolution>;
  hargaMaklon: HargaMaklonRow[];
  hargaKain: HargaKainRow[];
  hargaKainPks: HargaKainPksRow[];
  entitasList: EntitasRow[];
  supplierList: SupplierRow[];
  /** Tarif ongkir ekspedisi, flat per kg -- DIPAKAI LIVE (lihat EkspedisiRateRow di masterData.ts)
   *  oleh ekspedisiPrice/koliOngkirShare (derive.ts), bukan cuma data referensi seperti hargaMaklon
   *  dkk di atas. */
  ekspedisiRates: EkspedisiRateRow[];
  /** Harga jual per item (kategori/warna/lengan/size), di-seed SEKALI dari Item Library Tigalapan
   *  (lihat ItemSellingPriceRow di masterData.ts, migration 0035) -- dipakai untuk menghitung kolom
   *  "% HPP" di Laporan HPP (Finance). READ-ONLY, tidak ada action CRUD untuk field ini. */
  itemSellingPrices: ItemSellingPriceRow[];
  /** Master Data "Kerah/Manset" (konversi qty PCS -> kg + harga/kg, GLOBAL, migration 0036) --
   *  SELALU PERSIS 2 baris (KERAH & MANSET), tidak ada add/delete. DIPAKAI LIVE oleh
   *  `parseMrpImportFile` (konversi qty pcs mentah dari kolom Excel KERAH/MANSET jadi kg sungguhan
   *  saat import MRP kategori WANGKI MYNO) & PO Approval (estimasi nominal Rp, PURELY DISPLAY). */
  kerahMansetSettings: KerahMansetSettingRow[];
  /** Master Data "Harga RIB" (harga RIB per kg per supplier + warna, migration 0037) -- dipakai PO
   *  Approval untuk estimasi Rp RIB lewat `hargaRibRateInfo` (lib/mrp/derive.ts), PURELY DISPLAY. */
  hargaRib: HargaRibRow[];
  /** Master Data "Harga Kerah/Manset per Supplier" (migration 0038) -- sumber utama estimasi Rp
   *  Kerah/Manset di PO Approval lewat `hargaKerahMansetRateInfo` (lib/mrp/derive.ts). */
  hargaKerahManset: HargaKerahMansetRow[];
  /** Master Data "Supplier Kain" (migration 0042) -- daftar pilihan dropdown untuk kode/nama
   *  supplier di Harga Kain & Harga Kain PKS (owner 2026-09-16, cegah typo nama supplier). */
  materialSuppliers: MaterialSupplierRow[];
  /** Master Data "Alias Warna" (migration 0051) -- pemetaan nama warna MRP -> nama warna Master
   *  Data SKU, dipakai server-side (wms_resi_snapshot) sebagai fallback pencocokan SKU. Lihat
   *  catatan lengkap di WarnaAliasRow (masterData.ts). */
  warnaAliases: WarnaAliasRow[];
  /** Master Data "Harga FOB" (harga jadi per pcs per vendor produksi + item, migration 0058) --
   *  dipakai PO Produksi untuk grup `LenganGroup.catProd === "FOB"`. Lihat catatan lengkap di
   *  HargaFobRow (masterData.ts). */
  hargaFob: HargaFobRow[];
  /** Kategori & kapasitas produksi PER MINGGU asli tiap vendor produksi (dari spreadsheet
   *  Procurement, lihat migration 0019_vendor_kapasitas_asli.sql) -- sumber utama untuk
   *  `vendorProduksiRows` (derive.ts) & kolom "Qty vs Kapasitas" di portal vendor
   *  (app/vendor-maklon/po-produksi/page.tsx). Field lain vendor (ratePerPc, estDays, dst.) TETAP
   *  di VENDOR_PRODUKSI (lib/mrp/seed.ts), tidak ikut pindah ke sini. */
  vendorProduksiList: VendorProduksiMasterRow[];
  /** Toleransi selisih berat (%) berat kotor vs berat bersih -- diatur SCM di Master Data SCM, berlaku untuk
   *  semua vendor produksi (lihat derive.ts weightVariance). Ikut getFlowSnapshotAction (BUKAN dibentuk oleh
   *  repo/snapshot.ts, makanya opsional di tipe); default 8 sebelum terisi. */
  weightTolerancePct?: number;
  /** True selama snapshot AWAL belum selesai di-fetch dari Supabase (lihat StoreHydrator di
   *  components/shell/store-hydrator.tsx). Halaman-halaman bisa pakai ini untuk skeleton/loading
   *  state kalau perlu -- opsional, tidak wajib dicek. */
  hydrated: boolean;
  /** True selama ADA action yang sedang berjalan (lihat withBusyTracking di bawah) -- dipakai
   *  components/shell/busy-overlay.tsx untuk nge-blok klik lain sampai selesai, supaya user
   *  tidak klik berulang kali (mis. dobel klik "Reset data" atau "Approve") selagi request masih
   *  diproses server. TIDAK ikut ke-trigger oleh polling/refresh background StoreHydrator (itu
   *  manggil getFlowSnapshotAction+hydrate langsung, bukan lewat action yang di-track ini). */
  busy: boolean;
};

// CATATAN MIGRASI SUPABASE (baca sebelum mengubah file ini):
// Store ini DULU (sebelum migrasi) satu-satunya sumber kebenaran, di-persist ke localStorage
// lewat zustand `persist` middleware, dan tiap action memutasi state secara LANGSUNG & SINKRON.
// Sekarang Supabase Postgres yang jadi sumber kebenaran (lihat lib/mrp/actions.ts, Server Actions
// yang benar-benar menulis ke database), dan store ini murni CACHE client-side:
//   1. `hydrate(snapshot)` dipanggil sekali oleh StoreHydrator saat app mount (fetch penuh lewat
//      getFlowSnapshotAction), dan lagi setiap kali sebuah action selesai (lihat refresh() di
//      bawah) -- BUKAN lagi lewat window "storage" event (localStorage-only hack, sudah dihapus).
//   2. Tiap action di FlowActions sekarang ASYNC: panggil Server Action yang sesuai (yang
//      melakukan validasi sesi + tulis ke Supabase), lalu refresh() snapshot supaya UI reflect
//      hasilnya. Tidak ada lagi optimistic update manual -- lebih sederhana & konsisten, walau
//      artinya UI menunggu 1 roundtrip server sebelum berubah (trade-off yang disengaja, lihat
//      plan migrasi).
//   3. Business logic (splitMaterialPoByEntitas, dsb.) SUDAH PINDAH ke lib/mrp/actions.ts /
//      lib/mrp/derive.ts -- file ini tidak boleh lagi berisi logika bisnis, cuma pemetaan
//      "action UI" -> "Server Action" + refresh.
//   4. SEBAGIAN action (lihat komentar `notYetMigrated` di bawah) BELUM diporting ke Supabase --
//      dipanggil tidak error, tapi TIDAK melakukan apa-apa (cuma console.warn), supaya UI lama
//      tidak crash sambil menunggu porting lanjutan. JANGAN anggap action-action itu berfungsi.
type FlowActions = {
  hydrate: (snapshot: FlowState) => void;
  /** `full: true` = abaikan penanda bagian dan minta SEMUA bagian penuh (jaring pengaman berkala dan muat pertama). */
  refresh: (opts?: { full?: boolean }) => Promise<void>;
  /** [hemat-egress] Sama seperti refresh(), tapi dilewati kalau angka versi data di server tidak berubah
   *  sejak snapshot terakhir. Dipakai pemicu pasif saja (fokus tab) -- aksi user tetap pakai refresh(). */
  refreshIfChanged: () => Promise<void>;

  importMrp: (parsed: ParsedMrpImport, customId?: string) => Promise<string>;
  assignMaterialSupplier: (mrpId: string, materialRowIds: string[], supplier: string) => Promise<void>;
  assignMaterialEntitas: (mrpId: string, materialRowId: string, entitas: string) => Promise<void>;
  switchAduanVendorByRoll: (mrpId: string, warna: string, lengan: Lengan, fromVendor: string, toVendor: string, rollCount: number) => Promise<void>;
  approvePpicMrp: (mrpId: string) => Promise<void>;
  rejectPpicMrp: (mrpId: string, reason: string) => Promise<void>;
  sendPoToFinance: (mrpId: string) => Promise<void>;
  approveMaterialPo: (id: string) => Promise<void>;
  roundMaterialPoRollCounts: () => Promise<void>;
  revertMaterialPoRollRounding: () => Promise<void>;
  approveMaklonPo: (id: string) => Promise<void>;
  /** Finance membatalkan persetujuan PO Produksi (satu PO atau semua PO satu vendor) -- PO kembali menunggu approval. Ditolak server = melempar error beralasan. */
  cancelMaklonPoApproval: (ids: string[], reason: string) => Promise<void>;
  /** Matriks Approval PO (migration 0055): setujui / tolak langkah approval sebagai `asRole`, ajukan ulang PO ditolak. */
  approvePoStep: (type: "MATERIAL" | "MAKLON", id: string, asRole: ApprovalRole, note?: string) => Promise<void>;
  rejectPoStep: (type: "MATERIAL" | "MAKLON", id: string, asRole: ApprovalRole, note: string) => Promise<void>;
  resubmitPo: (type: "MATERIAL" | "MAKLON", id: string) => Promise<void>;
  bookInvoice: (
    poId: string,
    input: { colorEntries: ColorEntry[]; addBuys: AddBuyItem[]; diskon: number; kodeTransaksi: string; noInvoiceVendor: string; downpayment?: number; buktiPvDataUrl?: string; buktiPvFileName?: string }
  ) => Promise<void>;
  /** Item revisi 2026-09-17 (owner: "action payment invoice tidak bisa dilakukan kalau tidak
   *  upload bukti pembayaran") -- `proof` WAJIB diisi kalau `paid` true (server menegakkan ulang,
   *  lihat setInvoicesPaidAction); tetap opsional/diabaikan kalau `paid` false ("Batalkan Bayar"
   *  tidak butuh bukti apa pun). */
  /** Penanda Finance "transaksi sudah dibuat" (migration 0071) -- optimistic, status invoice tidak berubah. */
  setInvoicesTxnCreated: (invoiceIds: string[], created: boolean) => Promise<void>;
  setInvoicesPaid: (
    invoiceIds: string[],
    paid: boolean,
    proof?: { dataUrl: string; fileName?: string },
    extra?: { transferAmount?: number; depositUsed?: number; support?: { dataUrl: string; fileName?: string } }
  ) => Promise<void>;
  // Item 2.6: getter-nya (getInvoicePaymentProofAction) SENGAJA tidak dilewatkan lewat store --
  // sama seperti getMaterialClaimPhotoAction, payload-nya on-demand murni, dipanggil langsung dari
  // komponen (lihat payment-panel.tsx / paying-voucher-material-panel.tsx).
  setInvoicePaymentProof: (invoiceIds: string[], dataUrl: string, fileName?: string) => Promise<void>;
  setInvoicesDelivery: (invoiceIds: string[], deliveryDate: string) => Promise<void>;
  setInvoiceEarlyDelivery: (invoiceId: string, deliveryDate: string, reason: string) => Promise<void>;
  markRollArrived: (invoiceId: string, warna: string, lengan: Lengan, rollIndex: number, codeRoll?: string, codeLot?: string) => Promise<void>;
  /** "Terima semua": roll (1 warna·lengan) + item tambahan (add buy) 1 invoice sekaligus, optimistic
   *  penuh, 1 tulisan server (lihat receiveMaterialBatchAction). */
  receiveMaterialBatch: (invoiceId: string, warna: string, lengan: Lengan, rolls: { rollIndex: number; codeRoll?: string; codeLot?: string }[], addBuyIds: string[]) => Promise<void>;
  /** Isi code lot roll yang SUDAH diterima tapi lot-nya masih kosong (lihat setRollCodeLotAction). */
  setRollCodeLot: (invoiceId: string, warna: string, lengan: Lengan, rollIndex: number, codeLot: string) => Promise<void>;
  receiveRawMaterialRoll: (
    invoiceId: string,
    warna: string,
    lengan: Lengan,
    rollIndex: number,
    netKg: number,
    claim?: { diffKg: number; pct: number },
    codeRoll?: string,
    photo?: { dataUrl: string; fileName?: string }
  ) => Promise<void>;
  /** Item 13.2: tutup tahap "timbang" untuk sekelompok roll sekaligus (satu klik "Konfirmasi (n)"
   *  per warna·lengan, item 14.1) -- roll yang net_kg-nya belum diisi atau masih claimable di-skip
   *  & dilaporkan balik di `skipped`. */
  confirmRollWeigh: (items: { invoiceId: string; warna: string; lengan: Lengan; rollIndex: number }[]) => Promise<{ confirmed: number; skipped: { invoiceId: string; warna: string; lengan: Lengan; rollIndex: number }[] }>;
  /** Item 13 (feedback batch 2026-09-10): klaim fisik (shading/kotor/dll) untuk roll yang sudah
   *  masuk resting -- lihat submitCuttingDefectClaimAction. */
  submitCuttingDefectClaim: (batchIds: string[], note: string, photo: { dataUrl: string; fileName?: string }) => Promise<{ claimed: number; skipped: string[] }>;
  /** Klaim cacat fisik untuk roll yang masih di list roll (belum jadi batch resting) -- lihat submitRollDefectClaimAction. */
  submitRollDefectClaim: (rolls: { invoiceId: string; warna: string; lengan: Lengan; rollIndex: number; netKg: number }[], note: string, photo: { dataUrl: string; fileName?: string }) => Promise<{ claimed: number }>;
  /** PERFORMA (owner-reported, tombol "Resting" freeze): lihat startProductionBatchesAction di
   *  actions.ts -- SATU aksi untuk >=1 roll sekaligus (dulu startProductionBatch dipanggil
   *  berurutan per roll dari production-cutting-tab.tsx, sudah dihapus dari sini). */
  startProductionBatches: (input: { mrpId: string; restingAt: string; lines: { aduanRowId: string; gramasi: number; codeRoll?: string; setting?: string }[] }) => Promise<void>;
  // "WASTE" SENGAJA tidak termasuk di sini -- item 19: "Buang ke Sisa" (satu-satunya jalur dulu
  // bikin entri WASTE) sudah dihapus, jadi kind di sini praktis selalu "FG"/"REJECT" saja.
  submitProductionResult: (input: { mrpId: string; vendorProduksi: string; warna: string; lengan: Lengan; kind: "FG" | "REJECT"; sizeQty: Record<string, number>; note?: string }) => Promise<void>;
  /** "Tutup Roll" (HPP per roll) -- lihat closeProductionBatchAction di lib/mrp/actions.ts. */
  closeProductionBatch: (batchId: string, fgSizeQty: Record<string, number>, expectedFg?: Record<string, number>) => Promise<void>;
  /** Buka lagi roll yang sudah ditutup (batalkan "sisa jadi reject") -- lihat reopenProductionBatchAction. */
  reopenProductionBatch: (batchId: string) => Promise<void>;
  /** Koreksi FG aktual 1 roll per size (naik/turun) -- lihat editRollFgAction. */
  editRollFg: (batchId: string, sizeQty: Record<string, number>) => Promise<void>;
  /** "Simpan progres" (belum menutup roll) -- lihat saveFgProgressAction di lib/mrp/actions.ts. */
  saveFgProgress: (batchId: string, sizeQty: Record<string, number>, expectedFg?: Record<string, number>) => Promise<void>;
  createDeliveryKoli: (input: { mrpId: string; vendorProduksi: string; ekspedisi: string; noKoli: string; items: DeliveryKoliItem[] }) => Promise<void>;
  /** Item 2026-09-11 (migration 0026) -- lihat setKoliEkspedisiResiGroupAction di actions.ts.
   *  Pengganti setKoliWeight/markKoliDelivered/setKoliEkspedisi lama (dihapus, cuma dipanggil dari
   *  halaman Pengiriman yang sekarang selalu lewat 3 method grup ini). */
  setKoliEkspedisiResiGroup: (
    koliIds: string[],
    ekspedisi: string,
    note: string,
    noResi: string,
    photo: { dataUrl: string; fileName?: string },
    beratByKoli: Record<string, number>
  ) => Promise<void>;
  /** Lihat deliverKoliResiGroupAction di actions.ts -- berat per koli + Delivery seluruh grup,
   *  satu aksi. */
  deliverKoliResiGroup: (items: { koliId: string; beratKoli: number }[]) => Promise<void>;
  /** Lihat submitResiGroupInvoiceAction di actions.ts -- ganti alur "Create Invoice" manual lama
   *  (dihapus dari invoice-vendor-panel.tsx). */
  submitResiGroupInvoice: (koliIds: string[]) => Promise<void>;
  createVendorInvoice: (input: { vendorProduksi: string; lines: { mrpId: string; warna: string; lengan: Lengan; usia?: Usia; qty: number; ratePerPc: number }[]; note?: string }) => Promise<void>;
  setVendorInvoiceStatus: (invoiceId: string, status: VendorInvoice["status"]) => Promise<void>;
  /** Hitung ulang invoice vendor yang belum dibayar dari Master Data Harga Maklon terbaru; mengembalikan jumlah invoice yang berubah. */
  repriceVendorInvoices: () => Promise<number>;
  addVendorInvoiceAdjustment: (invoiceId: string, input: { kind: VendorInvoiceAdjustmentKind; label: string; amount: number; note?: string; mrpId?: string }) => Promise<string>;
  /** MRP yang menanggung denda / reward pada invoice multi-MRP (migration 0096), dipilih Procurement. */
  setVendorInvoiceAdjustmentMrp: (adjustmentId: string, mrpId: string) => Promise<void>;
  /** `payKeys` = id invoice (satu MRP) atau "VINV-1|W43" (satu MRP dari invoice multi-MRP). Sama untuk penanda transaksi. */
  payVendorInvoices: (payKeys: string[], proof: { dataUrl: string; fileName?: string }) => Promise<void>;
  /** Penanda Finance "transaksi sudah dibuat" pada invoice vendor produksi (migration 0091) -- optimistic, status invoice tidak berubah. */
  setVendorInvoicesTxnCreated: (payKeys: string[], created: boolean) => Promise<void>;
  /** Proposal Pembayaran invoice vendor produksi (migration 0082): simpan/ubah dan hapus. */
  savePaymentProposal: (input: SavePaymentProposalInput) => Promise<void>;
  deletePaymentProposal: (no: string) => Promise<void>;
  setVendorInvoicePaymentProof: (invoiceIds: string[], proof: { dataUrl: string; fileName?: string }) => Promise<void>;
  /** Invoice Ekspedisi (migration 0088): validasi biaya aktual per resi + sesuaikan no resi (Procurement), ajukan/tarik kembali, dan bayar (Finance). `key` = resiGroupId ?? id koli. */
  /** Simpan (validasi) + unggah nota (+ ajukan kalau `submit`) dalam SATU alur dengan satu ambil-ulang data di akhir. `files` = nota yang dipilih (menggantikan nota lama).
   *  Mengembalikan `extraError` kalau biaya sudah tersimpan tetapi file nota ke-2 dan seterusnya (atau pengajuannya) gagal. */
  saveEkspedisiInvoice: (
    input: {
      key: string;
      keys?: string[];
      noResi: string;
      /** Biaya pengiriman PERTAMA; kalau ada `operan`, total tersimpan = biaya ini + biaya semua operan. */
      biaya: number;
      operan?: { noResi: string; ekspedisi?: string; biaya: number; noNota?: string }[];
      noNota?: string;
      catatan?: string;
      submit?: boolean;
    },
    files?: { dataUrl: string; fileName: string }[]
  ) => Promise<{ extraError?: string }>;
  submitEkspedisiInvoice: (key: string) => Promise<void>;
  withdrawEkspedisiInvoice: (key: string) => Promise<void>;
  /** Deposit Ekspedisi (migration 0100). Tidak optimistic: saldo dan status dihitung ulang di server lalu dimuat ulang. */
  adjustEkspedisiDeposit: (input: { ekspedisi: string; mode: "TAMBAH" | "KURANGI" | "ATUR"; amount: number; note?: string }) => Promise<void>;
  payEkspedisiInvoiceWithDeposit: (key: string) => Promise<{ paidFully: boolean; used: number; sisa: number }>;
  payEkspedisiInvoices: (keys: string[], proof: { dataUrl: string; fileName?: string }) => Promise<void>;
  /** Spec Portal Warehouse — "Bongkar Koli", SELALU per resi group & SELALU utuh (Q5). Lihat
   *  receiveWarehouseResiGroupAction di actions.ts — qty TIDAK dipercaya dari client. */
  receiveWarehouseResiGroup: (resiGroupId: string, note?: string) => Promise<void>;
  /** Good Receive Warehouse (migration 0094): konfirmasi koli tiba di gudang (per koli, tanggal tiba boleh yang sudah lewat), langkah sebelum Bongkar Koli.
   *  Mengembalikan jumlah koli yang baru di-Good Receive. */
  goodReceiveKolis: (koliIds: string[], receivedOn: string, note?: string) => Promise<{ received: number; alreadyDone: number; resi: number }>;
  undoGoodReceiveKolis: (koliIds: string[]) => Promise<number>;
  markNotificationRead: (id: string) => Promise<void>;
  markAllNotificationsRead: (ids: string[]) => Promise<void>;
  dismissNotification: (id: string) => Promise<void>;

  addHargaMaklonRow: (data: Omit<HargaMaklonRow, "id">) => Promise<void>;
  updateHargaMaklonRow: (id: string, patch: Partial<HargaMaklonRow>) => Promise<void>;
  deleteHargaMaklonRow: (id: string) => Promise<void>;
  replaceHargaMaklon: (rows: HargaMaklonRow[]) => Promise<void>;
  addHargaKainRow: (data: Omit<HargaKainRow, "id">) => Promise<void>;
  updateHargaKainRow: (id: string, patch: Partial<HargaKainRow>) => Promise<void>;
  deleteHargaKainRow: (id: string) => Promise<void>;
  replaceHargaKain: (rows: HargaKainRow[]) => Promise<void>;
  addHargaKainPksRow: (data: Omit<HargaKainPksRow, "id">) => Promise<void>;
  updateHargaKainPksRow: (id: string, patch: Partial<HargaKainPksRow>) => Promise<void>;
  deleteHargaKainPksRow: (id: string) => Promise<void>;
  replaceHargaKainPks: (rows: HargaKainPksRow[]) => Promise<void>;
  addEntitas: (nama: string) => Promise<void>;
  updateEntitas: (id: string, nama: string) => Promise<void>;
  deleteEntitas: (id: string) => Promise<void>;
  replaceEntitas: (rows: EntitasRow[]) => Promise<void>;
  addSupplier: (nama: string) => Promise<void>;
  updateSupplier: (id: string, nama: string) => Promise<void>;
  deleteSupplier: (id: string) => Promise<void>;
  replaceSupplier: (rows: SupplierRow[]) => Promise<void>;
  addEkspedisiRateRow: (data: Omit<EkspedisiRateRow, "id">) => Promise<void>;
  updateEkspedisiRateRow: (id: string, patch: Partial<EkspedisiRateRow>) => Promise<void>;
  deleteEkspedisiRateRow: (id: string) => Promise<void>;
  updateKerahMansetSetting: (kind: "KERAH" | "MANSET" | "RIB", patch: Partial<Pick<KerahMansetSettingRow, "kgPerPcs" | "hargaPerKg">>) => Promise<void>;
  addHargaRibRow: (data: Omit<HargaRibRow, "id">) => Promise<void>;
  updateHargaRibRow: (id: string, patch: Partial<HargaRibRow>) => Promise<void>;
  deleteHargaRibRow: (id: string) => Promise<void>;
  addHargaKerahMansetRow: (data: Omit<HargaKerahMansetRow, "id">) => Promise<void>;
  updateHargaKerahMansetRow: (id: string, patch: Partial<HargaKerahMansetRow>) => Promise<void>;
  deleteHargaKerahMansetRow: (id: string) => Promise<void>;
  addHargaFobRow: (data: Omit<HargaFobRow, "id">) => Promise<void>;
  updateHargaFobRow: (id: string, patch: Partial<HargaFobRow>) => Promise<void>;
  deleteHargaFobRow: (id: string) => Promise<void>;
  addMaterialSupplier: (nama: string) => Promise<void>;
  deleteMaterialSupplier: (id: string) => Promise<void>;
  updateVendorProduksiMaster: (id: string, patch: { name?: string; kategori?: string; weeklyCapacity?: number }) => Promise<void>;
  deleteVendorProduksiMaster: (id: string) => Promise<void>;
  addItemSellingPriceRow: (data: Omit<ItemSellingPriceRow, "id">) => Promise<void>;
  updateItemSellingPriceRow: (id: string, patch: Partial<ItemSellingPriceRow>) => Promise<void>;
  deleteItemSellingPriceRow: (id: string) => Promise<void>;
  bulkUpsertItemSellingPrices: (rows: SkuImportInputRow[]) => Promise<SkuImportSummary>;
  addWarnaAlias: (data: Omit<WarnaAliasRow, "id">) => Promise<void>;
  updateWarnaAlias: (id: string, patch: Partial<WarnaAliasRow>) => Promise<void>;
  deleteWarnaAlias: (id: string) => Promise<void>;
  bulkUpsertWarnaAliases: (rows: WarnaAliasImportInputRow[]) => Promise<SkuImportSummary>;
  bulkUpsertHargaKain: (rows: HargaKainImportInputRow[]) => Promise<SkuImportSummary>;

  setMaterialPoEntity: (poId: string, entitas: string) => Promise<void>;
  setMaterialPoColorEntity: (poId: string, warna: string, lengan: Lengan, entitas: string) => Promise<void>;
  /** Pilihan faktur pajak (owner 2026-12-17): semua warna satu PO / satu warna. */
  setMaterialPoFaktur: (poId: string, fakturPajak: boolean) => Promise<void>;
  setMaterialPoColorFaktur: (poId: string, warna: string, lengan: Lengan, fakturPajak: boolean) => Promise<void>;
  approveAllMaterialPos: () => Promise<void>;
  approveVendorMaterialPos: (mrpId: string, vendor: string) => Promise<void>;
  approveMaterialPos: (mrpId: string, poIds: string[]) => Promise<void>;
  closePoWithReason: (poId: string, reason: string, warna: string, lengan: Lengan, closeQty: number) => Promise<void>;
  reassignMaterialToSupplier: (poId: string, warna: string, lengan: Lengan, moveQty: number, newSupplier: string, reason: string) => Promise<void>;
  /** Batalkan satu penutupan PO Material: roll kembali bisa di-PV. */
  reopenMaterialPoClosure: (closureId: string) => Promise<{ pcsRestored: number }>;
  /** Safety material (PPIC): tahan, sematkan ke MRP, atau lepas roll. */
  /** Penutupan PO lama yang dipilih: pratinjau (`apply` false) atau terapkan potongan rasionya. */
  syncClosureAduan: (apply: boolean, closureIds: string[]) => Promise<string[]>;
  setRollSafety: (items: SafetyRollRef[], mode: "HOLD" | "ASSIGN" | "RELEASE", opts?: SafetyOpts) => Promise<string>;
  transferMaterial: (items: { invoiceId: string; warna: string; lengan: Lengan; qty: number }[], toVendor: string, deliveryDate: string) => Promise<void>;
  /** Vendor produksi berhenti mid-produksi -- lihat withdrawVendorProductionAction di actions.ts. */
  withdrawVendorProduction: (mrpId: string, fromVendor: string, toVendor: string) => Promise<void>;
  advanceMaklonProduction: (id: string) => Promise<void>;
  /** Mulai produksi per warna (migration 0072): daftar warna|lengan, atau "ALL" untuk semua. */
  startProductionColors: (poId: string, colors: { warna: string; lengan: Lengan }[] | "ALL") => Promise<void>;
  submitMaklonInvoice: (maklonPoId: string, input: { penalty: number; bonus: number; retentionPct: number; note: string }) => Promise<void>;
  /** Tahap 3 skema FOB (migration 0059) -- vendor ajukan invoice flat untuk 1 PO Produksi FOB.
   *  BEDA dari submitMaklonInvoice di atas (yang sudah no-op) -- ini jalur BARU, khusus FOB. */
  submitFobMaklonInvoice: (maklonPoId: string, note?: string) => Promise<void>;
  approveMaklonInvoice: (invoiceId: string) => Promise<void>;
  payMaklonInvoice: (invoiceId: string) => Promise<void>;
  receiveRawMaterialAddBuy: (invoiceId: string, addBuyId: string) => Promise<void>;
  updateBatchToCutting: (batchId: string, cuttingAt: string, sizeQty?: Record<string, number>) => Promise<void>;
  /** Versi BATCHED updateBatchToCutting -- SEMUA roll 1 grup (mis. 10 roll) dalam 1 klik "Simpan"
   *  lewat 1 round-trip server (bukan N), optimistic PENUH (patch state SEBELUM await, pola sama
   *  seperti markRollArrived) supaya modal Hasil Cutting bisa langsung tertutup tanpa nunggu apa
   *  pun -- lihat saveGroup di production-cutting-tab.tsx. */
  updateBatchesToCutting: (
    batchIds: string[],
    cuttingAt: string,
    sizeQtyByBatchId: Record<string, Record<string, number>>,
    sizeShiftsByBatchId?: Record<string, { from: string; to: string; qty: number }[]>,
    /** Keadaan roll saat modal dibuka -- server menolak simpanan kalau roll sudah diubah orang lain (anti-timpa). */
    expectedByBatchId?: Record<string, { cuttingAt?: string | null; sizeQty?: Record<string, number> }>,
    /** Hasil tambahan dari sisa kain per roll (migration 0084): baju lain dari kain yang bersisa setelah target tercapai. */
    extrasByBatchId?: Record<string, CuttingExtra[]>
  ) => Promise<void>;
  /** Item 14 (feedback batch 2026-09-10): edit resting_at untuk 1 sesi resting (beberapa batch
   *  sekaligus, semuanya berbagi resting_at yang sama). */
  updateBatchRestingAt: (batchIds: string[], restingAt: string) => Promise<void>;
  /** Migration 0068 (opsional per vendor): akun UTAMA vendor menyetujui / menolak hasil cutting anggota tim yang kurang
   *  dari target. Tolak mengosongkan lagi hasil cutting roll itu (alasan wajib). Melempar kalau ditolak server. */
  decideCuttingApproval: (batchIds: string[], decision: "APPROVE" | "REJECT", note?: string) => Promise<void>;
  /** Input Finish Good hasil tambahan dari sisa kain sebuah roll (migration 0084): fgQty per baris (0..hasil cutting). */
  saveBatchExtraFg: (batchId: string, entries: { lengan: Lengan; usia: Usia; size: string; fgQty: number }[]) => Promise<void>;
  resolveProductionYield: (batchId: string, note: string) => Promise<void>;
  unresolveProductionYield: (batchId: string) => Promise<void>;
  reworkRejectSize: (input: { mrpId: string; vendorProduksi: string; warna: string; lengan: Lengan; fromSize: string; qty: number; toLengan: Lengan; toSize: string; usia: Usia }) => Promise<void>;
  updateDeliveryKoli: (koliId: string, patch: { ekspedisi: string; noKoli: string; items: DeliveryKoliItem[] }) => Promise<void>;
  deleteDeliveryKoli: (koliId: string) => Promise<void>;
  setVendorInvoiceDueDate: (invoiceId: string, dueDate: string, mrpId?: string) => Promise<void>;
  setVendorInvoiceOngkir: (invoiceId: string, ongkirTotal: number) => Promise<void>;
  /** TAHAP 1 -- "Selesai Produksi" di tab Finish Good (hitung reject, tidak mengunci rework). */
  confirmFgDone: (groupKey: string, mrpId: string, vendorProduksi: string, warna: string, lengan: Lengan) => Promise<void>;
  undoFgConfirm: (groupKey: string, vendorProduksi: string) => Promise<void>;
  /** TAHAP 2 -- "Selesai Produksi" di tab Final Produksi (kunci final, basis on-time/delay). */
  markProductionGroupDone: (groupKey: string, mrpId: string, vendorProduksi: string, warna: string, lengan: Lengan) => Promise<void>;
  /** Final Produksi otomatis (ProductionAutoComplete): tanpa optimistic & tanpa notifikasi galat -- yang memanggil mencatatnya sendiri. */
  autoFinalizeProductionGroup: (groupKey: string, mrpId: string, vendorProduksi: string, warna: string, lengan: Lengan) => Promise<void>;
  undoProductionGroupDone: (groupKey: string, vendorProduksi: string) => Promise<void>;
  /** Item 21: "Close PO" per PO Produksi (mrpId+vendorProduksi) -- kunci SEMUA warna/lengannya
   *  sekaligus DAN blokir Pengiriman untuk sisa FG yang belum masuk koli (item 22). */
  closeProductionPo: (maklonPoId: string, reason: string) => Promise<void>;
  /** Kebalikan closeProductionPo -- buka lagi gerbang Pengiriman PO ini (lihat komentar lengkap di
   *  reopenProductionPoAction, lib/mrp/actions.ts). */
  reopenProductionPo: (maklonPoId: string) => Promise<void>;
  setRejectRemark: (poId: string, remark: string) => Promise<void>;
  /** Remark sisa reject per warna/lengan (konfirmasi: terisi = dianggap sudah ditangani, badge padam). */
  setGroupRejectRemark: (groupKey: string, vendorProduksi: string, remark: string) => Promise<void>;
  setGroupRejectSplit: (groupKey: string, vendorProduksi: string, rejectMaterial: number, rejectProses: number) => Promise<void>;
  resolveMaterialClaim: (key: string, note: string) => Promise<void>;
  unresolveMaterialClaim: (key: string) => Promise<void>;
  /** Step 1 flow bertahap (2026-09-11) -- Procurement "Terima Klaim". Lihat acceptMaterialClaimAction. */
  acceptMaterialClaim: (key: string) => Promise<void>;
  /** Step 3 flow bertahap (2026-09-11) -- Procurement "Tandai Sudah Dikirim", sekaligus memindahkan
   *  invoice PV pengganti dari PAID ke DELIVERY. Lihat markClaimReplacementShippedAction. */
  markClaimReplacementShipped: (key: string) => Promise<void>;
  requestMaterialClaimRetur: (key: string, note: string) => Promise<void>;
  cancelMaterialClaimReturRequest: (key: string) => Promise<void>;
  markMaterialClaimReturDelivered: (key: string, note?: string) => Promise<void>;
  confirmMaterialClaimReturReceived: (key: string) => Promise<void>;
  /** Revisi 2026-09-06: selesaikan klaim lewat "retur + pesan ulang" -- buat PV pengganti baru
   *  (rate & berat TERKINI, bebas beda dari PV lama) DAN catat kredit ke saldo deposit vendor
   *  (supplier) itu kalau nilainya lebih kecil dari yang sudah dibayar untuk roll yang diretur.
   *  Lihat createClaimReplacementInvoiceAction & claim-replacement-modal.tsx. */
  createClaimReplacementInvoice: (key: string, rateBaru: number, beratBaruKg: number, buktiInvoiceDataUrl?: string, buktiInvoiceFileName?: string) => Promise<string>;
  /** Versi GABUNGAN (2026-09-14, fitur "PV Pengganti gabungan") -- >=2 klaim roll dari 1 invoice
   *  asal yang sama sekaligus jadi 1 PV pengganti. PARALEL dengan createClaimReplacementInvoice di
   *  atas (tidak menggantikannya). Lihat createClaimReplacementInvoiceBundleAction &
   *  claim-replacement-bundle-modal.tsx. `ratesByWarnaLengan` key-nya `"${warna}|${lengan}"`,
   *  `beratByKey` key-nya claim key (sama seperti `keys`). */
  createClaimReplacementInvoiceBundle: (
    keys: string[],
    ratesByWarnaLengan: Record<string, number>,
    beratByKey: Record<string, number>,
    buktiInvoiceDataUrl?: string,
    buktiInvoiceFileName?: string
  ) => Promise<string>;
  /** Pakai sebagian/semua saldo deposit vendor (supplier) untuk mengurangi pembayaran invoice yang
   *  dipilih -- SELALU dipilih manual oleh Finance (lihat payment-panel.tsx), tidak pernah
   *  otomatis. Validasi `amount <= saldo tersedia` diulang di server (applyVendorDepositAction). */
  applyVendorDeposit: (supplier: string, amount: number, invoiceIds: string[], note?: string) => Promise<void>;
  /** Hapus permanen 1 baris ledger saldo deposit -- lihat deleteVendorDepositEntryAction. */
  deleteVendorDepositEntry: (id: string) => Promise<void>;
  /** Hapus permanen 1 baris arsip Riwayat Klaim Material -- lihat deleteMaterialClaimHistoryAction
   *  (dipakai untuk membersihkan baris "yatim" hasil test/reset dari sebelum resetAllAction ikut
   *  menghapus tabel ini). */
  deleteMaterialClaimHistory: (id: string) => Promise<void>;
  /** Hapus semua data terkait SATU MRP saja (bukan seluruh data bisnis) -- lihat resetMrpAction.
   *  Ganti total fitur "Reset data" lama (resetAll, dihapus). Confirm dialog WAJIB ditampilkan di
   *  caller SEBELUM memanggil ini -- lihat app/mrp/ppic/page.tsx. */
  resetMrp: (mrpId: string) => Promise<void>;
  /** Ubah toleransi selisih berat (%) -- hanya SCM (server menolak role lain). Melempar Error dengan alasan. */
  updateWeightTolerancePct: (pct: number) => Promise<void>;
};

const emptyState: FlowState = {
  mrpDetails: [],
  staticMrps: [],
  materialPOs: [],
  maklonPOs: [],
  invoices: [],
  maklonInvoices: [],
  productionBatches: [],
  productionResults: [],
  deliveryKolis: [],
  vendorInvoices: [],
  warehouseReceipts: [],
  notifications: [],
  productionGroupMeta: [],
  rejectRemarks: {},
  materialClaimResolutions: {},
  materialClaimReturRequests: {},
  materialClaimReturDeliveries: {},
  materialClaimReturReceipts: {},
  materialClaimAcceptances: {},
  materialClaimReplacements: {},
  materialClaimHistory: [],
  vendorDeposits: [],
  ekspedisiDeposits: [],
  materialPoClosures: [],
  productionYieldResolutions: {},
  hargaMaklon: [],
  hargaKain: [],
  hargaKainPks: [],
  entitasList: [],
  supplierList: [],
  ekspedisiRates: [],
  itemSellingPrices: [],
  kerahMansetSettings: [],
  hargaRib: [],
  hargaKerahManset: [],
  materialSuppliers: [],
  warnaAliases: [],
  hargaFob: [],
  vendorProduksiList: [],
  weightTolerancePct: DEFAULT_WEIGHT_TOLERANCE_PCT,
  hydrated: false,
  busy: false,
};

function notYetMigrated(name: string) {
  console.warn(`[mrp-store] Action "${name}" belum diporting ke Supabase pasca migrasi -- tidak melakukan apa-apa. Lihat lib/mrp/store.ts.`);
}

/** Bungkus method yang namanya ada di `BUSY_TRACKED_ACTIONS` (lihat di bawah) supaya `busy`
 *  otomatis true selama method itu (dan `refresh()` yang dipanggil di akhirnya) masih berjalan --
 *  dipakai components/shell/busy-overlay.tsx utk nge-blok klik lain sampai selesai. Method yang
 *  TIDAK masuk daftar dibiarkan apa adanya (tetap async & tetap benar secara fungsional, cuma
 *  tidak memicu overlay). Counter (bukan boolean) supaya panggilan yang saling nested (mis. action
 *  manapun yang di dalamnya manggil get().refresh()) tetap dihitung benar -- busy baru balik false
 *  kalau SEMUA pemanggilan yang sedang berjalan sudah selesai. Ini objek BIASA (bukan Proxy) --
 *  lihat catatan panjang di `guardAction` di atas soal kenapa Proxy berbahaya untuk pola begini.
 */
// Cuma action yang (a) reset data, atau (b) benar-benar "oper" alur/data ke modul/role LAIN
// (approve, kirim PO, booking invoice, bayar, dst.) yang dipagari lewat `busy` ini -- klik kecil
// yang sering dipencet berkali-kali dalam satu sesi kerja (pilih entitas, tandai notifikasi
// dibaca, edit field kecil, dst.) SENGAJA tidak, supaya tidak ada penundaan tambahan sama sekali
// sebelum klik berikutnya diterima.
//
// CATATAN (revisi 2026-09-05): `busy` DULU memicu overlay penuh layar yang TERLIHAT (spinner +
// teks "Memproses...", lihat busy-overlay.tsx) -- sekarang overlay itu dibuat transparan (fungsi
// blokir klik-nya TETAP SAMA PERSIS, cuma tidak lagi terlihat user). Jadi daftar di bawah ini
// sekarang murni soal PENCEGAHAN DOBEL-KLIK, bukan lagi soal "action mana yang layak bikin user
// menunggu terlihat" -- semua action tetap benar-benar menunggu tulisannya selesai (tidak berubah
// jadi optimistic), cuma penundaan itu tidak lagi ditampilkan ke user.
const BUSY_TRACKED_ACTIONS = new Set<string>([
  "resetMrp",
  "approvePpicMrp",
  "rejectPpicMrp",
  "sendPoToFinance",
  "approveMaterialPo",
  "roundMaterialPoRollCounts",
  "revertMaterialPoRollRounding",
  "approveAllMaterialPos",
  "approveVendorMaterialPos",
  "approveMaterialPos",
  "approveMaklonPo",
  "cancelMaklonPoApproval",
  "approvePoStep",
  "rejectPoStep",
  "resubmitPo",
  "bookInvoice",
  "setInvoicesPaid",
  "setInvoicePaymentProof",
  "setInvoicesDelivery",
  "setInvoiceEarlyDelivery",
  "approveMaklonInvoice",
  "payMaklonInvoice",
  "createVendorInvoice",
  "setVendorInvoiceStatus",
  "payVendorInvoices",
  "transferMaterial",
  "withdrawVendorProduction",
  "closePoWithReason",
  "reassignMaterialToSupplier",
  "createDeliveryKoli",
  // Item 2026-09-11 (migration 0026): "markKoliDelivered" (aksi lama, dihapus) diganti
  // "deliverKoliResiGroup" -- handoff signifikan yang sama (koli resmi "berangkat"), tetap
  // busy-tracked. "submitResiGroupInvoice" BARU (ganti alur "Create Invoice" manual lama yang
  // sebelumnya lewat "createVendorInvoice", juga busy-tracked) -- sama-sama "oper" data ke modul
  // lain (Procurement/Finance), jadi ikut daftar ini.
  "deliverKoliResiGroup",
  "submitResiGroupInvoice",
  "closeProductionPo",
  "reopenProductionPo",
]);

function withBusyTracking<T extends Record<string, unknown>>(set: Setter, obj: T): T {
  let counter = 0;
  const wrapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value !== "function" || !BUSY_TRACKED_ACTIONS.has(key)) {
      wrapped[key] = value;
      continue;
    }
    wrapped[key] = async (...args: unknown[]) => {
      counter++;
      set({ busy: true });
      try {
        return await (value as (...a: unknown[]) => unknown)(...args);
      } finally {
        counter--;
        if (counter <= 0) {
          counter = 0;
          set({ busy: false });
        }
      }
    };
  }
  return wrapped as T;
}

type Setter = (partial: Partial<FlowState & FlowActions>) => void;

export const useMrpStore = create<FlowState & FlowActions>()((set, get) => {
  // Target cutting dari BRUTO roll (lib/mrp/rollTarget.ts): derive.ts membaca invoice material + grup lengan dari store ini,
  // jadi semua turunan target (yield, monitoring, Tracking Item, form Cutting) otomatis memakainya tanpa mengubah tanda tangan fungsi.
  registerRollTargetSource(() => {
    const s = get();
    return { invoices: s.invoices, mrpDetails: s.mrpDetails };
  });
  // PERFORMA: dulu SETIAP action di bawah ini nge-`await get().refresh()` sebelum selesai -- itu
  // artinya klik user menunggu 2 round-trip server BERURUTAN (tulis data, LALU fetch ulang
  // SELURUH data app -- 32 tabel, ratusan KB -- via getFlowSnapshotAction) sebelum tombolnya
  // "selesai loading". Diukur langsung ke Supabase: RPC snapshot penuh itu sendiri ~0.6-1.4 detik,
  // di atas biaya tulis datanya -- jadi tiap klik gampang kerasa 1-2+ detik hanya dari refresh-nya
  // saja, sebelum ditambah proses reshape & round-trip Server Action ke browser.
  //
  // refresh() sekarang dipanggil TANPA di-await (backgroundRefresh) di semua action -- write-nya
  // tetap ditunggu (jadi kalau gagal, errornya tetap kelempar ke caller seperti biasa), tapi
  // sync-ulang data TIDAK lagi memblokir selesainya klik. Ini aman karena refresh() cuma
  // re-fetch (read-only, idempotent) lalu `set()` ke store Zustand -- komponen yang subscribe
  // tetap otomatis re-render begitu itu selesai di background (biasanya <1 detik kemudian), tidak
  // ada komponen manapun yang butuh state ter-refresh SEBELUM action-nya sendiri selesai (tidak
  // ada pemanggilan `useMrpStore.getState()` sinkron setelah `await store.xxxAction(...)` di
  // seluruh components/app -- polanya selalu subscription `useMrpStore((s) => s.x)`).
  // Bug fix (2026-09-06, lihat catatan panjang di guardAction/inFlightWriteCount di atas):
  // backgroundRefresh() dulu langsung fetch snapshot SAAT ITU JUGA setiap dipanggil -- kalau ada
  // action LAIN yang tulisannya masih berjalan bersamaan (klik beberapa roll/baris berdekatan),
  // snapshot yang diambil bisa "separuh jalan" dan menimpa balik patch optimistic tulisan itu
  // sampai refresh berikutnya (milik action itu sendiri) datang membetulkannya lagi -- gejalanya:
  // status sempat "flicker" balik ke lama sebelum benar lagi. Sekarang backgroundRefresh cuma
  // MENJADWALKAN (debounce singkat, coalesce beberapa panggilan berdekatan jadi 1 fetch), dan
  // fetch-nya sendiri BARU benar-benar jalan begitu `inFlightWriteCount` balik ke 0 (semua tulisan
  // yang sedang berlangsung SAAT scheduleRefresh() dievaluasi sudah selesai) -- kalau masih ada
  // yang berjalan, coba lagi sebentar kemudian. Hasilnya: snapshot yang diambil selalu mencakup
  // SEMUA tulisan dari klik-klik berdekatan sekaligus, bukan potongan di tengah jalan.
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleRefresh() {
    if (refreshTimer) return; // sudah ada 1 fetch terjadwal -- panggilan lain cukup numpang itu
    refreshTimer = setTimeout(async () => {
      refreshTimer = null;
      if (inFlightWriteCount > 0) {
        scheduleRefresh(); // masih ada tulisan lain yang belum selesai -- tunda lagi sebentar
        return;
      }
      try {
        await get().refresh();
      } catch (err) {
        console.warn("[mrp-store] background refresh gagal:", err);
      }
    }, 120);
  }
  function backgroundRefresh() {
    scheduleRefresh();
  }

  // Fix (owner, 2026-09-19: "input hasil finish good baru kedetect di progres bar setelah 5-10
  // detik"): progres bar / target reject / status Selesai Produksi dihitung dari `productionResults`
  // (cumulativeSizeQtyForGroup), BUKAN dari `productionBatches.fgSizeQty` -- sedangkan saveFgProgress
  // & closeProductionBatch dulu cuma mem-patch productionBatches secara optimistic, jadi baris
  // riwayat FG (yang ditulis server lewat logFgProgressDelta) baru muncul di layar setelah
  // tulisan server selesai + snapshot penuh di-refetch (5-10 detik untuk beberapa roll sekaligus).
  // Helper ini meniru logFgProgressDelta (lib/mrp/actions.ts) di sisi client: menambahkan 1
  // ProductionResult FG sementara berisi DELTA positif terhadap yang sudah tercatat untuk roll ini
  // (baris ber-note "Roll {codeRoll ?? id}" di groupKey yang sama), sehingga progres bar bergerak
  // seketika. Baris sementara diganti data server asli begitu snapshot berikutnya datang.
  function optimisticFgLog(batchId: string, newSizeQty: Record<string, number>): string | null {
    const b = get().productionBatches.find((x) => x.id === batchId);
    if (!b) return null;
    const groupKey = `${b.mrpId}|${b.warna}|${b.lengan}`;
    const note = `Roll ${b.codeRoll ?? b.id}`;
    const baseline: Record<string, number> = {};
    for (const r of get().productionResults) {
      // Baris koreksi (Edit FG, note "Roll X (koreksi)") ikut dihitung supaya baseline sama dengan yang di server.
      if (r.kind !== "FG" || r.groupKey !== groupKey || (r.note !== note && r.note !== note + " (koreksi)")) continue;
      for (const [size, qty] of Object.entries(r.sizeQty)) baseline[size] = (baseline[size] ?? 0) + qty;
    }
    const delta: Record<string, number> = {};
    // Koreksi TURUN ikut dicatat (sama seperti server, logFgProgressDelta): baris sementara bernote "(koreksi)" kalau ada yang turun.
    let hasDown = false;
    for (const size of new Set([...Object.keys(baseline), ...Object.keys(newSizeQty)])) {
      const d = (newSizeQty[size] ?? 0) - (baseline[size] ?? 0);
      if (d !== 0) delta[size] = d;
      if (d < 0) hasDown = true;
    }
    if (Object.keys(delta).length === 0) return null;
    const d = new Date();
    const recordedAt = `${localDateString(d)} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    const id = `tmp-fg-${batchId}-${d.getTime()}`;
    set({
      productionResults: [
        ...get().productionResults,
        { id, groupKey, mrpId: b.mrpId, vendorProduksi: b.vendorProduksi, poId: "", warna: b.warna, lengan: b.lengan, kind: "FG", sizeQty: delta, recordedAt, note: hasDown ? note + " (koreksi)" : note },
      ],
    });
    return id;
  }
  // Edit FG (koreksi naik/TURUN): meniru editRollFgAction di sisi client -- 1 baris FG sementara berisi selisih
  // (bisa negatif) terhadap yang sudah tercatat untuk roll ini, supaya progres bar (dihitung dari riwayat
  // productionResults) bergerak seketika, tidak menunggu snapshot berikutnya (dulu progres sempat tertinggal,
  // mis. tampil 395/400 padahal sudah 390/400).
  function optimisticFgCorrection(batchId: string, newSizeQty: Record<string, number>): string | null {
    const b = get().productionBatches.find((x) => x.id === batchId);
    if (!b) return null;
    const groupKey = `${b.mrpId}|${b.warna}|${b.lengan}`;
    const note = `Roll ${b.codeRoll ?? b.id}`;
    const baseline: Record<string, number> = {};
    for (const r of get().productionResults) {
      if (r.kind !== "FG" || r.groupKey !== groupKey || (r.note !== note && r.note !== note + " (koreksi)")) continue;
      for (const [size, qty] of Object.entries(r.sizeQty)) baseline[size] = (baseline[size] ?? 0) + qty;
    }
    const delta: Record<string, number> = {};
    for (const size of new Set([...Object.keys(baseline), ...Object.keys(newSizeQty)])) {
      const d = (newSizeQty[size] ?? 0) - (baseline[size] ?? 0);
      if (d !== 0) delta[size] = d;
    }
    if (Object.keys(delta).length === 0) return null;
    const d = new Date();
    const recordedAt = `${localDateString(d)} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    const id = `tmp-fgfix-${batchId}-${d.getTime()}`;
    set({
      productionResults: [
        ...get().productionResults,
        { id, groupKey, mrpId: b.mrpId, vendorProduksi: b.vendorProduksi, poId: "", warna: b.warna, lengan: b.lengan, kind: "FG", sizeQty: delta, recordedAt, note: note + " (koreksi)" },
      ],
    });
    return id;
  }
  function dropOptimisticResult(id: string | null) {
    if (id) set({ productionResults: get().productionResults.filter((r) => r.id !== id) });
  }

  return withBusyTracking(set, {
  ...emptyState,

  hydrate: (snapshot) => {
    forgetAppliedSlices();
    set({ ...snapshot, hydrated: true });
  },
  // Fix (feedback batch 2026-09-10, item 6/10 "tombol ngeflick" di Good Receive & Cutting): dulu
  // cuma jalur backgroundRefresh/scheduleRefresh (dipanggil dari action DI DALAM store ini) yang
  // menunggu `inFlightWriteCount` balik ke 0 sebelum fetch -- StoreHydrator (components/shell/
  // store-hydrator.tsx) memanggil refresh() ini LANGSUNG dari mount/focus/visibilitychange/poll
  // 30 detik, sepenuhnya di luar guard itu. Kalau salah satu trigger itu (paling sering poll 30
  // detik) kebetulan bersamaan dengan action lain yang masih menulis (mis. markRollArrived,
  // updateBatchToCutting), snapshot yang diambil di sini bisa "separuh jalan" & menimpa balik
  // patch optimistic action itu -- sampai backgroundRefresh MILIK action itu sendiri datang
  // membetulkannya lagi sesaat kemudian. Itulah gejala "klik -> kelihatan belum kesimpan -> balik
  // lagi sudah tersimpan". Sekarang refresh() ITU SENDIRI menunggu semua tulisan yang sedang
  // berlangsung selesai dulu -- melindungi SEMUA pemanggil (StoreHydrator, login flow di
  // internal-auth-store.ts/vendor-auth-store.ts, DAN scheduleRefresh), bukan cuma jalur
  // backgroundRefresh yang sudah ter-guard.
  refresh: async (opts) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      await waitForNoInFlightWrites();
      const epochAtStart = writeEpoch;
      // Versi master hanya dikirim kalau store MEMANG sudah memegang data master (pengaman: kalau kosong,
      // minta penuh) -- server membuang field master dari hasil kalau versinya sama.
      const st = get();
      const holdsMaster = st.hargaKain.length > 0 || st.hargaMaklon.length > 0 || st.itemSellingPrices.length > 0;
      // Muat pertama / paksa penuh = tanpa penanda (semua bagian dikirim). Selain itu hanya bagian yang belum diubah lokal yang dipercaya.
      const sendTokens = !opts?.full && st.hydrated ? trustedSliceTokens(st as unknown as Record<string, unknown>) : null;
      const generationAtStart = sliceGeneration;
      const { busy: _snapshotBusy, dataVersion, masterVersion, weightTolerancePct, sliceTokens, ...snapshot } = await actions.getFlowSnapshotAction(holdsMaster ? lastMasterVersion : null, sendTokens);
      // Ada tulisan baru yang mulai selama snapshot di perjalanan -> snapshot ini bisa basi &
      // akan menimpa patch optimistic tulisan itu. Buang, ulangi (maks 4x; kalau tetap ada
      // tulisan terus-menerus, refresh milik tulisan terakhir yang akan menyegarkan).
      const stale = epochAtStart !== writeEpoch || inFlightWriteCount > 0;
      if (stale && (attempt < 3 || get().hydrated)) continue;
      // Balasan ini menghilangkan bagian berdasarkan penanda yang sudah kedaluwarsa (refresh lain menerapkan data lebih dulu): buang dan ulangi dengan penanda baru.
      if (sendTokens !== null && generationAtStart !== sliceGeneration) continue;
      // `busy` SENGAJA tidak ikut di-spread -- ini flag UI lokal punya store.ts (lihat
      // withBusyTracking), bukan bagian data server; overwrite balik pakai kosong/false dari sini
      // akan salah kalau ada action LAIN yang kebetulan masih berjalan bersamaan.
      // Toleransi selisih berat (Master Data SCM) dipasang ke derive.ts SEBELUM state di-set, supaya semua
      // turunan (klaim, kunci roll, dst.) yang dihitung ulang akibat snapshot ini langsung memakai angka terbaru.
      setWeightTolerancePct(weightTolerancePct);
      setWarnaAliasesForPricing(snapshot.warnaAliases ?? get().warnaAliases);
      set({ ...snapshot, weightTolerancePct, hydrated: true });
      // Penanda dicatat SETELAH set() supaya referensi yang dicatat = objek yang kini ada di store.
      rememberAppliedSlices(sliceTokens, get() as unknown as Record<string, unknown>);
      lastDataVersion = dataVersion;
      lastMasterVersion = masterVersion;
      return;
    }
  },
  refreshIfChanged: async () => {
    if (!get().hydrated || lastDataVersion === null) return get().refresh();
    const v = await actions.getDataVersionAction();
    if (v !== null && v === lastDataVersion) return; // tidak ada tulisan baru di server -- lewati snapshot penuh
    return get().refresh();
  },

  importMrp: async (parsed, customId) => {
    const id = await actions.importMrpAction(parsed, customId);
    backgroundRefresh();
    return id;
  },
  // PERFORMA: optimistic PATCH SEBELUM tulisnya selesai (bukan sesudah, beda dari
  // updateBatchToCutting) -- dropdown "Vendor Material" di Procurement langsung pindah nilai
  // seketika diklik, tidak nunggu round-trip server sama sekali. Aman: kalau tulisnya GAGAL,
  // state di-ROLLBACK ke sebelum klik + user diberi tahu lewat alert, jadi tidak pernah ada
  // kondisi UI bilang "sudah tersimpan" padahal database-nya beda (lihat juga markRollArrived
  // di bawah, pola yang sama).
  assignMaterialSupplier: async (mrpId, materialRowIds, supplier) => {
    const previous = get().mrpDetails;
    set({
      mrpDetails: previous.map((d) =>
        d.mrp.id !== mrpId ? d : { ...d, materialRows: d.materialRows.map((r) => (materialRowIds.includes(r.id) ? { ...r, supplier } : r)) }
      ),
    });
    try {
      await actions.assignMaterialSupplierAction(mrpId, materialRowIds, supplier);
    } catch (err) {
      set({ mrpDetails: previous });
      notifyError("Gagal menyimpan pilihan vendor material -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  assignMaterialEntitas: async (mrpId, materialRowId, entitas) => {
    const previous = get().mrpDetails;
    set({
      mrpDetails: previous.map((d) =>
        d.mrp.id !== mrpId ? d : { ...d, materialRows: d.materialRows.map((r) => (r.id === materialRowId ? { ...r, entitas } : r)) }
      ),
    });
    try {
      await actions.assignMaterialEntitasAction(mrpId, materialRowId, entitas);
    } catch (err) {
      set({ mrpDetails: previous });
      notifyError("Gagal menyimpan entitas material -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  // Versi per-roll (bukan per baris kode aduan utuh) -- server-nya bisa men-split 1 baris aduan
  // pola jadi 2 (id baru dibuat di server, lihat switchAduanVendorByRollAction), jadi TIDAK ada
  // optimistic update di sini -- tunggu backgroundRefresh untuk state final yang benar.
  switchAduanVendorByRoll: async (mrpId, warna, lengan, fromVendor, toVendor, rollCount) => {
    try {
      await actions.switchAduanVendorByRollAction(mrpId, warna, lengan, fromVendor, toVendor, rollCount);
    } catch (err) {
      notifyError("Gagal memindahkan roll -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  approvePpicMrp: async (mrpId) => {
    const previous = get().mrpDetails;
    set({
      mrpDetails: previous.map((d) =>
        d.mrp.id === mrpId ? { ...d, ppicApproval: "PPIC_APPROVED", dates: { ...d.dates, ppicApproved: localDateString(new Date()) } } : d
      ),
    });
    try {
      await actions.approvePpicMrpAction(mrpId);
    } catch (err) {
      set({ mrpDetails: previous });
      notifyError("Gagal menyetujui MRP -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  rejectPpicMrp: async (mrpId, reason) => {
    const previous = get().mrpDetails;
    set({ mrpDetails: previous.map((d) => (d.mrp.id === mrpId ? { ...d, ppicApproval: "REJECTED", ppicRejectionNote: reason } : d)) });
    try {
      await actions.rejectPpicMrpAction(mrpId, reason);
    } catch (err) {
      set({ mrpDetails: previous });
      notifyError("Gagal menolak MRP -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  // PERFORMA (2026-09-06): patch SEKETIKA dari hasil insert yang BENAR-BENAR sudah tersimpan
  // (sendPoToFinanceAction sekarang mengembalikan materialPOs/maklonPOs final, lihat komentar
  // panjang di sana) -- bukan optimistic/tebakan sebelum tulisnya selesai (beda dari
  // assignMaterialSupplier dkk di atas), tapi TETAP menghindari nunggu backgroundRefresh (snapshot
  // penuh, ~0.5-1.4 detik) sebelum baris PO baru kelihatan di Procurement. Aman karena PO baru ini
  // tidak mungkin sudah ada duplikatnya di array (id-nya baru digenerate barusan).
  sendPoToFinance: async (mrpId) => {
    const result = await actions.sendPoToFinanceAction(mrpId);
    set({
      materialPOs: [...get().materialPOs, ...result.materialPOs],
      maklonPOs: [...get().maklonPOs, ...result.maklonPOs],
      // Item 2026-09-18 ("Kirim PO ke Finance" parsial): poSent CUMA di-set true kalau server
      // bilang MRP ini sudah tuntas (mrpFullySent) -- kirim parsial (masih ada warna outstanding)
      // HARUS tetap poSent:false supaya MRP ini tidak hilang dari "MRP tanpa PO" (lihat
      // sendPoToFinanceAction). materialRows.sentToPoAt sendiri menyusul dari backgroundRefresh
      // (snapshot penuh), tidak di-patch optimistic di sini.
      mrpDetails: result.mrpFullySent
        ? get().mrpDetails.map((d) => (d.mrp.id === mrpId ? { ...d, poSent: true, dates: { ...d.dates, poSent: localDateString(new Date()) } } : d))
        : get().mrpDetails,
    });
    backgroundRefresh();
  },
  approveMaterialPo: async (id) => {
    await actions.approveMaterialPoAction(id);
    backgroundRefresh();
  },
  // Fitur "Bulatkan Roll" (owner 2026-09-18) -- tidak ada optimistic patch (server yang menentukan
  // PO mana yang kena, lihat scope !approved di actions.ts), tunggu backgroundRefresh untuk angka
  // yang benar.
  roundMaterialPoRollCounts: async () => {
    await actions.roundMaterialPoRollCountsAction();
    backgroundRefresh();
  },
  revertMaterialPoRollRounding: async () => {
    await actions.revertMaterialPoRollRoundingAction();
    backgroundRefresh();
  },
  // Matriks Approval PO (migration 0055): approval Finance BUKAN lagi selalu persetujuan final (bisa baru
  // langkah ke-3 dari 4), jadi TIDAK ada patch optimistic `approved: true` -- tunggu refresh dari server.
  approveMaklonPo: async (id) => {
    try {
      await actions.approveMaklonPoAction(id);
    } catch (err) {
      notifyError("Gagal menyetujui PO Produksi. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  cancelMaklonPoApproval: async (ids, reason) => {
    unwrapAction(await actions.cancelMaklonPoApprovalAction(ids, reason));
    backgroundRefresh();
  },
  approvePoStep: async (type, id, asRole, note) => {
    // Optimistic (owner 2026-10-28: "setujui lambat sekali, tidak tau sedang loading"): langkah persetujuan langsung dicatat di
    // approvalLog lokal sehingga baris pindah dari antrean seketika; status `approved` final tetap menunggu refresh server.
    // PO Material: server menerapkan ke semua PO satu supplier di MRP yang sama pada langkah yang sama -- ditiru di sini.
    const prevMaterial = get().materialPOs;
    const prevMaklon = get().maklonPOs;
    const at = new Date().toISOString();
    const withStep = <T extends { approvalLog?: PoApprovalEntry[] | null }>(p: T, step: number): T => ({
      ...p,
      approvalLog: [...(p.approvalLog ?? []), { step, role: asRole, action: "APPROVED" as const, at }],
    });
    if (type === "MAKLON") {
      set({
        maklonPOs: prevMaklon.map((p) => {
          if (p.id !== id) return p;
          const st = poApprovalState(p);
          return st.legacy || st.currentStep == null ? p : withStep(p, st.currentStep);
        }),
      });
    } else {
      const base = prevMaterial.find((p) => p.id === id);
      const baseState = base ? poApprovalState(base) : null;
      if (base && baseState && !baseState.legacy && baseState.currentStep != null) {
        const step = baseState.currentStep;
        set({
          materialPOs: prevMaterial.map((p) => {
            if (p.mrpId !== base.mrpId || p.supplier !== base.supplier || p.approved || p.status === "CANCELLED") return p;
            const st = poApprovalState(p);
            return st.legacy || st.rejected || st.currentStep !== step || !st.pendingRoles.includes(asRole) ? p : withStep(p, step);
          }),
        });
      }
    }
    try {
      unwrapAction(await actions.approvePoStepAction(type, id, asRole, note));
    } catch (err) {
      set({ materialPOs: prevMaterial, maklonPOs: prevMaklon });
      throw err;
    }
    backgroundRefresh();
  },
  rejectPoStep: async (type, id, asRole, note) => {
    unwrapAction(await actions.rejectPoStepAction(type, id, asRole, note));
    backgroundRefresh();
  },
  resubmitPo: async (type, id) => {
    unwrapAction(await actions.resubmitPoAction(type, id));
    backgroundRefresh();
  },
  bookInvoice: async (poId, input) => {
    unwrapAction(await actions.bookInvoiceAction(poId, input));
    backgroundRefresh();
  },
  // Patch di-cek dengan guard status yang PERSIS SAMA dengan setInvoicesPaidAction (cuma
  // transisi INVOICED->PAID / PAID->INVOICED yang valid) -- supaya tidak optimistically
  // mem-"bayar" invoice yang statusnya sebenarnya tidak akan berubah di server.
  setInvoicesTxnCreated: async (invoiceIds, created) => {
    const idSet = new Set(invoiceIds);
    const previous = get().invoices;
    const nowIsoStr = new Date().toISOString();
    set({
      invoices: previous.map((i) => {
        if (!idSet.has(i.id) || !invoiceAwaitingPayment(i)) return i;
        if (created) return i.txnCreatedAt ? i : { ...i, txnCreatedAt: nowIsoStr, txnCreatedBy: "Anda" };
        return { ...i, txnCreatedAt: undefined, txnCreatedBy: undefined };
      }),
    });
    try {
      unwrapAction(await actions.setInvoicesTxnCreatedAction(invoiceIds, created));
    } catch (err) {
      set({ invoices: previous });
      notifyError("Gagal mengubah penanda transaksi -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  setInvoicesPaid: async (invoiceIds, paid, proof, extra) => {
    const idSet = new Set(invoiceIds);
    const previous = get().invoices;
    const now = localDateString(new Date());
    set({
      invoices: previous.map((i) => {
        if (!idSet.has(i.id)) return i;
        // Invoice "terima lebih awal" yang belum dibayar: cuma tanggal bayar + bukti yang terisi, status (DELIVERY dst) tidak mundur.
        if (paid && i.status !== "INVOICED" && invoiceAwaitingPayment(i)) return { ...i, paidAt: now, buktiBayarAt: proof ? now : i.buktiBayarAt, buktiBayarFileName: proof?.fileName ?? i.buktiBayarFileName, supportFileName: extra?.support ? (extra.support.fileName ?? "dokumen-pendukung") : i.supportFileName };
        if (paid && i.status === "INVOICED") return { ...i, status: "PAID", paidAt: now, buktiBayarAt: proof ? now : i.buktiBayarAt, buktiBayarFileName: proof?.fileName ?? i.buktiBayarFileName, supportFileName: extra?.support ? (extra.support.fileName ?? "dokumen-pendukung") : i.supportFileName };
        if (!paid && i.status === "PAID") return { ...i, status: "INVOICED", paidAt: undefined };
        return i;
      }),
    });
    try {
      await actions.setInvoicesPaidAction(invoiceIds, paid, proof, extra);
    } catch (err) {
      set({ invoices: previous });
      notifyError("Gagal mengubah status pembayaran -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  setInvoicePaymentProof: async (invoiceIds, dataUrl, fileName) => {
    await actions.setInvoicePaymentProofAction(invoiceIds, dataUrl, fileName);
    backgroundRefresh();
  },
  // Tanpa patch optimistic: server bisa menolak (status berubah, PO belum disetujui), jadi layar menunggu data asli.
  setInvoiceEarlyDelivery: async (invoiceId, deliveryDate, reason) => {
    unwrapAction(await actions.setInvoiceEarlyDeliveryAction(invoiceId, deliveryDate, reason));
    await get().refresh();
  },
  setInvoicesDelivery: async (invoiceIds, deliveryDate) => {
    const idSet = new Set(invoiceIds);
    const previous = get().invoices;
    set({
      invoices: previous.map((i) => (idSet.has(i.id) && i.status === "PAID" ? { ...i, status: "DELIVERY", deliveredAt: deliveryDate } : i)),
    });
    try {
      await actions.setInvoicesDeliveryAction(invoiceIds, deliveryDate);
    } catch (err) {
      set({ invoices: previous });
      notifyError("Gagal mengatur tanggal delivery -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  // Optimistic PATCH sebelum tulisnya selesai (sama seperti assignMaterialSupplier di atas) --
  // "Tandai diterima" langsung ganti jadi pill "Diterima" seketika diklik. status/receivedAt
  // invoice dihitung persis logika server-nya (markRollArrivedAction: DELIVERY -> RECEIVING,
  // receivedAt cuma diisi kalau belum ada) supaya tidak menyimpang dari yang bakal ditulis.
  // Rollback + alert kalau tulisnya gagal.
  markRollArrived: async (invoiceId, warna, lengan, rollIndex, codeRoll, codeLot) => {
    const colorKey = `${warna}|${lengan}`;
    const arrivedAt = localDateString(new Date());
    const previous = get().invoices;
    set({
      invoices: previous.map((inv) => {
        if (inv.id !== invoiceId) return inv;
        const arr = [...(inv.rollArrivals[colorKey] ?? [])];
        // Revisi 2026-09-29 (owner: "buat untuk vendor produksi bisa input code lot") --
        // codeLot SEKARANG opsional diisi vendor di sini KALAU rollnya belum punya code_lot dari
        // Procurement (lihat gating di receiving/page.tsx: input cuma muncul kalau r.codeLot masih
        // kosong) -- vendor TIDAK BISA menimpa code_lot yang sudah diinput Procurement saat Paying
        // Voucher (ColorEntry.lots), cuma mengisi yang masih kosong.
        arr[rollIndex] = { arrivedAt, codeRoll, codeLot: codeLot?.trim() || undefined };
        return {
          ...inv,
          rollArrivals: { ...inv.rollArrivals, [colorKey]: arr },
          status: inv.status === "DELIVERY" ? "RECEIVING" : inv.status,
          receivedAt: inv.receivedAt ?? arrivedAt,
        };
      }),
    });
    try {
      unwrapAction(await actions.markRollArrivedAction(invoiceId, warna, lengan, rollIndex, codeRoll, codeLot));
    } catch (err) {
      set({ invoices: previous });
      notifyError("Gagal menandai roll diterima -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  receiveMaterialBatch: async (invoiceId, warna, lengan, rolls, addBuyIds) => {
    if (rolls.length === 0 && addBuyIds.length === 0) return;
    const colorKey = `${warna}|${lengan}`;
    const arrivedAt = localDateString(new Date());
    const previous = get().invoices;
    set({
      invoices: previous.map((inv) => {
        if (inv.id !== invoiceId) return inv;
        const arr = [...(inv.rollArrivals[colorKey] ?? [])];
        for (const r of rolls) arr[r.rollIndex] = { arrivedAt, codeRoll: r.codeRoll, codeLot: r.codeLot?.trim() || undefined };
        const receipts = { ...inv.addBuyReceipts };
        for (const id of addBuyIds) receipts[id] = { receivedAt: arrivedAt };
        return {
          ...inv,
          rollArrivals: rolls.length > 0 ? { ...inv.rollArrivals, [colorKey]: arr } : inv.rollArrivals,
          addBuyReceipts: receipts,
          status: inv.status === "DELIVERY" ? "RECEIVING" : inv.status,
          receivedAt: inv.receivedAt ?? arrivedAt,
        };
      }),
    });
    try {
      unwrapAction(await actions.receiveMaterialBatchAction(invoiceId, warna, lengan, rolls, addBuyIds));
    } catch (err) {
      set({ invoices: previous });
      notifyError("Gagal menandai material diterima -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  // Optimistic sama seperti markRollArrived -- lot langsung tampil di baris roll, rollback + alert
  // kalau server menolak (mis. ternyata lot sudah diisi Procurement di sesi lain).
  setRollCodeLot: async (invoiceId, warna, lengan, rollIndex, codeLot) => {
    const colorKey = `${warna}|${lengan}`;
    const lot = codeLot.trim();
    if (!lot) return;
    const previous = get().invoices;
    set({
      invoices: previous.map((inv) => {
        if (inv.id !== invoiceId) return inv;
        const arrivals = [...(inv.rollArrivals[colorKey] ?? [])];
        if (arrivals[rollIndex]) arrivals[rollIndex] = { ...arrivals[rollIndex]!, codeLot: lot };
        const receipts = [...(inv.rollReceipts[colorKey] ?? [])];
        if (receipts[rollIndex]) receipts[rollIndex] = { ...receipts[rollIndex]!, codeLot: lot };
        return {
          ...inv,
          rollArrivals: { ...inv.rollArrivals, [colorKey]: arrivals },
          rollReceipts: { ...inv.rollReceipts, [colorKey]: receipts },
        };
      }),
    });
    try {
      await actions.setRollCodeLotAction(invoiceId, warna, lengan, rollIndex, lot);
    } catch (err) {
      set({ invoices: previous });
      notifyError("Gagal menyimpan code lot -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  // Optimistic PATCH sebelum tulisnya selesai (pola sama seperti assignMaterialSupplier/
  // markRollArrived) -- HANYA untuk jalur NON-claim (claim === undefined), yaitu kasus paling umum
  // (roll dalam toleransi, atau lebih berat -- item 4) yang dipicu tombol "Simpan"/"Simpan semua"
  // di Cutting. Jalur claim (upload foto, lebih jarang & lebih rawan gagal validasi ukuran/tipe
  // gambar server-side) SENGAJA TETAP menunggu seperti biasa -- lihat catatan yang sama di batch
  // perbaikan sebelumnya soal kenapa aksi dengan hasil "belum pasti sampai server selesai" tidak
  // dioptimalkan begitu saja. `receivedAt` di RollReceipt TIDAK diubah (itu tanggal Good Receive,
  // dari raw_material_invoice_rolls.received_at yang sama dipakai RollArrival -- bukan tanggal
  // ditimbang, lihat lib/mrp/repo/snapshot.ts) -- diwariskan dari nilai yang sudah ada.
  receiveRawMaterialRoll: async (invoiceId, warna, lengan, rollIndex, netKg, claim, codeRoll, photo) => {
    const colorKey = `${warna}|${lengan}`;
    const claimKey = `${invoiceId}|${warna}|${lengan}|${rollIndex}`;
    const previousInvoices = get().invoices;
    const previousClaimResolutions = get().materialClaimResolutions;
    const previousClaimReturRequests = get().materialClaimReturRequests;
    const previousClaimReturDeliveries = get().materialClaimReturDeliveries;
    const previousClaimReturReceipts = get().materialClaimReturReceipts;
    if (!claim) {
      const trimmedCodeRoll = codeRoll?.trim() || undefined;
      const nowD = new Date();
      const weighedNow = `${localDateString(nowD)} ${String(nowD.getHours()).padStart(2, "0")}:${String(nowD.getMinutes()).padStart(2, "0")}`;
      set({
        invoices: previousInvoices.map((inv) => {
          if (inv.id !== invoiceId) return inv;
          const arr = [...(inv.rollReceipts[colorKey] ?? [])];
          const existing = arr[rollIndex];
          arr[rollIndex] = {
            netKg,
            receivedAt: existing?.receivedAt ?? inv.rollArrivals[colorKey]?.[rollIndex]?.arrivedAt ?? "",
            codeRoll: trimmedCodeRoll ?? existing?.codeRoll,
            codeLot: existing?.codeLot,
            // claimPhotoAt DIBERSIHKAN (jalur non-claim, mirror update.claim_photo_at = null di
            // receiveRawMaterialRollAction); weighConfirmedAt SELALU direset tiap ditimbang ulang
            // (item 13, mirror update.weigh_confirmed_at = null yang tanpa syarat di server).
            claimPhotoAt: undefined,
            // Revisi 2026-09-19: tahap Konfirmasi dihapus -- simpan timbang non-klaim = langsung
            // terkonfirmasi (mirror weigh_confirmed_at: nowIso() di receiveRawMaterialRollAction).
            weighConfirmedAt: weighedNow,
          };
          return { ...inv, rollReceipts: { ...inv.rollReceipts, [colorKey]: arr } };
        }),
      });
      const clearClaimRecord = <T extends Record<string, unknown>>(prev: T): T => {
        const next = { ...prev };
        delete next[claimKey];
        return next;
      };
      set({
        materialClaimResolutions: clearClaimRecord(previousClaimResolutions),
        materialClaimReturRequests: clearClaimRecord(previousClaimReturRequests),
        materialClaimReturDeliveries: clearClaimRecord(previousClaimReturDeliveries),
        materialClaimReturReceipts: clearClaimRecord(previousClaimReturReceipts),
      });
    }
    try {
      await actions.receiveRawMaterialRollAction(invoiceId, warna, lengan, rollIndex, netKg, claim, codeRoll, photo);
    } catch (err) {
      if (!claim) {
        set({
          invoices: previousInvoices,
          materialClaimResolutions: previousClaimResolutions,
          materialClaimReturRequests: previousClaimReturRequests,
          materialClaimReturDeliveries: previousClaimReturDeliveries,
          materialClaimReturReceipts: previousClaimReturReceipts,
        });
      }
      notifyError("Gagal menyimpan hasil timbang -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  // Fix loading blocking tombol "Konfirmasi (n)" -- DULU nunggu PENUH round-trip server dulu baru
  // UI berubah (isPending menahan tombol dgn teks "Mengonfirmasi…"). Sekarang optimistic PENUH
  // (patch SEBELUM await, pola sama seperti markRollArrived) -- weighConfirmedAt di-set utk SEMUA
  // roll di `items` SEKETIKA. Kalau server skip SEBAGIAN (net_kg belum terisi/masih claimable/
  // bukan invoice vendor ini, jarang), batalkan patch optimistic KHUSUS roll yang di-skip itu saja
  // (bukan revert semua -- yang berhasil dikonfirmasi tetap dikonfirmasi).
  confirmRollWeigh: async (items) => {
    const nowIso = () => {
      // Mirror helper privat nowIso() di actions.ts (tidak diekspor dari sana) -- format
      // "YYYY-MM-DD HH:mm", sama seperti nilai yang bakal ditulis confirmRollWeighAction ke
      // weigh_confirmed_at. Nilai persis TIDAK krusial di sini (weighConfirmedAt cuma dipakai
      // sebagai flag ada/tidak-ada, lihat derive.ts) -- backgroundRefresh() di bawah akan
      // menggantinya dengan nilai server yang sebenarnya begitu snapshot berikutnya datang.
      const d = new Date();
      const hh = String(d.getHours()).padStart(2, "0");
      const mm = String(d.getMinutes()).padStart(2, "0");
      return `${localDateString(d)} ${hh}:${mm}`;
    };
    const now = nowIso();
    const previous = get().invoices;
    set({
      invoices: previous.map((inv) => {
        const relevant = items.filter((it) => it.invoiceId === inv.id);
        if (relevant.length === 0) return inv;
        const rollReceipts = { ...inv.rollReceipts };
        for (const it of relevant) {
          const colorKey = `${it.warna}|${it.lengan}`;
          const arr = [...(rollReceipts[colorKey] ?? [])];
          if (arr[it.rollIndex]) arr[it.rollIndex] = { ...arr[it.rollIndex]!, weighConfirmedAt: now };
          rollReceipts[colorKey] = arr;
        }
        return { ...inv, rollReceipts };
      }),
    });
    let result: { confirmed: number; skipped: { invoiceId: string; warna: string; lengan: Lengan; rollIndex: number }[] };
    try {
      result = await actions.confirmRollWeighAction(items);
    } catch (err) {
      set({ invoices: previous }); // gagal total -- revert semua patch optimistic di atas
      notifyError("Gagal mengonfirmasi timbang -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      // Fix (review 2026-09-14): confirmRollWeighAction sendiri LOOP per item di server (tidak
      // atomik) -- kalau throw-nya terjadi di TENGAH loop itu (mis. query ownership utk item ke-3
      // gagal jaringan), sebagian item SEBELUMNYA bisa saja sudah benar-benar ter-`weigh_confirmed_at`
      // di DB walau promise ini akhirnya reject. Revert optimistic murni lokal di atas tidak tahu
      // soal itu -- backgroundRefresh() di sini memastikan client balik konsisten dengan keadaan
      // DB yang sebenarnya, bukan cuma asumsi "gagal total = tidak ada yang berubah".
      backgroundRefresh();
      throw err;
    }
    if (result.skipped.length > 0) {
      set({
        invoices: get().invoices.map((inv) => {
          const relevant = result.skipped.filter((it) => it.invoiceId === inv.id);
          if (relevant.length === 0) return inv;
          const rollReceipts = { ...inv.rollReceipts };
          for (const it of relevant) {
            const colorKey = `${it.warna}|${it.lengan}`;
            const arr = [...(rollReceipts[colorKey] ?? [])];
            if (arr[it.rollIndex]) arr[it.rollIndex] = { ...arr[it.rollIndex]!, weighConfirmedAt: undefined };
            rollReceipts[colorKey] = arr;
          }
          return { ...inv, rollReceipts };
        }),
      });
    }
    backgroundRefresh();
    return result;
  },
  // Item 13 (feedback batch 2026-09-10): klaim fisik dari roll yang sudah masuk resting -- batch-
  // nya dihapus server-side (lihat submitCuttingDefectClaimAction), jadi TIDAK optimistic (perlu
  // snapshot baru supaya "Material dalam produksi" & "Timbang roll" langsung konsisten).
  submitRollDefectClaim: async (rolls, note, photo) => {
    const result = unwrapAction(await actions.submitRollDefectClaimAction(rolls, note, photo));
    backgroundRefresh();
    return result;
  },
  submitCuttingDefectClaim: async (batchIds, note, photo) => {
    const result = await actions.submitCuttingDefectClaimAction(batchIds, note, photo);
    backgroundRefresh();
    return result;
  },
  // PERFORMA (owner-reported: tombol "Resting" freeze tanpa tanda apa pun untuk beberapa roll
  // sekaligus) -- startProductionBatchesAction mengembalikan ProductionBatch yang baru dibuat
  // (id readable-nya baru diketahui setelah insert, tidak bisa ditebak optimistic SEBELUM itu),
  // jadi di-patch LANGSUNG dari hasil nyatanya (pola sama sendPoToFinance/updateBatchToCutting)
  // -- SATU round-trip untuk semua roll, bukan N berurutan seperti startProductionBatch (lama).
  startProductionBatches: async (input) => {
    let created;
    try {
      created = unwrapAction(await actions.startProductionBatchesAction(input));
    } catch (err) {
      backgroundRefresh(); // mis. roll sudah di-resting tim lain -- muat ulang supaya daftar roll tersedia benar
      throw err;
    }
    set({ productionBatches: [...get().productionBatches, ...created] });
    backgroundRefresh();
  },
  submitProductionResult: async (input) => {
    await actions.submitProductionResultAction(input);
    backgroundRefresh();
  },
  // Optimistic PATCH sebelum tulisnya selesai (pola sama markRollArrived) -- fgSizeQty & closedAt
  // 100% deterministik dari argumen (batchId, fgSizeQty) yang dioper, tidak ada nilai yang baru
  // pasti setelah server selesai (beda dari confirmFgDone yang menghitung reject otomatis).
  closeProductionBatch: async (batchId, fgSizeQty, expectedFg) => {
    const previous = get().productionBatches;
    const tmpResultId = optimisticFgLog(batchId, fgSizeQty);
    set({
      productionBatches: previous.map((b) => (b.id === batchId ? { ...b, fgSizeQty, closedAt: b.closedAt ?? localDateString(new Date()) } : b)),
    });
    try {
      unwrapAction(await actions.closeProductionBatchAction(batchId, fgSizeQty, expectedFg));
    } catch (err) {
      set({ productionBatches: previous });
      dropOptimisticResult(tmpResultId);
      notifyError("Gagal menutup roll -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      backgroundRefresh(); // data terbaru (mis. milik tim lain) langsung dimuat
      throw err;
    }
    backgroundRefresh();
  },
  // Optimistic PATCH -- closedAt dikosongkan seketika; gagal (grup sudah Selesai Produksi / roll sudah
  // dikirim) -> rollback + alert dengan alasan asli.
  editRollFg: async (batchId, sizeQty) => {
    const previous = get().productionBatches;
    const cleaned = Object.fromEntries(Object.entries(sizeQty).filter(([, q]) => q > 0));
    const tmpResultId = optimisticFgCorrection(batchId, cleaned);
    // Roll terbuka yang jadi penuh ikut tertutup otomatis di server; layar langsung menampilkannya tertutup.
    const isFull = (b: ProductionBatch) => {
      const t = Object.entries(b.sizeQty ?? {});
      return t.some(([, q]) => q > 0) && t.every(([size, q]) => q <= 0 || (cleaned[size] ?? 0) >= q);
    };
    set({
      productionBatches: previous.map((b) => (b.id === batchId ? { ...b, fgSizeQty: Object.keys(cleaned).length > 0 ? cleaned : undefined, closedAt: b.closedAt ?? (isFull(b) ? localDateString(new Date()) : undefined) } : b)),
    });
    try {
      unwrapAction(await actions.editRollFgAction(batchId, sizeQty));
    } catch (err) {
      set({ productionBatches: previous });
      dropOptimisticResult(tmpResultId);
      notifyError("Gagal menyimpan koreksi FG -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  reopenProductionBatch: async (batchId) => {
    const previous = get().productionBatches;
    set({ productionBatches: previous.map((b) => (b.id === batchId ? { ...b, closedAt: undefined } : b)) });
    try {
      unwrapAction(await actions.reopenProductionBatchAction(batchId));
    } catch (err) {
      set({ productionBatches: previous });
      notifyError("Gagal membuka roll -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  // Optimistic PATCH -- sama seperti closeProductionBatch di atas, sizeQty deterministik dari
  // argumen (server REPLACE penuh, bukan merge, jadi client meniru persis).
  saveFgProgress: async (batchId, sizeQty, expectedFg) => {
    const previous = get().productionBatches;
    const tmpResultId = optimisticFgLog(batchId, sizeQty);
    set({ productionBatches: previous.map((b) => (b.id === batchId ? { ...b, fgSizeQty: sizeQty } : b)) });
    try {
      unwrapAction(await actions.saveFgProgressAction(batchId, sizeQty, expectedFg));
    } catch (err) {
      set({ productionBatches: previous });
      dropOptimisticResult(tmpResultId);
      notifyError("Gagal menyimpan progres FG -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      backgroundRefresh(); // data terbaru (mis. milik tim lain) langsung dimuat
      throw err;
    }
    backgroundRefresh();
  },
  // PERFORMA: createDeliveryKoliAction mengembalikan DeliveryKoli yang baru dibuat (id-nya baru
  // pasti setelah server generate, tidak bisa ditebak optimistic SEBELUM itu -- pola sama
  // startProductionBatches di atas) -- di-patch LANGSUNG dari hasil nyatanya, tanpa menunggu
  // backgroundRefresh (snapshot 32-tabel) cuma untuk koli baru ini muncul.
  // Revisi 2026-09-19 (owner: "Simpan koli butuh loading, harusnya langsung ada hasilnya"): koli
  // SEKARANG muncul di daftar "Koli belum dikirim" SEKETIKA (baris sementara id "tmp-koli-...",
  // items apa adanya dari form), lalu diganti hasil nyata server (id resmi + items yang sudah
  // di-clamp & diberi sourceBatchId) begitu tulisan selesai. Gagal -> baris sementara dihapus +
  // alert. UI melarang memilih/mengedit baris "tmp-" (lihat pengiriman/page.tsx).
  createDeliveryKoli: async (input) => {
    const tmpId = `tmp-koli-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    set({ deliveryKolis: [...get().deliveryKolis, { id: tmpId, ...input, createdAt: localDateString(new Date()) }] });
    let created;
    try {
      created = unwrapAction(await actions.createDeliveryKoliAction(input));
    } catch (err) {
      set({ deliveryKolis: get().deliveryKolis.filter((k) => k.id !== tmpId) });
      notifyError("Gagal menyimpan koli -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    // filter dulu (kalau snapshot sudah keburu membawa koli asli, jangan sampai dobel).
    set({ deliveryKolis: get().deliveryKolis.filter((k) => k.id !== created.id).map((k) => (k.id === tmpId ? created : k)) });
    backgroundRefresh();
  },
  // TIDAK dibuat optimistic -- foto lampiran belum tentu valid (divalidasi server) & melibatkan
  // upload, pola sama seperti submitCuttingDefectClaim (bukan skalar sederhana).
  setKoliEkspedisiResiGroup: async (koliIds, ekspedisi, note, noResi, photo, beratByKoli) => {
    unwrapAction(await actions.setKoliEkspedisiResiGroupAction(koliIds, ekspedisi, note, noResi, photo, beratByKoli));
    // Patch lokal SETELAH server sukses (foto/berat sudah tervalidasi di server): koli langsung
    // pindah ke Riwayat Pengiriman tanpa menunggu snapshot penuh. resiGroupId sementara dipakai
    // bersama supaya koli sesama resi tetap 1 grup di layar; diganti nilai asli saat refresh.
    {
      const idSet = new Set(koliIds);
      const now = new Date();
      const notedAt = `${localDateString(now)} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
      const tmpResi = `tmp-resi-${now.getTime()}`;
      set({
        deliveryKolis: get().deliveryKolis.map((k) =>
          idSet.has(k.id) && !k.deliveredAt
            ? {
                ...k,
                ekspedisi,
                noResi: noResi.trim(),
                ekspedisiNote: note.trim(),
                ekspedisiNoteAt: notedAt,
                resiGroupId: tmpResi,
                beratKoli: beratByKoli[k.id] ?? k.beratKoli,
                deliveredAt: localDateString(now),
              }
            : k
        ),
      });
    }
    backgroundRefresh();
  },
  // TIDAK dibuat optimistic -- deliverKoliResiGroupAction diam-diam no-op (tidak set
  // delivered_at, TIDAK throw) kalau ekspedisi belum ter-set sama sekali (lihat
  // lib/mrp/actions.ts, mirip alasan markKoliDeliveredAction lama). Kalau di-optimistic, UI bisa
  // terlanjur bilang "terkirim" padahal server sebenarnya menolak tanpa error yang bisa ditangkap.
  // Optimistic PATCH -- beratKoli & deliveredAt 100% deterministik dari argumen (items sudah
  // punya beratKoli tiap koli, server cuma menulis apa adanya + guard kepemilikan/ekspedisi yang
  // sudah pasti terpenuhi begitu tombol ini kelihatan di UI).
  deliverKoliResiGroup: async (items) => {
    const idSet = new Set(items.map((it) => it.koliId));
    const beratByKoli = new Map(items.map((it) => [it.koliId, it.beratKoli]));
    const previous = get().deliveryKolis;
    const deliveredAt = localDateString(new Date());
    set({
      deliveryKolis: previous.map((k) => (idSet.has(k.id) ? { ...k, beratKoli: beratByKoli.get(k.id), deliveredAt } : k)),
    });
    try {
      await actions.deliverKoliResiGroupAction(items);
    } catch (err) {
      set({ deliveryKolis: previous });
      notifyError("Gagal delivery koli -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  // Optimistic PATCH -- cuma flag `resiInvoicedAt` (dipakai halaman Pengiriman utk menyembunyikan
  // grup ini dari daftar "belum invoice") yang di-patch di sini; invoice vendor BARU-nya sendiri
  // (id, qty per baris) baru pasti setelah server selesai (dihitung ulang dari snapshot fresh,
  // lihat submitResiGroupInvoiceAction) -- tapi itu tidak perlu tampil SEKETIKA di halaman vendor
  // ini (baru relevan di Procurement/Finance), jadi cukup backgroundRefresh yang membawanya nanti.
  submitResiGroupInvoice: async (koliIds) => {
    const idSet = new Set(koliIds);
    const previous = get().deliveryKolis;
    const resiInvoicedAt = localDateString(new Date());
    set({ deliveryKolis: previous.map((k) => (idSet.has(k.id) ? { ...k, resiInvoicedAt } : k)) });
    try {
      await actions.submitResiGroupInvoiceAction(koliIds);
    } catch (err) {
      set({ deliveryKolis: previous });
      notifyError("Gagal submit invoice -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  createVendorInvoice: async (input) => {
    await actions.createVendorInvoiceAction(input);
    backgroundRefresh();
  },
  setVendorInvoiceStatus: async (invoiceId, status) => {
    const previous = get().vendorInvoices;
    const now = localDateString(new Date());
    set({
      vendorInvoices: previous.map((i) =>
        i.id === invoiceId ? { ...i, status, approvedAt: status === "APPROVED" ? now : i.approvedAt, paidAt: status === "PAID" ? now : i.paidAt } : i
      ),
    });
    try {
      await actions.setVendorInvoiceStatusAction(invoiceId, status);
    } catch (err) {
      set({ vendorInvoices: previous });
      notifyError("Gagal mengubah status invoice vendor -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  repriceVendorInvoices: async () => {
    const res = await actions.repriceVendorInvoicesAction();
    if (!res.ok) throw new Error(res.error);
    backgroundRefresh();
    return res.data;
  },
  // TIDAK dibuat optimistic -- adjustment baru butuh id baru dari server (nextReadableId), tidak
  // bisa dipastikan dari argumen saja tanpa risiko id sementara yang harus direkonsiliasi.
  addVendorInvoiceAdjustment: async (invoiceId, input) => {
    const res = await actions.addVendorInvoiceAdjustmentAction(invoiceId, input);
    if (!res.ok) throw new Error(res.error);
    backgroundRefresh();
    return res.data.id;
  },
  setVendorInvoiceAdjustmentMrp: async (adjustmentId, mrpId) => {
    unwrapAction(await actions.setVendorInvoiceAdjustmentMrpAction(adjustmentId, mrpId));
    backgroundRefresh();
  },
  // TIDAK optimistic -- nomor unik dan DP/sisa dihitung/dicek di server; hasilnya dimuat ulang sesudah sukses.
  savePaymentProposal: async (input) => {
    try {
      unwrapAction(await actions.savePaymentProposalAction(input));
    } catch (err) {
      notifyError("Gagal menyimpan proposal pembayaran. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  deletePaymentProposal: async (no) => {
    try {
      unwrapAction(await actions.deletePaymentProposalAction(no));
    } catch (err) {
      notifyError("Gagal menghapus proposal pembayaran. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  payVendorInvoices: async (payKeys, proof) => {
    const previous = get().vendorInvoices;
    const keys = payKeys.map(parsePartKey);
    const paidAt = localDateString(new Date());
    const buktiBayarAt = new Date().toISOString();
    set({
      vendorInvoices: previous.map((i): VendorInvoice => {
        const mine = keys.filter((k) => k.invoiceId === i.id);
        if (mine.length === 0 || i.status === "PAID") return i;
        if (!isSplitInvoice(i)) return { ...i, status: "PAID", paidAt, buktiBayarAt, buktiBayarFileName: proof.fileName };
        const mrpPayments = patchMrpPayments(i, mine.map((k) => k.mrpId ?? ""), { paidAt, buktiBayarAt, buktiBayarFileName: proof.fileName });
        const allPaid = vendorInvoiceMrpIds(i).every((m) => mrpPayments.some((p) => p.mrpId === m && p.paidAt));
        return allPaid ? { ...i, mrpPayments, status: "PAID", paidAt } : { ...i, mrpPayments };
      }),
    });
    try {
      unwrapAction(await actions.payVendorInvoicesAction(payKeys, proof));
    } catch (err) {
      set({ vendorInvoices: previous });
      notifyError("Gagal membayar invoice vendor -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  setVendorInvoicesTxnCreated: async (payKeys, created) => {
    const keys = payKeys.map(parsePartKey);
    const previous = get().vendorInvoices;
    const nowIsoStr = new Date().toISOString();
    const mark = created ? { txnCreatedAt: nowIsoStr, txnCreatedBy: "Anda" } : { txnCreatedAt: undefined, txnCreatedBy: undefined };
    set({
      vendorInvoices: previous.map((i) => {
        const mine = keys.filter((k) => k.invoiceId === i.id);
        if (mine.length === 0 || i.status !== "APPROVED") return i;
        if (!isSplitInvoice(i)) return created && i.txnCreatedAt ? i : { ...i, ...mark };
        // Penanda pertama tidak ditimpa.
        const targets = mine.map((k) => k.mrpId ?? "").filter((m) => !created || !(i.mrpPayments?.find((p) => p.mrpId === m) ?? i).txnCreatedAt);
        return { ...i, mrpPayments: patchMrpPayments(i, targets, mark) };
      }),
    });
    try {
      unwrapAction(await actions.setVendorInvoicesTxnCreatedAction(payKeys, created));
    } catch (err) {
      set({ vendorInvoices: previous });
      notifyError("Gagal mengubah penanda transaksi -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  setVendorInvoicePaymentProof: async (invoiceIds, proof) => {
    try {
      unwrapAction(await actions.setVendorInvoicePaymentProofAction(invoiceIds, proof));
    } catch (err) {
      notifyError("Gagal menyimpan bukti pembayaran. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  // Invoice Ekspedisi: perubahan status dipatch dulu di klien (nilainya pasti dari argumen), dibatalkan kalau server menolak.
  saveEkspedisiInvoice: async (input, files = []) => {
    const previous = get().deliveryKolis;
    // Bila ada file ke-2 dst., pengajuan menunggu semua file terunggah (nota hanya boleh diganti selagi belum diajukan); selain itu diajukan di panggilan pertama.
    const submitInFirst = !!input.submit && files.length <= 1;
    // Baris bisa menggabungkan beberapa grup resi vendor bernomor sama (`keys`); semua koli-nya mendapat invoice yang sama dengan groupKey = kunci utama.
    const keySet = new Set(input.keys && input.keys.length > 0 ? input.keys : [input.key]);
    const merging = keySet.size > 1;
    const operan = (input.operan ?? []).map((o) => ({ noResi: o.noResi.trim(), ekspedisi: o.ekspedisi?.trim() || undefined, biaya: Math.round(o.biaya), noNota: o.noNota?.trim() || undefined }));
    const biayaUtama = Math.round(input.biaya);
    set({
      deliveryKolis: previous.map((k) =>
        keySet.has(k.resiGroupId ?? k.id) || k.ekspedisiInvoice?.groupKey === input.key
          ? {
              ...k,
              noResi: input.noResi.trim(),
              ekspedisiInvoice: {
                ...(k.ekspedisiInvoice ?? { status: "DRAFT" as const, noResi: "" }),
                groupKey: merging ? input.key : undefined,
                status: submitInFirst ? "SUBMITTED" : "DRAFT",
                noResi: input.noResi.trim(),
                noResiAsli: k.ekspedisiInvoice?.noResiAsli ?? (k.noResi && k.noResi !== input.noResi.trim() ? k.noResi : undefined),
                biaya: biayaUtama + operan.reduce((s, o) => s + o.biaya, 0),
                biayaUtama: operan.length > 0 ? biayaUtama : undefined,
                operan: operan.length > 0 ? operan : undefined,
                noNota: input.noNota?.trim() || undefined,
                catatan: input.catatan?.trim() || undefined,
                notaCount: files.length > 0 ? files.length : k.ekspedisiInvoice?.notaCount,
              },
            }
          : k
      ),
    });
    try {
      unwrapAction(await actions.saveEkspedisiInvoiceAction({ ...input, submit: submitInFirst }, files[0]));
    } catch (err) {
      set({ deliveryKolis: previous });
      notifyError("Gagal menyimpan invoice ekspedisi -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    // Biaya sudah tersimpan. File ke-2 dst. (jarang) dan pengajuan menyusul berurutan; kegagalannya dilaporkan tanpa membatalkan yang sudah tersimpan.
    let extraError: string | undefined;
    for (const file of files.slice(1)) {
      const res = await actions.addEkspedisiInvoiceFileAction(input.key, "NOTA", file, false);
      if (!res.ok) {
        extraError = res.error;
        break;
      }
    }
    if (!extraError && input.submit && !submitInFirst) {
      const res = await actions.submitEkspedisiInvoiceAction(input.key);
      if (!res.ok) extraError = res.error;
    }
    backgroundRefresh();
    return { extraError };
  },
  submitEkspedisiInvoice: async (key) => {
    const previous = get().deliveryKolis;
    set({ deliveryKolis: previous.map((k) => ((k.resiGroupId ?? k.id) === key || k.ekspedisiInvoice?.groupKey === key) && k.ekspedisiInvoice ? { ...k, ekspedisiInvoice: { ...k.ekspedisiInvoice, status: "SUBMITTED" } } : k) });
    try {
      unwrapAction(await actions.submitEkspedisiInvoiceAction(key));
    } catch (err) {
      set({ deliveryKolis: previous });
      notifyError("Gagal mengajukan invoice ekspedisi ke Finance. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  withdrawEkspedisiInvoice: async (key) => {
    const previous = get().deliveryKolis;
    set({ deliveryKolis: previous.map((k) => ((k.resiGroupId ?? k.id) === key || k.ekspedisiInvoice?.groupKey === key) && k.ekspedisiInvoice ? { ...k, ekspedisiInvoice: { ...k.ekspedisiInvoice, status: "DRAFT" } } : k) });
    try {
      unwrapAction(await actions.withdrawEkspedisiInvoiceAction(key));
    } catch (err) {
      set({ deliveryKolis: previous });
      notifyError("Gagal menarik kembali invoice ekspedisi. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  adjustEkspedisiDeposit: async (input) => {
    try {
      unwrapAction(await actions.adjustEkspedisiDepositAction(input));
    } catch (err) {
      notifyError("Gagal mengubah deposit ekspedisi. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  payEkspedisiInvoiceWithDeposit: async (key) => {
    let result: { paidFully: boolean; used: number; sisa: number };
    try {
      result = unwrapAction(await actions.payEkspedisiInvoiceWithDepositAction(key));
    } catch (err) {
      notifyError("Gagal melunasi invoice ekspedisi dengan deposit. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
    return result;
  },
  payEkspedisiInvoices: async (keys, proof) => {
    const previous = get().deliveryKolis;
    const keySet = new Set(keys);
    set({
      deliveryKolis: previous.map((k) =>
        (keySet.has(k.resiGroupId ?? k.id) || (!!k.ekspedisiInvoice?.groupKey && keySet.has(k.ekspedisiInvoice.groupKey))) && k.ekspedisiInvoice && k.ekspedisiInvoice.status === "SUBMITTED"
          ? { ...k, ekspedisiInvoice: { ...k.ekspedisiInvoice, status: "PAID", paidAt: new Date().toISOString(), buktiCount: 1 } }
          : k
      ),
    });
    try {
      unwrapAction(await actions.payEkspedisiInvoicesAction(keys, proof));
    } catch (err) {
      set({ deliveryKolis: previous });
      notifyError("Gagal membayar invoice ekspedisi -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  // TIDAK dibuat optimistic -- item & hpp_per_item hasil "Bongkar" dibangun ULANG di server dari
  // snapshot fresh (qty TIDAK dipercaya dari client sama sekali, lihat receiveWarehouseResiGroupAction),
  // jadi tidak ada cara menebak hasilnya di client sebelum server selesai.
  receiveWarehouseResiGroup: async (resiGroupId, note) => {
    await actions.receiveWarehouseResiGroupAction(resiGroupId, note);
    backgroundRefresh();
  },
  // Good Receive: tidak optimistic (server memvalidasi tanggal dan status bongkar); data diambil ulang sesudahnya supaya GR DC di Tracking Item ikut berubah.
  goodReceiveKolis: async (koliIds, receivedOn, note) => {
    const res = unwrapAction(await actions.goodReceiveKolisAction({ koliIds, receivedOn, note }));
    backgroundRefresh();
    return res;
  },
  undoGoodReceiveKolis: async (koliIds) => {
    const res = unwrapAction(await actions.undoGoodReceiveKolisAction(koliIds));
    backgroundRefresh();
    return res.undone;
  },
  // PERFORMA (revisi 2026-09-06): "semua tombol aksi harus terasa instan, jangan sampai user
  // menunggu beberapa detik baru lihat hasilnya" -- diterapkan ke semua action DI BAWAH INI yang
  // hasil akhirnya bisa dipastikan 100% dari argumen yang dioper (bukan nilai yang baru diketahui
  // SETELAH server selesai memprosesnya, mis. reject otomatis di confirmFgDone). Pola PERSIS sama
  // dengan assignMaterialSupplier/markRollArrived di atas: patch dulu SEBELUM tulisnya selesai,
  // kalau tulisnya gagal di-ROLLBACK + alert. Action yang perhitungan hasilnya baru pasti setelah
  // server selesai (reject, split PO per entitas, dst.) SENGAJA TIDAK diubah -- optimistic di situ
  // berisiko menampilkan angka yang salah/sementara untuk data yang justru paling sensitif.
  markNotificationRead: async (id) => {
    const previous = get().notifications;
    set({ notifications: previous.map((n) => (n.id === id ? { ...n, read: true } : n)) });
    try {
      await actions.markNotificationReadAction(id);
    } catch (err) {
      set({ notifications: previous });
      notifyError("Gagal menandai notifikasi dibaca -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  markAllNotificationsRead: async (ids) => {
    const idSet = new Set(ids);
    const previous = get().notifications;
    set({ notifications: previous.map((n) => (idSet.has(n.id) ? { ...n, read: true } : n)) });
    try {
      await actions.markAllNotificationsReadAction(ids);
    } catch (err) {
      set({ notifications: previous });
      notifyError("Gagal menandai semua notifikasi dibaca -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  dismissNotification: async (id) => {
    const previous = get().notifications;
    set({ notifications: previous.filter((n) => n.id !== id) });
    try {
      await actions.dismissNotificationAction(id);
    } catch (err) {
      set({ notifications: previous });
      notifyError("Gagal menghapus notifikasi -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },

  addHargaMaklonRow: async (data) => {
    await actions.addHargaMaklonRowAction(data);
    backgroundRefresh();
  },
  updateHargaMaklonRow: async (id, patch) => {
    const previous = get().hargaMaklon;
    set({ hargaMaklon: previous.map((r) => (r.id === id ? { ...r, ...patch } : r)) });
    try {
      await actions.updateHargaMaklonRowAction(id, patch);
    } catch (err) {
      set({ hargaMaklon: previous });
      notifyError("Gagal menyimpan harga maklon -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  deleteHargaMaklonRow: async (id) => {
    const previous = get().hargaMaklon;
    set({ hargaMaklon: previous.filter((r) => r.id !== id) });
    try {
      await actions.deleteHargaMaklonRowAction(id);
    } catch (err) {
      set({ hargaMaklon: previous });
      notifyError("Gagal menghapus baris harga maklon -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  replaceHargaMaklon: async (rows) => {
    await actions.replaceHargaMaklonAction(rows);
    backgroundRefresh();
  },
  addHargaKainRow: async (data) => {
    await actions.addHargaKainRowAction(data);
    backgroundRefresh();
  },
  updateHargaKainRow: async (id, patch) => {
    const previous = get().hargaKain;
    set({ hargaKain: previous.map((r) => (r.id === id ? { ...r, ...patch } : r)) });
    try {
      await actions.updateHargaKainRowAction(id, patch);
    } catch (err) {
      set({ hargaKain: previous });
      notifyError("Gagal menyimpan harga kain -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  deleteHargaKainRow: async (id) => {
    const previous = get().hargaKain;
    set({ hargaKain: previous.filter((r) => r.id !== id) });
    try {
      await actions.deleteHargaKainRowAction(id);
    } catch (err) {
      set({ hargaKain: previous });
      notifyError("Gagal menghapus baris harga kain -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  replaceHargaKain: async (rows) => {
    await actions.replaceHargaKainAction(rows);
    backgroundRefresh();
  },
  addHargaRibRow: async (data) => {
    await actions.addHargaRibRowAction(data);
    backgroundRefresh();
  },
  updateHargaRibRow: async (id, patch) => {
    const previous = get().hargaRib;
    set({ hargaRib: previous.map((r) => (r.id === id ? { ...r, ...patch } : r)) });
    try {
      await actions.updateHargaRibRowAction(id, patch);
    } catch (err) {
      set({ hargaRib: previous });
      notifyError("Gagal menyimpan harga RIB -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  deleteHargaRibRow: async (id) => {
    const previous = get().hargaRib;
    set({ hargaRib: previous.filter((r) => r.id !== id) });
    try {
      await actions.deleteHargaRibRowAction(id);
    } catch (err) {
      set({ hargaRib: previous });
      notifyError("Gagal menghapus baris harga RIB -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  addHargaKerahMansetRow: async (data) => {
    await actions.addHargaKerahMansetRowAction(data);
    backgroundRefresh();
  },
  updateHargaKerahMansetRow: async (id, patch) => {
    const previous = get().hargaKerahManset;
    set({ hargaKerahManset: previous.map((r) => (r.id === id ? { ...r, ...patch } : r)) });
    try {
      await actions.updateHargaKerahMansetRowAction(id, patch);
    } catch (err) {
      set({ hargaKerahManset: previous });
      notifyError("Gagal menyimpan harga Kerah/Manset -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  deleteHargaKerahMansetRow: async (id) => {
    const previous = get().hargaKerahManset;
    set({ hargaKerahManset: previous.filter((r) => r.id !== id) });
    try {
      await actions.deleteHargaKerahMansetRowAction(id);
    } catch (err) {
      set({ hargaKerahManset: previous });
      notifyError("Gagal menghapus baris harga Kerah/Manset -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  addHargaFobRow: async (data) => {
    await actions.addHargaFobRowAction(data);
    backgroundRefresh();
  },
  updateHargaFobRow: async (id, patch) => {
    const previous = get().hargaFob;
    set({ hargaFob: previous.map((r) => (r.id === id ? { ...r, ...patch } : r)) });
    try {
      await actions.updateHargaFobRowAction(id, patch);
    } catch (err) {
      set({ hargaFob: previous });
      notifyError("Gagal menyimpan harga FOB -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  deleteHargaFobRow: async (id) => {
    const previous = get().hargaFob;
    set({ hargaFob: previous.filter((r) => r.id !== id) });
    try {
      await actions.deleteHargaFobRowAction(id);
    } catch (err) {
      set({ hargaFob: previous });
      notifyError("Gagal menghapus baris harga FOB -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  addMaterialSupplier: async (nama) => {
    await actions.addMaterialSupplierAction(nama);
    backgroundRefresh();
  },
  deleteMaterialSupplier: async (id) => {
    const previous = get().materialSuppliers;
    set({ materialSuppliers: previous.filter((r) => r.id !== id) });
    try {
      await actions.deleteMaterialSupplierAction(id);
    } catch (err) {
      set({ materialSuppliers: previous });
      notifyError("Gagal menghapus supplier -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  updateVendorProduksiMaster: async (id, patch) => {
    const previous = get().vendorProduksiList;
    set({ vendorProduksiList: previous.map((r) => (r.id === id ? { ...r, ...patch } : r)) });
    try {
      await actions.updateVendorProduksiMasterAction(id, patch);
    } catch (err) {
      set({ vendorProduksiList: previous });
      notifyError("Gagal menyimpan vendor produksi -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  deleteVendorProduksiMaster: async (id) => {
    const previous = get().vendorProduksiList;
    set({ vendorProduksiList: previous.filter((r) => r.id !== id) });
    try {
      await actions.deleteVendorProduksiMasterAction(id);
    } catch (err) {
      set({ vendorProduksiList: previous });
      notifyError("Gagal menghapus vendor produksi -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  addItemSellingPriceRow: async (data) => {
    await actions.addItemSellingPriceRowAction(data);
    backgroundRefresh();
  },
  updateItemSellingPriceRow: async (id, patch) => {
    const previous = get().itemSellingPrices;
    set({ itemSellingPrices: previous.map((r) => (r.id === id ? { ...r, ...patch } : r)) });
    try {
      await actions.updateItemSellingPriceRowAction(id, patch);
    } catch (err) {
      set({ itemSellingPrices: previous });
      notifyError("Gagal menyimpan SKU -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  deleteItemSellingPriceRow: async (id) => {
    const previous = get().itemSellingPrices;
    set({ itemSellingPrices: previous.filter((r) => r.id !== id) });
    try {
      await actions.deleteItemSellingPriceRowAction(id);
    } catch (err) {
      set({ itemSellingPrices: previous });
      notifyError("Gagal menghapus SKU -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  bulkUpsertItemSellingPrices: async (rows) => {
    // Import massal (popup "Import Data", owner 2026-09-24) -- BUKAN optimistic (bisa ribuan baris,
    // hasil pastinya baru jelas setelah server selesai) -- tunggu hasilnya, lalu refresh biasa.
    const summary = unwrapAction(await actions.bulkUpsertItemSellingPricesAction(rows));
    backgroundRefresh();
    return summary;
  },
  addWarnaAlias: async (data) => {
    await actions.addWarnaAliasAction(data);
    backgroundRefresh();
  },
  updateWarnaAlias: async (id, patch) => {
    const previous = get().warnaAliases;
    set({ warnaAliases: previous.map((r) => (r.id === id ? { ...r, ...patch } : r)) });
    try {
      await actions.updateWarnaAliasAction(id, patch);
    } catch (err) {
      set({ warnaAliases: previous });
      notifyError("Gagal menyimpan alias warna -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  deleteWarnaAlias: async (id) => {
    const previous = get().warnaAliases;
    set({ warnaAliases: previous.filter((r) => r.id !== id) });
    try {
      await actions.deleteWarnaAliasAction(id);
    } catch (err) {
      set({ warnaAliases: previous });
      notifyError("Gagal menghapus alias warna -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  bulkUpsertWarnaAliases: async (rows) => {
    const summary = unwrapAction(await actions.bulkUpsertWarnaAliasesAction(rows));
    backgroundRefresh();
    return summary;
  },
  bulkUpsertHargaKain: async (rows) => {
    const summary = unwrapAction(await actions.bulkUpsertHargaKainAction(rows));
    backgroundRefresh();
    return summary;
  },
  addHargaKainPksRow: async (data) => {
    await actions.addHargaKainPksRowAction(data);
    backgroundRefresh();
  },
  updateHargaKainPksRow: async (id, patch) => {
    const previous = get().hargaKainPks;
    set({ hargaKainPks: previous.map((r) => (r.id === id ? { ...r, ...patch } : r)) });
    try {
      await actions.updateHargaKainPksRowAction(id, patch);
    } catch (err) {
      set({ hargaKainPks: previous });
      notifyError("Gagal menyimpan harga kain PKS -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  deleteHargaKainPksRow: async (id) => {
    const previous = get().hargaKainPks;
    set({ hargaKainPks: previous.filter((r) => r.id !== id) });
    try {
      await actions.deleteHargaKainPksRowAction(id);
    } catch (err) {
      set({ hargaKainPks: previous });
      notifyError("Gagal menghapus baris harga kain PKS -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  replaceHargaKainPks: async (rows) => {
    await actions.replaceHargaKainPksAction(rows);
    backgroundRefresh();
  },
  addEntitas: async (nama) => {
    await actions.addEntitasAction(nama);
    backgroundRefresh();
  },
  updateEntitas: async (id, nama) => {
    const previous = get().entitasList;
    set({ entitasList: previous.map((r) => (r.id === id ? { ...r, nama } : r)) });
    try {
      await actions.updateEntitasAction(id, nama);
    } catch (err) {
      set({ entitasList: previous });
      notifyError("Gagal menyimpan nama entitas -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  deleteEntitas: async (id) => {
    const previous = get().entitasList;
    set({ entitasList: previous.filter((r) => r.id !== id) });
    try {
      await actions.deleteEntitasAction(id);
    } catch (err) {
      set({ entitasList: previous });
      notifyError("Gagal menghapus entitas -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  replaceEntitas: async (rows) => {
    await actions.replaceEntitasAction(rows);
    backgroundRefresh();
  },
  addSupplier: async (nama) => {
    await actions.addSupplierAction(nama);
    backgroundRefresh();
  },
  updateSupplier: async (id, nama) => {
    const previous = get().supplierList;
    set({ supplierList: previous.map((r) => (r.id === id ? { ...r, nama } : r)) });
    try {
      await actions.updateSupplierAction(id, nama);
    } catch (err) {
      set({ supplierList: previous });
      notifyError("Gagal menyimpan nama supplier -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  deleteSupplier: async (id) => {
    const previous = get().supplierList;
    set({ supplierList: previous.filter((r) => r.id !== id) });
    try {
      await actions.deleteSupplierAction(id);
    } catch (err) {
      set({ supplierList: previous });
      notifyError("Gagal menghapus supplier -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  replaceSupplier: async (rows) => {
    await actions.replaceSupplierAction(rows);
    backgroundRefresh();
  },
  addEkspedisiRateRow: async (data) => {
    await actions.addEkspedisiRateAction(data);
    backgroundRefresh();
  },
  updateEkspedisiRateRow: async (id, patch) => {
    const previous = get().ekspedisiRates;
    set({ ekspedisiRates: previous.map((r) => (r.id === id ? { ...r, ...patch } : r)) });
    try {
      await actions.updateEkspedisiRateAction(id, patch);
    } catch (err) {
      set({ ekspedisiRates: previous });
      notifyError("Gagal menyimpan tarif ekspedisi -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  deleteEkspedisiRateRow: async (id) => {
    const previous = get().ekspedisiRates;
    set({ ekspedisiRates: previous.filter((r) => r.id !== id) });
    try {
      await actions.deleteEkspedisiRateAction(id);
    } catch (err) {
      set({ ekspedisiRates: previous });
      notifyError("Gagal menghapus baris ekspedisi -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  updateKerahMansetSetting: async (kind, patch) => {
    const previous = get().kerahMansetSettings;
    set({ kerahMansetSettings: previous.map((r) => (r.kind === kind ? { ...r, ...patch } : r)) });
    try {
      await actions.updateKerahMansetSettingAction(kind, patch);
    } catch (err) {
      set({ kerahMansetSettings: previous });
      notifyError("Gagal menyimpan Master Data Kerah/Manset -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },

  setMaterialPoEntity: async (poId, entitas) => {
    const previous = get().materialPOs;
    set({
      materialPOs: previous.map((p) => (p.id === poId ? { ...p, entity: entitas, colorBreakdown: p.colorBreakdown.map((c) => ({ ...c, entitas })) } : p)),
    });
    try {
      await actions.setMaterialPoEntityAction(poId, entitas);
    } catch (err) {
      set({ materialPOs: previous });
      notifyError("Gagal menyimpan entitas -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  setMaterialPoColorEntity: async (poId, warna, lengan, entitas) => {
    const previous = get().materialPOs;
    set({
      materialPOs: previous.map((p) =>
        p.id === poId ? { ...p, colorBreakdown: p.colorBreakdown.map((c) => (c.warna === warna && c.lengan === lengan ? { ...c, entitas } : c)) } : p
      ),
    });
    try {
      await actions.setMaterialPoColorEntityAction(poId, warna, lengan, entitas);
    } catch (err) {
      set({ materialPOs: previous });
      notifyError("Gagal menyimpan entitas warna -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  setMaterialPoFaktur: async (poId, fakturPajak) => {
    const previous = get().materialPOs;
    set({
      materialPOs: previous.map((p) => (p.id === poId ? { ...p, fakturPajak, colorBreakdown: p.colorBreakdown.map((c) => ({ ...c, fakturPajak })) } : p)),
    });
    try {
      await actions.setMaterialPoFakturAction(poId, fakturPajak);
    } catch (err) {
      set({ materialPOs: previous });
      notifyError("Gagal menyimpan pilihan faktur pajak -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  setMaterialPoColorFaktur: async (poId, warna, lengan, fakturPajak) => {
    const previous = get().materialPOs;
    set({
      materialPOs: previous.map((p) =>
        p.id === poId ? { ...p, colorBreakdown: p.colorBreakdown.map((c) => (c.warna === warna && c.lengan === lengan ? { ...c, fakturPajak } : c)) } : p
      ),
    });
    try {
      await actions.setMaterialPoColorFakturAction(poId, warna, lengan, fakturPajak);
    } catch (err) {
      set({ materialPOs: previous });
      notifyError("Gagal menyimpan pilihan faktur pajak warna -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  approveAllMaterialPos: async () => {
    await actions.approveAllMaterialPosAction();
    backgroundRefresh();
  },
  approveVendorMaterialPos: async (mrpId, vendor) => {
    await actions.approveVendorMaterialPosAction(mrpId, vendor);
    backgroundRefresh();
  },
  approveMaterialPos: async (mrpId, poIds) => {
    await actions.approveMaterialPosByIdsAction(mrpId, poIds);
    backgroundRefresh();
  },
  closePoWithReason: async (poId, reason, warna, lengan, closeQty) => {
    try {
      unwrapAction(await actions.closePoWithReasonAction(poId, reason, warna, lengan, closeQty));
    } catch (err) {
      notifyError("Gagal menutup PO. " + (err instanceof Error ? err.message : String(err)));
    }
    backgroundRefresh();
  },
  syncClosureAduan: async (apply, closureIds) => {
    let report: string[];
    try {
      report = unwrapAction(await actions.syncClosureAduanAction(apply, closureIds));
    } catch (err) {
      notifyError("Gagal menyesuaikan rasio. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    if (apply) await get().refresh({ full: true });
    return report;
  },
  reassignMaterialToSupplier: async (poId, warna, lengan, moveQty, newSupplier, reason) => {
    try {
      unwrapAction(await actions.reassignMaterialToSupplierAction(poId, warna, lengan, moveQty, newSupplier, reason));
    } catch (err) {
      notifyError("Gagal mengalihkan supplier. " + (err instanceof Error ? err.message : String(err)));
    }
    backgroundRefresh();
  },
  setRollSafety: async (items, mode, opts) => {
    let message: string;
    try {
      message = unwrapAction(await actions.setRollSafetyAction(items, mode, opts));
    } catch (err) {
      notifyError("Gagal mengatur safety material. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    await get().refresh({ full: true });
    return message;
  },
  reopenMaterialPoClosure: async (closureId) => {
    let result: { pcsRestored: number };
    try {
      result = unwrapAction(await actions.reopenMaterialPoClosureAction(closureId));
    } catch (err) {
      notifyError("Gagal membatalkan penutupan PO. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
    return result;
  },
  transferMaterial: async (items, toVendor, deliveryDate) => {
    await actions.transferMaterialAction(items, toVendor, deliveryDate);
    backgroundRefresh();
  },
  withdrawVendorProduction: async (mrpId, fromVendor, toVendor) => {
    await actions.withdrawVendorProductionAction(mrpId, fromVendor, toVendor);
    backgroundRefresh();
  },
  startProductionColors: async (poId, colors) => {
    const previous = get().maklonPOs;
    set({
      maklonPOs: previous.map((p) => {
        if (p.id !== poId) return p;
        const waiting = p.status === "FULL_WAITING_MATERIAL" || p.status === "PARTIAL_WAITING_MATERIAL";
        if (colors === "ALL") return { ...p, status: waiting ? "PRODUCTION" : p.status, startedColors: undefined };
        if (!waiting && !p.startedColors) return p;
        const keys = colors.map((c) => c.warna + "|" + c.lengan);
        return { ...p, status: "PRODUCTION", startedColors: Array.from(new Set([...(waiting ? [] : (p.startedColors ?? [])), ...keys])) };
      }),
    });
    try {
      unwrapAction(await actions.startProductionColorsAction(poId, colors));
    } catch (err) {
      set({ maklonPOs: previous });
      notifyError("Gagal memulai produksi -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  advanceMaklonProduction: async (id) => {
    const previous = get().maklonPOs;
    set({
      maklonPOs: previous.map((p) => {
        if (p.id !== id) return p;
        if (p.status === "FULL_WAITING_MATERIAL" || p.status === "PARTIAL_WAITING_MATERIAL") return { ...p, status: "PRODUCTION" };
        if (p.status === "PRODUCTION") return { ...p, status: "DELIVERY" };
        return p;
      }),
    });
    try {
      await actions.advanceMaklonProductionAction(id);
    } catch (err) {
      set({ maklonPOs: previous });
      notifyError("Gagal memajukan status PO Produksi -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  submitMaklonInvoice: async () => {}, // sudah no-op sejak sebelum migrasi (jalur ditutup, lihat lib/mrp/actions.ts)
  submitFobMaklonInvoice: async (maklonPoId, note) => {
    await actions.submitFobMaklonInvoiceAction(maklonPoId, note);
    backgroundRefresh();
  },
  approveMaklonInvoice: async (invoiceId) => {
    const previous = get().maklonInvoices;
    set({ maklonInvoices: previous.map((i) => (i.id === invoiceId ? { ...i, status: "APPROVED", approvedAt: localDateString(new Date()) } : i)) });
    try {
      await actions.approveMaklonInvoiceAction(invoiceId);
    } catch (err) {
      set({ maklonInvoices: previous });
      notifyError("Gagal menyetujui invoice maklon -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  payMaklonInvoice: async (invoiceId) => {
    const previousInvoices = get().maklonInvoices;
    const previousPOs = get().maklonPOs;
    const target = previousInvoices.find((i) => i.id === invoiceId);
    set({
      maklonInvoices: previousInvoices.map((i) => (i.id === invoiceId ? { ...i, status: "PAID", paidAt: localDateString(new Date()) } : i)),
      maklonPOs: target ? previousPOs.map((p) => (p.id === target.maklonPoId ? { ...p, status: "FULLY_PAID" } : p)) : previousPOs,
    });
    try {
      await actions.payMaklonInvoiceAction(invoiceId);
    } catch (err) {
      set({ maklonInvoices: previousInvoices, maklonPOs: previousPOs });
      notifyError("Gagal membayar invoice maklon -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  receiveRawMaterialAddBuy: async (invoiceId, addBuyId) => {
    const previous = get().invoices;
    const receivedAt = localDateString(new Date());
    set({
      invoices: previous.map((i) =>
        i.id === invoiceId
          ? {
              ...i,
              addBuyReceipts: { ...i.addBuyReceipts, [addBuyId]: { receivedAt } },
              status: i.status === "DELIVERY" ? "RECEIVING" : i.status,
              receivedAt: i.receivedAt ?? receivedAt,
            }
          : i
      ),
    });
    try {
      await actions.receiveRawMaterialAddBuyAction(invoiceId, addBuyId);
    } catch (err) {
      set({ invoices: previous });
      notifyError("Gagal menandai add buy diterima -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  updateBatchToCutting: async (batchId, cuttingAt, sizeQty) => {
    const result = await actions.updateBatchToCuttingAction(batchId, cuttingAt, sizeQty);
    // Optimistic PATCH lokal -- baris roll ini di tabel Cutting berubah jadi "sudah cutting"
    // SEKETIKA (tidak nunggu backgroundRefresh snapshot penuh), langsung dari hasil tulis di
    // atas. Kasus nyata yang diminta: 10 roll di-"Update ke Cutting" satu-satu, tiap klik harus
    // kerasa instan, bukan nunggu ~1 detik+ snapshot ulang cuma buat lihat 1 baris berubah.
    set({
      productionBatches: get().productionBatches.map((b) => (b.id === batchId ? { ...b, cuttingAt: result.cuttingAt, sizeQty: result.sizeQty ?? b.sizeQty } : b)),
    });
    backgroundRefresh();
  },
  // Fix flicker & loading blocking tombol "Simpan" (modal Hasil Cutting, N roll sekaligus) --
  // saveGroup DULU loop `await updateBatchToCutting` satu-satu (N round-trip berurutan, N
  // backgroundRefresh terpisah); snapshot READ dari iterasi awal bisa datang BELAKANGAN &
  // menimpa (overwrite penuh) patch optimistic dari iterasi-iterasi berikutnya yang sudah
  // selesai duluan -- itu penyebab baris roll yang "sudah diklik" sempat balik jadi "belum".
  // Fix-nya: 1 round-trip untuk SEMUA batchIds sekaligus (updateBatchesToCuttingAction), patch
  // optimistic PENUH SEBELUM await (pola sama seperti markRollArrived di atas), 1 kali
  // backgroundRefresh() di akhir saja (bukan N kali).
  updateBatchesToCutting: async (batchIds, cuttingAt, sizeQtyByBatchId, sizeShiftsByBatchId = {}, expectedByBatchId, extrasByBatchId = {}) => {
    const idSet = new Set(batchIds);
    const previous = get().productionBatches;
    set({
      productionBatches: previous.map((b) => (idSet.has(b.id) ? { ...b, cuttingAt, sizeQty: sizeQtyByBatchId[b.id] ?? b.sizeQty, sizeShifts: (sizeShiftsByBatchId[b.id] ?? []).length > 0 ? sizeShiftsByBatchId[b.id] : undefined, extraResults: (extrasByBatchId[b.id] ?? []).length > 0 ? extrasByBatchId[b.id] : undefined } : b)),
    });
    try {
      unwrapAction(await actions.updateBatchesToCuttingAction(batchIds, cuttingAt, sizeQtyByBatchId, sizeShiftsByBatchId, expectedByBatchId, extrasByBatchId));
    } catch (err) {
      set({ productionBatches: previous });
      notifyError("Gagal menyimpan hasil cutting -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      // Fix (review 2026-09-14): dulu TIDAK ada backgroundRefresh() di jalur gagal ini -- kalau
      // updateBatchesToCuttingAction sempat menulis SEBAGIAN di server (mis. UPDATE cutting_at
      // untuk seluruh grup sudah commit, tapi recomputeAutoRejectForGroup di akhir yang gagal
      // throw), revert `set({ productionBatches: previous })` di atas malah membuat UI client
      // "nyangkut" salah (tampil belum-cutting) padahal server-nya sudah berubah -- tanpa refresh,
      // itu baru kebetulan ke-sync lagi kalau ada aksi LAIN yang memicu backgroundRefresh. Sekarang
      // dipanggil eksplisit di sini juga supaya client selalu balik konsisten dengan DB, apa pun
      // hasil aslinya di server (bukan cuma percaya revert optimistic lokal).
      backgroundRefresh();
      throw err;
    }
    backgroundRefresh();
  },
  saveBatchExtraFg: async (batchId, entries) => {
    const previous = get().productionBatches;
    set({
      productionBatches: previous.map((b) =>
        b.id === batchId
          ? { ...b, extraResults: (b.extraResults ?? []).map((x) => entries.find((e) => e.lengan === x.lengan && e.usia === x.usia && e.size === x.size) ? { ...x, fgQty: entries.find((e) => e.lengan === x.lengan && e.usia === x.usia && e.size === x.size)!.fgQty } : x) }
          : b
      ),
    });
    try {
      unwrapAction(await actions.saveBatchExtraFgAction(batchId, entries));
    } catch (err) {
      set({ productionBatches: previous });
      notifyError("Gagal menyimpan Finish Good hasil tambahan -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      backgroundRefresh();
      throw err;
    }
    backgroundRefresh();
  },
  decideCuttingApproval: async (batchIds, decision, note) => {
    try {
      unwrapAction(await actions.decideCuttingApprovalAction(batchIds, decision, note));
    } catch (err) {
      backgroundRefresh(); // keputusan mungkin sudah diambil orang lain -- tampilkan keadaan terbaru
      throw err;
    }
    backgroundRefresh();
  },
  // Item 14 (feedback batch 2026-09-10): edit resting_at untuk semua batch 1 sesi resting
  // sekaligus (mereka selalu berbagi 1 resting_at yang sama, lihat restingSessionGroups).
  updateBatchRestingAt: async (batchIds, restingAt) => {
    const idSet = new Set(batchIds);
    const previous = get().productionBatches;
    set({ productionBatches: previous.map((b) => (idSet.has(b.id) ? { ...b, restingAt } : b)) });
    try {
      await actions.updateBatchRestingAtAction(batchIds, restingAt);
    } catch (err) {
      set({ productionBatches: previous });
      throw err;
    }
    backgroundRefresh();
  },
  resolveProductionYield: async (batchId, note) => {
    const previous = get().productionYieldResolutions;
    set({ productionYieldResolutions: { ...previous, [batchId]: { note, resolvedAt: localDateString(new Date()) } } });
    try {
      await actions.resolveProductionYieldAction(batchId, note);
    } catch (err) {
      set({ productionYieldResolutions: previous });
      notifyError("Gagal menandai alert yield -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  unresolveProductionYield: async (batchId) => {
    const previous = get().productionYieldResolutions;
    const next = { ...previous };
    delete next[batchId];
    set({ productionYieldResolutions: next });
    try {
      await actions.unresolveProductionYieldAction(batchId);
    } catch (err) {
      set({ productionYieldResolutions: previous });
      notifyError("Gagal membuka lagi alert yield -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  reworkRejectSize: async (input) => {
    unwrapAction(await actions.reworkRejectSizeAction(input));
    backgroundRefresh();
  },
  // Guard "sudah delivered_at -> no-op" di updateDeliveryKoliAction ditiru di sini juga (mirip
  // markKoliDelivered) supaya tidak optimistically menampilkan perubahan yang sebenarnya ditolak
  // server tanpa error.
  // Hapus koli belum dikirim: optimistic (koli langsung hilang, qty-nya langsung tersedia lagi karena sisa dihitung dari isi koli),
  // dikembalikan kalau server menolak (pesan ditampilkan lewat notifyError, lalu dilempar ulang).
  deleteDeliveryKoli: async (koliId) => {
    const previous = get().deliveryKolis;
    set({ deliveryKolis: previous.filter((k) => !(k.id === koliId && !k.deliveredAt)) });
    try {
      unwrapAction(await actions.deleteDeliveryKoliAction(koliId));
    } catch (err) {
      set({ deliveryKolis: previous });
      notifyError("Gagal menghapus koli -- dikembalikan seperti semula. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  updateDeliveryKoli: async (koliId, patch) => {
    const previous = get().deliveryKolis;
    set({
      deliveryKolis: previous.map((k) => (k.id === koliId && !k.deliveredAt ? { ...k, ekspedisi: patch.ekspedisi, noKoli: patch.noKoli, items: patch.items } : k)),
    });
    try {
      unwrapAction(await actions.updateDeliveryKoliAction(koliId, patch));
    } catch (err) {
      set({ deliveryKolis: previous });
      notifyError("Gagal menyimpan koli -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  setVendorInvoiceDueDate: async (invoiceId, dueDate, mrpId) => {
    const previous = get().vendorInvoices;
    set({
      vendorInvoices: previous.map((i) => {
        if (i.id !== invoiceId) return i;
        return mrpId && isSplitInvoice(i) ? { ...i, mrpPayments: patchMrpPayments(i, [mrpId], { dueDate }) } : { ...i, dueDate };
      }),
    });
    try {
      await actions.setVendorInvoiceDueDateAction(invoiceId, dueDate, mrpId);
    } catch (err) {
      set({ vendorInvoices: previous });
      notifyError("Gagal menyimpan jatuh tempo -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  setVendorInvoiceOngkir: async (invoiceId, ongkirTotal) => {
    const previous = get().vendorInvoices;
    const clamped = Math.max(0, ongkirTotal);
    set({ vendorInvoices: previous.map((i) => (i.id === invoiceId ? { ...i, ongkirTotal: clamped } : i)) });
    try {
      await actions.setVendorInvoiceOngkirAction(invoiceId, ongkirTotal);
    } catch (err) {
      set({ vendorInvoices: previous });
      notifyError("Gagal menyimpan ongkir -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  // TIDAK dibuat optimistic -- confirmFgDoneAction menghitung reject OTOMATIS (selisih hasil
  // cutting vs FG, baru pasti setelah server selesai) & menutup sisa roll terbuka grup ini
  // (autoCloseOpenBatchesForGroup) -- angka yang ditampilkan sebelum server selesai berisiko salah
  // untuk data paling sensitif (reject/HPP). Tombolnya TETAP menunjukkan status berjalan ("Menyimpan…")
  // di komponennya (production-result-panel.tsx/production-final-tab.tsx) -- keputusan disengaja.
  confirmFgDone: async (groupKey, mrpId, vendorProduksi, warna, lengan) => {
    unwrapAction(await actions.confirmFgDoneAction(groupKey, mrpId, vendorProduksi, warna, lengan));
    backgroundRefresh();
  },
  // Optimistic PATCH -- kebalikan confirmFgDone, tapi di sini cuma perlu MENGOSONGKAN
  // fgConfirmedAt (tidak ada angka baru yang dihitung), jadi aman ditebak di client. Guard server
  // (done_at TAHAP 2 sudah terisi / rework-waste sudah tercatat) tetap ditegakkan di
  // undoFgConfirmAction -- kalau ditolak, rollback + alert seperti biasa.
  undoFgConfirm: async (groupKey, vendorProduksi) => {
    const previous = get().productionGroupMeta;
    set({ productionGroupMeta: previous.map((m) => (m.groupKey === groupKey && m.vendorProduksi === vendorProduksi ? { ...m, fgConfirmedAt: undefined } : m)) });
    try {
      unwrapAction(await actions.undoFgConfirmAction(groupKey));
    } catch (err) {
      set({ productionGroupMeta: previous });
      notifyError("Gagal membuka kunci Finish Good -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  // Optimistic PATCH -- TAHAP 2 cuma mengunci (`done_at`), TIDAK menghitung apa pun lagi (reject
  // sudah selesai di TAHAP 1/confirmFgDone) -- lihat komentar markProductionGroupDoneAction.
  // Guard server (fg_confirmed_at TAHAP 1 harus sudah terisi) sudah pasti terpenuhi begitu tombol
  // ini kelihatan di UI (isFgConfirmed), tapi tetap ditegakkan ulang di server sebagai jaring aman.
  markProductionGroupDone: async (groupKey, mrpId, vendorProduksi, warna, lengan) => {
    const previous = get().productionGroupMeta;
    const doneAt = localDateString(new Date());
    const exists = previous.some((m) => m.groupKey === groupKey && m.vendorProduksi === vendorProduksi);
    set({
      productionGroupMeta: exists
        ? previous.map((m) => (m.groupKey === groupKey && m.vendorProduksi === vendorProduksi ? { ...m, doneAt } : m))
        : [...previous, { groupKey, mrpId, vendorProduksi, warna, lengan, doneAt }],
    });
    try {
      await actions.markProductionGroupDoneAction(groupKey, mrpId, vendorProduksi, warna, lengan);
    } catch (err) {
      set({ productionGroupMeta: previous });
      notifyError("Gagal mengunci Selesai Produksi -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  autoFinalizeProductionGroup: async (groupKey, mrpId, vendorProduksi, warna, lengan) => {
    unwrapAction(await actions.autoFinalizeProductionGroupAction(groupKey, mrpId, vendorProduksi, warna, lengan));
    backgroundRefresh();
  },
  undoProductionGroupDone: async (groupKey, vendorProduksi) => {
    const previous = get().productionGroupMeta;
    set({ productionGroupMeta: previous.map((m) => (m.groupKey === groupKey && m.vendorProduksi === vendorProduksi ? { ...m, doneAt: undefined } : m)) });
    try {
      await actions.undoProductionGroupDoneAction(groupKey);
    } catch (err) {
      set({ productionGroupMeta: previous });
      notifyError("Gagal membuka kunci -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  // closeProductionPo TIDAK dibuat optimistic -- server-nya menghitung reject otomatis untuk
  // grup yang belum fg_confirmed DAN mengunci banyak grup warna/lengan sekaligus (lihat
  // closeProductionPoAction), bukan sekadar 1 field deterministik dari argumen.
  closeProductionPo: async (maklonPoId, reason) => {
    await actions.closeProductionPoAction(maklonPoId, reason);
    backgroundRefresh();
  },
  reopenProductionPo: async (maklonPoId) => {
    const previous = get().maklonPOs;
    set({ maklonPOs: previous.map((p) => (p.id === maklonPoId ? { ...p, closedAt: undefined, closeReason: undefined } : p)) });
    try {
      await actions.reopenProductionPoAction(maklonPoId);
    } catch (err) {
      set({ maklonPOs: previous });
      notifyError("Gagal membuka kembali PO -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  setGroupRejectRemark: async (groupKey, vendorProduksi, remark) => {
    const text = remark.trim();
    const previous = get().productionGroupMeta;
    set({ productionGroupMeta: previous.map((m) => (m.groupKey === groupKey && m.vendorProduksi === vendorProduksi ? { ...m, remarkSisaReject: text || undefined } : m)) });
    try {
      await actions.setGroupRejectRemarkAction(groupKey, text);
    } catch (err) {
      set({ productionGroupMeta: previous });
      throw err;
    }
    backgroundRefresh();
  },
  setGroupRejectSplit: async (groupKey, vendorProduksi, rejectMaterial, rejectProses) => {
    const previous = get().productionGroupMeta;
    set({ productionGroupMeta: previous.map((m) => (m.groupKey === groupKey && m.vendorProduksi === vendorProduksi ? { ...m, rejectMaterialQty: rejectMaterial, rejectProsesQty: rejectProses } : m)) });
    try {
      unwrapAction(await actions.setGroupRejectSplitAction(groupKey, rejectMaterial, rejectProses));
    } catch (err) {
      set({ productionGroupMeta: previous });
      throw err;
    }
    backgroundRefresh();
  },
  setRejectRemark: async (poId, remark) => {
    const previous = get().rejectRemarks;
    set({ rejectRemarks: { ...previous, [poId]: remark } });
    try {
      await actions.setRejectRemarkAction(poId, remark);
    } catch (err) {
      set({ rejectRemarks: previous });
      notifyError("Gagal menyimpan catatan -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  resolveMaterialClaim: async (key, note) => {
    const previous = get().materialClaimResolutions;
    set({ materialClaimResolutions: { ...previous, [key]: { note, resolvedAt: localDateString(new Date()) } } });
    try {
      await actions.resolveMaterialClaimAction(key, note);
    } catch (err) {
      set({ materialClaimResolutions: previous });
      notifyError("Gagal menandai klaim selesai -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  unresolveMaterialClaim: async (key) => {
    const previous = get().materialClaimResolutions;
    const next = { ...previous };
    delete next[key];
    set({ materialClaimResolutions: next });
    try {
      await actions.unresolveMaterialClaimAction(key);
    } catch (err) {
      set({ materialClaimResolutions: previous });
      notifyError("Gagal membuka lagi klaim -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  requestMaterialClaimRetur: async (key, note) => {
    const previous = get().materialClaimReturRequests;
    set({ materialClaimReturRequests: { ...previous, [key]: { note, requestedAt: localDateString(new Date()) } } });
    try {
      await actions.requestMaterialClaimReturAction(key, note);
    } catch (err) {
      set({ materialClaimReturRequests: previous });
      notifyError("Gagal meminta retur -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  // Batalkan mereset SELURUH progres klaim (retur diminta -> dikirim -> diterima, DAN sejak flow
  // bertahap 2026-09-11 juga diterima Procurement -> PV pengganti dibuat) -- lihat komentar sama
  // di cancelMaterialClaimReturRequestAction -- jadi optimistic-nya juga harus menghapus key ini
  // dari KELIMA record sekaligus, bukan cuma materialClaimReturRequests.
  cancelMaterialClaimReturRequest: async (key) => {
    const previousRequests = get().materialClaimReturRequests;
    const previousDeliveries = get().materialClaimReturDeliveries;
    const previousReceipts = get().materialClaimReturReceipts;
    const previousAcceptances = get().materialClaimAcceptances;
    const previousReplacements = get().materialClaimReplacements;
    // A9: kalau klaim ini sudah punya PV pengganti, ingatkan Finance/Procurement bahwa invoice-nya
    // TETAP ADA (tidak ikut dihapus) & harus diurus manual -- server juga tidak menyentuh invoice
    // maupun vendor_deposits sama sekali, cuma me-null-kan progres di sisi klaim.
    const existingReplacement = previousReplacements[key];
    if (existingReplacement && !window.confirm(`Klaim ini sudah punya PV pengganti (${existingReplacement.invoiceId}). Membatalkan klaim TIDAK menghapus PV pengganti tersebut maupun saldo deposit yang sudah tercatat -- keduanya tetap ada & harus diurus manual. Lanjutkan membatalkan?`)) {
      return;
    }
    const nextRequests = { ...previousRequests };
    delete nextRequests[key];
    const nextDeliveries = { ...previousDeliveries };
    delete nextDeliveries[key];
    const nextReceipts = { ...previousReceipts };
    delete nextReceipts[key];
    const nextAcceptances = { ...previousAcceptances };
    delete nextAcceptances[key];
    const nextReplacements = { ...previousReplacements };
    delete nextReplacements[key];
    set({
      materialClaimReturRequests: nextRequests,
      materialClaimReturDeliveries: nextDeliveries,
      materialClaimReturReceipts: nextReceipts,
      materialClaimAcceptances: nextAcceptances,
      materialClaimReplacements: nextReplacements,
    });
    try {
      await actions.cancelMaterialClaimReturRequestAction(key);
    } catch (err) {
      set({
        materialClaimReturRequests: previousRequests,
        materialClaimReturDeliveries: previousDeliveries,
        materialClaimReturReceipts: previousReceipts,
        materialClaimAcceptances: previousAcceptances,
        materialClaimReplacements: previousReplacements,
      });
      notifyError("Gagal membatalkan klaim -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  // Step 1 flow bertahap (2026-09-11) -- pola optimistic sama persis requestMaterialClaimRetur.
  acceptMaterialClaim: async (key) => {
    const previous = get().materialClaimAcceptances;
    set({ materialClaimAcceptances: { ...previous, [key]: { acceptedAt: localDateString(new Date()) } } });
    try {
      await actions.acceptMaterialClaimAction(key);
    } catch (err) {
      set({ materialClaimAcceptances: previous });
      notifyError("Gagal menandai klaim diterima -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  // Step 3 flow bertahap (2026-09-11) -- TIDAK optimistic (server memutuskan boleh/tidaknya
  // berdasarkan status invoice PV pengganti saat ini -- INVOICED ditolak, lihat
  // markClaimReplacementShippedAction), pola sama seperti createClaimReplacementInvoice di bawah.
  markClaimReplacementShipped: async (key) => {
    try {
      await actions.markClaimReplacementShippedAction(key);
    } catch (err) {
      notifyError("Gagal menandai PV pengganti terkirim -- " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  markMaterialClaimReturDelivered: async (key, note) => {
    const previous = get().materialClaimReturDeliveries;
    set({ materialClaimReturDeliveries: { ...previous, [key]: { note: note ?? "", deliveredAt: localDateString(new Date()) } } });
    try {
      await actions.markMaterialClaimReturDeliveredAction(key, note);
    } catch (err) {
      set({ materialClaimReturDeliveries: previous });
      notifyError("Gagal menandai retur terkirim -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  confirmMaterialClaimReturReceived: async (key) => {
    const previous = get().materialClaimReturReceipts;
    set({ materialClaimReturReceipts: { ...previous, [key]: { receivedAt: localDateString(new Date()) } } });
    try {
      await actions.confirmMaterialClaimReturReceivedAction(key);
    } catch (err) {
      set({ materialClaimReturReceipts: previous });
      notifyError("Gagal menandai retur diterima -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  // Revisi 2026-09-06: TIDAK optimistic -- action ini membuat record baru (id invoice pengganti
  // digenerate server, nilai kredit dihitung dari rate invoice ASLI yang cuma diketahui server)
  // yang tidak punya representasi 1-baris sederhana untuk di-patch di client sebelum server
  // selesai, beda dari action klaim lain di atas (yang cuma menimpa 1 key di record status). Klik
  // ini juga jarang & disengaja (submit modal, bukan klik berulang di sebuah list), jadi menunggu
  // 1 round-trip di sini bukan trade-off yang terasa.
  createClaimReplacementInvoice: async (key, rateBaru, beratBaruKg, buktiInvoiceDataUrl, buktiInvoiceFileName) => {
    const newInvoiceId = await actions.createClaimReplacementInvoiceAction(key, rateBaru, beratBaruKg, buktiInvoiceDataUrl, buktiInvoiceFileName);
    // Baris klaim ini sekarang PV_DIBUAT (bukan lagi SELESAI, lihat A7) -- id invoice baru cuma
    // diketahui SETELAH server selesai (digenerate server), jadi update dict-nya di sini (segera
    // setelah await sukses, sebelum menunggu roundtrip backgroundRefresh) supaya UI langsung
    // pindah stage tanpa jeda terlihat.
    const previous = get().materialClaimReplacements;
    set({ materialClaimReplacements: { ...previous, [key]: { invoiceId: newInvoiceId, at: localDateString(new Date()) } } });
    backgroundRefresh();
    return newInvoiceId;
  },
  // Pola SAMA seperti createClaimReplacementInvoice di atas (tidak optimistic, tunggu 1
  // round-trip server dulu karena id invoice pengganti digenerate server) -- cuma di sini SEMUA
  // key dalam bundle di-set sekaligus ke invoice pengganti gabungan yang SAMA.
  createClaimReplacementInvoiceBundle: async (keys, ratesByWarnaLengan, beratByKey, buktiInvoiceDataUrl, buktiInvoiceFileName) => {
    const newInvoiceId = await actions.createClaimReplacementInvoiceBundleAction(keys, ratesByWarnaLengan, beratByKey, buktiInvoiceDataUrl, buktiInvoiceFileName);
    const previous = get().materialClaimReplacements;
    const patch: typeof previous = {};
    const at = localDateString(new Date());
    for (const key of keys) patch[key] = { invoiceId: newInvoiceId, at };
    set({ materialClaimReplacements: { ...previous, ...patch } });
    backgroundRefresh();
    return newInvoiceId;
  },
  applyVendorDeposit: async (supplier, amount, invoiceIds, note) => {
    await actions.applyVendorDepositAction(supplier, amount, invoiceIds, note);
    backgroundRefresh();
  },
  deleteVendorDepositEntry: async (id) => {
    const previous = get().vendorDeposits;
    set({ vendorDeposits: previous.filter((e) => e.id !== id) });
    try {
      await actions.deleteVendorDepositEntryAction(id);
    } catch (err) {
      set({ vendorDeposits: previous });
      notifyError("Gagal menghapus baris saldo deposit -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  deleteMaterialClaimHistory: async (id) => {
    const previous = get().materialClaimHistory;
    set({ materialClaimHistory: previous.filter((h) => h.id !== id) });
    try {
      await actions.deleteMaterialClaimHistoryAction(id);
    } catch (err) {
      set({ materialClaimHistory: previous });
      notifyError("Gagal menghapus baris arsip klaim -- perubahan dibatalkan. " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
    backgroundRefresh();
  },
  resetMrp: async (mrpId: string) => {
    await actions.resetMrpAction(mrpId);
    backgroundRefresh();
  },
  // Toleransi selisih berat (Master Data SCM). Tidak optimistic: angka ini menentukan klaim di banyak tempat,
  // jadi baru dipasang setelah server mengonfirmasi tersimpan (alasan gagal dilempar ke pemanggil).
  updateWeightTolerancePct: async (pct: number) => {
    const res = unwrapAction(await actions.setWeightTolerancePctAction(pct));
    setWeightTolerancePct(res.pct);
    set({ weightTolerancePct: res.pct });
    backgroundRefresh();
  },
  });
});
