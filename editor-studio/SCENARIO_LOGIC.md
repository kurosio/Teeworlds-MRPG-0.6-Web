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
- `mob_attack` — readable spatial hazards; choose a supported shape/anchor and give players a preparation window. Directional shapes default to `direction: "target"` (mob anchors face participants; player anchors face the tagged mob) and automatically pin the tagged mobs in place during the component. This freeze disables movement only; mobs remain damageable. Use a fixed `angle` only when explicitly intended. For circles, enable `freeze` only when requested. Never set `invulnerable` by default. Prefer finite `strikes` (1–3) and at least 0.5 seconds between repeats; `strikes: 0` is an intentional sustained loop, not a default.
- `actor_create` / `actor_action` — characters that guide, reveal information, escort, argue, patrol or fight; avoid decorative actors without a purpose. Cast a distinct `bots_info` identity per named NPC and give speakers/guides a movement beat (patrol, follow, `move_to`, teleport): one idle bot on one point playing every role is the weakest staging. Multi-step quests relay between different NPCs at different points (giver → witness/guide → turn-in) instead of returning every step to the same standing bot.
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

Cutscene rule: a cutscene does not block weapon shots by itself, only `fire_disabled` does. Start it
with `character_restrictions` (`movement_disabled: true`, `fire_disabled: true`), keep
`fire_disabled: true` through every shot, and clear all flags (`fire_disabled: false`) at the
end of the cutscene and on every exit branch.

Dodge phase rule: when a boss enters a dodge phase, disable damage on that mob for the whole
phase with `mob_control` (`invulnerable: true`). Players dodge telegraphed `mob_attack` areas
with `prepare` (freeze-type boundary laser plus jittering projectiles inside the exact damage
area, urgent shotgun-type outline before impact; stand outside the shape or in the safe center
of a `ring`); let those strikes be the only player damage and restore
`mob_control` (`invulnerable: false`) at the end and on every exit branch. Objective boundary
lasers use the same freeze type, not the solid-door type.

