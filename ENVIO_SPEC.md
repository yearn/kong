# Envio-backed event extraction

Kong can read mapped event entities from Envio on selected chains. RPC remains the
complete fallback for contracts Envio is not watching, for history up to the block
Envio registered them, and for events not represented in the entity mapping. Replays
still read Kong's database.

## Configuration

Set `USE_ENVIO=true`, `ENVIO_CHAINS`, `ENVIO_GRAPHQL_URL`, and
`ENVIO_HASURA_ADMIN_SECRET`. `ENVIO_AUDIT_RATE` (default `0.05`) is the share of
Envio-served chunks whose mapped events are all rechecked against RPC.

## Source coverage

Envio watches a discovered contract from the event that registered it and never
backfills. yearn-envio records that block in `WatchedContract`, one row per
contract: `id` is `<chainId>_<contractName>_<EIP-55 address>` and
`registrationBlock` is the block of the registering event. Kong reads the row for the
Envio contract that writes the ABI's entities (`ENVIO_CONTRACTS` in
`packages/ingest/envio.ts`) and caches the answer for one hour.

- A chunk uses Envio only when it starts after `registrationBlock`. Earlier chunks,
  including the one containing the registering block, use RPC.
- Contracts without a row use RPC: addresses listed statically in yearn-envio's
  `config.yaml`, contracts Envio has not registered, and deployments that predate
  `WatchedContract`.
- ABIs without an `ENVIO_CONTRACTS` entry use RPC: registries, factories and
  `yearn/3/debtAllocator`.
- A failed coverage lookup logs `ENVIO_RPC_FALLBACK` with `phase: 'coverage'` and
  uses RPC. A chain's progress block alone does not prove per-contract coverage.

## Extraction and coverage

- Mapped entities are selected by ABI path and event name. Overloaded events are keyed by name and input types and may add a row filter. A mapping may alias entity columns to ABI input names (`from: sender`).
- Unmapped events are fetched using RPC and merged in block/log order before hooks run.
- A chunk that needs RPC for unmapped events also rechecks, in the same request,
  every mapped event Envio returned no rows for.
- A sampled audit (`ENVIO_AUDIT_RATE`) rechecks every mapped event of the chunk
  against RPC by block number and log index. A chunk whose events are all mapped and
  that is not audited makes no RPC request.
- If a recheck disagrees, `ENVIO_RPC_MISMATCH` reports the source/range and persists a
  revocation in Redis under `envioSourceInvalid:<chainId>:<address>:<abiPath>`. The
  chunk is rebuilt from RPC and later chunks for that source use RPC, including after
  process restarts. Delete the key to re-enable the source after revalidating it. A
  revocation write failure aborts extraction before persistence. Before the cache is
  ready, sources use RPC.
- Fanout follows RPC head/configured end, so indexer lag does not delay RPC-only
  events. Extraction checks the processed watermark and uses full RPC for chunks
  extending past it, logged as `ENVIO_LAG_RPC` without a breakage warning.
- A chunk that crosses the default start block is split into two RPC ranges and stays
  on RPC, so a source revoked in one range never credits the other.
- Hasura errors, absent entity response fields, and missing event arguments trigger
  a full RPC fetch with `ENVIO_RPC_FALLBACK`. Coverage advances only after that
  fetch succeeds. Fanout does not depend on the progress query.
- Pagination uses block number and log index. Integer/address arguments follow
  viem's decoded types; supplied block timestamps avoid another RPC read. RPC timestamps are attached
  before hooks too, giving both paths the same timestamp-bearing log shape.

A history that is partial but nonempty after the registration block is detected only
by a sampled audit, so chunks credited since the last passing audit are not rechecked.
If an audit revokes a source, invalidate its affected Kong strides and refetch.
Revalidate after changing Envio handlers or Kong's mapping.

