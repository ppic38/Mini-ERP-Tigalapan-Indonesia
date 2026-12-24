import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";

// Kunci untuk API baca (/api/v1/...). Env `API_BACA_KEYS` berisi satu pasangan "nama:kunci" per penerima, dipisah koma, supaya kunci satu
// penerima bisa dicabut tanpa mengganggu yang lain. Kunci minimal 32 karakter. Env kosong = API mati.

const MIN_PANJANG = 32;

function daftarKunci(): { nama: string; kunci: string }[] {
  return (process.env.API_BACA_KEYS ?? "")
    .split(",")
    .map((pasangan) => {
      const i = pasangan.indexOf(":");
      return { nama: pasangan.slice(0, i).trim(), kunci: pasangan.slice(i + 1).trim(), i };
    })
    .filter((x) => x.i > 0 && x.nama && x.kunci.length >= MIN_PANJANG);
}

const sidik = (s: string) => createHash("sha256").update(s).digest();

/** Nama penerima kalau kunci di header `Authorization: Bearer <kunci>` cocok; selain itu respons galat siap kirim. */
export function periksaKunciApi(request: Request): { nama: string } | { galat: Response } {
  const keys = daftarKunci();
  if (keys.length === 0) return { galat: Response.json({ error: "API belum diaktifkan." }, { status: 503 }) };
  const header = request.headers.get("authorization") ?? "";
  const kirim = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const cocok = kirim ? keys.find((k) => timingSafeEqual(sidik(k.kunci), sidik(kirim))) : undefined;
  if (!cocok) return { galat: Response.json({ error: "Kunci tidak valid." }, { status: 401, headers: { "WWW-Authenticate": "Bearer" } }) };
  return { nama: cocok.nama };
}
