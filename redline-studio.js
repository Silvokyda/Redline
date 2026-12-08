// Redline Studio. Rebuilds the current page as a new design on a Figma-style canvas.
//
// 1. Capture: stitch a full-page screenshot and read the page as ordered sections,
//    each holding its real content (headings, text, images, icons, links, buttons, fields).
// 2. Plan: one AI call sets the design system (tokens) and art-directs every section.
// 3. Build: section agents run in parallel. Each writes fresh HTML/CSS that places the
//    original content by reference (data-ref), so text, links and images stay truthful.
// 4. Studio: Original, Desktop and Mobile artboards on a pannable, zoomable canvas,
//    with layers, an inspector, editable tokens, per-section regeneration and HTML export.
(() => {
  if (globalThis.RedlineStudio) return;

  const MAX_SECTIONS = 14;
  const MAX_ITEMS = 64;
  const MAX_DOC_Y = 16000;
  const CONCURRENCY = 3;
  const MOBILE_WIDTH = 390;
  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "IFRAME", "OBJECT", "EMBED", "CANVAS",
    "LINK", "META", "DIALOG", "REDLINE-OVERLAY", "REDLINE-STUDIO", "SWARM-REBUILD"]);
  const AGENTS = [
    ["#f04458", "Layout"], ["#3276f6", "Type"], ["#9b4dff", "Color"], ["#00a985", "Spacing"],
    ["#e99a16", "Copy"], ["#ec6b34", "Detail"],
  ];
  const SYSTEM_FONTS = 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';

  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const twoFrames = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

  // ---------------------------------------------------------------- color
  const colorCanvas = document.createElement("canvas");
  colorCanvas.width = colorCanvas.height = 1;
  const colorCtx = colorCanvas.getContext("2d", { willReadFrequently: true });
  const colorCache = new Map();
  function rgba(str) {
    if (!str || str === "transparent" || !CSS.supports("color", str)) return null;
    if (colorCache.has(str)) return colorCache.get(str);
    colorCtx.clearRect(0, 0, 1, 1);
    colorCtx.fillStyle = str;
    colorCtx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = colorCtx.getImageData(0, 0, 1, 1).data;
    const value = { r, g, b, a: a / 255 };
    colorCache.set(str, value);
    return value;
  }
  const hex = (c) => c ? `#${[c.r, c.g, c.b].map((n) => n.toString(16).padStart(2, "0")).join("")}` : null;
  const lum = ({ r, g, b }) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const blend = (fg, bg) => ({ r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 });
  const mixTo = (c, to, t) => ({ r: Math.round(c.r + (to - c.r) * t), g: Math.round(c.g + (to - c.g) * t), b: Math.round(c.b + (to - c.b) * t), a: 1 });
  // Moves a color toward black or white in small steps until it reads against bg; keeps its hue.
  function shiftToContrast(color, against, need, { toward, maxStep = 1 } = {}) {
    const end = toward ?? (lum(against) > 0.18 ? 0 : 255);
    for (let t = 0; t <= maxStep + 1e-9; t += 0.04) {
      const c = mixTo(color, end, Math.min(t, 1));
      if (contrast(c, against) >= need) return c;
    }
    return null;
  }

  // ---------------------------------------------------------------- page reading
  function docRect(el) {
    const r = el.getBoundingClientRect();
    return { x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height };
  }
  function visible(el) {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || +cs.opacity < 0.05) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 1 && r.height >= 1;
  }
  const isLandmark = (el) => /^(HEADER|NAV|FOOTER)$/.test(el.tagName) ||
    ["banner", "navigation", "contentinfo"].includes(el.getAttribute("role"));

  function blockChildren(el) {
    const kids = [];
    for (const child of el.children) {
      if (SKIP_TAGS.has(child.tagName)) continue;
      const cs = getComputedStyle(child);
      if (cs.display === "contents") { kids.push(...blockChildren(child)); continue; }
      if (!visible(child)) continue;
      const r = child.getBoundingClientRect();
      if (r.width < 40 || r.height < 16) continue;
      // Floating popups, chat bubbles and cookie banners are not page sections.
      if (cs.position === "fixed" && r.top > 40) continue;
      if (r.top + scrollY > MAX_DOC_Y) continue;
      kids.push(child);
    }
    return kids;
  }

  function findSectionElements() {
    let root = document.body;
    for (let i = 0; i < 10; i++) {
      const kids = blockChildren(root);
      if (kids.length === 1 && !isLandmark(kids[0])) root = kids[0];
      else break;
    }
    const out = [];
    const expand = (el, depth) => {
      const kids = blockChildren(el);
      const r = el.getBoundingClientRect();
      const stacked = kids.filter((k) => k.getBoundingClientRect().width >= r.width * 0.55).length >= Math.max(2, kids.length * 0.6);
      const tall = el.tagName === "MAIN" || r.height > innerHeight * 1.4 || (kids.length >= 3 && r.height > innerHeight);
      if (!isLandmark(el) && depth < 5 && kids.length > 1 && tall && stacked) kids.forEach((k) => expand(k, depth + 1));
      else out.push(el);
    };
    const top = blockChildren(root);
    (top.length ? top : [root]).forEach((el) => expand(el, 0));
    return out;
  }

  // A visible surface (card, panel) is a design unit and is not split further.
  function isCard(el) {
    const cs = getComputedStyle(el);
    if (cs.boxShadow !== "none" || parseFloat(cs.borderTopWidth) > 0) return true;
    const bg = rgba(cs.backgroundColor);
    return !!(bg && bg.a > 0.5 && el.parentElement && hex(bg) !== effectivePageBg(el.parentElement).color);
  }

  // Splits a tall content column into its stacked blocks, keeping cards whole.
  function splitColumn(el, depth) {
    const r = el.getBoundingClientRect();
    if (depth >= 3 || r.height < innerHeight * 0.5 || (depth > 0 && isCard(el))) return [el];
    const kids = blockChildren(el);
    const stacked = kids.length >= 2 && kids.length <= 10 &&
      kids.filter((k) => k.getBoundingClientRect().width >= r.width * 0.55).length >= kids.length * 0.6;
    if (!stacked) return [el];
    return kids.flatMap((k) => splitColumn(k, depth + 1));
  }

  // Apps and dashboards are laid out in two dimensions: a sidebar, an optional top bar, and a main area.
  // The sidebar is found as a whole column: its pieces (brand, nav, footer) are usually
  // padded inside it, so the outermost narrow ancestor is what touches the window edge.
  function findSidebar(groups) {
    const vw = innerWidth;
    const viewHeight = Math.min(innerHeight, document.documentElement.scrollHeight);
    const narrow = (el) => { const r = el.getBoundingClientRect(); return r.width >= 48 && r.width <= vw * 0.34; };
    for (const g of groups) {
      let col = g.els[0];
      if (!narrow(col)) continue;
      while (col.parentElement && col.parentElement !== document.body && narrow(col.parentElement)) col = col.parentElement;
      const r = docRect(col);
      const edge = r.x <= 8 ? "left" : r.x + r.w >= vw - 8 ? "right" : null;
      if (edge && r.h >= viewHeight * 0.7 && r.y < 120) return { col, rect: r, side: edge };
    }
    return null;
  }

  function groupSections(elements) {
    const union = (a, b) => {
      const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
      return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
    };
    let groups = elements
      .filter((el) => clean(el.innerText) || el.querySelector("img, svg, video, picture, input, button"))
      .map((el) => ({ els: [el], rect: docRect(el), area: "flow" }));
    let shell = { kind: "page" };
    const sidebar = findSidebar(groups);
    if (sidebar) {
      const sb = sidebar.rect;
      // Everything in the sidebar's column (brand header, nav, footer) becomes one sidebar section.
      const inColumn = (g) => sidebar.col.contains(g.els[0]) ||
        (g.rect.x >= sb.x - 8 && g.rect.x + g.rect.w <= sb.x + sb.w + 8);
      const rest = groups.filter((g) => !inColumn(g));
      groups = [{ els: [sidebar.col], rect: sb, area: "sidebar" },
        ...rest.flatMap((g) => splitColumn(g.els[0], 0).map((el) => ({ els: [el], rect: docRect(el), area: "main" })))];
      const topbar = groups
        .filter((g) => g.area === "main" && g.rect.y < 80 && g.rect.h <= 140 && g.rect.w >= innerWidth * 0.4)
        .sort((a, b) => a.rect.y - b.rect.y)[0];
      let topbarSpan = "none";
      if (topbar) {
        topbar.area = "topbar";
        const overlapsSidebar = sidebar.side === "left" ? topbar.rect.x < sb.x + sb.w - 4 : topbar.rect.x + topbar.rect.w > sb.x + 4;
        topbarSpan = overlapsSidebar ? "full" : "main";
      }
      shell = { kind: "app", side: sidebar.side, sidebarWidth: Math.round(sb.w), topbar: topbarSpan, height: innerHeight };
    }
    const AREA_ORDER = { topbar: 0, sidebar: 1, main: 2, flow: 2 };
    groups.sort((a, b) => AREA_ORDER[a.area] - AREA_ORDER[b.area] || a.rect.y - b.rect.y || a.rect.x - b.rect.x);
    const merge = (i, j) => {
      groups[i] = { els: [...groups[i].els, ...groups[j].els], rect: union(groups[i].rect, groups[j].rect), area: groups[i].area };
      groups.splice(j, 1);
    };
    // Thin slivers join a neighbour in the same area.
    for (let i = 0; i < groups.length;) {
      const g = groups[i];
      const sameArea = (k) => groups[k] && groups[k].area === g.area;
      if (g.rect.h < 48 && !isLandmark(g.els[0]) && (sameArea(i - 1) || sameArea(i + 1))) {
        if (sameArea(i - 1)) merge(i - 1, i); else merge(i, i + 1);
      } else i++;
    }
    while (groups.length > MAX_SECTIONS) {
      let best = -1, bestHeight = Infinity;
      for (let i = 0; i < groups.length - 1; i++) {
        if (groups[i].area !== groups[i + 1].area) continue;
        const height = groups[i].rect.h + groups[i + 1].rect.h;
        if (height < bestHeight) { bestHeight = height; best = i; }
      }
      if (best < 0) break;
      merge(best, best + 1);
    }
    return { groups, shell };
  }

  function absUrl(value, { image = false } = {}) {
    if (!value) return "";
    if (image && /^data:image\/(png|jpe?g|gif|webp|avif|svg\+xml)[;,]/i.test(value)) return value.length < 400000 ? value : "";
    try {
      const url = new URL(value, location.href);
      return url.protocol === "https:" || url.protocol === "http:" ? url.href : "";
    } catch { return ""; }
  }

  const INLINE_TAGS = new Set(["A", "STRONG", "B", "EM", "I", "U", "S", "CODE", "SMALL", "SPAN", "MARK", "SUB", "SUP", "BR", "ABBR", "TIME", "KBD", "Q", "CITE"]);
  const inlineOnly = (el) => [...el.querySelectorAll("*")].every((d) => INLINE_TAGS.has(d.tagName));
  const directText = (el) => clean([...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(" "));
  // A label's own words, without the option text of the field inside it.
  function fieldlessText(el) {
    const copy = el.cloneNode(true);
    copy.querySelectorAll("select, input, textarea, option, svg, script, style").forEach((n) => n.remove());
    return clean(copy.textContent);
  }
  // The current page's nav item: aria-current, an active class, or a link to this page.
  function isActive(el) {
    const current = el.getAttribute("aria-current");
    if (current && current !== "false") return true;
    if (el.matches("[aria-selected=true], [data-active=true], [data-state=active]")) return true;
    if (/(^|[\s_-])(active|current|selected)($|[\s_-])/i.test(el.getAttribute("class") || "")) return true;
    if (el.tagName === "A" && el.closest("nav, aside, [role=navigation]")) {
      try {
        const url = new URL(el.getAttribute("href"), location.href);
        return url.origin === location.origin && url.pathname === location.pathname && url.pathname !== "/";
      } catch { return false; }
    }
    return false;
  }

  // ---------------------------------------------------------------- tables
  const TABLE_SEL = "table, [role=table], [role=grid], [role=treegrid]";
  const MAX_ROWS = 60;

  function toneOf(c) {
    const r = c.r / 255, g = c.g / 255, b = c.b / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    if (d < 0.12) return "neutral";
    let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h = (h * 60 + 360) % 360;
    if (h < 20 || h >= 330) return "danger";
    if (h < 65) return "warning";
    if (h < 170) return "success";
    if (h < 260) return "info";
    return "accent";
  }

  // Status pills: short text on a tinted or outlined, rounded surface.
  function badgeTone(node) {
    const text = clean(node.innerText);
    if (!text || text.length > 24 || node.children.length > 1) return null;
    const cs = getComputedStyle(node);
    const bg = rgba(cs.backgroundColor);
    const filled = bg && bg.a > 0.15;
    const outlined = parseFloat(cs.borderTopWidth) > 0 && parseFloat(cs.borderRadius) >= 6;
    if (!filled && !outlined) return null;
    const source = filled && Math.max(bg.r, bg.g, bg.b) - Math.min(bg.r, bg.g, bg.b) > 30 ? bg : rgba(cs.color);
    return source ? toneOf(source) : "neutral";
  }

  // Rebuilds a cell as safe markup Redline controls: text lines, badges, actions, small images.
  function cellHtml(cell) {
    const lines = [];
    let line = "";
    const flush = () => { const t = line.replace(/\s+/g, " ").trim(); if (t) lines.push(t); line = ""; };
    const walk = (n) => {
      if (n.nodeType === 3) { line += esc(n.textContent); return; }
      if (n.nodeType !== 1 || SKIP_TAGS.has(n.tagName) || !visible(n)) return;
      const tag = n.tagName.toLowerCase();
      if (tag === "br") { flush(); return; }
      if (n.matches("a[href], button, [role=button]")) {
        const text = clean(n.innerText) || clean(n.getAttribute("aria-label") || n.title);
        if (!text) return;
        const href = n.tagName === "A" ? absUrl(n.getAttribute("href")) : "";
        // Small action icons (an eye for View) come along, sanitized.
        const svg = [...n.querySelectorAll("svg")].find((s) => s.getBoundingClientRect().width <= 24 && s.outerHTML.length < 4000);
        const safeSvg = svg && sanitizeTree(parseBody(svg.outerHTML)).querySelector("svg");
        if (safeSvg) { safeSvg.setAttribute("class", "rl-icon"); safeSvg.setAttribute("aria-hidden", "true"); }
        const icon = safeSvg ? safeSvg.outerHTML : "";
        line += href ? ` <a class="rl-cell-action" href="${esc(href)}">${icon}${esc(text)}</a> ` : ` <button class="rl-cell-action" type="button">${icon}${esc(text)}</button> `;
        return;
      }
      const tone = badgeTone(n);
      if (tone) { line += ` <span class="rl-badge" data-tone="${tone}">${esc(clean(n.innerText))}</span> `; return; }
      if (tag === "svg") return;
      if (tag === "img") {
        const src = absUrl(n.currentSrc || n.src, { image: true });
        if (src) line += `<img class="rl-cell-img" src="${esc(src)}" alt="${esc(n.alt || "")}">`;
        return;
      }
      const block = /^(block|flex|grid|list-item|table)/.test(getComputedStyle(n).display);
      if (block) flush();
      for (const child of n.childNodes) walk(child);
      if (block) flush();
    };
    for (const child of cell.childNodes) walk(child);
    flush();
    if (lines.length < 2) return lines[0] || "";
    return `<span class="rl-cell-primary">${lines[0]}</span>${lines.slice(1).map((l) => `<span class="rl-cell-secondary">${l}</span>`).join("")}`;
  }

  function extractTable(table) {
    const native = table.tagName === "TABLE";
    const rows = native
      ? [...table.rows]
      : [...table.querySelectorAll("[role=row]")].filter((r) => r.closest(TABLE_SEL) === table);
    const cellsOf = (row) => native
      ? [...row.cells]
      : [...row.querySelectorAll("[role=columnheader], [role=cell], [role=gridcell], [role=rowheader]")].filter((c) => c.closest("[role=row]") === row);
    const visibleRows = rows.filter(visible);
    if (!visibleRows.length) return null;
    const isHeader = (row) => native
      ? (row.parentElement?.tagName === "THEAD" || cellsOf(row).every((c) => c.tagName === "TH"))
      : !!row.querySelector("[role=columnheader]");
    const headerRow = isHeader(visibleRows[0]) ? visibleRows[0] : null;
    const columns = headerRow ? cellsOf(headerRow).map((c) => clean(c.innerText).slice(0, 40)) : [];
    const bodyRows = visibleRows.filter((r) => r !== headerRow && !isHeader(r));
    const built = bodyRows.slice(0, MAX_ROWS).map((r) => cellsOf(r).filter(visible).map(cellHtml));
    if (!built.length && !columns.length) return null;
    const width = Math.max(columns.length, ...built.map((r) => r.length));
    const kinds = Array.from({ length: width }, (_, i) => {
      const cells = built.map((r) => r[i] || "");
      if (cells.some((c) => c.includes("rl-cell-action"))) return "actions";
      if (cells.some((c) => c.includes("rl-badge"))) return "status";
      if (cells.some((c) => c.includes("rl-cell-secondary"))) return "two-line";
      if (cells.length && cells.every((c) => /^[\d\s.,:%$€£+-]*(min|h|s|kb|mb)?$/i.test(c.replace(/<[^>]+>/g, "")))) return "numeric";
      return "text";
    });
    const plain = (html) => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
    return {
      columns, rows: built, rowCount: bodyRows.length, columnKinds: kinds,
      sample: built.slice(0, 3).map((r) => r.map((c) => plain(c).slice(0, 60))),
    };
  }

  // Items carry the content the AI may place. Only a compact view goes to the AI;
  // the full text, markup and URLs stay here and are filled in after the AI answers.
  function collectItems(group, sid, refs) {
    const items = [];
    const add = (type, el, data) => {
      if (items.length >= MAX_ITEMS) return null;
      const item = { ref: `${sid}.${items.length}`, type, ...data };
      items.push(item);
      refs.set(item.ref, { ...item, el, section: sid });
      return item;
    };
    const walk = (el) => {
      if (items.length >= MAX_ITEMS || SKIP_TAGS.has(el.tagName)) return;
      const cs = getComputedStyle(el);
      if (cs.display === "contents") { for (const child of el.children) walk(child); return; }
      if (!visible(el)) return;
      const tag = el.tagName.toLowerCase();
      const r = el.getBoundingClientRect();
      const href = absUrl(el.closest("a[href]")?.getAttribute("href"));

      if (el.matches(TABLE_SEL)) {
        const table = extractTable(el);
        if (table) add("table", el, table);
        return;
      }
      if (/^h[1-6]$/.test(tag)) {
        const text = clean(el.innerText);
        if (text) add("heading", el, { level: +tag[1], text: text.slice(0, 300), fs: Math.round(parseFloat(cs.fontSize)) });
        return;
      }
      if (tag === "img" || tag === "picture" || tag === "video") {
        const img = tag === "picture" ? el.querySelector("img") : el;
        const src = tag === "video" ? absUrl(el.poster, { image: true }) : absUrl(img?.currentSrc || img?.src, { image: true });
        if (src && r.width >= 8 && r.height >= 8) {
          add("image", el, { alt: clean(img?.alt || el.getAttribute("aria-label")).slice(0, 160), w: Math.round(r.width), h: Math.round(r.height), src, href });
        }
        return;
      }
      if (tag === "svg") {
        if (r.width >= 10 && r.height >= 10) {
          const markup = el.outerHTML;
          add("icon", el, {
            label: clean(el.getAttribute("aria-label") || el.querySelector("title")?.textContent).slice(0, 80),
            w: Math.round(r.width), h: Math.round(r.height), href,
            svg: markup.length < 16000 ? markup : "",
          });
        }
        return;
      }
      if (tag === "input" || tag === "select" || tag === "textarea") {
        const type = tag === "input" ? (el.type || "text").toLowerCase() : tag;
        if (type === "hidden") return;
        if (type === "submit" || type === "button") { add("button", el, { text: clean(el.value) || "Submit" }); return; }
        const label = clean((el.labels?.[0] && fieldlessText(el.labels[0])) || el.getAttribute("aria-label") || el.placeholder).slice(0, 120);
        add("input", el, {
          inputType: type, label, placeholder: clean(el.placeholder).slice(0, 120),
          options: tag === "select" ? [...el.options].slice(0, 16).map((o) => clean(o.text).slice(0, 60)) : undefined,
        });
        return;
      }
      const isButton = tag === "button" || el.getAttribute("role") === "button";
      if (isButton || (tag === "a" && el.hasAttribute("href"))) {
        const text = clean(el.innerText) || clean(el.getAttribute("aria-label") || el.title);
        const rich = el.querySelector("h1, h2, h3, h4, h5, h6, p, img, picture, li");
        if (rich && text.length > 40) {
          // A whole card is a link: keep its parts, then keep its destination as a link item.
          for (const child of el.children) walk(child);
          const head = clean(el.querySelector("h1, h2, h3, h4, h5, h6")?.innerText);
          add("link", el, { text: (head || text).slice(0, 80), href, card: true });
          return;
        }
        if (!text) {
          for (const media of el.querySelectorAll("img, picture, svg")) { walk(media); break; }
          return;
        }
        const bg = rgba(cs.backgroundColor);
        const filled = (bg && bg.a > 0.5) || (parseFloat(cs.borderTopWidth) > 0 && parseFloat(cs.borderRadius) > 0);
        // Keep the icon that sits beside the text (nav links, toolbar buttons).
        const svg = [...el.querySelectorAll("svg")].find((s) => { const b = s.getBoundingClientRect(); return b.width >= 10 && b.width <= 40 && visible(s); });
        const iconSvg = svg && svg.outerHTML.length < 8000 ? svg.outerHTML : "";
        add(isButton || filled ? "button" : "link", el, {
          text: text.slice(0, 120), href, filled: filled || undefined,
          icon: iconSvg ? true : undefined, iconSvg, iconSize: svg ? Math.round(svg.getBoundingClientRect().width) : undefined,
          active: isActive(el) || undefined,
          disabled: el.disabled || el.getAttribute("aria-disabled") === "true" || undefined,
        });
        return;
      }
      if (tag === "label") {
        const text = fieldlessText(el);
        if (text) add("label", el, { text: text.slice(0, 160) });
        for (const field of el.querySelectorAll("input, select, textarea")) walk(field);
        return;
      }
      const textInfo = (text, html) => ({
        text: text.length > 600 ? `${text.slice(0, 600)}…` : text,
        fullText: text, html,
        fs: Math.round(parseFloat(cs.fontSize)),
        bold: +cs.fontWeight >= 600 || undefined,
        list: tag === "li" || undefined,
      });
      const full = clean(el.innerText);
      const own = directText(el);
      // A paragraph with an inline link stays one text item; a row of bare links (a nav) does not.
      const prose = own.length >= 2 || !el.querySelector("a[href], button, [role=button]");
      if (full.length >= 2 && prose && inlineOnly(el)) { add("text", el, textInfo(full, el.innerHTML)); return; }
      if (own.length >= 2) add("text", el, textInfo(own, null));
      for (const child of el.children) walk(child);
    };
    group.els.forEach(walk);
    return items;
  }

  const AI_ITEM_KEYS = ["ref", "type", "level", "text", "fs", "bold", "list", "alt", "w", "h", "label", "inputType", "placeholder", "options", "filled", "card", "icon", "active", "disabled",
    "columns", "columnKinds", "rowCount", "sample"];
  function aiItem(item) {
    const out = {};
    for (const key of AI_ITEM_KEYS) if (item[key] !== undefined && item[key] !== "") out[key] = item[key];
    if (item.href) out.hasLink = true;
    return out;
  }

  function effectivePageBg(el) {
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      const cs = getComputedStyle(node);
      if (cs.backgroundImage && cs.backgroundImage !== "none") return { image: true, color: hex(rgba(cs.backgroundColor)) };
      const c = rgba(cs.backgroundColor);
      if (c && c.a > 0.5) return { color: hex(c) };
    }
    return { color: "#ffffff" };
  }

  function sectionName(group, items, index) {
    const el = group.els[0];
    if (el.tagName === "FOOTER" || el.getAttribute("role") === "contentinfo") return "Footer";
    if (index === 0 && (el.tagName === "HEADER" || el.tagName === "NAV" || el.getAttribute("role") === "banner")) return "Navigation";
    if (el.tagName === "NAV") return "Navigation";
    const heading = items.find((i) => i.type === "heading");
    if (!heading) return `Section ${index + 1}`;
    if (heading.text.length <= 32) return heading.text;
    const cut = heading.text.slice(0, 32);
    return `${cut.slice(0, cut.lastIndexOf(" ") > 12 ? cut.lastIndexOf(" ") : 32)}…`;
  }

  // The strongest brand signal is usually the logo: sample its most common saturated color from the capture.
  function logoColor(capture) {
    if (!capture) return null;
    const logo = [...document.querySelectorAll("[class*=logo] img, [class*=logo] svg, img[class*=logo], svg[class*=logo], img[alt*=logo i], " +
      "[class*=brand] img, [class*=brand] svg, header img, header svg, nav img, nav svg, aside img, aside svg")]
      .find((n) => {
        const r = n.getBoundingClientRect();
        return r.width >= 12 && r.height >= 12 && r.width <= 320 && r.height <= 160 && visible(n);
      });
    if (!logo) return null;
    const r = docRect(logo);
    const sx = Math.round(r.x * capture.scale), sy = Math.round(r.y * capture.scale);
    const sw = Math.round(r.w * capture.scale), sh = Math.round(r.h * capture.scale);
    if (sw < 2 || sh < 2 || sy + sh > capture.canvas.height) return null;
    const data = capture.canvas.getContext("2d").getImageData(sx, sy, sw, sh).data;
    const buckets = new Map();
    for (let i = 0; i < data.length; i += 4) {
      const [red, green, blue] = [data[i], data[i + 1], data[i + 2]];
      const max = Math.max(red, green, blue), min = Math.min(red, green, blue);
      if (max - min < 60 || max < 50 || min > 225) continue;
      const key = `${red >> 4},${green >> 4},${blue >> 4}`;
      const b = buckets.get(key) || { n: 0, r: 0, g: 0, b: 0 };
      b.n++; b.r += red; b.g += green; b.b += blue;
      buckets.set(key, b);
    }
    const best = [...buckets.values()].sort((a, b) => b.n - a.n)[0];
    if (!best || best.n < 12) return null;
    return hex({ r: Math.round(best.r / best.n), g: Math.round(best.g / best.n), b: Math.round(best.b / best.n) });
  }

  function brandFacts(capture) {
    const bodyStyle = getComputedStyle(document.body);
    const heading = document.querySelector("h1, h2");
    const counts = new Map();
    for (const el of [...document.querySelectorAll("a, button, [role=button]")].slice(0, 300)) {
      const cs = getComputedStyle(el);
      for (const value of [cs.backgroundColor, cs.color]) {
        const c = rgba(value);
        if (!c || c.a < 0.5 || Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b) < 50) continue;
        counts.set(hex(c), (counts.get(hex(c)) || 0) + 1);
      }
    }
    const fonts = [...new Set([heading && getComputedStyle(heading).fontFamily, bodyStyle.fontFamily].filter(Boolean))];
    return {
      fonts: fonts.map((f) => f.slice(0, 140)),
      background: effectivePageBg(document.body).color,
      text: hex(rgba(bodyStyle.color)),
      accentCandidates: [...counts].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([c]) => c),
      logoColor: logoColor(capture),
      hasLogo: !!document.querySelector("header img, header svg, [class*=logo] img, [class*=logo] svg, [id*=logo]"),
    };
  }

  // ---------------------------------------------------------------- capture
  async function captureFullPage(maxHeight) {
    const vw = innerWidth, vh = innerHeight;
    const docHeight = Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0, vh);
    const height = Math.min(docHeight, maxHeight);
    const scale = Math.min(1, 1440 / vw);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(vw * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const rootStyle = document.documentElement.style;
    const oldBehavior = [rootStyle.getPropertyValue("scroll-behavior"), rootStyle.getPropertyPriority("scroll-behavior")];
    rootStyle.setProperty("scroll-behavior", "auto", "important");
    const oldX = scrollX, oldY = scrollY;
    const hidden = [];
    let lastShot = 0;
    try {
      for (let top = 0; top < height; top += vh) {
        scrollTo(0, top);
        await twoFrames();
        await pause(120);
        // Chrome allows about two visible-tab captures per second.
        const wait = 560 - (performance.now() - lastShot);
        if (wait > 0) await pause(wait);
        const res = await chrome.runtime.sendMessage({ type: "screenshot" });
        lastShot = performance.now();
        if (!res?.ok || !res.dataUrl) throw new Error(res?.error || "Couldn't capture the page.");
        const image = await createImageBitmap(await (await fetch(res.dataUrl)).blob());
        const cropTop = Math.max(0, top - scrollY);
        const drawHeight = Math.min(vh - cropTop, height - top);
        if (drawHeight > 0) {
          const s = image.height / vh;
          ctx.drawImage(image, 0, Math.round(cropTop * s), image.width, Math.round(drawHeight * s),
            0, Math.round(top * scale), canvas.width, Math.round(drawHeight * scale));
        }
        image.close();
        if (top === 0) {
          // Sticky headers and floating buttons would repeat in every frame.
          for (const el of document.querySelectorAll("body *")) {
            if (SKIP_TAGS.has(el.tagName)) continue;
            const position = getComputedStyle(el).position;
            if (position !== "fixed" && position !== "sticky") continue;
            hidden.push([el, el.style.getPropertyValue("visibility"), el.style.getPropertyPriority("visibility")]);
            el.style.setProperty("visibility", "hidden", "important");
          }
        }
      }
    } finally {
      for (const [el, value, priority] of hidden) {
        if (value) el.style.setProperty("visibility", value, priority);
        else el.style.removeProperty("visibility");
      }
      scrollTo(oldX, oldY);
      if (oldBehavior[0]) rootStyle.setProperty("scroll-behavior", oldBehavior[0], oldBehavior[1]);
      else rootStyle.removeProperty("scroll-behavior");
    }
    return { canvas, scale, width: vw, height };
  }

  function cropJpeg(capture, y, h, maxW, maxH, quality = 0.72) {
    if (!capture) return null;
    const sy = Math.max(0, Math.round(y * capture.scale));
    const sh = Math.min(capture.canvas.height - sy, Math.round(h * capture.scale));
    if (sh < 4) return null;
    const k = Math.min(1, maxW / capture.canvas.width, maxH / sh);
    const out = document.createElement("canvas");
    out.width = Math.max(1, Math.round(capture.canvas.width * k));
    out.height = Math.max(1, Math.round(sh * k));
    out.getContext("2d").drawImage(capture.canvas, 0, sy, capture.canvas.width, sh, 0, 0, out.width, out.height);
    return out.toDataURL("image/jpeg", quality);
  }

  // ---------------------------------------------------------------- sanitizing
  const ALLOWED_TAGS = new Set(("div section header footer nav main article aside h1 h2 h3 h4 h5 h6 p span a button ul ol li " +
    "img figure figcaption blockquote strong em b i u s small code pre br hr form label input textarea select option table " +
    "thead tbody tfoot tr th td dl dt dd mark sub sup time address details summary cite q abbr kbd svg g path circle rect " +
    "line polyline polygon ellipse defs lineargradient radialgradient stop title text tspan clippath").split(" "));
  const DROP_TAGS = new Set(("script style link meta base iframe frame frameset object embed applet template noscript " +
    "foreignobject use image audio video source track canvas portal math animate set animatetransform animatemotion").split(" "));
  const INLINE_ALLOWED = new Set(["a", "strong", "b", "em", "i", "u", "s", "code", "small", "span", "mark", "sub", "sup", "br", "abbr", "time", "kbd", "q", "cite"]);
  const ALLOWED_ATTRS = new Set(("class role alt title type placeholder colspan rowspan datetime viewbox xmlns fill stroke " +
    "stroke-width stroke-linecap stroke-linejoin stroke-dasharray stroke-opacity fill-opacity fill-rule clip-rule d cx cy r " +
    "rx ry x y x1 y1 x2 y2 width height points offset stop-color stop-opacity opacity transform gradientunits " +
    "gradienttransform preserveaspectratio clip-path id for name value disabled checked selected open aria-hidden data-ref " +
    "text-anchor font-size font-weight dominant-baseline loading decoding").split(" "));

  function cleanInlineStyle(value) {
    const v = String(value || "").slice(0, 600);
    if (/url\((?!\s*['"]?#)|expression|javascript:|behavior\s*:|-moz-binding|@import/i.test(v)) return "";
    return v.replace(/position\s*:\s*(fixed|sticky)/gi, "position: relative");
  }

  function sanitizeTree(root, { inline = false } = {}) {
    for (const el of [...root.querySelectorAll("*")]) {
      if (!root.contains(el)) continue; // removed together with an ancestor
      const tag = el.tagName.toLowerCase();
      if (DROP_TAGS.has(tag)) { el.remove(); continue; }
      if (!(inline ? INLINE_ALLOWED : ALLOWED_TAGS).has(tag)) { el.replaceWith(...el.childNodes); continue; }
      for (const attr of [...el.attributes]) {
        const name = attr.name.toLowerCase();
        if (inline) {
          if (!(tag === "a" && name === "href")) el.removeAttribute(attr.name);
          continue;
        }
        if (name === "style") {
          const style = cleanInlineStyle(attr.value);
          if (style) el.setAttribute("style", style); else el.removeAttribute("style");
          continue;
        }
        const allowed = ALLOWED_ATTRS.has(name) || name.startsWith("aria-");
        if (!allowed || /^on/i.test(name) || /javascript:|vbscript:|data:text/i.test(attr.value) || /url\((?!\s*['"]?#)/i.test(attr.value)) {
          el.removeAttribute(attr.name);
        }
      }
      if (inline && tag === "a") {
        const href = absUrl(el.getAttribute("href"));
        if (href) el.setAttribute("href", href); else el.removeAttribute("href");
      }
    }
    return root;
  }

  function parseBody(html) {
    return new DOMParser().parseFromString(`<!doctype html><body>${html}`, "text/html").body;
  }

  function balanceBraces(css) {
    let depth = 0, quote = "", out = "";
    for (const ch of css) {
      if (quote) { if (ch === quote) quote = ""; out += ch; continue; }
      if (ch === '"' || ch === "'") { quote = ch; out += ch; continue; }
      if (ch === "{") depth++;
      if (ch === "}") { if (depth === 0) break; depth--; }
      out += ch;
    }
    return quote ? "" : out + "}".repeat(depth);
  }

  // Section CSS is nested inside its own wrapper, so it can't touch the studio or other sections.
  // Width media queries become container queries so each artboard responds to its own width.
  function cleanCss(css, limit = 24000) {
    const out = String(css || "").slice(0, limit)
      .replace(/<\/?style[^>]*>/gi, "")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/@import[^;]*;?/gi, "")
      .replace(/@charset[^;]*;?/gi, "")
      .replace(/@font-face\s*\{[^}]*\}/gi, "")
      .replace(/url\(\s*(?!['"]?#)[^)]*\)/gi, "none")
      .replace(/expression\s*\(|javascript:|-moz-binding|behavior\s*:/gi, "")
      .replace(/position\s*:\s*(fixed|sticky)/gi, "position: relative")
      .replace(/(\d)vw\b/gi, "$1cqw")
      // vh would follow the Studio window, not the frame: use the frame's app height instead.
      .replace(/(\d+(?:\.\d+)?)[dsl]?vh\b/gi, "calc(var(--app-height, 900px) * $1 / 100)")
      .replace(/@media([^{]*)\{/gi, (match, cond) => /width/i.test(cond)
        ? `@container rl ${cond.replace(/\b(only\s+)?screen\s+and\s+/gi, "").replace(/\s+and\s+(only\s+)?screen\b/gi, "").trim()} {`
        : match);
    return balanceBraces(out);
  }
  const scopeSection = (sid, css) => `[data-rl-section="${sid}"] {\n${css}\n}`;
  const scopeGlobal = (css) => `.rl-artboard {\n${css.replace(/(^|[\s,}])(:root|html|body)(?=[\s,{.:#[]|$)/g, "$1&")}\n}`;

  // ---------------------------------------------------------------- tokens
  const DEFAULT_TOKENS = {
    colors: {
      bg: "#ffffff", surface: "#f6f7f9", surfaceAlt: "#eef1f5", text: "#14171c", muted: "#5b6472",
      accent: "#2f6bff", accentHover: "#2457d6", onAccent: "#ffffff", border: "#e2e6ec",
      inverse: "#14171c", onInverse: "#ffffff",
    },
    fonts: { heading: SYSTEM_FONTS, body: SYSTEM_FONTS },
    scale: { display: "64px", h1: "48px", h2: "36px", h3: "22px", body: "17px", small: "14px" },
    radius: { sm: "6px", md: "12px", lg: "20px" },
    space: { section: "96px", gap: "24px" },
    maxWidth: "1160px",
    shadow: "0 10px 30px rgba(15, 20, 30, 0.08)",
    shell: { sidebarWidth: "248px", appHeight: "900px" },
  };

  // Defaults for this page: app shells start from the original sidebar width and viewport height.
  function baseTokens() {
    const t = structuredClone(DEFAULT_TOKENS);
    if (S.shell?.kind === "app") {
      t.shell.sidebarWidth = `${clamp(S.shell.sidebarWidth || 248, 160, 360)}px`;
      t.shell.appHeight = `${clamp(S.shell.height || 900, 560, 1400)}px`;
    }
    return t;
  }
  const kebab = (s) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
  const safeSize = (v) => typeof v === "string" && v.length < 80 && !/url|var\(|;|\{|\}/i.test(v) && CSS.supports("width", v);
  const safeFont = (v) => typeof v === "string" && v.length < 220 && /^[\w\s"',.-]+$/.test(v);

  function validateTokens(raw) {
    const t = baseTokens();
    if (!raw || typeof raw !== "object") return t;
    const sidebarPx = parseFloat(raw.shell?.sidebarWidth);
    if (/^\d+(\.\d+)?px$/.test(String(raw.shell?.sidebarWidth || "")) && sidebarPx >= 160 && sidebarPx <= 360) t.shell.sidebarWidth = `${sidebarPx}px`;
    const given = new Set();
    for (const key of Object.keys(t.colors)) {
      const v = raw.colors?.[key];
      if (typeof v === "string" && v.length < 60 && !/var\(|url/i.test(v) && rgba(v)) { t.colors[key] = v; given.add(key); }
    }
    // A missing hover shade follows the chosen accent instead of the default blue.
    if (given.has("accent") && !given.has("accentHover")) {
      const a = rgba(t.colors.accent);
      t.colors.accentHover = hex({ r: Math.round(a.r * 0.85), g: Math.round(a.g * 0.85), b: Math.round(a.b * 0.85) });
    }
    // Text on the accent must read: deepen the accent (same hue) rather than switch to dark text.
    const onAccent = rgba(t.colors.onAccent), accent = rgba(t.colors.accent);
    if (onAccent && accent && contrast(onAccent, accent) < 4.5) {
      const fixed = lum(onAccent) > 0.5 ? shiftToContrast(accent, onAccent, 4.5, { toward: 0 }) : shiftToContrast(onAccent, accent, 4.5);
      if (fixed && lum(onAccent) > 0.5) {
        t.colors.accent = hex(fixed);
        t.colors.accentHover = hex(mixTo(fixed, 0, 0.12));
      } else if (fixed) t.colors.onAccent = hex(fixed);
    }
    for (const key of Object.keys(t.fonts)) if (safeFont(raw.fonts?.[key])) t.fonts[key] = raw.fonts[key];
    for (const group of ["scale", "radius", "space"]) {
      for (const key of Object.keys(t[group])) if (safeSize(raw[group]?.[key])) t[group][key] = raw[group][key];
    }
    if (safeSize(raw.maxWidth)) t.maxWidth = raw.maxWidth;
    if (typeof raw.shadow === "string" && raw.shadow.length < 160 && !/url|var\(/i.test(raw.shadow) && CSS.supports("box-shadow", raw.shadow)) t.shadow = raw.shadow;
    return t;
  }

  function tokenVars(t) {
    const vars = {};
    for (const [k, v] of Object.entries(t.colors)) vars[`--color-${kebab(k)}`] = v;
    vars["--font-heading"] = t.fonts.heading;
    vars["--font-body"] = t.fonts.body;
    for (const [k, v] of Object.entries(t.scale)) vars[`--text-${k}`] = v;
    for (const [k, v] of Object.entries(t.radius)) vars[`--radius-${k}`] = v;
    vars["--space-section"] = t.space.section;
    vars["--space-gap"] = t.space.gap;
    vars["--max-width"] = t.maxWidth;
    vars["--shadow"] = t.shadow;
    vars["--sidebar-width"] = t.shell.sidebarWidth;
    vars["--app-height"] = t.shell.appHeight;
    return vars;
  }
  const tokenCss = (t) => `.rl-artboard {\n${Object.entries(tokenVars(t)).map(([k, v]) => `  ${k}: ${v};`).join("\n")}\n}`;

  const BASE_CSS = `
.rl-artboard { container: rl / inline-size; display: block; margin: 0; background: var(--color-bg); color: var(--color-text);
  font-family: var(--font-body); font-size: var(--text-body); line-height: 1.6; -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility; overflow: clip; text-align: left; }
.rl-artboard *, .rl-artboard *::before, .rl-artboard *::after { box-sizing: border-box; }
.rl-artboard :where(h1, h2, h3, h4, h5, h6, p, ul, ol, figure, blockquote, dl, dd, pre) { margin: 0; }
.rl-artboard :where(h1, h2, h3, h4, h5, h6) { font-family: var(--font-heading); line-height: 1.15; text-wrap: balance; }
.rl-artboard :where(p, li, dd) { text-wrap: pretty; }
.rl-artboard :where(img, video) { display: block; max-width: 100%; height: auto; }
.rl-artboard :where(svg) { flex-shrink: 0; }
.rl-artboard :where(.rl-icon) { display: inline-block; vertical-align: -0.2em; margin-inline-end: 0.55em; }
.rl-artboard :where(a) { color: inherit; }
.rl-artboard :where(button, input, select, textarea) { font: inherit; color: inherit; }
.rl-artboard :where(button) { cursor: pointer; }
.rl-sec { display: block; position: relative; }
.rl-shell-app { display: grid; min-height: var(--app-height, 900px); grid-template-columns: var(--sidebar-width) minmax(0, 1fr);
  grid-template-rows: auto minmax(0, 1fr); grid-template-areas: "sidebar topbar" "sidebar main"; }
.rl-shell-app.rl-topbar-full { grid-template-areas: "topbar topbar" "sidebar main"; }
.rl-shell-app.rl-topbar-none { grid-template-rows: minmax(0, 1fr); grid-template-areas: "sidebar main"; }
.rl-shell-app.rl-sidebar-right { grid-template-columns: minmax(0, 1fr) var(--sidebar-width); grid-template-areas: "topbar sidebar" "main sidebar"; }
.rl-shell-app.rl-sidebar-right.rl-topbar-full { grid-template-areas: "topbar topbar" "main sidebar"; }
.rl-shell-app.rl-sidebar-right.rl-topbar-none { grid-template-areas: "main sidebar"; }
.rl-area-topbar { grid-area: topbar; min-width: 0; }
.rl-area-main { grid-area: main; min-width: 0; }
.rl-area-sidebar { grid-area: sidebar; min-width: 0; display: flex; flex-direction: column; }
.rl-area-sidebar > .rl-sec { display: flex; flex-direction: column; }
.rl-area-sidebar > .rl-sec:last-child { flex: 1; }
.rl-area-sidebar > .rl-sec > * { flex: 1; }
.rl-artboard :where(table) { border-collapse: collapse; width: 100%; }
.rl-artboard :where(.rl-cell-primary, .rl-cell-secondary) { display: block; }
.rl-artboard :where(.rl-cell-img) { display: inline-block; width: 28px; height: 28px; border-radius: 50%; object-fit: cover; vertical-align: middle; }
.rl-artboard :where(.rl-cell-primary) { font-weight: 600; }
.rl-artboard :where(.rl-cell-secondary) { color: var(--color-muted); font-size: var(--text-small); }
.rl-artboard :where(.rl-badge) { display: inline-flex; align-items: center; padding: 2px 10px; border-radius: 999px; font-size: var(--text-small);
  font-weight: 600; line-height: 1.5; white-space: nowrap; background: color-mix(in srgb, var(--color-text) 8%, transparent); color: var(--color-text); }
.rl-artboard :where(.rl-badge + .rl-badge) { margin-inline-start: 4px; }
.rl-artboard :where(.rl-badge[data-tone="success"]) { background: #dcf5e7; color: #116937; }
.rl-artboard :where(.rl-badge[data-tone="warning"]) { background: #fdf0d5; color: #8a4b00; }
.rl-artboard :where(.rl-badge[data-tone="danger"]) { background: #fde4e4; color: #a61b1b; }
.rl-artboard :where(.rl-badge[data-tone="info"]) { background: #e1ecfe; color: #1d4fb8; }
.rl-artboard :where(.rl-badge[data-tone="accent"]) { background: color-mix(in srgb, var(--color-accent) 14%, transparent); color: var(--color-text); }
.rl-artboard :where(.rl-cell-action) { display: inline-flex; align-items: center; gap: 6px; min-height: 34px; padding: 0 12px;
  border: 1px solid var(--color-border); border-radius: var(--radius-sm); background: var(--color-surface); color: var(--color-text);
  font-size: var(--text-small); font-weight: 600; text-decoration: none; white-space: nowrap; }
.rl-artboard :where(.rl-cell-action:hover) { border-color: var(--color-accent); color: var(--color-accent); }
.rl-artboard :where(.rl-cell-action .rl-icon) { width: 16px; height: 16px; margin: 0; }
.rl-artboard :where(button:disabled, [aria-disabled="true"]) { opacity: 0.45; cursor: not-allowed; }
@container rl (max-width: 760px) {
  .rl-shell-app { grid-template-columns: minmax(0, 1fr) !important; grid-template-rows: auto !important;
    grid-template-areas: "topbar" "sidebar" "main" !important; min-height: 0; }
  .rl-artboard table { display: block !important; max-width: 100% !important; overflow-x: auto !important; }
}
@media (prefers-reduced-motion: reduce) { .rl-artboard *, .rl-artboard *::before, .rl-artboard *::after { animation: none !important; transition: none !important; } }`;

  // Shown only inside the studio, never exported.
  const BOARD_UI_CSS = `
:host { display: block; }
.rl-sec:hover { outline: calc(1px / var(--z, 1)) dashed rgba(13,153,255,.55); outline-offset: -1px; }
.rl-sec[data-rl-selected] { outline: calc(1.5px / var(--z, 1)) solid rgba(13,153,255,.6); outline-offset: -1px; }
[data-rl-hover] { outline: calc(1px / var(--z, 1)) solid #0d99ff !important; outline-offset: 0 !important; }
[data-rl-el-sel] { outline: calc(2px / var(--z, 1)) solid #0d99ff !important; outline-offset: 0 !important; }
[contenteditable] { outline: calc(2px / var(--z, 1)) solid #0d99ff !important; outline-offset: calc(2px / var(--z, 1)) !important; cursor: text; }
.rl-sec[data-rl-done] * { cursor: default; }
.rl-sec[data-rl-done] [contenteditable], .rl-sec[data-rl-done] [contenteditable] * { cursor: text; }
.rl-ph { display: grid; place-items: center; align-content: center; gap: 14px; min-height: 160px; background:
  repeating-linear-gradient(135deg, rgba(13,153,255,.05) 0 12px, rgba(13,153,255,.09) 12px 24px); color: #3b4a5c;
  font: 500 15px/1.4 system-ui, sans-serif; border-block: 1px dashed rgba(13,153,255,.35); }
.rl-ph.err { background: #fff4f4; color: #9b1c2c; border-color: #f2b8bf; }
.rl-ph .agent { display: inline-flex; align-items: center; gap: 6px; animation: rl-bob 1.6s ease-in-out infinite; }
.rl-ph .agent b { background: var(--c); color: #fff; font: 600 11px/1 system-ui, sans-serif; padding: 4px 7px; border-radius: 5px; }
.rl-ph.queued .agent { animation: none; opacity: .45; }
@keyframes rl-bob { 0%, 100% { transform: translate(0, 0); } 50% { transform: translate(10px, -6px); } }
@media (prefers-reduced-motion: reduce) { .rl-ph .agent { animation: none; } }`;

  // ---------------------------------------------------------------- studio state
  const S = {
    host: null, root: null, visible: false, opts: null, token: 0,
    page: null, sections: [], refs: new Map(), capture: null, captureUrl: "", brand: null, shell: { kind: "page" },
    plan: null, tokens: structuredClone(DEFAULT_TOKENS), globalCss: "",
    built: new Map(), selected: null, status: "", error: "",
    zoom: 0.5, panX: 40, panY: 80, frames: { original: true, desktop: true, mobile: true },
    usage: { input: 0, output: 0, calls: 0 },
    sheets: null, boards: {},
    // Element editing: the selected element (as its node in the section template), text being edited, undo history.
    sel: null, editing: null, history: [], future: [], lastCk: null,
  };

  function makeSheet(text) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(text);
    return sheet;
  }

  function sectionSheets() {
    return S.sections.map((s) => S.built.get(s.id)?.sheet).filter(Boolean);
  }
  function adoptBoardSheets() {
    const list = [S.sheets.base, S.sheets.tokens, S.sheets.global, ...sectionSheets(), S.sheets.ui];
    for (const board of Object.values(S.boards)) if (board.shadow) board.shadow.adoptedStyleSheets = list;
  }

  // ---------------------------------------------------------------- UI
  const UI_CSS = `
:host { all: initial; }
* { box-sizing: border-box; }
.rls { position: fixed; inset: 0; display: grid; grid-template-rows: 44px 1fr; grid-template-columns: 240px 1fr 300px;
  font: 12px/1.45 Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #e6e6e6; background: #1e1e1e; }
.rls button, .rls input, .rls textarea, .rls select { font: inherit; color: inherit; }
.rls-top { grid-column: 1 / -1; display: flex; align-items: center; gap: 10px; padding: 0 10px; background: #2c2c2c; border-bottom: 1px solid #3a3a3a; min-width: 0; }
.rls-brand { display: flex; align-items: center; gap: 8px; font-weight: 600; white-space: nowrap; }
.rls-brand i { width: 18px; height: 18px; border-radius: 5px; background: #e5254b; display: inline-block; }
.rls-title { color: #a8a8a8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 40px; flex: 1; }
.rls-group { display: flex; align-items: center; gap: 2px; background: #383838; border-radius: 6px; padding: 2px; }
.rls-btn { border: 0; background: transparent; padding: 5px 9px; border-radius: 5px; cursor: pointer; white-space: nowrap; }
.rls-btn:hover { background: #444; }
.rls-btn[aria-pressed="true"] { background: #0d99ff; color: #fff; }
.rls-btn.primary { background: #0d99ff; color: #fff; }
.rls-btn.primary:hover { background: #0a84dd; }
.rls-btn.ghost { border: 1px solid #4a4a4a; }
.rls-btn:disabled { opacity: .45; cursor: default; }
.rls-btn:focus-visible, .rls-layer:focus-visible, .rls input:focus-visible, .rls textarea:focus-visible { outline: 2px solid #0d99ff; outline-offset: 1px; }
.rls-zoom { min-width: 46px; text-align: center; color: #cfcfcf; }
.rls-side { background: #2c2c2c; overflow: auto; overscroll-behavior: contain; }
.rls-left { border-right: 1px solid #3a3a3a; }
.rls-right { border-left: 1px solid #3a3a3a; }
.rls-h { font-weight: 600; padding: 12px 12px 6px; display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.rls-h small { color: #8f8f8f; font-weight: 400; }
.rls-layer { display: flex; align-items: center; gap: 8px; width: 100%; border: 0; background: transparent; text-align: left; padding: 6px 12px; cursor: pointer; }
.rls-layer:hover { background: #383838; }
.rls-layer[aria-current="true"] { background: #0d99ff33; box-shadow: inset 2px 0 #0d99ff; }
.rls-layer span { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rls-layer small { color: #8f8f8f; max-width: 80px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rls-dot { width: 8px; height: 8px; border-radius: 50%; background: #5b5b5b; flex: none; }
.rls-dot.building { background: #e99a16; animation: rls-pulse 1s ease-in-out infinite; }
.rls-dot.done { background: #14ae5c; }
.rls-dot.error { background: #f24822; }
@keyframes rls-pulse { 50% { opacity: .35; } }
.rls-sec { padding: 4px 12px 12px; border-bottom: 1px solid #3a3a3a; }
.rls-sec p { margin: 0 0 8px; color: #cfcfcf; }
.rls-muted { color: #8f8f8f; }
.rls-sec p.rls-muted { color: #8f8f8f; }
.rls-err, .rls-sec p.rls-err { color: #ff8a7a; }
.rls-chip { display: inline-block; background: #383838; border-radius: 4px; padding: 2px 6px; margin: 0 4px 6px 0; color: #d6d6d6; }
.rls-swatches { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.rls-swatch { display: flex; align-items: center; gap: 6px; min-width: 0; }
.rls-swatch input[type=color] { width: 22px; height: 22px; padding: 0; border: 1px solid #555; border-radius: 4px; background: none; cursor: pointer; flex: none; }
.rls-swatch span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #cfcfcf; }
.rls-kv { display: grid; grid-template-columns: 70px 1fr; gap: 4px 8px; margin: 0; }
.rls-kv dt { color: #8f8f8f; } .rls-kv dd { margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rls-list { margin: 0; padding-left: 16px; color: #cfcfcf; } .rls-list li { margin-bottom: 4px; }
.rls textarea { width: 100%; min-height: 64px; resize: vertical; background: #1e1e1e; border: 1px solid #4a4a4a; border-radius: 6px; padding: 8px; }
.rls-row { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
.rls-canvas { position: relative; overflow: hidden; cursor: default; background-color: #1e1e1e; outline: none;
  background-image: radial-gradient(#3a3a3a 1px, transparent 1px); background-size: 20px 20px; touch-action: none; }
.rls-canvas.panning, .rls-canvas.space { cursor: grab; }
.rls-world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
.rls-board { position: absolute; top: 0; }
.rls-board-label { position: absolute; bottom: 100%; left: 0; padding-bottom: calc(8px / var(--z, 1)); color: #a8a8a8; white-space: nowrap; font-size: calc(12px / var(--z, 1)); }
.rls-board-label b { color: #e6e6e6; font-weight: 500; }
.rls-board-body { background: #fff; box-shadow: 0 0 0 1px rgba(255,255,255,.06), 0 8px 40px rgba(0,0,0,.45); position: relative; }
.rls-orig img { display: block; width: 100%; height: auto; }
.rls-orig-empty { padding: 40px; color: #555; font-size: 16px; }
.rls-hl { position: absolute; outline: 2px solid #0d99ff; outline-offset: -2px; background: rgba(13,153,255,.08); pointer-events: none; }
.rls-status { position: absolute; left: 12px; bottom: 12px; background: #2c2c2cee; border: 1px solid #3a3a3a; border-radius: 8px; padding: 8px 12px; max-width: 60%; }
.rls-status:empty { display: none; }
.rls-hint { position: absolute; right: 12px; bottom: 12px; color: #777; pointer-events: none; }
.rls-tree { padding-bottom: 6px; border-bottom: 1px solid #3a3a3a; }
.rls-el { padding-top: 4px; padding-bottom: 4px; }
.rls-glyph { width: 16px; height: 16px; flex: none; display: grid; place-items: center; border-radius: 3px; background: #3a3a3a;
  color: #bdbdbd; font: 600 9px/1 system-ui, sans-serif; font-style: normal; }
.rls-el[aria-current="true"] .rls-glyph { background: #0d99ff; color: #fff; }
.rls-crumbs { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; margin-bottom: 4px; }
.rls-crumbs i { color: #6f6f6f; font-style: normal; }
.rls-crumb { border: 0; background: transparent; color: #a8a8a8; padding: 2px 4px; border-radius: 4px; cursor: pointer; }
.rls-crumb:hover { background: #383838; color: #e6e6e6; }
.rls-crumb[aria-current="true"] { color: #fff; background: #0d99ff33; }
.rls-f { display: grid; gap: 3px; min-width: 0; margin-top: 6px; }
.rls-f > span { color: #8f8f8f; font-size: 11px; }
.rls-f input, .rls-f select { width: 100%; min-width: 0; background: #1e1e1e; border: 1px solid #4a4a4a; border-radius: 5px; padding: 5px 7px; }
.rls-f input:hover, .rls-f select:hover { border-color: #5c5c5c; }
.rls-f input:focus, .rls-f select:focus { border-color: #0d99ff; outline: none; }
.rls-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0 8px; }
.rls-color { display: flex; align-items: center; gap: 8px; margin-top: 4px; }
.rls-color input[type=color] { width: 24px; height: 24px; padding: 0; border: 1px solid #555; border-radius: 4px; background: none; cursor: pointer; flex: none; }
.rls-color span { flex: 1; color: #cfcfcf; }
.rls-tokens { display: flex; flex-wrap: wrap; gap: 4px; margin: 6px 0 2px; }
.rls-tok { width: 18px; height: 18px; border-radius: 4px; border: 1px solid #5a5a5a; cursor: pointer; padding: 0; }
.rls-tok:hover { outline: 2px solid #0d99ff; outline-offset: 1px; }
.rls-seg { display: flex; gap: 2px; background: #383838; border-radius: 6px; padding: 2px; margin-top: 8px; }
.rls-seg .rls-btn { flex: 1; }
.rls-btn.danger { border: 1px solid #6b2a24; color: #ff8a7a; }
.rls-btn.danger:hover { background: #4a1f1b; }
.rls textarea[data-field] { min-height: 56px; }
`;

  function el(tag, cls, html) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (html != null) node.innerHTML = html;
    return node;
  }

  function buildUI() {
    destroyUI();
    const host = document.createElement("redline-studio");
    host.style.cssText = "all:initial;position:fixed;inset:0;z-index:2147483647;display:block;";
    const root = host.attachShadow({ mode: "closed" });
    root.adoptedStyleSheets = [makeSheet(UI_CSS)];
    const app = el("div", "rls");
    app.setAttribute("role", "dialog");
    app.setAttribute("aria-label", "Redline Studio");
    app.innerHTML = `
      <div class="rls-top">
        <div class="rls-brand"><i></i>Redline Studio</div>
        <div class="rls-title"></div>
        <div class="rls-group" role="group" aria-label="Frames">
          <button class="rls-btn" data-frame="original">Original</button>
          <button class="rls-btn" data-frame="desktop">Desktop</button>
          <button class="rls-btn" data-frame="mobile">Mobile</button>
        </div>
        <div class="rls-group" role="group" aria-label="Zoom">
          <button class="rls-btn" data-act="zoom-out" aria-label="Zoom out">−</button>
          <span class="rls-zoom" aria-live="polite"></span>
          <button class="rls-btn" data-act="zoom-in" aria-label="Zoom in">+</button>
          <button class="rls-btn" data-act="fit">Fit</button>
        </div>
        <div class="rls-group" role="group" aria-label="History">
          <button class="rls-btn" data-act="undo" aria-label="Undo" title="Undo (Ctrl + Z)">↶</button>
          <button class="rls-btn" data-act="redo" aria-label="Redo" title="Redo (Ctrl + Shift + Z)">↷</button>
        </div>
        <button class="rls-btn ghost" data-act="copy-html">Copy HTML</button>
        <button class="rls-btn primary" data-act="export-html">Export HTML</button>
        <button class="rls-btn" data-act="close" aria-label="Close Studio and return to the page">Close</button>
      </div>
      <nav class="rls-side rls-left" aria-label="Layers"></nav>
      <div class="rls-canvas" tabindex="-1"><div class="rls-world"></div><div class="rls-status" role="status"></div>
        <div class="rls-hint">Click to select · Double-click to edit text · Scroll to pan · Ctrl + scroll to zoom</div></div>
      <aside class="rls-side rls-right" aria-label="Inspector"></aside>`;
    root.appendChild(app);
    document.documentElement.appendChild(host);
    S.host = host;
    S.root = root;
    S.ui = {
      app, title: app.querySelector(".rls-title"), layers: app.querySelector(".rls-left"),
      inspector: app.querySelector(".rls-right"), canvas: app.querySelector(".rls-canvas"),
      world: app.querySelector(".rls-world"), status: app.querySelector(".rls-status"),
      zoom: app.querySelector(".rls-zoom"),
    };
    S.ui.title.textContent = `${S.page.title || S.page.url}`;
    S.sheets = {
      base: makeSheet(BASE_CSS), tokens: makeSheet(tokenCss(S.tokens)), global: makeSheet(""), ui: makeSheet(BOARD_UI_CSS),
    };
    bindUI();
    layoutBoards();
    renderLayers();
    renderInspector();
    fit();
  }

  function destroyUI() {
    S.host?.remove();
    S.host = null;
    S.root = null;
    S.ui = null;
    S.boards = {};
    removeEventListener("keydown", onKey, true);
    removeEventListener("keyup", onKeyUp, true);
  }

  function setStatus(text, { error = false } = {}) {
    S.status = text;
    if (!S.ui?.status) return;
    S.ui.status.innerHTML = text ? `<span class="${error ? "rls-err" : ""}">${esc(text)}</span>` : "";
  }

  // ---------------------------------------------------------------- boards
  function layoutBoards() {
    const world = S.ui.world;
    world.replaceChildren();
    S.boards = {};
    const W = S.page.width;
    let x = 0;
    const addBoard = (key, label, width) => {
      const board = el("div", "rls-board");
      board.style.left = `${x}px`;
      board.style.width = `${width}px`;
      board.dataset.board = key;
      board.innerHTML = `<div class="rls-board-label">${label}</div>`;
      const body = el("div", "rls-board-body");
      board.appendChild(body);
      world.appendChild(board);
      x += width + 160;
      S.boards[key] = { board, body, width };
      return body;
    };
    if (S.frames.original) {
      const body = addBoard("original", `<b>Original</b> · ${W}`, W);
      body.classList.add("rls-orig");
      if (S.captureUrl) {
        const img = document.createElement("img");
        img.src = S.captureUrl;
        img.alt = "Full-page screenshot of the original page";
        body.appendChild(img);
      } else {
        body.appendChild(el("div", "rls-orig-empty", esc(S.captureError || "No screenshot of the original page is available.")));
      }
      S.boards.original.hl = el("div", "rls-hl");
      S.boards.original.hl.hidden = true;
      body.appendChild(S.boards.original.hl);
    }
    for (const [key, label, width] of [["desktop", `<b>Redesign</b> · Desktop ${W}`, W], ["mobile", `<b>Redesign</b> · Mobile ${MOBILE_WIDTH}`, MOBILE_WIDTH]]) {
      if (!S.frames[key]) continue;
      const body = addBoard(key, label, width);
      const shadow = body.attachShadow({ mode: "open" });
      const artboard = el("div", "rl-artboard");
      const shell = el("div", shellClass());
      artboard.appendChild(shell);
      shadow.appendChild(artboard);
      Object.assign(S.boards[key], { shadow, artboard, secs: new Map() });
      const areas = {};
      for (const sec of S.sections) {
        const node = el("div", "rl-sec");
        node.dataset.rlSection = sec.id;
        node.dataset.rlName = sec.name;
        let parent = shell;
        if (S.shell.kind === "app") {
          areas[sec.area] ||= shell.appendChild(el("div", `rl-area rl-area-${sec.area}`));
          parent = areas[sec.area];
        }
        parent.appendChild(node);
        S.boards[key].secs.set(sec.id, node);
      }
      shadow.addEventListener("click", onBoardClick, true);
      shadow.addEventListener("dblclick", onBoardDblClick, true);
      shadow.addEventListener("pointerover", onBoardHover, true);
      body.addEventListener("pointerleave", () => { S.hover?.removeAttribute("data-rl-hover"); S.hover = null; });
      shadow.addEventListener("submit", (e) => e.preventDefault(), true);
    }
    adoptBoardSheets();
    for (const sec of S.sections) renderSection(sec.id);
    if (S.selected) select(S.selected, { scroll: false });
    S.ui.app.querySelectorAll("[data-frame]").forEach((b) => b.setAttribute("aria-pressed", String(!!S.frames[b.dataset.frame])));
    applyView();
  }

  function placeholder(sec, built) {
    const index = S.sections.indexOf(sec);
    const [color, agent] = AGENTS[index % AGENTS.length];
    const height = Math.round(clamp(sec.rect.h, 160, 900));
    if (built?.status === "error") {
      return `<div class="rl-ph err" style="min-height:${height}px"><div>${esc(sec.name)} couldn't be built.</div><div>${esc(built.error || "")}</div></div>`;
    }
    const queued = !built || built.status === "queued";
    return `<div class="rl-ph ${queued ? "queued" : ""}" style="min-height:${height}px">
      <span class="agent" style="--c:${color}"><svg width="18" height="20" viewBox="0 0 20 22" aria-hidden="true"><path d="M2 1.5 L17.5 11 L10.4 12.2 L13.6 19.4 L10.8 20.6 L7.6 13.4 L2.6 18 Z" fill="${color}" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg><b>${agent}</b></span>
      <span>${queued ? "Waiting to build" : "Building"} ${esc(sec.name)}…</span></div>`;
  }

  function renderSection(sid) {
    const sec = S.sections.find((s) => s.id === sid);
    const built = S.built.get(sid);
    for (const key of ["desktop", "mobile"]) {
      const node = S.boards[key]?.secs.get(sid);
      if (!node) continue;
      node.dataset.rlName = sec.name;
      const done = built?.status === "done" && built.node;
      node.toggleAttribute("data-rl-done", !!done);
      if (done) {
        node.replaceChildren(...[...built.node.childNodes].map((n) => document.importNode(n, true)));
      } else {
        node.innerHTML = placeholder(sec, built);
      }
    }
    if (S.editing?.sid === sid) S.editing = null;
    if (S.sel?.sid === sid) markSelection();
  }

  // The element a click lands on: the deepest editable element, but a whole icon rather than its paths.
  function boardTarget(path, secNode) {
    let target = path.find((n) => n.nodeType === 1 && n.hasAttribute?.("data-rl-n") && secNode.contains(n));
    const svg = target?.closest?.("svg");
    if (svg && secNode.contains(svg) && svg.hasAttribute("data-rl-n")) target = svg;
    return target || null;
  }

  function onBoardClick(event) {
    const path = event.composedPath();
    if (S.editing && path.includes(S.editing.node)) return;
    if (path.some((n) => n.tagName === "A" || n.tagName === "BUTTON" || n.tagName === "LABEL" || (n.tagName === "INPUT" && /submit|button|image|checkbox|radio/.test(n.type)))) event.preventDefault();
    const secNode = path.find((n) => n.dataset?.rlSection);
    if (!secNode) return;
    if (S.editing) commitTextEdit();
    const sid = secNode.dataset.rlSection;
    const target = S.built.get(sid)?.status === "done" ? boardTarget(path, secNode) : null;
    selectElement(sid, target ? tplFor(sid, target) : null);
  }

  function onBoardDblClick(event) {
    const path = event.composedPath();
    const secNode = path.find((n) => n.dataset?.rlSection);
    if (!secNode || S.built.get(secNode.dataset.rlSection)?.status !== "done") return;
    const target = boardTarget(path, secNode);
    const textNode = target && textTarget(target, secNode);
    if (!textNode) return;
    event.preventDefault();
    const sid = secNode.dataset.rlSection;
    selectElement(sid, tplFor(sid, textNode));
    startTextEdit(sid, textNode);
  }

  function onBoardHover(event) {
    const path = event.composedPath();
    const secNode = path.find((n) => n.dataset?.rlSection);
    const target = secNode && S.built.get(secNode.dataset.rlSection)?.status === "done" ? boardTarget(path, secNode) : null;
    if (S.hover === target) return;
    S.hover?.removeAttribute("data-rl-hover");
    S.hover = target;
    if (target && !target.hasAttribute("data-rl-el-sel") && !target.isContentEditable) target.setAttribute("data-rl-hover", "");
  }

  function select(sid, { scroll = true } = {}) {
    if (!sid || (S.sel && S.sel.sid !== sid)) S.sel = null;
    if (S.editing && S.editing.sid !== sid) commitTextEdit();
    S.selected = sid;
    markSelection();
    for (const key of ["desktop", "mobile"]) {
      for (const [id, node] of S.boards[key]?.secs || []) node.toggleAttribute("data-rl-selected", id === sid);
    }
    const sec = S.sections.find((s) => s.id === sid);
    const original = S.boards.original;
    if (original?.hl) {
      original.hl.hidden = !sec;
      if (sec) {
        original.hl.style.top = `${sec.rect.y}px`;
        original.hl.style.height = `${sec.rect.h}px`;
        original.hl.style.left = `${sec.rect.x}px`;
        original.hl.style.width = `${sec.rect.w}px`;
      }
    }
    if (scroll && sec) {
      const desktop = S.boards.desktop;
      const desktopNode = desktop?.secs.get(sid);
      const y = desktopNode
        ? (desktopNode.getBoundingClientRect().top - desktop.body.getBoundingClientRect().top) / S.zoom
        : sec.rect.y;
      S.panY = 72 - y * S.zoom;
      // Bring the desktop frame into view horizontally too, unless it is already fully visible.
      const board = (desktop || Object.values(S.boards)[0])?.board;
      if (board) {
        const left = parseFloat(board.style.left) * S.zoom + S.panX;
        const right = left + board.offsetWidth * S.zoom;
        const viewWidth = S.ui.canvas.clientWidth;
        if (left < 0 || right > viewWidth) S.panX = 40 - parseFloat(board.style.left) * S.zoom;
      }
      applyView();
    }
    renderLayers();
    renderInspector();
  }

  // ---------------------------------------------------------------- element editing
  // Edits go into the section template (built.node); the frames are copies of it.
  const sectionRoot = (sid) => S.built.get(sid)?.node || null;
  function tplFor(sid, boardNode) {
    const n = boardNode?.getAttribute?.("data-rl-n");
    return n == null ? null : sectionRoot(sid)?.querySelector(`[data-rl-n="${n}"]`) || null;
  }
  function boardNodesFor(sel) {
    const n = sel?.tpl?.getAttribute("data-rl-n");
    if (n == null) return [];
    return ["desktop", "mobile"].map((k) => S.boards[k]?.secs.get(sel.sid)?.querySelector(`[data-rl-n="${n}"]`)).filter(Boolean);
  }
  function reindex(sid) {
    let n = 0;
    for (const node of sectionRoot(sid)?.querySelectorAll("*") || []) node.setAttribute("data-rl-n", n++);
  }
  function markSelection() {
    if (S.sel && !sectionRoot(S.sel.sid)?.contains(S.sel.tpl)) S.sel = null;
    for (const key of ["desktop", "mobile"]) {
      S.boards[key]?.shadow?.querySelectorAll("[data-rl-el-sel]").forEach((n) => n.removeAttribute("data-rl-el-sel"));
    }
    for (const n of boardNodesFor(S.sel)) { n.setAttribute("data-rl-el-sel", ""); n.removeAttribute("data-rl-hover"); }
  }
  function selectElement(sid, tpl) {
    S.sel = tpl ? { sid, tpl } : null;
    if (S.selected !== sid) { select(sid, { scroll: false }); return; }
    markSelection();
    renderLayers();
    renderInspector();
  }
  function afterEdit(sid) {
    renderSection(sid);
    markSelection();
    renderLayers();
    renderInspector();
  }

  // Undo history: a snapshot of the section before each change. Repeated changes to the same field merge.
  function checkpoint(sid, key = "") {
    const now = Date.now();
    const id = `${sid}:${key}`;
    if (key && S.lastCk?.id === id && now - S.lastCk.t < 1200) { S.lastCk.t = now; return; }
    S.lastCk = { id, t: now };
    S.history.push({ sid, html: sectionRoot(sid).innerHTML, n: S.sel?.sid === sid ? S.sel.tpl.getAttribute("data-rl-n") : null });
    if (S.history.length > 100) S.history.shift();
    S.future = [];
  }
  function undoRedo(redo) {
    const from = redo ? S.future : S.history, to = redo ? S.history : S.future;
    const entry = from.pop();
    if (!entry) return setStatus(redo ? "Nothing to redo." : "Nothing to undo.");
    const root = sectionRoot(entry.sid);
    if (!root) return;
    if (S.editing) cancelTextEdit();
    to.push({ sid: entry.sid, html: root.innerHTML, n: S.sel?.sid === entry.sid ? S.sel.tpl.getAttribute("data-rl-n") : null });
    root.innerHTML = entry.html;
    S.lastCk = null;
    const tpl = entry.n != null ? root.querySelector(`[data-rl-n="${entry.n}"]`) : null;
    S.sel = tpl ? { sid: entry.sid, tpl } : null;
    if (S.selected !== entry.sid) S.selected = entry.sid;
    afterEdit(entry.sid);
    setStatus(redo ? "Redone." : "Undone.");
  }

  const ownText = (n) => [...n.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim());
  // The element whose words a double-click edits: the clicked element or its nearest ancestor with text,
  // else its first descendant with text.
  function textTarget(node, secNode) {
    if (node.matches("input, select, textarea, img, svg, table, video")) return null;
    for (let n = node; n && n !== secNode; n = n.parentElement) {
      if (n.closest("svg")) continue;
      if (ownText(n)) return n;
    }
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      if (t.textContent.trim() && !t.parentElement.closest("svg")) return t.parentElement;
    }
    return null;
  }

  function startTextEdit(sid, node) {
    if (S.editing) commitTextEdit();
    S.editing = { sid, node, before: node.innerHTML };
    node.removeAttribute("data-rl-hover");
    node.setAttribute("contenteditable", "plaintext-only");
    node.setAttribute("spellcheck", "false");
    node.addEventListener("blur", () => { if (S.editing?.node === node) commitTextEdit(); }, { once: true });
    node.focus({ preventScroll: true });
    try {
      const range = document.createRange();
      range.selectNodeContents(node);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    } catch { /* selection inside a shadow root is best effort */ }
    setStatus("Editing text. Enter to save, Esc to cancel, Shift + Enter for a new line.");
  }

  function commitTextEdit() {
    const ed = S.editing;
    if (!ed) return;
    S.editing = null;
    const { sid, node } = ed;
    node.removeAttribute("contenteditable");
    node.removeAttribute("spellcheck");
    const tpl = tplFor(sid, node);
    const html = node.innerHTML.replace(/\n/g, "<br>");
    if (!tpl || html === ed.before) { setStatus(""); return; }
    // Icons and inline formatting stay; runtime attributes are dropped by the sanitizer.
    const fresh = sanitizeTree(parseBody(html));
    checkpoint(sid);
    tpl.replaceChildren(...[...fresh.childNodes].map((c) => tpl.ownerDocument.importNode(c, true)));
    reindex(sid);
    afterEdit(sid);
    setStatus("Text updated.");
  }

  function cancelTextEdit() {
    const ed = S.editing;
    if (!ed) return;
    S.editing = null;
    ed.node.removeAttribute("contenteditable");
    ed.node.removeAttribute("spellcheck");
    ed.node.innerHTML = ed.before;
    setStatus("");
  }

  function elementAction(act) {
    const sel = S.sel;
    if (!sel) return;
    const { sid, tpl } = sel;
    const root = sectionRoot(sid);
    if (act === "parent") {
      const parent = tpl.parentElement;
      selectElement(sid, parent && parent !== root ? parent : null);
      return;
    }
    if (act === "edit-text") {
      const node = boardNodesFor(sel)[0];
      const secNode = S.boards.desktop?.secs.get(sid) || S.boards.mobile?.secs.get(sid);
      const target = node && textTarget(node, secNode);
      if (target) { selectElement(sid, tplFor(sid, target)); startTextEdit(sid, boardNodesFor(S.sel)[0]); }
      return;
    }
    if (act === "up" && !tpl.previousElementSibling) return;
    if (act === "down" && !tpl.nextElementSibling) return;
    checkpoint(sid);
    if (act === "delete") {
      const next = tpl.nextElementSibling || tpl.previousElementSibling || (tpl.parentElement !== root ? tpl.parentElement : null);
      tpl.remove();
      S.sel = next ? { sid, tpl: next } : null;
    } else if (act === "duplicate") {
      const copy = tpl.cloneNode(true);
      tpl.after(copy);
      S.sel = { sid, tpl: copy };
    } else if (act === "up") tpl.previousElementSibling.before(tpl);
    else if (act === "down") tpl.nextElementSibling.after(tpl);
    else if (act === "clear-style") tpl.removeAttribute("style");
    reindex(sid);
    afterEdit(sid);
  }

  // A style change goes on the template and, for instant feedback, straight onto the frames.
  function setElementStyle(prop, value) {
    const sel = S.sel;
    if (!sel) return;
    checkpoint(sel.sid, prop);
    const targets = [sel.tpl, ...boardNodesFor(sel)];
    for (const t of targets) {
      if (value === "" || value == null) t.style.removeProperty(prop);
      else t.style.setProperty(prop, value);
      if (prop === "border-width" && parseFloat(value) > 0 && !t.style.borderStyle) t.style.setProperty("border-style", "solid");
    }
  }

  function setElementField(field, value) {
    const sel = S.sel;
    if (!sel) return;
    const { sid, tpl } = sel;
    checkpoint(sid, field);
    if (field === "text") {
      // Keep icons; replace the words.
      const icons = [...tpl.children].filter((c) => c.tagName.toLowerCase() === "svg");
      const lines = String(value).split("\n");
      const parts = lines.flatMap((line, i) => (i ? [tpl.ownerDocument.createElement("br"), tpl.ownerDocument.createTextNode(line)] : [tpl.ownerDocument.createTextNode(line)]));
      tpl.replaceChildren(...icons, ...parts);
      reindex(sid);
      renderSection(sid);
      markSelection();
      renderLayers();
      return;
    }
    if (field === "href") {
      const url = absUrl(value);
      if (url) tpl.setAttribute("href", url); else if (!value) tpl.removeAttribute("href");
    } else if (field === "src") {
      const url = absUrl(value, { image: true });
      if (url) tpl.setAttribute("src", url);
    } else if (field === "alt" || field === "placeholder") {
      tpl.setAttribute(field, String(value).slice(0, 300));
    }
    for (const n of boardNodesFor(sel)) for (const a of ["href", "src", "alt", "placeholder"]) {
      if (tpl.hasAttribute(a)) n.setAttribute(a, tpl.getAttribute(a)); else n.removeAttribute(a);
    }
  }

  // ---------------------------------------------------------------- canvas view
  function applyView() {
    if (!S.ui) return;
    S.ui.world.style.transform = `translate(${S.panX}px, ${S.panY}px) scale(${S.zoom})`;
    S.ui.world.style.setProperty("--z", S.zoom);
    S.ui.zoom.textContent = `${Math.round(S.zoom * 100)}%`;
  }
  function worldWidth() {
    return Object.values(S.boards).reduce((max, b) => Math.max(max, parseFloat(b.board.style.left) + b.width), 0);
  }
  function fit() {
    const box = S.ui.canvas.getBoundingClientRect();
    const width = worldWidth() || S.page.width;
    S.zoom = clamp((box.width - 80) / width, 0.05, 1);
    S.panX = (box.width - width * S.zoom) / 2;
    S.panY = 64;
    applyView();
  }
  function zoomAt(factor, cx, cy) {
    const z = clamp(S.zoom * factor, 0.05, 4);
    S.panX = cx - (cx - S.panX) * (z / S.zoom);
    S.panY = cy - (cy - S.panY) * (z / S.zoom);
    S.zoom = z;
    applyView();
  }

  let spaceDown = false;
  function onKey(e) {
    if (!S.visible) return;
    if (S.editing) {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancelTextEdit(); return; }
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); commitTextEdit(); return; }
      e.stopPropagation(); // keep the host page's shortcuts out of the text being typed
      return;
    }
    const typing = e.composedPath().some((n) => n.tagName === "INPUT" || n.tagName === "TEXTAREA" || n.tagName === "SELECT" || n.isContentEditable);
    if (e.key === "Escape") {
      e.stopPropagation();
      if (typing) { S.root.activeElement?.blur(); return; }
      if (S.sel) { elementAction("parent"); return; }
      if (S.selected) { select(null, { scroll: false }); return; }
      hide();
      return;
    }
    if (typing) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); e.stopPropagation(); undoRedo(e.shiftKey); return; }
    if (mod && e.key.toLowerCase() === "y") { e.preventDefault(); e.stopPropagation(); undoRedo(true); return; }
    if (S.sel) {
      const act = (e.key === "Delete" || e.key === "Backspace") ? "delete"
        : mod && e.key.toLowerCase() === "d" ? "duplicate"
        : e.altKey && e.key === "ArrowUp" ? "up"
        : e.altKey && e.key === "ArrowDown" ? "down"
        : e.key === "Enter" ? "edit-text" : null;
      if (act) { e.preventDefault(); e.stopPropagation(); elementAction(act); return; }
    }
    if (e.code === "Space") { spaceDown = true; S.ui.canvas.classList.add("space"); e.preventDefault(); e.stopPropagation(); }
    const box = S.ui.canvas.getBoundingClientRect();
    if ((e.ctrlKey || e.metaKey) && (e.key === "=" || e.key === "+")) { e.preventDefault(); zoomAt(1.25, box.width / 2, box.height / 2); }
    if ((e.ctrlKey || e.metaKey) && e.key === "-") { e.preventDefault(); zoomAt(0.8, box.width / 2, box.height / 2); }
    if (e.shiftKey && e.code === "Digit1") fit();
  }
  function onKeyUp(e) {
    if (e.code === "Space") { spaceDown = false; S.ui?.canvas.classList.remove("space"); }
  }

  function bindUI() {
    const { app, canvas } = S.ui;
    canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      const r = canvas.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
      else {
        const horizontal = e.shiftKey && !e.deltaX;
        S.panX -= horizontal ? e.deltaY : e.deltaX;
        S.panY -= horizontal ? 0 : e.deltaY;
        applyView();
      }
    }, { passive: false });
    let drag = null;
    canvas.addEventListener("pointerdown", (e) => {
      const onBackground = e.target === canvas || e.target === S.ui.world;
      if (!(spaceDown || e.button === 1 || (e.button === 0 && onBackground))) return;
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, panX: S.panX, panY: S.panY, moved: false };
      canvas.setPointerCapture(e.pointerId);
      canvas.classList.add("panning");
      e.preventDefault();
    });
    canvas.addEventListener("pointermove", (e) => {
      if (!drag || drag.id !== e.pointerId) return;
      S.panX = drag.panX + e.clientX - drag.x;
      S.panY = drag.panY + e.clientY - drag.y;
      drag.moved ||= Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) > 3;
      applyView();
    });
    const endDrag = (e) => {
      if (!drag || drag.id !== e.pointerId) return;
      if (!drag.moved && (e.target === canvas || e.target === S.ui.world) && S.selected) select(null, { scroll: false });
      drag = null;
      canvas.classList.remove("panning");
    };
    canvas.addEventListener("pointerup", endDrag);
    canvas.addEventListener("pointercancel", endDrag);

    app.addEventListener("click", (e) => {
      const button = e.target.closest("button");
      if (!button) return;
      if (button.dataset.frame) {
        const key = button.dataset.frame;
        const next = { ...S.frames, [key]: !S.frames[key] };
        if (!Object.values(next).some(Boolean)) return;
        S.frames = next;
        layoutBoards();
        fit();
        return;
      }
      if (button.dataset.elN != null) {
        const tpl = sectionRoot(S.selected)?.querySelector(`[data-rl-n="${button.dataset.elN}"]`);
        selectElement(S.selected, tpl || null);
        return;
      }
      if (button.dataset.elAct) { elementAction(button.dataset.elAct); return; }
      if (button.dataset.prop) { setElementStyle(button.dataset.prop, button.dataset.value); renderInspector(); return; }
      if (button.dataset.sid) { S.sel = null; select(button.dataset.sid); return; }
      const act = button.dataset.act;
      if (act === "undo" || act === "redo") { undoRedo(act === "redo"); return; }
      const box = canvas.getBoundingClientRect();
      if (act === "close") hide();
      else if (act === "zoom-in") zoomAt(1.25, box.width / 2, box.height / 2);
      else if (act === "zoom-out") zoomAt(0.8, box.width / 2, box.height / 2);
      else if (act === "fit") fit();
      else if (act === "export-html") downloadHtml();
      else if (act === "copy-html") copyHtml();
      else if (act === "regenerate") regenerate(S.selected, S.ui.inspector.querySelector("#rls-revision")?.value.trim() || "");
      else if (act === "retry-plan") startBuild();
      else if (act === "copy-section") copySection(S.selected);
    });
    app.addEventListener("input", (e) => {
      const t = e.target;
      if (t.dataset?.prop && t.tagName !== "BUTTON") {
        let value = t.value;
        if (value !== "" && t.dataset.scale) value = String(Math.round(parseFloat(value) * parseFloat(t.dataset.scale) * 100) / 100);
        else if (value !== "" && t.dataset.unit) value += t.dataset.unit;
        setElementStyle(t.dataset.prop, value);
        const label = t.parentElement.querySelector(":scope > span");
        if (t.type === "color" && label && t.dataset.prop !== "border-color") label.textContent = t.value;
        return;
      }
      if (t.dataset?.field && t.dataset.field !== "href" && t.dataset.field !== "src") { setElementField(t.dataset.field, t.value); return; }
      const key = t.dataset?.token;
      if (!key) return;
      S.tokens.colors[key] = e.target.value;
      S.sheets.tokens.replaceSync(tokenCss(S.tokens));
      const label = e.target.parentElement.querySelector("span");
      if (label) label.textContent = `${key} ${e.target.value}`;
    });
    app.addEventListener("change", (e) => {
      const field = e.target.dataset?.field;
      if (field === "href" || field === "src") { setElementField(field, e.target.value.trim()); return; }
      if (e.target.dataset?.token) runChecksAll();
    });
    addEventListener("keydown", onKey, true);
    addEventListener("keyup", onKeyUp, true);
  }

  // ---------------------------------------------------------------- panels
  function renderLayers() {
    if (!S.ui) return;
    const done = S.sections.filter((s) => S.built.get(s.id)?.status === "done").length;
    S.ui.layers.innerHTML = `<div class="rls-h">Layers <small>${done}/${S.sections.length} built</small></div>` +
      S.sections.map((sec) => {
        const b = S.built.get(sec.id);
        const layout = b?.layout || S.plan?.sections?.find((p) => p.id === sec.id)?.layout || "";
        const row = `<button class="rls-layer" data-sid="${sec.id}" aria-current="${S.selected === sec.id && !S.sel}">
          <i class="rls-dot ${b?.status || ""}" aria-label="${esc(b?.status || "queued")}"></i><span>${esc(sec.name)}</span><small>${esc(layout)}</small></button>`;
        return S.selected === sec.id && b?.status === "done" ? row + `<div class="rls-tree">${elementTree(sec.id)}</div>` : row;
      }).join("");
    S.ui.layers.querySelector('.rls-el[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }

  const KINDS = {
    h1: "Heading 1", h2: "Heading 2", h3: "Heading 3", h4: "Heading 4", h5: "Heading 5", h6: "Heading 6", p: "Text", span: "Text",
    strong: "Text", small: "Text", a: "Link", button: "Button", img: "Image", svg: "Icon", input: "Input", select: "Select",
    textarea: "Text area", label: "Label", table: "Table", ul: "List", ol: "List", li: "List item", nav: "Nav", header: "Header",
    footer: "Footer", section: "Section", form: "Form", figure: "Figure", td: "Cell", th: "Header cell", tr: "Row",
  };
  const elementKind = (n) => KINDS[n.tagName.toLowerCase()] || "Frame";
  function elementLabel(n) {
    const cls = (n.getAttribute("class") || "").split(/\s+/).find((c) => c && !c.startsWith("rl-")) || "";
    const words = ownText(n) || /^(a|button|h[1-6]|p|li|label|td|th)$/i.test(n.tagName) ? clean(n.textContent).slice(0, 30) : "";
    return { kind: elementKind(n), name: words || (cls ? `.${cls}` : "") };
  }
  // Plain words of an element, with line breaks, ignoring icons.
  function plainText(n) {
    let out = "";
    for (const c of n.childNodes) {
      if (c.nodeType === 3) out += c.textContent;
      else if (c.nodeType === 1 && c.tagName.toLowerCase() === "br") out += "\n";
      else if (c.nodeType === 1 && c.tagName.toLowerCase() !== "svg") out += plainText(c);
    }
    return out.replace(/[ \t]+/g, " ").trim();
  }

  function elementTree(sid) {
    const root = sectionRoot(sid);
    if (!root) return "";
    const rows = [];
    const walk = (node, depth) => {
      for (const child of node.children) {
        if (rows.length >= 300) return;
        const { kind, name } = elementLabel(child);
        const current = S.sel?.tpl === child;
        rows.push(`<button class="rls-layer rls-el" data-el-n="${child.getAttribute("data-rl-n")}" aria-current="${current}" style="padding-left:${22 + depth * 12}px">
          <i class="rls-glyph">${esc(kind.slice(0, 1))}</i><span>${esc(name || kind)}</span><small>${esc(name ? kind : "")}</small></button>`);
        if (!/^(svg|table|select)$/i.test(child.tagName)) walk(child, depth + 1);
      }
    };
    walk(root, 0);
    return rows.join("");
  }

  function renderElementInspector() {
    const { sid, tpl } = S.sel;
    const sec = S.sections.find((s) => s.id === sid);
    const node = boardNodesFor(S.sel)[0];
    const cs = node ? getComputedStyle(node) : null;
    const tag = tpl.tagName.toLowerCase();
    const root = sectionRoot(sid);
    const chain = [];
    for (let n = tpl; n && n !== root; n = n.parentElement) chain.unshift(n);
    const crumbs = chain.slice(-4).map((n) => `<button class="rls-crumb" data-el-n="${n.getAttribute("data-rl-n")}" aria-current="${n === tpl}">${esc(elementKind(n))}</button>`).join("<i>›</i>");
    const px = (v) => (cs ? Math.round(parseFloat(v) || 0) : "");
    const colorOf = (v) => { const c = rgba(v); return c && c.a > 0.02 ? hex(c) : ""; };
    const tokens = (prop) => `<div class="rls-tokens">${Object.keys(S.tokens.colors).map((k) =>
      `<button class="rls-tok" data-prop="${prop}" data-value="var(--color-${kebab(k)})" title="${k}" aria-label="${prop} ${k}" style="background:${esc(S.tokens.colors[k])}"></button>`).join("")}</div>`;
    const field = (label, control) => `<label class="rls-f"><span>${label}</span>${control}</label>`;
    const num = (prop, value, { unit = "px", min = 0, max = 400, step = 1, scale } = {}) =>
      `<input type="number" data-prop="${prop}" data-unit="${unit}" ${scale ? `data-scale="${scale}"` : ""} min="${min}" max="${max}" step="${step}" value="${value}">`;
    const seg = (prop, options, current) => `<div class="rls-seg">${options.map(([value, label]) =>
      `<button class="rls-btn" data-prop="${prop}" data-value="${value}" aria-pressed="${current === value}">${label}</button>`).join("")}</div>`;
    const textOnly = !/^(input|select|textarea|img|svg|table|video|tr|tbody|thead)$/.test(tag) &&
      ![...tpl.children].some((c) => !/^(svg|br|strong|b|em|i|span|small|u|s|code|mark)$/i.test(c.tagName)) && clean(tpl.textContent);
    const isBox = cs && /flex|grid/.test(cs.display);
    const fill = cs ? colorOf(cs.backgroundColor) : "";
    const ink = cs ? colorOf(cs.color) : "";
    const weight = cs ? String(Math.round(+cs.fontWeight / 100) * 100) : "";
    const lh = cs ? (cs.lineHeight === "normal" ? "" : (parseFloat(cs.lineHeight) / parseFloat(cs.fontSize)).toFixed(2)) : "";

    S.ui.inspector.innerHTML = `
      <div class="rls-h">${esc(elementKind(tpl))} <small>${esc(sec?.name || "")}</small></div>
      <div class="rls-sec"><div class="rls-crumbs">${crumbs}</div>
        <div class="rls-row">
          <button class="rls-btn ghost" data-el-act="parent" title="Esc">Select parent</button>
          ${textOnly ? `<button class="rls-btn ghost" data-el-act="edit-text" title="Enter or double-click">Edit text</button>` : ""}
        </div></div>
      ${textOnly || tag === "a" || tag === "img" || /^(input|textarea)$/.test(tag) ? `<div class="rls-h">Content</div><div class="rls-sec">
        ${textOnly ? `<textarea data-field="text" aria-label="Text">${esc(plainText(tpl))}</textarea>` : ""}
        ${tag === "a" ? field("Link", `<input type="url" data-field="href" value="${esc(tpl.getAttribute("href") || "")}" placeholder="https://">`) : ""}
        ${tag === "img" ? field("Alt text", `<input type="text" data-field="alt" value="${esc(tpl.getAttribute("alt") || "")}">`) + field("Image URL", `<input type="url" data-field="src" value="${esc(tpl.getAttribute("src") || "")}">`) : ""}
        ${/^(input|textarea)$/.test(tag) ? field("Placeholder", `<input type="text" data-field="placeholder" value="${esc(tpl.getAttribute("placeholder") || "")}">`) : ""}
      </div>` : ""}
      <div class="rls-h">Fill</div>
      <div class="rls-sec">
        <div class="rls-color"><input type="color" data-prop="background-color" value="${fill || "#ffffff"}" aria-label="Fill color"><span>${fill || "None"}</span>
          <button class="rls-btn" data-prop="background-color" data-value="transparent">None</button></div>
        ${tokens("background-color")}
      </div>
      <div class="rls-h">Text</div>
      <div class="rls-sec">
        <div class="rls-color"><input type="color" data-prop="color" value="${ink || "#000000"}" aria-label="Text color"><span>${ink}</span></div>
        ${tokens("color")}
        <div class="rls-grid">
          ${field("Size", num("font-size", px(cs?.fontSize), { min: 8, max: 160 }))}
          ${field("Weight", `<select data-prop="font-weight">${[300, 400, 500, 600, 700, 800, 900].map((w) => `<option value="${w}" ${String(w) === weight ? "selected" : ""}>${w}</option>`).join("")}</select>`)}
          ${field("Line height", num("line-height", lh, { unit: "", min: 0.8, max: 3, step: 0.05 }))}
          ${field("Letter sp.", num("letter-spacing", cs ? (parseFloat(cs.letterSpacing) || 0) : 0, { min: -10, max: 20, step: 0.1 }))}
        </div>
        ${seg("text-align", [["left", "Left"], ["center", "Center"], ["right", "Right"]], cs?.textAlign === "start" ? "left" : cs?.textAlign)}
      </div>
      <div class="rls-h">Layout</div>
      <div class="rls-sec">
        <div class="rls-grid">
          ${field("Padding ↕", num("padding-block", px(cs?.paddingTop)))}
          ${field("Padding ↔", num("padding-inline", px(cs?.paddingLeft)))}
          ${field("Margin ↕", num("margin-block", px(cs?.marginTop), { min: -200 }))}
          ${isBox ? field("Gap", num("gap", px(cs?.rowGap || cs?.gap))) : ""}
        </div>
        ${field("Width", `<select data-prop="width"><option value="">Auto</option><option value="100%">Fill container</option><option value="fit-content">Hug contents</option></select>`)}
        ${isBox ? seg("flex-direction", [["row", "Row"], ["column", "Column"]], cs.flexDirection) : ""}
        ${isBox ? `<div class="rls-grid">${field("Align", `<select data-prop="align-items">${["", "flex-start", "center", "flex-end", "stretch", "baseline"].map((v) => `<option value="${v}" ${cs.alignItems === v ? "selected" : ""}>${v || "—"}</option>`).join("")}</select>`)}
          ${field("Justify", `<select data-prop="justify-content">${["", "flex-start", "center", "flex-end", "space-between"].map((v) => `<option value="${v}" ${cs.justifyContent === v ? "selected" : ""}>${v || "—"}</option>`).join("")}</select>`)}</div>` : ""}
      </div>
      <div class="rls-h">Appearance</div>
      <div class="rls-sec">
        <div class="rls-grid">
          ${field("Radius", num("border-radius", px(cs?.borderTopLeftRadius)))}
          ${field("Opacity %", num("opacity", cs ? Math.round(+cs.opacity * 100) : 100, { unit: "", max: 100, scale: 0.01 }))}
          ${field("Border", num("border-width", px(cs?.borderTopWidth), { max: 20 }))}
          ${field("Shadow", `<select data-prop="box-shadow"><option value="">Keep</option><option value="none">None</option><option value="var(--shadow)">Design shadow</option></select>`)}
        </div>
        <div class="rls-color"><input type="color" data-prop="border-color" value="${(cs && colorOf(cs.borderTopColor)) || "#e2e6ec"}" aria-label="Border color"><span>Border color</span></div>
      </div>
      <div class="rls-h">Arrange</div>
      <div class="rls-sec"><div class="rls-row">
        <button class="rls-btn ghost" data-el-act="up" title="Alt + ↑">Move up</button>
        <button class="rls-btn ghost" data-el-act="down" title="Alt + ↓">Move down</button>
        <button class="rls-btn ghost" data-el-act="duplicate" title="Ctrl + D">Duplicate</button>
        <button class="rls-btn ghost" data-el-act="clear-style">Reset styles</button>
        <button class="rls-btn danger" data-el-act="delete" title="Delete">Delete</button>
      </div></div>`;
  }

  function renderInspector() {
    if (!S.ui) return;
    if (S.sel && S.selected === S.sel.sid && sectionRoot(S.sel.sid)?.contains(S.sel.tpl)) return renderElementInspector();
    const sec = S.sections.find((s) => s.id === S.selected);
    if (sec) return renderSectionInspector(sec);
    const t = S.tokens;
    const usage = S.usage.calls ? `${(S.usage.input + S.usage.output).toLocaleString()} tokens over ${S.usage.calls} AI call${S.usage.calls === 1 ? "" : "s"}` : "";
    const checks = collectChecks();
    S.ui.inspector.innerHTML = `
      <div class="rls-h">Design</div>
      <div class="rls-sec">
        ${S.plan?.summary ? `<p>${esc(S.plan.summary)}</p>` : `<p class="rls-muted">${S.error ? "" : "Planning the design system…"}</p>`}
        ${S.plan?.direction ? `<p class="rls-muted">${esc(S.plan.direction)}</p>` : ""}
        ${S.error ? `<p class="rls-err">${esc(S.error)}</p><div class="rls-row"><button class="rls-btn primary" data-act="retry-plan">Try again</button></div>` : ""}
      </div>
      <div class="rls-h">Colors</div>
      <div class="rls-sec"><div class="rls-swatches">${Object.entries(t.colors).map(([k, v]) => {
        const value = hex(rgba(v)) || "#000000";
        return `<label class="rls-swatch"><input type="color" data-token="${k}" value="${value}" aria-label="${k} color"><span>${k} ${esc(v)}</span></label>`;
      }).join("")}</div></div>
      <div class="rls-h">Typography</div>
      <div class="rls-sec"><dl class="rls-kv">
        <dt>Headings</dt><dd title="${esc(t.fonts.heading)}">${esc(t.fonts.heading)}</dd>
        <dt>Body</dt><dd title="${esc(t.fonts.body)}">${esc(t.fonts.body)}</dd>
        <dt>Scale</dt><dd>${Object.values(t.scale).map(esc).join(" · ")}</dd>
        <dt>Radius</dt><dd>${Object.values(t.radius).map(esc).join(" · ")}</dd>
        <dt>Width</dt><dd>${esc(t.maxWidth)}</dd>
      </dl></div>
      <div class="rls-h">Checks</div>
      <div class="rls-sec">${checks.length ? `<ul class="rls-list">${checks.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>` : `<p class="rls-muted">No problems found in the built sections.</p>`}
        ${usage ? `<p class="rls-muted">${usage}</p>` : ""}</div>`;
  }

  function renderSectionInspector(sec) {
    const b = S.built.get(sec.id) || {};
    const planned = S.plan?.sections?.find((p) => p.id === sec.id);
    const missing = missingItems(sec, b);
    const draft = S.ui.inspector.querySelector("#rls-revision")?.value || "";
    S.ui.inspector.innerHTML = `
      <div class="rls-h">${esc(sec.name)} <small>${esc(b.status || "queued")}</small></div>
      <div class="rls-sec">
        ${b.layout || planned?.layout ? `<span class="rls-chip">${esc(b.layout || planned.layout)}</span>` : ""}
        ${planned?.background ? `<span class="rls-chip">bg: ${esc(planned.background)}</span>` : ""}
        ${planned?.brief ? `<p>${esc(planned.brief)}</p>` : ""}
        ${b.notes ? `<p class="rls-muted">${esc(b.notes)}</p>` : ""}
        ${b.error ? `<p class="rls-err">${esc(b.error)}</p>` : ""}
        <p class="rls-muted">${sec.items.length} content item${sec.items.length === 1 ? "" : "s"} from the original section.</p>
      </div>
      ${missing.length ? `<div class="rls-h">Not placed</div><div class="rls-sec"><ul class="rls-list">${missing.map((i) => `<li>${esc(i.type)}: ${esc((i.text || i.alt || i.label || "").slice(0, 70))}</li>`).join("")}</ul></div>` : ""}
      ${b.copyEdits?.length ? `<div class="rls-h">Copy changes</div><div class="rls-sec"><ul class="rls-list">${b.copyEdits.map((c) => `<li><s>${esc(c.from.slice(0, 80))}</s><br>${esc(c.to.slice(0, 80))}</li>`).join("")}</ul></div>` : ""}
      ${b.contrastFixes ? `<div class="rls-sec"><p class="rls-muted">${b.contrastFixes} text color${b.contrastFixes === 1 ? " was" : "s were"} adjusted to keep 4.5:1 contrast.</p></div>` : ""}
      <div class="rls-h">Revise this section</div>
      <div class="rls-sec">
        <textarea id="rls-revision" placeholder="e.g. Make this bolder, put the image on the left, use a 2-column grid" aria-label="Revision request for this section">${esc(draft)}</textarea>
        <div class="rls-row">
          <button class="rls-btn primary" data-act="regenerate" ${b.status === "building" || !S.plan ? "disabled" : ""}>Regenerate</button>
          <button class="rls-btn ghost" data-act="copy-section" ${b.status === "done" ? "" : "disabled"}>Copy HTML</button>
        </div>
      </div>`;
  }

  const REQUIRED_TYPES = new Set(["heading", "button", "link", "input"]);
  function missingItems(sec, built) {
    if (built.status !== "done" || !built.used) return [];
    return sec.items.filter((i) => REQUIRED_TYPES.has(i.type) && !built.used.has(i.ref));
  }

  function collectChecks() {
    const out = [];
    for (const sec of S.sections) {
      const b = S.built.get(sec.id);
      if (!b) continue;
      if (b.status === "error") out.push(`${sec.name}: couldn't be built.`);
      const missing = missingItems(sec, b);
      if (missing.length) out.push(`${sec.name}: ${missing.length} heading, link, button or field${missing.length === 1 ? " is" : "s are"} not placed.`);
      if (b.contrastFixes) out.push(`${sec.name}: ${b.contrastFixes} low-contrast text color${b.contrastFixes === 1 ? "" : "s"} corrected.`);
      if (b.copyEdits?.length) out.push(`${sec.name}: ${b.copyEdits.length} short copy change${b.copyEdits.length === 1 ? "" : "s"}.`);
    }
    return out;
  }

  // ---------------------------------------------------------------- assembling AI output
  // Each item appears once. When the AI used a ref twice, keep the element that fits it best.
  function dedupeRefs(container) {
    const byRef = new Map();
    for (const node of container.querySelectorAll("[data-ref]")) {
      const ref = node.getAttribute("data-ref");
      byRef.set(ref, [...(byRef.get(ref) || []), node]);
    }
    for (const [ref, nodes] of byRef) {
      if (nodes.length < 2) continue;
      const type = S.refs.get(ref)?.type;
      const fits = { input: "input, select, textarea", image: "img", table: "table", icon: "svg", link: "a", button: "button, a" }[type];
      const keep = (fits && nodes.find((n) => n.matches(fits))) || nodes[0];
      for (const n of nodes) if (n !== keep && !n.contains(keep) && container.contains(n)) n.remove();
    }
  }

  // Headings the AI typed itself that repeat real content from the page (a second "Vendors" title).
  function dropCopiedHeadings(container, sid) {
    const texts = new Set([...S.refs.values()].filter((i) => i.section !== sid).map((i) => clean(i.text || "").toLowerCase()).filter((t) => t.length > 1));
    for (const h of container.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
      if (h.hasAttribute("data-ref") || h.querySelector("[data-ref]") || h.closest("[data-ref]")) continue;
      if (texts.has(clean(h.textContent).toLowerCase())) h.remove();
    }
  }

  function hydrate(container, sid, used, copyEdits) {
    const doc = container.ownerDocument;
    dedupeRefs(container);
    dropCopiedHeadings(container, sid);
    for (const node of [...container.querySelectorAll("[data-ref]")]) {
      if (!container.contains(node)) continue;
      const ref = node.getAttribute("data-ref");
      const item = S.refs.get(ref);
      if (!item || item.section !== sid) { node.removeAttribute("data-ref"); continue; }
      used.add(ref);
      const tag = node.tagName.toLowerCase();
      if (item.type === "image") {
        let img = tag === "img" ? node : node.querySelector("img");
        if (!img) { img = doc.createElement("img"); node.replaceChildren(img); }
        img.setAttribute("src", item.src);
        img.setAttribute("alt", item.alt || "");
        img.setAttribute("loading", "lazy");
        img.setAttribute("decoding", "async");
        if (item.w && item.h && !img.hasAttribute("width")) { img.setAttribute("width", item.w); img.setAttribute("height", item.h); }
        if (item.href && tag === "a") node.setAttribute("href", item.href);
      } else if (item.type === "icon") {
        const svg = item.svg ? sanitizeTree(parseBody(item.svg)).querySelector("svg") : null;
        if (svg) {
          const imported = doc.importNode(svg, true);
          if (!imported.getAttribute("width")) imported.setAttribute("width", item.w);
          if (!imported.getAttribute("height")) imported.setAttribute("height", item.h);
          if (tag === "svg") {
            imported.setAttribute("data-ref", ref);
            if (node.getAttribute("class")) imported.setAttribute("class", node.getAttribute("class"));
            node.replaceWith(imported);
          } else node.replaceChildren(imported);
        }
        if (item.href && tag === "a") node.setAttribute("href", item.href);
      } else if (item.type === "input") {
        const fieldTag = item.inputType === "select" || item.inputType === "textarea" ? item.inputType : "input";
        let field = node;
        if (tag !== fieldTag) {
          field = doc.createElement(fieldTag);
          if (/^(input|select|textarea)$/.test(tag)) {
            if (node.getAttribute("class")) field.setAttribute("class", node.getAttribute("class"));
            node.replaceWith(field);
          } else node.replaceChildren(field);
        }
        if (fieldTag === "input") field.setAttribute("type", item.inputType || "text");
        if (item.placeholder) field.setAttribute("placeholder", item.placeholder);
        if (item.label) field.setAttribute("aria-label", item.label);
        if (fieldTag === "select") {
          field.replaceChildren(...(item.options || []).map((text) => { const o = doc.createElement("option"); o.textContent = text; return o; }));
        }
      } else if (item.type === "table") {
        // Rows come from the original table; the cell markup was built by Redline, not the AI.
        let table = node;
        if (tag !== "table") { table = doc.createElement("table"); node.replaceChildren(table); }
        const head = item.columns.length ? `<thead><tr>${item.columns.map((c) => `<th scope="col">${esc(c)}</th>`).join("")}</tr></thead>` : "";
        const body = `<tbody>${item.rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody>`;
        const parsed = new DOMParser().parseFromString(`<table>${head}${body}</table>`, "text/html").querySelector("table");
        table.replaceChildren(...[...parsed.childNodes].map((n) => doc.importNode(n, true)));
      } else if (item.type === "text") {
        if (item.html) node.replaceChildren(...sanitizeTree(parseBody(item.html), { inline: true }).childNodes);
        else node.textContent = item.fullText || item.text;
      } else {
        // Headings, buttons, links and labels: the AI may tighten the wording.
        const written = clean(node.textContent);
        if (!written || written.length > 240) node.textContent = item.text;
        else if (written !== item.text) copyEdits.push({ from: item.text, to: written });
        if (item.href && tag === "a") node.setAttribute("href", item.href);
        if (item.active) node.setAttribute("aria-current", "page");
        if (item.disabled) { if (tag === "button") node.setAttribute("disabled", ""); else node.setAttribute("aria-disabled", "true"); }
        // The original icon goes in front of the text, unless the AI already drew one.
        const svg = item.iconSvg && !node.querySelector("svg") ? sanitizeTree(parseBody(item.iconSvg)).querySelector("svg") : null;
        if (svg) {
          const icon = doc.importNode(svg, true);
          const size = String(clamp(item.iconSize || 18, 12, 28));
          icon.setAttribute("width", size);
          icon.setAttribute("height", size);
          icon.setAttribute("class", "rl-icon");
          icon.setAttribute("aria-hidden", "true");
          node.prepend(icon);
        }
      }
    }
  }

  function assembleSection(sec, plan) {
    const html = String(plan?.html || "");
    if (!html.trim()) throw new Error("The AI returned an empty section.");
    const body = sanitizeTree(parseBody(html.slice(0, 60000)));
    const used = new Set();
    const copyEdits = [];
    hydrate(body, sec.id, used, copyEdits);
    // Images the AI wrote itself have no source left after sanitizing.
    body.querySelectorAll("img:not([src])").forEach((img) => img.remove());
    let n = 0;
    for (const node of body.querySelectorAll("*")) node.setAttribute("data-rl-n", n++);
    const css = cleanCss(plan.css);
    return {
      node: body, css, sheet: makeSheet(scopeSection(sec.id, css)), used, copyEdits,
      layout: clean(plan.layout).slice(0, 40), notes: clean(plan.notes).slice(0, 400),
    };
  }

  // Low-contrast text gets the nearest readable token color. Checked on the desktop board.
  function fixContrast(sid) {
    const built = S.built.get(sid);
    const node = S.boards.desktop?.secs.get(sid);
    if (!built?.node || !node) return;
    const artboardBg = rgba(S.tokens.colors.bg) || { r: 255, g: 255, b: 255, a: 1 };
    const candidates = [S.tokens.colors.text, S.tokens.colors.onAccent, S.tokens.colors.onInverse, "#111111", "#ffffff"].map(rgba).filter(Boolean);
    let fixes = 0;
    for (const textEl of node.querySelectorAll("*")) {
      if (![...textEl.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim())) continue;
      const cs = getComputedStyle(textEl);
      const fg = rgba(cs.color);
      if (!fg) continue;
      let bg = null, bgEl = null;
      for (let n = textEl; n && n !== node.parentNode; n = n.parentElement) {
        const ncs = getComputedStyle(n);
        if (ncs.backgroundImage && ncs.backgroundImage !== "none") { bg = "skip"; break; }
        const c = rgba(ncs.backgroundColor);
        if (c && c.a > 0.5) { bg = c.a < 1 ? blend(c, artboardBg) : c; bgEl = n; break; }
      }
      if (bg === "skip") continue;
      bg ||= artboardBg;
      const size = parseFloat(cs.fontSize);
      const large = size >= 24 || (size >= 18.6 && +cs.fontWeight >= 700);
      const need = large ? 3 : 4.5;
      const visibleFg = fg.a < 1 ? blend(fg, bg) : fg;
      if (contrast(visibleFg, bg) >= need) continue;
      const target = built.node.querySelector(`[data-rl-n="${textEl.getAttribute("data-rl-n")}"]`);
      if (!target) continue;
      // Light text on a coloured fill (a button, a badge, the active nav item): deepen the fill, keep the text.
      const bgTarget = bgEl && bgEl !== node && built.node.querySelector(`[data-rl-n="${bgEl.getAttribute("data-rl-n")}"]`);
      const deeper = lum(visibleFg) > 0.6 && bgTarget && Math.max(bg.r, bg.g, bg.b) - Math.min(bg.r, bg.g, bg.b) > 40
        ? shiftToContrast(bg, visibleFg, need, { toward: 0, maxStep: 0.4 }) : null;
      if (deeper) { bgTarget.style.setProperty("background-color", hex(deeper), "important"); fixes++; continue; }
      // Otherwise the same hue, darker or lighter; a neutral token only as a last resort.
      const better = shiftToContrast(visibleFg, bg, need) ||
        candidates.find((c) => contrast(c, bg) >= need) || [...candidates].sort((a, b) => contrast(b, bg) - contrast(a, bg))[0];
      if (!better) continue;
      target.style.setProperty("color", hex(better), "important");
      fixes++;
    }
    built.contrastFixes = (built.contrastFixes || 0) + fixes;
    if (fixes) renderSection(sid);
  }

  async function runChecksAll() {
    await twoFrames();
    for (const sec of S.sections) if (S.built.get(sec.id)?.status === "done") fixContrast(sec.id);
    renderInspector();
  }

  // ---------------------------------------------------------------- AI orchestration
  function addUsage(usage) {
    S.usage.calls++;
    if (usage && Number.isFinite(+usage.input)) { S.usage.input += +usage.input; S.usage.output += +usage.output || 0; }
    S.opts?.onUsage?.(usage);
  }

  function planPayload() {
    return {
      url: S.page.url, title: S.page.title, width: S.page.width, brand: S.brand,
      pageKind: S.shell.kind, shell: S.shell,
      sections: S.sections.map((s) => {
        const counts = {};
        for (const i of s.items) counts[i.type] = (counts[i.type] || 0) + 1;
        return {
          id: s.id, name: s.name, area: s.area, hint: s.hint, y: Math.round(s.rect.y), height: Math.round(s.rect.h), width: Math.round(s.rect.w), background: s.bg, counts,
          tables: s.items.filter((i) => i.type === "table").map((t) => `${t.rowCount} rows; columns: ${t.columns.map((c, k) => `${c || "(blank)"} [${t.columnKinds[k]}]`).join(", ")}`),
          headings: s.items.filter((i) => i.type === "heading").slice(0, 6).map((i) => `h${i.level}: ${i.text.slice(0, 100)}`),
          sample: s.items.filter((i) => i.type === "text").slice(0, 3).map((i) => i.text.slice(0, 140)),
          actions: s.items.filter((i) => i.type === "button" || (i.type === "link" && !i.card)).slice(0, 10).map((i) => i.text.slice(0, 40)),
          images: s.items.filter((i) => i.type === "image").slice(0, 8).map((i) => `${i.w}x${i.h}${i.alt ? ` "${i.alt.slice(0, 50)}"` : ""}`),
        };
      }),
    };
  }

  function overviewImage() {
    if (!S.capture) return null;
    const { canvas } = S.capture;
    const k = Math.min(1, 640 / canvas.width, 3000 / canvas.height);
    const out = document.createElement("canvas");
    out.width = Math.max(1, Math.round(canvas.width * k));
    out.height = Math.max(1, Math.round(canvas.height * k));
    out.getContext("2d").drawImage(canvas, 0, 0, out.width, out.height);
    return out.toDataURL("image/jpeg", 0.7);
  }

  async function startBuild() {
    const token = ++S.token;
    S.error = "";
    S.plan = null;
    S.built.clear();
    for (const sec of S.sections) S.built.set(sec.id, { status: "queued" });
    adoptBoardSheets();
    S.sections.forEach((s) => renderSection(s.id));
    renderLayers();
    renderInspector();
    setStatus(`Planning the design system with ${S.opts.providerName}…`);
    let plan;
    try {
      const images = [cropJpeg(S.capture, 0, innerHeight, 1280, 900), overviewImage()].filter(Boolean);
      const res = await S.opts.requestAI({ type: "studio-plan", page: planPayload(), images, brief: S.opts.brief, skillId: S.opts.skillId });
      if (token !== S.token) return;
      addUsage(res.usage);
      plan = res.plan || {};
    } catch (err) {
      if (token !== S.token) return;
      S.error = String(err?.message || err);
      setStatus("The design plan failed.", { error: true });
      renderInspector();
      return;
    }
    S.plan = {
      summary: clean(plan.summary).slice(0, 300),
      direction: clean(plan.direction).slice(0, 600),
      sections: Array.isArray(plan.sections) ? plan.sections.filter((p) => p && typeof p.id === "string").map((p) => ({
        id: p.id, name: clean(p.name).slice(0, 40), layout: clean(p.layout).slice(0, 40),
        brief: clean(p.brief).slice(0, 700), background: clean(p.background).slice(0, 20),
      })) : [],
    };
    for (const p of S.plan.sections) {
      const sec = S.sections.find((s) => s.id === p.id);
      if (sec && p.name) sec.name = p.name;
    }
    S.tokens = validateTokens(plan.tokens);
    S.globalCss = cleanCss(plan.globalCss, 6000);
    S.sheets.tokens.replaceSync(tokenCss(S.tokens));
    S.sheets.global.replaceSync(scopeGlobal(S.globalCss));
    S.sections.forEach((s) => renderSection(s.id));
    renderLayers();
    renderInspector();

    let next = 0, finished = 0;
    const workers = Math.min(CONCURRENCY, S.sections.length);
    const worker = async () => {
      while (next < S.sections.length && token === S.token) {
        const sec = S.sections[next++];
        await buildSection(sec, token);
        finished++;
        if (token === S.token) setStatus(`Built ${finished} of ${S.sections.length} sections…`);
      }
    };
    setStatus(`Building ${S.sections.length} sections with ${workers} agent${workers === 1 ? "" : "s"}…`);
    await Promise.all(Array.from({ length: workers }, worker));
    if (token !== S.token) return;
    const failed = S.sections.filter((s) => S.built.get(s.id)?.status === "error").length;
    setStatus(failed ? `Done, but ${failed} section${failed === 1 ? "" : "s"} failed. Select one to try again.` : "Redesign complete. Select a section to revise it.", { error: !!failed });
    renderInspector();
  }

  async function buildSection(sec, token, revision = "") {
    const previous = S.built.get(sec.id);
    const revising = !!revision && previous?.status === "done";
    S.built.set(sec.id, revising ? { ...previous, status: "building", error: "" } : { status: "building" });
    if (!revising) renderSection(sec.id);
    renderLayers();
    if (S.selected === sec.id) renderInspector();
    const index = S.sections.indexOf(sec);
    const planned = S.plan.sections.find((p) => p.id === sec.id) || {};
    try {
      const res = await S.opts.requestAI({
        type: "studio-section",
        page: { url: S.page.url, title: S.page.title, width: S.page.width },
        design: { summary: S.plan.summary, direction: S.plan.direction, tokens: S.tokens, tokenVars: Object.keys(tokenVars(S.tokens)), globalCss: S.globalCss.slice(0, 1500) },
        section: {
          id: sec.id, name: sec.name, layout: planned.layout, brief: planned.brief, background: planned.background,
          area: sec.area, pageKind: S.shell.kind,
          position: `${index + 1} of ${S.sections.length}`,
          original: { height: Math.round(sec.rect.h), width: Math.round(sec.rect.w), background: sec.bg },
          previous: S.sections[index - 1]?.name || null, next: S.sections[index + 1]?.name || null,
          items: sec.items.map(aiItem),
        },
        image: cropJpeg(S.capture, sec.rect.y, sec.rect.h, 1280, 1400),
        brief: S.opts.brief, skillId: S.opts.skillId,
        revision: revision || null,
        currentHtml: revising ? templateForAI(previous.node).slice(0, 20000) : null,
        currentCss: revising ? previous.css.slice(0, 12000) : null,
      });
      if (token !== S.token) return;
      addUsage(res.usage);
      S.built.set(sec.id, { status: "done", ...assembleSection(sec, res.plan) });
      // Undo steps for the old version no longer fit the new markup and CSS.
      S.history = S.history.filter((h) => h.sid !== sec.id);
      S.future = S.future.filter((h) => h.sid !== sec.id);
      if (S.sel?.sid === sec.id) S.sel = null;
      adoptBoardSheets();
      renderSection(sec.id);
      await twoFrames();
      fixContrast(sec.id);
    } catch (err) {
      if (token !== S.token) return;
      const error = String(err?.message || err);
      if (revising) S.built.set(sec.id, { ...previous, error });
      else {
        S.built.set(sec.id, { status: "error", error });
        renderSection(sec.id);
      }
    }
    renderLayers();
    if (S.selected === sec.id || !S.selected) renderInspector();
  }

  async function regenerate(sid, note) {
    const sec = S.sections.find((s) => s.id === sid);
    if (!sec || !S.plan || S.built.get(sid)?.status === "building") return;
    setStatus(`Rebuilding ${sec.name}…`);
    await buildSection(sec, S.token, note || "Try a stronger, clearly different take on this section while following the design system.");
    const error = S.built.get(sid)?.error;
    setStatus(error ? `${sec.name}: ${error}` : `${sec.name} rebuilt.`, { error: !!error });
  }

  // ---------------------------------------------------------------- export
  function stripRuntimeAttrs(node) {
    const copy = node.cloneNode(true);
    copy.querySelectorAll("[data-rl-n]").forEach((n) => n.removeAttribute("data-rl-n"));
    return copy.innerHTML;
  }

  // What the AI sees when revising: its own structure, with Redline-filled content emptied again.
  function templateForAI(node) {
    const copy = node.cloneNode(true);
    copy.querySelectorAll("[data-rl-n]").forEach((n) => n.removeAttribute("data-rl-n"));
    for (const n of copy.querySelectorAll("[data-ref]")) {
      const type = S.refs.get(n.getAttribute("data-ref"))?.type;
      if (type === "table" || type === "text" || type === "icon") n.replaceChildren();
      if (type === "image") n.removeAttribute("src");
    }
    return copy.innerHTML;
  }

  function shellClass() {
    return S.shell.kind === "app"
      ? `rl-shell rl-shell-app rl-sidebar-${S.shell.side} rl-topbar-${S.shell.topbar}`
      : "rl-shell rl-shell-flow";
  }

  function exportDocument() {
    const done = S.sections.filter((s) => S.built.get(s.id)?.status === "done");
    const css = [BASE_CSS, tokenCss(S.tokens), scopeGlobal(S.globalCss), ...done.map((s) => scopeSection(s.id, S.built.get(s.id).css))].join("\n\n");
    const secHtml = (s) => `<div class="rl-sec" data-rl-section="${s.id}">\n${stripRuntimeAttrs(S.built.get(s.id).node)}\n</div>`;
    const inner = S.shell.kind === "app"
      ? ["topbar", "sidebar", "main"].map((area) => {
        const list = done.filter((s) => s.area === area);
        return list.length ? `<div class="rl-area rl-area-${area}">\n${list.map(secHtml).join("\n")}\n</div>` : "";
      }).filter(Boolean).join("\n")
      : done.map(secHtml).join("\n");
    const body = `<div class="${shellClass()}">\n${inner}\n</div>`;
    return `<!doctype html>
<html lang="${esc(document.documentElement.lang || "en")}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(S.page.title || "Page")} · Redline redesign</title>
<!-- Generated by Redline Studio from ${esc(S.page.url).replace(/--/g, "-&#45;")}. Links and images point at the original site. -->
<style>
body { margin: 0; }
${css}
</style>
</head>
<body>
<div class="rl-artboard">
${body}
</div>
</body>
</html>
`;
  }

  async function writeClipboard(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch {}
    const area = document.createElement("textarea");
    area.value = text;
    area.style.cssText = "position:fixed;left:-9999px;top:0;";
    S.root.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }

  function anyBuilt() {
    if (S.sections.some((s) => S.built.get(s.id)?.status === "done")) return true;
    setStatus("Nothing has been built yet.", { error: true });
    return false;
  }

  function downloadHtml() {
    if (!anyBuilt()) return;
    const url = URL.createObjectURL(new Blob([exportDocument()], { type: "text/html" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `redline-${location.hostname || "page"}-redesign.html`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    setStatus("Exported a standalone HTML file of the redesign.");
  }

  async function copyHtml() {
    if (!anyBuilt()) return;
    setStatus(await writeClipboard(exportDocument()) ? "Copied the redesign as a standalone HTML document." : "Couldn't copy to the clipboard.");
  }

  async function copySection(sid) {
    const built = S.built.get(sid);
    if (built?.status !== "done") return;
    const text = `<style>\n${scopeSection(sid, built.css)}\n</style>\n<div class="rl-sec" data-rl-section="${sid}">\n${stripRuntimeAttrs(built.node)}\n</div>`;
    setStatus(await writeClipboard(text) ? "Copied this section's HTML and CSS. It uses the design tokens from the full export." : "Couldn't copy to the clipboard.");
  }

  // ---------------------------------------------------------------- public API
  function show() {
    if (!S.host) return;
    S.host.style.display = "block";
    S.visible = true;
    S.ui.canvas.focus({ preventScroll: true });
  }
  function hide() {
    if (!S.host) return;
    S.host.style.display = "none";
    S.visible = false;
    S.opts?.onClose?.();
  }
  function destroy() {
    S.token++;
    destroyUI();
    S.visible = false;
    if (S.captureUrl) URL.revokeObjectURL(S.captureUrl);
    S.captureUrl = "";
    S.capture = null;
  }

  // Resolves once the studio is on screen; planning and building continue in the background.
  async function launch(opts) {
    destroy();
    S.opts = { providerName: "the AI", ...opts };
    S.usage = { input: 0, output: 0, calls: 0 };
    S.selected = null;
    S.frames = { original: true, desktop: true, mobile: true };
    S.page = { url: location.href, title: document.title, width: innerWidth };
    S.captureError = "";
    opts.hideHost?.();
    try {
      // Capture first: the scroll pass also loads lazy images before the page is read.
      S.capture = await captureFullPage(Math.min(MAX_DOC_Y, innerHeight * 12));
    } catch (err) {
      S.capture = null;
      S.captureError = `No screenshot: ${String(err?.message || err)}`;
    } finally {
      opts.showHost?.();
    }
    const { groups, shell } = groupSections(findSectionElements());
    S.shell = shell;
    S.refs = new Map();
    S.sections = groups.map((group, i) => {
      const sid = `s${i}`;
      const items = collectItems(group, sid, S.refs);
      const first = group.els[0];
      const bg = effectivePageBg(first);
      return {
        id: sid, rect: group.rect, items, area: group.area, name: group.area === "sidebar" ? "Sidebar" : group.area === "topbar" ? "Top bar" : sectionName(group, items, i),
        hint: clean([first.tagName.toLowerCase(), first.id, typeof first.className === "string" ? first.className : "", first.getAttribute("role")].join(" ")).slice(0, 100),
        bg: bg.image ? `${bg.color || "unknown"} with image or gradient` : bg.color,
      };
    }).filter((s) => s.items.length);
    if (!S.sections.length) throw new Error("Redline couldn't find page sections to rebuild on this page.");
    S.brand = brandFacts(S.capture);
    if (S.capture) {
      const blob = await new Promise((resolve) => S.capture.canvas.toBlob(resolve, "image/jpeg", 0.86));
      S.captureUrl = blob ? URL.createObjectURL(blob) : "";
    }
    S.tokens = baseTokens();
    S.globalCss = "";
    buildUI();
    show();
    startBuild();
  }

  globalThis.RedlineStudio = {
    launch, show, hide, destroy,
    isOpen: () => S.visible,
    hasResult: () => !!S.host,
  };
})();
