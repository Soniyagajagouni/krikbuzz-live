import React, { useState } from 'react';
import { Send, Loader2, Database } from 'lucide-react';
import { api, ApiError } from '../lib/api';

interface AskEntry {
  id: string;
  question: string;
  answer: string;
  grounded: boolean;
  intent: string;
  source: string;
}

const SUGGESTED_QUESTIONS = [
  'Who is the top scorer?',
  'How many wickets have fallen?',
  'What is the current run rate?',
  'How many runs did the team score in the last over?',
  'Who has taken the most wickets?',
];

export const AskMatchView: React.FC = () => {
  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<AskEntry[]>([]);

  const submitQuestion = async (q: string) => {
    const trimmed = q.trim();
    if (!trimmed) return;
    setError(null);
    setLoading(true);
    try {
      const res = await api.askMatch('demo', trimmed);
      setHistory((prev) => [
        ...prev,
        {
          id: `${Date.now()}-${prev.length}`,
          question: trimmed,
          answer: res.answer,
          grounded: res.grounded,
          intent: res.intent,
          source: res.source,
        },
      ]);
      setQuestion('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to query match data right now.');
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    submitQuestion(question);
  };

  return (
    <div className="space-y-6 pb-8">
      <section className="rounded-2xl border border-[#1F2E47] bg-[#0E1626] p-5 sm:p-7">
        <div className="border-b border-[#1F2E47] pb-4">
          <h1 className="font-display text-3xl font-bold text-[#F8FAFC]">Ask the Match</h1>
          <p className="mt-1 text-sm text-[#94A3B8]">
            Every answer is grounded strictly in stored database statistics. Unsupported questions
            are declined instead of fabricating numbers.
          </p>
        </div>

        <div className="mt-5">
          <p className="text-xs font-medium text-[#94A3B8]">Suggested questions</p>
          <div className="mt-2.5 flex flex-wrap gap-2">
            {SUGGESTED_QUESTIONS.map((q) => (
              <button
                key={q}
                type="button"
                disabled={loading}
                onClick={() => submitQuestion(q)}
                className="min-h-[38px] rounded-lg border border-[#1F2E47] bg-[#070D19] px-3.5 py-2 text-left text-xs font-medium text-[#CBD5E1] transition hover:border-[#00E676]/60 hover:text-[#00E676] disabled:opacity-50 cursor-pointer"
              >
                {q}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-6 space-y-4">
          {history.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[#1F2E47] bg-[#070D19]/50 p-8 text-center">
              <Database className="mx-auto h-6 w-6 text-[#64748B]" aria-hidden="true" />
              <p className="mt-2 text-sm text-[#94A3B8]">
                Select a suggested question above or ask about scores, wickets, run rate, overs, or
                extras.
              </p>
            </div>
          ) : (
            history.map((item) => (
              <div key={item.id} className="space-y-2 border-t border-[#1F2E47] pt-4 animate-kb-in">
                <p className="text-sm font-semibold text-[#F8FAFC]">{item.question}</p>
                <p className="text-sm leading-relaxed text-[#CBD5E1]">{item.answer}</p>
                <p className="text-xs text-[#64748B]">
                  {item.grounded ? 'Grounded in stored match data' : 'Insufficient stored match data'}
                  <span aria-hidden="true"> · </span>
                  <span className="font-mono-tabular">{item.intent}</span>
                </p>
              </div>
            ))
          )}
        </div>

        {error && (
          <div
            role="alert"
            className="mt-4 rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-2.5 text-sm text-red-200"
          >
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-6 flex gap-2">
          <label htmlFor="ask-match-input" className="sr-only">
            Ask a question about the match
          </label>
          <input
            id="ask-match-input"
            type="text"
            maxLength={300}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="Ask about top scorer, wickets, run rate, last over..."
            className="min-h-[46px] flex-1 rounded-lg border border-[#1F2E47] bg-[#070D19] px-3.5 text-sm text-[#F8FAFC] placeholder-[#64748B] focus:border-[#00E676] focus:outline-none focus:ring-1 focus:ring-[#00E676]"
          />
          <button
            type="submit"
            disabled={loading || !question.trim()}
            className="inline-flex min-h-[46px] min-w-[46px] items-center justify-center gap-2 rounded-lg bg-[#00E676] px-5 text-sm font-semibold text-[#070D19] transition hover:bg-[#00C853] disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            {loading ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Send className="h-4 w-4" aria-hidden="true" />
            )}
            <span className="hidden sm:inline">Ask</span>
          </button>
        </form>
      </section>
    </div>
  );
};
