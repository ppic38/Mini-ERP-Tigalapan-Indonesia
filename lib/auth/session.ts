import "server-only";
import { SignJWT, jwtVerify } from "jose";
import type { InternalRole } from "../internal-auth";
import { FULL_PERMS, OP_LABEL, parsePerms, permsAllow, permsFromRow, type InternalOp, type ModulePerms } from "./perms";

// CATATAN DESAIN (revisi setelah testing lintas-modul): DULU ada SATU cookie sesi untuk
// internal+vendor sekaligus, isinya cuma SATU role/vendor -- akibatnya login ke modul lain (atau
// ke Vendor Produksi) di tab lain diam-diam MENIMPA/menghapus sesi modul yang sedang aktif di tab
// sebelumnya (karena satu browser = satu cookie jar, dibagi semua tab). Sekarang dipecah:
//   - Cookie internal (`erp_internal_session`) isinya ARRAY role yang lagi aktif (mis. bisa PPIC
//     DAN Finance login bersamaan di tab berbeda, sama seperti `unlockedRoles[]` di app lama yang
//     berbasis localStorage) -- login role baru MENAMBAH ke array ini, bukan mengganti.
//   - Cookie vendor (`erp_vendor_session`) TERPISAH TOTAL dari cookie internal -- login/logout
//     vendor tidak lagi menyentuh sesi role internal manapun, dan sebaliknya.
// Beda browser/device (pengguna berbeda sungguhan) SUDAH otomatis punya cookie jar sendiri-sendiri
// dari dulu -- pemisahan ini murni untuk kasus SATU browser dipakai gonta-ganti banyak
// role/vendor sekaligus (skenario testing).
export const INTERNAL_SESSION_COOKIE = "erp_internal_session";
export const VENDOR_SESSION_COOKIE = "erp_vendor_session";

// 30 hari -- jauh lebih longgar dari kebutuhan kerja normal manapun (praktis "tanpa batas" untuk
// pemakaian sehari-hari), tapi tetap ada masa berlaku (bukan token abadi) sebagai jaring pengaman
// keamanan standar. Digabung dengan fix cross-tab di atas, sesi seharusnya nyaris tidak pernah
// terasa "habis sendiri" lagi selama dipakai wajar.
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;

/** Identitas anggota tim vendor (owner 2026-09-27, migration 0057) -- HANYA ada kalau yang login
 *  adalah akun sub-user (vendor_users), bukan akun utama vendor. `allowedPages` = daftar path yang
 *  boleh diakses (dicek proxy.ts); array kosong berarti tidak ada halaman kerja yang diizinkan
 *  (jarang terjadi, tapi tidak dianggap "akses penuh" seperti akun utama). */
export type VendorActor = {
  vendorUserId: string;
  username: string;
  name: string;
  allowedPages: string[];
  /** Akun INTERNAL yang membuka portal vendor ini sebagai "pengawas" (migration 0107, owner 2026-12-24): bukan anggota tim vendor.
   *  `canWrite` false = hanya Read (semua aksi vendor ditolak server). Dibaca ulang dari database di requireSession. */
  supervisor?: { internalUserId: string; canWrite: boolean };
};

/** Identitas anggota tim modul internal (owner 2026-09-29, migration 0060) -- HANYA ada untuk role
 *  yang login-nya lewat akun sub-user (internal_role_users), bukan akun utama modul (password
 *  bersama). Satu cookie sesi internal bisa punya BEBERAPA role aktif sekaligus (lihat catatan di
 *  atas), jadi actor disimpan per-role (array), BUKAN satu field tunggal -- role yang login lewat
 *  akun utama tidak punya entri di sini sama sekali. */
export type InternalActor = {
  internalUserId: string;
  username: string;
  name: string;
  role: InternalRole;
  /** Izin C/R/U/D akun ini DI MODUL `role` (migration 0094, owner 2026-12-09). Tidak ada = akses penuh
   *  (token lama, akun yang tidak dibatasi). Satu akun bernama bisa punya beberapa actor sekaligus,
   *  satu per modul yang boleh dimasukinya, masing-masing dengan izinnya sendiri. */
  perms?: ModulePerms;
};

export type Session = { internalRoles: InternalRole[]; internalActors: InternalActor[]; vendorId: string | null; vendorActor: VendorActor | null };

