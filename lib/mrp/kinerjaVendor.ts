import { addDays, mrpDetailFor, productionGroupMetaFor, productionStatusFromDates, targetDoneProduksiForGroup, vendorItemSizeProgress } from "./derive";
import { buildRollTargetIndex, rollTargetInfo } from "./rollTarget";
import { VENDOR_PRODUKSI } from "./seed";
import type { FlowState } from "./store";

// Rekap kinerja vendor produksi untuk API baca (/api/v1/kinerja-vendor, owner 2026-12-24): hasil produksi, on-time, yield, reject rate,
// dan output vs kapasitas, per MRP x vendor. Angka memakai aturan yang sama dengan layar Monitoring Produksi / Yield Alert.
// Tidak ada harga, HPP, tarif, atau data rekening di sini -- hasilnya dibagikan ke luar aplikasi.

export type OnTime = {
  /** Grup warna·lengan yang dinilai. */
  grup: number;
  tepat_waktu: number;
  terlambat: number;
  /** Belum "Selesai Produksi" padahal deadline sudah lewat. */
  lewat_deadline_belum_selesai: number;
  belum_selesai: number;
  /** PO sudah selesai tetapi vendor tidak menekan "Selesai Produksi", jadi tanggal selesainya tidak diketahui. */
  selesai_tanpa_tanggal: number;
  /** tepat_waktu / (tepat_waktu + terlambat); null kalau belum ada grup selesai yang punya deadline. */
  persen_tepat_waktu: number | null;
};

export type KinerjaBaris = {
  mrp: string;
  vendor_id: string;
  vendor: string;
  qty_po: number;
  target_roll_dicutting: number;
  hasil_cutting: number;
  finish_good: number;
  reject: number;
  rework: number;
  yield_cutting_persen: number | null;
  yield_fg_persen: number | null;
  reject_rate_persen: number | null;
  on_time: OnTime;
  /** true = semua grup warna·lengan sudah "Selesai Produksi", atau PO-nya sudah selesai (aturan sama dengan layar Monitoring Produksi). */
  produksi_selesai: boolean;
  /** true = masa produksinya sudah habis: selesai, atau semua grup yang belum selesai sudah lewat deadline. Dipakai rata-rata output. */
  masa_produksi_habis: boolean;
  kapasitas_per_minggu: number | null;
  output_vs_kapasitas_persen: number | null;
};

export type KinerjaMrp = {
  mrp: string;
  jumlah_vendor: number;
  qty_po: number;
  target_roll_dicutting: number;
  hasil_cutting: number;
  finish_good: number;
  reject: number;
  rework: number;
  yield_cutting_persen: number | null;
  yield_fg_persen: number | null;
  reject_rate_persen: number | null;
  persen_tepat_waktu: number | null;
  produksi_selesai: boolean;
};

export type KinerjaRingkasan = {
  vendor_id: string;
  vendor: string;
  jumlah_mrp: number;
  finish_good: number;
  yield_cutting_persen: number | null;
  yield_fg_persen: number | null;
  reject_rate_persen: number | null;
  persen_tepat_waktu: number | null;
  /** Rata-rata finish good per MRP, hanya dari MRP yang masa produksinya sudah habis (MRP yang masih berjalan tidak ikut). */
  rata_output_per_mrp: number | null;
  kapasitas_per_minggu: number | null;
  output_vs_kapasitas_persen: number | null;
};

/** Angka mentah yang ikut dibawa per baris supaya ringkasan per vendor tertimbang (tidak merata-ratakan persen). Tidak dikirim keluar. */
type Mentah = { fgRollDitutup: number; cuttingRollDitutup: number };
type BarisDanMentah = { baris: KinerjaBaris; mentah: Mentah };

/** Sama dengan `poSelesai` di layar Monitoring Produksi: status PO sudah lewat produksi, atau sudah di-Close. */
const STATUS_SETELAH_PRODUKSI = ["DELIVERY", "INVOICE", "PAID", "FULLY_PAID"];

