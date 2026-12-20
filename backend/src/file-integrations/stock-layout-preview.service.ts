import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { SftpConnectionService } from './sftp-connection.service';
import { priceFilterTimeZone, sorianaShopIdFromFileName, sorianaStockFilesForToday } from './file-integration.util';
import { assertStockTargetsInSource, canonicalStockShop, resolveStockSource } from './stock-source.util';
import { normalizeStockTargets, transformSorianaStock } from './stock-transform.util';

const MAX_BYTES = 12 * 1024 * 1024;
type StockSource = Awaited<ReturnType<typeof resolveStockSource>>;

@Injectable()
export class StockLayoutPreviewService {
  constructor(private readonly prisma: PrismaService, private readonly sftp: SftpConnectionService) {}

  private async latestFile(source: StockSource) {
    const shops = new Set(source.appShopIds.map(canonicalStockShop));
    try {
      return await this.sftp.withClient(source.id, async (client, root) => {
        const files = (await client.list(root)).filter(file => file.type === '-');
        const [latest] = sorianaStockFilesForToday(files, new Date(), priceFilterTimeZone('MX'), shops)
          .sort((a, b) => b.modifyTime - a.modifyTime || b.name.localeCompare(a.name));
        if (!latest) throw new BadRequestException(
          'No hay archivos de hoy para las tiendas de esta cuenta. Prueba con un CSV local.',
        );
        if (latest.size > MAX_BYTES) throw new BadRequestException('El archivo supera 12 MB. Usa una muestra local.');
        const path = this.sftp.safeRemotePath(root, latest.name);
        const buffer = await client.get(path);
        if (!Buffer.isBuffer(buffer) || buffer.length !== latest.size) {
          throw new BadRequestException('No se pudo leer el archivo completo. Intenta de nuevo.');
        }
        return { originalname: latest.name, buffer };
      });
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      throw new BadRequestException('No se pudo leer el SFTP. Verifica la conexión o usa una muestra local.');
    }
  }

  async preview(id: string, upload?: Pick<Express.Multer.File, 'originalname' | 'buffer'>) {
    const source = await resolveStockSource(this.prisma, id);
    if (!source.appShopIds.length) throw new BadRequestException('Esta cuenta todavía no tiene tiendas para validar.');
    const { originalname: fileName, buffer } = upload ?? await this.latestFile(source);
    if (!buffer?.length || buffer.length > MAX_BYTES) throw new BadRequestException('Usa un archivo no vacío de hasta 12 MB.');
    const text = buffer.toString('utf8');
    if (text.includes('\0') || !Buffer.from(text).equals(buffer)) throw new BadRequestException('Usa un archivo de texto UTF-8.');
    const expected = sorianaShopIdFromFileName(fileName);
    const engine = await this.prisma.fileIntegrationRule.findFirst({
      where: { sftpApplicationId: source.id, kind: 'stock_transform', deletedAt: null },
      select: { id: true, stockRules: true, stockTargets: true, lastConfigChangedAt: true },
      orderBy: { createdAt: 'asc' },
    });
    const simulate = Boolean(engine && Array.isArray(engine.stockTargets) && engine.stockTargets.length);
    const prior = !upload && simulate ? await this.prisma.fileIntegrationFileState.findUnique({
      where: { ruleId_fileName: { ruleId: engine!.id, fileName } },
      select: { stockOutputValues: true, stockFingerprint: true },
    }) : null;
    let result: ReturnType<typeof transformSorianaStock>;
    try {
      // The same parser runs in the worker. A validation without rules must not invent any changes.
      const targets = simulate ? normalizeStockTargets(engine!.stockTargets)
        : [{ appShopId: canonicalStockShop(source.appShopIds[0]), upc: '*',
            overrides: [{ operator: 'any', value: 0, action: 'subtract', setTo: 0 }] }];
      assertStockTargetsInSource(source, targets.map(t => t.appShopId));
      result = transformSorianaStock(text, simulate ? engine!.stockRules : [], targets,
        source.stockLayout.stockColumn - 1, prior?.stockOutputValues, undefined, source.stockLayout, expected ?? undefined);
      if (!result.rowsRead || result.layoutShopIds.length !== 1) {
        throw new Error('Usa un archivo de una sola tienda con al menos un producto.');
      }
      assertStockTargetsInSource(source, result.layoutShopIds);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'No se pudo validar el formato.');
    }

    // No SFTP writes or jobs. Keep only the successful check time. A concurrent
    // change of destination, layout or rules invalidates the proposed preview.
    const verifiedAt = await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(83164522, hashtext(${source.id}::text))::text`;
      const current = await resolveStockSource(tx, source.id);
      const currentEngine = await tx.fileIntegrationRule.findFirst({
        where: { sftpApplicationId: source.id, kind: 'stock_transform', deletedAt: null },
        select: { id: true, lastConfigChangedAt: true }, orderBy: { createdAt: 'asc' },
      });
      if (current.updatedAt.getTime() !== source.updatedAt.getTime()
          || JSON.stringify(current.stockLayout) !== JSON.stringify(source.stockLayout)
          || engine?.id !== currentEngine?.id
          || engine?.lastConfigChangedAt?.getTime() !== currentEngine?.lastConfigChangedAt?.getTime()) {
        throw new ConflictException('Cambió la configuración durante la prueba. Vuelve a probar el archivo.');
      }
      assertStockTargetsInSource(current, result.layoutShopIds);
      const { stockLayoutVerifiedAt } = await tx.sftpApplication.update({
        where: { id: source.id }, data: { stockLayoutVerifiedAt: new Date() }, select: { stockLayoutVerifiedAt: true },
      });
      return stockLayoutVerifiedAt;
    });
    const unchanged = prior?.stockFingerprint === result.inputFingerprint;
    return { fileName, rowsRead: result.rowsRead, hasHeader: result.hasHeader, samples: result.layoutSamples,
      matchedShops: result.layoutShopIds.length, stockLayoutVerifiedAt: verifiedAt, verified: true,
      message: 'Formato compatible. La prueba no modificó el archivo ni activó el procesamiento.',
      simulation: simulate ? { rowsChanged: unchanged ? 0 : result.rowsChanged, rowsTargeted: result.rowsTargeted,
        samples: unchanged ? [] : result.samples.slice(0, 5) } : null,
    };
  }
}
