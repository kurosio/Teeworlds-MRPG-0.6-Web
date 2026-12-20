# Scenario logic

The components in the add menu are grouped by purpose; the search looks through all groups.

## Component palette by scenario mode

The server and the editor share one split of the components, on two axes (`scenario_kind.h`):
the **kind** (universal, dungeon, world) and the **form** (one participant or a group). A type
outside its kind or form is not created by the server — the step keeps the entry and logs it —
so the palette below is a rule, not only an authoring aid.

| mode | form | palette |
| --- | --- | --- |
| Universal | single player | universal types |
| Dungeon | group | universal types + group types + dungeon types |
| World | group | universal types + group types + world types |
| Default | any | universal types (a scenario without a dungeon or world binding) |

- **universal types** work everywhere: the actions, the conditions, the objectives (doors,
  markers, drops, mobs, capture points), and `world_complete` — the completion with the sound and the rewards.
- **group types** need several participants: `set_group_flags`, `set_group_lives`,
  `set_group_spawn`.
- **dungeon types**: `dungeon_complete` (the silent dungeon finish). Capture points are universal;
  `dungeon_activate_point` is a legacy alias for `activate_point`.
- **world types**: the legacy preset `world_group_lives`. The world mode itself is a group mode,
  so it also gets the group types.

Legacy duplicate presets (`dungeon_door_control`, `world_group_lives`, `quest_condition`) are
not offered for new components: the general behaviour appears once (`universal_door_control`,
`set_group_lives`, `universal_condition_item`). Existing components of every registered type
remain visible and editable in any mode; changing mode does not convert or remove them. The editor
warns about unknown or incompatible components and blocks saving or applying until they are replaced
or removed. JSON preview remains available for recovering the original data.
In the standalone editor select the scenario type in the header; embedded editors use the
type supplied by the parent record and keep the selector disabled.

Components use the scenario participants in every mode. Per-participant conditions use
`entire_group`: `false` — one participant is enough, `true` — every participant. The dynamic
condition's participant counts are numeric comparisons; its item-count condition can also compare
the sum across the group. Actions
(`message`, `emote`, `follow_camera`, `teleport`, `moving_disable`, `restore_resources`) apply
to all participants and have no switch; `teleport` additionally waits until everybody has a
character, so a group is not split.

## Component catalogue

The following describes the server behaviour (source: `impl/components/`, revision `9c41e3a`).
The common completion-time and transition fields below also apply. A component finishing does
not necessarily end its step: the step completion logic, other components and step delay apply.

| Component | Behaviour |
| --- | --- |
| `message` | Sends text to participants in chat, broadcast, or both. The broadcast lasts at least one second or the configured `execution_time`, whichever is longer. |
| `emote` | Sets an emote and optionally sends an emoticon for participants with a character. |
| `follow_camera` | Locks participant cameras to a position while its execution-time counter is positive; resets the view when the component ends. A zero duration does not lock the camera. |
| `teleport` | Waits until all participants have characters, then teleports them to the position. |
| `moving_disable` | Enables or disables movement on participants with a character. |
| `restore_resources` | Restores selected health, mana and ammunition for participants with a character. |
| `quest_action` | Accepts or resets a quest for each participant. Accepting an already accepted quest resets it first. |
| `door_control` | Creates or removes a scenario-owned door by key in every scenario type. Creation uses the position; an empty key does nothing. |
| `group_set_flags` | Replaces the scenario's participant-interaction flags for damage, collision, hooking and PvP. |
| `group_set_lives` | Sets, adds or subtracts scenario lives. The resulting count is clamped to zero or higher. |
| `group_set_spawn` | Sets the scenario respawn position, or resets it when `enable_spawn` is false. |
| `scenario_complete` | Completes the scenario and plays a success or failure sound; on success it also grants any configured completion rewards. |
| `dungeon_complete` | Completes the scenario without this component playing a sound or granting rewards; the surrounding mode may award its own rewards. |
| `wait` | Waits `duration` seconds from component start; zero or less finishes on the next active update. |
| `dynamic_condition` | Checks participant count, alive count, item count or quest state. It can wait, decide once, invert the result, and branch on success or timeout. |
| `condition_movement` | Waits for any participant within 128 units or, with `entire_group`, all within 256 units. It supports success and timeout branches. |
| `branch_random` | Rolls once using `chance_percent` and selects the true or false step. |
| `use_chat_code` | Waits for an exact chat message from any participant. `hidden` hides the objective reminder, not the chat message itself. |
| `item_condition` | Waits until the participants (one of them, or all of them with `entire_group`) have the required quantity, optionally removing that quantity from each. |
| `pick_item_task` | Creates personal drops for eligible participants and waits for the pickups (all of them with `entire_group`); unused drops are cleaned up at step end. |
| `shootmarkers` | Creates markers and waits until participants destroy all of them with projectiles; remaining markers are cleaned up at step end. |
| `defeat_mobs` | Spawns configured mobs. Annihilation waits until none remain, wave counts kills, and survival waits for a timer; scenario mobs are cleaned up at step end. |
| `activate_point` | Requires one or all participants at a point for `duration` seconds. Leaving interrupts the capture and resets its timer. |

