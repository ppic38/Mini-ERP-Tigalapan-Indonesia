import type { PoApprovalEntry } from "./poApproval";
export type Lengan = "PENDEK" | "PANJANG";

export type SizeQty = { size: string; qty: number };

/** CMT ("Cut, Make, Trim") = bahan baku disediakan Tigalapan, vendor cuma jasa jahit (ongkos maklon
 *  saja). FOB ("Free on Board") = vendor sedia bahan SENDIRI + jahit, ditagih 1 harga jadi per pcs
 *  -- tidak ada PO Material untuk grup ini sama sekali (lihat lib/mrp/parseImport.ts, migration
 *  0058). Level GRUP (per warna+lengan), BUKAN per MRP -- 1 file Excel bisa campur (owner 2026-09-
 *  27: brand MAMU, kategori COMBED = CMT, kategori CARGO = FOB dalam 1 file yang sama). */
export type CatProd = "CMT" | "FOB";

export type LenganGroup = {
  id: string;
  warna: string;
  lengan: Lengan;
  sizes: SizeQty[];
  totalQty: number;
  ribKg: number;
  /** Kg Kerah/Manset dari kolom Excel `KERAH`/`MANSET` -- HANYA terisi (non-0) untuk baris
   *  ber-KATEGORI "WANGKI MYNO" (lihat parseImport.ts); kategori lain selalu 0. Sama pola dengan
   *  `ribKg`, tapi TANPA fallback formula -- kolom kosong/tidak ada di file Excel = tetap 0. */
  kerahKg: number;
  mansetKg: number;
  rollEstimate: number;
  vendorDefault: string;
  /** Migration 0058 -- default "CMT" kalau kolom `CAT PROD` di Excel kosong/tidak dikenali. */
  catProd: CatProd;
  /** Migration 0059 -- kolom `KATEGORI` per BARIS (bisa beda antar grup dalam 1 MRP yang sama,
   *  lihat catatan CatProd), dipakai untuk cocokkan grup FOB ke Master Data Harga FOB (vendor +
   *  item). "" kalau tidak ada (data lama sebelum kolom ini ditambahkan). */
  kategori: string;
  /** Migration 0059 -- kapan grup ini (KHUSUS catProd "FOB", yang tidak punya MaterialRow) sudah
   *  dikirim jadi PO Produksi lewat sendPoToFinanceAction. Analog `MaterialRow.sentToPoAt` untuk
   *  grup CMT -- mencegah grup yang sama terkirim 2x. undefined = belum terkirim. */
  sentToPoAt?: string;
};

export type AduanPolaRow = {
  id: string;
  lenganGroupId: string;
  warna: string;
  lengan: Lengan;
  kode: string;
  qtyRoll: number;
  sizes: SizeQty[];
  qty: number;
  vendor: string;
  ribAllocatedRoll?: number;
};

export type MaterialRow = {
  id: string;
  lenganGroupId: string;
  warna: string;
  lengan: Lengan;
  qtyRoll: number;
  ribKg: number;
  /** Sama seperti LenganGroup.kerahKg/mansetKg -- lihat catatan di sana. */
  kerahKg: number;
  mansetKg: number;
  supplier: string | null;
  entitas?: string;
  /** Item 2026-09-18 ("Kirim PO ke Finance" parsial) -- terisi begitu baris ini sudah ikut
   *  diproses sendPoToFinanceAction (jadi bagian PO Material + qty PO Vendor Produksi yang
   *  benar-benar terkirim). Baris yang masih null TIDAK ikut qty PO manapun -- aman ditinggal
   *  belum ada supplier tanpa memblokir baris lain yang sudah siap, dan tidak akan diproses ulang
   *  begitu supplier-nya nanti diisi & PO dikirim lagi. */
  sentToPoAt?: string;
};

export type MrpStatusPO = "DRAFT" | "PO SENT" | "PO APPROVED";
export type MrpStatusRawMaterial = "BELUM MULAI" | "WAITING INVOICE" | "INVOICED" | "PAID" | "DELIVERY";
export type MrpStatusProduksi = "BELUM MULAI" | "WAITING MATERIAL" | "PARTIAL PRODUCTION" | "PRODUCTION" | "DELIVERY" | "SELESAI";

export type Mrp = {
  id: string;
  kategori: string;
  warna: string;
  targetDate: string;
  live: boolean;
  qty: number;
  /** LAMA (sebelum migration 0058) -- 1 nilai untuk SELURUH MRP, dibaca posisional kolom J.
   *  DIPERTAHANKAN untuk kompatibilitas kode yang belum dipindah ke `LenganGroup.catProd` (per
   *  grup) -- lihat parseImport.ts: true hanya kalau SEMUA grup di file ini FOB (file campuran
   *  CMT+FOB otomatis jadi false di sini, supaya tidak ada kode lama yang salah asumsi "semua
   *  grup-nya FOB" padahal cuma sebagian). */
  isFob?: boolean;
  /** Migration 0058 -- informasional saja (kolom `BRAND` di Excel, mis. "TIGALAPAN"/"MAMU"), tidak
   *  mengubah alur apa pun. */
  brand?: string;
};

export type MaterialPoStatus = "WAITING_INVOICE" | "INVOICE" | "PAYMENT" | "DELIVERY_MATERIAL" | "PROSES_PRODUKSI" | "CANCELLED";

export type ColorBreakdown = {
  warna: string;
  lengan: Lengan;
  rollCount: number;
  entitas?: string;
  /** Pilihan faktur pajak per warna (dipilih bersama entitas); undefined = belum dipilih. */
  fakturPajak?: boolean;
  /** Item 2026-09-18 (fitur "Bulatkan Roll") -- terisi HANYA kalau rollCount baris ini sedang
   *  dalam kondisi dibulatkan (roll asli dari import berbentuk pecahan, mis. 4.98 dibulatkan jadi
   *  5) -- dipakai untuk mengembalikan ke pecahan semula (revert) selama PO belum di-approve
   *  Finance. undefined = belum pernah dibulatkan (baik karena memang bulat, atau belum disentuh). */
  originalRollCount?: number;
};

