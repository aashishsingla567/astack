// Minimal runtime schemas for JSON that crosses a boundary: files on disk, CLI input,
// GitHub responses and values sent from the browser. Each check verifies the value
// it narrows; it never transforms it, so unknown extra fields survive a round trip.

export interface Check<T> {
  /** First problem found, as `path: reason`, or null when the value matches. */
  readonly issue: (value: unknown, at: string) => string | null;
  readonly is: (value: unknown) => value is T;
}
export interface OptionalCheck<T> extends Check<T | undefined> {
  readonly optional: true;
}
export type Infer<C> = C extends Check<infer T> ? T : never;

export function check<T>(issue: (value: unknown, at: string) => string | null): Check<T> {
  return { issue, is: (value: unknown): value is T => issue(value, "value") === null };
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const unknownValue: Check<unknown> = check<unknown>(() => null);
export const string: Check<string> = check<string>((v, at) =>
  typeof v === "string" ? null : `${at}: expected a string`,
);
export const number: Check<number> = check<number>((v, at) =>
  typeof v === "number" && Number.isFinite(v) ? null : `${at}: expected a finite number`,
);
export const integer: Check<number> = check<number>((v, at) =>
  Number.isInteger(v) ? null : `${at}: expected an integer`,
);
export const boolean: Check<boolean> = check<boolean>((v, at) =>
  typeof v === "boolean" ? null : `${at}: expected true or false`,
);
export const positiveInteger: Check<number> = check<number>((v, at) =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? null : `${at}: expected a positive integer`,
);
export const nonNegativeInteger: Check<number> = check<number>((v, at) =>
  typeof v === "number" && Number.isInteger(v) && v >= 0
    ? null
    : `${at}: expected a whole number of 0 or more`,
);

export function literal<const T extends string | number | boolean | null>(
  ...values: T[]
): Check<T> {
  return check<T>((v, at) =>
    values.some((allowed) => allowed === v)
      ? null
      : `${at}: expected ${values.map((x) => JSON.stringify(x)).join(" or ")}`,
  );
}

export function optional<T>(inner: Check<T>): OptionalCheck<T> {
  return {
    ...check<T | undefined>((v, at) => (v === undefined ? null : inner.issue(v, at))),
    optional: true,
  };
}

export function nullable<T>(inner: Check<T>): Check<T | null> {
  return check<T | null>((v, at) => (v === null ? null : inner.issue(v, at)));
}

export function union<const T extends readonly [Check<unknown>, ...Check<unknown>[]]>(
  ...checks: T
): Check<Infer<T[number]>> {
  return check<Infer<T[number]>>((v, at) => {
    let first: string | null = null;
    for (const branch of checks) {
      const problem = branch.issue(v, at);
      if (problem === null) return null;
      first ??= problem;
    }
    return first ?? `${at}: no union branch matched`;
  });
}

export function array<T>(item: Check<T>, { max }: { max?: number } = {}): Check<T[]> {
  return check<T[]>((v, at) => {
    if (!Array.isArray(v)) return `${at}: expected an array`;
    if (max !== undefined && v.length > max) return `${at}: more than ${max} items`;
    for (const [index, entry] of v.entries()) {
      const problem = item.issue(entry, `${at}[${index}]`);
      if (problem !== null) return problem;
    }
    return null;
  });
}

export function dictionary<T>(value: Check<T>): Check<Record<string, T>> {
  return check<Record<string, T>>((v, at) => {
    if (!isRecord(v)) return `${at}: expected an object`;
    for (const [key, entry] of Object.entries(v)) {
      const problem = value.issue(entry, `${at}.${key}`);
      if (problem !== null) return problem;
    }
    return null;
  });
}

export const isStringArray: (value: unknown) => value is string[] = array(string).is;
export const isStringRecord: (value: unknown) => value is Record<string, string> =
  dictionary(string).is;

type Shape = Record<string, Check<unknown>>;
type OptionalKeys<S extends Shape> = {
  [K in keyof S]: S[K] extends OptionalCheck<unknown> ? K : never;
}[keyof S];
type Flatten<T> = { [K in keyof T]: T[K] } & {};
export type ObjectOf<S extends Shape> = Flatten<
  { [K in Exclude<keyof S, OptionalKeys<S>>]: Infer<S[K]> } & {
    [K in OptionalKeys<S>]?: Infer<S[K]>;
  }
>;

export function object<S extends Shape>(shape: S): Check<ObjectOf<S>> {
  return check<ObjectOf<S>>((v, at) => {
    if (!isRecord(v)) return `${at}: expected an object`;
    for (const [key, field] of Object.entries(shape)) {
      const problem = field.issue(v[key], `${at}.${key}`);
      if (problem !== null) return problem;
    }
    return null;
  });
}

/** Like object(), but rejects keys the shape does not declare. */
export function strictObject<S extends Shape>(shape: S): Check<ObjectOf<S>> {
  const base = object(shape);
  return check<ObjectOf<S>>((v, at) => {
    const problem = base.issue(v, at);
    if (problem !== null || !isRecord(v)) return problem;
    const extra = Object.keys(v).find((key) => !Object.hasOwn(shape, key));
    return extra === undefined ? null : `${at}.${extra}: unknown key`;
  });
}

export class SchemaError extends Error {
  override name = "SchemaError";
}

/** Returns the value narrowed to T, or throws naming the first mismatch. */
export function parse<T>(schema: Check<T>, value: unknown, what: string): T {
  if (schema.is(value)) return value;
  throw new SchemaError(`Invalid ${what}: ${schema.issue(value, what) ?? "unknown mismatch"}`);
}

export const parseJSONText = (text: string): unknown => JSON.parse(text);

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
