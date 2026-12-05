"use client";

import { useState } from "react";
import { X } from "lucide-react";
import { alertDialog } from "@/components/ui/confirm-dialog";
import { NumberInput } from "@/components/mrp/number-input";
import { addAdjustmentImageAction, confirmAdjustmentVideoAction, createAdjustmentVideoUploadAction } from "@/lib/mrp/actions";
import { ADJUSTMENT_IMAGE_MAX_ENCODED, ADJUSTMENT_MAX_IMAGES, ADJUSTMENT_MAX_VIDEOS, ADJUSTMENT_MAX_VIDEO_BYTES, ADJUSTMENT_VIDEO_TYPES } from "@/lib/mrp/adjustmentMedia";
import { readImageCompressed } from "@/lib/mrp/clientFiles";
import { useMrpStore } from "@/lib/mrp/store";
import type { VendorInvoiceAdjustment, VendorInvoiceAdjustmentKind } from "@/lib/mrp/types";
import { vendorInvoiceParts } from "@/lib/mrp/vendorInvoiceParts";

type Picked = { images: { dataUrl: string; fileName: string }[]; videos: File[] };
const EMPTY: Picked = { images: [], videos: [] };
const ACCEPT = ["image/*", ...ADJUSTMENT_VIDEO_TYPES].join(",");

/** Unggah langsung ke Storage lewat URL bertanda tangan (XHR supaya ada persen). */
function putWithProgress(url: string, file: File, onPercent: (p: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("content-type", file.type);
    xhr.upload.onprogress = (e) => e.lengthComputable && onPercent(Math.round((e.loaded / e.total) * 100));
    xhr.onload = () => (xhr.status < 300 ? resolve() : reject(new Error(`Unggah ditolak penyimpanan (${xhr.status}).`)));
    xhr.onerror = () => reject(new Error("Koneksi terputus saat mengunggah."));
    xhr.send(file);
  });
}

/** Tambahkan file pilihan ke daftar, dengan batas jumlah (dikurangi yang sudah tersimpan). Gambar dikompresi di sini. */
async function pickFiles(current: Picked, list: FileList, saved: { images: number; videos: number }): Promise<{ next: Picked; problems: string[] }> {
  const next: Picked = { images: [...current.images], videos: [...current.videos] };
  const problems: string[] = [];
  for (const file of Array.from(list)) {
    if (file.type.startsWith("video/")) {
      if (!ADJUSTMENT_VIDEO_TYPES.includes(file.type)) problems.push(`${file.name}: format video harus MP4, MOV, WEBM, atau 3GP.`);
      else if (file.size > ADJUSTMENT_MAX_VIDEO_BYTES) problems.push(`${file.name}: video lebih dari ${ADJUSTMENT_MAX_VIDEO_BYTES / 1024 / 1024} MB.`);
      else if (saved.videos + next.videos.length >= ADJUSTMENT_MAX_VIDEOS) problems.push(`Video maksimal ${ADJUSTMENT_MAX_VIDEOS}.`);
      else next.videos.push(file);
    } else if (saved.images + next.images.length >= ADJUSTMENT_MAX_IMAGES) {
      problems.push(`Gambar maksimal ${ADJUSTMENT_MAX_IMAGES}.`);
    } else {
      const res = await readImageCompressed(file, ADJUSTMENT_IMAGE_MAX_ENCODED);
      if ("error" in res) problems.push(res.error);
      else next.images.push(res);
    }
  }
  return { next, problems: Array.from(new Set(problems)) };
}

/** Unggah satu per satu. Mengembalikan daftar kegagalan (file lain tetap diteruskan). */
async function uploadEvidence(adjustmentId: string, picked: Picked, onStatus: (s: string) => void): Promise<string[]> {
  const failed: string[] = [];
  const fail = (name: string, err: unknown) => failed.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  for (const [i, image] of picked.images.entries()) {
    onStatus(`Mengunggah gambar ${i + 1}/${picked.images.length}…`);
    try {
      const res = await addAdjustmentImageAction(adjustmentId, image);
      if (!res.ok) throw new Error(res.error);
    } catch (err) {
      fail(image.fileName, err);
    }
  }
  for (const [i, video] of picked.videos.entries()) {
    const head = `Mengunggah video ${i + 1}/${picked.videos.length}`;
    onStatus(head + "…");
    try {
      const slot = await createAdjustmentVideoUploadAction(adjustmentId, { fileName: video.name, mime: video.type, size: video.size });
      if (!slot.ok) throw new Error(slot.error);
      await putWithProgress(slot.data.signedUrl, video, (p) => onStatus(`${head} ${p}%…`));
      const done = await confirmAdjustmentVideoAction(adjustmentId, slot.data.path, video.name);
      if (!done.ok) throw new Error(done.error);
    } catch (err) {
      fail(video.name, err);
    }
  }
  return failed;
}

