import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import Topbar from '../../components/layout/Topbar';
import { fileIntegrationsApi, type StockLayoutPreview, type StockSource } from '../../api';
import { useAuth } from '../../auth/AuthContext';
import { hasAnyPermission, hasPermission } from '../../auth/permissions';
import './stock-dictionary.css';

type Condition = { operator: 'eq' | 'gt' | 'gte' | 'lte' | 'any'; value: number; setTo: number;
  action?: 'set' | 'subtract' | 'reduce_percent' };
type Person = { id: string; name: string; email: string };
type Shop = { id: string; shopId: string; appShopId: string; name?: string; city?: string; brand: { brandName: string } };
type ItemRule = { id: string; appShopId: string; appShopIds: string[]; upcs: string[]; targetCount: number;
  conditions: Condition[]; active: boolean;
  responsibleId?: string | null; responsible?: Person | null; updatedBy?: { name: string } | null;
  createdAt: string; updatedAt: string };
type Catalog = { data: ItemRule[]; total: number; totalProducts: number; page: number; limit: number };
type Engine = { id?: string | null; enabled: boolean; canEnable: boolean; lastRunAt?: string | null;
  nextRunAt?: string | null; intervalMinutes: number; runTimes: string[]; timezone: string };
type Preview = { rowsRead: number; rowsTargeted: number; rowsChanged: number; rowsExcluded?: number; missingTargetCount: number;
  samples: Array<{ line: number; appShopId: string; upc: string; before: string; after: string }> };
type RuleCheck = { valid: boolean; shopCount: number; upcCount: number; targetCount: number;
  conflictCount: number; conflicts: Array<{ appShopId: string; upc: string; groupId: string }>;
  warningCount?: number; warnings?: Array<{ appShopId: string; upc: string; groupId: string;
    relation: 'specific_exclusion' | 'all_rule'; responsibleName?: string | null }> };

function errorMessage(error: unknown) {
  const response = error as { response?: { data?: { message?: string | string[] } }; message?: string };
  const detail = response?.response?.data?.message;
  return Array.isArray(detail) ? detail.join(', ') : detail || response?.message || 'No se pudo completar la operación.';
}
function stamp(value?: string | null) { return value ? new Date(value).toLocaleString('es-MX') : 'Sin registro'; }
function mexicoStamp(value?: string | null) {
  return value ? new Date(value).toLocaleString('es-MX', { timeZone: 'America/Mexico_City',
    dateStyle: 'medium', timeStyle: 'short' }) : 'Se calculará al activar';
}
function normalizeUpc(value: string) {
  const trimmed = value.trim();
  return /^\d+\.0+$/.test(trimmed) ? trimmed.replace(/\.0+$/, '') : trimmed;
}
function appIdKey(value: string) {
  return value.trim().replace(/^0+(?=\d)/, '');
}

function StockRuleIllustration() {
  return <section className="card stock-panel stock-illustration" aria-label="Ejemplo ficticio de regla">
    <span className="stock-kicker">EJEMPLO FICTICIO</span><h2>Una regla para dos tiendas</h2>
    <p>Tiendas 11 y 12 · UPC 750000000001 y 750000000002 · si el stock es igual a 2, poner 0.</p>
    <div className="stock-illustration-math">2 tiendas × 2 UPC = <strong>4 pares cubiertos</strong></div>
    <div className="stock-table-wrap"><table><thead><tr><th>Tienda</th><th>UPC</th><th>Stock recibido</th><th>Resultado</th></tr></thead><tbody>
      <tr><td>11</td><td>750000000001</td><td>2</td><td><strong>0</strong></td></tr>
      <tr><td>12</td><td>750000000001</td><td>5</td><td>5, sin cambio</td></tr>
      <tr><td>12</td><td>750000000002</td><td>2</td><td><strong>0</strong></td></tr>
    </tbody></table></div><small>Los datos de este ejemplo no se guardan ni se envían.</small>
  </section>;
}

function StockPriorityGuide() {
  return <aside className="stock-priority-guide" aria-label="Cómo se elige la condición de stock">
    <div className="stock-priority-guide-head"><strong>¿Cuál condición se aplica?</strong><span>El orden de las tarjetas no cambia la prioridad.</span></div>
    <ol>
      <li><strong>Igual a</strong><span>Primero se busca una coincidencia exacta.</span></li>
      <li><strong>Comparaciones por límite</strong><span>«Mayor» y «mayor o igual» van del límite más alto al más bajo; «menor o igual», del más bajo al más alto.</span></li>
      <li><strong>Cualquier stock</strong><span>Se usa solo si ninguna de las anteriores coincide.</span></li>
    </ol>
    <p>Solo se ejecuta la primera condición que coincida con el stock de origen. Las acciones no se suman ni se aplican una después de otra. Si un límite superior y uno inferior se cruzan, se debe corregir la regla antes de guardarla.</p>
    <div className="stock-priority-example"><strong>Ejemplo con stock de origen 9</strong>
      <span>Si hay «mayor que 8 → poner 6», «mayor que 3 → poner 0» y «cualquier stock → reducir 20%», el resultado es <b>6</b>. Las otras dos condiciones ya no se ejecutan.</span>
    </div>
  </aside>;
}

function conditionRank(item: Condition) {
  return item.operator === 'eq' ? 0
    : item.operator === 'gt' || item.operator === 'gte' ? 1 : item.operator === 'lte' ? 2 : 3;
}
function orderedConditions(conditions: Condition[]) {
  return [...conditions].sort((left, right) => conditionRank(left) - conditionRank(right)
    || (conditionRank(left) === 1 ? right.value - left.value
      || (left.operator === right.operator ? 0 : left.operator === 'gt' ? -1 : 1)
      : conditionRank(left) === 2 ? left.value - right.value : right.value - left.value));
}
function conditionMatches(item: Condition, stock: number) {
  switch (item.operator) {
    case 'eq': return stock === item.value;
    case 'gt': return stock > item.value;
    case 'gte': return stock >= item.value;
    case 'lte': return stock <= item.value;
    case 'any': return true;
  }
}
function overlappingBounds(conditions: Condition[]): [Condition, Condition] | null {
  for (const lower of conditions.filter(item => item.operator === 'gt' || item.operator === 'gte')) {
    const upper = conditions.find(item => item.operator === 'lte'
      && (lower.value < item.value || (lower.value === item.value && lower.operator === 'gte')));
    if (upper) return [lower, upper];
  }
  return null;
}
function exampleStockFor(item: Condition) {
  return item.operator === 'any' ? 10 : item.value + (item.operator === 'gt' ? 1 : 0);
}
function simulateStock(conditions: Condition[], stock: number) {
  const matched = orderedConditions(conditions).find(item => conditionMatches(item, stock));
  const after = !matched ? stock : matched.action === 'subtract' ? Math.max(0, stock - matched.setTo)
    : matched.action === 'reduce_percent' ? Math.floor(Math.max(0, stock * (100 - matched.setTo) / 100))
      : matched.setTo;
  return { after, matched };
}

function conditionTrigger(item: Condition) {
  return item.operator === 'any' ? 'cualquier stock'
    : item.operator === 'eq' ? `stock igual a ${item.value}`
      : item.operator === 'gt' ? `stock mayor que ${item.value}`
        : item.operator === 'gte' ? `stock mayor o igual que ${item.value}`
          : `stock menor o igual que ${item.value}`;
}
function conditionAction(item: Condition) {
  return item.action === 'subtract' ? `restar ${item.setTo}`
    : item.action === 'reduce_percent' ? `reducir ${item.setTo}%` : `poner ${item.setTo}`;
}

