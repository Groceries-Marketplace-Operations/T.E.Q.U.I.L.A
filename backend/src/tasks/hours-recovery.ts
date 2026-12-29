import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { BUSINESS_HOURS_HANDLER } from './business-hours';

export type HoursProgress = {pending:number; round:number; total:number; nextRetryAt:string|null; shopIds?:string[]};
export type HoursFailure = {
  shopId:string; rows:number[]; error:string; retryable?:boolean; uncertain?:boolean; notBefore?:string;
};
export type Recovery = {id:string; actorId:string; shopIds:string[]; requestedAt:string};
export type HoursResult = {
  total:number; success:number; updated:number; unchanged:number; failed:number;
  failedShops:HoursFailure[]; partial:boolean; uncertain:number;
  hoursProgress?:HoursProgress; hoursRecovery?:Recovery; manualRecovery?:unknown[];
  authRetries?:{limited:number; recovered:number; exhausted:number};
  detailRetries?:{limited:number; recovered:number; exhausted:number};
  updateRetries?:{limited:number; recovered:number; exhausted:number};
  verifiedAfterUncertain?:number;
};

export function hoursResult(value:unknown):HoursResult | undefined {
  const r = value as HoursResult;
  if (!r || !Array.isArray(r.failedShops) || r.failedShops.length!==r.failed ||
      ![r.total,r.failed,r.updated,r.unchanged,r.success].every(n=>Number.isSafeInteger(n) && n>=0)
      || r.total!==r.success+r.failed || r.success!==r.updated+r.unchanged
      || r.failedShops.some(f=>!f || typeof f.shopId!=='string' || !f.shopId || typeof f.error!=='string')
      || new Set(r.failedShops.map(f=>f.shopId)).size!==r.failed) return;
  return r;
}

export function pendingStores(r:HoursResult) {
  // Older results did not carry a retryable bit. Only the original explicit
  // detail throttle is known to precede all writes for that store.
  return r.failedShops.filter(f=>f.retryable===true ||
    (f.retryable===undefined && !f.uncertain &&
      /^Could not read store details after one retry \(DiDi rate limit (10005|HTTP 429)\)\.$/.test(f.error)));
}
export function waitingOnProvider(stores:HoursFailure[], now=Date.now()) {
  return stores.some(f=>f.notBefore!==undefined && !(Date.parse(f.notBefore)<=now));
}

export function mergeRecovery(original:HoursResult, retry:HoursResult, run:Recovery): HoursResult {
  const ids=new Set(run.shopIds);
  const previous=original.failedShops.filter(f=>ids.has(f.shopId));
  if (!ids.size || ids.size!==run.shopIds.length || previous.length!==ids.size ||
      retry.total!==ids.size || retry.failedShops.some(f=>!ids.has(f.shopId))) {
    throw new Error('Retry result does not match the selected stores');
  }
  const failedShops=[...original.failedShops.filter(f=>!ids.has(f.shopId)),...retry.failedShops];
  const success=original.success+retry.success;
  const {hoursProgress, hoursRecovery, ...rest}=original;
  const history={...run, at:new Date().toISOString(), previous, updated:retry.updated,
    unchanged:retry.unchanged,failed:retry.failed,authRetries:retry.authRetries,
    detailRetries:retry.detailRetries,updateRetries:retry.updateRetries};
  return {...rest, updated:original.updated+retry.updated, unchanged:original.unchanged+retry.unchanged,
    failed:failedShops.length, success, failedShops, partial:success>0 && failedShops.length>0,
    uncertain:failedShops.filter(f=>f.uncertain).length,
    verifiedAfterUncertain:(original.verifiedAfterUncertain??0)+(retry.verifiedAfterUncertain??0),
    manualRecovery:[...(original.manualRecovery??[]),history]};
}

// Called inside the same short scheduling lock as a new workbook, then again
// before a retry writes. The two parts of the same workbook are independent.
export async function assertNoLaterHours(db:Prisma.TransactionClient,
  task:{id:string;brandId:string;createdAt:Date}, shopIds:string[]) {
  const overlap=await db.task.findFirst({
    where:{id:{not:task.id},deletedAt:null,brandId:task.brandId,
      OR:[{createdAt:{gt:task.createdAt}},{createdAt:{not:task.createdAt},status:{notIn:['done','failed']}}],
      taskType:{stepDefinitions:{some:{handler:{name:{in:[BUSINESS_HOURS_HANDLER,
        'schedule_update_permanent','schedule_update_dates']}}}}},
      taskShops:{some:{shopId:{in:shopIds}}}},
    select:{id:true},
  });
  if (overlap) throw new ConflictException('Hay otra solicitud de horarios activa o más reciente para estas tiendas. Revisa los horarios antes de continuar.');
}
