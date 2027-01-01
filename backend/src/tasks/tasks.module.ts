import { HoursApprovalController } from './hours-approval.controller';
import { HoursRecoveryService } from './hours-recovery.service';
import { HoursApprovalService } from './hours-approval.service';
import { Module } from '@nestjs/common';
import { WebhooksModule } from '../webhooks/webhooks.module';
import { TaskEngineService } from './task-engine.service';
import { TasksController } from './tasks.controller';
import { TasksService } from './tasks.service';
import { HoursCatalogService } from './hours-catalog.service';
import { SpecialHoursService } from './special-hours.service';
import { HoursReviewService } from './special-hours-review.service';
import { SpecialHoursController } from './special-hours.controller';
import { TaskValidationService } from './task-validation.service';
import { SectionsModule } from '../sections/sections.module';
import { StoreOnboardingModule } from '../store-onboarding/store-onboarding.module';

@Module({
  imports: [WebhooksModule, SectionsModule, StoreOnboardingModule],
  controllers: [TasksController, SpecialHoursController, HoursApprovalController],
  providers: [HoursApprovalService, HoursRecoveryService, TasksService, TaskEngineService, TaskValidationService, SpecialHoursService, HoursReviewService, HoursCatalogService],
  exports: [TaskEngineService, HoursReviewService],
})
export class TasksModule {}
