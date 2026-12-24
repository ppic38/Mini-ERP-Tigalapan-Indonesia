// Aturan pemberi akses (migration 0107, owner 2026-12-24) dalam bentuk fungsi murni supaya bisa diuji tanpa database.
// Dipakai grantorSetUserAccessAction (lib/mrp/sysadminActions.ts) -- itu penjaga sebenarnya; layar hanya mengunci tampilan.
import type { InternalRole } from "../internal-auth";
import type { ModulePerms } from "./perms";

export type VendorAccessGrant = { vendorId: string; canWrite: boolean };

/** `n` tidak melebihi `g` di setiap izin. */
export function permsWithin(n: ModulePerms, g: ModulePerms): boolean {
  return (!n.c || g.c) && (!n.r || g.r) && (!n.u || g.u) && (!n.d || g.d);
}

export function samePerms(a: ModulePerms | null, b: ModulePerms | null): boolean {
  if (!a || !b) return !a && !b;
  return a.c === b.c && a.r === b.r && a.u === b.u && a.d === b.d;
}

/** Daftar modul akhir sebuah akun setelah diubah pemberi akses.
 *  - `current` = modul akun sekarang; `requested` = daftar yang diminta (tidak ada di daftar / null = dicabut);
 *  - `held` = modul + izin milik pemberi akses (batas atas).
 *  Modul yang tidak dipegang pemberi akses harus tetap seperti semula; yang dipegang boleh diatur, izinnya tidak boleh melebihi izin pemberi
 *  (kecuali tidak diubah). Modul induk wajib tetap ada. Melempar Error berpesan Indonesia kalau melanggar. */
export function resolveGrantorModules(args: {
  home: InternalRole;
  current: Map<InternalRole, ModulePerms>;
  requested: Map<InternalRole, ModulePerms | null>;
  held: Map<InternalRole, ModulePerms>;
  label: (role: InternalRole) => string;
}): { role: InternalRole; perms: ModulePerms }[] {
  const { home, current, requested, held, label } = args;
  const out: { role: InternalRole; perms: ModulePerms }[] = [];
  for (const role of new Set<InternalRole>([...current.keys(), ...requested.keys()])) {
    const cur = current.get(role) ?? null;
    const req = requested.has(role) ? (requested.get(role) ?? null) : null;
    const mine = held.get(role);
    if (!mine) {
      if (!samePerms(cur, req)) throw new Error(`Modul ${label(role)} di luar akses Anda -- tidak bisa diubah.`);
      if (cur) out.push({ role, perms: cur });
      continue;
    }
    if (!req) {
      if (role === home) throw new Error(`Modul induk (${label(role)}) wajib tetap ada dan boleh dibaca.`);
      continue; // dicabut
    }
    if (!samePerms(req, cur) && !permsWithin(req, mine)) throw new Error(`Izin di modul ${label(role)} tidak boleh melebihi izin Anda sendiri di modul itu.`);
    out.push({ role, perms: req });
  }
  if (!out.some((g) => g.role === home)) throw new Error(`Modul induk (${label(home)}) wajib tetap ada dan boleh dibaca.`);
  return out;
}

/** Daftar vendor akhir (vendorId -> canWrite). Sama aturannya: vendor yang tidak dipegang tetap seperti semula; Write hanya kalau pemberi akses sendiri Write. */
export function resolveGrantorVendors(args: { current: Map<string, boolean>; requested: Map<string, boolean>; held: Map<string, boolean> }): VendorAccessGrant[] {
  const { current, requested, held } = args;
  const out: VendorAccessGrant[] = [];
  for (const vendorId of new Set<string>([...current.keys(), ...requested.keys()])) {
    const cur = current.has(vendorId) ? current.get(vendorId)! : null;
    const req = requested.has(vendorId) ? requested.get(vendorId)! : null;
    const mine = held.has(vendorId) ? held.get(vendorId)! : null;
    if (mine === null) {
      if (cur !== req) throw new Error(`Vendor ${vendorId} di luar akses Anda -- tidak bisa diubah.`);
      if (cur !== null) out.push({ vendorId, canWrite: cur });
      continue;
    }
    if (req === null) continue; // dicabut
    if (req && !mine && cur !== req) throw new Error(`Akses Write vendor ${vendorId} tidak boleh melebihi akses Anda sendiri (Read).`);
    out.push({ vendorId, canWrite: req });
  }
  return out;
}
