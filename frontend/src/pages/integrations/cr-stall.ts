export interface StallConfig {
  crStallClosureEnabled: boolean;
  crStallMinOrders: number;
  crStallMinutes: number;
}

export type StallBrand = Partial<StallConfig> & { crAutoClosureEnabled: boolean };

export function stallConfig(brand: StallBrand): StallConfig {
  return {
    crStallClosureEnabled: stallActive(brand),
    crStallMinOrders: brand.crStallMinOrders ?? 3,
    crStallMinutes: brand.crStallMinutes ?? 60,
  };
}

export function stallActive(brand: StallBrand) {
  return brand.crAutoClosureEnabled && (brand.crStallClosureEnabled ?? true);
}

export function validStallConfig({ crStallMinOrders: orders, crStallMinutes: minutes }: StallConfig) {
  return Number.isInteger(orders) && orders >= 1 && orders <= 100
    && Number.isInteger(minutes) && minutes >= 5 && minutes <= 180;
}

export interface StallOrders {
  stalled?: string[];
  stallMinutes?: number;
  stallMinimum?: number;
}

export function stalledIds(orderIds: StallOrders | null) {
  // Keep DiDi IDs as strings, even when the difference is in the last digit.
  return [...new Set(orderIds?.stalled ?? [])];
}

export function measuredRate(row: { completed: number; cancelled: number; completionRate: number | null }) {
  // A stall-only closure may have a numeric placeholder in the legacy rate column.
  return row.completed + row.cancelled > 0 ? row.completionRate : null;
}
