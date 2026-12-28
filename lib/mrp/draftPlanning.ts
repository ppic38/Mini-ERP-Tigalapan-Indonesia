import type { MrpDetail } from "./store";
import type { MaklonPO } from "./types";

/** Draft planning di portal Vendor Produksi (owner 2026-12-28): begitu MRP disetujui SCM, vendor sudah melihat rencana produksinya
 *  walaupun PO Produksi belum dikirim Procurement atau belum disetujui. Hanya tampilan: tidak ada PO yang dibuat di database.
 *  Satu baris per MRP, qty diambil dari Aduan Pola vendor itu. Baris draft hilang begitu salah satu PO-nya disetujui (atau diberi
 *  dispensasi), karena PO aslinya yang tampil. */
export function draftPlanningPos(vendorId: string, mrpDetails: MrpDetail[], maklonPOs: MaklonPO[]): MaklonPO[] {
  return mrpDetails.flatMap((d) => {
    if (d.ppicApproval !== "PPIC_APPROVED") return [];
    const mine = maklonPOs.filter((p) => p.mrpId === d.mrp.id && p.vendorProduksi === vendorId);
    if (mine.some((p) => p.approved || p.earlyRelease)) return [];
    const menunggu = mine.some((p) => !p.closedAt && p.qty > 0);
    // PO vendor ini sudah dibatalkan/dikosongkan, atau seluruh PO MRP sudah dikirim tanpa PO untuk vendor ini: tidak ada yang direncanakan.
    if (!menunggu && (mine.length > 0 || d.poSent)) return [];
    const qty = d.aduanRows.filter((a) => a.vendor === vendorId).reduce((s, a) => s + a.qty, 0);
    if (qty <= 0) return [];
    return [{ id: "DRAFT-" + d.mrp.id, mrpId: d.mrp.id, vendorProduksi: vendorId, qty, amount: 0, entity: "", status: "FULL_WAITING_MATERIAL", approved: false, cancelledLines: [] } satisfies MaklonPO];
  });
}
