import { NextResponse, type NextRequest } from "next/server";
import { readSession } from "@/lib/auth/session";
import type { InternalRole } from "@/lib/internal-auth";
import { firstAllowedVendorUrl, vendorHasPageAccess } from "@/lib/mrp/vendorPages";

/**
 * Proteksi rute DENY-BY-DEFAULT (menggantikan AppShell.GATED_ROLES yang tadinya cuma
 * allowlist 5 dari 8 role, dan bikin `/dashboard/admin` & `/dashboard/vendor-supplier`
 * bisa diakses langsung via URL tanpa password sama sekali).
 *
 * Path yang tidak cocok satupun aturan di bawah -> ditolak (redirect ke "/"), TERMASUK
 * admin & vendor-supplier (belum ada login-nya sama sekali di app ini -- lihat catatan
 * di plan migrasi, sengaja belum dibangun, jadi untuk sekarang cukup ditutup total).
 *
 * PENTING (lihat docs Next.js versi ini, node_modules/next/dist/docs/.../proxy.md):
 * proxy TIDAK otomatis melindungi Server Function -- kalau matcher di bawah suatu saat
 * berubah dan tidak lagi mencakup path tempat sebuah Server Action dipanggil, proxy ini
 * dilewati begitu saja untuk request itu. Jangan andalkan proxy sebagai satu-satunya
 * lapisan proteksi -- setiap Server Action yang memutasi data (lib/mrp/actions.ts, dst.)
 * WAJIB tetap verifikasi sesi sendiri di awal fungsinya.
 */
const INTERNAL_ROLE_PREFIXES: [prefix: string, role: InternalRole][] = [
  ["/dashboard/ppic", "ppic"],
  ["/mrp", "ppic"],
  ["/dashboard/procurement", "procurement"],
  ["/procurement", "procurement"],
  ["/raw-material", "procurement"],
  ["/dashboard/finance", "finance"],
  ["/finance", "finance"],
  ["/scm", "scm"],
  ["/gm", "gm"],
  ["/sysadmin", "sysadmin"],
  ["/produksi", "produksi"],
  ["/warehouse", "warehouse"],
];

