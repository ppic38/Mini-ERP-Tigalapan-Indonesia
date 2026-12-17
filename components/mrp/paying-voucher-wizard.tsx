"use client";

import { useState } from "react";
import { InvoiceUploadPanel, type UploadApplyPayload } from "@/components/mrp/invoice-upload-pv";
import { NumberInput } from "@/components/mrp/number-input";
import { Button } from "@/components/ui/button";
import { adapterForSupplier } from "@/lib/invoice-import/adapters";
import { compareApplied } from "@/lib/invoice-import/mapping";
import type { AppliedImport } from "@/lib/invoice-import/types";
import { saveSupplierColorAliasesAction } from "@/lib/mrp/supplierColorAliasActions";
import {
  aduanMaterialAllocationPreview,
  formatDecimal,
  formatRupiah,
  hargaKainRateInfo,
  inferMaterialKategori,
  MATERIAL_KATEGORI_URUTAN,
  type AduanMaterialKind,
} from "@/lib/mrp/derive";
import { ROLL_KG_ESTIMATE } from "@/lib/mrp/seed";
import { rollCap, splitWholeRolls } from "@/lib/mrp/rollJatah";
import { useMrpStore, type MrpDetail } from "@/lib/mrp/store";
import type { AddBuyItem, ColorEntry, Lengan, MaterialPO } from "@/lib/mrp/types";

const ADD_BUY_ITEMS = ["Rib", "Kerah", "Manset", "Bur"];
const AUTO_RIB_REMARK = "Otomatis dari Aduan Pola";

function remainingByColor(po: MaterialPO, entries: ColorEntry[]) {
  return po.colorBreakdown.map((c) => {
    const key = c.warna + "|" + c.lengan;
    const alreadyInvoiced = po.invoicedByColor[key] ?? 0;
    const inThisVoucher = entries.filter((e) => e.warna === c.warna && e.lengan === c.lengan).reduce((a, e) => a + e.rolls.length, 0);
    return { ...c, remaining: c.rollCount - alreadyInvoiced - inThisVoucher };
  });
}

type WarnaGroup = { warna: string; totalRemaining: number; lenganBreakdown: { lengan: Lengan; remaining: number }[] };

function remainingByWarna(po: MaterialPO, entries: ColorEntry[]): WarnaGroup[] {
  const perColor = remainingByColor(po, entries);
  const map = new Map<string, WarnaGroup>();
  for (const c of perColor) {
    const g = map.get(c.warna) ?? { warna: c.warna, totalRemaining: 0, lenganBreakdown: [] };
    // Sisa jatah dinetto per WARNA (owner 2026-12-01): kelebihan di satu lengan (roll utuh dari jatah 0,5 + 0,5) mengurangi sisa lengan lain,
    // bukan hilang karena dipotong 0 per lengan (dulu sisa 0,5 Pendek tertinggal selamanya). Per lengan tetap boleh negatif/pecahan untuk pembagian roll.
    g.totalRemaining = Math.round((g.totalRemaining + c.remaining) * 1000) / 1000;
    g.lenganBreakdown.push({ lengan: c.lengan, remaining: c.remaining });
    map.set(c.warna, g);
  }
  return Array.from(map.values()).map((g) => ({ ...g, totalRemaining: Math.max(0, g.totalRemaining) }));
}

/** Selisih harga input invoice vs harga Master Data (per kg). Master `null` = tidak ada harga
 *  tercatat di Master Data untuk supplier+warna ini (source "Estimasi" bukan harga master). */
function MasterDiff({ input, master }: { input: number; master: number | null }) {
  if (master == null) return <span className="text-text-muted">—</span>;
  if (!(input > 0)) return <span className="text-text-muted">belum diisi</span>;
  const diff = input - master;
  if (Math.abs(diff) < 0.5) return <span className="font-semibold text-success-fg">✓ Sama</span>;
  const pct = (diff / master) * 100;
  const label = (diff > 0 ? "▲ +" : "▼ −") + formatRupiah(Math.abs(diff)) + " (" + (diff > 0 ? "+" : "−") + Math.abs(pct).toLocaleString("id-ID", { maximumFractionDigits: 1 }) + "%)";
  return <span className={"font-semibold " + (diff > 0 ? "text-danger-fg" : "text-warning-fg")}>{label}</span>;
}

function splitRollsAcrossLengan(rolls: number[], lots: string[] | null, breakdown: { lengan: Lengan; remaining: number }[]) {
  // Aturan pembagian (termasuk jatah pecahan 0,5 + 0,5 -> 1 roll utuh di satu lengan) ada di lib/mrp/rollJatah.ts, dipakai bersama upload invoice dan server.
  return splitWholeRolls(rolls, breakdown).parts.map((p) => ({ lengan: p.lengan, rolls: p.rolls, lots: (lots ?? []).slice(p.start, p.start + p.rolls.length) }));
}

