// Perubahan MRP yang sudah berjalan (owner 2026-12-08): PPIC mengajukan sendiri, SCM02 menyetujui, perubahan dicatat dari-apa-ke-apa.
// Modul ini MURNI (tanpa database/jaringan) supaya aturannya mudah diuji: tipe, pemeriksaan, hitungan pemecahan baris aduan, dan teks ringkasan.
// Penulisan ke database ada di lib/mrp/actions.ts (bagian "Perubahan MRP berjalan").
import type { AduanPolaRow, LenganGroup, MaterialRow, SizeQty } from "./types";

export type MrpChangeJenis = "TAMBAH_WARNA" | "UBAH_RASIO";
/** DRAFT = baru dibuat, lampiran sedang diunggah; WAITING_SCM = menunggu SCM02; APPROVED/REJECTED = sudah diputuskan; WITHDRAWN = ditarik PPIC. */
export type MrpChangeStatus = "DRAFT" | "WAITING_SCM" | "APPROVED" | "REJECTED" | "WITHDRAWN";
export type MrpChangeFileKind = "INVOICE" | "BUKTI_BAYAR" | "KONFIRMASI";

export const MRP_CHANGE_OPEN_STATUSES: MrpChangeStatus[] = ["DRAFT", "WAITING_SCM"];

export type AddColorInput = {
  warna: string;
  lengan: string;
  /** Supplier material (dari Procurement). Kosong = warna hanya masuk MRP, lalu mengikuti alur PO biasa. */
  supplier: string | null;
  /** Entitas (dari FAT). Wajib bila sudah dibayar; kosong untuk warna yang entitasnya belum dipilih Finance. */
  entitas: string | null;
  sudahDibayar: boolean;
};

export type AddColorsPayload = {
  jenis: "TAMBAH_WARNA";
  kategori: string;
  qty: number;
  groups: LenganGroup[];
  aduanRows: AduanPolaRow[];
  materialRows: MaterialRow[];
  /** Revisi owner 2026-12-10: PPIC hanya mengunggah form, jadi permintaan baru mengirim daftar kosong. Isi hanya ada di permintaan lama
   *  (supplier/entitas dipilih PPIC, warna disematkan ke PO yang ada). */
  colors: AddColorInput[];
  /** Permintaan lama saja: bila ada warna yang sudah dibayar. */
  bayar?: { tanggal: string; nominal: number; catatan?: string };
  /** Revisi owner 2026-12-10: true = tambahan SUDAH dibayar ke supplier. Tanpa persetujuan SCM02; langsung masuk MRP lalu Procurement mencatat
   *  PO baru (supplier + entitas), PV, dan bukti bayar di Paying Voucher. false/kosong = belum dibayar: menunggu SCM02, lalu alur PO biasa. */
  sudahDibayar?: boolean;
};

export type RasioRowChange = {
  aduanRowId: string;
  /** Jumlah roll (dari yang belum di-resting) yang memakai rasio baru. */
  rolls: number;
  /** Roll yang menurut vendor sudah di-resting di lapangan tetapi belum tercatat di ERP: tidak boleh ikut diubah. */
  lapangan: number;
  /** Rasio baru: pcs per roll untuk tiap size. */
  sizes: { size: string; perRoll: number }[];
  /** Lengan tujuan kalau roll ini pindah lengan (PENDEK <-> PANJANG). Kosong atau sama dengan lengan baris = lengan tidak berubah. */
  lengan?: string;
};

/** Lengan tujuan satu baris: lengan barunya kalau diisi, kalau tidak lengan barisnya sendiri. */
export const rasioTargetLengan = (st: { lengan: string }, change: { lengan?: string }): string => String(change.lengan || st.lengan).trim().toUpperCase();

const sameKey = (a: string, b: string): boolean => a.trim().toUpperCase() === b.trim().toUpperCase();

/** Pemeriksa "warna ini punya grup di lengan itu" dari daftar grup MRP. */
export function rasioHasGroup(groups: { warna: string; lengan: string }[]): (warna: string, lengan: string) => boolean {
  return (warna, lengan) => groups.some((g) => sameKey(g.warna, warna) && sameKey(String(g.lengan), lengan));
}

