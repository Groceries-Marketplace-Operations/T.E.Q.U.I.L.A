import { OrderPrismaService, PrismaService } from '../prisma/prisma.service';
import { Module } from '@nestjs/common';
import { CckAttemptController } from './cck-attempt.controller';
import { CckAttemptService } from './cck-attempt.service';
import { CompletionRateOrderService } from './completion-rate-order.service';
import { OrderCreationOutboxService } from './order-creation-outbox.service';
import { BullModule } from '@nestjs/bullmq';
import { DidiOrderWebhooksController } from './didi-order-webhooks.controller';
import { DidiOrderWebhooksService } from './didi-order-webhooks.service';
import { DidiOrderWebhookEventsController } from './didi-order-webhook-events.controller';
import { DidiOrderWebhookEventsService } from './didi-order-webhook-events.service';
import { CentralDidiOrderWebhookEventsController } from './central-didi-order-webhook-events.controller';
import { FileIntegrationsModule } from '../file-integrations/file-integrations.module';
import { DidiOrderForwardingProcessor } from './didi-order-forwarding.processor';
import {
  DIDI_ORDER_FORWARDING_QUEUE,
  DidiOrderForwardingService,
} from './didi-order-forwarding.service';

@Module({
  imports: [
    FileIntegrationsModule,
    BullModule.registerQueue({ name: DIDI_ORDER_FORWARDING_QUEUE }),
  ],
  controllers: [
    DidiOrderWebhooksController,
    DidiOrderWebhookEventsController,
    CckAttemptController,
    CentralDidiOrderWebhookEventsController,
  ],
  providers: [
    { provide: PrismaService, useExisting: OrderPrismaService },
    OrderCreationOutboxService,
    CompletionRateOrderService,
    DidiOrderWebhooksService,
    CckAttemptService,
    DidiOrderWebhookEventsService,
    DidiOrderForwardingService,
    DidiOrderForwardingProcessor,
  ],
})
export class DidiOrderWebhooksModule {}
