import BrandChanges from './BrandChanges';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import client from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { hasPermission } from '../../auth/permissions';
import Topbar from '../../components/layout/Topbar';
import StoreCrHistory from './StoreCrHistory';
import './completion-rate.css';

interface Config {
  crAutoClosureEnabled: boolean;
  crAutoClosureThreshold: number;
  crAutoClosureMinOrders: number;
  crAutoClosureConsecutiveCancellations: number;
  crAlertsEnabled: boolean;
  crBaselineCancelRate: number;
  crDeviationPoints: number;
  crMinOrders: number;
}
interface Brand extends Config {
  id: string; brandName: string; country: string; applicationId: string | null;
  application: { appName: string } | null; webhookReady: boolean; _count: { shops: number };
}
interface Destinations {
  dchatConfigured: boolean;
  closureDchatConfigured: boolean;
  preventive?: { enabled: boolean; minutes: number; minimum: number };
}

const views = {
  config: 'Configuración', alerts: 'Alertas', closures: 'Cierres', decisions: 'Evaluaciones', changes: 'Cambios',
};

function Toggle({ label, checked, ready, change }: {
  label: string; checked: boolean; ready: boolean; change: (value: boolean) => void;
}) {
  return <label className="cr-toggle">
    <span>{checked ? 'Activo' : 'Inactivo'}</span>
    <input type="checkbox" role="switch" aria-label={label} checked={checked} disabled={!checked && !ready}
      onChange={e => change(e.target.checked)} />
  </label>;
}

