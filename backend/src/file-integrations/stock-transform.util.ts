import { gzipSync, gunzipSync } from 'zlib';
import { createHash } from 'crypto';
import { DEFAULT_STOCK_LAYOUT, normalizeStockLayout, StockLayout } from './stock-layout.util';

export interface StockThresholdRule {
  above: number;
  setTo: number;
}

export interface StockTarget {
  appShopId: string;
  upc: string;
  overrides?: StockOverrideRule[];
}

export interface StockOverrideRule {
  operator: 'eq' | 'gt' | 'gte' | 'lte' | 'any';
  value: number;
  setTo: number;
  action?: 'set' | 'subtract' | 'reduce_percent';
}

export function normalizeOverrides(value: unknown): StockOverrideRule[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 10) throw new Error('At most 10 custom stock conditions are allowed per item');
  const overrides = value.map((item: unknown) => {
    if (!item || typeof item !== 'object') throw new Error('Invalid custom stock condition');
    const { operator, value, setTo } = item as Record<string, unknown>;
    const action = (item as Record<string, unknown>).action ?? 'set';
    if (operator !== 'eq' && operator !== 'gt' && operator !== 'gte' && operator !== 'lte' && operator !== 'any') {
      throw new Error('Use equal, greater than, greater or equal, less or equal, or any stock for each condition');
    }
    if (operator === 'any' ? value !== undefined && value !== 0
      : !Number.isInteger(value) || Number(value) < 0 || Number(value) > 1_000_000) {
      throw new Error('The stock comparison must be a whole number from 0 to 1,000,000');
    }
    if (action !== 'set' && action !== 'subtract' && action !== 'reduce_percent') {
      throw new Error('Use set, subtract, or percentage reduction as the action');
    }
    if (action === 'reduce_percent'
      ? typeof setTo !== 'number' || !Number.isFinite(setTo) || setTo < 0 || setTo > 100
      : action === 'subtract'
        ? typeof setTo !== 'number' || !Number.isFinite(setTo) || setTo < 0 || setTo > 1_000_000
        : !Number.isInteger(setTo) || Number(setTo) < 0 || Number(setTo) > 1_000_000) {
      throw new Error(action === 'reduce_percent'
        ? 'Percentage reduction must be between 0 and 100'
        : 'The stock amount must be between 0 and 1,000,000');
    }
    return { operator, value: operator === 'any' ? 0 : Number(value), setTo: Number(setTo),
      ...(action === 'set' ? {} : { action }) } as StockOverrideRule;
  });
  if (new Set(overrides.map(rule => rule.operator === 'any' ? 'any' : `${rule.operator}:${rule.value}`)).size !== overrides.length) {
    throw new Error('Custom stock conditions must be distinct for each item');
  }
  const lowerBounds = overrides.filter(rule => rule.operator === 'gt' || rule.operator === 'gte');
  const upperBounds = overrides.filter(rule => rule.operator === 'lte');
  for (const lower of lowerBounds) {
    const upper = upperBounds.find(rule => lower.value < rule.value
      || (lower.value === rule.value && lower.operator === 'gte'));
    if (upper) {
      throw new Error(`Las condiciones «${lower.operator === 'gt' ? 'mayor que' : 'mayor o igual que'} ${lower.value}» y «menor o igual que ${upper.value}» se cruzan; ajusta los límites para que un stock no cumpla ambas`);
    }
  }
  const rank = (rule: StockOverrideRule) => rule.operator === 'eq' ? 0
    : rule.operator === 'gt' || rule.operator === 'gte' ? 1 : rule.operator === 'lte' ? 2 : 3;
  return overrides.sort((a, b) => rank(a) - rank(b)
    || (rank(a) === 1 ? b.value - a.value || (a.operator === b.operator ? 0 : a.operator === 'gt' ? -1 : 1)
      : rank(a) === 2 ? a.value - b.value : b.value - a.value));
}

function matchesStockOverride(stock: number, rule: StockOverrideRule) {
  switch (rule.operator) {
    case 'eq': return stock === rule.value;
    case 'gt': return stock > rule.value;
    case 'gte': return stock >= rule.value;
    case 'lte': return stock <= rule.value;
    case 'any': return true;
  }
}

