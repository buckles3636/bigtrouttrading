import Decimal from 'decimal.js';
import { canonicalLegs, optionSymbol, type KalshiLeg } from '../shared/instruments.ts';
import { betToContracts } from '../shared/trade-entry.ts';
import { futuresProducts } from './coinbase-futures.ts';
import { config } from './config.ts';
import {
  findKalshiCandidates,
  normText,
  textMatchesName,
  type KalshiCandidate,
  type KalshiSearchDeps,
} from './kalshi-search.ts';
import { buildLegInstrument, type Event, type Instrument } from './ledger.ts';
import {
  pickCandidateContract,
  type ExtractedLeg,
  type ExtractedTrade,
  type OpenAIOptions,
} from './screenshot-ai.ts';

export type LineChoice = {
  main: KalshiCandidate;
  tie: KalshiCandidate | null;
  matchQuality: 'exact' | 'closest';
  closestNote: string | null;
};

const isIntegerLine = (n: number) => Math.abs(n - Math.round(n)) < 1e-9;

function formatLine(n: number) {
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2)));
}

/**
 * Deterministic Kalshi line selector & tie-breaker:
 * - Exact half-point line -> exact match
 * - Exact whole-number line with adjacent .5 contracts (same event + custom_strike) -> main + tie (exact)
 * - Otherwise nearest line in the same direction; on equal distance, take the stricter line
 *   with the same winning condition (higher floor_strike for YES, lower floor_strike for NO).
 */
export function selectLineCandidate(
  candidates: readonly KalshiCandidate[],
  targetLine: number,
  outcome: 'yes' | 'no',
  betLabelForNote?: string,
): LineChoice | null {
  const eligible = candidates.filter(
    (c) => c.strikeType === 'greater' && c.floorStrike !== null && Number.isFinite(c.floorStrike),
  );
  if (!eligible.length) return null;

  // 1. Exact half-point match.
  const exact = eligible.find((c) => Math.abs(c.floorStrike! - targetLine) < 1e-9);
  if (exact) return { main: exact, tie: null, matchQuality: 'exact', closestNote: null };

  // 2. Exact whole-number line paired with tie contract (same event + custom_strike).
  if (isIntegerLine(targetLine)) {
    const n = Math.round(targetLine);
    const mainStrike = outcome === 'yes' ? n + 0.5 : n - 0.5;
    const tieStrike = outcome === 'yes' ? n - 0.5 : n + 0.5;
    const mainCand = eligible.find((c) => Math.abs(c.floorStrike! - mainStrike) < 1e-9);
    if (mainCand) {
      const tieCand = eligible.find(
        (c) =>
          Math.abs(c.floorStrike! - tieStrike) < 1e-9 &&
          c.eventTicker === mainCand.eventTicker &&
          JSON.stringify(c.customStrike ?? null) === JSON.stringify(mainCand.customStrike ?? null),
      );
      if (tieCand) {
        return { main: mainCand, tie: tieCand, matchQuality: 'exact', closestNote: null };
      }
    }
  }

  // 3. Closest match with equal-distance tie-break toward the same winning condition.
  const sorted = [...eligible].sort((a, b) => {
    const da = Math.abs(a.floorStrike! - targetLine);
    const db = Math.abs(b.floorStrike! - targetLine);
    if (Math.abs(da - db) > 1e-9) return da - db;
    // Equal distance: YES -> higher floor_strike (stricter); NO -> lower floor_strike (stricter).
    return outcome === 'yes' ? b.floorStrike! - a.floorStrike! : a.floorStrike! - b.floorStrike!;
  });
  const best = sorted[0];
  const note = `Closest match: over ${formatLine(best.floorStrike!)} (${outcome.toUpperCase()}) instead of ${betLabelForNote || formatLine(targetLine)}`;
  return { main: best, tie: null, matchQuality: 'closest', closestNote: note };
}

export type MatchedLegResult = {
  bet: string;
  matchQuality: 'exact' | 'closest' | 'none';
  closestNote: string | null;
  ticker: string | null;
  outcome: 'yes' | 'no' | null;
  title: string | null;
  yesAsk: string | null;
  noAsk: string | null;
  yesBid: string | null;
  noBid: string | null;
  tie: { ticker: string; outcome: 'yes' | 'no'; title: string } | null;
  alternatives: {
    ticker: string;
    title: string;
    yesLabel: string;
    yesAsk: string | null;
    noAsk: string | null;
  }[];
};

