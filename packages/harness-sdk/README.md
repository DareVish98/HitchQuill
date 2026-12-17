# HitchQuill harness SDK

`@hitchquill/harness-sdk` defines protocol v1, validation, transport adapters, trust
policy, and deterministic conformance. Harness output is always untrusted data;
workspace, terminal, network, secret, and external effects must be proposed to
HitchQuill's broker.

## Transport bindings

- `executable`: newline-delimited JSON-RPC over stdio. Commands are argument
  arrays and run in the platform sandbox.
- `container`: the same stdio protocol in an immutable digest-pinned,
  rootless/read-only container with no network by default.
- `socket` with `http://127.0.0.1`: bearer-authenticated loopback HTTP.
- `socket` with `unix:///absolute/path.sock`: bearer-authenticated HTTP over a
  Unix-domain socket. The socket and parent must be owned by the current user;
  the socket must be mode `0600` and the parent must not be group/world
  writable.
- `socket` with `npipe://hitchquill/name`: bearer-authenticated HTTP over
  `\\.\pipe\hitchquill\name`. Runtime certification requires a Windows runner.
- `https`: bearer-authenticated remote HTTP, allowed only by team policy and
  after a hosted budget reservation.

Credentials are references resolved by the host credential store. Never place
secret values in a manifest, argv, environment, log, or transcript.

See `examples/transports.json` for registration examples and
`examples/fake-harness.mjs` / `python/hitchquill_harness.py` for stdio servers.

## Certification

Run on Node 22:

```sh
corepack pnpm --filter @hitchquill/harness-sdk test
```

The suite covers protocol negotiation, 10,000 ordered events, replay gap and
duplicate repair, output/backpressure caps, deterministic malformed-frame fuzz,
trust/policy enforcement, stdio, loopback HTTP, and authenticated Unix-domain
sockets. Named-pipe runtime proof is intentionally reported only by Windows CI.
