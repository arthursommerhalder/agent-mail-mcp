import { startPreview, issuer, resource } from "../preview/edge.ts";
import { generateKeyPair, SignJWT } from "jose";
import { chmodSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { resolve } from "node:path";
import { createServer } from "node:tls";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { store } from "../src/store.ts";
import { proposal } from "../src/mail.ts";

const p = {
  account: "lab",
  key: randomUUID(),
  to: "target@example.test",
  subject: "Review",
  body: "Confidential test message",
};
const from = "lab@example.test";
test("key conflicts and expiration at the exact deadline", async () => {
  let time = 0;
  const db = store(":memory:", () => time);
  const row = db.draft(p, from);
  assert.deepEqual(db.draft(p, from), row);
  for (const field of ["subject", "body", "to"])
    assert.throws(() => db.draft({ ...p, [field]: "different" }, from));
  time = row.expires;
  assert.equal(db.get(row.id).state, "expired");
  let sent = false;
  await assert.rejects(
    db.approve(row.id, db.get(row.id).digest, async () => {
      sent = true;
    }),
  );
  assert.equal(sent, false);
  db.close();
});
test("header injection and extra recipients refused", () => {
  for (const bad of [
    { to: "a@b.test,b@b.test" },
    { subject: "a\nBcc: other" },
    { bcc: p.to },
    { body: "\u202e" },
  ])
    assert.equal(proposal.safeParse({ ...p, ...bad }).success, false);
});
test("concurrent approval and lost SMTP reply stay blocked across restart", async (t) => {
  const cwd = mkdtempSync(".test-");
  t.after(() => rmSync(cwd, { recursive: true }));
  const path = cwd + "/db.sqlite";
  let db = store(path);
  const { id } = db.draft(p, from);
  const { digest } = db.get(id);
  let count = 0;
  const send = async () => {
    count++;
    throw Error("lost reply");
  };
  await assert.rejects(db.approve(id, "wrong", send));
  const both = await Promise.allSettled([
    db.approve(id, digest, send),
    db.approve(id, digest, send),
  ]);
  assert.deepEqual(
    both.map((x) => x.status),
    ["fulfilled", "rejected"],
  );
  db.close();
  db = store(path);
  assert.equal(db.get(id).state, "approved_unknown");
  await assert.rejects(db.approve(id, digest, send));
  assert.equal(count, 1);
  db.close();
});

for (const [remote, lostReply] of [
  [false, false],
  [true, false],
  [true, true],
])
  test(
    (lostReply ? "Remote lost SMTP reply" : remote ? "Remote preview" : "E2E") +
      " MCP → independent CLI → exactly one TLS SMTP message",
    { timeout: 30000 },
    async (t) => {
      const cwd = mkdtempSync(resolve(".test-"));
      t.after(() => rmSync(cwd, { recursive: true }));
      mkdirSync(cwd + "/.private", { mode: 0o700 });
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-days",
          "1",
          "-subj",
          "/CN=localhost",
          "-addext",
          "subjectAltName=IP:127.0.0.1",
          "-keyout",
          "key.pem",
          "-out",
          "cert.pem",
        ],
        { cwd, stdio: "ignore" },
      );
      const secondSecret = randomBytes(24).toString("hex");
      const secret = randomBytes(24).toString("hex");
      let smtpAuth = false;
      let sentFolder = true;
      const commands: string[] = [],
        messages: string[] = [],
        envelope: string[] = [];
      async function fixture(imap: boolean) {
        const server = createServer(
          {
            key: readFileSync(cwd + "/key.pem"),
            cert: readFileSync(cwd + "/cert.pem"),
          },
          (socket) => {
            socket.on("error", () => {});
            const reply = (s: string) => socket.write(s + "\r\n");
            reply(imap ? "* OK mock" : "220 localhost ESMTP");
            let pageTwo = false;
            let buffer = "",
              data: string[] | undefined;
            socket.setEncoding("utf8").on("data", (chunk) => {
              buffer += chunk;
              while (buffer.includes("\r\n")) {
                const i = buffer.indexOf("\r\n"),
                  line = buffer.slice(0, i);
                buffer = buffer.slice(i + 2);
                if (imap) {
                  commands.push(line);
                  const tag = line.split(" ")[0];
                  if (line.includes(" CAPABILITY"))
                    reply("* CAPABILITY IMAP4rev1");
                  if (line.endsWith(' LIST "" ""')) reply('* LIST () "/" ""');
                  else if (line.includes(" LIST ")) {
                    reply('* LIST () "/" "INBOX"');
                    reply('* LIST (\\Junk) "/" "Spam"');
                    if (sentFolder) reply('* LIST (\\Sent) "/" "OutboxMock"');
                    else reply('* LIST () "/" "Sent"');
                  }
                  if (line.includes(" SEARCH ")) {
                    pageTwo = line.includes("UID 1:41");
                    reply(pageTwo ? "* SEARCH 41" : "* SEARCH 41 42");
                  }
                  if (line.includes(" EXAMINE ")) {
                    reply("* 2 EXISTS");
                    reply("* OK [UIDVALIDITY 25] valid");
                    reply(tag + " OK [READ-ONLY] open");
                    continue;
                  }
                  if (line.includes(" FETCH ") && line.includes("ENVELOPE"))
                    reply(
                      "* 1 FETCH (UID " +
                        (pageTwo ? 41 : 42) +
                        ' FLAGS () RFC822.SIZE 5 ENVELOPE ("Mon, 28 Dec 2026 10:00:00 +0000" "Listed" (("Ana" NIL "ana" "example.test")) NIL NIL NIL NIL NIL NIL "<x@example.test>"))',
                    );
                  else if (line.includes(" FETCH "))
                    reply("* 1 FETCH (UID 42 BODY[]<0> {5}\r\nhello)");
                  reply(tag + " OK done");
                } else if (data) {
                  if (line === ".") {
                    messages.push(data.join("\n"));
                    data = undefined;
                    if (lostReply) socket.destroy();
                    else reply("250 accepted");
                  } else data.push(line);
                } else if (line.startsWith("EHLO"))
                  reply("250-localhost\r\n250 AUTH PLAIN");
                else if (line.startsWith("AUTH PLAIN")) {
                  smtpAuth = Buffer.from(line.split(" ")[2], "base64")
                    .toString()
                    .endsWith("\0lab\0" + secret);
                  reply(smtpAuth ? "235 authenticated" : "535 invalid");
                } else if (line === "DATA") {
                  data = [];
                  reply("354 go");
                } else if (line === "QUIT") socket.end("221 bye\r\n");
                else {
                  envelope.push(line);
                  reply("250 OK");
                }
              }
            });
          },
        );
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        t.after(() => {
          server.close();
        });
        const addr = server.address();
        assert(addr && typeof addr !== "string");
        return { host: "127.0.0.1", port: addr.port };
      }
      const account = {
        id: "lab",
        user: "lab",
        ...(remote ? { passwordRef: "FIXTURE" } : { password: secret }),
        from,
        imap: await fixture(true),
        smtp: await fixture(false),
        scopes: ["read", "draft"],
        folders: ["inbox", "spam", "sent"],
      };
      const agent = randomBytes(32).toString("hex"),
        human = randomBytes(32).toString("hex");
      writeFileSync(
        cwd + "/.private/config.json",
        JSON.stringify({
          port: 0,
          agent,
          human,
          accounts: [
            account,
            {
              id: "other",
              from: "other@example.test",
              user: "other",
              passwordRef: "SECOND",
              imap: account.imap,
              smtp: account.smtp,
              scopes: ["read"],
            },
            { ...account, id: "writer", scopes: ["draft"] },
            { ...account, id: "disabled", scopes: [] },
          ],
        }),
      );
      const configPath = cwd + "/.private/config.json";
      chmodSync(configPath, 0o644);
      const refused = spawnSync(process.execPath, [resolve("src/server.ts")], {
        cwd,
        env: {},
        encoding: "utf8",
        timeout: 3000,
      });
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /Check private configuration/);
      for (const value of [agent, human, secret])
        assert(!refused.stderr.includes(value));
      chmodSync(configPath, 0o600);
      const service = spawn(process.execPath, [resolve("src/server.ts")], {
        cwd,
        env: {
          NODE_EXTRA_CA_CERTS: cwd + "/cert.pem",
          AGENT_MAIL_PASSWORD_SECOND: secondSecret,
          ...(remote ? { AGENT_MAIL_PASSWORD_FIXTURE: secret } : {}),
        },
      });
      t.after(() => {
        service.kill();
      });
      let logs = "";
      service.stderr.on("data", (d) => {
        logs += d;
      });
      service.stdout.on("data", (d) => {
        logs += d;
      });
      const base = String((await once(service.stdout, "data"))[0])
        .trim()
        .split(" ")
        .at(-1)!;
      let endpoint = base,
        access = agent;
      if (remote) {
        const keys = await generateKeyPair("ES256");
        const edge = await startPreview(
          keys.publicKey,
          Number(new URL(base).port),
          agent,
        );
        endpoint = edge.url;
        t.after(edge.close);
        const now = Math.floor(Date.now() / 1000);
        const issue = (
          claims: Record<string, unknown> = {},
          key = keys.privateKey,
        ) =>
          new SignJWT({
            scope: "mail:read mail:draft",
            client_id: "fixture-client",
            iss: issuer,
            aud: resource,
            sub: "fixture-owner",
            iat: now,
            exp: now + 120,
            jti: randomUUID(),
            ...claims,
          })
            .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
            .sign(key);
        access = await issue();
        const request = (
          token: string,
          path = "/mcp",
          name = "mail_draft",
          extra: Record<string, string> = {},
        ) =>
          fetch(endpoint + path, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(token ? { Authorization: "Bearer " + token } : {}),
              ...extra,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              method: "tools/call",
              id: 1,
              params: { name, arguments: p },
            }),
          });
        for (const name of ["mail_list", "mail_search"])
          assert.equal(
            (await request(await issue({ scope: "mail:draft" }), "/mcp", name))
              .status,
            403,
          );
        const metadata = await fetch(
          endpoint + "/.well-known/oauth-protected-resource/mcp",
        );
        assert.equal((await metadata.json()).resource, resource);
        for (const bad of [
          "",
          human,
          agent,
          await issue({ exp: now - 1 }),
          await issue({ aud: "wrong" }),
          await issue({ iss: "other" }),
          await issue({ sub: "other" }),
          await issue({ client_id: "other" }),
          await issue({ exp: now + 600 }),
          await issue({}, (await generateKeyPair("ES256")).privateKey),
        ]) {
          const result = await request(bad);
          assert.equal(result.status, 401);
          assert.match(
            result.headers.get("www-authenticate") ?? "",
            /resource_metadata/,
          );
        }
        for (const path of ["/approve", "/review", "/mcp?admin", "/admin"])
          assert.equal((await request(access, path)).status, 404);
        assert.equal(
          (await request(access, "/mcp", "mail_approve")).status,
          403,
        );
        assert.equal(
          (
            await request(access, "/mcp", "mail_draft", {
              Origin: "https://untrusted.test",
            })
          ).status,
          403,
        );
        for (const scope of [
          "",
          "mail:read",
          "mail:approve",
          "mail:draft mail:approve",
        ])
          assert.equal((await request(await issue({ scope }))).status, 403);
        assert.equal(
          (
            await request(
              await issue({ scope: "mail:draft" }),
              "/mcp",
              "mail_read",
            )
          ).status,
          403,
        );
      }
      const client = new Client({ name: "fixture", version: "1" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(endpoint + "/mcp"), {
          requestInit: {
            headers: {
              Authorization: "Bearer " + access,
              ...(remote ? { "X-Preview-Account": "other" } : {}),
            },
          },
        }),
      );
      t.after(() => client.close());
      const call = async (name: string, args: Record<string, unknown>) => {
        const reply = await client.callTool({ name, arguments: args });
        assert(
          !JSON.stringify(reply).includes(secret) &&
            !JSON.stringify(reply).includes(secondSecret),
        );
        return reply;
      };
      for (const field of ["password", "passwordRef"]) {
        assert.equal(
          (await call("mail_draft", { ...p, [field]: "OTHER" })).isError,
          true,
        );
        assert.equal(
          (await call("mail_read", { account: "lab", [field]: "OTHER" }))
            .isError,
          true,
        );
      }
      const parse = (r: Awaited<ReturnType<typeof call>>) => {
        assert(!r.isError, JSON.stringify(r));
        return JSON.parse((r.content as { text: string }[])[0].text);
      };
      assert.deepEqual(
        (await client.listTools()).tools.map((x) => x.name).sort(),
        [
          "mail_accounts",
          "mail_draft",
          "mail_list",
          "mail_read",
          "mail_search",
          "mail_status",
        ],
      );
      assert.equal(
        parse(await call("mail_accounts", {})).length,
        remote ? 1 : 4,
      );
      if (remote)
        assert.equal(
          (await call("mail_read", { account: "other" })).isError,
          true,
        );
      assert.equal(
        (await call("mail_draft", { ...p, account: "other" })).isError,
        true,
      );
      assert.equal(
        (await call("mail_draft", { ...p, bcc: p.to })).isError,
        true,
      );
      assert.equal(
        (await call("mail_read", { account: "missing" })).isError,
        true,
      );
      const mail = await call("mail_read", { account: "lab", uid: 42 });
      assert.equal(parse(mail).rawPreview, "hello");
      assert(commands.some((x) => x.includes(" EXAMINE ")));
      assert(commands.some((x) => x.includes("BODY.PEEK[]")));
      assert(!commands.some((x) => / (SELECT|STORE|EXPUNGE) /.test(x)));
      const listed = parse(await call("mail_list", { account: "lab" }));
      assert.equal(listed.messages[0].uid, 42);
      assert.equal(listed.messages[0].subject, "Listed");
      assert.deepEqual(listed.messages[0].from, ["Ana <ana@example.test>"]);
      assert.equal(listed.messages[0].unread, true);
      const found = parse(
        await call("mail_search", {
          account: "lab",
          folder: "spam",
          subject: 'a" ALL',
          limit: 1,
        }),
      );
      assert.equal(found.more, true);
      assert(commands.some((x) => x.includes('SUBJECT "a\\" ALL"')));
      const page = parse(
        await call("mail_list", { account: "lab", beforeUid: 42, limit: 1 }),
      );
      assert.deepEqual(
        page.messages.map((x: { uid: number }) => x.uid),
        [41],
      );
      assert.equal(page.more, false);
      assert.equal(
        parse(
          await call("mail_read", { account: "lab", folder: "sent", uid: 42 }),
        ).rawPreview,
        "hello",
      );
      assert(commands.some((x) => / EXAMINE "?OutboxMock"?$/.test(x)));
      sentFolder = false;
      assert.equal(
        (await call("mail_list", { account: "lab", folder: "sent" })).isError,
        true,
      );
      for (const name of ["mail_search", "mail_list", "mail_read"]) {
        const args = name === "mail_search" ? { subject: "sample" } : {};
        const count = commands.length;
        for (const account of ["writer", "disabled", "unknown", "other"]) {
          assert.equal(
            (await call(name, { account, folder: "spam", ...args })).isError,
            true,
          );
        }
        assert.equal(commands.length, count);
      }
      if (!remote) {
        const start = commands.length;
        parse(await call("mail_list", { account: "other" }));
        assert(
          commands
            .slice(start)
            .some(
              (line) =>
                line.includes(" LOGIN ") &&
                line.includes(secondSecret) &&
                line.includes("other"),
            ),
        );
        assert(!commands.slice(start).some((line) => line.includes(secret)));
      }
      assert(commands.some((x) => / EXAMINE "?Spam"?$/.test(x)));
      assert(commands.some((x) => / FETCH 42 /.test(x)));
      for (const bad of [
        {},
        { subject: "a\r\nA1 DELETE INBOX" },
        { since: "yesterday" },
      ])
        assert.equal(
          (await call("mail_search", { account: "lab", ...bad })).isError,
          true,
        );
      assert.equal(
        (await call("mail_list", { account: "lab", folder: "archive" }))
          .isError,
        true,
      );
      assert(!commands.some((x) => / (SELECT|STORE|EXPUNGE|DELETE) /.test(x)));
      // Neither read nor draft permission allows sending.
      if (!remote)
        for (const account of ["lab", "other"])
          assert.equal(
            (await call("mail_send", { ...p, account })).isError,
            true,
          );
      else await assert.rejects(call("mail_send", p));
      assert.equal(messages.length, 0);
      const { id } = parse(await call("mail_draft", p));
      assert.equal(parse(await call("mail_draft", p)).id, id);
      async function post(path: string, key: string, digest?: string) {
        return fetch(base + path, {
          method: "POST",
          headers: {
            Authorization: "Bearer " + key,
            "content-type": "application/json",
          },
          body: JSON.stringify({ id, digest }),
        });
      }
      assert.equal((await post("/mcp", "invalid")).status, 403);
      assert.equal((await post("/mcp", human)).status, 403);
      assert.equal((await post("/review", agent)).status, 403);
      if (remote) assert.equal((await post("/approve", access)).status, 403);
      const view = await (await post("/review", human)).json();
      assert.deepEqual(view.message, { ...p, from });
      const another = parse(
        await call("mail_draft", { ...p, key: randomUUID() }),
      );
      assert.equal(
        (
          await fetch(base + "/approve", {
            method: "POST",
            headers: {
              Authorization: "Bearer " + human,
              "content-type": "application/json",
            },
            body: JSON.stringify({ id: another.id, digest: view.digest }),
          })
        ).status,
        409,
      );
      assert.equal((await post("/approve", agent, view.digest)).status, 403);
      assert.equal((await post("/approve", human, "bad")).status, 409);
      assert.equal(messages.length, 0);
      const cli = spawn(process.execPath, [resolve("src/review.ts"), id], {
        cwd,
        env: { HUMAN_TOKEN: human, MAIL_PORT: new URL(base).port },
      });
      let output = "";
      cli.stdout.on("data", (d) => {
        output += d;
        if (output.endsWith("once: ")) cli.stdin.end("SEND " + id + "\n");
      });
      assert.equal((await once(cli, "close"))[0], 0, output);
      assert.equal(
        parse(await call("mail_status", { id })).state,
        lostReply ? "approved_unknown" : "accepted",
      );
      assert.equal((await post("/approve", human, view.digest)).status, 409);
      assert.equal(messages.length, 1);
      assert(smtpAuth);
      assert(
        commands.some(
          (line) => line.includes(" LOGIN ") && line.includes(secret),
        ),
      );
      for (const text of [
        logs,
        output,
        JSON.stringify(view),
        messages[0],
        readFileSync(cwd + "/.private/mail.sqlite", "utf8"),
      ])
        assert(!text.includes(secret) && !text.includes(secondSecret));
      assert.deepEqual(envelope, [
        "MAIL FROM:<" + from + ">",
        "RCPT TO:<" + p.to + ">",
      ]);
      assert.match(messages[0], /Subject: Review/);
      assert(messages[0].includes(p.body));
      const db = new DatabaseSync(cwd + "/.private/mail.sqlite");
      assert.throws(() => db.exec("UPDATE drafts SET payload='tampered'"));
      const audit = JSON.stringify(db.prepare("SELECT * FROM audit").all());
      for (const sensitive of [agent, human, p.body, p.to, secret])
        assert(!audit.includes(sensitive));
      db.close();
      console.log(
        "EXAMINE + BODY.PEEK verified. SMTP messages:",
        messages.length,
        "Replay rejected.",
      );
    },
  );

