import { retryPoolWait } from '../prisma/pool-control';
import { ContainFailure } from '../queue/contain-failure';
import { assertStockLayoutVerified } from './stock-layout.util';
import { assertStockTargetsInSource, resolveStockSource } from './stock-source.util';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Country, FileIntegrationKind, FileIntegrationRule, Prisma } from '@prisma/client';
import { Job } from 'bullmq';
import { createHash } from 'crypto';
import { mkdir, writeFile } from 'fs/promises';
import { posix, resolve } from 'path';
import SftpClient = require('ssh2-sftp-client');
import { PrismaService } from '../prisma/prisma.service';
import { appShopIdFromFileName, cityClubFileMatches, detectDelimiter, fileMatchesAppShopIds, filesModifiedToday, filterSftpRows, looksLikeCityClub, normalizeUpc, priceFilterTimeZone, sorianaShopIdFromFileName, sorianaStockFilesForToday, wildcardToRegExp } from './file-integration.util';
import { lastTimestampDate, localDateKey, transformDailyStatusCsv } from './daily-status-activation.util';
import { parsePromotionLines, promotionShopIdFromFileName } from './promotion-file.util';
import { SftpConnectionService } from './sftp-connection.service';
import { StorePromotionStorageService } from './store-promotion-storage.service';
import { extractStoreFileDate, pickStoreFileCandidate, splitStoreFile } from './store-file-splitter.util';
import { normalizeStockTargets, StockOutputSnapshot, transformSorianaStock } from './stock-transform.util';

class FileIntegrationCancelledError extends Error {}
class SftpOperationTimeoutError extends Error {}

const PROMOTION_SHOPS_PER_RUN_LIMIT = 20;
const FILE_STATE_RETENTION_DAYS = 7;
const STOCK_STATE_RETENTION_DAYS = 1;
const FILE_MAX_ATTEMPTS = 3;

interface RemoteFileMetadata {
  name: string;
  size: number;
  modifyTime: number;
}

interface FileResult {
  fileName: string;
  appShopId?: string;
  size: number;
  modifiedAt: string;
  rowsRead: number;
  rowsKept: number;
  rowsRemoved: number;
  invalidAmounts: number;
  rowsRemovedByAmount?: number;
  rowsRemovedByUpc?: number;
  delimiter: string;
  outputFile?: string;
  beforeFile?: string;
  afterFile?: string;
  backupRemotePath?: string;
  remoteReplaced?: boolean;
  promotionsStored?: number;
  invalidRows?: number;
  rowsChanged?: number;
  rowsAlreadyAdjusted?: number;
  alreadyActiveLines?: number;
  skipped?: string;
  error?: string;
}

@Injectable()
@Processor('file-integrations', { concurrency: 2 })
export class FileIntegrationProcessor extends WorkerHost {
  private readonly logger = new Logger(FileIntegrationProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sftp: SftpConnectionService,
    private readonly promotionStorage: StorePromotionStorageService,
    private readonly config: ConfigService,
  ) { super(); }

