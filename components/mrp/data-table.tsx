"use client";

import { useSysadminMode } from "@/lib/shell/use-sysadmin-mode";
import { Fragment, isValidElement, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { ChevronDown, ChevronRight, Filter, Layers, Search, Star, X } from "lucide-react";
import { InfoPopover } from "@/components/ui/info-popover";
import { SidePanel } from "@/components/ui/side-panel";
import { compareTextId, compareTextIdNumericBase } from "@/lib/mrp/textCompare";

export type ColumnDef<T> = {
  key: string;
  label: string;
  default: boolean;
  /** Rata isi kolom (judul dan sel). "center" (owner 2026-11-29) menengahkan keduanya. Bawaan "left". */
  align?: "left" | "right" | "center";
  /** Opsional: lebar kolom (mis. "16%"), dipakai sebagai petunjuk lebar di judul kolom supaya jarak antar kolom seragam. Bawaan: ikut isi. */
  width?: string;
  render: (row: T) => ReactNode;
  /** Opsional: ikon "i" di header kolom yang membuka kartu penjelasan (asal nilai dan rumusnya). */
  info?: { title: string; body: ReactNode };
  /** Kolom "Aksi Sysadmin" (owner 2026-10-06): hanya tampil di mode Sysadmin, SELALU tampil (tidak ada di
   *  menu Kolom), ditaruh paling kanan dan diwarnai ungu supaya jelas ini bagian Sysadmin. */
  sysadmin?: boolean;
  /** Opsional: isi sel kolom ini di baris kelompok (Kelompokkan), dihitung dari semua baris kelompok itu. Pakai `aggSum`
   *  untuk angka yang bisa dijumlah dan `aggSame` untuk nilai yang hanya ditampilkan kalau semua baris sama. Tidak diisi = kosong. */
  aggregate?: (rows: T[]) => ReactNode;
  /** Opsional: nilai untuk mengurutkan kolom (klik judul kolom). Tidak diisi = teks yang tampil di sel (angka, rupiah, dan tanggal
   *  dd/mm/yyyy dikenali otomatis). */
  sortValue?: (row: T) => string | number | null | undefined;
};

const alignClass = (a?: "left" | "right" | "center") => (a === "right" ? "text-right" : a === "center" ? "text-center" : "text-left");

/** Teks yang tampil di sebuah sel (untuk urutan kolom): menelusuri isi elemen React; StageBadge memakai prop `current`. */
export function nodeText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join(" ");
  if (isValidElement(node)) {
    const props = node.props as { children?: ReactNode; current?: unknown; value?: unknown };
    if (typeof props.current === "string") return props.current;
    return nodeText(props.children);
  }
  return "";
}

/** Nilai pembanding: angka (termasuk "Rp 1.234.567", "12,5%", "1.398 pcs") dan tanggal dd/mm/yyyy jadi angka, selain itu teks. */
function sortKeyOf(v: string | number | null | undefined): { n: number | null; t: string } {
  if (v == null) return { n: null, t: "" };
  if (typeof v === "number") return { n: v, t: String(v) };
  const t = v.trim();
  if (t === "" || t === "—" || t === "-") return { n: null, t: "" };
  const d = t.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (d) return { n: Number(d[3] + d[2] + d[1]), t };
  const num = t.replace(/^[≈+−-]?\s*(Rp\s*)?/i, (m) => (m.includes("−") || m.trim().startsWith("-") ? "-" : "")).replace(/\s*(%|pcs|roll|kg|baris)$/i, "");
  if (/^-?[\d.]+(,\d+)?$/.test(num)) {
    const n = Number(num.replace(/\./g, "").replace(",", "."));
    if (!Number.isNaN(n)) return { n, t };
  }
  return { n: null, t };
}
function compareSortKeys(a: { n: number | null; t: string }, b: { n: number | null; t: string }): number {
  // Kosong selalu di bawah.
  const ea = a.n == null && a.t === "";
  const eb = b.n == null && b.t === "";
  if (ea || eb) return ea === eb ? 0 : ea ? 1 : -1;
  if (a.n != null && b.n != null) return a.n - b.n;
  return compareTextIdNumericBase(a.t, b.t);
}

/** Jumlah satu angka di baris kelompok. */
export function aggSum<T>(get: (row: T) => number, format: (n: number) => ReactNode = (n) => n.toLocaleString("id-ID", { maximumFractionDigits: 2 })) {
  return (rows: T[]) => format(rows.reduce((total, r) => total + (get(r) || 0), 0));
}

/** Nilai yang sama di semua baris kelompok; kalau berbeda-beda, sel dikosongkan (owner 2026-11-16). */
export function aggSame<T>(get: (row: T) => string, render: (value: string) => ReactNode = (v) => v) {
  return (rows: T[]) => {
    if (rows.length === 0) return null;
    const first = get(rows[0]);
    return rows.every((r) => get(r) === first) ? render(first) : null;
  };
}

/** Baris kelompok untuk kolom teks (owner 2026-12-01): semua baris sama = tampil nilainya; beda-beda = jumlah nilai berbeda, mis.
 *  "3 vendor" (daftar nilainya ada di tooltip). Nilai kosong atau "—" tidak dihitung; semua kosong = sel kosong. */
export function aggDistinct<T>(get: (row: T) => string, noun: string, render: (value: string) => ReactNode = (v) => v) {
  const aggregateDistinct = (rows: T[]) => {
    const values = new Set<string>();
    for (const r of rows) {
      const v = get(r);
      if (v && v !== "—") values.add(v);
    }
    if (values.size === 0) return null;
    if (values.size === 1) return render(Array.from(values)[0]);
    return (
      <span className="font-sans text-text-secondary" title={Array.from(values).sort((a, b) => compareTextId(a, b)).join(", ")}>
        {values.size} {noun}
      </span>
    );
  };
  return aggregateDistinct;
}

/** Baris kelompok untuk kolom status (owner 2026-12-01): jumlah baris per nilai, mis. "30 Good Receipt" dan "16 Paid" (terbanyak
 *  dulu). Chip dibungkus ke baris berikutnya supaya kolom tidak melebar (lebar maksimum 210 px). Hanya `max` nilai pertama yang
 *  ditampilkan, sisanya "+N lain" dengan rinciannya di tooltip. */
export function aggTally<T>(get: (row: T) => string, render: (value: string, count: number) => ReactNode, max = 4) {
  const aggregateTally = (rows: T[]) => {
    const counts = new Map<string, number>();
    for (const r of rows) {
      const v = get(r);
      if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    if (counts.size === 0) return null;
    const entries = Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || compareTextId(a[0], b[0]));
    const rest = entries.slice(max);
    return (
      <span className="inline-flex max-w-[210px] flex-wrap items-center gap-1">
        {entries.slice(0, max).map(([v, c]) => (
          <span key={v}>{render(v, c)}</span>
        ))}
        {rest.length > 0 && (
          <span className="font-sans text-[11px] font-medium text-text-muted" title={rest.map(([v, c]) => `${c} ${v}`).join(", ")}>
            +{rest.length} lain
          </span>
        )}
      </span>
    );
  };
  return aggregateTally;
}

export type FilterDef<T> = {
  label: string;
  options: string[];
  test: (row: T, value: string) => boolean;
};

/** Item revisi 2026-09-15 (owner: "tambahkan searchbar di semua fitur master, langsung tampil
 *  seiring diketik, tidak perlu Enter") — kotak cari bebas teks, BEDA dari `filterDefs` (dropdown
 *  exact-match per kolom) -- ini substring match (case-insensitive) lintas beberapa kolom
 *  sekaligus lewat `getText`, filter LANGSUNG tiap keystroke (React onChange biasa, TIDAK ada
 *  submit/Enter/debounce -- `rows` yang dipakai di app ini semuanya sudah di memori client,
 *  bukan query server, jadi filter di setiap ketikan tidak mahal). Opsional -- pemakai DataTable
 *  yang tidak mengisi prop ini TIDAK berubah perilaku sama sekali. */
export type SearchDef<T> = {
  placeholder?: string;
  getText: (row: T) => string;
};

