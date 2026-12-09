import { Logger } from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";

export interface EmailMessage {
  to: string;
  subject: string;
  html?: string;
  text?: string;
}
export interface WhatsappMessage {
  to: string;
  body: string;
}
export interface SendResult {
  providerMessageId?: string;
}
export interface Transport<M> {
  /** "none" means sending is intentionally disabled: the message is recorded as skipped, not failed. */
  readonly name: string;
  send(message: M): Promise<SendResult>;
}

export const SEND_TIMEOUT_MS = 20_000;

export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Test double: records what would have been sent. Refused in production. */
export class MemoryTransport<M> implements Transport<M> {
  static readonly sentEmail: EmailMessage[] = [];
  static readonly sentWhatsapp: WhatsappMessage[] = [];
  /** Set to make the next sends throw (simulates a provider outage). */
  static failWith: string | null = null;
  readonly name = "memory";
  constructor(private readonly sink: M[]) {}
  async send(message: M): Promise<SendResult> {
    if (MemoryTransport.failWith) {
      throw new Error(MemoryTransport.failWith);
    }
    this.sink.push(message);
    return { providerMessageId: `mem-${this.sink.length}` };
  }
  static reset() {
    MemoryTransport.sentEmail.length = 0;
    MemoryTransport.sentWhatsapp.length = 0;
    MemoryTransport.failWith = null;
  }
}

const none = <M>(): Transport<M> => ({ name: "none", send: async () => ({}) });

function setting(config: ConfigService, key: string): string | undefined {
  const v = config.get<string>(key) ?? process.env[key];
  return v && v.trim() ? v.trim() : undefined;
}

export function buildEmailTransport(config: ConfigService, logger: Logger): Transport<EmailMessage> {
  const kind = (setting(config, "EMAIL_PROVIDER") ?? "none").toLowerCase();
  const from = setting(config, "EMAIL_FROM") ?? "no-reply@foodengineering.com";
  if (kind === "memory") {
    refuseInProduction(config, "EMAIL_PROVIDER=memory");
    return new MemoryTransport(MemoryTransport.sentEmail);
  }
  if (kind === "sendgrid") {
    const key = setting(config, "SENDGRID_API_KEY");
    if (!key) {
      logger.error("EMAIL_PROVIDER=sendgrid but SENDGRID_API_KEY is missing: email is disabled.");
      return none();
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sg = require("@sendgrid/mail");
    sg.setApiKey(key);
    return {
      name: "sendgrid",
      async send(m) {
        const [res] = await withTimeout<any>(sg.send({ to: m.to, from, subject: m.subject, html: m.html, text: m.text }), SEND_TIMEOUT_MS, "sendgrid");
        return { providerMessageId: res?.headers?.["x-message-id"] };
      }
    };
  }
  if (kind === "smtp") {
    const host = setting(config, "SMTP_HOST");
    const port = Number(setting(config, "SMTP_PORT"));
    const user = setting(config, "SMTP_USER");
    const pass = setting(config, "SMTP_PASS");
    if (!host || !port || !user || !pass) {
      logger.error("EMAIL_PROVIDER=smtp but SMTP_HOST/PORT/USER/PASS are incomplete: email is disabled.");
      return none();
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const transporter = require("nodemailer").createTransport({ host, port, secure: port === 465, auth: { user, pass } });
    return {
      name: "smtp",
      async send(m) {
        const info = await withTimeout<any>(transporter.sendMail({ to: m.to, from, subject: m.subject, html: m.html, text: m.text }), SEND_TIMEOUT_MS, "smtp");
        return { providerMessageId: info?.messageId };
      }
    };
  }
  return none();
}

export function buildWhatsappTransport(config: ConfigService, logger: Logger): Transport<WhatsappMessage> {
  const kind = (setting(config, "WHATSAPP_PROVIDER") ?? "none").toLowerCase();
  if (kind === "memory") {
    refuseInProduction(config, "WHATSAPP_PROVIDER=memory");
    return new MemoryTransport(MemoryTransport.sentWhatsapp);
  }
  if (kind === "twilio") {
    const sid = setting(config, "TWILIO_ACCOUNT_SID");
    const token = setting(config, "TWILIO_AUTH_TOKEN");
    const from = setting(config, "WHATSAPP_FROM");
    if (!sid || !token || !from) {
      logger.error("WHATSAPP_PROVIDER=twilio but TWILIO_ACCOUNT_SID/AUTH_TOKEN/WHATSAPP_FROM are incomplete: WhatsApp is disabled.");
      return none();
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const client = new (require("twilio").Twilio)(sid, token);
    return {
      name: "twilio",
      async send(m) {
        const res = await withTimeout<any>(client.messages.create({ to: `whatsapp:${m.to}`, from: `whatsapp:${from}`, body: m.body }), SEND_TIMEOUT_MS, "twilio");
        return { providerMessageId: res?.sid };
      }
    };
  }
  return none();
}

function refuseInProduction(config: ConfigService, what: string) {
  if ((setting(config, "NODE_ENV") ?? process.env.NODE_ENV) === "production") {
    throw new Error(`${what} is a test provider and must not be used in production.`);
  }
}