export function PayingVoucherWizard({
  po,
  mrpDetails,
  onSubmit,
  onCancel,
  autoFile,
  onQueue,
  queueInfo,
  onSkipQueued,
  onCancelQueue,
  onBookDirect,
  onBatchDone,
  requireDownpayment,
}: {
  po: MaterialPO;
  mrpDetails: MrpDetail[];
  /** Upload banyak invoice: file yang langsung dibaca (lanjutan antrean), penyimpan antrean, dan info posisi antrean. */
  autoFile?: File | null;
  onQueue?: (rest: File[]) => void;
  queueInfo?: { position: number; total: number; remaining: number } | null;
  onSkipQueued?: () => void;
  onCancelQueue?: () => void;
  /** Upload banyak invoice (ringkasan): simpan satu PV langsung, dan dipanggil saat ringkasan selesai (sisa file = antrean satu per satu). */
  onBookDirect?: (input: import("@/components/mrp/invoice-batch-review").PvBookInput) => Promise<void>;
  onBatchDone?: (leftover: File[]) => void;
  onSubmit: (input: {
    colorEntries: ColorEntry[];
    addBuys: AddBuyItem[];
    diskon: number;
    kodeTransaksi: string;
    noInvoiceVendor: string;
    /** Uang muka (DP) yang sudah dibayar lebih dulu; dicatat sebagai kredit deposit yang langsung diterapkan ke PV ini (Finance hanya membayar sisanya). */
    downpayment?: number;
    buktiPvDataUrl?: string;
    buktiPvFileName?: string;
  }) => Promise<void>;
  onCancel: () => void;
  /** Tambahan sudah dibayar, pilihan "Baru DP": kolom Downpayment selalu tampil dan wajib diisi (bukti yang diunggah = bukti DP, Finance melunasi sisanya). */
  requireDownpayment?: boolean;
}) {
  // CATATAN: dulu tombol ini memanggil onSubmit tanpa menunggu hasilnya (fire-and-forget) --
  // kalau bookInvoice gagal (mis. sesi login sempat tidak valid), wizard tetap optimis
  // menganggap sukses (langsung tertutup, memicu banner "sisa roll") padahal TIDAK ADA yang
  // benar-benar tersimpan -- retry berikutnya kelihatan seperti "loop dari awal terus" karena
  // roll count memang tidak pernah berkurang. Sekarang di-`await` + tampilkan error kalau gagal,
  // wizard TIDAK tertutup sampai submit benar-benar sukses.
  // Harga Master Data (Harga Kain Standar/PKS) -- pembanding untuk harga/kg yang diinput dari invoice.
  const hargaKain = useMrpStore((s) => s.hargaKain);
  const hargaKainPks = useMrpStore((s) => s.hargaKainPks);
  // Filter picker warna: kategori bahan (Combed 24S, 30S, dst) + pencarian nama warna.
  const [kategoriFilter, setKategoriFilter] = useState<string>("");
  const [warnaSearch, setWarnaSearch] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [entries, setEntries] = useState<ColorEntry[]>([]);
  // Item revisi 2026-09-06: DULU auto-pilih warna pertama yang masih ada sisa roll (dan
  // auto-lanjut ke "warna berikutnya" begitu 1 warna selesai disimpan, lihat saveColorEntry) --
  // niatnya supaya user tidak perlu klik "pilih warna" dulu, tapi efek sampingnya PO dengan
  // beberapa warna (mis. ABU MUDA + BEIGE) jadi TERASA WAJIB berurutan (isi ABU MUDA dulu baru
  // BEIGE bisa diisi) -- padahal urutannya seharusnya bebas terserah Procurement. Sekarang
  // `activeKey` SELALU mulai kosong (layar "Pilih warna" selalu muncul dulu) supaya user benar2
  // bebas klik warna mana saja duluan, kapan saja.
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [hargaPerRoll, setHargaPerRoll] = useState(0);
  const [qtyRoll, setQtyRoll] = useState(1);
  const [draftRolls, setDraftRolls] = useState<number[] | null>(null);
  // Item revisi 2026-09-08 (owner: "Belum ada input kode lot per rollnya") — kode lot per roll
  // sekarang diinput Procurement di sini (paralel ke draftRolls), bukan lagi di-generate random
  // vendor di Good Receive. Boleh kosong per roll (opsional, sama seperti code roll di sana).
  const [draftLots, setDraftLots] = useState<string[] | null>(null);
  const [addBuys, setAddBuys] = useState<AddBuyItem[]>([]);
  const [diskon, setDiskon] = useState(0);
  // Downpayment (uang muka) dari invoice supplier template baru (FABRIKU): TOTAL tetap nilai PV (dasar HPP per roll), Finance hanya membayar sisanya.
  const [downpayment, setDownpayment] = useState(0);
  // Dulu auto-generate "TRX-xxxx" acak dan langsung dipakai sebagai isi field -- sekarang kosong,
  // cuma format 4-digit-nya yang ditampilkan sebagai placeholder (lihat <input> di bawah), user
  // wajib isi sendiri.
  const [kodeTransaksi, setKodeTransaksi] = useState("");
  const [noInvoiceVendor, setNoInvoiceVendor] = useState("");
  const [buktiPvDataUrl, setBuktiPvDataUrl] = useState<string | undefined>(undefined);
  const [buktiPvFileName, setBuktiPvFileName] = useState<string | undefined>(undefined);
  const [buktiPvError, setBuktiPvError] = useState("");
  // Upload invoice supplier (opsi 2 selain input manual): adapter ada hanya untuk supplier yang template
  // invoicenya sudah didaftarkan (lib/invoice-import/adapters.ts). Hasil upload DITERAPKAN ke form manual di
  // bawah (tetap bisa diedit), jadi submit & validasi server sama persis seperti input manual.
  const invoiceAdapter = adapterForSupplier(po.supplier);
  const kodeAlnum = !!invoiceAdapter?.fileNameRule.kodeAlsoInvoiceNo;
  const existingInvoices = useMrpStore((s) => s.invoices);
  const [inputMode, setInputMode] = useState<"upload" | "manual">(invoiceAdapter ? "upload" : "manual");
  const [applied, setApplied] = useState<AppliedImport | null>(null);
  const [ackDiff, setAckDiff] = useState(false);
  const [uploadNote, setUploadNote] = useState("");

  function handleBuktiPvChange(file: File | null) {
    setBuktiPvError("");
    if (!file) {
      setBuktiPvDataUrl(undefined);
      setBuktiPvFileName(undefined);
      return;
    }
    if (file.type !== "application/pdf") {
      setBuktiPvError("File harus berformat PDF.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setBuktiPvDataUrl(reader.result as string);
      setBuktiPvFileName(file.name);
    };
    reader.onerror = () => setBuktiPvError("Gagal membaca file, coba lagi.");
    reader.readAsDataURL(file);
  }

  // Harga/kg dari Master Data untuk 1 warna di supplier PO ini. Tonase (untuk band PKS) dihitung
  // dari roll x estimasi 25 kg. Source "Estimasi" (tidak ada data harga sama sekali) => null.
  function masterInfo(warna: string, rolls: number) {
    const info = hargaKainRateInfo(hargaKain, hargaKainPks, po.supplier, warna, Math.max(1, rolls) * ROLL_KG_ESTIMATE);
    return info.source === "Estimasi" ? null : info;
  }
  function masterPricePerKg(warna: string, rolls: number): number | null {
    return masterInfo(warna, rolls)?.rate ?? null;
  }

  const warnaGroups = remainingByWarna(po, entries);
  const activeGroup = warnaGroups.find((g) => g.warna === activeKey);

  const materialTotal = entries.reduce((a, e) => a + e.hargaPerRoll * e.rolls.reduce((s, w) => s + w, 0), 0);
  const addBuyTotal = addBuys.reduce((a, b) => a + b.totalHarga, 0);
  const total = materialTotal + addBuyTotal - diskon;

  function startColor(warna: string) {
    setActiveKey(warna);
    setHargaPerRoll(0);
    setQtyRoll(1);
    setDraftRolls(null);
    setDraftLots(null);
  }

  function editEntry(index: number) {
    const entry = entries[index];
    setEntries((prev) => prev.filter((_, i) => i !== index));
    setActiveKey(entry.warna);
    setHargaPerRoll(entry.hargaPerRoll);
    setQtyRoll(entry.rolls.length);
    setDraftRolls(null);
    setDraftLots(null);
  }

  function removeEntry(index: number) {
    setEntries((prev) => prev.filter((_, i) => i !== index));
  }

  function generateRollBoxes() {
    if (!activeGroup) return;
    const qty = Math.max(1, Math.min(qtyRoll, rollCap(activeGroup.totalRemaining)));
    setDraftRolls(Array(qty).fill(25.0));
    setDraftLots(Array(qty).fill(""));
  }

  // Dulu add-buy "Rib" cuma muncul kalau user klik "+ Tambah add buy" sendiri (opsional, gampang
  // kelupaan) — sekarang otomatis ditambahkan begitu 1 warna selesai disimpan di PV ini, kalau
  // warna itu punya alokasi Rib dari Aduan Pola & belum pernah di-add-buy-kan sebelumnya. Item BAGIAN
  // 2 (Req 19): Kerah/Manset digeneralisasi mengikuti pola yang SAMA (otomatis juga, cuma khusus
  // warna dari MRP kategori "WANGKI MYNO" yang benar-benar punya kerahKg/mansetKg > 0 -- warna lain
  // langsung `totalKg <= 0` jadi di-skip, tidak pernah dapat baris Kerah/Manset otomatis). "Bur"
  // TETAP manual/opsional, tidak ada auto-add untuk item itu.
  const AUTO_ADD_ITEMS: { item: "Rib" | "Kerah" | "Manset"; kind: AduanMaterialKind; idPrefix: string }[] = [
    { item: "Rib", kind: "rib", idPrefix: "ab-rib-" },
    { item: "Kerah", kind: "kerah", idPrefix: "ab-kerah-" },
    { item: "Manset", kind: "manset", idPrefix: "ab-manset-" },
  ];

  function autoAddMaterialForWarna(
    itemDef: (typeof AUTO_ADD_ITEMS)[number],
    warna: string,
    entriesForCalc: ColorEntry[],
    currentAddBuys: AddBuyItem[]
  ): AddBuyItem[] {
    const alreadyAdded = currentAddBuys.some((b) => b.item === itemDef.item && b.warna === warna && b.remark === AUTO_RIB_REMARK);
    if (alreadyAdded) return currentAddBuys;
    const rollQtyForWarna = entriesForCalc.filter((x) => x.warna === warna).reduce((s, x) => s + x.rolls.length, 0);
    const preview = aduanMaterialAllocationPreview(itemDef.kind, po.mrpId, warna, rollQtyForWarna, mrpDetails);
    if (preview.totalKg <= 0) return currentAddBuys;
    return [
      ...currentAddBuys,
      {
        id: itemDef.idPrefix + warna + "-" + Date.now(),
        item: itemDef.item,
        warna,
        beratKg: Math.round(preview.totalKg * 1000) / 1000,
        totalHarga: 0,
        remark: AUTO_RIB_REMARK,
      },
    ];
  }

  function autoAddAllMaterialsForWarna(warna: string, entriesForCalc: ColorEntry[], currentAddBuys: AddBuyItem[]): AddBuyItem[] {
    // Ketiga item HARUS terakumulasi dalam SATU array (dirantai di atas hasil sebelumnya), bukan
    // 3 setAddBuys terpisah yang masing-masing membaca state lama & saling menimpa.
    return AUTO_ADD_ITEMS.reduce((acc, itemDef) => autoAddMaterialForWarna(itemDef, warna, entriesForCalc, acc), currentAddBuys);
  }

  function saveColorEntry() {
    if (!activeGroup || !draftRolls) return;
    const splits = splitRollsAcrossLengan(draftRolls, draftLots, activeGroup.lenganBreakdown);
    const newEntries: ColorEntry[] = splits.map((s) => ({
      warna: activeGroup.warna,
      lengan: s.lengan,
      hargaPerRoll,
      rolls: s.rolls,
      lots: s.lots.some((l) => l.trim()) ? s.lots : undefined,
    }));
    const updatedEntries = [...entries, ...newEntries];
    setEntries(updatedEntries);
    setAddBuys((prev) => autoAddAllMaterialsForWarna(activeGroup.warna, updatedEntries, prev));

    // Item revisi 2026-09-06: dulu auto-lanjut ke "warna berikutnya" di sini -- sekarang balik ke
    // layar "Pilih warna" supaya user bebas pilih warna mana pun selanjutnya, bukan dipaksa urutan
    // tertentu (lihat catatan panjang di deklarasi activeKey di atas).
    setActiveKey(null);
    setDraftRolls(null);
    setDraftLots(null);
  }

  function addAddBuy() {
    // Fallback jaga-jaga: Rib/Kerah/Manset sekarang otomatis ditambahkan begitu warna disimpan
    // (lihat autoAddAllMaterialsForWarna dipanggil dari saveColorEntry), jadi normalnya tombol ini
    // langsung nambah baris kosong. Tapi kalau somehow ada warna yang belum ke-add (mis. data
    // lama), cek dulu di sini sebelum nambah baris kosong biasa.
    for (const e of entries) {
      const before = addBuys;
      const after = autoAddAllMaterialsForWarna(e.warna, entries, before);
      if (after !== before) {
        setAddBuys(after);
        return;
      }
    }
    setAddBuys((prev) => [...prev, { id: "ab-" + Date.now(), item: ADD_BUY_ITEMS[0], warna: "", beratKg: 0, totalHarga: 0, remark: "" }]);
  }

  function updateAddBuy(id: string, patch: Partial<AddBuyItem>) {
    setAddBuys((prev) => prev.map((b) => (b.id === id ? { ...b, ...patch } : b)));
  }

  // Harga add buy (Rib/Kerah/Manset/Bur) diinput sebagai harga PER KG, bukan total langsung —
  // totalHarga (dipakai di semua kalkulasi lain: Total Pembelian di sini, hppRowsForInvoice untuk
  // COGS bahan) selalu di-DERIVE = beratKg * hargaPerKg, dihitung ulang otomatis begitu salah satu
  // dari keduanya diubah, supaya tidak ada celah salah input "total" padahal maksudnya rate/kg.
  function updateAddBuyBerat(id: string, beratKg: number) {
    setAddBuys((prev) => prev.map((b) => (b.id === id ? { ...b, beratKg, totalHarga: Math.round(beratKg * (b.hargaPerKg ?? 0)) } : b)));
  }
  function updateAddBuyHargaPerKg(id: string, hargaPerKg: number) {
    setAddBuys((prev) => prev.map((b) => (b.id === id ? { ...b, hargaPerKg, totalHarga: Math.round(b.beratKg * hargaPerKg) } : b)));
  }

  function removeAddBuy(id: string) {
    setAddBuys((prev) => prev.filter((b) => b.id !== id));
  }

  // Terapkan hasil upload invoice supplier ke form: menggantikan isian sebelumnya. Rib dari invoice dipakai
  // apa adanya (TIDAK ditambah rib otomatis Aduan Pola supaya tidak dobel); Kerah/Manset otomatis tetap
  // mengikuti Aduan Pola karena tidak ada di invoice KNITTO.
  function applyUpload(p: UploadApplyPayload) {
    setEntries(p.colorEntries);
    let ab = p.addBuys;
    const warnaSet = Array.from(new Set(p.colorEntries.map((c) => c.warna)));
    for (const w of warnaSet) {
      for (const itemDef of AUTO_ADD_ITEMS.filter((d) => d.item !== "Rib")) ab = autoAddMaterialForWarna(itemDef, w, p.colorEntries, ab);
    }
    setAddBuys(ab);
    setDiskon(p.diskon);
    setDownpayment(p.downpayment ?? 0);
    setNoInvoiceVendor(p.noInvoiceVendor);
    setKodeTransaksi(p.kodeTransaksi);
    setApplied(p.info);
    setAckDiff(false);
    setActiveKey(null);
    setDraftRolls(null);
    setDraftLots(null);
    // Invoice asli = lampiran Paying Voucher. Batas upload server action ~2 MB (base64 +33%), jadi file yang
    // terlalu besar tidak dilampirkan otomatis -- Procurement upload versi yang lebih kecil di kolom Bukti PV.
    setBuktiPvError("");
    setUploadNote("");
    if (p.file.size > 1_400_000) {
      setBuktiPvDataUrl(undefined);
      setBuktiPvFileName(undefined);
      setUploadNote(`File invoice ${(p.file.size / 1_048_576).toFixed(1)} MB terlalu besar untuk dilampirkan otomatis (maks ±1,4 MB) — kompres PDF-nya lalu upload di kolom "Bukti Paying Voucher" di bawah.`);
    } else {
      const reader = new FileReader();
      reader.onload = () => {
        setBuktiPvDataUrl(reader.result as string);
        setBuktiPvFileName(p.file.name);
      };
      reader.onerror = () => setUploadNote("Gagal melampirkan file invoice otomatis — upload manual di kolom Bukti Paying Voucher.");
      reader.readAsDataURL(p.file);
    }
    setInputMode("manual");
  }

  const appliedChecks = applied
    ? compareApplied(applied, {
        pvTotal: total,
        rolls: entries.reduce((a, e) => a + e.rolls.length, 0),
        rollKg: entries.reduce((a, e) => a + e.rolls.reduce((s, w) => s + w, 0), 0),
        ribKg: addBuys.filter((b) => b.item === "Rib").reduce((a, b) => a + b.beratKg, 0),
        diskon,
      })
    : [];
  const appliedMismatch = appliedChecks.some((c) => !c.ok);
  // Rib rencana Aduan Pola vs rib di invoice -- catatan saja (bukan pemblokir): selisihnya bisa sah (rib beli lebih/kurang).
  const ribNotes = applied
    ? Array.from(new Set(entries.map((e) => e.warna)))
        .map((w) => {
          const qty = entries.filter((e) => e.warna === w).reduce((s, e) => s + e.rolls.length, 0);
          const planned = aduanMaterialAllocationPreview("rib", po.mrpId, w, qty, mrpDetails).totalKg;
          const actual = addBuys.filter((b) => b.item === "Rib" && b.warna === w).reduce((s, b) => s + b.beratKg, 0);
          return { warna: w, planned, actual };
        })
        .filter((r) => Math.abs(r.planned - r.actual) > 0.05)
    : [];

  // DP harus positif dan lebih kecil dari total PV (server menegakkan lagi); 0 = PV biasa tanpa uang muka.
  const downpaymentInvalid = downpayment > 0 && downpayment >= total;
  const canSubmit = (entries.length > 0 || addBuys.length > 0) && kodeTransaksi.trim() && !!buktiPvDataUrl && !submitting && (!appliedMismatch || ackDiff) && !downpaymentInvalid && (!requireDownpayment || downpayment > 0);

  async function handleSubmit() {
    setSubmitError("");
    setSubmitting(true);
    try {
      await onSubmit({ colorEntries: entries, addBuys, diskon, kodeTransaksi, noInvoiceVendor, downpayment: downpayment > 0 ? downpayment : undefined, buktiPvDataUrl, buktiPvFileName });
      // PV tersimpan -> ingat pemetaan warna invoice yang tadi dikonfirmasi (best-effort, tidak menggagalkan PV).
      if (applied && applied.aliases.length > 0) void saveSupplierColorAliasesAction(po.supplier, applied.aliases).catch(() => {});
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "Gagal membuat Paying Voucher, coba lagi.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="border-t border-border-subtle bg-[#F7F9FB] px-5 py-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="font-sans text-[12.5px] font-semibold text-text-primary">Paying Voucher — {po.id}</div>
        {invoiceAdapter && (
          <div className="ml-auto inline-flex overflow-hidden rounded-md border border-[#CFE0EF] bg-white font-sans text-[11.5px] font-semibold">
            <button type="button" onClick={() => setInputMode("upload")} className={"px-3 py-1.5 " + (inputMode === "upload" ? "bg-accent-blue text-white" : "text-info-fg hover:bg-info-bg")}>
              Upload invoice {invoiceAdapter.label}
            </button>
            <button type="button" onClick={() => setInputMode("manual")} className={"border-l border-[#CFE0EF] px-3 py-1.5 " + (inputMode === "manual" ? "bg-accent-blue text-white" : "text-info-fg hover:bg-info-bg")}>
              Input manual
            </button>
          </div>
        )}
      </div>

      {queueInfo && (
        <div className="mt-3 flex flex-wrap items-center gap-2 rounded-md border border-[#CFE0EF] bg-info-bg px-3 py-2 font-sans text-[11.5px] text-info-fg">
          <span className="font-semibold">
            Antrean upload invoice: ke-{queueInfo.position} dari {queueInfo.total}
          </span>
          <span className="text-text-muted">{queueInfo.remaining > 0 ? `${queueInfo.remaining} invoice lagi menunggu — otomatis dibuka setelah PV ini tersimpan.` : "ini invoice terakhir di antrean."}</span>
          <span className="ml-auto flex gap-2">
            {onSkipQueued && queueInfo.remaining > 0 && (
              <button type="button" onClick={onSkipQueued} className="rounded border border-[#CBD5DF] bg-white px-2 py-0.5 text-[11px] font-semibold text-action-primary">
                Lewati invoice ini
              </button>
            )}
            {onCancelQueue && (
              <button type="button" onClick={onCancelQueue} className="rounded border border-[#CBD5DF] bg-white px-2 py-0.5 text-[11px] font-semibold text-danger-fg">
                Batalkan antrean
              </button>
            )}
          </span>
        </div>
      )}

      {/* Panel upload tetap ter-mount (cuma disembunyikan) saat pindah ke tab "Input manual", supaya hasil baca
          & pemetaan yang sedang dicek tidak hilang kalau tab diklik tidak sengaja. */}
      {invoiceAdapter && (
        <div className={inputMode === "upload" ? undefined : "hidden"}>
          <InvoiceUploadPanel
            po={po}
            adapter={invoiceAdapter}
            existingInvoices={existingInvoices}
            hasExistingEntries={entries.length > 0 || addBuys.length > 0}
            onApply={applyUpload}
            autoFile={autoFile}
            onQueue={onQueue}
            onBookDirect={onBookDirect}
            onBatchDone={onBatchDone}
          />
        </div>
      )}

      {applied && inputMode === "manual" && (
        <div className="mt-3 rounded-md border border-[#CFE0EF] bg-white p-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="font-sans text-xs font-semibold text-text-primary">
              Terisi dari invoice {applied.adapterLabel} <span className="font-mono">{applied.noInvoice}</span>
            </div>
            <span className="font-mono text-[10.5px] text-text-muted">{applied.fileName}</span>
            <button type="button" onClick={() => setInputMode("upload")} className="ml-auto font-sans text-[11px] font-semibold text-action-primary underline">
              Upload ulang
            </button>
          </div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {appliedChecks.map((c) => (
              <span key={c.id} className={"inline-flex flex-wrap items-center gap-1 rounded-md border px-2 py-[3px] font-sans text-[11px] " + (c.ok ? "border-[#BFE3CF] bg-success-bg text-success-fg" : "border-[#F0C4C4] bg-danger-bg text-danger-fg")}>
                <b>{c.ok ? "✓" : "⚠"}</b>
                <span className="font-medium">{c.label}</span>
                <span className="font-mono text-[10px] opacity-80">{c.detail}</span>
              </span>
            ))}
          </div>
          {appliedMismatch && (
            <label className="mt-2 flex items-center gap-2 font-sans text-[11.5px] text-danger-fg">
              <input type="checkbox" checked={ackDiff} onChange={(e) => setAckDiff(e.target.checked)} />
              Ada selisih terhadap invoice supplier — saya sudah memeriksanya dan tetap ingin mengajukan.
            </label>
          )}
          {ribNotes.length > 0 && (
            <div className="mt-2 font-sans text-[11px] text-warning-fg">
              Catatan rib (rencana Aduan Pola vs invoice):{" "}
              {ribNotes.map((r) => `${r.warna}: rencana ${formatDecimal(r.planned)} kg, invoice ${formatDecimal(r.actual)} kg`).join(" · ")}
            </div>
          )}
          {uploadNote && <div className="mt-2 font-sans text-[11px] font-medium text-danger-fg">{uploadNote}</div>}
        </div>
      )}

      <div className={invoiceAdapter && inputMode === "upload" ? "hidden" : undefined}>

      {!activeKey && warnaGroups.some((g) => g.totalRemaining > 0) && (() => {
        // Picker warna ringkas: pill kategori bahan + pencarian + daftar 1 baris per warna.
        const available = warnaGroups.filter((g) => g.totalRemaining > 0);
        const kategoriHadir = MATERIAL_KATEGORI_URUTAN.filter((k) => available.some((g) => inferMaterialKategori(g.warna) === k));
        const activeKategori = kategoriHadir.find((k) => k === kategoriFilter) ?? "";
        const q = warnaSearch.trim().toLowerCase();
        const visible = available.filter((g) => (!activeKategori || inferMaterialKategori(g.warna) === activeKategori) && (!q || g.warna.toLowerCase().includes(q)));
        const pillClass = (on: boolean) =>
          "rounded-full border px-2.5 py-[3px] font-sans text-[11px] font-semibold " +
          (on ? "border-accent-blue bg-accent-blue text-white" : "border-[#CFE0EF] bg-white text-info-fg hover:bg-info-bg");
        return (
          <div className="mt-3 overflow-hidden rounded-md border border-[#CFE0EF] bg-white">
            <div className="flex flex-wrap items-center gap-2 border-b border-[#CFE0EF] px-3 py-2">
              <span className="font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">Pilih warna</span>
              {kategoriHadir.length > 1 && (
                <div className="flex flex-wrap gap-1.5">
                  <button type="button" onClick={() => setKategoriFilter("")} className={pillClass(!activeKategori)}>
                    Semua ({available.length})
                  </button>
                  {kategoriHadir.map((k) => (
                    <button key={k} type="button" onClick={() => setKategoriFilter(activeKategori === k ? "" : k)} className={pillClass(activeKategori === k)}>
                      {k} ({available.filter((g) => inferMaterialKategori(g.warna) === k).length})
                    </button>
                  ))}
                </div>
              )}
              <input value={warnaSearch} onChange={(e) => setWarnaSearch(e.target.value)} placeholder="Cari warna…" className="input ml-auto w-44 text-[11.5px]" />
            </div>
            <div className="max-h-64 overflow-y-auto">
              {/* Header di DALAM area scroll (sticky) supaya kolomnya tetap sejajar dengan baris
                  walau ada scrollbar. */}
              <div className="sticky top-0 z-10 grid grid-cols-[1.6fr_0.8fr_1fr_4rem] gap-2 border-b-2 border-accent-blue bg-info-bg px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-info-fg">
                <span>Warna</span>
                <span className="text-right">Sisa roll</span>
                <span className="text-right">Harga Master/Kg</span>
                <span />
              </div>
              {visible.length === 0 && <div className="px-3 py-4 text-center font-sans text-xs text-text-muted">Tidak ada warna yang cocok.</div>}
              {visible.map((g) => {
                const master = masterPricePerKg(g.warna, g.totalRemaining);
                return (
                  <div
                    key={g.warna}
                    onClick={() => startColor(g.warna)}
                    className="grid cursor-pointer grid-cols-[1.6fr_0.8fr_1fr_4rem] items-center gap-2 border-t border-[#F1F4F7] px-3 py-1.5 font-sans text-xs text-[#31414F] hover:bg-info-bg/60"
                  >
                    <span className="font-medium text-text-primary">{g.warna}</span>
                    <span className="text-right font-mono">{g.totalRemaining}</span>
                    <span className="text-right font-mono text-text-muted">{master != null ? formatRupiah(master) : "—"}</span>
                    <span className="text-right text-[11px] font-semibold text-info-fg">Pilih ›</span>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })()}

      {activeGroup && !draftRolls && (
        <div className="mt-3 rounded-md border border-[#CFE0EF] bg-info-bg p-3">
          <div className="font-sans text-xs font-semibold text-info-fg">
            {activeGroup.warna} — maks {rollCap(activeGroup.totalRemaining)} roll
            {rollCap(activeGroup.totalRemaining) !== activeGroup.totalRemaining && (
              <span className="ml-1.5 font-normal text-text-muted">(jatah PO {activeGroup.totalRemaining.toLocaleString("id-ID")} roll; roll utuh ditempatkan di satu lengan)</span>
            )}
          </div>
          {(() => {
            const info = masterInfo(activeGroup.warna, qtyRoll);
            return (
              <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md border border-[#CFE0EF] bg-white px-3 py-2 font-sans text-[11.5px]">
                <span className="text-text-muted">Harga Master Data ({po.supplier}):</span>
                {info ? (
                  <>
                    <span className="font-mono font-semibold text-text-primary">{formatRupiah(info.rate)} / kg</span>
                    <span className="rounded bg-info-bg px-1.5 py-[1px] text-[10px] font-semibold text-info-fg">{info.source}</span>
                    <button type="button" onClick={() => setHargaPerRoll(info.rate)} className="font-semibold text-accent-blue underline">
                      Pakai harga master
                    </button>
                    <span className="ml-auto">
                      Invoice vs master: <MasterDiff input={hargaPerRoll} master={info.rate} />
                    </span>
                  </>
                ) : (
                  <span className="text-text-muted">belum ada harga untuk warna ini di Master Data</span>
                )}
              </div>
            );
          })()}
          <div className="mt-2 grid grid-cols-2 gap-3">
            <div>
              <div className="font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">Harga / kg (dari invoice)</div>
              <NumberInput value={hargaPerRoll} onChange={setHargaPerRoll} currency startEmptyIfZero placeholder="Rp 45.000" className="input mt-1" />
            </div>
            <div>
              <div className="font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">Qty roll ready</div>
              <div className="mt-1 flex items-stretch gap-2">
                <NumberInput value={qtyRoll} onChange={setQtyRoll} decimals={0} className="input min-w-0 flex-1" />
                {/* Revisi 2026-09-20 (owner): tombol Maks = isi sebanyak sisa roll warna ini. */}
                <button
                  type="button"
                  onClick={() => setQtyRoll(rollCap(activeGroup.totalRemaining))}
                  disabled={qtyRoll === rollCap(activeGroup.totalRemaining)}
                  className="flex-none rounded-md border border-[#A8C5DF] bg-white px-3.5 font-sans text-xs font-semibold text-accent-blue hover:border-accent-blue disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Maks ({rollCap(activeGroup.totalRemaining)})
                </button>
              </div>
            </div>
          </div>
          <div className="mt-2.5 flex gap-2">
            <button onClick={generateRollBoxes} className="rounded-md bg-action-primary px-3 py-[7px] font-sans text-xs font-semibold text-white">
              OK
            </button>
            <button onClick={() => setActiveKey(null)} className="rounded-md border border-[#CBD5DF] bg-white px-3 py-[7px] font-sans text-xs font-semibold text-action-primary">
              Batal
            </button>
          </div>
        </div>
      )}

      {activeGroup && draftRolls && (
        <div className="mt-3 rounded-md border border-[#CFE0EF] bg-info-bg p-3">
          <div className="font-sans text-xs font-semibold text-info-fg">
            Berat per roll — {activeGroup.warna} ({draftRolls.length} roll)
          </div>
          {/* Code lot tidak lagi diinput (owner 2026-11-05: acuan sekarang code roll saja). */}
          <div className="mt-1 font-sans text-[10px] text-text-muted">Berat pakai koma untuk desimal (mis. 25,5).</div>
          <div className="mt-2 grid grid-cols-1 gap-x-5 gap-y-1.5 md:grid-cols-2 xl:grid-cols-3">
            {draftRolls.map((w, i) => (
              <div key={i} className="flex items-center gap-2">
                <span className="w-14 shrink-0 font-sans text-[11px] font-medium text-text-muted">Roll {i + 1}</span>
                <NumberInput
                  value={w}
                  decimals={2}
                  commaOnly
                  onChange={(v) => setDraftRolls((prev) => prev!.map((x, idx) => (idx === i ? v : x)))}
                  className="input min-w-0 flex-1 !py-1.5"
                />
              </div>
            ))}
          </div>
          <div className="mt-2.5 flex gap-2">
            <button onClick={saveColorEntry} className="rounded-md bg-action-primary px-3 py-[7px] font-sans text-xs font-semibold text-white">
              Simpan warna ini
            </button>
            <button
              onClick={() => {
                setDraftRolls(null);
                setDraftLots(null);
              }}
              className="rounded-md border border-[#CBD5DF] bg-white px-3 py-[7px] font-sans text-xs font-semibold text-action-primary"
            >
              Kembali
            </button>
          </div>
        </div>
      )}

      {entries.length > 0 && (
        <div className="mt-3 overflow-hidden rounded-md border border-border-subtle bg-white">
          {/* BUG FIX 2026-09-07: kolom ini dulu berlabel "Harga/roll" & tidak menampilkan total
              berat -- padahal Subtotal SUDAH dihitung benar sebagai harga x TOTAL KG semua roll
              (field `hargaPerRoll` itu sebenarnya harga PER KG, cocok dengan label input "Harga /
              kg" di form di bawah), bukan x jumlah roll. Sekarang total berat (kg) ditampilkan
              eksplisit supaya Subtotal = Total Berat x Harga/Kg terlihat jelas. */}
          <div className="grid grid-cols-[1.4fr_0.6fr_0.9fr_1fr_1fr_1.5fr_1.1fr_1.1fr] gap-2 border-b-2 border-accent-blue bg-info-bg px-3 py-1.5 font-sans text-[10px] font-medium uppercase tracking-wider text-info-fg">
            <span>Warna</span>
            <span className="text-right">Roll</span>
            <span className="text-right">Total Berat (kg)</span>
            <span className="text-right">Harga Invoice/Kg</span>
            <span className="text-right">Harga Master/Kg</span>
            <span className="text-right">Selisih vs Master</span>
            <span className="text-right">Subtotal</span>
            <span className="text-right">Aksi</span>
          </div>
          {entries.map((e, i) => {
            const totalKg = e.rolls.reduce((s, w) => s + w, 0);
            const master = masterPricePerKg(e.warna, e.rolls.length);
            return (
              <div key={i} className="grid grid-cols-[1.4fr_0.6fr_0.9fr_1fr_1fr_1.5fr_1.1fr_1.1fr] items-center gap-2 border-t border-[#F1F4F7] px-3 py-1.5 font-sans text-xs text-[#31414F]">
                <span>
                  {e.warna} <span className="text-text-muted">· {e.lengan}</span>
                </span>
                <span className="text-right font-mono">{e.rolls.length}</span>
                <span className="text-right font-mono">{formatDecimal(totalKg)}</span>
                <span className="text-right font-mono">{formatRupiah(e.hargaPerRoll)}</span>
                <span className="text-right font-mono text-text-muted">{master != null ? formatRupiah(master) : "—"}</span>
                <span className="text-right text-[11px]">
                  <MasterDiff input={e.hargaPerRoll} master={master} />
                </span>
                <span className="text-right font-mono">{formatRupiah(e.hargaPerRoll * totalKg)}</span>
                <span className="flex justify-end gap-2">
                  <Button onClick={() => editEntry(i)} variant="accent" size="xs">
                    Edit
                  </Button>
                  <Button onClick={() => removeEntry(i)} variant="danger" size="xs">
                    Hapus
                  </Button>
                </span>
              </div>
            );
          })}
        </div>
      )}

      <div className="mt-4">
        <div className="flex items-center">
          <div className="font-sans text-[11px] font-medium uppercase tracking-wider text-text-muted">Add buy (opsional)</div>
          <button onClick={addAddBuy} className="ml-auto rounded-md border border-dashed border-[#CBD5DF] px-2.5 py-[5px] font-sans text-[11px] font-semibold text-text-muted">
            + Tambah add buy
          </button>
        </div>
        {addBuys.length > 0 && (
          // Item revisi 2026-09-06 (bug UI): caption "pakai koma..." ini DULU ditaruh di dalam sel
          // grid kolom "Berat (kg)" sendiri (di bawah input-nya) -- karena grid barisnya pakai
          // `items-end` dan cuma kolom Berat yang punya baris caption tambahan, kolom itu jadi
          // lebih TINGGI dari 6 kolom lain, bikin semua input di baris yang sama tidak sejajar
          // (Item/Warna/Harga/Subtotal/Remark ikut turun mengikuti tinggi kolom Berat). Dipindah
          // jadi SATU catatan di atas, di luar grid -- semua kolom sekarang sama-sama cuma
          // label+input, jadi `items-end` benar-benar sejajar lagi.
          <div className="mt-1.5 font-sans text-[10px] text-text-muted">Kolom Berat (kg) pakai koma untuk desimal (mis. 25,5).</div>
        )}
        {addBuys.map((b) => (
          <div key={b.id} className="mt-2 grid grid-cols-7 items-end gap-2 rounded-md border border-border-subtle bg-white p-2.5">
            <div>
              <div className="font-sans text-[10px] text-text-muted">Item</div>
              <select value={b.item} onChange={(e) => updateAddBuy(b.id, { item: e.target.value })} className="input mt-0.5">
                {ADD_BUY_ITEMS.map((it) => (
                  <option key={it} value={it}>
                    {it}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <div className="font-sans text-[10px] text-text-muted">Warna</div>
              <input value={b.warna} onChange={(e) => updateAddBuy(b.id, { warna: e.target.value })} className="input mt-0.5" />
            </div>
            <div>
              <div className="font-sans text-[10px] text-text-muted">Berat (kg)</div>
              <NumberInput value={b.beratKg} decimals={2} commaOnly onChange={(v) => updateAddBuyBerat(b.id, v)} className="input mt-0.5" />
            </div>
            <div>
              <div className="font-sans text-[10px] text-text-muted">Harga/kg</div>
              <NumberInput value={b.hargaPerKg ?? 0} onChange={(v) => updateAddBuyHargaPerKg(b.id, v)} currency startEmptyIfZero placeholder="Rp 0" className="input mt-0.5" />
            </div>
            <div>
              <div className="font-sans text-[10px] text-text-muted">Subtotal</div>
              <div className="input mt-0.5 flex items-center bg-[#F7F9FB] font-mono">{formatRupiah(b.totalHarga)}</div>
            </div>
            <div>
              <div className="font-sans text-[10px] text-text-muted">Remark</div>
              <input value={b.remark} onChange={(e) => updateAddBuy(b.id, { remark: e.target.value })} className="input mt-0.5" />
            </div>
            {/* Item revisi 2026-09-08 (owner: "Buat ukuran button Hapus sama ukurannya dengan
                kotak input") -- dulu Button ini langsung di grid tanpa div pembungkus/label
                seperti 6 kolom lain, jadi `items-end` menyejajarkan ke bawah tapi tombolnya
                sendiri (size="xs") jauh lebih pendek dari `.input`. Dibungkus + label spacer
                kosong (biar ikut didorong turun sama seperti kolom lain) + size="md" + w-full
                supaya tinggi & lebarnya sama persis dengan kotak input di sebelahnya. */}
            <div>
              <div className="font-sans text-[10px] text-text-muted">&nbsp;</div>
              <Button onClick={() => removeAddBuy(b.id)} variant="danger" size="md" className="mt-0.5 w-full">
                Hapus
              </Button>
            </div>
          </div>
        ))}
      </div>

      <div className="mt-4 grid grid-cols-4 gap-3">
        <div>
          <div className="font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">No invoice vendor material</div>
          <input value={noInvoiceVendor} onChange={(e) => setNoInvoiceVendor(e.target.value)} className="input mt-1" placeholder="No. invoice dari supplier" />
        </div>
        <div>
          <div className="font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">Diskon</div>
          <NumberInput value={diskon} onChange={setDiskon} currency startEmptyIfZero placeholder="Rp 0" className="input mt-1" />
        </div>
        <div>
          <div className="font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">Kode transaksi</div>
          <input
            value={kodeTransaksi}
            // Supplier yang nomor invoicenya sekaligus kode transaksi (FABRIKU, mis. A033) boleh huruf/angka/strip; lainnya 4 digit angka.
            onChange={(e) => setKodeTransaksi(kodeAlnum ? e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 20) : e.target.value.replace(/[^0-9]/g, "").slice(0, 4))}
            placeholder={kodeAlnum ? "1234 atau A033" : "1234"}
            maxLength={kodeAlnum ? 20 : 4}
            inputMode={kodeAlnum ? "text" : "numeric"}
            className="input mt-1"
          />
        </div>
        <div>
          <div className="font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">Total pembelian</div>
          <div className="input mt-1 flex items-center bg-white font-mono font-semibold">{formatRupiah(total)}</div>
        </div>
      </div>

      {(downpayment > 0 || invoiceAdapter?.id === "fabriku" || requireDownpayment) && (
        <div className="mt-3 grid grid-cols-4 gap-3">
          <div>
            <div className="font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">Downpayment (sudah dibayar)</div>
            <NumberInput value={downpayment} onChange={(v) => setDownpayment(Math.max(0, v))} currency startEmptyIfZero placeholder="Rp 0" className="input mt-1" />
          </div>
          <div>
            <div className="font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">Dibayar di PV (sisa)</div>
            <div className="input mt-1 flex items-center bg-white font-mono font-semibold">{formatRupiah(Math.max(0, total - downpayment))}</div>
          </div>
          <div className="col-span-2 self-end pb-1 font-sans text-[11px] text-text-muted">
            {downpaymentInvalid ? (
              <span className="font-medium text-danger-fg">Downpayment harus lebih kecil dari total pembelian.</span>
            ) : requireDownpayment && !(downpayment > 0) ? (
              <span className="font-medium text-danger-fg">Isi nominal DP yang sudah dibayar (sesuai bukti DP yang diunggah).</span>
            ) : (
              "Total pembelian tetap nilai PV (harga per roll dan HPP tidak berubah). DP dicatat sebagai kredit deposit supplier yang langsung diterapkan ke PV ini, jadi Finance hanya membayar sisanya."
            )}
          </div>
        </div>
      )}

      <div className="mt-3">
        {/* Wajib diisi sebelum PV bisa diajukan (lihat canSubmit) — Finance nanti bisa lihat
           bukti ini juga di halaman Payment (lihat components/finance/payment-panel.tsx). */}
        <div className="font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">
          Bukti Paying Voucher (PDF) <span className="text-danger-fg">*wajib</span>
        </div>
        <input
          type="file"
          accept="application/pdf"
          onChange={(e) => handleBuktiPvChange(e.target.files?.[0] ?? null)}
          className="input mt-1 file:mr-2.5 file:rounded file:border-0 file:bg-info-bg file:px-2.5 file:py-1 file:font-sans file:text-[11px] file:font-semibold file:text-info-fg"
        />
        {buktiPvFileName && <div className="mt-1 font-sans text-[11px] text-success-fg">✓ {buktiPvFileName} terupload.</div>}
        {buktiPvError && <div className="mt-1 font-sans text-[11px] text-danger-fg">{buktiPvError}</div>}
      </div>

      </div>

      {submitError && <div className="mt-2 font-sans text-[11.5px] font-medium text-danger-fg">{submitError}</div>}
      <div className="mt-3 flex gap-2">
        <button
          onClick={() => canSubmit && handleSubmit()}
          disabled={!canSubmit}
          title={!buktiPvDataUrl ? "Upload bukti Paying Voucher (PDF) dulu" : undefined}
          className={"rounded-md bg-action-primary px-3.5 py-2 font-sans text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50 " + (invoiceAdapter && inputMode === "upload" ? "hidden" : "")}
        >
          {/* Item revisi 2026-09-05: tidak lagi menampilkan status "Memproses..." -- canSubmit
             (sudah memasukkan `!submitting`) tetap mencegah dobel klik, cuma tidak lagi terlihat
             user; PV baru tampil di "Riwayat Paying Voucher" begitu backgroundRefresh selesai. */}
          {/* Item revisi 2026-09-08 (owner: "Ganti nama button (Bayar ...) jadi Ajukan ...") --
             PV di sini murni DIAJUKAN, belum ada pembayaran aktual (Finance yang proses belakangan,
             lihat halaman Finance/Paying Voucher approval). */}
          Ajukan (Paying Voucher)
        </button>
        <button onClick={onCancel} disabled={submitting} className="rounded-md border border-[#CBD5DF] px-3.5 py-2 font-sans text-xs font-semibold text-action-primary disabled:cursor-not-allowed disabled:opacity-50">
          Batal
        </button>
      </div>
    </div>
  );
}
