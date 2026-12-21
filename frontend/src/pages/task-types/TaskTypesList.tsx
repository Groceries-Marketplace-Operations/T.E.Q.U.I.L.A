import { useState, useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import Topbar from '../../components/layout/Topbar';
import Modal from '../../components/ui/Modal';
import Paginator from '../../components/ui/Paginator';
import { taskTypesApi } from '../../api';
import { useT } from '../../i18n';
import type { TaskType, TaskPriority, Section, Paginated } from '../../types';
import TaskPriorityBadge from '../../components/tasks/TaskPriorityBadge';
import WorkScheduleFields, { DEFAULT_WORK_SCHEDULE, workScheduleSummary } from './WorkScheduleFields';
import SubmissionPolicyButton from './SubmissionPolicyButton';
import './task-types.css';

const PlusIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
    <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
  </svg>
);

const LIMIT = 200;

export default function TaskTypesList() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const t = useT();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const [form, setForm] = useState({ name: '', description: '', sectionId: '', schedulable: false, defaultPriority: 'normal' as TaskPriority, ...DEFAULT_WORK_SCHEDULE });
  const [q, setQ] = useState('');
  const [dq, setDq] = useState('');
  const [page, setPage] = useState(1);

  useEffect(() => {
    const timer = setTimeout(() => { setDq(q); setPage(1); }, 300);
    return () => clearTimeout(timer);
  }, [q]);

  const params = { page, limit: LIMIT, ...(dq && { q: dq }) };

  const { data: result, isLoading } = useQuery<Paginated<TaskType>>({
    queryKey: ['task-types', params],
    queryFn: () => taskTypesApi.list(params).then(r => r.data as Paginated<TaskType>),
  });

  const types = result?.data ?? [];
  const total = result?.total ?? 0;
  const { data: managementOptions } = useQuery<{ sections: Section[] }>({
    queryKey: ['task-types', 'management-options'],
    queryFn: () => taskTypesApi.managementOptions().then(r => r.data),
  });
  const sections = managementOptions?.sections ?? [];
  const sectionId = sections.length === 1 ? sections[0].id : form.sectionId;

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault(); setSaving(true); setErr('');
    try {
      const res = await taskTypesApi.create({ ...form, sectionId });
      qc.invalidateQueries({ queryKey: ['task-types'] });
      setOpen(false);
      nav(`/task-types/${res.data.id}`);
    } catch (ex: unknown) {
      const e2 = ex as { response?: { data?: { message?: string } } };
      setErr(Array.isArray(e2.response?.data?.message) ? e2.response!.data!.message!.join(', ') : (e2.response?.data?.message ?? 'Error'));
    } finally { setSaving(false); }
  };

  const moveTaskType = async (taskType: TaskType, direction: -1 | 1) => {
    const siblings = types.filter(item => item.sectionId === taskType.sectionId);
    const index = siblings.findIndex(item => item.id === taskType.id);
    const target = siblings[index + direction];
    if (!target) return;

    setSaving(true);
    setErr('');
    try {
      const reordered = [...siblings];
      [reordered[index], reordered[index + direction]] = [reordered[index + direction], reordered[index]];
      await taskTypesApi.reorder(reordered.map((item, order) => ({ id: item.id, order })));
      await qc.invalidateQueries({ queryKey: ['task-types'] });
    } catch (ex: unknown) {
      const error = ex as { response?: { data?: { message?: string | string[] } } };
      const message = error.response?.data?.message;
      setErr(Array.isArray(message) ? message.join(', ') : (message ?? 'No se pudo actualizar el orden.'));
    } finally {
      setSaving(false);
    }
  };

  const subtitle = total === 1
    ? t('pages.taskTypesList.subtitle').replace('{total}', String(total))
    : t('pages.taskTypesList.subtitlePlural').replace('{total}', String(total));

  return (
    <>
      <Topbar breadcrumb={[{ label: t('nav.taskTypes') }]} />
      <main className="main-content">
        <div className="page-header tt-page-header">
          <div className="page-header-info">
            <h1>{t('pages.taskTypesList.title')}</h1>
            <p>{subtitle}</p>
          </div>
          <button className="btn btn-primary" onClick={() => setOpen(true)} disabled={sections.length === 0}>
            <PlusIcon /> {t('pages.taskTypesList.newTaskType')}
          </button>
        </div>

        <div className="tt-overview">
          <div><strong>{total}</strong><span>{t('taskTiming.types')}</span></div>
          <div><strong>{types.filter(type => type.active).length}</strong><span>{t('taskTiming.active')}</span></div>
          <div><strong>{types.filter(type => type.deliveryMinutes).length}</strong><span>{t('taskTiming.configured')}</span></div>
        </div>

        {sections.length === 1 && (
          <div className="alert alert-info" style={{ marginBottom: 16 }}>
            <strong>{t('pages.taskTypesList.managedArea')}:</strong> {sections[0].name}.{' '}
            {t('pages.taskTypesList.managedAreaHint')}
          </div>
        )}

        <div className="toolbar" style={{ marginBottom: 16 }}>
          <input
            className="form-input"
            placeholder={t('pages.taskTypesList.searchPlaceholder')}
            value={q}
            onChange={e => setQ(e.target.value)}
            style={{ maxWidth: 280 }}
          />
          <span className="text-muted text-sm">Usa las flechas de cada tarjeta para ordenar las tareas dentro de su sección.</span>
        </div>

        {err && !open && <div className="error-banner" style={{ marginBottom: 16 }}>{err}</div>}

        {isLoading ? (
          <p className="text-muted">{t('common.loading')}</p>
        ) : types.length === 0 ? (
          <div className="empty-state">
            <h3>{t('pages.taskTypesList.noTaskTypesFound')}</h3>
            <p>{dq ? t('pages.taskTypesList.noTaskTypesHintSearch') : t('pages.taskTypesList.noTaskTypesHint')}</p>
          </div>
        ) : (
          <>
          <div className="tt-card-grid">
            {types.map(tp => (
              <div key={tp.id} className="card tt-type-card" style={{ cursor: 'pointer' }}
                onClick={() => nav(`/task-types/${tp.id}`)}
                onMouseOver={e => (e.currentTarget.style.boxShadow = 'var(--shadow-sm)')}
                onMouseOut={e => (e.currentTarget.style.boxShadow = 'none')}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 10 }}>
                  <div style={{ fontWeight: 700, fontSize: '0.95rem', color: tp.active === false ? 'var(--text-muted)' : undefined }}>{tp.name}</div>
                  <div style={{ display: 'flex', gap: 5 }}>
                    <TaskPriorityBadge priority={tp.defaultPriority} />
                    {tp.schedulable && (
                      <span style={{ fontSize: '0.68rem', fontWeight: 700, padding: '2px 7px', borderRadius: 999, background: 'var(--blue-bg)', color: 'var(--blue)' }}>
                        {t('pages.taskTypesList.schedulable')}
                      </span>
                    )}
                    {tp.active === false && (
                      <span style={{ fontSize: '0.68rem', fontWeight: 700, padding: '2px 7px', borderRadius: 999, background: 'rgba(180,40,40,0.12)', color: 'var(--red)' }}>
                        {t('pages.taskTypesList.hidden')}
                      </span>
                    )}
                  </div>
                </div>
                {tp.description && <p className="text-muted text-sm">{tp.description}</p>}
                <div style={{ marginTop: 12, display: 'flex', gap: 16, fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                  <span>{tp._count?.stepDefinitions ?? tp.stepDefinitions?.length ?? 0} {t('common.steps')}</span>
                  <span>{tp._count?.formFields ?? tp.formFields?.length ?? 0} {t('common.fields')}</span>
                  <span>{tp._count?.tasks ?? 0} {t('common.tasks')}</span>
                </div>
                <div style={{ marginTop: 8, fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                  {t('pages.taskTypesList.sectionLabel')}: {tp.section?.name ?? '—'}
                </div>
                <div className={`tt-card-sla ${tp.deliveryMinutes ? 'is-active' : ''}`}>
                  <span className="tt-card-sla__icon">◷</span>
                  <span>{workScheduleSummary(tp, t)}</span>
                </div>
                <div style={{ marginTop: 12, display: 'flex', gap: 6 }}>
                  {(() => {
                    const siblings = types.filter(item => item.sectionId === tp.sectionId);
                    const index = siblings.findIndex(item => item.id === tp.id);
                    return <>
                      <button
                        type="button"
                        className="btn btn-ghost"
                        aria-label={`Subir ${tp.name}`}
                        disabled={saving || index <= 0}
                        onClick={event => { event.stopPropagation(); void moveTaskType(tp, -1); }}
                      >↑</button>
                      <button
                        type="button"
                        className="btn btn-ghost"
                        aria-label={`Bajar ${tp.name}`}
                        disabled={saving || index < 0 || index >= siblings.length - 1}
                        onClick={event => { event.stopPropagation(); void moveTaskType(tp, 1); }}
                      >↓</button>
                    </>;
                  })()}
                  <SubmissionPolicyButton task={tp}/>
                </div>
              </div>
            ))}
          </div>
          <Paginator page={page} total={total} limit={LIMIT} onChange={setPage} />
          </>
        )}
      </main>

      {open && (
        <Modal title={t('pages.taskTypesList.modalTitle')} onClose={() => setOpen(false)}
          footer={<>
            <button className="btn btn-ghost" onClick={() => setOpen(false)}>{t('common.cancel')}</button>
            <button className="btn btn-primary" onClick={handleCreate} disabled={saving}>
              {saving ? t('pages.taskTypesList.creating') : t('common.createConfigure')}
            </button>
          </>}
        >
          {err && <div className="error-banner">{err}</div>}
          <form onSubmit={handleCreate}>
            <div className="form-group">
              <label className="form-label">{t('pages.taskTypesList.nameLabel')}</label>
              <input className="form-input" placeholder="Shop Onboarding" value={form.name}
                onChange={e => setForm(f => ({ ...f, name: e.target.value }))} required />
            </div>
            <div className="form-group">
              <label className="form-label">{t('pages.taskTypesList.descriptionLabel')}</label>
              <textarea className="form-textarea" placeholder="Describe this workflow…" value={form.description}
                onChange={e => setForm(f => ({ ...f, description: e.target.value }))} />
            </div>
            <div className="form-group">
              <label className="form-label">{t('pages.taskTypesList.sectionFormLabel')}</label>
              <select className="form-select" value={sectionId} onChange={e => setForm(f => ({ ...f, sectionId: e.target.value }))} required disabled={sections.length === 1}>
                <option value="">{t('pages.taskTypesList.sectionPlaceholder')}</option>
                {sections.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </div>
            <div className="form-check">
              <input type="checkbox" id="schedulable" checked={form.schedulable}
                onChange={e => setForm(f => ({ ...f, schedulable: e.target.checked }))} />
              <label htmlFor="schedulable" style={{ fontSize: '0.83rem', cursor: 'pointer' }}>
                {t('pages.taskTypesList.schedulableCheck')}
              </label>
            </div>
            <div className="form-group">
              <label className="form-label" htmlFor="task-type-default-priority">{t('taskTiming.defaultPriority')}</label>
              <select id="task-type-default-priority" className="form-select" value={form.defaultPriority}
                onChange={event => setForm(current => ({ ...current, defaultPriority: event.target.value as TaskPriority }))}>
                {(['low', 'normal', 'high', 'urgent'] as const).map(level =>
                  <option key={level} value={level}>{t(`taskTiming.priority.${level}`)}</option>)}
              </select>
              <p className="form-hint">{t('taskTiming.defaultPriorityHint')}</p>
            </div>
            <WorkScheduleFields value={form} onChange={patch => setForm(current => ({ ...current, ...patch }))} />
          </form>
        </Modal>
      )}
    </>
  );
}
