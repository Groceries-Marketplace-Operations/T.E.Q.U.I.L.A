import { AutoOpenStatus } from '@prisma/client';

export const OPEN_ISSUES = ['failed', 'closed', 'unverified', 'configuration'];

type NotificationRun = {
  brandName: string;
  shopsFailed: number;
  shopsUnverified?: number | null;
  errorMessage: string | null;
};

export interface AutoOpenIssue {
  reason: string;
  code: string | null;
  _count: { _all: number };
}

interface NotificationInput {
  executionId: string;
  poolId: string;
  poolName: string;
  country: string;
  dryRun: boolean;
  status: AutoOpenStatus;
  totalBrands: number;
  brandsCompleted: number;
  totalShops: number;
  shopsOpened: number;
  shopsWouldOpen: number;
  shopsSkippedEmergency: number;
  shopsSkippedCrClosure: number;
  shopsFailed: number;
  shopsUnverified: number;
  startedAt: Date | null;
  finishedAt: Date | null;
  frontendUrl: string;
  brandRuns: NotificationRun[];
  causes: AutoOpenIssue[];
}

const CLOCKS: Record<string, [string, string]> = {
  CO: ['America/Bogota', 'Bogotá'],
  MX: ['America/Mexico_City', 'CDMX'],
  CR: ['America/Costa_Rica', 'San José'],
};

function windowLabel(country: string, start: Date | null, end: Date | null) {
  if (!start || !end) return '';
  const [timeZone, city] = CLOCKS[country] ?? ['UTC', 'UTC'];
  const date = new Intl.DateTimeFormat('es-MX', { timeZone, day: '2-digit', month: 'short' });
  const clock = new Intl.DateTimeFormat('es-MX', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const seconds = Math.max(0, Math.round((end.getTime() - start.getTime()) / 1000));
  const endDay = date.format(end) === date.format(start) ? '' : date.format(end) + ' ';
  return `${date.format(start)} · ${clock.format(start)}–${endDay}${clock.format(end)} ${city} · ${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

function label(text: string) {
  return Array.from(text.replace(/[\s*<>`@\[\]]+/g, ' ').trim()).slice(0, 40).join('');
}

export function autoOpenLink(frontendUrl: string, poolId: string, executionId: string, issues = false) {
  const params = new URLSearchParams({ poolId, executionId });
  if (issues) params.set('outcome', 'issues');
  return `${frontendUrl.replace(/\/$/, '')}/integrations/auto-open?${params}`;
}

const issueNames: Record<string, string> = {
  guard: 'control interno', auth: 'autenticación', request: 'solicitud', auth_cooldown: 'pausa de autenticación',
  no_ack: 'sin acuse', biz_closed: 'siguen cerradas', verify_auth: 'autenticación al verificar',
  identity: 'IDs inconsistentes', detail: 'consulta de estado', unknown_status: 'estado desconocido',
  configuration: 'configuración',
};

export function describeIssue(reason: string, code?: string | null) {
  if (code === '10005' || code === 'HTTP 429') return 'límite temporal de DiDi ' + code;
  if (code === 'HTTP 401' || code === 'HTTP 403') return 'autorización rechazada ' + code;
  if (code === 'HTTP 408' || /^HTTP 5\d\d$/.test(code ?? '')) return 'respuesta temporal de DiDi ' + code;
  if (!code && (reason === 'auth' || reason === 'verify_auth')) return 'autenticación sin confirmar';
  return (issueNames[reason] ?? 'otra causa') + (code ? ' ' + label(code) : '');
}

export function buildAutoOpenCountryNotification(input: NotificationInput) {
  const mode = input.dryRun ? 'DRY RUN' : 'LIVE';
  const ok = input.status === 'done';
  const candidates = input.shopsWouldOpen;
  const confirmed = input.shopsOpened;
  const percentage = candidates ? ` (${(100 * confirmed / candidates).toFixed(1)}%)` : '';
  const noApp = input.brandRuns.filter(brand => brand.errorMessage === 'No active application linked').length;
  const brands = input.brandRuns.map(brand => ({
    name: brand.brandName, count: brand.shopsFailed + (brand.shopsUnverified ?? 0),
  })).filter(brand => brand.count > 0).sort((a, b) => b.count - a.count)
    .slice(0, 3).map(brand => `${label(brand.name)} (${brand.count})`);
  // Counts come from the entire execution, never the capped sample in shopErrors.
  const causes = [...input.causes].sort((a, b) => b._count._all - a._count._all)
    .slice(0, 3).map(row => `${describeIssue(row.reason, row.code)} (${row._count._all})`);
  const issues = input.shopsFailed + input.shopsUnverified;
  return {
    text: [
      `${ok ? '✅' : '⚠️'} **Auto Open Stores · ${input.country} · ${mode}**`,
      `${label(input.poolName)} · ${windowLabel(input.country, input.startedAt, input.finishedAt)}`,
      input.dryRun ? `Simulación · ${candidates} candidatas de ${input.totalShops} tiendas · sin envíos`
        : candidates ? `**${confirmed}/${candidates} abiertas confirmadas${percentage}**` : 'Sin tiendas candidatas',
      `${input.totalShops} tiendas · ${input.shopsFailed} fallidas · ${input.shopsUnverified} sin confirmar`,
      `Protegidas · ${input.shopsSkippedCrClosure} por CR · ${input.shopsSkippedEmergency} por emergencia`,
      `Marcas finalizadas ${input.brandsCompleted}/${input.totalBrands} · ${noApp} sin aplicación activa`,
      causes.length ? 'Principales causas · ' + causes.join(' · ') : '',
      brands.length ? 'Más incidencias · ' + brands.join(' · ') : '',
      issues ? 'Ver incidencias y descargar Excel' : 'Ver ejecución',
      autoOpenLink(input.frontendUrl, input.poolId, input.executionId, issues > 0),
    ].filter(Boolean).join('\n'),
  };
}

export function stalledOpeningNotice(input: Pick<NotificationInput, 'poolId' | 'executionId' | 'country' | 'frontendUrl' | 'poolName' | 'dryRun'>,
  lastProgress: Date, now: Date) {
  const minutes = Math.floor((now.getTime() - lastProgress.getTime()) / 60_000);
  return { text: [
    `⚠️ **Auto Open · ${input.country} · ${input.dryRun ? 'DRY RUN' : 'LIVE'}**`,
    `${label(input.poolName)} lleva ${minutes} min sin registrar avance.`,
    'Verifica el estado antes de volver a ejecutar.',
    autoOpenLink(input.frontendUrl, input.poolId, input.executionId),
  ].join('\n') };
}
