import { BrowserRouter, Navigate, Routes, Route } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthProvider } from './auth/AuthContext';
import { LangProvider, useT } from './i18n';
import PrivateRoute from './auth/PrivateRoute';
import AppLayout from './components/layout/AppLayout';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import BrandsList from './pages/brands/BrandsList';
import BrandDetail from './pages/brands/BrandDetail';
import ShopsList from './pages/shops/ShopsList';
import TasksList from './pages/tasks/TasksList';
import TaskDetail from './pages/tasks/TaskDetail';
import HoursApprovalsPage from './pages/tasks/HoursApprovalsPage';
import NewTaskPage from './pages/tasks/NewTaskPage';
import TaskTypesList from './pages/task-types/TaskTypesList';
import TaskTypeDetail from './pages/task-types/TaskTypeDetail';
import BpoQueue from './pages/bpo/BpoQueue';
import BpoManagement from './pages/bpo/BpoManagement';
import SectionsList from './pages/sections/SectionsList';
import Config from './pages/Config';
import SettingsPage from './pages/settings/SettingsPage';
import ApplicationsPage from './pages/ApplicationsPage';
import OrderWebhookLogsPage from './pages/OrderWebhookLogsPage';
import InvitePage from './pages/InvitePage';
import AuthCallback from './pages/AuthCallback';
import AuthError from './pages/AuthError';
import NotFound from './pages/NotFound';
import AdminPanel from './pages/admin/AdminPanel';
import SftpApplicationsPage from './pages/admin/SftpApplicationsPage';
import { lazy, Suspense } from 'react';
import PermissionRoute from './auth/PermissionRoute';
import { useAuth } from './auth/AuthContext';
import { fallbackHomePath, hasPermission, sftpProcessingReadPermissions, stockControlReadPermissions, taskCreationPermissions } from './auth/permissions';
import AccessDenied from './pages/AccessDenied';
import RoleAccessPage from './pages/admin/RoleAccessPage';
import StoreOnboardingPage from './pages/integrations/StoreOnboardingPage';
import { ThemeProvider } from './theme/ThemeContext';
import AppShopInventoryPage from './pages/admin/AppShopInventoryPage';

const StoreMonitorPage = lazy(() => import('./pages/integrations/StoreMonitorPage'));
const AutoFetchPage = lazy(() => import('./pages/integrations/AutoFetchPage'));
const CompletionRatePage = lazy(() => import('./pages/integrations/CompletionRatePage'));
const PromotionApiPage = lazy(() => import('./pages/integrations/PromotionApiPage'));
const PromoManagerPage = lazy(() => import('./pages/integrations/PromoManagerPage'));
const FileIntegrationsPage = lazy(() => import('./pages/integrations/FileIntegrationsPage'));
const StoreEmergenciesPage = lazy(() => import('./pages/integrations/StoreEmergenciesPage'));
const ForcedOpenStoresPage = lazy(() => import('./pages/integrations/ForcedOpenStoresPage'));
const IntegrationsPage = lazy(() => import('./pages/integrations/IntegrationsPage'));
const AutoTurnOffItemsPage = lazy(() => import('./pages/integrations/AutoTurnOffItemsPage'));
const SftpApiPage = lazy(() => import('./pages/integrations/SftpApiPage'));
const SftpApiProductsPage = lazy(() => import('./pages/integrations/SftpApiProductsPage'));
const SftpDictionaryPage = lazy(() => import('./pages/integrations/SftpDictionaryPage'));
const StockControlPage = lazy(() => import('./pages/integrations/StockControlPage'));
const qc = new QueryClient({ defaultOptions: { queries: { retry: 1, staleTime: 30_000 } } });

function LoadingPage() {
  const t = useT();
  return <main className="main-content" role="status" aria-busy="true">{t('common.loading')}</main>;
}

const protectedPage = (permission: string | string[], page: React.ReactNode) => (
  <PermissionRoute permission={permission}>
    <Suspense fallback={<LoadingPage />}>{page}</Suspense>
  </PermissionRoute>
);

function HomeRoute() {
  const { account } = useAuth();
  if (hasPermission(account, 'dashboard.view')) return <Dashboard />;
  const first = fallbackHomePath(account);
  return first ? <Navigate to={first} replace /> : <AccessDenied />;
}

function SuperAdminOnly({ children }: { children: React.ReactNode }) {
  const { account } = useAuth();
  return account?.roles.includes('super_admin') ? <>{children}</> : <Navigate to="/access-denied" replace />;
}

function AdminOnly({ children }: { children: React.ReactNode }) {
  const { account } = useAuth();
  return account?.roles.some(role => role === 'admin' || role === 'super_admin')
    ? <>{children}</>
    : <Navigate to="/access-denied" replace />;
}

