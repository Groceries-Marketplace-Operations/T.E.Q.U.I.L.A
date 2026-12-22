import { Writable } from 'node:stream';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { describeIssue, OPEN_ISSUES } from './auto-open-notification';
import { ListAutoOpenResultsDto } from './dto/list-auto-open-results.dto';

export function openResultFilter(executionId: string, query: ListAutoOpenResultsDto): Prisma.AutoOpenShopResultWhereInput {
  const search = query.search?.trim();
  const match = { contains: search, mode: Prisma.QueryMode.insensitive };
  const filters: Record<string, string[]> = {
    issues: OPEN_ISSUES, failed: ['closed', 'failed', 'configuration'], request_failed: ['failed'], skipped: ['emergency', 'cr'],
  };
  return {
    brandRun: { executionId },
    brandRunId: query.brandRunId,
    ...(query.outcome && { outcome: { in: filters[query.outcome] ?? [query.outcome] } }),
    ...(search && { OR: [
      { shopId: match }, { appShopId: match }, { shopName: match }, { brandRun: { brandName: match } },
    ] }),
  };
}

const states: Record<string, string> = {
  failed: 'Solicitud fallida', opened: 'Abierta', closed: 'Sigue cerrada', unverified: 'Sin confirmar',
  cr: 'Protección CR', emergency: 'Emergencia', configuration: 'Sin aplicación', simulation: 'Simulación',
  pending: 'Pendiente de verificación',
};

// Keep only the compressed output and one page of source rows in memory. No files on disk.
export async function exportOpenResults(prisma: PrismaService, executionId: string, query: ListAutoOpenResultsDto) {
  const Excel = await import('exceljs');
  const chunks: Buffer[] = [];
  const stream = new Writable({ write(data: Buffer, _, done) { chunks.push(data); done(); } });
  const workbook = new Excel.stream.xlsx.WorkbookWriter({ stream, useStyles: true, useSharedStrings: false });
  const sheet = workbook.addWorksheet('Auto Open', { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.columns = [
    ['Marca', 35], ['Tienda', 48], ['Shop ID', 24], ['App Shop ID', 22], ['Resultado', 29],
    ['Motivo', 35], ['Código', 14], ['Registro UTC', 28], ['Ejecución', 41],
  ].map(([header, width]) => ({ header: String(header), width: Number(width), style: { numFmt: '@' } }));
  const header = sheet.getRow(1);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3749' } };
  sheet.autoFilter = 'A1:I1';
  header.commit();

  const where = openResultFilter(executionId, query);
  let cursor: Prisma.AutoOpenShopResultWhereUniqueInput | undefined;
  const pageSize = 1000;
  while (true) {
    const results = await prisma.autoOpenShopResult.findMany({
      where, orderBy: [{ brandRunId: 'asc' }, { shopId: 'asc' }], take: pageSize,
      ...(cursor && { cursor, skip: 1 }),
      include: { brandRun: { select: { brandName: true } } },
    });
    for (const row of results) {
      sheet.addRow([
        row.brandRun.brandName, row.shopName ?? '', row.shopId, row.appShopId,
        states[row.outcome] ?? row.outcome, OPEN_ISSUES.includes(row.outcome) ? describeIssue(row.reason) : row.reason,
        row.code ?? '', row.recordedAt.toISOString(), executionId,
      ]).commit();
    }
    if (results.length < pageSize) break;
    const { brandRunId, shopId } = results[results.length - 1];
    cursor = { brandRunId_shopId: { brandRunId, shopId } };
  }
  sheet.commit();
  await workbook.commit();
  return Buffer.concat(chunks);
}
