# Scenario logic

The components in the add menu are grouped by purpose; the search looks through all groups.

## One catalogue for every mode

The game server registers each scenario component once and allows it in any kind of scenario,
so the add menu offers the whole catalogue in **Default**, **Dungeon**, **Universal** and
**World** alike. `universal_pick_item_task` may be placed in a dungeon, `dungeon_complete` in a
world scenario, `set_group_lives` in a universal one — the server reads the same component and
the same JSON fields. The mode only names the scenario, picks the file the editor edits and
tells the server who runs it.

A component that needs a group adapts by itself: a participant check means "the one player" in a
universal scenario and "the whole group" in a dungeon or a world one.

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
