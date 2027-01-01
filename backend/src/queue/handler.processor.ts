import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { DayOfWeek, Prisma, ShopPickingModel, StepFailureReason } from '@prisma/client';
import { BUSINESS_HOURS_HANDLER } from '../tasks/business-hours';
import { assertNoLaterHours, HoursProgress, hoursResult, mergeRecovery, pendingStores } from '../tasks/hours-recovery';
import { lockShopDownloadScope } from '../shops/didi-shop-brand';
import { PrismaService } from '../prisma/prisma.service';
import { catalogMutationResourceKey, OperationalLeaseService } from '../prisma/operational-lease.service';
import { TaskEngineService } from '../tasks/task-engine.service';
import { HoursReviewService } from '../tasks/special-hours-review.service';
import { isHoursUpload, restoreScheduledHours } from '../tasks/scheduled-uploads';
import { WebhookSenderService, WebhookPayload } from '../webhooks/webhook-sender.service';
import { ConfigService } from '@nestjs/config';
import { decrypt } from '../common/crypto.util';
import { promotionSourceScope } from '../file-integrations/promotion-source-scope';
import {
  TargetedPromotionReaderService,
  TargetedPromotionRefreshResult,
} from '../file-integrations/targeted-promotion-reader.service';
import { withAtomicShopMappingSync } from '../shops/shop-sync.util';

// ── Job payload (what travels in the BullMQ queue) ───────────────────────────

export interface HandlerJobData {
  hoursRetryId?: string;
  stepInstanceId: string;
  handlerName: string;
  taskId: string;
}

// ── Rich context built at runtime before calling the handler ─────────────────

export interface FormValueCtx {
  label: string;
  tipo: string;
  /** String value for texto/numero/link/select fields */
  valor: string | null;
  /** Resolved brand when tipo = select_brand */
  brand?: { id: string; brandId: string; brandName: string; country: string };
  /** Resolved shop when tipo = select_store */
  shop?: { id: string; shopId: string; appShopId: string; brandId: string };
}

export interface BrandItemExportRow {
  name: string;
  upc: string | null;
  appItemId: string;
  imageUrl: string | null;
  sourceShopId: string | null;
  sourceCity: string | null;
  lastSeenAt: Date;
}

export interface BrandShopSyncInput {
  /** External brand_id verified in DiDi shop detail. Absent on manual Excel imports. */
  brandId?: string;
  shopId: string;
  appShopId: string;
  name?: string;
  city?: string;
  address?: string;
  latitude?: string | number;
  longitude?: string | number;
  pickingModel?: ShopPickingModel;
  driverCashBlocked?: boolean;
  schedules?: Array<{ day: DayOfWeek; openTime: string; closeTime: string }>;
}

export interface StorePromotionExportRow {
  sourceAccount: string;
  shopExternalId: string;
  shopId?: string | null;
  shopName?: string | null;
  shopCity?: string | null;
  activityId: string;
  activityName: string | null;
  startDate: string | null;
  endDate: string | null;
  activityType: number | null;
  sku: string;
  discountAmount: string | null;
  discountPercentage: string | null;
  buyNum: string | null;
  getNum: string | null;
  bxgyX: string | null;
  bxgyY: string | null;
  actionType: number | null;
  sourceFile: string;
  fetchedAt: Date;
}