const persen = (a: number, b: number): number | null => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
const jumlah = (q?: Record<string, number>) => (q ? Object.values(q).reduce((a, c) => a + c, 0) : 0);

/** `hariIni` = yyyy-mm-dd waktu Indonesia (server berjalan di UTC). */
export function hitungKinerjaVendor(state: FlowState, hariIni: string): BarisDanMentah[] {
  const { mrpDetails, maklonPOs, productionBatches, productionResults, invoices, productionGroupMeta, vendorProduksiList } = state;
  // Indeks bruto roll didaftarkan di browser saja; di server dibangun sendiri supaya target sama dengan yang tampil di layar.
  const indeks = buildRollTargetIndex(invoices, mrpDetails.flatMap((d) => d.lenganGroups));

  const pasangan = new Map<string, { mrpId: string; vendorId: string }>();
  const tambah = (mrpId: string, vendorId: string) => pasangan.set(mrpId + "|" + vendorId, { mrpId, vendorId });
  for (const po of maklonPOs) if (po.approved) tambah(po.mrpId, po.vendorProduksi);
  for (const b of productionBatches) tambah(b.mrpId, b.vendorProduksi); // termasuk dispensasi: produksi jalan sebelum PO disetujui

  const hasil: BarisDanMentah[] = [];
  for (const { mrpId, vendorId } of pasangan.values()) {
    const detail = mrpDetailFor(mrpId, mrpDetails);
    if (!detail) continue;
    const rows = vendorItemSizeProgress(mrpId, vendorId, mrpDetails, productionBatches, productionResults, { semuaHasil: true });
    const rolls = productionBatches.filter((b) => b.mrpId === mrpId && b.vendorProduksi === vendorId);

    let target = 0;
    let cutting = 0;
    const mentah: Mentah = { fgRollDitutup: 0, cuttingRollDitutup: 0 };
    for (const b of rolls) {
      if (!b.cuttingAt || !b.sizeQty) continue;
      target += jumlah(rollTargetInfo(b, detail.aduanRows, indeks).baru);
      cutting += jumlah(b.sizeQty);
      if (b.closedAt) {
        mentah.fgRollDitutup += jumlah(b.fgSizeQty);
        mentah.cuttingRollDitutup += jumlah(b.sizeQty);
      }
    }

    const grup = new Map<string, { warna: string; lengan: string }>();
    for (const r of rows) if (r.target > 0 || r.cutting > 0) grup.set(r.warna + "|" + r.lengan, { warna: r.warna, lengan: r.lengan });

    let finishGood = 0;
    let reject = 0;
    let rework = 0;
    for (const r of rows) {
      finishGood += r.finishGood;
      reject += r.reject;
      rework += r.rework;
    }
    const pos = maklonPOs.filter((p) => p.mrpId === mrpId && p.vendorProduksi === vendorId);
    const poDisetujui = pos.filter((p) => p.approved);
    const poSelesai = pos.some((p) => p.closedAt) || (poDisetujui.length > 0 && poDisetujui.every((p) => p.qty > 0 && STATUS_SETELAH_PRODUKSI.includes(p.status)));

    const onTime: OnTime = { grup: grup.size, tepat_waktu: 0, terlambat: 0, lewat_deadline_belum_selesai: 0, belum_selesai: 0, selesai_tanpa_tanggal: 0, persen_tepat_waktu: null };
    let semuaGrupSelesai = grup.size > 0;
    let adaYangMasihBerjalan = false;
    for (const { warna, lengan } of grup.values()) {
      const meta = productionGroupMetaFor(`${mrpId}|${warna}|${lengan}`, productionGroupMeta, vendorId);
      const doneAt = meta?.doneAt?.slice(0, 10);
      const deadline = targetDoneProduksiForGroup(mrpId, vendorId, warna, invoices);
      if (doneAt) {
        const status = productionStatusFromDates(deadline, doneAt);
        if (status?.label === "DELAY") onTime.terlambat++;
        else if (status) onTime.tepat_waktu++;
      } else {
        semuaGrupSelesai = false;
        if (poSelesai) onTime.selesai_tanpa_tanggal++;
        else if (deadline && deadline < hariIni) onTime.lewat_deadline_belum_selesai++;
        else onTime.belum_selesai++;
        if (!deadline || deadline >= hariIni) adaYangMasihBerjalan = true;
      }
    }
    onTime.persen_tepat_waktu = persen(onTime.tepat_waktu, onTime.tepat_waktu + onTime.terlambat);

    const selesai = poSelesai || semuaGrupSelesai;
    const master = vendorProduksiList.find((v) => v.id === vendorId);
    const kapasitas = master?.weeklyCapacity ? master.weeklyCapacity : null;
    hasil.push({
      mentah,
      baris: {
        mrp: mrpId,
        vendor_id: vendorId,
        vendor: master?.name || VENDOR_PRODUKSI[vendorId]?.name || vendorId,
        qty_po: poDisetujui.reduce((a, p) => a + p.qty, 0),
        target_roll_dicutting: target,
        hasil_cutting: cutting,
        finish_good: finishGood,
        reject,
        rework,
        yield_cutting_persen: persen(cutting, target),
        yield_fg_persen: persen(mentah.fgRollDitutup, mentah.cuttingRollDitutup),
        reject_rate_persen: persen(reject, finishGood + reject),
        on_time: onTime,
        produksi_selesai: selesai,
        masa_produksi_habis: selesai || (grup.size > 0 && !adaYangMasihBerjalan),
        kapasitas_per_minggu: kapasitas,
        output_vs_kapasitas_persen: kapasitas ? persen(finishGood, kapasitas) : null,
      },
    });
  }
  return hasil.sort((a, b) => a.baris.mrp.localeCompare(b.baris.mrp, "id-ID", { numeric: true }) || a.baris.vendor.localeCompare(b.baris.vendor, "id-ID", { numeric: true }));
}

