import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Navigate } from 'react-router-dom';
import Topbar from '../../components/layout/Topbar';
import Modal from '../../components/ui/Modal';
import Paginator from '../../components/ui/Paginator';
import StatusBadge from '../../components/ui/StatusBadge';
import { fileIntegrationsApi, sftpApplicationsApi } from '../../api';
import { useAuth } from '../../auth/AuthContext';
import { hasPermission } from '../../auth/permissions';
import type { Paginated, SftpApplication, SftpPurpose, StockLayout } from '../../types';
import { dateTime, formatName } from '../integrations/sftp-dictionary.types';
import type { Entry } from '../integrations/sftp-dictionary.types';
import { countLabel, errorMessage, invalidPromoLinks, PURPOSES, useSftpSearch } from './sftpApplicationHelpers';
import SftpBrandPicker from './SftpBrandPicker';
import './sftp-applications.css';

const PAGE_SIZE = 25;
type Editor = { mode: 'create'; item?: undefined } | { mode: 'brands' | 'connection'; item: SftpApplication };

function LinksInfo({ item }: { item: SftpApplication }) {
  if (usesDefaultStockBrands(item)) return <span>Soriana y City Club<small>Vínculo histórico de Control de stock</small></span>;
  return <>
    {item.brands.length > 0 ?
      <details className="sftp-linked-list">
        <summary>
          {countLabel(item.brands.length, 'marca')} · {countLabel(item.storeCount, 'tienda')}
          <span>{item.brands.slice(0, 2).map(b => b.brandName).join(', ')}{item.brands.length > 2 && ` y ${item.brands.length - 2} más`}</span>
        </summary>
        <ul>{item.brands.map(brand => <li key={brand.id}>
          <strong>{brand.brandName}</strong> · {countLabel(brand.storeCount, 'tienda')}
          <small>{brand.brandId} · {brand.applicationName || 'Sin aplicación API'}</small>
        </li>)}</ul>
      </details> : <span className="text-muted">Sin marcas</span>}
    {item.ambiguousShopCount > 0 && <span className="sftp-conflict">{item.ambiguousShopCount === 1 ? '1 ID de tienda repetido' : `${item.ambiguousShopCount} IDs de tienda repetidos`}</span>}
  </>;
}

function usesDefaultStockBrands(item?: SftpApplication) {
  return item?.stockControlEnabled && !item.brands.length && item.name.trim().toLowerCase() === 'soriana';
}

const defaultLayout: StockLayout = { shopColumn: 1, upcColumn: 2, stockColumn: 6, columnCount: 6, delimiter: '|' };
const layoutFields = [
  ['columnCount', 'Total de columnas'], ['shopColumn', 'Columna de tienda'],
  ['upcColumn', 'Columna de UPC'], ['stockColumn', 'Columna de stock'],
] as const;
const delimiters = [['|', 'Barra vertical (|)'], [';', 'Punto y coma (;)'], [',', 'Coma (,)'], ['\t', 'Tabulador']];

function StockLayoutSummary({ layout }: { layout: StockLayout }) {
  const separator = delimiters.find(([value]) => value === layout.delimiter)?.[1] ?? layout.delimiter;
  return <span>{layout.columnCount} columnas · {separator} · Tienda en {layout.shopColumn} · UPC en {layout.upcColumn} · Stock en {layout.stockColumn}</span>;
}

function layoutError({ columnCount, shopColumn, upcColumn, stockColumn }: StockLayout) {
  if (!Number.isInteger(columnCount) || columnCount < 3 || columnCount > 100) return 'El archivo debe tener entre 3 y 100 columnas.';
  const positions = [shopColumn, upcColumn, stockColumn];
  if (positions.some(n => !Number.isInteger(n) || n < 1 || n > columnCount)) {
    return `Indica una posición entre 1 y ${columnCount} para cada columna.`;
  }
  if (new Set(positions).size !== positions.length) return 'Tienda, UPC y stock deben usar columnas distintas.';
  return '';
}

