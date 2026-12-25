import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Cloud,
  Database,
  ExternalLink,
  FileCode2,
  Folder,
  Info,
  Loader2,
  RefreshCw,
  Search,
} from 'lucide-react';
import { api } from '../lib/api';
import type {
  ClimateDatasetResponse,
  ClimateObject,
  ClimateObjectsResponse,
  ClimateStatusResponse,
} from '../types';

function isSafeHttpsUrl(raw: string | null | undefined): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, exp);
  return `${value >= 100 || exp === 0 ? value.toFixed(0) : value.toFixed(2)} ${units[exp]}`;
}

function formatDate(iso: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function formatCoverage(obj: ClimateObject): string {
  const meta = obj.parsed_metadata;
  if (!meta) return '—';
  return `${meta.time_coverage_start} to ${meta.time_coverage_end}`;
}

const STATUS_META: Record<
  ClimateStatusResponse['status'],
  { label: string; badgeClass: string; iconColor: string }
> = {
  connected: {
    label: 'Connected to Amazon S3',
    badgeClass: 'border-[#00E676]/40 bg-[#00E676]/10 text-[#00E676]',
    iconColor: 'text-[#00E676]',
  },
  access_denied: {
    label: 'Access denied by S3',
    badgeClass: 'border-amber-500/40 bg-amber-500/10 text-amber-300',
    iconColor: 'text-amber-300',
  },
  timeout: {
    label: 'S3 request timed out',
    badgeClass: 'border-amber-500/40 bg-amber-500/10 text-amber-300',
    iconColor: 'text-amber-300',
  },
  unavailable: {
    label: 'S3 temporarily unavailable',
    badgeClass: 'border-red-500/40 bg-red-500/10 text-red-300',
    iconColor: 'text-red-300',
  },
};

export const ClimateInsightsView: React.FC = () => {
  const [statusData, setStatusData] = useState<ClimateStatusResponse | null>(null);
  const [datasetData, setDatasetData] = useState<ClimateDatasetResponse | null>(null);
  const [objectsData, setObjectsData] = useState<ClimateObjectsResponse | null>(null);

  const [selectedPrefix, setSelectedPrefix] = useState<string>('');
  const [limit, setLimit] = useState<number>(25);
  const [continuationToken, setContinuationToken] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState<string>('');

  const [loadingOverview, setLoadingOverview] = useState<boolean>(true);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [loadingObjects, setLoadingObjects] = useState<boolean>(true);
  const [objectsError, setObjectsError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState<boolean>(false);

  const loadOverview = useCallback(async (refresh = false) => {
    setLoadingOverview(true);
    setOverviewError(null);
    try {
      const [status, dataset] = await Promise.all([
        api.getClimateStatus(refresh),
        api.getClimateDataset(refresh),
      ]);
      setStatusData(status);
      setDatasetData(dataset);
    } catch (err) {
      setOverviewError(
        err instanceof Error ? err.message : 'Unable to reach Climate Insights API.'
      );
    } finally {
      setLoadingOverview(false);
    }
  }, []);

  const loadObjects = useCallback(
    async (opts: {
      prefix: string;
      limit: number;
      continuationToken?: string | null;
      refresh?: boolean;
      append?: boolean;
    }) => {
      setLoadingObjects(true);
      setObjectsError(null);
      try {
        const res = await api.getClimateObjects({
          prefix: opts.prefix,
          limit: opts.limit,
          continuationToken: opts.continuationToken ?? null,
          refresh: opts.refresh,
        });
        setObjectsData((prev) => {
          if (opts.append && prev && prev.prefix === res.prefix) {
            const seen = new Set(prev.objects.map((o) => o.key));
            const merged = [...prev.objects, ...res.objects.filter((o) => !seen.has(o.key))];
            return { ...res, objects: merged };
          }
          return res;
        });
        setContinuationToken(res.next_continuation_token);
      } catch (err) {
        if (!opts.append) {
          setObjectsData(null);
          setContinuationToken(null);
        }
        setObjectsError(
          err instanceof Error
            ? err.message
            : 'Unable to list objects from the public Amazon S3 bucket.'
        );
      } finally {
        setLoadingObjects(false);
      }
    },
    []
  );

  useEffect(() => {
    void loadOverview(false);
  }, [loadOverview]);

  useEffect(() => {
    void loadObjects({ prefix: selectedPrefix, limit, continuationToken: null, refresh: false });
  }, [selectedPrefix, limit, loadObjects]);

  const handleRefreshAll = async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        loadOverview(true),
        loadObjects({ prefix: selectedPrefix, limit, continuationToken: null, refresh: true }),
      ]);
    } finally {
      setRefreshing(false);
    }
  };

  const handleSelectPrefix = (prefix: string) => {
    setSearchTerm('');
    setContinuationToken(null);
    setSelectedPrefix(prefix);
  };

  const handleLoadMore = () => {
    if (!continuationToken || loadingObjects) return;
    void loadObjects({
      prefix: selectedPrefix,
      limit,
      continuationToken,
      refresh: false,
      append: true,
    });
  };

  const prefixes = useMemo(() => {
    const fromDataset = datasetData?.top_level_prefixes ?? [];
    const fromStatus = statusData?.top_level_prefixes ?? [];
    return fromDataset.length > 0 ? fromDataset : fromStatus;
  }, [datasetData, statusData]);

  const visibleObjects = useMemo(() => {
    const all = objectsData?.objects ?? [];
    const q = searchTerm.trim().toLowerCase();
    if (!q) return all;
    return all.filter((obj) => {
      const hay = [
        obj.key,
        obj.filename,
        obj.format,
        obj.storage_class ?? '',
        obj.parsed_metadata?.variable ?? '',
        obj.parsed_metadata?.domain ?? '',
        obj.parsed_metadata?.frequency ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [objectsData, searchTerm]);

  const statusMeta = statusData ? STATUS_META[statusData.status] : null;
  const dataset = datasetData?.dataset;

  return (
    <div className="space-y-6 pb-8">
      {/* Header & Scientific Integrity Note */}
      <section className="rounded-2xl border border-[#1F2E47] bg-[#0E1626] p-5 sm:p-7">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#1F2E47] pb-5">
          <div className="max-w-3xl">
            <div className="flex items-center gap-2 text-xs font-medium text-[#00E676]">
              <Cloud className="h-4 w-4" aria-hidden="true" />
              <span>Powered by Amazon S3 · Anonymous Public Access</span>
            </div>
            <h1 className="mt-2 font-display text-3xl font-bold text-[#F8FAFC]">
              Krikbuzz Climate Insights
            </h1>
            <p className="mt-1.5 text-sm text-[#94A3B8]">
              Explore historical climate information from the CAFE60 reanalysis dataset, publicly
              hosted on Amazon S3.
            </p>
          </div>
          <button
            type="button"
            onClick={handleRefreshAll}
            disabled={refreshing || loadingOverview || loadingObjects}
            className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-[#1F2E47] bg-[#142038] px-4 py-2 text-xs font-medium text-[#F8FAFC] transition hover:border-[#00E676]/50 disabled:opacity-60 cursor-pointer"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>Refresh S3</span>
          </button>
        </div>

        {/* Scientific Integrity Notice */}
        <div className="mt-4 flex items-start gap-3 rounded-xl border border-amber-500/30 bg-amber-500/8 p-3.5 text-xs leading-relaxed text-amber-100">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" aria-hidden="true" />
          <p>
            <strong className="font-semibold text-amber-200">Historical climate dataset:</strong>{' '}
            CAFE60 is a global historical climate reanalysis archive—not a live weather API. It is
            provided for historical climate exploration and does not represent current weather or
            match-day conditions at any cricket venue.
          </p>
        </div>

        {/* Integration Status Bar */}
        <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-xl border border-[#1F2E47] bg-[#070D19]/70 p-3.5">
            <p className="text-[11px] font-medium uppercase tracking-wide text-[#64748B]">
              Amazon S3 Status
            </p>
            <div className="mt-2">
              {loadingOverview && !statusData ? (
                <span className="inline-flex items-center gap-1.5 text-xs text-[#94A3B8]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  Checking connection…
                </span>
              ) : overviewError ? (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-red-300">
                  <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" />
                  Status check failed
                </span>
              ) : statusMeta && statusData ? (
                <span
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium ${statusMeta.badgeClass}`}
                >
                  {statusData.connected ? (
                    <CheckCircle2 className={`h-3.5 w-3.5 ${statusMeta.iconColor}`} aria-hidden="true" />
                  ) : (
                    <AlertCircle className={`h-3.5 w-3.5 ${statusMeta.iconColor}`} aria-hidden="true" />
                  )}
                  {statusMeta.label}
                </span>
              ) : (
                <span className="text-xs text-[#94A3B8]">Unknown</span>
              )}
            </div>
          </div>

          <div className="rounded-xl border border-[#1F2E47] bg-[#070D19]/70 p-3.5">
            <p className="text-[11px] font-medium uppercase tracking-wide text-[#64748B]">
              AWS Region &amp; Access
            </p>
            <p className="mt-1.5 font-mono-tabular text-sm font-medium text-[#F8FAFC]">
              {statusData?.region ?? dataset?.region ?? 'ap-southeast-2'}
            </p>
            <p className="mt-0.5 text-xs text-[#94A3B8]">
              {statusData?.list_objects_permitted
                ? 'ListObjectsV2 permitted (no keys)'
                : statusData
                  ? 'Listing unavailable'
                  : 'Anonymous public HTTPS'}
            </p>
          </div>

          <div className="rounded-xl border border-[#1F2E47] bg-[#070D19]/70 p-3.5">
            <p className="text-[11px] font-medium uppercase tracking-wide text-[#64748B]">
              Last Check Latency
            </p>
            <p className="mt-1.5 font-mono-tabular text-sm font-medium text-[#F8FAFC]">
              {statusData ? `${statusData.latency_ms} ms` : '—'}
            </p>
            <p className="mt-0.5 text-xs text-[#94A3B8]">
              {statusData
                ? `${statusData.cached ? 'Cached response' : 'Live S3 response'}${
                    statusData.http_status ? ` · HTTP ${statusData.http_status}` : ''
                  }`
                : 'Awaiting check'}
            </p>
          </div>

          <div className="rounded-xl border border-[#1F2E47] bg-[#070D19]/70 p-3.5">
            <p className="text-[11px] font-medium uppercase tracking-wide text-[#64748B]">
              Discovered Domains
            </p>
            <p className="mt-1.5 font-mono-tabular text-sm font-medium text-[#F8FAFC]">
              {prefixes.length > 0 ? `${prefixes.length} S3 prefixes` : '—'}
            </p>
            <p className="mt-0.5 truncate text-xs text-[#94A3B8]" title={statusData?.request_id ?? ''}>
              {statusData?.request_id ? `Req: ${statusData.request_id}` : 'No credentials used'}
            </p>
          </div>
        </div>

        {statusData?.error && !statusData.connected && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-500/30 bg-red-500/10 p-3.5 text-xs text-red-200">
            <span>{statusData.error}</span>
            <button
              type="button"
              onClick={() => void loadOverview(true)}
              className="rounded-md border border-red-400/40 bg-red-500/15 px-3 py-1.5 font-medium text-red-100 hover:bg-red-500/25 cursor-pointer"
            >
              Retry check
            </button>
          </div>
        )}
      </section>

      {/* Dataset Overview & Attribution */}
      <section className="rounded-2xl border border-[#1F2E47] bg-[#0E1626] p-5 sm:p-7">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1F2E47] pb-4">
          <div className="flex items-center gap-2.5">
            <Database className="h-5 w-5 text-[#00E676]" aria-hidden="true" />
            <h2 className="font-display text-xl font-semibold text-[#F8FAFC]">Dataset overview</h2>
          </div>
          {dataset && (
            <div className="flex flex-wrap items-center gap-4 text-xs">
              {isSafeHttpsUrl(dataset.official_dataset_url) && (
                <a
                  href={dataset.official_dataset_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[#00E676] hover:underline"
                >
                  AWS Open Data Registry
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </a>
              )}
              {isSafeHttpsUrl(dataset.documentation_url) && (
                <a
                  href={dataset.documentation_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[#CBD5E1] hover:text-[#F8FAFC] hover:underline"
                >
                  CSIRO documentation
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </a>
              )}
            </div>
          )}
        </div>

        <dl className="mt-4 grid gap-x-6 gap-y-4 text-sm sm:grid-cols-2 lg:grid-cols-3">
          <div>
            <dt className="text-xs text-[#64748B]">Dataset name</dt>
            <dd className="mt-1 font-medium text-[#F8FAFC]">
              {dataset?.name ?? 'CAFE60 Reanalysis'}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-[#64748B]">Managing organization</dt>
            <dd className="mt-1 text-[#CBD5E1]">
              {dataset?.organization ?? 'CSIRO (Commonwealth Scientific and Industrial Research Organisation)'}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-[#64748B]">Published coverage</dt>
            <dd className="mt-1 text-[#CBD5E1]">
              {dataset?.published_coverage ?? '1960 to present (published dataset description)'}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-[#64748B]">Approximate update frequency</dt>
            <dd className="mt-1 text-[#CBD5E1]">
              {dataset?.update_frequency ?? 'Approximately six-monthly'}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-[#64748B]">S3 bucket &amp; region</dt>
            <dd className="mt-1 break-all font-mono-tabular text-xs text-[#CBD5E1]">
              {dataset?.bucket ?? 'cafe60-reanalysis-dataset-aws-open-data'} ({dataset?.region ?? 'ap-southeast-2'})
            </dd>
          </div>
          <div>
            <dt className="text-xs text-[#64748B]">Dataset licence</dt>
            <dd className="mt-1 text-[#CBD5E1]">
              {dataset && isSafeHttpsUrl(dataset.license_url) ? (
                <a
                  href={dataset.license_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[#CBD5E1] underline decoration-[#475569] underline-offset-2 hover:text-[#F8FAFC]"
                >
                  {dataset.license}
                </a>
              ) : (
                'Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0)'
              )}
            </dd>
          </div>
        </dl>

        {datasetData?.ownership_note && (
          <p className="mt-5 border-t border-[#1F2E47] pt-3.5 text-xs text-[#94A3B8]">
            {datasetData.ownership_note}
          </p>
        )}
      </section>

      {/* S3 Data Explorer */}
      <section className="rounded-2xl border border-[#1F2E47] bg-[#0E1626] p-5 sm:p-7">
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#1F2E47] pb-4">
          <div>
            <h2 className="font-display text-xl font-semibold text-[#F8FAFC]">S3 object explorer</h2>
            <p className="mt-1 text-xs text-[#94A3B8]">
              Live catalog metadata retrieved via anonymous{' '}
              <code className="rounded bg-[#070D19] px-1.5 py-0.5 text-[#CBD5E1]">
                ListObjectsV2
              </code>
              . Binary NetCDF (<code className="text-[#CBD5E1]">.nc</code>) files are not downloaded
              by the server.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <label className="relative flex items-center">
              <Search
                className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-[#64748B]"
                aria-hidden="true"
              />
              <input
                type="search"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Filter loaded keys…"
                aria-label="Filter loaded S3 objects"
                className="min-h-[36px] w-44 rounded-lg border border-[#1F2E47] bg-[#070D19] pl-8 pr-3 text-xs text-[#F8FAFC] placeholder-[#64748B] focus:border-[#00E676] focus:outline-none sm:w-52"
              />
            </label>
            <label className="flex items-center gap-1.5 text-xs text-[#94A3B8]">
              <span>Limit</span>
              <select
                value={limit}
                onChange={(e) => setLimit(Number(e.target.value))}
                aria-label="Objects per page"
                className="min-h-[36px] rounded-lg border border-[#1F2E47] bg-[#070D19] px-2.5 text-xs text-[#F8FAFC] focus:border-[#00E676] focus:outline-none cursor-pointer"
              >
                <option value={10}>10</option>
                <option value={25}>25</option>
                <option value={50}>50</option>
                <option value={100}>100</option>
              </select>
            </label>
          </div>
        </div>

        {/* Real Top-Level S3 Prefixes */}
        {prefixes.length > 0 && (
          <div className="mt-4 flex flex-wrap items-center gap-2" role="group" aria-label="S3 dataset prefixes">
            <button
              type="button"
              onClick={() => handleSelectPrefix('')}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
                selectedPrefix === ''
                  ? 'border-[#00E676] bg-[#00E676]/15 text-[#00E676]'
                  : 'border-[#1F2E47] bg-[#070D19] text-[#CBD5E1] hover:border-[#334155]'
              }`}
            >
              All prefixes
            </button>
            {prefixes.map((prefix) => {
              const active = selectedPrefix === prefix;
              return (
                <button
                  key={prefix}
                  type="button"
                  onClick={() => handleSelectPrefix(prefix)}
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
                    active
                      ? 'border-[#00E676] bg-[#00E676]/15 text-[#00E676]'
                      : 'border-[#1F2E47] bg-[#070D19] text-[#CBD5E1] hover:border-[#334155]'
                  }`}
                >
                  <Folder className="h-3.5 w-3.5 opacity-80" aria-hidden="true" />
                  <span>{prefix}</span>
                </button>
              );
            })}
          </div>
        )}

        {/* Loading / Error / Empty / Listing */}
        {loadingObjects && !objectsData ? (
          <div className="flex flex-col items-center justify-center py-14 text-center">
            <Loader2 className="h-6 w-6 animate-spin text-[#00E676]" aria-hidden="true" />
            <p className="mt-3 text-sm text-[#CBD5E1]">Querying Amazon S3 bucket listing…</p>
            <p className="mt-1 text-xs text-[#64748B]">
              {selectedPrefix ? `Prefix: ${selectedPrefix}` : 'Root bucket listing'}
            </p>
          </div>
        ) : objectsError ? (
          <div className="py-12 text-center">
            <AlertCircle className="mx-auto h-8 w-8 text-red-400" aria-hidden="true" />
            <p className="mt-3 text-sm font-medium text-[#F8FAFC]">Unable to load S3 objects</p>
            <p className="mx-auto mt-1 max-w-md text-xs text-[#94A3B8]">{objectsError}</p>
            <button
              type="button"
              onClick={() =>
                void loadObjects({
                  prefix: selectedPrefix,
                  limit,
                  continuationToken: null,
                  refresh: true,
                })
              }
              className="mt-5 inline-flex min-h-[38px] items-center gap-2 rounded-lg bg-[#00E676] px-4 py-2 text-xs font-semibold text-[#070D19] transition hover:bg-[#00C853] cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Retry S3 request
            </button>
          </div>
        ) : visibleObjects.length === 0 ? (
          <div className="py-12 text-center">
            <FileCode2 className="mx-auto h-8 w-8 text-[#64748B]" aria-hidden="true" />
            <p className="mt-3 text-sm text-[#CBD5E1]">
              {searchTerm
                ? 'No loaded objects match your filter.'
                : 'No objects returned for this prefix.'}
            </p>
            {searchTerm && (
              <button
                type="button"
                onClick={() => setSearchTerm('')}
                className="mt-4 rounded-lg border border-[#1F2E47] bg-[#070D19] px-3.5 py-1.5 text-xs font-medium text-[#CBD5E1] hover:border-[#00E676]/50 cursor-pointer"
              >
                Clear filter
              </button>
            )}
          </div>
        ) : (
          <>
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-xs text-[#94A3B8]">
              <span>
                Showing <span className="font-mono-tabular text-[#F8FAFC]">{visibleObjects.length}</span>
                {objectsData && objectsData.objects.length !== visibleObjects.length
                  ? ` of ${objectsData.objects.length} loaded`
                  : ''}{' '}
                object{visibleObjects.length === 1 ? '' : 's'}
                {selectedPrefix ? ` under ${selectedPrefix}` : ''}
                {objectsData?.is_truncated ? ' (more available in S3)' : ''}
              </span>
              {objectsData && (
                <span>
                  {objectsData.cached ? 'Served from cache' : `Live S3 (${objectsData.latency_ms} ms)`}
                </span>
              )}
            </div>

            {/* Desktop Table */}
            <div className="mt-3 hidden overflow-x-auto md:block">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[#1F2E47] text-[11px] font-medium uppercase tracking-wide text-[#64748B]">
                    <th className="py-2.5 pr-3">Object key</th>
                    <th className="px-2 py-2.5">Format</th>
                    <th className="px-2 py-2.5">Coverage (from filename)</th>
                    <th className="px-2 py-2.5 text-right">Size</th>
                    <th className="px-2 py-2.5">Last modified</th>
                    <th className="py-2.5 pl-2 text-right">Storage</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1F2E47]/60">
                  {visibleObjects.map((obj) => (
                    <tr key={obj.key} className="hover:bg-[#142038]/40">
                      <td className="py-3 pr-3">
                        <div className="flex flex-col">
                          {isSafeHttpsUrl(obj.download_url) ? (
                            <a
                              href={obj.download_url}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={`Direct S3 object URL (${formatBytes(obj.size)})`}
                              className="inline-flex items-center gap-1 break-all font-mono-tabular text-xs font-medium text-[#F8FAFC] hover:text-[#00E676]"
                            >
                              <span>{obj.key}</span>
                              <ExternalLink className="h-3 w-3 shrink-0 opacity-60" aria-hidden="true" />
                            </a>
                          ) : (
                            <span className="break-all font-mono-tabular text-xs text-[#F8FAFC]">
                              {obj.key}
                            </span>
                          )}
                          {obj.parsed_metadata && (
                            <span className="mt-0.5 text-[11px] text-[#64748B]">
                              Variable: {obj.parsed_metadata.variable} · Frequency:{' '}
                              {obj.parsed_metadata.frequency}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-2 py-3 text-[#CBD5E1] whitespace-nowrap">{obj.format}</td>
                      <td className="px-2 py-3 font-mono-tabular text-[#CBD5E1] whitespace-nowrap">
                        {formatCoverage(obj)}
                      </td>
                      <td
                        className="px-2 py-3 text-right font-mono-tabular text-[#F8FAFC] whitespace-nowrap"
                        title={`${obj.size.toLocaleString()} bytes`}
                      >
                        {formatBytes(obj.size)}
                      </td>
                      <td className="px-2 py-3 text-[#94A3B8] whitespace-nowrap">
                        {formatDate(obj.last_modified)}
                      </td>
                      <td className="py-3 pl-2 text-right text-[11px] text-[#64748B] whitespace-nowrap">
                        {obj.storage_class ?? '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Mobile Stacked Cards */}
            <div className="mt-3 space-y-2.5 md:hidden">
              {visibleObjects.map((obj) => (
                <div
                  key={obj.key}
                  className="rounded-xl border border-[#1F2E47] bg-[#070D19]/70 p-3.5 text-xs"
                >
                  {isSafeHttpsUrl(obj.download_url) ? (
                    <a
                      href={obj.download_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="break-all font-mono-tabular font-medium text-[#F8FAFC] hover:text-[#00E676]"
                    >
                      {obj.key}
                    </a>
                  ) : (
                    <p className="break-all font-mono-tabular font-medium text-[#F8FAFC]">{obj.key}</p>
                  )}
                  <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-[#94A3B8]">
                    <span>Format: {obj.format}</span>
                    <span className="text-right font-mono-tabular text-[#CBD5E1]">
                      {formatBytes(obj.size)}
                    </span>
                    <span>Modified: {formatDate(obj.last_modified)}</span>
                    <span className="text-right">{obj.storage_class ?? '—'}</span>
                    {obj.parsed_metadata && (
                      <span className="col-span-2 text-[#64748B]">
                        {obj.parsed_metadata.variable} · {obj.parsed_metadata.frequency} ·{' '}
                        {formatCoverage(obj)}
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>

            {/* Pagination */}
            {continuationToken && (
              <div className="mt-5 flex items-center justify-center">
                <button
                  type="button"
                  onClick={handleLoadMore}
                  disabled={loadingObjects}
                  className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-[#1F2E47] bg-[#142038] px-5 py-2 text-xs font-medium text-[#F8FAFC] transition hover:border-[#00E676]/50 disabled:opacity-60 cursor-pointer"
                >
                  {loadingObjects && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                  <span>Load next page from S3</span>
                </button>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
};
