# MRPG Balance Simulator

The Balance Simulator is a deterministic, read-only analysis pipeline that connects one ACL-scoped Editor Studio content snapshot to the same pure C++ formulas used by the game server.

It has two parts:

- `balance_model` in the server repository is the formula authority.
- `tools/balance-simulator.mjs` snapshots Editor Studio data, parses supported content formats, builds the source/dependency graph, runs the server model and compares in-memory variants.

It never writes to the game database, Editor Studio records, scenario files or Change Requests.

## Build the server formula executable

From the server repository root:

```bash
cmake -S . -B release -DSERVER_COMPILE=ON
cmake --build release --target balance_model --parallel
```

The target is excluded from normal packages and is built explicitly. The source revision available at CMake configure time is embedded in the model output.

Run formula regression tests when GTest is installed:

```bash
cmake --build release --target testrunner --parallel
ctest --test-dir release --output-on-failure -R testrunner
```

## Run against live Editor Studio data

The token is read from the environment, never from a CLI argument:

```bash
export EDITOR_STUDIO_URL="https://studio.example/studio"
export EDITOR_STUDIO_TOKEN="your-editor-studio-token"
export MRPG_BALANCE_MODEL="/path/to/server/release/balance_model"

cd editor-studio
npm run analyze:balance -- --format json --save-snapshot live-balance-snapshot.json --output balance-report.json
```

`EDITOR_STUDIO_URL` must point to the Editor Studio application root containing `api/ai.php`. The client calls `action=bootstrap` once, selects the balance resources visible to the token and reads every page through the read-only `action=list` endpoint. ACL-hidden resources are never inferred or substituted.

## Offline replay

```bash
node tools/balance-simulator.mjs \
  --input live-balance-snapshot.json \
  --server-model "$MRPG_BALANCE_MODEL" \
  --format json \
  --output replayed-report.json
```

The report contains:
- a stable SHA-256 hash of content, resource coverage, API version and balance framework;
- a separate analysis-input hash including player profiles and experience targets;
- capture timestamp, resource truncation/coverage and the exact C++ source revision;
- machine-readable formula results, diagnostics, confidence and explicit limitations.

Same content snapshot + same profiles + same executable revision should produce the same numeric outputs.

## Player profiles and progression inputs

Static Editor Studio content cannot reveal the active character's equipped build, current buffs, guild progression or real kill rate. Supply these values explicitly:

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

Run it with `--profiles profiles.json`.