export type ReviewTradeCard = {
  id: string;
  selected: boolean;
  action: 'buy' | 'sell';
  kind: 'stock' | 'etf' | 'option' | 'crypto' | 'perp' | 'prediction' | 'custom';
  platform: string;
  bet: string | null;
  matchQuality: 'exact' | 'closest' | 'none';
  closestNote: string | null;
  instrument: Instrument | null;
  quantity: string;
  price: string;
  fee: string;
  stake: string;
  payout: string;
  odds: string;
  executedAt: string;
  livePrice: string | null;
  liveSource: string | null;
  status: 'open' | 'won' | 'lost' | 'cashed_out' | null;
  bonusBet: boolean;
  alreadyDecided: boolean;
  warnings: string[];
  missingFields: string[];
  legs: MatchedLegResult[];
  alternatives: {
    ticker: string;
    title: string;
    yesLabel: string;
    yesAsk: string | null;
    noAsk: string | null;
  }[];
  prefill: {
    kind: string;
    symbol: string;
    side: 'buy' | 'sell';
    price: string;
    quantity: string;
    platform: string;
    optionExpiry?: string;
    optionStrike?: string;
    optionType?: string;
  };
};

function describeExtractedLeg(leg: ExtractedLeg): string {
  if (leg.exactWording) return leg.exactWording;
  if (leg.market === 'spread' && leg.pickedTeamOrPlayer && leg.line !== null)
    return `${leg.pickedTeamOrPlayer} ${leg.line > 0 ? '+' : ''}${leg.line}`;
  if ((leg.market === 'total' || leg.market === 'team_total') && leg.overUnder && leg.line !== null)
    return `${leg.pickedTeamOrPlayer ? leg.pickedTeamOrPlayer + ' ' : ''}${leg.overUnder === 'over' ? 'Over' : 'Under'} ${leg.line}`;
  if (leg.market === 'player_stat' && leg.pickedTeamOrPlayer && leg.line !== null)
    return `${leg.pickedTeamOrPlayer} ${leg.overUnder === 'under' ? 'Under' : 'Over'} ${leg.line} ${leg.stat || ''}`.trim();
  if (leg.pickedTeamOrPlayer) return leg.pickedTeamOrPlayer;
  return leg.symbol || 'Bet';
}

function toAlt(c: KalshiCandidate) {
  return {
    ticker: c.ticker,
    title: c.title,
    yesLabel: c.yesLabel,
    yesAsk: c.yesAsk,
    noAsk: c.noAsk,
  };
}

function filterCandidatesForTeam(
  candidates: readonly KalshiCandidate[],
  team: string,
  otherTeams: readonly string[],
): KalshiCandidate[] {
  const exactMatches = candidates.filter((c) => {
    const hay = `${c.title} ${c.yesLabel}`;
    return textMatchesName(hay, team);
  });
  if (exactMatches.length) return exactMatches;
  // If opponent is known and candidates have exactly two teams, exclude opponent matches.
  if (otherTeams.length) {
    const excluding = candidates.filter((c) => {
      const hay = `${c.title} ${c.yesLabel}`;
      return !otherTeams.some((o) => textMatchesName(hay, o));
    });
    if (excluding.length) return excluding;
  }
  return [];
}

function matchKalshiDeterministically(
  leg: ExtractedLeg,
  candidates: readonly KalshiCandidate[],
):
  | { choice: LineChoice; outcome: 'yes' | 'no' }
  | { winner: KalshiCandidate; outcome: 'yes' | 'no' }
  | null {
  if (!candidates.length) return null;

  // 1. Direct Kalshi ticker match.
  if (leg.symbol) {
    const sym = leg.symbol.trim().toUpperCase();
    const direct = candidates.find((c) => c.ticker === sym);
    if (direct && (leg.side === 'yes' || leg.side === 'no')) {
      return { winner: direct, outcome: leg.side };
    }
  }

  // 2. Spread bet (negative = favorite YES; positive = opponent NO).
  if (leg.market === 'spread' && leg.line !== null && leg.pickedTeamOrPlayer) {
    const spreadCands = candidates.filter(
      (c) => c.strikeType === 'greater' && c.floorStrike !== null,
    );
    if (spreadCands.length) {
      const others = leg.teamsOrPlayer.filter(
        (t) => normText(t) !== normText(leg.pickedTeamOrPlayer!),
      );
      if (leg.line < 0) {
        const teamCands = filterCandidatesForTeam(spreadCands, leg.pickedTeamOrPlayer, others);
        const picked = selectLineCandidate(
          teamCands,
          Math.abs(leg.line),
          'yes',
          `${leg.pickedTeamOrPlayer} ${leg.line}`,
        );
        if (picked) return { choice: picked, outcome: 'yes' };
      } else if (leg.line > 0) {
        // Underdog +X: opponent does NOT win by over X -> opponent's contract NO.
        const opp = others[0];
        const oppCands = opp
          ? filterCandidatesForTeam(spreadCands, opp, [leg.pickedTeamOrPlayer])
          : spreadCands.filter(
              (c) => !textMatchesName(`${c.title} ${c.yesLabel}`, leg.pickedTeamOrPlayer!),
            );
        const picked = selectLineCandidate(
          oppCands,
          Math.abs(leg.line),
          'no',
          `${leg.pickedTeamOrPlayer} +${leg.line}`,
        );
        if (picked) return { choice: picked, outcome: 'no' };
      }
    }
  }

  // 3. Total / team total / player stat with numeric line and over/under.
  if (
    (leg.market === 'total' || leg.market === 'team_total' || leg.market === 'player_stat') &&
    leg.line !== null &&
    leg.overUnder
  ) {
    let pool = candidates.filter((c) => c.strikeType === 'greater' && c.floorStrike !== null);
    if ((leg.market === 'team_total' || leg.market === 'player_stat') && leg.pickedTeamOrPlayer) {
      pool = pool.filter((c) =>
        textMatchesName(`${c.title} ${c.yesLabel}`, leg.pickedTeamOrPlayer!),
      );
    }
    if (pool.length) {
      const outcome: 'yes' | 'no' = leg.overUnder === 'under' ? 'no' : 'yes';
      const picked = selectLineCandidate(
        pool,
        Math.abs(leg.line),
        outcome,
        `${leg.overUnder} ${leg.line}`,
      );
      if (picked) return { choice: picked, outcome };
    }
  }

  // 4. Winner / moneyline bet where exactly one candidate matches the picked team.
  if ((!leg.market || leg.market === 'winner') && leg.pickedTeamOrPlayer) {
    const teamMatches = candidates.filter(
      (c) =>
        c.floorStrike === null &&
        textMatchesName(`${c.yesLabel} ${c.title}`, leg.pickedTeamOrPlayer!),
    );
    if (teamMatches.length === 1) {
      return { winner: teamMatches[0], outcome: leg.side === 'no' ? 'no' : 'yes' };
    }
  }

  return null;
}

