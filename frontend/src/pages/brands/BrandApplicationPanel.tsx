import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { brandsApi } from '../../api';
import Modal from '../../components/ui/Modal';
import { intlLocaleForLang, useLang, useT } from '../../i18n';
import type { Application, Brand } from '../../types';
import { brandApplicationText } from './brandApplicationText';
import { brandStoreFetchApi, type BrandStoreFetchStatus } from './brandStoreFetch';
import { needsVerification } from '../integrations/storeFetchReview';
import { applicationCounts, storeFetchText } from '../integrations/storeFetchText';
import './brand-application.css';

type Props = { brand: Brand; open: boolean; onClose: () => void; canFetch: boolean };
const pageSize = 5;
const statusKey = (id: string, appId: string) => ['brand-store-fetch', id, appId];
const busy = (job?: BrandStoreFetchStatus) => job?.status === 'queued' || job?.status === 'running';
const conflict = (error: unknown) => (error as { response?: { status?: number } })?.response?.status === 409;

function LinkModal({ brand, canFetch, running, onClose, onSaved }: Omit<Props, 'open'> & {
  running: boolean; onSaved: (fetchId?: string) => void;
}) {
  const { lang } = useLang();
  const t = useT();
  const labels = brandApplicationText[lang];
  const [selected, setSelected] = useState<Application | null>(brand.application ?? null);
  const [fetchStores, setFetchStores] = useState(false);
  const [input, setInput] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const waiting = search !== input.trim();
  const local = window.location.hostname === '127.0.0.1' && window.location.port === '5273';
  const changed = (selected?.id ?? null) !== (brand.application?.id ?? null);
  const unlinking = changed && !selected;
  const fetchId = canFetch && fetchStores && !running ? selected?.id : undefined;
  const country = new Intl.DisplayNames([intlLocaleForLang(lang)], { type: 'region' }).of(brand.country);

  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(input.trim()), 240);
    return () => window.clearTimeout(timer);
  }, [input]);

  const options = useQuery({
    queryKey: ['brand-application-options', brand.id, brand.country, page, search],
    queryFn: () => brandStoreFetchApi.options(brand.id, { page, limit: pageSize, q: search || undefined }),
    enabled: !waiting,
    retry: false,
  });
  const pages = Math.ceil((options.data?.total || 0) / pageSize);
  const save = useMutation({
    mutationFn: async () => {
      if (changed) await brandsApi.update(brand.id, { applicationId: selected?.id ?? null });
    },
    onSuccess: () => onSaved(fetchId),
  });
  function choose(app: Application | null) {
    setSelected(app);
    if (!app) setFetchStores(false);
    save.reset();
  }
  function close() {
    if (!save.isPending) onClose();
  }
  const action = unlinking ? labels.unlink : fetchId
    ? changed ? labels.saveFetch : labels.fetchOnly
    : t('common.save');

  return <Modal className="brand-app-modal" title={t('pages.brandDetail.modalLinkApp')} onClose={close}
    footer={<>
      <button className="btn btn-ghost" disabled={save.isPending} onClick={close}>{t('common.cancel')}</button>
      <button className={unlinking ? 'btn btn-danger' : 'btn btn-primary'} onClick={() => save.mutate()}
        disabled={save.isPending || running || (!changed && !fetchId)}>
        {save.isPending ? t('common.saving') : action}
      </button>
    </>}>
    <fieldset className="brand-app-body" disabled={save.isPending} onKeyDown={event => {
      if (event.key === 'Escape') close();
    }}>
      <div className="brand-app-context">
        <div><strong>{brand.brandName}</strong><small>Brand ID · <code>{brand.brandId}</code></small></div>
        <span>{country}</span>
      </div>

      <div className="brand-app-summary">
        <div>
          <small>{changed ? labels.selected : labels.current}</small>
          <strong>{selected?.appName ?? t('pages.brandDetail.appNone')}</strong>
          {selected && <code>{selected.appId}</code>}
        </div>
        {changed
          ? <button className="btn btn-ghost btn-sm" onClick={() => choose(brand.application ?? null)}>{labels.undo}</button>
          : selected && <button className="brand-app-unlink" onClick={() => choose(null)}>{labels.unlink}</button>}
      </div>

      {unlinking ? <p className="brand-app-warning" role="status">{labels.removeHelp}</p> : <>
        <div className="brand-app-search">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <circle cx="10.5" cy="10.5" r="7.5"/><path d="m16 16 5 5"/>
          </svg>
          <input autoFocus type="search" className="form-input" autoComplete="off" value={input}
            placeholder={labels.search} aria-label={labels.search}
            onChange={event => { setInput(event.target.value); setPage(1); }} />
        </div>
        <div className="brand-app-options" key={search + '-' + page} role="radiogroup"
          aria-label={t('pages.brandDetail.appLabel')} aria-busy={waiting || options.isLoading}>
          {waiting || options.isLoading ? <p role="status">{t('common.loading')}</p>
            : options.isError ? <p role="alert">{labels.loadError} <button className="btn btn-ghost btn-sm" onClick={() => void options.refetch()}>{labels.retry}</button></p>
            : !options.data?.data.length ? <p role="status">{search ? labels.noResults : <>
              {t('pages.brandDetail.noAppsYet').replace('{country}', brand.country)}{' '}
              <Link to="/applications">{t('pages.brandsList.createOneArrow')}</Link>
            </>}</p>
            : options.data.data.map(app => <label key={app.id} className={app.id === selected?.id ? 'is-selected' : ''}>
              <input type="radio" name="linkedApplication" checked={selected?.id === app.id} onChange={() => choose(app)}/>
              <strong>{app.appName}</strong>
              <code>{app.appId}</code>
            </label>)}
        </div>
        {!waiting && pages > 1 && <nav className="brand-app-pages" aria-label={labels.pages}>
          <span aria-live="polite">{(page - 1) * pageSize + 1}–{Math.min(page * pageSize, options.data!.total)} {t('common.of')} {options.data!.total}</span>
          <button className="btn btn-ghost btn-sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>{labels.previous}</button>
          <button className="btn btn-ghost btn-sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>{labels.next}</button>
        </nav>}

        <label className={'brand-app-fetch' + (fetchId ? ' is-selected' : '')}>
          <input type="checkbox" disabled={!canFetch || !selected || running} checked={Boolean(fetchId)}
            onChange={event => setFetchStores(event.target.checked)} />
          <span>
            <strong>{labels.fetch}</strong>
            <small>{canFetch ? labels.help : labels.noAccess}</small>
            {local && canFetch && <small>{labels.local}</small>}
          </span>
        </label>
      </>}
      {running && <p className="brand-app-warning" role="status">{labels.running} {labels.background}</p>}
      {save.isError && <p className="error-banner" role="alert">{labels.saveError}</p>}
    </fieldset>
  </Modal>;
}