  async process(job: Job<{ executionId: string }>) {
    const started = Date.now();
    const executionId = job.data.executionId;
    const claimed = await this.prisma.fileIntegrationExecution.updateMany({
      where: { id: executionId, status: 'pending', cancelRequested: false },
      data: { status: 'running', startedAt: new Date(), errorMessage: null },
    });
    if (!claimed.count) return;
    const execution = await this.prisma.fileIntegrationExecution.findUnique({
      where: { id: executionId }, include: { rule: true },
    });
    if (!execution) return;
    const { rule } = execution;
    const stateful = rule.kind === FileIntegrationKind.price_filter || rule.kind === FileIntegrationKind.stock_transform;
    if (rule.kind === FileIntegrationKind.store_file_splitter) {
      return this.processStoreFileSplitter(executionId, rule, started);
    }
    if (rule.kind === FileIntegrationKind.daily_status_activation) {
      return this.processDailyStatusActivation(executionId, rule, started);
    }
    const storeArtifacts = rule.kind === FileIntegrationKind.price_filter
      && this.config.get('FILE_INTEGRATIONS_STORE_ARTIFACTS', 'false').toLowerCase() === 'true';
    const excludedUpcs = new Set(rule.excludedUpcs.map(normalizeUpc).filter(Boolean));
    const includedAppShopIds = new Set(rule.includedAppShopIds);
    let cityClubShopIds: Set<string> | null = null;

    const results: FileResult[] = [];
    let filesScanned = 0;
    let filesProcessed = 0;
    let rowsRead = 0;
    let rowsKept = 0;
    let rowsRemoved = 0;
    let bytesRead = BigInt(0);
    let newestModifiedAt = rule.lastRemoteModifiedAt;
    let priceScanAt: Date | null = null;
    let connectedWorkers = 0;
    const requestedStockWorkers = Number(this.config.get('STOCK_SFTP_WORKERS', '15'));
    const stockWorkers = Number.isFinite(requestedStockWorkers)
      ? Math.min(Math.max(Math.trunc(requestedStockWorkers), 1), 15) : 10;
    let lastProgressAt = 0;
    let lastCurrentFileAt = 0;
    let progressTail: Promise<unknown> = Promise.resolve();
    const persistProgress = () => {
      if (rule.kind === FileIntegrationKind.stock_transform && Date.now() - lastProgressAt < 1_000) {
        return Promise.resolve();
      }
      lastProgressAt = Date.now();
      const snapshot = { filesProcessed, rowsRead, rowsKept, rowsRemoved, bytesRead };
      const pending = progressTail.then(() => this.prisma.fileIntegrationExecution.update({
        where: { id: executionId }, data: snapshot,
      }));
      progressTail = pending.catch(() => undefined);
      return pending;
    };

    try {
      if (rule.kind === FileIntegrationKind.price_filter && rule.sourceScope === 'city_club') {
        cityClubShopIds = await this.loadCityClubShopIds();
      }
      const stockTargetShopIds = rule.kind === FileIntegrationKind.stock_transform
        ? new Set(normalizeStockTargets(rule.stockTargets).map(target => target.appShopId))
        : null;
      const stockSource = stockTargetShopIds ? await resolveStockSource(this.prisma, rule.sftpApplicationId) : null;
      if (stockSource && stockTargetShopIds) {
        assertStockLayoutVerified(stockSource);
        assertStockTargetsInSource(stockSource, stockTargetShopIds);
      }
      await this.sftp.withClientPool(rule.sftpApplicationId,
        rule.kind === FileIntegrationKind.stock_transform ? stockWorkers : 1,
        async (clients, rootPath) => {
        connectedWorkers = clients.length;
        const client = clients[0];
        await this.ensureActive(executionId);
        const matcher = wildcardToRegExp(rule.filePattern);
        const matchedFiles = (await this.withSftpTimeout(client, client.list(rootPath), 'SFTP directory listing'))
          .filter(file => file.type === '-' && matcher.test(file.name))
          .sort((a, b) => a.modifyTime - b.modifyTime || a.name.localeCompare(b.name));
        const cityClubIdsForScan = cityClubShopIds;
        const sourceScopedFiles = cityClubIdsForScan
          ? matchedFiles.filter(file => {
              const shopId = sorianaShopIdFromFileName(file.name);
              return shopId ? cityClubIdsForScan.has(shopId) : cityClubFileMatches(file.name, cityClubIdsForScan);
            })
          : matchedFiles;
        const scopedFiles = includedAppShopIds.size > 0
          ? sourceScopedFiles.filter(file => fileMatchesAppShopIds(file.name, includedAppShopIds))
          : sourceScopedFiles;
        const allFiles = rule.kind === FileIntegrationKind.stock_transform
          ? sorianaStockFilesForToday(
              scopedFiles, new Date(started), priceFilterTimeZone(rule.country), stockTargetShopIds!,
            )
          : stateful
            ? filesModifiedToday(scopedFiles, new Date(started), priceFilterTimeZone(rule.country))
            : scopedFiles;
        filesScanned = allFiles.length;
        const newFiles = rule.lastRemoteModifiedAt
          ? allFiles.filter(file => file.modifyTime > rule.lastRemoteModifiedAt!.getTime())
          : allFiles;
        const pricePlan = stateful
          ? await this.priceFilterCandidates(rule.id, rule.fileStateInitializedAt, allFiles,
              rule.kind === FileIntegrationKind.stock_transform ? Math.max(rule.maxFilesPerRun, 2_000) : rule.maxFilesPerRun,
              rule.kind === FileIntegrationKind.stock_transform ? STOCK_STATE_RETENTION_DAYS : FILE_STATE_RETENTION_DAYS)
          : null;
        priceScanAt = pricePlan?.scanAt ?? null;
        const candidates = rule.kind === FileIntegrationKind.complex_promotion_reader
          ? await this.promotionCandidates(
              rule.sftpApplicationId,
              allFiles,
              newFiles,
              Math.min(rule.maxFilesPerRun, PROMOTION_SHOPS_PER_RUN_LIMIT),
            )
          : pricePlan!.files;

        await this.prisma.fileIntegrationExecution.update({
          where: { id: executionId }, data: { filesScanned },
        });
        const outputDir = resolve(process.cwd(), 'uploads', 'integrations', executionId);
        if (storeArtifacts) await mkdir(outputDir, { recursive: true });
        if (rule.kind === FileIntegrationKind.stock_transform
          && this.config.get('FILE_INTEGRATIONS_REMOTE_WRITE_ENABLED', 'false') !== 'true') {
          throw new Error('Remote replacement is disabled in this environment');
        }
        const backupPrepared = rule.kind === FileIntegrationKind.stock_transform && candidates.length > 0;
        if (backupPrepared) {
          const backupDirectory = posix.join(rootPath, '.tequila-backup', executionId);
          await this.withSftpTimeout(client, client.mkdir(backupDirectory, true),
            'creation of ' + backupDirectory);
        }
        let nextFileIndex = 0;
        const processQueue = async (workerClient: SftpClient) => {
        while (nextFileIndex < candidates.length) {
          const file = candidates[nextFileIndex++];
          const client = workerClient;
          await this.ensureActive(executionId);
          if (stateful) {
            const claimedFile = await this.prisma.fileIntegrationFileState.updateMany({
              where: {
                ruleId: rule.id,
                fileName: file.name,
                OR: [{ status: 'pending' }, { status: 'failed', attempts: { lt: FILE_MAX_ATTEMPTS } }],
              },
              data: {
                status: 'running',
                attempts: { increment: 1 },
                processingAt: new Date(),
                lastError: null,
              },
            });
            if (!claimedFile.count) continue;
          }
          if (rule.kind !== FileIntegrationKind.stock_transform || Date.now() - lastCurrentFileAt >= 1_000) {
            lastCurrentFileAt = Date.now();
            await this.prisma.fileIntegrationExecution.update({
              where: { id: executionId }, data: { currentFile: file.name },
            });
          }
          const modifiedAt = new Date(file.modifyTime);
          const base: FileResult = {
            fileName: file.name, size: file.size, modifiedAt: modifiedAt.toISOString(),
            appShopId: appShopIdFromFileName(file.name, includedAppShopIds) ?? undefined,
            rowsRead: 0, rowsKept: 0, rowsRemoved: 0, invalidAmounts: 0, delimiter: rule.delimiter || 'auto',
          };
          let workerDisconnected = false;
          try {
            const remotePath = this.sftp.safeRemotePath(rootPath, file.name);
            const value = await this.withSftpTimeout(
              client,
              client.get(remotePath),
              `download of ${file.name}`,
            );
            await this.ensureActive(executionId);
            const buffer = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
            bytesRead += BigInt(buffer.length);
            const originalText = buffer.toString('utf8');
            const stockFile = rule.kind === FileIntegrationKind.stock_transform;
            const text = stockFile ? originalText : originalText.replace(/^\uFEFF/, '');
            const hasTrailingNewline = stockFile ? false : /\r?\n$/.test(text);
            const lines = stockFile ? [] : text.split(/\r?\n/);
            if (hasTrailingNewline && lines[lines.length - 1] === '') lines.pop();
            const delimiter = stockFile ? '|' : detectDelimiter(lines[0] ?? '', rule.delimiter);
            base.delimiter = delimiter === '\t' ? '\\t' : delimiter;

            if (rule.sourceScope === 'city_club' && !(cityClubShopIds
              ? cityClubFileMatches(file.name, cityClubShopIds)
              : looksLikeCityClub(file.name, lines))) {
              base.skipped = 'File does not belong to City Club';
              results.push(base);
              newestModifiedAt = this.maxDate(newestModifiedAt, modifiedAt);
              if (stateful) {
                await this.markFileDone(rule.id, file.name, modifiedAt, file.size);
              }
              continue;
            }

            if (rule.kind === FileIntegrationKind.complex_promotion_reader) {
              const parsed = parsePromotionLines(lines, delimiter);
              const fileShopId = promotionShopIdFromFileName(file.name);
              const groups = new Map<string, typeof parsed.rows>();
              for (const row of parsed.rows) {
                const group = groups.get(row.shopExternalId) ?? [];
                group.push(row);
                groups.set(row.shopExternalId, group);
              }
              if (groups.size === 0 && fileShopId) groups.set(fileShopId, []);
              for (const [shopExternalId, values] of groups) {
                await this.promotionStorage.replace(
                  rule.sftpApplicationId,
                  shopExternalId,
                  file.name,
                  modifiedAt,
                  values,
                );
              }
              base.rowsRead = parsed.rows.length + parsed.invalidRows;
              base.rowsKept = parsed.rows.length;
              base.invalidRows = parsed.invalidRows;
              base.promotionsStored = parsed.rows.length;
              results.push(base);
              filesProcessed++;
              rowsRead += base.rowsRead;
              rowsKept += base.rowsKept;
              newestModifiedAt = this.maxDate(newestModifiedAt, modifiedAt);
              continue;
            }

            if (rule.kind === FileIntegrationKind.stock_transform) {
              const prior = await this.prisma.fileIntegrationFileState.findUnique({
                where: { ruleId_fileName: { ruleId: rule.id, fileName: file.name } },
                select: { stockFingerprint: true, stockOutputValues: true },
              });
              const expectedShopId = sorianaShopIdFromFileName(file.name);
              if (!stockSource || !expectedShopId || !stockTargetShopIds?.has(expectedShopId)) {
                throw new Error('No se pudo verificar la tienda del archivo de stock');
              }
              if (!Buffer.from(originalText, 'utf8').equals(buffer)) throw new Error('El archivo de stock debe ser UTF-8');
              const layout = stockSource.stockLayout;
              const transformed = transformSorianaStock(originalText, rule.stockRules, rule.stockTargets,
                layout.stockColumn - 1, prior?.stockOutputValues, undefined, layout, expectedShopId);
              base.rowsRead = transformed.rowsRead;
              base.rowsKept = transformed.rowsRead;
              base.rowsAlreadyAdjusted = transformed.rowsAlreadyAdjusted;
              if (prior?.stockFingerprint === transformed.inputFingerprint) {
                base.rowsChanged = 0;
                base.remoteReplaced = false;
                base.skipped = 'Stock values already match the last output';
                newestModifiedAt = this.maxDate(newestModifiedAt, modifiedAt);
                await this.markFileDone(rule.id, file.name, modifiedAt, file.size,
                  transformed.inputFingerprint, transformed.inputSnapshot);
                results.push(base);
                filesProcessed++;
                rowsRead += base.rowsRead;
                rowsKept += base.rowsKept;
                await persistProgress();
                continue;
              }
              base.rowsChanged = transformed.rowsChanged;
              if (transformed.rowsChanged > 0) {
                await this.ensureActive(executionId);
                // Persist the expected output before replacing the remote file. If the
                // worker stops after the rename but before markFileDone, the next scan
                // recognizes our output and does not subtract or reduce it again.
                const prepared = await this.prisma.fileIntegrationFileState.updateMany({
                  where: { ruleId: rule.id, fileName: file.name, status: 'running' },
                  data: { stockFingerprint: transformed.outputFingerprint,
                    stockOutputValues: transformed.outputSnapshot as Prisma.InputJsonValue },
                });
                if (prepared.count !== 1) throw new Error('Stock file state changed before remote replacement');
                const replacement = await this.replaceRemoteFile(
                  client, rootPath, file.name, Buffer.from(transformed.output, 'utf8'), executionId, backupPrepared,
                  this.sha256(buffer),
                );
                base.remoteReplaced = true;
                base.backupRemotePath = replacement.backupPath;
                newestModifiedAt = this.maxDate(newestModifiedAt, replacement.modifiedAt);
                await this.markFileDone(rule.id, file.name, replacement.modifiedAt, replacement.size,
                  transformed.outputFingerprint, transformed.outputSnapshot);
              } else {
                base.remoteReplaced = false;
                if (transformed.rowsAlreadyAdjusted > 0) base.skipped = 'Previously adjusted stock is unchanged';
                newestModifiedAt = this.maxDate(newestModifiedAt, modifiedAt);
                await this.markFileDone(rule.id, file.name, modifiedAt, file.size,
                  transformed.outputFingerprint, transformed.outputSnapshot);
              }
              results.push(base);
              filesProcessed++;
              rowsRead += base.rowsRead;
              rowsKept += base.rowsKept;
              await persistProgress();
              continue;
            }

            const transformed = filterSftpRows(lines, delimiter, {
              filterMode: rule.filterMode,
              thresholdAmount: rule.thresholdAmount === null ? null : Number(rule.thresholdAmount),
              priceColumn: rule.priceColumn,
              upcColumn: rule.upcColumn,
              excludedUpcs,
            });
            base.rowsRead = transformed.rowsRead;
            base.rowsKept = transformed.rowsKept;
            base.rowsRemoved = transformed.rowsRemoved;
            base.rowsRemovedByAmount = transformed.rowsRemovedByAmount;
            base.rowsRemovedByUpc = transformed.rowsRemovedByUpc;
            base.invalidAmounts = transformed.invalidAmounts;
            const output = `${transformed.kept.join('\n')}${hasTrailingNewline ? '\n' : ''}`;
            if (storeArtifacts) {
              const beforeName = `before__${file.name}`;
              const afterName = `after__${file.name}`;
              await writeFile(resolve(outputDir, beforeName), buffer);
              await writeFile(resolve(outputDir, afterName), output, 'utf8');
              base.beforeFile = beforeName;
              base.afterFile = afterName;
              base.outputFile = afterName;
            }
            if (base.rowsRemoved > 0) {
              await this.ensureActive(executionId);
              const replacement = await this.replaceRemoteFile(
                client,
                rootPath,
                file.name,
                Buffer.from(output, 'utf8'),
                executionId,
              );
              base.remoteReplaced = true;
              base.backupRemotePath = replacement.backupPath;
              newestModifiedAt = this.maxDate(newestModifiedAt, replacement.modifiedAt);
              await this.markFileDone(rule.id, file.name, replacement.modifiedAt, replacement.size);
            } else {
              base.remoteReplaced = false;
              newestModifiedAt = this.maxDate(newestModifiedAt, modifiedAt);
              await this.markFileDone(rule.id, file.name, modifiedAt, file.size);
            }
            results.push(base);
            filesProcessed++;
            rowsRead += base.rowsRead;
            rowsKept += base.rowsKept;
            rowsRemoved += base.rowsRemoved;
          } catch (error) {
            if (error instanceof FileIntegrationCancelledError || error instanceof SftpOperationTimeoutError) throw error;
            base.error = this.safeError(error);
            results.push(base);
            if (stateful) {
              await this.markFileFailed(rule.id, file.name, base.error);
            }
            this.logger.warn(`File integration ${executionId} failed for ${file.name}: ${base.error}`);
            workerDisconnected = /ECONNRESET|EPIPE|Connection lost|No SFTP connection|Not connected|ENOTCONN|Channel closed/i.test(base.error);
          }
          await persistProgress();
          if (workerDisconnected) return;
        }
        };
        const settled = await Promise.allSettled(clients.map(processQueue));
        const rejected = settled.find(value => value.status === 'rejected') as PromiseRejectedResult | undefined;
        if (rejected) throw rejected.reason;
      });

      const failed = results.filter(value => value.error).length;
      const status = failed === 0 ? 'done' : filesProcessed > 0 ? 'partial_success' : 'failed';
      const finishedAt = new Date();
      const remainingPending = stateful && priceScanAt
        ? await this.prisma.fileIntegrationFileState.count({
            where: { ruleId: rule.id, status: 'pending', lastSeenAt: priceScanAt },
          })
        : 0;
      await this.prisma.$transaction([
        this.prisma.fileIntegrationExecution.update({
          where: { id: executionId },
          data: {
            status, finishedAt, durationMs: Date.now() - started, filesScanned, filesProcessed,
            rowsRead, rowsKept, rowsRemoved, bytesRead, currentFile: null,
            errorMessage: failed ? `${failed} file(s) failed; see execution details` : null,
            result: {
              files: results,
              newFiles: results.length,
              pendingFiles: remainingPending,
              sftpWorkers: connectedWorkers,
              outputDirectory: storeArtifacts ? executionId : null,
            } as unknown as Prisma.InputJsonValue,
          },
        }),
        this.prisma.fileIntegrationRule.update({
          where: { id: rule.id },
          data: {
            lastRunAt: finishedAt,
            lastRemoteModifiedAt: newestModifiedAt,
            nextRunAt: remainingPending > 0 && rule.active
              ? new Date(finishedAt.getTime() + 60_000)
              : undefined,
          },
        }),
      ]);
    } catch (error) {
      const cancelled = error instanceof FileIntegrationCancelledError;
      if (stateful) {
        await this.prisma.fileIntegrationFileState.updateMany({
          where: { ruleId: rule.id, status: 'running' },
          data: {
            status: cancelled ? 'pending' : 'failed',
            processingAt: null,
            lastError: cancelled ? null : this.safeError(error),
          },
        });
      }
      await this.prisma.fileIntegrationExecution.updateMany({
        where: { id: executionId, status: 'running' },
        data: {
          status: cancelled ? 'cancelled' : 'failed', finishedAt: new Date(), durationMs: Date.now() - started,
          filesScanned, filesProcessed, rowsRead, rowsKept, rowsRemoved, bytesRead, currentFile: null,
          errorMessage: cancelled ? 'Stopped manually' : this.safeError(error),
          result: { files: results } as unknown as Prisma.InputJsonValue,
        },
      });
      if (!cancelled) throw error;
    }
  }

