"use client";

import { useSysadminMode } from "@/lib/shell/use-sysadmin-mode";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { DataTable, type ColumnDef } from "@/components/mrp/data-table";
import { alertDialog } from "@/components/ui/confirm-dialog";
import { AppShell } from "@/components/shell/app-shell";
import { lencanaSeragam, StatusPill } from "@/components/ui/status-pill";
import { PicText } from "@/components/mrp/actor-tag";
import { Button } from "@/components/ui/button";
import { VendorAuthGuard } from "@/components/mrp/vendor-auth-guard";
import { useMrpStore } from "@/lib/mrp/store";
import {
  addDays,
  describeRollCodeConflict,
  findRollCodeConflict,
  goodReceiveInputRequiredForMrp,
  formatDate,
  formatDecimal,
  formatPcs,
  invoiceBadge,
  materialReceivedForMaklon,
  mrpDetailFor,
  rollArrivalProgress,
  rollArrivalStatus,
  rollArrivalStatusBadge,
} from "@/lib/mrp/derive";
import { countGoodReceiveEligibleForMrp, pendingMarker } from "@/lib/shell/badges";
import { VENDOR_PRODUKSI } from "@/lib/mrp/seed";
import { invoiceForSuratJalan, invoiceUsesSuratJalan, suratJalanActiveForMrp } from "@/lib/invoice-import/surat-jalan";
import { SuratJalanScanModal } from "@/components/vendor-maklon/surat-jalan-scan-modal";

/** Tombol "Scan / unggah surat jalan" disembunyikan sementara (owner 2026-12-07). Ubah ke true untuk menampilkannya lagi;
 *  modal, aksi server, dan isian code roll manual tidak berubah. */
const SHOW_SURAT_JALAN_SCAN = false;
import { SysadminActionsBar } from "@/components/sysadmin/correction-dialog";
import { RollCodeEditor } from "@/components/sysadmin/roll-code-editor";
import { rollArrivalCorrections } from "@/components/sysadmin/vendor-corrections";
import { aduanRowsOfPo } from "@/lib/mrp/exportPoExcel";
import type { Lengan, MaklonPO } from "@/lib/mrp/types";

// Revisi 2026-09-29 (owner: "buat untuk vendor produksi bisa input code lot"): codeLot opsional,
// cuma dipakai kalau roll ini BELUM punya code_lot dari Procurement (lihat gating input di render
// di bawah -- kalau r.codeLot sudah terisi, tetap read-only seperti sebelumnya).
type DraftCode = { codeRoll: string };

// Revisi 2026-09-20 (owner): item tambahan (Rib/Kerah/Manset) ikut terfilter per warna. Item yang warnanya
// kosong (mis. Bur/umum) dikelompokkan ke pilihan "Tanpa warna (umum)" memakai sentinel ini.
const NO_WARNA = "__TANPA_WARNA__";
const warnaLabel = (w: string) => (w === NO_WARNA ? "Tanpa warna (umum)" : w);

// Kolom popup "Terima Material": Roll/Item | Code roll/Warna | Berat | PIC | Status. Kolom pertama rata kiri, terakhir rata kanan, di antaranya rata tengah
// (owner 2026-12-23). Tabel item tambahan memakai kolom yang sama supaya lurus dengan tabel roll.
const RECEIVE_GRID_ROLL = "minmax(80px,1fr) minmax(200px,1.6fr) minmax(120px,1fr) minmax(100px,1fr) minmax(190px,1.2fr)";
const ROLL_PAGE_SIZE = 10;

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

function randomLetters(n: number): string {
  let s = "";
  for (let i = 0; i < n; i++) s += LETTERS[Math.floor(Math.random() * LETTERS.length)];
  return s;
}

function randomDigits(n: number): string {
  let s = "";
  for (let i = 0; i < n; i++) s += Math.floor(Math.random() * 10);
  return s;
}

/** Format contoh: HSGU23492384 (4 huruf + 8 digit). */
function generateCodeRoll(taken: Set<string>): string {
  let code = "";
  do {
    code = randomLetters(4) + randomDigits(8);
  } while (taken.has(code));
  return code;
}

/** Angka total pcs: kosong ditulis "—", sama dengan baris di atasnya. */
const totalPcs = (n: number) => (n > 0 ? formatPcs(n) : "—");

/** Menyamakan baris yang dibuka DataTable dengan invoice terpilih halaman ini: dipasang di rincian baris, jadi terpasang = baris terbuka. */
function ExpandSync({ id, onOpen, onClose, children }: { id: string; onOpen: (id: string) => void; onClose: (id: string) => void; children: ReactNode }) {
  const handlers = useRef({ onOpen, onClose });
  useEffect(() => {
    handlers.current = { onOpen, onClose };
  });
  useEffect(() => {
    const h = handlers.current;
    h.onOpen(id);
    return () => h.onClose(id);
  }, [id]);
  return <>{children}</>;
}

