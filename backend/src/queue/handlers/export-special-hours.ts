import type * as Excel from 'exceljs';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { calendarDate } from '../../tasks/special-hours';
import { existingHoliday } from './special-hours';

export type CalendarStore = {
  shopId: string;
  appShopId: string;
  name?: string;
  city?: string;
  weekly: string[]; // Monday first, using the same values as the Tiendas sheet.
  calendar: unknown;
};

const states = {
  special: ['Horario especial', 'FF075E53', 'FFE0F4EF'],
  closed: ['Cerrada todo el día', 'FF9F3022', 'FFFFE9E4'],
  empty: ['Sin fechas especiales', 'FF486078', 'FFEAF1F6'],
  unavailable: ['Sin datos de DiDi', 'FF805004', 'FFFFF0CA'],
  review: ['Revisar calendario', 'FF805004', 'FFFFF0CA'],
} as const;
type Entry = { day?: string; state: keyof typeof states; hours?: string };

function* entries(calendar: unknown): Generator<Entry> {
  if (!Array.isArray(calendar)) {
    yield { state: calendar == null ? 'unavailable' : 'review' };
    return;
  }
  if (!calendar.length) {
    yield { state: 'empty' };
    return;
  }

  // Never choose between conflicting shifts for one date. Keep the other dates.
  const byDay = new Map<string, Entry>();
  let invalidDate = false;
  for (const item of calendar) {
    try {
      const { bizHoliday: day, restAllDay, bizTime } = existingHoliday(item);
      const hours = bizTime.map(t => t.begin + '–' + t.end).join(' / ');
      const previous = byDay.get(day);
      if (!previous) byDay.set(day, { day, state: restAllDay ? 'closed' : 'special', hours });
      else if (previous.hours !== hours) byDay.set(day, { day, state: 'review' });
    } catch {
      // Even if the shifts are unusable, retain the date for filtering when possible.
      try {
        const day = calendarDate(item?.bizHoliday ?? item?.biz_holiday);
        byDay.set(day, { day, state: 'review' });
      } catch {
        invalidDate = true;
      }
    }
  }
  for (const day of [...byDay.keys()].sort()) yield byDay.get(day)!;
  if (invalidDate) yield { state: 'review' };
}

const columns: [string, number][] = [
  ['Tienda', 36], ['Fecha', 18], ['Estado', 27], ['Horario especial', 36],
  ['Horario habitual', 32], ['Ciudad', 25], ['App Shop ID', 21], ['Shop ID', 27],
];

function startSheet(book: Excel.stream.xlsx.WorkbookWriter, brand: string, page: number) {
  const sheet = book.addWorksheet('Días especiales' + (page === 1 ? '' : ' ' + page), {
    views: [{ state: 'frozen', xSplit: 1, ySplit: 2, showGridLines: false }],
    properties: { tabColor: { argb: 'FFFF6B00' } },
  });
  sheet.columns = columns.map(([, width], index) => ({
    width, style: {
      numFmt: index === 1 ? 'dd/mm/yyyy' : '@',
      alignment: { vertical: 'middle', horizontal: 'left', indent: 1, wrapText: true },
    },
  }));
  const title = sheet.addRow(['Tequila   /   Días especiales', null, brand, null,
    'Hora local de la tienda  ·  El horario especial tiene prioridad en la fecha indicada.']);
  for (const range of ['A1:B1', 'C1:D1', 'E1:H1']) sheet.mergeCells(range);
  title.height = 32;
  title.font = { bold: true, color: { argb: 'FF173349' } };
  title.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEAF1F6' } };
  title.commit();
  const header = sheet.addRow(columns.map(([label]) => label));
  header.height = 25;
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF173349' } };
  header.commit();
  return sheet;
}

export async function writeSpecialHours(book: Excel.stream.xlsx.WorkbookWriter, brand: string, stores: CalendarStore[]) {
  const summary = { dates: 0, closedDates: 0, withDates: 0, empty: 0, unavailable: 0, needsReview: 0 };
  let page = 1;
  let sheet = startSheet(book, brand, page);
  let lastRow = 2;
  function finishSheet() {
    sheet.autoFilter = 'A2:H' + lastRow;
    sheet.commit();
  }

  for (const store of stores) {
    let hasDates = false;
    let review = false;
    for (const { day, state, hours } of entries(store.calendar)) {
      if (state === 'special' || state === 'closed') {
        hasDates = true;
        summary.dates++;
        if (state === 'closed') summary.closedDates++;
      } else if (state === 'review') review = true;
      else summary[state]++;

      if (lastRow === 1_048_576) {
        finishSheet();
        sheet = startSheet(book, brand, ++page);
      }
      // Store a civil date in Excel, without converting it to the server's time zone.
      const date = day ? new Date(day + 'T00:00:00Z') : null;
      const weekly = date ? store.weekly[(date.getUTCDay() + 6) % 7] : '';
      const [label, color, background] = states[state];
      const values = [store.name ?? '', date, label, hours || '', weekly, store.city ?? '', store.appShopId, store.shopId];
      const row = sheet.addRow(values);
      lastRow = row.number;
      const lines = values.map((v, i) => typeof v === 'string' ? Math.ceil(v.length / (columns[i][1] - 5)) : 1);
      row.height = Math.min(400, 6 + 17 * Math.max(...lines));
      if (lastRow % 2 === 0) row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF5F8FA' } };
      row.getCell(3).font = { bold: true, color: { argb: color } };
      row.getCell(3).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: background } };
      row.commit();
      if (lastRow % 500 === 0) await yieldToIO();
    }
    if (hasDates) summary.withDates++;
    if (review) summary.needsReview++;
  }
  finishSheet();
  return summary;
}
