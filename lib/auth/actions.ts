"use server";

import { cookies } from "next/headers";
import bcrypt from "bcryptjs";
import { supabaseServer } from "../supabase/server";
import { createInternalSessionToken, createVendorSessionToken, sessionCookieOptions, INTERNAL_SESSION_COOKIE, VENDOR_SESSION_COOKIE, readSession, requireSession } from "./session";
import { INTERNAL_ACCOUNTS, type InternalRole } from "../internal-auth";
import { FULL_PERMS, permsFromRow, type ModulePerms } from "./perms";
import { VALID_VENDOR_PAGES } from "../mrp/vendorPages";

type ModulePermsMap = Partial<Record<InternalRole, ModulePerms>>;

type LoginResult = { ok: true } | { ok: false; error: string };

const INTERNAL_ROLE_ENV_VAR: Record<InternalRole, string> = {
  ppic: "INTERNAL_PASSWORD_PPIC",
  procurement: "INTERNAL_PASSWORD_PROCUREMENT",
  finance: "INTERNAL_PASSWORD_FINANCE",
  scm: "INTERNAL_PASSWORD_SCM",
  gm: "INTERNAL_PASSWORD_GM",
  produksi: "INTERNAL_PASSWORD_PRODUKSI",
  warehouse: "INTERNAL_PASSWORD_WAREHOUSE",
  sysadmin: "INTERNAL_PASSWORD_SYSADMIN",
};

/** Cek password role internal (PPIC/Procurement/Finance/SCM/Produksi) terhadap env var
 *  server-only, lalu set cookie sesi httpOnly. Password TIDAK lagi ada di bundle client
 *  (lihat lib/internal-auth.ts) -- satu-satunya tempat perbandingan terjadi di sini.
 *
 *  Role yang baru login DITAMBAHKAN ke daftar role yang sudah aktif (kalau ada), bukan
 *  menggantikannya -- supaya login ke modul lain di tab lain tidak melogout-kan modul yang
 *  sedang aktif di tab sebelumnya (lihat catatan desain di lib/auth/session.ts). */
/** Modul ini sudah punya akun bernama AKTIF (internal_role_users, migration 0060)? Sysadmin selalu
 *  dikecualikan (akunnya cuma satu, memang tanpa username). Error query (mis. migration belum
 *  jalan) dianggap "belum ada" supaya login tidak ikut terkunci. */
async function roleUsesNamedAccounts(role: InternalRole): Promise<boolean> {
  if (role === "sysadmin") return false;
  const { data, error } = await supabaseServer().from("internal_role_users").select("id").eq("role", role).eq("active", true).limit(1);
  return !error && (data?.length ?? 0) > 0;
}

/** Dipakai halaman login untuk memilih pesan error yang tepat saat username kosong. */
export async function internalRoleRequiresUsernameAction(role: InternalRole): Promise<boolean> {
  return roleUsesNamedAccounts(role);
}