export default function App() {
  return (
    <QueryClientProvider client={qc}>
      <ThemeProvider>
      <LangProvider>
      <AuthProvider>
        <BrowserRouter basename={import.meta.env.BASE_URL.replace(/\/$/, '')}>
          <Routes>
            <Route path="/login" element={<Login />} />
            <Route path="/auth/callback" element={<AuthCallback />} />
            <Route path="/auth/error" element={<AuthError />} />
            <Route path="/invite/:token" element={<InvitePage />} />
            <Route path="*" element={<NotFound />} />
            <Route path="/" element={<PrivateRoute><AppLayout /></PrivateRoute>}>
              <Route index element={<HomeRoute />} />
              <Route path="brands" element={protectedPage('brands.view', <BrandsList />)} />
              <Route path="brands/:id" element={protectedPage('brands.view', <BrandDetail />)} />
              <Route path="shops" element={protectedPage('brands.view', <ShopsList />)} />
              <Route path="tasks" element={protectedPage('tasks.view', <TasksList />)} />
              <Route path="tasks/new" element={protectedPage(taskCreationPermissions, <NewTaskPage />)} />
              <Route path="tasks/hours-approvals" element={<HoursApprovalsPage />} />
              <Route path="tasks/:id" element={protectedPage('tasks.view', <TaskDetail />)} />
              <Route path="task-types" element={protectedPage('task_types.manage', <TaskTypesList />)} />
              <Route path="task-types/:id" element={protectedPage('task_types.manage', <TaskTypeDetail />)} />
              <Route path="bpo" element={protectedPage('bpo.queue', <BpoQueue />)} />
              <Route path="bpo-management" element={protectedPage('bpo.team', <BpoManagement />)} />
              <Route path="sections" element={protectedPage('sections.manage', <SectionsList />)} />
              <Route path="role-access" element={<SuperAdminOnly><RoleAccessPage /></SuperAdminOnly>} />
              <Route path="admin/app-shop-inventory" element={<SuperAdminOnly><AppShopInventoryPage /></SuperAdminOnly>} />
              <Route path="config" element={protectedPage(['config.users', 'config.invitations', 'config.handlers', 'config.webhooks'], <Config />)} />
              <Route path="settings" element={protectedPage('settings.manage', <SettingsPage />)} />
              <Route path="applications" element={protectedPage('applications.manage', <ApplicationsPage />)} />
              <Route path="applications/webhook-logs" element={protectedPage('applications.update', <OrderWebhookLogsPage />)} />
              <Route path="integrations/auto-open" element={protectedPage('integrations.forced_open', <IntegrationsPage />)} />
              <Route path="integrations/store-monitor" element={protectedPage('integrations.forced_open', <StoreMonitorPage />)} />
              <Route path="integrations/completion-rate" element={protectedPage('integrations.completion_rate', <CompletionRatePage />)} />
              <Route path="integrations/forced-open" element={protectedPage('integrations.forced_open', <ForcedOpenStoresPage />)} />
              <Route path="integrations/auto-turn-off" element={protectedPage('integrations.auto_turn_off', <AutoTurnOffItemsPage />)} />
              <Route path="integrations/auto-stores-fetch" element={protectedPage('integrations.auto_stores_fetch', <AutoFetchPage kind="stores" />)} />
              <Route path="integrations/auto-menu-fetch" element={protectedPage('integrations.auto_menu_fetch', <AutoFetchPage kind="menu" />)} />
              <Route path="integrations/emergencies" element={protectedPage('integrations.emergencies', <StoreEmergenciesPage />)} />
              <Route path="integrations/complex-promotions-sftp" element={protectedPage('integrations.promotions_sftp', <FileIntegrationsPage kind="complex_promotion_reader" />)} />
              <Route path="integrations/sftp-api-products" element={protectedPage('integrations.sftp_api', <SftpApiProductsPage />)} />
              <Route path="integrations/sftp-api" element={protectedPage('integrations.sftp_api', <SftpApiPage />)} />
              <Route path="integrations/sftp-api/:id" element={protectedPage('integrations.sftp_api', <SftpApiPage />)} />
              <Route path="integrations/custom" element={protectedPage('integrations.custom', <FileIntegrationsPage kind="price_filter" />)} />
              <Route path="integrations/sftp-processing" element={<AdminOnly>{protectedPage(sftpProcessingReadPermissions, <FileIntegrationsPage kind="price_filter" standaloneSftp />)}</AdminOnly>} />
              <Route path="integrations/stock-control" element={<AdminOnly>{protectedPage(stockControlReadPermissions, <StockControlPage />)}</AdminOnly>} />
              <Route path="integrations/sftp-dictionary" element={<AdminOnly>{protectedPage('integrations.sftp_processing', <SftpDictionaryPage />)}</AdminOnly>} />
              <Route path="integrations/promo-manager" element={<AdminOnly>{protectedPage('integrations.promotion_api.execute', <PromoManagerPage />)}</AdminOnly>} />
              <Route path="integrations/promotion-api" element={protectedPage('integrations.promotion_api', <PromotionApiPage />)} />
              <Route path="integrations/store-onboarding" element={<StoreOnboardingPage />} />
              <Route path="integrations/store-onboarding/:id" element={<StoreOnboardingPage />} />
              <Route path="sftp-applications" element={<AdminOnly>{protectedPage('sftp_applications.manage', <SftpApplicationsPage />)}</AdminOnly>} />
              <Route path="admin" element={protectedPage('system.manage', <AdminPanel />)} />
              <Route path="access-denied" element={<AccessDenied />} />
              <Route path="*" element={<NotFound />} />
            </Route>
          </Routes>
        </BrowserRouter>
      </AuthProvider>
      </LangProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}
