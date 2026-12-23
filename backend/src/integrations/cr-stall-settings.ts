import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

// Private, versioned namespace. The existing (category, value) key guarantees
// one row per brand. Only the CR configuration endpoint may edit these rows.
export const CR_STALL_CATEGORY = '__tequila.cr-stall-closure.v1';
export interface StallSettings {
  crStallClosureEnabled: boolean;
  crStallMinOrders: number;
  crStallMinutes: number;
}
type Brand = { id: string; crAutoClosureEnabled: boolean };
type SettingsDb = Pick<Prisma.TransactionClient, 'appConfigOption'>;
const disabled: StallSettings = { crStallClosureEnabled: false, crStallMinOrders: 3, crStallMinutes: 60 };

export function defaultStallSettings(brand: Brand): StallSettings {
  return { ...disabled, crStallClosureEnabled: brand.crAutoClosureEnabled === true };
}

function valid(settings: StallSettings) {
  return typeof settings.crStallClosureEnabled === 'boolean'
    && Number.isInteger(settings.crStallMinOrders) && settings.crStallMinOrders >= 1 && settings.crStallMinOrders <= 100
    && Number.isInteger(settings.crStallMinutes) && settings.crStallMinutes >= 5 && settings.crStallMinutes <= 180;
}

function decode(row: { label: string; active: boolean }): StallSettings {
  // A malformed override must not cause an automatic closure. A missing row
  // is different: existing CR-enabled brands inherit the initial defaults.
  try {
    const { crStallMinOrders, crStallMinutes } = JSON.parse(row.label);
    const settings = { crStallClosureEnabled: row.active, crStallMinOrders, crStallMinutes };
    if (valid(settings)) return settings;
  } catch { /* invalid stored JSON */ }
  return { ...disabled };
}

function effective(brand: Brand, override?: StallSettings): StallSettings {
  if (!override) return defaultStallSettings(brand);
  return { ...override, crStallClosureEnabled: brand.crAutoClosureEnabled === true && override.crStallClosureEnabled };
}

export function resolveStallSettings(brand: Brand, overrides: ReadonlyMap<string, StallSettings>) {
  return effective(brand, overrides.get(brand.id));
}

export async function getStallSettings(db: SettingsDb, brand: Brand): Promise<StallSettings> {
  const row = await db.appConfigOption.findUnique({
    where: { category_value: { category: CR_STALL_CATEGORY, value: brand.id } },
    select: { label: true, active: true },
  });
  return effective(brand, row ? decode(row) : undefined);
}

export async function listStallSettings(db: SettingsDb): Promise<Map<string, StallSettings>> {
  const rows = await db.appConfigOption.findMany({
    where: { category: CR_STALL_CATEGORY }, select: { value: true, label: true, active: true },
  });
  return new Map(rows.map(row => [row.value, decode(row)]));
}

// Call only inside the transaction holding the same brand lock as CR closures.
export async function saveStallSettings(db: SettingsDb, brand: Brand, previous: StallSettings,
  patch: Partial<StallSettings>): Promise<StallSettings> {
  if (patch.crStallClosureEnabled === true && !brand.crAutoClosureEnabled) {
    throw new BadRequestException('Enable automatic CR closures before enabling stalled-order closures');
  }
  const next: StallSettings = {
    crStallClosureEnabled: brand.crAutoClosureEnabled && (patch.crStallClosureEnabled === undefined
      ? previous.crStallClosureEnabled : patch.crStallClosureEnabled),
    crStallMinOrders: patch.crStallMinOrders === undefined ? previous.crStallMinOrders : patch.crStallMinOrders,
    crStallMinutes: patch.crStallMinutes === undefined ? previous.crStallMinutes : patch.crStallMinutes,
  };
  if (!valid(next)) throw new BadRequestException('Invalid settings for stalled-order closures');
  const key = { category: CR_STALL_CATEGORY, value: brand.id };
  const data = { active: next.crStallClosureEnabled,
    label: JSON.stringify({ crStallMinOrders: next.crStallMinOrders, crStallMinutes: next.crStallMinutes }) };
  // Persist false on first CR enablement, even for an older client that does
  // not send the new fields. Only pre-existing enabled brands inherit true.
  await db.appConfigOption.upsert({ where: { category_value: key }, create: { ...key, ...data }, update: data });
  return next;
}
