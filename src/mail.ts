import { ImapFlow, type MailboxObject, type SearchObject } from "imapflow";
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
export const folder = z.enum(["inbox", "spam", "sent"]);
const mailbox = z.strictObject({
  id: alias,
  from: address,
  user: z.string().min(1),
  imap: endpoint,
  smtp: endpoint,
  scopes: z.array(z.enum(["read", "draft"])),
  folders: z.array(folder).default(["inbox"]),
});
// This schema belongs only to operator configuration, never to an MCP tool.
export const account = z.union([
  mailbox.extend({ password: z.string().min(1) }),
  mailbox.extend({ passwordRef: z.string().regex(/^[A-Z][A-Z0-9_]{0,47}$/) }),
]);
type Account = z.infer<typeof mailbox> & { password: string };

export function resolveAccounts(
  configured: z.infer<typeof account>[],
): Account[] {
  const consumed = new Set<string>();
  const accounts = configured.map((entry) => {
    if ("password" in entry) return entry;
    const { passwordRef, ...fields } = entry;
    const key = "AGENT_MAIL_PASSWORD_" + passwordRef;
    const password = process.env[key];
    if (!password?.trim() || /[\r\n\0]/.test(password))
      throw Error("Invalid mailbox configuration");
    consumed.add(key);
    return { ...fields, password };
  });
  // Drop only the selected variables after all accounts have resolved.
  for (const key of consumed) delete process.env[key];
  return accounts;
}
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

type Folder = z.infer<typeof folder>;
const term = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((s) => s.isWellFormed() && !/\p{Cc}/u.test(s));
const page = {
  account: alias,
  folder: folder.default("inbox"),
  limit: z.int().min(1).max(50).default(20),
  beforeUid: z.int().min(2).max(4294967295).optional(),
};
export const listing = z.strictObject(page);
export const query = z
  .strictObject({
    ...page,
    from: term.optional(),
    to: term.optional(),
    subject: term.optional(),
    text: term.optional(),
    since: z.iso.date().optional(),
    before: z.iso.date().optional(),
    unread: z.boolean().optional(),
  })
  .refine(
    (q) =>
      [q.from, q.to, q.subject, q.text, q.since, q.before, q.unread].some(
        (v) => v !== undefined,
      ),
    "At least one search criterion is required",
  );

async function examine<T>(
  a: Account,
  where: Folder,
  use: (client: ImapFlow, box: MailboxObject) => Promise<T>,
) {
  if (!a.folders.includes(where)) throw Error();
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
    let path = "INBOX";
    if (where !== "inbox") {
      const flag = where === "spam" ? "\\Junk" : "\\Sent";
      const matches = (await client.list()).filter(
        (x) => x.flags.has(flag) && !x.flags.has("\\Noselect"),
      );
      if (matches.length !== 1) throw Error();
      path = matches[0].path;
    }
    return await use(
      client,
      await client.mailboxOpen(path, { readOnly: true }),
    );
  } finally {
    client.close();
  }
}

export function read(a: Account, uid?: number, where: Folder = "inbox") {
  return examine(a, where, async (client, box) => {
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
  });
}

// Newest first. Headers only: bodies stay behind mail_read.
export function find(
  a: Account,
  q: z.infer<typeof listing> & Partial<z.infer<typeof query>>,
) {
  return examine(a, q.folder, async (client, box) => {
    const uidValidity = String(box.uidValidity);
    if (!box.exists) return { uidValidity, messages: [], more: false };
    const criteria: SearchObject = {};
    if (q.from) criteria.from = q.from;
    if (q.to) criteria.to = q.to;
    if (q.subject) criteria.subject = q.subject;
    if (q.text) criteria.text = q.text;
    if (q.since) criteria.since = q.since;
    if (q.before) criteria.before = q.before;
    if (q.unread !== undefined) criteria.seen = !q.unread;
    if (q.beforeUid) criteria.uid = "1:" + (q.beforeUid - 1);
    let range: string;
    let more: boolean;
    const filtered = Object.keys(criteria).length > 0;
    if (filtered) {
      const found = await client.search(criteria, { uid: true });
      // false means the server refused the search, which is not "no results".
      if (!found) throw Error();
      const uids = found.sort((x, y) => y - x);
      if (!uids.length) return { uidValidity, messages: [], more: false };
      range = uids.slice(0, q.limit).join(",");
      more = uids.length > q.limit;
    } else {
      // Avoids enumerating every UID of a large mailbox.
      range = Math.max(1, box.exists - q.limit + 1) + ":*";
      more = box.exists > q.limit;
    }
    const rows = await client.fetchAll(
      range,
      { uid: true, envelope: true, flags: true, size: true },
      { uid: filtered },
    );
    const people = (list?: { name?: string; address?: string }[]) =>
      (list ?? [])
        .slice(0, 10)
        .map((x) => (x.name ? x.name + " <" + x.address + ">" : x.address));
    return {
      uidValidity,
      messages: rows
        .sort((x, y) => y.uid - x.uid)
        .slice(0, q.limit)
        .map((m) => ({
          uid: m.uid,
          date: m.envelope?.date,
          from: people(m.envelope?.from),
          to: people(m.envelope?.to),
          subject: m.envelope?.subject,
          unread: !m.flags?.has("\\Seen"),
          size: m.size,
        })),
      more,
    };
  });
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
