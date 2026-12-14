import { Router, type Request } from 'express';
import { Prisma, UserRole, type GiftVoucherStatus } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { ok, okList, parsePagination, buildPaginationMeta } from '../../lib/response.js';
import { AppError } from '../../lib/errors.js';
import { parseOrThrow } from '../../lib/validate.js';
import { asString } from '../../lib/queryParams.js';
import { requireRole } from '../../middleware/auth.js';
import {
  giftVoucherCancelSchema,
  giftVoucherIssueSchema,
  giftVoucherNotesSchema,
  giftVoucherSentSchema,
  giftVoucherStatusFilterSchema,
} from '../../schemas/index.js';
import {
  generateVoucherCode,
  giftOfferOpen,
  kigaliToday,
  normalizeVoucherCode,
  sourcesOf,
  voucherExpiry,
} from '../../lib/giftVouchers.js';
import {
  giftVoucherInclude,
  serializeAdminGiftVoucher,
  type GiftVoucherWithRelations,
} from '../../lib/giftVoucherView.js';
import { sendGiftVoucherEmail } from '../../lib/giftVoucherNotifications.js';
import { deferAfterResponse } from '../../lib/deferredWork.js';
import { logger } from '../../lib/logger.js';

/**
 * /admin/gift-vouchers. Every route is behind requireAuth (admin/index.ts).
 *
 * Who can do what:
 *   any staff : list, view, look up a code, mark contacted, send, redeem,
 *               cancel a request that has not been paid, edit notes
 *   admin only: confirm payment (issue), cancel a voucher already issued
 *
 * Every change is a guarded UPDATE ... WHERE status IN (...) so two people
 * pressing the same button at once cannot both succeed (a voucher can only
 * be redeemed once), and each change writes a gift_voucher_events row in
 * the same transaction. Inside a transaction only `tx` is used: on Vercel
 * the pool has one connection, and a query on `prisma` there would wait on
 * the transaction holding it.
 */
export const adminGiftVouchersRouter = Router();

const idSchema = z.string().uuid();

function staffId(req: Request): string {
  // requireAuth always sets it before any route here runs.
  return req.staff!.id;
}

async function loadOrThrow(id: string): Promise<GiftVoucherWithRelations> {
  if (!idSchema.safeParse(id).success) throw AppError.notFound('Gift voucher not found.');
  const voucher = await prisma.giftVoucher.findUnique({ where: { id }, include: giftVoucherInclude });
  if (!voucher) throw AppError.notFound('Gift voucher not found.');
  return voucher;
}

/** A plain-language reason a move was refused, from the voucher's current state. */
function refusal(v: GiftVoucherWithRelations, action: string): AppError {
  const today = kigaliToday();
  if (v.status === 'issued' && v.expiresOn && v.expiresOn < today) {
    return AppError.conflict(`This voucher expired on ${v.expiresOn.toISOString().slice(0, 10)}, so it cannot be ${action}.`);
  }
  const state: Record<GiftVoucherStatus, string> = {
    requested: 'still a request (not paid yet)',
    contacted: 'still a request (not paid yet)',
    issued: 'already issued',
    redeemed: `already used${v.redeemedAt ? ` on ${v.redeemedAt.toISOString().slice(0, 10)}` : ''}`,
    cancelled: 'cancelled',
  };
  return AppError.conflict(`This voucher is ${state[v.status]}, so it cannot be ${action}.`);
}

/**
 * Moves a voucher to `to` only if it is still in one of the states that
 * may lead there (and, for anything needing a live voucher, not expired).
 * Returns false when someone else got there first or the move is not
 * allowed; the caller turns that into a clear refusal.
 */
async function guardedMove(
  id: string,
  to: GiftVoucherStatus,
  data: Prisma.GiftVoucherUncheckedUpdateManyInput,
  event: { staffId: string; action: string; notes?: string | null },
  extraWhere: Prisma.GiftVoucherWhereInput = {},
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.giftVoucher.updateMany({
      where: { id, status: { in: sourcesOf(to) }, ...extraWhere },
      data: { ...data, status: to },
    });
    if (count !== 1) return false;
    await tx.giftVoucherEvent.create({
      data: { giftVoucherId: id, staffId: event.staffId, action: event.action, notes: event.notes ?? null },
    });
    return true;
  });
}