export async function matchKalshiLeg(
  leg: ExtractedLeg,
  deps: KalshiSearchDeps & { openai?: OpenAIOptions } = {},
): Promise<MatchedLegResult> {
  const betText = describeExtractedLeg(leg);
  const candidates = await findKalshiCandidates(leg, deps);
  const alts = candidates.slice(0, 12).map(toAlt);
  if (!candidates.length) {
    return {
      bet: betText,
      matchQuality: 'none',
      closestNote: null,
      ticker: null,
      outcome: null,
      title: null,
      yesAsk: null,
      noAsk: null,
      yesBid: null,
      noBid: null,
      tie: null,
      alternatives: [],
    };
  }

  // Step 3a: deterministic match when code alone can decide (skips second AI call).
  const det = matchKalshiDeterministically(leg, candidates);
  if (det) {
    if ('winner' in det) {
      return {
        bet: betText,
        matchQuality: 'exact',
        closestNote: null,
        ticker: det.winner.ticker,
        outcome: det.outcome,
        title: det.winner.title || det.winner.yesLabel,
        yesAsk: det.winner.yesAsk,
        noAsk: det.winner.noAsk,
        yesBid: det.winner.yesBid,
        noBid: det.winner.noBid,
        tie: null,
        alternatives: alts,
      };
    }
    const { main, tie, matchQuality, closestNote } = det.choice;
    return {
      bet: betText,
      matchQuality,
      closestNote,
      ticker: main.ticker,
      outcome: det.outcome,
      title: main.title || main.yesLabel,
      yesAsk: main.yesAsk,
      noAsk: main.noAsk,
      yesBid: main.yesBid,
      noBid: main.noBid,
      tie: tie
        ? { ticker: tie.ticker, outcome: det.outcome, title: tie.title || tie.yesLabel }
        : null,
      alternatives: alts,
    };
  }

  // Step 3b: second AI call picks from candidates, then code verifies ticker and decides exact vs closest.
  const picked = await pickCandidateContract(
    leg,
    candidates.map((c) => ({
      ticker: c.ticker,
      eventTicker: c.eventTicker,
      title: c.title,
      yesLabel: c.yesLabel,
      floorStrike: c.floorStrike,
      strikeType: c.strikeType,
      yesAsk: c.yesAsk,
      noAsk: c.noAsk,
    })),
    deps.openai,
  );
  if (!picked.ticker || !picked.outcome) {
    return {
      bet: betText,
      matchQuality: 'none',
      closestNote: null,
      ticker: null,
      outcome: null,
      title: null,
      yesAsk: null,
      noAsk: null,
      yesBid: null,
      noBid: null,
      tie: null,
      alternatives: alts,
    };
  }

  const chosen = candidates.find((c) => c.ticker === picked.ticker);
  if (!chosen) {
    return {
      bet: betText,
      matchQuality: 'none',
      closestNote: null,
      ticker: null,
      outcome: null,
      title: null,
      yesAsk: null,
      noAsk: null,
      yesBid: null,
      noBid: null,
      tie: null,
      alternatives: alts,
    };
  }

  // Code always verifies line contracts and decides exact vs closest + tie pairing (never trusted to AI).
  if (leg.line !== null && chosen.strikeType === 'greater' && chosen.floorStrike !== null) {
    const siblings = candidates.filter(
      (c) =>
        c.eventTicker === chosen.eventTicker &&
        JSON.stringify(c.customStrike ?? null) === JSON.stringify(chosen.customStrike ?? null),
    );
    const verified = selectLineCandidate(
      siblings.length ? siblings : [chosen],
      Math.abs(leg.line),
      picked.outcome,
      betText,
    );
    if (verified) {
      return {
        bet: betText,
        matchQuality: verified.matchQuality,
        closestNote: verified.closestNote,
        ticker: verified.main.ticker,
        outcome: picked.outcome,
        title: verified.main.title || verified.main.yesLabel,
        yesAsk: verified.main.yesAsk,
        noAsk: verified.main.noAsk,
        yesBid: verified.main.yesBid,
        noBid: verified.main.noBid,
        tie: verified.tie
          ? {
              ticker: verified.tie.ticker,
              outcome: picked.outcome,
              title: verified.tie.title || verified.tie.yesLabel,
            }
          : null,
        alternatives: alts,
      };
    }
  }

  return {
    bet: betText,
    matchQuality: 'exact',
    closestNote: null,
    ticker: chosen.ticker,
    outcome: picked.outcome,
    title: chosen.title || chosen.yesLabel,
    yesAsk: chosen.yesAsk,
    noAsk: chosen.noAsk,
    yesBid: chosen.yesBid,
    noBid: chosen.noBid,
    tie: null,
    alternatives: alts,
  };
}

