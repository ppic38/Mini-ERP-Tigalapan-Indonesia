"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { InternalPermissionPicker, type InternalPermValue } from "@/components/sysadmin/internal-permission-picker";
import { VendorAccessPicker, vendorGrantsFromValue, vendorValueFromGrants, type VendorAccessValue } from "@/components/sysadmin/vendor-access-picker";
import { grantorListUsersAction, grantorSetUserAccessAction, type GrantorView, type InternalRoleUserRow } from "@/lib/mrp/sysadminActions";
import { INTERNAL_ACCOUNTS } from "@/lib/internal-auth";
import { permsLabel, type ModulePerms } from "@/lib/auth/perms";

/** "Kelola Akses" untuk akun pemberi akses (migration 0107, owner 2026-12-24): mengatur modul, izin C/R/U/D, dan akses vendor akun lain,
 *  SEBATAS yang akun pemberi sendiri punya. Batasnya dijaga server (grantorSetUserAccessAction); layar ini hanya menguncinya supaya jelas. */
export function GrantorDialog({ onClose }: { onClose: () => void }) {
  const [view, setView] = useState<GrantorView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<InternalRoleUserRow | null>(null);

  const load = useCallback(async () => {
    const res = await grantorListUsersAction();
    if (res.ok) {
      setView(res.data);
      setError(null);
    } else setError(res.error);
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  const q = search.trim().toLowerCase();
  const users = useMemo(() => (view?.users ?? []).filter((u) => !q || `${u.username} ${u.name}`.toLowerCase().includes(q)), [view, q]);
  const label = (role: string) => INTERNAL_ACCOUNTS.find((a) => a.role === role)?.label ?? role;
  const vendorName = (id: string) => view?.vendors.find((v) => v.id === id)?.name ?? id;

  return (
    <div data-ro-keep="" className="fixed inset-0 z-[70] flex items-center justify-center bg-[#0B131B]/50 p-4" onClick={onClose}>
      <div className="flex max-h-[92vh] w-full max-w-[760px] flex-col rounded-lg bg-white shadow-[0_8px_24px_rgba(11,19,27,.2)]" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-border-subtle px-5 py-3.5">
          <div className="font-sans text-[13px] font-semibold text-text-primary">Kelola Akses</div>
          <button type="button" onClick={onClose} aria-label="Tutup" className="text-text-muted hover:text-text-primary">
            <X size={16} />
          </button>
        </div>
        {editing && view ? (
          <AccessEditor
            view={view}
            member={editing}
            onBack={() => setEditing(null)}
            onDone={async () => {
              await load();
              setEditing(null);
            }}
          />
        ) : (
          <div className="flex flex-col gap-3 overflow-y-auto px-5 py-4">
            <p className="font-sans text-[11.5px] leading-relaxed text-text-muted">
              Anda bisa mengatur modul, izin, dan akses vendor akun lain, sebatas yang Anda punya sendiri
              {view ? (
                <>
                  {" "}
                  (modul: {view.me.modules.map((m) => `${label(m.role)} ${permsLabel(m.perms)}`).join(", ") || "—"}
                  {view.me.vendors.length > 0 ? `; vendor: ${view.me.vendors.map((v) => `${vendorName(v.vendorId)} ${v.canWrite ? "Write" : "Read"}`).join(", ")}` : ""}).
                </>
              ) : (
                "."
              )}{" "}
              Akun Sysadmin, akun Anda sendiri, dan akun pemberi akses lain hanya bisa diatur Sysadmin. Setiap perubahan tercatat ke log audit.
            </p>
            <div className="flex items-center gap-2 rounded-md border border-[#DDE4EB] px-2.5 py-1.5">
              <Search size={13} className="text-text-muted" />
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Cari username/nama…" className="flex-1 border-none bg-transparent font-sans text-[12px] outline-none" />
            </div>
            {error && <div className="rounded-md border border-danger bg-danger-bg px-3 py-2 font-sans text-[11.5px] text-danger-fg">{error}</div>}
            {!view && !error && <div className="py-6 text-center font-sans text-xs text-text-muted">Memuat…</div>}
            {view && (
              <div className="overflow-hidden rounded-md border border-[#E4E9EE]">
                {users.map((u) => (
                  <div key={u.id} className="flex items-center gap-3 border-b border-[#F1F4F7] px-3.5 py-2.5 font-sans text-xs text-[#31414F] last:border-b-0">
                    <div className="min-w-0 flex-1">
                      <div className="truncate">
                        <span className="font-mono font-semibold">{u.username}</span> <span className="text-text-muted">· {u.name}</span>
                        {!u.active && <span className="ml-1.5 rounded bg-[#EEF1F4] px-1.5 py-px text-[10px] text-text-muted">nonaktif</span>}
                      </div>
                      <div className="mt-1 flex flex-wrap gap-1">
                        {u.modules.map((m) => (
                          <span key={m.role} className="rounded border border-border-subtle bg-[#F7F9FB] px-1.5 py-px text-[10.5px]">
                            {label(m.role)} · <span className="font-mono">{permsLabel(m.perms)}</span>
                          </span>
                        ))}
                        {u.vendorAccess.length > 0 && <span className="rounded border border-[#F0C79A] bg-[#FFF6EC] px-1.5 py-px text-[10.5px]">Vendor · {u.vendorAccess.length}</span>}
                      </div>
                    </div>
                    <Button onClick={() => setEditing(u)} variant="ghost" size="xs">
                      Atur Akses
                    </Button>
                  </div>
                ))}
                {users.length === 0 && <div className="px-4 py-6 text-center font-sans text-xs text-text-muted">Tidak ada akun yang bisa Anda atur.</div>}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function AccessEditor({ view, member, onBack, onDone }: { view: GrantorView; member: InternalRoleUserRow; onBack: () => void; onDone: () => void | Promise<void> }) {
  const [perms, setPerms] = useState<InternalPermValue>(() => Object.fromEntries(member.modules.map((m) => [m.role, m.perms])));
  const [vendorAccess, setVendorAccess] = useState<VendorAccessValue>(() => vendorValueFromGrants(member.vendorAccess));
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const moduleLimit = useMemo(() => Object.fromEntries(view.me.modules.map((m) => [m.role, m.perms])) as Partial<Record<(typeof view.me.modules)[number]["role"], ModulePerms>>, [view]);
  const vendorLimit = useMemo(() => Object.fromEntries(view.me.vendors.map((v) => [v.vendorId, v.canWrite])) as Record<string, boolean>, [view]);

  async function handleSave() {
    if (!reason.trim()) return setError("Alasan wajib diisi.");
    const grants = INTERNAL_ACCOUNTS.flatMap((a) => (perms[a.role] ? [{ role: a.role, perms: perms[a.role] as ModulePerms }] : []));
    setSaving(true);
    setError(null);
    const res = await grantorSetUserAccessAction(member.id, grants, vendorGrantsFromValue(vendorAccess), reason.trim());
    setSaving(false);
    if (!res.ok) return setError(res.error);
    await onDone();
  }

  return (
    <>
      <div className="flex flex-col gap-3 overflow-y-auto px-5 py-4">
        <div className="font-sans text-[12.5px] font-semibold text-text-primary">
          <span className="font-mono">{member.username}</span> <span className="font-normal text-text-muted">· {member.name}</span>
        </div>
        <InternalPermissionPicker homeRole={member.role} value={perms} onChange={setPerms} limit={moduleLimit} />
        <div className="mt-1 border-t border-border-subtle pt-3">
          <div className="mb-1 font-sans text-[12px] font-semibold text-text-primary">Portal Vendor Produksi</div>
          <VendorAccessPicker vendors={view.vendors} value={vendorAccess} onChange={setVendorAccess} limit={vendorLimit} />
        </div>
        <div>
          <div className="mb-1 font-sans text-[10.5px] font-medium uppercase tracking-wider text-text-muted">Alasan (wajib, tercatat ke log audit)</div>
          <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} className="input w-full" />
        </div>
        {error && <div className="rounded-md border border-danger bg-danger-bg px-3 py-2 font-sans text-[11.5px] text-danger-fg">{error}</div>}
      </div>
      <div className="flex justify-end gap-2 border-t border-border-subtle px-5 py-3.5">
        <button onClick={onBack} className="rounded-md border border-[#CBD5DF] bg-white px-3.5 py-[7px] font-sans text-xs font-semibold text-action-primary">
          Kembali
        </button>
        <Button onClick={handleSave} disabled={saving} variant="primary" size="sm">
          {saving ? "Menyimpan…" : "Simpan"}
        </Button>
      </div>
    </>
  );
}