export function applyStockOverride(stock: number, rule: StockOverrideRule) {
  if (rule.action === 'subtract') return Math.max(0, stock - rule.setTo);
  if (rule.action === 'reduce_percent') return Math.floor(Math.max(0, stock * (100 - rule.setTo) / 100));
  return rule.setTo;
}

function stockTargetNeedsHistory(target: StockTarget, legacy: StockThresholdRule[]) {
  const overrides = target.overrides ?? [];
  if (overrides.some(rule => rule.action === 'subtract' || rule.action === 'reduce_percent')) return true;
  // Fixed outputs only need per-UPC history when applying the rule again could
  // change its own output. Simple set-to-zero rules keep their compact hash-only state.
  const outputs = [...overrides.map(rule => rule.setTo), ...legacy.map(rule => rule.setTo)];
  return outputs.some(value => {
    const next = overrides.find(rule => matchesStockOverride(value, rule));
    if (next) return applyStockOverride(value, next) !== value;
    const fallback = legacy.find(rule => value > rule.above);
    return Boolean(fallback && fallback.setTo !== value);
  });
}
export type StockOutputSnapshot = Record<string, string[]>;

// Wildcard reductions may cover tens of thousands of items in one file. Keep
// their existing per-item idempotency data in a compact, versioned JSON envelope.
// Specific-UPC snapshots retain their previous format for compatibility.
const COMPRESSED_SNAPSHOT_KEY = '$tequilaStockGzipV1';
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;

function compactSnapshot(snapshot: StockOutputSnapshot, enabled: boolean): StockOutputSnapshot {
  if (!enabled || Object.keys(snapshot).length === 0) return snapshot;
  const serialized = Buffer.from(JSON.stringify(snapshot), 'utf8');
  if (serialized.length > MAX_SNAPSHOT_BYTES) throw new Error('Stock history exceeds the supported per-file size');
  return { [COMPRESSED_SNAPSHOT_KEY]: [gzipSync(serialized, { level: 1 }).toString('base64')] };
}

function expandSnapshot(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !Object.prototype.hasOwnProperty.call(value, COMPRESSED_SNAPSHOT_KEY)) return value;
  const envelope = value as Record<string, unknown>;
  const content = envelope[COMPRESSED_SNAPSHOT_KEY];
  if (Object.keys(envelope).length !== 1 || !Array.isArray(content) || content.length !== 1
    || typeof content[0] !== 'string' || content[0].length > Math.ceil(MAX_SNAPSHOT_BYTES * 4 / 3) + 1024
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(content[0])) {
    throw new Error('Invalid compressed stock history; file was not changed');
  }
  try {
    const decoded: unknown = JSON.parse(gunzipSync(Buffer.from(content[0], 'base64'),
      { maxOutputLength: MAX_SNAPSHOT_BYTES }).toString('utf8'));
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)
      || !Object.values(decoded).every(values => Array.isArray(values)
        && values.every(stock => typeof stock === 'string' && /^\d+(?:\.\d+)?$/.test(stock)))) {
      throw new Error('Invalid stock values');
    }
    return decoded;
  } catch { throw new Error('Unreadable compressed stock history; file was not changed'); }
}

function previousOutputCounts(value: unknown) {
  value = expandSnapshot(value);
  const counts = new Map<string, Map<string, number>>();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return counts;
  for (const [key, stocks] of Object.entries(value)) {
    if (!Array.isArray(stocks)) continue;
    const byStock = new Map<string, number>();
    for (const stock of stocks) {
      if (typeof stock !== 'string' || !/^\d+(?:\.\d+)?$/.test(stock)) continue;
      const canonical = String(Number(stock));
      byStock.set(canonical, (byStock.get(canonical) ?? 0) + 1);
    }
    if (byStock.size) counts.set(key, byStock);
  }
  return counts;
}

function recordSnapshotValue(snapshot: StockOutputSnapshot, key: string, stock: string) {
  (snapshot[key] ??= []).push(stock);
}

function consumePreviousOutput(counts: Map<string, Map<string, number>>, key: string, stock: string) {
  const byStock = counts.get(key);
  const remaining = byStock?.get(stock) ?? 0;
  if (!remaining) return false;
  byStock!.set(stock, remaining - 1);
  return true;
}

function normalizedShopId(value: string) {
  return value.trim().replace(/^0+(?=\d)/, '');
}

