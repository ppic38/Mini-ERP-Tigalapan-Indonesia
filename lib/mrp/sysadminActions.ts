"use server";

import bcrypt from "bcryptjs";
import { requireSession } from "../auth/session";
import { supabaseServer } from "../supabase/server";
import type { ActionResult } from "./action-result";
import { INTERNAL_ACCOUNTS, type InternalRole } from "../internal-auth";
import { nextReadableId } from "./repo/ids";
import { readPasswordCopy, savePasswordCopy } from "../auth/password-vault";
import { FULL_PERMS, permsFromRow, type ModulePerms } from "../auth/perms";
import { resolveGrantorModules, resolveGrantorVendors } from "../auth/grantorRules";
import type { AduanPolaRow, Lengan, NotificationAudience } from "./types";
import { purgeAdjustmentEvidence, purgeAdjustmentEvidenceOfInvoices } from "./adjustmentPurge";
import { isSplitInvoice, vendorInvoiceParts } from "./vendorInvoiceParts";
import { invoicesWithPaidPart, loadVendorInvoicesForParts, partTableError } from "./vendorInvoiceMrpServer";
import { adjustmentKindLabel, localDateString, reassignAduanRowsVendor, resiGroupInvoiceLines, weightVariance } from "./derive";
import { getFlowSnapshot } from "./repo/snapshot";
import { loadWeightTolerancePct } from "./weightToleranceServer";
import { assertRollCodesUnique } from "./rollCodeServer";
import { removeBatchExtras } from "./cuttingExtras";

/** Bungkus aksi supaya alasan gagalnya sampai ke user di production (sama pola dengan lib/mrp/actions.ts). */
async function toActionResult<T>(fn: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Modul Sysadmin (owner 2026-09-27, migration 0056) -- super admin: kelola/reset password semua
 *  akun (modul internal + vendor produksi) dan batalkan PO/MRP yang salah input. SEMUA aksi di sini
 *  WAJIB alasan & tercatat permanen ke `sysadmin_audit_log` (writeAuditLog) -- tidak ada tombol hapus
 *  log dari UI mana pun. `requireSysadmin()` dipanggil di setiap fungsi, sama pola dengan
 *  requireInternalRole di lib/mrp/actions.ts. */

async function requireSysadmin() {
  const session = await requireSession();
  if (!session.internalRoles.includes("sysadmin")) throw new Error("Forbidden: aksi ini hanya untuk modul Sysadmin.");
}

async function writeAuditLog(action: string, targetType: string, targetId: string, reason: string, before: unknown, after: unknown) {
  const db = supabaseServer();
  const id = await nextReadableId("AUD");
  const { error } = await db.from("sysadmin_audit_log").insert({ id, action, target_type: targetType, target_id: targetId, reason, before: before ?? null, after: after ?? null });
  if (error) throw new Error(`Aksi berhasil tapi gagal menulis log audit: ${error.message}`);
}

/** Revisi 2026-09-29 (owner: "modul yang diubah atau dimodif oleh sysadmin pemberitahuannya
 *  dimasukkan ke menu notifikasi navbar"): beri tahu modul/vendor yang datanya baru saja dikoreksi
 *  Sysadmin -- muncul di lonceng Notifikasi navbar (tabel `notifications`, sama seperti notifikasi
 *  alur biasa). BEST-EFFORT: koreksinya sudah tersimpan dan tercatat di log audit, jadi gagal
 *  menulis notifikasi TIDAK boleh menggagalkan/menutupi aksi yang sudah terjadi. */
async function notifyAffected(text: string, audience: NotificationAudience[], vendorId?: string): Promise<void> {
  try {
    const id = await nextReadableId("NTF");
    const d = new Date();
    const time = String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
    await supabaseServer().from("notifications").insert({ id, text, time, audience, vendor_id: vendorId ?? null, read: false });
  } catch {
    // diabaikan dengan sengaja -- lihat catatan di atas.
  }
}

// =========================================================================
// Kelola akun & password
// =========================================================================

export type InternalAccountRow = { role: InternalRole; label: string; hasDbPassword: boolean; updatedAt?: string };

export async function listInternalAccountsAction(): Promise<ActionResult<InternalAccountRow[]>> {
  return toActionResult(async () => {
    await requireSysadmin();
    const { data, error } = await supabaseServer().from("internal_accounts").select("role,updated_at");
    if (error) throw new Error(error.message);
    const byRole = new Map((data ?? []).map((r) => [r.role, r.updated_at as string]));
    return INTERNAL_ACCOUNTS.map((a) => ({ role: a.role, label: a.label, hasDbPassword: byRole.has(a.role), updatedAt: byRole.get(a.role) }));
  });
}

export async function setInternalAccountPasswordAction(role: InternalRole, newPassword: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    if (newPassword.length < 6) throw new Error("Password minimal 6 karakter.");
    const account = INTERNAL_ACCOUNTS.find((a) => a.role === role);
    if (!account) throw new Error("Modul tidak dikenali.");
    const db = supabaseServer();
    const { data: before } = await db.from("internal_accounts").select("role,updated_at").eq("role", role).maybeSingle();
    const hash = await bcrypt.hash(newPassword, 10);
    const { error } = await db.from("internal_accounts").upsert({ role, password_hash: hash, updated_at: new Date().toISOString() });
    if (error) throw new Error(error.message);
    await savePasswordCopy("internal_accounts", role, newPassword);
    await writeAuditLog("SET_INTERNAL_PASSWORD", "internal_accounts", role, reason.trim(), { hadDbPassword: !!before }, { hadDbPassword: true });
  });
}

export type VendorAccountRow = { id: string; name: string };

export async function listVendorAccountsAction(): Promise<ActionResult<VendorAccountRow[]>> {
  return toActionResult(async () => {
    await requireSysadmin();
    const { data, error } = await supabaseServer().from("vendors_produksi").select("id,name").order("name");
    if (error) throw new Error(error.message);
    return (data ?? []).map((r) => ({ id: r.id, name: r.name }));
  });
}

export async function resetVendorPasswordAction(vendorId: string, newPassword: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    if (newPassword.length < 6) throw new Error("Password minimal 6 karakter.");
    const db = supabaseServer();
    const { data: vendor } = await db.from("vendors_produksi").select("id,name").eq("id", vendorId).maybeSingle();
    if (!vendor) throw new Error("Vendor tidak ditemukan.");
    const hash = await bcrypt.hash(newPassword, 10);
    const { error } = await db.from("vendors_produksi").update({ password_hash: hash }).eq("id", vendorId);
    if (error) throw new Error(error.message);
    await savePasswordCopy("vendors_produksi", vendorId, newPassword);
    await writeAuditLog("RESET_VENDOR_PASSWORD", "vendors_produksi", vendorId, reason.trim(), null, { vendorName: vendor.name });
  });
}

// =========================================================================
// Anggota tim vendor produksi (migration 0057) -- monitor & edit lintas SEMUA vendor.
// Pengelolaan sehari-hari tetap di portal vendor sendiri ("Tim Saya"); ini jalur darurat
// Sysadmin (mis. vendor tidak bisa masuk akun utamanya sendiri untuk mengurus timnya).
// =========================================================================

export type VendorTeamMemberOverviewRow = {
  id: string;
  vendorId: string;
  vendorName: string;
  username: string;
  name: string;
  allowedPages: string[];
  active: boolean;
  createdAt: string;
};

export async function listAllVendorTeamMembersAction(): Promise<ActionResult<VendorTeamMemberOverviewRow[]>> {
  return toActionResult(async () => {
    await requireSysadmin();
    const { data, error } = await supabaseServer()
      .from("vendor_users")
      .select("id,vendor_produksi,username,name,allowed_pages,active,created_at,vendors_produksi(name)")
      .order("created_at", { ascending: false });
    if (error) throw new Error(error.message);
    return (data ?? []).map((r) => ({
      id: r.id,
      vendorId: r.vendor_produksi,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      vendorName: (r.vendors_produksi as any)?.name ?? r.vendor_produksi,
      username: r.username,
      name: r.name,
      allowedPages: r.allowed_pages ?? [],
      active: r.active,
      createdAt: r.created_at,
    }));
  });
}

export async function sysadminUpdateVendorTeamMemberAction(
  id: string,
  patch: { name?: string; allowedPages?: string[]; active?: boolean },
  reason: string
): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: before, error: fetchErr } = await db.from("vendor_users").select("name,allowed_pages,active").eq("id", id).maybeSingle();
    if (fetchErr) throw new Error(fetchErr.message);
    if (!before) throw new Error("Anggota tim tidak ditemukan.");
    const p: Record<string, unknown> = {};
    if (patch.name !== undefined) {
      if (!patch.name.trim()) throw new Error("Nama wajib diisi.");
      p.name = patch.name.trim();
    }
    if (patch.allowedPages !== undefined) p.allowed_pages = patch.allowedPages;
    if (patch.active !== undefined) p.active = patch.active;
    const { error } = await db.from("vendor_users").update(p).eq("id", id);
    if (error) throw new Error(error.message);
    await writeAuditLog("UPDATE_VENDOR_TEAM_MEMBER", "vendor_users", id, reason.trim(), before, patch);
  });
}

export async function sysadminResetVendorTeamMemberPasswordAction(id: string, newPassword: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    if (newPassword.length < 6) throw new Error("Password minimal 6 karakter.");
    const db = supabaseServer();
    const { data: row } = await db.from("vendor_users").select("id,username").eq("id", id).maybeSingle();
    if (!row) throw new Error("Anggota tim tidak ditemukan.");
    const hash = await bcrypt.hash(newPassword, 10);
    const { error } = await db.from("vendor_users").update({ password_hash: hash }).eq("id", id);
    if (error) throw new Error(error.message);
    await writeAuditLog("RESET_VENDOR_TEAM_PASSWORD", "vendor_users", id, reason.trim(), null, { username: row.username });
  });
}

export async function sysadminDeleteVendorTeamMemberAction(id: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: before } = await db.from("vendor_users").select("username,name,vendor_produksi").eq("id", id).maybeSingle();
    if (!before) throw new Error("Anggota tim tidak ditemukan.");
    const { error } = await db.from("vendor_users").delete().eq("id", id);
    if (error) throw new Error(error.message);
    await writeAuditLog("DELETE_VENDOR_TEAM_MEMBER", "vendor_users", id, reason.trim(), before, null);
  });
}

// =========================================================================
// Anggota tim modul internal (migration 0060, owner 2026-09-29: "procurement ternyata ada dua
// orang, fulan dan fulin ... biar tau siapa PIC-nya") -- BEDA dari anggota tim vendor produksi di
// atas (yang dikelola SEHARI-HARI oleh vendor sendiri dari "Tim Saya", Sysadmin cuma jalur
// darurat): modul internal TIDAK punya portal self-service semacam itu, jadi Sysadmin adalah
// SATU-SATUNYA tempat mengelola akun ini. Tidak ada konsep "allowedPages" -- anggota tim dapat
// akses PENUH ke halaman role itu, sama seperti akun utama (password bersama); bedanya cuma
// atribusi nama di internal_action_log & approval_log (lihat requireInternalRoleWithActor,
// lib/mrp/actions.ts).
// =========================================================================

export type InternalUserModuleGrant = { role: InternalRole; perms: ModulePerms; home: boolean };
export type InternalRoleUserRow = {
  id: string;
  role: InternalRole;
  username: string;
  name: string;
  active: boolean;
  createdAt: string;
  /** Modul yang boleh dimasuki akun ini + izinnya (modul induk selalu ada; tanpa baris izin = penuh). */
  modules: InternalUserModuleGrant[];
  /** Akun ini boleh mengatur akses akun lain, sebatas miliknya sendiri (migration 0107). Hanya Sysadmin yang mengubahnya. */
  canGrantAccess: boolean;
  /** Portal vendor yang boleh dibuka akun ini sebagai pengawas: Read saja (canWrite false) atau Write (migration 0107). */
  vendorAccess: VendorGrant[];
};
export type VendorGrant = { vendorId: string; canWrite: boolean };

/** Baca baris izin (migration 0094). Tabel belum ada = kosong (semua akun = hanya modul induk, akses penuh). */
async function readModuleRows(userIds?: string[]): Promise<{ rows: Map<string, Map<string, ModulePerms>>; available: boolean }> {
  let q = supabaseServer().from("internal_user_modules").select("user_id,role,can_create,can_read,can_update,can_delete");
  if (userIds) q = q.in("user_id", userIds);
  const { data, error } = await q;
  const rows = new Map<string, Map<string, ModulePerms>>();
  if (error) return { rows, available: false };
  for (const r of data ?? []) {
    const m = rows.get(r.user_id) ?? new Map<string, ModulePerms>();
    m.set(r.role, permsFromRow(r));
    rows.set(r.user_id, m);
  }
  return { rows, available: true };
}

function effectiveModules(home: InternalRole, grants: Map<string, ModulePerms> | undefined): InternalUserModuleGrant[] {
  const out: InternalUserModuleGrant[] = [{ role: home, perms: grants?.get(home) ?? FULL_PERMS, home: true }];
  for (const [role, perms] of grants ?? []) {
    if (role !== home && INTERNAL_ACCOUNTS.some((a) => a.role === role)) out.push({ role: role as InternalRole, perms, home: false });
  }
  return out;
}

/** Baca akses vendor pengawas (migration 0107). Tabel belum ada = kosong. */
async function readVendorAccessRows(userIds?: string[]): Promise<{ rows: Map<string, Map<string, boolean>>; available: boolean }> {
  let q = supabaseServer().from("internal_user_vendor_access").select("user_id,vendor_id,can_write");
  if (userIds) q = q.in("user_id", userIds);
  const { data, error } = await q;
  const rows = new Map<string, Map<string, boolean>>();
  if (error) return { rows, available: false };
  for (const r of data ?? []) {
    const m = rows.get(r.user_id) ?? new Map<string, boolean>();
    m.set(r.vendor_id, r.can_write === true);
    rows.set(r.user_id, m);
  }
  return { rows, available: true };
}

function vendorGrantsOf(map: Map<string, boolean> | undefined): VendorGrant[] {
  return Array.from(map ?? [], ([vendorId, canWrite]) => ({ vendorId, canWrite })).sort((a, b) => a.vendorId.localeCompare(b.vendorId));
}

/** Baca penanda pemberi akses semua akun (kolom migration 0107). Kolom belum ada = tidak ada pemberi akses. */
async function readGrantorFlags(): Promise<Set<string>> {
  const { data, error } = await supabaseServer().from("internal_role_users").select("id").eq("can_grant_access", true);
  return new Set(error ? [] : (data ?? []).map((r) => r.id as string));
}

type InternalUserBase = { id: string; role: string; username: string; name: string; active: boolean; created_at: string };

function toInternalUserRows(users: InternalUserBase[], moduleRows: Map<string, Map<string, ModulePerms>>, vendorRows: Map<string, Map<string, boolean>>, grantors: Set<string>): InternalRoleUserRow[] {
  return users.map((r) => ({
    id: r.id,
    role: r.role as InternalRole,
    username: r.username,
    name: r.name,
    active: r.active,
    createdAt: r.created_at,
    modules: effectiveModules(r.role as InternalRole, moduleRows.get(r.id)),
    canGrantAccess: grantors.has(r.id) && r.role !== "sysadmin",
    vendorAccess: vendorGrantsOf(vendorRows.get(r.id)),
  }));
}

export async function listInternalRoleUsersAction(): Promise<ActionResult<InternalRoleUserRow[]>> {
  return toActionResult(async () => {
    await requireSysadmin();
    const { data, error } = await supabaseServer().from("internal_role_users").select("id,role,username,name,active,created_at").order("created_at", { ascending: false });
    if (error) throw new Error(error.message);
    const [{ rows }, vendorRows, grantors] = await Promise.all([readModuleRows(), readVendorAccessRows(), readGrantorFlags()]);
    return toInternalUserRows(data ?? [], rows, vendorRows.rows, grantors);
  });
}

/** Tulis daftar modul akun (hapus yang tidak ada di daftar, simpan sisanya). Dipakai Sysadmin dan pemberi akses. */
async function writeUserModules(db: ReturnType<typeof supabaseServer>, userId: string, normalized: { role: InternalRole; perms: ModulePerms }[]): Promise<void> {
  const keep = normalized.map((g) => g.role);
  // Daftar kosong (akun berinduk Sysadmin tanpa modul tambahan): semua baris izin akun dihapus.
  const delQuery = db.from("internal_user_modules").delete().eq("user_id", userId);
  const { error: delErr } = keep.length > 0 ? await delQuery.not("role", "in", `(${keep.join(",")})`) : await delQuery;
  if (delErr) throw new Error(delErr.message);
  if (keep.length === 0) return;
  const { error: upErr } = await db.from("internal_user_modules").upsert(
    normalized.map((g) => ({ user_id: userId, role: g.role, can_create: g.perms.c, can_read: g.perms.r, can_update: g.perms.u, can_delete: g.perms.d, updated_at: new Date().toISOString() })),
    { onConflict: "user_id,role" }
  );
  if (upErr) throw new Error(upErr.message);
}

/** Tulis daftar vendor pengawas akun (hapus yang tidak ada di daftar). Kosong = semua akses vendor dicabut. */
async function writeUserVendorAccess(db: ReturnType<typeof supabaseServer>, userId: string, grants: VendorGrant[]): Promise<void> {
  if (grants.length === 0) {
    const { error } = await db.from("internal_user_vendor_access").delete().eq("user_id", userId);
    if (error) throw new Error(error.message);
    return;
  }
  const ids = grants.map((g) => g.vendorId);
  const { data: known, error: vErr } = await db.from("vendors_produksi").select("id").in("id", ids);
  if (vErr) throw new Error(vErr.message);
  const knownIds = new Set((known ?? []).map((v) => v.id as string));
  const unknown = ids.find((id) => !knownIds.has(id));
  if (unknown) throw new Error(`Vendor "${unknown}" tidak dikenali.`);
  const { error: delErr } = await db.from("internal_user_vendor_access").delete().eq("user_id", userId).not("vendor_id", "in", `(${ids.map((i) => `"${i.replace(/"/g, "")}"`).join(",")})`);
  if (delErr) throw new Error(delErr.message);
  const { error: upErr } = await db.from("internal_user_vendor_access").upsert(
    grants.map((g) => ({ user_id: userId, vendor_id: g.vendorId, can_write: g.canWrite, updated_at: new Date().toISOString() })),
    { onConflict: "user_id,vendor_id" }
  );
  if (upErr) throw new Error(upErr.message);
}

function dedupeVendorGrants(grants: VendorGrant[]): VendorGrant[] {
  const seen = new Set<string>();
  for (const g of grants) {
    if (!g.vendorId.trim()) throw new Error("Vendor tidak valid.");
    if (seen.has(g.vendorId)) throw new Error("Vendor dobel di daftar.");
    seen.add(g.vendorId);
  }
  return grants.map((g) => ({ vendorId: g.vendorId, canWrite: g.canWrite === true }));
}

/** Atur modul + izin C/R/U/D satu akun bernama (migration 0094). `grants` = daftar LENGKAP modul yang
 *  boleh dimasuki (modul induk wajib ada dan wajib Read); modul yang tidak ada di daftar dicabut. Sysadmin
 *  tidak bisa diberikan lewat sini. Berlaku seketika untuk sesi yang sedang berjalan (lihat requireSession).
 *  `extras` (migration 0107): `canGrantAccess` = akun boleh mengatur akses akun lain (sebatas miliknya; tidak untuk akun
 *  berinduk Sysadmin), `vendorGrants` = daftar LENGKAP vendor yang boleh dibuka sebagai pengawas (Read / Write). Tidak diisi = tidak diubah. */