  private async processStoreFileSplitter(executionId: string, rule: FileIntegrationRule, started: number) {
    let filesScanned = 0;
    let rowsRead = 0;
    let rowsKept = 0;
    let rowsRemoved = 0;
    let bytesRead = BigInt(0);
    let sourceFile: string | null = null;
    const uploaded: Array<{ file: string; records: number; remotePath: string }> = [];

    try {
      await this.sftp.withClient(rule.sftpApplicationId, async (client, rootPath) => {
        await this.ensureActive(executionId);
        const matcher = wildcardToRegExp(rule.filePattern);
        const files = (await this.withSftpTimeout(client, client.list(rootPath), 'SFTP directory listing'))
          .filter(file => file.type === '-' && matcher.test(file.name) && !/^preciosdidi_suc_/i.test(file.name));
        filesScanned = files.length;
        const selected = pickStoreFileCandidate(files, rule.sourceScope);
        if (!selected) throw new Error(`No file matching ${rule.filePattern} was found in ${rootPath}`);
        sourceFile = selected.name;
        const date = extractStoreFileDate(selected.name);
        if (!date) throw new Error(`The source file name does not contain _YYYYMMDD_: ${selected.name}`);

        await this.prisma.fileIntegrationExecution.update({
          where: { id: executionId },
          data: { filesScanned, currentFile: selected.name },
        });
        const remotePath = this.sftp.safeRemotePath(rootPath, selected.name);
        const value = await this.withSftpTimeout(client, client.get(remotePath), `download of ${selected.name}`);
        await this.ensureActive(executionId);
        const buffer = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
        bytesRead = BigInt(buffer.length);
        const split = splitStoreFile(buffer.toString('utf8'), date);
        rowsRead = split.totalLines;
        rowsKept = split.totalLines - split.malformed;
        rowsRemoved = split.malformed;

        const remoteWriteEnabled = this.config.get('STORE_FILE_SPLITTER_REMOTE_WRITE_ENABLED', 'false') === 'true'
          || this.config.get('FILE_INTEGRATIONS_REMOTE_WRITE_ENABLED', 'false') === 'true';
        if (!remoteWriteEnabled) {
          throw new Error('Remote upload is disabled in this environment');
        }
        for (const output of split.outputs) {
          await this.ensureActive(executionId);
          const outputPath = this.sftp.safeRemotePath(rootPath, output.fileName);
          const outputBuffer = Buffer.from(output.content, 'utf8');
          await this.withSftpTimeout(client, client.put(outputBuffer, outputPath), `upload of ${output.fileName}`);
          const verification = await this.withSftpTimeout(client, client.get(outputPath), `verification of ${output.fileName}`);
          const verifiedBuffer = Buffer.isBuffer(verification) ? verification : Buffer.from(String(verification));
          if (this.sha256(outputBuffer) !== this.sha256(verifiedBuffer)) {
            throw new Error(`Remote verification failed for ${output.fileName}`);
          }
          uploaded.push({ file: output.fileName, records: output.count, remotePath: outputPath });
        }

        const finishedAt = new Date();
        await this.prisma.$transaction([
          this.prisma.fileIntegrationExecution.update({
            where: { id: executionId },
            data: {
              status: 'done', finishedAt, durationMs: Date.now() - started,
              filesScanned, filesProcessed: 1, rowsRead, rowsKept, rowsRemoved, bytesRead, currentFile: null,
              result: {
                sourceFile: selected.name,
                sourceModifiedAt: new Date(selected.modifyTime).toISOString(),
                malformed: split.malformed,
                outputs: uploaded,
              } as unknown as Prisma.InputJsonValue,
            },
          }),
          this.prisma.fileIntegrationRule.update({
            where: { id: rule.id },
            data: { lastRunAt: finishedAt, lastRemoteModifiedAt: new Date(selected.modifyTime) },
          }),
        ]);
      });
    } catch (error) {
      await this.prisma.fileIntegrationExecution.updateMany({
        where: { id: executionId, status: 'running' },
        data: {
          status: error instanceof FileIntegrationCancelledError ? 'cancelled' : 'failed',
          finishedAt: new Date(), durationMs: Date.now() - started,
          filesScanned, filesProcessed: 0, rowsRead, rowsKept, rowsRemoved, bytesRead, currentFile: null,
          errorMessage: error instanceof FileIntegrationCancelledError ? 'Stopped manually' : this.safeError(error),
          result: { sourceFile, outputs: uploaded } as unknown as Prisma.InputJsonValue,
        },
      });
      if (!(error instanceof FileIntegrationCancelledError)) throw error;
    }
  }

