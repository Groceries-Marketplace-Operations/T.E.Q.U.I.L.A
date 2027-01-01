import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ExecutionType, StepFailureReason, StepStatus, TaskStatus } from '@prisma/client';
import { readdirSync, statSync, unlinkSync, existsSync } from 'fs';
import type { Dirent, Stats } from 'fs';
import { lstat, readdir, rm, unlink } from 'fs/promises';
import { join } from 'path';
import { PrismaService } from '../prisma/prisma.service';
import { TaskEngineService } from '../tasks/task-engine.service';
import { WebhookSenderService } from '../webhooks/webhook-sender.service';

const ERROR_LOGS_DIR = join(process.cwd(), 'uploads', 'errors');
const ERROR_LOG_TTL_MS = 15 * 24 * 60 * 60 * 1000; // 15 days
const TEMP_UPLOAD_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const EXPORT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const INTEGRATION_ARTIFACT_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

const AUTO_STEP_TIMEOUT_MS = 2 * 60 * 60 * 1000; // 2 hours

@Injectable()
export class SchedulerService {
  private readonly logger = new Logger(SchedulerService.name);

  constructor(
    private prisma: PrismaService,
    private engine: TaskEngineService,
    private webhookSender: WebhookSenderService,
  ) {}

  // Activate scheduled tasks whose window has opened
  @Cron('*/5 * * * *')
  async activateScheduledTasks() {
    const tasks = await this.prisma.task.findMany({
      where: { status: TaskStatus.scheduled, scheduledStart: { lte: new Date() } },
      include: { taskType: { include: { stepDefinitions: { orderBy: { order: 'asc' }, take: 1 } } } },
    });

    for (const task of tasks) {
      try {
        const firstStep = await this.prisma.stepInstance.findFirst({
          where: { taskId: task.id },
          include: { stepDefinition: true },
          orderBy: { stepDefinition: { order: 'asc' } },
        });

        if (firstStep) {
          const activated = await this.engine.activateStep(firstStep.id, TaskStatus.scheduled);
          if (activated && firstStep.stepDefinition.executionType === ExecutionType.automatic) {
            this.engine.emitAutoStep(firstStep.id, firstStep.stepDefinition.handlerId!, task.id);
          }
        }
      } catch (err) {
        this.logger.error(`Error activating task ${task.id}: ${(err as Error).message}`);
      }
    }
  }

  // Expired manual steps: window closed and not yet completed
  @Cron('*/5 * * * *')
  async checkBpoTimeouts() {
    const now = new Date();
    const frontendUrl = process.env.FRONTEND_URL ?? 'http://localhost:5173';

    const steps = await this.prisma.stepInstance.findMany({
      where: {
        status: { in: [StepStatus.in_progress, StepStatus.blocked] },
        stepDefinition: { executionType: { in: [ExecutionType.manual_external, ExecutionType.manual_internal] } },
          task: {
            scheduledEnd: { lte: now }, status: TaskStatus.in_progress,
            taskType: { deliveryMinutes: null },
          },
      },
      include: {
        stepDefinition: true,
        assignedTo: { select: { email: true, name: true } },
        task: {
          include: {
            brand: true,
            taskType: true,
            createdBy: { select: { email: true, name: true } },
          },
        },
      },
    });

    for (const step of steps) {
      try {
        await this.engine.failStep(step.id, StepFailureReason.bpo_timed_out);
        const bpoHandle     = step.assignedTo?.email?.split('@')[0];
        const creatorHandle = step.task.createdBy?.email?.split('@')[0];
        const taskUrl       = `${frontendUrl}/tasks/${step.taskId}`;
        const lines = [
          `📋 Step: ${step.stepDefinition.name}`,
          step.task.brand ? `🏷️ ${step.task.brand.brandName} (${step.task.brand.country})` : null,
          bpoHandle     ? `👤 PoC: @${bpoHandle}`          : null,
          creatorHandle ? `✏️ Created by: @${creatorHandle}` : null,
          `🔗 ${taskUrl}`,
        ].filter(Boolean).join('\n');
        await this.webhookSender.sendAlert({
          text: `⏰ PoC timeout — **${step.task.taskType.name}**`,
          attachments: [{ title: 'PoC Timeout', text: lines, color: '#FF9800' }],
        });
      } catch (err) {
        this.logger.error(`Error on bpo timeout ${step.id}: ${(err as Error).message}`);
      }
    }
  }

