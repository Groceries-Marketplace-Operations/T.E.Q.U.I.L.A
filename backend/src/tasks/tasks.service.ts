import { BadRequestException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { AccountRole, Country, ExecutionType, FormFieldTipo, Prisma, StepFailureReason, StepStatus, TaskPriority, TaskStatus } from '@prisma/client';
import { stat } from 'fs/promises';
import { join } from 'path';
import { PrismaService } from '../prisma/prisma.service';
import { TaskEngineService } from './task-engine.service';
import { BUSINESS_HOURS_HANDLER } from './business-hours';
import type { HoursProgress } from './hours-recovery';
import { CreateTaskDto } from './dto/create-task.dto';
import { JwtUser } from '../auth/types/jwt-user.interface';
import { TaskValidationService } from './task-validation.service';
import { isHoursUpload, reserveScheduledUploads } from './scheduled-uploads';
import { HoursReviewService } from './special-hours-review.service';
import { SectionAccessService } from '../sections/section-access.service';
import { StoreOnboardingLifecycleService } from '../store-onboarding/store-onboarding-lifecycle.service';
import {
  buildCreateStoresWorkbook,
  isCreateStoresCompletionResult,
  isAllowedCreateStoresXlsxMime,
  MAX_CREATE_STORES_IMPORT_BYTES,
  parseCreateStoresCompletion,
  parseCreateStoresWorkbook,
  requiresCreateStoresCompletion,
} from './create-stores-completion';
import {
  buildCreateBrandWorkbook,
  isAllowedCreateBrandXlsxMime,
  isCreateBrandCompletionResult,
  MAX_CREATE_BRAND_IMPORT_BYTES,
  parseCreateBrandCompletion,
  parseCreateBrandWorkbook,
  requiresCreateBrandCompletion,
} from './create-brand-completion';

const TASK_INCLUDE = {
  taskType: { select: { id: true, name: true, sectionId: true } },
  brand: { select: { id: true, brandId: true, brandName: true, country: true } },
  createdBy: { select: { id: true, name: true, email: true } },
  assignmentDelays: {
    orderBy: { recordedAt: 'desc' as const },
    include: {
      account: { select: { id: true, name: true } },
      replacementAccount: { select: { id: true, name: true } },
    },
  },
  stepInstances: {
    orderBy: { stepDefinition: { order: 'asc' as const } },
    include: {
      stepDefinition: {
        select: {
          id: true,
          name: true,
          order: true,
          executionType: true,
          assignmentStrategy: true,
          action: true,
          handler: { select: { name: true } },
        },
      },
      assignedTo: { select: { id: true, name: true, email: true } },
    },
  },
  formValues: {
    include: {
      formField: { select: { id: true, label: true, tipo: true } },
      brand: { select: { id: true, brandId: true, brandName: true } },
      shop: { select: { id: true, shopId: true, appShopId: true } },
    },
  },
  taskShops: { include: { shop: { select: { id: true, shopId: true, appShopId: true } } } },
} as const;

// Task lists only render the step status, active step and assignee. Notes,
// results and form payloads stay in the detail query so large execution logs
// are not transferred on every Tasks, Dashboard and Brand request.
const TASK_LIST_INCLUDE = {
  taskType: { select: { id: true, name: true, sectionId: true } },
  brand: { select: { id: true, brandId: true, brandName: true, country: true } },
  createdBy: { select: { id: true, name: true, email: true } },
  stepInstances: {
    orderBy: { stepDefinition: { order: 'asc' as const } },
    select: {
      id: true,
      status: true,
      assignedToId: true,
      dueAt: true,
      assignedAt: true,
      stepDefinition: {
        select: {
          id: true,
          name: true,
          order: true,
          executionType: true,
          assignmentStrategy: true,
        },
      },
      assignedTo: { select: { id: true, name: true, email: true } },
    },
  },
} as const;

interface TaskFormFieldDefinition {
  id: string;
  label: string;
  tipo: FormFieldTipo;
  required: boolean;
  multiple: boolean;
}

interface TaskFormValueInput {
  formFieldId: string;
  value?: string;
  brandId?: string;
  shopId?: string;
}

const TASK_IMAGE_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:jpe?g|png)$/i;

function formValueKey(field: TaskFormFieldDefinition, input: TaskFormValueInput): string | null {
  if (field.tipo === FormFieldTipo.select_brand || field.tipo === FormFieldTipo.multiple_brands) {
    return input.brandId?.trim() || null;
  }
  if (field.tipo === FormFieldTipo.select_store) return input.shopId?.trim() || null;
  return input.value?.trim() || null;
}

