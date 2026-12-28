import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job } from 'bullmq';
import { Prisma, SftpApiRule } from '@prisma/client';
import { createHash } from 'node:crypto';
import { join, posix } from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Writable } from 'node:stream';
import SftpClient = require('ssh2-sftp-client');
import { decrypt, encrypt } from '../common/crypto.util';
import { connectAndListSftp, isTransientSftpError } from './sftp-api-connect';
import { recoverableFiles } from './sftp-api-recovery';
import { confirmMenuTasks, MenuTask, menuTaskId, readMenuReply } from './sftp-api-confirmation';
import { PrismaService } from '../prisma/prisma.service';
import { DIDI_BASE, parseJsonKeepingIds } from '../queue/handlers/didi-food.util';
import { resolveSftpApiApplications } from './sftp-api.credentials';
import { decodeFile, renamedFile, groceryPayload, Item, Mode, mxDate, parseFile, ParseConfig, redact, regexMatches } from './sftp-api.util';
import { SftpApiStockLimiter, STOCK_BATCH_SIZE } from './sftp-api-stock-limiter';
import { appendAdditionalProducts } from './sftp-api-products';

const FULL_ENDPOINT = '/v3/item/item/uploadGrocery';
const STOCK_ENDPOINT = '/v1/item/item/setstockSync';
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_RUN_BYTES = 500 * 1024 * 1024;
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
type Parsed = { name: string; hash: string; shops: string[]; path: string; modified: number; size: number; renamed: string };
type StagedFile = { stores: [string, Item[]][]; reports: string[] };
type FileResult = { file: Parsed; errors: string[]; uncertain: boolean; pending: boolean; attempted: boolean; hasReports: boolean };
type Submitted = MenuTask & { result: FileResult; auditId: string; receipt: Prisma.InputJsonObject };

@Injectable()
@Processor('sftp-api', { concurrency: 2 })
export class SftpApiProcessor extends WorkerHost {
  constructor(private readonly prisma: PrismaService, private readonly config: ConfigService, private readonly stockLimiter: SftpApiStockLimiter) { super(); }

