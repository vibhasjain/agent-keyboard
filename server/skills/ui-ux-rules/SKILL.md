---
name: ui-ux-rules
description: UX rules and a pre-delivery checklist (accessibility, touch targets, layout, type and colour, motion, forms, navigation) for reviewing or building any UI. Use with frontend-design whenever a change affects how a page looks, reads, moves or is interacted with, and before shipping a visual change.
---

# ui-ux-rules

The rule set and checklist from the MIT-licensed [UI UX Pro Max](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill)
skill (see `LICENSE`), without its search tool and generated "design systems". Aesthetic direction comes from
`frontend-design` and the site's own style; these rules are the floor every change must clear.

Check categories in priority order. The full rules (141, each with a slug and rationale) are in
`references/quick-reference.md`; read the sections your change touches, not the whole file every time.

1. **Accessibility** (critical): text contrast at least 4.5:1 (3:1 for large text), alt text, keyboard reachable, visible focus, labels on icon-only buttons.
2. **Touch and interaction** (critical): targets at least 44x44 px with 8 px between them, loading feedback, nothing that works only on hover.
3. **Performance**: WebP/AVIF, lazy images, reserved space so the layout doesn't shift.
4. **Style**: consistent with the site; SVG icons, never emoji as icons.
5. **Layout**: mobile first, no horizontal scroll, never disable zoom (`user-scalable=no`, `maximum-scale=1`), inputs at 16 px so iOS doesn't zoom.
6. **Type and colour**: 16 px body, line height about 1.5, no gray-on-gray, colours from the site's tokens.
7. **Motion**: purposeful, 150-300 ms for UI, transform/opacity only, honours `prefers-reduced-motion`.
8. **Forms**: visible labels (not placeholder-only), errors next to the field, helper text.
9. **Navigation**: predictable back, deep links work.
10. **Charts**: legends and tooltips, never colour alone (see also `dataviz` if installed).

Before delivering, run the Pre-Delivery Checklist at the end of `references/pro-rules.md` (written for app UI;
skip the native-only items on a website), then check the change with the accessibility step of `verify-in-browser`.
Skip the checklist lines about the original skill's search runs; this copy doesn't include its search tool.