  private async processDailyStatusActivation(executionId: string, rule: FileIntegrationRule, started: number) {
    const results: FileResult[] = [];
    let filesScanned = 0;
    let filesProcessed = 0;
    let rowsRead = 0;
    let rowsKept = 0;
    let rowsChanged = 0;
    let bytesRead = BigInt(0);
    const matchedDate = localDateKey(new Date(), rule.timezone);

    try {
      await this.sftp.withClientPool(rule.sftpApplicationId, rule.parallelism, async (clients, rootPath) => {
        await this.ensureActive(executionId);
        const matcher = wildcardToRegExp(rule.filePattern);
        const allFiles = (await this.withSftpTimeout(clients[0], clients[0].list(rootPath), 'SFTP directory listing'))
          .filter(file => file.type === '-' && matcher.test(file.name));
        filesScanned = allFiles.length;
        const candidates = allFiles
          .filter(file => lastTimestampDate(file.name) === matchedDate)
          .sort((left, right) => left.modifyTime - right.modifyTime || left.name.localeCompare(right.name))
          .slice(0, rule.maxFilesPerRun);
        await this.prisma.fileIntegrationExecution.update({
          where: { id: executionId },
          data: { filesScanned },
        });

        const queues = clients.map(async (client, clientIndex) => {
          for (let index = clientIndex; index < candidates.length; index += clients.length) {
            const file = candidates[index];
            await this.ensureActive(executionId);
            await this.prisma.fileIntegrationExecution.update({
              where: { id: executionId },
              data: { currentFile: file.name },
            });
            const base: FileResult = {
              fileName: file.name,
              size: file.size,
              modifiedAt: new Date(file.modifyTime).toISOString(),
              rowsRead: 0,
              rowsKept: 0,
              rowsRemoved: 0,
              rowsChanged: 0,
              alreadyActiveLines: 0,
              invalidAmounts: 0,
              delimiter: '|',
            };
            try {
              const remotePath = this.sftp.safeRemotePath(rootPath, file.name);
              const value = await this.withSftpTimeout(client, client.get(remotePath), `download of ${file.name}`);
              await this.ensureActive(executionId);
              const buffer = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
              bytesRead += BigInt(buffer.length);
              const transformed = transformDailyStatusCsv(buffer);
              base.rowsRead = transformed.totalLines;
              base.rowsChanged = transformed.changedLines;
              base.rowsRemoved = transformed.changedLines;
              base.rowsKept = Math.max(0, transformed.totalLines - transformed.changedLines);
              base.alreadyActiveLines = transformed.alreadyActiveLines;
              if (transformed.changedLines > 0) {
                const replacement = await this.replaceRemoteFile(
                  client,
                  rootPath,
                  file.name,
                  transformed.output,
                  executionId,
                );
                base.remoteReplaced = true;
                base.backupRemotePath = replacement.backupPath;
              } else {
                base.remoteReplaced = false;
                base.skipped = 'No lines ending in |M were found';
              }
              filesProcessed += 1;
              rowsRead += base.rowsRead;
              rowsKept += base.rowsKept;
              rowsChanged += transformed.changedLines;
              results.push(base);
            } catch (error) {
              if (error instanceof FileIntegrationCancelledError) throw error;
              base.error = this.safeError(error);
              results.push(base);
              this.logger.warn(`Daily status activation ${executionId} failed for ${file.name}: ${base.error}`);
            }
            await this.prisma.fileIntegrationExecution.update({
              where: { id: executionId },
              data: { filesProcessed, rowsRead, rowsKept, rowsRemoved: rowsChanged, bytesRead },
            });
          }
        });
        const settled = await Promise.allSettled(queues);
        const rejection = settled.find(value => value.status === 'rejected') as PromiseRejectedResult | undefined;
        if (rejection) throw rejection.reason;
      });

      results.sort((left, right) => left.fileName.localeCompare(right.fileName));
      const failed = results.filter(value => value.error).length;
      const status = failed === 0 ? 'done' : filesProcessed > 0 ? 'partial_success' : 'failed';
      const finishedAt = new Date();
      await this.prisma.$transaction([
        this.prisma.fileIntegrationExecution.update({
          where: { id: executionId },
          data: {
            status,
            finishedAt,
            durationMs: Date.now() - started,
            filesScanned,
            filesProcessed,
            rowsRead,
            rowsKept,
            rowsRemoved: rowsChanged,
            bytesRead,
            currentFile: null,
            errorMessage: failed ? `${failed} file(s) failed; see execution details` : null,
            result: {
              files: results,
              matchedDate,
              poolSize: rule.parallelism,
              changedLines: rowsChanged,
            } as unknown as Prisma.InputJsonValue,
          },
        }),
        this.prisma.fileIntegrationRule.update({
          where: { id: rule.id },
          data: { lastRunAt: finishedAt },
        }),
      ]);
      this.logger.log(
        `Daily status activation ${rule.name}: ${status}; ${filesProcessed}/${results.length} files; ${rowsChanged} lines changed`,
      );
    } catch (error) {
      const cancelled = error instanceof FileIntegrationCancelledError;
      await this.prisma.fileIntegrationExecution.updateMany({
        where: { id: executionId, status: 'running' },
        data: {
          status: cancelled ? 'cancelled' : 'failed',
          finishedAt: new Date(),
          durationMs: Date.now() - started,
          filesScanned,
          filesProcessed,
          rowsRead,
          rowsKept,
          rowsRemoved: rowsChanged,
          bytesRead,
          currentFile: null,
          errorMessage: cancelled ? 'Stopped manually' : this.safeError(error),
          result: { files: results, matchedDate, poolSize: rule.parallelism } as unknown as Prisma.InputJsonValue,
        },
      });
      if (!cancelled) throw error;
    }
  }

