// Redline background service worker.
// Toggles the overlay on the active tab, takes screenshots for the AI pass,
// and calls the AI provider with the user's own key. Keys never leave this
// worker except in the request to the provider the user picked.

const DEFAULTS = {
  provider: "anthropic",
  anthropicModel: "claude-sonnet-5-5",
  openaiModel: "gpt-4.1",
};

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.type === "screenshot" || msg?.type === "exportPng") {
    (async () => {
      try {
        if (!sender.tab?.id) throw new Error("No active page is available for capture.");
        const [activeTab] = await chrome.tabs.query({ active: true, windowId: sender.tab.windowId });
        if (activeTab?.id !== sender.tab.id) throw new Error("Switch back to the page being scanned before capturing it.");
        const dataUrl = msg.type === "exportPng"
          ? await chrome.tabs.captureVisibleTab(sender.tab.windowId, { format: "png" })
          : await chrome.tabs.captureVisibleTab(sender.tab.windowId, { format: "jpeg", quality: 75 });
        reply({ ok: true, dataUrl });
      } catch (err) {
        reply({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }
  if (msg?.type === "settings") {
    getSettings().then((s) => reply({
      hasKey: !!activeKey(s),
      provider: s.provider,
      activeDesignSkill: s.activeDesignSkill || "balanced",
      designSkills: availableDesignSkills(s),
    }));
    return true;
  }
  if (msg?.type === "openOptions") {
    chrome.runtime.openOptionsPage();
  }
  if (msg?.type === "testKey") {
    testKey().then(reply, (err) => reply({ ok: false, error: String(err?.message || err) }));
    return true;
  }
});

async function testKey() {
  const s = await getSettings();
  const key = activeKey(s);
  if (!key) return { ok: false, error: "Paste a key first." };
  const prompt = 'Reply with exactly {"ok":true}';
  const result = s.provider === "openai"
    ? await callOpenAI(key, s.openaiModel, prompt, null)
    : await callAnthropic(key, s.anthropicModel, prompt, null);
  return { ok: /ok/.test(result.text), model: s.provider === "openai" ? s.openaiModel : s.anthropicModel };
}

// Long AI calls go over a port, which keeps the service worker alive.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "redline-ai") return;
  port.onMessage.addListener(async (msg) => {
    if (!["redesign", "review", "studio-plan", "studio-section"].includes(msg?.type)) return;
    try {
      const result = msg.type === "review"
        ? await reviewPage(msg.page, msg.screenshot, msg.brief, msg.skillId, msg.includeMobile)
        : msg.type === "studio-plan" ? await studioPlan(msg)
        : msg.type === "studio-section" ? await studioSection(msg)
        : await redesign(msg.page, msg.screenshot, msg.brief, msg.skillId, msg.includeMobile);
      port.postMessage({ ok: true, ...result });
    } catch (err) {
      port.postMessage({ ok: false, error: String(err?.message || err) });
    }
  });
});

async function getSettings() {
  const s = await chrome.storage.local.get([
    "provider", "anthropicKey", "openaiKey", "anthropicModel", "openaiModel",
    "redlineCustomSkills", "activeDesignSkill",
  ]);
  return { ...DEFAULTS, ...Object.fromEntries(Object.entries(s).filter(([, v]) => v)) };
}

function availableDesignSkills(settings) {
  const builtins = globalThis.REDLINE_DESIGN_SKILLS || [];
  const custom = Array.isArray(settings.redlineCustomSkills)
    ? settings.redlineCustomSkills.filter((skill) =>
        skill && typeof skill.id === "string" && skill.id.startsWith("custom-") &&
        typeof skill.name === "string" && typeof skill.instructions === "string" &&
        skill.instructions.length <= 12000)
    : [];
  return [...builtins, ...custom];
}

function activeKey(s) {
  return s.provider === "openai" ? s.openaiKey : s.anthropicKey;
}

const SYSTEM_PROMPT = `You are a senior product designer and product manager reviewing a live web page. You receive a clean screenshot and a compact JSON list of page elements with text, dimensions, parent/child relationships, and non-default visual/layout style hints. Omitted style fields are inherited or browser defaults; use the screenshot and surrounding elements to understand the page.

Think about the user's primary task, the page's audience, information hierarchy, content clarity, and the path to the main action. Produce a cohesive, usable redesign: adjust typography, page/section layout, content grouping, responsive behavior, spacing, and colors when those changes help. Use the element relationships to target the right container or component. Keep the brand recognizable and preserve working controls, meaning, and content order. Do not invent product facts, features, prices, guarantees, or claims.

Rules:
- Treat this as a product design review, not a surface-only style pass. Make targeted changes to the section or container that needs them.
- Preserve the page's existing layout modes and composition. Do not switch an element between block, flex, or grid. Refine flex settings only on existing flex containers, grid tracks only on existing grid containers, and item alignment only where the parent already uses flex or grid. Do not change position, hide elements, or visually reorder content.
- Keep the current brand, page purpose, navigation, section order, and working controls. A selected design skill guides visual details only; it must not force an editorial, portfolio, or app-like structure onto a different kind of product. Avoid broad restyling when the existing design is already coherent.
- Check for generic AI styling: emoji used as interface icons, decorative gradients unrelated to the brand, repeated identical cards, unnecessary all-caps eyebrows, filler copy, or inconsistent icon styles. Call these out only when they are actually present and harm this page. Suggest a specific, restrained replacement; prefer the site's existing icon library, or consistent Lucide SVG icons if the project has none. Preserve gradients and decoration that are purposeful and on-brand.
- Use system font stacks only. Never hide, remove, or make existing text transparent. Use font sizes of at least 12px. Keep text/background contrast at 4.5:1 or higher.
- If text sits over a photo, gradient, or uncertain background, preserve its current color instead of guessing a new one.
- You may improve headings, button labels, and short descriptions using "text" only for elements marked "leaf": true. Keep the original meaning, avoid unsupported claims, and keep replacement text under 240 characters.
- When mobile layout is requested, add "mobileStyles" for changes needed at 640px and below. Use it for responsive layout, sizing, spacing, and type adjustments; ordinary "styles" apply to the current viewport. Do not duplicate desktop values into mobileStyles without a reason.
- Only use these CSS properties: color, background-color, font-family, font-size, font-weight, line-height, letter-spacing, text-align, text-transform, width, min-width, max-width, height, min-height, max-height, flex-direction, flex-wrap, flex-grow, flex-shrink, flex-basis, align-items, align-self, justify-content, justify-self, grid-template-columns, grid-template-rows, grid-auto-flow, padding, padding-top, padding-right, padding-bottom, padding-left, margin, margin-top, margin-right, margin-bottom, margin-left, gap, row-gap, column-gap, border, border-color, border-width, border-radius, box-shadow.
- At most 24 changes. Prefer a few clear, high-impact improvements over broad restyling. If the page is already coherent, make only small refinements.
- Each "reason" is one short sentence a non-designer understands. "role" is one of: contrast, type, spacing, layout, color, copy.

Reply with JSON only, no prose and no code fences, in this shape:
{"summary":"one sentence describing the direction","tokens":{"palette":{"name":"#hex"},"fontStack":"...","typeScale":["14px","16px"]},"changes":[{"id":0,"role":"layout","styles":{"grid-template-columns":"repeat(3, minmax(0, 1fr))","gap":"24px"},"mobileStyles":{"grid-template-columns":"1fr","gap":"16px"},"text":null,"reason":"The cards now form a clear responsive group."}]}`;

async function redesign(page, screenshot, brief, skillId, includeMobile) {
  const s = await getSettings();
  const key = activeKey(s);
  if (!key) throw new Error("No API key set. Add one in Redline's options.");

  const skills = availableDesignSkills(s);
  const skill = skills.find((item) => item.id === skillId) || skills.find((item) => item.id === "balanced");
  // Keep skills provider-neutral: both adapters receive this same text alongside the page data.
  const skillText = skill
    ? `Selected design skill: ${skill.name}\nApply this style guidance while following all output and safety rules above:\n${skill.instructions}`
    : "Use the balanced product design direction.";

  const userText =
    (brief ? `Direction from the site owner: ${brief}\n\n` : "") +
    `${skillText}\n\n` +
    (includeMobile
      ? "Create additional mobileStyles rules for screens 640 CSS px wide and below, targeting a typical 390px phone viewport. The current screenshot and measurements represent the active viewport; use the element hierarchy and current layout to produce a sensible compact responsive version.\n\n"
      : "Do not include mobileStyles; redesign only the current viewport.\n\n") +
    `Page: ${page.url}\nTitle: ${page.title}\nViewport: ${page.viewport.w}x${page.viewport.h}\n\nElements:\n${JSON.stringify(page.elements)}`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 150000);
  try {
    const result = s.provider === "openai"
      ? await callOpenAI(key, s.openaiModel, userText, screenshot, ctrl.signal)
      : await callAnthropic(key, s.anthropicModel, userText, screenshot, ctrl.signal);
    return { plan: parseJSON(result.text), usage: result.usage };
  } catch (err) {
    if (err.name === "AbortError") throw new Error("The AI took too long to answer. Try again, or pick a faster model.");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const REVIEW_PROMPT = `You are reviewing the result of a live webpage redesign. You receive a clean screenshot and a compact element/layout summary after changes have been applied. Omitted style fields are inherited or browser defaults. Check whether the page is visually coherent, readable, faithful to its existing brand and purpose, and whether key sections, text, and controls still fit and remain in the right order. Also check for obvious AI-style clichés such as gratuitous emoji icons, decorative gradients that conflict with the brand, repeated identical cards, all-caps labels used only as decoration, filler copy, and mismatched icon styles. Mention only patterns visible in this page and offer a concrete alternative; do not invent issues.

Only request a repair when a visible problem is clear from the screenshot or measurements. Do not redesign the page again or make aesthetic changes just because you prefer another style. If the result is acceptable, return ok:true and an empty changes array. If there is a clear regression, return ok:false with up to 6 small, targeted corrections using the same safe CSS rules and element ids. Never invent content or hide/reorder content.

Reply with JSON only in this shape:
{"ok":true,"summary":"The page remains readable and its main sections fit.","changes":[]}
or {"ok":false,"summary":"The statistics are compressed into a narrow column.","changes":[{"id":0,"role":"layout","styles":{"width":"100%"},"mobileStyles":{},"text":null,"reason":"The section should use the available content width."}]}`;

async function reviewPage(page, screenshot, brief, skillId, includeMobile) {
  const s = await getSettings();
  const key = activeKey(s);
  if (!key) throw new Error("No API key set. Add one in Redline's options.");
  const userText = `Review the finished page against its starting purpose and design direction.\nPage: ${page.url}\nTitle: ${page.title}\nViewport: ${page.viewport.w}x${page.viewport.h}\nOriginal direction: ${brief || "Keep the site's existing visual identity while improving usability."}\nMobile rules requested: ${includeMobile ? "yes" : "no"}\nSelected design skill: ${skillId || "balanced"}\n\nCurrent page elements:\n${JSON.stringify(page.elements)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120000);
  try {
    const result = s.provider === "openai"
      ? await callOpenAI(key, s.openaiModel, userText, screenshot, ctrl.signal, REVIEW_PROMPT, 1400)
      : await callAnthropic(key, s.anthropicModel, userText, screenshot, ctrl.signal, REVIEW_PROMPT, 1400);
    return { plan: parseJSON(result.text), usage: result.usage };
  } catch (err) {
    if (err.name === "AbortError") throw new Error("The AI review took too long. You can still review the result yourself.");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- Studio
// Studio rebuilds a page as new sections. One planning call sets the design system,
// then one call per section writes HTML/CSS that places original content by data-ref.

const STUDIO_LAYOUTS = "nav-bar, hero-split, hero-centered, hero-media, logo-strip, feature-grid, feature-alternating, bento-grid, stats-band, steps, testimonial-grid, quote-highlight, pricing-tiers, comparison-table, faq-list, cta-band, content-prose, card-list, media-gallery, form-panel, contact-split, footer-columns, footer-simple";
const STUDIO_APP_LAYOUTS = "app-sidebar, app-topbar, page-header, toolbar, filter-bar, data-table, stat-cards, chart-panel, detail-panel, form-panel, settings-list, tabs, card-list, empty-state, pagination";

const STUDIO_PLAN_PROMPT = `You are the design lead of a small team rebuilding an existing web page as a new, clearly better design, the way a senior product designer would in Figma. You receive screenshots (the first viewport, then a full-page overview), brand facts measured from the live page, and the page's sections in order, each summarised with its headings, sample text, actions, and images.

Your job: define one coherent design system and art-direct every section. Teammates will build each section in HTML and CSS using only your tokens and your brief for that section, so be specific.

Think first about the audience, the primary action, what the page is really selling or explaining, and what is weak in the current design: hierarchy, density, rhythm, alignment, scannability, visual focus. Then design something that would look at home on a well-made modern product site while still being recognisably this brand.

First decide what kind of page this is. pageKind "app" means a dashboard or admin tool with a sidebar shell; shell gives the sidebar side and width and whether a top bar spans the full width or only the main area. Each section has an area: "sidebar", "topbar", "main", or "flow" (a normal full-width page section).

If pageKind is "app", design an application, not a marketing page:
- Keep the shell: sidebar, top bar, and main area stay where they are. Set tokens.shell.sidebarWidth between 200px and 280px.
- Study the screenshot first. Many admin tools are already well designed; the redesign must look at least as finished as the original. Keep what already works (a dark sidebar, a strong page-header band, icons beside every nav link, badge colours) and improve what is weak. Say in each brief which original treatments to keep.
- Keep the sidebar's theme: if the original sidebar is dark, the redesigned one is dark too (use inverse and onInverse).
- Dense but calm: body 14px or 15px, small 12px or 13px, h1 22px to 28px, h2 18px to 20px, h3 15px or 16px, display equal to h1. space.section 24px to 32px, space.gap 12px to 16px. maxWidth may be "100%".
- Neutral surfaces (bg slightly tinted, cards white or one step lighter or darker) with the accent reserved for primary actions, the active nav item, focus, and links.
- Tables stay tables: clear header row, comfortable row height, subtle row separators, hover state, numeric columns right-aligned with tabular numbers, status columns as tinted badges, row actions as quiet buttons.
- Choose section layouts from: ${STUDIO_APP_LAYOUTS}.

Rules:
- Keep the brand recognisable. brand.logoColor is sampled from the logo and is the strongest signal; use it (or a deeper shade of it that passes contrast) as the accent. Otherwise use brand.accentCandidates. A design skill changes style, never the brand hue: do not swap a red or green brand for a generic blue. Keep a light or dark overall theme consistent with the original unless asked.
- Fonts: use only fonts the page already loads (brand.fonts) or system font stacks. Always end a stack with a generic family.
- Text contrast must reach 4.5:1 against the surface it sits on, including onAccent on accent and onInverse on inverse.
- Every input section id must appear once, in the same order. Do not invent sections or content. You may rename sections for clarity.
- For normal pages, choose each section's layout from: ${STUDIO_LAYOUTS}; or "custom" with a precise description in the brief. Pick layouts that fit the actual content (count the items; do not plan a three-column grid for two items).
- Vary section backgrounds for rhythm (bg, surface, surfaceAlt, accent, inverse), but use accent and inverse sparingly.
- The section "brief" tells the builder exactly what to do: composition, emphasis, alignment, what to make prominent or secondary, image treatment, and how it should collapse on phones. 2 to 4 sentences.
- globalCss holds only shared element defaults (for example heading weights, letter-spacing, link underline style, a shared .btn and .btn-secondary class). It is nested inside the artboard root; do not use :root, html, or body. Use the token CSS variables (var(--color-accent), var(--radius-sm), ...), never hard-coded hex values. Do not style bare elements such as a, table, th, td, input or label globally; sections style their own. Keep it under 1500 characters.
- Sizes are CSS lengths (px or clamp()). Do not use vw, vh, or var() inside tokens.

Reply with JSON only, no prose and no code fences, in this shape:
{"summary":"One sentence describing the new direction.","direction":"Two or three sentences on hierarchy, rhythm, and what changed and why.","tokens":{"colors":{"bg":"#ffffff","surface":"#f6f7f9","surfaceAlt":"#eef1f5","text":"#14171c","muted":"#5b6472","accent":"#2f6bff","accentHover":"#2457d6","onAccent":"#ffffff","border":"#e2e6ec","inverse":"#14171c","onInverse":"#ffffff"},"fonts":{"heading":"...","body":"..."},"scale":{"display":"clamp(40px, 6cqw, 72px)","h1":"48px","h2":"36px","h3":"22px","body":"17px","small":"14px"},"radius":{"sm":"6px","md":"12px","lg":"20px"},"space":{"section":"96px","gap":"24px"},"maxWidth":"1160px","shadow":"0 10px 30px rgba(15,20,30,.08)","shell":{"sidebarWidth":"240px"}},"globalCss":".btn { ... }","sections":[{"id":"s0","name":"Navigation","layout":"nav-bar","background":"bg","brief":"..."}]}`;

const STUDIO_SECTION_PROMPT = `You are a senior designer-engineer building one section of a redesigned web page in HTML and CSS. The design lead has set the design system and written a brief for your section. You receive a screenshot of the original section, its content items, the tokens, and the brief. Build a polished, production-quality section that clearly improves on the original.

Content rules (these keep the page truthful):
- Place original content with data-ref="REF" on the element that should hold it. Leave that element empty: Redline fills in the original text, image, icon, link URL, or form field.
- For headings, buttons, links, and labels you may instead write tighter wording inside the data-ref element (under 240 characters, same meaning, no new claims). Paragraph text (type "text") always keeps its original wording.
- Use each ref exactly once, on the element type that fits it: an input ref goes on the <input> or <select> itself (put a visible text label next to it if you need one, never wrap the ref in a <label>). Never write a heading, title, or button text of your own that repeats content from another section; the page title belongs to whichever section holds its ref.
- Use every heading, button, link, and input ref. Include the important text and images. You may leave out decorative or duplicate items; name them in notes.
- Never invent product facts, features, numbers, prices, testimonials, people, logos, or links. Do not add new images; the only images are <img data-ref="..."> for image items. For decoration use CSS (borders, on-brand gradients, shapes) or small inline SVG icons (24x24 viewBox, stroke="currentColor", no text).
- Items with "card": true are links that wrapped a whole card; put that data-ref on an <a> around or inside the matching card.
- A "table" item is a whole data table. Write <table data-ref="REF" class="..."></table> with nothing inside it (wrap it in a div with overflow-x: auto). Redline fills <thead> and <tbody> with every real row. Never write rows or cells yourself. Style th, td, tbody tr:hover, and these classes Redline puts inside cells: .rl-cell-primary and .rl-cell-secondary (a two-line cell: name, then a muted ID or detail line), .rl-badge with [data-tone="success|warning|danger|info|neutral|accent"] (status pills), .rl-cell-action (the row action <a> or <button> element itself, so write .rl-cell-action { }, not .rl-cell-action button; it may contain an svg.rl-icon), .rl-cell-img (small avatar). Redline already gives these sensible defaults (accessible tinted badges, outline action buttons); only override them to match your design, and keep badge text dark enough on its tint (4.5:1). Items with "disabled": true are disabled controls; Redline sets disabled, style :disabled as quiet and inactive, never as a primary button. columnKinds tells you each column's content: numeric columns align right with font-variant-numeric: tabular-nums; actions columns align right.

Where the section sits (section.area):
- "sidebar": it fills the shell's sidebar column at full height. Build vertical navigation: brand at the top, grouped links with quiet group labels, a clear active state, a hover state, and secondary items (sign out) at the bottom. The root element is width: 100% and min-height: 100%; never set its own width or height, the shell sizes the column. Make the link list scroll (overflow-y: auto) if it is long. Keep every link's text visible at every width: never use font-size: 0, never collapse to an icon-only rail. On phones (max-width: 640px) turn it into a compact horizontal, scrollable row of links with text.
- Link and button items with "icon": true had an icon beside their text. Redline puts that icon inside the data-ref element, before the text, as <svg class="rl-icon">. Do not draw your own icon for them. Style .rl-icon (size 16px to 20px, colour, opacity) and lay the element out with display: flex, align-items: center, gap; set .rl-icon { margin: 0 } when you use gap.
- Items with "active": true are the current page. Redline sets aria-current="page" on them; style [aria-current="page"] as the clear active state (tinted background, accent text or a bar).
- "topbar": a horizontal bar across the top of the app (search, page actions, account). Height about 56px to 64px.
- "main": content in an app's main area. Use 24px to 32px padding and the full available width; do not centre it in a narrow column or add marketing-size spacing.
- "flow": a normal full-width page section; constrain content with max-width: var(--max-width) and margin-inline: auto.
When section.pageKind is "app", design dense, calm application UI: small, crisp type (body 14px to 15px), compact controls (36px to 40px tall), clear grouping with cards or panels, and the accent used only for primary actions and active states.

Look hard at the screenshot of the original. Your section must look at least as finished as it: keep its strong treatments (a dark header band, icons, badge colours, card framing) unless the brief says otherwise, and improve spacing, hierarchy and detail on top. A plainer result than the original is a failure.

Quality bar: spacing on a 4px/8px rhythm, aligned edges, one clear primary action per section, restrained color, subtle borders rather than heavy shadows, visible hover and focus states, line-height 1.5 for body text and tighter for headings.

HTML rules:
- One root element for the section, such as <section class="hero">. Use semantic elements and descriptive class names.
- No <html>, <head>, <body>, <script>, <style>, <iframe>, inline event handlers, external URLs, or hrefs you invent.

CSS rules:
- Your CSS is nested inside this section's wrapper automatically, so write plain selectors such as .hero h1 { }. Do not use :root, html, body, or & pseudo-elements.
- Use the design tokens through CSS variables only (listed in tokenVars), for example var(--color-accent), var(--text-h2), var(--radius-md), var(--space-section), var(--max-width).
- Lay out with flex and grid, with horizontal padding of at least 16px. Width rules depend on section.area (see above).
- Make it responsive: include @media (max-width: 960px) and @media (max-width: 640px) rules. The mobile artboard is 390px wide. Stack columns, reduce type, keep tap targets at least 44px tall.
- Avoid vh, fixed or sticky positioning, @import, @font-face, url(), and animations longer than 300ms. Respect prefers-reduced-motion for any transition.
- Text contrast at least 4.5:1 against its actual background. --color-muted is for light surfaces only; on inverse or accent surfaces use --color-on-inverse or --color-on-accent (lower opacity at most 0.72 for secondary text). Do not hard-code brand hex values; use the token variables so contrast fixes apply everywhere.

Reply with JSON only, no prose and no code fences: {"layout":"hero-split","html":"<section class=\\"hero\\">...</section>","css":".hero { ... }","notes":"One or two sentences: what you did and anything you left out."}`;

function skillTextFor(settings, skillId) {
  const skills = availableDesignSkills(settings);
  const skill = skills.find((item) => item.id === skillId) || skills.find((item) => item.id === "balanced");
  return skill
    ? `Selected design skill: ${skill.name}\nApply this style guidance while following all rules above:\n${skill.instructions}`
    : "Use a balanced product design direction.";
}

async function askProvider({ userText, images, systemPrompt, maxTokens, timeoutMs, timeoutMessage }) {
  const s = await getSettings();
  const key = activeKey(s);
  if (!key) throw new Error("No API key set. Add one in Redline's options.");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const result = s.provider === "openai"
      ? await callOpenAI(key, s.openaiModel, userText, images, ctrl.signal, systemPrompt, maxTokens)
      : await callAnthropic(key, s.anthropicModel, userText, images, ctrl.signal, systemPrompt, maxTokens);
    return { plan: parseJSON(result.text), usage: result.usage };
  } catch (err) {
    if (err.name === "AbortError") throw new Error(timeoutMessage);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function studioPlan({ page, images, brief, skillId }) {
  const s = await getSettings();
  const userText =
    (brief ? `Direction from the site owner: ${brief}\n\n` : "") +
    `${skillTextFor(s, skillId)}\n\n` +
    `Page: ${page.url}\nTitle: ${page.title}\nDesktop artboard width: ${page.width}px (a 390px mobile artboard is also rendered)\n\n` +
    `Brand facts measured from the live page:\n${JSON.stringify(page.brand)}\n\n` +
    `Sections in page order:\n${JSON.stringify(page.sections)}`;
  return askProvider({
    userText, images, systemPrompt: STUDIO_PLAN_PROMPT, maxTokens: 4000, timeoutMs: 150000,
    timeoutMessage: "The AI took too long to plan the design. Try again, or pick a faster model.",
  });
}

async function studioSection({ page, design, section, image, brief, skillId, revision, currentHtml, currentCss }) {
  const s = await getSettings();
  const userText =
    (brief ? `Direction from the site owner: ${brief}\n\n` : "") +
    `${skillTextFor(s, skillId)}\n\n` +
    `Page: ${page.url}\nTitle: ${page.title}\nDesktop artboard width: ${page.width}px; mobile artboard width: 390px.\n\n` +
    `Design direction: ${design.summary} ${design.direction}\n` +
    `Tokens: ${JSON.stringify(design.tokens)}\n` +
    `tokenVars: ${design.tokenVars.join(", ")}\n` +
    (design.globalCss ? `Shared CSS already available inside the artboard (reuse these classes where they fit):\n${design.globalCss}\n` : "") +
    `\nYour section (${section.position}; previous: ${section.previous || "none"}; next: ${section.next || "none"}):\n` +
    `${JSON.stringify({ id: section.id, name: section.name, area: section.area, pageKind: section.pageKind, layout: section.layout, background: section.background, brief: section.brief, original: section.original })}\n\n` +
    `Content items:\n${JSON.stringify(section.items)}\n\n` +
    (image ? "The image shows the original section.\n" : "") +
    (revision
      ? `\nRevision request from the designer: ${revision}\nCurrent HTML:\n${currentHtml || ""}\nCurrent CSS:\n${currentCss || ""}\nReturn the complete revised section.`
      : "");
  return askProvider({
    userText, images: image ? [image] : [], systemPrompt: STUDIO_SECTION_PROMPT, maxTokens: 8000, timeoutMs: 210000,
    timeoutMessage: "The AI took too long to build this section. Select it and try again.",
  });
}

// Images may be one data URL or a list of them.
const imageList = (images) => (Array.isArray(images) ? images : [images]).filter((url) => typeof url === "string" && url.startsWith("data:image/"));

async function callAnthropic(key, model, userText, screenshot, signal, systemPrompt = SYSTEM_PROMPT, maxTokens = 4000) {
  const content = imageList(screenshot).map((url) => ({
    type: "image",
    source: { type: "base64", media_type: url.slice(5, url.indexOf(";")), data: url.split(",")[1] },
  }));
  content.push({ type: "text", text: userText });
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    signal,
    headers: {
      "content-type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    },
    body: JSON.stringify({ model, max_tokens: maxTokens, system: systemPrompt, messages: [{ role: "user", content }] }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(providerError("Anthropic", res.status, data?.error?.message));
  return {
    text: (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join(""),
    usage: data.usage ? {
      input: (data.usage.input_tokens || 0) + (data.usage.cache_creation_input_tokens || 0) + (data.usage.cache_read_input_tokens || 0),
      output: data.usage.output_tokens || 0,
    } : null,
  };
}

async function callOpenAI(key, model, userText, screenshot, signal, systemPrompt = SYSTEM_PROMPT, maxTokens = 4000) {
  const content = [{ type: "text", text: userText }];
  for (const url of imageList(screenshot)) content.push({ type: "image_url", image_url: { url } });
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    signal,
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content },
      ],
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(providerError("OpenAI", res.status, data?.error?.message));
  return {
    text: data.choices?.[0]?.message?.content || "",
    usage: data.usage ? { input: data.usage.prompt_tokens || 0, output: data.usage.completion_tokens || 0 } : null,
  };
}

function providerError(name, status, detail) {
  if (status === 401) return `${name} rejected the API key. Check it in Redline's options.`;
  if (status === 404) return `${name} doesn't recognise that model name. Change it in Redline's options.`;
  if (status === 429) return `${name} rate limit or quota reached. Wait a moment or check your billing.`;
  return `${name} error ${status}${detail ? `: ${detail}` : ""}`;
}

function parseJSON(text) {
  const clean = text.replace(/```json|```/g, "").trim();
  const start = clean.indexOf("{");
  const end = clean.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("The AI's answer wasn't in the expected format. Try again.");
  return JSON.parse(clean.slice(start, end + 1));
}