export async function loginInternalAction(role: InternalRole, password: string): Promise<LoginResult> {
  const account = INTERNAL_ACCOUNTS.find((a) => a.role === role);
  if (!account) return { ok: false, error: "Modul tidak dikenali." };

  // Revisi 2026-10-06 (owner: password bersama modul tidak dipakai lagi kalau sudah ada akun masing-
  // masing, supaya tiap aksi tercatat atas nama orangnya): selama modul punya MINIMAL 1 akun bernama
  // aktif, login lewat password bersama (tanpa username) DITOLAK -- kecuali Sysadmin. Kalau semua akun
  // bernama dinonaktifkan/dihapus, otomatis kembali boleh (jalur darurat).
  // Kedua query (akun bernama & hash password modul) dijalankan BERSAMAAN: satu putaran ke database, bukan dua berurutan.
  const [usesNamed, dbAccountRes] = await Promise.all([
    roleUsesNamedAccounts(role),
    supabaseServer().from("internal_accounts").select("password_hash").eq("role", role).maybeSingle(),
  ]);
  if (usesNamed) return { ok: false, error: "Modul ini memakai akun masing-masing. Masukkan username Anda." };

  // Migrasi password modul internal dari env var ke database (migration 0056, Sysadmin) -- kalau
  // Sysadmin SUDAH pernah set password lewat portalnya, baris `internal_accounts` untuk role ini
  // ada & itu yang dipakai (bcrypt hash). Kalau belum pernah (baris tidak ada), FALLBACK ke env var
  // lama (INTERNAL_PASSWORD_<ROLE>) supaya login tidak mendadak putus untuk role yang belum
  // di-migrasi manual satu per satu.
  const dbAccount = dbAccountRes.data;
  if (dbAccount) {
    const ok = await bcrypt.compare(password, dbAccount.password_hash);
    if (!ok) return { ok: false, error: "Password salah." };
  } else {
    const expected = process.env[INTERNAL_ROLE_ENV_VAR[role]];
    if (!expected || password !== expected) {
      return { ok: false, error: "Password salah." };
    }
  }

  const cookieStore = await cookies();
  const existing = await readSession(cookieStore);
  const roles = Array.from(new Set([...existing.internalRoles, role]));
  // Login akun UTAMA (password bersama) -- hapus actor lama untuk role ini kalau sebelumnya sempat
  // login sebagai anggota tim di role yang sama (migration 0060), supaya sesi tidak keliru masih
  // menganggap ini akun sub-user setelah ganti ke akun utama.
  const actors = existing.internalActors.filter((a) => a.role !== role);
  const token = await createInternalSessionToken(roles, actors);
  cookieStore.set(INTERNAL_SESSION_COOKIE, token, sessionCookieOptions);
  return { ok: true };
}

/** Login akun ANGGOTA TIM modul internal (migration 0060, owner 2026-09-29: "procurement ternyata
 *  ada dua orang, fulan dan fulin ... biar tau siapa PIC-nya") -- `username` unik se-aplikasi,
 *  pola PERSIS loginVendorUserAction di bawah. Sesi yang terbentuk PERSIS sama dengan login akun
 *  utama (role tetap masuk ke `internalRoles`, jadi requireInternalRole dkk tidak berubah sama
 *  sekali) -- yang membedakan cuma actor per-role yang menempel, dibaca lewat
 *  internalActorForRole (lib/auth/session.ts) untuk atribusi di internal_action_log. Akun
 *  nonaktif (`active=false`) ditolak. */
export async function loginInternalUserAction(
  role: InternalRole,
  username: string,
  password: string
): Promise<LoginResult & { actor?: { username: string; name: string }; roles?: InternalRole[]; perms?: ModulePermsMap }> {
  const account = INTERNAL_ACCOUNTS.find((a) => a.role === role);
  if (!account) return { ok: false, error: "Modul tidak dikenali." };
  const query = username.trim();
  if (!query) return { ok: false, error: "Username atau password salah." };

  // Revisi 2026-12-09 (migration 0094): username tidak lagi dikunci ke SATU modul. Akun boleh masuk lewat
  // modul induknya ATAU modul lain yang diberi Sysadmin (internal_user_modules).
  const { data: match, error } = await supabaseServer()
    .from("internal_role_users")
    .select("id,role,username,name,password_hash,active")
    .ilike("username", query)
    .maybeSingle();
  if (error) return { ok: false, error: "Gagal menghubungi server, coba lagi." };
  if (!match || !match.active) return { ok: false, error: "Username atau password salah." };

  // Cek password dan baca modul akun berjalan bersamaan (hemat satu putaran ke database).
  const [passwordOk, modules] = await Promise.all([bcrypt.compare(password, match.password_hash), loadUserModules(match.id, match.role as InternalRole)]);
  if (!passwordOk) return { ok: false, error: "Username atau password salah." };

  // Modul yang dipilih di layar login harus salah satu modul yang boleh dimasuki akun ini.
  if (!modules.some((m) => m.role === role)) return { ok: false, error: "Username atau password salah." };

  const roles = await issueNamedSession(match, modules);
  return { ok: true, actor: { username: match.username, name: match.name }, roles, perms: permsMapOf(modules) };
}

