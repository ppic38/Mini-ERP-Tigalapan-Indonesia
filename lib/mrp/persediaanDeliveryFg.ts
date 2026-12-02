// Persediaan barang jadi yang SUDAH DIKIRIM vendor tetapi BELUM Good Receive di Warehouse (status "Delivery FG" di Tracking Item), dengan HPP RIIL per item (owner 2026-12-02).
// Sejak ada langkah Good Receive (migration 0094), koli yang sudah Good Receive tidak ikut walau belum dibongkar.
//
// Satu sumber HPP: `warehouseReceivableGroups` (derive.ts), fungsi yang SAMA dengan halaman Warehouse > Penerimaan dan data HPP yang dikirim ke WMS. Tidak ada rumus baru di sini.
// HPP per pcs item = bahan (harga invoice bahan asli per roll, diskon, rib) + maklon (baris invoice vendor yang sudah diajukan; kalau belum ada invoice, estimasi dari Master Data
// Harga Maklon) + ongkir koli. Ongkir koli (`koliOngkirShare`): biaya AKTUAL Invoice Ekspedisi bila resi sudah divalidasi Procurement, kalau belum tarif per kg Master Data Ekspedisi.
//
// Stok = qty item koli (FG dan rework; reject tidak dihitung) pada resi yang semua kolinya sudah dikirim dan belum diterima Warehouse. Baris = vendor x MRP x nama item.
// Cost Amount = HPP rata-rata tertimbang qty per pcs; Total Persediaan = jumlah (qty x HPP) item itu.
// Revisi 2026-12-02: label PO mengikuti template owner ("BY W41", "GI-01 W40"), urutan MRP dari W paling lama ke terbaru, dan hasil bisa disaring per rentang minggu MRP dan vendor.

import {
  ekspedisiActualBiaya,
  isBillableKoliItem,
  isEkspedisiBerbiaya,
  koliOngkirShare,
  skuKategoriLookup,
  skuWarnaFor,
  warehouseReceivableGroups,
  warnaWithUsia,
} from "./derive";
import type { MrpDetail } from "./store";
import type { EkspedisiRateRow, HargaMaklonRow, ItemSellingPriceRow } from "./masterData";
import type { DeliveryKoli, Mrp, ProductionBatch, ProductionGroupMeta, ProductionResult, RawMaterialInvoice, VendorInvoice, WarehouseReceipt } from "./types";

export type PersediaanInput = {
  deliveryKolis: DeliveryKoli[];
  vendorInvoices: VendorInvoice[];
  mrpDetails: MrpDetail[];
  staticMrps: Mrp[];
  productionBatches: ProductionBatch[];
  productionResults: ProductionResult[];
  productionGroupMeta: ProductionGroupMeta[];
  rawInvoices: RawMaterialInvoice[];
  warehouseReceipts: WarehouseReceipt[];
  ekspedisiRates: EkspedisiRateRow[];
  itemSellingPrices: ItemSellingPriceRow[];
  hargaMaklon: HargaMaklonRow[];
};

export type OngkirStatus = "Aktual" | "Master" | "Campuran" | "Tanpa ongkir";
export type PersediaanHppStatus = "Final" | "Estimasi" | "Sebagian belum ada HPP" | "Belum ada HPP";

export type PersediaanRow = {
  /** Label PO seperti template owner: kode vendor + No. MRP, mis. "BY W41", "GI-01 W40", "GI-02 W42 HITAM MLS". */
  po: string;
  vendor: string;
  mrpId: string;
  itemName: string;
  category: string;
  /** Nama item ketemu di Master SKU (false = nama dibentuk dari warna + PDK/PJG + size). */
  namaDariSku: boolean;
  stok: number;
  /** HPP rata-rata tertimbang qty per pcs; null kalau belum ada HPP sama sekali. */
  costPerPcs: number | null;
  /** Σ qty x HPP item yang punya HPP. */
  total: number;
  /** Qty item yang belum punya HPP (tidak ikut total). */
  qtyTanpaHpp: number;
  ongkirPerPcs: number;
  ongkirStatus: OngkirStatus;
  hppStatus: PersediaanHppStatus;
  /** Qty per jenis ongkir dan qty HPP estimasi, dasar ringkasan. */
  qtyAktual: number;
  qtyMaster: number;
  qtyInternal: number;
  qtyEstimasi: number;
};

export type PersediaanResult = {
  rows: PersediaanRow[];
  totalStok: number;
  totalNilai: number;
  /** Qty per status ongkir (untuk ringkasan). */
  qtyOngkir: Record<OngkirStatus, number>;
  qtyEstimasi: number;
  qtyTanpaHpp: number;
};