async function checkCoinbaseSpot(symbol: string, request: typeof fetch = fetch) {
  const base = symbol
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '')
    .replace(/-USD$/, '');
  if (!/^[A-Z0-9]{1,30}$/.test(base)) return null;
  const pair = `${base}-USD`;
  try {
    const r = await request(
      `https://api.coinbase.com/api/v3/brokerage/market/products/${encodeURIComponent(pair)}`,
      { signal: AbortSignal.timeout(6000), redirect: 'error' },
    );
    if (!r.ok) return null;
    const j = (await r.json()) as any;
    const price = typeof j?.price === 'string' && /^\d+(\.\d+)?$/.test(j.price) ? j.price : null;
    return { pair, price };
  } catch {
    return null;
  }
}

function parseIsoOrNow(raw: string | null): string {
  if (raw) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed <= Date.now() + 60_000)
      return new Date(parsed).toISOString();
  }
  return new Date().toISOString();
}

function sideLooksWrong(
  outcome: 'yes' | 'no',
  priceStr: string,
  yesAsk: string | null,
  noAsk: string | null,
): string | null {
  if (!yesAsk || !noAsk || !priceStr) return null;
  const p = Number(priceStr);
  const side = Number(outcome === 'no' ? noAsk : yesAsk);
  const other = Number(outcome === 'no' ? yesAsk : noAsk);
  if (!(p > 0) || !(side > 0) || !(other > 0)) return null;
  if (Math.abs(p - other) + 0.05 < Math.abs(p - side)) {
    return `Side may be flipped: entry ${(p * 100).toFixed(1)}¢ is closer to ${outcome === 'no' ? 'YES' : 'NO'} (${(other * 100).toFixed(1)}¢) than ${outcome.toUpperCase()} (${(side * 100).toFixed(1)}¢).`;
  }
  return null;
}