  async process(job: Job<{ runId: string }>) {
    const id = job.data.runId;
    const claimed = await this.prisma.sftpApiRun.updateMany({ where: { id, status: 'pending' }, data: { status: 'running', startedAt: new Date() } });
    if (!claimed.count) {
      const previous = await this.prisma.sftpApiRun.findUnique({ where: { id } });
      if (previous?.status === 'running') await this.review(id, 'La ejecución se interrumpió. Revisa los envíos antes de reprocesar los archivos afectados. La programación no se modifica.');
      return;
    }
    const run = await this.prisma.sftpApiRun.findUniqueOrThrow({ where: { id } });
    const rule = run.snapshot as unknown as SftpApiRule;
    let secret = '';
    let password = '';
    const safeError = (error: unknown) => {
      let message = error instanceof Error ? error.message : 'Error de integración';
      for (const sensitive of [secret, password]) if (sensitive) message = message.split(sensitive).join('<redacted>');
      return message.replace(/(auth_token|app_secret|password)["'\s:=]+[^\s,;&"']+/gi, '$1=<redacted>').slice(0, 1200);
    };
    let client: SftpClient | undefined;
    let failed = 0;
    let skipped = 0;
    let stagingDirectory: string | undefined;
    try {
      const { application, sftpApplication } = await resolveSftpApiApplications(this.prisma, rule);
      const shops = await this.prisma.shop.findMany({
        where: { brandId: rule.brandId, deletedAt: null }, select: { appShopId: true },
      });
      const allowedShops = new Set(shops.map(shop => shop.appShopId).filter(Boolean));
      // An external shop code shared by two brands cannot identify a destination.
      // Keep the production allowlist and exclude ambiguous codes before reading files.
      const otherBrands = sftpApplication.brandLinks.map(link => link.brandId).filter(id => id !== rule.brandId);
      if (otherBrands.length && allowedShops.size) {
        const others = await this.prisma.shop.findMany({
          where: { brandId: { in: otherBrands }, deletedAt: null, brand: { deletedAt: null } },
          select: { appShopId: true },
        });
        for (const shop of others) allowedShops.delete(shop.appShopId.trim());
      }
      if (!allowedShops.size) {
        await this.finish(id, 'no_files', 'La marca no tiene tiendas registradas para actualizar.');
        return;
      }
      const rootPath = posix.normalize(sftpApplication.rootPath?.trim() || '/upload');
      if (!rootPath.startsWith('/') || rootPath.includes('\0')) throw new Error('La ruta raíz de la aplicación SFTP debe ser una ruta absoluta válida');
      const key = this.config.getOrThrow<string>('APP_SECRET_ENCRYPTION_KEY');
      secret = decrypt(application.appSecret, key);
      password = decrypt(sftpApplication.password, key);
      const session = await connectAndListSftp(`sftp-api-${id}`, {
        host: sftpApplication.host, port: sftpApplication.port, username: sftpApplication.username, password,
      }, rootPath, () => this.ensureRunning(id));
      client = session.client;
      const entries = session.entries.filter(e => e.type === '-' && !/[\\/\0]/.test(e.name));
      const matches = regexMatches(rule.fileRegex, entries.map(e => e.name));
      const selectionTime = Date.now();
      const maxAge = (rule.maxFileAgeMinutes ?? 30) * 60_000;
      const eligible = entries.filter((entry, index) => matches[index] && Number.isFinite(entry.modifyTime)
        && selectionTime - entry.modifyTime >= 0 && selectionTime - entry.modifyTime <= maxAge);
      const known = await this.prisma.sftpApiProcessedFile.findMany({
        where: { ruleId: rule.id, fileName: { in: eligible.map(e => e.name) } },
        select: { id: true, runId: true, fileName: true, modifiedAt: true, fileHash: true, status: true },
      });
      const knownByName = new Map(known.map(file => [file.fileName, file]));
      let baselines = 0;
      const recovery = await recoverableFiles(this.prisma, rule, run, known, eligible);
      const fresh = eligible.filter(entry => {
        if (recovery.has(entry.name)) return true;
        if (run.trigger === 'recovery') return false;
        const prior = knownByName.get(entry.name);
        if (!prior) return true;
        // Never turn a pending or ambiguous write into a new submission. A
        // completed marker is eligible for a hash check only with newer mtime.
        return !!prior.modifiedAt && entry.modifyTime > prior.modifiedAt.getTime()
          && ['processed', 'excluded', 'superseded', 'failed', 'partial_failure'].includes(prior.status);
      });
      const captures = rule.shopSource === 'filename' ? regexMatches(rule.shopRegex, fresh.map(f => f.name)) : null;
      const invalidNames = new Set<string>();
      // Keep malformed names for a configuration error, but never download unrelated stores.
      const selected = fresh.filter((_, index) => {
        const shop = captures?.[index]?.[1];
        if (captures && !shop) invalidNames.add(fresh[index].name);
        return !shop || allowedShops.has(shop);
      });
      skipped = eligible.length - selected.length;
      await this.prisma.sftpApiRun.update({ where: { id }, data: { filesSkipped: skipped } });
      if (!selected.length) {
        await this.prisma.sftpApiRule.update({ where: { id: rule.id }, data: { lastReadAt: new Date() } });
        await this.finish(id, 'no_files', 'No hay archivos nuevos elegibles para las tiendas registradas de la marca.');
        return;
      }
      // Full uses the latest snapshot per store, delta applies files oldest first.
      selected.sort((a, b) => a.modifyTime - b.modifyTime || a.name.localeCompare(b.name));
      if (selected.length > 500) throw new Error(`La lectura contiene ${selected.length} archivos nuevos; el límite es 500. Ajusta el regex o la carpeta.`);
      const totalBytes = selected.reduce((sum, f) => sum + f.size, 0);
      if (totalBytes > MAX_RUN_BYTES) throw new Error(`La lectura suma ${(totalBytes / 1024 / 1024).toFixed(2)} MiB; el límite es 500 MiB. Ajusta el regex o la carpeta.`);
      stagingDirectory = await mkdtemp(join(tmpdir(), 'guaro-sftp-api-'));
      const parsed: Parsed[] = [];
      for (const entry of selected) {
        await this.ensureRunning(id);
        const pending = recovery.get(entry.name);
        const previous = !pending && knownByName.get(entry.name);
        let claimed = false;
        if (!pending && !previous) {
          const marker = await this.prisma.sftpApiProcessedFile.createMany({ data: [{ ruleId: rule.id, runId: id, fileName: entry.name,
            modifiedAt: new Date(entry.modifyTime), status: 'processing' }], skipDuplicates: true });
          if (!marker.count) { skipped++; continue; }
          claimed = true;
        }
        try {
          if (invalidNames.has(entry.name)) {
            throw new Error('El regex de tienda debe capturar el app_shop_id en su primer grupo');
          }
          if (entry.size > MAX_FILE_BYTES) throw new Error(`${entry.name} supera 25 MB`);
          const chunks: Buffer[] = [];
          let bytes = 0;
          const destination = new Writable({ write(chunk: Buffer, _encoding, callback) {
            bytes += chunk.length;
            if (bytes > MAX_FILE_BYTES) callback(new Error('Archivo mayor a 25 MB'));
            else { chunks.push(Buffer.from(chunk)); callback(); }
          } });
          const path = posix.join(rootPath, entry.name);
          let after: SftpClient.FileStats;
          try {
            await client.get(path, destination);
            after = await client.stat(path);
          } catch (error) {
            if (!isTransientSftpError(error)) throw error;
            // This file never reached validation. Retain its source and mtime
            // for the same ordering protections as an interrupted upload.
            if (claimed) await this.completeFile(rule.id, entry.name, 'read_pending', safeError(error));
            failed++;
            continue;
          }
          if (after.size !== entry.size || after.modifyTime !== entry.modifyTime || bytes !== entry.size) throw new Error(`${entry.name} cambió durante la lectura`);
          const buffer = Buffer.concat(chunks);
          const fileHash = hash(buffer);
          if (previous) {
            // Compact markers from older releases lost their hash. Establish
            // a baseline without uploading, even if the timestamp has changed.
            const baseline = !previous.fileHash || fileHash === previous.fileHash;
            const claim = await this.prisma.sftpApiProcessedFile.updateMany({
              where: { id: previous.id, ruleId: rule.id, runId: previous.runId, status: previous.status,
                modifiedAt: previous.modifiedAt, fileHash: previous.fileHash },
              data: { modifiedAt: new Date(entry.modifyTime), fileHash,
                ...(!baseline && { runId: id, status: 'processing', processedAt: null, error: null }) },
            });
            if (!previous.fileHash && claim.count) baselines++;
            if (baseline || !claim.count) { skipped++; continue; }
            claimed = true;
          }
          if (pending && ((pending.marker.fileHash !== null && fileHash !== pending.marker.fileHash)
            || Date.now() - entry.modifyTime > maxAge)) {
            skipped++; continue;
          }
          const content = decodeFile(buffer, rule);
          const reports: string[] = [];
          const stores = parseFile(content, entry.name, rule as unknown as ParseConfig, run.mode as Mode, reports, allowedShops);
          if (pending) {
            // A shared file is the unit of deduplication. Do not move its marker
            // if a later write would be forgotten on a second interruption.
            if ([...stores.keys()].some(shop => pending.superseded.has(shop))) {
              await this.prisma.sftpApiProcessedFile.updateMany({
                where: { ...pending.marker, ruleId: rule.id },
                data: { status: 'superseded', processedAt: new Date(), error: 'Se omitió el archivo por un envío posterior a una de sus tiendas.' },
              });
              skipped++; continue;
            }
            const sourceRun = pending.marker.runId;
            const claim = await this.prisma.sftpApiProcessedFile.updateMany({
              where: { ...pending.marker, ruleId: rule.id },
              data: { runId: id, status: 'processing', processedAt: null },
            });
            if (!claim.count) { skipped++; continue; }
            claimed = true;
            reports.push(`Recuperado de la ejecución ${sourceRun} sin envío previo.`);
          }
          if (!stores.size) {
            skipped++;
            await this.prisma.sftpApiProcessedFile.update({ where: { ruleId_fileName: { ruleId: rule.id, fileName: entry.name } }, data: { fileHash } });
            await this.completeFile(rule.id, entry.name, 'excluded', reports.join('\n'));
            continue;
          }
          appendAdditionalProducts(stores, rule.additionalProducts, run.mode as Mode, reports);
          const newName = rule.renameFile ? renamedFile(entry.name, rule.renameRegex, rule.renameReplacement) : entry.name;
          if (newName !== entry.name && await client.exists(posix.join(rootPath, newName))) throw new Error('El nombre de destino ya existe: ' + newName);
          // Keep only the index in memory. Encrypt temporary product data using the
          // existing application key; never use remote filenames as local paths.
          const stagedPath = join(stagingDirectory, `${parsed.length}.enc`);
          const staged: StagedFile = { stores: [...stores].map(([shop, items]) => [shop, [...items.values()]]), reports };
          await writeFile(stagedPath, encrypt(JSON.stringify(staged), key), { mode: 0o600 });
          await this.prisma.sftpApiProcessedFile.update({ where: { ruleId_fileName: { ruleId: rule.id, fileName: entry.name } }, data: { fileHash, error: reports.join('\n') || null } });
          await this.prisma.sftpApiRun.update({ where: { id }, data: { filesRead: { increment: 1 } } });
          await this.prisma.sftpApiRule.update({ where: { id: rule.id }, data: { lastReadAt: new Date() } });
          parsed.push({ name: entry.name, hash: fileHash, shops: [...stores.keys()], path: stagedPath, modified: entry.modifyTime, size: entry.size, renamed: newName });
        } catch (error) {
          failed++;
          if (claimed) await this.completeFile(rule.id, entry.name, 'failed', safeError(error));
        }
      }
      if (!parsed.length && !failed) {
        await this.prisma.sftpApiRun.update({ where: { id }, data: { filesSkipped: skipped } });
        await this.prisma.sftpApiRule.update({ where: { id: rule.id }, data: { lastReadAt: new Date() } });
        await this.finish(id, 'no_files', baselines
          ? `Se guardó la primera huella de ${baselines} archivos históricos. No se reenviaron. Revisa si requieren una nueva carga.`
          : 'Sin productos nuevos para tiendas registradas de esta marca.');
        return;
      }
      if (!rule.renameFile) await client.end().catch(() => undefined);
      // Validate the entire selection before replacing any remote menu.
      const latestByShop = new Map<string, Parsed>();
      for (const file of parsed) for (const shop of file.shops) latestByShop.set(shop, file);
      const configHash = hash(JSON.stringify({ version: 2, base: DIDI_BASE, appId: application.appId, sftpApplicationId: rule.sftpApplicationId, mode: run.mode, mapping: rule.mapping, shopSource: rule.shopSource, shopRegex: rule.shopRegex }));
      const checks: Submitted[] = [];
      const fullResults: FileResult[] = [];
      let waiting = 0;
      for (const file of parsed) {
        await this.ensureRunning(id);
        const staged = JSON.parse(decrypt(await readFile(file.path, 'utf8'), key)) as StagedFile;
        const resultFile: FileResult = { file, errors: [], uncertain: false, pending: false, attempted: false, hasReports: !!staged.reports.length };
        const fileErrors = resultFile.errors;
        for (const [shop, items] of staged.stores) {
          if (run.mode === 'full' && latestByShop.get(shop) !== file) continue;
          await this.ensureRunning(id);
          resultFile.attempted = true;
          const batches: Item[][] = [];
          if (run.mode === 'full') batches.push(items);
          else for (let offset = 0; offset < items.length; offset += STOCK_BATCH_SIZE) batches.push(items.slice(offset, offset + STOCK_BATCH_SIZE));
          let token: string | undefined;
          for (const batch of batches) {
            await this.ensureRunning(id);
            const batchConfigHash = hash(configHash + JSON.stringify(batch));
            if (!token) {
              try { token = await this.auth(application.appId, secret, shop); }
              catch (error) {
                const message = `Tienda ${shop}: ${safeError(error)}`;
                const sentAt = new Date();
                const payload = { app_id: application.appId, app_shop_id: shop };
                await this.prisma.sftpApiUpload.create({ data: { runId: id, shopId: shop, fileName: file.name, fileHash: file.hash,
                  configHash: batchConfigHash, endpoint: '/v1/auth/authtoken/get', itemCount: 0, payload,
                  encryptedBody: encrypt(JSON.stringify(payload), key), status: 'failed', error: message, sentAt, sentAtMx: mxDate(sentAt) } });
                failed++; fileErrors.push(message);
                break;
              }
            }
            const endpoint = run.mode === 'full' ? FULL_ENDPOINT : STOCK_ENDPOINT;
            const payload = { auth_token: token, ...(run.mode === 'full' ? groceryPayload(shop, batch) : { stock_list: batch }) };
            const body = JSON.stringify(payload);
            const cooldown = run.mode === 'delta' ? await this.stockLimiter.acquire(application.appId, shop, () => this.ensureRunning(id)) : undefined;
            // A cooldown can exceed a minute. Do not send stale recovery data.
            if (recovery.has(file.name) && Date.now() - file.modified > maxAge) {
              await cooldown?.();
              failed++;
              fileErrors.push(`Tienda ${shop}: el archivo venció antes de recuperar el envío.`);
              break;
            }
            const sentAt = new Date();
            // The exact request is encrypted; UI/export receive the same JSON with the token masked.
            const audit = await this.prisma.sftpApiUpload.create({ data: {
              runId: id, shopId: shop, fileName: file.name, fileHash: file.hash, configHash: batchConfigHash, endpoint, itemCount: batch.length,
              payload: redact(payload) as Prisma.InputJsonValue, encryptedBody: encrypt(body, key), sentAt, sentAtMx: mxDate(sentAt),
            } });
            let response: Response;
            let result: Record<string, any>;
            try {
              await this.ensureRunning(id);
              // Compatibility with the existing DiDi Grocery signing protocol:
              // MD5 of the exact JSON body + app secret, sent only over HTTPS.
              // Not used for storage encryption (AES-GCM) or file hashes (SHA-256).
              // Changing this requires a provider-supported signing protocol.
              response = await fetch(DIDI_BASE + endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
                headers: { 'content-type': 'application/json; charset=utf-8', 'didi-header-sign': createHash('md5').update(body + secret).digest('hex') }, body });
              result = readMenuReply(await response.text());
              if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Respuesta API no válida');
              const hasTask = run.mode === 'full' && menuTaskId(result);
              if (!hasTask && (typeof result.errno !== 'number' || response.status >= 500 || response.status === 408
                || (run.mode === 'full' && (menuTaskId(result) === null || result.errno === 0)))) {
                throw new Error('Respuesta de carga ambigua');
              }
            } catch {
              await this.prisma.sftpApiUpload.update({ where: { id: audit.id }, data: { status: 'unknown', error: 'No se pudo confirmar la respuesta; revisa la tienda antes de repetir', durationMs: Date.now() - sentAt.getTime() } });
              failed++; resultFile.uncertain = true;
              fileErrors.push(`Tienda ${shop}: respuesta no confirmada; revisa el reporte antes de reprocesar`);
              break;
            } finally {
              await cooldown?.();
            }
            const ok = response.ok && result.errno === 0;
            const taskId = menuTaskId(result);
            const submitted = run.mode === 'full' && !!taskId;
            let cleanText = JSON.stringify(redact(result));
            for (const sensitive of [secret, password, token]) if (sensitive) cleanText = cleanText.split(JSON.stringify(sensitive).slice(1, -1)).join('<redacted>');
            const cleanResult = JSON.parse(cleanText) as Prisma.InputJsonObject;
            await this.prisma.sftpApiUpload.update({ where: { id: audit.id }, data: {
              status: submitted ? 'confirmation_pending' : ok ? 'succeeded' : 'failed', httpStatus: response.status,
              response: cleanResult, taskId: taskId == null ? null : String(taskId),
              error: ok || submitted ? null : `API errno=${result.errno}; HTTP ${response.status}`, durationMs: Date.now() - sentAt.getTime(),
            } });
            if (submitted && taskId) {
              checks.push({ taskId, shop, token, auditId: audit.id, receipt: cleanResult, result: resultFile });
            } else if (ok) await this.prisma.sftpApiRule.update({ where: { id: rule.id }, data: { lastUploadAt: sentAt } });
            else {
              failed++;
              fileErrors.push(`Tienda ${shop}: API errno=${result.errno}; HTTP ${response.status}`);
              break; // Stop only this shop's remaining batches; continue with other stores.
            }
          }
        }
        if (run.mode === 'full') {
          fullResults.push(resultFile);
        } else {
          failed += await this.finalize(id, rule.id, resultFile, staged.reports, client, rootPath, safeError);
        }
      }

      // Persist every receipt before querying tasks. No code in this phase
      // can call uploadGrocery or retry an ambiguous write.
      await confirmMenuTasks(application.id, checks, () => this.ensureRunning(id),
        shop => this.auth(application.appId, secret, shop), async (task, final, polls) => {
          await this.prisma.sftpApiUpload.update({ where: { id: task.auditId }, data: {
            status: final.status, error: final.error,
            response: { ...task.receipt, taskConfirmation: { taskStatus: final.taskStatus, issues: final.issues, polls } },
          } });
          if (final.status === 'succeeded') {
            await this.prisma.sftpApiRule.update({ where: { id: rule.id }, data: { lastUploadAt: new Date() } });
            return;
          }
          task.result.errors.push(`Tienda ${task.shop}, Task ID ${task.taskId}: ${final.error}`);
          if (final.status === 'confirmation_pending') {
            waiting++;
            task.result.pending = true;
          } else {
            failed++;
            if (final.status === 'unknown') task.result.uncertain = true;
          }
        });
      for (const result of fullResults) {
        await this.ensureRunning(id);
        // Large product lists and row reports stay in the encrypted staging area.
        const reports = result.hasReports
          ? (JSON.parse(decrypt(await readFile(result.file.path, 'utf8'), key)) as StagedFile).reports : [];
        failed += await this.finalize(id, rule.id, result, reports, client, rootPath, safeError);
      }
      await this.prisma.sftpApiRun.update({ where: { id }, data: { filesSkipped: skipped } });
      const warning = [
        ...(failed || waiting ? [`${failed} errores de archivo o tienda. ${waiting} Task ID pendientes. Consulta los reportes antes de repetir una carga.`] : []),
        ...(baselines ? [`Se guardó la primera huella de ${baselines} archivos históricos sin reenviarlos.`] : []),
      ].join(' ') || undefined;
      await this.finish(id, failed ? 'partial_failure' : waiting ? 'confirmation_pending' : 'succeeded', warning);
    } catch (error) {
      const uncertain = await this.prisma.sftpApiUpload.count({ where: { runId: id, status: 'sending' } })
        || await this.prisma.sftpApiUpload.count({ where: { runId: id, status: 'confirmation_pending' } });
      if (uncertain) await this.review(id, 'Ejecución interrumpida tras preparar un envío; requiere revisión. La programación no se modifica.');
      else {
        await this.prisma.sftpApiProcessedFile.updateMany({ where: { runId: id, status: 'processing' }, data: { status: 'failed', error: safeError(error), processedAt: new Date() } });
        await this.finish(id, 'failed', safeError(error));
      }
    } finally {
      await client?.end().catch(() => undefined);
      // This path is exclusively created by mkdtemp above, never supplied by SFTP.
      if (stagingDirectory) await rm(stagingDirectory, { recursive: true, force: true });
    }
  }

  private async finalize(runId: string, ruleId: string, result: FileResult, reports: string[],
    client: SftpClient, root: string, safeError: (error: unknown) => string) {
    const { file, errors, attempted } = result;
    let failures = 0;
    if (attempted && !errors.length && file.renamed !== file.name) {
      try {
        await this.ensureRunning(runId);
        const originalPath = posix.join(root, file.name);
        const targetPath = posix.join(root, file.renamed);
        const current = await client.stat(originalPath);
        if (current.size !== file.size || current.modifyTime !== file.modified) throw new Error('El archivo cambió antes de renombrarlo');
        if (await client.exists(targetPath)) throw new Error('El nombre de destino ya existe: ' + file.renamed);
        // Only a previously reserved alias can be reused when its remote file
        // has been removed. Never replace an active marker from another run.
        const alias = await this.prisma.sftpApiProcessedFile.createMany({ data: [{ ruleId,
          fileName: file.renamed, fileHash: file.hash, status: 'processed', processedAt: new Date() }], skipDuplicates: true });
        if (!alias.count) {
          const reused = await this.prisma.sftpApiProcessedFile.updateMany({
            where: { ruleId, fileName: file.renamed, status: 'processed', runId: null, modifiedAt: null },
            data: { fileHash: file.hash, processedAt: new Date() },
          });
          if (!reused.count) throw new Error('El nombre de destino ya está registrado: ' + file.renamed);
        }
        await client.rename(originalPath, targetPath);
        reports.push('Archivo renombrado a ' + file.renamed);
      } catch (error) {
        failures++;
        errors.push('Envíos confirmados. No se pudo renombrar: ' + safeError(error));
      }
    }
    const status = result.uncertain ? 'needs_review' : result.pending ? 'confirmation_pending'
      : errors.length ? 'partial_failure' : attempted ? 'processed' : 'superseded';
    await this.completeFile(ruleId, file.name, status, [...errors, ...reports].join('\n') || undefined);
    await rm(file.path, { force: true });
    return failures;
  }

  private async completeFile(ruleId: string, fileName: string, status: string, error?: string) {
    await this.prisma.sftpApiProcessedFile.update({ where: { ruleId_fileName: { ruleId, fileName } },
      data: { status, error: error ?? null, processedAt: status === 'confirmation_pending' ? null : new Date() } });
  }

  private async auth(appId: string, secret: string, shop: string): Promise<string> {
    const url = new URL(DIDI_BASE + '/v1/auth/authtoken/get');
    url.searchParams.set('app_id', appId);
    url.searchParams.set('app_secret', secret);
    url.searchParams.set('app_shop_id', shop);
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    const result = parseJsonKeepingIds(await response.text());
    if (!response.ok || result?.errno !== 0 || !result?.data?.auth_token) throw new Error(`Autenticación API rechazada (HTTP ${response.status})`);
    return result.data.auth_token;
  }
  private async ensureRunning(id: string) {
    if (!await this.prisma.sftpApiRun.count({ where: { id, status: 'running' } })) throw new Error('La ejecución ya no está activa');
  }
  private async finish(id: string, status: string, error?: string) {
    await this.prisma.sftpApiRun.updateMany({ where: { id, status: 'running' }, data: { status, error: error ?? null, finishedAt: new Date() } });
  }
  private async review(id: string, error: string) {
    await this.prisma.$transaction([
      this.prisma.sftpApiUpload.updateMany({ where: { runId: id, status: 'sending' }, data: { status: 'unknown', error } }),
      this.prisma.sftpApiProcessedFile.updateMany({ where: { runId: id, status: 'processing' }, data: { status: 'needs_review', error, processedAt: new Date() } }),
      this.prisma.sftpApiRun.updateMany({ where: { id, status: 'running' }, data: { status: 'needs_review', error, finishedAt: new Date() } }),
    ]);
  }
}
