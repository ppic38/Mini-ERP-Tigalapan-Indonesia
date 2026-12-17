"use client";

import { getAttachmentFilesAction } from "./actions";
import { buildZip, type ZipEntry } from "./zipStore";

/** Satu invoice yang bukti bayarnya akan diunduh. */
export type BuktiTarget = { id: string; mrpId: string; supplier: string; vendor: string; noInvoice: string };

export type BuktiProgress = { done: number; total: number; files: number };
export type BuktiResult = { blob: Blob | null; files: number; invoices: number; failed: { noInvoice: string; error: string }[]; empty: string[]; cancelled: boolean };

/** Buang karakter yang tidak boleh ada di nama file/folder Windows, dan batasi panjangnya. */
export function safeName(s: string, fallback = "tanpa-nama"): string {
  const cleaned = s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "").slice(0, 80);
  return cleaned || fallback;
}

function decodeDataUrl(dataUrl: string): { bytes: Uint8Array; mime: string } | null {
  const comma = dataUrl.indexOf(",");
  if (!dataUrl.startsWith("data:") || comma < 0) return null;
  const head = dataUrl.slice(5, comma);
  const mime = head.split(";")[0] || "application/octet-stream";
  const body = dataUrl.slice(comma + 1);
  if (!head.includes(";base64")) return { bytes: new TextEncoder().encode(decodeURIComponent(body)), mime };
  const bin = atob(body);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { bytes, mime };
}

const EXT_BY_MIME: Record<string, string> = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };

function extOf(fileName: string | undefined, mime: string): string {
  const fromName = fileName && /\.([A-Za-z0-9]{2,5})$/.exec(fileName)?.[1];
  return (fromName ?? EXT_BY_MIME[mime] ?? "bin").toLowerCase();
}

/** Ambil bukti bayar semua invoice (beberapa sekaligus, bukan satu per satu) lalu susun ZIP: MRP / Supplier / Vendor Produksi / No Invoice / bukti-N.ext. */
export async function downloadBuktiBayarZip(targets: BuktiTarget[], onProgress: (p: BuktiProgress) => void, shouldCancel: () => boolean): Promise<BuktiResult> {
  const entries: ZipEntry[] = [];
  const failed: BuktiResult["failed"] = [];
  const empty: string[] = [];
  const usedFolders = new Map<string, string>(); // path folder -> id invoice pemiliknya
  let done = 0;
  let next = 0;
  const CONCURRENCY = 3;

  const folderOf = (t: BuktiTarget): string => {
    const base = [safeName(t.mrpId), safeName(t.supplier), safeName(t.vendor), safeName(t.noInvoice, t.id)].join("/");
    const owner = usedFolders.get(base);
    const path = owner && owner !== t.id ? `${base} (${safeName(t.id)})` : base;
    usedFolders.set(path, t.id);
    return path;
  };

  async function worker() {
    while (!shouldCancel()) {
      const t = targets[next++];
      if (!t) return;
      try {
        const res = await getAttachmentFilesAction("INVOICE_PAYMENT_PROOF", t.id);
        if (!res.ok) throw new Error(res.error);
        if (res.data.length === 0) empty.push(t.noInvoice);
        const folder = folderOf(t);
        res.data.forEach((f, i) => {
          const decoded = decodeDataUrl(f.dataUrl);
          if (!decoded) return;
          entries.push({ path: `${folder}/bukti-${i + 1}.${extOf(f.fileName, decoded.mime)}`, data: decoded.bytes });
        });
      } catch (e) {
        failed.push({ noInvoice: t.noInvoice, error: e instanceof Error ? e.message : String(e) });
      }
      done++;
      onProgress({ done, total: targets.length, files: entries.length });
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, () => worker()));

  if (shouldCancel()) return { blob: null, files: entries.length, invoices: done, failed, empty, cancelled: true };
  entries.sort((a, b) => a.path.localeCompare(b.path, "id-ID", { numeric: true }));
  return { blob: entries.length > 0 ? buildZip(entries) : null, files: entries.length, invoices: done, failed, empty, cancelled: false };
}
