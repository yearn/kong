# Envio integration plan

The original `raw_events` design is superseded. See [ENVIO_SPEC.md](ENVIO_SPEC.md)
for the entity-table implementation and its coverage requirements.

1. Deploy a yearn-envio build that exposes `WatchedContract` and let it reindex.
2. Verify all mapped event handlers in Envio and compare a sample of logs against RPC.
3. Enable the chain flag.
4. Contracts Envio is not watching, history up to their registration block, and unmapped events continue using RPC.
5. Monitor `ENVIO_RPC_MISMATCH` and tune `ENVIO_AUDIT_RATE`.

No production rollout or external Envio deployment is performed by this PR.