function normalizedUpc(value: string) {
  const trimmed = value.trim();
  return /^\d+\.0+$/.test(trimmed) ? trimmed.replace(/\.0+$/, '') : trimmed;
}

export function normalizeStockTargets(value: unknown): StockTarget[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 10_000) {
    throw new Error('Add between 1 and 10,000 store + UPC pairs');
  }
  const targets = value.map((item: unknown) => {
    if (!item || typeof item !== 'object') throw new Error('Invalid store + UPC pair');
    const { appShopId, upc, overrides } = item as Record<string, unknown>;
    if (typeof appShopId !== 'string' || !/^\d{1,30}$/.test(appShopId.trim())
      || typeof upc !== 'string' || !/^[^\s|,;]{1,120}$/.test(upc.trim())) {
      throw new Error('Each target needs a numeric app_shop_id and one UPC');
    }
    const custom = normalizeOverrides(overrides);
    return { appShopId: normalizedShopId(appShopId), upc: normalizedUpc(upc),
      ...(custom.length ? { overrides: custom } : {}) };
  });
  if (new Set(targets.map(target => `${target.appShopId}\0${target.upc}`)).size !== targets.length) {
    throw new Error('A store + UPC pair appears more than once');
  }
  return targets;
}

export function normalizeStockRules(value: unknown): StockThresholdRule[] {
  if (!Array.isArray(value) || value.length > 10) {
    throw new Error('Configure up to 10 legacy stock thresholds');
  }
  const rules = value.map((item: unknown) => {
    if (!item || typeof item !== 'object') throw new Error('Invalid stock threshold');
    const { above, setTo } = item as Record<string, unknown>;
    if (!Number.isInteger(above) || !Number.isInteger(setTo)
      || Number(above) < 0 || Number(setTo) < 0
      || Number(above) > 1_000_000 || Number(setTo) > 1_000_000) {
      throw new Error('Stock thresholds and results must be whole numbers from 0 to 1,000,000');
    }
    return { above: Number(above), setTo: Number(setTo) };
  }).sort((a, b) => b.above - a.above);
  if (new Set(rules.map(rule => rule.above)).size !== rules.length) {
    throw new Error('Stock thresholds must be distinct');
  }
  return rules;
}

// A misplaced stock column may be a numeric price. Only skip a header when
// all three selected columns identify the expected kind of value.
function stockHeader(shop: string, upc: string, stock: string) {
  const label = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[\s_-]/g, '');
  return /^(?:appshopid|shopid|storeid|store|tienda|idtienda|tiendaid|sucursal|idsucursal|sucursalid)$/.test(label(shop))
    && /^(?:upc|ean|ean13|gtin|barcode|codigo|codigobarras|codigodebarras)$/.test(label(upc))
    && /^(?:stock|quantity|qty|existencia|existencias|inventario|cantidad|disponible|stockdisponible)$/.test(label(stock));
}

function stockCell(value: string) {
  const trimmed = value.trim();
  return trimmed.startsWith('"') ? trimmed.slice(1, -1).trim() : trimmed;
}

