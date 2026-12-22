import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import client from '../../api/client';

interface Counts {
  id: string; completed: number; cancelled: number; unknown?: number;
  orderIds: { completed: string[]; cancelled: string[]; unknown: string[] } | null;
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
  const tone = ['sent', 'healthy'].includes(value) ? 'good'
    : ['closed', 'failed', 'destination_unconfigured'].includes(value) ? 'bad'
    : ['pending', 'unknown', 'closing', 'incomplete', 'closure_requested'].includes(value) ? 'warn' : '';
  return <span className={`cr-pill ${tone}`}>{alert && value === 'sent' ? 'Alerta enviada' : labels[value] ?? value}</span>;
}

function trigger(row: StoreRecord) {
  const low = total(row) >= row.minOrders && row.completionRate != null && row.completionRate < row.threshold;
  const streak = row.consecutiveLimit > 0 && (row.consecutiveCount ?? 0) >= row.consecutiveLimit;
  if (streak && low) return 'CR bajo y racha';
  return streak ? 'Cancelaciones consecutivas' : 'CR bajo';
}

function StoreRate({ row }: { row: StoreRecord }) {
  return <><strong>{rate(row.completionRate)}</strong><small>Umbral {row.threshold}%</small>
    {row.consecutiveLimit > 0 && <small>Racha {row.consecutiveCount} / {row.consecutiveLimit}</small>}</>;
}

function OrderDialog({ row, title, close }: { row: Counts | StoreRecord; title: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [feedback, setFeedback] = useState('');
  useEffect(() => { dialog.current?.showModal(); }, []);
  const ids = row.orderIds;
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
        {values.length > 0 && <button className="btn btn-ghost" onClick={() => copy(values, label)}>Copiar IDs</button>}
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
      <p><strong>CR {rate(row.completionRate)}</strong> · {total(row)} computables · {'threshold' in row ? 'Mínimo para CR' : 'Mínimo'} {row.minOrders}</p>
      {'threshold' in row && <p>Umbral {row.threshold}% · {row.consecutiveLimit ? `Regla de ${row.consecutiveLimit} consecutivas` : 'Regla de consecutivas desactivada'}</p>}
      <div role="status">{feedback}</div>
      {ids ? <>
        {consecutive > 0 && group('Racha final (incluida en canceladas)', ids.cancelled.slice(0, consecutive))}
        {group('Canceladas computables', ids.cancelled)}
        {group('Completadas', ids.completed)}
        {ids.unknown.length > 0 && group('En clasificación', ids.unknown)}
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
    return <button className="cr-orders" onClick={() => setDetails({ row, title })}>
      <strong>{total(row)} · {row.orderIds ? 'Ver IDs' : 'Sin IDs'}</strong>
      <small>{row.completed} completadas</small><small>{row.cancelled} canceladas</small>
      {!!row.unknown && <small>{row.unknown} en clasificación</small>}
    </button>;
  }
  const rows = view === 'alerts' ? alerts.data?.map(row => <tr key={row.id}>
    <td data-label="Fin de ventana">{date(row.windowEnd)}</td>
    <td data-label="CR"><strong>{rate(row.completionRate)}</strong></td>
    <td data-label="Órdenes">{orders(row, date(row.windowEnd))}</td>
    <td data-label="Resultado"><Status value={row.status} alert /></td>
    <td data-label="D-Chat">{row.sentAt ? date(row.sentAt) : row.error ? `${row.error} (${row.attempts}/3)` : '—'}</td>
  </tr>) : view === 'closures' ? stores.data?.closures.map(row =>
    <tr key={row.id}>
      <td data-label="Tienda"><strong>{row.shopName}</strong><small>{row.appShopId}</small></td>
      <td data-label="Solicitud">{date(row.createdAt)}</td>
      <td data-label="CR y regla"><StoreRate row={row} /></td>
      <td data-label="Órdenes">{orders(row, `${row.shopName} · ${row.appShopId} · ${date(row.evaluatedAt)}`)}</td>
      <td data-label="Resultado"><Status value={row.status} /><small>{trigger(row)} · Intentos {row.attempts}/3</small>
        {row.closedAt && <small>{date(row.closedAt)}</small>}{row.error && <small className="cr-error">{row.error}</small>}</td>
      <td data-label="Protección hasta">{['pending', 'closing', 'closed', 'unknown'].includes(row.status) ? date(row.blockedUntil) : '—'}</td>
      <td data-label="D-Chat">{labels[row.notificationStatus] ?? row.notificationStatus}<small>{row.notificationAttempts}/3</small></td>
    </tr>) : stores.data?.decisions.map(row =>
    <tr key={row.id}>
      <td data-label="Tienda"><strong>{row.shop.name ?? 'Sin nombre'}</strong><small>{row.shop.appShopId}</small></td>
      <td data-label="Periodo">{date(row.windowEnd)}<small>Desde {date(row.windowStart)}</small></td>
      <td data-label="CR y regla"><StoreRate row={row} /></td>
      <td data-label="Órdenes">{orders(row, `${row.shop.name ?? row.shop.appShopId} · ${date(row.windowEnd)}`)}</td>
      <td data-label="Decisión"><Status value={row.reason} />{row.reason === 'closure_requested' && <small>{trigger(row)}</small>}</td>
    </tr>);
  return <section className="cr-history">
    <div className="cr-rule-heading">
      <div><h3>{titles[view]}</h3><p>{view === 'alerts' ? 'Últimos 100 registros' : `Página ${page} · Hasta 100 registros`} · Hora CDMX</p></div>
      {view !== 'alerts' && <input type="search" placeholder="Buscar tienda o ID" aria-label="Buscar tienda o ID" maxLength={200} value={input} onChange={e => setInput(e.target.value)} />}
    </div>
    <p>CR = completadas ÷ (completadas + cancelaciones computables). Las pendientes de clasificación quedan fuera del cálculo.</p>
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
