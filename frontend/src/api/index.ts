import client from './client';
import type {
  Account,
  Paginated,
  SftpBrand,
  StockLayout,
  StoreEmergency,
  StoreEmergencyTarget,
  StoreEmergencyTimelineResponse,
  AutoOpenPoolStoresResponse,
  AutoOpenShopResult,
  AutoOpenStoreInclusion,
} from '../types';

/* ── Auth ───────────────────────────────────────────────────── */
export const authApi = {
  devAccounts: () => client.get('/auth/dev-accounts'),
  devLogin: (email: string) => client.post('/auth/dev-login', { email }),
  me: () => client.get('/auth/me'),
};

/* ── Sections ───────────────────────────────────────────────── */
export const sectionsApi = {
  list: () => client.get('/sections'),
  create: (data: { name: string }) => client.post('/sections', data),
  reorder: (order: { id: string; order: number }[]) => client.patch('/sections/reorder', { order }),
  roleAccess: () => client.get('/sections/role-access'),
  updateRoleAccess: (role: string, sectionIds: string[]) => client.put(`/sections/role-access/${role}`, { sectionIds }),
};

/* ── Handlers ───────────────────────────────────────────────── */
export const handlersApi = {
  list: () => client.get('/handlers'),
  create: (data: { name: string }) => client.post('/handlers', data),
};

/* ── Webhooks ───────────────────────────────────────────────── */
export const webhooksApi = {
  list: () => client.get('/webhooks'),
  create: (data: object) => client.post('/webhooks', data),
  update: (id: string, data: object) => client.patch(`/webhooks/${id}`, data),
  delete: (id: string) => client.delete(`/webhooks/${id}`),
};