/** Login akun bernama TANPA memilih modul (owner 2026-12-09: "kita tracking dari username ... setelah login
 *  bisa langsung ganti modul di sidebar"). Server yang menentukan modul mana saja yang boleh dimasuki akun ini
 *  (modul induk + modul tambahan dari Sysadmin); semuanya ikut aktif di sesi, dan `landingRole` = modul yang
 *  dibuka pertama (modul induk). Pindah modul berikutnya dilakukan dari sidebar tanpa login ulang. */
export async function loginInternalByUsernameAction(
  username: string,
  password: string
): Promise<LoginResult & { actor?: { username: string; name: string }; roles?: InternalRole[]; landingRole?: InternalRole; perms?: ModulePermsMap }> {
  const query = username.trim();
  if (!query) return { ok: false, error: "Username atau password salah." };

  const { data: match, error } = await supabaseServer()
    .from("internal_role_users")
    .select("id,role,username,name,password_hash,active")
    .ilike("username", query)
    .maybeSingle();
  if (error) return { ok: false, error: "Gagal menghubungi server, coba lagi." };
  if (!match || !match.active) return { ok: false, error: "Username atau password salah." };
  // Cek password dan baca modul akun berjalan bersamaan (hemat satu putaran ke database).
  const [passwordOk, modules] = await Promise.all([bcrypt.compare(password, match.password_hash), loadUserModules(match.id, match.role as InternalRole)]);
  if (!passwordOk) return { ok: false, error: "Username atau password salah." };
  if (modules.length === 0) return { ok: false, error: "Akun ini belum punya akses modul. Hubungi Sysadmin." };
  const landingRole = modules.some((m) => m.role === match.role) ? (match.role as InternalRole) : modules[0].role;
  const roles = await issueNamedSession(match, modules);
  return { ok: true, actor: { username: match.username, name: match.name }, roles, landingRole, perms: permsMapOf(modules) };
}

/** Izin C/R/U/D per modul dalam bentuk peta untuk browser (dipakai "Mode lihat saja" di AppShell). Modul tanpa
 *  penanda izin (akses penuh, akun lama) tidak ikut di peta. */
function permsMapOf(modules: { role: InternalRole; perms?: ModulePerms }[]): ModulePermsMap {
  const out: ModulePermsMap = {};
  for (const m of modules) if (m.perms) out[m.role] = m.perms;
  return out;
}

/** Izin terkini akun yang sedang login, per modul (owner 2026-12-10: modul yang hanya diberi Read = tombol aksi
 *  disembunyikan di semua halamannya). Dibaca ulang dari database lewat requireSession, jadi perubahan Sysadmin ikut
 *  terbawa tanpa login ulang. Tanpa sesi = peta kosong. HANYA untuk tampilan -- penjaga sebenarnya tetap
 *  requireInternalRole di tiap aksi server. */
export async function getMyModulePermsAction(): Promise<ModulePermsMap> {
  try {
    const session = await requireSession();
    const out: ModulePermsMap = {};
    for (const a of session.internalActors) if (a.perms) out[a.role] = a.perms;
    return out;
  } catch {
    return {};
  }
}

/** Tulis cookie sesi untuk akun bernama: semua modul yang diizinkan ikut aktif, tiap modul membawa actor + izinnya.
 *  Revisi 2026-12-10 (owner: "akses modulnya FINANCE01 hanya Finance, tapi saat login bisa buka SCM, Produksi, dll.
 *  dan pindah modul malah ganti ke username lain"): login akun bernama MENGGANTI sesi internal di browser ini --
 *  modul dan nama dari login orang lain sebelumnya dibuang. Yang dipertahankan hanya sesi Sysadmin (login terpisah). */
