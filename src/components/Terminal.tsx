import { useEffect, useRef, useState, type ReactElement } from "react";
import {
  Terminal as XTerm,
  type IBufferLine,
  type IDisposable,
  type ITheme,
  type IViewportRange,
} from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SerializeAddon } from "@xterm/addon-serialize";
import { UnicodeGraphemesAddon } from "@xterm/addon-unicode-graphemes";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { homeDir } from "@tauri-apps/api/path";
import { ArrowDownToLine } from "lucide-react";
import { createPortal } from "react-dom";
import "@xterm/xterm/css/xterm.css";
import { api, type ClipboardSnapshot } from "../lib/api";
import {
  consumeTerminalDetaching,
  markTerminalDetaching,
} from "../lib/terminalDetach";
import { logFrontendEvent } from "../lib/frontendLog";
import {
  isTerminalParked,
  shouldFitTerminal,
  terminalElementHasLayoutBox,
} from "../lib/terminalLimbo";
import type { BackgroundState } from "../lib/background";
import { multiInputWriteSessionIds } from "../lib/multiInput";
import {
  extractNativeFileDropPaths,
  hasNativeFileDropData,
} from "../lib/fileDrop";
import { formatTerminalFileMention } from "../lib/fileMention";
import { writeClipboardText } from "../lib/clipboardText";
import { openExternalUrlWithFeedback } from "../lib/externalOpener";
import {
  AGENT_PROVIDER_ORDER,
  providerSupportsImagePasteFallback,
} from "../lib/agentProvider";
import { registerScrollbackFlusher } from "../lib/scrollback-coordinator";
import {
  patchTerminalCellMeasurements,
  terminalStringCellWidth,
} from "../lib/terminal-cjk-cell-width-addon";
import {
  compositionRemainderAfterCommit,
  isHangulDecomposition,
  isHangulJamoOnly,
  normalizeHangulCommit,
} from "../lib/terminalIme";
import {
  createStreamingViewportRepaint,
  createTerminalRepaintScheduler,
  createTerminalVisibilityRepaintObserver,
  repaintTerminalViewport,
} from "../lib/terminalRepaint";
import {
  ptyPixelSize,
  shouldForceCommandPtyResize,
  SIGWINCH_PULSE_GAP_MS,
  sigwinchPulseSize,
} from "../lib/terminalPtySize";
import {
  createTerminalOutputWriter,
  type TerminalOutputWriter,
} from "../lib/terminalOutputWriter";
import {
  createOutputStallDetector,
  takeTerminalRecoveryBudget,
} from "../lib/terminalOutputStall";
import {
  createPtyOutputChannel,
  type PtyOutputChannel,
} from "../lib/ptyOutputChannel";
import {
  findConversationPromptTarget,
  scanForContextPrompt,
  TERMINAL_CONVERSATION_NAV_EVENT,
  type ConversationNavigationDirection,
} from "../lib/terminalConversation";
import { patchTerminalMouseCoordinateScale } from "../lib/terminalMouseScale";
import {
  TERMINAL_MOUSE_SELECT_THRESHOLD_PX,
  terminalLinkClickShouldReachApp,
  terminalLinkPressShouldOpen,
  terminalMouseTrackingReleaseAction,
} from "../lib/terminalMouseTracking";
import {
  applicationOwnsWheel,
  patchTerminalWheelScroll,
} from "../lib/terminalWheelScroll";

import { UI_SCALE_CHANGED_EVENT } from "../lib/layoutEvents";
import {
  TERMINAL_PASTE_EVENT,
  type TerminalPasteEventDetail,
} from "../lib/pasteEvents";
import {
  shouldRestoreScrollback,
  stripRestoreMarkers,
} from "../lib/terminalScrollback";
import {
  clearRememberedTerminalScrollback,
  consumeTerminalSnapshotStale,
  markTerminalSnapshotStale,
  rememberedTerminalScrollback,
  rememberTerminalScrollback,
} from "../lib/terminalScrollbackHandoff";
import {
  takeTerminalFocus,
  clearTerminalFocus,
  rememberTerminalFocus,
  terminalFocusBlockedByTextEntry,
} from "../lib/terminalFocus";
import {
  beginTerminalMount,
  scheduleTerminalPtyDisposal,
} from "../lib/terminalPtyDisposal";
import {
  assumeDaemonAliveForRestore,
  isDaemonEnabledFromStorage,
  MOUSE_PASTE_RESET_CSI,
  planTerminalRestore,
  withoutAltScreenEnterPrefix,
} from "../lib/terminalRestorePlan";
import {
  TERMINAL_REFRESH_EVENT,
  terminalRefreshRedraw,
  terminalRefreshRestoreSequence,
  type TerminalRefreshDetail,
  type TerminalRefreshModes,
  type TerminalRefreshMouseEncoding,
} from "../lib/terminalRefresh";
import {
  AGENT_IMAGE_PASTE_CONTROL,
  getClipboardImageFile,
  hasClipboardImagePayload,
  isTerminalProtocolReply,
  shouldDelegateImagePasteToAgent,
  terminalPasteAction,
  type ClipboardImageFile,
} from "../lib/terminalPaste";
import { normalizeShellCommandWhitespace } from "../lib/shellCommandWhitespace";
import { fileUrlToPath } from "../lib/paths";
import {
  MAX_CLIPBOARD_IMAGE_BYTES,
  saveClipboardImageAttachment,
} from "../lib/clipboardImageAttachment";
import {
  createTerminalFileLinkProvider,
  resolveTerminalFilePathCandidates,
  type TerminalFileReference,
} from "../lib/terminalFileLinks";
import { createTerminalWebLinkProvider } from "../lib/terminalWebLinks";
import { lineEditorAltArrowSequence } from "../lib/terminalAltArrow";
import {
  cursorStyleFromDecscusr,
  nextCursorApplicationOverride,
  type XtermCursorStyle,
  xtermCursorStyle,
} from "../lib/terminalCursor";
import {
  useSettings,
  type TerminalLinkActivation,
} from "../lib/settings";
import {
  createFolderPermissionOutputDetector,
  FOLDER_PERMISSION_RECHECK_EVENT,
} from "../lib/permissionWarmup";
import { buildXtermTheme } from "../lib/terminalTheme";
import { useThemes, type ThemeMode } from "../lib/themes";
import type { SessionAgentDetection, SessionAgentProvider } from "../lib/types";
import {
  showStoreResultToast,
  showTranslatedErrorToast,
  showTranslatedToast,
} from "../lib/operationToasts";
import {
  chooseWorktreeToAdoptAfterExit,
  type WorktreeAdoptionIntent,
} from "../lib/worktreeAdoption";
import { hasRecordedWorktree } from "../lib/sessionWorktree";
import { isArchivedSession } from "../lib/sessionArchive";
import { useAppStore, type PendingTerminalInput } from "../store";
import { StickyUserPrompt } from "./StickyUserPrompt";
import { FloatingTooltip, Tooltip, type TooltipAnchorRect } from "./Tooltip";

interface TerminalProps {
  sessionId: string;
  repoPath: string;
  cwd: string;
  workspaceId?: string | null;
  workspaceName?: string | null;
  workspacePath?: string | null;
  agentProvider?: SessionAgentProvider | null;
  pasteAgentProvider?: SessionAgentProvider | null;
  /**
   * When the terminal is hidden behind another tab in the same pane and then
   * made visible again, the DOM renderer can leave the rows blank because it
   * skipped paints while CSS visibility was `hidden`. Toggling this prop on
   * activate triggers a `fit()` + `refresh()` cycle so the buffer redraws.
   */
  isActive?: boolean;
  /**
   * Keeps a visible terminal current while coalescing its output more than the
   * foreground terminal. Hidden terminals still use the slowest cadence.
   */
  reduceOutputCadence?: boolean;
  isFocusedPane?: boolean;
  autoFocusOnActive?: boolean;
}

interface PtyOutputPayload {
  data: string;
}

function isTerminalScrolledBack(term: XTerm): boolean {
  const buffer = term.buffer.active;
  return (
    buffer.type === "normal" &&
    buffer.baseY - buffer.viewportY >= SCROLL_TO_BOTTOM_VISIBLE_ROWS
  );
}

function isTerminalViewportScrolledBack(container: HTMLElement): boolean {
  const viewport = container.querySelector<HTMLElement>(".xterm-viewport");
  if (!viewport) return false;
  const remaining =
    viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
  const rowHeight =
    container.querySelector<HTMLElement>(".xterm-rows > div")
      ?.getBoundingClientRect().height ?? 0;
  const threshold = Math.max(160, rowHeight * SCROLL_TO_BOTTOM_VISIBLE_ROWS);
  return remaining >= threshold;
}

function readCssVar(name: string): string | null {
  if (typeof window === "undefined") return null;
  return (
    getComputedStyle(document.documentElement).getPropertyValue(name) || null
  );
}

// Current theme's mode (dark/light) drives the default ANSI palette so a
// light terminal background doesn't render yellow/green/brightWhite as
// near-invisible smudges. Theme authors override individual slots via the
// --color-term-* CSS variables read inside buildXtermTheme.
function currentThemeMode(): ThemeMode {
  if (typeof document === "undefined") return "dark";
  const id = document.documentElement.getAttribute("data-acorn-theme");
  if (!id) return "dark";
  return useThemes.getState().themes.find((t) => t.id === id)?.mode ?? "dark";
}

function terminalBackgroundActive(background: BackgroundState): boolean {
  return Boolean(background.relativePath && background.applyToTerminal);
}

function makeXtermTheme(useTransparentBackground = false): ITheme {
  return buildXtermTheme({
    mode: currentThemeMode(),
    readVar: readCssVar,
    useTransparentBackground,
  });
}

const ANSI_RED = "\x1b[31m";
const ANSI_RESET = "\x1b[0m";
const ANSI_DIM = "\x1b[2m";
const SCROLL_TO_BOTTOM_VISIBLE_ROWS = 10;
const COMPOSING_CLASS = "acorn-terminal-composing";
/** How far inside the cell boundary the IME caret *marker* sits. Applied to
 *  the `::after` only — pulling the caret's layout box would also drag the
 *  cloned line tail, which is the TUI chrome after the cursor. */
const CARET_CELL_GRID_INSET_PX = 1;

/** How long to wait for queued output to parse before treating xterm as
 *  dead. */
const OUTPUT_DRAIN_TIMEOUT_MS = 2000;

/** A dead xterm never calls back, so anything waiting on its writer needs a
 *  bound. */
function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) => {
      window.setTimeout(() => resolve(false), ms);
    }),
  ]);
}
// xterm briefly leaves and re-enters hovered links when refreshed rows repaint.
const LINK_TOOLTIP_HIDE_GRACE_MS = 80;

function detectionHasImagePasteFallbackProvider(
  detection: SessionAgentDetection,
): boolean {
  return AGENT_PROVIDER_ORDER.some(
    (provider) =>
      providerSupportsImagePasteFallback(provider) && Boolean(detection[provider]),
  );
}

// Custom event the sticky-prompt banner listens to. Fired whenever the user
// scrolls the terminal so the banner can swap to the prompt "in scope" at
// the top of the viewport, then revert to the JSONL-latest prompt when the
// user scrolls back to live tail.
const CONTEXT_PROMPT_EVENT = "acorn:context-prompt";

interface ContextPromptDetail {
  sessionId: string;
  /** Prompt text to pin, or `null` to revert to JSONL-latest. */
  prompt: string | null;
}

// macOS uses Cmd (metaKey); other platforms use Ctrl. Matches the
// platform-primary modifier `tinykeys` resolves `$mod` to.
const IS_MAC =
  typeof navigator !== "undefined" &&
  /Mac|iP(hone|od|ad)/.test(navigator.platform);
const IS_WINDOWS =
  typeof navigator !== "undefined" &&
  /^(Win32|Win64|Windows)/u.test(navigator.platform);
// WKWebView fires no usable W3C composition events for CJK IMEs — every
// preview and commit arrives as an InputEvent instead, which is what the IME
// state machine in the terminal effect reconstructs. WebView2 fires
// compositionstart/update/end, and xterm's own CompositionHelper already
// commits from `compositionend` there. Our path cannot stand in for it:
// Blink never fires the WebKit-only `insertFromComposition`, and its
// terminator keydowns report `key` as "Process", so no commit point is ever
// reached and every syllable is lost. Linux (WebKitGTK) is deliberately left
// on the WKWebView path — it is not a shipped target and its composition
// behaviour is unverified, so the conservative default is the status quo.
const NATIVE_IME_COMPOSITION = IS_WINDOWS;
const MODIFIER_LINK_LABEL = IS_MAC ? "Command-click" : "Ctrl-click";

interface TerminalRenderInternals {
  _core?: {
    screenElement?: HTMLElement;
    linkifier?: {
      currentLink?: {
        link?: {
          decorations?: {
            underline?: boolean;
          };
        };
      };
      // xterm remembers the link under the last mousedown and opens it when
      // a later mouseup lands on the same link.
      _mouseDownLink?: unknown;
    };
    _renderService?: {
      dimensions?: {
        css?: {
          cell?: {
            width: number;
            height: number;
          };
        };
      };
    };
  };
}

function modifierHeld(event: MouseEvent): boolean {
  return IS_MAC ? event.metaKey : event.ctrlKey;
}

function terminalCellDims(term: XTerm): { width: number; height: number } | null {
  const core = (term as unknown as TerminalRenderInternals)._core;
  const cell = core?._renderService?.dimensions?.css?.cell;
  return cell ? { width: cell.width, height: cell.height } : null;
}

function terminalLineTailEndColumn(term: XTerm): number {
  const buffer = term.buffer.active;
  const line = buffer.getLine(buffer.baseY + buffer.cursorY);
  if (!line) return buffer.cursorX;

  const maxColumn = Math.min(term.cols, line.length);
  for (let column = maxColumn - 1; column >= buffer.cursorX; column -= 1) {
    const cell = line.getCell(column);
    if (cell?.getChars()) {
      return Math.min(
        maxColumn,
        column + Math.max(1, cell.getWidth()),
      );
    }
  }
  return buffer.cursorX;
}

/**
 * Row-geometry cache for `renderTerminalLineTail`.
 *
 * Measuring the source row forces a synchronous layout, and the tail is
 * re-rendered several times per IME keystroke (WKWebView fires
 * `insertCompositionText` + `insertText` for one jamo). The span rects only
 * change when xterm repaints or the viewport scrolls, so hold them until
 * `invalidateTerminalLineTailCache` is called from those events.
 */
interface TerminalLineTailCache {
  row: HTMLElement | null;
  cols: number;
  rowLeft: number;
  rowWidth: number;
  spans: Array<{ span: HTMLElement; left: number; right: number }>;
}

function createTerminalLineTailCache(): TerminalLineTailCache {
  return { row: null, cols: 0, rowLeft: 0, rowWidth: 0, spans: [] };
}

function invalidateTerminalLineTailCache(cache: TerminalLineTailCache): void {
  cache.row = null;
  cache.spans = [];
}

/** Attribute-only identity of a cloned span; `outerHTML` on the hot path
 *  serialised the whole node once per cell for the same comparison. */
function tailRunStyleKey(element: HTMLElement): string {
  let key = "";
  for (const attribute of Array.from(element.attributes)) {
    key += `${attribute.name}=${attribute.value} `;
  }
  return key;
}

function renderTerminalLineTail(
  term: XTerm,
  container: HTMLElement,
  tailView: HTMLElement,
  cache: TerminalLineTailCache,
  cellWidth?: number,
): void {
  const buffer = term.buffer.active;
  const line = buffer.getLine(buffer.baseY + buffer.cursorY);
  const endColumn = terminalLineTailEndColumn(term);
  const cursorViewportY = buffer.baseY + buffer.cursorY - buffer.viewportY;
  const sourceRows = container.querySelector<HTMLElement>(
    ".xterm-screen > .xterm-rows",
  );
  const sourceRow = sourceRows?.children.item(cursorViewportY) as
    | HTMLElement
    | null;
  if (!line || !sourceRow || endColumn <= buffer.cursorX) {
    tailView.replaceChildren();
    return;
  }

  // Reuse the DOM renderer's resolved spans instead of reimplementing xterm's
  // ANSI, true-color, inverse, dim, and decoration rules. The cloned text is
  // rebuilt from buffer cells so only the tail at/after the cursor is shown.
  if (cache.row !== sourceRow || cache.cols !== term.cols) {
    const rowRect = sourceRow.getBoundingClientRect();
    cache.row = sourceRow;
    cache.cols = term.cols;
    cache.rowLeft = rowRect.left;
    cache.rowWidth = rowRect.width;
    cache.spans = Array.from(
      sourceRow.querySelectorAll<HTMLElement>("span"),
    ).map((span) => {
      const rect = span.getBoundingClientRect();
      return { span, left: rect.left, right: rect.right };
    });
  }
  const sourceSpans = cache.spans;
  const renderedCellWidth = cache.rowWidth / term.cols;
  if (renderedCellWidth <= 0 || sourceSpans.length === 0) {
    tailView.textContent = line.translateToString(true, buffer.cursorX);
    return;
  }

  const fragment = document.createDocumentFragment();
  let previousStyleKey = "";
  let previousClone: HTMLElement | null = null;
  let previousColumns = 0;
  const runCellWidth =
    typeof cellWidth === "number" && cellWidth > 0
      ? cellWidth
      : renderedCellWidth;
  const applyTailRunBox = (element: HTMLElement, columns: number) => {
    // Explicit cell boxes, not the cloned span's letter-spacing. Merging
    // N cells into one span drops one spacing gap and shortens the run, which
    // is what slides a TUI's right `│` inward of the rounded corners.
    element.style.display = "inline-block";
    element.style.boxSizing = "border-box";
    element.style.letterSpacing = "0";
    element.style.whiteSpace = "pre";
    element.style.width = `${columns * runCellWidth}px`;
  };
  // `cellCenter` grows monotonically with `column`, so the matching span can
  // only move forward — a rescan from the start per cell made this O(cells ×
  // spans) on a full-width line.
  let spanIndex = 0;
  for (let column = buffer.cursorX; column < endColumn; ) {
    const cell = line.getCell(column);
    if (!cell) break;
    const width = Math.max(1, cell.getWidth());
    if (cell.getWidth() === 0) {
      column += 1;
      continue;
    }

    const chars = cell.getChars();
    const text = cell.isInvisible()
      ? " ".repeat(width)
      : chars.length > 0
        ? chars
        : " ";

    const cellCenter =
      cache.rowLeft + (column + width / 2) * renderedCellWidth;
    while (
      spanIndex < sourceSpans.length &&
      cellCenter >= sourceSpans[spanIndex].right + 0.5
    ) {
      spanIndex += 1;
    }
    const candidate = sourceSpans[spanIndex];
    const source =
      candidate && candidate.left - 0.5 <= cellCenter ? candidate.span : null;
    const clone = source
      ? (source.cloneNode(false) as HTMLElement)
      : document.createElement("span");
    for (const className of Array.from(clone.classList)) {
      // The source cell is where xterm paints its block/bar cursor. Its text
      // style is still the right one; only the transient cursor classes must
      // not move into the shifted tail preview.
      if (className.startsWith("xterm-cursor")) {
        clone.classList.remove(className);
      }
    }
    clone.removeAttribute("id");
    clone.classList.add("acorn-ime-tail-run");
    const styleKey = tailRunStyleKey(clone);
    if (previousClone && previousStyleKey === styleKey) {
      previousClone.textContent = `${previousClone.textContent ?? ""}${text}`;
      previousColumns += width;
      applyTailRunBox(previousClone, previousColumns);
    } else {
      clone.textContent = text;
      applyTailRunBox(clone, width);
      fragment.append(clone);
      previousStyleKey = styleKey;
      previousClone = clone;
      previousColumns = width;
    }
    column += width;
  }
  tailView.replaceChildren(fragment);
}

function forgetTerminalLinkPress(term: XTerm): void {
  const linkifier = (term as unknown as TerminalRenderInternals)._core
    ?.linkifier;
  if (linkifier) linkifier._mouseDownLink = undefined;
}

function suppressCurrentXtermLinkUnderline(term: XTerm): void {
  const link = (term as unknown as TerminalRenderInternals)._core?.linkifier
    ?.currentLink?.link;
  if (link?.decorations && link.decorations.underline !== false) {
    link.decorations.underline = false;
  }
}

function textRangeRectForStringOffsets(
  rowElement: HTMLElement,
  startOffset: number,
  endOffset: number,
): DOMRect | null {
  const doc = rowElement.ownerDocument;
  const walker = doc.createTreeWalker(rowElement, NodeFilter.SHOW_TEXT);
  const range = doc.createRange();
  let offset = 0;
  let startSet = false;
  let endSet = false;

  for (
    let node = walker.nextNode() as Text | null;
    node;
    node = walker.nextNode() as Text | null
  ) {
    const textLength = node.textContent?.length ?? 0;
    const nextOffset = offset + textLength;
    if (!startSet && startOffset <= nextOffset) {
      range.setStart(node, Math.max(0, startOffset - offset));
      startSet = true;
    }
    if (startSet && endOffset <= nextOffset) {
      range.setEnd(node, Math.max(0, endOffset - offset));
      endSet = true;
      break;
    }
    offset = nextOffset;
  }

  if (!startSet || !endSet) {
    range.detach();
    return null;
  }

  const rect = range.getBoundingClientRect();
  range.detach();
  if (rect.width <= 0 || rect.height <= 0) return null;
  return rect;
}

function bufferStringOffsetForColumn(
  bufferLine: IBufferLine,
  targetColumn: number,
): number {
  let stringOffset = 0;

  for (let column = 0; column < bufferLine.length; column += 1) {
    const cell = bufferLine.getCell(column);
    if (!cell) break;

    const width = cell.getWidth();
    if (width === 0) continue;
    if (targetColumn <= column) return stringOffset;

    const chars = cell.getChars();
    const nextOffset = stringOffset + (chars.length || 1);
    const nextColumn = column + Math.max(width, 1);
    if (targetColumn < nextColumn) return stringOffset;
    if (targetColumn === nextColumn) return nextOffset;

    stringOffset = nextOffset;
  }

  return stringOffset;
}

function textRangeRectForBufferColumns(
  rowElement: HTMLElement,
  bufferLine: IBufferLine,
  startCol: number,
  endCol: number,
): DOMRect | null {
  const startOffset = bufferStringOffsetForColumn(bufferLine, startCol);
  const endOffset = bufferStringOffsetForColumn(bufferLine, endCol);
  if (endOffset <= startOffset) return null;
  return textRangeRectForStringOffsets(rowElement, startOffset, endOffset);
}

/** Containing block for `.composition-view`. It is `display: none` until the
 *  first paint, and a hidden element has no `offsetParent`. */
