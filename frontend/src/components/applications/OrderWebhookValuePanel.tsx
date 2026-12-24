import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { intlLocaleForLang, useLang } from '../../i18n';
import type { Application, Country } from '../../types';
import { dayRange, getConfirmedValues, type ValueFilters, type ValueRow } from './orderWebhookValue';
import './order-webhook-value.css';

function useLabels() {
  const { lang } = useLang();
  const l = (es: string, en: string, zh: string) => lang === 'es' ? es : lang === 'zh-CN' ? zh : en;
  const locale = intlLocaleForLang(lang);
  const num = new Intl.NumberFormat(locale);
  const money = (amount: string | null, currency = '') => {
    if (amount === null) return '—';
    const [whole, cents] = amount.split('.');
    return (currency ? currency + ' ' : '') + num.format(BigInt(whole)) + '.' + (cents || '00');
  };
  return { l, n: num.format, money, locale };
}

function CurrencySummary({ row, hasFulfilment }: { row: ValueRow; hasFulfilment: boolean }) {
  const { l, n, money } = useLabels();
  const { currency, orders, pricedOrders, completedOrders, cancelledOrders } = row;
  const unresolved = orders - completedOrders - cancelledOrders;
  return <article className="owv-tile">
    <div className="owv-title">
      <h3>{currency || l('Sin moneda', 'Unknown currency', '币种未知')}</h3>
      <span>{n(orders)} {l('confirmadas', 'confirmed', '已确认')}</span>
    </div>
    <p className="owv-basis">order_price</p>
    <strong className="owv-amount">{money(row.value)}</strong>
    <p>{l('Ticket promedio', 'Average order', '平均订单金额')} <b>{money(row.average, currency)}</b></p>
    {pricedOrders !== orders && <p className="owv-missing">{l('Sin importe o moneda', 'Missing amount or currency', '缺少金额或币种')} · {n(orders - pricedOrders)}</p>}
    {hasFulfilment && <>
      <div className="owv-meter" aria-hidden="true">
        <span style={{ width: completedOrders / orders * 100 + '%' }} />
        <span style={{ width: cancelledOrders / orders * 100 + '%' }} />
      </div>
      <dl className="owv-breakdown">
        <div><dt>{l('Completadas', 'Completed', '已完成')} · {n(completedOrders)}</dt><dd>{money(row.completedValue)}</dd></div>
        <div><dt>{l('Canceladas', 'Cancelled', '已取消')} · {n(cancelledOrders)}</dt><dd>{money(row.cancelledValue)}</dd></div>
        <div><dt>{l('Sin estado final', 'No final status', '暂无最终状态')} · {n(unresolved)}</dt><dd>{money(row.unresolvedValue)}</dd></div>
      </dl>
    </>}
    <dl className="owv-fields">
      <div><dt>real_price</dt><dd>{row.realPrice === null ? l('Sin dato', 'No data', '无数据') : money(row.realPrice)}</dd></div>
      {row.realPriceOrders > 0 && row.realPriceOrders < orders && <div><dt>{l('Con dato', 'Reported', '已上报')}</dt><dd>{n(row.realPriceOrders)} / {n(orders)}</dd></div>}
      <div><dt>real_pay_price</dt><dd>{row.realPayPrice === null ? l('Sin dato', 'No data', '无数据') : money(row.realPayPrice)}</dd></div>
      {row.realPayPriceOrders > 0 && row.realPayPriceOrders < orders && <div><dt>{l('Con dato', 'Reported', '已上报')}</dt><dd>{n(row.realPayPriceOrders)} / {n(orders)}</dd></div>}
    </dl>
  </article>;
}

