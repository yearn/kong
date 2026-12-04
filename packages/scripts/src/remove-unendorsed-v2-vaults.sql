-- Removes v2 vaults that Kong ingested from NewExperimentalVault and that no v2
-- registry ever endorsed (NewVault), with their strategies and trade handlers.
--
--   dry run: psql "$URL" -f remove-unendorsed-v2-vaults.sql
--   apply:   psql "$URL" -v apply=1 -f remove-unendorsed-v2-vaults.sql
--
-- Runbook: packages/scripts/README.md. Safe to re-run: the registries' own evmlog
-- rows, which decide what is a target, are kept.
\set ON_ERROR_STOP on
\if :{?apply}
\else
\set apply 0
\endif
-- Reviewed on 2026-12-04. Apply aborts on any other number of vaults.
\if :{?expected}
\else
\set expected 112
\endif

BEGIN;

CREATE TEMP TABLE registry_event ON COMMIT DROP AS
SELECT chain_id, event_name, args->>'vault' AS vault
FROM evmlog
WHERE event_name IN ('NewExperimentalVault', 'NewVault')
  AND (chain_id, lower(address)) IN (
    (1, '0xe15461b18ee31b7379019dc523231c57d1cbc18c'),
    (1, '0x50c1a2ea0a861a967d9d0ffe2ae4012c2e053804'),
    (10, '0x1ba4eb0f44ab82541e56669e18972b0d6037dfe0'),
    (250, '0x727fe1759430df13655ddb0731de0d0fde929b04'),
    (42161, '0x3199437193625dccd6f9c9e98bdf93582200eb1f'),
    (1, '0xaf1f5e1c19cb68b30aad73846effdf78a5863319'),
    (10, '0x79286dd38c9017e5423073bac11f53357fc5c128'),
    (8453, '0xf3885ede00171997bfadaa98e01e167b53a78ec5')
  );

CREATE TEMP TABLE target ON COMMIT DROP AS
SELECT DISTINCT chain_id, vault AS address, 'vault' AS label
FROM registry_event e
WHERE event_name = 'NewExperimentalVault'
  AND NOT EXISTS (
    SELECT 1 FROM registry_event n
    WHERE n.event_name = 'NewVault' AND n.chain_id = e.chain_id AND lower(n.vault) = lower(e.vault)
  );

-- A vault can emit StrategyMigrated for an address it does not own, so leave out
-- anything that another vault also added or that is indexed as something else.
INSERT INTO target
SELECT s.chain_id, s.address, 'strategy'
FROM thing s
JOIN target v ON v.chain_id = s.chain_id AND v.address = s.defaults->>'vault'
WHERE s.label = 'strategy'
  AND NOT EXISTS (
    SELECT 1 FROM thing o
    WHERE o.chain_id = s.chain_id AND o.address = s.address AND o.label <> 'strategy'
  )
  AND NOT EXISTS (
    SELECT 1 FROM evmlog e
    WHERE e.chain_id = s.chain_id
      AND e.event_name IN ('StrategyAdded', 'StrategyMigrated')
      AND s.address IN (e.args->>'strategy', e.args->>'newVersion')
      AND NOT EXISTS (SELECT 1 FROM target t WHERE t.chain_id = e.chain_id AND t.address = e.address)
  );

-- Trade handlers are shared. Take only those that no remaining strategy uses.
INSERT INTO target
SELECT h.chain_id, h.address, 'tradeHandler'
FROM thing h
JOIN snapshot s ON s.chain_id = h.chain_id AND lower(s.snapshot->>'tradeFactory') = lower(h.address)
LEFT JOIN target t ON t.chain_id = s.chain_id AND t.address = s.address
WHERE h.label = 'tradeHandler'
GROUP BY h.chain_id, h.address
HAVING bool_and(t.address IS NOT NULL);

SELECT t.chain_id, t.label, t.address, s.snapshot->>'name' AS name, s.hook->'tvl'->>'close' AS tvl
FROM target t
LEFT JOIN snapshot s USING (chain_id, address)
ORDER BY t.label DESC, t.chain_id, t.address;

SELECT label, chain_id, count(*) FROM target GROUP BY 1, 2 ORDER BY 1 DESC, 2;

-- REST cache keys have no TTL and refresh jobs only rewrite vaults that still exist.
\pset tuples_only on
\pset format unaligned
\o remove-unendorsed-v2-vaults.redis-keys.txt
SELECT format(k, chain_id, lower(address))
FROM target, unnest(ARRAY[
  'rest:snapshot:%s:%s',
  'rest:vault_reports:%s:%s',
  'rest:vault_reports:latest:%s:%s',
  'rest:timeseries:pps:%s:%s',
  'rest:timeseries:latest:pps:%s:%s',
  'rest:timeseries:apy-bwd-delta-pps:%s:%s',
  'rest:timeseries:latest:apy-bwd-delta-pps:%s:%s',
  'rest:timeseries:apr-oracle:%s:%s',
  'rest:timeseries:latest:apr-oracle:%s:%s',
  'rest:timeseries:tvl-c:%s:%s',
  'rest:timeseries:latest:tvl-c:%s:%s'
]) AS k
WHERE label = 'vault';
\o
\pset tuples_only off
\pset format aligned

SELECT count(*) = :expected AS as_expected FROM target WHERE label = 'vault' \gset

\if :apply
  \if :as_expected
    DELETE FROM output o USING target t WHERE o.chain_id = t.chain_id AND o.address = t.address;
    DELETE FROM evmlog e USING target t WHERE e.chain_id = t.chain_id AND e.address = t.address;
    DELETE FROM evmlog_strides e USING target t WHERE e.chain_id = t.chain_id AND e.address = t.address;
    DELETE FROM snapshot s USING target t WHERE s.chain_id = t.chain_id AND s.address = t.address;
    DELETE FROM thing h USING target t WHERE h.chain_id = t.chain_id AND h.address = t.address AND h.label = t.label;
    COMMIT;
  \else
    ROLLBACK;
    \warn 'Aborted: the number of vaults changed. Review the list, then pass -v expected=<count>.'
  \endif
\else
  ROLLBACK;
\endif
