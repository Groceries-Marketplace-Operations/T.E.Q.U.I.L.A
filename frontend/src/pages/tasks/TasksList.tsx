import { useState, useEffect, useCallback } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import Topbar from '../../components/layout/Topbar';
import Modal from '../../components/ui/Modal';
import Paginator from '../../components/ui/Paginator';
import SearchableSelect from '../../components/ui/SearchableSelect';
import StatusBadge from '../../components/ui/StatusBadge';
import { tasksApi } from '../../api';
import { useAuth } from '../../auth/AuthContext';
import { canStartTask } from '../../auth/permissions';
import { useT, useLang } from '../../i18n';
import { hoursLabel } from './hours-ui';
import { HoursRetryBadge } from './HoursRetry';
import { hoursRetryState } from './hours-retry';
import type { Account, Country, Task, TaskStatus, Paginated } from '../../types';
import TaskPriorityBadge from '../../components/tasks/TaskPriorityBadge';
import './tasks-list.css';

const LIMIT = 25;

const SearchIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>
  </svg>
);

export default function TasksList() {
  const nav = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const qc = useQueryClient();
  const { account } = useAuth();
  const t = useT();
  const {lang}=useLang();
  const typeLabel=(value:string)=>value==='🧪 Business Hours Update'?hoursLabel(value,lang):value;
  const searchableSelectCopy = {
    clearLabel: t('common.clearSelection'),
    moreResultsLabel: t('common.moreSearchResults'),
  };
  const canReassign = account?.roles.some(role => role === 'admin' || role === 'super_admin') ?? false;
  const canCreate = canStartTask(account);
  const sectionFilterStorageKey = account ? `tequila.tasks.section-filter.${account.id}` : null;
  const urlQuery = searchParams.get('q') ?? '';
  const [q, setQ] = useState(urlQuery);
  const dq = urlQuery.trim();
  const parsedPage = Number.parseInt(searchParams.get('page') ?? '1', 10);
  const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
  const requestedStatus = searchParams.get('status') ?? '';
  const statusF = ['scheduled', 'pending', 'assigned', 'in_progress', 'blocked', 'failed', 'done'].includes(requestedStatus)
    ? requestedStatus as TaskStatus : '';
  const brandF = searchParams.get('brandId') ?? '';
  const countryF = (searchParams.get('country') ?? '') as Country | '';
  const taskTypeF = searchParams.get('taskTypeId') ?? '';
  const requestedPriority = searchParams.get('priority') ?? '';
  const priorityF = ['low', 'normal', 'high', 'urgent'].includes(requestedPriority)
    ? requestedPriority as Task['priority'] : '';
  const sectionF = searchParams.get('sectionId') ?? '';
  const assignedToF = searchParams.get('assignedToId') ?? '';
  const createdByF = searchParams.get('createdById') ?? '';
  const updateFilters = useCallback((updates: Record<string, string | null>) => {
    setSearchParams(current => {
      const next = new URLSearchParams(current);
      Object.entries(updates).forEach(([key, value]) => {
        if (value) next.set(key, value); else next.delete(key);
      });
      next.delete('page');
      return next;
    }, { replace: true });
  }, [setSearchParams]);
  const setPage = (value: number) => setSearchParams(current => {
    const next = new URLSearchParams(current);
    if (value > 1) next.set('page', String(value)); else next.delete('page');
    return next;
  });
  const setStatusF = (value: string) => updateFilters({ status: value });
  const setBrandF = (value: string) => updateFilters({ brandId: value });
  const setCountryF = (value: string) => updateFilters({ country: value });
  const setTaskTypeF = (value: string) => updateFilters({ taskTypeId: value });
  const setPriorityF = (value: string) => updateFilters({ priority: value });
  const setSectionF = (value: string) => updateFilters({ sectionId: value });
  const taskListHref = `${location.pathname}${location.search}`;
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkBpoId, setBulkBpoId] = useState('');
  const [bulkError, setBulkError] = useState('');
  const [bulkNotice, setBulkNotice] = useState('');

  const STATUSES: { value: TaskStatus | ''; labelKey: string }[] = [
    { value: '', labelKey: 'pages.tasksList.statusAll' },
    { value: 'scheduled', labelKey: 'pages.tasksList.statusScheduled' },
    { value: 'pending', labelKey: 'pages.tasksList.statusPending' },
    { value: 'assigned', labelKey: 'pages.tasksList.statusAssigned' },
    { value: 'in_progress', labelKey: 'pages.tasksList.statusInProgress' },
    { value: 'blocked', labelKey: 'pages.tasksList.statusBlocked' },
    { value: 'failed', labelKey: 'pages.tasksList.statusFailed' },
    { value: 'done', labelKey: 'pages.tasksList.statusDone' },
  ];

  useEffect(() => { setQ(urlQuery); }, [urlQuery]);
  useEffect(() => {
    if (q.trim() === urlQuery) return;
    const timer = window.setTimeout(() => updateFilters({ q: q.trim() }), 300);
    return () => window.clearTimeout(timer);
  }, [q, urlQuery, updateFilters]);
  useEffect(() => {
    if (!sectionFilterStorageKey || sectionF) return;
    const storedSection = localStorage.getItem(sectionFilterStorageKey);
    if (storedSection) updateFilters({ sectionId: storedSection });
  }, [sectionFilterStorageKey, sectionF, updateFilters]);

  const { data: filterOptions } = useQuery({
    queryKey: ['tasks', 'filter-options'],
    queryFn: () => tasksApi.filterOptions().then(r => r.data),
  });
  const sections = filterOptions?.sections ?? [];
  const brands = filterOptions?.brands ?? [];
  const countries = filterOptions?.countries ?? [];
  const taskTypes = filterOptions?.taskTypes ?? [];
  const assignees = filterOptions?.assignees ?? [];
  const creators = filterOptions?.creators ?? [];
  const activeSectionF = !filterOptions || !sectionF || sections.some(section => section.id === sectionF)
    ? sectionF
    : '';

  useEffect(() => {
    if (filterOptions && sectionF && !activeSectionF && sectionFilterStorageKey) {
      localStorage.removeItem(sectionFilterStorageKey);
    }
  }, [filterOptions, sectionF, activeSectionF, sectionFilterStorageKey]);

  const params = {
    page, limit: LIMIT,
    ...(dq      && { q: dq }),
    ...(statusF && { status: statusF }),
    ...(brandF && { brandId: brandF }),
    ...(activeSectionF && { sectionId: activeSectionF }),
    ...(countryF && { country: countryF }),
    ...(taskTypeF && { taskTypeId: taskTypeF }),
    ...(priorityF && { priority: priorityF }),
    ...(assignedToF && { assignedToId: assignedToF }),
    ...(createdByF && { createdById: createdByF }),
  };

  const { data: result, dataUpdatedAt, isLoading } = useQuery<Paginated<Task>>({
    queryKey: ['tasks', params],
    queryFn: () => tasksApi.list(params).then(r => r.data as Paginated<Task>),
    refetchInterval: query => query.state.data?.data.some(task =>
      ['pending', 'in_progress'].includes(task.status) &&
      (task.hoursRetry || task.taskType?.name === '🧪 Business Hours Update')) ? 15_000 : false,
  });

  const tasks = result?.data ?? [];
  const total = result?.total ?? 0;
  const { data: bpoResult } = useQuery<{ data: Account[] }>({
    queryKey: ['tasks', 'assignable-bpos'],
    queryFn: () => tasksApi.assignableBpos().then(response => response.data),
    enabled: canReassign,
  });
  const bpoAccounts = bpoResult?.data ?? [];

  const bulkReassign = useMutation({
    mutationFn: () => tasksApi.bulkReassign([...selectedIds], bulkBpoId),
    onSuccess: response => {
      const summary = response.data as { reassigned: number; unchanged: number; skipped: number; failed: number };
      setBulkNotice(t('pages.tasksList.bulkResult')
        .replace('{reassigned}', String(summary.reassigned))
        .replace('{unchanged}', String(summary.unchanged))
        .replace('{skipped}', String(summary.skipped))
        .replace('{failed}', String(summary.failed)));
      setBulkOpen(false);
      setBulkBpoId('');
      setSelectedIds(new Set());
      qc.invalidateQueries({ queryKey: ['tasks'] });
    },
    onError: (reason: unknown) => {
      const message = (reason as { response?: { data?: { message?: string | string[] } } }).response?.data?.message;
      setBulkError(Array.isArray(message) ? message.join(', ') : message ?? t('pages.tasksList.bulkError'));
    },
  });

  const activeStepFor = (tk: Task) => {
    const sorted = [...(tk.stepInstances ?? [])].sort(
      (a, b) => (a.stepDefinition?.order ?? 0) - (b.stepDefinition?.order ?? 0),
    );
    const active = sorted.find(s => s.status === 'pending' || s.status === 'in_progress' || s.status === 'blocked');
    return active?.stepDefinition?.name ?? null;
  };
  const activeHumanStepsFor = (tk: Task) => (tk.stepInstances ?? []).filter(step =>
    ['pending', 'in_progress', 'blocked'].includes(step.status)
    && step.stepDefinition?.executionType !== 'automatic',
  );
  const assignedBposFor = (tk: Task) => {
    const names = [...new Set(activeHumanStepsFor(tk).map(step => step.assignedTo?.name).filter(Boolean))];
    return names.join(', ') || '—';
  };
  const eligibleVisibleIds = tasks.filter(task => activeHumanStepsFor(task).length > 0).map(task => task.id);
  const allVisibleSelected = eligibleVisibleIds.length > 0 && eligibleVisibleIds.every(id => selectedIds.has(id));
  const toggleSelected = (taskId: string) => setSelectedIds(previous => {
    const next = new Set(previous);
    if (next.has(taskId)) next.delete(taskId); else next.add(taskId);
    return next;
  });
  const toggleVisible = () => setSelectedIds(previous => {
    const next = new Set(previous);
    if (allVisibleSelected) eligibleVisibleIds.forEach(id => next.delete(id));
    else eligibleVisibleIds.forEach(id => next.add(id));
    return next;
  });
  const activeFilterCount = [q.trim(), statusF, activeSectionF, brandF, countryF, taskTypeF, priorityF, assignedToF, createdByF].filter(Boolean).length;
  const resultStart = total === 0 ? 0 : ((page - 1) * LIMIT) + 1;
  const resultEnd = Math.min(page * LIMIT, total);
  const clearFilters = () => {
    setQ('');
    if (sectionFilterStorageKey) localStorage.removeItem(sectionFilterStorageKey);
    setSearchParams(new URLSearchParams(), { replace: true });
  };

  return (
    <>
      <Topbar breadcrumb={[{ label: t('nav.tasks') }]} />
      <main className="main-content tasks-list-page">
        <div className="page-header">
          <div className="page-header-info">
            <h1>{t('pages.tasksList.title')}</h1>
            <p>
              {statusF
                ? t('pages.tasksList.subtitleFiltered').replace('{total}', String(total)).replace('{status}', t(STATUSES.find(status => status.value === statusF)?.labelKey ?? 'pages.tasksList.statusAll'))
                : t('pages.tasksList.subtitle').replace('{total}', String(total))}
            </p>
          </div>
          {canCreate && (
            <button className="btn btn-primary" onClick={() => nav('/tasks/new')}>
              <span aria-hidden="true">＋</span>{t('pages.tasksList.createTask')}
            </button>
          )}
        </div>

        <section className="tasks-filter-card" aria-label={t('pages.tasksList.filtersTitle')}>
          <div className="tasks-filter-heading">
            <div>
              <strong>{t('pages.tasksList.filtersTitle')}</strong>
              <span>{t('pages.tasksList.filtersHint')}</span>
            </div>
            {activeFilterCount > 0 && (
              <button className="btn btn-ghost btn-sm" type="button" onClick={clearFilters}>
                {t('pages.tasksList.clearFilters')} · {activeFilterCount}
              </button>
            )}
          </div>

          <div className="tasks-filter-grid">
            <label className="tasks-filter-field tasks-filter-search">
              <span>{t('common.search')}</span>
              <div className="search-wrap">
                <SearchIcon />
                <input
                  type="search"
                  placeholder={t('pages.tasksList.searchPlaceholder')}
                  value={q}
                  onChange={event => setQ(event.target.value)}
                />
              </div>
            </label>
            <div className="tasks-filter-field">
              <span>{t('pages.tasksList.sectionFilter')}</span>
              <SearchableSelect
                {...searchableSelectCopy}
                value={activeSectionF}
                options={sections.map(section => ({ value: section.id, label: section.name }))}
                onChange={value => {
                  setSectionF(value);

                  if (sectionFilterStorageKey) {
                    if (value) localStorage.setItem(sectionFilterStorageKey, value);
                    else localStorage.removeItem(sectionFilterStorageKey);
                  }
                }}
                placeholder={t('pages.tasksList.sectionAll')}
                searchPlaceholder={t('pages.tasksList.typeToFindSection')}
                emptyMessage={t('pages.tasksList.noSectionsFound')}
                ariaLabel={t('pages.tasksList.sectionFilter')}
              />
            </div>
            <div className="tasks-filter-field">
              <span>{t('pages.tasksList.brandFilter')}</span>
              <SearchableSelect
                {...searchableSelectCopy}
                value={brandF}
                options={brands.map(brand => ({
                  value: brand.id,
                  label: brand.brandName,
                  description: `${brand.country} · ${brand.brandId}`,
                  keywords: brand.brandId,
                }))}
                onChange={brandId => {
                  setBrandF(brandId);

                }}
                placeholder={t('pages.tasksList.typeToFindBrand')}
                searchPlaceholder={t('pages.tasksList.typeToFindBrand')}
                emptyMessage={t('pages.tasksList.noBrandsFound')}
                ariaLabel={t('pages.tasksList.brandFilter')}
              />
            </div>
            <div className="tasks-filter-field">
              <span>{t('pages.tasksList.countryFilter')}</span>
              <SearchableSelect
                {...searchableSelectCopy}
                value={countryF}
                options={countries.map(country => ({
                  value: country,
                  label: t(`pages.tasksList.country${country}`),
                  keywords: country,
                }))}
                onChange={value => {
                  setCountryF(value as Country | '');

                }}
                placeholder={t('pages.tasksList.countryAll')}
                searchPlaceholder={t('pages.tasksList.countryAll')}
                emptyMessage={t('pages.tasksList.noFilterOptions')}
                ariaLabel={t('pages.tasksList.countryFilter')}
              />
            </div>
            <div className="tasks-filter-field">
              <span>{t('pages.tasksList.taskTypeFilter')}</span>
              <SearchableSelect
                {...searchableSelectCopy}
                value={taskTypeF}
                options={taskTypes.map(taskType => ({
                  value: taskType.id,
                  label: typeLabel(taskType.name),
                  description: taskType.section?.name,
                  keywords: [taskType.name,taskType.section?.name].join(' '),
                }))}
                onChange={value => {
                  setTaskTypeF(value);

                }}
                placeholder={t('pages.tasksList.taskTypeAll')}
                searchPlaceholder={t('pages.tasksList.taskTypeAll')}
                emptyMessage={t('pages.tasksList.noFilterOptions')}
                ariaLabel={t('pages.tasksList.taskTypeFilter')}
              />
            </div>
            {[
              { key: 'assignedToId', label: 'assignedToFilter', placeholder: 'assignedToAll', value: assignedToF, people: assignees },
              { key: 'createdById', label: 'createdByFilter', placeholder: 'createdByAll', value: createdByF, people: creators },
            ].map(filter => <div className="tasks-filter-field" key={filter.key}>
              <span>{t(`pages.tasksList.${filter.label}`)}</span>
              <SearchableSelect
                {...searchableSelectCopy}
                value={filter.value}
                options={filter.people.map(person => ({ value: person.id, label: person.name, description: person.email, keywords: person.email }))}
                onChange={value => updateFilters({ [filter.key]: value })}
                placeholder={t(`pages.tasksList.${filter.placeholder}`)}
                searchPlaceholder={t(`pages.tasksList.${filter.placeholder}`)}
                emptyMessage={t('pages.tasksList.noFilterOptions')}
                ariaLabel={t(`pages.tasksList.${filter.label}`)}
              />
            </div>)}
            <div className="tasks-filter-field">
              <span>{t('taskTiming.priorityFilter')}</span>
              <SearchableSelect
                {...searchableSelectCopy}
                value={priorityF}
                options={(['low', 'normal', 'high', 'urgent'] as const).map(level => ({
                  value: level,
                  label: t(`taskTiming.priority.${level}`),
                }))}
                onChange={value => { setPriorityF(value as Task['priority'] | ''); }}
                placeholder={t('taskTiming.allPriorities')}
                searchPlaceholder={t('taskTiming.allPriorities')}
                emptyMessage={t('pages.tasksList.noFilterOptions')}
                ariaLabel={t('taskTiming.priorityFilter')}
              />
            </div>
          </div>

          <div className="tasks-status-filter" role="group" aria-label={t('pages.tasksList.statusFilter')}>
            <span>{t('pages.tasksList.statusFilter')}</span>
            <div>
            {STATUSES.map(s => (
              <button key={s.value} type="button" aria-pressed={statusF === s.value} className={`tasks-status-chip${statusF === s.value ? ' is-active' : ''}`}
                onClick={() => { setStatusF(s.value as TaskStatus | ''); }}>
                {t(s.labelKey)}
              </button>
            ))}
            </div>
          </div>
        </section>

        <div className="tasks-results-bar" aria-live="polite">
          <span>{t('pages.tasksList.showingResults')
            .replace('{start}', String(resultStart))
            .replace('{end}', String(resultEnd))
            .replace('{total}', String(total))}</span>
          {activeFilterCount > 0 && <small>{t('pages.tasksList.filteredResults')}</small>}
        </div>

        {canReassign && selectedIds.size > 0 && <div className="alert" style={{
          marginBottom: 14,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          borderColor: 'var(--amber-border)',
          background: 'var(--amber-bg)',
          color: 'var(--amber-text)',
        }}>
          <div><strong>{selectedIds.size}</strong> {t('pages.tasksList.selectedTasks')}</div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-ghost btn-sm" onClick={() => setSelectedIds(new Set())}>{t('common.cancel')}</button>
            <button className="btn btn-primary btn-sm" onClick={() => { setBulkError(''); setBulkOpen(true); }}>
              {t('pages.tasksList.reassignSelected')}
            </button>
          </div>
        </div>}
        {bulkNotice && <div className="alert alert-info" style={{ marginBottom: 14 }}>
          {bulkNotice}
          <button className="btn btn-ghost btn-sm" style={{ marginLeft: 10 }} onClick={() => setBulkNotice('')}>×</button>
        </div>}

        <div className="table-wrap tasks-table-wrap">
          <table className="tasks-table">
            <thead>
              <tr>
                {canReassign && <th style={{ width: 38 }}>
                  <input type="checkbox" aria-label={t('pages.tasksList.selectVisible')} checked={allVisibleSelected} onChange={toggleVisible} />
                </th>}
                <th>{t('pages.tasksList.colBrand')}</th>
                <th>{t('pages.tasksList.colTaskType')}</th>
                <th>{t('pages.tasksList.colStatus')}</th>
                <th>{t('taskTiming.priority')}</th>
                <th>{t('pages.tasksList.colActiveStep')}</th>
                <th>{t('taskTiming.deadline')}</th>
                {canReassign && <th>{t('pages.tasksList.colAssignedBpo')}</th>}
                <th>{t('pages.tasksList.colCreatedBy')}</th>
                <th>{t('pages.tasksList.colDate')}</th>
              </tr>
            </thead>
            <tbody>
              {isLoading && <tr><td colSpan={canReassign ? 10 : 8} style={{ padding: '20px 16px', color: 'var(--text-muted)' }}>{t('common.loading')}</td></tr>}
              {!isLoading && tasks.length === 0 && (
                <tr><td colSpan={canReassign ? 10 : 8}>
                  <div className="empty-state">
                    <h3>{t('pages.tasksList.noTasksFound')}</h3>
                    <p>{t('pages.tasksList.noTasksHint')}</p>
                  </div>
                </td></tr>
              )}
              {tasks.map(tk => {
                const retry = hoursRetryState(tk, dataUpdatedAt);
                return <tr
                  key={tk.id}
                  onClick={() => nav(`/tasks/${tk.id}`, { state: { taskListHref } })}
                >
                  {canReassign && <td onClick={event => event.stopPropagation()}>
                    <input
                      type="checkbox"
                      aria-label={t('pages.tasksList.selectTask')}
                      checked={selectedIds.has(tk.id)}
                      disabled={activeHumanStepsFor(tk).length === 0}
                      onChange={() => toggleSelected(tk.id)}
                    />
                  </td>}
                  <td className="tasks-brand-cell">
                    <Link className="tasks-primary-link" to={`/tasks/${tk.id}`} state={{ taskListHref }} onClick={event => event.stopPropagation()}>
                      <strong>{tk.brand?.brandName ?? '—'}</strong>
                      {tk.brand?.brandId && <small>{tk.brand.brandId} · {tk.brand.country}</small>}
                    </Link>
                  </td>
                  <td className="tasks-type-cell"><strong>{typeLabel(tk.taskType?.name ?? '—')}</strong><small>{tk.id.slice(0, 8)}</small></td>
                  <td className="tasks-status-cell">{retry
                    ? <HoursRetryBadge retry={retry} compact />
                    : <StatusBadge status={tk.status} />}</td>
                  <td><TaskPriorityBadge priority={tk.priority} /></td>
                  <td className="text-muted text-sm">{activeStepFor(tk) ?? '—'}</td>
                  <td className="text-sm" style={{ color: activeHumanStepsFor(tk).some(step => step.dueAt && new Date(step.dueAt) < new Date()) ? 'var(--red)' : 'var(--text-muted)' }}>
                    {activeHumanStepsFor(tk).map(step => step.dueAt).filter(Boolean).sort()[0]
                      ? new Date(activeHumanStepsFor(tk).map(step => step.dueAt).filter(Boolean).sort()[0]!).toLocaleString()
                      : '—'}
                  </td>
                  {canReassign && <td className="text-muted text-sm">{assignedBposFor(tk)}</td>}
                  <td className="text-muted">{tk.createdBy?.name ?? '—'}</td>
                  <td className="text-muted text-sm tasks-date-cell"><span>{new Date(tk.createdAt).toLocaleDateString()}</span><small>{new Date(tk.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</small></td>
                </tr>;
              })}
            </tbody>
          </table>
          <Paginator page={page} total={total} limit={LIMIT} onChange={setPage} />
        </div>
      </main>
      {bulkOpen && <Modal title={t('pages.tasksList.bulkTitle')} onClose={() => !bulkReassign.isPending && setBulkOpen(false)} footer={<>
        <button className="btn btn-ghost" disabled={bulkReassign.isPending} onClick={() => setBulkOpen(false)}>{t('common.cancel')}</button>
        <button className="btn btn-primary" disabled={bulkReassign.isPending || !bulkBpoId} onClick={() => bulkReassign.mutate()}>
          {bulkReassign.isPending ? t('pages.tasksList.reassigning') : t('pages.tasksList.confirmBulk')}
        </button>
      </>}>
        {bulkError && <div className="error-banner">{bulkError}</div>}
        <div className="alert alert-info" style={{ marginBottom: 16 }}>
          {t('pages.tasksList.bulkHint').replace('{count}', String(selectedIds.size))}
        </div>
        <div className="form-group">
          <label className="form-label">{t('pages.tasksList.targetBpo')}</label>
          <SearchableSelect
            {...searchableSelectCopy}
            value={bulkBpoId}
            options={bpoAccounts.map(bpo => ({ value: bpo.id, label: bpo.name, description: bpo.email }))}
            onChange={setBulkBpoId}
            placeholder={t('pages.taskDetail.selectBpo')}
            searchPlaceholder={t('pages.tasksList.typeToFindBpo')}
            emptyMessage={t('pages.tasksList.noBposFound')}
            ariaLabel={t('pages.tasksList.targetBpo')}
          />
        </div>
      </Modal>}
    </>
  );
}