/* ── Task Types ─────────────────────────────────────────────── */
export const taskTypesApi = {
  list: (params?: object) => client.get('/task-types', { params }),
  get: (id: string) => client.get(`/task-types/${id}`),
  catalog: (params?: object) => client.get('/task-types/catalog', { params }),
  catalogItem: (id: string, params?: object) => client.get(`/task-types/catalog/${id}`, { params }),
  managementOptions: () => client.get('/task-types/management-options'),
  create: (data: object) => client.post('/task-types', data),
  update: (id: string, data: object) => client.patch(`/task-types/${id}`, data),
  delete: (id: string) => client.delete(`/task-types/${id}`),
  toggleActive: (id: string) => client.patch(`/task-types/${id}/toggle-active`),
  reorder: (order: { id: string; order: number }[]) => client.patch('/task-types/reorder', { order }),
  addStep: (id: string, data: object) => client.post(`/task-types/${id}/steps`, data),
  updateStep: (id: string, stepId: string, data: object) => client.patch(`/task-types/${id}/steps/${stepId}`, data),
  reorderSteps: (id: string, order: { id: string; order: number }[]) => client.patch(`/task-types/${id}/steps/reorder`, { order }),
  deleteStep: (id: string, stepId: string) => client.delete(`/task-types/${id}/steps/${stepId}`),
  addField: (id: string, data: object) => client.post(`/task-types/${id}/fields`, data),
  updateField: (id: string, fieldId: string, data: object) => client.patch(`/task-types/${id}/fields/${fieldId}`, data),
  reorderFields: (id: string, order: { id: string; order: number }[]) => client.patch(`/task-types/${id}/fields/reorder`, { order }),
  deleteField: (id: string, fieldId: string) => client.delete(`/task-types/${id}/fields/${fieldId}`),
  addCandidate: (id: string, stepId: string, accountId: string) =>
    client.post(`/task-types/${id}/steps/${stepId}/candidates`, { accountId }),
  removeCandidate: (id: string, stepId: string, accountId: string) =>
    client.delete(`/task-types/${id}/steps/${stepId}/candidates/${accountId}`),
  addWebhook: (id: string, stepId: string, data: object) =>
    client.post(`/task-types/${id}/steps/${stepId}/webhooks`, data),
  removeWebhook: (id: string, stepId: string, webhookId: string) =>
    client.delete(`/task-types/${id}/steps/${stepId}/webhooks/${webhookId}`),
  copy: (id: string) => client.post(`/task-types/${id}/copy`),
  addTemplate: (id: string, data: object) => client.post(`/task-types/${id}/templates`, data),
  uploadTemplate: (id: string, name: string, file: File) => {
    const fd = new FormData();
    fd.append('name', name);
    fd.append('file', file);
    return client.post(`/task-types/${id}/templates/upload`, fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
  },
  removeTemplate: (id: string, templateId: string) => client.delete(`/task-types/${id}/templates/${templateId}`),
};

/* ── Accounts ───────────────────────────────────────────────── */
export const accountsApi = {
  list: (params?: { role?: string; page?: number; limit?: number }) => client.get('/accounts', { params }),
  update: (id: string, data: object) => client.patch(`/accounts/${id}`, data),
  delete: (id: string) => client.delete(`/accounts/${id}`),
};

/* ── Brands ─────────────────────────────────────────────────── */
export const brandsApi = {
  list: (params?: object) => client.get('/brands', { params }),
  get: (id: string) => client.get(`/brands/${id}`),
  create: (data: object) => client.post('/brands', data),
  update: (id: string, data: object) => client.patch(`/brands/${id}`, data),
  delete: (id: string) => client.delete(`/brands/${id}`),
  listRules: () => client.get('/brands/assignment-rules'),
  updateRule: (id: string, data: object) => client.patch(`/brands/assignment-rules/${id}`, data),
  menu: (id: string, params?: object) => client.get(`/brands/${id}/menu`, { params }),
  menuCategories: (id: string) => client.get(`/brands/${id}/menu/categories`),
  replaceMenuCategories: (id: string, categories: Array<{ categoryId: string; name: string; order?: number; active?: boolean }>) =>
    client.put(`/brands/${id}/menu/categories`, { categories }),
  downloadCommercialMenuTemplate: (id: string) =>
    client.get(`/brands/${id}/menu/commercial-template`, { responseType: 'blob' }),
  promotions: (id: string, params?: object) => client.get(`/brands/${id}/promotions`, { params }),
};

export const accessControlApi = {
  matrix: () => client.get('/access-control/matrix'),
  areaAccess: () => client.get('/access-control/area-access'),
  updateAreaAccess: (area: string, accountId: string, permissions: string[]) =>
    client.put(`/access-control/area-access/${area}/${accountId}`, { permissions }),
  updateRole: (role: string, data: { permissions: string[]; sectionIds: string[] }) =>
    client.put(`/access-control/roles/${role}`, data),
  roleSectionProfile: (role: string, sectionId: string) =>
    client.get(`/access-control/role-sections/${role}/${sectionId}`),
  updateRoleSectionProfile: (role: string, sectionId: string, data: object) =>
    client.put(`/access-control/role-sections/${role}/${sectionId}`, data),
  accounts: (params?: { q?: string; page?: number; limit?: number }) =>
    client.get('/access-control/accounts', { params }),
  accountProfile: (accountId: string) => client.get(`/access-control/accounts/${accountId}`),
  updateAccountProfile: (accountId: string, data: object) =>
    client.put(`/access-control/accounts/${accountId}`, data),
  audits: (params?: { page?: number; limit?: number }) => client.get('/access-control/audits', { params }),
};

/* ── Shops ──────────────────────────────────────────────────── */
export const shopsApi = {
  list: (params?: object) => client.get('/shops', { params }),
  get: (id: string) => client.get(`/shops/${id}`),
  create: (data: object) => client.post('/shops', data),
  createBatch: (shops: object[]) => client.post('/shops/batch', { shops }),
  downloadImportTemplate: () => client.get('/shops/import-template', { responseType: 'blob' }),
  batchStatus: (ids: string[], status: string) => client.patch('/shops/batch-status', { ids, status }),
  update: (id: string, data: object) => client.patch(`/shops/${id}`, data),
  delete: (id: string) => client.delete(`/shops/${id}`),
  addSchedule: (id: string, data: object) => client.post(`/shops/${id}/schedules`, data),
};

/* ── Applications ───────────────────────────────────────────── */
export const applicationsApi = {
  list: (params?: object) => client.get('/applications', { params }),
  get: (id: string) => client.get(`/applications/${id}`),
  create: (data: object) => client.post('/applications', data),
  update: (id: string, data: object) => client.patch(`/applications/${id}`, data),
  delete: (id: string) => client.delete(`/applications/${id}`),
  getOrderWebhook: (id: string) =>
    client.get<import('../types').ApplicationOrderWebhook>(`/applications/${id}/order-webhook`),
  generateOrderWebhook: (id: string) =>
    client.post<import('../types').ApplicationOrderWebhook>(`/applications/${id}/order-webhook`),
  rotateOrderWebhook: (id: string) =>
    client.post<import('../types').ApplicationOrderWebhook>(`/applications/${id}/order-webhook/rotate`),
  disableOrderWebhook: (id: string) =>
    client.delete<import('../types').ApplicationOrderWebhook>(`/applications/${id}/order-webhook`),
  updateOrderWebhookSettings: (id: string, data: { autoAccept: boolean; secondConfirmation?: boolean; secondDelaySeconds?: number }) =>
    client.patch<import('../types').ApplicationOrderWebhook>(`/applications/${id}/order-webhook`, data),
  updateOrderWebhookFinance: (id: string, data: {
    mode: import('../types').DidiOrderWebhookProfitMode | null;
    value?: string | null;
    nativeToMxnRate?: string | null;
    mxnPerUsdRate?: string | null;
  }) => client.patch<import('../types').ApplicationOrderWebhook>(
    `/applications/${id}/order-webhook/finance`,
    data,
  ),
  updateOrderWebhookForwarding: (id: string, data: { enabled: boolean; url?: string; timeoutSeconds?: number; retryOnNoResponse?: boolean }) =>
    client.patch<import('../types').ApplicationOrderWebhook>(
      `/applications/${id}/order-webhook/forwarding`,
      data,
    ),
  listOrderWebhookEvents: (id: string, params?: {
    page?: number;
    limit?: number;
    status?: import('../types').DidiOrderWebhookEventStatus;
    q?: string;
    appShopId?: string;
    didiShopId?: string;
    orderId?: string;
    country?: import('../types').Country;
    stage?: import('../types').DidiOrderWebhookEventStage;
    amountField?: 'order_price' | 'real_price' | 'real_pay_price';
    minOrderAmount?: string;
    maxOrderAmount?: string;
    minProfitMxn?: string;
    maxProfitMxn?: string;
    hasProfit?: boolean;
    minDurationMs?: number;
    maxDurationMs?: number;
    from?: string;
    to?: string;
  }) => client.get<import('../types').DidiOrderWebhookEventsResponse>(
    `/applications/${id}/order-webhook/events`,
    { params },
  ),
  getOrderWebhookEvent: (id: string, eventId: string) =>
    client.get<import('../types').DidiOrderWebhookEvent>(
      `/applications/${id}/order-webhook/events/${eventId}`,
    ),
};

export const applicationShopInventoryApi = {
  list: () => client.get<import('../types').ApplicationShopInventory[]>('/admin/app-shop-inventory'),
  options: (q = '') => client.get<import('../types').ApplicationShopInventoryOption[]>(
    '/admin/app-shop-inventory/options',
    { params: q ? { q } : undefined },
  ),
  add: (applicationId: string) => client.post<import('../types').ApplicationShopInventory>(
    '/admin/app-shop-inventory',
    { applicationId },
  ),
  remove: (id: string) => client.delete<{ deleted: true }>(`/admin/app-shop-inventory/${id}`),
  fetch: (id: string) => client.post<import('../types').ApplicationShopInventory>(
    `/admin/app-shop-inventory/${id}/fetch`,
  ),
  brands: (id: string) => client.get<import('../types').ApplicationShopInventoryBrandsResponse>(
    `/admin/app-shop-inventory/${id}/brands`,
  ),
  shops: (id: string, params?: { page?: number; limit?: number; q?: string; brand?: string }) =>
    client.get<import('../types').Paginated<import('../types').ApplicationShopInventoryShop>>(
      `/admin/app-shop-inventory/${id}/shops`,
      { params },
    ),
};

export const orderWebhookEventsApi = {
  list: (params?: {
    page?: number;
    limit?: number;
    applicationId?: string;
    status?: import('../types').DidiOrderWebhookEventStatus;
    q?: string;
    appShopId?: string;
    didiShopId?: string;
    orderId?: string;
    country?: import('../types').Country;
    stage?: import('../types').DidiOrderWebhookEventStage;
    amountField?: 'order_price' | 'real_price' | 'real_pay_price';
    minOrderAmount?: string;
    maxOrderAmount?: string;
    minProfitMxn?: string;
    maxProfitMxn?: string;
    hasProfit?: boolean;
    minDurationMs?: number;
    maxDurationMs?: number;
    from?: string;
    to?: string;
  }) => client.get<import('../types').DidiOrderWebhookEventsResponse>(
    '/order-webhook/events',
    { params },
  ),
  get: (eventId: string) => client.get<import('../types').DidiOrderWebhookEvent>(
    `/order-webhook/events/${eventId}`,
  ),
};

/* ── Tasks ──────────────────────────────────────────────────── */
export const tasksApi = {
  list: (params?: import('../types').TaskListParams) => client.get<{ data: unknown[]; total: number; page: number; limit: number }>('/tasks', { params }),
  dashboardSummary: () => client.get<import('../types').TaskDashboardSummary>('/tasks/dashboard-summary'),
  filterOptions: () => client.get<import('../types').TaskFilterOptions>('/tasks/filter-options'),
  shopOptions: (params: { brandId: string; q?: string; limit?: number }) => client.get<{
    data: { id: string; shopId: string; appShopId: string; name?: string; city?: string; brandId: string }[];
    total: number;
    page: number;
    limit: number;
  }>('/tasks/shop-options', { params }),
  get: (id: string) => client.get(`/tasks/${id}`),
  retryHours: (id: string) => client.post<{ pending: number }>(`/tasks/${id}/retry-hours`),
  create: (data: object) => client.post('/tasks', data),
  updatePriority: (id: string, priority: import('../types').Task['priority']) =>
    client.patch(`/tasks/${id}/priority`, { priority }),
  completeStep: (taskId: string, stepId: string, data: object) =>
    client.patch(`/tasks/${taskId}/steps/${stepId}/complete`, data),
  importCreatedStores: (taskId: string, stepId: string, file: File) => {
    const formData = new FormData();
    formData.append('file', file);
    return client.post<{
      stores: { appShopId: string; shopId: string; storeName: string; coverage: string }[];
      rowCount?: number;
    }>(`/tasks/${taskId}/steps/${stepId}/import-created-stores`, formData);
  },
  downloadCreateStoresTemplate: () =>
    client.get<Blob>('/tasks/templates/create-stores.xlsx', { responseType: 'blob' }),
  importCreatedBrand: (taskId: string, stepId: string, file: File) => {
    const formData = new FormData();
    formData.append('file', file);
    return client.post<{
      kind: 'create_new_brand_completion';
      version: 1;
      brand: { brandName: string; brandId: string };
    }>(`/tasks/${taskId}/steps/${stepId}/import-created-brand`, formData);
  },
  downloadCreateBrandTemplate: () =>
    client.get<Blob>('/tasks/templates/create-brand.xlsx', { responseType: 'blob' }),
  blockStep: (taskId: string, stepId: string, data: object) =>
    client.patch(`/tasks/${taskId}/steps/${stepId}/block`, data),
  failStep: (taskId: string, stepId: string, data: object) =>
    client.patch(`/tasks/${taskId}/steps/${stepId}/fail`, data),
  retryStep: (taskId: string, stepId: string) =>
    client.patch(`/tasks/${taskId}/steps/${stepId}/retry`),
  forceRetryStep: (taskId: string, stepId: string) =>
    client.patch(`/tasks/${taskId}/steps/${stepId}/force-retry`),
  startStep: (taskId: string, stepId: string) =>
    client.patch(`/tasks/${taskId}/steps/${stepId}/start`),
  assignStep: (taskId: string, stepId: string, accountId: string) =>
    client.patch(`/tasks/${taskId}/steps/${stepId}/assign`, { accountId }),
  bulkReassign: (taskIds: string[], accountId: string) =>
    client.patch('/tasks/bulk-reassign', { taskIds, accountId }),
  assignableBpos: () => client.get<{ data: Account[] }>('/tasks/assignable-bpos'),
  downloadStepExport: (taskId: string, stepId: string, format: 'xlsx' | 'json' = 'xlsx') =>
    client.get<Blob>(
      `/tasks/${taskId}/steps/${stepId}/download`,
      { params: { format }, responseType: 'blob' },
    ),
  assistantContext: (taskTypeId: string) =>
    client.get<import('../types').AssistantContext>(`/tasks/validation-assistant/${taskTypeId}/context`),
  assistantMessage: (taskTypeId: string, question: string, locale: string) =>
    client.post<{ answer: string }>(`/tasks/validation-assistant/${taskTypeId}/message`, { question, locale }),
  uploadExcel: (formData: FormData) =>
    client.post<import('../types').FileValidationResult>('/tasks/upload-excel', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    }),
  uploadImage: (formData: FormData) =>
    client.post<import('../types').FileValidationResult>('/tasks/upload-image', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    }),
  downloadTemplate: (url: string) => {
    const apiMarker = '/api/';
    const markerIndex = url.indexOf(apiMarker);
    const apiPath = markerIndex >= 0 ? `/${url.slice(markerIndex + apiMarker.length)}` : url;
    return client.get<Blob>(apiPath, { responseType: 'blob' });
  },
};