export type MaterialPO = {
  id: string;
  mrpId: string;
  vendorProduksi: string;
  supplier: string;
  warna: string;
  lengan: Lengan;
  colorBreakdown: ColorBreakdown[];
  invoicedByColor: Record<string, number>;
  rollCount: number;
  availableRolls: number;
  invoicedRolls: number;
  amount: number;
  entity: string;
  /** Pilihan faktur pajak PO ini (semua warnanya sama setelah PO dipecah per entitas dan faktur pajak); undefined = belum dipilih. */
  fakturPajak?: boolean;
  status: MaterialPoStatus;
  approved: boolean;
  /** Migration 0090: dispensasi Sysadmin -- boleh dibuatkan Paying Voucher walau PO belum approved (bahan sudah ada di vendor). */
  earlyRelease?: boolean;
  daysSincePO: number;
  /** Matriks Approval PO (migration 0055, lib/mrp/poApproval.ts). Kosong = PO lama (alur 1 approval Finance). */
  approvalLevel?: number;
  approvalLog?: PoApprovalEntry[];
  approvalSubmittedAt?: string;
  /** Tanggal PO Material dibuat (kolom created_at). Dipakai Tracking Item. */
  createdAt?: string;
  /** Migration 0099: PO dari "Tambah warna sudah dibayar" (Perubahan MRP). Tampil di wadah tersendiri di Paying Voucher, bukan di PO biasa. */
  changeRequestId?: string;
};

export type MaklonPoStatus =
  | "FULL_WAITING_MATERIAL"
  | "PARTIAL_WAITING_MATERIAL"
  | "PRODUCTION"
  | "PARTIAL_PRODUCTION"
  | "DELIVERY"
  | "INVOICE"
  | "PAID"
  | "FULLY_PAID";

export type MaklonPO = {
  id: string;
  mrpId: string;
  vendorProduksi: string;
  qty: number;
  amount: number;
  entity: string;
  status: MaklonPoStatus;
  approved: boolean;
  /** Migration 0090: dispensasi Sysadmin -- vendor boleh Mulai Produksi walau PO Produksi belum approved. */
  earlyRelease?: boolean;
  /** Matriks Approval PO (migration 0055, lib/mrp/poApproval.ts). Kosong = PO lama (alur 1 approval Finance). */
  approvalLevel?: number;
  approvalLog?: PoApprovalEntry[];
  approvalSubmittedAt?: string;
  /** Migration 0072: warna|lengan yang sudah dimulai produksinya per warna (Good Receive). Kosong = semua warna ikut status PO. */
  startedColors?: string[];
  cancelledLines: { note: string; rolls: number; warna?: string; lengan?: Lengan; pcs?: number; from?: string; time: string }[];
  /** Item 21 (migration 0016) — "Close PO" untuk siklus produksi parsial: begitu terisi, SEMUA
   *  warna/lengan PO Produksi ini terkunci (tidak ada FG/reject/rework baru) DAN semua Finish Good
   *  yang belum masuk koli (termasuk yang sudah fgConfirmed sebelum ditutup) tidak lagi shippable
   *  — lihat closeProductionPoAction & availableFgToShip di lib/mrp/derive.ts. Tidak menambah nilai
   *  enum baru ke MaklonPoStatus supaya badge map lama tidak perlu disentuh.
   */
  closedAt?: string;
  closeReason?: string;
  /** Migration 0059 (tahap 3 skema FOB) -- true kalau PO ini hasil grup `catProd === "FOB"`
   *  (harga jadi per pcs dari Master Data Harga FOB, BUKAN ongkos maklon). PO FOB dibuat LANGSUNG
   *  berstatus "DELIVERY" (skip WAITING_MATERIAL/PRODUCTION -- owner 2026-09-27: "langsung ke
   *  invoice, tanpa tracking") dan diinvoice lewat `MaklonInvoice` (maklon_invoices, dihidupkan lagi
   *  KHUSUS FOB -- jalur lama untuk CMT tetap tertutup, lihat app/finance/invoice-maklon/page.tsx). */
  isFob?: boolean;
  /** Migration 0059 -- kategori/item yang dipakai mencocokkan Harga FOB saat PO ini dibuat, murni
   *  informasional untuk ditampilkan (harga sudah final di `amount`, tidak dihitung ulang dari sini). */
  kategori?: string;
};

export type InvoiceStatus = "WAITING_INVOICE" | "INVOICED" | "PAID" | "DELIVERY" | "RECEIVING" | "WAITING_PRODUCTION" | "PRODUCTION_DONE";

// Item revisi 2026-09-08 (owner: "Belum ada input kode lot per rollnya" -- kelanjutan dari
// keputusan 2026-09-07 yang sengaja MENUNDA input manual ini, "buat otomatis terisi untuk saat
// ini saja"): `lots` opsional, PARALEL ke `rolls` (index sama) -- kode lot per roll diinput
// Procurement di sini (paying-voucher-wizard.tsx) saat input berat, bukan lagi di-generate random
// di Good Receive vendor. Optional supaya invoice LAMA (dari sebelum field ini ada) tetap valid.
export type ColorEntry = {
  warna: string;
  lengan: Lengan;
  hargaPerRoll: number;
  rolls: number[];
  lots?: string[];
  /** Kode roll dari invoice supplier (upload invoice FABRIKU), PARALEL ke `rolls`. Tersimpan di code_roll sehingga Good Receive
   *  sudah terisi (vendor masih boleh mengubahnya). Kosong untuk input manual / KNITTO. */
  codeRolls?: string[];
};
// hargaPerKg: harga per kg yang diinput user — totalHarga (dipakai di semua kalkulasi lain,
// termasuk hppRowsForInvoice) SELALU = beratKg * hargaPerKg, dihitung otomatis begitu salah satu
// dari keduanya diubah (lihat updateAddBuyBerat/updateAddBuyHargaPerKg di paying-voucher-wizard.tsx).
// Optional supaya data lama (sebelum field ini ada, totalHarga diisi langsung tanpa rate) tetap
// valid — totalHarga-nya sendiri tidak berubah/tidak perlu dimigrasikan.
export type AddBuyItem = { id: string; item: string; warna: string; beratKg: number; hargaPerKg?: number; totalHarga: number; remark: string };