export async function sysadminSetInternalUserModulesAction(
  userId: string,
  grants: { role: InternalRole; perms: ModulePerms }[],
  reason: string,
  extras?: { canGrantAccess?: boolean; vendorGrants?: VendorGrant[] }
): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: user, error: userErr } = await db.from("internal_role_users").select("id,role,username").eq("id", userId).maybeSingle();
    if (userErr) throw new Error(userErr.message);
    if (!user) throw new Error("Akun tidak ditemukan.");
    const home = user.role as InternalRole;

    const seen = new Set<string>();
    for (const g of grants) {
      if (!INTERNAL_ACCOUNTS.some((a) => a.role === g.role)) throw new Error("Modul tidak dikenali.");
      // Modul Sysadmin hanya boleh muncul di daftar kalau itu modul INDUK akun ini (akun bernama berinduk Sysadmin, mis. SYSADMIN02); tidak disimpan sebagai baris izin.
      if (g.role === "sysadmin" && home !== "sysadmin") throw new Error("Modul Sysadmin tidak bisa diberikan ke akun bernama.");
      if (seen.has(g.role)) throw new Error("Modul dobel di daftar.");
      seen.add(g.role);
    }
    if (home !== "sysadmin") {
      const homeGrant = grants.find((g) => g.role === home);
      if (!homeGrant) throw new Error("Modul induk akun ini wajib tetap ada.");
      if (!homeGrant.perms.r) throw new Error("Modul induk wajib tetap boleh dibaca (Read), kalau tidak akun tidak bisa login.");
    }

    const { rows, available } = await readModuleRows([userId]);
    if (!available) throw new Error("Tabel izin belum ada -- jalankan migration 0094_internal_user_modules.sql di Supabase dulu.");
    const before = effectiveModules(home, rows.get(userId));
    // Migration 0107 belum dijalankan = pengaturan modul tetap jalan seperti dulu; bagian baru (vendor / pemberi akses) baru menuntut migration
    // kalau memang ada yang mau diaktifkan. Dicek SEBELUM menulis apa pun supaya tidak setengah tersimpan.
    const vendorTable = await readVendorAccessRows([userId]);
    const beforeVendors = vendorGrantsOf(vendorTable.rows.get(userId));
    const wantVendors = extras?.vendorGrants ? dedupeVendorGrants(extras.vendorGrants) : null;
    if (wantVendors && wantVendors.length > 0 && !vendorTable.available) throw new Error("Tabel akses vendor belum ada -- jalankan migration 0107_delegasi_akses_dan_pengawas_vendor.sql di Supabase dulu.");
    const grantFlags = await supabaseServer().from("internal_role_users").select("can_grant_access").eq("id", userId).maybeSingle();
    const grantColumn = !grantFlags.error;
    const beforeGrantor = grantColumn && grantFlags.data?.can_grant_access === true;
    const wantGrantor = extras?.canGrantAccess !== undefined ? extras.canGrantAccess && home !== "sysadmin" : beforeGrantor;
    if (wantGrantor && !grantColumn) throw new Error("Kolom pemberi akses belum ada -- jalankan migration 0107_delegasi_akses_dan_pengawas_vendor.sql di Supabase dulu.");

    const normalized = grants
      .filter((g) => g.role !== "sysadmin")
      .map((g) => ({
        role: g.role,
        // Read adalah syarat: tanpa Read, Create/Update/Delete tidak berarti apa-apa.
        perms: g.perms.r ? g.perms : { c: false, r: false, u: false, d: false },
      }));
    await writeUserModules(db, userId, normalized);

    let afterVendors = beforeVendors;
    if (wantVendors && vendorTable.available) {
      await writeUserVendorAccess(db, userId, wantVendors);
      afterVendors = wantVendors;
    }
    if (grantColumn && wantGrantor !== beforeGrantor) {
      const { error: gErr } = await db.from("internal_role_users").update({ can_grant_access: wantGrantor }).eq("id", userId);
      if (gErr) throw new Error(gErr.message);
    }
    const afterGrantor = wantGrantor;
    await writeAuditLog(
      "SET_INTERNAL_USER_MODULES",
      "internal_role_users",
      userId,
      reason.trim(),
      { modules: before, vendorAccess: beforeVendors, canGrantAccess: beforeGrantor },
      { modules: normalized.map((g) => ({ role: g.role, ...g.perms })), vendorAccess: afterVendors, canGrantAccess: afterGrantor }
    );
  });
}

// =========================================================================
// Pemberi akses (migration 0107, owner 2026-12-24): akun bernama (bukan Sysadmin) yang diberi penanda `can_grant_access` oleh Sysadmin boleh mengatur
// modul, izin C/R/U/D, dan akses vendor akun lain -- SEBATAS yang dia sendiri punya. Yang dijaga server (UI hanya membantu):
//   * tidak boleh mengubah akunnya sendiri, akun berinduk Sysadmin, atau akun pemberi akses lain;
//   * izin yang diberikan di satu modul tidak boleh melebihi izinnya sendiri di modul itu (Read/Create/Update/Delete);
//   * modul / vendor yang dia tidak punya tidak bisa diubah (tetap seperti semula); akses Write vendor hanya kalau dia sendiri Write;
//   * tidak ada tambah akun, reset password, atau nonaktifkan akun -- itu tetap Sysadmin;
//   * wajib alasan, tercatat ke sysadmin_audit_log bersama nama pemberinya.
// =========================================================================

type GrantorContext = { userId: string; username: string; name: string; home: InternalRole; modules: Map<InternalRole, ModulePerms>; vendors: Map<string, boolean> };

async function requireGrantor(): Promise<GrantorContext> {
  const session = await requireSession();
  const actor = session.internalActors[0];
  if (!actor) throw new Error("Forbidden: hanya untuk akun bernama yang diberi hak mengatur akses.");
  const db = supabaseServer();
  const { data: me, error } = await db.from("internal_role_users").select("id,role,username,name,active,can_grant_access").eq("id", actor.internalUserId).maybeSingle();
  if (error) throw new Error("Fitur pemberi akses belum aktif -- jalankan migration 0107_delegasi_akses_dan_pengawas_vendor.sql di Supabase dulu.");
  if (!me || !me.active || me.can_grant_access !== true || me.role === "sysadmin") throw new Error("Forbidden: akun Anda tidak diberi hak mengatur akses akun lain.");
  const home = me.role as InternalRole;
  const [{ rows }, vendorRows] = await Promise.all([readModuleRows([me.id]), readVendorAccessRows([me.id])]);
  const modules = new Map<InternalRole, ModulePerms>();
  for (const g of effectiveModules(home, rows.get(me.id))) if (g.perms.r) modules.set(g.role, g.perms);
  return { userId: me.id, username: me.username, name: me.name, home, modules, vendors: vendorRows.rows.get(me.id) ?? new Map() };
}

export type GrantorView = {
  /** Modul + izin dan vendor yang dipegang pemberi akses ini (batas atas yang bisa dia berikan). */
  me: { username: string; modules: InternalUserModuleGrant[]; vendors: VendorGrant[] };
  vendors: VendorAccountRow[];
  users: InternalRoleUserRow[];
};

export async function grantorListUsersAction(): Promise<ActionResult<GrantorView>> {
  return toActionResult(async () => {
    const me = await requireGrantor();
    const db = supabaseServer();
    const [{ data: users, error }, { data: vendors, error: vErr }, { rows }, vendorRows, grantors] = await Promise.all([
      db.from("internal_role_users").select("id,role,username,name,active,created_at").order("username"),
      db.from("vendors_produksi").select("id,name").order("name"),
      readModuleRows(),
      readVendorAccessRows(),
      readGrantorFlags(),
    ]);
    if (error) throw new Error(error.message);
    if (vErr) throw new Error(vErr.message);
    // Akun yang tidak boleh disentuh pemberi akses (dirinya, akun berinduk Sysadmin, pemberi akses lain) tidak ditampilkan.
    const editable = (users ?? []).filter((u) => u.id !== me.userId && u.role !== "sysadmin" && !grantors.has(u.id));
    return {
      me: {
        username: me.username,
        modules: Array.from(me.modules, ([role, perms]) => ({ role, perms, home: role === me.home })),
        vendors: vendorGrantsOf(me.vendors),
      },
      vendors: (vendors ?? []).map((v) => ({ id: v.id as string, name: v.name as string })),
      users: toInternalUserRows(editable, rows, vendorRows.rows, grantors),
    };
  });
}

export async function grantorSetUserAccessAction(userId: string, grants: { role: InternalRole; perms: ModulePerms }[], vendorGrants: VendorGrant[], reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const me = await requireGrantor();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    if (userId === me.userId) throw new Error("Akses akun Anda sendiri hanya bisa diubah Sysadmin.");
    const db = supabaseServer();
    const { data: target, error: tErr } = await db.from("internal_role_users").select("id,role,username").eq("id", userId).maybeSingle();
    if (tErr) throw new Error(tErr.message);
    if (!target) throw new Error("Akun tidak ditemukan.");
    if (target.role === "sysadmin") throw new Error("Akun Sysadmin tidak bisa diatur dari sini.");
    if ((await readGrantorFlags()).has(userId)) throw new Error("Akun pemberi akses lain hanya bisa diatur Sysadmin.");
    const home = target.role as InternalRole;
    const label = (r: InternalRole) => INTERNAL_ACCOUNTS.find((a) => a.role === r)?.label ?? r;

    const requested = new Map<InternalRole, ModulePerms | null>();
    for (const g of grants) {
      if (!INTERNAL_ACCOUNTS.some((a) => a.role === g.role)) throw new Error("Modul tidak dikenali.");
      if (g.role === "sysadmin") throw new Error("Modul Sysadmin tidak bisa diberikan.");
      if (requested.has(g.role)) throw new Error("Modul dobel di daftar.");
      requested.set(g.role, g.perms.r ? { c: !!g.perms.c, r: true, u: !!g.perms.u, d: !!g.perms.d } : null);
    }
    const reqVendors = new Map<string, boolean>();
    for (const g of dedupeVendorGrants(vendorGrants)) reqVendors.set(g.vendorId, g.canWrite);

    const { rows, available } = await readModuleRows([userId]);
    if (!available) throw new Error("Tabel izin belum ada -- jalankan migration 0094_internal_user_modules.sql di Supabase dulu.");
    const vendorTable = await readVendorAccessRows([userId]);
    if (reqVendors.size > 0 && !vendorTable.available) throw new Error("Tabel akses vendor belum ada -- jalankan migration 0107_delegasi_akses_dan_pengawas_vendor.sql di Supabase dulu.");
    const beforeModules = effectiveModules(home, rows.get(userId));
    const current = new Map<InternalRole, ModulePerms>(beforeModules.map((g) => [g.role, g.perms]));
    const beforeVendors = vendorGrantsOf(vendorTable.rows.get(userId));
    const currentVendors = new Map(beforeVendors.map((g) => [g.vendorId, g.canWrite]));

    // Modul & vendor: aturan lengkap ada di lib/auth/grantorRules.ts (fungsi murni, diuji terpisah).
    const finalModules = resolveGrantorModules({ home, current, requested, held: me.modules, label });
    const finalVendors = resolveGrantorVendors({ current: currentVendors, requested: reqVendors, held: me.vendors });

    await writeUserModules(db, userId, finalModules);
    if (vendorTable.available) await writeUserVendorAccess(db, userId, finalVendors);
    await writeAuditLog(
      "GRANTOR_SET_USER_ACCESS",
      "internal_role_users",
      userId,
      `[oleh pemberi akses ${me.username}] ${reason.trim()}`,
      { modules: beforeModules, vendorAccess: beforeVendors },
      { modules: finalModules.map((g) => ({ role: g.role, ...g.perms })), vendorAccess: finalVendors }
    );
  });
}

export async function sysadminAddInternalRoleUserAction(input: { role: InternalRole; username: string; name: string; password: string }, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    if (!INTERNAL_ACCOUNTS.some((a) => a.role === input.role)) throw new Error("Modul tidak dikenali.");
    const username = input.username.trim();
    if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username)) throw new Error("Username 3-32 karakter, huruf/angka/titik/garis (tanpa spasi).");
    if (!input.name.trim()) throw new Error("Nama wajib diisi.");
    if (input.password.length < 6) throw new Error("Password minimal 6 karakter.");
    const db = supabaseServer();
    const { data: existing } = await db.from("internal_role_users").select("id").ilike("username", username).maybeSingle();
    if (existing) throw new Error(`Username "${username}" sudah dipakai -- pilih username lain.`);
    const id = await nextReadableId("IRU");
    const hash = await bcrypt.hash(input.password, 10);
    const { error } = await db.from("internal_role_users").insert({ id, role: input.role, username, name: input.name.trim(), password_hash: hash, active: true });
    if (error) throw new Error(error.message);
    await savePasswordCopy("internal_role_users", id, input.password);
    await writeAuditLog("ADD_INTERNAL_ROLE_USER", "internal_role_users", id, reason.trim(), null, { role: input.role, username, name: input.name.trim() });
  });
}

export async function sysadminUpdateInternalRoleUserAction(id: string, patch: { name?: string; active?: boolean }, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: before, error: fetchErr } = await db.from("internal_role_users").select("name,active").eq("id", id).maybeSingle();
    if (fetchErr) throw new Error(fetchErr.message);
    if (!before) throw new Error("Anggota tim tidak ditemukan.");
    const p: Record<string, unknown> = {};
    if (patch.name !== undefined) {
      if (!patch.name.trim()) throw new Error("Nama wajib diisi.");
      p.name = patch.name.trim();
    }
    if (patch.active !== undefined) p.active = patch.active;
    const { error } = await db.from("internal_role_users").update(p).eq("id", id);
    if (error) throw new Error(error.message);
    await writeAuditLog("UPDATE_INTERNAL_ROLE_USER", "internal_role_users", id, reason.trim(), before, patch);
  });
}

export async function sysadminResetInternalRoleUserPasswordAction(id: string, newPassword: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    if (newPassword.length < 6) throw new Error("Password minimal 6 karakter.");
    const db = supabaseServer();
    const { data: row } = await db.from("internal_role_users").select("id,username").eq("id", id).maybeSingle();
    if (!row) throw new Error("Anggota tim tidak ditemukan.");
    const hash = await bcrypt.hash(newPassword, 10);
    const { error } = await db.from("internal_role_users").update({ password_hash: hash }).eq("id", id);
    if (error) throw new Error(error.message);
    await savePasswordCopy("internal_role_users", id, newPassword);
    await writeAuditLog("RESET_INTERNAL_ROLE_USER_PASSWORD", "internal_role_users", id, reason.trim(), null, { username: row.username });
  });
}

/** "Lihat Password" -- owner 2026-10-06 (lihat lib/auth/password-vault.ts). `password` null =
 *  salinan belum tersimpan (password di-set SEBELUM fitur ini, atau masih dari env var) -- cukup
 *  di-set/di-reset sekali supaya bisa dilihat. Tiap tampil tercatat di sysadmin_audit_log (siapa
 *  yang melihat, akun mana -- passwordnya sendiri TIDAK ikut dicatat). */
export async function sysadminRevealPasswordAction(kind: "internal_account" | "internal_user" | "vendor", id: string): Promise<ActionResult<{ password: string | null }>> {
  return toActionResult(async () => {
    await requireSysadmin();
    const table = kind === "internal_account" ? "internal_accounts" : kind === "internal_user" ? "internal_role_users" : "vendors_produksi";
    const res = await readPasswordCopy(table, id);
    if (!res.found && kind !== "internal_account") throw new Error("Akun tidak ditemukan.");
    await writeAuditLog("REVEAL_PASSWORD", table, id, "Lihat password", null, { shown: res.password != null });
    return { password: res.password };
  });
}

export async function sysadminDeleteInternalRoleUserAction(id: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: before } = await db.from("internal_role_users").select("username,name,role").eq("id", id).maybeSingle();
    if (!before) throw new Error("Anggota tim tidak ditemukan.");
    const { error } = await db.from("internal_role_users").delete().eq("id", id);
    if (error) throw new Error(error.message);
    await writeAuditLog("DELETE_INTERNAL_ROLE_USER", "internal_role_users", id, reason.trim(), before, null);
  });
}

// =========================================================================
// Batalkan PO (Material & Produksi) -- "just in case ada kesalahan data"
// =========================================================================

export async function sysadminCancelMaterialPoAction(poId: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: po, error: fetchErr } = await db.from("material_pos").select("*").eq("id", poId).maybeSingle();
    if (fetchErr) throw new Error(fetchErr.message);
    if (!po) throw new Error("PO Material tidak ditemukan.");
    if (po.status === "CANCELLED") throw new Error("PO ini sudah dibatalkan.");
    const { error } = await db.from("material_pos").update({ status: "CANCELLED" }).eq("id", poId);
    if (error) throw new Error(error.message);
    await writeAuditLog(
      "CANCEL_MATERIAL_PO",
      "material_pos",
      poId,
      reason.trim(),
      { status: po.status, approved: po.approved, invoicedRolls: po.invoiced_rolls },
      { status: "CANCELLED" }
    );
    await notifyAffected(`PO Material ${poId} (${po.mrp_id}) dibatalkan Sysadmin — alasan: ${reason.trim()}.`, ["procurement", "finance"]);
    // Vendor produksi tujuan baru relevan kalau PO-nya sudah approved (sebelumnya belum tampil di "PO Material Saya").
    if (po.approved && po.vendor_produksi) {
      await notifyAffected(`PO Material ${poId} (${po.mrp_id}) dibatalkan Sysadmin — alasan: ${reason.trim()}.`, ["vendorMaklon"], po.vendor_produksi);
    }
    // Catatan penting (didokumentasikan ke user, bukan cuma komentar): aksi ini HANYA menandai PO
    // sebagai dibatalkan (dikeluarkan dari daftar aktif/approval/Finance) -- roll/invoice bahan yang
    // SUDAH tercatat (raw_material_invoices dkk, kalau po.invoiced_rolls > 0) TIDAK ikut dibatalkan/
    // dihapus otomatis, karena membongkarnya bisa merusak jejak HPP & fisik bahan yang mungkin sudah
    // benar-benar diterima vendor. Kalau roll itu memang salah, hapus/koreksi manual di data terkait.
  });
}

/** Batalkan PO Produksi (maklon) -- reuse mekanisme "Close PO" yang sudah ada (migration 0016,
 *  `closed_at`/`close_reason`, dipakai closePoWithReasonAction) alih-alih bikin status baru:
 *  MaklonPO tidak punya enum 'CANCELLED', dan `closedAt` SUDAH dibaca di seluruh app (derive.ts)
 *  sebagai "PO ini mati, tidak ada lagi produksi/pengiriman baru untuk warna manapun di situ". */
export async function sysadminCancelMaklonPoAction(poId: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: po, error: fetchErr } = await db.from("maklon_pos").select("*").eq("id", poId).maybeSingle();
    if (fetchErr) throw new Error(fetchErr.message);
    if (!po) throw new Error("PO Produksi tidak ditemukan.");
    if (po.closed_at) throw new Error("PO ini sudah ditutup/dibatalkan sebelumnya.");
    const { error } = await db.from("maklon_pos").update({ closed_at: new Date().toISOString().slice(0, 10), close_reason: `[SYSADMIN] ${reason.trim()}` }).eq("id", poId);
    if (error) throw new Error(error.message);
    await writeAuditLog("CANCEL_MAKLON_PO", "maklon_pos", poId, reason.trim(), { status: po.status, approved: po.approved, closedAt: po.closed_at }, { closedAt: "now" });
    await notifyAffected(`PO Produksi ${poId} (${po.mrp_id}) dibatalkan Sysadmin — alasan: ${reason.trim()}.`, ["procurement", "finance"]);
    if (po.approved && po.vendor_produksi) {
      await notifyAffected(`PO Produksi ${poId} (${po.mrp_id}) dibatalkan Sysadmin — alasan: ${reason.trim()}. Tidak ada lagi produksi/pengiriman baru untuk PO ini.`, ["vendorMaklon"], po.vendor_produksi);
    }
  });
}

// =========================================================================
// Log audit (read-only)
// =========================================================================

export type AuditLogRow = { id: string; action: string; targetType: string; targetId: string; reason: string; before: unknown; after: unknown; createdAt: string };

export async function listAuditLogAction(limit = 200): Promise<ActionResult<AuditLogRow[]>> {
  return toActionResult(async () => {
    await requireSysadmin();
    const { data, error } = await supabaseServer().from("sysadmin_audit_log").select("*").order("created_at", { ascending: false }).limit(limit);
    if (error) throw new Error(error.message);
    return (data ?? []).map((r) => ({ id: r.id, action: r.action, targetType: r.target_type, targetId: r.target_id, reason: r.reason, before: r.before, after: r.after, createdAt: r.created_at }));
  });
}

// Dipakai halaman "Batalkan PO" untuk mencari 1 PO tanpa menarik snapshot 32-tabel penuh.
export async function findMaterialPoAction(poId: string): Promise<ActionResult<{ id: string; mrpId: string; supplier: string; amount: number; status: string; approved: boolean } | null>> {
  return toActionResult(async () => {
    await requireSysadmin();
    const { data, error } = await supabaseServer().from("material_pos").select("id,mrp_id,supplier,amount,status,approved").eq("id", poId.trim()).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return null;
    return { id: data.id, mrpId: data.mrp_id, supplier: data.supplier, amount: Number(data.amount), status: data.status, approved: data.approved };
  });
}

