import { BadRequestException } from '@nestjs/common';

export interface StockLayout {
  shopColumn: number;
  upcColumn: number;
  stockColumn: number;
  columnCount: number;
  delimiter: string;
}

// The editor and the persisted configuration use human-readable column numbers.
export const DEFAULT_STOCK_LAYOUT: StockLayout = Object.freeze({
  shopColumn: 1, upcColumn: 2, stockColumn: 6, columnCount: 6, delimiter: '|',
});

export function normalizeStockLayout(input: unknown): StockLayout {
  if (input == null) return { ...DEFAULT_STOCK_LAYOUT };
  if (typeof input !== 'object' || Array.isArray(input)) throw new BadRequestException('Formato de stock no válido.');
  const { shopColumn, upcColumn, stockColumn, columnCount, delimiter } = input as StockLayout;
  if (!Number.isSafeInteger(columnCount) || columnCount < 3 || columnCount > 100) {
    throw new BadRequestException('Indica entre 3 y 100 columnas en total.');
  }
  if (!['|', ';', ',', '\t'].includes(delimiter)) throw new BadRequestException('Separador no admitido.');
  const positions = [shopColumn, upcColumn, stockColumn];
  if (positions.some(n => !Number.isSafeInteger(n) || n < 1 || n > columnCount)) {
    throw new BadRequestException('Cada posición debe corresponder a una columna del archivo.');
  }
  if (new Set(positions).size !== 3) throw new BadRequestException('Tienda, UPC y stock deben usar columnas distintas.');
  return { shopColumn, upcColumn, stockColumn, columnCount, delimiter };
}

export function assertStockLayoutVerified(source: { stockLayoutVerifiedAt: Date | null }) {
  if (!source.stockLayoutVerifiedAt) {
    throw new BadRequestException('Primero prueba el formato con un archivo de la cuenta en Control de stock.');
  }
}
