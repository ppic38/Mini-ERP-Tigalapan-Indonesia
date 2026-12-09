"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ClipboardList, Package, Wallet, Building2, Lock, ShieldCheck, Factory, Eye, EyeOff, Warehouse, Crown, ShieldAlert, Users } from "lucide-react";
import { cn } from "@/lib/utils";
import { useInternalAuthStore } from "@/lib/internal-auth-store";
import { INTERNAL_ACCOUNTS, type InternalRole } from "@/lib/internal-auth";
import { useVendorAuthStore } from "@/lib/mrp/vendor-auth-store";
import { internalRoleRequiresUsernameAction } from "@/lib/auth/actions";
import { VendorLoginForm } from "@/components/mrp/vendor-login-form";

// Modul internal yang bisa dipilih di login "Tigalapan Team" (urutan owner 2026-09-27).
const MODULES: { role: InternalRole; label: string; icon: typeof ClipboardList }[] = [
  { role: "ppic", label: "PPIC", icon: ClipboardList },
  { role: "procurement", label: "Procurement", icon: Package },
  { role: "finance", label: "Finance", icon: Wallet },
  { role: "produksi", label: "Produksi", icon: Factory },
  { role: "warehouse", label: "Warehouse", icon: Warehouse },
  { role: "scm", label: "SCM", icon: ShieldCheck },
  { role: "gm", label: "General Manager", icon: Crown },
  { role: "sysadmin", label: "Sysadmin", icon: ShieldAlert },
];

type Mode = "team" | "vendor";

// Warna aksen mode Vendor Produksi (oranye).
const ORANGE = "#EA580C";

// Lama geseran panel (ms) -- harus sama dengan duration-[750ms] di bawah.
const SLIDE_MS = 750;

// Teks panel gambar per mode -- keduanya dirender bertumpuk dan saling memudar saat panel bergeser.
const SHOWCASE: Record<Mode, { eyebrow: string; title: string; desc: string }> = {
  team: {
    eyebrow: "Selamat datang di",
    title: "Mini ERP Tigalapan",
    desc: "Satu sistem terpadu untuk operasional produksi: planning, procurement, finance, produksi, hingga warehouse.",
  },
  vendor: {
    eyebrow: "Portal untuk mitra",
    title: "Vendor Produksi",
    desc: "Terima material, input hasil produksi, kirim barang, dan ajukan invoice dalam satu tempat.",
  },
};

