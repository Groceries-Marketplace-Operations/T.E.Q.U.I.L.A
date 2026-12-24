import { Fragment, useEffect, useId, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import client from '../../api/client';
import { intlLocaleForLang, useLang } from '../../i18n';
import './cck-attempts.css';

const endpoint = '/order-webhook/events/cck-attempts';
const limit = 20;
const emptyFilters = { orderId: '', eventType: '', result: '' };

interface CckRow {
  id: string;
  deliveryId: string;
  attempt: number;
  orderId: string | null;
  eventType: string;
  hostname: string;
  sentAt: string;
  finishedAt: string | null;
  httpStatus: number | null;
  durationMs: number | null;
  errorMessage: string | null;
  responseTruncated: boolean;
  responseBytes: number | null;
  responseContentType: string | null;
  responseEncoding: string | null;
}

interface CckPage {
  data: CckRow[];
  total: number;
  page: number;
  limit: number;
  retentionHours: number;
  allocatedBytes: number;
}

interface CckDetail extends CckRow {
  requestBody: string | null;
  responseBody: string | null;
  requestError: string | null;
  responseError: string | null;
}

function useLabels() {
  const { lang } = useLang();
  const l = (es: string, en: string, zh: string) => lang === 'es' ? es : lang === 'zh-CN' ? zh : en;
  const locale = intlLocaleForLang(lang);
  const date = new Intl.DateTimeFormat(locale, {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23',
  });
  const results = {
    sent: l('Enviado', 'Sent', '已发送'),
    success: l('Éxito', 'Success', '成功'),
    http_error: l('Error HTTP', 'HTTP error', 'HTTP 错误'),
    no_response: l('Sin respuesta', 'No response', '无响应'),
  };
  return { l, locale, results, date };
}

function resultOf(row: CckRow) {
  if (!row.finishedAt) return 'sent';
  if (row.httpStatus === null) return 'no_response';
  return row.httpStatus >= 200 && row.httpStatus < 300 ? 'success' : 'http_error';
}

// Validate JSON but indent the source tokens. Parsing and serializing the
// result would round long numeric order IDs and alter monetary precision.
function formatJson(body: string | null) {
  if (!body || body.length > 1_000_000) return null;
  try { JSON.parse(body); } catch { return null; }
  const tokens = body.match(/"(?:\\.|[^"\\])*"|[{}[\],:]|[^\s"{}[\],:]+/g);
  if (!tokens) return null;
  let depth = 0;
  const parts: string[] = [];
  const line = () => '\n' + '  '.repeat(depth);
  for (const [i, token] of tokens.entries()) {
    const open = token === '{' || token === '[';
    const close = token === '}' || token === ']';
    if (close) {
      depth--;
      if (tokens[i - 1] !== '[' && tokens[i - 1] !== '{') parts.push(line());
    }
    parts.push(token);
    if (open) {
      if (++depth > 32) return null;
      if (tokens[i + 1] !== ']' && tokens[i + 1] !== '}') parts.push(line());
    } else if (token === ',') parts.push(line());
    else if (token === ':') parts.push(' ');
  }
  return parts.join('');
}

function Body({ title, text, error, empty }: {
  title: string; text: string | null; error: string | null; empty: string;
}) {
  const { l } = useLabels();
  const [original, setOriginal] = useState(false);
  const pretty = useMemo(() => formatJson(text), [text]);
  return <section className="cck-body">
    <div>
      <h4>{title}</h4>
      {pretty && pretty !== text && <button type="button" className="btn btn-ghost btn-sm"
        onClick={() => setOriginal(v => !v)}>
        {original ? l('Formatear JSON', 'Format JSON', '格式化 JSON') : l('Ver original', 'View original', '查看原文')}
      </button>}
    </div>
    {error && <p className="cck-error">{error === 'unreadable'
      ? l('No se pudo leer el contenido guardado.', 'The saved content could not be read.', '无法读取已保存的内容。')
      : l('Contenido no disponible.', 'Content unavailable.', '内容不可用。')}</p>}
    {text ? <pre dir="ltr" tabIndex={0} aria-label={title}>{original ? text : pretty ?? text}</pre>
      : !error && <p>{empty}</p>}
  </section>;
}

const queryOptions = {
  gcTime: 0, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
};

