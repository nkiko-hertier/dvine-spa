declare module 'svix' {
  export interface WebhookOptions {
    format?: 'raw';
  }

  export class Webhook {
    constructor(secret: string, options?: WebhookOptions);
    verify(payload: string | Buffer, headers: Record<string, string>): unknown;
    sign(msgId: string, timestamp: Date | number, payload: string | Buffer): string;
  }

  export class WebhookVerificationError extends Error {}
}