function StockRuleSimulator({ appShopIds, upcs, conditions, active, ready, shopsByAppId }: {
  appShopIds: string[]; upcs: string[]; conditions: Condition[]; active: boolean; ready: boolean;
  shopsByAppId: Map<string, Shop>;
}) {
  const [shopSelection, setShopSelection] = useState('');
  const [upcSelection, setUpcSelection] = useState('');
  const [manualStock, setManualStock] = useState<string | null>(null);
  const selectedShop = appShopIds.includes(shopSelection) ? shopSelection : appShopIds[0];
  const selectedUpc = upcs.includes(upcSelection) ? upcSelection : upcs[0];
  const allUpcs = upcs.length === 1 && upcs[0] === '*';
  const firstCondition = conditions.find(item => Number.isFinite(item.value) && item.value >= 0);
  const exampleStock = firstCondition ? exampleStockFor(firstCondition) : 2;
  const stockText = manualStock ?? String(exampleStock);
  const stock = Number(stockText);
  const stockValid = stockText.trim() !== '' && Number.isFinite(stock) && stock >= 0;
  const simulation = ready && stockValid ? simulateStock(conditions, stock) : null;
  const instruction = !appShopIds.length ? 'Agrega una tienda para comenzar.'
    : !upcs.length ? 'Agrega al menos un UPC para ver el alcance.'
      : !conditions.length ? 'Añade una condición para calcular el resultado.'
        : 'Corrige los datos marcados en la regla para simularla.';

  return <section className="card stock-panel stock-simulator" aria-label="Simulador de la regla actual">
    <span className="stock-kicker">SIMULACIÓN EN VIVO</span><h2>Así funcionaría tu regla</h2>
    <p>Este ejemplo cambia al agregar tiendas, UPC o condiciones. Usa un stock de prueba; no consulta ni modifica archivos.</p>
    <div className="stock-simulator-progress">
      <span className={appShopIds.length ? 'ready' : ''}>{appShopIds.length} tiendas</span>
      <span className={upcs.length ? 'ready' : ''}>{allUpcs ? 'Todos los UPC' : upcs.length + ' UPC'}</span>
      <span className={conditions.length ? 'ready' : ''}>{conditions.length} condiciones</span>
    </div>
    {appShopIds.length > 0 && upcs.length > 0 && <div className="stock-illustration-math">
      {allUpcs ? <strong>Todos los UPC de {appShopIds.length} tienda(s)</strong>
        : <>{appShopIds.length} tiendas × {upcs.length} UPC = <strong>{appShopIds.length * upcs.length} pares cubiertos</strong></>}
    </div>}
    {!ready ? <div className="stock-simulator-wait">{instruction}</div> : <>
      <div className="stock-simulator-controls">
        <label>Tienda de ejemplo<select value={selectedShop} onChange={event => setShopSelection(event.target.value)}>
          {appShopIds.map(id => <option key={id} value={id}>{shopsByAppId.get(id)?.name ?? `Tienda ${id}`} · {id}</option>)}
        </select></label>
        <label>UPC de ejemplo<select value={selectedUpc} onChange={event => setUpcSelection(event.target.value)}>
          {upcs.map(upc => <option key={upc} value={upc}>{upc === '*' ? 'Cualquier UPC' : upc}</option>)}
        </select></label>
        <label>Stock que llega<input type="number" min="0" step="any" value={stockText}
          onChange={event => setManualStock(event.target.value)} /></label>
      </div>
      <div className="stock-simulator-presets"><span>Probar con:</span>
        {conditions.map((item, index) => <button key={`${item.operator}-${item.value}-${index}`} type="button"
          onClick={() => setManualStock(String(exampleStockFor(item)))}>
          {conditionTrigger(item)}</button>)}
        {manualStock !== null && <button type="button" onClick={() => setManualStock(null)}>Ejemplo inicial</button>}
      </div>
      {!stockValid ? <div className="stock-error">Escribe un stock numérico igual o mayor que cero.</div> : <div className="stock-simulator-result" aria-live="polite">
        <small>Resultado para tienda {selectedShop} · {allUpcs ? 'cualquier UPC' : 'UPC ' + selectedUpc}</small>
        <div><span>{stockText}</span><span aria-hidden="true">→</span><strong>{simulation?.after}</strong></div>
        <p>{simulation?.matched ? `Se aplica: ${conditionTrigger(simulation.matched)}; ${conditionAction(simulation.matched)}.`
          : 'Ninguna condición coincide; el stock queda igual.'}</p>
      </div>}
    </>}
    <small className="stock-simulator-footnote">{active ? 'Simulación ilustrativa, sin escrituras.' : 'La regla está en pausa; el resultado solo se aplicaría al activarla.'} La validación de cruces y la prueba con CSV siguen disponibles antes de guardar.</small>
  </section>;
}