export async function findMaklonPoAction(poId: string): Promise<ActionResult<{ id: string; mrpId: string; vendorProduksi: string; amount: number; status: string; approved: boolean; closedAt?: string } | null>> {
  return toActionResult(async () => {
    await requireSysadmin();
    const { data, error } = await supabaseServer().from("maklon_pos").select("id,mrp_id,vendor_produksi,amount,status,approved,closed_at").eq("id", poId.trim()).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return null;
    return { id: data.id, mrpId: data.mrp_id, vendorProduksi: data.vendor_produksi, amount: Number(data.amount), status: data.status, approved: data.approved, closedAt: data.closed_at ?? undefined };
  });
}

// =========================================================================
// Perbaiki status invoice material -- "kembalikan ke semula" untuk salah klik
// aksi status (owner 2026-09-28, kasus nyata: "Set Delivery" ke-klik di batch
// PV yang salah gara-gara bug status ikut-ikutan antar batch, lihat fix di
// app/procurement/material-tracking/page.tsx). Granular per BATCH (raw_material_invoice),
// bukan per PO -- 1 PO bisa punya banyak batch PV, dan owner cuma mau kembalikan
// SEBAGIAN yang salah, bukan semuanya. Baru dukung 1 langkah: DELIVERY -> PAID
// (batal "Set Delivery") -- ini kasus paling umum & paling aman (1 kolom timestamp,
// tanpa efek samping ke data lain). Langkah lain (RECEIVING -> DELIVERY dkk)
// menyentuh raw_material_invoice_rolls per-roll & progres vendor, BELUM dibuatkan
// jalur revert-nya (lebih berisiko, menyusul kalau memang dibutuhkan).
// =========================================================================

export type SysadminInvoiceBatchRow = {
  id: string;
  poId: string;
  mrpId: string;
  kodeTransaksi: string;
  status: string;
  qtyReady: number;
  totalBiaya: number;
  deliveredAt: string | null;
  /** true = batch ini status DELIVERY, bisa dikembalikan ke PAID lewat aksi di bawah. */
  revertible: boolean;
};

/** Cari semua batch PV (raw_material_invoices) untuk 1 No PO Material -- dipakai halaman
 *  "Perbaiki Status Invoice" supaya Sysadmin bisa pilih SEBAGIAN batch (bukan 1 PO utuh). */
export async function findMaterialInvoicesForPoAction(poId: string): Promise<ActionResult<SysadminInvoiceBatchRow[]>> {
  return toActionResult(async () => {
    await requireSysadmin();
    const { data, error } = await supabaseServer()
      .from("raw_material_invoices")
      .select("id,po_id,mrp_id,kode_transaksi,status,qty_ready,total_biaya,delivered_at")
      .eq("po_id", poId.trim())
      .order("booked_at");
    if (error) throw new Error(error.message);
    return (data ?? []).map((r) => ({
      id: r.id,
      poId: r.po_id,
      mrpId: r.mrp_id,
      kodeTransaksi: r.kode_transaksi,
      status: r.status,
      qtyReady: r.qty_ready,
      totalBiaya: Number(r.total_biaya ?? 0),
      deliveredAt: r.delivered_at,
      revertible: r.status === "DELIVERY",
    }));
  });
}

/** Kembalikan batch (status DELIVERY) ke PAID -- batal "Set Delivery". Batch yang statusnya
 *  bukan DELIVERY dilewati diam-diam (bukan error) -- pemanggil (UI) sudah menyaring lewat
 *  `revertible`, ini jaring pengaman kedua kalau data berubah di antara load & submit. */
export async function sysadminRevertInvoiceDeliveryAction(invoiceIds: string[], reason: string): Promise<ActionResult<{ reverted: number; skipped: number }>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    if (invoiceIds.length === 0) throw new Error("Pilih minimal 1 batch.");
    const db = supabaseServer();
    const { data: rows, error } = await db.from("raw_material_invoices").select("id,status,delivered_at,po_id,mrp_id,destination_vendor,early_release,paid_at").in("id", invoiceIds);
    if (error) throw new Error(error.message);
    let reverted = 0;
    let skipped = 0;
    for (const r of rows ?? []) {
      if (r.status !== "DELIVERY") {
        skipped++;
        continue;
      }
      // Batch "terima lebih awal" yang belum dibayar kembali ke INVOICED (bukan PAID -- memang belum dibayar) dan dispensasinya dicabut.
      const unpaidEarly = !!r.early_release && !r.paid_at;
      const nextStatus = unpaidEarly ? "INVOICED" : "PAID";
      const { error: updErr } = await db
        .from("raw_material_invoices")
        .update(unpaidEarly ? { status: nextStatus, delivered_at: null, early_release: false } : { status: nextStatus, delivered_at: null })
        .eq("id", r.id);
      if (updErr) throw new Error(`Gagal mengembalikan ${r.id}: ${updErr.message}`);
      await writeAuditLog("REVERT_INVOICE_DELIVERY", "raw_material_invoices", r.id, reason.trim(), { status: r.status, deliveredAt: r.delivered_at, earlyRelease: !!r.early_release }, { status: nextStatus, deliveredAt: null });
      await notifyAffected(
        unpaidEarly
          ? `Batch ${r.id} (PO ${r.po_id}, ${r.mrp_id}) dikembalikan ke Invoiced oleh Sysadmin (dispensasi terima lebih awal dicabut) — alasan: ${reason.trim()}.`
          : `Status Delivery batch ${r.id} (PO ${r.po_id}, ${r.mrp_id}) dikembalikan ke Paid oleh Sysadmin — alasan: ${reason.trim()}. Silakan set Delivery ulang bila sudah benar.`,
        unpaidEarly ? ["procurement", "finance"] : ["procurement"]
      );
      if (r.destination_vendor) {
        await notifyAffected(`Batch material ${r.id} (PO ${r.po_id}) belum jadi dikirim — status Delivery dibatalkan Sysadmin (alasan: ${reason.trim()}). Batch hilang dari Good Receive sampai dikirim ulang.`, ["vendorMaklon"], r.destination_vendor);
      }
      reverted++;
    }
    return { reverted, skipped };
  });
}

// =========================================================================
// "Terima lebih awal" (owner 2026-11-05, migration 0089): bahan sudah fisik ada di vendor tetapi baru diproses di ERP, jadi vendor harus
// bisa Good Receive & input produksi walau invoice material belum dibayar. Sysadmin memajukan invoice terpilih dari INVOICED langsung ke
// DELIVERY dan menandainya `early_release`. Pembayaran Finance dan lampiran Procurement tetap bisa diisi setelahnya (belum dibayar =
// early_release && paid_at kosong, lihat invoiceAwaitingPayment di derive.ts).
// =========================================================================

/** Dispensasi PO (migration 0090): PO Material bertanda boleh dibuatkan Paying Voucher dan PO Produksi bertanda boleh "Mulai Produksi" oleh vendor
 *  walau approval PO belum selesai (bahan sudah ada di vendor). Approval PO tetap berjalan normal; Finance baru bisa membayar invoice-nya setelah PO Material approved. */
export type SysadminPoReleaseRow = {
  type: "MATERIAL" | "MAKLON";
  id: string;
  vendorProduksi: string;
  supplier: string;
  amount: number;
  status: string;
  approved: boolean;
  earlyRelease: boolean;
};

export async function findPosForEarlyReleaseAction(mrpId: string): Promise<ActionResult<SysadminPoReleaseRow[]>> {
  return toActionResult(async () => {
    await requireSysadmin();
    const db = supabaseServer();
    const [mat, mak] = await Promise.all([
      db.from("material_pos").select("id,vendor_produksi,supplier,amount,status,approved,early_release").eq("mrp_id", mrpId.trim()).neq("status", "CANCELLED").order("id"),
      db.from("maklon_pos").select("id,vendor_produksi,amount,status,approved,early_release,closed_at").eq("mrp_id", mrpId.trim()).order("id"),
    ]);
    if (mat.error) throw new Error(mat.error.message.includes("early_release") ? "Jalankan migration 0090 (kolom early_release di material_pos/maklon_pos) di Supabase dulu." : mat.error.message);
    if (mak.error) throw new Error(mak.error.message.includes("early_release") ? "Jalankan migration 0090 (kolom early_release di material_pos/maklon_pos) di Supabase dulu." : mak.error.message);
    return [
      ...(mat.data ?? []).map((p) => ({ type: "MATERIAL" as const, id: p.id, vendorProduksi: p.vendor_produksi, supplier: p.supplier ?? "", amount: Number(p.amount ?? 0), status: p.status, approved: !!p.approved, earlyRelease: !!p.early_release })),
      ...(mak.data ?? []).filter((p) => !p.closed_at).map((p) => ({ type: "MAKLON" as const, id: p.id, vendorProduksi: p.vendor_produksi, supplier: "", amount: Number(p.amount ?? 0), status: p.status, approved: !!p.approved, earlyRelease: !!p.early_release })),
    ];
  });
}

/** Pasang / cabut dispensasi di PO terpilih. Memasang hanya untuk PO yang belum approved (yang sudah approved tidak perlu dispensasi). */
export async function sysadminSetPoEarlyReleaseAction(items: { type: "MATERIAL" | "MAKLON"; id: string }[], enable: boolean, reason: string): Promise<ActionResult<{ changed: number; skipped: number }>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    if (items.length === 0) throw new Error("Pilih minimal 1 PO.");
    const db = supabaseServer();
    let changed = 0;
    let skipped = 0;
    for (const it of items) {
      const table = it.type === "MATERIAL" ? "material_pos" : "maklon_pos";
      const { data: po, error } = await db.from(table).select("id,mrp_id,vendor_produksi,approved,early_release").eq("id", it.id).maybeSingle();
      if (error) throw new Error(error.message.includes("early_release") ? "Jalankan migration 0090 (kolom early_release di material_pos/maklon_pos) di Supabase dulu." : error.message);
      if (!po || (enable && (po.approved || po.early_release)) || (!enable && !po.early_release)) {
        skipped++;
        continue;
      }
      const { error: updErr } = await db.from(table).update({ early_release: enable }).eq("id", it.id);
      if (updErr) throw new Error(`Gagal memproses ${it.id}: ${updErr.message}`);
      await writeAuditLog(enable ? "PO_EARLY_RELEASE_ON" : "PO_EARLY_RELEASE_OFF", table, it.id, reason.trim(), { earlyRelease: !!po.early_release }, { earlyRelease: enable });
      changed++;
      await notifyAffected(
        enable
          ? `PO ${it.id} (${po.mrp_id}) diberi dispensasi Sysadmin: ${it.type === "MATERIAL" ? "boleh dibuatkan Paying Voucher" : "vendor boleh Mulai Produksi"} sebelum approval PO selesai — alasan: ${reason.trim()}. Approval PO tetap berjalan normal.`
          : `Dispensasi PO ${it.id} (${po.mrp_id}) dicabut Sysadmin — alasan: ${reason.trim()}.`,
        ["procurement", "finance"]
      );
    }
    return { changed, skipped };
  });
}

export type SysadminMrpInvoiceRow = {
  id: string;
  poId: string;
  kodeTransaksi: string;
  supplier: string;
  destinationVendor: string;
  status: string;
  totalBiaya: number;
  earlyRelease: boolean;
  paidAt: string | null;
  /** true = masih INVOICED dan punya vendor tujuan, bisa diberi dispensasi. */
  releasable: boolean;
};

/** Semua batch PV material untuk 1 No MRP (lintas PO/supplier/vendor) -- dipakai bagian "Terima Lebih Awal" di halaman Kembalikan Data. */
export async function findMaterialInvoicesForMrpAction(mrpId: string): Promise<ActionResult<SysadminMrpInvoiceRow[]>> {
  return toActionResult(async () => {
    await requireSysadmin();
    const { data, error } = await supabaseServer()
      .from("raw_material_invoices")
      .select("id,po_id,kode_transaksi,supplier,destination_vendor,status,total_biaya,early_release,paid_at")
      .eq("mrp_id", mrpId.trim())
      .order("booked_at");
    if (error) throw new Error(error.message.includes("early_release") ? "Jalankan migration 0089 (kolom early_release) di Supabase dulu." : error.message);
    return (data ?? []).map((r) => ({
      id: r.id,
      poId: r.po_id,
      kodeTransaksi: r.kode_transaksi ?? "",
      supplier: r.supplier ?? "",
      destinationVendor: r.destination_vendor ?? "",
      status: r.status,
      totalBiaya: Number(r.total_biaya ?? 0),
      earlyRelease: !!r.early_release,
      paidAt: r.paid_at ?? null,
      releasable: r.status === "INVOICED" && !!r.destination_vendor,
    }));
  });
}

/** Majukan batch INVOICED ke DELIVERY sebelum dibayar (dispensasi). Batch yang bukan INVOICED dilewati (jaring pengaman kedua; UI sudah menyaring). */
export async function sysadminReleaseInvoicesEarlyAction(invoiceIds: string[], reason: string): Promise<ActionResult<{ released: number; skipped: number }>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    if (invoiceIds.length === 0) throw new Error("Pilih minimal 1 batch.");
    const db = supabaseServer();
    const { data: rows, error } = await db.from("raw_material_invoices").select("id,status,po_id,mrp_id,destination_vendor,supplier,total_biaya").in("id", invoiceIds);
    if (error) throw new Error(error.message);
    const deliveredAt = localDateString(new Date());
    let released = 0;
    let skipped = 0;
    const vendorsByMrp = new Map<string, Set<string>>();
    for (const r of rows ?? []) {
      if (r.status !== "INVOICED" || !r.destination_vendor) {
        skipped++;
        continue;
      }
      const { error: updErr } = await db
        .from("raw_material_invoices")
        .update({ status: "DELIVERY", delivered_at: deliveredAt, early_release: true })
        .eq("id", r.id)
        .eq("status", "INVOICED");
      if (updErr) throw new Error(updErr.message.includes("early_release") ? "Jalankan migration 0089 (kolom early_release) di Supabase dulu." : `Gagal memproses ${r.id}: ${updErr.message}`);
      await writeAuditLog("RELEASE_INVOICE_EARLY", "raw_material_invoices", r.id, reason.trim(), { status: r.status }, { status: "DELIVERY", deliveredAt, earlyRelease: true, unpaid: true });
      const set = vendorsByMrp.get(r.mrp_id) ?? new Set<string>();
      set.add(r.destination_vendor);
      vendorsByMrp.set(r.mrp_id, set);
      released++;
    }
    for (const [mrpId, vendors] of vendorsByMrp) {
      await notifyAffected(`Sysadmin mengizinkan material ${mrpId} diterima lebih awal (invoice belum dibayar) — alasan: ${reason.trim()}. Finance tetap perlu membayar invoicenya; Procurement lengkapi lampiran.`, ["finance", "procurement"]);
      for (const vendorId of vendors) {
        await notifyAffected(`Material ${mrpId} sudah bisa Anda terima di Good Receive dan diproduksi.`, ["vendorMaklon"], vendorId);
      }
    }
    return { released, skipped };
  });
}

// =========================================================================
// Koreksi pembayaran Finance -- "salah klik Bayar / salah upload bukti, kembalikan supaya bisa
// diproses ulang" (owner 2026-09-29, modul Finance). Semuanya MUNDUR SATU LANGKAH ke status
// sebelum langkah itu, dan hanya kalau langkah berikutnya belum terjadi. Bukti pembayaran yang
// sudah diupload TIDAK dihapus (sama seperti "Batalkan Bayar" bawaan Finance: file itu jejak audit
// dan akan ditimpa upload berikutnya).
// =========================================================================

/** Batalkan pembayaran invoice material: PAID -> INVOICED (Finance bisa bayar ulang). Menolak kalau
 *  invoice sudah lanjut (Delivery dst -- Procurement harus mengembalikan Delivery dulu) atau kalau
 *  invoice ini PV pengganti klaim (terikat ledger kredit/debit klaim). `releaseDeposit` juga
 *  menghapus baris DEBIT deposit yang dipakai membayar invoice ini (hasil applyVendorDepositAction),
 *  supaya saldo supplier pulih dan tidak terpotong dua kali saat dibayar ulang. */
export async function sysadminRevertMaterialInvoicePaidAction(invoiceId: string, releaseDeposit: boolean, reason: string): Promise<ActionResult<{ depositReleased: number }>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: inv, error } = await db.from("raw_material_invoices").select("id,po_id,mrp_id,status,paid_at,source_claim_id,total_biaya").eq("id", invoiceId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!inv) throw new Error("Invoice tidak ditemukan.");
    if (inv.source_claim_id) throw new Error("Invoice ini PV pengganti klaim -- pembayarannya terikat ledger deposit klaim, tidak bisa dikembalikan dari sini.");
    if (inv.status === "INVOICED") throw new Error("Invoice ini belum dibayar.");
    if (inv.status !== "PAID") throw new Error(`Invoice sudah berstatus ${inv.status} (lanjut setelah pembayaran) -- kembalikan langkah setelahnya dulu (mis. Kembalikan Delivery di Material Tracking).`);

    let depositRows: { id: string; supplier: string; amount: number }[] = [];
    if (releaseDeposit) {
      const { data: rows, error: depErr } = await db.from("vendor_deposits").select("id,supplier,amount").eq("kind", "DEBIT").eq("source_invoice_id", invoiceId);
      if (depErr) throw new Error(depErr.message);
      depositRows = (rows ?? []).map((r) => ({ id: r.id, supplier: r.supplier, amount: Number(r.amount) }));
    }
    const { error: updErr } = await db.from("raw_material_invoices").update({ status: "INVOICED", paid_at: null }).eq("id", invoiceId);
    if (updErr) throw new Error(updErr.message);
    if (depositRows.length > 0) {
      const { error: delErr } = await db.from("vendor_deposits").delete().in("id", depositRows.map((r) => r.id));
      if (delErr) throw new Error(`Status invoice sudah dikembalikan, tapi gagal memulihkan saldo deposit: ${delErr.message}`);
    }
    await writeAuditLog(
      "REVERT_MATERIAL_INVOICE_PAID",
      "raw_material_invoices",
      invoiceId,
      reason.trim(),
      { status: inv.status, paidAt: inv.paid_at, depositDebits: depositRows },
      { status: "INVOICED", paidAt: null, depositReleased: depositRows.length }
    );
    const depositNote = depositRows.length > 0 ? ` Saldo deposit yang terpakai (${depositRows.length} baris) dipulihkan.` : "";
    await notifyAffected(
      `Pembayaran invoice ${invoiceId} (PO ${inv.po_id}, ${inv.mrp_id}) dibatalkan Sysadmin — alasan: ${reason.trim()}. Status kembali ke Invoiced; silakan proses bayar ulang.${depositNote}`,
      ["finance", "procurement"]
    );
    return { depositReleased: depositRows.length };
  });
}

/** Batalkan pembayaran invoice vendor produksi (per pcs): PAID -> APPROVED. Bongkar Koli yang sudah
 *  dilakukan Warehouse TIDAK ikut dibatalkan (itu gate satu arah, HPP sudah tercatat); yang belum
 *  dibongkar tertahan lagi sampai invoice dibayar ulang. `mrpId` (invoice multi-MRP, migration 0096):
 *  hanya pembayaran MRP itu yang dibatalkan, invoice boleh masih berstatus dibayar sebagian. */