function ReceivingContent({ vendorId }: { vendorId: string }) {
  const sysadminMode = useSysadminMode();
  const invoices = useMrpStore((s) => s.invoices);
  const maklonPOs = useMrpStore((s) => s.maklonPOs);
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const startProductionColors = useMrpStore((s) => s.startProductionColors);
  const markRollArrived = useMrpStore((s) => s.markRollArrived);
  const receiveRawMaterialAddBuy = useMrpStore((s) => s.receiveRawMaterialAddBuy);
  const receiveMaterialBatch = useMrpStore((s) => s.receiveMaterialBatch);

  const [selectedMrpId, setSelectedMrpId] = useState("");
  // Filter status PO material — default "Semua" (perilaku lama). Sengaja dipisah dari status
  // asli invoice ("DELIVERY"/"RECEIVING") supaya list yang sudah RECEIVING (biasanya jauh lebih
  // banyak) tidak menenggelamkan yang masih DELIVERY dan justru butuh dipantau/ditindaklanjuti.
  // Dinaikkan untuk menutup rincian baris yang terbuka di tabel PO material (tombol Tutup popup HP).
  const [collapseSignal, setCollapseSignal] = useState(0);
  const [selectedInvoiceId, setSelectedInvoiceId] = useState("");
  const [scanOpen, setScanOpen] = useState(false);
  // Revisi 2026-09-23 (owner: "tidak usah dibagi jadi sub tab tipe lengan ... buat ada halaman-
  // halaman tabel"): dulu selectedColorKey = SATU lengan aktif (tab Pendek/Panjang, ganti-ganti).
  // Sekarang Pendek & Panjang tampil sekaligus sebagai 1 list roll gabungan (tidak ada tab lagi),
  // dipaginasi ROLL_PAGE_SIZE baris/halaman supaya tidak kepanjangan untuk warna dengan banyak roll.
  const [rollPage, setRollPage] = useState(0);
  // Pencarian code roll di popup Terima Material (owner 2026-12-23): daftar langsung tersaring saat diketik / dipindai.
  const [rollQuery, setRollQuery] = useState("");
  const resetRollView = () => {
    setRollPage(0);
    setRollQuery("");
  };
  // Revisi 2026-09-20 (owner): daftar "Pilih warna" digabung PER WARNA (bukan per warna·lengan) supaya
  // tidak panjang; kalau 1 warna punya 2 lengan, user memilih sub-tab lengannya (Pendek/Panjang) dulu
  // sebelum menerima bahan. selectedWarna = warna yang dibuka; selectedColorKey = warna|lengan aktif.
  const [selectedWarna, setSelectedWarna] = useState("");
  const [draftCode, setDraftCode] = useState<Record<string, DraftCode>>({});
  // Item revisi 2026-09-18 (owner, Gambar 3) -- toggle "Pilih warna" chip row, lihat catatan
  // panjang di dekat pemakaiannya di bawah.
  // Revisi 2026-09-23 (owner: "hilangkan tampilkan/sembunyikan, tapi ada filter di header status"):
  // boolean toggle DIGANTI filter 3-opsi (Semua / Belum lengkap / Lengkap), gaya sama seperti filter
  // Status PO material di atasnya (tombol berjajar, bukan link teks).
  const [colorStatusFilter, setColorStatusFilter] = useState<"ALL" | "BELUM" | "LENGKAP">("ALL");
  const [colorWarnaQuery, setColorWarnaQuery] = useState("");

  const eligible = invoices.filter((i) => i.destinationVendor === vendorId && (i.status === "DELIVERY" || i.status === "RECEIVING"));
  // MRP tetap tampil di dropdown selama masih ada invoice DELIVERY atau RECEIVING (termasuk yang
  // sudah mulai diterima tapi belum semua roll-nya ditandai) — sebelumnya cuma DELIVERY, jadi MRP
  // hilang begitu roll pertama ditandai meski masih ada roll lain yang belum ditandai.
  const mrpIds = Array.from(new Set(eligible.map((i) => i.mrpId)));
  const mrpInvoicesAll = eligible.filter((i) => i.mrpId === selectedMrpId);
  const selectedInvoice = eligible.find((i) => i.id === selectedInvoiceId) ?? null;
  // PO maklon untuk MRP ini yang masih menunggu bahan TAPI bahannya sudah mulai diterima —
  // aksi "Mulai Produksi" sengaja ditaruh di sini (bukan di PO Produksi Saya) supaya begitu
  // vendor selesai tandai roll diterima, langsung bisa lanjut produksi tanpa pindah halaman.
  // Mulai produksi per warna (2026-10-22): PO yang sudah PRODUCTION dengan daftar warna (startedColors) juga tetap muncul di
  // sini selama masih ada warna yang bahannya sudah diterima tapi belum dimulai.
  // Revisi 2026-11-17 (owner: vendor BAYU W43 punya PO awal + PO susulan -2, dan kedua kartu menampilkan daftar yang sama persis): item diterima, estimasi, dan
  // roll tanpa code dihitung PER PO (hanya warna milik PO itu, lihat `aduanRowsOfPo`), bukan per MRP + vendor. PO yang warnanya belum ada yang diterima tidak tampil.
  const readyMaklonPOs = maklonPOs.filter((p) => {
    if (p.mrpId !== selectedMrpId || p.vendorProduksi !== vendorId) return false;
    const own = receivedItemsFor(p.mrpId, p);
    const waiting = p.status === "FULL_WAITING_MATERIAL" || p.status === "PARTIAL_WAITING_MATERIAL";
    const partial = p.status === "PRODUCTION" && (p.startedColors?.length ?? 0) > 0 && own.some((it) => !(p.startedColors ?? []).includes(it.warna + "|" + it.lengan));
    return (waiting || partial) && own.length > 0 && materialReceivedForMaklon(p.mrpId, p.vendorProduksi, invoices);
  });
  const colorOptions = selectedInvoice?.colorEntries ?? [];
  const warnaColorEntries = colorOptions
    .filter((c) => c.warna === selectedWarna && c.rolls.length > 0)
    .sort((a, b) => (a.lengan === "PENDEK" ? 0 : 1) - (b.lengan === "PENDEK" ? 0 : 1));
  // Daftar roll GABUNGAN semua lengan warna ini, tiap baris tahu lengan asalnya sendiri.
  const combinedRolls = warnaColorEntries.flatMap((c) =>
    c.rolls.map((grossKg, idx) => ({ lengan: c.lengan, idx, grossKg, codeLot: c.lots?.[idx]?.trim() || "", presetCode: c.codeRolls?.[idx]?.trim() || "" }))
  );
  function rollKey(lengan: Lengan, idx: number): string {
    return lengan + "|" + idx;
  }
  function arrivalFor(lengan: Lengan, idx: number) {
    return selectedInvoice?.rollArrivals[selectedWarna + "|" + lengan]?.[idx] ?? null;
  }

  // Ringkasan per warna (roll diterima/total, qty pendek/panjang, status lengkap) -- dulu dihitung di
  // dalam IIFE render, sekarang di level komponen supaya dipakai bareng oleh filter Status di header
  // kartu invoice DAN tabel "Pilih warna" di bawahnya.
  const colorGroups = (() => {
    if (!selectedInvoice) return [];
    const aduanRows = mrpDetailFor(selectedInvoice.mrpId, mrpDetails)?.aduanRows.filter((a) => a.vendor === vendorId) ?? [];
    return warnaListFor(selectedInvoice).map((warna) => {
      const entries = colorOptions.filter((c) => c.warna === warna);
      const totalRoll = entries.reduce((sum, c) => sum + c.rolls.length, 0);
      const arrivedRoll = entries.reduce(
        (sum, c) => sum + c.rolls.filter((_, idx) => selectedInvoice.rollArrivals[c.warna + "|" + c.lengan]?.[idx]).length,
        0
      );
      const items = selectedInvoice.addBuys.filter((it) => (it.warna || NO_WARNA) === warna);
      const itemTotal = items.length;
      const itemReceived = items.filter((it) => selectedInvoice.addBuyReceipts[it.id]).length;
      const rollsDone = totalRoll === 0 || arrivedRoll === totalRoll;
      const itemsDone = itemTotal === 0 || itemReceived === itemTotal;
      const complete = (totalRoll > 0 || itemTotal > 0) && rollsDone && itemsDone;
      const qtyPendek = aduanRows.filter((a) => a.warna === warna && a.lengan === "PENDEK").reduce((s, a) => s + a.qty, 0);
      const qtyPanjang = aduanRows.filter((a) => a.warna === warna && a.lengan === "PANJANG").reduce((s, a) => s + a.qty, 0);
      return { warna, totalRoll, arrivedRoll, itemTotal, itemReceived, complete, qtyPendek, qtyPanjang };
    });
  })();
  const colorCompleteCount = colorGroups.filter((g) => g.complete).length;
  const colorBelumCount = colorGroups.length - colorCompleteCount;
  // Warna yang lagi dipilih SELALU ikut tampil apa pun filternya, supaya tidak tiba-tiba hilang dari
  // layar begitu selesai ditandai lengkap.
  const visibleColorGroups = colorGroups.filter((g) => {
    if (g.warna === selectedWarna) return true;
    if (colorWarnaQuery.trim() && !warnaLabel(g.warna).toLowerCase().includes(colorWarnaQuery.trim().toLowerCase())) return false;
    if (colorStatusFilter === "LENGKAP") return g.complete;
    if (colorStatusFilter === "BELUM") return !g.complete;
    return true;
  });
  // Revisi 2026-09-23 (owner: "buat untuk bisa diclose untuk tabel dibawahnya, Terima Material"):
  // menutup kartu "Terima Material" = kosongkan warna terpilih (kartu itu dipagari `selectedWarna`).
  function closeTerimaMaterial() {
    setSelectedWarna("");
    setDraftCode({});
    resetRollView();
  }

  // Auto-generate Code Roll per roll (unik dalam batch ini) begitu warna dipilih — demi kebutuhan
  // simulasi supaya tidak perlu input manual. Tetap bisa diedit sebelum "Tandai diterima".
  // Ditandai berdasarkan rollArrivals (bukan rollReceipts lagi) — roll sudah dianggap "selesai di
  // sini" begitu ditandai diterima, tidak perlu menunggu ditimbang (itu di Cutting).
  // Item revisi 2026-09-08: Code Lot TIDAK LAGI di-auto-generate/diinput di sini — sudah diinput
  // Procurement saat Paying Voucher (ColorEntry.lots), ditampilkan read-only di tabel di bawah.
  useEffect(() => {
    if (combinedRolls.length === 0 || !selectedInvoice) return;
    // W40+ (owner 2026-10-22): code roll dikosongkan -- diisi manual oleh vendor, tidak ada isian otomatis.
    if (goodReceiveInputRequiredForMrp(selectedInvoice.mrpId)) return;
    setDraftCode((prev) => {
      const usedRoll = new Set(Object.values(prev).map((c) => c.codeRoll).filter(Boolean));
      const next = { ...prev };
      let changed = false;
      for (const r of combinedRolls) {
        const key = rollKey(r.lengan, r.idx);
        if (arrivalFor(r.lengan, r.idx) || next[key] || r.presetCode) continue;
        const codeRoll = generateCodeRoll(usedRoll);
        usedRoll.add(codeRoll);
        next[key] = { codeRoll };
        changed = true;
      }
      return changed ? next : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedWarna]);

  function pickMrp(mrpId: string) {
    setSelectedMrpId(mrpId);
    setSelectedInvoiceId("");
    setSelectedWarna("");
    setDraftCode({});
    resetRollView();
  }

  // Item revisi 2026-09-18 (owner: "ganti redaksi 'Pilih' jadi 'Lihat Detail', bisa di-close lagi
  // tabelnya") -- dulu SELALU set selectedInvoiceId (sekali diklik, tidak bisa ditutup lagi selain
  // pindah pilih invoice lain). Sekarang toggle: klik baris yang SEDANG terbuka lagi -> tutup
  // (selectedInvoiceId dikosongkan), sama seperti pola expand/collapse baris di tabel lain.
  // Sejak 2026-12-11 buka/tutup baris diatur DataTable (klik baris); ExpandSync memanggil dua fungsi ini.
  // Revisi 2026-10-21 (owner: "jangan munculkan popupnya"): membuka baris HANYA menampilkan tabel warna di bawahnya -- popup Terima Material
  // baru muncul saat tombol Terima/Lihat di baris warna diklik (pickWarna).
  // Invoice terpilih terbaru untuk closeInvoice (dipanggil dari efek pembersih ExpandSync, bisa setelah baris lain sudah dibuka).
  const selectedInvoiceRef = useRef("");
  function openInvoice(id: string) {
    selectedInvoiceRef.current = id;
    setSelectedInvoiceId(id);
    setSelectedWarna("");
    setDraftCode({});
    resetRollView();
    setColorStatusFilter("ALL");
    setColorWarnaQuery("");
  }
  function closeInvoice(id: string) {
    if (selectedInvoiceRef.current !== id) return;
    selectedInvoiceRef.current = "";
    setSelectedInvoiceId("");
    setSelectedWarna("");
    setDraftCode({});
    resetRollView();
  }

  // Revisi 2026-09-20 (owner): TIDAK perlu klik lengan dulu -- begitu warna dipilih, tampilan pertama
  // langsung lengan PENDEK kalau warna itu punya Pendek & Panjang; kalau cuma Panjang ya Panjang.
  function warnaListFor(inv: { colorEntries: { warna: string }[]; addBuys: { warna: string }[] }): string[] {
    const list = Array.from(new Set(inv.colorEntries.map((c) => c.warna)));
    for (const b of inv.addBuys) {
      const w = b.warna || NO_WARNA;
      if (!list.includes(w)) list.push(w);
    }
    return list;
  }
  function pickWarna(warna: string) {
    if (selectedWarna === warna) {
      closeTerimaMaterial();
      return;
    }
    setSelectedWarna(warna);
    setDraftCode({});
    resetRollView();
  }

  // Code roll bawaan dari invoice supplier (upload FABRIKU) = isian awal roll yang belum diterima; vendor TETAP boleh mengubahnya
  // (mis. label fisik beda). Roll tanpa kode bawaan memakai alur lama (diisi vendor).
  function draftOf(lengan: Lengan, idx: number): DraftCode {
    return draftCode[rollKey(lengan, idx)] ?? { codeRoll: combinedRolls.find((r) => r.lengan === lengan && r.idx === idx)?.presetCode ?? "" };
  }

  // Code roll harus unik (owner 2026-10-05): cek ke semua roll yang sudah terdaftar DAN ke isian roll lain di
  // layar ini. Mengembalikan keterangan roll yang sudah memakainya (berat kotor, code lot, tanggal diterima).
  function codeConflictFor(lengan: Lengan, idx: number, codeRoll: string): string | null {
    if (!selectedInvoice || !codeRoll.trim()) return null;
    const found = findRollCodeConflict(codeRoll, invoices, { invoiceId: selectedInvoice.id, warna: selectedWarna, lengan, rollIndex: idx });
    if (found) return describeRollCodeConflict(found);
    const norm = codeRoll.trim().toLowerCase();
    const other = combinedRolls.find(
      (r) => !arrivalFor(r.lengan, r.idx) && !(r.lengan === lengan && r.idx === idx) && draftOf(r.lengan, r.idx).codeRoll.trim().toLowerCase() === norm
    );
    return other ? `Code roll ${codeRoll.trim()} juga diisi untuk Roll ${other.idx + 1} (${other.lengan}) di layar ini -- code roll tidak boleh sama.` : null;
  }

  function markArrived(lengan: Lengan, idx: number) {
    if (!selectedInvoice) return;
    const code = draftOf(lengan, idx);
    if (!code.codeRoll.trim()) return;
    if (codeConflictFor(lengan, idx, code.codeRoll)) return;
    markRollArrived(selectedInvoice.id, selectedWarna, lengan, idx, code.codeRoll.trim());
  }

  // Revisi 2026-09-19 (owner: "tabel terima material & tabel di atasnya ter-close begitu klik Mulai
  // Produksi"): detail PO + tabel Terima Material ditutup (sama seperti klik "Tutup detail") --
  // dipanggil SEBELUM aksinya (optimistic, PO langsung pindah status) supaya tidak ada jeda tampil.
  function startProduction(maklonPoId: string) {
    selectedInvoiceRef.current = "";
    setCollapseSignal((n) => n + 1); // baris PO material yang terbuka ikut ditutup
    setSelectedInvoiceId("");
    setSelectedWarna("");
    setDraftCode({});
    resetRollView();
    setColorStatusFilter("ALL");
    setColorWarnaQuery("");
    void startProductionColors(maklonPoId, "ALL").catch(() => {});
  }

  // Revisi 2026-09-19 (owner: "simpan semua untuk roll dan simpan semua untuk item tambahan (Rib,
  // Kerah, Manset) dipisah"): dulu SATU tombol "Terima semua" menerima roll warna terpilih SEKALIGUS
  // semua item tambahan invoice ini (item tambahan dari warna-warna lain ikut tersimpan padahal
  // user cuma mau menerima roll 1 warna). Sekarang dua aksi terpisah:
  //   - receiveAllRolls: HANYA roll warna·lengan yang sedang dipilih;
  //   - receiveAllAddBuys: HANYA item tambahan invoice ini (tidak menyentuh roll).
  // Keduanya tetap 1 optimistic patch + 1 tulisan server (receiveMaterialBatch), tanpa flicker.
  const pendingRolls = selectedInvoice ? combinedRolls.filter((r) => !arrivalFor(r.lengan, r.idx)) : [];
  // Item tambahan yang ditampilkan/diterima = HANYA yang warnanya cocok dengan warna terpilih.
  const selectedWarnaItems = selectedInvoice && selectedWarna ? selectedInvoice.addBuys.filter((b) => (b.warna || NO_WARNA) === selectedWarna) : [];
  const pendingAddBuyIds = selectedInvoice ? selectedWarnaItems.filter((b) => !selectedInvoice.addBuyReceipts[b.id]).map((b) => b.id) : [];
  // Code lot tidak lagi diinput/diwajibkan (owner 2026-11-05: acuan sekarang code roll saja).
  // Code roll WAJIB terisi sebelum roll boleh diterima (Terima / Terima semua roll).
  const rollsMissingCode = pendingRolls.filter((r) => !draftOf(r.lengan, r.idx).codeRoll.trim());
  // Owner 2026-11-19: vendor tidak lagi mengetik code roll. Code roll datang dari invoice supplier (FABRIKU) atau dari SURAT JALAN yang diunggah Procurement (KNITTO) dan tampil read-only;
  // roll tanpa code dari supplier surat-jalan menunggu surat jalan. Hanya supplier tanpa keduanya (input manual / supplier lain) yang masih boleh diisi vendor.
  // Mulai MRP W45 saja (owner 2026-11-19); W44 ke bawah tetap alur lama (vendor mengisi/mengubah code roll).
  const sjFlow = !!selectedInvoice && suratJalanActiveForMrp(selectedInvoice.mrpId);
  const viaSj = !!selectedInvoice && invoiceUsesSuratJalan(selectedInvoice.supplier, selectedInvoice.mrpId);
  // Roll di SELURUH invoice (semua warna) yang belum diterima dan belum punya code roll (tidak ada dari invoice supplier / surat jalan): vendor WAJIB mengisinya (catatan di baris invoice dan di rincian).
  const uncodedRollCount = (inv: Parameters<typeof invoiceForSuratJalan>[0]) =>
    invoiceForSuratJalan(inv).colorEntries.reduce((s, c) => s + (c.codeRolls ?? []).filter((x, idx) => !x && !inv.rollArrivals?.[c.warna + "|" + c.lengan]?.[idx]).length, 0);
  const selectedNoCode = selectedInvoice ? uncodedRollCount(selectedInvoice) : 0;
  const rollsWithCodeConflict = pendingRolls.filter((r) => codeConflictFor(r.lengan, r.idx, draftOf(r.lengan, r.idx).codeRoll));
  function receiveAllRolls() {
    if (!selectedInvoice || pendingRolls.length === 0 || rollsMissingCode.length > 0 || rollsWithCodeConflict.length > 0) return;
    // Pendek & Panjang sekarang digabung 1 list -- receiveMaterialBatch tetap per LENGAN (kontrak
    // server tidak berubah), jadi dikelompokkan dulu lalu dikirim per grup.
    for (const c of warnaColorEntries) {
      const rollsForLengan = pendingRolls.filter((r) => r.lengan === c.lengan);
      if (rollsForLengan.length === 0) continue;
      receiveMaterialBatch(
        selectedInvoice.id,
        selectedWarna,
        c.lengan,
        rollsForLengan.map((r) => ({
          rollIndex: r.idx,
          codeRoll: draftOf(r.lengan, r.idx).codeRoll.trim(),
        })),
        []
      );
    }
  }
  function receiveAllAddBuys() {
    if (!selectedInvoice || pendingAddBuyIds.length === 0) return;
    receiveMaterialBatch(selectedInvoice.id, "", "PENDEK", [], pendingAddBuyIds);
  }

  // Revisi 2026-09-19 (owner: "tidak bisa lanjut ke produksi kalau ada roll yang tidak diinput code
  // rollnya"): roll yang SUDAH diterima tapi code rollnya kosong (mis. data lama) -- "Mulai Produksi"
  // untuk MRP ini diblokir sampai semuanya punya code roll.
  function rollsWithoutCode(mrpId: string) {
    const out: { invoiceId: string; poId: string; warna: string; lengan: Lengan; idx: number }[] = [];
    for (const inv of invoices) {
      if (inv.mrpId !== mrpId || inv.destinationVendor !== vendorId) continue;
      for (const c of inv.colorEntries) {
        const key = c.warna + "|" + c.lengan;
        (inv.rollArrivals[key] ?? []).forEach((a, idx) => {
          if (a && !a.codeRoll?.trim()) out.push({ invoiceId: inv.id, poId: inv.poId, warna: c.warna, lengan: c.lengan, idx });
        });
      }
    }
    return out;
  }
  const [legacyCodeDraft, setLegacyCodeDraft] = useState<Record<string, string>>({});

  // Item revisi 2026-09-19: daftar "item diterima" untuk kartu Mulai Produksi -- dihitung dari roll
  // yang SUDAH ditandai diterima (semua invoice MRP ini ke vendor ini), dibandingkan rencana roll
  // dari aduan pola; estimasi pcs = qty aduan x (roll diterima / roll rencana).
  function receivedItemsFor(mrpId: string, po?: MaklonPO) {
    const detail = mrpDetailFor(mrpId, mrpDetails);
    const allAduan = detail?.aduanRows.filter((a) => a.vendor === vendorId) ?? [];
    // Dengan `po`: hanya warna·lengan milik PO itu (PO awal vs susulan). Tanpa PO yang memecah, hasilnya sama dengan semua aduan vendor.
    const aduan = po ? aduanRowsOfPo(detail, po, maklonPOs) : allAduan;
    const ownKeys = po && aduan.length < allAduan.length ? new Set(aduan.map((a) => a.warna + "|" + a.lengan)) : null;
    const map = new Map<string, { warna: string; lengan: string; arrived: number; invoiced: number }>();
    for (const inv of invoices) {
      if (inv.mrpId !== mrpId || inv.destinationVendor !== vendorId) continue;
      for (const c of inv.colorEntries) {
        const key = c.warna + "|" + c.lengan;
        if (ownKeys && !ownKeys.has(key)) continue;
        const arrivals = inv.rollArrivals[key] ?? [];
        const g = map.get(key) ?? { warna: c.warna, lengan: c.lengan, arrived: 0, invoiced: 0 };
        g.invoiced += c.rolls.length;
        g.arrived += c.rolls.filter((_, i) => arrivals[i] != null).length;
        map.set(key, g);
      }
    }
    return Array.from(map.values())
      .filter((g) => g.arrived > 0)
      .map((g) => {
        const rows = aduan.filter((a) => a.warna === g.warna && a.lengan === g.lengan);
        const plannedRoll = rows.reduce((s, a) => s + a.qtyRoll, 0) || g.invoiced;
        const plannedPcs = rows.reduce((s, a) => s + a.qty, 0);
        const ratio = plannedRoll > 0 ? Math.min(1, g.arrived / plannedRoll) : 1;
        return { ...g, plannedRoll, estPcs: Math.round(plannedPcs * ratio) };
      })
      .sort((a, b) => a.warna.localeCompare(b.warna, "id-ID") || a.lengan.localeCompare(b.lengan));
  }

  // Item 2 (feedback batch 2026-09-07): status RECEIVING tidak bedakan "baru mulai" dari "sudah
  // sebagian roll masuk" -- begitu masih ada roll yang belum ditandai, tampilkan pill "PARSIAL"
  // (rollArrivalStatusBadge, sudah dipakai identik di Material Tracking Procurement) SEBAGAI
  // GANTI pill status invoice, tetap 1 pill sesuai keputusan owner sebelumnya (lihat komentar di
  // bawah) -- bukan pill tambahan.
  function invoiceStatusPill(i: (typeof eligible)[number]) {
    if (i.status === "RECEIVING" && rollArrivalStatus(i) === "PARSIAL") return rollArrivalStatusBadge("PARSIAL");
    return invoiceBadge(i.status);
  }

  // Lencana status selebar label terpanjang di daftar MRP ini.
  const statusChars = Math.max(0, ...mrpInvoicesAll.map((i) => invoiceStatusPill(i).label.length));

  const poColumns: ColumnDef<(typeof eligible)[number]>[] = [
    { key: "noPo", label: "No PO", default: false, render: (i) => i.poId },
    { key: "supplier", label: "Supplier", default: true, render: (i) => i.supplier },
    // Satu pill status (DELIVERY / RECEIVING / PARSIAL), lihat invoiceStatusPill.
    {
      key: "status",
      label: "Status",
      default: true,
      render: (i) => (
        <StatusPill tone={invoiceStatusPill(i).tone} className="justify-center border" style={lencanaSeragam(statusChars)}>
          {invoiceStatusPill(i).label}
        </StatusPill>
      ),
    },
    {
      key: "roll",
      label: "Roll diterima",
      default: true,
      render: (i) => {
        const progress = rollArrivalProgress(i);
        return (
          <span className={progress.arrived < progress.total ? "text-warning-fg" : "text-success-fg"}>
            {progress.arrived}/{progress.total} roll
          </span>
        );
      },
    },
    { key: "tglKirim", label: "Tanggal kirim", default: true, render: (i) => formatDate(i.deliveredAt) },
    { key: "tglTerima", label: "Tanggal terima", default: true, render: (i) => formatDate(i.receivedAt) },
    {
      key: "target",
      label: "Target selesai produksi",
      default: true,
      render: (i) => (i.receivedAt ? formatDate(addDays(i.receivedAt, VENDOR_PRODUKSI[vendorId]?.productionLeadDays ?? 7)) : "—"),
    },
    {
      key: "aksi",
      label: "Aksi",
      default: true,
      // Klik baris (termasuk tombol ini) membuka/menutup rincian warna.
      render: (i) => (
        <Button variant={selectedInvoiceId === i.id ? "muted" : "primary"} size="xs">
          {selectedInvoiceId === i.id ? "Tutup detail ✕" : "Lihat Detail →"}
        </Button>
      ),
    },
  ];

  // Kartu detail warna PO terpilih -- sekarang ditampilkan TEPAT di bawah baris PO yang diklik (owner 2026-10-21), bukan
  // di bawah seluruh daftar.
  const colorDetailInner = selectedInvoice ? (
    <>
            {/* Revisi 2026-09-23 (owner: "yang ditabel PO-SUP-... apa tidak bisa diheader tabel
                ditempatkan filternya? jadi di header status dan warna itu ada filternya"): filter
                Status (Belum lengkap/Lengkap/Semua) + filter Warna (cari nama warna) DIPINDAH ke
                baris header kartu ini, berdampingan dengan No. PO + status pill PO-nya -- dulu ada
                bar "Pilih warna" terpisah di bawah, sekarang jadi satu baris header. */}
            {/* Owner 2026-12-23: keterangan No PO, status, supplier, dan No faktur di atas tabel warna dihapus (sudah ada di baris tabel). */}
            <div className="flex flex-wrap items-center justify-end gap-2">
              {colorGroups.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 max-md:w-full max-md:gap-2">
                  <input
                    value={colorWarnaQuery}
                    onChange={(e) => setColorWarnaQuery(e.target.value)}
                    placeholder="Cari warna…"
                    className="input h-[30px] w-[140px] !py-1 text-[11px] max-md:hidden"
                  />
                  {/* HP: hanya chip Belum lengkap & Lengkap; ketuk lagi chip yang aktif = kembali tampil semua (default). */}
                  <div className="vp-chips flex w-full gap-2 md:hidden">
                    {(
                      [
                        { key: "BELUM" as const, label: `Belum lengkap (${colorBelumCount})` },
                        { key: "LENGKAP" as const, label: `Lengkap (${colorCompleteCount})` },
                      ]
                    ).map((opt) => (
                      <button
                        key={opt.key}
                        onClick={() => setColorStatusFilter(colorStatusFilter === opt.key ? "ALL" : opt.key)}
                        className={
                          "min-h-9 rounded-full border px-3.5 font-sans text-[12.5px] font-semibold " +
                          (colorStatusFilter === opt.key ? "border-action-primary bg-action-primary text-white" : "border-[#D9E0E8] bg-white text-text-primary")
                        }
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                  {/* Pembungkus `contents` tidak mengubah tata letak di tablet/desktop; di HP diganti chip di atas. */}
                  <div className="contents max-md:hidden">
                  {(
                    [
                      { key: "BELUM" as const, label: `Belum lengkap (${colorBelumCount})` },
                      { key: "LENGKAP" as const, label: `Lengkap (${colorCompleteCount})` },
                      { key: "ALL" as const, label: `Semua (${colorGroups.length})` },
                    ]
                  ).map((opt) => (
                    <button
                      key={opt.key}
                      onClick={() => setColorStatusFilter(opt.key)}
                      className={
                        "rounded-md border px-2.5 py-[5px] font-sans text-[10.5px] font-semibold " +
                        (colorStatusFilter === opt.key ? "border-action-primary bg-action-primary text-white" : "border-[#CBD5DF] bg-white text-action-primary")
                      }
                    >
                      {opt.label}
                    </button>
                  ))}
                  </div>
                </div>
              )}
            </div>
            {/* Scan surat jalan per INVOICE (owner 2026-11-23): surat jalan cetak KNITTO satu lembar per invoice dan mencakup semua warna, jadi tombolnya di level invoice, bukan per warna. */}
            {selectedNoCode > 0 && !sysadminMode && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#F0DDB0] bg-[#FFF9EC] px-3 py-2 max-md:flex-col max-md:items-stretch">
                <span className="min-w-0 flex-1 font-sans text-[11.5px] text-warning-fg">
                  <b>Wajib isi code roll.</b> {selectedNoCode} roll di invoice {selectedInvoice.noInvoiceVendor || selectedInvoice.id} belum punya code roll. Isi di tiap roll (lihat label pada roll fisik) sebelum diterima.
                  {viaSj ? " Format: 1 huruf + 8-12 angka, mis. R2611101758." : ""}
                  {viaSj && SHOW_SURAT_JALAN_SCAN ? " Kalau punya surat jalan dari supplier, boleh difoto atau diunggah sekali untuk semua warna." : ""}
                </span>
                {viaSj && SHOW_SURAT_JALAN_SCAN && (
                  <Button onClick={() => setScanOpen(true)} variant="primary" size="sm" className="max-md:min-h-11 max-md:rounded-full max-md:text-[13px]">
                    Scan / unggah surat jalan
                  </Button>
                )}
              </div>
            )}
            {colorGroups.length === 0 ? null : (
              <div className="vp-tabel mt-3 overflow-hidden rounded-md border border-[#E4E8EE] max-md:rounded-xl max-md:bg-white">
              <div className="vp-gulir">
                <div className="vp-tr vp-judul m-hide grid grid-cols-5 gap-x-2 border-b border-[#E4E8EE] bg-[#F7F9FB] px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-text-muted">
                  <span>Warna</span>
                  <span className="text-right">Qty Pendek (pcs)</span>
                  <span className="text-right">Qty Panjang (pcs)</span>
                  <span className="text-right">Roll (diterima/total)</span>
                  {/* Item 7 (feedback batch 2026-09-10, owner: "Apa bisa ada nama header untuk
                     yang simbol centang itu? dan ada simbol yang menggambarkan kalau belum
                     diterima") -- dulu kolom ini tanpa label & KOSONG TOTAL sampai warna itu
                     lengkap diterima, jadi ✅-nya kesannya "muncul dari mana-mana". Sekarang ada
                     header "Status" + state awal eksplisit ("○ Belum") sebelum berubah jadi ✅. */}
                  <span className="text-right">Status</span>
                </div>
                {visibleColorGroups.map((g) => {
                  const active = selectedWarna === g.warna;
                  const disabled = g.totalRoll === 0 && g.itemTotal === 0;
                  return (
                    <button
                      key={g.warna}
                      type="button"
                      onClick={() => pickWarna(g.warna)}
                      disabled={disabled}
                      className={
                        "vp-tr vp-color-row m-stack m-grid2 grid w-full grid-cols-5 items-center gap-x-2 border-t border-[#F1F4F7] px-3 py-1.5 text-left font-sans text-[11.5px] text-[#31414F] disabled:cursor-not-allowed disabled:opacity-50 max-md:py-2.5 " +
                        (active ? "bg-info-bg" : "hover:bg-[#FAFBFC]")
                      }
                    >
                      <span className={"font-medium " + (active ? "text-info-fg" : "")}>{warnaLabel(g.warna)}</span>
                      <span data-label="Qty pendek (pcs)" className="text-right font-mono max-md:hidden">{g.qtyPendek > 0 ? formatPcs(g.qtyPendek) : "—"}</span>
                      <span data-label="Qty panjang (pcs)" className="text-right font-mono max-md:hidden">{g.qtyPanjang > 0 ? formatPcs(g.qtyPanjang) : "—"}</span>
                      <span data-label="Roll diterima" className={"text-right font-mono " + (g.complete ? "text-success-fg" : "")}>
                        {g.totalRoll > 0 ? `${g.arrivedRoll}/${g.totalRoll}` : "tanpa roll"}
                      </span>
                      <span className="flex items-center justify-end">
                        {g.complete ? (
                          <span title="Semua roll/item warna ini sudah diterima">✅</span>
                        ) : (
                          <span className="text-text-muted max-md:hidden" title="Belum semua roll/item warna ini diterima">
                            ○ Belum{g.itemTotal > 0 ? ` (${g.itemReceived}/${g.itemTotal} item)` : ""}
                          </span>
                        )}
                        {!disabled && (
                          <span className="ml-2 rounded border border-[#CBD5DF] bg-white px-2 py-0.5 text-[10.5px] font-semibold text-action-primary max-md:flex max-md:min-h-9 max-md:items-center max-md:rounded-full max-md:px-3.5 max-md:text-[12.5px]">{g.complete ? "Lihat" : "Terima"} ›</span>
                        )}
                      </span>
                    </button>
                  );
                })}
                <div className="vp-tr vp-total m-hide grid grid-cols-5 gap-x-2 font-sans text-[11.5px] font-semibold">
                  <span>Total</span>
                  <span className="font-mono">{totalPcs(visibleColorGroups.reduce((t, g) => t + g.qtyPendek, 0))}</span>
                  <span className="font-mono">{totalPcs(visibleColorGroups.reduce((t, g) => t + g.qtyPanjang, 0))}</span>
                  <span className="font-mono">
                    {visibleColorGroups.reduce((t, g) => t + g.arrivedRoll, 0)}/{visibleColorGroups.reduce((t, g) => t + g.totalRoll, 0)}
                  </span>
                  <span>
                    {visibleColorGroups.filter((g) => g.complete).length}/{visibleColorGroups.length} lengkap
                  </span>
                </div>
              </div>
              </div>
            )}
            {colorOptions.some((c) => c.rolls.length === 0) && (
              <div className="mt-2 font-sans text-[11px] text-text-muted">
                Warna dengan 0 roll belum ada data roll dari Procurement untuk invoice ini — tidak bisa ditandai diterima di sini.
              </div>
            )}
    </>
  ) : null;

  return (
    <AppShell
      role="vendorMaklon"
      vendorId={vendorId}
      activeHref="/vendor-maklon/receiving"
      breadcrumb={["Dashboard", "Good Receive"]}
      title="Good Receive — Terima Material"
      roleOverride={VENDOR_PRODUKSI[vendorId]?.name ?? vendorId}
      entityOverride="Vendor Produksi"
    >
      <div className="rounded-lg border border-border-subtle bg-surface-card px-4 py-3.5">
        <div className="font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">Pilih MRP</div>
        <select
          value={selectedMrpId}
          onChange={(e) => pickMrp(e.target.value)}
          className="mt-1 w-full max-w-[420px] rounded-md border border-[#DDE4EB] px-[11px] py-[9px] font-sans text-[12.5px] font-medium text-text-primary"
        >
          <option value="">— pilih MRP —</option>
          {mrpIds.map((id) => (
            <option key={id} value={id}>
              {id} ({eligible.filter((i) => i.mrpId === id).length} PO)
              {pendingMarker(countGoodReceiveEligibleForMrp(id, vendorId, invoices), "PO belum lengkap diterima")}
            </option>
          ))}
        </select>
        {mrpIds.length === 0 && <div className="mt-2 font-sans text-xs text-text-muted">Belum ada bahan berstatus DELIVERY menuju vendor Anda.</div>}
      </div>

      {selectedMrpId && (
        // Owner 2026-12-11: tabel PO material memakai DataTable yang sama dengan PO Material Saya -- filter Status (bukan tombol), menu Kolom
        // (No PO disembunyikan bawaan). Owner 2026-12-23: model tabel sama dengan PO Produksi Saya (`spreadAlign`, lencana selebar sama).
        // Rincian warna tetap terbuka TEPAT di bawah baris (satu baris sekaligus); ExpandSync menyamakan baris yang dibuka dengan selectedInvoiceId.
        <DataTable
          key={selectedMrpId}
          title={`PO material — ${selectedMrpId}`}
          mobileCards
          spreadAlign
          singleExpand
          collapseSignal={collapseSignal}
          columns={poColumns}
          rows={mrpInvoicesAll}
          keyOf={(i) => i.id}
          firstColumnLabel="No Faktur"
          firstColumnRender={(i) => (
            <span>
              {/* Revisi 2026-09-20 (owner): nomor invoice supplier dari Paying Voucher. Huruf sama dengan nama supplier (owner 2026-12-11). */}
              {i.noInvoiceVendor || "—"}
              {uncodedRollCount(i) > 0 && <span className="block font-sans text-[10px] font-semibold text-warning-fg">Wajib isi code roll ({uncodedRollCount(i)} roll)</span>}
            </span>
          )}
          filterDefs={[
            {
              label: "Status",
              options: Array.from(new Set(mrpInvoicesAll.map((i) => invoiceStatusPill(i).label))),
              test: (i, v) => invoiceStatusPill(i).label === v,
            },
          ]}
          emptyText="Tidak ada PO dengan status ini."
          renderExpanded={(i) => (
            <ExpandSync id={i.id} onOpen={openInvoice} onClose={closeInvoice}>
              {selectedInvoiceId === i.id && colorDetailInner && (
                <>
                  <div className="max-md:hidden">{colorDetailInner}</div>
                  {/* HP (owner 2026-11-03): daftar warna sebagai popup; "Lihat" di salah satu warna membuka popup Terima Material di atasnya
                      (z-50 > z-[45]), ditutup -> kembali ke daftar warna. */}
                  <div className="fixed inset-0 z-[45] flex items-center justify-center bg-[#0B131B]/45 p-4 md:hidden" onClick={() => setCollapseSignal((n) => n + 1)}>
                    <div className="flex max-h-[85vh] w-full max-w-[480px] flex-col rounded-2xl bg-white shadow-[0_8px_24px_rgba(11,19,27,.2)]" onClick={(e) => e.stopPropagation()}>
                      <div className="flex items-center justify-between gap-3 border-b border-border-subtle px-4 py-3">
                        <span className="min-w-0">
                          <span className="block font-sans text-[11px] text-text-muted">Detail PO material</span>
                          <span className="block truncate font-mono text-[14px] font-semibold text-text-primary">{i.noInvoiceVendor || "—"}</span>
                        </span>
                        <button
                          onClick={() => setCollapseSignal((n) => n + 1)}
                          className="min-h-9 flex-none rounded-full border border-[#D9E0E8] bg-white px-4 font-sans text-[12.5px] font-semibold text-action-primary"
                        >
                          Tutup
                        </button>
                      </div>
                      <div className="overflow-y-auto px-4 py-3">{colorDetailInner}</div>
                    </div>
                  </div>
                </>
              )}
            </ExpandSync>
          )}
        />
      )}

      {selectedInvoice && (
        <>
          {(combinedRolls.length > 0 || selectedWarnaItems.length > 0) && (
            // Revisi 2026-09-20 (owner: "berantakan, susunan button tidak presisi, buat lebih simpel"):
            // kartu "Terima Material" disusun ulang jadi 2 bagian (Roll, Item Tambahan) yang berbagi
            // SATU grid kolom (RECEIVE_GRID) -- kolom Aksi lebar tetap & rata kanan, semua tombol
            // per baris seragam (lebar/tinggi sama), tombol "Terima semua" ada di bar judul tiap
            // bagian dengan ukuran yang sama.
            //
            // Revisi 2026-09-23 (owner: "tidak usah dibagi jadi sub tab tipe lengan ... karena ini
            // masih penerimaan bahan ... buat halaman-halaman tabel"): tab Pendek/Panjang DIHAPUS --
            // roll kedua lengan digabung jadi 1 list, dipaginasi ROLL_PAGE_SIZE baris/halaman.
            // Revisi 2026-09-29 (owner: "hapus saja yang kolom lengan di menu good receive"): kolom
            // "Lengan" dihapus dari tabel roll (lengan tetap dipakai internal untuk key/aksi per roll).
            // Revisi 2026-10-18 (owner): kartu ini sekarang POPUP yang terbuka saat baris warna di tabel atas diklik (tombol
            // "Terima"/"Lihat" di baris itu) -- roll yang harus diterima dan yang sudah diterima ada di satu tempat. Ditutup
            // lewat tombol Tutup atau klik di luar popup.
            // HP: layar penuh dengan judul menempel di atas saat digulir.
            <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-[#0B131B]/45 p-4 sm:p-8 max-md:p-0" onClick={closeTerimaMaterial}>
            <div className="w-full max-w-[1000px] overflow-hidden rounded-lg border border-border-subtle bg-surface-card shadow-[0_8px_24px_rgba(11,19,27,.2)] max-md:my-0 max-md:min-h-full max-md:overflow-visible max-md:rounded-none max-md:border-0" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between gap-3 border-b border-border-subtle px-4 py-3 font-sans text-[13px] font-semibold text-text-primary max-md:sticky max-md:top-0 max-md:z-10 max-md:bg-white max-md:py-3.5 max-md:text-[15px]">
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span>Terima Material{selectedWarna ? ` — ${warnaLabel(selectedWarna)}` : ""}</span>
                  {selectedInvoice && (
                    <span className="rounded bg-[#EEF3F8] px-2 py-0.5 font-mono text-[11px] font-semibold text-info-fg">No Faktur: {selectedInvoice.noInvoiceVendor || "—"}</span>
                  )}
                </span>
                <button type="button" onClick={closeTerimaMaterial} className="rounded-md border border-[#CBD5DF] bg-white px-2.5 py-1 font-sans text-[11px] font-semibold text-action-primary max-md:min-h-10 max-md:flex-none max-md:rounded-full max-md:px-4 max-md:text-[13px]">
                  Tutup
                </button>
                {/* Revisi 2026-09-23 (owner: "untuk close dan open itu berdasarkan click list tabelnya
                    ... jika diklik lagi maka akan close tabelnya"): kartu ini ditutup dengan klik ULANG
                    baris warna yang sama di tabel "Pilih warna" (pickWarna toggle) -- tidak perlu
                    tombol tutup terpisah lagi. */}
              </div>
              <div className="overflow-x-auto">
                <div className="m-fluid min-w-[820px]">
                  {combinedRolls.length > 0 && (() => {
                    const q = rollQuery.trim().toLowerCase();
                    // Cocok dengan code yang sudah diterima, code bawaan supplier, atau yang sedang diketik.
                    const matchedRolls = q
                      ? combinedRolls.filter((r) => [arrivalFor(r.lengan, r.idx)?.codeRoll, r.presetCode, draftCode[rollKey(r.lengan, r.idx)]?.codeRoll].some((c) => c?.toLowerCase().includes(q)))
                      : combinedRolls;
                    const pageCount = Math.max(1, Math.ceil(matchedRolls.length / ROLL_PAGE_SIZE));
                    const page = Math.min(rollPage, pageCount - 1);
                    const pageRolls = matchedRolls.slice(page * ROLL_PAGE_SIZE, page * ROLL_PAGE_SIZE + ROLL_PAGE_SIZE);
                    // Bagian code yang cocok diberi sorotan.
                    const tandai = (text: string) => {
                      const i = q ? text.toLowerCase().indexOf(q) : -1;
                      if (i < 0) return text;
                      return (
                        <>
                          {text.slice(0, i)}
                          <mark className="rounded-sm bg-[#FFE58A]">{text.slice(i, i + q.length)}</mark>
                          {text.slice(i + q.length)}
                        </>
                      );
                    };
                    return (
                    <>
                      <div className="flex items-center justify-between gap-3 border-b border-[#E4E8EE] bg-[#F7F9FB] px-4 py-2 max-md:flex-wrap">
                        <span className="font-sans text-[12px] font-semibold text-text-primary">
                          Roll <span className="font-mono text-[11px] font-normal text-text-muted">({combinedRolls.length - pendingRolls.length}/{combinedRolls.length} diterima)</span>
                        </span>
                        <input
                          type="search"
                          value={rollQuery}
                          onChange={(e) => {
                            setRollQuery(e.target.value);
                            setRollPage(0);
                          }}
                          placeholder="Cari code roll…"
                          aria-label="Cari code roll"
                          className="input ml-auto h-[30px] w-[220px] !py-1 font-mono text-[11px] max-md:ml-0 max-md:h-11 max-md:w-full max-md:text-[14px]"
                        />
                        {pendingRolls.length > 0 && (
                          <span className="flex items-center gap-3 max-md:w-full max-md:flex-wrap">
                            {rollsMissingCode.length > 0 && <span className="font-sans text-[11px] text-warning-fg">{rollsMissingCode.length} roll belum diisi code roll{viaSj && SHOW_SURAT_JALAN_SCAN ? " (scan/unggah surat jalan, atau isi manual)" : ""}</span>}
                            {SHOW_SURAT_JALAN_SCAN && viaSj && rollsMissingCode.length > 0 && !sysadminMode && (
                              <Button onClick={() => setScanOpen(true)} variant="ghost" size="sm" className="max-md:min-h-11 max-md:flex-1 max-md:rounded-full max-md:text-[13px]">
                                Scan / unggah surat jalan
                              </Button>
                            )}
                            {rollsWithCodeConflict.length > 0 && <span className="font-sans text-[11px] text-danger-fg">{rollsWithCodeConflict.length} roll code roll-nya sudah terdaftar</span>}
                            <Button onClick={receiveAllRolls} disabled={rollsMissingCode.length > 0 || rollsWithCodeConflict.length > 0} variant="primary" size="sm" className="min-w-[170px] max-md:min-h-11 max-md:w-full max-md:rounded-full max-md:text-[13px]">
                              Terima semua roll ({pendingRolls.length})
                            </Button>
                          </span>
                        )}
                      </div>
                      {/* Daftar roll bergulir dengan judul menempel (owner 2026-12-23). HP: ikut digulir bersama popup. */}
                      <div className="md:max-h-[min(460px,55vh)] md:overflow-y-auto">
                      <div
                        className="m-hide sticky top-0 z-10 grid items-center gap-x-4 border-b-2 border-accent-blue bg-info-bg px-4 py-[8px] font-sans text-[10.5px] font-medium uppercase tracking-wider text-info-fg"
                        style={{ gridTemplateColumns: RECEIVE_GRID_ROLL + (sysadminMode ? " 150px" : "") }}
                      >
                        <span>Roll</span>
                        <span className="text-center">Code roll</span>
                        <span className="text-center">Berat kotor (kg)</span>
                        <span className="text-center">PIC</span>
                        <span className="text-right">Status</span>
                        {sysadminMode && <span className="-my-[8px] flex items-center border-l-2 border-accent-purple bg-accent-purple-bg px-2 text-accent-purple">Aksi Sysadmin</span>}
                      </div>
                      {pendingRolls.length === 0 && !q && (
                        <div className="px-4 py-6 text-center font-sans text-[13px] text-text-muted md:hidden">Semua roll warna ini sudah diterima.</div>
                      )}
                      {matchedRolls.length === 0 && <div className="px-4 py-6 text-center font-sans text-[12px] text-text-muted">Tidak ada code roll yang cocok pada warna ini.</div>}
                      {/* Tablet/desktop: tetap per halaman (baris di luar halaman disembunyikan dengan md:hidden).
                          HP: tanpa halaman, hanya roll yang BELUM diterima yang tampil. */}
                      {combinedRolls.map((r) => {
                        const key = rollKey(r.lengan, r.idx);
                        const arrival = arrivalFor(r.lengan, r.idx);
                        const code = draftCode[key] ?? { codeRoll: arrival?.codeRoll ?? r.presetCode };
                        const conflictMsg = !arrival ? codeConflictFor(r.lengan, r.idx, code.codeRoll) : null;
                        return (
                          <div
                            key={key}
                            className={
                              "vp-roll m-stack m-grid2 grid items-center gap-x-4 border-b border-[#F1F4F7] px-4 py-2 font-sans text-xs text-[#31414F] max-md:py-4" +
                              (!matchedRolls.includes(r) ? " !hidden" : pageRolls.includes(r) ? "" : " md:hidden") +
                              (arrival && !q ? " vp-roll-done" : "")
                            }
                            style={{ gridTemplateColumns: RECEIVE_GRID_ROLL + (sysadminMode ? " 150px" : "") }}
                          >
                            <span className="font-mono font-medium max-md:text-[13px]">Roll {combinedRolls.indexOf(r) + 1}</span>
                            {arrival ? (
                              <span data-label="Code roll" className="text-center font-mono text-[11px] max-md:col-span-full">{arrival.codeRoll ? tandai(arrival.codeRoll) : "—"}</span>
                            ) : !sjFlow ? (
                              // Alur lama (MRP W44 ke bawah): vendor mengisi code roll; yang bawaan invoice supplier boleh diubah.
                              <span data-label="Code roll" className="flex items-center justify-center max-md:col-span-full">
                                <input
                                  value={code.codeRoll}
                                  onChange={(e) => setDraftCode((prev) => ({ ...prev, [key]: { ...code, codeRoll: e.target.value } }))}
                                  className="input w-full max-w-[240px] !py-1.5 font-mono text-[11px]"
                                  placeholder="Code roll"
                                />
                                {r.presetCode && (
                                  <span className={"ml-1.5 whitespace-nowrap text-[10px] font-semibold " + (code.codeRoll.trim() === r.presetCode ? "text-success-fg" : "text-warning-fg")}>
                                    {code.codeRoll.trim() === r.presetCode ? "dari invoice" : "diubah"}
                                  </span>
                                )}
                              </span>
                            ) : r.presetCode ? (
                              // Code roll dari invoice supplier / surat jalan: tampil saja, vendor tidak bisa mengubahnya.
                              <span data-label="Code roll" className="flex items-center justify-center gap-1.5 max-md:col-span-full">
                                <span className="font-mono text-[11px]">{tandai(r.presetCode)}</span>
                                <span className="whitespace-nowrap text-[10px] font-semibold text-success-fg">{viaSj ? "dari surat jalan" : "dari invoice"}</span>
                              </span>
                            ) : (
                              // Tanpa code dari invoice/surat jalan: vendor mengisi manual. Untuk KNITTO ini JALUR CADANGAN (owner 2026-11-23: Good Receive tetap jalan kalau surat jalan
                              // belum ada / foto tidak terbaca); jalur utama = scan atau unggah surat jalan per invoice.
                              <span data-label="Code roll" className="flex items-center justify-center max-md:col-span-full">
                                <input
                                  value={code.codeRoll}
                                  onChange={(e) => setDraftCode((prev) => ({ ...prev, [key]: { ...code, codeRoll: e.target.value } }))}
                                  className="input w-full max-w-[240px] !py-1.5 font-mono text-[11px]"
                                  placeholder={viaSj ? "Code roll (manual)" : "Code roll"}
                                />
                              </span>
                            )}
                            <span data-label="Berat kotor (kg)" className="text-center font-mono">{formatDecimal(r.grossKg)}</span>
                            <PicText label={arrival?.receivedBy} className="text-center" />
                            <span className="flex flex-col items-end gap-1 max-md:items-stretch">
                              <span className="flex items-center justify-end gap-2 max-md:justify-start">
                                {arrival ? (
                                  <>
                                    <span className="font-mono text-[11px] text-text-muted">{formatDate(arrival.arrivedAt)}</span>
                                    <StatusPill tone="success">Diterima</StatusPill>
                                  </>
                                ) : (
                                  <Button onClick={() => markArrived(r.lengan, r.idx)} disabled={!code.codeRoll.trim() || !!conflictMsg} variant="accent" size="sm" className="w-[96px] max-md:min-h-11 max-md:w-full max-md:rounded-full max-md:text-[13px]">
                                    Terima
                                  </Button>
                                )}
                              </span>
                            </span>
                            {sysadminMode && (
                              <span className="-my-2 flex items-center border-l-2 border-accent-purple/40 bg-accent-purple-bg px-2 py-2">
                                {arrival && selectedInvoice && (
                                  <SysadminActionsBar
                                    compact
                                    actions={rollArrivalCorrections({ invoice: selectedInvoice, warna: selectedWarna, lengan: r.lengan, rollIndex: r.idx, vendorId, maklonPOs })}
                                  />
                                )}
                              </span>
                            )}
                            {conflictMsg && (
                              <div style={{ gridColumn: "1 / -1" }} className="rounded-md border border-[#F0C9C9] bg-danger-bg px-3 py-1.5 font-sans text-[11px] leading-[1.5] text-danger-fg">
                                {conflictMsg}
                              </div>
                            )}
                          </div>
                        );
                      })}
                      </div>
                      {pageCount > 1 && (
                        <div className="flex items-center justify-between gap-2 border-t border-[#F1F4F7] bg-[#FAFBFC] px-4 py-2 font-sans text-[11px] text-text-muted max-md:hidden">
                          <span>
                            Halaman {page + 1} dari {pageCount} — {matchedRolls.length} {q ? "roll cocok" : "roll total"}
                          </span>
                          <span className="flex flex-wrap items-center gap-1">
                            <button
                              onClick={() => setRollPage(Math.max(0, page - 1))}
                              disabled={page === 0}
                              className="rounded-md border border-[#CBD5DF] px-2.5 py-1 font-semibold text-action-primary disabled:cursor-not-allowed disabled:opacity-40"
                            >
                              ← Sebelumnya
                            </button>
                            {Array.from({ length: pageCount }, (_, i) => i).map((i) => (
                              <button
                                key={i}
                                onClick={() => setRollPage(i)}
                                className={
                                  "rounded-md border px-2.5 py-1 font-semibold " +
                                  (i === page ? "border-action-primary bg-action-primary text-white" : "border-[#CBD5DF] text-action-primary")
                                }
                              >
                                {i + 1}
                              </button>
                            ))}
                            <button
                              onClick={() => setRollPage(Math.min(pageCount - 1, page + 1))}
                              disabled={page >= pageCount - 1}
                              className="rounded-md border border-[#CBD5DF] px-2.5 py-1 font-semibold text-action-primary disabled:cursor-not-allowed disabled:opacity-40"
                            >
                              Berikutnya →
                            </button>
                          </span>
                        </div>
                      )}
                    </>
                    );
                  })()}

                  {selectedWarnaItems.length > 0 && (
                    <>
                      <div className={"flex items-center justify-between gap-3 border-b border-[#E4E8EE] bg-[#F7F9FB] px-4 py-2 max-md:flex-wrap " + (combinedRolls.length > 0 ? "border-t border-t-[#E4E8EE]" : "")}>
                        <span className="font-sans text-[12px] font-semibold text-text-primary">
                          Item Tambahan <span className="text-[11px] font-normal text-text-muted">(Rib, Kerah, Manset)</span>
                        </span>
                        {pendingAddBuyIds.length > 0 && (
                          <Button onClick={receiveAllAddBuys} variant="primary" size="sm" className="min-w-[170px] max-md:min-h-11 max-md:w-full max-md:rounded-full max-md:text-[13px]">
                            Terima semua item ({pendingAddBuyIds.length})
                          </Button>
                        )}
                      </div>
                      <div
                        className="m-hide grid items-center gap-x-4 border-b-2 border-accent-blue bg-info-bg px-4 py-[8px] font-sans text-[10.5px] font-medium uppercase tracking-wider text-info-fg"
                        style={{ gridTemplateColumns: RECEIVE_GRID_ROLL }}
                      >
                        <span>Item</span>
                        <span className="text-center">Warna</span>
                        <span className="text-center">Berat (kg)</span>
                        <span />
                        <span className="text-right">Status</span>
                      </div>
                      {selectedWarnaItems.map((b) => {
                        const receipt = selectedInvoice.addBuyReceipts[b.id];
                        return (
                          <div
                            key={b.id}
                            className="m-stack m-grid2 grid items-center gap-x-4 border-b border-[#F1F4F7] px-4 py-2 font-sans text-xs text-[#31414F] last:border-b-0 max-md:py-3"
                            style={{ gridTemplateColumns: RECEIVE_GRID_ROLL }}
                          >
                            <span className="font-medium">{b.item}</span>
                            <span data-label="Warna" className="text-center text-[11.5px] text-text-muted">{b.warna || "—"}</span>
                            <span data-label="Berat (kg)" className="text-center font-mono">{formatDecimal(b.beratKg)}</span>
                            <span className="max-md:hidden" />
                            <span className="flex items-center justify-end gap-2 max-md:justify-start">
                              {receipt ? (
                                <>
                                  <span className="font-mono text-[11px] text-text-muted">{formatDate(receipt.receivedAt)}</span>
                                  <StatusPill tone="success">Diterima</StatusPill>
                                </>
                              ) : (
                                <Button onClick={() => receiveRawMaterialAddBuy(selectedInvoice.id, b.id)} variant="accent" size="sm" className="w-[96px] max-md:min-h-11 max-md:w-full max-md:rounded-full max-md:text-[13px]">
                                  Terima
                                </Button>
                              )}
                            </span>
                          </div>
                        );
                      })}
                    </>
                  )}
                </div>
              </div>
              {selectedInvoice && (
                <div className="px-4 pb-3">
                  <RollCodeEditor invoice={selectedInvoice} />
                </div>
              )}
            </div>
            </div>
          )}
        </>
      )}

      {/* Item 8/9 (feedback batch 2026-09-10, owner: "container notif untuk mulai produksi
         mungkin ditempatkan dibagian paling bawah halaman") -- dipindah ke bawah (dulu di antara
         daftar PO material & detail invoice terpilih). Kondisi render TIDAK berubah -- begitu
         "Mulai Produksi" diklik, PO itu pindah status & otomatis hilang dari readyMaklonPOs. */}
      {readyMaklonPOs.length > 0 && (
        <div className="vp-rs-box rounded-lg border border-[#B7DFC5] bg-success-bg px-5 py-4">
          <div className="font-sans text-[12.5px] font-semibold text-success-fg">Bahan sudah diterima — siap mulai produksi</div>
          {/* Revisi 2026-09-19 (owner, Gambar 2): yang dimulai produksi = bahan yang SUDAH DITERIMA
              saat ini (bukan seluruh PO) -- daftar item + estimasi pcs di bawah dihitung langsung dari
              roll yang sudah ditandai diterima (bertambah otomatis begitu material baru masuk). */}
          <div className="vp-rs-list mt-2.5 flex flex-col gap-2">
            {readyMaklonPOs.map((p) => {
              const items = receivedItemsFor(p.mrpId, p);
              const estTotal = items.reduce((s, it) => s + it.estPcs, 0);
              const ownKeys = new Set(items.map((it) => it.warna + "|" + it.lengan));
              const noCode = rollsWithoutCode(p.mrpId).filter((r) => ownKeys.has(r.warna + "|" + r.lengan));
              const perWarnaMode = p.status === "PRODUCTION" && (p.startedColors?.length ?? 0) > 0;
              const colorStarted = (it: { warna: string; lengan: string }) => perWarnaMode && (p.startedColors ?? []).includes(it.warna + "|" + it.lengan);
              return (
                <div key={p.id} className="overflow-hidden rounded-md border border-border-subtle bg-white">
                  <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 max-md:flex-col max-md:items-stretch">
                    <span className="font-sans text-xs text-[#31414F]">
                      <span className="font-mono font-medium">{p.id}</span> — estimasi{" "}
                      <span className="font-semibold">{formatPcs(estTotal)} pcs</span> dari bahan diterima{" "}
                      <span className="text-text-muted">(total PO {formatPcs(p.qty)} pcs)</span>
                    </span>
                    <Button onClick={() => startProduction(p.id)} disabled={noCode.length > 0} variant="primary" size="xs">
                      {perWarnaMode ? "Mulai semua sisa →" : "Mulai Produksi (semua) →"}
                    </Button>
                  </div>
                  {noCode.length > 0 && (
                    <div className="border-t border-[#F0DFC2] bg-warning-bg px-3.5 py-2 font-sans text-[11px] text-warning-fg">
                      <div className="font-semibold">Belum bisa mulai produksi — {noCode.length} roll yang sudah diterima belum punya code roll. Isi dulu:</div>
                      <div className="mt-1.5 flex flex-col gap-1.5">
                        {noCode.map((r) => {
                          const k = r.invoiceId + "|" + r.warna + "|" + r.lengan + "|" + r.idx;
                          return (
                            <div key={k} className="flex flex-wrap items-center gap-2">
                              <span className="min-w-[260px] max-md:min-w-0 max-md:basis-full">
                                {r.warna} · {r.lengan} — Roll {r.idx + 1} <span className="font-mono text-[10px] text-text-muted">({r.poId})</span>
                              </span>
                              <input
                                value={legacyCodeDraft[k] ?? ""}
                                onChange={(e) => setLegacyCodeDraft((prev) => ({ ...prev, [k]: e.target.value }))}
                                className="input w-[180px] text-[11px] max-md:min-w-0 max-md:flex-1"
                                placeholder="Code roll"
                              />
                              <Button
                                onClick={() => {
                                  const legacyFound = findRollCodeConflict(legacyCodeDraft[k] ?? "", invoices, { invoiceId: r.invoiceId, warna: r.warna, lengan: r.lengan, rollIndex: r.idx });
                                  if (legacyFound) {
                                    void alertDialog({ title: "Code roll sudah dipakai", message: describeRollCodeConflict(legacyFound), tone: "danger" });
                                    return;
                                  }
                                  markRollArrived(r.invoiceId, r.warna, r.lengan, r.idx, legacyCodeDraft[k]?.trim());
                                }}
                                disabled={!legacyCodeDraft[k]?.trim()}
                                variant="primary"
                                size="xs"
                              >
                                Simpan code
                              </Button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  {items.length > 0 && (
                    <table className="vp-rs-table w-full table-fixed border-collapse border-t border-[#CFE0EF]">
                      <thead>
                        <tr className="border-b-2 border-accent-blue bg-info-bg font-sans text-[10px] font-medium uppercase tracking-wider text-info-fg">
                          <th className="px-3.5 py-1.5 text-left">Item diterima (warna · lengan)</th>
                          <th className="w-[22%] px-3 py-1.5 text-center">Roll diterima / rencana</th>
                          <th className="w-[22%] px-3 py-1.5 text-center">Estimasi (pcs)</th>
                          <th className="w-[18%] px-3 py-1.5 text-center">Mulai per warna</th>
                        </tr>
                      </thead>
                      <tbody>
                        {items.map((it) => (
                          <tr key={it.warna + "|" + it.lengan} className="border-b border-[#F1F4F7] font-sans text-[11.5px] text-[#31414F] last:border-b-0">
                            <td className="px-3.5 py-1.5 font-medium">
                              {it.warna} <span className="text-text-muted">· {it.lengan}</span>
                            </td>
                            <td data-label="Roll diterima" className="px-3 py-1.5 text-center font-mono">
                              {it.arrived}/{it.plannedRoll}
                            </td>
                            <td data-label="Estimasi" className="px-3 py-1.5 text-center font-mono">{formatPcs(it.estPcs)}</td>
                            <td className="px-3 py-1.5 text-center">
                              {colorStarted(it) ? (
                                <span className="font-sans text-[11px] font-semibold text-success-fg">✓ Sudah dimulai</span>
                              ) : (
                                <Button
                                  onClick={() => void startProductionColors(p.id, [{ warna: it.warna, lengan: it.lengan as Lengan }]).catch(() => {})}
                                  disabled={noCode.some((r) => r.warna === it.warna && r.lengan === it.lengan)}
                                  variant="accent"
                                  size="xs"
                                >
                                  Mulai →
                                </Button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
      {/* Scan surat jalan dengan kamera (owner 2026-11-23): dirender di luar overlay "Terima Material" supaya klik di dalamnya tidak ikut menutup panel itu. */}
      {scanOpen && selectedInvoice && <SuratJalanScanModal invoice={selectedInvoice} onClose={() => setScanOpen(false)} />}
    </AppShell>
  );
}

export default function VendorReceivingPage() {
  return <VendorAuthGuard>{(vendorId) => <ReceivingContent vendorId={vendorId} />}</VendorAuthGuard>;
}
