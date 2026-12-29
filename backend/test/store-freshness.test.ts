import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { StoreFreshnessService, Observation } from '../src/catalog/store-freshness.service';
import { DidiReadBudget } from '../src/shops/didi-read-budget';

test('noncritical workers share an app budget, separate endpoints and release after failure', async () => {
  // Isolate the in-flight caps from the independently tested request pacing.
  const limiter = new DidiReadBudget(5, 0, 0);
  let current = 0, peak = 0;
  const jobs = Array.from({length: 23}, (_, i) => limiter.read('one', 'detail', async () => {
    peak = Math.max(peak, ++current);
    await new Promise(resolve => setImmediate(resolve));
    current--;
    if (!i) throw new Error('failed');
  }));
  const all = await Promise.allSettled(jobs);
  assert.equal(all.filter(x => x.status === 'rejected').length, 1);
  assert.equal(peak, 6);
  assert.equal(current, 0);
  const times: number[] = [];
  await Promise.all([1,2,3].map(() => limiter.read('one','list',async () => { times.push(Date.now()); })));
  assert.ok(times[2]-times[0] >= 9);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(limiter.read('one', 'auth', async () => {}, controller.signal));
});

const url = process.env.CATALOG_TEST_DATABASE_URL;
test('PostgreSQL verifies coverage, retries eligible tuples only and invalidates stale links', {
  skip: !url || !/^postgresql:\/\/[^/]+@127\.0\.0\.1:\d+\/audit28$/.test(url) ? 'Requires isolated local audit28' : false,
}, async t => {
  const db = new PrismaClient({datasources:{db:{url}}});
  t.after(() => db.$disconnect());
  const rollback = new Error('end test');
  await assert.rejects(db.$transaction(async tx => {
    const h = new StoreFreshnessService(tx as never);
    const a = await tx.application.create({ data:{appName:randomUUID(),appSecret:'fixture',appId:randomUUID(),country:'MX'} });
    const b = await tx.brand.create({data:{brandId:randomUUID(),brandName:randomUUID(),country:'MX',kaType:'KA', applicationId:a.id}});
    const scope = {...b,application:a};
    await tx.autoFetchPool.create({data:{kind:'stores',country:'MX',name:'fixture',timezone:'America/Mexico_City',nextRunAt:new Date()}});
    const stores = Array.from({length:4},(_,i)=>({shopId:randomUUID(),appShopId:'0'+i,brandId:b.id}));
    await tx.shop.createMany({data:stores});
    const yesterday = new Date(Date.now() - 26*3600_000);
    const now = new Date(Date.now()-48*60_000);
    const scan = new Map<string,Observation>();
    for (const row of stores) scan.set(row.shopId,{...row,brandId:b.brandId,at:yesterday,reason:'confirmed'});
    await h.application(a.id,a.appId,yesterday,4,0);
    await h.record(tx,scope,stores,scan,yesterday);
    assert.equal((await h.summary()).get(b.id)?.stale,4);
    const reasons=['transient','authorization','confirmed','missing'];
    stores.forEach((row,i) => scan.set(row.shopId,{...row,brandId:b.brandId,at:now,reason:reasons[i]}));
    await h.application(a.id,a.appId,now,4,3);
    await h.record(tx,scope,stores,scan,now);
    const pending=await h.pending();
    assert.equal(pending.length,1);
    const check = await h.stillPending(tx,pending,b.brandId,a.appId);
    assert.equal(check.length,1);
    assert.equal(check[0].shopId,stores[0].shopId);
    const updated = (await h.summary()).get(b.id)!;
    assert.equal(updated.verified,1);
    assert.equal(updated.stale,3);
    assert.equal(updated.lastFull?.getTime(),yesterday.getTime());
    scan.set(stores[0].shopId,{...stores[0],brandId:b.brandId,at:new Date(),reason:'confirmed'});
    await h.record(tx,scope,check,scan,new Date(),true);
    assert.equal((await h.stillPending(tx,pending,b.brandId,a.appId)).length,0);
    assert.equal((await h.summary()).get(b.id)?.verified,2);
    await tx.shop.update({where:{shopId:stores[0].shopId},data:{appShopId:'replacement'}});
    const details = await h.details(b.id) as Array<{confirmedAt:Date|null;appShopId:string}>;
    assert.equal(details.find(d=>d.appShopId==='replacement')?.confirmedAt,null);
    throw rollback;
  },{timeout:10000}),e=>e===rollback);
});
