import { periksaKunciApi } from "@/lib/apiBaca";
import { hariIniIndonesia, hitungKinerjaVendor, kinerjaKeCsv, mrpKeCsv, ringkasPerMrp, ringkasPerVendor } from "@/lib/mrp/kinerjaVendor";
import { getFlowSnapshotWithMeta } from "@/lib/mrp/repo/snapshot";
import { supabaseServer } from "@/lib/supabase/server";

/** Kinerja vendor produksi, HANYA BACA (lihat docs/api-kinerja-vendor.md). Tidak memakai sesi login; wajib kunci API.
 *  Query opsional: `mrp=W47`, `vendor=BAYU` (id atau nama), `format=csv`, dan untuk CSV: `per=mrp`, `desimal=koma`. */

// Hasil hitungan disimpan 10 menit per instance server: penerima yang menarik terus-menerus tidak menambah bacaan database.
const UMUR_SIMPAN_MS = 10 * 60_000;
let simpanan: { pada: number; janji: Promise<{ dibuatPada: string; data: ReturnType<typeof hitungKinerjaVendor> }> } | null = null;

async function hitung() {
  const { data: versi } = await supabaseServer().rpc("get_data_version");
  const { state } = await getFlowSnapshotWithMeta({ version: versi == null ? null : Number(versi) });
  return { dibuatPada: new Date().toISOString(), data: hitungKinerjaVendor(state, hariIniIndonesia()) };
}

function ambil() {
  if (!simpanan || Date.now() - simpanan.pada >= UMUR_SIMPAN_MS) {
    const baru = { pada: Date.now(), janji: hitung() };
    simpanan = baru;
    baru.janji.catch(() => {
      if (simpanan === baru) simpanan = null;
    });
  }
  return simpanan.janji;
}

export async function GET(request: Request) {
  const akses = periksaKunciApi(request);
  if ("galat" in akses) return akses.galat;

  const q = new URL(request.url).searchParams;
  const mrp = (q.get("mrp") ?? "").trim().toLowerCase();
  const vendor = (q.get("vendor") ?? "").trim().toLowerCase();
  try {
    const { dibuatPada, data } = await ambil();
    const terpilih = data.filter(
      (d) => (!mrp || d.baris.mrp.toLowerCase() === mrp) && (!vendor || d.baris.vendor_id.toLowerCase() === vendor || d.baris.vendor.toLowerCase() === vendor)
    );
    console.info(`[api-baca] kinerja-vendor dibaca oleh ${akses.nama} (mrp=${mrp || "semua"}, vendor=${vendor || "semua"}, ${terpilih.length} baris)`);
    const rows = terpilih.map((d) => d.baris);
    if (q.get("format") === "csv") {
      const koma = q.get("desimal") === "koma";
      const csv = q.get("per") === "mrp" ? mrpKeCsv(ringkasPerMrp(terpilih), koma) : kinerjaKeCsv(rows, koma);
      return new Response(csv, {
        headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'inline; filename="kinerja-vendor.csv"', "Cache-Control": "no-store" },
      });
    }
    return Response.json(
      { dibuat_pada: dibuatPada, jumlah_baris: rows.length, ringkasan_mrp: ringkasPerMrp(terpilih), ringkasan_vendor: ringkasPerVendor(terpilih), baris: rows },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    console.error("[api-baca] kinerja-vendor gagal:", err instanceof Error ? err.message : err);
    return Response.json({ error: "Data gagal dibaca. Coba lagi beberapa saat." }, { status: 500 });
  }
}