export function transformSorianaStock(
  source: string,
  rulesInput: unknown,
  targetsInput: unknown,
  stockColumn = 5,
  previousOutputValues: unknown = null,
  excludedProductKeys: ReadonlySet<string> = new Set(),
  layout?: StockLayout,
  expectedShopId?: string,
) {
  const strict = layout !== undefined || expectedShopId !== undefined;
  if (layout === undefined && stockColumn !== 5) throw new Error('Soriana stock must be in the sixth column');
  const format = normalizeStockLayout(layout === undefined ? DEFAULT_STOCK_LAYOUT : layout);
  const shopIndex = format.shopColumn - 1, upcIndex = format.upcColumn - 1, stockIndex = format.stockColumn - 1;
  if (expectedShopId !== undefined && (typeof expectedShopId !== 'string' || !/^\d{1,30}$/.test(expectedShopId.trim()))) {
    throw new Error('El ID de tienda en el nombre del archivo debe ser numérico.');
  }
  const expected = expectedShopId === undefined ? undefined : normalizedShopId(expectedShopId);
  const rules = normalizeStockRules(rulesInput ?? []);
  const targets = normalizeStockTargets(targetsInput);
  if (rules.length === 0 && targets.some(target => !target.overrides?.length)) {
    throw new Error('Each store and UPC needs at least one stock condition');
  }
  const targetByKey = new Map(targets.map(target => [`${target.appShopId}\0${target.upc}`, target]));
  const historyTargets = new Set(targets.filter(target => stockTargetNeedsHistory(target, rules)));
  const compressHistory = targets.some(target => target.upc === '*' && target.overrides?.some(rule =>
    rule.action === 'subtract' || rule.action === 'reduce_percent'));
  const seen = new Set<string>();
  if (!source.trim()) throw new Error(strict ? 'El CSV está vacío.' : 'The CSV is empty');
  if (strict && /[\u0000\uFFFD]/.test(source)) throw new Error('El archivo contiene caracteres inválidos. Usa UTF-8.');
  const bom = source.startsWith('\uFEFF') ? '\uFEFF' : '';
  const parts = source.slice(bom.length).split(/(\r\n|\n|\r)/);
  const layoutSamples: Array<{ appShopId: string; upc: string; stock: string }> = [];
  const layoutShopIds = new Set<string>();
  let rowsRead = 0;
  let rowsChanged = 0;
  let rowsTargeted = 0;
  let rowsExcluded = 0;
  let hasHeader = false;
  const byRule = rules.map(rule => ({ ...rule, count: 0 }));
  let customChanges = 0;
  let rowsAlreadyAdjusted = 0;
  const beforeHash = createHash('sha256');
  const afterHash = createHash('sha256');
  const previous = previousOutputCounts(previousOutputValues);
  const inputSnapshot: StockOutputSnapshot = Object.create(null);
  const outputSnapshot: StockOutputSnapshot = Object.create(null);
  const samples: Array<{ line: number; appShopId: string; upc: string; before: string; after: string }> = [];
  for (let index = 0; index < parts.length; index += 2) {
    const line = parts[index];
    if (!line) continue;
    const lineNumber = index / 2 + 1;
    const columns = line.split(format.delimiter);
    if (columns.length !== format.columnCount) {
      if (!strict) throw new Error(`Line ${lineNumber}: expected six Soriana columns, got ${columns.length}`);
      throw new Error(`La fila ${lineNumber} tiene ${columns.length} columnas y se esperaban ${format.columnCount}. Revisa el separador.`);
    }
    // Simple quoted cells are fine; do not guess positions across quoted
    // delimiters, escaped quotes or embedded newlines.
    if (line.includes('"') && columns.some(value => value.trimStart().startsWith('"') && !/^\s*"[^"]*"\s*$/.test(value))) {
      throw new Error(`Revisa las comillas en la fila ${lineNumber}. Evita separadores y saltos de línea dentro de un campo.`);
    }
    const shop = stockCell(columns[shopIndex]);
    const upc = stockCell(columns[upcIndex]);
    const raw = stockCell(columns[stockIndex]);
    if (!rowsRead && !hasHeader && !/^\d+$/.test(shop)) {
      if (stockHeader(shop, upc, raw)) {
        hasHeader = true;
        continue;
      }
      if (!strict && shop.toLowerCase() === 'app_shop_id') {
        throw new Error('Soriana header must have six columns ending in stock');
      }
      if (strict && shop) throw new Error(`Revisa el encabezado o el ID de tienda en la fila ${lineNumber}. Las columnas de tienda, UPC y stock no coinciden con el formato elegido.`);
    }
    if (!shop || !upc) throw new Error(strict
      ? `Falta el ID de tienda o el UPC en la fila ${lineNumber}.` : `Line ${lineNumber}: store ID or UPC is empty`);
    if (strict && (!/^\d{1,30}$/.test(shop) || upc === '*' || !/^[^\s|,;"]{1,120}$/.test(upc))) {
      throw new Error(`El ID de tienda o el UPC de la fila ${lineNumber} no es válido. Revisa las columnas ${format.shopColumn} y ${format.upcColumn}.`);
    }
    const shopId = normalizedShopId(shop), code = normalizedUpc(upc);
    if (expected !== undefined && shopId !== expected) {
      throw new Error(`La fila ${lineNumber} pertenece a la tienda ${shop} y el nombre del archivo indica la tienda ${expectedShopId}.`);
    }
    const numeric = /^\d+(?:\.\d+)?$/.test(raw) && Number.isFinite(Number(raw));
    if (strict && (!numeric || Number(raw) > Number.MAX_SAFE_INTEGER)) {
      throw new Error(`El stock de la fila ${lineNumber}, columna ${format.stockColumn}, debe ser un número no negativo.`);
    }
    rowsRead++;
    if (layoutSamples.length < 5) layoutSamples.push({ appShopId: shop, upc, stock: raw });
    layoutShopIds.add(shopId);
    const canonical = numeric ? String(Number(raw)) : raw;
    // The same product must keep its history when a supplier reorders columns.
    const productKey = `${shopId}|${code}`;
    const fingerprintPrefix = `${productKey}|`;
    beforeHash.update(`${fingerprintPrefix}${canonical}\n`);
    const key = `${shopId}\0${code}`;
    const wildcard = targetByKey.get(shopId + '\0*');
    if (wildcard) seen.add(wildcard.appShopId + String.fromCharCode(0) + '*');
    const target = targetByKey.get(key) ?? wildcard;
    if (!target) { afterHash.update(`${fingerprintPrefix}${canonical}\n`); continue; }
    if (target.upc === '*' && excludedProductKeys.has(key)) {
      seen.add(target.appShopId + String.fromCharCode(0) + target.upc);
      rowsExcluded++;
      afterHash.update(fingerprintPrefix + canonical + String.fromCharCode(10));
      continue;
    }
    // A specific rule owns its UPC even when its conditions do not match.
    // Wildcard history must not suppress a newly created specific rule.
    const snapshotKey = target.upc === '*' ? productKey + '|*' : productKey;
    seen.add(target.appShopId + '\0' + target.upc);
    rowsTargeted++;
    if (!numeric) throw new Error(`Line ${lineNumber}: invalid stock for UPC ${upc}`);
    const stock = Number(raw);
    const needsOutputHistory = historyTargets.has(target);
    if (needsOutputHistory) recordSnapshotValue(inputSnapshot, snapshotKey, canonical);
    if (consumePreviousOutput(previous, snapshotKey, canonical)
      || (target.upc === '*' && consumePreviousOutput(previous, productKey, canonical))) {
      afterHash.update(`${fingerprintPrefix}${canonical}\n`);
      if (needsOutputHistory) recordSnapshotValue(outputSnapshot, snapshotKey, canonical);
      rowsAlreadyAdjusted++;
      continue;
    }
    const custom = target.overrides?.find(rule => matchesStockOverride(stock, rule));
    const matchIndex = custom ? -1 : rules.findIndex(rule => stock > rule.above);
    const after = custom ? applyStockOverride(stock, custom) : (rules[matchIndex]?.setTo ?? stock);
    const replacement = String(after);
    afterHash.update(`${fingerprintPrefix}${replacement}\n`);
    if (stock === after) continue;
    if (!/^\d+(?:\.\d+)?$/.test(replacement)) throw new Error(`El nuevo stock de la fila ${lineNumber} excede la precisión admitida.`);
    if (needsOutputHistory) recordSnapshotValue(outputSnapshot, snapshotKey, replacement);
    columns[stockIndex] = columns[stockIndex].replace(raw, replacement);
    parts[index] = columns.join(format.delimiter);
    if (custom) customChanges++;
    else byRule[matchIndex].count++;
    rowsChanged++;
    if (samples.length < 20) samples.push({ line: lineNumber, appShopId: shop, upc, before: raw, after: replacement });
  }
  if (rowsRead === 0) throw new Error(strict ? 'El archivo debe incluir al menos un producto.' : 'The CSV has no product rows');
  for (const snapshot of [inputSnapshot, outputSnapshot]) {
    for (const values of Object.values(snapshot)) values.sort((a, b) => Number(a) - Number(b));
  }
  return { output: bom + parts.join(''), rowsRead, rowsTargeted, rowsExcluded, rowsChanged, rowsAlreadyAdjusted,
    layoutSamples, layoutShopIds: [...layoutShopIds],
    customChanges, hasHeader, byRule, samples, inputSnapshot: compactSnapshot(inputSnapshot, compressHistory),
    outputSnapshot: compactSnapshot(outputSnapshot, compressHistory),
    missingTargets: targets.filter(target => !seen.has(`${target.appShopId}\0${target.upc}`)).slice(0, 20),
    missingTargetCount: targets.length - seen.size,
    inputFingerprint: beforeHash.digest('hex'), outputFingerprint: afterHash.digest('hex') };
}