Every ABI in `ENVIO_CONTRACTS` currently has at least one unmapped event
(`yearn/3/vault:RoleStatusChanged`, `yearn/2/vault:StrategyUpdateMinDebtPerHarvest`,
and more for strategies and role managers), so each chunk still makes one RPC
request. That request drops to zero for an ABI once all of its events are mapped.

## External prerequisites

The Envio deployment must expose all selected fields, maintain the metadata
progress watermark, and retain historical events. In particular, verify legacy
V2 `StrategyAdded` overloads and strategy transfer handlers before declaring their
coverage. No external repository or indexer deployment is changed here.

## Validation and rollout

Automated mock tests cover source gating, missing mappings, malformed responses,
argument validation, repo-local mapping ↔ committed contract ↔ ABI consistency (not live schema drift), fallback extraction, source revocation, and failure before persistence. CI also runs a Redis-backed revocation spec, checking no expiry and persistence after reconnect. Run:

```sh
bun --filter ingest test -- --project mocks
```

Before enabling a chain, compare logs and arguments over a historical range
against RPC, including known deployment and strategy-discovery events.
`USE_ENVIO=false` returns all sources to RPC. If a source lost history, invalidate
the affected Kong strides and refetch; changing the flag alone cannot recover it.

## Verified schema target

The public deployment `https://indexer.hyperindex.xyz/5a089e4/v1/graphql` was
introspected on 2026-10-05. `docs/envio-schema-contract.json` records the endpoint,
introspection digest, indexer checkout revision and 84 supported mapping contracts.
Every retained entity's selected fields were accepted by live GraphQL queries with `limit: 0`. 59 of the 84 mappings were added on 2026-12-14 and 2026-12-15, after the digest: each was checked against live rows from the same endpoint (field selection, EIP-55 emitter address, `mapEnvioRow` round trip). `yearn/3/roleManager:UpdateDebtAllocator` stays on RPC because its entity stores a lowercased emitter; `yearn/3/vault:RoleStatusChanged` and `yearn/2/vault:StrategyUpdateMinDebtPerHarvest` stay on RPC because the deployment has no rows to check. Address predicates use exact `_eq` against `getAddress(address)`, matching this deployment's EIP-55 storage and permitting btree lookup. Deployments using a different casing require revalidation and a corresponding filter change.
The endpoint was redeployed on 2026-12-14 without Polygon (chains 1, 10, 8453, 42161, 747474, 999, 4663). All 74 selections were re-run against it and resolve; `yearn/3/debtAllocator:UpdateStrategyDebtRatios` was checked on Polygon rows before the redeploy and has no rows on the remaining chains.
It was redeployed again on 2026-12-15 with yearn-envio `66e908b5`, which stores `Deposit`/`Withdraw` for tokenized strategies and no longer indexes non-Yearn strategies added to v3 vaults. All 84 selections resolve against it and 83 have rows.
Metadata is `chain_metadata.chain_id/latest_processed_block`, not `_meta`.
The schema itself exposes no version identifier; the endpoint, digest and observed
contract identify this target. Revalidate it before configuring a different deployment.

Both V2 `StrategyAdded` and `StrategyReported` overloads are mapped since yearn-envio `38469ce6`. The `StrategyAdded` overloads have separate entities (`V2StrategyAdded`, `V2StrategyAddedLegacy`). The `StrategyReported` overloads share `V2StrategyReported` and are selected by its non-null `legacy` flag; legacy rows carry a fabricated `debtPaid=0` that Kong does not select. Checked against RPC on three mainnet vaults on 2026-12-14: 468 logs, 0 mismatches. `yearn/3/registry2` has no `NewEndorsedVault` in Kong's ABI and is
excluded from that mapping, which preserves its RPC event path.
Schema verification establishes field compatibility, not per-source historical
completeness; that comes from `WatchedContract` and the audits above. `WatchedContract`
was added in yearn-envio `dfddb5db` and is not part of the introspected digest.