export const sftpApplicationsApi = {
  list: (params?: object) => client.get('/sftp-applications', { params }),
  brandOptions: (params: { page: number; limit: number; q?: string }) =>
    client.get<Paginated<SftpBrand>>('/sftp-applications/brand-options', { params }),
  create: (data: object) => client.post('/sftp-applications', data),
  update: (id: string, data: object) => client.patch(`/sftp-applications/${id}`, data),
  delete: (id: string) => client.delete(`/sftp-applications/${id}`),
  test: (id: string) => client.post(`/sftp-applications/${id}/test`),
};

export type StockSource = {
  id: string;
  name: string;
  brands: Array<{ id: string; brandName: string }>;
  shopCount: number;
  stockLayout: StockLayout;
  stockLayoutVerifiedAt: string | null;
};

export type StockLayoutPreview = {
  fileName: string;
  rowsRead: number;
  hasHeader: boolean;
  samples: Array<{ appShopId: string; upc: string; stock: string }>;
  simulation: {
    rowsChanged: number;
    rowsTargeted: number;
    samples: Array<{ line: number; appShopId: string; upc: string; before: string; after: string }>;
  } | null;
  stockLayoutVerifiedAt: string | null;
  matchedShops: number;
  verified: boolean;
  message: string;
};

const stockScope = (sftpApplicationId: string) => ({ params: { sftpApplicationId } });

