import { useAuth } from '../auth/AuthContext';
import CckAttemptsPanel from '../components/applications/CckAttemptsPanel';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import OrderWebhookValuePanel from '../components/applications/OrderWebhookValuePanel';
import { applicationsApi } from '../api';
import OrderWebhookLogsPanel from '../components/applications/OrderWebhookLogsPanel';
import '../components/applications/order-webhook-logs.css';
import Topbar from '../components/layout/Topbar';
import { useLang, useT } from '../i18n';
import type { Application, Paginated } from '../types';

const APPLICATION_PAGE_SIZE = 100;

async function loadActiveApplications() {
  const firstResponse = await applicationsApi.list({ page: 1, limit: APPLICATION_PAGE_SIZE });
  const firstPage = firstResponse.data as Paginated<Application>;
  const pageCount = Math.ceil(firstPage.total / APPLICATION_PAGE_SIZE);
  if (pageCount <= 1) return firstPage.data;

  const remainingPages = await Promise.all(
    Array.from({ length: pageCount - 1 }, (_, index) => applicationsApi.list({
      page: index + 2,
      limit: APPLICATION_PAGE_SIZE,
    }).then(response => (response.data as Paginated<Application>).data)),
  );
  return [firstPage.data, ...remainingPages].flat();
}

export default function OrderWebhookLogsPage() {
  const t = useT();
  const { lang } = useLang();
  const l = (es: string, en: string, zh: string) => lang === 'es' ? es : lang === 'zh-CN' ? zh : en;
  const [params, setParams] = useSearchParams();
  const { account } = useAuth();
  const canSeeCck = account?.roles.includes('super_admin') ?? false;
  const cck = canSeeCck && params.get('view') === 'cck';
  const logs = params.get('view') === 'requests';
  const values = !cck && !logs;
  const applicationId = params.get('applicationId') ?? '';
  const switchView = (view: 'value' | 'requests' | 'cck') => {
    const next = new URLSearchParams(params);
    if (view !== 'value') next.set('view', view);
    else next.delete('view');
    setParams(next);
  };
  const applicationsQuery = useQuery<Application[]>({
    queryKey: ['applications', 'order-webhook-log-filter'],
    queryFn: loadActiveApplications,
  });

  return (
    <>
      <Topbar breadcrumb={[
        { label: t('nav.applications'), href: '/applications' },
        { label: t('nav.orderWebhookLogs') },
      ]} />
      <main className="main-content">
        <div className="page-header">
          <div className="page-header-info">
            <h1>{l('Webhooks de órdenes', 'Order webhooks', '订单 Webhook')}</h1>
            <p>{cck ? l(
              'MX_P_CircleK · whcck.com · Solo guardamos el JSON de cancelaciones totales de órdenes que la tienda nunca confirmó. Si llega una confirmación tardía, borramos todos los intentos de esa orden.',
              'MX_P_CircleK · whcck.com · We keep JSON only for fully cancelled orders the store never confirmed. A late store confirmation removes all attempts for that order.',
              'MX_P_CircleK · whcck.com · 仅保留门店从未确认且整单取消的事件 JSON。若之后收到门店确认，将删除该订单的全部推送尝试记录。',
            ) : logs ? t('pages.applications.orderWebhookLogsPageSubtitle') : l(
              'Valor de las órdenes confirmadas por Tequila con el importe reportado por DiDi (order_price).',
              'Orders confirmed by Tequila, valued at the order_price reported by DiDi.',
              'Tequila 确认的订单金额，采用 DiDi 上报的 order_price。')}</p>
          </div>
        </div>

        {applicationsQuery.isError && (
          <div className="error-banner">
            {t('pages.applications.orderWebhookLogsApplicationsLoadError')}
          </div>
        )}

        <div className="tabs owv-tabs">
          <button type="button" className={values ? 'tab active' : 'tab'} aria-pressed={values} onClick={() => switchView('value')}>
            {l('Valor confirmado', 'Confirmed value', '确认金额')}
          </button>
          <button type="button" className={logs ? 'tab active' : 'tab'} aria-pressed={logs} onClick={() => switchView('requests')}>
            {l('Solicitudes', 'Requests', '请求记录')}
          </button>
          {canSeeCck && (
            <button type="button" className={cck ? 'tab active' : 'tab'} aria-pressed={cck} onClick={() => switchView('cck')}>
              {l('Envíos CCK', 'CCK deliveries', 'CCK 推送')}
            </button>
          )}
        </div>
        {cck && <CckAttemptsPanel/>}
        <div hidden={!values}>
          <OrderWebhookValuePanel key={applicationId} applications={applicationsQuery.data ?? []}
            initialApplicationId={applicationId} active={values}/>
        </div>
        <div hidden={!logs}>
          <OrderWebhookLogsPanel key={applicationId} active={logs} initialApplicationId={applicationId}
            applications={applicationsQuery.data ?? []} applicationsLoading={applicationsQuery.isLoading}/>
        </div>
      </main>
    </>
  );
}
