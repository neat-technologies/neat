---
name: design-system
description: "packages/web adopts the vendored jedorini component system (neatified shadcn / Base UI), skinned with the look ADR-283 sets: Figtree, rounded corners, black on black with panels told apart by their borders, a blue accent and a status colour set whose green is also the OBSERVED colour. React 18 / Next 14 stay. The dashboard migrates Tailwind v3 → v4 (a full-dashboard migration with a visual-regression pass) and stays on @base-ui/react (now ^1.6.0), the package the vendored jedorini source also uses — any 1.x API deltas handled in a compat pass (ADR-101)."
governs:
  - "packages/web/package.json"
  - "packages/web/tailwind.config.ts"
  - "packages/web/postcss.config.js"
  - "packages/web/app/globals.css"
  - "packages/web/app/components/ui/**"
adr: [ADR-099, ADR-062, ADR-101, ADR-283]
enforcement: [lint, review]
---

# Design-system contract

The GUI redo adopts a single vendored component system across `packages/web`: **jedorini** — a neatified shadcn / Base UI system. This contract locks the system's identity and the two migrations adopting it requires, and bounds the platform so the redo stays a *design* change rather than a framework jump.

## 1. The jedorini system

`packages/web` adopts jedorini's vendored components. The visual identity (ADR-283, which replaces the look ADR-099 set):

- **Figtree** is the typeface, for headings, body text and labels. Identifiers, paths, code and the canvas labels are set in the system monospace stack.
- **Rounded corners.** 8px for small controls, 10px for buttons and inputs, 12px for panels, 16px for large panels, and a pill for badges and chips.
- **Black on black.** Every surface has a black face on a black ground: the page, the rail, panels, popovers, and node faces on the canvas. A panel is told apart from its ground by its border, never by a lighter fill. A fill lighter than black is allowed only as an interaction state (hover, pressed, selected), or as the tint behind a status or accent colour.
- **A blue accent, `#5aa0ff`**, for the primary action, the focus ring, and the selected item in the nav.
- **A status colour set:** green `#37b24d` (good), amber `#d9a400` (warning), red `#f0544a` (bad) and purple `#a371f7` (agent). A status colour states a status. It is not decoration.
- **The green is also the OBSERVED colour.** The runtime layer on the canvas and in the lists, a healthy state and a passing check all use `#37b24d`. A gate condition may be green only when its status is `pass`.

The dashboard has one theme, black. There is no light theme and no lighter dark theme.

The components are vendored into `packages/web` (shadcn-style, copied into the tree under `app/components/ui/**`), not pulled as an external dependency.

## 2. React 18 / Next 14 stay

This redo does **not** take the React 19 / Next 15 jump. That is risk and churn that does not serve a design redo (React 19 carries real breaking changes), and the dashboard already mounts client-only via `dynamic({ ssr: false })` (ADR-062), so little of Next's SSR surface is in use — most of the reason to chase Next 15 does not apply.

Vendored jedorini components are verified **React-18-safe** as part of the vendor pass: no `use()`, no server actions. A component that depends on a React-19-only API is adapted to React 18 before it lands, or flagged.

## 3. Tailwind v3 → v4 is a full-dashboard migration

jedorini is built on Tailwind v4; `packages/web` is on Tailwind v3. The migration is **not a config swap** — v4's CSS-first config and breaking class / PostCSS changes touch **every existing styled component** in `packages/web`, not only the new jedorini ones. So:

- The migration carries a **visual-regression pass** over the existing dashboard — the same caution the Base UI version alignment gets (§4).
- It is the **heaviest step** of the redo and is **sequenced first**, so the rest of the redo builds on a stable foundation.
- If the cutover gets hairy, a fallback is vendoring jedorini's tokens/components in a way that coexists with v3 first, then doing the v4 cutover as its own step. Plan for it being real work either way.

The typeface, the radii, the accent and the status colours are expressed as Tailwind v4 theme tokens / CSS variables so the system is single-sourced.

## 4. Base UI stays on `@base-ui/react` (`^1.6.0`), shared with jedorini

Both `packages/web` and the vendored jedorini source import the same package, `@base-ui/react`; the dashboard tracks `^1.6.0`, the version jedorini targets. This is a **version alignment, not a package swap** (ADR-101).

Base UI's API moved across its `1.x` line (component names, prop shapes), so holding the dashboard at `^1.6.0` carries a **compat pass**: the version delta is confirmed at build time and any affected Base UI usages are adapted. Budget for it.

## What this contract does not cover

- **Per-component visual spec** — this contract locks the system (typeface, corners, surfaces, accent and status colours) and the two migrations, not the pixel design of any individual screen.
- **The canvas node/edge vocabulary** — shapes and provenance styles live with the canvas ([`canvas-layout.md`](./canvas-layout.md) and the graph rendering), though they draw from the same palette and use its green for OBSERVED.
- **The platform jump** — React 19 / Next 15 are explicitly out of scope (§2); revisiting them is a separate ADR.

## Authority

- **Dependencies + Tailwind/Base UI versions:** `packages/web/package.json`
- **Tailwind v4 config + tokens:** `packages/web/tailwind.config.ts`, `packages/web/app/globals.css`, `packages/web/postcss.config.js`
- **Vendored components:** `packages/web/app/components/ui/**`

## Enforcement

`it.todo` block in `contracts.test.ts` for ADR-099:

- `packages/web` is on Tailwind v4 (assert the v4 dependency + CSS-first config shape).
- React stays 18 and Next stays 14 (assert the pinned majors; no React 19 / Next 15).
- Base UI imports under `packages/web/` resolve to `@base-ui/react` (`^1.6.0`); no `@base-ui-components/react` import is introduced.
- The design tokens (Figtree, the radii, the accent `#5aa0ff`, the status colours and the OBSERVED green `#37b24d`) are single-sourced as theme tokens / CSS variables, not scattered literals.
- No panel, popover, rail or canvas node face is filled lighter than black (ADR-283).
- Vendored `ui/**` components carry no `use()` / server-action usage (React-18-safety regex scan).

Full rationale: [ADR-099](../decisions.md#adr-099--design-system-adoption-the-jedorini-component-system) for the component system and the migrations, and ADR-283 for the look.
