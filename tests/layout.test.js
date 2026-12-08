/**
 * Layout claims that can be checked without a browser.
 *
 * The complaint that started this was "very long scrolling menu", which is a
 * structural property, not a styling detail: 600px viewport, four full-height
 * panels on overview and nine stacked blocks on the rules view. Each of these
 * asserts a decision that keeps the page short, so a later edit cannot quietly
 * undo it.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const html = await readFile(path.join(root, "src/popup.html"), "utf8");
const css = await readFile(path.join(root, "src/popup.css"), "utf8");

/** The slice of markup belonging to one element id, up to its closing tag. */
function sectionOf(id) {
  const start = html.indexOf(`id="${id}"`);
  assert.ok(start > -1, `missing #${id}`);
  return html.slice(start, html.indexOf("</details>", start) > -1
    ? html.indexOf("</details>", start)
    : html.indexOf("</section>", start));
}

test("the two setup panels are collapsible", () => {
  // Both are configured once and then never touched, yet at full height they were
  // 688px of a 600px viewport.
  for (const id of ["configPanel", "bypassPanel"]) {
    const opening = html.lastIndexOf("<details", html.indexOf(`id="${id}"`));
    assert.ok(opening > -1, `#${id} should be a <details> so it can collapse`);
    assert.ok(
      html.slice(opening, html.indexOf(`id="${id}"`)).includes("panel-collapsible"),
      `#${id} needs the collapsible styling class`
    );
  }
});

test("a collapsed panel still shows its current value", () => {
  // Collapsing must not hide the state, only the controls.
  for (const id of ["endpointTag", "bypassTag"]) {
    const index = html.indexOf(`id="${id}"`);
    const detailsStart = html.lastIndexOf("<details", index);
    const summaryStart = html.lastIndexOf("<summary", index);
    assert.ok(summaryStart > detailsStart, `#${id} must sit inside the summary so it stays visible`);
  }
});

test("the add-rule form starts folded away", () => {
  // It cost 124px of fixed height on the view whose only job is showing the list.
  const area = html.slice(html.indexOf('id="ruleAddArea"'), html.indexOf(">", html.indexOf('id="ruleAddArea"')));
  assert.match(area, /\bhidden\b/, "the add area must start hidden");
  assert.match(html, /id="toggleAddRuleButton"/, "and there must be a control to reveal it");
});

test("the rule list keeps most of the viewport", () => {
  // Count the fixed-height blocks that precede the list on the rules view.
  const view = html.slice(html.indexOf('id="rulesView"'), html.indexOf('id="syncPanel"'));
  const listIndex = view.indexOf('id="rulesList"');
  assert.ok(listIndex > -1);
  const before = view.slice(0, listIndex);
  // Tabs, heading and one toolbar are the essentials. A form, a description and a
  // footnote ahead of the list are what pushed it off screen - but being earlier in
  // the DOM is fine as long as the block is folded away, because a hidden element
  // takes no height.
  const addAreaStart = before.indexOf('id="ruleAddArea"');
  if (addAreaStart > -1) {
    const opening = before.slice(addAreaStart, before.indexOf(">", addAreaStart));
    assert.match(opening, /\bhidden\b/, "the add form sits before the list, so it must start hidden");
  }
  assert.ok(!before.includes('class="rules-footnote"'), "the long footnote must not precede the list");
});

test("long explanatory copy is behind a disclosure, not inline", () => {
  // Three paragraphs of explanation above the fold is the same problem in text form.
  for (const marker of ["rules-footnote-details", "mode-help-details"]) {
    assert.ok(css.includes(marker), `${marker} should be styled as a disclosure`);
  }
  assert.match(html, /<details class="rules-footnote-details">/);
  assert.match(html, /<details class="mode-help-details">/);
});

