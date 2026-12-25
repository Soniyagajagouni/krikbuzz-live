import React, { useCallback, useEffect, useState } from 'react';
import { Lock, CheckCircle2, Clock, Loader2 } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import type { MatchDetail, PredictionBucket, PredictionRecord, User } from '../types';

interface PredictionsViewProps {
  match: MatchDetail | null;
  token: string | null;
  user: User | null;
  refreshSignal: number;
  onOpenAuth: () => void;
}

const BUCKET_OPTIONS: Array<{ value: PredictionBucket; label: string; detail: string }> = [
  { value: '0-5', label: '0–5 runs', detail: 'Tight bowling or wickets' },
  { value: '6-10', label: '6–10 runs', detail: 'Balanced scoring over' },
  { value: '11+', label: '11+ runs', detail: 'Big hitting or extras' },
];

export const PredictionsView: React.FC<PredictionsViewProps> = ({
  match,
  token,
  user,
  refreshSignal,
  onOpenAuth,
}) => {
  const [predictions, setPredictions] = useState<PredictionRecord[]>([]);
  const [nextOpenOver, setNextOpenOver] = useState<number | null>(null);
  const [currentInnings, setCurrentInnings] = useState(1);
  const [ballsRemaining, setBallsRemaining] = useState(0);
  const [cycleNumber, setCycleNumber] = useState(1);
  const [selectedBucket, setSelectedBucket] = useState<PredictionBucket>('6-10');
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const matchId = match?.id ?? 'demo';

  const loadPredictions = useCallback(
    async (preserveError = false) => {
      if (!token) {
        setPredictions([]);
        setNextOpenOver(null);
        setError(null);
        setNotice(null);
        return;
      }
      setLoading(true);
      try {
        const data = await api.getPredictions(matchId, token);
        setPredictions(data.predictions);
        setNextOpenOver(data.next_open_over);
        setCurrentInnings(data.current_innings);
        setBallsRemaining(data.balls_remaining_in_over);
        setCycleNumber(data.cycle_number);
        if (!preserveError) {
          setError(null);
        }
      } catch (err) {
        setError(err instanceof ApiError ? err.message : 'Unable to load predictions.');
      } finally {
        setLoading(false);
      }
    },
    [token, matchId]
  );

  useEffect(() => {
    loadPredictions();
  }, [loadPredictions, refreshSignal, match?.legal_balls, match?.current_innings, match?.cycle_number, match?.status]);

  // Clear stale feedback messages when the active prediction window rolls over
  useEffect(() => {
    setError(null);
    setNotice(null);
  }, [cycleNumber, currentInnings, nextOpenOver]);

  const existingForOpenOver = nextOpenOver
    ? predictions.find(
        (p) =>
          p.cycle_number === cycleNumber &&
          p.innings === currentInnings &&
          p.over_number === nextOpenOver
      )
    : undefined;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token || !nextOpenOver || submitting) return;
    setError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      await api.submitPrediction(matchId, token, {
        innings: currentInnings,
        over: nextOpenOver,
        bucket: selectedBucket,
      });
      await loadPredictions();
      setNotice(`Prediction locked: ${selectedBucket} runs for Innings ${currentInnings}, Over ${nextOpenOver}.`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not submit prediction.');
      // Sync latest open over / lock state while keeping the rejection error visible
      if (err instanceof ApiError && err.status === 409) {
        await loadPredictions(true);
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (!user || !token) {
    return (
      <section className="rounded-2xl border border-[#1F2E47] bg-[#0E1626] p-8 text-center">
        <Lock className="mx-auto h-8 w-8 text-[#00E676]" aria-hidden="true" />
        <h1 className="mt-4 font-display text-3xl font-bold text-[#F8FAFC]">
          Sign in to make over predictions
        </h1>
        <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-[#94A3B8]">
          Predict total runs in each upcoming over (0-5, 6-10, or 11+). Earn 10 points for an exact
          bucket or 3 points for an adjacent call.
        </p>
        <button
          type="button"
          onClick={onOpenAuth}
          className="mt-6 inline-flex min-h-[44px] items-center justify-center rounded-lg bg-[#00E676] px-6 py-2.5 text-sm font-semibold text-[#070D19] transition hover:bg-[#00C853] cursor-pointer"
        >
          Sign in or sign up
        </button>
      </section>
    );
  }

  return (
    <div className="space-y-6 pb-8">
      {/* Active prediction card */}
      <section className="rounded-2xl border border-[#1F2E47] bg-[#0E1626] p-5 sm:p-7">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#1F2E47] pb-4">
          <div>
            <h1 className="font-display text-3xl font-bold text-[#F8FAFC]">
              Over predictions
            </h1>
            <p className="mt-1 text-sm text-[#94A3B8]">
              10 points exact · 3 points adjacent · 0 points miss · Includes extras
            </p>
          </div>

          <div className="flex items-center gap-2 text-xs text-[#CBD5E1]">
            <Clock className="h-4 w-4 text-[#00E676]" aria-hidden="true" />
            <span className="font-mono-tabular">
              {match?.status === 'live' && nextOpenOver !== null
                ? `Over ${nextOpenOver} locks in ${ballsRemaining} legal ball${ballsRemaining === 1 ? '' : 's'}`
                : match?.status === 'completed'
                ? 'Match completed — waiting for next cycle'
                : 'No upcoming over open'}
            </span>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="mt-4 rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-2.5 text-sm text-red-200"
          >
            {error}
          </div>
        )}

        {notice && (
          <div
            role="status"
            className="mt-4 rounded-lg border border-[#00E676]/40 bg-[#00E676]/10 px-4 py-2.5 text-sm text-[#A7F3D0]"
          >
            {notice}
          </div>
        )}

        {nextOpenOver === null || match?.status !== 'live' ? (
          <div className="py-8 text-center text-sm text-[#94A3B8]">
            No upcoming over is currently open for predictions. Wait for the next innings or match
            cycle to begin.
          </div>
        ) : existingForOpenOver ? (
          <div className="mt-6 rounded-xl border border-[#00E676]/40 bg-[#00E676]/10 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 text-[#00E676]">
                <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
                <span className="font-semibold">
                  Prediction locked for Innings {currentInnings}, Over {nextOpenOver}
                </span>
              </div>
              <span className="font-mono-tabular text-sm font-semibold text-[#F8FAFC]">
                Your pick: {existingForOpenOver.bucket} runs
              </span>
            </div>
            <p className="mt-2 text-sm text-[#CBD5E1]">
              Locked predictions cannot be changed. Points are awarded automatically when Over{' '}
              {nextOpenOver} finishes.
            </p>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="mt-6 space-y-5">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <p className="text-base font-semibold text-[#F8FAFC]">
                Innings {currentInnings} · Over {nextOpenOver}
              </p>
              <span className="text-xs text-[#94A3B8]">One prediction per fan per over</span>
            </div>

            <div className="grid gap-3 sm:grid-cols-3" role="radiogroup" aria-label="Select over runs bucket">
              {BUCKET_OPTIONS.map((opt) => {
                const active = selectedBucket === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => setSelectedBucket(opt.value)}
                    className={`min-h-[82px] rounded-xl border p-4 text-left transition cursor-pointer ${
                      active
                        ? 'border-[#00E676] bg-[#00E676]/10 text-[#F8FAFC]'
                        : 'border-[#1F2E47] bg-[#070D19] text-[#CBD5E1] hover:border-[#2D4163]'
                    }`}
                  >
                    <p className="font-display text-2xl font-bold tabular-nums">{opt.label}</p>
                    <p className="mt-1 text-xs text-[#94A3B8]">{opt.detail}</p>
                  </button>
                );
              })}
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="inline-flex min-h-[46px] items-center justify-center gap-2 rounded-lg bg-[#00E676] px-6 py-2.5 text-sm font-semibold text-[#070D19] transition hover:bg-[#00C853] disabled:opacity-60 cursor-pointer"
            >
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Lock className="h-4 w-4" aria-hidden="true" />
              )}
              <span>Lock {selectedBucket} prediction</span>
            </button>
          </form>
        )}
      </section>

      {/* Prediction History */}
      <section className="rounded-2xl border border-[#1F2E47] bg-[#0E1626] p-5 sm:p-6">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-[#F8FAFC]">Your predictions</h2>
          {loading && <Loader2 className="h-4 w-4 animate-spin text-[#94A3B8]" aria-hidden="true" />}
        </div>

        {predictions.length === 0 ? (
          <p className="py-8 text-center text-sm text-[#94A3B8]">
            You have not locked any predictions yet. Pick a bucket above for the next over.
          </p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-[#1F2E47] text-xs font-medium text-[#94A3B8]">
                  <th className="py-2 pr-3 font-medium">Over</th>
                  <th className="px-2 py-2 font-medium">Pick</th>
                  <th className="px-2 py-2 font-medium">Actual</th>
                  <th className="px-2 py-2 font-medium">Status</th>
                  <th className="py-2 pl-2 text-right font-medium">Points</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1F2E47]/60">
                {predictions.map((p) => (
                  <tr key={p.id}>
                    <td className="py-3 pr-3 font-mono-tabular text-[#F8FAFC]">
                      C{p.cycle_number} · Inn {p.innings} · Ov {p.over_number}
                    </td>
                    <td className="px-2 py-3 font-mono-tabular text-[#CBD5E1]">{p.bucket}</td>
                    <td className="px-2 py-3 font-mono-tabular text-[#CBD5E1]">
                      {p.status === 'scored' && p.actual_runs !== null
                        ? `${p.actual_runs} (${p.actual_bucket})`
                        : 'Pending'}
                    </td>
                    <td className="px-2 py-3 text-xs">
                      <span
                        className={
                          p.status === 'scored'
                            ? p.points === 10
                              ? 'text-[#00E676] font-medium'
                              : p.points === 3
                              ? 'text-amber-300 font-medium'
                              : 'text-[#94A3B8]'
                            : 'text-sky-300 font-medium'
                        }
                      >
                        {p.status === 'scored'
                          ? p.points === 10
                            ? 'Exact'
                            : p.points === 3
                            ? 'Adjacent'
                            : 'Miss'
                          : 'Locked'}
                      </span>
                    </td>
                    <td className="py-3 pl-2 text-right font-mono-tabular font-semibold text-[#F8FAFC]">
                      {p.points !== null ? `+${p.points}` : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};