async function validateTaskFormValues(
  fields: TaskFormFieldDefinition[],
  inputs: TaskFormValueInput[] = [],
) {
  const fieldsById = new Map(fields.map(field => [field.id, field]));
  const valuesByField = new Map<string, Set<string>>();

  for (const input of inputs) {
    const field = fieldsById.get(input.formFieldId);
    if (!field) {
      throw new BadRequestException(`Form field ${input.formFieldId} does not belong to the selected task type`);
    }

    const valueKey = formValueKey(field, input);
    if (!valueKey) throw new BadRequestException(`Form field "${field.label}" does not contain a value`);

    const values = valuesByField.get(field.id) ?? new Set<string>();
    const acceptsMultiple = field.multiple || field.tipo === FormFieldTipo.multiple_brands;
    if (values.size > 0 && !acceptsMultiple) {
      throw new BadRequestException(`Form field "${field.label}" was submitted more than once`);
    }
    if (values.has(valueKey)) {
      throw new BadRequestException(`Form field "${field.label}" contains a duplicate value`);
    }
    values.add(valueKey);
    valuesByField.set(field.id, values);
  }

  const missing = fields
    .filter(field => field.required && !valuesByField.get(field.id)?.size)
    .map(field => field.label);
  if (missing.length) {
    throw new BadRequestException(`Required form fields are missing: ${missing.join(', ')}`);
  }

  for (const field of fields.filter(item => item.tipo === FormFieldTipo.image)) {
    const imageInputs = inputs.filter(input => input.formFieldId === field.id);
    for (const imageInput of imageInputs) {
      const filename = imageInput.value?.trim() ?? '';
      if (!TASK_IMAGE_FILE.test(filename)) {
        throw new BadRequestException(`Image field "${field.label}" must reference a validated JPG, JPEG or PNG upload`);
      }
      const metadata = await stat(join(process.cwd(), 'uploads', 'task-assets', filename)).catch(() => null);
      if (!metadata?.isFile()) {
        throw new BadRequestException(`Image upload for "${field.label}" was not found; upload the image again`);
      }
    }
  }
}

@Injectable()
export class TasksService {
  constructor(
    private prisma: PrismaService,
    private engine: TaskEngineService,
    private validation: TaskValidationService,
    private sectionAccess: SectionAccessService,
    @Optional() private storeOnboardingLifecycle?: StoreOnboardingLifecycleService,
    private readonly hoursReview?: HoursReviewService,
  ) {}

  // ── Create task ───────────────────────────────────────────────────────────

  async create(dto: CreateTaskDto, user: JwtUser) {
    await this.validation.assertTaskTypeAccess(dto.taskTypeId, user);
    const createdById = user.id;
    const taskType = await this.prisma.taskType.findUnique({
      where: { id: dto.taskTypeId },
      include: {
        formFields: {
          orderBy: { order: 'asc' },
          select: { id: true, label: true, tipo: true, required: true, multiple: true },
        },
        stepDefinitions: {
          orderBy: { order: 'asc' },
          include: { handler: { select: { name: true } } },
        },
      },
    });
    if (!taskType || taskType.deletedAt || taskType.active === false) {
      throw new NotFoundException('TaskType not found');
    }
    if (taskType.stepDefinitions.some(step=>step.handler?.name==='schedule_update_business_hours')) {
      throw new BadRequestException('Use the business hours preview and confirm the reviewed stores.');
    }
    await validateTaskFormValues(taskType.formFields, dto.formValues);

    const isScheduled = !!dto.scheduledStart;
    if (isScheduled && !taskType.schedulable) {
      throw new BadRequestException('This TaskType is not schedulable');
    }

    // Derive brandId from a select_brand formValue if not provided directly
    const resolvedBrandId =
      dto.brandId ?? dto.formValues?.find((fv) => fv.brandId)?.brandId ?? null;
    const isCommercialMenu = taskType.stepDefinitions.some(
      definition => definition.handler?.name === 'commercial_menu_upload',
    );
    let resolvedShopIds = [...new Set(dto.shopIds ?? [])];

    if (dto.shopScope === 'all') {
      if (!resolvedBrandId) throw new BadRequestException('A brand is required to select all stores');
      const shops = await this.prisma.shop.findMany({
        where: { brandId: resolvedBrandId, deletedAt: null },
        select: { id: true },
      });
      resolvedShopIds = shops.map(shop => shop.id);
    }

    if (resolvedShopIds.length) {
      if (!resolvedBrandId) throw new BadRequestException('A brand is required when stores are selected');
      const validShops = await this.prisma.shop.findMany({
        where: { id: { in: resolvedShopIds }, brandId: resolvedBrandId, deletedAt: null },
        select: { id: true },
      });
      if (validShops.length !== resolvedShopIds.length) {
        throw new BadRequestException('One or more selected stores do not belong to the selected brand');
      }
    }

    if (isCommercialMenu) {
      if (!resolvedBrandId) throw new BadRequestException('Brand is required for this task');
      if (!resolvedShopIds.length) throw new BadRequestException('Select at least one target store');
      const categoryCount = await this.prisma.brandMenuCategory.count({
        where: { brandId: resolvedBrandId, active: true },
      });
      if (!categoryCount) throw new BadRequestException('Configure the brand menu categories before creating this task');
    }

    const submission = await reserveScheduledUploads(dto, taskType.formFields,
      taskType.stepDefinitions.some(step => isHoursUpload(step.handler?.name)), createdById, this.hoursReview);
    const taskResult = await this.prisma.$transaction(tx =>
      this.persistTask(tx, taskType, submission, createdById, resolvedBrandId, resolvedShopIds),
    );
    const task = taskResult.created;

    // Activate first step(s) if not scheduled — advanceTask handles multiple bpoCount instances
    if (!isScheduled && taskType.stepDefinitions.length > 0 && !taskResult.onboarding.blockedByBrand) {
      await this.engine.advanceTask(task.id);
    }

    return this.findOne(task.id);
  }

