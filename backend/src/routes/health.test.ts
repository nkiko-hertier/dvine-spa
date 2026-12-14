import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';

vi.mock('../lib/prisma.js', () => ({
  prisma: {
    $queryRaw: vi.fn().mockResolvedValue([{ '?column?': 1 }]),
  },
  disconnectPrisma: vi.fn(),
}));

// Clerk's middleware needs keys present to build; these are the same dev
// placeholders .env.example ships and nothing here talks to Clerk.
process.env.CLERK_PUBLISHABLE_KEY ??= 'pk_test_ZGl2ZXJzZS1wYW5nb2xpbi02NS5jbGVyay5hY2NvdW50cy5kZXYk';
process.env.CLERK_SECRET_KEY ??= 'sk_test_000000000000000000000000000000000000000000';

const { createApp } = await import('../app.js');

describe('GET /health', () => {
  it('returns 200 with a success envelope including DB status', async () => {
    const app = createApp();
    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe('ok');
    expect(['connected', 'error']).toContain(res.body.data.database);
  });
});

describe('unmatched routes', () => {
  it('returns the standard 404 envelope', async () => {
    const app = createApp();
    const res = await request(app).get('/does-not-exist');

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      success: false,
      error: { code: 'NOT_FOUND', message: 'No route matches GET /does-not-exist.' },
    });
  });
});
