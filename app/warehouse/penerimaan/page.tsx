"use client";

import { Fragment, useEffect, useMemo, useState } from "react";
import { Download } from "lucide-react";
import { exportResiExcel } from "@/lib/mrp/exportResiExcel";
import { exportResiTemplateExcel, type ResiSheet, type ResiSheetRow } from "@/lib/mrp/exportResiTemplateExcel";
import { ResiDownloadDialog } from "@/components/warehouse/resi-download-dialog";
import { MokaPoDialog, MOKA_PO_NOTE, useMokaPoForm } from "@/components/warehouse/moka-po-dialog";
import { KoliDownloadDialog } from "@/components/warehouse/koli-download-dialog";
import { runMokaPoDownload } from "@/components/warehouse/moka-po-download";
import type { ItemSellingPriceRow } from "@/lib/mrp/masterData";
import { alertDialog, confirmDialog } from "@/components/ui/confirm-dialog";
import { GoodReceiveDialog } from "@/components/warehouse/good-receive-dialog";
import { AppShell } from "@/components/shell/app-shell";
import { KpiCard } from "@/components/ui/kpi-card";
import { Button } from "@/components/ui/button";
import { DataTable, aggSum, type ColumnDef } from "@/components/mrp/data-table";
import { useMrpStore } from "@/lib/mrp/store";
import { formatDate, formatPcs, formatRupiah, localDateString, isMlsOnBaseWarna, mokaItemName, skuKategoriLookup, skuWarnaFor,warehouseReceivableGroups, warnaWithUsia, type WarehouseReceivableGroup } from "@/lib/mrp/derive";
import { VENDOR_PRODUKSI } from "@/lib/mrp/seed";

// Di luar komponen supaya referensinya stabil (popup Download memakainya sebagai dependensi memo).
const vendorName = (g: WarehouseReceivableGroup) => VENDOR_PRODUKSI[g.vendorProduksi]?.name ?? g.vendorProduksi;

/** Popup Download PO per resi (owner 2026-11-16): template Moka yang sama dengan Download PO di kepala tabel, tetapi hanya item koli yang dipilih (koli yang benar-benar datang;
 *  resi kadang tidak datang utuh). Komponen tersendiri supaya template Moka (CSV besar di penyimpanan browser) baru dimuat saat popup dibuka, bukan tiap panel resi dibuka. */
function PoKoliDialog({ group, itemSellingPrices, onClose }: { group: WarehouseReceivableGroup; itemSellingPrices: ItemSellingPriceRow[]; onClose: () => void }) {
  const mokaForm = useMokaPoForm();
  /** `kolis` null = seluruh koli. */
  async function download(kolis: string[] | null) {
    mokaForm.save();
    const picked = kolis && kolis.length > 0 ? new Set(kolis) : null;
    const scoped: WarehouseReceivableGroup = picked ? { ...group, items: group.items.filter((it) => picked.has(it.noKoli ?? it.deliveryKoliId)) } : group;
    const safe = String(group.noResi ?? group.resiGroupId);
    const tag = picked ? `${safe}-Koli-${Array.from(picked).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).join("-")}` : safe;
    await runMokaPoDownload(itemSellingPrices, [scoped], mokaForm.supplier, mokaForm.template!.text, tag);
  }
  return <KoliDownloadDialog group={group} title="Download PO (Import Moka) Resi" note={MOKA_PO_NOTE} extraFields={mokaForm.fields} extraReady={mokaForm.ready} onDownload={download} onClose={onClose} />;
}

/** Panel item read-only + form "Bongkar Koli" -- TIDAK ADA input qty manual (Q5 final, konsisten
 *  R10 di spec): Warehouse cuma mengonfirmasi (boleh isi catatan bebas) lalu submit, qty & HPP
 *  seluruhnya dibaca dari data yang sudah dihitung server-side (`warehouseReceivableGroups`). */