async function issueNamedSession(match: { id: string; username: string; name: string }, modules: { role: InternalRole; perms?: ModulePerms }[]): Promise<InternalRole[]> {
  const cookieStore = await cookies();
  const existing = await readSession(cookieStore);
  const granted = modules.map((m) => m.role);
  const keepSysadmin = existing.internalRoles.includes("sysadmin");
  const roles = Array.from(new Set([...(keepSysadmin ? (["sysadmin"] as InternalRole[]) : []), ...granted]));
  const actors = [
    ...existing.internalActors.filter((a) => a.role === "sysadmin"),
    ...modules.map((m) => ({ internalUserId: match.id, username: match.username, name: match.name, role: m.role, ...(m.perms ? { perms: m.perms } : {}) })),
  ];
  const token = await createInternalSessionToken(roles, actors);
  cookieStore.set(INTERNAL_SESSION_COOKIE, token, sessionCookieOptions);
  // Portal vendor yang dibuka sebagai pengawas oleh akun LAIN tidak ikut terbawa ke akun yang baru login.
  const sup = existing.vendorActor?.supervisor;
  if (sup && sup.internalUserId !== match.id) cookieStore.delete(VENDOR_SESSION_COOKIE);
  return granted;
}

/** Modul yang boleh dimasuki satu akun bernama beserta izinnya. Tanpa baris di internal_user_modules (atau
 *  tabel belum ada) = hanya modul induk, akses penuh, TANPA penanda izin -- cookie persis seperti dulu. */
async function loadUserModules(userId: string, homeRole: InternalRole): Promise<{ role: InternalRole; perms?: ModulePerms }[]> {
  const { data, error } = await supabaseServer().from("internal_user_modules").select("role,can_create,can_read,can_update,can_delete").eq("user_id", userId);
  if (error || !data || data.length === 0) return [{ role: homeRole }];
  const byRole = new Map<InternalRole, ModulePerms>();
  for (const r of data) {
    if (INTERNAL_ACCOUNTS.some((a) => a.role === r.role) && r.role !== "sysadmin") byRole.set(r.role as InternalRole, permsFromRow(r));
  }
  if (!byRole.has(homeRole)) byRole.set(homeRole, FULL_PERMS);
  // Semua modul akun ini membawa izin (termasuk modul induk), supaya pencabutan/ubah izin berlaku seketika.
  return Array.from(byRole.entries())
    .filter(([, perms]) => perms.r)
    .map(([r, perms]) => ({ role: r, perms }));
}

/** Cek login vendor produksi (maklon): cocokkan nama/kode vendor (case-insensitive),
 *  lalu bandingkan password terhadap password_hash (bcrypt) di tabel vendors_produksi.
 *  Cookie TERPISAH dari sesi internal (lihat lib/auth/session.ts) -- login vendor tidak
 *  menyentuh sesi role internal manapun yang sedang aktif. */
export async function loginVendorAction(nameOrId: string, password: string): Promise<LoginResult & { vendorId?: string }> {
  const query = nameOrId.trim().toLowerCase();
  if (!query) return { ok: false, error: "Nama vendor atau password salah." };

  const { data, error } = await supabaseServer().from("vendors_produksi").select("id,name,password_hash");
  if (error || !data) return { ok: false, error: "Gagal menghubungi server, coba lagi." };

  const match = data.find((v) => v.name.toLowerCase() === query || v.id.toLowerCase() === query);
  if (!match) return { ok: false, error: "Nama vendor atau password salah." };

  const passwordOk = await bcrypt.compare(password, match.password_hash);
  if (!passwordOk) return { ok: false, error: "Nama vendor atau password salah." };

  const token = await createVendorSessionToken(match.id);
  (await cookies()).set(VENDOR_SESSION_COOKIE, token, sessionCookieOptions);
  return { ok: true, vendorId: match.id };
}

/** Login akun ANGGOTA TIM vendor (migration 0057, owner 2026-09-27: "tim cutting, tim finish
 *  good, packing") -- `username` unik se-aplikasi, TIDAK perlu pilih nama vendor dulu (beda dari
 *  loginVendorAction di atas). Sesi yang terbentuk PERSIS sama (cookie vendor, `vendorId` = vendor
 *  induknya) supaya seluruh action/halaman vendor yang sudah ada (requireVendorSession dkk) jalan
 *  tanpa disentuh -- yang membedakan cuma `vendorActor` (dicek proxy.ts untuk batasi halaman, &
 *  dibaca beberapa action untuk vendor_action_log). Akun nonaktif (`active=false`) ditolak. */