/** Pilihan saringan export: rentang minggu MRP (dari W paling lama ke terbaru) dan vendor (kode vendor ERP). Kosong = tanpa batas / semua. */
export type PersediaanFilter = { weekFrom?: number; weekTo?: number; vendors?: ReadonlySet<string> };

type Acc = {
  vendor: string;
  mrpId: string;
  itemName: string;
  category: string;
  namaDariSku: boolean;
  qty: number;
  hppQty: number;
  hppNilai: number;
  qtyEstimasi: number;
  ongkirNilai: number;
  qtyAktual: number;
  qtyMaster: number;
  qtyInternal: number;
};

/** Nomor minggu dari id MRP ("W41" -> 41, "W42_HITAM_MLS" -> 42). Id yang bukan pola W<angka> = MAX (tidak ikut saringan rentang, selalu tampil). */
export const mrpWeek = (id: string) => {
  const m = /^W(\d+)/.exec(id);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
};

/** Kode vendor di label PO template owner: umumnya kode vendor ERP (GI-01, GI-02, KK, ...); BAYU ditulis BY dan CECEP (CE) ditulis CC. */
const PO_CODE: Record<string, string> = { BAYU: "BY", CE: "CC" };
export const poLabel = (vendor: string, mrpId: string) => `${PO_CODE[vendor] ?? vendor} ${mrpId.replace(/_/g, " ")}`;

/** Cost amount dibulatkan ke rupiah (owner 2026-12-02, tanpa dua digit di belakang). Total persediaan = stok x cost yang sudah dibulatkan (angka sel = hasil rumus Excel);
 *  kalau sebagian qty belum punya HPP, total memakai Σ qty x HPP item yang punya HPP, dibulatkan. Dipakai export dan ringkasan di popup supaya total keduanya sama. */
export const costRound = (r: PersediaanRow): number | null => (r.costPerPcs != null ? Math.round(r.costPerPcs) : null);
export const totalRound = (r: PersediaanRow): number => {
  const c = costRound(r);
  return c != null && r.qtyTanpaHpp === 0 ? r.stok * c : Math.round(r.total);
};

function summarize(rows: PersediaanRow[]): PersediaanResult {
  const qtyOngkir: Record<OngkirStatus, number> = { Aktual: 0, Master: 0, Campuran: 0, "Tanpa ongkir": 0 };
  let qtyEstimasi = 0;
  let qtyTanpaHpp = 0;
  for (const r of rows) {
    qtyOngkir.Aktual += r.qtyAktual;
    qtyOngkir.Master += r.qtyMaster;
    qtyOngkir["Tanpa ongkir"] += r.qtyInternal;
    qtyEstimasi += r.qtyEstimasi;
    qtyTanpaHpp += r.qtyTanpaHpp;
  }
  return { rows, totalStok: rows.reduce((s, r) => s + r.stok, 0), totalNilai: rows.reduce((s, r) => s + totalRound(r), 0), qtyOngkir, qtyEstimasi, qtyTanpaHpp };
}

/** Saring hasil menurut rentang minggu MRP dan vendor; ringkasan dihitung ulang dari baris yang lolos. */
export function filterPersediaan(res: PersediaanResult, f: PersediaanFilter): PersediaanResult {
  const rows = res.rows.filter((r) => {
    if (f.vendors && !f.vendors.has(r.vendor)) return false;
    const w = mrpWeek(r.mrpId);
    if (w === Number.MAX_SAFE_INTEGER) return true;
    return (f.weekFrom == null || w >= f.weekFrom) && (f.weekTo == null || w <= f.weekTo);
  });
  return summarize(rows);
}

