---
name: forms
description: Platform behaviour for form fields in our RHF + Yup forms - autofill tokens, mobile keyboards, when to show validation, and Enter that is safe for IME typing.
inspired-by:
  - forms
  - autofill-sign-in-form
  - autofill-address-form
  - validate-input-after-interaction
  - required-field-feedback
  - ime-safe-enter-submit
  - sms-otp-form
owners:
  - libs/ui/web/src/adapters/rhf
  - libs/ui/web/src/components/atoms/basic/Input.tsx
  - libs/ui/web/src/components/atoms/form/PhoneInput/PhoneInput.tsx
  - libs/ui/web/src/components/atoms/form/OTPInput/OTPInput.tsx
  - libs/ui/web/src/utils/keyboard.ts
---

# Forms

## When

Adding or changing a form field, a form's validation timing, or a keyboard
handler that submits or sends on Enter.

Schemas, `yupResolver` and error-message wiring are in `web-ui`
(`references/forms-and-modals.md`). This guide covers what the browser and
the user's device do with the field.

## Use our primitive

- Fields: `Input`, `TextArea`, `PhoneInput`, `NumberInput`, `DateInput`,
  `OTPInput` and the rest under `libs/ui/web/src/components/atoms/form/`.
- In RHF forms: the adapters in `libs/ui/web/src/adapters/rhf/`
  (`InputField`, `PhoneInputField`, `TextAreaField`, …). They pass
  `fieldState.error.message` to the field's `error` prop.
- `OTPInput` already sets `autoComplete="one-time-code"` and
  `inputMode="numeric"`; reuse it for any code entry.

## Autofill

`Input`, `TextArea` and `PhoneInput` default to `autoComplete="off"`, and the
caller's props win. For any field about the user, pass the real token so the
browser and password managers can fill it:

| Field                    | `autoComplete`                                   | Also                       |
| ------------------------ | ------------------------------------------------ | -------------------------- |
| Full name / first / last | `name` / `given-name` / `family-name`            |                            |
| Email                    | `email`                                          | `type="email"`             |
| Mobile number (no code)  | `tel-national`                                   | see below                  |
| Login OTP                | `one-time-code` (use `OTPInput`)                 |                            |
| Address lines, city, PIN | `address-line1`, `address-level2`, `postal-code` | PIN: `inputMode="numeric"` |
| Date of birth            | `bday`                                           |                            |
| Organisation, job title  | `organization`, `organization-title`             |                            |

Phone numbers go through `PhoneInput`, which fixes `inputMode` to `numeric`
(it is not a prop); pass only `autoComplete`. A plain `Input` for a phone
number takes `inputMode="tel"`.

Keep `off` for search boxes, comboboxes, grid cells, and fields about someone
other than the user (an advisor typing a client's details): autofill would put
the advisor's own data there.

## Mobile keyboards

- `inputMode`: `numeric` for digits-only codes and PINs, `decimal` for
  amounts, `tel` for a phone number in a plain `Input` (`PhoneInput` sets
  `numeric` itself), `email` for email. Keep `type="text"` with
  `inputMode="numeric"` for codes; `type="number"` drops leading zeros and
  adds a spinner.
- `enterKeyHint`: `search`, `send`, `next` or `done`, matching what Enter
  does in that field.

## When to show validation

- Errors appear after the user leaves a field or submits, not on page load
  and not on the first keystroke. New forms use RHF `mode: "onTouched"`
  (validates on blur, then live once the field has been touched).
- Existing forms use `mode: "onChange"`, which flags a field red while the
  user is still typing its first character. Moving one to `onTouched` changes
  when its errors appear, so do it as its own change, not inside an unrelated
  one. The Yup resolver is the same either way; `mode` only decides when it
  runs.
- On submit with errors, focus moves to the first invalid field (RHF's
  `shouldFocusError` default; don't turn it off).
- Mark required fields in the label, consistently for the whole form; don't
  rely on colour alone.

## IME-safe Enter

Users typing in Hindi, Japanese, Chinese or Korean confirm a word with Enter.
A handler that submits on any Enter sends half a word.

```tsx
onKeyDown={(event) => {
  if (event.key !== "Enter") return;
  if (isImeComposing(event)) return; // from @financialist/ui-web/utils
  event.preventDefault();
  send();
}}
```

Use the helper, never an inline check: Safari fires the Enter that confirms a
word after composition has ended, so `isComposing` is already `false` there
and only the IME key code (`KEY_CODE.IME_PROCESS`, 229) gives it away.
`isImeComposing` checks both and takes a React or a native keyboard event.

The same applies to Enter handlers on chat inputs, comment boxes and search
fields that act on Enter.

ESLint (`local-web-platform/ime-safe-enter`) reports an Enter handler on a text field
that does not call `isImeComposing`, when the handler is inline or a function
in the same file, and any inline `keyCode` / `which` compared with 229. A
handler passed in through props is not checked; guard it yourself.

## DON'T

- Don't set `autoComplete="new-password"` or a random string to suppress
  autofill on personal fields; use the right token or `off`.
- Don't block paste on any field (OTP, account numbers, confirm email).
- Don't validate with the `rules` prop on the adapters (see `web-ui`).
- Don't build a custom OTP or phone input; extend `OTPInput` or `PhoneInput`.

## Browser support

All of the above is on our floor. `:user-invalid` is not; RHF's `mode` gives
the same timing.

## Checks

- Each field about the user has an `autoComplete` token; others are `off` on
  purpose.
- Numeric fields open the numeric keypad on a phone.
- Typing in the field shows no error until blur; submitting an empty form
  focuses the first invalid field and shows its message.
- Every Enter handler returns early on `isImeComposing(event)`.
