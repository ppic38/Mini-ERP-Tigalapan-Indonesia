"use client";

import { useMemo, useState } from "react";
import { Search } from "lucide-react";
import { cn } from "@/lib/utils";

/** Akses vendor per vendor: tidak ada entri = tidak boleh; "read" = hanya melihat; "write" = boleh mengerjakan aksi vendor itu. */
export type VendorAccessValue = Record<string, "read" | "write">;

/** Pilihan vendor yang boleh dibuka akun internal sebagai pengawas portal vendor (migration 0107, owner 2026-12-24):
 *  centang vendor, lalu pilih Read (hanya melihat) atau Write (boleh mengerjakan). `limit` = batas pemberi akses:
 *  vendor yang tidak ada di `limit` terkunci, dan Write hanya bisa dipilih di vendor yang `limit`-nya true (Write).
 *  Tanpa `limit` (Sysadmin) = bebas. Penjaga sebenarnya tetap di server. */
export function VendorAccessPicker({
  vendors,
  value,
  onChange,
  limit,
}: {
  vendors: { id: string; name: string }[];
  value: VendorAccessValue;
  onChange: (next: VendorAccessValue) => void;
  limit?: Record<string, boolean>;
}) {
  const [search, setSearch] = useState("");
  const q = search.trim().toLowerCase();
  const filtered = useMemo(() => (q ? vendors.filter((v) => v.name.toLowerCase().includes(q) || v.id.toLowerCase().includes(q)) : vendors), [vendors, q]);
  const locked = (id: string) => !!limit && !(id in limit);
  const writeBlocked = (id: string) => locked(id) || (!!limit && !limit[id] && value[id] !== "write");
  const count = Object.keys(value).length;

  function toggle(id: string) {
    if (locked(id)) return;
    const next = { ...value };
    if (id in next) delete next[id];
    else next[id] = "read";
    onChange(next);
  }
  function setLevel(id: string, level: "read" | "write") {
    if (locked(id) || (level === "write" && writeBlocked(id))) return;
    onChange({ ...value, [id]: level });
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2 rounded-md border border-[#DDE4EB] px-2.5 py-1.5">
        <Search size={13} className="text-text-muted" />
        <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Cari vendor…" className="flex-1 border-none bg-transparent font-sans text-[12px] outline-none" />
      </div>
      <div className="flex items-center justify-between font-sans text-[11.5px]">
        <span className="font-semibold text-action-primary">{count} vendor dipilih</span>
        <button
          type="button"
          onClick={() => onChange(Object.fromEntries(Object.entries(value).filter(([id]) => locked(id))) as VendorAccessValue)}
          className="font-semibold text-danger-fg underline"
        >
          Clear All
        </button>
      </div>
      <div className="max-h-[220px] overflow-y-auto rounded-md border border-[#E4E9EE]">
        {filtered.map((v) => {
          const level = value[v.id];
          const isLocked = locked(v.id);
          return (
            <div key={v.id} className={cn("flex items-center gap-2 border-b border-[#F1F4F7] px-3 py-1.5 font-sans text-[12px] last:border-b-0", isLocked && "opacity-55")}>
              <input type="checkbox" checked={!!level} disabled={isLocked} onChange={() => toggle(v.id)} className="h-3.5 w-3.5 flex-shrink-0" title={isLocked ? "Di luar akses Anda" : "Izinkan akun membuka portal vendor ini"} />
              <span className="flex-1 truncate font-medium text-[#31414F]">
                {v.name}
                {isLocked && <span className="ml-1.5 rounded bg-[#EEF3F8] px-1.5 py-px text-[9.5px] font-semibold text-text-muted">terkunci</span>}
              </span>
              <div className="flex overflow-hidden rounded-md border border-[#CBD5DF] text-[10.5px] font-semibold">
                {(["read", "write"] as const).map((lv) => {
                  const active = level === lv;
                  const off = !level || isLocked || (lv === "write" && writeBlocked(v.id));
                  return (
                    <button
                      key={lv}
                      type="button"
                      disabled={off && !active}
                      onClick={() => setLevel(v.id, lv)}
                      className={cn("px-2.5 py-[3px]", active ? "bg-action-primary text-white" : "bg-white text-text-muted", off && !active && "cursor-not-allowed opacity-40")}
                    >
                      {lv === "read" ? "Read" : "Write"}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
        {filtered.length === 0 && <div className="px-3 py-5 text-center font-sans text-[11.5px] text-text-muted">Tidak ada vendor yang cocok.</div>}
      </div>
    </div>
  );
}

export function vendorValueFromGrants(grants: { vendorId: string; canWrite: boolean }[]): VendorAccessValue {
  return Object.fromEntries(grants.map((g) => [g.vendorId, g.canWrite ? "write" : "read"])) as VendorAccessValue;
}

export function vendorGrantsFromValue(value: VendorAccessValue): { vendorId: string; canWrite: boolean }[] {
  return Object.entries(value).map(([vendorId, level]) => ({ vendorId, canWrite: level === "write" }));
}
