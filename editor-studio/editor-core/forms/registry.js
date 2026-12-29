(() => {
  const registry = new Map();
  const createField = (type, label, defaultValue, { validate = null, ui = null, ...rest } = {}) => ({
    type,
    label,
    default: defaultValue,
    validate,
    ui: type === 'vec2' ? { highlightTiles: [], ...ui } : ui,
    ...rest
  });

// One-liner for DB-backed selects.
// New default UI (db_select): single searchable input with dropdown.
// Usage: createDbSelect('Квест', 0, 'quest')
const createDbSelect = (label, defaultValue, dbKey, { ui = {}, validate = null, ...rest } = {}) =>
  createField('db_select', label, defaultValue, {
    validate,
    ui: { dbKey, ...ui },
    ...rest
  });

  // Upper bound of every timeout in seconds; the save API checks the same value.
  const MAX_TIMEOUT_SECONDS = 999999;
  const timeoutUi = extra => ({ min: 0, max: MAX_TIMEOUT_SECONDS, step: 1, ...extra });

  const componentSchemas = {
    message: {
      name: 'Message',
      class: 'info',
      icon: 'fa-solid fa-comment-dots',
      desc: 'Send text to all participants in chat, broadcast, or both.',
      fields: {
        execution_time: createField('number', 'Minimum completion time (ticks)', 0, { ui: { min: 0, max: 600000 } }),
        text: createField('text', 'Text', 'New message', { textVars: true, ui: { placeholder: 'Enter the message text, e.g. Kills: ${kills}', format: 'textarea' } }),
        actor_tag: createField('text', 'Actor', '', { optional: true, ui: { tagRole: 'read', tagKind: 'actor', datalist: 'sc-actor-tags' } }),
        mode: createField('text', 'Mode', 'full', {
          ui: { type: 'select', options: [{ value: '', label: 'Silent (send nothing)' }, 'full', 'broadcast', 'chat'] }
        })
      }
    },
    wait: {
      name: 'Wait',
      class: 'info',
      icon: 'fa-solid fa-clock',
      desc: 'Wait the specified number of seconds before completing.',
      fields: {
        duration: createField('number', 'Duration (seconds)', 0, { expr: true, ui: { min: 0, max: 9999 } })
      }
    },
    random_variable: {
      name: 'Roll a number', class: 'logic', icon: 'fa-solid fa-dice',
      desc: 'Roll once per visit and store the result. Both bounds accept formulas and are inclusive.',
      fields: {
        variable: createField('text', 'Variable name', 'roll', { varName: true }),
        minimum: createField('number', 'Minimum (inclusive)', 1, {expr: true, ui:{min:-2147483648,max:2147483647,step:1}}),
        maximum: createField('number', 'Maximum (inclusive)', 6, {expr: true, ui:{min:-2147483648,max:2147483647,step:1}})
      }
    },
    set_variable: {
      name: 'Change variable', class: 'logic', icon: 'fa-solid fa-calculator',
      desc: 'Set a counter, add, subtract or limit its value once per visit. Everyone in the run shares it.',
      fields: {
        variable: createField('text', 'Variable name', 'score', { varName: true }),
        operation: createField('text', 'Operation', 'set', {ui: {type: 'select', options: [
          {value:'set', label:'= Assign'}, {value:'add', label:'+ Add'}, {value:'sub', label:'− Subtract'},
          {value:'min', label:'min · Upper limit'}, {value:'max', label:'max · Lower limit'}
        ]}}),
        value: createField('number', 'Number or expression', 0, {expr: true, ui:{min:-2147483648, max:2147483647, step:1}}),
        source_variable: createField('text', 'Use variable instead of number', '', { varName: true })
      }
    },
    branch_variable: {
      name: 'Compare variable', class: 'logic', icon: 'fa-solid fa-code-branch',
      desc: 'Compare a counter with a number or another counter on entry. Choose separate paths for less, equal and greater.',
      fields: {
        route_variable: createField('text', 'Compare variable', 'score', { varName: true }),
        route_value: createField('number', 'Threshold', 0)
      },
      linkTargets: ['less_step_id', 'equal_step_id', 'greater_step_id']
    },
    branch_random: {
      name: 'Random branch',
      class: 'logic',
      icon: 'fa-solid fa-shuffle',
      desc: 'Choose a branch once per visit. Enter a percentage or formula. The result is limited to 0–100%.',
      fields: {
        chance_percent: createField('number', 'Chance true (%)', 50, { expr: true, ui: { min: 0, max: 100 } }),
        true_step_id: createField('text', 'TRUE branch', '', { ui: { placeholder: 'Step ID on success' } }),
        false_step_id: createField('text', 'FALSE branch', '', { ui: { placeholder: 'Step ID on failure' } })
      },
      linkTargets: ['true_step_id', 'false_step_id']
    },
    use_chat_code: {
      name: 'Chat code',
      class: 'interactive',
      icon: 'fa-solid fa-key',
      desc: 'Wait for a participant to write the exact code in chat; optionally show a hint.',
      fields: {
        code: createField('text', 'Code', 'secret', { ui: { placeholder: 'Enter the code word' } }),
        entire_group: createField('boolean', 'Every participant has to write it', false),
        next_step_id: createField('text', 'Next step', ''),
        hidden: createField('boolean', 'Hide', true)
      }
    },
    restore_resources: {
      name: 'Restore resources',
      class: 'logic',
      icon: 'fa-solid fa-heart-circle-plus',
      desc: 'Restore the selected health, mana and ammo for participants with a character.',
      fields: {
        restore_hp: createField('boolean', 'Restore HP', true),
        restore_mp: createField('boolean', 'Restore MP', true),
        restore_ammo: createField('boolean', 'Restore Ammo', true)
      }
    },
    scenario_complete: {
      name: 'Finish scenario',
      class: 'interactive',
      icon: 'fa-solid fa-flag-checkered',
      desc: 'Complete the scenario; play a result sound and grant configured rewards on success.',
      fields: {
        successful: createField('boolean', 'Success', true)
      }
    },
    group_set_flags: {
      name: 'Set group flags',
      class: 'logic',
      icon: 'fa-solid fa-flag',
      desc: 'Replace the scenario interaction flags for participant damage, collision, hook and PvP.',
      fields: {
        disable_group_damage: createField('boolean', 'No friendly fire', false),
        disable_group_collision: createField('boolean', 'No collision between allies', false),
        disable_group_hooking: createField('boolean', 'No hook on allies', false),
        disable_group_pvp: createField('boolean', 'No PvP between allies', false)
      }
    },
	group_set_lives: {
      name: 'Scenario lives',
      class: 'logic',
      icon: 'fa-solid fa-earth-europe',
      desc: 'Set, add or subtract scenario lives; the result cannot be negative.',
      fields: {
        action: createField('text', 'Operation', 'set', {
          ui: {
            type: 'select',
            options: ['set', 'add', 'sub']
          }
        }),
        value: createField('number', 'Lives amount', 1, { ui: { min: 0, max: 9999 } })
      }
    },	
	group_set_spawn: {
      name: 'Scenario respawn point',
      class: 'logic',
      icon: 'fa-solid fa-flag',
      desc: 'Set the scenario respawn position or reset it to the default.',
      fields: {
        enable_spawn: createField('boolean', 'Enable respawn at the given position', true),
        position: createField('vec2', 'Position', { x: 100, y: 100 }, { ui: { min: -99999, max: 99999, step: 0.1 } })
      }
    },

    door_control: {
      name: 'Door control',
      class: 'interactive',
      icon: 'fa-solid fa-door-open',
      desc: 'Create or remove a scenario door by key; it blocks scenario participants and mobs.',
      fields: {
        action: createField('text', 'Action', 'create', {
          ui: { type: 'select', options: ['create', 'remove'] }
        }),
        position: createField('vec2', 'Position', { x: 100, y: 100 }, { 
          ui: { min: -99999, max: 99999, step: 0.1, showWhen: { path: 'action', equals: 'create' } } 
        }),
        key: createField('text', 'Key', '', { ui: { placeholder: 'Enter the door key' } })
      }
    },
    item_condition: {
      name: 'Item check',
      class: 'condition',
      icon: 'fa-solid fa-box-open',
      desc: 'Check item quantity. Route immediately on presence or absence, or wait for the item if no branch is set.',
      fields: {
        item_id: createDbSelect('Item', 0, 'item', { ui: { placeholder: '— select an item —' } }),
        required: createField('number', 'Quantity', 1, { ui: { min: 1, max: 9999 } }),
        entire_group: createField('boolean', 'Every participant has to own it', true),
        remove: createField('boolean', 'Remove after check', false),
        show_progress: createField('boolean', 'Show progress', false)
      }
    },
    quest_action: {
      name: 'Quest action',
      class: 'quest',
      icon: 'fa-solid fa-clipboard-check',
      desc: 'Accept or reset a quest for every participant; accepting an active quest resets it first.',
      fields: {
        quest_id: createDbSelect('Quest', 0, 'quest', { ui: { placeholder: '— select a quest —' } }),
        action: createField('text', 'Action', 'reset', {
          ui: { type: 'select', options: ['accept', 'reset'] }
        })
      }
    },
    pick_item_task: {
      name: 'Collect item objective',
      class: 'interactive',
      icon: 'fa-solid fa-hand',
      desc: 'Create a personal item drop for each eligible participant and wait for the pickups.',
      fields: {
        position: createField('vec2', 'Position', { x: 0, y: 0 }, { ui: { min: -99999, max: 99999, step: 0.1 } }),
        item: createField('item', 'Item', { id: 0, value: 0 }, { ui: { datasource: 'items', placeholder: '— select an item —', min: 0, max: 999999 } }),
        entire_group: createField('boolean', 'Every participant has to collect it', true),
        chat: createField('text', 'Chat', '', { textVars: true, ui: { placeholder: 'Enter chat text', format: 'textarea' } }),
        broadcast: createField('text', 'Broadcast to everyone', '', { textVars: true, ui: { placeholder: 'Enter the announcement text', format: 'textarea' } })
      }
    },
    shootmarkers: {
      name: 'Shooting markers',
      class: 'combat',
      icon: 'fa-solid fa-bullseye',
      desc: 'Create targets and wait until participants destroy every marker with projectiles.',
      fields: {
        markers: createField('list', 'Markers', [], {
          itemFields: {
            position: createField('vec2', 'Position', { x: 0, y: 0 }, { ui: { min: -99999, max: 99999, step: 0.1 } }),
            health: createField('number', 'Health', 1, { ui: { min: 1, max: 9999 } })
          },
          ui: { layout: 'row', placeholder: 'Add a marker' }
        })
      }
    },
    defeat_mobs: {
      name: 'Kill mobs',
      class: 'combat',
      icon: 'fa-solid fa-skull-crossbones',
      desc: 'Spawn mobs and wait for all to be defeated, a kill target, or a survival timer.',
      fields: {
        mode: createField('text', 'Mode', 'annihilation', {
          ui: { type: 'select', options: [
            { value: 'annihilation', label: 'Defeat all mobs' },
            { value: 'wave', label: 'Reach a kill target' },
            { value: 'survival', label: 'Survive for a set time' }
          ] }
        }),
        radius: createField('number', 'Radius', 800, { group: 'advanced', ui: { min: 0, max: 99999 }, help: 'Spawn area radius around the position' }),
        activeradius: createField('number', 'Active radius (0 — default)', 0, { group: 'advanced', ui: { min: 0, max: 999999 }, help: 'Field of view radius in which mobs become active' }),
        wanderradius: createField('number', 'Wander radius (0 — off)', 0, { group: 'advanced', ui: { min: 0, max: 999999 }, help: 'Max distance from the spawn point; mobs are teleported back when crossed' }),
        // Radiusы сцены рисуются массивом: зона спавна мобов и радиус их
        // активности, у каждой окружности свой цвет и подпись.
        position: createField('vec2', 'Position', { x: 0, y: 0 }, {
          ui: {
            // 209 — ENTITY_OFFSET + ENTITY_SPAWN_MOBS: точка спавна мобов.
            min: -99999, max: 99999, step: 0.1, safeTiles: false, highlightTiles: [209],
            linkedTiles: true, highlightLayer: 'game',
            radii: [
              { path: 'radius', label: 'Spawn radius', color: '#52df9a', dash: [6, 4] },
              { path: 'activeradius', label: 'Active radius', color: '#6f8cff', dash: [3, 3], lineWidth: 1.5 },
            ],
          }
        }),
        kill_target: createField('number', 'Kill goal (0 uses the number spawned)', 10, {
          expr: true,
          help: 'Accepts an integer or expression. The expression is evaluated once when the objective starts; for example, min(16, 10 + 2 * players).',
          ui: { min: 0, max: 9999, showWhen: { path: 'mode', equals: 'wave' } }
        }),
        duration: createField('number', 'Duration (seconds)', 60, {
          expr: true,
          help: 'Accepts an integer or expression evaluated once when the survival objective starts.',
          ui: { min: 1, max: 99999, showWhen: { path: 'mode', equals: 'survival' } }
        }),
        mobs: createField('list', 'Mobs', [{ bot_id: 0, level: 1, power: 1, count: 5, boss: false, Behavior: [], Debuffs: [], drops: [] }], {
          // Поля сами укладываются в строки: число узкое, выбор моба шире,
          // теги и дропы — на всю строку. Форма моба вдвое короче.
          ui: { layout: 'compact', addLabel: 'Add a mob' },
          itemFields: {
            bot_id: createDbSelect('Mob', 0, 'mob', { ui: { placeholder: '— select a mob —' } }),
            level: createField('number', 'Level', 1, { expr: true, ui: { min: 1, max: 999 } }),
            power: createField('number', 'Power', 1, {
              expr: true,
              help: 'After player scaling, 100 is neutral. Lower values make the fight easier and higher values make it harder.',
              ui: { min: 1, max: 99999 }
            }),
            count: createField('number', 'Quantity', 5, { expr: true, ui: { min: 1, max: 999 } }),
            boss: createField('boolean', 'Boss', false),
            Behavior: {
              label: 'Behavior',
              ui: { type: 'tags', options: ['sleepy', 'slower', 'poisonous', 'neutral', 'skills_base', 'skills_tank', 'skills_dps', 'skills_healer', 'ambient_chat'], placeholder: 'Add behaviour…' }
            },
            Debuffs: {
              label: 'Debuffs',
              // Дебаффов мало — помещаются в половину строки.
              ui: { type: 'tags', options: ['Slowdown', 'Poison', 'Fire'], placeholder: 'Add a debuff…', cellSize: 'mid' }
            },
            drops: createField('list', 'Drop slots (max 5)', [], {
              // Слот дропа — одна строка: предмет, количество, шанс.
              ui: { layout: 'row', addLabel: 'Add a slot' },
              itemDefault: { item_id: 0, count: 1, chance: 0 },
              itemFields: {
                item_id: createDbSelect('Item', 0, 'item', { ui: { placeholder: '— item —', searchServer: true, dbLimit: 1000 } }),
                count: createField('number', 'Quantity', 1, { ui: { min: 1, max: 9999 } }),
                chance: createField('number', 'Chance (%)', 0, { ui: { min: 0, max: 100, step: 0.1 } }),
              }
            })
          }
        })
      }
    },
    follow_camera: {
      name: 'Camera follow',
      class: 'camera',
      icon: 'fa-solid fa-video',
      desc: 'Lock participant cameras on a point for the configured execution time, then release them.',
      fields: {
        position: createField('vec2', 'Position', { x: 0, y: 0 }, { ui: { min: -99999, max: 99999, step: 0.1 } }),
        execution_time: createField('number', 'Minimum completion time (ticks)', 300, { ui: { min: 0, max: 600000 } }),
        smooth: createField('boolean', 'Smooth', true)
      }
    },

    dynamic_condition: {
      name: 'Condition: players / items / quest',
      class: 'condition',
      icon: 'fa-solid fa-sliders',
      desc: 'Check participant counts, item counts or quest state; wait, branch once, or time out.',
      fields: {
        condition_type: createField('text', 'Which condition', 'players_count', {
          ui: {
            type: 'select',
            options: [
              { value: 'players_count', label: 'Scenario participants' },
              { value: 'alive_players_count', label: 'Living participants' },
              { value: 'item_count', label: 'Item count' },
              { value: 'quest_state', label: 'Quest state' }
            ],
            help: 'After choosing a condition the form rebuilds and shows only the relevant fields.'
          }
        }),
        compare: createField('text', 'Comparison', '>=', {
          ui: {
            type: 'select',
            options: ['>=', '==', '!=', '>', '<', '<='],
            showWhen: { path: 'condition_type', in: ['players_count', 'alive_players_count', 'item_count'] }
          }
        }),
        value: createField('number', 'Value', 1, {
          ui: {
            min: -999999,
            max: 999999,
            showWhen: { path: 'condition_type', in: ['players_count', 'alive_players_count', 'item_count'] }
          }
        }),
        item_id: createDbSelect('Item', 0, 'item', {
          ui: {
            placeholder: '— select an item —',
            searchServer: true,
            dbLimit: 1000,
            showWhen: { path: 'condition_type', equals: 'item_count' }
          }
        }),
        item_scope: createField('text', 'How to count items', 'any_player', {
          ui: {
            type: 'select',
            options: [
              { value: 'any_player', label: 'Each participant on his own' },
              { value: 'total', label: 'Sum over all participants' }
            ],
            help: 'Who has to pass is the "whole group" switch below, not this field.',
            showWhen: { path: 'condition_type', equals: 'item_count' }
          }
        }),
        quest_id: createDbSelect('Quest', 0, 'quest', {
          ui: {
            placeholder: '— select a quest —',
            showWhen: { path: 'condition_type', equals: 'quest_state' }
          }
        }),
        quest_state: createField('text', 'Quest state', 'accepted', {
          ui: {
            type: 'select',
            options: [
              { value: 'accepted', label: 'Quest accepted' },
              { value: 'finished', label: 'Quest completed' },
              { value: 'step_finished', label: 'Quest step completed' }
            ],
            showWhen: { path: 'condition_type', equals: 'quest_state' }
          }
        }),
        step: createField('number', 'Quest step number', 0, {
          ui: { min: 0, max: 9999, showWhen: (data) => data.condition_type === 'quest_state' && data.quest_state === 'step_finished' }
        }),
        entire_group: createField('boolean', 'Require for the whole group', false, {
          ui: { showWhen: { path: 'condition_type', in: ['quest_state', 'item_count'] } }
        }),
        invert: createField('boolean', 'Invert the result', false),
        check_once: createField('boolean', 'Decide immediately', false, { ui: { help: 'Check once even without a failure link. Empty paths use the normal transition.' } }),
        timeout: createField('number', 'Timeout in seconds (0 disables timer)', 0, { ui: timeoutUi({ help: 'Ignored when Decide immediately is enabled.' }) }),
        show_progress: createField('boolean', 'Show a reminder to players', true)
      }
    },
    condition_movement: {
      name: 'Wait: reach the area',
      class: 'interactive',
      icon: 'fa-solid fa-person-running',
      desc: 'Wait for one or all participants to reach an area; optionally branch on success or timeout.',
      fields: {
        position: createField('vec2', 'Position', { x: 0, y: 0 }, { ui: { min: -99999, max: 99999, step: 0.1 } }),
        entire_group: createField('boolean', 'Whole group', false),
      }
    },
    teleport: {
      name: 'Teleport',
      class: 'interactive',
      icon: 'fa-solid fa-bolt',
      desc: 'Teleport all participants once every participant has a character.',
      fields: {
        position: createField('vec2', 'Position', { x: 1497, y: 529 }, { ui: { min: -99999, max: 99999, step: 0.1 } })
      }
    },
    character_restrictions: {
      name: 'Character restrictions',
      class: 'interactive',
      icon: 'fa-solid fa-person-walking-dashed-line-arrow-right',
      desc: 'Set movement, weapon fire and damage restrictions for participants with a character.',
      fields: {
        movement_disabled: createField('boolean', 'Movement disabled', true),
        incoming_damage_disabled: createField('boolean', 'Incoming damage disabled', false),
        outgoing_damage_disabled: createField('boolean', 'Damage from own attacks disabled', false),
        fire_disabled: createField('boolean', 'Weapon fire disabled', false)
      }
    },
    emote: {
      name: 'Emotion',
      class: 'interactive',
      icon: 'fa-solid fa-face-smile',
      desc: 'Set an emote and optionally show an emoticon for participants with a character.',
      fields: {
        execution_time: createField('number', 'Minimum completion time (ticks)', 0, { ui: { min: 0, max: 600000 } }),
        emote_type: createField('number', 'Emote type', 0, { ui: { min: 0, max: 6 } }),
        emoticon_type: createField('number', 'Icon type', -1, { ui: { min: -1, max: 999 } })
      }
    },
    activate_point: {
      name: 'Capture point',
      class: 'interactive',
      icon: 'fa-solid fa-location-dot',
      desc: 'Wait for one or all participants to hold a point; leaving interrupts the capture.',
      fields: {
        position: createField('vec2', 'Position', { x: 400, y: 3000 }, { ui: { min: -99999, max: 99999, step: 0.1 } }),
        duration: createField('number', 'Duration (seconds)', 5, { ui: { min: 0, max: 9999 } }),
        entire_group: createField('boolean', 'Whole group', false),
        action_text: createField('text', 'Action text', 'Main reactor overload', { textVars: true, ui: { placeholder: 'Action description', format: 'textarea' } })
      }
    },
  };

  // -------------------------------------------------------
  // Presets and shared fields
  // -------------------------------------------------------

  /**
   * The legacy JSON name of a component that already has one implementation. A preset copies
   * the fields of its universal component instead of repeating them, so the editor can never
   * offer a shape the server would ignore.
   *
   * @param {string} of universal component the preset is built on.
   * @param {string} name label in the add menu.
   * @param {string} desc one line for the add menu.
   * @param {object} [options.icon] icon of the preset.
   * @param {object} [options.forced] field values the preset always carries.
   * @param {object} [options.fields] complete field map, when the preset shows a subset.
   */
  const makePreset = (of, name, desc, { icon = null, forced = {}, fields = null } = {}) => {
    const base = componentSchemas[of];
    return {
      ...base,
      name,
      desc,
      ...(icon ? { icon } : {}),
      fields: fields ? { ...fields } : { ...base.fields },
      preset: { of, forced }
    };
  };

  // The dungeon finish is the completion of every mode with the sound and the rewards switched
  // off; the server reads the same `successful` field, so the preset writes it.
  componentSchemas.dungeon_complete = makePreset(
    'scenario_complete',
    'Silent completion',
    'Complete the scenario without this component playing sounds or granting rewards.',
    { forced: { successful: true } }
  );

  // role «spawn»: this component creates the group; «read»: it uses a group spawned elsewhere
  const tagField = (required = false, tagRole = 'read') => createField('text', 'Mob tag', '', {
    optional: !required, validate: required ? { required: true } : null,
    ui: { datalist: 'sc-mob-tags', placeholder: 'boss', tagRole }
  });
  const keepField = createField('text', 'Keep mobs until', 'step', {
    optional: true, ui: { type: 'select', options: [
      { value: 'step', label: 'End of step' },
      { value: 'scenario', label: 'End of scenario' }
    ] }
  });
  const spawnFields = componentSchemas.defeat_mobs.fields;
  spawnFields.tag = tagField(false, 'spawn');
  spawnFields.keep = keepField;
  const spawnMobsList = {
    ...spawnFields.mobs,
    default: [{ bot_id: 0, count: 1 }],
    itemDefault: { bot_id: 0, count: 1 },
    itemFields: { ...spawnFields.mobs.itemFields,
      count: { ...spawnFields.mobs.itemFields.count, default: 1 },
      position: createField('vec2', 'Spawn position', { x: 0, y: 0 }, {
        optional: true,
        ui: {
          min: -99999, max: 99999, step: 0.1, safeTiles: false, highlightTiles: [209],
          linkedTiles: true, highlightLayer: 'game',
          help: 'Individual mob spawn point. Overrides the step position when set.'
        }
      }),
      offset: createField('vec2', 'Offset from step point', { x: 0, y: 0 }, {
        optional: true,
        ui: {
          min: -99999, max: 99999, step: 0.1,
          help: 'Shifts the step position for this mob when no individual position is set.'
        }
      })
    }
  };

  componentSchemas.check = {
    name: 'Check expression', icon: 'fa-solid fa-code-branch', class: 'condition',
    desc: 'Choose an outcome from an expression. A positive timeout waits for the condition.',
    category: 'logic',
    fields: {
      expr: createField('text', 'Condition expression', 'players >= 1', {
        expr: 'text', ui: { spanAll: true, placeholder: '${deaths} >= 3 && players >= 2' }
      })
    }
  };
  const nearObjective = { path: 'mode', in: ['defend', 'escort'] };
  const objectivePoint = { min: -99999, max: 99999, step: 0.1 };
  const objectiveTag = tagField(true);
  objectiveTag.ui.showWhen = { path: 'mode', in: ['defend', 'boss'] };
  componentSchemas.world_objective = {
    name: 'World objective', class: 'combat', category: 'mobs', icon: 'fa-solid fa-flag-checkered',
    desc: 'Hold a point against tagged mobs, escort cargo in a straight line or reach a boss health threshold.',
    fields: {
      mode: createField('text', 'Mode', 'defend', { ui: { type: 'select', options: [
        { value: 'defend', label: 'Defend a point' },
        { value: 'escort', label: 'Escort cargo' },
        { value: 'boss', label: 'Boss phase' }
      ] } }),
      position: createField('vec2', 'Objective marker', { x: 0, y: 0 }, { ui: objectivePoint }),
      destination: createField('vec2', 'Cargo destination', { x: 320, y: 0 }, {
        ui: { ...objectivePoint, showWhen: { path: 'mode', equals: 'escort' } }
      }),
      tag: objectiveTag,
      hp_target: createField('number', 'Boss health goal (%), 0 for defeat', 0, {
        ui: { min: 0, max: 99, step: 1, showWhen: { path: 'mode', equals: 'boss' } }
      }),
      radius: createField('number', 'Participation radius', 160, { ui: { min: 1, max: 99999, step: 1, showWhen: nearObjective } }),
      duration: createField('number', 'Active time (seconds)', 30, { ui: { min: 1, max: 86400, step: 1, showWhen: nearObjective } }),
      entire_group: createField('boolean', 'Whole group', false, { ui: { showWhen: nearObjective } })
    }
  };

  componentSchemas.spawn_mobs = {
    name: 'Spawn mobs', icon: 'fa-solid fa-spaghetti-monster-flying', class: 'danger',
    desc: 'Create a tagged group and continue to the next component.',
    category: 'mobs',
    fields: {
      tag: tagField(true, 'spawn'),
      keep: keepField,
      position: spawnFields.position,
      on_spawn: createField('object', 'On spawn', {}, {
        optional: true,
        ui: {
          spanAll: true,
          help: 'Applied to each created mob before its character spawns (preferred over mob_control in the same step).'
        },
        fields: {
          invulnerable: createField('boolean', 'Invulnerable on spawn', false, { optional: true }),
          behavior: {
            ...spawnFields.mobs.itemFields.Behavior,
            optional: true,
            ui: { ...spawnFields.mobs.itemFields.Behavior.ui }
          }
        }
      }),
      mobs: spawnMobsList,
      radius: spawnFields.radius,
      activeradius: spawnFields.activeradius,
      wanderradius: spawnFields.wanderradius
    }
  };
  componentSchemas.mob_condition = {
    name: 'Mob condition', icon: 'fa-solid fa-heart-pulse', class: 'condition',
    desc: 'Wait for one condition of a tagged group: all defeated, one alive, spawn pending, appeared in the world, a health threshold or a mob count.',
    category: 'mobs',
    fields: {
      tag: tagField(true),
      _condition: createField('text', 'Condition', 'all_dead', { optional: true, ui: { type: 'select', options: [
        { value: '', label: 'Condition' },
        { value: 'all_dead', label: 'All tagged mobs are defeated' },
        { value: 'any_alive', label: 'At least one tagged mob is alive' },
        { value: 'not_spawned', label: 'The group has not spawned yet' },
        { value: 'spawned', label: 'Wait until the mobs actually appear in the world' },
        { value: 'hp_below_percent', label: 'One mob falls below a health threshold' },
        { value: 'hp_above_percent', label: 'One mob reaches a health threshold' },
        { value: 'count_alive_below', label: 'Fewer than N tagged mobs are alive' }
      ] } }),
      hp_below_percent: createField('number', 'Health below (%)', 50, {
        optional: true, ui: { min: 0, max: 100, step: 1, showWhen: { path: '_condition', equals: 'hp_below_percent' } }
      }),
      hp_above_percent: createField('number', 'Health above (%)', 50, {
        optional: true, ui: { min: 0, max: 100, step: 1, showWhen: { path: '_condition', equals: 'hp_above_percent' } }
      }),
      count_alive_below: createField('number', 'Alive mob count below', 1, {
        optional: true, ui: { min: 1, max: 2147483647, step: 1, showWhen: { path: '_condition', equals: 'count_alive_below' } }
      }),
      all_dead: { default: true, optional: true, showWhen: false },
      any_alive: { default: true, optional: true, showWhen: false },
      not_spawned: { default: true, optional: true, showWhen: false },
      spawned: { default: true, optional: true, showWhen: false }
    }
  };
  componentSchemas.mob_distance = {
    name: 'Mob distance', icon: 'fa-solid fa-ruler-combined', class: 'condition',
    desc: 'Route to a different step when the closest live tagged mob enters a configured distance band from a target.',
    category: 'mobs',
    fields: {
      tag: tagField(true),
      target_mode: createField('text', 'Measure distance to', 'participants', { ui: {
        type: 'select', options: [
          { value: 'participants', label: 'Nearest living participant' },
          { value: 'mob_tag', label: 'Nearest living mob group' }
        ]
      } }),
      target_tag: createField('text', 'Target mob tag', '', { optional: true, ui: {
        datalist: 'sc-mob-tags', placeholder: 'target_group', tagRole: 'read',
        showWhen: { path: 'target_mode', equals: 'mob_tag' }
      } }),
      ranges: createField('list', 'Distance branches (closest pair)', [
        { label: 'Near range', radius: 160, step_id: '' },
        { label: 'Mid range', radius: 320, step_id: '' },
        { label: 'Far range', radius: 520, step_id: '' }
      ], {
        optional: false,
        itemFields: {
          label: createField('text', 'Branch label', '', { optional: true }),
          radius: createField('number', 'Maximum distance (units)', 160, {
            ui: { min: 1, max: 99999, step: 1 }
          }),
          step_id: createField('text', 'Go to step', '', { validate: { required: true } })
        }
      })
    }
  };
  componentSchemas.camera = {
    name: 'Camera track', class: 'info', icon: 'fa-solid fa-video',
    desc: 'Move the participant camera between map points, optionally following a tagged actor.',
    fields: {
      mode: createField('text', 'Camera mode', 'track', { ui: { type: 'select', options: ['track', 'legacy'] } }),
      keys: createField('list', 'Camera keys', [{ pos: { x: 0, y: 0 }, t: 0, ease: 'linear' }], {
        optional: true,
        itemFields: {
          pos: createField('vec2', 'Point or offset relative to the actor', { x: 0, y: 0 }, { ui: { step: 0.01 } }),
          t: createField('number', 'Time from track start, s', 0, { ui: { min: 0, max: 86400, step: 0.01 } }),
          ease: createField('text', 'Interpolation to key', 'linear', {
            ui: { type: 'select', options: ['linear', 'ease_in', 'ease_out', 'ease_in_out'] }
          })
        }
      }),
      follow_tag: createField('text', 'Follow actor', '', { optional: true, ui: { datalist: 'sc-actor-tags', tagRole: 'read', tagKind: 'actor' } }),
      restore_seconds: createField('number', 'Return to player, s', 0.5, { ui: { min: 0, max: 86400, step: 0.01 } })
    }
  };

  componentSchemas.choice = {
    name: 'Choice', icon: 'fa-solid fa-arrow-right-from-bracket', class: 'logic',
    desc: 'Ask the participants to pick one of 2–4 options in chat: store the choice into a variable and jump to the picked option\'s step.',
    category: 'logic',
    fields: {
      options: createField('list', 'Options', [
        { label: 'Option 1', variable: 'choice_1', value: 1, step_id: '' },
        { label: 'Option 2', variable: 'choice_1', value: 2, step_id: '' }
      ], {
        optional: false,
        itemFields: {
          label: createField('text', 'Label (typed in chat)', '', { validate: { required: true } }),
          when: createField('text', 'Show if (blank for always)', '', {
            expr: 'text', optional: true, allowEmpty: true, ui: { placeholder: 'players >= 2' }
          }),
          variable: createField('text', 'Variable', '', { validate: { required: true } }),
          value: createField('number', 'Value', 1),
          step_id: createField('text', 'Step ID', '', { validate: { required: true } })
        }
      }),
      mode: createField('text', 'Choice mode', '', { optional: true, ui: { type: 'select', options: [
        { value: '', label: 'As in the saved scenario' },
        { value: 'first', label: 'First answer' },
        { value: 'all', label: 'All participants' },
        { value: 'vote', label: 'Voting' }
      ] } }),
      tie_break: createField('text', 'On tie', 'first', { optional: true, ui: {
        type: 'select', options: ['first', 'random', 'fail_step'], showWhen: { path: 'mode', equals: 'vote' }
      } }),
      entire_group: createField('boolean', 'Every participant has to pick', false, { optional: true, ui: {
        showWhen: data => !data.mode
      } }),
      hidden: createField('boolean', 'Hide options in the broadcast', false, { optional: true })
    }
  };
  componentSchemas.rank_ending = {
    name: 'Ranked ending', icon: 'fa-solid fa-trophy', class: 'logic',
    desc: 'End the scenario by score: read a variable once and jump to the ending step of the highest rank its value meets.',
    category: 'logic',
    fields: {
      score_variable: createField('text', 'Score variable', 'score'),
      ranks: createField('list', 'Ranks', [
        { min_score: 0, step_id: '', label: 'Rank 1' }
      ], {
        optional: false,
        itemFields: {
          min_score: createField('number', 'Minimum score', 0),
          step_id: createField('text', 'Ending step ID', '', { validate: { required: true } }),
          label: createField('text', 'Rank label', '')
        }
      }),
      result_variable: createField('text', 'Result variable (rank index)', '', { optional: true }),
      default_step_id: createField('text', 'Step when no rank matches', '', { optional: true })
    }
  };
  const mobFields = componentSchemas.mob_condition.fields;
  const mobConditionKeys = mobFields._condition.ui.options.map(option => option.value).filter(Boolean);
  const mobThreshold = key => mobFields[key]?.type === 'number' ? mobFields[key].ui : null;
  const activeMobConditions = data => mobConditionKeys.filter(key =>
    mobThreshold(key) ? data[key] !== undefined : data[key] === true);

  componentSchemas.mob_control = {
    name: 'Control mobs', icon: 'fa-solid fa-shield-halved', class: 'danger',
    desc: 'Change behaviours, shield or health percent of living tagged mobs, or remove the group.',
    category: 'mobs',
    fields: {
      tag: tagField(true),
      despawn: createField('boolean', 'Remove tagged mobs', false, { optional: true }),
      invulnerable: createField('text', 'Invulnerability', '', { optional: true, ui: {
        type: 'select', showWhen: data => !data.despawn, options: [
          { value: '', label: 'Leave as is' }, { value: 'true', label: 'Enable shield' }, { value: 'false', label: 'Remove shield' }
        ]
      } }),
      behavior: { ...spawnFields.mobs.itemFields.Behavior, optional: true, ui: {
        ...spawnFields.mobs.itemFields.Behavior.ui, showWhen: data => !data.despawn
      } },
      hp_percent: createField('number', 'Health (%)', '', {
        expr: true,
        allowEmpty: true,
        optional: true,
        ui: {
          min: 0, max: 100, step: 1,
          showWhen: data => !data.despawn,
          help: 'Mob health in percent: boss phase without respawning.'
        }
      })
    }
  };

  // Tagged mobs strike a warning area, then damage the participants inside it (server attacks.h).
  // The shape is a circle, a rotated rectangle, a line or a cone; each living tagged mob casts
  // at its own position, the participants cast at their own, or the area is fixed on the map.
  const attackShapeField = createField('text', 'Shape', 'circle', { ui: { type: 'select', options: [
    { value: 'circle', label: 'Circle' },
    { value: 'ring', label: 'Ring' },
    { value: 'rect', label: 'Rectangle' },
    { value: 'line', label: 'Straight line' },
    { value: 'cone', label: 'Cone' }
  ] } });
  const attackShapeIs = (...shapes) => ({ path: 'shape', in: shapes });
  const attackIsDirectional = data => ['rect', 'line', 'cone'].includes(data?.shape);
  const attackFreezeField = createField('boolean', 'Freeze the mobs during attack', false, { ui: {
    group: 'advanced',
    showWhen: data => !attackIsDirectional(data),
    help: 'Directional shapes automatically hold tagged mobs in place for the active component. Other shapes can opt in. This only disables movement; incoming damage remains enabled.'
  } });
  const attackAnchorField = createField('text', 'Centered on', 'mob', { ui: { type: 'select', options: [
    { value: 'mob', label: 'Each tagged mob' },
    { value: 'player', label: 'Each participant' },
    { value: 'position', label: 'A fixed point' },
    { value: 'random', label: 'Random points' }
  ] } });
  const attackAreaPoint = { min: -99999, max: 99999, step: 0.1 };
  componentSchemas.mob_attack = {
    name: 'Mob attack', icon: 'fa-solid fa-burst', class: 'danger',
    desc: 'Tagged mobs warn a danger area, then strike it: damage only the participants inside. Circle, ring, rectangle, line or cone.',
    category: 'mobs',
    fields: {
      tag: tagField(true),
      shape: attackShapeField,
      anchor: attackAnchorField,
      position: createField('vec2', 'Point', { x: 0, y: 0 }, { ui: {
        ...attackAreaPoint, showWhen: { path: 'anchor', in: ['position', 'random'] },
        // the danger area is previewed with circles: the radius for a circle or cone, and
        // the rectangle / line dimensions as scale circles (a zero radius draws nothing)
        radii: [
          { path: 'radius', label: 'Attack radius', color: '#ff5d5d', dash: [8, 5] },
          { path: 'width', label: 'Width', color: '#ffd45d', dash: [4, 4] },
          { path: 'height', label: 'Height', color: '#6f8cff', dash: [4, 4] },
          { path: 'length', label: 'Length', color: '#52df9a', dash: [6, 4] }
        ]
      } }),
      count: createField('number', 'Number of areas', 1, { ui: {
        min: 1, max: 32, step: 1, group: 'advanced', showWhen: { path: 'anchor', equals: 'random' },
        help: 'How many random strike areas are generated around the point.'
      } }),
      offset: createField('vec2', 'Offset', { x: 0, y: 0 }, { ui: {
        ...attackAreaPoint, showWhen: { path: 'anchor', in: ['mob', 'player', 'random'] },
        help: 'Shifts every strike center of this attack.'
      } }),
      radius: createField('number', 'Radius', 100, { ui: {
        min: 1, max: 99999, step: 1, group: 'advanced', showWhen: attackShapeIs('circle', 'ring', 'cone'),
        help: 'Circle or ring outer radius; the cone range.'
      } }),
      inner_radius: createField('number', 'Inner radius (ring)', 0, { expr: true, optional: true, ui: {
        min: 0, max: 99999, step: 1, group: 'advanced', showWhen: attackShapeIs('ring'),
        help: 'The ring hits only between the inner and outer radius; 0 uses half of Radius, so the center stays safe.'
      } }),
      width: createField('number', 'Width', 0, { ui: {
        min: 0, max: 99999, step: 1, group: 'advanced', showWhen: attackShapeIs('rect', 'line'),
        help: 'Rectangle width; for a line, its thickness.'
      } }),
      height: createField('number', 'Height', 0, { ui: {
        min: 0, max: 99999, step: 1, group: 'advanced', showWhen: { path: 'shape', equals: 'rect' }
      } }),
      length: createField('number', 'Length', 0, { ui: {
        min: 0, max: 99999, step: 1, group: 'advanced', showWhen: { path: 'shape', equals: 'line' }
      } }),
      direction: createField('text', 'Attack direction', 'target', { ui: {
        type: 'select', group: 'advanced', showWhen: attackShapeIs('rect', 'line', 'cone'),
        options: [
          { value: 'angle', label: 'Angle' },
          { value: 'target', label: 'Towards target' }
        ],
        help: 'Towards target is the default: mob anchors face the nearest participant, player anchors face the nearest tagged mob. Use Angle only when explicitly required.'
      } }),
      angle: createField('number', 'Angle (degrees)', 0, { ui: {
        min: -360, max: 360, step: 1, group: 'advanced',
        showWhen: data => attackIsDirectional(data) && (data.direction ?? 'target') === 'angle',
        help: 'Rectangle and line rotation; cone direction. 0 — to the right.'
      } }),
      target_range: createField('number', 'Maximum target acquisition range', 0, { expr: true, ui: {
        min: 0, max: 99999, step: 1, group: 'advanced',
        showWhen: data => attackIsDirectional(data) && (data.direction ?? 'target') === 'target',
        help: '0 means unlimited. Supports expressions such as 200 + 50 * players. A directional attack skips an area when no living target is inside this range.'
      } }),
      spread: createField('number', 'Cone spread (degrees)', 90, { ui: {
        min: 1, max: 360, step: 1, group: 'advanced', showWhen: { path: 'shape', equals: 'cone' }
      } }),
      trigger_range: createField('number', 'Trigger range', 0, { expr: true, optional: true, ui: {
        min: 0, max: 99999, step: 1, group: 'advanced',
        help: 'Only attack when a participant is within this range (0 — inside the shape itself). Prevents empty strikes into thin air; for position/random anchors 0 means always strike.'
      } }),
      prepare: createField('number', 'Warning time (seconds)', 2, { ui: {
        min: 0, max: 60, step: 0.1, group: 'advanced',
        help: 'How long the danger area is shown before the strike. 0 — strike immediately.'
      } }),
      damage: createField('number', 'Damage', 10, { expr: true, damageExpr: true, ui: {
        min: 0, max: 99999, step: 1, group: 'advanced'
      } }),
      effect: createField('text', 'Effect', 'explosion', { ui: { type: 'select', options: [
        { value: 'explosion', label: 'Explosion' },
        { value: 'hammer', label: 'Hammer hit' },
        { value: 'blast', label: 'Detonations around the perimeter' }
      ] } }),
      strikes: createField('number', 'Number of strikes', 1, { ui: {
        min: 0, max: 9999, step: 1, group: 'advanced',
        help: 'How many times the area is struck. 0 — sustained repeat until the component stops; use only when explicitly intended.'
      } }),
      interval: createField('number', 'Interval between strikes (seconds)', 1, { ui: {
        min: 0.5, max: 600, step: 0.1, group: 'advanced',
        help: 'Seconds between repeated rounds and sequential areas. Repeats have a minimum 0.5 second cooldown.'
      } }),
      simultaneous: createField('boolean', 'Strike all areas at once', true, { ui: {
        group: 'advanced',
        help: 'On: every area strikes together. Off: areas strike one after another, each interval apart.'
      } }),
      freeze: attackFreezeField,
      invulnerable: createField('text', 'Mob invulnerability', '', { optional: true, ui: {
        type: 'select', options: [
          { value: '', label: 'Leave as is' },
          { value: 'true', label: 'Enable shield' },
          { value: 'false', label: 'Remove shield' }
        ]
      } })
    }
  };

  // Actors: scripted database bots that only the participants see (server actors.h).
  // Their tags are a namespace of their own — `@tag` in formulas reads mob groups only.
  const actorTagField = (tagRole = 'read') => createField('text', 'Actor tag', '', {
    validate: { required: true },
    ui: { datalist: 'sc-actor-tags', placeholder: 'guide', tagRole, tagKind: 'actor' }
  });
  const actorPosition = (label = 'Position', extra = {}) =>
    createField('vec2', label, { x: 0, y: 0 }, { ui: { min: -99999, max: 99999, step: 0.1, ...extra } });
  const actorCameraField = createField('boolean', 'Camera follows the actor', false, {
    ui: { help: 'While the component runs, participant cameras follow the actor. «Minimum completion time» keeps the camera a little longer.' }
  });
  const actorCameraSmooth = createField('boolean', 'Smooth actor camera', true, {
    optional: true, ui: { showWhen: data => data.follow_camera === true }
  });
  const ACTOR_EMOTICONS = [
    'Oop', 'Exclamation', 'Hearts', 'Drop', 'Dot dot', 'Music', 'Sorry', 'Ghost',
    'Sushi', 'Splattee', 'Deviltee', 'Zomg', 'Zzz', 'Wtf', 'Eyes', 'Question'
  ].map((label, value) => ({ value, label }));
  // «Who speaks» lists the actors of the run (the form passes them in). The component's own
  // actor comes first: an empty tag means it, and stays empty until another one is chosen.
  const escapeOption = text => String(text).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
  const actorSpeakerOptions = (data, { value, renderOptions } = {}) => {
    const own = String(data?.tag ?? '').trim();
    const current = String(value ?? '');
    const tags = [...new Set([own, ...(renderOptions?.actorTags || [])].filter(Boolean))];
    const options = tags.map(tag => ({ value: tag === own && !current ? '' : tag, label: escapeOption(tag) }));
    if (!own) options.unshift({ value: '', label: '—' });
    if (current && !tags.includes(current)) options.push({ value: current, label: `${escapeOption(current)} ⚠` });
    return options;
  };
  const actorSpeakerField = (label, ui = {}) => createField('text', label, '', {
    optional: true, ui: { type: 'select', cellSize: 'mid', options: actorSpeakerOptions, ...ui }
  });

  // [{ speaker, tag, text }]: one dialogue window, page by page (F4 turns the page in the game)
  const actorDialogField = (label, extra = {}) => createField('list', label, [], {
    ui: { addLabel: 'Add a line', spanAll: true, layout: 'row', ...extra },
    itemDefault: { speaker: 'actor', text: '' },
    itemFields: {
      speaker: createField('text', 'Who speaks', 'actor', { ui: { type: 'select', cellSize: 'mid', options: [
        { value: 'actor', label: 'Actor' }, { value: 'player', label: 'Player' }, { value: 'author', label: 'Narrator' }
      ] } }),
      // only an actor line names which actor speaks it
      tag: actorSpeakerField('Which actor', {
        showWhen: (data, { path }) => (data?.dialog?.[Number(path.split('.')[1])]?.speaker ?? 'actor') === 'actor'
      }),
      text: createField('text', 'Line', '', { textVars: true, ui: { format: 'textarea', placeholder: 'Hello, <player>! Kills: ${kills}' } })
    }
  });

  // `target`: point | group (the participant in the middle of the group) | player (the nearest
  // participant) | actor (`target_tag`)
  const ACTOR_TARGET_ACTIONS = ['move_to', 'teleport', 'look_at'];
  // the role (JSON `behavior`) stays until another role replaces it; a scripted walk only pauses it
  const ACTOR_ROLES = [
    { value: 'idle', label: 'Stand' },
    { value: 'patrol', label: 'Patrol points' },
    { value: 'follow', label: 'Follow' }
  ];
  const actorTarget = data => data?.target ?? 'point';
  // `active` tells whether the role block applies: always on actor_create, for `behavior` on actor_action
  const actorBehaviorIs = (active, ...modes) => data => active(data) && modes.includes(data?.behavior ?? 'idle');
  const actorFights = active => data => active(data) && data?.fight === true;
  // the target block: the actions that point somewhere, and the follow role
  const actorTargetFields = (onTarget, onFollow) => ({
    target: createField('text', 'Target', 'point', { ui: {
      type: 'select', showWhen: data => onTarget(data) || onFollow(data),
      // a follower follows somebody: the server reads a point as the group
      options: data => [
        ...(onFollow(data) ? [] : [{ value: 'point', label: 'A point' }]),
        { value: 'group', label: 'The group' },
        { value: 'player', label: 'The nearest player' },
        { value: 'actor', label: 'Another actor' }
      ],
      help: 'The group: the participant in the middle of the group (alone, the player). The nearest player: whoever is closest to the actor.'
    } }),
    position: actorPosition('Point', { showWhen: data => onTarget(data) && actorTarget(data) === 'point' }),
    target_tag: createField('text', 'Target actor', '', { optional: true, ui: {
      datalist: 'sc-actor-tags', placeholder: 'smith',
      showWhen: data => (onTarget(data) || onFollow(data)) && actorTarget(data) === 'actor'
    } }),
    distance: createField('number', 'Keep a distance of', 64, { ui: {
      min: 24, max: 2000, step: 1,
      showWhen: data => onFollow(data) || (onTarget(data) && data?.action !== 'look_at' && actorTarget(data) !== 'point'),
      help: 'How close the actor comes to the group, the player or the actor (24–2000).'
    } }),
    catch_up: createField('number', 'Catch up beyond', 1200, { ui: {
      min: 0, max: 10000, step: 1, showWhen: onFollow,
      help: 'A follower left this far behind (the group was teleported, the way is blocked) appears next to its target. 0 — never; less than the distance + 200 counts as that.'
    } })
  });
  const actorBehaviorFields = active => ({
    behavior: createField('text', 'Role', 'idle', { ui: {
      type: 'select', options: ACTOR_ROLES, showWhen: active,
      help: 'What the actor does on its own until another role replaces it. A walk action pauses the role and gives it back; so does a player reading the hammer dialogue.'
    } }),
    points: createField('list', 'Patrol points', [], { ui: {
      addLabel: 'Add a point', spanAll: true, showWhen: actorBehaviorIs(active, 'patrol')
    }, itemDefault: { position: { x: 0, y: 0 }, wait: 0 }, itemFields: {
      position: actorPosition('Point', { spanAll: false }),
      wait: createField('number', 'Wait (seconds)', 0, { ui: { min: 0, max: 3600, step: 1, cellSize: 'narrow' } })
    } }),
    loop: createField('boolean', 'Go around (off: back and forth)', true, { ui: { showWhen: actorBehaviorIs(active, 'patrol') } }),
    fight: createField('boolean', 'Fight the scenario mobs', false, { ui: {
      showWhen: active,
      help: 'On top of the role: the actor attacks the mobs of this scenario nearby, then goes back to its role — a guard to its post, a patrol on its way, an escort to the group.'
    } }),
    fight_tag: createField('text', 'Mob tag to fight', '', { optional: true, ui: {
      datalist: 'sc-mob-tags', placeholder: 'every scenario mob', showWhen: actorFights(active),
      help: 'Only the mobs this scenario spawned. Empty — all of them.'
    } }),
    radius: createField('number', 'Notice enemies within', 400, { ui: {
      min: 64, max: 3000, step: 1, showWhen: actorFights(active)
    } }),
    power: createField('number', 'Power', 1, { expr: true, ui: {
      min: 1, max: 99999, showWhen: actorFights(active),
      help: 'Damage strength, scaled to the participants like the power of the scenario mobs.'
    } })
  });

  const ACTOR_ACTIONS = [
    { value: 'move_to', label: 'Walk' },
    { value: 'wait_move', label: 'Wait for a background walk' },
    { value: 'teleport', label: 'Appear' },
    { value: 'look_at', label: 'Look at' },
    { value: 'say', label: 'Say in chat' },
    { value: 'talk', label: 'Talk in chat' },
    { value: 'emote', label: 'Change the eyes' },
    { value: 'emoticon', label: 'Show an emoticon' },
    { value: 'dialog', label: 'Show a dialogue window' },
    { value: 'hammer_dialog', label: 'Change hammer dialogue' },
    { value: 'behavior', label: 'Change the role' }
  ];
  const actionIs = (...actions) => data => actions.includes(data?.action ?? 'move_to');
  const actionTargets = actionIs(...ACTOR_TARGET_ACTIONS);
  const actionBehavior = actionIs('behavior');
  const createBehavior = () => true;
  const actionBehaviorFields = actorBehaviorFields(actionBehavior);
  const createBehaviorFields = actorBehaviorFields(createBehavior);
  const pickFields = (fields, ...keys) => Object.fromEntries(keys.map(key => [key, fields[key]]));
  // the layout: role and the fight switch side by side, the role's own settings, then the fight settings
  const ROLE_HEAD = ['behavior', 'fight'];
  const ROLE_BODY = ['points', 'loop'];
  const FIGHT_BODY = ['fight_tag', 'radius', 'power'];
  componentSchemas.actor_create = {
    name: 'Create actor', icon: 'fa-solid fa-user-plus', class: 'actor',
    desc: 'Place a database bot that only the participants see. It cannot be hurt, hooked or pushed; by its role it stands, patrols or follows the group, fighting the scenario mobs when asked.',
    fields: {
      tag: actorTagField('spawn'),
      bot_id: createDbSelect('Bot (name, skin, equipment)', 0, 'mob', {
        validate: { required: true, min: 1 }, ui: { placeholder: '— select a bot —' }
      }),
      position: actorPosition(),
      ...pickFields(createBehaviorFields, ...ROLE_HEAD),
      ...pickFields(actorTargetFields(() => false, actorBehaviorIs(createBehavior, 'follow')), 'target', 'target_tag', 'distance', 'catch_up'),
      ...pickFields(createBehaviorFields, ...ROLE_BODY),
      run: createField('boolean', 'Run', false, { ui: { showWhen: actorBehaviorIs(createBehavior, 'patrol', 'follow') } }),
      ...pickFields(createBehaviorFields, ...FIGHT_BODY),
      dialog: actorDialogField('Dialogue on a hammer hit', {
        help: 'Optional. A participant who hits the actor with the hammer reads these lines, like an NPC dialogue.'
      }),
      follow_camera: actorCameraField,
      camera_smooth: actorCameraSmooth
    }
  };
  componentSchemas.actor_action = {
    name: 'Actor action', icon: 'fa-solid fa-person-walking', class: 'actor',
    desc: 'Walk, appear, look, talk, emote or change the role. Walking, talks and dialogues hold the wire until they are done.',
    fields: {
      tag: actorTagField(),
      action: createField('text', 'Action', 'move_to', { ui: { type: 'select', options: ACTOR_ACTIONS } }),
      // the role select first, then the target it may need
      ...pickFields(actionBehaviorFields, ...ROLE_HEAD),
      ...actorTargetFields(actionTargets, actorBehaviorIs(actionBehavior, 'follow')),
      ...pickFields(actionBehaviorFields, ...ROLE_BODY),
      run: createField('boolean', 'Run', false, { ui: {
        showWhen: data => actionIs('move_to')(data) || actorBehaviorIs(actionBehavior, 'patrol', 'follow')(data)
      } }),
      ...pickFields(actionBehaviorFields, ...FIGHT_BODY),
      wait: createField('boolean', 'Wait until it arrives', true, { ui: {
        showWhen: actionIs('move_to'),
        help: 'Off: the wire goes on at once and the actor walks in the background — two actors can walk together. The «Wait for a background walk» action waits for it later.'
      } }),
      timeout: createField('number', 'Give up after (seconds)', 10, {
        expr: true, ui: timeoutUi({ showWhen: actionIs('move_to'),
          help: 'Enter seconds or an expression. Zero uses 10 seconds.' })
      }),
      on_move_timeout: createField('text', 'When time runs out', 'teleport', { optional: true, ui: {
        type: 'select', showWhen: actionIs('move_to'), options: [
          { value: 'teleport', label: 'Place at the destination' },
          { value: 'stop', label: 'Stop in place' }
        ]
      } }),
      text: createField('text', 'Text', '', {
        textVars: true, ui: { format: 'textarea', placeholder: 'Follow me! ${kills} kills so far.', showWhen: actionIs('say') }
      }),
      lines: createField('list', 'Lines', [], { ui: {
        addLabel: 'Add a line', spanAll: true, layout: 'row', showWhen: actionIs('talk'),
        help: 'Enter goes to the next line, at the end it adds one for the other actor; Alt+↑/↓ moves a line. A pasted script becomes a line per row, «tag: text» names the speaker. In the game the speakers turn to each other; with «Camera follows the actor» the camera follows whoever speaks.'
      }, itemDefault: { tag: '', text: '' }, itemFields: {
        tag: actorSpeakerField('Who speaks'),
        text: createField('text', 'Line', '', { textVars: true, ui: { placeholder: 'What happened here?' } }),
        emoticon: createField('number', 'Emoticon', -1, { optional: true, ui: {
          type: 'select', cellSize: 'mid', options: [{ value: -1, label: '—' }, ...ACTOR_EMOTICONS]
        } })
      } }),
      interval: createField('number', 'Seconds between lines', 3, { ui: {
        min: 1, max: 60, step: 1, showWhen: actionIs('talk'),
        help: 'One line per interval; the talk is over one interval after the last line.'
      } }),
      emote_type: createField('number', 'Eyes', 2, { ui: { type: 'select', showWhen: actionIs('emote'), options: [
        { value: 0, label: 'Normal' }, { value: 1, label: 'Pain' }, { value: 2, label: 'Happy' },
        { value: 3, label: 'Surprise' }, { value: 4, label: 'Angry' }, { value: 5, label: 'Blink' }
      ] } }),
      duration: createField('number', 'Duration (seconds)', 2, { ui: { min: 1, max: 3600, step: 1, showWhen: actionIs('emote') } }),
      emoticon_type: createField('number', 'Emoticon', 1, { ui: { type: 'select', showWhen: actionIs('emoticon'), options: ACTOR_EMOTICONS } }),
      dialog: actorDialogField('Dialogue', {
        showWhen: data => ['dialog', 'hammer_dialog'].includes(data.action),
        help: 'For a hammer dialogue, an empty list disables it.'
      }),
      follow_camera: actorCameraField,
      camera_smooth: actorCameraSmooth
    }
  };
  componentSchemas.actor_remove = {
    name: 'Remove actor', icon: 'fa-solid fa-user-minus', class: 'actor',
    desc: 'Remove the actor without a death. Optional: actors also disappear when the scenario ends.',
    fields: { tag: actorTagField(), follow_camera: actorCameraField, camera_smooth: actorCameraSmooth }
  };
  // the fields an actor component may carry: those its form shows for this data (the rest are dropped on save)
  const ACTOR_ALWAYS = ['type', 'component_id', 'execution_time', 'next', 'tag', 'follow_camera'];
  const actorVisibleKeys = data => {
    const fields = componentSchemas[data?.type]?.fields || {};
    return Object.keys(fields).filter(key => {
      const when = fields[key]?.ui?.showWhen;
      return typeof when !== 'function' || when(data);
    });
  };
  const pruneActorComponent = data => {
    if (data?.type === 'actor_remove') {
      if (!data.follow_camera || data.camera_smooth === true) delete data.camera_smooth;
      return data;
    }
    if (!['actor_create', 'actor_action'].includes(data?.type)) return data;
    const fields = componentSchemas[data.type].fields;
    const keep = new Set(actorVisibleKeys(data));
    for (const key of Object.keys(fields)) if (!keep.has(key) && !ACTOR_ALWAYS.includes(key)) delete data[key];
    // a follower without a target follows the group (server default); a point is no follow target
    if (data.behavior === 'follow' && (data.target ?? 'point') === 'point') data.target = 'group';
    if (data.fight === false) delete data.fight;
    if (data.on_move_timeout === 'teleport') delete data.on_move_timeout;
    if (data.camera_smooth === true) delete data.camera_smooth;
    // blank lines left at the end (Enter opens the next one) are not lines; defaults stay implicit
    for (const key of ['lines', 'dialog']) {
      const list = data[key];
      if (!Array.isArray(list)) continue;
      const blank = line => !String(line?.text ?? '').trim() && !(line?.emoticon >= 0);
      while (list.length > 1 && blank(list[list.length - 1])) list.pop();
      for (const line of list) {
        if (line?.tag === '') delete line.tag;
        if (line?.emoticon === -1) delete line.emoticon;
      }
    }
    for (const key of ['dialog', 'target_tag', 'fight_tag']) {
      if ((Array.isArray(data[key]) && !data[key].length) || data[key] === '') delete data[key];
    }
    if (data.type === 'actor_create' && (data.behavior ?? 'idle') === 'idle') delete data.behavior;
    return data;
  };
  // The server compares tags exactly as written, so «guide » would not find the actor «guide».
  const trimActorTags = component => {
    if (!['actor_create', 'actor_action', 'actor_remove'].includes(component?.type)) return false;
    let changed = false;
    const trim = (owner, key) => {
      const value = owner?.[key];
      if (typeof value !== 'string' || value === value.trim()) return;
      owner[key] = value.trim();
      changed = true;
    };
    for (const key of ['tag', 'target_tag', 'fight_tag']) trim(component, key);
    for (const key of ['lines', 'dialog']) {
      if (Array.isArray(component[key])) component[key].forEach(line => trim(line, 'tag'));
    }
    return changed;
  };

  componentSchemas.sound = {
    name: 'Sound', class: 'info', icon: 'fa-solid fa-volume-high',
    desc: 'Play a sound effect from the server manifest at the selected time.',
    fields: {
      id: createField('text', 'Effect', '', { ui: { type: 'select', options: [''] } }),
      mode: createField('text', 'Mode', 'player', { ui: { type: 'select', options: ['player', 'global'] } }),
      position: createField('vec2', 'Position', { x: 0, y: 0 }, { optional: true, ui: { showWhen: { path: 'mode', equals: 'global' } } })
    }
  };
  componentSchemas.cinematic = {
    name: 'Cinematic mode', class: 'info', icon: 'fa-solid fa-film',
    desc: 'Enable or release cinematic restrictions on the participants.',
    fields: { on: createField('boolean', 'Enable constraints', true) }
  };

  const componentCategories = {
    variables: 'Variables', logic: 'Logic & conditions', mobs: 'Mobs', actors: 'Actors',
    messages: 'Messages & presentation', player: 'Player & quests',
    scenario: 'Scenario actions', settings: 'Scenario settings'
  };
  for (const [category, types] of Object.entries({
    variables: ['set_variable', 'random_variable', 'branch_variable'],
    logic: ['branch_random', 'dynamic_condition', 'condition_movement', 'use_chat_code', 'item_condition', 'pick_item_task', 'shootmarkers', 'choice', 'rank_ending'],
    mobs: ['defeat_mobs'], actors: ['actor_create', 'actor_action', 'actor_remove'],
    messages: ['message', 'wait', 'follow_camera', 'camera', 'emote', 'sound', 'cinematic'],
    player: ['teleport', 'character_restrictions', 'quest_action', 'restore_resources'],
    scenario: ['activate_point', 'door_control', 'scenario_complete'],
    settings: ['group_set_flags', 'group_set_lives', 'group_set_spawn', 'dungeon_complete']
  })) {
    for (const type of types) componentSchemas[type].category = category;
  }

  const triggerEventIdFields = {
    CharacterDeath: null,
    CharacterDamage: null,
    CharacterSpawn: null,
    PlayerGotItem: 'item_id',
    PlayerLostItem: 'item_id',
    PlayerCraftItem: 'item_id',
    PlayerEquipItem: 'item_id',
    PlayerUnequipItem: 'item_id',
    PlayerEnchantItem: 'item_id',
    PlayerQuestChangeState: 'quest_id',
    PlayerProfessionLevelUp: null,
    BossSpawn: null,
    BossDeath: null
  };
  const triggerEvents = Object.keys(triggerEventIdFields);
  const triggerIdFilterFields = [...new Set(Object.values(triggerEventIdFields).filter(Boolean))];
  const triggerOperations = ['set', 'add', 'sub', 'min', 'max'];
  // A new trigger counts events (`add 1`); switching a goto trigger back to
  // "Update a variable" restores the same action.
  const triggerDefault = { event: 'CharacterDeath', do: { variable: '', operation: 'add', value: 1 } };
  const triggerField = stepOptions => {
    const row = (data, { path }) => data.triggers?.[Number(path.split('.')[1])];
    const isAction = action => (data, ctx) => row(data, ctx)?._action === action;
    const hasIdFilter = key => (data, ctx) => triggerEventIdFields[row(data, ctx)?.event] === key;
    return createField('list', 'Triggers', [], {
      ui: {
        layout: 'compact', hideLabel: true, addLabel: 'Add trigger', advancedLabel: 'Filters',
        advancedCount: item => Object.values(item?.filter || {}).filter(Boolean).length
      },
      itemDefault: { ...triggerDefault, _action: 'do', do: { ...triggerDefault.do } },
      itemFields: {
        event: createField('text', 'Game event', 'CharacterDeath', { ui: { type: 'select', options: triggerEvents } }),
        _action: createField('text', 'Action', 'do', { ui: { type: 'select', options: [
          { value: 'do', label: 'Update a variable' }, { value: 'goto', label: 'Go to a step' }
        ] } }),
        goto: createField('text', 'Target step', '', { ui: { type: 'select', showWhen: isAction('goto'), options: stepOptions } }),
        'do.variable': createField('text', 'Variable', '', { varName: true, ui: { showWhen: isAction('do') } }),
        'do.operation': createField('text', 'Operation', 'set', { ui: { type: 'select', showWhen: isAction('do'), options: triggerOperations } }),
        'do.value': createField('number', 'Number or expression', 0, { expr: true, eventExpr: true, ui: { showWhen: isAction('do'), placeholder: 'event_value' } }),
        when: createField('text', 'Only when', '', {
          expr: 'text', allowEmpty: true, eventExpr: true, ui: { placeholder: '${deaths} >= 3' }
        }),
        once: createField('boolean', 'Once per run', false),
        'filter.participant': createField('boolean', 'Participants only', false, { group: 'advanced' }),
        'filter.item_id': createDbSelect('Item', 0, 'item', { group: 'advanced', ui: { placeholder: '— select an item —', showWhen: hasIdFilter('item_id') } }),
        'filter.quest_id': createDbSelect('Quest', 0, 'quest', { group: 'advanced', ui: { placeholder: '— select a quest —', showWhen: hasIdFilter('quest_id') } }),
        'filter.bot_id': createDbSelect('Bot template', 0, 'mob', { group: 'advanced', ui: { placeholder: '— select a bot —' } }),
        'filter.tag': { ...tagField(), group: 'advanced', ui: { datalist: 'sc-trigger-tags', placeholder: 'Any tag', tagRole: 'read' } }
      }
    });
  };

  for (const [type, labels] of Object.entries({
    item_condition: ['Has enough', 'Not enough'],
    condition_movement: ['Inside area', 'Outside area'],
    dynamic_condition: ['Condition met', 'Not met'],
    use_chat_code: ['Code entered', 'Time ran out'],
    activate_point: ['Captured', 'Time ran out'],
    pick_item_task: ['Collected', 'Time ran out'],
    world_objective: ['Objective met', 'Time ran out'],
    shootmarkers: ['Targets destroyed', 'Time ran out'],
    defeat_mobs: ['Objective met', 'Time ran out'],
    check: ['Condition met', 'False or time ran out'],
    mob_condition: ['Condition met', 'Time ran out'],
    mob_distance: ['Beyond configured radii', 'No valid target', 'Time ran out'],
    choice: ['Time ran out'],
    branch_random: ['True', 'False']
  })) {
    const schema = componentSchemas[type];
    schema.outcomes = labels;
    if (type === 'branch_random') continue;
    schema.timedObjective = ['use_chat_code','activate_point','pick_item_task','shootmarkers','world_objective','defeat_mobs','choice'].includes(type);
    schema.linkTargets = type === 'choice'
      ? ['fail_step_id']
      : type === 'mob_distance'
        ? ['out_of_range_step_id', 'no_target_step_id', 'fail_step_id']
        : ['pass_step_id', 'fail_step_id'];
    schema.fields.timeout ??= createField('number', 'Timeout in seconds (0 disables timer)', 0, { ui: timeoutUi() });
    schema.fields.timeout.expr = true;
    schema.linkTargets.forEach((key, index) => {
      schema.fields[key] ??= createField('text', labels[index], '');
    });
  }

  componentSchemas.rank_ending.linkTargets = ['default_step_id'];

  // `execution_time` is read by every server component, so the editor shows it everywhere.
  Object.values(componentSchemas).forEach((schema) => {
    if (!schema.fields.execution_time) {
      schema.fields = {
        execution_time: createField('number', 'Minimum completion time (ticks)', 0, { ui: { min: 0, max: 600000 } }),
        ...schema.fields
      };
    }
    schema.fields.execution_time.group = 'advanced';
    schema.fields.execution_time_s = createField('number', 'Minimum time, s', '',
      { optional: true, group: 'advanced', ui: { min: 0, max: 86400, step: 0.01 } });
    schema.fields.at = createField('number', 'Start within step, s', '',
      { optional: true, group: 'advanced', ui: { min: 0, max: 86400, step: 0.01 } });
    if (schema.fields.check_once) schema.fields.check_once.group = 'advanced';
  });

  // -------------------------------------------------------
  // Legacy JSON names
  // -------------------------------------------------------

  /**
   * Old editor and server names mapped to the component that replaced them. `rename` moves a
   * stored value to the key the current server reads, `set` writes what the old name implied and
   * `defaults` writes it only when the blueprint does not set the field itself.
   */
  const componentAliases = {
    // the names from before the name said where a component lives (server: ComponentRegistry::Aliases)
    universal_door_control: { type: 'door_control' },
    dungeon_door_control: { type: 'door_control' },
    dungeon_activate_point: { type: 'activate_point' },
    universal_condition_item: { type: 'item_condition' },
    universal_pick_item_task: { type: 'pick_item_task' },
    universal_shootmarkers: { type: 'shootmarkers' },
    world_complete: { type: 'scenario_complete' },
    set_group_flags: { type: 'group_set_flags' },
    set_group_lives: { type: 'group_set_lives' },
    world_group_lives: { type: 'group_set_lives' },
    set_group_spawn: { type: 'group_set_spawn' },
    moving_disable: { type: 'character_restrictions', rename: { state: 'movement_disabled' } },
    quest_condition: { type: 'dynamic_condition', defaults: { condition_type: 'quest_state', step: -1, show_progress: false } },
    // older editor names
    check_has_item: { type: 'item_condition' },
    reset_quest: { type: 'quest_action', set: { action: 'reset' } },
    accept_quest: { type: 'quest_action', set: { action: 'accept' } },
    check_quest_accepted: { type: 'dynamic_condition', defaults: { condition_type: 'quest_state', quest_state: 'accepted', step: -1, show_progress: false } },
    check_quest_finished: { type: 'dynamic_condition', defaults: { condition_type: 'quest_state', quest_state: 'finished', step: -1, show_progress: false } },
    check_quest_step_finished: { type: 'dynamic_condition', defaults: { condition_type: 'quest_state', quest_state: 'step_finished', step: -1, show_progress: false } },
    universal_teleport: { type: 'teleport' },
    universal_use_chat: { type: 'use_chat_code', rename: { chat: 'code' } },
    dungeon_use_chat_code: { type: 'use_chat_code' }
  };

  /**
   * Rewrites a loaded component to the name and the fields the server reads today.
   *
   * @returns {boolean} whether anything changed, so the editor can tell the author.
   */
  const normalizeComponent = (component) => {
    if (!component || typeof component !== 'object') {
      return false;
    }

    let changed = false;
    const alias = Object.prototype.hasOwnProperty.call(componentAliases, component.type) ? componentAliases[component.type] : null;
    if (alias) {
      component.type = alias.type;

      Object.entries(alias.rename || {}).forEach(([from, to]) => {
        if (component[from] !== undefined && component[to] === undefined) {
          component[to] = component[from];
        }
        delete component[from];
      });

      Object.entries(alias.set || {}).forEach(([key, value]) => {
        component[key] = value;
      });

      Object.entries(alias.defaults || {}).forEach(([key, value]) => {
        if (component[key] === undefined) component[key] = value;
      });

      changed = true;
    }

    // The server accepts these older dynamic-condition keys as fallbacks. Move them before
    // applying form defaults, otherwise the defaults mask the values read by the server.
    if (component.type === 'dynamic_condition') {
      // The server interprets the historical all_players scope as per-player + All,
      // even when entire_group was explicitly false.
      if (component.item_scope === 'all_players') {
        component.item_scope = 'any_player';
        component.entire_group = true;
        changed = true;
      }
      for (const [oldKey, newKey] of [['required', 'value'], ['condition', 'quest_state']]) {
        if (component[oldKey] !== undefined) {
          if (component[newKey] === undefined) component[newKey] = component[oldKey];
          delete component[oldKey];
          changed = true;
        }
      }
    }

    // the role "fight" became a switch on top of any role: a standing fighter (the server reads both)
    if ((component.type === 'actor_create' || component.type === 'actor_action') && component.behavior === 'fight') {
      component.behavior = 'idle';
      component.fight = true;
      changed = true;
    }
    if (trimActorTags(component)) changed = true;

    if (component.type === 'mob_attack' && attackIsDirectional(component)) {
      // Directional attacks face a live target by default and pin the attacking mobs
      // for their full active window. Freeze is movement-only; incoming damage stays enabled.
      if (!['angle', 'target'].includes(component.direction)) {
        component.direction = 'target';
        changed = true;
      }
      if (component.freeze !== true) {
        component.freeze = true;
        changed = true;
      }
    }

    Object.entries(componentSchemas[component.type]?.preset?.forced || {}).forEach(([key, value]) => {
      if (component[key] === undefined) {
        component[key] = value;
        changed = true;
      }
    });

    return changed;
  };

  // -------------------------------------------------------
  // Scenario modes
  // -------------------------------------------------------

  const universalComponentTypes = Object.keys(componentSchemas);
  const componentAvailability = {};

  const scenarioModeSchemas = {
    default: {
      label: 'Default',
      description: 'A scenario without a group, dungeon or world binding',
      form: 'single',
      componentTypes: [...universalComponentTypes]
    },
    dungeon: {
      label: 'Dungeon',
      description: 'A group scenario started by a dungeon',
      form: 'group',
      componentTypes: [...universalComponentTypes]
    },
    universal: {
      label: 'Universal',
      description: 'A scenario of one player',
      form: 'single',
      componentTypes: [...universalComponentTypes]
    },
    world: {
      label: 'World',
      description: 'A scenario for every player in the world',
      form: 'group',
      componentTypes: [...universalComponentTypes]
    }
  };

  const register = (id, app) => {
    if (!id) {
      throw new Error('Editor registry requires an id.');
    }
    registry.set(id, app);
    return app;
  };

  const get = (id) => registry.get(id);
  const list = () => Array.from(registry.keys());
  const cloneValue = (value) => {
    if (value && typeof value === 'object') {
      return JSON.parse(JSON.stringify(value));
    }
    return value;
  };
  const applyDefaults = (target, fields = {}) => {
    Object.entries(fields).forEach(([key, field]) => {
      if (target[key] === undefined) {
        if (field.optional) return;
        target[key] = cloneValue(field.default);
      } else if (field.type === 'vec2' && typeof target[key] === 'object' && target[key] !== null) {
        target[key].x = target[key].x ?? field.default?.x ?? 0;
        target[key].y = target[key].y ?? field.default?.y ?? 0;
      } else if (field.type === 'item' && typeof target[key] === 'object' && target[key] !== null) {
        target[key].id = target[key].id ?? field.default?.id ?? 0;
        target[key].value = target[key].value ?? field.default?.value ?? 0;
      } else if (field.type === 'list' && Array.isArray(target[key]) && field.itemFields) {
        target[key] = target[key].map((item) => applyDefaults(item, field.itemFields));
      }
    });
    return target;
  };
  const buildDefaults = (fields = {}) => applyDefaults({}, fields);

  window.EditorCore = window.EditorCore || {};
  window.EditorCore.registry = { register, get, list };
  window.EditorCore.schemas = {
    componentSchemas,
    mobConditionKeys,
    mobThreshold,
    activeMobConditions,
    componentCategories,
    triggerEvents,
    triggerEventIdFields,
    triggerIdFilterFields,
    triggerOperations,
    triggerDefault,
    triggerField,
    limits: { timeoutSeconds: MAX_TIMEOUT_SECONDS },
    actorVisibleKeys,
    actorSpeakerOptions,
    pruneActorComponent,
    trimActorTags,
    scenarioModeSchemas,
    componentAvailability,
    componentAliases,
    normalizeComponent,
    applyDefaults,
    buildDefaults
  };
})();
