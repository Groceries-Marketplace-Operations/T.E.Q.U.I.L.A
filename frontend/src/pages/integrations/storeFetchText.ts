import type { Lang } from '../../i18n';
import type { StoreFetchCounts } from './storeFetchReview';

const es = {
  freshness: 'Verificación de tiendas', verified: 'Verificadas en 24 h', older: 'Hace más de 24 h', awaiting: 'Sin confirmar',
  lastFull: 'Última descarga completa de la app', seeStores: 'Ver tiendas', onlyPending: 'Solo marcas con tiendas sin confirmar',
  checkedAt: 'Última revisión', confirmedAt: 'Última confirmación', reason: 'Resultado', shop: 'Tienda',
  search: 'Buscar por nombre, Shop ID o App Shop ID', refreshList: 'Actualizar lista', noMatches: 'Sin tiendas para este filtro.',
  noData: 'Sin datos', noCheck: 'Sin revisión', noConfirmation: 'Sin confirmación',
  transient: 'Fallo temporal', auth: 'Autorización pendiente', limited: 'Límite de DiDi',
  invalid: 'Datos inválidos', mapping: 'Conflicto de ID', missing: 'Ausente del listado', otherBrand: 'Otra marca',
  explanation: 'Una tienda puede quedar sin confirmar por una revisión fallida o porque aún no se ha consultado. Se muestra por separado su última confirmación.',
  partial: 'Actualización parcial', review: 'Marcas por revisar', inspect: 'Ver marca',
  pending: 'Pendientes de confirmar en esta marca', kept: 'La falta de confirmación no da de baja ninguna tienda.',
  scope: 'Los datos de una aplicación compartida pueden repetirse en varias marcas.',
  failures: 'Detalles sin confirmar en la app', recovered: 'Recuperadas al reintentar', rateLimited: 'Límite de consultas',
  unverified: 'De esos, sin Brand ID verificable', otherBrands: 'De otras marcas', retries: 'Consultas con reintentos o límites',
  countryUpdate: 'Última actualización completa del país', noUpdate: 'Sin actualización completa en el historial reciente',
  priorCountry: 'Última ejecución del país con incidencias',
  local: 'Tiendas registradas', registered: 'Incluye marcas pausadas y tiendas por verificar',
  check: 'Revisar', operational: 'Estado de la actualización', idle: 'Sin ejecución activa', running: 'En curso',
  latest: 'Última ejecución', brands: 'Marcas completas', stores: 'Tiendas confirmadas',
  directory: 'DiDi devolvió una lista de tiendas incompleta o inválida. Vuelve a consultarla.',
  scheduled: 'Programada', country: 'Manual por país', brand: 'Manual por marca', unscheduled: 'Otra ejecución',
  stop: 'Se detuvo la ejecución. Revisa las marcas pendientes antes de volver a iniciarla.',
  stopped: 'Detenida manualmente', authorization: 'Revisa la autorización de la aplicación.',
  emergency: 'Actualización aplazada por una emergencia activa. Reintenta cuando termine.',
  authorizationFailures: 'Fallos de autorización en la app',
  conflicts: 'Tiendas sin publicar por conflictos de ID', checkIds: 'Revisa los valores de Shop ID y App Shop ID.',
  stale: 'El vínculo de la marca cambió. Actualiza la página antes de continuar.',
  throttled: 'DiDi limitó las consultas. Espera antes de reintentar.', timeout: 'Se agotó el tiempo de espera.',
  details: 'Faltan detalles de la aplicación.', incomplete: 'Revisa la configuración y vuelve a intentar la consulta.',
  loadError: 'No se pudo actualizar la vista. Los datos anteriores pueden estar desactualizados.',
  actionError: 'No se pudo completar la acción.', retry: 'Reintentar', refresh: 'Actualización de pantalla cada 4 s',
};

