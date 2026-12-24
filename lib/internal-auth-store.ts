import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { InternalRole } from "./internal-auth";
import type { ModulePerms } from "./auth/perms";
import { loginInternalAction, loginInternalByUsernameAction, loginInternalUserAction, logoutInternalAction } from "./auth/actions";
import { registerSnapshotVendorScope, useMrpStore } from "./mrp/store";

// Revisi 2026-09-29 (migration 0060, owner: "procurement ternyata ada dua orang, fulan dan fulin
// ... biar tau siapa PIC-nya") -- `actors` menyimpan identitas anggota tim PER ROLE kalau login
// lewat loginUser (akun sub-user), `undefined` untuk role yang login lewat akun utama (password
// bersama). Dipakai AppShell buat menampilkan nama di topbar, TIDAK untuk proteksi (cookie httpOnly
// sungguhan yang jadi penjaga sebenarnya, lihat lib/auth/session.ts).
export type InternalActorInfo = { username: string; name: string };

// CATATAN MIGRASI SUPABASE: dulu login() mengecek password langsung terhadap
// INTERNAL_ACCOUNTS (plaintext, ter-bundle ke client). Sekarang password dicek
// server-only lewat Server Action loginInternalAction (lib/auth/actions.ts) yang juga
// men-set cookie httpOnly sungguhan (BISA lebih dari satu role aktif sekaligus, lihat
// lib/auth/session.ts) -- store ini cuma jadi CACHE hasilnya di client, dipakai
// AppShell/Sidebar untuk render, BUKAN lagi satu-satunya lapisan proteksi (proteksi
// sesungguhnya ada di proxy.ts, yang mengecek cookie tsb).
/** Identitas yang sedang AKTIF di browser ini = login TERAKHIR (role internal atau "vendor"). Satu browser
 *  boleh menyimpan beberapa sesi sekaligus (lihat catatan desain di lib/auth/session.ts), jadi perlu
 *  penanda mana yang sedang dipakai. Dipakai untuk memutuskan "Mode Sysadmin" (lihat isSysadminActive):
 *  tanpa ini, sesi Sysadmin yang lupa di-logout membuat SEMUA halaman (termasuk halaman vendor yang
 *  baru login) tampil sebagai Sysadmin. `null` = belum ada penanda (state lama sebelum fitur ini) atau
 *  akun aktifnya baru logout. */
export type ActiveIdentity = InternalRole | "vendor" | null;

/** Mode Sysadmin aktif kalau Sysadmin terbuka DAN identitas aktifnya Sysadmin (atau belum ada penanda --
 *  perilaku lama, Sysadmin yang dianggap aktif). Login modul/vendor lain SETELAH Sysadmin memindahkan
 *  identitas aktif sehingga halaman tampil normal sebagai modul/vendor itu. */
export function isSysadminActive(unlockedRoles: InternalRole[], activeIdentity: ActiveIdentity): boolean {
  return unlockedRoles.includes("sysadmin") && (activeIdentity === null || activeIdentity === "sysadmin");
}

/** Revisi 2026-12-10 (owner: FINANCE01 yang hanya punya akses Finance bisa membuka SCM/Produksi dll. dan pindah modul
 *  malah menampilkan username lain): login akun bernama MENGGANTI modul yang terbuka di browser ini -- modul dan nama
 *  dari login orang lain sebelumnya dibuang, hanya Sysadmin (login terpisah) yang dipertahankan. Sama dengan cookie
 *  sesi di server (issueNamedSession, lib/auth/actions.ts). */
function namedSessionState(
  prev: { unlockedRoles: InternalRole[]; actors: Partial<Record<InternalRole, InternalActorInfo>> },
  granted: InternalRole[],
  actor: InternalActorInfo | undefined
): { unlockedRoles: InternalRole[]; actors: Partial<Record<InternalRole, InternalActorInfo>> } {
  const keepSysadmin = prev.unlockedRoles.includes("sysadmin");
  const actors: Partial<Record<InternalRole, InternalActorInfo>> = {};
  if (keepSysadmin && prev.actors.sysadmin) actors.sysadmin = prev.actors.sysadmin;
  for (const r of granted) actors[r] = actor;
  return { unlockedRoles: Array.from(new Set([...(keepSysadmin ? (["sysadmin"] as InternalRole[]) : []), ...granted])), actors };
}

