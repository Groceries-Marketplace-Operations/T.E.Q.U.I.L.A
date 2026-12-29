import { useState, useMemo, useRef, useCallback, useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import Topbar from '../../components/layout/Topbar';
import ValidationAssistant from '../../components/tasks/ValidationAssistant';
import SearchableSelect from '../../components/ui/SearchableSelect';
import { taskTypesApi, brandsApi, tasksApi, appConfigApi } from '../../api';
import { useAuth } from '../../auth/AuthContext';
import { hasPermission } from '../../auth/permissions';
import { creationCopy, creationError, creationScope, useCreationCatalog } from './taskCreation';
import { useT, useLang } from '../../i18n';
import { hoursLabel } from './hours-ui';
import { exportsStoreHours } from './store-hours-export';
import type { TaskType, FormField, Brand, Shop, FileValidationResult } from '../../types';
import { downloadTaskTemplate } from '../../utils/downloadTaskTemplate';
import './new-task.css';
import SpecialHours, { HoursGuides, HoursReviewFiles } from './SpecialHours';

type ApiError = { response?: { data?: { message?: string | string[] } } };
function errMsg(ex: unknown) {
  const e = ex as ApiError;
  const msg = e.response?.data?.message;
  return Array.isArray(msg) ? msg.join(', ') : (msg ?? 'Unexpected error');
}

function isValidUrl(url: string): boolean {
  if (!url) return true;
  try { new URL(url); return true; } catch { return false; }
}

function toLocalDatetimeInput(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const WINDOW_HOURS = 4;

function getSchedulingBounds() {
  const now = new Date();
  now.setSeconds(0, 0);
  const maxDate = new Date(now);
  maxDate.setMonth(maxDate.getMonth() + 1);
  return { min: toLocalDatetimeInput(now), max: toLocalDatetimeInput(maxDate) };
}

function addHours(datetimeLocal: string, hours: number): string {
  const d = new Date(datetimeLocal);
  d.setHours(d.getHours() + hours);
  return d.toISOString();
}

const ChevronDown = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" width="14" height="14">
    <polyline points="6 9 12 15 18 9"/>
  </svg>
);
const ChevronRight = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" width="14" height="14">
    <polyline points="9 6 15 12 9 18"/>
  </svg>
);
const XSmall = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" width="12" height="12">
    <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
  </svg>
);

interface BrandComboboxProps {
  value: string;
  onChange: (id: string) => void;
  placeholder?: string;
}