const COL_PREFS_EVENT = "dt-kolom-berubah";
function subscribeColPrefs(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(COL_PREFS_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(COL_PREFS_EVENT, onChange);
  };
}
function readColPrefsRaw(key: string | null): string | null {
  if (!key) return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
/** Pilihan kolom per tabel: SELISIH dari bawaan (`shown` / `hidden`) dan urutan kolom (`order`, kosong = urutan bawaan). */
type ColPrefs = { shown: string[]; hidden: string[]; order: string[] };
const NO_COL_PREFS: ColPrefs = { shown: [], hidden: [], order: [] };
const strList = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
function parseColPrefs(raw: string | null): ColPrefs {
  try {
    const parsed = raw ? (JSON.parse(raw) as { shown?: unknown; hidden?: unknown; order?: unknown }) : null;
    return { shown: strList(parsed?.shown), hidden: strList(parsed?.hidden), order: strList(parsed?.order) };
  } catch {
    return NO_COL_PREFS;
  }
}
/** Favorit: susunan tabel yang diberi nama (filter + kelompok + kolom), disimpan di browser per tabel. */
type Favorite = { name: string; filters: Record<string, string[]>; group: string[]; cols: ColPrefs };
type FavStore = { items: Favorite[]; def: string | null };
const NO_FAVS: FavStore = { items: [], def: null };
function parseFavs(raw: string | null): FavStore {
  try {
    const p = raw ? (JSON.parse(raw) as { items?: unknown; def?: unknown }) : null;
    const items = (Array.isArray(p?.items) ? p.items : [])
      .filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && typeof (x as { name?: unknown }).name === "string")
      .map((x) => {
        const filters: Record<string, string[]> = {};
        if (x.filters && typeof x.filters === "object") for (const [k, v] of Object.entries(x.filters as Record<string, unknown>)) filters[k] = strList(v);
        const c = (x.cols ?? {}) as { shown?: unknown; hidden?: unknown; order?: unknown };
        return { name: x.name as string, filters, group: typeof x.group === "string" ? [x.group] : strList(x.group), cols: { shown: strList(c.shown), hidden: strList(c.hidden), order: strList(c.order) } };
      });
    const def = typeof p?.def === "string" && items.some((f) => f.name === p.def) ? p.def : null;
    return { items, def };
  } catch {
    return NO_FAVS;
  }
}
const GROUP_PREVIEW = 100;

