import { useRef, useState, type ChangeEvent } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import Topbar from '../../components/layout/Topbar';
import Modal from '../../components/ui/Modal';
import StatusBadge from '../../components/ui/StatusBadge';
import { tasksApi } from '../../api';
import { useAuth } from '../../auth/AuthContext';
import { intlLocaleForLang, useT, useLang } from '../../i18n';
import { hoursLabel } from './hours-ui';
import { partialTaskResult } from './partial-task-result';
import { storeHoursExport } from './store-hours-export';
import { hoursRetryState } from './hours-retry';
import { HoursFailureDetails, HoursRetryBadge, HoursRetryPanel } from './HoursRetry';
import type { Task, StepInstance, StepStatus, FormValue, Account } from '../../types';
import TaskNote from '../../components/tasks/TaskNote';
import TaskPriorityBadge from '../../components/tasks/TaskPriorityBadge';
import './task-detail.css';

const CheckIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
    <polyline points="20 6 9 17 4 12"/>
  </svg>
);
const XIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
    <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
  </svg>
);
const AlertIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>
    <line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
  </svg>
);
const RefreshIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/>
    <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>
  </svg>
);
const PlayIcon = () => (
  <svg viewBox="0 0 24 24" fill="currentColor" width="13" height="13">
    <polygon points="5 3 19 12 5 21 5 3"/>
  </svg>
);

type ActionType = 'complete' | 'block' | 'fail' | null;

const CREATE_STORES_ACTION = 'capture_created_store_details';
const CREATE_STORES_RESULT_KIND = 'create_new_stores_completion';
const CREATE_STORES_IMPORT_MAX_BYTES = 2 * 1024 * 1024;
const CREATE_STORES_MAX_ROWS = 1000;
const CREATE_STORES_SHOP_ID_PATTERN = /^57\d{17}$/;
const CREATE_NEW_BRAND_TASK_TYPE_ID = '73ea7698-8e91-49ae-b771-0e77ca90cb0a';
const CREATE_BRAND_ACTION = 'capture_created_brand_details';
const CREATE_BRAND_RESULT_KIND = 'create_new_brand_completion';
const CREATE_BRAND_IMPORT_MAX_BYTES = 2 * 1024 * 1024;
const CREATE_BRAND_ID_PATTERN = /^57\d{17}$/;

interface CreateStoreRow {
  clientId: string;
  appShopId: string;
  shopId: string;
  storeName: string;
  coverage: string;
}

interface CreateBrandResult {
  kind: typeof CREATE_BRAND_RESULT_KIND;
  version: 1;
  brand: {
    brandName: string;
    brandId: string;
  };
}

let createStoreRowSequence = 0;

function createEmptyStoreRow(): CreateStoreRow {
  createStoreRowSequence += 1;
  return {
    clientId: `create-store-row-${createStoreRowSequence}`,
    appShopId: '',
    shopId: '',
    storeName: '',
    coverage: '',
  };
}

function normalizeWorkflowName(value: string | null | undefined): string {
  return value?.trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US') ?? '';
}

function isCreateStoresStep(task: Task | undefined, step: StepInstance | null): boolean {
  if (!step?.stepDefinition) return false;
  if (step.stepDefinition.action === CREATE_STORES_ACTION) return true;

  return normalizeWorkflowName(task?.taskType?.name) === 'create new stores'
    && normalizeWorkflowName(step.stepDefinition.name) === 'create stores';
}

function isCreateStoresCompletionResult(result: unknown): boolean {
  return !!result
    && typeof result === 'object'
    && (result as { kind?: unknown }).kind === CREATE_STORES_RESULT_KIND;
}

function isCreateBrandStep(task: Task | undefined, step: StepInstance | null): boolean {
  if (!step?.stepDefinition) return false;
  if (step.stepDefinition.action === CREATE_BRAND_ACTION) return true;
  return normalizeWorkflowName(step.stepDefinition.name) === 'create brand'
    && (
      task?.taskType?.id === CREATE_NEW_BRAND_TASK_TYPE_ID
      || normalizeWorkflowName(task?.taskType?.name) === 'create new brand'
    );
}

function createBrandCompletionResult(result: unknown): CreateBrandResult | null {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const candidate = result as Partial<CreateBrandResult>;
  if (
    candidate.kind !== CREATE_BRAND_RESULT_KIND
    || candidate.version !== 1
    || !candidate.brand
    || typeof candidate.brand.brandName !== 'string'
    || typeof candidate.brand.brandId !== 'string'
  ) return null;
  return candidate as CreateBrandResult;
}

function createBrandValuesAreValid(brandName: string, brandId: string): boolean {
  return !!brandName.trim() && CREATE_BRAND_ID_PATTERN.test(brandId.trim());
}

function createStoreRowsAreValid(rows: CreateStoreRow[]): boolean {
  return rows.length > 0 && rows.every(row => (
    row.appShopId.trim()
    && CREATE_STORES_SHOP_ID_PATTERN.test(row.shopId.trim())
    && row.storeName.trim()
    && row.coverage.trim()
  ));
}

function formValueDisplay(fv: FormValue): string {
  if (fv.brand) return `${fv.brand.brandName} (${fv.brand.brandId})`;
  if (fv.shop) return `${fv.shop.shopId} / ${fv.shop.appShopId}`;
  return fv.valor ?? '—';
}

function safeExternalUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function exportFilename(contentDisposition: string | undefined, fallback: string): string {
  if (!contentDisposition) return fallback;
  const utf8Name = contentDisposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  const plainName = contentDisposition.match(/filename="?([^";]+)"?/i)?.[1];
  const encodedName = utf8Name ?? plainName;
  if (!encodedName) return fallback;
  try {
    return decodeURIComponent(encodedName).split(/[\\/]/).pop() || fallback;
  } catch {
    return encodedName.split(/[\\/]/).pop() || fallback;
  }
}

function safeTaskListHref(value: unknown): string {
  return typeof value === 'string' && (value === '/tasks' || value.startsWith('/tasks?'))
    ? value
    : '/tasks';
}

