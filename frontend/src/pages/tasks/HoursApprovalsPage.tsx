import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { isAxiosError } from 'axios';
import Topbar from '../../components/layout/Topbar';
import { useT } from '../../i18n';
import { useAuth } from '../../auth/AuthContext';
import { hasPermission } from '../../auth/permissions';
import {
  hoursApprovalsApi as api, type ApprovalDetail, type ApprovalMode, type ApprovalRow,
  type ApprovalStatus, type HoursApprovalAccess, type HoursPeople,
} from '../../api/hoursApprovals';
import { useHoursApprovalAccess } from './useHoursApprovalAccess';
import { useHoursUi } from './hours-ui';
import { defaultZone, describeTiming, wallClock } from './hours-time';
import { HoursCalendar } from './HoursCalendar';
import { HoursCoverage, HoursDetails } from './HoursDetails';
import './special-hours.css';
import './hours-workspace.css';
import './hours-approvals.css';

const labels = {
  intro: ['Revisa las solicitudes pendientes y consulta los envíos anteriores.', 'Review pending requests and check past submissions.', '审核待处理申请并查看过往提交。'],
  directIntro: ['Las nuevas solicitudes se procesan sin aprobación. Las pendientes todavía necesitan revisión.', 'New requests go through without approval. Pending requests still need review.', '新申请无需审批。待处理的申请仍须审核。'],
  direct: ['Sin aprobación', 'No approval required', '无需审批'],
  directReview: ['Envío directo', 'Direct submission', '直接提交'],
  ownIntro: ['Consulta el estado de tus solicitudes y los comentarios de revisión.', 'Track your requests and review comments.', '跟踪你的申请和审核意见。'],
  observerIntro: ['Consulta las solicitudes y las decisiones del equipo.', 'Follow requests and decisions across the team.', '查看团队的申请和审核决定。'],
  back: ['Volver a la bandeja', 'Back to requests', '返回申请列表'],
  inbox: ['Solicitudes', 'Requests', '申请'],
  pending: ['Pendientes', 'Pending', '待审核'],
  approved: ['Aprobadas', 'Approved', '已批准'],
  rejected: ['Rechazadas', 'Rejected', '已拒绝'],
  expired: ['Vencidas', 'Expired', '已过期'],
  all: ['Todas', 'All', '全部'],
  mine: ['Mis solicitudes', 'My requests', '我的申请'],
  status: ['Estado', 'Status', '状态'],
  request: ['Solicitud', 'Request', '申请'],
  applicant: ['Solicitante', 'Requested by', '申请人'],
  fileDownload: ['Descargar Excel original', 'Download original Excel', '下载原始 Excel 文件'],
  fileRetention: ['El Excel original se conserva 15 días desde la carga. Si se requiere aprobación, el plazo es de hasta 24 horas.', 'The original Excel file is kept for 15 days after upload. If approval is required, reviewers have up to 24 hours.', '原始 Excel 文件自上传起保留 15 天。如需审批，审批期限最长为 24 小时。'],
  fileUntil: ['Disponible hasta', 'Available until', '有效期至'],
  fileExpired: ['Excel vencido', 'Excel file expired', 'Excel 文件已过期'],
  fileUnavailable: ['Excel no disponible', 'Excel file unavailable', 'Excel 文件不可用'],
  fileMissing: ['El Excel ya no está disponible o no tienes acceso. Actualiza la página.', 'The file is no longer available or you no longer have access. Refresh the page.', '文件不可用或你已无权访问，请刷新页面。'],
  fileError: ['No se pudo descargar el Excel. Inténtalo de nuevo.', 'Could not download the Excel file. Try again.', '无法下载 Excel 文件，请重试。'],
  search: ['Buscar por archivo, marca o solicitante', 'Search by file, brand or requester', '搜索文件、品牌或申请人'],
  dispatch: ['Ejecución solicitada', 'Requested timing', '申请执行时间'],
  decision: ['Revisión', 'Review', '审核'],
  until: ['Límite de revisión', 'Review deadline', '审核截止时间'],
  empty: ['No hay solicitudes con estos filtros.', 'No requests match these filters.', '没有符合筛选条件的申请。'],
  error: ['No se pudieron cargar los datos. Verifica tu acceso y vuelve a intentar.', 'Could not load data. Check your access and try again.', '无法加载数据。请检查权限并重试。'],
  failed: ['No se pudo guardar. Actualiza los datos antes de intentarlo de nuevo.', 'Could not save. Refresh before trying again.', '无法保存。请刷新后重试。'],
  cancel: ['Cancelar', 'Cancel', '取消'],
  open: ['Ver detalle', 'View details', '查看详情'],
  review: ['Revisar', 'Review', '审核'],
  simulation: ['Simulación', 'Simulation', '模拟'],
  combined: ['Permanente y especial', 'Weekly and special', '每周及特殊日期'],
  onlyPending: ['En espera de otra persona. Nadie puede aprobar su propia solicitud.', 'Waiting for another reviewer. You cannot approve your own request.', '等待他人审核。不能批准自己的申请。'],
  noReviewer: ['Se necesita otro revisor. Un superadministrador puede asignarlo en Configurar responsables.', 'A different reviewer is needed. A super admin can assign one under Manage reviewers.', '需要其他审核人。超级管理员可在“管理审批人”中指定。'],
  viewOnly: ['Solo las personas designadas para aprobar pueden tomar una decisión.', 'Only designated approvers can decide.', '仅指定的审核人可以决定。'],
  skipped: ['Tiendas omitidas en la validación', 'Stores skipped during validation', '验证时跳过的门店'],
  absent: ['El detalle del Excel ya no está disponible. Se conserva el historial de la solicitud.', 'The spreadsheet details are no longer available. The request history is retained.', '表格详情已不可用，申请记录仍保留。'],
  expiredInfo: ['El plazo terminó sin aprobación. Para continuar, presenta una nueva solicitud.', 'The deadline passed without approval. Submit a new request to proceed.', '未在截止前批准。请重新提交申请。'],
  tasks: ['Tareas generadas', 'Resulting tasks', '已创建的任务'],
  note: ['Comentario opcional', 'Optional comment', '备注（选填）'],
  reason: ['Motivo del rechazo (obligatorio)', 'Reason for rejection (required)', '拒绝原因（必填）'],
  acknowledge: ['Revisé todas las tiendas, horarios y cierres, incluso los ocultos por filtros.', 'I reviewed all stores, hours and closures, including filtered rows.', '已审核所有门店、营业时间和停业安排，包括被筛选隐藏的行。'],
  approve: ['Aprobar', 'Approve', '批准'],
  reject: ['Rechazar', 'Reject', '拒绝'],
  confirmReject: ['Confirmar rechazo', 'Confirm rejection', '确认拒绝'],
  confirmLive: ['Aprobar y enviar a DiDi', 'Approve and send to DiDi', '批准并发送至 DiDi'],
  confirmLater: ['Aprobar y programar', 'Approve and schedule', '批准并安排执行'],
  confirmTest: ['Aprobar simulación', 'Approve simulation', '批准模拟'],
  local: ['Simulación. No se enviarán cambios a DiDi.', 'Simulation. No changes will be sent to DiDi.', '模拟模式。不会向 DiDi 发送任何更改。'],
  decisionInfo: ['La decisión abarca todas las marcas y tiendas de esta solicitud.', 'Your decision applies to all brands and stores in this request.', '该决定适用于此次申请中的所有品牌和门店。'],
  declined: ['Solicitud rechazada. No se crearon tareas.', 'Request rejected. No tasks created.', '申请已拒绝，未创建任务。'],
  accepted: ['Aprobación registrada. Revisa el resultado de cada tarea.', 'Approved. Check each task for its outcome.', '已批准。请查看每个任务的执行结果。'],
  none: ['Sin asignar', 'Not assigned', '未分配'],
  reviewer: ['Puede aprobar', 'Can approve', '可批准'],
  observer: ['Solo consulta', 'View only', '仅查看'],
  assigned: ['Solo personas asignadas', 'Assigned people only', '仅已分配的用户'],
  member: ['Persona', 'Person', '用户'],
  permission: ['Acceso a solicitudes de otras personas', 'Access to other requests', '他人申请的访问权限'],
  personSearch: ['Buscar por nombre o correo', 'Search by name or email', '按姓名或邮箱搜索'],
  rights: ['Los revisores pueden aprobar o rechazar solicitudes ajenas. Quienes tienen solo consulta ven el historial sin tomar decisiones.', 'Reviewers can approve or reject other people’s requests. Viewers can see the history without making decisions.', '审核人可批准或拒绝他人的申请。查看者可查看记录，但不能作决定。'],
  super: ['Para aprobar, incluso un superadministrador debe estar designado como revisor.', 'Even a super admin must be listed as a reviewer to approve.', '超级管理员也必须被指定为审核人才能批准。'],
  noTeam: ['Las solicitudes que requieran aprobación quedarán pendientes hasta que haya revisores.', 'Requests that need approval will remain pending until a reviewer is assigned.', '需要审批的申请将保持待处理状态，直至指定审核人。'],
  oneReviewer: ['Cuando se requiera aprobación, el único revisor necesitará a otra persona que apruebe sus solicitudes.', 'When approval is required, a sole reviewer needs someone else to approve their requests.', '需要审批时，唯一的审核人须由其他人审批其本人的申请。'],
  save: ['Guardar cambios', 'Save changes', '保存更改'],
  changes: ['Cambios sin guardar', 'Unsaved changes', '未保存的更改'],
  discard: ['Descartar cambios', 'Discard changes', '放弃更改'],
  saved: ['Accesos actualizados.', 'Access updated.', '权限已更新。'],
  noPeople: ['No hay personas que coincidan.', 'No matching people.', '没有匹配的用户。'],
  current: ['Tú', 'You', '你'],
} as const;