function sourceText(value: string) {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

function StockSourcePicker({ sources, value, onSelect, disabled }: {
  sources: StockSource[]; value: string; onSelect: (id: string) => void; disabled?: boolean;
}) {
  const [search, setSearch] = useState('');
  const term = sourceText(search);
  const matches = sources.filter(source => sourceText(source.name).includes(term)
    || source.brands.some(brand => sourceText(brand.brandName).includes(term)));
  const selected = sources.find(source => source.id === value);
  return <section className="stock-sources card" aria-label="Origen de los archivos de stock">
    <div className="stock-sources-heading">
      <h2>Cuenta SFTP</h2>
      <input type="search" aria-label="Buscar cuenta SFTP o marca" placeholder="Buscar por cuenta o marca…"
        value={search} onChange={event => setSearch(event.target.value)} />
    </div>
    <div className="stock-source-options">
      {matches.map(source => <button key={source.id} type="button" aria-pressed={value === source.id}
        disabled={disabled} onClick={() => onSelect(source.id)}>
        <span className="stock-source-name"><strong>{source.name}</strong>
          <small>{source.shopCount.toLocaleString('es-MX')} {source.shopCount === 1 ? 'tienda' : 'tiendas'}</small>
        </span>
        <span className="stock-source-brands">{source.brands.map(brand => brand.brandName).join(' · ') || 'Sin marcas vinculadas'}</span>
      </button>)}
    </div>
    {!matches.length && <p role="status">No encontramos esa cuenta ni esa marca. Prueba con otro nombre.</p>}
    {selected && !matches.includes(selected) && <p role="status">Sigues en {selected.name}. Selecciona una cuenta para cambiar de origen.</p>}
  </section>;
}

function StockChangeSamples({ samples }: Pick<Preview, 'samples'>) {
  if (!samples.length) return null;
  return <div className="stock-table-wrap"><table aria-label="Ejemplos de cambios de stock">
    <thead><tr><th>Fila</th><th>App Shop ID</th><th>UPC</th><th>Antes</th><th>Después</th></tr></thead>
    <tbody>{samples.map(sample => <tr key={sample.line}>
      <td>{sample.line}</td><td>{sample.appShopId}</td><td>{sample.upc}</td><td>{sample.before}</td><td>{sample.after}</td>
    </tr>)}</tbody>
  </table></div>;
}

function StockLayoutPanel({ source, canConfigure, working, setWorking }: {
  source: StockSource; canConfigure: boolean; working: string; setWorking: (value: string) => void;
}) {
  const { account } = useAuth();
  const qc = useQueryClient();
  const [useLocal, setUseLocal] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [result, setResult] = useState<StockLayoutPreview | null>(null);
  const [error, setError] = useState('');
  const layout = source.stockLayout;
  const verifiedAt = source.stockLayoutVerifiedAt;
  const canManage = account?.roles.includes('super_admin');
  const canReadDictionary = hasPermission(account, 'integrations.sftp_processing');
  function resetSample() {
    setResult(null); setError(''); setFile(null);
  }
  async function verify() {
    if (!canConfigure || working || (useLocal && !file)) return;
    if (useLocal && file && file.size > 12 * 1024 * 1024) {
      setError('El archivo supera el límite de 12 MB. Elige una muestra más pequeña.'); return;
    }
    setWorking('layout'); setError(''); setResult(null);
    try {
      const { data } = await fileIntegrationsApi.stockLayoutPreview(source.id, useLocal && file ? file : undefined);
      setResult(data);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['stock-sources'] }),
        qc.invalidateQueries({ queryKey: ['stock-engine', source.id] }),
        qc.invalidateQueries({ queryKey: ['sftp-applications'] }),
      ]);
    } catch (err) { setError(errorMessage(err)); }
    finally { setWorking(''); }
  }
  if (!layout) return <div className="stock-notice">Aún no se pudo consultar el formato de {source.name}. Vuelve a cargar la página.</div>;
  return <section className="card stock-layout" aria-label="Prueba preliminar del formato de stock">
    <div className="stock-layout-heading">
      <h2>Prueba preliminar · {source.name}</h2>
      <span className={verifiedAt ? 'stock-layout-verified' : 'stock-layout-pending'}>
        {verifiedAt ? `Última validación correcta · ${stamp(verifiedAt)}` : 'Pendiente de validación'}
      </span>
    </div>
    <dl className="stock-layout-fields">
      <div><dt>Tienda · App Shop ID</dt><dd>Columna {layout.shopColumn}</dd></div>
      <div><dt>UPC</dt><dd>Columna {layout.upcColumn}</dd></div>
      <div><dt>Stock</dt><dd>Columna {layout.stockColumn}</dd></div>
      <div><dt>Formato</dt><dd>{layout.columnCount} columnas · {layout.delimiter === '\t' ? 'tabulador' : `separador «${layout.delimiter}»`}</dd></div>
    </dl>
    <div className="stock-layout-help">
      {canManage ? <span>Para cambiar las columnas, ve a <Link to={`/sftp-applications?q=${encodeURIComponent(source.name)}`} target="_blank" rel="noopener">Aplicaciones SFTP</Link> → Configurar marcas y stock.</span>
        : <span>Solo un superadministrador puede cambiar las columnas y el separador.</span>}
      {canReadDictionary && <Link to="/integrations/sftp-dictionary" target="_blank" rel="noopener">Consultar Diccionario SFTP</Link>}
    </div>
    {canConfigure && <>
      <div className="stock-layout-controls">
        <label>Archivo de prueba
          <select value={useLocal ? 'local' : 'sftp'} disabled={Boolean(working)}
            onChange={event => { setUseLocal(event.target.value === 'local'); resetSample(); }}>
            <option value="sftp">Archivo más reciente de hoy en el SFTP</option>
            <option value="local">CSV de mi equipo</option>
          </select>
        </label>
        {useLocal && <label>CSV de una tienda de {source.name} · UTF-8 · máximo 12 MB
          <input type="file" accept=".csv,.txt,text/csv,text/plain" disabled={Boolean(working)}
            onChange={event => { resetSample(); setFile(event.target.files?.[0] ?? null); }} />
        </label>}
        <button type="button" className="btn btn-primary" disabled={Boolean(working) || !source.shopCount || (useLocal && !file)} onClick={verify}>
          {working === 'layout' ? 'Comprobando…' : 'Comprobar columnas'}
        </button>
      </div>
      <p>La prueba identifica tiendas, comprueba las columnas y guarda la fecha de validación si el formato es correcto. Los archivos y el stock quedan intactos.</p>
      <div aria-live="polite">
        {error && <div className="stock-error" role="alert">No se pudo completar la prueba. {error}</div>}
        {result && <div className="stock-layout-result">
          <div className={result.verified ? 'stock-layout-verified' : 'stock-error'}>
            <strong>{result.verified ? 'Prueba correcta. ' : 'Revisa el archivo o las columnas. '}</strong>{result.message}
          </div>
          {result.fileName && <p><strong>{result.fileName}</strong> · {result.rowsRead.toLocaleString('es-MX')} {result.rowsRead === 1 ? 'fila leída' : 'filas leídas'} · {result.matchedShops.toLocaleString('es-MX')} {result.matchedShops === 1 ? 'tienda identificada' : 'tiendas identificadas'} · {result.hasHeader ? 'Con encabezado' : 'Sin encabezado'}</p>}
          {result.samples.length > 0 && <>
            {!result.hasHeader && <p className="stock-layout-pending">El archivo no tiene encabezado. Antes de activar el control, compara la muestra con el archivo original. Comprueba que los UPC sean códigos de producto y que el stock muestre unidades. Revisa que ninguna de esas columnas contenga precios.</p>}
            <div className="stock-table-wrap"><table aria-label="Muestra de las columnas detectadas">
              <thead><tr><th>App Shop ID · {layout.shopColumn}</th><th>UPC · {layout.upcColumn}</th><th>Stock · {layout.stockColumn}</th></tr></thead>
              <tbody>{result.samples.map((row, index) => <tr key={index}><td>{row.appShopId}</td><td>{row.upc}</td><td>{row.stock}</td></tr>)}</tbody>
            </table></div>
          </>}
          {result.verified && <div className="stock-layout-simulation">
            <h3>Simulación de reglas activas · {source.name}</h3>
            {result.simulation ? <>
              <p>Filas que coinciden con las reglas <strong>{result.simulation.rowsTargeted.toLocaleString('es-MX')}</strong> · Filas que cambiarían de stock <strong>{result.simulation.rowsChanged.toLocaleString('es-MX')}</strong></p>
              <StockChangeSamples samples={result.simulation.samples} />
              <p>La simulación no aplica cambios ni inicia el control automático.</p>
            </> : <p>Esta cuenta todavía no tiene reglas activas. Puedes simular las condiciones en el editor antes de guardar una regla.</p>}
          </div>}
        </div>}
        {(error || result?.verified === false) && !useLocal && <div className="stock-layout-help">
          <span>Si el SFTP está vacío o no tiene archivos recientes, usa una muestra de esta cuenta.</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setUseLocal(true); resetSample(); }}>Elegir CSV de mi equipo</button>
        </div>}
        {(error || result?.verified === false) && verifiedAt && <p>La última validación correcta sigue vigente. Revisa esta muestra antes de aplicar cambios.</p>}
      </div>
    </>}
  </section>;
}

export default function StockControlPage() {
  const sources = useQuery({
    queryKey: ['stock-sources'],
    refetchOnWindowFocus: 'always',
    queryFn: () => fileIntegrationsApi.stockSources().then(result => result.data),
  });
  return <><Topbar breadcrumb={[{ label: 'Integrations' }, { label: 'Control de stock' }]} />
    <main className="main-content stock-page">
      <header className="stock-heading"><div><h1>Control de stock</h1>
        <p>Elige la cuenta de tu marca para consultar sus tiendas, reglas y horarios.</p></div></header>
      {sources.isPending ? <p role="status">Cargando cuentas de stock…</p>
        : !sources.data ? <div className="stock-error" role="alert">No se pudieron cargar las cuentas SFTP.
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => sources.refetch()}>Reintentar</button></div>
        : !sources.data.length ? <div className="stock-notice">No hay cuentas disponibles. Un administrador puede habilitar una cuenta de catálogo en Aplicaciones SFTP → Configurar marcas y stock.</div>
        : <StockAccounts sources={sources.data} />}
    </main></>;
}

function StockAccounts({ sources }: { sources: StockSource[] }) {
  const [id, setId] = useState(sources[0].id);
  const source = sources.find(item => item.id === id);
  if (!source) return <>
    <div className="stock-notice">La cuenta anterior ya no está disponible. Selecciona otra para continuar.</div>
    <StockSourcePicker value="" sources={sources} onSelect={setId} />
  </>;
  // Remount the editor, CSV input and simulator together on every account change.
  return <StockWorkspace key={source.id} source={source} sources={sources} onSelect={setId} />;
}