export const fileIntegrationsApi = {
  sftpOptions: (kind?: 'complex_promotion_reader') => client.get('/integrations/file-integrations/sftp-options', { params: { kind } }),
  dictionary: () => client.get('/integrations/file-integrations/sftp-dictionary'),
  stockCapabilities: () => client.get('/integrations/file-integrations/stock-capabilities'),
  stockSources: () => client.get<StockSource[]>('/integrations/file-integrations/stock-sources'),
  stockLayoutPreview: (sourceId: string, file?: File) => {
    const form = new FormData();
    if (file) form.append('file', file);
    return client.post<StockLayoutPreview>('/integrations/file-integrations/stock-layout-preview', form, stockScope(sourceId));
  },
  stockShops: (sourceId: string) => client.get('/integrations/file-integrations/stock-shops', stockScope(sourceId)),
  stockItems: (sftpApplicationId: string, page: number, search: string, status: string) =>
    client.get('/integrations/file-integrations/stock-items', { params: { sftpApplicationId, page, search, status } }),
  stockItem: (sourceId: string, id: string) => client.get(`/integrations/file-integrations/stock-items/${id}`, stockScope(sourceId)),
  checkStockItem: (sourceId: string, data: object) => client.post('/integrations/file-integrations/stock-items/check', data, stockScope(sourceId)),
  createStockItem: (sourceId: string, data: object) => client.post('/integrations/file-integrations/stock-items', data, stockScope(sourceId)),
  createStockItemsBulk: (sourceId: string, data: object) => client.post('/integrations/file-integrations/stock-items/bulk', data, stockScope(sourceId)),
  updateStockItem: (sourceId: string, id: string, data: object) => client.patch(`/integrations/file-integrations/stock-items/${id}`, data, stockScope(sourceId)),
  deleteStockItem: (sourceId: string, id: string) => client.delete(`/integrations/file-integrations/stock-items/${id}`, stockScope(sourceId)),
  stockEngine: (sourceId: string) => client.get('/integrations/file-integrations/stock-items/engine', stockScope(sourceId)),
  setStockEngine: (sourceId: string, settings: { enabled?: boolean; runTimes?: string[] }) =>
    client.patch('/integrations/file-integrations/stock-items/engine', settings, stockScope(sourceId)),
  stockRules: (page: number, search: string, status: string) => client.get('/integrations/file-integrations/stock-rules', { params: { page, search, status } }),
  stockRule: (id: string) => client.get(`/integrations/file-integrations/stock-rules/${id}`),
  stockPreview: (sourceId: string, file: File, stockTargets: Array<{ appShopId: string; upc: string; overrides?: Array<{
    operator: 'eq' | 'gt' | 'gte' | 'lte' | 'any'; value: number; setTo: number;
    action?: 'set' | 'subtract' | 'reduce_percent' }> }>) => {
    const form = new FormData();
    form.append('file', file);
    form.append('stockRules', '[]');
    form.append('stockTargets', JSON.stringify(stockTargets));
    return client.post('/integrations/file-integrations/stock-preview', form, stockScope(sourceId));
  },
  list: (kind: 'complex_promotion_reader' | 'price_filter' | 'store_file_splitter' | 'daily_status_activation' | 'stock_transform') => client.get(`/integrations/file-integrations/rules/${kind}`),
  create: (data: object) => client.post('/integrations/file-integrations/rules', data),
  update: (id: string, data: object) => client.patch(`/integrations/file-integrations/rules/${id}`, data),
  delete: (id: string) => client.delete(`/integrations/file-integrations/rules/${id}`),
  run: (id: string) => client.post(`/integrations/file-integrations/rules/${id}/run`),
  stop: (id: string) => client.post(`/integrations/file-integrations/rules/${id}/stop`),
  executions: (id: string, page = 1) => client.get(`/integrations/file-integrations/rules/${id}/executions`, { params: { page } }),
  download: (executionId: string, fileName: string) => client.get(`/integrations/file-integrations/executions/${executionId}/files/${encodeURIComponent(fileName)}`),
};