const singular = {
  direct: labels.direct,
  pending: ['Pendiente', 'Pending', '待审核'],
  approved: ['Aprobada', 'Approved', '已批准'],
  rejected: ['Rechazada', 'Rejected', '已拒绝'],
  expired: ['Vencida', 'Expired', '已过期'],
} as const;
function useCopy() {
  const { lang, locale, t } = useHoursUi();
  const index = lang === 'es' ? 0 : lang === 'en' ? 1 : 2;
  const l = (key: keyof typeof labels) => labels[key][index];
  const stamp = (iso: string) => new Date(iso).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
  const timing = (row: ApprovalRow) => row.scheduleAt
    ? describeTiming(row.scheduleAt, row.timeZone || defaultZone, locale)
    : t(row.status === 'direct' ? 'On confirmation' : 'After approval');
  const scope = (row: ApprovalRow) => row.weekly && row.special ? l('combined') : t(row.weekly ? 'Permanent hours' : 'Special dates');
  return { l, t, stamp, scope, timing, locale, statusLabel: (s: ApprovalStatus) => singular[s][index] };
}

function errorMessage(error: unknown, fallback: string) {
  const message = isAxiosError(error) ? error.response?.data?.message : undefined;
  return typeof message === 'string' && message ? message : fallback;
}

