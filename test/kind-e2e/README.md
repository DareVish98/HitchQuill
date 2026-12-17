# Remote tasks on a local cluster

A manual end-to-end check of remote tasks on a throwaway [kind](https://kind.sigs.k8s.io)
cluster, with nothing from the organisation involved. It runs the real control
plane (production mode, real auth, real PostgreSQL), the real worker and daemon,
the repository's own Role, RoleBinding, ServiceAccount and NetworkPolicy, and two
stand-ins:

- `fake-git.js`: a smart-HTTP git server over TLS that only answers when the
  password is the expected token, so a run proves the user's token reached the pod.
- `fake-databricks.js`: a serving endpoint over TLS. The conversation picks what it
  does: `SCENARIO_WRITE` asks the agent to write a file, `SCENARIO_RUNCMD` to run a
  command, `SCENARIO_RUNDOTNET` to build a .NET project, `SCENARIO_SLOW` to wait ten
  minutes (time to cancel or kill the pod). Anything else gets a short answer.

It is not part of CI. It needs Docker, `kind`, `kubectl`, `openssl` and Node 22.

## Run it

```bash
# 1. A cluster, and the images (the second image is the toolchain profile).
kind create cluster --name hitchquill-test
docker build -f infra/control-plane.Dockerfile -t hitchquill-control-plane:kind .
docker build -f infra/worker-tools.Dockerfile -t hitchquill-worker-tools:kind .

# 2. A throwaway CA and server certificate for fake-git and fake-databricks
#    (subjectAltName: fake-git[.hitchquill-test[.svc]], fake-databricks[...]).
# 3. Derive both images with that CA appended to /etc/ssl/certs/ca-certificates.crt
#    and to /usr/local/share/ca-certificates/test-ca.crt, tag them
#    hitchquill-cp-test:kind and hitchquill-tools-test:kind, and `kind load docker-image` them.
# 4. Create namespace hitchquill-test, a Secret test-certs (srv.key, srv.crt, ca.crt)
#    and a ConfigMap fake-scripts from the two .js files here.
# 5. Apply: PostgreSQL, fake-git (image node:22-bookworm-slim, it installs git),
#    fake-databricks, the control plane (see the environment below), and
#    k8s/Applications/control-plane/remote-tasks/remote-tasks.yaml with {{Component.Name}}
#    replaced by control-plane. Add a NetworkPolicy letting worker pods reach fake-git.
# 6. kubectl port-forward svc/hitchquill-control-plane 14310:4310, mint a CLI token with
#    OidcAuth.sealValue (purpose "cli-token", all CLIENT_TOKEN_SCOPES), and run
#      HITCHQUILL_API_URL=http://127.0.0.1:14310 HITCHQUILL_API_TOKEN=... GITLAB_TOKEN=<expected token> \
#      hqai cloud run "SCENARIO_WRITE add a file" \
#        --repository https://fake-git.hitchquill-test.svc/proj.git --base-ref main --follow
```

Control plane environment: `NODE_ENV=production`, `DATABASE_URL`, `HITCHQUILL_DATABASE_SSL=disable`,
`HITCHQUILL_MIGRATE_ON_START=true`, the `HITCHQUILL_ENTRA_*`, `HITCHQUILL_OIDC_*` and
`HITCHQUILL_COOKIE_ENCRYPTION_KEY` values (any; the CLI-token and worker-token paths
never contact the issuer), `NODE_EXTRA_CA_CERTS` for the test CA,
`HITCHQUILL_REMOTE_TASKS_ENABLED=true`, `_NAMESPACE` (from the pod's own namespace),
`_IMAGE=hitchquill-cp-test:kind`, `_API_URL=http://hitchquill-control-plane:4310`,
`_GIT_HOSTS=fake-git.hitchquill-test.svc`, `_MAX_PER_USER=3`, `_TTL_SECONDS=60`,
`_TOOLCHAIN_IMAGE=hitchquill-tools-test:kind`, `_ALLOW_COMMANDS=true`, and
`HITCHQUILL_MODEL_PROXY_DATABRICKS_HOST=https://fake-databricks.hitchquill-test.svc` with a token.

**Do not run it from a shell that has `PACKAGE_FEED_USERNAME` and
`PACKAGE_FEED_TOKEN` set**, or `hqai cloud run` will forward your real package
feed login into the test cluster. Unset them, or run with `env -u`.

What it exercises, and what it found, is written up in `docs/remote-tasks.md`
("What running it on a local cluster showed").
