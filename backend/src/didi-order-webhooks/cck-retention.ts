import { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { CCK_APPLICATION_ID } from './cck-scope';

// Only serialize the short audit writes for the same order. No outbound HTTP,
// DNS lookup or compression runs while holding this transaction-scoped lock.
async function lockOrder(tx: Prisma.TransactionClient, orderId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('cck-audit:' || ${orderId}::text, 0))`;
}

function confirmedDelivery(orderId: Prisma.Sql) {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM didi_order_webhook_forward_target t
    JOIN didi_order_webhook_forward_delivery d ON d.target_id = t.id
    WHERE t.application_id = ${CCK_APPLICATION_ID}::uuid
      AND d.order_id = ${orderId} AND d.event_type = 'orderConfirm'
  )`;
}

function excluded(orderId: Prisma.Sql) {
  return Prisma.sql`(${confirmedDelivery(orderId)} OR EXISTS (
    SELECT 1 FROM cck_store_confirmation s WHERE s.order_id = ${orderId}
  ))`;
}

// Reuse the existing indexed orderConfirm metadata. A bare order ID is enough
// for a STORE_ACCEPTED notification without an orderConfirm delivery. Never
// keep a body here, and never let a later cancellation reset this exclusion.
export async function forgetCckOrder(db: PrismaService, orderId: string): Promise<void> {
  await db.$transaction(async tx => {
    await lockOrder(tx, orderId);
    await tx.$executeRaw`
      INSERT INTO cck_store_confirmation (order_id)
      SELECT ${orderId}::text WHERE NOT ${confirmedDelivery(Prisma.sql`${orderId}`)}
      ON CONFLICT DO NOTHING`;
    await tx.cckWebhookAttempt.deleteMany({ where: { orderId } });
  });
}

export async function createCancellationAttempt(
  db: PrismaService, data: Prisma.CckWebhookAttemptUncheckedCreateInput & { orderId: string },
) {
  const orderId = data.orderId;
  return db.$transaction(async tx => {
    await lockOrder(tx, orderId);
    const [row] = await tx.$queryRaw<{ blocked: boolean }[]>`
      SELECT ${excluded(Prisma.sql`${orderId}`)} AS blocked`;
    if (row.blocked) return null;
    return tx.cckWebhookAttempt.create({ data, select: { id: true } });
  });
}

// Suppress results even between outbox persistence and deletion.
export async function confirmedAuditIds(db: PrismaService): Promise<string[]> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT x.id FROM cck_webhook_attempt x
    WHERE ${excluded(Prisma.sql`x.order_id`)}`;
  return rows.map(row => row.id);
}

// Reconcile even if a process stopped between persisting a confirmation
// and deleting previous captures. A periodic cleanup never touches the outbox.
export const purgeExcludedCckAttempts = Prisma.sql`
  DELETE FROM cck_webhook_attempt a
  WHERE a.id IN (
    SELECT x.id FROM cck_webhook_attempt x
    WHERE ${excluded(Prisma.sql`x.order_id`)}
    LIMIT 2000
  )`;