function LoadError({ retry }: { retry: () => void }) {
  const { l, t } = useCopy();
  return <div role="alert" className="ha-note ha-error">
    {l('error')} <button className="btn btn-ghost" onClick={retry}>{t('Refresh')}</button>
  </div>;
}

function Badge({ row }: { row: ApprovalRow }) {
  const { l, statusLabel } = useCopy();
  return <div className="ha-tags">
    <span className={'ha-badge ha-' + row.status}>{statusLabel(row.status)}</span>
    {row.simulation && <span className="ha-badge ha-sim">{l('simulation')}</span>}
  </div>;
}

function OriginalFile({ row }: { row: ApprovalRow }) {
  const { l, t, stamp } = useCopy();
  const deadline = Date.parse(row.fileExpiresAt);
  const [expired, setExpired] = useState(() => !(deadline > Date.now()));
  useEffect(() => {
    if (expired) return;
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [deadline, expired]);

  const download = useMutation({
    retry: false,
    networkMode: 'always',
    gcTime: 0,
    mutationFn: async () => {
      if (deadline <= Date.now()) { setExpired(true); return; }
      const file = await api.file(row.id);
      if (!file.size || /json|html/i.test(file.type)) throw new Error('Invalid spreadsheet response');
      const link = document.createElement('a');
      const name = row.filename.split(/[\\/]/).pop() ?? '';
      link.download = /\.xlsx$/i.test(name) ? name : 'Tequila-' + row.id + '.xlsx';
      link.href = URL.createObjectURL(file);
      window.setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
      link.click();
    },
  });
  const status = isAxiosError(download.error) ? download.error.response?.status : undefined;
  const ended = expired || status === 410;
  const until = Number.isFinite(deadline) && <time dateTime={row.fileExpiresAt}>{stamp(row.fileExpiresAt)}</time>;
  return <div className="ha-original">
    {ended ? <small>{l('fileExpired')}{until && <> · {until}</>}</small> :
      !row.fileAvailable ? <small>{l('fileUnavailable')}</small> : <>
      <button type="button" disabled={download.isPending} onClick={() => download.mutate()}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>
        {download.isPending ? t('Downloading…') : l('fileDownload')}
        <span className="sr-only"> · {row.filename}</span>
      </button>
      <small>{l('fileUntil')} {until}</small>
      {download.isError && <small role="alert">{l(status === 403 || status === 404 ? 'fileMissing' : 'fileError')}</small>}
    </>}
  </div>;
}

function Pager({ page, pages, onPage }: { page: number; pages: number; onPage: (n: number) => void }) {
  const { t } = useCopy();
  if (pages <= 1 && page <= 1) return null;
  return <div className="ha-pager">
    <button className="btn btn-ghost" disabled={page <= 1} onClick={() => onPage(page - 1)}>{t('Previous')}</button>
    {t('Page {n} of {total}', { n: page, total: Math.max(pages, 1) })}
    <button className="btn btn-ghost" disabled={page >= pages} onClick={() => onPage(page + 1)}>{t('Next')}</button>
  </div>;
}


const statuses = ['pending', 'approved', 'direct', 'rejected', 'expired', 'all'] as const;
type StatusFilter = typeof statuses[number];

function Inbox({ access, accountId, mine, query, setQuery }: {
  access: HoursApprovalAccess; accountId: string; mine: boolean; query: string; setQuery: (v: string) => void;
}) {
  const { l, t, stamp, scope, timing, locale } = useCopy();
  const text = useT();
  const [params, setParams] = useSearchParams();
  const wanted = params.get('status');
  const direct = access.approvalRequired === false;
  const status = statuses.find(s => s === wanted) ?? (mine || direct ? 'all' : 'pending');
  const page = Math.max(1, Math.min(100000, Number.parseInt(params.get('page') ?? '1', 10) || 1));
  const [search, setSearch] = useState(query.trim());
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 300);
    return () => clearTimeout(timer);
  }, [query]);
  const filters = { page, status, search: search || undefined, mine: mine || undefined };
  const list = useQuery({
    queryKey: ['hours-approvals', accountId, 'list', filters],
    queryFn: () => api.list(filters),
    retry: false, staleTime: 0, gcTime: 0, refetchInterval: 30_000,
  });
  function change(next: { status?: StatusFilter; mine?: boolean; page?: number }) {
    const updated = new URLSearchParams(params);
    if (next.status) updated.set('status', next.status);
    if (next.mine !== undefined) {
      if (next.mine) updated.set('mine', 'true');
      else updated.delete('mine');
    }
    if (next.page && next.page > 1) updated.set('page', String(next.page));
    else updated.delete('page');
    setParams(updated, { replace: true });
  }
  function detailLink(id: string) {
    const updated = new URLSearchParams(params);
    updated.set('request', id);
    return '?' + updated.toString();
  }
  const result = list.isError ? undefined : list.data;
  const canDecide = (row: ApprovalRow) => row.status === 'pending' && access.canReview && row.canDecide && row.requester.id !== accountId;
  const total = result && Object.values(result.counts).reduce((n, count) => n + count, 0);
  const pages = result ? Math.ceil(result.total / result.limit) : 0;
  return <>
    <header className="ha-heading">
      <div><h1>{text('nav.hoursRequests')}</h1><p>{l(direct ? 'directIntro' : access.canReview ? 'intro' : access.canViewAll ? 'observerIntro' : 'ownIntro')} {l('fileRetention')}</p></div>
      {access.canManage && <Link className="btn btn-ghost" to="?people=true">{t('Manage reviewers')}</Link>}
    </header>
    {!direct && access.canSubmit && !access.hasReviewer && <p className="ha-note">{l('noReviewer')}</p>}
    <section className="ha-panel" aria-label={l('inbox')}>
      <div className="ha-tabs" role="group" aria-label={l('status')}>
        {statuses.map(s => <button key={s} aria-pressed={s === status} onClick={() => change({ status: s })}>
          {l(s)} <span>{(s === 'all' ? total : result?.counts[s])?.toLocaleString(locale) ?? '–'}</span>
        </button>)}
      </div>
      <div className="ha-controls">
        <input className="form-input" type="search" maxLength={100} value={query} placeholder={l('search')} aria-label={l('search')}
          onChange={e => { setQuery(e.target.value); if (page !== 1) change({ page: 1 }); }} />
        {access.canViewAll && <label><input type="checkbox" checked={mine}
          onChange={e => change({ mine: e.target.checked, status: e.target.checked || direct ? 'all' : 'pending' })} />{l('mine')}</label>}
        <button className="btn btn-ghost" disabled={list.isFetching} onClick={() => void list.refetch()}>{t('Refresh')}</button>
      </div>
      {list.isError ? <LoadError retry={() => void list.refetch()} />
        : !result || query.trim() !== search ? <p role="status" className="ha-empty">{t('Loading…')}</p>
        : !result.data.length ? <p role="status" className="ha-empty">{l('empty')}</p>
        : <div className="ha-scroll"><table className="ha-table ha-inbox">
          <thead><tr><th>{l('request')}</th><th>{l('applicant')}</th><th>{l('dispatch')}</th>
            <th>{l('decision')}</th><th>{l('status')}</th><th><span className="sr-only">{l('open')}</span></th></tr></thead>
          <tbody>{result.data.map(row => <tr key={row.id}>
            <td><Link className="ha-file" to={detailLink(row.id)}>{row.filename}</Link>
              <small>{scope(row)} · {t('{n} stores', { n: row.shops })}</small>
              <small>{row.brands.slice(0, 2).join(', ')}{row.brands.length > 2 && ' +' + (row.brands.length - 2)}</small>
              <OriginalFile row={row}/></td>
            <td data-column={l('applicant')}>{row.requester.name}<small>{stamp(row.createdAt)}</small></td>
            <td data-column={l('dispatch')}>{timing(row)}</td>
            <td data-column={l('decision')}>{row.status === 'direct' ? l('directReview') : row.reviewer?.name || (row.status === 'pending' ? l('until') : '—')}
              {row.reviewedAt && row.status !== 'direct' ? <small>{stamp(row.reviewedAt)}</small> : row.status === 'pending' && <small>{stamp(row.expiresAt)}</small>}</td>
            <td><Badge row={row}/></td>
            <td><Link className={'btn ' + (canDecide(row) ? 'btn-primary' : 'btn-ghost')}
              to={detailLink(row.id)}>{l(canDecide(row) ? 'review' : 'open')}</Link></td>
          </tr>)}</tbody>
        </table></div>}
      {result && <Pager page={page} pages={pages} onPage={n => change({ page: n })}/>}
    </section>
  </>;
}