function compositionPinParent(view: HTMLElement): HTMLElement | null {
  const live = view.offsetParent;
  if (live instanceof HTMLElement) return live;
  const helpers = view.closest(".xterm-helpers");
  return helpers instanceof HTMLElement ? helpers : null;
}

/** CSS `left`/`top` that places an absolute child of `parent` on `anchor`.
 *  `right` is for the cell after the last column: xterm still paints the
 *  cursor on the last cell, but the next glyph starts at that cell's end.
 *
 *  `basis` is an element with a real box under the same transforms (UI scale,
 *  canvas zoom). Viewport rects are visual pixels; `left`/`top` are local CSS
 *  pixels. `.xterm-helpers` is often 0×0, so it cannot be that basis. */
function compositionPinOffset(
  parent: HTMLElement,
  anchor: DOMRect,
  edge: "left" | "right",
  basis: HTMLElement,
): { left: number; top: number } | null {
  const parentRect = parent.getBoundingClientRect();
  const basisRect = basis.getBoundingClientRect();
  const scaleX =
    basis.offsetWidth > 0 ? basisRect.width / basis.offsetWidth : 1;
  const scaleY =
    basis.offsetHeight > 0 ? basisRect.height / basis.offsetHeight : 1;
  if (
    !Number.isFinite(scaleX) ||
    !Number.isFinite(scaleY) ||
    scaleX <= 0 ||
    scaleY <= 0
  ) {
    return null;
  }
  const x = edge === "right" ? anchor.right : anchor.left;
  const left = (x - parentRect.left) / scaleX - parent.clientLeft;
  const top = (anchor.top - parentRect.top) / scaleY - parent.clientTop;
  if (!Number.isFinite(left) || !Number.isFinite(top)) return null;
  return { left, top };
}

/** Visual origin of the composition overlay.
 *
 *  `column * cellWidth` drifts from the glyphs once a row is long. xterm's
 *  DOM renderer stacks cells with `letter-spacing`, and a link or a color
 *  change splits the run into spans that do not share that spacing. The
 *  painted cursor (or the glyph range at that column) is where the committed
 *  syllable will actually land. */
function compositionCursorAnchor(
  term: XTerm,
  container: HTMLElement,
  column: number,
  absoluteY: number,
): { rect: DOMRect; edge: "left" | "right" } | null {
  const buffer = term.buffer.active;
  const viewportY = absoluteY - buffer.viewportY;
  if (viewportY < 0) return null;
  const rows = container.querySelector(".xterm-screen > .xterm-rows");
  const row = rows?.children.item(viewportY) as HTMLElement | null;
  if (!row) return null;

  const liveX = buffer.cursorX;
  const liveY = buffer.baseY + buffer.cursorY;
  const pastLastColumn = column >= term.cols;
  if (absoluteY === liveY && (column === liveX || pastLastColumn)) {
    const cursor = row.querySelector(".xterm-cursor");
    if (cursor) {
      const rect = cursor.getBoundingClientRect();
      if (rect.height > 0) {
        return { rect, edge: pastLastColumn ? "right" : "left" };
      }
    }
  }

  const line = buffer.getLine(absoluteY);
  if (!line) return null;
  if (pastLastColumn) {
    const last = textRangeRectForBufferColumns(
      row,
      line,
      Math.max(0, term.cols - 1),
      term.cols,
    );
    return last ? { rect: last, edge: "right" } : null;
  }
  const cell = textRangeRectForBufferColumns(row, line, column, column + 1);
  if (cell) return { rect: cell, edge: "left" };
  if (column <= 0) return null;
  const previous = textRangeRectForBufferColumns(
    row,
    line,
    column - 1,
    column,
  );
  return previous ? { rect: previous, edge: "right" } : null;
}

function rectToTooltipAnchorRect(rect: DOMRect): TooltipAnchorRect {
  return {
    top: rect.top,
    bottom: rect.bottom,
    left: rect.left,
    right: rect.right,
    width: rect.width,
    height: rect.height,
  };
}

function unionRects(rects: TooltipAnchorRect[]): TooltipAnchorRect | null {
  if (rects.length === 0) return null;
  const left = Math.min(...rects.map((r) => r.left));
  const top = Math.min(...rects.map((r) => r.top));
  const right = Math.max(...rects.map((r) => r.right));
  const bottom = Math.max(...rects.map((r) => r.bottom));
  return {
    top,
    bottom,
    left,
    right,
    width: right - left,
    height: bottom - top,
  };
}

function terminalLinkTooltipKey(text: string, range: IViewportRange): string {
  return [
    text,
    range.start.x,
    range.start.y,
    range.end.x,
    range.end.y,
  ].join("\u0000");
}

function FloatingTerminalLinkUnderlines({
  linkKey,
  rects,
}: {
  linkKey: string;
  rects: TooltipAnchorRect[];
}): ReactElement | null {
  if (rects.length === 0) return null;

  return createPortal(
    <>
      {rects.map((rect, index) => (
        <span
          key={`${linkKey}:${index}`}
          aria-hidden="true"
          data-acorn-terminal-link-underline="true"
          className="xterm-hover pointer-events-none fixed bg-fg"
          style={{
            top: rect.bottom - 1,
            left: rect.left,
            width: rect.width,
            height: 1,
            zIndex: 9998,
          }}
        />
      ))}
    </>,
    document.body,
  );
}

