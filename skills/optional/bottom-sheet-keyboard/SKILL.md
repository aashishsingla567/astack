---
name: bottom-sheet-keyboard
description: Bottom sheet keyboard avoidance rules for @gorhom/bottom-sheet. Load when building or fixing bottom sheets with TextInput to prevent keyboard overlap.
---

# bottom sheet keyboard rule

## problem

gorhom bottom sheet set `keyboardBehavior="interactive"` but plain `TextInput` not register with gorhom keyboard manager. keyboard cover input. sheet not resize.

## rule

**all text input inside bottom sheet must use `BottomSheetTextInput` (gorhom's, re-exported from `@financialist/ui-mobile`)**

never use:

- `TextInput` from `react-native`
- `Input` without `inputComponent={BottomSheetTextInput}`
- custom text input wrapper not based on `BottomSheetTextInput`

## fix patterns

### Input component

```tsx
import { BottomSheetTextInput } from "@financialist/ui-mobile";

<Input inputComponent={BottomSheetTextInput} {...rest} />;
```

### plain TextInput

```tsx
import { BottomSheetTextInput } from "@financialist/ui-mobile";

<BottomSheetTextInput {...rest} />;
```

### Field component

```tsx
import { BottomSheetTextInput } from "@financialist/ui-mobile";

<Field inputComponent={BottomSheetTextInput} {...rest} />;
```

### TextAreaField

`TextAreaField` wraps `Field`, so it takes the same `inputComponent` prop.

```tsx
import { BottomSheetTextInput } from "@financialist/ui-mobile";

<TextAreaField inputComponent={BottomSheetTextInput} {...rest} />;
```

## shared component export

`BottomSheetTextInput` re-exported from `@financialist/ui-mobile`. use that import in feature code.

## checklist before mark done

1. search sheet children for `TextInput`, `Input`, `Field`, `TextAreaField`
2. all must use `BottomSheetTextInput` or pass `inputComponent={BottomSheetTextInput}`
3. test on ios simulator - keyboard push sheet up, input visible
4. test on android - keyboard not cover input, sheet resize

## working patterns

- CancelSessionDialog: `inputComponent={BottomSheetTextInput}`
- CallbackRequestSheet: `inputComponent={BottomSheetTextInput}`
