import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { WebhookEvent } from '@prisma/client';

export interface WebhookPayload {
  text: string;
  attachments?: {
    title?: string;
    text?: string;
    color?: string;
    images?: { url: string }[];
  }[];
}

@Injectable()
export class WebhookSenderService {
  private readonly logger = new Logger(WebhookSenderService.name);

  constructor(private prisma: PrismaService) {}

  async sendForStep(stepDefinitionId: string, event: WebhookEvent, payload: WebhookPayload) {
    const stepWebhooks = await this.prisma.stepWebhook.findMany({
      where: { stepDefinitionId },
      include: { webhook: true },
    });

    const targets = stepWebhooks.filter((sw) => sw.events.includes(event));
    await Promise.allSettled(targets.map((sw) => this.send(sw.webhook.url, payload)));
  }

  async sendAlert(payload: WebhookPayload) {
    const alertWebhooks = await this.prisma.webhook.findMany({ where: { isAlerts: true } });
    await Promise.allSettled(alertWebhooks.map((w) => this.send(w.url, payload)));
  }

  async sendToWebhook(webhookId: string, payload: WebhookPayload, options?: { requireSuccess: boolean }) {
    const webhook = await this.prisma.webhook.findUnique({ where: { id: webhookId } });
    if (!webhook && options?.requireSuccess) throw new Error('Webhook not found');
    if (webhook) await this.send(webhook.url, payload, options?.requireSuccess);
  }

  private async send(url: string, payload: WebhookPayload, requireSuccess = false) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        ...(requireSuccess ? { signal: AbortSignal.timeout(8000), redirect: 'error' as const } : {}),
      });
      if (requireSuccess) {
        await response.body?.cancel();
        if (!response.ok) throw new Error('Webhook returned HTTP ' + response.status);
      }
    } catch (err) {
      if (requireSuccess) throw err;
      this.logger.error(`Webhook failed [${url}]: ${(err as Error).message}`);
    }
  }
}
