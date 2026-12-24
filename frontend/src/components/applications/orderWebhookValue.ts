import type { Country } from '../../types';
import client from '../../api/client';

export interface ValueFilters {
  from: string;
  to: string;
  country: Country | '';
  applicationId: string;
  shop: string;
}
export interface ValueRow {
  currency: string;
  orders: number;
  pricedOrders: number;
  value: string | null;
  average: string | null;
  completedOrders: number;
  completedValue: string | null;
  cancelledOrders: number;
  cancelledValue: string | null;
  unresolvedValue: string | null;
  realPriceOrders: number;
  realPrice: string | null;
  realPayPriceOrders: number;
  realPayPrice: string | null;
}
export interface ConfirmedValues {
  from: string;
  to: string;
  timezone: string;
  hasFulfilment: boolean;
  currencies: ValueRow[];
  applications: (ValueRow & { applicationId: string; applicationName: string })[];
}

export function getConfirmedValues(filters: ValueFilters, signal: AbortSignal) {
  const { country, applicationId, shop, from, to } = filters;
  return client.get<ConfirmedValues>('/order-webhook/events/confirmed-value', {
    params: { from, to, applicationId: applicationId || undefined, country: country || undefined, shop: shop || undefined },
    signal,
  }).then(response => response.data);
}

export function localDay(now = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

export function dayRange(period: 'today' | 'yesterday' | 'week' | 'month') {
  const today = localDay();
  const prior = (days: number) => {
    const date = new Date(today + 'T00:00:00Z');
    date.setUTCDate(date.getUTCDate() - days);
    return date.toISOString().slice(0, 10);
  };
  if (period === 'yesterday') return { from: prior(1), to: prior(1) };
  return { from: period === 'week' ? prior(6) : period === 'month' ? today.slice(0, 8) + '01' : today, to: today };
}