  private async priceFilterCandidates(
    ruleId: string,
    initializedAt: Date | null,
    allFiles: RemoteFileMetadata[],
    limit: number,
    retentionDays: number,
  ) {
    const scanAt = new Date();
    const existing = await this.prisma.fileIntegrationFileState.findMany({
      where: { ruleId },
      select: { fileName: true, sourceModifiedAt: true, fileSize: true, status: true },
    });
    const existingByName = new Map(existing.map(value => [value.fileName, value]));
    const historicallyProcessed = initializedAt
      ? new Set<string>()
      : await this.historicallyProcessedFileNames(ruleId);
    const newFiles = allFiles.filter(file => !existingByName.has(file.name));

    for (let offset = 0; offset < newFiles.length; offset += 1_000) {
      await this.prisma.fileIntegrationFileState.createMany({
        data: newFiles.slice(offset, offset + 1_000).map(file => {
          const done = historicallyProcessed.has(file.name);
          return {
            ruleId,
            fileName: file.name,
            sourceModifiedAt: new Date(file.modifyTime),
            fileSize: BigInt(file.size),
            status: done ? 'done' : 'pending',
            attempts: done ? 1 : 0,
            firstSeenAt: scanAt,
            lastSeenAt: scanAt,
            processedAt: done ? scanAt : null,
          };
        }),
        skipDuplicates: true,
      });
    }

    for (let offset = 0; offset < allFiles.length; offset += 1_000) {
      await this.prisma.fileIntegrationFileState.updateMany({
        where: { ruleId, fileName: { in: allFiles.slice(offset, offset + 1_000).map(file => file.name) } },
        data: { lastSeenAt: scanAt },
      });
    }

    const changedFiles = allFiles.filter(file => {
      const current = existingByName.get(file.name);
      return current && (
        current.sourceModifiedAt.getTime() !== file.modifyTime
        || current.fileSize !== BigInt(file.size)
      );
    });
    for (let offset = 0; offset < changedFiles.length; offset += 500) {
      await this.prisma.$transaction(changedFiles.slice(offset, offset + 500).map(file => (
        this.prisma.fileIntegrationFileState.update({
          where: { ruleId_fileName: { ruleId, fileName: file.name } },
          data: {
            sourceModifiedAt: new Date(file.modifyTime),
            fileSize: BigInt(file.size),
            status: 'pending',
            attempts: 0,
            lastError: null,
            processingAt: null,
            processedAt: null,
            lastSeenAt: scanAt,
          },
        })
      )));
    }

    if (!initializedAt) {
      await this.prisma.fileIntegrationRule.update({
        where: { id: ruleId },
        data: { fileStateInitializedAt: scanAt },
      });
    }
    const retentionCutoff = new Date(scanAt.getTime() - retentionDays * 86_400_000);
    await this.prisma.fileIntegrationFileState.deleteMany({
      where: { ruleId, status: 'done', lastSeenAt: { lt: retentionCutoff } },
    });

    // The remote directory can change while a large batch is being processed.
    // Do not keep pending/failed state forever for files that are no longer
    // present in the latest authoritative SFTP listing. If a file reappears,
    // the next scan will create a fresh pending state for it.
    const missingStates = await this.prisma.fileIntegrationFileState.deleteMany({
      where: {
        ruleId,
        status: { in: ['pending', 'failed'] },
        lastSeenAt: { lt: scanAt },
      },
    });
    if (missingStates.count > 0) {
      this.logger.warn(
        `Removed ${missingStates.count} stale file state(s) for rule ${ruleId}; files are absent from the current SFTP listing`,
      );
    }

    const states = await this.prisma.fileIntegrationFileState.findMany({
      where: {
        ruleId,
        lastSeenAt: scanAt,
        OR: [
          { status: 'pending' },
          { status: 'failed', attempts: { lt: FILE_MAX_ATTEMPTS } },
        ],
      },
      orderBy: [{ sourceModifiedAt: 'asc' }, { fileName: 'asc' }],
      take: limit,
      select: { fileName: true },
    });
    const remoteByName = new Map(allFiles.map(file => [file.name, file]));
    return {
      scanAt,
      files: states.flatMap(state => {
        const file = remoteByName.get(state.fileName);
        return file ? [file] : [];
      }),
    };
  }

