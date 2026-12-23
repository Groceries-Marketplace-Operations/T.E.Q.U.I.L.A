import { useEffect, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import client from '../../api/client';
import Topbar from '../../components/layout/Topbar';
import Paginator from '../../components/ui/Paginator';
import SearchableSelect from '../../components/ui/SearchableSelect';
import { intlLocaleForLang, useLang, useT } from '../../i18n';
import { monitorCopy, type MonitorLabel } from './store-monitor-copy';
import { monitorMetrics } from './store-monitor-metrics';
import './store-monitor.css';

const states = ['open', 'closed', 'protected', 'unknown'] as const;
type State = typeof states[number];
type Counts = Record<State | 'total', number>;
interface Report {
  asOf: string;
  lastVerified: string | null;
  liveStores: number;
  independentReadings?: number;
  counts: Counts;
  closedByRejection: number;
  groups: (Counts & { key: string; name: string })[];
  brands: { id: string; name: string }[];
  cities: string[];
  rows: {
    name: string | null; country: string; city: string | null; brandName: string;
    shopId: string; appShopId: string; state: State; reason: MonitorLabel; code: string | null;
    recordedAt: string | null; source?: 'monitor' | 'auto_open' | null; poolName: string | null;
  }[];
  page: number; pageSize: number; total: number;
}
interface Filters {
  country?: string; brandId?: string; city?: string; search?: string;
  state?: State; group: 'brand' | 'city'; hours: number; page: number;
}
const initial: Filters = { hours: 6, page: 1, group: 'brand' };
const endpoint = '/integrations/auto-open/monitor';
const icons = {
  refresh: 'M20 11a8 8 0 1 0-2.3 6 M20 4v7h-7',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6',
  help: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 11v5m0-9v.25',
  open: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l3 3 5-6',
  closed: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12h8',
  protected: 'M12 2 3.5 6v5c0 6 4.5 9 8.5 11 4-2 8.5-5 8.5-11V6L12 2ZM9 12l2 2 4-4',
  unknown: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
  clear: 'M5 5l14 14M19 5 5 19',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
};
function Icon({ name }: { name: keyof typeof icons }) {
  return <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={icons[name]} />
  </svg>;
}

function Distribution({ counts }: { counts: Counts }) {
  return <div className="sm-bar" aria-hidden="true">{states.map(s =>
    counts[s] > 0 && <span key={s} className={'sm-' + s} style={{ flex: counts[s] }} />
  )}</div>;
}

export default function StoreMonitorPage() {
  const { lang } = useLang();
  const t = useT();
  const label = monitorCopy(lang);
  const locale = intlLocaleForLang(lang);
  const [filters, setFilters] = useState<Filters>(initial);
  const [search, setSearch] = useState('');
  const [help, setHelp] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [downloadError, setDownloadError] = useState(false);
  const update = (patch: Partial<Filters>) => setFilters(f => ({ ...f, page: 1, ...patch }));
  const reset = () => { setSearch(''); setFilters(initial); };
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const value = search.trim() || undefined;
      setFilters(f => f.search === value ? f : { ...f, search: value, page: 1 });
    }, 300);
    return () => clearTimeout(timer);
  }, [search]);
  const report = useQuery<Report>({
    queryKey: ['store-monitor', filters],
    queryFn: ({ signal }) => client.get<Report>(endpoint, { params: filters, signal }).then(r => r.data),
    refetchInterval: 60_000, refetchIntervalInBackground: false, retry: 1, gcTime: 90_000,
    placeholderData: keepPreviousData,
  });
  const { data, isFetching, isError, isPlaceholderData } = report;
  const metrics = data && monitorMetrics(data);
  const dirty = Boolean(filters.country || filters.brandId || filters.city || search || filters.state || filters.hours !== initial.hours);
  const number = new Intl.NumberFormat(locale).format;
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format;
  const time = new Intl.DateTimeFormat(locale, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format;
  const age = (value: string) => {
    const minutes = Math.floor((Date.parse(data!.asOf) - Date.parse(value)) / 60_000);
    if (minutes < 1) return label('now');
    return minutes < 60 ? minutes + ' ' + label('minAgo') : Math.floor(minutes / 60) + ' ' + label('hAgo');
  };
  const metric = filters.state ?? 'open';
  const download = async () => {
    setExporting(true);
    setDownloadError(false);
    try {
      const file = await client.get<Blob>(endpoint + '.xlsx', { params: filters, responseType: 'blob' });
      const url = URL.createObjectURL(file.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'Tequila-stores-' + new Date().toISOString().slice(0, 10) + '.xlsx';
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch { setDownloadError(true); }
    finally { setExporting(false); }
  };
  const selectProps = { clearLabel: label('clear'), moreResultsLabel: label('more'), emptyMessage: label('empty') };
  return <>
    <Topbar breadcrumb={[{ label: t('nav.integrations') }, { label: t('nav.storeMonitor') }]} />
    <main className="main-content sm-page">
      <div className="sm-heading">
        <div>
          <h1>{t('nav.storeMonitor')}</h1>
          <div className="sm-row sm-subtitle">
            {label('subtitle')}
            <button type="button" onClick={() => setHelp(!help)} aria-expanded={help} className="sm-link"><Icon name="help" /> {label('guide')}</button>
          </div>
        </div>
        <div className="sm-row sm-actions">
          <button className="btn btn-ghost" disabled={isFetching} onClick={() => report.refetch()}>
            <Icon name="refresh" />{label('refresh')}
          </button>
          <button className="btn btn-primary" disabled={!data?.total || exporting || isPlaceholderData || isError || search.trim() !== (filters.search ?? '')} onClick={download}>
            <Icon name="download" />{label('download')}{exporting && '…'}
          </button>
        </div>
      </div>
      {help && <section className="sm-guide">{(['about', 'aboutVerification', 'about2', 'about3'] as const).map(key => <p key={key}>{label(key)}</p>)}</section>}
      {(isError || downloadError) && <div className="sm-warning" role="alert">{label(isError ? 'error' : 'exportError')}</div>}
      <div className="sm-filters">
        <label className="sm-search">
          <Icon name="search" />
          <input className="form-input" type="search" maxLength={120} value={search} onChange={e => setSearch(e.target.value)} aria-label={label('search')} placeholder={label('search')} />
        </label>
        <select className="form-select" aria-label={label('countries')} value={filters.country ?? ''} onChange={e => update({ country: e.target.value || undefined, brandId: undefined, city: undefined })}>
          <option value="">{label('countries')}</option>
          {(['MX', 'CO', 'CR'] as const).map(c => <option key={c} value={c}>{label(c)}</option>)}
        </select>
        <SearchableSelect {...selectProps} value={filters.brandId ?? ''} ariaLabel={label('brands')} placeholder={label('brands')}
          options={(data?.brands ?? []).map(b => ({ value: b.id, label: b.name, description: b.id }))}
          onChange={id => update({ brandId: id || undefined, city: undefined })} />
        <SearchableSelect {...selectProps} value={filters.city ?? ''} ariaLabel={label('cities')} placeholder={label('cities')}
          options={(data?.cities ?? []).map(city => ({ value: city, label: city }))} onChange={city => update({ city: city || undefined })} />
        <label className="sm-window" title={label('window')}><Icon name="clock" />
          <select className="form-select" aria-label={label('window')} value={filters.hours} onChange={e => update({ hours: Number(e.target.value) })}>
            {[1, 3, 6, 12, 24].map(h => <option key={h} value={h}>{h === 1 ? label('hour') : label('hours') + ' ' + h + ' h'}</option>)}
          </select>
        </label>
        <button className="sm-reset" title={label('clear')} aria-label={label('clear')} disabled={!dirty} onClick={reset}><Icon name="clear" /></button>
      </div>
      {!data && !isError && <div className="sm-empty" role="status">{label('loading')}</div>}
      {data && metrics && <div className={isPlaceholderData ? 'sm-changing' : ''} aria-busy={isFetching}>
        <section className="sm-surface sm-overview" aria-label={label('distribution')}>
          <div className="sm-totals">
            <button className="sm-kpi sm-total" aria-pressed={!filters.state} onClick={() => update({ state: undefined })}>
              <span>{label('all')}</span>
              <strong>{number(data.counts.total)}</strong>
              <small>{data.counts.total ? percent(metrics.verified / data.counts.total) : '—'} {label('verified')}</small>
            </button>
            {states.map(s => <button key={s} className={'sm-kpi sm-' + s} aria-pressed={filters.state === s}
              onClick={() => update({ state: filters.state === s ? undefined : s })}>
              <span><Icon name={s} />{label(s)}</span>
              {(s === 'open' && !data.lastVerified) || (s === 'closed' && !metrics.showClosed)
                ? <strong>—</strong>
                : <><strong>{number(data.counts[s])}</strong>
                  <small>{data.counts.total ? percent(data.counts[s] / data.counts.total) : '—'}</small></>}
            </button>)}
          </div>
          <Distribution counts={data.counts} />
          <div className="sm-snapshot">
            {data.counts.closed > 0 && <span className="sm-closed-detail">
              <b>{label('closed')}</b>
              <span>{number(metrics.verifiedClosed)} {label('closedVerified')}</span>
              <span>{number(metrics.rejected)} {label('closedRejected')}</span>
            </span>}
            {data.independentReadings != null && data.counts.total > 0 && <span>
              {label('independentReadings')} <b>{number(data.independentReadings)} / {number(data.counts.total)}</b>
            </span>}
            <span>{label('checked')} <b>{data.lastVerified ? <time dateTime={data.lastVerified}>{time(new Date(data.lastVerified))}</time> : '—'}</b></span>
            <span><Icon name="refresh" /> {label('minute')} · {label('snapshot')} <b><time dateTime={data.asOf}>{time(new Date(data.asOf))}</time></b></span>
          </div>
        </section>
        <div className="sm-layout">
          <section className="sm-surface sm-breakdown">
            <header className="sm-panel-heading">
              <h2>{label('distribution')}</h2>
              <div className="sm-switch">
                {(['brand', 'city'] as const).map(g => <button key={g} aria-pressed={filters.group === g}
                  onClick={() => update({ group: g })}>{label(g)}</button>)}
              </div>
            </header>
            <div className="sm-axis"><span>{label(filters.group)} · {data.groups.length}</span><span>{label(metric)} / {label('stores')}</span></div>
            <div className="sm-groups" key={[filters.group, filters.state, filters.country, filters.brandId, filters.city, filters.search].join('|')}>
              {data.groups.map(g => {
                const selected = (filters.group === 'city' ? filters.city : filters.brandId) === g.key;
                const detail = states.map(s => label(s) + ' ' + number(g[s])).join(' · ');
                return <button className="sm-group" key={g.key} title={(g.name || label('noCity')) + ' · ' + detail} aria-pressed={selected}
                  aria-label={(g.name || label('noCity')) + ' · ' + detail} disabled={!g.key}
                  onClick={() => update(filters.group === 'city' ? { city: selected ? undefined : g.key } : { brandId: selected ? undefined : g.key })}>
                  <span className="sm-group-top"><b>{g.name || label('noCity')}</b><span><strong className={'sm-' + metric}>{metric === 'open' && !g.open && !g.closed ? '—' : number(g[metric])}</strong> / {number(g.total)}</span></span>
                  <Distribution counts={g} />
                </button>;
              })}
              {!data.groups.length && <p className="sm-empty">{label('empty')}</p>}
            </div>
          </section>
          <section className="sm-surface sm-stores">
            <header className="sm-panel-heading"><h2>{label('stores')} <span className="sm-count">{number(data.total)}</span></h2>
              {filters.state && <button className={'sm-chip sm-' + filters.state} onClick={() => update({ state: undefined })}>{label(filters.state)} <Icon name="clear" /></button>}
            </header>
            <div className="sm-scroll">
              <table>
                <thead><tr><th>{label('store')}</th><th>{label('brand')} · {label('location')}</th><th>{label('status')}</th><th>{label('time')}</th></tr></thead>
                <tbody>{data.rows.map(row => <tr key={row.shopId}>
                  <td><b>{row.name || row.shopId}</b><div className="sm-ids"><span>Shop ID {row.shopId}</span><span>App Shop ID {row.appShopId}</span></div></td>
                  <td><b>{row.brandName}</b><small>{row.country}{row.city && ' · ' + row.city}</small></td>
                  <td><span className={'sm-chip sm-' + row.state}>{label(`${row.state}One`)}</span>
                    <small>{label(row.reason)}{row.code && <> · <span className="sm-code">{label('code')} {row.code}</span></>}</small></td>
                  <td title={row.poolName || undefined}>{row.recordedAt
                    ? <>
                      <time dateTime={row.recordedAt}>{time(new Date(row.recordedAt))}</time>
                      <small>{age(row.recordedAt)}</small>
                      {row.source && <small>{label(row.source)}</small>}
                    </> : '—'}</td>
                </tr>)}</tbody>
              </table>
              {!data.rows.length && <div className="sm-empty">{label('empty')} {dirty && <button onClick={reset} className="sm-link">{label('clear')}</button>}</div>}
            </div>
            <div className="sm-pages"><Paginator page={data.page} total={data.total} limit={data.pageSize} onChange={page => update({ page })} /></div>
          </section>
        </div>
      </div>}
    </main>
  </>;
}
