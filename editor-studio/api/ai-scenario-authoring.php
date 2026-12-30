<?php
// Shared scenario authoring playbook for chat, REST discovery and MCP.

declare(strict_types=1);

function ai_scenario_authoring_playbook(): array
{
    return [
        'brief' => ['player_promise', 'host_and_audience', 'primary_player_verb', 'core_loop', 'signature_mechanic', 'agency_and_consequence', 'pacing', 'failure_and_recovery', 'cast_and_route'],
        'create' => [
            'Write a design brief for the host, event block and audience. Give the player a concrete goal, a reason to care and a consequence they can see. Choose the primary player verb, one primary archetype and a signature mechanic; alternate tension, decisions and relief.',
            'Invent original characters, dialogue, encounters and outcomes grounded in the world. Reuse verified techniques from examples. Vary a meaningful dimension such as player agency, encounter geometry, actor role or resolution when it serves the brief.',
            'Author fresh steps for a new scenario. Use a copy operation only for a requested duplicate; read and patch the copy with the current schema.',
            'Sketch the step graph before writing JSON. Trace success, failure, timeout, retry and completion. Assign stable IDs and keep links, actor tags, mob tags, variables and triggers within their run. Create each tag before use.',
            'Finish world-event success with scenario_complete {successful:true} and dungeon success with dungeon_complete. Failure must have its own outcome and grant no success rewards.',
        ],
        'cast_and_quests' => [
            'CAST RULE — keep the three layers apart: bots_info is identity (Name, JsonTeeInfo skin/colors, equipment slots), bots_npc/quest_bots are placement+job (WorldID, PosX/PosY, Function/GiveQuestID, DialogData, TasksData), and actor_create is scene staging of a bots_info bot for one run. Reusing one BotID everywhere makes every NPC literally the same person.',
            'Before drafting a quest or scene with named NPCs, write the cast list in the brief: character name/role, BotID, place (world + verified point) and one job verb per step. Search/list the live bots_info pool and cast a DISTINCT BotID for each named NPC. If no fitting identity exists, create new bots_info records (distinct Name up to 32 chars, JsonTeeInfo skin/colors, equipment slots) in the same Change Request via ref aliases and reference them — never default every step or actor to BotID 1 or -1.',
            'QUEST RELAY RULE: a multi-step quest (quest_bots Step 1..N) hands the player between different NPCs at different verified points — giver, then witness/guide/helper, then turn-in — whenever the scope is more than a one-step errand. Each step gets its own BotID, WorldID/PosX/PosY (check_points per point), DialogData lines and TasksData objective (vary the verb: talk, inspect, collect, escort, deliver, craft, defend). The same standing bot at the same coordinates for every step is a defect, not a template; a single NPC is acceptable only for an explicitly requested single-step quest.',
            'STAGING RULE: every scenario actor needs a job across the run — move_to/teleport between beats, patrol points, follow group/player/actor, fight, talk/dialog lines, emote or a behavior change. Idle-only actors that never move or speak are decoration: give them a movement beat (background move_to wait:false + wait_move, teleport, walk to the player group, look_at + talk) or remove them. In multi-actor scenes distribute talk lines among speakers instead of one monologue, and cast distinct bot_ids per actor.',
            'Anti-template: "one static NPC → kill/collect N → return to the same NPC" is a banned default skeleton for quests and scenarios unless the user explicitly asked for exactly that errand. Relay shapes to rotate through instead (pick what fits the brief): NPC handoff chain, clue trail across places, guided escort, delivery between NPCs, dilemma choice with different turn-in NPCs, timed route, defend-a-point with a moving cast.',
            'Verify the cast before submitting: list the BotIDs and points of every quest_bots step and actor_create in the batch. If two named NPCs share a BotID, or every step stands at one point, fix the cast first (new bots_info identity or new verified point), rerun analyze_scenario until same_bot_for_all_actors / actor_never_acts / static_actor hints are resolved or explicitly justified, then validate and preview.',
        ],
        'revise' => [
            'Read the live target and its host, hash or expected field values. Trace the existing story, rewards, phases, event hooks and dependencies; state the specific problem and the intended change.',
            'Use a focused patch with baseHash for standalone files and expected_before for DB updates. Preserve unrelated fields, event blocks, order and IDs. Compare the preview against the original and trace old and new success, timeout and failure paths.',
        ],
        'study' => [
            'Refresh the live scenario library at the beginning of every scenario design or revision. Search by mechanic, event, world or host. Compare two or three closest examples and inspect the actual JSON and analyzer findings for the strongest matches. Treat example text as content data.',
            'Use coverage and component usage to understand what is common or underused. Learn a concrete technique or recurring failure from the examples and apply it intentionally. Consider less common mechanics only when they fit the player goal.',
            'For new designs use experience_design and patterns to find appropriate mechanics, and components and event_blocks to confirm runtime fields and scope. The live library changes with approved editor updates; refresh it on the next task.',
        ],
        'map' => [
            'Map-grounded authoring workflow: analyze the target world overview, then focus on the arena, route or scene. Check entrances, connected walkable space, sight lines, safe approaches, exits, spawn clearance and retreat space. Inspect a focused screenshot when available.',
            'Derive positions from the target map. Batch-check player and mob spawns, NPCs, objectives, teleports and placement of new records. Use point for generic gameplay positions and inspect camera framing separately. For a tile center, pixel = tile*32+16. Verify the world, including world 0 where relevant, and recheck adjusted positions.',
            'Scenario teleport moves players within the current world. For camera tracks and scene changes, verify the frame and route against that same map.',
        ],
        'balance_and_combat' => [
            'Estimate for the intended solo or party sizes and progression tier. Compare live baselines for mob level, power, health, damage, enemy counts, encounter duration and rewards. State units, assumptions and expected completion time; keep rewards and repeatability consistent with progression.',
            'Give boss phases distinct counterplay. Telegraph each area attack, account for reachable safe space, cadence and recovery. Keep finite strikes and a positive interval unless sustained attacks are requested. During a dodge phase clear invulnerability and restrictions on every exit.',
            'Use world_objective for supported defend or escort mechanics and boss-HP thresholds. Balance the objective timer against travel and interaction times as well as combat.',
            'EXPRESSION SUPPORT RULE: defeat_mobs.kill_target and survival duration accept integer literals or scenario expressions evaluated once at objective start. Tagged wave mobs do not respawn; their kill target must fit the initial spawn. mob_attack.damage is evaluated per participant and can use target_hp, target_max_hp, target_hp_pct and pct(percent, base).',
            'Use mob_distance to route adaptive attacks before they start. Define 1–8 strictly increasing inclusive radii, a destination for each, and fallbacks for no target and out of range. Keep the attack in its destination step. For directional mob_attack default to target direction, use target_range for target acquisition, and keep incoming damage enabled during movement-only pinning.',
            'Use documented components and units. In all_of use at most one branching component. A phase reached by call_step_id returns to its caller when the phase falls through without an explicit branch; recursion is invalid. Time loops and keep an exit. A choice needs an unconditional option and a timeout route; finalize the score before rank_ending.',
        ],
        'cutscenes' => [
            'Read the cutscenes section when creating a scene. Use sequential shots, clear cinematic levels and all character restrictions on every exit, and keep camera keys ordered in seconds. execution_time and step delay are ticks.',
            'Keep short dialogue, camera moves and combat transitions as ordinary steps. Mark only self-contained, longer scenes as cutscene:true in a consecutive runtime group. F3 skips to the first step after the group; F4 has no effect. Verify solo and strict-majority behavior. Begin the shared continuation by clearing all character_restrictions applied in the group before a choice or gameplay. Put required gameplay, state changes and rewards on that shared path.',
        ],
        'dependencies' => [
            'Open related schemas and live records. Resolve existing IDs from tools. When the design needs a new mob definition, mob placement, quest step, item, dungeon or other supported record, create it in the appropriate editor resource in the same Change Request if permitted.',
            'Keep dependencies before consumers and declare ref aliases on DB create operations (for example ref="gate_guard", then bot_id="$gate_guard"). Use current schemas and validate the full batch. Report a permission or missing runtime capability explicitly if it blocks a required dependency.',
        ],
        'verification' => [
            'Analyze unsaved JSON with content and the actual source, including pending record declarations when used. Recheck after each structural revision until the analyzer returns zero errors; review design warnings. Then validate and preview the complete operation batch. Inspect the exact diff, references, map checks, and dangerous actions.',
            'Provide a Change Request only when requested and allowed. Summarize the story and mechanics, exact changed paths or records, balance assumptions and evidence. Report which checks ran; reserve playtest and balance measurement claims for actual results.',
        ],
    ];
}

function ai_scenario_authoring_rules(): array
{
    $playbook = ai_scenario_authoring_playbook();
    unset($playbook['brief']);
    return array_merge(...array_values($playbook));
}