/** Interface minimal yang dipenuhi baik `next/headers` cookies() (Server Action/Component)
 *  MAUPUN `NextRequest.cookies` (proxy.ts) -- supaya readSession() bisa dipakai dari keduanya. */
type ReadableCookies = { get(name: string): { value: string } | undefined };

function secretKey() {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error("SESSION_SECRET belum di-set (lihat .env.local / env var Vercel).");
  return new TextEncoder().encode(secret);
}

async function signToken(payload: Record<string, unknown>): Promise<string> {
  return new SignJWT(payload).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime(`${SESSION_TTL_SECONDS}s`).sign(secretKey());
}

export async function createInternalSessionToken(roles: InternalRole[], actors: InternalActor[] = []): Promise<string> {
  return signToken({ kind: "internal", roles, actors });
}

/** `actor` diisi HANYA untuk login sub-user (loginVendorUserAction) -- login akun utama vendor
 *  (loginVendorAction) tetap memanggil ini tanpa `actor`, sama seperti sebelum migration 0057. */
export async function createVendorSessionToken(vendorId: string, actor?: VendorActor): Promise<string> {
  return signToken({ kind: "vendor", vendorId, actor: actor ?? null });
}

function parseInternalActor(raw: unknown): InternalActor | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, unknown>;
  if (typeof a.internalUserId !== "string" || typeof a.username !== "string" || typeof a.name !== "string" || typeof a.role !== "string") return null;
  const perms = parsePerms(a.perms);
  return { internalUserId: a.internalUserId, username: a.username, name: a.name, role: a.role as InternalRole, ...(perms ? { perms } : {}) };
}

async function verifyInternalToken(token: string | undefined): Promise<{ roles: InternalRole[]; actors: InternalActor[] }> {
  if (!token) return { roles: [], actors: [] };
  try {
    const { payload } = await jwtVerify(token, secretKey());
    if (payload.kind === "internal" && Array.isArray(payload.roles)) {
      const roles = (payload.roles as unknown[]).filter((r): r is InternalRole => typeof r === "string");
      const actors = Array.isArray(payload.actors) ? (payload.actors as unknown[]).map(parseInternalActor).filter((a): a is InternalActor => a !== null) : [];
      return { roles, actors };
    }
    return { roles: [], actors: [] };
  } catch {
    return { roles: [], actors: [] };
  }
}

function parseVendorActor(raw: unknown): VendorActor | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, unknown>;
  if (typeof a.vendorUserId !== "string" || typeof a.username !== "string" || typeof a.name !== "string" || !Array.isArray(a.allowedPages)) return null;
  const sup = a.supervisor && typeof a.supervisor === "object" ? (a.supervisor as Record<string, unknown>) : null;
  const supervisor = sup && typeof sup.internalUserId === "string" ? { internalUserId: sup.internalUserId, canWrite: sup.canWrite === true } : undefined;
  return { vendorUserId: a.vendorUserId, username: a.username, name: a.name, allowedPages: a.allowedPages.filter((p): p is string => typeof p === "string"), ...(supervisor ? { supervisor } : {}) };
}

async function verifyVendorToken(token: string | undefined): Promise<{ vendorId: string; vendorActor: VendorActor | null } | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, secretKey());
    if (payload.kind === "vendor" && typeof payload.vendorId === "string") return { vendorId: payload.vendorId, vendorActor: parseVendorActor(payload.actor) };
    return null;
  } catch {
    return null;
  }
}

/** Baca kedua cookie sesi (internal + vendor) sekaligus jadi satu objek Session. Dipakai dari
 *  proxy.ts (lewat NextRequest.cookies) DAN dari requireSession() di bawah (lewat next/headers
 *  cookies()) -- satu sumber kebenaran untuk cara membaca sesi, tidak duplikat logic. */
export async function readSession(cookieStore: ReadableCookies): Promise<Session> {
  const [internal, vendor] = await Promise.all([
    verifyInternalToken(cookieStore.get(INTERNAL_SESSION_COOKIE)?.value),
    verifyVendorToken(cookieStore.get(VENDOR_SESSION_COOKIE)?.value),
  ]);
  return { internalRoles: internal.roles, internalActors: internal.actors, vendorId: vendor?.vendorId ?? null, vendorActor: vendor?.vendorActor ?? null };
}