export default function BrandApplicationPanel({ brand, canFetch, open, onClose }: Props) {
  const { lang } = useLang();
  const labels = brandApplicationText[lang];
  const qc = useQueryClient();
  const appId = brand.application?.id ?? '';
  const job = useQuery({
    queryKey: statusKey(brand.id, appId),
    queryFn: () => brandStoreFetchApi.status(brand.id, appId),
    enabled: canFetch && Boolean(appId),
    refetchInterval: query => busy(query.state.data) && !query.state.error ? 2500 : false,
    retry: (count, error) => !conflict(error) && count < 1,
  });

  const launch = useMutation({
    mutationFn: (id: string) => brandStoreFetchApi.start(brand.id, id),
    onSuccess: async (result, id) => {
      const queryKey = statusKey(brand.id, id);
      await qc.cancelQueries({ queryKey });
      qc.setQueryData(queryKey, result);
    },
  });

  const status = job.data;
  const failedStart = launch.isError && launch.variables === appId;
  const started = launch.isPending && launch.variables === appId;
  const running = started || (busy(status) && !job.isError);
  const completed = status?.status === 'completed';
  const result = status?.result;
  const failed = status?.status === 'failed';
  const stale = conflict(job.error) || (failedStart && conflict(launch.error));

  useEffect(() => {
    if (!canFetch || !appId) return;
    if (stale || completed || failed) void qc.invalidateQueries({ queryKey: ['brand', brand.id] });
    if (completed || failed) {
      void qc.invalidateQueries({ queryKey: ['shops', { brandId: brand.id }] });
      void qc.invalidateQueries({ queryKey: ['brands'] });
      void qc.invalidateQueries({ queryKey: ['sftp-applications'] });
    }
  }, [appId, brand.id, canFetch, completed, failed, qc, stale, status?.updatedAt]);

  function saved(fetchId?: string) {
    launch.reset();
    if (fetchId) launch.mutate(fetchId);
    void qc.invalidateQueries({ queryKey: ['brand', brand.id] });
    void qc.invalidateQueries({ queryKey: ['brands'] });
    void qc.invalidateQueries({ queryKey: ['sftp-applications'] });
    void qc.invalidateQueries({ queryKey: ['sftp-dictionary'] });
    onClose();
  }

  const show = canFetch && appId && (started || failedStart || job.isError || (status && status.status !== 'idle'));
  const text = storeFetchText[lang];
  const partial = completed && result && needsVerification(result);
  const counts = result && applicationCounts(result, text);
  const warning = !started && (failedStart || job.isError || failed || partial || result?.inventoryMissing);
  const title = started ? labels.queued : failedStart ? labels.queueError : job.isError ? labels.statusError
    : failed ? labels.failed : status?.status === 'queued' ? labels.queued : running ? labels.running
    : result?.inventoryMissing ? labels.noInventory : partial ? text.partial : result?.totalShops === 0 ? labels.empty : labels.done;
  return <>
    {show && <div className={'brand-fetch-notice' + (warning ? ' is-warning' : running ? ' is-running' : '')} role="status">
      <div>
        <strong>{title}</strong>
        {running && <span>{labels.background}</span>}
        {stale && <span>{text.stale}</span>}
        {completed && result && !running && !failedStart && !job.isError && (result.inventoryMissing
          ? <span>{labels.kept} · {result.totalShops}</span> : <>
            <span>{result.source === 'local' ? labels.inventory : 'DiDi'} · {text.stores} {result.totalShops}
              {' · '}{labels.created} {result.created} · {labels.updated} {result.updated}
              {result.skipped > 0 && ' · ' + labels.skipped + ' ' + result.skipped}
            </span>
            {!!result.missingLocal && <span>{text.pending} <b>{result.missingLocal}</b> · {text.kept}</span>}
            {!!result.conflicts && <span>{text.conflicts} <b>{result.conflicts}</b> · {text.checkIds}</span>}
            {counts && <span>{counts}</span>}
          </>)}
      </div>
      {status?.updatedAt && !running && !failedStart && !job.isError && <time dateTime={status.updatedAt}>
        {new Date(status.updatedAt).toLocaleString(intlLocaleForLang(lang), { dateStyle: 'medium', timeStyle: 'short' })}
      </time>}
      {!stale && !running && warning && <button className="btn btn-ghost btn-sm"
        onClick={() => job.isError ? void job.refetch() : launch.mutate(appId)}>{labels.retry}</button>}
    </div>}
    {open && <LinkModal brand={brand} canFetch={canFetch} running={running} onClose={onClose} onSaved={saved}/>}
  </>;
}