function People({ accountId }: { accountId: string }) {
  const { l, t } = useCopy();
  const qc = useQueryClient();
  const key = ['hours-approvals', accountId, 'people'];
  const data = useQuery({ queryKey: key, queryFn: api.people, retry: false, staleTime: 0, gcTime: 0,
    refetchOnWindowFocus: false, refetchOnReconnect: false });
  const save = useMutation({
    mutationFn: api.savePeople,
    onSuccess: next => {
      qc.setQueryData(key, next);
      void qc.invalidateQueries({ queryKey: ['hours-approval-access'] });
      void qc.invalidateQueries({ queryKey: ['hours-approvals', accountId, 'list'] });
    },
  });
  return <>
    <header className="ha-heading"><div><h1>{t('Manage reviewers')}</h1><p>{l('rights')}</p><p>{l('super')}</p></div></header>
    {data.isError ? <LoadError retry={() => void data.refetch()}/> : !data.data ? <p>{t('Loading…')}</p> :
      <TeamEditor key={data.data.version} accountId={accountId} team={data.data} saving={save.isPending}
        onSave={save.mutate} onEdit={save.reset}/>}
    {save.isSuccess && <p className="ha-note ha-ok" role="status">{l('saved')}</p>}
    {save.error && <div className="ha-note ha-error" role="alert">{errorMessage(save.error, l('failed'))}
      <button className="btn btn-ghost" onClick={() => { save.reset(); void data.refetch(); }}>{t('Refresh')}</button></div>}
  </>;
}