  private async historicallyProcessedFileNames(ruleId: string) {
    const executions = await this.prisma.fileIntegrationExecution.findMany({
      where: { ruleId, result: { not: Prisma.JsonNull } },
      select: { result: true },
    });
    const names = new Set<string>();
    for (const execution of executions) {
      const result = execution.result as { files?: Array<{ fileName?: unknown; error?: unknown }> } | null;
      for (const file of result?.files ?? []) {
        if (typeof file.fileName === 'string' && !file.error) names.add(file.fileName);
      }
    }
    return names;
  }

  private async markFileDone(ruleId: string, fileName: string, modifiedAt: Date, size: number,
    stockFingerprint?: string, stockOutputValues?: StockOutputSnapshot) {
    await this.prisma.fileIntegrationFileState.updateMany({
      where: { ruleId, fileName },
      data: {
        sourceModifiedAt: modifiedAt,
        fileSize: BigInt(size),
        stockFingerprint: stockFingerprint ?? undefined,
        stockOutputValues: stockOutputValues === undefined ? undefined : stockOutputValues as Prisma.InputJsonValue,
        status: 'done',
        lastError: null,
        processingAt: null,
        processedAt: new Date(),
      },
    });
  }

  private async markFileFailed(ruleId: string, fileName: string, error: string) {
    await this.prisma.fileIntegrationFileState.updateMany({
      where: { ruleId, fileName },
      data: { status: 'failed', lastError: error, processingAt: null },
    });
  }

