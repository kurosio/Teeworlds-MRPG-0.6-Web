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

  const componentSchemas = {
    message: {
      name: 'Message',
      class: 'info',
      icon: 'fa-solid fa-comment-dots',
      desc: 'Send text to all participants in chat, broadcast, or both.',
      fields: {
        execution_time: createField('number', 'Minimum completion time (ticks)', 0, { ui: { min: 0, max: 600000 } }),
        text: createField('text', 'Text', 'New message', { ui: { placeholder: 'Enter the message text', format: 'textarea' } }),
        mode: createField('text', 'Mode', 'full', {
          ui: { type: 'select', options: ['full', 'broadcast', 'chat'] }
        })
      }
    },
    wait: {
      name: 'Wait',
      class: 'info',
      icon: 'fa-solid fa-clock',
      desc: 'Wait the specified number of seconds before completing.',
      fields: {
        duration: createField('number', 'Duration (seconds)', 0, { ui: { min: 0, max: 9999 } })
      }
    },
    branch_random: {
      name: 'Random branch',
      class: 'logic',
      icon: 'fa-solid fa-shuffle',
      desc: 'Choose the true or false step once using the configured percentage.',
      fields: {
        chance_percent: createField('number', 'Chance true (%)', 50, { ui: { min: 0, max: 100 } }),
        true_step_id: createField('text', 'TRUE branch', '', { ui: { placeholder: 'Step ID on success' } }),
        false_step_id: createField('text', 'FALSE branch', '', { ui: { placeholder: 'Step ID on failure' } })
      },
      linkTargets: ['true_step_id', 'false_step_id']
    },
    use_chat_code: {
      name: 'Chat code',
      class: 'interactive',
      icon: 'fa-solid fa-key',
      desc: 'Wait for any participant to write the exact code in chat; optionally show a hint.',
      fields: {
        code: createField('text', 'Code', 'secret', { ui: { placeholder: 'Enter the code word' } }),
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
    world_complete: {
      name: 'Finish scenario',
      class: 'interactive',
      icon: 'fa-solid fa-flag-checkered',
      desc: 'Complete the scenario; play a result sound and grant configured rewards on success.',
      fields: {
        successful: createField('boolean', 'Success', true)
      }
    },
    set_group_flags: {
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
	set_group_lives: {
      name: 'Group lives control',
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
	set_group_spawn: {
      name: 'Group respawn point',
      class: 'logic',
      icon: 'fa-solid fa-flag',
      desc: 'Set the scenario respawn position or reset it to the default.',
      fields: {
        enable_spawn: createField('boolean', 'Enable respawn at the given position', true),
        position: createField('vec2', 'Position', { x: 100, y: 100 }, { ui: { min: -99999, max: 99999, step: 0.1 } })
      }
    },

    universal_door_control: {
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
    universal_condition_item: {
      name: 'Item check',
      class: 'condition',
      icon: 'fa-solid fa-box-open',
      desc: 'Wait until every participant has the required item quantity; optionally remove it from each.',
      fields: {
        item_id: createDbSelect('Item', 0, 'item', { ui: { placeholder: '— select an item —' } }),
        required: createField('number', 'Quantity', 1, { ui: { min: 1, max: 9999 } }),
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
    universal_pick_item_task: {
      name: 'Collect item objective',
      class: 'interactive',
      icon: 'fa-solid fa-hand',
      desc: 'Create a personal item drop for each eligible participant and wait for all pickups.',
      fields: {
        position: createField('vec2', 'Position', { x: 0, y: 0 }, { ui: { min: -99999, max: 99999, step: 0.1 } }),
        item: createField('item', 'Item', { id: 0, value: 0 }, { ui: { datasource: 'items', placeholder: '— select an item —', min: 0, max: 999999 } }),
        chat: createField('text', 'Chat', '', { ui: { placeholder: 'Enter chat text', format: 'textarea' } }),
        broadcast: createField('text', 'Broadcast to everyone', '', { ui: { placeholder: 'Enter the announcement text', format: 'textarea' } })
      }
    },
    universal_shootmarkers: {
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
          ui: { type: 'select', options: ['annihilation', 'wave', 'survival'] }
        }),
        radius: createField('number', 'Radius', 800, { ui: { min: 0, max: 99999 }, help: 'Spawn area radius around the position' }),
        activeradius: createField('number', 'Active radius (0 — default)', 0, { ui: { min: 0, max: 999999 }, help: 'Field of view radius in which mobs become active' }),
        wanderradius: createField('number', 'Wander radius (0 — off)', 0, { ui: { min: 0, max: 999999 }, help: 'Max distance from the spawn point; mobs are teleported back when crossed' }),
        // Радиусы сцены рисуются массивом: зона спавна мобов и радиус их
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
        kill_target: createField('number', 'Kill goal', 10, { 
          ui: { min: 1, max: 9999, showWhen: { path: 'mode', equals: 'wave' } } 
        }),
        duration: createField('number', 'Duration (seconds)', 60, {
          ui: { min: 1, max: 99999, showWhen: { path: 'mode', equals: 'survival' } } 
        }),
        mobs: createField('list', 'Mobs', [{ bot_id: 0, level: 1, power: 1, count: 5, boss: false, Behavior: [], Debuffs: [], drops: [] }], {
          // Поля сами укладываются в строки: число узкое, выбор моба шире,
          // теги и дропы — на всю строку. Форма моба вдвое короче.
          ui: { layout: 'compact', addLabel: 'Add a mob' },
          itemFields: {
            bot_id: createDbSelect('Mob', 0, 'mob', { ui: { placeholder: '— select a mob —' } }),
            level: createField('number', 'Level', 1, { ui: { min: 1, max: 999 } }),
            power: createField('number', 'Power', 1, { ui: { min: 1, max: 99999 } }),
            count: createField('number', 'Quantity', 5, { ui: { min: 1, max: 999 } }),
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
      name: 'Universal condition',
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
              { value: 'any_player', label: 'Enough for any player' },
              { value: 'all_players', label: 'Required for every player' },
              { value: 'total', label: 'Sum over all participants' }
            ],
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
          ui: { showWhen: { path: 'condition_type', equals: 'quest_state' } }
        }),
        invert: createField('boolean', 'Invert the result', false),
        check_once: createField('boolean', 'Decide immediately', false, { ui: { help: 'Check once and take the failure path immediately if false; otherwise wait until success or timeout.' } }),
        timeout: createField('number', 'Timeout (seconds; 0 = wait)', 0, { ui: { min: 0, max: 999999, help: 'Ignored when Decide immediately is enabled.' } }),
        pass_step_id: createField('text', 'Step on success', ''),
        fail_step_id: createField('text', 'Step on failure or timeout', ''),
        show_progress: createField('boolean', 'Show a reminder to players', true)
      },
      linkTargets: ['pass_step_id', 'fail_step_id']
    },
    condition_movement: {
      name: 'Condition: Movement',
      class: 'interactive',
      icon: 'fa-solid fa-person-running',
      desc: 'Wait for one or all participants to reach an area; optionally branch on success or timeout.',
      fields: {
        position: createField('vec2', 'Position', { x: 0, y: 0 }, { ui: { min: -99999, max: 99999, step: 0.1 } }),
        entire_group: createField('boolean', 'Whole group', false),
        timeout: createField('number', 'Timeout (seconds; 0 = wait)', 0, { ui: { min: 0, max: 999999 } }),
        pass_step_id: createField('text', 'Step on success', ''),
        fail_step_id: createField('text', 'Step on failure or timeout', '')
      },
      linkTargets: ['pass_step_id', 'fail_step_id']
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
	moving_disable: {
      name: 'Disable movement',
      class: 'interactive',
      icon: 'fa-solid fa-person-walking-dashed-line-arrow-right',
      desc: 'Enable or disable movement for participants with a character.',
      fields: {
        state: createField('boolean', 'Movement disabled', true)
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
    dungeon_activate_point: {
      name: 'Capture point',
      class: 'interactive',
      icon: 'fa-solid fa-location-dot',
      desc: 'Wait for one or all participants to hold a point; leaving interrupts the capture.',
      fields: {
        position: createField('vec2', 'Position', { x: 400, y: 3000 }, { ui: { min: -99999, max: 99999, step: 0.1 } }),
        duration: createField('number', 'Duration (seconds)', 5, { ui: { min: 0, max: 9999 } }),
        entire_group: createField('boolean', 'Whole group', false),
        action_text: createField('text', 'Action text', 'Main reactor overload', { ui: { placeholder: 'Action description', format: 'textarea' } })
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

  // The server's quest gate is the universal condition pinned to `quest_state`: it keeps the
  // server's own defaults, so the blueprint behaves the same whichever name it uses.
  const dynamicFields = componentSchemas.dynamic_condition.fields;
  componentSchemas.quest_condition = makePreset(
    'dynamic_condition',
    'Quest condition',
    'Check a quest state for one or all participants; supports branching and timeout.',
    {
      icon: 'fa-solid fa-list-check',
      forced: { condition_type: 'quest_state' },
      fields: {
        // the fields of the universal gate, copied so the two forms cannot affect each other
        quest_id: { ...dynamicFields.quest_id },
        quest_state: { ...dynamicFields.quest_state, ui: { ...dynamicFields.quest_state.ui, showWhen: null } },
        step: {
          type: 'number',
          label: 'Quest step number (from)',
          default: -1,
          validate: null,
          ui: { min: -1, max: 9999, showWhen: (data) => data.quest_state === 'step_finished' }
        },
        entire_group: { ...dynamicFields.entire_group, ui: { ...dynamicFields.entire_group.ui, showWhen: null } },
        invert: { ...dynamicFields.invert },
        check_once: { ...dynamicFields.check_once },
        timeout: { ...dynamicFields.timeout },
        pass_step_id: { ...dynamicFields.pass_step_id },
        fail_step_id: { ...dynamicFields.fail_step_id },
        show_progress: { ...dynamicFields.show_progress, default: false }
      }
    }
  );

  // These legacy names differ from their universal component only in presentation.
  componentSchemas.dungeon_door_control = makePreset(
    'universal_door_control',
    'Dungeon: door control',
    'Create or remove a scenario door by key; identical to universal door control.'
  );
  componentSchemas.world_group_lives = makePreset(
    'set_group_lives',
    'World: group lives control',
    'Set, add or subtract scenario lives; identical to group lives control.'
  );
  componentSchemas.dungeon_complete = makePreset(
    'world_complete',
    'Dungeon: finish the dungeon',
    'Complete the scenario without this component playing sounds or granting rewards.',
    { forced: { successful: true } }
  );

  // `execution_time` is read by every server component, so the editor shows it everywhere.
  Object.values(componentSchemas).forEach((schema) => {
    if (!schema.fields.execution_time) {
      schema.fields = {
        execution_time: createField('number', 'Minimum completion time (ticks)', 0, { ui: { min: 0, max: 600000 } }),
        ...schema.fields
      };
    }
  });

  // -------------------------------------------------------
  // Legacy JSON names
  // -------------------------------------------------------

  /**
   * Old editor and server names mapped to the component that replaced them. `rename` moves a
   * stored value to the key the current server reads, `set` fills in what the old name implied.
   */
  const componentAliases = {
    check_has_item: { type: 'universal_condition_item' },
    pick_item_task: { type: 'universal_pick_item_task' },
    shootmarkers: { type: 'universal_shootmarkers' },
    reset_quest: { type: 'quest_action', set: { action: 'reset' } },
    accept_quest: { type: 'quest_action', set: { action: 'accept' } },
    check_quest_accepted: { type: 'quest_condition', set: { quest_state: 'accepted' } },
    check_quest_finished: { type: 'quest_condition', set: { quest_state: 'finished' } },
    check_quest_step_finished: { type: 'quest_condition', set: { quest_state: 'step_finished' } },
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
    const alias = componentAliases[component.type];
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

      changed = true;
    }

    // The server accepts these older dynamic-condition keys as fallbacks. Move them before
    // applying form defaults, otherwise the defaults mask the values read by the server.
    if (component.type === 'dynamic_condition') {
      for (const [oldKey, newKey] of [['required', 'value'], ['condition', 'quest_state']]) {
        if (component[oldKey] !== undefined) {
          if (component[newKey] === undefined) component[newKey] = component[oldKey];
          delete component[oldKey];
          changed = true;
        }
      }
    }

    // the quest gate stored its state under `condition` before it became a preset
    if (component.type === 'quest_condition' && component.condition !== undefined) {
      if (component.quest_state === undefined) {
        component.quest_state = component.condition;
      }
      delete component.condition;
      changed = true;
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

  // This is an authoring palette, not a server validation rule. All registered schemas stay
  // available for loading and editing existing files, including legacy presets.
  const groupComponentTypes = ['set_group_flags', 'set_group_lives', 'set_group_spawn'];
  const hiddenPresets = ['dungeon_door_control', 'world_group_lives', 'quest_condition'];
  const commonComponentTypes = Object.keys(componentSchemas).filter(type =>
    !groupComponentTypes.includes(type) && !hiddenPresets.includes(type) && type !== 'dungeon_complete'
  );

  const scenarioModeSchemas = {
    default: {
      label: 'Default',
      description: 'A scenario without a group, dungeon or world binding',
      componentTypes: [...commonComponentTypes]
    },
    dungeon: {
      label: 'Dungeon',
      description: 'A group scenario started by a dungeon',
      componentTypes: [...commonComponentTypes, ...groupComponentTypes, 'dungeon_complete']
    },
    universal: {
      label: 'Universal',
      description: 'A scenario of one player',
      componentTypes: [...commonComponentTypes]
    },
    world: {
      label: 'World',
      description: 'A scenario for every player in the world',
      componentTypes: [...commonComponentTypes, ...groupComponentTypes]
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
    scenarioModeSchemas,
    componentAliases,
    normalizeComponent,
    applyDefaults,
    buildDefaults
  };
})();