export async function sysadminRevertVendorInvoicePaidAction(invoiceId: string, reason: string, mrpId?: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const [inv] = await loadVendorInvoicesForParts(db, [invoiceId]);
    if (!inv) throw new Error("Invoice vendor tidak ditemukan.");
    const part = mrpId && isSplitInvoice(inv) ? vendorInvoiceParts(inv).find((p) => p.mrpId === mrpId) : undefined;
    // Bagian yang punya baris bayar sendiri dibatalkan per MRP; invoice lama (lunas sebelum pemisahan) dibatalkan seluruhnya.
    const perMrp = !!part && part.proofKey === part.key;
    if (!perMrp && vendorInvoiceParts(inv).some((p) => p.split && p.paid && p.proofKey === p.key)) throw new Error("Invoice ini dibayar per MRP -- pilih pembayaran MRP yang dibatalkan.");
    if (perMrp ? !part.paid : inv.status !== "PAID") throw new Error(`Invoice ini berstatus ${inv.status}, bukan PAID -- tidak ada pembayaran yang bisa dibatalkan.`);
    const { error: updErr } = await db
      .from("vendor_invoices")
      .update({ status: "APPROVED", paid_at: null, bukti_bayar_at: null, bukti_bayar_file_name: null })
      .eq("id", invoiceId);
    if (updErr) throw new Error(updErr.message);
    await db.from("vendor_invoices").update({ paid_by: null }).eq("id", invoiceId); // PIC pembayaran (migration 0082), best-effort
    // Bukti pembayaran lama ikut dihapus (best-effort): pembayaran ulang wajib melampirkan bukti baru (migration 0075).
    // File tambahan (migration 0080) ikut dihapus; tabelnya mungkin belum ada, jadi kegagalannya diabaikan.
    if (perMrp) {
      const cleared = await db
        .from("vendor_invoice_mrp_payments")
        .update({ paid_at: null, paid_by: null, bukti_bayar_at: null, bukti_bayar_file_name: null })
        .eq("invoice_id", invoiceId)
        .eq("mrp_id", part.mrpId);
      if (cleared.error) throw new Error(partTableError(cleared.error.message));
      await db.from("vendor_invoice_mrp_proofs").delete().eq("invoice_id", invoiceId).eq("mrp_id", part.mrpId);
      await db.from("attachment_files").delete().eq("kind", "VENDOR_INVOICE_PROOF").eq("ref_id", part.key);
    } else {
      await db.from("vendor_invoice_payment_proofs").delete().eq("invoice_id", invoiceId);
      await db.from("attachment_files").delete().eq("kind", "VENDOR_INVOICE_PROOF").eq("ref_id", invoiceId);
    }
    const what = perMrp ? `invoice vendor ${invoiceId} bagian ${part.mrpId}` : `invoice vendor ${invoiceId}`;
    await writeAuditLog("REVERT_VENDOR_INVOICE_PAID", "vendor_invoices", invoiceId, reason.trim(), { status: inv.status, paidAt: perMrp ? part.paidAt : inv.paidAt, mrpId: perMrp ? part.mrpId : undefined }, { status: "APPROVED", paidAt: null });
    await notifyAffected(`Pembayaran ${what} dibatalkan Sysadmin — alasan: ${reason.trim()}. Menunggu pembayaran Finance lagi.`, ["finance", "procurement"]);
    await notifyAffected(`Pembayaran ${what} dibatalkan Sysadmin (alasan: ${reason.trim()}). Menunggu pembayaran lagi.`, ["vendorMaklon"], inv.vendorProduksi);
  });
}

/** Invoice Ekspedisi (migration 0088) dimundurkan satu langkah: PAID -> SUBMITTED (bukti bayar dihapus, Finance bayar ulang), SUBMITTED -> DRAFT (kembali ke Procurement), atau
 *  DRAFT -> NONE (validasi dibuang; ongkir HPP resi itu kembali ke tarif master). No resi yang sudah disesuaikan TIDAK dikembalikan otomatis. */
export async function sysadminRevertEkspedisiInvoiceAction(key: string, from: "PAID" | "SUBMITTED" | "DRAFT", reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(key)) throw new Error("Kunci resi tidak valid.");
    const db = supabaseServer();
    const cols = "id,mrp_id,vendor_produksi,resi_group_id,ekspedisi_invoice";
    // Satu grup resi, ditambah (invoice gabungan) semua koli yang membawa groupKey ini.
    const [base, merged] = await Promise.all([db.from("delivery_kolis").select(cols).or(`resi_group_id.eq.${key},id.eq.${key}`), db.from("delivery_kolis").select(cols).eq("ekspedisi_invoice->>groupKey", key)]);
    if (base.error) throw new Error(base.error.message);
    if (merged.error) throw new Error(merged.error.message);
    const byId = new Map<string, NonNullable<typeof base.data>[number]>();
    for (const r of base.data ?? []) if ((r.resi_group_id ?? r.id) === key) byId.set(r.id, r);
    for (const r of merged.data ?? []) byId.set(r.id, r);
    const rows = Array.from(byId.values());
    if (rows.length === 0) throw new Error("Resi tidak ditemukan.");
    const inv = rows[0].ekspedisi_invoice as { status: string; noResi: string; biaya: number; depositUsed?: number; paidVia?: string } | null;
    if (!inv) throw new Error("Resi ini tidak punya invoice ekspedisi.");
    if (inv.status !== from) throw new Error(`Invoice ekspedisi ini berstatus ${inv.status}, bukan ${from} -- tidak bisa dimundurkan dari langkah itu.`);
    const ids = rows.map((r) => r.id);
    // Lunas seluruhnya lewat deposit (Procurement, migration 0100) tidak punya pembayaran Finance untuk dibatalkan: mundur langsung ke Tervalidasi dan potongan deposit
    // dikembalikan ke saldo ekspedisi. Invoice yang dibayar sebagian dengan deposit dan ditarik ke Tervalidasi juga mengembalikan potongannya.
    const viaDeposit = from === "PAID" && inv.paidVia === "DEPOSIT";
    const to = viaDeposit ? "DRAFT" : from === "PAID" ? "SUBMITTED" : from === "SUBMITTED" ? "DRAFT" : null;
    const refundDeposit = (viaDeposit || (from === "SUBMITTED" && to === "DRAFT")) && (inv.depositUsed ?? 0) > 0;
    const next = to
      ? viaDeposit
        ? { ...inv, status: to, paidBy: undefined, paidAt: undefined, paidVia: undefined, depositUsed: undefined, submittedBy: undefined, submittedAt: undefined, buktiCount: 0 }
        : from === "PAID"
          ? { ...inv, status: to, paidBy: undefined, paidAt: undefined, buktiCount: 0 }
          : { ...inv, status: to, submittedBy: undefined, submittedAt: undefined, depositUsed: undefined }
      : null;
    let refunded: Record<string, unknown>[] = [];
    if (refundDeposit) {
      const { data: del, error: delErr } = await db.from("ekspedisi_deposits").delete().eq("kind", "DEBIT").eq("source_key", key).select("*");
      if (delErr) throw new Error(delErr.message);
      refunded = del ?? [];
    }
    const { error: updErr } = await db.from("delivery_kolis").update({ ekspedisi_invoice: next }).in("id", ids);
    if (updErr) {
      if (refunded.length > 0) await db.from("ekspedisi_deposits").insert(refunded);
      throw new Error(updErr.message);
    }
    // Bukti bayar ikut dihapus kalau pembayaran dibatalkan; nota ikut dihapus kalau validasinya dibuang (best-effort, tabel attachment_files mungkin belum ada).
    if (from === "PAID" && !viaDeposit) await db.from("attachment_files").delete().eq("kind", "EKSPEDISI_BUKTI").eq("ref_id", key);
    if (from === "DRAFT") await db.from("attachment_files").delete().in("kind", ["EKSPEDISI_NOTA", "EKSPEDISI_BUKTI"]).eq("ref_id", key);
    await writeAuditLog("REVERT_EKSPEDISI_INVOICE", "delivery_kolis", key, reason.trim(), { status: from, noResi: inv.noResi, biaya: inv.biaya, depositUsed: inv.depositUsed, paidVia: inv.paidVia }, { status: to ?? "NONE", depositDikembalikan: refundDeposit ? inv.depositUsed : undefined });
    const rp = "Rp " + Math.round(inv.biaya).toLocaleString("id-ID");
    const label = from === "PAID" ? "Pembayaran invoice ekspedisi" : from === "SUBMITTED" ? "Pengajuan invoice ekspedisi" : "Validasi invoice ekspedisi";
    const after = to === "SUBMITTED" ? "Status kembali ke Diajukan; menunggu pembayaran Finance lagi." + (to === "SUBMITTED" && (inv.depositUsed ?? 0) > 0 ? " (potongan deposit tetap berlaku)" : "") : to === "DRAFT" ? "Status kembali ke Tervalidasi di Procurement." : "Validasi dibuang; ongkir HPP resi ini memakai tarif master lagi.";
    await notifyAffected(`${label} resi ${inv.noResi} (${rp}) dibatalkan Sysadmin — alasan: ${reason.trim()}. ${after}`, ["finance", "procurement"]);
  });
}

/** Mundurkan invoice PO Produksi FOB (maklon_invoices): PAID -> APPROVED (PO kembali ke DELIVERY, status
 *  sebelum dibayar) atau APPROVED -> SUBMITTED. Hanya invoice FOB -- invoice CMT arsip tidak menyimpan
 *  status PO sebelum bayar, jadi tidak aman dimundurkan otomatis. */
export async function sysadminRevertMaklonInvoiceAction(invoiceId: string, from: "PAID" | "APPROVED", reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: inv, error } = await db.from("maklon_invoices").select("id,maklon_po_id,vendor_produksi,status,approved_at,paid_at").eq("id", invoiceId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!inv) throw new Error("Invoice tidak ditemukan.");
    if (inv.status !== from) throw new Error(`Invoice ini berstatus ${inv.status}, bukan ${from} -- tidak bisa dimundurkan dari langkah itu.`);
    const { data: po, error: poErr } = await db.from("maklon_pos").select("id,is_fob,status").eq("id", inv.maklon_po_id).maybeSingle();
    if (poErr) throw new Error(poErr.message);
    if (!po?.is_fob) throw new Error("Hanya invoice PO Produksi FOB yang bisa dimundurkan dari sini (invoice CMT arsip tidak didukung).");

    if (from === "PAID") {
      if (po.status !== "FULLY_PAID") throw new Error(`PO Produksi berstatus ${po.status}, bukan FULLY_PAID -- pembayaran tidak bisa dimundurkan otomatis.`);
      const { error: e1 } = await db.from("maklon_invoices").update({ status: "APPROVED", paid_at: null }).eq("id", invoiceId);
      if (e1) throw new Error(e1.message);
      // Status PO sebelum dibayar selalu DELIVERY untuk FOB (lihat submitFobMaklonInvoiceAction).
      const { error: e2 } = await db.from("maklon_pos").update({ status: "DELIVERY" }).eq("id", po.id);
      if (e2) throw new Error(`Status invoice sudah dikembalikan, tapi gagal memulihkan status PO: ${e2.message}`);
    } else {
      const { error: e1 } = await db.from("maklon_invoices").update({ status: "SUBMITTED", approved_at: null }).eq("id", invoiceId);
      if (e1) throw new Error(e1.message);
    }
    const toStatus = from === "PAID" ? "APPROVED" : "SUBMITTED";
    await writeAuditLog(
      from === "PAID" ? "REVERT_MAKLON_INVOICE_PAID" : "REVERT_MAKLON_INVOICE_APPROVAL",
      "maklon_invoices",
      invoiceId,
      reason.trim(),
      { status: inv.status, approvedAt: inv.approved_at, paidAt: inv.paid_at, poStatus: po.status },
      { status: toStatus, poStatus: from === "PAID" ? "DELIVERY" : po.status }
    );
    const text = `Invoice PO Produksi FOB ${invoiceId} (PO ${inv.maklon_po_id}) dimundurkan Sysadmin ke ${toStatus} — alasan: ${reason.trim()}.`;
    await notifyAffected(text, ["finance"]);
    await notifyAffected(text, ["vendorMaklon"], inv.vendor_produksi);
  });
}

// =========================================================================
// Batalkan Rework (owner 2026-09-30, Reject/Rework vendor). reworkRejectSizeAction menulis SEPASANG
// baris production_results pada menit yang sama: (a) REJECT berqty NEGATIF di grup asal (note "Rework N
// pcs ke {lengan} size {size} ({usia})") dan (b) FG di grup tujuan (note "Rework dari {lengan} size
// {size} ({usia})"). Vendor TIDAK punya cara membatalkan rework yang salah pilih size/lengan. Koreksi ini
// menghapus KEDUANYA sehingga sisa reject grup asal kembali utuh. Pasangan dicari lewat recorded_at + isi
// note + qty/size yang cocok (tidak ada kolom penaut) -- kalau ada beberapa pasangan identik pada menit
// yang sama, salah satunya dihapus (keduanya setara). Ditolak kalau grup asal/tujuan sudah Final Produksi,
// atau hasil rework itu sudah masuk koli pengiriman (item kind REWORK).
// =========================================================================

export async function sysadminUndoReworkAction(fgResultId: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: fg, error } = await db
      .from("production_results")
      .select("id,group_key,mrp_id,vendor_produksi,warna,lengan,kind,note,usia,recorded_at,production_result_sizes(size,qty)")
      .eq("id", fgResultId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!fg) throw new Error("Baris rework tidak ditemukan (mungkin sudah dibatalkan).");
    const m = fg.kind === "FG" ? (fg.note ?? "").match(/^Rework dari (\S+) size (\S+)/) : null;
    if (!m) throw new Error("Baris ini bukan hasil Rework.");
    const fromLengan = m[1];
    const fromSize = m[2];
    const toSizeRow = (fg.production_result_sizes ?? [])[0];
    if (!toSizeRow || (fg.production_result_sizes ?? []).length !== 1) throw new Error("Data ukuran rework tidak lazim (bukan tepat 1 size) -- tidak bisa dibatalkan otomatis.");
    const qty = Number(toSizeRow.qty);

    const sourceGroupKey = `${fg.mrp_id}|${fg.warna}|${fromLengan}`;
    const { data: metas, error: metaErr } = await db.from("production_group_meta").select("group_key,done_at").in("group_key", [sourceGroupKey, fg.group_key]).eq("vendor_produksi", fg.vendor_produksi);
    if (metaErr) throw new Error(metaErr.message);
    if ((metas ?? []).some((g) => g.done_at)) throw new Error("Grup asal/tujuan rework sudah Final Produksi -- buka kunci Final dulu sebelum rework dibatalkan.");

    // Hasil rework yang SUDAH dikirim (item koli kind REWORK untuk warna/lengan tujuan) -- dibatalkan
    // akan membuat qty terkirim melebihi stok rework, jadi ditolak.
    const { data: kolis, error: koliErr } = await db.from("delivery_kolis").select("id").eq("mrp_id", fg.mrp_id).eq("vendor_produksi", fg.vendor_produksi);
    if (koliErr) throw new Error(koliErr.message);
    const koliIds = (kolis ?? []).map((k) => k.id);
    if (koliIds.length > 0) {
      const { count: shipped, error: shipErr } = await db
        .from("delivery_koli_items")
        .select("delivery_koli_id", { count: "exact", head: true })
        .in("delivery_koli_id", koliIds)
        .eq("kind", "REWORK")
        .eq("warna", fg.warna)
        .eq("lengan", fg.lengan);
      if (shipErr) throw new Error(shipErr.message);
      if ((shipped ?? 0) > 0) throw new Error("Hasil rework untuk warna/lengan ini sudah masuk koli pengiriman -- keluarkan dari koli (Batalkan pengiriman / Hapus koli) dulu.");
    }

    // Cari pasangan REJECT-nya.
    const expectedNote = `Rework ${qty} pcs ke ${fg.lengan} size ${toSizeRow.size} (${fg.usia ?? ""})`;
    const { data: candidates, error: candErr } = await db
      .from("production_results")
      .select("id,note,production_result_sizes(size,qty)")
      .eq("group_key", sourceGroupKey)
      .eq("vendor_produksi", fg.vendor_produksi)
      .eq("kind", "REJECT")
      .eq("recorded_at", fg.recorded_at);
    if (candErr) throw new Error(candErr.message);
    const reject = (candidates ?? []).find((c) => {
      const sizes = c.production_result_sizes ?? [];
      return c.note === expectedNote && sizes.length === 1 && sizes[0].size === fromSize && Number(sizes[0].qty) === -qty;
    });
    if (!reject) throw new Error("Pasangan baris reject untuk rework ini tidak ditemukan secara pasti -- tidak dibatalkan otomatis supaya tidak salah hapus.");

    const ids = [reject.id, fg.id];
    const { error: sizeErr } = await db.from("production_result_sizes").delete().in("production_result_id", ids);
    if (sizeErr) throw new Error(sizeErr.message);
    const { error: delErr } = await db.from("production_results").delete().in("id", ids);
    if (delErr) {
      // Pulihkan ukuran yang sudah terhapus supaya hasil tidak tertinggal tanpa size.
      await db.from("production_result_sizes").insert([
        { production_result_id: reject.id, size: fromSize, qty: -qty },
        { production_result_id: fg.id, size: toSizeRow.size, qty },
      ]);
      throw new Error(`Gagal membatalkan rework (data dikembalikan seperti semula): ${delErr.message}`);
    }
    await writeAuditLog(
      "UNDO_REWORK",
      "production_results",
      ids.join(","),
      reason.trim(),
      { fgResult: { id: fg.id, groupKey: fg.group_key, note: fg.note, usia: fg.usia, size: toSizeRow.size, qty }, rejectResult: { id: reject.id, groupKey: sourceGroupKey, note: reject.note, size: fromSize, qty: -qty } },
      { removed: true }
    );
    await notifyAffected(
      `Rework ${qty} pcs ${fg.warna} (${fromLengan} ${fromSize} → ${fg.lengan} ${toSizeRow.size}, MRP ${fg.mrp_id}) dibatalkan Sysadmin — alasan: ${reason.trim()}. Sisa reject kembali utuh; silakan rework ulang dengan size/lengan yang benar.`,
      ["vendorMaklon"],
      fg.vendor_produksi
    );
  });
}

// =========================================================================
// Koreksi invoice vendor di Procurement (owner 2026-09-30, Invoice & Payment vendor). Procurement hanya
// punya tombol "Setujui" (+ tambah denda/reward) tanpa cara mundur: (1) Sysadmin memundurkan status
// APPROVED/REVISION -> SUBMITTED supaya invoice bisa ditinjau & disetujui ulang (PAID harus dibatalkan
// dulu di Finance), (2) menghapus 1 item denda/reward yang salah input (hanya selagi invoice belum
// disetujui -- denda/reward ikut membentuk nilai yang dibayar). Pembatalan pembayaran ada di Finance.
// =========================================================================

export async function sysadminRevertVendorInvoiceStatusAction(invoiceId: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: inv, error } = await db.from("vendor_invoices").select("id,vendor_produksi,status,approved_at").eq("id", invoiceId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!inv) throw new Error("Invoice vendor tidak ditemukan.");
    if (inv.status === "PAID") throw new Error("Invoice ini sudah dibayar -- batalkan pembayarannya dulu di Finance (Payment Maklon) sebelum statusnya dimundurkan.");
    if (inv.status === "SUBMITTED") throw new Error("Invoice ini sudah berstatus menunggu review (SUBMITTED).");
    if ((await invoicesWithPaidPart(db, [invoiceId])).has(invoiceId)) throw new Error("Invoice ini sudah dibayar sebagian -- batalkan dulu pembayarannya di Finance (Payment Maklon) sebelum statusnya dimundurkan.");
    // Jatuh tempo / penanda transaksi per MRP ikut dibuang (tabel belum ada = diabaikan).
    await db.from("vendor_invoice_mrp_payments").delete().eq("invoice_id", invoiceId);
    const { error: updErr } = await db.from("vendor_invoices").update({ status: "SUBMITTED", approved_at: null }).eq("id", invoiceId);
    if (updErr) throw new Error(updErr.message);
    await writeAuditLog("REVERT_VENDOR_INVOICE_STATUS", "vendor_invoices", invoiceId, reason.trim(), { status: inv.status, approvedAt: inv.approved_at }, { status: "SUBMITTED", approvedAt: null });
    await notifyAffected(`Status invoice vendor ${invoiceId} dikembalikan Sysadmin dari ${inv.status} ke menunggu review — alasan: ${reason.trim()}. Silakan tinjau dan setujui ulang.`, ["procurement", "finance"]);
    await notifyAffected(`Status invoice ${invoiceId} dikembalikan Sysadmin ke menunggu review (alasan: ${reason.trim()}).`, ["vendorMaklon"], inv.vendor_produksi);
  });
}

