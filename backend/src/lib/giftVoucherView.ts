/**
 * giftVoucherView.ts: how a gift voucher is shown to each audience.
 *
 *  - serializeAdminGiftVoucher: everything, for signed-in staff.
 *  - serializePublicGiftVoucher: the voucher page anyone with the code can
 *    open. No phone numbers or emails, no payment details, no staff notes.
 *  - giftVoucherEmailContext: what the email templates need.
 */
import type { Prisma } from '@prisma/client';
import { env } from '../config/env.js';
import { displayStatus, isoDate, whatsappDigits } from './giftVouchers.js';
import type { GiftVoucherEmailContext } from './emailTemplates.js';

/** The relations every voucher read loads. */
export const giftVoucherInclude = {
  items: { orderBy: { displayOrder: 'asc' } },
  issuedBy: { select: { id: true, fullName: true } },
  redeemedBy: { select: { id: true, fullName: true } },
} as const satisfies Prisma.GiftVoucherInclude;

export type GiftVoucherWithRelations = Prisma.GiftVoucherGetPayload<{ include: typeof giftVoucherInclude }>;

/** Where the voucher's own page lives, see BOOKING_SITE_URL in config/env.ts. */
export function voucherPageUrl(code: string): string {
  const base = (env.BOOKING_SITE_URL ?? env.DASHBOARD_URL).replace(/\/+$/, '');
  return `${base}/voucher/${encodeURIComponent(code)}`;
}

function money(d: Prisma.Decimal): string {
  return d.toFixed(2);
}

function items(v: GiftVoucherWithRelations) {
  return v.items.map((i) => ({
    treatment_id: i.treatmentId,
    name: i.treatmentName,
    price: money(i.price),
    duration_minutes: i.durationMinutes,
  }));
}

function pricing(v: GiftVoucherWithRelations) {
  return {
    subtotal_amount: money(v.subtotalAmount),
    discount_percent: v.discountPercent.toFixed(0),
    discount_amount: money(v.discountAmount),
    total_amount: money(v.totalAmount),
  };
}

/** Who the finished voucher goes to, per the buyer's choice. */
function deliveryTarget(v: GiftVoucherWithRelations) {
  return v.deliverTo === 'recipient'
    ? { name: v.recipientName, phone: v.recipientPhone, email: v.recipientEmail }
    : { name: v.buyerName, phone: v.buyerPhone, email: v.buyerEmail };
}

/**
 * A wa.me link with the voucher message already written, for staff to send
 * from the spa's own WhatsApp. Only for a voucher that can still be used.
 */
function whatsappUrl(v: GiftVoucherWithRelations): string | null {
  if (!v.code || displayStatus(v) !== 'issued') return null;
  const target = deliveryTarget(v);
  const digits = whatsappDigits(target.phone);
  if (!digits) return null;
  const firstName = target.name.trim().split(/\s+/)[0] ?? target.name;
  const until = v.expiresOn
    ? v.expiresOn.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
    : '';
  const opening =
    v.deliverTo === 'recipient'
      ? `Hello ${firstName}, ${v.buyerName} has sent you a gift voucher for d'Vine Spa.`
      : `Hello ${firstName}, your d'Vine Spa gift voucher for ${v.recipientName} is ready.`;
  const text = [
    opening,
    '',
    `Voucher code: ${v.code}`,
    `Includes: ${v.items.map((i) => i.treatmentName).join(', ')}`,
    `Valid until: ${until}`,
    '',
    `See the voucher: ${voucherPageUrl(v.code)}`,
    '',
    'To use it, book your visit with us and show the voucher at reception.',
  ].join('\n');
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
}

export function serializeAdminGiftVoucher(v: GiftVoucherWithRelations) {
  const target = deliveryTarget(v);
  return {
    id: v.id,
    request_reference: v.requestReference,
    status: displayStatus(v),
    buyer: { full_name: v.buyerName, phone_number: v.buyerPhone, email: v.buyerEmail },
    recipient: { full_name: v.recipientName, phone_number: v.recipientPhone, email: v.recipientEmail },
    message: v.message,
    deliver_to: v.deliverTo,
    delivery: {
      full_name: target.name,
      phone_number: target.phone,
      email: target.email,
      whatsapp_url: whatsappUrl(v),
    },
    items: items(v),
    ...pricing(v),
    code: v.code,
    voucher_url: v.code ? voucherPageUrl(v.code) : null,
    issued_at: v.issuedAt,
    expires_on: isoDate(v.expiresOn),
    issued_by: v.issuedBy ? { id: v.issuedBy.id, full_name: v.issuedBy.fullName } : null,
    payment_method: v.paymentMethod,
    payment_reference: v.paymentReference,
    contacted_at: v.contactedAt,
    sent_at: v.sentAt,
    redeemed_at: v.redeemedAt,
    redeemed_by: v.redeemedBy ? { id: v.redeemedBy.id, full_name: v.redeemedBy.fullName } : null,
    cancelled_at: v.cancelledAt,
    cancellation_reason: v.cancellationReason,
    staff_notes: v.staffNotes,
    created_at: v.createdAt,
    updated_at: v.updatedAt,
  };
}

/** The voucher page. Only ever called for issued (or used/expired) vouchers. */
export function serializePublicGiftVoucher(v: GiftVoucherWithRelations) {
  const status = displayStatus(v);
  return {
    code: v.code,
    status: status === 'issued' ? ('valid' as const) : status,
    recipient_name: v.recipientName,
    buyer_name: v.buyerName,
    message: v.message,
    items: v.items.map((i) => ({ name: i.treatmentName, price: money(i.price), duration_minutes: i.durationMinutes })),
    ...pricing(v),
    issued_at: v.issuedAt,
    expires_on: isoDate(v.expiresOn),
    redeemed_at: v.redeemedAt,
  };
}

export function giftVoucherEmailContext(v: GiftVoucherWithRelations): GiftVoucherEmailContext {
  return {
    requestReference: v.requestReference ?? '',
    buyerName: v.buyerName,
    buyerPhone: v.buyerPhone,
    buyerEmail: v.buyerEmail,
    recipientName: v.recipientName,
    recipientPhone: v.recipientPhone,
    deliverTo: v.deliverTo,
    message: v.message,
    services: v.items.map((i) => ({ name: i.treatmentName, price: money(i.price) })),
    subtotal: money(v.subtotalAmount),
    discountPercent: v.discountPercent.toFixed(0),
    discountAmount: money(v.discountAmount),
    total: money(v.totalAmount),
    code: v.code,
    expiresOn: v.expiresOn,
    voucherUrl: v.code ? voucherPageUrl(v.code) : null,
  };
}

/** The email address the finished voucher goes to, or null (send by WhatsApp). */
export function deliveryEmail(v: GiftVoucherWithRelations): string | null {
  return deliveryTarget(v).email ?? null;
}