Damage formulas: `mob_attack.damage` accepts an integer or an expression evaluated separately
for each hit participant. Besides variables (`${name}`), `@tag`, `hp(@tag)` and built-ins
(`players`, `alive`, `avg_level`, `max_level`, `step_time`), it reads `target_hp`,
`target_max_hp` and `target_hp_pct`; `pct(percent, base)` computes an integer percentage
(`"pct(25, target_max_hp)"`, `"pct(10, ${power})"`). Keep formula-scaled outlines and marker
counts bounded: circles use 8–12 laser segments and all projectile area markers of one attack
share a single pool of at most 10 Snap IDs.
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
| `camera` | Путь по ключам `{pos, t, ease}`, слежение за `follow_tag` со смещением и возврат за `restore_seconds`. |
| `sound` | Эффект из `sound.manifest` в момент `at`. Режим `player` слышат участники, `global` привязан к позиции. |
| `cinematic` | `on: true` добавляет ограничения управления и урона, `on: false` снимает один уровень. |
| `emote` | Sets an emote and optionally sends an emoticon for participants with a character. |
| `follow_camera` | Locks participant cameras to a position while its execution-time counter is positive; resets the view when the component ends. A zero duration does not lock the camera. |
| `teleport` | Waits until all participants have characters, then teleports them to the position. |
| `character_restrictions` | Sets `movement_disabled`, `incoming_damage_disabled`, `outgoing_damage_disabled`, and `fire_disabled` independently for each participant with a character. `fire_disabled` blocks firing from every weapon (hammer, gun, shotgun, grenade, laser, ninja) and must stay true for the whole cutscene. Clear the flags in a later step to restore movement, weapon fire and damage. Legacy `moving_disable` and its `state` field are still accepted. |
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
| `spawn_mobs` | Призывает мобов с тегом и сразу завершает действие; поддерживает `on_spawn` (щит и поведение с первого тика) и индивидуальные `mobs[].position` / `mobs[].offset`. |
| `mob_condition` | Ждёт одного из условий группы по тегу: `all_dead`, `any_alive`, `not_spawned`, `spawned` (все мобы группы действительно появились в мире), `hp_below_percent`, `hp_above_percent` (0–100) или `count_alive_below` (группа спавнилась и живых мобов меньше N). |
| `mob_distance` | Маршрутизирует сценарий по ближайшей паре «живой моб с исходным тегом — живая цель»: `ranges[]` задаёт 1–8 возрастающих радиусов и целевой шаг для каждого диапазона. Можно измерять до участников или другой группы мобов. |
| `choice` | Просит участников выбрать один из 2–4 вариантов в чате (название варианта или его номер): сохраняет значение в переменную варианта и переходит к его шагу. Поле `options[].when` проверяется один раз при каждом входе в выбор. Например, `"when": "players >= 2"` открывает вариант для группы. Недоступные ответы нельзя выбрать по имени или номеру. Нумерация сохраняется. Оставьте хотя бы один вариант без условия или с пустой строкой. |
| `rank_ending` | Один раз читает переменную (`score_variable`) и переходит к последнему в списке рангу, порог которого достигнут; индекс ранга сохраняется в `result_variable`. Чтобы выбрать наибольший достигнутый порог, располагайте ранги по возрастанию `min_score`. При одинаковых порогах выбирается последний. |
| `mob_control` | Добавляет поведение, меняет неуязвимость, задаёт здоровье в процентах (`hp_percent` 0–100; `0` убивает обычной смертью) или удаляет группу с тегом. |
| `mob_attack` | Показывает предупреждение об опасной области и наносит удар по участникам внутри неё. Поддерживает круг, прямоугольник, линию и конус, привязку к мобу или точке, несколько областей, повторные и непрерывные удары. `target_range` ограничивает дальность поиска цели (0 — без ограничения) и не меняет радиус поражения. |
| `actor_create` | Creates the actor of a tag: a database bot (`bot_id` gives the name, skin and equipment) at `position` that only the participants see. It cannot be damaged, hooked or pushed and stays until `actor_remove` or the end of the scenario. Its role (`behavior`) lasts until another role replaces it: `idle` stands, `patrol` walks `points` (`wait` seconds each, `loop` around or back and forth), `follow` keeps `distance` from the group (default: the participant in the middle of the group), the nearest player or an actor (`target`, `target_tag`) and appears next to it beyond `catch_up`. `fight` on top of any role attacks this scenario's mobs (`fight_tag`, or all) within `radius` with the given `power`, then returns to the role. An optional `dialog` answers a hammer hit like an NPC dialogue; the role waits while a participant reads it. Creating the same tag again replaces the actor. |
| `actor_action` | One action of the actor of a tag. `move_to` walks (or runs) along the path finder to a point, the group, the nearest player or an actor (`target`, `distance`) and waits for the arrival unless `wait` is false; after `timeout` seconds (a number or expression) the actor is placed at the target or stops in place with `on_move_timeout: "stop"`; the role only pauses meanwhile. `wait_move` waits for a background walk. `teleport`, `look_at`, `say`, `emote`, `emoticon` act at once; `talk` posts `lines` of several actors to chat every `interval` seconds with the speakers facing each other; `dialog` opens a window for every participant and waits until all have read it; `hammer_dialog` replaces the dialogue triggered by a hammer hit (an empty list clears it); `behavior` replaces the role (with `fight`). Set `camera_smooth: false` for an immediate camera transition. A missing actor is logged and skipped. |
| `actor_remove` | Removes the actor of a tag without a death, kill message or respawn. |
| `activate_point` | Requires one or all participants at a point for `duration` seconds. Leaving interrupts the capture and resets its timer. |
| `choice` | Asks participants to type an option number or label in chat (2–4 options). Stores the picked `value` into `variable` and jumps to that option's `step_id`. An option with `when` is unavailable unless the expression holds; at least one option must be unconditional. |
| `mob_distance` | Routes by the closest distance between the tagged mobs and their target (participants by default, or another `target_tag`). `ranges` must strictly increase; routes exist for no-target and out-of-range states, plus the shared timeout outcome. |
| `world_objective` | World goal: `escort` a moving cargo point to `destination`, `defend` a circle against mobs of `tag`, or `boss` — damage the `tag` group to `hp_target` percent (0 = defeat it). |
| `rank_ending` | Reads `score_variable` once on entry and jumps to the `step_id` of the highest `ranks` entry whose `min_score` is met; optionally stores the winning rank index into `result_variable`. |
| `mob_attack` | Tagged mobs telegraph an area and strike participants inside it. Shapes: `circle`, `ring` (`inner_radius`..`radius`, center safe), `cone`, `rect`, `line`. Effects: `hammer`, `explosion`, `blast` (detonations around the perimeter). Anchors: `mob`, `player`, `position`, `random`. A mob-anchored round only happens when a participant is within reach (`trigger_range`, default the shape itself) — no empty strikes into thin air; skipped rounds do not count toward `strikes`. Directional shapes (and `freeze: true`) pin the mobs only while telegraphing and striking; between rounds they fight normally. `prepare` seconds of warning; a freeze-type outline plus jittering projectile markers fill the exact damage area and switch to an urgent shotgun-type outline shortly before impact, then `strikes` rounds every `interval` seconds. |
| `actor_create` | Creates or replaces a scripted actor (`bot_id`) at `position` under `tag`: optional hammer `dialog`, a lasting role (`behavior`: idle/patrol/follow, or `fight` for a standing fighter), optional fight-on-top (`fight`, `fight_tag`, `radius`, `power`), optional `follow_camera`. |
| `actor_action` | One command for an actor by `tag`: `move_to` (target point/group/player/actor, `wait` or background, `on_move_timeout`), `wait_move`, `teleport`, `look_at`, `say`, `talk` (lines every `interval` seconds), `emote`, `emoticon`, `dialog`, `hammer_dialog`, or `behavior` to replace the role. |
| `actor_remove` | Removes the actor of `tag` without death or rewards. |

