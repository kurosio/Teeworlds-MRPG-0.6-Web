# MRPG Balance Simulator

The Balance Simulator is a deterministic, read-only analysis pipeline that connects the current Editor Studio content snapshot to the same pure C++ formulas used by the game server.

It is deliberately split into two parts:

- `src/tools/balance_model.cpp` in the server repository is the executable formula authority.
- `tools/balance-simulator.mjs` in Editor Studio snapshots live data, parses the supported content formats, builds a dependency and source report, invokes the server executable, and compares variants.

It does not write to the game database, Editor Studio records, scenario files, or Change Requests.

## 1. Build the server-backed formula executable

From the server repository root:

```bash
cmake -S . -B build -DSERVER_COMPILE=OFF -DDOWNLOAD_GTEST=OFF
cmake --build build --target balance_model --parallel
```

The target is excluded from normal packages and is built explicitly. The source revision used at CMake configure time is embedded in the executable output.

To run the formula regression tests with the normal server test dependencies:

```bash
cmake -S . -B build -DSERVER_COMPILE=ON
cmake --build build --target testrunner --parallel
ctest --test-dir build --output-on-failure -R testrunner
```

The same pure helpers are used by `Balance::CalculateScenarioMobPower` and `CMobAI::OnRewardPlayer`; changes to these formulas therefore affect both live runtime and the offline model.

## 2. Run against live Editor Studio data

The token is read from the environment, never from a command-line argument:

```bash
export EDITOR_STUDIO_URL="https://studio.example/editor-studio"
export EDITOR_STUDIO_TOKEN="your-editor-studio-token"
export MRPG_BALANCE_MODEL="/path/to/server/build/balance_model"

cd editor-studio
npm run analyze:balance -- --format json --save-snapshot live-balance-snapshot.json --output balance-report.json
```

The URL must point to the Editor Studio application root containing `api/ai.php`. The client calls `action=bootstrap` once, selects the balance resources visible to the token, and reads all pages through the read-only `action=list` endpoint. If the token cannot read a resource, it is not guessed or fetched through another path.

For a text report:

```bash
node tools/balance-simulator.mjs --editor-url "$EDITOR_STUDIO_URL" --server-model "$MRPG_BALANCE_MODEL"
```

## 3. Offline replay and reproducibility

A saved snapshot can be replayed without an Editor Studio connection:

```bash
node tools/balance-simulator.mjs \
  --input live-balance-snapshot.json \
  --server-model "$MRPG_BALANCE_MODEL" \
  --format json \
  --output replayed-report.json
```

Every report includes a stable SHA-256 content snapshot hash, a separate analysis-input hash for player profiles/experience targets, the source timestamp when available, the C++ source revision embedded in the model, and the formula source locations. The same snapshot, executable revision, and profile inputs should produce the same numeric result.

## 4. Player cohorts and progression inputs

Static Editor Studio records cannot reveal an actual player's equipped build, current bonus stack, or real kill rate. Supply these as an explicit profile file rather than allowing the simulator to invent them.

Example `profiles.json`:

```json
{
  "player_profiles": [
    {
      "id": "solo-level-45",
      "level": 45,
      "experience_bonus_pct": 0,
      "gold_bonus_pct": 0,
      "mob_drop_bonus_pct": 0,
      "lucky_drop_item_pct": 0,
      "guild_drop_chance_bonus_pct": 0,
      "is_group": false,
      "player_stat_budgets": [820]
    },
    {
      "id": "party-four-level-45",
      "level": 45,
      "experience_bonus_pct": 10,
      "gold_bonus_pct": 5,
      "mob_drop_bonus_pct": 10,
      "lucky_drop_item_pct": 8,
      "guild_drop_chance_bonus_pct": 3,
      "is_group": true,
      "player_stat_budgets": [820, 760, 910, 705]
    }
  ],
  "experience_targets": [
    {
      "id": "level-45-to-50",
      "current_level": 45,
      "current_exp": 0,
      "target_level": 50,
      "mob_level": 48,
      "experience_bonus_pct": 10,
      "kills_per_hour": 85
    }
  ]
}
```

Run it with:

```bash
node tools/balance-simulator.mjs \
  --input live-balance-snapshot.json \
  --profiles profiles.json \
  --server-model "$MRPG_BALANCE_MODEL" \
  --format json
```

Rules for the inputs:

- `player_stat_budgets` contains one integer per player. Each integer is the sum of the same relevant *raw* attributes the server includes in `Balance::CalculateScenarioMobPower`; do not provide displayed/capped final stats or a total for the whole party.
- `is_group` selects the same solo/group scaling branch as the runtime.
- Bonus fields are aggregate percentage contributions already resolved for that cohort. Use zero only when no such bonuses are active.
- `kills_per_hour` is an externally supplied rate. The executable computes exact XP per kill and required kills using server formulas; hours are an estimate based on this user-provided rate, not observed telemetry.
- The model calculates a same-level, zero-bonus mob baseline when no player profile file is supplied. The report labels this assumption.

## 5. Compare balance variants

A variants file contains minimal field patches over the same base snapshot:

```json
{
  "variants": [
    {
      "name": "mob-power-conservative",
      "changes": [
        {
          "resource": "bots_mobs",
          "id": 120,
          "patch": { "Power": 180 }
        }
      ]
    },
    {
      "name": "mob-power-challenge",
      "changes": [
        {
          "resource": "bots_mobs",
          "id": 120,
          "patch": { "Power": 205 }
        }
      ]
    }
  ]
}
```

```bash
node tools/balance-simulator.mjs \
  --input live-balance-snapshot.json \
  --profiles profiles.json \
  --variants variants.json \
  --server-model "$MRPG_BALANCE_MODEL" \
  --format json
```

The report compares model outputs (XP, gold, materials, expected drop quantities, scenario mob power and progression kills/hours) as well as static graph diagnostics. Each variant is evaluated against the same starting snapshot. Patches are in-memory only; the CLI never submits them.

## 6. What is calculated

The C++ executable uses production functions and helpers:

| Domain | Runtime-backed calculation |
| --- | --- |
| Mob experience | `calculate_exp_gain(playerLevel, mobLevel)` and `CMultiplierManager::ApplyPercent` |
| Mob gold | Shared `BalanceMath::CalculateMobGoldGain` with fractional mob-level scaling and the real Gold bonus operation |
| Mob material | `calculate_loot_gain(mobLevel, 10)` with the real MobDrop bonus operation |
| Mob item drops | Five runtime drop slots; LuckyDropItem multiplier; guild chance bonus; 100% chance cap; MobDrop quantity bonus |
| Scenario mob power | The same raw-attribute blend, logarithmic diminishing returns, solo/group weights, square-root party factor and configured clamps as `Balance::CalculateScenarioMobPower` |
| Scenario mob rewards | Scaled scenario power is fed into the ordinary server mob reward path for XP, gold, materials and configured item drops; includes per-spawn-wave totals |
| Level progress | `computeExperience(level)` thresholds and `calculate_exp_gain` recalculated at each current level |

The Editor Studio analyzer also parses the current supported record formats:

- `bots_mobs.it_drop_0..4`, `it_drop_count`, `it_drop_chance`;
- `nodes_collecting.Properties` weighted entries;
- `crafts.RequiredItems` entries in `[ItemID/Value]` format;
- `warehouses.Trades` entries in `[ItemID/Value(Price[/Products])]` format;
- `items.Data.random_box`, `items.Data.box` and `items.Data.use_scenario.rewards`;
- `quest_bots.TasksData`: required/consumed items, show-only requirements, `reward_items`, and `move_to.pick_up_item|required_item`;
- scenario mob definitions in dungeon, item and quest-bot scenario JSON: literal level/power/count, spawn count, tags and per-mob drops;
- quest entry paths from NPCs and quest boards, `quests.NextQuestID`, `Money` and `Exp`.

It reports missing item references, invalid configured sources, craft dependency cycles, quest-chain cycles, and items without a source in the scanned domains.

## 7. Limits that must remain visible

The first executable version is intentionally evidence-bounded. It does **not** yet claim a complete end-to-end player simulation.

- Gear-to-attribute calculations, skill rotations, actual player DPS, mob incoming damage, healing/sustain, movement and time-to-kill need additional exact runtime adapters and representative build inputs.
- Scenario power needs the player's relevant raw-stat budgets. The model does not reconstruct these from item names or guessed attribute meanings.
- Scenario expression fields for level, power or count are not evaluated offline. They produce warnings and are omitted from executable scenario-mob reward inputs.
- Scenario-mob drops in item- or quest-bot-owned scenarios are conditional on the owner being reachable. Dungeon-owned scenario drops remain potential sources until the entry/access path is verified from live map and dungeon links.
- Gathering reports normalized expected drops and a respawn-limited upper bound. Harvesting hit counts, profession action time, travel, house-farm overrides and competition are not included without further inputs.
- Warehouse `COLLECTION(...)` groups are not expanded offline. Implicit product costs depend on `SvPercentProductsByPrice` and are marked as runtime-config-dependent.
- Quest rewards are shown as their configured base values. Runtime player-level and guild scaling needs matching config and player state.
- Map routes, spatial encounter fairness, player retention, enjoyable pacing and real failure rates require server telemetry, map analysis or playtests. Static validation cannot prove enjoyment.
- Source coverage is limited to the ACL-visible resources loaded in the snapshot. An item without a source in the report is a review candidate, not proof that no runtime source exists.

Never use API validation or a clean dependency graph as proof that the game is balanced. A balance report must distinguish verified formula output, live-record facts, externally supplied cohort measurements, assumptions and unknowns.

## 8. AI workflow

For a balance task, the AI should:

1. Fetch one fresh Editor Studio snapshot and record its hash.
2. Build cohorts from real builds/roles and explicitly label missing profile inputs.
3. Run the server executable on the baseline and any proposed variants.
4. Compare progression metrics and dependency/invariant diagnostics.
5. Reject variants that introduce missing references, craft/quest cycles or unreachable required sources.
6. Run sensitivity variants for uncertain bonuses, kill rates and party sizes; report conclusions that survive the range separately from assumption-sensitive ones.
7. Recommend the smallest coherent changes and retain the exact before/after fields and snapshot/model revisions.
8. Submit nothing unless the user explicitly requests a Change Request; the simulator itself is read-only.
