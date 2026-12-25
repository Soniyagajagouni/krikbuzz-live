import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Cloud,
  MessageSquare,
  Sparkles,
  Target,
  Trophy,
  User as UserIcon,
  WifiOff,
  X,
} from 'lucide-react';
import { api, cacheOfflineMatch, readOfflineMatch } from './lib/api';
import { useMatchSocket } from './hooks/useMatchSocket';
import { useOnlineStatus } from './hooks/usePWA';
import type {
  AppView,
  BallEvent,
  ChatMessage,
  InningsSummary,
  LeaderboardEntry,
  MatchDetail,
  User,
} from './types';
import { LandingView } from './components/LandingView';
import { MatchCentreView } from './components/MatchCentreView';
import { PredictionsView } from './components/PredictionsView';
import { LeaderboardView } from './components/LeaderboardView';
import { FanChatView } from './components/FanChatView';
import { AskMatchView } from './components/AskMatchView';
import { ClimateInsightsView } from './components/ClimateInsightsView';
import { ProfileView } from './components/ProfileView';
import { AdminView } from './components/AdminView';
import { AuthModal } from './components/AuthModal';
import { PWAInstallButton } from './components/PWAInstallButton';

interface WicketAlert {
  id: string;
  headline: string;
  detail: string;
}

const DESKTOP_NAV: Array<{ id: AppView; label: string }> = [
  { id: 'match', label: 'Match Centre' },
  { id: 'predictions', label: 'Predictions' },
  { id: 'leaderboard', label: 'Leaderboard' },
  { id: 'chat', label: 'Fan Chat' },
  { id: 'ask', label: 'Ask Match' },
  { id: 'climate', label: 'Climate' },
];

const MOBILE_NAV: Array<{ id: AppView; label: string; icon: typeof Activity }> = [
  { id: 'match', label: 'Live', icon: Activity },
  { id: 'predictions', label: 'Predict', icon: Target },
  { id: 'leaderboard', label: 'Ranks', icon: Trophy },
  { id: 'chat', label: 'Chat', icon: MessageSquare },
  { id: 'ask', label: 'Ask', icon: Sparkles },
  { id: 'climate', label: 'Climate', icon: Cloud },
];