## Doors

`universal_door_control` (and its `dungeon_door_control` preset) builds the door from the map, not
from the blueprint: `position` is where the wall starts and the server extends it down to the
nearest wall, exactly like the doors of houses and of the dungeon entrance. `action: create` builds
the door under `key`, `action: remove` removes it by the same key, so a later step can open the way.

A scenario door belongs to the scenario that built it. It stops **its own characters** — the
participants and the mobs the scenario spawned — and nobody else: a player running his own
single-player scenario on the same map walks through it and does not even see it, so two players
never have to wait for each other. The shape comes from the map, so two players may build a door
on the same wall; the doors share the wall and stay independent, and removing one keeps the wall
of the other.

What the door stops is worth planning for on the other side: a mob cannot leave the arena through
a closed door, so a step that waits for its death keeps working.

## Fields shared by every component

Every component reads these fields; the form exposes group selection where the server uses it:

- **Minimum completion time (ticks)** — `execution_time`: the component starts immediately and
  its active logic runs while the counter counts down. It cannot report completion until both
  its work is finished and the counter reaches zero. Zero adds no minimum. This does not delay
  actions such as teleportation; use a separate `wait` component in a sequential step for that.
- **Go to step (if needed)** — `next_step_id`: where the scenario continues after the component
  finishes; an empty value keeps the normal order.
- **Require for the whole group** — `entire_group` is the single switch every participant check
  reads: `false` needs one participant, `true` needs all of them. The item and pick-up objectives
  default to `true`, because that is what their names always meant.

## Legacy names

A component name carries its scope, so a name only says where the component lives: no prefix —
every scenario type and both forms, `group_` — a group only, `dungeon_` — a dungeon only. The names
from before that rule are aliases of the current components, in the server
(`ComponentRegistry::Aliases()`) and in the editor (`componentAliases`), so an old file keeps its
steps:

| Old name | Current component | Note |
| -------- | ----------------- | ---- |
| `universal_door_control`, `dungeon_door_control` | `door_control` | one door for every scenario type |
| `universal_condition_item` | `item_condition` | every participant unless `entire_group` is false |
| `universal_pick_item_task` | `pick_item_task` | same |
| `universal_shootmarkers` | `shootmarkers` | same |
| `world_complete` | `scenario_complete` | the completion of every scenario type |
| `set_group_flags`, `set_group_lives`, `set_group_spawn` | `group_set_flags`, `group_set_lives`, `group_set_spawn` | the prefix comes first |
| `world_group_lives` | `group_set_lives` | group state, not a world type |
| `quest_condition` | `dynamic_condition` | `condition_type: quest_state`, `step: -1`, no progress reminder |
| `dungeon_complete` | `dungeon_complete` | a preset: completes silently, no sound and no rewards |

Older names that only the editor knew are converted the same way:

