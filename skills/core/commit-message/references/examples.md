# Commit message examples

Compare these examples against the rules in [SKILL.md](../SKILL.md).

## Passing examples

### Feature with scope

```text
feat(install): add --doctor flag for package checks

Run bun run doctor inside each directory under packages/ after linking
selected skills so missing CLI tools fail before use.
```

### Focused bug fix without body

```text
fix(schemas): reject unquoted colon-space in frontmatter
```

### Breaking change footer

```text
refactor(cli): require --root directory argument

BREAKING CHANGE: Pass --root <dir> before target arguments instead of
relying on positional root overrides.
```

## Failing examples

### Past tense and trailing period

```text
Added manifest sync script.
```

Use imperative mood and omit the trailing period:

```text
feat(sync): add manifest sync script
```

### Vague subject with no signal

```text
chore: update files
```

Name the concrete change and affected scope:

```text
chore(ci): pin setup-bun action to commit SHA
```
