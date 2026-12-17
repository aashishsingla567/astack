# Forms and modals

Paths are relative to `lib/src/javascript/`.

## Validation: Yup schema, not `rules`

The RHF adapters in `libs/ui/web/src/adapters/rhf/` (`InputField`,
`TextAreaField`, `DateInputField`, ...) accept a `rules` prop, but forms in
this repo validate with a Yup schema. Do not pass `rules`.

- Put the schema in `schema.ts` beside the form and derive the form type from
  it with `yup.InferType`.
- `useForm({ resolver: yupResolver(schema), ... })`.
- Reuse the shared pieces in
  `apps/advisor-portal/src/components/Forms/BaseSchemas.ts` before writing a
  new numeric, remarks or income schema. The existing forms under
  `apps/advisor-portal/src/components/Forms/*/schema.ts` show the pattern.

```ts
// schema.ts
import * as yup from "yup";

export const addTaskSchema = yup.object({
  description: yup.string().required("Description is required").max(420),
  dueDate: yup.string().required("Due date is required"),
});

export type AddTaskFormData = yup.InferType<typeof addTaskSchema>;
```

## Error UX: never a silent invalid state

- Red border or `aria-invalid` only together with a visible message linked by
  `aria-describedby`. `Input`, `TextArea` and `DateInput` wire this from
  `error` (and `Input` from `helperText`); pass `error`, don't wire ARIA in
  the caller.
- An internal validation code (for example DateInput's `"minDate"`) must map
  to helper text, never drive border-only styling.
- An adapter whose RHF field is invalid but has an empty `error.message` must
  still show a fallback message, or submit gets stuck with no visible cue.
- One message channel: the explicit (RHF/Yup) message wins, else the mapped
  internal code.
- Disabling out-of-range calendar days is fine; a committed out-of-range value
  still needs text.

For dates, use the helpers in
`libs/ui/web/src/components/atoms/form/DateInput/utils.ts`:
`resolveDisplayedDateError(explicitError, internalCode)` inside DateInput and
`resolveRhfDateFieldError({ message, invalid })` in `DateInputField`. Do not
go back to `fieldResponse.error || error` for styling.

## Modal draft state

Modal owners are often always mounted (`<EditModal isOpen={show} />`), so
state on them survives close and reopen. Parents also pass inline
`initialValues={{ ... }}` with a new identity every render.

Keep local draft state in a child of `ResponsiveModal`. Its children render
inside Radix `Dialog.Content`, which unmounts while closed, so the child
remounts on each open and `useState(initial)` reseeds without an effect.

```tsx
export function EditModal({ isOpen, onClose, initialValues }: Props) {
  return (
    <ResponsiveModal isOpen={isOpen} onClose={onClose}>
      <EditModalDraft initialValues={initialValues} onClose={onClose} />
    </ResponsiveModal>
  );
}

function EditModalDraft({ initialValues, onClose }: DraftProps) {
  const [value, setValue] = useState(initialValues.value);
  // ...
}
```

- No `useState` or dropdown hooks on `EditModal` itself.
- `key={rowId}` on the draft is fine for switching rows without closing; do
  not key by the field being edited.
- Never seed with an effect: `useEffect(() => setDraft(initialValues),
[initialValues])` resets mid-edit on every parent render, and
  `[isOpen]` deps hide the same bug.
- Fully controlled RHF fields (`Controller` / `setValue`) need no local draft.

Example in the tree:
`apps/advisor-portal/src/components/Forms/Goal/subForm/General/LinkedAssets/EditModal.tsx`.