/** Cari actor (nama anggota tim) untuk 1 role tertentu -- `null` kalau role itu login lewat akun
 *  utama (password bersama), bukan akun sub-user. Dipakai action yang ingin mencatat "siapa
 *  klik" ke internal_action_log (lihat requireInternalRoleWithActor di lib/mrp/actions.ts). */
export function internalActorForRole(session: Session, role: InternalRole): InternalActor | null {
  return session.internalActors.find((a) => a.role === role) ?? null;
}

/** Dipakai dari DALAM setiap Server Action yang memutasi data (lib/mrp/actions.ts, dst.) --
 *  proxy.ts TIDAK bisa dijadikan satu-satunya lapisan proteksi buat Server Function (lihat
 *  catatan di proxy.ts & docs Next.js: guides/server-actions.md#security), jadi tiap action
 *  wajib panggil ini sendiri di baris pertama sebelum menyentuh Supabase. */
export async function requireSession(): Promise<Session> {
  const { cookies } = await import("next/headers");
  const raw = await readSession(await cookies());
  if (raw.internalRoles.length === 0 && !raw.vendorId) {
    throw new Error("Unauthorized: sesi login tidak valid atau kedaluwarsa.");
  }
  // Akun bernama yang izinnya dibatasi/multi-modul: izin dibaca ulang dari database supaya perubahan
  // Sysadmin (cabut modul, ubah C/R/U/D, nonaktifkan akun) berlaku seketika, tidak menunggu login ulang.
  const session = await refreshSupervisorAccess(await refreshRestrictedActors(raw));
  if (session.internalRoles.length === 0 && !session.vendorId) {
    throw new Error("Unauthorized: akses akun ini sudah dicabut oleh Sysadmin. Silakan login ulang.");
  }
  return session;
}

type GrantCacheEntry = { at: number; active: boolean; homeRole: string; grants: Map<string, ModulePerms> };
const GRANT_CACHE_MS = 10_000;
const grantCache = new Map<string, GrantCacheEntry>();
/** Setelah galat baca izin (mis. tabel belum ada), jangan coba lagi tiap request selama jeda ini. */
let grantReadBackoffUntil = 0;

/** Berlaku untuk akun bernama (internal_role_users). Akun yang di cookie-nya sudah membawa `perms`
 *  (multi-modul/dibatasi) ikut dicabut/diubah seketika; akun lama tanpa `perms` hanya berubah kalau
 *  Sysadmin sudah memberinya baris izin -- selain itu perilakunya sama persis seperti sebelum migration
 *  0094. Galat database (mis. migration belum dijalankan) = pakai isi cookie apa adanya, supaya login
 *  tidak ikut terkunci. */
async function refreshRestrictedActors(session: Session): Promise<Session> {
  if (session.internalActors.length === 0 || Date.now() < grantReadBackoffUntil) return session;
  const ids = Array.from(new Set(session.internalActors.map((a) => a.internalUserId)));
  const now = Date.now();
  const missing = ids.filter((id) => {
    const c = grantCache.get(id);
    return !c || now - c.at > GRANT_CACHE_MS;
  });
  if (missing.length > 0) {
    try {
      const { supabaseServer } = await import("../supabase/server");
      const db = supabaseServer();
      const [users, mods] = await Promise.all([
        db.from("internal_role_users").select("id,role,active").in("id", missing),
        db.from("internal_user_modules").select("user_id,role,can_create,can_read,can_update,can_delete").in("user_id", missing),
      ]);
      if (users.error || mods.error) {
        grantReadBackoffUntil = Date.now() + 60_000;
        return session;
      }
      for (const id of missing) {
        const u = (users.data ?? []).find((r) => r.id === id);
        const grants = new Map<string, ModulePerms>();
        for (const m of (mods.data ?? []).filter((r) => r.user_id === id)) grants.set(m.role as string, permsFromRow(m));
        grantCache.set(id, { at: now, active: !!u && u.active !== false, homeRole: (u?.role as string) ?? "", grants });
      }
    } catch {
      grantReadBackoffUntil = Date.now() + 60_000;
      return session;
    }
  }
  const dropped = new Set<InternalRole>();
  const actors: InternalActor[] = [];
  for (const a of session.internalActors) {
    const c = grantCache.get(a.internalUserId);
    const row = c?.grants.get(a.role);
    if (!c || (!a.perms && !row)) {
      actors.push(a);
      continue;
    }
    const perms = row ?? (a.role === c.homeRole ? FULL_PERMS : undefined);
    if (!c.active || !perms || !perms.r) {
      dropped.add(a.role);
      continue;
    }
    actors.push({ ...a, perms });
  }
  if (dropped.size === 0 && actors.every((a, i) => a === session.internalActors[i])) return session;
  return { ...session, internalActors: actors, internalRoles: session.internalRoles.filter((r) => !dropped.has(r)) };
}