export const targetedMenuApi = {
  list: () => client.get('/integrations/targeted-menu/rules'),
  create: (data: object) => client.post('/integrations/targeted-menu/rules', data),
  update: (id: string, data: object) => client.patch(`/integrations/targeted-menu/rules/${id}`, data),
  delete: (id: string) => client.delete(`/integrations/targeted-menu/rules/${id}`),
  run: (id: string) => client.post(`/integrations/targeted-menu/rules/${id}/run`),
  stop: (id: string) => client.post(`/integrations/targeted-menu/rules/${id}/stop`),
};

export const upcActivityPriceApi = {
  list: () => client.get('/integrations/upc-activity-price/rules'),
  execution: (id: string) => client.get(`/integrations/upc-activity-price/executions/${id}`),
  create: (data: object) => client.post('/integrations/upc-activity-price/rules', data),
  update: (id: string, data: object) => client.patch(`/integrations/upc-activity-price/rules/${id}`, data),
  delete: (id: string) => client.delete(`/integrations/upc-activity-price/rules/${id}`),
  run: (id: string) => client.post(`/integrations/upc-activity-price/rules/${id}/run`),
  stop: (id: string) => client.post(`/integrations/upc-activity-price/rules/${id}/stop`),
};

export const offerMenuUploadApi = {
  list: () => client.get('/integrations/offer-menu-upload/rules'),
  execution: (id: string) => client.get(`/integrations/offer-menu-upload/executions/${id}`),
  create: (data: object) => client.post('/integrations/offer-menu-upload/rules', data),
  update: (id: string, data: object) => client.patch(`/integrations/offer-menu-upload/rules/${id}`, data),
  delete: (id: string) => client.delete(`/integrations/offer-menu-upload/rules/${id}`),
  run: (id: string) => client.post(`/integrations/offer-menu-upload/rules/${id}/run`),
  stop: (id: string) => client.post(`/integrations/offer-menu-upload/rules/${id}/stop`),
};

export const menuCopyApi = {
  reuploadPreview: (data: object) => client.post('/integrations/menu-copy/reuploads/preview', data),
  reuploadCreate: (data: object) => client.post('/integrations/menu-copy/reuploads', data),
  reuploadList: () => client.get('/integrations/menu-copy/reuploads'),
  reuploadDetail: (id: string, page: number) => client.get(`/integrations/menu-copy/reuploads/${id}`, { params: { page } }),
  reuploadStop: (id: string) => client.post(`/integrations/menu-copy/reuploads/${id}/stop`),
  list: () => client.get('/integrations/menu-copy/executions'),
  create: (data: object) => client.post('/integrations/menu-copy/executions', data),
  handshake: (data: object) => client.post('/integrations/menu-copy/handshake', data),
  retry: (id: string) => client.post(`/integrations/menu-copy/executions/${id}/retry`),
  stop: (id: string) => client.post(`/integrations/menu-copy/executions/${id}/stop`),
};

export const massiveRtboApi = {
  list: () => client.get('/integrations/massive-rtbo/executions'),
  create: (data: object) => client.post('/integrations/massive-rtbo/executions', data),
  stop: (id: string) => client.post(`/integrations/massive-rtbo/executions/${id}/stop`),
};

export const didiStoreBindingsApi = {
  quickUnbindPreview: (shopIds: string[]) =>
    client.post<import('../types').DidiQuickUnbindPreview>(
      '/integrations/didi-store-bindings/quick-unbind/preview', { shopIds },
    ),
  quickUnbind: (data: { shopIds: string[]; idempotencyKey: string; acknowledged: true }) =>
    client.post<{
      executions: import('../types').DidiStoreBindingExecution[];
      errors: Array<{ applicationId: string; applicationName: string; shopIds: string[]; message: string }>;
    }>(
      '/integrations/didi-store-bindings/quick-unbind', data,
    ),

  shops: (applicationId: string, pageNo = 1) => client.get<import('../types').DidiStoreBindingShopsResponse>(
    '/integrations/didi-store-bindings/shops',
    { params: { applicationId, pageNo, pageSize: 100 } },
  ),
  localShops: (applicationId: string, q = '', pageNo = 1) => client.get<import('../types').DidiStoreBindingShopsResponse>(
    '/integrations/didi-store-bindings/local-shops',
    { params: { applicationId, ...(q ? { q } : {}), pageNo, pageSize: 100 } },
  ),
  bind: (data: import('../types').DidiStoreBindingRequest) =>
    client.post<import('../types').DidiStoreBindingResponse>('/integrations/didi-store-bindings/bind', data),
  unbind: (data: import('../types').DidiStoreBindingRequest) =>
    client.post<import('../types').DidiStoreBindingResponse>('/integrations/didi-store-bindings/unbind', data),
  selection: (applicationId: string, q = '') =>
    client.get<import('../types').DidiStoreBindingSelectionResponse>(
      '/integrations/didi-store-bindings/local-shops/selection',
      { params: { applicationId, ...(q ? { q } : {}) } },
    ),
  createExecution: (data: import('../types').DidiStoreBindingExecutionCreateRequest) =>
    client.post<{ execution: import('../types').DidiStoreBindingExecution }>(
      '/integrations/didi-store-bindings/executions',
      data,
    ),
  executions: (applicationId: string, take = 20) =>
    client.get<import('../types').DidiStoreBindingExecutionListResponse>(
      '/integrations/didi-store-bindings/executions',
      { params: { applicationId, take } },
    ),
  execution: (
    id: string,
    itemPageNo = 1,
    itemPageSize = 100,
    itemStatus?: import('../types').DidiStoreBindingExecutionItemStatus,
  ) => client.get<import('../types').DidiStoreBindingExecutionDetailResponse>(
    `/integrations/didi-store-bindings/executions/${id}`,
    { params: { itemPageNo, itemPageSize, ...(itemStatus ? { itemStatus } : {}) } },
  ),
  cancelExecution: (id: string) =>
    client.post<{ cancelRequested: true; execution: import('../types').DidiStoreBindingExecution }>(
      `/integrations/didi-store-bindings/executions/${id}/cancel`,
    ),
};

