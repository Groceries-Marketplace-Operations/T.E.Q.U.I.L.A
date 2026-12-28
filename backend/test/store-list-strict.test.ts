import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { COOLDOWN_SHOPLIST_MS, fetchShopIdMap } from '../src/queue/handlers/didi-food.util';
import { unambiguousShopMappings } from '../src/shops/didi-shop-brand';

const strict = { strictInventory: true };
const row = (id: number) => ({ shop_id: id, app_shop_id: 'store-' + id });
const firstPage = Array.from({ length: 100 }, (_, i) => row(i + 1));
const ok = (data: unknown) => new Response(JSON.stringify({ errno: 0, data }));

// No live DiDi calls or real waits. Capture the attempted pages even when a retry fails.
function mockList(t: TestContext, queue: Response[]) {
  const pages: number[] = [];
  const waits: number[] = [];
  t.mock.method(globalThis, 'setTimeout', (fn: () => void, ms: number) => {
    waits.push(ms);
    queueMicrotask(fn);
    return 1;
  });
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    pages.push(JSON.parse(String(init.body)).page_no);
    const response = queue.shift();
    assert.ok(response, 'unexpected request');
    return response;
  });
  return { pages, waits };
}

test('strict inventory reads both formats in full and preserves unquoted IDs and padded store codes', async t => {
  const { pages, waits } = mockList(t, [
    ok({ shop_list: firstPage, total_cnt: '101', page_no: '1', total_page: 2 }),
    new Response('{"errno":"0","data":{"shops":[{"shop_id" : 5764608123456789123,"app_shop_id":"0007"}],"total":101,"page_no":2}}'),
  ]);
  let checks = 0;
  const directory = await fetchShopIdMap('app', 'fake', ['1'], {
    ...strict, beforePage: async () => { checks++; },
  });
  assert.equal(directory.size, 101);
  assert.equal(directory.get('5764608123456789123'), '0007');
  assert.equal(checks, 2);
  assert.deepEqual(pages, [1, 2]);
  assert.deepEqual(waits, [COOLDOWN_SHOPLIST_MS]);
});

test('strict inventory permits an explicit zero and checks equivalent redundant representations', async t => {
  const pairs = [row(1), row(2)];
  mockList(t, [
    ok({ shop_list: [], total: 0 }),
    ok({ shop_list: pairs, shops: pairs.slice().reverse(), total: 2, total_cnt: '2' }),
  ]);
  assert.equal((await fetchShopIdMap('app', 'fake', undefined, strict)).size, 0);
  assert.equal((await fetchShopIdMap('app', 'fake', undefined, strict)).size, 2);
});

test('duplicate merchant codes are kept for the catalogue to exclude only affected shops', async t => {
  mockList(t, [ok({ shops: [row(1), { ...row(1), shop_id: 2 }, row(3)], total_cnt: 3 })]);
  const directory = await fetchShopIdMap('app', 'fake', undefined, strict);
  assert.equal(directory.size, 3);
  assert.deepEqual(unambiguousShopMappings(directory), [{ shopId: '3', appShopId: 'store-3' }]);
});

test('strict inventory rejects malformed, incomplete, contradictory and duplicate rows', async t => {
  const invalid = [
    null, {}, { shop_list: [] }, { total: 0 }, { total: 1, shops: [] },
    { total: 0, shops: [row(1)] }, { total: '1.0', shops: [row(1)] },
    { total: 1, total_cnt: 2, shops: [row(1)] }, { total: 1, page_no: 2, shops: [row(1)] },
    { total: 1, total_page: 2, shops: [row(1)] }, { total: 1, shop_list: [row(1)], shops: [row(2)] },
    { total: 101, shop_list: firstPage.slice(0, 99) }, { total: 2, shops: [row(1), row(1)] },
    { total: 2, shops: [row(1), { ...row(1), app_shop_id: 'other' }] },
    ...[null, {}, row(0), row(-2), { ...row(1), shop_id: 'bad' }, { ...row(1), app_shop_id: '  ' },
      { ...row(1), app_shop_id: null }, { ...row(1), app_shop_id: false },
    ].map(shop => ({ total: 1, shops: [shop] })),
  ];
  const queue = invalid.map(ok);
  queue.push(new Response('{"errno":0,"data":{"total":1,"shops":[{"shop_id":1e19,"app_shop_id":"one"}]}}'));
  const count = queue.length;
  const { pages } = mockList(t, queue);
  for (let i = 0; i < count; i++) {
    await assert.rejects(fetchShopIdMap('app', 'fake', undefined, strict), /page 1:/, 'case ' + i);
  }
  assert.equal(pages.length, count);
});

