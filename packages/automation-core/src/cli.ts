export function parseFlags(args: string[]) {
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg) continue;
    if (!arg.startsWith("--")) throw new Error(`Unexpected positional argument ${arg}`);
    const key = arg.slice(2);
    if (Object.hasOwn(flags, key)) throw new Error(`Duplicate option --${key}`);
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }

  const needed = (name: string): string => {
    const value = flags[name];
    if (typeof value !== "string") throw new Error(`--${name} is required`);
    return value;
  };

  const optionalFlag = (name: string): string | undefined => {
    const value = flags[name];
    if (value === undefined) return undefined;
    if (typeof value !== "string") throw new Error(`--${name} requires a value`);
    return value;
  };

  return { flags, needed, optionalFlag };
}

export const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
