---
name: overlays
description: Pick the right floating primitive (modal, sheet, confirm, dropdown, select, menu, tooltip) and keep dismissal, focus and stacking correct, instead of hand-building popups.
inspired-by:
  - dialog
  - light-dismiss-a-dialog
  - prevent-page-scroll-under-modal-dialog
  - menu
  - viewport-aware-dropdowns
  - position-aware-tooltips
  - hovercard
owners:
  - libs/ui/web/src/components/molecules/floating
  - libs/ui/web/src/components/molecules/floating/modalStack/modalStack.ts
  - libs/ui/web/src/hooks/useClickOutside.ts
  - libs/ui/web/src/hooks/useDropdownPosition.ts
  - libs/ui/web/src/hooks/useEscapeClose.ts
---

# Overlays

## When

Anything that floats above the page: a modal, a bottom sheet, a side panel, a
confirm step, a dropdown, a select, a menu, a tooltip.

## Use our primitive

All of these live in `libs/ui/web/src/components/molecules/floating/` and are
built on Radix, which portals them and closes them on Escape and outside
click. The modal ones (`ResponsiveModal`, `SlidingModal`, `ConfirmationModal`,
`DataModal`) also trap focus, lock scroll and return focus to the trigger.
`Dropdown`, `ActionMenu`, `ContextMenu` and `FloatingSidebar` are non-modal
(`modal={false}`): focus and scroll stay free, by design.

| Need                                                 | Use                                                        |
| ---------------------------------------------------- | ---------------------------------------------------------- |
| A dialog with content (forms, details)               | `ResponsiveModal` (bottom sheet below `md`/`lg`)           |
| "Are you sure?" before a destructive or final action | `ConfirmationModal` (`showConfirmAsDanger` for deletes)    |
| A side panel that slides in, batch editors           | `SlidingModal`                                             |
| A non-modal side panel next to the page              | `FloatingSidebar`                                          |
| A read-only data view in a panel                     | `DataModal`                                                |
| A menu of actions on a row or a button               | `ActionDropdownMenu` / `ContextActionsMenu` (`ActionMenu`) |
| Right-click menu                                     | `ContextMenu`                                              |
| Generic menu with a custom trigger                   | `Dropdown` (`triggerContent`, `header`)                    |
| Pick one or many from a list, filter chrome          | `SelectDropdown` (slots: `panelHeader`, `footer`)          |
| Native-like single select                            | `SelectListDropdown`                                       |
| Type to search, then pick                            | `SearchDropdown`, `SelectDropdownWithSearch`               |
| A hint on hover or focus                             | `Tooltip`; `TruncatedText` for clipped text                |

`web-ui` covers composing them through slots. Two modals open at once stack
through `modalStack` (`useModalStackLayer`); use the `z-*` theme tokens
(`z-modal`, `z-popover`, `z-above-modal` for a dropdown inside a modal), never
a raw `z-[9999]`.

## DO

- Give every modal a visible `title` or an `accessibleTitle`.
- Put draft state in a child of `ResponsiveModal` (see `web-ui` §8).
- Let the primitive restore focus to the trigger on close. If the trigger is
  removed (row deleted), move focus to a sensible neighbour.
- Use `ConfirmationModal` for destructive actions; make the confirm button
  say what happens ("Delete goal"), not "OK".
- A tooltip only repeats or explains; the same information must be reachable
  without hover (on touch there is no hover). Never put a link or button
  inside a tooltip; use a `Dropdown` or a popover-based primitive.
- Anything passed to a Radix `asChild` trigger forwards `ref` and spreads
  props (see `web-ui` §3).

## DON'T

- Don't use native `<dialog>`, the `popover` attribute or CSS anchor
  positioning. They duplicate what the primitives do, and the popover and
  anchor APIs are not on our browser floor.
- Don't hand-build a popup with `createPortal` plus `getBoundingClientRect`
  plus a document click listener. If no primitive fits, extend the closest
  one with an optional prop or slot, or use `useDropdownPosition`,
  `useClickOutside` and `useEscapeClose` from `@financialist/ui-web/hooks`.
- Don't lock scrolling yourself with `document.body.style.overflow`.
- Don't add `role="dialog"`, `aria-modal` or a focus trap by hand on top of a
  primitive.
- Don't open a modal from another modal's footer when a step inside the same
  modal would do.

## Browser support

All on our floor through Radix. Popover API and anchor positioning: not on the
floor (see [browser-support](browser-support.md)).

## Checks

- Keyboard: Tab reaches the trigger, Enter or Space opens, focus moves inside,
  Escape closes, focus returns to the trigger. `SelectListDropdown` is the
  exception: by default it leaves focus for the caller to move (PhoneInput's
  country pick moves it to the number field).
- Mobile width: `ResponsiveModal` renders as a bottom sheet and nothing is
  cut off behind the on-screen keyboard.
- Inside a modal, a dropdown panel is above the modal (`z-above-modal`).