function TeamEditor({ accountId, team, onSave, onEdit, saving }: {
  accountId: string; team: HoursPeople; onSave: (input: Parameters<typeof api.savePeople>[0]) => void;
  onEdit: () => void; saving: boolean;
}) {
  const { l } = useCopy();
  const [query, setQuery] = useState('');
  const [onlyTeam, setOnlyTeam] = useState(false);
  const [edits, setEdits] = useState<Record<string, ApprovalMode>>({});
  const modeOf = (person: HoursPeople['people'][number]) => edits[person.id] ?? person.mode;
  const changes = team.people.filter(person => modeOf(person) !== person.mode).length;
  const ids = (mode: ApprovalMode) => team.people.filter(person => modeOf(person) === mode).map(person => person.id);
  const reviewerIds = ids('reviewer'), observerIds = ids('observer');
  const normalize = (v: string) => v.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const search = normalize(query.trim());
  const matches = team.people.filter(person => (!onlyTeam || modeOf(person) !== 'none')
    && normalize(person.name + ' ' + person.email).includes(search));
  return <section className="ha-panel">
    <div className="ha-controls">
      <input type="search" className="form-input" aria-label={l('personSearch')} placeholder={l('personSearch')}
        value={query} onChange={e => setQuery(e.target.value)}/>
      <label><input type="checkbox" checked={onlyTeam} onChange={e => setOnlyTeam(e.target.checked)}/>{l('assigned')}</label>
      <div>{l('reviewer')} <b>{reviewerIds.length}</b> · {l('observer')} <b>{observerIds.length}</b></div>
    </div>
    <div className="ha-scroll ha-people"><table className="ha-table">
      <thead><tr><th>{l('member')}</th><th>{l('permission')}</th></tr></thead>
      <tbody>{matches.map(person => <tr key={person.id} className={modeOf(person) !== person.mode ? 'ha-modified' : ''}>
        <td><strong>{person.name}</strong>{accountId === person.id && ' · ' + l('current')}<small>{person.email}</small></td>
        <td><select className="form-input" disabled={saving} aria-label={person.name + ' · ' + person.email}
          value={modeOf(person)} onChange={e => { onEdit(); setEdits({ ...edits, [person.id]: e.target.value as ApprovalMode }); }}>
          {(['none', 'observer', 'reviewer'] as const).map(mode => <option key={mode} value={mode}>{l(mode)}</option>)}
        </select></td>
      </tr>)}</tbody>
    </table>{!matches.length && <div className="ha-empty">{l('noPeople')}</div>}</div>
    {reviewerIds.length < 2 && <p className="ha-note">{l(reviewerIds.length === 0 ? 'noTeam' : 'oneReviewer')}</p>}
    <div className="ha-actions ha-save">
      {!!changes && <span>{l('changes')} · {changes}</span>}
      <button className="btn btn-ghost" disabled={saving || !changes} onClick={() => { setEdits({}); onEdit(); }}>{l('discard')}</button>
      <button className="btn btn-primary" disabled={saving || !changes}
        onClick={() => onSave({ version: team.version, reviewerIds, observerIds })}>{l('save')}</button>
    </div>
  </section>;
}


