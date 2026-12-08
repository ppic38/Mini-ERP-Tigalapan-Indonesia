/** Matriks Approval Purchase Order (owner 2026-09-26, dokumen "5.2 Approval Matrix PO") -- logika MURNI
 *  (tanpa I/O) yang dipakai bersama server (lib/mrp/actions.ts) dan layar (portal Procurement/Finance/
 *  SCM/General Manager). Berlaku untuk PO Material & PO Produksi, MENGGANTIKAN approval Finance tunggal:
 *
 *   Level 1  Rp 0 – 2 jt           Procurement Staff                    SLA 1 hari
 *   Level 2  > 2 jt – 50 jt        SCM (portal SCM)                     SLA 1 hari   (revisi 2026-10-14: dulu "Asisten Manager Procurement")
 *   Level 3  > 50 jt – 200 jt      FAT Manager (Finance) + SCM Manager  SLA 2 hari
 *   Level 4  > 200 jt              General Manager / Board of Director  SLA 2 hari
 *
 *  Approval BERLAPIS BERURUTAN: PO level N harus lewat langkah 1..N. Langkah 1 = pengajuan oleh
 *  Procurement ("Kirim PO ke Finance") -> otomatis dianggap setuju. Langkah 3 butuh DUA persetujuan
 *  (Finance dan SCM, urutan bebas). Satu login per modul (bukan per jabatan): Level 1 vs 2 dibedakan
 *  lewat LANGKAH-nya (2 klik terpisah di portal Procurement), bukan lewat orangnya. Ditolak di level
 *  manapun -> PO kembali ke Procurement, diajukan ulang dari awal. PO lama (approval_level kosong)
 *  tetap memakai alur lama: 1 approval Finance. */

export type ApprovalRole = "procurement" | "finance" | "scm" | "gm";

export type PoApprovalEntry = {
  step: number;
  role: ApprovalRole;
  action: "APPROVED" | "REJECTED";
  at: string;
  note?: string;
  /** Nama orang yang klik (migration 0060, owner 2026-09-29: "biar tau siapa PIC-nya") -- label
   *  modul (mis. "Procurement") kalau login lewat akun utama, atau nama anggota tim kalau login
   *  lewat akun sub-user. Opsional -- entri lama (sebelum revisi ini) tidak punya field ini sama
   *  sekali, jsonb jadi tidak perlu migrasi data. */
  actorName?: string;
  /** Estimasi HPP yang DIKUNCI saat PO Material diajukan (owner 2026-11-27, lib/mrp/poHppEstimate.ts). Hanya di entri pengajuan
   *  (langkah 1). Opsional: entri lama tidak punya; tersimpan di kolom jsonb approval_log yang sudah ada, tanpa kolom baru. */
  hpp?: FrozenHppLine[];
};

/** Satu baris estimasi HPP terkunci (warna x lengan PO itu). Nama field dipendekkan supaya data yang dimuat tetap kecil.
 *  b bahan, r rib/kerah/manset, d diskon, m maklon, mr maklon per pcs, o ongkir, j nilai jual (Rp, dibulatkan). */
export type FrozenHppLine = {
  w: string;
  l: "PENDEK" | "PANJANG";
  s: string;
  /** 1 = supplier asumsi (supplier terakhir warna itu). */
  sa?: 1;
  seg: "Dewasa" | "Kids" | "Tunik";
  roll: number;
  pcs: number;
  b: number;
  r: number;
  d: number;
  m: number;
  mr: number;
  o: number;
  j: number;
  nt?: number;
  kt?: 1;
  /** 1 = harga kain memakai harga KNITTO (warna belum punya harga di supplier itu). */
  kk?: 1;
  /** Warna dasar yang harga kainnya dipakai (warna belum punya harga kain). */
  kw?: string;
  /** Warna dasar yang harga jualnya dipakai (warna belum punya harga jual). */
  jw?: string;
};