  // Archive tasks older than 1 year — runs daily at 3 AM
  @Cron('0 3 * * *')
  async archiveOldTasks(cutoffOverride?: Date) {
    const cutoff = cutoffOverride ?? new Date(Date.now() - ONE_YEAR_MS);

    const tasks = await this.prisma.task.findMany({
      where: { createdAt: { lte: cutoff }, deletedAt: null },
      include: {
        taskType: { select: { id: true, name: true, sectionId: true } },
        brand: { select: { brandName: true, brandId: true, country: true } },
        createdBy: { select: { name: true } },
        stepInstances: { select: { status: true } },
      },
    });

    if (tasks.length === 0) return;

    let archived = 0;
    for (const candidate of tasks) {
      try {
        const didArchive = await this.prisma.$transaction(async tx => {
          await tx.$queryRaw`SELECT "id" FROM "task" WHERE "id" = ${candidate.id}::uuid FOR UPDATE`;
          const task = await tx.task.findUnique({
            where: { id: candidate.id },
            include: {
              taskType: { select: { id: true, name: true, sectionId: true } },
              brand: { select: { brandName: true, brandId: true, country: true } },
              createdBy: { select: { name: true } },
              stepInstances: { select: { status: true } },
              storeOnboardingEnrollment: { select: { taskId: true } },
              storeOnboardingRequest: { select: { id: true } },
            },
          });
          if (!task || task.deletedAt || task.createdAt > cutoff) return false;

          // Store Onboarding owns the complete Task history. Archival must not
          // mutate, duplicate or delete any Task that has ever been evaluated
          // by the rollout, regardless of its enrollment decision.
          if (task.storeOnboardingEnrollment || task.storeOnboardingRequest) return false;

          const activeStatuses: TaskStatus[] = [TaskStatus.pending, TaskStatus.assigned, TaskStatus.in_progress, TaskStatus.scheduled];
          const isActive = activeStatuses.includes(task.status);
          if (isActive) {
            await tx.task.update({
              where: { id: task.id },
              data: { status: TaskStatus.failed },
            });
            await tx.stepInstance.updateMany({
              where: { taskId: task.id, status: { in: [StepStatus.pending, StepStatus.in_progress, StepStatus.blocked] } },
              data: { status: StepStatus.failed, failureReason: StepFailureReason.system_timed_out },
            });
          }

          const stepsTotal = task.stepInstances.length;
          const stepsDone = task.stepInstances.filter(step => step.status === StepStatus.done).length;
          const stepsFailed = task.stepInstances.filter(step => step.status === StepStatus.failed).length;
          const finalStatus = isActive ? TaskStatus.failed : task.status;
          await tx.taskArchive.create({
            data: {
              taskId: task.id,
              taskTypeName: task.taskType.name,
              taskTypeId: task.taskType.id,
              sectionId: task.taskType.sectionId,
              brandName: task.brand?.brandName ?? null,
              brandRef: task.brand?.brandId ?? null,
              country: task.brand?.country ?? null,
              createdByName: task.createdBy?.name ?? null,
              status: finalStatus,
              stepsTotal,
              stepsDone,
              stepsFailed,
              taskCreatedAt: task.createdAt,
              taskUpdatedAt: task.updatedAt,
            },
          });
          await tx.task.delete({ where: { id: task.id } });
          return true;
        });
        if (didArchive) archived++;
      } catch (err) {
        this.logger.error(`Error archiving task ${candidate.id}: ${(err as Error).message}`);
      }
    }

    if (archived > 0) this.logger.log(`Archived ${archived} task(s) older than 1 year`);
  }

  // Purge error log files older than 15 days — runs daily at 3:30 AM
  @Cron('30 3 * * *')
  async purgeOldErrorLogs() {
    if (!existsSync(ERROR_LOGS_DIR)) return;
    const cutoff = Date.now() - ERROR_LOG_TTL_MS;
    let removed = 0;
    for (const file of readdirSync(ERROR_LOGS_DIR)) {
      const filePath = join(ERROR_LOGS_DIR, file);
      try {
        if (statSync(filePath).mtimeMs < cutoff) {
          unlinkSync(filePath);
          removed++;
        }
      } catch { /* skip locked/missing files */ }
    }
    if (removed > 0) this.logger.log(`Purged ${removed} error log(s) older than 15 days`);
  }