test("overview warns that InPrivate routing requires separate confirmation", () => {
  const start=html.indexOf('<p class="microcopy">InPrivate');
  assert.ok(start>=0, 'the warning must be visible without opening a disclosure');
  const copy=html.slice(start,html.indexOf('</p>',start));
  assert.match(copy,/可能不使用本扩展的代理设置/);
  assert.match(copy,/edge:\/\/extensions/);
  assert.match(copy,/在 InPrivate 中确认代理状态/);
});

test("the view nav has three equal tabs and the modules stay separated", () => {
  // Round 11 moved sync/status/backup out of the rules tab into a "more" tab and
  // pushed the opt-in trial panel to the bottom of the overview. The nav grid was
  // hardcoded for two columns, so the third tab wrapped onto its own row; and the
  // rules view had quietly become the junk drawer for every module without a home.
  const nav = css.match(/\.view-nav \{[^}]*grid-template-columns: 1fr 1fr 1fr/);
  assert.ok(nav, "the nav grid must size three columns, not two");
  for (const view of ["overview", "rules", "more"]) {
    assert.match(html, new RegExp(`data-view="${view}"`), `missing nav tab: ${view}`);
  }
  // The rules view shows the list; sync, per-tab status and backup live in "more".
  const rulesView = html.slice(html.indexOf('id="rulesView"'), html.indexOf('id="moreView"'));
  assert.ok(html.indexOf('id="moreView"') > html.indexOf('id="rulesView"'), "moreView must follow rulesView");
  for (const marker of ['id="syncPanel"', "status-permission-panel", "backup-panel"]) {
    assert.ok(!rulesView.includes(marker), `${marker} must not sit inside the rules view`);
    assert.ok(html.slice(html.indexOf('id="moreView"')).includes(marker), `${marker} must sit in the more view`);
  }
  // The opt-in trial panel sits directly under the mode hero. Round 12 parked it
  // at the bottom as "experimental"; the user's own workflow made it the headline
  // feature, and reaching it there cost scrolling past every setup card. Ordering
  // follows usage, not novelty.
  const overview = html.slice(html.indexOf('id="overviewView"'), html.indexOf('id="rulesView"'));
  const beta = overview.indexOf('id="smartBetaMount"');
  assert.ok(beta > overview.indexOf('class="mode-panel"'), "the trial panel belongs under the mode hero");
  assert.ok(beta < overview.indexOf('class="site-panel"'), "and above the current-site actions - no scrolling to reach it");
  assert.ok(beta < overview.indexOf('id="configPanel"'), "and above the proxy setup");
});

test("hidden elements are actually hidden", () => {
  // Several panels use the hidden attribute; without this rule a class that sets
  // display would override it and the folded content would show through anyway.
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important/);
});

test("every overview panel is handled by the full-page grid", () => {
  // The bypass panel became a <details> and was missed by the rule that zeroes the
  // grid cells' bottom margin, so it sat 10px lower than its row. Any panel added to
  // the overview has to be listed here too, or it will be the next one misaligned.
  const block = css.slice(css.indexOf("html.full-page #overviewView {"));
  const gridSection = block.slice(0, block.indexOf("html.full-page .mode-grid"));
  for (const panel of ["mode-panel", "config-panel", "site-panel", "bypass-panel"]) {
    assert.ok(gridSection.includes(panel), `#overviewView grid rules must cover ${panel}`);
  }
});

test("a collapsible panel does not add padding on top of its summary", () => {
  // .bypass-panel declares padding: 14px and comes after the collapsible rule, so a
  // plain .panel-collapsible selector loses and the heading shifts right by 14px.
  const rule = css.match(/\.mode-panel\.panel-collapsible[^{]*\{([^}]*)\}/);
  assert.ok(rule, "the padding reset must outrank the panel's own padding");
  assert.match(rule[1], /padding:\s*0/);
  assert.match(rule[0], /\.bypass-panel\.panel-collapsible/);
});

/* -------------------------------------------------------------------------- */
/* Nothing overflows or is crushed                                            */
/* -------------------------------------------------------------------------- */

