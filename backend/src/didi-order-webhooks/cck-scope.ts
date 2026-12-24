import { parseJsonKeepingIds } from '../queue/handlers/didi-food.util';
import { CANCELLATION_STATUSES, OrderStatus } from './order-status';

// MX_P_CircleK. A different tenant sending to the same host must never be captured.
export const CCK_APPLICATION_ID = '4f186224-4245-45da-9939-e216a5c5a7ed';
export function captureForCck(applicationId: string, hostname: string, eventType: string) {
  return applicationId === CCK_APPLICATION_ID && hostname.toLowerCase() === 'whcck.com'
    && (eventType === 'orderCancel' || eventType === 'deliveryStatus');
}

export interface CckOrderEvent {
  orderId: string;
  eventType: string;
  kind: 'confirmed' | 'cancelled';
  appId: string | null;
}

function id(value: unknown) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return null;
  const text = String(value).trim();
  return /^\d{1,20}$/.test(text) ? text : null;
}

// DiDi order status 200 means store acceptance. The HTTP result of a POST
// and the local acceptance outcome are transport/application signals only.
export function cckOrderEvent(rawBody: Buffer): CckOrderEvent | null {
  try {
    const root = parseJsonKeepingIds(rawBody.toString('utf8'));
    const eventType = root?.type;
    if (!['orderConfirm', 'orderCancel', 'deliveryStatus'].includes(eventType)) return null;
    const orderId = id(root.data?.order_id ?? root.data?.order_info?.order_id ?? root.order_id);
    const appId = id(root.app_id);
    if (!orderId || (root.app_id !== undefined && !appId)) return null;
    if (eventType === 'orderConfirm') return { orderId, eventType, appId, kind: 'confirmed' };
    if (eventType === 'orderCancel') return { orderId, eventType, appId, kind: 'cancelled' };
    const value = root.data?.delivery_status;
    if (!Number.isInteger(value) && !(typeof value === 'string' && /^\d{3}$/.test(value))) return null;
    const status = Number(value);
    if (status === OrderStatus.STORE_ACCEPTED) return { orderId, eventType, appId, kind: 'confirmed' };
    if (status === OrderStatus.CANCEL || CANCELLATION_STATUSES.has(status)) {
      return { orderId, eventType, appId, kind: 'cancelled' };
    }
  } catch {
    // Unrecognised messages still follow their usual forwarding policy.
  }
  return null;
}
