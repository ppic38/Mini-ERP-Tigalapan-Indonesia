"use client";

import { createElement, useState } from "react";
import Link from "next/link";
import {
  ChevronDown,
  ChevronRight,
  LayoutGrid,
  ClipboardList,
  Package,
  Wallet,
  ShieldCheck,
  Building2,
  CheckCircle2,
  Send,
  Truck,
  FileText,
  Users,
  Settings,
  Boxes,
  Receipt,
  Lock,
  Database,
  X,
  BookOpen,
  PanelLeftClose,
  PanelLeftOpen,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import type { NavGroup, NavItem } from "@/lib/shell/nav";

function iconForLabel(label: string): LucideIcon {
  const l = label.toLowerCase();
  if (l.includes("dashboard") || l.includes("overview")) return LayoutGrid;
  if (l.includes("mrp") || l.includes("planning")) return ClipboardList;
  if (l.includes("purchase order") || l.includes("po ") || l === "po" || l.includes("po produksi") || l.includes("po material")) return Package;
  if (l.includes("payment") || l.includes("ledger")) return Wallet;
  if (l.includes("master data")) return Database;
  if (l.includes("approval") || l.includes("master panel") || l.includes("sla")) return ShieldCheck;
  if (l.includes("vendor") || l.includes("entities")) return Building2;
  if (l.includes("receive") || l.includes("monitoring")) return CheckCircle2;
  if (l.includes("pengiriman") || l.includes("delivery")) return Truck;
  if (l.includes("invoice") || l.includes("laporan")) return Receipt;
  if (l.includes("material") || l.includes("raw material")) return Boxes;
  if (l.includes("users")) return Users;
  if (l.includes("settings") || l.includes("logs")) return Settings;
  if (l.includes("produksi") || l.includes("dokumen")) return FileText;
  return Send;
}

/** Warna grup berwarna di sidebar Sysadmin -- sama dengan warna kartu modul di halaman login
 *  (Sysadmin ungu, Vendor Produksi oranye). Kelas ditulis lengkap (bukan disusun dari string) supaya
 *  Tailwind mendeteksinya. */
const ACCENT_STYLES = {
  purple: { box: "border-accent-purple/50 bg-accent-purple/15", icon: "text-[#C4B5FD]", pill: "bg-accent-purple text-white" },
  orange: { box: "border-accent-orange/60 bg-accent-orange/15", icon: "text-accent-orange", pill: "bg-accent-orange text-[#1F1500]" },
} as const;

/** Badge satu menu: override real-time dari store kalau ada, kalau tidak badge statis NavItem. */
function badgeFor(item: NavItem, badgeOverrides?: Record<string, number>): number | undefined {
  return (item.href ? badgeOverrides?.[item.href] : undefined) ?? item.badge;
}

const OPEN_GROUPS_KEY = "sidebar-open-groups-v1";
const COLLAPSED_KEY = "sidebar-collapsed-v1";

/** Singkatan grup modul di sidebar Sysadmin saat dilipat (kunci = RoleKey grup). */
const GROUP_ABBR: Record<string, string> = { sysadmin: "SY", ppic: "PP", procurement: "PC", finance: "FN", scm: "SC", gm: "GM", produksi: "PD", warehouse: "WH", vendorMaklon: "VP" };

/** Pilihan lipat sidebar (layar lebar) -- kenyamanan per browser, jadi semua akses localStorage dibungkus try/catch. */
function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

function readOpenGroups(): string[] {
  try {
    const raw = window.localStorage.getItem(OPEN_GROUPS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === "string") : [];
  } catch {
    return [];
  }
}

function SidebarItem({
  item,
  activeHref,
  badgeOverrides,
  nested,
  onNavigate,
  collapsed = false,
  compact = false,
}: {
  item: NavItem;
  activeHref?: string;
  badgeOverrides?: Record<string, number>;
  nested?: boolean;
  onNavigate?: () => void;
  /** Sidebar dilipat (hanya berlaku di layar lebar, lg ke atas): tampil ikon saja, nama menu jadi tooltip, badge jadi titik. */
  collapsed?: boolean;
  /** Menu portal vendor di dalam grup vendor: jarak dirapatkan supaya nama menu tetap satu baris. */
  compact?: boolean;
}) {
  const active = !!item.href && item.href === activeHref;
  const badge = badgeFor(item, badgeOverrides);
  const className = cn(
    "flex items-center gap-2.5 rounded-[8px] py-2 font-sans text-[12.5px]",
    nested ? "px-3 pl-4" : "px-3",
    active ? "bg-accent-blue font-semibold text-white" : "font-medium text-[#9AA4BE] hover:text-white",
    !item.href && "cursor-default opacity-60",
    compact && "gap-2 px-2",
    collapsed && "lg:justify-center lg:px-0"
  );
  const content = (
    <>
      <span className="relative flex flex-shrink-0">
        {createElement(iconForLabel(item.label), { size: 15, strokeWidth: 2, className: "flex-shrink-0 opacity-90" })}
        {collapsed && !!badge && badge > 0 && <span className="absolute -right-1.5 -top-1.5 hidden h-2.5 w-2.5 rounded-full bg-danger ring-2 ring-surface-nav lg:block" aria-hidden />}
      </span>
      <span className={cn("flex-1", collapsed && "lg:hidden")}>{item.label}</span>
      {!!badge && badge > 0 && (
        <span className={cn("flex-shrink-0 rounded-full bg-danger px-[5px] py-px font-mono text-[9px] font-semibold text-white", collapsed && "lg:hidden")}>{badge}</span>
      )}
      {!item.href && <Lock size={12} className={cn("flex-shrink-0 opacity-50", collapsed && "lg:hidden")} />}
    </>
  );
  if (!item.href) {
    return <div className={className}>{content}</div>;
  }
  return (
    <Link href={item.href} className={className} onClick={onNavigate} title={collapsed ? item.label : undefined}>
      {content}
    </Link>
  );
}

export function Sidebar({
  items,
  groups,
  activeGroupKey,
  activeHref,
  badgeOverrides,
  mobileOpen = false,
  onClose,
  help,
  boxedHrefs,
  drawerOnly = false,
  collapsible = false,
  onGroupNavigate,
  accessExtras,
  portal,
}: {
  /** Hak tambahan akun bernama (migration 0107): portal vendor yang boleh dibuka sebagai pengawas + menu Kelola Akses untuk pemberi akses. */
  accessExtras?: { vendors: { id: string; label: string; canWrite: boolean }[]; onOpenVendor: (id: string) => void; busyId: string | null; error: string | null; canGrant: boolean; onOpenGrantor: () => void };
  /** Sedang berada di portal vendor sebagai pengawas: vendor itu ditandai di grup "Vendor Produksi" dan menu portalnya tampil di bawah namanya. */
  portal?: { vendorId: string; items: NavItem[] };
  /** Menu di dalam grup diklik -- akun dengan beberapa modul memakainya untuk mengganti identitas modul tanpa login ulang. */
  onGroupNavigate?: (groupKey: NavGroup["key"]) => void;
  /** Tombol lipat sidebar jadi ikon saja (hanya layar lebar; di HP sidebar tetap laci penuh). Pilihan diingat per browser. Bawaan false = perilaku lama. */
  collapsible?: boolean;
  /** Kerangka menu atas (gaya Odoo): sidebar hanya dipakai sebagai laci di layar kecil dan disembunyikan di
   *  layar lebar, karena menunya sudah ada di bar atas. Bawaan false = perilaku lama. */
  drawerOnly?: boolean;
  /** Link "Panduan Penggunaan" di dasar sidebar (revisi 2026-10-12, owner; untuk saat ini hanya modul Vendor Produksi).
   *  Nomor feedback ada di halaman panduannya. Kosong = tidak tampil. */
  help?: { guideHref: string; guideActive?: boolean };
  /** Menu yang dikelompokkan dalam satu kotak bergaris (hanya garis, tanpa latar), sama gayanya dengan kotak grup Sysadmin
   *  tanpa label. Item berurutan yang ada di daftar ini masuk satu kotak. Dipakai portal Vendor Produksi untuk PO Produksi/Material. */
  boxedHrefs?: string[];
  /** Layar < lg: sidebar jadi laci (drawer) di atas konten; `mobileOpen` = sedang terbuka. Di layar
   *  lg ke atas prop ini diabaikan (sidebar tetap tampil seperti biasa). */
  mobileOpen?: boolean;
  onClose?: () => void;
  items: NavItem[];
  /** Sidebar BERTUMPUK (Mode Sysadmin owner 2026-09-29; akun dengan beberapa modul owner 2026-12-24) -- tiap modul jadi grup yang bisa
   *  dibuka/ditutup. Kalau diisi, `items` diabaikan. */
  groups?: NavGroup[];
  /** Grup yang dibuka otomatis kalau `activeHref` tidak cocok dengan menu mana pun (halaman
   *  bersarang) -- biasanya modul pemilik halaman yang sedang dibuka. */
  activeGroupKey?: string;
  activeHref?: string;
  /** Badge count real-time dihitung dari store (href → jumlah item pending), override
   *  `NavItem.badge` statis kalau ada nilainya untuk href tsb. */
  badgeOverrides?: Record<string, number>;
}) {
  // Grup yang memuat halaman aktif otomatis TERBUKA saat halaman dibuka (supaya menu yang sedang
  // dipakai langsung kelihatan), tapi BOLEH ditutup manual seperti grup lain (revisi 2026-09-30, owner:
  // "menu judul modul tidak bisa di-close ketika sudah dibuka"). Grup lain mengikuti pilihan terakhir
  // user (localStorage, best-effort -- AppShell baru merender Sidebar setelah mount di client, jadi
  // aman dibaca di sini). Sidebar ikut mount ulang tiap pindah halaman, jadi grup aktif yang baru
  // ditutup akan terbuka lagi begitu user membuka halaman lain di modul itu.
  const hasActive = (g: NavGroup) => !!activeHref && g.items.some((i) => i.href === activeHref);
  const activeGroup = (groups?.find((g) => g.key === activeGroupKey && hasActive(g)) ?? groups?.find(hasActive))?.key ?? activeGroupKey;
  const [openKeys, setOpenKeys] = useState<string[]>(() => {
    const stored = readOpenGroups();
    return groups && activeGroup && !stored.includes(activeGroup) ? [...stored, activeGroup] : stored;
  });
  const [collapsedPref, setCollapsedPref] = useState<boolean>(() => (collapsible ? readCollapsed() : false));
  const collapsed = collapsible && collapsedPref;
  function toggleCollapsed() {
    setCollapsedPref((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(COLLAPSED_KEY, next ? "1" : "0");
      } catch {
        // localStorage bisa tidak tersedia -- pilihan tetap berlaku untuk sesi halaman ini.
      }
      return next;
    });
  }
  /** Klik grup saat sidebar terlipat (Sysadmin): sidebar dibuka penuh dan grup itu ikut dibuka. */
  function expandGroup(key: string) {
    setCollapsedPref(false);
    try {
      window.localStorage.setItem(COLLAPSED_KEY, "0");
    } catch {
      // abaikan
    }
    if (!openKeys.includes(key)) toggleGroup(key);
  }
  const isOpen = (key: string) => openKeys.includes(key);
  function toggleGroup(key: string) {
    setOpenKeys((prev) => {
      const next = prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key];
      try {
        window.localStorage.setItem(OPEN_GROUPS_KEY, JSON.stringify(next));
      } catch {
        // localStorage bisa tidak tersedia -- state tetap jalan untuk sesi halaman ini.
      }
      return next;
    });
  }

  // Portal vendor yang boleh dibuka akun ini (pengawas, migration 0107): grup berkotak oranye seperti "Vendor Produksi" di sidebar bertumpuk.
  const vendorKey = "vendorMaklon";
  const portalItems = (nestedUnderVendor: boolean) =>
    portal?.items.map((item) => (
      <div key={item.label} className={cn(nestedUnderVendor && "ml-2 border-l border-white/20 pl-0.5", collapsed && "lg:ml-0 lg:border-l-0 lg:pl-0")}>
        <SidebarItem item={item} activeHref={activeHref} badgeOverrides={badgeOverrides} onNavigate={onClose} collapsed={collapsed} compact />
      </div>
    ));
  const vendorGroup = accessExtras && accessExtras.vendors.length > 0 && (
    <div className={cn("mt-1.5 flex flex-col gap-0.5 rounded-[10px] border p-1", ACCENT_STYLES.orange.box)}>
      <button
        type="button"
        onClick={() => toggleGroup(vendorKey)}
        aria-expanded={isOpen(vendorKey)}
        className={cn("flex items-center gap-1.5 rounded-[8px] px-2 py-2 text-left font-sans text-[11px] font-semibold uppercase tracking-wider text-white", collapsed && "lg:hidden")}
      >
        {isOpen(vendorKey) ? <ChevronDown size={13} className="flex-shrink-0" /> : <ChevronRight size={13} className="flex-shrink-0" />}
        <span className="flex-1">Vendor Produksi</span>
      </button>
      {collapsed && (
        <button
          type="button"
          onClick={() => expandGroup(vendorKey)}
          title="Vendor Produksi"
          aria-label="Buka menu Vendor Produksi"
          className="hidden h-8 items-center justify-center rounded-[8px] font-sans text-[10px] font-bold tracking-wide text-white lg:flex"
        >
          {GROUP_ABBR[vendorKey]}
        </button>
      )}
      {/* Sidebar dilipat: daftar vendor disembunyikan, menu portal yang sedang dibuka tetap tampil sebagai ikon. */}
      {collapsed && portal && <div className="hidden flex-col gap-0.5 lg:flex">{portalItems(false)}</div>}
      {isOpen(vendorKey) &&
        accessExtras.vendors.map((v) => (
          <div key={v.id} className={cn("flex flex-col gap-0.5", collapsed && portal && "lg:hidden")}>
          <button
            type="button"
            disabled={accessExtras.busyId !== null}
            onClick={() => {
              onClose?.();
              accessExtras.onOpenVendor(v.id);
            }}
            title={v.canWrite ? "Akses Write" : "Akses Read (hanya melihat)"}
            aria-current={portal?.vendorId === v.id ? "true" : undefined}
            className={cn(
              "flex items-center gap-2.5 rounded-[8px] py-2 pl-4 pr-3 text-left font-sans text-[12.5px] hover:text-white disabled:opacity-60",
              portal?.vendorId === v.id ? "bg-accent-orange/25 font-semibold text-white" : "font-medium text-[#9AA4BE]",
              collapsed && "lg:hidden"
            )}
          >
            <Building2 size={15} strokeWidth={2} className="flex-shrink-0 opacity-90" />
            <span className="flex-1">{accessExtras.busyId === v.id ? "Membuka…" : v.label}</span>
            <span className="flex-shrink-0 font-mono text-[9.5px] opacity-70">{v.canWrite ? "W" : "R"}</span>
          </button>
          {portal?.vendorId === v.id && portalItems(true)}
          </div>
        ))}
      {accessExtras.error && <div className={cn("px-2 pb-1 font-sans text-[10.5px] text-[#FCA5A5]", collapsed && "lg:hidden")}>{accessExtras.error}</div>}
    </div>
  );

  return (
    <div
      className={cn(
        "flex w-[260px] max-w-[85vw] flex-none flex-col overflow-y-auto bg-surface-nav",
        // < lg: laci tetap di kiri layar, geser masuk/keluar. >= lg: kolom biasa di samping konten.
        "fixed inset-y-0 left-0 z-40 transition-transform duration-200 ease-out",
        mobileOpen ? "translate-x-0 shadow-2xl" : "-translate-x-full",
        drawerOnly ? "lg:hidden" : cn("lg:z-auto lg:max-w-none lg:translate-x-0 lg:shadow-none lg:transition-none", collapsed ? "lg:w-[60px]" : "lg:w-[212px]"),
        // Sidebar menempel setinggi layar (owner 2026-11-29: tidak ikut bergeser saat halaman di-scroll); menu yang lebih panjang dari layar digulir di dalam sidebar.
        // Dengan blok bantuan, Panduan & nomor feedback selalu terlihat di dasar layar.
        drawerOnly ? "" : "lg:sticky lg:top-0 lg:h-screen lg:self-start lg:overflow-y-auto"
      )}
    >
      <div className={cn("flex h-[52px] flex-none items-center gap-[9px] border-b border-white/8 px-4", collapsed && "lg:justify-center lg:px-0")}>
        <span className={cn("font-heading text-[13px] font-bold leading-tight tracking-tight text-white", collapsed && "lg:hidden")}>Tigalapan Indonesia</span>
        <button type="button" onClick={onClose} aria-label="Tutup menu" className="ml-auto flex h-8 w-8 items-center justify-center rounded-md text-[#9AA4BE] hover:text-white lg:hidden">
          <X size={18} />
        </button>
        {collapsible && !drawerOnly && (
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-label={collapsed ? "Buka menu penuh" : "Lipat menu"}
            title={collapsed ? "Buka menu penuh" : "Lipat menu jadi ikon"}
            className={cn("hidden h-8 w-8 flex-none items-center justify-center rounded-md text-[#9AA4BE] hover:bg-white/8 hover:text-white lg:flex", !collapsed && "ml-auto")}
          >
            {collapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
          </button>
        )}
      </div>
      <div className={cn("flex flex-col gap-0.5 p-2.5", collapsed && "lg:px-1.5")}>
        {groups
          ? groups.map((group) => {
              const open = isOpen(group.key);
              const groupBadge = group.items.reduce((sum, i) => sum + (badgeFor(i, badgeOverrides) ?? 0), 0);
              // Judul grup yang memuat halaman aktif ditandai putih (tetap bisa diklik untuk menutup).
              const isActiveGroup = group.key === activeGroup;
              // Grup berwarna mengikuti warna kartu modul di halaman login (revisi 2026-09-30, owner):
              // Sysadmin ungu + ikon + label "Utama" (menu utamanya, jelas beda dari modul lain yang cuma
              // "dipinjam" untuk dilihat), Vendor Produksi oranye/kuning (kotak saja).
              const primary = !!group.primary;
              const accent = group.accent ? ACCENT_STYLES[group.accent] : null;
              return (
                <div key={group.key} className={cn("flex flex-col gap-0.5", accent && cn("mb-1.5 rounded-[10px] border p-1", accent.box))}>
                  <button
                    type="button"
                    onClick={() => toggleGroup(group.key)}
                    aria-expanded={open}
                    className={cn(
                      "flex items-center gap-1.5 rounded-[8px] px-2 py-2 text-left font-sans text-[11px] font-semibold uppercase tracking-wider",
                      isActiveGroup || accent ? "text-white" : "text-[#7C89A6] hover:text-white",
                      collapsed && "lg:hidden"
                    )}
                  >
                    {open ? <ChevronDown size={13} className="flex-shrink-0" /> : <ChevronRight size={13} className="flex-shrink-0" />}
                    {primary && accent && <ShieldCheck size={13} className={cn("flex-shrink-0", accent.icon)} />}
                    <span className="flex-1">{group.label}</span>
                    {primary && accent && (
                      <span className={cn("flex-shrink-0 rounded-full px-1.5 py-px font-sans text-[8.5px] font-bold normal-case tracking-wider", accent.pill)}>UTAMA</span>
                    )}
                    {!open && groupBadge > 0 && (
                      <span className="flex-shrink-0 rounded-full bg-danger px-[5px] py-px font-mono text-[9px] font-semibold normal-case tracking-normal text-white">{groupBadge}</span>
                    )}
                  </button>
                  {collapsed && (
                    <button
                      type="button"
                      onClick={() => expandGroup(group.key)}
                      title={group.label + (groupBadge > 0 ? " (" + groupBadge + ")" : "")}
                      aria-label={"Buka menu " + group.label}
                      className={cn(
                        "relative hidden h-8 items-center justify-center rounded-[8px] font-sans text-[10px] font-bold tracking-wide lg:flex",
                        isActiveGroup || accent ? "text-white" : "text-[#7C89A6] hover:text-white"
                      )}
                    >
                      {GROUP_ABBR[group.key] ?? group.label.slice(0, 2).toUpperCase()}
                      {groupBadge > 0 && <span className="absolute right-1.5 top-1 h-2 w-2 rounded-full bg-danger ring-2 ring-surface-nav" aria-hidden />}
                    </button>
                  )}
                  {open &&
                    group.items.map((item) => (
                      <SidebarItem
                        key={item.label}
                        item={item}
                        activeHref={activeHref}
                        badgeOverrides={badgeOverrides}
                        nested
                        onNavigate={() => {
                          onClose?.();
                          onGroupNavigate?.(group.key);
                        }}
                        collapsed={collapsed}
                      />
                    ))}
                </div>
              );
            })
          : (() => {
              const out: React.ReactNode[] = [];
              let run: NavItem[] = [];
              const flush = () => {
                if (run.length === 0) return;
                out.push(
                  <div key={"box-" + run[0].label} className="mb-1.5 flex flex-col gap-0.5 rounded-[10px] border border-accent-purple/60 p-1">
                    {run.map((item) => (
                      <SidebarItem key={item.label} item={item} activeHref={activeHref} badgeOverrides={badgeOverrides} onNavigate={onClose} collapsed={collapsed} />
                    ))}
                  </div>
                );
                run = [];
              };
              for (const item of items) {
                if (item.href && boxedHrefs?.includes(item.href)) run.push(item);
                else {
                  flush();
                  out.push(<SidebarItem key={item.label} item={item} activeHref={activeHref} badgeOverrides={badgeOverrides} onNavigate={onClose} collapsed={collapsed} />);
                }
              }
              flush();
              return out;
            })()}
        {vendorGroup}
        {accessExtras?.canGrant && (
          <button
            type="button"
            onClick={() => {
              onClose?.();
              accessExtras.onOpenGrantor();
            }}
            title={collapsed ? "Kelola Akses" : undefined}
            className={cn("mt-1 flex items-center gap-2.5 rounded-[8px] px-3 py-2 text-left font-sans text-[12.5px] font-medium text-[#9AA4BE] hover:text-white", collapsed && "lg:justify-center lg:px-0")}
          >
            <Users size={15} strokeWidth={2} className="flex-shrink-0 opacity-90" />
            <span className={cn("flex-1", collapsed && "lg:hidden")}>Kelola Akses</span>
          </button>
        )}
      </div>
      {help && (
        <div className="mt-auto flex flex-col gap-1 border-t border-white/8 p-2.5">
          <Link
            href={help.guideHref}
            onClick={onClose}
            className={cn(
              "flex items-center gap-2.5 rounded-[8px] px-3 py-2 font-sans text-[12.5px]",
              help.guideActive ? "bg-accent-blue font-semibold text-white" : "font-medium text-[#9AA4BE] hover:text-white"
            )}
          >
            <BookOpen size={15} strokeWidth={2} className="flex-shrink-0 opacity-90" />
            <span className="flex-1">Panduan Penggunaan</span>
          </Link>
        </div>
      )}
      <div className={cn("border-t border-white/8 px-4 py-3.5 font-mono text-[10.5px] text-[#5E7288]", !help && "mt-auto", collapsed && "lg:hidden")}>
        v1.0 · Tigalapan Indonesia
      </div>
    </div>
  );
}
