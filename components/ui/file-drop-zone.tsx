"use client";

import { useRef, useState } from "react";
import { Upload } from "lucide-react";

/** Kotak unggah file: klik untuk memilih, atau tarik file dari komputer lalu lepas di kotak ini (owner 2026-12-10).
 *  `accept` = daftar ekstensi dipisah koma (mis. ".xlsx" atau ".pdf,.jpg,.jpeg,.png"); file lain ditolak dengan pesan. */
export function FileDropZone({
  accept,
  multiple,
  disabled,
  onFiles,
  title,
  hint,
  fileLabel,
  compact,
}: {
  accept: string;
  multiple?: boolean;
  disabled?: boolean;
  onFiles: (files: File[]) => void;
  title: string;
  hint?: string;
  /** Nama file yang sedang dipakai (tampil di bawah judul). */
  fileLabel?: string;
  compact?: boolean;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const exts = accept.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);

  function take(list: FileList | null) {
    if (!list || disabled) return;
    const files = Array.from(list);
    const ok = files.filter((f) => exts.length === 0 || exts.some((e) => f.name.toLowerCase().endsWith(e)));
    const bad = files.filter((f) => !ok.includes(f));
    setError(bad.length > 0 ? `File ${bad.map((f) => f.name).join(", ")} tidak didukung. Gunakan ${exts.join(", ")}.` : null);
    const picked = multiple ? ok : ok.slice(0, 1);
    if (picked.length > 0) onFiles(picked);
  }

  return (
    <div className="flex flex-col gap-1">
      <div
        role="button"
        tabIndex={disabled ? -1 : 0}
        aria-disabled={disabled}
        onClick={() => !disabled && ref.current?.click()}
        onKeyDown={(e) => {
          if (!disabled && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            ref.current?.click();
          }
        }}
        onDragOver={(e) => {
          e.preventDefault();
          if (!disabled) setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          take(e.dataTransfer.files);
        }}
        className={
          "flex flex-col items-center justify-center gap-1 rounded-md border border-dashed text-center font-sans transition-colors " +
          (compact ? "px-4 py-3 " : "px-6 py-6 ") +
          (disabled ? "cursor-not-allowed border-[#DDE4EB] bg-[#F7F9FB] opacity-60" : over ? "cursor-copy border-accent-blue bg-info-bg" : "cursor-pointer border-[#CBD5DF] bg-[#F7F9FB] hover:border-accent-blue")
        }
      >
        <Upload className="h-4 w-4 text-text-muted" />
        <div className="text-[12px] font-semibold text-text-primary">{title}</div>
        <div className="text-[11px] text-text-muted">{hint ?? `Tarik file ke sini atau klik untuk memilih (${exts.join(", ")})`}</div>
        {fileLabel && <div className="mt-0.5 font-mono text-[11px] text-[#31414F]">{fileLabel}</div>}
        <input
          ref={ref}
          type="file"
          accept={accept}
          multiple={multiple}
          className="hidden"
          onChange={(e) => {
            take(e.target.files);
            e.target.value = "";
          }}
        />
      </div>
      {error && <div className="font-sans text-[11px] font-medium text-danger-fg">{error}</div>}
    </div>
  );
}