function BrandConfiguration({ brand, dchatConfigured, closureDchatConfigured, preventive }: Destinations & { brand: Brand }) {
  const { account } = useAuth();
  const canEdit = hasPermission(account, 'integrations.completion_rate.configure');
  const [view, setView] = useState<keyof typeof views>('config');
  const [form, setForm] = useState<Config>({
    crAlertsEnabled: brand.crAlertsEnabled, crBaselineCancelRate: brand.crBaselineCancelRate,
    crDeviationPoints: brand.crDeviationPoints, crMinOrders: brand.crMinOrders,
    crAutoClosureEnabled: brand.crAutoClosureEnabled, crAutoClosureThreshold: brand.crAutoClosureThreshold,
    crAutoClosureMinOrders: brand.crAutoClosureMinOrders,
    crAutoClosureConsecutiveCancellations: brand.crAutoClosureConsecutiveCancellations ?? 0,
  });
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: () => client.patch(`/integrations/completion-rate/${brand.id}`, form),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['completion-rate'] }),
  });
  const error = save.error as { response?: { data?: { message?: string | string[] } } } | null;
  function change(values: Partial<Config>) {
    save.reset();
    setForm({ ...form, ...values });
  }
  function field(key: Exclude<keyof Config, 'crAlertsEnabled' | 'crAutoClosureEnabled'>, label: string, min: number, unit?: string) {
    return <label>{label}
      <span className="cr-number">
        <input type="number" required min={min} max={unit ? 100 : 1000000} step={unit ? 0.01 : 1}
          value={Number.isFinite(form[key]) ? form[key] : ''} onChange={e => change({ [key]: e.target.valueAsNumber })} />
        {unit && <span>{unit}</span>}
      </span>
    </label>;
  }
  const alertThreshold = form.crBaselineCancelRate + form.crDeviationPoints;
  const streak = form.crAutoClosureConsecutiveCancellations;
  const zone = brand.country === 'CO' ? 'Bogotá' : brand.country === 'CR' ? 'Costa Rica' : 'Ciudad de México';
  const validNumbers = Object.values(form).every(value => !Number.isNaN(value));
  return <section className="card cr-detail">
    <header className="cr-brand-heading">
      <div><h2>{brand.brandName}</h2><p>{brand.application?.appName ?? 'Sin aplicación asociada'} · {brand.country} · {brand._count.shops.toLocaleString('es-MX')} tiendas</p></div>
      <span className={`cr-pill ${brand.webhookReady ? 'good' : 'warn'}`}>{brand.webhookReady ? 'Webhook activo' : 'Sin webhook activo'}</span>
    </header>
    <nav className="cr-tabs" aria-label="Configuración e historial">
      {(Object.keys(views) as (keyof typeof views)[]).map(key => <button type="button" key={key}
        aria-pressed={view === key} onClick={() => setView(key)}>{views[key]}</button>)}
    </nav>
    {view === 'changes' ? <BrandChanges key={brand.id} path={`/integrations/completion-rate/${brand.id}/changes`} /> : view !== 'config' ? <StoreCrHistory key={view} brandId={brand.id} view={view} /> :
      <form className="cr-config" onSubmit={event => { event.preventDefault(); save.mutate(); }}>
        {!brand.webhookReady && <p role="alert" className="cr-notice">Para activar estas funciones, asocia la marca a una aplicación con un DiDi Order Webhook activo. <Link to="/applications">Ver aplicaciones</Link> · <Link to={`/brands/${brand.id}`}>Ver marca</Link></p>}
        <fieldset disabled={!canEdit || save.isPending}>
          <section className="cr-rule">
            <div className="cr-rule-heading">
              <div><h3>Alertas por marca</h3><p>Últimos 15 minutos · Grupo de alertas de D-Chat</p></div>
              <Toggle label="Activar alertas por marca" checked={form.crAlertsEnabled} ready={brand.webhookReady && dchatConfigured}
                change={crAlertsEnabled => change({ crAlertsEnabled })} />
            </div>
            {preventive?.enabled && form.crAlertsEnabled && <p>
              Se avisa si una tienda acumula al menos {preventive.minimum} pedidos sin aceptación registrada en Tequila y sin avance
              durante {preventive.minutes} minutos o más. El aviso distingue los pedidos de Shopper y no activa cierres.
            </p>}
            {!dchatConfigured && <p className="cr-notice">Falta configurar el grupo de alertas de D-Chat.</p>}
            <div className="cr-fields">
              {field('crBaselineCancelRate', 'Cancelación base', 0, '%')}
              {field('crDeviationPoints', 'Desviación en puntos', 0.01, 'pp')}
              {field('crMinOrders', 'Órdenes mínimas', 4)}
            </div>
            {alertThreshold > 100 ? <p role="alert" className="cr-notice">La base y la desviación sumadas no pueden superar el 100%.</p>
              : validNumbers && <p className="cr-preview">Se alerta con <strong>{Number(alertThreshold.toFixed(2))}% o más</strong> de cancelaciones en al menos <strong>{form.crMinOrders} órdenes</strong>.</p>}
          </section>
          <section className="cr-rule">
            <div className="cr-rule-heading">
              <div><h3>Cierre automático por tienda</h3><p>Desde las 04:00 de {zone} · Grupo de cierres de D-Chat</p></div>
              <Toggle label="Activar cierre automático por tienda" checked={form.crAutoClosureEnabled} ready={brand.webhookReady && closureDchatConfigured}
                change={crAutoClosureEnabled => change({ crAutoClosureEnabled })} />
            </div>
            {!closureDchatConfigured && <p className="cr-notice">Falta configurar el grupo de cierres de D-Chat.</p>}
            <div className="cr-fields">
              {field('crAutoClosureThreshold', 'Umbral de CR', 0, '%')}
              {field('crAutoClosureMinOrders', 'Mínimo para CR', 1)}
              {field('crAutoClosureConsecutiveCancellations', 'Cancelaciones consecutivas', 0)}
            </div>
            {validNumbers && <p className="cr-preview">Se cierra con <strong>CR &lt; {form.crAutoClosureThreshold}%</strong> y al menos <strong>{form.crAutoClosureMinOrders} órdenes</strong>{streak > 0 && <>, o con <strong>{streak} cancelaciones válidas consecutivas</strong> al final, incluso sin alcanzar el mínimo</>}.</p>}
            <p>Se revisan las cancelaciones recientes cada minuto y el acumulado cada 10 minutos. Una cancelación sin clasificar queda fuera del CR y no impide un cierre justificado por otras órdenes.</p>
            <p>Usa 0 para desactivar la regla de cancelaciones consecutivas. Auto Open respeta el cierre hasta las próximas 04:00 de {zone}.</p>
          </section>
          <div className="cr-actions">
            {save.isSuccess && <span role="status">Configuración guardada</span>}
            {save.isError && <span role="alert">{error?.response?.data?.message ?? 'No fue posible guardar los cambios.'}</span>}
            {canEdit ? <button className="btn btn-primary" type="submit" disabled={!validNumbers || alertThreshold > 100}>{save.isPending ? 'Guardando…' : 'Guardar configuración'}</button> : <span>Solo lectura</span>}
          </div>
        </fieldset>
      </form>}
  </section>;
}

const overviewFilters = {
  configured: 'Con alertas o cierre',
  alerts: 'Alertas activas',
  closure: 'Cierre automático activo',
  both: 'Alertas y cierre activos',
  streak: 'Cierre por consecutivas activo',
  inactive: 'Sin funciones activas',
  all: 'Todas las marcas',
};

