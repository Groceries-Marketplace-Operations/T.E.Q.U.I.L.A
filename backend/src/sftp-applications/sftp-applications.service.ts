import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import SftpClient = require('ssh2-sftp-client');
import { decrypt, encrypt } from '../common/crypto.util';
import { normalizeStockLayout } from '../file-integrations/stock-layout.util';
import { resolveStockSource } from '../file-integrations/stock-source.util';
import { PrismaService } from '../prisma/prisma.service';
import { CreateSftpApplicationDto } from './dto/create-sftp-application.dto';
import { SftpBrandLinksDto } from './dto/sftp-brand-links.dto';
import { UpdateSftpApplicationDto } from './dto/update-sftp-application.dto';

const BRAND_SELECT = {
  id: true,
  brandId: true,
  brandName: true,
  country: true,
  application: { select: { id: true, appName: true, deletedAt: true } },
  _count: { select: { shops: { where: { deletedAt: null } } } },
} as const;

const SAFE_SELECT = {
  id: true,
  name: true,
  host: true,
  port: true,
  username: true,
  rootPath: true,
  purpose: true,
  stockControlEnabled: true,
  stockLayout: true,
  stockLayoutVerifiedAt: true,
  linksUpdatedBy: { select: { name: true } },
  linksUpdatedAt: true,
  brandLinks: {
    where: { brand: { deletedAt: null } },
    select: { brand: { select: BRAND_SELECT } },
    orderBy: { brand: { brandName: 'asc' } },
  },
  brandId: true,
  brand: { select: { id: true, brandId: true, brandName: true, country: true } },
  active: true,
  createdById: true,
  createdAt: true,
  updatedAt: true,
} as const;

type BrandRecord = Prisma.BrandGetPayload<{ select: typeof BRAND_SELECT }>;
type SftpRecord = Prisma.SftpApplicationGetPayload<{ select: typeof SAFE_SELECT }>;
type PageParams = { page?: number; limit?: number; q?: string };

function publicBrand({ application, _count, ...brand }: BrandRecord) {
  const api = application?.deletedAt ? null : application;
  return { ...brand, applicationId: api?.id ?? null, applicationName: api?.appName ?? null, storeCount: _count.shops };
}

function brandSearch(q: string): Prisma.BrandWhereInput {
  return {
    deletedAt: null,
    ...(q && { OR: [
      { brandName: { contains: q, mode: 'insensitive' } },
      { brandId: { contains: q, mode: 'insensitive' } },
    ] }),
  };
}

function requestedBrands(dto: SftpBrandLinksDto, current: string[] = []) {
  if (dto.brandIds !== undefined) {
    if (dto.brandId !== undefined) throw new BadRequestException('Envía solo la lista de marcas.');
    return dto.brandIds.map(id => id.toLowerCase());
  }
  if (dto.brandId === undefined) return current;
  if (current.length > 1) {
    throw new ConflictException('Esta cuenta tiene varias marcas. Usa la lista completa para editarlas.');
  }
  return dto.brandId ? [dto.brandId.toLowerCase()] : [];
}

@Injectable()
export class SftpApplicationsService {
  private readonly encryptionKey: string;

  constructor(private readonly prisma: PrismaService, config: ConfigService) {
    this.encryptionKey = config.getOrThrow('APP_SECRET_ENCRYPTION_KEY');
  }

