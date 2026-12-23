import { useState, useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { integrationsApi } from '../../api';
import client from '../../api/client';
import { useLang, intlLocaleForLang } from '../../i18n';
import type { AutoOpenPool, AutoOpenExecution, AutoOpenShopResult } from '../../types';
import { beforeMexicoSplit } from './auto-open-scope';
import './auto-open-results.css';

function useLabels() {
  const { lang } = useLang();
  const l = (es: string, en: string, zh: string) => lang === 'es' ? es : lang === 'zh-CN' ? zh : en;
  const locale = intlLocaleForLang(lang);
  const n = (value: number) => value.toLocaleString(locale);
  const time = (date: string) => new Date(date).toLocaleString(locale, {
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const states = {
    pending: l('Pendiente de validar', 'Awaiting verification', '待验证'),
    opened: l('Abierta', 'Open', '已确认营业'),
    closed: l('Sigue cerrada', 'Still closed', '仍未营业'),
    unverified: l('Sin confirmar', 'Unverified', '未确认'),
    failed: l('Falló la solicitud', 'Request failed', '请求失败'),
    emergency: l('Emergencia', 'Emergency', '紧急状态'),
    cr: l('Protección CR', 'CR protection', 'CR 保护'),
    configuration: l('Sin aplicación', 'Missing application', '缺少应用'),
    simulation: l('Simulada', 'Simulated', '模拟'),
  };
  const reasons: Record<string, string> = {
    pending: l('Falta comprobar el estado final de la tienda', 'Waiting for a final status check', '等待店铺状态确认'),
    verify_auth: l('Falló la autenticación al verificar', 'Verification authentication failed', '验证时认证失败'),
    biz_open: l('DiDi confirmó la tienda abierta', 'DiDi confirmed the store is open', 'DiDi 确认营业') + ' (biz_status = 1)',
    biz_closed: l('DiDi reportó la tienda cerrada', 'DiDi reported the store closed', 'DiDi 报告店铺已关闭') + ' (biz_status = 2)',
    auth: l('Falló la autenticación en DiDi', 'DiDi authentication failed', 'DiDi 认证失败'),
    auth_cooldown: l('Pausa tras rechazos de autorización 10101. Revisa la vinculación.', 'Paused after repeated 10101 errors. Check the store link.', '多次发生 10101 授权错误，暂停重试。请核对店铺绑定。'),
    guard: l('Falló la validación interna previa a la apertura', 'Pre-opening validation failed', '开店前内部校验失败'),
    request: l('No se pudo solicitar la apertura', 'Opening request failed', '开店请求失败'),
    no_ack: l('Sin respuesta válida a la solicitud de apertura', 'No valid acknowledgement', '未收到有效回执'),
    identity: l('Los identificadores de la tienda no coinciden', 'Store identifiers did not match', '店铺标识不匹配'),
    detail: l('No se pudo leer el estado', 'Status lookup failed', '查询状态失败'),
    unknown_status: l('DiDi devolvió un estado desconocido', 'Unrecognized store status', '未知营业状态'),
    emergency: l('Omitida por una emergencia vigente', 'Skipped due to emergency', '紧急状态，已跳过'),
    cr: l('Omitida por protección de tasa de finalización', 'Skipped due to completion rate protection', '完单率保护，已跳过'),
    configuration: l('La marca no tiene una aplicación activa', 'No active application for this brand', '品牌无有效应用'),
    simulation: l('Candidata en la simulación. Sin llamadas a DiDi', 'Eligible during simulation. DiDi was not called', '模拟可开店，未调用 DiDi'),
  };
  const status = {
    done: l('Completada', 'Completed', '已完成'),
    failed: l('Fallida', 'Failed', '失败'),
    running: l('En curso', 'Running', '执行中'),
    pending: l('En espera', 'Pending', '待执行'),
    partial_success: l('Con incidencias', 'Needs review', '需检查'),
    cancelled: l('Cancelada', 'Cancelled', '已取消'),
  };
  const phase = (run: Summary) => run.status !== 'running' ? status[run.status]
    : run.dryRun ? l('Simulando', 'Simulating', '模拟中')
    : run.verificationStartedAt ? l('Revisando pendientes', 'Rechecking pending stores', '重新检查待验证店铺')
    : l('Solicitando y verificando aperturas', 'Opening and verifying stores', '正在请求并确认开店');
  return { l, n, time, states, reasons, phase };
}

type Summary = NonNullable<AutoOpenPool['lastExecution']>;
function active(run?: Summary) { return run?.status === 'pending' || run?.status === 'running'; }
function legacy(run: Summary) { return !active(run) && run.shopsUnverified == null; }

export function OpenGuide({ hasCR = false }: { hasCR?: boolean }) {
  const { l, states } = useLabels();
  return <section className="ao-guide">
    <div>
      <strong>{l('Cobertura actual', 'Current coverage', '当前覆盖范围')}</strong>
      <span>{l('El resumen muestra qué tiendas podrían abrirse ahora. En Resultados verás lo que pasó en cada ejecución.',
        'The overview estimates eligibility now. Results show what happened in each run.',
        '概览显示当前可开店范围，执行结果显示每次运行的实际情况。')}</span>
    </div>
    <details>
      <summary>{l('Qué significa cada indicador', 'What the numbers mean', '指标说明')}</summary>
      <h4>{l('Cobertura de los pools', 'Pool coverage', '分组覆盖范围')}</h4>
      <dl className="ao-glossary">
        <div><dt>{l('Pools y marcas', 'Pools and brands', '分组和品牌')}</dt><dd>{l(
          'Un pool agrupa marcas con el mismo horario y modo. El resumen suma los grupos visibles, incluso los inactivos. Cada marca y sus tiendas cuentan una vez por grupo.',
          'A pool groups brands by schedule and mode. Totals include all visible pools, even inactive ones. Each brand and its stores count once per group.',
          '分组内的品牌使用同一时间表和模式。汇总包含当前显示的所有分组（含停用分组），品牌和店铺按所属分组分别计数。')}</dd></div>
        <div><dt>{l('Tiendas locales', 'Local stores', '本地店铺')}</dt><dd>{l(
          'Tiendas registradas en Tequila que siguen en el catálogo de esas marcas. Incluye abiertas, cerradas y protegidas.',
          'Stores in the Tequila catalog for these brands, including open, closed and protected stores.',
          '这些品牌在 Tequila 目录中的店铺，包含营业、关闭和受保护的店铺。')}</dd></div>
        <div><dt>{l('Candidatas', 'Candidates', '候选店铺')}</dt><dd>{l(
          'Tiendas locales menos las que tienen problemas de configuración o alguna protección. Se revisan las protecciones de nuevo antes de abrir.',
          'Local stores minus those with configuration issues or protections. Protections are checked again before opening.',
          '本地店铺扣除配置异常和受保护的店铺。开店前再次检查保护状态。')}</dd></div>
        <div><dt>{l('Problemas de configuración', 'Configuration issues', '配置异常')}</dt><dd>{l(
          'La marca carece de una aplicación activa para comunicarse con DiDi. Estas tiendas cuentan como fallidas al ejecutar.',
          'The brand has no active DiDi application. These stores count as failed at run time.',
          '品牌未关联有效的 DiDi 应用，运行时计入失败。')}</dd></div>
        <div><dt>{l('Protegidas por emergencia', 'Emergency-protected', '紧急保护')}</dt><dd>{l(
          'Una emergencia vigente bloquea la marca completa o las tiendas seleccionadas. Se omiten mientras dure la protección.',
          'An emergency blocks all or selected stores in a brand. They are skipped while protected.',
          '紧急规则覆盖整个品牌或指定店铺，保护期间跳过。')}</dd></div>
        {hasCR && <div><dt>{l('Protegidas por CR hoy', 'CR protection today', '今日完单率保护')}</dt><dd>{l(
          'Los cierres por CR bajo, cancelaciones consecutivas o pedidos sin avance impiden reabrir automáticamente hasta las próximas 04:00 locales.',
          'Closures due to low CR, consecutive cancellations or stalled orders block automatic reopening until the next 04:00 local time.',
          '因完单率低、连续取消或订单停滞而关闭的店铺，在当地时间下一个 04:00 前不会自动开店。')}</dd></div>}
      </dl>
      <h4>{l('Resultados de una ejecución', 'Run results', '执行结果')}</h4>
      <dl className="ao-glossary">
        <div><dt>{l('Pendientes de validar', 'Awaiting verification', '待验证')}</dt><dd>{l(
          'La comprobación del estado sigue en curso o en espera.',
          'The status check is queued or in progress.', '正在等待或执行状态查询。')}</dd></div>
        <div><dt>{l('Abiertas', 'Confirmed open', '确认营业')}</dt><dd>{l(
          'DiDi confirmó la tienda abierta al consultar su estado. En el historial antiguo solo se registraban solicitudes aceptadas.',
          'DiDi reported the store open when checked. Older runs only recorded accepted requests.', '查询时 DiDi 确认营业。旧记录只显示已接受的请求。')}</dd></div>
        <div><dt>{l('Fallidas', 'Failed', '失败')}</dt><dd>{l(
          'Faltó configuración, falló la solicitud o DiDi reportó la tienda cerrada tras aceptar la apertura.',
          'Configuration was missing, the request failed or DiDi reported the store closed after acceptance.', '配置缺失、请求失败或接受后复查仍已关闭。')}</dd></div>
        <div><dt>{l('Sin confirmar', 'Unverified', '未确认')}</dt><dd>{l(
          'Faltó una respuesta fiable de apertura o de estado. No sabemos si abrió.',
          'No reliable acknowledgement or status was available. The outcome is unknown.', '请求回执或状态不可靠，无法确认是否营业。')}</dd></div>
        <div><dt>{l('Omitidas y simuladas', 'Skipped and simulated', '跳过和模拟')}</dt><dd>{l(
          'Las omitidas estaban protegidas. Las simuladas son las candidatas de un DRY RUN. En ambos casos se evita enviar la apertura.',
          'Skipped stores were protected. Simulated stores were eligible in a DRY RUN. Neither receives an opening request.',
          '跳过的店铺受保护，模拟的店铺符合模拟运行条件。两者均不发送开店请求。')}</dd></div>
      </dl>
    </details>
    <details>
      <summary>{l('Cómo se abren y verifican las tiendas', 'How stores are opened and verified', '如何开店并验证')}</summary>
      <ol>
        <li>{l('Para calcular las candidatas restamos del total las tiendas sin aplicación activa y las protegidas. Antes de abrir volvemos a comprobar las protecciones.',
          'We select stores with an active application and skip protected stores before opening.',
          '筛选应用有效的店铺，开店前跳过受保护的店铺。')}</li>
        <li>{l('En LIVE empiezan las marcas con más tiendas. Cada aplicación inicia con hasta 4 tiendas simultáneas. Si responde bien, puede subir a 8. Ante demoras, errores técnicos o sobrecarga, baja a 2.',
          'In LIVE mode, larger brands start first. Each application starts with up to 4 stores at once, can grow to 8 after successful requests and drops to 2 on delays, technical errors or high load.',
          '正式运行时优先处理店铺数量较多的品牌。每个应用初始并发上限为 4 家，运行顺畅时可增至 8 家。遇到延迟、技术错误或负载过高时降至 2 家。')}</li>
        <li>{l('Los grupos comparten un máximo de 10 tiendas en proceso y 2 solicitudes de apertura al mismo tiempo. La verificación usa parte de esa capacidad.',
          'Groups share a maximum of 10 stores in progress and 2 simultaneous opening requests. Verification shares the same store capacity.',
          '所有分组共用 10 家店铺的并发上限，同时最多发出 2 个开店请求。验证也会占用店铺并发名额。')}</li>
        <li>{l('Al recibir el acuse de DiDi consultamos de inmediato si la tienda abrió. Las demás tiendas siguen avanzando.',
          'When DiDi acknowledges the request, we immediately check the store status while other stores continue.',
          '收到 DiDi 的回执后立即查询营业状态，其他店铺继续处理。')}</li>
        <li>{l('Si la primera consulta no confirma la apertura o falta un acuse de DiDi, volvemos a consultar el estado al final. El resumen espera a que termine esa revisión.',
          'If the first check does not confirm the opening or the acknowledgement is missing, a final read checks the store before the report is sent.',
          '首次检查未确认营业或缺少回执时，发送汇总前会再次查询状态。')}</li>
        <li>{l('Tras rechazos repetidos de autorización 10101, las ejecuciones programadas pausan los intentos de esa tienda. Revisa su vinculación. Una ejecución manual vuelve a consultar la autorización.',
          'Repeated 10101 errors pause scheduled attempts for the store. Check its link. A manual run checks authorization again.',
          '多次发生 10101 授权错误后，定时任务将暂停处理该店铺。请检查其绑定，手动运行可重新检查授权。')}</li>
        <li>{l('Consultamos shop/detail y comprobamos Shop ID y AppShopID. Si biz_status es 1, la tienda está abierta. Si es 2, sigue cerrada y cuenta como fallida.',
          'We match both store IDs in shop/detail. A biz_status of 1 confirms open. A 2 means still closed and counts as failed.',
          '通过 shop/detail 核对两个店铺标识。biz_status 为 1 表示营业，为 2 表示仍关闭，计入失败。')}</li>
        <li>{l('Si falta una respuesta fiable, queda sin confirmar. No repetimos la apertura. El resultado refleja ese momento y no indica si ya estaba abierta.',
          'Inconclusive readings stay unverified. We never repeat a write to verify it. This snapshot cannot tell if the store was already open.',
          '无法可靠确认时标记为未确认，不重复请求开店。结果仅代表查询时的状态，无法判断之前是否已营业。')}</li>
      </ol>
      <div className="ao-legend">
        {(['pending', 'opened', 'closed', 'failed', 'unverified'] as const).map(value =>
          <span className="ao-badge" key={value} data-tone={value}>{states[value]}</span>)}
      </div>
      <p>{l('DRY RUN simula la selección sin contactar a DiDi. Las consultas de apertura no validan horarios especiales.',
        'DRY RUN simulates selection without contacting DiDi. Opening checks do not verify special hours.',
        '模拟运行不调用 DiDi。开店验证不核实特殊营业时间。')}</p>
    </details>
  </section>;
}

function Counts({ run, filter, choose }: { run: Summary; filter?: string; choose?: (key: string) => void }) {
  const { l, n } = useLabels();
  const items: Array<[string, string, number]> = [
    ['', l('Tiendas', 'Stores', '店铺'), run.totalShops],
    run.dryRun ? ['simulation', l('Simuladas', 'Simulated', '模拟'), run.shopsWouldOpen]
      : ['opened', legacy(run) ? l('Aceptadas', 'Accepted', '请求已接受') : l('Abiertas', 'Confirmed open', '确认营业'), run.shopsOpened],
    ['failed', l('Fallidas', 'Failed', '失败'), run.shopsFailed],
  ];
  if (!run.dryRun && active(run)) items.push(['pending', l('Pendientes de validar', 'Awaiting verification', '待验证'), run.shopsPendingVerification ?? 0]);
  if (!run.dryRun && !legacy(run)) items.push(['unverified', l('Sin confirmar', 'Unverified', '未确认'), run.shopsUnverified ?? 0]);
  items.push(['skipped', l('Omitidas', 'Skipped', '已跳过'), run.shopsSkippedEmergency + (run.shopsSkippedCrClosure ?? 0)]);
  return <span className="ao-counts">{items.map(([id, label, amount]) => {
    const content = <><span>{label}</span><b>{n(amount)}</b></>;
    const tone = legacy(run) || !amount ? '' : id;
    return choose
      ? <button key={id} type="button" data-tone={tone} aria-pressed={filter === id} onClick={() => choose(id)}>{content}</button>
      : <span key={id} data-tone={tone}>{content}</span>;
  })}</span>;
}

export function LastOpening({ run, toggle, expanded, beforeSplit }: { run: AutoOpenPool['lastExecution']; toggle: () => void; expanded: boolean; beforeSplit: boolean }) {
  const { l, phase, time } = useLabels();
  if (expanded) return null;
  if (!run) return <p className="ao-no-run">{l('Aún no hay ejecuciones registradas.', 'No runs recorded yet.', '暂无执行记录。')}</p>;
  return <button type="button" className="ao-last" onClick={toggle} aria-expanded={expanded}>
    <span className="ao-run-label"><strong>{l('Última ejecución', 'Latest run', '最近执行')} · {run.dryRun ? 'DRY RUN' : 'LIVE'}</strong>
      <span>{time(run.createdAt)} · {phase(run)}</span>
      {beforeSplit && <span>{l('Antes de separar OXXO', 'Before the OXXO split', 'OXXO 拆分前')}</span>}
      {legacy(run) && !run.dryRun && <span>{l('Sin validación posterior', 'No follow-up check', '未复查')}</span>}
    </span>
    {!active(run) && <Counts run={run} />}
    <span className="ao-link">{expanded ? l('Ocultar resultados', 'Hide results', '隐藏结果') : l('Ver resultados', 'View results', '查看结果')} {expanded ? '▴' : '▾'}</span>
  </button>;
}

// The parent is reconciled when each brand finishes. While running, use the
// brand checkpoints so the counters and the store rows advance together.
function checkpointTotals(run: AutoOpenExecution): Summary {
  if (!active(run) || !run.brandRuns?.length) return run;
  const totals = { ...run, totalShops: 0, shopsOpened: 0, shopsWouldOpen: 0, shopsFailed: 0,
    shopsSkippedEmergency: 0, shopsSkippedCrClosure: 0, shopsUnverified: 0, shopsPendingVerification: 0 };
  for (const brand of run.brandRuns) {
    totals.totalShops += brand.totalShops;
    totals.shopsOpened += brand.shopsOpened;
    totals.shopsWouldOpen += brand.shopsWouldOpen;
    totals.shopsFailed += brand.shopsFailed;
    totals.shopsSkippedEmergency += brand.shopsSkippedEmergency;
    totals.shopsSkippedCrClosure += brand.shopsSkippedCrClosure ?? 0;
    totals.shopsPendingVerification += brand.shopsPendingVerification ?? 0;
    totals.shopsUnverified += brand.shopsUnverified ?? 0;
  }
  return totals;
}

function ExecutionDetails({ poolId, run, initialFilter = '' }: { poolId: string; run: AutoOpenExecution; initialFilter?: string }) {
  const { l, n, reasons, states, time, phase } = useLabels();
  const [brandRunId, setBrand] = useState('');
  const [view, setView] = useState({ outcome: initialFilter, page: 1 });
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState(false);
  const [text, setText] = useState('');
  const [search, setSearch] = useState('');
  const old = legacy(run);
  const busy = active(run);
  const { outcome, page } = !busy && view.outcome === 'pending' ? { outcome: '', page: 1 } : view;
  const setPage = (next: number) => setView({ outcome, page: next });
  useEffect(() => {
    const timer = window.setTimeout(() => { setSearch(text.trim()); setView(prev => ({ ...prev, page: 1 })); }, 300);
    return () => window.clearTimeout(timer);
  }, [text]);
  const q = useQuery({
    queryKey: ['auto-open-results', poolId, run.id, brandRunId, outcome, search, page, busy],
    queryFn: () => integrationsApi.openResults(poolId, run.id, {
      page, search: search || undefined, brandRunId: brandRunId || undefined, outcome: outcome || undefined,
    }).then(res => res.data),
    enabled: !old,
    refetchInterval: busy ? 5000 : false,
  });
  const pick = (value: string) => setView({ outcome: value, page: 1 });
  const response = q.data;
  const download = async () => {
    setExporting(true);
    setExportError(false);
    try {
      const { data } = await client.get<Blob>(`/integrations/auto-open/pools/${poolId}/executions/${run.id}/results.xlsx`, {
        params: { brandRunId: brandRunId || undefined, outcome: outcome || undefined, search: search || undefined },
        responseType: 'blob',
      });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(data);
      link.download = 'Auto-Open-' + run.id + '.xlsx';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch {
      setExportError(true);
    } finally {
      setExporting(false);
    }
  };
  const previous = run.brandRuns?.length ? run.brandRuns : run.logs?.brands ?? [];
  const hasCR = run.shopsSkippedCrClosure != null;
  const runs = run.brandRuns ?? [];
  const noApp = runs.filter(b => b.errorMessage === 'No active application linked');
  const totals = checkpointTotals(run);
  const resolved = (totals.dryRun ? totals.shopsWouldOpen : totals.shopsOpened) + totals.shopsFailed
    + totals.shopsSkippedEmergency + (totals.shopsSkippedCrClosure ?? 0)
    + (totals.shopsUnverified ?? 0) + (totals.shopsPendingVerification ?? 0) / 2;
  const progress = busy && !run.verificationStartedAt && runs.length && totals.totalShops
    ? Math.min(99, Math.floor(100 * resolved / totals.totalShops)) : run.progressPercent;
  const totalPages = Math.max(1, Math.ceil((response?.total ?? 0) / 25));
  const retry = <button type="button" className="btn btn-ghost btn-sm" onClick={() => q.refetch()}>{l('Reintentar', 'Retry', '重试')}</button>;
  const options = [
    ['', l('Todos los resultados', 'All results', '所有结果')],
    ['issues', l('Incidencias y sin confirmar', 'Failures and unverified', '失败和未确认')],
    ...(run.dryRun ? [['simulation', states.simulation]] : [
      ...(busy || outcome === 'pending' ? [['pending', states.pending]] : []),
      ['opened', states.opened], ['unverified', states.unverified],
      ['request_failed', states.failed], ['closed', states.closed],
    ]),
    ['failed', l('Todas las fallidas', 'All failures', '所有失败')], ['configuration', states.configuration],
    ['skipped', l('Todas las omitidas', 'All skipped', '所有跳过')], ['emergency', states.emergency],
    ...(hasCR ? [['cr', states.cr]] : []),
  ];
  return <>
    {busy && <p role="status">{phase(run)} · {run.verificationStartedAt
      ? l('Aperturas terminadas', 'Opening attempts complete', '开店请求结束')
      : run.brandsCompleted + '/' + run.totalBrands + ' ' + l('marcas', 'brands', '品牌')} {run.currentBrand} · {progress}%</p>}
    {run.errorMessage && (old || run.status === 'failed') && <p className="ao-warning">{run.errorMessage}</p>}
    {!old && <small className="ao-hint">{l('Totales de la ejecución. Elige un resultado para filtrar las tiendas.',
      'Run totals. Select a result to filter stores.', '执行总数。选择结果以筛选店铺。')}</small>}
    <Counts run={totals} filter={outcome} choose={old ? undefined : pick} />
    {old ? <>
      <p className="ao-note">{run.dryRun
        ? l('Simulación anterior sin detalle por tienda.', 'Earlier simulation without store details.', '早期模拟没有店铺明细。')
        : l('Esta ejecución es anterior a la validación. DiDi aceptó las solicitudes indicadas, pero no se consultó el estado después. Solo se conservan los errores registrados.',
        'This run predates verification. Accepted requests have no follow-up reading. Only recorded errors are available.',
        '此执行早于状态验证。请求被接受后未复查，仅保留已记录的错误。')}</p>
      <div className="ao-legacy">{previous.map((b, i) => (
        <div key={i}><strong>{b.brandName}</strong>{' · '}
          {n(run.dryRun ? b.shopsWouldOpen : b.shopsOpened)} {run.dryRun ? l('simuladas', 'simulated', '模拟') : l('aceptadas', 'accepted', '已接受')}
          {' · '}{n(b.shopsFailed ?? 0)} {l('fallidas', 'failed', '失败')}
          {' · '}{n(b.shopsSkippedEmergency ?? 0)} {l('por emergencia', 'emergency', '紧急状态')}
          {b.shopsSkippedCrClosure ? ' · CR ' + n(b.shopsSkippedCrClosure) : ''}
          <div>{'errorMessage' in b ? b.errorMessage : 'error' in b ? b.error : null}</div>
          {!!b.shopErrors?.length && <details><summary>{l('Errores registrados', 'Recorded errors', '错误记录')}</summary>
            {b.shopErrors.map(e => <p key={e.shopId}>{e.shopId} · {e.appShopId} — {e.error}</p>)}</details>}
        </div>
      ))}</div>
    </> : <>
      {run.dryRun && <p className="ao-note">{l('Simulación. No se enviaron aperturas a DiDi.', 'Simulation. No requests sent to DiDi.', '仅模拟，未发送开店请求。')}</p>}
      {!!noApp.length && <details className="ao-warning">
        <summary>{l('Marcas sin aplicación activa', 'Brands without an active app', '没有有效应用的品牌')} ({noApp.length})</summary>
        {noApp.map(b =>
          <div key={b.id}>{b.brandName} · {n(b.totalShops)} {l('tiendas', 'stores', '店铺')}</div>)}
      </details>}
      {runs.filter(b => b.errorMessage && b.errorMessage !== 'No active application linked' && !b.shopsFailed && !b.shopsUnverified).map(b =>
        <p key={b.id} className="ao-warning">{b.brandName} — {b.errorMessage}</p>)}
      <div className="ao-filters">
        <input type="search" className="form-input" value={text} onChange={e => setText(e.target.value)}
          maxLength={120} placeholder={l('Tienda, Shop ID o AppShopID', 'Store, Shop ID or AppShopID', '店铺、Shop ID 或 AppShopID')}
          aria-label={l('Buscar tienda', 'Find store', '查找店铺')}/>
        <select className="form-select" value={brandRunId} aria-label={l('Marca', 'Brand', '品牌')}
          onChange={e => { setBrand(e.target.value); setPage(1); }}>
          <option value="">{l('Todas las marcas', 'All brands', '所有品牌')}</option>
          {runs.map(b => <option key={b.id} value={b.id}>{b.brandName}</option>)}
        </select>
        <select className="form-select" value={outcome} onChange={e => pick(e.target.value)} aria-label={l('Resultado', 'Result', '结果')}>
          {options.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => {
          setBrand(''); setText(''); setSearch(''); pick('');
        }}>{l('Limpiar', 'Clear', '清除')}</button>
      </div>
      {!busy && !!response?.total && <div className="ao-run-picker ao-export">
        <button type="button" className="btn btn-ghost btn-sm" onClick={download}
          disabled={exporting || q.isFetching || search !== text.trim()}>
          {exporting ? l('Preparando Excel…', 'Preparing Excel…', '正在准备 Excel…')
            : l('Descargar Excel', 'Download Excel', '下载 Excel')} · {n(response.total)}
        </button>
        <small>{l('Incluye todas las páginas del filtro actual.', 'Includes all pages matching the filters.', '包括符合条件的所有页面。')}</small>
        {exportError && <span role="alert">{l('No se pudo generar el archivo.', 'Could not create the file.', '无法生成文件。')}</span>}
      </div>}
      {q.isError ? <p role="alert">{l('No se pudo cargar el detalle.', 'Unable to load results.', '无法加载明细。')} {retry}</p>
        : !response ? <p role="status">{l('Cargando resultados…', 'Loading results…', '加载中…')}</p>
        : <>
          {response.data.length ? <div className="ao-table-wrap" tabIndex={0}>
            <table className="ao-table">
              <thead><tr>
                <th>{l('Resultado', 'Result', '结果')}</th><th>{l('Tienda', 'Store', '店铺')}</th>
                <th>{l('Marca', 'Brand', '品牌')}</th><th>{l('Validación', 'Evidence', '验证')}</th>
                <th>{l('Hora del registro', 'Local time', '本地时间')}</th>
              </tr></thead>
              <tbody>{response.data.map((r: AutoOpenShopResult) =>
                <tr key={r.brandRunId + r.shopId}>
                  <td><span className="ao-badge" data-tone={r.outcome}>{states[r.outcome]}</span></td>
                  <td><strong>{r.shopName || r.appShopId}</strong><small>Shop ID {r.shopId}</small><small>AppShopID {r.appShopId}</small></td>
                  <td>{r.brandRun.brandName}</td>
                  <td>{reasons[r.reason] ?? r.reason}{r.code && <small>{r.reason === 'guard' ? 'Tequila' : 'DiDi'} · {r.code}</small>}</td>
                  <td>{time(r.recordedAt)}</td>
                </tr>)}</tbody>
            </table>
          </div> : <p role="status" className="ao-note">{busy && !search && !brandRunId && !outcome
            ? l('Esperando el primer lote…', 'Waiting for the first batch…', '正在等待首批结果…')
            : l('No hay resultados para esta selección.', 'No matching results.', '没有匹配的结果。')}</p>}
          <div className="ao-pages">
            <span>{n(response.total)} {l('tiendas', 'stores', '店铺')}</span>
            <button type="button" className="btn btn-ghost btn-sm" disabled={page === 1} onClick={() => setPage(page - 1)}>{l('Anterior', 'Previous', '上一页')}</button>
            <span>{page} / {totalPages}</span>
            <button type="button" className="btn btn-ghost btn-sm" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>{l('Siguiente', 'Next', '下一页')}</button>
          </div>
        </>}
    </>}
  </>;
}

// Fetch the linked run by ID even after it has left the first 20 history entries.
export function LinkedOpeningReport({ pools, splitAt }: { pools: AutoOpenPool[]; splitAt?: string }) {
  const { l, time, phase } = useLabels();
  const [params, setParams] = useSearchParams();
  const pool = params.get('poolId') ?? '';
  const execution = params.get('executionId') ?? '';
  const filter = params.get('outcome') === 'issues' ? 'issues' : '';
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  const valid = uuid.test(pool) && uuid.test(execution);
  const query = useQuery({
    queryKey: ['auto-open-linked', pool, execution],
    queryFn: ({ signal }) => client.get<AutoOpenExecution>(`/integrations/auto-open/pools/${pool}/executions/${execution}`, { signal })
      .then(response => response.data),
    enabled: valid,
    retry: false,
    refetchInterval: q => q.state.data && active(q.state.data) ? 5000 : false,
  });
  if (!execution) return null;
  const run = query.data;
  const source = pools.find(p => p.id === pool);
  const close = () => {
    const next = new URLSearchParams(params);
    ['poolId', 'executionId', 'outcome'].forEach(k => next.delete(k));
    setParams(next, { replace: true });
  };
  return <section className="card ao-results ao-linked">
    <div className="ao-run-picker">
      <h3>{l('Ejecución del aviso', 'Run from notification', '通知中的执行记录')}
        {source && ' · ' + (run && beforeMexicoSplit(source, run.createdAt, splitAt)
          ? l('México antes de separar OXXO', 'Mexico before the OXXO split', '墨西哥（OXXO 拆分前）') : source.name)}
      </h3>
      {run && <strong>{time(run.createdAt)} · {run.dryRun ? 'DRY RUN' : 'LIVE'} · {phase(run)}</strong>}
      <button type="button" className="btn btn-ghost btn-sm" onClick={close}>{l('Cerrar detalle', 'Close report', '关闭详情')}</button>
    </div>
    <small>{execution}</small>
    {!valid || query.isError ? <p role="alert">{l('No se pudo abrir esta ejecución.', 'Could not open this run.', '无法打开此执行记录。')}</p>
      : run ? <ExecutionDetails key={run.id + filter} poolId={pool} run={run} initialFilter={filter} />
      : <p role="status">{l('Consultando resultados…', 'Loading results…', '正在查询结果…')}</p>}
  </section>;
}

export function OpeningHistory({ pool, splitAt }: { pool: AutoOpenPool; splitAt?: string }) {
  const { l, time, phase } = useLabels();
  const qc = useQueryClient();
  const [selected, setSelected] = useState('');
  const [page, setPage] = useState(1);
  const q = useQuery({
    queryKey: ['auto-open-executions', pool.id, page],
    queryFn: () => integrationsApi.listExecutions(pool.id, page).then(r => r.data as { data: AutoOpenExecution[]; total: number }),
    refetchInterval: query => query.state.data?.data.some(active) ? 5000 : 60_000,
  });
  const runs = q.data?.data ?? [];
  const run = runs.find(e => e.id === selected) ?? runs[0];
  return <section className="auto-open-history ao-results">
    <div className="ao-run-picker">
      <h3>{l('Resultados por tienda', 'Store results', '店铺结果')} · {run && beforeMexicoSplit(pool, run.createdAt, splitAt)
        ? l('México antes de separar OXXO', 'Mexico before the OXXO split', '墨西哥（OXXO 拆分前）') : pool.name}</h3>
      {run && <select className="form-select" value={run.id} aria-label={l('Ejecución', 'Run', '执行')}
        onChange={e => setSelected(e.target.value)}>
        {runs.map(e => <option key={e.id} value={e.id}>{time(e.createdAt)} · {e.dryRun ? 'DRY RUN' : 'LIVE'} · {phase(e)}</option>)}
      </select>}
      {page > 1 && <button className="btn btn-ghost btn-sm" type="button" onClick={() => { setSelected(''); setPage(page - 1); }}>{l('Más recientes', 'Newer', '较新')}</button>}
      {(q.data?.total ?? 0) > page * 20 && <button className="btn btn-ghost btn-sm" type="button" onClick={() => { setSelected(''); setPage(page + 1); }}>{l('Más antiguas', 'Older', '较早')}</button>}
      <button type="button" className="btn btn-ghost btn-sm" disabled={q.isFetching}
        onClick={() => {
          void q.refetch();
          void qc.invalidateQueries({ queryKey: ['auto-open-results', pool.id] });
          void qc.invalidateQueries({ queryKey: ['auto-open-pools'] });
        }}>{l('Actualizar', 'Refresh', '刷新')}</button>
    </div>
    {q.isError ? <p role="alert">{l('Error al consultar el historial.', 'History unavailable.', '无法加载历史。')}</p>
      : q.isLoading ? <p>{l('Consultando historial…', 'Loading history…', '加载历史…')}</p>
      : run ? <ExecutionDetails key={run.id} poolId={pool.id} run={run}/>
      : <p className="ao-note">{l('Todavía no se ha ejecutado este grupo. Aquí verás los resultados por tienda.', 'This pool has not run yet. Store results will appear here.', '此组尚未执行，店铺结果将在此显示。')}</p>}
  </section>;
}
