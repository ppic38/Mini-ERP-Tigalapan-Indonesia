// Persediaan barang jadi yang SUDAH DIKIRIM vendor tetapi BELUM diterima Warehouse (status "Delivery FG" di Tracking Item), dengan HPP RIIL per item (owner 2026-12-02).
//
// Satu sumber HPP: `warehouseReceivableGroups` (derive.ts), fungsi yang SAMA dengan halaman Warehouse > Penerimaan dan data HPP yang dikirim ke WMS. Tidak ada rumus baru di sini.
// HPP per pcs item = bahan (harga invoice bahan asli per roll, diskon, rib) + maklon (baris invoice vendor yang sudah diajukan; kalau belum ada invoice, estimasi dari Master Data
// Harga Maklon) + ongkir koli. Ongkir koli (`koliOngkirShare`): biaya AKTUAL Invoice Ekspedisi bila resi sudah divalidasi Procurement, kalau belum tarif per kg Master Data Ekspedisi.
//
// Stok = qty item koli (FG dan rework; reject tidak dihitung) pada resi yang semua kolinya sudah dikirim dan belum diterima Warehouse. Baris = vendor x MRP x nama item.
// Cost Amount = HPP rata-rata tertimbang qty per pcs; Total Persediaan = jumlah (qty x HPP) item itu.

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
  /** Kode vendor + No. MRP, mis. "GI-01 W40". */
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
};

export type PersediaanResult = {
  rows: PersediaanRow[];
  totalStok: number;
  totalNilai: number;
  /** Jumlah resi (grup) yang masuk hitungan. */
  jumlahResi: number;
  /** Qty per status ongkir (untuk ringkasan). */
  qtyOngkir: Record<OngkirStatus, number>;
  qtyEstimasi: number;
  qtyTanpaHpp: number;
};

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

const mrpNo = (id: string) => {
  const m = /^W(\d+)/.exec(id);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
};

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
      if (!koli) continue;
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

  const qtyOngkir: Record<OngkirStatus, number> = { Aktual: 0, Master: 0, Campuran: 0, "Tanpa ongkir": 0 };
  let qtyEstimasi = 0;
  let qtyTanpaHpp = 0;
  const rows: PersediaanRow[] = [];
  for (const a of acc.values()) {
    const qtyTanpa = a.qty - a.hppQty;
    const ongkirStatus: OngkirStatus = a.qtyAktual > 0 && a.qtyMaster > 0 ? "Campuran" : a.qtyAktual > 0 ? "Aktual" : a.qtyMaster > 0 ? "Master" : "Tanpa ongkir";
    const hppStatus: PersediaanHppStatus = a.hppQty === 0 ? "Belum ada HPP" : qtyTanpa > 0 ? "Sebagian belum ada HPP" : a.qtyEstimasi > 0 ? "Estimasi" : "Final";
    // Qty item campuran dihitung ke kelompok status ongkirnya masing-masing untuk ringkasan.
    qtyOngkir.Aktual += a.qtyAktual;
    qtyOngkir.Master += a.qtyMaster;
    qtyOngkir["Tanpa ongkir"] += a.qtyInternal;
    qtyEstimasi += a.qtyEstimasi;
    qtyTanpaHpp += qtyTanpa;
    rows.push({
      po: `${a.vendor} ${a.mrpId}`,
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
    });
  }
  rows.sort((x, y) => x.vendor.localeCompare(y.vendor, undefined, { numeric: true }) || mrpNo(x.mrpId) - mrpNo(y.mrpId) || x.mrpId.localeCompare(y.mrpId) || x.itemName.localeCompare(y.itemName, undefined, { numeric: true }));
  return {
    rows,
    totalStok: rows.reduce((s, r) => s + r.stok, 0),
    totalNilai: rows.reduce((s, r) => s + r.total, 0),
    jumlahResi: groups.length,
    qtyOngkir,
    qtyEstimasi,
    qtyTanpaHpp,
  };
}
