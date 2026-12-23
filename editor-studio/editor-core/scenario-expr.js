(() => {
  const names = ['players', 'alive', 'avg_level', 'max_level', 'step_time'];
  // These names are provided only while mob_attack.damage is evaluated.
  const damageNames = ['target_hp', 'target_max_hp', 'target_hp_pct'];
  const operators = [
    ['||', 1], ['&&', 2], ['==', 3], ['!=', 3],
    ['<=', 4], ['>=', 4], ['<', 4], ['>', 4],
    ['+', 5], ['-', 5], ['*', 6], ['/', 6], ['%', 6]
  ];
  const limit = 2n ** 63n;
  const bound = value => value < -limit ? -limit : value >= limit ? limit - 1n : value;
  const asInt = value => Number(value < -2147483648n ? -2147483648n : value > 2147483647n ? 2147483647n : value);
  const boolean = value => value ? 1n : 0n;
  const defaultRandom = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

  function evaluate([op, ...args], ctx) {
    if (op === 'number') return args[0];
    if (op === 'name') return BigInt(ctx.names?.[args[0]] ?? 0);
    if (op === 'variable') {
      return BigInt(ctx.vars && Object.hasOwn(ctx.vars, args[0]) ? ctx.vars[args[0]] : 0);
    }
    // @tag: living + pending mobs of a group; hp(@tag): lowest health % (100 when unknown)
    if (op === 'tag') return BigInt(ctx.tags && Object.hasOwn(ctx.tags, args[0]) ? ctx.tags[args[0]] : 0);
    if (op === 'hp') return BigInt(ctx.hp && Object.hasOwn(ctx.hp, args[0]) ? ctx.hp[args[0]] : 100);
    const a = evaluate(args[0], ctx);
    switch (op) {
      case '||': return boolean(a || evaluate(args[1], ctx));
      case '&&': return boolean(a && evaluate(args[1], ctx));
      case 'neg': return bound(-a);
      case '!': return boolean(!a);
      case 'min': return args.slice(1).reduce((min, arg) => {
        const value = evaluate(arg, ctx);
        return value < min ? value : min;
      }, a);
      case 'max': return args.slice(1).reduce((max, arg) => {
        const value = evaluate(arg, ctx);
        return value > max ? value : max;
      }, a);
      case 'pct': {
        const percent = evaluate(args[1], ctx);
        return bound((a * percent) / 100n);
      }
    }
    const b = evaluate(args[1], ctx);
    switch (op) {
      case '+': return bound(a + b);
      case '-': return bound(a - b);
      case '*': return bound(a * b);
      case '/': return b ? bound(a / b) : 0n;
      case '%': return b ? a % b : 0n;
      case '==': return boolean(a === b);
      case '!=': return boolean(a !== b);
      case '<': return boolean(a < b);
      case '<=': return boolean(a <= b);
      case '>': return boolean(a > b);
      case '>=': return boolean(a >= b);
      case 'clamp': {
        const c = evaluate(args[2], ctx);
        const [low, high] = b <= c ? [b, c] : [c, b];
        return a < low ? low : a > high ? high : a;
      }
      case 'rand': {
        const [low, high] = a <= b ? [a, b] : [b, a];
        return BigInt((ctx.random ?? defaultRandom)(asInt(low), asInt(high)));
      }
    }
  }

  function parse(text, { allowEventValue = false, allowMobAttackDamage = false } = {}) {
    let pos = 0;
    const tags = new Set();
    const match = pattern => {
      const result = pattern.exec(text.slice(pos))?.[0];
      if (result !== undefined) pos += result.length;
      return result;
    };
    const skip = () => match(/^[ \t\r\n\f\v]*/);
    const consume = token => {
      skip();
      if (!text.startsWith(token, pos)) return false;
      pos += token.length;
      return true;
    };
    const tagName = () => {
      const tag = match(/^[a-zA-Z0-9_]+/);
      if (!tag) fail('Invalid tag');
      tags.add(tag);
      return tag;
    };
    const fail = (message, at = pos) => {
      throw Object.assign(new SyntaxError(`${message} at ${at}`), { pos: at, errorKey: message });
    };

    function expression(minimum, depth) {
      if (depth > 128) fail('Expression nested too deeply');
      let left = primary(depth);
      for (;;) {
        skip();
        const operator = operators.find(([token]) => text.startsWith(token, pos));
        if (!operator || operator[1] < minimum) return left;
        const [token, precedence] = operator;
        pos += token.length;
        left = [token, left, expression(precedence + 1, depth + 1)];
      }
    }

    function primary(depth) {
      if (consume('-')) return ['neg', expression(7, depth + 1)];
      if (consume('!')) return ['!', expression(7, depth + 1)];
      if (consume('(')) {
        const inner = expression(1, depth + 1);
        if (!consume(')')) fail("Expected ')'");
        return inner;
      }
      if (consume('${')) {
        const name = match(/^[a-zA-Z0-9_.]+/);
        if (!name || text[pos] !== '}') fail('Invalid variable');
        pos++;
        return ['variable', name];
      }
      if (consume('@')) return ['tag', tagName()];
      const number = match(/^\d+/);
      if (number) return ['number', bound(BigInt(number))];
      const start = pos;
      const name = match(/^[a-zA-Z_][a-zA-Z0-9_]*/);
      if (!name) fail('Expected a value');
      if (!consume('(')) {
        if (!names.includes(name) && !(allowEventValue && name === 'event_value') && !(allowMobAttackDamage && damageNames.includes(name))) fail('Unknown name', start);
        return ['name', name];
      }
      if (name === 'hp') {
        skip();
        if (!consume('@')) fail('Expected @tag');
        const tag = tagName();
        if (!consume(')')) fail("Expected ')'");
        return ['hp', tag];
      }
      if (!['min', 'max', 'clamp', 'rand', 'pct'].includes(name)) fail('Unknown function', start);
      const args = [];
      if (!consume(')')) {
        do args.push(expression(1, depth + 1)); while (consume(','));
        if (!consume(')')) fail("Expected ')'");
      }
      if (args.length < 2 || (name === 'clamp' && args.length !== 3) || ((name === 'rand' || name === 'pct') && args.length !== 2)) {
        fail('Wrong argument count', start);
      }
      return [name, ...args];
    }

    try {
      if (typeof text !== 'string') fail('Expected an expression');
      if (text.length > 4096) fail('Expression too long');
      const root = expression(1, 0);
      skip();
      if (pos !== text.length) fail('Unexpected text');
      return { ok: true, error: null, pos: null, tags: [...tags], eval: (ctx = {}) => asInt(evaluate(root, ctx)) };
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return { ok: false, error: error.message, errorKey: error.errorKey, pos: error.pos };
    }
  }

  const root = typeof window === 'undefined' ? globalThis : window;
  root.EditorCore ??= {};
  root.EditorCore.ScenarioExpr = { parse, functions: ['min', 'max', 'clamp', 'rand', 'pct', 'hp'], names, damageNames };
})();