export function ringkasPerVendor(data: BarisDanMentah[]): KinerjaRingkasan[] {
  const perVendor = new Map<string, BarisDanMentah[]>();
  for (const d of data) perVendor.set(d.baris.vendor_id, [...(perVendor.get(d.baris.vendor_id) ?? []), d]);
  return Array.from(perVendor, ([vendorId, list]) => {
    const total = (f: (d: BarisDanMentah) => number) => list.reduce((a, d) => a + f(d), 0);
    const fg = total((d) => d.baris.finish_good);
    const reject = total((d) => d.baris.reject);
    const tepat = total((d) => d.baris.on_time.tepat_waktu);
    const habis = list.filter((d) => d.baris.masa_produksi_habis);
    const rata = habis.length ? Math.round(habis.reduce((a, d) => a + d.baris.finish_good, 0) / habis.length) : null;
    const kapasitas = list[0].baris.kapasitas_per_minggu;
    return {
      vendor_id: vendorId,
      vendor: list[0].baris.vendor,
      jumlah_mrp: list.length,
      finish_good: fg,
      yield_cutting_persen: persen(total((d) => d.baris.hasil_cutting), total((d) => d.baris.target_roll_dicutting)),
      yield_fg_persen: persen(total((d) => d.mentah.fgRollDitutup), total((d) => d.mentah.cuttingRollDitutup)),
      reject_rate_persen: persen(reject, fg + reject),
      persen_tepat_waktu: persen(tepat, tepat + total((d) => d.baris.on_time.terlambat)),
      rata_output_per_mrp: rata,
      kapasitas_per_minggu: kapasitas,
      output_vs_kapasitas_persen: rata != null && kapasitas ? persen(rata, kapasitas) : null,
    };
  }).sort((a, b) => a.vendor.localeCompare(b.vendor, "id-ID", { numeric: true }));
}

