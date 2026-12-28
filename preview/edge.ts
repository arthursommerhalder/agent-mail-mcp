import { createServer } from "node:http";
import { once } from "node:events";
import { jwtVerify } from "jose";
import { z } from "zod";

export const resource = "https://mail.example.test/mcp";
export const issuer = "https://issuer.example.test";
const metadata = "/.well-known/oauth-protected-resource/mcp";
const scopes = ["mail:read", "mail:draft"];
const required = new Map([
  ["mail_read", "mail:read"],
  ["mail_list", "mail:read"],
  ["mail_search", "mail:read"],
  ["mail_draft", "mail:draft"],
  ["mail_status", "mail:draft"],
]);
const allowed = new Set([
  "initialize",
  "notifications/initialized",
  "ping",
  "tools/list",
  "tools/call",
]);

// Lab only. Represents the hop after TLS termination. No human secret or arbitrary upstream URL.
export async function startPreview(
  publicKey: CryptoKey,
  backendPort: number,
  agent: string,
) {
  const upstream =
    "http://127.0.0.1:" +
    z.int().positive().max(65535).parse(backendPort) +
    "/mcp";
  let port = 0;
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    function fail(code: number, scope?: string) {
      if (code === 401 || scope)
        res.setHeader(
          "WWW-Authenticate",
          'Bearer resource_metadata="' +
            new URL(metadata, resource).href +
            '"' +
            (scope
              ? ', error="insufficient_scope", scope="' + scope + '"'
              : ""),
        );
      res.writeHead(code).end();
    }
    try {
      if (
        req.headers.host !== "127.0.0.1:" + port ||
        req.headers.origin !== undefined
      )
        return fail(403);
      if (req.url === metadata && req.method === "GET") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            resource,
            authorization_servers: [issuer],
            scopes_supported: scopes,
          }),
        );
        return;
      }
      if (req.url !== "/mcp") return fail(404);
      if (req.method !== "POST") return fail(405);
      const token = req.headers.authorization?.match(/^Bearer ([^ ]+)$/)?.[1];
      if (!token) return fail(401);
      const verified = await jwtVerify(token, publicKey, {
        issuer,
        audience: resource,
        subject: "fixture-owner",
        algorithms: ["ES256"],
        typ: "at+jwt",
        requiredClaims: ["exp", "iat", "jti", "client_id"],
        maxTokenAge: 300,
      }).catch(() => null);
      const p = verified?.payload;
      if (
        !p ||
        p.client_id !== "fixture-client" ||
        p.aud !== resource ||
        p.exp! - p.iat! > 300
      )
        return fail(401);
      const grants = typeof p.scope === "string" ? p.scope.split(" ") : [];
      if (!grants.length || grants.some((s) => !scopes.includes(s)))
        return fail(403, scopes.join(" "));
      if (req.headers["content-type"]?.split(";")[0] !== "application/json")
        return fail(415);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const b of req) {
        if ((size += b.length) > 262144) return fail(413);
        chunks.push(b);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (body?.jsonrpc !== "2.0" || !allowed.has(body.method))
        return fail(403);
      if (body.method === "tools/call") {
        const name = body.params?.name;
        const scope = required.get(name);
        if (!scope && name !== "mail_accounts") return fail(403);
        if (scope && !grants.includes(scope)) return fail(403, scope);
      }
      // Rebuild the request. No caller cookies, authorization or forwarding headers cross the boundary.
      const response = await fetch(upstream, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(35000),
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: "Bearer " + agent,
          "X-Preview-Account": "lab",
          "X-Preview-Scopes": grants.join(" "),
        },
        body: JSON.stringify(body),
      });
      res.setHeader("Content-Type", "application/json");
      res.writeHead(response.status).end(await response.text());
    } catch {
      fail(400);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error();
  port = address.port;
  return {
    url: "http://127.0.0.1:" + port,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