export const promotionApi = {
  contract: () => client.get('/integrations/promotion-api/contract'),
  execute: (data: object) => client.post('/integrations/promotion-api/execute', data),
  executions: (page = 1) => client.get('/integrations/promotion-api/executions', { params: { page } }),
};

/* ── BPO Management ─────────────────────────────────────────── */
export const bpoApi = {
  myTasks: () => client.get('/bpo-management/my-tasks'),
  myPerformance: () => client.get('/bpo-management/my-performance'),
  team: (filters?: { taskTypeId?: string; year?: number; month?: number; week?: number }) =>
    client.get('/bpo-management/team', { params: filters }),
  filterOptions: (year?: number) =>
    client.get<{ years: number[]; months: number[]; weeks: number[] }>('/bpo-management/filter-options', { params: year ? { year } : {} }),
  teamHistory: (page = 1, limit = 25, filters?: { taskTypeId?: string; year?: number; month?: number; week?: number }) =>
    client.get('/bpo-management/team/history', { params: { page, limit, ...filters } }),
  bpoPerf: (id: string) => client.get(`/bpo-management/team/${id}`),
  bpoTasks: (id: string, page = 1, limit = 25, status?: string) =>
    client.get(`/bpo-management/team/${id}/tasks`, { params: { page, limit, status: status || undefined } }),
};

/* ── Invitations ─────────────────────────────────────────────── */
export const invitationsApi = {
  list: (params?: { page?: number; limit?: number }) => client.get('/invitations', { params }),
  create: (data: object) => client.post('/invitations', data),
  delete: (id: string) => client.delete(`/invitations/${id}`),
  use: (token: string, data: object) => client.post(`/invitations/${token}/use`, data),
};

/* ── App Config ──────────────────────────────────────────────── */
export const appConfigApi = {
  all: () => client.get<Record<string, AppConfigOptionRaw[]>>('/app-config'),
  byCategory: (cat: string) => client.get<AppConfigOptionRaw[]>(`/app-config/${cat}`),
  upsert: (data: object) => client.post('/app-config', data),
  patch: (id: string, data: object) => client.patch(`/app-config/${id}`, data),
  remove: (id: string) => client.delete(`/app-config/${id}`),
};

/* ── Brand Assignment Rules ──────────────────────────────────── */
export const assignmentRulesApi = {
  list: () => client.get('/brands/assignment-rules'),
  update: (ruleId: string, modo: string) => client.patch(`/brands/assignment-rules/${ruleId}`, { modo }),
  addCandidate: (ruleId: string, accountId: string) =>
    client.post(`/brands/assignment-rules/${ruleId}/candidates`, { accountId }),
  removeCandidate: (ruleId: string, accountId: string) =>
    client.delete(`/brands/assignment-rules/${ruleId}/candidates/${accountId}`),
};