test("missing, malformed or ambiguous mailbox secrets fail before listening", (t) => {
  const cwd = mkdtempSync(resolve(".test-"));
  t.after(() => rmSync(cwd, { recursive: true }));
  mkdirSync(cwd + "/.private", { mode: 0o700 });
  const endpoint = { host: "localhost", port: 993 };
  const secret = randomBytes(24).toString("hex");
  for (const fields of [
    {},
    { passwordRef: "MISSING" },
    { passwordRef: "FIXTURE", scopes: ["send"] },
    { passwordRef: "EMPTY" },
    { passwordRef: "BLANK" },
    { passwordRef: "MULTILINE" },
    { passwordRef: "../FIXTURE" },
    { passwordRef: "lower" },
    { passwordRef: "A".repeat(49) },
    { passwordRef: "FIXTURE", password: secret },
  ]) {
    writeFileSync(
      cwd + "/.private/config.json",
      JSON.stringify({
        port: 0,
        agent: "a".repeat(64),
        human: "b".repeat(64),
        accounts: [
          {
            id: "lab",
            from,
            user: "lab",
            imap: endpoint,
            smtp: endpoint,
            scopes: ["draft"],
            ...fields,
          },
        ],
      }),
      { mode: 0o600 },
    );
    const child = spawnSync(process.execPath, [resolve("src/server.ts")], {
      cwd,
      encoding: "utf8",
      timeout: 4000,
      env: {
        AGENT_MAIL_PASSWORD_FIXTURE: secret,
        AGENT_MAIL_PASSWORD_EMPTY: "",
        AGENT_MAIL_PASSWORD_BLANK: "  ",
        AGENT_MAIL_PASSWORD_MULTILINE: secret + "\n",
        AGENT_MAIL_PASSWORD_lower: secret,
        AGENT_MAIL_PASSWORD_MISSING_OTHER: secret,
        MISSING: secret,
      },
    });
    assert.equal(child.status, 1);
    assert(!child.stdout);
    assert(child.stderr.includes("Check private configuration"));
    assert(!child.stderr.includes(secret) && !child.stderr.includes("FIXTURE"));
  }
});
