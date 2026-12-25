import React, { useState } from 'react';
import { RefreshCw, WifiOff, ArrowRight } from 'lucide-react';
import type { BallEvent, InningsSummary, MatchDetail } from '../types';
import type { WsConnectionState } from '../hooks/useMatchSocket';

interface MatchCentreViewProps {
  match: MatchDetail | null;
  balls: BallEvent[];
  connectionState: WsConnectionState;
  replayedCount: number;
  offlineSnapshotAt: number | null;
  summaries: InningsSummary[];
  onRefresh: () => void;
  onGoToPredictions: () => void;
  onGoToAsk: () => void;
}

function getBallBadgeStyle(ball: BallEvent): string {
  if (ball.wicket) return 'bg-red-500/20 text-red-300 border-red-500/40';
  if (ball.runs_batter === 6) return 'bg-[#00E676]/20 text-[#00E676] border-[#00E676]/50';
  if (ball.runs_batter === 4) return 'bg-sky-500/20 text-sky-300 border-sky-500/40';
  if (ball.extra_type) return 'bg-amber-500/20 text-amber-300 border-amber-500/40';
  if (ball.total_runs === 0) return 'bg-[#070D19] text-[#94A3B8] border-[#1F2E47]';
  return 'bg-[#142038] text-[#F8FAFC] border-[#2D4163]';
}

function getBallShortLabel(ball: BallEvent): string {
  if (ball.wicket) return 'W';
  if (ball.extra_type === 'wide') return `${ball.extras}wd`;
  if (ball.extra_type === 'noball') return ball.runs_batter > 0 ? `${ball.total_runs}nb` : 'nb';
  if (ball.extra_type === 'legbye') return `${ball.extras}lb`;
  return String(ball.total_runs);
}

