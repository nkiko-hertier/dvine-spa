import { describe, it, expect } from 'vitest';
import {
  canMove,
  displayStatus,
  generateVoucherCode,
  kigaliToday,
  normalizeVoucherCode,
  priceVoucher,
  sourcesOf,
  voucherExpiry,
  giftOfferOpen,
  whatsappDigits,
} from './giftVouchers.js';

describe('priceVoucher', () => {
  it("matches the client's worked example: 30,000 + 20,000 less 10% is 45,000", () => {
    const p = priceVoucher(['30000.00', '20000.00']);
    expect(p.subtotal.toFixed(2)).toBe('50000.00');
    expect(p.discountAmount.toFixed(2)).toBe('5000.00');
    expect(p.total.toFixed(2)).toBe('45000.00');
    expect(p.discountPercent.toFixed(0)).toBe('10');
  });

  it('rounds the discount to a whole franc and keeps total = subtotal - discount', () => {
    const p = priceVoucher(['7333.00']); // 10% = 733.3
    expect(p.discountAmount.toFixed(2)).toBe('733.00');
    expect(p.total.toFixed(2)).toBe('6600.00');
    expect(p.subtotal.sub(p.discountAmount).equals(p.total)).toBe(true);

    const half = priceVoucher(['7335.00']); // 733.5 rounds up
    expect(half.discountAmount.toFixed(2)).toBe('734.00');
  });

  it('refuses an empty selection', () => {
    expect(() => priceVoucher([])).toThrow();
  });
});

describe('voucher codes', () => {
  it('look like GIFT-XXXX-XXXX with no easily confused characters', () => {
    for (let i = 0; i < 500; i++) {
      const code = generateVoucherCode();
      expect(code).toMatch(/^GIFT-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
    }
  });

  it('are not repeated in a large sample', () => {
    const seen = new Set(Array.from({ length: 5000 }, generateVoucherCode));
    expect(seen.size).toBe(5000);
  });

  it('accept what people actually type or scan', () => {
    expect(normalizeVoucherCode('GIFT-7K3P-9QXM')).toBe('GIFT-7K3P-9QXM');
    expect(normalizeVoucherCode('gift 7k3p 9qxm')).toBe('GIFT-7K3P-9QXM');
    expect(normalizeVoucherCode('7K3P9QXM')).toBe('GIFT-7K3P-9QXM');
    expect(normalizeVoucherCode(' 7k3p-9qxm ')).toBe('GIFT-7K3P-9QXM');
  });

  it('reject anything that cannot be a code', () => {
    expect(normalizeVoucherCode('')).toBeNull();
    expect(normalizeVoucherCode('GIFT-7K3P')).toBeNull();
    expect(normalizeVoucherCode('GIFT-7K3P-9QXM-AAAA')).toBeNull();
    expect(normalizeVoucherCode('GIFT-0K3P-9QXM')).toBeNull(); // 0 is never used
    expect(normalizeVoucherCode("'; DROP TABLE gift_vouchers; --")).toBeNull();
  });
});

describe('dates (Kigali, UTC+2)', () => {
  it("uses Kigali's date, not the server's", () => {
    // 23:30 UTC on 31 Dec is already 1 Jan in Kigali.
    expect(kigaliToday(new Date('2026-12-31T23:30:00Z')).toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(kigaliToday(new Date('2026-12-31T21:59:00Z')).toISOString()).toBe('2026-12-31T00:00:00.000Z');
  });

  it('every voucher ends on 15 January 2027', () => {
    expect(voucherExpiry().toISOString().slice(0, 10)).toBe('2027-01-15');
  });

  it('sells through 15 January in Kigali and stops after it', () => {
    expect(giftOfferOpen(new Date('2027-01-15T21:59:00Z'))).toBe(true); // 23:59 Kigali
    expect(giftOfferOpen(new Date('2027-01-15T22:00:00Z'))).toBe(false); // 16 Jan, 00:00 Kigali
  });

});

describe('status', () => {
  const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

  it('is usable through its last day and expired the day after', () => {
    const v = { status: 'issued' as const, expiresOn: day('2027-06-12') };
    expect(displayStatus(v, new Date('2027-06-12T21:00:00Z'))).toBe('issued'); // 23:00 in Kigali
    expect(displayStatus(v, new Date('2027-06-12T22:00:00Z'))).toBe('expired'); // midnight in Kigali
  });

  it('never calls a used or cancelled voucher expired', () => {
    expect(displayStatus({ status: 'redeemed', expiresOn: day('2020-01-01') })).toBe('redeemed');
    expect(displayStatus({ status: 'cancelled', expiresOn: day('2020-01-01') })).toBe('cancelled');
  });

  it('only allows the agreed moves', () => {
    expect(canMove('requested', 'issued')).toBe(true);
    expect(canMove('contacted', 'issued')).toBe(true);
    expect(canMove('issued', 'redeemed')).toBe(true);
    expect(canMove('requested', 'redeemed')).toBe(false); // never without payment
    expect(canMove('redeemed', 'redeemed')).toBe(false); // used once only
    expect(canMove('cancelled', 'issued')).toBe(false);
    expect(sourcesOf('redeemed')).toEqual(['issued']);
    expect(sourcesOf('issued').sort()).toEqual(['contacted', 'requested']);
  });
});

describe('whatsappDigits', () => {
  it('turns Rwandan local numbers into international ones', () => {
    expect(whatsappDigits('0788 123 456')).toBe('250788123456');
    expect(whatsappDigits('788123456')).toBe('250788123456');
    expect(whatsappDigits('+250 788 123 456')).toBe('250788123456');
    expect(whatsappDigits('00250788123456')).toBe('250788123456');
    expect(whatsappDigits('+44 7700 900123')).toBe('447700900123');
  });

  it('gives up on something too short to dial', () => {
    expect(whatsappDigits('12345')).toBeNull();
  });
});
