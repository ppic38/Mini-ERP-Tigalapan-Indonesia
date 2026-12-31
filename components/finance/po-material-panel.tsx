"use client";

import { useEffect, useState } from "react";
import { DataTable, aggSum, type ColumnDef } from "@/components/mrp/data-table";
import Link from "next/link";
import { StatusPill } from "@/components/ui/status-pill";
import { poApprovalState } from "@/lib/mrp/poApproval";
import { useMrpStore } from "@/lib/mrp/store";
import {
  compareNewestFirst,
  formatPcs,
  formatRupiah,
  hargaKainRate,
  hargaKainRateInfo,
  maklonFeeForColorLine,
  mrpDetailFor,
  poDisplayNo,
  isSyntheticSupplier,
  materialPoPaymentStatus,
} from "@/lib/mrp/derive";
import { countPendingMaterialPoForMrp, pendingMarker } from "@/lib/shell/badges";
import { ROLL_KG_ESTIMATE, VENDOR_PRODUKSI } from "@/lib/mrp/seed";
import { SysadminActionsBar } from "@/components/sysadmin/correction-dialog";
import { useSysadminMode } from "@/lib/shell/use-sysadmin-mode";
import { materialPoCorrections } from "@/components/sysadmin/procurement-corrections";
import type { ColorBreakdown, MaterialPO } from "@/lib/mrp/types";
import { PaidAdditionEntitasSection } from "@/components/finance/paid-addition-entitas-section";
import type { MrpDetail } from "@/lib/mrp/store";
import { FAKTUR_PAJAK_OPTIONS, fakturPajakFromSelect, fakturPajakLabel, fakturPajakToSelect } from "@/lib/mrp/fakturPajak";

/** Item 3 (feedback batch 2026-09-10, owner: "bisa ada juga untuk penggunaan rib serta harga di
 *  warna itu kalau ada kalau tidak ada berarti kosong"): rib (kg) dijumlah dari materialRows MRP
 *  ini yang cocok warna+lengan -- sumber SAMA seperti "Rib kg" di halaman PO Approval Procurement
 *  (materialGroupsByWarna, app/procurement/po-approval/page.tsx), cuma di-scope ke 1 warna/lengan
 *  di sini (bukan digabung semua lengan). Digeneralisasi (BAGIAN 2, Req 20) supaya field mana yang
 *  dijumlah bisa dipilih pemanggil -- dipakai juga untuk Kerah/Manset kg. */
function materialKgForColor(field: "ribKg" | "kerahKg" | "mansetKg", poId: string, c: ColorBreakdown, mrpDetails: MrpDetail[]): number {
  const detail = mrpDetailFor(poId, mrpDetails);
  if (!detail) return 0;
  return detail.materialRows.filter((m) => m.warna === c.warna && m.lengan === c.lengan).reduce((s, m) => s + m[field], 0);
}

function ribKgForColor(poId: string, c: ColorBreakdown, mrpDetails: MrpDetail[]): number {
  return materialKgForColor("ribKg", poId, c, mrpDetails);
}

function kerahKgForColor(poId: string, c: ColorBreakdown, mrpDetails: MrpDetail[]): number {
  return materialKgForColor("kerahKg", poId, c, mrpDetails);
}

function mansetKgForColor(poId: string, c: ColorBreakdown, mrpDetails: MrpDetail[]): number {
  return materialKgForColor("mansetKg", poId, c, mrpDetails);
}

/** Item BAGIAN 2 (Req 20) — Kerah/Manset kg cuma ditampilkan kalau ADA warna di PO ini yang
 *  benar-benar punya nilai (kategori "WANGKI MYNO"). */
function poHasKerahManset(po: MaterialPO, mrpDetails: MrpDetail[]): boolean {
  return po.colorBreakdown.some((c) => kerahKgForColor(po.mrpId, c, mrpDetails) > 0 || mansetKgForColor(po.mrpId, c, mrpDetails) > 0);
}

/** Harga/kg PER WARNA -- pakai hargaKainRateInfo yang sama dengan badge "Standar"/"PKS"/"Estimasi"
 *  di halaman Procurement, tapi di sini nilainya cuma ditampilkan kalau BENAR ada harga tercatat
 *  di Master Data (Standar/PKS) -- source "Estimasi" (fallback flat, tidak ada data harga sama
 *  sekali untuk supplier+warna ini) ditampilkan kosong ("—"), bukan angka tebakan. */
function hargaPerKgForColor(supplier: string, c: ColorBreakdown, hargaKain: Parameters<typeof hargaKainRateInfo>[0], hargaKainPks: Parameters<typeof hargaKainRateInfo>[1]): number | null {
  const kg = c.rollCount * ROLL_KG_ESTIMATE;
  const info = hargaKainRateInfo(hargaKain, hargaKainPks, supplier, c.warna, kg);
  return info.source === "Estimasi" ? null : info.rate;
}

/** Nilai material per baris warna = roll × ROLL_KG_ESTIMATE × harga/kg warna itu -- rumus yang SAMA dengan total PO
 *  (materialAmountForPo: tarif ditentukan dari total kg SEMUA lengan warna yang sama dalam PO ini), jadi penjumlahan
 *  baris selalu cocok dengan nilai PO. Dulu: total PO dibagi rata per roll sehingga semua warna tampil sama. */
function materialLineValue(po: MaterialPO, c: ColorBreakdown, hargaKain: Parameters<typeof hargaKainRate>[0], hargaKainPks: Parameters<typeof hargaKainRate>[1]): number {
  const kgWarna = po.colorBreakdown.filter((x) => x.warna === c.warna).reduce((sum, x) => sum + x.rollCount * ROLL_KG_ESTIMATE, 0);
  const rate = hargaKainRate(hargaKain, hargaKainPks, po.supplier, c.warna, kgWarna);
  return Math.round(c.rollCount * ROLL_KG_ESTIMATE * rate);
}

/** Panel "PO Material" — konten diekstrak dari halaman lama /finance/po-material,
 *  sekarang dipakai sebagai satu sub-tab di halaman gabungan /finance/po-approval. */