export const MatchCentreView: React.FC<MatchCentreViewProps> = ({
  match,
  balls,
  connectionState,
  replayedCount,
  offlineSnapshotAt,
  summaries,
  onRefresh,
  onGoToPredictions,
  onGoToAsk,
}) => {
  const [subTab, setSubTab] = useState<'commentary' | 'scorecard'>('commentary');

  if (!match) {
    return (
      <div className="space-y-6">
        <div className="h-44 animate-pulse rounded-2xl border border-[#1F2E47] bg-[#0E1626]" />
        <div className="grid gap-4 md:grid-cols-2">
          <div className="h-32 animate-pulse rounded-xl border border-[#1F2E47] bg-[#0E1626]" />
          <div className="h-32 animate-pulse rounded-xl border border-[#1F2E47] bg-[#0E1626]" />
        </div>
      </div>
    );
  }

  const recent12 = [...balls].slice(0, 12).reverse();
  const isLive = connectionState === 'live';

  return (
    <div className="space-y-6 pb-8">
      {/* Live Scoreboard Hero Panel */}
      <section
        aria-live="polite"
        className="rounded-2xl border border-[#1F2E47] bg-[#0E1626] p-5 sm:p-7"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1F2E47] pb-4">
          <div className="flex flex-wrap items-center gap-2 text-xs text-[#94A3B8]">
            <span
              className={`inline-block h-2 w-2 rounded-full ${
                isLive
                  ? 'bg-[#00E676] animate-pulse'
                  : connectionState === 'reconnecting'
                  ? 'bg-amber-400 animate-pulse'
                  : 'bg-[#64748B]'
              }`}
              aria-hidden="true"
            />
            <span className="font-medium text-[#F8FAFC]">
              {connectionState === 'live'
                ? match.status === 'completed'
                  ? 'Final'
                  : 'Live'
                : connectionState === 'reconnecting'
                ? 'Reconnecting'
                : connectionState === 'offline'
                ? 'Offline'
                : 'Connecting'}
            </span>
            <span aria-hidden="true">·</span>
            <span>{match.name}</span>
            <span aria-hidden="true">·</span>
            <span>Innings {match.current_innings}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono-tabular">Cycle {match.cycle_number}</span>
            {replayedCount > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono-tabular text-[#00E676]">
                  {replayedCount} synced
                </span>
              </>
            )}
          </div>

          <button
            type="button"
            onClick={onRefresh}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-[#1F2E47] bg-[#070D19] px-3 py-1.5 text-xs font-medium text-[#CBD5E1] transition hover:border-[#00E676]/50 hover:text-[#00E676] cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Sync</span>
          </button>
        </div>

        {offlineSnapshotAt && connectionState === 'offline' && (
          <div className="mt-4 flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-200">
            <WifiOff className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              Showing cached scorecard from {new Date(offlineSnapshotAt).toLocaleTimeString()}. Live
              updates resume automatically when online.
            </span>
          </div>
        )}

        {/* Primary Score Layout */}
        <div className="mt-5 grid gap-6 lg:grid-cols-12 lg:items-center">
          <div className="lg:col-span-7">
            <div className="flex items-center gap-4">
              <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-[#1F2E47] bg-[#070D19] font-display text-xl font-bold text-[#00E676]">
                {match.batting_team_short}
              </div>
              <div className="min-w-0">
                <p className="truncate font-display text-2xl font-bold tracking-tight text-[#F8FAFC] sm:text-3xl">
                  {match.batting_team}
                </p>
                <p className="text-xs text-[#94A3B8]">
                  vs {match.bowling_team} ({match.bowling_team_short})
                  {match.innings_one_score ? ` · 1st inn: ${match.innings_one_score}` : ''}
                </p>
              </div>
            </div>

            <div className="mt-5 flex flex-wrap items-baseline gap-x-5 gap-y-2">
              <span className="font-display text-6xl font-bold leading-none tabular-nums text-[#F8FAFC] sm:text-7xl">
                {match.score}
              </span>
              <span className="font-mono-tabular text-2xl font-semibold text-[#00E676]">
                {match.overs}
                <span className="ml-1 text-sm font-normal text-[#94A3B8]">ov</span>
              </span>
            </div>

            {match.result_summary && (
              <p className="mt-3 text-sm font-semibold text-[#00E676]">{match.result_summary}</p>
            )}
            {match.target !== null && match.status === 'live' && (
              <p className="mt-3 text-sm text-[#CBD5E1]">
                Target <span className="font-mono-tabular font-semibold text-[#F8FAFC]">{match.target}</span>
                <span aria-hidden="true"> · </span>
                Need{' '}
                <span className="font-mono-tabular font-semibold text-[#00E676]">
                  {Math.max(0, match.target - match.total_runs)}
                </span>{' '}
                runs from{' '}
                <span className="font-mono-tabular font-semibold text-[#F8FAFC]">
                  {Math.max(0, match.max_overs * 6 - match.legal_balls)}
                </span>{' '}
                balls
              </p>
            )}
          </div>

          {/* Right metrics strip */}
          <div className="grid grid-cols-2 gap-x-6 gap-y-4 border-t border-[#1F2E47] pt-4 sm:grid-cols-4 lg:col-span-5 lg:grid-cols-2 lg:border-l lg:border-t-0 lg:pl-6 lg:pt-0">
            <div>
              <p className="text-xs text-[#94A3B8]">Run rate</p>
              <p className="mt-1 font-mono-tabular text-2xl font-semibold text-[#F8FAFC]">
                {match.run_rate.toFixed(2)}
              </p>
            </div>
            <div>
              <p className="text-xs text-[#94A3B8]">
                {match.required_run_rate !== null ? 'Req. rate' : 'Extras'}
              </p>
              <p className="mt-1 font-mono-tabular text-2xl font-semibold text-[#F8FAFC]">
                {match.required_run_rate !== null
                  ? match.required_run_rate.toFixed(2)
                  : match.extras_total}
              </p>
            </div>
            <div>
              <p className="text-xs text-[#94A3B8]">Legal balls</p>
              <p className="mt-1 font-mono-tabular text-2xl font-semibold text-[#F8FAFC]">
                {match.legal_balls}
              </p>
            </div>
            <div>
              <p className="text-xs text-[#94A3B8]">Sequence</p>
              <p className="mt-1 font-mono-tabular text-2xl font-semibold text-[#00E676]">
                #{balls[0]?.seq ?? match.latest_seq}
              </p>
            </div>
          </div>
        </div>

        {/* Recent deliveries strip */}
        <div className="mt-6 border-t border-[#1F2E47] pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-[#94A3B8]">Recent deliveries</span>
            <div className="flex items-center gap-3 text-xs">
              <button
                type="button"
                onClick={onGoToPredictions}
                className="inline-flex items-center gap-1 font-medium text-[#00E676] hover:underline cursor-pointer"
              >
                <span>Predict next over</span>
                <ArrowRight className="h-3 w-3" aria-hidden="true" />
              </button>
              <span aria-hidden="true" className="text-[#334155]">·</span>
              <button
                type="button"
                onClick={onGoToAsk}
                className="font-medium text-[#CBD5E1] hover:text-[#F8FAFC] hover:underline cursor-pointer"
              >
                Ask the Match
              </button>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap gap-2">
            {recent12.length === 0 ? (
              <span className="text-xs text-[#64748B]">Waiting for the first delivery...</span>
            ) : (
              recent12.map((b) => (
                <div
                  key={b.id || b.seq}
                  title={`Over ${b.over_number}.${b.ball_number} · ${b.batsman} to ${b.bowler}`}
                  className={`flex h-9 min-w-[36px] items-center justify-center rounded-lg border px-2 font-mono-tabular text-xs font-semibold ${getBallBadgeStyle(
                    b
                  )}`}
                >
                  {getBallShortLabel(b)}
                </div>
              ))
            )}
          </div>
        </div>
      </section>

      {/* Current Crease Batters & Bowler */}
      <section className="grid gap-6 lg:grid-cols-12">
        <div className="rounded-2xl border border-[#1F2E47] bg-[#0E1626] p-5 lg:col-span-7">
          <h2 className="text-sm font-semibold text-[#F8FAFC]">At the crease</h2>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-[#1F2E47] text-xs font-medium text-[#94A3B8]">
                  <th className="py-2 pr-3 font-medium">Batter</th>
                  <th className="px-2 py-2 text-right font-medium">R</th>
                  <th className="px-2 py-2 text-right font-medium">B</th>
                  <th className="px-2 py-2 text-right font-medium">4s</th>
                  <th className="px-2 py-2 text-right font-medium">6s</th>
                  <th className="py-2 pl-2 text-right font-medium">SR</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1F2E47]/60">
                {match.current_batsmen.map((b) => (
                  <tr key={b.name}>
                    <td className="py-3 pr-3 font-medium text-[#F8FAFC]">
                      {b.name}
                      {b.onStrike ? <span className="ml-1 text-[#00E676]">*</span> : null}
                    </td>
                    <td className="px-2 py-3 text-right font-mono-tabular font-semibold text-[#F8FAFC]">
                      {b.runs}
                    </td>
                    <td className="px-2 py-3 text-right font-mono-tabular text-[#CBD5E1]">
                      {b.balls}
                    </td>
                    <td className="px-2 py-3 text-right font-mono-tabular text-[#CBD5E1]">
                      {b.fours}
                    </td>
                    <td className="px-2 py-3 text-right font-mono-tabular text-[#CBD5E1]">
                      {b.sixes}
                    </td>
                    <td className="py-3 pl-2 text-right font-mono-tabular text-[#CBD5E1]">
                      {b.strikeRate.toFixed(1)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="rounded-2xl border border-[#1F2E47] bg-[#0E1626] p-5 lg:col-span-5">
          <h2 className="text-sm font-semibold text-[#F8FAFC]">Current bowler</h2>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-[#1F2E47] text-xs font-medium text-[#94A3B8]">
                  <th className="py-2 pr-3 font-medium">Bowler</th>
                  <th className="px-2 py-2 text-right font-medium">O</th>
                  <th className="px-2 py-2 text-right font-medium">R</th>
                  <th className="px-2 py-2 text-right font-medium">W</th>
                  <th className="py-2 pl-2 text-right font-medium">Eco</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td className="py-3 pr-3 font-medium text-[#F8FAFC]">
                    {match.current_bowler.name}
                  </td>
                  <td className="px-2 py-3 text-right font-mono-tabular text-[#CBD5E1]">
                    {match.current_bowler.overs}
                  </td>
                  <td className="px-2 py-3 text-right font-mono-tabular text-[#CBD5E1]">
                    {match.current_bowler.runsConceded}
                  </td>
                  <td className="px-2 py-3 text-right font-mono-tabular font-semibold text-[#00E676]">
                    {match.current_bowler.wickets}
                  </td>
                  <td className="py-3 pl-2 text-right font-mono-tabular text-[#CBD5E1]">
                    {match.current_bowler.economy.toFixed(2)}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* AI Innings Summary Highlights (appears automatically when innings completes) */}
      {summaries.length > 0 && (
        <section className="rounded-2xl border border-[#1F2E47] bg-[#0E1626] p-5 sm:p-6">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-display text-2xl font-bold text-[#F8FAFC]">
              Innings summary highlights
            </h2>
            <span className="text-xs text-[#94A3B8]">Grounded in match events</span>
          </div>
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            {summaries.map((sum, idx) => (
              <div key={sum.id || idx} className="border-t border-[#1F2E47] pt-3">
                <p className="text-xs font-medium text-[#00E676]">
                  Innings {sum.innings} · {sum.batting_team} · {sum.score} ({sum.overs})
                </p>
                <ul className="mt-2 space-y-1.5 text-sm leading-relaxed text-[#CBD5E1]">
                  {sum.highlights.map((line, i) => (
                    <li key={i} className="flex gap-2">
                      <span className="font-mono-tabular text-xs text-[#64748B] pt-0.5">
                        {i + 1}.
                      </span>
                      <span>{line}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Segmented Switch: Ball-by-Ball Commentary vs Full Scorecard */}
      <section className="rounded-2xl border border-[#1F2E47] bg-[#0E1626]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1F2E47] px-5 py-4">
          <div className="inline-flex rounded-lg bg-[#070D19] p-1">
            <button
              type="button"
              onClick={() => setSubTab('commentary')}
              className={`min-h-[38px] rounded-md px-4 text-sm font-medium transition cursor-pointer whitespace-nowrap ${
                subTab === 'commentary'
                  ? 'bg-[#142038] text-[#F8FAFC]'
                  : 'text-[#94A3B8] hover:text-[#F8FAFC]'
              }`}
            >
              Ball-by-ball ({balls.length})
            </button>
            <button
              type="button"
              onClick={() => setSubTab('scorecard')}
              className={`min-h-[38px] rounded-md px-4 text-sm font-medium transition cursor-pointer whitespace-nowrap ${
                subTab === 'scorecard'
                  ? 'bg-[#142038] text-[#F8FAFC]'
                  : 'text-[#94A3B8] hover:text-[#F8FAFC]'
              }`}
            >
              Full scorecard
            </button>
          </div>
          <span className="text-xs text-[#94A3B8]">
            {subTab === 'commentary'
              ? 'Ordered by delivery sequence'
              : `Innings ${match.current_innings} · ${match.batting_team}`}
          </span>
        </div>

        {subTab === 'commentary' ? (
          <div className="divide-y divide-[#1F2E47]/70">
            {balls.length === 0 ? (
              <div className="p-8 text-center text-sm text-[#94A3B8]">
                No deliveries recorded yet. The live simulator will broadcast the next ball shortly.
              </div>
            ) : (
              balls.map((ball) => (
                <article
                  key={ball.id || ball.seq}
                  className="flex items-start gap-4 px-5 py-4 transition hover:bg-[#142038]/40 animate-kb-in"
                >
                  <div className="flex flex-col items-center gap-1 shrink-0 w-12">
                    <div
                      className={`flex h-9 w-11 items-center justify-center rounded-lg border font-mono-tabular text-xs font-semibold ${getBallBadgeStyle(
                        ball
                      )}`}
                    >
                      {getBallShortLabel(ball)}
                    </div>
                    <span className="font-mono-tabular text-[11px] text-[#94A3B8]">
                      {ball.over_number - 1}.{ball.ball_number}
                    </span>
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#94A3B8]">
                      <span className="font-medium text-[#CBD5E1]">
                        {ball.bowler} to {ball.batsman}
                      </span>
                      <span className="font-mono-tabular">
                        {ball.score} · Inn {ball.innings} · Seq #{ball.seq}
                      </span>
                    </div>
                    <p className="mt-1.5 text-sm leading-relaxed text-[#F8FAFC]">
                      {ball.commentary || 'Commentary updating...'}
                    </p>
                  </div>
                </article>
              ))
            )}
          </div>
        ) : (
          <div className="grid gap-8 p-5 lg:grid-cols-2">
            <div>
              <h3 className="text-sm font-semibold text-[#F8FAFC]">Batting</h3>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-[#1F2E47] text-xs font-medium text-[#94A3B8]">
                      <th className="py-2 pr-3 font-medium">Batter</th>
                      <th className="px-2 py-2 text-right font-medium">R</th>
                      <th className="px-2 py-2 text-right font-medium">B</th>
                      <th className="px-2 py-2 text-right font-medium">4s</th>
                      <th className="px-2 py-2 text-right font-medium">6s</th>
                      <th className="py-2 pl-2 text-right font-medium">SR</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1F2E47]/60">
                    {match.batting_card.map((b) => (
                      <tr key={b.name}>
                        <td className="py-2.5 pr-3">
                          <div className="font-medium text-[#F8FAFC]">{b.name}</div>
                          <div className="text-xs text-[#94A3B8]">
                            {b.out ? b.dismissal : 'Not out'}
                          </div>
                        </td>
                        <td className="px-2 py-2.5 text-right font-mono-tabular font-semibold text-[#F8FAFC]">
                          {b.runs}
                        </td>
                        <td className="px-2 py-2.5 text-right font-mono-tabular text-[#CBD5E1]">
                          {b.balls}
                        </td>
                        <td className="px-2 py-2.5 text-right font-mono-tabular text-[#CBD5E1]">
                          {b.fours}
                        </td>
                        <td className="px-2 py-2.5 text-right font-mono-tabular text-[#CBD5E1]">
                          {b.sixes}
                        </td>
                        <td className="py-2.5 pl-2 text-right font-mono-tabular text-[#CBD5E1]">
                          {b.strikeRate.toFixed(1)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div>
              <h3 className="text-sm font-semibold text-[#F8FAFC]">Bowling</h3>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-[#1F2E47] text-xs font-medium text-[#94A3B8]">
                      <th className="py-2 pr-3 font-medium">Bowler</th>
                      <th className="px-2 py-2 text-right font-medium">O</th>
                      <th className="px-2 py-2 text-right font-medium">R</th>
                      <th className="px-2 py-2 text-right font-medium">W</th>
                      <th className="py-2 pl-2 text-right font-medium">Eco</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1F2E47]/60">
                    {match.bowling_card.map((bw) => (
                      <tr key={bw.name}>
                        <td className="py-2.5 pr-3 font-medium text-[#F8FAFC]">{bw.name}</td>
                        <td className="px-2 py-2.5 text-right font-mono-tabular text-[#CBD5E1]">
                          {bw.overs}
                        </td>
                        <td className="px-2 py-2.5 text-right font-mono-tabular text-[#CBD5E1]">
                          {bw.runsConceded}
                        </td>
                        <td className="px-2 py-2.5 text-right font-mono-tabular font-semibold text-[#00E676]">
                          {bw.wickets}
                        </td>
                        <td className="py-2.5 pl-2 text-right font-mono-tabular text-[#CBD5E1]">
                          {bw.economy.toFixed(2)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
