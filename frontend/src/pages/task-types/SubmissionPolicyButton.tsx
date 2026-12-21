import { useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { useAuth } from '../../auth/AuthContext';
import { useLang, useT } from '../../i18n';
import {
  taskSubmissionPolicyApi as api, type SubmissionPolicyInput, type TaskSubmissionPolicy,
} from '../../api/taskSubmissionPolicy';
import './submission-policy.css';

const labels = {
  title: ['Permisos', 'Permissions', '权限'],
  who: ['¿Quién puede crear esta tarea?', 'Who can create this task?', '谁可以创建此任务？'],
  inherited: ['Acceso habitual', 'Default access', '默认权限'],
  inheritedInfo: ['Usar los permisos actuales de cada cuenta.', 'Use existing account permissions.', '沿用各账号现有权限。'],
  restricted: ['Restringir acceso', 'Restrict access', '限制权限'],
  restrictedInfo: ['Elegir secciones o personas.', 'Choose sections or people.', '选择部门或人员。'],
  scope: [
    'Se admiten los miembros directos de las secciones elegidas y las personas marcadas individualmente. Todos necesitan el permiso base para crear tareas. Los superadministradores siempre tienen acceso.',
    'Direct members of selected sections and individually selected people qualify. They still need permission to create tasks. Super admins always have access.',
    '所选部门的直属成员和单独勾选的人员均可创建，但仍需基础创建权限。超级管理员始终有权创建。'
  ],
  sections: ['Secciones', 'Sections', '部门'],
  people: ['Personas', 'People', '人员'],
  sectionsSearch: ['Buscar sección', 'Search sections', '搜索部门'],
  peopleSearch: ['Buscar por nombre, correo o sección', 'Search by name, email or section', '按姓名、邮箱或部门搜索'],
  selected: ['Solo selección', 'Selected only', '仅显示已选'],
  fromSection: ['Por sección', 'Via section', '通过部门'],
  noMatches: ['Sin coincidencias.', 'No matches.', '没有匹配结果。'],
  onlyAdmins: [
    'Sin secciones ni personas seleccionadas, solo los superadministradores podrán crear esta tarea.',
    'With no sections or people selected, only super admins can create this task.',
    '未选择任何部门或人员时，仅超级管理员可以创建此任务。'
  ],
  restore: [
    'Al guardar se eliminará la selección personalizada de secciones y personas.',
    'Saving will clear the custom selection of sections and people.',
    '保存将清除自定义部门和人员选择。'
  ],
  approval: ['Requerir aprobación de horarios', 'Require approval for business hours', '营业时间需要审批'],
  approvalOn: [
    'Otra persona autorizada deberá aprobar cada solicitud antes de que se envíe a DiDi.',
    'Another authorized person must approve each request before it is sent to DiDi.',
    '每份申请发送到 DiDi 前，须由另一位授权人员批准。'
  ],
  approvalOff: [
    'Los cambios se enviarán a DiDi sin revisión previa, de inmediato o a la hora programada.',
    'Changes will be sent to DiDi without review, immediately or at the scheduled time.',
    '更改将立即或按计划发送到 DiDi，无须审核。'
  ],
  pending: [
    'Solo afecta a solicitudes nuevas. Las pendientes siguen en revisión.',
    'Only new requests are affected. Pending requests still require review.',
    '仅影响新申请，待审核的申请仍需审核。'
  ],
  loadError: ['No se pudieron cargar los permisos.', 'Could not load permissions.', '无法加载权限。'],
  saveError: ['No se pudieron guardar los permisos. Inténtalo de nuevo.', 'Unable to save permissions. Please try again.', '无法保存权限，请重试。'],
  denied: ['Solo los superadministradores pueden configurar permisos.', 'Only super admins can manage permissions.', '仅超级管理员可以管理权限。'],
  conflict: [
    'Los permisos cambiaron mientras editabas. Recarga y vuelve a aplicar tus cambios.',
    'Permissions changed while you were editing. Reload and reapply your changes.',
    '编辑时权限已更改，请重新加载并重新应用你的更改。'
  ],
  refresh: ['Recargar', 'Reload', '重新加载'],
  saved: ['Permisos guardados', 'Permissions saved', '权限已保存'],
} as const;

function useLabels() {
  const { lang } = useLang();
  return (key: keyof typeof labels) => labels[key][lang === 'es' ? 0 : lang === 'en' ? 1 : 2];
}

type TaskRef = { id: string; name: string };

export default function SubmissionPolicyButton({ task }: { task: TaskRef }) {
  const { account } = useAuth();
  const [open, setOpen] = useState(false);
  const l = useLabels();
  if (!account?.roles.includes('super_admin')) return null;
  return <>
    <button type="button" className="btn btn-ghost btn-sm tt-policy-trigger" aria-haspopup="dialog"
      onClick={e => { e.stopPropagation(); setOpen(true); }}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <rect x="4" y="10" width="16" height="11" rx="2"/><path d="M7 10V7a5 5 0 0 1 10 0v3M12 14v3"/>
      </svg>
      {l('title')}<span className="sr-only"> · {task.name}</span>
    </button>
    {open && <PolicyDialog key={account.id + task.id} accountId={account.id} task={task} close={() => setOpen(false)}/>}
  </>;
}

function PolicyDialog({ task, accountId, close }: { task: TaskRef; accountId: string; close: () => void }) {
  const l = useLabels();
  const t = useT();
  const qc = useQueryClient();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  const [revision, setRevision] = useState(0);
  const key = ['task-submission-policy', accountId, task.id, revision];
  const query = useQuery({
    queryKey: key, queryFn: () => api.get(task.id), retry: false, gcTime: 0,
    refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  const save = useMutation({
    mutationFn: (body: SubmissionPolicyInput) => api.save(task.id, body),
    retry: false, gcTime: 0, networkMode: 'always',
    onSuccess: next => {
      qc.setQueryData(key, next);
      void qc.invalidateQueries({ queryKey: ['task-types'] });
      void qc.invalidateQueries({ queryKey: ['task-type', task.id] });
      void qc.invalidateQueries({ queryKey: ['hours-approval-access'] });
    },
  });
  const failure = query.error || save.error;
  const status = isAxiosError(failure) ? failure.response?.status : undefined;
  const blocked = status === 409 || status === 403;
  const reload = () => { save.reset(); setRevision(value => value + 1); };
  return <dialog ref={dialog} aria-labelledby={heading} className="modal tt-policy"
    onClick={e => e.stopPropagation()} onCancel={e => { e.preventDefault(); if (!save.isPending) close(); }}>
    <div className="modal-header">
      <h2 id={heading}>{l('title')} · {task.name}</h2>
      <button className="modal-close" type="button" aria-label={t('common.close')} disabled={save.isPending} onClick={close}>×</button>
    </div>
    {failure && <div role="alert" className="error-banner">
      {l(status === 403 ? 'denied' : status === 409 ? 'conflict' : query.isError ? 'loadError' : 'saveError')}
      {(query.isError || blocked) && <button type="button" className="btn btn-sm btn-ghost" onClick={reload}>{l('refresh')}</button>}
    </div>}
    {query.isFetching ? <p role="status">{t('common.loading')}</p> :
      query.isSuccess && <Editor key={query.data.version} policy={query.data} close={close} onSave={save.mutate}
        onEdit={save.reset} saving={save.isPending} saved={save.isSuccess} blocked={blocked}/>}
  </dialog>;
}

const normalize = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const toggle = (ids: string[], id: string) => ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id];
const same = (a: string[], b: string[]) => a.length === b.length && a.every(id => b.includes(id));

function Editor({ policy, close, onSave, onEdit, saving, saved, blocked }: {
  policy: TaskSubmissionPolicy; close: () => void; onSave: (body: SubmissionPolicyInput) => void;
  onEdit: () => void; saving: boolean; saved: boolean; blocked: boolean;
}) {
  const t = useT();
  const l = useLabels();
  const [restricted, setRestricted] = useState(policy.restricted);
  const [sectionIds, setSections] = useState(policy.sectionIds);
  const [accountIds, setAccounts] = useState(policy.accountIds);
  const [approvalRequired, setApproval] = useState(policy.approvalRequired);
  const [people, setPeople] = useState(false);
  const [search, setSearch] = useState('');
  const [selectedOnly, setSelectedOnly] = useState(false);
  const term = normalize(search.trim());
  const sectionNames = new Map(policy.sections.map(s => [s.id, s.name]));
  const choices = people ? policy.people.map(p => ({
    id: p.id, name: p.name, subtitle: [p.email, sectionNames.get(p.sectionId ?? '')].filter(Boolean).join(' · '),
    included: !!p.sectionId && sectionIds.includes(p.sectionId),
  })) : policy.sections.map(s => ({ ...s, subtitle: '', included: false }));
  const ids = people ? accountIds : sectionIds;
  const visible = choices.filter(c => (!selectedOnly || ids.includes(c.id)) && normalize(c.name + ' ' + c.subtitle).includes(term));
  const changed = policy.restricted !== restricted || policy.approvalRequired !== approvalRequired ||
    (restricted && (!same(sectionIds, policy.sectionIds) || !same(accountIds, policy.accountIds)));
  function switchTo(showPeople: boolean) {
    setPeople(showPeople); setSearch(''); setSelectedOnly(false);
  }
  function submit() {
    if (!changed || saving || blocked) return;
    onSave({ restricted, version: policy.version, sectionIds: restricted ? sectionIds : [],
      accountIds: restricted ? accountIds : [], approvalRequired });
  }
  return <>
    <fieldset disabled={saving || blocked} className="tt-policy-body">
      <legend>{l('who')}</legend>
      <div className="tt-policy-modes">
        {[false, true].map(custom => <label key={String(custom)} className={custom === restricted ? 'active' : ''}>
          <input type="radio" name="submission-mode" checked={restricted === custom}
            onChange={() => { onEdit(); setRestricted(custom); }}/>
          <span><strong>{l(custom ? 'restricted' : 'inherited')}</strong>
            <small>{l(custom ? 'restrictedInfo' : 'inheritedInfo')}</small></span>
        </label>)}
      </div>
      {restricted ? <>
        <p>{l('scope')}</p>
        <div className="tt-policy-picker">
          <div className="tt-policy-tabs">
            <button type="button" aria-pressed={!people} onClick={() => switchTo(false)}>{l('sections')} · {sectionIds.length}</button>
            <button type="button" aria-pressed={people} onClick={() => switchTo(true)}>{l('people')} · {accountIds.length}</button>
          </div>
          <div className="tt-policy-search">
            <input type="search" className="form-input" value={search} onChange={e => setSearch(e.target.value)}
              placeholder={l(people ? 'peopleSearch' : 'sectionsSearch')} aria-label={l(people ? 'peopleSearch' : 'sectionsSearch')}/>
            <label><input type="checkbox" checked={selectedOnly} onChange={e => setSelectedOnly(e.target.checked)}/>{l('selected')}</label>
          </div>
          <div key={String(people) + term + selectedOnly} className="tt-policy-list">
            {visible.map(choice => <label key={choice.id}>
              <input type="checkbox" checked={ids.includes(choice.id)}
                onChange={() => { onEdit(); (people ? setAccounts : setSections)(toggle(ids, choice.id)); }}/>
              <span>{choice.name}{choice.subtitle && <small>{choice.subtitle}</small>}</span>
              {choice.included && <em>{l('fromSection')}</em>}
            </label>)}
            {!visible.length && <p>{l('noMatches')}</p>}
          </div>
        </div>
        {!accountIds.length && !sectionIds.length && <p className="tt-policy-warning">{l('onlyAdmins')}</p>}
      </> : policy.restricted && <p className="tt-policy-warning">{l('restore')}</p>}
      {policy.businessHours && <div className="tt-policy-hours">
        <label><input type="checkbox" role="switch" checked={approvalRequired}
          onChange={e => { onEdit(); setApproval(e.target.checked); }}/><strong>{l('approval')}</strong></label>
        <p>{l(approvalRequired ? 'approvalOn' : 'approvalOff')} {l('pending')}</p>
      </div>}
    </fieldset>
    <div className="modal-footer">
      {saved && <span role="status">{l('saved')}</span>}
      <button type="button" className="btn btn-ghost" onClick={close} disabled={saving}>{t(saved ? 'common.close' : 'common.cancel')}</button>
      <button type="button" className="btn btn-primary" disabled={!changed || saving || blocked}
        onClick={submit}>{t(saving ? 'common.saving' : 'common.saveChanges')}</button>
    </div>
  </>;
}