export function buildPersediaanDeliveryFg(d: PersediaanInput): PersediaanResult {
  const groups = warehouseReceivableGroups(
    d.deliveryKolis,
    d.vendorInvoices,
    d.mrpDetails,
    d.staticMrps,
    d.productionBatches,
    d.productionResults,
    d.productionGroupMeta,
    d.rawInvoices,
    d.warehouseReceipts,
    d.ekspedisiRates,
    d.itemSellingPrices,
    d.hargaMaklon
  );
  const koliById = new Map(d.deliveryKolis.map((k) => [k.id, k]));
  const nameByKey = new Map<string, string>();
  for (const r of d.itemSellingPrices) {
    const key = `${r.warna}|${r.lengan}|${r.size}`;
    if (r.itemName && !nameByKey.has(key)) nameByKey.set(key, r.itemName);
  }
  const kategoriOf = skuKategoriLookup(d.itemSellingPrices);

  // Ongkir per pcs satu koli: biaya aktual (resi tervalidasi) atau tarif master, dibagi pcs koli yang ditagih (sama dengan HPP per koli di derive.ts).
  const ongkirCache = new Map<string, { perPcs: number; kind: "aktual" | "master" | "internal" }>();
  const ongkirOf = (k: DeliveryKoli) => {
    let c = ongkirCache.get(k.id);
    if (!c) {
      const pcs = k.items.filter(isBillableKoliItem).reduce((s, it) => s + it.qty, 0);
      const share = koliOngkirShare(k, d.deliveryKolis, d.ekspedisiRates);
      const kind = !isEkspedisiBerbiaya(k.ekspedisi) ? "internal" : ekspedisiActualBiaya(k) != null ? "aktual" : "master";
      c = { perPcs: pcs > 0 ? share / pcs : 0, kind };
      ongkirCache.set(k.id, c);
    }
    return c;
  };

  const acc = new Map<string, Acc>();
  for (const g of groups) {
    for (const it of g.items) {
      if (it.kind === "REJECT" || !(it.qty > 0)) continue;
      const koli = koliById.get(it.deliveryKoliId);
      // Delivery FG = belum Good Receive (owner 2026-12-02): koli yang sudah dikonfirmasi tiba di Warehouse bukan lagi barang dalam pengiriman.
      if (!koli || koli.grAt) continue;
      const warna = warnaWithUsia(it.warna, it.usia);
      const skuWarna = skuWarnaFor(it.warna, it.usia);
      const itemMoka = `${skuWarna} ${it.lengan === "PENDEK" ? "PDK" : "PJG"} ${it.size}`;
      const skuName = nameByKey.get(`${warna}|${it.lengan}|${it.size}`) ?? nameByKey.get(`${skuWarna}|${it.lengan}|${it.size}`);
      const itemName = skuName ?? itemMoka;
      const key = `${g.vendorProduksi}|${koli.mrpId}|${itemName}`;
      let a = acc.get(key);
      if (!a) {
        a = {
          vendor: g.vendorProduksi,
          mrpId: koli.mrpId,
          itemName,
          category: kategoriOf(it.warna, it.usia, it.lengan, it.size),
          namaDariSku: !!skuName,
          qty: 0,
          hppQty: 0,
          hppNilai: 0,
          qtyEstimasi: 0,
          ongkirNilai: 0,
          qtyAktual: 0,
          qtyMaster: 0,
          qtyInternal: 0,
        };
        acc.set(key, a);
      }
      a.qty += it.qty;
      if (it.hppPerItem > 0) {
        a.hppQty += it.qty;
        a.hppNilai += it.qty * it.hppPerItem;
        if (it.sementara) a.qtyEstimasi += it.qty;
      }
      const o = ongkirOf(koli);
      a.ongkirNilai += it.qty * o.perPcs;
      if (o.kind === "aktual") a.qtyAktual += it.qty;
      else if (o.kind === "master") a.qtyMaster += it.qty;
      else a.qtyInternal += it.qty;
    }
  }

  const rows: PersediaanRow[] = [];
  for (const a of acc.values()) {
    const qtyTanpa = a.qty - a.hppQty;
    const ongkirStatus: OngkirStatus = a.qtyAktual > 0 && a.qtyMaster > 0 ? "Campuran" : a.qtyAktual > 0 ? "Aktual" : a.qtyMaster > 0 ? "Master" : "Tanpa ongkir";
    const hppStatus: PersediaanHppStatus = a.hppQty === 0 ? "Belum ada HPP" : qtyTanpa > 0 ? "Sebagian belum ada HPP" : a.qtyEstimasi > 0 ? "Estimasi" : "Final";
    rows.push({
      po: poLabel(a.vendor, a.mrpId),
      vendor: a.vendor,
      mrpId: a.mrpId,
      itemName: a.itemName,
      category: a.category,
      namaDariSku: a.namaDariSku,
      stok: a.qty,
      costPerPcs: a.hppQty > 0 ? a.hppNilai / a.hppQty : null,
      total: a.hppNilai,
      qtyTanpaHpp: qtyTanpa,
      ongkirPerPcs: a.qty > 0 ? a.ongkirNilai / a.qty : 0,
      ongkirStatus,
      hppStatus,
      qtyAktual: a.qtyAktual,
      qtyMaster: a.qtyMaster,
      qtyInternal: a.qtyInternal,
      qtyEstimasi: a.qtyEstimasi,
    });
  }
  // Urut: vendor, lalu MRP dari W paling lama ke terbaru (id yang bukan W<angka> paling akhir), lalu nama item.
  rows.sort((x, y) => x.vendor.localeCompare(y.vendor, undefined, { numeric: true }) || mrpWeek(x.mrpId) - mrpWeek(y.mrpId) || x.mrpId.localeCompare(y.mrpId, undefined, { numeric: true }) || x.itemName.localeCompare(y.itemName, undefined, { numeric: true }));
  return summarize(rows);
}