export type RollReceipt = {
  netKg: number;
  receivedAt: string;
  codeRoll?: string;
  codeLot?: string;
  /** Ada tidaknya foto bukti berat bersih (item 2/3, migration 0014) -- payload asli TIDAK ada di
   *  sini (sengaja dikeluarkan dari snapshot, lihat material_claim_photos), cuma flag timestamp
   *  buat tahu apakah roll ini punya foto yang bisa diambil lewat getMaterialClaimPhotoAction. */
  claimPhotoAt?: string;
  /** Tahap "Konfirmasi" (item 13, migration 0015) yang menutup tahap timbang di Cutting sebelum
   *  roll bisa dipilih untuk Resting -- lihat availableCodeRollsForColor/weighedUnconfirmedRolls
   *  di lib/mrp/derive.ts. Null lagi kalau roll ini kena claim baru (harus ditimbang ulang). */
  weighConfirmedAt?: string;
  /** Item 13 (feedback batch 2026-09-10, migration 0023): claim FISIK (shading/kotor/dll,
   *  ditemukan vendor saat menghamparkan roll untuk resting) -- BEDA dari claim berat
   *  (weightVariance-based), roll ini bisa tetap DALAM toleransi berat tapi tetap diklaim karena
   *  cacat fisik. Diajukan dari production-cutting-tab.tsx (checkbox + foto + catatan pada roll
   *  yang sudah masuk resting/ProductionBatch), lihat submitCuttingDefectClaimAction. */
  claimDefectNote?: string;
  claimDefectAt?: string;
};

/** Roll yang sudah ditandai FISIK DITERIMA di Good Receive (arrivedAt) — belum tentu sudah
 *  ditimbang (lihat RollReceipt). Ditimbang & dicek toleransi sekarang di halaman Cutting, bukan
 *  di sini lagi — Good Receive tinggal konfirmasi roll sudah datang + tag code roll/lot-nya. */
/** `receivedBy`: nama pelaku Good Receive (migration 0078), hanya dipakai portal vendor. */
export type RollArrival = { arrivedAt: string; codeRoll?: string; codeLot?: string; receivedBy?: string };

export type AddBuyReceipt = { receivedAt: string };

/** Pengaturan PPIC atas satu roll (safety material, migration 0103). `targetMrpId` kosong = ditahan sebagai safety (tidak boleh masuk produksi);
 *  terisi = disematkan ke MRP itu. Roll tanpa pengaturan tetap milik MRP invoicenya. */
export type RollSafety = { targetMrpId?: string; reason?: string; by?: string; at?: string; originCut?: boolean };

/** Arsip/histori 1 siklus klaim selisih berat, dari roll ditimbang di luar toleransi sampai
 *  selesai (auto lewat timbang ulang sesuai toleransi, atau ditutup manual) — lihat migration
 *  0011_material_claim_history.sql. Beda dari status klaim AKTIF di
 *  app/procurement/material-claims/page.tsx (yang diturunkan live dari kolom
 *  raw_material_invoice_rolls) -- tabel ini catatan permanen buat pencatatan, `resolvedAt`
 *  kosong berarti masih terbuka. */
export type MaterialClaimHistory = {
  id: string;
  invoiceId: string;
  poId?: string;
  mrpId?: string;
  supplier?: string;
  vendorProduksi?: string;
  warna: string;
  lengan: Lengan;
  rollIndex: number;
  codeRoll?: string;
  codeLot?: string;
  grossKg: number;
  /** Item 2026-09-10 (bug fix: "Buat PV Pengganti" gagal untuk klaim FISIK, migration 0025) --
   *  `claimedNetKg`/`diffKg`/`pct` cuma berarti untuk klaim BERAT (selisih timbang, `reason`
   *  "BERAT") -- kosong (`undefined`) untuk klaim FISIK (`reason` "FISIK"), yang pakai
   *  `defectNote` sebagai gantinya. Dulu kolom-kolom ini NOT NULL di DB (tabel ini awalnya murni
   *  klaim berat) -- lihat migration 0025. */
  claimedNetKg?: number;
  diffKg?: number;
  pct?: number;
  /** Sama seperti MaterialClaimRow.reason (lib/mrp/derive.ts) -- default "BERAT" untuk baris
   *  lama (dibuat sebelum kolom ini ada di migration 0025). */
  reason: "BERAT" | "FISIK";
  /** Keterangan cacat fisik (padanan diffKg/pct untuk klaim BERAT) -- cuma terisi untuk klaim
   *  `reason === "FISIK"`. */
  defectNote?: string;
  claimedAt: string;
  returNote?: string;
  returRequestedAt?: string;
  returDeliveredNote?: string;
  returDeliveredAt?: string;
  returReceivedAt?: string;
  resolvedAt?: string;
  resolvedNote?: string;
  resolutionKind?: "AUTO_REWEIGH" | "MANUAL" | "RETUR_REORDER";
  resolvedNetKg?: number;
  resolvedCodeRoll?: string;
  /** Sama seperti RollReceipt.claimPhotoAt -- flag ada/tidaknya foto bukti berat bersih yang
   *  disimpan waktu klaim ini diajukan (item 2/3, migration 0014). */
  claimPhotoAt?: string;
  /** Revisi 2026-09-06: terisi kalau `resolutionKind === "RETUR_REORDER"` -- id RawMaterialInvoice
   *  PV pengganti yang dibuat untuk menyelesaikan klaim ini (lihat
   *  createClaimReplacementInvoiceAction, RawMaterialInvoice.sourceClaimId). */
  replacementInvoiceId?: string;
};

/** Revisi 2026-09-06: 1 baris ledger saldo deposit vendor (per SUPPLIER, bukan per PO/invoice) --
 *  CREDIT masuk begitu klaim selisih berat diselesaikan lewat "retur + pesan ulang" dengan nilai
 *  pesanan baru LEBIH KECIL dari nilai yang sudah dibayar di invoice lama untuk roll yang diretur;
 *  DEBIT masuk begitu Finance memilih pakai sebagian/semua saldo saat membayar invoice APA PUN ke
 *  supplier yang sama (lihat applyVendorDepositAction, payment-panel.tsx). Saldo berjalan = SUM
 *  amount CREDIT dikurangi SUM amount DEBIT (lihat vendorDepositBalance di derive.ts) -- SENGAJA
 *  dihitung live dari seluruh baris ini, bukan disimpan sebagai 1 angka running-total terpisah,
 *  supaya tidak ada 2 sumber kebenaran saldo yang bisa selisih. */
export type VendorDepositEntry = {
  id: string;
  supplier: string;
  kind: "CREDIT" | "DEBIT";
  /** Selalu POSITIF -- arah efeknya ke saldo ditentukan oleh `kind`. */
  amount: number;
  /** Diisi untuk CREDIT: claim key asal ("invoiceId|warna|lengan|rollIndex"). */
  sourceClaimId?: string;
  /** Diisi untuk DEBIT: invoice yang pembayarannya memakai sebagian saldo ini. */
  sourceInvoiceId?: string;
  note?: string;
  createdAt: string;
};

