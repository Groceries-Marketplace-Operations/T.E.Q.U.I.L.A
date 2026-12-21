import client from './client';
import type { Group } from '../pages/tasks/HoursDetails';
import type { TaskStatus } from '../types';

export interface HoursApprovalAccess {
  canReview: boolean;
  canManage: boolean;
  canViewAll: boolean;
  canSubmit: boolean;
  hasReviewer: boolean;
  approvalRequired?: boolean;
  pendingCount: number;
}

type Identity = { id: string; name: string };
export type ApprovalMode = 'none' | 'observer' | 'reviewer';
export type ApprovalStatus = 'pending' | 'direct' | 'approved' | 'rejected' | 'expired';
export type HoursPeople = {
  version: string;
  people: Array<Identity & { email: string; mode: ApprovalMode }>;
};

export interface ApprovalRow {
  id: string;
  status: ApprovalStatus;
  createdAt: string;
  expiresAt: string;
  requester: Identity;
  reviewer: Identity | null;
  reviewedAt: string | null;
  comment: string | null;
  filename: string;
  fileExpiresAt: string;
  fileAvailable: boolean;
  simulation: boolean;
  scheduleAt: string | null;
  timeZone: string | null;
  brands: string[];
  shops: number;
  weekly: boolean;
  special: boolean;
  canDecide: boolean;
  taskCount: number;
}

export interface ApprovalDetail extends ApprovalRow {
  groups: Group[];
  skippedShops: Array<{ cell: string; shopId: string }>;
  tasks: Array<{ id: string; brand: string; weekly: boolean; status: TaskStatus }>;
  warning: string | null;
}

type ApprovalList = {
  data: ApprovalRow[];
  total: number;
  page: number;
  limit: number;
  counts: Record<ApprovalStatus, number>;
};

const base = '/hours-approvals';

export const hoursApprovalsApi = {
  access: async () => (await client.get<HoursApprovalAccess>(base + '/access')).data,
  people: async () => (await client.get<HoursPeople>(base + '/people')).data,
  savePeople: async (body: { version: string; reviewerIds: string[]; observerIds: string[] }) =>
    (await client.put<HoursPeople>(base + '/people', body)).data,
  list: async (params: { page: number; status: ApprovalStatus | 'all'; mine?: boolean; search?: string }) =>
    (await client.get<ApprovalList>(base, { params })).data,
  detail: async (id: string) => (await client.get<ApprovalDetail>(base + '/' + encodeURIComponent(id))).data,
  file: async (id: string) =>
    (await client.get<Blob>(base + '/' + encodeURIComponent(id) + '/file', { responseType: 'blob' })).data,
  decide: async (id: string, action: 'approve' | 'reject', comment: string) =>
    (await client.post<{ id: string; status: ApprovalStatus }>(
      base + '/' + encodeURIComponent(id) + '/' + action, { comment: comment.trim() || undefined },
    )).data,
};
