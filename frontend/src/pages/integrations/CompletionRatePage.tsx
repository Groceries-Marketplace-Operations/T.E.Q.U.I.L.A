import BrandChanges from './BrandChanges';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import client from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { hasPermission } from '../../auth/permissions';
import Topbar from '../../components/layout/Topbar';
import StoreCrHistory from './StoreCrHistory';
import { stallActive, stallConfig, validStallConfig, type StallConfig } from './cr-stall';
import { useCrLanguage } from './cr-language';
import './completion-rate.css';

interface Config extends StallConfig {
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

function Toggle({ label, checked, ready, change }: {
  label: string; checked: boolean; ready: boolean; change: (value: boolean) => void;
}) {
  const l = useCrLanguage();
  return <label className="cr-toggle">
    <span>{checked ? l('Activo', 'On', '已启用') : l('Inactivo', 'Off', '已关闭')}</span>
    <input type="checkbox" role="switch" aria-label={label} checked={checked} disabled={!checked && !ready}
      onChange={e => change(e.target.checked)} />
  </label>;
}

function BrandConfiguration({ brand, dchatConfigured, closureDchatConfigured, preventive }: Destinations & { brand: Brand }) {
  const { account } = useAuth();
  const l = useCrLanguage();
  const views = {
    config: l('Configuración', 'Settings', '设置'), alerts: l('Alertas', 'Alerts', '提醒'), closures: l('Cierres', 'Closures', '关店'),
    decisions: l('Evaluaciones', 'Evaluations', '评估'), changes: l('Cambios', 'Changes', '变更'),
  };
  const canEdit = hasPermission(account, 'integrations.completion_rate.configure');
  const [view, setView] = useState<keyof typeof views>('config');
  const [form, setForm] = useState<Config>({
    crAlertsEnabled: brand.crAlertsEnabled, crBaselineCancelRate: brand.crBaselineCancelRate,
    crDeviationPoints: brand.crDeviationPoints, crMinOrders: brand.crMinOrders,
    crAutoClosureEnabled: brand.crAutoClosureEnabled, crAutoClosureThreshold: brand.crAutoClosureThreshold,
    crAutoClosureMinOrders: brand.crAutoClosureMinOrders,
    crAutoClosureConsecutiveCancellations: brand.crAutoClosureConsecutiveCancellations ?? 0,
    ...stallConfig(brand),
  });
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: () => client.patch(`/integrations/completion-rate/${brand.id}`, form),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['completion-rate'] }),
  });
  const error = save.error as { response?: { data?: { message?: string | string[] } } } | null;
  function change(values: Partial<Config>) {
    save.reset();
    const next = { ...form, ...values };
    if (!next.crAutoClosureEnabled) next.crStallClosureEnabled = false;
    // Do not trap the operator behind an invalid input after switching the rule off.
    if (!next.crStallClosureEnabled && !validStallConfig(next)) {
      Object.assign(next, stallConfig(brand), { crStallClosureEnabled: false });
    }
    setForm(next);
  }
  function field(key: Exclude<keyof Config, 'crAlertsEnabled' | 'crAutoClosureEnabled' | 'crStallClosureEnabled'>,
    label: string, min: number, unit?: string, max = unit ? 100 : 1000000) {
    return <label>{label}
      <span className="cr-number">
        <input type="number" required min={min} max={max} step={unit ? 0.01 : 1}
          value={Number.isFinite(form[key]) ? form[key] : ''} onChange={e => change({ [key]: e.target.valueAsNumber })} />
        {unit && <span>{unit}</span>}
      </span>
    </label>;
  }
  const alertThreshold = form.crBaselineCancelRate + form.crDeviationPoints;
  const streak = form.crAutoClosureConsecutiveCancellations;
  const zone = brand.country === 'CO' ? 'Bogotá' : brand.country === 'CR' ? 'Costa Rica' : l('Ciudad de México', 'Mexico City', '墨西哥城');
  const validNumbers = Object.values(form).every(value => !Number.isNaN(value)) && validStallConfig(form);
  const canSave = canEdit && validNumbers && alertThreshold <= 100 && !save.isPending;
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
      <form className="cr-config" onSubmit={event => { event.preventDefault(); if (canSave) save.mutate(); }}>
        {!brand.webhookReady && <p role="alert" className="cr-notice">Para activar estas funciones, asocia la marca a una aplicación con un DiDi Order Webhook activo. <Link to="/applications">Ver aplicaciones</Link> · <Link to={`/brands/${brand.id}`}>Ver marca</Link></p>}
        <fieldset disabled={!canEdit || save.isPending}>
          <section className="cr-rule">
            <div className="cr-rule-heading">
              <div><h3>{l('Alertas por marca', 'Brand alerts', '品牌提醒')}</h3><p>{l('Últimos 15 minutos · Grupo de alertas de D-Chat', 'Last 15 minutes · D-Chat alerts group', '最近 15 分钟 · D-Chat 提醒群')}</p></div>
              <Toggle label={l('Activar alertas por marca', 'Enable brand alerts', '启用品牌提醒')} checked={form.crAlertsEnabled} ready={brand.webhookReady && dchatConfigured}
                change={crAlertsEnabled => change({ crAlertsEnabled })} />
            </div>
            {preventive?.enabled && form.crAlertsEnabled && <p className="cr-preventive">
              <strong>{l('Aviso preventivo', 'Early warning', '预警')}</strong> · {l(
                `Se avisa cuando una tienda tiene al menos ${preventive.minimum} pedidos sin aceptación registrada en Tequila y sin avance durante ${preventive.minutes} minutos o más. Este aviso solo informa. El cierre por pedidos sin avance se configura por separado.`,
                `An alert is sent when a store has at least ${preventive.minimum} orders with no acceptance recorded in Tequila and no progress for ${preventive.minutes} minutes or longer. This warning only informs the team. Stalled-order closures are configured separately.`,
                `同一店铺至少有 ${preventive.minimum} 笔订单在 Tequila 中无接单记录且至少 ${preventive.minutes} 分钟无进展时，系统会发送预警。预警仅供参考，订单停滞关店规则单独设置。`)}
            </p>}
            {!dchatConfigured && <p className="cr-notice">{l('Falta configurar el grupo de alertas de D-Chat.', 'Set up the D-Chat alerts group.', '请配置 D-Chat 提醒群。')}</p>}
            <div className="cr-fields">
              {field('crBaselineCancelRate', l('Cancelación base', 'Baseline cancellation rate', '基准取消率'), 0, '%')}
              {field('crDeviationPoints', l('Desviación en puntos', 'Deviation in points', '偏差百分点'), 0.01, 'pp')}
              {field('crMinOrders', l('Órdenes mínimas', 'Minimum orders', '最低订单数'), 4)}
            </div>
            {alertThreshold > 100 ? <p role="alert" className="cr-notice">{l('La base y la desviación sumadas no pueden superar el 100%.', 'The baseline plus deviation cannot exceed 100%.', '基准值加偏差不得超过 100%。')}</p>
              : validNumbers && <p className="cr-preview">{l('Se alerta con', 'Send an alert at', '提醒条件')} <strong>≥ {Number(alertThreshold.toFixed(2))}%</strong> {l('de cancelaciones en al menos', 'cancellations with at least', '取消率，至少')} <strong>{form.crMinOrders} {l('órdenes', 'orders', '单')}</strong>.</p>}
          </section>
          <section className="cr-rule">
            <div className="cr-rule-heading">
              <div><h3>{l('Cierre automático por tienda', 'Automatic store closure', '店铺自动关店')}</h3><p>{l('Día operativo desde las 04:00', 'Operational day starts at 04:00', '营业日从 04:00 开始')} ({zone}) · {l('Grupo de cierres de D-Chat', 'D-Chat closures group', 'D-Chat 关店群')}</p></div>
              <Toggle label={l('Activar cierre automático por tienda', 'Enable automatic store closure', '启用店铺自动关店')} checked={form.crAutoClosureEnabled} ready={brand.webhookReady && closureDchatConfigured}
                change={crAutoClosureEnabled => change({ crAutoClosureEnabled })} />
            </div>
            {!closureDchatConfigured && <p className="cr-notice">{l('Falta configurar el grupo de cierres de D-Chat.', 'Set up the D-Chat closures group.', '请配置 D-Chat 关店群。')}</p>}
            <div className="cr-fields">
              {field('crAutoClosureThreshold', l('Umbral de CR', 'CR threshold', '完单率阈值'), 0, '%')}
              {field('crAutoClosureMinOrders', l('Mínimo para CR', 'Minimum orders for CR', '完单率最低订单数'), 1)}
              {field('crAutoClosureConsecutiveCancellations', l('Cancelaciones consecutivas', 'Consecutive cancellations', '连续取消'), 0)}
            </div>
            {validNumbers && <p className="cr-preview">{l('Se cierra con', 'Close at', '关店条件')} <strong>CR &lt; {form.crAutoClosureThreshold}%</strong> {l('y al menos', 'and at least', '且至少')} <strong>{form.crAutoClosureMinOrders} {l('órdenes', 'orders', '单')}</strong>{streak > 0 && l(
              `, o si los últimos ${streak} pedidos son cancelaciones computables, incluso sin alcanzar el mínimo`,
              `, or if the last ${streak} orders are eligible cancellations, even below the minimum`,
              `，或最近 ${streak} 单均为计入统计的取消订单（无最低单量要求）`)}.</p>}
            <p>{l('Se revisan las cancelaciones recientes cada minuto y el acumulado cada 10 minutos. Una cancelación sin clasificar queda fuera del CR y no impide un cierre justificado por otras órdenes.',
              'Recent cancellations are checked every minute and totals every 10 minutes. Unclassified cancellations are excluded from CR and do not prevent a closure justified by other orders.',
              '每分钟检查近期取消，每 10 分钟检查累计数据。未分类的取消订单不计入完单率，也不影响其他订单触发关店。')}</p>
            <p>{l('Usa 0 para desactivar la regla de cancelaciones consecutivas. Auto Open respeta el cierre hasta las próximas 04:00.',
              'Use 0 to disable the consecutive cancellation rule. Auto Open respects closures until the next 04:00.',
              '设为 0 可关闭连续取消规则。Auto Open 在下一个 04:00 前不会自动开店。')} ({zone})</p>
            <section className="cr-stall-rule" aria-labelledby="cr-stall-title">
              <div className="cr-rule-heading">
                <div>
                  <h3 id="cr-stall-title">{l('Cierre por pedidos sin avance', 'Closure for stalled orders', '订单停滞关店')}</h3>
                  <p>{l('Por tienda · Revisión cada minuto · Incluye Shopper', 'Per store · Checked every minute · Includes Shopper', '按店铺 · 每分钟检查 · 包含 Shopper')}</p>
                </div>
                <Toggle label={l('Activar cierre por pedidos sin avance', 'Enable stalled-order closure', '启用订单停滞关店')}
                  checked={form.crStallClosureEnabled} ready={form.crAutoClosureEnabled && brand.webhookReady && closureDchatConfigured}
                  change={crStallClosureEnabled => change({ crStallClosureEnabled })} />
              </div>
              {!form.crAutoClosureEnabled && <p className="cr-stall-help">{l(
                'Activa el cierre automático por tienda para usar esta regla. Si desactivas el cierre automático, también se apaga esta regla.',
                'Turn on automatic store closure to use this rule. Turning off automatic closure also switches this rule off.',
                '请先启用店铺自动关店。关闭自动关店时此规则也会关闭。')}</p>}
              <fieldset disabled={!form.crStallClosureEnabled} className="cr-fields cr-stall-fields">
                {field('crStallMinOrders', l('Pedidos distintos (1–100)', 'Distinct orders (1–100)', '不同订单数（1–100）'), 1, undefined, 100)}
                {field('crStallMinutes', l('Minutos sin avance (5–180)', 'Minutes without progress (5–180)', '停滞分钟数（5–180）'), 5, undefined, 180)}
              </fieldset>
              {!validStallConfig(form) ? <p className="cr-notice" role="alert">{l(
                'Usa números enteros de 1 a 100 pedidos y de 5 a 180 minutos.',
                'Use whole numbers from 1 to 100 orders and 5 to 180 minutes.',
                '订单数须为 1 至 100 的整数，分钟数须为 5 至 180 的整数。')}</p> :
                form.crStallClosureEnabled && <p className="cr-preview" aria-live="polite">{l(
                  `Se solicita el cierre si DiDi confirma que al menos ${form.crStallMinOrders} ${form.crStallMinOrders === 1 ? 'pedido lleva' : 'pedidos distintos de la misma tienda llevan'} más de ${form.crStallMinutes} minutos sin avanzar antes del retiro.`,
                  `A closure is requested if DiDi confirms that at least ${form.crStallMinOrders} distinct ${form.crStallMinOrders === 1 ? 'order has' : 'orders have'} stalled at the same store for more than ${form.crStallMinutes} minutes before pickup.`,
                  `如果 DiDi 确认同一家店铺至少有 ${form.crStallMinOrders} 笔不同订单在取货前均超过 ${form.crStallMinutes} 分钟无进展，系统将申请关店。`)}</p>}
              <details>
                <summary>{l('Cómo se verifica esta regla', 'How this rule is checked', '规则检查方式')}</summary>
                <p>{l('Solo cuentan pedidos del día operativo pendientes de retiro, incluidos los de Shopper. Se excluyen los programados. El tiempo se mide desde el último avance de cada pedido. Los avisos repetidos cuentan una sola vez.',
                  'Only orders from this operational day awaiting pickup qualify, including Shopper orders. Scheduled orders are excluded. Time is measured from each order’s last progress. Repeated events count once per order.',
                  '只检查当前营业日内等待取货的订单（含 Shopper），不含预约订单。从每笔订单最后一次进展开始计时，同一订单的多次通知只计一次。')}</p>
                <p>{l('Durante el monitoreo, de 06:00 a 02:59 del día siguiente (CDMX), Tequila valida el estado con DiDi antes de pedir el cierre. Estos pedidos no cuentan como cancelaciones. La regla funciona incluso sin alerta preventiva y sin pedidos finalizados.',
                  'During monitoring, 06:00 to 02:59 the next day (Mexico City), Tequila checks DiDi before requesting closure. Stalled orders do not count as cancellations. The rule works without a preventive alert or any finalized orders.',
                  '监控时段为墨西哥城时间 06:00 至次日 02:59。Tequila 会先向 DiDi 核实状态，再申请关店。停滞订单不计入取消，即使没有预警或已结束订单也能独立触发关店。')}</p>
                <p>{l(`Auto Open respeta este cierre hasta las próximas 04:00 de ${zone}.`,
                  `Auto Open respects the closure until the next 04:00 in ${zone}.`,
                  `Auto Open 将阻止自动开店，直至 ${zone} 当地时间下一个 04:00。`)}</p>
              </details>
            </section>
          </section>
          <div className="cr-actions">
            {save.isSuccess && <span role="status">{l('Configuración guardada', 'Settings saved', '已保存设置')}</span>}
            {save.isError && <span role="alert">{error?.response?.data?.message ?? 'No fue posible guardar los cambios.'}</span>}
            {canEdit ? <button className="btn btn-primary" type="submit" disabled={!canSave}>{save.isPending ? l('Guardando…', 'Saving…', '正在保存…') : l('Guardar configuración', 'Save settings', '保存设置')}</button> : <span>{l('Solo lectura', 'Read only', '只读')}</span>}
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
    case 'stalled': return stallActive(brand);
    case 'inactive': return !alerts && !closure;
    default: return true;
  }
}