export const APPROVAL_LEVEL_TABLE = [
  { level: 1, max: 2_000_000, label: "Level 1", approver: "Procurement Staff", slaDays: 1, keterangan: "Pembelian rutin nilai kecil" },
  { level: 2, max: 50_000_000, label: "Level 2", approver: "Asisten Manager (SCM)", slaDays: 1, keterangan: "Memerlukan review harga & vendor" },
  { level: 3, max: 200_000_000, label: "Level 3", approver: "SCM Manager, lalu FAT Manager", slaDays: 2, keterangan: "Memerlukan validasi anggaran FAT" },
  { level: 4, max: Infinity, label: "Level 4", approver: "General Manager / Board of Director", slaDays: 2, keterangan: "Nilai besar, kontrak jangka panjang, atau capex" },
] as const;

/** Level yang dibutuhkan untuk nilai PO tertentu (batas atas inklusif: tepat Rp 2.000.000 = Level 1). */
export function approvalLevelForAmount(amount: number): 1 | 2 | 3 | 4 {
  const a = Number.isFinite(amount) ? Math.max(0, amount) : 0;
  if (a <= 2_000_000) return 1;
  if (a <= 50_000_000) return 2;
  if (a <= 200_000_000) return 3;
  return 4;
}

/** Siapa (portal mana) yang harus menyetujui tiap langkah. Revisi 2026-10-14 (owner: tidak ada akun "Asisten Manager",
 *  Level 2 diganti SCM): langkah 2 disetujui portal SCM, bukan Procurement. */
export const APPROVAL_STEP_ROLES: Record<number, ApprovalRole[]> = {
  1: ["procurement"],
  2: ["scm"],
  3: ["scm", "finance"],
  4: ["gm"],
};

/** Langkah penyetuju (setelah pengajuan) untuk satu level. Revisi 2026-12-05 (owner): Level 3 dan 4 TIDAK melewati Asisten Manager
 *  SCM (langkah 2), langsung SCM Manager. `riwayat` = log siklus berjalan: PO yang sudah terlanjur punya entri langkah 2 tetap
 *  menampilkannya di bagan dan cetakan. Untuk menentukan giliran, panggil TANPA riwayat. */
export function approvalStepsFor(level: number, riwayat: { step: number }[] = []): number[] {
  const steps: number[] = [];
  for (let s = 2; s <= level; s++) {
    if (s === 2 && level >= 3 && !riwayat.some((e) => e.step === 2)) continue;
    steps.push(s);
  }
  return steps;
}

/** Langkah yang peran-perannya menyetujui BERURUTAN sesuai urutan di APPROVAL_STEP_ROLES (revisi 2026-10-28, owner: di Level 3
 *  SCM Manager menyetujui dulu, baru masuk antrean FAT). Langkah lain (tidak terdaftar) tidak berurutan. */
const APPROVAL_STEP_SEQUENTIAL: Record<number, boolean> = { 3: true };

/** Jabatan di portal SCM (revisi 2026-10-28, owner): akun SCM bernama dibedakan per username -- scm02 = Asisten Manager (Level 2),
 *  scm01 = SCM Manager (Level 3). Akun utama SCM (tanpa username) tidak bisa menyetujui PO. */
export type ScmPosition = "asisten" | "manager";
const SCM_POSITION_BY_USERNAME: Record<string, ScmPosition> = { scm02: "asisten", scm01: "manager" };
export const SCM_POSITION_LABEL: Record<ScmPosition, string> = { asisten: "Asisten Manager SCM", manager: "SCM Manager" };
/** Jabatan SCM yang berhak menyetujui tiap langkah. */
export const SCM_POSITION_FOR_STEP: Record<number, ScmPosition> = { 2: "asisten", 3: "manager" };

export function scmPositionOf(username?: string | null): ScmPosition | null {
  return username ? SCM_POSITION_BY_USERNAME[username.trim().toLowerCase()] ?? null : null;
}

/** Approval MRP (menu SCM > Approval MRP) hanya untuk Asisten Manager SCM / scm02 (revisi 2026-10-29, owner). */
export function scmMayApproveMrp(username: string | null | undefined): boolean {
  return scmPositionOf(username) === "asisten";
}

