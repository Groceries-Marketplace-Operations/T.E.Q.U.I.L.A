import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { tasksApi } from '../../api';
import Modal from '../../components/ui/Modal';
import { intlLocaleForLang, useLang, useT } from '../../i18n';
import type { Task } from '../../types';
import { hoursRetryTime, type HoursRetryState } from './hours-retry';
import type { partialTaskResult } from './partial-task-result';

type HoursFailure = Extract<ReturnType<typeof partialTaskResult>, { kind: 'hours' }>;

export function HoursFailureDetails({ result, pending }: { result: HoursFailure; pending?: number }) {
  const t = useT();
  return <>
    {result.failed !== pending &&
      <p>{t('pages.taskDetail.partialHours', { failed: String(result.failed), total: String(result.total) })}</p>}
    {result.uncertain > 0 && <p><b>{t('pages.taskDetail.uncertainHours', { count: String(result.uncertain) })}</b></p>}
    {!pending && <p>{t('pages.taskDetail.verifyHours')}</p>}
    {pending && pending < result.failed && <p>{t('hoursRetry.otherFailures', { n: String(result.failed - pending) })}</p>}
    {result.rows.length > 0 && <details>
      <summary>{t('pages.taskDetail.failedRows')} · {result.rows.length}</summary>
      {result.uncertainRows.length > 0 && <p><b>{t('pages.taskDetail.uncertainRows')}</b> {result.uncertainRows.join(', ')}</p>}
      <p>{result.rows.join(', ')}</p>
    </details>}
  </>;
}

export function HoursRetryBadge({ retry, compact = false }: { retry: HoursRetryState; compact?: boolean }) {
  const t = useT();
  const { lang } = useLang();
  const title = t(`hoursRetry.${retry.phase}`);
  return <>
    <span className={`status hours-retry-badge ${retry.phase === 'running' ? 's-running' : 's-in_progress'}`}>{title}</span>
    {compact && <small>
      {retry.pending} / {retry.total}
      {retry.round > 0 && retry.phase === 'waiting' && <> · {t('hoursRetry.round', { n: String(retry.round) })}</>}
      {retry.next && <><br />{hoursRetryTime(retry.next, intlLocaleForLang(lang))}</>}
    </small>}
  </>;
}

export function HoursRetryPanel({ task, retry, result }: { task: Task; retry: HoursRetryState; result?: HoursFailure }) {
  const t = useT();
  const { lang } = useLang();
  const qc = useQueryClient();
  const [confirmedScope, setConfirmedScope] = useState<string | null>(null);
  const scope = [task.id, retry.pending, ...retry.shopIds].join('|');
  const mutation = useMutation({
    mutationFn: () => tasksApi.retryHours(task.id),
    retry: false,
    networkMode: 'always',
    onSuccess: () => setConfirmedScope(null),
    onSettled: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['task', task.id] }),
        qc.invalidateQueries({ queryKey: ['tasks'] }),
      ]);
    },
  });
  const count = t('hoursRetry.count', { n: String(retry.pending), total: String(retry.total) });
  const time = retry.next && hoursRetryTime(retry.next, intlLocaleForLang(lang));
  const errorStatus = (mutation.error as { response?: { status?: number } } | null)?.response?.status;

  return <>
    <aside className="task-partial-result hours-retry-panel">
      <div role="status">
        <strong>{count}</strong>
        {retry.phase === 'waiting' && time && <p>
          {t('hoursRetry.round', { n: String(retry.round) })} · {t('hoursRetry.automatic', { time })}
        </p>}
        {retry.phase === 'running' && <p>{t('hoursRetry.checking')}</p>}
        {retry.phase === 'review' && <p>{time ? t('hoursRetry.hold', { time })
          : t(retry.canRetry ? 'hoursRetry.reviewHint' : 'hoursRetry.restricted')}</p>}
        {result && <HoursFailureDetails result={result} pending={retry.pending} />}
        {retry.shopIds.length > 0 && <details>
          <summary>{t('hoursRetry.shops')} · {retry.shopIds.length}</summary>
          <p className="hours-retry-ids">{retry.shopIds.join(', ')}</p>
        </details>}
      </div>
      {retry.canRetry && <button type="button" className="btn btn-sm btn-primary"
        disabled={mutation.isPending}
        onClick={() => { mutation.reset(); setConfirmedScope(scope); }}>
        {t(mutation.isPending && !confirmedScope ? 'hoursRetry.queued' : 'hoursRetry.action')}
      </button>}
    </aside>
    {retry.canRetry && confirmedScope === scope &&
      <Modal title={t('hoursRetry.action')} onClose={() => !mutation.isPending && setConfirmedScope(null)}
        footer={<>
          <button type="button" className="btn btn-ghost" disabled={mutation.isPending}
            onClick={() => setConfirmedScope(null)}>{t('common.cancel')}</button>
          <button type="button" className="btn btn-primary" disabled={mutation.isPending}
            onClick={() => mutation.mutate()}>
            {t(mutation.isPending ? 'hoursRetry.sending' : 'hoursRetry.confirm')}
          </button>
        </>}>
        <strong>{task.brand?.brandName} · {count}</strong>
        <p className="text-sm">{t('hoursRetry.confirmHint')}</p>
        {!!result?.uncertain && <p className="text-sm">{t('hoursRetry.verifyOnly')}</p>}
        {mutation.isError && <div role="alert" className="error-banner">
          {t(errorStatus === 403 ? 'hoursRetry.restricted' : errorStatus === 409 ? 'hoursRetry.conflict' : 'hoursRetry.error')}
        </div>}
      </Modal>}
  </>;
}
