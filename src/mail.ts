import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { z } from "zod";

const endpoint = z.strictObject({
  host: z.string().regex(/^[a-zA-Z0-9.-]+$/),
  port: z.int().min(1).max(65535),
});
const address = z
  .email()
  .max(254)
  .regex(/^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+$/);
export const alias = z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/);
export const account = z.strictObject({
  id: alias,
  from: address,
  user: z.string().min(1),
  password: z.string().min(1),
  imap: endpoint,
  smtp: endpoint,
  scopes: z.array(z.enum(["read", "draft"])),
});
type Account = z.infer<typeof account>;
const printable = z
  .string()
  .min(1)
  .refine(
    (s) =>
      s.isWellFormed() &&
      !/[\p{Cf}\p{Cs}\p{Cc}\p{Zl}\p{Zp}]/u.test(s.replaceAll("\n", "")),
  );
export const proposal = z.strictObject({
  account: alias,
  key: z.uuid(),
  to: address,
  subject: printable
    .max(200)
    .refine((s) => !s.includes("\n") && s === s.trim() && !s.includes("=?")),
  body: printable.max(32000),
});
export type Proposal = z.infer<typeof proposal>;
const tls = { rejectUnauthorized: true, minVersion: "TLSv1.2" as const };

export async function read(a: Account, uid?: number) {
  const client = new ImapFlow({
    ...a.imap,
    secure: true,
    tls,
    auth: { user: a.user, pass: a.password },
    logger: false,
    disableAutoIdle: true,
    disableCompression: true,
    disableBinary: true,
    socketTimeout: 20000,
    connectionTimeout: 10000,
  });
  client.on("error", () => client.close());
  try {
    await client.connect();
    const box = await client.mailboxOpen("INBOX", { readOnly: true });
    if (!box.exists) return null;
    const msg = await client.fetchOne(
      uid ? String(uid) : "*",
      { uid: true, source: { start: 0, maxLength: 16384 } },
      { uid: true },
    );
    if (!msg || !msg.source) return null;
    return {
      uid: msg.uid,
      uidValidity: String(box.uidValidity),
      rawPreview: msg.source.subarray(0, 16384).toString("utf8"),
    };
  } finally {
    client.close();
  }
}

export async function submit(a: Account, p: Proposal, id: string) {
  const transport = nodemailer.createTransport({
    ...a.smtp,
    secure: true,
    tls,
    auth: { user: a.user, pass: a.password },
    disableFileAccess: true,
    disableUrlAccess: true,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 20000,
  });
  try {
    const result = await transport.sendMail({
      envelope: { from: a.from, to: [p.to] },
      from: a.from,
      to: p.to,
      subject: p.subject,
      text: p.body,
      textEncoding: "base64",
      messageId: "<" + id + "@" + a.from.split("@")[1] + ">",
    });
    if (result.accepted.length !== 1) throw Error();
  } finally {
    transport.close();
  }
}