Important input semantics:
- `player_stat_budgets` contains one integer per participant: the sum of the same relevant raw attributes used by `Balance::CalculateScenarioMobPower). Do not use displayed/capped final stats or a party-wide sum.
- Bonus fields are aggregate percentage contributions already resolved for that cohort. Use zero only when no such bonuses are active.
- `kills_per_hour` is an externally supplied assumption. The model calculates exact server XP per kill and kill counts; estimated hours are not telemetry.
- Without profiles the CLI runs an explicitly labelled same-level/zero-bonus mob baseline. Scenario-mob power remains at base power if no raw stat budgets are supplied.

## Compare variants

Variant patches are applied in memory over the same base snapshot; no record is changed:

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

Pass `--variants variants.json`. Nested values use RFC 7396 merge-patch semantics. Each variant is rerun against the same profiles/model, and reports changed mob rewards, drop probability/expected quantity, scenario-mob power/rewards, progression kills/hours and dependency warnings.

## Server-backed calculations

The C++ executable calls production math/multiplier routines and shared pure functions:

| Domain | Runtime-backed calculation |
| --- | --- |
| Mob experience | `calculate_exp_gain(playerLevel, mobLevel)` and `CMultiplierManager::ApplyPercent` |
| Mob gold | Shared `BalanceMath::CalculateMobGoldGain`, including fractional mob-level scaling and the real Gold bonus operation |
| Mob material | `calculate_loot_gain(mobLevel, 10)` with the real MobDrop bonus operation |
| Mob item drops | Five runtime drop slots; LuckyDropItem multiplier; guild chance bonus; 100% chance cap; MobDrop quantity bonus |
| Scenario mob power | Same raw-attribute blend, logarithmic diminishing returns, solo/group weights, square-root party factor and configured clamps as `Balance::CalculateScenarioMobPower` |
| Scenario mob rewards | Scaled scenario power is fed into the ordinary server mob reward path for XP, gold, materials and configured item drops |
| Level progress | `computeExperience(level)` thresholds and `calculate_exp_gain` recalculated at each current level |

The Editor Studio analyzer parses:
- `bots_mobs.it_drop_0..4`, `it_drop_count`, `it_drop_chance`;
- `nodes_collecting.Properties` weighted entries;
- `crafts.RequiredItems` in server `[ItemID/Value]` format;
- `warehouses.Trades` in server `[ItemID/Value(Price[/Products])]` format;
- `items.Data.random_box`, `items.Data.box` and `items.Data.use_scenario.rewards`;
- `quest_bots.TasksData`: required/consumed items, show-only requirements, `reward_items`, `move_to.pick_up_item|required_item`;
- scenario mob definitions in dungeon, item and quest-bot scenario JSON: literal level/power/count, spawn count and per-mob drops;
- quest entry paths from NPCs and quest boards, `quests.NextQuestID`, `Money` and `Exp`.

It reports missing references, invalid configured sources, craft cycles, quest-chain cycles, inaccessible known quest entry paths and items with no reachable source through the scanned domains.

## Evidence and limits

The model is deliberately evidence-bounded. It does not claim that a static snapshot proves a complete playthrough is balanced.

- Scenario expression fields for level, power or count are not evaluated offline. They produce warnings; the simulator must not treat a fallback literal as a verified expression result.
- Scenario-mob drops in item- or quest-bot-owned scenarios are conditional on the owner being reachable. Dungeon-owned scenario drops remain potential sources until the entry/access path is verified from the live map and dungeon links.
- Player gear-to-attribute derivation, skill rotations, actual DPS/TTK, incoming damage, healing/sustain, movement and survival need additional exact runtime adapters and representative build inputs.
- Scenario power needs the player's relevant raw-stat budgets. The model does not reconstruct these from item names or guessed attribute meanings.
- Gathering throughput is a respawn-limited upper bound. Harvest hit count, action time, travel, house-farm overrides and competition are not included unless supplied.
- Warehouse `COLLECTION(...)` groups are not expanded offline. Implicit product costs depend on server configuration and are marked runtime-config-dependent.
- Quest rewards are reported as configured base values; level/guild scaling needs matching server configuration and player state.
- Map routes, spatial encounter fairness, player retention, enjoyable pacing and real failure rates require map analysis, runtime telemetry or playtests.
- Item-source coverage only includes ACL-visible records and supported source domains. An item without a known source is a review candidate, not proof that no runtime source exists.

Never use a clean dependency graph or API validation as proof of enjoyable or balanced gameplay. Keep verified formula outputs, live-record facts, measured player observations, modeled estimates, assumptions and unknowns distinct.

## AI workflow

For a balance task, the AI should:

1. Fetch one fresh Editor Studio snapshot and retain its hash.
2. Build cohorts from real builds/roles and explicitly label missing profile inputs.
3. Run the server executable on baseline content, then on conservative and ambitious in-memory variants.
4. Compare progression metrics, scenario rewards and dependency/invariant diagnostics.
5. Reject variants that introduce missing references, craft/quest cycles or unreachable required sources.
6. Run sensitivity variants for uncertain bonuses, party sizes and observed kill rates; distinguish robust results from assumption-sensitive ones.
7. Recommend the smallest coherent changes and retain exact before/after fields and snapshot/model revisions.
8. Submit nothing unless explicitly requested through the normal Editor Studio Change Request workflow. The simulator itself is read-only.