  // Also used by a validated multi-brand import. Dispatch is always after COMMIT.
  async persistTask(
    tx: Prisma.TransactionClient,
    taskType: { defaultPriority: TaskPriority; stepDefinitions: Array<{
      id: string; assignmentStrategy: string; bpoCount: number | null;
    }> },
    dto: CreateTaskDto, createdById: string, resolvedBrandId: string | null, resolvedShopIds: string[],
    taskId?: string,
  ) {
    const isScheduled = !!dto.scheduledStart;
    const created = await tx.task.create({
      data: {
        ...(taskId ? {id: taskId} : {}),
        taskTypeId: dto.taskTypeId,
        brandId: resolvedBrandId,
        createdById,
        status: isScheduled ? TaskStatus.scheduled : TaskStatus.pending,
        priority: taskType.defaultPriority,
        scheduledStart: dto.scheduledStart ? new Date(dto.scheduledStart) : null,
        scheduledEnd: dto.scheduledEnd ? new Date(dto.scheduledEnd) : null,
      },
    });

    // StepInstances — create bpoCount instances for fixed/manual, 1 for others
    if (taskType.stepDefinitions.length > 0) {
      await tx.stepInstance.createMany({
        data: taskType.stepDefinitions.flatMap((sd) => {
          const count =
            sd.assignmentStrategy === 'fixed' || sd.assignmentStrategy === 'manual'
              ? (sd.bpoCount ?? 1)
              : 1;
          return Array.from({ length: count }, () => ({
            taskId: created.id,
            stepDefinitionId: sd.id,
          }));
        }),
      });
    }

    // FormValues
    if (dto.formValues?.length) {
      await tx.formValue.createMany({
        data: dto.formValues.map(({ value, ...fv }) => ({ taskId: created.id, ...fv, valor: value })),
      });
    }

    // TaskShops
    if (resolvedShopIds.length) {
      await tx.taskShop.createMany({
        data: resolvedShopIds.map((shopId) => ({ taskId: created.id, shopId })),
      });
    }

    const brand = resolvedBrandId ? await tx.brand.findUnique({
      where: { id: resolvedBrandId },
      select: { id: true, country: true, kaType: true, createdAt: true },
    }) : null;
    const onboarding = this.storeOnboardingLifecycle
      ? await this.storeOnboardingLifecycle.registerTaskAtCreation(tx, {
        taskId: created.id,
        taskTypeId: created.taskTypeId,
        createdAt: created.createdAt,
        scheduledStart: created.scheduledStart,
        createdById,
        brand,
      })
      : { blockedByBrand: false };
    return { created, onboarding };
  }

  async updatePriority(id: string, priority: TaskPriority, user: JwtUser) {
    this.assertAdminAssignment(user);
    await this.findOne(id, { roles: user.roles, accountId: user.id, sectionId: user.sectionId });
    await this.prisma.task.update({ where: { id }, data: { priority } });
    return this.findOne(id, { roles: user.roles, accountId: user.id, sectionId: user.sectionId });
  }

  // ── Queries ───────────────────────────────────────────────────────────────

  async findAll(
    roles: AccountRole[],
    accountId: string,
    sectionId: string | null,
    filters: {
      page?: number;
      limit?: number;
      q?: string;
      status?: TaskStatus;
      brandId?: string;
      sectionId?: string;
      country?: Country;
      taskTypeId?: string;
      priority?: TaskPriority;
      assignedToId?: string;
      createdById?: string;
    } = {},
  ) {
    const {
      page = 1,
      limit = 25,
      q,
      status,
      brandId,
      sectionId: filterSectionId,
      country,
      taskTypeId,
      priority,
      assignedToId,
      createdById,
    } = filters;
    const skip = (page - 1) * limit;
    const where = await this.taskWhere(roles, accountId, sectionId, {
      q,
      status,
      brandId,
      sectionId: filterSectionId,
      country,
      taskTypeId,
      priority,
      assignedToId,
      createdById,
    });

    const [data, total] = await Promise.all([
      this.prisma.task.findMany({ where, include: TASK_LIST_INCLUDE, orderBy: { createdAt: 'desc' }, skip, take: limit }),
      this.prisma.task.count({ where }),
    ]);
    // Fetch only the compact live wait state for this page. Never hydrate
    // notes, failure details or the workbook in a list query.
    const active=data.filter(t=>t.status==='in_progress').map(t=>t.id);
    if (active.length) {
      const states=await this.prisma.$queryRaw<Array<{id:string; progress:HoursProgress}>>`
        SELECT s.task_id AS id, (s.resultado->'hoursProgress') - 'shopIds' AS progress
        FROM step_instance s JOIN hours_approval_task h ON h.task_id=s.task_id
        WHERE s.task_id IN (${Prisma.join(active.map(id=>Prisma.sql`${id}::uuid`))})
        AND s.estado='in_progress' AND s.resultado->'hoursProgress' IS NOT NULL`;
      const live=new Map(states.map(s=>[s.id,s.progress]));
      for (const task of data) {
        const progress=live.get(task.id);
        if (progress) Object.assign(task,{hoursRetry:{...progress,canRetry:false}});
      }
    }
    return { data, total, page, limit };
  }