/** Boleh tidaknya akun SCM (berdasarkan username-nya) bertindak di langkah `step`. */
export function scmMayActAtStep(username: string | null | undefined, step: number | null): boolean {
  if (step == null) return false;
  const need = SCM_POSITION_FOR_STEP[step];
  return !!need && scmPositionOf(username) === need;
}

/** Persetujuan langkah 2 yang SUDAH tercatat oleh Procurement (sebelum Level 2 dipindah ke SCM) tetap dianggap sah, supaya PO
 *  yang sudah melewati Level 2 tidak mundur lagi ke antrean SCM. */
const APPROVAL_STEP_LEGACY_ROLES: Record<number, ApprovalRole[]> = { 2: ["procurement"] };

export const APPROVAL_STEP_LABEL: Record<number, string> = {
  1: "Level 1 · Procurement Staff",
  2: "Level 2 · Asisten Manager SCM",
  3: "Level 3 · SCM Manager, lalu FAT Manager",
  4: "Level 4 · General Manager",
};

export const APPROVAL_ROLE_LABEL: Record<ApprovalRole, string> = {
  procurement: "Procurement",
  finance: "Finance (FAT Manager)",
  scm: "SCM (SCM Manager)",
  gm: "General Manager",
};

export const APPROVAL_STEP_SLA_DAYS: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 2 };

export type PoApprovalSubject = {
  approved: boolean;
  approvalLevel?: number | null;
  approvalLog?: PoApprovalEntry[] | null;
  approvalSubmittedAt?: string | null;
};

export type PoApprovalState = {
  /** PO lama (sebelum matriks ini): alur 1 approval Finance. */
  legacy: boolean;
  level: number | null;
  approved: boolean;
  rejected: boolean;
  rejectNote?: string;
  rejectedBy?: ApprovalRole;
  /** Langkah yang sedang menunggu (null kalau sudah selesai/ditolak/legacy). */
  currentStep: number | null;
  /** Portal yang MASIH harus menyetujui langkah ini. */
  pendingRoles: ApprovalRole[];
  /** Portal yang sudah menyetujui langkah ini (khusus langkah 3 yang butuh 2 persetujuan). */
  doneRolesInStep: ApprovalRole[];
  /** Entri log siklus pengajuan yang sedang berjalan (sejak pengajuan terakhir). */
  cycle: PoApprovalEntry[];
  stepStartedAt?: string;
  slaDueAt?: string;
  overdue: boolean;
};

/** Hitung status approval sebuah PO dari level + log-nya. */
export function poApprovalState(po: PoApprovalSubject, now: Date = new Date()): PoApprovalState {
  const level = po.approvalLevel ?? null;
  if (level == null) {
    return {
      legacy: true,
      level: null,
      approved: po.approved,
      rejected: false,
      currentStep: po.approved ? null : 3,
      pendingRoles: po.approved ? [] : ["finance"],
      doneRolesInStep: [],
      cycle: [],
      overdue: false,
    };
  }
  const log = po.approvalLog ?? [];
  // Siklus berjalan = sejak entri langkah-1 TERAKHIR (pengajuan / pengajuan ulang).
  let start = 0;
  for (let i = log.length - 1; i >= 0; i--) {
    if (log[i].step === 1 && log[i].action === "APPROVED") {
      start = i;
      break;
    }
  }
  const cycle = log.slice(start);
  const last = cycle[cycle.length - 1];
  const rejected = !!last && last.action === "REJECTED";
  if (po.approved) {
    return { legacy: false, level, approved: true, rejected: false, currentStep: null, pendingRoles: [], doneRolesInStep: [], cycle, overdue: false };
  }
  if (rejected) {
    return { legacy: false, level, approved: false, rejected: true, rejectNote: last.note, rejectedBy: last.role, currentStep: null, pendingRoles: [], doneRolesInStep: [], cycle, overdue: false };
  }

  const approvedBy = (step: number) => cycle.filter((e) => e.step === step && e.action === "APPROVED").map((e) => e.role);
  let currentStep: number | null = null;
  for (const s of approvalStepsFor(level)) {
    const need = APPROVAL_STEP_ROLES[s] ?? [];
    const have = approvedBy(s);
    const doneByLegacy = (APPROVAL_STEP_LEGACY_ROLES[s] ?? []).some((r) => have.includes(r));
    if (!doneByLegacy && !need.every((r) => have.includes(r))) {
      currentStep = s;
      break;
    }
  }
  if (currentStep == null) {
    // Semua langkah tercatat setuju (mis. baru saja dilengkapi) -- dianggap selesai.
    return { legacy: false, level, approved: true, rejected: false, currentStep: null, pendingRoles: [], doneRolesInStep: [], cycle, overdue: false };
  }
  const need = APPROVAL_STEP_ROLES[currentStep] ?? [];
  const done = approvedBy(currentStep);
  // Waktu mulai langkah = saat langkah sebelumnya selesai (entri APPROVED terakhir sebelum langkah ini).
  const previous = cycle.filter((e) => e.step < currentStep && e.action === "APPROVED");
  const stepStartedAt = previous.length > 0 ? previous[previous.length - 1].at : (po.approvalSubmittedAt ?? cycle[0]?.at ?? undefined);
  const slaDays = APPROVAL_STEP_SLA_DAYS[currentStep] ?? 1;
  const slaDueAt = stepStartedAt ? new Date(Date.parse(stepStartedAt) + slaDays * 86_400_000).toISOString() : undefined;
  return {
    legacy: false,
    level,
    approved: false,
    rejected: false,
    currentStep,
    // Langkah berurutan (Level 3): hanya peran pertama yang belum setuju yang sedang giliran.
    pendingRoles: APPROVAL_STEP_SEQUENTIAL[currentStep] ? need.filter((r) => !done.includes(r)).slice(0, 1) : need.filter((r) => !done.includes(r)),
    doneRolesInStep: done,
    cycle,
    stepStartedAt,
    slaDueAt,
    overdue: !!slaDueAt && now.getTime() > Date.parse(slaDueAt),
  };
}

