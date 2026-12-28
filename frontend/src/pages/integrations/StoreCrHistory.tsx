import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import client from '../../api/client';
import { measuredRate, stalledIds, type StallOrders } from './cr-stall';
import { useCrLanguage } from './cr-language';

interface Counts {
  id: string; completed: number; cancelled: number; unknown?: number;
  orderIds: (StallOrders & { completed?: string[]; cancelled?: string[]; unknown?: string[] }) | null;
  completionRate: number | null; minOrders: number;
}
interface Run extends Counts {
  windowEnd: string; status: string; attempts: number; error: string | null; sentAt: string | null;
}
interface StoreRecord extends Counts {
  threshold: number; consecutiveLimit: number; consecutiveCount: number | null;
}
interface Decision extends StoreRecord {
  windowStart: string; windowEnd: string; reason: string;
  shop: { name: string | null; appShopId: string };
}
interface Closure extends StoreRecord {
  shopName: string; appShopId: string; createdAt: string; evaluatedAt: string; closedAt: string | null;
  blockedUntil: string; status: string; attempts: number; error: string | null;
  notificationStatus: string; notificationAttempts: number;
}
const labels: Record<string, string> = {
  healthy: 'Dentro del rango', insufficient_orders: 'Órdenes insuficientes', incomplete: 'En clasificación',
  closure_requested: 'Cierre solicitado', already_requested_today: 'Ya solicitado hoy', destination_unconfigured: 'D-Chat sin configurar',
  pending: 'Pendiente', closing: 'En curso', closed: 'Cierre confirmado', unknown: 'Sin confirmar',
  failed: 'Fallido', expired: 'Día terminado', suppressed: 'Cancelado',
  waiting: 'En espera', sending: 'Enviando', sent: 'Enviado',
};
const dateFormat = new Intl.DateTimeFormat('es-MX', {
  timeZone: 'America/Mexico_City', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const date = (value: string) => dateFormat.format(new Date(value));
const rate = (value: number | null) => value == null ? '—' : `${value.toFixed(2)}%`;
const total = (row: Counts) => row.completed + row.cancelled;

function Status({ value, alert = false }: { value: string; alert?: boolean }) {
  const l = useCrLanguage();
  if (value === 'observed_closed') return <span className="cr-pill warn">
    {l('Ya cerrada al verificar', 'Already closed on verification', '核实时已关闭')}
  </span>;
  const tone = ['sent', 'healthy'].includes(value) ? 'good'
    : ['closed', 'failed', 'destination_unconfigured'].includes(value) ? 'bad'
    : ['pending', 'unknown', 'closing', 'incomplete', 'closure_requested'].includes(value) ? 'warn' : '';
  return <span className={`cr-pill ${tone}`}>{alert && value === 'sent' ? 'Alerta enviada' : labels[value] ?? value}</span>;
}

function trigger(row: StoreRecord, l: ReturnType<typeof useCrLanguage>) {
  if (stalledIds(row.orderIds).length) return l('Pedidos sin avance', 'Stalled orders', '订单停滞');
  const low = total(row) >= row.minOrders && row.completionRate != null && row.completionRate < row.threshold;
  const streak = row.consecutiveLimit > 0 && (row.consecutiveCount ?? 0) >= row.consecutiveLimit;
  if (streak && low) return l('CR bajo y racha', 'Low CR and consecutive cancellations', '低完单率及连续取消');
  if (streak) return l('Cancelaciones consecutivas', 'Consecutive cancellations', '连续取消');
  return low ? l('CR bajo', 'Low CR', '完单率低') : l('Sin motivo registrado', 'Reason unavailable', '原因未记录');
}

function StallThreshold({ ids }: { ids: StallOrders | null }) {
  const l = useCrLanguage();
  if (!ids || !stalledIds(ids).length) return null;
  return <small>{l('Sin avance', 'Stalled', '停滞')}
    {ids.stallMinimum != null && <> · ≥ {ids.stallMinimum} {l('pedidos', 'orders', '单')}</>}
    {ids.stallMinutes != null && <> · &gt; {ids.stallMinutes} min</>}</small>;
}

function StoreRate({ row }: { row: StoreRecord }) {
  const l = useCrLanguage();
  return <><strong>{rate(measuredRate(row))}</strong><StallThreshold ids={row.orderIds} />
    {total(row) > 0 && <small>{l('Umbral', 'Threshold', '阈值')} {row.threshold}%</small>}
    {row.consecutiveLimit > 0 && <small>Racha {row.consecutiveCount} / {row.consecutiveLimit}</small>}</>;
}

function OrderDialog({ row, title, close }: { row: Counts | StoreRecord; title: string; close: () => void }) {
  const l = useCrLanguage();
  const dialog = useRef<HTMLDialogElement>(null);
  const [feedback, setFeedback] = useState('');
  useEffect(() => { dialog.current?.showModal(); }, []);
  const ids = row.orderIds;
  const stalled = stalledIds(ids);
  const consecutive = 'consecutiveCount' in row ? row.consecutiveCount ?? 0 : 0;
  async function copy(values: string[], label: string) {
    try {
      await navigator.clipboard.writeText(values.join('\n'));
      setFeedback(`IDs copiados · ${label}`);
    } catch { setFeedback('Selecciona y copia los IDs manualmente.'); }
  }
  function group(label: string, values: string[]) {
    return <section className="cr-id-group">
      <div><h3>{label} · {values.length}</h3>
        {values.length > 0 && <button className="btn btn-ghost" onClick={() => copy(values, label)}>{l('Copiar IDs', 'Copy IDs', '复制订单号')}</button>}
      </div>
      {values.length > 0 && <ul>{values.map(id => <li key={id}><code>{id}</code></li>)}</ul>}
    </section>;
  }
  return <dialog ref={dialog} className="cr-dialog" onClose={close} aria-labelledby="cr-order-title">
    <div className="cr-brand-heading">
      <div><h2 id="cr-order-title">Órdenes evaluadas</h2><p>{title}</p></div>
      <button className="btn btn-ghost" onClick={() => dialog.current?.close()}>Cerrar</button>
    </div>
    <div className="cr-dialog-body">
      <p><strong>CR {rate(measuredRate(row))}</strong> · {total(row)} {l('computables', 'eligible for CR', '计入完单率')}
        {total(row) > 0 && <> · {l('Mínimo para CR', 'CR minimum', '完单率最低订单数')} {row.minOrders}</>}</p>
      {'threshold' in row && !stalled.length && <p>Umbral {row.threshold}% · {row.consecutiveLimit ? `Regla de ${row.consecutiveLimit} consecutivas` : 'Regla de consecutivas desactivada'}</p>}
      {stalled.length > 0 && <>
        <StallThreshold ids={ids} />
        <p>{l('Estos pedidos se evaluaron antes del retiro. No cuentan como cancelaciones ni se incluyen en el CR.',
          'These orders were evaluated before pickup. They do not count as cancellations or affect CR.',
          '这些订单在取货前接受检查，不计入取消或完单率。')}</p>
      </>}
      <div role="status">{feedback}</div>
      {ids ? <>
        {stalled.length > 0 && group(l('Pedidos sin avance', 'Stalled orders', '停滞订单'), stalled)}
        {consecutive > 0 && group('Racha final (incluida en canceladas)', (ids.cancelled ?? []).slice(0, consecutive))}
        {group(l('Canceladas computables', 'Counted cancellations', '计入的取消订单'), ids.cancelled ?? [])}
        {group(l('Completadas', 'Completed', '已完成'), ids.completed ?? [])}
        {!!ids.unknown?.length && group(l('En clasificación', 'Awaiting classification', '待分类'), ids.unknown)}
      </> : <p className="cr-notice">IDs no disponibles. Este registro histórico no guardó las órdenes.</p>}
    </div>
  </dialog>;
}

type View = 'alerts' | 'closures' | 'decisions';
const headings = {
  alerts: ['Fin de ventana', 'CR', 'Órdenes', 'Resultado', 'D-Chat'],
  closures: ['Tienda', 'Solicitud', 'CR y regla', 'Órdenes', 'Resultado', 'Protección hasta', 'D-Chat'],
  decisions: ['Tienda', 'Periodo acumulado', 'CR y regla', 'Órdenes', 'Decisión'],
};
const titles = { alerts: 'Alertas por marca', closures: 'Cierres por tienda', decisions: 'Evaluaciones por tienda' };

export default function StoreCrHistory({ brandId, view }: { brandId: string; view: View }) {
  const l = useCrLanguage();
  const [input, setInput] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  useEffect(() => {
    if (input.trim() === search) return;
    const timer = window.setTimeout(() => {
      setSearch(input.trim());
      setPage(1);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [input, search]);
  const [details, setDetails] = useState<{ row: Counts; title: string } | null>(null);
  const url = `/integrations/completion-rate/${brandId}`;
  const alerts = useQuery({
    queryKey: ['completion-rate-history', brandId], enabled: view === 'alerts', refetchInterval: 60_000,
    queryFn: async () => (await client.get<Run[]>(`${url}/history`)).data,
  });
  const stores = useQuery({
    queryKey: ['store-cr-history', brandId, view, search, page], enabled: view !== 'alerts', refetchInterval: 60_000,
    queryFn: async () => (await client.get<{ decisions: Decision[]; closures: Closure[]; hasMore: boolean }>(`${url}/store-history`,
      { params: { view, page, search: search || undefined } })).data,
  });
  const query = view === 'alerts' ? alerts : stores;
  function orders(row: Counts, title: string) {
    const stalled = stalledIds(row.orderIds).length;
    return <button className="cr-orders" onClick={() => setDetails({ row, title })}>
      <strong>{stalled ? `${stalled} ${l('sin avance', 'stalled', '笔停滞')}` : total(row)} · {row.orderIds ? l('Ver IDs', 'View IDs', '查看订单号') : l('Sin IDs', 'No IDs', '无订单号')}</strong>
      <small>{row.completed} completadas</small><small>{row.cancelled} canceladas</small>
      {!!row.unknown && <small>{row.unknown} en clasificación</small>}
    </button>;
  }
  const rows = view === 'alerts' ? alerts.data?.map(row => <tr key={row.id}>
    <td data-label="Fin de ventana">{date(row.windowEnd)}</td>
    <td data-label="CR"><strong>{rate(measuredRate(row))}</strong></td>
    <td data-label="Órdenes">{orders(row, date(row.windowEnd))}</td>
    <td data-label="Resultado"><Status value={row.status} alert /></td>
    <td data-label="D-Chat">{row.sentAt ? date(row.sentAt) : row.error ? `${row.error} (${row.attempts}/3)` : '—'}</td>
  </tr>) : view === 'closures' ? stores.data?.closures.map(row =>
    <tr key={row.id}>
      <td data-label="Tienda"><strong>{row.shopName}</strong><small>{row.appShopId}</small></td>
      <td data-label="Solicitud">{date(row.createdAt)}</td>
      <td data-label="CR y regla"><StoreRate row={row} /></td>
      <td data-label="Órdenes">{orders(row, `${row.shopName} · ${row.appShopId} · ${date(row.evaluatedAt)}`)}</td>
      <td data-label="Resultado"><Status value={row.status} /><small>{trigger(row, l)} · {l('Intentos', 'Attempts', '尝试次数')} {row.attempts}/3</small>
        {row.closedAt && <small>{date(row.closedAt)}</small>}{row.error && <small className="cr-error">{row.error}</small>}</td>
      <td data-label="Protección hasta">{['pending', 'closing', 'closed', 'unknown', 'observed_closed', 'failed'].includes(row.status) ? date(row.blockedUntil) : '—'}</td>
      <td data-label="D-Chat">{labels[row.notificationStatus] ?? row.notificationStatus}<small>{row.notificationAttempts}/3</small></td>
    </tr>) : stores.data?.decisions.map(row =>
    <tr key={row.id}>
      <td data-label="Tienda"><strong>{row.shop.name ?? 'Sin nombre'}</strong><small>{row.shop.appShopId}</small></td>
      <td data-label="Periodo">{date(row.windowEnd)}<small>Desde {date(row.windowStart)}</small></td>
      <td data-label="CR y regla"><StoreRate row={row} /></td>
      <td data-label="Órdenes">{orders(row, `${row.shop.name ?? row.shop.appShopId} · ${date(row.windowEnd)}`)}</td>
      <td data-label="Decisión"><Status value={row.reason} />{row.reason === 'closure_requested' && <small>{trigger(row, l)}</small>}</td>
    </tr>);
  return <section className="cr-history">
    <div className="cr-rule-heading">
      <div><h3>{titles[view]}</h3><p>{view === 'alerts' ? 'Últimos 100 registros' : `Página ${page} · Hasta 100 registros`} · Hora CDMX</p></div>
      {view !== 'alerts' && <input type="search" placeholder="Buscar tienda o ID" aria-label="Buscar tienda o ID" maxLength={200} value={input} onChange={e => setInput(e.target.value)} />}
    </div>
    <p>{l('CR = completadas ÷ (completadas + cancelaciones computables). Los pedidos sin avance y los pendientes de clasificación quedan fuera. Un guion indica que no hay CR calculable.',
      'CR = completed ÷ (completed + eligible cancellations). Stalled and unclassified orders are excluded. A dash means CR is unavailable.',
      '完单率 = 已完成订单 ÷（已完成订单 + 计入的取消订单）。停滞和待分类订单均不计入。横线表示无法计算完单率。')}</p>
    {view === 'decisions' && <p>El historial muestra tiendas con actividad y cambios en la evaluación. Los cortes sin cambios no repiten la misma fila.</p>}
    {query.isPending && <p>Cargando historial…</p>}
    {query.isError && <p role="alert">No fue posible cargar el historial. <button className="btn btn-ghost" onClick={() => query.refetch()}>Reintentar</button></p>}
    {rows?.length === 0 && <p className="cr-empty">{search ? 'Sin coincidencias en estos registros.' : 'Aún no hay registros para esta marca.'}</p>}
    {!!rows?.length && <div className="cr-table" key={page}><table aria-label={titles[view]}>
      <thead><tr>{headings[view].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
      <tbody>{rows}</tbody>
    </table></div>}
    {view !== 'alerts' && (page > 1 || stores.data?.hasMore) && <div className="cr-actions">
      <button className="btn btn-ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>Anterior</button>
      <span>Página {page}</span>
      <button className="btn btn-ghost" disabled={!stores.data?.hasMore} onClick={() => setPage(page + 1)}>Siguiente</button>
    </div>}
    {details && <OrderDialog {...details} close={() => setDetails(null)} />}
  </section>;
}
