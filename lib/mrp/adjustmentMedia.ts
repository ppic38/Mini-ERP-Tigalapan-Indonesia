/** Batas bukti denda / temuan reject, dipakai bersama server dan browser. */
export const ADJUSTMENT_MAX_IMAGES = 5;
export const ADJUSTMENT_MAX_VIDEOS = 2;
export const ADJUSTMENT_MAX_VIDEO_BYTES = 50 * 1024 * 1024;
/** Panjang data URL gambar sesudah dikompresi di browser (hemat database). */
export const ADJUSTMENT_IMAGE_MAX_ENCODED = 400 * 1024;
export const ADJUSTMENT_VIDEO_TYPES = ["video/mp4", "video/quicktime", "video/webm", "video/3gpp"];
export const ADJUSTMENT_VIDEO_BUCKET = "adjustment-media";
export const ADJUSTMENT_IMAGE_KIND = "ADJUSTMENT_IMAGE";
export const ADJUSTMENT_VIDEO_KIND = "ADJUSTMENT_VIDEO";