/** Form "+ Tambah item" denda / reward / temuan reject beserta bukti gambar dan video. Isian disimpan di komponen ini. */
export function AdjustmentForm({ invoiceId }: { invoiceId: string }) {
  const addVendorInvoiceAdjustment = useMrpStore((s) => s.addVendorInvoiceAdjustment);
  const refresh = useMrpStore((s) => s.refresh);
  const invoice = useMrpStore((s) => s.vendorInvoices.find((i) => i.id === invoiceId));
  const parts = invoice ? vendorInvoiceParts(invoice) : [];
  const [mrpId, setMrpId] = useState("");
  const [kind, setKind] = useState<VendorInvoiceAdjustmentKind>("TIDAK_ADA");
  const [label, setLabel] = useState("");
  const [amount, setAmount] = useState(0);
  const [picked, setPicked] = useState<Picked>(EMPTY);
  const [status, setStatus] = useState("");
  const busy = status !== "";
  const amountRequired = kind === "DENDA" || kind === "REWARD";
  // Invoice berisi beberapa MRP dibayar per MRP: potongan / tambahan harus tahu MRP yang menanggung.
  const needsMrp = parts.length > 1 && kind !== "TIDAK_ADA";

  async function onPick(list: FileList) {
    setStatus("Menyiapkan file…");
    const { next, problems } = await pickFiles(picked, list, { images: 0, videos: 0 });
    setPicked(next);
    setStatus("");
    if (problems.length) void alertDialog({ title: "Sebagian file tidak dipakai", message: problems.join("\n"), tone: "danger" });
  }

  async function submit() {
    if (!label.trim()) return void alertDialog({ title: "Label belum diisi", message: "Isi label dulu.", tone: "danger" });
    if (amountRequired && !(amount > 0)) return void alertDialog({ title: "Nominal belum diisi", message: "Denda dan Reward wajib punya nominal.", tone: "danger" });
    if (needsMrp && !mrpId) return void alertDialog({ title: "MRP belum dipilih", message: "Invoice ini berisi lebih dari satu MRP. Pilih MRP yang menanggung.", tone: "danger" });
    setStatus("Menyimpan…");
    try {
      const id = await addVendorInvoiceAdjustment(invoiceId, { kind, label: label.trim(), amount: kind === "TIDAK_ADA" ? 0 : amount, mrpId: needsMrp ? mrpId : undefined });
      const failed = await uploadEvidence(id, picked, setStatus);
      setLabel("");
      setAmount(0);
      setMrpId("");
      setPicked(EMPTY);
      if (picked.images.length + picked.videos.length > 0) await refresh();
      if (failed.length) {
        void alertDialog({ title: "Item tersimpan, sebagian bukti gagal", message: failed.join("\n") + "\nUnggah ulang lewat tombol \"+ Bukti\" pada item itu.", tone: "danger" });
      }
    } catch (err) {
      void alertDialog({ title: "Gagal menyimpan", message: "Coba lagi. " + (err instanceof Error ? err.message : String(err)), tone: "danger" });
    } finally {
      setStatus("");
    }
  }

  const chip = (text: string, remove: () => void, key: string) => (
    <span key={key} className="inline-flex max-w-[220px] items-center gap-1 rounded border border-[#CBD5DF] bg-[#F2F5F8] px-1.5 py-0.5 font-sans text-[10.5px] text-[#31414F]">
      <span className="truncate">{text}</span>
      <button type="button" disabled={busy} onClick={remove} aria-label={`Batalkan ${text}`}>
        <X size={12} />
      </button>
    </span>
  );

  return (
    <div className="mt-3 border-t border-[#F1F4F7] pt-3">
      <div className={needsMrp ? "grid grid-cols-5 gap-2" : "grid grid-cols-4 gap-2"}>
        <div>
          <div className="font-sans text-[10px] text-text-muted">Jenis</div>
          <select value={kind} onChange={(e) => setKind(e.target.value as VendorInvoiceAdjustmentKind)} className="input mt-0.5">
            <option value="DENDA">Denda</option>
            <option value="TEMUAN_REJECT">Temuan Reject</option>
            <option value="REWARD">Reward</option>
            <option value="TIDAK_ADA">Tidak ada (tepat waktu)</option>
          </select>
        </div>
        {needsMrp && (
          <div>
            <div className="font-sans text-[10px] text-text-muted">MRP yang menanggung</div>
            <select value={mrpId} onChange={(e) => setMrpId(e.target.value)} className="input mt-0.5">
              <option value="">— pilih MRP —</option>
              {parts.map((p) => (
                <option key={p.mrpId} value={p.mrpId} disabled={p.paid}>
                  {p.mrpId}
                  {p.paid ? " (sudah dibayar)" : ""}
                </option>
              ))}
            </select>
          </div>
        )}
        <div>
          <div className="font-sans text-[10px] text-text-muted">Label</div>
          <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder={kind === "TEMUAN_REJECT" ? "Contoh: Jahitan lepas 20 pcs" : "Contoh: Keterlambatan 3 hari"} className="input mt-0.5" />
        </div>
        <div>
          <div className="font-sans text-[10px] text-text-muted">Nominal (Rp){kind === "TEMUAN_REJECT" ? " — boleh kosong" : ""}</div>
          {kind === "TIDAK_ADA" ? (
            <div className="input mt-0.5 flex items-center text-text-muted">— (tidak ada nominal)</div>
          ) : (
            <NumberInput value={amount} onChange={setAmount} currency startEmptyIfZero className="input mt-0.5" />
          )}
        </div>
        <div className="flex items-end">
          <button onClick={() => void submit()} disabled={busy} className="rounded-md border border-dashed border-[#CBD5DF] px-2.5 py-[7px] font-sans text-[11px] font-semibold text-text-muted disabled:cursor-not-allowed disabled:opacity-50">
            {busy ? status : "+ Tambah item"}
          </button>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <label className="cursor-pointer rounded-md border border-[#CBD5DF] px-2.5 py-[5px] font-sans text-[11px] font-semibold text-[#31414F]">
          Lampirkan gambar / video
          <input
            type="file"
            multiple
            accept={ACCEPT}
            disabled={busy}
            className="hidden"
            onChange={(e) => {
              if (e.target.files?.length) void onPick(e.target.files);
              e.target.value = "";
            }}
          />
        </label>
        {picked.images.map((f, i) => chip(f.fileName, () => setPicked((p) => ({ ...p, images: p.images.filter((_, j) => j !== i) })), `i${i}`))}
        {picked.videos.map((f, i) => chip(`${f.name} (${(f.size / 1024 / 1024).toFixed(1)} MB)`, () => setPicked((p) => ({ ...p, videos: p.videos.filter((_, j) => j !== i) })), `v${i}`))}
        <span className="font-sans text-[10.5px] text-text-muted">
          Maks {ADJUSTMENT_MAX_IMAGES} gambar dan {ADJUSTMENT_MAX_VIDEOS} video ({ADJUSTMENT_MAX_VIDEO_BYTES / 1024 / 1024} MB per video).
        </span>
      </div>
    </div>
  );
}

