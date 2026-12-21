import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AccountRole, ExecutionType, Prisma, TaskSubmissionPolicy } from '@prisma/client';
import { createHash } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { AddStepWebhookDto } from './dto/add-step-webhook.dto';
import { CreateFormFieldDto } from './dto/create-form-field.dto';
import { CreateStepDto } from './dto/create-step.dto';
import { CreateTaskTypeDto } from './dto/create-task-type.dto';
import { UpdateFormFieldDto } from './dto/update-form-field.dto';
import { UpdateStepDto } from './dto/update-step.dto';
import { UpdateTaskTypeDto } from './dto/update-task-type.dto';
import { SectionAccessService } from '../sections/section-access.service';
import { JwtUser } from '../auth/types/jwt-user.interface';
import { PermissionAccessService } from '../access-control/permission-access.service';
import { assertWorkSchedule } from '../tasks/business-time';
import { BUSINESS_HOURS_HANDLER } from '../tasks/business-hours';
import { assertTaskInScope, isBusinessHoursPilot, taskTypeScope } from '../tasks/task-type-access';

export interface SubmissionPolicyInput {
  restricted: boolean;
  sectionIds: string[];
  accountIds: string[];
  approvalRequired: boolean;
  version: string;
}

function policySettings(policy: TaskSubmissionPolicy | null) {
  return {
    restricted: policy?.restricted ?? false,
    sectionIds: policy?.sectionIds ?? [],
    accountIds: policy?.accountIds ?? [],
    approvalRequired: policy?.approvalRequired ?? true,
  };
}

const TASK_TYPE_INCLUDE = {
  stepDefinitions: {
    orderBy: { order: 'asc' as const },
    include: {
      handler: { select: { id: true, name: true } },
      stepWebhooks: { include: { webhook: { select: { id: true, name: true, url: true } } } },
      candidates: { include: { account: { select: { id: true, name: true, email: true } } } },
    },
  },
  formFields: {
    orderBy: { order: 'asc' as const },
    include: { filteredBy: { select: { id: true, label: true } } },
  },
  templates: { orderBy: { createdAt: 'asc' as const } },
  section: { select: { id: true, name: true } },
} as const;

@Injectable()
export class TaskTypesService {
  constructor(
    private prisma: PrismaService,
    private sectionAccess: SectionAccessService,
    private permissionAccess: PermissionAccessService,
  ) {}

  private assertDeliveryPolicy(schedule: {
    workDays: number[];
    workStartMinute: number;
    workEndMinute: number;
    workTimeZone: string;
  }) {
    try {
      assertWorkSchedule(schedule);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Invalid work schedule');
    }
  }

  // ── TaskType ──────────────────────────────────────────────────────────────

  async findAll(
    user: JwtUser,
    { page = 1, limit = 50, q }: { page?: number; limit?: number; q?: string } = {},
    managementOnly = true,
  ) {
    const allowedSectionIds = managementOnly
      ? this.managementSectionIds(user)
      : await this.sectionAccess.accessibleSectionIds(user);

    return this.list({ page, limit, q }, allowedSectionIds === null ? {} : { sectionId: { in: allowedSectionIds } });
  }

  async findCatalog(
    user: JwtUser,
    options: { page?: number; limit?: number; q?: string; forCreation?: boolean } = {},
  ) {
    const scope = await taskTypeScope(user, this.permissionAccess, this.sectionAccess, !!options.forCreation, this.prisma);
    // Resolve the exact one-step types before paginating, so totals match the
    // visible catalog even if a multi-step workflow also uses this handler.
    const candidates = await this.prisma.taskType.findMany({
      where: {
        active: true, deletedAt: null,
        stepDefinitions: { some: { executionType: ExecutionType.automatic, handler: { name: BUSINESS_HOURS_HANDLER } } },
      },
      select: { id: true, _count: { select: { stepDefinitions: true } } },
    });
    const pilotIds = candidates.filter(item => item._count.stepDefinitions === 1).map(item => item.id);
    const where: Prisma.TaskTypeWhereInput = options.forCreation ? { active: true } : {};
    if (scope.sectionIds !== null) {
      where.OR = [{ sectionId: { in: scope.sectionIds } }];
      if (scope.granted.length) where.OR.push({ id: { in: scope.granted } });
      if (scope.businessHours) where.OR.push({ id: { in: pilotIds }, active: true });
    }
    if (scope.denied.length) where.id = { notIn: scope.denied };
    const catalog = await this.list(options, where);
    return { ...catalog, data: catalog.data.map(type => ({ ...type, businessHours: pilotIds.includes(type.id) })) };
  }

