// Player skills a moment can test (Rational Game Design: a challenge is mechanics under constraint that
// test particular player skills). One list, grouped, searchable by its words; the same file runs in the
// browser (the moment editor's picker) and on the server (moments.mjs). No imports or exports, so it
// loads as a plain script and as a module. Ids are stable: moments store them. A moment can also name a
// skill of its own; that is kept as its own words.
(function () {
  const GROUPS = [
    ['motor', 'Hands and timing', [
      ['reaction', 'Reaction', 'reflex quick response startle'],
      ['precision', 'Precision and aim', 'aim accuracy shooting pointing'],
      ['timing', 'Timing and rhythm', 'window beat cadence press at the right moment'],
      ['dexterity', 'Dexterity and combos', 'inputs execution combo fast fingers'],
      ['traversal', 'Movement and traversal', 'platforming climbing jumping running parkour'],
      ['steadiness', 'Steady hands', 'hold still steady camera breath control'],
      ['camera', 'Camera control', 'look around framing view mouse look'],
      ['stealth', 'Stealth movement', 'sneaking quiet crouch noise hiding'],
    ]],
    ['perception', 'Noticing', [
      ['perception', 'Perception and noticing', 'spot see notice observe'],
      ['listening', 'Listening for cues', 'audio sound cue hearing direction'],
      ['tells', 'Reading tells', 'telegraph warning sign anticipation enemy tell'],
      ['tracking', 'Tracking and trail reading', 'footprints signs trail follow traces'],
      ['detail', 'Eye for detail', 'clues hidden small difference find'],
      ['awareness', 'Situational awareness', 'surroundings peripheral threats around'],
      ['darkness', 'Seeing in the dark', 'low light torch flashlight visibility'],
    ]],
    ['spatial', 'Space and the map', [
      ['spatial', 'Spatial reasoning and navigation', 'navigate wayfinding layout'],
      ['orientation', 'Orientation and landmarks', 'compass map reading direction lost'],
      ['routing', 'Route planning', 'path route shortcut exit escape'],
      ['positioning', 'Positioning and cover', 'line of sight cover angle distance'],
      ['mapknowledge', 'Knowing the level', 'map memory layout recall'],
    ]],
    ['decision', 'Choices and pressure', [
      ['planning', 'Planning and strategy', 'strategy plan ahead'],
      ['management', 'Resource management', 'battery ammo supplies inventory budget'],
      ['risk', 'Risk and push-your-luck', 'gamble danger reward greed when to stop'],
      ['priorities', 'Priorities and triage', 'what first urgent juggling needs'],
      ['commitment', 'Choosing when to act', 'wait or go commit patience opportunity'],
      ['patience', 'Patience', 'waiting stillness hold back'],
      ['adaptation', 'Adapting and improvising', 'improvise change plans surprise'],
      ['economy', 'Money and trade', 'buy sell price invest career economy'],
      ['survival', 'Looking after yourself', 'hunger thirst warmth health needs'],
    ]],
    ['mind', 'Knowing and reasoning', [
      ['memory', 'Memory and pattern learning', 'patterns recall remember sequence'],
      ['rules', 'Knowing the rules', 'systems mechanics mastery how it works'],
      ['creatures', 'Knowing the creatures', 'enemy behaviour habits monster ai patterns'],
      ['deduction', 'Deduction', 'reasoning logic conclude'],
      ['investigation', 'Investigation', 'evidence clues research gather facts'],
      ['puzzles', 'Puzzle solving', 'logic puzzle lock riddle'],
      ['experiment', 'Experimenting', 'try things test hypothesis tinker'],
    ]],
    ['composure', 'Nerve', [
      ['composure', 'Composure under pressure', 'calm stress pressure clutch'],
      ['fear', 'Managing fear', 'dread horror nerve scared bravery'],
      ['focus', 'Focus and attention', 'concentration sustained attention'],
      ['multitask', 'Multitasking', 'several things at once juggling'],
    ]],
    ['social', 'People', [
      ['social', 'Social and reading people', 'read people intentions mood'],
      ['persuasion', 'Persuasion', 'convince talk argue'],
      ['negotiation', 'Negotiation', 'bargain deal haggle price'],
      ['coordination', 'Coordination with others', 'coop team together'],
      ['dialogue', 'Choosing what to say', 'conversation dialogue choice tone'],
    ]],
    ['craft', 'Making and judging', [
      ['composition', 'Framing a shot', 'photo photography composition framing picture'],
      ['judgement', 'Judging quality', 'evaluate good shot evidence value'],
      ['building', 'Building and crafting', 'construct craft make'],
      ['expression', 'Expression and creativity', 'creative style personal'],
    ]],
  ];
  const ALL = {};
  for (const [group, groupName, items] of GROUPS) for (const [id, name, words] of items) ALL[id] = { id, name, group, groupName, words: `${name} ${words}`.toLowerCase() };
  const label = (k) => (ALL[k] ? ALL[k].name : String(k || ''));
  // Matches a search: every word of it in the skill's name or words.
  const search = (q) => {
    const ws = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
    return Object.values(ALL).filter((s) => ws.every((w) => s.words.includes(w)));
  };
  // A stored value: a known id, or the moment's own words for a skill (kept short).
  const clean = (v) => {
    const s = String(v || '').trim();
    if (ALL[s]) return s;
    const byName = Object.values(ALL).find((x) => x.name.toLowerCase() === s.toLowerCase());
    return byName ? byName.id : s.replace(/\s+/g, ' ').slice(0, 40);
  };
  const api = { GROUPS, ALL, label, search, clean };
  if (typeof globalThis !== 'undefined') globalThis.BallastSkills = api;
})();
