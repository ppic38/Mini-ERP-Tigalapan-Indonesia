"use client";

import { useMemo, useState } from "react";
import { Check, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { INTERNAL_ACCOUNTS, type InternalRole } from "@/lib/internal-auth";
import { FULL_PERMS, type ModulePerms } from "@/lib/auth/perms";

export type InternalPermValue = Partial<Record<InternalRole, ModulePerms | null>>;

const PERM_ITEMS: { key: keyof ModulePerms; label: string; hint: string }[] = [
  { key: "r", label: "Read", hint: "Melihat data" },
  { key: "c", label: "Create", hint: "Menambah data" },
  { key: "u", label: "Update", hint: "Mengubah data" },
  { key: "d", label: "Delete", hint: "Menghapus / membatalkan" },
];

/** Picker modul + izin C/R/U/D akun internal -- tampilan sama dengan picker izin tim vendor
 *  (components/mrp/vendor-permission-picker.tsx): modul di kiri (badge "x/4"), panel izin di kanan
 *  setelah modul diklik, pencarian, Select All / Deselect All, Clear All (owner 2026-12-09).
 *  `value[role]` = izin modul itu, `null`/kosong = akun tidak boleh masuk modul itu. Modul induk selalu
 *  aktif dan wajib Read. Sysadmin tidak ditawarkan. */
export function InternalPermissionPicker({
  homeRole,
  value,
  onChange,
  limit,
}: {
  homeRole: InternalRole;
  value: InternalPermValue;
  onChange: (next: InternalPermValue) => void;
  /** Batas pemberi akses (migration 0107): modul yang tidak ada di sini terkunci (tidak bisa diubah), dan izin di modul yang ada
   *  tidak bisa dinyalakan melebihi batas. Tanpa `limit` (Sysadmin) = bebas. Penjaga sebenarnya tetap di server. */
  limit?: Partial<Record<InternalRole, ModulePerms>>;
}) {
  const [search, setSearch] = useState("");
  const [activeRole, setActiveRole] = useState<InternalRole | null>(null);

  const modules = INTERNAL_ACCOUNTS.filter((a) => a.role !== "sysadmin");
  const q = search.trim().toLowerCase();
  const filtered = useMemo(
    () => (q ? modules.filter((m) => m.label.toLowerCase().includes(q) || PERM_ITEMS.some((p) => p.label.toLowerCase().includes(q))) : modules),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [q]
  );

  const permsOf = (role: InternalRole): ModulePerms | null => value[role] ?? null;
  const countOf = (role: InternalRole) => {
    const p = permsOf(role);
    return p ? PERM_ITEMS.filter((i) => p[i.key]).length : 0;
  };
  const totalSlots = modules.length * PERM_ITEMS.length;
  const selectedCount = modules.reduce((s, m) => s + countOf(m.role), 0);

  function set(role: InternalRole, p: ModulePerms | null) {
    onChange({ ...value, [role]: p });
  }
  const lockedModule = (role: InternalRole) => !!limit && !limit[role];
  /** Izin penuh yang masih boleh diberikan di modul ini (sebatas batas pemberi akses). */
  const fullFor = (role: InternalRole): ModulePerms => {
    const l = limit?.[role];
    return l ? { c: FULL_PERMS.c && l.c, r: true, u: FULL_PERMS.u && l.u, d: FULL_PERMS.d && l.d } : { ...FULL_PERMS };
  };
  const permBlocked = (role: InternalRole, key: keyof ModulePerms) => lockedModule(role) || (!!limit && !limit[role]?.[key] && !permsOf(role)?.[key]);
  function toggleModule(role: InternalRole) {
    if (role === homeRole || lockedModule(role)) return;
    set(role, permsOf(role) ? null : fullFor(role));
  }
  function togglePerm(role: InternalRole, key: keyof ModulePerms) {
    const cur = permsOf(role);
    if (!cur || lockedModule(role)) return;
    if (role === homeRole && key === "r") return;
    if (!cur[key] && permBlocked(role, key)) return;
    const next = { ...cur, [key]: !cur[key] };
    // Read adalah syarat: mematikan Read mematikan semuanya; menyalakan C/U/D otomatis menyalakan Read.
    if (key === "r" && !next.r) return set(role, null);
    if (key !== "r" && next[key]) next.r = true;
    set(role, next);
  }
  function selectAll(role: InternalRole) {
    if (lockedModule(role)) return;
    set(role, fullFor(role));
  }
  function deselectAll(role: InternalRole) {
    if (lockedModule(role)) return;
    // Modul induk tetap boleh dibaca (kalau tidak, akun tidak bisa login).
    set(role, role === homeRole ? { c: false, r: true, u: false, d: false } : null);
  }
  function clearAll() {
    const next: InternalPermValue = { ...value };
    for (const m of modules) {
      if (lockedModule(m.role)) continue;
      next[m.role] = m.role === homeRole ? { c: false, r: true, u: false, d: false } : null;
    }
    onChange(next);
  }

  const active = modules.find((m) => m.role === activeRole) ?? null;
  const activePerms = active ? permsOf(active.role) : null;

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2 rounded-md border border-[#DDE4EB] px-2.5 py-1.5">
        <Search size={13} className="text-text-muted" />
        <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Cari modul/izin…" className="flex-1 border-none bg-transparent font-sans text-[12px] outline-none" />
      </div>
      <div className="flex items-center justify-between font-sans text-[11.5px]">
        <span className="flex items-center gap-1.5 font-semibold text-action-primary">
          <Check size={13} />
          {selectedCount} dari {totalSlots} izin dipilih
        </span>
        <button type="button" onClick={clearAll} className="font-semibold text-danger-fg underline">
          Clear All
        </button>
      </div>

      <div className="grid grid-cols-[1.1fr_1.4fr] gap-2 overflow-hidden rounded-md border border-[#E4E9EE] max-md:grid-cols-1" style={{ minHeight: 220 }}>
        <div className="max-h-[320px] overflow-y-auto border-r border-[#E4E9EE] bg-[#FBFCFD]">
          {filtered.map((m) => {
            const selected = countOf(m.role);
            const total = PERM_ITEMS.length;
            const isActive = m.role === activeRole;
            const isHome = m.role === homeRole;
            return (
              <button
                key={m.role}
                type="button"
                onClick={() => setActiveRole(m.role)}
                className={cn("flex w-full items-center gap-2 border-b border-[#F1F4F7] px-3 py-2 text-left font-sans text-[12px] transition-colors", isActive ? "bg-action-primary text-white" : "text-[#31414F] hover:bg-white")}
              >
                <input
                  type="checkbox"
                  checked={selected > 0}
                  disabled={isHome || lockedModule(m.role)}
                  onClick={(e) => e.stopPropagation()}
                  onChange={() => toggleModule(m.role)}
                  title={lockedModule(m.role) ? "Di luar akses Anda" : isHome ? "Modul induk selalu aktif" : "Izinkan akun masuk ke modul ini"}
                  className="h-3.5 w-3.5 flex-shrink-0"
                />
                <span className="flex-1 truncate font-medium">
                  {m.label}
                  {isHome && <span className={cn("ml-1.5 rounded px-1.5 py-px text-[9.5px] font-semibold", isActive ? "bg-white/20" : "bg-[#EEF3F8] text-text-muted")}>induk</span>}
                  {lockedModule(m.role) && <span className={cn("ml-1.5 rounded px-1.5 py-px text-[9.5px] font-semibold", isActive ? "bg-white/20" : "bg-[#EEF3F8] text-text-muted")}>terkunci</span>}
                </span>
                <span
                  className={cn(
                    "flex-shrink-0 rounded-full px-1.5 py-px font-mono text-[10px] font-semibold",
                    selected === total ? (isActive ? "bg-white/20 text-white" : "bg-success-bg text-success-fg") : selected > 0 ? (isActive ? "bg-white/20 text-white" : "bg-warning-bg text-warning-fg") : isActive ? "bg-white/20 text-white" : "bg-[#EEF1F4] text-text-muted"
                  )}
                >
                  {selected}/{total}
                </span>
              </button>
            );
          })}
          {filtered.length === 0 && <div className="px-3 py-6 text-center font-sans text-[11.5px] text-text-muted">Tidak ada yang cocok.</div>}
        </div>

        <div className="max-h-[320px] overflow-y-auto p-3">
          {!active ? (
            <div className="flex h-full items-center justify-center font-sans text-[11.5px] text-text-muted">Pilih modul di sebelah kiri untuk mengatur izinnya.</div>
          ) : (
            <>
              <div className="mb-2 flex items-center justify-between">
                <div className="font-sans text-[12.5px] font-semibold text-text-primary">{active.label}</div>
                <div className="flex gap-1.5">
                  <button type="button" onClick={() => selectAll(active.role)} className="rounded-md border border-[#CBD5DF] px-2 py-[3px] font-sans text-[10.5px] font-semibold text-action-primary">
                    Select All
                  </button>
                  <button type="button" onClick={() => deselectAll(active.role)} className="rounded-md border border-[#CBD5DF] px-2 py-[3px] font-sans text-[10.5px] font-semibold text-danger-fg">
                    Deselect All
                  </button>
                </div>
              </div>
              {lockedModule(active.role) && <div className="mb-2 rounded-md bg-[#F7F9FB] px-2.5 py-1.5 font-sans text-[11px] text-text-muted">Modul ini di luar akses Anda, jadi izinnya tidak bisa diubah.</div>}
              {!activePerms && !lockedModule(active.role) && <div className="mb-2 rounded-md bg-[#F7F9FB] px-2.5 py-1.5 font-sans text-[11px] text-text-muted">Akun belum boleh masuk modul ini. Centang izin di bawah untuk mengaktifkannya.</div>}
              <div className="grid grid-cols-2 gap-1.5">
                {PERM_ITEMS.filter((p) => !q || p.label.toLowerCase().includes(q) || active.label.toLowerCase().includes(q)).map((p) => {
                  const checked = !!activePerms?.[p.key];
                  const locked = (active.role === homeRole && p.key === "r") || permBlocked(active.role, p.key);
                  return (
                    <label
                      key={p.key}
                      title={p.hint}
                      className={cn("flex items-center gap-1.5 rounded-md border px-2 py-1.5 font-sans text-[11.5px]", checked ? "border-accent-blue bg-info-bg text-action-primary" : "border-[#E4E9EE] text-[#31414F]")}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={locked}
                        onChange={() => {
                          if (!activePerms) {
                            // Mengaktifkan modul lewat satu izin: izin itu + Read.
                            set(active.role, { c: false, r: true, u: false, d: false, [p.key]: true });
                          } else {
                            togglePerm(active.role, p.key);
                          }
                        }}
                        className="h-3.5 w-3.5"
                      />
                      <span>
                        {p.label}
                        <span className="ml-1 text-[10px] text-text-muted">· {p.hint}</span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