  async dashboardSummary(roles: AccountRole[], accountId: string, sectionId: string | null) {
    const where = await this.taskWhere(roles, accountId, sectionId);
    const last24Hours = new Date(Date.now() - 24 * 60 * 60_000);
    const isBpoOnly = roles.includes(AccountRole.bpo)
      && !roles.includes(AccountRole.admin)
      && !roles.includes(AccountRole.super_admin)
      && !roles.includes(AccountRole.user);
    const [grouped, total, createdLast24Hours, scopedBrandRows] = await Promise.all([
      this.prisma.task.groupBy({
        by: ['status'],
        where,
        _count: { _all: true },
      }),
      this.prisma.task.count({ where }),
      this.prisma.task.count({ where: { AND: [where, { createdAt: { gte: last24Hours } }] } }),
      isBpoOnly
        ? this.prisma.task.findMany({
          where: { AND: [where, { brandId: { not: null } }] },
          distinct: ['brandId'],
          select: { brandId: true },
        })
        : Promise.resolve([]),
    ]);
    const scopedBrandIds = scopedBrandRows.flatMap(row => row.brandId ? [row.brandId] : []);
    const scopedShopCount = isBpoOnly && scopedBrandIds.length
      ? await this.prisma.shop.count({ where: { brandId: { in: scopedBrandIds } } })
      : 0;
    const counts = Object.fromEntries(
      Object.values(TaskStatus).map(status => [status, 0]),
    ) as Record<TaskStatus, number>;
    for (const row of grouped) counts[row.status] = row._count._all;
    const active = counts.scheduled + counts.pending + counts.assigned + counts.in_progress + counts.blocked;
    const attention = counts.blocked + counts.failed;
    const resolved = counts.done + counts.failed;
    return {
      total,
      counts,
      active,
      attention,
      createdLast24Hours,
      completionRate: resolved ? Math.round((counts.done / resolved) * 100) : 0,
      scopedBrandCount: isBpoOnly ? scopedBrandIds.length : undefined,
      scopedShopCount: isBpoOnly ? scopedShopCount : undefined,
    };
  }

