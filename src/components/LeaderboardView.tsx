import React from 'react';
import { ArrowDown, ArrowUp, Minus, Trophy } from 'lucide-react';
import type { LeaderboardEntry, User } from '../types';

interface LeaderboardViewProps {
  entries: LeaderboardEntry[];
  user: User | null;
  onGoToPredictions: () => void;
}

export const LeaderboardView: React.FC<LeaderboardViewProps> = ({
  entries,
  user,
  onGoToPredictions,
}) => {
  const myEntry = user ? entries.find((e) => e.user_id === user.id) : null;

  return (
    <div className="space-y-6 pb-8">
      <section className="rounded-2xl border border-[#1F2E47] bg-[#0E1626] p-5 sm:p-7">
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#1F2E47] pb-4">
          <div>
            <h1 className="font-display text-3xl font-bold text-[#F8FAFC]">Live leaderboard</h1>
            <p className="mt-1 text-sm text-[#94A3B8]">
              Updated automatically after every completed over. Ties share rank (exact &amp; correct picks break ties).
            </p>
          </div>
          {myEntry && (
            <div className="text-right">
              <p className="text-xs text-[#94A3B8]">Your position</p>
              <p className="font-display text-2xl font-bold tabular-nums text-[#00E676]">
                #{myEntry.rank} · {myEntry.total_points} pts
              </p>
            </div>
          )}
        </div>

        {entries.length === 0 ? (
          <div className="py-12 text-center">
            <Trophy className="mx-auto h-8 w-8 text-[#64748B]" aria-hidden="true" />
            <p className="mt-3 text-sm text-[#CBD5E1]">No predictions scored on the board yet.</p>
            <p className="mt-1 text-xs text-[#94A3B8]">
              Lock a prediction for the upcoming over to claim the top spot.
            </p>
            <button
              type="button"
              onClick={onGoToPredictions}
              className="mt-5 inline-flex min-h-[42px] items-center justify-center rounded-lg bg-[#00E676] px-5 py-2 text-sm font-semibold text-[#070D19] transition hover:bg-[#00C853] cursor-pointer"
            >
              Make a prediction
            </button>
          </div>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-[#1F2E47] text-xs font-medium text-[#94A3B8]">
                  <th className="py-2.5 pr-3 font-medium">Rank</th>
                  <th className="px-2 py-2.5 font-medium">Fan</th>
                  <th className="px-2 py-2.5 text-right font-medium">Correct</th>
                  <th className="px-2 py-2.5 text-right font-medium">Exact</th>
                  <th className="py-2.5 pl-2 text-right font-medium">Points</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1F2E47]/60">
                {entries.map((entry) => {
                  const isMe = user?.id === entry.user_id;
                  return (
                    <tr
                      key={entry.user_id}
                      className={isMe ? 'bg-[#00E676]/8' : 'hover:bg-[#142038]/40'}
                    >
                      <td className="py-3 pr-3 font-mono-tabular">
                        <div className="flex items-center gap-2">
                          <span
                            className={`font-semibold ${
                              entry.rank === 1 ? 'text-[#00E676]' : 'text-[#F8FAFC]'
                            }`}
                          >
                            {entry.rank}
                          </span>
                          <span
                            className="inline-flex items-center text-xs"
                            title={
                              entry.rank_change > 0
                                ? `Up ${entry.rank_change}`
                                : entry.rank_change < 0
                                ? `Down ${Math.abs(entry.rank_change)}`
                                : 'No change'
                            }
                          >
                            {entry.rank_change > 0 ? (
                              <ArrowUp className="h-3.5 w-3.5 text-[#00E676]" aria-label={`Up ${entry.rank_change}`} />
                            ) : entry.rank_change < 0 ? (
                              <ArrowDown className="h-3.5 w-3.5 text-red-400" aria-label={`Down ${Math.abs(entry.rank_change)}`} />
                            ) : (
                              <Minus className="h-3.5 w-3.5 text-[#64748B]" aria-label="Unchanged" />
                            )}
                          </span>
                        </div>
                      </td>
                      <td className="px-2 py-3">
                        <span className="font-medium text-[#F8FAFC]">{entry.name}</span>
                        {isMe && (
                          <span className="ml-2 text-xs text-[#00E676]">You</span>
                        )}
                      </td>
                      <td className="px-2 py-3 text-right font-mono-tabular text-[#CBD5E1]">
                        {entry.correct_predictions}/{entry.scored_predictions}
                      </td>
                      <td className="px-2 py-3 text-right font-mono-tabular text-[#CBD5E1]">
                        {entry.exact_predictions}
                      </td>
                      <td className="py-3 pl-2 text-right font-mono-tabular text-base font-semibold text-[#F8FAFC]">
                        {entry.total_points}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};