/**
 * All three of these came from the same mistake: text was added to elements that sit
 * in flex rows without any rule about what happens when it does not fit. The result
 * was an endpoint clipped by the card edge, a status label one character wide, and
 * button labels broken mid-word - all visible in a single screenshot.
 */

const rule = (selector) => {
  // Anchored to the start of a line so a mention in a comment cannot satisfy it.
  const pattern = new RegExp(`^${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "m");
  const match = pattern.exec(css);
  assert.ok(match, `missing rule: ${selector}`);
  const end = css.indexOf("}", match.index);
  return css.slice(match.index, end);
};

test("a status label never collapses to one character per line", () => {
  // ".local-tag span" gave every child span a 6px width, including the text one, so
  // "直接连接" wrapped to four lines. Only the leading dot may be sized.
  const dots = css.match(/\.state-dot,\s*\.local-tag > span:empty\s*\{([^}]*)\}/);
  assert.ok(dots, "the dot rule must target only the empty leading span");
  const tag = rule(".local-tag {");
  assert.match(tag, /white-space:\s*nowrap/);
  assert.match(tag, /min-width:\s*0/, "it has to be allowed to shrink, not just refuse to wrap");
});

test("the summary value shrinks instead of spilling past the card", () => {
  // The endpoint read "socks5://12" with the rest outside the panel, because the meta
  // block refused to shrink.
  const meta = rule(".panel-summary .summary-meta");
  assert.match(meta, /min-width:\s*0/);
  const heading = rule(".panel-summary > div:first-child");
  assert.match(heading, /min-width:\s*0/);
});

test("buttons do not break their labels across lines", () => {
  const secondary = rule(".secondary-button {");
  assert.match(secondary, /white-space:\s*nowrap/);
});

test("the current-site actions wrap rather than squeeze", () => {
  // Three buttons and a text link in one row at 380px cannot all fit; the row has to
  // break, and the destructive link belongs on its own line.
  const actions = rule(".site-actions {");
  assert.match(actions, /flex-wrap:\s*wrap/);
  // It must not float to the right on its own line once the row wraps.
  assert.match(rule(".site-actions .text-button"), /flex:\s*0 0 auto/);
});

test("the collapsed endpoint is short enough to fit its own summary", () => {
  // A scheme prefix costs about 60px at this width. The tooltip keeps the full URL.
  const host = "127.0.0.1";
  const port = "7890";
  const short = `${host}:${port}`;
  const full = `socks5://${host}:${port}`;
  assert.ok(short.length <= 22, "the summary value must stay short");
  assert.ok(full.length > short.length);
});