type SupervisorCacheEntry = { at: number; active: boolean; canWrite: Map<string, boolean> };
const supervisorCache = new Map<string, SupervisorCacheEntry>();

/** Pengawas vendor (akun internal yang membuka portal vendor, migration 0107): hak vendor itu dibaca ulang dari database
 *  supaya pencabutan / perubahan Read-Write oleh Sysadmin (atau pemberi akses) berlaku seketika. Akses dicabut = sesi vendor
 *  dibuang dari sesi ini. Galat database (mis. migration belum dijalankan) = pakai isi cookie apa adanya. */
async function refreshSupervisorAccess(session: Session): Promise<Session> {
  const actor = session.vendorActor;
  const sup = actor?.supervisor;
  if (!actor || !sup || !session.vendorId) return session;
  const now = Date.now();
  let entry = supervisorCache.get(sup.internalUserId);
  if (!entry || now - entry.at > GRANT_CACHE_MS) {
    try {
      const { supabaseServer } = await import("../supabase/server");
      const db = supabaseServer();
      const [user, access] = await Promise.all([
        db.from("internal_role_users").select("id,active").eq("id", sup.internalUserId).maybeSingle(),
        db.from("internal_user_vendor_access").select("vendor_id,can_write").eq("user_id", sup.internalUserId),
      ]);
      if (user.error || access.error) return session;
      entry = { at: now, active: !!user.data && user.data.active !== false, canWrite: new Map((access.data ?? []).map((r) => [r.vendor_id as string, r.can_write === true])) };
      supervisorCache.set(sup.internalUserId, entry);
    } catch {
      return session;
    }
  }
  if (!entry.active || !entry.canWrite.has(session.vendorId)) return { ...session, vendorId: null, vendorActor: null };
  const canWrite = entry.canWrite.get(session.vendorId) === true;
  return canWrite === sup.canWrite ? session : { ...session, vendorActor: { ...actor, supervisor: { ...sup, canWrite } } };
}

export function requireInternalRole(session: Session, role: InternalRole, op?: InternalOp): void {
  if (!session.internalRoles.includes(role)) {
    // Sysadmin bisa MELIHAT semua halaman modul (proxy.ts) tapi bukan menjalankan transaksi modul --
    // pesannya dibuat jelas supaya tidak dikira error sistem.
    if (session.internalRoles.includes("sysadmin")) {
      throw new Error(`Mode Sysadmin hanya untuk melihat & mengoreksi -- aksi ini milik modul ${role}. Untuk koreksi data pakai menu Sysadmin.`);
    }
    throw new Error(`Forbidden: aksi ini hanya untuk modul ${role}.`);
  }
  // Izin C/R/U/D akun bernama (migration 0094). Akun utama / akun tanpa pembatasan tidak punya `perms` -> lolos.
  if (op) {
    const actor = internalActorForRole(session, role);
    if (!permsAllow(actor?.perms, op)) {
      throw new Error(`Forbidden: akun Anda tidak diizinkan ${OP_LABEL[op]} di modul ${role}. Minta Sysadmin mengubah izin akun Anda.`);
    }
  }
}

/** Sama seperti requireInternalRole tapi mengizinkan LEBIH DARI SATU role -- dipakai untuk data
 *  yang diupload satu modul tapi wajar dibaca modul lain juga (mis. bukti pembayaran invoice:
 *  diupload Finance, tapi dibaca juga oleh Procurement untuk diserahkan ke vendor material). */
export function requireAnyInternalRole(session: Session, roles: InternalRole[]): void {
  if (!roles.some((role) => session.internalRoles.includes(role))) {
    throw new Error(`Forbidden: aksi ini hanya untuk modul ${roles.join("/")}.`);
  }
}

export const sessionCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax" as const,
  path: "/",
  maxAge: SESSION_TTL_SECONDS,
};
