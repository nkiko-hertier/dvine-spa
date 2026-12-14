import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  DASHBOARD_URL: z.string().url().default('http://localhost:3000'),

  // Optional until Phase 1 / Phase 2 wire these in, validated as present-or-empty here
  // so the app can boot in Phase 0 without a DB or Clerk configured yet.
  DATABASE_URL: z.string().optional(),
  CLERK_SECRET_KEY: z.string().optional(),
  CLERK_PUBLISHABLE_KEY: z.string().optional(),
  CLERK_WEBHOOK_SECRET: z.string().optional(),
  REDIS_URL: z.string().optional(),

  // Email providers, all optional so the app boots fine in dev without them.
  // Selection order at send time:
  //   1. Google SMTP , used when GMAIL_USER + GMAIL_APP_PASSWORD are both set
  //   2. SendGrid     , used when SENDGRID_API_KEY is set
  //   3. neither set  , every send is a no-op with a warning log
  SENDGRID_API_KEY: z.string().optional(),
  SENDGRID_FROM_EMAIL: z.preprocess((val) => (val === '' ? undefined : val), z.string().email().optional()),
  SENDGRID_FROM_NAME: z.string().default("d'Vine Spa"),

  // Google / Gmail SMTP. GMAIL_USER is the full Gmail address; GMAIL_APP_PASSWORD
  // is a 16-char App Password (https://myaccount.google.com/apppasswords), NOT the
  // account password. When both are set this takes precedence over SendGrid.
  // GMAIL_FROM_EMAIL defaults to GMAIL_USER; the "from" name reuses SENDGRID_FROM_NAME.
  GMAIL_USER: z.preprocess((val) => (val === '' ? undefined : val), z.string().email().optional()),
  GMAIL_APP_PASSWORD: z.string().optional(),
  GMAIL_FROM_EMAIL: z.preprocess((val) => (val === '' ? undefined : val), z.string().email().optional()),

  // Public site origin, used in email links (booking confirmation, etc.).
  // Separate from DASHBOARD_URL which is the *admin* dashboard origin used for CORS.
  FRONTEND_URL: z.string().url().default('http://localhost:5173'),

  // Origin of the booking app (frontend/), where a gift voucher's own page
  // lives (/voucher/:code). Goes into voucher emails, WhatsApp messages and
  // QR codes. Falls back to DASHBOARD_URL, which is the same app.
  BOOKING_SITE_URL: z.preprocess((val) => (val === '' ? undefined : val), z.string().url().optional()),

  // Google Business Profile (or other) review link. Dropped into the
  // "booking completed" thank-you email. Template renders without the CTA
  // block if this is unset, so it doesn't block shipping the rest.
  REVIEW_LINK_URL: z.preprocess((val) => (val === '' ? undefined : val), z.string().url().optional()),

  // Web Push (notifications on a staff member's phone), see lib/push.ts.
  // Generate a pair once with `npx web-push generate-vapid-keys` and keep
  // the private one secret; the public one is handed to the browser.
  // Without them the dashboard bell still works and nothing else changes.
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  // Who the push services can contact about this sender; mailto: or https:.
  VAPID_SUBJECT: z.string().default('mailto:dvinespa2@gmail.com'),

  // Shared secret for the scheduled reminder endpoint (Vercel Cron sends
  // it as a bearer token). Unset means the endpoint refuses every call.
  CRON_SECRET: z.string().optional(),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment configuration:');
  console.error(parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
export type Env = typeof env;