export default function OrderWebhookValuePanel({ applications, initialApplicationId = '', active = true }: {
  applications: Application[]; initialApplicationId?: string; active?: boolean;
}) {
  const { l, n, money, locale } = useLabels();
  const [filters, setFilters] = useState<ValueFilters>(() => ({
    ...dayRange('today'), country: '', applicationId: initialApplicationId, shop: '',
  }));
  const [draft, setDraft] = useState(filters);
  const q = useQuery({
    queryKey: ['webhook-confirmed-value', filters],
    queryFn: ({ signal }) => getConfirmedValues(filters, signal),
    enabled: active, retry: false, refetchOnWindowFocus: false, staleTime: 60_000,
  });
  const report = q.data;
  const rows = report?.currencies ?? [];
  const confirmed = rows.reduce((sum, r) => sum + r.orders, 0);
  const scopes = applications.filter(a => !draft.country || a.country === draft.country);
  const dirty = (Object.keys(filters) as (keyof ValueFilters)[]).some(key => draft[key] !== filters[key]);
  const dateError = !draft.from || !draft.to || draft.from > draft.to;
  const periods = [
    ['today', l('Hoy', 'Today', '今天')], ['yesterday', l('Ayer', 'Yesterday', '昨天')],
    ['week', l('Últimos 7 días', 'Last 7 days', '最近7天')], ['month', l('Este mes', 'This month', '本月')],
  ] as const;
  function apply(next: ValueFilters) {
    const updated = { ...next, shop: next.shop.trim() };
    setDraft(updated);
    setFilters(updated);
    if ((Object.keys(filters) as (keyof ValueFilters)[]).every(k => updated[k] === filters[k])) void q.refetch();
  }
  const selectedName = applications.find(a => a.id === filters.applicationId)?.appName
    ?? report?.applications.find(a => a.applicationId === filters.applicationId)?.applicationName;
  return <section className="owv" aria-label={l('Valor de órdenes confirmadas', 'Confirmed order value', '已确认订单金额')}>
    <form className="owv-filter" onSubmit={e => { e.preventDefault(); if (!dateError) apply(draft); }}>
      <div className="owv-period">
        {periods.map(([key, label]) => {
          const dates = dayRange(key);
          return <button type="button" key={key} aria-pressed={filters.from === dates.from && filters.to === dates.to}
            onClick={() => apply({ ...draft, ...dates })}>{label}</button>;
        })}
        <span>{l('Hora de Ciudad de México', 'Mexico City time', '墨西哥城时间')}</span>
      </div>
      <div className="owv-options">
        <label>{l('Desde', 'From', '开始日期')}
          <input type="date" className="form-input" required value={draft.from} onChange={e => setDraft({ ...draft, from: e.target.value })}/>
        </label>
        <label>{l('Hasta', 'Through', '截止日期')}
          <input type="date" className="form-input" required value={draft.to} onChange={e => setDraft({ ...draft, to: e.target.value })}/>
        </label>
        <label>{l('País', 'Country', '国家')}
          <select className="form-select" value={draft.country} onChange={e => setDraft({ ...draft, applicationId: '', country: e.target.value as Country | '' })}>
            <option value="">{l('Todos', 'All', '全部')}</option>
            <option value="MX">México</option><option value="CO">Colombia</option><option value="CR">Costa Rica</option>
          </select>
        </label>
        <label>{l('Aplicación', 'Application', '应用')}
          <select className="form-select" value={draft.applicationId} onChange={e => setDraft({ ...draft, applicationId: e.target.value })}>
            <option value="">{l('Todas las aplicaciones', 'All applications', '全部应用')}</option>
            {draft.applicationId && !scopes.some(a => a.id === draft.applicationId) && <option value={draft.applicationId}>{selectedName || draft.applicationId}</option>}
            {scopes.map(a => <option key={a.id} value={a.id}>{a.appName} · {a.country}</option>)}
          </select>
        </label>
        <label>{l('Tienda', 'Store', '店铺')}
          <input className="form-input" value={draft.shop} maxLength={128} placeholder="Shop ID / AppShopID" onChange={e => setDraft({ ...draft, shop: e.target.value })}/>
        </label>
        <button className="btn btn-primary btn-sm" type="submit" disabled={dateError || (q.isFetching && !dirty)}>
          {dirty ? l('Aplicar', 'Apply', '应用') : l('Actualizar', 'Refresh', '刷新')}
        </button>
        <button className="btn btn-ghost btn-sm" type="button" onClick={() => apply({ ...dayRange('today'), applicationId: '', country: '', shop: '' })}>
          {l('Limpiar', 'Reset', '重置')}
        </button>
      </div>
      {dateError && <p role="alert">{l('Revisa las fechas de inicio y fin.', 'Check the start and end dates.', '请检查日期范围。')}</p>}
    </form>
    {q.isError && <div role="alert" className="error-banner">{l('No se pudo actualizar el resumen. Vuelve a intentarlo.', 'Could not refresh the summary. Please retry.', '刷新汇总失败，请重试。')}</div>}
    {q.isFetching && <div role="status">{l('Consultando órdenes…', 'Loading orders…', '正在查询订单…')}</div>}
    {report && <>
      <div className="owv-intro">
        <div><h2>{l('Valor confirmado', 'Confirmed value', '已确认金额')} <span>{n(confirmed)} {l('órdenes únicas', 'unique orders', '笔唯一订单')}</span></h2>
          <p>{[report.from === report.to ? report.from : report.from + ' – ' + report.to,
            filters.country, filters.applicationId && (selectedName || filters.applicationId), filters.shop].filter(Boolean).join(' · ')}</p>
        </div>
        <small>{l('Actualizado', 'Updated', '更新时间')} {new Date(q.dataUpdatedAt).toLocaleTimeString(locale, { timeZone: report.timezone })}</small>
      </div>
      {!confirmed ? <p className="owv-empty">{l('No hay órdenes confirmadas para esta selección.', 'No confirmed orders match your filters.', '当前条件下没有已确认的订单。')}</p>
        : <>
          <div className="owv-tiles">{rows.map(row => <CurrencySummary key={row.currency} row={row} hasFulfilment={report.hasFulfilment}/>)}</div>
          <p className="owv-source">{l(
            'Cada importe se suma por separado. “Sin dato” significa que DiDi no envió un valor válido en ese campo. El desglose por estado usa order_price.',
            'Each field is summed separately. “No data” means no valid amount was reported for that field. Status totals use order_price.',
            '各金额字段独立汇总。无数据表示 DiDi 未提供有效金额。按状态汇总使用 order_price。')}</p>
        </>}
      <details className="owv-help">
        <summary>{l('Cómo se calcula el valor', 'How value is calculated', '金额计算说明')}</summary>
        <p>{l('Contamos cada orden nueva que Tequila confirmó en DiDi una vez por aplicación, según el día en que se recibió. Se excluyen reenvíos sin aceptación, avisos de entrega, rechazos y duplicados.',
          'Each new order confirmed by Tequila is counted once per application on its receipt date. Forward-only events, delivery notices, rejected requests and duplicates are excluded.',
          '按应用和首次接收日期统计 Tequila 成功确认的新订单。排除仅转发、配送通知、拒绝和重复请求。')}</p>
        <p>{l('Sumamos order_price por moneda. Los importes faltantes se excluyen de la suma y del promedio. El total incluye las cancelaciones posteriores. El dinero liquidado y la utilidad neta requieren datos de cobro y costos.',
          'We sum order_price per currency and exclude missing amounts from totals and averages. Confirmed value includes later cancellations. Settlement and net profit require payment and cost records.',
          '按币种汇总 order_price。缺失金额不参与求和与平均。已确认金额包含后续取消。结算及净利润需结合收款和成本记录。')}</p>
        <p>{l('Los tres importes corresponden a campos distintos del mismo JSON. Los convertimos de centavos a unidades de la moneda de cada orden.',
          'The three amounts come from separate fields in the same JSON. We convert them from minor units to the order currency.',
          '三个金额取自同一 JSON 的不同字段。金额从分转换为订单币种的主单位。')} <code>data.order_info.price</code></p>
      </details>
      {confirmed > 0 && <div className="owv-apps">
        <h3>{l('Por aplicación', 'By application', '按应用统计')}</h3>
        <div className="owv-scroll" tabIndex={0}>
          <table><thead><tr>
            <th>{l('Aplicación', 'Application', '应用')}</th>
            <th>{l('Confirmadas', 'Confirmed', '已确认')}</th>
            <th>{l('Con importe', 'Priced', '有金额')}</th>
            <th>order_price</th>
            <th>{l('Ticket promedio', 'Average order', '平均金额')}</th>
            {report.hasFulfilment && <th>{l('Valor completado', 'Completed value', '已完成金额')}</th>}
            <th>real_price</th><th>real_pay_price</th>
          </tr></thead>
          <tbody>{report.applications.map(row => <tr key={row.applicationId + row.currency}>
            <td><button type="button" onClick={() => apply({ ...filters, applicationId: row.applicationId })}>{row.applicationName}</button></td>
            <td>{n(row.orders)}</td><td>{n(row.pricedOrders)}</td>
            <td><b>{money(row.value, row.currency)}</b></td>
            <td>{money(row.average, row.currency)}</td>
            {report.hasFulfilment && <td>{money(row.completedValue, row.currency)}</td>}
            <td>{money(row.realPrice, row.currency)}</td><td>{money(row.realPayPrice, row.currency)}</td>
          </tr>)}</tbody></table>
        </div>
      </div>}
    </>}
  </section>;
}