For `mob_condition`, health thresholds use the lowest integer health percentage among living tagged mobs. Before a group spawns its health is 100; after all mobs die it is 0, unless a spawn is pending. The upper threshold also requires that the group has spawned.

### Асинхронный спавн: почему `on_spawn` предпочтительнее отдельного `mob_control`

`spawn_mobs` завершается мгновенно, а персонаж бота создаётся только на следующем тике сервера. До этого моб находится в очереди спавна (`TagPending(tag) > 0`), но уже считается живым в `@tag` и `any_alive`.

Поэтому отдельный `mob_control` с `invulnerable` или `behavior`, поставленный в том же шаге, что и `spawn_mobs`, может примениться раньше появления персонажа — компонент перебирает только мобов, у которых уже есть персонаж, и щит или поведение уходят в пустоту (так босс оставался без щита на старте фазы).

| Момент | `@tag` | `any_alive` | `all_dead` | `spawned` |
| --- | --- | --- | --- | --- |
| Группа ещё не спавнилась | 0 | ложь | ложь | ложь |
| Мобы ждут спавна | их число | истина | ложь | ложь |
| Все мобы на земле | их число | истина | ложь | истина |
| Группа перебита | 0 | ложь | истина | истина |

- **`on_spawn` в `spawn_mobs`** (предпочтительный способ): поля `invulnerable` (`true`/`false`) и `behavior` (строка через запятую или массив строк) записываются в данные бота до создания персонажа и действуют с первого тика жизни моба, не затрагивая другие группы и шаблон бота в БД.
- **`mob_condition` со `spawned: true`**: гейт «все мобы группы действительно появились в мире» (тег спавнился и `TagPending(tag) == 0`). После гибели группы условие остаётся истинным — оно отвечает на вопрос «появились ли», а не «живы ли». Если спавн не создал ни одного моба (неверный `bot_id`, нет свободного слота), `spawned` не откроется — задайте шагу `timeout` и `timeout_step_id`.
- **`mobs[].position` и `mobs[].offset`**: координаты отдельного моба (`{"x": ..., "y": ...}`). `position` перекрывает точку шага `position`; `offset` смещает точку шага, если `position` не задана. `radius` и `wanderradius` считаются от итоговой точки каждого моба.