/** Deposit Ekspedisi (migration 0100): satu baris ledger saldo deposit per EKSPEDISI. CREDIT = saldo masuk / dikoreksi naik oleh Procurement; DEBIT = saldo keluar,
 *  dikoreksi turun oleh Procurement atau dipakai melunasi invoice ekspedisi (`sourceKey` = kunci invoice itu). Saldo dihitung live dari seluruh baris (`ekspedisiDepositBalance`). */
export type EkspedisiDepositEntry = {
  id: string;
  ekspedisi: string;
  kind: "CREDIT" | "DEBIT";
  /** Selalu POSITIF -- arah efeknya ke saldo ditentukan oleh `kind`. */
  amount: number;
  /** Diisi untuk DEBIT pemakaian: kunci invoice ekspedisi (resi) yang dilunasi dengan deposit ini. */
  sourceKey?: string;
  note?: string;
  createdBy?: string;
  createdAt: string;
};

export type RawMaterialInvoice = {
  id: string;
  poId: string;
  mrpId: string;
  vendorProduksi: string;
  supplier: string;
  colorEntries: ColorEntry[];
  addBuys: AddBuyItem[];
  qtyReady: number;
  diskon: number;
  totalBiaya: number;
  kodeTransaksi: string;
  noInvoiceVendor: string;
  entity: string;
  /** Pilihan faktur pajak PV ini (disalin dari PO, atau dipilih di Payment untuk PO Level 1-2); undefined = belum dipilih. */
  fakturPajak?: boolean;
  status: InvoiceStatus;
  destinationVendor: string;
  bookedAt: string;
  /** Bukti Paying Voucher (PDF) yang diupload Procurement sebelum PV ini bisa diajukan. Isinya (data URI base64)
   *  TIDAK ikut snapshot lagi (revisi 2026-10-08, migration 0066 -- dulu 97% isi snapshot): cuma penanda
   *  `buktiPvAvailable`; PDF-nya diambil saat diklik lewat getInvoiceBuktiPvAction. `buktiPvFileName` cuma buat
   *  tampilan (nama file asli), bukan dipakai logic. */
  buktiPvAvailable?: boolean;
  buktiPvFileName?: string;
  /** Bukti pembayaran (PDF) yang diupload Finance saat/setelah invoice ini dibayar — inilah
   *  bukti yang diserahkan Procurement ke vendor material. Sama seperti buktiPvDataUrl, payload
   *  data URI-nya SENGAJA tidak ikut snapshot (lihat migration 0017 + getInvoicePaymentProofAction)
   *  supaya tidak membengkakkan getFlowSnapshot() yang di-refetch tiap user tiap aksi — di sini
   *  cuma flag `bukti_bayar_at` yang ikut. */
  buktiBayarAt?: string;
  buktiBayarFileName?: string;
  /** Nama file dokumen pendukung pembayaran (mis. nota sementara) -- isinya diambil on-demand (migration 0070). */
  supportFileName?: string;
  /** Revisi 2026-09-06: terisi kalau invoice ini adalah PV PENGGANTI hasil klaim selisih berat
   *  yang diselesaikan lewat "retur + pesan ulang" (lihat createClaimReplacementInvoiceAction &
   *  MaterialClaimHistory.replacementInvoiceId) -- nilainya claim key asal ("invoiceId|warna|
   *  lengan|rollIndex", format sama seperti materialClaimsList). Dipakai untuk: (1) exclude dari
   *  demand planning MRP (kebutuhan roll/pcs-nya sudah terhitung di invoice ASLI yang diretur,
   *  ini cuma re-sourcing bukan demand baru), (2) badge "Reorder klaim" di UI supaya invoice ini
   *  kelihatan beda dari invoice biasa. TIDAK ada hubungannya dengan saldo deposit (VendorDepositEntry)
   *  -- itu ledger fungible terpisah per supplier, tidak terikat ke invoice pengganti manapun.
   */
  sourceClaimId?: string;
  paidAt?: string;
  /** Migration 0089: invoice ini dimajukan Sysadmin ke DELIVERY SEBELUM dibayar ("terima lebih awal", bahan sudah ada di vendor).
   *  Belum dibayar selama `earlyRelease` && !paidAt; status invoice tidak lagi menunjukkan itu, jadi pakai `invoiceAwaitingPayment`. */
  earlyRelease?: boolean;
  /** Migration 0082: PIC Finance yang memproses pembayaran. */
  paidBy?: string;
  /** Penanda Finance "transaksi sudah dibuat" (migration 0071) -- status invoice tidak berubah. */
  txnCreatedAt?: string;
  txnCreatedBy?: string;
  deliveredAt?: string;
  receivedAt?: string;
  productionStart?: string;
  productionEnd?: string;
  rollReceipts: Record<string, (RollReceipt | null)[]>;
  /** Sejajar index dengan colorEntries[].rolls / rollReceipts — null berarti roll itu belum
   *  ditandai diterima di Good Receive. Diisi oleh markRollArrivedAction. */
  rollArrivals: Record<string, (RollArrival | null)[]>;
  /** Sejajar dengan rolls per "warna|lengan"; hanya ada kalau invoice ini punya roll yang diatur PPIC (safety material). */
  rollSafety?: Record<string, (RollSafety | null)[]>;
  addBuyReceipts: Record<string, AddBuyReceipt>;
};

export type NotificationAudience = "ppic" | "procurement" | "finance" | "scm" | "gm" | "produksi" | "warehouse" | "sysadmin" | "vendorMaklon" | "vendorSupplier" | "admin";

export type Notification = {
  id: string;
  text: string;
  time: string;
  audience: NotificationAudience[];
  vendorId?: string;
  read: boolean;
};

export type MaklonInvoiceStatus = "SUBMITTED" | "APPROVED" | "PAID";

export type MaklonInvoice = {
  id: string;
  maklonPoId: string;
  mrpId: string;
  vendorProduksi: string;
  baseFee: number;
  penalty: number;
  bonus: number;
  retentionPct: number;
  netAmount: number;
  entity: string;
  status: MaklonInvoiceStatus;
  note: string;
  submittedAt: string;
  approvedAt?: string;
  paidAt?: string;
};

/** Hasil tambahan dari sisa kain saat Input Hasil Cutting (migration 0084): baju lain (lengan/usia/size apa pun) dari kain roll yang
 *  masih bersisa setelah target tercapai. `resultId` terisi begitu SAH dan tercatat sebagai Finish Good (tanpa target). */