function BrandCombobox({ value, onChange, placeholder = 'Search brand…' }: BrandComboboxProps) {
  const [query, setQuery]       = useState('');
  const [dQuery, setDQuery]     = useState('');
  const [open, setOpen]         = useState(false);
  const [label, setLabel]       = useState('');
  const containerRef            = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const t = setTimeout(() => setDQuery(query), 250);
    return () => clearTimeout(t);
  }, [query]);

  const { data: results = [] } = useQuery<Brand[]>({
    queryKey: ['brands-search', dQuery],
    queryFn: () => brandsApi.list({ q: dQuery, limit: 20 }).then(r => (r.data as { data: Brand[] }).data),
    enabled: open && dQuery.length >= 1,
  });

  const select = (b: Brand) => {
    onChange(b.id);
    setLabel(`${b.brandName} · ${b.country}`);
    setQuery('');
    setOpen(false);
  };

  const clear = (e: React.MouseEvent) => {
    e.stopPropagation();
    onChange('');
    setLabel('');
    setQuery('');
  };

  const handleBlur = useCallback((e: React.FocusEvent) => {
    if (!containerRef.current?.contains(e.relatedTarget as Node)) { setOpen(false); setQuery(''); }
  }, []);

  const displayValue = open ? query : (label || '');

  return (
    <div ref={containerRef} style={{ position: 'relative' }} onBlur={handleBlur}>
      <div style={{ position: 'relative' }}>
        <input
          className="form-input"
          value={displayValue}
          placeholder={placeholder}
          onChange={e => { setQuery(e.target.value); setOpen(true); if (!e.target.value) onChange(''); }}
          onFocus={() => { setOpen(true); if (label) setQuery(''); }}
          style={{ paddingRight: value ? 32 : 12 }}
        />
        {value && (
          <button type="button" onMouseDown={clear} tabIndex={-1}
            style={{ position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', padding: 2 }}>
            <XSmall />
          </button>
        )}
      </div>
      {open && dQuery.length >= 1 && (
        <div style={{ position: 'absolute', zIndex: 200, top: 'calc(100% + 4px)', left: 0, right: 0, background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8, boxShadow: '0 4px 16px rgba(0,0,0,0.12)', maxHeight: 240, overflowY: 'auto' }}>
          {results.length === 0 ? (
            <div style={{ padding: '10px 14px', fontSize: '0.82rem', color: 'var(--text-muted)' }}>No results for "{dQuery}"</div>
          ) : (
            results.map(b => (
              <div key={b.id} onMouseDown={() => select(b)}
                style={{ padding: '9px 14px', cursor: 'pointer', fontSize: '0.84rem', background: value === b.id ? 'var(--orange-muted)' : 'transparent', color: value === b.id ? 'var(--orange-dark)' : 'var(--text-primary)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
                onMouseEnter={e => (e.currentTarget.style.background = value === b.id ? 'rgba(255,105,0,0.12)' : 'var(--surface-2)')}
                onMouseLeave={e => (e.currentTarget.style.background = value === b.id ? 'rgba(255,105,0,0.08)' : 'transparent')}>
                <span style={{ fontWeight: value === b.id ? 600 : 400 }}>{b.brandName}</span>
                <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{b.brandId} · {b.country}</span>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}

type FileFieldValue = { name: string; tempPath: string; previewUrl?: string };
type FieldValue = string | string[] | FileFieldValue | Brand[];
type TaskShopOption = Pick<Shop, 'id' | 'shopId' | 'appShopId' | 'name' | 'city' | 'brandId'>;

interface MultiBrandComboboxProps {
  value: Brand[];
  onChange: (brands: Brand[]) => void;
}

function MultiBrandCombobox({ value, onChange }: MultiBrandComboboxProps) {
  const [query, setQuery]   = useState('');
  const [dQuery, setDQuery] = useState('');
  const [open, setOpen]     = useState(false);
  const containerRef        = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const t = setTimeout(() => setDQuery(query), 250);
    return () => clearTimeout(t);
  }, [query]);

  const { data: results = [] } = useQuery<Brand[]>({
    queryKey: ['brands-search-multi', dQuery],
    queryFn: () => brandsApi.list({ q: dQuery, limit: 20 }).then(r => (r.data as { data: Brand[] }).data),
    enabled: open && dQuery.length >= 1,
  });

  const selectedIds = new Set(value.map(b => b.id));

  const toggle = (b: Brand) => {
    if (selectedIds.has(b.id)) onChange(value.filter(x => x.id !== b.id));
    else onChange([...value, b]);
    setQuery('');
  };

  const remove = (id: string) => onChange(value.filter(b => b.id !== id));

  const handleBlur = useCallback((e: React.FocusEvent) => {
    if (!containerRef.current?.contains(e.relatedTarget as Node)) { setOpen(false); setQuery(''); }
  }, []);

  return (
    <div ref={containerRef} onBlur={handleBlur}>
      {value.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
          {value.map(b => (
            <span key={b.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, background: 'var(--orange-muted)', color: 'var(--orange-dark)', borderRadius: 6, padding: '3px 8px', fontSize: '0.8rem', fontWeight: 500 }}>
              {b.brandName} <span style={{ fontSize: '0.7rem', opacity: 0.7 }}>· {(b as Brand & { country?: string }).country}</span>
              <button type="button" onClick={() => remove(b.id)}
                style={{ marginLeft: 2, background: 'none', border: 'none', cursor: 'pointer', color: 'var(--orange-dark)', display: 'flex', padding: 0, lineHeight: 1 }}>
                <XSmall />
              </button>
            </span>
          ))}
        </div>
      )}
      <div style={{ position: 'relative' }}>
        <input
          className="form-input"
          value={query}
          placeholder="Search and add brands…"
          onChange={e => { setQuery(e.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
        />
        {open && dQuery.length >= 1 && (
          <div style={{ position: 'absolute', zIndex: 200, top: 'calc(100% + 4px)', left: 0, right: 0, background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8, boxShadow: '0 4px 16px rgba(0,0,0,0.12)', maxHeight: 240, overflowY: 'auto' }}>
            {results.length === 0 ? (
              <div style={{ padding: '10px 14px', fontSize: '0.82rem', color: 'var(--text-muted)' }}>No results for "{dQuery}"</div>
            ) : results.map(b => {
              const selected = selectedIds.has(b.id);
              return (
                <div key={b.id} onMouseDown={() => toggle(b)}
                  style={{ padding: '9px 14px', cursor: 'pointer', fontSize: '0.84rem', background: selected ? 'var(--orange-muted)' : 'transparent', color: selected ? 'var(--orange-dark)' : 'var(--text-primary)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
                  onMouseEnter={e => (e.currentTarget.style.background = selected ? 'rgba(255,105,0,0.12)' : 'var(--surface-2)')}
                  onMouseLeave={e => (e.currentTarget.style.background = selected ? 'rgba(255,105,0,0.08)' : 'transparent')}>
                  <span style={{ fontWeight: selected ? 600 : 400 }}>{b.brandName}</span>
                  <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{b.brandId} · {(b as Brand & { country?: string }).country}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function shopSearchOption(shop: TaskShopOption) {
  return {
    value: shop.id,
    label: shop.name ? `${shop.shopId} · ${shop.name}` : shop.shopId,
    description: [shop.appShopId ? `App Shop ID ${shop.appShopId}` : '', shop.city ?? ''].filter(Boolean).join(' · '),
    keywords: `${shop.shopId} ${shop.appShopId} ${shop.name ?? ''} ${shop.city ?? ''}`,
  };
}

interface StoreSearchFieldProps {
  brandId: string;
  value: string;
  onChange: (value: string) => void;
  ariaLabel: string;
}

function StoreSearchField({ brandId, value, onChange, ariaLabel }: StoreSearchFieldProps) {
  const t = useT();
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [cachedSelection, setCachedSelection] = useState<TaskShopOption | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  const { data, isFetching } = useQuery<{
    data: TaskShopOption[];
    total: number;
  }>({
    queryKey: ['tasks', 'shop-options', brandId, debouncedSearch],
    queryFn: () => tasksApi.shopOptions({
      brandId,
      q: debouncedSearch || undefined,
      limit: 75,
    }).then(response => response.data),
    enabled: !!brandId,
  });
  const available = data?.data ?? [];
  const selected = value
    ? available.find(shop => shop.id === value)
      ?? (cachedSelection?.id === value && cachedSelection.brandId === brandId ? cachedSelection : null)
    : null;
  const candidates = selected && !available.some(shop => shop.id === selected.id)
    ? [selected, ...available]
    : available;
  const searchPending = search.trim() !== debouncedSearch;

  return (
    <SearchableSelect
      value={value}
      options={candidates.map(shopSearchOption)}
      onChange={nextValue => {
        if (!nextValue) setCachedSelection(null);
        else setCachedSelection(candidates.find(shop => shop.id === nextValue) ?? null);
        onChange(nextValue);
      }}
      onSearchChange={setSearch}
      placeholder={t('pages.newTask.selectStore')}
      searchPlaceholder={t('pages.newTask.searchStorePlaceholder')}
      emptyMessage={t('pages.newTask.noStoresFound')}
      clearLabel={t('common.clearSelection')}
      moreResultsLabel={t('common.moreSearchResults')}
      loading={isFetching || searchPending}
      loadingMessage={t('common.loading')}
      disabled={!brandId}
      ariaLabel={ariaLabel}
      maxResults={75}
    />
  );
}

interface CommercialStorePickerProps {
  brandId: string;
  scope: string;
  value: string[];
  onChange: (value: string[]) => void;
}

function CommercialStorePicker({ brandId, scope, value, onChange }: CommercialStorePickerProps) {
  const t = useT();
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [selectedShops, setSelectedShops] = useState<Record<string, TaskShopOption>>({});

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  const allStores = scope === 'All brand stores';
  const { data: searchResult, isFetching } = useQuery<{
    data: TaskShopOption[];
    total: number;
  }>({
    queryKey: ['tasks', 'commercial-shop-options', brandId, debouncedSearch],
    queryFn: () => tasksApi.shopOptions({
      brandId,
      q: debouncedSearch || undefined,
      limit: 75,
    }).then(response => response.data),
    enabled: !!brandId && !allStores,
  });
  const { data: countResult } = useQuery<{ total: number }>({
    queryKey: ['tasks', 'commercial-shop-count', brandId],
    queryFn: () => tasksApi.shopOptions({ brandId, limit: 1 }).then(response => response.data),
    enabled: !!brandId && allStores,
  });

  if (allStores) {
    return (
      <div style={{ padding: 12, borderRadius: 8, background: 'var(--surface-2)', border: '1px solid var(--border)', fontSize: '0.84rem' }}>
        {t('pages.newTask.allStoresSnapshot').replace('{count}', String(countResult?.total ?? '…'))}
      </div>
    );
  }

  const shops = searchResult?.data ?? [];
  const searchPending = search.trim() !== debouncedSearch;
  const toggle = (shop: TaskShopOption) => {
    const checked = value.includes(shop.id);
    if (scope === 'One store') {
      setSelectedShops({ [shop.id]: shop });
      onChange([shop.id]);
      return;
    }
    if (checked) {
      onChange(value.filter(id => id !== shop.id));
      return;
    }
    setSelectedShops(previous => ({ ...previous, [shop.id]: shop }));
    onChange([...value, shop.id]);
  };

  return (
    <>
      {value.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
          {value.map(id => {
            const shop = selectedShops[id] ?? shops.find(candidate => candidate.id === id);
            const label = shop ? (shop.name ? `${shop.shopId} · ${shop.name}` : shop.shopId) : id;
            return (
              <span key={id} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '4px 8px', borderRadius: 6, background: 'var(--orange-muted)', color: 'var(--orange-dark)', fontSize: '0.75rem' }}>
                {label}
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  aria-label={t('pages.newTask.removeStore').replace('{store}', label)}
                  onClick={() => onChange(value.filter(selectedId => selectedId !== id))}
                  style={{ minHeight: 0, padding: 0, color: 'inherit' }}
                >×</button>
              </span>
            );
          })}
        </div>
      )}
      <input
        className="form-input"
        type="search"
        value={search}
        onChange={event => setSearch(event.target.value)}
        placeholder={t('pages.newTask.searchStorePlaceholder')}
        aria-label={t('pages.newTask.searchStorePlaceholder')}
      />
      <div style={{ border: '1px solid var(--border)', borderRadius: 8, maxHeight: 260, overflowY: 'auto' }}>
        {(isFetching || searchPending) && <div className="text-muted text-sm" role="status" style={{ padding: 12 }}>{t('common.loading')}</div>}
        {!isFetching && !searchPending && shops.map(shop => {
          const checked = value.includes(shop.id);
          return (
            <label key={shop.id} style={{ display: 'flex', alignItems: 'center', gap: 9, padding: '8px 10px', borderBottom: '1px solid var(--border)', cursor: 'pointer', fontSize: '0.82rem' }}>
              <input
                type={scope === 'One store' ? 'radio' : 'checkbox'}
                name={scope === 'One store' ? 'commercial-target-shop' : undefined}
                checked={checked}
                onChange={() => toggle(shop)}
              />
              <strong>{shop.shopId}</strong>
              <span className="text-muted">{shop.name ?? shop.appShopId}{shop.city ? ` · ${shop.city}` : ''}</span>
            </label>
          );
        })}
        {!isFetching && !searchPending && shops.length === 0 && (
          <div className="text-muted text-sm" style={{ padding: 12 }}>{t('pages.newTask.noStoresFound')}</div>
        )}
        {!isFetching && !searchPending && (searchResult?.total ?? 0) > shops.length && (
          <div className="text-muted text-sm" style={{ padding: 12, borderTop: '1px solid var(--border)' }}>
            {t('common.moreSearchResults').replace('{count}', String((searchResult?.total ?? 0) - shops.length))}
          </div>
        )}
      </div>
      <p className="form-hint" style={{ marginTop: 6 }}>
        {t('pages.newTask.selectedStoresCount').replace('{count}', String(value.length))}
      </p>
    </>
  );
}

export default function NewTaskPage() {
  const nav = useNavigate();
  const [searchParams] = useSearchParams();
  const t = useT();
  const searchableSelectCopy = {
    clearLabel: t('common.clearSelection'),
    moreResultsLabel: t('common.moreSearchResults'),
  };
  const { min: schedMin, max: schedMax } = useMemo(() => getSchedulingBounds(), []);

  const [pickedTypeId, setPickedTypeId] = useState<string | null>(null);
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(new Set());
  const [typeSearch, setTypeSearch] = useState('');
  const [mobileTypePickerOpen, setMobileTypePickerOpen] = useState(false);
  const [scheduledStart, setScheduledStart] = useState('');
  const [formValues, setFormValues] = useState<Record<string, FieldValue>>({});
  const [urlErrors, setUrlErrors] = useState<Record<string, string>>({});
  const [fileUploading, setFileUploading] = useState<Record<string, boolean>>({});
  const [fileUploadErrors, setFileUploadErrors] = useState<Record<string, string>>({});
  const [latestFileValidation, setLatestFileValidation] = useState<FileValidationResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const [targetShopIds, setTargetShopIds] = useState<string[]>([]);
  const [downloadingCommercialTemplate, setDownloadingCommercialTemplate] = useState(false);

  const {lang}=useLang();
  const { account } = useAuth();
  const canViewTasks = hasPermission(account, 'tasks.view');
  const hoursOnly = !hasPermission(account, 'tasks.create');
  const [createdId, setCreatedId] = useState('');
  const catalog = useCreationCatalog(account);
  const taskTypes = useMemo(() => catalog.data ?? [], [catalog.data]);
  const requested = searchParams.get('taskType');

  const initialType = requested
    ? taskTypes.find(type => type.id === requested || type.name === requested)
    : hoursOnly && taskTypes.length === 1 ? taskTypes[0] : null;
  const selectedTTId = pickedTypeId ?? initialType?.id;

  const selectedAllowed = !catalog.isError && taskTypes.some(type => type.id === selectedTTId);
  const detail = useQuery<TaskType>({
    queryKey: ['task-type', selectedTTId, 'for-creation', creationScope(account)],
    queryFn: () => taskTypesApi.catalogItem(selectedTTId!, { forCreation: true }).then(r => r.data as TaskType),
    enabled: selectedAllowed,
  });
  const selectedTT = selectedAllowed && !detail.isError ? detail.data : undefined;

  const fields: FormField[] = useMemo(
    () => [...(selectedTT?.formFields ?? [])].sort((a, b) => a.order - b.order),
    [selectedTT],
  );

  const isCommercialMenuUpload = !!selectedTT?.stepDefinitions?.some(
    step => step.handler?.name === 'commercial_menu_upload',
  );
  const storeScopeField = fields.find(field => field.label === 'Store Scope');
  const storeScope = storeScopeField ? String(formValues[storeScopeField.id] ?? '') : '';

  useEffect(() => {
    if (!isCommercialMenuUpload) return;
    const defaults: Record<string, FieldValue> = {};
    const scope = fields.find(field => field.label === 'Store Scope');
    const mode = fields.find(field => field.label === 'Upload Mode');
    if (scope && !formValues[scope.id]) defaults[scope.id] = 'One store';
    if (mode && !formValues[mode.id]) defaults[mode.id] = 'Merge';
    if (Object.keys(defaults).length) setFormValues(previous => ({ ...previous, ...defaults }));
  }, [fields, formValues, isCommercialMenuUpload]);

  const hasKaTypeField      = fields.some(f => f.tipo === 'select_ka_type');
  const hasCountryField     = fields.some(f => f.tipo === 'select_country');
  const hasBizCatField      = fields.some(f => f.tipo === 'select_biz_category');

  const selectedBrandIds: Record<string, string> = useMemo(() => {
    const result: Record<string, string> = {};
    for (const f of fields) {
      if (f.tipo === 'select_brand') {
        const v = formValues[f.id];
        if (typeof v === 'string' && v) result[f.id] = v;
      }
    }
    return result;
  }, [fields, formValues]);

  const anySelectedBrand = Object.values(selectedBrandIds)[0] ?? '';
  const primaryBrandFieldId = fields.find(field => field.tipo === 'select_brand')?.id;

  const { data: appConfig = {} } = useQuery<Record<string, { value: string; label: string }[]>>({
    queryKey: ['app-config'],
    queryFn: () => appConfigApi.all().then(r => {
      const raw = r.data as Record<string, { value: string; label: string; active: boolean }[]>;
      return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v.filter(o => o.active)]));
    }),
    enabled: hasKaTypeField || hasCountryField || hasBizCatField,
  });

  const bySection = useMemo(() => {
    const map = new Map<string, { sectionId: string; sectionName: string; types: TaskType[] }>();
    for (const tt of taskTypes) {
      if (tt.active === false) continue;
      const sectionName = tt.section?.name ?? 'No section';
      const key = tt.sectionId;
      if (!map.has(key)) map.set(key, { sectionId: key, sectionName, types: [] });
      map.get(key)!.types.push(tt);
    }
    return [...map.values()];
  }, [taskTypes]);

  const visibleSections = useMemo(() => {
    const normalize = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase();
    const query = normalize(typeSearch.trim());
    if (!query) return bySection;
    return bySection.map(section => ({
      ...section,
      types: section.types.filter(tt => normalize(`${section.sectionName} ${tt.name} ${tt.description ?? ''} ${tt.name==='🧪 Business Hours Update' ? hoursLabel(tt.name,lang) : ''}`).includes(query)),
    })).filter(section => section.types.length > 0);
  }, [bySection, typeSearch, lang]);

  const originalTypeLabel = taskTypes.find(type => type.id === selectedTTId)?.name;
  const selectedTypeLabel = originalTypeLabel==='🧪 Business Hours Update' ? hoursLabel(originalTypeLabel,lang) : originalTypeLabel;

  const pickTaskType = (tt: TaskType) => {
    setCreatedId('');
    setPickedTypeId(tt.id);
    setMobileTypePickerOpen(false);
    setFormValues({});
    setUrlErrors({});
    setScheduledStart('');
    setLatestFileValidation(null);
    setTargetShopIds([]);
    setErr('');
  };

  const setField = (fieldId: string, value: FieldValue) => {
    setFormValues(prev => ({ ...prev, [fieldId]: value }));
  };

  const setBrandField = (fieldId: string, value: string) => {
    if (fieldId === primaryBrandFieldId) setTargetShopIds([]);
    setFormValues(previous => {
      const next = { ...previous, [fieldId]: value };
      for (const field of fields) {
        if (field.tipo !== 'select_store') continue;
        const dependsOnBrand = field.filteredById
          ? field.filteredById === fieldId
          : primaryBrandFieldId === fieldId;
        if (dependsOnBrand) next[field.id] = '';
      }
      return next;
    });
  };

  const toggleMultiOption = (fieldId: string, option: string) => {
    const current = (formValues[fieldId] as string[]) ?? [];
    const next = current.includes(option) ? current.filter(v => v !== option) : [...current, option];
    setField(fieldId, next);
  };

  const validateUrl = (fieldId: string, value: string) => {
    if (value && !isValidUrl(value)) {
      setUrlErrors(prev => ({ ...prev, [fieldId]: t('pages.newTask.urlError') }));
    } else {
      setUrlErrors(prev => { const next = { ...prev }; delete next[fieldId]; return next; });
    }
  };

  const toggleSection = (sectionId: string) => {
    setCollapsedSections(prev => {
      const next = new Set(prev);
      if (next.has(sectionId)) next.delete(sectionId);
      else next.add(sectionId);
      return next;
    });
  };

  const submit = async () => {
    if (!selectedTT) return;
    let hasUrlError = false;
    for (const f of fields) {
      if (f.tipo === 'link' || f.tipo === 'link_spreadsheet') {
        const val = (formValues[f.id] as string) ?? '';
        if (!isValidUrl(val)) {
          setUrlErrors(prev => ({ ...prev, [f.id]: t('pages.newTask.urlError') }));
          hasUrlError = true;
        }
      }
    }
    if (hasUrlError) return;

    setErr(''); setSaving(true);
    try {
      const fvPayload: Array<Record<string, string>> = [];
      for (const f of fields) {
        const val = formValues[f.id];
        if (f.tipo === 'select_brand') {
          if (val) fvPayload.push({ formFieldId: f.id, brandId: val as string });
        } else if (f.tipo === 'multiple_brands') {
          for (const b of (val as Brand[]) ?? []) {
            fvPayload.push({ formFieldId: f.id, brandId: b.id });
          }
        } else if (f.tipo === 'select_store') {
          if (val) fvPayload.push({ formFieldId: f.id, shopId: val as string });
        } else if (f.tipo === 'file' || f.tipo === 'image') {
          const fv = val as FileFieldValue | undefined;
          if (fv?.tempPath) fvPayload.push({ formFieldId: f.id, value: fv.tempPath });
        } else if (f.multiple && Array.isArray(val)) {
          for (const v of val as string[]) {
            if (v) fvPayload.push({ formFieldId: f.id, value: v });
          }
        } else {
          if (val) fvPayload.push({ formFieldId: f.id, value: val as string });
        }
      }
      const payload: Record<string, unknown> = {
        taskTypeId: selectedTT.id,
        ...(fvPayload.length && { formValues: fvPayload }),
        ...(isCommercialMenuUpload && {
          shopScope: storeScope === 'All brand stores' ? 'all' : 'selected',
          shopIds: storeScope === 'All brand stores' ? [] : targetShopIds,
        }),
        ...(scheduledStart && {
          scheduledStart: new Date(scheduledStart).toISOString(),
          scheduledEnd:   addHours(scheduledStart, WINDOW_HOURS),
        }),
      };
      const res = await tasksApi.create(payload);
      const created = res.data as { id: string };
      if (canViewTasks) nav(`/tasks/${created.id}`);
      else setCreatedId(created.id);
    } catch (ex) {
      setErr(errMsg(ex));
    } finally {
      setSaving(false);
    }
  };

  const downloadCommercialTemplate = async () => {
    if (!anySelectedBrand) return;
    setDownloadingCommercialTemplate(true);
    setErr('');
    try {
      const response = await brandsApi.downloadCommercialMenuTemplate(anySelectedBrand);
      const url = URL.createObjectURL(response.data as Blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'commercial-grocery-menu-template.xlsx';
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      setErr(errMsg(error));
    } finally {
      setDownloadingCommercialTemplate(false);
    }
  };

  const handleFileUpload = async (fieldId: string, file: File, kind: 'file' | 'image' = 'file') => {
    setFileUploading(p => ({ ...p, [fieldId]: true }));
    setFileUploadErrors(p => { const n = { ...p }; delete n[fieldId]; return n; });
    try {
      const prepared = { file, previewUrl: kind === 'image' ? URL.createObjectURL(file) : undefined };
      const fd = new FormData();
      fd.append('file', prepared.file);
      fd.append('taskTypeId', selectedTTId ?? '');
      fd.append('formFieldId', fieldId);
      const res = kind === 'image' ? await tasksApi.uploadImage(fd) : await tasksApi.uploadExcel(fd);
      setLatestFileValidation(res.data);
      if (res.data.canProceed && res.data.tempPath) {
        setField(fieldId, { name: res.data.originalName, tempPath: res.data.tempPath, previewUrl: prepared.previewUrl } as FileFieldValue);
      } else {
        setField(fieldId, { name: '', tempPath: '' } as FileFieldValue);
        setFileUploadErrors(p => ({ ...p, [fieldId]: res.data.summary }));
      }
    } catch (ex) {
      const message = errMsg(ex);
      setLatestFileValidation({
        originalName: file.name,
        canProceed: false,
        summary: message,
        checks: [{ id: 'upload', label: 'Upload', status: 'failed', message }],
        stats: { validRows: 0, totalRows: 0 },
      });
      setFileUploadErrors(p => ({ ...p, [fieldId]: message || t('pages.newTask.fileUploadError') }));
    } finally {
      setFileUploading(p => ({ ...p, [fieldId]: false }));
    }
  };

  const renderField = (f: FormField) => {
    const val = formValues[f.id];
    const strVal = typeof val === 'string' ? val : '';

    const label = (
      <label className="form-label" style={{ marginBottom: 6 }}>
        {f.label}
        {f.required && <span style={{ color: 'var(--red)', marginLeft: 3 }}>*</span>}
      </label>
    );

    if (f.tipo === 'texto') return (
      <div className="form-group" key={f.id}>
        {label}
        <input className="form-input" value={strVal} onChange={e => setField(f.id, e.target.value)} />
      </div>
    );

    if (f.tipo === 'text_box') return (
      <div className="form-group" key={f.id}>
        {label}
        <textarea
          className="form-input"
          rows={5}
          style={{ resize: 'vertical', minHeight: 100 }}
          value={strVal}
          onChange={e => setField(f.id, e.target.value)}
        />
      </div>
    );

    if (f.tipo === 'numero') return (
      <div className="form-group" key={f.id}>
        {label}
        <input className="form-input" type="number" value={strVal} onChange={e => setField(f.id, e.target.value)} />
      </div>
    );

    if (f.tipo === 'link' || f.tipo === 'link_spreadsheet') return (
      <div className="form-group" key={f.id}>
        {label}
        <input
          className="form-input"
          type="text"
          placeholder="https://"
          value={strVal}
          onChange={e => { setField(f.id, e.target.value); if (urlErrors[f.id]) validateUrl(f.id, e.target.value); }}
          onBlur={e => validateUrl(f.id, e.target.value)}
          style={urlErrors[f.id] ? { borderColor: 'var(--red)' } : {}}
        />
        {urlErrors[f.id] && <p style={{ fontSize: '0.75rem', color: 'var(--red)', marginTop: 4 }}>{urlErrors[f.id]}</p>}
        {!urlErrors[f.id] && /^https?:\/\//i.test(strVal) && (
          <a href={strVal} target="_blank" rel="noopener noreferrer"
            style={{ display: 'inline-flex', marginTop: 6, color: 'var(--link)', fontSize: '0.78rem', fontWeight: 600 }}>
            {strVal} ↗
          </a>
        )}
      </div>
    );

    if (f.tipo === 'select' && f.options) {
      if (f.multiple) {
        const selected = (val as string[]) ?? [];
        return (
          <div className="form-group" key={f.id}>
            {label}
            <div style={{ border: '1px solid var(--border)', borderRadius: 8, padding: '6px 10px', display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 180, overflowY: 'auto' }}>
              {f.options.map(o => {
                const checked = selected.includes(o);
                return (
                  <label key={o} style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', padding: '3px 0' }}>
                    <input type="checkbox" checked={checked} onChange={() => toggleMultiOption(f.id, o)}
                      style={{ accentColor: 'var(--orange)', width: 15, height: 15, flexShrink: 0 }} />
                    <span style={{ fontSize: '0.84rem' }}>{o}</span>
                  </label>
                );
              })}
            </div>
            {selected.length > 0 && (
              <p style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 4 }}>
                {t('pages.newTask.selectedCount').replace('{count}', String(selected.length)).replace('{list}', selected.join(', '))}
              </p>
            )}
          </div>
        );
      }
      return (
        <div className="form-group" key={f.id}>
          {label}
          <SearchableSelect
            {...searchableSelectCopy}
            value={strVal}
            options={f.options.map(option => ({ value: option, label: option }))}
            onChange={value => {
              setField(f.id, value);
              if (f.label === 'Store Scope') setTargetShopIds([]);
            }}
            placeholder={t('pages.newTask.selectOption')}
            searchPlaceholder={t('pages.newTask.typeToSearch')}
            emptyMessage={t('pages.newTask.noOptionsFound')}
            ariaLabel={f.label}
          />
        </div>
      );
    }

    if (f.tipo === 'select_brand') return (
      <div className="form-group" key={f.id}>
        {label}
        <BrandCombobox
          value={strVal}
          onChange={id => setBrandField(f.id, id)}
          placeholder={t('pages.newTask.noBrandsFound')}
        />
      </div>
    );

    if (f.tipo === 'multiple_brands') return (
      <div className="form-group" key={f.id}>
        {label}
        <MultiBrandCombobox
          value={(formValues[f.id] as Brand[]) ?? []}
          onChange={brands => setField(f.id, brands)}
        />
      </div>
    );

    if (f.tipo === 'select_ka_type') {
      const options = appConfig['ka_type'] ?? [];
      return (
        <div className="form-group" key={f.id}>
          {label}
          <SearchableSelect
            {...searchableSelectCopy}
            value={strVal}
            options={options}
            onChange={value => setField(f.id, value)}
            placeholder={t('pages.newTask.selectKaType')}
            searchPlaceholder={t('pages.newTask.typeToSearch')}
            emptyMessage={t('pages.newTask.noOptionsFound')}
            ariaLabel={f.label}
          />
        </div>
      );
    }

    if (f.tipo === 'select_country') {
      const options = appConfig['country'] ?? [];
      return (
        <div className="form-group" key={f.id}>
          {label}
          <SearchableSelect
            {...searchableSelectCopy}
            value={strVal}
            options={options}
            onChange={value => setField(f.id, value)}
            placeholder={t('pages.newTask.selectCountry')}
            searchPlaceholder={t('pages.newTask.typeToSearch')}
            emptyMessage={t('pages.newTask.noOptionsFound')}
            ariaLabel={f.label}
          />
        </div>
      );
    }

    if (f.tipo === 'select_biz_category') {
      const options = appConfig['biz_category'] ?? [];
      return (
        <div className="form-group" key={f.id}>
          {label}
          <SearchableSelect
            {...searchableSelectCopy}
            value={strVal}
            options={options}
            onChange={value => setField(f.id, value)}
            placeholder={t('pages.newTask.selectBizCategory')}
            searchPlaceholder={t('pages.newTask.typeToSearch')}
            emptyMessage={t('pages.newTask.noOptionsFound')}
            ariaLabel={f.label}
          />
        </div>
      );
    }

    if (f.tipo === 'select_store') {
      const filterBrandId = f.filteredById
        ? (selectedBrandIds[f.filteredById] ?? '')
        : anySelectedBrand;
      return (
        <div className="form-group" key={f.id}>
          {label}
          {!filterBrandId && (
            <p className="form-hint" style={{ marginBottom: 6 }}>{t('pages.newTask.selectBrand')}</p>
          )}
          <StoreSearchField
            value={strVal}
            onChange={value => setField(f.id, value)}
            brandId={filterBrandId}
            ariaLabel={f.label}
          />
        </div>
      );
    }

    if (f.tipo === 'file' || f.tipo === 'image') {
      const fileVal = val as FileFieldValue | undefined;
      const uploading = fileUploading[f.id] ?? false;
      const image = f.tipo === 'image';
      const logoImage = image && f.label.trim().toLocaleLowerCase('en-US') === 'shop logo';
      return (
        <div className="form-group" key={f.id}>
          {label}
          <p className="form-hint" style={{ marginBottom: 6 }}>
            {image
              ? logoImage
                ? 'JPG, JPEG o PNG. Se enviará el logo original sin redimensionar, recortar, rellenar ni recomprimir. Máximo 5 MB.'
                : 'JPG, JPEG o PNG. Se enviará el archivo original sin redimensionar, recortar, rellenar ni recomprimir. Mínimo 1200 × 900 px y máximo 5 MB.'
              : t('pages.newTask.excelHint')}
          </p>
          <input
            type="file"
            accept={image ? '.jpg,.jpeg,.png,image/jpeg,image/png' : '.xlsx'}
            disabled={uploading}
            style={{ fontSize: '0.84rem' }}
            onChange={e => {
              const file = e.target.files?.[0];
              if (file) handleFileUpload(f.id, file, image ? 'image' : 'file');
              e.target.value = '';
            }}
          />
          {uploading && <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: 4 }}>{t('pages.newTask.uploading')}</p>}
          {fileVal?.name && !uploading && (
            <p style={{ fontSize: '0.78rem', color: 'var(--green)', marginTop: 4 }}>✓ {fileVal.name}</p>
          )}
          {image && fileVal?.previewUrl && !uploading && <div style={{ marginTop: 12, maxWidth: 520 }}>
            <div>
              <div style={{ overflow: 'hidden', borderRadius: 10, background: 'var(--surface-2)' }}>
                <img src={fileVal.previewUrl} alt="Vista previa del archivo original" style={{ width: '100%', height: 'auto', display: 'block' }} />
              </div>
              <p className="form-hint" style={{ marginTop: 5 }}>Archivo original · sin transformaciones.</p>
            </div>
          </div>}
          {fileUploadErrors[f.id] && (
            <p style={{ fontSize: '0.78rem', color: 'var(--red)', marginTop: 4 }}>{fileUploadErrors[f.id]}</p>
          )}
        </div>
      );
    }

    return null;
  };

  const missingRequired = fields.filter(f => f.required).some(f => {
    const val = formValues[f.id];
    if (f.tipo === 'file' || f.tipo === 'image') return !(val as FileFieldValue | undefined)?.tempPath;
    if (f.multiple) return !Array.isArray(val) || val.length === 0;
    return !val;
  });

  const targetStoresMissing = isCommercialMenuUpload
    && storeScope !== 'All brand stores'
    && targetShopIds.length === 0;
  const hasUrlErrors = Object.keys(urlErrors).length > 0;
  const canSubmit = !saving && !missingRequired && !targetStoresMissing && !hasUrlErrors;
  const missingRequiredLabels = fields.filter(f => {
    if (!f.required) return false;
    const val = formValues[f.id];
    if (f.tipo === 'file' || f.tipo === 'image') return !(val as FileFieldValue | undefined)?.tempPath;
    if (f.multiple) return !Array.isArray(val) || val.length === 0;
    return !val;
  }).map(f => f.label);
  const fileFields = fields.filter(f => f.tipo === 'file');
  const validFiles = fileFields.filter(f => !!(formValues[f.id] as FileFieldValue | undefined)?.tempPath).length;
  const hoursHandler = selectedTT?.stepDefinitions?.length===1 ? selectedTT.stepDefinitions[0].handler?.name : undefined;
  const supportsBulkHours = hoursHandler==='schedule_update_business_hours';
  const failedQuery = catalog.isError ? catalog : selectedAllowed && detail.isError ? detail : null;
  const unavailable = selectedTTId
    ? !selectedAllowed || (hoursOnly && !!selectedTT && !supportsBulkHours)
    : !!requested;

  return (
    <>
      <Topbar breadcrumb={[
        ...(canViewTasks ? [{ label: t('nav.tasks'), href: '/tasks' }] : []),
        { label: t('pages.newTask.breadcrumb') },
      ]} />

      <div className="new-task-layout">

        <aside className={`new-task-type-panel ${!mobileTypePickerOpen && selectedTTId ? 'is-collapsed' : ''}`} aria-label={t('pages.newTask.taskTypesHeader')}>
          <div className="new-task-type-panel-header">
            <div>
              <strong>{t('pages.newTask.taskTypesHeader')}</strong>
              {selectedTypeLabel && <span className="new-task-selected-type">{selectedTypeLabel}</span>}
            </div>
            {selectedTTId && <button type="button" className="new-task-type-mobile-toggle"
              aria-expanded={mobileTypePickerOpen} onClick={() => setMobileTypePickerOpen(open => !open)}>
              {mobileTypePickerOpen ? t('pages.newTask.hideTypes') : t('pages.newTask.changeType')}
            </button>}
          </div>

          <div className="new-task-type-search">
            <input className="form-input" type="search" value={typeSearch}
              onChange={event => setTypeSearch(event.target.value)}
              placeholder={t('pages.newTask.searchTypes')}
              aria-label={t('pages.newTask.searchTypes')} />
          </div>

          <nav className="new-task-type-list" aria-label={t('pages.newTask.taskTypesHeader')}>
          {catalog.isSuccess && taskTypes.length === 0 && <p className="new-task-type-empty">{t('pages.newTask.noTaskTypes')}</p>}
          {taskTypes.length > 0 && visibleSections.length === 0 &&
            <p className="new-task-type-empty">{t('pages.newTask.noMatchingTypes')}</p>}

          {visibleSections.map(({ sectionId, sectionName, types }) => {
            const collapsed = !typeSearch.trim() && collapsedSections.has(sectionId);
            return (
              <div key={sectionId} className="new-task-type-section">
                <button type="button" className="new-task-type-section-button" aria-expanded={!collapsed}
                  onClick={() => toggleSection(sectionId)}
                >
                  <span>{sectionName}</span><span className="new-task-type-count">{types.length}</span>
                  {collapsed ? <ChevronRight /> : <ChevronDown />}
                </button>

                {!collapsed && types.map(tt => {
                  const isActive = selectedTTId === tt.id;
                  const pilot=tt.name==='🧪 Business Hours Update';
                  const displayName=pilot ? hoursLabel(tt.name,lang) : tt.name;
                  const description=pilot ? hoursLabel(tt.description?.trim()??'',lang) : tt.description?.trim();
                  return (
                    <button key={tt.id} type="button" onClick={() => pickTaskType(tt)}
                      className={`new-task-type-option ${isActive ? 'is-active' : ''}`}
                      aria-pressed={isActive} title={description && description !== displayName ? description : displayName}
                    >
                      <span className="new-task-type-name">{displayName}</span>
                      {description && description !== displayName &&
                        <span className="new-task-type-description">{description}</span>}
                    </button>
                  );
                })}
              </div>
            );
          })}
          </nav>
        </aside>

        <main className="new-task-main">
          {failedQuery ? (
            <div className="error-banner" role="alert">
              {creationError(failedQuery.error, lang)}{' '}
              <button className="btn btn-ghost btn-sm" onClick={() => void failedQuery.refetch()}>{t('pages.taskDetail.retry')}</button>
            </div>
          ) : catalog.isPending || (selectedAllowed && detail.isPending) ? (
            <div className="new-task-empty-state" role="status">{t('common.loading')}</div>
          ) : unavailable || taskTypes.length === 0 ? (
            <div className="new-task-empty-state" role="status">{creationCopy[lang].unavailable}</div>
          ) : createdId ? (
            <div className="new-task-empty-state" role="status">
              <h1>{creationCopy[lang].created}</h1>
              <code>{createdId}</code>
              {selectedTT && <button className="btn btn-ghost" onClick={() => pickTaskType(selectedTT)}>{t('nav.newTask')}</button>}
            </div>
          ) : !selectedTT ? (
            <div className="new-task-empty-state">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" width="48" height="48" style={{ opacity: 0.3 }}>
                <path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"/>
                <rect x="9" y="3" width="6" height="4" rx="1"/>
                <line x1="9" y1="12" x2="15" y2="12"/><line x1="9" y1="16" x2="12" y2="16"/>
              </svg>
              <h1>{t('pages.newTask.selectPrompt')}</h1>
              <p>{t('pages.newTask.selectPromptHint')}</p>
            </div>
          ) : supportsBulkHours ? (
            <SpecialHours key={selectedTT.id} taskTypeId={selectedTT.id} />
          ) : (
            <div className="new-task-workspace">
              <div className="new-task-form-column">
              <div style={{ marginBottom: 28 }}>
                <h1 style={{ fontSize: '1.35rem', fontWeight: 700, marginBottom: 4 }}>{selectedTT.name}</h1>
                {(hoursHandler==='schedule_update_permanent' || hoursHandler==='schedule_update_dates') && <>
                  <HoursGuides key={selectedTT.id} taskTypeId={selectedTT.id}/>
                  <HoursReviewFiles key={'files-'+selectedTT.id} taskTypeId={selectedTT.id} revision={latestFileValidation}/>
                </>}
                {selectedTT.description && (
                  <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>{selectedTT.description}</p>
                )}
                {selectedTT.stepDefinitions?.some(exportsStoreHours) && (
                  <p className="form-hint" style={{ marginTop: 8 }}>{t('pages.newTask.storeHoursExport')}</p>
                )}
                <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                  {selectedTT.section && (
                    <span style={{ fontSize: '0.72rem', fontWeight: 600, padding: '2px 8px', borderRadius: 999, background: 'var(--surface-2)', border: '1px solid var(--border)', color: 'var(--text-secondary)' }}>
                      {selectedTT.section.name}
                    </span>
                  )}
                  {selectedTT.schedulable && (
                    <span style={{ fontSize: '0.72rem', fontWeight: 700, padding: '2px 8px', borderRadius: 999, background: 'var(--blue-bg)', color: 'var(--blue)' }}>
                      {t('pages.newTask.schedulable')}
                    </span>
                  )}
                  <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                    {(selectedTT.stepDefinitions?.length ?? 0)} {t('common.steps')}
                  </span>
                </div>
              </div>

              {err && <div className="error-banner" style={{ marginBottom: 20 }}>{err}</div>}

              {selectedTT.deliveryMinutes && <div className="card" style={{ marginBottom: 20, padding: '16px 20px' }}>
                <p className="form-hint">
                  {t('taskTiming.title')}: {t('taskTiming.hoursSummary', { hours: String(selectedTT.deliveryMinutes / 60) })}.
                </p>
              </div>}

              {selectedTT.schedulable && (
                <div className="card" style={{ marginBottom: 20, padding: '16px 20px' }}>
                  <div style={{ fontSize: '0.8rem', fontWeight: 700, marginBottom: 4, color: 'var(--text-secondary)' }}>{t('pages.newTask.scheduleSection')}</div>
                  <p className="form-hint" style={{ marginBottom: 12 }}>{t('pages.newTask.scheduleHint')}</p>
                  <div className="form-group" style={{ marginBottom: 8 }}>
                    <label className="form-label">{t('pages.newTask.startDateTime')}</label>
                    <input className="form-input" type="datetime-local" value={scheduledStart} min={schedMin} max={schedMax}
                      onChange={e => setScheduledStart(e.target.value)} style={{ maxWidth: 280 }} />
                  </div>
                  {scheduledStart && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.78rem', color: 'var(--text-muted)', background: 'var(--surface-2)', borderRadius: 6, padding: '6px 10px' }}>
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="13" height="13" style={{ flexShrink: 0 }}>
                        <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
                      </svg>
                      {t('pages.newTask.windowNote').replace('{hours}', String(WINDOW_HOURS))}
                    </div>
                  )}
                </div>
              )}

              {((selectedTT?.templates?.length ?? 0) > 0 || isCommercialMenuUpload) && (
                <div className="card" style={{ marginBottom: 20, padding: '16px 20px' }}>
                  <div style={{ fontSize: '0.8rem', fontWeight: 700, marginBottom: 12, color: 'var(--text-secondary)' }}>{t('pages.newTask.templatesSection')}</div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {isCommercialMenuUpload && (
                      <button type="button" onClick={downloadCommercialTemplate} disabled={!anySelectedBrand || downloadingCommercialTemplate}
                        style={{ display:'flex', width:'100%', alignItems:'center', gap:10, padding:'8px 12px', borderRadius:8, background:'var(--surface-2)', border:'1px solid var(--border)', color:'var(--text-primary)', cursor:anySelectedBrand ? 'pointer' : 'not-allowed', textAlign:'left', opacity: anySelectedBrand ? 1 : 0.6 }}>
                        <span style={{ fontSize:'0.72rem', fontWeight:700, padding:'1px 6px', borderRadius:4, background:'var(--orange-muted)', color:'var(--orange-dark)' }}>XLSX</span>
                        <span style={{ fontWeight:500, fontSize:'0.84rem' }}>
                          {downloadingCommercialTemplate ? 'Generating template…' : 'Download brand menu template'}
                        </span>
                        <span style={{ marginLeft: 'auto', fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                          {anySelectedBrand ? 'Uses the configured categories' : 'Select a brand first'}
                        </span>
                      </button>
                    )}
                    {selectedTT!.templates!.map(tp => (
                      <button key={tp.id} type="button" onClick={() => downloadTaskTemplate(tp).catch(() => setErr('No se pudo descargar la plantilla.'))}
                        style={{ display:'flex', width:'100%', alignItems:'center', gap:10, padding:'8px 12px', borderRadius:8, background:'var(--surface-2)', border:'1px solid var(--border)', color:'var(--text-primary)', cursor:'pointer', textAlign:'left' }}>
                        <span style={{ fontSize:'0.72rem', fontWeight:700, padding:'1px 6px', borderRadius:4, background:'var(--orange-muted)', color:'var(--orange-dark)', textTransform:'uppercase', flexShrink:0 }}>{tp.tipo}</span>
                        <span style={{ fontWeight:500, fontSize:'0.84rem' }}>{tp.name}</span>
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="13" height="13" style={{ marginLeft:'auto', flexShrink:0, opacity:0.4 }}>
                          <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>
                        </svg>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {fields.length > 0 && (
                <div className="card" style={{ marginBottom: 20, padding: '16px 20px' }}>
                  <div style={{ fontSize: '0.8rem', fontWeight: 700, marginBottom: 16, color: 'var(--text-secondary)' }}>{t('pages.newTask.taskDetailsSection')}</div>
                  {fields.map(f => renderField(f))}
                  {isCommercialMenuUpload && anySelectedBrand && (
                    <div className="form-group" style={{ marginTop: 16 }}>
                      <label className="form-label">{t('pages.newTask.targetStores')} <span style={{ color: 'var(--red)' }}>*</span></label>
                      <CommercialStorePicker
                        key={anySelectedBrand}
                        brandId={anySelectedBrand}
                        scope={storeScope}
                        value={targetShopIds}
                        onChange={setTargetShopIds}
                      />
                    </div>
                  )}
                </div>
              )}

              {fields.length === 0 && !selectedTT.schedulable && (
                <div className="card" style={{ marginBottom: 20, padding: '20px', textAlign: 'center' }}>
                  <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>{t('pages.newTask.noFormFields')}</p>
                </div>
              )}

              {(selectedTT.stepDefinitions?.length ?? 0) > 0 && (
                <div style={{ marginBottom: 24 }}>
                  <div style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 10 }}>
                    {t('pages.newTask.stepsPreviewHeader')}
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {[...(selectedTT.stepDefinitions ?? [])].sort((a, b) => a.order - b.order).map((s, i) => (
                      <div key={s.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', borderRadius: 8, background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
                        <div style={{ width: 22, height: 22, borderRadius: '50%', background: 'var(--orange-muted)', color: 'var(--orange-dark)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.7rem', fontWeight: 700, flexShrink: 0 }}>
                          {i + 1}
                        </div>
                        <div style={{ flex: 1 }}>
                          <span style={{ fontWeight: 500, fontSize: '0.84rem' }}>{s.name}</span>
                          <span style={{ marginLeft: 8, fontSize: '0.7rem', color: 'var(--text-muted)' }}>
                            {s.executionType.replace(/_/g, ' ')}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                <button className="btn btn-ghost" onClick={() => nav(canViewTasks ? '/tasks' : '/')}>{t('pages.newTask.cancelBtn')}</button>
                <button
                  className="btn btn-primary"
                  style={{ minWidth: 140 }}
                  onClick={submit}
                  disabled={!canSubmit}
                  title={missingRequired || targetStoresMissing ? t('pages.newTask.missingRequiredTitle') : hasUrlErrors ? t('pages.newTask.fixUrlErrors') : ''}
                >
                  {saving ? t('pages.newTask.creating') : t('pages.newTask.createTaskBtn')}
                </button>
              </div>
              </div>
              <ValidationAssistant
                key={selectedTT.id}
                taskTypeId={selectedTT.id}
                readiness={{
                  missingRequired: missingRequiredLabels,
                  hasUrlErrors,
                  fileFields: fileFields.length,
                  validFiles,
                }}
                latestValidation={latestFileValidation}
              />
            </div>
          )}
        </main>
      </div>
    </>
  );
}