function StockDictionaryPreview({ accountId, layout }: { accountId: string; layout: StockLayout }) {
  const [selected, setSelected] = useState(0);
  const query = useQuery<Entry[]>({
    queryKey: ['sftp-dictionary'],
    queryFn: () => fileIntegrationsApi.dictionary().then(r => r.data),
    staleTime: 60_000,
    retry: false,
  });
  if (query.isLoading) return <p role="status">Consultando el Diccionario SFTP…</p>;
  if (query.isError) return <p>El Diccionario SFTP no está disponible. Puedes indicar las columnas manualmente.</p>;
  const snapshot = query.data?.find(entry => entry.id === accountId)?.snapshot;
  const variants = (snapshot?.families ?? []).flatMap(family => family.variants
    .filter(v => v.columns.length && !v.sheet && v.format !== 'didi_promotions')
    .map(v => ({ ...v, pattern: family.pattern })))
    .sort((a, b) => Number(/^preciosdidi/i.test(b.pattern)) - Number(/^preciosdidi/i.test(a.pattern)));
  const observed = variants[selected] ?? variants[0];
  if (!observed) return <p>El Diccionario SFTP aún no tiene una muestra de catálogo de esta cuenta. Puedes guardar el formato y probarlo cuando llegue un CSV.</p>;
  const matches = observed.columns.length === layout.columnCount && observed.delimiter === layout.delimiter;
  const separator = delimiters.find(([value]) => value === observed.delimiter)?.[1] ?? observed.delimiter ?? 'Sin identificar';
  return <details style={{ margin: '10px 0' }}>
    <summary style={{ cursor: 'pointer' }}>
      <strong>Referencia del Diccionario SFTP</strong> · {dateTime(snapshot?.checkedAt ?? null)} · {observed.columns.length} columnas · {separator}
    </summary>
    {variants.length > 1 ? <select className="form-input" aria-label="Muestra del Diccionario SFTP" value={selected}
      onChange={e => setSelected(Number(e.target.value))}>
      {variants.map((v, index) => <option key={index} value={index}>
        {index + 1}. {v.pattern} · {formatName[v.format]} · {v.columns.length} columnas
      </option>)}
    </select> : <p>{observed.pattern} · {formatName[observed.format]}</p>}
    <ol style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 6, padding: 0, listStyle: 'none' }}>
      {observed.columns.map((column, index) => <li key={index} style={{ overflowWrap: 'anywhere' }}>
        <strong>{index + 1}.</strong> {column.name || column.types.join(' / ') || 'Sin encabezado'}
      </li>)}
    </ol>
    {!matches && <p className="sftp-editor-warning">El separador o la cantidad de columnas difiere de esta muestra. Revisa el CSV actual.</p>}
    <p>La muestra sirve de referencia. Seleccionarla no cambia las columnas ni sustituye la prueba.</p>
  </details>;
}

