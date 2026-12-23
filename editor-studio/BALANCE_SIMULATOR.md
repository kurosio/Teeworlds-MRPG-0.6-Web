# MRPG Balance Simulator

The Balance Simulator is a deterministic, read-only calculation tool for a normalized Editor Studio snapshot. It uses shared C++ formula functions compiled into the game server and the standalone simulator. It does not connect to MariaDB and does not write to game data.

## Components

- Server formula source: `src/base/balance_math.h`.
- Standalone executable: `mrpg_balance_simulator`, built from `src/tools/balance_simulator.cpp`.
- Editor Studio snapshot exporter: `editor-studio/tools/balance-snapshot.mjs`.
- MCP tool: `simulate_balance`, read-only and gated by the `read` scope.
- Input contract: `mrpg.balance.snapshot.v1`.
- Output contract: `mrpg.balance.report.v1`.

The live server delegates the supported calculations to the shared formula header. Do not copy these formulas into PHP or JavaScript; change the shared C++ implementation and its tests instead.

## Build the executable

From the root of `Teeworlds-MRPG-0.6`:

```bash
cmake -S . -B build -DSERVER_COMPILE=OFF
cmake --build build --target mrpg_balance_simulator --parallel
python3 tests/balance_simulator_smoke.py build/mrpg_balance_simulator
```

With a multi-configuration generator, pass the actual executable path (it may be inside a configuration subdirectory).

The simulator reads one JSON object from stdin and writes one JSON report to stdout:

```bash
./build/mrpg_balance_simulator < balance.snapshot.json > balance.report.json
```

Input is limited to 16 MiB and 100,000 rows per resource. Invalid JSON, unsupported schema and invalid records return structured errors and a non-zero exit code.

## Formula parity

The live server and simulator use the same functions for:

- XP required for the next level, mob XP and level-based material yield;
- integer bonus application and truncation;
- mob gold and final mob drop chance;
- level- and guild-scaled quest XP/gold rewards;
- mob/bot attribute scaling, including the boss attribute downscale;
- scenario mob power and diminishing returns.

The shared helpers are covered by `BalanceMath.*` GoogleTests. The simulator smoke test checks a representative snapshot and output values. CI builds the executable, runs the smoke test, builds the test runner and runs the formula tests.

## Export a snapshot from Editor Studio

The exporter uses the live read API. Configure a read-scoped token; never commit it:

```bash
cd editor-studio
export EDITOR_STUDIO_API_URL='https://<editor-host>/api/ai.php'
export EDITOR_STUDIO_TOKEN='<read-scope-token>'
export MRPG_SERVER_COMMIT='<exact-server-commit>'
cp config/balance-profile.example.json config/balance-profile.json
npm run balance:snapshot -- --config config/balance-profile.json --snapshot-output balance.snapshot.json
```

To export and run the simulator in one command:

```bash
export MRPG_BALANCE_SIMULATOR_BIN='/absolute/path/to/mrpg_balance_simulator'
npm run balance:simulate -- --config config/balance-profile.json --output balance.report.json
```

The exporter pages through `action=list` using `limit`, `offset`, `max_bytes` and `decode=1`. It records the source commit, config revision, row counts, parser warnings and a stable content hash. If a required resource cannot be read, snapshot generation stops; it does not silently simulate incomplete data.

Required live resources are `items`, `bots_info`, `bots_mobs`, `nodes_collecting`, `quests`, `crafts` and `attributes`. Warehouses, quest bots, quest boards, dungeons, worlds and scenario files are optional and their availability is recorded in snapshot metadata.

## Profile inputs

The example profile is deliberately marked as assumed data. Replace it with actual, versioned inputs before making balance decisions.

Useful profile fields inside `config`:

- `kill_seconds_by_mob`: measured or explicitly modeled kill duration keyed by mob ID;
- `kill_seconds_evidence`: evidence label for those timings;
- `action_seconds_per_hit_by_node` and `respawn_seconds_by_node`: gathering cadence and node respawn inputs;
- `random_box_rolls_per_use`: actual rolls per item use when verified;
- `scenario_power_cases`: player attribute inputs for scenario scaling;
- `variants`: candidate field changes;
- `sensitivity_cases`: defensible alternative inputs applied to every candidate;
- `objective`: owner-approved metric targets and tolerances.

The `cohorts` array describes representative player profiles: level, bonuses, profession levels, total attributes, automatic/manual fishing mode and equipped modules. Set `assumed: false` only when the cohort is backed by an actual observed or authoritative profile. The exporter never invents player telemetry.

Leave timings unset when they are unknown. The simulator deliberately returns null for rates that cannot be computed from the available evidence.

## What the simulator currently models

