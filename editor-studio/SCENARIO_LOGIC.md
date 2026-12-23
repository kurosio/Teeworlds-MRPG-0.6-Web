# Scenario logic

The components in the add menu are grouped by purpose; the search looks through all groups.

## Designing a distinct player experience

Start with the experience, not a component list. Before writing JSON, define:

- **Player promise:** what the scenario lets the player do and why it matters.
- **Primary verb:** investigate, explore, escort, defend, capture, solve, choose, collect, survive, dodge, coordinate or fight.
- **Core loop:** player action → feedback/pressure → changed situation → next decision or payoff.
- **Signature mechanic:** the one moment or mechanic that makes this scenario memorable.
- **Agency and consequence:** what choice, score, route, ally state or ending actually changes.
- **Pacing and recovery:** how setup, pressure, pause, climax and failure/retry are arranged.

Choose one primary archetype and only the supporting mechanics that help it. Useful archetypes already supported by the component catalogue include social investigation, exploration, route puzzles, escort/delivery, defend/capture, precision challenges, survival, dynamic encounters, phased bosses and choice/rank endings.

The goal is not to use every archetype. A short quest-bot event may need one interaction; a long dungeon can alternate several beats. Avoid defaulting to **dialogue → three waves → boss** when another player action better serves the theme.

### Variety without invented mechanics

Compare two or three closest entries from the scenario example index and live DB examples. Compare their primary player verb and encounter structure, not only their theme or names. Reuse verified techniques, but do not copy the full sequence and merely rename IDs. When the request allows it, vary a meaningful dimension: player verb, pacing, agency, encounter shape, character role, world geometry, resolution or replayability.

Prefer the current components for their intended jobs:

- `choice` — a real 2–4 option chat choice with stored value and target step; keep an unconditional option and a timeout route.
- `rank_ending` — choose an ending from a settled score; accumulate score first and keep rank thresholds ordered.
- `world_objective` — defend, escort or boss-HP objectives; use only the fields required by the live guide.
- `mob_attack` — readable spatial hazards; choose a supported shape/anchor and give players a preparation window.
- `actor_create` / `actor_action` — characters that guide, reveal information, escort, argue, patrol or fight; avoid decorative actors without a purpose.
- `triggers`, `mob_control`, `mob_condition` — state changes and phase control when they create meaningful gameplay, not just extra logic.

For bosses, change the player's counterplay from phase to phase. A phase might require dodging an area attack, breaking a shield, holding a point or surviving reinforcements. A new message or a larger wave alone is not a new mechanic. Random branches must remain bounded, fair and completable.

For every generated scenario, run `analyze_scenario`, fix all errors, review all `design_hints`, then validate and preview. Report zero errors only when the final analyzer result actually contains zero errors. An analyzer can verify many runtime hazards; it cannot prove that the scenario is enjoyable, so keep design judgment separate from runtime verification.

## Component palette by scenario mode

Every mode offers the full catalogue. Universal and default run for one participant,
world and dungeon use a shared group. The historical group_ names also work for one
player. An extra life keeps a universal scenario paused until respawn. Without one,
death ends that run. PvP between participants applies only when there are peers.
The historical dungeon_complete is a silent finish in every mode. Mode-specific
completion hooks (including dungeon rewards) stay with the host.
In the standalone editor select the scenario type in the header; embedded editors use the
type supplied by the parent record and keep the selector disabled.

Components use the scenario participants in every mode. Per-participant conditions use
`entire_group`: `false` — one participant is enough, `true` — every participant. The dynamic
condition's participant counts are numeric comparisons; its item-count condition can also compare
the sum across the group. Actions
(`message`, `emote`, `follow_camera`, `teleport`, `character_restrictions`, `restore_resources`) apply
to all participants and have no switch; `teleport` additionally waits until everybody has a
character, so a group is not split.

