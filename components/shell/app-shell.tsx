"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { Sidebar } from "@/components/shell/sidebar";
import { Topbar } from "@/components/shell/topbar";
import { useForceLightTheme } from "@/components/shell/theme-toggle";
import { TopNavMenu } from "@/components/shell/top-nav";
import { VendorBottomNav, VendorPoSwitch } from "@/components/shell/vendor-bottom-nav";
import { NAV, PROFILE_HREF, SYSADMIN_GROUP_ORDER, sysadminNavGroups } from "@/lib/shell/nav";
import { isSafetyStockVendor } from "@/lib/mrp/safetyStock";
import { SysadminVendorSwitcher } from "@/components/sysadmin/vendor-switcher";
import { useMrpStore } from "@/lib/mrp/store";
import { isSysadminActive, useInternalAuthStore } from "@/lib/internal-auth-store";
import { useVendorAuthStore } from "@/lib/mrp/vendor-auth-store";
import { vendorHasPageAccess } from "@/lib/mrp/vendorPages";
import { seenPoKey, useSeenPoIds } from "@/lib/shell/seen-po";
import { INTERNAL_ACCOUNTS, type InternalRole } from "@/lib/internal-auth";
import { moduleHomeHref } from "@/lib/shell/modules";
import { getMyAccessInfoAction, getMyModulePermsAction, type MyAccessInfo } from "@/lib/auth/actions";
import { GrantorDialog } from "@/components/access/grantor-dialog";
import { ReadOnlyGuard } from "@/components/shell/read-only-guard";
import {
  countMaterialClaimsUnresolved,
  countMaterialInvoicesReadyForDelivery,
  countMaterialPOsAwaitingInvoice,
  countMrpAwaitingScmApproval,
  countMrpWithoutPO,
  countPoInProgress,
  countPaymentTotal,
  countProductionYieldUnresolved,
  countVendorGoodReceiveEligible,
  countVendorInvoicePaymentUpdates,
  countVendorResiReadyToInvoice,
  countVendorInvoicesAwaitingReview,
  countVendorPengirimanReady,
  countVendorProduksiActionable,
  countWarehousePendingReceipt,
} from "@/lib/shell/badges";
import { countEkspedisiReadyToPay, countEkspedisiToProcess } from "@/lib/mrp/ekspedisiInvoice";

/** Saklar kerangka menu atas (gaya Odoo). false = semua modul kembali memakai sidebar kiri. */
const TOP_NAV_ENABLED = false;

const GATED_ROLES: InternalRole[] = ["ppic", "procurement", "finance", "scm", "gm", "produksi", "warehouse", "sysadmin"];

// Hak akses akun disimpan antar-halaman (AppShell dipasang ulang tiap pindah halaman), supaya grup vendor di sidebar tidak berkedip hilang.
const accessInfoCache = new Map<string, MyAccessInfo>();

/** Data di browser selagi portal vendor terbuka hanya milik vendor itu; kembali ke modul harus memuat ulang penuh (angka versi data tidak berubah,
 *  jadi pengecekan versi biasa tidak akan mengambilnya). */
function reloadAllData() {
  useMrpStore.setState({ hydrated: false });
  void useMrpStore
    .getState()
    .refresh({ full: true })
    .catch(() => {});
}