  private async list(options: { page?: number; limit?: number; q?: string }, scope: Prisma.TaskTypeWhereInput) {
    const { page = 1, limit = 50, q } = options;
    const where = {
      ...scope,
      deletedAt: null,
      ...(q && { name: { contains: q, mode: 'insensitive' as const } }),
    };
    const skip = (page - 1) * limit;
    const [data, total] = await Promise.all([
      this.prisma.taskType.findMany({
        where,
        select: {
          id: true,
          name: true,
          descripcion: true,
          active: true,
          schedulable: true,
          defaultPriority: true,
          deliveryMinutes: true,
          workDays: true,
          workStartMinute: true,
          workEndMinute: true,
          workTimeZone: true,
          order: true,
          sectionId: true,
          section: { select: { id: true, name: true, order: true } },
          _count: { select: { stepDefinitions: true, formFields: true, tasks: true } },
        },
        orderBy: [{ section: { order: 'asc' } }, { order: 'asc' }, { name: 'asc' }],
        skip,
        take: limit,
      }),
      this.prisma.taskType.count({ where }),
    ]);
    const mapped = data.map(({ descripcion, ...rest }) => ({ ...rest, description: descripcion }));
    return { data: mapped, total, page, limit };
  }

  async findOne(id: string) {
    const tt = await this.prisma.taskType.findUnique({
      where: { id },
      include: TASK_TYPE_INCLUDE,
    });
    if (!tt || tt.deletedAt) throw new NotFoundException('TaskType not found');
    return tt;
  }

  async findOneForUser(id: string, user: JwtUser) {
    const taskType = await this.findOne(id);
    this.assertAdminOfSection(user.roles, user.sectionId, taskType.sectionId);
    return taskType;
  }

  private async submissionPolicyContext(db: Prisma.TransactionClient, id: string, user: JwtUser) {
    const actor = await db.account.findFirst({
      where: { id: user.id, deletedAt: null, roles: { has: AccountRole.super_admin } },
      select: { id: true },
    });
    if (!actor) throw new ForbiddenException('Only a super admin can manage task submission policies.');
    const type = await db.taskType.findFirst({
      where: { id, deletedAt: null },
      select: {
        id: true, updatedAt: true, active: true, sectionId: true, submissionPolicy: true,
        stepDefinitions: { select: { executionType: true, handler: { select: { name: true } } } },
      },
    });
    if (!type) throw new NotFoundException('TaskType not found');
    const businessHours = isBusinessHoursPilot(type);
    const [sections, people] = await Promise.all([
      db.section.findMany({ select: { id: true, name: true }, orderBy: [{ order: 'asc' }, { name: 'asc' }] }),
      db.account.findMany({
        where: { deletedAt: null }, orderBy: [{ name: 'asc' }, { id: 'asc' }],
        select: { id: true, name: true, email: true, sectionId: true },
      }),
    ]);
    const sectionsById = new Set(sections.map(s => s.id));
    const accountsById = new Set(people.map(p => p.id));
    const view = (policy: TaskSubmissionPolicy | null) => {
      const settings = policySettings(policy);
      const version = createHash('sha256').update(JSON.stringify([
        type.id, type.updatedAt, businessHours, policy?.updatedAt, settings,
      ])).digest('hex');
      return {
        ...settings, businessHours, version, sections, people,
        sectionIds: settings.sectionIds.filter(key => sectionsById.has(key)),
        accountIds: settings.accountIds.filter(key => accountsById.has(key)),
      };
    };
    return { current: view(type.submissionPolicy), before: policySettings(type.submissionPolicy),
      sectionsById, accountsById, view };
  }

  async getSubmissionPolicy(id: string, user: JwtUser) {
    return (await this.submissionPolicyContext(this.prisma, id, user)).current;
  }

