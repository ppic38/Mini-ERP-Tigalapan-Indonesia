"use client";

import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { alertDialog, confirmDialog } from "@/components/ui/confirm-dialog";
import { Button } from "@/components/ui/button";
import { SidePanel } from "@/components/ui/side-panel";
import { StatusPill } from "@/components/ui/status-pill";
import { useMrpStore } from "@/lib/mrp/store";
import { unwrapAction } from "@/lib/mrp/action-result";
import {
  addMrpChangeFileAction,
  approveMrpChangeAction,
  clearMrpChangeFilesAction,
  createMrpChangeAction,
  getMrpChangeFilesAction,
  listMrpChangesAction,
  rejectMrpChangeAction,
  submitMrpChangeAction,
  withdrawMrpChangeAction,
} from "@/lib/mrp/actions";
import { parseMrpImportFile, type ParsedMrpImport } from "@/lib/mrp/parseImport";
import { SIZE_ORDER, availableRollsByAduanRow, formatPcs } from "@/lib/mrp/derive";
import { VENDOR_PRODUKSI } from "@/lib/mrp/seed";
import { readProofAsDataUrl, viewAndDownloadFile } from "@/lib/mrp/clientFiles";
import { FileDropZone } from "@/components/ui/file-drop-zone";
import {
  MRP_CHANGE_JENIS_LABEL,
  MRP_CHANGE_STATUS_LABEL,
  colorKey,
  rasioHasGroup,
  rasioVendorMessage,
  rollsAvailableForRasio,
  summarizeAddColors,
  summarizeRasio,
  validateAddColors,
  validateRasio,
  type AddColorsPayload,
  type MrpChangeFileKind,
  type MrpChangeRecord,
  type MrpChangeStatus,
  type RasioPayload,
  type RasioRowChange,
  type RasioRowState,
} from "@/lib/mrp/mrpChange";

const FILE_KIND_LABEL: Record<MrpChangeFileKind, string> = { INVOICE: "Invoice supplier", BUKTI_BAYAR: "Bukti bayar", KONFIRMASI: "Bukti konfirmasi vendor" };
const STATUS_TONE: Record<MrpChangeStatus, "warning" | "success" | "danger" | "neutral"> = { DRAFT: "neutral", WAITING_SCM: "warning", APPROVED: "success", REJECTED: "danger", WITHDRAWN: "neutral" };
const fmtTime = (iso?: string) => (iso ? new Date(iso).toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "short" }) : "—");

/** Muat catatan perubahan (semua MRP, atau satu MRP). `reload` dipanggil lagi sesudah setiap aksi. */
function useMrpChanges(mrpId: string | null) {
  const [items, setItems] = useState<MrpChangeRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const reload = useCallback(async () => {
    try {
      setItems(unwrapAction(await listMrpChangesAction(mrpId)));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [mrpId]);
  useEffect(() => {
    // Memuat data dari server saat panel dibuka; setState terjadi setelah await, bukan sinkron.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void reload();
  }, [reload]);
  return { items, error, loading, reload };
}

async function openFiles(crId: string, kind: MrpChangeFileKind) {
  try {
    const files = unwrapAction(await getMrpChangeFilesAction(crId, kind));
    if (files.length === 0) return void alertDialog({ title: "Tidak ada file", message: "Belum ada file untuk lampiran ini." });
    for (const f of files) viewAndDownloadFile(f.dataUrl);
  } catch (e) {
    void alertDialog({ title: "Gagal membuka file", message: e instanceof Error ? e.message : String(e), tone: "danger" });
  }
}

/** Kartu satu permintaan perubahan: ringkasan dari-apa-ke-apa, lampiran, laporan penerapan. `decide` hanya untuk SCM02 pada permintaan yang menunggu. */
function ChangeCard({ c, onChanged, decide, ppic }: { c: MrpChangeRecord; onChanged: () => void; decide?: boolean; ppic?: boolean }) {
  const refresh = useMrpStore((s) => s.refresh);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const kinds = Array.from(new Set(c.files.map((f) => f.kind)));

  async function run(label: string, fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      await fn();
      await refresh({ full: true });
      onChanged();
    } catch (e) {
      void alertDialog({ title: `${label} gagal`, message: e instanceof Error ? e.message : String(e), tone: "danger" });
      onChanged();
    } finally {
      setBusy(false);
    }
  }

  async function approve() {
    const ok = await confirmDialog({
      title: `Setujui dan terapkan ${c.id}?`,
      message: "Perubahan langsung ditulis ke MRP, PO Produksi, dan PO Material. Pemeriksaan diulang terhadap data terbaru; kalau ada yang tidak cocok, tidak ada data yang berubah.",
      details: c.ringkasan,
      detailsTitle: "Yang akan berubah",
      confirmLabel: "Setujui dan terapkan",
    });
    if (!ok) return;
    await run("Persetujuan", async () => {
      const report = unwrapAction(await approveMrpChangeAction(c.id));
      void alertDialog({ title: "Perubahan diterapkan", message: report.length > 0 ? report.join("\n") : "Selesai." });
    });
  }

  async function reject() {
    if (!note.trim()) return void alertDialog({ title: "Alasan wajib", message: "Isi alasan penolakan dulu." });
    await run("Penolakan", async () => unwrapAction(await rejectMrpChangeAction(c.id, note.trim())));
  }

  return (
    <div className="rounded-md border border-border-subtle bg-white p-3.5 font-sans text-xs text-[#31414F]">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-[11.5px] font-semibold text-text-primary">{c.id}</span>
        <span className="font-semibold">{MRP_CHANGE_JENIS_LABEL[c.jenis]}</span>
        <span className="font-mono text-text-muted">· MRP {c.mrpId}</span>
        <StatusPill tone={STATUS_TONE[c.status]}>{c.sudahDibayar && c.status === "APPROVED" ? "Diterapkan tanpa persetujuan" : MRP_CHANGE_STATUS_LABEL[c.status]}</StatusPill>
        {c.jenis === "TAMBAH_WARNA" && <StatusPill tone={c.sudahDibayar ? "info" : "neutral"}>{c.sudahDibayar ? "Sudah dibayar" : "Belum dibayar"}</StatusPill>}
        <span className="ml-auto text-[11px] text-text-muted">
          {c.createdBy} · {fmtTime(c.createdAt)}
        </span>
      </div>
      <div className="mt-2 text-text-muted">Alasan: {c.alasan || "—"}</div>
      <ul className="mt-2 list-disc space-y-0.5 pl-5">
        {c.ringkasan.map((l, i) => (
          <li key={i}>{l}</li>
        ))}
      </ul>
      {kinds.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {kinds.map((k) => (
            <Button key={k} size="xs" variant="accent" onClick={() => void openFiles(c.id, k)}>
              {FILE_KIND_LABEL[k]} ({c.files.filter((f) => f.kind === k).length})
            </Button>
          ))}
        </div>
      )}
      {c.status === "APPROVED" && (
        <div className="mt-2 rounded border border-[#B7DFC5] bg-success-bg px-2.5 py-2 text-[11.5px] text-success-fg">
          <div className="font-semibold">
            {c.sudahDibayar ? `Diterapkan ${fmtTime(c.appliedAt ?? c.decidedAt)} tanpa persetujuan (tambahan sudah dibayar)` : `Diterapkan ${fmtTime(c.appliedAt ?? c.decidedAt)} oleh ${c.decidedBy ?? "SCM02"}`}
          </div>
          <ul className="mt-1 list-disc space-y-0.5 pl-4">
            {c.applyReport.map((l, i) => (
              <li key={i}>{l}</li>
            ))}
          </ul>
        </div>
      )}
      {c.status === "REJECTED" && (
        <div className="mt-2 rounded border border-[#EFC9C4] bg-danger-bg px-2.5 py-2 text-[11.5px] text-danger-fg">
          Ditolak {c.decidedBy ?? "SCM02"} · {fmtTime(c.decidedAt)} — {c.decisionNote ?? "tanpa alasan"}
        </div>
      )}
      {decide && c.status === "WAITING_SCM" && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Alasan (wajib kalau Tolak)…" className="input min-w-[240px] flex-1 text-[11.5px]" />
          <Button variant="primary" size="md" disabled={busy} onClick={() => void approve()}>
            {busy ? "Memproses…" : "Setujui dan terapkan"}
          </Button>
          <Button variant="danger" size="md" disabled={busy} onClick={() => void reject()}>
            Tolak
          </Button>
        </div>
      )}
      {ppic && (c.status === "DRAFT" || c.status === "WAITING_SCM") && (
        <div className="mt-3">
          <Button
            variant="danger"
            size="sm"
            disabled={busy}
            onClick={() => void run("Menarik permintaan", async () => unwrapAction(await withdrawMrpChangeAction(c.id)))}
          >
            Tarik permintaan
          </Button>
        </div>
      )}
    </div>
  );
}

