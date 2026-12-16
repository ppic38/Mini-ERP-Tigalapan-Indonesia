"use client";

import { AppShell } from "@/components/shell/app-shell";
import { SafetyStockPanel } from "@/components/safety/safety-stock-panel";
import { SAFETY_STOCK_VENDORS } from "@/lib/mrp/safetyStock";
import { VENDOR_PRODUKSI } from "@/lib/mrp/seed";

export default function PpicRawMaterialPage() {
  const vendorId = SAFETY_STOCK_VENDORS[0];
  return (
    <AppShell
      role="ppic"
      activeHref="/mrp/ppic/raw-material"
      breadcrumb={["Dashboard", "Raw Material"]}
      title="Raw Material"
      subtitle={`Safety material ${VENDOR_PRODUKSI[vendorId]?.name ?? vendorId}: roll yang belum masuk resting`}
    >
      <SafetyStockPanel vendorId={vendorId} admin />
    </AppShell>
  );
}
