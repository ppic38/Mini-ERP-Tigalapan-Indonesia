export type NavItem = { label: string; href?: string; badge?: number };

export type RoleKey = "ppic" | "procurement" | "finance" | "scm" | "gm" | "produksi" | "sysadmin" | "warehouse" | "vendorMaklon" | "vendorSupplier" | "admin";

export type RoleNav = {
  role: string;
  entity: string;
  items: NavItem[];
};

export const NAV: Record<RoleKey, RoleNav> = {
  ppic: {
    role: "PPIC",
    entity: "Tigalapan Indonesia",
    items: [
      { label: "Dashboard", href: "/dashboard/ppic" },
      { label: "MRP", href: "/mrp/ppic" },
      { label: "Raw Material", href: "/mrp/ppic/raw-material" },
      { label: "Tracking Item", href: "/mrp/ppic/item-tracking" },
      { label: "Master Data", href: "/mrp/ppic/master-data" },
    ],
  },
  procurement: {
    role: "Procurement",
    entity: "Tigalapan Indonesia",
    items: [
      { label: "Dashboard", href: "/dashboard/procurement" },
      // Revisi 2026-09-28: "Approval PO" (Level 2) tidak lagi menu terpisah -- sekarang tab
      // "Approval PO Saya" di dalam halaman "Purchase Order" (lihat app/procurement/po-approval/page.tsx).
      { label: "Purchase Order", href: "/procurement/po-approval" },
      { label: "Paying Voucher (Invoice)", href: "/raw-material" },
      { label: "Material Tracking", href: "/procurement/material-tracking" },
      { label: "Klaim Material", href: "/procurement/material-claims" },
      { label: "Raw Material", href: "/procurement/raw-material" },
      { label: "Material per Warna", href: "/procurement/material-per-warna" },
      { label: "Master Data", href: "/procurement/master-data" },
    ],
  },
  finance: {
    role: "Finance",
    entity: "Tigalapan Indonesia",
    items: [
      { label: "Dashboard", href: "/dashboard/finance" },
      { label: "PO Approval", href: "/finance/po-approval" },
      { label: "Payment", href: "/finance/payment" },
      // Revisi 2026-09-06: saldo deposit vendor (dari klaim yang diselesaikan lewat "retur +
      // pesan ulang", lihat material-claims/page.tsx) -- halaman transparansi read-only, dipakai
      // manual dari Payment tapi juga perlu terlihat sendiri (saldo bisa nyangkut tanpa transaksi
      // baru hari itu).
      { label: "Saldo Deposit Vendor", href: "/finance/vendor-deposit" },
      // Item revisi 2026-09-06: disembunyikan dari nav atas permintaan owner ("mungkin comment
      // saja biar tidak tampil, saya siapa tau perlu nanti") -- SENGAJA cuma dikomentari, BUKAN
      // dihapus. Halaman /finance/ledger sendiri TIDAK disentuh (masih ada, tetap bisa diakses
      // langsung lewat URL kalau memang dibutuhkan) -- panggil lagi kalau mau dimunculkan ulang.
      // { label: "Ledger", href: "/finance/ledger" },
      { label: "Posisi Stok", href: "/finance/posisi-stok" },
      { label: "Laporan HPP", href: "/finance/laporan-hpp" },
      { label: "Master Data", href: "/finance/master-data" },
    ],
  },
  scm: {
    role: "SCM",
    entity: "Tigalapan Indonesia",
    items: [
      { label: "Dashboard", href: "/scm/dashboard" },
      { label: "Approval MRP", href: "/scm/approval-mrp" },
      { label: "Approval PO", href: "/scm/approval-po" },
      { label: "Monitoring", href: "/scm/monitoring" },
      { label: "Tracking Item", href: "/scm/item-tracking" },
      // Owner 2026-11-16: menu SCM hanya approval dan monitoring progress. Dua menu ini disembunyikan (halaman tetap ada lewat URL;
      // Material per Warna juga di Procurement, Laporan HPP juga di Finance).
      // { label: "Material per Warna", href: "/scm/material-per-warna" },
      // { label: "Laporan HPP", href: "/scm/laporan-hpp" },
      // Revisi 2026-09-30 (owner): Master Data SCM -- saat ini toleransi selisih berat (berlaku semua vendor produksi).
      { label: "Master Data", href: "/scm/master-data" },
    ],
  },
  sysadmin: {
    role: "Sysadmin",
    entity: "Tigalapan Indonesia",
    items: [
      { label: "Akun & Password", href: "/sysadmin/accounts" },
      // Revisi 2026-09-30 (owner: menu "Batalkan PO" & "Kembalikan Data" dihapus dari sidebar
      // "karena itu dilakukan langsung di modul level bawah"): koreksi PO/invoice/roll sekarang tombol
      // Sysadmin di halaman modulnya masing-masing (components/sysadmin/). Halaman lamanya
      // (/sysadmin/po, /sysadmin/invoice-status) masih ada & bisa dibuka lewat URL, hanya tidak
      // dipasang di menu.
      // Panduan Vendor (owner 2026-10-22): kelola video/gambar/tautan tutorial yang tampil di halaman Panduan portal Vendor.
      { label: "Panduan Vendor", href: "/sysadmin/panduan" },
      // Kirim ke WOS (owner 2026-11-05): pantau antrean pengiriman resi ke WOS, kirim ulang resi lama, coba lagi yang gagal.
      // Menu dihapus 2026-12-09 (owner); halaman /sysadmin/wos dan integrasinya tidak diubah (masih bisa dibuka lewat URL).
      // { label: "Kirim ke WOS", href: "/sysadmin/wos" },
      { label: "Log Audit", href: "/sysadmin/audit-log" },
    ],
  },
  gm: {
    role: "General Manager",
    entity: "Tigalapan Indonesia",
    items: [
      { label: "Dashboard", href: "/gm/dashboard" },
      { label: "Approval PO", href: "/gm/approval-po" },
    ],
  },
  produksi: {
    role: "Produksi",
    entity: "Tigalapan Indonesia",
    items: [
      // Owner 2026-11-17: panel dashboard operasional yang sama dengan modul lain.
      { label: "Dashboard", href: "/produksi/dashboard" },
      { label: "Monitoring Produksi", href: "/produksi/monitoring" },
      // Urutan menu (owner 2026-12-19): Dashboard, Monitoring Produksi, Monitoring Reject, Yield Alert, SLA Produksi, Kebutuhan Bahan.
      { label: "Monitoring Reject", href: "/produksi/reject" },
      { label: "Yield Alert", href: "/produksi/yield-alerts" },
      // Owner 2026-11-16: monitoring SLA produksi (kendala lewat SLA antar gate, yield per roll / PO / vendor).
      { label: "SLA Produksi", href: "/produksi/sla" },
      { label: "Kebutuhan Bahan", href: "/produksi/material-status" },
    ],
  },
  warehouse: {
    role: "Warehouse",
    entity: "Tigalapan Indonesia",
    items: [
      { label: "Penerimaan", href: "/warehouse/penerimaan" },
      { label: "Riwayat Penerimaan", href: "/warehouse/riwayat" },
    ],
  },
  vendorMaklon: {
    role: "PT Maklon ABC",
    entity: "Vendor Maklon",
    items: [
      { label: "PO Produksi Saya", href: "/vendor-maklon/po-produksi" },
      { label: "PO Material Saya", href: "/vendor-maklon/po-material" },
      { label: "Raw Material", href: "/vendor-maklon/raw-material" },
      { label: "Good Receive", href: "/vendor-maklon/receiving" },
      { label: "Produksi", href: "/vendor-maklon/production" },
      { label: "Pengiriman", href: "/vendor-maklon/pengiriman" },
      { label: "Invoice & Payment", href: "/vendor-maklon/invoice-payment" },
      // Hanya untuk akun UTAMA vendor -- disaring dari sidebar & ditutup proxy.ts untuk akun
      // anggota tim (migration 0057, lihat components/shell/app-shell.tsx).
      { label: "Tim Saya", href: "/vendor-maklon/team" },
    ],
  },
  vendorSupplier: {
    role: "PT Supplier ABC",
    entity: "Vendor Supplier",
    items: [
      { label: "Order Saya", href: "/dashboard/vendor-supplier" },
      { label: "Invoice" },
      { label: "Status Pembayaran" },
      { label: "Dokumen" },
    ],
  },
  admin: {
    role: "Admin",
    entity: "Administrasi sistem",
    items: [
      { label: "Overview", href: "/dashboard/admin" },
      { label: "Users" },
      { label: "Entities" },
      { label: "SLA Config" },
      { label: "Settings" },
      { label: "System Logs" },
    ],
  },
};

