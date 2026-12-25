import React, { useCallback, useEffect, useState } from 'react';
import { Loader2, Pause, Play, RotateCcw, StepForward, Shield } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import type { AdminOverview, User } from '../types';

interface AdminViewProps {
  user: User | null;
  token: string | null;
  onAdminClaimed: (token: string, user: User) => void;
  onOpenAuth: () => void;
}

export const AdminView: React.FC<AdminViewProps> = ({
  user,
  token,
  onAdminClaimed,
  onOpenAuth,
}) => {
  const [adminMeta, setAdminMeta] = useState<{ hasAdmin: boolean; envConfigured: boolean } | null>(null);
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);


  useEffect(() => {
    api.adminStatus().then(setAdminMeta).catch(() => {});
  }, [user]);

  const loadOverview = useCallback(async () => {
    if (!token || user?.role !== 'admin') return;
    setLoading(true);
    setError(null);
    try {
      const data = await api.getAdminOverview('demo', token);
      setOverview(data);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load admin dashboard.');
    } finally {
      setLoading(false);
    }
  }, [token, user?.role]);

  useEffect(() => {
    loadOverview();
    if (!token || user?.role !== 'admin') return;
    const interval = window.setInterval(loadOverview, 4000);
    return () => window.clearInterval(interval);
  }, [loadOverview, token, user?.role]);

  const handleAction = async (action: 'start' | 'pause' | 'resume' | 'step' | 'reset_cycle') => {
    if (!token) return;
    setActionBusy(action);
    setError(null);
    try {
      await api.simulate('demo', token, action);
      await loadOverview();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Action failed.');
    } finally {
      setActionBusy(null);
    }
  };

  // First-run one-time admin bootstrap form when no admin exists yet
  if (adminMeta && !adminMeta.hasAdmin && !adminMeta.envConfigured) {
    return (
      <section className="mx-auto max-w-lg rounded-2xl border border-[#1F2E47] bg-[#0E1626] p-6 sm:p-8">
        <div className="flex items-center gap-3 text-[#00E676]">
          <Shield className="h-5 w-5" aria-hidden="true" />
          <h1 className="font-display text-3xl font-bold text-[#F8FAFC]">First-run admin setup</h1>
        </div>
        <p className="mt-2 text-sm leading-relaxed text-[#94A3B8]">
          No administrator account exists yet. Set ADMIN_EMAIL and ADMIN_PASSWORD on the server and restart it.
        </p>
      </section>
    );
  }

  if (!user || user.role !== 'admin') {
    return (
      <section className="rounded-2xl border border-[#1F2E47] bg-[#0E1626] p-8 text-center">
        <Shield className="mx-auto h-8 w-8 text-[#64748B]" aria-hidden="true" />
        <h1 className="mt-4 font-display text-3xl font-bold text-[#F8FAFC]">
          Admin access required
        </h1>
        <p className="mx-auto mt-2 max-w-md text-sm text-[#94A3B8]">
          Simulator controls and operational metrics are restricted to authenticated administrators.
        </p>
        {!user && (
          <button
            type="button"
            onClick={onOpenAuth}
            className="mt-6 inline-flex min-h-[44px] items-center justify-center rounded-lg bg-[#00E676] px-6 text-sm font-semibold text-[#070D19] hover:bg-[#00C853] cursor-pointer"
          >
            Sign in
          </button>
        )}
      </section>
    );
  }

  const sim = overview?.simulator;
  const simActive = sim?.running && !sim?.paused;

  return (
    <div className="space-y-6 pb-8">
      <section className="rounded-2xl border border-[#1F2E47] bg-[#0E1626] p-5 sm:p-7">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#1F2E47] pb-4">
          <div>
            <h1 className="font-display text-3xl font-bold text-[#F8FAFC]">Admin dashboard</h1>
            <p className="mt-1 text-sm text-[#94A3B8]">
              Control the always-live demo simulator and monitor active WebSocket clients.
            </p>
          </div>
          <div className="flex items-center gap-2 text-sm">
            <span
              className={`inline-block h-2 w-2 rounded-full ${
                simActive ? 'bg-[#00E676] animate-pulse' : 'bg-amber-400'
              }`}
              aria-hidden="true"
            />
            <span className="font-medium text-[#F8FAFC]">
              {simActive ? 'Simulator running' : 'Simulator paused'}
            </span>
          </div>
        </div>

        {error && (
          <div role="alert" className="mt-4 rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-2.5 text-sm text-red-200">
            {error}
          </div>
        )}

        <div className="mt-5 flex flex-wrap gap-3">
          {!sim?.running ? (
            <button
              type="button"
              disabled={actionBusy !== null}
              onClick={() => handleAction('start')}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-[#00E676] px-4 text-sm font-semibold text-[#070D19] hover:bg-[#00C853] disabled:opacity-50 cursor-pointer"
            >
              <Play className="h-4 w-4" aria-hidden="true" />
              <span>Start simulator</span>
            </button>
          ) : sim.paused ? (
            <button
              type="button"
              disabled={actionBusy !== null}
              onClick={() => handleAction('resume')}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-[#00E676] px-4 text-sm font-semibold text-[#070D19] hover:bg-[#00C853] disabled:opacity-50 cursor-pointer"
            >
              <Play className="h-4 w-4" aria-hidden="true" />
              <span>Resume simulator</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={actionBusy !== null}
              onClick={() => handleAction('pause')}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-amber-500/50 bg-amber-500/15 px-4 text-sm font-medium text-amber-200 hover:bg-amber-500/25 disabled:opacity-50 cursor-pointer"
            >
              <Pause className="h-4 w-4" aria-hidden="true" />
              <span>Pause simulator</span>
            </button>
          )}

          <button
            type="button"
            disabled={actionBusy !== null}
            onClick={() => handleAction('step')}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-[#1F2E47] bg-[#070D19] px-4 text-sm font-medium text-[#F8FAFC] hover:border-[#00E676]/60 hover:text-[#00E676] disabled:opacity-50 cursor-pointer"
          >
            {actionBusy === 'step' ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <StepForward className="h-4 w-4" aria-hidden="true" />
            )}
            <span>Simulate next ball</span>
          </button>

          <button
            type="button"
            disabled={actionBusy !== null}
            onClick={() => handleAction('reset_cycle')}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-[#1F2E47] bg-[#070D19] px-4 text-sm font-medium text-[#CBD5E1] hover:border-[#2D4163] hover:text-[#F8FAFC] disabled:opacity-50 cursor-pointer"
          >
            <RotateCcw className="h-4 w-4" aria-hidden="true" />
            <span>Start new cycle</span>
          </button>
        </div>

        {/* Metrics grid */}
        <div className="mt-6 grid grid-cols-2 gap-6 border-t border-[#1F2E47] pt-6 sm:grid-cols-4">
          <div>
            <p className="text-xs text-[#94A3B8]">Connected clients</p>
            <p className="mt-1 font-display text-3xl font-bold tabular-nums text-[#00E676]">
              {overview ? overview.connected_clients : '—'}
            </p>
          </div>
          <div>
            <p className="text-xs text-[#94A3B8]">Live score</p>
            <p className="mt-1 font-display text-3xl font-bold tabular-nums text-[#F8FAFC]">
              {overview ? `${overview.match.score} (${overview.match.overs})` : '—'}
            </p>
          </div>
          <div>
            <p className="text-xs text-[#94A3B8]">Persisted balls</p>
            <p className="mt-1 font-display text-3xl font-bold tabular-nums text-[#F8FAFC]">
              {overview ? overview.counts.balls : '—'}
            </p>
          </div>
          <div>
            <p className="text-xs text-[#94A3B8]">Registered users</p>
            <p className="mt-1 font-display text-3xl font-bold tabular-nums text-[#F8FAFC]">
              {overview ? overview.counts.users : '—'}
            </p>
          </div>
        </div>

        {loading && !overview && (
          <div className="mt-6 flex items-center gap-2 text-sm text-[#94A3B8]">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            <span>Loading admin telemetry...</span>
          </div>
        )}
      </section>

      {overview && (
        <section className="rounded-2xl border border-[#1F2E47] bg-[#0E1626] p-5 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-[#F8FAFC]">Recent match events</h2>
            <span className="text-xs text-[#94A3B8]">
              Blocked chat messages: {overview.counts.blocked_messages} · Predictions:{' '}
              {overview.counts.predictions}
            </span>
          </div>
          <div className="mt-4 divide-y divide-[#1F2E47]/60">
            {overview.events.map((ev) => (
              <div key={ev.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs">
                <span className="font-mono-tabular font-medium text-[#00E676]">
                  {ev.event_type}
                </span>
                <span className="text-[#CBD5E1] truncate max-w-md">
                  {JSON.stringify(ev.event_data)}
                </span>
                <span className="font-mono-tabular text-[#64748B]">
                  {new Date(ev.created_at).toLocaleTimeString()}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
};