// Logo kop PO (public/tigalapan-logo-kop.png) dimuat browser untuk dicetak ke PDF -- tanpa pengecualian ini
// proxy mengalihkan requestnya ke "/" (HTML, bukan gambar) sehingga logo tidak pernah muncul di PO.
const PUBLIC_PATHS = ["/", "/gate-to-gate", "/tigalapan-logo-kop.png"];

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // /invoice-ocr/ = pustaka statis OCR/PDF (pdf.js, Tesseract) untuk fitur Upload Invoice Supplier;
  // dimuat web worker yang tidak selalu membawa cookie sesi, dan isinya bukan data (hanya kode pustaka).
  // /api/wos/ = integrasi WOS: tautan lampiran resi bertanda tangan dan rute cron; keduanya memeriksa tanda tangan / CRON_SECRET sendiri
  // (pemanggilnya sistem lain, bukan browser dengan sesi login), lihat lib/mrp/wosPush.ts.
  if (PUBLIC_PATHS.includes(pathname) || pathname.startsWith("/invoice-ocr/") || pathname.startsWith("/api/wos/") || pathname.startsWith("/api/v1/")) return NextResponse.next();

  const session = await readSession(request.cookies);

  if (pathname.startsWith("/vendor-maklon")) {
    // Halaman login vendor yang lama sudah tidak ada (owner 2026-12-24): login hanya di halaman utama. Alamat lamanya
    // dialihkan supaya bookmark/pintasan lama tetap jalan; yang masih punya sesi langsung ke halaman kerjanya.
    if (pathname === "/vendor-maklon/login") {
      const home = session.vendorActor ? firstAllowedVendorUrl(session.vendorActor.allowedPages) : "/vendor-maklon/po-produksi";
      return NextResponse.redirect(new URL(session.vendorId ? home : "/?masuk=vendor", request.url));
    }
    // Revisi 2026-09-30 (owner: Sysadmin ikut melihat & mengoreksi Vendor Produksi): Sysadmin boleh
    // membuka halaman portal vendor tanpa login vendor (vendor yang dilihat dipilih di sisi klien,
    // lihat VendorAuthGuard). Hanya akses LIHAT -- Server Action vendor memakai requireVendorSession
    // (butuh session.vendorId) sehingga aksi transaksi vendor tetap ditolak untuk Sysadmin.
    // Hanya kalau TIDAK ada sesi vendor: kalau ada, aturan vendor (termasuk batas halaman anggota tim)
    // tetap berlaku, supaya sesi Sysadmin yang tertinggal di browser vendor tidak membuka pembatasan itu.
    // [NONAKTIF-SYSADMIN] 2026-12-09 (owner): akses Sysadmin ke portal vendor DINONAKTIFKAN; Sysadmin tanpa sesi vendor diarahkan ke halaman Sysadmin
    // sendiri. Mengaktifkan lagi: hapus baris redirect dan buka komentar `return NextResponse.next()` di bawahnya.
    if (!session.vendorId && session.internalRoles.includes("sysadmin")) {
      return NextResponse.redirect(new URL("/sysadmin/accounts", request.url));
      // return NextResponse.next();
    }
    if (!session.vendorId) return NextResponse.redirect(new URL("/?masuk=vendor", request.url));
    // Akun anggota tim (migration 0057, owner 2026-09-27: "tim cutting, tim finish good,
    // packing") -- dibatasi ke halaman yang diizinkan saja, DAN tidak boleh membuka "Tim Saya"
    // (kelola akun lain) sama sekali walau kebetulan ada di allowedPages. Akun UTAMA vendor
    // (vendorActor null) tetap akses penuh, tidak berubah dari sebelumnya.
    // "Profil Saya" (ganti password sendiri) dan "Panduan" selalu boleh dibuka akun apa pun, tidak tergantung allowedPages.
    if (session.vendorActor && pathname !== "/vendor-maklon/profil-saya" && pathname !== "/vendor-maklon/panduan") {
      if (pathname === "/vendor-maklon/team") return NextResponse.redirect(new URL(firstAllowedVendorUrl(session.vendorActor.allowedPages), request.url));
      if (!vendorHasPageAccess(session.vendorActor.allowedPages, pathname)) return NextResponse.redirect(new URL(firstAllowedVendorUrl(session.vendorActor.allowedPages), request.url));
    }
    return NextResponse.next();
  }

  const match = INTERNAL_ROLE_PREFIXES.find(([prefix]) => pathname.startsWith(prefix));
  if (match) {
    const [, requiredRole] = match;
    if (session.internalRoles.includes(requiredRole)) return NextResponse.next();
    // Revisi 2026-09-29 (owner: sysadmin "bisa melihat dan mengoreksi" di semua modul): Sysadmin
    // boleh MEMBUKA halaman modul internal mana pun (sidebar bertumpuk, lihat AppShell). Ini HANYA
    // akses lihat -- Server Action transaksi tiap modul tetap memakai requireInternalRole(role) yang
    // TIDAK meloloskan Sysadmin, jadi tombol transaksi normal (approve, kirim PO, dst) ditolak server.
    // Koreksi dilakukan lewat action khusus di lib/mrp/sysadminActions.ts (wajib alasan + audit log).
    // [NONAKTIF-SYSADMIN] 2026-12-09 (owner): akses lihat Sysadmin ke halaman modul lain DINONAKTIFKAN; diarahkan ke halaman Sysadmin sendiri.
    // Mengaktifkan lagi: hapus baris redirect dan buka komentar `return NextResponse.next()` di bawahnya.
    if (session.internalRoles.includes("sysadmin")) {
      return NextResponse.redirect(new URL("/sysadmin/accounts", request.url));
      // return NextResponse.next();
    }
    return NextResponse.redirect(new URL("/", request.url));
  }

  // Path tidak dikenal (termasuk /dashboard/admin, /dashboard/vendor-supplier) -> tolak.
  return NextResponse.redirect(new URL("/", request.url));
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