/** Revisi 2026-09-29 (owner: Sysadmin "punya akses ke semua modul ... sidebar seperti modul-modul
 *  lain tapi di-stack, ada PPIC dan isi menunya, Procurement, dst"): urutan grup sidebar Sysadmin.
 *  Isi tiap grup DIAMBIL dari NAV[role].items di atas (bukan salinan), jadi menu baru/berubah di
 *  sebuah modul otomatis ikut. Sysadmin paling atas dan di-highlight (revisi 2026-09-30, owner). */
export const SYSADMIN_GROUP_ORDER: RoleKey[] = ["sysadmin", "ppic", "procurement", "finance", "scm", "gm", "produksi", "warehouse", "vendorMaklon"];

/** Label grup di sidebar Sysadmin kalau berbeda dari NAV[role].role (NAV.vendorMaklon.role cuma placeholder
 *  "PT Maklon ABC" -- nama vendor sebenarnya per-akun). */
const SYSADMIN_GROUP_LABEL: Partial<Record<RoleKey, string>> = { vendorMaklon: "Vendor Produksi" };

/** Menu yang TIDAK dipasang di sidebar Sysadmin: Dashboard, dan "Master Data" (revisi 2026-09-30, owner:
 *  "bagian master data tidak usah masuk di sysadmin" -- dikelola modul masing-masing), dan "Tim Saya"
 *  (kelola akun tim milik vendor itu sendiri -- hanya untuk akun utama vendor, bukan urusan Sysadmin).
 *  Halamannya tetap ada dan bisa dibuka lewat URL; hanya tidak dipasang di sidebar. */
