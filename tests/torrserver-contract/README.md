# TorrServer contract tests

Contract tests against a **real TorrServer instance** (plan task 1.3 of
`docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md`).

They are deliberately NOT part of `pnpm test`: this package exposes only
`test:contract`, so the regular workspace test run skips it. They run in the
nightly CI job (`.github/workflows/nightly.yml`) and can be run locally.

## Run locally

```sh
docker run --rm -d -p 8090:8090 ghcr.io/yourok/torrserver:latest
pnpm install
pnpm --filter @omp/torrserver build
pnpm --filter @omp/tests-torrserver-contract test:contract
```

Point at a different instance with `TORRSERVER_URL` (default
`http://127.0.0.1:8090`):

```sh
TORRSERVER_URL=http://192.168.1.50:8090 pnpm --filter @omp/tests-torrserver-contract test:contract
```

If the server is unreachable, the suite fails fast in `beforeAll` with a
message containing the docker command above.

## What is covered

- `ping` (`GET /echo`), `getSettings`, `listTorrents`, `getViewed` (set/list
  round-trip incl. raw `action:'rem'` cleanup), `buildStreamUrl` (URL formation
  only — HTTP 200/206 is NOT required without peers).
- `hasTorrent` on an unknown hash: upstream 404 mapped to `NOT_FOUND`,
  client resolves `false`.
- **Documented risk (pinned by test):** `/stream` and `/play/{hash}/{id}` are
  served WITHOUT Basic auth by TorrServer design — any host on the LAN can
  open a stream from a foreign instance. This is a trust-model risk shown to
  the user on connect (see `docs/knowledge/07-Integrations/TorrServer
  Integration.md`, security section), NOT something to "fix" in the client.
  The test asserts these endpoints do not start returning 401 challenges
  without a server-side change.

## Real-server facts the suite depends on

- **Viewed timecodes need a server setting.** `SetViewed`
  (server/settings/viewed.go) stores `0` unless `TrackTimecode` is enabled.
  The viewed round-trip test enables it via `POST /settings {action:'set',
  sets}` (the full BTSets object) and restores the original value afterwards.
  Implication for OMP: TorrServer cannot be the source of resume timecodes
  unless this flag is on — OMP userdata keeps its own timecode truth.
- **`GET /stream?link=<hash>` creates the torrent on demand.** The suite uses
  a distinct fake infohash per concern and removes torrents it creates, so
  tests stay order-independent. `POST /torrents {action:'get'}` itself does
  NOT auto-create: it answers 404 for an unknown hash.
- **`/play/{unknown hash}` answers HTTP 500 immediately; `/stream` with a
  link holds the connection open** (waiting for peers). A held-open
  connection counts as "no auth challenge" in the risk test.
- `POST /settings {action:'set'}` restarts internal services; the suite polls
  `/echo` until the server answers again and allows a 60s test budget.