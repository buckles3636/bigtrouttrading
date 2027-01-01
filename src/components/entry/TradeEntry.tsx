import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import Decimal from 'decimal.js';
import { optionSymbol } from '../../../shared/instruments';
import type { HandPrefill } from '../../../shared/review-card';
import { kalshiShareLink, parseAmount, parsePrice, unitsFor } from '../../../shared/trade-entry';
import { currency } from '../../format';
import { ScreenshotEntry } from './ScreenshotEntry';
import {
  attempt,
  cents,
  Details,
  EntryModal,
  extraFields,
  KalshiHelp,
  localNow,
  Platform,
  publish,
  type Common,
  type Extra,
  type Holding,
} from './shared';

type KalshiMarket = {
  ticker: string;
  label: string;
  title?: string;
  yesLabel?: string;
  status?: string;
  yesBid?: string | null;
  yesAsk?: string | null;
  noBid?: string | null;
  noAsk?: string | null;
  last?: string | null;
};
const live = (m: KalshiMarket) => !m.status || ['active', 'open'].includes(m.status);
const kinds: [string, string][] = [
  ['prediction', 'Kalshi / prediction'],
  ['stock', 'Stock'],
  ['etf', 'ETF'],
  ['option', 'Option'],
  ['crypto', 'Crypto'],
  ['perp', 'Coinbase US perps'],
  ['custom', 'Something else'],
];
const recall = (key: string) => {
  try {
    return localStorage.getItem(key) || '';
  } catch {
    return '';
  }
};
const remember = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Private browsing: just don't remember. */
  }
};
const feedFor = (kind: string, alpaca: boolean) =>
  ['stock', 'etf', 'option'].includes(kind) && alpaca
    ? 'alpaca'
    : kind === 'crypto'
      ? 'coinbase'
      : kind === 'prediction'
        ? 'kalshi'
        : kind === 'perp'
          ? 'coinbase_futures'
          : 'manual';