  async saveSubmissionPolicy(id: string, user: JwtUser, input: SubmissionPolicyInput) {
    return this.prisma.$transaction(async tx => {
      // Coordinate policy changes with hours submissions and final approval decisions.
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(732943002)::text`;
      const { current, before, sectionsById, accountsById, view } = await this.submissionPolicyContext(tx, id, user);
      if (!input || typeof input.restricted !== 'boolean' || typeof input.approvalRequired !== 'boolean' ||
          !Array.isArray(input.sectionIds) || !Array.isArray(input.accountIds) ||
          typeof input.version !== 'string' || !input.version ||
          Object.keys(input).some(key => !['restricted', 'approvalRequired', 'sectionIds', 'accountIds', 'version'].includes(key))) {
        throw new BadRequestException('Provide the current version, access settings and approval setting.');
      }
      if (input.version !== current.version) throw new ConflictException('This policy changed. Reload before saving.');
      if (!current.businessHours && input.approvalRequired !== current.approvalRequired) {
        throw new BadRequestException('Only Business Hours Update supports changing approval requirements.');
      }
      const selected = (ids: string[], valid: Set<string>) => {
        if (new Set(ids).size !== ids.length || ids.some(key => !valid.has(key))) {
          throw new BadRequestException('Select existing sections and active accounts only once.');
        }
        return input.restricted ? [...ids].sort() : [];
      };
      // A restricted policy with both lists empty deliberately allows only super admins.
      const after = {
        restricted: input.restricted, approvalRequired: input.approvalRequired,
        sectionIds: selected(input.sectionIds, sectionsById),
        accountIds: selected(input.accountIds, accountsById),
      };
      const saved = await tx.taskSubmissionPolicy.upsert({
        where: { taskTypeId: id }, create: { taskTypeId: id, ...after }, update: after,
      });
      await tx.accessControlAudit.create({
        data: { actorId: user.id, scopeType: 'task_submission_policy', scopeKey: id, before, after },
      });
      return view(saved);
    });
  }

  async managementOptions(user: JwtUser) {
    const sectionIds = this.managementSectionIds(user);
    const sectionWhere = sectionIds === null ? {} : { id: { in: sectionIds } };
    const bpoWhere = sectionIds === null ? {} : { sectionId: { in: sectionIds } };
    const [sections, handlers, webhooks, bpos] = await Promise.all([
      this.prisma.section.findMany({
        where: sectionWhere,
        select: { id: true, name: true, order: true, createdAt: true },
        orderBy: [{ order: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.handler.findMany({ orderBy: { name: 'asc' } }),
      this.prisma.webhook.findMany({ orderBy: { name: 'asc' } }),
      this.prisma.account.findMany({
        where: { deletedAt: null, roles: { has: AccountRole.bpo }, ...bpoWhere },
        select: {
          id: true,
          name: true,
          email: true,
          roles: true,
          sectionId: true,
          adminModules: true,
          bpoPermissions: true,
          createdAt: true,
        },
        orderBy: [{ name: 'asc' }, { email: 'asc' }],
      }),
    ]);
    return { sections, handlers, webhooks, bpos };
  }

  async findCatalogItem(id: string, user: JwtUser, forCreation = false) {
    const taskType = await this.findOne(id);
    if (forCreation && !taskType.active) throw new NotFoundException('Task type is not available');
    const scope = await taskTypeScope(user, this.permissionAccess, this.sectionAccess, forCreation, this.prisma);
    if (assertTaskInScope(scope, taskType) === 'business-hours') {
      // The pilot has its own template and needs no assignment or webhook metadata.
      return { ...taskType, templates: [], stepDefinitions: taskType.stepDefinitions.map(step => ({
        ...step, candidates: [], stepWebhooks: [],
      })) };
    }
    return taskType;
  }

  async create(dto: CreateTaskTypeDto, roles: AccountRole[], sectionId: string | null) {
    this.assertAdminOfSection(roles, sectionId, dto.sectionId);
    this.assertDeliveryPolicy({
      workDays: dto.workDays ?? [1, 2, 3, 4, 5],
      workStartMinute: dto.workStartMinute ?? 540,
      workEndMinute: dto.workEndMinute ?? 1080,
      workTimeZone: dto.workTimeZone ?? 'America/Mexico_City',
    });
    const { description, ...rest } = dto;
    const aggregate = await this.prisma.taskType.aggregate({ where: { sectionId: dto.sectionId }, _max: { order: true } });
    return this.prisma.taskType.create({
      data: { ...rest, descripcion: description, order: (aggregate._max.order ?? -1) + 1 },
      include: TASK_TYPE_INCLUDE,
    });
  }

  async update(id: string, dto: UpdateTaskTypeDto, roles: AccountRole[], sectionId: string | null) {
    const tt = await this.assertTaskTypeAccess(id, roles, sectionId);
    this.assertDeliveryPolicy({
      workDays: dto.workDays ?? tt.workDays,
      workStartMinute: dto.workStartMinute ?? tt.workStartMinute,
      workEndMinute: dto.workEndMinute ?? tt.workEndMinute,
      workTimeZone: dto.workTimeZone ?? tt.workTimeZone,
    });
    const { description, sectionId: targetSectionId, ...rest } = dto;
    const movingSections = targetSectionId !== undefined && targetSectionId !== tt.sectionId;
    if (movingSections) {
      this.assertAdminOfSection(roles, sectionId, targetSectionId);
      const target = await this.prisma.section.findUnique({
        where: { id: targetSectionId }, select: { id: true },
      });
      if (!target) throw new BadRequestException('Target section does not exist');
    }
    return this.prisma.$transaction(async tx => {
      const targetOrder = movingSections
        ? ((await tx.taskType.aggregate({
            where: { sectionId: targetSectionId, deletedAt: null },
            _max: { order: true },
          }))._max.order ?? -1) + 1
        : undefined;
      return tx.taskType.update({
        where: { id: tt.id },
        data: {
          ...rest,
          ...(description !== undefined && { descripcion: description }),
          ...(movingSections && { sectionId: targetSectionId, order: targetOrder }),
        },
        include: TASK_TYPE_INCLUDE,
      });
    });
  }

  async toggleActive(id: string, roles: AccountRole[], sectionId: string | null) {
    const tt = await this.assertTaskTypeAccess(id, roles, sectionId);
    return this.prisma.taskType.update({
      where: { id: tt.id },
      data: { active: !tt.active },
      include: TASK_TYPE_INCLUDE,
    });
  }

  async remove(id: string, roles: AccountRole[], sectionId: string | null) {
    const tt = await this.assertTaskTypeAccess(id, roles, sectionId);
    return this.prisma.taskType.update({
      where: { id: tt.id },
      data: { deletedAt: new Date() },
    });
  }

  async copyTaskType(id: string, roles: AccountRole[], sectionId: string | null) {
    const source = await this.findOne(id);
    this.assertAdminOfSection(roles, sectionId, source.sectionId);

    return this.prisma.$transaction(async (tx) => {
      const aggregate = await tx.taskType.aggregate({ where: { sectionId: source.sectionId }, _max: { order: true } });
      const newTT = await tx.taskType.create({
        data: {
          sectionId: source.sectionId,
          name: `${source.name} (copy)`,
          descripcion: (source as any).descripcion ?? null,
          schedulable: source.schedulable,
          defaultPriority: source.defaultPriority,
          deliveryMinutes: source.deliveryMinutes,
          workDays: source.workDays,
          workStartMinute: source.workStartMinute,
          workEndMinute: source.workEndMinute,
          workTimeZone: source.workTimeZone,
          active: false,
          order: (aggregate._max.order ?? -1) + 1,
        },
      });

      for (const field of source.formFields ?? []) {
        await tx.formField.create({
          data: {
            taskTypeId: newTT.id,
            label: field.label,
            tipo: field.tipo as any,
            required: field.required,
            multiple: field.multiple ?? false,
            options: field.options as any ?? undefined,
            order: field.order,
          },
        });
      }

      for (const step of source.stepDefinitions ?? []) {
        const newStep = await tx.stepDefinition.create({
          data: {
            taskTypeId: newTT.id,
            name: step.name,
            order: step.order,
            executionType: step.executionType,
            action: (step as any).action ?? null,
            assignmentStrategy: step.assignmentStrategy,
            weight: (step as any).weight ?? 1,
            handlerId: step.handlerId ?? null,
            bpoCount: (step as any).bpoCount ?? 1,
          },
        });

        if (step.candidates?.length) {
          await tx.stepDefinitionAccount.createMany({
            data: step.candidates.map(c => ({
              stepDefinitionId: newStep.id,
              accountId: c.account.id,
            })),
          });
        }

        for (const sw of step.stepWebhooks ?? []) {
          await tx.stepWebhook.create({
            data: {
              stepDefinitionId: newStep.id,
              webhookId: sw.webhookId,
              events: sw.events,
            },
          });
        }
      }

      for (const tmpl of source.templates ?? []) {
        await tx.taskTypeTemplate.create({
          data: {
            taskTypeId: newTT.id,
            name: tmpl.name,
            url: tmpl.url,
            tipo: tmpl.tipo,
          },
        });
      }

      return tx.taskType.findUnique({ where: { id: newTT.id }, include: TASK_TYPE_INCLUDE });
    });
  }

  async reorderTaskTypes(order: { id: string; order: number }[], user: JwtUser) {
    const uniqueIds = [...new Set(order.map(item => item.id))];
    if (!order.length || uniqueIds.length !== order.length || order.some(item => !Number.isInteger(item.order) || item.order < 0)) {
      throw new BadRequestException('Task order must contain unique IDs and non-negative integer positions');
    }
    const taskTypes = await this.prisma.taskType.findMany({
      where: { id: { in: uniqueIds }, deletedAt: null },
      select: { id: true, sectionId: true },
    });
    if (taskTypes.length !== uniqueIds.length) throw new BadRequestException('One or more task types do not exist');
    if (new Set(taskTypes.map(taskType => taskType.sectionId)).size !== 1) {
      throw new BadRequestException('Task types can only be reordered inside one section');
    }
    this.assertAdminOfSection(user.roles, user.sectionId, taskTypes[0].sectionId);
    await this.prisma.$transaction(order.map(item => this.prisma.taskType.update({ where: { id: item.id }, data: { order: item.order } })));
    return { updated: order.length };
  }

  // ── StepDefinition ────────────────────────────────────────────────────────

  async createStep(taskTypeId: string, dto: CreateStepDto, roles: AccountRole[], sectionId: string | null) {
    await this.assertTaskTypeAccess(taskTypeId, roles, sectionId);
    this.validateHandler(dto.executionType, dto.handlerId);
    return this.prisma.stepDefinition.create({ data: { taskTypeId, ...dto } });
  }

  async updateStep(taskTypeId: string, stepId: string, dto: UpdateStepDto, roles: AccountRole[], sectionId: string | null) {
    await this.assertTaskTypeAccess(taskTypeId, roles, sectionId);
    const step = await this.assertStepBelongs(stepId, taskTypeId);
    const nextType = dto.executionType ?? step.executionType;
    const nextHandler = 'handlerId' in dto ? dto.handlerId : step.handlerId ?? undefined;
    this.validateHandler(nextType, nextHandler);
    return this.prisma.stepDefinition.update({ where: { id: stepId }, data: dto });
  }

  async reorderSteps(taskTypeId: string, order: { id: string; order: number }[], roles: AccountRole[], sectionId: string | null) {
    await this.assertTaskTypeAccess(taskTypeId, roles, sectionId);
    await this.assertOrderedChildren('step', taskTypeId, order);
    // Use large temporary offsets to avoid unique constraint conflicts mid-transaction
    await this.prisma.$transaction([
      ...order.map(({ id, order: o }) =>
        this.prisma.stepDefinition.update({ where: { id }, data: { order: o + 10000 } })
      ),
      ...order.map(({ id, order: o }) =>
        this.prisma.stepDefinition.update({ where: { id }, data: { order: o } })
      ),
    ]);
  }

  async removeStep(taskTypeId: string, stepId: string, roles: AccountRole[], sectionId: string | null) {
    await this.assertTaskTypeAccess(taskTypeId, roles, sectionId);
    await this.assertStepBelongs(stepId, taskTypeId);
    await this.prisma.$transaction([
      this.prisma.stepInstance.deleteMany({ where: { stepDefinitionId: stepId } }),
      this.prisma.stepDefinition.delete({ where: { id: stepId } }),
    ]);
  }

  // ── Step candidates ───────────────────────────────────────────────────────

  async addCandidate(taskTypeId: string, stepId: string, accountId: string, roles: AccountRole[], sectionId: string | null) {
    const taskType = await this.assertTaskTypeAccess(taskTypeId, roles, sectionId);
    await this.assertStepBelongs(stepId, taskTypeId);
    const isSuperAdmin = roles.includes(AccountRole.super_admin);
    const account = await this.prisma.account.findFirst({
      where: {
        id: accountId,
        deletedAt: null,
        roles: { has: AccountRole.bpo },
        ...(isSuperAdmin ? {} : { sectionId: taskType.sectionId }),
      },
      select: { id: true },
    });
    if (!account) throw new BadRequestException('Selected BPO is not available in this task type section');
    return this.prisma.stepDefinitionAccount.create({
      data: { stepDefinitionId: stepId, accountId },
    });
  }

  async removeCandidate(taskTypeId: string, stepId: string, accountId: string, roles: AccountRole[], sectionId: string | null) {
    await this.assertTaskTypeAccess(taskTypeId, roles, sectionId);
    await this.assertStepBelongs(stepId, taskTypeId);
    return this.prisma.stepDefinitionAccount.delete({
      where: { stepDefinitionId_accountId: { stepDefinitionId: stepId, accountId } },
    });
  }

  // ── StepWebhook ───────────────────────────────────────────────────────────

  async addStepWebhook(taskTypeId: string, stepId: string, dto: AddStepWebhookDto, roles: AccountRole[], sectionId: string | null) {
    await this.assertTaskTypeAccess(taskTypeId, roles, sectionId);
    await this.assertStepBelongs(stepId, taskTypeId);
    const existing = await this.prisma.stepWebhook.findUnique({
      where: { stepDefinitionId_webhookId: { stepDefinitionId: stepId, webhookId: dto.webhookId } },
    });
    if (existing) throw new ConflictException('This webhook is already configured on this step');
    return this.prisma.stepWebhook.create({
      data: { stepDefinitionId: stepId, webhookId: dto.webhookId, events: dto.events },
    });
  }

  async removeStepWebhook(taskTypeId: string, stepId: string, stepWebhookId: string, roles: AccountRole[], sectionId: string | null) {
    await this.assertTaskTypeAccess(taskTypeId, roles, sectionId);
    await this.assertStepBelongs(stepId, taskTypeId);
    const stepWebhook = await this.prisma.stepWebhook.findUnique({
      where: { id: stepWebhookId },
      select: { stepDefinitionId: true },
    });
    if (!stepWebhook || stepWebhook.stepDefinitionId !== stepId) {
      throw new NotFoundException('Step webhook not found');
    }
    return this.prisma.stepWebhook.delete({ where: { id: stepWebhookId } });
  }

  // ── FormField ─────────────────────────────────────────────────────────────

  async reorderFields(taskTypeId: string, order: { id: string; order: number }[], roles: AccountRole[], sectionId: string | null) {
    await this.assertTaskTypeAccess(taskTypeId, roles, sectionId);
    await this.assertOrderedChildren('field', taskTypeId, order);
    await this.prisma.$transaction([
      ...order.map(({ id, order: o }) =>
        this.prisma.formField.update({ where: { id }, data: { order: o + 10000 } })
      ),
      ...order.map(({ id, order: o }) =>
        this.prisma.formField.update({ where: { id }, data: { order: o } })
      ),
    ]);
  }

  async createField(taskTypeId: string, dto: CreateFormFieldDto, roles: AccountRole[], sectionId: string | null) {
    await this.assertTaskTypeAccess(taskTypeId, roles, sectionId);
    const { options, type, ...rest } = dto;
    return this.prisma.formField.create({
      data: { taskTypeId, ...rest, tipo: type, ...(options !== undefined && { options }) },
    });
  }

  async updateField(taskTypeId: string, fieldId: string, dto: UpdateFormFieldDto, roles: AccountRole[], sectionId: string | null) {
    await this.assertTaskTypeAccess(taskTypeId, roles, sectionId);
    await this.assertFieldBelongs(fieldId, taskTypeId);
    const { options, filteredById, type, ...rest } = dto;
    return this.prisma.formField.update({
      where: { id: fieldId },
      data: {
        ...rest,
        ...(type !== undefined && { tipo: type }),
        ...(options !== undefined && { options }),
        ...(filteredById !== undefined && { filteredById }),
      },
    });
  }

  async removeField(taskTypeId: string, fieldId: string, roles: AccountRole[], sectionId: string | null) {
    await this.assertTaskTypeAccess(taskTypeId, roles, sectionId);
    await this.assertFieldBelongs(fieldId, taskTypeId);
    return this.prisma.$transaction([
      this.prisma.formValue.deleteMany({ where: { formFieldId: fieldId } }),
      this.prisma.formField.delete({ where: { id: fieldId } }),
    ]);
  }

  // ── Templates ─────────────────────────────────────────────────────────────

  async addTemplate(
    taskTypeId: string,
    dto: { name: string; url: string; tipo?: string },
    roles: AccountRole[],
    sectionId: string | null,
  ) {
    await this.assertTaskTypeAccess(taskTypeId, roles, sectionId);
    return this.prisma.taskTypeTemplate.create({
      data: { taskTypeId, name: dto.name, url: dto.url, tipo: dto.tipo ?? 'link' },
    });
  }

  async removeTemplate(
    taskTypeId: string,
    templateId: string,
    roles: AccountRole[],
    sectionId: string | null,
  ) {
    await this.assertTaskTypeAccess(taskTypeId, roles, sectionId);
    const tmpl = await this.prisma.taskTypeTemplate.findUnique({ where: { id: templateId } });
    if (!tmpl || tmpl.taskTypeId !== taskTypeId) throw new NotFoundException('Template not found');
    return this.prisma.taskTypeTemplate.delete({ where: { id: templateId } });
  }

  // ── Internal guards ───────────────────────────────────────────────────────

  private assertAdminOfSection(roles: AccountRole[], sectionId: string | null, targetSectionId: string) {
    if (roles.includes(AccountRole.super_admin)) return;
    if (roles.includes(AccountRole.admin) && sectionId === targetSectionId) return;
    throw new ForbiddenException('No access to this section');
  }

  private managementSectionIds(user: JwtUser): string[] | null {
    if (user.roles.includes(AccountRole.super_admin)) return null;
    if (user.roles.includes(AccountRole.admin) && user.sectionId) return [user.sectionId];
    throw new ForbiddenException('Task Types can only be managed by an admin of the section');
  }

  private async assertTaskTypeAccess(id: string, roles: AccountRole[], sectionId: string | null) {
    const tt = await this.prisma.taskType.findUnique({ where: { id } });
    if (!tt || tt.deletedAt) throw new NotFoundException('TaskType not found');
    this.assertAdminOfSection(roles, sectionId, tt.sectionId);
    return tt;
  }

  private async assertStepBelongs(stepId: string, taskTypeId: string) {
    const step = await this.prisma.stepDefinition.findUnique({ where: { id: stepId } });
    if (!step || step.taskTypeId !== taskTypeId) throw new NotFoundException('Step not found');
    return step;
  }

  private async assertFieldBelongs(fieldId: string, taskTypeId: string) {
    const field = await this.prisma.formField.findUnique({ where: { id: fieldId } });
    if (!field || field.taskTypeId !== taskTypeId) throw new NotFoundException('Field not found');
    return field;
  }

  private async assertOrderedChildren(
    type: 'step' | 'field',
    taskTypeId: string,
    order: { id: string; order: number }[],
  ) {
    const uniqueIds = [...new Set(order.map(item => item.id))];
    if (!order.length || uniqueIds.length !== order.length || order.some(item => !Number.isInteger(item.order) || item.order < 0)) {
      throw new BadRequestException('Order must contain unique IDs and non-negative integer positions');
    }
    const count = type === 'step'
      ? await this.prisma.stepDefinition.count({ where: { id: { in: uniqueIds }, taskTypeId } })
      : await this.prisma.formField.count({ where: { id: { in: uniqueIds }, taskTypeId } });
    if (count !== uniqueIds.length) {
      throw new BadRequestException(`One or more ${type}s do not belong to this task type`);
    }
  }

  private validateHandler(type: ExecutionType, handlerId?: string) {
    if (type !== ExecutionType.automatic && handlerId) {
      throw new BadRequestException('Only automatic steps can have a handler');
    }
    if (type === ExecutionType.automatic && !handlerId) {
      throw new BadRequestException('Automatic steps require a handler');
    }
  }
}