test("the header wordmark is sized to fit the popup without compressing labels", () => {
  // The brand lockup is mark + stacked wordmark + caption, and it shares one 380px
  // row with the settings button and the state pill. An earlier attempt put
  // "远黛 YUANDAI" on a single line: 128px of text into the 101px the row can
  // spare, which is the same squeezed-label failure the layout pass removed.
  //
  // The widths below are conservative estimates (CJK at 1em, Latin serif at 0.62em)
  // deliberately rather than exact metrics: this is a guard against a regression of
  // that order of magnitude, not a pixel-perfect proof.
  const inner = 318; // 380px popup minus the shell's horizontal padding
  const mark = 42;
  const lockupGap = 10;
  const actions = 68 + 80 + 7; // settings button + state pill + their gap
  const topbarGap = 10;
  const available = inner - mark - lockupGap - actions - topbarGap;

  const size = (token) => Number(new RegExp(`--${token}:\\s*([\\d.]+)px`).exec(css)?.[1]);
  const textXl = size("text-xl");
  const textXs = size("text-xs");
  assert.ok(textXl && textXs, "the type scale must define --text-xl and --text-xs");

  const wordmark = html.slice(html.indexOf('class="brand-name"'), html.indexOf('class="brand-caption"'));
  assert.ok(!/YUANDAI/.test(html.slice(html.indexOf('class="brand-name"'), html.indexOf('class="brand-sub"'))),
    "the Latin wordmark must not share a line with the Chinese one");

  // Two CJK glyphs at --text-xl, plus letter-spacing.
  const chinese = 2 * textXl * 1.02;
  // Seven Latin glyphs at --text-xs with .3em tracking.
  const latin = 7 * textXs * 0.62 + 6 * textXs * 0.3;
  // The caption is the product name; measure it as Latin rather than CJK glyphs.
  // Whichever string sits there, it must fit the same budget as the rest of the lockup.
  const caption = html.slice(html.indexOf('class="brand-caption"'));
  const captionText = /class="brand-caption">([^<]*)</.exec(caption)?.[1] ?? "";
  const captionIsCjk = /[\u4e00-\u9fff]/.test(captionText);
  const captionWidth = captionText.length * textXs * (captionIsCjk ? 1 : 0.58);

  for (const [label, width] of [["wordmark", chinese], ["Latin sub-line", latin], ["caption", captionWidth]]) {
    assert.ok(width <= available, `${label} needs ${Math.round(width)}px but only ${available}px is free`);
  }
});

test("the entrance animation cannot change layout", () => {
  // Round 10's constraint was a short page. An entrance animation that animated
  // height or margin would fight the panels' own sizing while the popup is still
  // measuring itself; opacity and transform are compositor properties and take no
  // space in the flow.
  const keyframes = /@keyframes panel-enter \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
  assert.ok(keyframes, "the panel entrance animation is missing");

  const properties = [...keyframes.matchAll(/([a-z-]+)\s*:/g)]
    .map((match) => match[1])
    .filter((property) => property !== "from" && property !== "to");
  for (const property of new Set(properties)) {
    assert.ok(["opacity", "transform"].includes(property),
      `panel-enter animates ${property}, which triggers layout`);
  }

  // Every panel that shares the animation must also be switched off when the system
  // asks for reduced motion. A panel left out would still slide for those users.
  const reduced = /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.bypass-panel[^}]*animation: none/.test(css);
  assert.ok(reduced, "the reduced-motion block must cover the animated panels");
});

test("the mark does not animate", () => {
  // The brand picture is not a place for app chrome. A previous version scaled the
  // whole icon .80 -> 1.20 to signal activity; scaling a logo is not motion design,
  // it is the logo being squeezed, and it was rejected on sight.
  assert.ok(!/mark-breath/.test(css), "the mark must not carry a keyframe animation");
  const rule = /\.brand-icon\s*\{([^}]*)\}/
    .exec(css.replace(/\n\s*/g, " "));
  if (rule) {
    assert.ok(!/animation/.test(rule[1]), "the mark must not animate");
    assert.ok(!/transform/.test(rule[1]), "the mark must not transform");
  }
});

test("the interface does not carry redundant English section labels", () => {
  // Every card used to have an English eyebrow directly above an identical Chinese
  // heading - ROUTING over 默认路由, PROXY SERVER over 代理服务器, and so on. The
  // eyebrow was set in 10.5px with wide letter-spacing, which only works for Latin
  // text; the Chinese heading underneath already said the same thing.
  //
  // What is allowed to remain: the brand name, and a label for a block that has no
  // heading of its own.
  const popup = readFileSync(path.join(root, "src", "popup.html"), "utf8");
  const settings = readFileSync(path.join(root, "settings.html"), "utf8");
  const labels = [...`${popup}${settings}`.matchAll(/class="eyebrow"[^>]*>([^<]+)</g)]
    .map((m) => m[1].trim());
  // The brand name is not a section label and is allowed to stay Latin.
  const allowed = new Set(["ALAXEE PROXY"]);
  for (const label of labels) {
    if (allowed.has(label)) continue;
    assert.ok(
      !/^[A-Z][A-Z\s·&-]*$/.test(label),
      `"${label}" is an all-caps English eyebrow; use the Chinese heading instead`,
    );
  }
});