// Catch the common mistake of recording the opposite side: the entered price is much closer to the other side's live price.
function kalshiSideConfirmed(m: KalshiMarket, outcome: string, price: string) {
  if (!m.yesAsk || !m.noAsk || !live(m)) return true;
  const p = Number(price),
    side = Number(outcome === 'no' ? m.noAsk : m.yesAsk),
    other = Number(outcome === 'no' ? m.yesAsk : m.noAsk);
  if (!(p > 0) || Math.abs(p - other) + 0.05 >= Math.abs(p - side)) return true;
  const name = m.yesLabel || m.title || m.ticker,
    yes = `YES — ${name}`,
    no = `NO — not ${name}`;
  return window.confirm(
    `Check the side: ${cents(price)} is close to ${outcome === 'no' ? yes : no} (${cents(String(other))} now), not ${outcome === 'no' ? no : yes} (${cents(String(side))} now).\n\nPress OK to record it as entered, or Cancel to fix it.`,
  );
}
function Choice({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: [string, string][];
  onChange: (v: string) => void;
}) {
  return (
    <div className="segmented entry-choice" role="group" aria-label={label}>
      {options.map(([v, text]) => (
        <button
          type="button"
          key={v}
          className={v === value ? 'active' : ''}
          aria-pressed={v === value}
          onClick={() => onChange(v)}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

type TradeFormProps = {
  api: Common['api'];
  base: string;
  alpaca: boolean;
  /** What the player holds, for the futures margin estimate. */
  holdings: Holding[];
  /** Fields around the shared ones. */
  lead?: ReactNode;
  children?: ReactNode;
  /** The value a futures margin must stay under, and what to call it. */
  marginLimit: string | null;
  marginOf: string;
  cashTypes: [string, string][];
  /** Asks when a cash movement happened too. */
  timed?: boolean;
  /** Optional initial values when switching from screenshot review to hand entry. */
  prefill?: HandPrefill | null;
  submit: [idle: string, busy: string];
  footnote: string;
  onError: (message: string) => void;
  /** `at` is set for timed cash movements only. */
  onEntry: (entry: object, at?: string) => Promise<void>;
};
const cashTypes: [string, string][] = [
  ['withdrawal', 'Withdrawal'],
  ['return', 'Return withdrawn competition money'],
  ['income', 'Income'],
  ['funding', 'Funding'],
];

/** A player publishing under their own name. */
export function TradeEntry({
  api,
  base,
  alpaca,
  screenshotEnabled = false,
  holdings,
  marginLimit,
  onClose,
  onSaved,
}: Common & {
  alpaca: boolean;
  screenshotEnabled?: boolean;
  holdings: Holding[];
  marginLimit: string | null;
}) {
  const [error, setError] = useState('');
  const [entryMode, setEntryMode] = useState<'screenshot' | 'hand'>(
    screenshotEnabled ? 'screenshot' : 'hand',
  );
  const [prefill, setPrefill] = useState<HandPrefill | null>(null);
  return (
    <EntryModal
      title="Put it on the tape."
      intro="Selling something you already hold? Use Sell under My positions."
      error={error}
      onClose={onClose}
    >
      {screenshotEnabled && (
        <Choice
          label="Entry method"
          value={entryMode}
          options={[
            ['screenshot', 'From a screenshot'],
            ['hand', 'By hand'],
          ]}
          onChange={(v) => {
            setError('');
            setEntryMode(v as 'screenshot' | 'hand');
          }}
        />
      )}
      {screenshotEnabled && entryMode === 'screenshot' ? (
        <ScreenshotEntry
          api={api}
          onSaved={onSaved}
          onError={setError}
          onHandPrefill={(data) => {
            setError('');
            setPrefill(data);
            setEntryMode('hand');
          }}
        />
      ) : (
        <TradeForm
          key={prefill ? JSON.stringify(prefill) : 'hand'}
          api={api}
          base={base}
          alpaca={alpaca}
          holdings={holdings}
          cashTypes={cashTypes}
          marginLimit={marginLimit}
          marginOf="your total competition portfolio value"
          prefill={prefill}
          submit={['Publish to the tape →', 'Publishing…']}
          footnote="Published immediately under your name. Trades remain in the audit history."
          onError={setError}
          onEntry={async (entry) => {
            await publish(api, base, entry);
            await onSaved();
          }}
        />
      )}
    </EntryModal>
  );
}

/** Every field of a trade or cash movement. What happens with it is up to `onEntry`. */
export function TradeForm({
  api,
  base,
  alpaca,
  holdings,
  lead,
  children,
  marginLimit,
  marginOf,
  cashTypes,
  timed = false,
  prefill,
  submit: [submitLabel, busyLabel],
  footnote,
  onError: setError,
  onEntry,
}: TradeFormProps) {
  const savedKind = prefill?.kind || recall(base + 'trout_kind'),
    firstKind = kinds.some((k) => k[0] === savedKind) ? savedKind : 'prediction';
  const platformFor = (k: string) =>
    recall(base + 'trout_platform_' + k) ||
    (k === 'prediction' ? 'Kalshi' : k === 'crypto' || k === 'perp' ? 'Coinbase' : '');
  const [activity, setActivity] = useState('trade'),
    [kind, setKind] = useState(firstKind),
    [feed, setFeed] = useState(feedFor(firstKind, alpaca)),
    [side, setSide] = useState<string>(prefill?.side || 'buy'),
    [symbol, setSymbol] = useState(prefill?.symbol || ''),
    [outcome, setOutcome] = useState('yes');
  const [price, setPrice] = useState(prefill?.price || ''),
    [priceEdited, setPriceEdited] = useState(!!prefill?.price),
    [mode, setMode] = useState('units'),
    [amount, setAmount] = useState(prefill?.quantity || ''),
    [platform, setPlatform] = useState(prefill?.platform || platformFor(firstKind)),
    [extra, setExtra] = useState<Extra>({ time: localNow(), note: '' });
  const [option, setOption] = useState({
      expiry: prefill?.optionExpiry || '',
      strike: prefill?.optionStrike || '',
      type: prefill?.optionType || 'call',
      multiplier: '100',
    }),
    [leverage, setLeverage] = useState('10'),
    [margin, setMargin] = useState(''),
    [products, setProducts] = useState<any[]>([]);
  const [link, setLink] = useState(''),
    [markets, setMarkets] = useState<KalshiMarket[]>([]),
    [loading, setLoading] = useState(false),
    [choice, setChoice] = useState(''),
    [linkError, setLinkError] = useState('');
  const [cashType, setCashType] = useState(cashTypes[0][0]),
    [cash, setCash] = useState(''),
    [busy, setBusy] = useState(false);
  const lookup = useRef(0),
    chosen = markets.find((m) => m.ticker === choice),
    dollars = mode === 'dollars' && !['option', 'perp'].includes(kind),
    unit =
      kind === 'prediction' || kind === 'option' || kind === 'perp'
        ? 'contracts'
        : kind === 'stock' || kind === 'etf'
          ? 'shares'
          : 'units';
  useEffect(() => {
    if (kind === 'perp')
      api('coinbase-futures')
        .then((d) => setProducts(d.products))
        .catch((e) => setError(e.message));
  }, [kind]);
  function pickKind(k: string) {
    setKind(k);
    setFeed(feedFor(k, alpaca));
    setPlatform(platformFor(k));
    setSymbol('');
    setPrice('');
    setPriceEdited(false);
    setAmount('');
    setError('');
  }
  // Suggest what the trade would cost now: the ask when buying, the bid when selling. Never replace a typed price.
  function suggest(m: KalshiMarket | undefined, o: string, s: string) {
    if (priceEdited) return;
    const v =
      !m || !live(m)
        ? null
        : o === 'no'
          ? s === 'buy'
            ? m.noAsk
            : m.noBid
          : s === 'buy'
            ? m.yesAsk
            : m.yesBid;
    setPrice(v && Number(v) > 0 && Number(v) < 1 ? String(Number(v)) : '');
  }
  function pickSide(s: string) {
    setSide(s);
    if (feed === 'kalshi') suggest(chosen, outcome, s);
  }
  function pickContract(m: KalshiMarket, o: string) {
    setChoice(m.ticker);
    setOutcome(o);
    suggest(m, o, side);
  }
  async function load(input: string) {
    const run = ++lookup.current;
    setLoading(true);
    setLinkError('');
    setMarkets([]);
    setChoice('');
    try {
      const r = await api('resolve-kalshi', { input });
      if (run === lookup.current) setMarkets(r.markets);
    } catch (e) {
      if (run === lookup.current) setLinkError((e as Error).message);
    } finally {
      if (run === lookup.current) setLoading(false);
    }
  }
  function changeLink(text: string) {
    const shared = kalshiShareLink(text);
    lookup.current++;
    setLoading(false);
    setLinkError('');
    setLink(shared ?? text);
    setMarkets([]);
    setChoice('');
    if (!priceEdited) setPrice('');
  }
  // Load by itself shortly after a full link is pasted; typed tickers use the button.
  useEffect(() => {
    const url = kalshiShareLink(link);
    if (!url) return;
    const t = setTimeout(() => void load(url), 400);
    return () => clearTimeout(t);
  }, [link]);
  const product = products.find((p) => p.id === symbol);
  const units = () =>
    dollars
      ? unitsFor(amount, parsePrice(price, kind), kind)
      : parseAmount(amount, 'quantity').toFixed();
  const preview = attempt(() => {
    const p = parsePrice(price, kind),
      q = new Decimal(units());
    if (kind === 'perp') {
      if (!product) return '';
      const signed = side === 'sell' ? q.neg() : q,
        held = new Decimal(
          holdings.find((h) => h.instrument.id === `perp:coinbase_futures:${product.id}`)
            ?.quantity || 0,
        );
      const closing =
          held.isZero() || held.isPositive() === signed.isPositive()
            ? new Decimal(0)
            : Decimal.min(held.abs(), q),
        opening = q.minus(closing),
        notional = opening.mul(p).mul(product.multiplier);
      const needed = opening.isZero()
        ? new Decimal(0)
        : margin.trim()
          ? parseAmount(margin, 'margin')
          : notional.div(parseAmount(leverage, 'leverage'));
      return `Trade notional ${currency(q.mul(p).mul(product.multiplier))} · Margin for new exposure ${currency(needed)} · ${needed.gt(0) ? notional.div(needed).toFixed(2) : '—'}× leverage. Closing trades release existing margin.`;
    }
    const total = q.mul(p).mul(kind === 'option' ? option.multiplier : 1);
    return `${side === 'buy' ? 'Buy' : 'Sell'} ${q.toFixed()} ${unit} at ${kind === 'prediction' ? cents(p) : currency(p)} = ${currency(total)}${kind === 'prediction' && side === 'buy' ? ` · pays ${currency(q)} if it wins` : ''}`;
  });
  function instrument() {
    const s = symbol.trim().toUpperCase();
    if (kind === 'prediction' && feed === 'kalshi') {
      if (!chosen) throw new Error('Paste your Kalshi link, then tap the side you bet on');
      return {
        id: `kalshi:${chosen.ticker}:${outcome}`,
        label: chosen.ticker,
        kind,
        multiplier: '1',
        currency: 'USD',
        provider: feed,
        providerId: chosen.ticker,
        outcome,
      };
    }
    if (kind === 'perp') {
      if (!product) throw new Error('Choose a Coinbase futures contract');
      return {
        id: `perp:coinbase_futures:${product.id}`,
        label: product.label,
        kind,
        multiplier: product.multiplier,
        currency: 'USD',
        provider: 'coinbase_futures',
        providerId: product.id,
      };
    }
    if (!s) throw new Error('Enter what you traded');
    if (kind === 'option') {
      const strike = parseAmount(option.strike, 'strike').toFixed(),
        multiplier = parseAmount(option.multiplier, 'contract multiplier').toFixed();
      return {
        id: `option:${s}:${option.expiry}:${option.type}:${strike}:${multiplier}`,
        label: `${s} ${option.expiry} ${strike} ${option.type}`,
        kind,
        multiplier,
        currency: 'USD',
        provider: feed,
        providerId: feed === 'alpaca' ? optionSymbol(s, option.expiry, strike, option.type) : '',
        expiry: option.expiry,
        strike,
        optionType: option.type,
      };
    }
    return {
      id: kind === 'prediction' ? `kalshi:${s}:${outcome}` : `${kind}:${feed}:${s}`,
      label: s,
      kind,
      multiplier: '1',
      currency: 'USD',
      provider: feed,
      providerId: feed === 'manual' ? '' : s,
      ...(kind === 'prediction' ? { outcome } : {}),
    };
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      if (activity === 'cash') {
        const negative = cashType === 'funding' && /^\s*-/.test(cash),
          value = parseAmount(negative ? cash.replace('-', '') : cash);
        await onEntry(
          {
            type: cashType,
            amount: (negative ? value.neg() : value).toFixed(),
            note: extra.note,
          },
          timed ? new Date(extra.time).toISOString() : undefined,
        );
      } else {
        const i = instrument(),
          p = parsePrice(price, kind),
          q = units();
        if (i.provider === 'kalshi' && !kalshiSideConfirmed(chosen!, outcome, p)) {
          return;
        }
        await onEntry({
          type: 'trade',
          instrument: i,
          ...(kind === 'perp'
            ? {
                leverage: parseAmount(leverage, 'leverage').toFixed(),
                ...(margin.trim() ? { margin: parseAmount(margin, 'margin').toFixed() } : {}),
              }
            : {}),
          quantity: side === 'sell' ? '-' + q : q,
          price: p,
          platform: platform.trim(),
          ...extraFields(extra),
          note: [extra.note, i.provider === 'kalshi' ? `Kalshi: ${link}` : '']
            .filter(Boolean)
            .join('\n')
            .slice(0, 1000),
        });
        remember(base + 'trout_kind', kind);
        remember(base + 'trout_platform_' + kind, platform.trim());
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit}>
      {lead}
      <Choice
        label="Activity"
        value={activity}
        options={[
          ['trade', 'Trade'],
          ['cash', 'Cash movement'],
        ]}
        onChange={setActivity}
      />
      {activity === 'cash' ? (
        <>
          <div className="form-grid">
            <label>
              Type
              <select value={cashType} onChange={(e) => setCashType(e.target.value)}>
                {cashTypes.map(([v, text]) => (
                  <option key={v} value={v}>
                    {text}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {cashType === 'funding'
                ? 'Funding (USD: negative paid, positive received)'
                : 'Amount (USD)'}
              <input
                required
                inputMode={cashType === 'funding' ? 'text' : 'decimal'}
                value={cash}
                onChange={(e) => setCash(e.target.value)}
              />
            </label>
          </div>
          {timed && (
            <label>
              When it happened
              <input
                type="datetime-local"
                required
                value={extra.time}
                onChange={(e) => setExtra({ ...extra, time: e.target.value })}
              />
            </label>
          )}
          <label>
            Notes
            <textarea
              required={cashType === 'funding'}
              minLength={cashType === 'funding' ? 3 : undefined}
              maxLength={1000}
              value={extra.note}
              onChange={(e) => setExtra({ ...extra, note: e.target.value })}
            />
          </label>
        </>
      ) : (
        <>
          <label>
            What did you trade?
            <select value={kind} onChange={(e) => pickKind(e.target.value)}>
              {kinds.map(([v, text]) => (
                <option key={v} value={v}>
                  {text}
                </option>
              ))}
            </select>
          </label>
          {kind === 'perp' ? (
            <label>
              Coinbase US perpetual contract
              <select required value={symbol} onChange={(e) => setSymbol(e.target.value)}>
                <option value="">Choose a contract</option>
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label} · {p.multiplier} {p.unit} per contract · {p.id}
                  </option>
                ))}
              </select>
            </label>
          ) : kind === 'prediction' && feed === 'kalshi' ? (
            <>
              <label>
                Kalshi link
                <input
                  value={link}
                  onChange={(e) => changeLink(e.target.value)}
                  placeholder="Tap Share in Kalshi, copy, paste here"
                  maxLength={2000}
                />
              </label>
              {linkError && (
                <p className="notice error link-error" role="alert">
                  {linkError}
                </p>
              )}
              {!markets.length &&
                (loading ? (
                  <p className="fine" role="status">
                    Loading contracts…
                  </p>
                ) : (
                  link.trim() &&
                  (!kalshiShareLink(link) || linkError) && (
                    <button
                      type="button"
                      className="secondary entry-load"
                      onClick={() => void load(link)}
                    >
                      Load contracts
                    </button>
                  )
                ))}
              {!!markets.length && (
                <>
                  <p className="fine">
                    Tap the side you bet on. YES means it happens; NO means it doesn’t.
                  </p>
                  <div className="contract-list">
                    {markets.map((m) => (
                      <div className="contract-row" key={m.ticker}>
                        <span>
                          {m.yesLabel || m.label}
                          {!live(m) && <small> · {m.status}</small>}
                          <small>{m.ticker}</small>
                        </span>
                        {(['yes', 'no'] as const).map((o) => (
                          <button
                            type="button"
                            key={o}
                            className={choice === m.ticker && outcome === o ? 'active' : ''}
                            aria-pressed={choice === m.ticker && outcome === o}
                            aria-label={`${o.toUpperCase()} ${m.yesLabel || m.label}`}
                            onClick={() => pickContract(m, o)}
                          >
                            {o.toUpperCase()} <b>{cents(o === 'yes' ? m.yesAsk : m.noAsk)}</b>
                          </button>
                        ))}
                      </div>
                    ))}
                  </div>
                </>
              )}
            </>
          ) : (
            <label>
              {feed === 'coinbase'
                ? 'Coinbase pair (e.g. BTC-USD)'
                : kind === 'custom' || kind === 'prediction'
                  ? 'Unique name'
                  : 'Ticker (e.g. AAPL)'}
              <input
                required
                maxLength={100}
                value={symbol}
                onChange={(e) => setSymbol(e.target.value)}
              />
            </label>
          )}
          {kind === 'prediction' && feed === 'manual' && (
            <label>
              Outcome
              <select value={outcome} onChange={(e) => setOutcome(e.target.value)}>
                <option value="yes">YES</option>
                <option value="no">NO</option>
              </select>
            </label>
          )}
          {kind === 'option' && (
            <div className="form-grid">
              <label>
                Expiry
                <input
                  type="date"
                  required
                  value={option.expiry}
                  onChange={(e) => setOption({ ...option, expiry: e.target.value })}
                />
              </label>
              <label>
                Contract
                <select
                  value={option.type}
                  onChange={(e) => setOption({ ...option, type: e.target.value })}
                >
                  <option value="call">Call</option>
                  <option value="put">Put</option>
                </select>
              </label>
              <label>
                Strike
                <input
                  required
                  inputMode="decimal"
                  value={option.strike}
                  onChange={(e) => setOption({ ...option, strike: e.target.value })}
                />
              </label>
              <label>
                Contract multiplier
                <input
                  required
                  inputMode="decimal"
                  value={option.multiplier}
                  onChange={(e) => setOption({ ...option, multiplier: e.target.value })}
                />
              </label>
            </div>
          )}
          <Choice
            label="Side"
            value={side}
            options={[
              ['buy', 'Buy'],
              ['sell', 'Sell / short'],
            ]}
            onChange={pickSide}
          />
          <div className="form-grid">
            <label>
              {kind === 'prediction'
                ? 'Price (64 or 0.64 = 64¢)'
                : kind === 'perp'
                  ? 'Underlying price on Coinbase'
                  : 'Price per unit (USD)'}
              <input
                required
                inputMode="decimal"
                value={price}
                onChange={(e) => {
                  setPrice(e.target.value);
                  setPriceEdited(!!e.target.value);
                }}
              />
            </label>
            <label>
              {dollars
                ? side === 'buy'
                  ? 'Dollars spent'
                  : 'Dollars received'
                : `Number of ${unit}`}
              <input
                required
                inputMode="decimal"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder={dollars ? '$50' : ''}
              />
            </label>
          </div>
          {kind === 'prediction' && <KalshiHelp />}
          {!['option', 'perp'].includes(kind) && (
            <p className="fine">
              <button
                type="button"
                className="quiet"
                onClick={() => {
                  setMode(dollars ? 'units' : 'dollars');
                  setAmount('');
                }}
              >
                {dollars ? `Enter ${unit} instead` : 'Enter dollars instead'}
              </button>
            </p>
          )}
          {kind === 'perp' && (
            <>
              <div className="form-grid">
                <label>
                  Entry leverage
                  <input
                    required
                    inputMode="decimal"
                    value={leverage}
                    onChange={(e) => setLeverage(e.target.value)}
                  />
                </label>
                <label>
                  Margin (USD, optional)
                  <input
                    inputMode="decimal"
                    value={margin}
                    onChange={(e) => setMargin(e.target.value)}
                    placeholder="Estimated from leverage"
                  />
                </label>
              </div>
              <p className="fine">
                Required position margin (notional ÷ effective leverage) must be strictly less than{' '}
                {marginOf}
                {marginLimit !== null && (
                  <>
                    , now <b>{currency(marginLimit)}</b>
                    {Number(leverage) >= 1 && (
                      <>
                        . At {Number(leverage)}× that is a position under{' '}
                        <b>{currency(Number(marginLimit) * Number(leverage))}</b>
                      </>
                    )}
                  </>
                )}
                Position value is unrealized P&amp;L, not notional. Record funding separately as a
                cash movement.
              </p>
            </>
          )}
          <Platform key={kind} value={platform} onChange={setPlatform} />
          <Details extra={extra} onChange={setExtra} open={timed}>
            {kind !== 'perp' && (
              <label>
                Price feed
                <select
                  value={feed}
                  onChange={(e) => {
                    setFeed(e.target.value);
                    setSymbol('');
                  }}
                >
                  {feedFor(kind, alpaca) !== 'manual' && (
                    <option value={feedFor(kind, alpaca)}>
                      {
                        (
                          {
                            alpaca: 'Alpaca market pricing',
                            coinbase: 'Coinbase USD pair',
                            kalshi: 'Kalshi contract',
                          } as Record<string, string>
                        )[feedFor(kind, alpaca)]
                      }
                    </option>
                  )}
                  <option value="manual">Reviewed manual pricing</option>
                </select>
              </label>
            )}
          </Details>
          {feed === 'manual' && (
            <p className="scoring-note">
              No automatic price: your total shows “Awaiting price” until an administrator reviews
              this position or you sell it. For unlisted tokens, add the network, contract address
              and trading link in Notes.
            </p>
          )}
          <p className="entry-preview" role="status">
            {preview ||
              (dollars
                ? 'Enter the price and dollars. The site works out the quantity.'
                : 'Enter the price and quantity.')}
          </p>
        </>
      )}
      {children}
      <button className="primary" disabled={busy || loading}>
        {busy ? busyLabel : submitLabel}
      </button>
      <p className="fine">{footnote}</p>
    </form>
  );
}