/** Apakah entitas PO sudah boleh ditampilkan di luar Finance (mis. Procurement): Finance sudah approve dan mengisinya.
 *  Revisi 2026-10-19 (owner): dulu baru tampil setelah SELURUH approval selesai (termasuk GM di Level 4), padahal
 *  entitas sudah final begitu Finance approve. PO lama (alur 1 approval Finance) = sama dengan `approved`. PO ditolak
 *  kembali disembunyikan sampai diajukan ulang dan Finance approve lagi. */
export function poEntitasFinalized(po: PoApprovalSubject): boolean {
  const state = poApprovalState(po);
  if (state.approved) return true;
  if (state.legacy || state.rejected) return false;
  return state.cycle.some((e) => e.role === "finance" && e.action === "APPROVED");
}

/** Ringkasan satu baris untuk badge/status, mis. "Menunggu Level 3 (FAT Manager)". */
export function poApprovalSummary(state: PoApprovalState): string {
  if (state.approved) return "Disetujui";
  if (state.legacy) return "Menunggu Finance";
  if (state.rejected) return "Ditolak — perbaiki & ajukan ulang";
  if (state.currentStep == null) return "—";
  const who = state.pendingRoles
    .map((r) => (r === "finance" ? "FAT Manager" : r === "scm" ? (state.currentStep === 2 ? "Asisten Manager SCM" : "SCM Manager") : r === "gm" ? "General Manager" : "Procurement"))
    .join(" + ");
  return `Menunggu Level ${state.currentStep} (${who})`;
}

/** Teks blok "Disetujui oleh" pada cetakan PO (PDF/Excel): PO lama = Finance; PO bermatriks = level & jabatan. */
/** Satu kotak tanda tangan di cetakan PO: 1 kotak per orang/slot persetujuan (revisi 2026-10-16). */
export type PoApprovalSignBox = {
  heading: string;
  role: string;
  /** Singkatan peran untuk bagan ringkas ("Procurement", "SCM", "FAT", "GM"). */
  short: string;
  /** Nomor langkah/level (1 = pengajuan). */
  step: number;
  state: "SUBMITTED" | "APPROVED" | "PENDING" | "REJECTED";
  name: string;
  /** Tanggal lokal yyyy-mm-dd (kosong kalau belum ada tindakan). */
  date?: string;
};

