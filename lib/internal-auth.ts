// CATATAN MIGRASI SUPABASE: password modul dulu ada di sini (plaintext, ikut ter-bundle
// ke client -- bisa dibaca siapapun lewat DevTools/view-source). Sekarang password
// dicek server-only dari env var INTERNAL_PASSWORD_<ROLE> (lihat lib/auth/actions.ts),
// jadi file ini cuma menyimpan info non-sensitif (label/homeHref) yang aman dipakai UI.
export type InternalRole = "ppic" | "procurement" | "finance" | "scm" | "gm" | "produksi" | "warehouse" | "sysadmin";

/** SAKLAR LINGKUP SYSADMIN (owner 2026-12-09). `false` (sekarang) = Sysadmin HANYA membuka halaman Sysadmin sendiri (akun, koreksi,
 *  audit log, dst); halaman modul lain (PPIC, Procurement, Finance, SCM, GM, Produksi, Warehouse, Vendor Produksi) ditolak walau
 *  sesi Sysadmin aktif, dan sidebar Sysadmin tidak memuat grup modul lain. `true` = perilaku lama (revisi 2026-09-29 / 2026-09-30):
 *  Sysadmin boleh MELIHAT semua halaman modul dengan sidebar bertumpuk. Dibaca proxy.ts, lib/shell/nav.ts, AppShell, dan
 *  useSysadminMode. Mengembalikan akses cukup mengubah nilai ini jadi `true`; tidak ada data atau migration yang terlibat. */
export const SYSADMIN_AKSES_SEMUA_MODUL = false;

/** Halaman Sysadmin sendiri (/sysadmin/*) bekerja lewat Server Action langsung dan TIDAK memakai data bersama (snapshot ~30 tabel
 *  di useMrpStore). Selama saklar di atas mati, halaman itu tidak menunggu / mengunduh snapshot (jauh lebih ringan); saklar menyala =
 *  perilaku lama (snapshot dimuat di semua halaman). Dipakai StoreHydrator, AppShell, dan login Sysadmin. */
export function halamanSysadminTanpaSnapshot(pathname: string): boolean {
  return !SYSADMIN_AKSES_SEMUA_MODUL && (pathname === "/sysadmin" || pathname.startsWith("/sysadmin/"));
}

export type InternalAccount = {
  role: InternalRole;
  label: string;
  homeHref: string;
};

export const INTERNAL_ACCOUNTS: InternalAccount[] = [
  { role: "ppic", label: "PPIC", homeHref: "/dashboard/ppic" },
  { role: "procurement", label: "Procurement", homeHref: "/dashboard/procurement" },
  { role: "finance", label: "Finance", homeHref: "/dashboard/finance" },
  // SCM: jembatan approval MRP dari PPIC sebelum masuk Procurement + monitoring lintas modul
  // (lihat ppicApproval di lib/mrp/store.ts). Produksi: monitoring progres semua vendor produksi
  // lintas MRP — read-only, tidak ada aksi approval/input.
  { role: "scm", label: "SCM", homeHref: "/scm/approval-mrp" },
  // General Manager (2026-09-26): approver Level 4 Matriks Approval PO + dashboard ringkasan (lihat
  // lib/mrp/poApproval.ts). Password: env INTERNAL_PASSWORD_GM.
  { role: "gm", label: "General Manager", homeHref: "/gm/dashboard" },
  { role: "produksi", label: "Produksi", homeHref: "/produksi/monitoring" },
  // Warehouse: entitas internal yang menerima koli barang jadi (FG) kiriman Vendor Produksi &
  // "membongkar"-nya jadi item stok gudang (Spec Portal Warehouse) -- satu akun umum, sama pola
  // PPIC/SCM/Finance (Q2), bukan multi-akun/multi-lokasi.
  { role: "warehouse", label: "Warehouse", homeHref: "/warehouse/penerimaan" },
  // Sysadmin (2026-09-27): super admin -- kelola/reset password semua akun (internal & vendor
  // produksi) dan batalkan PO/data yang salah input. Lihat lib/mrp/sysadminActions.ts.
  { role: "sysadmin", label: "Sysadmin", homeHref: "/sysadmin/accounts" },
];

export function internalAccountFor(role: InternalRole): InternalAccount | undefined {
  return INTERNAL_ACCOUNTS.find((a) => a.role === role);
}
