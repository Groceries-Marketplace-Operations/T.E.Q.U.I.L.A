import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import client from '../../api/client';
import { zones } from './sftp-api.types';
import { useCrLanguage } from './cr-language';
import './brand-changes.css';

type Change = { field: string; previous: unknown; current: unknown };
type Entry = { id: string; actorEmail: string; createdAt: string; changes: Change[] };
const labels: Record<string, string> = {
  crAlertsEnabled: 'Alertas de CR', crBaselineCancelRate: 'Cancelación base (%)',
  crDeviationPoints: 'Desviación (puntos)', crMinOrders: 'Mínimo de órdenes para alertar',
  crAutoClosureEnabled: 'Cierre automático', crAutoClosureThreshold: 'Umbral de CR (%)',
  crAutoClosureMinOrders: 'Mínimo de órdenes para cerrar', crAutoClosureConsecutiveCancellations: 'Cancelaciones consecutivas',
  applicationId: 'ID de aplicación API', sftpApplicationId: 'ID de conexión SFTP',
  fileRegex: 'Patrón de archivo', maxFileAgeMinutes: 'Antigüedad máxima (min)', delimiter: 'Separador',
  hasHeader: 'Encabezado', renameFile: 'Renombrar archivo', renameRegex: 'Patrón de renombrado',
  renameReplacement: 'Reemplazo', convertEncoding: 'Conversión de codificación', sourceEncoding: 'Codificación original',
  shopSource: 'Origen de tienda', shopRegex: 'Patrón de tienda', mapping: 'Columnas',
  schedules: 'Horarios', timeZone: 'Zona de lectura', active: 'Lecturas automáticas', additionalProducts: 'Productos adicionales',
};
const timestamp = new Intl.DateTimeFormat('es-MX', { timeZone: 'America/Mexico_City', dateStyle: 'medium', timeStyle: 'medium' });

function value(field: string, data: unknown) {
  if (data === null || data === '') return 'Sin valor';
  if (typeof data === 'boolean') return data ? 'Sí' : 'No';
  if (field === 'timeZone') return zones[String(data)] ?? String(data);
  if (field === 'shopSource') return data === 'filename' ? 'Nombre del archivo' : 'Columna';
  if (field === 'schedules' && Array.isArray(data)) return data.map(s => s.time + ' · ' + s.mode).join(' / ');
  if (field === 'additionalProducts' && Array.isArray(data)) return data.length
    ? <details><summary>{data.length} productos</summary>{data.map(p => p.app_item_id + ' · $' + p.price + ' · stock ' + p.stock).join('\n')}</details>
    : 'Sin productos';
  if (typeof data === 'object') return Object.entries(data).map(([k, v]) => k + ' → ' + (v || '—')).join('\n');
  return String(data);
}

export default function BrandChanges({ path }: { path: string }) {
  const l = useCrLanguage();
  const stallLabels: Record<string, string> = {
    crStallClosureEnabled: l('Cierre por pedidos sin avance', 'Stalled-order closure', '订单停滞关店'),
    crStallMinOrders: l('Pedidos sin avance por tienda', 'Stalled orders per store', '每店停滞订单数'),
    crStallMinutes: l('Minutos sin avance por pedido', 'Minutes without progress per order', '每笔订单停滞分钟数'),
  };
  const [page, setPage] = useState(1);
  const query = useQuery({
    queryKey: ['brand-changes', path, page],
    queryFn: () => client.get<{ items: Entry[]; hasMore: boolean }>(path, { params: { page } }).then(r => r.data),
    refetchOnMount: 'always',
  });
  return <section className="card brand-changes">
    <h3>Historial de cambios</h3>
    {query.isPending && <p role="status">Cargando cambios…</p>}
    {query.isError && <p role="alert">No se pudo cargar el historial. <button className="btn" onClick={() => query.refetch()}>Reintentar</button></p>}
    {query.data?.items.length === 0 && <p>Aún no hay cambios registrados para esta marca.</p>}
    {query.data?.items.map(entry => <article key={entry.id}>
      <header><strong>{entry.actorEmail}</strong><time dateTime={entry.createdAt}>{timestamp.format(new Date(entry.createdAt))} · CDMX</time></header>
      <table><thead><tr><th>Campo</th><th>Antes</th><th>Después</th></tr></thead>
        <tbody>{entry.changes.map(({ field, previous, current }) => <tr key={field}>
          <th scope="row">{stallLabels[field] ?? labels[field] ?? field}</th><td>{value(field, previous)}</td><td>{value(field, current)}</td>
        </tr>)}</tbody>
      </table>
    </article>)}
    {(page > 1 || query.data?.hasMore) && <footer>
      <button className="btn btn-secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>Anterior</button>
      Página {page}
      <button className="btn btn-secondary" disabled={!query.data?.hasMore} onClick={() => setPage(page + 1)}>Siguiente</button>
    </footer>}
  </section>;
}