export function DataTable<T>({
  title,
  subtitle,
  headerActions,
  columns,
  rows,
  keyOf,
  filterDefs,
  search,
  alwaysShowKey,
  emptyText = "Tidak ada data.",
  firstColumnLabel,
  firstColumnRender,
  firstColumnAlign = "left",
  rowClassName,
  bodyMaxHeight,
  renderExpanded,
  singleExpand,
  onRowClick,
  collapseSignal,
  mobileCards,
  nowrap: nowrapProp,
  viewKey,
  pageSize,
  body,
  filterPreset,
  onFilteredRows,
  expandIn,
  panelWidth,
  defaultGroupBy,
  searchRight,
  titleOwnRow,
  fitExpanded,
  bordered,
  gridScroll,
  whiteRows,
  groupCountText,
  firstColumnSortValue,
  openView,
  tidy,
  singleOpenTop,
  spreadAlign,
}: {
  /** Opsional: tampilan saat tabel dibuka dari tautan (mis. klik sel dashboard), MENGALAHKAN favorit bawaan pengguna: filter dan
   *  kelompok. Hanya dibaca saat tabel dibuat. Tidak diisi = perilaku biasa. */
  openView?: { filters?: Record<string, string[]>; group?: string[] };
  /** Opsional (owner 2026-12-04, Purchase Order): tampilan daftar rapi. Kolom pertama rata kiri, kolom terakhir rata kanan, kolom di antaranya
   *  rata tengah (judul dan isi; `align` kolom diabaikan); baris kelompok hitam, tanpa "N baris"; saat dikelompokkan hanya satu kelompok per
   *  tingkat yang terbuka; teks baris sejajar dengan nama kelompok di atasnya; latar tiap tingkat sedikit berbeda (putih makin ke abu muda).
   *  Tidak diisi = perilaku biasa. */
  tidy?: boolean;
  /** Opsional (owner 2026-12-12): hanya satu kelompok TINGKAT TERATAS yang terbuka sekaligus -- membuka satu menutup yang lain (beserta isinya);
   *  sub-kelompok di dalamnya tetap bebas dibuka bersamaan. Tidak diisi = semua kelompok bebas dibuka seperti biasa. */
  singleOpenTop?: boolean;
  /** Opsional (owner 2026-12-12): hanya perataan "rapi" tanpa efek lain milik `tidy` -- kolom pertama rata kiri, kolom terakhir rata kanan, kolom di antaranya
   *  rata tengah (judul dan isi; `align` kolom diabaikan). Saat dikelompokkan, teks baris di bawah kelompok mulai tepat di bawah nama kelompok
   *  induknya. Tidak diisi = `align` per kolom seperti biasa. */
  spreadAlign?: boolean;
  /** Opsional: kelompok bawaan saat tabel dibuka (label filter, urut per tingkat), mis. ["No. MRP", "Supplier"]. Favorit
   *  bawaan pengguna tetap didahulukan. Pengguna bisa melepasnya lewat keping Kelompok. */
  defaultGroupBy?: string[];
  /** Tempat rincian baris (`renderExpanded`) dibuka. Bawaan tabel modul internal = "panel" (panel samping kanan, gaya Odoo,
   *  owner 2026-11-16); "row" = baris yang melebar ke bawah seperti dulu. Portal vendor selalu "row". */
  expandIn?: "panel" | "row";
  /** Lebar maksimum panel samping (px). */
  panelWidth?: number;
  /** Opsional: dipanggil dengan baris yang lolos filter dan kotak cari setiap kali hasilnya berubah (mis. kartu angka yang
   *  mengikuti filter). Tidak diisi = tidak ada efek. */
  onFilteredRows?: (rows: T[]) => void;
  /** Opsional: pasang pilihan filter dari luar tabel (mis. kartu angka yang diklik). Setiap kali `nonce` berubah,
   *  pilihan filter tabel diganti dengan `filters` (kunci = label filter di `filterDefs`). Tidak diisi = tidak ada efek. */
  filterPreset?: { nonce: number; filters: Record<string, string[]> };
  /** Opsional: kolom pertama (firstColumnLabel) ikut bisa diurutkan lewat klik judulnya. Tidak diisi = tidak bisa diurutkan seperti biasa. */
  firstColumnSortValue?: (row: T) => string | number | null | undefined;
  /** Opsional: garis tabel penuh (garis tipis antar kolom dan antar baris) pada judul dan sel. Tidak diisi = hanya garis antar baris seperti biasa. */
  bordered?: boolean;
  /** Opsional (owner 2026-12-14, modul Produksi dan Paying Voucher): tabelnya menggulir SENDIRI setinggi sisa layar dengan judul kolom tetap di atas
   *  (tanpa garis tambahan). Selama kursor di atas tabel yang seluruhnya terlihat, halaman tidak ikut tergulir. Tidak diisi = perilaku biasa. */
  gridScroll?: boolean;
  /** Opsional (owner 2026-12-15, Paying Voucher): semua baris, termasuk baris kelompok, berlatar putih (tanpa abu per tingkat). Tidak diisi = perilaku biasa. */
  whiteRows?: boolean;
  /** Opsional (owner 2026-12-31, PO Approval Finance): pengganti keterangan "N baris" di samping nama kelompok. `level` = nama tingkat kelompoknya (mis. "Supplier").
   *  Mengembalikan null = tanpa keterangan. Tidak diisi = "N baris" seperti biasa. */
  groupCountText?: (rows: T[], level: string) => ReactNode;
  /** Opsional: rincian baris yang dibuka (renderExpanded) dibatasi selebar area tabel yang terlihat dan menempel di kiri saat tabel digeser ke samping, jadi tombol/kolom di
   *  kanan rincian tidak ikut terpotong ketika tabelnya sendiri lebih lebar dari layar. Tidak diisi = rincian selebar tabel seperti biasa. */
  fitExpanded?: boolean;
  /** Opsional: kotak cari ditaruh paling kanan di bar filter (filter dropdown di kiri, sesuai urutan `filterDefs`). Tidak diisi = kotak cari paling kiri seperti biasa. */
  searchRight?: boolean;
  /** Opsional: judul tabel di baris sendiri, sehingga kotak cari gaya Odoo mulai dari paling kiri sebaris dengan tombol `headerActions`. Tidak diisi = judul, kotak cari, dan tombol berbagi satu baris seperti biasa. */
  titleOwnRow?: boolean;
  /** Opsional -- di layar HP/tablet tegak (< 1024px) tiap baris jadi KARTU bertumpuk (label kolom di depan nilainya) alih-alih
   *  tabel yang digeser ke samping. Hanya dipakai halaman portal vendor; yang lain tidak berubah sama sekali. */
  mobileCards?: boolean;
  /** Opsional: judul dan isi sel tidak dibungkus ke baris kedua (satu baris per data, header dan nilai sejajar); kalau kolom terlalu banyak, tabel digeser ke samping.
   *  Baris rincian yang dibuka (renderExpanded) tidak terpengaruh. Tidak diisi = perilaku lama. */
  nowrap?: boolean;
  title: string;
  subtitle?: string;
  headerActions?: ReactNode;
  columns: ColumnDef<T>[];
  rows: T[];
  keyOf: (row: T) => string;
  filterDefs?: FilterDef<T>[];
  search?: SearchDef<T>;
  /** Item revisi 2026-09-15 (owner-reported: "input satu huruf, langsung terclose" di Master Data
   *  -- klik "Edit" baris X, ketik 1 karakter, baris X HILANG dari tampilan): root cause -- kalau
   *  ada `filterDefs`/`search` yang KEBETULAN sedang aktif & cocok dengan nilai LAMA baris itu
   *  (mis. filter "Kategori" di-set ke "WA MYNO" untuk MENEMUKAN baris itu, lalu baris itu di-Edit
   *  buat diperbaiki jadi "WANGKI MYNO") -- begitu user ketik 1 huruf, nilai baris berubah jadi
   *  TIDAK LAGI cocok filter yang MASIH aktif, `filtered` di bawah otomatis MEMBUANG baris itu dari
   *  tampilan -- bukan "tertutup", tapi literal ke-filter keluar SELAGI SEDANG diedit. Isi prop ini
   *  dengan `keyOf` baris yang SEDANG dalam mode edit (kalau ada) -- baris itu SELALU ikut tampil
   *  di `filtered`, TIDAK PERNAH ikut ke-filter keluar oleh filterDefs/search apa pun, SELAMA masih
   *  dalam mode edit. Opsional & backward-compatible -- pemakai DataTable yang tidak mengisi prop
   *  ini (SEMUA tabel lain, bukan Master Data yang punya gerbang Edit/Simpan) TIDAK berubah
   *  perilaku sama sekali. */
  alwaysShowKey?: string | null;
  emptyText?: string;
  firstColumnLabel: string;
  firstColumnRender: (row: T) => ReactNode;
  firstColumnAlign?: "left" | "right";
  rowClassName?: (row: T) => string | undefined;
  /** Opsional — kalau diisi (mis. "60vh"), body tabel jadi scroll SENDIRI (bukan ikut nge-scroll
   *  halaman utama) dengan header kolom yang tetap kelihatan (sticky) selagi di-scroll. Dipakai
   *  di halaman Master Data yang barisnya bisa ratusan (Harga Kain/Harga Kain PKS) — kalau tidak
   *  diisi, perilaku lama (tabel tumbuh mengikuti isi, ikut scroll halaman) TIDAK berubah sama
   *  sekali, supaya semua pemakai DataTable lain di app ini tidak kena efek samping. */
  bodyMaxHeight?: string;
  /** Opsional — kalau diisi, tiap baris jadi bisa diklik untuk expand/collapse 1 baris rincian
   *  di bawahnya (kolom chevron ditambah otomatis di ujung kanan) — pola yang sama dipakai di
   *  halaman MRP PPIC. Tidak diisi = tabel tetap seperti biasa, tidak ada perubahan sama sekali
   *  buat pemakai DataTable lain. */
  renderExpanded?: (row: T) => ReactNode;
  /** Kalau true, hanya satu baris yang bisa terbuka: membuka satu baris menutup yang lain. */
  singleExpand?: boolean;
  /** Opsional: klik baris memanggil fungsi ini (mis. membuka popup rincian) alih-alih membuka baris. Diabaikan kalau `renderExpanded` diisi. */
  onRowClick?: (row: T) => void;
  /** Opsional (B1, flow "auto-collapse setelah Bayar" di Finance/Payment) — ubah nilainya (mis.
   *  increment sebuah counter) dari luar untuk memaksa SELURUH baris yang sedang ter-expand
   *  tertutup lagi, tanpa mereset pilihan kolom (`visible`) atau filter (`filterValues`) apa pun.
   *  Tidak diisi = perilaku expand/collapse 100% seperti sebelumnya, tidak ada efek sama sekali —
   *  jangan pakai `key` di komponen ini buat maksud yang sama (itu me-remount seluruh state,
   *  termasuk kolom & filter). */
  collapseSignal?: number;
  /** Opsional: kunci penyimpanan pilihan kolom. Tidak diisi = alamat halaman + judul tabel, jadi semua tabel
   *  otomatis mengingat pilihan kolomnya tanpa menyentuh tiap pemakai. Isi sendiri hanya kalau dua tabel di satu
   *  halaman berjudul sama. */
  viewKey?: string;
  /** Opsional: jumlah baris per halaman. Tidak diisi = dibagi 50 baris per halaman HANYA kalau baris lebih dari
   *  100 (tabel kecil tidak berubah). `false` = jangan pernah dibagi. */
  pageSize?: number | false;
  /** Opsional (owner 2026-11-17): ganti tabel di bawah kotak cari dengan tampilan sendiri (mis. matriks gate). Kotak cari, filter, kelompok
   *  dan favorit tetap jalan; pemakai membaca baris yang lolos filter lewat `onFilteredRows`. */
  body?: ReactNode;
}) {
  // Pilihan kolom diingat per tabel di browser (owner 2026-11-16: field harus fleksibel, dan sebelumnya pilihan
  // hilang tiap halaman dibuka). Yang disimpan SELISIH dari bawaan (kolom yang sengaja ditampilkan / disembunyikan),
  // bukan daftar lengkap -- supaya kolom baru yang ditambahkan ke tabel di kemudian hari tetap ikut bawaannya.
  const pathname = usePathname();
  // Portal vendor produksi TIDAK ikut perilaku baru (keputusan owner: modul itu sudah dirapikan sendiri dan tidak
  // disentuh). Di sana tabel berperilaku persis seperti sebelum redesign: tanpa ingatan kolom, tanpa bagi halaman,
  // filter tetap pilihan tunggal.
  const modern = !pathname.startsWith("/vendor-maklon");
  // Satu baris per data (owner 2026-11-16: "tampilan buat fit 1 baris"): bawaan untuk tabel modul internal; `nowrap={false}` untuk mengembalikan pembungkusan.
  const nowrap = nowrapProp ?? modern;
  const viewId = viewKey ?? `${pathname}:${typeof title === "string" ? title : ""}`;
  const storageKey = modern ? "dt-kolom-v1:" + viewId : null;
  const favKey = modern ? "dt-favorit-v1:" + viewId : null;
  // useSyncExternalStore: render server memakai bawaan (null), klien membaca localStorage setelah hidrasi,
  // dan perubahan dari tab lain ikut terbaca.
  const colPrefsRaw = useSyncExternalStore(subscribeColPrefs, () => readColPrefsRaw(storageKey), () => null);
  // Portal vendor tidak punya penyimpanan (storageKey kosong): pilihan kolom disimpan di memori selama halaman terbuka, supaya menu Kolom tetap bekerja.
  const [memColPrefs, setMemColPrefs] = useState<ColPrefs>(NO_COL_PREFS);
  const colPrefs = useMemo(() => (storageKey ? parseColPrefs(colPrefsRaw) : memColPrefs), [storageKey, colPrefsRaw, memColPrefs]);
  const favsRaw = useSyncExternalStore(subscribeColPrefs, () => readColPrefsRaw(favKey), () => null);
  const favs = useMemo(() => parseFavs(favsRaw), [favsRaw]);
  function writeStore(key: string | null, value: unknown, empty: boolean) {
    if (!key) return;
    try {
      if (empty) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Penyimpanan penuh atau diblokir: pilihan tidak bisa diingat.
    }
    window.dispatchEvent(new Event(COL_PREFS_EVENT));
  }
  function saveColPrefs(next: ColPrefs) {
    if (!storageKey) {
      setMemColPrefs(next);
      return;
    }
    writeStore(storageKey, next, next.shown.length === 0 && next.hidden.length === 0 && next.order.length === 0);
  }
  function saveFavs(next: FavStore) {
    writeStore(favKey, next, next.items.length === 0);
  }
  const visible = new Set(columns.filter((c) => (c.default || colPrefs.shown.includes(c.key)) && !colPrefs.hidden.includes(c.key)).map((c) => c.key));
  const colPrefsActive = colPrefs.shown.length > 0 || colPrefs.hidden.length > 0 || colPrefs.order.length > 0;
  /** Urutan kolom pilihan pengguna; kolom yang belum punya urutan (mis. kolom baru) mengikuti urutan bawaannya di belakang. */
  function inUserOrder<C extends { key: string }>(list: C[]): C[] {
    if (colPrefs.order.length === 0) return list;
    const rank = (c: C, i: number) => {
      const at = colPrefs.order.indexOf(c.key);
      return at >= 0 ? at : colPrefs.order.length + i;
    };
    return list.map((c, i) => ({ c, r: rank(c, i) })).sort((a, b) => a.r - b.r).map((x) => x.c);
  }
  const [page, setPage] = useState(0);
  const [pageSizeChoice, setPageSizeChoice] = useState<number | null>(null);
  // Menu yang sedang terbuka: "kolom", "grup", "fav", atau "f:{label filter}". Satu saja pada satu waktu.
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  // Filter: beberapa nilai per filter (baris lolos kalau cocok SALAH SATU nilai). Dikunci dengan label filter supaya
  // tetap benar kalau daftar filter sebuah halaman berubah. Favorit bawaan (kalau ada) dipasang sekali saat tabel dibuka.
  const [filterSel, setFilterSel] = useState<Record<string, string[]>>(() => {
    if (openView?.filters && Object.keys(openView.filters).length > 0) return openView.filters;
    const f = parseFavs(readColPrefsRaw(typeof window === "undefined" ? null : favKey));
    return f.items.find((x) => x.name === f.def)?.filters ?? {};
  });
  // Kelompokkan bertingkat (owner 2026-11-16): urutan label = urutan tingkat, mis. ["No. MRP", "Vendor"].
  const [sort, setSort] = useState<{ key: string; dir: "asc" | "desc" } | null>(null);
  // Gabungan dengan main 2026-11-17: modul internal = semua kolom bisa diurutkan (kecuali Aksi Sysadmin); portal vendor = hanya kolom
  // yang diberi `sortValue` / `firstColumnSortValue` (perilaku tim IT), supaya tabel vendor tetap seperti sebelum redesign.
  const colSortable = (c: ColumnDef<T>) => !c.sysadmin && (modern || !!c.sortValue);
  const firstSortable = !!firstColumnLabel && (modern || !!firstColumnSortValue);
  const toggleSort = (key: string) =>
    setSort((p) => (!p || p.key !== key ? { key, dir: "asc" } : p.dir === "asc" ? { key, dir: "desc" } : null));
  const sortMark = (key: string) => (sort?.key === key ? <span className="ml-1 text-[9px]">{sort.dir === "asc" ? "▲" : "▼"}</span> : null);
  const [groupBy, setGroupBy] = useState<string[]>(() => {
    if (openView?.group?.length) return openView.group;
    const f = parseFavs(readColPrefsRaw(typeof window === "undefined" ? null : favKey));
    return f.items.find((x) => x.name === f.def)?.group ?? defaultGroupBy ?? [];
  });
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set());
  const [fullGroups, setFullGroups] = useState<Set<string>>(new Set());
  const [favName, setFavName] = useState("");
  // Buka/tutup bagian filter di panel: bawaan terbuka kalau ada nilai yang dicentang; klik judul selalu bisa membuka ATAU menutup (bug 2026-11-16:
  // bagian yang punya centang dulu tidak bisa diciutkan).
  const [openFilterSections, setOpenFilterSections] = useState<Map<string, boolean>>(new Map());
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(new Set());
  const panelMode = modern && !!renderExpanded && expandIn !== "row";
  const [panelKey, setPanelKey] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollW, setScrollW] = useState(0);
  useEffect(() => {
    const el = scrollRef.current;
    if (!fitExpanded || !el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setScrollW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [fitExpanded]);
  const prevCollapseSignal = useRef(collapseSignal);
  useEffect(() => {
    if (collapseSignal !== undefined && collapseSignal !== prevCollapseSignal.current) {
      prevCollapseSignal.current = collapseSignal;
      setExpandedKeys(new Set());
      setPanelKey(null);
    }
  }, [collapseSignal]);

  function toggleExpanded(key: string) {
    if (panelMode) {
      setPanelKey((prev) => (prev === key ? null : key));
      return;
    }
    setExpandedKeys((prev) => {
      if (singleExpand) return prev.has(key) ? new Set() : new Set([key]);
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function toggle(key: string) {
    const isDefault = columns.some((c) => c.key === key && c.default);
    const shown = colPrefs.shown.filter((k) => k !== key);
    const hidden = colPrefs.hidden.filter((k) => k !== key);
    if (visible.has(key)) {
      if (isDefault) hidden.push(key);
    } else if (!isDefault) shown.push(key);
    saveColPrefs({ shown, hidden, order: colPrefs.order });
  }
  function moveColumn(key: string, dir: -1 | 1) {
    const keys = inUserOrder(columns.filter((c) => !c.sysadmin)).map((c) => c.key);
    const at = keys.indexOf(key);
    const to = at + dir;
    if (at < 0 || to < 0 || to >= keys.length) return;
    [keys[at], keys[to]] = [keys[to], keys[at]];
    saveColPrefs({ ...colPrefs, order: keys });
  }

  // Pilihan filter dari luar (kartu angka): diterapkan sekali tiap `nonce` berganti, sesudah itu pengguna bebas mengubahnya.
  const [presetSeen, setPresetSeen] = useState<number | undefined>(filterPreset?.nonce); // nilai saat tabel dibuka tidak diterapkan ulang (favorit bawaan tetap berlaku)
  if (filterPreset && filterPreset.nonce !== presetSeen) {
    setPresetSeen(filterPreset.nonce);
    setFilterSel(filterPreset.filters);
    setPage(0);
  }

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const selOf = (f: FilterDef<T>) => filterSel[f.label] ?? [];
  const passes = (f: FilterDef<T>, r: T) => {
    const sel = selOf(f);
    return sel.length === 0 || sel.some((v) => f.test(r, v));
  };
  function setSel(label: string, values: string[]) {
    setFilterSel((prev) => ({ ...prev, [label]: values }));
    setPage(0);
  }
  const filteredRaw = rows.filter(
    (r) =>
      (alwaysShowKey != null && keyOf(r) === alwaysShowKey) ||
      ((filterDefs ?? []).every((f) => passes(f, r)) && (!search || !trimmedQuery || search.getText(r).toLowerCase().includes(trimmedQuery)))
  );
  // Urutan kolom (owner 2026-11-16): klik judul kolom = A-Z, klik lagi = Z-A, klik ketiga = urutan bawaan. Berlaku di dalam kelompok juga.
  const sortCol = sort ? (sort.key === "__first" ? null : columns.find((c) => c.key === sort.key)) : null;
  const sortGet = sort
    ? (r: T) => (sortCol ? (sortCol.sortValue ? sortCol.sortValue(r) : nodeText(sortCol.render(r))) : firstColumnSortValue ? firstColumnSortValue(r) : nodeText(firstColumnRender(r)))
    : null;
  const filtered = sortGet
    ? filteredRaw
        .map((r) => ({ r, k: sortKeyOf(sortGet(r)) }))
        .sort((x, y) => {
          const c = compareSortKeys(x.k, y.k);
          const emptyX = x.k.n == null && x.k.t === "";
          const emptyY = y.k.n == null && y.k.t === "";
          return emptyX || emptyY ? c : sort!.dir === "asc" ? c : -c;
        })
        .map((x) => x.r)
    : filteredRaw;
  const filteredSig = filtered.length + ":" + filtered.map(keyOf).join("|");
  const onFilteredRef = useRef(onFilteredRows);
  useEffect(() => {
    onFilteredRef.current = onFilteredRows;
  });
  useEffect(() => {
    onFilteredRef.current?.(filtered);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- cukup saat isi hasil filter berubah (bukan tiap render)
  }, [filteredSig]);
  // Filter saling memengaruhi (permintaan owner 2026-11-05): pilihan sebuah filter hanya memuat nilai yang MASIH ADA di baris yang lolos SEMUA filter lain
  // (dan kotak cari). Contoh: pilih MRP W39 -> filter Vendor hanya berisi vendor yang punya baris di W39. Pilihan yang sedang aktif selalu tetap tampil.
  // Tanpa filter lain/pencarian yang aktif, daftar pilihannya apa adanya seperti sebelumnya.
  const filterDefList = filterDefs ?? [];
  function optionsFor(i: number): string[] {
    const f = filterDefList[i];
    const othersActive = filterDefList.some((g, j) => j !== i && selOf(g).length > 0);
    if (!othersActive && !trimmedQuery) return f.options;
    const pool = rows.filter(
      (r) => filterDefList.every((g, j) => j === i || passes(g, r)) && (!search || !trimmedQuery || search.getText(r).toLowerCase().includes(trimmedQuery))
    );
    const mine = selOf(f);
    return f.options.filter((o) => mine.includes(o) || pool.some((r) => f.test(r, o)));
  }
  // Kelompokkan: memakai definisi filter yang sudah ada sebagai sumber kelompok (nilai kelompok sebuah baris = pilihan
  // filter pertama yang cocok), jadi semua tabel yang punya filter langsung bisa dikelompokkan tanpa diubah.
  const groupDefs = modern ? groupBy.map((g) => filterDefList.find((f) => f.label === g)).filter((f): f is FilterDef<T> => !!f) : [];
  type GroupNode = { name: string; path: string; rows: T[]; children: GroupNode[] };
  const buildGroups = (list: T[], level: number, parent: string): GroupNode[] => {
    const def = groupDefs[level];
    const map = new Map<string, T[]>();
    for (const r of list) {
      const name = def.options.find((o) => def.test(r, o)) ?? "Lainnya";
      const bucket = map.get(name);
      if (bucket) bucket.push(r);
      else map.set(name, [r]);
    }
    const order = [...def.options, "Lainnya"];
    return [...map.entries()]
      .sort((x, y) => order.indexOf(x[0]) - order.indexOf(y[0]))
      .map(([name, rowsIn]) => {
        const path = parent ? parent + " › " + name : name;
        return { name, path, rows: rowsIn, children: level + 1 < groupDefs.length ? buildGroups(rowsIn, level + 1, path) : [] };
      });
  };
  const groups = groupDefs.length > 0 ? buildGroups(filtered, 0, "") : null;
  function toggleGroupBy(label: string) {
    setGroupBy((prev) => (prev.includes(label) ? prev.filter((g) => g !== label) : [...prev, label]));
    setOpenGroups(new Set());
    setFullGroups(new Set());
  }
  const activeFilterCount = filterDefList.filter((f) => selOf(f).length > 0).length;
  function applyFavorite(fav: Favorite) {
    setFilterSel(fav.filters);
    setGroupBy(fav.group);
    setOpenGroups(new Set());
    setPage(0);
    saveColPrefs(fav.cols);
    setOpenMenu(null);
  }
  function saveFavorite() {
    const name = favName.trim();
    if (!name) return;
    const filters: Record<string, string[]> = {};
    for (const f of filterDefList) if (selOf(f).length > 0) filters[f.label] = selOf(f);
    const fav: Favorite = { name, filters, group: groupDefs.map((g) => g.label), cols: colPrefs };
    saveFavs({ items: [...favs.items.filter((x) => x.name !== name), fav], def: favs.def });
    setFavName("");
  }
  // Bagi halaman (owner 2026-11-16): tabel besar dulu dirender sekaligus (Master SKU 2.139 baris, Tracking Item 881,
  // Yield Alert 595 -- halaman setinggi 47.677 px). Ini HANYA membatasi baris yang digambar; `filtered` tetap utuh,
  // jadi hitungan, total, dan export pemakai tidak berubah.
  const AUTO_PAGE_MIN = 100;
  const effectivePageSize =
    pageSize === false || groups ? 0 : (pageSizeChoice ?? (typeof pageSize === "number" ? pageSize : modern && filtered.length > AUTO_PAGE_MIN ? 50 : 0));
  const pageCount = effectivePageSize > 0 ? Math.max(1, Math.ceil(filtered.length / effectivePageSize)) : 1;
  const currentPage = Math.min(page, pageCount - 1);
  let pageRows = effectivePageSize > 0 ? filtered.slice(currentPage * effectivePageSize, (currentPage + 1) * effectivePageSize) : filtered;
  // Baris yang wajib selalu terlihat tidak boleh tersembunyi di halaman lain.
  if (alwaysShowKey != null && effectivePageSize > 0 && !pageRows.some((r) => keyOf(r) === alwaysShowKey)) {
    const pinned = filtered.find((r) => keyOf(r) === alwaysShowKey);
    if (pinned) pageRows = [pinned, ...pageRows];
  }
  const showPager = pageSize !== false && !groups && (effectivePageSize > 0 || pageSizeChoice === 0) && filtered.length > 25;
  // gridScroll: tinggi tabel diukur dari posisinya di halaman (judul, tab, dan kartu di atasnya berbeda tiap halaman), supaya tepi bawah tabel pas di layar.
  useEffect(() => {
    const el = scrollRef.current;
    if (!gridScroll || !el || typeof ResizeObserver === "undefined") return;
    // Gulir halaman hanya ditahan kalau tabelnya bisa digulir DAN seluruhnya sedang terlihat; kalau belum (tabel kedua yang baru separuh
    // tampil), sesudah isi tabel mentok halaman lanjut bergulir. Tabel pendek selalu meneruskan gulir ke halaman.
    const tahan = () => {
      const r = el.getBoundingClientRect();
      const penuh = el.scrollHeight > el.clientHeight && r.top >= 0 && r.bottom <= window.innerHeight + 1;
      el.style.overscrollBehavior = penuh ? "contain" : "auto";
    };
    const fit = () => {
      const top = el.getBoundingClientRect().top + window.scrollY;
      const sisa = window.innerHeight - top - (showPager ? 68 : 24);
      // Tabel yang letaknya jauh di bawah (mis. tabel kedua di satu halaman) memakai sebagian besar tinggi layar.
      el.style.maxHeight = Math.max(360, sisa >= 360 ? sisa : Math.round(window.innerHeight * 0.65)) + "px";
      tahan();
    };
    fit();
    window.addEventListener("scroll", tahan, { passive: true });
    const ro = new ResizeObserver(fit);
    ro.observe(document.body);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    window.addEventListener("resize", fit);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", fit);
      window.removeEventListener("scroll", tahan);
    };
  }, [gridScroll, showPager]);
  const headBorder = bordered ? "border border-[#CBD5E1] " : "";
  const cellBorder = bordered ? "border border-[#DDE3EA] " : "";
  const stickyHead = !!bodyMaxHeight || gridScroll;
  // Garis bawah judul kolom digambar sebagai bayangan: pada tabel `border-collapse`, garis biasa tertinggal saat judul menempel di atas.
  // Garis biasa di baris judul tidak dipasang pada `gridScroll`, supaya tidak jadi dua garis.
  const headLine = gridScroll ? "shadow-[inset_0_-2px_0_var(--accent-blue)] " : "";
  const sysadminMode = useSysadminMode();
  const visibleColumns = [...inUserOrder(columns.filter((c) => !c.sysadmin && visible.has(c.key))), ...(sysadminMode ? columns.filter((c) => c.sysadmin) : [])];
  const fullSpan = visibleColumns.length + 1 + (renderExpanded || onRowClick ? 1 : 0);
  const hasAggregate = visibleColumns.some((c) => c.aggregate);
  const alignOf = (c: ColumnDef<T>, i: number) => (!(tidy || spreadAlign) ? c.align : i === visibleColumns.length - 1 ? "right" : "center");
  // Mode rapi: teks baris di bawah kelompok mulai tepat di bawah nama kelompok induknya (20 px tepi + 18 px per tingkat + 22 px ikon panah).
  const leafIndent = (tidy || spreadAlign) && groupDefs.length > 0 ? 20 + (groupDefs.length - 1) * 18 + 22 : undefined;
  // Mode rapi: latar per tingkat (kelompok teratas putih, tiap tingkat di bawahnya sedikit lebih abu).
  const levelBg = (level: number) => (whiteRows ? "bg-white" : ["bg-white", "bg-[#F7F9FB]", "bg-[#F2F4F7]"][Math.min(level, 2)]);
  // Mode rapi: membuka satu kelompok menutup kelompok lain; induknya tetap terbuka.
  const toggleGroup = (path: string) =>
    setOpenGroups((prev) => {
      if (!tidy) {
        if (singleOpenTop && !path.includes(" › ") && !prev.has(path)) return new Set([path]);
        return toggleIn(prev, path);
      }
      const parents = [...prev].filter((p) => path.startsWith(p + " › "));
      return new Set(prev.has(path) ? parents : [...parents, path]);
    });
  type Item = { kind: "row"; row: T } | { kind: "group"; name: string; path: string; depth: number; count: number; open: boolean; rows: T[] } | { kind: "more"; path: string; rest: number };
  const flatten = (nodes: GroupNode[], depth: number): Item[] =>
    nodes.flatMap((g): Item[] => {
      const open = openGroups.has(g.path);
      const head: Item = { kind: "group", name: g.name, path: g.path, depth, count: g.rows.length, open, rows: g.rows };
      if (!open) return [head];
      if (g.children.length > 0) return [head, ...flatten(g.children, depth + 1)];
      const shown = fullGroups.has(g.path) ? g.rows : g.rows.slice(0, GROUP_PREVIEW);
      const body: Item[] = shown.map((row) => ({ kind: "row", row }));
      return g.rows.length > shown.length ? [head, ...body, { kind: "more", path: g.path, rest: g.rows.length - shown.length }] : [head, ...body];
    });
  const displayItems: Item[] = groups
    ? flatten(groups, 0)
    : pageRows.map((row) => ({ kind: "row", row }));
  const toggleIn = (set: Set<string>, name: string) => {
    const next = new Set(set);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    return next;
  };
  const menuBtn = "rounded-md border border-[#CBD5DF] px-2.5 py-[6px] font-sans text-[11.5px] font-semibold text-action-primary";
  const menuBox = "absolute z-30 max-h-72 overflow-y-auto rounded-md border border-border-subtle bg-surface-card p-2 shadow-[0_8px_20px_rgba(11,19,27,.15)]";
  const menuItem = "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left font-sans text-xs text-[#31414F] hover:bg-[#F7F9FB]";

  // Kotak cari gaya Odoo (owner 2026-11-16: "filter pindahkan di samping tabel"): satu baris dengan judul tabel.
  const odooSearch =
    modern && ((filterDefs && filterDefs.length > 0) || search) ? (
      <>
      {/* Kotak cari gaya Odoo (owner 2026-11-16): filter dan kelompok tampil sebagai keping di dalam kotak; tombol panah membuka
          panel Filter / Kelompokkan / Favorit. Mengetik = cari langsung; saran di bawahnya menambahkan filter. Backspace di kotak
          kosong menghapus keping terakhir. */}
      <div className="relative min-w-[260px] flex-1 basis-[340px] max-md:order-last max-md:basis-full">
        <div className="flex min-h-[34px] flex-wrap items-center gap-1 rounded-md border border-border-subtle bg-white py-1 pl-2 pr-1 focus-within:border-accent-blue">
          <Search className="h-3.5 w-3.5 flex-none text-text-muted" />
          {filterDefList
            .filter((f) => selOf(f).length > 0)
            .map((f) => (
              <span key={f.label} className="inline-flex max-w-full items-center overflow-hidden rounded border border-[#C9D6EA] bg-info-bg font-sans text-[11px] text-info-fg">
                <span className="flex-none bg-[#DCE7F8] px-1.5 py-[2px] font-semibold">{f.label}</span>
                <span className="truncate px-1.5 py-[2px]">{selOf(f).join(" atau ")}</span>
                <button type="button" aria-label={`Hapus filter ${f.label}`} onClick={() => setSel(f.label, [])} className="flex-none px-1 py-[2px] hover:bg-[#DCE7F8]">
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          {groupDefs.length > 0 && (
            <span className="inline-flex items-center overflow-hidden rounded border border-[#D9CFF3] bg-accent-purple-bg font-sans text-[11px] text-accent-purple">
              <span className="flex-none bg-[#E6DDFA] px-1.5 py-[2px] font-semibold">Kelompok</span>
              <span className="px-1.5 py-[2px]">{groupDefs.map((g) => g.label).join(" › ")}</span>
              <button type="button" aria-label="Hapus kelompok" onClick={() => setGroupBy([])} className="flex-none px-1 py-[2px] hover:bg-[#E6DDFA]">
                <X className="h-3 w-3" />
              </button>
            </span>
          )}
          <input
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setPage(0);
              setOpenMenu(e.target.value.trim() ? "saran" : null);
            }}
            onFocus={() => {
              if (searchQuery.trim()) setOpenMenu("saran");
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") setOpenMenu(null);
              if (e.key === "Enter") setOpenMenu(null);
              if (e.key === "Backspace" && !searchQuery) {
                if (groupDefs.length > 0) setGroupBy((prev) => prev.slice(0, -1));
                else {
                  const last = [...filterDefList].reverse().find((f) => selOf(f).length > 0);
                  if (last) setSel(last.label, []);
                }
              }
            }}
            placeholder={search?.placeholder ?? "Cari…"}
            aria-label="Cari"
            className="relative z-30 min-w-[120px] flex-1 bg-transparent px-1 py-[3px] font-sans text-[12px] text-[#31414F] outline-none"
          />
          {(
            <button
              type="button"
              onClick={() => setOpenMenu(openMenu === "panel" ? null : "panel")}
              aria-label="Filter, kelompok, dan favorit"
              aria-expanded={openMenu === "panel"}
              className={"relative z-30 flex h-[26px] w-[28px] flex-none items-center justify-center rounded border-l border-border-subtle text-text-muted hover:bg-[#F1F4F8]" + (openMenu === "panel" ? " bg-[#F1F4F8] text-text-primary" : "")}
            >
              <ChevronDown className="h-4 w-4" />
            </button>
          )}
        </div>

        {openMenu === "saran" && searchQuery.trim() && (
          <div className={menuBox + " left-0 top-[calc(100%+4px)] w-full max-w-[520px]"}>
            <button className={menuItem} onClick={() => setOpenMenu(null)}>
              <Search className="h-3.5 w-3.5 flex-none text-text-muted" />
              <span>
                Cari semua kolom: <span className="font-semibold">{searchQuery.trim()}</span>
              </span>
            </button>
            {filterDefList.flatMap((f, i) =>
              optionsFor(i)
                .filter((o) => o.toLowerCase().includes(trimmedQuery) && !selOf(f).includes(o))
                .slice(0, 4)
                .map((o) => (
                  <button
                    key={f.label + "|" + o}
                    className={menuItem}
                    onClick={() => {
                      setSel(f.label, [...selOf(f), o]);
                      setSearchQuery("");
                      setOpenMenu(null);
                    }}
                  >
                    <span className="w-[120px] flex-none truncate text-text-muted">Filter {f.label}</span>
                    <span className="truncate font-semibold">{o}</span>
                  </button>
                ))
            )}
          </div>
        )}

        {openMenu === "panel" && (
          <div className="absolute left-0 top-[calc(100%+4px)] z-30 grid max-h-[70vh] w-[min(760px,calc(100vw-48px))] grid-cols-3 gap-0 overflow-y-auto rounded-md border border-border-subtle bg-surface-card shadow-[0_12px_28px_rgba(11,19,27,.18)] max-md:grid-cols-1">
            <div className="border-r border-border-subtle p-3 max-md:border-b max-md:border-r-0">
              <div className="mb-1.5 flex items-center gap-1.5 font-sans text-[12px] font-semibold text-text-primary">
                <Filter className="h-3.5 w-3.5 text-accent-purple" /> Filter
              </div>
              {filterDefList.length === 0 && <div className="px-2 py-1 font-sans text-xs text-text-muted">Tabel ini tidak punya filter.</div>}
              {filterDefList.map((f, i) => {
                const sel = selOf(f);
                const isOpen = openFilterSections.get(f.label) ?? sel.length > 0;
                const opts = optionsFor(i);
                return (
                  <div key={f.label} className="border-b border-[#F1F4F7] last:border-b-0">
                    <button className={menuItem + " font-medium"} onClick={() => setOpenFilterSections(new Map(openFilterSections).set(f.label, !isOpen))}>
                      {isOpen ? <ChevronDown className="h-3 w-3 flex-none" /> : <ChevronRight className="h-3 w-3 flex-none" />}
                      <span className="flex-1 truncate">{f.label}</span>
                      {sel.length > 0 && <span className="rounded bg-info-bg px-1.5 text-[10px] font-semibold text-info-fg">{sel.length}</span>}
                    </button>
                    {isOpen && (
                      <div className="max-h-48 overflow-y-auto pb-1 pl-4">
                        {opts.map((o) => (
                          <label key={o} className={menuItem + " cursor-pointer py-1"}>
                            <input
                              type="checkbox"
                              checked={sel.includes(o)}
                              onChange={() => setSel(f.label, sel.includes(o) ? sel.filter((v) => v !== o) : [...sel, o])}
                              className="h-3.5 w-3.5 flex-none accent-accent-blue"
                            />
                            <span className="truncate">{o}</span>
                          </label>
                        ))}
                        {opts.length === 0 && <div className="px-2 py-1 font-sans text-xs text-text-muted">Tidak ada pilihan.</div>}
                      </div>
                    )}
                  </div>
                );
              })}
              {activeFilterCount > 0 && (
                <button className={menuItem + " mt-1 font-semibold text-action-primary"} onClick={() => { setFilterSel({}); setPage(0); }}>
                  Hapus semua filter
                </button>
              )}
            </div>
            <div className="border-r border-border-subtle p-3 max-md:border-b max-md:border-r-0">
              <div className="mb-1.5 flex items-center gap-1.5 font-sans text-[12px] font-semibold text-text-primary">
                <Layers className="h-3.5 w-3.5 text-accent-teal" /> Kelompokkan
              </div>
              {filterDefList.length === 0 && <div className="px-2 py-1 font-sans text-xs text-text-muted">Tidak ada kolom untuk dikelompokkan.</div>}
              {filterDefList.map((f) => {
                const level = groupBy.indexOf(f.label);
                return (
                  <button key={f.label} className={menuItem + (level >= 0 ? " bg-info-bg font-semibold text-action-primary" : "")} onClick={() => toggleGroupBy(f.label)}>
                    {level >= 0 ? (
                      <span className="flex h-4 w-4 flex-none items-center justify-center rounded-full bg-action-primary font-mono text-[9.5px] text-white">{level + 1}</span>
                    ) : (
                      <span className="w-4 flex-none" />
                    )}
                    {f.label}
                  </button>
                );
              })}
              {groupBy.length > 0 && (
                <div className="mt-1 px-2 font-sans text-[10.5px] leading-snug text-text-muted">Nomor = tingkat kelompok. Klik lagi untuk melepas.</div>
              )}
            </div>
            <div className="p-3">
              <div className="mb-1.5 flex items-center gap-1.5 font-sans text-[12px] font-semibold text-text-primary">
                <Star className="h-3.5 w-3.5 text-accent-orange" /> Favorit
              </div>
              {favs.items.length === 0 && <div className="px-2 py-1 font-sans text-xs leading-snug text-text-muted">Belum ada. Atur filter, kelompok, dan kolom, lalu simpan di bawah.</div>}
              {favs.items.map((f) => (
                <div key={f.name} className="group flex items-center gap-0.5">
                  <button className={menuItem + " min-w-0 flex-1"} onClick={() => applyFavorite(f)}>
                    <span className="truncate">{f.name}</span>
                    {favs.def === f.name && <span className="flex-none rounded bg-info-bg px-1.5 py-px text-[10px] font-semibold text-info-fg">bawaan</span>}
                  </button>
                  <button
                    className="flex-none rounded px-1 py-1 text-text-muted hover:bg-[#F7F9FB] hover:text-accent-orange"
                    title={favs.def === f.name ? "Jangan pakai sebagai bawaan" : "Pakai setiap kali tabel ini dibuka"}
                    aria-label={favs.def === f.name ? `Lepas ${f.name} sebagai bawaan` : `Jadikan ${f.name} bawaan`}
                    onClick={() => saveFavs({ items: favs.items, def: favs.def === f.name ? null : f.name })}
                  >
                    <Star className={"h-3.5 w-3.5" + (favs.def === f.name ? " fill-accent-orange text-accent-orange" : "")} />
                  </button>
                  <button
                    className="flex-none rounded px-1 py-1 text-text-muted hover:bg-[#F7F9FB] hover:text-danger-fg"
                    aria-label={`Hapus favorit ${f.name}`}
                    onClick={() => saveFavs({ items: favs.items.filter((x) => x.name !== f.name), def: favs.def === f.name ? null : favs.def })}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
              <div className="mt-2 flex gap-1 border-t border-border-subtle pt-2">
                <input
                  value={favName}
                  onChange={(e) => setFavName(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") saveFavorite(); }}
                  placeholder="Simpan susunan ini sebagai…"
                  aria-label="Nama favorit"
                  maxLength={40}
                  className="min-w-0 flex-1 rounded-md border border-border-subtle bg-white px-2 py-[5px] font-sans text-xs text-[#31414F]"
                />
                <button onClick={saveFavorite} disabled={!favName.trim()} className="flex-none rounded-md bg-action-primary px-2.5 py-[5px] font-sans text-xs font-semibold text-white disabled:opacity-40">
                  Simpan
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
      {!tidy && (
        <span className="flex-none font-sans text-[11.5px] text-text-muted">
          {activeFilterCount > 0 || trimmedQuery ? `${filtered.length} dari ${rows.length} baris` : `${rows.length} baris`}
        </span>
      )}
      </>
    ) : null;

  // Kartu tabel tanpa overflow-hidden: panel Filter / Kelompokkan / Favorit dari kotak cari harus bisa melewati tepi kartu (bug 2026-11-16:
  // terpotong saat tabel hanya berisi satu-dua baris). Sudut tabel dipotong oleh pembungkus gulir di bawah.
  return (
    <div className={(mobileCards ? "overflow-hidden " : "") + "rounded-lg border border-border-subtle bg-surface-card" + (mobileCards ? " m-cards" : "")}>
      <div className="dt-head flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border-subtle px-5 py-3">
        <div className={titleOwnRow ? "basis-full" : "flex-none"}>
          <span className="font-sans text-[13px] font-semibold text-text-primary">{title}</span>
          {subtitle && <div className="mt-0.5 font-sans text-[10.5px] font-medium text-text-muted">{subtitle}</div>}
        </div>
        {odooSearch}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {headerActions}
          {/* Lapisan penutup: klik di luar menu menutupnya. */}
          {openMenu && <div className="fixed inset-0 z-20" onClick={() => setOpenMenu(null)} />}
          <div className="relative">
            <button onClick={() => setOpenMenu(openMenu === "kolom" ? null : "kolom")} className={menuBtn}>
              ⊞ Kolom
            </button>
            {openMenu === "kolom" && (
              <div className={menuBox + " right-0 top-[110%] w-64"}>
                {inUserOrder(columns.filter((c) => !c.sysadmin)).map((c, i, list) => (
                  <div key={c.key} className="flex items-center rounded hover:bg-[#F7F9FB]">
                    <label className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 font-sans text-xs text-[#31414F]">
                      <input type="checkbox" checked={visible.has(c.key)} onChange={() => toggle(c.key)} className="h-3.5 w-3.5 flex-none accent-accent-blue" />
                      <span className="truncate">{c.label}</span>
                    </label>
                    {modern && (
                      <>
                        <button disabled={i === 0} onClick={() => moveColumn(c.key, -1)} aria-label={`Naikkan kolom ${c.label}`} className="flex-none px-1.5 py-1 text-xs text-text-muted disabled:opacity-25">
                          ▲
                        </button>
                        <button disabled={i === list.length - 1} onClick={() => moveColumn(c.key, 1)} aria-label={`Turunkan kolom ${c.label}`} className="flex-none px-1.5 py-1 text-xs text-text-muted disabled:opacity-25">
                          ▼
                        </button>
                      </>
                    )}
                  </div>
                ))}
                {colPrefsActive && (
                  <button onClick={() => saveColPrefs(NO_COL_PREFS)} className="mt-1 w-full rounded border-t border-border-subtle px-2 py-1.5 text-left font-sans text-xs font-semibold text-action-primary hover:bg-[#F7F9FB]">
                    Kembalikan kolom bawaan
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {!modern && ((filterDefs && filterDefs.length > 0) || search) && (
        <div className="dt-filters flex flex-wrap items-center gap-2 border-b border-border-subtle bg-[#FAFBFC] px-5 py-2.5 max-md:flex-col max-md:items-stretch max-md:px-4">
          {search && (
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={search.placeholder ?? "Cari…"}
              className={(searchRight ? "order-last ml-auto max-md:order-none max-md:ml-0 " : "") + "w-[220px] max-w-full rounded-md max-md:w-full border border-border-subtle bg-white px-2.5 py-[6px] font-sans text-[11.5px] font-medium text-[#31414F]"}
            />
          )}
          {!modern &&
            filterDefs?.map((f, i) => (
              <select
                key={f.label}
                value={selOf(f)[0] ?? ""}
                onChange={(e) => setSel(f.label, e.target.value ? [e.target.value] : [])}
                className="max-w-full rounded-md border border-border-subtle bg-white px-2.5 py-[6px] max-md:w-full font-sans text-[11.5px] font-medium text-[#31414F]"
              >
                <option value="">{f.label}: Semua</option>
                {optionsFor(i).map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
            ))}
        </div>
      )}

      {body !== undefined ? (
        body
      ) : (
        <>
      <div ref={scrollRef} className={"overflow-x-auto rounded-b-lg" + (stickyHead ? " overflow-y-auto" : "")} style={bodyMaxHeight ? { maxHeight: bodyMaxHeight } : undefined}>
        <table className="erp-data-table w-full border-collapse">
          <thead className={stickyHead ? "sticky top-0 z-10" : undefined}>
            <tr className={(gridScroll ? "" : "border-b-2 border-accent-blue ") + "bg-info-bg font-sans text-[10.5px] font-medium uppercase tracking-wider text-info-fg"}>
              <th
                onClick={firstSortable ? () => toggleSort("__first") : undefined}
                title={firstSortable ? "Klik untuk mengurutkan" : undefined}
                className={"select-none px-5 py-[9px] " + headLine + headBorder + (firstSortable ? "cursor-pointer hover:text-text-primary " : "") + (nowrap ? "whitespace-nowrap " : "") + (firstColumnAlign === "right" ? "text-right" : "text-left")}
              >
                {firstColumnLabel}
                {sortMark("__first")}
              </th>
              {visibleColumns.map((c, ci) => (
                <th
                  key={c.key}
                  onClick={colSortable(c) ? () => toggleSort(c.key) : undefined}
                  title={colSortable(c) ? "Klik untuk mengurutkan" : undefined}
                  className={"select-none " + headLine + headBorder + (colSortable(c) ? "cursor-pointer hover:text-text-primary " : "") + (nowrap ? "px-2.5 " : "px-3 ") + "py-[9px] " + (nowrap ? "whitespace-nowrap " : "") + alignClass(alignOf(c, ci)) + " " + (c.sysadmin ? "border-l-2 border-accent-purple bg-accent-purple-bg text-accent-purple" : "")}
                  style={c.width ? { width: c.width } : undefined}
                >
                  {c.label}
                  {sortMark(c.key)}
                  {c.info && (
                    <span onClick={(e) => e.stopPropagation()}>
                      <InfoPopover title={c.info.title}>{c.info.body}</InfoPopover>
                    </span>
                  )}
                </th>
              ))}
              {(renderExpanded || onRowClick) && <th className={"w-8 px-3 py-[9px] " + headLine + headBorder} />}
            </tr>
          </thead>
          <tbody>
            {displayItems.map((item) => {
              if (item.kind === "group")
                return (
                  <tr
                    key={"g:" + item.path}
                    className={"cursor-pointer border-b border-[#E3E8EE] font-sans text-xs font-semibold text-text-primary hover:bg-[#EDF1F5] " + (tidy ? levelBg(item.depth) : whiteRows ? "bg-white" : item.depth === 0 ? "bg-[#F4F6F9]" : "bg-[#F9FAFC]")}
                    onClick={() => toggleGroup(item.path)}
                  >
                    {/* Baris kelompok: nama + jumlah baris di kolom pertama, lalu total / nilai yang sama per kolom (aggregate). */}
                    <td colSpan={hasAggregate ? 1 : fullSpan} className="whitespace-nowrap py-[9px] pr-3" style={{ paddingLeft: 20 + item.depth * 18 }}>
                      <span className="inline-flex items-center gap-2">
                        {item.open ? <ChevronDown className="h-3.5 w-3.5 flex-none" /> : <ChevronRight className="h-3.5 w-3.5 flex-none" />}
                        {item.name}
                        {!tidy && <span className="font-medium text-text-muted">{groupCountText ? groupCountText(item.rows, groupDefs[item.depth]?.label ?? "") : `${item.count} baris`}</span>}
                      </span>
                    </td>
                    {hasAggregate && visibleColumns.map((c, ci) => (
                      <td key={c.key} className={(nowrap ? "px-2.5 " : "px-3 ") + "py-[9px] " + (nowrap ? "whitespace-nowrap " : "") + alignClass(alignOf(c, ci)) + (!tidy && (c.align === "right" || c.align === "center") ? " font-mono" : "")}>
                        {c.aggregate ? c.aggregate(item.rows) : null}
                      </td>
                    ))}
                    {hasAggregate && (renderExpanded || onRowClick) && <td />}
                  </tr>
                );
              if (item.kind === "more")
                return (
                  <tr key={"m:" + item.path} className="border-b border-[#F1F4F7]">
                    <td colSpan={fullSpan} className="px-5 py-2">
                      <button className="font-sans text-xs font-semibold text-action-primary" onClick={() => setFullGroups(toggleIn(fullGroups, item.path))}>
                        Tampilkan {item.rest} baris lainnya di {item.path}
                      </button>
                    </td>
                  </tr>
                );
              const r = item.row;
              const key = keyOf(r);
              const isExpanded = renderExpanded ? (panelMode ? panelKey === key : expandedKeys.has(key)) : false;
              return (
                <Fragment key={key}>
                  <tr
                    className={
                      "border-b font-sans text-xs last:border-b-0 " +
                      (tidy ? "border-[#E3E8EE] text-text-primary " : "border-[#F1F4F7] text-[#31414F] ") +
                      (renderExpanded || onRowClick ? "cursor-pointer " + (tidy ? "hover:bg-[#EDF1F5] " : "hover:bg-[#FAFBFC] ") : "") +
                      (panelMode && isExpanded ? "bg-info-bg " : tidy && groupDefs.length > 0 ? levelBg(groupDefs.length) + " " : "") +
                      (rowClassName?.(r) ?? "")
                    }
                    onClick={renderExpanded ? () => toggleExpanded(key) : onRowClick ? () => onRowClick(r) : undefined}
                  >
                    <td className={"px-5 py-[11px] " + cellBorder + (nowrap ? "whitespace-nowrap " : "") + (firstColumnAlign === "right" ? "text-right" : "text-left")} style={leafIndent ? { paddingLeft: leafIndent } : undefined}>{firstColumnRender(r)}</td>
                    {visibleColumns.map((c, ci) => (
                      <td key={c.key} data-label={c.label} onClick={c.sysadmin ? (e) => e.stopPropagation() : undefined} className={(nowrap ? "px-2.5 " : "px-3 ") + "py-[11px] " + cellBorder + (nowrap ? "whitespace-nowrap " : "") + alignClass(alignOf(c, ci)) + " " + (c.sysadmin ? "border-l-2 border-accent-purple/40 bg-accent-purple-bg" : "")}>
                        {c.render(r)}
                      </td>
                    ))}
                    {!renderExpanded && onRowClick && (
                      <td data-chevron className="px-3 py-[11px]">
                        <ChevronRight className="h-3.5 w-3.5 flex-none text-text-muted" />
                      </td>
                    )}
                    {renderExpanded && (
                      <td data-chevron className={"px-3 py-[11px]" + " " + cellBorder}>
                        {isExpanded && !panelMode ? (
                          <ChevronDown className="h-3.5 w-3.5 flex-none text-text-muted" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5 flex-none text-text-muted" />
                        )}
                      </td>
                    )}
                  </tr>
                  {renderExpanded && isExpanded && !panelMode && (
                    <tr className="border-b border-[#F1F4F7] last:border-b-0">
                      <td colSpan={visibleColumns.length + 2} className="bg-[#FAFBFC] px-5 py-4">
                        {fitExpanded && scrollW > 0 ? (
                          <div className="sticky left-5" style={{ width: Math.max(scrollW - 40, 320) }}>
                            {renderExpanded(r)}
                          </div>
                        ) : (
                          renderExpanded(r)
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            {filtered.length === 0 && (
              <tr>
                <td colSpan={visibleColumns.length + 1 + (renderExpanded || onRowClick ? 1 : 0)} className="px-5 py-6 text-center font-sans text-xs text-text-muted">
                  {emptyText}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {showPager && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle bg-[#FAFBFC] px-5 py-2 font-sans text-[11.5px] text-text-muted max-md:px-4">
          <span>
            {effectivePageSize > 0
              ? `${currentPage * effectivePageSize + 1}–${Math.min((currentPage + 1) * effectivePageSize, filtered.length)} dari ${filtered.length} baris`
              : `${filtered.length} baris`}
          </span>
          <div className="flex items-center gap-2">
            <select
              aria-label="Baris per halaman"
              value={effectivePageSize}
              onChange={(e) => {
                setPageSizeChoice(Number(e.target.value));
                setPage(0);
              }}
              className="rounded-md border border-border-subtle bg-white px-2 py-[5px] font-sans text-[11.5px] font-medium text-[#31414F]"
            >
              {[25, 50, 100].map((n) => (
                <option key={n} value={n}>
                  {n} per halaman
                </option>
              ))}
              <option value={0}>Semua</option>
            </select>
            {effectivePageSize > 0 && (
              <>
                <button type="button" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)} className="rounded-md border border-border-subtle bg-white px-2.5 py-[5px] font-semibold text-[#31414F] disabled:opacity-40">
                  Sebelumnya
                </button>
                <span>
                  {currentPage + 1} / {pageCount}
                </span>
                <button type="button" disabled={currentPage >= pageCount - 1} onClick={() => setPage(currentPage + 1)} className="rounded-md border border-border-subtle bg-white px-2.5 py-[5px] font-semibold text-[#31414F] disabled:opacity-40">
                  Berikutnya
                </button>
              </>
            )}
          </div>
        </div>
      )}
        </>
      )}
      {panelMode && renderExpanded && (() => {
        const row = panelKey ? rows.find((x) => keyOf(x) === panelKey) : undefined;
        return (
          <SidePanel open={!!row} onClose={() => setPanelKey(null)} title={row ? firstColumnRender(row) : ""} subtitle={title} width={panelWidth ?? 1040}>
            {row && renderExpanded(row)}
          </SidePanel>
        );
      })()}
    </div>
  );
}