  private async promotionCandidates<T extends { name: string; modifyTime: number }>(
    sftpApplicationId: string,
    allFiles: T[],
    unrecognizedFallback: T[],
    limit: number,
  ) {
    const latestByShop = new Map<string, T>();
    for (const file of allFiles) {
      const shopId = promotionShopIdFromFileName(file.name);
      if (!shopId) continue;
      const current = latestByShop.get(shopId);
      if (!current || file.modifyTime > current.modifyTime || (file.modifyTime === current.modifyTime && file.name > current.name)) {
        latestByShop.set(shopId, file);
      }
    }
    const snapshots = await this.prisma.promotionShopSnapshot.findMany({
      where: { sftpApplicationId },
      select: { shopExternalId: true, sourceFile: true, sourceModifiedAt: true },
    });
    const snapshotByShop = new Map(snapshots.map(value => [value.shopExternalId, value]));
    const recognized = [...latestByShop.entries()]
      .filter(([shopId, file]) => {
        const snapshot = snapshotByShop.get(shopId);
        return !snapshot || snapshot.sourceFile !== file.name || snapshot.sourceModifiedAt.getTime() < file.modifyTime;
      })
      .map(([, file]) => file);
    const unrecognized = unrecognizedFallback.filter(file => !promotionShopIdFromFileName(file.name));
    return [...recognized, ...unrecognized]
      .sort((left, right) => left.modifyTime - right.modifyTime || left.name.localeCompare(right.name))
      .slice(0, limit);
  }

