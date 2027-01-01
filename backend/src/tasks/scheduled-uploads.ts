import { BadRequestException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CreateTaskDto } from './dto/create-task.dto';
import type { HoursReviewService } from './special-hours-review.service';

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const original = new RegExp('^' + uuid + '\\.xlsx$', 'i');
const reviewed = new RegExp('^(\\d{13}-' + uuid + ')\\.xlsx$');
const reserved = new RegExp('^' + uuid + '-([a-f0-9]{64})-(\\d{13}-' + uuid + ')\\.xlsx$');
const fingerprint = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const temp = (name: string) => join(process.cwd(), 'uploads', 'temp', name);
const unavailable = () => new BadRequestException('The Excel upload is missing or invalid. Upload the workbook again.');
const maxBytes = 5 * 1024 * 1024;

export function isHoursUpload(name?: string | null) {
  return name === 'schedule_update_permanent' || name === 'schedule_update_dates';
}

// A job that consumes a workbook may unlink it. Give every reservation a new
// working file, even when the same validated upload is used by two tasks.
// Keep file I/O outside the transaction. The regular sweep collects orphans
// after a crash or an ambiguous commit without deleting a committed input.
export async function reserveScheduledUploads(
  dto: CreateTaskDto,
  fields: ReadonlyArray<{ id: string; tipo: string }>,
  hours: boolean,
  ownerId: string,
  reviews?: Pick<HoursReviewService, 'download'>,
): Promise<CreateTaskDto> {
  if (!dto.formValues?.length) return dto;
  const files = new Set(fields.filter(f => f.tipo === 'file').map(f => f.id));
  const formValues = dto.formValues.map(value => ({ ...value }));
  const created: string[] = [];
  try {
    for (const field of formValues) {
      if (!files.has(field.formFieldId)) continue;
      const name = field.value ?? '';
      const id = hours && reviewed.exec(name)?.[1];
      // UUID-only inputs include uploads validated just before the rollout.
      // Reserved keys are never accepted as an input, even for immediate jobs.
      if (!id && !original.test(name)) throw unavailable();
      if (!dto.scheduledStart && !id) continue;
      const source = temp(name);
      const info = await lstat(source).catch(() => null);
      if (!info?.isFile() || !info.size || info.size > maxBytes) throw unavailable();
      const bytes = await readFile(source).catch(() => null);
      if (!bytes || bytes.length !== info.size) throw unavailable();
      if (id) {
        const copy = await reviews?.download(id, dto.taskTypeId, { id: ownerId, roles: [] }, true);
        if (!copy || !bytes.equals(copy.bytes)) throw unavailable();
      }
      if (!dto.scheduledStart) continue;
      const key = randomUUID() + '-' + fingerprint(bytes) + (id ? '-' + id : '') + '.xlsx';
      await writeFile(temp(key), bytes, { flag: 'wx', mode: 0o600 });
      created.push(key);
      field.value = key;
    }
    return { ...dto, formValues };
  } catch (error) {
    await Promise.all(created.map(key => unlink(temp(key)).catch(() => undefined)));
    throw error;
  }
}

// Only repair an absent input before the first dispatch. Missing input on a
// replay can mean that the preceding worker already sent the update to DiDi.
export async function restoreScheduledHours(
  name: string,
  task: { taskTypeId: string; createdById: string },
  firstDispatch: boolean,
  reviews: Pick<HoursReviewService, 'download'>,
) {
  const match = reserved.exec(name);
  const legacyCopy = new RegExp('^' + uuid + '-([a-f0-9]{64})\\.xlsx$').exec(name);
  if (!match && !legacyCopy && !original.test(name)) throw unavailable();
  const digest = match?.[1] ?? legacyCopy?.[1];
  const id = match?.[2];
  const path = temp(name);
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (info) {
    if (!info.isFile() || !info.size || info.size > maxBytes) throw unavailable();
    if (digest && fingerprint(await readFile(path)) !== digest) throw unavailable();
    return false;
  }
  if (!id || !firstDispatch) {
    throw new Error('Scheduled Excel missing. Check previous attempts before resubmitting. No automatic replay.');
  }
  const { bytes } = await reviews.download(id, task.taskTypeId, {id: task.createdById, roles: []}, true);
  if (!bytes.length || bytes.length > maxBytes || fingerprint(bytes) !== digest) throw unavailable();
  await mkdir(temp(''), {recursive:true});
  // Publish only complete bytes, never replace a concurrent recovery.
  const staging = temp('.restore-' + randomUUID());
  await writeFile(staging, bytes, {flag:'wx', mode:0o600});
  try { await link(staging, path); }
  finally { await unlink(staging).catch(() => undefined); }
  return true;
}