function AttemptDetail({ id }: { id: string }) {
  const { l, date, locale } = useLabels();
  const query = useQuery({
    ...queryOptions,
    queryKey: ['cck-attempt', id],
    queryFn: async ({ signal }) => (await client.get<CckDetail>(endpoint + '/' + encodeURIComponent(id), { signal })).data,
  });
  const row = query.data;
  if (query.isError) return <p className="cck-error" role="alert">
    {l('No se pudo cargar el detalle. El registro puede haber vencido.',
      'Could not load details. The record may have expired.', '无法加载详情，记录可能已过期。')}{' '}
    <button type="button" className="btn btn-ghost btn-sm" onClick={() => query.refetch()}>
      {l('Reintentar', 'Retry', '重试')}
    </button>
  </p>;
  if (!row) return <p role="status">{l('Cargando detalle…', 'Loading details…', '正在加载详情…')}</p>;
  const empty = !row.finishedAt ? l('Aún no se registra la respuesta.', 'No response recorded yet.', '尚未记录响应。')
    : row.httpStatus === null ? l('CCK no devolvió una respuesta HTTP.', 'No HTTP response from CCK.', '未收到 CCK 的 HTTP 响应。')
    : l('Respuesta sin cuerpo.', 'Empty response body.', '响应正文为空。');
  return <>
    <div className="cck-meta">
      <span>{row.hostname}</span>
      {row.finishedAt && <span>{l('Fin', 'Finished', '结束时间')} · {date.format(new Date(row.finishedAt))}</span>}
      {row.responseContentType && <span>{row.responseContentType}</span>}
      {row.responseEncoding && <span>{row.responseEncoding}</span>}
      {row.responseBytes !== null && <span>{row.responseBytes.toLocaleString(locale)} bytes</span>}
    </div>
    {row.errorMessage && <p className="cck-error">{row.errorMessage}</p>}
    {row.responseTruncated && <p className="cck-warning">{l(
      'Respuesta truncada. Solo se conserva una parte del cuerpo.',
      'Response truncated. Only part of the body was retained.', '响应已截断，仅保留了部分正文。')}</p>}
    <div className="cck-payloads">
      <Body title={l('Solicitud enviada', 'Request sent', '发送的请求')} text={row.requestBody}
        error={row.requestError} empty={l('Solicitud sin cuerpo.', 'Empty request body.', '请求正文为空。')} />
      <Body title={l('Respuesta de CCK', 'CCK response', 'CCK 响应')} text={row.responseBody}
        error={row.responseError} empty={empty} />
    </div>
  </>;
}

