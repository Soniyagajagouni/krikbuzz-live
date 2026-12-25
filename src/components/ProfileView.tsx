import React, { useEffect, useState } from 'react';
import { Bell, LogOut, Shield } from 'lucide-react';
import { api } from '../lib/api';
import type { User, UserStats } from '../types';

interface ProfileViewProps {
  user: User;
  token: string;
  notificationsEnabled: boolean;
  onToggleNotifications: () => void;
  onLogout: () => void;
  onGoToAdmin: () => void;
}

export const ProfileView: React.FC<ProfileViewProps> = ({
  user,
  token,
  notificationsEnabled,
  onToggleNotifications,
  onLogout,
  onGoToAdmin,
}) => {
  const [stats, setStats] = useState<UserStats | null>(null);

  useEffect(() => {
    let active = true;
    api
      .me(token)
      .then((res) => {
        if (active) setStats(res.stats);
      })
      .catch(() => {
        // leave null on error
      });
    return () => {
      active = false;
    };
  }, [token]);

  return (
    <div className="space-y-6 pb-8">
      <section className="rounded-2xl border border-[#1F2E47] bg-[#0E1626] p-6 sm:p-8">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#1F2E47] pb-6">
          <div className="flex items-center gap-4">
            <div className="flex h-14 w-14 items-center justify-center rounded-full border border-[#00E676]/50 bg-[#00E676]/15 font-display text-2xl font-bold text-[#00E676]">
              {user.name.slice(0, 2).toUpperCase()}
            </div>
            <div>
              <h1 className="font-display text-3xl font-bold text-[#F8FAFC]">{user.name}</h1>
              <p className="text-sm text-[#94A3B8]">
                {user.email}
                <span aria-hidden="true"> · </span>
                <span className="capitalize text-[#00E676]">{user.role}</span>
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {user.role === 'admin' && (
              <button
                type="button"
                onClick={onGoToAdmin}
                className="inline-flex min-h-[42px] items-center gap-2 rounded-lg border border-[#00E676]/50 bg-[#00E676]/10 px-4 text-sm font-medium text-[#00E676] transition hover:bg-[#00E676]/20 cursor-pointer"
              >
                <Shield className="h-4 w-4" aria-hidden="true" />
                <span>Admin dashboard</span>
              </button>
            )}
            <button
              type="button"
              onClick={onLogout}
              className="inline-flex min-h-[42px] items-center gap-2 rounded-lg border border-[#1F2E47] bg-[#070D19] px-4 text-sm font-medium text-[#CBD5E1] transition hover:border-red-500/50 hover:text-red-300 cursor-pointer"
            >
              <LogOut className="h-4 w-4" aria-hidden="true" />
              <span>Log out</span>
            </button>
          </div>
        </div>

        <div className="mt-6 grid grid-cols-2 gap-6 sm:grid-cols-4">
          <div>
            <p className="text-xs text-[#94A3B8]">Total points</p>
            <p className="mt-1 font-display text-4xl font-bold tabular-nums text-[#00E676]">
              {stats ? stats.total_points : '—'}
            </p>
          </div>
          <div>
            <p className="text-xs text-[#94A3B8]">Leaderboard rank</p>
            <p className="mt-1 font-display text-4xl font-bold tabular-nums text-[#F8FAFC]">
              {stats?.rank ? `#${stats.rank}` : '—'}
            </p>
          </div>
          <div>
            <p className="text-xs text-[#94A3B8]">Correct picks</p>
            <p className="mt-1 font-display text-4xl font-bold tabular-nums text-[#F8FAFC]">
              {stats ? `${stats.correct_predictions}/${stats.scored_predictions}` : '—'}
            </p>
          </div>
          <div>
            <p className="text-xs text-[#94A3B8]">Exact buckets</p>
            <p className="mt-1 font-display text-4xl font-bold tabular-nums text-[#F8FAFC]">
              {stats ? stats.exact_predictions : '—'}
            </p>
          </div>
        </div>

        <div className="mt-8 flex flex-wrap items-center justify-between gap-4 border-t border-[#1F2E47] pt-5">
          <div>
            <p className="text-sm font-medium text-[#F8FAFC]">Wicket notifications</p>
            <p className="text-xs text-[#94A3B8]">
              Show in-app alerts and browser notifications whenever a wicket falls.
            </p>
          </div>
          <button
            type="button"
            onClick={onToggleNotifications}
            className={`inline-flex min-h-[42px] items-center gap-2 rounded-lg border px-4 text-sm font-medium transition cursor-pointer ${
              notificationsEnabled
                ? 'border-[#00E676] bg-[#00E676]/15 text-[#00E676]'
                : 'border-[#1F2E47] bg-[#070D19] text-[#CBD5E1] hover:border-[#2D4163]'
            }`}
          >
            <Bell className="h-4 w-4" aria-hidden="true" />
            <span>{notificationsEnabled ? 'Alerts enabled' : 'Enable alerts'}</span>
          </button>
        </div>
      </section>
    </div>
  );
};