export interface HandlerContext {
  stepInstanceId: string;
  taskId: string;
  /** All form values submitted for this task */
  formValues: FormValueCtx[];
  /** Brand linked to the task (null if task has no brand) */
  brand: {
    id: string;
    brandId: string;
    brandName: string;
    country: string;
    kaType: string | null;
    category: string | null;
    application: {
      id: string;
      appId: string;
      appName: string;
      /** Decrypted app secret — never log this */
      appSecret: string;
    } | null;
  } | null;
  /** Guard against a store moving or being removed after a bulk hours preview. */
  hoursScopeValid?: boolean;
  manualHoursRetry?: boolean;
  hoursRetryId?: string;
  uncertainHours?: string[];
  hoursProgress?: (progress:HoursProgress)=>Promise<void>;
  checkHoursCurrent?: (shopId:string)=>Promise<void>;
  /** Stores snapshotted when the task was created. */
  targetShops: Array<{
    id: string;
    shopId: string;
    appShopId: string;
    name: string | null;
    city: string | null;
  }>;
  /** Active destination categories configured for the linked brand. */
  menuCategories: Array<{ categoryId: string; name: string; order: number }>;
  /** Helper: get a form value by its field label */
  field(label: string): string | null;
  /** Accumulate a line in the step note (shown in UI after completion/failure) */
  addNote(text: string): void;
  /** Send a message to all alert webhooks */
  sendAlert(payload: WebhookPayload): Promise<void>;
  /** Persist stores returned by a brand integration without exposing Prisma to handlers. */
  syncBrandShops(shops: BrandShopSyncInput[]): Promise<{ total: number; created: number; updated: number }>;
  /** Read the local catalog in bounded batches without exposing Prisma to handlers. */
  forEachBrandItemBatch(
    callback: (items: BrandItemExportRow[]) => Promise<void> | void,
  ): Promise<number>;
  /** Read the current promotion snapshot for one store in bounded batches. */
  forEachStorePromotionBatch(
    shopExternalId: string,
    callback: (promotions: StorePromotionExportRow[]) => Promise<void> | void,
    sftpApplicationId?: string,
  ): Promise<number>;
  /** Refresh one selected store directly from its brand SFTP account. */
  refreshSelectedStorePromotions(shopExternalId: string): Promise<TargetedPromotionRefreshResult>;
  /** Serialize a mutating DiDi catalog operation for one Application/store. */
  runWithCatalogLease<T>(
    appShopId: string,
    operation: string,
    action: (ensureActive: () => Promise<void>) => Promise<T>,
  ): Promise<T>;
  /** Read every current promotion linked to the task brand in bounded batches. */
  forEachBrandPromotionBatch(
    callback: (promotions: StorePromotionExportRow[]) => Promise<void> | void,
  ): Promise<number>;
  /** True when this is the final BullMQ attempt — safe to clean up temp resources */
  isLastAttempt: boolean;
}

// ── Handler function type ─────────────────────────────────────────────────────

export type HandlerFn = (ctx: HandlerContext) => Promise<unknown>;

// ── Global registry ───────────────────────────────────────────────────────────

const HANDLER_REGISTRY = new Map<string, HandlerFn>();

export function registerHandler(name: string, fn: HandlerFn) {
  HANDLER_REGISTRY.set(name, fn);
}

// ── Processor ─────────────────────────────────────────────────────────────────

@Processor('handlers', { concurrency: 5 })
export class HandlerProcessor extends WorkerHost {
  private readonly logger = new Logger(HandlerProcessor.name);

  constructor(
    private engine: TaskEngineService,
    private prisma: PrismaService,
    private config: ConfigService,
    private webhooks: WebhookSenderService,
    private targetedPromotionReader: TargetedPromotionReaderService,
    private operationalLeases: OperationalLeaseService,
    private readonly hoursReview?: HoursReviewService,
  ) {
    super();
  }