/* ── Store Onboarding ───────────────────────────────────────── */
export const storeOnboardingApi = {
  status: () =>
    client.get<import('../types').StoreOnboardingOperationalStatus>('/store-onboarding/status'),
  assigneeOptions: () =>
    client.get<{ data: import('../types').StoreOnboardingAssignee[] }>('/store-onboarding/assignee-options'),
  config: () =>
    client.get<import('../types').StoreOnboardingControlResponse>('/store-onboarding/config'),
  updateConfig: (data: { globalEnabled: boolean; notificationsEnabled: boolean; activationConfirmed: boolean }) =>
    client.put<import('../types').StoreOnboardingControlResponse>('/store-onboarding/config', data),
  list: (params?: { page?: number; limit?: number; status?: string; stage?: string; source?: string; kaType?: string; country?: string }) =>
    client.get<import('../types').StoreOnboardingListResponse>('/store-onboarding', { params }),
  get: (id: string) =>
    client.get<import('../types').StoreOnboardingRequest>(`/store-onboarding/${id}`),
  forecast: (id: string) =>
    client.get<import('../types').StoreOnboardingForecast>(`/store-onboarding/${id}/forecast`),
  recalculateForecast: (id: string) =>
    client.post<import('../types').StoreOnboardingForecast>(`/store-onboarding/${id}/forecast/recalculate`),
  updateConfigurationBrief: (id: string, data: {
    instructions: string;
    fields?: import('../types').StoreOnboardingBriefField[];
    units?: Array<{ unitId: string; input: Record<string, boolean | string | number | null> }>;
  }) => client.patch<import('../types').StoreOnboardingRequest>(`/store-onboarding/${id}/configuration-brief`, data),
  assignConfigurationBrief: (id: string, accountId: string | null) =>
    client.patch<import('../types').StoreOnboardingRequest>(
      `/store-onboarding/${id}/configuration-brief-assignment`,
      { accountId },
    ),
  submitShopIds: (id: string, units: Array<{ externalShopId: string; appShopId: string }>) =>
    client.post<import('../types').StoreOnboardingRequest>(`/store-onboarding/${id}/shop-ids`, { units }),
  updateChecklist: (id: string, unitId: string, data: {
    checklist: Record<string, boolean | string | number | null>;
    note?: string;
  }) => client.patch(`/store-onboarding/${id}/units/${unitId}/checklist`, data),
  assignUnit: (id: string, unitId: string, data: {
    configurationAssigneeId?: string | null;
    commercialAssigneeId?: string | null;
    goLiveAssigneeId?: string | null;
  }) => client.patch<import('../types').StoreOnboardingRequest>(
    `/store-onboarding/${id}/units/${unitId}/assignment`,
    data,
  ),
  transitionUnit: (id: string, unitId: string, data: { stage: string; note?: string }) =>
    client.post(`/store-onboarding/${id}/units/${unitId}/transition`, data),
  auditUnit: (id: string, unitId: string, data: {
    decision: 'approved' | 'rejected' | 'needs_information';
    note?: string;
    evidence?: string[];
  }) => client.post(`/store-onboarding/${id}/units/${unitId}/audit`, data),
  goLive: (id: string, unitIds: string[]) =>
    client.post<{
      total: number;
      succeeded: number;
      pending: number;
      failed: number;
      results: Array<{ unitId: string; externalShopId: string; status: string; error?: string }>;
    }>(`/store-onboarding/${id}/go-live`, { unitIds }),
  rollouts: () =>
    client.get<import('../types').StoreOnboardingRolloutResponse>('/store-onboarding/rollouts'),
  updateRollout: (data: {
    country: import('../types').Country;
    kaType: import('../types').KaType;
    sources: import('../types').StoreOnboardingSource[];
    taskTypeIds: Partial<Record<import('../types').StoreOnboardingSource, string>>;
    brandTaskTypeId?: string | null;
    notificationProfileId?: string | null;
    enabled: boolean;
    activationConfirmed?: boolean;
    effectiveAt: string;
    workflowVersion: string;
    newRequestsOnly: true;
    timezone?: string;
  }) => {
    const sourceTaskTypes = data.sources.map(source => ({
      source,
      taskTypeId: data.taskTypeIds[source] ?? '',
    }));
    const { sources: _sources, taskTypeIds: _taskTypeIds, ...payload } = data;
    void _sources;
    void _taskTypeIds;
    return client.put<import('../types').StoreOnboardingRolloutPolicy>(
      '/store-onboarding/rollouts',
      { ...payload, sourceTaskTypes },
    );
  },
  notificationProfiles: () =>
    client.get<import('../types').StoreOnboardingNotificationProfilesResponse>(
      '/store-onboarding/notification-profiles',
    ),
  updateNotificationProfile: (data: {
    id?: string;
    logicalKey?: string;
    name: string;
    country?: import('../types').Country | null;
    kaType?: import('../types').KaType | null;
    sources?: import('../types').StoreOnboardingSource[];
    webhookId: string;
    enabled: boolean;
    activationConfirmed?: boolean;
    frequency: import('../types').StoreOnboardingNotificationFrequency;
    intervalMinutes?: number | null;
    scheduledTime?: string | null;
    timezone: string;
    criticalEvents: string[];
    template: string;
  }) => client.put<import('../types').StoreOnboardingNotificationProfile>(
    '/store-onboarding/notification-profiles',
    data,
  ),
  timeline: (id: string, params?: { page?: number; limit?: number; unitId?: string }) =>
    client.get<import('../types').StoreOnboardingTimelineResponse>(
      `/store-onboarding/${id}/timeline`,
      { params },
    ),
};

/* ── Integrations: Auto Open ─────────────────────────────────── */
export const integrationsApi = {
  autoOpenCapabilities: () => client.get('/integrations/auto-open/capabilities'),
  listPools: () => client.get('/integrations/auto-open/pools'),
  createPool: (data: object) => client.post('/integrations/auto-open/pools', data),
  updatePool: (id: string, data: object) => client.patch(`/integrations/auto-open/pools/${id}`, data),
  deletePool: (id: string) => client.delete(`/integrations/auto-open/pools/${id}`),
  runPool: (id: string) => client.post(`/integrations/auto-open/pools/${id}/run`),
  listPoolStores: (
    id: string,
    params: {
      page?: number;
      limit?: number;
      search?: string;
      brandId?: string;
      inclusion?: AutoOpenStoreInclusion;
    },
  ) => client.get<AutoOpenPoolStoresResponse>(`/integrations/auto-open/pools/${id}/stores`, { params }),
  openResults: (poolId: string, executionId: string, params: {
    page: number; brandRunId?: string; outcome?: string; search?: string;
  }) => client.get<{ data: AutoOpenShopResult[]; total: number; page: number; limit: number }>(
    `/integrations/auto-open/pools/${poolId}/executions/${executionId}/results`, { params },
  ),
  listExecutions: (poolId: string, page = 1) =>
    client.get(`/integrations/auto-open/pools/${poolId}/executions`, { params: { page } }),
  sendNotification: (data: { title?: string; message: string; webhookIds: string[]; color?: string }) =>
    client.post('/integrations/auto-open/notify', data),
};

