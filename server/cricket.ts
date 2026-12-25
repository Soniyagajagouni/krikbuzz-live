export type PredictionBucket = '0-5' | '6-10' | '11+';
export type ExtraType = 'wide' | 'noball' | 'bye' | 'legbye' | null;
export type WicketType = 'bowled' | 'caught' | 'lbw' | 'run out' | 'stumped' | null;

export const TEAM_A = {
  name: 'Mumbai Mariners',
  short: 'MUM',
  primary: '#00E676',
  secondary: '#0EA5E9',
  batters: [
    'R. Deshmukh',
    'A. Kulkarni',
    'S. Nair',
    'V. Malhotra',
    'K. Iyer',
    'D. Joshi',
    'P. Shetty',
    'N. Rao',
    'M. Patil',
    'T. Gokhale',
    'H. Sawant',
  ],
  bowlers: ['M. Patil', 'T. Gokhale', 'H. Sawant', 'P. Shetty', 'N. Rao'],
};

export const TEAM_B = {
  name: 'Bengaluru Strikers',
  short: 'BLR',
  primary: '#38BDF8',
  secondary: '#F59E0B',
  batters: [
    'K. Reddy',
    'J. Menon',
    'R. Verma',
    'A. Gowda',
    'S. Subramanian',
    'N. Hegde',
    'D. Karthik',
    'Y. Chahal',
    'B. Kumar',
    'S. Ahmed',
    'R. Prasad',
  ],
  bowlers: ['B. Kumar', 'S. Ahmed', 'R. Prasad', 'Y. Chahal', 'D. Karthik'],
};

export const PREDICTION_BUCKETS: PredictionBucket[] = ['0-5', '6-10', '11+'];

/**
 * Format overs strictly using integer arithmetic (never floating point).
 */
export function formatOvers(legalBalls: number): string {
  const safeBalls = Math.max(0, Math.floor(legalBalls));
  const completed = Math.floor(safeBalls / 6);
  const remainder = safeBalls % 6;
  return `${completed}.${remainder}`;
}

/**
 * Format match score string: "runs/wickets".
 */
export function formatScore(runs: number, wickets: number): string {
  return `${runs}/${wickets}`;
}

/**
 * Compute run rate: total runs / (legal balls / 6) rounded to 2 decimal places.
 */
export function calculateRunRate(totalRuns: number, legalBalls: number): number {
  if (legalBalls <= 0) return 0;
  return Math.round(((totalRuns * 6) / legalBalls) * 100) / 100;
}

/**
 * Compute required run rate in the second innings.
 */
export function calculateRequiredRunRate(
  target: number | null,
  totalRuns: number,
  legalBalls: number,
  maxOvers = 20
): number | null {
  if (target === null) return null;
  const remainingRuns = Math.max(0, target - totalRuns);
  const remainingBalls = Math.max(0, maxOvers * 6 - legalBalls);
  if (remainingRuns === 0) return 0;
  if (remainingBalls === 0) return null;
  return Math.round(((remainingRuns * 6) / remainingBalls) * 100) / 100;
}

/**
 * Determine bucket for total runs scored in an over (including extras).
 */
export function getRunsBucket(overRuns: number): PredictionBucket {
  if (overRuns <= 5) return '0-5';
  if (overRuns <= 10) return '6-10';
  return '11+';
}

/**
 * Score a prediction against actual runs in the over:
 * - Exact bucket: 10 points
 * - Adjacent bucket: 3 points
 * - Otherwise: 0 points
 */
export function scorePrediction(predicted: PredictionBucket, actualRuns: number): {
  actualBucket: PredictionBucket;
  points: number;
} {
  const actualBucket = getRunsBucket(actualRuns);
  if (predicted === actualBucket) {
    return { actualBucket, points: 10 };
  }
  const idxP = PREDICTION_BUCKETS.indexOf(predicted);
  const idxA = PREDICTION_BUCKETS.indexOf(actualBucket);
  if (Math.abs(idxP - idxA) === 1) {
    return { actualBucket, points: 3 };
  }
  return { actualBucket, points: 0 };
}

/**
 * Return the next 1-based over number that is strictly open for predictions.
 * An over starts as soon as its first delivery is bowled (legalBalls >= (over - 1) * 6).
 */
export function getCurrentOverNumber(legalBalls: number): number {
  return Math.floor(legalBalls / 6) + 1;
}

export function hasOverStarted(overNumber: number, currentLegalBalls: number, currentInnings: number, targetInnings: number): boolean {
  if (targetInnings < currentInnings) return true;
  if (targetInnings > currentInnings) return false;
  // Over N starts when legalBalls >= (N - 1) * 6 (or if over 1 already has a legal or illegal ball bowled — checked separately in DB)
  return currentLegalBalls > (overNumber - 1) * 6;
}

export interface DeliveryOutcome {
  runsBatter: number;
  extras: number;
  extraType: ExtraType;
  totalRuns: number;
  wicket: boolean;
  wicketType: WicketType;
  isLegal: boolean;
  label: string;
}

/**
 * Weighted realistic T20 cricket delivery generator.
 */