  async process(job: Job<HandlerJobData>): Promise<void> {
    const { stepInstanceId, handlerName, taskId } = job.data;
    const isHours=handlerName===BUSINESS_HOURS_HANDLER;
    const hoursStep=isHours ? await this.prisma.stepInstance.findFirst({
      where:{id:stepInstanceId,taskId,status:'in_progress',stepDefinition:{handler:{name:BUSINESS_HOURS_HANDLER}},
        task:{deletedAt:null,status:'in_progress'}},
      select:{result:true,note:true,task:{select:{createdAt:true,brandId:true}}},
    }) : null;
    const prior=hoursResult(hoursStep?.result);
    const recovery=prior?.hoursRecovery;
    if (isHours && (!hoursStep || recovery?.id!==job.data.hoursRetryId)) return;
    if (job.data.hoursRetryId && !recovery) return;
    const legacyHours = isHoursUpload(handlerName);
    const source = legacyHours ? await this.prisma.stepInstance.findFirst({
      where: {id:stepInstanceId, taskId, status:'in_progress', stepDefinition:{handler:{name:handlerName}},
        task:{deletedAt:null, status:'in_progress', OR:[{scheduledStart:null},{scheduledStart:{lte:new Date()}}]}},
      select: { task: {select: {taskTypeId:true, createdById:true, scheduledStart:true}} },
    }) : null;
    if (legacyHours && !source) return;
    this.logger.log(`Running handler [${handlerName}] for step ${stepInstanceId}`);

    const fn = HANDLER_REGISTRY.get(handlerName);
    const noteLines: string[] = [];
    const maxAttempts = job.opts.attempts ?? 1;
    const isLastAttempt = job.attemptsMade >= maxAttempts - 1;
    let terminalHandlerError: unknown;

    const executed = await this.engine.runAutomaticHandlerUnderFence(stepInstanceId, taskId, async () => {
      if (!fn) {
        this.logger.error(`Unknown handler: ${handlerName}`);
        return {
          status: 'failed' as const,
          failureReason: StepFailureReason.error_handler,
          note: `Unknown handler: ${handlerName}`,
        };
      }
      const ctx = await this.buildContext(stepInstanceId, taskId, noteLines, isLastAttempt, handlerName);
      try {
        if (source?.task.scheduledStart) {
          if (!this.hoursReview) throw new Error('The hours archive is unavailable.');
          const restored = await restoreScheduledHours(ctx.field('Excel File') ?? '', source.task,
            job.attemptsMade === 0 && job.attemptsStarted === 1, this.hoursReview);
          if (restored) ctx.addNote('Recovered the exact scheduled workbook from the verified hours archive.');
        }
        if (hoursStep) {
          const brandId=hoursStep.task.brandId;
          if (!brandId || ctx.brand?.id!==brandId) throw new Error('The schedule brand has changed.');
          const scope:Prisma.StepInstanceWhereInput={id:stepInstanceId,taskId,status:'in_progress',
            ...(recovery && {result:{path:['hoursRecovery','id'],equals:recovery.id}})};
          if (recovery && prior) {
            const ids=new Set(recovery.shopIds);
            const targets=pendingStores(prior);
            if (!ids.size || ids.size!==targets.length || targets.some(f=>!ids.has(f.shopId))) {
              throw new Error('The retry selection changed.');
            }
            ctx.targetShops=ctx.targetShops.filter(s=>ids.has(s.shopId));
            ctx.manualHoursRetry=true;
            ctx.hoursRetryId=recovery.id;
            ctx.uncertainHours=targets.filter(f=>f.uncertain).map(f=>f.shopId);
          }
          ctx.hoursProgress=async state=>{
            const updated=await this.prisma.stepInstance.updateMany({where:scope,
              data:{result:{...prior,hoursProgress:{...state,total:prior?.total??state.total}} as unknown as Prisma.InputJsonValue}});
            if (updated.count!==1) throw new Error('Schedule is no longer active.');
          };
          ctx.checkHoursCurrent=async shopId=>{
            const shop=ctx.targetShops.find(s=>s.shopId===shopId);
            if (!shop || !await this.prisma.stepInstance.findFirst({
              where:{...scope,task:{deletedAt:null,status:'in_progress',brandId,
                brand:{deletedAt:null,application:{id:ctx.brand?.application?.id,deletedAt:null}},
                taskShops:{some:{shopId:shop.id,shop:{shopId,brandId,appShopId:shop.appShopId,
                  status:{in:['integrated','online']},deletedAt:null}}}}},
              select:{id:true},
            })) throw new Error('Store mapping or task status changed.');
            await assertNoLaterHours(this.prisma,{id:taskId,brandId,createdAt:hoursStep.task.createdAt},[shop.id]);
          };
        }
        let result = await fn(ctx);
        let note = noteLines.length ? noteLines.join('\n') : undefined;
        if (isHours) {
          const attempt=hoursResult(result);
          if (recovery && prior) {
            if (!attempt) throw new Error('Cannot reconcile retry results.');
            const merged=mergeRecovery(prior,attempt,recovery);
            result=merged;
            note='Business hours · Updated '+merged.updated+' · Unchanged '+merged.unchanged+' · Failed '+merged.failed+
              '.\nManual retry · '+recovery.requestedAt+' · '+recovery.shopIds.length+' store(s)\n'+note+
              '\n\nPrevious execution\n'+(hoursStep?.note??'');
          }
          if (hoursResult(result)?.success===0) return {
            status:'failed' as const, failureReason:StepFailureReason.error_handler, note, result,
          };
        }
        return { status: 'completed' as const, result, note };
      } catch (err) {
        const msg = (err as Error).message;
        this.logger.error(`Handler [${handlerName}] failed: ${msg}`);
        if (job.attemptsMade >= (job.opts.attempts ?? 1) - 1) {
          const note = noteLines.length ? `${msg}\n${noteLines.join('\n')}` : msg;
          terminalHandlerError = err;
          if (recovery && prior) {
            // An unexpected interruption may follow a remote write. Keep the
            // original totals and require read-only reconciliation next time.
            const {hoursRecovery,hoursProgress,...saved}=prior;
            const failedShops=saved.failedShops.map(f=>recovery.shopIds.includes(f.shopId)
              ? {...f,uncertain:true,retryable:true} : f);
            return {status:'failed' as const,failureReason:StepFailureReason.error_handler,
              note:note+'\nPrevious execution\n'+(hoursStep?.note??''),
              result:{...saved,failedShops,uncertain:failedShops.filter(f=>f.uncertain).length,
                manualRecovery:[...(saved.manualRecovery??[]),{...recovery,interrupted:true}]}};
          }
          return { status: 'failed' as const, failureReason: StepFailureReason.error_handler, note };
        }
        throw err;
      }
    });
    if (!executed) {
      this.logger.log(`Skipped stale or disabled handler [${handlerName}] for step ${stepInstanceId}`);
    }
    // Keep BullMQ retry/rejection semantics identical to the legacy worker:
    // the final attempt is persisted as failed, then the original handler
    // error is rethrown so the job itself is not reported as completed.
    if (terminalHandlerError) throw terminalHandlerError;
  }

