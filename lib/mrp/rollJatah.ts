// Jatah roll PO Material yang PECAHAN (owner 2026-12-01, kasus W46_NEW_COLOUR): satu warna dipesan 0,5 roll Pendek + 0,5 roll Panjang (= 1 roll nyata),
// tetapi invoice supplier mencetak 1 roll utuh yang hanya bisa ditempatkan di SATU lengan. Roll fisik tidak bisa dipecah, jadi:
//  - roll dibagi ke lengan dengan pembulatan ke atas per lengan, dibatasi total jatah warna itu (`splitWholeRolls`);
//  - server menerima kelebihan di satu lengan selama kurang dari 1 roll dan total warna tidak melebihi jatah (`rollCap`);
//  - sesudah disimpan, kelebihan itu dipindahkan ke lengan yang masih kurang supaya jatah per lengan tetap sama dengan pesanan (`rebalanceInvoiced`).
// Murni (tanpa impor), dipakai wizard PV, parser upload invoice, dan server.

export const ROLL_EPS = 1e-6;

/** Roll UTUH maksimal yang boleh ditagihkan dari sisa jatah `remaining` (boleh pecahan atau negatif): 0,5 -> 1; 1 -> 1; 2,3 -> 3; <= 0 -> 0. */
export function rollCap(remaining: number): number {
  return Math.max(0, Math.ceil(remaining - ROLL_EPS));
}

/** Bagi roll berurutan ke tiap lengan. `remaining` per lengan = jatah PO - sudah ditagih (boleh negatif/pecahan; dinetto untuk total warna). */
export function splitWholeRolls<L extends string>(rolls: number[], breakdown: { lengan: L; remaining: number }[]) {
  const limit = Math.min(rolls.length, rollCap(breakdown.reduce((a, b) => a + b.remaining, 0)));
  let idx = 0;
  const parts: { lengan: L; rolls: number[]; start: number }[] = [];
  for (const b of breakdown) {
    if (idx >= limit) break;
    const cap = rollCap(b.remaining);
    if (cap <= 0) continue;
    const take = Math.min(cap, limit - idx);
    parts.push({ lengan: b.lengan, rolls: rolls.slice(idx, idx + take), start: idx });
    idx += take;
  }
  return { parts, leftover: rolls.length - idx };
}

/** Tata ulang "sudah ditagih" per lengan satu warna: lengan yang kelebihan (< 1 roll, akibat pembulatan roll utuh) melepas kelebihannya ke lengan yang masih kurang.
 *  Total tidak berubah. Kelebihan >= 1 roll di satu lengan (kelebihan sungguhan) tidak disentuh: nilai dikembalikan apa adanya. */
export function rebalanceInvoiced(rows: { ordered: number; invoiced: number }[]): number[] {
  const orig = rows.map((r) => r.invoiced);
  if (rows.some((r) => r.invoiced - r.ordered >= 1 - ROLL_EPS)) return orig;
  const out = [...orig];
  let pool = 0;
  rows.forEach((r, i) => {
    if (r.invoiced > r.ordered + ROLL_EPS) {
      pool += r.invoiced - r.ordered;
      out[i] = r.ordered;
    }
  });
  if (pool <= ROLL_EPS) return orig;
  rows.forEach((r, i) => {
    if (pool <= ROLL_EPS) return;
    const room = r.ordered - out[i];
    if (room > ROLL_EPS) {
      const put = Math.min(room, pool);
      out[i] += put;
      pool -= put;
    }
  });
  if (pool > ROLL_EPS) {
    // total tagihan melebihi total jatah (pembulatan ke atas total warna): sisanya tetap di lengan yang kelebihan
    const j = rows.findIndex((r) => r.invoiced > r.ordered + ROLL_EPS);
    out[j] += pool;
  }
  return out.map((v) => Math.round(v * 1000) / 1000);
}
