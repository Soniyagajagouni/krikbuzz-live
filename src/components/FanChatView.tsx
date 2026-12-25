import React, { useEffect, useRef, useState } from 'react';
import { Send, Loader2, ShieldAlert, Clock } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import type { ChatMessage, User } from '../types';

interface FanChatViewProps {
  messages: ChatMessage[];
  token: string | null;
  user: User | null;
  onOpenAuth: () => void;
  onMessageAccepted: (msg: ChatMessage) => void;
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'F';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export const FanChatView: React.FC<FanChatViewProps> = ({
  messages,
  token,
  user,
  onOpenAuth,
  onMessageAccepted,
}) => {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<{ kind: 'moderation' | 'rate' | 'general'; message: string } | null>(null);
  const listEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    listEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token || !text.trim()) return;
    setError(null);
    setSending(true);
    try {
      const res = await api.sendChat('demo', token, text.trim());
      onMessageAccepted(res.message);
      setText('');
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 422) {
          setError({ kind: 'moderation', message: err.message });
        } else if (err.status === 429) {
          setError({ kind: 'rate', message: err.message });
        } else {
          setError({ kind: 'general', message: err.message });
        }
      } else {
        setError({ kind: 'general', message: 'Unable to send message right now.' });
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <section className="flex flex-col rounded-2xl border border-[#1F2E47] bg-[#0E1626] min-h-[540px] max-h-[76vh]">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2E47] px-5 py-4">
        <div>
          <h1 className="font-display text-3xl font-bold text-[#F8FAFC]">Live fan chat</h1>
          <p className="text-xs text-[#94A3B8]">
            Moderated room · Max 5 messages per 10 seconds
          </p>
        </div>
        <span className="font-mono-tabular text-xs text-[#94A3B8]">
          {messages.length} messages
        </span>
      </header>

      <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4" aria-live="polite">
        {messages.length === 0 ? (
          <div className="flex h-full min-h-[240px] items-center justify-center text-center text-sm text-[#94A3B8]">
            No messages yet. Start the matchday conversation!
          </div>
        ) : (
          messages.map((msg) => {
            const isMine = user?.id === msg.user_id;
            const timeLabel = new Date(msg.created_at).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
            });
            return (
              <div
                key={msg.id}
                className={`flex items-start gap-3 animate-kb-in ${
                  isMine ? 'flex-row-reverse' : ''
                }`}
              >
                <div
                  className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full border text-xs font-semibold ${
                    msg.user_role === 'admin'
                      ? 'border-[#00E676]/60 bg-[#00E676]/15 text-[#00E676]'
                      : 'border-[#1F2E47] bg-[#070D19] text-[#CBD5E1]'
                  }`}
                  aria-hidden="true"
                >
                  {getInitials(msg.user_name)}
                </div>

                <div className={`max-w-[78%] ${isMine ? 'text-right' : ''}`}>
                  <div
                    className={`flex items-center gap-2 text-xs text-[#94A3B8] ${
                      isMine ? 'justify-end' : ''
                    }`}
                  >
                    <span className="font-medium text-[#CBD5E1]">{msg.user_name}</span>
                    {msg.user_role === 'admin' && (
                      <span className="text-[#00E676]">Admin</span>
                    )}
                    <span aria-hidden="true">·</span>
                    <span className="font-mono-tabular">{timeLabel}</span>
                  </div>
                  <div
                    className={`mt-1 inline-block rounded-xl border px-3.5 py-2 text-left text-sm leading-relaxed ${
                      isMine
                        ? 'border-[#00E676]/40 bg-[#00E676]/12 text-[#F8FAFC]'
                        : 'border-[#1F2E47] bg-[#070D19] text-[#E2E8F0]'
                    }`}
                  >
                    {msg.text}
                  </div>
                </div>
              </div>
            );
          })
        )}
        <div ref={listEndRef} />
      </div>

      <div className="border-t border-[#1F2E47] p-4">
        {error && (
          <div
            role="alert"
            className={`mb-3 flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-xs ${
              error.kind === 'moderation'
                ? 'border-red-500/40 bg-red-500/10 text-red-200'
                : error.kind === 'rate'
                ? 'border-amber-500/40 bg-amber-500/10 text-amber-200'
                : 'border-red-500/40 bg-red-500/10 text-red-200'
            }`}
          >
            {error.kind === 'rate' ? (
              <Clock className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
            ) : (
              <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
            )}
            <span>
              {error.kind === 'moderation' && <strong>Message blocked: </strong>}
              {error.message}
            </span>
          </div>
        )}

        {user && token ? (
          <form onSubmit={handleSubmit} className="flex gap-2">
            <label htmlFor="fan-chat-input" className="sr-only">
              Write a chat message
            </label>
            <input
              id="fan-chat-input"
              type="text"
              maxLength={400}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="React to the latest delivery..."
              className="min-h-[44px] flex-1 rounded-lg border border-[#1F2E47] bg-[#070D19] px-3.5 text-sm text-[#F8FAFC] placeholder-[#64748B] focus:border-[#00E676] focus:outline-none focus:ring-1 focus:ring-[#00E676]"
            />
            <button
              type="submit"
              disabled={sending || !text.trim()}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-2 rounded-lg bg-[#00E676] px-4 text-sm font-semibold text-[#070D19] transition hover:bg-[#00C853] disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              {sending ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Send className="h-4 w-4" aria-hidden="true" />
              )}
              <span className="hidden sm:inline">Send</span>
            </button>
          </form>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-[#94A3B8]">Sign in as a fan to post in live chat.</p>
            <button
              type="button"
              onClick={onOpenAuth}
              className="min-h-[40px] rounded-lg bg-[#00E676] px-4 text-sm font-semibold text-[#070D19] transition hover:bg-[#00C853] cursor-pointer"
            >
              Sign in
            </button>
          </div>
        )}
      </div>
    </section>
  );
};