function pipeClass(status: StepStatus, isCurrent: boolean): string {
  if (status === 'done') return 'ps-done';
  if (status === 'failed') return 'ps-failed';
  if (status === 'blocked') return 'ps-blocked';
  if (status === 'in_progress' || isCurrent) return 'ps-active';
  return '';
}

export default function TaskDetail() {
  const { id } = useParams<{ id: string }>();
  const location = useLocation();
  const taskListHref = safeTaskListHref(
    (location.state as { taskListHref?: unknown } | null)?.taskListHref,
  );
  const qc = useQueryClient();
  const { account } = useAuth();
  const t = useT();
  const {lang}=useLang();
  const typeLabel=(value:string)=>value==='🧪 Business Hours Update'||value==='Update business hours'?hoursLabel(value,lang):value;
  const roles = account?.roles ?? [];
  const canActOnStep = roles.some(r => r === 'bpo' || r === 'admin' || r === 'super_admin');

  const [action, setAction] = useState<ActionType>(null);
  const [activeStep, setActiveStep] = useState<StepInstance | null>(null);
  const [note, setNote] = useState('');
  const [createStoreRows, setCreateStoreRows] = useState<CreateStoreRow[]>(() => [createEmptyStoreRow()]);
  const [importingCreateStores, setImportingCreateStores] = useState(false);
  const [downloadingCreateStoresTemplate, setDownloadingCreateStoresTemplate] = useState(false);
  const [importedCreateStoresFile, setImportedCreateStoresFile] = useState<{ name: string; count: number } | null>(null);
  const createStoresImportRequestRef = useRef(0);
  const [createBrandName, setCreateBrandName] = useState('');
  const [createBrandId, setCreateBrandId] = useState('');
  const [importingCreateBrand, setImportingCreateBrand] = useState(false);
  const [downloadingCreateBrandTemplate, setDownloadingCreateBrandTemplate] = useState(false);
  const [importedCreateBrandFile, setImportedCreateBrandFile] = useState<string | null>(null);
  const createBrandImportRequestRef = useRef(0);
  const [failureReason, setFailureReason] = useState('bpo_timed_out');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  const [manualAssignStep, setManualAssignStep] = useState<string | null>(null);
  const [manualAssignBpo, setManualAssignBpo] = useState('');

  const { data: task, dataUpdatedAt, isLoading, isError } = useQuery<Task>({
    queryKey: ['task', id],
    queryFn: () => tasksApi.get(id!).then(r => r.data),
    refetchInterval: 5000,
    retry: false,
  });

  const canManualAssign = roles.some(r => r === 'admin' || r === 'super_admin');
  const updatePriority = async (priority: Task['priority']) => {
    if (!task) return;
    try {
      await tasksApi.updatePriority(task.id, priority);
      await qc.invalidateQueries({ queryKey: ['task', id] });
    } catch (ex: unknown) {
      const error = ex as { response?: { data?: { message?: string } } };
      setErr(error.response?.data?.message ?? 'No se pudo cambiar la prioridad.');
    }
  };
  const { data: bpoAccountsResult } = useQuery<{ data: Account[] }>({
    queryKey: ['tasks', 'assignable-bpos'],
    queryFn: () => tasksApi.assignableBpos().then(r => r.data),
    enabled: canManualAssign && !!task,
  });
  const bpoAccounts: Account[] = bpoAccountsResult?.data ?? [];

  const openStepAction = (step: StepInstance, nextAction: Exclude<ActionType, null>) => {
    setActiveStep(step);
    setAction(nextAction);
    setErr('');
    if (nextAction === 'complete') {
      setCreateStoreRows([createEmptyStoreRow()]);
      setImportedCreateStoresFile(null);
      const configuredBrandName = task?.formValues?.find(value => (
        ['brand name', 'nombre de la marca', 'nombre marca'].includes(
          normalizeWorkflowName(value.formField?.label),
        )
      ))?.valor;
      setCreateBrandName(typeof configuredBrandName === 'string' ? configuredBrandName.trim() : '');
      setCreateBrandId('');
      setImportedCreateBrandFile(null);
    }
  };

  const closeActionModal = () => {
    createStoresImportRequestRef.current += 1;
    createBrandImportRequestRef.current += 1;
    setAction(null);
    setActiveStep(null);
    setNote('');
    setErr('');
    setCreateStoreRows([createEmptyStoreRow()]);
    setImportedCreateStoresFile(null);
    setImportingCreateStores(false);
    setCreateBrandName('');
    setCreateBrandId('');
    setImportedCreateBrandFile(null);
    setImportingCreateBrand(false);
  };

  const updateCreateStoreRow = (
    clientId: string,
    field: Exclude<keyof CreateStoreRow, 'clientId'>,
    value: string,
  ) => {
    setCreateStoreRows(rows => rows.map(row => (
      row.clientId === clientId ? { ...row, [field]: value } : row
    )));
  };

  const handleCreateStoresImport = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !activeStep) return;

    if (!file.name.toLocaleLowerCase('en-US').endsWith('.xlsx')) {
      setErr(t('pages.taskDetail.createStoresImportInvalidType'));
      return;
    }
    if (file.size > CREATE_STORES_IMPORT_MAX_BYTES) {
      setErr(t('pages.taskDetail.createStoresImportTooLarge'));
      return;
    }

    setImportingCreateStores(true);
    setErr('');
    const requestId = createStoresImportRequestRef.current + 1;
    createStoresImportRequestRef.current = requestId;
    try {
      const response = await tasksApi.importCreatedStores(id!, activeStep.id, file);
      if (createStoresImportRequestRef.current !== requestId) return;
      if (!Array.isArray(response.data.stores) || response.data.stores.length === 0) {
        setErr(t('pages.taskDetail.createStoresImportEmpty'));
        return;
      }
      if (response.data.stores.length > CREATE_STORES_MAX_ROWS) {
        setErr(t('pages.taskDetail.createStoresImportTooManyRows'));
        return;
      }

      const importedRows = response.data.stores.map(store => ({
        ...createEmptyStoreRow(),
        appShopId: String(store.appShopId ?? ''),
        shopId: String(store.shopId ?? ''),
        storeName: String(store.storeName ?? ''),
        coverage: String(store.coverage ?? ''),
      }));
      const wouldReplaceEnteredData = createStoreRows.some(row => (
        row.appShopId.trim() || row.shopId.trim() || row.storeName.trim() || row.coverage.trim()
      ));
      if (wouldReplaceEnteredData && !window.confirm(t('pages.taskDetail.createStoresImportConfirmReplace'))) {
        return;
      }
      setCreateStoreRows(importedRows);
      setImportedCreateStoresFile({ name: file.name, count: importedRows.length });
    } catch (ex: unknown) {
      if (createStoresImportRequestRef.current !== requestId) return;
      const e = ex as { response?: { data?: { message?: string | string[] } } };
      const message = e.response?.data?.message;
      setErr(Array.isArray(message)
        ? message.join(' ')
        : message ?? t('pages.taskDetail.createStoresImportError'));
    } finally {
      if (createStoresImportRequestRef.current === requestId) {
        setImportingCreateStores(false);
      }
    }
  };

  const handleCreateStoresTemplateDownload = async () => {
    setDownloadingCreateStoresTemplate(true);
    setErr('');
    try {
      const response = await tasksApi.downloadCreateStoresTemplate();
      const url = URL.createObjectURL(response.data);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'plantilla-tiendas-creadas.xlsx';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setErr(t('pages.taskDetail.createStoresTemplateError'));
    } finally {
      setDownloadingCreateStoresTemplate(false);
    }
  };

  const handleCreateBrandImport = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !activeStep) return;
    if (!file.name.toLocaleLowerCase('en-US').endsWith('.xlsx')) {
      setErr(t('pages.taskDetail.createBrandImportInvalidType'));
      return;
    }
    if (file.size > CREATE_BRAND_IMPORT_MAX_BYTES) {
      setErr(t('pages.taskDetail.createBrandImportTooLarge'));
      return;
    }

    setImportingCreateBrand(true);
    setErr('');
    const requestId = createBrandImportRequestRef.current + 1;
    createBrandImportRequestRef.current = requestId;
    try {
      const response = await tasksApi.importCreatedBrand(id!, activeStep.id, file);
      if (createBrandImportRequestRef.current !== requestId) return;
      const imported = response.data.brand;
      if (!imported || typeof imported.brandName !== 'string' || typeof imported.brandId !== 'string') {
        setErr(t('pages.taskDetail.createBrandImportError'));
        return;
      }
      setCreateBrandName(imported.brandName);
      setCreateBrandId(imported.brandId);
      setImportedCreateBrandFile(file.name);
    } catch (ex: unknown) {
      if (createBrandImportRequestRef.current !== requestId) return;
      const e = ex as { response?: { data?: { message?: string | string[] } } };
      const message = e.response?.data?.message;
      setErr(Array.isArray(message)
        ? message.join(' ')
        : message ?? t('pages.taskDetail.createBrandImportError'));
    } finally {
      if (createBrandImportRequestRef.current === requestId) setImportingCreateBrand(false);
    }
  };

  const handleCreateBrandTemplateDownload = async () => {
    setDownloadingCreateBrandTemplate(true);
    setErr('');
    try {
      const response = await tasksApi.downloadCreateBrandTemplate();
      const url = URL.createObjectURL(response.data);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'plantilla-marca-creada.xlsx';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setErr(t('pages.taskDetail.createBrandTemplateError'));
    } finally {
      setDownloadingCreateBrandTemplate(false);
    }
  };

  const handleManualAssign = async (stepId: string) => {
    if (!manualAssignBpo) return;
    setSaving(true); setErr('');
    try {
      await tasksApi.assignStep(id!, stepId, manualAssignBpo);
      qc.invalidateQueries({ queryKey: ['task', id] });
      setManualAssignStep(null);
      setManualAssignBpo('');
    } catch (ex: unknown) {
      const e = ex as { response?: { data?: { message?: string } } };
      setErr(e.response?.data?.message ?? t('pages.taskDetail.errorAssigning'));
    } finally { setSaving(false); }
  };

  const handleAction = async () => {
    if (!activeStep || !action) return;
    const requiresStoreDetails = action === 'complete' && isCreateStoresStep(task, activeStep);
    const requiresBrandDetails = action === 'complete' && isCreateBrandStep(task, activeStep);
    if (requiresStoreDetails && !createStoreRowsAreValid(createStoreRows)) {
      setErr(t('pages.taskDetail.createStoresValidation'));
      return;
    }
    if (requiresBrandDetails && !createBrandValuesAreValid(createBrandName, createBrandId)) {
      setErr(t('pages.taskDetail.createBrandValidation'));
      return;
    }

    setSaving(true); setErr('');
    try {
      if (action === 'complete') {
        const completionPayload = requiresStoreDetails
          ? {
              result: {
                kind: CREATE_STORES_RESULT_KIND,
                version: 1,
                stores: createStoreRows.map(row => ({
                  appShopId: row.appShopId.trim(),
                  shopId: row.shopId.trim(),
                  storeName: row.storeName.trim(),
                  coverage: row.coverage.trim(),
                })),
              },
            }
          : requiresBrandDetails
            ? {
                result: {
                  kind: CREATE_BRAND_RESULT_KIND,
                  version: 1,
                  brand: {
                    brandName: createBrandName.trim(),
                    brandId: createBrandId.trim(),
                  },
                },
              }
          : { note };
        await tasksApi.completeStep(id!, activeStep.id, completionPayload);
      }
      if (action === 'block')    await tasksApi.blockStep(id!, activeStep.id, { note });
      if (action === 'fail')     await tasksApi.failStep(id!, activeStep.id, { failureReason, note });
      qc.invalidateQueries({ queryKey: ['task', id] });
      closeActionModal();
    } catch (ex: unknown) {
      const e = ex as { response?: { data?: { message?: string } } };
      setErr(e.response?.data?.message ?? 'Error');
    } finally { setSaving(false); }
  };

  const handleRetry = async (step: StepInstance) => {
    await tasksApi.retryStep(id!, step.id);
    qc.invalidateQueries({ queryKey: ['task', id] });
  };

  const handleForceRetry = async (step: StepInstance) => {
    setSaving(true); setErr('');
    try {
      await tasksApi.forceRetryStep(id!, step.id);
      qc.invalidateQueries({ queryKey: ['task', id] });
    } catch (ex: unknown) {
      const e = ex as { response?: { data?: { message?: string } } };
      setErr(e.response?.data?.message ?? 'Error reactivating step');
    } finally { setSaving(false); }
  };

  const handleStart = async (step: StepInstance) => {
    setSaving(true); setErr('');
    try {
      await tasksApi.startStep(id!, step.id);
      qc.invalidateQueries({ queryKey: ['task', id] });
    } catch (ex: unknown) {
      const e = ex as { response?: { data?: { message?: string } } };
      setErr(e.response?.data?.message ?? t('pages.taskDetail.errorStarting'));
    } finally { setSaving(false); }
  };

  const handleDownload = async (stepId: string, format: 'xlsx' | 'json') => {
    setErr('');
    try {
      const res = await tasksApi.downloadStepExport(id!, stepId, format);
      const url = URL.createObjectURL(res.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = exportFilename(
        res.headers['content-disposition'],
        `task-export-${stepId}.${format}`,
      );
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setErr(t('pages.taskDetail.errorDownloading'));
    }
  };

  if (isLoading) return (
    <>
      <Topbar breadcrumb={[{ label: t('nav.tasks'), href: taskListHref }, { label: t('pages.taskDetail.loading') }]} />
      <main className="main-content"><p className="text-muted">{t('pages.taskDetail.loading')}</p></main>
    </>
  );

  if (isError || !task) return (
    <>
      <Topbar breadcrumb={[{ label: t('nav.tasks'), href: taskListHref }, { label: t('pages.taskDetail.notFound') }]} />
      <main className="main-content">
        <div className="empty-state" style={{ marginTop: 64 }}>
          <p style={{ fontWeight: 600, marginBottom: 8 }}>{t('pages.taskDetail.notFound')}</p>
          <p className="text-muted text-sm">{t('pages.taskDetail.notFoundHint')}</p>
        </div>
      </main>
    </>
  );

  const retry = hoursRetryState(task, dataUpdatedAt);
  const steps = [...(task.stepInstances ?? [])].sort((a, b) => (a.stepDefinition?.order ?? 0) - (b.stepDefinition?.order ?? 0));
  const partialResults = steps.flatMap((step, index) => {
    const result = partialTaskResult(step, task.taskType?.name);
    return result ? [{ stepId: step.id, number: index + 1, result }] : [];
  });
  const retryFailure = retry && partialResults.length === 1 && partialResults[0].result.kind === 'hours'
    ? partialResults[0].result : undefined;
  const storeReports = steps.flatMap(step => {
    const summary = storeHoursExport(step);
    return summary ? [{ id: step.id, summary }] : [];
  });
  const formatCount = (n: number) => n.toLocaleString(intlLocaleForLang(lang));
  const completedBrandResults = steps.flatMap(step => {
    const result = createBrandCompletionResult(step.result);
    return step.status === 'done' && isCreateBrandStep(task, step) && result
      ? [{ step, result }]
      : [];
  });

  return (
    <>
      <Topbar breadcrumb={[{ label: t('nav.tasks'), href: taskListHref }, { label: `${typeLabel(task.taskType?.name ?? 'Task')} — ${task.brand?.brandName ?? ''}` }]} />
      <main className="main-content">
        <div className="page-header">
          <div className="page-header-info">
            <h1>{typeLabel(task.taskType?.name ?? '')}</h1>
            <p>{task.brand?.brandName} · {task.brand?.country}</p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            {retry ? <HoursRetryBadge retry={retry} /> : <StatusBadge status={task.status} />}
            {canManualAssign ? (
              <select aria-label={t('taskTiming.priority')} className="form-select" value={task.priority ?? 'normal'}
                onChange={event => void updatePriority(event.target.value as Task['priority'])}
                style={{ width: 'auto', minWidth: 120 }}>
                {(['low', 'normal', 'high', 'urgent'] as const).map(level =>
                  <option key={level} value={level}>{t(`taskTiming.priority.${level}`)}</option>)}
              </select>
            ) : <TaskPriorityBadge priority={task.priority} />}
          </div>
        </div>

        {err && !action && <div className="error-banner" style={{ marginBottom: 16 }}>{err}</div>}

        {retry && <HoursRetryPanel key={task.id + retry.phase} task={task} retry={retry} result={retryFailure} />}

        {storeReports.map(({ id: stepId, summary }) => (
          <section key={stepId} className="card store-hours-export">
            <div className="store-hours-export__header">
              <strong>{t('pages.taskDetail.storeHoursSheet')}</strong>
              <button className="btn btn-sm btn-primary" onClick={() => handleDownload(stepId, 'xlsx')}>
                ↓ {t('pages.taskDetail.downloadStoreHours')}
              </button>
            </div>
            <dl>
              {(['withDates', 'empty', 'dates', 'closedDates'] as const).map(key => (
                <div key={key}>
                  <dt>{t(`pages.taskDetail.storeHours.${key}`)}</dt>
                  <dd>{formatCount(summary[key])}</dd>
                </div>
              ))}
            </dl>
            {(summary.unavailable > 0 || summary.needsReview > 0) && (
              <aside className="task-partial-result" role="status">
                <AlertIcon />
                <div>
                  {summary.unavailable > 0 && <p>{t('pages.taskDetail.storeHours.unavailable', { count: formatCount(summary.unavailable) })}</p>}
                  {summary.needsReview > 0 && <p>{t('pages.taskDetail.storeHours.needsReview', { count: formatCount(summary.needsReview) })}</p>}
                </div>
              </aside>
            )}
          </section>
        ))}

        {!retryFailure && partialResults.map(({ stepId, number, result }) => (
          <aside key={stepId} className="task-partial-result" role="status">
            <AlertIcon />
            <div>
              <strong>{t('pages.taskDetail.partial', { step: String(number) })}</strong>
              {result.kind === 'hours' ? <HoursFailureDetails result={result} /> : <>
                {result.exported !== undefined && <p>{t('pages.taskDetail.exportCounts', {
                  exported: String(result.exported), stored: String(result.stored),
                })}</p>}
                {result.unverified > 0 && <p>{t('pages.taskDetail.unverifiedExport', { count: String(result.unverified) })}</p>}
                {result.syncFailed && <p><b>{t('pages.taskDetail.incompleteSync')}</b></p>}
              </>}
            </div>
          </aside>
        ))}

        {steps.length > 1 && (
          <div className="card mb-4">
            <div className="pipeline">
              {steps.map((s, i) => {
                const isActive = s.status === 'in_progress' || s.status === 'blocked';
                return (
                  <div key={s.id} className={`pipe-step ${pipeClass(s.status, isActive)}`}>
                    <div className="pipe-dot">{s.status === 'done' ? '✓' : s.status === 'failed' ? '✗' : i + 1}</div>
                    <div className="pipe-label">{typeLabel(s.stepDefinition?.name ?? `Step ${i+1}`)}</div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div className="card task-steps-card">
          <div className="card-header"><span className="card-title">{t('pages.taskDetail.cardSteps')}</span></div>
          <div className="table-wrap task-steps-table-wrap">
            <table className="task-steps-table">
              <thead>
                <tr>
                  <th>{t('pages.taskDetail.colNum')}</th>
                  <th>{t('pages.taskDetail.colStep')}</th>
                  <th>{t('pages.taskDetail.colType')}</th>
                  <th>{t('pages.taskDetail.colAssignedTo')}</th>
                  <th>{t('pages.taskDetail.colStatus')}</th>
                  <th>{t('taskTiming.deadline')}</th>
                  <th>{t('pages.taskDetail.colNote')}</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {steps.map((s, i) => (
                  <tr key={s.id} className={s.status === 'in_progress' ? 'task-step-row--active' : undefined}>
                    <td><span className="task-step-index">{i + 1}</span></td>
                    <td className="task-step-name">{typeLabel(s.stepDefinition?.name ?? '—')}</td>
                    <td className="text-muted text-sm">{s.stepDefinition?.executionType?.replace('_', ' ') ?? '—'}</td>
                    <td>{s.assignedTo?.name ?? <span className="text-muted">—</span>}</td>
                    <td>{retry && steps.length === 1 ? <HoursRetryBadge retry={retry} />
                      : s.status === 'done' && partialResults.some(partial => partial.stepId === s.id)
                      ? <span className="status s-partial_success">{t('pages.taskDetail.partialBadge')}</span>
                      : <StatusBadge status={s.status} />}</td>
                    <td className="text-sm" style={{ whiteSpace: 'nowrap' }}>
                      {s.dueAt ? <span style={{ color: s.status !== 'done' && s.status !== 'failed'
                        && new Date(s.dueAt) < new Date() ? 'var(--red)' : 'var(--text-muted)' }}>
                        {new Date(s.dueAt).toLocaleString()}
                      </span> : <span className="text-muted">—</span>}
                    </td>
                    <td className="task-step-note-cell"><TaskNote note={s.note} /></td>
                    <td className="task-step-actions">
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                      {canManualAssign && s.stepDefinition?.executionType !== 'automatic' &&
                        ['pending', 'in_progress', 'blocked'].includes(s.status) && (
                        manualAssignStep === s.id ? (
                          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                            <select className="form-select" style={{ fontSize: '0.8rem', padding: '3px 8px', height: 'auto' }}
                              value={manualAssignBpo} onChange={e => setManualAssignBpo(e.target.value)}>
                              <option value="">{t('pages.taskDetail.selectBpo')}</option>
                              {bpoAccounts.filter(a => a.id !== s.assignedToId).map(a => (
                                <option key={a.id} value={a.id}>{a.name} · {a.email}</option>
                              ))}
                            </select>
                            <button className="btn btn-sm btn-primary" disabled={!manualAssignBpo || saving}
                              onClick={() => handleManualAssign(s.id)}>
                              {s.assignedToId ? t('pages.taskDetail.confirmReassign') : t('common.assign')}
                            </button>
                            <button className="btn btn-sm btn-ghost" onClick={() => { setManualAssignStep(null); setManualAssignBpo(''); }}>
                              {t('common.cancel')}
                            </button>
                          </div>
                        ) : (
                          <button className="btn btn-sm btn-ghost" onClick={() => { setManualAssignStep(s.id); setManualAssignBpo(''); setErr(''); }}>
                            {s.assignedToId ? t('pages.taskDetail.reassignBpo') : t('pages.taskDetail.assignBpo')}
                          </button>
                        )
                      )}
                      {canActOnStep && s.status === 'pending' && s.stepDefinition?.executionType !== 'automatic' &&
                        !!s.assignedToId &&
                        (s.assignedToId === account?.id || roles.some(r => r === 'admin' || r === 'super_admin')) && (
                        <button
                          className="btn btn-sm btn-primary"
                          style={{ gap: 5 }}
                          disabled={saving}
                          onClick={() => handleStart(s)}
                        >
                          <PlayIcon /> {t('pages.taskDetail.startReview')}
                        </button>
                      )}
                      {canActOnStep && s.status === 'in_progress' && s.stepDefinition?.executionType !== 'automatic' &&
                        (s.assignedToId === account?.id || canManualAssign) && (
                        <div className="flex gap-2">
                          <button className="btn btn-sm btn-primary" title={t('pages.taskDetail.btnComplete')}
                            onClick={() => openStepAction(s, 'complete')}>
                            <CheckIcon />
                          </button>
                          <button className="btn btn-sm btn-ghost" title={t('pages.taskDetail.btnBlock')}
                            onClick={() => openStepAction(s, 'block')}>
                            <AlertIcon />
                          </button>
                          <button className="btn btn-sm btn-danger" title={t('pages.taskDetail.btnFail')}
                            onClick={() => openStepAction(s, 'fail')}>
                            <XIcon />
                          </button>
                        </div>
                      )}
                      {canActOnStep && s.status === 'blocked' &&
                        (s.assignedToId === account?.id || canManualAssign) && (
                        <div className="flex gap-2">
                          <button className="btn btn-sm btn-primary" title={t('pages.taskDetail.retry')}
                            onClick={() => handleRetry(s)}>
                            <RefreshIcon /> {t('pages.taskDetail.retry')}
                          </button>
                          <button className="btn btn-sm btn-danger" title={t('pages.taskDetail.btnFail')}
                            onClick={() => openStepAction(s, 'fail')}>
                            <XIcon />
                          </button>
                        </div>
                      )}
                      {s.status === 'done' && !storeReports.some(report => report.id === s.id) && (
                        (s.result as { fileKey?: string } | null)?.fileKey
                        || (isCreateStoresStep(task, s) && isCreateStoresCompletionResult(s.result))
                        || (isCreateBrandStep(task, s) && !!createBrandCompletionResult(s.result))
                      ) && (
                        <button
                          className="btn btn-sm btn-primary"
                          onClick={() => handleDownload(s.id, 'xlsx')}
                        >
                          ↓ {isCreateStoresStep(task, s) && isCreateStoresCompletionResult(s.result)
                            ? t('pages.taskDetail.downloadStoreData')
                            : isCreateBrandStep(task, s) && createBrandCompletionResult(s.result)
                              ? t('pages.taskDetail.downloadBrandData')
                              : t('pages.taskDetail.downloadFile')}
                        </button>
                      )}
                      {s.status === 'done' && (s.result as { jsonFileKey?: string } | null)?.jsonFileKey && (
                        <button className="btn btn-sm btn-ghost" onClick={() => handleDownload(s.id, 'json')}>
                          JSON
                        </button>
                      )}
                      {canManualAssign && s.status === 'failed' && s.stepDefinition?.executionType !== 'automatic' && (
                        <button
                          className="btn btn-sm btn-ghost"
                          disabled={saving}
                          title={t('pages.taskDetail.forceRetry')}
                          onClick={() => handleForceRetry(s)}
                        >
                          <RefreshIcon /> {t('pages.taskDetail.forceRetry')}
                        </button>
                      )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {(task.assignmentDelays?.length ?? 0) > 0 && (
          <div className="card mb-4" style={{ marginTop: 18 }}>
            <div className="card-header"><span className="card-title">{t('taskTiming.delayHistory')}</span></div>
            <div className="table-wrap"><table>
              <thead><tr><th>{t('taskTiming.delayedBpo')}</th><th>{t('taskTiming.expiredAt')}</th><th>{t('taskTiming.workDelay')}</th><th>{t('taskTiming.reassignedTo')}</th></tr></thead>
              <tbody>{task.assignmentDelays!.map(delay => (
                <tr key={delay.id}>
                  <td>{delay.account?.name ?? '—'}</td>
                  <td>{new Date(delay.dueAt).toLocaleString()}</td>
                  <td>{delay.delayMinutes} min</td>
                  <td>{delay.replacementAccount?.name ?? t('taskTiming.awaitingBpo')}</td>
                </tr>
              ))}</tbody>
            </table></div>
          </div>
        )}

        {completedBrandResults.map(({ step, result }) => (
          <section className="card mt-2 create-brand-result" key={`created-brand-${step.id}`}>
            <div className="card-header create-brand-result__header">
              <span className="card-title">{t('pages.taskDetail.createBrandResultTitle')}</span>
              <button className="btn btn-sm btn-primary" onClick={() => handleDownload(step.id, 'xlsx')}>
                ↓ {t('pages.taskDetail.downloadBrandData')}
              </button>
            </div>
            <div className="create-brand-result__fields">
              <div>
                <div className="text-sm text-muted">{t('pages.taskDetail.createBrandName')}</div>
                <div className="create-brand-result__value">{result.brand.brandName}</div>
              </div>
              <div>
                <div className="text-sm text-muted">{t('pages.taskDetail.createBrandId')}</div>
                <div className="create-brand-result__value create-brand-result__id">{result.brand.brandId}</div>
              </div>
            </div>
          </section>
        ))}

        {task.formValues && task.formValues.length > 0 && (
          <div className="card mt-2">
            <div className="card-header"><span className="card-title">{t('pages.taskDetail.cardFormInputs')}</span></div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, padding: '0 16px 16px' }}>
              {(() => {
                // Group multiple_brands values by formFieldId
                const grouped = new Map<string, typeof task.formValues>();
                const order: string[] = [];
                for (const fv of task.formValues!) {
                  const key = fv.formField?.tipo === 'multiple_brands' ? fv.formFieldId : fv.id;
                  if (!grouped.has(key)) { grouped.set(key, []); order.push(key); }
                  grouped.get(key)!.push(fv);
                }
                return order.map(key => {
                  const group = grouped.get(key)!;
                  const fv = group[0];
                  const tipo = fv.formField?.tipo;
                  const isTextBox = tipo === 'text_box';
                  const isMultiBrand = tipo === 'multiple_brands';
                  const linkUrl = tipo === 'link' || tipo === 'link_spreadsheet'
                    ? safeExternalUrl(fv.valor)
                    : null;
                  return (
                    <div key={key} style={(isTextBox || isMultiBrand) ? { gridColumn: '1 / -1' } : undefined}>
                      <div className="text-sm text-muted">{fv.formField?.label ?? fv.formFieldId}</div>
                      {isTextBox ? (
                        <pre style={{ fontFamily: 'inherit', fontWeight: 500, marginTop: 2, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                          {fv.valor ?? '—'}
                        </pre>
                      ) : isMultiBrand ? (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                          {group.map(g => (
                            <span key={g.id} style={{ background: 'var(--orange-muted)', color: 'var(--orange-dark)', borderRadius: 6, padding: '3px 10px', fontSize: '0.8rem', fontWeight: 500 }}>
                              {g.brand ? `${g.brand.brandName} · ${g.brand.brandId}` : '—'}
                            </span>
                          ))}
                        </div>
                      ) : linkUrl ? (
                        <a href={linkUrl} target="_blank" rel="noopener noreferrer"
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 500, marginTop: 2, color: 'var(--link)', wordBreak: 'break-all' }}>
                          {fv.valor} <span aria-hidden="true">↗</span>
                        </a>
                      ) : (
                        <div style={{ fontWeight: 500, marginTop: 2 }}>{formValueDisplay(fv)}</div>
                      )}
                    </div>
                  );
                });
              })()}
            </div>
          </div>
        )}

        <div className="card mt-2" style={{ background: 'var(--surface-2)' }}>
          <div className="card-header"><span className="card-title">{t('pages.taskDetail.cardDetails')}</span></div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <div>
              <div className="text-sm text-muted">{t('pages.taskDetail.createdBy')}</div>
              <div style={{ fontWeight: 500 }}>{task.createdBy?.name ?? '—'}</div>
            </div>
            <div>
              <div className="text-sm text-muted">{t('pages.taskDetail.createdAt')}</div>
              <div>{new Date(task.createdAt).toLocaleString()}</div>
            </div>
            {task.scheduledStart && (
              <>
                <div>
                  <div className="text-sm text-muted">{t('pages.taskDetail.scheduledStart')}</div>
                  <div>{new Date(task.scheduledStart).toLocaleString()}</div>
                </div>
                <div>
                  <div className="text-sm text-muted">{t('pages.taskDetail.scheduledEnd')}</div>
                  <div>{task.scheduledEnd ? new Date(task.scheduledEnd).toLocaleString() : '—'}</div>
                </div>
              </>
            )}
          </div>
        </div>
      </main>

      {action && activeStep && (
        <Modal
          title={action === 'complete' ? t('pages.taskDetail.modalCompleteStep') : action === 'block' ? t('pages.taskDetail.modalBlockStep') : t('pages.taskDetail.modalFailStep')}
          onClose={closeActionModal}
          size={action === 'complete' && (
            isCreateStoresStep(task, activeStep) || isCreateBrandStep(task, activeStep)
          ) ? 'wide' : 'default'}
          footer={<>
            <button className="btn btn-ghost" onClick={closeActionModal}>{t('common.cancel')}</button>
            <button
              className={`btn ${action === 'fail' ? 'btn-danger' : action === 'block' ? 'btn-ghost' : 'btn-primary'}`}
              onClick={handleAction}
              disabled={saving || (
                action === 'complete'
                && isCreateStoresStep(task, activeStep)
                && (importingCreateStores || !createStoreRowsAreValid(createStoreRows))
              ) || (
                action === 'complete'
                && isCreateBrandStep(task, activeStep)
                && (importingCreateBrand || !createBrandValuesAreValid(createBrandName, createBrandId))
              )}
            >
              {saving ? t('common.saving') : action === 'complete' ? t('pages.taskDetail.btnComplete') : action === 'block' ? t('pages.taskDetail.btnBlock') : t('pages.taskDetail.btnFail')}
            </button>
          </>}
        >
          {err && <div className="error-banner">{err}</div>}
          {action === 'fail' && (
            <div className="form-group">
              <label className="form-label">{t('pages.taskDetail.failureReasonLabel')}</label>
              <select className="form-select" value={failureReason} onChange={e => setFailureReason(e.target.value)}>
                <option value="bpo_timed_out">{t('pages.taskDetail.failBpoTimedOut')}</option>
                <option value="no_bpo">{t('pages.taskDetail.failNoBpo')}</option>
                <option value="error_handler">{t('pages.taskDetail.failHandlerError')}</option>
                <option value="system_timed_out">{t('pages.taskDetail.failSystemTimedOut')}</option>
              </select>
            </div>
          )}
          {action === 'complete' && isCreateStoresStep(task, activeStep) ? (
            <div className="create-stores-editor">
              <div className="create-stores-editor__intro">
                <h3>{t('pages.taskDetail.createStoresTitle')}</h3>
                <p>{t('pages.taskDetail.createStoresDescription')}</p>
              </div>

              <section className="create-stores-import" aria-labelledby="create-stores-import-title">
                <div className="create-stores-import__copy">
                  <h4 id="create-stores-import-title">{t('pages.taskDetail.createStoresImportTitle')}</h4>
                  <p>{t('pages.taskDetail.createStoresImportDescription')}</p>
                  <div className="create-stores-import__columns" aria-label={t('pages.taskDetail.createStoresImportColumnsLabel')}>
                    <span>AppShopID</span>
                    <span>ShopID</span>
                    <span>{t('pages.taskDetail.createStoresStoreName')}</span>
                    <span>Coverage</span>
                  </div>
                </div>
                <div className="create-stores-import__actions">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={handleCreateStoresTemplateDownload}
                    disabled={downloadingCreateStoresTemplate || importingCreateStores}
                  >
                    {downloadingCreateStoresTemplate
                      ? t('pages.taskDetail.createStoresTemplateDownloading')
                      : t('pages.taskDetail.createStoresTemplateDownload')}
                  </button>
                  <label className={`btn btn-primary create-stores-import__upload${importingCreateStores ? ' is-disabled' : ''}`}>
                    {importingCreateStores
                      ? t('pages.taskDetail.createStoresImporting')
                      : t('pages.taskDetail.createStoresImportButton')}
                    <input
                      className="sr-only"
                      type="file"
                      accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                      disabled={importingCreateStores}
                      onChange={handleCreateStoresImport}
                    />
                  </label>
                </div>
                {importedCreateStoresFile && (
                  <p className="create-stores-import__success" role="status">
                    {t('pages.taskDetail.createStoresImportSuccess', {
                      count: String(importedCreateStoresFile.count),
                      file: importedCreateStoresFile.name,
                    })}
                  </p>
                )}
              </section>

              <div className="create-stores-editor__divider">
                <span>{t('pages.taskDetail.createStoresManualEntry')}</span>
              </div>

              <div className="create-stores-editor__rows">
                {createStoreRows.map((row, index) => (
                  <section className="create-store-row" key={row.clientId}>
                    <div className="create-store-row__header">
                      <h4>{t('pages.taskDetail.createStoresRow', { number: String(index + 1) })}</h4>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost create-store-row__remove"
                        disabled={createStoreRows.length === 1}
                        onClick={() => setCreateStoreRows(rows => rows.filter(item => item.clientId !== row.clientId))}
                      >
                        {t('pages.taskDetail.createStoresRemoveRow')}
                      </button>
                    </div>
                    <div className="create-store-row__fields">
                      <div className="form-group">
                        <label className="form-label" htmlFor={`${row.clientId}-app-shop-id`}>
                          {t('pages.taskDetail.createStoresAppShopId')}
                        </label>
                        <input
                          id={`${row.clientId}-app-shop-id`}
                          className="form-input"
                          value={row.appShopId}
                          onChange={e => updateCreateStoreRow(row.clientId, 'appShopId', e.target.value)}
                          autoComplete="off"
                          maxLength={200}
                          required
                        />
                      </div>
                      <div className="form-group">
                        <label className="form-label" htmlFor={`${row.clientId}-shop-id`}>
                          {t('pages.taskDetail.createStoresShopId')}
                        </label>
                        <input
                          id={`${row.clientId}-shop-id`}
                          className="form-input"
                          value={row.shopId}
                          onChange={e => updateCreateStoreRow(row.clientId, 'shopId', e.target.value)}
                          autoComplete="off"
                          inputMode="numeric"
                          pattern="57[0-9]{17}"
                          maxLength={19}
                          required
                        />
                      </div>
                      <div className="form-group">
                        <label className="form-label" htmlFor={`${row.clientId}-store-name`}>
                          {t('pages.taskDetail.createStoresStoreName')}
                        </label>
                        <input
                          id={`${row.clientId}-store-name`}
                          className="form-input"
                          value={row.storeName}
                          onChange={e => updateCreateStoreRow(row.clientId, 'storeName', e.target.value)}
                          autoComplete="off"
                          maxLength={300}
                          required
                        />
                      </div>
                      <div className="form-group">
                        <label className="form-label" htmlFor={`${row.clientId}-coverage`}>
                          {t('pages.taskDetail.createStoresCoverage')}
                        </label>
                        <input
                          id={`${row.clientId}-coverage`}
                          className="form-input"
                          value={row.coverage}
                          onChange={e => updateCreateStoreRow(row.clientId, 'coverage', e.target.value)}
                          autoComplete="off"
                          maxLength={500}
                          required
                        />
                      </div>
                    </div>
                  </section>
                ))}
              </div>

              <button
                type="button"
                className="btn btn-ghost create-stores-editor__add"
                disabled={createStoreRows.length >= CREATE_STORES_MAX_ROWS}
                onClick={() => setCreateStoreRows(rows => [...rows, createEmptyStoreRow()])}
              >
                + {t('pages.taskDetail.createStoresAddRow')}
              </button>
              {!createStoreRowsAreValid(createStoreRows) && (
                <p className="create-stores-editor__validation" role="status">
                  {t('pages.taskDetail.createStoresValidation')}
                </p>
              )}
            </div>
          ) : action === 'complete' && isCreateBrandStep(task, activeStep) ? (
            <div className="create-stores-editor create-brand-editor">
              <div className="create-stores-editor__intro">
                <h3>{t('pages.taskDetail.createBrandTitle')}</h3>
                <p>{t('pages.taskDetail.createBrandDescription')}</p>
              </div>

              <section className="create-stores-import" aria-labelledby="create-brand-import-title">
                <div className="create-stores-import__copy">
                  <h4 id="create-brand-import-title">{t('pages.taskDetail.createBrandImportTitle')}</h4>
                  <p>{t('pages.taskDetail.createBrandImportDescription')}</p>
                  <div className="create-stores-import__columns" aria-label={t('pages.taskDetail.createBrandImportColumnsLabel')}>
                    <span>{t('pages.taskDetail.createBrandName')}</span>
                    <span>{t('pages.taskDetail.createBrandId')}</span>
                  </div>
                </div>
                <div className="create-stores-import__actions">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={handleCreateBrandTemplateDownload}
                    disabled={downloadingCreateBrandTemplate || importingCreateBrand}
                  >
                    {downloadingCreateBrandTemplate
                      ? t('pages.taskDetail.createBrandTemplateDownloading')
                      : t('pages.taskDetail.createBrandTemplateDownload')}
                  </button>
                  <label className={`btn btn-primary create-stores-import__upload${importingCreateBrand ? ' is-disabled' : ''}`}>
                    {importingCreateBrand
                      ? t('pages.taskDetail.createBrandImporting')
                      : t('pages.taskDetail.createBrandImportButton')}
                    <input
                      className="sr-only"
                      type="file"
                      accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                      disabled={importingCreateBrand}
                      onChange={handleCreateBrandImport}
                    />
                  </label>
                </div>
                {importedCreateBrandFile && (
                  <p className="create-stores-import__success" role="status">
                    {t('pages.taskDetail.createBrandImportSuccess', { file: importedCreateBrandFile })}
                  </p>
                )}
              </section>

              <div className="create-stores-editor__divider">
                <span>{t('pages.taskDetail.createBrandManualEntry')}</span>
              </div>
              <section className="create-store-row">
                <div className="create-store-row__fields create-brand-editor__fields">
                  <div className="form-group">
                    <label className="form-label" htmlFor="created-brand-name">
                      {t('pages.taskDetail.createBrandName')}
                    </label>
                    <input
                      id="created-brand-name"
                      className="form-input"
                      value={createBrandName}
                      onChange={event => setCreateBrandName(event.target.value)}
                      autoComplete="off"
                      maxLength={300}
                      required
                    />
                  </div>
                  <div className="form-group">
                    <label className="form-label" htmlFor="created-brand-id">
                      {t('pages.taskDetail.createBrandId')}
                    </label>
                    <input
                      id="created-brand-id"
                      className="form-input"
                      value={createBrandId}
                      onChange={event => setCreateBrandId(event.target.value)}
                      autoComplete="off"
                      inputMode="numeric"
                      pattern="57[0-9]{17}"
                      maxLength={19}
                      required
                    />
                  </div>
                </div>
              </section>
              {!createBrandValuesAreValid(createBrandName, createBrandId) && (
                <p className="create-stores-editor__validation" role="status">
                  {t('pages.taskDetail.createBrandValidation')}
                </p>
              )}
            </div>
          ) : (
            <div className="form-group">
              <label className="form-label">{action !== 'fail' ? t('pages.taskDetail.noteOptional') : t('pages.taskDetail.noteLabel')}</label>
              <textarea className="form-textarea" placeholder={t('pages.taskDetail.notePlaceholder')} value={note} onChange={e => setNote(e.target.value)} />
            </div>
          )}
        </Modal>
      )}
    </>
  );
}