export default function CckAttemptsPanel() {
  const { l, locale, date, results } = useLabels();
  const [draft, setDraft] = useState(emptyFilters);
  const [filters, setFilters] = useState(emptyFilters);
  const [page, setPage] = useState(1);
  const [selected, select] = useState<string | null>(null);
  const detailId = useId();
  const query = useQuery({
    ...queryOptions,
    queryKey: ['cck-attempts', page, filters],
    // A late store confirmation invalidates even a currently expanded row.
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: selected ? 15_000 : false,
    queryFn: async ({ signal }) => (await client.get<CckPage>(endpoint, {
      signal, params: {
        page, limit, orderId: filters.orderId || undefined, eventType: filters.eventType || undefined,
        result: filters.result || undefined,
      },
    })).data,
  });
  const { data, dataUpdatedAt, refetch } = query;
  const [checkedAt, setCheckedAt] = useState(Date.now);
  const now = Math.max(checkedAt, dataUpdatedAt);
  const ttl = (data?.retentionHours ?? 0) * 3_600_000;
  const visible = data?.data.filter(row => Date.parse(row.sentAt) + ttl > now) ?? [];
  const nextExpiry = Math.min(...visible.map(row => Date.parse(row.sentAt) + ttl));

  // A suspended tab may miss its timer. Hide expired rows and unmount the
  // open payload locally even if the refresh fails or returns a stale page.
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    let timer: number;
    let elapsed = false;
    const check = () => {
      if (elapsed) return;
      window.clearTimeout(timer);
      const time = Date.now();
      if (time < nextExpiry) {
        timer = window.setTimeout(check, nextExpiry - time);
        return;
      }
      elapsed = true;
      setCheckedAt(time);
      void refetch({ cancelRefetch: false });
    };
    timer = window.setTimeout(check, Math.max(0, nextExpiry - Date.now()));
    document.addEventListener('visibilitychange', check);
    window.addEventListener('pageshow', check);
    window.addEventListener('focus', check);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('pageshow', check);
      window.removeEventListener('focus', check);
    };
  }, [nextExpiry, refetch]);

  const pages = data ? Math.max(1, Math.ceil(data.total / data.limit)) : 1;
  const go = (next: number) => { select(null); setPage(next); };
  const columns = [
    l('Envío · hora local', 'Sent · local time', '发送时间 · 本地时间'),
    l('Orden / Evento', 'Order / Event', '订单 / 事件'),
    l('ID de entrega', 'Delivery ID', '投递 ID'),
    l('Intento', 'Attempt', '尝试次数'),
    l('Resultado', 'Result', '结果'),
    l('Duración', 'Duration', '耗时'),
  ];
  return <section className="cck-attempts">
    <div className="cck-toolbar">
      <div>
        <h2>{l('Cancelaciones totales sin confirmación de tienda', 'Full cancellations without store confirmation', '门店未确认的整单取消')}</h2>
        <p>{l(
          'Cada fila representa un intento de envío. Conservamos los registros hasta ' + (data?.retentionHours ?? 12) + ' horas. Si se superan 256 MiB estimados, eliminamos primero los más antiguos.',
          'Each row is a delivery attempt. Records are kept for up to ' + (data?.retentionHours ?? 12) + ' hours. Above an estimated 256 MiB, the oldest records expire first.',
          '每行代表一次推送尝试。记录最多保留 ' + (data?.retentionHours ?? 12) + ' 小时。预计占用超过 256 MiB 时，将优先清理最早的记录。',
        )}</p>
        {data && Number.isFinite(data.allocatedBytes) && <p>
          {l('Espacio de CCK en PostgreSQL', 'CCK space in PostgreSQL', 'CCK 数据库占用')} · <strong>
            {(data.allocatedBytes / 1048576).toLocaleString(locale, { maximumFractionDigits: 2 })} MiB
          </strong>{' '}{l('incluidos índices y espacio reutilizable.', 'including indexes and reusable space.', '含索引和可重用空间。')}
        </p>}
      </div>
      <button type="button" className="btn btn-ghost btn-sm" disabled={query.isFetching}
        onClick={() => { select(null); void query.refetch(); }}>{l('Actualizar', 'Refresh', '刷新')}</button>
    </div>
    <form className="cck-filters" autoComplete="off" onSubmit={e => {
      e.preventDefault();
      setFilters({ ...draft, orderId: draft.orderId.trim(), eventType: draft.eventType.trim() });
      go(1);
    }}>
      <label>{l('ID de orden', 'Order ID', '订单 ID')}
        <input className="form-input" value={draft.orderId} onChange={e => setDraft({ ...draft, orderId: e.target.value })} />
      </label>
      <label>{l('Tipo de evento', 'Event type', '事件类型')}
        <select className="form-select" value={draft.eventType} onChange={e => setDraft({ ...draft, eventType: e.target.value })}>
          <option value="">{l('Todos', 'All', '全部')}</option>
          <option value="orderCancel">orderCancel</option>
          <option value="deliveryStatus">deliveryStatus ({l('solo cancelaciones', 'cancellations only', '仅取消事件')})</option>
        </select>
      </label>
      <label>{columns[4]}
        <select className="form-select" value={draft.result} onChange={e => setDraft({ ...draft, result: e.target.value })}>
          <option value="">{l('Todos', 'All', '全部')}</option>
          {Object.entries(results).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </label>
      <div>
        <button type="submit" className="btn btn-primary btn-sm">{l('Filtrar', 'Filter', '筛选')}</button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => {
          setDraft(emptyFilters); setFilters(emptyFilters); go(1);
        }}>{l('Limpiar', 'Clear', '清除')}</button>
      </div>
    </form>
    {query.isError ? <p role="alert" className="cck-error">{l(
      'No se pudieron consultar los envíos. Revisa los filtros y pulsa Actualizar.',
      'Could not load deliveries. Check the filters and refresh.', '无法查询投递记录，请检查筛选条件并刷新。')}</p>
      : !data ? <p role="status">{l('Consultando envíos…', 'Loading deliveries…', '正在加载投递记录…')}</p>
      : <>
        {visible.length ? <table className="cck-table" aria-busy={query.isFetching}>
          <thead><tr>
            {columns.map(name => <th key={name} scope="col">{name}</th>)}
            <th scope="col">{l('Contenido', 'Content', '内容')}</th>
          </tr></thead>
          <tbody>{visible.map(row => {
            const open = row.id === selected;
            const result = resultOf(row);
            return <Fragment key={row.id}>
              <tr className="cck-entry" data-open={open}>
                <td data-label={columns[0]}><time dateTime={row.sentAt}>{date.format(new Date(row.sentAt))}</time></td>
                <td data-label={columns[1]}><div><strong>{row.orderId ?? '—'}</strong><small>{row.eventType}</small></div></td>
                <td data-label={columns[2]}><code>{row.deliveryId}</code></td>
                <td data-label={columns[3]}>{row.attempt}</td>
                <td data-label={columns[4]}><div>
                  <span className="cck-badge" data-result={result}>{results[result]}</span>
                  {row.httpStatus !== null && <small>HTTP {row.httpStatus}</small>}
                </div></td>
                <td data-label={columns[5]}>{row.durationMs === null ? '—' : row.durationMs.toLocaleString(locale) + ' ms'}</td>
                <td><button type="button" className="btn btn-ghost btn-sm" aria-expanded={open}
                  aria-controls={open ? detailId : undefined} onClick={() => select(open ? null : row.id)}>
                  {open ? l('Cerrar', 'Close', '关闭') : l('Ver detalle', 'Details', '查看详情')}
                </button></td>
              </tr>
              {open && <tr className="cck-detail"><td colSpan={7} id={detailId}><AttemptDetail id={row.id} /></td></tr>}
            </Fragment>;
          })}</tbody>
        </table> : <p role="status">{l('No hay intentos para esta consulta.', 'No matching attempts.', '没有符合条件的尝试记录。')}</p>}
        <div className="cck-pager">
          <span aria-live="polite">{data.total.toLocaleString(locale)} {l('intentos', 'attempts', '次尝试')}</span>
          <button className="btn btn-ghost btn-sm" type="button" disabled={page <= 1} onClick={() => go(page - 1)}>
            {l('Anterior', 'Previous', '上一页')}
          </button>
          <span>{page} / {pages}</span>
          <button className="btn btn-ghost btn-sm" type="button" disabled={page >= pages} onClick={() => go(page + 1)}>
            {l('Siguiente', 'Next', '下一页')}
          </button>
        </div>
      </>}
  </section>;
}