function Decision({ row, accountId, canReview }: { row: ApprovalDetail; accountId: string; canReview: boolean }) {
  const qc = useQueryClient();
  const { l, timing } = useCopy();
  const [action, setAction] = useState<'approve' | 'reject'>();
  const [comment, setComment] = useState('');
  const [checked, setChecked] = useState(false);
  const decision = useMutation({
    mutationFn: (next: 'approve' | 'reject') => api.decide(row.id, next, comment),
    retry: false,
    onSettled: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['hours-approvals', accountId] }),
        qc.invalidateQueries({ queryKey: ['hours-approval-access', accountId] }),
      ]);
    },
  });
  const pending = row.status === 'pending';
  const mine = row.requester.id === accountId;
  const actionable = pending && row.canDecide && canReview && !mine && !decision.isSuccess;
  const canApprove = !row.warning && !!row.groups.length;
  function choose(next?: 'approve' | 'reject') {
    setAction(next); setChecked(false); setComment(''); decision.reset();
  }
  const ready = actionable && !decision.isPending && (action === 'approve' ? canApprove && checked : !!comment.trim());
  return <>
    {decision.isSuccess && <p className="ha-note ha-ok" role="status">{l(decision.data.status === 'approved' ? 'accepted' : 'declined')}</p>}
    {decision.error && <p className="ha-note ha-error" role="alert">{errorMessage(decision.error, l('failed'))}</p>}
    {pending && !actionable && !decision.isSuccess && <p className="ha-note">{l(mine ? 'onlyPending' : 'viewOnly')}</p>}
    {actionable && <section className="ha-panel ha-decision">
      <h2>{l('decision')}</h2>
      <p>{l('decisionInfo')}</p>
      {action ? <>
        <label>{l(action === 'approve' ? 'note' : 'reason')}
          <textarea className="form-input" rows={3} maxLength={1000} value={comment} disabled={decision.isPending}
            required={action === 'reject'} onChange={e => setComment(e.target.value)}/>
        </label>
        {action === 'approve' && <>
          <strong>{l('dispatch')} · {timing(row)}</strong>
          <label className="ha-check"><input type="checkbox" checked={checked} disabled={decision.isPending}
            onChange={e => setChecked(e.target.checked)}/>{l('acknowledge')}</label>
        </>}
        <div className="ha-actions">
          <button className="btn btn-ghost" disabled={decision.isPending} onClick={() => choose()}>{l('cancel')}</button>
          <button className={action === 'reject' ? 'btn btn-danger' : 'btn btn-primary'} disabled={!ready}
            onClick={() => { if (ready) decision.mutate(action); }}>
            {l(action === 'reject' ? 'confirmReject' : row.simulation ? 'confirmTest' : row.scheduleAt ? 'confirmLater' : 'confirmLive')}
          </button>
        </div>
      </> : <div className="ha-actions">
        <button className="btn btn-danger" onClick={() => choose('reject')}>{l('reject')}</button>
        <button className="btn btn-primary" disabled={!canApprove} onClick={() => choose('approve')}>{l('approve')}</button>
      </div>}
    </section>}
  </>;
}

