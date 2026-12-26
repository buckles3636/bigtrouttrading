import Decimal from 'decimal.js';
const root = 'https://api.coinbase.com/api/v3/brokerage/market/products';
async function get(url: string) {
  const r = await fetch(url, { signal: AbortSignal.timeout(10000), redirect: 'error' });
  if (!r.ok) throw new Error('Coinbase futures data is unavailable. Try again shortly.');
  return r.json() as Promise<any>;
}
export function futureMetadata(p: any) {
  const d = p.future_product_details;
  if (
    p.product_type !== 'FUTURE' ||
    d?.venue !== 'cde' ||
    !/perp/i.test(`${d.display_name} ${d.group_description} ${d.contract_display_name}`) ||
    !/^\d+(\.\d+)?$/.test(d.contract_size) ||
    !new Decimal(d.contract_size).gt(0) ||
    !/^[A-Z0-9-]{1,80}$/.test(p.product_id)
  )
    throw new Error('Select a Coinbase US perpetual-style futures contract');
  return {
    id: p.product_id,
    label: String(d.display_name || d.group_description || p.product_id).slice(0, 100),
    multiplier: String(d.contract_size),
    unit: String(d.contract_root_unit),
    price: String(p.price),
    disabled: !!(p.is_disabled || p.trading_disabled),
  };
}
let cached: { at: number; products: ReturnType<typeof futureMetadata>[] } | undefined;
export async function futuresProducts() {
  if (cached && Date.now() - cached.at < 60000) return cached.products;
  const data = await get(root + '?product_type=FUTURE&limit=1000');
  const products = (data.products || []).flatMap((p: any) => {
    try {
      return [futureMetadata(p)];
    } catch {
      return [];
    }
  });
  cached = { at: Date.now(), products };
  return products;
}
export async function futuresProduct(id: string) {
  if (!/^[A-Z0-9-]{1,80}$/.test(id)) throw new Error('Invalid Coinbase contract');
  return futureMetadata(await get(root + '/' + encodeURIComponent(id)));
}
export async function futuresQuote(id: string) {
  const p = await futuresProduct(id);
  if (!/^\d+(\.\d+)?$/.test(p.price) || !new Decimal(p.price).gt(0))
    throw new Error('No usable futures price');
  return {
    price: p.price,
    asOf: new Date().toISOString(),
    source: 'Coinbase US futures product (observed price)',
  };
}
