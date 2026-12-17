---
name: security
description: Embed third-party pages, talk to other windows, open links and render user or AI content without opening holes - iframe sandbox, postMessage origin checks, noopener, no raw HTML.
inspired-by:
  - security
  - validate-origins
  - sanitize-untrusted-html
  - secure-external-subresources
  - trusted-types
owners:
  - libs/ui/web/src/components/atoms/basic/SandboxedIframe/SandboxedIframe.tsx
  - libs/ui/web/src/kits/connectors/modals/AaConnectModal/index.tsx
  - libs/ui/web/src/kits/connectors/modals/MfCentralConsentModal/shared/MfCentralIframeStep.tsx
  - libs/ui/web/src/components/organisms/MarkdownRenderer/MarkdownRenderer.tsx
---

# Security

## When

Embedding another site in an `<iframe>`, sending or receiving `postMessage`,
opening a new window or tab, or rendering HTML or markdown that came from a
user, an API or an LLM. Families' financial data is on these pages; see "What
we protect" in the root `AGENTS.md`.

## Use our primitive

- Rendering markdown (chat replies, notes): `MarkdownRenderer`. It uses
  `react-markdown` with `remark-gfm` and no raw-HTML plugin, so HTML in the
  text is shown as text. Keep it that way.
- Receiving messages from an embedded flow: `AaConnectModal` accepts only
  messages whose `event.origin` is our own origin and whose data has
  `panVerified`. It does not check `event.source`, so follow the rules below,
  not that code.

## iframes

Embed a page only with `SandboxedIframe` from `@financialist/ui-web`
(`libs/ui/web/src/components/atoms/basic/SandboxedIframe/SandboxedIframe.tsx`).
It takes `src`, `title`, `className` and `ref`, and carries the sandbox (with
why each token is there), `referrerPolicy="strict-origin-when-cross-origin"`
and fullscreen. ESLint (`local-web-platform/no-raw-iframe`) reports a raw
`<iframe>` anywhere else.

- A flow that needs other sandbox tokens or an `allow` list changes the
  component, with the reason next to the token; never a raw `<iframe>`.
  Grant only what the flow needs, and never `allow-top-navigation*` unless
  the flow must leave the frame.
- Never put tokens or PII in the iframe `src` query string unless the
  provider requires it; they end up in logs and history.

## postMessage

- Receiving: check `event.origin` against the exact expected origin (and
  `event.source` when you know the frame), then validate the data's shape
  before using it. Ignore everything else.
- Sending: pass the exact target origin, never `"*"`.
- Remove the listener in the effect cleanup.

## Links and windows

- `window.open(url, "_blank", "noopener,noreferrer")`.
- External links that open a new tab: `target="_blank"` with
  `rel="noopener noreferrer"`, as `MarkdownRenderer` does.
- Build URLs with `new URL()` and `URLSearchParams`, not string
  concatenation; reject `javascript:` URLs from data.

## Browser storage

- Keep temporary UI state in React. Use `localStorage` for non-sensitive preferences that should survive reloads, such as dismissed tips. Decide whether each key belongs to a browser, an advisor or a family and whether logout should clear it.
- Use a cookie only when the server needs the value too or the browser must expire it at a specific time, such as midnight for a daily prompt. Document which requirement applies. Every matching request carries the cookie.
- Keep client records and financial data out of browser preferences. A blocked or full store must leave the page usable.

## DON'T

- Don't use `dangerouslySetInnerHTML` or assign `innerHTML` with any data
  that is not a constant in our code. If HTML from outside must be shown,
  stop and ask; sanitising is a reviewed decision.
- Don't add `rehype-raw` or similar to `MarkdownRenderer`.
- Don't load third-party scripts from a CDN in a page; add a dependency
  through pnpm. If a vendor script is unavoidable, it needs `integrity` and
  `crossOrigin="anonymous"`, and a review.
- Don't log, toast or send to analytics: PAN, account numbers, holdings,
  statements, OTPs or tokens.
- Don't store tokens or PII in `localStorage`.

## Browser support

All on our floor. `Element.setHTML()` (the Sanitizer API) is not; it doesn't
change the rule above.

## Checks

- Each embed is a `SandboxedIframe` with a real `title`, and the embedded
  flow still completes in the browser.
- Each `message` listener checks `event.origin` and the payload shape.
- No new `innerHTML` or `"*"` target origin (`dangerouslySetInnerHTML` is an ESLint error: `react/no-danger`).