Actors (`actor_create`, `actor_action`, `actor_remove`) are addressed by their `tag`, a namespace
separate from mob tags: `@tag` in formulas reads mob groups only. An action or a removal needs an
actor created in the same run. Every actor component has `follow_camera`: participant cameras
follow the actor while the component runs, and `execution_time` keeps the component (and the
camera) running for at least that many ticks.
The game server skips an actor component it cannot read (a step then silently loses it), so the
save API rejects such settings as errors.

### Writing a conversation in the editor

*Conversation in chat* in the component menu (or *Add conversation* in the *Actors* window, for the
chosen actor) adds an `actor_action` `talk` between the two actors closest to the step: those named
in it or in the steps above it, removed ones left out. The speaker lists offer the actors of the
run. Enter goes to the next line, on the last one it adds the reply of the other actor, Alt+↑/↓
moves a line; a pasted script becomes a line per row, where `tag: text` names the speaker and the
rest answer in turns; blank lines at the end are not saved. A copy of *Create actor* is a new actor
(`name_2`) two tiles to the right.

## Component catalogue

The following describes the server behaviour (source: `impl/components/`).
The common completion-time and transition fields below also apply. A component finishing does
not necessarily end its step: the step completion logic, other components and step delay apply.

| Component | Behaviour |
| --- | --- |
| `message` | Sends text to participants in chat, broadcast, or both. The broadcast lasts at least one second or the configured `execution_time`, whichever is longer. |
| `emote` | Sets an emote and optionally sends an emoticon for participants with a character. |
| `follow_camera` | Locks participant cameras to a position while its execution-time counter is positive; resets the view when the component ends. A zero duration does not lock the camera. |
| `teleport` | Waits until all participants have characters, then teleports them to the position. |
| `character_restrictions` | Sets `movement_disabled`, `incoming_damage_disabled`, and `outgoing_damage_disabled` independently for each participant with a character. Clear the flags in a later step to restore movement and damage. Legacy `moving_disable` and its `state` field are still accepted. |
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
| `random_variable` | Записывает случайное целое число в `variable`. Обе границы включены. Например, `minimum: 1` и `maximum: "6 * players"`. Формулы вычисляются при каждом входе по одному разу, затем границы упорядочиваются. Для двух чисел укажите меньшую границу первой. |
| `set_variable` | Update a counter once on entry. Choose set, add, sub, min (upper bound) or max (lower bound). |
| `branch_variable` | Compare a counter on entry and immediately follow the less, equal or greater output. |
| `branch_random` | При каждом входе вычисляет `chance_percent`, ограничивает шанс диапазоном 0–100% и один раз выбирает ветку. Например, `"10 + 5 * ${streak}"` повышает шанс с каждой победой в серии. |
| `use_chat_code` | Waits for an exact chat message from one participant or everyone with `entire_group`. `hidden` hides the objective reminder, not the chat message itself. |
| `item_condition` | Waits until the participants (one of them, or all of them with `entire_group`) have the required quantity, optionally removing that quantity from each. |
| `pick_item_task` | Creates personal drops for eligible participants and waits for the pickups (all of them with `entire_group`); unused drops are cleaned up at step end. |
| `world_objective` | [Защита точки, доставка груза и фазы босса](#world_objective) с общей полосой прогресса. |
| `shootmarkers` | Creates markers and waits until participants destroy all of them with projectiles; remaining markers are cleaned up at step end. |
| `defeat_mobs` | Spawns configured mobs. Annihilation waits until none remain, wave counts kills, and survival waits for a timer; scenario mobs are cleaned up at step end. |
| `check` | Проверяет выражение при входе или ждёт выполнения условия до таймаута. |
| `spawn_mobs` | Призывает мобов с тегом и сразу завершает действие. |
| `mob_condition` | Ждёт одного из условий группы по тегу: `all_dead`, `any_alive`, `not_spawned`, `hp_below_percent`, `hp_above_percent` (0–100) или `count_alive_below` (группа спавнилась и живых мобов меньше N). |
| `choice` | Просит участников выбрать один из 2–4 вариантов в чате (название варианта или его номер): сохраняет значение в переменную варианта и переходит к его шагу. Поле `options[].when` проверяется один раз при каждом входе в выбор. Например, `"when": "players >= 2"` открывает вариант для группы. Недоступные ответы нельзя выбрать по имени или номеру. Нумерация сохраняется. Оставьте хотя бы один вариант без условия или с пустой строкой. |
| `rank_ending` | Один раз читает переменную (`score_variable`) и переходит к последнему в списке рангу, порог которого достигнут; индекс ранга сохраняется в `result_variable`. Чтобы выбрать наибольший достигнутый порог, располагайте ранги по возрастанию `min_score`. При одинаковых порогах выбирается последний. |
| `mob_control` | Добавляет поведение, меняет неуязвимость или удаляет группу с тегом. |
| `mob_attack` | Показывает предупреждение об опасной области и наносит удар по участникам внутри неё. Поддерживает круг, прямоугольник, линию и конус, привязку к мобу или точке, несколько областей, повторные и непрерывные удары. Опционально замораживает мобов с тегом на время предупреждения. |
| `actor_create` | Creates the actor of a tag: a database bot (`bot_id` gives the name, skin and equipment) at `position` that only the participants see. It cannot be damaged, hooked or pushed and stays until `actor_remove` or the end of the scenario. Its role (`behavior`) lasts until another role replaces it: `idle` stands, `patrol` walks `points` (`wait` seconds each, `loop` around or back and forth), `follow` keeps `distance` from the group (default: the participant in the middle of the group), the nearest player or an actor (`target`, `target_tag`) and appears next to it beyond `catch_up`. `fight` on top of any role attacks this scenario's mobs (`fight_tag`, or all) within `radius` with the given `power`, then returns to the role. An optional `dialog` answers a hammer hit like an NPC dialogue; the role waits while a participant reads it. Creating the same tag again replaces the actor. |
| `actor_action` | One action of the actor of a tag. `move_to` walks (or runs) along the path finder to a point, the group, the nearest player or an actor (`target`, `distance`) and waits for the arrival unless `wait` is false; after `timeout` seconds (a number or expression) the actor is placed at the target or stops in place with `on_move_timeout: "stop"`; the role only pauses meanwhile. `wait_move` waits for a background walk. `teleport`, `look_at`, `say`, `emote`, `emoticon` act at once; `talk` posts `lines` of several actors to chat every `interval` seconds with the speakers facing each other; `dialog` opens a window for every participant and waits until all have read it; `hammer_dialog` replaces the dialogue triggered by a hammer hit (an empty list clears it); `behavior` replaces the role (with `fight`). Set `camera_smooth: false` for an immediate camera transition. A missing actor is logged and skipped. |
| `actor_remove` | Removes the actor of a tag without a death, kill message or respawn. |
| `activate_point` | Requires one or all participants at a point for `duration` seconds. Leaving interrupts the capture and resets its timer. |

For `mob_condition`, health thresholds use the lowest integer health percentage among living tagged mobs. Before a group spawns its health is 100; after all mobs die it is 0, unless a spawn is pending. The upper threshold also requires that the group has spawned.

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

## Outcome links

For item_condition, condition_movement and dynamic_condition, a matching pass_step_id or
fail_step_id jumps out of the step immediately, including sequential and all_of steps.
Already started actions are not undone. Use sequential mode for mutually exclusive effects.
A positive timeout delays the failure decision. With no timeout, no check_once and no
failure link, a false condition waits. An unlinked success continues normally.
For group item checks, Any requires one eligible owner and All requires every participant.
Removal applies only on success and only to participants with the full amount.

For chat, pickups, targets, capture and mob objectives the negative path needs a positive
timeout in seconds. Success wins on the deadline tick. Explicit outcome links take priority
over a counter comparison. An empty random branch uses the default transition.

## Variables and branches

Each event run starts with an empty set of signed 32-bit counters, shared by its participants.
Names match `[A-Za-z_][A-Za-z0-9_]{0,47}` and are case-sensitive. Numeric reads default to zero.
Use `source_variable` instead of `value` to copy or combine counters. Arithmetic saturates.
In message text, the step objective (`msg_info`), pickup announcements and capture text, `${score}` shows the current value. Unknown placeholders stay literal. The objective appears when the step starts and stays visible alongside live component progress when the component reports it.

Open **Variables and branching** on an action or objective. Set `route_variable`, then
`route_value` or `route_source` (takes priority). Try sample values without changing the saved
data. The selected `less_step_id`, `equal_step_id` or `greater_step_id` overrides the ordinary
output of that component. Leave it empty to keep the ordinary output. The first finished
component with a target wins in list order. Explicit completion ends the run before routing.
`execution_time_variable` replaces the minimum tick count at component start, clamped to at least zero.

Example: on a step named `round`, add `set_variable` with `variable=rounds`, `operation=add`,
`value=1`. Set `route_variable=rounds`, `route_value=3`, `less_step_id=round` and
`equal_step_id=::end`. The step executes exactly three times.

## Legacy names

Historical names are aliases of the current components, in the server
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

Connect outputs on the graph or select steps in the component form. Targets must belong
to the same event. Use `::end` to stop without entering the next step.

- A linked condition, objective result, random choice or dedicated variable comparison
  exits the step on the first matching update. The first match in component order wins.
  Step delay and minimum completion time apply only to ordinary transitions.
- With a failure link and a zero timeout, conditions decide immediately. Set a positive
  timeout to allow a retry. **Decide immediately** also ends an unlinked false condition
  in `dynamic_condition` and ignores the timeout.
- An ordinary transition follows the step completion logic. A counter comparison attached
  to an action reads the value at step exit. Use `branch_variable` for a decision on entry.
- Deleting a step (or a group together with its steps) resets every link from the
  surviving steps that targeted it back to the initial, empty value — the default
  transition (`Continue chain`, or `Keep waiting` for a timed failure path). The step
  header counts inbound links, the delete confirmation names them, and the component
  form offers a one-click **Reset** for any stored target. A scenario file that
  arrives with links to steps that no longer exist is healed the same way on load
  (with a warning; save to keep the fix), so a deleted step can no longer strand a
  chain on a `⚠ missing` select or block saving.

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

To replay a step, target its own ID or return from a later step. Avoid endless loops without a wait
and an exit. An empty transition assignment uses the default transition of its output; in the
editor a link to a deleted step is reset to that empty value automatically (see Transitions),
while hand-written files are still reported by the server-side validation.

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

## Динамические сценарии

Введите число или выражение в полях количества, силы и уровня мобов, задержки
компонента `wait` в секундах, таймаута и значения переменной. Под полем видна
ошибка разбора с позицией. Целое число сохраняется в JSON как число.
Примеры выражений — `1 + players`, `max_level`, `${deaths} >= 3`.

Двойной щелчок по заголовку шага открывает настройки. Рядом с задержкой в тиках
можно задать таймаут в секундах и выбрать его целевой шаг. На графе таймаут
показан отдельной линией. Нажатие на строку таймаута открывает настройки шага. Для развилки по
выражению добавьте **Check expression** из категории **Logic & conditions**.
Положительный таймаут позволяет дождаться истинного условия.

В категории **Mobs** задайте тег для **Spawn mobs** или **Defeat mobs**.
Один тег можно использовать для нескольких групп. Подсказки появляются при
вводе тега в том же блоке. **Mob condition** ждёт снижения здоровья или гибели
всей группы. **Control mobs** управляет неуязвимостью, добавляет поведения или
удаляет группу. Параметр **Keep mobs until** определяет время удаления группы.

Откройте **Triggers** над редактором, чтобы выбрать событие, фильтры и одно
действие: изменить переменную или перейти к шагу. В условии и значении
действия доступно `event_value`. Новые события поддерживают следующие значения.

| Событие | `event_value` | Фильтр |
|---|---|---|
| `CharacterSpawn` | 1 при появлении или возрождении | Участник, бот или тег |
| `PlayerLostItem` | Количество удалённых предметов | ID предмета |
| `PlayerCraftItem` | Количество изготовленных предметов без бонуса | ID предмета-результата |
| `PlayerEquipItem`, `PlayerUnequipItem` | 1 | ID предмета |
| `PlayerEnchantItem` | Новый уровень зачарования | ID предмета |
| `PlayerQuestChangeState` | 0 — не принят, 1 — принят, 2 — завершён | ID квеста |
| `PlayerProfessionLevelUp` | Новый уровень профессии | Участник |

Например, для перехода после завершения квеста выберите
`PlayerQuestChangeState`, заполните ID квеста, включите фильтр участников и
задайте условие `event_value == 2`. При нескольких блоках список целей
ограничен выбранным блоком.

Редко используемые поля находятся в **Advanced**. Секция раскрывается при
отклонении от умолчания. Действия над строкой показываются при наведении или
фокусе клавиатуры. Проверка перед сохранением помогает найти ошибочные
выражения, отсутствующие теги и ссылки. [Бой с двумя фазами](scenarios/dynamic_boss.json)
показывает щит, подкрепление и три пути к победе.

Импорт JSON переносит триггеры вместе с шагами каждого блока. Если при
добавлении шаг получает новый ID из-за совпадения, в импортированном блоке
обновляются обычные переходы, цели таймаутов и переходы из триггеров.

## Scenario guide for AI agents

The AI API publishes the same rules in machine-readable form: `GET api/ai.php?action=scenario_guide`
(MCP tool `get_scenario_guide`, resource `mrpg://scenario-guide`, prompt `design_mrpg_scenario`).
It explains the hosts (`dungeons.Scenario`, `items.ScenarioData` with `Data.use_scenario`,
`quest_bots.ScenarioData`), every component, the patterns, the pitfalls, the example files below
and the scenarios that already live in the database. `analyze_scenario` adds `design_hints` —
mistakes the validator lets through (parallel camera shots, a tagged wave that cannot finish, an
unknown mob or actor tag, a loop without a wait, a world run without completion) — and with
`source=dungeons|items|quest_bots` reviews a scenario stored in the database. Source:
`api/ai-scenario-guide.php`, checked by `tests/ai-scenario-guide.test.cjs`.

## Примеры для редактора

Откройте JSON в списке файлов редактора сценариев. Координаты рассчитаны на
условную карту. Перед запуском расставьте точки на своей карте и проверьте
шаблоны ботов и предметы в базе своего сервера: в примерах 01–04 это боты 51
и 52 и предмет 412, в остальных — боты и предметы из общей базы (`bots_info`,
`items`). Примеры 05–15 сохранены редактором: у них есть группы, описания
переменных и заметки на графе, которые объясняют приёмы. Начать с логики
проще всего с примера 11, больше всего приёмов в 08, 09 и 12. Файлы
проверяет `tests/scenario-examples.test.cjs`.

| Пример | Что можно изучить |
| --- | --- |
| [Смотритель на заставе](scenarios/example_01_waystation.json) | Одиночная сцена, неподвижный NPC, диалог по удару молотком, пароль в чате и переход по тайм-ауту. |
| [Два пути в хранилище](scenarios/example_02_two_routes.json) | Дверь, плита или код, правило `any_of`, условный маршрут и стрельба по мишеням. |
| [Сопровождение через мост](scenarios/example_03_bridge_escort.json) | Патруль, параллельные фоновые перемещения, ожидание актёров, разговор с камерой, сопровождение группы и бой с засадой. |
| [Сигнальная башня](scenarios/example_04_signal_tower.json) | Групповой сбор и захват, точка возрождения, две фазы боя, неуязвимость, счётчики потерь и переходы по событиям. |
| [Спор у костра](scenarios/example_05_campfire_dispute.json) | Два актёра смотрят друг на друга и спорят: `talk` с эмоциями, окно `dialog` с репликами актёров, рассказчика и игрока. Выбор кодом чата в шаге `any_of` с тайм-аутом шага, четыре исхода через две `branch_variable`, `hammer_dialog`, уход актёров в фоне и `wait_move`. |
| [Засада на перевале](scenarios/example_06_pass_ambush_cutscene.json) | Катсцена: заморозка, титр и камера одновременно, камера идёт за актёром (`follow_camera`), резкий переход камеры. Затем бой актёров с волками (`fight`, `fight_tag`, сила по формуле), вожак с подкреплением на 50 %, тайм-аут шага и отступление по триггеру падений. |
| [Наёмный отряд](scenarios/example_07_mercenary_squad.json) | Подземелье с четырьмя ролями актёров: следует за группой, патрулирует по кругу, следует за другим актёром, стоит. Флаги группы, жизни, точка возрождения, дверь. Волна, захват точки, выживание, огр со сменой поведения. |
| [Призматический Титан](scenarios/example_08_boss_prism_titan_phases.json) | Босс с тремя фазами по здоровью: щит через `mob_control`, кристаллы-мишени, перегрузка с возвратом в фазу и лимитом попыток. `check` с `hp(@titan)` и тайм-аутом, ярость с подкреплением, последний щит до гибели ядер. Урон по боссу считает триггер `CharacterDamage`. |
| [Болотная ведьма](scenarios/example_09_boss_witch_random_spells.json) | Цикл шагов: случайное заклинание (`random_variable` → `branch_variable`), ярость с потолком (`set_variable` min/max), формулы с `${fury}`. Маршрут по переменной у обычного `wait`, время титра из переменной (`execution_time_variable`), вторая фаза с отражениями, победа по `BossDeath` из любого шага. |
| [Маяк до рассвета](scenarios/example_10_lighthouse_waves.json) | Счётчик волн и цикл: нечётные волны на уничтожение, чётные на выживание (`${wave} % 2`), число и сила мобов растут по формулам. Передышка с `dynamic_condition`, пятая волна — Нептун, смотритель-актёр сражается рядом. |
| [Чёт или нечет](scenarios/example_11_odd_even_logic.json) | Простая логика без боя: кубик, выбор в чате, `check` с остатком от деления, счёт, серия и рекорд (`max` с `source_variable`). Бонус через `branch_random`, маршрут у `set_variable`, цикл до трёх побед или конца попыток. |
| [Арена Эха](scenarios/example_12_echo_arena_triggers.json) | Все пять событий триггеров и все фильтры: `tag`, `bot_id`, `item_id`, `participant`. Подсчёт урона через `event_value`, подбор кристаллов из дропа, фаза ярости по `when` с `once` и `goto`, `item_condition` с изъятием предметов. |
| [Квестовый бот: письмо](scenarios/example_13_quest_bot_events.json) | Три независимых запуска квестового бота: получение задания, выполнение и конец шага. Поиск письма с подсказками в цикле, `dynamic_condition` с `check_once`, `quest_action` выдаёт квест 6, камера следует за актёром от создания до удаления. |
| [Кристалл эфира](scenarios/example_14_item_aether_events.json) | Сценарий предмета: отдельные запуски при получении, использовании, надевании, снятии и потере. Случайный эффект при использовании, видение с заморозкой и камерой, загадка скрытым кодом чата. |
| [Ночной дозор](scenarios/example_15_village_night_watch.json) | Мирные мобы (`neutral`, `ambient_chat`, радиус блуждания), патруль стражника, три сбора предметов в одном шаге, мишени-фонари. Сложность ночи зависит от переменной, мобы засыпают (`sleepy`), дверь, телепорт и оборона амбара. |
| [Выбор и итог](scenarios/example_16_choice_rank.json) | Выбор в чате записывает очки, `rank_ending` направляет к концовке, тайм-аут ведёт к отдельному исходу. |
| [Атаки мобов](scenarios/example_17_mob_attack_basics.json) | Базовые формы атаки: круг, конус, прямоугольник и линия; привязка к мобу и фиксированной точке, несколько случайных областей, предупреждение перед ударом. |
| [Комбинация атак босса](scenarios/example_18_mob_attack_boss_combo.json) | Атаки босса с заморозкой на время предупреждения, одновременными и последовательными областями, повторяющимися и непрерывными ударами. |
| [Пульт храма](scenarios/example_19_temple_switchboard.json) | Выбор с записью переменной, три маршрута, NPC, плита, мишени и развилка по сохранённому значению. |
| [Оборона реактора](scenarios/example_20_reactor_defense.json) | Мировая цель `defend`, группа противников с тегом, триггеры смертей и урона, групповые флаги, победа и прорыв обороны. |
| [Сопровождение каравана](scenarios/example_21_convoy_escort.json) | Актёр-проводник, засада, предупреждаемая линейная атака, цель `escort`, тайм-аут и два исхода. |
| [Тихое проникновение](scenarios/example_22_shadow_infiltration.json) | Катсцена с камерой и ограничениями персонажа, выбор игрока, скрытый маршрут или бой со стражей, переменная тревоги. |
| [Тренировочная арена](scenarios/example_23_endless_training_arena.json) | Цикл волн с переменной, формулами силы и количества, маршрутным условием, атаками, очисткой группы и финальным боссом. |
| [Последний рубеж](scenarios/example_24_last_stand_checkpoint.json) | Общие жизни, точка возрождения, флаги группы, триггеры смерти и появления игроков, сводка результатов. |
| [Реликвия: события предмета](scenarios/example_25_relic_item_event_blocks.json) | Пять независимых блоков `on_*`, случайный заряд, ветвления и восстановление ресурсов. |
| [Контракт архивариуса](scenarios/example_26_quest_contract_cutscenes.json) | Три независимых события квестового NPC: получение, сдача и завершение; камера, диалоги и восстановление ресурсов. |
| [Колосс: контригра](scenarios/example_27_colossus_counterplay.json) | Фазы босса, накопление урона и смертей, триггер победы, щит, подкрепления и атаки разных форм. |
| [Экспедиция и репутация](scenarios/example_28_expedition_ranked_choice.json) | Последствия выбора, накопление очков, `rank_ending` и три разных финала. |
| [Возвращение реликвии](scenarios/example_29_relic_recovery.json) | Учёт подобранных предметов триггером, `item_condition` с изъятием, проверка выражения, дверь и тайм-аут. |
| [Рейд на маяки](scenarios/example_30_beacon_relay_raid.json) | Подземелье с общими жизнями и точкой возрождения, двумя точками активации, защитниками, воротами и боссом. |

### world_objective

Метка брони и полоса над ней видны участникам. Координаты задаются в единицах мира.
При выходе из шага метки исчезают. Повторный вход начинает цель заново.
Успех использует `pass_step_id`, а при его отсутствии действует обычный порядок.
Для ограничения общего времени укажите одновременно `timeout` и `fail_step_id`.

- **Защита** (`defend`). Укажите `position`, `radius`, `duration` в секундах и тег противников `tag`. Пока участник рядом, прогресс растёт. Если точка пуста, он сохраняется. Противник с указанным тегом внутри радиуса уменьшает прогресс с той же скоростью до нуля. Создайте противников заранее, иначе защита начнётся без сопротивления.
- **Доставка** (`escort`). Груз движется от `position` до `destination` за `duration` секунд сопровождения. Сердце отмечает место доставки. Выберите свободный прямой участок, груз не обходит стены. Вне радиуса груз ждёт. В обоих режимах `entire_group: true` требует присутствия всей группы.
- **Фаза босса** (`boss`). Поставьте метку в арене и укажите уникальный тег босса. Для нескольких шагов создайте босса с `keep: "scenario"`. Цель ждёт появления тега. Положительный `hp_target` срабатывает при здоровье не выше порога, для нескольких мобов учитывается минимальный процент. При нуле цель ждёт исчезновения всех живых и ожидающих появления мобов тега. Для трёх фаз последовательно задайте 70, 30 и 0, добавляя между целями действия сценария.

Пример доставки с ограничением времени

```json
{
  "type": "world_objective",
  "mode": "escort",
  "position": {"x": 320, "y": 640},
  "destination": {"x": 960, "y": 640},
  "radius": 160,
  "duration": 20,
  "timeout": 60,
  "fail_step_id": "::end"
}
```