/** Daftar permintaan perubahan untuk SCM02 (Approval MRP): yang menunggu di atas, lalu riwayat. */
export function MrpChangeScmSection({ mayDecide }: { mayDecide: boolean }) {
  const { items, error, loading, reload } = useMrpChanges(null);
  const waiting = items.filter((c) => c.status === "WAITING_SCM");
  const done = items.filter((c) => c.status !== "WAITING_SCM" && c.status !== "DRAFT").slice(0, 30);
  return (
    <div className="overflow-hidden rounded-lg border border-border-subtle bg-surface-card">
      <div className="flex items-center gap-2 border-b border-border-subtle px-5 py-3.5 font-sans text-[13px] font-semibold text-text-primary">
        Perubahan MRP yang sudah berjalan
        {waiting.length > 0 && <StatusPill tone="warning">{waiting.length} menunggu</StatusPill>}
        <Button size="xs" variant="muted" className="ml-auto" onClick={() => void reload()}>
          Muat ulang
        </Button>
      </div>
      <div className="flex flex-col gap-3 p-4">
        {error && <div className="rounded-md border border-[#EFC9C4] bg-danger-bg px-3 py-2 font-sans text-xs text-danger-fg">{error}</div>}
        {!mayDecide && <div className="font-sans text-[11.5px] text-text-muted">Persetujuan perubahan MRP khusus akun scm02 (Asisten Manager SCM).</div>}
        {loading && <div className="font-sans text-xs text-text-muted">Memuat…</div>}
        {!loading && waiting.length === 0 && <div className="font-sans text-xs text-text-muted">Tidak ada perubahan yang menunggu keputusan.</div>}
        {waiting.map((c) => (
          <ChangeCard key={c.id} c={c} onChanged={() => void reload()} decide={mayDecide} />
        ))}
        {done.length > 0 && <div className="mt-1 font-sans text-[11px] font-semibold uppercase tracking-wider text-text-muted">Riwayat</div>}
        {done.map((c) => (
          <ChangeCard key={c.id} c={c} onChanged={() => void reload()} />
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------------------
// PPIC: ajukan perubahan
// ---------------------------------------------------------------------------------------------------------------------------------

type Tab = "warna" | "rasio" | "riwayat";

/** Panel PPIC untuk satu MRP yang sudah disetujui SCM: tambah warna, ubah rasio, dan riwayat perubahan. */
export function MrpChangePpicPanel({ mrpId, open, onClose }: { mrpId: string; open: boolean; onClose: () => void }) {
  const [tab, setTab] = useState<Tab>("warna");
  const { items, error, loading, reload } = useMrpChanges(open ? mrpId : null);
  const openOne = items.find((c) => c.status === "DRAFT" || c.status === "WAITING_SCM");
  return (
    <SidePanel open={open} onClose={onClose} width={900} title={`Perubahan MRP ${mrpId}`} subtitle="Diajukan PPIC. Tambahan belum dibayar dan ubah rasio menunggu SCM02; tambahan sudah dibayar langsung masuk MRP. Semua perubahan tercatat dari-apa-ke-apa.">
      <div className="flex flex-col gap-4">
        <div className="flex gap-1.5">
          {(
            [
              ["warna", "Tambah warna"],
              ["rasio", "Ubah rasio"],
              ["riwayat", `Riwayat (${items.length})`],
            ] as [Tab, string][]
          ).map(([k, label]) => (
            <Button key={k} size="md" variant={tab === k ? "primary" : "ghost"} onClick={() => setTab(k)}>
              {label}
            </Button>
          ))}
        </div>
        {error && <div className="rounded-md border border-[#EFC9C4] bg-danger-bg px-3 py-2 font-sans text-xs text-danger-fg">{error}</div>}
        {openOne && tab !== "riwayat" && (
          <div className="rounded-md border border-[#F0DDA8] bg-warning-bg px-3.5 py-2.5 font-sans text-[11.5px] leading-[1.5] text-warning-fg">
            Masih ada permintaan <span className="font-mono font-semibold">{openOne.id}</span> ({MRP_CHANGE_STATUS_LABEL[openOne.status]}) untuk MRP ini. Satu MRP hanya boleh punya satu permintaan terbuka; tarik atau tunggu keputusan SCM02 dulu.
          </div>
        )}
        {tab === "warna" && <AddColorsForm mrpId={mrpId} blocked={!!openOne} onSubmitted={() => { void reload(); setTab("riwayat"); }} />}
        {tab === "rasio" && <RasioForm mrpId={mrpId} blocked={!!openOne} onSubmitted={() => { void reload(); setTab("riwayat"); }} />}
        {tab === "riwayat" && (
          <div className="flex flex-col gap-3">
            {loading && <div className="font-sans text-xs text-text-muted">Memuat…</div>}
            {!loading && items.length === 0 && <div className="font-sans text-xs text-text-muted">Belum ada perubahan untuk MRP ini.</div>}
            {items.map((c) => (
              <ChangeCard key={c.id} c={c} ppic onChanged={() => void reload()} />
            ))}
          </div>
        )}
      </div>
    </SidePanel>
  );
}

/** Unggah satu atau beberapa lampiran; mengembalikan daftar file terpilih (dibaca jadi data URI). */
function FilePicker({ label, files, onChange, required }: { label: string; files: { dataUrl: string; fileName: string }[]; onChange: (f: { dataUrl: string; fileName: string }[]) => void; required?: boolean }) {
  async function pick(list: File[]) {
    const next = [...files];
    for (const f of list) {
      if (next.length >= 3) break;
      const r = await readProofAsDataUrl(f);
      if ("error" in r) void alertDialog({ title: f.name, message: r.error, tone: "danger" });
      else next.push(r);
    }
    onChange(next);
  }
  return (
    <div className="flex flex-col gap-1.5">
      <div className="font-sans text-[11.5px] font-semibold text-text-primary">
        {label} {required && <span className="text-danger-fg">*</span>}
        <span className="ml-1 font-normal text-text-muted">PDF, JPG, atau PNG, maksimal 3 file</span>
      </div>
      <FileDropZone accept=".pdf,.jpg,.jpeg,.png" multiple disabled={files.length >= 3} onFiles={(fs) => void pick(fs)} title="Tarik file ke sini atau klik untuk memilih" compact />
      <div className="flex flex-wrap items-center gap-1.5">
        {files.map((f, i) => (
          <span key={i} className="inline-flex items-center gap-1 rounded bg-white px-2 py-0.5 font-mono text-[11px] text-[#31414F] ring-1 ring-border-subtle">
            {f.fileName}
            <button onClick={() => onChange(files.filter((_, j) => j !== i))} className="text-text-muted hover:text-danger-fg" title="Buang">
              ✕
            </button>
          </span>
        ))}
      </div>
    </div>
  );
}

/** Kirim satu permintaan: buat draf, unggah lampiran, ajukan (tambahan sudah dibayar: langsung diterapkan, `report` = laporan penerapannya).
 *  Kalau salah satu langkah gagal, draf ditarik supaya tidak menggantung. */
async function sendChange(mrpId: string, payload: AddColorsPayload | RasioPayload, alasan: string, files: { kind: MrpChangeFileKind; items: { dataUrl: string; fileName: string }[] }[]) {
  const id = unwrapAction(await createMrpChangeAction(mrpId, payload, alasan));
  let report: string[] = [];
  try {
    for (const g of files) for (const f of g.items) unwrapAction(await addMrpChangeFileAction(id, g.kind, f));
    report = unwrapAction(await submitMrpChangeAction(id));
  } catch (e) {
    for (const g of files) await clearMrpChangeFilesAction(id, g.kind).catch(() => undefined);
    await withdrawMrpChangeAction(id).catch(() => undefined);
    throw e;
  }
  return { id, report };
}

/** Tambah warna (revisi owner 2026-12-10): PPIC memilih dulu tambahan ini SUDAH atau BELUM dibayar, lalu hanya mengunggah form (template Import MRP).
 *  - Belum dibayar: menunggu persetujuan SCM02; setelah disetujui warna masuk MRP dan Procurement membuat PO lewat alur biasa.
 *  - Sudah dibayar: tanpa persetujuan; warna langsung masuk MRP dan Procurement mencatat PO, PV, dan bukti bayar di Paying Voucher.
 *  Warna yang sudah ada di MRP boleh ditambah (mis. Maroon 5 roll + 3 roll); tambahannya menjadi baris warna tersendiri. */
function AddColorsForm({ mrpId, blocked, onSubmitted }: { mrpId: string; blocked: boolean; onSubmitted: () => void }) {
  const refresh = useMrpStore((s) => s.refresh);
  const detail = useMrpStore((s) => s.mrpDetails.find((d) => d.mrp.id === mrpId));
  const kerahMansetSettings = useMrpStore((s) => s.kerahMansetSettings);
  const [jenisBayar, setJenisBayar] = useState<"" | "BELUM" | "SUDAH">("");
  const [parsed, setParsed] = useState<ParsedMrpImport | null>(null);
  const [fileName, setFileName] = useState("");
  const [parseError, setParseError] = useState<string | null>(null);
  const [alasan, setAlasan] = useState("");
  const [busy, setBusy] = useState(false);
  const sudah = jenisBayar === "SUDAH";

  async function handleFile(file: File) {
    setParseError(null);
    setParsed(null);
    setFileName(file.name);
    try {
      setParsed(await parseMrpImportFile(file, kerahMansetSettings));
    } catch (e) {
      setParseError(e instanceof Error ? e.message : "Gagal membaca file.");
    }
  }

  const payload: AddColorsPayload | null = useMemo(
    () =>
      parsed && jenisBayar
        ? { jenis: "TAMBAH_WARNA", kategori: parsed.kategori, qty: parsed.qty, groups: parsed.lenganGroups, aduanRows: parsed.aduanRows, materialRows: parsed.materialRows, colors: [], sudahDibayar: jenisBayar === "SUDAH" }
        : null,
    [parsed, jenisBayar]
  );
  // Roll yang sudah ada di MRP per warna·lengan: untuk menandai tambahan pada warna yang sudah ada.
  const existingRolls = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of detail?.aduanRows ?? []) m.set(colorKey(a.warna, a.lengan), (m.get(colorKey(a.warna, a.lengan)) ?? 0) + a.qtyRoll);
    return m;
  }, [detail]);
  const errors = payload ? validateAddColors(payload) : [];
  const kategoriBeda = parsed && detail && parsed.kategori.trim().toUpperCase() !== detail.mrp.kategori.trim().toUpperCase();
  const fmtRoll = (n: number) => n.toLocaleString("id-ID", { maximumFractionDigits: 2 });

  async function submit() {
    if (!payload) return;
    if (!alasan.trim()) return void alertDialog({ title: "Alasan wajib", message: "Isi alasan perubahan dulu." });
    const ok = await confirmDialog({
      title: sudah ? "Masukkan tambahan ke MRP sekarang?" : "Ajukan ke SCM02?",
      message: sudah
        ? "Tambahan sudah dibayar langsung masuk MRP tanpa persetujuan. Procurement lalu mencatat PO (supplier + entitas), PV, dan bukti bayarnya di halaman Paying Voucher."
        : "Setelah diajukan, tambahan menunggu persetujuan SCM02 dan baru masuk MRP saat disetujui. Procurement lalu memilih supplier dan membuat PO lewat alur biasa.",
      details: summarizeAddColors(payload, existingRolls),
      detailsTitle: sudah ? "Yang masuk MRP" : "Yang diajukan",
      confirmLabel: sudah ? "Masukkan ke MRP" : "Ajukan",
    });
    if (!ok) return;
    setBusy(true);
    try {
      const { id, report } = await sendChange(mrpId, payload, alasan, []);
      await refresh({ full: true });
      void alertDialog(
        sudah
          ? { title: "Tambahan masuk MRP", message: [`${id} sudah diterapkan. Procurement diberi tahu untuk mencatat PO, PV, dan bukti bayarnya.`, ...report].join("\n") }
          : { title: "Diajukan", message: `${id} menunggu persetujuan SCM02.` }
      );
      onSubmitted();
    } catch (e) {
      void alertDialog({ title: sudah ? "Gagal memasukkan tambahan" : "Gagal mengajukan", message: e instanceof Error ? e.message : String(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  const choice = (value: "BELUM" | "SUDAH", title: string, desc: string) => (
    <label
      className={
        "flex flex-1 cursor-pointer items-start gap-2.5 rounded-md border px-3.5 py-2.5 " +
        (jenisBayar === value ? "border-accent-blue bg-info-bg" : "border-border-subtle bg-white hover:border-[#B7C6D6]") +
        (blocked ? " pointer-events-none opacity-60" : "")
      }
    >
      <input type="radio" name="jenis-bayar" checked={jenisBayar === value} onChange={() => setJenisBayar(value)} disabled={blocked} className="mt-0.5 h-3.5 w-3.5 accent-accent-blue" />
      <span>
        <span className="block font-semibold text-text-primary">{title}</span>
        <span className="block text-[11px] leading-[1.45] text-text-muted">{desc}</span>
      </span>
    </label>
  );

  return (
    <div className="flex flex-col gap-3 font-sans text-xs text-[#31414F]">
      <div className="font-semibold text-text-primary">1. Tambahan ini sudah dibayar atau belum?</div>
      <div className="flex gap-2 max-md:flex-col">
        {choice("BELUM", "Belum dibayar", "Perlu persetujuan SCM02. Setelah disetujui, Procurement memilih supplier dan membuat PO lewat alur biasa.")}
        {choice("SUDAH", "Sudah dibayar", "Tanpa persetujuan. Langsung masuk MRP; Procurement mencatat PO (supplier + entitas), PV, dan bukti bayar di Paying Voucher.")}
      </div>

      {jenisBayar && (
        <>
          <div className="font-semibold text-text-primary">2. Unggah form</div>
          <div className="rounded-md bg-[#F7F9FB] px-3.5 py-2.5 leading-[1.55]">
            Template sama dengan Import MRP (sheet &quot;MRP Template&quot; dan &quot;Aduan Pola&quot;), <span className="font-semibold">hanya berisi tambahannya</span>. Warna baru maupun warna yang sudah ada di MRP boleh
            (mis. Maroon sudah 5 roll, ditambah 3 roll: isi 3 roll saja). Tambahan untuk warna yang sudah ada menjadi baris tersendiri, jadi PO yang sudah berjalan tidak berubah.
          </div>
          <FileDropZone accept=".xlsx" disabled={blocked} onFiles={(fs) => void handleFile(fs[0])} title="Tarik file .xlsx ke sini atau klik untuk memilih" hint="Template Import MRP" fileLabel={fileName || undefined} />
        </>
      )}
      {parseError && <div className="rounded-md border border-[#EFC9C4] bg-danger-bg px-3.5 py-2.5 text-danger-fg">{parseError}</div>}
      {kategoriBeda && parsed && detail && (
        <div className="rounded-md border border-[#F0DDA8] bg-warning-bg px-3.5 py-2 text-warning-fg">
          Kategori di file ({parsed.kategori}) berbeda dengan kategori MRP ({detail.mrp.kategori}). Pastikan file ini memang untuk MRP {mrpId}.
        </div>
      )}
      {parsed && payload && (
        <>
          <div className="overflow-x-auto rounded-md border border-border-subtle">
            <table className="w-full min-w-[640px] border-collapse">
              <thead>
                <tr className="bg-[#F7F9FB] text-left text-[10.5px] font-medium uppercase tracking-wider text-text-muted">
                  <th className="px-3 py-2">Warna</th>
                  <th className="px-3 py-2">Lengan</th>
                  <th className="px-3 py-2 text-right">Qty</th>
                  <th className="px-3 py-2 text-right">Roll</th>
                  <th className="px-3 py-2">Vendor</th>
                  <th className="px-3 py-2">Keterangan</th>
                </tr>
              </thead>
              <tbody>
                {parsed.lenganGroups.map((g) => {
                  const rows = parsed.aduanRows.filter((a) => a.lenganGroupId === g.id);
                  const roll = rows.reduce((s, a) => s + a.qtyRoll, 0);
                  const vendors = Array.from(new Set(rows.map((a) => VENDOR_PRODUKSI[a.vendor]?.name ?? a.vendor))).join(", ");
                  const before = existingRolls.get(colorKey(g.warna, g.lengan));
                  return (
                    <tr key={g.id} className="border-t border-[#F1F4F7]">
                      <td className="px-3 py-2 font-semibold">{g.warna}</td>
                      <td className="px-3 py-2">{g.lengan}</td>
                      <td className="px-3 py-2 text-right font-mono">{formatPcs(g.totalQty)}</td>
                      <td className="px-3 py-2 text-right font-mono">{fmtRoll(roll)}</td>
                      <td className="px-3 py-2">{vendors || "—"}</td>
                      <td className="px-3 py-2">
                        {before !== undefined ? (
                          <span className="text-warning-fg">
                            Tambahan: sudah ada {fmtRoll(before)} roll, menjadi {fmtRoll(before + roll)} roll
                          </span>
                        ) : (
                          <span className="text-text-muted">Warna baru</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <label className="flex flex-col gap-1">
            <span>
              Alasan perubahan <span className="text-danger-fg">*</span>
            </span>
            <textarea value={alasan} onChange={(e) => setAlasan(e.target.value)} rows={2} className="input text-[11.5px]" placeholder="Mis. warna terlewat saat MRP dibuat, tambahan roll permintaan PPIC tanggal…" />
          </label>
          {errors.length > 0 && (
            <ul className="list-disc space-y-0.5 rounded-md border border-[#EFC9C4] bg-danger-bg py-2 pl-7 pr-3 text-danger-fg">
              {errors.map((e, i) => (
                <li key={i}>{e}</li>
              ))}
            </ul>
          )}
          <div>
            <Button variant="primary" size="md" disabled={busy || blocked || errors.length > 0} onClick={() => void submit()}>
              {busy ? "Memproses…" : sudah ? "Masukkan ke MRP (tanpa persetujuan)" : "Ajukan ke SCM02"}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

/** `lengan` = lengan tujuan kalau roll dipindah lengan; kosong = tidak pindah. */
type RasioPick = { rolls: string; lapangan: string; lengan: string };

/** Satu status per baris aduan: berapa roll sudah di-resting, berapa sudah Good Receive tetapi belum di-resting, dan berapa belum Good Receive. */
function rollStatusParts(total: number, rested: number, sudahGr: number): { label: string; n: number; tone: "success" | "info" | "warning" }[] {
  const belum = Math.max(0, total - rested);
  const gr = Math.min(belum, Math.max(0, sudahGr));
  return [
    { label: "Sudah resting", n: Math.min(total, rested), tone: "success" as const },
    { label: "Sudah GR", n: gr, tone: "info" as const },
    { label: "Belum GR", n: belum - gr, tone: "warning" as const },
  ].filter((p) => p.n > 1e-6);
}

const rasioKey = (a: { warna: string; lengan: string; kode: string }) => `${a.warna.trim().toUpperCase()}|${String(a.lengan).trim().toUpperCase()}|${a.kode.trim().toUpperCase()}`;
const EPS_ROLL = 1e-6;

/** Ubah rasio (owner 2026-12-08): pilih vendor, lihat tabel roll per aduan (total, sudah resting, belum resting), tentukan jumlah roll yang diubah,
 *  lalu unggah file template MRP yang berisi HASIL perubahan untuk roll itu saja. Jumlah roll tiap aduan di file wajib sama dengan yang dipilih. */
function RasioForm({ mrpId, blocked, onSubmitted }: { mrpId: string; blocked: boolean; onSubmitted: () => void }) {
  const refresh = useMrpStore((s) => s.refresh);
  const detail = useMrpStore((s) => s.mrpDetails.find((d) => d.mrp.id === mrpId));
  const batches = useMrpStore((s) => s.productionBatches);
  const invoices = useMrpStore((s) => s.invoices);
  const maklonPOs = useMrpStore((s) => s.maklonPOs);
  const kerahMansetSettings = useMrpStore((s) => s.kerahMansetSettings);
  const [vendorCode, setVendorCode] = useState("");
  // Saringan tampilan tabel (tidak mengubah isian yang sudah dipilih).
  const [filterWarna, setFilterWarna] = useState("");
  const [filterAduan, setFilterAduan] = useState("");
  const [picks, setPicks] = useState<Record<string, RasioPick>>({});
  // Rasio baru yang diisi langsung di tabel: per baris aduan, pcs per roll untuk tiap size (teks). Tanpa isian = rasio lama.
  const [manual, setManual] = useState<Record<string, Record<string, string>>>({});
  const [parsed, setParsed] = useState<ParsedMrpImport | null>(null);
  const [fileName, setFileName] = useState("");
  const [parseError, setParseError] = useState<string | null>(null);
  const [kontak, setKontak] = useState("");
  const [waktu, setWaktu] = useState("");
  const [catatan, setCatatan] = useState("");
  const [bukti, setBukti] = useState<{ dataUrl: string; fileName: string }[]>([]);
  const [alasan, setAlasan] = useState("");
  const [busy, setBusy] = useState(false);

  const states = useMemo(() => {
    const m = new Map<string, RasioRowState>();
    const rested = new Map<string, number>();
    for (const b of batches) if (b.mrpId === mrpId) rested.set(b.aduanRowId, (rested.get(b.aduanRowId) ?? 0) + b.qtyRoll);
    for (const a of detail?.aduanRows ?? []) m.set(a.id, { id: a.id, kode: a.kode, warna: a.warna, lengan: a.lengan, vendor: a.vendor, qtyRoll: a.qtyRoll, sizes: a.sizes, rested: rested.get(a.id) ?? 0 });
    return m;
  }, [detail, batches, mrpId]);

  // Roll yang sudah Good Receive dan bebas (belum di-resting) per baris aduan -- dasar status "Sudah GR".
  const sudahGrByRow = useMemo(() => availableRollsByAduanRow(detail?.aduanRows ?? [], invoices, batches, mrpId, new Set(), maklonPOs), [detail, invoices, batches, mrpId, maklonPOs]);
  const hasGroup = useMemo(() => rasioHasGroup(detail?.lenganGroups ?? []), [detail]);
  const lenganOptionsOf = (warna: string, lengan: string): string[] => ["PENDEK", "PANJANG"].filter((l) => l !== lengan && hasGroup(warna, l));

  const vendorCodes = useMemo(() => Array.from(new Set(Array.from(states.values()).filter((s) => s.vendor && s.vendor !== "-" && s.qtyRoll > 0).map((s) => s.vendor))), [states]);
  const vendorRows = useMemo(
    () =>
      Array.from(states.values())
        .filter((s) => s.vendor === vendorCode && s.qtyRoll > 0)
        .sort((a, b) => a.warna.localeCompare(b.warna, "id-ID") || a.lengan.localeCompare(b.lengan) || a.kode.localeCompare(b.kode, "id-ID", { numeric: true })),
    [states, vendorCode]
  );
  const vendorName = VENDOR_PRODUKSI[vendorCode]?.name ?? vendorCode;
  const warnaOptions = Array.from(new Set(vendorRows.map((s) => s.warna)));
  const aduanOptions = Array.from(new Set(vendorRows.filter((s) => !filterWarna || s.warna === filterWarna).map((s) => s.kode))).sort((a, b) => a.localeCompare(b, "id-ID", { numeric: true }));
  const shownRows = vendorRows.filter((s) => (!filterWarna || s.warna === filterWarna) && (!filterAduan || s.kode === filterAduan));
  const num = (v: string | undefined) => Number((v ?? "").replace(",", ".")) || 0;
  const pickOf = (id: string): RasioPick => picks[id] ?? { rolls: "", lapangan: "0", lengan: "" };
  const targetLenganOf = (s: { id: string; lengan: string }): string => pickOf(s.id).lengan || s.lengan;
  const selKey = (s: RasioRowState): string => rasioKey({ warna: s.warna, lengan: targetLenganOf(s), kode: s.kode });
  const setPick = (id: string, p: Partial<RasioPick>) => setPicks((cur) => ({ ...cur, [id]: { ...pickOf(id), ...p } }));
  const selected = vendorRows.filter((s) => num(pickOf(s.id).rolls) > 0);
  const curPerRoll = (st: RasioRowState, size: string): number => (st.qtyRoll > 0 ? (st.sizes.find((x) => x.size === size)?.qty ?? 0) / st.qtyRoll : 0);
  const sizesOf = (st: RasioRowState): string[] =>
    Array.from(new Set([...SIZE_ORDER, ...st.sizes.map((x) => x.size)])).sort((a, b) => (SIZE_ORDER.indexOf(a) < 0 ? 99 : SIZE_ORDER.indexOf(a)) - (SIZE_ORDER.indexOf(b) < 0 ? 99 : SIZE_ORDER.indexOf(b)) || a.localeCompare(b));
  const manualValue = (st: RasioRowState, size: string): string => manual[st.id]?.[size] ?? String(Math.round(curPerRoll(st, size) * 100) / 100);
  const setManualSize = (st: RasioRowState, size: string, value: string) =>
    setManual((cur) => ({ ...cur, [st.id]: { ...Object.fromEntries(sizesOf(st).map((z) => [z, String(Math.round(curPerRoll(st, z) * 100) / 100)])), ...(cur[st.id] ?? {}), [size]: value } }));

  // Rasio baru dari file: per kunci (warna, lengan, aduan) dijumlahkan; tiap baris yang dipilih memakai rasio per roll dari kunci itu.
  const { changes, fileErrors, fileView, fileCovered } = useMemo(() => {
    const errs: string[] = [];
    const view: { key: string; label: string; dipilih: number; file: number }[] = [];
    const fileKeys = new Map<string, { label: string; vendor: string; rolls: number; sizes: Map<string, number> }>();
    for (const a of parsed?.aduanRows ?? []) {
      if (!(a.qtyRoll > 0)) continue;
      const k = rasioKey(a);
      const cur = fileKeys.get(k) ?? { label: `${a.kode} · ${a.warna} ${a.lengan}`, vendor: a.vendor, rolls: 0, sizes: new Map<string, number>() };
      cur.rolls += a.qtyRoll;
      for (const s of a.sizes) cur.sizes.set(s.size, (cur.sizes.get(s.size) ?? 0) + s.qty);
      if (cur.vendor !== a.vendor) errs.push(`Aduan ${cur.label} di file punya lebih dari satu vendor.`);
      fileKeys.set(k, cur);
    }
    const chosen = new Map<string, number>();
    for (const s of selected) chosen.set(selKey(s), (chosen.get(selKey(s)) ?? 0) + num(pickOf(s.id).rolls));
    if (parsed) {
      for (const [k, rolls] of chosen) {
        const f = fileKeys.get(k);
        const st = selected.find((s) => selKey(s) === k)!;
        const label = `${st.kode} · ${st.warna} ${targetLenganOf(st)}`;
        // Baris yang tidak ada di file memakai isian rasio di tabel.
        if (f) {
          view.push({ key: k, label, dipilih: rolls, file: f.rolls });
          if (Math.abs(f.rolls - rolls) > EPS_ROLL) errs.push(`Aduan ${label}: dipilih ${rolls.toLocaleString("id-ID", { maximumFractionDigits: 3 })} roll, di file ${f.rolls.toLocaleString("id-ID", { maximumFractionDigits: 3 })} roll. Jumlah roll di file harus sama.`);
          if (f.vendor !== vendorCode) errs.push(`Aduan ${label}: vendor di file (${VENDOR_PRODUKSI[f.vendor]?.name ?? f.vendor}) berbeda dengan vendor yang dipilih (${vendorName}).`);
        }
      }
      for (const [k, f] of fileKeys) {
        if (!chosen.has(k)) {
          view.push({ key: k, label: f.label, dipilih: 0, file: f.rolls });
          errs.push(`Aduan ${f.label} ada di file (${f.rolls.toLocaleString("id-ID", { maximumFractionDigits: 3 })} roll) tetapi belum dipilih di tabel. File hanya boleh berisi aduan yang diubah.`);
        }
      }
    }
    const out: RasioRowChange[] = [];
    const covered = new Set<string>();
    for (const s of selected) {
      const f = parsed ? fileKeys.get(selKey(s)) : undefined;
      const pindah = pickOf(s.id).lengan;
      const lenganField = pindah && pindah !== s.lengan ? { lengan: pindah } : {};
      if (f && f.rolls > 0) {
        covered.add(s.id);
        out.push({ aduanRowId: s.id, rolls: num(pickOf(s.id).rolls), lapangan: num(pickOf(s.id).lapangan), sizes: Array.from(f.sizes, ([size, qty]) => ({ size, perRoll: qty / f.rolls })), ...lenganField });
        continue;
      }
      // Tanpa file: rasio dari isian tabel (default = rasio lama, jadi hanya ganti lengan pun bisa).
      const sizes = sizesOf(s)
        .map((size) => ({ size, perRoll: manual[s.id] ? num(manual[s.id][size]) : curPerRoll(s, size) }))
        .filter((z) => z.perRoll > 0);
      const beda = sizesOf(s).some((size) => Math.abs((manual[s.id] ? num(manual[s.id][size]) : curPerRoll(s, size)) - curPerRoll(s, size)) > 0.0005);
      if (!beda && !pindah) {
        errs.push(`Aduan ${s.kode} · ${s.warna} ${s.lengan}: belum ada yang berubah. Ubah angka rasio, pilih lengan baru, atau unggah file.`);
        continue;
      }
      out.push({ aduanRowId: s.id, rolls: num(pickOf(s.id).rolls), lapangan: num(pickOf(s.id).lapangan), sizes, ...lenganField });
    }
    return { changes: out, fileErrors: errs, fileView: view, fileCovered: covered };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parsed, picks, manual, vendorRows, vendorCode]);

  const payload: RasioPayload | null = changes.length > 0 ? { jenis: "UBAH_RASIO", rows: changes, konfirmasi: { vendor: vendorCode, kontak, waktu, catatan: catatan.trim() || undefined } } : null;
  const errors = [...fileErrors, ...(payload ? validateRasio(payload, states, hasGroup) : [])];
  const ringkasan = payload && errors.length === 0 ? summarizeRasio(payload, states) : [];

  async function handleFile(file: File) {
    setParseError(null);
    setParsed(null);
    setFileName(file.name);
    try {
      setParsed(await parseMrpImportFile(file, kerahMansetSettings));
    } catch (e) {
      setParseError(e instanceof Error ? e.message : "Gagal membaca file.");
    }
  }

  async function copyMessage() {
    const rows = selected.map((st) => {
      const f = changes.find((c) => c.aduanRowId === st.id);
      const change: RasioRowChange = f ?? { aduanRowId: st.id, rolls: num(pickOf(st.id).rolls), lapangan: num(pickOf(st.id).lapangan), sizes: st.sizes.map((s) => ({ size: s.size, perRoll: st.qtyRoll > 0 ? s.qty / st.qtyRoll : 0 })), ...(pickOf(st.id).lengan ? { lengan: pickOf(st.id).lengan } : {}) };
      return { st, change };
    });
    const text = rasioVendorMessage(mrpId, vendorName, rows);
    try {
      await navigator.clipboard.writeText(text);
      void alertDialog({ title: "Pesan disalin", message: "Tempel ke WhatsApp vendor. Isi kolom konfirmasi setelah vendor membalas." });
    } catch {
      void alertDialog({ title: "Pesan untuk vendor", message: text });
    }
  }

  async function submit() {
    if (!payload) return;
    if (!alasan.trim()) return void alertDialog({ title: "Alasan wajib", message: "Isi alasan perubahan dulu." });
    const ok = await confirmDialog({ title: "Ajukan ke SCM02?", message: "Setelah diajukan, perubahan menunggu persetujuan SCM02 dan baru ditulis ke data saat disetujui.", details: summarizeRasio(payload, states), detailsTitle: "Yang diajukan", confirmLabel: "Ajukan" });
    if (!ok) return;
    setBusy(true);
    try {
      const { id } = await sendChange(mrpId, payload, alasan, [{ kind: "KONFIRMASI", items: bukti }]);
      await refresh({ full: true });
      void alertDialog({ title: "Diajukan", message: `${id} menunggu persetujuan SCM02.` });
      setPicks({});
      setManual({});
      setParsed(null);
      setFileName("");
      onSubmitted();
    } catch (e) {
      void alertDialog({ title: "Gagal mengajukan", message: e instanceof Error ? e.message : String(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  const fmt = (n: number) => n.toLocaleString("id-ID", { maximumFractionDigits: 3 });
  const perRollText = (st: RasioRowState) => st.sizes.filter((s) => s.qty > 0).map((s) => `${s.size} ${st.qtyRoll > 0 ? Math.round(s.qty / st.qtyRoll) : 0}`).join(", ") || "—";

  return (
    <div className="flex flex-col gap-3 font-sans text-xs text-[#31414F]">
      <div className="rounded-md bg-[#F7F9FB] px-3.5 py-2.5 leading-[1.55]">
        Langkah: <span className="font-semibold">1)</span> pilih vendor, <span className="font-semibold">2)</span> isi jumlah roll yang rasionya diubah di tabel (hanya roll yang belum di-resting), <span className="font-semibold">3)</span> isi <span className="font-semibold">rasio baru per roll</span> langsung di bawah baris yang dipilih (dan lengan barunya kalau pindah lengan). Untuk perubahan yang banyak, boleh unggah file Excel template Import MRP berisi hasil perubahan untuk roll itu saja; baris yang ada di file memakai isi file, dan jumlah rollnya wajib sama dengan yang dipilih. Roll yang menurut vendor sudah di-resting di lapangan tetapi belum tercatat di ERP diisi di kolom &quot;Sudah di lapangan&quot;.
      </div>

      <label className="flex max-w-[420px] flex-col gap-1">
        <span className="font-semibold text-text-primary">1. Vendor</span>
        <select
          value={vendorCode}
          disabled={blocked}
          onChange={(e) => {
            setVendorCode(e.target.value);
            setFilterWarna("");
            setFilterAduan("");
            setPicks({});
            setManual({});
            setParsed(null);
            setFileName("");
          }}
          className="rounded-md border border-[#DDE4EB] px-2.5 py-1.5"
        >
          <option value="">— pilih vendor —</option>
          {vendorCodes.map((c) => (
            <option key={c} value={c}>
              {VENDOR_PRODUKSI[c]?.name ?? c}
            </option>
          ))}
        </select>
      </label>

      {vendorCode && (
        <>
          <div className="font-semibold text-text-primary">2. Roll yang diubah — {vendorName}</div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={filterWarna}
              onChange={(e) => {
                setFilterWarna(e.target.value);
                setFilterAduan("");
              }}
              className="rounded-md border border-[#DDE4EB] px-2.5 py-1.5"
            >
              <option value="">Semua warna</option>
              {warnaOptions.map((w) => (
                <option key={w} value={w}>
                  {w}
                </option>
              ))}
            </select>
            <select value={filterAduan} onChange={(e) => setFilterAduan(e.target.value)} className="rounded-md border border-[#DDE4EB] px-2.5 py-1.5">
              <option value="">Semua aduan</option>
              {aduanOptions.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
            {(filterWarna || filterAduan) && (
              <Button
                size="sm"
                variant="muted"
                onClick={() => {
                  setFilterWarna("");
                  setFilterAduan("");
                }}
              >
                Hapus saringan
              </Button>
            )}
            <span className="text-text-muted">
              {shownRows.length} dari {vendorRows.length} baris
              {selected.length > 0 && ` · ${selected.length} baris dipilih (${selected.filter((x) => !shownRows.includes(x)).length} tersembunyi oleh saringan)`}
            </span>
          </div>
          <div className="overflow-x-auto rounded-md border border-border-subtle">
            <table className="w-full min-w-[1100px] border-collapse">
              <thead>
                <tr className="bg-[#F7F9FB] text-left text-[10.5px] font-medium uppercase tracking-wider text-text-muted">
                  <th className="px-3 py-2">Warna</th>
                  <th className="px-3 py-2">Lengan</th>
                  <th className="px-3 py-2">Aduan</th>
                  <th className="px-3 py-2">Rasio sekarang (per roll)</th>
                  <th className="px-3 py-2" title="Resting = sudah di-resting. Sudah GR = sudah Good Receive, belum di-resting. Belum GR = belum diterima vendor. Angka GR dihitung per warna (roll dipakai bersama semua aduan warna itu), jadi untuk warna yang punya beberapa aduan angkanya perkiraan.">Status roll</th>
                  <th className="px-3 py-2 text-right">Total roll</th>
                  <th className="px-3 py-2 text-right">Sudah resting</th>
                  <th className="px-3 py-2 text-right">Belum resting</th>
                  <th className="px-3 py-2 text-right">Roll diubah</th>
                  <th className="px-3 py-2">Lengan baru</th>
                  <th className="px-3 py-2 text-right">Sudah di lapangan</th>
                </tr>
              </thead>
              <tbody>
                {shownRows.map((s) => {
                  const p = pickOf(s.id);
                  const avail = rollsAvailableForRasio(s, num(p.lapangan));
                  const over = num(p.rolls) > avail + EPS_ROLL;
                  return (
                    <Fragment key={s.id}>
                    <tr className="border-t border-[#F1F4F7]">
                      <td className="px-3 py-2 font-semibold">{s.warna}</td>
                      <td className="px-3 py-2">{s.lengan}</td>
                      <td className="px-3 py-2 font-mono">{s.kode}</td>
                      <td className="px-3 py-2 font-mono text-[11px]">{perRollText(s)}</td>
                      <td className="px-3 py-2">
                        <div className="flex flex-wrap gap-1">
                          {rollStatusParts(s.qtyRoll, s.rested, sudahGrByRow[s.id] ?? 0).map((part) => (
                            <StatusPill key={part.label} tone={part.tone}>
                              {part.label} {fmt(part.n)}
                            </StatusPill>
                          ))}
                        </div>
                      </td>
                      <td className="px-3 py-2 text-right font-mono">{fmt(s.qtyRoll)}</td>
                      <td className="px-3 py-2 text-right font-mono">{fmt(s.rested)}</td>
                      <td className="px-3 py-2 text-right font-mono font-semibold">{fmt(avail)}</td>
                      <td className="px-3 py-2 text-right">
                        <input
                          value={p.rolls}
                          onChange={(e) => setPick(s.id, { rolls: e.target.value })}
                          inputMode="decimal"
                          disabled={blocked || avail <= 0}
                          placeholder="0"
                          className={"input w-[64px] text-right text-[11.5px] " + (over ? "border-danger text-danger-fg" : "")}
                        />
                      </td>
                      <td className="px-3 py-2">
                        <select
                          value={p.lengan}
                          onChange={(e) => setPick(s.id, { lengan: e.target.value })}
                          disabled={blocked || avail <= 0}
                          title={lenganOptionsOf(s.warna, s.lengan).length === 0 ? `${s.warna} belum punya lengan lain di MRP ini` : undefined}
                          className="rounded-md border border-[#DDE4EB] px-1.5 py-1 text-[11.5px]"
                        >
                          <option value="">Tetap {s.lengan}</option>
                          {lenganOptionsOf(s.warna, s.lengan).map((l) => (
                            <option key={l} value={l}>
                              Pindah ke {l}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="px-3 py-2 text-right">
                        <input value={p.lapangan} onChange={(e) => setPick(s.id, { lapangan: e.target.value })} inputMode="decimal" disabled={blocked} className="input w-[64px] text-right text-[11.5px]" />
                      </td>
                    </tr>
                    {num(p.rolls) > 0 && (
                      <tr className="bg-[#F7FAFD]">
                        <td colSpan={11} className="px-3 py-2">
                          {fileCovered.has(s.id) ? (
                            <span className="text-text-muted">Baris ini memakai rasio dari file yang diunggah.</span>
                          ) : (
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                              <span className="font-semibold text-text-primary">
                                Rasio baru per roll ({fmt(num(p.rolls))} roll{p.lengan ? `, pindah ke ${p.lengan}` : ""}):
                              </span>
                              {sizesOf(s).map((size) => (
                                <label key={size} className="flex items-center gap-1">
                                  <span className="font-mono text-[11px] text-text-muted">{size}</span>
                                  <input value={manualValue(s, size)} onChange={(e) => setManualSize(s, size, e.target.value)} inputMode="decimal" disabled={blocked} className="input w-[56px] text-right text-[11.5px]" />
                                </label>
                              ))}
                              <span className="text-text-muted">
                                Total per roll {fmt(sizesOf(s).reduce((sum, size) => sum + num(manualValue(s, size)), 0))} pcs (sebelumnya {fmt(sizesOf(s).reduce((sum, size) => sum + curPerRoll(s, size), 0))}); untuk {fmt(num(p.rolls))} roll ={" "}
                                {fmt(Math.round(sizesOf(s).reduce((sum, size) => sum + num(manualValue(s, size)), 0) * num(p.rolls)))} pcs
                              </span>
                            </div>
                          )}
                        </td>
                      </tr>
                    )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>

          {selected.length > 0 && (
            <div className="flex flex-col gap-2">
              <div className="font-semibold text-text-primary">Opsional: unggah file hasil perubahan</div>
              <FileDropZone accept=".xlsx" disabled={blocked} onFiles={(fs) => void handleFile(fs[0])} title="Tarik file .xlsx ke sini atau klik untuk memilih" hint="Template Import MRP berisi hasil perubahan" fileLabel={fileName || undefined} compact />
              <span className="text-text-muted">Total dipilih: {fmt(selected.reduce((s, r) => s + num(pickOf(r.id).rolls), 0))} roll</span>
              {parseError && <div className="rounded-md border border-[#EFC9C4] bg-danger-bg px-3.5 py-2.5 text-danger-fg">{parseError}</div>}
              {parsed && fileView.length > 0 && (
                <div className="overflow-x-auto rounded-md border border-border-subtle">
                  <table className="w-full border-collapse">
                    <thead>
                      <tr className="bg-[#F7F9FB] text-left text-[10.5px] font-medium uppercase tracking-wider text-text-muted">
                        <th className="px-3 py-2">Aduan</th>
                        <th className="px-3 py-2 text-right">Roll dipilih</th>
                        <th className="px-3 py-2 text-right">Roll di file</th>
                        <th className="px-3 py-2">Cocok</th>
                      </tr>
                    </thead>
                    <tbody>
                      {fileView.map((v) => (
                        <tr key={v.key} className="border-t border-[#F1F4F7]">
                          <td className="px-3 py-2">{v.label}</td>
                          <td className="px-3 py-2 text-right font-mono">{fmt(v.dipilih)}</td>
                          <td className="px-3 py-2 text-right font-mono">{fmt(v.file)}</td>
                          <td className="px-3 py-2">{Math.abs(v.dipilih - v.file) <= EPS_ROLL ? <StatusPill tone="success">Ya</StatusPill> : <StatusPill tone="danger">Tidak</StatusPill>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {payload && errors.length === 0 && (
            <>
              <div className="rounded-md border border-border-subtle p-3">
                <div className="font-semibold text-text-primary">Yang akan berubah</div>
                <ul className="mt-1 list-disc space-y-0.5 pl-5">
                  {ringkasan.slice(0, -1).map((l, i) => (
                    <li key={i}>{l}</li>
                  ))}
                </ul>
              </div>
              <div className="flex flex-col gap-2 rounded-md border border-border-subtle p-3">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-text-primary">4. Konfirmasi vendor {vendorName}</span>
                  <Button size="xs" variant="accent" onClick={() => void copyMessage()}>
                    Salin pesan untuk vendor
                  </Button>
                </div>
                <div className="grid grid-cols-2 gap-2 max-md:grid-cols-1">
                  <label className="flex flex-col gap-1">
                    Nama kontak vendor yang mengonfirmasi <span className="text-danger-fg">*</span>
                    <input value={kontak} onChange={(e) => setKontak(e.target.value)} className="input text-[11.5px]" />
                  </label>
                  <label className="flex flex-col gap-1">
                    Waktu konfirmasi <span className="text-danger-fg">*</span>
                    <input type="datetime-local" value={waktu} onChange={(e) => setWaktu(e.target.value)} className="input text-[11.5px]" />
                  </label>
                </div>
                <label className="flex flex-col gap-1">
                  Catatan konfirmasi
                  <input value={catatan} onChange={(e) => setCatatan(e.target.value)} className="input text-[11.5px]" placeholder="Mis. vendor menyatakan 3 roll sudah di-resting dan sudah dimasukkan ke kolom lapangan" />
                </label>
                <FilePicker label="Bukti konfirmasi (tangkapan layar chat)" files={bukti} onChange={setBukti} />
              </div>
              <label className="flex flex-col gap-1">
                Alasan perubahan <span className="text-danger-fg">*</span>
                <textarea value={alasan} onChange={(e) => setAlasan(e.target.value)} rows={2} className="input text-[11.5px]" />
              </label>
            </>
          )}
          {errors.length > 0 && (
            <ul className="list-disc space-y-0.5 rounded-md border border-[#EFC9C4] bg-danger-bg py-2 pl-7 pr-3 text-danger-fg">
              {errors.map((e, i) => (
                <li key={i}>{e}</li>
              ))}
            </ul>
          )}
          {selected.length > 0 && (
            <div>
              <Button variant="primary" size="md" disabled={busy || blocked || errors.length > 0 || !payload} onClick={() => void submit()}>
                {busy ? "Mengajukan…" : "Ajukan ke SCM02"}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
