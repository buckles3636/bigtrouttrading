import { useEffect, useRef, useState, type DragEvent } from 'react';
import Decimal from 'decimal.js';
import { parseAmount, parsePrice } from '../../../shared/trade-entry';
import type { Api } from '../../client';
import { currency } from '../../format';
import { attempt, cents, localNow, Platform } from './shared';

export type HandPrefill = {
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

type Alternative = {
  ticker: string;
  title: string;
  yesLabel: string;
  yesAsk: string | null;
  noAsk: string | null;
};

type MatchQuality = 'exact' | 'closest' | 'check' | 'chosen' | 'none';

type MatchedLeg = {
  bet: string;
  matchQuality: MatchQuality;
  closestNote: string | null;
  ticker: string | null;
  outcome: 'yes' | 'no' | null;
  title: string | null;
  eventSummary: string | null;
  yesAsk: string | null;
  noAsk: string | null;
  yesBid: string | null;
  noBid: string | null;
  tie: { ticker: string; outcome: 'yes' | 'no'; title: string } | null;
  alternatives: Alternative[];
};

type ReviewCard = {
  id: string;
  selected: boolean;
  action: 'buy' | 'sell';
  kind: 'stock' | 'etf' | 'option' | 'crypto' | 'perp' | 'prediction' | 'custom';
  platform: string;
  bet: string | null;
  eventSummary: string | null;
  matchQuality: MatchQuality;
  closestNote: string | null;
  instrument: any | null;
  quantity: string;
  price: string;
  fee: string;
  leverage: string;
  stake: string;
  payout: string;
  odds: string;
  executedAt: string | null;
  executedLocal: string | null;
  maxSellQuantity: string | null;
  livePrice: string | null;
  liveSource: string | null;
  status: 'open' | 'won' | 'lost' | 'cashed_out' | null;
  bonusBet: boolean;
  alreadyDecided: boolean;
  warnings: string[];
  missingFields: string[];
  legs: MatchedLeg[];
  alternatives: Alternative[];
  prefill: HandPrefill;
  // Client-only UI state
  timeLocal: string;
  note: string;
  requestId: string;
  posted: boolean;
  postError: string;
  /** null = closed, -1 = single-contract picker, 0..N-1 = parlay leg picker */
  choosingLeg: number | null;
  lookupInput: string;
  lookupResults: Alternative[];
  lookupError: string;
  lookupBusy: boolean;
};

type PickedFile = { id: string; name: string; preview: string; base64: string };

const ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_FILES = 4;

const isoToLocal = (iso: string) => {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  return new Date(t - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};

function clientSideLooksWrong(
  outcome: 'yes' | 'no',
  priceStr: string,
  yesAsk: string | null,
  noAsk: string | null,
): string | null {
  if (!yesAsk || !noAsk || !priceStr) return null;
  const raw = Number(priceStr);
  const p = raw > 1 && raw <= 100 ? raw / 100 : raw;
  const side = Number(outcome === 'no' ? noAsk : yesAsk);
  const other = Number(outcome === 'no' ? yesAsk : noAsk);
  if (!(p > 0) || !(side > 0) || !(other > 0)) return null;
  if (Math.abs(p - other) + 0.05 < Math.abs(p - side)) {
    return `Side may be flipped: entry ${(p * 100).toFixed(1)}¢ is closer to ${outcome === 'no' ? 'YES' : 'NO'} (${(other * 100).toFixed(1)}¢) than ${outcome.toUpperCase()} (${(side * 100).toFixed(1)}¢).`;
  }
  return null;
}

function hasBlockingWarning(warnings: readonly string[]): boolean {
  return warnings.some(
    (w) =>
      w.includes('already on the tape') ||
      w.includes('No matching open holding') ||
      w.includes('same Kalshi contract') ||
      w.includes('You only hold') ||
      w.includes('does not match') ||
      w.includes('exceeds held payout') ||
      w.includes('Could not verify') ||
      w.includes('could not be fully verified') ||
      w.includes('Multiple open games') ||
      w.includes('more than one open ticket') ||
      w.includes('Slip date (') ||
      w.includes('partial game list') ||
      w.includes('Could not reach Kalshi'),
  );
}

function isSellBlocked(card: Pick<ReviewCard, 'action' | 'maxSellQuantity' | 'quantity'>): boolean {
  if (card.action !== 'sell') return false;
  if (card.maxSellQuantity === '0') return true;
  if (card.maxSellQuantity !== null && card.quantity.trim()) {
    try {
      return new Decimal(card.quantity).abs().gt(card.maxSellQuantity);
    } catch {
      return false;
    }
  }
  return false;
}

// Re-encode to JPEG via an offscreen canvas: drops EXIF/location metadata while keeping tall phone screenshots crisp.
// Uses a data: URL rather than blob: to stay strictly within the site's `img-src 'self' data:` CSP.
async function reencodeToJpeg(file: File): Promise<string> {
  if (!ALLOWED_TYPES.has(file.type))
    throw new Error('Choose JPG, PNG, or WebP screenshots. Export HEIC photos as JPG first.');
  if (file.size > 12 * 1024 * 1024) throw new Error('Each screenshot must be smaller than 12 MB.');
  const srcDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Could not open that screenshot image.'));
    reader.readAsDataURL(file);
  });
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Could not open that screenshot image.'));
    el.src = srcDataUrl;
  });
  let w = img.naturalWidth;
  let h = img.naturalHeight;
  if (!w || !h) throw new Error('Could not read screenshot dimensions.');
  const shortSide = Math.min(w, h);
  const longSide = Math.max(w, h);
  let scale = 1;
  if (shortSide > 1200) scale = Math.min(scale, 1200 / shortSide);
  if (longSide > 3600) scale = Math.min(scale, 3600 / longSide);
  if (w * h * scale * scale > 4_000_000) scale = Math.min(scale, Math.sqrt(4_000_000 / (w * h)));
  w = Math.max(1, Math.round(w * scale));
  h = Math.max(1, Math.round(h * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Browser canvas is unavailable.');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
  const base64 = dataUrl.split(',')[1];
  if (!base64) throw new Error('Could not encode screenshot.');
  return base64;
}

export function ScreenshotEntry({
  api,
  onSaved,
  onError,
  onHandPrefill,
}: {
  api: Api;
  onSaved: () => Promise<void>;
  onError: (msg: string) => void;
  onHandPrefill: (prefill: HandPrefill) => void;
}) {
  const [quota, setQuota] = useState<{ dailyLimit: number; remaining: number } | null>(null);
  const [files, setFiles] = useState<PickedFile[]>([]);
  const [reading, setReading] = useState(false);
  const [posting, setPosting] = useState(false);
  const [cards, setCards] = useState<ReviewCard[] | null>(null);
  const [openHoldings, setOpenHoldings] = useState<
    { id: string; providerId: string; outcome: string | null; quantity: string }[]
  >([]);
  const [topWarnings, setTopWarnings] = useState<string[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    api('screenshot-trades/status')
      .then((s) => {
        if (active && s?.enabled) setQuota({ dailyLimit: s.dailyLimit, remaining: s.remaining });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [api]);

  async function addFiles(incoming: FileList | File[]) {
    onError('');
    const list = [...incoming].filter((f) => f && f.size > 0);
    if (!list.length) return;
    const room = MAX_FILES - files.length;
    if (room <= 0) {
      onError(`You can upload up to ${MAX_FILES} screenshots at once.`);
      return;
    }
    const added: PickedFile[] = [];
    for (const f of list.slice(0, room)) {
      try {
        const base64 = await reencodeToJpeg(f);
        added.push({
          id: crypto.randomUUID(),
          name: f.name || 'screenshot.jpg',
          preview: `data:image/jpeg;base64,${base64}`,
          base64,
        });
      } catch (e) {
        onError((e as Error).message);
      }
    }
    if (added.length) setFiles((prev) => [...prev, ...added].slice(0, MAX_FILES));
  }

  // Clipboard paste support (Ctrl+V / Cmd+V) while picking screenshots.
  useEffect(() => {
    if (cards !== null) return;
    const onPaste = (e: ClipboardEvent) => {
      const items = [...(e.clipboardData?.items ?? [])];
      const imageFiles = items
        .filter((item) => item.type.startsWith('image/'))
        .map((item) => item.getAsFile())
        .filter((f): f is File => !!f);
      if (imageFiles.length) {
        e.preventDefault();
        void addFiles(imageFiles);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [cards, files.length]);

  async function readScreenshots() {
    if (!files.length || reading) return;
    setReading(true);
    onError('');
    try {
      const result = await api(
        'screenshot-trades/read',
        { images: files.map((f) => f.base64) },
        { timeoutMs: 95_000 },
      );
      if (result.quota)
        setQuota({ dailyLimit: result.quota.dailyLimit, remaining: result.quota.remaining });
      setOpenHoldings(Array.isArray(result.holdings) ? result.holdings : []);
      setTopWarnings(result.warnings || []);
      const mapped: ReviewCard[] = (result.trades || []).map((t: any) => ({
        ...t,
        leverage: t.leverage || '',
        timeLocal: t.executedAt ? isoToLocal(t.executedAt) : t.executedLocal || '',
        note: '',
        requestId: crypto.randomUUID(),
        posted: false,
        postError: '',
        choosingLeg: null,
        lookupInput: '',
        lookupResults: [],
        lookupError: '',
        lookupBusy: false,
      }));
      setCards(mapped);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setReading(false);
    }
  }

  function updateCard(id: string, patch: Partial<ReviewCard>, resetRequestId = false) {
    setCards((prev) =>
      prev
        ? prev.map((c) =>
            c.id === id
              ? {
                  ...c,
                  ...patch,
                  ...(resetRequestId ? { requestId: crypto.randomUUID(), postError: '' } : {}),
                }
              : c,
          )
        : prev,
    );
  }

  async function searchContract(card: ReviewCard) {
    if (!card.lookupInput.trim()) return;
    updateCard(card.id, { lookupBusy: true, lookupError: '' });
    try {
      const r = await api('resolve-kalshi', { input: card.lookupInput.trim() });
      updateCard(card.id, {
        lookupBusy: false,
        lookupResults: (r.markets || []).slice(0, 12).map((m: any) => ({
          ticker: m.ticker,
          title: m.title || m.label,
          yesLabel: m.yesLabel || m.label,
          yesAsk: m.yesAsk ?? null,
          noAsk: m.noAsk ?? null,
        })),
      });
    } catch (e) {
      updateCard(card.id, { lookupBusy: false, lookupError: (e as Error).message });
    }
  }

  function chooseContract(card: ReviewCard, alt: Alternative, outcome: 'yes' | 'no') {
    const inst = {
      id: `kalshi:${alt.ticker}:${outcome}`,
      label: (alt.title || alt.ticker).slice(0, 140),
      kind: 'prediction',
      multiplier: '1',
      currency: 'USD',
      provider: 'kalshi',
      providerId: alt.ticker,
      outcome,
    };
    const live = outcome === 'no' ? alt.noAsk : alt.yesAsk;
    const missingFields = card.missingFields.filter((f) => f !== 'contract');
    let maxSellQuantity = card.maxSellQuantity;
    const keptWarnings = card.warnings.filter(
      (w) =>
        !w.includes('No matching Kalshi contract') &&
        !w.includes('Could not reach Kalshi') &&
        !w.includes('Side may be flipped') &&
        !w.includes('Could not verify') &&
        !w.includes('Multiple open games') &&
        !w.includes('Slip date (') &&
        !w.includes('partial game list') &&
        !w.includes('No matching open holding') &&
        !w.includes('You only hold'),
    );
    if (card.action === 'sell') {
      const held = openHoldings.find(
        (h) => h.id === inst.id || (h.providerId === alt.ticker && h.outcome === outcome),
      );
      if (held && Number(held.quantity) > 0) {
        maxSellQuantity = held.quantity;
        if (card.quantity.trim()) {
          try {
            if (new Decimal(card.quantity).abs().gt(held.quantity)) {
              keptWarnings.push(
                `You only hold ${held.quantity} contracts — reduce the quantity before posting.`,
              );
            }
          } catch {}
        }
      } else {
        maxSellQuantity = '0';
        keptWarnings.push('No matching open holding found to sell.');
      }
    }
    const sideWarn =
      card.action === 'buy'
        ? clientSideLooksWrong(outcome, card.price, alt.yesAsk, alt.noAsk)
        : null;
    const warnings = sideWarn ? [...keptWarnings, sideWarn] : keptWarnings;
    // Clear old legs (drops any whole-number tie promise) and preserve card.bet so the tape discloses the mismatch.
    updateCard(
      card.id,
      {
        instrument: inst,
        legs: [],
        eventSummary: null,
        maxSellQuantity,
        matchQuality: 'chosen',
        closestNote: null,
        livePrice: live,
        liveSource: 'Kalshi',
        choosingLeg: null,
        lookupResults: [],
        missingFields,
        warnings,
        selected:
          !card.alreadyDecided &&
          !card.bonusBet &&
          !isSellBlocked({ ...card, maxSellQuantity }) &&
          !hasBlockingWarning(warnings) &&
          missingFields.length === 0,
      },
      true,
    );
  }

  function chooseParlayLeg(
    card: ReviewCard,
    legIdx: number,
    alt: Alternative,
    outcome: 'yes' | 'no',
  ) {
    const nextLegs = card.legs.map((l, i) =>
      i === legIdx
        ? {
            ...l,
            ticker: alt.ticker,
            outcome,
            title: alt.title || alt.yesLabel || alt.ticker,
            yesAsk: alt.yesAsk,
            noAsk: alt.noAsk,
            yesBid: alt.yesAsk,
            noBid: alt.noAsk,
            tie: null,
            matchQuality: 'chosen' as MatchQuality,
            closestNote: null,
          }
        : l,
    );
    const allMatched = nextLegs.every((l) => !!l.ticker && !!l.outcome);
    const distinctKeys = new Set(
      nextLegs.filter((l) => l.ticker).map((l) => `${l.ticker}:${l.outcome}`),
    );
    const hasDupLeg = allMatched && distinctKeys.size !== nextLegs.length;
    const keptWarnings = card.warnings.filter(
      (w) =>
        !w.includes('One or more parlay legs had no matching') &&
        !w.includes('Could not reach Kalshi') &&
        !w.includes('Two parlay legs matched the same') &&
        !w.includes('could not be fully verified') &&
        !w.includes('Multiple open games') &&
        !w.includes('Slip date (') &&
        !w.includes('partial game list'),
    );
    const warnings = hasDupLeg
      ? [
          ...keptWarnings,
          'Two parlay legs matched the same Kalshi contract. Choose another contract.',
        ]
      : keptWarnings;
    let instrument = card.instrument;
    let livePrice: string | null = null;
    if (allMatched) {
      // Omit id/providerId so server derives canonical leg IDs from the updated legs.
      instrument = {
        label: `Parlay (${nextLegs.length} legs)`,
        kind: 'prediction',
        multiplier: '1',
        currency: 'USD',
        provider: 'kalshi',
        legs: nextLegs.map((l) => ({
          ticker: l.ticker!,
          outcome: l.outcome!,
          bet: l.bet,
          ...(l.tie ? { tie: { ticker: l.tie.ticker, outcome: l.tie.outcome } } : {}),
        })),
      };
      const legPrices = nextLegs.map((l) => (l.outcome === 'no' ? l.noAsk : l.yesAsk));
      if (legPrices.every(Boolean)) {
        livePrice = legPrices
          .reduce((acc, p) => acc.mul(p!), new Decimal(1))
          .toDecimalPlaces(4)
          .toFixed();
      }
    }
    const missingFields = allMatched
      ? card.missingFields.filter((f) => f !== 'contract')
      : card.missingFields;
    const matchQuality: MatchQuality = !allMatched
      ? 'none'
      : nextLegs.some((l) => l.matchQuality === 'check')
        ? 'check'
        : 'chosen';

    updateCard(
      card.id,
      {
        legs: nextLegs,
        instrument: allMatched ? instrument : null,
        matchQuality,
        closestNote:
          nextLegs
            .map((l) => l.closestNote)
            .filter(Boolean)
            .join('; ') || null,
        livePrice,
        liveSource: allMatched ? 'Kalshi' : null,
        choosingLeg: null,
        lookupResults: [],
        missingFields,
        warnings,
        selected:
          allMatched &&
          !hasDupLeg &&
          matchQuality !== 'check' &&
          !card.alreadyDecided &&
          !card.bonusBet &&
          !isSellBlocked(card) &&
          !hasBlockingWarning(warnings) &&
          missingFields.length === 0,
      },
      true,
    );
  }

  function buildEventPayload(card: ReviewCard) {
    if (!card.instrument) throw new Error('Choose a contract or enter this trade by hand.');
    if (!card.platform.trim()) throw new Error('Choose a platform.');
    if (!card.timeLocal.trim()) throw new Error('Enter the execution time.');
    if (isSellBlocked(card)) {
      throw new Error(
        card.maxSellQuantity === '0'
          ? 'Sells from screenshots must match an open holding.'
          : `You only hold ${card.maxSellQuantity} — reduce the quantity before posting.`,
      );
    }
    const qty = parseAmount(card.quantity, 'quantity');
    const price = parsePrice(card.price, card.instrument.kind);
    const fee = parseAmount(card.fee || '0', 'fee');
    let instrument = card.instrument;
    // Keep stakeBack synced with edited price on a whole-number-line buy so the server derives the matching ID.
    if (instrument.legs?.length === 1 && instrument.legs[0].tie && card.action === 'buy') {
      const { id: _id, providerId: _pid, ...rest } = instrument;
      instrument = { ...rest, stakeBack: price };
    }
    let leverage: string | undefined;
    if (card.kind === 'perp' && card.action === 'buy') {
      const lev = parseAmount(card.leverage, 'leverage');
      if (lev.lt(1) || lev.gt(1000)) throw new Error('Leverage must be between 1 and 1000.');
      leverage = lev.toFixed();
    }
    const includeBet =
      !!card.bet &&
      (card.matchQuality === 'chosen' ||
        card.matchQuality === 'closest' ||
        card.matchQuality === 'check' ||
        card.bet.trim().toLowerCase() !==
          String(instrument.label || '')
            .trim()
            .toLowerCase());
    return {
      type: 'trade',
      instrument,
      quantity: (card.action === 'sell' ? qty.neg() : qty).toFixed(),
      price,
      fee: fee.toFixed(),
      ...(leverage ? { leverage } : {}),
      platform: card.platform.trim(),
      ...(includeBet ? { bet: card.bet!.slice(0, 200) } : {}),
      executedAt: new Date(card.timeLocal).toISOString(),
      note: card.note.trim().slice(0, 1000),
    };
  }

  async function publishSelected() {
    if (!cards || posting) return;
    const toPost = cards.filter(
      (c) => c.selected && !c.posted && !c.alreadyDecided && !isSellBlocked(c),
    );
    if (!toPost.length) return;
    setPosting(true);
    onError('');
    let anyFailed = false;
    let postedCount = 0;
    for (const card of toPost) {
      try {
        const data = buildEventPayload(card);
        await api('events', { requestId: card.requestId, data });
        postedCount++;
        updateCard(card.id, { posted: true, selected: false, postError: '' });
      } catch (e) {
        anyFailed = true;
        updateCard(card.id, { postError: (e as Error).message });
      }
    }
    setPosting(false);
    if (!anyFailed && postedCount > 0) {
      await onSaved();
    } else if (anyFailed && postedCount > 0) {
      onError(
        `Posted ${postedCount} ${postedCount === 1 ? 'trade' : 'trades'}, but another needed fixing. Check the highlighted card and publish again.`,
      );
    }
  }

  if (cards !== null) {
    const selectedCount = cards.filter(
      (c) => c.selected && !c.posted && !c.alreadyDecided && !isSellBlocked(c),
    ).length;
    const postedCount = cards.filter((c) => c.posted).length;
    return (
      <div className="screenshot-review">
        <div className="screenshot-review-head">
          <p className="muted">
            {cards.length
              ? `Found ${cards.length} ${cards.length === 1 ? 'trade' : 'trades'}. Check every detail before posting.`
              : 'No trades were found in those screenshots.'}
          </p>
          <button
            type="button"
            className="quiet"
            disabled={posting}
            onClick={() => {
              setCards(null);
              setTopWarnings([]);
              onError('');
            }}
          >
            ← New screenshots
          </button>
        </div>

        {!!topWarnings.length && (
          <ul className="warnings">
            {topWarnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        )}

        {!cards.length && (
          <p className="fine">
            Try a clearer crop showing the bet, odds/price, and amount — or switch to By hand.
          </p>
        )}

        <div className="review-cards">
          {cards.map((card) => {
            const sellBlocked = isSellBlocked(card);
            const wholeLineLeg = card.legs.length === 1 && card.legs[0].tie ? card.legs[0] : null;
            const preview = attempt(() => {
              const p = parsePrice(card.price, card.kind);
              const q = parseAmount(card.quantity, 'quantity');
              const f = parseAmount(card.fee || '0', 'fee');
              const mult = card.instrument?.multiplier || '1';
              const cost = q.mul(p).mul(mult);
              const feeStr = f.gt(0) ? ` + ${currency(f)} fee` : '';
              return `${card.action === 'sell' ? 'Sell' : 'Buy'} ${q.toFixed()} at ${card.kind === 'prediction' ? cents(p) : currency(p)} = ${currency(cost)}${feeStr}${card.kind === 'prediction' && card.action === 'buy' ? ` · pays ${currency(q)} if it wins` : ''}`;
            });
            const activeLegAlternatives =
              card.choosingLeg !== null && card.choosingLeg >= 0
                ? card.legs[card.choosingLeg]?.alternatives || []
                : card.alternatives;
            const contractChoices = card.lookupResults.length
              ? card.lookupResults
              : activeLegAlternatives;
            return (
              <article
                key={card.id}
                className={`review-card${card.posted ? ' posted' : ''}${card.alreadyDecided ? ' decided' : ''}`}
              >
                <div className="review-card-head">
                  <label className="review-check">
                    <input
                      type="checkbox"
                      checked={card.selected && !sellBlocked}
                      disabled={card.posted || card.alreadyDecided || sellBlocked || posting}
                      onChange={(e) => updateCard(card.id, { selected: e.target.checked })}
                    />
                    <span>
                      <b>{card.action === 'sell' ? 'Sell' : 'Buy'}</b>{' '}
                      {card.bet ||
                        card.instrument?.label ||
                        card.prefill.symbol ||
                        'Unmatched trade'}
                    </span>
                  </label>
                  <span
                    className={`review-badge ${
                      card.posted
                        ? 'positive'
                        : card.alreadyDecided || card.matchQuality === 'none'
                          ? 'negative'
                          : card.matchQuality === 'closest' ||
                              card.matchQuality === 'check' ||
                              card.matchQuality === 'chosen'
                            ? 'warn'
                            : 'positive'
                    }`}
                  >
                    {card.posted
                      ? 'Posted ✓'
                      : card.alreadyDecided
                        ? 'Decided'
                        : card.matchQuality === 'closest'
                          ? 'Closest match'
                          : card.matchQuality === 'check'
                            ? 'Please check'
                            : card.matchQuality === 'chosen'
                              ? 'Chosen'
                              : card.matchQuality === 'none'
                                ? 'No match'
                                : 'Matched'}
                  </span>
                </div>

                {wholeLineLeg ? (
                  <p className="review-follows">
                    Follows: <b>{wholeLineLeg.title || wholeLineLeg.ticker}</b> ·{' '}
                    {wholeLineLeg.outcome?.toUpperCase()}
                    {wholeLineLeg.eventSummary && ` · ${wholeLineLeg.eventSummary}`}
                    {card.livePrice && (
                      <>
                        {' '}
                        · live <b>{cents(card.livePrice)}</b>
                      </>
                    )}
                    {' (Kalshi)'}
                    <br />
                    Tie contract: <b>
                      {wholeLineLeg.tie!.title || wholeLineLeg.tie!.ticker}
                    </b> · {wholeLineLeg.tie!.outcome.toUpperCase()} · exact tie returns your stake.
                  </p>
                ) : (
                  card.instrument && (
                    <p className="review-follows">
                      Follows: <b>{card.instrument.label}</b>
                      {card.instrument.outcome && ` · ${card.instrument.outcome.toUpperCase()}`}
                      {card.eventSummary && ` · ${card.eventSummary}`}
                      {card.livePrice && (
                        <>
                          {' '}
                          · live{' '}
                          <b>
                            {card.kind === 'prediction'
                              ? cents(card.livePrice)
                              : currency(card.livePrice)}
                          </b>
                        </>
                      )}
                      {card.liveSource && ` (${card.liveSource})`}
                    </p>
                  )
                )}

                {card.closestNote && <p className="review-closest">{card.closestNote}</p>}

                {!!card.legs.length && card.legs.length > 1 && (
                  <ul className="review-legs">
                    {card.legs.map((l, i) => (
                      <li key={i}>
                        <b>{l.bet}</b>
                        {l.title
                          ? ` · follows: ${l.outcome === 'no' ? 'NO: ' : ''}${l.title}${l.eventSummary ? ` (${l.eventSummary})` : ''}`
                          : ' · no matching contract'}
                        {l.tie &&
                          ` (tie: ${l.tie.outcome === 'no' ? 'NO: ' : ''}${l.tie.title || l.tie.ticker})`}
                        {l.closestNote && <small> · {l.closestNote}</small>}
                        {!card.posted && !card.alreadyDecided && (
                          <>
                            {' '}
                            <button
                              type="button"
                              className="quiet"
                              onClick={() =>
                                updateCard(card.id, {
                                  choosingLeg: card.choosingLeg === i ? null : i,
                                  lookupInput: '',
                                  lookupResults: [],
                                  lookupError: '',
                                })
                              }
                            >
                              {card.choosingLeg === i
                                ? 'Hide'
                                : l.ticker
                                  ? 'Change leg'
                                  : 'Choose leg'}
                            </button>
                          </>
                        )}
                      </li>
                    ))}
                  </ul>
                )}

                {!!card.warnings.length && (
                  <ul className="warnings">
                    {card.warnings.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                )}

                {card.postError && (
                  <p className="notice error" role="alert">
                    {card.postError}
                  </p>
                )}

                {!card.posted && !card.alreadyDecided && (
                  <>
                    <div className="form-grid">
                      <label
                        className={
                          card.missingFields.includes('quantity') || sellBlocked
                            ? 'missing-field'
                            : ''
                        }
                      >
                        {card.kind === 'prediction'
                          ? 'Contracts (payout $)'
                          : card.kind === 'stock' || card.kind === 'etf'
                            ? 'Shares'
                            : 'Quantity'}
                        <input
                          inputMode="decimal"
                          value={card.quantity}
                          disabled={posting}
                          onChange={(e) => {
                            const val = e.target.value;
                            const stillOver = isSellBlocked({ ...card, quantity: val });
                            updateCard(
                              card.id,
                              {
                                quantity: val,
                                missingFields: card.missingFields.filter((f) => f !== 'quantity'),
                                warnings: stillOver
                                  ? card.warnings
                                  : card.warnings.filter((w) => !w.includes('You only hold')),
                              },
                              true,
                            );
                          }}
                        />
                      </label>
                      <label
                        className={card.missingFields.includes('price') ? 'missing-field' : ''}
                      >
                        {card.kind === 'prediction' ? 'Price (0.52 or 52¢)' : 'Price (USD)'}
                        <input
                          inputMode="decimal"
                          value={card.price}
                          disabled={posting}
                          onChange={(e) =>
                            updateCard(
                              card.id,
                              {
                                price: e.target.value,
                                missingFields: card.missingFields.filter((f) => f !== 'price'),
                              },
                              true,
                            )
                          }
                        />
                      </label>
                    </div>
                    <div className="form-grid">
                      <div
                        className={card.missingFields.includes('platform') ? 'missing-field' : ''}
                      >
                        <Platform
                          value={card.platform}
                          onChange={(platform) =>
                            updateCard(
                              card.id,
                              {
                                platform,
                                missingFields: card.missingFields.filter((f) => f !== 'platform'),
                              },
                              true,
                            )
                          }
                        />
                      </div>
                      <label className={card.missingFields.includes('time') ? 'missing-field' : ''}>
                        Execution time
                        <input
                          type="datetime-local"
                          value={card.timeLocal}
                          disabled={posting}
                          onChange={(e) =>
                            updateCard(
                              card.id,
                              {
                                timeLocal: e.target.value,
                                missingFields: card.missingFields.filter((f) => f !== 'time'),
                              },
                              true,
                            )
                          }
                        />
                        {!card.timeLocal && (
                          <button
                            type="button"
                            className="quiet"
                            onClick={() =>
                              updateCard(
                                card.id,
                                {
                                  timeLocal: localNow(),
                                  missingFields: card.missingFields.filter((f) => f !== 'time'),
                                },
                                true,
                              )
                            }
                          >
                            Use now
                          </button>
                        )}
                      </label>
                    </div>
                    <div className="form-grid">
                      <label>
                        Fee (USD)
                        <input
                          inputMode="decimal"
                          value={card.fee}
                          disabled={posting}
                          onChange={(e) => updateCard(card.id, { fee: e.target.value }, true)}
                        />
                      </label>
                      {card.kind === 'perp' && card.action === 'buy' && (
                        <label
                          className={card.missingFields.includes('leverage') ? 'missing-field' : ''}
                        >
                          Leverage (1–1000)
                          <input
                            inputMode="decimal"
                            value={card.leverage}
                            disabled={posting}
                            placeholder="e.g. 5"
                            onChange={(e) =>
                              updateCard(
                                card.id,
                                {
                                  leverage: e.target.value,
                                  missingFields: card.missingFields.filter((f) => f !== 'leverage'),
                                },
                                true,
                              )
                            }
                          />
                        </label>
                      )}
                    </div>
                    {preview && <p className="entry-preview">{preview}</p>}
                  </>
                )}

                {!card.posted && (
                  <div className="review-card-actions">
                    {card.kind === 'prediction' &&
                      !card.alreadyDecided &&
                      card.legs.length <= 1 && (
                        <button
                          type="button"
                          className="quiet"
                          onClick={() =>
                            updateCard(card.id, {
                              choosingLeg: card.choosingLeg === -1 ? null : -1,
                              lookupInput: '',
                              lookupResults: [],
                              lookupError: '',
                            })
                          }
                        >
                          {card.choosingLeg === -1 ? 'Hide contracts' : 'Choose another contract'}
                        </button>
                      )}
                    <button
                      type="button"
                      className="quiet"
                      onClick={() => onHandPrefill(card.prefill)}
                    >
                      Enter by hand
                    </button>
                  </div>
                )}

                {card.choosingLeg !== null && !card.posted && (
                  <div className="contract-picker">
                    {card.choosingLeg >= 0 && (
                      <p className="fine">
                        Choosing contract for leg {card.choosingLeg + 1}:{' '}
                        <b>{card.legs[card.choosingLeg]?.bet}</b>
                      </p>
                    )}
                    <div className="contract-picker-search">
                      <input
                        value={card.lookupInput}
                        onChange={(e) => updateCard(card.id, { lookupInput: e.target.value })}
                        placeholder="Paste Kalshi link or ticker"
                        aria-label="Search Kalshi contract"
                      />
                      <button
                        type="button"
                        className="secondary"
                        disabled={card.lookupBusy}
                        onClick={() => void searchContract(card)}
                      >
                        {card.lookupBusy ? 'Loading…' : 'Load'}
                      </button>
                    </div>
                    {card.lookupError && <p className="notice error">{card.lookupError}</p>}
                    {!!contractChoices.length && (
                      <div className="contract-list">
                        {contractChoices.map((alt) => {
                          const currentTicker =
                            card.choosingLeg !== null && card.choosingLeg >= 0
                              ? card.legs[card.choosingLeg]?.ticker
                              : card.instrument?.providerId;
                          const currentOutcome =
                            card.choosingLeg !== null && card.choosingLeg >= 0
                              ? card.legs[card.choosingLeg]?.outcome
                              : card.instrument?.outcome;
                          return (
                            <div className="contract-row" key={alt.ticker}>
                              <span>
                                {alt.yesLabel || alt.title}
                                <small>{alt.ticker}</small>
                              </span>
                              {(['yes', 'no'] as const).map((o) => (
                                <button
                                  type="button"
                                  key={o}
                                  className={
                                    currentTicker === alt.ticker && currentOutcome === o
                                      ? 'active'
                                      : ''
                                  }
                                  onClick={() =>
                                    card.choosingLeg !== null && card.choosingLeg >= 0
                                      ? chooseParlayLeg(card, card.choosingLeg, alt, o)
                                      : chooseContract(card, alt, o)
                                  }
                                >
                                  {o.toUpperCase()}{' '}
                                  <b>{cents(o === 'yes' ? alt.yesAsk : alt.noAsk)}</b>
                                </button>
                              ))}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>

        {!!cards.length && (
          <button
            type="button"
            className="primary"
            disabled={posting || selectedCount === 0}
            onClick={() => void publishSelected()}
          >
            {posting
              ? 'Publishing…'
              : selectedCount === 0 && postedCount > 0
                ? 'All posted'
                : `Publish ${selectedCount} ${selectedCount === 1 ? 'trade' : 'trades'} to the tape →`}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="screenshot-upload">
      <div
        className={`screenshot-drop${dragOver ? ' drag-over' : ''}`}
        onDragOver={(e: DragEvent) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e: DragEvent) => {
          e.preventDefault();
          setDragOver(false);
          if (e.dataTransfer.files?.length) void addFiles(e.dataTransfer.files);
        }}
      >
        <label className="screenshot-drop-label">
          <span>
            <b>Drop, paste, or choose screenshots</b>
            <small>
              Kalshi, DraftKings, FanDuel, Robinhood, Coinbase or any broker · up to {MAX_FILES}{' '}
              images (JPG, PNG, WebP)
            </small>
          </span>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            multiple
            disabled={reading || files.length >= MAX_FILES}
            onChange={(e) => {
              if (e.target.files?.length) void addFiles(e.target.files);
              e.target.value = '';
            }}
          />
        </label>
      </div>

      {!!files.length && (
        <div className="screenshot-thumbs">
          {files.map((f) => (
            <div className="screenshot-thumb" key={f.id}>
              <img src={f.preview} alt={f.name} />
              <button
                type="button"
                className="quiet"
                aria-label={`Remove ${f.name}`}
                disabled={reading}
                onClick={() => setFiles((prev) => prev.filter((x) => x.id !== f.id))}
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}

      <p className="fine">
        Your screenshot is sent to OpenAI to be read. Big Trout doesn&apos;t save it.
        {quota && ` · ${quota.remaining} of ${quota.dailyLimit} reads left today (UTC).`}
      </p>

      <button
        type="button"
        className="primary"
        disabled={!files.length || reading}
        onClick={() => void readScreenshots()}
      >
        {reading ? 'Reading screenshot…' : 'Read screenshot →'}
      </button>
      {reading && (
        <p className="fine" role="status">
          Matching contracts on Kalshi and feeds. Nothing is posted until you confirm.
        </p>
      )}
    </div>
  );
}
