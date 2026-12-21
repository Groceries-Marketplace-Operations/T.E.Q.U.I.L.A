import { ForbiddenException } from '@nestjs/common';
import { AccountRole, Prisma } from '@prisma/client';
import type { PermissionAccessService } from '../access-control/permission-access.service';
import type { JwtUser } from '../auth/types/jwt-user.interface';
import type { SectionAccessService } from '../sections/section-access.service';
import { BUSINESS_HOURS_HANDLER } from './business-hours';

export const BUSINESS_HOURS_PERMISSION = 'tasks.create_business_hours';

interface TaskTypeScope {
  sectionIds: string[] | null;
  businessHours: boolean;
  granted: string[];
  denied: string[];
}

interface TaskTypeDefinition {
  id?: string;
  active: boolean;
  sectionId: string;
  stepDefinitions: ReadonlyArray<{ executionType: string; handler: { name: string } | null }>;
}

// An independent hours grant must never turn the account's read-only sections
// into creation privileges, even when the caller omits the picker flag.
export async function taskTypeScope(
  user: JwtUser,
  permissions: PermissionAccessService,
  sections: SectionAccessService,
  forCreation: boolean,
  db: Prisma.TransactionClient,
): Promise<TaskTypeScope> {
  // Resolve only explicit policies. A person's own team is independent of the
  // sections they can browse, including "create in all sections".
  const policies = await db.taskSubmissionPolicy.findMany({
    where: { restricted: true },
    select: { taskTypeId: true, sectionIds: true, accountIds: true },
  });
  if (policies.length) {
    const active = await db.account.findFirst({ where: { id: user.id, deletedAt: null },
      select: { id: true, roles: true, sectionId: true } });
    if (!active) throw new ForbiddenException('Account is no longer active');
    user = { ...user, ...active };
  }
  const granted: string[] = [], denied: string[] = [];
  const create = await permissions.can(user, ['tasks.create']);
  for (const policy of policies) {
    const member = user.roles.includes(AccountRole.super_admin) || policy.accountIds.includes(user.id)
      || (user.sectionId !== null && policy.sectionIds.includes(user.sectionId));
    if (!member) denied.push(policy.taskTypeId);
    else if (create) granted.push(policy.taskTypeId);
  }
  const browse = !forCreation && !create && await permissions.can(user, ['tasks.view', 'bpo.team']);
  if (create && await permissions.can(user, ['tasks.create_all_sections'])) {
    return { sectionIds: null, businessHours: false, granted, denied };
  }
  return {
    granted, denied,
    sectionIds: create || browse ? await sections.accessibleSectionIds(user) : [],
    businessHours: await permissions.can(user, [BUSINESS_HOURS_PERMISSION]),
  };
}

export function isBusinessHoursPilot(type: TaskTypeDefinition) {
  const [step] = type.stepDefinitions;
  return type.active && type.stepDefinitions.length === 1 && step.executionType === 'automatic'
    && step.handler?.name === BUSINESS_HOURS_HANDLER;
}

export function assertTaskInScope(scope: TaskTypeScope, type: TaskTypeDefinition) {
  if (type.id && scope.denied.includes(type.id)) throw new ForbiddenException('You do not have access to this task type');
  if (type.id && scope.granted.includes(type.id)) return 'section';
  if (scope.sectionIds === null || scope.sectionIds.includes(type.sectionId)) return 'section';
  if (scope.businessHours && isBusinessHoursPilot(type)) return 'business-hours';
  throw new ForbiddenException('You do not have access to this task type');
}