export const storeFetchText: Record<Lang, typeof es> = {
  es,
  en: {
    freshness: 'Store verification', verified: 'Verified in 24 h', older: 'Over 24 h ago', awaiting: 'Unconfirmed',
    lastFull: 'Last complete app download', seeStores: 'View stores', onlyPending: 'Only brands with unconfirmed stores',
    checkedAt: 'Last check', confirmedAt: 'Last confirmation', reason: 'Result', shop: 'Store',
    search: 'Search by name, Shop ID or App Shop ID', refreshList: 'Refresh list', noMatches: 'No matching stores.',
    noData: 'No data', noCheck: 'Never checked', noConfirmation: 'Not confirmed',
    transient: 'Temporary error', auth: 'Authorization needed', limited: 'DiDi rate limit',
    invalid: 'Invalid data', mapping: 'Conflicting IDs', missing: 'Missing from list', otherBrand: 'Other brand',
    explanation: 'Unconfirmed stores have either not been checked or their latest check failed. Their last confirmation is shown separately.',
    partial: 'Partial update', review: 'Brands to review', inspect: 'View brand',
    pending: 'Awaiting confirmation for this brand', kept: 'Missing confirmation does not deactivate a store.',
    scope: 'Shared application counts may repeat across brands.',
    failures: 'Unconfirmed app details', recovered: 'Recovered on retry', rateLimited: 'Rate limited',
    unverified: 'Of these, no verifiable Brand ID', otherBrands: 'Other brands', retries: 'Retries or rate limits',
    countryUpdate: 'Last complete country update', noUpdate: 'No complete update in recent history',
    priorCountry: 'Last country run had issues',
    local: 'Registered stores', registered: 'Includes paused brands and stores awaiting verification',
    check: 'Review', operational: 'Update status', idle: 'No active run', running: 'Running',
    latest: 'Latest run', brands: 'Complete brands', stores: 'Confirmed stores',
    directory: 'DiDi returned an incomplete or invalid store list. Fetch it again.',
    scheduled: 'Scheduled', country: 'Manual by country', brand: 'Manual by brand', unscheduled: 'Other run',
    stop: 'Run stopped. Review pending brands before restarting.',
    stopped: 'Stopped manually', authorization: 'Check application authorization.',
    emergency: 'Update deferred due to an active emergency. Retry when it ends.',
    authorizationFailures: 'App authorization failures',
    conflicts: 'Stores not saved due to ID conflicts', checkIds: 'Check the Shop ID and App Shop ID values.',
    stale: 'The brand link changed. Refresh the page before continuing.',
    throttled: 'DiDi limited requests. Wait before retrying.', timeout: 'Request timed out.',
    details: 'Some application details are missing.', incomplete: 'Check the settings and retry the request.',
    loadError: 'Unable to refresh this view. Previous data may be outdated.',
    actionError: 'Unable to complete this action.', retry: 'Retry', refresh: 'Display refreshes every 4 s',
  },
  'zh-CN': {
    freshness: '门店验证', verified: '24 小时内已验证', older: '超过 24 小时', awaiting: '未确认',
    lastFull: '上次完整下载应用数据', seeStores: '查看门店', onlyPending: '只显示有未确认门店的品牌',
    checkedAt: '上次检查', confirmedAt: '上次确认', reason: '结果', shop: '门店',
    search: '按名称、Shop ID 或 App Shop ID 搜索', refreshList: '刷新列表', noMatches: '没有匹配的门店。',
    noData: '暂无数据', noCheck: '尚未检查', noConfirmation: '尚未确认',
    transient: '临时故障', auth: '需要授权', limited: '滴滴限流',
    invalid: '无效数据', mapping: 'ID 冲突', missing: '列表中未找到', otherBrand: '其他品牌',
    explanation: '未确认门店是尚未检查或最近一次检查失败的门店。上次确认时间单独显示。',
    partial: '部分更新', review: '待核查品牌', inspect: '查看品牌',
    pending: '待确认归属此品牌的门店', kept: '缺少确认不会停用门店。',
    scope: '多个品牌共用应用时，应用统计可能重复。',
    failures: '应用内未确认的门店详情', recovered: '重试成功', rateLimited: '请求受限',
    unverified: '其中缺少可核实的品牌 ID', otherBrands: '其他品牌', retries: '重试或限流记录',
    countryUpdate: '上次全国完整更新', noUpdate: '近期没有完整更新记录',
    priorCountry: '上次全国执行存在问题',
    local: '已登记门店', registered: '包括已暂停品牌和待核实门店',
    check: '待核查', operational: '更新状态', idle: '无正在运行的任务', running: '运行中',
    latest: '最近执行', brands: '已完成品牌', stores: '已确认门店',
    directory: '滴滴返回的门店列表不完整或无效，请重新获取。',
    scheduled: '定时执行', country: '按国家手动执行', brand: '按品牌手动执行', unscheduled: '其他任务',
    stop: '任务已停止，请在重新启动前检查待处理的品牌。',
    stopped: '手动停止', authorization: '请检查应用授权。',
    emergency: '因紧急状态暂缓更新，请在结束后重试。',
    authorizationFailures: '应用授权失败',
    conflicts: '因 ID 冲突未保存的门店', checkIds: '请检查 Shop ID 和 App Shop ID。',
    stale: '品牌关联已变更。请刷新页面后继续。',
    throttled: '滴滴已限制请求，请稍后重试。', timeout: '请求超时。',
    details: '部分应用详情缺失。', incomplete: '请检查设置后重试。',
    loadError: '页面刷新失败，之前的数据可能已过期。',
    actionError: '操作失败。', retry: '重试', refresh: '每 4 秒刷新一次页面',
  },
};

export function applicationCounts(counts: StoreFetchCounts, labels: typeof es) {
  return [
    [labels.failures, counts.detailFailures], [labels.unverified, counts.unverified],
    [labels.authorizationFailures, counts.authorizationFailures],
    [labels.rateLimited, counts.rateLimited], [labels.recovered, counts.recovered],
    [labels.otherBrands, counts.otherBrands],
  ].filter(([, value]) => typeof value === 'number' && value > 0)
    .map(([label, value]) => `${label} ${value}`).join(' · ');
}

export function checkReason(reason: string | null, labels: typeof es) {
  switch (reason) {
    case 'transient': return labels.transient;
    case 'authorization': return labels.auth;
    case 'limited': return labels.limited;
    case 'invalid': return labels.invalid;
    case 'mapping': return labels.mapping;
    case 'missing': return labels.missing;
    case 'other_brand': return labels.otherBrand;
    case null: return labels.noCheck;
    default: return labels.noConfirmation;
  }
}