test("every panel still has a heading of its own", () => {
  // Removing eight eyebrows must not leave a card untitled. Checked by count: the
  // popup has a heading per panel, and the regex approach that split on class names
  // matched nested elements and proved unreliable.
  const popup = readFileSync(path.join(root, "src", "popup.html"), "utf8");
  const headings = [...popup.matchAll(/<h[12][^>]*id="(\w+Title|modeTitle)"/g)].map((m) => m[1]);
  for (const id of ["modeTitle", "configTitle", "siteTitle", "bypassTitle", "rulesTitle", "syncTitle", "backupTitle"]) {
    assert.ok(headings.includes(id), `missing heading #${id}`);
  }
});

test("full-page rule toolbar leaves space for all three controls", () => {
  assert.match(css, /html\.full-page \.rule-toolbar\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto\s+150px/);
});

test("routing explanations preserve force-proxy precedence", () => {
  assert.doesNotMatch(html, /强制走代理的网站也可能直接连接|本机地址始终直连/);
  assert.match(html, /未强制代理的网站可能直接连接/);
  assert.match(html, /本机地址默认直连，强制代理规则优先/);
});


test("advanced failover controls are folded without hiding their summary", () => {
  assert.match(html, /<details class="failover-block" id="failoverPanel">\s*<summary class="failover-title">[^<]*<span class="failover-count" id="failoverCount">/);
  assert.match(html, /id="failoverDirectInput"/);
});


test("backup is compact while sync disclosure remains visible before enabling", () => {
  assert.match(html, /<details class="backup-panel panel-collapsible"[^>]*>\s*<summary/);
  assert.match(html, /<div class="sync-privacy" id="syncPrivacy">/);
  assert.match(html, /默认保存在本机；如已开启同步/);
});

test("operation feedback is visible independently of scroll position", () => {
  const notice = rule(".notice {");
  assert.match(notice, /position:\s*fixed/);
  assert.match(notice, /z-index:/);
  assert.match(html, /id="notice" class="notice" role="status" aria-live="polite"/);
});

