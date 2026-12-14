import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { prisma } from '../lib/prisma.js';
import { ok } from '../lib/response.js';
import { AppError, ErrorCode } from '../lib/errors.js';
import { parseOrThrow } from '../lib/validate.js';
import { giftVoucherCreateSchema } from '../schemas/index.js';
import { getIdempotentResponse, storeIdempotentResponse } from '../lib/idempotency.js';
import { deferAfterResponse } from '../lib/deferredWork.js';
import { giftOfferOpen, normalizeVoucherCode, priceVoucher } from '../lib/giftVouchers.js';
import { giftVoucherInclude, serializePublicGiftVoucher } from '../lib/giftVoucherView.js';
import { notifyBuyerGiftVoucherRequested, notifyStaffGiftVoucherRequested } from '../lib/giftVoucherNotifications.js';

export const giftVouchersRouter = Router();

/** POST /gift-vouchers, per IP, 5 a minute: a person asks for one voucher at a time. */
const giftVoucherCreateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => {
    res.status(429).json({
      success: false,
      error: { code: ErrorCode.RATE_LIMITED, message: 'Too many requests. Please wait a minute and try again.' },
    });
  },
});

/**
 * POST /gift-vouchers, public. Saves a REQUEST: nothing is paid and no
 * voucher exists until staff confirm the payment (admin/giftVouchers.ts).
 *
 * The client sends service ids only. Names and prices are read from the
 * treatments table here and frozen onto the request, with the 10% discount
 * worked out on the server, so nobody can set their own price.
 */
giftVouchersRouter.post('/', giftVoucherCreateLimiter, async (req, res, next) => {
  try {
    const idempotencyKey = req.header('Idempotency-Key');
    if (idempotencyKey) {
      const cached = getIdempotentResponse(`gift-voucher:${idempotencyKey}`, req.body);
      if (cached === 'mismatch') {
        throw AppError.conflict('Idempotency-Key was already used with a different request body.');
      }
      if (cached) {
        res.status(cached.status).json(cached.body);
        return;
      }
    }

    if (!giftOfferOpen()) {
      throw AppError.unprocessable('The gift voucher offer ended on 15 January 2027.');
    }
    const input = parseOrThrow(giftVoucherCreateSchema, req.body);
    const treatmentIds = [...new Set(input.treatment_ids)];

    const treatments = await prisma.treatment.findMany({ where: { id: { in: treatmentIds } } });
    if (treatments.length !== treatmentIds.length) {
      throw AppError.notFound('One or more of the chosen services no longer exist. Please refresh the page.');
    }
    const byId = new Map(treatments.map((t) => [t.id, t]));
    const ordered = treatmentIds.map((id) => byId.get(id)!);
    const unavailable = ordered.find((t) => !t.isActive);
    if (unavailable) {
      throw AppError.unprocessable(`"${unavailable.name}" is not available at the moment. Please choose another service.`);
    }

    const price = priceVoucher(ordered.map((t) => t.price));

    const created = await prisma.giftVoucher.create({
      data: {
        buyerName: input.buyer.full_name,
        buyerPhone: input.buyer.phone_number,
        buyerEmail: input.buyer.email ?? null,
        recipientName: input.recipient.full_name,
        recipientPhone: input.recipient.phone_number,
        recipientEmail: input.recipient.email ?? null,
        message: input.message ?? null,
        deliverTo: input.deliver_to,
        subtotalAmount: price.subtotal,
        discountPercent: price.discountPercent,
        discountAmount: price.discountAmount,
        totalAmount: price.total,
        items: {
          create: ordered.map((t, i) => ({
            treatmentId: t.id,
            treatmentName: t.name,
            price: t.price,
            durationMinutes: t.durationMinutes,
            displayOrder: i,
          })),
        },
        events: { create: { action: 'requested' } },
      },
      include: giftVoucherInclude,
    });

    const responseBody = {
      success: true,
      data: {
        request_reference: created.requestReference,
        status: created.status,
        items: created.items.map((i) => ({ name: i.treatmentName, price: i.price.toFixed(2) })),
        subtotal_amount: created.subtotalAmount.toFixed(2),
        discount_percent: created.discountPercent.toFixed(0),
        discount_amount: created.discountAmount.toFixed(2),
        total_amount: created.totalAmount.toFixed(2),
        deliver_to: created.deliverTo,
        created_at: created.createdAt,
      },
    };

    if (idempotencyKey) storeIdempotentResponse(`gift-voucher:${idempotencyKey}`, req.body, 201, responseBody);
    res.status(201).json(responseBody);

    deferAfterResponse(notifyBuyerGiftVoucherRequested(created), 'notifyBuyerGiftVoucherRequested');
    deferAfterResponse(notifyStaffGiftVoucherRequested(created), 'notifyStaffGiftVoucherRequested');
  } catch (err) {
    next(err);
  }
});

/**
 * GET /gift-vouchers/:code, public. The page a voucher's link and QR code
 * open. Knowing the code is the permission, like a paper gift card, so it
 * shows no phone numbers, emails or payment details. Only vouchers that
 * were issued have a code at all, so an unpaid request can never be found
 * here. One issued and later cancelled shows as cancelled, so whoever
 * holds it learns that instead of "not found".
 */
giftVouchersRouter.get('/:code', async (req, res, next) => {
  try {
    const code = normalizeVoucherCode(req.params.code);
    if (!code) throw AppError.notFound('No gift voucher has that code.');

    const voucher = await prisma.giftVoucher.findUnique({ where: { code }, include: giftVoucherInclude });
    if (!voucher || !voucher.issuedAt) throw AppError.notFound('No gift voucher has that code.');

    res.setHeader('Cache-Control', 'no-store');
    ok(res, serializePublicGiftVoucher(voucher));
  } catch (err) {
    next(err);
  }
});