export function PoMaterialPanel() {
  const sysadminMode = useSysadminMode();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const materialPOs = useMrpStore((s) => s.materialPOs);
  const maklonPOs = useMrpStore((s) => s.maklonPOs);
  // Dipakai buat status gabungan (materialPoFullStatus) — BUKAN po.status mentah, yang cuma
  // pernah diisi "WAITING_INVOICE" saat PO dibuat dan tidak pernah di-update lagi (lihat
  // sendPoToFinance di lib/mrp/store.ts). Sebelumnya kolom Status di sini pakai po.status mentah
  // itu langsung, jadi PO Material yang sudah lunas/delivery/selesai di halaman Procurement tetap
  // kelihatan "WAITING INVOICE" selamanya di sini — status modul Procurement benar, tapi yang
  // "dilempar" ke Finance tidak pernah berubah. Sekarang pakai fungsi status gabungan yang sama
  // dengan Procurement (material-tracking, po-approval).
  const invoices = useMrpStore((s) => s.invoices);
  // Dulu ada konstanta ENTITIES lokal terpisah di sini (["PT Garmen Nusantara", "PT Adikarya"])
  // yang TIDAK SINKRON dengan ENTITAS_LIST di lib/mrp/seed.ts (daftar entitas berbeda!) — sekarang
  // keduanya pakai entitasList di store sebagai satu-satunya sumber (lihat Master Data > Finance).
  const entitasList = useMrpStore((s) => s.entitasList);
  const setMaterialPoEntity = useMrpStore((s) => s.setMaterialPoEntity);
  const setMaterialPoColorEntity = useMrpStore((s) => s.setMaterialPoColorEntity);
  const setMaterialPoFaktur = useMrpStore((s) => s.setMaterialPoFaktur);
  const setMaterialPoColorFaktur = useMrpStore((s) => s.setMaterialPoColorFaktur);
  // Approve per ID PO (bukan per vendor) -- supaya "approve per supplier" tidak ikut menyetujui PO
  // supplier lain milik vendor produksi yang sama (lihat approveMaterialPosByIdsAction).
  const approveMaterialPos = useMrpStore((s) => s.approveMaterialPos);
  // Item 3: sumber harga/kg per warna (rib dari mrpDetails.materialRows di atas).
  const hargaKain = useMrpStore((s) => s.hargaKain);
  const hargaKainPks = useMrpStore((s) => s.hargaKainPks);

  const [selectedMrpId, setSelectedMrpId] = useState<string>("");
  // `colorBreakdown[].entitas` di database SELALU sudah terisi default (entitas pertama secara
  // alfabet) sejak MRP diimport/PO dikirim ke Finance — kalau dropdown di bawah langsung
  // menampilkan c.entitas apa adanya, Finance tidak pernah benar-benar "memilih", cuma menyetujui
  // nilai default yang sudah kepasang duluan. Supaya Finance WAJIB klik pilih sendiri di layar
  // ini (tanpa mengubah default di sistem lain yang mengandalkan entitas selalu terisi — Laporan
  // HPP, split PO per entitas, dst), dropdown di bawah SENGAJA ditampilkan kosong sampai Finance
  // benar-benar meng-klik salah satu opsinya di SINI — dilacak lewat set client-side ini, bukan
  // field baru di database. Reload halaman = balik nampak kosong lagi (belum "disentuh" ulang),
  // itu trade-off yang disengaja dari pendekatan "cuma di layar approval Finance, bukan di data").
  const [touchedEntitas, setTouchedEntitas] = useState<Set<string>>(new Set());
  function colorEntitasKey(poId: string, warna: string, lengan: string) {
    return `${poId}|${warna}|${lengan}`;
  }
  // Filter "cuma tampilkan PO multi entitas" untuk daftar pending di bawah — lihat poIsMultiEntitas.
  const [onlyMultiEntitas, setOnlyMultiEntitas] = useState(false);

  // Item revisi 2026-09-17 (owner: "kalau 1 vendor produksi ditangani >1 supplier, jangan langsung
  // semua kartu PO-nya muncul sekaligus") -- dulu grup per vendor LANGSUNG me-render semua kartu
  // PO (1 per supplier+PO) sekaligus. Sekarang 2 tingkat navigasi tambahan: klik Vendor Produksi
  // dulu (dulu SELALU terbuka, sekarang di-collapse), baru muncul list-card ringkas per Supplier
  // (No PO/roll/nilai) -- klik salah satu supplier BARU tampil kartu pengisian entitas lengkap
  // (persis tampilan lama) untuk PO-PO supplier itu saja.
  //
  // Item revisi 2026-09-18 (owner: "master approval/card list untuk isi entitas acuannya harusnya
  // Vendor Supplier (Material) dulu, baru turun ke vendor produksi") -- hierarki DIBALIK dari
  // Vendor Produksi->Supplier jadi Supplier->Vendor Produksi, supaya konsisten dengan tree "PO
  // Material disetujui" di bawah (approvedMrpSummaries, sudah lebih dulu pakai urutan Supplier->
  // Vendor Produksi). expandedSupplierPending sekarang level LUAR (Supplier), expandedVendorPending
  // level DALAM (Vendor Produksi di dalam 1 supplier) -- namanya dipertahankan, cuma perannya
  // ditukar, supaya diff minimal.
  const [expandedSupplierPending, setExpandedSupplierPending] = useState<string | null>(null);
  const [expandedVendorPending, setExpandedVendorPending] = useState<string | null>(null);

  // Item revisi 2026-09-17 (owner: "PO Material disetujui digrouping level MRP -> Supplier ->
  // Vendor Produksi, kolom Supplier/Vendor dipisah") -- dulu DataTable flat 1 baris per PO dengan
  // kolom gabungan "Supplier / vendor". Sekarang tabel pohon 3 tingkat, gaya visual sama dengan
  // tree Purchase Order (app/procurement/po-approval/page.tsx).

  // Entitas sekarang disimpan PER WARNA (po.colorBreakdown[].entitas) — bukan cuma per PO — jadi
  // "sudah pilih entitas" dicek langsung dari data itu (bukan state lokal terpisah yang gampang
  // desync). Satu PO bisa gabung sampai puluhan warna (dari supplier+vendor produksi yang sama),
  // dan tiap warna BISA beda entitas — lihat dropdown per-baris di bawah. setMaterialPoEntity
  // (dropdown di header PO) tetap ada sebagai cara cepat "set semua warna PO ini ke entitas X
  // sekaligus", baru warna yang perlu beda di-override satu-satu lewat dropdown per-baris —
  // splitMaterialPoByEntitas otomatis memecah PO jadi beberapa PO approved terpisah per entitas
  // begitu approve, jadi tidak perlu approve manual per grup entitas.
  // "Sudah punya entitas" sekarang berarti "sudah di-KLIK Finance di layar ini" (touchedEntitas),
  // bukan cuma "field-nya kebetulan sudah terisi default" — lihat catatan di touchedEntitas.
  function poHasAllEntitas(po: MaterialPO) {
    return po.colorBreakdown.every((c) => !!c.entitas && touchedEntitas.has(colorEntitasKey(po.id, c.warna, c.lengan)));
  }
  // Faktur pajak (owner 2026-12-17): dipilih bersama entitas. Tanpa nilai bawaan: undefined = belum dipilih, jadi tidak perlu penanda "sudah diklik" seperti entitas.
  function poHasAllFaktur(po: MaterialPO) {
    return po.colorBreakdown.every((c) => c.fakturPajak !== undefined);
  }
  function poBulkFakturValue(po: MaterialPO): "" | "ya" | "tidak" {
    const distinct = new Set(po.colorBreakdown.map((c) => fakturPajakToSelect(c.fakturPajak)));
    return distinct.size === 1 ? Array.from(distinct)[0] : "";
  }
  function poIsMultiFaktur(po: MaterialPO): boolean {
    return new Set(po.colorBreakdown.map((c) => c.fakturPajak).filter((v) => v !== undefined)).size > 1;
  }
  function poBulkEntitasValue(po: MaterialPO) {
    // JANGAN filter dulu sebelum cek distinctness — kalau di-filter Boolean duluan, warna yang
    // BELUM dipilih entitasnya (undefined) jadi tidak ikut dihitung, jadi dropdown bulk bisa
    // salah nunjuk "sudah terisi 1 entitas" padahal masih ada warna lain yang kosong.
    if (!po.colorBreakdown.every((c) => touchedEntitas.has(colorEntitasKey(po.id, c.warna, c.lengan)))) return "";
    const distinct = new Set(po.colorBreakdown.map((c) => c.entitas ?? ""));
    if (distinct.size !== 1) return "";
    const only = Array.from(distinct)[0];
    return only || "";
  }

  const openPOs = materialPOs.filter((po) => po.status !== "CANCELLED" && !isSyntheticSupplier(po.supplier));
  // Matriks Approval PO (migration 0055): Finance (FAT Manager) hanya menyetujui PO yang SEDANG GILIRAN-nya
  // (langkah Level 3) -- PO yang masih menunggu Procurement/SCM/GM belum muncul di sini.
  const pending = openPOs.filter((po) => !po.approved && poApprovalState(po).pendingRoles.includes("finance"));
  // Riwayat = PO yang sudah disetujui penuh + PO yang belum final dan BUKAN sedang giliran Finance (Finance sudah lewat tapi masih
  // menunggu SCM/GM, atau belum sampai giliran Finance, atau ditolak) -- tetap tampil dengan status menunggu, tidak "menghilang".
  const approved = openPOs.filter((po) => po.approved || (!poApprovalState(po).legacy && !poApprovalState(po).pendingRoles.includes("finance")));

  const pendingMrpIds = Array.from(new Set(pending.map((p) => p.mrpId)));
  const selectable = mrpDetails.filter((d) => pendingMrpIds.includes(d.mrp.id));

  useEffect(() => {
    if (mounted && (!selectedMrpId || !pendingMrpIds.includes(selectedMrpId))) {
      setSelectedMrpId(pendingMrpIds[0] ?? "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mounted, pendingMrpIds.join(",")]);

  if (!mounted) return null;

  // PO dianggap "multi entitas" kalau warna2-nya BENAR sudah dipecah ke >1 entitas berbeda (bukan
  // cuma karena belum dipilih Finance) — cuma relevan untuk PO yang masih pending, karena
  // splitMaterialPoByEntitas otomatis memecah PO jadi 1-entitas-per-PO begitu di-approve.
  function poIsMultiEntitas(po: MaterialPO): boolean {
    return new Set(po.colorBreakdown.map((c) => c.entitas).filter(Boolean)).size > 1;
  }

  const detail = mrpDetails.find((d) => d.mrp.id === selectedMrpId);
  const scopedPendingAll = pending.filter((p) => p.mrpId === selectedMrpId);
  const withoutEntity = scopedPendingAll.filter((p) => !poHasAllEntitas(p)).length;
  const withoutFaktur = scopedPendingAll.filter((p) => !poHasAllFaktur(p)).length;
  const multiEntitasCount = scopedPendingAll.filter(poIsMultiEntitas).length;
  const scopedPending = onlyMultiEntitas ? scopedPendingAll.filter(poIsMultiEntitas) : scopedPendingAll;

  // Item revisi 2026-09-18: grup luar sekarang per Supplier (Vendor Material) -- lihat catatan di
  // expandedSupplierPending/expandedVendorPending di atas.
  const grouped = new Map<string, MaterialPO[]>();
  for (const po of scopedPending) {
    const arr = grouped.get(po.supplier) ?? [];
    arr.push(po);
    grouped.set(po.supplier, arr);
  }

  function chooseEntityBulk(poId: string, entitas: string) {
    if (!entitas) return;
    setMaterialPoEntity(poId, entitas);
    const po = openPOs.find((p) => p.id === poId);
    if (po) {
      setTouchedEntitas((prev) => {
        const next = new Set(prev);
        for (const c of po.colorBreakdown) next.add(colorEntitasKey(poId, c.warna, c.lengan));
        return next;
      });
    }
  }

  function chooseFakturBulk(poId: string, value: string) {
    const v = fakturPajakFromSelect(value);
    if (v === undefined) return;
    setMaterialPoFaktur(poId, v).catch(() => {});
  }

  function chooseFakturForColor(poId: string, warna: string, lengan: MaterialPO["lengan"], value: string) {
    const v = fakturPajakFromSelect(value);
    if (v === undefined) return;
    setMaterialPoColorFaktur(poId, warna, lengan, v).catch(() => {});
  }

  function chooseFakturForPos(pos: MaterialPO[], value: string) {
    for (const po of pos) chooseFakturBulk(po.id, value);
  }

  function chooseEntityForColor(poId: string, warna: string, lengan: MaterialPO["lengan"], entitas: string) {
    if (!entitas) return;
    setMaterialPoColorEntity(poId, warna, lengan, entitas);
    setTouchedEntitas((prev) => new Set(prev).add(colorEntitasKey(poId, warna, lengan)));
  }

  // Item 10.3: "Approve semua PO MRP ini" -- loop approveVendorMaterialPos per vendor dari MRP
  // terpilih (BUKAN approveAllMaterialPos(), yang approve SEMUA MRP di seluruh app).
  // Item revisi 2026-09-18: `grouped.keys()` sekarang berisi SUPPLIER (bukan vendor lagi, lihat
  // catatan di atas) -- vendor unik dihitung langsung dari scopedPending supaya tidak berubah
  // perilaku (approve tetap per vendor produksi, action-nya memang scoped begitu).
  function approveAllForMrp() {
    approveMaterialPos(selectedMrpId, scopedPending.map((p) => p.id));
  }

  // Set entitas SEMUA PO milik 1 supplier sekaligus (level supplier) -- tanpa ini approve per
  // supplier praktis tidak bisa dipakai karena tiap warna di tiap PO harus dipilih entitasnya dulu.
  function chooseEntityForPos(pos: MaterialPO[], entitas: string) {
    for (const po of pos) chooseEntityBulk(po.id, entitas);
  }

  // Riwayat PO Material (pola PPIC): satu tabel bersama, kelompok bawaan No MRP > Supplier, rincian warna di panel samping.
  const vendorLabel = (p: MaterialPO) => VENDOR_PRODUKSI[p.vendorProduksi]?.name ?? p.vendorProduksi;
  // Status kolom Riwayat (owner 2026-12-12): hanya sudah dibayar atau belum (materialPoPaymentStatus).
  const statusOf = (p: MaterialPO) =>
    materialPoPaymentStatus(p, invoices) === "PAID" ? { tone: "success" as const, label: "Paid" } : { tone: "warning" as const, label: "Unpaid" };
  // Gaya label status sama dengan Riwayat PV Procurement (owner 2026-12-12): selebar sama, bergaris tipis, satu status per baris (jumlah ditulis
  // kalau satu kelompok berisi lebih dari satu status). Unpaid kuning, Paid hijau (owner 2026-12-12).
  const statusPill = (label: string, tone: "success" | "warning", text: string = label) => (
    <StatusPill key={label} tone={tone} className="w-[110px] justify-center whitespace-nowrap border border-current/40">
      {text}
    </StatusPill>
  );
  const STATUS_URUTAN = ["Unpaid", "Paid"];
  const mrpOrder = new Map(
    approved
      .map((p) => p.mrpId)
      .filter((v, i, arr) => arr.indexOf(v) === i)
      .sort((a, b) => compareNewestFirst(mrpDetails.find((d) => d.mrp.id === a)?.dates?.created, a, mrpDetails.find((d) => d.mrp.id === b)?.dates?.created, b))
      .map((id, i) => [id, i] as const)
  );
  const historyRows = [...approved].sort((a, b) => (mrpOrder.get(a.mrpId) ?? 0) - (mrpOrder.get(b.mrpId) ?? 0));
  const maklonValueOf = (p: MaterialPO) => p.colorBreakdown.reduce((a, c) => a + maklonFeeForColorLine(p, c, maklonPOs, mrpDetails), 0);
  const historyColumns: ColumnDef<MaterialPO>[] = [
    { key: "sysadmin", label: "Aksi Sysadmin", default: true, sysadmin: true, render: (p) => <SysadminActionsBar compact actions={materialPoCorrections(p)} /> },
    { key: "mrp", label: "No. MRP", default: false, render: (p) => <span className="font-mono">{p.mrpId}</span> },
    { key: "supplier", label: "Supplier", default: false, render: (p) => p.supplier },
    { key: "po", label: "No PO", default: false, render: (p) => <span className="font-mono" title={p.id}>{poDisplayNo(p.id, p.entity)}</span> },
    { key: "entitas", label: "Entitas", default: false, render: (p) => p.entity ?? "—" },
    { key: "faktur", label: "Faktur pajak", default: false, render: (p) => (p.fakturPajak === undefined ? "—" : fakturPajakLabel(p.fakturPajak)) },
    { key: "roll", label: "Jumlah Roll Material", default: true, align: "right", aggregate: aggSum((p) => p.rollCount, (n) => <span className="font-semibold">{n.toLocaleString("id-ID")}</span>), render: (p) => <span className="font-mono">{p.rollCount}</span> },
    { key: "nilai", label: "Nilai Material", default: true, align: "right", aggregate: aggSum((p) => p.amount, (n) => <span className="font-semibold">{formatRupiah(n)}</span>), render: (p) => <span className="font-mono">{formatRupiah(p.amount)}</span> },
    {
      key: "maklon",
      label: "Nilai Maklon Produksi",
      default: true,
      align: "right",
      info: { title: "Nilai Maklon Produksi", body: "Estimasi biaya maklon produksi (ongkos jahit) untuk warna-warna di PO material ini, dari PO Maklon vendor produksinya. Sama dengan kolom \"Biaya maklon (estimasi)\" di rincian warna." },
      aggregate: aggSum(maklonValueOf, (n) => <span className="font-semibold">{formatRupiah(n)}</span>),
      render: (p) => <span className="font-mono">{formatRupiah(maklonValueOf(p))}</span>,
    },
    {
      key: "status",
      label: "Status",
      default: true,
      // Baris kelompok (No. MRP / Supplier): satu label per status di baris sendiri, mis. "12 Unpaid" lalu "5 Paid" (owner 2026-12-12).
      aggregate: (rows: MaterialPO[]) => {
        const counts = new Map<string, number>();
        for (const r of rows) counts.set(statusOf(r).label, (counts.get(statusOf(r).label) ?? 0) + 1);
        const entries = Array.from(counts).sort((a, b) => STATUS_URUTAN.indexOf(a[0]) - STATUS_URUTAN.indexOf(b[0]));
        return (
          <span className="inline-flex flex-col items-end gap-1 align-middle">
            {entries.map(([label, n]) => statusPill(label, label === "Paid" ? "success" : "warning", entries.length > 1 ? `${n} ${label}` : label))}
          </span>
        );
      },
      render: (p) => statusPill(statusOf(p).label, statusOf(p).tone),
    },
  ];
  // Rincian warna PO: tabel yang sama gayanya dengan rincian PO Material di Purchase Order Procurement (owner 2026-12-12): header gelap, garis tiap
  // kolom dan baris, Warna dan Lengan di kolom sendiri, baris Total biru. Kolom khusus Finance (Rib/Kerah/Manset, nilai material dan biaya maklon
  // estimasi) tetap ada.
  const renderHistoryDetail = (p: MaterialPO) => {
    const showKerahManset = poHasKerahManset(p, mrpDetails);
    const kg = (n: number) => n.toLocaleString("id-ID", { maximumFractionDigits: 2 });
    const sel = "border-b border-r border-[#CBD5DF] px-3 py-2 last:border-r-0";
    const selTotal = "border-r border-t-2 border-r-[#CBD5DF] border-t-accent-blue px-3 py-2 last:border-r-0";
    const headers: { label: string; right: boolean }[] = [
      { label: "Warna", right: false },
      { label: "Lengan", right: false },
      { label: "Roll", right: true },
      { label: "Rib (kg)", right: true },
      ...(showKerahManset ? [{ label: "Kerah (kg)", right: true }, { label: "Manset (kg)", right: true }] : []),
      { label: "Harga/Kg", right: true },
      { label: "Nilai Material (estimasi)", right: true },
      { label: "Biaya Maklon (estimasi)", right: true },
      { label: "Entitas", right: false },
    ];
    // Kolom penyela baris Total (setelah Roll, sebelum Nilai Material): Rib, [Kerah, Manset], Harga/Kg.
    const gapCols = 2 + (showKerahManset ? 2 : 0);
    return (
      <div className="overflow-hidden rounded-md border border-[#CBD5DF] bg-white">
        <table className="w-full border-collapse font-sans text-[11.5px] text-[#31414F]">
          <thead>
            <tr className="bg-[#0E1525] text-[10px] font-semibold uppercase tracking-wider text-[#94A3B8]">
              {headers.map((h) => (
                <th key={h.label} className={"border-r border-[#334155] px-3 py-2.5 font-semibold last:border-r-0 " + (h.right ? "text-right" : "text-left")}>
                  {h.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {p.colorBreakdown.map((c, i) => {
              const hargaPerKg = hargaPerKgForColor(p.supplier, c, hargaKain, hargaKainPks);
              return (
                <tr key={i}>
                  <td className={sel + " font-medium"}>{c.warna}</td>
                  <td className={sel}>{c.lengan}</td>
                  <td className={sel + " text-right font-mono"}>{c.rollCount}</td>
                  <td className={sel + " text-right font-mono"}>{kg(ribKgForColor(p.mrpId, c, mrpDetails))}</td>
                  {showKerahManset && <td className={sel + " text-right font-mono"}>{kg(kerahKgForColor(p.mrpId, c, mrpDetails))}</td>}
                  {showKerahManset && <td className={sel + " text-right font-mono"}>{kg(mansetKgForColor(p.mrpId, c, mrpDetails))}</td>}
                  <td className={sel + " text-right font-mono"}>{hargaPerKg != null ? formatRupiah(hargaPerKg) : "—"}</td>
                  <td className={sel + " text-right font-mono"}>{formatRupiah(materialLineValue(p, c, hargaKain, hargaKainPks))}</td>
                  <td className={sel + " text-right font-mono"}>{formatRupiah(maklonFeeForColorLine(p, c, maklonPOs, mrpDetails))}</td>
                  <td className={sel}>{c.entitas ?? "—"}</td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr className="bg-info-bg font-semibold text-info-fg">
              <td className={selTotal}>Total</td>
              <td className={selTotal} />
              <td className={selTotal + " text-right font-mono"}>{Math.round(p.colorBreakdown.reduce((n, c) => n + c.rollCount, 0) * 100) / 100}</td>
              {Array.from({ length: gapCols }, (_, i) => (
                <td key={i} className={selTotal} />
              ))}
              <td className={selTotal + " text-right font-mono"}>{formatRupiah(p.amount)}</td>
              <td className={selTotal + " text-right font-mono"}>{formatRupiah(maklonValueOf(p))}</td>
              <td className={selTotal} />
            </tr>
          </tfoot>
        </table>
      </div>
    );
  };

  return (
    <>
      {entitasList.length === 0 && (
        <div className="rounded-lg border border-[#F0DFC2] bg-warning-bg px-5 py-3 font-sans text-[11.5px] leading-[1.5] text-warning-fg">
          Belum ada daftar entitas — dropdown &quot;pilih entitas&quot; di bawah masih kosong sampai diisi dulu. Buka{" "}
          <Link href="/finance/master-data" className="font-semibold underline">
            Master Data → Entitas
          </Link>{" "}
          untuk menambahkan.
        </div>
      )}
      <PaidAdditionEntitasSection />
      <div className="flex items-center gap-3 rounded-lg border border-border-subtle bg-surface-card px-4 py-3.5">
        <div>
          <div className="font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">No MRP (menunggu approval)</div>
          <select
            value={selectedMrpId}
            onChange={(e) => {
              setSelectedMrpId(e.target.value);
            }}
            className="mt-1 rounded-md border border-[#DDE4EB] px-[11px] py-[9px] font-sans text-[12.5px] font-medium text-text-primary"
          >
            <option value="">— pilih MRP —</option>
            {selectable.map((d) => (
              <option key={d.mrp.id} value={d.mrp.id}>
                {d.mrp.id} · {formatPcs(d.mrp.qty)} pcs{pendingMarker(countPendingMaterialPoForMrp(d.mrp.id, materialPOs), "PO belum di-approve")}
              </option>
            ))}
          </select>
        </div>
        {withoutEntity > 0 && <StatusPill tone="warning">{withoutEntity} PO belum pilih entitas</StatusPill>}
        {withoutFaktur > 0 && <StatusPill tone="warning">{withoutFaktur} PO belum pilih faktur pajak</StatusPill>}
        {multiEntitasCount > 0 && (
          <button
            onClick={() => setOnlyMultiEntitas((v) => !v)}
            title="Filter cuma PO yang warna-nya sudah kepecah ke lebih dari 1 entitas"
            className={
              "rounded-md border px-2.5 py-[6px] font-sans text-[11px] font-semibold " +
              (onlyMultiEntitas ? "border-transparent bg-rework-bg text-rework-fg" : "border-[#CBD5DF] bg-white text-action-primary")
            }
          >
            {onlyMultiEntitas ? "✕ " : ""}Multi Entitas ({multiEntitasCount})
          </button>
        )}
        {scopedPending.length > 0 && (
          <button
            onClick={approveAllForMrp}
            disabled={withoutEntity > 0 || withoutFaktur > 0}
            title={withoutEntity > 0 ? `${withoutEntity} PO di MRP ini belum pilih entitas -- lengkapi dulu` : withoutFaktur > 0 ? `${withoutFaktur} PO di MRP ini belum pilih faktur pajak -- lengkapi dulu` : undefined}
            className="ml-auto rounded-md bg-success px-3.5 py-[9px] font-sans text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
          >
            Approve semua PO MRP ini ({scopedPending.length})
          </button>
        )}
      </div>

      {/* Item revisi 2026-09-17 (owner: "hide saja") -- disembunyikan, BUKAN dihapus, siapa tau
         dibutuhkan lagi ke depannya. Badge "N PO belum pilih entitas" di atas + disable tombol
         approve tetap jalan (sumber kebenaran validasi TIDAK di sini), ini murni daftar ID PO-nya. */}
      {false && withoutEntity > 0 && (
        <div className="rounded-lg border border-[#F0DFC2] bg-warning-bg px-5 py-3 font-sans text-[11.5px] leading-[1.5] text-warning-fg">
          PO belum bisa di-approve, entitas belum lengkap: {scopedPendingAll.filter((p) => !poHasAllEntitas(p)).map((p) => p.id).join(", ")}
        </div>
      )}

      {!detail && (
        <div className="rounded-lg border border-border-subtle bg-surface-card px-5 py-8 text-center font-sans text-xs text-text-muted">
          Tidak ada PO material menunggu approval saat ini.
        </div>
      )}

      {detail && (
        <div className="overflow-hidden rounded-lg border border-[#CFE0EF] bg-[#F5F9FE]">
          {/* Item revisi 2026-09-18: level LUAR sekarang Supplier (Vendor Material), level DALAM
             Vendor Produksi -- dibalik dari sebelumnya (Vendor Produksi->Supplier), lihat catatan
             di expandedSupplierPending/expandedVendorPending & `grouped` di atas. */}
          {Array.from(grouped.entries()).map(([supplier, pos]) => {
            const supplierWithoutEntity = pos.filter((p) => !poHasAllEntitas(p));
            const supplierWithoutFaktur = pos.filter((p) => !poHasAllFaktur(p));
            const supplierMaterialTotal = pos.reduce((a, p) => a + p.amount, 0);
            const supplierMaklonTotal = pos.reduce((a, p) => a + p.colorBreakdown.reduce((s, c) => s + maklonFeeForColorLine(p, c, maklonPOs, mrpDetails), 0), 0);
            const supplierRollTotal = pos.reduce((a, p) => a + p.rollCount, 0);
            const supplierOpen = expandedSupplierPending === supplier;

            const vendorGroups = new Map<string, MaterialPO[]>();
            for (const po of pos) {
              const arr = vendorGroups.get(po.vendorProduksi) ?? [];
              arr.push(po);
              vendorGroups.set(po.vendorProduksi, arr);
            }

            return (
              <div key={supplier} className="border-b border-[#CFE0EF] last:border-b-0">
                <div
                  onClick={() => {
                    setExpandedSupplierPending(supplierOpen ? null : supplier);
                    setExpandedVendorPending(null);
                  }}
                  className="flex cursor-pointer flex-wrap items-center gap-2.5 border-b-2 border-accent-blue bg-info-bg px-5 py-[11px] font-sans text-[11px] font-semibold uppercase tracking-wider text-info-fg hover:bg-[#E2EDFC]"
                >
                  <span>{supplierOpen ? "▾" : "▸"}</span>
                  <span>{supplier}</span>
                  <span className="font-sans text-[10.5px] font-normal normal-case tracking-normal text-info-fg/70">
                    {vendorGroups.size} vendor · {pos.length} PO
                  </span>
                  <div className="ml-auto flex items-center gap-2 normal-case tracking-normal">
                    {/* Level supplier: set entitas semua PO supplier ini sekaligus, lalu approve
                       HANYA PO milik supplier ini (approve per ID, bukan per vendor produksi). */}
                    <select
                      value=""
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => chooseEntityForPos(pos, e.target.value)}
                      title="Set entitas untuk SEMUA PO & warna milik supplier ini sekaligus"
                      className="rounded-md border border-accent-blue/60 bg-white px-2 py-[5px] font-sans text-[11px] font-medium text-text-primary"
                    >
                      <option value="">{supplierWithoutEntity.length === 0 ? "✓ entitas lengkap — ubah semua…" : "— set entitas semua PO supplier —"}</option>
                      {entitasList.map((e) => (
                        <option key={e.id} value={e.nama}>
                          {e.nama}
                        </option>
                      ))}
                    </select>
                    <select
                      value=""
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => chooseFakturForPos(pos, e.target.value)}
                      title="Set faktur pajak untuk SEMUA PO & warna milik supplier ini sekaligus"
                      className="rounded-md border border-accent-blue/60 bg-white px-2 py-[5px] font-sans text-[11px] font-medium text-text-primary"
                    >
                      <option value="">{supplierWithoutFaktur.length === 0 ? "✓ faktur pajak lengkap — ubah semua…" : "— set faktur pajak semua PO supplier —"}</option>
                      {FAKTUR_PAJAK_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        approveMaterialPos(selectedMrpId, pos.map((p) => p.id));
                      }}
                      disabled={supplierWithoutEntity.length > 0 || supplierWithoutFaktur.length > 0}
                      title={
                        supplierWithoutEntity.length > 0
                          ? `${supplierWithoutEntity.length} PO supplier ini belum pilih entitas -- lengkapi dulu`
                          : supplierWithoutFaktur.length > 0
                            ? `${supplierWithoutFaktur.length} PO supplier ini belum pilih faktur pajak -- lengkapi dulu`
                            : `Approve ${pos.length} PO milik ${supplier} saja`
                      }
                      className="rounded-md bg-success px-2.5 py-[6px] font-sans text-[11px] font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Approve supplier ini ({pos.length} PO)
                    </button>
                  </div>
                </div>

                {supplierOpen && (
                <div className="flex flex-col gap-2 px-3.5 py-3">
                  {Array.from(vendorGroups.entries()).map(([vendor, vendorPos]) => {
                    const vendorKey = `${supplier}::${vendor}`;
                    const vendorOpen = expandedVendorPending === vendorKey;
                    const vendorRoll = vendorPos.reduce((a, p) => a + p.rollCount, 0);
                    const vendorNilai = vendorPos.reduce((a, p) => a + p.amount, 0);
                    const vendorNeedsEntity = vendorPos.some((p) => !poHasAllEntitas(p));
                    const vendorNeedsFaktur = vendorPos.some((p) => !poHasAllFaktur(p));
                    return (
                      <div key={vendorKey} className="overflow-hidden rounded-md border border-[#CFE0EF] bg-white">
                        <div
                          role="button"
                          tabIndex={0}
                          onClick={() => setExpandedVendorPending(vendorOpen ? null : vendorKey)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              setExpandedVendorPending(vendorOpen ? null : vendorKey);
                            }
                          }}
                          className="flex w-full cursor-pointer items-center gap-3 px-4 py-[10px] text-left hover:bg-info-bg/60"
                        >
                          <span className="text-info-fg">{vendorOpen ? "▾" : "▸"}</span>
                          <span className="font-sans text-xs font-semibold text-text-primary">→ {VENDOR_PRODUKSI[vendor]?.name ?? vendor}</span>
                          <span className="font-mono text-[10.5px] text-text-muted">{vendorPos.map((p) => p.id).join(", ")}</span>
                          <span className="ml-auto font-mono text-xs">{vendorRoll} roll</span>
                          <span className="font-mono text-xs font-medium">{formatRupiah(vendorNilai)}</span>
                          {vendorNeedsEntity && <StatusPill tone="warning">Entitas belum lengkap</StatusPill>}
                          {vendorNeedsFaktur && <StatusPill tone="warning">Faktur pajak belum lengkap</StatusPill>}
                          {/* Level vendor produksi (di dalam 1 supplier): approve PO vendor ini saja. */}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              approveMaterialPos(selectedMrpId, vendorPos.map((p) => p.id));
                            }}
                            disabled={vendorNeedsEntity || vendorNeedsFaktur}
                            title={vendorNeedsEntity ? "Lengkapi entitas PO vendor ini dulu" : vendorNeedsFaktur ? "Lengkapi faktur pajak PO vendor ini dulu" : `Approve ${vendorPos.length} PO vendor ini saja`}
                            className="rounded-md bg-success px-2.5 py-[5px] font-sans text-[11px] font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            Approve
                          </button>
                        </div>
                        {vendorOpen && (
                <div className="flex flex-col gap-2.5 border-t border-[#CFE0EF] bg-[#F8FBFF] px-3.5 py-3">
                  {vendorPos.map((po) => {
                    const poMaklonTotal = po.colorBreakdown.reduce((a, c) => a + maklonFeeForColorLine(po, c, maklonPOs, mrpDetails), 0);
                    const hasEntity = poHasAllEntitas(po);
                    const bulkValue = poBulkEntitasValue(po);
                    const showKerahManset = poHasKerahManset(po, mrpDetails);
                    const gridColsClass = showKerahManset ? "grid-cols-10" : "grid-cols-8";
                    const bulkFaktur = poBulkFakturValue(po);
                    return (
                      // Tiap PO jadi kartu putih tersendiri (border + shadow) di atas latar abu
                      // vendor-group — supaya jelas terlihat sebagai unit terpisah, tidak
                      // menyatu dengan PO di atas/bawahnya seperti sebelumnya.
                      <div key={po.id} className="overflow-hidden rounded-md border border-[#CFE0EF] bg-white shadow-[0_1px_3px_rgba(11,19,27,.06)]">
                        <div className="grid items-center gap-2 px-4 py-[11px]" style={{ gridTemplateColumns: "110px 1fr 90px 120px 170px 200px" }}>
                          <span className="font-mono font-medium text-xs text-[#31414F]">{po.id}</span>
                          <span className="flex items-center gap-1.5 font-sans text-xs text-[#31414F]">
                            {po.supplier}
                            {poIsMultiEntitas(po) && <StatusPill tone="rework">MULTI ENTITAS</StatusPill>}
                            {poIsMultiFaktur(po) && <StatusPill tone="rework">BEDA FAKTUR PAJAK</StatusPill>}
                          </span>
                          <span className="text-right font-mono text-xs">{po.rollCount} roll</span>
                          <span className="text-right font-mono text-xs">{formatRupiah(po.amount)}</span>
                          <select
                            value={bulkValue}
                            onChange={(e) => chooseEntityBulk(po.id, e.target.value)}
                            title="Set entitas untuk SEMUA warna di PO ini sekaligus — warna yang perlu beda bisa di-override satu-satu di tabel di bawah"
                            className={
                              "rounded-md border-2 px-2 py-[5px] font-sans text-[11px] font-medium text-text-primary " +
                              (hasEntity ? "border-accent-blue" : "border-accent-blue/50")
                            }
                          >
                            <option value="">{po.colorBreakdown.some((c) => c.entitas) ? "— multi entitas —" : "— pilih entitas (semua warna) —"}</option>
                            {entitasList.map((e) => (
                              <option key={e.id} value={e.nama}>
                                {e.nama}
                              </option>
                            ))}
                          </select>
                          <select
                            value={bulkFaktur}
                            onChange={(e) => chooseFakturBulk(po.id, e.target.value)}
                            title="Set faktur pajak untuk SEMUA warna di PO ini sekaligus — warna yang perlu beda bisa di-override satu-satu di tabel di bawah"
                            className={"rounded-md border-2 px-2 py-[5px] font-sans text-[11px] font-medium text-text-primary " + (poHasAllFaktur(po) ? "border-accent-blue" : "border-accent-blue/50")}
                          >
                            <option value="">{po.colorBreakdown.some((c) => c.fakturPajak !== undefined) ? "— faktur pajak berbeda —" : "— pilih faktur pajak (semua warna) —"}</option>
                            {FAKTUR_PAJAK_OPTIONS.map((o) => (
                              <option key={o.value} value={o.value}>
                                {o.label}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="mx-4 mb-3 overflow-hidden rounded-md border border-[#F1F4F7]">
                          <div className={`grid ${gridColsClass} gap-2 bg-[#FAFBFC] px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted`}>
                            <span>Warna / lengan</span>
                            <span className="text-right">Roll</span>
                            <span className="text-right">Rib (kg)</span>
                            {showKerahManset && <span className="text-right">Kerah (kg)</span>}
                            {showKerahManset && <span className="text-right">Manset (kg)</span>}
                            <span className="text-right">Harga/Kg</span>
                            <span className="text-right">Nilai material</span>
                            <span className="text-right">Biaya maklon</span>
                            <span>Entitas</span>
                            <span>Faktur pajak</span>
                          </div>
                          {po.colorBreakdown.map((c, i) => {
                            const hargaPerKg = hargaPerKgForColor(po.supplier, c, hargaKain, hargaKainPks);
                            return (
                            <div key={i} className={`grid ${gridColsClass} items-center gap-2 border-t border-[#F1F4F7] px-3 py-1.5 font-sans text-[11.5px] text-[#31414F]`}>
                              <span>
                                {c.warna} · {c.lengan}
                              </span>
                              <span className="text-right font-mono">{c.rollCount}</span>
                              <span className="text-right font-mono">{ribKgForColor(po.mrpId, c, mrpDetails).toLocaleString("id-ID", { maximumFractionDigits: 2 })}</span>
                              {showKerahManset && (
                                <span className="text-right font-mono">{kerahKgForColor(po.mrpId, c, mrpDetails).toLocaleString("id-ID", { maximumFractionDigits: 2 })}</span>
                              )}
                              {showKerahManset && (
                                <span className="text-right font-mono">{mansetKgForColor(po.mrpId, c, mrpDetails).toLocaleString("id-ID", { maximumFractionDigits: 2 })}</span>
                              )}
                              <span className="text-right font-mono">{hargaPerKg != null ? formatRupiah(hargaPerKg) : "—"}</span>
                              <span className="text-right font-mono">{formatRupiah(materialLineValue(po, c, hargaKain, hargaKainPks))}</span>
                              <span className="text-right font-mono">{formatRupiah(maklonFeeForColorLine(po, c, maklonPOs, mrpDetails))}</span>
                              <select
                                value={touchedEntitas.has(colorEntitasKey(po.id, c.warna, c.lengan)) ? c.entitas ?? "" : ""}
                                onChange={(e) => chooseEntityForColor(po.id, c.warna, c.lengan, e.target.value)}
                                className={
                                  "rounded-md border px-1.5 py-1 font-sans text-[10.5px] font-medium text-text-primary " +
                                  (touchedEntitas.has(colorEntitasKey(po.id, c.warna, c.lengan)) ? "border-accent-blue/60" : "border-warning")
                                }
                              >
                                <option value="">— pilih —</option>
                                {entitasList.map((e) => (
                                  <option key={e.id} value={e.nama}>
                                    {e.nama}
                                  </option>
                                ))}
                              </select>
                              <select
                                value={fakturPajakToSelect(c.fakturPajak)}
                                onChange={(e) => chooseFakturForColor(po.id, c.warna, c.lengan, e.target.value)}
                                className={"rounded-md border px-1.5 py-1 font-sans text-[10.5px] font-medium text-text-primary " + (c.fakturPajak !== undefined ? "border-accent-blue/60" : "border-warning")}
                              >
                                <option value="">— pilih —</option>
                                {FAKTUR_PAJAK_OPTIONS.map((o) => (
                                  <option key={o.value} value={o.value}>
                                    {o.label}
                                  </option>
                                ))}
                              </select>
                            </div>
                            );
                          })}
                          <div className={`grid ${gridColsClass} gap-2 border-t-2 border-accent-blue bg-info-bg px-3 py-1.5 font-sans text-[11.5px] font-semibold text-info-fg`}>
                            <span>Subtotal PO {po.id}</span>
                            <span className="text-right font-mono">{po.rollCount} roll</span>
                            <span />
                            {showKerahManset && <span />}
                            {showKerahManset && <span />}
                            <span />
                            <span className="text-right font-mono">{formatRupiah(po.amount)}</span>
                            <span className="text-right font-mono">{formatRupiah(poMaklonTotal)}</span>
                            <span />
                            <span />
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
                        )}
                      </div>
                    );
                  })}
                </div>
                )}

                <div className="flex flex-wrap items-center gap-4 border-t-2 border-accent-blue bg-info-bg px-5 py-[10px] font-sans text-[11px] font-semibold text-info-fg">
                  <span>Total supplier {supplier}:</span>
                  <span>Roll: {supplierRollTotal}</span>
                  <span>Material: {formatRupiah(supplierMaterialTotal)}</span>
                  <span>Maklon: {formatRupiah(supplierMaklonTotal)}</span>
                  <span>Total: {formatRupiah(supplierMaterialTotal + supplierMaklonTotal)}</span>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {historyRows.length === 0 ? (
        <div className="rounded-lg border border-border-subtle bg-surface-card px-5 py-8 text-center font-sans text-xs text-text-muted">Belum ada riwayat PO material.</div>
      ) : (
        <DataTable<MaterialPO>
          title="Riwayat PO Material (disetujui & sedang berjalan)"
          columns={historyColumns}
          rows={historyRows}
          keyOf={(p) => p.id}
          firstColumnLabel="Vendor Produksi"
          firstColumnRender={(p) => <span className="font-medium">{vendorLabel(p)}</span>}
          defaultGroupBy={["No. MRP", "Supplier"]}
          singleOpenTop
          spreadAlign
          whiteRows
          groupCountText={(rows, level) => (level === "Supplier" ? `${new Set(rows.map(vendorLabel)).size} vendor` : null)}
          filterDefs={[
            { label: "No. MRP", options: Array.from(mrpOrder.keys()), test: (p, v) => p.mrpId === v },
            { label: "Supplier", options: Array.from(new Set(historyRows.map((p) => p.supplier))).sort(), test: (p, v) => p.supplier === v },
            { label: "Vendor Produksi", options: Array.from(new Set(historyRows.map(vendorLabel))).sort(), test: (p, v) => vendorLabel(p) === v },
            { label: "Status", options: Array.from(new Set(historyRows.map((p) => statusOf(p).label))), test: (p, v) => statusOf(p).label === v },
          ]}
          search={{ placeholder: "Cari No PO, MRP, supplier, vendor…", getText: (p) => `${p.id} ${p.mrpId} ${p.supplier} ${vendorLabel(p)} ${statusOf(p).label}` }}
          renderExpanded={renderHistoryDetail}
          emptyText="Belum ada riwayat PO material."
        />
      )}
    </>
  );
}