function matchesFilter(brand: Brand, filter: string) {
  const alerts = brand.crAlertsEnabled;
  const closure = brand.crAutoClosureEnabled;
  switch (filter) {
    case 'configured': return alerts || closure;
    case 'alerts': return alerts;
    case 'closure': return closure;
    case 'both': return alerts && closure;
    case 'streak': return closure && brand.crAutoClosureConsecutiveCancellations > 0;
    case 'inactive': return !alerts && !closure;
    default: return true;
  }
}

function matchesSearch(brand: Brand, search: string) {
  return `${brand.brandName} ${brand.application?.appName ?? ''}`.toLowerCase().includes(search.trim().toLowerCase());
}

function BrandOverview({ brands }: { brands: Brand[] }) {
  const [params, setParams] = useSearchParams();
  const country = params.get('country') ?? '';
  const search = params.get('search') ?? '';
  const filter = params.get('filter') ?? 'configured';
  const countries = [...new Set(brands.map(b => b.country))].sort();
  const visible = brands.filter(b => (!country || b.country === country) && matchesFilter(b, filter) && matchesSearch(b, search));
  function update(key: string, value: string) {
    const next = new URLSearchParams(params);
    next.delete('brandId');
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  }
  return <section className="card cr-overview" aria-label="Resumen de marcas">
    <div className="cr-rule-heading">
      <div>
        <h2>Resumen de marcas</h2>
        <p>Selecciona una marca para ver su configuración e historial.</p>
      </div>
      <span className="cr-pill" role="status">{visible.length} de {brands.length} marcas</span>
    </div>
    <div className="cr-overview-filters">
      <input type="search" aria-label="Buscar marca" placeholder="Buscar marca o aplicación" value={search} onChange={e => update('search', e.target.value)} />
      <select aria-label="País" value={country} onChange={e => update('country', e.target.value)}>
        <option value="">Todos los países</option>
        {countries.map(code => <option key={code} value={code}>{code}</option>)}
      </select>
      <select aria-label="Funciones activas" value={filter} onChange={e => update('filter', e.target.value)}>
        {Object.entries(overviewFilters).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
    </div>
    {visible.length === 0 ? <div className="cr-empty">
      <p>{brands.length ? 'Ninguna marca coincide con los filtros.' : 'Aún no hay marcas registradas.'}</p>
      {brands.length > 0 && <button className="btn btn-ghost" onClick={() => setParams({ filter: 'all' }, { replace: true })}>Ver todas las marcas</button>}
    </div> : <>
      <div className="cr-table">
        <table aria-label="Configuración guardada por marca">
          <thead>
            <tr>
              <th rowSpan={2} scope="col">Marca</th>
              <th rowSpan={2} scope="col">País</th>
              <th rowSpan={2} scope="col">Tiendas</th>
              <th colSpan={5} scope="colgroup" className="cr-group">Alertas por marca</th>
              <th colSpan={4} scope="colgroup" className="cr-group">Cierre por tienda</th>
            </tr>
            <tr>
              <th scope="col" className="cr-group">Estado</th>
              <th scope="col">Base</th>
              <th scope="col">Desviación</th>
              <th scope="col">Alerta desde</th>
              <th scope="col">Mín. órdenes</th>
              <th scope="col" className="cr-group">Estado</th>
              <th scope="col">Umbral CR</th>
              <th scope="col">Mín. para CR</th>
              <th scope="col">Cancelaciones consecutivas</th>
            </tr>
          </thead>
          <tbody>{visible.map(b => {
            const detail = new URLSearchParams(params);
            detail.set('brandId', b.id);
            return <tr key={b.id}>
              <td data-label="Marca">
                <Link to={{ search: detail.toString() }}>{b.brandName}</Link>
                <small>{b.application?.appName ?? 'Sin aplicación'}</small>
                {!b.webhookReady && <small className="cr-error">Sin webhook activo</small>}
              </td>
              <td data-label="País">{b.country}</td>
              <td data-label="Tiendas">{b._count.shops.toLocaleString('es-MX')}</td>
              <td data-label="Alertas por marca" className="cr-group">
                <span className={`cr-pill ${b.crAlertsEnabled ? 'good' : ''}`}>{b.crAlertsEnabled ? 'Activas' : 'Inactivas'}</span>
              </td>
              <td data-label="Base">{b.crBaselineCancelRate}%</td>
              <td data-label="Desviación">{b.crDeviationPoints} pp</td>
              <td data-label="Alerta desde"><strong>≥ {Number((b.crBaselineCancelRate + b.crDeviationPoints).toFixed(2))}%</strong></td>
              <td data-label="Mín. órdenes">{b.crMinOrders}</td>
              <td data-label="Cierre por tienda" className="cr-group">
                <span className={`cr-pill ${b.crAutoClosureEnabled ? 'good' : ''}`}>{b.crAutoClosureEnabled ? 'Activo' : 'Inactivo'}</span>
              </td>
              <td data-label="Umbral CR"><strong>&lt; {b.crAutoClosureThreshold}%</strong></td>
              <td data-label="Mín. para CR">{b.crAutoClosureMinOrders}</td>
              <td data-label="Cancelaciones consecutivas">{b.crAutoClosureConsecutiveCancellations || 'Desactivada'}</td>
            </tr>;
          })}</tbody>
        </table>
      </div>
      <p className="cr-overview-note">Se muestran los valores guardados incluso si la función está inactiva. La alerta usa el porcentaje de cancelaciones y el cierre usa el CR de cada tienda. «pp» significa puntos porcentuales.</p>
    </>}
  </section>;
}

export default function CompletionRatePage() {
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [enabledFilter, setEnabledFilter] = useState('all');
  const selected = params.get('brandId');
  function selectBrand(id?: string) {
    const next = new URLSearchParams(params);
    if (id) next.set('brandId', id);
    else next.delete('brandId');
    setParams(next, { replace: true });
  }
  const query = useQuery({ queryKey: ['completion-rate'], queryFn: async () =>
    (await client.get<Destinations & { brands: Brand[] }>('/integrations/completion-rate')).data });
  const brands = query.data?.brands ?? [];
  const filteredBrands = brands.filter(b => matchesSearch(b, search) && matchesFilter(b, enabledFilter));
  const brand = brands.find(item => item.id === selected);
  return <>
    <Topbar breadcrumb={[{ label: 'Integraciones' }, { label: 'Alertas de CR' }]} />
    <main className="main-content">
      <div className="cr-page">
        <header className="cr-title">
          <h1>Alertas y cierres por Completion Rate</h1>
          <p>Cancelaciones recientes cada minuto · Revisión por tienda cada 10 minutos · Alertas por marca cada 15 minutos · 06:00 a 03:00 del día siguiente (CDMX)</p>
        </header>
        {query.isPending && <p>Cargando marcas…</p>}
        {query.isError && <p role="alert">No fue posible cargar las marcas. <button className="btn" onClick={() => query.refetch()}>Reintentar</button></p>}
        {query.data && !brand && <BrandOverview brands={brands} />}
        {query.data && brand && <div className="cr-layout">
          <aside className="card cr-sidebar" aria-label="Marcas">
            <div className="cr-filters">
              <button type="button" className="btn btn-ghost cr-back" onClick={() => selectBrand()}>← Resumen de marcas</button>
              <h2>Marcas <span className="cr-pill">{filteredBrands.length}</span></h2>
              <input type="search" aria-label="Buscar marca" placeholder="Buscar marca o aplicación" value={search} onChange={e => setSearch(e.target.value)} />
              <select aria-label="Funciones activas" value={enabledFilter} onChange={e => setEnabledFilter(e.target.value)}>
                <option value="all">Todas las marcas</option><option value="alerts">Alertas activas</option>
                <option value="closure">Cierre automático activo</option><option value="both">Alertas y cierre activos</option>
              </select>
            </div>
            <div className="cr-brands">
              {filteredBrands.map(b => <button type="button" key={b.id} className="cr-brand" aria-pressed={b.id === selected} onClick={() => selectBrand(b.id)}>
                <strong>{b.brandName}</strong><small>{b.application?.appName ?? 'Sin aplicación'} · {b.country}</small>
                <span className="cr-flags">
                  <span className={b.crAlertsEnabled ? 'on' : ''}>Alertas {b.crAlertsEnabled ? 'sí' : 'no'}</span>
                  <span className={b.crAutoClosureEnabled ? 'on' : ''}>Cierre {b.crAutoClosureEnabled ? 'sí' : 'no'}</span>
                </span>
              </button>)}
              {filteredBrands.length === 0 && <p className="cr-empty">Sin coincidencias</p>}
            </div>
          </aside>
          <BrandConfiguration key={brand.id} brand={brand} dchatConfigured={query.data.dchatConfigured} closureDchatConfigured={query.data.closureDchatConfigured} preventive={query.data.preventive} />
        </div>}
      </div>
    </main>
  </>;
}
