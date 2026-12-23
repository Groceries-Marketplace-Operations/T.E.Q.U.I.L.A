import { useQuery } from '@tanstack/react-query';
import { useLang } from '../../i18n';
import client from '../../api/client';

const labels = {
  es: { title: 'Conexiones a PostgreSQL', orders: 'Órdenes', api: 'Usuarios y API', open: 'Aperturas y CR', jobs: 'Otras automatizaciones', sftp: 'SFTP a API',
    busy: 'ocupadas', timeouts: 'Esperas agotadas', lock: 'Bloqueadas', latency: 'Latencia P95',
    help: 'Ocupadas sobre el límite de cada grupo. P95 incluye la espera y la consulta en las últimas 256 operaciones. Los tiempos agotados se cuentan desde el arranque.',
    reduced: 'Carga secundaria reducida para priorizar las órdenes', unavailable: 'No se pudieron consultar las conexiones.' },
  en: { title: 'PostgreSQL connections', orders: 'Orders', api: 'Users and API', open: 'Openings and CR', jobs: 'Other automations', sftp: 'SFTP to API',
    busy: 'busy', timeouts: 'Pool timeouts', lock: 'Blocked', latency: 'P95 latency',
    help: 'Busy connections out of the pool limit. P95 includes waiting and execution over the last 256 operations. Timeouts since startup.',
    reduced: 'Background work slowed to prioritize orders', unavailable: 'Could not load database connections.' },
  zh: { title: 'PostgreSQL 连接', orders: '订单', api: '用户及 API', open: '开店和完成率', jobs: '其他自动化', sftp: 'SFTP 到 API',
    busy: '占用', timeouts: '连接池超时', lock: '阻塞', latency: 'P95 延迟',
    help: '各组已占用连接数与上限。P95 包括最近 256 次操作的等待与执行时间。超时数自启动时累计。',
    reduced: '已降低后台任务负载，优先处理订单', unavailable: '无法加载数据库连接。' },
};

interface Snapshot {
  checkedAt: string;
  throttled: boolean;
  pools: { role: 'api' | 'orders' | 'jobs' | 'open' | 'sftp'; limit: number; busy: number;
    locked: number; p95Ms: number | null; timeouts: number; pressure: boolean }[];
}

export function DatabasePools() {
  const { lang } = useLang();
  const t = labels[lang === 'es' ? 'es' : lang.startsWith('zh') ? 'zh' : 'en'];
  const { data, isError } = useQuery({
    queryKey: ['admin-connection-pools'],
    queryFn: ({ signal }) => client.get<Snapshot>('/admin/connection-pools', { signal }).then(r => r.data),
    refetchInterval: 10_000, retry: false,
  });
  if (isError) return <p role="alert">{t.unavailable}</p>;
  if (!data) return null;
  return <section className="card" style={{ marginBottom: 16 }}>
    <div style={{ display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: 12 }}>
      <strong>{t.title}</strong>
      <time dateTime={data.checkedAt} style={{ color: 'var(--muted)', fontSize: 12 }}>{new Date(data.checkedAt).toLocaleTimeString()}</time>
      {data.throttled && <strong role="status" style={{ color: 'var(--warning)' }}>{t.reduced}</strong>}
    </div>
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: 18, margin: '16px 0' }}>
      {data.pools.map(p => <div key={p.role}>
        <strong>{t[p.role]}</strong>
        <div style={{ marginTop: 5, fontSize: 14 }}>{p.busy} / {p.limit} {t.busy}</div>
        <progress aria-label={t[p.role]} value={p.busy} max={p.limit}
          style={{ width: '100%', accentColor: p.pressure || p.busy >= p.limit ? 'var(--danger)' : 'var(--success)' }} />
        {[[t.latency, p.p95Ms == null ? '—' : p.p95Ms + ' ms'], [t.lock, p.locked], [t.timeouts, p.timeouts]].map(([name, value]) =>
          <div key={name} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, lineHeight: 1.7, fontSize: 12 }}>
            <span style={{ color: 'var(--muted)' }}>{name}</span><b>{value}</b>
          </div>)}
      </div>)}
    </div>
    <small style={{ color: 'var(--muted)' }}>{t.help}</small>
  </section>;
}
