"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { useMrpStore } from "@/lib/mrp/store";
import { syncVendorSheetsIfDueAction } from "@/lib/mrp/actions";

// Jarak minimum antar pemeriksaan "sudah waktunya baca spreadsheet vendor?" dari satu tab (server sendiri juga membatasi 5 menit per vendor).
const SHEET_SYNC_CHECK_MS = 5 * 60_000;

// Refetch snapshot penuh (~30 tabel) paling sering tiap ini banyak detik -- mencegah beberapa
// pemicu (mount, focus, interval) numpuk jadi fetch beruntun kalau kebetulan berdekatan waktunya.
const MIN_REFETCH_INTERVAL_MS = 5_000;
// Poll berkala supaya perubahan dari user/tab LAIN tetap kelihatan tanpa aksi apa pun dari user
// ini -- lebih jarang dari dulu (dulu: setiap klik pindah halaman) supaya navigasi terasa instan.
//
// Revisi 2026-09-13 (owner-reported: kuota Egress Supabase Free plan mepet, 3.9/5 GB, tanpa mau
// upgrade paket/nunggu reset bulanan): dinaikkan dari 30 detik ke 2 menit -- snapshot penuh
// (~30-an tabel, makin besar sejak Master Data Ekspedisi & Harga Jual ditambahkan) di-refetch tiap
// tab kelihatan aktif SELAMA tab dibiarkan terbuka, jadi ini kontributor egress terbesar kalau
// banyak user membiarkan tab ERP terbuka lama. Interval lebih jarang HANYA memperlambat munculnya
// perubahan dari USER/TAB LAIN saat tab BENAR-BENAR DIDIAMKAN (tidak disentuh sama sekali) --
// TIDAK memengaruhi: (a) aksi milik user sendiri (selalu langsung lewat backgroundRefresh di
// lib/mrp/store.ts, tidak lewat sini sama sekali), (b) refresh manual/reload browser (fetchNow(true)
// di mount, jalan seketika terlepas dari timer ini), (c) kembali fokus ke tab (alt-tab balik/pindah
// tab balik tetap trigger fetch instan lewat listener focus/visibilitychange di bawah, BUKAN nunggu
// interval). Jadi dalam pemakaian normal (orang aktif klik-klik/pindah tab) dampaknya nyaris tidak
// terasa -- cuma kasus tab didiamkan total yang tertunda dari maks 30 detik jadi maks 2 menit.
//
// Revisi 2026-09-17 (owner: lanjutan penghematan egress, terutama akibat sesi testing/dev lokal
// yang ikut memakai project Supabase production yang sama) -- dinaikkan lagi dari 2 menit ke 1 jam.
// Trade-off SAMA PERSIS seperti revisi di atas, cuma makin lama: tab yang didiamkan TOTAL (tidak
// pernah pindah/fokus ulang) baru lihat perubahan user/tab lain setelah maks 1 jam alih-alih 2
// menit -- (a)/(b)/(c) di atas TETAP tidak terpengaruh sama sekali.
const POLL_INTERVAL_MS = 3_600_000;
// Revisi 2026-10-08 (owner: "aman untuk multiuser ... dua tim cutting bersama tidak saling bentrok"): selagi tab
// terlihat, tanya ANGKA VERSI data tiap ini detik (RPC get_data_version -- beberapa byte saja, bukan snapshot). Snapshot
// penuh baru diambil kalau versinya berubah (ada yang menulis, termasuk tim lain). Setelah lampiran PDF PV dikeluarkan
// dari snapshot (migration 0066 / getInvoiceBuktiPvAction) ukurannya kecil, jadi pola ini murah untuk egress.
const VERSION_CHECK_INTERVAL_MS = 20_000;
// PENGAMAN: Server Action dari satu browser dikerjakan SATU PER SATU, jadi snapshot yang lambat membuat klik tulis ikut
// antre di belakangnya. Kalau pengambilan terakhir lambat (> SLOW_REFRESH_MS -- mis. database sedang berat), jarak
// pengecekan berikutnya diperlebar otomatis (8x durasi, maks 10 menit) supaya polling tidak menambah antrean.
const SLOW_REFRESH_MS = 2_000;
const MAX_VERSION_CHECK_INTERVAL_MS = 600_000;