/** Susulan bukti untuk item yang sudah tersimpan (mis. unggahan sebelumnya gagal). */
export function AddEvidenceButton({ adjustment }: { adjustment: VendorInvoiceAdjustment }) {
  const refresh = useMrpStore((s) => s.refresh);
  const [status, setStatus] = useState("");
  const saved = { images: adjustment.imageCount ?? 0, videos: adjustment.videoCount ?? 0 };
  if (saved.images >= ADJUSTMENT_MAX_IMAGES && saved.videos >= ADJUSTMENT_MAX_VIDEOS) return null;

  async function onPick(list: FileList) {
    setStatus("Menyiapkan…");
    try {
      const { next, problems } = await pickFiles(EMPTY, list, saved);
      const failed = await uploadEvidence(adjustment.id, next, setStatus);
      if (next.images.length + next.videos.length > 0) await refresh();
      const all = [...problems, ...failed];
      if (all.length) void alertDialog({ title: "Sebagian bukti tidak terunggah", message: all.join("\n"), tone: "danger" });
    } finally {
      setStatus("");
    }
  }

  return (
    <label className="cursor-pointer font-sans text-[11px] font-semibold text-action-primary underline">
      {status || "+ Bukti"}
      <input
        type="file"
        multiple
        accept={ACCEPT}
        disabled={status !== ""}
        className="hidden"
        onChange={(e) => {
          if (e.target.files?.length) void onPick(e.target.files);
          e.target.value = "";
        }}
      />
    </label>
  );
}
