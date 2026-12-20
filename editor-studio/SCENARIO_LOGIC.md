# Scenario logic

The components in the add menu are grouped by purpose; the search looks through all groups.

## Component palette by scenario mode

The server can load every registered component in every mode, but the editor's **add menu**
shows components by their intended use. General components appear in every mode; group flags,
lives and spawn appear in **Dungeon** and **World**; the silent dungeon completion action
appears only in **Dungeon**. The general completion action is available in all modes and has
different sound and reward behaviour from the dungeon action.

The door, capture point, item objectives and condition checks work in all modes despite their
historical JSON names. Each general behaviour appears once in the palette: legacy duplicate
presets `dungeon_door_control`, `world_group_lives` and `quest_condition` are not offered for
new components. Use the door, group lives or universal condition instead. Existing components
of every registered type remain visible, editable and serializable in any mode; changing mode
does not convert or remove them. The filter is an authoring aid, not a server restriction.
In the standalone editor select the scenario type in the header; embedded editors use the
type supplied by the parent record and keep the selector disabled.

Components use the scenario participants in every mode. Depending on the component and its
fields, a check may require one participant, every participant, or a total across the group.

## Component catalogue

The following describes the server behaviour (source: `impl/components/`, revision `26a9971`).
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
| `universal_door_control` | Creates or removes a scenario-owned door by key. Creation uses the position; an empty key does nothing. |
| `dungeon_door_control` | Same door behaviour and fields as `universal_door_control`. |
| `set_group_flags` | Replaces the scenario's participant-interaction flags for damage, collision, hooking and PvP. |
| `set_group_lives` | Sets, adds or subtracts scenario lives. The resulting count is clamped to zero or higher. |
| `world_group_lives` | Same lives behaviour and fields as `set_group_lives`. |
| `set_group_spawn` | Sets the scenario respawn position, or resets it when `enable_spawn` is false. |
| `world_complete` | Completes the scenario and plays a success or failure sound; on success it also grants any configured completion rewards. |
| `dungeon_complete` | Completes the scenario without this component playing a sound or granting rewards; the surrounding mode may award its own rewards. |
| `wait` | Waits `duration` seconds from component start; zero or less finishes on the next active update. |
| `dynamic_condition` | Checks participant count, alive count, item count or quest state. It can wait, decide once, invert the result, and branch on success or timeout. |
| `quest_condition` | The quest-state variant of `dynamic_condition`; it defaults to step -1 and no progress reminder. |
| `condition_movement` | Waits for any participant within 128 units or, with `entire_group`, all within 256 units. It supports success and timeout branches. |
| `branch_random` | Rolls once using `chance_percent` and selects the true or false step. |
| `use_chat_code` | Waits for an exact chat message from any participant. `hidden` hides the objective reminder, not the chat message itself. |
| `universal_condition_item` | Waits until every participant has the required quantity, optionally removing that quantity from each. |
| `universal_pick_item_task` | Creates personal drops for eligible participants and waits for all pickups; unused drops are cleaned up at step end. |
| `universal_shootmarkers` | Creates markers and waits until participants destroy all of them with projectiles; remaining markers are cleaned up at step end. |
| `defeat_mobs` | Spawns configured mobs. Annihilation waits until none remain, wave counts kills, and survival waits for a timer; scenario mobs are cleaned up at step end. |
| `dungeon_activate_point` | Requires one or all participants at a point for `duration` seconds. Leaving interrupts the capture and resets its timer. |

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
- **Require for the whole group** — `entire_group` controls the quest-state, movement and
  activation-point checks. Other components may ignore it. In particular, `universal_condition_item`
  always requires every participant to have the items, regardless of this flag.

## Legacy names

A few JSON names are older than the components they produce. Each of them is a **preset** of the
universal component in the server and in the editor, so both always behave the same:

| Legacy name | Component behind it | Difference |
| ----------- | ------------------- | ---------- |
| `dungeon_door_control` | `universal_door_control` | none |
| `world_group_lives` | `set_group_lives` | none |
| `dungeon_complete` | `world_complete` | completes silently: no sound, no rewards |
| `quest_condition` | `dynamic_condition` | pinned to `quest_state`, silent unless asked |

Names that the server dropped entirely are converted when a file is opened:

| Old name | Becomes |
| -------- | ------- |
| `check_has_item` | `universal_condition_item` |
| `pick_item_task` | `universal_pick_item_task` |
| `shootmarkers` | `universal_shootmarkers` |
| `accept_quest`, `reset_quest` | `quest_action` with `action` |
| `check_quest_accepted`, `check_quest_finished`, `check_quest_step_finished` | `quest_condition` with `quest_state` |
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