function SftpEditor({ editor, onClose, onSaved }: { editor: Editor; onClose: () => void; onSaved: (item: SftpApplication) => void }) {
  const { item, mode } = editor;
  const { account } = useAuth();
  const qc = useQueryClient();
  const [purpose, setPurpose] = useState<SftpPurpose>(item?.purpose ?? 'catalog');
  const [brands, setBrands] = useState(item?.brands ?? []);
  const [showStock, setShowStock] = useState(item?.stockControlEnabled ?? false);
  const stockControlEnabled = purpose === 'catalog' && showStock;
  const initialLayout = item?.stockLayout ?? defaultLayout;
  const [layout, setLayout] = useState(initialLayout);
  const showLayout = mode !== 'connection' && stockControlEnabled;
  const editingLayout = showLayout && account?.roles.includes('super_admin') === true;
  const changedLayout = editingLayout && (initialLayout.delimiter !== layout.delimiter ||
    layoutFields.some(([key]) => initialLayout[key] !== layout[key]));
  const invalidLayout = editingLayout && layoutError(layout);
  const [form, setForm] = useState({
    name: item?.name ?? '', host: item?.host ?? '', port: item?.port ?? 22, username: item?.username ?? '',
    password: '', rootPath: item?.rootPath ?? '', active: item?.active ?? true,
  });
  const invalidLinks = mode !== 'connection' && invalidPromoLinks(purpose, brands);
  const legacyStock = !brands.length && usesDefaultStockBrands(item);
  const invalidStock = mode !== 'connection' && stockControlEnabled &&
    (!form.active || (!legacyStock && (!brands.length || brands.some(brand => brand.country !== 'MX'))));
  const validConnection = form.name.trim().length >= 2 && form.host.trim() && form.username.trim() &&
    (item || form.password) && Number.isInteger(form.port) && form.port >= 1 && form.port <= 65535;
  const brandIds = brands.map(b => b.id);
  const unchanged = mode === 'brands' && item.purpose === purpose &&
    item.stockControlEnabled === stockControlEnabled && !changedLayout &&
    item.brands.length === brandIds.length && item.brands.every(b => brandIds.includes(b.id));
  const save = useMutation({
    mutationFn: async (): Promise<SftpApplication> => {
      const links = { purpose, brandIds, stockControlEnabled, ...(editingLayout && { stockLayout: layout }) };
      if (mode === 'create') return (await sftpApplicationsApi.create({ ...form, ...links })).data;
      const patch = mode === 'brands' ? links : { ...form, password: form.password || undefined };
      return (await sftpApplicationsApi.update(item.id, { ...patch, expectedUpdatedAt: item.updatedAt })).data;
    },
    onSuccess: onSaved,
    onError: () => { void qc.invalidateQueries({ queryKey: ['sftp-applications', 'admin'] }); },
  });
  const title = mode === 'create' ? 'Nueva aplicación SFTP' : mode === 'brands' ?
    `Configurar marcas${purpose === 'catalog' ? ' y stock' : ''} · ${item.name}` : `Editar conexión · ${item.name}`;
  const close = () => { if (!save.isPending) onClose(); };

  return <Modal title={title} size={mode === 'connection' ? 'default' : 'wide'} className="sftp-editor" onClose={close}
    footer={<>
      <button className="btn btn-ghost" disabled={save.isPending} onClick={close}>Cancelar</button>
      <button className="btn btn-primary" disabled={save.isPending || invalidLinks || invalidStock || !!invalidLayout || unchanged || (mode !== 'brands' && !validConnection)}
        onClick={() => save.mutate()}>{save.isPending ? 'Guardando…' : mode === 'brands' ? 'Guardar cambios' : 'Guardar'}</button>
    </>}>
    <div className="sftp-editor-body">
      <fieldset className="sftp-editor-fields" disabled={save.isPending}>
        {mode !== 'brands' && <>
          <div className="form-row">
            <label className="form-group"><span className="form-label">Nombre *</span>
              <input className="form-input" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} /></label>
            <label className="form-group"><span className="form-label">Host *</span>
              <input className="form-input" placeholder="sftp.example.com" value={form.host} onChange={e => setForm({ ...form, host: e.target.value })} /></label>
          </div>
          <div className="form-row">
            <label className="form-group"><span className="form-label">Puerto *</span>
              <input className="form-input" type="number" min={1} max={65535} value={form.port} onChange={e => setForm({ ...form, port: Number(e.target.value) })} /></label>
            <label className="form-group"><span className="form-label">Usuario *</span>
              <input className="form-input" value={form.username} onChange={e => setForm({ ...form, username: e.target.value })} /></label>
          </div>
          <div className="form-row">
            <label className="form-group"><span className="form-label">Contraseña {!item && '*'}</span>
              <input className="form-input" type="password" autoComplete="new-password" value={form.password} onChange={e => setForm({ ...form, password: e.target.value })} />
              {item && <span className="form-hint">Déjala vacía para conservarla.</span>}</label>
            <label className="form-group"><span className="form-label">Ruta raíz</span>
              <input className="form-input" placeholder="/upload" value={form.rootPath} onChange={e => setForm({ ...form, rootPath: e.target.value })} /></label>
          </div>
          <label className="form-check"><input type="checkbox" checked={form.active} onChange={e => setForm({ ...form, active: e.target.checked })} /> Cuenta activa</label>
        </>}
        {mode !== 'connection' && <SftpBrandPicker purpose={purpose} onPurpose={setPurpose} brands={brands} onBrands={setBrands} />}
        {mode !== 'connection' && purpose === 'catalog' && <div className="sftp-association-note">
          <label className="form-check">
            <input type="checkbox" checked={showStock} aria-describedby="stock-format-hint" onChange={e => setShowStock(e.target.checked)} />
            <strong>Mostrar en Control de stock</strong>
          </label>
          <div id="stock-format-hint">
            {legacyStock ? 'Se conservan Soriana y City Club. ' : 'Vincula una o más marcas de México. '}
            Esta opción permite configurar reglas. Guardar no modifica archivos.
          </div>
          {showLayout && <fieldset className="sftp-editor-fields" style={{ marginTop: 14 }}>
            <legend><strong>Formato del CSV de precios y stock</strong></legend>
            <p>Cuenta desde la columna 1. La tienda se identifica por su App Shop ID. El formato inicial es el de Soriana, por ejemplo <code>preciosdidi_suc_1101_20261220_1.csv</code>.</p>
            {editingLayout ? <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(142px, 1fr))', gap: 10, marginTop: 10 }}>
              <label className="form-group"><span className="form-label">Separador</span>
                <select className="form-input" value={layout.delimiter} onChange={e => setLayout({ ...layout, delimiter: e.target.value })}>
                  {delimiters.map(([value, label]) => <option value={value} key={value}>{label}</option>)}
                </select>
              </label>
              {layoutFields.map(([key, label]) => <label className="form-group" key={key}>
                <span className="form-label">{label}</span>
                <input className="form-input" type="number" step={1} min={key === 'columnCount' ? 3 : 1}
                  max={key === 'columnCount' ? 100 : layout.columnCount} value={layout[key] || ''}
                  onChange={e => setLayout({ ...layout, [key]: Number(e.target.value) })} />
              </label>)}
            </div> : <p><StockLayoutSummary layout={initialLayout} /><br />Solo un superadministrador puede cambiar el separador y las columnas.</p>}
            {invalidLayout && <p className="sftp-editor-warning" role="alert">{invalidLayout}</p>}
            {item && hasPermission(account, 'integrations.sftp_processing') &&
              <StockDictionaryPreview accountId={item.id} layout={editingLayout ? layout : initialLayout} />}
            {item?.stockLayoutVerifiedAt && unchanged
              ? <p>Formato probado el {dateTime(item.stockLayoutVerifiedAt)}.{editingLayout && ' Pausa el procesamiento antes de cambiar las columnas.'}</p>
              : <p>Después de guardar, prueba un CSV en <strong>Control de stock</strong> antes de activar el procesamiento.</p>}
          </fieldset>}
        </div>}
      </fieldset>
    </div>
    {invalidStock && <p className="sftp-editor-warning" role="alert">{!form.active
      ? 'Activa la cuenta SFTP antes de habilitar Control de stock.'
      : 'Para usar Control de stock, selecciona al menos una marca y asegúrate de que todas sean de México.'}</p>}
    {invalidLinks && <p className="sftp-editor-warning" role="alert">Las marcas de promociones deben tener la misma aplicación API activa. Revisa las aplicaciones de las marcas elegidas.</p>}
    {mode === 'brands' && item.brands.length > 0 && !brands.length &&
      <p className="sftp-editor-warning" role="status">Al guardar, esta cuenta se quedará sin marcas vinculadas.</p>}
    {save.isError && <p className="error-banner" role="alert">{errorMessage(save.error, 'No se pudo guardar la aplicación SFTP.')}</p>}
  </Modal>;
}