export async function sysadminDeleteVendorInvoiceAdjustmentAction(adjustmentId: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: adj, error } = await db.from("vendor_invoice_adjustments").select("id,vendor_invoice_id,kind,label,amount,note").eq("id", adjustmentId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!adj) throw new Error("Item denda/reward tidak ditemukan (mungkin sudah dihapus).");
    const { data: inv, error: invErr } = await db.from("vendor_invoices").select("id,vendor_produksi,status").eq("id", adj.vendor_invoice_id).maybeSingle();
    if (invErr) throw new Error(invErr.message);
    if (!inv) throw new Error("Invoice induk tidak ditemukan.");
    if (inv.status === "APPROVED" || inv.status === "PAID") throw new Error(`Invoice ${inv.id} sudah ${inv.status} -- mundurkan statusnya ke menunggu review dulu sebelum item denda/reward dihapus.`);
    const { error: delErr } = await db.from("vendor_invoice_adjustments").delete().eq("id", adjustmentId);
    if (delErr) throw new Error(delErr.message);
    await purgeAdjustmentEvidence(db, [adjustmentId]);
    await writeAuditLog("DELETE_VENDOR_INVOICE_ADJUSTMENT", "vendor_invoice_adjustments", adjustmentId, reason.trim(), { adjustment: adj, invoiceStatus: inv.status }, { deleted: true });
    await notifyAffected(`Item ${adj.kind === "TIDAK_ADA" ? "catatan" : adjustmentKindLabel(adj.kind).toLowerCase()} “${adj.label}” pada invoice ${inv.id} dihapus Sysadmin — alasan: ${reason.trim()}. Nilai akhir invoice dihitung ulang.`, ["procurement"]);
    await notifyAffected(`Item “${adj.label}” pada invoice ${inv.id} dihapus Sysadmin (alasan: ${reason.trim()}). Nilai akhir invoice dihitung ulang.`, ["vendorMaklon"], inv.vendor_produksi);
  });
}

// =========================================================================
// Koreksi Pengiriman vendor produksi (owner 2026-09-30). Alur vendor: buat koli -> "Set Ekspedisi &
// Resi" (langsung berstatus terkirim, Warehouse diberi tahu) -> ajukan invoice -> Procurement setujui
// -> Finance bayar -> Warehouse bongkar. Vendor TIDAK bisa membatalkan resi yang salah (no resi,
// ekspedisi, berat, foto) begitu terkirim, dan tidak bisa menghapus koli. Dua koreksi Sysadmin:
//   1. Batalkan pengiriman 1 grup resi -- SEMUA koli di grup itu kembali ke "belum ada ekspedisi" supaya
//      vendor mengulang Set Ekspedisi & Resi dengan data benar. Hanya kalau belum diinvoice, belum
//      dibongkar Warehouse, dan belum dikonfirmasi WMS. Foto lampiran lama dibiarkan (tidak dihapus,
//      ditimpa upload berikutnya; penanda ekspedisi_note_at dikosongkan sehingga tidak tampil).
//   2. Hapus koli yang BELUM dikirim -- koli salah isi/kosong; roll kembali tersedia (pelacakan roll
//      dihitung dari item koli, jadi otomatis).
// =========================================================================

export async function sysadminUndoKoliShipmentAction(koliId: string, reason: string): Promise<ActionResult<{ kolis: number }>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: first, error } = await db.from("delivery_kolis").select("id,resi_group_id").eq("id", koliId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!first) throw new Error("Koli tidak ditemukan.");
    // Grup resi = semua koli dengan resi_group_id yang sama; koli lama tanpa grup = grup isi-dirinya-sendiri.
    const groupQuery = db.from("delivery_kolis").select("id,mrp_id,vendor_produksi,no_koli,ekspedisi,no_resi,berat_koli,delivered_at,resi_group_id,resi_invoiced_at,wms_received_at,ekspedisi_note");
    const { data: kolis, error: groupErr } = await (first.resi_group_id ? groupQuery.eq("resi_group_id", first.resi_group_id) : groupQuery.eq("id", koliId));
    if (groupErr) throw new Error(groupErr.message);
    const rows = kolis ?? [];
    if (rows.length === 0) throw new Error("Grup resi tidak ditemukan.");
    if (rows.some((r) => !r.delivered_at)) throw new Error("Grup ini belum dikirim -- tidak ada pengiriman yang bisa dibatalkan.");
    const invoiced = rows.find((r) => r.resi_invoiced_at);
    if (invoiced) throw new Error(`Koli ${invoiced.no_koli ?? invoiced.id} sudah diajukan invoice -- invoice vendornya harus dikembalikan/direvisi dulu di Procurement sebelum pengiriman dibatalkan.`);
    const wms = rows.find((r) => r.wms_received_at);
    if (wms) throw new Error(`Koli ${wms.no_koli ?? wms.id} sudah dikonfirmasi diterima di WMS -- pengiriman tidak bisa dibatalkan dari sini.`);
    const ids = rows.map((r) => r.id);
    const { count: receiptCount, error: rcErr } = await db.from("warehouse_receipt_kolis").select("id", { count: "exact", head: true }).in("delivery_koli_id", ids);
    if (rcErr) throw new Error(rcErr.message);
    if ((receiptCount ?? 0) > 0) throw new Error("Koli di grup ini sudah dibongkar Warehouse -- Batalkan bongkar koli dulu (Warehouse -> Riwayat Penerimaan).");
    // Good Receive Warehouse (migration 0094): barang yang sudah dikonfirmasi tiba di gudang tidak bisa "dibatalkan pengirimannya". Error baca (kolom belum ada) diabaikan.
    const { data: grRows, error: grErr } = await db.from("delivery_kolis").select("id,no_koli,gr_at").in("id", ids);
    const grDone = grErr ? undefined : (grRows ?? []).find((r) => r.gr_at);
    if (grDone) throw new Error(`Koli ${grDone.no_koli ?? grDone.id} sudah Good Receive di Warehouse -- batalkan Good Receive dulu (Warehouse -> Penerimaan) sebelum pengiriman dibatalkan.`);

    // Invoice Ekspedisi (migration 0088): yang sudah diajukan/dibayar harus dikembalikan dulu; yang masih tervalidasi dibuang bersama pengirimannya (HPP kembali ke tarif master).
    const { data: eksRows, error: eksErr } = await db.from("delivery_kolis").select("id,ekspedisi_invoice").in("id", ids);
    const eksInv = eksErr ? undefined : ((eksRows ?? []).find((r) => r.ekspedisi_invoice)?.ekspedisi_invoice as { status?: string; noResi?: string } | undefined);
    if (eksInv && eksInv.status !== "DRAFT") {
      throw new Error(`Resi ${eksInv.noResi ?? ""} sudah ${eksInv.status === "PAID" ? "dibayar Finance" : "diajukan ke Finance"} lewat Invoice Ekspedisi -- kembalikan invoice ekspedisinya dulu (Procurement: Tarik kembali; sudah lunas: koreksi Sysadmin) sebelum pengiriman dibatalkan.`);
    }
    const resiKey = rows[0].resi_group_id ?? rows[0].id;
    const { error: updErr } = await db
      .from("delivery_kolis")
      .update({ delivered_at: null, berat_koli: null, ekspedisi: "", ekspedisi_note: null, ekspedisi_note_at: null, no_resi: null, resi_group_id: null, ...(eksInv ? { ekspedisi_invoice: null } : {}) })
      .in("id", ids);
    if (updErr) throw new Error(updErr.message);
    if (eksInv) {
      await db.from("attachment_files").delete().in("kind", ["EKSPEDISI_NOTA", "EKSPEDISI_BUKTI"]).eq("ref_id", resiKey);
      // Invoice gabungan (beberapa pengiriman bernomor sama): angkanya tidak berlaku lagi setelah salah satu pengiriman dibatalkan, jadi koli pengiriman lain di invoice itu
      // juga kembali "belum divalidasi" (HPP-nya kembali ke tarif master sampai divalidasi ulang).
      const gk = (eksInv as { groupKey?: string }).groupKey;
      if (gk) {
        await db.from("delivery_kolis").update({ ekspedisi_invoice: null }).eq("ekspedisi_invoice->>groupKey", gk);
        await db.from("attachment_files").delete().in("kind", ["EKSPEDISI_NOTA", "EKSPEDISI_BUKTI"]).eq("ref_id", gk);
      }
    }
    const resi = rows[0].no_resi ?? rows[0].resi_group_id ?? koliId;
    await writeAuditLog(
      "UNDO_KOLI_SHIPMENT",
      "delivery_kolis",
      ids.join(","),
      reason.trim(),
      { kolis: rows.map((r) => ({ id: r.id, noKoli: r.no_koli, ekspedisi: r.ekspedisi, noResi: r.no_resi, beratKoli: r.berat_koli, deliveredAt: r.delivered_at, resiGroupId: r.resi_group_id, note: r.ekspedisi_note })) },
      { delivered: false, ekspedisi: "", resi: null }
    );
    const label = rows.map((r) => r.no_koli ?? r.id).join(", ");
    await notifyAffected(`Pengiriman resi ${resi} (koli ${label}) dibatalkan Sysadmin — alasan: ${reason.trim()}. Koli kembali ke "Belum ada ekspedisi"; silakan Set Ekspedisi & Resi ulang dengan data yang benar.`, ["vendorMaklon"], rows[0].vendor_produksi);
    await notifyAffected(`Pengiriman koli ${label} dari vendor dibatalkan Sysadmin (alasan: ${reason.trim()}) -- belum ada barang yang perlu diterima dari resi ini.`, ["warehouse"]);
    return { kolis: rows.length };
  });
}

export async function sysadminDeleteKoliAction(koliId: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: koli, error } = await db.from("delivery_kolis").select("id,mrp_id,vendor_produksi,no_koli,delivered_at,resi_group_id").eq("id", koliId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!koli) throw new Error("Koli tidak ditemukan (mungkin sudah dihapus).");
    if (koli.delivered_at) throw new Error("Koli ini sudah dikirim -- batalkan pengiriman resinya dulu sebelum koli dihapus.");
    const { data: items, error: itemsErr } = await db.from("delivery_koli_items").select("warna,lengan,size,qty,kind,usia,source_batch_id").eq("delivery_koli_id", koliId);
    if (itemsErr) throw new Error(itemsErr.message);
    // Foto lampiran ekspedisi (kalau ada) dihapus dulu -- baris ini menunjuk koli.
    await db.from("delivery_koli_ekspedisi_photos").delete().eq("delivery_koli_id", koliId);
    const { error: itemDelErr } = await db.from("delivery_koli_items").delete().eq("delivery_koli_id", koliId);
    if (itemDelErr) throw new Error(itemDelErr.message);
    const { error: delErr } = await db.from("delivery_kolis").delete().eq("id", koliId);
    if (delErr) {
      // Pulihkan item yang sudah terhapus supaya koli tidak tertinggal kosong.
      if ((items ?? []).length > 0) await db.from("delivery_koli_items").insert((items ?? []).map((it) => ({ ...it, delivery_koli_id: koliId })));
      throw new Error(`Gagal menghapus koli (isi dikembalikan seperti semula): ${delErr.message}`);
    }
    await writeAuditLog("DELETE_KOLI", "delivery_kolis", koliId, reason.trim(), { koli, items }, { deleted: true });
    await notifyAffected(`Koli ${koli.no_koli ?? koliId} (${koli.mrp_id}) dihapus Sysadmin — alasan: ${reason.trim()}. Roll/item di dalamnya kembali tersedia untuk koli baru.`, ["vendorMaklon"], koli.vendor_produksi);
  });
}

// =========================================================================
// Koreksi Cutting vendor produksi (owner 2026-09-30). Tiga koreksi per roll (batch) yang MUNDUR satu
// langkah dan hanya boleh selama roll BELUM menyentuh tahap sesudahnya (Finish Good / pengiriman):
//   1. Batalkan resting  -- roll dikeluarkan dari produksi (batch dihapus), kembali ke pool roll siap
//      diresting; hanya kalau belum ada hasil cutting.
//   2. Batalkan hasil cutting -- kembali ke status resting, hasil per size dihapus, vendor menginput ulang.
//   3. Koreksi berat bersih -- salah timbang; hanya untuk berat yang TIDAK menjadi klaim selisih berat
//      (klaim butuh foto bukti & alur retur Procurement, tidak boleh dibuat/dihapus dari sini).
// =========================================================================

type BatchForCorrection = {
  id: string;
  mrp_id: string;
  vendor_produksi: string;
  warna: string;
  lengan: string;
  code_roll: string | null;
  cutting_at: string | null;
  closed_at: string | null;
  fg_logged_snapshot: Record<string, number> | null;
};

/** Ambil batch + pastikan belum menyentuh tahap sesudah Cutting (FG, pengiriman, Final Produksi). */
async function loadBatchUntouchedByFg(db: ReturnType<typeof supabaseServer>, batchId: string): Promise<BatchForCorrection> {
  const { data: batch, error } = await db
    .from("production_batches")
    .select("id,mrp_id,vendor_produksi,warna,lengan,code_roll,cutting_at,closed_at,fg_logged_snapshot")
    .eq("id", batchId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!batch) throw new Error("Roll tidak ditemukan (mungkin sudah dibatalkan).");
  if (batch.closed_at) throw new Error("Roll ini sudah ditutup (Tutup Roll) -- buka lagi dulu dari portal vendor sebelum dikoreksi.");
  if (batch.fg_logged_snapshot && Object.keys(batch.fg_logged_snapshot).length > 0) throw new Error("Roll ini sudah punya progres Finish Good -- tidak bisa dikoreksi dari sini.");
  const [{ count: fgCount, error: fgErr }, { count: koliCount, error: koliErr }, { data: meta, error: metaErr }] = await Promise.all([
    db.from("production_batch_fg_sizes").select("size", { count: "exact", head: true }).eq("production_batch_id", batchId),
    db.from("delivery_koli_items").select("delivery_koli_id", { count: "exact", head: true }).eq("source_batch_id", batchId),
    db.from("production_group_meta").select("fg_confirmed_at,done_at").eq("group_key", `${batch.mrp_id}|${batch.warna}|${batch.lengan}`).eq("vendor_produksi", batch.vendor_produksi).maybeSingle(),
  ]);
  if (fgErr || koliErr || metaErr) throw new Error((fgErr ?? koliErr ?? metaErr)!.message);
  if ((fgCount ?? 0) > 0) throw new Error("Roll ini sudah punya hasil Finish Good -- tidak bisa dikoreksi dari sini.");
  if ((koliCount ?? 0) > 0) throw new Error("Roll ini sudah masuk koli pengiriman -- tidak bisa dikoreksi dari sini.");
  if (meta?.fg_confirmed_at || meta?.done_at) throw new Error(`Grup ${batch.warna} · ${batch.lengan} sudah Selesai/Final Produksi -- buka kunci dulu dari portal vendor.`);
  return batch as BatchForCorrection;
}

export async function sysadminUndoRestingAction(batchId: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const batch = await loadBatchUntouchedByFg(db, batchId);
    if (batch.cutting_at) throw new Error("Roll ini sudah punya hasil cutting -- batalkan hasil cutting dulu.");
    const { data: full } = await db.from("production_batches").select("*").eq("id", batchId).maybeSingle();
    const { error: sizeErr } = await db.from("production_batch_sizes").delete().eq("production_batch_id", batchId);
    if (sizeErr) throw new Error(sizeErr.message);
    const { error: delErr } = await db.from("production_batches").delete().eq("id", batchId);
    if (delErr) throw new Error(delErr.message);
    await writeAuditLog("UNDO_RESTING", "production_batches", batchId, reason.trim(), { batch: full }, { removed: true });
    await notifyAffected(
      `Resting roll ${batch.code_roll ?? batchId} (${batch.mrp_id} · ${batch.warna} · ${batch.lengan}) dibatalkan Sysadmin — alasan: ${reason.trim()}. Roll kembali ke daftar roll yang siap diresting.`,
      ["vendorMaklon"],
      batch.vendor_produksi
    );
  });
}

export async function sysadminUndoCuttingAction(batchId: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const batch = await loadBatchUntouchedByFg(db, batchId);
    if (!batch.cutting_at) throw new Error("Roll ini belum punya hasil cutting.");
    // Hasil tambahan sisa kain (migration 0084) ikut dibatalkan; ditolak kalau grup tujuannya sudah dikonfirmasi Finish Good.
    await removeBatchExtras(db, [batch]);
    const { data: sizes, error: sizesErr } = await db.from("production_batch_sizes").select("size,qty").eq("production_batch_id", batchId);
    if (sizesErr) throw new Error(sizesErr.message);
    const { error: sizeErr } = await db.from("production_batch_sizes").delete().eq("production_batch_id", batchId);
    if (sizeErr) throw new Error(sizeErr.message);
    const { error: updErr } = await db.from("production_batches").update({ cutting_at: null }).eq("id", batchId);
    // Penanda alih size sisa kain (migration 0062) ikut dibersihkan; errornya diabaikan kalau migration belum jalan.
    await db.from("production_batches").update({ size_shifts: null }).eq("id", batchId);
    if (updErr) {
      // Pulihkan hasil per size yang sudah terhapus supaya roll tidak tertinggal setengah.
      if ((sizes ?? []).length > 0) await db.from("production_batch_sizes").insert((sizes ?? []).map((s) => ({ ...s, production_batch_id: batchId })));
      throw new Error(updErr.message);
    }
    // Resolusi yield alert (kalau ada) ikut dihapus -- alert lama tidak boleh tampil "sudah ditindak" begitu roll dicutting ulang.
    await db.from("production_yield_resolutions").delete().eq("production_batch_id", batchId);
    await writeAuditLog("UNDO_CUTTING", "production_batches", batchId, reason.trim(), { cuttingAt: batch.cutting_at, sizes }, { cuttingAt: null });
    await notifyAffected(
      `Hasil cutting roll ${batch.code_roll ?? batchId} (${batch.mrp_id} · ${batch.warna} · ${batch.lengan}) dibatalkan Sysadmin — alasan: ${reason.trim()}. Roll kembali ke status resting; silakan input ulang hasil cutting.`,
      ["vendorMaklon"],
      batch.vendor_produksi
    );
  });
}

/** Cari roll fisik (raw_material_invoice_rolls) milik sebuah batch lewat pencocokan code_roll -- pola sama
 *  dengan submitCuttingDefectClaimAction (ProductionBatch tidak menyimpan invoiceId/rollIndex). */
async function findRollForBatch(db: ReturnType<typeof supabaseServer>, batch: BatchForCorrection) {
  if (!batch.code_roll) throw new Error("Roll ini tidak punya code roll -- roll fisiknya tidak bisa ditelusuri.");
  const { data: invs, error: invErr } = await db.from("raw_material_invoices").select("id,po_id,supplier").eq("mrp_id", batch.mrp_id).eq("destination_vendor", batch.vendor_produksi);
  if (invErr) throw new Error(invErr.message);
  const invIds = (invs ?? []).map((i) => i.id);
  if (invIds.length === 0) throw new Error("Invoice material untuk roll ini tidak ditemukan.");
  const { data: colors, error: colErr } = await db.from("raw_material_invoice_colors").select("id,invoice_id,lengan").in("invoice_id", invIds).eq("warna", batch.warna);
  if (colErr) throw new Error(colErr.message);
  const colorIds = (colors ?? []).map((c) => c.id);
  if (colorIds.length === 0) throw new Error("Data warna roll tidak ditemukan.");
  const { data: rolls, error: rollErr } = await db
    .from("raw_material_invoice_rolls")
    .select("invoice_color_id,roll_index,gross_kg,net_kg,claim_defect_at,claim_retur_requested_at,claim_resolved_at")
    .in("invoice_color_id", colorIds)
    .eq("code_roll", batch.code_roll);
  if (rollErr) throw new Error(rollErr.message);
  if ((rolls ?? []).length !== 1) throw new Error(`Roll fisik untuk code roll ${batch.code_roll} tidak unik/tidak ditemukan (${(rolls ?? []).length} cocok).`);
  const roll = rolls![0];
  const color = (colors ?? []).find((c) => c.id === roll.invoice_color_id)!;
  const inv = (invs ?? []).find((i) => i.id === color.invoice_id)!;
  return { roll, invoiceId: inv.id, poId: inv.po_id, supplier: inv.supplier as string | null, rollLengan: color.lengan as string };
}

