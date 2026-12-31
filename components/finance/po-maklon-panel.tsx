"use client";

import { Fragment, useEffect, useState } from "react";
import { StatusPill, type PillTone } from "@/components/ui/status-pill";
import { DataTable, aggSum, type ColumnDef } from "@/components/mrp/data-table";
import { Button } from "@/components/ui/button";
import { MaklonPoWarnaLenganTable } from "@/components/mrp/maklon-po-warna-lengan-table";
import { aduanRowsOfPo } from "@/lib/mrp/exportPoExcel";
import { poApprovalState } from "@/lib/mrp/poApproval";
import { useMrpStore } from "@/lib/mrp/store";
import { compareNewestFirst, formatPcs, formatRupiah, maklonPoBadgeWithApproval } from "@/lib/mrp/derive";
import { VENDOR_PRODUKSI } from "@/lib/mrp/seed";
import type { MaklonPO } from "@/lib/mrp/types";

/** Panel "PO Maklon" — konten diekstrak dari halaman lama /finance/po-maklon,
 *  sekarang dipakai sebagai satu sub-tab di halaman gabungan /finance/po-approval. */
export function PoMaklonPanel() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const maklonPOs = useMrpStore((s) => s.maklonPOs);
  const vendorInvoices = useMrpStore((s) => s.vendorInvoices);
  const approveMaklonPo = useMrpStore((s) => s.approveMaklonPo);
  // Item revisi 2026-09-06: dipakai untuk detail per-warna/lengan begitu baris di-expand -- lihat
  // MaklonPoWarnaLenganTable (components/mrp/).
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const hargaMaklon = useMrpStore((s) => s.hargaMaklon);

  // Item revisi 2026-09-17 (owner: "PO Approval Finance -- Material & Maklon -- hierarkis per
  // No. MRP"): sama pola dengan PoMaterialPanel di atas -- pilih MRP dulu, baru dikelompokkan per
  // vendor produksi, approve per vendor (PO langsung hilang dari daftar pending begitu approved).
  // TIDAK ada langkah isi entitas di sini (beda dari PO Material) -- PO Maklon di sistem ini
  // memang tidak menggunakan entitas sama sekali (lihat catatan kolom "aksi"/comment di kolom
  // entitas versi lama).
  const [selectedMrpId, setSelectedMrpId] = useState<string>("");

  // Daftar PO pending: vendor produksi (tingkat 1) -> PO (tingkat 2, klik = detail warna/lengan).
  // Set (bukan single string) supaya beberapa vendor bisa dibuka bersamaan buat dibandingkan.
  const [openVendorPending, setOpenVendorPending] = useState<Set<string>>(new Set());
  const [openPoPending, setOpenPoPending] = useState<string | null>(null);

  // Batalkan approval (PO yang sudah disetujui kembali ke daftar menunggu approval): popup alasan wajib, per vendor atau per PO.
  const cancelMaklonPoApproval = useMrpStore((s) => s.cancelMaklonPoApproval);
  const [cancelTarget, setCancelTarget] = useState<{ title: string; ids: string[] } | null>(null);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  function openCancel(title: string, ids: string[]) {
    setCancelTarget({ title, ids });
    setCancelReason("");
    setCancelError(null);
  }
  async function submitCancel() {
    if (!cancelTarget) return;
    setCancelBusy(true);
    setCancelError(null);
    try {
      await cancelMaklonPoApproval(cancelTarget.ids, cancelReason);
      setCancelTarget(null);
    } catch (err) {
      setCancelError(err instanceof Error ? err.message : String(err));
    } finally {
      setCancelBusy(false);
    }
  }
  function toggleVendorPending(vendor: string) {
    setOpenVendorPending((prev) => {
      const next = new Set(prev);
      if (next.has(vendor)) next.delete(vendor);
      else next.add(vendor);
      return next;
    });
  }

  if (!mounted) return null;

  // Matriks Approval PO (migration 0055): hanya PO yang SEDANG GILIRAN Finance (FAT Manager, Level 3).
  const pending = maklonPOs.filter((po) => !po.approved && poApprovalState(po).pendingRoles.includes("finance"));
  const pendingMrpIds = Array.from(new Set(pending.map((p) => p.mrpId)));
  const selectable = mrpDetails.filter((d) => pendingMrpIds.includes(d.mrp.id));
  // Dihitung langsung saat render (BUKAN lewat useEffect) supaya tidak menambah pelanggaran
  // react-hooks/set-state-in-effect -- begitu MRP terpilih sudah tidak ada lagi di pendingMrpIds
  // (semua PO-nya sudah di-approve), otomatis "jatuh" ke MRP pending pertama berikutnya.
  const effectiveMrpId = selectedMrpId && pendingMrpIds.includes(selectedMrpId) ? selectedMrpId : pendingMrpIds[0] ?? "";
  const scopedPending = pending.filter((p) => p.mrpId === effectiveMrpId);

  const groupedByVendor = new Map<string, MaklonPO[]>();
  for (const po of scopedPending) {
    const arr = groupedByVendor.get(po.vendorProduksi) ?? [];
    arr.push(po);
    groupedByVendor.set(po.vendorProduksi, arr);
  }

  async function approveVendorGroup(pos: MaklonPO[]) {
    for (const po of pos) await approveMaklonPo(po.id);
  }

  const recentCancellations = maklonPOs.flatMap((p) => p.cancelledLines.map((c) => ({ po: p, c })));

  // "Semua PO Vendor Produksi" (owner 2026-12-12): satu DataTable bersama dengan gaya sama seperti Riwayat PO Material -- kelompok No. MRP > Vendor Produksi,
  // hanya satu MRP terbuka sekaligus, kolom rata kiri/tengah/kanan, status berlabel selebar sama, rincian warna di panel samping.
  // Cuma PO yang sudah di-approve Finance (PO yang belum di-approve hanya muncul di daftar approval di atas).
  const approvedMaklonPOs = maklonPOs.filter((p) => p.approved);
  const vendorNameOf = (p: MaklonPO) => VENDOR_PRODUKSI[p.vendorProduksi]?.name ?? p.vendorProduksi;
  const mrpOrder = new Map(
    approvedMaklonPOs
      .map((p) => p.mrpId)
      .filter((v, i, arr) => arr.indexOf(v) === i)
      .sort((a, b) => compareNewestFirst(mrpDetails.find((d) => d.mrp.id === a)?.dates?.created, a, mrpDetails.find((d) => d.mrp.id === b)?.dates?.created, b))
      .map((id, i) => [id, i] as const)
  );
  const historyRows = [...approvedMaklonPOs].sort((a, b) => (mrpOrder.get(a.mrpId) ?? 0) - (mrpOrder.get(b.mrpId) ?? 0) || vendorNameOf(a).localeCompare(vendorNameOf(b), "id-ID") || a.id.localeCompare(b.id));
  const statusOf = (p: MaklonPO) => maklonPoBadgeWithApproval(p, vendorInvoices);
  // Label status selebar sama, bergaris tipis, satu per baris (jumlah ditulis kalau satu kelompok berisi lebih dari satu status).
  const statusPill = (label: string, tone: PillTone, text: string = label) => (
    <StatusPill key={label} tone={tone} className="w-[150px] justify-center whitespace-nowrap border border-current/40">
      {text}
    </StatusPill>
  );
  const historyColumns: ColumnDef<MaklonPO>[] = [
    { key: "mrp", label: "No. MRP", default: false, render: (p) => <span className="font-mono">{p.mrpId}</span> },
    { key: "vendor", label: "Vendor Produksi", default: false, render: (p) => vendorNameOf(p) },
    {
      key: "qty",
      label: "Qty",
      default: true,
      align: "right",
      aggregate: aggSum((p) => p.qty, (n) => <span className="font-semibold">{formatPcs(n)} pcs</span>),
      render: (p) => <span className="font-mono">{formatPcs(p.qty)} pcs</span>,
    },
    {
      key: "nilai",
      label: "Nilai",
      default: true,
      align: "right",
      aggregate: aggSum((p) => p.amount, (n) => <span className="font-semibold">{formatRupiah(n)}</span>),
      render: (p) => <span className="font-mono">{formatRupiah(p.amount)}</span>,
    },
    {
      key: "status",
      label: "Status",
      default: true,
      aggregate: (rows: MaklonPO[]) => {
        const counts = new Map<string, { n: number; tone: PillTone }>();
        for (const r of rows) {
          const b = statusOf(r);
          const cur = counts.get(b.label);
          counts.set(b.label, { n: (cur?.n ?? 0) + 1, tone: b.tone });
        }
        const entries = Array.from(counts);
        return (
          <span className="inline-flex flex-col items-center gap-1 align-middle">
            {entries.map(([label, c]) => statusPill(label, c.tone, entries.length > 1 ? `${c.n} ${label}` : label))}
          </span>
        );
      },
      render: (p) => statusPill(statusOf(p).label, statusOf(p).tone),
    },
    {
      key: "aksi",
      label: "Aksi",
      default: true,
      align: "right",
      // Baris kelompok (No. MRP / Vendor Produksi): batalkan approval semua PO di kelompok itu; baris PO: batalkan satu PO.
      aggregate: (rows: MaklonPO[]) => {
        const vendors = new Set(rows.map((r) => r.vendorProduksi));
        const title = vendors.size > 1 ? `${rows[0].mrpId} · semua vendor (${rows.length} PO)` : `${vendorNameOf(rows[0])} · ${rows[0].mrpId} (${rows.length} PO)`;
        return (
          <Button
            onClick={(e) => {
              e.stopPropagation();
              openCancel(title, rows.map((r) => r.id));
            }}
            variant="danger"
            size="xs"
          >
            Cancel approval ({rows.length})
          </Button>
        );
      },
      render: (p) => (
        <Button
          onClick={(e) => {
            e.stopPropagation();
            openCancel(p.id, [p.id]);
          }}
          variant="danger"
          size="xs"
        >
          Cancel approval
        </Button>
      ),
    },
  ];
  // Rincian PO (panel samping): catatan cancel line dari Procurement, lalu tabel warna dengan header gelap seperti rincian PO Material.
  const renderHistoryDetail = (p: MaklonPO) => (
    <div>
      {p.cancelledLines.length > 0 && (
        <div className="mb-2 rounded-md border border-[#EFC9C4] bg-danger-bg px-3 py-2 font-sans text-[11px] leading-[1.5] text-danger-fg">
          <div className="font-semibold">Cancel Line (dari Procurement)</div>
          {p.cancelledLines.map((c, i) => (
            <div key={i}>
              {c.warna ? `${c.warna} · ${c.lengan} — ` : ""}
              {c.rolls} roll{c.pcs ? ` (${c.pcs} pcs)` : ""}: {c.note}
            </div>
          ))}
        </div>
      )}
      {/* Komponen yang sama dengan Procurement > PO Approval untuk PO Maklon yang sama (qty dan harga Pendek/Panjang dipisah). */}
      <MaklonPoWarnaLenganTable
        vendorProduksi={p.vendorProduksi}
        amount={p.amount}
        aduanRows={aduanRowsOfPo(mrpDetails.find((d) => d.mrp.id === p.mrpId), p, maklonPOs)}
        hargaMaklon={hargaMaklon}
        headerGelap
      />
    </div>
  );

  return (
    <>
      {pending.length > 0 && (
        <div className="rounded-lg border border-[#CFE0EF] bg-info-bg px-5 py-3 font-sans text-[11.5px] leading-[1.5] text-info-fg">
          Begitu di-approve, PO Maklon <b>otomatis masuk ke portal / modul Vendor Produksi</b> terkait (menu PO Produksi, vendor dapat notifikasi), dan PO material terkait berpindah ke Paying Voucher (Invoice) dengan status <b>waiting invoice</b>.
        </div>
      )}
      {/* Item revisi 2026-09-17 (owner: "hide saja untuk saat ini, siapa tau masih dibutuhkan
         kedepannya, jadi sisa dipanggil lagi") -- disembunyikan, BUKAN dihapus. recentCancellations
         di atas tetap dihitung (biar gampang dipanggil balik nanti, tinggal ganti `false` jadi
         kondisi aslinya). */}
      {false && recentCancellations.length > 0 && (
        <div className="rounded-lg border border-[#EFC9C4] bg-danger-bg px-5 py-3 font-sans text-[11.5px] leading-[1.5] text-danger-fg">
          <div className="font-semibold">Notifikasi: PO material terkait ditutup oleh Procurement</div>
          {recentCancellations.map(({ po, c }, i) => (
            <div key={i} className="mt-1">
              {VENDOR_PRODUKSI[po.vendorProduksi]?.name ?? po.vendorProduksi} — {po.id}
              {c.warna ? ` · ${c.warna} · ${c.lengan}` : ""} · {c.rolls} roll{c.pcs ? ` (${c.pcs} pcs terpotong)` : ""} — remark: "{c.note}"
            </div>
          ))}
        </div>
      )}

      <div className="flex items-center gap-3 rounded-lg border border-border-subtle bg-surface-card px-4 py-3.5">
        <div>
          <div className="font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">No MRP (menunggu approval)</div>
          <select
            value={effectiveMrpId}
            onChange={(e) => setSelectedMrpId(e.target.value)}
            className="mt-1 rounded-md border border-[#DDE4EB] px-[11px] py-[9px] font-sans text-[12.5px] font-medium text-text-primary"
          >
            <option value="">— pilih MRP —</option>
            {selectable.map((d) => (
              <option key={d.mrp.id} value={d.mrp.id}>
                {d.mrp.id} · {formatPcs(d.mrp.qty)} pcs
              </option>
            ))}
          </select>
        </div>
        {scopedPending.length > 0 && (
          <button
            onClick={() => approveVendorGroup(scopedPending)}
            className="ml-auto rounded-md bg-success px-3.5 py-[9px] font-sans text-xs font-semibold text-white"
          >
            Approve semua PO MRP ini ({scopedPending.length})
          </button>
        )}
      </div>

      {scopedPending.length === 0 && (
        <div className="rounded-lg border border-border-subtle bg-surface-card px-5 py-8 text-center font-sans text-xs text-text-muted">
          Tidak ada PO maklon menunggu approval saat ini.
        </div>
      )}

      {scopedPending.length > 0 && (
        <div className="overflow-hidden rounded-lg border border-[#CFE0EF] bg-white">
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead>
                <tr className="border-b-2 border-accent-blue bg-info-bg font-sans text-[10.5px] font-medium uppercase tracking-wider text-info-fg">
                  <th className="px-5 py-[9px] text-left">Vendor Produksi / No PO</th>
                  <th className="px-3 py-[9px] text-right">Qty</th>
                  <th className="px-3 py-[9px] text-right">Nilai</th>
                  <th className="px-3 py-[9px] text-right">Aksi</th>
                </tr>
              </thead>
              <tbody>
                {Array.from(groupedByVendor.entries()).map(([vendor, pos]) => {
                  const vendorName = VENDOR_PRODUKSI[vendor]?.name ?? vendor;
                  const vendorQtyTotal = pos.reduce((a, p) => a + p.qty, 0);
                  const vendorAmountTotal = pos.reduce((a, p) => a + p.amount, 0);
                  const vendorOpen = openVendorPending.has(vendor);
                  return (
                    <Fragment key={vendor}>
                      <tr
                        onClick={() => toggleVendorPending(vendor)}
                        className={"cursor-pointer border-b border-[#CFE0EF] font-sans text-xs text-[#31414F] hover:bg-info-bg/60 " + (vendorOpen ? "bg-info-bg/50" : "")}
                      >
                        <td className="px-5 py-[11px]">
                          <span className="mr-1.5 text-info-fg">{vendorOpen ? "▾" : "▸"}</span>
                          <span className="font-semibold text-text-primary">{vendorName}</span>
                          <span className="ml-1.5 font-sans text-[10.5px] text-text-muted">{pos.length} PO</span>
                        </td>
                        <td className="px-3 py-[11px] text-right font-mono tabular-nums">{formatPcs(vendorQtyTotal)} pcs</td>
                        <td className="px-3 py-[11px] text-right font-mono font-medium tabular-nums">{formatRupiah(vendorAmountTotal)}</td>
                        <td className="px-3 py-[11px] text-right">
                          <Button
                            onClick={(e) => {
                              e.stopPropagation();
                              approveVendorGroup(pos);
                            }}
                            variant="success"
                            size="xs"
                          >
                            Approve vendor ini ({pos.length})
                          </Button>
                        </td>
                      </tr>
                      {vendorOpen &&
                        pos.map((po) => {
                          const poOpen = openPoPending === po.id;
                          return (
                            <Fragment key={po.id}>
                              <tr
                                onClick={() => setOpenPoPending(poOpen ? null : po.id)}
                                className={"cursor-pointer border-b border-[#E4EEF8] bg-[#F8FBFF] font-sans text-[11.5px] text-[#31414F] hover:bg-info-bg/60 " + (poOpen ? "bg-info-bg/50" : "")}
                              >
                                <td className="py-[10px] pl-12 pr-3">
                                  <span className="mr-1.5 text-info-fg">{poOpen ? "▾" : "▸"}</span>
                                  <span className="font-mono font-medium text-text-primary">{po.id}</span>
                                </td>
                                <td className="px-3 py-[10px] text-right font-mono tabular-nums">{formatPcs(po.qty)} pcs</td>
                                <td className="px-3 py-[10px] text-right font-mono font-medium tabular-nums">{formatRupiah(po.amount)}</td>
                                <td className="px-3 py-[10px] text-right">
                                  <Button
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      approveMaklonPo(po.id);
                                    }}
                                    variant="success"
                                    size="xs"
                                  >
                                    Approve
                                  </Button>
                                </td>
                              </tr>
                              {poOpen && (
                                <tr>
                                  <td colSpan={4} className="border-b border-[#E4EEF8] bg-white px-4 py-3 pl-12">
                                    <MaklonPoWarnaLenganTable
                                      vendorProduksi={po.vendorProduksi}
                                      amount={po.amount}
                                      aduanRows={aduanRowsOfPo(mrpDetails.find((d) => d.mrp.id === po.mrpId), po, maklonPOs)}
                                      hargaMaklon={hargaMaklon}
                                    />
                                  </td>
                                </tr>
                              )}
                            </Fragment>
                          );
                        })}
                    </Fragment>
                  );
                })}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-accent-blue bg-info-bg font-sans text-[11px] font-semibold text-info-fg">
                  <td className="px-5 py-[10px]">Total MRP {effectiveMrpId}</td>
                  <td className="px-3 py-[10px] text-right font-mono tabular-nums">{formatPcs(scopedPending.reduce((a, p) => a + p.qty, 0))} pcs</td>
                  <td className="px-3 py-[10px] text-right font-mono tabular-nums">{formatRupiah(scopedPending.reduce((a, p) => a + p.amount, 0))}</td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      )}

      {historyRows.length === 0 ? (
        <div className="rounded-lg border border-border-subtle bg-surface-card px-5 py-8 text-center font-sans text-xs text-text-muted">Belum ada PO vendor produksi.</div>
      ) : (
        <DataTable<MaklonPO>
          title="Semua PO Vendor Produksi (sudah di-approve Finance)"
          columns={historyColumns}
          rows={historyRows}
          keyOf={(p) => p.id}
          firstColumnLabel="No MRP / Vendor Produksi / No PO"
          firstColumnRender={(p) => <span className="font-mono font-medium">{p.id}</span>}
          defaultGroupBy={["No. MRP", "Vendor Produksi"]}
          singleOpenTop
          spreadAlign
          whiteRows
          groupCountText={() => null}
          filterDefs={[
            { label: "No. MRP", options: Array.from(mrpOrder.keys()), test: (p, v) => p.mrpId === v },
            { label: "Vendor Produksi", options: Array.from(new Set(historyRows.map(vendorNameOf))).sort(), test: (p, v) => vendorNameOf(p) === v },
            { label: "Status", options: Array.from(new Set(historyRows.map((p) => statusOf(p).label))), test: (p, v) => statusOf(p).label === v },
          ]}
          search={{ placeholder: "Cari No PO, MRP, vendor…", getText: (p) => `${p.id} ${p.mrpId} ${vendorNameOf(p)} ${statusOf(p).label}` }}
          renderExpanded={renderHistoryDetail}
          emptyText="Belum ada PO vendor produksi."
        />
      )}

      {cancelTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B131B]/45 p-4" onClick={() => !cancelBusy && setCancelTarget(null)}>
          <div className="w-full max-w-[440px] rounded-lg bg-white shadow-[0_8px_24px_rgba(11,19,27,.2)]" onClick={(e) => e.stopPropagation()}>
            <div className="border-b border-border-subtle px-5 py-3.5 font-sans text-[13px] font-semibold text-text-primary">Cancel approval PO Produksi</div>
            <div className="px-5 py-4 font-sans text-xs text-[#31414F]">
              <div className="font-semibold text-text-primary">{cancelTarget.title}</div>
              <ul className="mt-2 list-disc space-y-1 pl-4 text-[11.5px] leading-[1.5] text-text-muted">
                <li>PO kembali menunggu approval (PO Level 3-4: antrean Finance; PO di bawah Level 3: antrean approver terakhirnya, mis. SCM) dan ditarik dari PO Produksi Saya milik vendor.</li>
                <li>Hanya bisa selagi vendor belum mulai produksi (belum ada roll Resting/Cutting atau koli).</li>
                <li>Vendor, Procurement, dan SCM menerima notifikasi.</li>
              </ul>
              <div className="mt-3 text-[11px] font-semibold uppercase tracking-wider text-text-muted">Alasan (wajib)</div>
              <textarea
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                rows={3}
                className="mt-1 w-full rounded-md border border-[#DDE4EB] px-3 py-2 font-sans text-xs text-text-primary"
              />
              {cancelError && <div className="mt-2 rounded-md border border-danger bg-danger-bg px-3 py-2 text-[11.5px] text-danger-fg">{cancelError}</div>}
              <div className="mt-3 flex justify-end gap-2">
                <Button onClick={() => setCancelTarget(null)} variant="muted" size="xs" disabled={cancelBusy}>
                  Batal
                </Button>
                <Button onClick={submitCancel} variant="danger" size="xs" disabled={cancelBusy || !cancelReason.trim()}>
                  {cancelBusy ? "Memproses…" : "Cancel approval"}
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