const SYSADMIN_HIDDEN_ITEMS = new Set(["Dashboard", "Master Data", "Tim Saya", "PO Produksi Saya", "PO Material Saya"]);

/** `primary` = grup milik pengguna sendiri (Sysadmin) -- diberi label "Utama" di sidebar. `accent` =
 *  warna kotak grup, mengikuti warna kartu modul di halaman login (lihat Sidebar.ACCENT_STYLES). */
export type NavGroup = { key: RoleKey; label: string; items: NavItem[]; primary?: boolean; accent?: "purple" | "orange" };

const SYSADMIN_GROUP_ACCENT: Partial<Record<RoleKey, "purple" | "orange">> = { sysadmin: "purple", vendorMaklon: "orange" };

/** Revisi 2026-09-30 (owner: "tidak usah sematkan dashboard dari berbagai macam modul di bagian modul
 *  sysadmin"): menu Dashboard tiap modul tidak ikut ke sidebar bertumpuk Sysadmin. Halamannya tetap
 *  ada dan bisa dibuka lewat URL -- hanya tidak dipasang di sidebar. */
export function sysadminNavGroups(): NavGroup[] {
  // [NONAKTIF-SYSADMIN] 2026-12-09 (owner): sidebar Sysadmin hanya memuat grup Sysadmin sendiri. Mengaktifkan lagi grup modul lain: ganti baris
  // `keys` di bawah dengan versi yang dikomentari.
  const keys = SYSADMIN_GROUP_ORDER.filter((k) => k === "sysadmin");
  // const keys = SYSADMIN_GROUP_ORDER;
  return keys.map((key) => ({
    key,
    label: SYSADMIN_GROUP_LABEL[key] ?? NAV[key].role,
    items: NAV[key].items.filter((item) => !SYSADMIN_HIDDEN_ITEMS.has(item.label)),
    primary: key === "sysadmin",
    accent: SYSADMIN_GROUP_ACCENT[key],
  }));
}

/** Revisi 2026-09-29 (owner: "profil saya jangan begini. tapi buat halaman penuh seperti halaman
 *  menu kalau dibuka. bukan pop up") -- "Profil Saya" (components/shell/profil-saya-page.tsx)
 *  BUKAN modal lagi, tapi halaman penuh per modul (sama seperti halaman lain lewat AppShell), jadi
 *  tiap modul internal punya route sendiri, TIDAK ada di sidebar (nav.items di atas) -- cuma
 *  diakses lewat menu "Profil Saya" di dropdown topbar (components/shell/app-shell.tsx). Hanya
 *  8 modul GATED (lihat GATED_ROLES di app-shell.tsx) yang punya profil pribadi -- vendor dan
 *  admin lama tidak termasuk lingkup permintaan ini. */
export const PROFILE_HREF: Partial<Record<RoleKey, string>> = {
  ppic: "/dashboard/ppic/profil-saya",
  procurement: "/procurement/profil-saya",
  finance: "/finance/profil-saya",
  scm: "/scm/profil-saya",
  gm: "/gm/profil-saya",
  produksi: "/produksi/profil-saya",
  warehouse: "/warehouse/profil-saya",
  sysadmin: "/sysadmin/profil-saya",
};