function Detail({ id, accountId, access }: { id: string; accountId: string; access: HoursApprovalAccess }) {
  const { l, t, stamp, scope, timing, locale } = useCopy();
  const { account } = useAuth();
  const text = useT();
  const query = useQuery({
    queryKey: ['hours-approvals', accountId, 'detail', id],
    queryFn: () => api.detail(id),
    retry: false, staleTime: 0, gcTime: 0,
    refetchInterval: q => {
      const row = q.state.data;
      if (row?.status === 'pending') return 60_000;
      if ((row?.status !== 'approved' && row?.status !== 'direct') || !row.tasks.some(task => ['pending', 'in_progress', 'scheduled'].includes(task.status))) return false;
      const untilStart = row.scheduleAt ? Date.parse(row.scheduleAt) - Date.now() : 0;
      return Math.max(20_000, Math.min(untilStart, 2_000_000_000));
    },
  });
  if (query.isError) return <LoadError retry={() => void query.refetch()}/>;
  const row = query.data;
  if (!row) return <p role="status">{t('Loading…')}</p>;
  const date = wallClock(Date.parse(row.scheduleAt || row.createdAt), row.timeZone || defaultZone).date;
  return <>
    <header className="ha-heading">
      <div><h1>{row.filename}</h1>
        <p>{scope(row)} · {t('Brands')} {row.brands.length.toLocaleString(locale)} · {t('{n} stores', { n: row.shops })}</p>
        <OriginalFile row={row}/>
        <small>{l('fileRetention')}</small>
      </div>
      <div className="ha-actions"><Badge row={row}/>
        <button className="btn btn-ghost" disabled={query.isFetching} onClick={() => void query.refetch()}>{t('Refresh')}</button>
      </div>
    </header>
    <section className="ha-panel ha-summary">
      <dl>
        <div><dt>{l('applicant')}</dt><dd><b>{row.requester.name}</b><small>{stamp(row.createdAt)}</small></dd></div>
        <div><dt>{l('dispatch')}</dt><dd>{timing(row)}</dd></div>
        <div>{row.status === 'direct' ? <><dt>{l('decision')}</dt><dd>{l('directReview')}</dd></> :
          row.reviewer ? <><dt>{l('decision')}</dt><dd><b>{row.reviewer.name}</b>
          {row.reviewedAt && <small>{stamp(row.reviewedAt)}</small>}</dd></> :
          <><dt>{l('until')}</dt><dd>{stamp(row.expiresAt)}</dd></>}</div>
      </dl>
      <div className="ha-brands">{row.brands.map((brand, i) => <span key={brand + i}>{brand}</span>)}</div>
      {row.comment && <p className="ha-comment">{row.comment}</p>}
    </section>
    {row.simulation && <p className="ha-note ha-sim">{l('local')}</p>}
    {row.status === 'expired' && <p className="ha-note">{l('expiredInfo')}</p>}
    {row.warning && <p className="ha-note ha-error" role="alert">{t(row.warning)}</p>}
    {!!row.skippedShops.length && <details className="ha-note">
      <summary>{l('skipped')} · {row.skippedShops.length.toLocaleString(locale)}</summary>
      <div className="ha-omitted">{row.skippedShops.map(s => s.cell + ' · ' + s.shopId).join('\n')}</div>
    </details>}
    {!!row.tasks.length && <section className="ha-panel">
      <h2 className="ha-section-title">{l('tasks')} · {row.tasks.length}</h2>
      <div className="ha-scroll"><table className="ha-table"><thead>
        <tr><th>{t('Brand')}</th><th>{t('Hours')}</th><th>{l('status')}</th></tr>
      </thead><tbody>{row.tasks.map(task => <tr key={task.id}>
        <td>{hasPermission(account, 'tasks.view') ? <Link className="ha-file" to={'/tasks/' + task.id}>{task.brand}</Link> : task.brand}</td>
        <td>{t(task.weekly ? 'Weekly hours' : 'Special dates')}</td>
        <td>{text('status.' + task.status)}</td>
      </tr>)}</tbody></table></div>
    </section>}
    {row.groups.length ? <section className="hours-panel ha-panel ha-preview">
      {row.status === 'pending' && <HoursCoverage groups={row.groups}/>}
      <HoursCalendar groups={row.groups} effectiveFrom={date}/>
      <HoursDetails preview={{ groups: row.groups, merchant: false }}/>
    </section> : !row.warning && <p className="ha-note">{l('absent')}</p>}
    <Decision row={row} accountId={accountId} canReview={access.canReview}/>
  </>;
}

