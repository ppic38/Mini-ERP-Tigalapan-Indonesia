# API Kinerja Vendor Produksi (hanya baca)

Untuk menarik hasil produksi, on-time, yield, reject rate, dan output vs kapasitas vendor produksi. MRP baru otomatis ikut.

## Alamat

```
GET https://mini-erp-tigalapan.vercel.app/api/v1/kinerja-vendor
Authorization: Bearer <kunci Anda>
```

Parameter opsional:

| Parameter | Contoh | Arti |
| --- | --- | --- |
| `mrp` | `mrp=W47` | Satu MRP saja |
| `vendor` | `vendor=BAYU` | Satu vendor (kode atau nama) |
| `format` | `format=csv` | CSV, satu baris per MRP x vendor. Tanpa ini: JSON |
| `per` | `per=mrp` | CSV satu baris per MRP (semua vendor digabung) |
| `desimal` | `desimal=koma` | CSV untuk Excel / Sheets berbahasa Indonesia (pemisah `;`, desimal `,`) |

JSON selalu berisi ketiganya: `ringkasan_mrp`, `ringkasan_vendor`, dan `baris` (MRP x vendor). Contoh cek satu MRP: `?mrp=W47`.

Data diperbarui paling lama tiap 10 menit, jadi menarik lebih sering dari itu tidak ada gunanya.

Jawaban: `401` kunci salah, `503` API belum diaktifkan, `500` gagal membaca data.

## Excel (Power Query)

1. Data > Get Data > From Other Sources > From Web > **Advanced**.
2. URL: `https://mini-erp-tigalapan.vercel.app/api/v1/kinerja-vendor?format=csv&desimal=koma` (tambahkan `&per=mrp` untuk total per MRP). Excel berbahasa Inggris: hapus `&desimal=koma`.
3. HTTP request header: nama `Authorization`, nilai `Bearer <kunci Anda>`.
4. OK, pilih **Anonymous** kalau ditanya cara masuk, lalu Load. Untuk memperbarui: Data > Refresh All.

## Google Sheets (Apps Script)

Extensions > Apps Script, tempel, simpan kunci di Project Settings > Script properties dengan nama `KUNCI`, lalu jalankan `tarik` (bisa dipasangi trigger harian).

```js
function tarik() {
  const kunci = PropertiesService.getScriptProperties().getProperty("KUNCI");
  // desimal=koma untuk spreadsheet berlokal Indonesia; kalau lokalnya Inggris, hapus parameter itu dan ";" di parseCsv.
  const csv = UrlFetchApp.fetch("https://mini-erp-tigalapan.vercel.app/api/v1/kinerja-vendor?format=csv&desimal=koma", {
    headers: { Authorization: "Bearer " + kunci },
  }).getContentText();
  const data = Utilities.parseCsv(csv, ";");
  const sheet = SpreadsheetApp.getActive().getSheetByName("kinerja") || SpreadsheetApp.getActive().insertSheet("kinerja");
  sheet.clearContents();
  sheet.getRange(1, 1, data.length, data[0].length).setValues(data);
}
```

## Arti angka

| Kolom | Rumus |
| --- | --- |
| `qty_po` | Qty PO Produksi yang sudah disetujui |
| `target_roll_dicutting` | Target pcs dari roll yang sudah dicutting (sama dengan Yield Alert) |
| `hasil_cutting` | Hasil cutting aktual |
| `finish_good`, `reject`, `rework` | Sama dengan layar Monitoring Produksi |
| `yield_cutting_persen` | hasil cutting / target roll dicutting |
| `yield_fg_persen` | finish good / hasil cutting, hanya roll yang sudah ditutup (sama dengan KPI vendor di dashboard; kolom Yield FG di Monitoring memakai semua roll, jadi bisa berbeda) |
| `reject_rate_persen` | reject / (finish good + reject) |
| `persen_tepat_waktu` | grup warna·lengan tepat waktu / grup yang punya tanggal selesai |
| `output_vs_kapasitas_persen` | finish good / kapasitas mingguan vendor (satu MRP = satu minggu) |
| `rata_output_per_mrp` (ringkasan) | Rata-rata finish good per MRP yang masa produksinya sudah habis |

### Perlu diketahui tentang on-time

- Deadline = bahan diterima + 7 hari. Tanggal selesai = saat vendor menekan **Selesai Produksi**, bukan saat barang benar-benar jadi.
- Grup yang belum ditekan Selesai tidak masuk persentase. Jumlahnya ada di `lewat_deadline_belum_selesai` dan `selesai_tanpa_tanggal`; baca bersama persentasenya.
- MRP lama hasil migrasi bisa punya tanggal yang tidak asli.

## Kunci (untuk pemilik ERP)

Env Vercel `API_BACA_KEYS`, satu pasangan `nama:kunci` per penerima, dipisah koma. Kunci minimal 32 karakter. Sesudah mengubah env, **redeploy**.

- Menambah penerima: tambah satu pasangan.
- Mencabut: hapus pasangannya.
- Env kosong: API mati.

Siapa menarik data tercatat di log Vercel dengan awalan `[api-baca]`.