  private async loadCityClubShopIds() {
    const brands = await this.prisma.brand.findMany({
      where: { country: Country.MX, brandName: { contains: 'City Club', mode: 'insensitive' } },
      select: { id: true },
    });
    if (brands.length === 0) throw new Error('City Club brand is missing from the local store inventory');
    const shops = await this.prisma.shop.findMany({
      where: { brandId: { in: brands.map(brand => brand.id) }, deletedAt: null },
      select: { appShopId: true },
    });
    const ids = new Set(shops.map(shop => shop.appShopId.replace(/^0+(?=\d)/, '')));
    if (ids.size === 0) throw new Error('City Club has no shops in the local store inventory');
    return ids;
  }

  private async replaceRemoteFile(
    client: SftpClient,
    rootPath: string,
    fileName: string,
    filtered: Buffer,
    executionId: string,
    backupDirectoryPrepared = false,
    expectedSourceHash?: string,
  ) {
    if (this.config.get('FILE_INTEGRATIONS_REMOTE_WRITE_ENABLED', 'false') !== 'true') {
      throw new Error('Remote replacement is disabled in this environment');
    }
    const remotePath = this.sftp.safeRemotePath(rootPath, fileName);
    const backupDirectory = posix.join(rootPath, '.tequila-backup', executionId);
    const backupPath = posix.join(backupDirectory, fileName);
    const temporaryPath = posix.join(rootPath, `.${fileName}.${executionId}.tmp`);
    if (!backupDirectoryPrepared) {
      try {
        await this.withSftpTimeout(client, client.mkdir(backupDirectory, true), `creation of ${backupDirectory}`);
      } catch (error) {
        // Parallel workers can race while creating the shared execution backup directory.
        const existing = await this.withSftpTimeout(client, client.exists(backupDirectory), `verification of ${backupDirectory}`);
        if (existing !== 'd') throw error;
      }
    }
    await this.withSftpTimeout(client, client.put(filtered, temporaryPath), `upload of ${fileName}`);
    const verification = await this.withSftpTimeout(
      client,
      client.get(temporaryPath),
      `verification download of ${fileName}`,
    );
    const verifiedBuffer = Buffer.isBuffer(verification) ? verification : Buffer.from(String(verification));
    if (this.sha256(filtered) !== this.sha256(verifiedBuffer)) {
      await client.delete(temporaryPath).catch(() => false);
      throw new Error('Remote temporary file verification failed; original file was not changed');
    }
    await this.ensureActive(executionId);
    if (expectedSourceHash !== undefined) {
      // Read the full source after uploading and verifying the temporary output.
      // A provider update during either transfer must not be replaced by stale stock.
      try {
        const currentValue = await this.withSftpTimeout(client, client.get(remotePath), `freshness check of ${fileName}`);
        const currentBuffer = Buffer.isBuffer(currentValue) ? currentValue : Buffer.from(String(currentValue));
        if (this.sha256(currentBuffer) !== expectedSourceHash) {
          throw new Error('Source changed during stock processing; retry with its latest version');
        }
      } catch (error) {
        await this.withSftpTimeout(client, client.delete(temporaryPath), `cleanup of ${fileName}`).catch(() => false);
        throw error;
      }
    }
    // Do not interrupt the two renames: once the original moves to backup this
    // critical section must either finish the replacement or restore it.
    await client.rename(remotePath, backupPath);
    try {
      await client.rename(temporaryPath, remotePath);
    } catch (error) {
      await client.rename(backupPath, remotePath).catch(() => false);
      await client.delete(temporaryPath).catch(() => false);
      throw error;
    }
    const stat = await client.stat(remotePath);
    return { backupPath, modifiedAt: new Date(stat.modifyTime), size: Number(stat.size) };
  }

  private async withSftpTimeout<T>(client: SftpClient, operation: Promise<T>, label: string): Promise<T> {
    const configured = Number(this.config.get('FILE_INTEGRATIONS_SFTP_OPERATION_TIMEOUT_MS', '60000'));
    const timeoutMs = Number.isFinite(configured) ? Math.min(Math.max(configured, 10_000), 600_000) : 60_000;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        void client.end().catch(() => false);
        reject(new SftpOperationTimeoutError(`${label} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
    });
    try {
      return await Promise.race([operation, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private sha256(value: Buffer) {
    return createHash('sha256').update(value).digest('hex');
  }

  private async ensureActive(id: string) {
    const execution = await this.prisma.fileIntegrationExecution.findUnique({
      where: { id }, select: { status: true, cancelRequested: true },
    });
    if (execution?.status !== 'running' || execution.cancelRequested) throw new FileIntegrationCancelledError();
  }

  private maxDate(current: Date | null, candidate: Date) {
    return !current || candidate > current ? candidate : current;
  }

  private safeError(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return message.replace(/password\s*[=:]\s*[^\s,;]+/gi, 'credential=<redacted>').slice(0, 1000);
  }

  @OnWorkerEvent('failed')
  @ContainFailure()
  async failed(job: Job<{ executionId: string }> | undefined, error: Error) {
    const id = job?.data.executionId;
    if (!id) return;
    await retryPoolWait(() => this.prisma.fileIntegrationExecution.updateMany({
      where: { id, status: { in: ['pending', 'running'] } },
      data: { status: 'failed', finishedAt: new Date(), errorMessage: this.safeError(error), currentFile: null },
    }));
  }
}
