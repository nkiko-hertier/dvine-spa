/**
 * giftVoucherNotifications.ts: emails and phone alerts for gift vouchers.
 *
 * Same contract as emailNotifications.ts: these never throw (a failed email
 * must not turn a saved request into an error for the customer), they log
 * instead. Call them through deferAfterResponse after the response is sent,
 * except sendGiftVoucherEmail, which staff trigger on purpose and need the
 * result of.
 */
import { prisma } from './prisma.js';
import { sendEmail, sendEmailToMany } from './email.js';
import { env } from '../config/env.js';
import { logger } from './logger.js';
import { notifyAllStaff } from './push.js';
import { giftVoucherIssued, giftVoucherRequestedBuyer, giftVoucherRequestStaffAlert } from './emailTemplates.js';
import { deliveryEmail, giftVoucherEmailContext, type GiftVoucherWithRelations } from './giftVoucherView.js';

/** Receipt to the buyer, if they gave an email. */
export async function notifyBuyerGiftVoucherRequested(v: GiftVoucherWithRelations): Promise<void> {
  try {
    if (!v.buyerEmail) return;
    const { subject, html } = giftVoucherRequestedBuyer(giftVoucherEmailContext(v));
    await sendEmail({ to: v.buyerEmail, subject, html });
  } catch (err) {
    logger.error({ err, giftVoucherId: v.id }, 'notifyBuyerGiftVoucherRequested failed');
  }
}

/** Email and phone alert to staff: a buyer is waiting for a call. */
export async function notifyStaffGiftVoucherRequested(v: GiftVoucherWithRelations): Promise<void> {
  try {
    const staff = await prisma.staff.findMany({ where: { isActive: true }, select: { email: true } });
    const emails = staff.map((s) => s.email).filter(Boolean);
    const ctx = giftVoucherEmailContext(v);
    const { subject, html } = giftVoucherRequestStaffAlert(ctx, env.DASHBOARD_URL.replace(/\/+$/, ''));
    await Promise.all([
      emails.length ? sendEmailToMany(emails, subject, html) : Promise.resolve(),
      notifyAllStaff({
        title: 'New gift voucher request',
        body: `${v.buyerName} for ${v.recipientName}: ${Number(v.totalAmount).toLocaleString('en-US')} RWF. Call to arrange payment.`,
        url: `/dashboard/gift-vouchers?search=${encodeURIComponent(v.requestReference ?? v.buyerPhone)}`,
        tag: `gift-voucher-${v.id}`,
        urgent: true,
      }),
    ]);
  } catch (err) {
    logger.error({ err, giftVoucherId: v.id }, 'notifyStaffGiftVoucherRequested failed');
  }
}

/**
 * Sends the finished voucher to the person the buyer chose.
 *  - 'no_email': nobody to email (staff send it by WhatsApp instead)
 *  - 'failed'  : the email provider is missing or refused it
 *  - 'sent'    : the provider accepted it
 */
export async function sendGiftVoucherEmail(v: GiftVoucherWithRelations): Promise<'sent' | 'no_email' | 'failed'> {
  const to = deliveryEmail(v);
  if (!to) return 'no_email';
  const { subject, html } = giftVoucherIssued(giftVoucherEmailContext(v));
  return (await sendEmail({ to, subject, html })) ? 'sent' : 'failed';
}
