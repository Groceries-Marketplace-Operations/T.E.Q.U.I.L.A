import { useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import Modal from '../../components/ui/Modal';
import { autoFetchApi } from '../../api';
import { intlLocaleForLang, useLang, useT } from '../../i18n';
import { checkPage, indexChecks, type StoreCheck, type StoreCheckState } from './storeFetchReview';
import { checkReason, storeFetchText } from './storeFetchText';

interface Props {
  poolId: string;
  brandId: string;
  brandName: string;
  timezone: string;
  onClose: () => void;
}

export default function StoreCheckDetails({ poolId, brandId, brandName, timezone, onClose }: Props) {
  const { lang } = useLang();
  const labels = storeFetchText[lang];
  const t = useT();
  const locale = intlLocaleForLang(lang);
  const [text, setText] = useState('');
  const [filter, setFilter] = useState<StoreCheckState | 'all'>('all');
  const [page, setPage] = useState(1);
  const table = useRef<HTMLDivElement>(null);
  // Only this mounted dialog requests shop detail. Neither background pool
  // refreshes nor searches, filters or paging issue another request.
  const checks = useQuery<StoreCheck[]>({
    queryKey: ['auto-fetch-store-checks', poolId, brandId],
    queryFn: async ({ signal }) => {
      const { data } = await autoFetchApi.storeChecks(poolId, brandId, signal);
      if (!Array.isArray(data)) throw new Error('Invalid store check list');
      return data;
    },
    retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false, gcTime: 0,
  });
  const { entries, counts } = useMemo(() => indexChecks(checks.data ?? [], checks.dataUpdatedAt),
    [checks.data, checks.dataUpdatedAt]);
  const results = checkPage(entries, text, filter, page);
  const dateFormat = useMemo(() => new Intl.DateTimeFormat(locale,
    { dateStyle: 'short', timeStyle: 'short', timeZone: timezone }), [locale, timezone]);
  const date = (value: string | null) => value && Number.isFinite(Date.parse(value))
    ? <time dateTime={value}>{dateFormat.format(new Date(value))}</time> : '—';
  const filters = { all: t('common.all'), pending: labels.awaiting, stale: labels.older, verified: labels.verified };

  function goTo(next: number) {
    setPage(next);
    if (table.current) table.current.scrollTop = 0;
  }

  return <Modal title={labels.freshness + ' · ' + brandName} size="wide" className="auto-check-dialog" onClose={onClose}>
    <div onKeyDown={event => { if (event.key === 'Escape') onClose(); }}>
      <div className="auto-check-toolbar">
        <input className="form-input" type="search" autoFocus value={text} placeholder={labels.search}
          aria-label={labels.search} onChange={e => { setText(e.target.value); goTo(1); }} />
        <button className="btn btn-ghost btn-sm" disabled={checks.isFetching}
          onClick={() => void checks.refetch()}>{checks.isError ? labels.retry : labels.refreshList}</button>
      </div>
      {checks.isError && <p role="alert">{labels.loadError}</p>}
      {checks.isLoading && <p role="status">{t('common.loading')}</p>}
      {checks.data && <>
        <div className="auto-check-filters" role="group" aria-label={labels.reason}>
          {(['all', 'pending', 'stale', 'verified'] as const).map(key =>
            <button key={key} className={'btn btn-sm ' + (key === filter ? 'btn-primary' : 'btn-ghost')}
              aria-pressed={key === filter} onClick={() => { setFilter(key); goTo(1); }}>
              {filters[key]} · {(key === 'all' ? entries.length : counts[key]).toLocaleString(locale)}
            </button>)}
        </div>
        <p className="auto-check-caption">{timezone} · {labels.explanation}</p>
        <div className="table-wrap auto-check-results" ref={table} aria-busy={checks.isFetching}>
          <table>
            <thead><tr>
              <th>{labels.shop}</th><th>Shop ID</th><th>App Shop ID</th><th>{labels.reason}</th>
              <th>{labels.checkedAt}</th><th>{labels.confirmedAt}</th>
            </tr></thead>
            <tbody>
              {results.rows.map(({ row, state }) => <tr key={row.shopId}>
                <td>{row.name || '—'}</td>
                <td className="td-mono">{row.shopId}</td>
                <td className="td-mono">{row.appShopId}</td>
                <td><span className={'auto-check-state is-' + state}>
                  {state === 'pending' ? checkReason(row.reason, labels) : filters[state]}
                </span>
                  {state === 'stale' && row.reason !== 'confirmed' && <div>{checkReason(row.reason, labels)}</div>}
                </td>
                <td>{date(row.checkedAt)}</td><td>{date(row.confirmedAt)}</td>
              </tr>)}
              {!results.count && <tr><td colSpan={6}>{labels.noMatches}</td></tr>}
            </tbody>
          </table>
        </div>
        <div className="auto-check-pagination">
          <button className="btn btn-ghost btn-sm" disabled={results.current <= 1}
            onClick={() => goTo(results.current - 1)}>{t('common.previous')}</button>
          <span aria-live="polite">{results.count ? results.offset + 1 : 0}–{results.offset + results.rows.length}
            {' / '}{results.count.toLocaleString(locale)}</span>
          <button className="btn btn-ghost btn-sm" disabled={results.current >= results.pages}
            onClick={() => goTo(results.current + 1)}>{t('common.next')}</button>
        </div>
      </>}
    </div>
  </Modal>;
}