  async brandOptions(params: PageParams) {
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(100, Math.max(1, params.limit ?? 25));
    const where = brandSearch(params.q?.trim() ?? '');
    const [data, total] = await Promise.all([
      this.prisma.brand.findMany({
        where,
        select: BRAND_SELECT,
        orderBy: [{ brandName: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.brand.count({ where }),
    ]);
    return { data: data.map(publicBrand), total, page, limit };
  }

  async list(params: PageParams & { purpose?: string }) {
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(100, Math.max(1, params.limit ?? 25));
    const q = params.q?.trim();
    if (params.purpose && !['catalog', 'promotions'].includes(params.purpose)) {
      throw new BadRequestException('Tipo de cuenta SFTP no válido.');
    }
    const where: Prisma.SftpApplicationWhereInput = {
      deletedAt: null,
      purpose: params.purpose || undefined,
      ...(q ? {
        OR: [
          { name: { contains: q, mode: 'insensitive' } },
          { host: { contains: q, mode: 'insensitive' } },
          { username: { contains: q, mode: 'insensitive' } },
          { brandLinks: { some: { brand: brandSearch(q) } } },
        ],
      } : {}),
    };
    const [data, total] = await Promise.all([
      this.prisma.sftpApplication.findMany({
        where,
        select: SAFE_SELECT,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.sftpApplication.count({ where }),
    ]);
    return { data: await this.withBrandDetails(this.prisma, data), total, page, limit };
  }

  private async withBrandDetails(db: Prisma.TransactionClient, records: SftpRecord[]) {
    const ids = records.filter(r => r.brandLinks.length).map(r => Prisma.sql`${r.id}::uuid`);
    // Count repeated store codes per account in PostgreSQL without returning all shops.
    const counts = ids.length ? await db.$queryRaw<{ id: string; count: number }[]>`
      SELECT id, COUNT(*)::int AS count
      FROM (
        SELECT l.sftp_application_id AS id, BTRIM(s.app_shop_id)
        FROM sftp_application_brand l
        JOIN brand b ON b.id = l.brand_id AND b.deleted_at IS NULL
        JOIN shop s ON s.brand_id = l.brand_id AND s.deleted_at IS NULL
        WHERE l.sftp_application_id IN (${Prisma.join(ids)}) AND BTRIM(s.app_shop_id) <> ''
        GROUP BY l.sftp_application_id, BTRIM(s.app_shop_id)
        HAVING COUNT(*) > 1
      ) collisions GROUP BY id
    ` : [];
    const ambiguous = new Map(counts.map(r => [r.id, r.count]));
    return records.map(({ brandLinks, linksUpdatedBy, ...account }) => {
      const brands = brandLinks.map(link => publicBrand(link.brand));
      return {
        ...account,
        brands,
        storeCount: brands.reduce((sum, brand) => sum + brand.storeCount, 0),
        ambiguousShopCount: ambiguous.get(account.id) ?? 0,
        updatedByName: linksUpdatedBy?.name ?? null,
      };
    });
  }

  private async validateLinks(db: Prisma.TransactionClient, ids: string[], purpose: string) {
    if (!ids.length) return;
    if (purpose === 'promotions' && ids.length > 1) {
      const brandIds = ids.map(id => Prisma.sql`${id}::uuid`);
      await db.$queryRaw`SELECT id FROM brand WHERE id IN (${Prisma.join(brandIds)}) ORDER BY id FOR SHARE`;
    }
    const brands = await db.brand.findMany({
      where: { id: { in: ids }, deletedAt: null },
      select: { application: { select: { id: true, deletedAt: true } } },
    });
    if (brands.length !== ids.length) {
      throw new BadRequestException('Hay marcas repetidas, eliminadas o inexistentes. Actualiza la selección.');
    }
    if (purpose === 'promotions' && brands.length > 1) {
      const api = brands[0].application;
      if (!api || api.deletedAt || brands.some(b => b.application?.id !== api.id)) {
        throw new BadRequestException('Las marcas de una cuenta de promociones compartida deben usar la misma aplicación DiDi activa.');
      }
    }
  }

  // Share the stock editor's per-account lock so a concurrent rule cannot
  // start pointing at another brand or server during a configuration change.
  private async lockAccount(db: Prisma.TransactionClient, id: string) {
    await db.$queryRaw`SELECT pg_advisory_xact_lock(83164522, hashtext(${id}::uuid::text))::text`;
    await db.$queryRaw`SELECT id FROM sftp_application WHERE id = ${id}::uuid FOR UPDATE`;
  }

  private async assertNoStockRules(db: Prisma.TransactionClient, id: string) {
    const rule = await db.stockControlItemRule.findFirst({
      where: { sftpApplicationId: id, deletedAt: null },
      select: { id: true },
    });
    if (rule) throw new BadRequestException(
      'Esta cuenta tiene reglas de Control de stock. Retira las reglas, incluidas las pausadas, antes de cambiar su destino o deshabilitar la cuenta.',
    );
    await this.assertStockPaused(db, id);
  }

  private async assertStockPaused(db: Prisma.TransactionClient, id: string) {
    const engine = await db.fileIntegrationRule.findFirst({
      where: {
        sftpApplicationId: id, kind: 'stock_transform', deletedAt: null,
        OR: [{ active: true }, { executions: { some: { status: { in: ['pending', 'running'] } } } }],
      },
      select: { id: true },
    });
    if (engine) throw new BadRequestException(
      'Control de stock sigue activo o hay una ejecución pendiente. Pausa el procesamiento y espera a que termine antes de modificar la cuenta.',
    );
  }

  private async syncStockLayout(
    db: Prisma.TransactionClient, id: string, layout: ReturnType<typeof normalizeStockLayout>, editorId: string,
  ) {
    const where = { sftpApplicationId: id, kind: 'stock_transform' as const, deletedAt: null, active: false };
    const updated = await db.fileIntegrationRule.updateMany({
      where,
      data: {
        delimiter: layout.delimiter, stockColumn: layout.stockColumn - 1,
        lastConfigChangedAt: new Date(), lastConfigChangedById: editorId,
      },
    });
    if (updated.count) {
      // Keep fingerprints and previous outputs to prevent double stock reductions.
      await db.fileIntegrationFileState.updateMany({
        where: { rule: where },
        data: { status: 'pending', attempts: 0, lastError: null, processingAt: null, processedAt: null },
      });
    }
  }

  private validateStockLinks(ids: string[], purpose: string, active: boolean) {
    if (purpose !== 'catalog' || !active || !ids.length) {
      throw new BadRequestException('Control de stock requiere una cuenta de catálogo activa con al menos una marca de México.');
    }
  }

  private async requireLayoutEditor(db: Prisma.TransactionClient, actorId: string) {
    // Check the live role as a session may still carry roles from before a revocation.
    const editor = actorId && await db.account.findFirst({
      where: { id: actorId, deletedAt: null, roles: { has: 'super_admin' } }, select: { id: true },
    });
    if (!editor) throw new ForbiddenException('Solo un superadministrador puede configurar las columnas de stock.');
  }

  async create(dto: CreateSftpApplicationDto, createdById: string) {
    const ids = requestedBrands(dto);
    const purpose = dto.purpose ?? 'catalog';
    if (dto.stockControlEnabled) this.validateStockLinks(ids, purpose, dto.active ?? true);
    if (!dto.stockControlEnabled && dto.stockLayout !== undefined) {
      throw new BadRequestException('Habilita Control de stock para configurar las columnas.');
    }
    const stockLayout = dto.stockControlEnabled ? normalizeStockLayout(dto.stockLayout) : undefined;
    return this.prisma.$transaction(async db => {
      if (dto.stockLayout !== undefined) await this.requireLayoutEditor(db, createdById);
      await this.validateLinks(db, ids, purpose);
      const account = await db.sftpApplication.create({
        data: {
          name: dto.name,
          host: dto.host,
          port: dto.port,
          username: dto.username,
          password: encrypt(dto.password, this.encryptionKey),
          rootPath: dto.rootPath?.trim() || null,
          active: dto.active,
          createdById,
          purpose,
          stockControlEnabled: dto.stockControlEnabled ?? false,
          stockLayout: stockLayout && { ...stockLayout },
          brandId: ids.length === 1 ? ids[0] : null,
          linksUpdatedAt: new Date(),
          linksUpdatedById: createdById,
          brandLinks: { create: ids.map(brandId => ({ brandId })) },
        },
        select: SAFE_SELECT,
      });
      if (dto.stockControlEnabled) await resolveStockSource(db, account.id);
      return (await this.withBrandDetails(db, [account]))[0];
    });
  }

  async update(id: string, dto: UpdateSftpApplicationDto, editorId: string) {
    return this.prisma.$transaction(async db => {
      if (dto.stockLayout !== undefined) await this.requireLayoutEditor(db, editorId);
      await this.lockAccount(db, id);
      const current = await db.sftpApplication.findFirst({
        where: { id, deletedAt: null },
        select: {
          purpose: true, updatedAt: true, brandLinks: { select: { brandId: true } },
          stockControlEnabled: true, stockLayout: true,
          active: true, name: true, host: true, port: true, username: true, rootPath: true,
        },
      });
      if (!current) throw new NotFoundException('SFTP application not found');
      if (dto.expectedUpdatedAt && new Date(dto.expectedUpdatedAt).getTime() !== current.updatedAt.getTime()) {
        throw new ConflictException('Otra persona modificó esta cuenta. Vuelve a abrirla antes de guardar.');
      }
      const previous = current.brandLinks.map(l => l.brandId);
      const ids = requestedBrands(dto, previous);
      const selected = new Set(ids);
      const changed = ids.length !== previous.length || previous.some(id => !selected.has(id));
      const purpose = dto.purpose ?? current.purpose;
      const stockControlEnabled = dto.stockControlEnabled ?? current.stockControlEnabled;
      const editedLinks = changed || purpose !== current.purpose || stockControlEnabled !== current.stockControlEnabled;
      if (!stockControlEnabled && dto.stockLayout !== undefined) {
        throw new BadRequestException('Habilita Control de stock para configurar las columnas.');
      }
      const layout = dto.stockLayout === undefined ? undefined : normalizeStockLayout(dto.stockLayout);
      const changedLayout = layout && JSON.stringify(layout) !== JSON.stringify(normalizeStockLayout(current.stockLayout))
        ? layout : undefined;
      const rootPath = dto.rootPath === undefined ? undefined : dto.rootPath?.trim() || null;
      const newDestination = (dto.host !== undefined && dto.host !== current.host)
        || (dto.port !== undefined && dto.port !== current.port)
        || (dto.username !== undefined && dto.username !== current.username)
        || (rootPath !== undefined && rootPath !== current.rootPath)
        || (!previous.length && dto.name !== undefined && dto.name !== current.name);
      if (current.stockControlEnabled && (editedLinks || newDestination || (current.active && dto.active === false))) {
        await this.assertNoStockRules(db, id);
      } else if (changedLayout) {
        await this.assertStockPaused(db, id);
      }
      if (stockControlEnabled && editedLinks) this.validateStockLinks(ids, purpose, dto.active ?? current.active);
      if (editedLinks) await this.validateLinks(db, ids, purpose);
      const account = await db.sftpApplication.update({
        where: { id },
        data: {
          name: dto.name,
          host: dto.host,
          port: dto.port,
          username: dto.username,
          password: dto.password ? encrypt(dto.password, this.encryptionKey) : undefined,
          rootPath,
          active: dto.active,
          purpose,
          stockControlEnabled,
          stockLayout: changedLayout && { ...changedLayout },
          ...((editedLinks || newDestination || changedLayout) && { stockLayoutVerifiedAt: null }),
          ...((editedLinks || changedLayout) && { linksUpdatedById: editorId, linksUpdatedAt: new Date() }),
          ...(changed && {
            brandId: ids.length === 1 ? ids[0] : null,
            brandLinks: { deleteMany: {}, create: ids.map(brandId => ({ brandId })) },
          }),
        },
        select: SAFE_SELECT,
      });
      if (stockControlEnabled && (editedLinks || changedLayout || (!current.active && dto.active) || (newDestination && account.active))) {
        await resolveStockSource(db, id);
      }
      if (changedLayout) await this.syncStockLayout(db, id, changedLayout, editorId);
      return (await this.withBrandDetails(db, [account]))[0];
    });
  }

  async remove(id: string) {
    return this.prisma.$transaction(async db => {
      await this.lockAccount(db, id);
      const current = await db.sftpApplication.findFirst({
        where: { id, deletedAt: null }, select: { stockControlEnabled: true },
      });
      if (!current) throw new NotFoundException('SFTP application not found');
      if (current.stockControlEnabled) await this.assertNoStockRules(db, id);
      const account = await db.sftpApplication.update({
        where: { id },
        data: { deletedAt: new Date(), active: false, stockControlEnabled: false, stockLayoutVerifiedAt: null },
        select: SAFE_SELECT,
      });
      return (await this.withBrandDetails(db, [account]))[0];
    });
  }

  async testConnection(id: string) {
    const application = await this.prisma.sftpApplication.findFirst({ where: { id, deletedAt: null } });
    if (!application) throw new NotFoundException('SFTP application not found');
    const started = Date.now();
    const client = new SftpClient(`test-${id}`);
    try {
      await client.connect({
        host: application.host,
        port: application.port,
        username: application.username,
        password: decrypt(application.password, this.encryptionKey),
        readyTimeout: 30_000,
      });
      const rootPath = application.rootPath?.trim() || '/upload';
      const entries = await client.list(rootPath);
      return {
        connected: true,
        rootPath,
        entries: entries.length,
        files: entries.filter(file => file.type === '-').length,
        durationMs: Date.now() - started,
      };
    } finally {
      await client.end().catch(() => false);
    }
  }
}
