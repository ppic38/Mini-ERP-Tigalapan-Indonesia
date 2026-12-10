"use client";

import { useEffect } from "react";

// "Mode lihat saja" (owner 2026-12-10): akun bernama yang di suatu modul HANYA diberi izin Read tidak melihat tombol aksi
// (tambah / ubah / hapus / approve / bayar / upload, dst.) di SEMUA halaman modul itu. Satu penjaga di AppShell, bukan
// per halaman: tombol dikenali dari labelnya (teks, aria-label, atau title) yang diawali kata kerja aksi, lalu
// disembunyikan; isian di dalam tabel (edit langsung di baris, centang pilih baris) dikunci. Halaman yang dirender
// ulang atau dialog yang baru muncul ikut diperiksa lewat MutationObserver.
//
// Ini HANYA tampilan. Penjaga sebenarnya tetap di server (requireInternalRole dengan op di tiap aksi), jadi tombol aksi
// yang lolos dari daftar kata di bawah tetap ditolak saat disimpan.
//
// Penanda manual untuk kasus khusus:
//   data-ro-keep   = elemen ini (dan isinya) tidak pernah disembunyikan/dikunci (sidebar, topbar, tab, kartu KPI).
//   data-ro-action = selalu disembunyikan di mode lihat saja walau labelnya tidak cocok.

// Kata yang juga dipakai sebagai label status/tab/kartu (Selesai, Proses, Baru, Klaim, Retur) sengaja TIDAK dimasukkan.
const ACTION_WORDS = [
  "buat", "tambah", "tambahkan", "simpan", "hapus", "edit", "ubah", "perbarui", "update", "approve", "setujui", "tolak",
  "reject", "upload", "unggah", "bayar", "batalkan", "kirim", "tandai", "konfirmasi", "submit", "ajukan", "terima",
  "import", "impor", "input", "isi", "atur", "ganti", "revisi", "assign", "tetapkan", "tutup roll", "buka lagi",
  "buka kembali", "selesaikan", "lunasi", "book", "booking", "generate", "catat", "koreksi", "alihkan", "pindahkan",
  "gabungkan", "pisahkan", "nonaktifkan", "aktifkan", "verifikasi", "validasi", "release", "rilis", "kunci", "create",
  "delete", "save", "add", "mulai", "start", "set", "reset", "kembalikan", "tarik", "hubungkan", "terbitkan", "cairkan",
  "duplikat", "salin ke", "pakai", "gunakan", "tutup permanen", "pesan ke",
];
const ACTION_RE = new RegExp(`^(${ACTION_WORDS.map((w) => w.replace(/ /g, "\\s+")).join("|")})(?![\\p{L}])`, "iu");
/** Label yang berawalan kata aksi tapi sebenarnya hanya tampilan (filter/pencarian/pilihan kolom, "Hapus pilihan"). */
const KEEP_RE = /filter|pencarian|tampilan|kolom|pilihan/i;
/** Elemen navigasi/tampilan yang tidak pernah disentuh: penanda manual, tab, pilihan dropdown, tombol on/off (filter,
 *  kartu KPI), buka-tutup baris, dan judul kolom tabel (urutkan). */
const SKIP = '[data-ro-keep], [role="tab"], [role="tablist"], [role="option"], [role="listbox"], [aria-pressed], [aria-expanded], thead';

const CLICKABLE = 'button, a, [role="button"], input[type="submit"], input[type="button"]';
const TABLE_FIELDS = "tbody input, tbody select, tbody textarea";
const HIDDEN_CLASS = "ro-hidden";
const DISABLED_ATTR = "data-ro-disabled";

function labelOf(el: HTMLElement): string {
  const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
  const raw = text || el.getAttribute("aria-label") || el.getAttribute("title") || (el as HTMLInputElement).value || "";
  // Buang simbol/ikon di depan ("+ Tambah Akun", "↑ Upload").
  return raw.replace(/^[^\p{L}]+/u, "");
}

export function isActionLabel(label: string): boolean {
  return ACTION_RE.test(label) && !KEEP_RE.test(label);
}

function scan() {
  document.querySelectorAll<HTMLElement>(CLICKABLE).forEach((el) => {
    const hide = el.hasAttribute("data-ro-action") || (!el.closest(SKIP) && isActionLabel(labelOf(el)));
    if (hide !== el.classList.contains(HIDDEN_CLASS)) el.classList.toggle(HIDDEN_CLASS, hide);
  });
  document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(TABLE_FIELDS).forEach((el) => {
    if (el.disabled || el.closest("[data-ro-keep]")) return;
    el.disabled = true;
    el.setAttribute(DISABLED_ATTR, "");
  });
}

function restore() {
  document.querySelectorAll<HTMLElement>("." + HIDDEN_CLASS).forEach((el) => el.classList.remove(HIDDEN_CLASS));
  document.querySelectorAll<HTMLInputElement>(`[${DISABLED_ATTR}]`).forEach((el) => {
    el.disabled = false;
    el.removeAttribute(DISABLED_ATTR);
  });
}

/** Dipasang AppShell hanya selama modul yang dibuka berstatus lihat saja; dilepas = semua tombol kembali. */
export function ReadOnlyGuard() {
  useEffect(() => {
    let timer: number | null = null;
    const schedule = () => {
      if (timer !== null) return;
      timer = window.setTimeout(() => {
        timer = null;
        scan();
      }, 80);
    };
    scan();
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      if (timer !== null) window.clearTimeout(timer);
      restore();
    };
  }, []);
  return null;
}