/* ── Integrations: Auto Turn Off Items ─────────────────────────────────── */
export const autoTurnOffApi = {
  getRejectionPolicy: () => client.get<{ minutes: number }>('/integrations/auto-turn-off/rejection-policy'),
  setRejectionPolicy: (minutes: number) => client.patch<{ minutes: number }>('/integrations/auto-turn-off/rejection-policy', { minutes }),
  listPools: () => client.get('/integrations/auto-turn-off/pools'),
  listResponsibles: () => client.get('/integrations/auto-turn-off/responsibles'),
  createPool: (data: object) => client.post('/integrations/auto-turn-off/pools', data),
  updatePool: (id: string, data: object) => client.patch(`/integrations/auto-turn-off/pools/${id}`, data),
  deletePool: (id: string) => client.delete(`/integrations/auto-turn-off/pools/${id}`),
  createRule: (poolId: string, data: object) => client.post(`/integrations/auto-turn-off/pools/${poolId}/rules`, data),
  updateRule: (id: string, data: object) => client.patch(`/integrations/auto-turn-off/rules/${id}`, data),
  deleteRule: (id: string) => client.delete(`/integrations/auto-turn-off/rules/${id}`),
  runRule: (id: string) => client.post(`/integrations/auto-turn-off/rules/${id}/run`),
  stopRule: (id: string) => client.post(`/integrations/auto-turn-off/rules/${id}/stop`),
  listExecutions: (poolId: string, page = 1) =>
    client.get(`/integrations/auto-turn-off/pools/${poolId}/executions`, { params: { page } }),
  listExecutionShops: (executionId: string, page = 1, limit = 50, status?: string) =>
    client.get(`/integrations/auto-turn-off/executions/${executionId}/shops`, { params: { page, limit, status } }),
};

export const autoFetchApi = {
  listPools: (kind: 'stores' | 'menu') => client.get(`/integrations/auto-fetch/${kind}/pools`),
  storeChecks: (id: string, brandId: string, signal: AbortSignal) =>
    client.get(`/integrations/auto-fetch/pools/${id}/brands/${brandId}/checks`, { signal }),
  updatePool: (id: string, data: object) => client.patch(`/integrations/auto-fetch/pools/${id}`, data),
  runPool: (id: string) => client.post(`/integrations/auto-fetch/pools/${id}/run`),
  stopPool: (id: string) => client.post(`/integrations/auto-fetch/pools/${id}/stop`),
  addCkaBrand: (id: string, brandId: string) => client.post(`/integrations/auto-fetch/pools/${id}/brands`, { brandId }),
  removeCkaBrand: (id: string, brandId: string) => client.delete(`/integrations/auto-fetch/pools/${id}/brands/${brandId}`),
  updateBrand: (id: string, brandId: string, active: boolean) => client.patch(`/integrations/auto-fetch/pools/${id}/brands/${brandId}`, { active }),
  runBrand: (id: string, brandId: string) => client.post(`/integrations/auto-fetch/pools/${id}/brands/${brandId}/run`),
  stopBrand: (id: string, brandId: string) => client.post(`/integrations/auto-fetch/pools/${id}/brands/${brandId}/stop`),
  listExecutions: (id: string, page = 1) => client.get(`/integrations/auto-fetch/pools/${id}/executions`, { params: { page } }),
};

export const storeEmergenciesApi = {
  list: (page = 1, limit = 20) => client.get<Paginated<StoreEmergency>>('/integrations/store-emergencies', { params: { page, limit, summaryOnly: true } }),
  summary: () => client.get('/integrations/store-emergencies/summary'),
  get: (id: string) => client.get<StoreEmergency>(`/integrations/store-emergencies/${id}`, { params: { includeTargets: false } }),
  timeline: (id: string, params?: {
    page?: number;
    limit?: number;
    phase?: string;
    source?: string;
    outcome?: string;
  }) => client.get<StoreEmergencyTimelineResponse>(`/integrations/store-emergencies/${id}/timeline`, { params }),
  targets: (id: string, params?: {
    page?: number;
    limit?: number;
    search?: string;
    phase?: 'shutdown' | 'restore' | '';
    status?: string;
    errorsOnly?: boolean;
  }) => client.get<Paginated<StoreEmergencyTarget>>(`/integrations/store-emergencies/${id}/targets`, { params }),
  create: (data: object) => client.post('/integrations/store-emergencies', data),
  updateReopening: (id: string, endsAt: string) => client.patch(`/integrations/store-emergencies/${id}/reopening`, { endsAt }),
  restoreNow: (id: string) => client.post(`/integrations/store-emergencies/${id}/restore`),
  retryFailures: (id: string) => client.post(`/integrations/store-emergencies/${id}/retry-failures`),
};

export const forcedOpenApi = {
  list: (page = 1, limit = 20) => client.get('/integrations/forced-open', { params: { page, limit } }),
  get: (id: string) => client.get(`/integrations/forced-open/${id}`),
  create: (data: object) => client.post('/integrations/forced-open', data),
};

/* ── Admin (super_admin only) ────────────────────────────────── */
export const adminApi = {
  queueStatus: () => client.get('/admin/queue-status'),
  handlerLogs: (params?: { page?: number; limit?: number; status?: string }) =>
    client.get('/admin/handler-logs', { params }),
};

// Helper type (used inline, exported for api file self-containment)
export interface AppConfigOptionRaw {
  id: string; category: string; value: string; label: string; active: boolean; order: number;
}