function ReceivableGroupPanel({ group }: { group: WarehouseReceivableGroup }) {
  const receiveWarehouseResiGroup = useMrpStore((s) => s.receiveWarehouseResiGroup);
  const goodReceiveKolis = useMrpStore((s) => s.goodReceiveKolis);
  const undoGoodReceiveKolis = useMrpStore((s) => s.undoGoodReceiveKolis);
  // Good Receive (owner 2026-12-02): konfirmasi koli tiba di gudang, langkah sebelum Bongkar Koli. Koli yang tidak ikut (belum datang) dilepas dari centang.
  const todayStr = localDateString(new Date());
  const todoKolis = group.kolis.filter((k) => !k.grAt);
  const doneKolis = group.kolis.filter((k) => !!k.grAt);
  const [grOff, setGrOff] = useState<Set<string>>(() => new Set());
  const [grDate, setGrDate] = useState(todayStr);
  const [grNote, setGrNote] = useState("");
  const [grBusy, setGrBusy] = useState(false);
  const grPick = todoKolis.filter((k) => !grOff.has(k.id));
  const sentDay = (group.deliveredAt ?? "").slice(0, 10);
  const grDateProblem = !grDate ? "Isi tanggal tiba." : grDate > todayStr ? "Tanggal tiba tidak boleh di masa depan." : sentDay && grDate < sentDay ? `Tanggal tiba tidak boleh sebelum tanggal kirim (${formatDate(sentDay)}).` : "";
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [koliFilter, setKoliFilter] = useState("");
  const [hppFilter, setHppFilter] = useState("");
  const [downloadOpen, setDownloadOpen] = useState(false);
  const [poOpen, setPoOpen] = useState(false);
  const itemSellingPrices = useMrpStore((s) => s.itemSellingPrices);

  // HPP per item selalu tampil begitu ada baris HPP-nya (dari mesin HPP yang sama dengan Laporan HPP Finance: master data harga
  // maklon + biaya bahan + ongkir), TIDAK menunggu Finance membayar invoice. Selama roll belum ditutup nilainya diberi tanda
  // "estimasi"; reject tidak punya HPP.
  const hasHpp = (it: WarehouseReceivableGroup["items"][number]) => it.kind !== "REJECT" && it.hppPerItem > 0;
  const hppItems = group.items.filter(hasHpp);
  const anyEstimasi = hppItems.some((it) => it.sementara);
  const totalHppQty = hppItems.reduce((s, it) => s + it.qty, 0);
  const totalHppNilai = hppItems.reduce((s, it) => s + it.qty * it.hppPerItem, 0);
  const koliOptions = Array.from(new Set(group.items.map((it) => it.noKoli ?? it.deliveryKoliId))).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const hppQuery = hppFilter.replace(/[^0-9]/g, "");
  const visibleItems = group.items.filter((it) => {
    if (koliFilter && (it.noKoli ?? it.deliveryKoliId) !== koliFilter) return false;
    if (hppQuery && !(hasHpp(it) && String(Math.round(it.hppPerItem)).includes(hppQuery))) return false;
    return true;
  });
  // Resi berisi lebih dari satu MRP (owner 2026-12-05): baris dikelompokkan per MRP (lalu nomor koli) dengan baris judul supaya jelas koli mana milik MRP mana. Resi satu MRP tampil seperti biasa.
  const multiMrp = group.mrpIds.length > 1;
  const byText = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });
  const koliOf = (it: WarehouseReceivableGroup["items"][number]) => it.noKoli ?? it.deliveryKoliId;
  const sections = multiMrp
    ? Array.from(new Set(visibleItems.map((it) => it.mrpId ?? "")))
        .sort(byText)
        .map((mrpId) => {
          const items = visibleItems.filter((it) => (it.mrpId ?? "") === mrpId).sort((a, b) => byText(koliOf(a), koliOf(b)));
          return {
            mrpId,
            items,
            kolis: Array.from(new Set(items.map(koliOf))),
            qtyAll: items.reduce((s, it) => s + it.qty, 0),
            nilai: items.filter(hasHpp).reduce((s, it) => s + it.qty * it.hppPerItem, 0),
          };
        })
    : [{ mrpId: "", items: visibleItems, kolis: [] as string[], qtyAll: 0, nilai: 0 }];
  /** Nomor MRP milik sebuah nomor koli, untuk label di pilihan koli (hanya resi multi MRP). */
  const mrpOfKoli = (noKoli: string) => (multiMrp ? Array.from(new Set(group.items.filter((it) => koliOf(it) === noKoli).map((it) => it.mrpId ?? ""))).sort(byText).join(", ") : "");

  /** `kolis` null = seluruh koli resi; selain itu hanya koli yang dipilih di popup (nama file memuat nomor kolinya). */
  async function handleDownload(kolis: string[] | null) {
    setError("");
    try {
      const safe = String(group.noResi ?? group.resiGroupId).replace(/[^A-Za-z0-9_-]+/g, "_");
      const koliPart = kolis && kolis.length > 0 ? "-Koli-" + kolis.map((k) => k.replace(/[^A-Za-z0-9_-]+/g, "_")).join("-") : "";
      await exportResiExcel(group, `Resi-${safe}${koliPart}.xlsx`, { kategoriOf: skuKategoriLookup(itemSellingPrices), koli: kolis ?? undefined });
    } catch (err) {
      setError("Gagal membuat file Excel: " + (err instanceof Error ? err.message : String(err)));
    }
  }

  async function handleGoodReceive() {
    if (grPick.length === 0 || grDateProblem) return;
    setGrBusy(true);
    setError("");
    try {
      await goodReceiveKolis(grPick.map((k) => k.id), grDate, grNote.trim() || undefined);
      setGrOff(new Set());
      setGrNote("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGrBusy(false);
    }
  }

  async function handleUndoGoodReceive() {
    const ok = await confirmDialog({
      title: "Batalkan Good Receive?",
      message: `Good Receive ${doneKolis.length} koli resi ${group.noResi ?? group.resiGroupId} dibatalkan. Barangnya kembali berstatus Delivery FG di Tracking Item dan resi belum bisa dibongkar.`,
      confirmLabel: "Batalkan Good Receive",
      tone: "danger",
    });
    if (!ok) return;
    setGrBusy(true);
    setError("");
    try {
      await undoGoodReceiveKolis(doneKolis.map((k) => k.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGrBusy(false);
    }
  }

  async function handleBongkar() {
    setSubmitting(true);
    setError("");
    try {
      await receiveWarehouseResiGroup(group.resiGroupId, note.trim() || undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <select value={koliFilter} onChange={(e) => setKoliFilter(e.target.value)} className="input !w-auto !py-1.5 !text-[11.5px]">
          <option value="">Semua nomor koli</option>
          {koliOptions.map((k) => (
            <option key={k} value={k}>
              Koli {k}
              {mrpOfKoli(k) && ` · ${mrpOfKoli(k)}`}
            </option>
          ))}
        </select>
        <input
          value={hppFilter}
          onChange={(e) => setHppFilter(e.target.value)}
          inputMode="numeric"
          placeholder="Filter HPP/item (angka)…"
          className="input !w-[190px] !py-1.5 !text-[11.5px]"
        />
        {(koliFilter || hppFilter) && (
          <button onClick={() => { setKoliFilter(""); setHppFilter(""); }} className="font-sans text-[11px] font-semibold text-accent-blue">
            Reset
          </button>
        )}
        <span className="font-sans text-[10.5px] text-text-muted">
          {visibleItems.length} dari {group.items.length} baris
        </span>
        {/* Popup: unduh seluruh koli resi ini atau koli tertentu saja (tidak terpengaruh filter di atas). Download Excel = surat jalan; Download PO = template Import PO Moka (HPP). */}
        <div className="ml-auto flex items-center gap-2">
          <Button variant="ghost" size="sm" disabled={group.items.length === 0} onClick={() => setPoOpen(true)} title="Isi template Import PO Moka dari koli yang dipilih">
            Download PO
          </Button>
          <Button variant="accent" size="sm" disabled={group.items.length === 0} onClick={() => setDownloadOpen(true)} className="inline-flex items-center gap-1.5">
            <Download className="h-3.5 w-3.5" />
            Download Excel
          </Button>
        </div>
      </div>
      <div className="overflow-x-auto rounded-md border border-[#E4E9EE] bg-white">
        <table className="w-full min-w-[760px] border-collapse">
          <thead>
            <tr className="border-b border-[#E4E9EE] bg-[#F2F5F8] font-sans text-[10px] font-semibold uppercase tracking-wider text-text-muted">
              <th className="px-3 py-2 text-left">Koli</th>
              <th className="px-3 py-2 text-left">Warna / lengan</th>
              <th className="px-3 py-2 text-left">Size</th>
              <th className="px-3 py-2 text-left">Jenis</th>
              <th className="px-3 py-2 text-right">Qty</th>
              <th className="px-3 py-2 text-right">HPP/item</th>
              <th className="px-3 py-2 text-right">Nilai</th>
            </tr>
          </thead>
          <tbody>
            {sections.map((sec) => (
              <Fragment key={sec.mrpId}>
                {multiMrp && (
                  <tr className="border-b border-[#D5E2F0] bg-[#EAF2FB] font-sans text-[11.5px] font-semibold text-[#1F4A78]">
                    <td colSpan={4} className="px-3 py-1.5">
                      MRP {sec.mrpId} <span className="font-normal text-text-muted">· Koli {sec.kolis.join(", ")}</span>
                    </td>
                    <td className="px-3 py-1.5 text-right font-mono">{formatPcs(sec.qtyAll)}</td>
                    <td />
                    <td className="px-3 py-1.5 text-right font-mono">{sec.nilai > 0 ? formatRupiah(sec.nilai) : "—"}</td>
                  </tr>
                )}
                {sec.items.map((it, i) => (
                  <tr key={i} className="border-b border-[#EEF1F4] font-sans text-[11.5px] text-[#31414F] last:border-b-0">
                    <td className="px-3 py-1.5 font-mono text-text-muted">{it.noKoli ?? it.deliveryKoliId}</td>
                    <td className="px-3 py-1.5">
                      {it.warna} · {it.lengan}
                    </td>
                    <td className="px-3 py-1.5">
                      {it.size}
                      {it.usia === "KIDS" && <span className="ml-1.5 rounded bg-info-bg px-1.5 py-0.5 font-sans text-[9px] font-semibold text-info-fg">Kids</span>}
                    </td>
                    <td className="px-3 py-1.5">{it.kind === "FG" ? "FG" : it.kind === "REWORK" ? "Rework" : "Reject"}</td>
                    <td className="px-3 py-1.5 text-right font-mono">{formatPcs(it.qty)}</td>
                    <td className="px-3 py-1.5 text-right font-mono">
                      {hasHpp(it) ? formatRupiah(it.hppPerItem) : "—"}
                      {hasHpp(it) && it.sementara && <span className="ml-1.5 rounded bg-warning-bg px-1.5 py-0.5 font-sans text-[9px] font-semibold text-warning-fg">Estimasi</span>}
                    </td>
                    <td className="px-3 py-1.5 text-right font-mono font-semibold text-text-primary">{hasHpp(it) ? formatRupiah(it.qty * it.hppPerItem) : "—"}</td>
                  </tr>
                ))}
              </Fragment>
            ))}
            {hppItems.length > 0 && (
              <tr className="border-t-2 border-accent-blue bg-info-bg font-sans text-[11.5px] font-semibold text-info-fg">
                <td colSpan={4} className="px-3 py-1.5 text-left">
                  Total HPP{anyEstimasi ? " (termasuk estimasi)" : ""}
                </td>
                <td className="px-3 py-1.5 text-right font-mono">{formatPcs(totalHppQty)}</td>
                <td />
                <td className="px-3 py-1.5 text-right font-mono">{formatRupiah(totalHppNilai)}</td>
              </tr>
            )}
            {visibleItems.length === 0 && (
              <tr>
                <td colSpan={7} className="px-3 py-4 text-center font-sans text-[11.5px] text-text-muted">
                  {group.items.length === 0 ? "Koli dalam resi ini belum punya item." : "Tidak ada baris yang cocok dengan filter."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {anyEstimasi && (
        <div className="font-sans text-[10.5px] text-text-muted">Estimasi = roll bahan belum ditutup Finance, jadi angka HPP masih bisa berubah sampai roll final. HPP dihitung dari data yang sama dengan Laporan HPP Finance.</div>
      )}

      {/* Langkah 1: Good Receive (barang tiba di gudang). Langkah 2: Bongkar Koli, hanya boleh sesudah semua koli Good Receive. */}
      {todoKolis.length > 0 && (
        <div className="rounded-md border border-[#CFE0F0] bg-[#F4F8FC] px-3 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-sans text-[11.5px] font-semibold text-info-fg">Good Receive: konfirmasi barang sudah tiba di gudang</span>
            <span className="font-sans text-[10.5px] text-text-muted">
              {group.grKoliCount > 0 ? `${group.grKoliCount} dari ${group.kolis.length} koli sudah Good Receive` : `${group.kolis.length} koli belum Good Receive`}
            </span>
          </div>
          {todoKolis.length > 1 && (
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
              {todoKolis.map((k) => (
                <label key={k.id} className="flex cursor-pointer items-center gap-1.5 font-sans text-[11.5px] text-[#31414F]">
                  <input
                    type="checkbox"
                    checked={!grOff.has(k.id)}
                    onChange={() =>
                      setGrOff((prev) => {
                        const next = new Set(prev);
                        if (next.has(k.id)) next.delete(k.id);
                        else next.add(k.id);
                        return next;
                      })
                    }
                    className="accent-[#1F5FA8]"
                  />
                  Koli {k.noKoli}
                  {multiMrp && <span className="font-semibold text-info-fg">{k.mrpId}</span>}
                  <span className="font-mono text-[10.5px] text-text-muted">{formatPcs(k.pcs)} pcs</span>
                </label>
              ))}
            </div>
          )}
          <div className="mt-2 flex flex-wrap items-end gap-2.5">
            <div>
              <div className="font-sans text-[9.5px] font-medium uppercase tracking-wider text-text-muted">Tanggal tiba</div>
              <input type="date" value={grDate} min={sentDay || undefined} max={todayStr} onChange={(e) => setGrDate(e.target.value)} className="input mt-1 !w-[150px] !py-1.5 !text-[11.5px]" />
            </div>
            <div className="min-w-[180px] flex-1">
              <div className="font-sans text-[9.5px] font-medium uppercase tracking-wider text-text-muted">Catatan (opsional)</div>
              <input value={grNote} onChange={(e) => setGrNote(e.target.value)} className="input mt-1 !py-1.5 !text-[11.5px]" placeholder="Mis. diterima lengkap…" />
            </div>
            <Button variant="primary" size="sm" disabled={grBusy || grPick.length === 0 || !!grDateProblem} onClick={() => void handleGoodReceive()}>
              {grBusy ? "Memproses…" : `Good Receive (${grPick.length} koli)`}
            </Button>
          </div>
          {grDateProblem && <div className="mt-1.5 font-sans text-[10.5px] font-medium text-danger-fg">{grDateProblem}</div>}
        </div>
      )}
      {doneKolis.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#CFE6D6] bg-[#F3FAF5] px-3 py-2 font-sans text-[11.5px] text-success-fg">
          <span className="font-semibold">
            ✓ Good Receive {doneKolis.length === group.kolis.length ? "seluruh koli" : `${doneKolis.length} dari ${group.kolis.length} koli`}
            {group.grAt ? ` · ${formatDate(group.grAt.slice(0, 10))}` : ""}
          </span>
          <button type="button" disabled={grBusy} onClick={() => void handleUndoGoodReceive()} className="font-sans text-[11px] font-semibold text-danger-fg underline disabled:opacity-50">
            Batalkan Good Receive
          </button>
        </div>
      )}

      {group.gateReason ? (
        <div className="rounded-md border border-[#EFC9C4] bg-[#FCF3F1] px-3 py-2 font-sans text-[11.5px] font-medium text-danger-fg">{group.gateReason}</div>
      ) : (
        <div className="flex items-end gap-2.5">
          <div className="flex-1">
            <div className="font-sans text-[9.5px] font-medium uppercase tracking-wider text-text-muted">Catatan (opsional)</div>
            <input value={note} onChange={(e) => setNote(e.target.value)} className="input mt-1 !py-1.5 !text-[11.5px]" placeholder="Catatan penerimaan…" />
          </div>
          <Button variant="primary" size="sm" disabled={submitting} onClick={handleBongkar}>
            {submitting ? "Memproses…" : "Bongkar Koli"}
          </Button>
        </div>
      )}
      {error && <div className="font-sans text-[10.5px] font-medium text-danger-fg">{error}</div>}
      {downloadOpen && <KoliDownloadDialog group={group} onDownload={handleDownload} onClose={() => setDownloadOpen(false)} />}
      {poOpen && <PoKoliDialog group={group} itemSellingPrices={itemSellingPrices} onClose={() => setPoOpen(false)} />}
    </div>
  );
}

export default function WarehousePenerimaanPage() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const deliveryKolis = useMrpStore((s) => s.deliveryKolis);
  const vendorInvoices = useMrpStore((s) => s.vendorInvoices);
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const staticMrps = useMrpStore((s) => s.staticMrps);
  const productionBatches = useMrpStore((s) => s.productionBatches);
  const productionResults = useMrpStore((s) => s.productionResults);
  const productionGroupMeta = useMrpStore((s) => s.productionGroupMeta);
  const rawInvoices = useMrpStore((s) => s.invoices);
  const warehouseReceipts = useMrpStore((s) => s.warehouseReceipts);
  const ekspedisiRates = useMrpStore((s) => s.ekspedisiRates);
  const itemSellingPrices = useMrpStore((s) => s.itemSellingPrices);
  const hargaMaklon = useMrpStore((s) => s.hargaMaklon);
  const maklonPOs = useMrpStore((s) => s.maklonPOs);
  const goodReceiveKolisStore = useMrpStore((s) => s.goodReceiveKolis);
  const [grOpen, setGrOpen] = useState(false);
  const [downloadOpen, setDownloadOpen] = useState(false);
  const [poOpen, setPoOpen] = useState(false);

  // Perhitungan resi + HPP berat (seluruh data koli, invoice, roll), jadi di-cache: hanya dihitung ulang kalau data store berubah, BUKAN setiap render
  // (owner 2026-11-16: membuka/menutup popup Download terasa sangat lambat karena halaman menghitung ulang semuanya tiap state popup berubah).
  const groups = useMemo(() => {
    if (!mounted) return [] as WarehouseReceivableGroup[];
    const unsorted = warehouseReceivableGroups(
      deliveryKolis,
      vendorInvoices,
      mrpDetails,
      staticMrps,
      productionBatches,
      productionResults,
      productionGroupMeta,
      rawInvoices,
      warehouseReceipts,
      ekspedisiRates,
      itemSellingPrices,
      hargaMaklon
    );
    // Terbaru di atas: tanggal kirim terbaru dulu (hanya tanggal, tanpa jam), sama tanggal -> koli yang paling baru dibuat dulu, lalu kunci resi yang lebih baru.
    const koliCreatedAt = new Map(deliveryKolis.map((k) => [k.id, k.createdAt ?? ""]));
    const newest = new Map(unsorted.map((g) => [g.resiGroupId, g.koliIds.reduce((m, id) => ((koliCreatedAt.get(id) ?? "") > m ? (koliCreatedAt.get(id) ?? "") : m), "")]));
    return [...unsorted].sort(
      (a, b) =>
        (b.deliveredAt ?? "").localeCompare(a.deliveredAt ?? "") ||
        (newest.get(b.resiGroupId) ?? "").localeCompare(newest.get(a.resiGroupId) ?? "") ||
        b.resiGroupId.localeCompare(a.resiGroupId, undefined, { numeric: true })
    );
  }, [mounted, deliveryKolis, vendorInvoices, mrpDetails, staticMrps, productionBatches, productionResults, productionGroupMeta, rawInvoices, warehouseReceipts, ekspedisiRates, itemSellingPrices, hargaMaklon]);

  /** Nama item satu baris resi: nama Master SKU kalau ada, selain itu nama MOKA ("WARNA PDK/PJG SIZE"). Sama dengan kolom Item di Excel pengiriman per resi. */
  const itemNameOf = useMemo(() => {
    const nameByKey = new Map<string, string>();
    for (const r of itemSellingPrices) {
      const key = `${r.warna}|${r.lengan}|${r.size}`;
      if (r.itemName && !nameByKey.has(key)) nameByKey.set(key, r.itemName);
    }
    return (it: WarehouseReceivableGroup["items"][number]) => {
      // Item Kids: nama varian Kids ("BEIGE 24S" + Kids -> "BEIGE 24S KID" -> mapping "BEIGE KID 24S"), supaya tidak tertukar dengan item dewasa warna yang sama.
      // MLS: nama Master SKU warna dasar (item reguler) tidak dipakai.
      const warna = warnaWithUsia(it.warna, it.usia);
      return (
        nameByKey.get(`${warna}|${it.lengan}|${it.size}`) ??
        (isMlsOnBaseWarna(it.warna, it.usia) ? undefined : nameByKey.get(`${skuWarnaFor(it.warna, it.usia)}|${it.lengan}|${it.size}`)) ??
        mokaItemName(it.warna, it.usia, it.lengan, it.size)
      );
    };
  }, [itemSellingPrices]);
  // Cari item (owner 2026-12-10): daftar nama item dan warna per resi, untuk filter Item / Warna dan saran di kotak cari (seperti Tracking Item), supaya tim gudang memilih nama item yang memang ada.
  const itemsByResi = useMemo(() => {
    const m = new Map<string, { items: string[]; warna: string[] }>();
    for (const g of groups) m.set(g.resiGroupId, { items: Array.from(new Set(g.items.map(itemNameOf))), warna: Array.from(new Set(g.items.map((it) => warnaWithUsia(it.warna, it.usia)))) });
    return m;
  }, [groups, itemNameOf]);

  if (!mounted) return null;
  const itemsOf = (g: WarehouseReceivableGroup) => itemsByResi.get(g.resiGroupId)?.items ?? [];
  const warnaOf = (g: WarehouseReceivableGroup) => itemsByResi.get(g.resiGroupId)?.warna ?? [];

  const uniqSorted = (xs: string[]) => Array.from(new Set(xs.filter(Boolean))).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const hppOf = (g: WarehouseReceivableGroup) => {
    const billable = g.items.filter((it) => it.kind !== "REJECT");
    const missing = billable.some((it) => it.hppPerItem <= 0);
    return { value: g.totalNilai, anyEstimasi: g.items.some((it) => it.sementara), missing, none: billable.every((it) => it.hppPerItem <= 0) };
  };

  /** Excel pengiriman per resi (template owner 2026-11-09): satu sheet satu resi. Nama item dari Master SKU (tanpa itu "WARNA PDK/PJG SIZE"); NO PO = PO Produksi MRP + vendor resi itu. */
  async function downloadResiSheets(selected: WarehouseReceivableGroup[]) {
    try {
      const sheets: ResiSheet[] = selected.map((g) => {
        const merged = new Map<string, ResiSheetRow>();
        // HPP per item = rata-rata tertimbang qty kalau item yang sama berasal dari beberapa roll; reject tidak punya HPP.
        const hppAcc = new Map<string, { nilai: number; qty: number; estimasi: boolean }>();
        for (const it of g.items) {
          const type = it.kind === "FG" ? "FINISH GOOD" : it.kind === "REWORK" ? "REWORK" : "REJECT";
          const noKoli = it.noKoli ?? it.deliveryKoliId;
          // Item (MOKA): warna memakai nama di Master Data SKU lewat Mapping Warna (mis. FUCHSIA 24S -> FANTA 24S). Nama item (Master SKU) dicari dengan nama warna ERP lalu nama warna SKU (`itemNameOf`).
          const itemMoka = mokaItemName(it.warna, it.usia, it.lengan, it.size);
          const itemName = itemNameOf(it);
          const key = [noKoli, itemName, type].join("|");
          const cur = merged.get(key);
          if (cur) cur.qty += it.qty;
          else merged.set(key, { noKoli, itemName, itemMoka, qty: it.qty, type, hppPerItem: null });
          if (it.kind !== "REJECT" && it.hppPerItem > 0) {
            const a = hppAcc.get(key) ?? { nilai: 0, qty: 0, estimasi: false };
            a.nilai += it.qty * it.hppPerItem;
            a.qty += it.qty;
            a.estimasi = a.estimasi || !!it.sementara;
            hppAcc.set(key, a);
          }
        }
        for (const [key, row] of merged) {
          const a = hppAcc.get(key);
          if (a && a.qty > 0) {
            row.hppPerItem = a.nilai / a.qty;
            row.estimasi = a.estimasi;
          }
        }
        const noPo = maklonPOs.filter((p) => g.mrpIds.includes(p.mrpId) && p.vendorProduksi === g.vendorProduksi).map((p) => p.id).join(", ");
        return { noResi: g.noResi ?? g.resiGroupId, noPo, deliveredAt: g.deliveredAt, rows: Array.from(merged.values()) };
      });
      await exportResiTemplateExcel(sheets, `Pengiriman-per-Resi-${localDateString(new Date())}.xlsx`);
    } catch (e) {
      await alertDialog({ title: "Gagal membuat Excel", message: e instanceof Error ? e.message : "Terjadi kesalahan saat membuat file Excel.", tone: "danger" });
    }
  }

  /** Download PO dari kepala tabel (pilih resi): isi template Moka, logikanya di `runMokaPoDownload`. */
  const downloadMokaPo = (selected: WarehouseReceivableGroup[], supplierEmail: string, templateText: string) => runMokaPoDownload(itemSellingPrices, selected, supplierEmail, templateText);

  // Dua langkah (owner 2026-12-02): Good Receive (barang tiba) lalu Bongkar Koli. Siap dibongkar = sudah Good Receive dan lolos syarat invoice / ongkir.
  const belumGrGroups = groups.filter((g) => g.grStatus !== "SUDAH");
  const sudahGrCount = groups.length - belumGrGroups.length;
  const readyCount = groups.filter((g) => !g.gateReason).length;
  const totalNilaiReady = groups.filter((g) => !g.gateReason).reduce((s, g) => s + g.totalNilai, 0);
  const GR_LABEL = { BELUM: "Belum", SEBAGIAN: "Sebagian", SUDAH: "Sudah" } as const;

  // Tampilan tabel (owner 2026-11-09): No MRP (W39, W40, tanpa kategori), Jumlah Koli, Ekspedisi, No Resi (kolom pertama), Tanggal Kirim, Total Qty, Total HPP, dan Status
  // = apakah resi sudah divalidasi Procurement (Invoice Ekspedisi), BUKAN lagi status pembayaran invoice vendor. Syarat Bongkar (invoice vendor ada dan tidak direvisi, ongkir tervalidasi)
  // tetap berlaku dan tampil di panel rincian baris serta kolom opsional "Syarat Bongkar".
  // Label dipendekkan (owner 2026-11-16: tabel terpotong di layar); keterangan lengkap ada di tooltip kolom Status.
  const STATUS_RESI = ["Sudah divalidasi", "Menunggu validasi", "Tanpa ongkir"];
  const ongkirLabelOf = (g: WarehouseReceivableGroup) => (g.ongkirValidasi === "VALIDATED" ? STATUS_RESI[0] : g.ongkirValidasi === "PENDING" ? STATUS_RESI[1] : STATUS_RESI[2]);
  const ongkirTitleOf = (g: WarehouseReceivableGroup) =>
    g.ongkirValidasi === "VALIDATED" ? "Resi sudah divalidasi Procurement (Invoice Ekspedisi)" : g.ongkirValidasi === "PENDING" ? "Menunggu Procurement memvalidasi invoice ekspedisi resi ini" : "Pengiriman internal, tanpa ongkir";
  const columns: ColumnDef<WarehouseReceivableGroup>[] = [
    { key: "mrp", label: "No MRP", default: true, render: (g) => <span className="font-mono font-semibold">{g.mrpIds.join(", ")}</span> },
    { key: "vendor", label: "Vendor", default: true, render: (g) => VENDOR_PRODUKSI[g.vendorProduksi]?.name ?? g.vendorProduksi },
    { key: "jumlahKoli", aggregate: aggSum((g) => g.koliIds.length, (n) => <span className="font-semibold">{n}</span>), label: "Koli", default: true, align: "right", render: (g) => <span className="font-mono">{g.koliIds.length}</span> },
    {
      key: "ekspedisi",
      label: "Ekspedisi",
      default: true,
      render: (g) => (g.ekspedisi ? <span title={g.ekspedisi} className="inline-block max-w-[170px] truncate align-bottom">{g.ekspedisi}</span> : "—"),
    },
    { key: "tanggalKirim", label: "Tanggal Kirim", default: true, render: (g) => formatDate(g.deliveredAt) },
    {
      // Good Receive (langkah 1, owner 2026-12-02): barang sudah tiba di gudang atau belum. Bongkar Koli baru boleh sesudah semua koli Good Receive.
      key: "goodReceive",
      label: "Good Receive",
      default: true,
      render: (g) =>
        g.grStatus === "SUDAH" ? (
          <span className="font-sans text-[11px] font-semibold text-success-fg">✓ {g.grAt ? formatDate(g.grAt.slice(0, 10)) : "Sudah"}</span>
        ) : g.grStatus === "SEBAGIAN" ? (
          <span className="font-sans text-[11px] font-semibold text-warning-fg" title="Sebagian koli saja yang sudah Good Receive">{g.grKoliCount}/{g.kolis.length} koli</span>
        ) : (
          <span className="font-sans text-[11px] font-semibold text-danger-fg">Belum</span>
        ),
    },
    { key: "qty", aggregate: aggSum((g) => g.totalQty, (n) => <span className="font-semibold">{formatPcs(n)}</span>), label: "Qty", default: true, align: "right", render: (g) => <span className="font-mono">{formatPcs(g.totalQty)}</span> },
    {
      // HPP resi ini = Σ qty x HPP/item (mesin HPP yang sama dengan Laporan HPP Finance), tampil walau invoice belum dibayar.
      key: "totalHpp",
      label: "HPP",
      default: true,
      align: "right",
      render: (g) => {
        const h = hppOf(g);
        if (h.none) return <span className="text-text-muted">—</span>;
        return (
          <span className="font-mono">
            {formatRupiah(h.value)}
            {(h.anyEstimasi || h.missing) && <span className="ml-1.5 font-sans text-[9.5px] font-semibold text-warning-fg">{h.missing ? "belum lengkap" : "est."}</span>}
          </span>
        );
      },
    },
    {
      key: "status",
      label: "Status",
      default: true,
      render: (g) =>
        g.ongkirValidasi === "VALIDATED" ? (
          <span title={ongkirTitleOf(g)} className="font-sans text-[11px] font-semibold text-success-fg">✓ {ongkirLabelOf(g)}</span>
        ) : g.ongkirValidasi === "PENDING" ? (
          <span title={ongkirTitleOf(g)} className="font-sans text-[11px] font-semibold text-danger-fg">{ongkirLabelOf(g)}</span>
        ) : (
          <span title={ongkirTitleOf(g)} className="font-sans text-[11px] text-text-muted">{ongkirLabelOf(g)}</span>
        ),
    },
    { key: "noKoli", label: "No Koli", default: false, render: (g) => g.noKoli },
    { key: "invoice", label: "No Invoice Vendor", default: false, render: (g) => (g.invoiceIds.length > 0 ? g.invoiceIds.join(", ") : "—") },
    {
      // Syarat Bongkar: invoice vendor ada, tidak sedang direvisi, dan ongkir tervalidasi (pembayaran invoice bukan syarat lagi). Tidak tampil bawaan.
      key: "syaratBongkar",
      label: "Syarat Bongkar",
      default: false,
      render: (g) =>
        g.gateReason ? <span className="font-sans text-[10.5px] font-semibold text-danger-fg">{g.gateReason}</span> : <span className="font-sans text-[10.5px] font-semibold text-success-fg">Siap dibongkar</span>,
    },
    {
      // Item 2026-09-16 (integrasi WMS, migration 0041) -- status TERPISAH: murni menandai barang sudah dicek fisik masuk di
      // WMS atau belum, tidak memengaruhi boleh/tidaknya "Bongkar Koli".
      key: "statusWms",
      label: "Status WMS",
      default: false,
      render: (g) =>
        g.wmsReceivedAt ? (
          <span className="font-sans text-[10.5px] font-semibold text-success-fg">✓ Diterima WMS · {formatDate(g.wmsReceivedAt)}</span>
        ) : (
          <span className="font-sans text-[10.5px] text-text-muted">Belum dikonfirmasi WMS</span>
        ),
    },
  ];

  return (
    <AppShell
      role="warehouse"
      activeHref="/warehouse/penerimaan"
      breadcrumb={["Warehouse", "Penerimaan"]}
      title="Penerimaan"
    >
      <div className="grid grid-cols-4 gap-3.5 max-lg:grid-cols-2">
        <KpiCard label="Belum Good Receive" value={formatPcs(belumGrGroups.length)} sub="resi menunggu konfirmasi tiba di gudang" accent="orange" />
        <KpiCard label="Sudah Good Receive" value={formatPcs(sudahGrCount)} sub="resi sudah tiba, menunggu Bongkar" accent="blue" />
        <KpiCard label="Siap dibongkar" value={formatPcs(readyCount)} sub="sudah Good Receive, invoice vendor ada, ongkir tervalidasi" accent="success" />
        <KpiCard label="Nilai siap dibongkar" value={formatRupiah(totalNilaiReady)} accent="blue" />
      </div>

      <DataTable
        title="Batch Pengiriman (Resi)"
        subtitle="Langkah 1 Good Receive (barang tiba), langkah 2 Bongkar Koli. Klik baris untuk rincian item dan tombolnya"
        headerActions={
          <div className="flex items-center gap-2">
            <Button onClick={() => setGrOpen(true)} variant="primary" size="md" disabled={belumGrGroups.length === 0} title="Konfirmasi beberapa resi sekaligus sudah tiba di gudang (tanggal tiba boleh yang sudah lewat)">
              Good Receive{belumGrGroups.length > 0 ? ` (${belumGrGroups.length})` : ""}
            </Button>
            <Button onClick={() => setPoOpen(true)} variant="ghost" size="md" disabled={groups.length === 0} title="Isi template Import PO Moka (supplier, order = qty, unit cost = HPP) dari resi yang dipilih">
              Download PO
            </Button>
            <Button onClick={() => setDownloadOpen(true)} variant="ghost" size="md" disabled={groups.length === 0} title="Excel pengiriman: satu sheet per resi, pilih resi yang diunduh">
              Download Excel
            </Button>
          </div>
        }
        nowrap
        columns={columns}
        rows={groups}
        keyOf={(g) => g.resiGroupId}
        search={{
          placeholder: "Cari no resi, item, warna, no koli, no MRP, no invoice…",
          getText: (g) => [g.noResi, g.resiGroupId, g.noKoli, g.mrpLabel, g.mrpId, g.invoiceIds.join(" "), itemsOf(g).join(" "), warnaOf(g).join(" ")].filter(Boolean).join(" "),
        }}
        searchRight
        fitExpanded
        bordered
        singleExpand
        filterDefs={[
          { label: "No MRP", options: uniqSorted(groups.flatMap((g) => g.mrpIds)).reverse(), test: (g, v) => g.mrpIds.includes(v) },
          { label: "Item", options: uniqSorted(groups.flatMap(itemsOf)), test: (g, v) => itemsOf(g).includes(v) },
          { label: "Warna", options: uniqSorted(groups.flatMap(warnaOf)), test: (g, v) => warnaOf(g).includes(v) },
          { label: "Vendor", options: uniqSorted(groups.map(vendorName)), test: (g, v) => vendorName(g) === v },
          { label: "Good Receive", options: (["BELUM", "SEBAGIAN", "SUDAH"] as const).filter((s) => groups.some((g) => g.grStatus === s)).map((s) => GR_LABEL[s]), test: (g, v) => GR_LABEL[g.grStatus] === v },
          { label: "Status Resi", options: STATUS_RESI.filter((o) => groups.some((g) => ongkirLabelOf(g) === o)), test: (g, v) => ongkirLabelOf(g) === v },
          { label: "Ekspedisi", options: uniqSorted(groups.map((g) => g.ekspedisi)), test: (g, v) => g.ekspedisi === v },
        ]}
        firstColumnLabel="No Resi"
        firstColumnRender={(g) => <span className="font-mono">{g.noResi ?? g.resiGroupId}</span>}
        renderExpanded={(g) => <ReceivableGroupPanel group={g} />}
        emptyText="Belum ada koli yang siap/menunggu diterima."
      />
      {grOpen && <GoodReceiveDialog groups={belumGrGroups} vendorName={vendorName} onSubmit={goodReceiveKolisStore} onClose={() => setGrOpen(false)} />}
      {poOpen && <MokaPoDialog groups={groups} vendorName={vendorName} onDownload={downloadMokaPo} onClose={() => setPoOpen(false)} />}
      {downloadOpen && <ResiDownloadDialog groups={groups} vendorName={vendorName} onDownload={downloadResiSheets} onClose={() => setDownloadOpen(false)} pickKoli />}
    </AppShell>
  );
}