  // An old upload is eligible for cleanup only when no live task needs it.
  @Cron('17 * * * *')
  async purgeTemporaryArtifacts(nowOverride?: Date) {
    const now = nowOverride?.getTime() ?? Date.now();
    const [temporaryFiles, exportedFiles, integrationDirectories] = await Promise.all([
      this.purgeArtifacts('temp', now - TEMP_UPLOAD_TTL_MS),
      this.purgeArtifacts('exports', now - EXPORT_TTL_MS),
      this.purgeArtifacts('integrations', now - INTEGRATION_ARTIFACT_TTL_MS),
    ]);
    const removed = temporaryFiles + exportedFiles + integrationDirectories;
    if (removed > 0) {
      this.logger.log(
        `Purged temporary artifacts: ${temporaryFiles} upload(s), ${exportedFiles} export(s), ${integrationDirectories} integration execution(s)`,
      );
    }
  }

  private async purgeArtifacts(folder: 'temp' | 'exports' | 'integrations', cutoff: number) {
    const directory = join(process.cwd(), 'uploads', folder);
    const directories = folder === 'integrations';
    let entries: Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return 0;
    }
    const candidates = new Map<string, Stats>();
    for (const entry of entries) {
      if (directories ? !entry.isDirectory() : !entry.isFile()) continue;
      try {
        const info = await lstat(join(directory, entry.name));
        if (info.mtimeMs < cutoff && (directories ? info.isDirectory() : info.isFile())) {
          candidates.set(entry.name, info);
        }
      } catch { /* skip locked/missing files */ }
    }
    if (!candidates.size) return 0;

    // Query after the scan so that submissions made during the scan are visible.
    // Only names observed on disk can become deletion targets.
    try {
      if (folder === 'temp') {
        const references = await this.prisma.formValue.findMany({
          where: {
            valor: { in: [...candidates.keys()] },
            formField: { tipo: 'file' },
            task: {
              deletedAt: null,
              status: { in: [TaskStatus.scheduled, TaskStatus.pending, TaskStatus.assigned,
                TaskStatus.in_progress, TaskStatus.blocked] },
            },
          },
          select: { valor: true },
        });
        for (const { valor } of references) if (valor) candidates.delete(valor);
      } else if (folder === 'integrations') {
        const active = await this.prisma.fileIntegrationExecution.findMany({
          where: { status: { in: ['pending', 'running'] } },
          select: { id: true },
        });
        for (const { id } of active) candidates.delete(id);
      }
    } catch {
      this.logger.warn(`Skipped ${folder} cleanup because active references could not be verified.`);
      return 0;
    }

    let removed = 0;
    for (const [name, before] of candidates) {
      const filePath = join(directory, name);
      try {
        // A worker may have restored or replaced the file while we checked references.
        const current = await lstat(filePath);
        if (current.dev !== before.dev || current.ino !== before.ino ||
            current.mtimeMs !== before.mtimeMs || current.ctimeMs !== before.ctimeMs ||
            current.size !== before.size || (directories ? !current.isDirectory() : !current.isFile())) continue;
        if (directories) await rm(filePath, { recursive: true, force: true });
        else await unlink(filePath);
        removed++;
      } catch { /* skip locked/missing artifacts */ }
    }
    return removed;
  }

  // Automatic steps running for more than 2h
  @Cron('*/10 * * * *')
  async checkAutoTimeouts() {
    const cutoff = new Date(Date.now() - AUTO_STEP_TIMEOUT_MS);
    const frontendUrl = process.env.FRONTEND_URL ?? 'http://localhost:5173';

    const steps = await this.prisma.stepInstance.findMany({
      where: {
        status: StepStatus.in_progress,
        stepDefinition: { executionType: ExecutionType.automatic },
        updatedAt: { lte: cutoff },
      },
      include: {
        stepDefinition: true,
        task: {
          include: {
            brand: true,
            taskType: true,
            createdBy: { select: { email: true, name: true } },
          },
        },
      },
    });

    for (const step of steps) {
      try {
        await this.engine.failStep(step.id, StepFailureReason.system_timed_out);
        const creatorHandle = step.task.createdBy?.email?.split('@')[0];
        const taskUrl       = `${frontendUrl}/tasks/${step.taskId}`;
        const lines = [
          `📋 Step: ${step.stepDefinition.name}`,
          `🔧 Handler: ${step.stepDefinition.handlerId ?? 'unknown'}`,
          step.task.brand ? `🏷️ ${step.task.brand.brandName} (${step.task.brand.country})` : null,
          creatorHandle ? `✏️ Created by: @${creatorHandle}` : null,
          `🔗 ${taskUrl}`,
        ].filter(Boolean).join('\n');
        await this.webhookSender.sendAlert({
          text: `🚨 System timeout — **${step.task.taskType.name}**`,
          attachments: [{ title: 'System Timeout', text: lines, color: '#F44336' }],
        });
      } catch (err) {
        this.logger.error(`Error on system timeout ${step.id}: ${(err as Error).message}`);
      }
    }
  }
}
