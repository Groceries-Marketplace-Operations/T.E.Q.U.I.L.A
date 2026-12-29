import { strict as assert } from 'node:assert';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, PrismaClient } from '@prisma/client';
import * as ExcelJS from 'exceljs';
import { PermissionAccessService } from '../src/access-control/permission-access.service';
import type { JwtUser } from '../src/auth/types/jwt-user.interface';
import type { PrismaService } from '../src/prisma/prisma.service';
import { SectionAccessService } from '../src/sections/section-access.service';
import { BUSINESS_HOURS_HANDLER, HOURS_HEADERS } from '../src/tasks/business-hours';
import { HoursApprovalService } from '../src/tasks/hours-approval.service';
import { HoursReviewService } from '../src/tasks/special-hours-review.service';
import { SpecialHoursService } from '../src/tasks/special-hours.service';
import { TaskValidationService } from '../src/tasks/task-validation.service';

// Run against an empty, disposable local hours_test database initialized with prisma db push.
// Never use DATABASE_URL, a restored catalog, a worker, a real credential or a network integration.
const url = process.env.HOURS_TEST_DATABASE_URL;
const shopId = '5700000000000000001';
const http = (...codes: number[]) => (error: unknown) =>
  error instanceof HttpException && codes.includes(error.getStatus());

function identity(name: string, roles: JwtUser['roles'] = ['user']): JwtUser & { name: string } {
  return { id: randomUUID(), name, email: name + '@example.invalid', roles, sectionId: null,
    adminModules: [], bpoPermissions: [] };
}

async function upload(hours: string) {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('Hours');
  sheet.getRow(7).values = [null, ...HOURS_HEADERS];
  sheet.getRow(8).values = [null, null, null, shopId, null, 'Monday', 'Sunday', hours];
  sheet.getRow(9).values = [null, null, null, shopId, null,
    new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10), null, 'Closed'];
  return { originalname: 'hours-test.xlsx', buffer: Buffer.from(await book.xlsx.writeBuffer()) } as Express.Multer.File;
}