type InternalAuthState = {
  unlockedRoles: InternalRole[];
  actors: Partial<Record<InternalRole, InternalActorInfo>>;
  activeIdentity: ActiveIdentity;
  setActiveIdentity: (identity: ActiveIdentity) => void;
  /** Izin C/R/U/D akun bernama per modul (owner 2026-12-10, "Mode lihat saja"). Diisi saat login dan diperbarui
   *  AppShell dari server (getMyModulePermsAction). Modul tanpa entri = akses penuh. HANYA untuk tampilan. */
  modulePerms: Partial<Record<InternalRole, ModulePerms>>;
  setModulePerms: (perms: Partial<Record<InternalRole, ModulePerms>>) => void;
  login: (role: InternalRole, password: string) => Promise<boolean>;
  /** Login hanya dengan username + password; server menentukan modul yang boleh dimasuki. Mengembalikan modul
   *  pertama yang dibuka (modul induk), atau null kalau gagal. */
  loginByUsername: (username: string, password: string) => Promise<InternalRole | null>;
  /** Login akun ANGGOTA TIM lewat username unik (lihat loginInternalUserAction). */
  loginUser: (role: InternalRole, username: string, password: string) => Promise<boolean>;
  logout: (role: InternalRole) => void;
};

export const useInternalAuthStore = create<InternalAuthState>()(
  persist(
    (set, get) => ({
      unlockedRoles: [],
      actors: {},
      activeIdentity: null,
      setActiveIdentity: (identity) => set({ activeIdentity: identity }),
      modulePerms: {},
      setModulePerms: (perms) => set({ modulePerms: perms }),
      login: async (role, password) => {
        const result = await loginInternalAction(role, password);
        if (!result.ok) return false;
        const nextActors = { ...get().actors };
        delete nextActors[role];
        const nextPerms = { ...get().modulePerms };
        delete nextPerms[role]; // password modul = akun utama, akses penuh
        set({ unlockedRoles: Array.from(new Set([...get().unlockedRoles, role])), actors: nextActors, modulePerms: nextPerms, activeIdentity: role });
        // StoreHydrator sekarang cuma fetch snapshot sekali saat mount + saat fokus/poll berkala
        // (lihat components/shell/store-hydrator.tsx, demi navigasi antar halaman yang cepat) --
        // tanpa baris ini, halaman pertama setelah login akan kosong sampai fokus/poll berikutnya.
        // [NONAKTIF-SYSADMIN] 2026-12-09 (owner: Sysadmin lambat): login Sysadmin tidak memuat snapshot data. Mengaktifkan lagi: pakai baris yang dikomentari.
        if (role !== "sysadmin") void useMrpStore.getState().refresh();
        // void useMrpStore.getState().refresh();
        return true;
      },
      loginByUsername: async (username, password) => {
        const result = await loginInternalByUsernameAction(username, password);
        if (!result.ok || !result.landingRole) return null;
        const granted = result.roles && result.roles.length > 0 ? result.roles : [result.landingRole];
        set({ ...namedSessionState(get(), granted, result.actor), modulePerms: result.perms ?? {}, activeIdentity: result.landingRole });
        void useMrpStore.getState().refresh();
        return result.landingRole;
      },
      loginUser: async (role, username, password) => {
        const result = await loginInternalUserAction(role, username, password);
        if (!result.ok) return false;
        // Satu akun bisa membuka beberapa modul sekaligus (migration 0098): semua modul yang diizinkan ikut aktif.
        const granted = result.roles && result.roles.length > 0 ? result.roles : [role];
        set({ ...namedSessionState(get(), granted, result.actor), modulePerms: result.perms ?? {}, activeIdentity: role });
        // [NONAKTIF-SYSADMIN] lihat catatan di login di atas.
        if (role !== "sysadmin") void useMrpStore.getState().refresh();
        // void useMrpStore.getState().refresh();
        return true;
      },
      logout: (role) => {
        void logoutInternalAction(role);
        // Akun bernama multi-modul: keluar dari semua modul akun itu sekaligus (sama dengan logoutInternalAction).
        const who = get().actors[role]?.username;
        const leaving = new Set<InternalRole>([role, ...(Object.entries(get().actors) as [InternalRole, InternalActorInfo | undefined][]).filter(([, a]) => who && a?.username === who).map(([r]) => r)]);
        const nextActors = { ...get().actors };
        for (const r of leaving) delete nextActors[r];
        const nextPerms = { ...get().modulePerms };
        for (const r of leaving) delete nextPerms[r];
        const active = get().activeIdentity;
        set({ unlockedRoles: get().unlockedRoles.filter((r) => !leaving.has(r)), actors: nextActors, modulePerms: nextPerms, activeIdentity: active && active !== "vendor" && leaving.has(active) ? null : active });
      },
    }),
    { name: "internal-auth-v1" }
  )
);

registerSnapshotVendorScope(() => useInternalAuthStore.getState().activeIdentity === "vendor");