  async filterOptions(roles: AccountRole[], accountId: string, sectionId: string | null) {
    const allowedSectionIds = await this.sectionAccess.accessibleSectionIds({ id: accountId, roles, sectionId });
    const visibleTaskWhere = await this.taskWhere(roles, accountId, sectionId);
    const [sections, taskTypes, brands, formCountries, assignees, creators] = await Promise.all([
      this.prisma.section.findMany({
        where: allowedSectionIds === null ? undefined : { id: { in: allowedSectionIds } },
        select: { id: true, name: true, order: true },
        orderBy: [{ order: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.taskType.findMany({
        where: { tasks: { some: visibleTaskWhere } },
        select: {
          id: true,
          name: true,
          sectionId: true,
          order: true,
          section: { select: { name: true } },
        },
        orderBy: [{ name: 'asc' }, { order: 'asc' }],
      }),
      this.prisma.brand.findMany({
        where: { tasks: { some: visibleTaskWhere } },
        select: { id: true, brandId: true, brandName: true, country: true },
        orderBy: [{ brandName: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.formValue.findMany({
        where: {
          task: { AND: [visibleTaskWhere, { brandId: null }] },
          formField: { tipo: FormFieldTipo.select_country },
          valor: { not: null },
        },
        select: { valor: true },
        distinct: ['valor'],
      }),
      this.prisma.account.findMany({
        where: { assignedSteps: { some: {
          task: visibleTaskWhere,
          status: { in: [StepStatus.pending, StepStatus.in_progress, StepStatus.blocked] },
          stepDefinition: { executionType: { not: ExecutionType.automatic } },
        } } },
        select: { id: true, name: true, email: true },
        orderBy: [{ name: 'asc' }, { email: 'asc' }],
      }),
      this.prisma.account.findMany({
        where: { createdTasks: { some: visibleTaskWhere } },
        select: { id: true, name: true, email: true },
        orderBy: [{ name: 'asc' }, { email: 'asc' }],
      }),
    ]);
    const countryValues = [
      ...brands.map(row => row.country),
      ...formCountries.map(row => row.valor),
    ];
    const countries = [...new Set(countryValues)]
      .filter((value): value is Country => (
        typeof value === 'string' && Object.values(Country).includes(value as Country)
      ))
      .sort();
    return { sections, brands, taskTypes, countries, assignees, creators };
  }

  async shopOptions(brandId: string, query?: string, requestedLimit = 75) {
    const q = query?.trim().slice(0, 120);
    const limit = Math.min(Math.max(requestedLimit, 1), 75);
    const where: Prisma.ShopWhereInput = {
      brandId,
      deletedAt: null,
      ...(q ? {
        OR: [
          { shopId: { contains: q, mode: 'insensitive' } },
          { appShopId: { contains: q, mode: 'insensitive' } },
          { name: { contains: q, mode: 'insensitive' } },
          { city: { contains: q, mode: 'insensitive' } },
        ],
      } : {}),
    };
    const [data, total] = await Promise.all([
      this.prisma.shop.findMany({
        where,
        select: { id: true, shopId: true, appShopId: true, name: true, city: true, brandId: true },
        orderBy: [{ shopId: 'asc' }, { id: 'asc' }],
        take: limit,
      }),
      this.prisma.shop.count({ where }),
    ]);
    return { data, total, page: 1, limit };
  }

  private async taskWhere(
    roles: AccountRole[],
    accountId: string,
    sectionId: string | null,
    filters: {
      q?: string;
      status?: TaskStatus;
      brandId?: string;
      sectionId?: string;
      country?: Country;
      taskTypeId?: string;
      priority?: TaskPriority;
      assignedToId?: string;
      createdById?: string;
    } = {},
  ): Promise<Prisma.TaskWhereInput> {
    const isSuperAdmin = roles.includes(AccountRole.super_admin);
    const isAdmin = roles.includes(AccountRole.admin);
    const isDirector = roles.includes(AccountRole.director);
    const isBpo = roles.includes(AccountRole.bpo);
    const isUser = roles.includes(AccountRole.user);
    const isPrivileged = isSuperAdmin || isAdmin || isDirector;
    const AND: Prisma.TaskWhereInput[] = [{ deletedAt: null }];
    const allowedSectionIds = await this.sectionAccess.accessibleSectionIds({ id: accountId, roles, sectionId });
    // A concrete creator/assignee relationship is a narrow grant to that task.
    // This lets OP Support work tasks outside their home section without
    // widening the scope of privileged accounts that also carry the BPO role.
    if (!(isBpo && !isPrivileged) && allowedSectionIds !== null) {
      AND.push({ taskType: { sectionId: { in: allowedSectionIds } } });
    }

    if (!isPrivileged) {
      if (isBpo) {
        AND.push({
          OR: [
            { stepInstances: { some: { assignedToId: accountId } } },
            { createdById: accountId },
          ],
        });
      } else if (isUser) {
        AND.push({ createdById: accountId });
      }
    }

    if (filters.status) AND.push({ status: filters.status });
    if (filters.priority) AND.push({ priority: filters.priority });
    if (filters.brandId) AND.push({ brandId: filters.brandId });
    if (filters.sectionId) AND.push({ taskType: { sectionId: filters.sectionId } });
    if (filters.taskTypeId) AND.push({ taskTypeId: filters.taskTypeId });
    if (filters.createdById) AND.push({ createdById: filters.createdById });
    if (filters.assignedToId) AND.push({
      stepInstances: { some: {
        assignedToId: filters.assignedToId,
        status: { in: [StepStatus.pending, StepStatus.in_progress, StepStatus.blocked] },
        stepDefinition: { executionType: { not: ExecutionType.automatic } },
      } },
    });
    if (filters.country) AND.push({
      OR: [
        { brand: { country: filters.country } },
        {
          brandId: null,
          formValues: {
            some: {
              valor: filters.country,
              formField: { tipo: FormFieldTipo.select_country },
            },
          },
        },
      ],
    });
    if (filters.q) AND.push({
      OR: [
        { brand: { brandName: { contains: filters.q, mode: 'insensitive' } } },
        { taskType: { name: { contains: filters.q, mode: 'insensitive' } } },
      ],
    });
    return { AND };
  }

  async findOne(
    id: string,
    viewer?: { roles: AccountRole[]; accountId: string; sectionId: string | null },
  ) {
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!UUID_RE.test(id)) throw new NotFoundException('Task not found');

    const task = await this.prisma.task.findUnique({ where: { id }, include: TASK_INCLUDE });
    if (!task || task.deletedAt) throw new NotFoundException('Task not found');

    if (viewer) {
      const { roles, accountId, sectionId } = viewer;
      const isSuperAdmin = roles.includes(AccountRole.super_admin);
      const isAdmin      = roles.includes(AccountRole.admin);
      const isBpo        = roles.includes(AccountRole.bpo);
      const isUser       = roles.includes(AccountRole.user);
      const isDirector   = roles.includes(AccountRole.director);
      let relationshipGrantsAccess = false;

      if (!isSuperAdmin && !isAdmin && !isDirector) {
        if (isBpo) {
          const assigned = task.stepInstances.some((s: { assignedToId: string | null }) => s.assignedToId === accountId);
          const created = task.createdById === accountId;
          if (!assigned && !created) throw new ForbiddenException('Task not found');
          relationshipGrantsAccess = assigned || created;
        } else if (isUser) {
          if (task.createdById !== accountId) throw new ForbiddenException('Task not found');
        }
      }
      const taskSectionId = (task as { taskType?: { sectionId?: string } }).taskType?.sectionId;
      if (taskSectionId && !relationshipGrantsAccess
          && !(await this.sectionAccess.canAccess({ id: accountId, roles, sectionId }, taskSectionId))) {
        throw new ForbiddenException('Task not found');
      }
    }

    return task;
  }

  async getStepExport(
    taskId: string,
    stepId: string,
    viewer: { roles: AccountRole[]; accountId: string; sectionId: string | null },
    format: 'xlsx' | 'json' = 'xlsx',
  ): Promise<{ fileKey: string; mimeType: string; content?: Buffer }> {
    const task = await this.findOne(taskId, viewer);
    const step = task.stepInstances.find((item) => item.id === stepId);
    if (!step) throw new NotFoundException('Step not found in this task');

    if (
      format === 'xlsx'
      && step.status === StepStatus.done
      && requiresCreateBrandCompletion(
        step.stepDefinition?.action,
        task.taskType?.id,
        task.taskType?.name,
        step.stepDefinition?.name,
      )
      && isCreateBrandCompletionResult(step.result)
    ) {
      const completion = parseCreateBrandCompletion(step.result);
      return {
        fileKey: `created-brand-${task.id}.xlsx`,
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        content: await buildCreateBrandWorkbook(completion),
      };
    }

    if (
      format === 'xlsx'
      && step.status === StepStatus.done
      && requiresCreateStoresCompletion(
        step.stepDefinition?.action,
        task.taskType?.name,
        step.stepDefinition?.name,
      )
      && isCreateStoresCompletionResult(step.result)
    ) {
      const completion = parseCreateStoresCompletion(step.result);
      return {
        fileKey: `created-stores-${task.id}.xlsx`,
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        content: await buildCreateStoresWorkbook(completion),
      };
    }

    const result = step.result as { fileKey?: unknown; jsonFileKey?: unknown } | null;
    const fileKey = format === 'json' ? result?.jsonFileKey : result?.fileKey;
    const validFilename = format === 'json'
      ? /^store-menu-[a-zA-Z0-9_-]+\.json$/
      : /^(?:shops|store-menu|brand-menu|store-promotions|brand-promotions)-[a-zA-Z0-9_-]+\.xlsx$/;
    if (step.status !== 'done' || typeof fileKey !== 'string' ||
        !validFilename.test(fileKey)) {
      throw new NotFoundException('Export file not found');
    }
    return {
      fileKey,
      mimeType: format === 'json' ? 'application/json' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    };
  }
  // ── Step actions ──────────────────────────────────────────────────────────

  async assignStep(taskId: string, stepId: string, accountId: string, requester: JwtUser) {
    this.assertAdminAssignment(requester);
    const viewer = {
      roles: requester.roles,
      accountId: requester.id,
      sectionId: requester.sectionId,
    };
    const task = await this.findOne(taskId, viewer);
    const step = task.stepInstances.find((item) => item.id === stepId);
    if (!step) throw new NotFoundException('Step not found in this task');
    if (step.stepDefinition.executionType === ExecutionType.automatic) {
      throw new BadRequestException('Automatic steps cannot be assigned to a BPO');
    }
    if (step.status !== StepStatus.pending &&
        step.status !== StepStatus.in_progress &&
        step.status !== StepStatus.blocked) {
      throw new BadRequestException('Only active human steps can be reassigned');
    }
    if (step.assignedToId === accountId) {
      throw new BadRequestException('The selected BPO is already assigned to this step');
    }

    const isSuperAdmin = requester.roles.includes(AccountRole.super_admin);
    const target = await this.prisma.account.findFirst({
      where: {
        id: accountId,
        deletedAt: null,
        roles: { has: AccountRole.bpo },
        ...(!isSuperAdmin ? { sectionId: requester.sectionId ?? undefined } : {}),
      },
      select: { id: true },
    });
    if (!target) {
      throw new BadRequestException('Selected account is not an available BPO in your section');
    }

    await this.engine.assignOrReassignStep(stepId, accountId);
    return this.findOne(taskId, viewer);
  }

  async bulkReassign(taskIds: string[], accountId: string, requester: JwtUser) {
    this.assertAdminAssignment(requester);
    const uniqueTaskIds = [...new Set(taskIds)];
    const isSuperAdmin = requester.roles.includes(AccountRole.super_admin);
    const target = await this.prisma.account.findFirst({
      where: {
        id: accountId,
        deletedAt: null,
        roles: { has: AccountRole.bpo },
        ...(!isSuperAdmin ? { sectionId: requester.sectionId ?? undefined } : {}),
      },
      select: { id: true, name: true, email: true },
    });
    if (!target) {
      throw new BadRequestException('Selected account is not an available BPO in your section');
    }

    const accessibleWhere = await this.taskWhere(
      requester.roles,
      requester.id,
      requester.sectionId,
    );
    const tasks = await this.prisma.task.findMany({
      where: { AND: [accessibleWhere, { id: { in: uniqueTaskIds } }] },
      select: {
        id: true,
        stepInstances: {
          where: {
            status: { in: [StepStatus.pending, StepStatus.in_progress, StepStatus.blocked] },
            stepDefinition: { executionType: { not: ExecutionType.automatic } },
          },
          select: {
            id: true,
            assignedToId: true,
            stepDefinition: { select: { order: true, name: true } },
          },
          orderBy: { stepDefinition: { order: 'asc' } },
        },
      },
    });
    const taskById = new Map(tasks.map(task => [task.id, task]));
    const results: Array<{
      taskId: string;
      status: 'reassigned' | 'unchanged' | 'skipped' | 'failed';
      stepsReassigned: number;
      message?: string;
    }> = [];

    for (const taskId of uniqueTaskIds) {
      const task = taskById.get(taskId);
      if (!task) {
        results.push({ taskId, status: 'skipped', stepsReassigned: 0, message: 'Task is unavailable or outside your section' });
        continue;
      }
      if (!task.stepInstances.length) {
        results.push({ taskId, status: 'skipped', stepsReassigned: 0, message: 'No active human step can be reassigned' });
        continue;
      }

      const currentOrder = task.stepInstances[0].stepDefinition.order;
      const activeSteps = task.stepInstances.filter(step => step.stepDefinition.order === currentOrder);
      const stepsToMove = activeSteps.filter(step => step.assignedToId !== accountId);
      if (!stepsToMove.length) {
        results.push({ taskId, status: 'unchanged', stepsReassigned: 0, message: 'The selected BPO already owns the active step' });
        continue;
      }

      let stepsReassigned = 0;
      try {
        for (const step of stepsToMove) {
          await this.engine.assignOrReassignStep(step.id, accountId);
          stepsReassigned++;
        }
        results.push({ taskId, status: 'reassigned', stepsReassigned });
      } catch (error) {
        results.push({
          taskId,
          status: 'failed',
          stepsReassigned,
          message: error instanceof Error ? error.message : 'Unexpected reassignment error',
        });
      }
    }

    return {
      requested: uniqueTaskIds.length,
      reassigned: results.filter(result => result.status === 'reassigned').length,
      unchanged: results.filter(result => result.status === 'unchanged').length,
      skipped: results.filter(result => result.status === 'skipped').length,
      failed: results.filter(result => result.status === 'failed').length,
      target,
      results,
    };
  }

  async assignableBpos(requester: JwtUser) {
    this.assertAdminAssignment(requester);
    const isSuperAdmin = requester.roles.includes(AccountRole.super_admin);

    if (!isSuperAdmin && !requester.sectionId) {
      return { data: [] };
    }

    const data = await this.prisma.account.findMany({
      where: {
        deletedAt: null,
        roles: { has: AccountRole.bpo },
        ...(isSuperAdmin ? {} : { sectionId: requester.sectionId! }),
      },
      select: {
        id: true,
        name: true,
        email: true,
        roles: true,
        sectionId: true,
        adminModules: true,
        bpoPermissions: true,
      },
      orderBy: [{ name: 'asc' }, { email: 'asc' }],
    });

    return { data };
  }

  private assertAdminAssignment(requester: JwtUser) {
    if (!requester.roles.some(role => role === AccountRole.admin || role === AccountRole.super_admin)) {
      throw new ForbiddenException('Only admins can assign or reassign BPOs');
    }
  }

  async importCreatedStores(
    taskId: string,
    stepId: string,
    file: Express.Multer.File,
    requester: JwtUser,
  ) {
    const viewer = await this.assertCanActOnStep(taskId, stepId, requester);
    const task = await this.findOne(taskId, viewer);
    const step = task.stepInstances.find(item => item.id === stepId);
    if (!step) throw new NotFoundException('Step not found in this task');
    if (!requiresCreateStoresCompletion(
      step.stepDefinition?.action,
      task.taskType?.name,
      step.stepDefinition?.name,
    )) {
      throw new BadRequestException('XLSX store import is only available for the Create Stores step');
    }
    if (step.status !== StepStatus.in_progress) {
      throw new BadRequestException('Step must be in_progress to import created stores');
    }

    const validExtension = file?.originalname
      ? file.originalname.toLocaleLowerCase('en-US').endsWith('.xlsx')
      : false;
    const validMime = isAllowedCreateStoresXlsxMime(file?.mimetype);
    if (!validExtension || !validMime || !Buffer.isBuffer(file?.buffer)) {
      throw new BadRequestException('Only .xlsx files are allowed');
    }
    if (file.size > MAX_CREATE_STORES_IMPORT_BYTES || file.buffer.length > MAX_CREATE_STORES_IMPORT_BYTES) {
      throw new BadRequestException('The XLSX file exceeds the 2 MB limit');
    }

    return parseCreateStoresWorkbook(file.buffer);
  }

  async importCreatedBrand(
    taskId: string,
    stepId: string,
    file: Express.Multer.File,
    requester: JwtUser,
  ) {
    const viewer = await this.assertCanActOnStep(taskId, stepId, requester);
    const task = await this.findOne(taskId, viewer);
    const step = task.stepInstances.find(item => item.id === stepId);
    if (!step) throw new NotFoundException('Step not found in this task');
    if (!requiresCreateBrandCompletion(
      step.stepDefinition?.action,
      task.taskType?.id,
      task.taskType?.name,
      step.stepDefinition?.name,
    )) {
      throw new BadRequestException('XLSX brand import is only available for the Create Brand step');
    }
    if (step.status !== StepStatus.in_progress) {
      throw new BadRequestException('Step must be in_progress to import the created brand');
    }

    const validExtension = file?.originalname
      ? file.originalname.toLocaleLowerCase('en-US').endsWith('.xlsx')
      : false;
    const validMime = isAllowedCreateBrandXlsxMime(file?.mimetype);
    if (!validExtension || !validMime || !Buffer.isBuffer(file?.buffer)) {
      throw new BadRequestException('Only .xlsx files are allowed');
    }
    if (file.size > MAX_CREATE_BRAND_IMPORT_BYTES || file.buffer.length > MAX_CREATE_BRAND_IMPORT_BYTES) {
      throw new BadRequestException('The XLSX file exceeds the 2 MB limit');
    }

    return parseCreateBrandWorkbook(file.buffer);
  }

  async completeStep(taskId: string, stepId: string, result: unknown, note: string | undefined, requester: JwtUser) {
    const viewer = await this.assertCanActOnStep(taskId, stepId, requester);
    await this.engine.completeStep(stepId, result, note);
    return this.findOne(taskId, viewer);
  }

  async failStep(taskId: string, stepId: string, failureReason: StepFailureReason, note: string | undefined, requester: JwtUser) {
    const viewer = await this.assertCanActOnStep(taskId, stepId, requester);
    await this.engine.failStep(stepId, failureReason, note);
    return this.findOne(taskId, viewer);
  }

  async blockStep(taskId: string, stepId: string, note: string | undefined, requester: JwtUser) {
    const viewer = await this.assertCanActOnStep(taskId, stepId, requester);
    await this.engine.blockStep(stepId, note);
    return this.findOne(taskId, viewer);
  }

  async retryStep(taskId: string, stepId: string, requester: JwtUser) {
    const viewer = await this.assertCanActOnStep(taskId, stepId, requester);
    await this.checkRetryPolicy(taskId,requester);
    await this.engine.retryStep(stepId);
    return this.findOne(taskId, viewer);
  }

  async forceRetryStep(taskId: string, stepId: string, requester: JwtUser) {
    const viewer = await this.assertCanActOnStep(taskId, stepId, requester, true);
    await this.checkRetryPolicy(taskId,requester);
    await this.engine.forceRetryStep(stepId);
    return this.findOne(taskId, viewer);
  }

  async startStep(taskId: string, stepId: string, requester: JwtUser) {
    const viewer = await this.assertCanActOnStep(taskId, stepId, requester);
    await this.engine.startStep(stepId);
    return this.findOne(taskId, viewer);
  }

  private async checkRetryPolicy(taskId:string,requester:JwtUser) {
    if (await this.prisma.task.findFirst({where:{id:taskId,
      taskType:{stepDefinitions:{some:{handler:{name:BUSINESS_HOURS_HANDLER}}}}},select:{id:true}})) {
      throw new BadRequestException('Usa el reintento de tiendas pendientes en la tarea de horarios.');
    }
    const restricted = await this.prisma.task.findFirst({
      where: {id:taskId, taskType:{submissionPolicy:{is:{restricted:true}},
        stepDefinitions:{some:{handler:{name:{in:['schedule_update_permanent','schedule_update_dates','schedule_update_business_hours']}}}}}},
      select:{taskTypeId:true},
    });
    if (restricted) await this.validation.assertTaskTypeAccess(restricted.taskTypeId,requester);
  }

  private async assertCanActOnStep(
    taskId: string,
    stepId: string,
    requester: JwtUser,
    adminOnly = false,
  ) {
    const viewer = {
      roles: requester.roles,
      accountId: requester.id,
      sectionId: requester.sectionId,
    };
    const task = await this.findOne(taskId, viewer);
    const step = task.stepInstances.find((item) => item.id === stepId);
    if (!step) throw new NotFoundException('Step not found in this task');

    const isAdmin = requester.roles.includes(AccountRole.admin) ||
      requester.roles.includes(AccountRole.super_admin);
    if (adminOnly && !isAdmin) throw new ForbiddenException('Only admins can perform this action');
    if (!isAdmin && step.assignedToId !== requester.id) {
      throw new ForbiddenException('This step is assigned to another BPO');
    }
    return viewer;
  }
}