export type CuttingExtra = { lengan: Lengan; usia: Usia; size: string; qty: number };
/** `qty` = hasil cutting size tambahan itu; `fgQty` = Finish Good yang sudah diinput (kosong = 0); `resultId` = catatan Finish Good-nya. */
export type CuttingExtraStored = CuttingExtra & { fgQty?: number; resultId?: string };

export type ProductionBatch = {
  id: string;
  mrpId: string;
  vendorProduksi: string;
  aduanRowId: string;
  kode: string;
  warna: string;
  lengan: Lengan;
  qtyRoll: number;
  gramasi: number;
  restingAt: string;
  cuttingAt?: string;
  createdAt: string;
  codeRoll?: string;
  /** Revisi 2026-09-19 (migration 0048): isian "Setting" kain per roll (mis. lebar / heat setting),
   *  diisi vendor di list roll sebelum Resting. Opsional. */
  setting?: string;
  /** Revisi 2026-10-04 (migration 0062): sisa kain roll ini yang dialihkan ke size LEBIH KECIL saat
   *  Input Hasil Cutting (mis. target L 100 -> 99 L + 1 M => [{from:"L",to:"M",qty:1}]). HANYA penanda --
   *  qty resminya tetap di `sizeQty`. Kosong = tidak ada alih size. */
  sizeShifts?: { from: string; to: string; qty: number }[];
  /** Migration 0084: hasil tambahan dari sisa kain roll ini (kosong = tidak ada). Tanpa `resultId` = masih menunggu persetujuan akun utama. */
  extraResults?: CuttingExtraStored[];
  /** Hasil aduan AKTUAL (qty per size) dari roll ini, dicatat vendor saat "Update ke Cutting" —
   *  kosong kalau belum diisi (batch lama sebelum fitur ini ada, atau memang belum diinput).
   *  Dipakai untuk target/yield per roll (lihat productionYieldAlertsList di derive.ts), BUKAN
   *  estimasi rasio seperti targetSizesForGroup. */
  sizeQty?: Record<string, number>;
  /** Revisi 2026-09-07 (HPP per roll, migration 0020): hasil Finish Good AKTUAL per size untuk
   *  roll ini SENDIRI — beda dari `sizeQty` di atas (itu TARGET hasil cutting). Diisi vendor lewat
   *  "Tutup Roll" (closeProductionBatchAction), yang JUGA dual-write 1 ProductionResult kind FG
   *  (groupKey warna+lengan, note "Roll {codeRoll}") supaya semua alur lama (Reject/Rework, badge,
   *  Selesai Produksi tahap 1/2, Pengiriman Rework) tetap jalan tanpa berubah — lihat plan HPP per
   *  roll. Kosong = roll ini belum ditutup. */
  fgSizeQty?: Record<string, number>;
  /** Revisi 2026-09-07: roll ini sudah "Tutup Roll" — FG-nya final & siap masuk Pengiriman (per
   *  roll, lihat DeliveryKoli.sourceBatchIds), tidak bisa diedit lagi lewat form Finish Good. */
  closedAt?: string;
  /** Migration 0078: nama pelaku tiap tahap roll (resting, input cutting, FG terakhir disimpan, tutup roll). Hanya dipakai portal vendor. */
  restingBy?: string;
  cuttingBy?: string;
  fgBy?: string;
  closedBy?: string;
  /** Migration 0068 (OPSIONAL per vendor): persetujuan akun utama atas hasil cutting yang kurang dari target,
   *  kalau diinput anggota tim. Kosong = tidak ada persetujuan (alur biasa). PENDING mengunci Finish Good roll ini;
   *  REJECTED = hasil cutting sudah dikosongkan lagi dan `note` berisi alasan penolakan. */
  cuttingApproval?: { status: "PENDING" | "APPROVED" | "REJECTED"; submittedBy?: string; submittedAt?: string; decidedBy?: string; decidedAt?: string; note?: string };
};

/** Catatan resolusi alert yield (<99%) per roll — dilempar ke portal internal Produksi, bukan ke
 *  Procurement (beda dari material claim). Ada = alert ini sudah ditindaklanjuti/di-approve. */
export type ProductionYieldResolution = { note: string; resolvedAt: string };

/** "WASTE" = reject yang dibuang jadi sisa/majun/kain perca — TIDAK bisa dirework jadi baju lagi
 *  (beda dari reject yang masih di-rework ke FG). Dicatat lewat wasteRejectSizeAction, mirror
 *  reworkRejectSizeAction tapi tanpa lengan/size tujuan (hasilnya bukan garmen). */
export type ProductionResultKind = "FG" | "REJECT" | "WASTE";
export type Usia = "KIDS" | "DEWASA";

export type ProductionResult = {
  id: string;
  groupKey: string;
  mrpId: string;
  vendorProduksi: string;
  poId: string;
  warna: string;
  lengan: Lengan;
  kind: ProductionResultKind;
  sizeQty: Record<string, number>;
  recordedAt: string;
  note?: string;
  usia?: Usia;
};

// Item 20 (feedback batch 2026-09-04): Reject bukan barang yang bisa dikirim -- cuma catatan
// historis per PO/MRP. ShippableKind sekarang cuma yang BENAR-BENAR boleh ditambahkan ke koli baru
// (lihat PRODUCT_KIND_OPTIONS di app/vendor-maklon/pengiriman/page.tsx). DeliveryItemKind tetap
// mengizinkan "REJECT" supaya koli LAMA yang sudah terlanjur berisi baris Reject (dari sebelum
// perubahan ini) masih typecheck & tampil normal -- tidak ada migrasi/penghapusan data historis.
// Revisi 2026-10-23 (owner): REJECT kembali boleh dikirim, TAPI hanya sisa reject warna·lengan yang remark-nya sudah dikonfirmasi
// di tab Reject & Rework (lihat availableRejectToShip). Reject yang dikirim tidak ditagihkan, tidak ikut HPP/ongkir, dan tidak
// dikirim ke WMS (lihat isBillableKoliItem di derive.ts + migration 0074).
export type ShippableKind = "FG" | "REWORK" | "REJECT";
export type DeliveryItemKind = ShippableKind | "REJECT";