test('strict inventory rejects unstable totals, overlapping or truncated pages, and excessive page budgets', async t => {
  const page = () => ok({ total_cnt: 101, shop_list: firstPage });
  const { pages } = mockList(t, [
    page(), ok({ total_cnt: 100, shop_list: [] }),
    page(), ok({ total_cnt: 101, shop_list: [row(1)] }),
    page(), ok({ total_cnt: 101, shop_list: [] }),
    page(), ok({ total: 100001, shops: firstPage }),
  ]);
  const read = (maxPages?: number) => fetchShopIdMap('app', 'fake', undefined, { ...strict, maxPages });
  await assert.rejects(read(), /total changed/);
  await assert.rejects(read(), /duplicate/);
  await assert.rejects(read(), /incomplete/);
  await assert.rejects(read(1), /bounded page limit/);
  await assert.rejects(read(), /bounded page limit/);
  assert.deepEqual(pages, [1, 2, 1, 2, 1, 2, 1, 1]);
});

test('10005 (string or number) and plain HTTP 429 retry the same page, each preceded by a fresh check', async t => {
  const limited = (errno: number | string) => new Response(JSON.stringify({ errno }));
  const { pages, waits } = mockList(t, [
    limited('10005'), limited(10005), ok({ total: 101, shop_list: firstPage }),
    new Response('limited', { status: 429 }), ok({ total: 101, shop_list: [row(101)] }),
    limited(10005), limited('10005'), new Response('', { status: 429 }),
  ]);
  let checks = 0;
  const read = () => fetchShopIdMap('app', 'fake', undefined, {
    ...strict, beforePage: () => { assert.equal(pages.length, checks++); },
  });
  assert.equal((await read()).size, 101);
  await assert.rejects(read(), /remained rate limited after 3 attempt/);
  assert.equal(checks, 8);
  assert.deepEqual(pages, [1, 1, 1, 2, 2, 1, 1, 1]);
  assert.deepEqual(waits, Array(6).fill(COOLDOWN_SHOPLIST_MS));
});

test('invalid JSON and upstream errors never expose the body or error message', async t => {
  mockList(t, [
    new Response('sensitive'),
    new Response('{"errno":42,"errmsg":"sensitive"}'),
    new Response('{"errno":0,"errmsg":"sensitive"}', { status: 503 }),
  ]);
  for (const pattern of [/invalid JSON/, /errno=42/, /HTTP 503/]) {
    await assert.rejects(fetchShopIdMap('app', 'fake', undefined, strict), (err: Error) => {
      assert.match(err.message, pattern);
      assert.doesNotMatch(err.message, /sensitive/);
      return true;
    });
  }
});

test('20 second deadline remains active through body consumption, caller abort propagates', async t => {
  const budget = new AbortController();
  const caller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 20_000);
    return budget.signal;
  });
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const response = ok({ total: 0, shops: [] });
    t.mock.method(response, 'text', async () => {
      budget.abort();
      assert.ok(init.signal?.aborted);
      throw new Error('sensitive');
    });
    return response;
  });
  await assert.rejects(fetchShopIdMap('app', 'fake', undefined, { ...strict, signal: caller.signal }), /timed out/);
  assert.equal(caller.signal.aborted, false);
  await assert.rejects(fetchShopIdMap('app', 'fake', undefined, {
    ...strict, signal: caller.signal, beforePage: () => caller.abort(new Error('cancelled')),
  }), /cancelled/);
});

test('cancelled body reads and lost leases cannot return or continue a partial scan', async t => {
  const caller = new AbortController();
  const response = ok({ total: 0, shops: [] });
  const { pages } = mockList(t, [response, ok({ total: 101, shops: firstPage })]);
  t.mock.method(response, 'text', async () => {
    caller.abort(new Error('cancelled by caller'));
    return '{"errno":0,"data":{"total":0,"shops":[]}}';
  });
  await assert.rejects(fetchShopIdMap('app', 'fake', undefined, {
    ...strict, signal: caller.signal,
  }), /cancelled by caller/);
  let guards = 0;
  await assert.rejects(fetchShopIdMap('app', 'fake', undefined, {
    ...strict, beforePage: () => { if (++guards === 2) throw new Error('lease lost'); },
  }), /lease lost/);
  assert.deepEqual(pages, [1, 1]);
});

test('default webhooks still resolve a target on page one without validating the rest of the directory', async t => {
  const { pages } = mockList(t, [ok({ total: 900, shop_list: firstPage })]);
  const map = await fetchShopIdMap('app', 'fake', ['5'], { maxPages: 1 });
  assert.equal(map.get('5'), 'store-5');
  assert.deepEqual(pages, [1]);
});