  // ── Context builder ───────────────────────────────────────────────────────

  private async buildContext(stepInstanceId: string, taskId: string, noteLines: string[], isLastAttempt: boolean, handlerName?: string): Promise<HandlerContext> {
    const encKey = this.config.get<string>('APP_SECRET_ENCRYPTION_KEY') ?? '';

    const task = await this.prisma.task.findUnique({
      where: { id: taskId },
      include: {
        brand: {
          include: {
            application: {
              select: { id: true, appId: true, appName: true, appSecret: true, deletedAt: true },
            },
          },
        },
        formValues: {
          include: {
            formField: { select: { label: true, tipo: true } },
            brand: { select: { id: true, brandId: true, brandName: true, country: true } },
            shop: { select: { id: true, shopId: true, appShopId: true, brandId: true } },
          },
        },
        taskShops: {
          include: {
            shop: { select: { id: true, shopId: true, appShopId: true, name: true, city: true,
              deletedAt: true, brandId: true, status: true } },
          },
        },
      },
    });

    const formValues: FormValueCtx[] = (task?.formValues ?? []).map((fv) => ({
      label: fv.formField.label,
      tipo: fv.formField.tipo,
      valor: fv.valor,
      brand: fv.brand ?? undefined,
      shop: fv.shop ?? undefined,
    }));

    const rawBrand = task?.brand ?? null;
    const menuCategories = rawBrand
      ? await this.prisma.brandMenuCategory.findMany({
          where: { brandId: rawBrand.id, active: true },
          select: { categoryId: true, name: true, order: true },
          orderBy: [{ order: 'asc' }, { name: 'asc' }],
        })
      : [];
    const brand = rawBrand
      ? {
          id: rawBrand.id,
          brandId: rawBrand.brandId,
          brandName: rawBrand.brandName,
          country: rawBrand.country,
          kaType: rawBrand.kaType,
          category: rawBrand.category,
          application: rawBrand.application
            ? {
                id: rawBrand.application.id,
                appId: rawBrand.application.appId,
                appName: rawBrand.application.appName,
                // Decrypt only when a remote integration actually reads the secret.
                // Local-only handlers can operate on copied production data safely.
                get appSecret() {
                  if (!encKey) throw new Error('APP_SECRET_ENCRYPTION_KEY is not configured');
                  try {
                    return decrypt(rawBrand.application!.appSecret, encKey);
                  } catch {
                    throw new Error(
                      `Application credential for ${rawBrand.application!.appName} could not be decrypted `
                      + 'with the current APP_SECRET_ENCRYPTION_KEY',
                    );
                  }
                },
              }
            : null,
        }
      : null;

    return {
      stepInstanceId,
      taskId,
      formValues,
      brand,
      hoursScopeValid: !!rawBrand && !rawBrand.deletedAt && !rawBrand.application?.deletedAt
        && task?.taskShops.every(({shop}) => shop.brandId === rawBrand.id && !shop.deletedAt
          && (shop.status === 'integrated' || shop.status === 'online')),
      targetShops: (task?.taskShops ?? []).map(({shop: {id, shopId, appShopId, name, city}}) =>
        ({id, shopId, appShopId, name, city})),
      menuCategories,
      field: (label) => formValues.find((f) => f.label === label)?.valor ?? null,
      addNote: (text: string) => { noteLines.push(text); },
      sendAlert: (payload: WebhookPayload) => this.webhooks.sendAlert(payload),
      syncBrandShops: async (shops) => {
        if (!brand) throw new Error('Task has no brand linked');

        const download = handlerName === 'export_shop_list';
        if (download && shops.some(shop => !shop.brandId || shop.brandId !== brand.brandId)) {
          throw new Error('Store download contains a missing or conflicting DiDi brand ID');
        }
        const validShops = shops.filter(shop => shop.shopId?.trim() && shop.appShopId?.trim());
        if (validShops.length === 0) return { total: 0, created: 0, updated: 0 };

        return withAtomicShopMappingSync(this.prisma, brand.id, validShops, async ({
          tx,
          shops: normalizedShops,
          existingByShopId,
        }) => {
          if (download) {
            if (!brand.application) throw new Error('Brand has no linked application');
            await lockShopDownloadScope(tx, brand, brand.application);
          }
          for (const shop of normalizedShops) {
            const previous = existingByShopId.get(shop.shopId);
            const moved = download && previous && previous.brandId !== brand.id;
            const saved = await tx.shop.upsert({
              where: { shopId: shop.shopId },
              create: {
                shopId: shop.shopId,
                appShopId: shop.appShopId,
                brandId: brand.id,
                name: shop.name || null,
                city: shop.city || null,
                ...(download && shop.address && { address: shop.address }),
                latitude: shop.latitude === undefined || shop.latitude === '' ? null : String(shop.latitude),
                longitude: shop.longitude === undefined || shop.longitude === '' ? null : String(shop.longitude),
                pickingModel: shop.pickingModel,
                driverCashBlocked: shop.driverCashBlocked ?? true,
                status: 'integrated',
                createdById: task?.createdById ?? undefined,
              },
              update: {
                appShopId: shop.appShopId,
                brandId: brand.id,
                // Reading a directory cannot establish a store's operational status.
                ...(!download && { status: 'integrated' as const }),
                deletedAt: null,
                ...(moved && {
                  menuSyncStatus: 'never',
                  menuSyncedAt: null,
                  menuSyncError: null,
                  menuItemCount: 0,
                }),
                ...(shop.name !== undefined && (!download || shop.name.trim()) && { name: shop.name || null }),
                ...(shop.city !== undefined && (!download || shop.city.trim()) && { city: shop.city || null }),
                ...(download && shop.address?.trim() && { address: shop.address }),
                ...(shop.latitude !== undefined && shop.latitude !== '' && (!download || String(shop.latitude).trim())
                  && { latitude: String(shop.latitude) }),
                ...(shop.longitude !== undefined && shop.longitude !== '' && (!download || String(shop.longitude).trim())
                  && { longitude: String(shop.longitude) }),
                ...(shop.pickingModel !== undefined && { pickingModel: shop.pickingModel }),
                ...(shop.driverCashBlocked !== undefined && { driverCashBlocked: shop.driverCashBlocked }),
              },
            });
            if (shop.schedules !== undefined) {
              await tx.schedule.deleteMany({ where: { shopId: saved.id } });
              if (shop.schedules.length) {
                await tx.schedule.createMany({
                  data: shop.schedules.map(schedule => ({
                    shopId: saved.id,
                    day: schedule.day,
                    openTime: new Date(`1970-01-01T${schedule.openTime}:00.000Z`),
                    closeTime: new Date(`1970-01-01T${schedule.closeTime}:00.000Z`),
                  })),
                });
              }
            }
          }

          const updated = normalizedShops.filter(shop => existingByShopId.has(shop.shopId)).length;
          return {
            total: normalizedShops.length,
            created: normalizedShops.length - updated,
            updated,
          };
        });
      },
      forEachBrandItemBatch: async (callback) => {
        if (!brand) throw new Error('Task has no brand linked');
        const batchSize = 1_000;
        let offset = 0;
        let total = 0;
        while (true) {
          const items = await this.prisma.brandItem.findMany({
            where: { brandId: brand.id },
            select: {
              name: true,
              upc: true,
              appItemId: true,
              imageUrl: true,
              sourceShopId: true,
              sourceCity: true,
              lastSeenAt: true,
            },
            orderBy: [{ name: 'asc' }, { appItemId: 'asc' }, { id: 'asc' }],
            skip: offset,
            take: batchSize,
          });
          if (items.length === 0) break;
          await callback(items);
          total += items.length;
          offset += items.length;
          if (items.length < batchSize) break;
        }
        return total;
      },
      forEachStorePromotionBatch: async (shopExternalId, callback, sftpApplicationId) => {
        if (!brand) throw new Error('Task has no brand linked');
        const scope = await promotionSourceScope(this.prisma, brand.id, { shopExternalId, sftpApplicationId });
        const batchSize = 1_000;
        let offset = 0;
        let total = 0;
        while (true) {
          const promotions = await this.prisma.storePromotion.findMany({
            where: {
              shopExternalId,
              AND: [scope.promotions],
            },
            select: {
              shopExternalId: true,
              activityId: true,
              activityName: true,
              startDate: true,
              endDate: true,
              activityType: true,
              sku: true,
              discountAmount: true,
              discountPercentage: true,
              buyNum: true,
              getNum: true,
              bxgyX: true,
              bxgyY: true,
              actionType: true,
              sourceFile: true,
              fetchedAt: true,
              sftpApplication: { select: { name: true } },
            },
            orderBy: [{ activityId: 'asc' }, { sku: 'asc' }, { id: 'asc' }],
            skip: offset,
            take: batchSize,
          });
          if (promotions.length === 0) break;
          await callback(promotions.map(value => ({
            sourceAccount: value.sftpApplication.name,
            shopExternalId: value.shopExternalId,
            activityId: value.activityId,
            activityName: value.activityName,
            startDate: value.startDate,
            endDate: value.endDate,
            activityType: value.activityType,
            sku: value.sku,
            discountAmount: value.discountAmount,
            discountPercentage: value.discountPercentage,
            buyNum: value.buyNum,
            getNum: value.getNum,
            bxgyX: value.bxgyX,
            bxgyY: value.bxgyY,
            actionType: value.actionType,
            sourceFile: value.sourceFile,
            fetchedAt: value.fetchedAt,
          })));
          total += promotions.length;
          offset += promotions.length;
          if (promotions.length < batchSize) break;
        }
        return total;
      },
      refreshSelectedStorePromotions: async (shopExternalId) => {
        if (!brand) throw new Error('Task has no brand linked');
        return this.targetedPromotionReader.refreshSelectedStore(brand.id, shopExternalId);
      },
      forEachBrandPromotionBatch: async (callback) => {
        if (!brand) throw new Error('Task has no brand linked');
        const scope = await promotionSourceScope(this.prisma, brand.id);
        const batchSize = 1_000;
        let offset = 0;
        let total = 0;
        while (true) {
          const promotions = await this.prisma.storePromotion.findMany({
            where: scope.promotions,
            select: {
              shopExternalId: true,
              activityId: true,
              activityName: true,
              startDate: true,
              endDate: true,
              activityType: true,
              sku: true,
              discountAmount: true,
              discountPercentage: true,
              buyNum: true,
              getNum: true,
              bxgyX: true,
              bxgyY: true,
              actionType: true,
              sourceFile: true,
              fetchedAt: true,
              sftpApplication: { select: { name: true } },
            },
            orderBy: [{ shopExternalId: 'asc' }, { activityId: 'asc' }, { sku: 'asc' }, { id: 'asc' }],
            skip: offset,
            take: batchSize,
          });
          if (promotions.length === 0) break;
          const appShopIds = [...new Set(promotions.map(value => value.shopExternalId))];
          const shops = await this.prisma.shop.findMany({
            where: { brandId: brand.id, deletedAt: null, appShopId: { in: appShopIds } },
            select: { shopId: true, appShopId: true, name: true, city: true },
          });
          const shopByAppId = new Map(shops.map(shop => [shop.appShopId, shop]));
          await callback(promotions.map(value => {
            const shop = shopByAppId.get(value.shopExternalId);
            return {
              sourceAccount: value.sftpApplication.name,
              shopExternalId: value.shopExternalId,
              shopId: shop?.shopId ?? null,
              shopName: shop?.name ?? null,
              shopCity: shop?.city ?? null,
              activityId: value.activityId,
              activityName: value.activityName,
              startDate: value.startDate,
              endDate: value.endDate,
              activityType: value.activityType,
              sku: value.sku,
              discountAmount: value.discountAmount,
              discountPercentage: value.discountPercentage,
              buyNum: value.buyNum,
              getNum: value.getNum,
              bxgyX: value.bxgyX,
              bxgyY: value.bxgyY,
              actionType: value.actionType,
              sourceFile: value.sourceFile,
              fetchedAt: value.fetchedAt,
            };
          }));
          total += promotions.length;
          offset += promotions.length;
          if (promotions.length < batchSize) break;
        }
        return total;
      },
      runWithCatalogLease: async (appShopId, operation, action) => {
        if (!brand?.application) throw new Error('Task brand has no linked application');
        const normalizedShopId = appShopId.trim();
        if (!normalizedShopId) throw new Error('app_shop_id is required for catalog coordination');
        return this.operationalLeases.runExclusive({
          resourceKey: catalogMutationResourceKey(brand.application.id, normalizedShopId),
          ownerKind: `task-handler:${operation.trim() || 'catalog-write'}`,
          ownerId: `${stepInstanceId}:${normalizedShopId}`,
          ttlMs: 5 * 60_000,
          heartbeatIntervalMs: 30_000,
          wait: true,
          waitTimeoutMs: 15 * 60_000,
          retryDelayMs: 1_000,
        }, async lease => action(async () => {
          await lease.ensureActive();
        }));
      },
      isLastAttempt,
    };
  }
}