export async function sysadminSetBatchNetWeightAction(batchId: string, netKg: number, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    if (!Number.isFinite(netKg) || netKg <= 0) throw new Error("Berat bersih harus angka lebih dari 0.");
    const db = supabaseServer();
    const batch = await loadBatchUntouchedByFg(db, batchId);
    const { roll, invoiceId, poId, rollLengan } = await findRollForBatch(db, batch);
    if (roll.claim_defect_at || roll.claim_retur_requested_at) throw new Error("Roll ini punya klaim (cacat fisik / retur) -- berat tidak bisa dikoreksi dari sini.");
    if (roll.gross_kg == null) throw new Error("Berat kotor roll tidak diketahui -- tidak bisa memvalidasi toleransi.");
    // Toleransi diatur SCM (Master Data SCM) -- selalu dibaca segar dari database.
    const tolerancePct = await loadWeightTolerancePct();
    const variance = weightVariance(Number(roll.gross_kg), netKg, tolerancePct);
    if (variance.claimable) {
      throw new Error(`Berat baru ${netKg} kg (${variance.pct.toFixed(1)}% dari berat kotor ${roll.gross_kg} kg) di luar toleransi ${tolerancePct}% -- itu menjadi klaim selisih berat yang butuh foto bukti dan alur retur, tidak bisa dibuat dari sini.`);
    }
    if (roll.net_kg != null && Number(roll.net_kg) === netKg) throw new Error("Berat baru sama dengan yang tersimpan.");
    const { error: updErr } = await db
      .from("raw_material_invoice_rolls")
      .update({ net_kg: netKg, weigh_confirmed_at: new Date().toISOString() })
      .eq("invoice_color_id", roll.invoice_color_id)
      .eq("roll_index", roll.roll_index);
    if (updErr) throw new Error(updErr.message);
    await writeAuditLog(
      "EDIT_ROLL_NET_WEIGHT",
      "raw_material_invoice_rolls",
      `${invoiceId}|${batch.warna}|${rollLengan}|${roll.roll_index}`,
      reason.trim(),
      { netKg: roll.net_kg, batchId },
      { netKg }
    );
    const text = `Berat bersih roll ${batch.code_roll} (PO ${poId}, ${batch.warna} · ${batch.lengan}) dikoreksi Sysadmin: ${roll.net_kg ?? "—"} → ${netKg} kg — alasan: ${reason.trim()}.`;
    await notifyAffected(text, ["procurement"]);
    await notifyAffected(text, ["vendorMaklon"], batch.vendor_produksi);
  });
}

// =========================================================================
// Buka lagi Yield Alert yang sudah "ditindak" (owner 2026-09-30, modul Produksi): Produksi salah
// menandai alert yield <99% sebagai ditindak (atau catatannya keliru) -- baris resolusi dihapus supaya
// alert kembali "Belum ditindak" dan Produksi bisa menindaklanjuti ulang dengan catatan yang benar.
// Resolusi hanya penanda (production_yield_resolutions), tidak memengaruhi data produksi lain.
// =========================================================================

export async function sysadminReopenYieldAlertAction(batchId: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: res, error } = await db.from("production_yield_resolutions").select("note,resolved_at").eq("production_batch_id", batchId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!res) throw new Error("Alert ini sudah berstatus belum ditindak.");
    const { data: batch } = await db.from("production_batches").select("mrp_id,vendor_produksi,warna,lengan,code_roll").eq("id", batchId).maybeSingle();
    const { error: delErr } = await db.from("production_yield_resolutions").delete().eq("production_batch_id", batchId);
    if (delErr) throw new Error(delErr.message);
    await writeAuditLog("REOPEN_YIELD_ALERT", "production_yield_resolutions", batchId, reason.trim(), { note: res.note, resolvedAt: res.resolved_at }, { resolved: false });
    const label = batch ? `${batch.mrp_id} · ${batch.warna} · ${batch.lengan}${batch.code_roll ? ` · roll ${batch.code_roll}` : ""}` : batchId;
    await notifyAffected(`Yield alert ${label} dibuka lagi oleh Sysadmin — alasan: ${reason.trim()}. Status kembali "Belum ditindak"; silakan tindak lanjuti ulang.`, ["produksi"]);
  });
}

// =========================================================================
// Kembalikan MRP ke "menunggu approval SCM" (owner 2026-09-30, modul PPIC): SCM salah setuju/tolak,
// atau MRP perlu diperiksa ulang. Berlaku untuk PPIC_APPROVED dan REJECTED. Untuk PPIC_APPROVED hanya
// boleh kalau Procurement belum membuat PO dari MRP ini (tidak ada material_pos/maklon_pos, po_sent
// false) -- kalau PO sudah ada, tarik/batalkan PO-nya dulu lewat tombol koreksi Procurement.
// =========================================================================

export async function sysadminRevertMrpApprovalAction(mrpId: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: mrp, error } = await db.from("mrp").select("id,ppic_approval,ppic_approved_at,ppic_rejection_note,po_sent").eq("id", mrpId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!mrp) throw new Error("MRP tidak ditemukan.");
    if (mrp.ppic_approval === "WAITING_PPIC_APPROVAL") throw new Error("MRP ini sudah menunggu approval SCM.");
    if (mrp.ppic_approval === "PPIC_APPROVED") {
      const [{ count: matPos, error: e1 }, { count: maklonPos, error: e2 }] = await Promise.all([
        db.from("material_pos").select("id", { count: "exact", head: true }).eq("mrp_id", mrpId),
        db.from("maklon_pos").select("id", { count: "exact", head: true }).eq("mrp_id", mrpId),
      ]);
      if (e1 || e2) throw new Error((e1 ?? e2)!.message);
      if (mrp.po_sent || (matPos ?? 0) > 0 || (maklonPos ?? 0) > 0) {
        throw new Error("Procurement sudah membuat PO dari MRP ini -- tarik kembali / batalkan PO-nya dulu (tombol Sysadmin di halaman Purchase Order) sebelum approval SCM dimundurkan.");
      }
    }
    const { error: updErr } = await db.from("mrp").update({ ppic_approval: "WAITING_PPIC_APPROVAL", ppic_approved_at: null, ppic_rejection_note: null }).eq("id", mrpId);
    if (updErr) throw new Error(updErr.message);
    await writeAuditLog(
      "REVERT_MRP_APPROVAL",
      "mrp",
      mrpId,
      reason.trim(),
      { ppicApproval: mrp.ppic_approval, approvedAt: mrp.ppic_approved_at, rejectionNote: mrp.ppic_rejection_note },
      { ppicApproval: "WAITING_PPIC_APPROVAL" }
    );
    await notifyAffected(`MRP ${mrpId} dikembalikan Sysadmin ke menunggu approval SCM (sebelumnya ${mrp.ppic_approval}) — alasan: ${reason.trim()}.`, ["scm", "ppic", "procurement"]);
  });
}

// =========================================================================
// Batalkan "Bongkar Koli" Warehouse (owner 2026-09-30, modul Warehouse). 1 resi group = tepat 1
// warehouse_receipt (+ baris koli & item). Membatalkan = menghapus ketiganya, sehingga resi itu muncul
// lagi di Penerimaan dan Warehouse bisa membongkar ulang. Aman karena arsip ini tidak jadi dasar
// tabel lain (bukan ledger stok berjalan, lihat migration 0031). Catatan akuntansi: `hpp_per_item`
// di item penerimaan adalah SNAPSHOT saat dibongkar -- pembongkaran ulang mengambil snapshot BARU dari
// HPP live saat itu (itu tujuan koreksinya kalau angka lama keliru). Penghapusan tidak atomik (anak
// dulu, baru induk, karena FK tanpa cascade) -- kalau penghapusan induk gagal, anak dikembalikan.
// =========================================================================

export async function sysadminUndoWarehouseReceiptAction(receiptId: string, reason: string): Promise<ActionResult<{ itemsRemoved: number }>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: receipt, error } = await db.from("warehouse_receipts").select("*").eq("id", receiptId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!receipt) throw new Error("Penerimaan tidak ditemukan (mungkin sudah dibatalkan).");
    const [{ data: kolis, error: koliErr }, { data: items, error: itemsErr }] = await Promise.all([
      db.from("warehouse_receipt_kolis").select("delivery_koli_id").eq("warehouse_receipt_id", receiptId),
      db.from("warehouse_receipt_items").select("delivery_koli_id,warna,lengan,size,kind,qty,hpp_per_item,source_batch_id").eq("warehouse_receipt_id", receiptId),
    ]);
    if (koliErr) throw new Error(koliErr.message);
    if (itemsErr) throw new Error(itemsErr.message);

    const { error: delItemsErr } = await db.from("warehouse_receipt_items").delete().eq("warehouse_receipt_id", receiptId);
    if (delItemsErr) throw new Error(delItemsErr.message);
    const { error: delKolisErr } = await db.from("warehouse_receipt_kolis").delete().eq("warehouse_receipt_id", receiptId);
    if (delKolisErr) {
      if ((items ?? []).length > 0) await db.from("warehouse_receipt_items").insert((items ?? []).map((it) => ({ ...it, warehouse_receipt_id: receiptId })));
      throw new Error(delKolisErr.message);
    }
    const { error: delReceiptErr } = await db.from("warehouse_receipts").delete().eq("id", receiptId);
    if (delReceiptErr) {
      // Pulihkan anak yang sudah terhapus supaya penerimaan tidak tertinggal tanpa isi.
      if ((kolis ?? []).length > 0) await db.from("warehouse_receipt_kolis").insert((kolis ?? []).map((k) => ({ ...k, warehouse_receipt_id: receiptId })));
      if ((items ?? []).length > 0) await db.from("warehouse_receipt_items").insert((items ?? []).map((it) => ({ ...it, warehouse_receipt_id: receiptId })));
      throw new Error(`Gagal membatalkan penerimaan (data dikembalikan seperti semula): ${delReceiptErr.message}`);
    }

    const totalNilai = (items ?? []).reduce((a, it) => a + Number(it.qty) * Number(it.hpp_per_item), 0);
    await writeAuditLog(
      "UNDO_WAREHOUSE_RECEIPT",
      "warehouse_receipts",
      receiptId,
      reason.trim(),
      { receipt, koliIds: (kolis ?? []).map((k) => k.delivery_koli_id), items, totalNilai },
      { removed: true }
    );
    await notifyAffected(
      `Bongkar koli resi ${receipt.resi_group_id} (${receipt.mrp_id}) dibatalkan Sysadmin — alasan: ${reason.trim()}. Resi kembali ke daftar Penerimaan; silakan bongkar ulang.`,
      ["warehouse", "finance", "produksi"]
    );
    return { itemsRemoved: (items ?? []).length };
  });
}

// =========================================================================
// Batalkan penerimaan 1 roll di Good Receive (vendor produksi salah menekan "Terima") -- owner
// 2026-09-30, modul Vendor Produksi. Mundur satu langkah: roll kembali "belum diterima" supaya vendor
// bisa menerimanya lagi dengan benar. Hanya boleh kalau langkah setelahnya belum terjadi:
//   - roll belum ditimbang di Cutting (net_kg kosong), DAN
//   - PO Produksi vendor untuk MRP itu masih menunggu material (belum "Mulai Produksi").
// code_lot TIDAK direset (label dari Procurement/vendor), code_roll direset karena dibuat saat terima.
// =========================================================================

const MAKLON_WAITING_STATUSES = ["FULL_WAITING_MATERIAL", "PARTIAL_WAITING_MATERIAL"];

export async function sysadminUndoRollArrivalAction(
  input: { invoiceId: string; warna: string; lengan: "PENDEK" | "PANJANG"; rollIndex: number },
  reason: string
): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const { invoiceId, warna, lengan, rollIndex } = input;
    const db = supabaseServer();
    const colorId = `${invoiceId}-${warna}-${lengan}`;
    const { data: roll, error } = await db
      .from("raw_material_invoice_rolls")
      .select("received_at,net_kg,code_roll")
      .eq("invoice_color_id", colorId)
      .eq("roll_index", rollIndex)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!roll) throw new Error("Roll tidak ditemukan.");
    if (!roll.received_at) throw new Error("Roll ini belum ditandai diterima.");
    if (roll.net_kg != null) throw new Error("Roll ini sudah ditimbang di Cutting -- penerimaannya tidak bisa dibatalkan dari sini.");

    const { data: inv, error: invErr } = await db.from("raw_material_invoices").select("id,po_id,mrp_id,status,destination_vendor").eq("id", invoiceId).maybeSingle();
    if (invErr) throw new Error(invErr.message);
    if (!inv) throw new Error("Invoice tidak ditemukan.");
    const { data: pos, error: poErr } = await db.from("maklon_pos").select("id,status").eq("mrp_id", inv.mrp_id).eq("vendor_produksi", inv.destination_vendor);
    if (poErr) throw new Error(poErr.message);
    const started = (pos ?? []).find((p) => !MAKLON_WAITING_STATUSES.includes(p.status));
    if (started) throw new Error(`PO Produksi ${started.id} sudah berstatus ${started.status} (produksi sudah dimulai) -- penerimaan roll tidak bisa dibatalkan dari sini.`);

    const { error: updErr } = await db.from("raw_material_invoice_rolls").update({ received_at: null, code_roll: null }).eq("invoice_color_id", colorId).eq("roll_index", rollIndex);
    if (updErr) throw new Error(updErr.message);

    // Kalau tidak ada lagi roll/item tambahan yang diterima di invoice ini, status kembali ke DELIVERY
    // (RECEIVING baru terjadi begitu penerimaan pertama, lihat markRollArrivedAction).
    let statusReverted = false;
    if (inv.status === "RECEIVING") {
      const { data: colors } = await db.from("raw_material_invoice_colors").select("id").eq("invoice_id", invoiceId);
      const colorIds = (colors ?? []).map((c) => c.id);
      const [{ count: rollsLeft }, { count: addBuysLeft }] = await Promise.all([
        db.from("raw_material_invoice_rolls").select("roll_index", { count: "exact", head: true }).in("invoice_color_id", colorIds.length > 0 ? colorIds : [""]).not("received_at", "is", null),
        db.from("raw_material_invoice_addbuys").select("id", { count: "exact", head: true }).eq("invoice_id", invoiceId).not("received_at", "is", null),
      ]);
      if ((rollsLeft ?? 0) === 0 && (addBuysLeft ?? 0) === 0) {
        const { error: stErr } = await db.from("raw_material_invoices").update({ status: "DELIVERY", received_at: null }).eq("id", invoiceId);
        if (stErr) throw new Error(`Roll sudah dikembalikan, tapi gagal memulihkan status invoice: ${stErr.message}`);
        statusReverted = true;
      }
    }
    await writeAuditLog(
      "UNDO_ROLL_ARRIVAL",
      "raw_material_invoice_rolls",
      `${invoiceId}|${warna}|${lengan}|${rollIndex}`,
      reason.trim(),
      { receivedAt: roll.received_at, codeRoll: roll.code_roll, invoiceStatus: inv.status },
      { receivedAt: null, codeRoll: null, invoiceStatus: statusReverted ? "DELIVERY" : inv.status }
    );
    const text = `Penerimaan Roll ${rollIndex + 1} ${warna} · ${lengan} (PO ${inv.po_id}, ${inv.mrp_id}) dibatalkan Sysadmin — alasan: ${reason.trim()}. Roll kembali belum diterima; silakan terima ulang.`;
    await notifyAffected(text, ["procurement"]);
    await notifyAffected(text, ["vendorMaklon"], inv.destination_vendor);
  });
}

// =========================================================================
// Koreksi code lot / code roll 1 roll -- salah ketik saat Paying Voucher (Procurement) atau saat
// Good Receive (vendor produksi), owner 2026-09-29 (Sysadmin "melihat dan mengoreksi", mulai dari
// modul Procurement). Aturan pengaman:
//   - code_lot cuma LABEL (tidak jadi kunci/relasi di tabel lain) -> boleh diubah kapan saja, boleh
//     dikosongkan. Salinan teks lot di riwayat klaim yang SUDAH terbentuk (material_claim_history)
//     tidak ikut berubah -- itu snapshot historis.
//   - code_roll dipakai sebagai identitas fisik roll di Cutting -> HANYA boleh diubah kalau roll
//     sudah ditandai diterima DAN belum ditimbang (net_kg masih kosong); setelah ditimbang, roll
//     sudah masuk alur Cutting/klaim dan mengubah kodenya bisa merusak jejak.
// =========================================================================

export type SysadminRollCodePatch = { codeLot?: string; codeRoll?: string };

export async function sysadminSetRollCodeAction(
  input: { invoiceId: string; warna: string; lengan: "PENDEK" | "PANJANG"; rollIndex: number; patch: SysadminRollCodePatch },
  reason: string
): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const { invoiceId, warna, lengan, rollIndex, patch } = input;
    const db = supabaseServer();
    const colorId = `${invoiceId}-${warna}-${lengan}`;
    const { data: roll, error } = await db
      .from("raw_material_invoice_rolls")
      .select("code_lot,code_roll,net_kg,received_at")
      .eq("invoice_color_id", colorId)
      .eq("roll_index", rollIndex)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!roll) throw new Error("Roll tidak ditemukan.");

    const update: Record<string, string | null> = {};
    if (patch.codeLot !== undefined) {
      const lot = patch.codeLot.trim() || null;
      if (lot !== (roll.code_lot ?? null)) update.code_lot = lot;
    }
    if (patch.codeRoll !== undefined) {
      const code = patch.codeRoll.trim();
      if (!code) throw new Error("Code roll tidak boleh dikosongkan.");
      if (code !== (roll.code_roll ?? "")) {
        if (!roll.received_at) throw new Error("Roll ini belum diterima vendor -- code roll baru ada saat Good Receive.");
        if (roll.net_kg != null) throw new Error("Roll ini sudah ditimbang di Cutting -- code roll tidak bisa diubah lagi dari sini.");
        await assertRollCodesUnique(db, [{ invoiceId, warna, lengan, rollIndex, codeRoll: code }]);
        update.code_roll = code;
      }
    }
    if (Object.keys(update).length === 0) throw new Error("Tidak ada perubahan -- nilainya sama dengan yang tersimpan.");

    const { error: updErr } = await db.from("raw_material_invoice_rolls").update(update).eq("invoice_color_id", colorId).eq("roll_index", rollIndex);
    if (updErr) throw new Error(updErr.message);
    await writeAuditLog(
      "EDIT_ROLL_CODE",
      "raw_material_invoice_rolls",
      `${invoiceId}|${warna}|${lengan}|${rollIndex}`,
      reason.trim(),
      { codeLot: roll.code_lot, codeRoll: roll.code_roll },
      { codeLot: "code_lot" in update ? update.code_lot : roll.code_lot, codeRoll: "code_roll" in update ? update.code_roll : roll.code_roll }
    );

    const { data: inv } = await db.from("raw_material_invoices").select("po_id,destination_vendor").eq("id", invoiceId).maybeSingle();
    const changes = [
      "code_lot" in update ? `code lot ${roll.code_lot ?? "—"} → ${update.code_lot ?? "—"}` : null,
      "code_roll" in update ? `code roll ${roll.code_roll ?? "—"} → ${update.code_roll}` : null,
    ]
      .filter(Boolean)
      .join(", ");
    const text = `Roll ${rollIndex + 1} ${warna} · ${lengan} (PO ${inv?.po_id ?? invoiceId}) dikoreksi Sysadmin: ${changes} — alasan: ${reason.trim()}.`;
    await notifyAffected(text, ["procurement"]);
    if (inv?.destination_vendor) await notifyAffected(text, ["vendorMaklon"], inv.destination_vendor);
  });
}

// =========================================================================
// Tarik kembali PO Material -- "kirim ke Finance" yang salah (owner 2026-09-28,
// tahap Procurement/Finance dari permintaan "akses tingkat tinggi ... diterapkan
// ke setiap modul"). BEDA dari sysadminCancelMaterialPoAction (yang MEMANG sengaja
// TIDAK membongkar apa pun, dipakai untuk PO yang sudah lanjut diinvoice) -- ini
// KHUSUS PO yang BELUM PERNAH diinvoice sama sekali (invoicedRolls 0): selain
// dibatalkan, baris material_rows terkait juga di-"lepas" lagi (sent_to_po_at
// dikosongkan) supaya warna itu muncul lagi di "MRP tanpa PO" dan bisa dikirim
// ULANG dengan vendor/supplier yang benar -- Batalkan PO biasa TIDAK melakukan ini
// (baris tetap "sent", tidak akan pernah bisa dikirim lagi).
//
// TIDAK ada versi Maklon PO (Produksi) -- maklon_pos TIDAK menyimpan rincian
// warna/lengan per PO (beda dari material_pos yang punya material_po_color_
// breakdown), jadi tidak ada cara aman mencocokkan material_rows mana yang harus
// dilepas tanpa risiko salah (bisa ke-lepas baris dari PO Maklon LAIN yang masih
// valid, kalau vendor yang sama pernah dikirim PO bertahap). Untuk PO Maklon yang
// salah kirim, pakai "Batalkan PO" biasa dulu -- kirim ulang manual kalau memang
// perlu (belum ada jalur otomatisnya).
// =========================================================================

