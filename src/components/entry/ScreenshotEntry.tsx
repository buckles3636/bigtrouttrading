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

type MatchedLeg = {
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
  alternatives: Alternative[];
};

type ReviewCard = {
  id: string;
  selected: boolean;
  action: 'buy' | 'sell';
  kind: 'stock' | 'etf' | 'option' | 'crypto' | 'perp' | 'prediction' | 'custom';
  platform: string;
  bet: string | null;
  matchQuality: 'exact' | 'closest' | 'none';
  closestNote: string | null;
  instrument: any | null;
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
  legs: MatchedLeg[];
  alternatives: Alternative[];
  prefill: HandPrefill;
  // Client-only UI state
  timeLocal: string;
  note: string;
  requestId: string;
  posted: boolean;
  postError: string;
  choosing: boolean;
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
  if (!Number.isFinite(t)) return localNow();
  return new Date(t - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};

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
      setTopWarnings(result.warnings || []);
      const mapped: ReviewCard[] = (result.trades || []).map((t: any) => ({
        ...t,
        timeLocal: isoToLocal(t.executedAt),
        note: '',
        requestId: crypto.randomUUID(),
        posted: false,
        postError: '',
        choosing: false,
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
    updateCard(
      card.id,
      {
        instrument: inst,
        matchQuality: 'exact',
        closestNote: null,
        livePrice: live,
        liveSource: 'Kalshi',
        choosing: false,
        missingFields: card.missingFields.filter((f) => f !== 'contract'),
        warnings: card.warnings.filter((w) => !w.includes('No matching Kalshi contract')),
        selected: !card.alreadyDecided && !card.bonusBet,
      },
      true,
    );
  }

  function buildEventPayload(card: ReviewCard) {
    if (!card.instrument) throw new Error('Choose a contract or enter this trade by hand.');
    if (!card.platform.trim()) throw new Error('Choose a platform.');
    const qty = parseAmount(card.quantity, 'quantity');
    const price = parsePrice(card.price, card.instrument.kind);
    const fee = parseAmount(card.fee || '0', 'fee');
    let instrument = card.instrument;
    // Keep stakeBack synced with edited price on a whole-number-line buy so the server derives the matching ID.
    if (instrument.legs?.length === 1 && instrument.legs[0].tie && card.action === 'buy') {
      const { id: _id, providerId: _pid, ...rest } = instrument;
      instrument = { ...rest, stakeBack: price };
    }
    return {
      type: 'trade',
      instrument,
      quantity: (card.action === 'sell' ? qty.neg() : qty).toFixed(),
      price,
      fee: fee.toFixed(),
      platform: card.platform.trim(),
      ...(card.bet ? { bet: card.bet } : {}),
      executedAt: new Date(card.timeLocal).toISOString(),
      note: card.note.trim().slice(0, 1000),
    };
  }

  async function publishSelected() {
    if (!cards || posting) return;
    const toPost = cards.filter((c) => c.selected && !c.posted && !c.alreadyDecided);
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
    const selectedCount = cards.filter((c) => c.selected && !c.posted && !c.alreadyDecided).length;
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
            const preview = attempt(() => {
              const p = parsePrice(card.price, card.kind);
              const q = parseAmount(card.quantity, 'quantity');
              const mult = card.instrument?.multiplier || '1';
              const cost = q.mul(p).mul(mult);
              return `${card.action === 'sell' ? 'Sell' : 'Buy'} ${q.toFixed()} at ${card.kind === 'prediction' ? cents(p) : currency(p)} = ${currency(cost)}${card.kind === 'prediction' && card.action === 'buy' ? ` · pays ${currency(q)} if it wins` : ''}`;
            });
            const contractChoices = card.lookupResults.length
              ? card.lookupResults
              : card.alternatives;
            return (
              <article
                key={card.id}
                className={`review-card${card.posted ? ' posted' : ''}${card.alreadyDecided ? ' decided' : ''}`}
              >
                <div className="review-card-head">
                  <label className="review-check">
                    <input
                      type="checkbox"
                      checked={card.selected}
                      disabled={card.posted || card.alreadyDecided || posting}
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
                          : card.matchQuality === 'closest'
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
                          : card.matchQuality === 'none'
                            ? 'No match'
                            : 'Matched'}
                  </span>
                </div>

                {card.instrument && (
                  <p className="review-follows">
                    Follows: <b>{card.instrument.label}</b>
                    {card.instrument.outcome && ` · ${card.instrument.outcome.toUpperCase()}`}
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
                )}

                {card.closestNote && <p className="review-closest">{card.closestNote}</p>}

                {!!card.legs.length && card.legs.length > 1 && (
                  <ul className="review-legs">
                    {card.legs.map((l, i) => (
                      <li key={i}>
                        <b>{l.bet}</b>
                        {l.title
                          ? ` · follows: ${l.outcome === 'no' ? 'NO: ' : ''}${l.title}`
                          : ' · no matching contract'}
                        {l.tie && ' (whole-number line)'}
                        {l.closestNote && <small> · {l.closestNote}</small>}
                      </li>
                    ))}
                  </ul>
                )}

                {card.legs.length === 1 && card.legs[0].tie && (
                  <p className="fine">Whole-number line · exact tie returns your stake.</p>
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
                        className={card.missingFields.includes('quantity') ? 'missing-field' : ''}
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
                          onChange={(e) =>
                            updateCard(
                              card.id,
                              {
                                quantity: e.target.value,
                                missingFields: card.missingFields.filter((f) => f !== 'quantity'),
                              },
                              true,
                            )
                          }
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
                      <label>
                        Execution time
                        <input
                          type="datetime-local"
                          value={card.timeLocal}
                          disabled={posting}
                          onChange={(e) => updateCard(card.id, { timeLocal: e.target.value }, true)}
                        />
                      </label>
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
                          onClick={() => updateCard(card.id, { choosing: !card.choosing })}
                        >
                          {card.choosing ? 'Hide contracts' : 'Choose another contract'}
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

                {card.choosing && !card.posted && (
                  <div className="contract-picker">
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
                        {contractChoices.map((alt) => (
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
                                  card.instrument?.providerId === alt.ticker &&
                                  card.instrument?.outcome === o
                                    ? 'active'
                                    : ''
                                }
                                onClick={() => chooseContract(card, alt, o)}
                              >
                                {o.toUpperCase()}{' '}
                                <b>{cents(o === 'yes' ? alt.yesAsk : alt.noAsk)}</b>
                              </button>
                            ))}
                          </div>
                        ))}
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
