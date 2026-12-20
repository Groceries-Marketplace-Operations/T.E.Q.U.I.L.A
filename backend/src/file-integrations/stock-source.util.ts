import { normalizeStockLayout } from './stock-layout.util';
import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

type StockDb = Pick<Prisma.TransactionClient, 'sftpApplication' | 'brand' | 'shop'>;
const accountFields = {
  id: true, name: true, brandId: true, updatedAt: true, stockLayout: true, stockLayoutVerifiedAt: true,
  brandLinks: { select: { brandId: true } },
} satisfies Prisma.SftpApplicationSelect;
type Account = Prisma.SftpApplicationGetPayload<{ select: typeof accountFields }>;
const available = { deletedAt: null, active: true, purpose: 'catalog', stockControlEnabled: true };
const legacyBrands = ['5764608096463949605', '5764609635962260411'];

export function canonicalStockShop(value: string) {
  return value.trim().replace(/^0+(?=\d)/, '');
}

async function buildStockSource(db: StockDb, account: Account) {
  const links = account.brandLinks.map(link => link.brandId);
  if (!links.length && account.brandId) links.push(account.brandId);
  // Soriana predates the shared SFTP directory. Its files also contain City Club.
  const legacy = !links.length && account.name.trim().toLowerCase() === 'soriana';
  if (!links.length && !legacy) throw new BadRequestException('Vincula al menos una marca al SFTP de catálogo.');
  const brands = await db.brand.findMany({
    where: { country: 'MX', deletedAt: null,
      ...(legacy ? { brandId: { in: legacyBrands } } : { id: { in: links } }) },
    select: { id: true, brandName: true }, orderBy: { brandName: 'asc' },
  });
  if (!brands.length || (!legacy && brands.length !== links.length)) {
    throw new BadRequestException('Control de stock requiere marcas vigentes de México.');
  }
  const rows = await db.shop.findMany({
    where: { deletedAt: null, brandId: { in: brands.map(b => b.id) } },
    select: { shopId: true, appShopId: true },
  });
  const ids = new Set<string>();
  for (const shop of rows) {
    const id = canonicalStockShop(shop.appShopId);
    if (!/^\d{1,30}$/.test(id) || ids.has(id)) {
      throw new BadRequestException('Cada tienda del SFTP debe tener un App Shop ID numérico y único en esa cuenta.');
    }
    ids.add(id);
  }
  return { id: account.id, name: account.name, brands, shopCount: rows.length, updatedAt: account.updatedAt,
    stockLayout: normalizeStockLayout(account.stockLayout), stockLayoutVerifiedAt: account.stockLayoutVerifiedAt ?? null,
    shopIds: rows.map(s => s.shopId), appShopIds: rows.map(s => s.appShopId), filePattern: 'preciosdidi*' };
}

export async function resolveStockSource(db: StockDb, id?: string) {
  if (id !== undefined && (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))) {
    throw new BadRequestException('Cuenta SFTP no válida.');
  }
  const account = await db.sftpApplication.findFirst({
    where: { ...available, ...(id === undefined ? { name: { equals: 'Soriana', mode: 'insensitive' } } : { id }) },
    select: accountFields,
  });
  if (!account) throw new BadRequestException('El SFTP de catálogo no está habilitado para Control de stock.');
  return buildStockSource(db, account);
}

export async function stockSourceOptions(db: StockDb) {
  const accounts = await db.sftpApplication.findMany({
    where: available, select: accountFields, orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
  const options = [];
  for (const account of accounts) {
    try {
      const { id, name, brands, shopCount, stockLayout, stockLayoutVerifiedAt } = await buildStockSource(db, account);
      options.push({ id, name, brands, shopCount, stockLayout, stockLayoutVerifiedAt });
    } catch (error) {
      // A broken link on one account must never block the other catalogs.
      if (!(error instanceof BadRequestException)) throw error;
    }
  }
  return options;
}

export function assertStockTargetsInSource(source: { appShopIds: string[] }, targets: Iterable<string>) {
  const ids = new Set(source.appShopIds.map(canonicalStockShop));
  for (const target of targets) {
    if (!ids.has(canonicalStockShop(target))) throw new BadRequestException('Hay tiendas que no pertenecen a la cuenta SFTP seleccionada.');
  }
}
