import assert from 'node:assert/strict';
import test from 'node:test';
import { confirmationPhrase, registrationBrands, shopNotFound } from '../src/pages/integrations/didi-binding-registration.ts';

test('only shop-not-found responses explain a Bind rejection, not other 10001 failures', () => {
  const msg = 'get shop brief list error, shop not existed (errno=10001)';
  assert.equal(shopNotFound('bind', msg), true);
  assert.equal(shopNotFound('bind', 'timeout (errno=10001)'), false);
  assert.equal(shopNotFound('unbind', msg), false);
  assert.equal(shopNotFound('bind', null), false);
});

const appId = '5764000000000000001';
const brand = { id: 'brand-uuid', brandId: '5764000000000000002', brandName: 'Marca nueva' };
const page = {
  source: 'local', application: { id: 'app-uuid', appId }, guards: { canBind: true },
  registrationBrands: [brand], shops: [],
};

test('a brand without shops is selectable for its application only', () => {
  assert.deepEqual(registrationBrands('bind', 'app-uuid', page), [brand]);
  assert.equal(registrationBrands('bind', 'other-app', page), undefined);
  assert.equal(registrationBrands('bind', 'app-uuid', { ...page, source: 'remote' }), undefined);
  assert.equal(registrationBrands('unbind', 'app-uuid', page), undefined);
});

test('a disabled binding, missing grant or unavailable catalogue never grants registration', () => {
  assert.equal(registrationBrands('bind', 'app-uuid', { ...page, guards: { canBind: false } }), undefined);
  assert.equal(registrationBrands('bind', 'app-uuid', { ...page, registrationBrands: undefined }), undefined);
  assert.equal(registrationBrands('bind', 'app-uuid'), undefined);
  assert.deepEqual(registrationBrands('bind', 'app-uuid', { ...page, registrationBrands: [] }), []);
});

test('Bind confirms the exact external brand, app and batch without rounding IDs', () => {
  const args = ['bind', 12, 'production', appId, undefined, 'A0123456789B'];
  const ordinary = 'PRODUCCION VINCULAR 12 TIENDAS APP_ID 5764000000000000001 LOTE A0123456789B';
  assert.equal(confirmationPhrase(...args), ordinary);
  assert.equal(confirmationPhrase(...args, brand.brandId), ordinary + ' MARCA 5764000000000000002');
  assert.notEqual(confirmationPhrase(...args, brand.brandId), confirmationPhrase(...args, '5764000000000000003'));
  assert.equal(confirmationPhrase('bind', 1, 'test', appId, undefined, undefined, brand.brandId),
    'VINCULAR 1 TIENDAS MARCA 5764000000000000002');
});

test('registration leaves single and batch Unbind unchanged', () => {
  assert.equal(confirmationPhrase('unbind', 1, 'production', appId, '5764000000000000010', undefined, brand.brandId),
    'PRODUCCION DESVINCULAR 1 TIENDAS APP_ID 5764000000000000001 SHOP_ID 5764000000000000010');
  assert.equal(confirmationPhrase('unbind', 2, 'production', appId, undefined, 'ABC', brand.brandId),
    'PRODUCCION DESVINCULAR 2 TIENDAS APP_ID 5764000000000000001 LOTE ABC');
});