function localDateOf(iso?: string | null): string | undefined {
  if (!iso) return undefined;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const SLOT_TITLE: Record<ApprovalRole, string> = { procurement: "Procurement", finance: "FAT Manager", scm: "SCM", gm: "General Manager" };
const SLOT_SHORT: Record<ApprovalRole, string> = { procurement: "Procurement", finance: "FAT", scm: "SCM", gm: "GM" };

/** Daftar kotak tanda tangan: "Diajukan oleh" lalu SATU kotak untuk tiap penyetuju yang dibutuhkan (mis. Level 3 =
 *  SCM L2, FAT, SCM L3). Yang sudah setuju terisi nama + tanggal; yang belum tetap muncul sebagai kotak kosong
 *  berstatus "BELUM DISETUJUI". `submittedDate`/`approvedDate` (yyyy-mm-dd) dipakai bila log tidak punya waktu. */
export function poApprovalSignBoxes(po: PoApprovalSubject, submittedDate?: string, approvedDate?: string): PoApprovalSignBox[] {
  const state = poApprovalState(po);
  const submitEntry = state.cycle.find((e) => e.step === 1 && e.action === "APPROVED");
  const boxes: PoApprovalSignBox[] = [
    {
      heading: "DIAJUKAN OLEH",
      role: "Procurement",
      short: "Procurement Staff",
      step: 1,
      state: "SUBMITTED",
      name: submitEntry?.actorName?.trim() || "Tim Procurement",
      date: localDateOf(submitEntry?.at) ?? submittedDate,
    },
  ];
  if (state.legacy || state.level == null || state.level <= 1) {
    const title = state.legacy || state.level == null ? "Finance" : "Procurement Staff";
    boxes.push({ heading: "DISETUJUI OLEH", role: state.legacy || state.level == null ? "Finance" : "Level 1", short: state.legacy || state.level == null ? "Finance" : "Procurement", step: state.legacy || state.level == null ? 3 : 1, state: po.approved ? "APPROVED" : "PENDING", name: title, date: po.approved ? approvedDate : undefined });
    return boxes;
  }
  const last = state.cycle[state.cycle.length - 1];
  for (const s of approvalStepsFor(state.level, state.cycle)) {
    for (const role of APPROVAL_STEP_ROLES[s] ?? []) {
      const accepted: ApprovalRole[] = [role, ...(APPROVAL_STEP_LEGACY_ROLES[s] ?? [])];
      const hit = state.cycle.find((e) => e.step === s && e.action === "APPROVED" && accepted.includes(e.role));
      const title = role === "scm" ? (s === 3 ? "SCM Manager" : "Asisten Manager SCM") : SLOT_TITLE[role];
      const heading = "DISETUJUI OLEH";
      const roleText = `Level ${s} · ${SLOT_SHORT[role]}`;
      // Label ringkas di bagan antrean: nama jabatan lengkap (Asisten Manager / SCM Manager / FAT Manager), bukan sekadar "SCM".
      const shortLabel = role === "scm" ? (s === 3 ? "SCM Manager" : "Asisten Manager") : role === "finance" ? "FAT Manager" : role === "gm" ? "General Manager" : SLOT_SHORT[role];
      if (hit) {
        boxes.push({ heading, role: roleText, short: shortLabel, step: s, state: "APPROVED", name: hit.actorName?.trim() || title, date: localDateOf(hit.at) });
      } else if (po.approved) {
        boxes.push({ heading, role: roleText, short: shortLabel, step: s, state: "APPROVED", name: title, date: approvedDate });
      } else if (state.rejected && last && last.step === s && last.role === role) {
        boxes.push({ heading, role: roleText, short: shortLabel, step: s, state: "REJECTED", name: last.actorName?.trim() || title, date: localDateOf(last.at) });
      } else {
        boxes.push({ heading, role: roleText, short: shortLabel, step: s, state: "PENDING", name: title });
      }
    }
  }
  return boxes;
}

export type PoApprovalPrintInfo = {
  role: string;
  name: string;
  pendingText: string;
  /** Nama PIC yang mengajukan (langkah 1, siklus berjalan). Kosong untuk entri lama tanpa actorName. */
  submitter?: string;
  /** Nama PIC yang sudah menyetujui, mis. "Budi (Finance) + Siti (SCM)". Kosong kalau belum ada / entri lama. */
  approverNames?: string;
};

const PRINT_ROLE_SHORT: Record<ApprovalRole, string> = { procurement: "Procurement", finance: "Finance", scm: "SCM", gm: "GM" };

export function poApprovalPrintInfo(po: PoApprovalSubject): PoApprovalPrintInfo {
  const state = poApprovalState(po);
  if (state.legacy || state.level == null) return { role: "Finance", name: "Finance", pendingText: "Belum disetujui Finance" };
  const row = APPROVAL_LEVEL_TABLE[Math.min(3, Math.max(0, state.level - 1))];
  // Nama PIC dari log siklus berjalan (revisi 2026-10-16: owner minta nama PIC tampil di cetakan PO).
  const submitter = state.cycle.find((e) => e.step === 1 && e.action === "APPROVED")?.actorName?.trim() || undefined;
  const names: string[] = [];
  for (const e of state.cycle) {
    if (e.step < 2 || e.action !== "APPROVED" || !e.actorName?.trim()) continue;
    const label = `${e.actorName.trim()} (${PRINT_ROLE_SHORT[e.role]})`;
    if (!names.includes(label)) names.push(label);
  }
  return { role: `Level ${state.level}`, name: row.approver, pendingText: poApprovalSummary(state), submitter, approverNames: names.length > 0 ? names.join(" + ") : undefined };
}

// ---------------------------------------------------------------------------------------------------------------------
// PO Produksi mengikuti PO Material (owner 2026-11-08; penyusulan 2026-12-08, owner: "PO Produksi belum ikut padahal PO Material sudah approve")
// ---------------------------------------------------------------------------------------------------------------------
// Aturan: kalau SEMUA PO Material (belum dibatalkan) satu vendor produksi di satu MRP sudah melewati langkah yang sedang ditunggu PO Produksi vendor itu
// (peran dan langkah yang sama), PO Produksi ikut disetujui di langkah itu. Level PO Produksi sendiri tetap dihormati. Dulu hanya dicoba SEKALI, tepat saat
// PO Material disetujui; kalau saat itu ada syarat yang belum terpenuhi, PO Produksi tertahan sampai disetujui manual. Fungsi murni ini dipakai server (saat
// approval dan penyusulan) dan layar (mendeteksi PO Produksi yang perlu disusulkan).

export type MaklonFollowDecision = { follow: boolean; actorName?: string };

/** Apakah PO Produksi yang menunggu `role` di langkah `step` boleh ikut persetujuan PO Material vendor itu.
 *  `materials` = semua PO Material vendor itu di MRP yang sama, TANPA yang dibatalkan. `notBefore` = awal siklus approval PO Produksi (pengajuan terakhir):
 *  persetujuan PO Material yang menyelesaikan langkah itu harus terjadi SETELAH itu, supaya PO Produksi yang diajukan ulang sesudah ditolak (mis. karena
 *  harga) tidak lolos otomatis hanya karena PO Material-nya sudah lama disetujui.
 *  - PO Material ditolak atau PO lama tanpa level yang belum disetujui: tidak ikut.
 *  - PO Material yang sudah disetujui penuh dengan level di bawah `step` tidak pernah butuh langkah itu: dilewati (tidak menahan, tidak jadi bukti).
 *  - Selain itu PO Material harus sudah menyetujui langkah itu (peran yang sama, atau peran lama yang sah di langkah itu), atau sudah melewatinya.
 *  - Minimal satu PO Material harus punya bukti persetujuan di langkah itu (PO Produksi tidak pernah ikut tanpa persetujuan nyata). */
export function maklonMayFollowMaterial(materials: PoApprovalSubject[], step: number, role: ApprovalRole, notBefore?: string): MaklonFollowDecision {
  if (materials.length === 0) return { follow: false };
  const accepted: ApprovalRole[] = [role, ...(APPROVAL_STEP_LEGACY_ROLES[step] ?? [])];
  let evidence = false;
  let actorName: string | undefined;
  let latest = "";
  for (const m of materials) {
    const st = poApprovalState(m);
    if (st.rejected) return { follow: false };
    if (st.legacy) {
      if (m.approved) continue;
      return { follow: false };
    }
    if (st.approved && (st.level ?? 0) < step) continue;
    let hit = [...st.cycle].reverse().find((e) => e.step === step && e.action === "APPROVED" && accepted.includes(e.role));
    // Langkah yang memang dilewati level PO Material itu (Level 3 dan 4 tidak lewat Asisten Manager SCM di langkah 2, revisi 2026-12-05): persetujuan peran yang
    // sama di langkah yang LEBIH TINGGI (SCM Manager di langkah 3) mencakup langkah itu. Tanpa ini PO Produksi Level 2 tidak pernah punya persetujuan langkah 2 untuk
    // diikuti dan tertahan di Asisten Manager padahal PO Material-nya sudah disetujui SCM Manager.
    const skipped = !approvalStepsFor(st.level ?? 0).includes(step);
    if (!hit && skipped) hit = [...st.cycle].reverse().find((e) => e.step > step && e.action === "APPROVED" && e.role === role);
    if (hit) {
      evidence = true;
      if (hit.at > latest) latest = hit.at;
      actorName ??= hit.actorName;
      continue;
    }
    // Sudah disetujui penuh (level di atas langkah ini) atau sudah di langkah berikutnya lewat jalur lain. Langkah yang dilewati level itu tidak dihitung "sudah lewat".
    if (!skipped && (st.approved || (st.currentStep != null && st.currentStep > step))) {
      evidence = true;
      const last = st.cycle[st.cycle.length - 1]?.at ?? "";
      if (last > latest) latest = last;
      continue;
    }
    return { follow: false };
  }
  if (!evidence) return { follow: false };
  if (notBefore && latest && latest < notBefore) return { follow: false };
  return { follow: true, actorName };
}

type FollowMaterial = PoApprovalSubject & { mrpId: string; vendorProduksi: string; status?: string };
type FollowMaklon = PoApprovalSubject & { id: string; mrpId: string; vendorProduksi: string; status?: string; isFob?: boolean };

/** Langkah berikutnya yang boleh diikuti sebuah PO Produksi, atau null. */
export function maklonFollowStep(maklon: FollowMaklon, materialsOfVendor: FollowMaterial[]): { step: number; role: ApprovalRole; actorName?: string } | null {
  if (maklon.approved || maklon.isFob || maklon.status === "CANCELLED") return null;
  const st = poApprovalState(maklon);
  if (st.legacy || st.rejected || st.currentStep == null) return null;
  const active = materialsOfVendor.filter((p) => p.status !== "CANCELLED");
  const notBefore = st.cycle[0]?.at;
  for (const role of st.pendingRoles) {
    const d = maklonMayFollowMaterial(active, st.currentStep, role, notBefore);
    if (d.follow) return { step: st.currentStep, role, actorName: d.actorName };
  }
  return null;
}

/** Id MRP yang punya PO Produksi yang bisa disusulkan sekarang (dipakai layar untuk memutuskan perlu memanggil server atau tidak). Murah: satu putaran. */
export function maklonFollowCandidates(materialPOs: FollowMaterial[], maklonPOs: FollowMaklon[]): { mrpIds: string[]; keys: string[] } {
  const byVendor = new Map<string, FollowMaterial[]>();
  for (const p of materialPOs) {
    const k = `${p.mrpId}|${p.vendorProduksi}`;
    const arr = byVendor.get(k);
    if (arr) arr.push(p);
    else byVendor.set(k, [p]);
  }
  const mrpIds = new Set<string>();
  const keys: string[] = [];
  for (const m of maklonPOs) {
    if (m.approved) continue;
    const next = maklonFollowStep(m, byVendor.get(`${m.mrpId}|${m.vendorProduksi}`) ?? []);
    if (!next) continue;
    mrpIds.add(m.mrpId);
    keys.push(`${m.id}|${next.step}|${next.role}`);
  }
  return { mrpIds: Array.from(mrpIds), keys };
}