export type SysadminMaterialPoSummary = {
  id: string;
  mrpId: string;
  supplier: string;
  vendorProduksi: string;
  status: string;
  approved: boolean;
  invoicedRolls: number;
  amount: number;
  approvalLevel: number | null;
  approvalLog: { step: number; role: string; action: string; at: string; note?: string }[];
};

export async function findMaterialPoSummaryAction(poId: string): Promise<ActionResult<SysadminMaterialPoSummary | null>> {
  return toActionResult(async () => {
    await requireSysadmin();
    const { data, error } = await supabaseServer()
      .from("material_pos")
      .select("id,mrp_id,supplier,vendor_produksi,status,approved,invoiced_rolls,amount,approval_level,approval_log")
      .eq("id", poId.trim())
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return null;
    return {
      id: data.id,
      mrpId: data.mrp_id,
      supplier: data.supplier,
      vendorProduksi: data.vendor_produksi,
      status: data.status,
      approved: data.approved,
      invoicedRolls: Number(data.invoiced_rolls ?? 0),
      amount: Number(data.amount ?? 0),
      approvalLevel: data.approval_level ?? null,
      approvalLog: (data.approval_log ?? []) as SysadminMaterialPoSummary["approvalLog"],
    };
  });
}

export async function sysadminRecallMaterialPoAction(poId: string, reason: string): Promise<ActionResult<{ rowsReleased: number }>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: po, error: poErr } = await db.from("material_pos").select("id,mrp_id,status,invoiced_rolls,approved,vendor_produksi").eq("id", poId.trim()).maybeSingle();
    if (poErr) throw new Error(poErr.message);
    if (!po) throw new Error("PO Material tidak ditemukan.");
    if (po.status === "CANCELLED") throw new Error("PO ini sudah dibatalkan sebelumnya.");
    if (Number(po.invoiced_rolls ?? 0) > 0) {
      throw new Error("PO ini sudah pernah diinvoice sebagian (Paying Voucher) -- tidak aman ditarik kembali dari sini. Pakai \"Batalkan PO\" biasa kalau memang perlu dibatalkan (invoice yang sudah ada tetap tidak dibongkar).");
    }
    const { data: colors, error: colorErr } = await db.from("material_po_color_breakdown").select("warna,lengan").eq("material_po_id", po.id);
    if (colorErr) throw new Error(colorErr.message);
    let rowsReleased = 0;
    for (const c of colors ?? []) {
      const { data: rows, error: rowErr } = await db.from("material_rows").select("id,sent_to_po_at").eq("mrp_id", po.mrp_id).eq("warna", c.warna).eq("lengan", c.lengan);
      if (rowErr) throw new Error(rowErr.message);
      const ids = (rows ?? []).filter((r) => r.sent_to_po_at).map((r) => r.id);
      if (ids.length === 0) continue;
      const { error: updErr } = await db.from("material_rows").update({ sent_to_po_at: null }).in("id", ids);
      if (updErr) throw new Error(updErr.message);
      rowsReleased += ids.length;
    }
    const { error: cancelErr } = await db.from("material_pos").update({ status: "CANCELLED" }).eq("id", po.id);
    if (cancelErr) throw new Error(cancelErr.message);
    // MRP ini pasti masih punya baris outstanding sekarang (baru saja dilepas di atas) -- kembalikan
    // ke "MRP tanpa PO" supaya bisa dikirim ulang. Aman di-set false tanpa syarat: kalau ternyata
    // semua baris LAIN sudah lengkap terkirim juga, panggilan sendPoToFinanceAction berikutnya untuk
    // MRP ini otomatis men-set po_sent=true lagi begitu tidak ada sisa (logika yang sudah ada).
    await db.from("mrp").update({ po_sent: false }).eq("id", po.mrp_id);
    await writeAuditLog("RECALL_MATERIAL_PO", "material_pos", po.id, reason.trim(), { status: po.status, invoicedRolls: po.invoiced_rolls }, { status: "CANCELLED", rowsReleased });
    await notifyAffected(
      `PO Material ${po.id} (${po.mrp_id}) ditarik kembali oleh Sysadmin — alasan: ${reason.trim()}. ${rowsReleased} baris material dilepas dan muncul lagi di "MRP tanpa PO"; silakan kirim ulang.`,
      ["procurement", "finance"]
    );
    // PO yang sudah final disetujui sudah tampil di "PO Material Saya" vendor -- beri tahu vendornya juga.
    if (po.approved && po.vendor_produksi) {
      await notifyAffected(`PO Material ${po.id} (${po.mrp_id}) ditarik kembali oleh Sysadmin — alasan: ${reason.trim()}. PO ini tidak berlaku lagi; PO pengganti akan dikirim bila diperlukan.`, ["vendorMaklon"], po.vendor_produksi);
    }
    return { rowsReleased };
  });
}

// =========================================================================
// Kembalikan 1 langkah approval PO (Material/Produksi) -- "salah approve/reject,
// balikin ke menunggu approval lagi". HANYA boleh selama PO belum final (`approved`
// masih false) -- begitu approved=true, PO Material sudah kena split per entitas
// (splitMaterialPoByEntitas) & PO Produksi sudah kirim notifikasi ke vendor;
// membongkar itu jauh lebih rumit/berisiko, jadi SENGAJA tidak didukung di sini.
// =========================================================================

export type SysadminApprovalPoType = "MATERIAL" | "MAKLON";

const APPROVAL_PO_TABLE: Record<SysadminApprovalPoType, string> = { MATERIAL: "material_pos", MAKLON: "maklon_pos" };

export type SysadminMaklonPoSummary = {
  id: string;
  mrpId: string;
  vendorProduksi: string;
  status: string;
  approved: boolean;
  amount: number;
  approvalLevel: number | null;
  approvalLog: { step: number; role: string; action: string; at: string; note?: string }[];
};

export async function findMaklonPoSummaryAction(poId: string): Promise<ActionResult<SysadminMaklonPoSummary | null>> {
  return toActionResult(async () => {
    await requireSysadmin();
    const { data, error } = await supabaseServer()
      .from("maklon_pos")
      .select("id,mrp_id,vendor_produksi,status,approved,amount,approval_level,approval_log")
      .eq("id", poId.trim())
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return null;
    return {
      id: data.id,
      mrpId: data.mrp_id,
      vendorProduksi: data.vendor_produksi,
      status: data.status,
      approved: data.approved,
      amount: Number(data.amount ?? 0),
      approvalLevel: data.approval_level ?? null,
      approvalLog: (data.approval_log ?? []) as SysadminMaklonPoSummary["approvalLog"],
    };
  });
}

export async function sysadminRevertPoApprovalStepAction(type: SysadminApprovalPoType, poId: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const table = APPROVAL_PO_TABLE[type];
    const { data: po, error } = await db.from(table).select("id,mrp_id,approved,approval_level,approval_log").eq("id", poId.trim()).maybeSingle();
    if (error) throw new Error(error.message);
    if (!po) throw new Error("PO tidak ditemukan.");
    if (po.approved) throw new Error("PO ini sudah FINAL disetujui (approved) -- tidak bisa di-revert dari sini (bisa sudah memicu efek lain, mis. split entitas / notifikasi vendor).");
    if (po.approval_level == null) throw new Error("PO ini tidak pakai matriks approval (PO lama) -- tidak ada langkah untuk dikembalikan.");
    const log = (po.approval_log ?? []) as { step: number; role: string; action: string; at: string; note?: string }[];
    if (log.length === 0) throw new Error("Belum ada riwayat approval untuk PO ini.");
    const last = log[log.length - 1];
    if (last.action !== "APPROVED") throw new Error("Langkah terakhir bukan persetujuan (kemungkinan penolakan) -- pakai \"Ajukan ulang\" di portal Procurement untuk kasus itu.");
    const nextLog = log.slice(0, -1);
    const { error: updErr } = await db.from(table).update({ approval_log: nextLog }).eq("id", po.id);
    if (updErr) throw new Error(updErr.message);
    await writeAuditLog(`REVERT_${type}_PO_APPROVAL_STEP`, table, po.id, reason.trim(), { approvalLog: log }, { approvalLog: nextLog, removedStep: last });
    // Penerima: modul yang persetujuannya dibatalkan + Procurement (pemilik PO). Peran di approval_log
    // hanya procurement/finance/scm/gm (ApprovalRole) -- di luar itu dilewati.
    const affected = new Set<NotificationAudience>(["procurement"]);
    if (last.role === "procurement" || last.role === "finance" || last.role === "scm" || last.role === "gm") affected.add(last.role);
    await notifyAffected(
      `Approval PO ${po.id} (${po.mrp_id}) dikembalikan satu langkah oleh Sysadmin (persetujuan ${last.role} dibatalkan) — alasan: ${reason.trim()}. PO kembali menunggu approval.`,
      Array.from(affected)
    );
  });
}


// =========================================================================
// Batalkan invoice material (Paying Voucher) yang SALAH INPUT -- owner 2026-10-06: "di proc itu proc
// salah input invoice maka bisa dicancel jadi bentuk semula dan lakukan hal yang ulang lagi untuk
// koreksi". Kebalikan PERSIS bookInvoiceAction (lib/mrp/actions.ts): invoice + warna + roll + item
// tambahan dihapus (cascade), hitungan roll yang sudah ditagih di PO diturunkan lagi, alokasi roll
// Aduan Pola (rib_allocated_roll) dikembalikan, dan "invoice pertama MRP" dikosongkan kalau ini
// satu-satunya. Hasilnya PO kembali bisa diinvoice ulang oleh Procurement dengan data yang benar.
//
// HANYA untuk invoice berstatus INVOICED (belum dibayar Finance). Sudah dibayar/Delivery dst -> mundurkan
// dulu langkah itu (Batalkan pembayaran di Finance, Kembalikan Delivery di Material Tracking).
// =========================================================================

export async function sysadminVoidMaterialInvoiceAction(invoiceId: string, reason: string): Promise<ActionResult<{ rollsReleased: number }>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: inv, error } = await db
      .from("raw_material_invoices")
      .select("id,po_id,mrp_id,status,qty_ready,total_biaya,kode_transaksi,no_invoice_vendor,supplier,vendor_produksi,source_claim_id")
      .eq("id", invoiceId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!inv) throw new Error("Invoice tidak ditemukan.");
    if (inv.status !== "INVOICED") {
      throw new Error(`Invoice berstatus ${inv.status} -- hanya invoice yang BELUM dibayar (Invoiced) yang bisa dibatalkan. Mundurkan dulu langkah setelahnya (Batalkan pembayaran di Finance / Kembalikan Delivery di Material Tracking).`);
    }
    if (inv.source_claim_id) throw new Error("Invoice ini PV pengganti klaim material -- terikat ledger klaim/deposit, tidak bisa dibatalkan dari sini.");

    const { data: deposits, error: depErr } = await db.from("vendor_deposits").select("id").eq("source_invoice_id", invoiceId).limit(1);
    if (depErr) throw new Error(depErr.message);
    if ((deposits?.length ?? 0) > 0) throw new Error("Invoice ini sudah punya entri deposit vendor -- hapus entri deposit itu dulu sebelum membatalkan invoice.");

    const { data: po, error: poErr } = await db.from("material_pos").select("id,status,roll_count,invoiced_rolls").eq("id", inv.po_id).maybeSingle();
    if (poErr) throw new Error(poErr.message);
    if (!po) throw new Error("PO material invoice ini tidak ditemukan.");

    const { data: colors, error: colorErr } = await db.from("raw_material_invoice_colors").select("id,warna,lengan").eq("invoice_id", invoiceId);
    if (colorErr) throw new Error(colorErr.message);
    const colorIds = (colors ?? []).map((c) => c.id);
    const rollsByColorId = new Map<string, number>();
    let touchedRolls = 0;
    if (colorIds.length > 0) {
      const { data: rolls, error: rollErr } = await db.from("raw_material_invoice_rolls").select("invoice_color_id,received_at,net_kg,code_roll").in("invoice_color_id", colorIds);
      if (rollErr) throw new Error(rollErr.message);
      for (const r of rolls ?? []) {
        rollsByColorId.set(r.invoice_color_id, (rollsByColorId.get(r.invoice_color_id) ?? 0) + 1);
        if (r.received_at || r.net_kg != null || r.code_roll) touchedRolls++;
      }
    }
    if (touchedRolls > 0) throw new Error("Sudah ada roll yang diterima/ditimbang/diberi code roll di invoice ini -- tidak bisa dibatalkan dari sini.");

    // 1) Turunkan hitungan roll yang sudah ditagih per warna·lengan di PO (kebalikan upsert di bookInvoiceAction).
    const rollsByColorKey = new Map<string, number>();
    const rollsByWarna = new Map<string, number>();
    for (const c of colors ?? []) {
      const n = rollsByColorId.get(c.id) ?? 0;
      const key = `${c.warna}|${c.lengan}`;
      rollsByColorKey.set(key, (rollsByColorKey.get(key) ?? 0) + n);
      rollsByWarna.set(c.warna, (rollsByWarna.get(c.warna) ?? 0) + n);
    }
    const { data: invoicedRows, error: ibcErr } = await db.from("material_po_invoiced_by_color").select("color_key,invoiced_rolls").eq("material_po_id", po.id);
    if (ibcErr) throw new Error(ibcErr.message);
    for (const [colorKey, n] of rollsByColorKey) {
      const prior = Number(invoicedRows?.find((r) => r.color_key === colorKey)?.invoiced_rolls ?? 0);
      const next = Math.max(0, prior - n);
      if (next === 0) await db.from("material_po_invoiced_by_color").delete().eq("material_po_id", po.id).eq("color_key", colorKey);
      else await db.from("material_po_invoiced_by_color").update({ invoiced_rolls: next }).eq("material_po_id", po.id).eq("color_key", colorKey);
    }

    // 2) Turunkan invoiced_rolls PO; status "INVOICE" (lengkap) kembali "WAITING_INVOICE" kalau sekarang belum lengkap.
    const qtyReady = Number(inv.qty_ready ?? 0);
    const newInvoiced = Math.max(0, Number(po.invoiced_rolls ?? 0) - qtyReady);
    const poPatch: Record<string, unknown> = { invoiced_rolls: newInvoiced };
    if (po.status === "INVOICE" && newInvoiced < Number(po.roll_count)) poPatch.status = "WAITING_INVOICE";
    const { error: poUpdErr } = await db.from("material_pos").update(poPatch).eq("id", po.id);
    if (poUpdErr) throw new Error(poUpdErr.message);

    // 3) Kembalikan alokasi roll Aduan Pola (rib_allocated_roll) -- bookInvoiceAction mengisinya berurutan
    //    per baris, jadi dikurangi dari baris terakhir yang terisi supaya baris awal tetap penuh.
    const { data: aduanRows } = await db.from("aduan_pola_rows").select("id,warna,rib_allocated_roll").eq("mrp_id", inv.mrp_id);
    if (aduanRows) {
      for (const [warna, n] of rollsByWarna) {
        let remaining = n;
        for (const a of [...aduanRows].reverse()) {
          if (remaining <= 0) break;
          if (a.warna !== warna) continue;
          const allocated = Number(a.rib_allocated_roll ?? 0);
          if (allocated <= 0) continue;
          const take = Math.min(allocated, remaining);
          remaining -= take;
          await db.from("aduan_pola_rows").update({ rib_allocated_roll: allocated - take }).eq("id", a.id);
          a.rib_allocated_roll = allocated - take;
        }
      }
    }

    // 4) Hapus invoice (warna, roll, item tambahan ikut terhapus -- on delete cascade).
    const { error: delErr } = await db.from("raw_material_invoices").delete().eq("id", invoiceId);
    if (delErr) throw new Error(delErr.message);

    // 5) "Invoice pertama MRP" dikosongkan kalau ini satu-satunya invoice MRP tsb.
    const { data: others } = await db.from("raw_material_invoices").select("id").eq("mrp_id", inv.mrp_id).limit(1);
    if ((others?.length ?? 0) === 0) await db.from("mrp").update({ first_invoice_at: null }).eq("id", inv.mrp_id);

    await writeAuditLog(
      "VOID_MATERIAL_INVOICE",
      "raw_material_invoices",
      invoiceId,
      reason.trim(),
      { poId: inv.po_id, mrpId: inv.mrp_id, kodeTransaksi: inv.kode_transaksi, noInvoiceVendor: inv.no_invoice_vendor, supplier: inv.supplier, vendorProduksi: inv.vendor_produksi, qtyReady, totalBiaya: Number(inv.total_biaya ?? 0), colors: colors?.length ?? 0 },
      { invoicedRollsPo: newInvoiced, poStatus: (poPatch.status as string | undefined) ?? po.status }
    );
    await notifyAffected(
      `Invoice ${inv.kode_transaksi || invoiceId} (PO ${inv.po_id}, ${inv.mrp_id}) dibatalkan Sysadmin — alasan: ${reason.trim()}. ${qtyReady} roll kembali belum diinvoice; Procurement silakan buat Paying Voucher ulang dengan data yang benar.`,
      ["procurement", "finance"]
    );
    return { rollsReleased: qtyReady };
  });
}


// =========================================================================
// Klaim material (Procurement > Klaim Material) -- mundurkan SATU tahap, owner 2026-10-06 ("kerjakan
// semua"). Tahap klaim diturunkan dari kolom di raw_material_invoice_rolls (urutan prioritas SAMA
// dengan materialClaimStage di lib/mrp/derive.ts): selesai > retur diterima > retur dikirim > retur
// diminta > PV pengganti dibuat > klaim diterima. Yang dimundurkan = tahap TERTINGGI yang sedang aktif.
//
// TIDAK didukung (ditolak dengan pesan jelas): tahap "PV pengganti dibuat" ke atas yang memakai PV
// pengganti -- itu terikat invoice pengganti + ledger deposit supplier (kredit/debit uang), dibongkar
// terpisah dengan hati-hati, bukan lewat tombol mundur sederhana ini.
// =========================================================================

export type SysadminClaimStageResult = { revertedFrom: string };

export async function sysadminRevertClaimStageAction(claimKey: string, reason: string): Promise<ActionResult<SysadminClaimStageResult>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const parts = claimKey.split("|");
    if (parts.length !== 4) throw new Error("Kunci klaim tidak valid.");
    const [invoiceId, warna, lengan, rollIndexStr] = parts;
    const rollIndex = parseInt(rollIndexStr, 10);
    const colorId = `${invoiceId}-${warna}-${lengan}`;
    const db = supabaseServer();

    const { data: roll, error } = await db
      .from("raw_material_invoice_rolls")
      .select("claim_resolved_at,claim_resolved_note,claim_retur_requested_at,claim_retur_note,claim_retur_delivered_at,claim_retur_delivered_note,claim_retur_received_at,claim_accepted_at,claim_replacement_invoice_id")
      .eq("invoice_color_id", colorId)
      .eq("roll_index", rollIndex)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!roll) throw new Error("Roll klaim tidak ditemukan.");

    // Riwayat klaim (arsip) ikut dimundurkan, BEST-EFFORT -- gagal di sini tidak boleh menutupi koreksinya.
    const historyPatch = async (resolved: boolean, patch: Record<string, unknown>) => {
      try {
        let q = db.from("material_claim_history").select("id").eq("invoice_id", invoiceId).eq("warna", warna).eq("lengan", lengan).eq("roll_index", rollIndex);
        q = resolved ? q.not("resolved_at", "is", null) : q.is("resolved_at", null);
        const { data } = await q.order("claimed_at", { ascending: false }).limit(1).maybeSingle();
        if (data?.id) await db.from("material_claim_history").update(patch).eq("id", data.id);
      } catch {
        // arsip opsional.
      }
    };
    const rollWrite = async (patch: Record<string, unknown>) => {
      const { error: updErr } = await db.from("raw_material_invoice_rolls").update(patch).eq("invoice_color_id", colorId).eq("roll_index", rollIndex);
      if (updErr) throw new Error(updErr.message);
    };

    let from: string;
    if (roll.claim_resolved_at) {
      if (roll.claim_replacement_invoice_id) throw new Error("Klaim ini diselesaikan lewat PV pengganti (terikat invoice pengganti & ledger deposit) -- tidak bisa dimundurkan dari sini.");
      from = "Sudah ditindak";
      await rollWrite({ claim_resolved_note: null, claim_resolved_at: null });
      await historyPatch(true, { resolved_at: null, resolved_note: null, resolution_kind: null });
    } else if (roll.claim_retur_received_at) {
      from = "Retur diterima vendor";
      await rollWrite({ claim_retur_received_at: null });
      await historyPatch(false, { retur_received_at: null });
    } else if (roll.claim_retur_delivered_at) {
      from = "Retur dikirim";
      await rollWrite({ claim_retur_delivered_note: null, claim_retur_delivered_at: null });
      await historyPatch(false, { retur_delivered_note: null, retur_delivered_at: null });
    } else if (roll.claim_retur_requested_at) {
      from = "Retur diminta";
      await rollWrite({ claim_retur_note: null, claim_retur_requested_at: null });
      await historyPatch(false, { retur_note: null, retur_requested_at: null });
    } else if (roll.claim_replacement_invoice_id) {
      throw new Error("PV pengganti sudah dibuat untuk klaim ini (terikat invoice pengganti & ledger deposit) -- tidak bisa dimundurkan dari sini.");
    } else if (roll.claim_accepted_at) {
      from = "Klaim diterima";
      await rollWrite({ claim_accepted_at: null });
      await historyPatch(false, { accepted_at: null });
    } else {
      throw new Error("Klaim ini belum punya tahap yang bisa dimundurkan (masih Belum ditindak).");
    }

    await writeAuditLog("REVERT_CLAIM_STAGE", "raw_material_invoice_rolls", claimKey, reason.trim(), { stage: from }, { stage: "mundur 1 tahap" });
    await notifyAffected(`Klaim material ${invoiceId} · ${warna} · ${lengan} roll #${rollIndex + 1} dimundurkan Sysadmin dari tahap "${from}" — alasan: ${reason.trim()}. Silakan proses ulang tahapnya.`, ["procurement"]);
    return { revertedFrom: from };
  });
}