export default function HoursApprovalsPage() {
  const { l, t } = useCopy();
  const text = useT();
  const access = useHoursApprovalAccess();
  const { account } = useAuth();
  const [params] = useSearchParams();
  const [query, setQuery] = useState('');
  const request = params.get('request');
  const manage = params.get('people') === 'true';
  const back = new URLSearchParams(params);
  back.delete('request'); back.delete('people');
  const backPath = '/tasks/hours-approvals' + (back.size ? '?' + back.toString() : '');
  const role = access.data;
  return <>
    <Topbar breadcrumb={[{ label: text('nav.hoursRequests'), href: backPath },
      ...(manage || request ? [{ label: manage ? t('Manage reviewers') : l('request') }] : [])]}/>
    <main className="main-content ha-main"><div className="ha-shell">
      {(manage || request) && <Link className="ha-back" to={backPath}>← {l('back')}</Link>}
      {access.isError ? <LoadError retry={() => void access.refetch()}/> :
        !role || !account ? <p role="status">{t('Loading…')}</p> :
        manage && role.canManage ? <People accountId={account.id}/> :
        request && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(request)
          ? <Detail key={request} id={request} accountId={account.id} access={role}/>
          : <Inbox access={role} accountId={account.id} mine={!role.canViewAll || params.get('mine') === 'true'}
              query={query} setQuery={setQuery}/>}
    </div></main>
  </>;
}