export function AppShell({
  role,
  activeHref,
  breadcrumb,
  title,
  subtitle,
  actions,
  children,
  notifCount,
  roleOverride,
  entityOverride,
  vendorId,
}: {
  role: keyof typeof NAV;
  activeHref?: string;
  breadcrumb: string[];
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  children: ReactNode;
  notifCount?: number;
  roleOverride?: string;
  entityOverride?: string;
  vendorId?: string;
}) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  // HP portal Vendor Produksi: tinggi blok atas yang menempel (navbar + judul) dibagikan lewat --vp-head-h, supaya filter
  // di bawahnya bisa menempel tepat di bawah blok itu (lihat .vp-sticky-head / .dt-filters di globals.css).
  const trackHeadHeight = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const apply = () => document.documentElement.style.setProperty("--vp-head-h", el.offsetHeight + "px");
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => {
      ro.disconnect();
      document.documentElement.style.removeProperty("--vp-head-h");
    };
  }, []);
  // Laci sidebar di layar kecil (< lg). Tidak berpengaruh di desktop.
  const [navOpen, setNavOpen] = useState(false);
  // Revisi 2026-09-07: `hydrated` sudah lama ada di store (di-set true begitu getFlowSnapshot()
  // pertama SUKSES lewat StoreHydrator) tapi TIDAK PERNAH dibaca di mana pun -- akibatnya tiap
  // halaman langsung render dengan array store yang masih KOSONG selama snapshot awal masih
  // di-fetch (`mounted` cuma menandai React sudah hydrate di client, BUKAN datanya sudah
  // sampai). Beberapa halaman (mis. Purchase Order -> panel "Material") punya warning "belum ada
  // X" yang dihitung dari array itu -- selama window ini warning itu SELALU salah muncul (bukan
  // benar-benar kosong, cuma belum sempat ke-load), baru hilang begitu snapshot beneran selesai.
  // Fix-nya di SINI (bukan per halaman) supaya berlaku otomatis untuk SEMUA halaman yang pakai
  // AppShell -- children diganti indikator "Memuat data..." sampai hydrated, tanpa AppShell
  // sendiri (sidebar/topbar) ikut hilang seperti behavior lama.
  const hydrated = useMrpStore((s) => s.hydrated);

  const router = useRouter();
  const pathname = usePathname();
  const unlockedRoles = useInternalAuthStore((s) => s.unlockedRoles);
  const internalActors = useInternalAuthStore((s) => s.actors);
  const logoutInternal = useInternalAuthStore((s) => s.logout);
  const logoutVendor = useVendorAuthStore((s) => s.logout);
  const vendorActor = useVendorAuthStore((s) => s.actor);
  // Akun internal yang membuka portal vendor sebagai pengawas (migration 0107). Hak Read/Write dibaca ulang dari server.
  const vendorSupervisor = useVendorAuthStore((s) => s.supervisor);
  const setSupervisorCanWrite = useVendorAuthStore((s) => s.setSupervisorCanWrite);

  const isGated = GATED_ROLES.includes(role as InternalRole);
  // Revisi 2026-09-29 (owner: Sysadmin "akses ke semua modul ... sidebar bertumpuk ... tidak ingin
  // ada conflict, login sysadmin lalu masuk procurement jangan jadi sidebar procurement saja"):
  // MODE SYSADMIN = sesi ini punya Sysadmin terbuka DAN halaman yang dibuka adalah halaman modul
  // internal (isGated). Di mode ini identitas shell (sidebar bertumpuk, topbar, logout, profil)
  // SELALU milik Sysadmin, tidak peduli `role` halaman -- `role` cuma menentukan ISI halaman.
  // Revisi 2026-09-30 (owner: Sysadmin ikut melihat & mengoreksi Vendor Produksi): portal vendor
  // (vendorMaklon) SEKARANG ikut -- shell-nya juga milik Sysadmin kalau sesi ini punya Sysadmin
  // terbuka (vendor yang dilihat dipilih lewat SysadminVendorSwitcher, lihat VendorAuthGuard).
  //
  // Revisi 2026-09-30 (bug report owner: login vendor tapi tampilan jadi milik Sysadmin): mode ini HANYA
  // aktif kalau identitas aktif di browser ini Sysadmin (login terakhir -- isSysadminActive). Sesi
  // Sysadmin yang lupa di-logout tidak lagi menimpa tampilan modul/vendor yang login sesudahnya.
  const activeIdentity = useInternalAuthStore((s) => s.activeIdentity);
  const setActiveIdentity = useInternalAuthStore((s) => s.setActiveIdentity);
  // [NONAKTIF-SYSADMIN] 2026-12-09 (owner): mode Sysadmin hanya berlaku di halaman Sysadmin sendiri; halaman modul lain dilayani sebagai modulnya (butuh
  // login modul itu) dan portal vendor tidak lagi dibuka lewat Sysadmin. Mengaktifkan lagi: pakai baris yang dikomentari.
  const halamanSysadmin: boolean = role === "sysadmin"; // anotasi `boolean` disengaja: mencegah TypeScript mempersempit `role` di bawah
  const sysadminMode = (isGated || role === "vendorMaklon") && isSysadminActive(unlockedRoles, activeIdentity) && halamanSysadmin;
  // const sysadminMode = (isGated || role === "vendorMaklon") && isSysadminActive(unlockedRoles, activeIdentity);
  const authorized = !isGated || sysadminMode || unlockedRoles.includes(role as InternalRole);

  useEffect(() => {
    if (mounted && isGated && !authorized) router.replace("/");
  }, [mounted, isGated, authorized, router]);

  // Membuka halaman milik Sysadmin sendiri (mis. lewat bookmark) = kembali memakai identitas Sysadmin,
  // meski login terakhir di browser ini modul/vendor lain.
  useEffect(() => {
    if (mounted && role === "sysadmin" && unlockedRoles.includes("sysadmin") && activeIdentity !== null && activeIdentity !== "sysadmin") setActiveIdentity("sysadmin");
  }, [mounted, role, unlockedRoles, activeIdentity, setActiveIdentity]);

  // Hak tambahan akun bernama modul internal (migration 0107): portal vendor yang boleh dibuka sebagai pengawas + Kelola Akses (pemberi akses).
  // Hanya untuk menampilkan menu di sidebar; penjaga sebenarnya di server.
  const openAsSupervisor = useVendorAuthStore((s) => s.openAsSupervisor);
  const [accessInfo, setAccessInfo] = useState<MyAccessInfo | null>(null);
  const [grantorOpen, setGrantorOpen] = useState(false);
  const [openingVendor, setOpeningVendor] = useState<string | null>(null);
  const [vendorOpenError, setVendorOpenError] = useState<string | null>(null);
  const showAccessMenu = isGated && !sysadminMode && !!internalActors[role as InternalRole];
  useEffect(() => {
    if (!mounted || !showAccessMenu) return;
    let alive = true;
    getMyAccessInfoAction()
      .then((info) => {
        const username = useInternalAuthStore.getState().actors[role as InternalRole]?.username;
        if (username) accessInfoCache.set(username, info);
        if (alive) setAccessInfo(info);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [mounted, showAccessMenu, role]);

  // Identitas aktif mengikuti halaman yang dibuka (hanya relevan untuk akun yang punya sesi internal DAN portal vendor, yaitu pengawas vendor, migration 0107):
  // snapshot data dipotong ke vendor hanya kalau identitas aktifnya "vendor" (lihat registerSnapshotVendorScope), jadi membuka halaman modul internal lewat
  // alamat langsung tidak boleh meninggalkan identitas "vendor", dan sebaliknya.
  const hasSupervisorSession = !!useVendorAuthStore((s) => s.supervisor);
  useEffect(() => {
    if (!mounted || !hasSupervisorSession) return;
    if (role === "vendorMaklon" && activeIdentity !== "vendor") setActiveIdentity("vendor");
    else if (isGated && !sysadminMode && authorized && activeIdentity === "vendor") {
      setActiveIdentity(role as InternalRole);
      reloadAllData();
    }
  }, [mounted, hasSupervisorSession, role, isGated, sysadminMode, authorized, activeIdentity, setActiveIdentity]);

  // Izin C/R/U/D akun bernama per modul, untuk "Mode lihat saja" (lihat readOnly di bawah). Diambil ulang dari server saat
  // modul dibuka dan saat jendela kembali fokus (paling sering 15 detik sekali), supaya perubahan Sysadmin ikut terbawa.
  const modulePerms = useInternalAuthStore((s) => s.modulePerms);
  const setModulePerms = useInternalAuthStore((s) => s.setModulePerms);
  const hasNamedActor = !!internalActors[role as InternalRole];
  useEffect(() => {
    if (!mounted || !isGated || sysadminMode || !hasNamedActor) return;
    let alive = true;
    let last = 0;
    const load = () => {
      if (Date.now() - last < 15_000) return;
      last = Date.now();
      getMyModulePermsAction()
        .then((p) => {
          if (alive) setModulePerms(p);
        })
        .catch(() => {});
    };
    load();
    window.addEventListener("focus", load);
    return () => {
      alive = false;
      window.removeEventListener("focus", load);
    };
  }, [mounted, isGated, sysadminMode, hasNamedActor, role, setModulePerms]);

  // Pengawas vendor: hak Read/Write diambil ulang dari server saat portal dibuka dan saat jendela kembali fokus (paling sering 15 detik sekali).
  // Hak dicabut = keluar dari portal vendor. Penjaga sebenarnya tetap di server (requireVendorSession).
  const isSupervising = role === "vendorMaklon" && !!vendorSupervisor;
  const supervisedVendorId = useVendorAuthStore((s) => s.loggedInVendorId);
  useEffect(() => {
    if (!mounted || !isSupervising || !supervisedVendorId) return;
    let alive = true;
    let last = 0;
    const load = () => {
      if (Date.now() - last < 15_000) return;
      last = Date.now();
      getMyAccessInfoAction()
        .then((info) => {
          const username = useVendorAuthStore.getState().actor?.username;
          if (username) accessInfoCache.set(username, info);
          if (!alive) return;
          setAccessInfo(info);
          const mine = info.vendors.find((v) => v.vendorId === supervisedVendorId);
          if (mine) setSupervisorCanWrite(mine.canWrite);
          else {
            useVendorAuthStore.getState().logout();
            router.push("/");
          }
        })
        .catch(() => {});
    };
    load();
    window.addEventListener("focus", load);
    return () => {
      alive = false;
      window.removeEventListener("focus", load);
    };
  }, [mounted, isSupervising, supervisedVendorId, setSupervisorCanWrite, router]);

  // Identitas shell: di mode Sysadmin selalu Sysadmin (lihat komentar sysadminMode di atas).
  const shellRole: keyof typeof NAV = sysadminMode ? "sysadmin" : role;
  const nav = NAV[shellRole];
  const allNotifications = useMrpStore((s) => s.notifications);
  const markNotificationRead = useMrpStore((s) => s.markNotificationRead);
  const markAllNotificationsRead = useMrpStore((s) => s.markAllNotificationsRead);
  const dismissNotification = useMrpStore((s) => s.dismissNotification);

  const myNotifications = allNotifications
    .filter((n) => n.audience.includes(role) && (role !== "vendorMaklon" || !n.vendorId || n.vendorId === vendorId))
    .sort((a, b) => (a.time < b.time ? 1 : -1));

  const materialPOs = useMrpStore((s) => s.materialPOs);
  const maklonPOs = useMrpStore((s) => s.maklonPOs);
  const invoices = useMrpStore((s) => s.invoices);
  const vendorInvoices = useMrpStore((s) => s.vendorInvoices);
  const maklonInvoices = useMrpStore((s) => s.maklonInvoices);
  const mrpDetails = useMrpStore((s) => s.mrpDetails);
  const staticMrps = useMrpStore((s) => s.staticMrps);
  const productionResults = useMrpStore((s) => s.productionResults);
  const productionBatches = useMrpStore((s) => s.productionBatches);
  const productionGroupMeta = useMrpStore((s) => s.productionGroupMeta);
  const deliveryKolis = useMrpStore((s) => s.deliveryKolis);
  const warehouseReceipts = useMrpStore((s) => s.warehouseReceipts);
  const ekspedisiRates = useMrpStore((s) => s.ekspedisiRates);
  const itemSellingPrices = useMrpStore((s) => s.itemSellingPrices);
  const materialClaimResolutions = useMrpStore((s) => s.materialClaimResolutions);
  const materialClaimReturRequests = useMrpStore((s) => s.materialClaimReturRequests);
  const materialClaimReturDeliveries = useMrpStore((s) => s.materialClaimReturDeliveries);
  const materialClaimReturReceipts = useMrpStore((s) => s.materialClaimReturReceipts);
  const productionYieldResolutions = useMrpStore((s) => s.productionYieldResolutions);

  // Master Data (Harga Maklon/Kain/Kain PKS/Entitas) HANYA diubah lewat halaman Master Data oleh PIC (tambah/ubah/hapus per baris). Dulu di sini ada impor otomatis dari
  // Google Sheets yang menghapus seluruh tabel lalu menulis ulang isi Sheets; itu menghilangkan data yang ditambah manual (2026-12-18) sehingga DIHAPUS total.
  const hargaMaklon = useMrpStore((s) => s.hargaMaklon);

  // Badge "PO Produksi Saya" / "PO Material Saya" = PO tujuan vendor ini yang belum pernah dilihat
  // (lib/shell/seen-po.ts). Hook dipanggil tanpa syarat (aturan hooks); nilainya cuma dipakai di
  // cabang vendorMaklon di bawah.
  const seenPoProduksi = useSeenPoIds(seenPoKey(vendorId, "po-produksi"));
  const seenPoMaterial = useSeenPoIds(seenPoKey(vendorId, "po-material"));
  const seenInvoicePayment = useSeenPoIds(seenPoKey(vendorId, "invoice-payment"));

  // [wh-cepat 2026-12-10] Badge Penerimaan Warehouse = perhitungan HPP seluruh resi (berat). Dulu dihitung ulang di SETIAP render AppShell (tiap ketik di kotak cari,
  // buka popup, dst.); sekarang hanya saat data store berubah, dan memakai hasil yang sama dengan halaman Penerimaan (warehouseReceivableGroupsCached).
  // Akun dengan beberapa modul menampilkan badge semua modulnya, jadi badge Warehouse ikut dihitung walau halaman yang dibuka modul lain.
  const needsWarehouseBadge =
    !sysadminMode &&
    (role === "warehouse" ||
      (isGated && unlockedRoles.includes("warehouse") && !!internalActors.warehouse && internalActors.warehouse.username === internalActors[role as InternalRole]?.username));
  const warehousePendingCount = useMemo(
    () =>
      needsWarehouseBadge
        ? countWarehousePendingReceipt(deliveryKolis, vendorInvoices, mrpDetails, staticMrps, productionBatches, productionResults, productionGroupMeta, invoices, warehouseReceipts, ekspedisiRates, itemSellingPrices, hargaMaklon)
        : null,
    [needsWarehouseBadge, deliveryKolis, vendorInvoices, mrpDetails, staticMrps, productionBatches, productionResults, productionGroupMeta, invoices, warehouseReceipts, ekspedisiRates, itemSellingPrices, hargaMaklon]
  );

  // Dihitung PER modul (parameter `role` di sini sengaja menimpa prop `role` di luar) supaya mode
  // Sysadmin bisa menggabungkan badge SEMUA modul untuk sidebar bertumpuknya.
  function computeBadges(role: keyof typeof NAV): Record<string, number> | undefined {
  let badgeOverrides: Record<string, number> | undefined;
  if (role === "finance") {
    badgeOverrides = {
      "/finance/po-approval": countPoInProgress(materialPOs, maklonPOs),
      "/finance/payment": countPaymentTotal(invoices, vendorInvoices) + countEkspedisiReadyToPay(deliveryKolis, ekspedisiRates),
    };
  } else if (role === "procurement") {
    badgeOverrides = {
      // Revisi 2026-09-28: tab "Approval PO Saya" (Level 2) + PO ditolak sekarang di DALAM halaman
      // ini juga (bukan menu terpisah lagi) -- badge sidebar digabung jadi 1 angka.
      "/procurement/po-approval": countMrpWithoutPO(mrpDetails) + countPoInProgress(materialPOs, maklonPOs),
      // "Invoice Vendor" sekarang tab kedua di halaman ini (bukan halaman terpisah lagi) —
      // badge-nya digabung ke sini juga.
      "/raw-material": countMaterialPOsAwaitingInvoice(materialPOs) + countVendorInvoicesAwaitingReview(vendorInvoices) + countEkspedisiToProcess(deliveryKolis, ekspedisiRates),
      "/procurement/material-tracking": countMaterialInvoicesReadyForDelivery(invoices),
      "/procurement/material-claims": countMaterialClaimsUnresolved(invoices, materialClaimResolutions),
    };
  } else if (role === "scm") {
    badgeOverrides = {
      "/scm/approval-mrp": countMrpAwaitingScmApproval(mrpDetails),
      "/scm/approval-po": countPoInProgress(materialPOs, maklonPOs),
    };
  } else if (role === "gm") {
    badgeOverrides = {
      "/gm/approval-po": countPoInProgress(materialPOs, maklonPOs),
    };
  } else if (role === "produksi") {
    badgeOverrides = {
      "/produksi/yield-alerts": countProductionYieldUnresolved(productionBatches, mrpDetails, productionYieldResolutions),
    };
  } else if (role === "warehouse") {
    badgeOverrides = {
      "/warehouse/penerimaan":
        warehousePendingCount ??
        countWarehousePendingReceipt(
          deliveryKolis,
          vendorInvoices,
          mrpDetails,
          staticMrps,
          productionBatches,
          productionResults,
          productionGroupMeta,
          invoices,
          warehouseReceipts,
          ekspedisiRates,
          itemSellingPrices,
          hargaMaklon
        ),
    };
  } else if (role === "vendorMaklon" && vendorId) {
    badgeOverrides = {
      // PO Produksi Saya & PO Material Saya 100% monitoring (tidak ada tombol aksi), jadi badge-nya
      // bukan "pekerjaan pending" melainkan PO baru yang belum pernah dibuka -- hilang begitu
      // halamannya dikunjungi sekali (revisi 2026-09-19, lihat lib/shell/seen-po.ts). Filter PO
      // di sini HARUS sama dengan yang ditampilkan halamannya masing-masing.
      "/vendor-maklon/po-produksi": maklonPOs.filter((p) => p.vendorProduksi === vendorId && (p.approved || p.earlyRelease) && !seenPoProduksi.has(p.id)).length,
      "/vendor-maklon/po-material": materialPOs.filter((p) => p.vendorProduksi === vendorId && (p.approved || p.earlyRelease) && p.status !== "CANCELLED" && !seenPoMaterial.has(p.id)).length,
      "/vendor-maklon/receiving": countVendorGoodReceiveEligible(vendorId, invoices),
      "/vendor-maklon/production": countVendorProduksiActionable(vendorId, productionBatches, productionResults, invoices, productionGroupMeta, {
        resolutions: materialClaimResolutions,
        returRequests: materialClaimReturRequests,
        returDeliveries: materialClaimReturDeliveries,
        returReceipts: materialClaimReturReceipts,
      }, maklonPOs),
      "/vendor-maklon/pengiriman": countVendorPengirimanReady(vendorId, productionResults, deliveryKolis, productionGroupMeta, maklonPOs, productionBatches),
      // Invoice & Payment 100% arsip (tidak ada aksi), jadi badge = invoice BARU terbit / BERUBAH STATUS
      // (disetujui, revisi, lunas, dst.) sejak halamannya terakhir dibuka (revisi 2026-09-20).
      // + resi yang sudah terkirim dan siap diajukan invoice (owner 2026-10-24): badge tetap ada sampai Submit Invoice diklik.
      "/vendor-maklon/invoice-payment":
        countVendorResiReadyToInvoice(vendorId, deliveryKolis) + countVendorInvoicePaymentUpdates(vendorId, vendorInvoices, seenInvoicePayment),
    };
  }
  return badgeOverrides;
  }
  // [NONAKTIF-SYSADMIN] 2026-12-09 (owner: Sysadmin lambat): badge semua modul tidak dihitung; sidebar Sysadmin yang sekarang hanya memuat grup Sysadmin
  // tidak punya badge. Mengaktifkan lagi: pakai blok yang dikomentari (dan hapus `undefined`).
  // Modul internal yang sudah terbuka di sesi ini (Sysadmin tidak ikut daftar). Revisi 2026-12-10: hanya modul milik AKUN YANG SAMA dengan modul yang
  // sedang dibuka -- modul yang terbuka atas nama orang lain (sisa login lain di browser ini) tidak ikut, supaya pindah modul tidak berganti username.
  // Di portal vendor (pengawas) akunnya = akun yang membuka portal itu.
  const supervisorView = isSupervising && !sysadminMode;
  const currentUsername = supervisorView ? vendorActor?.username : internalActors[role as InternalRole]?.username;
  const switchableModules = INTERNAL_ACCOUNTS.filter(
    (a) => a.role !== "sysadmin" && unlockedRoles.includes(a.role) && internalActors[a.role]?.username === currentUsername
  );
  // Lebih dari satu modul = sidebar bertumpuk, satu grup per modul (owner 2026-12-24: seperti sidebar awal Sysadmin). Di portal vendor
  // pengawas sidebar yang sama tetap tampil walau modulnya cuma satu, supaya bisa kembali.
  const stackedModules = supervisorView
    ? currentUsername
      ? switchableModules
      : []
    : isGated && !sysadminMode && switchableModules.length > 1
      ? switchableModules
      : [];
  const shownAccess = accessInfo ?? (currentUsername ? accessInfoCache.get(currentUsername) : undefined) ?? null;
  // Portal vendor pengawas: badge modul tidak dihitung (datanya cuma milik vendor yang dibuka).
  const badgeOverrides: Record<string, number> | undefined = sysadminMode
    ? undefined
    : !supervisorView && stackedModules.length > 0
      ? Object.assign({}, ...stackedModules.map((a) => computeBadges(a.role) ?? {}))
      : computeBadges(role);
  // const badgeOverrides: Record<string, number> | undefined = sysadminMode
  //   ? Object.assign({}, ...SYSADMIN_GROUP_ORDER.map((r) => computeBadges(r) ?? {}))
  //   : computeBadges(role);
  void SYSADMIN_GROUP_ORDER;

  // Dipanggil sebelum return awal di bawah (aturan urutan hook React).
  useForceLightTheme(role === "vendorMaklon" && !sysadminMode);
  if (!mounted || (isGated && !authorized)) return null;

  // Akun anggota tim vendor (migration 0057) -- sidebar disaring ke halaman yang diizinkan saja
  // (proteksi sesungguhnya tetap di proxy.ts; ini murni supaya menu yang ditutup tidak ditampilkan
  // sebagai link mati), dan nama topbar menyertakan nama anggota yang login.
  // Halaman Raw Material (safety material) baru diaktifkan untuk vendor percobaan.
  const navItems = role === "vendorMaklon" && !isSafetyStockVendor(vendorId) ? nav.items.filter((i) => i.href !== "/vendor-maklon/raw-material") : nav.items;
  const sidebarItems = role === "vendorMaklon" && vendorActor ? navItems.filter((i) => !i.href || vendorHasPageAccess(vendorActor.allowedPages, i.href)) : navItems;
  // Akun anggota tim modul internal (migration 0060) -- tidak ada penyaringan sidebar (akses tetap
  // seutuhnya sama dengan akun utama modul itu, cuma soal atribusi "siapa PIC-nya"), topbar cukup
  // menambahkan nama orangnya.
  // shellRole (bukan role halaman): di mode Sysadmin nama/profil/logout selalu milik akun Sysadmin.
  const internalActor = internalActors[shellRole as InternalRole];
  // Di mode Sysadmin nama halaman/vendor (roleOverride/entityOverride milik halaman vendor) TIDAK
  // dipakai -- topbar selalu menampilkan identitas Sysadmin.
  const topbarRole = sysadminMode
    ? internalActor
      ? `${nav.role} · ${internalActor.name}`
      : nav.role
    : role === "vendorMaklon" && vendorActor
      ? `${roleOverride ?? nav.role} · ${vendorActor.name}`
      : internalActor
        ? `${roleOverride ?? nav.role} · ${internalActor.name}`
        : (roleOverride ?? nav.role);
  // Logout/profil milik shell internal (bukan shell vendor) -- termasuk Sysadmin yang sedang di halaman vendor.
  const internalShell = isGated || sysadminMode;
  // "Mode lihat saja" (owner 2026-12-10): akun bernama yang di modul ini HANYA diberi Read -> tombol aksi di semua
  // halaman modul disembunyikan (ReadOnlyGuard). Halaman Profil Saya dikecualikan (ganti password sendiri tetap boleh).
  const pagePerms = isGated && !sysadminMode ? modulePerms[role as InternalRole] : undefined;
  const supervisorReadOnly = role === "vendorMaklon" && !sysadminMode && vendorSupervisor?.canWrite === false;
  const readOnly =
    supervisorReadOnly || (!!pagePerms && pagePerms.r && !pagePerms.c && !pagePerms.u && !pagePerms.d && pathname !== PROFILE_HREF[role as InternalRole]);
  // Tampilan HP portal Vendor Produksi (tema oranye minimalis + bar menu bawah, lihat .vp-mobile di globals.css).
  const vendorShell = role === "vendorMaklon" && !sysadminMode;
  // Kerangka menu atas gaya Odoo (redesign paket B, owner 2026-11-16): semua modul internal. TIDAK berlaku untuk
  // portal Vendor Produksi (tidak disentuh) dan Mode Sysadmin (sidebar bertumpuk, menunggu keputusan owner).
  const topNav = TOP_NAV_ENABLED && isGated && !sysadminMode;

  return (
    <div className={"flex min-h-screen bg-surface-page" + (vendorShell ? " vp-mobile" : "")}>
      {/* < lg: sidebar jadi laci; latar gelap menutupnya saat disentuh. */}
      {navOpen && <div className="fixed inset-0 z-30 bg-black/50 lg:hidden" onClick={() => setNavOpen(false)} aria-hidden />}
      {readOnly && <ReadOnlyGuard />}
      {grantorOpen && <GrantorDialog onClose={() => setGrantorOpen(false)} />}
      {/* data-ro-keep: sidebar & topbar tidak pernah disentuh "Mode lihat saja"; `contents` = tidak mengubah tata letak. */}
      <div data-ro-keep="" className="contents">
      <Sidebar
        items={sidebarItems}
        groups={
          sysadminMode
            ? sysadminNavGroups()
            : stackedModules.length > 0
              ? stackedModules.map((a) => ({ key: a.role, label: a.label, items: NAV[a.role].items }))
              : undefined
        }
        activeGroupKey={role}
        activeHref={activeHref}
        badgeOverrides={badgeOverrides}
        mobileOpen={navOpen}
        onClose={() => setNavOpen(false)}
        drawerOnly={topNav}
        // Tombol lipat sidebar (layar lebar): modul internal termasuk Mode Sysadmin (sidebar bertumpuk: grup jadi singkatan, klik membuka penuh). Portal Vendor Produksi tidak berubah.
        collapsible={internalShell || supervisorView}
        // Satu akun, beberapa modul: menu modul lain langsung bisa dibuka tanpa login ulang. Dari portal vendor, identitas dan data
        // diganti oleh halaman tujuan (lihat efek "Identitas aktif mengikuti halaman").
        onGroupNavigate={(key) => {
          if (supervisorView) return;
          const target = stackedModules.find((a) => a.role === key);
          if (target && target.role !== role) setActiveIdentity(target.role);
        }}
        portal={supervisorView && stackedModules.length > 0 && supervisedVendorId ? { vendorId: supervisedVendorId, items: sidebarItems } : undefined}
        accessExtras={(() => {
          // Daftar vendor belum sempat dimuat di portal vendor: tampilkan dulu vendor yang sedang dibuka supaya menunya langsung ada.
          const vendors =
            shownAccess && shownAccess.vendors.length > 0
              ? shownAccess.vendors.map((v) => ({ id: v.vendorId, label: v.vendorName, canWrite: v.canWrite }))
              : supervisorView && supervisedVendorId
                ? [{ id: supervisedVendorId, label: roleOverride ?? supervisedVendorId, canWrite: vendorSupervisor?.canWrite === true }]
                : [];
          const canGrant = showAccessMenu && !!shownAccess?.canGrantAccess;
          if (!(showAccessMenu || supervisorView) || (vendors.length === 0 && !canGrant)) return undefined;
          return {
            vendors,
            busyId: openingVendor,
            error: vendorOpenError,
            canGrant,
            onOpenGrantor: () => setGrantorOpen(true),
            onOpenVendor: (id: string) => {
              if (supervisorView && id === supervisedVendorId) return;
              setVendorOpenError(null);
              setOpeningVendor(id);
              void openAsSupervisor(id).then((res) => {
                setOpeningVendor(null);
                if (res.ok) {
                  // Jangan tampilkan data identitas sebelumnya selagi data vendor ini dimuat.
                  useMrpStore.setState({ hydrated: false });
                  router.push("/vendor-maklon/po-produksi");
                } else setVendorOpenError(res.error);
              });
            },
          };
        })()}
        // PO Produksi Saya, PO Material Saya & Raw Material dibingkai garis ungu (tanpa latar/label) di portal Vendor Produksi.
        boxedHrefs={role === "vendorMaklon" && !sysadminMode ? ["/vendor-maklon/po-produksi", "/vendor-maklon/po-material", "/vendor-maklon/raw-material"] : undefined}
        // Link Panduan Penggunaan: untuk saat ini HANYA portal Vendor Produksi (bukan mode Sysadmin).
        help={
          role === "vendorMaklon" && !sysadminMode
            ? { guideHref: "/vendor-maklon/panduan", guideActive: activeHref === "/vendor-maklon/panduan" }
            : undefined
        }
      />
      </div>
      {vendorShell && <VendorBottomNav items={sidebarItems} activeHref={activeHref} badgeOverrides={badgeOverrides} />}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Blok atas (navbar + judul + pilihan PO): di HP portal vendor menempel di atas saat halaman di-scroll (.vp-sticky-head);
            selain itu `contents` = tidak mengubah tata letak sama sekali. */}
        <div ref={vendorShell ? trackHeadHeight : undefined} className={vendorShell ? "vp-sticky-head" : "contents"}>
        <div data-ro-keep="" className="contents">
        <Topbar
          sticky={!vendorShell}
          hideThemeToggle={vendorShell}
          onOpenMenu={() => setNavOpen(true)}
          leading={
            topNav ? (
              <TopNavMenu moduleLabel={nav.role} moduleRole={role as InternalRole} items={sidebarItems} activeHref={activeHref} badgeOverrides={badgeOverrides} />
            ) : undefined
          }
          role={topbarRole}
          entity={sysadminMode ? nav.entity : (entityOverride ?? nav.entity)}
          notifications={myNotifications}
          onMarkRead={markNotificationRead}
          onMarkAllRead={() => markAllNotificationsRead(myNotifications.map((n) => n.id))}
          onDismiss={dismissNotification}
          // Revisi 2026-09-29 (owner: "tambahkan menu notifikasi di navbar erp untuk lihat status
          // disitu"): lonceng sekarang tampil di SEMUA modul internal (bukan cuma vendor produksi),
          // termasuk pemberitahuan koreksi dari Sysadmin. Mode Sysadmin sendiri tidak menampilkan
          // lonceng -- tidak ada notifikasi yang ditujukan ke Sysadmin (jejaknya ada di Log Audit).
          showNotifications={!sysadminMode && (role === "vendorMaklon" || isGated)}
          // Revisi 2026-09-29 (owner: "profil saya jangan begini. tapi buat halaman penuh ...
          // bukan pop up") -- navigasi ke halaman penuh per modul (PROFILE_HREF, lib/shell/nav.ts),
          // BUKAN modal lagi. Hanya ditampilkan kalau login lewat akun bernama (internalActor ada).
          onOpenProfile={
            internalShell
              ? internalActor && PROFILE_HREF[shellRole as InternalRole]
                ? () => router.push(PROFILE_HREF[shellRole as InternalRole]!)
                : undefined
              : role === "vendorMaklon"
                ? () => router.push("/vendor-maklon/profil-saya")
                : undefined
          }
          onLogout={
            internalShell
              ? () => {
                  logoutInternal(shellRole as InternalRole);
                  router.push("/");
                }
              : role === "vendorMaklon"
                ? () => {
                    logoutVendor();
                    // Pengawas (akun internal) kembali ke modulnya sendiri; vendor biasa ke layar masuk vendor.
                    const home = vendorSupervisor ? (unlockedRoles.find((r) => r !== "sysadmin") ?? unlockedRoles[0]) : undefined;
                    if (home) {
                      setActiveIdentity(home);
                      if (vendorSupervisor) reloadAllData();
                      router.push(moduleHomeHref(home));
                    } else router.push("/?masuk=vendor");
                  }
                : undefined
          }
        />
        </div>
        {/* Revisi 2026-09-30 (owner: hilangkan teks kuning, filter vendor dibuat simpel): spanduk
            "Mode Sysadmin" dihapus; di halaman portal Vendor Produksi cukup pemilih vendor saja. */}
        {sysadminMode && role === "vendorMaklon" && (
          <div className="flex items-center gap-2 border-b border-border-subtle bg-white px-4 py-2 font-sans text-[11.5px] text-text-muted sm:px-[22px]">
            <span>Vendor:</span>
            <SysadminVendorSwitcher />
          </div>
        )}
        <div className={"flex flex-wrap items-center gap-x-2 px-4 pt-3.5 font-sans text-xs text-[#94A3B0] sm:px-[22px]" + (vendorShell ? " max-md:hidden" : "")}>
          {breadcrumb.map((crumb, i) => (
            <span key={i} className={i === breadcrumb.length - 1 ? "font-medium text-[#31414F]" : undefined}>
              {crumb}
              {i < breadcrumb.length - 1 ? " /" : ""}
            </span>
          ))}
        </div>
        <div className={"flex flex-wrap items-end gap-x-3 gap-y-2 px-4 pb-0 pt-2 sm:px-[22px]" + (vendorShell ? " vp-wrap max-md:pt-5" : "")}>
          <div className="min-w-0">
            <div className={"font-heading text-[20px] font-bold tracking-tight text-text-primary sm:text-[22px]" + (vendorShell ? " max-md:text-[24px]" : "")}>{title}</div>
            {/* Owner 2026-12-23: sub judul halaman tidak ditampilkan di seluruh portal Vendor Produksi. */}
            {subtitle && role !== "vendorMaklon" && <div className={"mt-0.5 font-sans text-xs text-text-muted" + (vendorShell ? " max-md:text-[11px] max-md:leading-snug" : "")}>{subtitle}</div>}
          </div>
          {actions && <div className="flex flex-wrap gap-2 sm:ml-auto">{actions}</div>}
        </div>
        {vendorShell && <VendorPoSwitch items={sidebarItems} activeHref={activeHref} />}
        </div>
        <div className={"flex min-w-0 flex-1 flex-col gap-3.5 px-4 py-4 sm:px-[22px]" + (vendorShell ? " vp-wrap max-md:gap-5 max-md:pb-28" : "")}>
          {readOnly && (
            <div className="rounded-[10px] border border-[#F5D48A] bg-[#FFF8E6] px-3.5 py-2.5 font-sans text-[12px] text-[#8A5A00]">
              <span className="font-semibold">Mode lihat saja</span> —{" "}
              {supervisorReadOnly
                ? "akses Anda ke vendor ini hanya Read. Tombol aksi disembunyikan."
                : `akun Anda hanya diberi izin Read di modul ${INTERNAL_ACCOUNTS.find((a) => a.role === role)?.label ?? nav.role}. Tombol tambah, ubah, dan hapus disembunyikan.`}
            </div>
          )}
          {/* [NONAKTIF-SYSADMIN] halaman /sysadmin/* tidak menunggu snapshot data. Mengaktifkan lagi: pakai `hydrated ? (` saja. */}
          {hydrated || pathname === "/sysadmin" || pathname.startsWith("/sysadmin/") ? (
            children
          ) : (
            <div className="flex flex-1 items-center justify-center py-20">
              <div className="flex items-center gap-2 font-sans text-[12.5px] text-text-muted">
                <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-border-subtle border-t-action-primary" />
                Memuat data…
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