export default function SftpApplicationsPage() {
  const { account } = useAuth();
  const qc = useQueryClient();
  const canView = account?.roles.some(role => role === 'admin' || role === 'super_admin') && hasPermission(account, 'sftp_applications.manage');
  const canEdit = hasPermission(account, 'sftp_applications.update');
  const canTest = hasPermission(account, 'sftp_applications.test');
  const [editor, setEditor] = useState<Editor | null>(null);
  const [purpose, setPurpose] = useState<SftpPurpose | ''>('');
  const [saved, setSaved] = useState<SftpApplication | null>(null);
  const { input, search, changeInput, page, setPage, waiting } = useSftpSearch(new URLSearchParams(window.location.search).get('q') ?? '');
  const { data, isLoading, isError, refetch } = useQuery<Paginated<SftpApplication>>({
    queryKey: ['sftp-applications', 'admin', page, search, purpose],
    queryFn: () => sftpApplicationsApi.list({ page, limit: PAGE_SIZE, q: search || undefined, purpose: purpose || undefined }).then(r => r.data),
    enabled: !!canView && !waiting,
  });
  const refresh = () => Promise.all(['sftp-applications', 'stock-sources', 'stock-shops', 'stock-engine', 'sftp-dictionary']
    .map(key => qc.invalidateQueries({ queryKey: [key] })));
  const remove = useMutation({
    mutationFn: (id: string) => sftpApplicationsApi.delete(id),
    onSuccess: () => {
      setSaved(null);
      if (page > 1 && data?.data.length === 1) setPage(page - 1);
      void refresh();
    },
  });
  const testConnection = useMutation({
    mutationFn: (id: string) => sftpApplicationsApi.test(id),
    onSuccess: ({ data: result }) => window.alert(`Conexión correcta. Se encontraron ${countLabel(result.files, 'archivo')} en ${result.rootPath} en ${result.durationMs} ms.`),
    onError: (err: unknown) => window.alert(errorMessage(err, 'La conexión falló. Revisa host, puerto, usuario, contraseña y ruta.')),
  });

  if (!canView) return <Navigate to="/" replace />;

  const open = (value: Editor) => { setSaved(null); remove.reset(); setEditor(value); };
  const onSaved = (result: SftpApplication) => {
    setSaved(result);
    setEditor(null);
    void refresh();
  };

  return <>
    <Topbar breadcrumb={[{ label: 'Aplicaciones SFTP' }]} />
    <main className="main-content sftp-applications">
      <div className="page-header">
        <div className="page-header-info">
          <h1>Aplicaciones SFTP</h1>
          <p>Una marca puede usar una cuenta para catálogo, otra para promociones y conservar su aplicación API.</p>
        </div>
        {canEdit && <button className="btn btn-primary" onClick={() => open({ mode: 'create' })}>+ Nueva aplicación SFTP</button>}
      </div>

      {saved && <div role="status" className={saved.ambiguousShopCount ? 'sftp-notice has-warning' : 'sftp-notice'}>
        <span><strong>{saved.name}</strong> · Cambios guardados. {usesDefaultStockBrands(saved) ? 'Soriana y City Club' :
          `${countLabel(saved.brands.length, 'marca')} · ${countLabel(saved.storeCount, 'tienda')}`}.
          {saved.stockControlEnabled && !saved.stockLayoutVerifiedAt && ' Prueba un CSV en Control de stock antes de activar el procesamiento.'}
          {saved.ambiguousShopCount > 0 && ' Hay códigos de tienda repetidos. Revisa los app_shop_id antes de procesar archivos.'}</span>
        <button type="button" aria-label="Cerrar aviso" onClick={() => setSaved(null)}>×</button>
      </div>}
      {remove.isError && <div className="error-banner" role="alert">{errorMessage(remove.error, 'No se pudo eliminar la cuenta.')}</div>}
      <div className="table-wrap">
        <div className="sftp-account-search">
          <input className="form-input" type="search" placeholder="Buscar cuenta, marca, Brand ID, host o usuario"
            aria-label="Buscar cuenta, marca, Brand ID, host o usuario" value={input} onChange={e => changeInput(e.target.value)} />
          <div role="group" aria-label="Uso de la cuenta">
            {[{ value: '' as const, label: 'Todas' }, ...PURPOSES].map(option =>
              <button key={option.value} type="button" aria-pressed={option.value === purpose}
                onClick={() => { setPurpose(option.value); setPage(1); }}>{option.label}</button>)}
          </div>
          {data && !waiting && <span>{countLabel(data.total, 'cuenta')}</span>}
        </div>
        <div className="sftp-account-scroll">
          <table aria-label="Cuentas SFTP y marcas vinculadas">
            <thead><tr>
              <th>Cuenta SFTP</th><th>Marcas vinculadas</th><th>Conexión</th><th>Último cambio de marcas o formato</th>
              {(canEdit || canTest) && <th>Acciones</th>}
            </tr></thead>
            <tbody>
              {isLoading || waiting ? <tr><td colSpan={5}>Buscando cuentas…</td></tr> :
                isError ? <tr><td colSpan={5} role="alert">No se pudieron cargar las cuentas. <button type="button" className="sftp-text-button" onClick={() => void refetch()}>Reintentar</button></td></tr> :
                !data?.data.length ? <tr><td colSpan={5}><div className="empty-state"><p>No hay cuentas que coincidan.</p></div></td></tr> :
                data.data.map(item => <tr key={item.id}>
                  <td>
                    <strong>{item.name}</strong>
                    <div className="sftp-account-tags">
                      <span className={item.purpose}>{PURPOSES.find(option => option.value === item.purpose)?.label}
                        {item.stockControlEnabled && ' · Control de stock'}</span>
                      <StatusBadge status={item.active ? 'active' : 'inactive'} />
                    </div>
                    {item.stockControlEnabled && <small>{item.stockLayoutVerifiedAt
                      ? `CSV validado el ${dateTime(item.stockLayoutVerifiedAt)}` : 'Prueba de CSV pendiente'}</small>}
                    {item.stockControlEnabled && !canEdit && <small><StockLayoutSummary layout={item.stockLayout ?? defaultLayout} /></small>}
                  </td>
                  <td><LinksInfo item={item} /></td>
                  <td>
                    <code>{item.host}:{item.port}</code>
                    <small>{item.username} · {item.rootPath || '/upload'}</small>
                  </td>
                  <td>
                    {item.linksUpdatedAt ? <>
                      <time dateTime={item.linksUpdatedAt}>{new Date(item.linksUpdatedAt).toLocaleString('es-MX', { dateStyle: 'medium', timeStyle: 'short' })}</time>
                      <small>{item.updatedByName ?? 'Sin responsable registrado'}</small>
                    </> : <span className="text-muted">Sin registro</span>}
                  </td>
                  {(canEdit || canTest) && <td><div className="sftp-account-actions">
                    {canEdit && <button className="btn btn-ghost btn-sm" onClick={() => open({ mode: 'brands', item })}>
                      {item.purpose === 'catalog' ? 'Configurar marcas y stock' : 'Configurar marcas'}</button>}
                    <div>
                      {canEdit && <button className="sftp-text-button" onClick={() => open({ mode: 'connection', item })}>Editar conexión</button>}
                      {canTest && <button className="sftp-text-button" disabled={testConnection.isPending}
                        onClick={() => testConnection.mutate(item.id)}>{testConnection.isPending && testConnection.variables === item.id ? 'Probando…' : 'Probar conexión'}</button>}
                      {canEdit && <button className="sftp-text-button is-danger" disabled={remove.isPending} onClick={() => {
                        if (window.confirm(`¿Eliminar la cuenta SFTP ${item.name}?`)) remove.mutate(item.id);
                      }}>Eliminar</button>}
                    </div>
                  </div></td>}
                </tr>)}
            </tbody>
          </table>
        </div>
        {!waiting && data && <Paginator page={page} total={data.total} limit={PAGE_SIZE} onChange={setPage} />}
      </div>
    </main>
    {canEdit && editor && <SftpEditor editor={editor} onClose={() => setEditor(null)} onSaved={onSaved} />}
  </>;
}