// ────────────────────────────────────────────────────────────
// Reads
// ────────────────────────────────────────────────────────────

/** GET /admin/gift-vouchers?status=&search=&page=&limit= */
adminGiftVouchersRouter.get('/', async (req, res, next) => {
  try {
    const { page, limit, offset } = parsePagination(req.query);
    const statusRaw = asString(req.query.status);
    const status = statusRaw ? parseOrThrow(giftVoucherStatusFilterSchema, statusRaw) : undefined;
    const search = asString(req.query.search)?.trim();
    const today = kigaliToday();

    // "issued" means still usable; "expired" is issued with its date passed.
    const statusWhere: Prisma.GiftVoucherWhereInput =
      status === 'expired'
        ? { status: 'issued', expiresOn: { lt: today } }
        : status === 'issued'
          ? { status: 'issued', expiresOn: { gte: today } }
          : status
            ? { status }
            : {};

    const code = search ? normalizeVoucherCode(search) : null;
    const searchWhere: Prisma.GiftVoucherWhereInput = search
      ? {
          OR: [
            { requestReference: { contains: search, mode: 'insensitive' } },
            ...(code ? [{ code }] : [{ code: { contains: search, mode: 'insensitive' as const } }]),
            { buyerName: { contains: search, mode: 'insensitive' } },
            { recipientName: { contains: search, mode: 'insensitive' } },
            { buyerPhone: { contains: search } },
            { recipientPhone: { contains: search } },
          ],
        }
      : {};

    const where: Prisma.GiftVoucherWhereInput = { AND: [statusWhere, searchWhere] };
    const [rows, total] = await Promise.all([
      prisma.giftVoucher.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: offset,
        take: limit,
        include: giftVoucherInclude,
      }),
      prisma.giftVoucher.count({ where }),
    ]);
    okList(res, rows.map(serializeAdminGiftVoucher), buildPaginationMeta(page, limit, total));
  } catch (err) {
    next(err);
  }
});

/** GET /admin/gift-vouchers/summary, counts for the status tabs. */
adminGiftVouchersRouter.get('/summary', async (_req, res, next) => {
  try {
    const today = kigaliToday();
    const [grouped, expired] = await Promise.all([
      prisma.giftVoucher.groupBy({ by: ['status'], _count: { _all: true } }),
      prisma.giftVoucher.count({ where: { status: 'issued', expiresOn: { lt: today } } }),
    ]);
    const count = (s: GiftVoucherStatus) => grouped.find((g) => g.status === s)?._count._all ?? 0;
    ok(res, {
      requested: count('requested'),
      contacted: count('contacted'),
      issued: count('issued') - expired,
      expired,
      redeemed: count('redeemed'),
      cancelled: count('cancelled'),
    });
  } catch (err) {
    next(err);
  }
});

/** GET /admin/gift-vouchers/code/:code, what the front desk types or scans. */
adminGiftVouchersRouter.get('/code/:code', async (req, res, next) => {
  try {
    const code = normalizeVoucherCode(req.params.code);
    if (!code) throw AppError.notFound('That is not a voucher code. Codes look like GIFT-7K3P-9QXM.');
    const voucher = await prisma.giftVoucher.findUnique({ where: { code }, include: giftVoucherInclude });
    if (!voucher) throw AppError.notFound(`No voucher has the code ${code}.`);
    ok(res, serializeAdminGiftVoucher(voucher));
  } catch (err) {
    next(err);
  }
});