| Old name | Becomes |
| -------- | ------- |
| `check_has_item` | `item_condition` |
| `accept_quest`, `reset_quest` | `quest_action` with `action` |
| `check_quest_accepted`, `check_quest_finished`, `check_quest_step_finished` | `dynamic_condition` with `quest_state` |
| `universal_teleport` | `teleport` |
| `universal_use_chat`, `dungeon_use_chat_code` | `use_chat_code` (`chat` becomes `code`) |

The editor reports how many components it converted and marks the scenario as changed, so the
author saves the file once and the blueprint stops losing those components on the server.

## Universal condition

The universal condition checks one of the following:

- the number of participants or alive players;
- the number of items;
- the state of a quest.

The comparison, the counting scope and the inversion change the meaning of the check.

## Universal objectives in group scenarios

`universal_pick_item_task` (collect the item) and `universal_shootmarkers` (destroy the
targets) used to be available only in the `universal` mode. On the server side they are not
bound to a single-player universal scenario: the components work with any scenario base, so the
add menu offers the same names in every mode.

- **Collecting items.** In a group every participant gets a personal dropped item, so the
  objective ends only when all of them are collected. A participant that already owns a
  non-stackable item is skipped; if every participant already owns it, the step completes
  at once.
- **Shooting markers.** A marker is destroyed by projectiles of the scenario participants;
  the step completes when all markers are destroyed. Markers accept the whole group, they do
  not belong to one player.
- **Step lifetime.** Markers and uncollected drops are removed when the step ends, so an
  aborted or finished objective never leaves entities for the next step.
- Old `universal` scenarios keep the previous single-player behaviour, the JSON fields did
  not change.

## Transitions

Transitions are configured in the fields "Transition on completion" and "Transition on
timeout", or on the graph.

- **Waiting.** By default the condition waits until it is met. With a timeout greater than zero
  it ends through the failure branch. Zero means an unlimited wait.
- **"Decide immediately".** One check is performed and the success or failure branch is picked
  without waiting; the timeout is ignored. Without a corresponding transition the normal order
  of steps continues (or the common `next_step_id`). Old scenarios without this option keep
  waiting as before.
- **When a transition runs.** It runs when a **step** ends, not instantly in the middle of it.
  If several components define a transition, the first one in order is chosen. To make the
  decision unambiguous, put it into a separate step. The all/any/sequential settings and the
  step delay still affect the completion.
- **Where transitions are possible.** Only inside one event; different events start separately.
  Branches that are not set continue the normal order, so place the branches and their final
  transitions explicitly to avoid jumping into a neighbouring branch by accident.

## Examples

1. **Fork by key.** Universal condition: `item_count`, item "key", `>= 1`, "Decide
   immediately". Success → open door; failure → hint and end. Both branches may lead to a
   common finale.
2. **Timed rescue.** Check `alive_players_count >= 2`, timeout 60 seconds: met → reward,
   timeout → evacuation. The condition wins if it is met in the same tick in which the timer
   expired.
3. **Different encounters.** A random branch with a 30% chance leads to an ambush, otherwise to
   a merchant; then both branches go to a common step.
4. **Branching by quest.** Check of a completed quest with an immediate choice: show a short
   message to experienced players, a tutorial to the others.

## Replaying a step

To replay a step use transitions between different steps. Avoid endless loops without a wait
and an exit. An empty or invalid transition assignment can end the scenario: check the links
on the graph and with the editor validation.

## Offline compatibility checks

With a checkout of the game server and its SQL dump, run:

```sh
cd editor-studio
npm ci
MRPG_SERVER_ROOT=/path/to/server SCENARIO_SQL_DUMP=/path/to/server/mrpg_shared.sql \
  node --test tests/scenario*.test.cjs
```

The SQL test is read-only. It loads each scenario through the editor and compares event,
step and normalized component data after export; item-name placeholders are reported
separately. It does not test the C++ loader or a live database or multiplayer session.

The checked server source (`9c41e3a`) shares shootmarker progress and updates participant
masks. Its marker tick does not validate a projectile owner before passing it to the mask
bit shift, and does not stop consuming projectiles immediately when target health reaches
zero. These server-side edge cases require a fix and game-level tests in the C++ repository.
