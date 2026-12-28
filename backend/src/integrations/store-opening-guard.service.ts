import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { activeCrClosureWhere, crClosureConflict } from './store-cr.util';
import {
  storeEmergencyConflict,
  storeEmergencyLiveWhere,
} from './store-emergency-status';

export interface StoreOpeningPermitOptions<T> {
  shopId: string;
  expected?: { brandId: string; applicationId: string; appId: string; appShopId: string; shopId: string };
  allowedEmergencyId?: string;
  operation: string;
  validate?: (tx: Prisma.TransactionClient) => Promise<void>;
  execute: () => Promise<T>;
}

export class OpeningTargetChanged extends Error {
  constructor() { super('Store or application changed before opening'); }
}

export interface StoreOpeningPreflightOptions {
  brandId?: string;
  shopIds: string[];
  operation?: string;
}

const BLOCKING_EMERGENCY_SELECT = {
  id: true,
  brandId: true,
  mode: true,
  status: true,
  endsAt: true,
} as const;

const OPENING_PERMIT_PRE_WRITE_BUDGET_MS = 10_000;

@Injectable()
export class StoreOpeningGuardService {
  constructor(private readonly prisma: PrismaService) {}

  async crProtectedShops(shopIds: string[]) {
    const rows = await this.prisma.storeCrClosure.findMany({ where: {
      shopId: { in: shopIds }, ...activeCrClosureWhere(new Date()),
    }, select: { shopId: true } });
    return new Set(rows.map(row => row.shopId));
  }

  /**
   * Fast UX preflight only. The per-target permit below is the authoritative
   * concurrency boundary immediately around the provider write.
   */
  async assertCanOpenMany(shopIds: string[], operation?: string): Promise<void>;
  async assertCanOpenMany(options: StoreOpeningPreflightOptions): Promise<void>;
  async assertCanOpenMany(
    input: string[] | StoreOpeningPreflightOptions,
    operationOverride?: string,
  ): Promise<void> {
    const options: StoreOpeningPreflightOptions = Array.isArray(input) ? { shopIds: input } : input;
    const operation = operationOverride ?? options.operation ?? 'open stores';
    const uniqueShopIds = [...new Set(options.shopIds.filter(Boolean))];
    if (uniqueShopIds.length === 0) return;
    const shops = await this.prisma.shop.findMany({
      where: { id: { in: uniqueShopIds }, deletedAt: null },
      select: { id: true, shopId: true, brandId: true },
    });
    if (shops.length === 0) return;
    const byId = new Map(shops.map(shop => [shop.id, shop]));
    const emergency = await this.prisma.storeEmergency.findFirst({
      where: {
        ...storeEmergencyLiveWhere(),
        ...(options.brandId ? { brandId: options.brandId } : {}),
        OR: [
          { mode: 'all_brand', brandId: { in: [...new Set(shops.map(shop => shop.brandId))] } },
          { mode: 'shop_list', targets: { some: { shopId: { in: shops.map(shop => shop.id) } } } },
        ],
      },
      select: {
        ...BLOCKING_EMERGENCY_SELECT,
        targets: {
          where: { shopId: { in: shops.map(shop => shop.id) } },
          select: { shopId: true },
          take: 1,
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    if (!emergency) return;
    const blockedShop = emergency.mode === 'all_brand'
      ? shops.find(shop => shop.brandId === emergency.brandId)
      : byId.get(emergency.targets[0]?.shopId);
    throw storeEmergencyConflict({
      operation,
      emergency,
      ...(blockedShop ? { shop: { id: blockedShop.id, shopId: blockedShop.shopId } } : {}),
    });
  }

  /**
   * Shared brand lock allows concurrent openings but excludes emergency
   * create/retry/restore transitions. The provider write intentionally runs
   * while the transaction owns the lock; callers must keep it bounded.
   */
  async withOpeningPermit<T>(options: StoreOpeningPermitOptions<T>): Promise<T> {
    return this.prisma.$transaction(async tx => {
      const permitStartedAt = Date.now();
      const expected = options.operation === 'auto_open' ? options.expected : undefined;
      if (options.operation === 'auto_open' && !expected) throw new OpeningTargetChanged();
      const shop = expected ? { id: options.shopId, shopId: expected.shopId, brandId: expected.brandId, deletedAt: null }
        : await tx.shop.findUnique({
        where: { id: options.shopId },
        select: { id: true, shopId: true, brandId: true, deletedAt: true },
      });
      if (!shop || shop.deletedAt) throw new NotFoundException('Store not found');

      // Reserve enough of the 25-second transaction budget for the caller's
      // bounded provider write; never start it after a long lock wait.
      await tx.$executeRaw(Prisma.sql`SET LOCAL lock_timeout = '5s'`);
      await tx.$executeRaw(Prisma.sql`
        SELECT pg_advisory_xact_lock_shared(hashtextextended(CAST(${shop.brandId} AS text), 0))
      `);
      const emergency = await tx.storeEmergency.findFirst({
        where: storeEmergencyLiveWhere({
          brandId: shop.brandId,
          shopId: shop.id,
          excludeEmergencyId: options.allowedEmergencyId,
        }),
        select: BLOCKING_EMERGENCY_SELECT,
        orderBy: { createdAt: 'asc' },
      });
      if (emergency) {
        throw storeEmergencyConflict({
          operation: options.operation,
          emergency,
          shop: { id: shop.id, shopId: shop.shopId },
        });
      }
      if (options.operation === 'auto_open') {
        const closure = await tx.storeCrClosure.findFirst({ where: { shopId: shop.id,
          ...activeCrClosureWhere(new Date()) }, select: { blockedUntil: true } });
        if (closure) throw crClosureConflict(closure.blockedUntil);
      }
      if (options.validate) await options.validate(tx);
      if (expected) {
        // The token was obtained before waiting for the brand permit. Lock the
        // exact current binding until the bounded write ends. Never follow a move.
        const match = await tx.$queryRaw<{ id: string }[]>`
          SELECT s.id FROM shop s
          JOIN brand b ON b.id = s.brand_id
          JOIN application a ON a.id = b.application_id
          WHERE s.id = ${options.shopId}::uuid AND s.shop_id = ${expected.shopId}
            AND s.app_shop_id = ${expected.appShopId} AND b.id = ${expected.brandId}::uuid
            AND a.id = ${expected.applicationId}::uuid AND a.app_id = ${expected.appId}
            AND s.deleted_at IS NULL AND b.deleted_at IS NULL AND a.deleted_at IS NULL
          FOR SHARE OF s, b, a NOWAIT
        `;
        if (match.length !== 1) throw new OpeningTargetChanged();
      }
      if (Date.now() - permitStartedAt > OPENING_PERMIT_PRE_WRITE_BUDGET_MS) {
        throw new Error(`Opening permit for ${options.operation} expired before the provider write`);
      }
      return options.execute();
    }, { maxWait: 5_000, timeout: 25_000 });
  }
}