// =========================================================================
// Saldo deposit vendor (Finance > Saldo Deposit Vendor) -- hapus 1 entri ledger yang keliru, owner
// 2026-10-06. Saldo selalu dihitung live dari SUM baris ledger (vendorDepositBalance), jadi menghapus
// 1 baris langsung mengoreksi saldo. Dicatat penuh di log audit (isi baris sebelum dihapus).
// =========================================================================

export async function sysadminDeleteDepositEntryAction(entryId: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: row, error } = await db.from("vendor_deposits").select("id,supplier,kind,amount,source_claim_id,source_invoice_id,note").eq("id", entryId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!row) throw new Error("Entri deposit tidak ditemukan.");
    const { error: delErr } = await db.from("vendor_deposits").delete().eq("id", entryId);
    if (delErr) throw new Error(delErr.message);
    await writeAuditLog("DELETE_DEPOSIT_ENTRY", "vendor_deposits", entryId, reason.trim(), row, null);
    await notifyAffected(
      `Entri saldo deposit ${row.supplier} (${row.kind === "CREDIT" ? "kredit masuk" : "dipakai bayar"} Rp ${Math.round(Number(row.amount)).toLocaleString("id-ID")}) dihapus Sysadmin — alasan: ${reason.trim()}. Saldo supplier dihitung ulang.`,
      ["finance", "procurement"]
    );
  });
}

// =========================================================================
// Batalkan invoice vendor produksi (per pcs) yang salah dibuat -- owner 2026-10-06. Invoice vendor
// dibuat otomatis dari 1 grup resi (submitResiGroupInvoiceAction) dan TIDAK menyimpan tautan langsung
// ke grup itu (cuma kolis.resi_invoiced_at yang ditandai), jadi grup asalnya DICARI lewat kecocokan
// baris invoice (mrp·warna·lengan·usia·qty) dengan isi tiap grup resi vendor itu. Kalau grup asal tidak
// bisa ditentukan PERSIS 1, aksi ditolak (supaya tidak salah mereset grup lain). Hanya untuk invoice yang
// belum disetujui (SUBMITTED/REVISION), belum difinalkan HPP-nya, dan grupnya belum dibongkar Warehouse.
// Hasilnya: invoice dihapus + grup resi bisa disubmit invoice-nya lagi oleh vendor.
// =========================================================================

export async function sysadminVoidVendorInvoiceAction(invoiceId: string, reason: string): Promise<ActionResult<{ kolisReset: number }>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: inv, error } = await db.from("vendor_invoices").select("id,vendor_produksi,status,total_tagihan,hpp_finalized_at").eq("id", invoiceId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!inv) throw new Error("Invoice vendor tidak ditemukan.");
    if (inv.status !== "SUBMITTED" && inv.status !== "REVISION") {
      throw new Error(`Invoice berstatus ${inv.status} -- hanya invoice yang belum disetujui (menunggu review/revisi) yang bisa dibatalkan. Kembalikan statusnya dulu (Kembalikan ke menunggu review / Batalkan pembayaran).`);
    }
    if (inv.hpp_finalized_at) throw new Error("HPP invoice ini sudah difinalkan -- tidak bisa dibatalkan.");

    const { data: lineRows, error: lineErr } = await db.from("vendor_invoice_lines").select("mrp_id,warna,lengan,usia,qty").eq("vendor_invoice_id", invoiceId);
    if (lineErr) throw new Error(lineErr.message);
    const lineKey = (mrpId: string, warna: string, lengan: string, usia: string | null | undefined) => `${mrpId}|${warna}|${lengan}|${usia ?? ""}`;
    const invoiceSig = new Map<string, number>();
    for (const l of lineRows ?? []) invoiceSig.set(lineKey(l.mrp_id, l.warna, l.lengan, l.usia), (invoiceSig.get(lineKey(l.mrp_id, l.warna, l.lengan, l.usia)) ?? 0) + Number(l.qty));

    const snapshot = await getFlowSnapshot();
    const groups = new Map<string, string[]>();
    for (const k of snapshot.deliveryKolis) {
      if (k.vendorProduksi !== inv.vendor_produksi || !k.resiInvoicedAt) continue;
      const gid = k.resiGroupId ?? k.id;
      groups.set(gid, [...(groups.get(gid) ?? []), k.id]);
    }
    const matches: string[] = [];
    for (const [gid, koliIds] of groups) {
      const sig = new Map<string, number>();
      for (const l of resiGroupInvoiceLines(koliIds, snapshot.deliveryKolis)) sig.set(lineKey(l.mrpId, l.warna, l.lengan, l.usia), l.qty);
      if (sig.size !== invoiceSig.size) continue;
      let same = true;
      for (const [k, q] of invoiceSig) if (sig.get(k) !== q) same = false;
      if (same) matches.push(gid);
    }
    if (matches.length !== 1) {
      throw new Error(matches.length === 0 ? "Grup pengiriman asal invoice ini tidak ditemukan (isi invoice tidak cocok dengan grup resi manapun) -- tidak aman dibatalkan otomatis." : "Lebih dari satu grup pengiriman cocok dengan isi invoice ini -- tidak bisa dipastikan grup mana yang harus direset.");
    }
    const koliIds = groups.get(matches[0])!;

    const { data: receipt } = await db.from("warehouse_receipts").select("id").eq("resi_group_id", matches[0]).maybeSingle();
    if (receipt) throw new Error("Grup pengiriman asal invoice ini sudah dibongkar Warehouse -- batalkan bongkar koli dulu.");

    const { error: resetErr } = await db.from("delivery_kolis").update({ resi_invoiced_at: null }).in("id", koliIds);
    if (resetErr) throw new Error(resetErr.message);
    await purgeAdjustmentEvidenceOfInvoices(db, [invoiceId]);
    const { error: delErr } = await db.from("vendor_invoices").delete().eq("id", invoiceId);
    if (delErr) throw new Error(`Koli sudah direset tapi gagal menghapus invoice: ${delErr.message}`);

    await writeAuditLog("VOID_VENDOR_INVOICE", "vendor_invoices", invoiceId, reason.trim(), { status: inv.status, totalTagihan: Number(inv.total_tagihan ?? 0), lines: lineRows?.length ?? 0, resiGroup: matches[0] }, { kolisReset: koliIds.length });
    await notifyAffected(`Invoice vendor ${invoiceId} dibatalkan Sysadmin — alasan: ${reason.trim()}. Grup pengiriman bisa diajukan invoice-nya lagi.`, ["procurement"]);
    await notifyAffected(`Invoice ${invoiceId} dibatalkan Sysadmin (alasan: ${reason.trim()}). Silakan submit ulang invoice dari halaman Pengiriman.`, ["vendorMaklon"], inv.vendor_produksi);
    return { kolisReset: koliIds.length };
  });
}

// =========================================================================
// PO Produksi: buka lagi PO yang ditutup/dibatalkan, dan mundurkan "Mulai Produksi" (owner 2026-10-06).
// =========================================================================

/** Buka lagi PO Produksi yang sudah ditutup -- baik ditutup vendor ("Tutup PO") maupun dibatalkan Sysadmin
 *  (kebalikan sysadminCancelMaklonPoAction). Hanya mengosongkan closed_at/close_reason; progres produksi
 *  yang sudah ada tidak disentuh. */
export async function sysadminReopenMaklonPoAction(poId: string, reason: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: po, error } = await db.from("maklon_pos").select("id,mrp_id,vendor_produksi,approved,closed_at,close_reason").eq("id", poId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!po) throw new Error("PO Produksi tidak ditemukan.");
    if (!po.closed_at) throw new Error("PO ini tidak sedang ditutup.");
    const { error: updErr } = await db.from("maklon_pos").update({ closed_at: null, close_reason: null }).eq("id", poId);
    if (updErr) throw new Error(updErr.message);
    await writeAuditLog("REOPEN_MAKLON_PO", "maklon_pos", poId, reason.trim(), { closedAt: po.closed_at, closeReason: po.close_reason }, { closedAt: null });
    await notifyAffected(`PO Produksi ${poId} (${po.mrp_id}) dibuka lagi oleh Sysadmin — alasan: ${reason.trim()}.`, ["procurement", "finance"]);
    if (po.approved && po.vendor_produksi) {
      await notifyAffected(`PO Produksi ${poId} (${po.mrp_id}) dibuka lagi oleh Sysadmin (alasan: ${reason.trim()}). Produksi/pengiriman bisa dilanjutkan.`, ["vendorMaklon"], po.vendor_produksi);
    }
  });
}

/** Mundurkan SATU langkah status PO Produksi yang digerakkan vendor lewat advanceMaklonProductionAction:
 *  PRODUCTION -> menunggu material ("Mulai Produksi" dibatalkan), DELIVERY -> PRODUCTION. Ditolak kalau
 *  langkah sesudahnya sudah terjadi (ada roll di Resting/Cutting; ada koli yang sudah dikirim). */
export async function sysadminRevertMaklonProductionStepAction(poId: string, reason: string): Promise<ActionResult<{ from: string; to: string }>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    const db = supabaseServer();
    const { data: po, error } = await db.from("maklon_pos").select("id,mrp_id,vendor_produksi,status,approved,closed_at").eq("id", poId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!po) throw new Error("PO Produksi tidak ditemukan.");
    if (po.closed_at) throw new Error("PO ini sudah ditutup/dibatalkan -- buka lagi dulu.");
    let to: string;
    if (po.status === "PRODUCTION") {
      const { count, error: bErr } = await db.from("production_batches").select("id", { count: "exact", head: true }).eq("mrp_id", po.mrp_id).eq("vendor_produksi", po.vendor_produksi);
      if (bErr) throw new Error(bErr.message);
      if ((count ?? 0) > 0) throw new Error("Sudah ada roll yang masuk Resting/Cutting untuk PO ini -- batalkan dulu (Undo Resting/Cutting) sebelum Mulai Produksi dimundurkan.");
      const { data: invs } = await db.from("raw_material_invoices").select("id").eq("mrp_id", po.mrp_id).eq("destination_vendor", po.vendor_produksi);
      const invIds = (invs ?? []).map((i) => i.id);
      let received = 0;
      if (invIds.length > 0) {
        const { data: colors } = await db.from("raw_material_invoice_colors").select("id").in("invoice_id", invIds);
        const colorIds = (colors ?? []).map((c) => c.id);
        if (colorIds.length > 0) {
          const { count: rc } = await db.from("raw_material_invoice_rolls").select("id", { count: "exact", head: true }).in("invoice_color_id", colorIds).not("received_at", "is", null);
          received = rc ?? 0;
        }
      }
      to = received === 0 ? "FULL_WAITING_MATERIAL" : "PARTIAL_WAITING_MATERIAL";
    } else if (po.status === "DELIVERY") {
      const { count, error: kErr } = await db.from("delivery_kolis").select("id", { count: "exact", head: true }).eq("mrp_id", po.mrp_id).eq("vendor_produksi", po.vendor_produksi).not("delivered_at", "is", null);
      if (kErr) throw new Error(kErr.message);
      if ((count ?? 0) > 0) throw new Error("Sudah ada koli yang dikirim untuk PO ini -- batalkan pengirimannya dulu sebelum status dimundurkan.");
      to = "PRODUCTION";
    } else {
      throw new Error(`Status ${po.status} tidak punya langkah Mulai Produksi/Kirim yang bisa dimundurkan dari sini.`);
    }
    const { error: updErr } = await db.from("maklon_pos").update({ status: to }).eq("id", poId);
    if (updErr) throw new Error(updErr.message);
    // Mulai produksi per warna (migration 0072): kembali menunggu bahan = daftar warna dimulai dikosongkan (best-effort).
    if (to === "FULL_WAITING_MATERIAL" || to === "PARTIAL_WAITING_MATERIAL") await db.from("maklon_pos").update({ started_colors: null }).eq("id", poId);
    await writeAuditLog("REVERT_MAKLON_PRODUCTION_STEP", "maklon_pos", poId, reason.trim(), { status: po.status }, { status: to });
    if (po.vendor_produksi) {
      await notifyAffected(`Status PO Produksi ${poId} (${po.mrp_id}) dimundurkan Sysadmin dari ${po.status} ke ${to} — alasan: ${reason.trim()}.`, ["vendorMaklon"], po.vendor_produksi);
    }
    await notifyAffected(`Status PO Produksi ${poId} (${po.mrp_id}) dimundurkan Sysadmin dari ${po.status} ke ${to} — alasan: ${reason.trim()}.`, ["procurement"]);
    return { from: po.status, to };
  });
}

// =========================================================================
// Pindah vendor Aduan Pola (owner 2026-10-06) -- versi Sysadmin dari switchAduanVendorByRollAction
// (Procurement, lib/mrp/actions.ts): memindahkan N roll aduan pola 1 warna·lengan dari vendor asal ke
// vendor tujuan di 1 MRP, memakai reassignAduanRowsVendor yang SAMA (baris dipecah proporsional kalau
// roll yang dipindah lebih sedikit dari baris aduan). Beda dari versi Procurement: alasan wajib, tercatat
// di Log Audit, dan DITOLAK kalau pemindahan akan merusak data turunannya -- ada batch produksi untuk
// warna·lengan itu di vendor asal, sudah ada PO Material aktif vendor asal untuk warna·lengan itu, atau
// sudah ada PO Produksi untuk MRP ini di vendor asal/tujuan (qty & nilai PO itu tidak ikut berubah).
// =========================================================================

export async function sysadminSwitchAduanVendorAction(
  mrpId: string,
  warna: string,
  lengan: Lengan,
  fromVendor: string,
  toVendor: string,
  rollCount: number,
  reason: string
): Promise<ActionResult<{ moved: number }>> {
  return toActionResult(async () => {
    await requireSysadmin();
    if (!reason.trim()) throw new Error("Alasan wajib diisi.");
    if (fromVendor === toVendor) throw new Error("Vendor tujuan harus berbeda dari vendor asal.");
    if (!Number.isInteger(rollCount) || rollCount <= 0) throw new Error("Jumlah roll harus bilangan bulat positif.");
    const db = supabaseServer();

    const { count: batchCount, error: bErr } = await db.from("production_batches").select("id", { count: "exact", head: true }).eq("mrp_id", mrpId).eq("vendor_produksi", fromVendor).eq("warna", warna).eq("lengan", lengan);
    if (bErr) throw new Error(bErr.message);
    if ((batchCount ?? 0) > 0) throw new Error("Vendor asal sudah punya roll produksi (Resting/Cutting) untuk warna ini -- batalkan dulu sebelum aduan pola dipindah.");

    const { data: poRows, error: poErr } = await db.from("material_pos").select("id,status").eq("mrp_id", mrpId).eq("vendor_produksi", fromVendor).eq("warna", warna).eq("lengan", lengan).neq("status", "CANCELLED");
    if (poErr) throw new Error(poErr.message);
    if ((poRows?.length ?? 0) > 0) throw new Error(`Sudah ada PO Material aktif (${poRows![0].id}) untuk warna ini di vendor asal -- tarik kembali/batalkan PO itu dulu.`);

    const { data: mpo, error: mErr } = await db.from("maklon_pos").select("id,vendor_produksi").eq("mrp_id", mrpId).in("vendor_produksi", [fromVendor, toVendor]);
    if (mErr) throw new Error(mErr.message);
    if ((mpo?.length ?? 0) > 0) throw new Error(`Sudah ada PO Produksi (${mpo![0].id}) untuk MRP ini di vendor asal/tujuan -- qty & nilainya tidak ikut berubah, batalkan PO itu dulu.`);

    const { data: raw, error: aErr } = await db.from("aduan_pola_rows").select("*, aduan_pola_sizes(size,qty)").eq("mrp_id", mrpId);
    if (aErr) throw new Error(aErr.message);
    const aduanRows: AduanPolaRow[] = (raw ?? []).map((a) => ({
      id: a.id,
      lenganGroupId: a.lengan_group_id,
      warna: a.warna,
      lengan: a.lengan,
      kode: a.kode,
      qtyRoll: Number(a.qty_roll),
      sizes: (a.aduan_pola_sizes ?? []).map((s: { size: string; qty: number }) => ({ size: s.size, qty: s.qty })),
      qty: a.qty,
      vendor: a.vendor,
      ribAllocatedRoll: a.rib_allocated_roll == null ? undefined : Number(a.rib_allocated_roll),
    }));
    const scoped = aduanRows.filter((a) => a.vendor === fromVendor && a.warna === warna && a.lengan === lengan);
    const available = scoped.reduce((s, a) => s + a.qtyRoll, 0);
    if (rollCount > available) throw new Error(`Roll yang diminta (${rollCount}) melebihi roll tersedia (${available}) untuk warna ini di vendor asal.`);

    const newIds = await Promise.all(scoped.map(() => nextReadableId("AD")));
    const nextRows = reassignAduanRowsVendor(aduanRows, fromVendor, toVendor, warna, lengan, rollCount, newIds);
    const before = new Map(aduanRows.map((a) => [a.id, a]));
    for (const a of nextRows) {
      const prev = before.get(a.id);
      if (!prev) {
        const { error } = await db
          .from("aduan_pola_rows")
          .insert({ id: a.id, lengan_group_id: a.lenganGroupId, mrp_id: mrpId, warna: a.warna, lengan: a.lengan, kode: a.kode, qty_roll: a.qtyRoll, qty: a.qty, vendor: a.vendor, rib_allocated_roll: a.ribAllocatedRoll ?? null });
        if (error) throw new Error(error.message);
        if (a.sizes.length > 0) {
          const { error: sizeErr } = await db.from("aduan_pola_sizes").insert(a.sizes.map((s) => ({ aduan_row_id: a.id, size: s.size, qty: s.qty })));
          if (sizeErr) throw new Error(sizeErr.message);
        }
      } else if (prev.vendor !== a.vendor || prev.qtyRoll !== a.qtyRoll || prev.qty !== a.qty) {
        const { error } = await db.from("aduan_pola_rows").update({ vendor: a.vendor, qty_roll: a.qtyRoll, qty: a.qty }).eq("id", a.id);
        if (error) throw new Error(error.message);
      }
    }
    await writeAuditLog("SWITCH_ADUAN_VENDOR", "aduan_pola_rows", `${mrpId}|${warna}|${lengan}`, reason.trim(), { fromVendor, available }, { toVendor, rolls: rollCount });
    await notifyAffected(`Aduan pola ${mrpId} · ${warna} · ${lengan}: ${rollCount} roll dipindah Sysadmin dari ${fromVendor} ke ${toVendor} — alasan: ${reason.trim()}.`, ["procurement", "ppic"]);
    return { moved: rollCount };
  });
}