function matchesSearch(brand: Brand, search: string) {
  return `${brand.brandName} ${brand.application?.appName ?? ''}`.toLowerCase().includes(search.trim().toLowerCase());
}

function BrandOverview({ brands }: { brands: Brand[] }) {
  const l = useCrLanguage();
  const stallLabel = l('Pedidos sin avance', 'Stalled orders', '停滞订单');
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
        <option value="stalled">{l('Cierre por pedidos sin avance activo', 'Stalled-order closure enabled', '已启用订单停滞关店')}</option>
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
              <th colSpan={5} scope="colgroup" className="cr-group">Cierre por tienda</th>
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
              <th scope="col">{stallLabel}</th>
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
              <td data-label={stallLabel}>
                {stallActive(b) ? <strong>≥ {stallConfig(b).crStallMinOrders} · &gt; {stallConfig(b).crStallMinutes} min</strong>
                  : l('Desactivado', 'Off', '已关闭')}
              </td>
            </tr>;
          })}</tbody>
        </table>
      </div>
      <p className="cr-overview-note">{l(
        'Las alertas usan el porcentaje de cancelaciones por marca. El cierre se evalúa por tienda según el CR, las cancelaciones consecutivas o los pedidos sin avance. Cada pedido debe superar el tiempo indicado. «pp» significa puntos porcentuales.',
        'Alerts use the cancellation rate per brand. Stores can close for low CR, consecutive cancellations or stalled orders. Each stalled order must exceed the time shown. “pp” means percentage points.',
        '预警基于品牌取消率。店铺可因完单率低、连续取消或订单停滞而关闭。每笔停滞订单都必须超过指定的时长。“pp” 表示百分点。')}</p>
    </>}
  </section>;
}