```json
{
  "steps": [
    {
      "id": "ambush",
      "components": [
        {
          "type": "spawn_mobs",
          "tag": "guards",
          "keep": "scenario",
          "position": { "x": 2400, "y": 900 },
          "on_spawn": { "invulnerable": true, "behavior": ["sleepy"] },
          "mobs": [
            { "bot_id": 51, "count": 1, "position": { "x": 1200, "y": 300 } },
            { "bot_id": 52, "count": "1 + players", "offset": { "x": 250, "y": -100 } }
          ]
        },
        { "type": "mob_condition", "tag": "guards", "spawned": true, "pass_step_id": "opening" }
      ]
    },
    {
      "id": "opening",
      "components": [
        { "type": "mob_control", "tag": "guards", "invulnerable": false },
        { "type": "mob_condition", "tag": "guards", "all_dead": true, "pass_step_id": "clear" }
      ]
    }
  ]
}
```

### Фазы босса: `hp_percent` против переспавна

Раньше для смены фазы с конкретным уровнем здоровья приходилось удалять босса (`despawn`) и спавнить нового — это сбрасывало персонажа, эффекты, аггро и могло расходиться с `GetMaxHealth()`.

В `mob_control` теперь доступно опциональное поле **`hp_percent`** (целое `0..100` или выражение, например `"${wound}"` или `"100 - players"`; литерал вне `0..100` отклоняется при проверке и загрузке blueprint):

- **Индивидуальный масштаб:** здоровье каждого живого моба с тегом выставляется в указанный процент от его **собственного** `GetMaxHealth()`. В смешанной группе (босс 10000 HP и волк 500 HP) оба получают ровно 50 % своего максимума.
- **`hp_percent: 0` убивает моба обычной смертью** (через `Die`): срабатывают триггеры `CharacterDeath`, счётчики убийств и условие `all_dead`.
- **Без переспавна:** остаются тот же персонаж, эффекты, цель игроков и максимум HP. Транслируемое здоровье и `hp_below_percent` / `TagHealth` остаются согласованными.
- **Порядок применения:** как и другие поля `mob_control`, `hp_percent` работает только по живым мобам с персонажем (в шаге спавна используйте гейт `mob_condition { "spawned": true }`). `invulnerable` и `behavior` применяются в том же проходе раньше, чем `hp_percent`.

```json
{
  "steps": [
    {
      "id": "arena",
      "components": [
        { "type": "mob_condition", "tag": "boss", "hp_below_percent": 50, "pass_step_id": "phase2" }
      ]
    },
    {
      "id": "phase2",
      "components": [
        { "type": "message", "text": "Босс впадает в ярость!" },
        { "type": "mob_control", "tag": "boss", "hp_percent": 50, "behavior": ["poisonous"] },
        { "type": "mob_condition", "tag": "boss", "all_dead": true, "pass_step_id": "victory" }
      ]
    }
  ]
}
```

#### Несколько атак одного тега в одном шаге (`pin_conflict`, предупреждение)

На сервере (S2) заморозка и щит мобов ведутся через счётчик владельцев (`PinMob`/`UnpinMob`): исходное состояние запоминается на переходе `0→1` и возвращается на `1→0`, поэтому два и более `mob_attack` с **одинаковым `tag` в одном шаге** допустимы — мобы отпускаются после последней атаки. Редактор и валидатор выдают неблокирующее предупреждение (`warning`) `pin_conflict`: проверьте, что рисунок телеграмм читается, или при желании разнесите атаки по отдельным шагам.

### Adaptive attacks by distance

`mob_distance` is a routing gate, not an attack. Put it in its own step before the attack steps:

- `tag` identifies the source mob group. `target_mode: "participants"` (default) measures to live participants; `target_mode: "mob_tag"` measures to a different live `target_tag`.
- The server measures the minimum 2D distance across all live source/target pairs. A single nearby source/target pair is enough to select the near branch.
- `ranges` is an ordered list of 1–8 entries: `{label, radius, step_id}`. Radii are inclusive maximum bounds and must strictly increase. For radii 150, 320, 520: distance 0–150 selects the close branch; greater than 150 and up to 320 selects medium; greater than 320 and up to 520 selects long.
- `no_target_step_id` handles a missing live source or target. `out_of_range_step_id` handles a live target beyond the last radius. When those links are empty, the normal `fail_step_id` / `timeout` rules apply; with no failure route or timeout, the gate keeps watching.
- Every `ranges[].step_id` and optional route must point to a step in the same event block. The graph editor displays each array link as its own connector.
- Keep `mob_attack` components in the destination steps. Do not put an attack beside `mob_distance` in an `all_of` step, because all components start together and the attack would begin before routing completes.
- `mob_attack.target_range` caps the range used to acquire a live target for directional shapes. Zero means unlimited. It is separate from the attack hit radius/reach: a cone may have a long hit radius but only acquire a target within a shorter target range.

Example chain: spawn `boss` → `mob_distance` routes to `close_attack`, `mid_attack`, or `far_attack` → each destination step defines its own cone/line/circle pattern → each attack step returns to the distance gate for dynamic re-evaluation.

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

## Group policy (`group_policy`)

