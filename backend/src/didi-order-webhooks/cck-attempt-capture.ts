import { Logger } from '@nestjs/common';
import type { IncomingMessage } from 'http';
import type { PrismaService } from '../prisma/prisma.service';
import { encodeCckBody } from './cck-codec';
import { captureForCck, cckOrderEvent } from './cck-scope';
import { createCancellationAttempt } from './cck-retention';

const MAX_BODY_BYTES = 64 * 1024;
const MAX_BODY_WAIT_MS = 2_000;
const logger = new Logger('CckAttemptCapture');

interface CckDelivery {
  deliveryId: string;
  applicationId: string;
  eventType: string;
  orderId: string | null;
  hostname: string;
  attempt: number;
}

export interface CckResponseCapture {
  body?: Buffer;
  contentType?: string | null;
  encoding?: string | null;
  truncated?: boolean;
  issue?: string;
}

// Keep only the media type and a known charset. Boundaries, cookies, credentials
// and arbitrary response header parameters have no place in the audit metadata.
function mediaType(header: string | undefined) {
  const [type, ...parameters] = (header ?? '').split(';').map(s => s.trim());
  if (!/^[a-z0-9.+_-]{1,64}\/[a-z0-9.+_-]{1,128}$/i.test(type)) return null;
  const charset = parameters.find(p => /^charset\s*=\s*"?(?:utf-8|us-ascii|iso-8859-1|utf-16(?:be|le)?)"?$/i.test(p));
  return charset ? type + '; ' + charset : type;
}

function contentEncoding(header: string | undefined) {
  if (!header || header.length > 64) return null;
  return header.split(',').every(s => /^(gzip|deflate|br|identity|zstd|compress|x-gzip)$/i.test(s.trim()))
    ? header : null;
}

// The HTTP status is already known. A partial, slow or oversized body can
// truncate the audit copy, but must never turn an acknowledged send into a retry.
export function collectCckResponse(
  response: IncomingMessage, capture: CckResponseCapture, remainingMs: number,
): Promise<void> {
  return new Promise(resolve => {
    capture.contentType = mediaType(response.headers['content-type']);
    capture.encoding = contentEncoding(response.headers['content-encoding']);
    const body = Buffer.alloc(MAX_BODY_BYTES);
    let size = 0;
    let done = false;
    const finish = (issue?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      capture.body = body.subarray(0, size);
      capture.truncated = Boolean(issue);
      capture.issue = issue;
      resolve();
      if (!response.destroyed) response.destroy();
    };
    const incomplete = () => finish('Forwarding response body was incomplete');
    const timer = setTimeout(() => finish('Forwarding response body timed out'),
      Math.min(MAX_BODY_WAIT_MS, Math.max(0, remainingMs)));
    // Keep an error listener after abort, since Node can emit both events.
    response.once('error', incomplete);
    response.once('aborted', incomplete);
    response.once('close', incomplete);
    response.once('end', () => response.complete === false ? incomplete() : finish());
    response.on('data', (chunk: Buffer) => {
      if (done) return;
      const copied = chunk.copy(body, size);
      size += copied;
      if (copied < chunk.length) finish('Forwarding response body exceeds 64 KiB');
    });
    if (response.aborted || response.destroyed) incomplete();
  });
}

export async function sendWithCckCapture(
  prisma: PrismaService, key: string, delivery: CckDelivery, rawBody: Buffer,
  send: (capture?: CckResponseCapture) => Promise<number>,
): Promise<number> {
  const { applicationId, ...metadata } = delivery;
  if (!captureForCck(applicationId, delivery.hostname, delivery.eventType)) return send();
  const event = cckOrderEvent(rawBody);
  if (event?.kind !== 'cancelled' || event.orderId !== delivery.orderId || event.eventType !== delivery.eventType) {
    return send();
  }

  let id: string | undefined;
  let sentAt: Date;
  try {
    const requestEncrypted = await encodeCckBody(rawBody, key);
    sentAt = new Date();
    const row = await createCancellationAttempt(prisma, {
      ...metadata, orderId: event.orderId, requestEncrypted, sentAt,
    });
    id = row?.id;
  } catch {
    logger.warn('CCK attempt could not be recorded before sending');
    return send();
  }

  if (!id) return send();
  const response: CckResponseCapture = {};
  let status: number | null = null;
  let errorMessage: string | null = null;
  try {
    status = await send(response);
    if (status < 200 || status >= 300) errorMessage = 'Forwarding endpoint returned HTTP ' + status;
    return status;
  } catch (error) {
    errorMessage = error instanceof Error && error.message === 'Forwarding request timed out'
      ? 'Forwarding request timed out' : 'Forwarding request failed';
    throw error;
  } finally {
    const finishedAt = new Date();
    try {
      const responseEncrypted = response.body ? await encodeCckBody(response.body, key) : null;
      // The store may have confirmed during the POST. Zero matches are then
      // expected and must never recreate the deleted request or response.
      await prisma.cckWebhookAttempt.updateMany({
        where: { id },
        data: {
          finishedAt, durationMs: Math.max(0, finishedAt.getTime() - sentAt.getTime()),
          httpStatus: status, errorMessage: [errorMessage, response.issue].filter(Boolean).join('; ') || null,
          responseEncrypted, responseTruncated: response.truncated ?? false,
          responseBytes: response.body?.length ?? null,
          responseContentType: response.contentType ?? null, responseEncoding: response.encoding ?? null,
        },
      });
    } catch {
      // An audit failure must not replay a request that may have reached CCK.
      logger.warn('CCK attempt result could not be recorded');
    }
  }
}