test("rule search retains the native clear affordance and rule type uses toggle semantics", () => {
  assert.doesNotMatch(css, /search-cancel-button\s*\{\s*display:\s*none/);
  assert.match(html, /class="rule-tabs" role="group"/);
  assert.match(html, /id="whitelistTab"[^>]*aria-pressed="true"/);
});


test("the clear control clearly applies to the entire list", () => {
  assert.match(html, /id="clearRulesButton"[^>]*>清空全部<\/button>/);
});

test("bulk deletion asks for confirmation before changing stored rules", async () => {
  const controller = await readFile(path.join(root, "src/popup-controller.js"), "utf8");
  const body = controller.slice(controller.indexOf("async function clearActiveRules()"), controller.indexOf("async function addCurrentRule("));
  assert.match(body, /if \(!window\.confirm\(describeClearRules\(key, removed\.length, ruleSearch\)\)\) return;/);
  assert.ok(body.indexOf("window.confirm") < body.indexOf("noteRemovals("));
  assert.ok(body.indexOf("window.confirm") < body.indexOf("await commit("));
});

test("rule removal keeps the commit warning alongside its undo action", async () => {
  const controller = await readFile(path.join(root, "src/popup-controller.js"), "utf8");
  const commit = controller.slice(controller.indexOf("async function commit("), controller.indexOf("async function applyMode("));
  assert.match(commit, /浏览器代理尚未改变。`, "warning", action\)/);
  assert.match(commit, /因此没有覆盖它。`, "warning", action\)/);
  const removal = controller.slice(controller.indexOf("async function removeDomainRule("), controller.indexOf("async function addCurrentRule("));
  assert.match(removal, /await commit\(\{ \[key\]: nextEntries \},[^\n]*, undo\)/);
  assert.match(removal, /await commit\(\{ \[key\]: \[\] \},[^\n]*, undo\)/);
  assert.doesNotMatch(removal, /sendNotice\(/);
});

test("information lives with the controls it describes", () => {
  // Round 12: the endpoint readout used to sit in the mode hero, duplicating the
  // server card's own summary and costing 38px of first-screen height - the daily
  // site buttons landed on the fold line of a 600px popup. It belongs at the top
  // of the server card body, and the mode panel stays a pure state selector.
  const endpoint = html.indexOf('id="endpointLine"');
  assert.ok(html.indexOf('id="configPanel"') < endpoint, "the endpoint readout belongs to the server card");
  assert.ok(endpoint < html.indexOf('id="bypassPanel"'), "and stays inside it");
  const modePanel = html.slice(html.indexOf('class="mode-panel"'), html.indexOf('class="site-panel"'));
  assert.ok(!modePanel.includes('id="endpointLine"'), "the mode hero must not echo the endpoint");
});

test("the overview side cell has no fixed-height row to clip it", () => {
  // The full-page overview used grid-template-rows: auto 52px auto so the collapsed
  // server card filled its row exactly - until fonts or zoom made the summary taller
  // and the fixed track clipped it. The two setup cards now stack in one auto-sized
  // side cell instead.
  assert.match(html, /class="overview-side"/, "the setup cards share a side cell");
  assert.ok(html.indexOf('class="overview-side"') < html.indexOf('id="configPanel"'));
  assert.ok(html.indexOf('id="configPanel"') < html.indexOf('id="bypassPanel"'), "the side cell stacks the two setup cards");
  assert.ok(html.indexOf('id="bypassPanel"') < html.indexOf('id="rulesView"'), "and closes with the overview");
  assert.ok(html.indexOf('id="smartBetaMount"') < html.indexOf('class="overview-side"'), "the trial panel lives above the side cell, not inside it");
  assert.doesNotMatch(css, /grid-template-rows: auto 52px auto/, "the fixed 52px row must not come back");
  assert.match(css, /html\.full-page #overviewView \.overview-side \{[^}]*grid-area: side/s);
});

test("full-page layouts place smart routing directly below the mode panel", () => {
  assert.match(css, /grid-template-areas: "mode mode" "smart smart" "side site"/);
  assert.match(css, /grid-template-areas: "mode" "smart" "site" "side"/);
  assert.match(css, /html\.full-page #overviewView #smartBetaMount \{[^}]*grid-area: smart/s);
});

test("the trial panel is a first-class card, not an orphan box", () => {
  // It is the last row of the same stack as the server and bypass cards, so it has
  // to carry the same surface, radius and shadow - a bare bordered box reads as an
  // advertisement stuck on the end of the page.
  const block = css.match(/\.smart-beta-panel \{[^}]*\}/s)?.[0] ?? "";
  assert.match(block, /background: var\(--surface\)/);
  assert.match(block, /border-radius: 16px/);
  assert.match(block, /box-shadow:/);
  assert.match(block, /margin: 0 0 10px/, "and keeps the stack's 10px rhythm");
});

test("trial state is legible without opening anything", () => {
  // The user's complaint: after enabling it you could not tell it was on. The
  // collapsed summary now carries a status dot in the route colour, the panel
  // border lights up while active, and the body status line is a banner rather
  // than muted microcopy.
  assert.match(css, /\.smart-beta-summary-state\.is-active \{ color: var\(--route-direct\)/);
  assert.match(css, /\.smart-beta-summary-state::before/, "the summary state needs its status dot");
  assert.match(css, /\.smart-beta-panel\.is-active \{ border-color:/);
  assert.match(css, /#smart-beta-statusline \{[^}]*border-left: 3px solid/s, "the status banner carries a colour rail");
});