function StockWorkspace({ source, sources, onSelect }: {
  source: StockSource; sources: StockSource[]; onSelect: (id: string) => void;
}) {
  const qc = useQueryClient();
  const { account } = useAuth();
  const canConfigure = hasAnyPermission(account, ['integrations.stock_control.configure', 'integrations.sftp_processing.configure']);
  const sourceId = source.id;
  const layoutVerified = Boolean(source.stockLayout && source.stockLayoutVerifiedAt);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('all');
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [shopIdsText, setShopIdsText] = useState('');
  const [upcsText, setUpcsText] = useState('');
  const [conditions, setConditions] = useState<Condition[]>([]);
  const [active, setActive] = useState(true);
  const [shopSearch, setShopSearch] = useState('');
  const [previewShopId, setPreviewShopId] = useState('');
  const [previewFile, setPreviewFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [working, setWorking] = useState('');
  const [rulesRevision, setRulesRevision] = useState(0);
  const [feedback, setFeedback] = useState('');
  const [check, setCheck] = useState<RuleCheck | null>(null);
  const [checkedKey, setCheckedKey] = useState('');
  const [checkPending, setCheckPending] = useState(false);
  const [checkError, setCheckError] = useState('');
  const [scheduleMode, setScheduleMode] = useState<'interval' | 'times'>('interval');
  const [runTimes, setRunTimes] = useState<string[]>([]);
  const [newRunTime, setNewRunTime] = useState('09:00');
  const [scheduleError, setScheduleError] = useState('');
  const editorRef = useRef<HTMLDivElement>(null);

  const catalog = useQuery<Catalog>({ queryKey: ['stock-items', sourceId, page, search, status],
    queryFn: () => fileIntegrationsApi.stockItems(sourceId, page, search, status).then(result => result.data), refetchInterval: 15000 });
  const selected = useQuery<ItemRule>({ queryKey: ['stock-item', sourceId, selectedId],
    queryFn: () => fileIntegrationsApi.stockItem(sourceId, selectedId!).then(result => result.data), enabled: Boolean(selectedId && !creating) });
  const engine = useQuery<Engine>({ queryKey: ['stock-engine', sourceId],
    queryFn: () => fileIntegrationsApi.stockEngine(sourceId).then(result => result.data), refetchInterval: 15000 });
  const canToggleEngine = canConfigure && Boolean(engine.data?.id)
    && (engine.data?.enabled || (layoutVerified && engine.data?.canEnable));
  const shops = useQuery<Shop[]>({ queryKey: ['stock-shops', sourceId], queryFn: () => fileIntegrationsApi.stockShops(sourceId).then(result => result.data) });
  const rule = creating ? undefined : selected.data;
  const persistedTimesKey = (engine.data?.runTimes ?? []).join('|');

  useEffect(() => {
    if (!engine.data) return;
    const times = engine.data.runTimes ?? [];
    setRunTimes(times); setScheduleMode(times.length ? 'times' : 'interval'); setScheduleError('');
  }, [engine.data?.id, persistedTimesKey]);

  useEffect(() => {
    if (!rule) return;
    setShopIdsText(rule.appShopIds.join('\n')); setUpcsText(rule.upcs.join('\n'));
    setConditions(Array.isArray(rule.conditions) ? rule.conditions : []);
    setActive(rule.active); setPreview(null); setPreviewShopId(''); setPreviewFile(null); setShopSearch(''); setFeedback('');
  }, [rule?.id]);
  useEffect(() => {
    if (creating || selectedId) editorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [creating, selectedId]);

  const shopMatches = useMemo(() => (shops.data ?? []).filter(shop => {
    const term = sourceText(shopSearch);
    return term && sourceText([shop.appShopId, shop.shopId, shop.name, shop.city, shop.brand.brandName].join(' ')).includes(term);
  }).slice(0, 10), [shops.data, shopSearch]);
  const shopsByAppId = useMemo(() => new Map((shops.data ?? []).map(shop => [appIdKey(shop.appShopId), shop])), [shops.data]);
  const shopsByShopId = useMemo(() => new Map((shops.data ?? []).map(shop => [shop.shopId, shop])), [shops.data]);
  const appIdCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const shop of shops.data ?? []) {
      const id = appIdKey(shop.appShopId);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  }, [shops.data]);
  const enteredShopIds = useMemo(() => [...new Set(shopIdsText.split(/[\s,;|\\]+/).map(id => id.trim()).filter(Boolean))], [shopIdsText]);
  const selectedShops = useMemo(() => enteredShopIds.map(input => {
    const byShop = shopsByShopId.get(input);
    const byApp = shopsByAppId.get(appIdKey(input));
    const match = byShop ?? byApp;
    const appShopId = match ? appIdKey(match.appShopId) : '';
    const ambiguous = Boolean(byShop && byApp && byShop.id !== byApp.id) || (appIdCounts.get(appShopId) ?? 0) > 1;
    return { input, appShopId, name: match?.name ?? '', ambiguous };
  }), [enteredShopIds, shopsByShopId, shopsByAppId, appIdCounts]);
  const appShopIds = useMemo(() => [...new Set(selectedShops.map(shop => shop.appShopId).filter(Boolean))], [selectedShops]);
  const invalidShopIds = selectedShops.filter(shop => !/^\d{1,30}$/.test(shop.appShopId) || !/^\d{1,30}$/.test(shop.input));
  const ambiguousShopIds = selectedShops.filter(shop => shop.ambiguous);
  const duplicateShops = appShopIds.length !== selectedShops.filter(shop => shop.appShopId).length;
  const pastedUpcs = useMemo(() => upcsText.split(/[\s,;|]+/).map(normalizeUpc).filter(Boolean), [upcsText]);
  const upcs = useMemo(() => [...new Set(pastedUpcs)], [pastedUpcs]);
  const allUpcs = upcs.length === 1 && upcs[0] === '*';
  const invalidUpcs = upcs.filter(value => !/^[^\s|,;]{1,120}$/.test(value));
  const duplicateUpcs = pastedUpcs.length - upcs.length;
  const conditionText = (items: Condition[]) => orderedConditions(items).map(item =>
    `${conditionTrigger(item)} → ${conditionAction(item)}`).join(' · ');
  const ambiguousBounds = overlappingBounds(conditions);
  const validConditions = conditions.length > 0 && conditions.length <= 10
    && conditions.every(item => {
      const action = item.action ?? 'set';
      const triggerValid = item.operator === 'any' ? item.value === 0
        : (item.operator === 'eq' || item.operator === 'gt' || item.operator === 'gte' || item.operator === 'lte') && Number.isInteger(item.value)
          && item.value >= 0 && item.value <= 1000000;
      const resultValid = action === 'reduce_percent'
        ? Number.isFinite(item.setTo) && item.setTo >= 0 && item.setTo <= 100
        : action === 'subtract' ? Number.isFinite(item.setTo) && item.setTo >= 0 && item.setTo <= 1000000
          : action === 'set' && Number.isInteger(item.setTo) && item.setTo >= 0 && item.setTo <= 1000000;
      return triggerValid && resultValid;
    })
    && new Set(conditions.map(item => item.operator === 'any' ? 'any' : item.operator + ':' + item.value)).size === conditions.length
    && !ambiguousBounds;
  const valid = (creating || Boolean(rule)) && shops.isSuccess && appShopIds.length > 0 && appShopIds.length <= 1000
    && !invalidShopIds.length && !ambiguousShopIds.length && !duplicateShops
    && upcs.length > 0 && upcs.length <= 500 && !invalidUpcs.length && (!upcs.includes('*') || allUpcs)
    && appShopIds.length * upcs.length <= 10_000 && validConditions;
  const pageCount = Math.max(1, Math.ceil((catalog.data?.total ?? 0) / (catalog.data?.limit ?? 50)));
  const checkBody = { appShopIds, upcs, conditions, active, ...(rule ? { groupId: rule.id } : {}) };
  const checkKey = JSON.stringify({ sourceId, ...checkBody });
  const canSave = canConfigure && valid && !checkPending && checkedKey === checkKey && check?.valid === true;
  const chosenPreviewShopId = appShopIds.includes(previewShopId) ? previewShopId : appShopIds[0];
  const selectedRunTimes = scheduleMode === 'times' ? runTimes : [];
  const scheduleChanged = Boolean(engine.data) && selectedRunTimes.join('|') !== persistedTimesKey;

  useEffect(() => {
    setCheck(null); setCheckedKey(''); setCheckError('');
    if (!valid || !canConfigure) { setCheckPending(false); return; }
    let cancelled = false;
    setCheckPending(true);
    const timer = setTimeout(() => {
      fileIntegrationsApi.checkStockItem(sourceId, checkBody).then(result => {
        if (!cancelled) { setCheck(result.data); setCheckedKey(checkKey); }
      }).catch(error => { if (!cancelled) setCheckError(errorMessage(error)); })
        .finally(() => { if (!cancelled) setCheckPending(false); });
    }, 400);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [sourceId, checkKey, valid, canConfigure]);

  function changeSource(id: string) {
    if (working || id === sourceId) return;
    const editing = creating || Boolean(rule);
    const unsaved = editing && (shopIdsText !== (rule?.appShopIds.join('\n') ?? '')
      || upcsText !== (rule?.upcs.join('\n') ?? '') || active !== (rule?.active ?? true)
      || JSON.stringify(conditions) !== JSON.stringify(rule?.conditions ?? []));
    if ((unsaved || scheduleChanged) && !window.confirm(`¿Descartar los cambios sin guardar de ${source.name} y cambiar de cuenta?`)) return;
    onSelect(id);
  }

  function addShop(shop: Shop) {
    setShopIdsText(current => [...new Set([...current.split(/[\s,;|\\]+/).filter(Boolean), shop.shopId])].join('\n'));
    setShopSearch(''); setPreview(null);
  }
  function removeShop(input: string) {
    setShopIdsText(current => current.split(/[\s,;|\\]+/).filter(id => id && id !== input).join('\n'));
    setPreview(null);
  }

  function removeUpc(value: string) {
    setUpcsText(current => current.split(/[\s,;|]+/).filter(upc => upc && normalizeUpc(upc) !== value).join('\n'));
    setPreview(null);
  }

  function resetForNew() {
    setCreating(true); setSelectedId(null); setShopIdsText(''); setUpcsText(''); setConditions([]);
    setActive(true); setShopSearch(''); setPreview(null); setPreviewShopId(''); setPreviewFile(null); setFeedback('');
  }
  function updateCondition(index: number, patch: Partial<Condition>) {
    setConditions(current => current.map((item, at) => at === index ? { ...item, ...patch } : item)); setPreview(null);
  }
  async function refresh() {
    await Promise.all([qc.invalidateQueries({ queryKey: ['stock-items', sourceId] }),
      qc.invalidateQueries({ queryKey: ['stock-item', sourceId] }), qc.invalidateQueries({ queryKey: ['stock-engine', sourceId] })]);
  }
  async function save() {
    if (!canSave) return;
    setWorking('save'); setFeedback('');
    const payload = { appShopIds, upcs, conditions, active };
    try {
      const result = rule ? await fileIntegrationsApi.updateStockItem(sourceId, rule.id, payload)
        : await fileIntegrationsApi.createStockItem(sourceId, payload);
      setRulesRevision(revision => revision + 1);
      setSelectedId(result.data.id); setCreating(false); setSearch(''); setStatus('all'); setPage(1);
      await refresh(); setFeedback(allUpcs
        ? `Regla guardada para todos los UPC de ${appShopIds.length} tienda(s). Se aplicará cuando el control automático esté activo.`
        : `Regla guardada: ${appShopIds.length} tienda(s), ${upcs.length} UPC y ${appShopIds.length * upcs.length} combinaciones. Se aplicará cuando el control automático esté activo.`);
    } catch (error) { setFeedback(errorMessage(error)); }
    finally { setWorking(''); }
  }
  async function runPreview() {
    if (!previewFile || !valid || !chosenPreviewShopId) return;
    setWorking('preview'); setFeedback(''); setPreview(null);
    try {
      const result = await fileIntegrationsApi.stockPreview(sourceId, previewFile,
        upcs.map(upc => ({ appShopId: chosenPreviewShopId, upc, overrides: conditions })));
      setPreview(result.data);
    } catch (error) { setFeedback(errorMessage(error)); }
    finally { setWorking(''); }
  }
  async function changeEngine() {
    if (!engine.data || !canToggleEngine || working) return;
    setWorking('engine'); setFeedback('');
    try {
      await fileIntegrationsApi.setStockEngine(sourceId, { enabled: !engine.data.enabled });
      await refresh(); setFeedback(engine.data.enabled ? 'Control automático en pausa.' : 'Control automático activado.');
    } catch (error) { setFeedback(errorMessage(error)); }
    finally { setWorking(''); }
  }
  function addRunTime() {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(newRunTime)) {
      setScheduleError('Elige una hora válida en formato de 24 horas.'); return;
    }
    if (runTimes.includes(newRunTime)) { setScheduleError('Esa hora ya está agregada.'); return; }
    if (runTimes.length >= 24) { setScheduleError('Puedes configurar hasta 24 horarios.'); return; }
    setRunTimes([...runTimes, newRunTime].sort()); setScheduleError('');
  }
  async function saveSchedule() {
    if (!engine.data?.id || !scheduleChanged || scheduleMode === 'times' && !runTimes.length) return;
    setWorking('schedule'); setFeedback(''); setScheduleError('');
    try {
      await fileIntegrationsApi.setStockEngine(sourceId, { runTimes: selectedRunTimes });
      await refresh(); setFeedback(scheduleMode === 'times'
        ? `Programación guardada: ${runTimes.length} horario(s) al día, hora de Ciudad de México.`
        : `Programación guardada: cada ${engine.data.intervalMinutes} minutos.`);
    } catch (error) { setScheduleError(errorMessage(error)); }
    finally { setWorking(''); }
  }

  return <>
      <StockSourcePicker sources={sources} value={sourceId} onSelect={changeSource} disabled={Boolean(working)} />
      {shops.isSuccess && !shops.data.length && <div className="stock-notice">No hay tiendas disponibles en {source.name}. Revisa las marcas vinculadas antes de crear reglas.</div>}
      <StockLayoutPanel key={JSON.stringify([source.stockLayout, source.brands, rulesRevision])} source={source} canConfigure={canConfigure}
        working={working} setWorking={setWorking} />
      <div className="stock-workspace"><section className="card stock-catalog" aria-label="Tabla de reglas de stock">
        <div className="stock-catalog-head"><div><h2>Reglas de {source.name}</h2><p>{catalog.data?.total.toLocaleString('es-MX') ?? '…'} {catalog.data?.total === 1 ? 'regla' : 'reglas'} · {catalog.data?.limit ?? 50} por página</p></div>
          {canConfigure && <button type="button" className="btn btn-primary btn-sm" disabled={!shops.isSuccess || !shops.data.length || Boolean(working) || creating} onClick={resetForNew}>+ Nueva regla</button>}</div>
        <div className="stock-catalog-filters">
          <label>Buscar por tienda, ID, UPC o responsable<input value={search} placeholder="Escribe para buscar…" onChange={event => { setSearch(event.target.value); setPage(1); setSelectedId(null); }} /></label>
          <label>Estado<select value={status} onChange={event => { setStatus(event.target.value); setPage(1); setSelectedId(null); }}>
            <option value="all">Todas</option><option value="active">Activas</option><option value="paused">En pausa</option></select></label>
        </div>
        <div className="stock-table-wrap stock-rules-table-wrap"><table><thead><tr><th>Tiendas</th><th>UPC y alcance</th><th>Cuando coincide</th><th>Estado</th><th>Responsable / cambio</th><th></th></tr></thead>
          <tbody>{catalog.data?.data.map(item => {
            const names = item.appShopIds.map(id => shopsByAppId.get(appIdKey(id))?.name ?? `Tienda ${id}`);
            return <tr key={item.id} className={item.id === selectedId && !creating ? 'stock-selected-row' : ''}>
              <td><strong>{item.appShopIds.length === 1 ? names[0] : `${item.appShopIds.length} tiendas`}</strong><small>{names.slice(0, 2).join(' · ')}{names.length > 2 ? ` · +${names.length - 2}` : ''}</small></td>
              <td><strong>{item.upcs.length === 1 && item.upcs[0] === '*' ? `Todos los UPC · ${item.appShopIds.length} tiendas` : `${item.upcs.length} UPC · ${item.targetCount} pares`}</strong><div className="stock-upc-preview">{item.upcs.slice(0, 3).map(upc => <span key={upc}>{upc === '*' ? 'Todos los UPC' : upc}</span>)}{item.upcs.length > 3 && <span>+{item.upcs.length - 3}</span>}</div></td>
              <td><span className="stock-condition-summary" title={conditionText(item.conditions)}>{conditionText(item.conditions)}</span></td>
              <td><span className={item.active ? 'stock-status active' : 'stock-status'}>{item.active ? 'Activa' : 'En pausa'}</span></td>
              <td>{item.responsible?.name ?? 'Sin asignar'}<small>{stamp(item.updatedAt)}</small></td>
              <td><button type="button" className="btn btn-secondary btn-sm" disabled={Boolean(working)} onClick={() => { setCreating(false); setSelectedId(item.id); setFeedback(''); }}>{canConfigure ? 'Ver / editar' : 'Ver regla'}</button></td>
            </tr>;
          })}</tbody></table>
          {catalog.isLoading && <p>Cargando reglas…</p>}
          {catalog.isSuccess && !catalog.data.data.length && <p>{search || status !== 'all' ? 'No hay reglas con estos filtros.' : `Aún no hay reglas para ${source.name}.`}</p>}
        </div>
        <div className="stock-catalog-pages"><span>Mostrando {catalog.data?.data.length ?? 0} de {catalog.data?.total ?? 0}</span>
          <div><button type="button" disabled={page <= 1} onClick={() => { setPage(page - 1); setSelectedId(null); }}>Anterior</button>
            <span>Página {page} de {pageCount}</span>
            <button type="button" disabled={page >= pageCount} onClick={() => { setPage(page + 1); setSelectedId(null); }}>Siguiente</button></div></div>
      </section><div className="stock-editor" ref={editorRef}>
      <div className="stock-summary stock-summary-compact">
        <div className="card"><small>Objetivos guardados</small><strong>{catalog.data?.totalProducts.toLocaleString('es-MX') ?? '—'}</strong><span>Una tienda completa cuenta como un objetivo</span></div>
        <div className="card"><small>Control automático</small><strong>{!engine.data ? '—' : engine.data.enabled ? 'Activo' : 'En pausa'}</strong>
          <span>Cuenta {source.name}</span></div>
        <div className="card"><small>Última revisión</small><strong>{stamp(engine.data?.lastRunAt)}</strong><span>Archivos de {source.name}</span></div>
      </div>
      {layoutVerified && engine.data?.id && !engine.data.canEnable && <div className="stock-notice">La escritura de archivos para esta cuenta está deshabilitada.{canConfigure && ' Puedes probar las reglas con un CSV.'}</div>}
      {(catalog.isError || selected.isError || engine.isError || shops.isError) && <div className="stock-error">No se pudo cargar toda la información. Actualiza la página e intenta de nuevo.</div>}
      {feedback && <div className={/guardada|activado|pausa/.test(feedback) ? 'stock-notice' : 'stock-error'} role="status">{feedback}</div>}
      <section className="card stock-panel stock-automation" aria-label="Programación del control de stock">
        <div className="stock-section-head"><span>↻</span><div><h2>Automatización de {source.name}</h2>
          <p>Las reglas activas de esta cuenta comparten el horario de Ciudad de México.</p></div></div>
        <div className="stock-automation-status"><span>Control: <strong>{!engine.data ? '—' : engine.data.enabled ? 'Activo' : 'En pausa'}</strong></span>
          <span>Próxima revisión: <strong>{mexicoStamp(engine.data?.nextRunAt)}</strong></span></div>
        <div className="stock-schedule-choice" role="group" aria-label="Frecuencia de revisión">
          <button type="button" className={scheduleMode === 'interval' ? 'selected' : ''}
            aria-pressed={scheduleMode === 'interval'} disabled={!canConfigure || !engine.data?.id}
            onClick={() => { setScheduleMode('interval'); setScheduleError(''); }}>
            Cada {engine.data?.intervalMinutes ?? 45} minutos</button>
          <button type="button" className={scheduleMode === 'times' ? 'selected' : ''}
            aria-pressed={scheduleMode === 'times'} disabled={!canConfigure || !engine.data?.id}
            onClick={() => { setScheduleMode('times'); setScheduleError(''); }}>
            Horarios específicos</button>
        </div>
        {scheduleMode === 'times' && <div className="stock-schedule-editor">
          <p>Elige una o varias horas del día. La revisión comienza a esas horas, en lugar de cada {engine.data?.intervalMinutes ?? 45} minutos.</p>
          <div className="stock-schedule-add"><label>Hora de ejecución<input type="time" value={newRunTime}
            disabled={!canConfigure || !engine.data?.id} onChange={event => setNewRunTime(event.target.value)} /></label>
            {canConfigure && <button type="button" className="btn btn-secondary" disabled={!engine.data?.id || working !== ''}
              onClick={addRunTime}>+ Agregar hora</button>}</div>
          <div className="stock-schedule-times" aria-label="Horarios elegidos">
            {runTimes.length ? runTimes.map(time => <span key={time}><strong>{time}</strong>
              {canConfigure && <button type="button" aria-label={`Quitar horario ${time}`}
                onClick={() => { setRunTimes(runTimes.filter(value => value !== time)); setScheduleError(''); }}>×</button>}</span>)
              : <small>Agrega al menos una hora para guardar esta opción.</small>}
          </div>
        </div>}
        {scheduleError && <div className="stock-error" role="alert">{scheduleError}</div>}
        <p className="stock-automation-help">Se revisan los archivos modificados hoy. Si un archivo ya fue procesado, se recuerda el último stock aplicado por tienda y UPC para no reducirlo otra vez. Solo se sube cuando hay cambios nuevos; los pendientes continúan en lotes.</p>
        <div className="stock-automation-actions">
          {canConfigure && <button type="button" className="btn btn-primary" disabled={!engine.data?.id || !scheduleChanged
            || scheduleMode === 'times' && !runTimes.length || working !== ''} onClick={saveSchedule}>
            {working === 'schedule' ? 'Guardando…' : 'Guardar horarios'}</button>}
          {canConfigure && <button type="button" className="btn btn-secondary" disabled={!canToggleEngine || Boolean(working)} onClick={changeEngine}>
            {engine.data?.enabled ? 'Pausar control automático' : 'Activar control automático'}</button>}
        </div>
        {engine.isSuccess && !engine.data.id && <small>La programación estará disponible al guardar la primera regla para esta cuenta.</small>}
        {!layoutVerified && <small>Para activar el control automático de {source.name}, completa la prueba preliminar de columnas al inicio de esta página.</small>}
      </section>
      {(creating || rule) ? <div className="stock-grid"><section className="card stock-panel">
        <div className="stock-section-head"><span>01</span><div><h2>{creating ? 'Nueva regla' : canConfigure ? 'Editar regla' : 'Detalle de la regla'} · {source.name}</h2>
          <p>Elige tiendas y después decide si aplicarás las condiciones a todos sus UPC o a códigos específicos.</p></div></div>
        <div className="stock-rule-head"><div><h3>01 · Tiendas</h3><p>Busca tiendas o pega sus shop_id o app_shop_id.</p></div><strong>{appShopIds.length} tiendas</strong></div>
        <label className="stock-target-label">Buscar tienda para añadir
          <input value={shopSearch} placeholder="Nombre, marca, ciudad o ID" onChange={event => setShopSearch(event.target.value)} disabled={!canConfigure} /></label>
        {shopSearch.trim() && <div className="stock-shop-results">{shopMatches.map(shop => <button type="button" key={shop.id} onClick={() => addShop(shop)}>
          <strong>{shop.name ?? shop.brand.brandName}</strong><span>{shop.name && shop.brand.brandName + ' · '}shop_id {shop.shopId} · app_shop_id {shop.appShopId}{shop.city ? ' · ' + shop.city : ''}</span></button>)}
          {!shopMatches.length && <p>No se encontró en el inventario. Revisa el ID antes de pegarlo.</p>}</div>}
        <label className="stock-target-label stock-shops-paste">Tiendas de la regla
          <textarea value={shopIdsText} rows={4} placeholder={'11\n12\n576460...'} disabled={!canConfigure}
            onChange={event => { setShopIdsText(event.target.value); setPreview(null); }} /></label>
        <p className="stock-helper">Una por línea, o separadas por comas y espacios. El shop_id se convierte al app_shop_id del archivo. Máximo 1,000 tiendas.</p>
        {selectedShops.length > 0 && <div className="stock-selected-shops">{selectedShops.slice(0, 20).map(shop => <span key={shop.input}>
          <strong>{shop.name || `ID ${shop.input}`}</strong><small>{shop.appShopId ? `app_shop_id ${shop.appShopId}` : 'ID sin identificar'}</small>
          {canConfigure && <button type="button" aria-label={`Quitar tienda ${shop.input}`} onClick={() => removeShop(shop.input)}>×</button>}
        </span>)}{selectedShops.length > 20 && <span>+{selectedShops.length - 20} tiendas más</span>}</div>}
        {shops.isSuccess && invalidShopIds.length > 0 && <div className="stock-error" role="alert">Estos IDs son inválidos o no pertenecen a {source.name}. Revisa {invalidShopIds.slice(0, 5).map(shop => shop.input).join(', ')}.</div>}
        {ambiguousShopIds.length > 0 && <div className="stock-error">Hay IDs compartidos por más de una tienda. Revisa: {ambiguousShopIds.slice(0, 5).map(shop => shop.input).join(', ')}.</div>}
        {duplicateShops && <div className="stock-error">Dos IDs apuntan al mismo app_shop_id. Deja solo uno por tienda.</div>}
        {appShopIds.length * upcs.length > 10_000 && <div className="stock-error">Reduce la selección: máximo 10,000 combinaciones de tienda y UPC.</div>}
        <div className="stock-upc-section">
          <div className="stock-rule-head"><div><h3>02 · Productos de esta regla</h3><p>Elige todos los UPC de estas tiendas o pega códigos específicos.</p></div><strong>{allUpcs ? 'Todos los UPC' : upcs.length + ' UPC'}</strong></div>
          <label className="stock-toggle"><input type="checkbox" checked={allUpcs} disabled={!canConfigure}
            onChange={event => { setUpcsText(event.target.checked ? '*' : ''); setPreview(null); }} /> Todos los UPC de las tiendas elegidas</label>
          {!allUpcs && <><label className="stock-target-label">UPC de los productos
            <textarea value={upcsText} rows={4} placeholder={'111\n222\n333'} disabled={!canConfigure}
              onChange={event => { setUpcsText(event.target.value); setPreview(null); }} />
          </label>
          <p className="stock-helper">Uno por línea, o separados por espacios y comas. Máximo 500 UPC por regla.</p></>}
          {allUpcs && <p className="stock-helper">Se aplica a cada producto de las tiendas elegidas. Puedes poner un stock fijo, restar unidades o reducir por porcentaje. Los UPC con regla específica activa se excluyen automáticamente. El historial comprimido evita volver a reducir valores ya ajustados en ese archivo y se conserva 24 horas.</p>}
          {upcs.length > 0 && !allUpcs && <div className="stock-upc-chips" aria-label="UPC incluidos">{upcs.slice(0, 24).map(value => <span key={value}>{value}{canConfigure && <button type="button" aria-label={`Quitar UPC ${value}`} title={`Quitar ${value}`} onClick={() => removeUpc(value)}>×</button>}</span>)}{upcs.length > 24 && <span>+{upcs.length - 24} más</span>}</div>}
          {duplicateUpcs > 0 && <p className="stock-helper">Se omitieron {duplicateUpcs} UPC repetidos.</p>}
          {(invalidUpcs.length > 0 || upcs.length > 500 || upcs.includes('*') && !allUpcs) && <div className="stock-error">Usa todos los UPC por separado o elige hasta 500 códigos específicos, sin espacios dentro del código.</div>}
        </div>
        <label className="stock-toggle"><input type="checkbox" checked={active} disabled={!canConfigure} onChange={event => setActive(event.target.checked)} /> Regla activa</label>
        <p className="stock-owner-note">Responsable: <strong>{creating ? account?.name ?? 'Tu usuario' : rule?.responsible?.name ?? 'Sin asignar'}</strong>. {creating ? 'Se asigna automáticamente al crear la regla.' : 'Quien la modifica queda registrado en el historial.'}</p>
        <div className="stock-rule-head"><div><h3>03 · Condiciones de stock</h3><p>Indica qué hacer con el stock recibido para cada tienda y UPC.</p></div>
          {canConfigure && <button type="button" className="btn btn-secondary btn-sm" disabled={conditions.length >= 10}
            onClick={() => { setConditions([...conditions, { operator: 'eq', value: 2, action: 'set', setTo: 0 }]); setPreview(null); }}>+ Añadir condición</button>}</div>
        <StockPriorityGuide />
        {conditions.length === 0 && <div className="stock-notice">Añade una condición. Puedes poner un stock fijo, restar unidades o reducirlo por porcentaje.</div>}
        <div className="stock-thresholds">{conditions.map((condition, index) => <div className="stock-condition-card" key={index}>
          <div className="stock-condition-fields">
            <label>Si el stock<select value={condition.operator} disabled={!canConfigure}
              onChange={event => updateCondition(index, { operator: event.target.value as Condition['operator'],
                value: event.target.value === 'any' ? 0 : condition.operator === 'any' ? 2 : condition.value })}>
              <option value="eq">Es igual a</option><option value="gt">Es mayor que</option>
              <option value="gte">Es mayor o igual que</option><option value="lte">Es menor o igual que</option>
              <option value="any">Cualquier stock</option></select></label>
            {condition.operator === 'any' ? <span className="stock-condition-any">Sin cantidad de comparación</span>
              : <label>Cantidad<input type="number" min="0" max="1000000" step="1" value={condition.value}
                disabled={!canConfigure} onChange={event => updateCondition(index, { value: Number(event.target.value) })} /></label>}
            {canConfigure && <button type="button" className="stock-remove" aria-label={'Quitar condición ' + (index + 1)}
              onClick={() => { setConditions(conditions.filter((_, at) => at !== index)); setPreview(null); }}>×</button>}
            <label>Entonces<select value={condition.action ?? 'set'} disabled={!canConfigure}
              onChange={event => { const action = event.target.value as NonNullable<Condition['action']>;
                updateCondition(index, { action, setTo: action === 'reduce_percent' ? 20 : action === 'subtract' ? 1 : 0 }); }}>
              <option value="set">Poner stock en</option><option value="subtract">Restar un número</option>
              <option value="reduce_percent">Reducir por porcentaje</option></select></label>
            <label>{condition.action === 'reduce_percent' ? 'Reducción (%)' : condition.action === 'subtract' ? 'Número a restar' : 'Nuevo stock'}
              <input type="number" min="0" max={condition.action === 'reduce_percent' ? 100 : 1000000}
                step={condition.action === 'set' || !condition.action ? '1' : 'any'} value={condition.setTo}
                disabled={!canConfigure} onChange={event => updateCondition(index, { setTo: Number(event.target.value) })} /></label>
          </div>
          {condition.action === 'reduce_percent' && <small>Ejemplo: 20% deja el 80% del stock y redondea hacia abajo.</small>}
          {condition.action === 'subtract' && <small>Si la resta queda por debajo de cero, el resultado será cero.</small>}
          {condition.operator === 'any' && <small>Se usa después de revisar todas las comparaciones anteriores.</small>}
        </div>)}</div>
        <p className="stock-example">Si ninguna condición coincide, el stock queda igual. {allUpcs ? 'La regla solo cubre las tiendas elegidas.' : 'Los productos fuera de la lista no cambian.'}</p>
        {conditions.length > 0 && !validConditions && <div className="stock-error">{ambiguousBounds
          ? `«${conditionTrigger(ambiguousBounds[0])}» y «${conditionTrigger(ambiguousBounds[1])}» pueden coincidir con el mismo stock. Ajusta los límites antes de guardar.`
          : 'Revisa las condiciones: no repitas una comparación; el porcentaje debe estar entre 0 y 100 y los valores no pueden ser negativos.'}</div>}
        {valid && <div className="stock-save-summary"><strong>Así quedará la regla</strong><span>{allUpcs ? `Todos los UPC de ${appShopIds.length} tienda(s)` : `${appShopIds.length} tienda(s) × ${upcs.length} UPC = ${appShopIds.length * upcs.length} pares`}</span><span>{conditionText(conditions)}</span></div>}
        {valid && canConfigure && <div className={check?.valid && checkedKey === checkKey ? 'stock-check-ok' : 'stock-check-panel'} role="status">
          {checkPending || checkedKey !== checkKey && !checkError ? 'Revisando cruces con otras reglas…'
            : checkError ? `No se pudo validar: ${checkError}`
              : check?.valid ? allUpcs ? `Puedes guardar para ${appShopIds.length} tienda(s). Se excluirán los UPC con reglas específicas activas.` : `Sin cruces: ${check.targetCount} pares disponibles para esta regla.`
                : `${check?.conflictCount ?? 0} combinaciones tienda–UPC ya tienen una regla del mismo tipo. Edítala o retira esos pares antes de guardar.`}
          {check && !check.valid && <ul>{check.conflicts.map(conflict => <li key={`${conflict.appShopId}-${conflict.upc}`}>
            Tienda {conflict.appShopId} · UPC {conflict.upc}
            <button type="button" onClick={() => { setCreating(false); setSelectedId(conflict.groupId); }}>Ver regla</button>
          </li>)}</ul>}
          {check && !check.valid && check.conflictCount > check.conflicts.length && <small>Se muestran los primeros {check.conflicts.length} cruces.</small>}
        </div>}
        {check && checkedKey === checkKey && (check.warningCount ?? 0) > 0 && <section className="stock-overlap-warnings" aria-labelledby="stock-warnings-title">
          <h4 id="stock-warnings-title">Advertencias · {check.warningCount}</h4>
          <p>Puedes guardar esta regla. Los UPC con una regla específica activa quedan fuera de «Todos los UPC» para esa tienda, aunque la condición específica no cambie su stock.</p>
          <ul>{(check.warnings ?? []).map(warning => <li key={warning.appShopId + '|' + warning.upc + '|' + warning.groupId}>
            <div><strong>Tienda {warning.appShopId} · UPC {warning.upc}</strong>
              <small>{warning.responsibleName ? 'Responsable: ' + warning.responsibleName : 'Se gestionará con su regla específica.'}</small></div>
            <button type="button" onClick={() => { setCreating(false); setSelectedId(warning.groupId); }}>
              {warning.relation === 'all_rule' ? 'Ver regla de todos' : 'Ver regla específica'}</button>
          </li>)}</ul>
          {(check.warningCount ?? 0) > (check.warnings?.length ?? 0) && <small>Se muestran las primeras {check.warnings?.length} coincidencias.</small>}
          <small>Las reglas pausadas no se aplican. Un UPC concreto de la misma tienda solo puede pertenecer a una regla específica.</small>
        </section>}
        {rule && <div className="stock-rule-audit"><span>Responsable: <strong>{rule.responsible?.name ?? 'Sin asignar'}</strong></span>
          <span>Último cambio: <strong>{stamp(rule.updatedAt)}</strong>{rule.updatedBy?.name ? ' · ' + rule.updatedBy.name : ''}</span></div>}
        {canConfigure && <div className="stock-actions"><button className="btn btn-primary" disabled={!canSave || working !== ''} onClick={save}>{working === 'save' ? 'Guardando…' : allUpcs ? `Guardar · todos los UPC de ${appShopIds.length} tienda(s)` : `Guardar una regla · ${appShopIds.length * upcs.length} pares`}</button>
          <button type="button" className="btn btn-secondary" onClick={() => { setCreating(false); setSelectedId(null); setFeedback(''); }}>Cerrar</button></div>}
      </section><div className="stock-side"><StockRuleSimulator appShopIds={appShopIds} upcs={upcs}
        conditions={conditions} active={active} ready={valid} shopsByAppId={shopsByAppId} />
        {canConfigure && <section key={rule?.id ?? 'new'} className="card stock-panel"><div className="stock-section-head"><span>↗</span><div><h2>Simular esta regla</h2><p>Elige la tienda y su CSV de {source.name} para ver los valores antes y después. El archivo queda intacto. Esta simulación es independiente de la prueba de columnas.</p></div></div>
        {appShopIds.length > 1 && <label className="stock-target-label">Tienda que contiene el CSV
          <select value={chosenPreviewShopId} onChange={event => { setPreviewShopId(event.target.value); setPreview(null); }}>
            {appShopIds.map(id => <option key={id} value={id}>{shopsByAppId.get(id)?.name ?? `Tienda ${id}`} · {id}</option>)}
          </select></label>}
        <input type="file" accept=".csv,text/csv,text/plain" aria-label="Archivo CSV de prueba" onChange={event => { setPreviewFile(event.target.files?.[0] ?? null); setPreview(null); }} />
        <button className="btn btn-secondary" disabled={!previewFile || !valid || working !== ''} onClick={runPreview}>{working === 'preview' ? 'Analizando…' : 'Ver resultado'}</button>
        {preview && <div className="stock-preview">{(preview.rowsExcluded ?? 0) > 0 && <p className="stock-helper">{preview.rowsExcluded} producto(s) excluidos de esta regla porque tienen una regla específica activa.</p>}<div className="stock-preview-numbers"><div><small>Productos leídos</small><strong>{preview.rowsRead.toLocaleString('es-MX')}</strong></div>
          <div><small>Coincidencias</small><strong>{preview.rowsTargeted.toLocaleString('es-MX')}</strong></div>
          <div><small>Stock cambiado</small><strong>{preview.rowsChanged.toLocaleString('es-MX')}</strong></div></div>
          {preview.missingTargetCount > 0 && <p>{preview.missingTargetCount} UPC no aparecen en el archivo de prueba.</p>}
          <StockChangeSamples samples={preview.samples} />
        </div>}</section>}
        </div></div>
        : <div className="stock-idle"><div className="card stock-panel"><h2>Selecciona una regla</h2><p>Elige una regla de la lista o crea una nueva para varias tiendas y UPC.</p></div><StockRuleIllustration /></div>}
      </div></div>
    </>;
}