export default function LoginPage() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const login = useInternalAuthStore((s) => s.login);
  const loginByUsername = useInternalAuthStore((s) => s.loginByUsername);
  const logoutVendor = useVendorAuthStore((s) => s.logout);
  const setLoginOrigin = useVendorAuthStore((s) => s.setLoginOrigin);
  const router = useRouter();

  // Revisi 2026-12-09 (owner: login seperti kartu dua panel -- gambar di satu sisi, form di sisi lain -- dan
  // panelnya bergeser saat pindah antara "Tigalapan Team" dan "Vendor Produksi"). Logika login TIDAK diubah:
  // tim internal memakai login()/loginUser() (username opsional + password, lihat catatan migration 0060 & 0094),
  // vendor memakai VendorLoginForm yang sama seperti /vendor-maklon/login.
  const [mode, setMode] = useState<Mode>("team");
  // Login utama = Username + Password; server yang menentukan modul mana saja yang boleh dimasuki akun itu
  // (modul induk + tambahan dari Sysadmin), dan pindah modul dilakukan dari sidebar tanpa login ulang.
  // `legacy` = jalur lama "password modul" (tanpa username, pilih modul) untuk modul yang belum punya akun bernama
  // dan untuk Sysadmin; tetap disediakan supaya tidak ada yang terkunci.
  const [legacy, setLegacy] = useState(false);
  const [selectedRole, setSelectedRole] = useState<InternalRole | null>(null);
  // `sliding` = panel sedang bergeser: isi kedua panel disembunyikan selama geseran lalu dimunculkan lagi, supaya tidak
  // ada elemen yang tertinggal/bertumpuk saat panel gambar dan panel form saling melintas.
  const [sliding, setSliding] = useState(false);
  const slideTimer = useRef<number | null>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  // Logout vendor yang tadinya login dari halaman ini kembali dengan mode vendor sudah terbuka (?masuk=vendor).
  useEffect(() => {
    if (!mounted || typeof window === "undefined") return;
    if (new URLSearchParams(window.location.search).get("masuk") !== "vendor") return;
    window.history.replaceState(null, "", "/");
    const t = window.setTimeout(() => setMode("vendor"), 150);
    return () => window.clearTimeout(t);
  }, [mounted]);

  if (!mounted) return null;

  function switchMode(next: Mode) {
    if (next === mode) return;
    // Selalu tampilkan form login vendor dulu, walau sebelumnya ada sesi vendor lain yang masih tersimpan --
    // supaya user memilih akun vendor yang dituju.
    if (next === "vendor") logoutVendor();
    setError("");
    setSliding(true);
    setMode(next);
    if (slideTimer.current) window.clearTimeout(slideTimer.current);
    slideTimer.current = window.setTimeout(() => setSliding(false), SLIDE_MS + 40);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmedUsername = username.trim();
    setError("");
    if (legacy) {
      // Jalur lama: password modul (tanpa username).
      if (!selectedRole) return setError("Pilih modul yang ingin Anda akses.");
      const account = INTERNAL_ACCOUNTS.find((a) => a.role === selectedRole)!;
      setSubmitting(true);
      const ok = await login(selectedRole, password);
      setSubmitting(false);
      if (ok) router.push(account.homeHref);
      else setError((await internalRoleRequiresUsernameAction(selectedRole)) ? "Modul ini memakai akun masing-masing. Gunakan login dengan username." : "Password salah.");
      return;
    }
    if (!trimmedUsername) return setError("Masukkan username Anda.");
    setSubmitting(true);
    const landing = await loginByUsername(trimmedUsername, password);
    setSubmitting(false);
    if (landing) router.push(INTERNAL_ACCOUNTS.find((a) => a.role === landing)!.homeHref);
    else setError("Username atau password salah.");
  }

  const vendor = mode === "vendor";
  const labelCls = "font-sans text-[13px] font-medium text-text-primary";
  const inputCls = "input mt-1.5 !rounded-xl !border-[#D5DAE1] !px-3.5 !py-2.5 !font-sans !text-[13px]";
  // Isi panel: memudar cepat saat geser dimulai, muncul pelan setelah geseran selesai.
  const fade = sliding ? "opacity-0 duration-150" : "opacity-100 duration-500";

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-black px-4 py-8">
      {/* Latar: gradasi biru (Tigalapan Team) dan gradasi oranye (Vendor Produksi) saling memudar mengikuti mode. */}
      <div
        aria-hidden
        className="absolute inset-0"
        style={{ background: "linear-gradient(160deg, #000000 0%, #050912 30%, #0A1B3D 62%, var(--accent-blue) 100%)" }}
      >
        <div className="welcome-glow welcome-glow-a" />
        <div className="welcome-glow welcome-glow-b" />
      </div>
      <div
        aria-hidden
        className={cn("absolute inset-0 transition-opacity duration-[750ms]", vendor ? "opacity-100" : "opacity-0")}
        style={{ background: "linear-gradient(160deg, #000000 0%, #120803 30%, #4A1D07 62%, #EA580C 100%)" }}
      >
        <div className="welcome-glow welcome-glow-a" style={{ background: "rgba(249,115,22,.38)" }} />
        <div className="welcome-glow welcome-glow-b" style={{ background: "rgba(251,191,36,.2)" }} />
      </div>

      {/* Kartu dua panel. Di layar lebar panel gambar dan panel form saling bertukar sisi (geser); di layar
          sempit keduanya tersusun vertikal tanpa geser (panel gambar disembunyikan). */}
      <div className="relative w-full max-w-[1020px] overflow-hidden rounded-[28px] bg-white shadow-[0_30px_80px_rgba(0,0,0,.5)] lg:h-[680px]">
        {/* ===== Panel gambar (gradasi) ===== */}
        <div
          className={cn(
            "absolute left-0 top-0 z-10 hidden h-full w-1/2 p-3.5 transition-transform duration-[750ms] ease-[cubic-bezier(.65,0,.35,1)] motion-reduce:transition-none lg:block",
            vendor ? "translate-x-full" : "translate-x-0"
          )}
        >
          <div className="relative h-full w-full overflow-hidden rounded-[20px]">
            <div className="absolute inset-0" style={{ background: "linear-gradient(160deg, #050912 0%, #0A1B3D 45%, #1D4ED8 100%)" }}>
              <div className="welcome-glow" style={{ top: -80, left: -60, width: 340, height: 340, background: "rgba(96,165,250,.55)" }} />
              <div className="welcome-glow" style={{ bottom: -90, right: -70, width: 360, height: 360, background: "rgba(124,58,237,.5)", animationDelay: "-5s" }} />
              <div className="welcome-glow" style={{ top: "38%", left: "30%", width: 220, height: 220, background: "rgba(186,230,253,.35)", animationDelay: "-9s" }} />
            </div>
            <div className={cn("absolute inset-0 transition-opacity duration-[750ms]", vendor ? "opacity-100" : "opacity-0")} style={{ background: "linear-gradient(160deg, #1A0A02 0%, #7C2D12 45%, #F97316 100%)" }}>
              <div className="welcome-glow" style={{ top: -80, left: -60, width: 340, height: 340, background: "rgba(253,186,116,.5)" }} />
              <div className="welcome-glow" style={{ bottom: -90, right: -70, width: 360, height: 360, background: "rgba(251,146,60,.55)", animationDelay: "-5s" }} />
              <div className="welcome-glow" style={{ top: "38%", left: "30%", width: 220, height: 220, background: "rgba(254,215,170,.35)", animationDelay: "-9s" }} />
            </div>

            <div className={cn("absolute inset-0 transition-opacity", fade)}>
              <div className="absolute left-7 top-6 flex items-center gap-2 font-heading text-[15px] font-bold text-white">
                <span className="text-[30px] leading-none">✱</span>
                Tigalapan Indonesia
              </div>

              {(Object.keys(SHOWCASE) as Mode[]).map((m) => {
                const t = SHOWCASE[m];
                const on = mode === m;
                return (
                  <div key={m} aria-hidden={!on} className={cn("absolute inset-x-8 bottom-9", on ? "opacity-100" : "pointer-events-none opacity-0")}>
                    <div className="font-sans text-[14px] text-white/80">{t.eyebrow}</div>
                    <div className="mt-2 font-heading text-[34px] font-bold leading-[1.12] text-white">{t.title}</div>
                    <p className="mt-3 font-sans text-[13px] leading-relaxed text-white/75">{t.desc}</p>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* ===== Panel form ===== */}
        <div
          className={cn(
            "relative w-full transition-transform duration-[750ms] ease-[cubic-bezier(.65,0,.35,1)] motion-reduce:transition-none lg:absolute lg:left-1/2 lg:top-0 lg:h-full lg:w-1/2",
            vendor ? "lg:-translate-x-full" : "lg:translate-x-0"
          )}
        >
          <div className={cn("flex h-full flex-col justify-center px-7 py-9 transition-opacity sm:px-12", fade)}>
            <h1 className="font-heading text-[30px] font-bold leading-tight text-text-primary">Login</h1>

            {/* Pilihan mode: penanda putih bergeser mengikuti pilihan. */}
            <div className="relative mt-4 grid grid-cols-2 rounded-xl bg-[#EEF2F7] p-1 font-sans text-[12.5px] font-semibold">
              <span
                aria-hidden
                className={cn("absolute inset-y-1 left-1 w-[calc(50%-4px)] rounded-lg bg-white shadow-[0_2px_8px_rgba(15,23,42,.15)] transition-transform duration-500 ease-[cubic-bezier(.65,0,.35,1)] motion-reduce:transition-none", vendor ? "translate-x-full" : "translate-x-0")}
              />
              <button type="button" onClick={() => switchMode("team")} className={cn("relative z-10 flex items-center justify-center gap-1.5 rounded-lg py-2 transition-colors", !vendor ? "text-accent-blue" : "text-text-muted")}>
                <Users size={14} />
                Tigalapan Team
              </button>
              <button type="button" onClick={() => switchMode("vendor")} style={vendor ? { color: ORANGE } : undefined} className={cn("relative z-10 flex items-center justify-center gap-1.5 rounded-lg py-2 transition-colors", !vendor && "text-text-muted")}>
                <Building2 size={14} />
                Vendor Produksi
              </button>
            </div>

            {/* Dua form bertumpuk di satu sel grid; yang tidak aktif memudar dan tidak bisa difokuskan (inert). */}
            <div className="mt-6 grid">
              <div className={cn("col-start-1 row-start-1", vendor ? "pointer-events-none invisible" : "")} inert={vendor}>

                <form onSubmit={handleSubmit} className="flex flex-col gap-3.5">
                  {legacy ? (
                    <div>
                      <div className={labelCls}>Modul</div>
                      <div className="mt-1.5 grid grid-cols-4 gap-1.5">
                        {MODULES.map((m) => {
                          const Icon = m.icon;
                          const active = selectedRole === m.role;
                          return (
                            <button
                              key={m.role}
                              type="button"
                              onClick={() => {
                                setSelectedRole(m.role);
                                setError("");
                              }}
                              title={m.label}
                              className={cn(
                                "flex flex-col items-center gap-1 rounded-xl border px-1 py-2 font-sans text-[10px] font-semibold leading-tight transition-all sm:text-[10.5px]",
                                active ? "border-accent-blue bg-accent-blue text-white shadow-[0_6px_14px_rgba(37,99,235,.3)]" : "border-[#D5DAE1] bg-white text-text-muted hover:border-accent-blue/50 hover:text-text-primary"
                              )}
                            >
                              <Icon size={16} strokeWidth={1.75} />
                              <span className="w-full whitespace-nowrap text-center tracking-tight">{m.role === "gm" ? "GM" : m.label}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : (
                    <div>
                      <div className={labelCls}>Username</div>
                      <input value={username} onChange={(e) => setUsername(e.target.value)} className={inputCls} placeholder="Username Anda" autoComplete="username" />
                    </div>
                  )}
                  <div>
                    <div className={labelCls}>{legacy ? "Password modul" : "Password"}</div>
                    <div className="relative">
                      <input
                        type={showPassword ? "text" : "password"}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        className={cn(inputCls, "!pr-10")}
                        placeholder="••••••••"
                        autoComplete="current-password"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((v) => !v)}
                        tabIndex={-1}
                        className="absolute right-3 top-1/2 mt-[3px] -translate-y-1/2 text-text-muted hover:text-text-primary"
                        aria-label={showPassword ? "Sembunyikan password" : "Tampilkan password"}
                      >
                        {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                      </button>
                    </div>
                  </div>
                  {error && <div className="font-sans text-[11.5px] font-medium text-danger-fg">{error}</div>}
                  <button
                    type="submit"
                    disabled={submitting}
                    className="mt-1 flex items-center justify-center gap-1.5 rounded-xl bg-accent-blue px-3.5 py-3 font-sans text-[13px] font-semibold text-white shadow-[0_8px_20px_rgba(37,99,235,.35)] transition-transform hover:-translate-y-px disabled:opacity-60"
                  >
                    <Lock size={14} />
                    {submitting ? "Memeriksa..." : "Masuk"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setLegacy((v) => !v);
                      setError("");
                      setPassword("");
                    }}
                    className="self-center font-sans text-[11.5px] font-medium text-text-muted underline-offset-2 hover:text-accent-blue hover:underline"
                  >
                    {legacy ? "Kembali ke login dengan username" : "Belum punya akun? Masuk dengan password modul"}
                  </button>
                </form>
              </div>

              <div className={cn("col-start-1 row-start-1 self-start", vendor ? "" : "pointer-events-none invisible")} inert={!vendor}>
                <div>
                  <VendorLoginForm
                    variant="card"
                    autoFocus={false}
                    onSuccess={() => {
                      setLoginOrigin("chooser");
                      router.push("/vendor-maklon/po-produksi");
                    }}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
