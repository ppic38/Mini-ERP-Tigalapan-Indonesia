// Izin per modul untuk akun bernama modul internal (migration 0094, owner 2026-12-09).
// File ini murni (tanpa server-only) supaya dipakai bersama sesi server, aksi Sysadmin, dan UI.

/** Jenis operasi yang diperiksa server. "write" = aksi tulis yang belum diklasifikasi: lolos kalau akun
 *  boleh minimal salah satu dari create/update/delete (akun hanya-baca tidak lolos). */
export type InternalOp = "create" | "read" | "update" | "delete" | "write";

/** c = create, r = read, u = update, d = delete. */
export type ModulePerms = { c: boolean; r: boolean; u: boolean; d: boolean };

export const FULL_PERMS: ModulePerms = { c: true, r: true, u: true, d: true };

export function permsAllow(perms: ModulePerms | undefined, op: InternalOp): boolean {
  if (!perms) return true; // tanpa penanda izin = akses penuh (akun utama, akun lama, akun tanpa pembatasan)
  switch (op) {
    case "create":
      return perms.r && perms.c;
    case "update":
      return perms.r && perms.u;
    case "delete":
      return perms.r && perms.d;
    case "read":
      return perms.r;
    case "write":
      return perms.r && (perms.c || perms.u || perms.d);
  }
}

export const OP_LABEL: Record<InternalOp, string> = {
  create: "menambah data (Create)",
  read: "melihat data (Read)",
  update: "mengubah data (Update)",
  delete: "menghapus/membatalkan data (Delete)",
  write: "mengubah data",
};

export function parsePerms(raw: unknown): ModulePerms | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const p = raw as Record<string, unknown>;
  if (typeof p.c !== "boolean" || typeof p.r !== "boolean" || typeof p.u !== "boolean" || typeof p.d !== "boolean") return undefined;
  return { c: p.c, r: p.r, u: p.u, d: p.d };
}

/** Baris tabel internal_user_modules -> izin. */
export function permsFromRow(row: { can_create?: boolean | null; can_read?: boolean | null; can_update?: boolean | null; can_delete?: boolean | null }): ModulePerms {
  return { c: row.can_create !== false, r: row.can_read !== false, u: row.can_update !== false, d: row.can_delete !== false };
}

/** Ringkasan singkat untuk tabel, mis. "R", "C R U", "C R U D". */
export function permsLabel(p: ModulePerms): string {
  const out = [p.c && "C", p.r && "R", p.u && "U", p.d && "D"].filter(Boolean);
  return out.length ? out.join(" ") : "—";
}