export async function loginVendorUserAction(
  username: string,
  password: string
): Promise<LoginResult & { vendorId?: string; actor?: { username: string; name: string; allowedPages: string[] } }> {
  const query = username.trim();
  if (!query) return { ok: false, error: "Username atau password salah." };

  const { data: match, error } = await supabaseServer()
    .from("vendor_users")
    .select("id,vendor_produksi,username,name,password_hash,allowed_pages,active")
    .ilike("username", query)
    .maybeSingle();
  if (error) return { ok: false, error: "Gagal menghubungi server, coba lagi." };
  if (!match || !match.active) return { ok: false, error: "Username atau password salah." };

  const passwordOk = await bcrypt.compare(password, match.password_hash);
  if (!passwordOk) return { ok: false, error: "Username atau password salah." };

  const token = await createVendorSessionToken(match.vendor_produksi, {
    vendorUserId: match.id,
    username: match.username,
    name: match.name,
    allowedPages: match.allowed_pages ?? [],
  });
  (await cookies()).set(VENDOR_SESSION_COOKIE, token, sessionCookieOptions);
  return { ok: true, vendorId: match.vendor_produksi, actor: { username: match.username, name: match.name, allowedPages: match.allowed_pages ?? [] } };
}

/** Logout SATU role internal saja -- kalau masih ada role lain yang aktif, cookie ditulis ulang
 *  tanpa role ini (bukan dihapus total); kalau ini role terakhir, cookie baru dihapus. */
export async function logoutInternalAction(role: InternalRole): Promise<void> {
  const cookieStore = await cookies();
  const existing = await readSession(cookieStore);
  // Akun bernama multi-modul: logout dari satu modul = keluar dari SEMUA modul akun itu (satu orang, satu sesi).
  const userId = existing.internalActors.find((a) => a.role === role)?.internalUserId;
  const leaving = new Set<InternalRole>([role, ...existing.internalActors.filter((a) => userId && a.internalUserId === userId).map((a) => a.role)]);
  const remaining = existing.internalRoles.filter((r) => !leaving.has(r));
  const remainingActors = existing.internalActors.filter((a) => !leaving.has(a.role));
  // Keluar dari akun yang sedang membuka portal vendor sebagai pengawas = portal vendor itu ikut tertutup.
  if (userId && existing.vendorActor?.supervisor?.internalUserId === userId) cookieStore.delete(VENDOR_SESSION_COOKIE);
  if (remaining.length === 0) {
    cookieStore.delete(INTERNAL_SESSION_COOKIE);
  } else {
    cookieStore.set(INTERNAL_SESSION_COOKIE, await createInternalSessionToken(remaining, remainingActors), sessionCookieOptions);
  }
}

/** Logout vendor -- cookie terpisah, tidak menyentuh sesi role internal manapun. */
export async function logoutVendorAction(): Promise<void> {
  (await cookies()).delete(VENDOR_SESSION_COOKIE);
}

// =========================================================================
// Pemberi akses & pengawas vendor (migration 0107, owner 2026-12-24)
// =========================================================================

export type MyVendorAccess = { vendorId: string; vendorName: string; canWrite: boolean };
export type MyAccessInfo = { canGrantAccess: boolean; vendors: MyVendorAccess[] };

/** Akun bernama yang sedang login di browser ini (dari cookie sesi), atau null (login lewat password master/modul). */
async function currentNamedUser(): Promise<{ id: string; username: string; name: string } | null> {
  const session = await requireSession();
  const actor = session.internalActors[0];
  return actor ? { id: actor.internalUserId, username: actor.username, name: actor.name } : null;
}

