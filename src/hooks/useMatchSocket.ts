import { useEffect, useRef, useState } from 'react';
import type {
  BallEvent,
  ChatMessage,
  InningsSummary,
  LeaderboardEntry,
  MatchDetail,
  SimulatorStatus,
} from '../types';

export type WsConnectionState = 'connecting' | 'live' | 'reconnecting' | 'offline';

interface MatchSocketHandlers {
  matchId: string;
  initialSince: number;
  onBall: (ball: BallEvent) => void;
  onCommentaryUpdate: (update: { id: string; seq: number; commentary: string; commentary_source: string }) => void;
  onMatchState: (match: MatchDetail) => void;
  onChat: (message: ChatMessage) => void;
  onLeaderboardUpdate: (entries: LeaderboardEntry[], over: number) => void;
  onInningsSummary: (summary: InningsSummary) => void;
  onSimulatorStatus: (status: SimulatorStatus) => void;
  onCycleReset: (match: MatchDetail) => void;
}

export function useMatchSocket(handlers: MatchSocketHandlers) {
  const [connectionState, setConnectionState] = useState<WsConnectionState>('connecting');
  const [lastSeq, setLastSeq] = useState(handlers.initialSince);
  const [replayedCount, setReplayedCount] = useState(0);

  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  const lastSeqRef = useRef(handlers.initialSince);
  const seenSeqsRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    if (handlers.initialSince > lastSeqRef.current) {
      lastSeqRef.current = handlers.initialSince;
      setLastSeq(handlers.initialSince);
    }
  }, [handlers.initialSince]);

  useEffect(() => {
    let closedByEffect = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let attempt = 0;

    const connect = () => {
      if (closedByEffect) return;
      if (!navigator.onLine) {
        setConnectionState('offline');
        return;
      }

      setConnectionState(attempt === 0 ? 'connecting' : 'reconnecting');

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${window.location.host}/ws?matchId=${encodeURIComponent(
        handlersRef.current.matchId
      )}&since=${lastSeqRef.current}`;

      try {
        ws = new WebSocket(url);
      } catch {
        scheduleReconnect();
        return;
      }

      ws.onopen = () => {
        attempt = 0;
        setConnectionState('live');
        pingTimer = window.setInterval(() => {
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping' }));
          }
        }, 15000);
      };

      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          if (!data || typeof data.type !== 'string') return;

          if (data.type === 'connected') {
            if (typeof data.replay_count === 'number' && data.replay_count > 0) {
              setReplayedCount((prev) => prev + data.replay_count);
            }
            return;
          }

          if (data.type === 'ball') {
            const seq = Number(data.seq);
            if (!Number.isFinite(seq)) return;
            if (seenSeqsRef.current.has(seq)) return;
            seenSeqsRef.current.add(seq);
            if (seq > lastSeqRef.current) {
              lastSeqRef.current = seq;
              setLastSeq(seq);
            }
            handlersRef.current.onBall(data as BallEvent);
            return;
          }

          if (data.type === 'commentary_update') {
            handlersRef.current.onCommentaryUpdate(data);
            return;
          }

          if (data.type === 'match_state' && data.match) {
            handlersRef.current.onMatchState(data.match as MatchDetail);
            return;
          }

          if (data.type === 'chat') {
            handlersRef.current.onChat(data as ChatMessage);
            return;
          }

          if (data.type === 'prediction_scored' && Array.isArray(data.leaderboard)) {
            handlersRef.current.onLeaderboardUpdate(data.leaderboard, Number(data.over || 0));
            return;
          }

          if (data.type === 'innings_summary') {
            handlersRef.current.onInningsSummary(data as InningsSummary);
            return;
          }

          if (data.type === 'simulator_status') {
            handlersRef.current.onSimulatorStatus(data as SimulatorStatus);
            return;
          }

          if (data.type === 'cycle_reset' && data.match) {
            handlersRef.current.onCycleReset(data.match as MatchDetail);
            return;
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onclose = () => {
        if (pingTimer !== null) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        if (!closedByEffect) {
          scheduleReconnect();
        }
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    const scheduleReconnect = () => {
      if (closedByEffect) return;
      attempt += 1;
      const delay = Math.min(8000, 600 * Math.pow(1.6, attempt));
      setConnectionState(navigator.onLine ? 'reconnecting' : 'offline');
      reconnectTimer = window.setTimeout(connect, delay);
    };

    const onOnline = () => {
      if (ws?.readyState !== WebSocket.OPEN) {
        if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
        connect();
      }
    };

    const onOffline = () => {
      setConnectionState('offline');
    };

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    connect();

    return () => {
      closedByEffect = true;
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      if (pingTimer !== null) window.clearInterval(pingTimer);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [handlers.matchId]);

  return { connectionState, lastSeq, replayedCount };
}