export function generateRealisticDelivery(overNumber: number, wickets: number, rand = Math.random()): DeliveryOutcome {
  const isPowerplay = overNumber <= 6;
  const isDeath = overNumber >= 16;

  // Slightly higher wicket risk in death overs or powerplay, lower when 8+ down
  const wicketProb = wickets >= 8 ? 0.045 : isDeath ? 0.075 : isPowerplay ? 0.055 : 0.048;
  const wideProb = isDeath ? 0.045 : 0.032;
  const noballProb = 0.015;
  const legbyeProb = 0.018;
  const sixProb = isDeath ? 0.11 : isPowerplay ? 0.065 : 0.055;
  const fourProb = isDeath ? 0.15 : isPowerplay ? 0.14 : 0.10;
  const twoProb = 0.09;
  const threeProb = 0.015;
  const singleProb = 0.31;

  let cursor = 0;

  cursor += wicketProb;
  if (rand < cursor) {
    const types: WicketType[] = ['caught', 'bowled', 'lbw', 'caught', 'caught', 'run out', 'stumped'];
    const wicketType = types[Math.floor((rand / wicketProb) * types.length)] ?? 'caught';
    const isRunOut = wicketType === 'run out';
    const runsBatter = isRunOut && rand < wicketProb * 0.3 ? 1 : 0;
    return {
      runsBatter,
      extras: 0,
      extraType: null,
      totalRuns: runsBatter,
      wicket: true,
      wicketType,
      isLegal: true,
      label: `W (${wicketType})`,
    };
  }

  cursor += wideProb;
  if (rand < cursor) {
    return {
      runsBatter: 0,
      extras: 1,
      extraType: 'wide',
      totalRuns: 1,
      wicket: false,
      wicketType: null,
      isLegal: false,
      label: '1wd',
    };
  }

  cursor += noballProb;
  if (rand < cursor) {
    const bonusRuns = rand < cursor - noballProb * 0.3 ? 0 : 4;
    return {
      runsBatter: bonusRuns,
      extras: 1,
      extraType: 'noball',
      totalRuns: 1 + bonusRuns,
      wicket: false,
      wicketType: null,
      isLegal: false,
      label: bonusRuns > 0 ? `${bonusRuns + 1}nb` : '1nb',
    };
  }

  cursor += legbyeProb;
  if (rand < cursor) {
    return {
      runsBatter: 0,
      extras: 1,
      extraType: 'legbye',
      totalRuns: 1,
      wicket: false,
      wicketType: null,
      isLegal: true,
      label: '1lb',
    };
  }

  cursor += sixProb;
  if (rand < cursor) {
    return {
      runsBatter: 6,
      extras: 0,
      extraType: null,
      totalRuns: 6,
      wicket: false,
      wicketType: null,
      isLegal: true,
      label: '6',
    };
  }

  cursor += fourProb;
  if (rand < cursor) {
    return {
      runsBatter: 4,
      extras: 0,
      extraType: null,
      totalRuns: 4,
      wicket: false,
      wicketType: null,
      isLegal: true,
      label: '4',
    };
  }

  cursor += threeProb;
  if (rand < cursor) {
    return {
      runsBatter: 3,
      extras: 0,
      extraType: null,
      totalRuns: 3,
      wicket: false,
      wicketType: null,
      isLegal: true,
      label: '3',
    };
  }

  cursor += twoProb;
  if (rand < cursor) {
    return {
      runsBatter: 2,
      extras: 0,
      extraType: null,
      totalRuns: 2,
      wicket: false,
      wicketType: null,
      isLegal: true,
      label: '2',
    };
  }

  cursor += singleProb;
  if (rand < cursor) {
    return {
      runsBatter: 1,
      extras: 0,
      extraType: null,
      totalRuns: 1,
      wicket: false,
      wicketType: null,
      isLegal: true,
      label: '1',
    };
  }

  return {
    runsBatter: 0,
    extras: 0,
    extraType: null,
    totalRuns: 0,
    wicket: false,
    wicketType: null,
    isLegal: true,
    label: '0',
  };
}

export function getBattingTeam(innings: number) {
  return innings === 1 ? TEAM_A : TEAM_B;
}

export function getBowlingTeam(innings: number) {
  return innings === 1 ? TEAM_B : TEAM_A;
}

export interface CreaseState {
  striker: string;
  nonStriker: string;
  bowler: string;
  nextBatterIndex: number;
}

/**
 * Derive current striker, non-striker, and bowler deterministically from stored balls
 * in the current innings so server restarts preserve crease state with zero drift.
 */
export function deriveCreaseState(
  innings: number,
  inningsBalls: Array<{
    over_number: number;
    batsman: string;
    bowler: string;
    runs_batter: number;
    extras: number;
    extra_type: string | null;
    wicket: number;
    is_legal: number;
  }>,
  currentLegalBalls: number
): CreaseState {
  const batting = getBattingTeam(innings);
  const bowling = getBowlingTeam(innings);

  let strikerIdx = 0;
  let nonStrikerIdx = 1;
  let nextBatterIdx = 2;

  let legalSoFar = 0;
  for (const ball of inningsBalls) {
    // Rotate strike on odd batter runs or odd bye/legbye
    const runningRuns =
      ball.extra_type === 'bye' || ball.extra_type === 'legbye'
        ? ball.extras
        : ball.runs_batter;

    if (ball.wicket === 1) {
      if (nextBatterIdx < batting.batters.length) {
        strikerIdx = nextBatterIdx;
        nextBatterIdx += 1;
      }
    } else if (runningRuns % 2 === 1) {
      const tmp = strikerIdx;
      strikerIdx = nonStrikerIdx;
      nonStrikerIdx = tmp;
    }

    if (ball.is_legal === 1) {
      legalSoFar += 1;
      if (legalSoFar % 6 === 0) {
        const tmp = strikerIdx;
        strikerIdx = nonStrikerIdx;
        nonStrikerIdx = tmp;
      }
    }
  }

  const currentOverIndex = Math.floor(currentLegalBalls / 6);
  const bowler = bowling.bowlers[currentOverIndex % bowling.bowlers.length];

  return {
    striker: batting.batters[strikerIdx] ?? batting.batters[0],
    nonStriker: batting.batters[nonStrikerIdx] ?? batting.batters[1],
    bowler,
    nextBatterIndex: nextBatterIdx,
  };
}