/** Total per MRP (semua vendor digabung). Persen dihitung dari jumlah pcs, bukan rata-rata persen vendor. */
export function ringkasPerMrp(data: BarisDanMentah[]): KinerjaMrp[] {
  const perMrp = new Map<string, BarisDanMentah[]>();
  for (const d of data) perMrp.set(d.baris.mrp, [...(perMrp.get(d.baris.mrp) ?? []), d]);
  return Array.from(perMrp, ([mrp, list]) => {
    const total = (f: (d: BarisDanMentah) => number) => list.reduce((a, d) => a + f(d), 0);
    const fg = total((d) => d.baris.finish_good);
    const reject = total((d) => d.baris.reject);
    const tepat = total((d) => d.baris.on_time.tepat_waktu);
    return {
      mrp,
      jumlah_vendor: list.length,
      qty_po: total((d) => d.baris.qty_po),
      target_roll_dicutting: total((d) => d.baris.target_roll_dicutting),
      hasil_cutting: total((d) => d.baris.hasil_cutting),
      finish_good: fg,
      reject,
      rework: total((d) => d.baris.rework),
      yield_cutting_persen: persen(total((d) => d.baris.hasil_cutting), total((d) => d.baris.target_roll_dicutting)),
      yield_fg_persen: persen(total((d) => d.mentah.fgRollDitutup), total((d) => d.mentah.cuttingRollDitutup)),
      reject_rate_persen: persen(reject, fg + reject),
      persen_tepat_waktu: persen(tepat, tepat + total((d) => d.baris.on_time.terlambat)),
      produksi_selesai: list.every((d) => d.baris.produksi_selesai),
    };
  });
}

/** `desimalKoma` = untuk Excel / Google Sheets berbahasa Indonesia: pemisah kolom titik koma, desimal koma (kalau tidak, 99.5 terbaca 995). */
function keCsv(rows: Record<string, unknown>[], desimalKoma: boolean): string {
  if (rows.length === 0) return "";
  const pemisah = desimalKoma ? ";" : ",";
  const kolom = Object.keys(rows[0]);
  const sel = (v: unknown) => {
    if (v == null) return "";
    // Teks yang diawali = + - @ dibaca spreadsheet sebagai rumus.
    let s = typeof v === "string" && /^[=+\-@]/.test(v) ? "'" + v : String(v);
    if (desimalKoma && typeof v === "number") s = s.replace(".", ",");
    return s.includes(pemisah) || /["\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [kolom.join(pemisah), ...rows.map((r) => kolom.map((k) => sel(r[k])).join(pemisah))].join("\r\n");
}

/** Satu baris per MRP x vendor. */
export function kinerjaKeCsv(rows: KinerjaBaris[], desimalKoma: boolean): string {
  const datar = rows.map(({ on_time, ...r }) => ({
    ...r,
    grup_dinilai: on_time.grup,
    grup_tepat_waktu: on_time.tepat_waktu,
    grup_terlambat: on_time.terlambat,
    grup_lewat_deadline_belum_selesai: on_time.lewat_deadline_belum_selesai,
    grup_belum_selesai: on_time.belum_selesai,
    grup_selesai_tanpa_tanggal: on_time.selesai_tanpa_tanggal,
    persen_tepat_waktu: on_time.persen_tepat_waktu,
  }));
  return keCsv(datar, desimalKoma);
}

/** Satu baris per MRP. */
export function mrpKeCsv(rows: KinerjaMrp[], desimalKoma: boolean): string {
  return keCsv(rows, desimalKoma);
}

/** Hari ini menurut waktu Indonesia Barat (server Vercel berjalan di UTC). */
export function hariIniIndonesia(now: Date = new Date()): string {
  return addDays(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(now), 0);
}