/** Grup tujuan untuk roll yang pindah lengan: warna sama, lengan tujuan; kalau ada beberapa, yang kategorinya sama dengan grup asal didahulukan. */
export function pickRasioTargetGroup<G extends { id: string; warna: string; lengan: string; kategori?: string | null }>(groups: G[], source: { warna: string; lenganGroupId: string }, lengan: string): G | undefined {
  const cands = groups.filter((g) => sameKey(g.warna, source.warna) && sameKey(String(g.lengan), lengan));
  const srcKategori = groups.find((g) => g.id === source.lenganGroupId)?.kategori ?? null;
  return cands.find((g) => (g.kategori ?? null) === srcKategori) ?? cands[0];
}

export type RasioPayload = {
  jenis: "UBAH_RASIO";
  rows: RasioRowChange[];
  /** Konfirmasi ke vendor (wajib). */
  konfirmasi: { vendor: string; kontak: string; waktu: string; catatan?: string };
};

export type MrpChangePayload = AddColorsPayload | RasioPayload;

export const colorKey = (warna: string, lengan: string): string => `${warna.trim().toUpperCase()}|${String(lengan).trim().toUpperCase()}`;

const rupiah = (n: number): string => "Rp " + Math.round(n).toLocaleString("id-ID");
const pcs = (n: number): string => Math.round(n).toLocaleString("id-ID");
const roll = (n: number): string => n.toLocaleString("id-ID", { maximumFractionDigits: 3 });

// ---------------------------------------------------------------------------------------------------------------------------------
// Tambah warna
// ---------------------------------------------------------------------------------------------------------------------------------

/** Pemeriksaan isi permintaan tambah warna terhadap MRP yang sudah ada. Mengembalikan daftar pesan galat (kosong = lolos).
 *  Revisi owner 2026-12-10: warna yang SUDAH ada di MRP boleh ditambah rollnya (mis. Maroon 5 roll + 3 roll). Tambahannya menjadi baris warna
 *  tersendiri di MRP (grup baru dengan warna dan lengan yang sama), sehingga PO lama tidak tersentuh dan tambahannya bisa dibuatkan PO sendiri. */
export function validateAddColors(p: AddColorsPayload): string[] {
  const errors: string[] = [];
  if (p.groups.length === 0) errors.push("File tidak berisi warna sama sekali.");
  const seen = new Set<string>();
  const legacyColors = p.colors.length > 0;
  for (const g of p.groups) {
    const key = colorKey(g.warna, g.lengan);
    if (seen.has(key)) errors.push(`${g.warna} · ${g.lengan} muncul lebih dari satu kali di file.`);
    seen.add(key);
    if (g.catProd === "FOB") errors.push(`${g.warna} · ${g.lengan} berkategori FOB. Penambahan warna FOB belum didukung lewat menu ini.`);
    if (!(g.totalQty > 0)) errors.push(`${g.warna} · ${g.lengan} tidak punya qty. Hanya warna dengan pemesanan yang bisa ditambahkan.`);
    if (g.totalQty > 0 && !aduanRowsOfGroup(p, g.id).some((a) => a.qtyRoll > 0)) errors.push(`${g.warna} · ${g.lengan} belum punya baris aduan pola dengan roll.`);
  }
  for (const a of p.aduanRows) {
    if (a.qtyRoll > 0 && (!a.vendor || a.vendor === "-")) errors.push(`Aduan ${a.kode} (${a.warna} · ${a.lengan}) belum punya vendor.`);
  }
  for (const c of p.colors) {
    const label = `${c.warna} · ${c.lengan}`;
    if (!p.groups.some((g) => colorKey(g.warna, g.lengan) === colorKey(c.warna, c.lengan))) errors.push(`${label}: tidak ada di file.`);
    if (c.sudahDibayar && !c.supplier) errors.push(`${label}: warna yang sudah dibayar wajib punya supplier.`);
    if (c.sudahDibayar && !c.entitas) errors.push(`${label}: warna yang sudah dibayar wajib punya entitas (dari Finance).`);
  }
  for (const g of p.groups) {
    if (legacyColors && g.catProd !== "FOB" && !p.colors.some((c) => colorKey(c.warna, c.lengan) === colorKey(g.warna, g.lengan))) errors.push(`${g.warna} · ${g.lengan}: data supplier/entitas belum diisi.`);
  }
  if (p.colors.some((c) => c.sudahDibayar)) {
    if (!p.bayar || !p.bayar.tanggal) errors.push("Warna yang sudah dibayar wajib mengisi tanggal bayar.");
    if (!p.bayar || !(p.bayar.nominal > 0)) errors.push("Warna yang sudah dibayar wajib mengisi nominal pembayaran.");
  }
  return errors;
}

export function aduanRowsOfGroup(p: Pick<AddColorsPayload, "aduanRows">, groupId: string): AduanPolaRow[] {
  return p.aduanRows.filter((a) => a.lenganGroupId === groupId);
}