- Mob XP, gold, material gain and expected item drops by cohort.
- Effective mob kills/hour, XP/hour and gold/hour only when kill time is supplied; the model applies a simplified spawn/respawn capacity cap.
- Gathering profession requirements, hits per harvest, weighted output and harvest-rate estimates when the required action and respawn timing are supplied.
- Automatic fishing with the measured runtime timing model; manual fishing remains untimed because player input is required.
- Random weighted boxes and fixed box contents, with an explicit roll-count assumption/configuration.
- Quest XP/gold scaling and item reward sources parsed from `quest_bots.TasksData.reward_items`.
- Recipe integrity: invalid outputs/ingredients and dependency cycles are errors; ingredients without a source in the snapshot are warnings because a source may exist outside the exported resources.
- Item source coverage from mobs, nodes, quests, quest-bot rewards, boxes, item scenarios, recipes and warehouses.
- Warehouse buy/sell offers, same-currency unit-price spreads and storage/product-gate warnings.
- Scenario mob power using the same server formula and the same relevant attribute groups.

The report distinguishes verified formula provenance, live records, modeled inputs, assumed cohorts and unknown values. A calculated expectation is not the same as a guaranteed player outcome.

## Comparing variants and sensitivity

A variant uses isolated field patches:

```json
{
  "name": "candidate-a",
  "patches": [
    {
      "target": "mobs",
      "id": 42,
      "set": { "power": 120 }
    }
  ]
}
```

Supported patch targets are `mobs`, `nodes`, `quests`, `recipes` and `items`. Each variant is evaluated against a copy of the exact same base snapshot.

A numeric objective score is returned only when `objective.owner_approved` is `true` and the objective contains numeric JSON-pointer metrics with targets, tolerances, weights and a direction (`target`, `minimize` or `maximize`). Without that objective, variants are measured but are not ranked as optimal.

Each `sensitivity_cases` entry contains a name and a list of the same isolated patches. Sensitivity cases perturb inputs such as kill time, respawn or measured resource yield. When every case validates and produces the approved metrics, the report includes mean, worst-case, best-case and standard-deviation scores. `stability_score` is the worst-case score. If any case fails or the objective is not owner-approved, robustness ranking is withheld.

A weighted score or stability score is a decision aid; it is not proof of enjoyment or balance.

## MCP integration

MCP exposes `simulate_balance({ snapshot })` as a read-only tool. It starts only the configured executable, passes the snapshot through stdin, and does not invoke a shell or use a PHP/JavaScript formula fallback.

When the executable is missing, MCP returns `balance_simulator_unavailable`. It does not report a simulated result.

For the AI workflow:

1. Build one immutable snapshot and retain its content/config/server-source provenance.
2. Run `simulate_balance` against that snapshot.
3. Put candidate deltas in `variants` and uncertainty ranges in `sensitivity_cases`.
4. Use only explicit owner-approved objective metrics for rankings.
5. Report formulas, live data, observed measurements, modeled inputs, assumptions and unknowns separately.
6. Re-run the selected candidate on the final snapshot, then use the existing `apply_patch`, `validate`, `preview` and Change Request approval workflow. The simulator never writes content.

## Docker deployment

Build the executable from the server commit used by the game. In the Web Editor repository, create the host directory and copy the Linux executable there:

```bash
mkdir -p ./balance-bin
cp /path/to/mrpg_balance_simulator ./balance-bin/mrpg_balance_simulator
chmod 0755 ./balance-bin/mrpg_balance_simulator
```

Set these values in the Web Editor `.env`:

```ini
BALANCE_SIMULATOR_DIR=./balance-bin
MRPG_BALANCE_SIMULATOR_BIN=/opt/mrpg/bin/mrpg_balance_simulator
```

Docker Compose mounts the host directory read-only at `/opt/mrpg/bin` in the Editor Studio container. Apply the Compose configuration:

```bash
docker compose up -d
```

For a non-Docker host, set `MRPG_BALANCE_SIMULATOR_BIN` to an absolute executable path visible to the PHP process. PHP must allow `proc_open`.

The runner limits snapshot size, report size and execution time. An empty host directory is safe: other Editor Studio features continue to work, while the simulator tool reports that the binary is unavailable.

## Known limitations

This is a deterministic content/economy model, not a full gameplay simulation. It does not simulate active combat, movement/pathfinding, collision, player-controlled skill rotations, cooldowns, damage-over-time, mitigation, party aggro, live boss phase execution, map travel, auction demand, warehouse stock depletion, full currency circulation or player session telemetry.

Mob kill time, build/profile values, mining/farming action cadence, house-specific respawn and automatic/manual fishing behavior must be observed or explicitly supplied. The simulator does not infer a player's DPS, session length or enjoyment from content records.

Do not automatically rebalance or submit changes from a partial report. Inspect the affected dependency graph, compare viable alternatives, review sensitivity and use the existing Editor Studio approval path.
