import type { DidiStoreBindingAction, DidiStoreBindingShopsResponse } from '../../types';

export function shopNotFound(action: DidiStoreBindingAction, message?: string | null) {
  return action === 'bind' && /shop not existed\s*\(errno=10001\)/i.test(message ?? '');
}

// Only the server's list for the verified application may supply a target.
// The paged shop catalogue omits brands that do not have any stores yet.
export function registrationBrands(
  operation: DidiStoreBindingAction,
  applicationId: string,
  response?: DidiStoreBindingShopsResponse,
) {
  if (operation !== 'bind' || !applicationId || response?.source !== 'local'
    || response.application?.id !== applicationId || !response.guards?.canBind) return undefined;
  return response.registrationBrands;
}

export function confirmationPhrase(
  operation: DidiStoreBindingAction,
  count: number,
  environment?: string,
  appId?: string,
  shopId?: string,
  batchFingerprint?: string,
  registrationBrandExternalId?: string,
) {
  const action = `${operation === 'bind' ? 'VINCULAR' : 'DESVINCULAR'} ${count} TIENDAS`;
  const suffix = operation === 'bind' && registrationBrandExternalId ? ` MARCA ${registrationBrandExternalId}` : '';
  if (environment !== 'production') return action + suffix;
  return operation === 'unbind' && count === 1
    ? `PRODUCCION ${action} APP_ID ${appId ?? ''} SHOP_ID ${shopId ?? ''}`
    : `PRODUCCION ${action} APP_ID ${appId ?? ''} LOTE ${batchFingerprint ?? ''}${suffix}`;
}
