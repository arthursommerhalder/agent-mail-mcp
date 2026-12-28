# Remote MCP boundary · local experiment

Run from the project root on the preview branch with the prerequisites in the [main README](../README.md).

```sh
npm ci --ignore-scripts
npm run check
npm run demo:remote
npm test
```

The remote demo runs two isolated scenarios in test/flow.test.ts. Each launches a loopback mail service, an ephemeral edge listener, an official MCP client, an operator CLI process and synthetic IMAP and SMTP TLS servers. Each fixture observes one SMTP DATA submission. The second drops the reply. Both reject replay. npm start still starts only the original local service. Never forward either listener to the internet.

## Design and limits

A hosted client cannot connect to the operator's localhost. The proposed route is hosted MCP client → HTTPS reverse proxy → dedicated resource server → isolated mail service. A separate operator terminal reaches the mail service privately. A private outbound tunnel could carry the HTTPS route but still needs independent authorization. Avoid direct forwarding of the mail port. Static agent credentials only authenticate the local hop.

The preview simulates the hop after TLS termination with loopback HTTP. It serves only GET /.well-known/oauth-protected-resource/mcp and POST /mcp. It rejects unexpected Host, any Origin, batches, unknown methods and unlisted tools. It rebuilds the upstream request and never forwards the external credential. The fixture signs short-lived access JWTs with an ephemeral ES256 key. The edge pins the public key, issuer, audience, client, subject and account lab. Only mail:read allows mail_list, mail_search and mail_read within operator-enabled folders. Only mail:draft allows proposals and status. Account discovery is restricted to that alias and granted scopes. Tool discovery may list tools that calls cannot use. No agent tool sends or approves.

The test issuer and resource URLs are placeholders. There is no real login, registration, token exchange, internet TLS, tunnel, Dot connection or provider validation. A bearer can be reused until expiry. Draft keys and one-use approvals prevent duplicate submissions, not theft of access tokens. The internal headers narrow an existing local agent credential. The edge therefore has to be trusted. Use a separate single-account backend and restrict the local channel to the gateway before any real use.

## Future activation on an isolated host

1. Review and authorize transfer of a pinned revision to the existing checkout. Verify OS support and rerun the synthetic tests there before provisioning anything. Use a dedicated unprivileged service user and keep the agent away from its files, processes and terminal. Keep the existing automation settings unchanged.
2. Install the reviewed runtime separately from Git. Run from a private state directory via an absolute path to src/server.ts. Use a local secret manager or service credential mount to supply .private/config.json (directory 0700, file 0600, service-owned, no symlinks). The operator configures [one named binding](../README.md#supply-one-named-mailbox-credential) through an authorized launcher. Only the mail backend receives the selected device password. Never put secrets in chat, source, command arguments, logs or the checkout. Follow the root schema with one verified sender and trusted implicit TLS endpoints. The MVP requires one shared IMAP/SMTP login. Stop if the provider requires a different authentication method. Start with draft permission only. Keep the human token separate from the edge and the mailbox password. Use encrypted storage, restricted backups and a retention policy for plaintext drafts and audit records. Never roll back idempotency state.
3. Confirm the target client's account and workspace actually support custom remote MCP and writes. Provision an OAuth authorization server with authorization code, PKCE S256, supported registration, exact callback allowlisting and resource binding. Replace mock trust with pinned issuer metadata, rotated verification keys, the actual client and user mapping, explicit consent and revocation. Use the canonical HTTPS resource consistently. Validate discovery, challenges, expiry and reconnect in staging.
4. Terminate HTTPS at a dedicated ingress with exact host and path rules, private upstream transport, limits on request size, concurrency and rate, redacted logs and no automatic retries. Deny all other paths. Keep browser origins denied unless a verified client requires an explicit allowlist. The operator interface must stay private. Test externally that approval, review, backend, secrets and admin routes are unreachable. Validate synthetic staging before authorizing a real mailbox.
5. For each message the agent supplies a draft ID. In an independently authenticated operator session, inject HUMAN_TOKEN privately and run the review CLI with that ID. Verify the entire sender, recipient, subject and body, then type the exact phrase within ten minutes. A chat reply alone cannot approve. For a future phone workflow use an independently authenticated private UI with fresh user verification bound to the same digest. Never use a clickable send link or an agent-readable approval token. Any edit needs a new proposal. On approved_unknown reconcile manually before further action.
6. Obtain explicit permission before the first real submission. Disable ingress and revoke grants to stop remote access. Preserve the database for reconciliation.

Official references: [OpenAI authentication](https://developers.openai.com/plugins/build/auth), [MCP authorization](https://modelcontextprotocol.io/specification/latest/basic/authorization), [MCP transports](https://modelcontextprotocol.io/specification/latest/basic/transports).