export type DeliveryKoliItem = {
  warna: string;
  lengan: Lengan;
  size: string;
  qty: number;
  kind: DeliveryItemKind;
  usia?: Usia;
  /** Item 2026-09-10 (feedback: "input per size ... qty di roll yang telah ditentukan akan
   *  berkurang"): ProductionBatch (roll) asal item FG ini, di granularitas SIZE yang sama dengan
   *  `qty` -- BEDA dari `DeliveryKoli.sourceBatchIds` lama (level-koli, whole-roll) -- ini yang
   *  memungkinkan 1 roll nyebar ke banyak koli (tiap item independen menyimpan roll asalnya
   *  sendiri, migration 0024). Kosong untuk Rework/item non-roll, atau koli lama (sebelum
   *  migration 0024) yang masih pakai `sourceBatchIds` level-koli. */
  sourceBatchId?: string;
};

export type DeliveryKoli = {
  id: string;
  mrpId: string;
  vendorProduksi: string;
  ekspedisi: string;
  noKoli: string;
  items: DeliveryKoliItem[];
  beratKoli?: number;
  /** Migration 0078: nama pelaku (akun utama/anggota tim vendor) -- dibuat, dan diset ekspedisi & resi. Hanya dipakai portal vendor. */
  createdBy?: string;
  shippedBy?: string;
  deliveredAt?: string;
  createdAt: string;
  /** LEGACY (migration 0020, sebelum roll boleh dikirim sebagian) -- id ProductionBatch (roll)
   *  yang mengisi koli ini, level-KOLI (whole-roll). Koli BARU (sejak migration 0024) tidak lagi
   *  menulis ke sini -- tracing sekarang per-item lewat `DeliveryKoliItem.sourceBatchId`, yang bisa
   *  merepresentasikan roll yang dikirim SEBAGIAN. Field ini TETAP dibaca sebagai fallback untuk
   *  koli lama yang datanya cuma ada di sini. */
  sourceBatchIds?: string[];
  /** Item 2026-09-10 (feedback: "Saat pilih ekspedisi juga nanti akan ada input gambar lampiran
   *  (note dari ekspedisi)"): keterangan WAJIB diisi bareng `ekspedisi` (satu aksi atomik, lihat
   *  setKoliEkspedisiResiGroupAction sejak migration 0026 -- dulu setKoliEkspedisiAction, sudah
   *  dihapus) -- byte foto lampirannya sendiri TIDAK ikut sini (lihat
   *  delivery_koli_ekspedisi_photos, migration 0024, pola sama material_claim_photos), cuma flag
   *  `ekspedisiNoteAt` yang menandakan ada/tidaknya. Sejak migration 0026, No Resi TIDAK lagi
   *  digabung di sini -- lihat `noResi` terpisah di bawah. */
  ekspedisiNote?: string;
  ekspedisiNoteAt?: string;
  /** Item 2026-09-11 (feedback: "Checkbox Koli yang mau dikirim (disamakan ekspedisinya - jadi
   *  satu resi)", migration 0026) -- menyatukan >=1 koli yang dikirim bareng lewat SATU aksi "Set
   *  Ekspedisi & Resi" (lihat setKoliEkspedisiResiGroupAction). SETIAP koli (termasuk yang dikirim
   *  sendirian) SELALU dapat resiGroupId begitu ekspedisinya di-set -- "grup isi 1" adalah kasus
   *  NORMAL (bukan jalur khusus terpisah) di semua perhitungan yang baca field ini, lihat
   *  koliOngkirShare (lib/mrp/derive.ts). Kosong untuk koli LAMA (sebelum migration 0026). */
  resiGroupId?: string;
  /** Nomor resi/tracking dari ekspedisi -- dulu tergabung bebas di `ekspedisiNote` (migration
   *  0024), sekarang field tersendiri (migration 0026). */
  noResi?: string;
  /** Menandai grup resi ini (semua koli dgn resiGroupId yang sama) SUDAH pernah dibuatkan invoice
   *  vendor lewat "Submit Invoice" (lihat submitResiGroupInvoiceAction) -- mencegah submit dobel. */
  resiInvoicedAt?: string;
  /** Migration 0041 -- ditulis OTOMATIS oleh integrasi WMS (fungsi Supabase wms_integration_event,
   *  bukan kode app ini) begitu WMS mengonfirmasi semua koli resi ini sudah diterima fisik di
   *  gudang WMS. MURNI status informasional untuk portal Warehouse -- TIDAK memengaruhi gate
   *  warehouseReceivableGroups/"Bongkar Koli" manapun (itu tetap terpisah, tetap manual, tetap
   *  mensyaratkan invoice vendor lunas seperti sebelumnya). */
  wmsReceivedAt?: string;
  /** Migration 0094 -- Good Receive Warehouse (owner 2026-12-02): koli sudah dikonfirmasi tiba di Warehouse (tanggal tiba). Terpisah dari "Bongkar Koli"
   *  (`WarehouseReceipt`): Bongkar hanya boleh sesudah semua koli resi Good Receive, dan status "GR DC" di Tracking Item mengikuti Good Receive. Resi yang
   *  dibongkar sebelum langkah ini ada dianggap Good Receive pada tanggal bongkarnya (lib/mrp/koliGr.ts). */
  grAt?: string;
  grBy?: string;
  grNote?: string;
  /** Migration 0088 -- Invoice Ekspedisi (validasi biaya ekspedisi aktual per resi oleh Procurement, lalu dibayar Finance). Nilainya IDENTIK di
   *  semua koli satu grup resi. Kosong = belum divalidasi: ongkir HPP memakai tarif per kg Master Data. Tidak dikirim ke browser vendor. */
  ekspedisiInvoice?: EkspedisiInvoice;
};

/** Status Invoice Ekspedisi: DRAFT = tersimpan/divalidasi Procurement (HPP sudah memakai biayanya), SUBMITTED = diajukan ke Finance, PAID = lunas. */
export type EkspedisiInvoiceStatus = "DRAFT" | "SUBMITTED" | "PAID";

/** Satu pengiriman operan (resi kedua dst.) pada Invoice Ekspedisi. */
export type EkspedisiOperan = {
  noResi: string;
  /** Ekspedisi yang membawa pengiriman operan ini (bebas, boleh kosong). */
  ekspedisi?: string;
  /** Biaya pengiriman operan ini (Rp). */
  biaya: number;
  noNota?: string;
};

/** Satu baris "PO Material ditutup" oleh Procurement (migration 0101): sisa roll satu warna × lengan ditutup, atau dialihkan ke supplier lain (`newSupplier`).
 *  Baris sebelum migration diisi dari notifikasi, tanpa `closedAt` / `closedBy`. */
