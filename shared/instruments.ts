import Decimal from 'decimal.js';
export function optionSymbol(root: string, expiry: string, strike: string, type: string) {
  if (
    !/^[A-Z][A-Z0-9]{0,5}$/.test(root) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(expiry) ||
    !['call', 'put'].includes(type)
  )
    throw new Error('Check the option root, expiry and call/put');
  const encoded = new Decimal(strike).mul(1000);
  if (!encoded.isInteger() || encoded.lte(0) || encoded.gt(99999999))
    throw new Error('Option strike must fit OCC precision (up to three decimal places)');
  return (
    root +
    expiry.slice(2).replaceAll('-', '') +
    (type === 'call' ? 'C' : 'P') +
    encoded.toFixed(0).padStart(8, '0')
  );
}