test('hours approval gates the whole workbook and records one decision in PostgreSQL', {
  skip: url ? false : 'Set HOURS_TEST_DATABASE_URL to an empty, disposable local hours_test database',
}, async t => {
  const target = new URL(url!);
  assert.ok(['postgresql:', 'postgres:'].includes(target.protocol) &&
    ['127.0.0.1', 'localhost'].includes(target.hostname) && target.pathname === '/hours_test' &&
    !target.search && !target.hash, 'Requires a local disposable hours_test database');
  const db = new PrismaClient({ datasources: { db: { url } } });
  const prisma = db as PrismaService;
  const root = identity('root', ['super_admin']), author = identity('author');
  const reviewer = identity('reviewer'), backup = identity('backup'), observer = identity('observer');
  const outsider = identity('outsider'), removed = identity('removed');
  const users = [root, author, reviewer, backup, observer, outsider, removed];
  const accountIds = { in: users.map(u => u.id) };
  const typeId = randomUUID(), sectionId = randomUUID(), handlerId = randomUUID();
  const appId = randomUUID(), brandId = randomUUID(), shop = randomUUID();
  const cwd = process.cwd(), folder = await mkdtemp(join(tmpdir(), 'hours-approval-test-'));
  let seeded = false;
  t.after(async () => {
    try {
      if (seeded) await db.$transaction([
        db.hoursApprovalTask.deleteMany({ where: { request: { taskTypeId: typeId } } }),
        db.hoursApprovalRequest.deleteMany({ where: { taskTypeId: typeId } }),
        db.task.deleteMany({ where: { taskTypeId: typeId } }),
        db.taskType.deleteMany({ where: { id: typeId } }),
        db.handler.deleteMany({ where: { id: handlerId } }),
        db.section.deleteMany({ where: { id: sectionId } }),
        db.shop.deleteMany({ where: { id: shop } }),
        db.brand.deleteMany({ where: { id: brandId } }),
        db.application.deleteMany({ where: { id: appId } }),
        db.accessControlAudit.deleteMany({ where: { actorId: accountIds } }),
        db.account.deleteMany({ where: { id: accountIds } }),
      ]);
    } finally {
      process.chdir(cwd);
      await db.$disconnect();
      await rm(folder, { recursive: true, force: true });
    }
  });
  process.chdir(folder);
  assert.equal(await db.account.count(), 0);
  assert.equal(await db.taskType.count(), 0);
  assert.equal(await db.application.count(), 0);
  seeded = true;
  await db.account.createMany({ data: users.map(u => ({ ...u, deletedAt: u === removed ? new Date() : null })) });
  await db.accountPermissionOverride.create({ data: {
    accountId: author.id, permission: 'tasks.create_business_hours', allowed: true,
  } });
  await db.taskType.create({ data: {
    id: typeId, name: 'Hours test', schedulable: true,
    section: { create: { id: sectionId, name: 'Ops' } },
    stepDefinitions: { create: { name: 'Update', order: 1, executionType: 'automatic', assignmentStrategy: 'fixed',
      handler: { create: { id: handlerId, name: BUSINESS_HOURS_HANDLER } } } },
    formFields: { create: [
      { label: 'Brand', tipo: 'select_brand', order: 1 }, { label: 'Excel File', tipo: 'file', order: 2 },
    ] },
  } });
  await db.application.create({ data: { id: appId, appId: '2000000000000000001', appName: 'Simulation',
    appSecret: 'unused', country: 'MX' } });
  await db.brand.create({ data: { id: brandId, applicationId: appId, brandId: '1000000000000000001',
    brandName: 'Demo Market', country: 'MX', kaType: 'KA' } });
  await db.shop.create({ data: { id: shop, shopId, brandId, appShopId: '0011', status: 'integrated', name: 'Test' } });

  const config = new ConfigService({ NODE_ENV: 'development', SCHEDULED_JOBS_ENABLED: 'false',
    BULK_HOURS_SIMULATION: 'true', BULK_PERMANENT_HOURS_LIVE: 'false', BULK_SPECIAL_HOURS_LIVE: 'false',
    APP_SECRET_ENCRYPTION_KEY: randomBytes(32).toString('hex'), JWT_SECRET: randomUUID() });
  const reviews = new HoursReviewService(config);
  const permissions = new PermissionAccessService(prisma);
  const validation = new TaskValidationService(prisma, new SectionAccessService(prisma), permissions, reviews);
  const activated: string[] = [];
  let duringCreation: (() => Promise<void>) | undefined;
  const tasks = {
    async persistTask(tx: Prisma.TransactionClient, _type: unknown, dto: { scheduledStart?: string },
      createdById: string, targetBrand: string, targets: string[], id: string) {
      assert.equal(createdById, author.id);
      assert.equal(targetBrand, brandId);
      assert.deepEqual(targets, [shop]);
      const created = await tx.task.create({ data: { id, taskTypeId: typeId, brandId, createdById,
        scheduledStart: dto.scheduledStart, status: dto.scheduledStart ? 'scheduled' : 'pending' } });
      if (duringCreation) {
        const hook = duringCreation;
        duringCreation = undefined;
        await hook();
      }
      return { created, onboarding: { blockedByBrand: false } };
    },
  };
  const engine = { advanceTask: async (id: string) => { activated.push(id); } };
  const hours = new SpecialHoursService(prisma, validation, tasks as never, engine as never, config);
  const service = new HoursApprovalService(prisma, hours, reviews);
  const configure = async (reviewers: JwtUser[], observers: JwtUser[] = [observer]) =>
    service.savePeople(root, { reviewerIds: reviewers.map(u => u.id), observerIds: observers.map(u => u.id),
      version: (await service.people(root)).version });
  async function request(opening: string, scheduleAt?: string) {
    const file = await upload(opening);
    const options = scheduleAt ? { scheduleAt, timeZone: 'America/Mexico_City' } : {};
    const plan = await hours.preview(typeId, author, file, options);
    assert.deepEqual(plan.issues, []);
    assert.ok(plan.simulation && !plan.live && plan.confirmation);
    const reviewId = await reviews.save(typeId, author, 'Weekly and special', file.originalname, file.buffer);
    const submit = () => service.submit(typeId, author, file, plan.confirmation!, reviewId, options);
    const result = await submit();
    assert.deepEqual(result.tasks, []);
    assert.equal(result.approval.status, 'pending');
    const assertOriginal = async (reader: JwtUser) => {
      const copy = await service.download(reader, result.approval.id);
      assert.equal(copy.name, file.originalname);
      assert.ok(copy.bytes.equals(file.buffer), 'Download must preserve every original Excel byte');
    };
    const uploadedAt = Number(reviewId.slice(0, 13));
    const retentionEnds = uploadedAt + 15 * 86_400_000;
    assert.equal(result.approval.expiresAt.getTime(), Math.min(uploadedAt + 86_400_000, scheduleAt ? Date.parse(scheduleAt) : Infinity));
    return { ...result.approval, resubmit: submit, assertOriginal, retentionEnds };
  }

  // The team is versioned and only a real super admin can change it.
  const initial = await service.people(root);
  assert.ok(!initial.people.some(p => p.id === removed.id));
  await assert.rejects(service.people(outsider), http(403));
  await assert.rejects(service.savePeople({ ...outsider, roles: ['super_admin'] },
    { reviewerIds: [outsider.id], observerIds: [], version: initial.version }), http(403));
  await assert.rejects(configure([removed]), http(400));
  await assert.rejects(configure([observer]), http(400));
  await configure([author]);
  assert.equal((await service.access(author)).hasReviewer, false);
  await assert.rejects(request('08:00-17:00'), http(409));
  await assert.rejects(service.savePeople(root,
    { reviewerIds: [reviewer.id], observerIds: [], version: initial.version }), http(409));

  // No tasks before authorization, even on duplicate confirmation or self-approval.
  await configure([author, reviewer, backup]);
  const first = await request('08:00-18:00');
  await assert.rejects(first.resubmit(), http(409));
  await assert.rejects(configure([author]), http(409));
  await assert.rejects(configure([]), http(409));
  assert.equal((await service.list(outsider, { search: 'market' })).total, 0);
  assert.equal((await service.list(observer, { search: 'market' })).total, 1);
  await assert.rejects(service.detail(outsider, first.id), http(404));
  await assert.rejects(service.download(outsider, first.id), http(404));
  const inbox = await service.list(observer, { status: 'pending' });
  assert.equal(inbox.total, 1);
  assert.equal(inbox.data[0].fileAvailable, true);
  assert.equal(inbox.data[0].fileExpiresAt.getTime(), first.retentionEnds);
  assert.equal((await service.access(observer)).pendingCount, 1);
  assert.equal((await service.access(outsider)).pendingCount, 0);
  assert.equal((await service.list(observer, { mine: true })).total, 0);
  const preview = await service.detail(observer, first.id);
  assert.equal(preview.fileAvailable, true);
  assert.equal(preview.fileExpiresAt.getTime(), first.retentionEnds);
  for (const user of [author, observer, reviewer, root]) await first.assertOriginal(user);
  assert.equal(preview.canDecide, false);
  assert.equal(preview.groups.length, 2);
  assert.equal(preview.shops, 1);
  assert.ok(preview.weekly && preview.special && !('reviewId' in preview) && !('fingerprint' in preview));
  assert.equal((await service.detail(reviewer, first.id)).canDecide, true);
  for (const user of [author, observer, outsider, root]) {
    await assert.rejects(service.approve(user, first.id), http(403));
    await assert.rejects(service.reject(user, first.id, 'Not permitted'), http(403));
  }
  assert.equal(await db.task.count(), 0);
  assert.deepEqual(activated, []);

  // Current membership matters even when the user still has an active session.
  const softDelete = (u: JwtUser, deleted: boolean) =>
    db.account.update({ where: { id: u.id }, data: { deletedAt: deleted ? new Date() : null } });
  await softDelete(reviewer, true);
  await assert.rejects(service.approve(reviewer, first.id), http(403));
  await softDelete(reviewer, false);
  await configure([backup]);
  await first.assertOriginal(author); // The requester is no longer on the review team.
  await assert.rejects(service.download(reviewer, first.id), http(404));
  await assert.rejects(service.approve(reviewer, first.id), http(403));
  await assert.rejects(service.reject(backup, first.id, '  '), http(400));
  await service.reject(backup, first.id, '  Please correct Monday  ');
  const rejected = await service.detail(author, first.id);
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.comment, 'Please correct Monday');
  assert.ok(rejected.reviewedAt && rejected.reviewer?.id === backup.id);
  await first.assertOriginal(observer);
  await assert.rejects(service.approve(backup, first.id), http(409));
  assert.equal(await db.task.count(), 0);

  const expired = await request('08:00-19:00');
  await db.hoursApprovalRequest.update({ where: { id: expired.id }, data: { expiresAt: new Date(Date.now() - 500) } });
  await assert.rejects(service.approve(backup, expired.id), http(409));
  await assert.rejects(service.reject(backup, expired.id, 'Too late'), http(409));
  assert.equal((await service.list(backup, { status: 'expired' })).data[0].id, expired.id);
  assert.equal((await service.detail(backup, expired.id)).canDecide, false);

  // Revalidate the original requester and catalog, then revoke a reviewer in mid-transaction.
  await configure([author, reviewer, backup]);
  const pending = await request('09:00-17:00');
  const allowSubmit = async (allowed: boolean, invalidateCache = true) => {
    await db.accountPermissionOverride.update({
      where: { accountId_permission: { accountId: author.id, permission: 'tasks.create_business_hours' } },
      data: { allowed },
    });
    if (invalidateCache) permissions.clearCache(); // Match the normal AccessControlService update path.
  };
  await softDelete(author, true);
  await assert.rejects(service.approve(reviewer, pending.id), http(409));
  await softDelete(author, false);
  await allowSubmit(false);
  await assert.rejects(service.approve(reviewer, pending.id), http(409));
  await allowSubmit(true);
  await db.shop.update({ where: { id: shop }, data: { appShopId: '0022' } });
  await assert.rejects(service.approve(reviewer, pending.id), http(409));
  assert.ok((await service.detail(reviewer, pending.id)).warning);
  await db.shop.update({ where: { id: shop }, data: { appShopId: '0011' } });
  duringCreation = async () => { await configure([author, backup]); };
  await assert.rejects(service.approve(reviewer, pending.id), http(403));
  assert.equal(duringCreation, undefined);
  assert.equal((await service.detail(backup, pending.id)).status, 'pending');
  assert.equal(await db.task.count(), 0);
  assert.deepEqual(activated, []);

  // Losing the requester during creation must roll back the whole file as well.
  duringCreation = async () => { await softDelete(author, true); };
  await assert.rejects(service.approve(backup, pending.id), http(409));
  assert.equal(duringCreation, undefined);
  await softDelete(author, false);
  assert.equal((await service.detail(backup, pending.id)).status, 'pending');
  assert.equal(await db.task.count(), 0);
  assert.deepEqual(activated, []);

  // A different process revokes permission after the first INSERT. This process still caches the grant.
  duringCreation = async () => { await allowSubmit(false, false); };
  await assert.rejects(service.approve(backup, pending.id), http(409));
  assert.equal(duringCreation, undefined);
  await allowSubmit(true);
  assert.equal((await service.detail(backup, pending.id)).status, 'pending');
  assert.equal(await db.task.count(), 0);
  assert.deepEqual(activated, []);

  // If another reviewer rejects before commit, even tasks already inserted must roll back.
  await configure([author, reviewer, backup]);
  const contested = await request('09:15-18:30');
  duringCreation = async () => { await service.reject(backup, contested.id, 'Incorrect closing hours'); };
  await assert.rejects(service.approve(reviewer, contested.id), http(409));
  assert.equal((await service.detail(author, contested.id)).status, 'rejected');
  assert.equal(await db.task.count(), 0);
  assert.deepEqual(activated, []);

  // A race must produce exactly one complete set of tasks, attributed to the original user.
  const attempts = await Promise.allSettled([service.approve(reviewer, pending.id), service.approve(backup, pending.id)]);
  assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1);
  assert.ok(attempts.some(r => r.status === 'rejected' && http(409)(r.reason)));
  const approved = await service.detail(observer, pending.id);
  assert.equal(approved.status, 'approved');
  assert.equal(approved.taskCount, 2);
  assert.equal(approved.reviewer?.id, attempts[0].status === 'fulfilled' ? reviewer.id : backup.id);
  assert.deepEqual(approved.tasks.map(job => job.weekly), [true, false]);
  assert.deepEqual(approved.tasks.map(job => job.id).sort(), [...activated].sort());
  assert.equal(await db.task.count(), 2);

  // Future execution keeps its schedule and must be approved before that instant.
  const date = new Date(Date.now() + 2 * 60 * 60 * 1000);
  const scheduled = await request('09:00-18:00', date.toISOString());
  assert.deepEqual(scheduled.expiresAt, date);
  await service.approve(backup, scheduled.id);
  assert.equal(await db.task.count({ where: { scheduledStart: date, status: 'scheduled' } }), 2);
  assert.equal(activated.length, 2);
  assert.deepEqual((await service.list(observer)).counts, { pending: 0, rejected: 2, expired: 1, approved: 2, direct: 0 });
  assert.ok(await db.accessControlAudit.count({ where: { actorId: root.id, scopeType: 'hours_approvals' } }));

  // Approval closes at the scheduled time. Historical dates remain visible until day 15.
  assert.ok(scheduled.expiresAt.getTime() < scheduled.retentionEnds);
  t.mock.timers.enable({ apis: ['Date'], now: scheduled.retentionEnds - 1 });
  try {
    await scheduled.assertOriginal(observer);
    const historical = await service.detail(observer, scheduled.id);
    assert.equal(historical.fileAvailable, true);
    assert.equal(historical.groups.length, 2);
    assert.equal(historical.canDecide, false);
    assert.equal(historical.fileExpiresAt.getTime(), scheduled.retentionEnds);
    t.mock.timers.setTime(scheduled.retentionEnds);
    for (const user of [author, observer, reviewer, root]) {
      await assert.rejects(service.download(user, scheduled.id), http(404));
    }
    const retained = await service.detail(observer, scheduled.id);
    assert.equal(retained.fileAvailable, false);
    assert.equal(retained.groups.length, 0);
    assert.equal(retained.fileExpiresAt.getTime(), scheduled.retentionEnds);
    assert.equal(retained.status, 'approved');
    assert.equal(retained.reviewer?.id, backup.id);
    assert.deepEqual(retained.tasks, historical.tasks);
    const history = await service.list(observer, { status: 'approved' });
    const listed = history.data.find(row => row.id === scheduled.id);
    assert.ok(listed);
    assert.equal(listed.fileAvailable, false);
    assert.equal(listed.fileExpiresAt.getTime(), scheduled.retentionEnds);
  } finally {
    t.mock.timers.reset();
  }
  // The annual archiver can retire a task without removing its signed-off request.
  await db.task.delete({ where: { id: approved.tasks[0].id } });
  const archived = await service.detail(observer, pending.id);
  assert.equal(archived.status, 'approved');
  assert.equal(archived.tasks.length, 1);
  assert.equal(archived.reviewer?.id, approved.reviewer?.id);

  // A pending request never silently executes when the policy is switched off.
  const previous = await request('09:30-17:00');
  const directFile = await upload('10:30-19:00');
  const directPreview = await hours.preview(typeId,author,directFile);
  const directReview = await reviews.save(typeId,author,'Weekly and special',directFile.originalname,directFile.buffer);
  const send = (mode:string) => service.submit(typeId,author,directFile,directPreview.confirmation!,directReview,{},mode);
  const before = await db.task.count();
  await assert.rejects(send('direct'),http(409));
  assert.equal(await db.task.count(),before);
  await db.taskSubmissionPolicy.create({data:{taskTypeId:typeId,restricted:true,sectionIds:[sectionId],approvalRequired:false}});
  assert.equal((await service.access(author)).canSubmit, false);
  await assert.rejects(send('direct'),http(403));
  await db.account.update({where:{id:author.id},data:{sectionId}});
  const enabled = await service.access(author);
  assert.ok(enabled.canSubmit && !enabled.approvalRequired);
  await assert.rejects(send('review'),http(409));
  assert.equal((await service.detail(root,previous.id)).status,'pending');
  await service.reject(backup,previous.id,'Replace the previous request');
  await configure([]);
  assert.equal((await service.access(author)).hasReviewer,false);
  const update = (approvalRequired:boolean) => db.taskSubmissionPolicy.update({
    where:{taskTypeId:typeId},data:{approvalRequired},
  });
  duringCreation=async()=>{await update(true);};
  await assert.rejects(send('direct'),http(409));
  assert.equal(await db.task.count(),before);
  await update(false);
  const notified=activated.length;
  const directResult=await send('direct');
  assert.equal(directResult.approval.status,'direct');
  assert.equal(activated.length,notified+2);
  const detail=await service.detail(observer,directResult.approval.id);
  assert.equal(detail.status,'direct');
  assert.equal(detail.reviewer,null);
  assert.equal(detail.canDecide,false);
  assert.equal(detail.tasks.length,2);
  assert.ok((await service.download(observer,detail.id)).bytes.equals(directFile.buffer));
  assert.equal((await service.list(observer,{status:'direct'})).total,1);
  await assert.rejects(send('direct'),http(409));
  assert.equal(await db.task.count(),before+2);
  const later={scheduleAt:new Date(Date.now()+3600000).toISOString(),timeZone:'America/Mexico_City'};
  const scheduledPreview=await hours.preview(typeId,author,directFile,later);
  const laterReview=await reviews.save(typeId,author,'Weekly and special',directFile.originalname,directFile.buffer);
  const delayed=await service.submit(typeId,author,directFile,scheduledPreview.confirmation!,laterReview,later,'direct');
  assert.equal(delayed.approval.status,'direct');
  assert.equal(activated.length,notified+2);
  assert.ok((await service.detail(author,delayed.approval.id)).tasks.every(t=>t.status==='scheduled'));
  await db.account.update({where:{id:author.id},data:{sectionId:null}});
  assert.equal((await service.access({...author,sectionId})).canSubmit,false);
  await db.taskSubmissionPolicy.update({where:{taskTypeId:typeId},data:{accountIds:[author.id]}});
  assert.equal((await service.access(author)).canSubmit,true);
});
