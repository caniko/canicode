export interface ParsedCliArgs {
  readonly flags: Record<string, string | null>;
  readonly positionals: string[];
}

export interface ParseCliArgsOptions {
  readonly booleanFlags?: readonly string[];
  /** Flags that always take the next token as their value, even one starting with `--`. */
  readonly valueFlags?: readonly string[];
}

export function tokenizeCliArgs(args?: string): ReadonlyArray<string> {
  const input = args;
  if (!input) return [];

  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let quoted = false;

  for (let index = 0; index < input.length; index++) {
    const char = input[index];
    if (char === undefined) continue;

    if (quote) {
      if (char === quote) {
        quote = undefined;
        quoted = true;
      } else if (char === "\\" && quote === '"') {
        const next = input[index + 1];
        if (next !== undefined && ['"', "\\", "$", "`"].includes(next)) {
          current += next;
          index++;
        } else {
          current += char;
        }
      } else {
        current += char;
      }
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      quoted = true;
    } else if (/[ \t\n\r\f\v]/.test(char)) {
      if (current || quoted) {
        tokens.push(current);
        current = "";
        quoted = false;
      }
    } else if (char === "\\") {
      const next = input[index + 1];
      if (next !== undefined && /[\s'"]/.test(next)) {
        current += next;
        index++;
      } else {
        current += char;
      }
    } else {
      current += char;
    }
  }

  if (current || quoted) tokens.push(current);
  return tokens;
}

export function parseCliArgs(
  args: string | readonly string[],
  options?: ParseCliArgsOptions,
): ParsedCliArgs {
  const tokens = typeof args === "string" ? tokenizeCliArgs(args) : Array.from(args);
  const booleanSet = options?.booleanFlags ? new Set(options.booleanFlags) : undefined;
  const valueSet = options?.valueFlags ? new Set(options.valueFlags) : undefined;

  const flags: Record<string, string | null> = {};
  const positionals: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;

    if (token === "--") {
      positionals.push(...tokens.slice(i + 1));
      break;
    }

    if (token.startsWith("--")) {
      const rest = token.slice(2);

      const eqIndex = rest.indexOf("=");
      if (eqIndex !== -1) {
        flags[rest.slice(0, eqIndex)] = rest.slice(eqIndex + 1);
        continue;
      }

      if (booleanSet?.has(rest)) {
        flags[rest] = null;
        continue;
      }

      const next = tokens[i + 1];
      if (next !== undefined && (valueSet?.has(rest) || !next.startsWith("--"))) {
        flags[rest] = next;
        i++;
      } else {
        flags[rest] = null;
      }
    } else {
      positionals.push(token);
    }
  }

  return { flags, positionals };
}

/** Effect CLI string flags require a value; encode an omitted optional value as empty. */
export function normalizeOptionalFlagValue(
  args: readonly string[],
  flag: string,
): readonly string[] {
  const operands = args.indexOf("--");
  const end = operands === -1 ? args.length : operands;
  const needsValue = (index: number) =>
    args[index] === flag && (index + 1 === end || args[index + 1]?.startsWith("-"));
  const first = args.findIndex((_, index) => index < end && needsValue(index));
  if (first === -1) return args;
  const normalized = args.slice(0, first);
  for (let index = first; index < end; index++) {
    normalized.push(needsValue(index) ? `${flag}=` : args[index]!);
  }
  if (operands !== -1) normalized.push(...args.slice(end));
  return normalized;
}
