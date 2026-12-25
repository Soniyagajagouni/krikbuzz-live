import React from 'react';
import { ArrowRight, Radio, ShieldCheck, Trophy } from 'lucide-react';
import type { MatchDetail, User } from '../types';
import type { WsConnectionState } from '../hooks/useMatchSocket';
import { PWAInstallButton } from './PWAInstallButton';

interface LandingViewProps {
  match: MatchDetail | null;
  connectionState: WsConnectionState;
  user: User | null;
  onEnterMatch: () => void;
  onOpenAuth: (mode: 'login' | 'signup') => void;
}

export const LandingView: React.FC<LandingViewProps> = ({
  match,
  connectionState,
  user,
  onEnterMatch,
  onOpenAuth,
}) => {
  const isLive = connectionState === 'live' && match?.status === 'live';

  return (
    <div className="space-y-12 pb-12">
      {/* Full-bleed atmospheric night stadium hero */}
      <section className="relative overflow-hidden rounded-2xl border border-[#1F2E47] bg-[#0E1626]">
        <div className="relative grid lg:grid-cols-12 lg:items-stretch">
          <div className="relative z-10 flex flex-col justify-between p-6 sm:p-10 lg:col-span-7 lg:p-12">
            <div>
              <div className="flex items-center gap-2 text-xs font-medium text-[#94A3B8]">
                <span
                  className={`inline-block h-2 w-2 rounded-full ${
                    isLive ? 'bg-[#00E676] animate-pulse' : 'bg-[#64748B]'
                  }`}
                  aria-hidden="true"
                />
                <span>{isLive ? 'Live Broadcast' : 'Match Centre'}</span>
                <span aria-hidden="true">·</span>
                <span>T20 Match 1</span>
                <span aria-hidden="true">·</span>
                <span className="font-mono-tabular">demo</span>
              </div>

              <h1 className="mt-5 font-display text-5xl font-bold leading-[0.95] tracking-tight text-[#F8FAFC] text-balance sm:text-6xl lg:text-7xl">
                Every delivery.
                <br />
                Zero missed balls.
              </h1>

              <p className="mt-5 max-w-xl text-base leading-relaxed text-[#CBD5E1]">
                Follow live ball-by-ball cricket with ordered WebSocket replay, over-by-over
                predictions, moderated fan chat, and grounded match answers built strictly on stored
                deliveries.
              </p>
            </div>

            <div className="mt-8 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={onEnterMatch}
                className="inline-flex min-h-[48px] items-center justify-center gap-2 rounded-lg bg-[#00E676] px-6 py-3 text-sm font-semibold text-[#070D19] transition hover:bg-[#00C853] cursor-pointer whitespace-nowrap"
              >
                <span>Enter Match Centre</span>
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </button>

              {!user && (
                <button
                  type="button"
                  onClick={() => onOpenAuth('signup')}
                  className="inline-flex min-h-[48px] items-center justify-center rounded-lg border border-[#2D4163] bg-[#070D19]/70 px-5 py-3 text-sm font-medium text-[#F8FAFC] transition hover:border-[#00E676]/60 hover:text-[#00E676] cursor-pointer whitespace-nowrap"
                >
                  Create fan account
                </button>
              )}

              {!user && (
                <button
                  type="button"
                  onClick={() => onOpenAuth('login')}
                  className="inline-flex min-h-[48px] items-center justify-center px-3 text-sm font-medium text-[#CBD5E1] underline-offset-4 transition hover:text-[#F8FAFC] hover:underline cursor-pointer whitespace-nowrap"
                >
                  Sign in
                </button>
              )}

              <PWAInstallButton />
            </div>
          </div>

          {/* Right column: Stadium photography with scrim & live match preview */}
          <div className="relative min-h-[280px] overflow-hidden lg:col-span-5 lg:min-h-full">
            <img
              src="/src/assets/images/hero_stadium_night_1797827707993.jpg"
              alt="International cricket stadium illuminated under floodlights at night"
              referrerPolicy="no-referrer"
              className="absolute inset-0 h-full w-full object-cover"
            />
            <div className="absolute inset-0 bg-gradient-to-t from-[#070D19] via-[#070D19]/65 to-[#070D19]/25 lg:bg-gradient-to-r lg:from-[#0E1626] lg:via-[#0E1626]/45 lg:to-transparent" />

            <div className="relative z-10 flex h-full flex-col justify-end p-6 sm:p-8">
              <div className="rounded-xl border border-[#2D4163]/80 bg-[#070D19]/88 p-5 backdrop-blur-md">
                <div className="flex items-center justify-between text-xs text-[#94A3B8]">
                  <span>{match ? `Innings ${match.current_innings} · ${match.status === 'live' ? 'Live' : 'Completed'}` : 'Loading match'}</span>
                  <span className="font-mono-tabular">
                    {match ? `Overs ${match.overs}` : '—'}
                  </span>
                </div>

                <div className="mt-3 flex items-baseline justify-between gap-4">
                  <div>
                    <p className="font-display text-2xl font-bold tracking-tight text-[#F8FAFC]">
                      {match ? match.batting_team : 'Mumbai Mariners'}
                    </p>
                    <p className="text-xs text-[#94A3B8]">
                      vs {match ? match.bowling_team : 'Bengaluru Strikers'}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="font-display text-4xl font-bold tabular-nums text-[#00E676]">
                      {match ? match.score : '—'}
                    </p>
                    <p className="font-mono-tabular text-xs text-[#CBD5E1]">
                      RR {match ? match.run_rate.toFixed(2) : '0.00'}
                    </p>
                  </div>
                </div>

                {match?.recent_balls?.[0] && (
                  <p className="mt-4 border-t border-[#1F2E47] pt-3 text-xs leading-relaxed text-[#CBD5E1] line-clamp-2">
                    {match.recent_balls[0].commentary}
                  </p>
                )}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Editorial feature breakdown row */}
      <section className="grid gap-6 md:grid-cols-3">
        <div className="border-t border-[#1F2E47] pt-5">
          <Radio className="h-5 w-5 text-[#00E676]" aria-hidden="true" />
          <h2 className="mt-3 font-display text-2xl font-bold text-[#F8FAFC]">
            Race-safe live replay
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-[#94A3B8]">
            Every ball is persisted with a strictly increasing sequence number before broadcast.
            Reconnect anytime and recover every missed delivery in order with zero duplicates.
          </p>
        </div>

        <div className="border-t border-[#1F2E47] pt-5">
          <Trophy className="h-5 w-5 text-[#00E676]" aria-hidden="true" />
          <h2 className="mt-3 font-display text-2xl font-bold text-[#F8FAFC]">
            Over predictions & rankings
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-[#94A3B8]">
            Predict the next over bucket (0-5, 6-10, 11+) before the first delivery is bowled.
            Earn 10 points for an exact call and 3 for an adjacent bucket on the live leaderboard.
          </p>
        </div>

        <div className="border-t border-[#1F2E47] pt-5">
          <ShieldCheck className="h-5 w-5 text-[#00E676]" aria-hidden="true" />
          <h2 className="mt-3 font-display text-2xl font-bold text-[#F8FAFC]">
            Grounded AI match intelligence
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-[#94A3B8]">
            Commentary arrives asynchronously without slowing the scoreboard. Ask the Match answers
            only from verified database queries, and fan chat enforces rate limits and moderation.
          </p>
        </div>
      </section>

      {/* Secondary atmospheric strip */}
      <section className="grid overflow-hidden rounded-2xl border border-[#1F2E47] bg-[#0E1626] md:grid-cols-12 md:items-stretch">
        <div className="relative min-h-[220px] md:col-span-5">
          <img
            src="/src/assets/images/cricket_ball_pitch_1797827706609.jpg"
            alt="Cricket ball and stumps on the pitch under stadium floodlights"
            referrerPolicy="no-referrer"
            className="absolute inset-0 h-full w-full object-cover"
          />
          <div className="absolute inset-0 bg-gradient-to-t from-[#0E1626]/70 via-transparent to-transparent md:bg-gradient-to-r md:from-transparent md:to-[#0E1626]" />
        </div>

        <div className="flex flex-col justify-center p-6 sm:p-10 md:col-span-7">
          <p className="text-xs font-medium text-[#00E676]">Installable Progressive Web App</p>
          <h2 className="mt-2 font-display text-3xl font-bold text-[#F8FAFC] text-balance sm:text-4xl">
            Built for desktop dashboards and one-handed mobile play
          </h2>
          <p className="mt-3 max-w-xl text-sm leading-relaxed text-[#94A3B8]">
            Keep the last known scorecard cached offline when stadium connectivity drops, receive
            instant wicket notifications, and sync seamlessly the moment your connection returns.
          </p>
          <div className="mt-6">
            <button
              type="button"
              onClick={onEnterMatch}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-[#1F2E47] bg-[#070D19] px-5 py-2.5 text-sm font-medium text-[#F8FAFC] transition hover:border-[#00E676]/60 hover:text-[#00E676] cursor-pointer"
            >
              <span>Follow demo match live</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      </section>
    </div>
  );
};
