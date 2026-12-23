import { Prisma } from '@prisma/client';
import { isDeepStrictEqual } from 'node:util';
import { JwtUser } from '../auth/types/jwt-user.interface';

export type Actor = Pick<JwtUser, 'id' | 'email'>;
const fields = {
  sftp: ['applicationId', 'sftpApplicationId', 'fileRegex', 'maxFileAgeMinutes', 'delimiter',
    'hasHeader', 'renameFile', 'renameRegex', 'renameReplacement', 'convertEncoding',
    'sourceEncoding', 'shopSource', 'shopRegex', 'mapping', 'schedules', 'timeZone', 'active', 'additionalProducts'],
  cr: ['crAlertsEnabled', 'crBaselineCancelRate', 'crDeviationPoints', 'crMinOrders',
    'crAutoClosureEnabled', 'crAutoClosureThreshold', 'crAutoClosureMinOrders', 'crAutoClosureConsecutiveCancellations',
    'crStallClosureEnabled', 'crStallMinOrders', 'crStallMinutes'],
};
type Section = keyof typeof fields;

export async function recordChanges(tx: Prisma.TransactionClient, section: Section, brandId: string,
  actor: Actor, before: object | null, after: object) {
  const changes: Prisma.InputJsonObject[] = [];
  for (const field of fields[section]) {
    const previous = before ? Reflect.get(before, field) ?? null : null;
    const current = Reflect.get(after, field) ?? null;
    if (!isDeepStrictEqual(previous, current)) changes.push({ field, previous, current });
  }
  if (changes.length) await tx.brandConfigChange.create({
    data: { brandId, section, actorId: actor.id, actorEmail: actor.email, changes },
  });
}

export async function changeHistory(db: Prisma.TransactionClient, section: Section, brandId: string, page: number) {
  const rows = await db.brandConfigChange.findMany({
    where: { brandId, section }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, createdAt: true, actorEmail: true, changes: true },
    skip: (page - 1) * 10, take: 11,
  });
  return { items: rows.slice(0, 10), hasMore: rows.length > 10 };
}