export type MaterialPoClosure = {
  id: string;
  materialPoId: string;
  mrpId?: string;
  vendorProduksi?: string;
  supplier?: string;
  warna: string;
  lengan: Lengan;
  rolls: number;
  pcs?: number;
  reason?: string;
  newSupplier?: string;
  closedBy?: string;
  closedAt?: string;
  /** Terisi kalau penutupan ini dibatalkan (migration 0102): rollnya sudah dikembalikan ke PO Material. */
  reopenedAt?: string;
  reopenedBy?: string;
  /** True kalau potongan rasio (aduan pola) penutupan ini sudah diterapkan (migration 0104). */
  aduanAdjusted?: boolean;
};

export type EkspedisiInvoice = {
  status: EkspedisiInvoiceStatus;
  /** Terisi kalau invoice ini MENGGABUNGKAN lebih dari satu pengiriman (grup resi) vendor yang bernomor resi sama (satu resi fisik yang dicatat vendor beberapa kali).
   *  Nilainya kunci utama invoice (dipakai file nota/bukti dan semua aksi) dan IDENTIK di semua koli yang tercakup; biaya dibagi ke semua koli itu menurut berat.
   *  Kosong = invoice satu grup resi (kuncinya `resiGroupId ?? id koli`). */
  groupKey?: string;
  /** No resi setelah disesuaikan Procurement (sama dengan `DeliveryKoli.noResi` setelah disimpan). */
  noResi: string;
  /** No resi yang diisi vendor, hanya terisi kalau Procurement mengubahnya. */
  noResiAsli?: string;
  /** TOTAL biaya aktual resi ini (Rp), dari nota ekspedisi. Dipakai sebagai ongkir HPP resi ini. Kalau ada pengiriman operan (`operan`), ini = `biayaUtama` + jumlah biaya
   *  semua operan, jadi HPP, Finance, dan gerbang WOS tetap membaca satu angka ini tanpa perubahan. */
  biaya: number;
  /** Biaya pengiriman PERTAMA (resi dari vendor) saja; hanya terisi kalau ada `operan`. */
  biayaUtama?: number;
  /** Pengiriman operan (owner 2026-11-10): barang dioper ke ekspedisi lain sehingga terbit resi kedua (dst.). Vendor hanya mengunggah resi pertama; Procurement menambahkan
   *  resi operan di sini dan ongkirnya DIJUMLAHKAN ke `biaya`. Lampiran/nota resi operan diunggah bersama nota ekspedisi (satu daftar file). */
  operan?: EkspedisiOperan[];
  /** Tarif per kg Master Data saat disimpan (info pembanding saja, tidak dipakai menghitung). */
  tarifMasterPerKg?: number;
  /** Berat total resi (kg) saat disimpan. */
  beratResi?: number;
  noNota?: string;
  catatan?: string;
  /** Jumlah file nota ekspedisi dan bukti bayar yang sudah diunggah (penanda murah; filenya ada di attachment_files). */
  notaCount?: number;
  buktiCount?: number;
  savedBy?: string;
  savedAt?: string;
  submittedBy?: string;
  submittedAt?: string;
  paidBy?: string;
  paidAt?: string;
  /** Bagian biaya yang dilunasi dengan saldo Deposit Ekspedisi (migration 0100). Sisanya (`biaya` dikurangi ini) dibayar Finance langsung. Kosong = tidak pakai deposit. */
  depositUsed?: number;
  /** "DEPOSIT" = lunas seluruhnya lewat pemotongan deposit oleh Procurement (tanpa pembayaran Finance dan tanpa bukti bayar). Kosong = dibayar Finance. */
  paidVia?: "DEPOSIT";
};

/** Spec Portal Warehouse (migration 0031) — 1 baris item hasil "Bongkar Koli" Warehouse, level
 *  (warna, lengan, size, kind), dijumlahkan dari `DeliveryKoliItem` seluruh koli dalam 1 resi
 *  group (lihat warehouseReceivableGroups, lib/mrp/derive.ts). `hppPerItem` adalah SNAPSHOT (nilai
 *  HPP live saat dibongkar, disimpan — TIDAK dihitung ulang lagi sesudahnya) — lihat catatan
 *  "Snapshot vs live" di spec. `sourceBatchId` diisi kalau item ini bisa ditelusuri ke SATU roll
 *  spesifik (sama syarat kosongnya dengan `DeliveryKoliItem.sourceBatchId`). */
export type WarehouseReceiptItem = {
  warna: string;
  lengan: Lengan;
  size: string;
  kind: DeliveryItemKind;
  qty: number;
  hppPerItem: number;
  deliveryKoliId?: string;
  sourceBatchId?: string;
};

/** Spec Portal Warehouse (migration 0031) — SATU penerimaan gudang = SATU resi group, dibongkar
 *  UTUH sekaligus (Q5 final, tidak ada bongkar sebagian/koreksi qty). `vendorInvoiceId` diisi kalau
 *  seluruh item dalam resi ini bisa ditelusuri ke tepat 1 invoice (umumnya begitu) — kosong kalau
 *  gabungan >1 invoice (masih valid, cuma tidak ada 1 nomor invoice representatif tunggal). */
export type WarehouseReceipt = {
  id: string;
  resiGroupId: string;
  mrpId: string;
  vendorProduksi: string;
  vendorInvoiceId?: string;
  receivedAt: string;
  note?: string;
  createdAt: string;
  koliIds: string[];
  items: WarehouseReceiptItem[];
};

export type VendorInvoiceLine = { mrpId: string; warna: string; lengan: Lengan; usia?: Usia; qty: number; ratePerPc: number; amount: number };

export type VendorInvoiceStatus = "SUBMITTED" | "REVISION" | "APPROVED" | "PAID";

// TIDAK_ADA = catatan eksplisit "tidak ada sanksi/reward" (mis. vendor kirim tepat waktu) —
// amount-nya selalu 0 dan sengaja TIDAK ikut kena filter "DENDA"/"REWARD" manapun (lihat
// vendorInvoiceAdjustmentTotal di lib/mrp/derive.ts), jadi murni jejak audit, tidak memengaruhi
// perhitungan tagihan.
// TEMUAN_REJECT (migration 0095) = potongan karena temuan reject; memotong tagihan seperti DENDA, nominal boleh 0 (hanya mencatat temuan dan bukti).
export type VendorInvoiceAdjustmentKind = "DENDA" | "REWARD" | "TIDAK_ADA" | "TEMUAN_REJECT";

