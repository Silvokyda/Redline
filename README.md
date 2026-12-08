# Redline

Redline is a Chrome extension for reviewing and improving live web pages. Swarm Rebuild's animated cursor engine recreates the page on a canvas, then Redline can audit and redesign the live page with Claude or OpenAI.

## Install locally

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Choose **Load unpacked** and select this folder.
3. Open a regular website and click the Redline toolbar icon.
4. Keep **Auto-scroll** enabled to follow the cursor scan down the page, or turn it off to scan the current screen. If you turn it off during a full-page scan, Redline pauses there; turn it back on to restart the full scan.
5. Choose **Redesign** to open the live-page editor. Quick fixes work locally; AI redesigns need a provider key in **Options**.

## Redline Studio

**Redesign in Studio** rebuilds the page as a new design instead of restyling it in place:

- Redline captures a full-page screenshot and reads the page as ordered sections, each with its real headings, text, images, icons, links, buttons, and form fields.
- A planning call sets a design system (colors, fonts, type scale, radii, spacing, width) and picks a layout and brief for every section.
- Section agents then build each section in fresh HTML and CSS, three at a time. They place the original content by reference, so paragraph text, link targets, and images stay exactly as they were; only headings, buttons, and labels may be reworded.
- Results appear on a Figma-style canvas with Original, Desktop, and Mobile artboards. Pan with scroll or Space + drag, zoom with Ctrl + scroll, select a section from the canvas or the Layers panel, edit color tokens live, and regenerate any section with your own instruction.
- Edit the design directly, like in Figma. Click any element in a Desktop or Mobile frame (or in the element tree under its section in Layers) to select it, and double-click or press Enter to edit its text in place. The inspector changes text, link, alt text, fill and text color (any color or a design token), font size, weight, line height, alignment, padding, margin, gap, direction, width, radius, border, opacity, and shadow. Duplicate (Ctrl + D), delete (Delete), reorder (Alt + ↑ / ↓), select the parent (Esc), and undo or redo (Ctrl + Z / Ctrl + Shift + Z). Edits carry into the export.
- Checks list unplaced links or fields, copy changes, and text colors corrected to keep 4.5:1 contrast. **Export HTML** downloads a standalone page; **Copy HTML** copies it.

AI output is sanitized before it is shown: no scripts, event handlers, iframes, external URLs, or fixed positioning, and each section's CSS is scoped to that section. The live page itself is not changed by Studio.

## Product design features

- Audit contrast, body text, line lengths, heading structure, image descriptions, and tap targets.
- Ask for page-level and section-level changes to hierarchy, layout, type, spacing, colors, and short copy.
- Pick a built-in or installed design skill. Skill instructions are passed as provider-neutral prompt text, so the same skills work with Anthropic and OpenAI.
- Install a public Markdown design skill from a GitHub file link; built-in skills can link back to their source.
- Generate responsive layout rules and use **Preview phone** to inspect a static copy at several common phone CSS viewport sizes.
- Auto-scroll with the cursor crew as changes are animated. Text that already matches is left alone instead of being deleted and retyped.
- Rescan after redesign, ask the selected AI provider for a visual review, apply a bounded number of small repairs when needed, and show provider-reported token usage.
- Compare before and after, undo the edits, export CSS or a stitched full-page PNG, or copy a framework-neutral implementation brief for a coding assistant.
- Turn on soft scan sounds after the scan begins; audio starts only from that click.

## Privacy

Quick fixes and page scanning stay in the browser. For an AI redesign and its review, or a Studio redesign, Redline sends screenshots, selected page details and text, prompt direction, and chosen design-skill instructions to the provider configured in Options. GitHub skill links are fetched from public `raw.githubusercontent.com` files. The provider key is stored in this browser's extension storage and sent to that provider for requests.

## Source layout

- `swarm-engine.js` is the locally integrated Swarm Rebuild visual engine. It is based on Dhvanil Patel's Swarm Rebuild and uses cursor motion design by Joel Califa, with Joel's permission. Redline's Options page includes the in-extension attribution.
- The toolbar action starts the Swarm animation; **Redesign with AI** closes the canvas and opens Redline's live-page editor.
- `content.js` provides the live design audit, editor, mobile preview, and CSS export.
- `redline-studio.js` provides Redline Studio: section extraction, the canvas workspace, sanitizing, and HTML export.
- `redline-background.js` connects the selected AI provider and manages local settings.

This working copy is for local use. Keep the Swarm attribution visible in the extension UI.

## Attribution

Cursor rebuild based on [Swarm Rebuild by Dhvanil Patel](https://github.com/DhvanilPatel/swarm-cursors); cursor motion design by Joel Califa, used with permission.
