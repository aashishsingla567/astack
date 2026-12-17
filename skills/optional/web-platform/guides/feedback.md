---
name: feedback
description: Tell the user what happened in a way screen readers also get - toast vs inline error vs alert, live regions, loading, progress and status.
inspired-by:
  - accessible-error-announcement
  - persistent-toast-notifications
  - progress
  - spinner
  - accessible-generated-content
owners:
  - libs/ui/web/src/components/atoms/feedback/AppToaster/AppToaster.tsx
  - apps/advisor-portal/src/providers/RootProviders.tsx
  - apps/user-portal/src/providers/RootProviders.tsx
  - libs/ui/web/src/components/atoms/feedback/Alert/Alert.tsx
  - libs/ui/web/src/components/atoms/feedback/Spinner.tsx
  - libs/ui/web/src/components/atoms/basic/ProgressBar.tsx
---

# Feedback

## When

Telling the user that something succeeded, failed, is loading or is in
progress, or announcing content that changed without a page navigation
(chat replies, filtered result counts, saved states).

## Use our primitive

| Situation                                                   | Use                                                                                                   |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| A background action finished ("Goal saved")                 | `toast.success` from `sonner`, shown by `AppToaster` (mounted once in each app's `RootProviders.tsx`) |
| A background action failed and retrying is the only fix     | `toast.error`, with what failed and what to do                                                        |
| A field is wrong                                            | the field's `error` prop (see [forms](forms.md)), never a toast                                       |
| A form or section failed and needs the user to read and act | `Alert` (has `role="alert"`) placed next to the form                                                  |
| Something is loading inside a region                        | `Spinner` (has `role="status"`) or a skeleton (`skeleton-loading` skill)                              |
| Progress through known steps or a known amount              | `ProgressBar`, `CircularProgress`                                                                     |

## DO

- Write the message as the outcome plus the next step: "Couldn't upload the
  statement. Check the file type and size, then try again."
- Keep important failures on screen until the user acts: an `Alert` next to
  the thing that failed, not only a toast that disappears.
- Announce content that changes in place with a polite live region on a
  container that is already in the DOM before the change:
  `<div aria-live="polite">{resultCount} results</div>`. Use
  `role="status"` for status text and `role="alert"` only for errors that
  need attention now.
- `Spinner` always announces "Loading" (`role="status"`, fixed label). For a
  more specific announcement, set `aria-busy="true"` on the region and put the
  text in a `role="status"` element. Remove the spinner when done.
- A progress bar the user needs to read is a `progressbar` with a name and
  value: pass `label` to `ProgressBar` ("Goal funded"). Leave `label` out
  only when the value is already shown as text next to the bar; the bar is
  then decorative (`aria-hidden`). `mode="stacked"` is always decorative and
  takes no `label`: show each segment's value as text beside it.

## DON'T

- Don't mount another `<Toaster>` or pass per-app toast styles; change
  `AppToaster` so both apps stay the same.
- Don't use a toast for validation errors, or as the only place a blocking
  error appears.
- Don't toast on every successful keystroke-level save; show a quiet "Saved"
  status in place instead.
- Don't add `aria-live` to a container you mount at the same time as its
  text; screen readers announce changes, not first renders.
- Don't use `role="alert"` for success messages.
- Don't show a spinner for under about 300 ms; render the result or a
  skeleton.

## Browser support

All on our floor.

## Checks

- With VoiceOver (macOS: Cmd+F5) or NVDA, the change is announced once.
- Every error tells the user what to do next.
- No validation error is shown only as a toast.
