import {
  type PreviewAutomationConsoleEntry,
  type PreviewAutomationNetworkEntry,
  type PreviewStreamTool,
  PreviewStreamToolResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { CDPSession } from "playwright-core";

// Read layout, not outerHTML: attributes and input values can contain private form data.
const inspect = `({x, y}) => {
  let node = document.elementFromPoint(x, y);
  if (!node) return { type: 'inspect', target: null };
  while (node.shadowRoot) {
    const inner = node.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === node) break;
    node = inner;
  }
  const path = [];
  for (let el = node; el && path.length < 10; el = el.parentElement) {
    if (el.id) {
      path.unshift('#' + CSS.escape(el.id.slice(0, 120)));
      break;
    }
    let index = 1;
    for (let sib = el.previousElementSibling; sib; sib = sib.previousElementSibling) {
      if (sib.localName === el.localName) index++;
    }
    path.unshift(CSS.escape(el.localName.slice(0, 80)) + ':nth-of-type(' + index + ')');
  }
  const {left, top, width, height} = node.getBoundingClientRect();
  const style = getComputedStyle(node);
  const properties = ['display', 'position', 'width', 'height', 'margin', 'padding', 'gap',
    'color', 'background-color', 'border', 'border-radius', 'font', 'line-height'];
  const tagName = node.localName.slice(0, 80);
  const text = node.closest('input, textarea, [contenteditable]') ? '' : (node.innerText ?? '').trim().slice(0, 300);
  const pickedAt = new Date().toISOString();
  return { type: 'inspect', target: {
    id: Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'),
    rect: {x: left, y: top, width, height},
    element: {
      pageUrl: location.protocol === 'data:' ? 'data:' : location.href.slice(0, 2048),
      pageTitle: document.title.slice(0, 256) || null, tagName, selector: path.join(' > '),
      htmlPreview: '<' + tagName + '>' + text + '</' + tagName + '>',
      componentName: null, source: null, stack: [], pickedAt,
      styles: properties.map(p => p + ': ' + style.getPropertyValue(p).slice(0, 200) + ';').join('\\n')
    }
  }};
}`;

const keyVisibility = `() => {
  let node = document.activeElement;
  while (node?.shadowRoot?.activeElement) node = node.shadowRoot.activeElement;
  const allowed = !!node && !node.matches('input[type=password], iframe, frame, object, embed');
  return {type: 'keyVisibility', allowed};
}`;

const find = String.raw`({text, forward, newSession}) => {
  const selection = getSelection();
  const previous = globalThis.activePreviewMatch;
  if (previous && selection.rangeCount && selection.getRangeAt(0) === previous) selection.removeAllRanges();
  globalThis.activePreviewMatch = null;
  const empty = {type: 'find', matches: 0, active: 0};
  if (!text || !document.body) return empty;
  const matches = [];
  const query = new RegExp(RegExp.escape(text), 'giu');
  const collapsedQuery = text.includes(' ')
    ? new RegExp(text.split(/ +/).map(RegExp.escape).join('[\\t\\n\\f\\r ]+'), 'giu')
    : query;
  let current = -1;
  let run = '';
  let pattern = query;
  const parts = [];
  // Search one inline run at a time. Both DOM offsets and regex indices count UTF-16 units.
  const flush = () => {
    if (!run) return;
    let i = 0;
    for (const {index: start, 0: hit} of run.matchAll(pattern)) {
      if (matches.length >= 5000) break;
      const end = start + hit.length;
      while (i + 1 < parts.length && parts[i + 1].start <= start) i++;
      const first = parts[i];
      while (i + 1 < parts.length && parts[i + 1].start < end) i++;
      const last = parts[i];
      const range = new Range();
      range.setStart(first.node, start - first.start);
      range.setEnd(last.node, end - last.start);
      if (!range.getClientRects().length) continue;
      if (!newSession && previous?.startContainer === range.startContainer && previous.startOffset === range.startOffset) {
        current = matches.length;
      }
      matches.push(range);
    }
    parts.length = 0;
    run = '';
  };
  const visit = el => {
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.contentVisibility === 'hidden') return;
    const boundary = style.visibility !== 'visible' ||
      (style.display !== 'inline' && style.display !== 'contents') ||
      el.matches('br, img, input, select, textarea, iframe, canvas, video');
    if (boundary) flush();
    for (let node = el.firstChild; node && matches.length < 5000; node = node.nextSibling) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        visit(node);
      } else if (node.nodeType === Node.TEXT_NODE && node.length && style.visibility === 'visible') {
        const next = style.whiteSpaceCollapse === 'collapse' ? collapsedQuery : query;
        if (next !== pattern) flush();
        pattern = next;
        parts.push({node, start: run.length});
        run += node.data;
      }
    }
    if (boundary) flush();
  };
  visit(document.body);
  flush();
  if (!matches.length) return empty;
  const index = ((current < 0 && !forward ? 0 : current) + (forward ? 1 : -1) + matches.length) % matches.length;
  const match = matches[index];
  selection.removeAllRanges();
  selection.addRange(match);
  globalThis.activePreviewMatch = match;
  for (let el = match.startContainer.parentElement; el; el = el.parentElement) {
    const root = el === document.scrollingElement;
    if (!root && el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth) continue;
    const box = root ? {left: 0, top: 0} : el.getBoundingClientRect();
    const rect = match.getBoundingClientRect();
    const x = rect.left - box.left, y = rect.top - box.top;
    el.scrollBy({
      left: x < 0 || x + rect.width > el.clientWidth ? x - el.clientWidth / 2 : 0,
      top: y < 0 || y + rect.height > el.clientHeight ? y - el.clientHeight / 2 : 0,
      behavior: 'instant'
    });
  }
  return {type: 'find', active: index + 1, matches: matches.length};
}`;

const isResult = Schema.is(PreviewStreamToolResult);

export async function runPreviewTool(
  session: CDPSession,
  tool: PreviewStreamTool,
  tab: {
    readonly consoleEntries: ReadonlyArray<PreviewAutomationConsoleEntry>;
    readonly networkEntries: ReadonlyArray<PreviewAutomationNetworkEntry>;
  },
): Promise<PreviewStreamToolResult | null> {
  if (tool.type === "diagnostics") {
    return {
      type: tool.type,
      consoleEntries: tab.consoleEntries
        .slice(-30)
        .map(({ level, timestamp, text }) => ({ level, timestamp, text: text.slice(0, 1024) })),
      networkEntries: tab.networkEntries
        .slice(-30)
        .map(({ method, url, status, failed, timestamp }) => ({
          method: method.slice(0, 32),
          url: url.split(/[?#]/, 1)[0]!.slice(0, 512),
          status,
          failed,
          timestamp,
        })),
    };
  }
  const { frameTree } = await session.send("Page.getFrameTree");
  const { executionContextId } = await session.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "canicode-preview-tools",
  });
  const script = { inspect, find, keyVisibility }[tool.type];
  const args =
    tool.type === "inspect"
      ? { x: tool.x, y: tool.y }
      : tool.type === "find"
        ? { text: tool.text, forward: tool.forward, newSession: tool.newSession }
        : {};
  const { result } = await session.send("Runtime.evaluate", {
    contextId: executionContextId,
    expression: `(${script})(${JSON.stringify(args)})`,
    returnByValue: true,
    timeout: 750,
  });
  return isResult(result.value) ? result.value : null;
}
