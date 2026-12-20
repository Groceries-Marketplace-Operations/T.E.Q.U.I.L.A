import type { Account } from '../types';

export const stockControlReadPermissions = ['integrations.sftp_processing', 'integrations.stock_control'];
export const sftpProcessingReadPermissions = ['integrations.sftp_processing', 'integrations.sftp_filters'];
export const sftpProcessingConfigurePermissions = sftpProcessingReadPermissions.map(key => `${key}.configure`);
export const sftpProcessingExecutePermissions = sftpProcessingReadPermissions.map(key => `${key}.execute`);
export const taskCreationPermissions = ['tasks.create', 'tasks.create_business_hours'];

export function hasPermission(account: Account | null, permission: string) {
  return Boolean(account?.roles.includes('super_admin') || account?.permissions?.includes(permission));
}

export function hasAnyPermission(account: Account | null, permissions: readonly string[]) {
  return permissions.some(permission => hasPermission(account, permission));
}

export function canStartTask(account: Account | null) {
  return hasAnyPermission(account, taskCreationPermissions);
}

export function canStartTaskType(account: Account | null, type: { active: boolean; businessHours: boolean }) {
  return type.active && (hasPermission(account, 'tasks.create')
    || (type.businessHours && hasPermission(account, 'tasks.create_business_hours')));
}

// Keep the existing landing order. An isolated grant should also have a usable home.
const homeRoutes: [string[], string, 'admin'?][] = [
  [['brands.view'], '/brands'],
  [['tasks.view'], '/tasks'],
  [['bpo.queue'], '/bpo'],
  [['applications.manage'], '/applications'],
  [['integrations.custom'], '/integrations/custom'],
  [taskCreationPermissions, '/tasks/new'],
  [sftpProcessingReadPermissions, '/integrations/sftp-processing', 'admin'],
  [stockControlReadPermissions, '/integrations/stock-control', 'admin'],
  [['integrations.forced_open'], '/integrations/auto-open'],
  [['integrations.completion_rate'], '/integrations/completion-rate'],
  [['integrations.auto_turn_off'], '/integrations/auto-turn-off'],
  [['integrations.auto_stores_fetch'], '/integrations/auto-stores-fetch'],
  [['integrations.auto_menu_fetch'], '/integrations/auto-menu-fetch'],
  [['integrations.emergencies'], '/integrations/emergencies'],
  [['integrations.promotions_sftp'], '/integrations/complex-promotions-sftp'],
  [['integrations.sftp_api'], '/integrations/sftp-api'],
  [['integrations.promotion_api'], '/integrations/promotion-api'],
  [['integrations.promotion_api.execute'], '/integrations/promo-manager', 'admin'],
  [['applications.update'], '/applications/webhook-logs'],
  [['sftp_applications.manage'], '/sftp-applications', 'admin'],
  [['bpo.team'], '/bpo-management'],
  [['sections.manage'], '/sections'],
  [['config.users', 'config.invitations', 'config.handlers', 'config.webhooks'], '/config'],
  [['settings.manage'], '/settings'],
  [['system.manage'], '/admin'],
  [['task_types.manage'], '/task-types'],
];

export function fallbackHomePath(account: Account | null) {
  const admin = account?.roles.some(role => role === 'admin' || role === 'super_admin');
  return homeRoutes.find(([permissions, , requiredRole]) =>
    (!requiredRole || admin) && hasAnyPermission(account, permissions))?.[1];
}