/** `imageCount` / `videoCount`: jumlah file bukti (penanda murah, migration 0095); filenya baru diambil saat "Lihat bukti" diklik. */
export type VendorInvoiceAdjustment = { id: string; kind: VendorInvoiceAdjustmentKind; label: string; amount: number; note?: string; addedAt: string; imageCount?: number; videoCount?: number; mrpId?: string };

/** Migration 0096: pembayaran per MRP untuk invoice vendor yang berisi lebih dari satu MRP (satu baris per MRP). Rincian turunannya di lib/mrp/vendorInvoiceParts.ts. */
export type VendorInvoiceMrpPayment = {
  mrpId: string;
  dueDate?: string;
  txnCreatedAt?: string;
  txnCreatedBy?: string;
  paidAt?: string;
  paidBy?: string;
  buktiBayarAt?: string;
  buktiBayarFileName?: string;
};

/** Proposal Pembayaran (migration 0082) yang dibuat Procurement untuk invoice vendor produksi. Disimpan sebagai jsonb di
 *  vendor_invoices.proposal; satu proposal boleh menaungi beberapa invoice vendor yang sama (isi disalin, dibedakan `no`). */
export type PaymentProposal = {
  no: string;
  /** YYYY-MM-DD */
  date: string;
  location: string;
  /** Nama kegiatan, mis. "Pembayaran Tagihan Produksi Vendor ARTHA PO ARTMM ...". */
  activity: string;
  /** Rekening tujuan apa adanya, mis. "Bank Central Asia (BCA) : 3791573970 Bayu Pamungkas". */
  rekTujuan: string;
  tagihan: number;
  dpPercent: number;
  dpAmount: number;
  sisa: number;
  /** YYYY-MM-DD */
  startDate: string;
  createdBy?: string;
  createdAt?: string;
};

export type VendorInvoice = {
  id: string;
  vendorProduksi: string;
  lines: VendorInvoiceLine[];
  totalTagihan: number;
  /** Sama dengan totalTagihan — dipertahankan sebagai field terpisah (bukan dihapus) karena
   *  vendorInvoiceFinalAmount/vendorInvoiceTotalPaid di lib/mrp/derive.ts sudah dibangun di atas
   *  field ini untuk hitungan denda/reward; retensi sudah TIDAK ADA lagi (hasil keputusan bisnis
   *  terbaru — pembayaran sekarang cuma sekali lunas penuh, lihat payVendorInvoice). */
  netTagihan: number;
  adjustments: VendorInvoiceAdjustment[];
  status: VendorInvoiceStatus;
  note?: string;
  submittedAt: string;
  /** Migration 0078: nama pelaku yang mengajukan invoice (hanya portal vendor). */
  submittedBy?: string;
  approvedAt?: string;
  paidAt?: string;
  dueDate?: string;
  /** Total ongkos kirim untuk invoice ini, dari invoice ekspedisi — dipakai untuk menghitung
   *  ongkir per pc di laporan HPP. Diisi manual (belum ada sumber data ekspedisi terstruktur). */
  ongkirTotal?: number;
  /** Bukti pembayaran dari Finance (migration 0075) -- hanya penanda; file-nya diambil on-demand
   *  lewat getVendorInvoicePaymentProofAction supaya tidak ikut snapshot. */
  buktiBayarAt?: string;
  buktiBayarFileName?: string;
  /** Migration 0082: Proposal Pembayaran yang menaungi invoice ini (kosong = belum ada proposal). */
  proposal?: PaymentProposal;
  /** Migration 0082: PIC Finance yang memproses pembayaran (akun sub-user atau akun utama). */
  paidBy?: string;
  /** Migration 0083: PIC Procurement yang menyetujui invoice (akun sub-user atau akun utama). */
  approvedBy?: string;
  /** Migration 0091: penanda Finance "transaksi sudah dibuat" (sudah transfer) -- status invoice tidak berubah; pola sama RawMaterialInvoice.txnCreatedAt. */
  txnCreatedAt?: string;
  txnCreatedBy?: string;
  /** Migration 0096: hanya terisi untuk invoice multi-MRP yang sudah punya data bayar per MRP. */
  mrpPayments?: VendorInvoiceMrpPayment[];
};

export type ProductionGroupMeta = {
  groupKey: string;
  mrpId: string;
  vendorProduksi: string;
  warna: string;
  lengan: Lengan;
  /** Tahap 1: "Selesai Produksi" diklik di tab FINISH GOOD -- reject dihitung otomatis di titik
   *  ini (cutting dikurangi Finish Good), tapi Rework/Buang ke Sisa TETAP boleh jalan sesudahnya
   *  (dikunci oleh `doneAt`, bukan field ini). Beda dari `doneAt` (tahap 2, final produksi) --
   *  lihat catatan lengkap di markProductionGroupDoneAction/confirmFgDoneAction. */
  fgConfirmedAt?: string;
  /** Tahap 2: "Selesai Produksi" diklik di tab FINAL PRODUKSI -- KUNCI FINAL grup ini (Finish
   *  Good/Reject/Rework/Waste tidak bisa berubah lagi setelah ini) & sumber status
   *  tepat-waktu/telat lewat productionStatusFromDates. Butuh `fgConfirmedAt` sudah terisi duluan.
   *  "Close PO" (item 21, closeProductionPoAction) mengisi ini secara massal untuk semua
   *  warna/lengan satu PO Produksi sekaligus.
   *  PENTING (item 22, direvisi dari desain awal sesi ini): `doneAt` BUKAN LAGI gate Pengiriman --
   *  FG sudah boleh dikirim begitu `fgConfirmedAt` (tahap 1) terisi, karena reject sudah dihitung
   *  final di titik itu juga. Yang tetap memblokir Pengiriman cuma Close PO (`MaklonPO.closedAt`),
   *  bukan `doneAt` per grup -- lihat availableFgToShip di lib/mrp/derive.ts. */
  doneAt?: string;
  remarkSisaReject?: string;
  /** Klasifikasi reject (migration 0087): reject MATERIAL (cacat bahan) dan reject PRODUKSI / PROSES, dalam pcs, dari vendor. Jumlahnya harus sama dengan
   *  total reject warna·lengan ini (selisih target dan Finish Good). Kosong = belum diklasifikasi. */
  rejectMaterialQty?: number;
  rejectProsesQty?: number;
};