/** GET /admin/gift-vouchers/:id, with its history. */
adminGiftVouchersRouter.get('/:id', async (req, res, next) => {
  try {
    const voucher = await loadOrThrow(req.params.id);
    const events = await prisma.giftVoucherEvent.findMany({
      where: { giftVoucherId: voucher.id },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: { staff: { select: { fullName: true } } },
    });
    ok(res, {
      ...serializeAdminGiftVoucher(voucher),
      events: events.map((e) => ({
        id: e.id,
        action: e.action,
        notes: e.notes,
        staff_name: e.staff?.fullName ?? null,
        created_at: e.createdAt,
      })),
    });
  } catch (err) {
    next(err);
  }
});

// ────────────────────────────────────────────────────────────
// Changes
// ────────────────────────────────────────────────────────────

/** PATCH /admin/gift-vouchers/:id, staff notes only. */
adminGiftVouchersRouter.patch('/:id', async (req, res, next) => {
  try {
    const input = parseOrThrow(giftVoucherNotesSchema, req.body);
    const voucher = await loadOrThrow(req.params.id);
    const updated = await prisma.giftVoucher.update({
      where: { id: voucher.id },
      data: { staffNotes: input.staff_notes.trim() || null },
      include: giftVoucherInclude,
    });
    ok(res, serializeAdminGiftVoucher(updated));
  } catch (err) {
    next(err);
  }
});

/** POST /admin/gift-vouchers/:id/contacted, the buyer has been called. */
adminGiftVouchersRouter.post('/:id/contacted', async (req, res, next) => {
  try {
    const voucher = await loadOrThrow(req.params.id);
    const moved = await guardedMove(voucher.id, 'contacted', { contactedAt: new Date() }, {
      staffId: staffId(req),
      action: 'contacted',
    });
    if (!moved) throw refusal(await loadOrThrow(voucher.id), 'marked as contacted');
    ok(res, serializeAdminGiftVoucher(await loadOrThrow(voucher.id)));
  } catch (err) {
    next(err);
  }
});

/**
 * POST /admin/gift-vouchers/:id/issue, admin only. The payment has been
 * checked: give the voucher its code and expiry date, then email it to
 * whoever the buyer chose (if they have an email; otherwise staff use the
 * WhatsApp button). This is the one place a voucher comes into being, and
 * the hook a future Mobile Money webhook would call.
 */
adminGiftVouchersRouter.post('/:id/issue', requireRole(UserRole.admin), async (req, res, next) => {
  try {
    const input = parseOrThrow(giftVoucherIssueSchema, req.body);
    const voucher = await loadOrThrow(String(req.params.id));
    if (!giftOfferOpen()) {
      throw AppError.conflict('The gift voucher offer ended on 15 January 2027, so no new vouchers can be issued.');
    }
    const issuedAt = new Date();

    let moved = false;
    for (let attempt = 1; attempt <= 3 && !moved; attempt++) {
      try {
        moved = await guardedMove(
          voucher.id,
          'issued',
          {
            code: generateVoucherCode(),
            issuedAt,
            expiresOn: voucherExpiry(),
            issuedById: staffId(req),
            paymentMethod: input.payment_method,
            paymentReference: input.payment_reference ?? null,
          },
          {
            staffId: staffId(req),
            action: 'issued',
            notes: `Paid by ${input.payment_method}${input.payment_reference ? `, ref ${input.payment_reference}` : ''}`,
          },
        );
        if (!moved) throw refusal(await loadOrThrow(voucher.id), 'issued');
      } catch (err) {
        // Two vouchers drawing the same 40-bit code is next to impossible,
        // but if it happens, draw again rather than fail the payment.
        const codeClash =
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002' &&
          JSON.stringify(err.meta ?? {}).includes('code');
        if (!codeClash || attempt === 3) throw err;
      }
    }

    const issued = await loadOrThrow(voucher.id);
    ok(res, serializeAdminGiftVoucher(issued));

    deferAfterResponse(
      (async () => {
        const result = await sendGiftVoucherEmail(issued);
        if (result === 'sent') await recordSent(issued.id, staffId(req), 'sent_email');
        else if (result === 'failed') logger.warn({ giftVoucherId: issued.id }, 'Voucher email after issue was not sent.');
      })(),
      'sendGiftVoucherEmailOnIssue',
    );
  } catch (err) {
    next(err);
  }
});