/** Hak tambahan akun yang sedang login: boleh mengatur akses akun lain, dan portal vendor mana yang boleh dibuka sebagai pengawas.
 *  Hanya untuk tampilan menu; penjaga sebenarnya di server (aksi pemberi akses / openVendorAsSupervisorAction). Galat (mis. migration 0107 belum
 *  dijalankan) = tidak ada hak tambahan. */
export async function getMyAccessInfoAction(): Promise<MyAccessInfo> {
  const none: MyAccessInfo = { canGrantAccess: false, vendors: [] };
  try {
    const who = await currentNamedUser();
    if (!who) return none;
    const db = supabaseServer();
    const [user, access] = await Promise.all([
      db.from("internal_role_users").select("active,can_grant_access").eq("id", who.id).maybeSingle(),
      db.from("internal_user_vendor_access").select("vendor_id,can_write").eq("user_id", who.id),
    ]);
    if (user.error || !user.data || user.data.active === false) return none;
    const canGrantAccess = user.data.can_grant_access === true;
    const rows = access.error ? [] : (access.data ?? []);
    if (rows.length === 0) return { canGrantAccess, vendors: [] };
    const { data: names } = await db.from("vendors_produksi").select("id,name").in("id", rows.map((r) => r.vendor_id as string));
    const nameOf = new Map((names ?? []).map((v) => [v.id as string, v.name as string]));
    const vendors = rows
      .filter((r) => nameOf.has(r.vendor_id as string))
      .map((r) => ({ vendorId: r.vendor_id as string, vendorName: nameOf.get(r.vendor_id as string)!, canWrite: r.can_write === true }))
      .sort((a, b) => a.vendorName.localeCompare(b.vendorName));
    return { canGrantAccess, vendors };
  } catch {
    return none;
  }
}

/** Buka portal vendor sebagai PENGAWAS (tanpa password vendor): hanya untuk akun bernama yang diberi akses vendor itu (internal_user_vendor_access).
 *  Sesi vendor yang terbentuk membawa penanda pengawas: Read saja = semua aksi vendor ditolak server; Write = boleh mengerjakan aksi vendor dengan nama
 *  pengawas tercatat sebagai pelakunya. Hak dibaca ulang dari database di tiap permintaan (lihat refreshSupervisorAccess). */
export async function openVendorAsSupervisorAction(
  vendorId: string
): Promise<LoginResult & { vendorId?: string; vendorName?: string; canWrite?: boolean; actor?: { username: string; name: string; allowedPages: string[] } }> {
  try {
    const who = await currentNamedUser();
    if (!who) return { ok: false, error: "Masuk dengan akun bernama untuk membuka portal vendor." };
    const db = supabaseServer();
    const [user, access, vendor] = await Promise.all([
      db.from("internal_role_users").select("active").eq("id", who.id).maybeSingle(),
      db.from("internal_user_vendor_access").select("can_write").eq("user_id", who.id).eq("vendor_id", vendorId).maybeSingle(),
      db.from("vendors_produksi").select("id,name").eq("id", vendorId).maybeSingle(),
    ]);
    if (user.error || access.error || vendor.error) return { ok: false, error: "Gagal menghubungi server, coba lagi." };
    if (!user.data || user.data.active === false) return { ok: false, error: "Akun tidak aktif." };
    if (!access.data || !vendor.data) return { ok: false, error: "Akun Anda tidak punya akses ke vendor ini." };
    const canWrite = access.data.can_write === true;
    const allowedPages = Array.from(VALID_VENDOR_PAGES);
    const token = await createVendorSessionToken(vendor.data.id, {
      vendorUserId: `pengawas:${who.id}`,
      username: who.username,
      name: who.name,
      allowedPages,
      supervisor: { internalUserId: who.id, canWrite },
    });
    (await cookies()).set(VENDOR_SESSION_COOKIE, token, sessionCookieOptions);
    return { ok: true, vendorId: vendor.data.id, vendorName: vendor.data.name, canWrite, actor: { username: who.username, name: who.name, allowedPages } };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Gagal membuka portal vendor." };
  }
}
