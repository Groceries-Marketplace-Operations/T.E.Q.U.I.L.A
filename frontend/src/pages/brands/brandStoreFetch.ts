import client from '../../api/client';
import type { Application, Country, Paginated } from '../../types';
import type { StoreFetchCounts } from '../integrations/storeFetchReview';

export interface BrandStoreFetchStatus {
  status: 'idle' | 'queued' | 'running' | 'completed' | 'failed';
  applicationId: string;
  updatedAt?: string;
  error?: string;
  result?: StoreFetchCounts & {
    source: 'local' | 'didi';
    totalShops: number;
    created: number;
    updated: number;
    skipped: number;
    detailFailures: number;
    inventoryMissing?: boolean;
  };
}

export const brandStoreFetchApi = {
  createOptions: (country: Country, params: { page: number; limit: number; q?: string }) =>
    client.get<Paginated<Application>>('/brands/application-options', { params: { ...params, country } }).then(r => r.data),
  options: (brandId: string, params: { page: number; limit: number; q?: string }) =>
    client.get<Paginated<Application>>(`/brands/${brandId}/application-options`, { params }).then(r => r.data),
  start: (brandId: string, applicationId: string) =>
    client.post<BrandStoreFetchStatus>(`/brands/${brandId}/fetch-stores`, { applicationId }).then(r => r.data),
  status: (brandId: string, applicationId: string) =>
    client.get<BrandStoreFetchStatus>(`/brands/${brandId}/fetch-stores`, { params: { applicationId } }).then(r => r.data),
};
