import { GoogleGenAI } from '@google/genai';
import { config } from './config.ts';
import type { GroundedStatsResult } from './matchQueries.ts';

let geminiClient: GoogleGenAI | null = null;

function getGeminiClient(): GoogleGenAI | null {
  if (!config.geminiApiKey) return null;
  if (!geminiClient) {
    geminiClient = new GoogleGenAI({
      apiKey: config.geminiApiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return geminiClient;
}

async function callProviderText(systemInstruction: string, prompt: string): Promise<{ text: string; source: 'gemini' | 'groq' } | null> {
  if (config.aiProvider === 'fallback') return null;

  // Try Groq if explicitly selected and key available
  if (config.aiProvider === 'groq' && config.groqApiKey) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.groqApiKey}`,
        },
        body: JSON.stringify({
          model: 'llama-3.1-8b-instant',
          messages: [
            { role: 'system', content: systemInstruction },
            { role: 'user', content: prompt },
          ],
          temperature: 0.4,
          max_tokens: 180,
        }),
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (res.ok) {
        const data = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const text = data.choices?.[0]?.message?.content?.trim();
        if (text) return { text, source: 'groq' };
      }
    } catch {
      // fall through cleanly
    }
  }

  // Primary Gemini provider using @google/genai Interactions API
  const ai = getGeminiClient();
  if (ai) {
    try {
      const interaction = await Promise.race([
        ai.interactions.create({
          model: 'gemini-helium',
          input: prompt,
          system_instruction: systemInstruction,
          generation_config: { thinking_level: 'minimal' },
          store: false,
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('AI timeout')), 5500)
        ),
      ]);
      const text = interaction.output_text?.trim();
      if (text) return { text, source: 'gemini' };
    } catch {
      // fall through cleanly to deterministic fallback
    }
  }

  return null;
}

export interface DeliveryCommentaryInput {
  deliveryNumber: string; // e.g. "12.3"
  runsBatter: number;
  extras: number;
  extraType: string | null;
  totalRuns: number;
  wicket: boolean;
  wicketType: string | null;
}

function deterministicBallCommentary(d: DeliveryCommentaryInput): string {
  const tag = d.deliveryNumber;
  if (d.wicket) {
    const map: Record<string, string> = {
      bowled: `Timber! Crashes through the gate on ${tag} and shatters the stumps.`,
      caught: `In the air and safely pouched! Big breakthrough on ${tag}.`,
      lbw: `Pinned right in front on ${tag} — the finger goes straight up!`,
      'run out': `Direct hit! Brilliantly executed run out on ${tag} breaks the stand.`,
      stumped: `Smart work behind the pegs! Beat the batter in flight and stumped on ${tag}.`,
    };
    return map[d.wicketType ?? 'caught'] ?? `Wicket falls on ${tag}! Crucial strike with the ball.`;
  }
  if (d.extraType === 'wide') {
    return `Drifts down leg for a wide on ${tag} — one extra run added and the ball must be rebowled.`;
  }
  if (d.extraType === 'noball') {
    return d.runsBatter >= 4
      ? `No-ball cracked away for ${d.runsBatter} on ${tag}! ${d.totalRuns} added in total.`
      : `Overstepped on ${tag} — called a no-ball, extra run to the batting side.`;
  }
  if (d.extraType === 'legbye') {
    return `Clips the pad on ${tag} and they scamper through for a leg-bye.`;
  }
  if (d.runsBatter === 6) {
    return `Launched into the stands! Maximum on ${tag}, clean strike right out of the middle.`;
  }
  if (d.runsBatter === 4) {
    return `Crisp timing on ${tag}, racing across the outfield for a boundary four!`;
  }
  if (d.runsBatter === 3) {
    return `Placed into the deep gap on ${tag} — excellent running earns three.`;
  }
  if (d.runsBatter === 2) {
    return `Whipped neatly into the outfield on ${tag} for a comfortable brace.`;
  }
  if (d.runsBatter === 1) {
    return `Tucked into space on ${tag} for a crisp single, keeping strike rotating.`;
  }
  return `Dot ball on ${tag} — disciplined line builds pressure on the crease.`;
}

/**
 * Generates ONE short commentary line using ONLY current delivery facts.
 * Never receives unrelated match statistics.
 */
export async function generateBallCommentary(input: DeliveryCommentaryInput): Promise<{
  commentary: string;
  source: 'gemini' | 'groq' | 'fallback';
}> {
  const outcomeDescription = input.wicket
    ? `Wicket (${input.wicketType ?? 'out'}), batter runs: ${input.runsBatter}, total runs: ${input.totalRuns}`
    : input.extraType
    ? `Extra: ${input.extraType} (${input.extras} extra run), batter runs: ${input.runsBatter}, total runs: ${input.totalRuns}`
    : `Legal delivery, runs scored: ${input.totalRuns}`;

  const prompt = `Write one punchy cricket commentary sentence (max 20 words) for ONLY this delivery:\nDelivery: ${input.deliveryNumber}\nOutcome: ${outcomeDescription}\nDo NOT mention any player names, team names, scores, or match totals.`;

  const res = await callProviderText(
    'You are an electric T20 cricket commentator. Output exactly one short vivid sentence about the single delivery provided. Never invent player names, team names, scores, or statistics.',
    prompt
  );

  if (res) {
    const cleaned = res.text.replace(/^["']|["']$/g, '').split('\n')[0].trim();
    if (cleaned.length >= 6 && cleaned.length <= 240) {
      return { commentary: cleaned, source: res.source };
    }
  }

  return { commentary: deterministicBallCommentary(input), source: 'fallback' };
}

/**
 * Grounded Ask the Match answer formatter. Only supplies validated SQL results.
 */
export async function formatGroundedMatchAnswer(
  question: string,
  stats: GroundedStatsResult
): Promise<{
  answer: string;
  source: 'gemini' | 'groq' | 'fallback';
}> {
  if (!stats.available) {
    return { answer: stats.fallbackAnswer, source: 'fallback' };
  }

  const prompt = `User question: "${question}"\n\nVerified database facts (ONLY source of truth):\n${JSON.stringify(stats.facts, null, 2)}\n\nAnswer the question clearly in 1-2 sentences using ONLY the verified database facts above. Never invent or guess any extra number, name, or event.`;

  const res = await callProviderText(
    'You are Krikbuzz Live Match Analyst. Answer strictly using the verified database JSON facts provided. Never extrapolate, fabricate, or add numbers that are not in the facts. If facts are insufficient, clearly state the match data does not contain enough information.',
    prompt
  );

  if (res) {
    return { answer: res.text.trim(), source: res.source };
  }

  return { answer: stats.fallbackAnswer, source: 'fallback' };
}

// Deterministic rule-based moderation that blocks abuse/threats/harassment/hate
// while allowing legitimate cricket talk ("smash", "killed it", "dead rubber", "monster hit").
const BLOCK_PATTERNS: Array<{ reason: string; regex: RegExp }> = [
  {
    reason: 'Hate speech or derogatory slur detected.',
    regex: /\b(n[i1]gg[ae]r|f[a@]gg[o0]t|k[i1]ke|ch[i1]nk|sp[i1]c|r[e3]t[a@]rd|subhuman)\b/i,
  },
  {
    reason: 'Violent threat or incitement detected.',
    regex: /\b(i will kill you|i'?m going to kill you|gonna murder you|kill yourself|kys|hope you die|shoot you|stab you|bomb the stadium)\b/i,
  },
  {
    reason: 'Severe harassment or abusive language detected.',
    regex: /\b(f+u+c+k+ you|go to hell loser|bitch|cunt|whore|slut|motherf\w+|asshole|bastard)\b/i,
  },
  {
    reason: 'Personal insult or abusive language detected.',
    regex: /\b((you|u)(\s+are|\s+r|'?re)?\s+(such\s+)?(an?\s+)?(idiot|moron|loser|stupid|dumb)|piece of (shit|crap)|shut up|f[\W_]*u[\W_]*c[\W_]*k)/i,
  },
  {
    reason: 'Sexual harassment or explicit content detected.',
    regex: /\b(send nudes|suck my d|rape you|sexually assault|show your boobs)\b/i,
  },
  {
    reason: 'Abusive language detected.',
    regex: /\b(madar ?chod|beh?[ae]n ?chod|bhenchod|chutiy[ae]|bhosdi ?ke?|gaa?ndu|randi|harami|lanja(kodaka)?|dengey|dengutha|erripuk[au]|puku|modda)\b|मादरचोद|चूतिया|भेनचोद|बहनचोद|లంజ|పూకు|మొడ్డ/i,
  },
];

// Undo digit/symbol swaps such as "1d10t", only inside words that contain letters
function deobfuscate(text: string): string {
  const map: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '@': 'a', $: 's' };
  return text.replace(/\S+/g, (w) => (/[a-z]/i.test(w) ? w.replace(/[01345@$]/g, (c) => map[c]) : w));
}

export async function moderateChatMessage(text: string): Promise<{
  allowed: boolean;
  status: 'approved' | 'blocked';
  reason: string | null;
  source: 'gemini' | 'groq' | 'fallback';
}> {
  const normalized = text.trim();

  // Always enforce deterministic baseline safety rules first (fast & zero-bypass)
  for (const rule of BLOCK_PATTERNS) {
    if (rule.regex.test(normalized) || rule.regex.test(deobfuscate(normalized))) {
      return {
        allowed: false,
        status: 'blocked',
        reason: rule.reason,
        source: 'fallback',
      };
    }
  }

  // Optional AI moderation enhancement when provider key is configured
  if (config.aiProvider !== 'fallback' && (config.geminiApiKey || config.groqApiKey)) {
    const res = await callProviderText(
      'You are a strict chat moderator for a live cricket fan room. Allow normal enthusiastic cricket banter (including slang like "smash", "crushed", "killer yorker", "destroyed the bowler"). Block ONLY genuine hate speech, slurs, violent threats directed at people, severe personal abuse, or sexual harassment. Reply strictly with JSON: {"allowed":true,"reason":""} or {"allowed":false,"reason":"short reason"}.',
      `Message: ${JSON.stringify(normalized)}`
    );
    if (res) {
      try {
        const jsonMatch = res.text.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]) as { allowed?: boolean; reason?: string };
          if (parsed.allowed === false) {
            return {
              allowed: false,
              status: 'blocked',
              reason: parsed.reason?.trim() || 'Message violated community moderation guidelines.',
              source: res.source,
            };
          }
          if (parsed.allowed === true) {
            return {
              allowed: true,
              status: 'approved',
              reason: null,
              source: res.source,
            };
          }
        }
      } catch {
        // Ignore malformed AI moderation output and allow clean message
      }
    }
  }

  return {
    allowed: true,
    status: 'approved',
    reason: null,
    source: 'fallback',
  };
}

export interface InningsSummaryInput {
  innings: number;
  battingTeam: string;
  score: string;
  overs: string;
  runRate: number;
  topBatter: { name: string; runs: number; balls: number } | null;
  topBowler: { name: string; wickets: number; runsConceded: number; overs: string } | null;
  boundaries: { fours: number; sixes: number };
  extras: number;
}

/**
 * Generates exactly 3 grounded highlights when an innings concludes.
 */
export async function generateInningsHighlights(input: InningsSummaryInput): Promise<{
  highlights: string[];
  source: 'gemini' | 'groq' | 'fallback';
}> {
  const fallback = [
    `${input.battingTeam} finished innings ${input.innings} on ${input.score} in ${input.overs} overs (RR ${input.runRate.toFixed(2)}).`,
    input.topBatter
      ? `${input.topBatter.name} led the batting effort with ${input.topBatter.runs} runs off ${input.topBatter.balls} balls.`
      : `The innings featured ${input.boundaries.fours} fours and ${input.boundaries.sixes} sixes.`,
    input.topBowler && input.topBowler.wickets > 0
      ? `${input.topBowler.name} topped the bowling attack with ${input.topBowler.wickets}/${input.topBowler.runsConceded} in ${input.topBowler.overs} overs.`
      : `Total boundary count stood at ${input.boundaries.fours} fours, ${input.boundaries.sixes} sixes, and ${input.extras} extras.`,
  ];

  const prompt = `Summarize this completed cricket innings in EXACTLY 3 short factual bullet highlights (one per line, no markdown symbols, max 20 words each). Use ONLY these stored match facts:\n${JSON.stringify(input, null, 2)}`;

  const res = await callProviderText(
    'You are a cricket broadcast producer. Output strictly 3 plain-text highlight lines grounded exclusively in the provided JSON statistics. Never invent facts.',
    prompt
  );

  if (res) {
    const lines = res.text
      .split('\n')
      .map((l) => l.replace(/^[-*•\d.)\s]+/, '').trim())
      .filter((l) => l.length > 10)
      .slice(0, 3);
    if (lines.length === 3) {
      return { highlights: lines, source: res.source };
    }
  }

  return { highlights: fallback, source: 'fallback' };
}
