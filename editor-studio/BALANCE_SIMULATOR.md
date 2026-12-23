# Balance Simulator — Editor Studio integration

The Web Editor provides two pieces:

1. \`tools/balance-snapshot.mjs\` exports a bounded, normalized snapshot from live Editor Studio resources.
2. MCP read-only tool \`simulate_balance\` forwards a normalized snapshot to the compiled server-side \`mrpg_balance_simulator\` executable.

The runner does not implement a PHP or JavaScript fallback formula. If the binary is absent or not executable, MCP returns \`balance_simulator_unavailable\`.

## Deploy the executable

Build \`mrpg_balance_simulator\` from the exact \`Teeworlds-MRPG-0.6\` commit used by the server, copy it to a fixed executable path on the Editor Studio host, and configure:

\`\`\`ini
MRPG_BALANCE_SIMULATOR_BIN=/opt/mrpg/bin/mrpg_balance_simulator
\`\`\`

The PHP runtime must allow \`proc_open\`. The runner invokes the executable with an argument array (no shell), sends the snapshot through stdin, and applies input/output and time limits. It does not pass user-supplied executable paths or shell commands.

## Export a snapshot

From \`editor-studio/\`:

\`\`\`bash
export EDITOR_STUDIO_API_URL=https://editor.example/api/ai.php
export EDITOR_STUDIO_TOKEN='<read-scope-token>'
export MRPG_SERVER_COMMIT='<exact-server-commit>'
npm run balance:snapshot -- --config config/balance-profile.json --snapshot-output balance.snapshot.json
\`\`\`

To export and execute in one step:

\`\`\`bash
export MRPG_BALANCE_SIMULATOR_BIN=/opt/mrpg/bin/mrpg_balance_simulator
npm run balance:simulate -- --config config/balance-profile.json --output balance.report.json
\`\`\`

The exporter reads required item, bot, mob, node, quest, craft and attribute resources. Warehouses and other secondary resources are optional but their absence is reported in snapshot metadata. A required-resource failure aborts snapshot creation rather than silently simulating partial content.

## Profile inputs

Copy \`config/balance-profile.example.json\` and provide real, versioned data:

- representative player cohorts: level, bonuses, profession levels and total attributes;
- observed/modelled mob kill time with its evidence label;
- measured gathering action time and node respawn overrides where known;
- automatic/manual fishing mode and equipped modules;
- scenario power cases using the relevant player attribute groups;
- optional variants, sensitivity cases and owner-approved objective metrics.

Do not invent cohort stats or player telemetry. Profiles with \`assumed: true\` are explicitly marked as assumptions. Leave unavailable timing fields unset; the simulator returns null for the affected rate.

## Warehouse normalization

The exporter parses the server trade DSL \`[ItemID/Qty(Price[/Products])]\`, expands recognized collection groups from live item Group/Type and InitialPrice, reads the warehouse Currency and Type flags, and keeps player-buy/player-sell direction explicit. Storage offers without a resolved product requirement are warned and excluded from arbitrage comparison. Spreads are compared only within the same item and currency.

## MCP tool

\`simulate_balance({ snapshot })\` is annotated read-only and requires the \`read\` scope. The AI balance workflow must:

1. create one immutable snapshot and retain its hash/config/source provenance;
2. run the simulator against that snapshot;
3. compare candidate variants against the same baseline;
4. supply an owner-approved objective before ranking a preferred variant;
5. report modeled inputs and unknowns separately from verified runtime formulas and live records;
6. never submit writes unless the user requests changes and the existing approval path permits them.

## Accuracy boundary

Editor Studio does not contain real combat telemetry. The exporter does not infer a player's build, DPS, kill duration, economy usage or session length. Sensitivity cases must be explicitly supplied as defensible alternative inputs; they are not generated from fake telemetry. The simulator calculates verified server formulas, but full combat/TTK, pathfinding, active AI, stock/demand and map-travel simulation remain out of scope. Never call a report "perfect balance" or "optimal" without a stated objective and evidence.