/** Mount sekali di root layout (lihat app/layout.tsx). Mengisi useMrpStore dari Supabase lewat
 *  getFlowSnapshotAction (Server Action), menggantikan zustand `persist`/localStorage yang lama.
 *
 *  CATATAN PERFORMA (revisi setelah testing): versi awal refetch di SETIAP perpindahan halaman
 *  (pathname berubah) -- snapshot penuh (~30 tabel) makan waktu ratusan ms - beberapa detik,
 *  jadi tiap klik navigasi terasa lambat. Sekarang cuma fetch: (1) sekali saat mount, (2) saat
 *  tab kembali fokus (alt-tab balik / pindah tab balik), (3) polling ringan (lihat POLL_INTERVAL_MS
 *  di atas) selagi tab kelihatan -- supaya perubahan dari user/tab LAIN tetap muncul tanpa bikin
 *  SETIAP klik navigasi menunggu roundtrip Supabase. Aksi milik user sendiri (lib/mrp/store.ts,
 *  tiap action memanggil refresh() setelah sukses) TETAP langsung ter-refresh seketika, tidak
 *  menunggu poll.
 *
 *  Di halaman publik (mis. "/" atau "/vendor-maklon/login") belum tentu ada sesi login -- error
 *  "Unauthorized" dari getFlowSnapshotAction di situ SENGAJA ditelan diam-diam, bukan bug. */
// Halaman login publik: TIDAK memuat snapshot di sini. Dulu snapshot 4-5 MB ikut diambil di halaman login kalau browser
// masih punya cookie sesi modul lain (mis. tab lain sudah login), dan karena Server Action satu browser berjalan satu
// per satu, klik "Masuk" ikut antre di belakangnya (terasa seperti login macet di "Memeriksa..."). Login sukses sudah
// memicu refresh() sendiri (lib/internal-auth-store.ts, lib/mrp/vendor-auth-store.ts); effect di bawah juga langsung
// mengambil data begitu pengguna pindah ke halaman non-publik tanpa lewat login (mis. tautan "kembali ke modul").
const PUBLIC_HYDRATE_SKIP = ["/", "/vendor-maklon/login"];

