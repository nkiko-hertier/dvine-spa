/**
 * Gift vouchers end to end, against a real Postgres with every migration in
 * sql/ applied. Skipped unless GIFT_VOUCHER_TEST_DATABASE_URL points at a
 * LOCAL throwaway database (it inserts rows):
 *
 *   GIFT_VOUCHER_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5433/postgres npx vitest run giftVouchers.integration
 *
 * Clerk is replaced by an `x-test-user` header holding the Clerk user id;
 * email and push are replaced by recorders, so nothing leaves the machine.
 * VERCEL=1 gives Prisma a one-connection pool, as in production, which is
 * what would expose a query made outside a transaction while it is open.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';

const TEST_DB = process.env.GIFT_VOUCHER_TEST_DATABASE_URL;
const isLocal = !!TEST_DB && /@(127\.0\.0\.1|localhost)(:\d+)?\//.test(TEST_DB);

const sent = vi.hoisted(() => ({ emails: [] as { to: string; subject: string; html: string }[], pushes: [] as unknown[] }));

vi.mock('@clerk/express', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@clerk/express')>();
  return {
    ...actual,
    clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
    getAuth: (req: { headers: Record<string, string | undefined> }) => ({ userId: req.headers['x-test-user'] ?? null }),
  };
});
vi.mock('../lib/email.js', () => ({
  sendEmail: async (m: { to: string; subject: string; html: string }) => {
    sent.emails.push(m);
    return true;
  },
  sendEmailToMany: async (to: string[], subject: string, html: string) => {
    for (const t of to) sent.emails.push({ to: t, subject, html });
  },
}));
vi.mock('../lib/push.js', () => ({
  notifyAllStaff: async (p: unknown) => {
    sent.pushes.push(p);
    return 0;
  },
  notifyAdmins: async () => 0,
  notifyStaff: async () => 0,
  pushConfigured: () => false,
  vapidPublicKey: () => null,
}));

if (isLocal) {
  process.env.DATABASE_URL = TEST_DB;
  process.env.VERCEL = '1';
  process.env.CLERK_PUBLISHABLE_KEY = 'pk_test_ZGl2ZXJzZS1wYW5nb2xpbi02NS5jbGVyay5hY2NvdW50cy5kZXYk';
  process.env.CLERK_SECRET_KEY = 'sk_test_000000000000000000000000000000000000000000';
  process.env.BOOKING_SITE_URL = 'https://booking.example.test';
}

describe.skipIf(!isLocal)('gift vouchers (real database)', () => {
  const run = randomUUID().slice(0, 8);
  const ids = {
    facial: randomUUID(),
    steam: randomUUID(),
    retired: randomUUID(),
    category: randomUUID(),
  };
  const admin = `user_admin_${run}`;
  const staff = `user_staff_${run}`;
  let app: import('express').Express;
  let prisma: typeof import('../lib/prisma.js').prisma;

  beforeAll(async () => {
    ({ prisma } = await import('../lib/prisma.js'));
    const { createApp } = await import('../app.js');
    app = createApp();
    await prisma.category.create({ data: { id: ids.category, name: `Test ${run}` } });
    await prisma.treatment.createMany({
      data: [
        { id: ids.facial, categoryId: ids.category, name: `Facial ${run}`, durationMinutes: 60, price: 30000 },
        { id: ids.steam, categoryId: ids.category, name: `Sauna and steam ${run}`, durationMinutes: 30, price: 20000 },
        { id: ids.retired, categoryId: ids.category, name: `Retired ${run}`, durationMinutes: 30, price: 10000, isActive: false },
      ],
    });
    await prisma.staff.createMany({
      data: [
        { email: `admin-${run}@test.local`, fullName: 'Ada Admin', role: 'admin', clerkUserId: admin },
        { email: `staff-${run}@test.local`, fullName: 'Sam Staff', role: 'staff', clerkUserId: staff },
      ],
    });
  }, 60_000);

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  const body = (over: Record<string, unknown> = {}) => ({
    buyer: { full_name: 'Alice Uwase', phone_number: '0788 123 456', email: 'alice@example.test' },
    recipient: { full_name: 'Grace Mukamana', phone_number: '0722 000 111', email: '' },
    treatment_ids: [ids.facial, ids.steam],
    message: 'Happy birthday <3 <script>alert(1)</script>',
    deliver_to: 'recipient',
    ...over,
  });

  // The public form allows 5 requests a minute per visitor; each call here
  // comes from its own address (the app trusts X-Forwarded-For on Vercel).
  let visitor = 0;
  const submit = (payload: unknown, headers: Record<string, string> = {}) =>
    request(app)
      .post('/gift-vouchers')
      .set({ 'X-Forwarded-For': `10.0.${Math.floor(++visitor / 250)}.${visitor % 250}`, ...headers })
      .send(payload as object);

  let voucherId = '';
  let reference = '';
  let code = '';

  it('saves a request with server prices and the 10% discount', async () => {
    sent.emails.length = 0;
    const res = await submit(body());
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      status: 'requested',
      subtotal_amount: '50000.00',
      discount_percent: '10',
      discount_amount: '5000.00',
      total_amount: '45000.00',
    });
    reference = res.body.data.request_reference;
    expect(reference).toMatch(/^GV-\d{4}-\d{6}$/);

    const row = await prisma.giftVoucher.findFirstOrThrow({ where: { requestReference: reference } });
    voucherId = row.id;
    expect(row.code).toBeNull(); // not a voucher yet
    expect(row.recipientEmail).toBeNull(); // "" means none
  });

  it('tells the buyer and the staff, with the message escaped', async () => {
    await vi.waitFor(() => expect(sent.emails.length).toBeGreaterThanOrEqual(3)); // buyer + 2 staff
    const buyer = sent.emails.find((e) => e.to === 'alice@example.test');
    expect(buyer?.subject).toContain(reference);
    expect(sent.emails.some((e) => e.to === `admin-${run}@test.local`)).toBe(true);
    for (const e of sent.emails) expect(e.html).not.toContain('<script>');
    expect(sent.pushes.length).toBeGreaterThan(0);
  });

  it('ignores any price the browser sends', async () => {
    const res = await submit({ ...body(), total_amount: 1 });
    expect(res.status).toBe(400);
  });

  it('refuses unavailable or unknown services and bad input', async () => {
    expect((await submit(body({ treatment_ids: [ids.retired] }))).status).toBe(422);
    expect((await submit(body({ treatment_ids: [randomUUID()] }))).status).toBe(404);
    expect((await submit(body({ treatment_ids: [] }))).status).toBe(400);
    expect((await submit(body({ deliver_to: 'someone' }))).status).toBe(400);
    expect(
      (await submit(body({ buyer: { full_name: 'A', phone_number: 'call me' } }))).status,
    ).toBe(400);
  });

  it('a request has no public page', async () => {
    expect((await request(app).get('/gift-vouchers/GIFT-AAAA-BBBB')).status).toBe(404);
  });

  it('keeps staff pages behind sign-in', async () => {
    expect((await request(app).get('/admin/gift-vouchers')).status).toBe(401);
    expect((await request(app).post(`/admin/gift-vouchers/${voucherId}/issue`).send({ payment_method: 'cash' })).status).toBe(401);
    expect(
      (await request(app).get('/admin/gift-vouchers').set('x-test-user', 'user_nobody')).status,
    ).toBe(403);
  });

  it('lists and finds the request for staff', async () => {
    const res = await request(app).get(`/admin/gift-vouchers?search=${reference}`).set('x-test-user', staff);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].delivery.whatsapp_url).toBeNull(); // nothing to send yet
    const summary = await request(app).get('/admin/gift-vouchers/summary').set('x-test-user', staff);
    expect(summary.body.data.requested).toBeGreaterThanOrEqual(1);
  });

  it('cannot be redeemed before it is paid', async () => {
    const res = await request(app).post(`/admin/gift-vouchers/${voucherId}/redeem`).set('x-test-user', staff);
    expect(res.status).toBe(409);
  });

  it('marks the buyer as contacted', async () => {
    const res = await request(app).post(`/admin/gift-vouchers/${voucherId}/contacted`).set('x-test-user', staff);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('contacted');
  });

  it('only an admin can confirm payment', async () => {
    const res = await request(app)
      .post(`/admin/gift-vouchers/${voucherId}/issue`)
      .set('x-test-user', staff)
      .send({ payment_method: 'momo' });
    expect(res.status).toBe(403);
  });

  it('issues the voucher once, with a code and the 15 January 2027 expiry', async () => {
    const send = () =>
      request(app)
        .post(`/admin/gift-vouchers/${voucherId}/issue`)
        .set('x-test-user', admin)
        .send({ payment_method: 'momo', payment_reference: 'MP-123' });
    // Two admins pressing at the same moment: exactly one wins.
    const [a, b] = await Promise.all([send(), send()]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winner = a.status === 200 ? a : b;
    const v = winner.body.data;
    expect(v.status).toBe('issued');
    expect(v.code).toMatch(/^GIFT-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(v.issued_by.full_name).toBe('Ada Admin');
    expect(v.voucher_url).toBe(`https://booking.example.test/voucher/${v.code}`);
    expect(v.delivery.full_name).toBe('Grace Mukamana');
    expect(v.delivery.whatsapp_url).toMatch(/^https:\/\/wa\.me\/250722000111\?text=/);
    expect(v.expires_on).toBe('2027-01-15');
    code = v.code;
  });

  it('has no email for the recipient, so says to use WhatsApp', async () => {
    const res = await request(app).post(`/admin/gift-vouchers/${voucherId}/send-email`).set('x-test-user', staff);
    expect(res.status).toBe(422);
    expect(res.body.error.message).toContain('WhatsApp');
    const logged = await request(app)
      .post(`/admin/gift-vouchers/${voucherId}/sent`)
      .set('x-test-user', staff)
      .send({ channel: 'whatsapp' });
    expect(logged.status).toBe(200);
    expect(logged.body.data.sent_at).not.toBeNull();
  });

  it('shows the public voucher page without private details', async () => {
    const res = await request(app).get(`/gift-vouchers/${code.toLowerCase().replace(/-/g, ' ')}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      code,
      status: 'valid',
      recipient_name: 'Grace Mukamana',
      buyer_name: 'Alice Uwase',
      total_amount: '45000.00',
    });
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain('0788');
    expect(raw).not.toContain('alice@example.test');
    expect(raw).not.toContain('MP-123');
  });

  it('staff can look it up by code', async () => {
    const res = await request(app).get(`/admin/gift-vouchers/code/${code}`).set('x-test-user', staff);
    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(voucherId);
  });

  it('a staff member cannot cancel a paid voucher', async () => {
    const res = await request(app)
      .post(`/admin/gift-vouchers/${voucherId}/cancel`)
      .set('x-test-user', staff)
      .send({ reason: 'Customer changed their mind' });
    expect(res.status).toBe(403);
  });

  it('redeems exactly once, even when pressed twice at once', async () => {
    const redeem = () => request(app).post(`/admin/gift-vouchers/${voucherId}/redeem`).set('x-test-user', staff);
    const [a, b] = await Promise.all([redeem(), redeem()]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const again = await redeem();
    expect(again.status).toBe(409);
    expect(again.body.error.message).toContain('already used');
    const page = await request(app).get(`/gift-vouchers/${code}`);
    expect(page.body.data.status).toBe('redeemed');
  });

  it('keeps a history of who did what', async () => {
    const res = await request(app).get(`/admin/gift-vouchers/${voucherId}`).set('x-test-user', staff);
    const actions = res.body.data.events.map((e: { action: string }) => e.action).reverse();
    expect(actions).toEqual(['requested', 'contacted', 'issued', 'sent_whatsapp', 'redeemed']);
  });

  it('will not redeem an expired voucher', async () => {
    const created = await submit(body({ deliver_to: 'buyer' }));
    const row = await prisma.giftVoucher.findFirstOrThrow({ where: { requestReference: created.body.data.request_reference } });
    const issued = await request(app)
      .post(`/admin/gift-vouchers/${row.id}/issue`)
      .set('x-test-user', admin)
      .send({ payment_method: 'cash' });
    expect(issued.status).toBe(200);
    // Sent to the buyer, who has an email: it goes out on its own.
    await vi.waitFor(() =>
      expect(sent.emails.some((e) => e.to === 'alice@example.test' && e.html.includes(issued.body.data.code))).toBe(true),
    );

    await prisma.giftVoucher.update({ where: { id: row.id }, data: { expiresOn: new Date('2020-01-01T00:00:00Z') } });
    const listed = await request(app).get(`/admin/gift-vouchers/code/${issued.body.data.code}`).set('x-test-user', staff);
    expect(listed.body.data.status).toBe('expired');
    expect(listed.body.data.delivery.whatsapp_url).toBeNull();
    const res = await request(app).post(`/admin/gift-vouchers/${row.id}/redeem`).set('x-test-user', staff);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('expired');
    const filtered = await request(app).get('/admin/gift-vouchers?status=expired').set('x-test-user', staff);
    expect(filtered.body.data.some((v: { id: string }) => v.id === row.id)).toBe(true);
  });

  it('staff can cancel an unpaid request; an admin can cancel an issued one', async () => {
    const created = await submit(body());
    const row = await prisma.giftVoucher.findFirstOrThrow({ where: { requestReference: created.body.data.request_reference } });
    const noReason = await request(app).post(`/admin/gift-vouchers/${row.id}/cancel`).set('x-test-user', staff).send({});
    expect(noReason.status).toBe(400);
    const cancelled = await request(app)
      .post(`/admin/gift-vouchers/${row.id}/cancel`)
      .set('x-test-user', staff)
      .send({ reason: 'Could not reach the buyer' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.status).toBe('cancelled');
    const issueAfter = await request(app)
      .post(`/admin/gift-vouchers/${row.id}/issue`)
      .set('x-test-user', admin)
      .send({ payment_method: 'cash' });
    expect(issueAfter.status).toBe(409);
  });

  it('a replayed submit with the same Idempotency-Key does not create a second request', async () => {
    const key = randomUUID();
    const first = await submit(body(), { 'Idempotency-Key': key });
    const second = await submit(body(), { 'Idempotency-Key': key });
    expect(second.status).toBe(201);
    expect(second.body.data.request_reference).toBe(first.body.data.request_reference);
  });

  it('limits one visitor to 5 requests a minute', async () => {
    const from = { 'X-Forwarded-For': '10.99.0.1' };
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await submit(body({ treatment_ids: [] }), from)).status);
    expect(statuses.slice(0, 5)).toEqual([400, 400, 400, 400, 400]);
    expect(statuses[5]).toBe(429);
  });

  it('rejects a malformed id instead of erroring', async () => {
    const res = await request(app).get('/admin/gift-vouchers/not-a-uuid').set('x-test-user', staff);
    expect(res.status).toBe(404);
  });
});