async function recordSent(id: string, by: string, action: 'sent_email' | 'sent_whatsapp'): Promise<void> {
  await prisma.$transaction([
    prisma.giftVoucher.update({ where: { id }, data: { sentAt: new Date() } }),
    prisma.giftVoucherEvent.create({ data: { giftVoucherId: id, staffId: by, action } }),
  ]);
}

/** POST /admin/gift-vouchers/:id/send-email, (re)send the voucher by email. */
adminGiftVouchersRouter.post('/:id/send-email', async (req, res, next) => {
  try {
    const voucher = await loadOrThrow(req.params.id);
    if (voucher.status !== 'issued' || (voucher.expiresOn && voucher.expiresOn < kigaliToday())) {
      throw refusal(voucher, 'sent');
    }
    const result = await sendGiftVoucherEmail(voucher);
    if (result === 'no_email') {
      throw AppError.unprocessable('There is no email address for this person. Send the voucher by WhatsApp instead.');
    }
    if (result === 'failed') {
      throw AppError.unprocessable('The email could not be sent. Try again, or send the voucher by WhatsApp.');
    }
    await recordSent(voucher.id, staffId(req), 'sent_email');
    ok(res, serializeAdminGiftVoucher(await loadOrThrow(voucher.id)));
  } catch (err) {
    next(err);
  }
});

/** POST /admin/gift-vouchers/:id/sent, staff opened the WhatsApp message (for the history). */
adminGiftVouchersRouter.post('/:id/sent', async (req, res, next) => {
  try {
    parseOrThrow(giftVoucherSentSchema, req.body);
    const voucher = await loadOrThrow(req.params.id);
    if (voucher.status !== 'issued') throw refusal(voucher, 'sent');
    await recordSent(voucher.id, staffId(req), 'sent_whatsapp');
    ok(res, serializeAdminGiftVoucher(await loadOrThrow(voucher.id)));
  } catch (err) {
    next(err);
  }
});

/** POST /admin/gift-vouchers/:id/redeem, the visit is happening: use it up. Once. */
adminGiftVouchersRouter.post('/:id/redeem', async (req, res, next) => {
  try {
    const voucher = await loadOrThrow(req.params.id);
    const moved = await guardedMove(
      voucher.id,
      'redeemed',
      { redeemedAt: new Date(), redeemedById: staffId(req) },
      { staffId: staffId(req), action: 'redeemed' },
      // Not past its last day (Kigali calendar).
      { expiresOn: { gte: kigaliToday() } },
    );
    if (!moved) throw refusal(await loadOrThrow(voucher.id), 'used');
    ok(res, serializeAdminGiftVoucher(await loadOrThrow(voucher.id)));
  } catch (err) {
    next(err);
  }
});

/**
 * POST /admin/gift-vouchers/:id/cancel. Any staff member can cancel a
 * request nobody has paid for; cancelling an issued voucher (a refund, or
 * a mistake) is for admins.
 */
adminGiftVouchersRouter.post('/:id/cancel', async (req, res, next) => {
  try {
    const input = parseOrThrow(giftVoucherCancelSchema, req.body);
    const voucher = await loadOrThrow(req.params.id);
    const isAdmin = req.staff?.role === UserRole.admin;
    if (voucher.status === 'issued' && !isAdmin) {
      throw AppError.forbidden('Only an admin can cancel a voucher that has already been paid for and issued.');
    }
    const moved = await guardedMove(
      voucher.id,
      'cancelled',
      { cancelledAt: new Date(), cancellationReason: input.reason },
      { staffId: staffId(req), action: 'cancelled', notes: input.reason },
      // Staff may only cancel unpaid requests, even if it was issued a moment ago.
      isAdmin ? {} : { status: { in: ['requested', 'contacted'] } },
    );
    if (!moved) throw refusal(await loadOrThrow(voucher.id), 'cancelled');
    ok(res, serializeAdminGiftVoucher(await loadOrThrow(voucher.id)));
  } catch (err) {
    next(err);
  }
});
