/**
 * giftVouchers.ts: the rules of a gift voucher, in one place.
 *
 * A voucher starts as a request (no code, no value). Staff phone the buyer,
 * take the payment by hand and then issue it, which is when it gets its
 * code and expiry date. See sql/008_gift_vouchers.sql for the table and
 * routes/giftVouchers.ts + routes/admin/giftVouchers.ts for the endpoints.
 *
 * Everything here is pure (no database), so it is unit-tested directly
 * (giftVouchers.test.ts).
 */
import { randomInt } from 'node:crypto';
import { Prisma, type GiftVoucherStatus } from '@prisma/client';
import { AppError } from './errors.js';

/** Off the combined price of the chosen services. Agreed with the spa. */
export const GIFT_VOUCHER_DISCOUNT_PERCENT = 10;

/** Every voucher can be used until this day (Kigali calendar), whenever it
 *  was bought, and none are sold or issued after it. Set by the CEO. */
export const GIFT_VOUCHER_LAST_DAY = '2027-01-15';

/** Services on one voucher. Plenty for a gift; stops a runaway form. */
export const GIFT_VOUCHER_MAX_SERVICES = 10;

/** How staff took the money. Mobile Money first: it is how most Rwandans pay. */
export const GIFT_VOUCHER_PAYMENT_METHODS = ['momo', 'cash', 'card', 'bank_transfer', 'other'] as const;
export type GiftVoucherPaymentMethod = (typeof GIFT_VOUCHER_PAYMENT_METHODS)[number];

// ────────────────────────────────────────────────────────────
// Price
// ────────────────────────────────────────────────────────────

export interface VoucherPrice {
  subtotal: Prisma.Decimal;
  discountPercent: Prisma.Decimal;
  discountAmount: Prisma.Decimal;
  total: Prisma.Decimal;
}

/**
 * Sum of the services' own prices, minus the voucher discount. The discount
 * is rounded to a whole franc (RWF has no coins below 1), half up, so the
 * total is always a whole number and total = subtotal - discount exactly,
 * which the database also checks.
 */
export function priceVoucher(prices: Prisma.Decimal.Value[]): VoucherPrice {
  if (!prices.length) throw AppError.validation('Choose at least one service.');
  const subtotal = prices.reduce<Prisma.Decimal>((sum, p) => sum.add(p), new Prisma.Decimal(0));
  const discountPercent = new Prisma.Decimal(GIFT_VOUCHER_DISCOUNT_PERCENT);
  const discountAmount = subtotal
    .mul(discountPercent)
    .div(100)
    .toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP);
  return { subtotal, discountPercent, discountAmount, total: subtotal.sub(discountAmount) };
}

// ────────────────────────────────────────────────────────────
// Code
// ────────────────────────────────────────────────────────────

/** No 0/O, 1/I/L: a code read out over the phone must not be misheard. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_PREFIX = 'GIFT';

/**
 * GIFT-7K3P-9QXM. Eight characters from a 31-letter alphabet, about 40 bits,
 * from the OS's secure random source: not guessable, and the public lookup
 * is rate-limited on top.
 */
export function generateVoucherCode(): string {
  let body = '';
  for (let i = 0; i < 8; i++) body += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `${CODE_PREFIX}-${body.slice(0, 4)}-${body.slice(4)}`;
}

/**
 * Turns whatever someone typed or scanned ("gift 7k3p 9qxm", "7K3P9QXM",
 * "GIFT-7K3P-9QXM") into the stored form, or null if it cannot be a code.
 */
export function normalizeVoucherCode(input: string): string | null {
  let raw = input.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (raw.startsWith(CODE_PREFIX)) raw = raw.slice(CODE_PREFIX.length);
  if (raw.length !== 8) return null;
  for (const ch of raw) if (!CODE_ALPHABET.includes(ch)) return null;
  return `${CODE_PREFIX}-${raw.slice(0, 4)}-${raw.slice(4)}`;
}

// ────────────────────────────────────────────────────────────
// Dates (the spa's calendar is Kigali's, UTC+2 all year, no DST)
// ────────────────────────────────────────────────────────────

const KIGALI_OFFSET_MS = 2 * 60 * 60 * 1000;

/** Today's date in Kigali, as a Date at UTC midnight (how @db.Date values come back). */
export function kigaliToday(now: Date = new Date()): Date {
  const local = new Date(now.getTime() + KIGALI_OFFSET_MS);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()));
}

/** Last day a voucher can be used: the fixed offer end date, valid through that whole day. */
export function voucherExpiry(): Date {
  return new Date(`${GIFT_VOUCHER_LAST_DAY}T00:00:00Z`);
}

/** Whether vouchers can still be sold and issued today (Kigali calendar). */
export function giftOfferOpen(now: Date = new Date()): boolean {
  return kigaliToday(now).getTime() <= voucherExpiry().getTime();
}

/** YYYY-MM-DD of a @db.Date value. */
export function isoDate(d: Date | null | undefined): string | null {
  return d ? d.toISOString().slice(0, 10) : null;
}

// ────────────────────────────────────────────────────────────
// Status
// ────────────────────────────────────────────────────────────

/** What staff and the recipient see: the stored status, plus "expired". */
export type GiftVoucherDisplayStatus = GiftVoucherStatus | 'expired';

export function displayStatus(
  v: { status: GiftVoucherStatus; expiresOn: Date | null },
  now: Date = new Date(),
): GiftVoucherDisplayStatus {
  if (v.status === 'issued' && v.expiresOn && v.expiresOn.getTime() < kigaliToday(now).getTime()) return 'expired';
  return v.status;
}

/**
 * Who may move a voucher where. Issuing is its own endpoint (it needs the
 * payment details and an admin); this covers the rest.
 *
 *   requested -> contacted -> issued -> redeemed
 *        +-----------+-----------+--> cancelled
 */
const ALLOWED: Record<GiftVoucherStatus, GiftVoucherStatus[]> = {
  requested: ['contacted', 'issued', 'cancelled'],
  contacted: ['issued', 'cancelled'],
  issued: ['redeemed', 'cancelled'],
  redeemed: [],
  cancelled: [],
};

export function canMove(from: GiftVoucherStatus, to: GiftVoucherStatus): boolean {
  return ALLOWED[from].includes(to);
}

/** Statuses a move to `to` may start from (for the guarded UPDATE ... WHERE status IN). */
export function sourcesOf(to: GiftVoucherStatus): GiftVoucherStatus[] {
  return (Object.keys(ALLOWED) as GiftVoucherStatus[]).filter((from) => ALLOWED[from].includes(to));
}

// ────────────────────────────────────────────────────────────
// Phone numbers, for WhatsApp links
// ────────────────────────────────────────────────────────────

/**
 * International digits for wa.me. Rwandan numbers are written 078/079/072/073
 * locally; anything starting with 0 is taken as Rwandan, anything with a +
 * or country code is kept. Returns null when there is not a plausible number.
 */
export function whatsappDigits(phone: string): string | null {
  let digits = phone.replace(/[^0-9]/g, '');
  if (phone.trim().startsWith('00')) digits = digits.slice(2);
  else if (digits.startsWith('0')) digits = `250${digits.slice(1)}`;
  else if (digits.length === 9 && digits.startsWith('7')) digits = `250${digits}`;
  return digits.length >= 10 && digits.length <= 15 ? digits : null;
}