export function StoreHydrator() {
  const pathname = usePathname();
  // [NONAKTIF-SYSADMIN] 2026-12-09 (owner: modul Sysadmin sangat lambat dimuat): halaman /sysadmin/* tidak memuat snapshot sama sekali (halaman itu memakai
  // Server Action langsung, bukan data bersama). Pindah ke halaman modul lain mengubah nilai ini sehingga effect jalan lagi dan memuat data.
  // Mengaktifkan lagi: pakai baris yang dikomentari.
  const onPublicPage = PUBLIC_HYDRATE_SKIP.includes(pathname) || pathname === "/sysadmin" || pathname.startsWith("/sysadmin/");
  // const onPublicPage = PUBLIC_HYDRATE_SKIP.includes(pathname);
  // Fix (feedback batch 2026-09-10, item 6/10 "tombol ngeflick"): dulu fetch di sini LANGSUNG
  // manggil getFlowSnapshotAction() + hydrate() (set() mentah) -- sama sekali di luar guard
  // `inFlightWriteCount` yang dipakai jalur backgroundRefresh (lib/mrp/store.ts) untuk mencegah
  // snapshot "separuh jalan" menimpa balik patch optimistic action yang masih berjalan. Sekarang
  // pakai refresh() milik store -- SUDAH menunggu semua tulisan yang sedang berlangsung selesai
  // dulu (lihat catatan panjang di refresh(), lib/mrp/store.ts), jadi trigger di sini (mount,
  // focus, visibilitychange, poll 30 detik) aman dipanggil kapan saja tanpa risiko flicker.
  const refresh = useMrpStore((s) => s.refresh);
  const refreshIfChanged = useMrpStore((s) => s.refreshIfChanged);
  const lastFetchAt = useRef(0);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const refreshIfChangedRef = useRef(refreshIfChanged);
  refreshIfChangedRef.current = refreshIfChanged;

  useEffect(() => {
    if (onPublicPage) return;
    // Fix (feedback batch 2026-09-10): `cancelled` guard yang dulu ada di sini cuma menjaga
    // supaya hydrate(snapshot) (set() mentah) tidak dipanggil setelah unmount -- sekarang
    // refresh() itu sendiri yang melakukan fetch+set (lihat lib/mrp/store.ts), jadi tidak ada lagi
    // snapshot lokal yang perlu dijaga di sini; refresh() aman dipanggil dari effect manapun.
    // [hemat-egress] `checkOnly`: pemicu pasif (fokus tab) cukup tanya angka versi dulu, snapshot penuh
    // hanya diambil kalau ada yang berubah. Mount & poll berkala TETAP snapshot penuh (jaring pengaman).
    let authFailed = false;
    let stopped = false;
    // Muat data PERTAMA gagal (mis. database sibuk): coba lagi cepat (2, 5, 10 detik) alih-alih menunggu pengecekan versi 20 detik berikutnya --
    // selama belum hydrated layar hanya menampilkan "Memuat data…".
    let firstLoadRetries = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    function retryFirstLoad() {
      if (stopped || firstLoadRetries >= 3) return;
      const delay = [2_000, 5_000, 10_000][firstLoadRetries++];
      retryTimer = setTimeout(() => {
        if (!stopped && !useMrpStore.getState().hydrated) fetchNow(true);
      }, delay);
    }
    // Mengembalikan durasi (ms) pemanggilan -- dipakai pengaman polling di bawah.
    // `full`: abaikan penanda bagian dan ambil SEMUA bagian penuh (dipakai poll berkala 1 jam sebagai jaring pengaman refresh per bagian).
    function fetchNow(force = false, checkOnly = false, full = false): Promise<number> {
      const now = Date.now();
      if (!force && now - lastFetchAt.current < MIN_REFETCH_INTERVAL_MS) return Promise.resolve(0);
      lastFetchAt.current = now;
      const startedAt = performance.now();
      return (checkOnly ? refreshIfChangedRef.current() : refreshRef.current({ full }))
        .then(() => {
          authFailed = false;
        })
        .catch((err) => {
          // Belum login / sesi kedaluwarsa di halaman ini -- biarkan store tetap kosong, dan jangan terus bertanya
          // tiap 20 detik di halaman publik (login dll.) -- polling jalan lagi begitu ada fetch yang berhasil.
          if (err instanceof Error && /^(Unauthorized|Forbidden)/.test(err.message)) authFailed = true;
          else if (!useMrpStore.getState().hydrated) retryFirstLoad();
        })
        .then(() => performance.now() - startedAt);
    }

    // Data sudah terisi (mis. dari refresh() setelah login) -> cukup tanya versi; belum terisi -> snapshot penuh.
    fetchNow(true, useMrpStore.getState().hydrated);
    const onFocus = () => fetchNow(false, true);
    const onVisibility = () => {
      if (document.visibilityState === "visible") fetchNow(false, true);
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    const interval = setInterval(() => {
      if (document.visibilityState === "visible") fetchNow(false, false, true);
    }, POLL_INTERVAL_MS);
    let versionTimer: ReturnType<typeof setTimeout> | undefined;
    function scheduleVersionCheck(delay: number) {
      versionTimer = setTimeout(async () => {
        if (stopped) return;
        let nextDelay = VERSION_CHECK_INTERVAL_MS;
        if (document.visibilityState === "visible" && !authFailed) {
          const took = await fetchNow(false, true);
          if (took > SLOW_REFRESH_MS) nextDelay = Math.min(MAX_VERSION_CHECK_INTERVAL_MS, Math.max(VERSION_CHECK_INTERVAL_MS, took * 8));
        }
        if (!stopped) scheduleVersionCheck(nextDelay);
      }, delay);
    }
    scheduleVersionCheck(VERSION_CHECK_INTERVAL_MS);

    // Sinkron spreadsheet vendor (khusus BAYU, owner 2026-11-16): minta server memeriksa apakah sudah waktunya membaca spreadsheet (maksimal sekali per 5 menit per tab).
    // Server menjalankannya di latar belakang dan langsung membalas, jadi tidak menahan halaman; hasilnya masuk lewat pengecekan versi data di atas. Tanpa tautan
    // yang aktif ini hanya satu query kecil. Galat (belum login, migration belum jalan) diabaikan.
    let lastSheetCheck = 0;
    function maybeSheetSync() {
      const now = Date.now();
      if (stopped || authFailed || document.visibilityState !== "visible" || now - lastSheetCheck < SHEET_SYNC_CHECK_MS) return;
      lastSheetCheck = now;
      syncVendorSheetsIfDueAction().catch(() => {});
    }
    const sheetFirstTimer = setTimeout(maybeSheetSync, 6_000);
    const sheetTimer = setInterval(maybeSheetSync, 60_000);

    return () => {
      stopped = true;
      clearTimeout(sheetFirstTimer);
      clearInterval(sheetTimer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      clearInterval(interval);
      if (versionTimer) clearTimeout(versionTimer);
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [onPublicPage]);

  return null;
}