/** Roll yang sudah ada di MRP per warna·lengan (kunci `colorKey`), untuk menandai tambahan pada warna yang sudah ada. */
export type ExistingColorRolls = Map<string, number>;

/** Ringkasan terbaca "dari apa ke apa" untuk permintaan tambah warna (disimpan di catatan perubahan dan tampil untuk SCM02). */
export function summarizeAddColors(p: AddColorsPayload, existing: ExistingColorRolls = new Map()): string[] {
  const lines: string[] = [];
  const legacyColors = p.colors.length > 0;
  lines.push(
    p.sudahDibayar
      ? "Tambahan SUDAH DIBAYAR ke supplier: tanpa persetujuan SCM02. Procurement mencatat PO, PV, dan bukti bayarnya di Paying Voucher (Tambahan warna sudah dibayar)."
      : "Tambahan BELUM DIBAYAR: berlaku setelah disetujui SCM02, lalu Procurement memilih supplier dan membuat PO lewat alur PO biasa."
  );
  for (const g of p.groups) {
    const rows = aduanRowsOfGroup(p, g.id);
    const rolls = rows.reduce((s, a) => s + a.qtyRoll, 0);
    const vendors = Array.from(new Set(rows.map((a) => a.vendor).filter((v) => v && v !== "-")));
    const before = existing.get(colorKey(g.warna, g.lengan));
    const head = before !== undefined ? `Tambah roll ${g.warna} · ${g.lengan} (sudah ada ${roll(before)} roll di MRP, menjadi ${roll(before + rolls)} roll)` : `Tambah warna baru ${g.warna} · ${g.lengan}`;
    if (!legacyColors) {
      lines.push(`${head}: ${pcs(g.totalQty)} pcs, ${roll(rolls)} roll, vendor ${vendors.join(", ") || "-"}.`);
      continue;
    }
    const c = p.colors.find((x) => colorKey(x.warna, x.lengan) === colorKey(g.warna, g.lengan));
    const supplier = c?.supplier ? `supplier ${c.supplier}` : "supplier belum dipilih";
    const entitas = c?.entitas ? `entitas ${c.entitas}` : "entitas belum dipilih";
    const bayar = c?.sudahDibayar ? "sudah dibayar" : "belum dibayar";
    lines.push(`${head}: ${pcs(g.totalQty)} pcs, ${roll(rolls)} roll, vendor ${vendors.join(", ") || "-"}, ${supplier}, ${entitas}, ${bayar}.`);
  }
  if (p.bayar && p.colors.some((c) => c.sudahDibayar)) lines.push(`Pembayaran tercatat: ${rupiah(p.bayar.nominal)} pada ${p.bayar.tanggal}${p.bayar.catatan ? ` (${p.bayar.catatan})` : ""}.`);
  lines.push(`Total qty MRP bertambah ${pcs(p.qty)} pcs.`);
  return lines;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Ubah rasio
// ---------------------------------------------------------------------------------------------------------------------------------

/** Keadaan satu baris aduan saat permintaan diperiksa / diterapkan. `rested` = roll yang sudah di-resting menurut ERP (jumlah roll semua batch baris itu). */
export type RasioRowState = { id: string; kode: string; warna: string; lengan: string; vendor: string; qtyRoll: number; sizes: SizeQty[]; rested: number };

const EPS = 1e-6;

/** Roll yang masih boleh diubah pada satu baris: total - sudah di-resting (ERP) - sudah di-resting di lapangan. */
export function rollsAvailableForRasio(state: RasioRowState, lapangan: number): number {
  return Math.max(0, state.qtyRoll - state.rested - Math.max(0, lapangan));
}

export function validateRasio(p: RasioPayload, states: Map<string, RasioRowState>, hasGroup?: (warna: string, lengan: string) => boolean): string[] {
  const errors: string[] = [];
  if (p.rows.length === 0) errors.push("Belum ada baris aduan yang diubah.");
  if (!p.konfirmasi.kontak.trim()) errors.push("Konfirmasi vendor: nama kontak vendor wajib diisi.");
  if (!p.konfirmasi.waktu.trim()) errors.push("Konfirmasi vendor: waktu konfirmasi wajib diisi.");
  const seen = new Set<string>();
  for (const r of p.rows) {
    const st = states.get(r.aduanRowId);
    if (!st) {
      errors.push(`Baris aduan ${r.aduanRowId} tidak ditemukan di MRP ini.`);
      continue;
    }
    const label = `Aduan ${st.kode} (${st.warna} · ${st.lengan})`;
    if (seen.has(r.aduanRowId)) errors.push(`${label}: muncul dua kali.`);
    seen.add(r.aduanRowId);
    if (!(r.rolls > 0)) errors.push(`${label}: jumlah roll yang diubah harus lebih dari 0.`);
    if (r.lapangan < 0) errors.push(`${label}: roll yang sudah di-resting di lapangan tidak boleh negatif.`);
    const avail = rollsAvailableForRasio(st, r.lapangan);
    if (r.rolls > avail + EPS) errors.push(`${label}: hanya ${roll(avail)} roll yang belum di-resting (total ${roll(st.qtyRoll)}, di-resting ${roll(st.rested)}, di lapangan ${roll(r.lapangan)}), tidak bisa mengubah ${roll(r.rolls)} roll.`);
    const tujuan = rasioTargetLengan(st, r);
    if (tujuan !== "PENDEK" && tujuan !== "PANJANG") errors.push(`${label}: lengan tujuan tidak valid.`);
    else if (tujuan !== st.lengan.toUpperCase() && hasGroup && !hasGroup(st.warna, tujuan)) errors.push(`${label}: ${st.warna} belum punya lengan ${tujuan} di MRP ini, jadi roll tidak bisa dipindah ke sana. Tambahkan lewat "Tambah warna" dulu.`);
    if (r.sizes.length === 0 || r.sizes.some((s) => !(s.perRoll >= 0) || !Number.isFinite(s.perRoll))) errors.push(`${label}: rasio baru tidak valid.`);
    else if (r.sizes.every((s) => s.perRoll === 0)) errors.push(`${label}: rasio baru tidak boleh nol semua.`);
    if (new Set(r.sizes.map((s) => s.size)).size !== r.sizes.length) errors.push(`${label}: ada size yang muncul dua kali di rasio baru.`);
  }
  return errors;
}

export type RasioSplit = {
  /** Baris asli setelah perubahan (roll yang tidak diubah). null = seluruh roll pindah rasio, baris asli ditulis ulang di `moved`. */
  keep: { qtyRoll: number; sizes: SizeQty[] } | null;
  /** Roll yang memakai rasio baru. */
  moved: { qtyRoll: number; sizes: SizeQty[] };
};

/** Pecah satu baris aduan: `rolls` roll memakai rasio baru, sisanya tetap rasio lama (qty per size dibagi rata per roll lalu dibulatkan). */
export function splitAduanRowForRasio(row: { qtyRoll: number; sizes: SizeQty[] }, change: RasioRowChange): RasioSplit {
  const n = change.rolls;
  const moved = { qtyRoll: n, sizes: change.sizes.map((s) => ({ size: s.size, qty: Math.round(s.perRoll * n) })) };
  if (Math.abs(row.qtyRoll - n) <= EPS) return { keep: null, moved };
  const keepRoll = row.qtyRoll - n;
  const keep = { qtyRoll: Math.round(keepRoll * 1000) / 1000, sizes: row.sizes.map((s) => ({ size: s.size, qty: Math.round((s.qty * keepRoll) / row.qtyRoll) })) };
  return { keep, moved };
}

const sumQty = (sizes: SizeQty[]): number => sizes.reduce((a, s) => a + s.qty, 0);
const sizesText = (sizes: SizeQty[]): string => sizes.filter((s) => s.qty > 0).map((s) => `${s.size} ${pcs(s.qty)}`).join(", ") || "-";

/** Ringkasan "dari apa ke apa" untuk perubahan rasio. */
export function summarizeRasio(p: RasioPayload, states: Map<string, RasioRowState>): string[] {
  const lines: string[] = [];
  for (const r of p.rows) {
    const st = states.get(r.aduanRowId);
    if (!st) continue;
    const perRollLama = st.qtyRoll > 0 ? st.sizes.map((s) => ({ size: s.size, qty: Math.round(s.qty / st.qtyRoll) })) : [];
    const baru = r.sizes.map((s) => ({ size: s.size, qty: Math.round(s.perRoll) }));
    const totalLama = sumQty(perRollLama) * r.rolls;
    const totalBaru = sumQty(baru) * r.rolls;
    const tujuan = rasioTargetLengan(st, r);
    const lenganText = tujuan !== st.lengan.toUpperCase() ? `${st.lengan} pindah ke ${tujuan}` : st.lengan;
    lines.push(
      `Aduan ${st.kode} (${st.warna} · ${lenganText}, vendor ${st.vendor}): ${roll(r.rolls)} roll dari sisa ${roll(rollsAvailableForRasio(st, r.lapangan))} yang belum di-resting, rasio per roll ${sizesText(perRollLama)} menjadi ${sizesText(baru)}; total pcs untuk roll itu ${pcs(totalLama)} menjadi ${pcs(totalBaru)}.`
    );
  }
  lines.push(`Konfirmasi vendor ${p.konfirmasi.vendor}: ${p.konfirmasi.kontak}, ${p.konfirmasi.waktu}${p.konfirmasi.catatan ? ` (${p.konfirmasi.catatan})` : ""}.`);
  return lines;
}

/** Teks pesan siap salin ke vendor untuk konfirmasi sebelum perubahan rasio diajukan. */
export function rasioVendorMessage(mrpId: string, vendorName: string, rows: { st: RasioRowState; change: RasioRowChange }[]): string {
  const body = rows.map(({ st, change }) => {
    const lama = st.qtyRoll > 0 ? st.sizes.map((s) => ({ size: s.size, qty: Math.round(s.qty / st.qtyRoll) })) : [];
    const baru = change.sizes.map((s) => ({ size: s.size, qty: Math.round(s.perRoll) }));
    const tujuan = rasioTargetLengan(st, change);
    const lenganText = tujuan !== st.lengan.toUpperCase() ? `${st.lengan}, pindah ke lengan ${tujuan}` : st.lengan;
    return `- Aduan ${st.kode} (${st.warna} ${lenganText}): ${roll(change.rolls)} roll yang BELUM di-resting, rasio per roll dari ${sizesText(lama)} menjadi ${sizesText(baru)}.`;
  });
  return [
    `Halo ${vendorName}, ada perubahan rasio produksi untuk MRP ${mrpId}:`,
    ...body,
    "Mohon konfirmasi: (1) berapa roll tiap aduan di atas yang SUDAH di-resting di tempat Bapak/Ibu tetapi belum diupdate di ERP, (2) perubahan ini bisa dikerjakan. Roll yang sudah di-resting tidak ikut berubah. Terima kasih.",
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Tampilan
// ---------------------------------------------------------------------------------------------------------------------------------

export const MRP_CHANGE_JENIS_LABEL: Record<MrpChangeJenis, string> = { TAMBAH_WARNA: "Tambah warna", UBAH_RASIO: "Ubah rasio" };
export const MRP_CHANGE_STATUS_LABEL: Record<MrpChangeStatus, string> = {
  DRAFT: "Draf",
  WAITING_SCM: "Menunggu SCM02",
  APPROVED: "Disetujui",
  REJECTED: "Ditolak",
  WITHDRAWN: "Ditarik",
};

/** Satu baris catatan perubahan seperti yang dikirim server ke layar. */
export type MrpChangeRecord = {
  id: string;
  mrpId: string;
  jenis: MrpChangeJenis;
  status: MrpChangeStatus;
  alasan: string;
  ringkasan: string[];
  createdBy: string;
  createdAt: string;
  decidedBy?: string;
  decidedAt?: string;
  decisionNote?: string;
  appliedAt?: string;
  /** Laporan penerapan (mis. PO mana yang disematkan, warna mana yang masuk alur PO biasa). */
  applyReport: string[];
  files: { kind: MrpChangeFileKind; fileName: string }[];
  /** Tambah warna yang sudah dibayar (tanpa persetujuan SCM02). */
  sudahDibayar: boolean;
};

/** Penanda pemutus untuk tambahan sudah dibayar (disimpan di `decided_by`): diterapkan tanpa persetujuan SCM02. */
export const PAID_ADDITION_DECIDER = "Tanpa persetujuan (sudah dibayar)";

/** Satu baris warna tambahan sudah dibayar yang menunggu Procurement mencatat PO-nya (wadah di Paying Voucher). */
export type PaidAdditionLine = { materialRowId: string; warna: string; lengan: string; qtyRoll: number; vendors: string[] };
/** Satu permintaan tambahan sudah dibayar yang belum punya PO. */
export type PaidAdditionRequest = { crId: string; mrpId: string; createdBy: string; createdAt: string; alasan: string; lines: PaidAdditionLine[] };
/** Pilihan Procurement per baris warna saat mencatat PO tambahan sudah dibayar. */
/** Pilihan Procurement per warna tambahan sudah dibayar: hanya supplier. Entitas dipilih Finance (owner 2026-12-10). */
export type PaidAdditionPick = { materialRowId: string; supplier: string };