function linkRangeAnchorRects(
  container: HTMLElement,
  term: XTerm,
  range: IViewportRange,
): TooltipAnchorRect[] {
  const cell = terminalCellDims(term);
  if (!cell) return [];
  const viewportY = term.buffer.active.viewportY;

  const startViewportY = range.start.y - viewportY - 1;
  const endViewportY = range.end.y - viewportY - 1;
  if (endViewportY < 0 || startViewportY >= term.rows) return [];

  const rowElements = Array.from(
    container.querySelectorAll<HTMLElement>(".xterm-rows > div"),
  );
  const rects: TooltipAnchorRect[] = [];
  const firstVisibleRow = Math.max(0, startViewportY);
  const lastVisibleRow = Math.min(term.rows - 1, endViewportY);
  for (let y = firstVisibleRow; y <= lastVisibleRow; y++) {
    const rowElement = rowElements[y];
    const rowRect =
      rowElement?.getBoundingClientRect() ??
      (
        container.querySelector<HTMLElement>(".xterm-screen") ?? container
      ).getBoundingClientRect();
    const startCol = y === startViewportY ? Math.max(0, range.start.x - 1) : 0;
    const endCol =
      y === endViewportY
        ? Math.max(startCol + 1, Math.min(term.cols, range.end.x))
        : term.cols;
    const bufferLine = term.buffer.active.getLine(viewportY + y);
    const textRect =
      rowElement && bufferLine
        ? textRangeRectForBufferColumns(rowElement, bufferLine, startCol, endCol)
        : null;
    if (textRect) {
      rects.push(rectToTooltipAnchorRect(textRect));
      continue;
    }
    const left = rowRect.left + startCol * cell.width;
    const top = rowElement ? rowRect.top : rowRect.top + y * cell.height;
    const right = rowRect.left + endCol * cell.width;
    const bottom = rowElement ? rowRect.bottom : top + cell.height;
    rects.push({
      top,
      bottom,
      left,
      right,
      width: right - left,
      height: bottom - top,
    });
  }
  return rects.filter((rect) => rect.width > 0 && rect.height > 0);
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function nativeClipboardImageFile(
  snapshot: ClipboardSnapshot,
): ClipboardImageFile | null {
  if (!snapshot.hasImage || !snapshot.dataB64) return null;
  const padding = snapshot.dataB64.endsWith("==")
    ? 2
    : snapshot.dataB64.endsWith("=")
      ? 1
      : 0;
  const size = Math.floor((snapshot.dataB64.length * 3) / 4) - padding;
  if (size < 0 || size > MAX_CLIPBOARD_IMAGE_BYTES) return null;
  const extension = snapshot.extension || "png";
  return {
    name: `clipboard-native.${extension}`,
    type: snapshot.mimeType || "image/png",
    size,
    arrayBuffer: async () => {
      const bytes = decodeBase64ToBytes(snapshot.dataB64 ?? "");
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return copy.buffer;
    },
  };
}

function decodePtyChannelPayload(payload: unknown): Uint8Array {
  if (payload instanceof ArrayBuffer) {
    return new Uint8Array(payload);
  }
  if (ArrayBuffer.isView(payload)) {
    return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  if (Array.isArray(payload)) {
    return new Uint8Array(payload);
  }
  if (typeof payload === "string") {
    return decodeBase64ToBytes(payload);
  }
  if (
    payload &&
    typeof payload === "object" &&
    "data" in payload &&
    typeof (payload as { data?: unknown }).data === "string"
  ) {
    return decodeBase64ToBytes((payload as { data: string }).data);
  }
  throw new Error("unsupported pty output payload");
}

function encodeStringToBase64(input: string): string {
  // btoa expects latin-1; encode UTF-8 first to avoid loss for multi-byte input.
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function usesExplicitRelativePath(path: string): boolean {
  return path.startsWith("./") || path.startsWith("../");
}

function readMouseEncoding(term: XTerm): TerminalRefreshMouseEncoding | null {
  const encoding = (
    term as unknown as {
      _core?: { coreMouseService?: { activeEncoding?: string } };
    }
  )._core?.coreMouseService?.activeEncoding;
  if (
    encoding === "DEFAULT" ||
    encoding === "SGR" ||
    encoding === "SGR_PIXELS"
  ) {
    return encoding;
  }
  return null;
}

function readCursorHidden(term: XTerm): boolean {
  return (
    (
      term as unknown as {
        _core?: { coreService?: { isCursorHidden?: boolean } };
      }
    )._core?.coreService?.isCursorHidden === true
  );
}

function snapshotTerminalRefreshModes(term: XTerm): TerminalRefreshModes {
  return {
    alternateScreen: term.buffer.active.type === "alternate",
    applicationCursorKeysMode: term.modes.applicationCursorKeysMode,
    applicationKeypadMode: term.modes.applicationKeypadMode,
    bracketedPasteMode: term.modes.bracketedPasteMode,
    mouseTrackingMode: term.modes.mouseTrackingMode,
    mouseEncoding: readMouseEncoding(term),
    cursorHidden: readCursorHidden(term),
  };
}

function selectedTextForTerminalContextPaste(
  container: HTMLElement,
  term: XTerm,
): string {
  const terminalSelection = term.getSelection();
  if (terminalSelection.length > 0) return terminalSelection;

  const selection = container.ownerDocument.getSelection();
  if (!selection || selection.rangeCount === 0) {
    return "";
  }
  // Trust the text content, not `isCollapsed`: a TUI with mouse tracking on
  // disables xterm's own (green) selection, so the user drags a native (blue)
  // DOM selection instead. When the right-click fires, WebKit can report that
  // selection as `isCollapsed === true` while `toString()` still holds the
  // dragged text — gating on the collapsed flag would drop a real selection.
  const text = selection.toString();
  if (text.length === 0) {
    return "";
  }
  if (
    !selection.anchorNode ||
    !selection.focusNode ||
    !container.contains(selection.anchorNode) ||
    !container.contains(selection.focusNode)
  ) {
    return "";
  }
  return text;
}

export function Terminal({
  sessionId,
  repoPath,
  cwd,
  workspaceId = null,
  workspaceName = null,
  workspacePath = null,
  agentProvider = null,
  pasteAgentProvider = null,
  isActive = true,
  reduceOutputCadence = false,
  isFocusedPane = true,
  autoFocusOnActive = false,
}: TerminalProps): ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const fitTerminalRef = useRef<(() => void) | null>(null);
  const isActiveRef = useRef(isActive);
  const isFocusedPaneRef = useRef(isFocusedPane);
  const reduceOutputCadenceRef = useRef(reduceOutputCadence);
  const outputWriterRef = useRef<TerminalOutputWriter | null>(null);
  const pasteAgentProviderRef =
    useRef<SessionAgentProvider | null>(pasteAgentProvider);
  const agentProviderRef = useRef<SessionAgentProvider | null>(agentProvider);
  const [linkTooltip, setLinkTooltip] = useState<{
    anchorRect: TooltipAnchorRect;
    underlineRects: TooltipAnchorRect[];
    linkKey: string;
  } | null>(null);
  const [isScrolledBack, setIsScrolledBack] = useState(false);
  // Bumped to rebuild xterm, its writer and its output channel when the
  // output pipeline dies. The PTY stays attached in the daemon.
  const [mountGeneration, setMountGeneration] = useState(0);
  const fontSmoothing = useSettings(
    (s) => s.settings.terminal.fontSmoothing,
  );
  const cursorStyle = useSettings((s) => s.settings.terminal.cursorStyle);
  const canvasInactiveTerminalRenderIntervalMs = useSettings(
    (s) => s.settings.terminal.canvasInactiveTerminalRenderIntervalMs,
  );
  const backgroundOutputDelayMsRef = useRef(
    canvasInactiveTerminalRenderIntervalMs,
  );

  isActiveRef.current = isActive;
  isFocusedPaneRef.current = isFocusedPane;
  reduceOutputCadenceRef.current = reduceOutputCadence;
  backgroundOutputDelayMsRef.current =
    canvasInactiveTerminalRenderIntervalMs;

  useEffect(() => {
    if (isActive) outputWriterRef.current?.flushSoon();
  }, [isActive, reduceOutputCadence]);

  useEffect(() => {
    pasteAgentProviderRef.current = pasteAgentProvider;
  }, [pasteAgentProvider]);

  useEffect(() => {
    agentProviderRef.current = agentProvider;
  }, [agentProvider]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    // Snapshot terminal font preferences at mount; subsequent setting changes
    // are applied live via the subscription below.
    const initialSettings = useSettings.getState().settings;
    const term = new XTerm({
      theme: makeXtermTheme(
        terminalBackgroundActive(initialSettings.appearance.background),
      ),
      allowTransparency: true,
      fontFamily: initialSettings.terminal.fontFamily,
      fontSize: initialSettings.terminal.fontSize,
      letterSpacing: initialSettings.terminal.letterSpacing,
      fontWeight: initialSettings.terminal.fontWeight,
      fontWeightBold: initialSettings.terminal.fontWeightBold,
      lineHeight: initialSettings.terminal.lineHeight,
      cursorStyle: xtermCursorStyle(initialSettings.terminal.cursorStyle),
      // Viewport (scrollback) scrolling; the wheel-report path applies the
      // same multiplier itself in patchTerminalWheelScroll.
      scrollSensitivity: initialSettings.terminal.scrollSpeed,
      cursorBlink: isFocusedPane,
      allowProposedApi: true,
      // CSI 14/16/18 t (pixel and cell size). Overlay TUIs query these
      // before drawing; xterm.js ignores them unless these flags are on.
      windowOptions: {
        getWinSizePixels: true,
        getCellSizePixels: true,
        getWinSizeChars: true,
      },
      // Let Option+drag force a local selection even while a TUI has mouse
      // tracking on (`?1000`–`?1006`); the left-drag takeover relies on this to
      // replay a forced selection into xterm. Gated on the paste setting so a
      // user with the feature off keeps Option+click forwarding an alt-modifier
      // mouse report to the app; kept in sync in the settings subscription
      // above. Non-Mac forces selection with Shift, which xterm honors anyway.
      macOptionClickForcesSelection:
        initialSettings.terminal.rightClickPasteSelection,
      scrollback: 5000,
      // `convertEol` rewrites every bare `\n` from the PTY into `\r\n` before
      // the parser sees it. A real shell already emits `\r\n` for line
      // breaks, but interactive plugins (zsh-autosuggestions, prompt
      // redraws) also emit bare `\n` as "move cursor down one row, keep
      // column" — bracketed by `\e7`/`\e8` (DECSC/DECRC) save/restore. With
      // `convertEol: true` that bare LF gains a phantom CR, so the cursor
      // jumps to column 0 mid-redraw; the following save/restore pair lands
      // at the wrong x and subsequent shell echo overwrites previously
      // rendered cells (e.g. the prompt user "developer" renders as
      // "develope"). PTY output is the only writer here, so `false` is the
      // correct setting.
      convertEol: false,
    });

    const fitAddon = new FitAddon();
    // Tracks the current link-activation setting so the addon callback below
    // sees live changes without rebuilding the terminal.
    let linkActivation: TerminalLinkActivation =
      initialSettings.terminal.linkActivation;
    // Hand web links to the OS instead of navigating the Tauri WebView. Explicit
    // file URLs open in Acorn after the click grants that one external file;
    // terminal output alone must not expand the viewer's filesystem scope.
    // Modifier-click mode swallows plain clicks for both link kinds.
    let linkTooltipFrame: number | null = null;
    let linkTooltipHideTimer: number | null = null;
    const cancelLinkTooltipHide = () => {
      if (linkTooltipHideTimer !== null) {
        window.clearTimeout(linkTooltipHideTimer);
        linkTooltipHideTimer = null;
      }
    };
    const showLinkTooltip = (text: string, range: IViewportRange) => {
      cancelLinkTooltipHide();
      if (linkTooltipFrame !== null) {
        cancelAnimationFrame(linkTooltipFrame);
      }
      const linkKey = terminalLinkTooltipKey(text, range);
      linkTooltipFrame = requestAnimationFrame(() => {
        linkTooltipFrame = null;
        if (linkActivation !== "modifier-click") return;
        const underlineRects = linkRangeAnchorRects(container, term, range);
        const anchorRect = unionRects(underlineRects);
        if (!anchorRect) return;
        setLinkTooltip((current) => {
          if (current?.linkKey === linkKey) {
            return current;
          }
          return { anchorRect, underlineRects, linkKey };
        });
      });
    };
    const hideLinkTooltip = (immediate = false) => {
      if (linkTooltipFrame !== null) {
        cancelAnimationFrame(linkTooltipFrame);
        linkTooltipFrame = null;
      }
      cancelLinkTooltipHide();
      if (immediate) {
        setLinkTooltip(null);
        return;
      }
      linkTooltipHideTimer = window.setTimeout(() => {
        linkTooltipHideTimer = null;
        setLinkTooltip(null);
      }, LINK_TOOLTIP_HIDE_GRACE_MS);
    };
    const activateTerminalUri = (event: MouseEvent, uri: string) => {
      event.preventDefault();
      hideLinkTooltip(true);
      if (linkActivation === "modifier-click" && !modifierHeld(event)) {
        return;
      }
      if (!terminalLinkPressShouldOpen(event.detail)) return;
      const filePath = fileUrlToPath(uri);
      if (filePath) {
        void api
          .fsGrantExternalFile(filePath)
          .then(() => {
            useAppStore.getState().openCodeViewerTab(filePath, cwd);
          })
          .catch((err: unknown) => {
            showTranslatedErrorToast("toasts.files.terminalLinkOpenFailed", err);
          });
        return;
      }
      if (/^file:/iu.test(uri)) return;
      void openExternalUrlWithFeedback(uri);
    };
    const hoverExternalLink = (uri: string, range: IViewportRange) => {
      if (linkActivation !== "modifier-click") return;
      suppressCurrentXtermLinkUnderline(term);
      queueMicrotask(() => {
        try { suppressCurrentXtermLinkUnderline(term); } catch { /* ignore */ }
      });
      requestAnimationFrame(() => {
        try { suppressCurrentXtermLinkUnderline(term); } catch { /* ignore */ }
      });
      showLinkTooltip(uri, range);
    };
    term.options.linkHandler = {
      activate: activateTerminalUri,
      hover: (_event, uri, range) => {
        hoverExternalLink(uri, range as IViewportRange);
      },
      leave: () => {
        hideLinkTooltip();
      },
    };
    const resolveTerminalFileBaseCwd = async (): Promise<string> => {
      let baseCwd = cwd;
      try {
        baseCwd = (await api.ptyCwd(sessionId)) ?? cwd;
      } catch (err: unknown) {
        console.debug("[Terminal] pty_cwd for file link failed", err);
      }
      return baseCwd;
    };
    let terminalFileHomeDirPromise: Promise<string | null> | null = null;
    const resolveTerminalFileHomeDir = (): Promise<string | null> => {
      if (!terminalFileHomeDirPromise) {
        terminalFileHomeDirPromise = homeDir()
          .then((home) => home?.replace(/\/+$/u, "") ?? null)
          .catch((err: unknown) => {
            console.debug("[Terminal] home_dir for file link failed", err);
            return null;
          });
      }
      return terminalFileHomeDirPromise;
    };
    const resolveOpenableTerminalFileReferences = async (
      references: TerminalFileReference[],
    ): Promise<TerminalFileReference[]> => {
      const needsHome = references.some((reference) =>
        reference.path.startsWith("~/"),
      );
      const [baseCwd, home] = await Promise.all([
        resolveTerminalFileBaseCwd(),
        needsHome ? resolveTerminalFileHomeDir() : Promise.resolve(null),
      ]);
      const resolveExistingFilePath = async (
        reference: TerminalFileReference,
      ): Promise<{ path: string | null; accessError: unknown | null }> => {
        const basePaths = usesExplicitRelativePath(reference.path)
          ? []
          : [cwd, repoPath];
        const candidates = resolveTerminalFilePathCandidates(
          baseCwd,
          reference.path,
          {
            home,
            basePaths,
          },
        );
        let accessError: unknown | null = null;
        for (const candidate of candidates) {
          try {
            if (await api.fsFileExists(candidate)) {
              return { path: candidate, accessError: null };
            }
          } catch (err: unknown) {
            console.debug("[Terminal] fs_file_exists for file link failed", err);
            accessError ??= err;
          }
        }
        return { path: null, accessError };
      };
      const resolved: Array<TerminalFileReference | null> = await Promise.all(
        references.map(async (reference) => {
          const { path: absolutePath, accessError } =
            await resolveExistingFilePath(reference);
          if (absolutePath) return { ...reference, absolutePath };
          // A failed access check is not evidence that the file is missing.
          // Keep the link actionable so a click can retry and report the
          // underlying error instead of silently erasing the reference.
          return accessError ? reference : null;
        }),
      );
      return resolved.filter(
        (reference): reference is TerminalFileReference => reference !== null,
      );
    };
    const openTerminalFileReference = (reference: TerminalFileReference) => {
      void (async () => {
        let path: string | null = reference.absolutePath ?? null;
        if (path) {
          try {
            if (!(await api.fsFileExists(path))) {
              return;
            }
          } catch (err: unknown) {
            console.debug("[Terminal] fs_file_exists before open failed", err);
            showTranslatedErrorToast("toasts.files.terminalLinkOpenFailed", err);
            return;
          }
        } else {
          const [baseCwd, home] = await Promise.all([
            resolveTerminalFileBaseCwd(),
            reference.path.startsWith("~/")
              ? resolveTerminalFileHomeDir()
              : Promise.resolve(null),
          ]);
          const basePaths = usesExplicitRelativePath(reference.path)
            ? []
            : [cwd, repoPath];
          const candidates = resolveTerminalFilePathCandidates(
            baseCwd,
            reference.path,
            {
              home,
              basePaths,
            },
          );
          path = null;
          let accessError: unknown | null = null;
          for (const candidate of candidates) {
            try {
              if (await api.fsFileExists(candidate)) {
                path = candidate;
                break;
              }
            } catch (err: unknown) {
              console.debug("[Terminal] fs_file_exists before open failed", err);
              accessError ??= err;
            }
          }
          if (!path) {
            if (accessError) {
              showTranslatedErrorToast("toasts.files.terminalLinkOpenFailed", accessError);
            }
            return;
          }
        }
        const target =
          reference.line === undefined
            ? undefined
            : { line: reference.line, column: reference.column };
        useAppStore.getState().openCodeViewerTab(path, cwd, target);
      })();
    };
    let webLinksDisposable: IDisposable | null = term.registerLinkProvider(
      createTerminalWebLinkProvider(term, {
        activate: activateTerminalUri,
        hover: (_event, uri, link) => {
          hoverExternalLink(uri, link.range);
        },
        leave: () => {
          hideLinkTooltip();
        },
      }),
    );
    let fileLinksDisposable: IDisposable | null = term.registerLinkProvider(
      createTerminalFileLinkProvider(term, {
        resolveReferences: resolveOpenableTerminalFileReferences,
        activate: (event, reference) => {
          event.preventDefault();
          hideLinkTooltip(true);
          if (linkActivation === "modifier-click" && !modifierHeld(event)) {
            return;
          }
          if (!terminalLinkPressShouldOpen(event.detail)) return;
          openTerminalFileReference(reference);
        },
        hover: (_event, _reference, link) => {
          if (linkActivation !== "modifier-click") return;
          showLinkTooltip(link.text, link.range);
        },
        leave: () => {
          hideLinkTooltip();
        },
      }),
    );
    const serializeAddon = new SerializeAddon();
    const unicode11Addon = new Unicode11Addon();
    const unicodeGraphemesAddon = new UnicodeGraphemesAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(serializeAddon);
    term.loadAddon(unicode11Addon);
    term.loadAddon(unicodeGraphemesAddon);
    // xterm.js defaults to Unicode 6 width tables and plain codepoint
    // accounting. The grapheme provider uses newer width data and keeps
    // variation-selector, skin-tone, regional-flag, and ZWJ emoji clusters in
    // a single rendered cell group so following text starts on the right
    // terminal column.
    termRef.current = term;
    fitRef.current = fitAddon;
    const mountEpoch = beginTerminalMount(sessionId);

    // The DOM renderer (default) anchors xterm's hidden textarea at the
    // cursor cell, so IME composition popups (CJK input) render at the
    // correct location and intermediate characters are not flushed to the
    // PTY mid-composition. The canvas/webgl addons are faster but mis-handle
    // composition events on macOS/Linux IMEs — we pick correctness over fps.
    term.open(container);
    // `acorn:focus-session` is dispatched on the frame of the tab switch, which
    // is before this effect registers its listener when the view was unmounted
    // by the resident-terminal limit. Claim that pending focus now.
    if (
      takeTerminalFocus(sessionId) &&
      isActiveRef.current &&
      isFocusedPaneRef.current &&
      !terminalFocusBlockedByTextEntry(document.activeElement)
    ) {
      term.focus();
    }
    const unpatchMouseCoordinateScale = patchTerminalMouseCoordinateScale(term);
    const unpatchWheelScroll = patchTerminalWheelScroll(
      term,
      () => useSettings.getState().settings.terminal.scrollSpeed,
    );
    // Set once this terminal has been fitted against a real on-screen box.
    // Until then the limbo host's own box is the best size available, which
    // is why it carries non-zero dimensions.
    let fittedOnScreen = false;
    const canFitTerminal = () =>
      shouldFitTerminal({
        parked: isTerminalParked(container),
        hasLayoutBox: terminalElementHasLayoutBox(container),
        fittedOnScreen,
      });
    const fitWithCellMeasurements = () => {
      // Limbo is 800×600, a background tab parked in its pane tracks a box
      // nobody sees, and a display:none pane (kanban and canvas keep the
      // layout mounted) has no box. FitAddon turns a 0px parent into a 2×1
      // PTY and reflows the scrollback. Hold the last real size until the
      // slot is shown in a pane, popover, or canvas card; the ResizeObserver
      // and the visibility repaint both call this again once it is.
      const parked = isTerminalParked(container);
      if (!canFitTerminal()) return;
      const cjkEnabled =
        useSettings.getState().settings.experiments.cjkCellWidthHeuristic;
      patchTerminalCellMeasurements(term, {
        cjkCellWidthHeuristic: cjkEnabled,
      });
      fitAddon.fit();
      if (!parked) fittedOnScreen = true;
      patchTerminalCellMeasurements(term, {
        cjkCellWidthHeuristic: cjkEnabled,
      });
    };
    fitTerminalRef.current = fitWithCellMeasurements;
    try {
      fitWithCellMeasurements();
    } catch {
      // initial fit can fail if container has zero size; ResizeObserver will retry.
    }

    let themeFrame: number | null = null;
    const scheduleThemeRefresh = () => {
      if (themeFrame !== null) {
        cancelAnimationFrame(themeFrame);
      }
      themeFrame = requestAnimationFrame(() => {
        themeFrame = null;
        term.options.theme = makeXtermTheme(
          terminalBackgroundActive(
            useSettings.getState().settings.appearance.background,
          ),
        );
        try {
          // Same guard as fitWithCellMeasurements. A direct fit() here
          // would still collapse a 0px popover or hidden pane to 2×1.
          if (canFitTerminal()) fitAddon.fit();
        } catch {
          // ignore — ResizeObserver will retry
        }
      });
    };
    scheduleThemeRefresh();

    let disposed = false;
    const unlistenFns: UnlistenFn[] = [];
    let observedLinkedWorktreePath: string | null = null;
    let liveCwdProbeTimer: number | null = null;
    let daemonSessionAliveAtMount = false;
    let replayScrollbackOnSpawn = true;
    let preserveOverlayOnSpawn = false;
    let overlaySnapshotToPaint: string | null = null;

    const rememberLinkedWorktreeCwd = (path: string, source: string) => {
      void api
        .linkedWorktreeRoot(path)
        .then((root) => {
          if (disposed) return;
          useAppStore.setState((s) => ({
            liveInWorktree: { ...s.liveInWorktree, [sessionId]: Boolean(root) },
          }));
          if (root) {
            observedLinkedWorktreePath = root;
          }
        })
        .catch((err: unknown) => {
          console.debug(
            "[Terminal] %s linked-worktree probe failed",
            source,
            err,
          );
        });
    };

    const scheduleLiveCwdProbe = () => {
      if (disposed || liveCwdProbeTimer !== null) return;
      // Streaming TUI output would re-arm this continuously; pty_cwd walks
      // the process table.
      liveCwdProbeTimer = window.setTimeout(() => {
        liveCwdProbeTimer = null;
        if (disposed) return;
        void api
          .ptyCwd(sessionId)
          .then((liveCwd) => {
            if (liveCwd && !disposed) {
              rememberLinkedWorktreeCwd(liveCwd, "pty-cwd");
            }
          })
          .catch((err: unknown) => {
            console.debug("[Terminal] pty_cwd probe failed", err);
          });
      }, 5000);
    };

    let cursorApplicationOverride = false;
    let cursorApplicationStyle: XtermCursorStyle | null = null;
    const setCursorApplicationOverride = (
      active: boolean,
      style: XtermCursorStyle | null = null,
    ) => {
      cursorApplicationOverride = active;
      if (!active) {
        cursorApplicationStyle = null;
      } else if (style) {
        cursorApplicationStyle = style;
      }
      container.toggleAttribute(
        "data-acorn-cursor-application-override",
        active,
      );
    };
    // Custom outline and pill rendering only represents the user's fallback.
    // A foreground application that sends DECSCUSR owns the cursor until it
    // resets the mode, including when it selects the same native xterm shape.
    const cursorStyleParserDisposable = term.parser.registerCsiHandler(
      { intermediates: " ", final: "q" },
      (params) => {
        const parameter =
          typeof params[0] === "number" ? params[0] : undefined;
        setCursorApplicationOverride(
          nextCursorApplicationOverride(
            cursorApplicationOverride,
            parameter,
          ),
          cursorStyleFromDecscusr(parameter),
        );
        return false;
      },
    );
    const cursorSoftResetParserDisposable = term.parser.registerCsiHandler(
      { intermediates: "!", final: "p" },
      () => {
        setCursorApplicationOverride(false);
        return false;
      },
    );
    const cursorFullResetParserDisposable = term.parser.registerEscHandler(
      { final: "c" },
      () => {
        setCursorApplicationOverride(false);
        return false;
      },
    );

    // OSC 7 cwd tracking. The shell rc we inject via ZDOTDIR emits
    // `\e]7;file://<host><pwd>\e\\` on every prompt. xterm's parser hands
    // us the inner payload (everything between `\e]7;` and the terminator)
    // — strip the `file://[host]` prefix, percent-decode, resolve linked
    // worktree roots via the backend, and update the live-cwd store entry
    // for this session. A resolved root is also remembered as an adoption
    // candidate for commands that created and entered a fresh worktree.
    // Returning `true` claims the sequence so xterm doesn't echo it.
    term.parser.registerOscHandler(7, (data) => {
      const match = /^file:\/\/[^/]*(\/.*)$/.exec(data);
      if (!match) return false;
      let path: string;
      try {
        path = decodeURIComponent(match[1]);
      } catch {
        return false;
      }
      rememberLinkedWorktreeCwd(path, "osc7");
      return true;
    });

    // Live-apply terminal renderer setting changes without reinitialising xterm.
    const unsubSettings = useSettings.subscribe((state, prev) => {
      const next = state.settings.terminal;
      const previous = prev.settings.terminal;
      let changed = false;
      if (next.fontFamily !== previous.fontFamily) {
        term.options.fontFamily = next.fontFamily;
        changed = true;
      }
      if (next.fontSize !== previous.fontSize) {
        term.options.fontSize = next.fontSize;
        changed = true;
      }
      if (next.letterSpacing !== previous.letterSpacing) {
        term.options.letterSpacing = next.letterSpacing;
        changed = true;
      }
      if (next.fontWeight !== previous.fontWeight) {
        term.options.fontWeight = next.fontWeight;
        changed = true;
      }
      if (next.fontWeightBold !== previous.fontWeightBold) {
        term.options.fontWeightBold = next.fontWeightBold;
        changed = true;
      }
      if (next.lineHeight !== previous.lineHeight) {
        term.options.lineHeight = next.lineHeight;
        changed = true;
      }
      if (next.cursorStyle !== previous.cursorStyle) {
        term.options.cursorStyle = xtermCursorStyle(next.cursorStyle);
      }
      if (next.scrollSpeed !== previous.scrollSpeed) {
        term.options.scrollSensitivity = next.scrollSpeed;
      }
      if (next.linkActivation !== previous.linkActivation) {
        linkActivation = next.linkActivation;
        if (next.linkActivation !== "modifier-click") {
          hideLinkTooltip(true);
        }
      }
      if (
        next.rightClickPasteSelection !== previous.rightClickPasteSelection
      ) {
        // Only force a selection on Option+drag while the paste gesture is on;
        // otherwise leave Option+click to forward an alt-modifier mouse report
        // to the app (see the left-drag takeover for why this is needed).
        term.options.macOptionClickForcesSelection =
          next.rightClickPasteSelection;
      }
      if (state.settings.appearance.themeId !== prev.settings.appearance.themeId) {
        scheduleThemeRefresh();
      }
      const cjkNow = state.settings.experiments.cjkCellWidthHeuristic;
      const cjkPrev = prev.settings.experiments.cjkCellWidthHeuristic;
      if (cjkNow !== cjkPrev) {
        patchTerminalCellMeasurements(term, {
          cjkCellWidthHeuristic: cjkNow,
        });
      }
      const nextBackground = state.settings.appearance.background;
      const previousBackground = prev.settings.appearance.background;
      if (
        nextBackground.relativePath !== previousBackground.relativePath ||
        nextBackground.applyToTerminal !== previousBackground.applyToTerminal
      ) {
        scheduleThemeRefresh();
      }
      if (changed) {
        try {
          fitWithCellMeasurements();
        } catch {
          // ignore — ResizeObserver will retry
        }
      }
    });

    // `scrollback_load` must finish before any save is allowed. Without
    // this gate, React.StrictMode's mount → cleanup → mount cycle in dev
    // can race the cleanup of mount A against mount A's load: the
    // cleanup serialises the still-empty xterm buffer and writes 0
    // bytes to disk, wiping the previously persisted scrollback. By the
    // time mount B's load runs, the disk content is already gone. The
    // flag flips to `true` only after the initial load step succeeds, so
    // earlier serialise calls (whether from the debounced output trigger
    // or from `flushAllScrollbacks` on app close) become no-ops.
    let savesAllowed = false;

    // Debounced "save scrollback to disk" trigger. Reset on every chunk
    // of PTY output so a stream of bytes coalesces into one save 1s
    // after the stream goes quiet, instead of one save per chunk.
    const SCROLLBACK_SAVE_DEBOUNCE_MS = 1000;
    let scrollbackSaveTimer: number | null = null;
    const scheduleScrollbackSave = () => {
      if (disposed) return;
      if (scrollbackSaveTimer !== null) {
        window.clearTimeout(scrollbackSaveTimer);
      }
      scrollbackSaveTimer = window.setTimeout(() => {
        scrollbackSaveTimer = null;
        // persistScrollbackAsync is hoisted as a function declaration in
        // the IIFE region below; calling it here at runtime is safe.
        void persistScrollbackAsync();
      }, SCROLLBACK_SAVE_DEBOUNCE_MS);
    };

    // xterm's DOM renderer reuses per-row elements and can leave the previous
    // frame's glyphs up after a streaming TUI settles. The buffer is already
    // current (copy is clean); `refresh` rebuilds the visible rows from it.
    // Waiting until output goes quiet never runs while a TUI keeps writing,
    // and a full rebuild on every write queues pointer motion, so a continuous
    // stream repaints on a short interval instead.
    const streamingViewportRepaint = createStreamingViewportRepaint(() => {
      if (disposed) return;
      try {
        term.refresh(0, term.rows - 1);
      } catch {
        // ignore — terminal may have been disposed between scheduling
        // and reaching the call.
      }
    });

    const writeToPty = (targetSessionId: string, data: string) => {
      void api.ptyWrite(targetSessionId, data).catch((err: unknown) => {
        console.error("[Terminal] pty_write failed", err);
      });
    };
    const sendToPty = (data: string) => {
      writeToPty(sessionId, data);
    };
    const sendUserInputToPty = (data: string) => {
      if (data.length === 0) return;
      const state = useAppStore.getState();
      const targetIds = multiInputWriteSessionIds(
        state.multiInputEnabled,
        state.panes,
        sessionId,
        state.sessions,
      );
      for (const targetId of targetIds) {
        writeToPty(targetId, data);
      }
    };
    // Counts USER INPUT only (xterm onData). The image-paste fallback
    // cancels itself when this advances, meaning "the paste already
    // reached the PTY as input". PTY *output* must not bump this:
    // a busy agent (spinner, streaming) emits output continuously, and
    // counting it cancelled every deferred image paste while an agent
    // was running. Terminal protocol replies (mouse reports, focus
    // events, query responses) also flow through onData and must not
    // bump it either — see `isTerminalProtocolReply`.
    let terminalInputVersion = 0;
    let imagePasteFallbackTimer: number | null = null;
    let imagePasteFallbackSerial = 0;
    // macOS waits so a native Claude/Codex paste can produce input and
    // cancel the fallback. Other platforms never get that input, so
    // materializing the image immediately avoids a visible lag.
    const IMAGE_PASTE_FALLBACK_DELAY_MS = IS_MAC ? 500 : 0;
    const agentImagePasteFallbackIsActive = async (): Promise<boolean> => {
      if (providerSupportsImagePasteFallback(pasteAgentProviderRef.current)) {
        return true;
      }
      try {
        const agent = await api.detectSessionAgent(sessionId);
        if (disposed) return false;
        return detectionHasImagePasteFallbackProvider(agent);
      } catch (err: unknown) {
        console.debug("[Terminal] agent detection failed", err);
        return false;
      }
    };
    const logNativeClipboardSnapshot = (snapshot: ClipboardSnapshot) => {
      if (!snapshot.supported) return;
      console.debug("[Terminal] native clipboard snapshot", {
        hasImage: snapshot.hasImage,
        hasText: Boolean(snapshot.text),
        changeCount: snapshot.changeCount,
        mimeType: snapshot.mimeType,
        types: snapshot.types,
      });
    };
    const readNativeClipboardImageFile =
      async (): Promise<ClipboardImageFile | null> => {
        const snapshot = await api.clipboardSnapshot();
        logNativeClipboardSnapshot(snapshot);
        return nativeClipboardImageFile(snapshot);
      };
    const normalizeTerminalUnicodeSpaces = () =>
      useSettings.getState().settings.experiments.normalizeTerminalUnicodeSpaces;
    const pasteNativeClipboard = async () => {
      const observedInputVersion = terminalInputVersion;
      const snapshot = await api.clipboardSnapshot();
      logNativeClipboardSnapshot(snapshot);
      const imageFile = nativeClipboardImageFile(snapshot);
      // Same precedence as the DOM paste path (`terminalPasteAction`):
      // text wins over an image flavor. Apps like Word/Excel put both a
      // string and a bitmap on the pasteboard; preferring the image here
      // made Cmd+V silently attach a picture instead of pasting the text.
      const action = terminalPasteAction({
        text: snapshot.text ?? "",
        hasImagePayload: Boolean(imageFile),
        normalizeUnicodeSpaces: normalizeTerminalUnicodeSpaces(),
      });
      if (action.kind === "pasteText") {
        term.paste(action.text);
        return;
      }
      if (action.kind === "deferImageAttachment") {
        scheduleClipboardImageFallback(imageFile, observedInputVersion);
      }
    };
    const scheduleClipboardImageFallback = (
      imageFile: ClipboardImageFile | null,
      observedInputVersion: number,
    ) => {
      if (imagePasteFallbackTimer !== null) {
        window.clearTimeout(imagePasteFallbackTimer);
      }
      const serial = ++imagePasteFallbackSerial;
      let fallbackHadAttachment = Boolean(imageFile);
      imagePasteFallbackTimer = window.setTimeout(() => {
        imagePasteFallbackTimer = null;
        if (
          disposed ||
          !isFocusedPaneRef.current ||
          serial !== imagePasteFallbackSerial ||
          terminalInputVersion !== observedInputVersion
        ) {
          return;
        }
        void (async () => {
          const attachmentSource =
            imageFile ?? (await readNativeClipboardImageFile());
          fallbackHadAttachment = Boolean(attachmentSource);
          if (!attachmentSource) return;
          if (
            shouldDelegateImagePasteToAgent(
              await agentImagePasteFallbackIsActive(),
              // Windows agents cannot read CF_DIB; keep Ctrl+V on macOS.
              IS_MAC,
            )
          ) {
            if (
              disposed ||
              !isFocusedPaneRef.current ||
              serial !== imagePasteFallbackSerial ||
              terminalInputVersion !== observedInputVersion
            ) {
              return;
            }
            // Local to this paste: sibling sessions never received the
            // clipboard image, so multi-input must not inject Ctrl+V or a
            // clipboard-attachment mention into them.
            sendToPty(AGENT_IMAGE_PASTE_CONTROL);
            return;
          }
          const attachment = await saveClipboardImageAttachment(attachmentSource);
          if (
            disposed ||
            !isFocusedPaneRef.current ||
            serial !== imagePasteFallbackSerial ||
            terminalInputVersion !== observedInputVersion
          ) {
            return;
          }
          sendToPty(
            formatTerminalFileMention(attachment.path, cwd, {
              agentProvider: agentProviderRef.current,
            }),
          );
          term.focus();
        })().catch((err: unknown) => {
          if (fallbackHadAttachment) {
            console.warn("[Terminal] clipboard image attachment failed", err);
            showTranslatedErrorToast(
              "toasts.terminal.clipboardImageSaveFailed",
              err,
            );
          } else {
            console.debug("[Terminal] clipboard image fallback skipped", err);
          }
        });
      }, IMAGE_PASTE_FALLBACK_DELAY_MS);
    };
    let conversationNavigationFromY: number | null = null;
    const setConversationNavigationFromY = (line: number) => {
      conversationNavigationFromY = Math.max(0, Math.floor(line));
    };
    const scrollToLiveTail = () => {
      const buffer = term.buffer.active;
      try {
        term.scrollToBottom();
        setConversationNavigationFromY(buffer.baseY);
        setIsScrolledBack(false);
      } catch {
        // Terminal may have been disposed between the event and scroll.
      }
      term.focus();
    };
    const scrollToBufferLine = (line: number) => {
      const buffer = term.buffer.active;
      const target = Math.max(0, Math.min(line, buffer.baseY));
      try {
        term.scrollToLine(target);
        setIsScrolledBack(target < buffer.baseY);
        term.focus();
        return true;
      } catch {
        return false;
      }
    };
    const scrollToConversationPrompt = (
      direction: ConversationNavigationDirection,
    ) => {
      const buffer = term.buffer.active;
      if (buffer.type !== "normal") return false;
      const fromY = conversationNavigationFromY ?? buffer.viewportY;
      const target = findConversationPromptTarget(buffer, direction, fromY);
      if (target) {
        const didScroll = scrollToBufferLine(target.markerRow);
        if (didScroll) setConversationNavigationFromY(target.markerRow);
        return didScroll;
      }
      if (direction === "next" && fromY < buffer.baseY) {
        scrollToLiveTail();
        return true;
      }
      return false;
    };
    const syncScrolledBackState = () => {
      setIsScrolledBack(
        isTerminalScrolledBack(term) ||
          isTerminalViewportScrolledBack(container),
      );
    };

    // CJK IME path. xterm.js's built-in handler only processes plain
    // `insertText`, so Korean/Japanese/Chinese commits delivered as
    // W3C composition InputEvents on the helper textarea never reach
    // the PTY. We intercept those events ourselves and render the
    // live preview through xterm's hidden `.composition-view` element.
    const compositionView = container.querySelector<HTMLElement>(
      ".composition-view",
    );
    const getCellDims = (): { width: number; height: number } | null => {
      // xterm v6 exposes render dimensions only via internals.
      const core = (term as unknown as { _core?: { _renderService?: { dimensions?: { css?: { cell?: { width: number; height: number } } } } } })
        ._core;
      const cell = core?._renderService?.dimensions?.css?.cell;
      return cell ? { width: cell.width, height: cell.height } : null;
    };
    const stringCellWidth = (text: string): number | null =>
      terminalStringCellWidth(term, text);
    const compositionTextView = document.createElement("span");
    compositionTextView.className = "acorn-ime-composition-text";
    const compositionCursorView = document.createElement("span");
    compositionCursorView.className = "acorn-ime-composition-cursor";
    compositionCursorView.setAttribute("aria-hidden", "true");
    const compositionTailView = document.createElement("span");
    compositionTailView.className = "acorn-ime-line-tail xterm-rows";
    const lineTailCache = createTerminalLineTailCache();
    let composingText = "";

    // Hangul jamo, Hangul syllables, Hiragana, Katakana, CJK ideographs.
    // Used to recognise IME-driven `insertText` events even when the
    // accompanying `keydown` (with keyCode 229) hasn't fired yet — on
    // WKWebView the `input` event sometimes arrives BEFORE its keydown.
    // Also the floor for composing-cell width: a 1-cell box with a 2-cell
    // glyph puts the IME caret through the middle of the syllable.
    const CJK_DATA_RE =
      /[ᄀ-ᇿ㄰-㆏가-힯ぁ-ゟ゠-ヿ一-鿿]/;

    const composingCharColumns = (char: string): number | null => {
      const measured = stringCellWidth(char);
      if (measured === null) return null;
      if (measured === 0) return 0;
      if (CJK_DATA_RE.test(char)) return Math.max(2, measured);
      return Math.max(1, measured);
    };

    // A committed syllable is sent to the PTY but does not appear on screen
    // until the agent echoes it back — one IPC round trip plus a TUI redraw
    // later. Clearing the overlay at commit time leaves that syllable in
    // neither the overlay nor the xterm buffer for the whole window, which is
    // the "typing is one syllable behind" feel. Keep it painted at the cell it
    // was committed from; the echo advances the cursor, which is exactly when
    // the buffer takes ownership and the hold can drop.
    //
    // Do not expire the hold while a syllable is still being composed —
    // a short ceiling from the *first* commit otherwise clears 안녕 while
    // 하 is still in the IME, and the caret jumps back to the TUI cursor
    // (one syllable behind). Silent PTYs still get a ceiling once
    // composition ends.
    const PENDING_COMMIT_MAX_MS = 2000;
    let pendingCommit: { text: string; x: number; y: number } | null = null;
    let pendingCommitTimer: number | null = null;

    const clearPendingCommit = () => {
      pendingCommit = null;
      if (pendingCommitTimer !== null) {
        window.clearTimeout(pendingCommitTimer);
        pendingCommitTimer = null;
      }
    };
    /**
     * Release the part of the hold the buffer has taken over. Echoes arrive
     * per syllable, so a cursor advance of N columns retires exactly the
     * leading N columns of held text — dropping the whole hold there would
     * reopen the gap for syllables still in flight. Anything that does not
     * line up (cursor moved backwards, changed row, or landed mid-syllable)
     * is a redraw rather than an echo: drop everything, which is the safe
     * direction since the held text is only ever a visual bridge.
     */
    /** True once the buffer itself shows the held text at the cell it was
     *  committed from — the echo has landed and owns those cells. */
    const heldTextIsInBuffer = (): boolean => {
      if (!pendingCommit) return false;
      const line = term.buffer.active.getLine(pendingCommit.y);
      if (!line) return false;
      let column = pendingCommit.x;
      for (const char of pendingCommit.text) {
        const cell = line.getCell(column);
        if (!cell || cell.getChars() !== char) return false;
        column += Math.max(1, cell.getWidth());
      }
      return true;
    };

    const dropEchoedPendingCommit = () => {
      if (!pendingCommit) return;
      const buf = term.buffer.active;
      const advanced = buf.cursorX - pendingCommit.x;
      if (buf.baseY + buf.cursorY !== pendingCommit.y || advanced < 0) {
        clearPendingCommit();
        return;
      }
      if (advanced === 0) {
        // The cursor sitting on the commit cell usually means the echo has
        // not landed yet — but it also happens when the echo landed and then
        // moved the cursor back, which is what any cursor-movement key the
        // user sends right after a syllable does (type 안, press ArrowLeft).
        // Ask the buffer instead of inferring from the delta: once it shows
        // the held text the hold is stale, and painting it anyway hides the
        // real line — 안 then 녕 renders 안녕 over a buffer reading 녕안.
        if (heldTextIsInBuffer()) clearPendingCommit();
        return;
      }
      let columns = 0;
      let retired = 0;
      for (const char of pendingCommit.text) {
        if (columns >= advanced) break;
        const width = composingCharColumns(char);
        if (width === null) {
          clearPendingCommit();
          return;
        }
        columns += width;
        retired += char.length;
      }
      const rest = pendingCommit.text.slice(retired);
      if (columns !== advanced || rest.length === 0) {
        clearPendingCommit();
        return;
      }
      pendingCommit = { text: rest, x: buf.cursorX, y: pendingCommit.y };
    };
    const positionComposing = () => {
      if (!compositionView) return;
      const cell = getCellDims();
      if (cell) {
        const buf = term.buffer.active;
        // Pin to the hold origin while committed syllables are still in
        // flight. The TUI cursor only advances when an echo lands, which
        // is one syllable behind the IME; following `cursorX` would park
        // the caret on the previous syllable.
        const originX = pendingCommit?.x ?? buf.cursorX;
        const originY = pendingCommit?.y ?? buf.baseY + buf.cursorY;
        // xterm's visible cursor row = `baseY + cursorY - viewportY`
        // (mirrors xterm's own `Buffer.ts`: `absoluteY = ybase + y;
        // relativeY = absoluteY - ydisp`). `originY` is already absolute
        // (`ybase + y` or the hold's stored absolute row). Subtracting
        // `viewportY` alone — without adding `baseY` — leaves a session
        // with non-empty scrollback computing `cursorY - viewportY ≈
        // -ybase`, parking the overlay thousands of pixels above the
        // visible terminal so the preview vanishes off-screen.
        const cursorViewportY = originY - buf.viewportY;
        const anchor = compositionCursorAnchor(
          term,
          container,
          originX,
          originY,
        );
        const pinParent = anchor ? compositionPinParent(compositionView) : null;
        const screen = container.querySelector(".xterm-screen");
        const pin =
          anchor && pinParent && screen instanceof HTMLElement
            ? compositionPinOffset(
                pinParent,
                anchor.rect,
                anchor.edge,
                screen,
              )
            : null;
        const place = pin ?? {
          left: originX * cell.width,
          top: cursorViewportY * cell.height,
        };
        compositionView.style.left = `${place.left}px`;
        compositionView.style.top = `${place.top}px`;
        // The OS candidate window tracks this caret. `_syncTextArea` already
        // ran this turn and left it on the grid.
        const textarea = container.querySelector<HTMLElement>(
          ".xterm-helper-textarea",
        );
        if (textarea) {
          textarea.style.left = `${place.left}px`;
          textarea.style.top = `${place.top}px`;
        }
        compositionView.style.minHeight = `${cell.height}px`;
        compositionView.style.lineHeight = `${cell.height}px`;
        compositionView.style.setProperty(
          "--acorn-ime-cell-width",
          `${cell.width}px`,
        );
        compositionView.style.setProperty(
          "--acorn-ime-cell-height",
          `${cell.height}px`,
        );
        compositionView.style.setProperty(
          "--acorn-ime-caret-left",
          `${-CARET_CELL_GRID_INSET_PX}px`,
        );
      }
    };
    /** Paint `text` one cell-sized box per character. Zero-width characters
     *  (combining marks) ride along with the character they modify.
     *  Returns the column count laid out, or 0 when falling back to plain text. */
    const renderComposingCells = (text: string): number => {
      const cellDims = getCellDims();
      if (!cellDims) {
        compositionTextView.textContent = text;
        compositionTextView.style.marginRight = "";
        compositionTextView.style.letterSpacing = "";
        return 0;
      }
      const cells: HTMLElement[] = [];
      let totalColumns = 0;
      const overlayBackground =
        term.options.theme?.cursorAccent ?? term.options.theme?.background;
      for (const char of text) {
        const columns = composingCharColumns(char);
        if (columns === null) {
          // Widths unavailable — plain text beats cramming the whole preview
          // into one cell-sized box.
          compositionTextView.textContent = text;
          compositionTextView.style.marginRight = "";
          compositionTextView.style.letterSpacing = "";
          return 0;
        }
        const previous = cells[cells.length - 1];
        if (columns === 0 && previous) {
          previous.textContent = `${previous.textContent ?? ""}${char}`;
          continue;
        }
        const cell = document.createElement("span");
        cell.textContent = char;
        cell.style.display = "inline-block";
        cell.style.boxSizing = "border-box";
        cell.style.overflow = "visible";
        // `min-width` keeps a wide glyph from shrinking the box; `width`
        // keeps the caret on the cell grid when the glyph is narrower.
        const px = `${columns * cellDims.width}px`;
        cell.style.width = px;
        cell.style.minWidth = px;
        if (overlayBackground) {
          cell.style.backgroundColor = overlayBackground;
        }
        cells.push(cell);
        totalColumns += columns;
      }
      // The cell width already carries the configured letter spacing; the
      // composition view applies it again for the cloned tail runs, which
      // need it. Neutralise it over the explicit boxes.
      compositionTextView.style.letterSpacing = "0";
      compositionTextView.style.marginRight = "";
      compositionTextView.replaceChildren(...cells);
      return totalColumns;
    };
    /**
     * Columns of blank buffer right after the cursor, capped at `max`.
     *
     * The cloned tail is painted *at* the cursor column rather than after the
     * preview, so a TUI's fixed-width box keeps its right border on the same
     * column while a syllable is being composed. The composing cells are then
     * drawn over the tail's first columns, which only stays truthful while
     * those columns are empty. Mid-line in a shell they hold real text, and
     * covering it makes the character under the cursor vanish — type 안, move
     * left, compose 녕, and 안 disappears behind it. Cover the blanks, shift
     * the rest right the way the line will actually shift once the syllable
     * lands.
     */
    const leadingBlankTailColumns = (max: number): number => {
      if (max <= 0) return 0;
      const buffer = term.buffer.active;
      const line = buffer.getLine(buffer.baseY + buffer.cursorY);
      if (!line) return max;
      let columns = 0;
      let column = buffer.cursorX;
      while (columns < max) {
        const cell = line.getCell(column);
        if (!cell) return max;
        // The trailing half of a wide glyph renders no column of its own —
        // `renderTerminalLineTail` skips it, so counting it here would cover
        // one column more than the tail actually draws and clip a real
        // character out of the preview.
        if (cell.getWidth() === 0) {
          column += 1;
          continue;
        }
        const chars = cell.getChars();
        if (chars.length > 0 && chars !== " ") break;
        const width = cell.getWidth();
        columns += width;
        column += width;
      }
      return Math.min(columns, max);
    };

    const renderComposing = (text: string) => {
      if (!compositionView || text.length === 0) return;
      // Lay the preview out on the terminal's cell grid. A Hangul syllable
      // spends two columns but its glyph advance is usually narrower, so raw
      // text bunches to the left and the caret lands short of where the real
      // cursor will be. xterm solves this on its own rows with a per-span
      // `letter-spacing`; giving each character a cell-sized box is the same
      // idea and stays correct when the preview mixes widths, or holds several
      // syllables at once because typing outran the echo.
      //
      // Tuck the marker into the composing cell so a 3px pill does not read
      // as detached from the syllable. The caret's layout box stays on the
      // grid so the cloned tail — TUI chrome after the cursor — does not
      // shift. `CARET_CELL_GRID_INSET_PX` is the knob.
      const composedColumns = renderComposingCells(text);
      // The buffer still has the text under and after the cursor. Paint that
      // tail at the cursor column so a TUI right border (`│`) stays on the
      // same column as the rounded corners on the rows above and below.
      // Clip the columns the composing cells occupy — otherwise the cloned
      // cursor cell (often a reverse-video block) sits on top of the right
      // half of a Hangul syllable.
      renderTerminalLineTail(
        term,
        container,
        compositionTailView,
        lineTailCache,
        getCellDims()?.width,
      );
      compositionCursorView.dataset.acornImeCursorStyle =
        cursorApplicationStyle ??
        useSettings.getState().settings.terminal.cursorStyle;
      compositionView.replaceChildren(
        compositionTextView,
        compositionCursorView,
        compositionTailView,
      );
      const composedWidth = getCellDims()?.width;
      if (composedColumns > 0 && composedWidth) {
        const covered = leadingBlankTailColumns(composedColumns);
        compositionTailView.style.clipPath = `inset(0 0 0 ${
          covered * composedWidth
        }px)`;
        compositionTailView.style.left = `${
          (composedColumns - covered) * composedWidth
        }px`;
      } else {
        compositionTailView.style.clipPath = "";
        compositionTailView.style.left = "";
      }

      // Sync font with the current xterm options so the preview uses the
      // user's configured terminal font/size, not the default sans inherited
      // from the parent.
      const fontFamily = term.options.fontFamily;
      const fontSize = term.options.fontSize;
      const letterSpacing = term.options.letterSpacing;
      const fontWeight = term.options.fontWeight;
      if (typeof fontFamily === "string") {
        compositionView.style.fontFamily = fontFamily;
      }
      if (typeof fontSize === "number") {
        compositionView.style.fontSize = `${fontSize}px`;
      }
      if (typeof letterSpacing === "number") {
        compositionView.style.letterSpacing = `${letterSpacing}px`;
      }
      if (typeof fontWeight === "number" || typeof fontWeight === "string") {
        compositionView.style.fontWeight = String(fontWeight);
      }
      const theme = term.options.theme;
      if (theme?.foreground) {
        compositionView.style.color = theme.foreground;
      }
      const background = theme?.cursorAccent ?? theme?.background;
      if (background) {
        compositionView.style.backgroundColor = background;
      }
    };
    /**
     * Single owner of the overlay's visible state: the syllable still being
     * composed, prefixed by any committed syllable whose echo has not landed
     * yet. Empty on both counts tears the overlay down.
     */
    const syncComposing = (): void => {
      if (!compositionView) return;
      dropEchoedPendingCommit();
      const held = pendingCommit?.text ?? "";
      // Combining jamo (ㅇ, ㄱ, ㅏ) in the echo-hold is leftover
      // compositionend, not a confirmed syllable. Painting it is the
      // lingering ㅇ after backspace.
      const visibleHeld = isHangulJamoOnly(held) ? "" : held;
      const text = `${visibleHeld}${composingText}`;
      if (text.length === 0) {
        container.classList.remove(COMPOSING_CLASS);
        compositionView.classList.remove("active");
        compositionView.replaceChildren();
        return;
      }
      container.classList.add(COMPOSING_CLASS);
      renderComposing(text);
      positionComposing();
      compositionView.classList.add("active");
    };
    /** Ends the live preview. The overlay survives while a committed syllable
     *  is still in flight to the PTY. */
    const hideComposing = () => {
      composingText = "";
      syncComposing();
      armPendingCommitTimeout();
    };
    const showComposing = (text: string) => {
      composingText = text;
      syncComposing();
    };

    /**
     * Flush whatever the textarea has finalized ahead of the marked run.
     *
     * `ev.data` is the marked text the IME is still editing, so everything
     * before it in `ta.value` is committed. Shared by `insertText` and
     * `insertReplacementText` — both carry the same shape, they differ only
     * in whether the marked run grew or was replaced in place.
     *
     * Deliberately a textarea diff rather than a judgement about whether the
     * syllable "advanced": Korean NFD keeps a jongseong cluster as a single
     * character (갑 = 갑, 값 = 값), so 갑 → 값 is neither a prefix
     * extension nor a prefix truncation. Classifying transitions that way
     * flushes a syllable still being composed — 반갑습니다 → 반갑값갑습니다.
     */
    const commitFinalizedPrefix = (value: string, markedLength: number) => {
      if (imeDeleting) return;
      const committedEnd = value.length - markedLength;
      if (committedEnd <= sentPrefix.length) return;
      const committed = normalizeHangulCommit(
        value.slice(sentPrefix.length, committedEnd),
      );
      if (!committed) return;
      sendUserInputToPty(committed);
      lastCommitted = committed;
      committedThisComposition = true;
      holdCommittedText(committed);
      sentPrefix = value.slice(0, committedEnd);
    };

    const armPendingCommitTimeout = () => {
      if (pendingCommitTimer !== null || !pendingCommit) return;
      pendingCommitTimer = window.setTimeout(() => {
        pendingCommitTimer = null;
        if (composingText.length > 0) {
          // Still composing — keep the hold so the caret does not jump
          // back to the TUI cursor (one syllable behind).
          armPendingCommitTimeout();
          return;
        }
        pendingCommit = null;
        syncComposing();
      }, PENDING_COMMIT_MAX_MS);
    };

    const holdCommittedText = (text: string) => {
      const normalized = normalizeHangulCommit(text);
      if (normalized.length === 0) return;
      if (isHangulJamoOnly(normalized)) return;
      // Typing faster than the echo commits several syllables against the
      // same cell. Whatever survives this call is still anchored there, so
      // append rather than replace — dropping the earlier syllable would
      // reopen the very gap this hold exists to cover.
      dropEchoedPendingCommit();
      const buf = term.buffer.active;
      pendingCommit = {
        text: `${pendingCommit?.text ?? ""}${normalized}`,
        x: pendingCommit?.x ?? buf.cursorX,
        y: pendingCommit?.y ?? buf.baseY + buf.cursorY,
      };
      // A PTY that never echoes (dead shell, password prompt) would otherwise
      // leave the held text painted forever. The ceiling starts when
      // composition ends; while a syllable is still being built we keep
      // the hold so the caret does not sit on the previous glyph.
      armPendingCommitTimeout();
    };

    // WKWebView delivers a single Korean syllable across a mix of
    // input types within one composition:
    //
    //   insertCompositionText   preview (ev.data = composed text)
    //   insertReplacementText   preview when trailing char recomposes
    //   insertText  (IME flag)  preview + per-syllable diff-commit
    //   insertFromComposition   final commit (ev.data = full syllable)
    //
    // Terminator keys (space/Enter/…) may finalize without firing
    // `insertFromComposition` at all. To stay correct under any
    // delivery, one `composing` flag routes every commit
    // (terminator-keydown OR insertFromComposition) through a single
    // idempotent `commitComposition()` — a second call for the same
    // syllable becomes a no-op.
    let sentPrefix = "";
    let lastCommitted = "";
    // Whether the composition currently in flight has already been flushed.
    // A terminator (space/Enter) commits from `keydown`, and WebKit still
    // delivers `insertFromComposition` for the same syllable afterwards —
    // without this that late event commits a second time (안녕하세요 요).
    // `composing` used to double as this flag, which is why the commit path
    // and the teardown path kept fighting over it.
    let committedThisComposition = false;
    let lastKeyCode229 = false;
    let composing = false;
    // Still gates insertFromComposition / insertText cancel. Backspace
    // swallow itself keys off `previewTail()`, not this flag.
    let imeDeleting = false;

    // Uncommitted IME preview is the textarea slice past `sentPrefix`.
    // Incremental `insertText` leaves already-committed syllables in
    // `ta.value` ("안녕하세" after typing 안녕하세요) — treating the
    // whole value as a live preview would swallow Backspace meant for
    // the echoed TUI glyph.
    const previewTail = (): string => {
      const ta = container.querySelector<HTMLTextAreaElement>(
        ".xterm-helper-textarea",
      );
      return ta && ta.value.length > sentPrefix.length
        ? ta.value.slice(sentPrefix.length)
        : "";
    };

    // Idempotent commit. Sends whatever sits past `sentPrefix` in the
    // helper textarea (the unflushed trailing syllable), then resets state.
    // `explicit` overrides the textarea slice — used by
    // `insertFromComposition` when WKWebView delivers the syllable as
    // `ev.data` rather than leaving it in the textarea.
    const dropHoldMatchingPreview = () => {
      if (!pendingCommit) return;
      if (isHangulJamoOnly(pendingCommit.text)) {
        clearPendingCommit();
        return;
      }
      if (composingText && pendingCommit.text === composingText) {
        clearPendingCommit();
        return;
      }
      const buf = term.buffer.active;
      if (
        pendingCommit.x === buf.cursorX &&
        pendingCommit.y === buf.baseY + buf.cursorY
      ) {
        // Un-echoed hold at the same cell the user is backspacing.
        clearPendingCommit();
      }
    };

    /** Comparison form for textarea text vs. an already-committed syllable:
     *  WebKit may hand back NFD, or a NO-BREAK SPACE where the commit carried
     *  a plain one. */
    const canonicalImeText = (text: string): string =>
      normalizeShellCommandWhitespace(text).normalize("NFC");

    const commitComposition = (explicit?: string) => {
      if (!composing) return;
      if (imeDeleting) {
        dropHoldMatchingPreview();
        composing = false;
        hideComposing();
        return;
      }
      const ta = container.querySelector<HTMLTextAreaElement>(
        ".xterm-helper-textarea",
      );
      const live = ta?.value ?? "";
      const tail =
        live.length > sentPrefix.length ? live.slice(sentPrefix.length) : "";
      // `insertFromComposition` names the syllable being flushed. Prefer it
      // over the textarea tail — the tail may already be the next jamo.
      const data = normalizeHangulCommit(explicit ? explicit : tail);
      if (data) {
        sendUserInputToPty(data);
        lastCommitted = data;
        committedThisComposition = true;
        // Jamo are preview-only in the overlay until a terminator confirms
        // them. They still go to the PTY so ㅋㅋㅋ commits; the hold is what
        // parks a leftover ㅇ on screen after backspace.
        if (!isHangulJamoOnly(data)) {
          holdCommittedText(data);
        }
      }
      const remainder = compositionRemainderAfterCommit(
        live,
        sentPrefix,
        data,
        composingText,
      );
      if (remainder && remainder !== data) {
        if (ta) ta.value = remainder;
        sentPrefix = "";
        composing = true;
        showComposing(remainder);
        return;
      }
      if (ta) ta.value = "";
      sentPrefix = "";
      composing = false;
      hideComposing();
    };

    const normalizedTextInsertion = (
      value: string | null | undefined,
    ): string | null => {
      if (!normalizeTerminalUnicodeSpaces()) return null;
      if (!value) return null;
      const normalized = normalizeShellCommandWhitespace(value);
      return normalized === value ? null : normalized;
    };

    const normalizedSpaceKey = (ev: KeyboardEvent): string | null => {
      if (ev.ctrlKey || ev.metaKey) return null;
      const key =
        ev.key && ev.key.length === 1
          ? ev.key
          : ev.charCode
            ? String.fromCharCode(ev.charCode)
            : "";
      const normalized = normalizedTextInsertion(key);
      return normalized === " " ? normalized : null;
    };

    const sendCapturedUserInputToPty = (data: string) => {
      terminalInputVersion += 1;
      sendUserInputToPty(data);
    };

    let normalizedSpaceKeypressHandled = false;
    let normalizedSpaceKeypressTimer: number | null = null;

    const onInput = (e: Event) => {
      const ev = e as InputEvent;
      const ta = container.querySelector<HTMLTextAreaElement>(
        ".xterm-helper-textarea",
      );
      // Composition belongs to xterm on engines that fire the W3C events;
      // only the `insertText` whitespace normalisation below still applies.
      if (NATIVE_IME_COMPOSITION && ev.inputType !== "insertText") return;
      switch (ev.inputType) {
        case "insertCompositionText": {
          const preview = ev.data ?? "";
          if (preview.length === 0) {
            if (imeDeleting) dropHoldMatchingPreview();
            composing = false;
            hideComposing();
            ev.stopImmediatePropagation();
            return;
          }
          if (
            imeDeleting &&
            !isHangulDecomposition(composingText, preview)
          ) {
            imeDeleting = false;
          }
          // A live preview means the IME is composing something that has not
          // been flushed yet — including the second 나 of 나나, which is a
          // fresh composition rather than a duplicate of the first.
          committedThisComposition = false;
          composing = true;
          showComposing(preview);
          ev.stopImmediatePropagation();
          return;
        }

        case "deleteCompositionText": {
          // WebKit strips the marked text immediately before
          // `insertFromComposition` hands over the finished syllable, so this
          // is a preview clear, not the end of the composition. Tearing
          // `composing` down here makes that commit hit the `!composing`
          // guard and the syllable never reaches the PTY. It only lands on
          // syllables whose textarea happens to empty out, which is why the
          // loss alternates: 반갑습니다 arrives as 갑니다.
          const next = ta
            ? ta.value.length > sentPrefix.length
              ? ta.value.slice(sentPrefix.length)
              : ""
            : "";
          if (next.length === 0) {
            // Backspacing the last jamo is the one case where the composition
            // really is over and no commit follows.
            if (imeDeleting) {
              dropHoldMatchingPreview();
              composing = false;
            }
            hideComposing();
          } else {
            showComposing(next);
          }
          ev.stopImmediatePropagation();
          return;
        }

        case "insertReplacementText": {
          // The marked run recomposed in place (갑 → 값 → 갑). Anything the
          // textarea holds *before* `ev.data` is finalized and must flush —
          // WKWebView never fires insertFromComposition here, so this is the
          // only commit point until a terminator.
          composing = true;
          if (ta) {
            if (!ta.value.startsWith(sentPrefix)) sentPrefix = "";
            const next = ta.value.slice(sentPrefix.length);
            // Resolve the backspace flag first: a replacement that is not the
            // IME shrinking the current syllable ends the delete, and the
            // commit below is gated on `imeDeleting`.
            if (
              imeDeleting &&
              next &&
              !isHangulDecomposition(composingText, next)
            ) {
              imeDeleting = false;
            }
            // `ev.data` is the marked run. Null data names no marked run, and
            // treating that as "nothing is marked" would flush the syllable
            // still being composed.
            if (ev.data != null) {
              commitFinalizedPrefix(ta.value, ev.data.length);
            }
            showComposing(ta.value.slice(sentPrefix.length));
          }
          ev.stopImmediatePropagation();
          return;
        }

        case "insertText": {
          const normalizedText = normalizedTextInsertion(ev.data);
          if (normalizedText) {
            if (normalizedSpaceKeypressHandled) {
              normalizedSpaceKeypressHandled = false;
              if (normalizedSpaceKeypressTimer !== null) {
                window.clearTimeout(normalizedSpaceKeypressTimer);
                normalizedSpaceKeypressTimer = null;
              }
            } else {
              if (lastKeyCode229 && composing) {
                commitComposition();
              }
              sendCapturedUserInputToPty(normalizedText);
            }
            lastKeyCode229 = false;
            hideComposing();
            composing = false;
            if (ta) ta.value = "";
            sentPrefix = "";
            ev.preventDefault();
            ev.stopImmediatePropagation();
            return;
          }
          // Distinguish plain ASCII from an IME first-jamo: treat as
          // IME when a keyCode-229 keydown was just observed OR
          // `ev.data` is a CJK character. The data check covers the
          // first jamo of a session when WKWebView fires `input`
          // before the corresponding keydown.
          const isIme =
            !NATIVE_IME_COMPOSITION &&
            (lastKeyCode229 || (!!ev.data && CJK_DATA_RE.test(ev.data)));
          if (isIme && imeDeleting) {
            if (
              ev.data &&
              !isHangulDecomposition(composingText || previewTail(), ev.data)
            ) {
              imeDeleting = false;
            } else {
              const preview = previewTail();
              if (preview.length === 0) {
                dropHoldMatchingPreview();
                composing = false;
                hideComposing();
              } else {
                showComposing(preview);
              }
              ev.stopImmediatePropagation();
              return;
            }
          }
          if (!isIme) {
            // Plain ASCII. xterm's keypress already emitted it; we
            // only advance `sentPrefix` so the next IME insertText
            // diff doesn't re-emit it as part of its committed prefix.
            hideComposing();
            composing = false;
            if (ta) sentPrefix = ta.value;
            return;
          }
          composing = true;
          if (!ta) return;
          const value = ta.value;
          const newCharLen = ev.data?.length ?? 0;
          // If textarea no longer starts with our tracked prefix, a
          // non-IME keystroke (Space, Ctrl+C, …) reset the textarea
          // between compositions. Reset so the slice below doesn't
          // drop the first jamo of the fresh composition.
          if (!value.startsWith(sentPrefix)) {
            sentPrefix = value.slice(0, Math.max(0, value.length - newCharLen));
          }
          commitFinalizedPrefix(value, newCharLen);
          showComposing(value.slice(sentPrefix.length));
          ev.stopImmediatePropagation();
          return;
        }

        case "insertFromComposition": {
          // Final commit from composition-clean IME path. Idempotent —
          // if a terminator-keydown or insertText already flushed this
          // syllable, skip so we do not send the next jamo and wipe its
          // preview.
          const committed = normalizeHangulCommit(ev.data ?? "");
          if (imeDeleting) {
            if (
              committed &&
              !isHangulJamoOnly(committed) &&
              !isHangulDecomposition(
                composingText || previewTail(),
                committed,
              )
            ) {
              imeDeleting = false;
            } else {
              dropHoldMatchingPreview();
              const next = previewTail();
              if (next.length === 0) {
                composing = false;
                hideComposing();
              } else {
                showComposing(next);
              }
              ev.stopImmediatePropagation();
              return;
            }
          }
          // Skip only a syllable this very composition already flushed — a
          // terminator-keydown or the textarea diff beat this event to it.
          // Keying off `lastCommitted` alone would read the second 나 of 나나
          // as a duplicate and drop it; `composingText !== committed` keeps
          // that case out, because a repeat arrives with its own live preview
          // while an already-flushed syllable does not.
          if (
            committed &&
            committedThisComposition &&
            lastCommitted.endsWith(committed) &&
            composingText !== committed
          ) {
            // xterm's keyCode-229 keydown schedules a deferred textarea diff.
            // This event refills the helper textarea with the syllable we just
            // flushed, so leaving it there lets that timer emit it again. The
            // textarea copy can be NFD or carry a NO-BREAK SPACE where
            // `committed` has a plain one, so compare canonically; anything
            // else is the next composition's preview and must survive.
            if (
              ta &&
              canonicalImeText(ta.value.slice(sentPrefix.length)) ===
                canonicalImeText(committed)
            ) {
              ta.value = sentPrefix;
            }
            ev.stopImmediatePropagation();
            return;
          }
          commitComposition(committed || undefined);
          ev.stopImmediatePropagation();
          return;
        }

        default: {
          // Production WKWebView on tauri:// / https://tauri.localhost
          // sometimes omits inputType on `input` while still filling
          // the helper textarea. Treat that like a replacement so Hangul
          // does not fall into hideComposing() and vanish.
          const inferredIme =
            lastKeyCode229 ||
            composing ||
            (!!ev.data && CJK_DATA_RE.test(ev.data));
          if (inferredIme && ta) {
            composing = true;
            if (!ta.value.startsWith(sentPrefix)) sentPrefix = "";
            const next =
              ta.value.slice(sentPrefix.length) || ev.data || "";
            showComposing(next);
            ev.stopImmediatePropagation();
            return;
          }
          hideComposing();
          return;
        }
      }
    };

    // Windows Ctrl+V otherwise reaches xterm as \x16. Codex treats that as
    // "read the OS clipboard", then fails on CF_DIB screenshots. Own the
    // chord and route it through the native snapshot instead.
    let consumeBrowserPasteFromCtrlV = false;
    let consumeBrowserPasteFromCtrlVTimer: number | null = null;
    const ownWindowsCtrlV = () => {
      consumeBrowserPasteFromCtrlV = true;
      if (consumeBrowserPasteFromCtrlVTimer !== null) {
        window.clearTimeout(consumeBrowserPasteFromCtrlVTimer);
      }
      consumeBrowserPasteFromCtrlVTimer = window.setTimeout(() => {
        consumeBrowserPasteFromCtrlV = false;
        consumeBrowserPasteFromCtrlVTimer = null;
      }, 0);
    };

    const onKeydown = (e: Event) => {
      const ev = e as KeyboardEvent;
      if (
        IS_WINDOWS &&
        ev.ctrlKey &&
        !ev.shiftKey &&
        !ev.metaKey &&
        !ev.altKey &&
        ev.key.toLowerCase() === "v"
      ) {
        ownWindowsCtrlV();
        ev.preventDefault();
        ev.stopImmediatePropagation();
        void pasteNativeClipboard().catch((err: unknown) => {
          console.warn("[Terminal] native paste failed", err);
          showTranslatedErrorToast(
            "toasts.terminal.clipboardReadFailed",
            err,
          );
        });
        return;
      }
      if (
        IS_WINDOWS &&
        ev.ctrlKey &&
        ev.shiftKey &&
        !ev.metaKey &&
        !ev.altKey &&
        ev.key.toLowerCase() === "c"
      ) {
        const text = selectedTextForTerminalContextPaste(container, term);
        if (text.length > 0) {
          void writeClipboardText(text).catch((err: unknown) => {
            console.warn("[Terminal] clipboard write failed", err);
            showTranslatedErrorToast(
              "toasts.terminal.clipboardWriteFailed",
              err,
            );
          });
        }
        ev.preventDefault();
        ev.stopImmediatePropagation();
        return;
      }
      // keyCode 229 = IME composing key. xterm's keydown reacts to
      // 229 with a `_handleAnyTextareaChanges` setTimeout that would
      // emit duplicate text — swallow at capture, and remember the
      // flag so a following `insertText` is recognised as an IME
      // jamo when its CJK-data check is ambiguous.
      //
      // macOS reports 229 even for the terminator keystroke that
      // finalizes the composition (space, Enter, …) when IME state
      // is uncommitted. Those must NOT take the IME path or the
      // follow-up `input` event re-emits the terminator on top of
      // xterm's keypress emit. Detect named non-printable keys +
      // actual whitespace as terminators and fall through to the
      // plain path. Letter/digit/punctuation keys keep the IME
      // path because the Korean 2-set IME reports them with
      // `ev.key` set to underlying ASCII (e.g. shift+ㅅ → key="T"),
      // and treating those as terminators flushes mid-syllable.
      if (ev.keyCode === 229 && !NATIVE_IME_COMPOSITION) {
        const ta229 = container.querySelector<HTMLTextAreaElement>(
          ".xterm-helper-textarea",
        );
        const hasComposition = !!ta229?.value;
        // Backspace inside active composition is internal IME
        // editing (e.g. "있" → "이"); the `input` event already
        // updated the preview. Suppress xterm's \x7f emit so the
        // committed glyph doesn't race the backspace into the line.
        // Backspace WITHOUT composition falls through to the plain
        // path via TERMINATOR_KEYS below.
        if (ev.key === "Backspace" && (hasComposition || composing)) {
          const next = previewTail();
          if (next.length > 0 || composingText.length > 0) {
            imeDeleting = true;
            dropHoldMatchingPreview();
            if (next.length === 0) {
              composing = false;
              imeDeleting = false;
              sentPrefix = "";
              if (ta229) ta229.value = "";
              hideComposing();
            } else {
              showComposing(next);
            }
            lastKeyCode229 = true;
            ev.preventDefault();
            ev.stopImmediatePropagation();
            return;
          }
          imeDeleting = false;
          composing = false;
          lastKeyCode229 = false;
        }
        const TERMINATOR_KEYS = new Set([
          "Enter", "Tab", "Escape", "Backspace", " ", "Spacebar",
        ]);
        const isSpaceLikeTerminator =
          ev.key.length === 1 &&
          normalizeShellCommandWhitespace(ev.key) === " ";
        const isTerminator =
          TERMINATOR_KEYS.has(ev.key) || isSpaceLikeTerminator;
        if (!isTerminator) {
          imeDeleting = false;
          lastKeyCode229 = true;
          ev.stopImmediatePropagation();
          return;
        }
        imeDeleting = false;
        // Terminator under IME falls through; the prior syllable
        // still needs flushing, which happens below because
        // `lastKeyCode229` remains true from the real IME keydown.
      }
      // Modifier-only keystrokes are part of a chord, not a real
      // key. Must NOT flush mid-composition or clear lastKeyCode229
      // — Korean 2-set IME emits Shift before the second jamo of
      // a double consonant, and flushing here would commit the
      // prior syllable before the second jamo can combine.
      const MODIFIER_KEYS = new Set([
        "Shift", "Control", "Alt", "Meta", "CapsLock",
      ]);
      if (MODIFIER_KEYS.has(ev.key)) {
        return;
      }
      // Non-IME key after IME activity. Commit any mid-composition
      // syllable so it lands in the PTY before this key's effect
      // (space, Enter, English letter, …). Backspace is cancel, never
      // commit — that is what parked ㅇ in the echo-hold.
      if (ev.key === "Backspace") {
        const livePreview =
          composingText.length > 0 || previewTail().length > 0;
        if (livePreview) {
          imeDeleting = true;
          dropHoldMatchingPreview();
          composing = false;
          imeDeleting = false;
          hideComposing();
          // Consume the preview from the textarea too. WebKit has already
          // unmarked the trailing jamo (backspace decomposition ends the
          // composition via insertReplacementText), and preventDefault
          // below cancels the browser's own delete — without this, the
          // stale tail keeps previewTail() non-empty and every following
          // Backspace is swallowed (안녕하세요 stops deleting past 요).
          const taEl = container.querySelector<HTMLTextAreaElement>(
            ".xterm-helper-textarea",
          );
          if (taEl && taEl.value.length > sentPrefix.length) {
            taEl.value = sentPrefix;
          }
          lastKeyCode229 = true;
          ev.preventDefault();
          ev.stopImmediatePropagation();
          return;
        }
        // No uncommitted preview. Korean IME still reports Backspace as
        // keyCode 229, and xterm's CompositionHelper drops every 229
        // keydown — so without our own DEL, 안녕하세요 stops deleting
        // past 요. Take over ONLY the plain 229 case; keyCode 8 and any
        // modifier combo fall through so xterm keeps its own mapping
        // (Alt+Backspace → ESC DEL, Shift+Backspace → BS).
        imeDeleting = false;
        composing = false;
        lastKeyCode229 = false;
        sentPrefix = "";
        const taClear = container.querySelector<HTMLTextAreaElement>(
          ".xterm-helper-textarea",
        );
        if (taClear) taClear.value = "";
        if (
          ev.keyCode === 229 &&
          !ev.altKey &&
          !ev.ctrlKey &&
          !ev.metaKey &&
          !ev.shiftKey
        ) {
          sendUserInputToPty("\x7f");
          ev.preventDefault();
          ev.stopImmediatePropagation();
          return;
        }
      } else if (lastKeyCode229 && composing) {
        commitComposition();
      }
      lastKeyCode229 = false;
      const ta = container.querySelector<HTMLTextAreaElement>(
        ".xterm-helper-textarea",
      );
      if (ta) sentPrefix = ta.value;

      // Shift+Enter: insert newline (LF) instead of submitting (CR). xterm
      // by default emits \r for both Enter and Shift+Enter, so TUIs like
      // Claude CLI cannot tell them apart. Send a literal LF and stop the
      // event so xterm does not emit its own \r on top.
      if (ev.key === "Enter" && ev.shiftKey && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        sendUserInputToPty("\n");
        ev.preventDefault();
        ev.stopImmediatePropagation();
        return;
      }
      // macOS line-navigation conventions. Cmd+Left / Cmd+Right map to the
      // emacs-style readline shortcuts that nearly every interactive shell
      // honours: Ctrl+A (start of line) and Ctrl+E (end of line).
      if (
        ev.metaKey &&
        !ev.ctrlKey &&
        !ev.altKey &&
        !ev.shiftKey
      ) {
        if (ev.key === "ArrowLeft") {
          sendUserInputToPty("\x01");
          ev.preventDefault();
          ev.stopImmediatePropagation();
          return;
        }
        if (ev.key === "ArrowRight") {
          sendUserInputToPty("\x05");
          ev.preventDefault();
          ev.stopImmediatePropagation();
          return;
        }
        if (ev.key === "ArrowDown") {
          scrollToLiveTail();
          ev.preventDefault();
          ev.stopImmediatePropagation();
          return;
        }
      }
      // xterm's Alt+arrow is CSI 1;3D, which shell line editors insert as
      // the literal tail ";3D". Send the sequences they already bind.
      // Alternate-screen and mouse-tracking apps keep xterm's CSI form.
      const altArrow = lineEditorAltArrowSequence(ev, {
        alternateScreen: term.buffer.active.type === "alternate",
        mouseTracking: term.modes.mouseTrackingMode !== "none",
        applicationCursor: term.modes.applicationCursorKeysMode,
      });
      if (altArrow) {
        // term.input scrolls to the prompt and fires onData, which bumps
        // terminalInputVersion so a pending image paste is cancelled.
        // sendUserInputToPty alone skips both, and would also double-write
        // if called together with input.
        term.input(altArrow);
        ev.preventDefault();
        ev.stopImmediatePropagation();
        return;
      }
    };

    const onKeypress = (e: Event) => {
      const ev = e as KeyboardEvent;
      const normalizedSpace = normalizedSpaceKey(ev);
      if (!normalizedSpace) return;
      if (lastKeyCode229 && composing) {
        commitComposition();
      }
      sendCapturedUserInputToPty(normalizedSpace);
      lastKeyCode229 = false;
      hideComposing();
      composing = false;
      normalizedSpaceKeypressHandled = true;
      if (normalizedSpaceKeypressTimer !== null) {
        window.clearTimeout(normalizedSpaceKeypressTimer);
      }
      normalizedSpaceKeypressTimer = window.setTimeout(() => {
        normalizedSpaceKeypressHandled = false;
        normalizedSpaceKeypressTimer = null;
      }, 0);
      const ta = container.querySelector<HTMLTextAreaElement>(
        ".xterm-helper-textarea",
      );
      if (ta) ta.value = "";
      sentPrefix = "";
      ev.preventDefault();
      ev.stopImmediatePropagation();
    };

    // Register on `container` (ancestor of helperTextarea) with capture=true
    // so we run before xterm's textarea-capture listeners.
    container.addEventListener("input", onInput, true);
    container.addEventListener("keydown", onKeydown, true);
    container.addEventListener("keypress", onKeypress, true);

    // Own the paste path for text. xterm's built-in listener emits the
    // pasted text but only calls `stopPropagation()` — it never
    // `preventDefault()`s, so the browser's default action still
    // re-inserts the text into the helper textarea. That residue
    // collides with the IME composition tracker, which on the next
    // terminator keystroke would slice it out of the textarea as
    // an "uncommitted preview" and re-emit it to the PTY.
    //
    // Intercept at capture phase: read clipboardData ourselves and
    // hand it to `term.paste()`, which routes through xterm's
    // onData (with bracketed-paste wrapping intact when the PTY
    // enabled the mode) and clears the textarea. `preventDefault`
    // blocks the browser reinsertion; `stopImmediatePropagation`
    // blocks xterm's listener so the data emits exactly once.
    //
    // Image-only payloads first stay on the native path. If the paste
    // produces no terminal *input*, run the provider-specific
    // compatibility path. (Unrelated PTY output — agent spinners,
    // streaming — must not cancel the fallback.)
    const onPaste = (e: Event) => {
      const ev = e as ClipboardEvent;
      if (consumeBrowserPasteFromCtrlV) {
        consumeBrowserPasteFromCtrlV = false;
        ev.preventDefault();
        ev.stopImmediatePropagation();
        return;
      }
      const cd = ev.clipboardData;
      if (!cd) return;
      const text = cd?.getData("text/plain") ?? "";
      const imageFile = getClipboardImageFile(cd);
      const action = terminalPasteAction({
        text,
        hasImagePayload: Boolean(imageFile) || hasClipboardImagePayload(cd),
        normalizeUnicodeSpaces: normalizeTerminalUnicodeSpaces(),
      });
      if (action.kind === "deferImageAttachment") {
        scheduleClipboardImageFallback(imageFile, terminalInputVersion);
        if (!IS_MAC) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
        }
        return;
      }
      if (action.kind === "native") {
        scheduleClipboardImageFallback(null, terminalInputVersion);
        return;
      }
      if (action.kind === "pasteText") term.paste(action.text);
      ev.preventDefault();
      ev.stopImmediatePropagation();
    };
    container.addEventListener("paste", onPaste, true);

    // Write the current terminal selection back into the PTY. Returns whether
    // anything was pasted so the caller can decide to swallow the event. The
    // selection is read live: the drag/click takeover below keeps an xterm
    // selection (coordinate-based, so it survives app repaints) alive until the
    // right-click reads it, so there is no need to cache it — and caching risks
    // pasting stale text after the user has cleared or replaced the selection.
    const writeSelectionToPty = (): boolean => {
      const text = selectedTextForTerminalContextPaste(container, term);
      if (text.length === 0) return false;
      const action = terminalPasteAction({
        text,
        hasImagePayload: false,
        normalizeUnicodeSpaces: normalizeTerminalUnicodeSpaces(),
      });
      if (action.kind === "pasteText") term.paste(action.text);
      term.focus();
      // Consume the selection: clear it so the next bare hover stops being
      // suppressed (see `onTerminalMouseMove`) and the app resumes tracking.
      term.clearSelection();
      return true;
    };

    const isMouseTrackingActive = (): boolean =>
      term.modes.mouseTrackingMode !== "none";

    // Left-drag-to-select inside a mouse-tracking TUI (claude, vim, grok).
    // Those apps enable mouse tracking, so xterm hands every left drag to the
    // app instead of selecting — that is why a plain drag selects nothing there
    // while it works in a normal shell. A native DOM selection is no help:
    // the app repaints constantly, and each repaint rebuilds the DOM rows and
    // destroys an in-progress browser selection. xterm's own selection is
    // coordinate based and survives repaints, so we drive *that*: a confirmed
    // drag is replayed to xterm with the platform force modifier set, which
    // makes xterm select even while mouse tracking is on
    // (`macOptionClickForcesSelection`). A press that produces no selected
    // text is replayed without the modifier so the app still receives the
    // click. Wheel is never touched, so scrolling still reaches the app.
    // Gated on the setting, so other apps are unaffected unless opted in.
    // The modifier xterm honors to force a selection while mouse tracking is on:
    // Option on macOS (with `macOptionClickForcesSelection`), Shift elsewhere.
    const forceSelectModifier: MouseEventInit = IS_MAC
      ? { altKey: true }
      : { shiftKey: true };
    // The real event's modifier keys, carried into every synthetic replay so a
    // modifier+click still reaches the app as such (SGR mouse reports encode
    // shift/meta/ctrl). Force-select replays layer `forceSelectModifier` on
    // top so the force key always wins.
    const eventModifiers = (e: MouseEvent): MouseEventInit => ({
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
    });
    let pendingLeftDrag: {
      x: number;
      y: number;
      modifiers: MouseEventInit;
      detail: number;
    } | null = null;
    let leftDragSelecting = false;
    let replayingMouse = false;
    // Paired with the press. Re-deciding on release drops the mouseup when a
    // link resolves late, and the tracking app keeps the button down.
    let withholdLinkClickFromApp = false;
    const linkClickScreen = (term as unknown as TerminalRenderInternals)._core
      ?.screenElement;

    // xterm splits its mouse listeners across two elements: the mouse protocol
    // and the selection service listen on the root, the linkifier listens on
    // the screen element below it. DOM events never travel downwards, so the
    // dispatch target picks the audience: the root reaches protocol and
    // selection, the screen element reaches those two (by bubbling) plus the
    // linkifier. A click replay must reach the linkifier or terminal links go
    // dead; a force-select replay must not, or selecting a link's text opens
    // it.
    const mouseReplayTarget = (audience: "app" | "app-and-links"): EventTarget => {
      const root = term.element ?? container;
      if (audience === "app") return root;
      return (
        (term as unknown as TerminalRenderInternals)._core?.screenElement ?? root
      );
    };

    const dispatchSyntheticMouse = (
      type: "mousedown" | "mouseup",
      x: number,
      y: number,
      extra: MouseEventInit,
      target: EventTarget,
    ) => {
      replayingMouse = true;
      try {
        target.dispatchEvent(
          new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            button: 0,
            detail: 1,
            clientX: x,
            clientY: y,
            view: container.ownerDocument.defaultView,
            ...extra,
          }),
        );
      } finally {
        replayingMouse = false;
      }
    };

    const replayTrackingClick = (start: {
      x: number;
      y: number;
      modifiers: MouseEventInit;
    }) => {
      if (term.hasSelection()) term.clearSelection();
      const target = mouseReplayTarget("app-and-links");
      dispatchSyntheticMouse(
        "mousedown",
        start.x,
        start.y,
        { ...start.modifiers, buttons: 1 },
        target,
      );
      dispatchSyntheticMouse(
        "mouseup",
        start.x,
        start.y,
        { ...start.modifiers, buttons: 0 },
        target,
      );
    };

    const onTerminalMouseDown = (e: MouseEvent) => {
      // A press that never crosses the screen must not inherit a withhold
      // from an earlier link click, or its release over the screen is swallowed.
      if (!linkClickScreen?.contains(e.target as Node)) {
        withholdLinkClickFromApp = false;
      }
      const pasteEnabled =
        useSettings.getState().settings.terminal.rightClickPasteSelection;

      // Right button: paste the selection. xterm clears the selection and
      // reports the click on the mousedown (which lands before `contextmenu`),
      // so the paste has to happen here, at capture phase, before xterm runs.
      // Always claim the click — `preventDefault` suppresses WebKit's native
      // right-click word-select (which otherwise flashes a selection on a plain
      // right-click); with a selection it pastes, without one it is a no-op.
      if (e.button === 2) {
        if (!pasteEnabled) return;
        writeSelectionToPty();
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }

      // Take the real left mousedown over: block it from xterm and the browser
      // so neither a stray mouse report nor a competing native selection
      // starts. The click/drag decision is made on the following move/up.
      if (
        e.button === 0 &&
        pasteEnabled &&
        !replayingMouse &&
        isMouseTrackingActive()
      ) {
        pendingLeftDrag = {
          x: e.clientX,
          y: e.clientY,
          modifiers: eventModifiers(e),
          detail: e.detail,
        };
        leftDragSelecting = false;
        e.preventDefault();
        e.stopImmediatePropagation();
        // Double/triple click: word/line select. Replay at once with the force
        // modifier and the same click count so xterm selects (xterm keys off
        // the event's `detail`); the real mouseup then flows through to
        // finalize it, just like a drag.
        if (e.detail >= 2) {
          leftDragSelecting = true;
          dispatchSyntheticMouse(
            "mousedown",
            e.clientX,
            e.clientY,
            {
              ...eventModifiers(e),
              ...forceSelectModifier,
              buttons: 1,
              detail: e.detail,
            },
            mouseReplayTarget("app"),
          );
        }
      }
    };
    container.addEventListener("mousedown", onTerminalMouseDown, true);

    const onTerminalMouseMove = (e: MouseEvent) => {
      // The button is already up. The screen listener missed the release
      // (often off-window), so the withhold must not apply to a later mouseup.
      if (e.buttons === 0) withholdLinkClickFromApp = false;
      if (!pendingLeftDrag) {
        // Bare hover *over this terminal* while a selection is shown: swallow
        // the motion report so a mouse-tracking app does not repaint and wipe
        // the (coordinate-based) xterm selection before the user can right-click
        // it. The `container.contains` guard keeps this document-level listener
        // from blocking hover on other panes when this terminal holds a
        // selection. Only meaningful when the gesture is enabled and the app is
        // tracking motion.
        if (
          e.buttons === 0 &&
          container.contains(e.target as Node) &&
          term.hasSelection() &&
          useSettings.getState().settings.terminal.rightClickPasteSelection &&
          isMouseTrackingActive()
        ) {
          e.stopImmediatePropagation();
        }
        return;
      }
      // The button is no longer down but our state is still pending — the real
      // mouseup fired outside the document (released off-window) and never
      // reached `onTerminalMouseUp`. Reset so we neither swallow motion nor
      // open a buttonless selection on the next move.
      if (e.buttons === 0) {
        pendingLeftDrag = null;
        leftDragSelecting = false;
        return;
      }
      if (leftDragSelecting) return;
      const moved =
        Math.abs(e.clientX - pendingLeftDrag.x) >
          TERMINAL_MOUSE_SELECT_THRESHOLD_PX ||
        Math.abs(e.clientY - pendingLeftDrag.y) >
          TERMINAL_MOUSE_SELECT_THRESHOLD_PX;
      if (!moved) {
        e.stopImmediatePropagation();
        return;
      }
      // Drag confirmed: open an xterm force-selection anchored at the press
      // point. Subsequent real moves are left alone so xterm extends it.
      leftDragSelecting = true;
      dispatchSyntheticMouse(
        "mousedown",
        pendingLeftDrag.x,
        pendingLeftDrag.y,
        {
          ...pendingLeftDrag.modifiers,
          ...forceSelectModifier,
          buttons: 1,
        },
        mouseReplayTarget("app"),
      );
    };
    const onTerminalMouseUp = (e: MouseEvent) => {
      if (!pendingLeftDrag) return;
      const start = pendingLeftDrag;
      pendingLeftDrag = null;
      if (leftDragSelecting) {
        // Let the real mouseup finalize xterm's selection, then keep it only
        // when it contains text (or was a multi-click word/line select).
        // Otherwise replay as a TUI click. A timer, not a microtask: this runs
        // in a capture-phase listener, and the browser drains microtasks
        // between listener callbacks, so a microtask replay would prime the
        // linkifier while the same mouseup is still bubbling toward it — the
        // link would then activate twice for one press.
        leftDragSelecting = false;
        // This mouseup finalizes the selection, and it still matches the
        // link xterm remembered from the previous press. Drop that press so
        // the passthrough does not open the link before the click replay.
        forgetTerminalLinkPress(term);
        window.setTimeout(() => {
          if (disposed) return;
          const action = terminalMouseTrackingReleaseAction({
            selecting: true,
            selectedTextLength: term.getSelection().length,
            clickCount: start.detail,
          });
          if (action === "keep-selection") return;
          replayTrackingClick(start);
        }, 0);
        return;
      }
      // No drag — a plain click. Swallow the real mouseup and replay without
      // the force modifier so xterm reports it to the app.
      e.stopImmediatePropagation();
      replayTrackingClick(start);
    };
    container.ownerDocument.addEventListener("mousemove", onTerminalMouseMove, true);
    container.ownerDocument.addEventListener("mouseup", onTerminalMouseUp, true);

    // The linkifier listens on the screen and opens the link on mouseup. The
    // mouse protocol listens on the terminal root above it. A tracking app
    // that also opens the URL would create a second browser tab, so a click
    // the terminal itself opens stops after the linkifier has seen it.
    const keepOpenedLinkClickFromApp = (event: MouseEvent) => {
      if (event.type === "mousedown") {
        withholdLinkClickFromApp = !terminalLinkClickShouldReachApp({
          mouseTracking: isMouseTrackingActive(),
          hasLink:
            event.button === 0 &&
            Boolean(
              (term as unknown as TerminalRenderInternals)._core?.linkifier
                ?.currentLink?.link,
            ),
          linkActivation,
          modifierHeld: modifierHeld(event),
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
        });
      }
      if (!withholdLinkClickFromApp) return;
      if (event.type === "mousedown") {
        event.preventDefault();
        term.focus();
      }
      event.stopPropagation();
      if (event.type === "mouseup") withholdLinkClickFromApp = false;
    };
    linkClickScreen?.addEventListener("mousedown", keepOpenedLinkClickFromApp);
    linkClickScreen?.addEventListener("mouseup", keepOpenedLinkClickFromApp);
    // Bubble, so a release on the screen still stops first. A release anywhere
    // else never reaches that listener and would leave the latch set.
    const releaseWithheldLinkClick = () => {
      withholdLinkClickFromApp = false;
    };
    container.ownerDocument.addEventListener(
      "mouseup",
      releaseWithheldLinkClick,
    );

    const onContextMenu = (e: MouseEvent) => {
      if (!useSettings.getState().settings.terminal.rightClickPasteSelection) {
        return;
      }
      // The paste already happened on the right-button mousedown; here we only
      // suppress the native context menu so it never appears over the terminal.
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    container.addEventListener("contextmenu", onContextMenu, true);

    const onTerminalPaste = (e: Event) => {
      const detail = (e as CustomEvent<TerminalPasteEventDetail>).detail;
      if (detail?.sessionId !== sessionId) return;
      void pasteNativeClipboard().catch((err: unknown) => {
        console.warn("[Terminal] native paste failed", err);
        showTranslatedErrorToast(
          "toasts.terminal.clipboardReadFailed",
          err,
        );
      });
    };
    window.addEventListener(TERMINAL_PASTE_EVENT, onTerminalPaste);

    const onDragOver = (e: DragEvent) => {
      if (
        !hasNativeFileDropData(e.dataTransfer)
      ) {
        return;
      }
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const onDrop = (e: DragEvent) => {
      const paths = extractNativeFileDropPaths(e.dataTransfer);
      if (paths.length === 0) return;
      e.preventDefault();
      sendUserInputToPty(
        paths
          .map((path) =>
            formatTerminalFileMention(path, cwd, {
              agentProvider: agentProviderRef.current,
            }),
          )
          .join(""),
      );
      term.focus();
    };
    container.addEventListener("dragover", onDragOver);
    container.addEventListener("drop", onDrop);

    // Swallow xterm's compositionstart/update/end. Its compositionend
    // handler re-emits the entire textarea contents on top of the
    // per-syllable PTY writes our `onInput` path already issued,
    // duplicating the composed phrase. Our `onInput` covers preview,
    // partial commits, and final commit through `commitComposition()`,
    // so xterm's path is pure duplication — on WKWebView. Everywhere else
    // xterm's path is the ONLY one that commits (see
    // `NATIVE_IME_COMPOSITION`), so the listeners stay off there.
    const swallowComposition = (e: Event) => {
      // `deleteCompositionText` deliberately leaves `composing` set, because
      // the commit still follows it. A composition that ends *without* one —
      // click-away, an IME switch, a cancelled run — would otherwise leave the
      // flag stuck, and `composing` also widens the `default:` input branch to
      // swallow unrelated input types. `insertFromComposition` always lands
      // before `compositionend`, so the commit has had its turn by now.
      if (e.type === "compositionend") {
        composing = false;
      }
      e.stopImmediatePropagation();
    };
    if (!NATIVE_IME_COMPOSITION) {
      container.addEventListener("compositionstart", swallowComposition, true);
      container.addEventListener("compositionupdate", swallowComposition, true);
      container.addEventListener("compositionend", swallowComposition, true);
    }

    let ptyReady = false;
    // A one-cell pulse only reaches the child when nothing else writes the
    // original size during the gap. Same-size TIOCSWINSZ is one SIGWINCH.
    let ptyResizeSuspended = false;
    let lastPtyResize:
      | {
          cols: number;
          rows: number;
          pixelWidth: number;
          pixelHeight: number;
        }
      | null = null;
    const currentPtySize = () => {
      const cols = term.cols;
      const rows = term.rows;
      const pixels = ptyPixelSize(cols, rows, terminalCellDims(term));
      return {
        cols,
        rows,
        pixelWidth: pixels.pixelWidth,
        pixelHeight: pixels.pixelHeight,
      };
    };
    const sendPtyResize = (
      force = false,
      size: {
        cols: number;
        rows: number;
        pixelWidth: number;
        pixelHeight: number;
      } = currentPtySize(),
    ) => {
      if (ptyResizeSuspended) return;
      if (!ptyReady || size.cols <= 0 || size.rows <= 0) return;
      if (
        !force &&
        lastPtyResize?.cols === size.cols &&
        lastPtyResize.rows === size.rows &&
        lastPtyResize.pixelWidth === size.pixelWidth &&
        lastPtyResize.pixelHeight === size.pixelHeight
      ) {
        return;
      }
      lastPtyResize = size;
      invoke("pty_resize", {
        sessionId,
        cols: size.cols,
        rows: size.rows,
        pixelWidth: size.pixelWidth,
        pixelHeight: size.pixelHeight,
      }).catch((err: unknown) => {
        if (
          lastPtyResize?.cols === size.cols &&
          lastPtyResize.rows === size.rows &&
          lastPtyResize.pixelWidth === size.pixelWidth &&
          lastPtyResize.pixelHeight === size.pixelHeight
        ) {
          lastPtyResize = null;
        }
        console.error("[Terminal] pty_resize failed", err);
      });
    };
    // Shrink by one cell, wait until the child can observe that size, then
    // restore. A pair of resizes with no gap is one SIGWINCH at the original
    // geometry, so an overlay TUI never redraws onto the new xterm. Other
    // resizes wait out that gap: a same-size write in the middle is the
    // original geometry again.
    const pulseRemountedPty = async () => {
      const size = currentPtySize();
      const pulse = sigwinchPulseSize(size);
      if (!pulse) {
        sendPtyResize(true, currentPtySize());
        return;
      }
      ptyResizeSuspended = true;
      let interrupted = false;
      try {
        try {
          await invoke("pty_resize", {
            sessionId,
            cols: pulse.cols,
            rows: pulse.rows,
            pixelWidth: pulse.pixelWidth,
            pixelHeight: pulse.pixelHeight,
          });
        } catch (err: unknown) {
          console.error("[Terminal] pty_resize failed", err);
        }
        if (disposed) {
          interrupted = true;
          return;
        }
        await new Promise<void>((resolve) => {
          window.setTimeout(resolve, SIGWINCH_PULSE_GAP_MS);
        });
        if (disposed) interrupted = true;
      } finally {
        ptyResizeSuspended = false;
      }
      if (interrupted || disposed) return;
      sendPtyResize(true, currentPtySize());
    };
    const syncViewportAndPtySize = () => {
      const fit = fitTerminalRef.current;
      if (!fit) return;
      repaintTerminalViewport({ container, fit, term });
      // Before a TUI starts, force one backend resize so commands launched
      // from an already-open shell see the current pane size. Once a TUI
      // owns the viewport (alt-screen or mouse tracking), skip same-size
      // SIGWINCH pulses — overlay TUIs such as `/usage show` redraw on
      // that pulse and can fail to paint.
      sendPtyResize(shouldForceCommandPtyResize(term));
    };
    const commandSizeSyncScheduler = createTerminalRepaintScheduler(
      syncViewportAndPtySize,
      120,
    );

    const inputDisposable = term.onData((data: string) => {
      // Mouse reports, focus events, and query replies also arrive through
      // onData but are terminal protocol chatter, not user input. Counting
      // them cancelled the deferred image paste whenever the pointer moved
      // over a mouse-tracking TUI (Claude/Codex/Grok emit motion reports
      // continuously), and the retry that finally survived attached the
      // image late — right after an unrelated gesture such as the
      // right-click selection paste.
      const protocolReply = isTerminalProtocolReply(data);
      if (!protocolReply) terminalInputVersion += 1;
      if (protocolReply) sendToPty(data);
      else sendUserInputToPty(data);
      if (data.includes("\r") || data.includes("\n")) {
        commandSizeSyncScheduler.schedule();
      }
    });

    // Re-anchor the composition preview to the cursor on every xterm render.
    // The cursor advances asynchronously after a commit (PTY echo → emit →
    // term.write); without this, the preview stays painted at the previous
    // cursor cell and visually appears one column to the left of the new
    // cursor until the user types again.
    // xterm fires render/scroll/cursor-move separately for the same repaint,
    // and each rebuild of the overlay measures the source row (a forced
    // layout). Coalesce them into one recompute per frame.
    let repositionPending = false;
    const repositionComposingNow = () => {
      repositionPending = false;
      if (
        disposed ||
        !compositionView ||
        !compositionView.classList.contains("active")
      ) {
        return;
      }
      syncComposing();
    };
    const repositionComposing = () => {
      // Row geometry only moves when xterm repaints or scrolls, which is
      // exactly what got us here — keystroke-driven rebuilds in between reuse
      // the measurements.
      invalidateTerminalLineTailCache(lineTailCache);
      if (repositionPending) return;
      if (!compositionView || !compositionView.classList.contains("active")) {
        return;
      }
      // A microtask, not a frame: xterm already fires these from inside its
      // own render callback, so deferring to the next frame would leave the
      // overlay a frame behind a scroll. This still collapses the
      // render/scroll/cursor-move burst for one repaint into a single pass.
      repositionPending = true;
      queueMicrotask(repositionComposingNow);
    };
    const renderDisposable = term.onRender(repositionComposing);
    // PTY output that arrives while the user is mid-composition can scroll
    // the viewport or move the prompt to a new row without producing an
    // `onRender` event whose painted region overlaps the cursor cell — the
    // overlay then stays pinned to the old screen coords and visually drifts
    // away from the live prompt. `onScroll` fires on viewport shifts and
    // `onCursorMove` fires when the shell redraws its prompt at a new row;
    // both feed the same recompute so the overlay tracks the cursor.
    const scrollDisposable = term.onScroll(repositionComposing);
    const cursorMoveDisposable = term.onCursorMove(repositionComposing);

    // Sticky-prompt detection. The banner above the terminal pins the
    // most recent user-prompt line found in xterm's rendered buffer
    // at-or-above the topmost-visible row. Detection is buffer-only —
    // a Cmd+K clear empties the buffer and the dispatch naturally
    // settles to `null`, hiding the banner without any side-channel
    // bookkeeping. Triggers:
    //   - scroll          (user navigates scrollback)
    //   - PTY output      (a new turn just landed)
    //   - terminal clear  (buffer wiped)
    // All three coalesce through a single rAF so a flurry of events
    // emits one buffer scan + one dispatch per animation frame.
    //
    // The Experiments → "Pin last user prompt" toggle short-circuits
    // every dispatch when off, AND emits a one-shot `null` so a banner
    // already showing from a prior render disappears immediately.
    let contextDispatchPending = false;
    let lastDispatchedContext: string | null | undefined = undefined;
    const dispatchContextPrompt = () => {
      contextDispatchPending = false;
      if (disposed) return;
      const enabled =
        useSettings.getState().settings.experiments.stickyPrompt;
      const next = enabled
        ? scanForContextPrompt(
            term.buffer.active,
            term.buffer.active.viewportY,
          )?.prompt ?? null
        : null;
      if (next === lastDispatchedContext) return;
      lastDispatchedContext = next;
      window.dispatchEvent(
        new CustomEvent<ContextPromptDetail>(CONTEXT_PROMPT_EVENT, {
          detail: { sessionId, prompt: next },
        }),
      );
    };
    const scheduleContextDispatch = () => {
      if (contextDispatchPending || disposed) return;
      contextDispatchPending = true;
      requestAnimationFrame(dispatchContextPrompt);
    };
    const conversationPositionDisposable = term.onScroll(
      setConversationNavigationFromY,
    );
    const contextScrollDisposable = term.onScroll(scheduleContextDispatch);
    const scrollbackStateDisposable = term.onScroll(syncScrolledBackState);
    const viewportElement =
      container.querySelector<HTMLElement>(".xterm-viewport");
    viewportElement?.addEventListener("scroll", syncScrolledBackState);
    syncScrolledBackState();
    // Initial dispatch so the banner reflects whatever was restored from
    // scrollback before the first scroll/output event fires.
    scheduleContextDispatch();
    // Toggle off mid-session must hide the banner without waiting for
    // the next scroll/output event; toggle back on rescans the buffer.
    const unsubStickyToggle = useSettings.subscribe((state, prev) => {
      if (
        state.settings.experiments.stickyPrompt !==
        prev.settings.experiments.stickyPrompt
      ) {
        scheduleContextDispatch();
      }
    });

    const onConversationNavRequested = (e: Event) => {
      const detail = (
        e as CustomEvent<{
          direction: ConversationNavigationDirection;
          sessionId: string;
        }>
      ).detail;
      if (!detail || detail.sessionId !== sessionId) return;
      if (!scrollToConversationPrompt(detail.direction)) return;
      e.preventDefault();
      scheduleContextDispatch();
      syncScrolledBackState();
    };
    window.addEventListener(
      TERMINAL_CONVERSATION_NAV_EVENT,
      onConversationNavRequested,
    );

    // Custom event hook so a global hotkey (Cmd+K) can clear THIS terminal
    // without needing a cross-component ref registry. The dispatcher passes
    // the target sessionId in `detail.sessionId`; terminals match against
    // their own to avoid clearing siblings.
    const onClearRequested = (e: Event) => {
      const detail = (e as CustomEvent<{ sessionId: string }>).detail;
      if (!detail || detail.sessionId !== sessionId) return;
      term.clear();
      term.write(MOUSE_PASTE_RESET_CSI);
      clearRememberedTerminalScrollback(sessionId);
      void api.ptyResetDecModes(sessionId).catch(() => {
        // Older daemons do not implement this RPC; xterm is already reset.
      });
      // Sticky-prompt banner watches the buffer for `> ` lines; after a
      // clear there are none, so explicitly schedule a dispatch so the
      // banner picks up the now-empty state without waiting for the
      // next scroll/output event.
      scheduleContextDispatch();
      // Also redraw the shell prompt so the user sees a clean state.
      sendToPty("\x0c");
    };
    window.addEventListener("acorn:terminal-clear", onClearRequested);

    const resizeDisposable = term.onResize(({ cols, rows }) => {
      const pixels = ptyPixelSize(cols, rows, terminalCellDims(term));
      sendPtyResize(false, {
        cols,
        rows,
        pixelWidth: pixels.pixelWidth,
        pixelHeight: pixels.pixelHeight,
      });
    });

    // Debounce resize-driven `fit()` + SIGWINCH. Without this, dragging the
    // pane divider fires ResizeObserver at ~60 Hz; each fit() emits a new
    // PTY size, the shell/TUI receives a flood of SIGWINCHes, and Claude
    // CLI in particular leaves stale prompt redraws stacked in scrollback.
    // 80ms after the last container resize is short enough to feel snappy
    // and long enough to coalesce a drag.
    let resizeTimer: number | null = null;
    const RESIZE_DEBOUNCE_MS = 80;
    const resizeObserver = new ResizeObserver(() => {
      if (resizeTimer !== null) {
        window.clearTimeout(resizeTimer);
      }
      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        try {
          fitWithCellMeasurements();
        } catch (err) {
          console.error("[Terminal] fit failed", err);
        }
      }, RESIZE_DEBOUNCE_MS);
    });
    resizeObserver.observe(container);

    let exited = false;
    let spawnInFlight = false;
    let spawnInFlightPromise: Promise<void> = Promise.resolve();
    // Snapshot of linked worktrees taken right before each PTY spawn. On exit
    // we re-fetch and compare when this spawn cycle carried an explicit
    // adoption intent, or when this session's own live cwd was observed inside
    // a fresh linked worktree. A repo-global "new worktree appeared" diff is
    // not enough evidence: another tab, agent, or external terminal may have
    // created it while this shell was idle.
    let worktreeSnapshot: Set<string> | null = null;
    let worktreeAdoptionIntent: WorktreeAdoptionIntent = { kind: "none" };
    // Restore after a failed drain re-enters `pendingTerminalInput`. The
    // subscribe below would otherwise retry the same live PTY in a loop.
    let restoringFailedQueue = false;

    async function writeQueuedCommand(queued: PendingTerminalInput) {
      if (disposed) {
        restoringFailedQueue = true;
        useAppStore.getState().restorePendingTerminalInput(sessionId, queued);
        restoringFailedQueue = false;
        return;
      }
      const payload = encodeStringToBase64(queued.command + "\r");
      try {
        await invoke("pty_write", { sessionId, data: payload });
      } catch (err) {
        restoringFailedQueue = true;
        const restored = useAppStore
          .getState()
          .restorePendingTerminalInput(sessionId, queued);
        restoringFailedQueue = false;
        console.error("[Terminal] pending pty_write failed", err);
        if (!disposed) {
          const retryDetail = restored
            ? " The command remains queued for the next terminal attach."
            : " A newer command is already queued for this session.";
          term.write(
            `\r\n${ANSI_RED}[acorn] Failed to run queued command: ${formatError(err)}${retryDetail}${ANSI_RESET}\r\n`,
          );
          showTranslatedErrorToast(
            "toasts.session.pendingCommandFailed",
            err,
          );
        }
        return;
      }
      if (queued.adoptWorktreeOnExit) {
        worktreeAdoptionIntent = { kind: "after-exit" };
      }
    }

    async function drainQueuedTerminalInput() {
      const queued = useAppStore
        .getState()
        .consumePendingTerminalInput(sessionId);
      if (!queued) return;
      await writeQueuedCommand(queued);
    }

    async function spawnPty() {
      if (disposed || spawnInFlight) return;
      const run = performSpawnPty();
      spawnInFlightPromise = run;
      await run;
    }

    async function performSpawnPty() {
      if (disposed || spawnInFlight) return;
      const session = useAppStore
        .getState()
        .sessions.find((candidate) => candidate.id === sessionId);
      if (session && isArchivedSession(session)) return;
      // A child killed from the outside (archive, crash, `pty_kill`) never
      // emits the DECRST for the modes it turned on, and this xterm outlives
      // the respawn — so the fresh shell would inherit the dead TUI's mouse
      // tracker and receive `\e[<35;…M` motion reports as keyboard input.
      // Reattach to a still-live PTY re-sends the real modes as a prelude
      // right after `pty_spawn`, so clearing here is safe in both cases.
      term.write(MOUSE_PASTE_RESET_CSI);
      spawnInFlight = true;
      try {
        ptyReady = false;
        lastPtyResize = null;
        observedLinkedWorktreePath = null;
        worktreeAdoptionIntent = { kind: "none" };
        worktreeSnapshot = null;
        // Capture the worktree set *before* the child can mutate it.
        // Failure here is non-fatal — without a snapshot we just lose
        // the adoption shortcut for this spawn cycle, and the press-Enter
        // path takes over as before.
        try {
          const before = await api.gitWorktrees(cwd);
          if (!disposed) worktreeSnapshot = new Set(before);
        } catch (err) {
          console.debug("[Terminal] worktree snapshot failed", err);
        }
        if (disposed) return;
        // Pass the post-fit xterm dimensions so the PTY starts in sync with
        // what the renderer will paint. Otherwise the PTY falls back to
        // 80x24 and zsh-autosuggestions / prompt redraws compute wrap
        // positions for a wider line than xterm renders, leaving the cursor
        // and echoed characters offset from where the shell believes they
        // are. The earlier `fit()`-driven `onResize` cannot fix this — it
        // fires before `pty_spawn` and `pty_resize` errors out with
        // "no pty for session".
        //
        // Sessions always drop into the selected native shell on the backend.
        const spawnSize = currentPtySize();
        const env: Record<string, string> = {};
        if (workspaceId) env.ACORN_WORKSPACE_ID = workspaceId;
        if (workspaceName) env.ACORN_WORKSPACE_NAME = workspaceName;
        if (workspacePath) env.ACORN_WORKSPACE_PATH = workspacePath;
        await invoke("pty_spawn", {
          sessionId,
          cwd,
          env,
          cols: spawnSize.cols,
          rows: spawnSize.rows,
          pixelWidth: spawnSize.pixelWidth,
          pixelHeight: spawnSize.pixelHeight,
          // Live daemon-backed attaches replay their raw ring as the source of
          // truth. Local snapshots are only restored for dead daemon sessions,
          // where there is no live ring to replay.
          replayScrollback: replayScrollbackOnSpawn,
          preserveScreen: preserveOverlayOnSpawn,
          outputToken: outputSubscriptionToken,
        });
        if (disposed) {
          // The scheduler reaps this promise if the mount epoch is still
          // current. Killing here would race a remount that already advanced
          // the epoch and is attaching to this same PTY.
          return;
        }
        ptyReady = true;
        lastPtyResize = spawnSize;
        commandSizeSyncScheduler.schedule();
        exited = false;
        // CommandRunDialog may have queued a one-shot command for this
        // session (e.g. `gh auth login` launched from the NoAccessBanner).
        // Drain the queue once the PTY is alive — the shell buffers the
        // bytes until its prompt is ready, so a small startup delay is
        // tolerable without coordinating with the prompt-ready signal.
        await drainQueuedTerminalInput();
      } catch (err) {
        if (!disposed) {
          term.write(
            `\r\n${ANSI_RED}[acorn] Failed to spawn pty: ${formatError(err)}${ANSI_RESET}\r\n`,
          );
        }
      } finally {
        spawnInFlight = false;
      }
    }

    // Resume can queue after this mount already drained an empty queue
    // (snapshot restore finishes, then the user clicks Resume). Drain
    // immediately when the PTY is live; respawn if this shell already
    // exited. An in-flight spawn still consumes the queue at the end.
    const unsubPendingInput = useAppStore.subscribe((state, prev) => {
      if (disposed || restoringFailedQueue) return;
      if (!state.pendingTerminalInput[sessionId]) return;
      if (prev.pendingTerminalInput[sessionId]) return;
      if (ptyReady) {
        void drainQueuedTerminalInput();
        return;
      }
      if (exited) void spawnPty();
    });

    const outputWriter = createTerminalOutputWriter({
      write: (bytes, onParsed) => {
        term.write(bytes, onParsed);
      },
      afterWrite: () => {
        if (disposed) return;
        if (isActiveRef.current) {
          // Hidden portal targets keep their xterm buffer current but do not
          // need DOM repaint work until TerminalHost moves them on-screen.
          // Full refresh stays on a short interval. Rebuilding every write
          // queues TUI pointer motion on WKWebView.
          streamingViewportRepaint.schedule();
        }
        // The sticky prompt is buffer-derived; keep it in sync with parsed
        // output even when the terminal was hidden during the write.
        scheduleContextDispatch();
      },
      isActive: () =>
        isActiveRef.current && !reduceOutputCadenceRef.current,
      isBackground: () =>
        isActiveRef.current && reduceOutputCadenceRef.current,
      backgroundDelayMs: () => backgroundOutputDelayMsRef.current,
    });
    outputWriterRef.current = outputWriter;
    // Set once this mount is being replaced because its output pipeline
    // died. Cleanup must not wait on a writer xterm will never call back.
    let replacingStalledMount = false;
    const xtermWriteBufferState = () => {
      const buffer = (
        term as unknown as {
          _core?: {
            _writeBuffer?: {
              _writeBuffer?: unknown[];
              _bufferOffset?: number;
              _pendingData?: number;
            };
          };
        }
      )._core?._writeBuffer;
      return {
        xtermQueued: buffer?._writeBuffer?.length ?? null,
        xtermOffset: buffer?._bufferOffset ?? null,
        xtermPendingBytes: buffer?._pendingData ?? null,
      };
    };
    // Rebuild this terminal and re-attach, the same way an evicted
    // off-screen terminal comes back. Nothing in place can revive an xterm
    // whose parse loop died.
    const remountStalledTerminal = async (reason: string) => {
      if (disposed || replacingStalledMount) return;
      const detail = {
        sessionId,
        reason,
        writerQueuedBytes: outputWriter.pendingBytes(),
        ...outputWriter.progress(),
        ...xtermWriteBufferState(),
      };
      // Remounting detaches the PTY. Only a daemon session survives that;
      // an in-process shell would be killed.
      let daemonAlive = false;
      try {
        daemonAlive = (await api.daemonListSessions()).some(
          (session) => session.id === sessionId && session.alive,
        );
      } catch {
        // Unknown counts as not daemon-backed.
      }
      if (disposed || replacingStalledMount) return;
      if (!daemonAlive) {
        logFrontendEvent("terminal.recovery-skipped", {
          ...detail,
          why: "not-daemon",
        });
        return;
      }
      if (!takeTerminalRecoveryBudget(sessionId)) {
        logFrontendEvent("terminal.recovery-skipped", {
          ...detail,
          why: "budget",
        });
        return;
      }
      replacingStalledMount = true;
      logFrontendEvent("terminal.remount", detail);
      // The new xterm opens unfocused. Keystrokes typed into the frozen view
      // would otherwise be dropped until the user clicks.
      if (container.contains(document.activeElement)) {
        rememberTerminalFocus(sessionId);
      }
      markTerminalSnapshotStale(sessionId);
      markTerminalDetaching(sessionId);
      setMountGeneration((generation) => generation + 1);
    };
    const outputStall = createOutputStallDetector();
    const outputStallTimer = window.setInterval(() => {
      if (disposed || replacingStalledMount) return;
      const stalled = outputStall.tick({
        ...outputWriter.progress(),
        visible: document.visibilityState === "visible",
      });
      if (stalled) void remountStalledTerminal("output-stalled");
    }, 1000);
    // Reset the emulator in place and ask the foreground process to redraw.
    // A PTY exit with the restart prompt disabled removes a worktree-backed
    // session, so this path never kills or respawns the shell. The DEC
    // tracker stays intact: clearing it makes the next attach replay an
    // overlay ring instead of waiting for SIGWINCH.
    let refreshInFlight = false;
    const refreshMountedTerminal = async () => {
      // A chunk lost on the current channel holds back every later one, so
      // nothing below would ever paint. Swapping first also lands the redraw
      // on the new channel.
      try {
        await subscribeOutputChannel();
      } catch (err) {
        console.warn("[Terminal] output resubscribe failed", err);
      }
      if (disposed) return;
      outputWriter.discardPending();
      // A dead xterm never drains, and nothing below could paint on it.
      // Rebuild the terminal instead.
      const drained = await settlesWithin(
        outputWriter.whenIdle(),
        OUTPUT_DRAIN_TIMEOUT_MS,
      );
      if (disposed) return;
      if (!drained) {
        await remountStalledTerminal("refresh-drain-timeout");
        return;
      }
      // Read after the drain: output parsed while resubscribing (a TUI
      // leaving the alt screen) must not be undone by the restore below.
      const redraw = terminalRefreshRedraw(term);
      const modes = snapshotTerminalRefreshModes(term);
      logFrontendEvent("terminal.refresh", {
        sessionId,
        redraw,
        ptyReady,
        alternateScreen: modes.alternateScreen,
        mouseTrackingMode: modes.mouseTrackingMode,
      });
      hideLinkTooltip(true);
      term.reset();
      // `reset()` does not pass ESC c through the parser, so the cursor
      // override attribute would otherwise stay on.
      setCursorApplicationOverride(false);
      const restore = terminalRefreshRestoreSequence(modes);
      if (restore) {
        await new Promise<void>((resolve) => {
          term.write(restore, resolve);
        });
      }
      if (disposed) return;
      clearRememberedTerminalScrollback(sessionId);
      scheduleContextDispatch();
      scheduleScrollbackSave();
      if (!ptyReady) return;
      if (redraw === "form-feed") {
        sendToPty("\x0c");
        return;
      }
      await pulseRemountedPty();
    };
    const onRefreshRequested = (event: Event) => {
      const detail = (event as CustomEvent<TerminalRefreshDetail>).detail;
      if (!detail || detail.sessionId !== sessionId) return;
      event.preventDefault();
      if (refreshInFlight) return;
      refreshInFlight = true;
      void refreshMountedTerminal().finally(() => {
        refreshInFlight = false;
      });
    };
    window.addEventListener(TERMINAL_REFRESH_EVENT, onRefreshRequested);
    const waitForOutputWriterIdleBeforeSave = async () => {
      await outputWriter.whenIdle();
    };

    // React StrictMode in dev runs effects twice (mount → cleanup → mount).
    // Without per-await `disposed` guards, the first IIFE keeps progressing
    // after its cleanup has run, and ends up issuing `pty_spawn` for a
    // session whose UI (term, listeners) was already torn down. Combined
    // with the second mount's IIFE issuing its own spawn, two real PTY
    // children get forked for the same session id; the backend insert
    // collision then orphans one PTY, which exits and triggers the second
    // PTY to also exit (zsh prints "Saving session..." twice). Guard every
    // await resumption point so a disposed mount short-circuits cleanly.
    const folderPermissionOutputDetector =
      createFolderPermissionOutputDetector();
    // `?1049h` clears the alt buffer and homes the cursor. While a restored
    // overlay frame is being painted, a leading alt-screen enter in this
    // burst is dropped so it cannot wipe that frame. The rest of the chunk
    // (mouse and paste modes, or a redraw) still applies.
    let stripAltScreenEnter = false;
    const handlePtyOutput = (bytes: Uint8Array) => {
      const output = stripAltScreenEnter
        ? withoutAltScreenEnterPrefix(bytes)
        : bytes;
      if (output.byteLength === 0) return;
      outputWriter.enqueue(output);
      if (
        !applicationOwnsWheel(term) &&
        folderPermissionOutputDetector.push(output)
      ) {
        window.dispatchEvent(new Event(FOLDER_PERMISSION_RECHECK_EVENT));
      }
      // Output is queued for the buffer — schedule a debounced save so the new
      // content reaches disk ~1s after activity ends.
      scheduleScrollbackSave();
      // Agents can create a worktree and chdir a descendant process without
      // triggering our shell's OSC 7 prompt hook. Probe the live descendant
      // cwd on output bursts so exit adoption stays tied to this session.
      scheduleLiveCwdProbe();
    };
    let outputSubscriptionToken: number | null = null;
    let outputChannel: PtyOutputChannel | null = null;
    const releaseOutputChannel = (channel: PtyOutputChannel, token: number) => {
      invoke("pty_unsubscribe_output", { sessionId, token })
        .catch(() => {
          // best effort
        })
        .finally(() => channel.dispose());
    };
    // Each call replaces this session's Rust-side subscription. Refresh calls
    // it again so a channel that lost a chunk is swapped out in place.
    const subscribeOutputChannel = async () => {
      const channel = createPtyOutputChannel(
        (payload) => {
          if (disposed) return;
          try {
            handlePtyOutput(decodePtyChannelPayload(payload));
          } catch (err) {
            console.error("[Terminal] decode channel payload failed", err);
          }
        },
        {
          // The dropped bytes are gone; a TUI repaints the whole frame on
          // SIGWINCH, which covers whatever they would have drawn.
          onGap: () => {
            logFrontendEvent("terminal.output-gap", { sessionId });
            if (!disposed && ptyReady) void pulseRemountedPty();
          },
        },
      );
      let token: number;
      try {
        token = await invoke<number>("pty_subscribe_output", {
          sessionId,
          channel,
        });
      } catch (err) {
        channel.dispose();
        throw err;
      }
      const previous = outputChannel;
      const previousToken = outputSubscriptionToken;
      outputSubscriptionToken = token;
      if (disposed) {
        releaseOutputChannel(channel, token);
        return;
      }
      outputChannel = channel;
      if (previous && previousToken !== null) {
        releaseOutputChannel(previous, previousToken);
      }
    };
    unlistenFns.push(() => {
      if (outputChannel && outputSubscriptionToken !== null) {
        releaseOutputChannel(outputChannel, outputSubscriptionToken);
      }
      outputChannel = null;
    });

    (async () => {
      try {
        await subscribeOutputChannel();
        if (disposed) return;

        const unlistenOutput = await listen<PtyOutputPayload>(
          `pty:output:${sessionId}`,
          (event) => {
            if (disposed) return;
            try {
              handlePtyOutput(decodeBase64ToBytes(event.payload.data));
            } catch (err) {
              console.error("[Terminal] decode payload failed", err);
            }
          },
        );
        if (disposed) {
          unlistenOutput();
          return;
        }
        unlistenFns.push(unlistenOutput);

        const unlistenExit = await listen(`pty:exit:${sessionId}`, () => {
          if (disposed) return;
          ptyReady = false;
          lastPtyResize = null;
          // Adopt only when Acorn queued an explicit worktree command, or
          // when this terminal itself was observed running inside a fresh
          // linked worktree. Plain user `exit` must not adopt unrelated
          // worktrees created elsewhere in the same repo.
          void (async () => {
            let adoptedPath: string | null = null;
            try {
              const current = await api.gitWorktrees(cwd);
              if (disposed) return;
              if (worktreeSnapshot) {
                adoptedPath = chooseWorktreeToAdoptAfterExit({
                  before: [...worktreeSnapshot],
                  after: current,
                  intent: worktreeAdoptionIntent,
                  observedLinkedWorktreePath,
                });
              }
            } catch (err) {
              console.warn(
                "[Terminal] worktree adoption check failed",
                err,
              );
            }
            if (disposed) return;
            worktreeAdoptionIntent = { kind: "none" };
            const session =
              useAppStore
                .getState()
                .sessions.find((candidate) => candidate.id === sessionId) ??
              null;
            if (session && isArchivedSession(session)) return;
            if (adoptedPath) {
              const name = adoptedPath.split("/").pop() || adoptedPath;
              await useAppStore
                .getState()
                .adoptSessionWorktree(sessionId, adoptedPath);
              const error = useAppStore.getState().consumeError();
              if (error) {
                showTranslatedErrorToast(
                  "toasts.session.worktreeAdoptFailed",
                  error,
                );
              } else {
                showTranslatedToast("toasts.session.worktreeAdopted", { name });
              }
              // The store now holds the new worktree_path; TerminalHost
              // re-renders with the updated cwd prop, this entire effect
              // tears down via cleanup, and a fresh mount spawns the PTY
              // inside the new worktree. We deliberately do *not* mark
              // `exited` or write the press-Enter prompt — that would
              // briefly flash on the way out.
              return;
            }
            // When the restart prompt is disabled, drop ordinary sessions
            // immediately, but route worktree-backed sessions through the same
            // removal policy as tab close.
            if (
              !useSettings.getState().settings.sessions.showRestartPromptOnExit
            ) {
              exited = true;
              const store = useAppStore.getState();
              const session =
                store.sessions.find((candidate) => candidate.id === sessionId) ??
                null;
              if (session && isArchivedSession(session)) return;
              if (session && hasRecordedWorktree(session)) {
                store.requestRemoveSession(sessionId);
              } else {
                void store.removeSession(sessionId, false).then((outcome) => {
                  showStoreResultToast(
                    null,
                    "toasts.session.removeFailed",
                    outcome,
                  );
                });
              }
              return;
            }
            exited = true;
            term.write(
              `\r\n${ANSI_DIM}[process exited — press Enter to restart]${ANSI_RESET}\r\n`,
            );
          })();
        });
        if (disposed) {
          unlistenExit();
          return;
        }
        unlistenFns.push(unlistenExit);
      } catch (err) {
        if (!disposed) {
          term.write(
            `\r\n${ANSI_RED}[acorn] Failed to attach pty listeners: ${formatError(err)}${ANSI_RESET}\r\n`,
          );
        }
        return;
      }

      if (disposed) return;

      // Intercept Enter while exited to respawn the same session in-place.
      const restartDisposable = term.onKey(({ domEvent }) => {
        if (!exited) return;
        if (domEvent.key !== "Enter") return;
        exited = true; // belt-and-braces; cleared inside spawnPty on success
        domEvent.preventDefault();
        domEvent.stopPropagation();
        term.clear();
        term.writeln(`${ANSI_DIM}[restarting...]${ANSI_RESET}`);
        void spawnPty();
      });
      unlistenFns.push(() => restartDisposable.dispose());

      // A live shell replays the daemon ring. A live overlay does not: that
      // ring is cursor-addressed, and the attach prelude's alt-screen enter
      // clears the new xterm and homes the cursor. The serialized snapshot
      // is painted after attach instead, which puts the input cursor back
      // on the TUI's prompt.
      try {
        const daemonSessions = await api.daemonListSessions();
        if (disposed) return;
        daemonSessionAliveAtMount = assumeDaemonAliveForRestore({
          listedAlive: daemonSessions.some(
            (session) => session.id === sessionId && session.alive,
          ),
          listFailed: false,
          daemonEnabled: isDaemonEnabledFromStorage(),
        });
      } catch {
        daemonSessionAliveAtMount = assumeDaemonAliveForRestore({
          listedAlive: false,
          listFailed: true,
          daemonEnabled: isDaemonEnabledFromStorage(),
        });
      }

      // Dead sessions restore the snapshot before spawn, then leave the alt
      // screen so the new shell prompt is visible. A live overlay keeps the
      // snapshot until after attach: `?1049h` in the prelude would wipe it.
      try {
        const saved = await invoke<string | null>("scrollback_load", {
          sessionId,
        });
        if (disposed) return;
        const snapshotStale = consumeTerminalSnapshotStale(sessionId);
        const handoff = snapshotStale
          ? null
          : rememberedTerminalScrollback(sessionId);
        const restorePlan = planTerminalRestore({
          daemonAlive: daemonSessionAliveAtMount,
          handoff,
          disk: snapshotStale ? null : saved,
        });
        replayScrollbackOnSpawn = restorePlan.replayScrollback;
        preserveOverlayOnSpawn = false;
        overlaySnapshotToPaint = null;
        const restored = restorePlan.snapshot
          ? stripRestoreMarkers(restorePlan.snapshot)
          : "";
        const canRestore =
          restorePlan.source !== null &&
          Boolean(restored) &&
          shouldRestoreScrollback(restored);
        if (canRestore && restorePlan.preserveOverlay) {
          overlaySnapshotToPaint = restored;
          preserveOverlayOnSpawn = true;
        } else if (restorePlan.preserveOverlay) {
          // Nothing paintable. Replay the ring and let the prelude open
          // the alt screen so a SIGWINCH redraw has somewhere to land.
          replayScrollbackOnSpawn = true;
        }
        if (canRestore && !restorePlan.preserveOverlay) {
          // Each step is awaited individually so the restored snapshot,
          // terminal-mode resets, and the new shell's first prompt cannot
          // interleave inside xterm's parser queue. Strict serial drain
          // keeps the post-restore cursor position deterministic.
          const writeAndDrain = (data: string): Promise<void> =>
            new Promise<void>((resolve) => term.write(data, resolve));

          await writeAndDrain(restored);
          if (disposed) return;
          // Only exit alt-screen if the snapshot actually left us in it
          // — issuing `\x1b[?1049l` from the normal buffer pushes the
          // alt buffer's contents into the normal buffer's scrollback,
          // doubling the apparent history.
          if (term.buffer.active.type === "alternate") {
            await writeAndDrain("\x1b[?1049l");
            if (disposed) return;
          }
          // Targeted mode resets. We deliberately skip DECSTR (`\x1b[!p`)
          // because its soft-reset coverage in xterm.js leaves
          // bracketed-paste and mouse-tracking modes untouched — and
          // those are exactly the modes a stale snapshot can leave
          // enabled (zsh enables `?2004` per prompt; vim/claude enable
          // `?1000`–`?1006`). When the new shell inherits an unexpected
          // tracker, paste arrives wrapped in `\e[200~ … \e[201~` and
          // mouse clicks emit escape sequences instead of focusing the
          // pane — both of which read as "input is broken" to the user.
          // Listing each mode explicitly makes the post-restore state
          // deterministic regardless of what the snapshot ended in.
          const RESETS =
            "\x1b[r" + // DECSTBM full-screen scroll region
            "\x1b[?7h" + // DECAWM auto-wrap on
            "\x1b[?25h" + // DECTCEM cursor visible
            "\x1b[0 q" + // DECSCUSR cursor back to the user default
            MOUSE_PASTE_RESET_CSI +
            "\r"; // park cursor at column 0
          await writeAndDrain(RESETS);
          if (disposed) return;
          // Leave room for the new shell prompt without adding a visible
          // restore banner to the terminal history.
          await writeAndDrain("\r\n");
          if (disposed) return;
        }
        // A missing snapshot is a successful load. Any other failure leaves
        // this gate closed for the lifetime of the mount so later PTY output
        // cannot overwrite bytes that Acorn never managed to restore.
        savesAllowed = true;
      } catch (err) {
        console.warn("[Terminal] scrollback_load failed", err);
        if (!disposed) {
          showTranslatedErrorToast(
            "toasts.session.scrollbackLoadFailed",
            err,
          );
        }
      }

      if (disposed) return;
      // The attach prelude can arrive before `pty_spawn` resolves. Keep
      // dropping a leading alt-screen enter until the saved frame is on
      // screen and the redraw pulse has finished.
      stripAltScreenEnter = preserveOverlayOnSpawn;
      try {
        await spawnPty();
        // A failed spawn already wrote the error on this xterm. Painting the
        // overlay afterwards would cover that banner, and a resize pulse
        // has no PTY to reach.
        if (!disposed && ptyReady && overlaySnapshotToPaint) {
          // Drain the prelude before the snapshot. Unparsed cursor moves
          // still queued after it would land on the restored frame.
          await outputWriter.whenIdle();
          if (!disposed) {
            outputWriter.discardPending();
            await new Promise<void>((resolve) => {
              term.write(overlaySnapshotToPaint ?? "", resolve);
            });
          }
        }
        if (
          !disposed &&
          ptyReady &&
          (daemonSessionAliveAtMount || overlaySnapshotToPaint)
        ) {
          await pulseRemountedPty();
        }
      } finally {
        stripAltScreenEnter = false;
      }

      const unsubArchiveResume = useAppStore.subscribe((state, prev) => {
        const current = state.sessions.find(
          (candidate) => candidate.id === sessionId,
        );
        const previous = prev.sessions.find(
          (candidate) => candidate.id === sessionId,
        );
        if (!current || !previous) return;
        if (isArchivedSession(previous) && !isArchivedSession(current)) {
          void spawnPty();
        }
      });
      unlistenFns.push(unsubArchiveResume);
    })();

    // Scrollback persistence is event-driven, not periodic:
    //
    //   - Each chunk of PTY output schedules a debounced save 1s later
    //     (`scheduleScrollbackSave`, called from the `pty:output` listener
    //     above). A burst of output coalesces into one save 1s after the
    //     burst ends, so a long-running `claude` stream or `ls -R` does
    //     not pin the disk.
    //   - The App-level `onCloseRequested` handler awaits a final flush
    //     of every live terminal via `registerScrollbackFlusher`, so a
    //     normal app quit never loses data even if a save is in flight.
    //
    // The previous 10s polling interval was a magic-number fallback for
    // both lossy quits and idle preservation; the close-time flush makes
    // it redundant. Hard kill (kill -9, OS crash) loses at most the
    // ~1s debounce window of unsaved output; that is the cost we accept
    // in exchange for not constantly serialising idle buffers.
    const SCROLLBACK_MAX_ROWS = 2000;
    const persistScrollbackAsync = async (options?: {
      force?: boolean;
      skipOutputDrain?: boolean;
    }) => {
      // `savesAllowed` flips true only after the initial scrollback_load
      // succeeds. Skipping the save until then prevents a still-empty
      // buffer from clobbering the persisted scrollback during the
      // StrictMode mount → cleanup → mount cycle.
      if ((!options?.force && disposed) || !savesAllowed) return;
      try {
        if (!options?.skipOutputDrain) {
          await waitForOutputWriterIdleBeforeSave();
        }
        if ((!options?.force && disposed) || !savesAllowed) return;
        const data = serializeAddon.serialize({
          scrollback: SCROLLBACK_MAX_ROWS,
        });
        const prepared = rememberTerminalScrollback(sessionId, data);
        await invoke("scrollback_save", {
          sessionId,
          data: prepared,
        });
      } catch (err) {
        console.warn("[Terminal] scrollback_save failed", err);
      }
    };
    const unregisterScrollbackFlusher = registerScrollbackFlusher(
      sessionId,
      persistScrollbackAsync,
    );
    let terminalResourcesDisposed = false;
    const disposeTerminalResources = () => {
      if (terminalResourcesDisposed) return;
      terminalResourcesDisposed = true;
      if (outputWriterRef.current === outputWriter) {
        outputWriterRef.current = null;
      }
      unpatchMouseCoordinateScale();
      unpatchWheelScroll();
      try { webLinksDisposable?.dispose(); } catch { /* ignore */ }
      webLinksDisposable = null;
      try { fileLinksDisposable?.dispose(); } catch { /* ignore */ }
      fileLinksDisposable = null;
      try { cursorStyleParserDisposable.dispose(); } catch { /* ignore */ }
      try { cursorSoftResetParserDisposable.dispose(); } catch { /* ignore */ }
      try { cursorFullResetParserDisposable.dispose(); } catch { /* ignore */ }
      container.removeAttribute("data-acorn-cursor-application-override");
      container.classList.remove(COMPOSING_CLASS);
      clearPendingCommit();
      repositionPending = false;
      try { fitAddon.dispose(); } catch { /* ignore */ }
      try { serializeAddon.dispose(); } catch { /* ignore */ }
      try {
        term.dispose();
      } catch (err) {
        // A terminal whose parser died can fail mid-dispose. Its element must
        // still leave the container, or the next mount opens beside it.
        term.element?.remove();
        logFrontendEvent("terminal.dispose-failed", {
          sessionId,
          message: String(err),
        });
      }
      termRef.current = null;
      fitRef.current = null;
      fitTerminalRef.current = null;
    };

    return () => {
      disposed = true;
      void api.flushPtyWrite(sessionId);
      const detachingForReuse = consumeTerminalDetaching(sessionId);
      unsubPendingInput();
      unsubSettings();
      hideLinkTooltip(true);
      if (themeFrame !== null) {
        cancelAnimationFrame(themeFrame);
        themeFrame = null;
      }
      unregisterScrollbackFlusher();
      if (scrollbackSaveTimer !== null) {
        window.clearTimeout(scrollbackSaveTimer);
        scrollbackSaveTimer = null;
      }
      // A stalled mount's writer never drains, and its buffer is the frozen
      // frame. Dispose now; the remount repaints from the daemon.
      const drainAndPersistBeforeDispose =
        detachingForReuse && !replacingStalledMount;
      if (!drainAndPersistBeforeDispose) {
        outputWriter.dispose();
      }
      streamingViewportRepaint.dispose();
      window.clearInterval(outputStallTimer);
      cancelLinkTooltipHide();
      if (resizeTimer !== null) {
        window.clearTimeout(resizeTimer);
        resizeTimer = null;
      }
      if (normalizedSpaceKeypressTimer !== null) {
        window.clearTimeout(normalizedSpaceKeypressTimer);
        normalizedSpaceKeypressTimer = null;
      }
      resizeObserver.disconnect();
      commandSizeSyncScheduler.dispose();
      container.removeEventListener("input", onInput, true);
      container.removeEventListener("keydown", onKeydown, true);
      container.removeEventListener("keypress", onKeypress, true);
      container.removeEventListener("paste", onPaste, true);
      container.removeEventListener("mousedown", onTerminalMouseDown, true);
      container.ownerDocument.removeEventListener(
        "mousemove",
        onTerminalMouseMove,
        true,
      );
      container.ownerDocument.removeEventListener(
        "mouseup",
        onTerminalMouseUp,
        true,
      );
      linkClickScreen?.removeEventListener(
        "mousedown",
        keepOpenedLinkClickFromApp,
      );
      linkClickScreen?.removeEventListener(
        "mouseup",
        keepOpenedLinkClickFromApp,
      );
      container.ownerDocument.removeEventListener(
        "mouseup",
        releaseWithheldLinkClick,
      );
      container.removeEventListener("contextmenu", onContextMenu, true);
      window.removeEventListener(TERMINAL_PASTE_EVENT, onTerminalPaste);
      container.removeEventListener("dragover", onDragOver);
      container.removeEventListener("drop", onDrop);
      container.removeEventListener("compositionstart", swallowComposition, true);
      container.removeEventListener("compositionupdate", swallowComposition, true);
      container.removeEventListener("compositionend", swallowComposition, true);
      window.removeEventListener("acorn:terminal-clear", onClearRequested);
      window.removeEventListener(TERMINAL_REFRESH_EVENT, onRefreshRequested);
      inputDisposable.dispose();
      renderDisposable.dispose();
      scrollDisposable.dispose();
      cursorMoveDisposable.dispose();
      contextScrollDisposable.dispose();
      conversationPositionDisposable.dispose();
      scrollbackStateDisposable.dispose();
      viewportElement?.removeEventListener("scroll", syncScrolledBackState);
      unsubStickyToggle();
      window.removeEventListener(
        TERMINAL_CONVERSATION_NAV_EVENT,
        onConversationNavRequested,
      );
      resizeDisposable.dispose();
      if (liveCwdProbeTimer !== null) {
        window.clearTimeout(liveCwdProbeTimer);
      }
      if (imagePasteFallbackTimer !== null) {
        window.clearTimeout(imagePasteFallbackTimer);
      }
      if (consumeBrowserPasteFromCtrlVTimer !== null) {
        window.clearTimeout(consumeBrowserPasteFromCtrlVTimer);
      }
      imagePasteFallbackSerial += 1;
      for (const off of unlistenFns) {
        try { off(); } catch { /* ignore */ }
      }
      scheduleTerminalPtyDisposal(sessionId, mountEpoch, () => {
        if (detachingForReuse) {
          // Evicted for memory, not deleted: detach so the daemon keeps the
          // shell + scrollback ring alive and a later remount re-attaches and
          // replays it. If the backend reports the session was not daemon-backed
          // (and therefore cannot be re-attached), fall back to a kill rather
          // than strand a headless in-process shell.
          invoke<boolean>("pty_detach", {
            sessionId,
            outputToken: outputSubscriptionToken,
          })
            .then((detached) => {
              if (!detached) return invoke("pty_kill", { sessionId });
            })
            .catch(() => {
              // best effort
            });
        } else {
          invoke("pty_kill", { sessionId }).catch(() => {
            // Backend may not implement pty_kill yet — safe to ignore.
          });
        }
      }, spawnInFlightPromise);
      if (drainAndPersistBeforeDispose) {
        // A resident-limit eviction can unmount the terminal less than one
        // debounce window after the latest output. Keep xterm and the
        // serializer alive long enough to parse queued bytes, then persist the
        // resulting buffer before releasing the frontend terminal resources.
        void (async () => {
          try {
            // A frozen terminal never drains. Bound the wait so it is still
            // disposed, and keep its frozen frame from being restored.
            if (
              await settlesWithin(
                outputWriter.drainAndDispose(),
                OUTPUT_DRAIN_TIMEOUT_MS,
              )
            ) {
              await persistScrollbackAsync({
                force: true,
                skipOutputDrain: true,
              });
            } else {
              outputWriter.dispose();
              markTerminalSnapshotStale(sessionId);
            }
          } finally {
            disposeTerminalResources();
          }
        })();
      } else {
        disposeTerminalResources();
      }
    };
  }, [sessionId, repoPath, cwd, mountGeneration]);

  useEffect(() => {
    const term = termRef.current;
    // xterm re-injects a terminal's stylesheets on every option write, which
    // makes the browser restyle the whole document. A hidden terminal shows
    // no cursor, so its option waits until the terminal is on screen; a tab
    // switch inside one pane then writes nothing at all.
    if (!term || !isActive || term.options.cursorBlink === isFocusedPane) {
      return;
    }
    term.options.cursorBlink = isFocusedPane;
    try {
      term.refresh(0, term.rows - 1);
    } catch {
      // ignore
    }
  }, [isActive, isFocusedPane]);

  // Steal keyboard focus for newly created sessions so the user can type
  // immediately after Cmd+T (or any other creation path). Store dispatches
  // `acorn:focus-session` after rAF so the slot has reattached to its pane
  // body before we call `term.focus()`.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ sessionId: string }>).detail;
      if (!detail || detail.sessionId !== sessionId) return;
      clearTerminalFocus(sessionId);
      termRef.current?.focus();
    };
    window.addEventListener("acorn:focus-session", handler);
    return () => window.removeEventListener("acorn:focus-session", handler);
  }, [sessionId]);

  useEffect(() => {
    if (!isActive || !autoFocusOnActive) return;
    const focus = () => termRef.current?.focus();
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const frame = requestAnimationFrame(() => {
      focus();
      timeout = setTimeout(focus, 0);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (timeout !== null) clearTimeout(timeout);
    };
  }, [autoFocusOnActive, isActive, sessionId]);

  // When this terminal is hidden behind another tab in the same pane and
  // then made visible again, the DOM renderer may not have repainted while
  // CSS visibility was `hidden`. Force a fit + full-buffer refresh so the
  // visible rows show what's currently in the scrollback.
  //
  // We fire the refresh at three points to cover different layout/paint
  // race windows we've observed:
  //   1. Synchronously after the visibility flip.
  //   2. After the next animation frame (post-style-recalc).
  //   3. After a short timeout (covers cases where the webview defers paint).
  // We also poke the container's `offsetHeight` to force a reflow before
  // each refresh so xterm's row geometry is up to date.
  useEffect(() => {
    if (!isActive) return;
    const refresh = () => {
      const term = termRef.current;
      const fit = fitTerminalRef.current;
      const container = containerRef.current;
      if (!term || !fit || !container) return;
      repaintTerminalViewport({
        container,
        fit,
        term,
        scrollToBottom: true,
      });
    };

    const scheduler = createTerminalRepaintScheduler(refresh);
    scheduler.schedule();
    return scheduler.dispose;
  }, [isActive]);

  // WKWebView can defer paints while the app window is not focused. App-level
  // scale changes also adjust the transformed coordinate space around xterm.
  // Force the same layout + full-row repaint used for tab activation, without
  // scrolling the user's viewport.
  useEffect(() => {
    if (!isActive) return;

    const refresh = () => {
      const term = termRef.current;
      const fit = fitTerminalRef.current;
      const container = containerRef.current;
      if (!term || !fit || !container) return;
      repaintTerminalViewport({ container, fit, term });
    };
    const scheduler = createTerminalRepaintScheduler(refresh);
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") return;
      scheduler.schedule();
    };
    const onUiScaleChanged = () => {
      setLinkTooltip(null);
      scheduler.schedule();
    };

    window.addEventListener("focus", scheduler.schedule);
    window.addEventListener(UI_SCALE_CHANGED_EVENT, onUiScaleChanged);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("focus", scheduler.schedule);
      window.removeEventListener(UI_SCALE_CHANGED_EVENT, onUiScaleChanged);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      scheduler.dispose();
    };
  }, [isActive]);

  // Switching between in-app tabs keeps the window focused and does not always
  // toggle `isActive`, so neither repaint effect above fires when a hidden
  // terminal (background tab, kanban view, split/merge remount) scrolls back on
  // screen. Watch real on-screen visibility so the buffer is rebuilt the moment
  // the element regains a layout box, instead of staying blank until the user
  // scrolls or clicks.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const refresh = () => {
      const term = termRef.current;
      const fit = fitTerminalRef.current;
      const el = containerRef.current;
      if (!term || !fit || !el) return;
      repaintTerminalViewport({ container: el, fit, term });
    };
    const observer = createTerminalVisibilityRepaintObserver(
      container,
      refresh,
    );
    return observer.dispose;
  }, []);

  // FitAddon subtracts padding from xterm.element, not its parent — keep the
  // gutter on the outer wrapper so xterm's parent stays padding-free and rows
  // don't overflow past the pane body. The pinned-prompt banner overlays the
  // top edge as an `absolute` element so it never changes the terminal's
  // computed dimensions — a flex layout that shrunk the xterm container
  // mid-render fired SIGWINCH at claude's TUI and shredded its box-drawing
  // characters into half-rendered lines.
  return (
    <div
      className="acorn-terminal-shell relative h-full w-full"
      data-acorn-link-hover={linkTooltip ? "true" : undefined}
      style={{
        padding: "10px 12px",
        overflow: "hidden",
      }}
    >
      <div className="acorn-bg-terminal" aria-hidden="true" />
      <div
        ref={containerRef}
        className={`acorn-terminal relative z-10 h-full w-full ${
          isFocusedPane ? "" : "acorn-terminal-inactive"
        }`}
        data-acorn-cursor-style={cursorStyle}
        data-acorn-font-smoothing={fontSmoothing}
      />
      {isScrolledBack ? (
        <Tooltip label="Scroll terminal to bottom" side="top" delay={150}>
          <button
            type="button"
            aria-label="Scroll terminal to bottom"
            onClick={() => {
              const term = termRef.current;
              if (!term) return;
              try {
                term.scrollToBottom();
                setIsScrolledBack(false);
              } catch {
                // Terminal may have been disposed between render and click.
              }
              term.focus();
            }}
            className="absolute bottom-5 right-4 z-20 flex h-8 w-8 items-center justify-center rounded-md border border-border bg-bg-elevated/95 text-fg-muted shadow-lg backdrop-blur-sm transition hover:bg-bg-sidebar hover:text-fg focus:outline-none focus:ring-2 focus:ring-accent/60"
          >
            <ArrowDownToLine size={15} aria-hidden="true" />
          </button>
        </Tooltip>
      ) : null}
      {linkTooltip ? (
        <FloatingTerminalLinkUnderlines
          linkKey={linkTooltip.linkKey}
          rects={linkTooltip.underlineRects}
        />
      ) : null}
      <FloatingTooltip
        label={`${MODIFIER_LINK_LABEL} to open link`}
        anchorRect={linkTooltip?.anchorRect ?? null}
        side="top"
        overlayClassName="xterm-hover"
        dismissOnScroll={false}
      />
      {/* Pinned-prompt overlay. */}
      <StickyUserPrompt sessionId={sessionId} agentProvider={agentProvider} />
    </div>
  );
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return "unknown error";
  }
}