export default function App() {
  const isOnline = useOnlineStatus();
  const [view, setView] = useState<AppView>('match');
  const [match, setMatch] = useState<MatchDetail | null>(() => readOfflineMatch()?.match ?? null);
  const [offlineSnapshotAt, setOfflineSnapshotAt] = useState<number | null>(
    () => readOfflineMatch()?.savedAt ?? null
  );
  const [balls, setBalls] = useState<BallEvent[]>([]);
  const [initialSince, setInitialSince] = useState(0);
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [summaries, setSummaries] = useState<InningsSummary[]>([]);
  const [predictionsRefreshSignal, setPredictionsRefreshSignal] = useState(0);

  // Auth held strictly in React memory (never persisted as raw JWT in localStorage)
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authModalMode, setAuthModalMode] = useState<'login' | 'signup'>('login');

  // Wicket notifications
  const [wicketAlerts, setWicketAlerts] = useState<WicketAlert[]>([]);
  const [notificationsEnabled, setNotificationsEnabled] = useState(false);

  const loadInitialData = useCallback(async () => {
    try {
      const [matchData, lbData, chatData] = await Promise.all([
        api.getMatch('demo'),
        api.getLeaderboard('demo'),
        api.getChat('demo', 50),
      ]);
      setMatch(matchData);
      setBalls(matchData.recent_balls);
      setSummaries(matchData.innings_summaries ?? []);
      setInitialSince(matchData.latest_seq);
      setLeaderboard(lbData.leaderboard);
      setChatMessages(chatData.messages);
      setOfflineSnapshotAt(Date.now());
    } catch {
      const cached = readOfflineMatch();
      if (cached) {
        setMatch(cached.match);
        setBalls(cached.match.recent_balls ?? []);
        setOfflineSnapshotAt(cached.savedAt);
      }
    }
  }, []);

  useEffect(() => {
    loadInitialData();
  }, [loadInitialData]);

  // Also refresh when coming back online
  useEffect(() => {
    if (isOnline) {
      loadInitialData();
    }
  }, [isOnline, loadInitialData]);

  const pushWicketAlert = useCallback(
    (ball: BallEvent) => {
      const alert: WicketAlert = {
        id: `${ball.seq}-${Date.now()}`,
        headline: `WICKET! ${ball.batsman} out`,
        detail: `${ball.wicket_type || 'Dismissed'} · Score now ${ball.score} (${ball.overs})`,
      };
      setWicketAlerts((prev) => [alert, ...prev].slice(0, 2));
      window.setTimeout(() => {
        setWicketAlerts((prev) => prev.filter((a) => a.id !== alert.id));
      }, 6500);

      if (
        notificationsEnabled &&
        typeof Notification !== 'undefined' &&
        Notification.permission === 'granted'
      ) {
        try {
          new Notification(alert.headline, { body: alert.detail, icon: '/pwa-192x192.png' });
        } catch {
          // ignore notification API restrictions inside sandboxed iframes
        }
      }
    },
    [notificationsEnabled]
  );

  const handleToggleNotifications = async () => {
    if (typeof Notification === 'undefined') return;
    if (notificationsEnabled) {
      setNotificationsEnabled(false);
      return;
    }
    if (Notification.permission === 'granted') {
      setNotificationsEnabled(true);
      return;
    }
    const perm = await Notification.requestPermission();
    setNotificationsEnabled(perm === 'granted');
  };

  const { connectionState, replayedCount } = useMatchSocket({
    matchId: 'demo',
    initialSince,
    onBall: (ball) => {
      setBalls((prev) => {
        if (prev.some((b) => b.seq === ball.seq)) return prev;
        return [ball, ...prev].slice(0, 60);
      });
      if (ball.wicket) {
        pushWicketAlert(ball);
      }
    },
    onCommentaryUpdate: (update) => {
      setBalls((prev) =>
        prev.map((b) =>
          b.seq === update.seq
            ? {
                ...b,
                commentary: update.commentary,
                commentary_source: update.commentary_source,
              }
            : b
        )
      );
    },
    onMatchState: (nextMatch) => {
      setMatch(nextMatch);
      cacheOfflineMatch(nextMatch);
      setOfflineSnapshotAt(Date.now());
    },
    onChat: (message) => {
      setChatMessages((prev) => {
        if (prev.some((m) => m.id === message.id)) return prev;
        return [...prev, message].slice(-100);
      });
    },
    onLeaderboardUpdate: (entries) => {
      setLeaderboard(entries);
      setPredictionsRefreshSignal((s) => s + 1);
    },
    onInningsSummary: (summary) => {
      setSummaries((prev) => {
        if (prev.some((s) => s.innings === summary.innings && s.score === summary.score)) {
          return prev;
        }
        return [summary, ...prev].slice(0, 4);
      });
    },
    onSimulatorStatus: (status) => {
      setMatch((prev) => (prev ? { ...prev, simulator: status } : prev));
    },
    onCycleReset: (nextMatch) => {
      setMatch(nextMatch);
      setBalls([]);
      setSummaries([]);
      setPredictionsRefreshSignal((s) => s + 1);
    },
  });

  const handleAuthSuccess = (nextToken: string, nextUser: User) => {
    setToken(nextToken);
    setUser(nextUser);
  };

  const handleLogout = () => {
    setToken(null);
    setUser(null);
    setView('match');
  };

  const openAuth = (mode: 'login' | 'signup' = 'login') => {
    setAuthModalMode(mode);
    setAuthModalOpen(true);
  };

  return (
    <div className="min-h-screen bg-[#070D19] text-[#F8FAFC]">
      {/* Top Bar Contract: single row, 3 zones (Wordmark — 5 nav links — 1 primary action) */}
      <header className="sticky top-0 z-30 border-b border-[#1F2E47] bg-[#070D19]/92 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-8 px-4 sm:px-6 lg:px-8">
          {/* Zone 1: Single text element wordmark */}
          <button
            type="button"
            onClick={() => setView('landing')}
            className="font-display text-2xl font-bold tracking-tight text-[#F8FAFC] whitespace-nowrap shrink-0 cursor-pointer hover:text-[#00E676] transition"
          >
            Krikbuzz Live
          </button>

          {/* Zone 2: Clean single-line text nav links (desktop) */}
          <nav
            aria-label="Primary navigation"
            className="hidden md:flex items-center gap-6 text-sm font-medium"
          >
            {DESKTOP_NAV.map((item) => {
              const active = view === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setView(item.id)}
                  className={`relative py-1 whitespace-nowrap shrink-0 transition cursor-pointer ${
                    active ? 'text-[#00E676]' : 'text-[#94A3B8] hover:text-[#F8FAFC]'
                  }`}
                >
                  {item.label}
                  {active && (
                    <span
                      className="absolute inset-x-0 -bottom-[17px] h-[2px] bg-[#00E676]"
                      aria-hidden="true"
                    />
                  )}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: Single primary action */}
          <div className="flex items-center shrink-0">
            {user ? (
              <button
                type="button"
                onClick={() => setView('profile')}
                className="inline-flex min-h-[38px] items-center gap-2 rounded-lg border border-[#1F2E47] bg-[#0E1626] px-3.5 text-xs font-medium text-[#F8FAFC] transition hover:border-[#00E676]/50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <UserIcon className="h-3.5 w-3.5 text-[#00E676]" aria-hidden="true" />
                <span className="max-w-[110px] truncate">{user.name}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => openAuth('login')}
                className="inline-flex min-h-[38px] items-center justify-center rounded-lg bg-[#00E676] px-4 text-xs font-semibold text-[#070D19] transition hover:bg-[#00C853] whitespace-nowrap shrink-0 cursor-pointer"
              >
                Sign in
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Main Content Container */}
      <main className="mx-auto max-w-7xl px-4 pt-6 pb-24 sm:px-6 md:pb-10 lg:px-8">
        {view === 'landing' && (
          <LandingView
            match={match}
            connectionState={connectionState}
            user={user}
            onEnterMatch={() => setView('match')}
            onOpenAuth={openAuth}
          />
        )}

        {view === 'match' && (
          <MatchCentreView
            match={match}
            balls={balls}
            connectionState={connectionState}
            replayedCount={replayedCount}
            offlineSnapshotAt={offlineSnapshotAt}
            summaries={summaries}
            onRefresh={loadInitialData}
            onGoToPredictions={() => setView('predictions')}
            onGoToAsk={() => setView('ask')}
          />
        )}

        {view === 'predictions' && (
          <PredictionsView
            match={match}
            token={token}
            user={user}
            refreshSignal={predictionsRefreshSignal}
            onOpenAuth={() => openAuth('login')}
          />
        )}

        {view === 'leaderboard' && (
          <LeaderboardView
            entries={leaderboard}
            user={user}
            onGoToPredictions={() => setView('predictions')}
          />
        )}

        {view === 'chat' && (
          <FanChatView
            messages={chatMessages}
            token={token}
            user={user}
            onOpenAuth={() => openAuth('login')}
            onMessageAccepted={(msg) =>
              setChatMessages((prev) =>
                prev.some((m) => m.id === msg.id) ? prev : [...prev, msg].slice(-100)
              )
            }
          />
        )}

        {view === 'ask' && <AskMatchView />}

        {view === 'climate' && <ClimateInsightsView />}

        {view === 'profile' && user && token && (
          <ProfileView
            user={user}
            token={token}
            notificationsEnabled={notificationsEnabled}
            onToggleNotifications={handleToggleNotifications}
            onLogout={handleLogout}
            onGoToAdmin={() => setView('admin')}
          />
        )}

        {view === 'admin' && (
          <AdminView
            user={user}
            token={token}
            onAdminClaimed={(t, u) => {
              handleAuthSuccess(t, u);
            }}
            onOpenAuth={() => openAuth('login')}
          />
        )}
      </main>

      {/* Quiet Desktop Footer with Admin link & PWA install */}
      <footer className="hidden md:block border-t border-[#1F2E47] py-6">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-8 text-xs text-[#64748B]">
          <span>Krikbuzz Live</span>
          <div className="flex items-center gap-5">
            <PWAInstallButton compact />
            <button
              type="button"
              onClick={() => setView('landing')}
              className="hover:text-[#CBD5E1] cursor-pointer"
            >
              Overview
            </button>
            <button
              type="button"
              onClick={() => setView('admin')}
              className="hover:text-[#CBD5E1] cursor-pointer"
            >
              Admin
            </button>
          </div>
        </div>
      </footer>

      {/* Mobile Fixed Bottom Tab Bar (Thumb-zone navigation, 56px + 56px top = 112px <= 15% of mobile height) */}
      <nav
        aria-label="Mobile navigation"
        className="fixed bottom-0 left-0 right-0 z-30 grid h-14 grid-cols-6 border-t border-[#1F2E47] bg-[#070D19]/95 backdrop-blur-md md:hidden"
      >
        {MOBILE_NAV.map((item) => {
          const Icon = item.icon;
          const active = view === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setView(item.id)}
              className={`flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium transition cursor-pointer ${
                active ? 'text-[#00E676]' : 'text-[#94A3B8]'
              }`}
            >
              <Icon className="h-5 w-5" aria-hidden="true" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Wicket In-App Notification Toasts */}
      {wicketAlerts.length > 0 && (
        <div
          className="fixed right-4 top-16 z-40 flex w-full max-w-xs flex-col gap-2"
          aria-live="assertive"
        >
          {wicketAlerts.map((alert) => (
            <div
              key={alert.id}
              className="flex items-start justify-between gap-3 rounded-xl border border-red-500/50 bg-[#0E1626] p-3.5 shadow-lg animate-kb-in"
            >
              <div>
                <p className="text-sm font-semibold text-red-300">{alert.headline}</p>
                <p className="mt-0.5 text-xs text-[#CBD5E1]">{alert.detail}</p>
              </div>
              <button
                type="button"
                aria-label="Dismiss wicket alert"
                onClick={() => setWicketAlerts((prev) => prev.filter((a) => a.id !== alert.id))}
                className="rounded p-1 text-[#94A3B8] hover:text-[#F8FAFC] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Offline Banner */}
      {!isOnline && (
        <div className="fixed bottom-16 left-4 z-40 flex items-center gap-2 rounded-lg border border-amber-500/50 bg-[#0E1626] px-3.5 py-2 text-xs font-medium text-amber-200 md:bottom-4">
          <WifiOff className="h-4 w-4" aria-hidden="true" />
          <span>Offline — showing last cached scorecard</span>
        </div>
      )}

      <AuthModal
        open={authModalOpen}
        initialMode={authModalMode}
        onClose={() => setAuthModalOpen(false)}
        onSuccess={handleAuthSuccess}
      />
    </div>
  );
}
