import { SftpApiProcessedFile, SftpApiRule, SftpApiRun } from '@prisma/client';
import { isDeepStrictEqual } from 'node:util';
import { PrismaService } from '../prisma/prisma.service';

type Marker = Pick<SftpApiProcessedFile, 'id' | 'fileName' | 'runId' | 'status' | 'fileHash' | 'modifiedAt'>;
type Recovery = { marker: Marker; superseded: Set<string> };

// Avoid comparing timestamps maintained by normal runs (lastReadAt, nextRunAt, etc.).
const sourceFields = [
  'id', 'brandId', 'applicationId', 'sftpApplicationId', 'fileRegex', 'maxFileAgeMinutes',
  'delimiter', 'hasHeader', 'shopSource', 'shopRegex', 'mapping', 'additionalProducts',
  'convertEncoding', 'sourceEncoding', 'renameFile', 'renameRegex', 'renameReplacement',
] as const;

export async function recoverableFiles(
  db: PrismaService, rule: SftpApiRule, run: SftpApiRun, known: Marker[],
  eligible: { name: string; modifyTime: number }[],
) {
  const result = new Map<string, Recovery>();
  const sourceId = (rule as SftpApiRule & { recoveryOf?: string }).recoveryOf;
  if (run.trigger === 'recovery' && !sourceId) return result;
  const times = new Map(eligible.map(file => [file.name, file.modifyTime]));
  const candidates = known.filter(m => m.runId && m.runId !== run.id && (!sourceId || m.runId === sourceId)
    && (m.status === 'read_pending' || (m.fileHash && ['needs_review', 'failed', 'partial_failure'].includes(m.status)))
    && m.modifiedAt && m.modifiedAt.getTime() === times.get(m.fileName));
  if (!candidates.length) return result;

  // Upload history is compacted after 72 hours. Never infer "unsent" from
  // compacted data. Only read metadata, never payloads or encrypted bodies.
  const sources = await db.sftpApiRun.findMany({
    where: { id: { in: [...new Set(candidates.map(m => m.runId!))] }, ruleId: rule.id,
      status: { in: ['needs_review', 'failed', 'partial_failure'] }, mode: run.mode,
      createdAt: { gt: new Date(Date.now() - 71 * 3600_000) } },
    select: { id: true, createdAt: true, snapshot: true },
  });
  const starts = new Map(sources.filter(s => {
    const previous = s.snapshot as unknown as SftpApiRule;
    return previous && sourceFields.every(k => isDeepStrictEqual(previous[k], rule[k]));
  }).map(s => [s.id, s.createdAt.getTime()]));
  if (!starts.size) return result;
  const writes = await db.sftpApiUpload.findMany({
    where: { run: { ruleId: rule.id, createdAt: { gte: new Date(Math.min(...starts.values())) } },
      endpoint: { not: '/v1/auth/authtoken/get' } },
    select: { runId: true, fileName: true, shopId: true, run: { select: { createdAt: true } } },
  });
  // Files in one run are submitted in (mtime, filename) order. Include
  // renamed files, which no longer appear in the directory listing.
  const markers = writes.length ? await db.sftpApiProcessedFile.findMany({
    where: { ruleId: rule.id, runId: { in: [...starts.keys()] } }, select: { fileName: true, modifiedAt: true },
  }) : [];
  const modified = new Map(markers.map(m => [m.fileName, m.modifiedAt?.getTime()]));
  for (const marker of candidates) {
    const start = starts.get(marker.runId!);
    if (start === undefined || writes.some(w => w.fileName === marker.fileName)) continue;
    const superseded = new Set<string>();
    for (const w of writes) {
      if (w.runId !== marker.runId) {
        if (w.run.createdAt.getTime() >= start) superseded.add(w.shopId);
        continue;
      }
      const at = modified.get(w.fileName);
      const original = marker.modifiedAt!.getTime();
      if (at == null || at > original || (at === original && w.fileName.localeCompare(marker.fileName) > 0)) {
        superseded.add(w.shopId);
      }
    }
    result.set(marker.fileName, { marker, superseded });
  }
  return result;
}