Dungeon and world blueprints may carry one root object next to `steps` (set it in the
editor's **Group policy** panel; it is stored as a fraction, the panel works in percent):

```json
{"group_policy": {"resolve_after": 60, "min_participants": 2, "min_ratio": 0.5},
 "steps": [ ... ]}
```

Until `resolve_after` seconds from the start, an `entire_group` check needs **every**
participant. Afterwards it needs `max(min_participants, ceil(roster × min_ratio))` living
participants who pass — but never more than the current roster. A scenario written for
3 players (`min_participants: 3`) started by 2 therefore requires both of them instead of
an unreachable 3, and a 4-player roster at 50% requires 2 living passers, so one survivor
cannot finish a whole-group gate alone. Participants who left the scenario (disconnect,
world change, lost last life) leave the roster and stop counting. `min_ratio` above 1 up
to 100 is read as a percent (`50` = `0.5`) for hand-written blueprints. Without a
`group_policy`, `entire_group` always means everyone.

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
| `moving_disable` | `character_restrictions` | `state` becomes `movement_disabled` |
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

## Editor examples

Open an example JSON file from the scenario editor. The coordinates are illustrative world-pixel positions, not guaranteed placements for your map. Before using an example in a live world, verify its positions with the map tools and confirm every bot, item, and quest ID against your own database. The library is designed as a set of mechanic studies: each file demonstrates a different player verb, control-flow pattern, host event, or combination of supported components. Several examples include loops and alternate routes intentionally; they are not meant to be copied as fixed quest scripts.

| Example | What it demonstrates |
| --- | --- |
| [Waystation: the Keeper](scenarios/example_01_waystation.json) | Branching NPC introduction, clue or direct password route, bounded retry loop, and alternate completion. |
| [Two Routes to the Vault](scenarios/example_02_two_routes.json) | any_of race between pressure plate and chat code; alarm state changes the route and target challenge. |
| [Bridge Escort](scenarios/example_03_bridge_escort.json) | Actor staging, background movement, patrol/follow roles, camera-led dialogue, escort pressure, and retreat outcome. |
| [Signal Tower](scenarios/example_04_signal_tower.json) | Item recovery, group capture, respawn rules, tagged combat phases, event counters, and trigger-driven retreat. |
| [Campfire Dispute](scenarios/example_05_campfire_dispute.json) | Multi-actor dialogue, emotes, chat choices, four variable-driven outcomes, distinct rewards, and background movement. |
| [Windpass Ambush](scenarios/example_06_pass_ambush_cutscene.json) | Camera cutscene, player restrictions, companion AI roles, tagged boss combat, reinforcement trigger, and retreat. |
| [Mercenary Squad](scenarios/example_07_mercenary_squad.json) | Four actor roles, shared lives/checkpoint, wave/capture/survival objectives, regrouping, boss behavior, and wipe trigger. |
| [Prism Titan](scenarios/example_08_boss_prism_titan_phases.json) | Crystal counter-objective, overload retry loop, HP expressions, shield control, add waves, damage telemetry, and failure thresholds. |
| [Swamp Witch](scenarios/example_09_boss_witch_random_spells.json) | Random spell loop, capped fury, expression-scaled hazards, timed recovery, reflections, and global BossDeath trigger. |
| [Lighthouse Until Dawn](scenarios/example_10_lighthouse_waves.json) | Modulo-selected elimination/survival waves, expression scaling, early start, shared lives, and final boss. |
| [Even or Odd](scenarios/example_11_odd_even_logic.json) | Random values, chat choice, modulo checks, score/streak/record, bounded retries, and probabilistic bonus. |
| [Echo Arena](scenarios/example_12_echo_arena_triggers.json) | Trigger events and filters, event_value damage/loot counters, trigger-driven enrage, and boss-death victory. |
| [Quest Bot: The Letter](scenarios/example_13_quest_bot_events.json) | Isolated quest event runs, hint/retry loop, item/state checks, next-quest grant, camera, and refusal path. |
| [Aether Crystal](scenarios/example_14_item_aether_events.json) | Independent item lifecycle blocks, random-use branch, resource outcomes, camera/restriction sequence, and hidden riddle. |
| [Village Night Watch](scenarios/example_15_village_night_watch.json) | Parallel pickups and lantern skill challenge change night state; peaceful mobs, sleep control, difficulty scaling, and barn defense. |
| [Choice and Rank](scenarios/example_16_choice_rank.json) | Consequential chat choice writes score; rank_ending selects distinct outcomes with timeout fallback. |
| [Attack Pattern Lab](scenarios/example_17_mob_attack_basics.json) | Player-selected circle/cone/rectangle/random patterns, three-run menu loop, varied anchors, and warning windows. |
| [Adaptive Boss Attack Patterns](scenarios/example_18_mob_attack_boss_combo.json) | Random attack state machine, HP-triggered shield/add phase, enrage patterns, and death/knockout triggers. |
| [Temple Switchboard](scenarios/example_19_temple_switchboard.json) | Three-way decision; archive puzzle or keeper interaction opens the same vault, with route state and a separate leave ending. |
| [Reactor Defense](scenarios/example_20_reactor_defense.json) | World defend objective, tagged raiders, death/damage triggers, group rules, telemetry, and stable/breach outcomes. |
| [Convoy: Choose the Road](scenarios/example_21_convoy_escort.json) | Bridge or forest route, distinct mob attack and escort geometry, shared delivery and loss outcomes. |
| [Shadow Infiltration](scenarios/example_22_shadow_infiltration.json) | Camera cutscene, character restrictions, stealth/loud choice, guard combat, alarm state, and detection failure. |
| [Training Arena](scenarios/example_23_endless_training_arena.json) | Bounded wave loop, formula-scaled mobs and attacks, counter exit, cleanup, and final boss. |
| [Last Stand Checkpoint](scenarios/example_24_last_stand_checkpoint.json) | Shared lives/spawn, death/respawn telemetry, immediate breach trigger, and clean versus costly victory. |
| [Relic Item Events](scenarios/example_25_relic_item_event_blocks.json) | Five isolated item lifecycle events; use runs a random charge roll into three resource outcomes. |
| [Archivist Contract Events](scenarios/example_26_quest_contract_cutscenes.json) | Separate receive/complete/end quest-bot runs, actor dialog, camera staging, and event-scope isolation. |
| [Colossus Counterplay](scenarios/example_27_colossus_counterplay.json) | Boss phases, shield control, add waves, area attacks, HP gates, damage/death triggers, and trigger-driven victory. |
| [Expedition Renown](scenarios/example_28_expedition_ranked_choice.json) | Story choice changes score; rank_ending selects one of three distinct endings. |
| [Relic Recovery](scenarios/example_29_relic_recovery.json) | Pickup trigger counter, inventory objective with item removal, expression verification, gate, and failure route. |
| [Beacon Relay Raid](scenarios/example_30_beacon_relay_raid.json) | Choose the first beacon, solve route-specific sentinel fights, unlock the boss gate after both relays, and report route order. |
| [Adaptive Distance Boss](scenarios/example_31_mob_distance_adaptive_boss.json) | Routes a boss into close, medium and long-range attacks by live Mob Distance; handles no target/out of range and re-evaluates after each pattern. |
| [Court Verdict Cutscene](scenarios/example_32_court_verdict_cutscene.json) | Modern cutscene toolkit: cinematic levels with fire disabled, camera tracks (points and actor-following), manifest sounds, a skippable editor group, and a group-vote choice with a tie route. |
| [Dispatch Rehearsal](scenarios/example_33_dispatch_rehearsal.json) | Reuse a briefing with `call_step_id`; both routes return to their own successor and timeout has a fallback. |
| [Signal Quorum](scenarios/example_34_signal_quorum.json) | Start with a unanimous dungeon beacon objective, then allow an active-roster quorum after a grace period. |
| [Archive Projection](scenarios/example_35_archive_projection.json) | Use consecutive timed shots and a shared continuation that releases character restrictions and commits scene progress. |
| [Repair Voucher Events](scenarios/example_36_repair_voucher_events.json) | Keep item acquisition, use and loss isolated; exchange an inventory material with a timeout. |
| [Forge Pressure Trial](scenarios/example_37_forge_pressure_trial.json) | Combine a player-anchored telegraph, HP-scaled damage and a participant damage trigger. |
| [Lantern Relay](scenarios/example_38_lantern_relay.json) | Cast three distinct NPCs (patrol keeper, following scout, walking herald) who hand off a token between places; distributed talk, a route choice and ranked endings instead of one standing bot. |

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

### Звуки в таймлайне

Editor Studio читает манифест и эффекты из соседнего репозитория сервера. Для отдельной установки передайте PHP путь к существующему каталогу `server_data/sounds` в `MRPG_SOUNDS_DIR`. В контейнере этот каталог можно подключить только для чтения. В редакторе и на сервере используйте один манифест.


### Голосование и трек камеры

У `choice` есть режимы `first`, `all` и `vote`. В `vote` игрок может менять ответ до конца таймера. `timeout` задаётся целыми секундами от 5. При равном счёте `tie_break` выбирает первый вариант, случайный из лидеров или переход на `fail_step_id`. Для одного участника выбор срабатывает на первый ответ.

Отметьте группу флажком **Кат-сцена**. В JSON блока выполнения это `groups: [{"id":"intro","steps":["intro_1","intro_2"],"cutscene":true}]`. Шаги группы должны идти подряд. Голосование видно до выхода из группы. F3 подтверждает пропуск, F4 не выполняет действие. Одного голоса достаточно при одном активном участнике. В группе нужно больше половины активных участников. Все участники продолжают с первого шага после группы. Если такого шага нет, сценарий завершается. Обязательные награды и действия размещайте на общем пути после группы. Короткие переходы, реплики и вставки между фазами боя оставляйте обычными шагами.

В `camera` время ключей `t` отсчитывается от запуска компонента. `ease` задаёт движение от предыдущего ключа к текущему. При указанном `follow_tag` координаты ключей становятся смещениями от актёра. Для предпросмотра таких ключей редактор использует начальную позицию актёра на карте. Режим `legacy` удерживает камеру на первом ключе по правилам `follow_camera`.
