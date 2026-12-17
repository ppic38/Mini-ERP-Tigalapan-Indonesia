"use client";

import { AppShell } from "@/components/shell/app-shell";
import { VendorAuthGuard } from "@/components/mrp/vendor-auth-guard";
import { SafetyStockPanel } from "@/components/safety/safety-stock-panel";
import { isSafetyStockVendor } from "@/lib/mrp/safetyStock";
import { VENDOR_PRODUKSI } from "@/lib/mrp/seed";

export default function VendorRawMaterialPage() {
  return (
    <VendorAuthGuard>
      {(vendorId) => (
        <AppShell
          role="vendorMaklon"
          vendorId={vendorId}
          activeHref="/vendor-maklon/raw-material"
          breadcrumb={["Dashboard", "Raw Material"]}
          title="Raw Material"
          subtitle="Roll yang belum masuk resting. Pilih code roll mana saja sampai jatah warnanya penuh; sisanya menjadi stok."
          roleOverride={VENDOR_PRODUKSI[vendorId]?.name ?? vendorId}
          entityOverride="Vendor Produksi"
        >
          {isSafetyStockVendor(vendorId) ? (
            <SafetyStockPanel vendorId={vendorId} />
          ) : (
            <div className="rounded-lg border border-border-subtle bg-surface-card p-6 font-sans text-xs text-text-muted">Halaman ini belum diaktifkan untuk vendor Anda.</div>
          )}
        </AppShell>
      )}
    </VendorAuthGuard>
  );
}