export default function CompletionRatePage() {
  const l = useCrLanguage();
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
          <h1>{l('Alertas y cierres por CR y pedidos sin avance', 'CR and stalled orders · Alerts and closures', '完单率与订单停滞提醒和关店')}</h1>
          <p>{l('Cancelaciones recientes y pedidos sin avance cada minuto · CR por tienda cada 10 minutos · Alertas por marca cada 15 minutos · 06:00 a 02:59 del día siguiente (CDMX)',
            'Recent cancellations and stalled orders every minute · Store CR every 10 minutes · Brand alerts every 15 minutes · 06:00 to 02:59 the next day (Mexico City)',
            '每分钟检查近期取消与停滞订单 · 每 10 分钟评估店铺完单率 · 每 15 分钟发送品牌提醒 · 墨西哥城时间 06:00 至次日 02:59')}</p>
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
                <option value="stalled">{l('Cierre por pedidos sin avance activo', 'Stalled-order closure enabled', '已启用订单停滞关店')}</option>
              </select>
            </div>
            <div className="cr-brands">
              {filteredBrands.map(b => <button type="button" key={b.id} className="cr-brand" aria-pressed={b.id === selected} onClick={() => selectBrand(b.id)}>
                <strong>{b.brandName}</strong><small>{b.application?.appName ?? 'Sin aplicación'} · {b.country}</small>
                <span className="cr-flags">
                  <span className={b.crAlertsEnabled ? 'on' : ''}>Alertas {b.crAlertsEnabled ? 'sí' : 'no'}</span>
                  <span className={b.crAutoClosureEnabled ? 'on' : ''}>Cierre {b.crAutoClosureEnabled ? 'sí' : 'no'}</span>
                  {stallActive(b) && <span className="on">{l('Sin avance', 'Stalled', '订单停滞')} ≥ {stallConfig(b).crStallMinOrders} · &gt; {stallConfig(b).crStallMinutes} min</span>}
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