export async function buildReviewCards(
  trades: readonly ExtractedTrade[],
  context: {
    ownEvents: readonly Event[];
    holdings: readonly {
      instrument: Instrument;
      quantity: string;
      quote: { price: string } | null;
    }[];
    alpacaConfigured: boolean;
  },
  deps: KalshiSearchDeps & { openai?: OpenAIOptions; coinbaseRequest?: typeof fetch } = {},
): Promise<ReviewTradeCard[]> {
  const cards: ReviewTradeCard[] = [];
  const cbReq = deps.coinbaseRequest ?? deps.request ?? fetch;

  const isDuplicate = (instrumentId: string | undefined, qty: string) => {
    if (!instrumentId || !qty) return false;
    let qDec: Decimal;
    try {
      qDec = new Decimal(qty).abs().toDecimalPlaces(2);
    } catch {
      return false;
    }
    return context.ownEvents.some((e) => {
      if (e.voidedAt || e.data.type !== 'trade') return false;
      if (e.data.instrument.id !== instrumentId) return false;
      return new Decimal(e.data.quantity).abs().toDecimalPlaces(2).eq(qDec);
    });
  };

  for (let idx = 0; idx < trades.length; idx++) {
    const t = trades[idx];
    const isCashOut = t.status === 'cashed_out';
    const action: 'buy' | 'sell' = t.action === 'sell' || isCashOut ? 'sell' : 'buy';
    let alreadyDecided = t.status === 'won' || t.status === 'lost';
    const warnings: string[] = [];
    const missingFields: string[] = [];
    const platform = (t.app || '').trim();
    if (!platform) missingFields.push('platform');
    const fee = t.fee !== null && t.fee >= 0 ? new Decimal(t.fee).toFixed() : '0';
    const executedAt = parseIsoOrNow(t.time);

    if (alreadyDecided)
      warnings.push(
        `This bet is already ${t.status?.replace('_', ' ')}. Decided bets cannot be added from a screenshot.`,
      );
    if (t.bonusBet)
      warnings.push('Marked as a bonus or free bet. Check whether it counts under the rules.');

    // --- Stocks, ETFs, Options (Alpaca) ---
    if (t.type === 'stock' || t.type === 'etf' || t.type === 'option') {
      const sym = (t.symbol || '').toUpperCase().replace(/[^A-Z0-9.]/g, '');
      const provider = context.alpacaConfigured ? 'alpaca' : 'manual';
      let instrument: Instrument | null = null;
      if (t.type === 'option') {
        if (!sym) missingFields.push('symbol');
        if (!t.optionExpiry) missingFields.push('expiry');
        if (t.optionStrike === null) missingFields.push('strike');
        if (!t.optionType) missingFields.push('call/put');
        if (sym && t.optionExpiry && t.optionStrike !== null && t.optionType) {
          const strike = new Decimal(t.optionStrike).toFixed();
          try {
            instrument = {
              id: `option:${sym}:${t.optionExpiry}:${t.optionType}:${strike}:100`,
              label: `${sym} ${t.optionExpiry} ${strike} ${t.optionType}`,
              kind: 'option',
              multiplier: '100',
              currency: 'USD',
              provider,
              providerId:
                provider === 'alpaca'
                  ? optionSymbol(sym, t.optionExpiry, strike, t.optionType)
                  : '',
              expiry: t.optionExpiry,
              strike,
              optionType: t.optionType,
            };
          } catch {
            missingFields.push('option contract');
          }
        }
      } else {
        if (!sym) missingFields.push('symbol');
        else
          instrument = {
            id: `${t.type}:${provider}:${sym}`,
            label: sym,
            kind: t.type,
            multiplier: '1',
            currency: 'USD',
            provider,
            providerId: provider === 'alpaca' ? sym : '',
          };
      }
      const quantity =
        t.quantity !== null && t.quantity > 0
          ? new Decimal(t.quantity).toFixed()
          : t.stake !== null && t.price !== null && t.price > 0 && t.type !== 'option'
            ? new Decimal(t.stake).div(t.price).toDecimalPlaces(8, Decimal.ROUND_DOWN).toFixed()
            : '';
      const price =
        t.price !== null && t.price >= 0
          ? new Decimal(t.price).toFixed()
          : t.stake !== null && t.quantity !== null && t.quantity > 0
            ? new Decimal(t.stake)
                .div(t.quantity)
                .div(t.type === 'option' ? 100 : 1)
                .toDecimalPlaces(6)
                .toFixed()
            : '';
      if (!quantity) missingFields.push('quantity');
      if (!price) missingFields.push('price');

      let matchedHolding = null;
      if (action === 'sell') {
        matchedHolding =
          context.holdings.find(
            (h) =>
              (instrument && h.instrument.id === instrument.id) ||
              (sym && h.instrument.providerId === sym && h.instrument.kind === t.type),
          ) ?? null;
        if (matchedHolding) instrument = matchedHolding.instrument;
        else warnings.push('No matching open holding found to sell.');
      }
      if (isDuplicate(instrument?.id, quantity))
        warnings.push('A trade with the same instrument and quantity is already on the tape.');
      cards.push({
        id: `card-${idx}`,
        selected:
          !alreadyDecided &&
          !t.bonusBet &&
          !warnings.some(
            (w) => w.includes('already on the tape') || w.includes('No matching open holding'),
          ) &&
          !!instrument &&
          missingFields.length === 0,
        action,
        kind: t.type,
        platform: platform || 'Robinhood',
        bet: null,
        matchQuality: instrument ? 'exact' : 'none',
        closestNote: null,
        instrument,
        quantity,
        price,
        fee,
        stake: t.stake !== null ? String(t.stake) : '',
        payout: '',
        odds: '',
        executedAt,
        livePrice: matchedHolding?.quote?.price ?? null,
        liveSource: provider === 'alpaca' ? 'Alpaca' : 'Manual review',
        status: t.status,
        bonusBet: t.bonusBet,
        alreadyDecided,
        warnings,
        missingFields,
        legs: [],
        alternatives: [],
        prefill: {
          kind: t.type,
          symbol: sym,
          side: action,
          price,
          quantity,
          platform: platform || 'Robinhood',
          ...(t.optionExpiry ? { optionExpiry: t.optionExpiry } : {}),
          ...(t.optionStrike !== null ? { optionStrike: String(t.optionStrike) } : {}),
          ...(t.optionType ? { optionType: t.optionType } : {}),
        },
      });
      continue;
    }

    // --- Crypto & Crypto Perps (Coinbase) ---
    if (t.type === 'crypto' || t.type === 'perp') {
      const sym = (t.symbol || '').toUpperCase().replace(/[^A-Z0-9-]/g, '');
      let instrument: Instrument | null = null;
      let livePrice: string | null = null;
      let liveSource: string | null = null;
      if (t.type === 'perp') {
        try {
          const products = await futuresProducts();
          const base = sym.replace(/-USD.*$/, '');
          const p = products.find(
            (x: any) =>
              x.id === sym || x.unit.toUpperCase() === base || x.label.toUpperCase().includes(base),
          );
          if (p) {
            instrument = {
              id: `perp:coinbase_futures:${p.id}`,
              label: p.label,
              kind: 'perp',
              multiplier: p.multiplier,
              currency: 'USD',
              provider: 'coinbase_futures',
              providerId: p.id,
            };
            liveSource = 'Coinbase futures';
          }
        } catch {
          warnings.push('Could not load Coinbase futures list.');
        }
        if (!instrument) missingFields.push('futures contract');
      } else {
        const spot = sym ? await checkCoinbaseSpot(sym, cbReq) : null;
        if (spot) {
          instrument = {
            id: `crypto:coinbase:${spot.pair}`,
            label: spot.pair,
            kind: 'crypto',
            multiplier: '1',
            currency: 'USD',
            provider: 'coinbase',
            providerId: spot.pair,
          };
          livePrice = spot.price;
          liveSource = 'Coinbase';
        } else if (sym) {
          instrument = {
            id: `crypto:manual:${sym}`,
            label: sym,
            kind: 'crypto',
            multiplier: '1',
            currency: 'USD',
            provider: 'manual',
            providerId: '',
          };
          warnings.push(`${sym} was not found on Coinbase; it will need manual pricing.`);
        } else {
          missingFields.push('symbol');
        }
      }
      const quantity =
        t.quantity !== null && t.quantity > 0
          ? new Decimal(t.quantity).toFixed()
          : t.stake !== null && t.price !== null && t.price > 0
            ? new Decimal(t.stake).div(t.price).toDecimalPlaces(8, Decimal.ROUND_DOWN).toFixed()
            : '';
      const price =
        t.price !== null && t.price >= 0
          ? new Decimal(t.price).toFixed()
          : t.stake !== null && t.quantity !== null && t.quantity > 0
            ? new Decimal(t.stake).div(t.quantity).toDecimalPlaces(6).toFixed()
            : (livePrice ?? '');
      if (!quantity) missingFields.push('quantity');
      if (!price) missingFields.push('price');
      if (action === 'sell') {
        const held = context.holdings.find(
          (h) =>
            (instrument && h.instrument.id === instrument.id) ||
            (sym && h.instrument.providerId.startsWith(sym.replace(/-USD$/, '') + '-')),
        );
        if (held) instrument = held.instrument;
        else warnings.push('No matching open holding found to sell.');
      }
      if (isDuplicate(instrument?.id, quantity))
        warnings.push('A trade with the same instrument and quantity is already on the tape.');
      cards.push({
        id: `card-${idx}`,
        selected:
          !alreadyDecided &&
          !t.bonusBet &&
          !warnings.some(
            (w) => w.includes('already on the tape') || w.includes('No matching open holding'),
          ) &&
          !!instrument &&
          missingFields.length === 0,
        action,
        kind: t.type,
        platform: platform || 'Coinbase',
        bet: null,
        matchQuality: instrument ? 'exact' : 'none',
        closestNote: null,
        instrument,
        quantity,
        price,
        fee,
        stake: t.stake !== null ? String(t.stake) : '',
        payout: '',
        odds: '',
        executedAt,
        livePrice,
        liveSource,
        status: t.status,
        bonusBet: t.bonusBet,
        alreadyDecided,
        warnings,
        missingFields,
        legs: [],
        alternatives: [],
        prefill: {
          kind: t.type,
          symbol: instrument?.providerId || sym,
          side: action,
          price,
          quantity,
          platform: platform || 'Coinbase',
        },
      });
      continue;
    }

    // --- Kalshi predictions, sportsbook single bets, and parlays ---
    const isParlay = t.type === 'parlay' || t.legs.length >= 2;
    const rawLegs: ExtractedLeg[] = isParlay
      ? t.legs.map((leg) => ({
          ...leg,
          league: leg.league || t.league,
          eventDate: leg.eventDate || t.eventDate,
          teamsOrPlayer:
            leg.teamsOrPlayer.length >= 2 || !t.teamsOrPlayer.length
              ? leg.teamsOrPlayer
              : [...new Set([...leg.teamsOrPlayer, ...t.teamsOrPlayer])],
        }))
      : [
          {
            exactWording: t.exactWording,
            teamsOrPlayer: t.teamsOrPlayer,
            pickedTeamOrPlayer: t.pickedTeamOrPlayer,
            league: t.league,
            market: t.market,
            stat: t.stat,
            period: t.period,
            line: t.line,
            overUnder: t.overUnder,
            side: t.side,
            eventDate: t.eventDate,
            symbol: t.symbol,
          },
        ];

    // Derive quantity & price: prediction contracts have direct quantity/price; sportsbooks convert stake + payout/odds.
    let quantity = '';
    let price = '';
    const totalPayout =
      t.payout !== null && t.payout > 0
        ? t.payout
        : t.stake !== null && t.toWin !== null && t.toWin > 0
          ? Number(new Decimal(t.stake).plus(t.toWin).toFixed(2))
          : null;

    if (t.type === 'prediction' && t.quantity !== null && t.quantity > 0 && t.price !== null) {
      quantity = new Decimal(t.quantity).toFixed();
      const rawP = new Decimal(t.price);
      price = (rawP.gt(1) ? rawP.div(100) : rawP).toDecimalPlaces(12).toFixed();
    } else if (t.stake !== null && t.stake > 0 && (totalPayout !== null || t.odds !== null)) {
      try {
        const sized = betToContracts({ stake: t.stake, payout: totalPayout, odds: t.odds });
        quantity = sized.quantity;
        price = sized.price;
      } catch {
        warnings.push('Check stake, odds, and payout — they do not match.');
      }
    } else if (t.quantity !== null && t.quantity > 0 && t.price !== null) {
      quantity = new Decimal(t.quantity).toFixed();
      const rawP = new Decimal(t.price);
      price = (rawP.gt(1) ? rawP.div(100) : rawP).toDecimalPlaces(12).toFixed();
    } else if (t.stake !== null && t.stake > 0 && t.price !== null && t.price > 0) {
      const rawP = new Decimal(t.price);
      const p = rawP.gt(1) ? rawP.div(100) : rawP;
      if (p.gt(0) && p.lte(1)) {
        price = p.toDecimalPlaces(12).toFixed();
        quantity = new Decimal(t.stake).div(p).toDecimalPlaces(2, Decimal.ROUND_DOWN).toFixed();
      }
    }
    if (!quantity) missingFields.push('quantity');
    if (!price) missingFields.push('price');

    const matchedLegs: MatchedLegResult[] = [];
    for (const leg of rawLegs) {
      matchedLegs.push(await matchKalshiLeg(leg, deps));
    }

    let instrument: Instrument | null = null;
    let matchQuality: 'exact' | 'closest' | 'none' = 'none';
    let closestNote: string | null = null;
    let livePrice: string | null = null;
    let betNote: string | null = null;

    const allMatched = matchedLegs.length > 0 && matchedLegs.every((l) => l.ticker && l.outcome);
    if (allMatched) {
      const anyClosest = matchedLegs.some((l) => l.matchQuality === 'closest');
      matchQuality = anyClosest ? 'closest' : 'exact';
      closestNote =
        matchedLegs
          .map((l) => l.closestNote)
          .filter(Boolean)
          .join('; ') || null;

      if (matchedLegs.length >= 2) {
        const legs: KalshiLeg[] = matchedLegs.map((l) => ({
          ticker: l.ticker!,
          outcome: l.outcome!,
          bet: l.bet.slice(0, 140),
          ...(l.tie ? { tie: { ticker: l.tie.ticker, outcome: l.tie.outcome } } : {}),
        }));
        const uniqueTickers = new Set(legs.map((l) => l.ticker));
        if (uniqueTickers.size !== legs.length) {
          warnings.push(
            'Two parlay legs matched the same Kalshi contract. Choose another contract.',
          );
        } else {
          instrument = buildLegInstrument({ legs });
          const bids = matchedLegs.map((l) => (l.outcome === 'no' ? l.noBid : l.yesBid));
          if (bids.every((b) => b !== null)) {
            livePrice = bids
              .reduce((acc, b) => acc.mul(b!), new Decimal(1))
              .toDecimalPlaces(4)
              .toFixed();
          }
        }
      } else {
        const only = matchedLegs[0];
        if (only.tie && price) {
          instrument = buildLegInstrument({
            legs: [
              {
                ticker: only.ticker!,
                outcome: only.outcome!,
                bet: only.bet.slice(0, 140),
                tie: { ticker: only.tie.ticker, outcome: only.tie.outcome },
              },
            ],
            stakeBack: price,
          });
          livePrice = only.outcome === 'no' ? only.noBid : only.yesBid;
        } else {
          instrument = {
            id: `kalshi:${only.ticker}:${only.outcome}`,
            label: (only.title || only.ticker!).slice(0, 140),
            kind: 'prediction',
            multiplier: '1',
            currency: 'USD',
            provider: 'kalshi',
            providerId: only.ticker!,
            outcome: only.outcome!,
          };
          livePrice =
            only.outcome === 'no' ? (only.noAsk ?? only.noBid) : (only.yesAsk ?? only.yesBid);
          const sideWarn = sideLooksWrong(only.outcome!, price, only.yesAsk, only.noAsk);
          if (sideWarn) warnings.push(sideWarn);
          // Record the real sportsbook bet on the trade when it differs from the contract or came from another app.
          if (
            t.type !== 'prediction' ||
            matchQuality === 'closest' ||
            (only.bet && normText(only.bet) !== normText(only.title || ''))
          ) {
            betNote = only.bet.slice(0, 200);
          }
        }
      }
    } else {
      missingFields.push('contract');
      warnings.push(
        matchedLegs.length > 1
          ? 'One or more parlay legs had no matching Kalshi contract. Choose a contract or enter by hand.'
          : 'No matching Kalshi contract found. Choose one below or enter by hand.',
      );
    }

    // Sells and cash-outs must match an open holding the player holds.
    if (action === 'sell') {
      const legSig = instrument?.legs?.length
        ? JSON.stringify(canonicalLegs(instrument.legs))
        : null;
      const held = context.holdings.find(
        (h) =>
          (instrument && h.instrument.id === instrument.id) ||
          (legSig &&
            h.instrument.legs?.length &&
            JSON.stringify(canonicalLegs(h.instrument.legs)) === legSig) ||
          (matchedLegs.length === 1 &&
            matchedLegs[0].ticker &&
            h.instrument.providerId === matchedLegs[0].ticker &&
            h.instrument.outcome === matchedLegs[0].outcome),
      );
      if (held) {
        instrument = held.instrument;
        // On a sportsbook cash-out screenshot, fill full held contracts and price = cash-out dollars / contracts when missing.
        if (!quantity && held.quantity) quantity = new Decimal(held.quantity).abs().toFixed();
        if (isCashOut && t.payout !== null && t.payout > 0 && quantity) {
          price = new Decimal(t.payout).div(quantity).toDecimalPlaces(12).toFixed();
        }
        if (quantity && new Decimal(quantity).gt(new Decimal(held.quantity).abs())) {
          warnings.push(`You only hold ${held.quantity} contracts of this position.`);
        }
      } else {
        if (isCashOut) {
          alreadyDecided = true;
          warnings.push('This bet is already cashed out and does not match an open position.');
        } else {
          warnings.push('No matching open holding found to sell or cash out.');
        }
      }
    }

    if (isDuplicate(instrument?.id, quantity))
      warnings.push('A trade with the same contract and quantity is already on the tape.');

    cards.push({
      id: `card-${idx}`,
      selected:
        !alreadyDecided &&
        !t.bonusBet &&
        !warnings.some(
          (w) =>
            w.includes('already on the tape') ||
            w.includes('No matching open holding') ||
            w.includes('same Kalshi contract') ||
            w.includes('You only hold'),
        ) &&
        !!instrument &&
        missingFields.length === 0,
      action,
      kind: 'prediction',
      platform: platform || (t.type === 'prediction' ? 'Kalshi' : ''),
      bet: betNote,
      matchQuality,
      closestNote,
      instrument,
      quantity,
      price,
      fee,
      stake: t.stake !== null ? String(t.stake) : '',
      payout: totalPayout !== null ? String(totalPayout) : '',
      odds: t.odds !== null ? (t.odds > 0 ? `+${t.odds}` : String(t.odds)) : '',
      executedAt,
      livePrice,
      liveSource: instrument ? 'Kalshi' : null,
      status: t.status,
      bonusBet: t.bonusBet,
      alreadyDecided,
      warnings,
      missingFields,
      legs: matchedLegs,
      alternatives: matchedLegs.length === 1 ? matchedLegs[0].alternatives : [],
      prefill: {
        kind: 'prediction',
        symbol: matchedLegs[0]?.ticker || t.symbol || '',
        side: action,
        price,
        quantity,
        platform: platform || (t.type === 'prediction' ? 'Kalshi' : ''),
      },
    });
  }

  return cards;
}
