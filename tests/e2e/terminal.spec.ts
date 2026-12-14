import { test, expect, pressHotkey, type Page } from "./support";
import type { TauriMock } from "./support";

// Tauri handler callbacks run in the page context and must not close over
// variables declared in the test body. These helpers only define handlers
// inline and only close over their own parameters, which keeps the
// serialization boundary clean.
async function seedAlphaBetaTerminals(tauri: TauriMock): Promise<void> {
  await tauri.handle("list_projects", () => [
    {
      repo_path: "/tmp/demo",
      name: "demo",
      created_at: "2026-01-01T00:00:00Z",
      position: 0,
    },
  ]);
  await tauri.handle("list_sessions", () => [
    {
      id: "s-alpha",
      name: "alpha",
      repo_path: "/tmp/demo",
      worktree_path: "/tmp/demo",
      branch: "main",
      isolated: false,
      status: "ready",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:05Z",
      last_message: null,
    },
    {
      id: "s-beta",
      name: "beta",
      repo_path: "/tmp/demo",
      worktree_path: "/tmp/demo",
      branch: "main",
      isolated: false,
      status: "ready",
      created_at: "2026-01-01T00:00:01Z",
      updated_at: "2026-01-01T00:00:06Z",
      last_message: null,
    },
  ]);
  await tauri.handle("pty_spawn", () => null);
}

async function seedWritableTerminal(tauri: TauriMock): Promise<void> {
  await tauri.handle("list_projects", () => [
    {
      repo_path: "/tmp/demo",
      name: "demo",
      created_at: "2026-01-01T00:00:00Z",
      position: 0,
    },
  ]);
  await tauri.handle("list_sessions", () => [
    {
      id: "s-term",
      name: "shell",
      repo_path: "/tmp/demo",
      worktree_path: "/tmp/demo",
      branch: "main",
      isolated: false,
      status: "ready",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:05Z",
      last_message: null,
    },
  ]);
  await tauri.handle("pty_spawn", () => null);
  await tauri.handle("pty_write", (args: unknown) => {
    const w = window as unknown as { __ptyWrites?: string[] };
    w.__ptyWrites = w.__ptyWrites ?? [];
    const { data } = args as { data: string };
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    w.__ptyWrites.push(new TextDecoder().decode(bytes));
    return null;
  });
}

async function stubClipboardImagePersistence(tauri: TauriMock): Promise<void> {
  await tauri.handle("clipboard_snapshot", () => ({
    supported: true,
    changeCount: 1,
    types: ["public.png"],
    text: null,
    hasImage: true,
    mimeType: "image/png",
    extension: "png",
    dataB64: "AQID",
  }));
  await tauri.handle("plugin:fs|open", () => {
    const w = window as unknown as { __clipWriteSize?: number };
    w.__clipWriteSize = 0;
    return 701;
  });
  await tauri.handle("plugin:fs|write", (args) => {
    const data = (args as { data?: { length?: number; byteLength?: number } })
      ?.data;
    const len = data?.byteLength ?? data?.length ?? 0;
    const w = window as unknown as { __clipWriteSize?: number };
    w.__clipWriteSize = (w.__clipWriteSize ?? 0) + len;
    return len;
  });
  await tauri.handle("plugin:fs|fstat", () => {
    const w = window as unknown as { __clipWriteSize?: number };
    return {
      isFile: true,
      isDirectory: false,
      isSymlink: false,
      size: w.__clipWriteSize ?? 0,
    };
  });
  await tauri.handle("plugin:fs|stat", () => {
    const w = window as unknown as { __clipWriteSize?: number };
    return {
      isFile: true,
      isDirectory: false,
      isSymlink: false,
      size: w.__clipWriteSize ?? 0,
    };
  });
  await tauri.handle("plugin:fs|close", () => undefined);
  await tauri.handle("plugin:resources|close", () => undefined);
  await tauri.handle("plugin:fs|remove", () => undefined);
}

async function installNativeDragEventRecorder(
  tauri: TauriMock,
): Promise<void> {
  await tauri.handle("plugin:event|listen", (args: unknown) => {
    const { event, handler } = args as { event: string; handler: number };
    const w = window as unknown as {
      __tauriEventHandlers?: Record<string, number>;
    };
    w.__tauriEventHandlers = w.__tauriEventHandlers ?? {};
    w.__tauriEventHandlers[event] = handler;
    return handler;
  });
  await tauri.handle("plugin:event|unlisten", () => undefined);
}

async function emitNativeFileDragEvent(
  page: Page,
  event: "tauri://drag-enter" | "tauri://drag-drop",
  box: { x: number; y: number; width: number; height: number },
  paths: string[],
): Promise<void> {
  await page.evaluate(
    ({ box, event, paths }) => {
      const w = window as unknown as {
        __tauriEventHandlers?: Record<string, number>;
        [key: string]: unknown;
      };
      const id = w.__tauriEventHandlers?.[event];
      if (typeof id !== "number") {
        throw new Error(`missing ${event} handler`);
      }
      const callback = w[`_${id}`] as
        | ((payload: {
            event: string;
            id: number;
            payload: {
              paths: string[];
              position: { x: number; y: number };
            };
          }) => void)
        | undefined;
      if (!callback) throw new Error(`missing ${event} callback`);
      callback({
        event,
        id,
        payload: {
          paths,
          position: {
            x: box.x + box.width / 2,
            y: box.y + box.height / 2,
          },
        },
      });
    },
    { box, event, paths },
  );
}

// The output channel dispatches messages in `index` order, so successive
// emits on the same channel must carry increasing indices. A reused or
// skipped index holds later messages back until the gap timeout.
async function emitSubscribedPtyOutput(
  page: Page,
  channelIdKey: string,
  text: string,
  index = 0,
): Promise<void> {
  await page.evaluate(
    ({ channelIdKey, text, index }) => {
      const w = window as unknown as {
        [key: string]: unknown;
      };
      const id = w[channelIdKey];
      if (typeof id !== "number") {
        throw new Error(`missing terminal output channel: ${channelIdKey}`);
      }
      const callback = w[`_${id}`] as
        | ((payload: { index: number; message: number[] }) => void)
        | undefined;
      if (!callback) throw new Error("missing terminal output callback");
      callback({
        index,
        message: Array.from(new TextEncoder().encode(text)),
      });
    },
    { channelIdKey, text, index },
  );
}

async function terminalTextAndUnderlineRects(
  page: Page,
  text: string,
): Promise<{
  text: { top: number; bottom: number; left: number; width: number };
  underline: { top: number; bottom: number; left: number; width: number };
} | null> {
  return page.evaluate((target) => {
    const toPlainRect = (rect: DOMRect) => ({
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      width: rect.width,
    });
    const underline = document.querySelector<HTMLElement>(
      '[data-acorn-terminal-link-underline="true"]',
    );
    if (!underline) return null;

    for (const row of Array.from(
      document.querySelectorAll<HTMLElement>(".xterm-rows > div"),
    )) {
      const rowText = row.textContent ?? "";
      const start = rowText.indexOf(target);
      if (start < 0) continue;

      const end = start + target.length;
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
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
        if (!startSet && start <= nextOffset) {
          range.setStart(node, Math.max(0, start - offset));
          startSet = true;
        }
        if (startSet && end <= nextOffset) {
          range.setEnd(node, Math.max(0, end - offset));
          endSet = true;
          break;
        }
        offset = nextOffset;
      }

      if (!startSet || !endSet) {
        range.detach();
        return null;
      }

      const textRect = range.getBoundingClientRect();
      range.detach();
      return {
        text: toPlainRect(textRect),
        underline: toPlainRect(underline.getBoundingClientRect()),
      };
    }

    return null;
  }, text);
}

async function terminalTextRect(
  page: Page,
  text: string,
): Promise<{ top: number; bottom: number; left: number; width: number } | null> {
  return page.evaluate((target) => {
    const toPlainRect = (rect: DOMRect) => ({
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      width: rect.width,
    });

    for (const row of Array.from(
      document.querySelectorAll<HTMLElement>(".xterm-rows > div"),
    )) {
      const rowText = row.textContent ?? "";
      const start = rowText.indexOf(target);
      if (start < 0) continue;

      const end = start + target.length;
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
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
        if (!startSet && start <= nextOffset) {
          range.setStart(node, Math.max(0, start - offset));
          startSet = true;
        }
        if (startSet && end <= nextOffset) {
          range.setEnd(node, Math.max(0, end - offset));
          endSet = true;
          break;
        }
        offset = nextOffset;
      }

      if (!startSet || !endSet) {
        range.detach();
        return null;
      }

      const textRect = range.getBoundingClientRect();
      range.detach();
      return toPlainRect(textRect);
    }

    return null;
  }, text);
}

async function terminalEmojiTrailingOffsets(page: Page): Promise<{
  cellWidth: number;
  offsets: Record<string, number>;
}> {
  return page.evaluate(() => {
    const rows = Array.from(
      document.querySelectorAll<HTMLElement>(".xterm-rows > div"),
    );
    const rowFor = (marker: string) => {
      const row = rows.find((candidate) =>
        (candidate.textContent ?? "").includes(marker),
      );
      if (!row) throw new Error(`missing terminal row: ${marker}`);
      return row;
    };
    const rangeRect = (
      row: HTMLElement,
      start: number,
      end: number,
    ): DOMRect => {
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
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
        if (!startSet && start <= nextOffset) {
          range.setStart(node, Math.max(0, start - offset));
          startSet = true;
        }
        if (startSet && end <= nextOffset) {
          range.setEnd(node, Math.max(0, end - offset));
          endSet = true;
          break;
        }
        offset = nextOffset;
      }

      if (!startSet || !endSet) {
        range.detach();
        throw new Error("missing terminal text range");
      }
      const rect = range.getBoundingClientRect();
      range.detach();
      return rect;
    };
    const characterRect = (row: HTMLElement, index: number) =>
      rangeRect(row, index, index + 1);
    const trailingOffset = (marker: string): number => {
      const row = rowFor(marker);
      const text = row.textContent ?? "";
      const markerStart = text.indexOf(marker);
      const aStart = markerStart + marker.length;
      const bStart = text.indexOf("B", aStart + 1);
      if (markerStart < 0 || bStart < 0) {
        throw new Error(`missing A/B cells for ${marker}`);
      }
      return characterRect(row, bStart).left - characterRect(row, aStart).left;
    };
    const refRow = rowFor("R: AB");
    const refText = refRow.textContent ?? "";
    const refA = refText.indexOf("A");
    const refB = refText.indexOf("B", refA + 1);
    if (refA < 0 || refB < 0) throw new Error("missing reference cells");

    return {
      cellWidth:
        characterRect(refRow, refB).left - characterRect(refRow, refA).left,
      offsets: {
        heart: trailingOffset("H: "),
        skinTone: trailingOffset("S: "),
        zwj: trailingOffset("Z: "),
      },
    };
  });
}

async function installOversizedEmojiMeasurement(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const descriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetWidth",
    );
    const originalGet = descriptor?.get;
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get() {
        const element = this as HTMLElement;
        if (
          element.classList.contains("xterm-char-measure-element") &&
          (element.textContent ?? "").includes("🦊")
        ) {
          return 32 * 24;
        }
        return originalGet?.call(this) ?? 0;
      },
    });
  });
}

async function enableCjkCellWidthHeuristic(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.localStorage.setItem(
      "acorn:settings:v1",
      JSON.stringify({
        experiments: { cjkCellWidthHeuristic: true },
      }),
    );
  });
}

async function disableTerminalUnicodeSpaceNormalization(
  page: Page,
): Promise<void> {
  await page.addInitScript(() => {
    window.localStorage.setItem(
      "acorn:settings:v1",
      JSON.stringify({
        experiments: { normalizeTerminalUnicodeSpaces: false },
      }),
    );
  });
}

async function enableTerminalRightClickPasteSelection(
  page: Page,
  extraTerminal: Record<string, unknown> = {},
): Promise<void> {
  await page.addInitScript((terminal) => {
    window.localStorage.setItem(
      "acorn:settings:v1",
      JSON.stringify({ terminal }),
    );
  }, { rightClickPasteSelection: true, ...extraTerminal });
}

async function seedTerminalCursorStyle(
  page: Page,
  cursorStyle: "block" | "bar" | "underline" | "outline" | "pill",
): Promise<void> {
  await page.addInitScript((style) => {
    window.localStorage.setItem(
      "acorn:settings:v1",
      JSON.stringify({ terminal: { cursorStyle: style } }),
    );
  }, cursorStyle);
}

async function dragSelectTerminalText(
  page: Page,
  text: string,
  direction: "ltr" | "rtl" = "ltr",
): Promise<void> {
  const textRect = await terminalTextRect(page, text);
  expect(textRect).not.toBeNull();
  const y = (textRect!.top + textRect!.bottom) / 2;
  const from =
    direction === "ltr" ? textRect!.left + 2 : textRect!.left + textRect!.width - 2;
  const to =
    direction === "ltr" ? textRect!.left + textRect!.width - 2 : textRect!.left + 2;
  await page.mouse.move(from, y);
  await page.mouse.down();
  await page.mouse.move(to, y, { steps: 8 });
  await page.mouse.up();
}

async function rightClickSelectedTerminalText(
  page: Page,
  text: string,
): Promise<void> {
  await dragSelectTerminalText(page, text);
  const textRect = await terminalTextRect(page, text);
  expect(textRect).not.toBeNull();
  const y = (textRect!.top + textRect!.bottom) / 2;
  await page.mouse.click(textRect!.left + 10, y, { button: "right" });
}


async function terminalEmojiLetterSpacing(
  page: Page,
  marker: string,
  emoji: string,
): Promise<number> {
  return page.evaluate(
    ({ marker, emoji }) => {
      const row = Array.from(
        document.querySelectorAll<HTMLElement>(".xterm-rows > div"),
      ).find((candidate) => (candidate.textContent ?? "").includes(marker));
      if (!row) throw new Error(`missing terminal row: ${marker}`);

      const span = Array.from(row.querySelectorAll<HTMLElement>("span")).find(
        (candidate) => (candidate.textContent ?? "").includes(emoji),
      );
      if (!span) throw new Error(`missing emoji span: ${emoji}`);

      const parsed = Number.parseFloat(
        window.getComputedStyle(span).letterSpacing,
      );
      return Number.isFinite(parsed) ? parsed : 0;
    },
    { marker, emoji },
  );
}

function terminalRowsText(page: Page): Promise<string> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll(".xterm-rows > div"))
      .map((row) => row.textContent ?? "")
      .join("\n"),
  );
}

// Drop xterm's next parse-loop tick, the state a throw inside that loop
// leaves behind: the write buffer never drains and write callbacks never
// fire. One-shot, so the remounted xterm parses normally.
async function freezeNextXtermParse(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __xtermFrozen?: boolean };
    const original = window.setTimeout;
    window.setTimeout = ((handler: TimerHandler, timeout?: number, ...rest: unknown[]) => {
      if (
        !w.__xtermFrozen &&
        typeof handler === "function" &&
        handler.toString().includes("_innerWrite")
      ) {
        w.__xtermFrozen = true;
        window.setTimeout = original;
        return 0;
      }
      return original(handler, timeout, ...rest);
    }) as typeof window.setTimeout;
  });
}

async function seedRecoverableTerminal(tauri: TauriMock): Promise<void> {
  await seedWritableTerminal(tauri);
  await tauri.respond("daemon_list_sessions", [
    {
      id: "s-term",
      name: "shell",
      kind: "regular",
      alive: true,
      cwd: "/tmp/demo",
      repo_path: "/tmp/demo",
      branch: "main",
      agent_kind: null,
    },
  ]);
  await tauri.handle("pty_subscribe_output", (args) => {
    const { channel } = args as { channel: { id: number } };
    const w = window as unknown as {
      __outputChannelId?: number;
      __outputChannelIds?: number[];
    };
    w.__outputChannelId = channel.id;
    w.__outputChannelIds = [...(w.__outputChannelIds ?? []), channel.id];
    return w.__outputChannelIds.length;
  });
  await tauri.handle("pty_resize", () => null);
  await tauri.handle("pty_detach", () => true);
  await tauri.handle("pty_kill", (args) => {
    const w = window as unknown as { __ptyKills?: unknown[] };
    w.__ptyKills = [...(w.__ptyKills ?? []), args];
    return null;
  });
  await tauri.handle("scrollback_save", (args) => {
    const w = window as unknown as { __savedScreens?: string[] };
    const { data } = args as { data: string };
    w.__savedScreens = [...(w.__savedScreens ?? []), data];
    return null;
  });
  await tauri.handle("frontend_log", (args) => {
    const w = window as unknown as { __frontendLog?: unknown[] };
    const { entry } = args as { entry: string };
    w.__frontendLog = [...(w.__frontendLog ?? []), JSON.parse(entry)];
    return null;
  });
}

function outputChannelId(page: Page): Promise<number | null> {
  return page.evaluate(
    () =>
      (window as unknown as { __outputChannelId?: number }).__outputChannelId ??
      null,
  );
}

function outputSubscriptionCount(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      (window as unknown as { __outputChannelIds?: number[] })
        .__outputChannelIds?.length ?? 0,
  );
}

async function remountReasons(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    ((window as unknown as { __frontendLog?: { event: string; reason?: string }[] })
      .__frontendLog ?? [])
      .filter((entry) => entry.event === "terminal.remount")
      .map((entry) => entry.reason ?? ""),
  );
}

async function gotoWithAccent(page: Page): Promise<void> {
  await page.goto("/");
  await page.addStyleTag({
    content: `
      :root[data-acorn-theme="acorn-dark"] {
        --color-accent: rgb(12, 34, 56);
      }
    `,
  });
}

// A background tab's terminal stays in the pane body, hidden, so the active
// terminal is the visible one rather than the first one.
function makePillCursorAssertion(
  page: Page,
): (focus?: boolean) => Promise<void> {
  const terminal = page.locator("[data-pane-body] .acorn-terminal:visible").first();
  const activeCursor = page
    .locator("[data-pane-body] .acorn-terminal:visible .xterm-cursor")
    .first();
  return async (focus = true) => {
    const textarea = page
      .locator("[data-pane-body] .acorn-terminal:visible .xterm-helper-textarea")
      .first();
    await textarea.waitFor({ state: "attached" });
    if (focus) await textarea.focus();
    await expect(terminal).toHaveAttribute("data-acorn-cursor-style", "pill");
    await expect(terminal).not.toHaveAttribute(
      "data-acorn-cursor-application-override",
      "",
    );
    await expect(activeCursor).toBeAttached();
    await expect(activeCursor).toHaveClass(
      focus ? /xterm-cursor-bar/ : /xterm-cursor-outline/,
    );
    await expect
      .poll(async () =>
        activeCursor.evaluate(
          (el) => getComputedStyle(el, "::after").backgroundColor,
        ),
      )
      .toBe("rgb(12, 34, 56)");
    await expect
      .poll(async () =>
        activeCursor.evaluate((el) => getComputedStyle(el, "::after").width),
      )
      .toBe("3px");
    await expect
      .poll(async () =>
        activeCursor.evaluate((el) => getComputedStyle(el, "::after").left),
      )
      .toBe("-1px");
    await expect
      .poll(async () =>
        activeCursor.evaluate(
          (el) => getComputedStyle(el, "::after").borderRadius,
        ),
      )
      .toBe("999px");
    await expect
      .poll(async () =>
        activeCursor.evaluate((el) => getComputedStyle(el, "::after").content),
      )
      .toBe('""');
  };
}

async function expectOutlineCursor(page: Page): Promise<void> {
  const terminal = page.locator("[data-pane-body] .acorn-terminal:visible").first();
  const textarea = terminal.locator(".xterm-helper-textarea");
  const cursor = terminal.locator(".xterm-cursor").first();
  await textarea.focus();
  await expect(terminal).toHaveAttribute("data-acorn-cursor-style", "outline");
  await expect(terminal).not.toHaveAttribute(
    "data-acorn-cursor-application-override",
    "",
  );
  await expect(cursor).toHaveClass(/xterm-cursor-bar/);
  await expect
    .poll(() =>
      cursor.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          backgroundColor: style.backgroundColor,
          outlineStyle: style.outlineStyle,
          outlineWidth: style.outlineWidth,
        };
      }),
    )
    .toEqual({
      backgroundColor: "rgba(0, 0, 0, 0)",
      outlineStyle: "solid",
      outlineWidth: "1px",
    });
}

test.describe("terminal: spawn", () => {
  test("activating a session calls pty_spawn with the session's cwd", async ({
    page,
    tauri,
  }) => {
    // All seeded data is inlined inside each handler — handlers run in the
    // page context and cannot close over variables declared in the test
    // function. Module-scope `const` won't reach the browser either.
    await tauri.handle("list_projects", () => [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.handle("list_sessions", () => [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    // Record every pty_spawn invocation on `window` so the test can read it
    // back via page.evaluate.
    await tauri.handle("pty_spawn", (args) => {
      const slot = document.querySelector<HTMLElement>(
        '[data-acorn-terminal-slot="s-term"]',
      );
      const parent = slot?.parentElement ?? null;
      const w = window as unknown as { __ptySpawnCalls?: unknown[] };
      w.__ptySpawnCalls = w.__ptySpawnCalls ?? [];
      w.__ptySpawnCalls.push({
        ...(args as Record<string, unknown>),
        parentPane: parent?.getAttribute("data-pane-body") ?? null,
        parentLimbo: parent?.getAttribute("data-acorn-terminal-limbo") ?? null,
      });
      return null;
    });
    await tauri.handle("pty_resize", (args) => {
      const w = window as unknown as { __ptyResizeCalls?: unknown[] };
      w.__ptyResizeCalls = w.__ptyResizeCalls ?? [];
      w.__ptyResizeCalls.push(args);
      return null;
    });

    await page.goto("/");

    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();

    await expect
      .poll(
        async () =>
          page.evaluate(
            () =>
              (window as unknown as { __ptySpawnCalls?: unknown[] })
                .__ptySpawnCalls?.length ?? 0,
          ),
        { timeout: 5_000 },
      )
      .toBeGreaterThanOrEqual(1);

    const calls = (await page.evaluate(
      () =>
        (window as unknown as { __ptySpawnCalls?: unknown[] }).__ptySpawnCalls,
    )) as Array<{
      sessionId: string;
      cwd: string;
    }>;

    const first = calls[0];
    expect(first.sessionId).toBe("s-term");
    expect(first.cwd).toBe("/tmp/demo");
    expect(first.parentPane).not.toBeNull();
    expect(first.parentLimbo).toBeNull();
  });

  test("ipc select-session mounts the terminal and spawns its pty", async ({
    page,
    tauri,
  }) => {
    await seedAlphaBetaTerminals(tauri);
    await tauri.handle("pty_spawn", (args) => {
      const w = window as unknown as { __ptySpawnCalls?: unknown[] };
      w.__ptySpawnCalls = w.__ptySpawnCalls ?? [];
      w.__ptySpawnCalls.push(args);
      return null;
    });

    await page.goto("/");
    await expect(
      page.getByRole("button", { name: /^beta main · Ready$/ }),
    ).toBeVisible({ timeout: 8_000 });

    const spawnedBefore = (await page.evaluate(() => {
      return (
        (window as unknown as { __ptySpawnCalls?: Array<{ sessionId: string }> })
          .__ptySpawnCalls ?? []
      ).map((call) => call.sessionId);
    })) as string[];
    expect(spawnedBefore).not.toContain("s-beta");

    await page.evaluate(() => {
      (
        window as unknown as {
          __ACORN_EMIT_TAURI_EVENT__?: (event: string, payload: unknown) => void;
        }
      ).__ACORN_EMIT_TAURI_EVENT__?.("acorn:ipc-select-session", "s-beta");
    });

    await expect
      .poll(
        async () =>
          page.evaluate(() => {
            return (
              (
                window as unknown as {
                  __ptySpawnCalls?: Array<{ sessionId: string }>;
                }
              ).__ptySpawnCalls ?? []
            ).map((call) => call.sessionId);
          }),
        { timeout: 8_000 },
      )
      .toContain("s-beta");
  });

  test("ipc select-session waits for a session created in the same turn", async ({
    page,
    tauri,
  }) => {
    await tauri.handle("list_projects", () => [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.handle("list_sessions", () => {
      const w = window as unknown as { __ipcSessions?: unknown[] };
      return w.__ipcSessions ?? [];
    });
    await tauri.handle("pty_spawn", (args) => {
      const w = window as unknown as { __ptySpawnCalls?: unknown[] };
      w.__ptySpawnCalls = w.__ptySpawnCalls ?? [];
      w.__ptySpawnCalls.push(args);
      return null;
    });
    await page.addInitScript(() => {
      const w = window as unknown as { __ipcSessions?: unknown[] };
      w.__ipcSessions = [
        {
          id: "s-alpha",
          name: "alpha",
          repo_path: "/tmp/demo",
          worktree_path: "/tmp/demo",
          branch: "main",
          isolated: false,
          project_scoped: true,
          status: "ready",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
          last_message: null,
          title_source: "manual",
          kind: "regular",
          owner: { kind: "user" },
          position: 0,
          in_worktree: false,
        },
      ];
    });

    await page.goto("/");
    await expect(
      page.getByRole("button", { name: /^alpha main · Ready$/ }),
    ).toBeVisible({ timeout: 8_000 });

    await page.evaluate(() => {
      const w = window as unknown as {
        __ipcSessions?: unknown[];
        __ACORN_EMIT_TAURI_EVENT__?: (event: string, payload: unknown) => void;
      };
      w.__ipcSessions = [
        ...(w.__ipcSessions ?? []),
        {
          id: "s-beta",
          name: "beta",
          repo_path: "/tmp/demo",
          worktree_path: "/tmp/demo",
          branch: "main",
          isolated: false,
          project_scoped: true,
          status: "ready",
          created_at: "2026-01-01T00:00:01Z",
          updated_at: "2026-01-01T00:00:01Z",
          last_message: null,
          title_source: "manual",
          kind: "regular",
          owner: { kind: "user" },
          position: 1,
          in_worktree: false,
        },
      ];
      w.__ACORN_EMIT_TAURI_EVENT__?.("acorn:ipc-select-session", "s-beta");
      w.__ACORN_EMIT_TAURI_EVENT__?.("acorn:ipc-sessions-changed", {
        action: "created",
        session_id: "s-beta",
        workspace_path: "/tmp/demo",
      });
    });

    await expect
      .poll(
        async () =>
          page.evaluate(() => {
            return (
              (
                window as unknown as {
                  __ptySpawnCalls?: Array<{ sessionId: string }>;
                }
              ).__ptySpawnCalls ?? []
            ).map((call) => call.sessionId);
          }),
        { timeout: 8_000 },
      )
      .toContain("s-beta");
  });

  test("applies cursor changes live and keeps them across terminal switches", async ({
    page,
    tauri,
  }) => {
    await seedAlphaBetaTerminals(tauri);
    await gotoWithAccent(page);

    await page
      .getByRole("button", { name: /^alpha main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").first().waitFor({
      state: "attached",
    });

    await pressHotkey(page, { mod: true, key: "," });
    const modal = page.getByRole("dialog", { name: "Settings" });
    await modal.getByRole("button", { name: "Terminal" }).click();
    const cursorSelect = modal.getByRole("combobox", {
      name: "Cursor style",
    });
    await expect(cursorSelect).toContainText("Block");
    await cursorSelect.click();
    await page.getByRole("option", { name: "Outline", exact: true }).click();
    await expect(cursorSelect).toContainText("Outline");
    await expect
      .poll(() =>
        page.evaluate(() => {
          const raw = window.localStorage.getItem("acorn:settings:v1");
          return raw ? JSON.parse(raw).terminal?.cursorStyle : null;
        }),
      )
      .toBe("outline");
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);

    const activeTerminal = page
      .locator("[data-pane-body] .acorn-terminal:visible")
      .first();
    const activeCursor = activeTerminal.locator(".xterm-cursor").first();
    await activeTerminal.locator(".xterm-helper-textarea").focus();
    await expect(activeTerminal).toHaveAttribute(
      "data-acorn-cursor-style",
      "outline",
    );
    await expect(activeCursor).toHaveClass(/xterm-cursor-bar/);
    await expect
      .poll(() =>
        activeCursor.evaluate((element) => {
          const style = getComputedStyle(element);
          return {
            backgroundColor: style.backgroundColor,
            outlineStyle: style.outlineStyle,
            outlineWidth: style.outlineWidth,
          };
        }),
      )
      .toEqual({
        backgroundColor: "rgba(0, 0, 0, 0)",
        outlineStyle: "solid",
        outlineWidth: "1px",
      });

    await pressHotkey(page, { mod: true, key: "," });
    await modal.getByRole("button", { name: "Terminal" }).click();
    await expect(cursorSelect).toContainText("Outline");
    await cursorSelect.click();
    await page.getByRole("option", { name: "Pill", exact: true }).click();
    await expect(cursorSelect).toContainText("Pill");
    await expect
      .poll(() =>
        page.evaluate(() => {
          const raw = window.localStorage.getItem("acorn:settings:v1");
          return raw ? JSON.parse(raw).terminal?.cursorStyle : null;
        }),
      )
      .toBe("pill");
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);

    const expectPillCursor = makePillCursorAssertion(page);
    await expectPillCursor();
    const pillTextarea = activeTerminal.locator(".xterm-helper-textarea");
    await pillTextarea.evaluate((element) => element.blur());
    await expectPillCursor(false);
    await expectPillCursor();

    await page
      .getByRole("button", { name: /^beta main · Ready$/ })
      .click();
    await expectPillCursor();

    await page
      .getByRole("button", { name: /^alpha main · Ready$/ })
      .click();
    await expectPillCursor();
  });

  for (const style of ["bar", "underline", "pill"] as const) {
    test(`keeps the ${style} fallback recognizable through focus and blur`, async ({
      page,
      tauri,
    }) => {
      await seedTerminalCursorStyle(page, style);
      await seedWritableTerminal(tauri);
      await tauri.handle("pty_subscribe_output", (args) => {
        const { channel } = args as { channel: { id: number } };
        const w = window as unknown as { __cursorOutputChannelId?: number };
        w.__cursorOutputChannelId = channel.id;
        return 1;
      });
      await gotoWithAccent(page);
      await page
        .getByRole("button", { name: /^shell main · Ready$/ })
        .click();
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (window as unknown as { __cursorOutputChannelId?: number })
                .__cursorOutputChannelId ?? null,
          ),
        )
        .not.toBeNull();
      await emitSubscribedPtyOutput(
        page,
        "__cursorOutputChannelId",
        "prompt ",
      );

      const terminal = page.locator("[data-pane-body] .acorn-terminal:visible").first();
      const textarea = terminal.locator(".xterm-helper-textarea");
      const cursor = terminal.locator(".xterm-cursor").first();
      await textarea.focus();
      await expect(cursor).toHaveClass(
        style === "underline" ? /xterm-cursor-underline/ : /xterm-cursor-bar/,
      );

      await textarea.evaluate((element) => element.blur());
      await expect(cursor).toHaveClass(/xterm-cursor-outline/);
      if (style === "pill") {
        await makePillCursorAssertion(page)(false);
      } else {
        await expect
          .poll(() =>
            cursor.evaluate((element) => {
              const computed = getComputedStyle(element);
              return {
                boxShadow: computed.boxShadow,
                outlineStyle: computed.outlineStyle,
              };
            }),
          )
          .toEqual(
            expect.objectContaining({
              boxShadow: expect.stringContaining(
                style === "bar" ? "1px 0px 0px" : "0px -1px 0px",
              ),
              outlineStyle: "none",
            }),
          );
      }

      await textarea.focus();
      await expect(cursor).toHaveClass(
        style === "underline" ? /xterm-cursor-underline/ : /xterm-cursor-bar/,
      );
    });
  }

  for (const style of ["outline", "pill"] as const) {
    test(`preserves ANSI cell colors beneath the ${style} cursor`, async ({
      page,
      tauri,
    }) => {
      await seedTerminalCursorStyle(page, style);
      await seedWritableTerminal(tauri);
      await tauri.handle("pty_subscribe_output", (args) => {
        const { channel } = args as { channel: { id: number } };
        const w = window as unknown as { __cursorOutputChannelId?: number };
        w.__cursorOutputChannelId = channel.id;
        return 1;
      });
      await gotoWithAccent(page);
      await page
        .getByRole("button", { name: /^shell main · Ready$/ })
        .click();
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (window as unknown as { __cursorOutputChannelId?: number })
                .__cursorOutputChannelId ?? null,
          ),
        )
        .not.toBeNull();

      await emitSubscribedPtyOutput(
        page,
        "__cursorOutputChannelId",
        "\x1b[38;2;210;211;212;48;2;50;53;56mX       \x1b[8D",
      );

      const terminal = page.locator("[data-pane-body] .acorn-terminal:visible").first();
      const cursor = terminal.locator(".xterm-cursor").first();
      await terminal.locator(".xterm-helper-textarea").focus();
      await expect(cursor).toBeAttached();
      await expect
        .poll(() =>
          cursor.evaluate((element) => {
            const computed = getComputedStyle(element);
            return {
              backgroundColor: computed.backgroundColor,
              color: computed.color,
            };
          }),
        )
        .toEqual({
          backgroundColor: "rgb(50, 53, 56)",
          color: "rgb(210, 211, 212)",
        });
    });
  }

  test("preserves application cursor ownership across terminal switches", async ({
    page,
    tauri,
  }) => {
    await seedTerminalCursorStyle(page, "pill");
    await seedAlphaBetaTerminals(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { sessionId, channel } = args as {
        sessionId: string;
        channel: { id: number };
      };
      const w = window as unknown as {
        __alphaCursorOutputChannelId?: number;
        __betaCursorOutputChannelId?: number;
      };
      if (sessionId === "s-alpha") {
        w.__alphaCursorOutputChannelId = channel.id;
        return 1;
      }
      w.__betaCursorOutputChannelId = channel.id;
      return 2;
    });
    await gotoWithAccent(page);

    await page
      .getByRole("button", { name: /^alpha main · Ready$/ })
      .click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as {
              __alphaCursorOutputChannelId?: number;
            }).__alphaCursorOutputChannelId ?? null,
        ),
      )
      .not.toBeNull();
    await emitSubscribedPtyOutput(
      page,
      "__alphaCursorOutputChannelId",
      "alpha ",
    );
    await makePillCursorAssertion(page)();
    await emitSubscribedPtyOutput(
      page,
      "__alphaCursorOutputChannelId",
      "\x1b[2 q",
      1,
    );

    let terminal = page.locator("[data-pane-body] .acorn-terminal:visible").first();
    let cursor = terminal.locator(".xterm-cursor").first();
    await expect(terminal).toHaveAttribute(
      "data-acorn-cursor-application-override",
      "",
    );
    await expect(cursor).toHaveClass(/xterm-cursor-block/);

    await page
      .getByRole("button", { name: /^beta main · Ready$/ })
      .click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as {
              __betaCursorOutputChannelId?: number;
            }).__betaCursorOutputChannelId ?? null,
        ),
      )
      .not.toBeNull();
    await emitSubscribedPtyOutput(
      page,
      "__betaCursorOutputChannelId",
      "beta ",
    );
    await makePillCursorAssertion(page)();

    await page
      .getByRole("button", { name: /^alpha main · Ready$/ })
      .click();
    terminal = page.locator("[data-pane-body] .acorn-terminal:visible").first();
    cursor = terminal.locator(".xterm-cursor").first();
    await terminal.locator(".xterm-helper-textarea").focus();
    await expect(terminal).toHaveAttribute(
      "data-acorn-cursor-application-override",
      "",
    );
    await expect(cursor).toHaveClass(/xterm-cursor-block/);
    await expect
      .poll(() =>
        cursor.evaluate((element) =>
          getComputedStyle(element, "::after").content,
        ),
      )
      .toBe("none");

    await emitSubscribedPtyOutput(
      page,
      "__alphaCursorOutputChannelId",
      "\x1b[0 q",
      2,
    );
    await makePillCursorAssertion(page)();
  });

  test("lets applications override a pill cursor until DECSCUSR reset", async ({
    page,
    tauri,
  }) => {
    await seedTerminalCursorStyle(page, "pill");
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as { __cursorOutputChannelId?: number };
      w.__cursorOutputChannelId = channel.id;
      return 1;
    });
    await gotoWithAccent(page);
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __cursorOutputChannelId?: number })
              .__cursorOutputChannelId ?? null,
        ),
      )
      .not.toBeNull();

    await emitSubscribedPtyOutput(
      page,
      "__cursorOutputChannelId",
      "prompt ",
    );
    const terminal = page.locator("[data-pane-body] .acorn-terminal").first();
    const cursor = terminal.locator(".xterm-cursor").first();
    const expectPillCursor = makePillCursorAssertion(page);
    await expectPillCursor();

    await emitSubscribedPtyOutput(
      page,
      "__cursorOutputChannelId",
      "\x1b[6 q",
      1,
    );
    await expect(terminal).toHaveAttribute(
      "data-acorn-cursor-application-override",
      "",
    );
    await expect(cursor).toHaveClass(/xterm-cursor-bar/);
    await expect
      .poll(() =>
        cursor.evaluate((element) =>
          getComputedStyle(element, "::after").content,
        ),
      )
      .toBe("none");
    const textarea = terminal.locator(".xterm-helper-textarea");
    await textarea.evaluate((element) => element.blur());
    await expect(cursor).toHaveClass(/xterm-cursor-outline/);
    await expect
      .poll(() =>
        cursor.evaluate((element) =>
          getComputedStyle(element, "::after").content,
        ),
      )
      .toBe("none");
    await textarea.focus();
    await expect(cursor).toHaveClass(/xterm-cursor-bar/);

    await emitSubscribedPtyOutput(
      page,
      "__cursorOutputChannelId",
      "\x1b[2 q",
      2,
    );
    await expect(terminal).toHaveAttribute(
      "data-acorn-cursor-application-override",
      "",
    );
    await expect(cursor).toHaveClass(/xterm-cursor-block/);
    await expect
      .poll(() =>
        cursor.evaluate((element) =>
          getComputedStyle(element, "::after").content,
        ),
      )
      .toBe("none");

    await emitSubscribedPtyOutput(
      page,
      "__cursorOutputChannelId",
      "\x1b[4 q",
      3,
    );
    await expect(cursor).toHaveClass(/xterm-cursor-underline/);

    await emitSubscribedPtyOutput(
      page,
      "__cursorOutputChannelId",
      "\x1b[0 q",
      4,
    );
    await expectPillCursor();

    await emitSubscribedPtyOutput(
      page,
      "__cursorOutputChannelId",
      "\x1b[2 q",
      5,
    );
    await expect(terminal).toHaveAttribute(
      "data-acorn-cursor-application-override",
      "",
    );

    await pressHotkey(page, { mod: true, key: "," });
    const modal = page.getByRole("dialog", { name: "Settings" });
    await modal.getByRole("button", { name: "Terminal" }).click();
    const cursorSelect = modal.getByRole("combobox", {
      name: "Cursor style",
    });
    await cursorSelect.click();
    await page.getByRole("option", { name: "Outline", exact: true }).click();
    await expect(terminal).toHaveAttribute("data-acorn-cursor-style", "outline");
    await expect(terminal).toHaveAttribute(
      "data-acorn-cursor-application-override",
      "",
    );
    await page.keyboard.press("Escape");
    await textarea.focus();
    await expect(cursor).toHaveClass(/xterm-cursor-block/);
    await expect
      .poll(() =>
        cursor.evaluate(
          (element) => getComputedStyle(element).backgroundColor,
        ),
      )
      .not.toBe("rgba(0, 0, 0, 0)");
    await expect
      .poll(() =>
        cursor.evaluate((element) => getComputedStyle(element).outlineStyle),
      )
      .toBe("none");
    await emitSubscribedPtyOutput(
      page,
      "__cursorOutputChannelId",
      "\x1b[!p",
      6,
    );
    await expectOutlineCursor(page);

    await emitSubscribedPtyOutput(
      page,
      "__cursorOutputChannelId",
      "\x1b[6 q",
      7,
    );
    await expect(terminal).toHaveAttribute(
      "data-acorn-cursor-application-override",
      "",
    );
    await emitSubscribedPtyOutput(
      page,
      "__cursorOutputChannelId",
      "\x1bcafter reset ",
      8,
    );
    await expectOutlineCursor(page);
  });

  test("skips a lost output chunk instead of freezing the terminal", async ({
    page,
    tauri,
  }) => {
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      (window as unknown as { __outputChannelId?: number }).__outputChannelId =
        channel.id;
      return 1;
    });
    await tauri.handle("pty_resize", (args) => {
      const w = window as unknown as { __ptyResizeCalls?: unknown[] };
      w.__ptyResizeCalls = w.__ptyResizeCalls ?? [];
      w.__ptyResizeCalls.push(args);
      return null;
    });
    await page.goto("/");
    await page.getByRole("button", { name: /^shell main · Ready$/ }).click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __outputChannelId?: number }).__outputChannelId ?? null))
      .not.toBeNull();

    await emitSubscribedPtyOutput(page, "__outputChannelId", "before-gap ", 0);
    await expect.poll(() => terminalRowsText(page)).toContain("before-gap");
    await page.evaluate(() => {
      (window as unknown as { __ptyResizeCalls?: unknown[] }).__ptyResizeCalls = [];
    });
    // Index 1 never arrives, as when Tauri's payload fetch fails.
    await emitSubscribedPtyOutput(page, "__outputChannelId", "after-gap", 2);
    expect(await terminalRowsText(page)).not.toContain("after-gap");

    await expect
      .poll(() => terminalRowsText(page), { timeout: 5_000 })
      .toContain("after-gap");
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __ptyResizeCalls?: unknown[] })
              .__ptyResizeCalls?.length ?? 0,
        ),
      )
      .toBeGreaterThanOrEqual(1);
  });

  test("Refresh Terminal replaces a stalled output channel", async ({
    page,
    tauri,
  }) => {
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __outputChannelId?: number;
        __outputChannelIds?: number[];
      };
      w.__outputChannelId = channel.id;
      w.__outputChannelIds = [...(w.__outputChannelIds ?? []), channel.id];
      return w.__outputChannelIds.length;
    });
    await tauri.handle("pty_resize", () => null);
    await tauri.handle("pty_reset_dec_modes", () => undefined);
    await page.goto("/");
    await page.getByRole("button", { name: /^shell main · Ready$/ }).click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __outputChannelId?: number }).__outputChannelId ?? null))
      .not.toBeNull();

    const subscriptionCount = () =>
      page.evaluate(
        () =>
          (window as unknown as { __outputChannelIds?: number[] })
            .__outputChannelIds?.length ?? 0,
      );
    await emitSubscribedPtyOutput(page, "__outputChannelId", "stalled", 1);
    const before = await subscriptionCount();
    await page.locator('[data-tab-drag-handle="s-term"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "Refresh Terminal", exact: true }).click();

    await expect.poll(subscriptionCount).toBe(before + 1);
    await emitSubscribedPtyOutput(page, "__outputChannelId", "after-refresh", 0);
    await expect.poll(() => terminalRowsText(page)).toContain("after-refresh");
  });

  test("rebuilds a terminal whose xterm stopped parsing", async ({
    page,
    tauri,
  }) => {
    await seedRecoverableTerminal(tauri);
    await page.goto("/");
    await page.getByRole("button", { name: /^shell main · Ready$/ }).click();
    await expect.poll(() => outputChannelId(page)).not.toBeNull();
    // An alt-screen TUI frame, saved to the handoff snapshot.
    await emitSubscribedPtyOutput(page, "__outputChannelId", "\x1b[?1049h\x1b[HSTALE-ALT-FRAME", 0);
    await expect.poll(() => terminalRowsText(page)).toContain("STALE-ALT-FRAME");
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __savedScreens?: string[] }).__savedScreens ?? []), { timeout: 5_000 })
      .toContainEqual(expect.stringContaining("STALE-ALT-FRAME"));
    await page.locator('[data-acorn-terminal-slot="s-term"] .xterm-helper-textarea').focus();
    const before = await outputSubscriptionCount(page);

    await freezeNextXtermParse(page);
    // The TUI exits while the view is frozen.
    await emitSubscribedPtyOutput(page, "__outputChannelId", "\x1b[?1049llost-in-frozen-xterm", 1);
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __xtermFrozen?: boolean }).__xtermFrozen ?? false))
      .toBe(true);
    await page.waitForTimeout(500);
    expect(await terminalRowsText(page)).not.toContain("lost-in-frozen-xterm");

    await expect
      .poll(() => outputSubscriptionCount(page), { timeout: 15_000 })
      .toBe(before + 1);
    expect(await remountReasons(page)).toEqual(["output-stalled"]);
    await emitSubscribedPtyOutput(page, "__outputChannelId", "after-recovery", 0);
    await expect.poll(() => terminalRowsText(page)).toContain("after-recovery");
    // The frozen frame is not painted back, and only the new xterm remains.
    expect(await terminalRowsText(page)).not.toContain("STALE-ALT-FRAME");
    await expect(page.locator('[data-acorn-terminal-slot="s-term"] .xterm')).toHaveCount(1);
    // The keyboard follows the rebuilt terminal.
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            document.activeElement?.classList.contains("xterm-helper-textarea") ??
            false,
        ),
      )
      .toBe(true);
    await page.keyboard.type("ls");
    await expect
      .poll(() => page.evaluate(() => ((window as unknown as { __ptyWrites?: string[] }).__ptyWrites ?? []).join("")))
      .toContain("ls");
    // A scheduled kill would fire 250ms after cleanup.
    await page.waitForTimeout(400);
    expect(
      await page.evaluate(() => (window as unknown as { __ptyKills?: unknown[] }).__ptyKills ?? []),
    ).toEqual([]);
  });

  test("Refresh Terminal rebuilds a terminal whose xterm stopped parsing", async ({
    page,
    tauri,
  }) => {
    await seedRecoverableTerminal(tauri);
    await tauri.handle("pty_reset_dec_modes", () => undefined);
    await page.goto("/");
    await page.getByRole("button", { name: /^shell main · Ready$/ }).click();
    await expect.poll(() => outputChannelId(page)).not.toBeNull();
    await emitSubscribedPtyOutput(page, "__outputChannelId", "before-freeze ", 0);
    await expect.poll(() => terminalRowsText(page)).toContain("before-freeze");
    const before = await outputSubscriptionCount(page);

    await freezeNextXtermParse(page);
    await emitSubscribedPtyOutput(page, "__outputChannelId", "lost-in-frozen-xterm", 1);
    await page.locator('[data-tab-drag-handle="s-term"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "Refresh Terminal", exact: true }).click();

    // Refresh resubscribes, then the rebuilt mount subscribes again.
    await expect
      .poll(() => outputSubscriptionCount(page), { timeout: 5_000 })
      .toBe(before + 2);
    expect(await remountReasons(page)).toEqual(["refresh-drain-timeout"]);
    await emitSubscribedPtyOutput(page, "__outputChannelId", "after-refresh-remount", 0);
    await expect.poll(() => terminalRowsText(page)).toContain("after-refresh-remount");
    await expect(page.locator('[data-acorn-terminal-slot="s-term"] .xterm')).toHaveCount(1);
    await page.waitForTimeout(400);
    expect(
      await page.evaluate(() => (window as unknown as { __ptyKills?: unknown[] }).__ptyKills ?? []),
    ).toEqual([]);
  });

  test("applies terminal font smoothing setting to the terminal renderer", async ({
    page,
    tauri,
  }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem(
        "acorn:settings:v1",
        JSON.stringify({ terminal: { fontSmoothing: "subpixel" } }),
      );
    });
    await seedWritableTerminal(tauri);

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();

    const terminal = page.locator("[data-pane-body] .acorn-terminal");
    await expect(terminal).toHaveAttribute(
      "data-acorn-font-smoothing",
      "subpixel",
    );
    await expect
      .poll(() =>
        terminal.evaluate((element) =>
          window
            .getComputedStyle(element)
            .getPropertyValue("-webkit-font-smoothing"),
        ),
      )
      .toBe("subpixel-antialiased");
  });

  test("applies fractional terminal letter spacing to the renderer", async ({
    page,
    tauri,
  }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem(
        "acorn:settings:v1",
        JSON.stringify({ terminal: { letterSpacing: -0.25 } }),
      );
    });
    await seedWritableTerminal(tauri);

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });

    await expect
      .poll(() =>
        page.evaluate(() => {
          const rowContainer =
            document.querySelector<HTMLElement>(".xterm-rows");
          const firstRow =
            document.querySelector<HTMLElement>(".xterm-rows > div");
          return {
            letterSpacing: Number.parseFloat(
              rowContainer?.style.letterSpacing ?? "",
            ),
            firstRowWidth: firstRow?.style.width ?? null,
          };
        }),
      )
      .toMatchObject({
        letterSpacing: expect.closeTo(-0.25, 0.05),
        firstRowWidth: expect.stringMatching(/\.\d+px$/),
      });
  });

  test("keeps fractional letter spacing while an alt-screen TUI is scrolled", async ({
    page,
    tauri,
  }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem(
        "acorn:settings:v1",
        JSON.stringify({ terminal: { letterSpacing: -0.25 } }),
      );
    });
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as { __scrollLetterChannelId?: number };
      w.__scrollLetterChannelId = channel.id;
      return 1;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __scrollLetterChannelId?: number })
              .__scrollLetterChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const readSpacing = () =>
      page.evaluate(() => {
        const rows = document.querySelector<HTMLElement>(".xterm-rows");
        return rows?.style.letterSpacing ?? null;
      });

    await expect.poll(readSpacing).not.toBe("");
    const before = await readSpacing();
    expect(before).not.toBeNull();

    await emitSubscribedPtyOutput(
      page,
      "__scrollLetterChannelId",
      "\x1b[?1049h\x1b[?1002h\x1b[?1006h\x1b[2J\x1b[H",
      0,
    );
    for (let n = 1; n <= 8; n++) {
      await page.evaluate(() => {
        document.querySelector<HTMLElement>(".xterm-screen")?.dispatchEvent(
          new WheelEvent("wheel", {
            deltaY: 100,
            deltaMode: WheelEvent.DOM_DELTA_PIXEL,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await emitSubscribedPtyOutput(
        page,
        "__scrollLetterChannelId",
        `\x1b[H\x1b[2Kclaude frame ${n}`,
        n,
      );
    }

    await expect.poll(readSpacing).toBe(before);
  });

  test("keeps a normal-buffer overlay TUI to a single copy while scrolling", async ({
    page,
    tauri,
  }) => {
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as { __grokScrollChannelId?: number };
      w.__grokScrollChannelId = channel.id;
      return 1;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __grokScrollChannelId?: number })
              .__grokScrollChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const frame = (n: number) => {
      let out = "\x1b[H";
      for (let r = 1; r <= 12; r++) {
        out += `\x1b[${r};1Hgrok row ${r} tick ${n}\x1b[K`;
      }
      return out;
    };

    await emitSubscribedPtyOutput(
      page,
      "__grokScrollChannelId",
      `\x1b[?1002h\x1b[?1006h\x1b[2J${frame(0)}`,
      0,
    );
    await expect(page.locator(".xterm")).toContainText("grok row 1 tick 0");

    const readState = () =>
      page.evaluate(() => {
        const viewport = document.querySelector<HTMLElement>(".xterm-viewport");
        const rowTexts = Array.from(
          document.querySelectorAll(".xterm-rows > div"),
        )
          .map((el) => (el.textContent ?? "").trim())
          .filter((t) => t.length > 0);
        return {
          scrollHeight: viewport?.scrollHeight ?? 0,
          dupTicks: rowTexts.filter((t) => t.includes("grok row 1 tick"))
            .length,
        };
      });

    const before = await readState();
    expect(before.dupTicks).toBe(1);

    for (let n = 1; n <= 8; n++) {
      await page.evaluate(() => {
        document.querySelector<HTMLElement>(".xterm-screen")?.dispatchEvent(
          new WheelEvent("wheel", {
            deltaY: 100,
            deltaMode: WheelEvent.DOM_DELTA_PIXEL,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await emitSubscribedPtyOutput(page, "__grokScrollChannelId", frame(n), n);
    }

    await expect
      .poll(async () => page.locator(".xterm").innerText())
      .toContain("grok row 1 tick 8");
    const after = await readState();
    expect(after.scrollHeight).toBe(before.scrollHeight);
    expect(after.dupTicks).toBe(1);
  });

  test("applies terminal line height setting to xterm rows", async ({
    page,
    tauri,
  }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem(
        "acorn:settings:v1",
        JSON.stringify({ terminal: { fontSize: 20, lineHeight: 2 } }),
      );
    });
    await seedWritableTerminal(tauri);

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();

    const firstRow = page
      .locator("[data-pane-body] .xterm-rows > div")
      .first();
    await firstRow.waitFor({ state: "attached" });
    await expect
      .poll(() =>
        firstRow.evaluate((element) => element.getBoundingClientRect().height),
      )
      .toBeGreaterThan(30);
  });

  test("normalizes no-break spaces when pasting shell commands", async ({
    page,
    tauri,
  }) => {
    await seedWritableTerminal(tauri);

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await page.waitForTimeout(150);
    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });

    await page.evaluate(() => {
      const ta = document.querySelector<HTMLTextAreaElement>(
        ".xterm-helper-textarea",
      );
      if (!ta) throw new Error("xterm helper textarea missing");
      const event = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(event, "clipboardData", {
        value: {
          getData: (type: string) =>
            type === "text/plain" ? "pnpm\u00a0run\u202fdev" : "",
          files: { length: 0 },
          items: { length: 0 },
          types: ["text/plain"],
        },
      });
      ta.dispatchEvent(event);
    });

    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __ptyWrites?: string[] }).__ptyWrites,
        ),
      )
      .toEqual(["pnpm run dev"]);
  });

  test("detects image-paste agents on demand instead of polling on output", async ({
    page,
    tauri,
  }) => {
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __agentProbeOutputChannelId?: number;
      };
      w.__agentProbeOutputChannelId = channel.id;
      return 1;
    });
    await tauri.handle("detect_session_agent", () => {
      const w = window as unknown as {
        __agentProbeCalls?: number;
        __imagePasteAgentActive?: boolean;
      };
      w.__agentProbeCalls = (w.__agentProbeCalls ?? 0) + 1;
      return {
        claude: w.__imagePasteAgentActive ? "claude-session" : null,
        codex: null,
        antigravity: null,
        grok: null,
      };
    });
    await stubClipboardImagePersistence(tauri);

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __agentProbeOutputChannelId?: number })
              .__agentProbeOutputChannelId ?? null,
        ),
      )
      .not.toBeNull();

    await emitSubscribedPtyOutput(
      page,
      "__agentProbeOutputChannelId",
      "streaming one\r\n",
    );
    await emitSubscribedPtyOutput(
      page,
      "__agentProbeOutputChannelId",
      "streaming two\r\n",
      1,
    );
    await page.waitForTimeout(650);

    expect(
      await page.evaluate(
        () =>
          (window as unknown as { __agentProbeCalls?: number })
            .__agentProbeCalls ?? 0,
      ),
    ).toBe(0);

    await page.evaluate(() => {
      (
        window as unknown as {
          __imagePasteAgentActive?: boolean;
          __ptyWrites?: string[];
        }
      ).__imagePasteAgentActive = true;
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
      window.dispatchEvent(
        new CustomEvent("acorn:terminal-paste", {
          detail: { sessionId: "s-term" },
        }),
      );
    });

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __agentProbeCalls?: number })
              .__agentProbeCalls ?? 0,
        ),
      )
      .toBe(1);
    const isMac = await page.evaluate(() =>
      /Mac|iP(hone|od|ad)/.test(navigator.platform),
    );
    if (isMac) {
      await expect
        .poll(() =>
          page.evaluate(
            () => (window as unknown as { __ptyWrites?: string[] }).__ptyWrites,
          ),
        )
        .toEqual(["\x16"]);
    } else {
      await expect
        .poll(async () => {
          const writes = await page.evaluate(
            () => (window as unknown as { __ptyWrites?: string[] }).__ptyWrites,
          );
          return writes?.[0] ?? "";
        })
        .toMatch(
          /clipboard-attachments\/clipboard-[0-9a-f]{32}\.png $/,
        );
    }
  });

  test("does not write selected terminal text on right-click by default", async ({
    page,
    tauri,
  }) => {
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __contextPasteChannelId?: number;
      };
      w.__contextPasteChannelId = channel.id;
      return 1;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __contextPasteChannelId?: number })
              .__contextPasteChannelId ?? null,
        ),
      )
      .not.toBeNull();

    await emitSubscribedPtyOutput(
      page,
      "__contextPasteChannelId",
      "run-selected\r\n",
    );
    await expect(page.locator(".xterm")).toContainText("run-selected");
    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });

    await rightClickSelectedTerminalText(page, "run-selected");
    await page.waitForTimeout(150);

    expect(
      await page.evaluate(
        () => (window as unknown as { __ptyWrites?: string[] }).__ptyWrites,
      ),
    ).toEqual([]);
  });

  test("writes selected terminal text on right-click when enabled", async ({
    page,
    tauri,
  }) => {
    await enableTerminalRightClickPasteSelection(page);
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __contextPasteChannelId?: number;
      };
      w.__contextPasteChannelId = channel.id;
      return 1;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __contextPasteChannelId?: number })
              .__contextPasteChannelId ?? null,
        ),
      )
      .not.toBeNull();

    await emitSubscribedPtyOutput(
      page,
      "__contextPasteChannelId",
      "run-selected\r\n",
    );
    await expect(page.locator(".xterm")).toContainText("run-selected");
    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });

    await rightClickSelectedTerminalText(page, "run-selected");

    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __ptyWrites?: string[] }).__ptyWrites,
        ),
      )
      .toEqual(["run-selected"]);
  });

  test("writes selected terminal text on right-click while a TUI holds mouse tracking", async ({
    page,
    tauri,
  }) => {
    await enableTerminalRightClickPasteSelection(page);
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __contextPasteChannelId?: number;
      };
      w.__contextPasteChannelId = channel.id;
      return 1;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __contextPasteChannelId?: number })
              .__contextPasteChannelId ?? null,
        ),
      )
      .not.toBeNull();

    await emitSubscribedPtyOutput(
      page,
      "__contextPasteChannelId",
      "run-selected\r\n",
    );
    await expect(page.locator(".xterm")).toContainText("run-selected");

    // Have the "agent" enable mouse tracking exactly as claude/vim do. xterm
    // disables its selection service in response, so a plain drag now routes to
    // the PTY as a mouse report instead of selecting — the regression this
    // covers. The Option/Shift force modifier is the only way back to a
    // selection, which the right-click paste then needs.
    await emitSubscribedPtyOutput(
      page,
      "__contextPasteChannelId",
      "\x1b[?1000h\x1b[?1006h",
      1,
    );
    await expect(page.locator(".xterm.enable-mouse-events")).toBeAttached();

    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });

    // A plain drag selects (no modifier): the left button is taken over so the
    // drag makes a native selection instead of going to the app.
    await rightClickSelectedTerminalText(page, "run-selected");

    // Assert the pasted text is present rather than the only write, since the
    // gesture can still surface incidental mouse reports.
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __ptyWrites?: string[] }).__ptyWrites,
        ),
      )
      .toContain("run-selected");
  });

  test("forwards a TUI click while right-click paste selection is enabled", async ({
    page,
    tauri,
  }) => {
    await enableTerminalRightClickPasteSelection(page);
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __contextPasteChannelId?: number;
      };
      w.__contextPasteChannelId = channel.id;
      return 1;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __contextPasteChannelId?: number })
              .__contextPasteChannelId ?? null,
        ),
      )
      .not.toBeNull();

    await emitSubscribedPtyOutput(
      page,
      "__contextPasteChannelId",
      "run-selected\r\n",
    );
    await expect(page.locator(".xterm")).toContainText("run-selected");
    await emitSubscribedPtyOutput(
      page,
      "__contextPasteChannelId",
      "\x1b[?1000h\x1b[?1006h",
      1,
    );
    await expect(page.locator(".xterm.enable-mouse-events")).toBeAttached();

    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });

    const screenBox = await page.locator(".xterm-screen").boundingBox();
    expect(screenBox).not.toBeNull();
    await page.mouse.click(screenBox!.x + 12, screenBox!.y + 10);

    await expect
      .poll(() =>
        page.evaluate(() =>
          ((window as unknown as { __ptyWrites?: string[] }).__ptyWrites ?? [])
            .join(""),
        ),
      )
      .toMatch(/\x1b\[<0;\d+;\d+M/);
    await expect
      .poll(() =>
        page.evaluate(() =>
          ((window as unknown as { __ptyWrites?: string[] }).__ptyWrites ?? [])
            .join(""),
        ),
      )
      .toMatch(/\x1b\[<0;\d+;\d+m/);
  });

  test("forwards a slightly jittered TUI click instead of keeping a 1-cell selection", async ({
    page,
    tauri,
  }) => {
    // Large cells so a >8px wobble can still land in the same glyph and hit
    // the post-takeover empty-selection replay, not only the no-drag path.
    await enableTerminalRightClickPasteSelection(page, { fontSize: 24 });
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __contextPasteChannelId?: number;
      };
      w.__contextPasteChannelId = channel.id;
      return 1;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __contextPasteChannelId?: number })
              .__contextPasteChannelId ?? null,
        ),
      )
      .not.toBeNull();

    await emitSubscribedPtyOutput(
      page,
      "__contextPasteChannelId",
      "run-selected\r\n",
    );
    await expect(page.locator(".xterm")).toContainText("run-selected");
    await emitSubscribedPtyOutput(
      page,
      "__contextPasteChannelId",
      "\x1b[?1000h\x1b[?1006h",
      1,
    );
    await expect(page.locator(".xterm.enable-mouse-events")).toBeAttached();

    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });

    const screenBox = await page.locator(".xterm-screen").boundingBox();
    expect(screenBox).not.toBeNull();
    const x = screenBox!.x + 12;
    const y = screenBox!.y + 10;
    await page.mouse.move(x, y);
    await page.mouse.down();
    // Past the 8px takeover, still inside one 24px cell — must stay a click.
    await page.mouse.move(x + 1, y + 10);
    await page.mouse.up();

    await expect
      .poll(() =>
        page.evaluate(() =>
          ((window as unknown as { __ptyWrites?: string[] }).__ptyWrites ?? [])
            .join(""),
        ),
      )
      .toMatch(/\x1b\[<0;\d+;\d+M/);
    await expect
      .poll(() =>
        page.evaluate(() =>
          ((window as unknown as { __ptyWrites?: string[] }).__ptyWrites ?? [])
            .join(""),
        ),
      )
      .toMatch(/\x1b\[<0;\d+;\d+m/);
  });

  test("a jittered click on a terminal link opens it exactly once", async ({
    page,
    tauri,
  }) => {
    // The takeover fires the force-select mousedown on the wobble and the
    // click replay on release. Only the replay may reach xterm's linkifier —
    // if the force-select press primed it too, the passed-through real mouseup
    // would activate the link a second time and open two browser tabs.
    await enableTerminalRightClickPasteSelection(page, { fontSize: 24 });
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as { __linkClickChannelId?: number };
      w.__linkClickChannelId = channel.id;
      return 1;
    });
    await tauri.handle("open_external_url", (args) => {
      const { url } = args as { url: string };
      const w = window as unknown as { __openedUrls?: string[] };
      w.__openedUrls = [...(w.__openedUrls ?? []), url];
      return true;
    });

    await page.goto("/");
    await page.getByRole("button", { name: /^shell main · Ready$/ }).click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __linkClickChannelId?: number })
              .__linkClickChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const linkText = "https://example.com/acorn";
    await emitSubscribedPtyOutput(
      page,
      "__linkClickChannelId",
      `${linkText}\r\n`,
    );
    await expect(page.locator(".xterm")).toContainText(linkText);
    await emitSubscribedPtyOutput(
      page,
      "__linkClickChannelId",
      "\x1b[?1000h\x1b[?1006h",
      1,
    );
    await expect(page.locator(".xterm.enable-mouse-events")).toBeAttached();

    const linkRect = await terminalTextRect(page, linkText);
    expect(linkRect).not.toBeNull();
    const x = linkRect!.left + 10;
    const y = (linkRect!.top + linkRect!.bottom) / 2;
    await page.mouse.move(x, y);
    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });
    await page.mouse.down();
    // Past the 8px takeover threshold, still inside one 24px cell.
    await page.mouse.move(x + 1, y + 10);
    await page.mouse.up();

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            ((window as unknown as { __openedUrls?: string[] }).__openedUrls ??
              []).length,
        ),
      )
      .toBe(1);
    expect(
      await page.evaluate(
        () => (window as unknown as { __openedUrls?: string[] }).__openedUrls,
      ),
    ).toEqual([linkText]);
    expect(
      await page.evaluate(
        () =>
          ((window as unknown as { __ptyWrites?: string[] }).__ptyWrites ?? [])
            .join(""),
      ),
    ).not.toMatch(/\x1b\[</);
  });

  test("a second jittered click on the same terminal link opens it once more", async ({
    page,
    tauri,
  }) => {
    // The first jitter replays one click and leaves xterm remembering that
    // press. The next passthrough mouseup must not open the link again.
    await enableTerminalRightClickPasteSelection(page, { fontSize: 24 });
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as { __linkClickAgainChannelId?: number };
      w.__linkClickAgainChannelId = channel.id;
      return 1;
    });
    await tauri.handle("open_external_url", (args) => {
      const { url } = args as { url: string };
      const w = window as unknown as { __openedUrls?: string[] };
      w.__openedUrls = [...(w.__openedUrls ?? []), url];
      return true;
    });

    await page.goto("/");
    await page.getByRole("button", { name: /^shell main · Ready$/ }).click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __linkClickAgainChannelId?: number })
              .__linkClickAgainChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const linkText = "https://example.com/acorn";
    await emitSubscribedPtyOutput(
      page,
      "__linkClickAgainChannelId",
      `${linkText}\r\n`,
    );
    await expect(page.locator(".xterm")).toContainText(linkText);
    await emitSubscribedPtyOutput(
      page,
      "__linkClickAgainChannelId",
      "\x1b[?1000h\x1b[?1006h",
      1,
    );
    await expect(page.locator(".xterm.enable-mouse-events")).toBeAttached();

    const linkRect = await terminalTextRect(page, linkText);
    expect(linkRect).not.toBeNull();
    const x = linkRect!.left + 10;
    const y = (linkRect!.top + linkRect!.bottom) / 2;
    const jitterClick = async () => {
      await page.mouse.move(x, y + 30);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 1, y + 10);
      await page.mouse.up();
    };
    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });
    await jitterClick();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            ((window as unknown as { __openedUrls?: string[] }).__openedUrls ??
              []).length,
        ),
      )
      .toBe(1);
    await jitterClick();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            ((window as unknown as { __openedUrls?: string[] }).__openedUrls ??
              []).length,
        ),
      )
      .toBe(2);
    await page.waitForTimeout(300);
    expect(
      await page.evaluate(
        () => (window as unknown as { __openedUrls?: string[] }).__openedUrls,
      ),
    ).toEqual([linkText, linkText]);
    expect(
      await page.evaluate(
        () =>
          ((window as unknown as { __ptyWrites?: string[] }).__ptyWrites ?? [])
            .join(""),
      ),
    ).not.toMatch(/\x1b\[</);
  });

  test("a double-click on a terminal link opens it once", async ({
    page,
    tauri,
  }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem(
        "acorn:settings:v1",
        JSON.stringify({ terminal: { fontSize: 24 } }),
      );
    });
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as { __linkDoubleClickChannelId?: number };
      w.__linkDoubleClickChannelId = channel.id;
      return 1;
    });
    await tauri.handle("open_external_url", (args) => {
      const { url } = args as { url: string };
      const w = window as unknown as { __openedUrls?: string[] };
      w.__openedUrls = [...(w.__openedUrls ?? []), url];
      return true;
    });

    await page.goto("/");
    await page.getByRole("button", { name: /^shell main · Ready$/ }).click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __linkDoubleClickChannelId?: number })
              .__linkDoubleClickChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const linkText = "https://example.com/acorn";
    await emitSubscribedPtyOutput(
      page,
      "__linkDoubleClickChannelId",
      `${linkText}\r\n`,
    );
    await expect(page.locator(".xterm")).toContainText(linkText);

    const linkRect = await terminalTextRect(page, linkText);
    expect(linkRect).not.toBeNull();
    const x = linkRect!.left + 10;
    const y = (linkRect!.top + linkRect!.bottom) / 2;
    await page.mouse.move(x, y + 30);
    await page.mouse.dblclick(x, y);
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            ((window as unknown as { __openedUrls?: string[] }).__openedUrls ??
              []).length,
        ),
      )
      .toBe(1);
    await page.waitForTimeout(300);
    expect(
      await page.evaluate(
        () => (window as unknown as { __openedUrls?: string[] }).__openedUrls,
      ),
    ).toEqual([linkText]);
  });

  test("a TUI link click opens once and is not forwarded to the app", async ({
    page,
    tauri,
  }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem(
        "acorn:settings:v1",
        JSON.stringify({ terminal: { fontSize: 24 } }),
      );
    });
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as { __linkOnceChannelId?: number };
      w.__linkOnceChannelId = channel.id;
      return 1;
    });
    await tauri.handle("open_external_url", (args) => {
      const { url } = args as { url: string };
      const w = window as unknown as { __openedUrls?: string[] };
      w.__openedUrls = [...(w.__openedUrls ?? []), url];
      return true;
    });

    await page.goto("/");
    await page.getByRole("button", { name: /^shell main · Ready$/ }).click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __linkOnceChannelId?: number })
              .__linkOnceChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const linkText = "https://example.com/acorn";
    await emitSubscribedPtyOutput(
      page,
      "__linkOnceChannelId",
      `${linkText}\r\n`,
    );
    await expect(page.locator(".xterm")).toContainText(linkText);
    await emitSubscribedPtyOutput(
      page,
      "__linkOnceChannelId",
      "\x1b[?1000h\x1b[?1006h",
      1,
    );
    await expect(page.locator(".xterm.enable-mouse-events")).toBeAttached();

    const linkRect = await terminalTextRect(page, linkText);
    expect(linkRect).not.toBeNull();
    const x = linkRect!.left + 10;
    const y = (linkRect!.top + linkRect!.bottom) / 2;
    await page.mouse.move(x, y);
    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });
    await page.mouse.click(x, y);

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            ((window as unknown as { __openedUrls?: string[] }).__openedUrls ??
              []).length,
        ),
      )
      .toBe(1);
    expect(
      await page.evaluate(
        () =>
          ((window as unknown as { __ptyWrites?: string[] }).__ptyWrites ?? [])
            .join(""),
      ),
    ).not.toMatch(/\x1b\[</);

    const modifier = process.platform === "darwin" ? "Meta" : "Control";
    await page.keyboard.down(modifier);
    await page.mouse.click(x, y);
    await page.keyboard.up(modifier);
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            ((window as unknown as { __openedUrls?: string[] }).__openedUrls ??
              []).length,
        ),
      )
      .toBe(2);
    expect(
      await page.evaluate(
        () =>
          ((window as unknown as { __ptyWrites?: string[] }).__ptyWrites ?? [])
            .join(""),
      ),
    ).not.toMatch(/\x1b\[</);
    expect(
      await page.evaluate(
        () => (window as unknown as { __openedUrls?: string[] }).__openedUrls,
      ),
    ).toEqual([linkText, linkText]);
  });

  test("modifier-click link mode still forwards a plain TUI click", async ({
    page,
    tauri,
  }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem(
        "acorn:settings:v1",
        JSON.stringify({
          terminal: { fontSize: 24, linkActivation: "modifier-click" },
        }),
      );
    });
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as { __linkModifierChannelId?: number };
      w.__linkModifierChannelId = channel.id;
      return 1;
    });
    await tauri.handle("open_external_url", (args) => {
      const { url } = args as { url: string };
      const w = window as unknown as { __openedUrls?: string[] };
      w.__openedUrls = [...(w.__openedUrls ?? []), url];
      return true;
    });

    await page.goto("/");
    await page.getByRole("button", { name: /^shell main · Ready$/ }).click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __linkModifierChannelId?: number })
              .__linkModifierChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const linkText = "https://example.com/acorn";
    await emitSubscribedPtyOutput(
      page,
      "__linkModifierChannelId",
      `${linkText}\r\n`,
    );
    await expect(page.locator(".xterm")).toContainText(linkText);
    await emitSubscribedPtyOutput(
      page,
      "__linkModifierChannelId",
      "\x1b[?1000h\x1b[?1006h",
      1,
    );
    await expect(page.locator(".xterm.enable-mouse-events")).toBeAttached();

    const linkRect = await terminalTextRect(page, linkText);
    expect(linkRect).not.toBeNull();
    const x = linkRect!.left + 10;
    const y = (linkRect!.top + linkRect!.bottom) / 2;
    await page.mouse.move(x, y);
    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
      (window as unknown as { __openedUrls?: string[] }).__openedUrls = [];
    });
    await page.mouse.click(x, y);

    await expect
      .poll(() =>
        page.evaluate(() =>
          ((window as unknown as { __ptyWrites?: string[] }).__ptyWrites ?? [])
            .join(""),
        ),
      )
      .toMatch(/\x1b\[<0;\d+;\d+M/);
    expect(
      await page.evaluate(
        () => (window as unknown as { __openedUrls?: string[] }).__openedUrls ?? [],
      ),
    ).toEqual([]);

    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });
    const modifier = process.platform === "darwin" ? "Meta" : "Control";
    await page.keyboard.down(modifier);
    await page.mouse.click(x, y);
    await page.keyboard.up(modifier);
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            ((window as unknown as { __openedUrls?: string[] }).__openedUrls ??
              []).length,
        ),
      )
      .toBe(1);
    expect(
      await page.evaluate(
        () =>
          ((window as unknown as { __ptyWrites?: string[] }).__ptyWrites ?? [])
            .join(""),
      ),
    ).not.toMatch(/\x1b\[</);
  });

  test("modifier clicks on a TUI link still reach the app unless they are the link chord", async ({
    page,
    tauri,
  }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem(
        "acorn:settings:v1",
        JSON.stringify({ terminal: { fontSize: 24 } }),
      );
    });
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as { __linkReportChannelId?: number };
      w.__linkReportChannelId = channel.id;
      return 1;
    });
    await tauri.handle("open_external_url", (args) => {
      const { url } = args as { url: string };
      const w = window as unknown as { __openedUrls?: string[] };
      w.__openedUrls = [...(w.__openedUrls ?? []), url];
      return true;
    });

    await page.goto("/");
    await page.getByRole("button", { name: /^shell main · Ready$/ }).click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __linkReportChannelId?: number })
              .__linkReportChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const linkText = "https://example.com/acorn";
    await emitSubscribedPtyOutput(
      page,
      "__linkReportChannelId",
      `${linkText}\r\n`,
    );
    await expect(page.locator(".xterm")).toContainText(linkText);
    await emitSubscribedPtyOutput(
      page,
      "__linkReportChannelId",
      "\x1b[?1000h\x1b[?1006h",
      1,
    );
    await expect(page.locator(".xterm.enable-mouse-events")).toBeAttached();

    const linkRect = await terminalTextRect(page, linkText);
    expect(linkRect).not.toBeNull();
    const x = linkRect!.left + 10;
    const y = (linkRect!.top + linkRect!.bottom) / 2;
    await page.mouse.move(x, y);
    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
      (window as unknown as { __openedUrls?: string[] }).__openedUrls = [];
    });

    const clickWith = async (key: string) => {
      await page.keyboard.down(key);
      await page.mouse.click(x, y);
      await page.keyboard.up(key);
    };
    const ptyWrites = () =>
      page.evaluate(() =>
        ((window as unknown as { __ptyWrites?: string[] }).__ptyWrites ?? []).join(
          "",
        ),
      );
    const openedCount = () =>
      page.evaluate(
        () =>
          ((window as unknown as { __openedUrls?: string[] }).__openedUrls ?? [])
            .length,
      );

    await clickWith("Alt");
    await expect.poll(openedCount).toBe(1);
    expect(await ptyWrites()).toMatch(/\x1b\[<8;/);

    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });
    await clickWith("Shift");
    await expect.poll(openedCount).toBe(2);
    const shiftWrites = await ptyWrites();
    if (process.platform === "darwin") {
      expect(shiftWrites).toMatch(/\x1b\[<4;/);
    } else {
      expect(shiftWrites).not.toMatch(/\x1b\[</);
    }

    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });
    await clickWith("Control");
    await expect.poll(openedCount).toBe(3);
    const ctrlWrites = await ptyWrites();
    if (process.platform === "darwin") {
      expect(ctrlWrites).toMatch(/\x1b\[<16;/);
    } else {
      expect(ctrlWrites).not.toMatch(/\x1b\[</);
    }
  });

  test("drag-selecting a terminal link inside a TUI does not open it", async ({
    page,
    tauri,
  }) => {
    await enableTerminalRightClickPasteSelection(page);
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as { __linkDragChannelId?: number };
      w.__linkDragChannelId = channel.id;
      return 1;
    });
    await tauri.handle("open_external_url", (args) => {
      const { url } = args as { url: string };
      const w = window as unknown as { __openedUrls?: string[] };
      w.__openedUrls = [...(w.__openedUrls ?? []), url];
      return true;
    });

    await page.goto("/");
    await page.getByRole("button", { name: /^shell main · Ready$/ }).click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __linkDragChannelId?: number })
              .__linkDragChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const linkText = "https://example.com/acorn";
    await emitSubscribedPtyOutput(
      page,
      "__linkDragChannelId",
      `${linkText}\r\n`,
    );
    await expect(page.locator(".xterm")).toContainText(linkText);
    await emitSubscribedPtyOutput(
      page,
      "__linkDragChannelId",
      "\x1b[?1000h\x1b[?1006h",
      1,
    );
    await expect(page.locator(".xterm.enable-mouse-events")).toBeAttached();

    // Drag, then right-click: the paste proves the drag kept a selection, so a
    // missing open cannot be mistaken for a drag that never selected anything.
    await rightClickSelectedTerminalText(page, linkText);

    await expect
      .poll(() =>
        page.evaluate(() =>
          ((window as unknown as { __ptyWrites?: string[] }).__ptyWrites ?? [])
            .join(""),
        ),
      )
      .toContain(linkText);
    expect(
      await page.evaluate(
        () =>
          ((window as unknown as { __openedUrls?: string[] }).__openedUrls ?? [])
            .length,
      ),
    ).toBe(0);
  });

  test("drag-select inside a TUI does not send a click to the app", async ({
    page,
    tauri,
  }) => {
    await enableTerminalRightClickPasteSelection(page);
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __contextPasteChannelId?: number;
      };
      w.__contextPasteChannelId = channel.id;
      return 1;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __contextPasteChannelId?: number })
              .__contextPasteChannelId ?? null,
        ),
      )
      .not.toBeNull();

    await emitSubscribedPtyOutput(
      page,
      "__contextPasteChannelId",
      "run-selected\r\n",
    );
    await expect(page.locator(".xterm")).toContainText("run-selected");
    await emitSubscribedPtyOutput(
      page,
      "__contextPasteChannelId",
      "\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h",
      1,
    );
    await expect(page.locator(".xterm.enable-mouse-events")).toBeAttached();

    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });
    await dragSelectTerminalText(page, "run-selected");

    expect(
      await page.evaluate(() =>
        ((window as unknown as { __ptyWrites?: string[] }).__ptyWrites ?? [])
          .join(""),
      ),
    ).not.toMatch(/\x1b\[<0;\d+;\d+M/);
  });

  test("right-to-left drag-select still pastes on right-click while a TUI holds mouse tracking", async ({
    page,
    tauri,
  }) => {
    await enableTerminalRightClickPasteSelection(page);
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __contextPasteChannelId?: number;
      };
      w.__contextPasteChannelId = channel.id;
      return 1;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __contextPasteChannelId?: number })
              .__contextPasteChannelId ?? null,
        ),
      )
      .not.toBeNull();

    await emitSubscribedPtyOutput(
      page,
      "__contextPasteChannelId",
      "run-selected\r\n",
    );
    await expect(page.locator(".xterm")).toContainText("run-selected");
    await emitSubscribedPtyOutput(
      page,
      "__contextPasteChannelId",
      "\x1b[?1000h\x1b[?1006h",
      1,
    );
    await expect(page.locator(".xterm.enable-mouse-events")).toBeAttached();

    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });
    await dragSelectTerminalText(page, "run-selected", "rtl");
    const textRect = await terminalTextRect(page, "run-selected");
    expect(textRect).not.toBeNull();
    await page.mouse.click(textRect!.left + 10, (textRect!.top + textRect!.bottom) / 2, {
      button: "right",
    });

    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __ptyWrites?: string[] }).__ptyWrites,
        ),
      )
      .toContain("run-selected");
  });

  test("a click after drag-select still reaches the TUI", async ({
    page,
    tauri,
  }) => {
    await enableTerminalRightClickPasteSelection(page);
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __contextPasteChannelId?: number;
      };
      w.__contextPasteChannelId = channel.id;
      return 1;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __contextPasteChannelId?: number })
              .__contextPasteChannelId ?? null,
        ),
      )
      .not.toBeNull();

    await emitSubscribedPtyOutput(
      page,
      "__contextPasteChannelId",
      "run-selected\r\n",
    );
    await expect(page.locator(".xterm")).toContainText("run-selected");
    await emitSubscribedPtyOutput(
      page,
      "__contextPasteChannelId",
      "\x1b[?1000h\x1b[?1003h\x1b[?1006h",
      1,
    );
    await expect(page.locator(".xterm.enable-mouse-events")).toBeAttached();

    await dragSelectTerminalText(page, "run-selected");
    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });

    const screenBox = await page.locator(".xterm-screen").boundingBox();
    expect(screenBox).not.toBeNull();
    await page.mouse.click(screenBox!.x + 12, screenBox!.y + 10);

    await expect
      .poll(() =>
        page.evaluate(() =>
          ((window as unknown as { __ptyWrites?: string[] }).__ptyWrites ?? [])
            .join(""),
        ),
      )
      .toMatch(/\x1b\[<0;\d+;\d+M/);
  });

  test("does not write non-terminal selected text on terminal right-click", async ({
    page,
    tauri,
  }) => {
    await enableTerminalRightClickPasteSelection(page);
    await seedWritableTerminal(tauri);

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await page.waitForTimeout(150);
    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });

    await page.evaluate(() => {
      const selected = document.createElement("div");
      selected.textContent = "foreign-selection";
      selected.style.userSelect = "text";
      document.body.appendChild(selected);

      const range = document.createRange();
      range.selectNodeContents(selected);
      const selection = window.getSelection();
      if (!selection) throw new Error("missing document selection");
      selection.removeAllRanges();
      selection.addRange(range);

      const terminal = document.querySelector<HTMLElement>(".acorn-terminal");
      if (!terminal) throw new Error("missing terminal element");
      terminal.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
        }),
      );
    });
    await page.waitForTimeout(150);

    expect(
      await page.evaluate(
        () => (window as unknown as { __ptyWrites?: string[] }).__ptyWrites,
      ),
    ).toEqual([]);
  });

  test("normalizes no-break spaces from direct terminal input", async ({
    page,
    tauri,
  }) => {
    await seedWritableTerminal(tauri);

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await page.waitForTimeout(150);
    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });

    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.insertText("pnpm\u00a0run\u202fdev");

    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            (window as unknown as { __ptyWrites?: string[] }).__ptyWrites ?? []
          ).join(""),
        ),
      )
      .toBe("pnpm run dev");
  });

  test("preserves no-break spaces when terminal Unicode space normalization is disabled", async ({
    page,
    tauri,
  }) => {
    await disableTerminalUnicodeSpaceNormalization(page);
    await seedWritableTerminal(tauri);

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await page.waitForTimeout(150);
    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });

    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.insertText("pnpm\u00a0run\u202fdev");

    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            (window as unknown as { __ptyWrites?: string[] }).__ptyWrites ?? []
          ).join(""),
        ),
      )
      .toBe("pnpm\u00a0run\u202fdev");
  });

  test("normalizes no-break space keypresses before xterm handles them", async ({
    page,
    tauri,
  }) => {
    await seedWritableTerminal(tauri);

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await page.waitForTimeout(150);
    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });

    await page.evaluate(() => {
      const ta = document.querySelector<HTMLTextAreaElement>(
        ".xterm-helper-textarea",
      );
      if (!ta) throw new Error("xterm helper textarea missing");
      const event = new KeyboardEvent("keypress", {
        key: "\u00a0",
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(event, "charCode", { get: () => 0xa0 });
      Object.defineProperty(event, "which", { get: () => 0xa0 });
      ta.dispatchEvent(event);
    });

    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __ptyWrites?: string[] }).__ptyWrites,
        ),
      )
      .toEqual([" "]);
  });

  test("drops desktop file paths into the focused terminal", async ({
    page,
    tauri,
  }) => {
    await seedWritableTerminal(tauri);
    await installNativeDragEventRecorder(tauri);

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await page.waitForTimeout(150);
    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __tauriEventHandlers?: Record<string, number>;
              }
            ).__tauriEventHandlers?.["tauri://drag-drop"] ?? null,
        ),
      )
      .not.toBeNull();

    const terminalBox = await page
      .locator("[data-pane-body] .acorn-terminal")
      .boundingBox();
    expect(terminalBox).not.toBeNull();

    await emitNativeFileDragEvent(
      page,
      "tauri://drag-enter",
      terminalBox!,
      ["/Users/tester/Desktop/PR notes.md"],
    );

    await expect(page.locator('[data-file-drop-hover="terminal"]')).toContainText(
      "Drop into terminal",
    );

    await emitNativeFileDragEvent(
      page,
      "tauri://drag-drop",
      terminalBox!,
      ["/Users/tester/Desktop/PR notes.md"],
    );

    await expect(page.locator('[data-file-drop-hover="terminal"]')).toHaveCount(
      0,
    );

    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __ptyWrites?: string[] }).__ptyWrites,
        ),
      )
      .toEqual(["/Users/tester/Desktop/PR\\ notes.md "]);
  });

  test("keeps the mention prefix for desktop file drops into Claude terminals", async ({
    page,
    tauri,
  }) => {
    await tauri.handle("list_projects", () => [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.handle("list_sessions", () => [
      {
        id: "s-claude",
        name: "claude",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
        agent_provider: "claude",
      },
    ]);
    await tauri.handle("pty_spawn", () => null);
    await tauri.handle("pty_write", (args: unknown) => {
      const w = window as unknown as { __ptyWrites?: string[] };
      w.__ptyWrites = w.__ptyWrites ?? [];
      const { data } = args as { data: string };
      const binary = atob(data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      w.__ptyWrites.push(new TextDecoder().decode(bytes));
      return null;
    });
    await installNativeDragEventRecorder(tauri);

    await page.goto("/");
    await page
      .getByRole("button", { name: /^Claude claude main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });

    const terminalBox = await page
      .locator("[data-pane-body] .acorn-terminal")
      .boundingBox();
    expect(terminalBox).not.toBeNull();

    await emitNativeFileDragEvent(
      page,
      "tauri://drag-drop",
      terminalBox!,
      ["/tmp/demo/src/App.tsx"],
    );

    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __ptyWrites?: string[] }).__ptyWrites,
        ),
      )
      .toEqual(["@src/App.tsx "]);
  });

  test("opens desktop files dropped onto the tab strip as code tabs", async ({
    page,
    tauri,
  }) => {
    await seedWritableTerminal(tauri);
    await installNativeDragEventRecorder(tauri);
    await tauri.handle("fs_grant_external_file", (args: unknown) => {
      const { path } = args as { path: string };
      const w = window as unknown as { __externalFileGrants?: string[] };
      w.__externalFileGrants = w.__externalFileGrants ?? [];
      w.__externalFileGrants.push(path);
      return null;
    });
    await tauri.handle("fs_read_file", (args: unknown) => {
      const { path } = args as { path: string };
      const w = window as unknown as { __externalFileGrants?: string[] };
      if (!w.__externalFileGrants?.includes(path)) {
        throw new Error(`external file was not granted: ${path}`);
      }
      return {
        content: "export const external = true;\n",
        size: 30,
        truncated: false,
        binary: false,
      };
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __tauriEventHandlers?: Record<string, number>;
              }
            ).__tauriEventHandlers?.["tauri://drag-drop"] ?? null,
        ),
      )
      .not.toBeNull();

    const tabStripBox = await page
      .locator('[data-pane-tab-strip="root"]')
      .boundingBox();
    expect(tabStripBox).not.toBeNull();

    await emitNativeFileDragEvent(
      page,
      "tauri://drag-enter",
      tabStripBox!,
      ["/Users/tester/Desktop/external.ts"],
    );

    await expect(page.locator('[data-file-drop-hover="tab"]')).toContainText(
      "Drop to open tab",
    );
    await expect(page.locator('[data-file-drop-hover="tab"]')).toContainText(
      "external.ts",
    );
    await expect(page.locator('[data-file-drop-hover="terminal"]')).toHaveCount(
      0,
    );

    await emitNativeFileDragEvent(
      page,
      "tauri://drag-drop",
      tabStripBox!,
      ["/Users/tester/Desktop/external.ts"],
    );

    await expect(page.locator('[data-file-drop-hover="tab"]')).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: /external\.ts Close tab/ }),
    ).toBeVisible();
    await expect(page.getByText("export const external = true;")).toBeVisible();
  });

  test("opens desktop files dropped onto the hovered split pane", async ({
    page,
    tauri,
  }) => {
    await seedWritableTerminal(tauri);
    await installNativeDragEventRecorder(tauri);
    await tauri.handle("fs_grant_external_file", (args: unknown) => {
      const { path } = args as { path: string };
      const w = window as unknown as { __externalFileGrants?: string[] };
      w.__externalFileGrants = w.__externalFileGrants ?? [];
      w.__externalFileGrants.push(path);
      return null;
    });
    await tauri.handle("fs_read_file", (args: unknown) => {
      const { path } = args as { path: string };
      const w = window as unknown as { __externalFileGrants?: string[] };
      if (!w.__externalFileGrants?.includes(path)) {
        throw new Error(`external file was not granted: ${path}`);
      }
      return {
        content: "export const secondPane = true;\n",
        size: 32,
        truncated: false,
        binary: false,
      };
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await pressHotkey(page, { mod: true, key: "d" });

    const panes = page.locator("[data-pane-body]");
    await expect(panes).toHaveCount(2);
    const secondPane = panes.nth(1);
    const secondPaneId = await secondPane.getAttribute("data-pane-body");
    expect(secondPaneId).not.toBeNull();
    const secondPaneBox = await secondPane.boundingBox();
    expect(secondPaneBox).not.toBeNull();

    await emitNativeFileDragEvent(
      page,
      "tauri://drag-enter",
      secondPaneBox!,
      ["/Users/tester/Desktop/second-pane.ts"],
    );

    await expect(page.locator('[data-file-drop-hover="preview"]')).toContainText(
      "Drop to preview",
    );

    await emitNativeFileDragEvent(
      page,
      "tauri://drag-drop",
      secondPaneBox!,
      ["/Users/tester/Desktop/second-pane.ts"],
    );

    await expect(page.locator('[data-file-drop-hover="preview"]')).toHaveCount(
      0,
    );
    await expect(
      page.getByRole("button", { name: /second-pane\.ts Close tab/ }),
    ).toBeVisible();
    await expect(page.getByText("export const secondPane = true;")).toBeVisible();
    await expect(page.locator("[data-active-pane-indicator]")).toHaveAttribute(
      "data-active-pane-indicator",
      secondPaneId!,
    );
  });

  test("renders emoji grapheme clusters as two-cell terminal glyphs", async ({
    page,
    tauri,
  }) => {
    await tauri.respond("list_projects", [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.respond("list_sessions", [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("pty_spawn", () => null);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __emojiWidthChannelId?: number;
      };
      w.__emojiWidthChannelId = channel.id;
      return 1;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __emojiWidthChannelId?: number })
              .__emojiWidthChannelId ?? null,
        ),
      )
      .not.toBeNull();

    await emitSubscribedPtyOutput(
      page,
      "__emojiWidthChannelId",
      [
        "R: AB",
        'Q: "🦊🌪️⚡🎸🚀🐙🧻🎲🦕"Z',
        "H: A\u2764\uFE0FB",
        "S: A\u{1F44D}\u{1F3FD}B",
        "Z: A\u{1F9D1}\u200D\u{1F4BB}B",
      ].join("\r\n") + "\r\n",
    );
    await expect(page.locator(".xterm-rows")).toContainText("Z: A");

    const { cellWidth, offsets } = await terminalEmojiTrailingOffsets(page);
    const expected = cellWidth * 3;
    for (const offset of Object.values(offsets)) {
      expect(Math.abs(offset - expected)).toBeLessThan(cellWidth * 0.35);
    }
  });

  test("keeps oversized emoji font measurements on the terminal grid", async ({
    page,
    tauri,
  }) => {
    await installOversizedEmojiMeasurement(page);
    await tauri.respond("list_projects", [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.respond("list_sessions", [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("pty_spawn", () => null);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __emojiOverhangChannelId?: number;
      };
      w.__emojiOverhangChannelId = channel.id;
      return 1;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __emojiOverhangChannelId?: number })
              .__emojiOverhangChannelId ?? null,
        ),
      )
      .not.toBeNull();

    await emitSubscribedPtyOutput(
      page,
      "__emojiOverhangChannelId",
      "E: A🦊B\r\n",
    );
    await expect(page.locator(".xterm-rows")).toContainText("E: A");

    const spacing = await terminalEmojiLetterSpacing(page, "E: A", "🦊");
    expect(spacing).toBeLessThan(-1);
  });

  test("keeps oversized emoji measurements on the terminal grid with CJK width heuristic enabled", async ({
    page,
    tauri,
  }) => {
    await enableCjkCellWidthHeuristic(page);
    await installOversizedEmojiMeasurement(page);
    await tauri.respond("list_projects", [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.respond("list_sessions", [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("pty_spawn", () => null);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __emojiOverhangCjkChannelId?: number;
      };
      w.__emojiOverhangCjkChannelId = channel.id;
      return 1;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __emojiOverhangCjkChannelId?: number })
              .__emojiOverhangCjkChannelId ?? null,
        ),
      )
      .not.toBeNull();

    await emitSubscribedPtyOutput(
      page,
      "__emojiOverhangCjkChannelId",
      "E: A🦊B\r\n",
    );
    await expect(page.locator(".xterm-rows")).toContainText("E: A");

    const spacing = await terminalEmojiLetterSpacing(page, "E: A", "🦊");
    expect(spacing).toBeLessThan(-1);
  });

  test("opens file:line terminal links in the code viewer", async ({
    page,
    tauri,
  }) => {
    await tauri.respond("list_projects", [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.respond("list_sessions", [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("pty_spawn", () => null);
    await tauri.handle("pty_cwd", () => "/tmp/demo");
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __fileLinkChannelId?: number;
        [key: string]: unknown;
      };
      w.__fileLinkChannelId = channel.id;
      return 1;
    });
    await tauri.handle("fs_file_exists", (args) => {
      const { path } = args as { path: string };
      const w = window as unknown as { __fsFileExistsCalls?: string[] };
      w.__fsFileExistsCalls = [...(w.__fsFileExistsCalls ?? []), path];
      return path === "/tmp/demo/src/components/FolderPermissionWarmupModal.tsx";
    });
    await tauri.handle("fs_read_file", (args) => {
      const { path } = args as { path: string };
      if (path !== "/tmp/demo/src/components/FolderPermissionWarmupModal.tsx") {
        throw new Error(`unexpected path: ${path}`);
      }
      const lines = Array.from(
        { length: 100 },
        (_, index) => `line ${index + 1}`,
      );
      lines[77] = "target line 78";
      return {
        content: lines.join("\n"),
        size: 1024,
        truncated: false,
        binary: false,
      };
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();

    const linkText = "src/components/FolderPermissionWarmupModal.tsx:78";
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __fileLinkChannelId?: number })
              .__fileLinkChannelId ?? null,
        ),
      )
      .not.toBeNull();
    await page.evaluate((text) => {
      const w = window as unknown as {
        __fileLinkChannelId?: number;
        [key: string]: unknown;
      };
      const id = w.__fileLinkChannelId;
      if (id === undefined) throw new Error("missing terminal output channel");
      const callback = w[`_${id}`] as
        | ((payload: { index: number; message: number[] }) => void)
        | undefined;
      if (!callback) throw new Error("missing terminal output callback");
      callback({
        index: 0,
        message: Array.from(new TextEncoder().encode(`${text}\r\n`)),
      });
    }, linkText);
    await expect(page.locator(".xterm")).toContainText(linkText);
    const screenBox = await page.locator(".xterm-screen").boundingBox();
    expect(screenBox).not.toBeNull();
    await page.mouse.move(screenBox!.x + 12, screenBox!.y + 10);
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            (window as unknown as { __fsFileExistsCalls?: string[] })
              .__fsFileExistsCalls ?? []
          ).includes("/tmp/demo/src/components/FolderPermissionWarmupModal.tsx"),
        ),
      )
      .toBe(true);
    await page.waitForTimeout(30);
    await page.mouse.click(screenBox!.x + 12, screenBox!.y + 10);

    await expect(
      page.getByRole("button", {
        name: /FolderPermissionWarmupModal\.tsx Close tab/,
      }),
    ).toBeVisible();
    await expect(page.locator('[data-acorn-target-line="true"]')).toContainText(
      "target line 78",
    );
  });

  test("opens terminal file links while a TUI holds mouse tracking", async ({
    page,
    tauri,
  }) => {
    // Right-click paste takes the real left press/release over inside a
    // mouse-tracking TUI and replays a synthetic pair. The replay has to land
    // on xterm's screen element: the linkifier listens there, while the mouse
    // protocol and selection listen on the root above it.
    await enableTerminalRightClickPasteSelection(page);
    await tauri.respond("list_projects", [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.respond("list_sessions", [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("pty_spawn", () => null);
    await tauri.handle("pty_cwd", () => "/tmp/demo");
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as { __trackingLinkChannelId?: number };
      w.__trackingLinkChannelId = channel.id;
      return 1;
    });
    await tauri.handle("fs_file_exists", (args) => {
      const { path } = args as { path: string };
      const w = window as unknown as { __fsFileExistsCalls?: string[] };
      w.__fsFileExistsCalls = [...(w.__fsFileExistsCalls ?? []), path];
      return path === "/tmp/demo/src/components/FolderPermissionWarmupModal.tsx";
    });
    await tauri.handle("fs_read_file", (args) => {
      const { path } = args as { path: string };
      if (path !== "/tmp/demo/src/components/FolderPermissionWarmupModal.tsx") {
        throw new Error(`unexpected path: ${path}`);
      }
      const lines = Array.from(
        { length: 100 },
        (_, index) => `line ${index + 1}`,
      );
      lines[77] = "target line 78";
      return {
        content: lines.join("\n"),
        size: 1024,
        truncated: false,
        binary: false,
      };
    });

    await page.goto("/");
    await page.getByRole("button", { name: /^shell main · Ready$/ }).click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __trackingLinkChannelId?: number })
              .__trackingLinkChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const linkText = "src/components/FolderPermissionWarmupModal.tsx:78";
    await emitSubscribedPtyOutput(
      page,
      "__trackingLinkChannelId",
      `${linkText}\r\n`,
    );
    await expect(page.locator(".xterm")).toContainText(linkText);
    await emitSubscribedPtyOutput(
      page,
      "__trackingLinkChannelId",
      "\x1b[?1000h\x1b[?1006h",
      1,
    );
    await expect(page.locator(".xterm.enable-mouse-events")).toBeAttached();

    const linkRect = await terminalTextRect(page, linkText);
    expect(linkRect).not.toBeNull();
    const x = linkRect!.left + 10;
    const y = (linkRect!.top + linkRect!.bottom) / 2;
    await page.mouse.move(x, y);
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            (window as unknown as { __fsFileExistsCalls?: string[] })
              .__fsFileExistsCalls ?? []
          ).includes("/tmp/demo/src/components/FolderPermissionWarmupModal.tsx"),
        ),
      )
      .toBe(true);
    await page.mouse.click(x, y);

    await expect(
      page.getByRole("button", {
        name: /FolderPermissionWarmupModal\.tsx Close tab/,
      }),
    ).toBeVisible();
    await expect(page.locator('[data-acorn-target-line="true"]')).toContainText(
      "target line 78",
    );
  });

  test("opens file-only terminal links in the code viewer", async ({
    page,
    tauri,
  }) => {
    await tauri.respond("list_projects", [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.respond("list_sessions", [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("pty_spawn", () => null);
    await tauri.handle("pty_cwd", () => "/tmp/demo/src/components");
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __fileLinkChannelId?: number;
        [key: string]: unknown;
      };
      w.__fileLinkChannelId = channel.id;
      return 1;
    });
    await tauri.handle("fs_file_exists", (args) => {
      const { path } = args as { path: string };
      const w = window as unknown as { __fsFileExistsCalls?: string[] };
      w.__fsFileExistsCalls = [...(w.__fsFileExistsCalls ?? []), path];
      return path === "/tmp/demo/.claude/rules/typescript/coding-style.md";
    });
    await tauri.handle("fs_read_file", (args) => {
      const { path } = args as { path: string };
      if (path !== "/tmp/demo/.claude/rules/typescript/coding-style.md") {
        throw new Error(`unexpected path: ${path}`);
      }
      return {
        content: "file-only link target\nline 2",
        size: 128,
        truncated: false,
        binary: false,
      };
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();

    const linkText = "../../.claude/rules/typescript/coding-style.md";
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __fileLinkChannelId?: number })
              .__fileLinkChannelId ?? null,
        ),
      )
      .not.toBeNull();
    await page.evaluate((text) => {
      const w = window as unknown as {
        __fileLinkChannelId?: number;
        [key: string]: unknown;
      };
      const id = w.__fileLinkChannelId;
      if (id === undefined) throw new Error("missing terminal output channel");
      const callback = w[`_${id}`] as
        | ((payload: { index: number; message: number[] }) => void)
        | undefined;
      if (!callback) throw new Error("missing terminal output callback");
      callback({
        index: 0,
        message: Array.from(new TextEncoder().encode(`${text}\r\n`)),
      });
    }, linkText);
    await expect(page.locator(".xterm")).toContainText(linkText);
    const screenBox = await page.locator(".xterm-screen").boundingBox();
    expect(screenBox).not.toBeNull();
    await page.mouse.move(screenBox!.x + 12, screenBox!.y + 10);
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            (window as unknown as { __fsFileExistsCalls?: string[] })
              .__fsFileExistsCalls ?? []
          ).includes("/tmp/demo/.claude/rules/typescript/coding-style.md"),
        ),
      )
      .toBe(true);
    await page.waitForTimeout(30);
    await page.mouse.click(screenBox!.x + 12, screenBox!.y + 10);

    await expect(
      page.getByRole("button", {
        name: /coding-style\.md Close tab/,
      }),
    ).toBeVisible();
    await expect(page.getByText("file-only link target")).toBeVisible();
    await expect(page.locator('[data-acorn-target-line="true"]')).toHaveCount(
      0,
    );
  });

  test("opens home-relative terminal file links in the code viewer", async ({
    page,
    tauri,
  }) => {
    await tauri.respond("list_projects", [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.respond("list_sessions", [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("plugin:path|resolve_directory", () => "/Users/tester");
    await tauri.handle("pty_spawn", () => null);
    await tauri.handle("pty_cwd", () => "/tmp/demo");
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __homeFileLinkChannelId?: number;
        [key: string]: unknown;
      };
      w.__homeFileLinkChannelId = channel.id;
      return 1;
    });
    await tauri.handle("fs_file_exists", (args) => {
      const { path } = args as { path: string };
      const w = window as unknown as { __fsFileExistsCalls?: string[] };
      w.__fsFileExistsCalls = [...(w.__fsFileExistsCalls ?? []), path];
      return path === "/Users/tester/projects/acorn/src/App.tsx";
    });
    await tauri.handle("fs_read_file", (args) => {
      const { path } = args as { path: string };
      if (path !== "/Users/tester/projects/acorn/src/App.tsx") {
        throw new Error(`unexpected path: ${path}`);
      }
      return {
        content: "home-relative file link\nresolved target",
        size: 48,
        truncated: false,
        binary: false,
      };
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __homeFileLinkChannelId?: number })
              .__homeFileLinkChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const linkText = "~/projects/acorn/src/App.tsx:2";
    await emitSubscribedPtyOutput(
      page,
      "__homeFileLinkChannelId",
      `${linkText}\r\n`,
    );
    await expect(page.locator(".xterm")).toContainText(linkText);

    const screenBox = await page.locator(".xterm-screen").boundingBox();
    expect(screenBox).not.toBeNull();
    await page.mouse.move(screenBox!.x + 36, screenBox!.y + 10);
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            (window as unknown as { __fsFileExistsCalls?: string[] })
              .__fsFileExistsCalls ?? []
          ).includes("/Users/tester/projects/acorn/src/App.tsx"),
        ),
      )
      .toBe(true);
    await page.waitForTimeout(30);
    await page.mouse.click(screenBox!.x + 36, screenBox!.y + 10);

    await expect(
      page.getByRole("button", {
        name: /App\.tsx Close tab/,
      }),
    ).toBeVisible();
    await expect(page.locator('[data-acorn-target-line="true"]')).toContainText(
      "resolved target",
    );
  });

  test("opens repo-root Acorn worktree file links from a worktree cwd", async ({
    page,
    tauri,
  }) => {
    await tauri.respond("list_projects", [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.respond("list_sessions", [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo/.acorn/worktrees/current",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("pty_spawn", () => null);
    await tauri.handle(
      "pty_cwd",
      () => "/tmp/demo/.acorn/worktrees/current/src",
    );
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __repoRootFileLinkChannelId?: number;
        [key: string]: unknown;
      };
      w.__repoRootFileLinkChannelId = channel.id;
      return 1;
    });
    await tauri.handle("fs_file_exists", (args) => {
      const { path } = args as { path: string };
      const w = window as unknown as { __fsFileExistsCalls?: string[] };
      w.__fsFileExistsCalls = [...(w.__fsFileExistsCalls ?? []), path];
      return (
        path === "/tmp/demo/.acorn/worktrees/other/src/components/RightPanel.tsx"
      );
    });
    await tauri.handle("fs_read_file", (args) => {
      const { path } = args as { path: string };
      if (
        path !== "/tmp/demo/.acorn/worktrees/other/src/components/RightPanel.tsx"
      ) {
        throw new Error(`unexpected path: ${path}`);
      }
      return {
        content: "repo-root worktree link\nresolved target",
        size: 48,
        truncated: false,
        binary: false,
      };
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __repoRootFileLinkChannelId?: number })
              .__repoRootFileLinkChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const linkText =
      ".acorn/worktrees/other/src/components/RightPanel.tsx:2";
    await emitSubscribedPtyOutput(
      page,
      "__repoRootFileLinkChannelId",
      `${linkText}\r\n`,
    );
    await expect(page.locator(".xterm")).toContainText(linkText);

    const screenBox = await page.locator(".xterm-screen").boundingBox();
    expect(screenBox).not.toBeNull();
    await page.mouse.move(screenBox!.x + 12, screenBox!.y + 10);
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            (window as unknown as { __fsFileExistsCalls?: string[] })
              .__fsFileExistsCalls ?? []
          ).includes(
            "/tmp/demo/.acorn/worktrees/other/src/components/RightPanel.tsx",
          ),
        ),
      )
      .toBe(true);
    await page.waitForTimeout(30);
    await page.mouse.click(screenBox!.x + 12, screenBox!.y + 10);

    await expect(
      page.getByRole("button", {
        name: /RightPanel\.tsx Close tab/,
      }),
    ).toBeVisible();
    await expect(page.locator('[data-acorn-target-line="true"]')).toContainText(
      "resolved target",
    );
  });

  test("does not underline or open missing file terminal links", async ({
    page,
    tauri,
  }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem(
        "acorn:settings:v1",
        JSON.stringify({ terminal: { linkActivation: "modifier-click" } }),
      );
    });
    await tauri.respond("list_projects", [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.respond("list_sessions", [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("pty_spawn", () => null);
    await tauri.handle("pty_cwd", () => "/tmp/demo");
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __missingFileLinkChannelId?: number;
        [key: string]: unknown;
      };
      w.__missingFileLinkChannelId = channel.id;
      return 1;
    });
    await tauri.handle("fs_file_exists", (args) => {
      const { path } = args as { path: string };
      const w = window as unknown as { __fsFileExistsCalls?: string[] };
      w.__fsFileExistsCalls = [...(w.__fsFileExistsCalls ?? []), path];
      return false;
    });
    await tauri.handle("fs_read_file", () => {
      throw new Error("missing file link should not be opened");
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __missingFileLinkChannelId?: number })
              .__missingFileLinkChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const linkText = "src/missing-file.tsx:10";
    await emitSubscribedPtyOutput(
      page,
      "__missingFileLinkChannelId",
      `${linkText}\r\n`,
    );
    await expect(page.locator(".xterm")).toContainText(linkText);

    const screenBox = await page.locator(".xterm-screen").boundingBox();
    expect(screenBox).not.toBeNull();
    await page.mouse.move(screenBox!.x + 12, screenBox!.y + 10);
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            (window as unknown as { __fsFileExistsCalls?: string[] })
              .__fsFileExistsCalls ?? []
          ).includes("/tmp/demo/src/missing-file.tsx"),
        ),
      )
      .toBe(true);
    await expect(
      page.locator('[data-acorn-terminal-link-underline="true"]'),
    ).toHaveCount(0);
    await expect(
      page.getByRole("tooltip", { name: /to open link/ }),
    ).toHaveCount(0);

    const modifier = process.platform === "darwin" ? "Meta" : "Control";
    await page.keyboard.down(modifier);
    await page.mouse.click(screenBox!.x + 12, screenBox!.y + 10);
    await page.keyboard.up(modifier);
    await page.waitForTimeout(150);

    await expect(
      page.getByRole("button", {
        name: /missing-file\.tsx Close tab/,
      }),
    ).toHaveCount(0);
  });

  test("reports permission errors when opening terminal file links", async ({
    page,
    tauri,
  }) => {
    await tauri.respond("list_projects", [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.respond("list_sessions", [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("pty_spawn", () => null);
    await tauri.handle("pty_cwd", () => "/tmp/demo");
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __permissionFileLinkChannelId?: number;
        [key: string]: unknown;
      };
      w.__permissionFileLinkChannelId = channel.id;
      return 1;
    });
    await tauri.handle("fs_file_exists", () => {
      throw new Error("permission denied while checking file");
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __permissionFileLinkChannelId?: number;
              }
            ).__permissionFileLinkChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const linkText = "src/private.tsx:10";
    await emitSubscribedPtyOutput(
      page,
      "__permissionFileLinkChannelId",
      `${linkText}\r\n`,
    );
    await expect(page.locator(".xterm")).toContainText(linkText);

    const screenBox = await page.locator(".xterm-screen").boundingBox();
    expect(screenBox).not.toBeNull();
    await page.mouse.move(screenBox!.x + 12, screenBox!.y + 10);
    await page.waitForTimeout(30);
    await page.mouse.click(screenBox!.x + 12, screenBox!.y + 10);

    await expect(
      page.getByText(
        "Failed to open terminal file link: permission denied while checking file",
      ),
    ).toBeVisible();
  });

  test("opens terminal file URLs in Acorn after click", async ({
    page,
    tauri,
  }) => {
    await tauri.respond("list_projects", [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.respond("list_sessions", [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("pty_spawn", () => null);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __fileUrlLinkChannelId?: number;
      };
      w.__fileUrlLinkChannelId = channel.id;
      return 1;
    });
    await tauri.handle("fs_grant_external_file", (args) => {
      const { path } = args as { path: string };
      const w = window as unknown as { __fileUrlGrants?: string[] };
      w.__fileUrlGrants = [...(w.__fileUrlGrants ?? []), path];
      return null;
    });
    await tauri.handle("fs_prepare_asset", (args) => {
      const { path } = args as { path: string };
      const w = window as unknown as { __fileUrlGrants?: string[] };
      if (!w.__fileUrlGrants?.includes(path)) {
        throw new Error(`terminal file URL was not granted: ${path}`);
      }
      return {
        size: 512,
        asset_path: path,
        capability: "e2e-terminal-image-capability",
      };
    });
    await tauri.handle("fs_read_file", () => {
      throw new Error("terminal image file URLs should use the media viewer");
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __fileUrlLinkChannelId?: number })
              .__fileUrlLinkChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const uri =
      "file:///Users/tester/.codex/generated_images/run/preview%20image%20(1).png";
    const path =
      "/Users/tester/.codex/generated_images/run/preview image (1).png";
    await emitSubscribedPtyOutput(
      page,
      "__fileUrlLinkChannelId",
      `Saved to: ${uri}\r\n`,
    );
    await expect(page.locator(".xterm")).toContainText(uri);

    const textRect = await terminalTextRect(page, uri);
    expect(textRect).not.toBeNull();
    const x = textRect!.left + Math.min(12, textRect!.width / 2);
    const y = (textRect!.top + textRect!.bottom) / 2;
    await page.mouse.move(x, y);
    await page.waitForTimeout(50);
    expect(
      await page.evaluate(
        () =>
          (window as unknown as { __fileUrlGrants?: string[] })
            .__fileUrlGrants ?? [],
      ),
    ).toEqual([]);

    await page.mouse.click(x, y);

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __fileUrlGrants?: string[] })
              .__fileUrlGrants ?? [],
        ),
      )
      .toContain(path);
    await expect(
      page.getByRole("button", { name: /preview image \(1\)\.png Close tab/ }),
    ).toBeVisible();
    await expect(
      page.locator('[data-acorn-media-viewer="image"]'),
    ).toBeVisible();
    await expect(page.locator('img[alt="preview image (1).png"]')).toBeVisible();
  });

  test("surfaces terminal file URL grant failures", async ({ page, tauri }) => {
    await tauri.respond("list_projects", [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.respond("list_sessions", [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("pty_spawn", () => null);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __deniedFileUrlLinkChannelId?: number;
      };
      w.__deniedFileUrlLinkChannelId = channel.id;
      return 1;
    });
    await tauri.handle("fs_grant_external_file", () => {
      throw new Error("filesystem access denied");
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __deniedFileUrlLinkChannelId?: number;
              }
            ).__deniedFileUrlLinkChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const uri = "file:///Users/tester/Desktop/private.txt";
    await emitSubscribedPtyOutput(
      page,
      "__deniedFileUrlLinkChannelId",
      `Saved to: ${uri}\r\n`,
    );
    await expect(page.locator(".xterm")).toContainText(uri);

    const textRect = await terminalTextRect(page, uri);
    expect(textRect).not.toBeNull();
    await page.mouse.click(
      textRect!.left + Math.min(12, textRect!.width / 2),
      (textRect!.top + textRect!.bottom) / 2,
    );

    await expect(
      page.getByRole("status").filter({
        hasText: "Failed to open terminal file link: filesystem access denied",
      }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: /private\.txt Close tab/ }),
    ).toHaveCount(0);
  });

  test("keeps modifier-click link tooltip mounted while output streams", async ({
    page,
    tauri,
  }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem(
        "acorn:settings:v1",
        JSON.stringify({ terminal: { linkActivation: "modifier-click" } }),
      );
    });
    await tauri.respond("list_projects", [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.respond("list_sessions", [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("pty_spawn", () => null);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __linkTooltipChannelId?: number;
      };
      w.__linkTooltipChannelId = channel.id;
      return 1;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __linkTooltipChannelId?: number })
              .__linkTooltipChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const url = "https://example.test/docs";
    await emitSubscribedPtyOutput(
      page,
      "__linkTooltipChannelId",
      `${url}\r\n`,
    );
    await expect(page.locator(".xterm")).toContainText(url);

    const screenBox = await page.locator(".xterm-screen").boundingBox();
    expect(screenBox).not.toBeNull();
    await page.mouse.move(screenBox!.x + 12, screenBox!.y + 10);

    const tooltip = page.getByRole("tooltip", { name: /to open link/ });
    await expect(tooltip).toBeVisible();
    const underline = page.locator(
      '[data-acorn-terminal-link-underline="true"]',
    );
    await expect(underline).toHaveCount(1);
    await expect(underline.first()).toBeVisible();
    const countXtermUnderlines = () =>
      page.evaluate(
        () =>
          Array.from(
            document.querySelectorAll<HTMLElement>(".xterm-rows span"),
          ).filter((el) =>
            getComputedStyle(el).textDecorationLine.includes("underline"),
          ).length,
      );
    await expect.poll(countXtermUnderlines).toBe(0);
    const initialTooltipPosition = await tooltip.evaluate((el) => ({
      top: (el as HTMLElement).style.top,
      left: (el as HTMLElement).style.left,
    }));
    const initialUnderlinePosition = await underline.first().evaluate((el) => ({
      top: (el as HTMLElement).style.top,
      left: (el as HTMLElement).style.left,
      width: (el as HTMLElement).style.width,
    }));

    await page.evaluate(() => {
      const w = window as unknown as {
        __tooltipRemovalCount?: number;
        __tooltipObserver?: MutationObserver;
      };
      w.__tooltipRemovalCount = 0;
      w.__tooltipObserver?.disconnect();
      w.__tooltipObserver = new MutationObserver((records) => {
        for (const record of records) {
          for (const node of Array.from(record.removedNodes)) {
            if (
              node instanceof HTMLElement &&
              node.getAttribute("role") === "tooltip"
            ) {
              w.__tooltipRemovalCount = (w.__tooltipRemovalCount ?? 0) + 1;
            }
          }
        }
      });
      w.__tooltipObserver.observe(document.body, {
        childList: true,
        subtree: true,
      });
    });

    for (let i = 0; i < 5; i += 1) {
      await emitSubscribedPtyOutput(page, "__linkTooltipChannelId", ".");
      await page.waitForTimeout(30);
      await expect(tooltip).toBeVisible();
      await expect(underline).toHaveCount(1);
      await expect(underline.first()).toBeVisible();
      await expect
        .poll(() =>
          tooltip.evaluate((el) => ({
            top: (el as HTMLElement).style.top,
            left: (el as HTMLElement).style.left,
          })),
        )
        .toEqual(initialTooltipPosition);
      await expect
        .poll(() =>
          underline.first().evaluate((el) => ({
            top: (el as HTMLElement).style.top,
            left: (el as HTMLElement).style.left,
            width: (el as HTMLElement).style.width,
          })),
        )
        .toEqual(initialUnderlinePosition);
      await expect.poll(countXtermUnderlines).toBe(0);
    }

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __tooltipRemovalCount?: number })
              .__tooltipRemovalCount ?? 0,
        ),
      )
      .toBe(0);
    await page.evaluate(() => {
      (window as unknown as { __tooltipObserver?: MutationObserver })
        .__tooltipObserver?.disconnect();
    });
  });

  test("positions link hover underline after Korean prefix text", async ({
    page,
    tauri,
  }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem(
        "acorn:settings:v1",
        JSON.stringify({ terminal: { linkActivation: "modifier-click" } }),
      );
    });
    await tauri.respond("list_projects", [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.respond("list_sessions", [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("pty_spawn", () => null);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __koreanPrefixLinkChannelId?: number;
      };
      w.__koreanPrefixLinkChannelId = channel.id;
      return 1;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __koreanPrefixLinkChannelId?: number })
              .__koreanPrefixLinkChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const url = "https://example.test/docs/api/terminal/interfaces";
    await emitSubscribedPtyOutput(
      page,
      "__koreanPrefixLinkChannelId",
      `문서 링크 ${url}\r\n`,
    );
    await expect(page.locator(".xterm")).toContainText(url);

    const textRect = await terminalTextRect(page, url);
    expect(textRect).not.toBeNull();
    await page.mouse.move(
      textRect!.left + Math.min(12, textRect!.width / 2),
      (textRect!.top + textRect!.bottom) / 2,
    );

    await expect(
      page.getByRole("tooltip", { name: /to open link/ }),
    ).toBeVisible();
    await expect(
      page.locator('[data-acorn-terminal-link-underline="true"]'),
    ).toHaveCount(1);

    const rects = await terminalTextAndUnderlineRects(page, url);
    expect(rects).not.toBeNull();
    expect(Math.abs(rects!.underline.left - rects!.text.left)).toBeLessThan(2);
    expect(Math.abs(rects!.underline.width - rects!.text.width)).toBeLessThan(
      2,
    );
    expect(
      Math.abs(rects!.underline.top - (rects!.text.bottom - 1)),
    ).toBeLessThan(2);
  });

  test("shows stable hover underline for OSC URI terminal links", async ({
    page,
    tauri,
  }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem(
        "acorn:settings:v1",
        JSON.stringify({ terminal: { linkActivation: "modifier-click" } }),
      );
    });
    await tauri.respond("list_projects", [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.respond("list_sessions", [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("pty_spawn", () => null);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __oscLinkChannelId?: number;
      };
      w.__oscLinkChannelId = channel.id;
      return 1;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __oscLinkChannelId?: number })
              .__oscLinkChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const label = "OSC URI";
    await emitSubscribedPtyOutput(
      page,
      "__oscLinkChannelId",
      `\x1b]8;;https://example.test/osc\x1b\\${label}\x1b]8;;\x1b\\\r\n`,
    );
    await expect(page.locator(".xterm")).toContainText(label);

    const screenBox = await page.locator(".xterm-screen").boundingBox();
    expect(screenBox).not.toBeNull();
    await page.mouse.move(screenBox!.x + 12, screenBox!.y + 10);

    await expect(
      page.getByRole("tooltip", { name: /to open link/ }),
    ).toBeVisible();
    await expect(
      page.locator('[data-acorn-terminal-link-underline="true"]'),
    ).toHaveCount(1);
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            Array.from(
              document.querySelectorAll<HTMLElement>(".xterm-rows span"),
            ).filter((el) =>
              getComputedStyle(el).textDecorationLine.includes("underline"),
            ).length,
        ),
      )
      .toBeGreaterThanOrEqual(1);
  });

  test("positions link hover underline with app UI scale", async ({
    page,
    tauri,
  }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem(
        "acorn:settings:v1",
        JSON.stringify({
          appearance: { uiScalePercent: 125 },
          terminal: { linkActivation: "modifier-click" },
        }),
      );
    });
    await tauri.respond("list_projects", [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.respond("list_sessions", [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("pty_spawn", () => null);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __scaledLinkChannelId?: number;
      };
      w.__scaledLinkChannelId = channel.id;
      return 1;
    });

    await page.goto("/");
    await expect
      .poll(() =>
        page.evaluate(() =>
          document.documentElement.style.getPropertyValue("--acorn-ui-scale"),
        ),
      )
      .toBe("1.25");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();

    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __scaledLinkChannelId?: number })
              .__scaledLinkChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const url = "https://example.test/scaled";
    await emitSubscribedPtyOutput(
      page,
      "__scaledLinkChannelId",
      `${url}\r\n`,
    );
    await expect(page.locator(".xterm")).toContainText(url);

    const screenBox = await page.locator(".xterm-screen").boundingBox();
    expect(screenBox).not.toBeNull();
    await page.mouse.move(screenBox!.x + 12, screenBox!.y + 10);

    const underline = page.locator(
      '[data-acorn-terminal-link-underline="true"]',
    );
    await expect(underline).toHaveCount(1);
    await expect(underline.first()).toBeVisible();
    await expect
      .poll(() =>
        underline.first().evaluate((el) => el.parentElement === document.body),
      )
      .toBe(true);

    const rects = await terminalTextAndUnderlineRects(page, url);
    expect(rects).not.toBeNull();
    expect(Math.abs(rects!.underline.left - rects!.text.left)).toBeLessThan(2);
    expect(Math.abs(rects!.underline.width - rects!.text.width)).toBeLessThan(
      2,
    );
    expect(
      Math.abs(rects!.underline.top - (rects!.text.bottom - 1)),
    ).toBeLessThan(2);
  });

  test("submitting a command resyncs the PTY size for agent TUIs", async ({
    page,
    tauri,
  }) => {
    await tauri.handle("list_projects", () => [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.handle("list_sessions", () => [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("pty_spawn", () => null);
    await tauri.handle("pty_resize", (args) => {
      const w = window as unknown as { __ptyResizeCalls?: unknown[] };
      w.__ptyResizeCalls = w.__ptyResizeCalls ?? [];
      w.__ptyResizeCalls.push(args);
      return null;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await page.waitForTimeout(150);
    await page.evaluate(() => {
      (window as unknown as { __ptyResizeCalls?: unknown[] })
        .__ptyResizeCalls = [];
    });
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.press("Enter");

    await expect
      .poll(
        async () =>
          page.evaluate(
            () =>
              (window as unknown as { __ptyResizeCalls?: unknown[] })
                .__ptyResizeCalls?.length ?? 0,
          ),
        { timeout: 1_000 },
      )
      .toBeGreaterThanOrEqual(1);
  });

  test("conversation shortcuts move through terminal conversation prompts", async ({
    page,
    tauri,
  }) => {
    await tauri.handle("list_projects", () => [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.handle("list_sessions", () => [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("pty_spawn", () => null);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as {
        __conversationNavChannelId?: number;
        [key: string]: unknown;
      };
      w.__conversationNavChannelId = channel.id;
      return 1;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __conversationNavChannelId?: number })
              .__conversationNavChannelId ?? null,
        ),
      )
      .not.toBeNull();

    const lines: string[] = [];
    for (let i = 0; i < 10; i++) lines.push(`intro ${i}`);
    lines.push("> first prompt");
    for (let i = 0; i < 18; i++) lines.push(`first answer ${i}`);
    lines.push("> second prompt");
    for (let i = 0; i < 18; i++) lines.push(`second answer ${i}`);
    lines.push("> third prompt");
    for (let i = 0; i < 36; i++) lines.push(`tail ${i}`);
    await emitSubscribedPtyOutput(
      page,
      "__conversationNavChannelId",
      lines.join("\r\n") + "\r\n",
    );
    await expect(page.locator(".xterm-rows")).toContainText("tail 35");

    await page.locator(".xterm-helper-textarea").focus();
    await pressHotkey(page, { mod: true, alt: true, key: "ArrowUp" });
    await expect(page.locator(".xterm-rows")).toContainText("third prompt");

    await pressHotkey(page, { mod: true, alt: true, key: "ArrowUp" });
    await expect(page.locator(".xterm-rows")).toContainText("second prompt");

    await pressHotkey(page, { mod: true, alt: true, key: "ArrowDown" });
    await expect(page.locator(".xterm-rows")).toContainText("third prompt");

    await pressHotkey(page, { mod: true, alt: true, key: "ArrowDown" });
    await expect(page.locator(".xterm-rows")).toContainText("tail 35");
  });

  test("global modifier shortcuts are claimed before terminal key listeners", async ({
    page,
    tauri,
  }) => {
    await tauri.handle("list_projects", () => [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.handle("list_sessions", () => [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "ready",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("pty_spawn", () => null);

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });

    const result = await page.evaluate(() => {
      const textarea = document.querySelector<HTMLTextAreaElement>(
        ".xterm-helper-textarea",
      );
      if (!textarea) throw new Error("xterm helper textarea missing");

      let descendantListenerRan = false;
      textarea.addEventListener(
        "keydown",
        () => {
          descendantListenerRan = true;
        },
        { capture: true, once: true },
      );

      const isMac = /Mac|iPod|iPhone|iPad/.test(navigator.platform);
      const canceled = !textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "e",
          code: "KeyE",
          metaKey: isMac,
          ctrlKey: !isMac,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );

      return { canceled, descendantListenerRan };
    });

    expect(result).toEqual({
      canceled: true,
      descendantListenerRan: false,
    });
  });

  test("copies terminal selection with Ctrl+Shift+C on Windows", async ({
    page,
    tauri,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "platform", {
        get: () => "Win32",
        configurable: true,
      });
    });
    await seedWritableTerminal(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as { __windowsCopyChannelId?: number };
      w.__windowsCopyChannelId = channel.id;
      return 1;
    });
    await tauri.handle("plugin:clipboard-manager|write_text", (args) => {
      const w = window as unknown as { __clipboardWrites?: string[] };
      w.__clipboardWrites = w.__clipboardWrites ?? [];
      w.__clipboardWrites.push((args as { text?: string }).text ?? "");
      return undefined;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    const textarea = page.locator(".xterm-helper-textarea");
    await textarea.waitFor({ state: "attached" });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __windowsCopyChannelId?: number })
              .__windowsCopyChannelId ?? null,
        ),
      )
      .not.toBeNull();

    await emitSubscribedPtyOutput(
      page,
      "__windowsCopyChannelId",
      "windows-copy-selection\r\n",
    );
    await expect(page.locator(".xterm")).toContainText("windows-copy-selection");

    const textRect = await terminalTextRect(page, "windows-copy-selection");
    expect(textRect).not.toBeNull();
    const y = (textRect!.top + textRect!.bottom) / 2;
    await page.mouse.move(textRect!.left + 2, y);
    await page.mouse.down();
    await page.mouse.move(textRect!.left + textRect!.width - 2, y, {
      steps: 8,
    });
    await page.mouse.up();

    const canceled = await textarea.evaluate((element) =>
      !element.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "c",
          code: "KeyC",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );

    expect(canceled).toBe(true);
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __clipboardWrites?: string[] })
              .__clipboardWrites?.at(-1) ?? null,
        ),
      )
      .toBe("windows-copy-selection");
  });

  test("pastes clipboard images as a file mention on Windows instead of Ctrl+V", async ({
    page,
    tauri,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "platform", {
        get: () => "Win32",
        configurable: true,
      });
    });
    await seedWritableTerminal(tauri);
    await stubClipboardImagePersistence(tauri);
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as { __windowsPasteChannelId?: number };
      w.__windowsPasteChannelId = channel.id;
      return 1;
    });
    await tauri.handle("detect_session_agent", () => ({
      claude: null,
      codex: "codex-session",
      antigravity: null,
      grok: null,
    }));

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    const textarea = page.locator(".xterm-helper-textarea");
    await textarea.waitFor({ state: "attached" });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __windowsPasteChannelId?: number })
              .__windowsPasteChannelId ?? null,
        ),
      )
      .not.toBeNull();
    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });

    const canceled = await textarea.evaluate((element) =>
      !element.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "v",
          code: "KeyV",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(canceled).toBe(true);

    await expect
      .poll(async () => {
        const writes = await page.evaluate(
          () => (window as unknown as { __ptyWrites?: string[] }).__ptyWrites,
        );
        return writes?.[0] ?? "";
      })
      .toMatch(/clipboard-attachments\/clipboard-[0-9a-f]{32}\.png $/);
    expect(
      await page.evaluate(
        () => (window as unknown as { __ptyWrites?: string[] }).__ptyWrites,
      ),
    ).not.toContain("\x16");
  });

  test("pastes clipboard text once on Windows Ctrl+V", async ({
    page,
    tauri,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "platform", {
        get: () => "Win32",
        configurable: true,
      });
    });
    await seedWritableTerminal(tauri);
    await tauri.handle("clipboard_snapshot", () => ({
      supported: true,
      changeCount: 1,
      types: ["CF_UNICODETEXT"],
      text: "hello from clipboard",
      hasImage: false,
      mimeType: null,
      extension: null,
      dataB64: null,
    }));
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as { __windowsTextPasteChannelId?: number };
      w.__windowsTextPasteChannelId = channel.id;
      return 1;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();
    const textarea = page.locator(".xterm-helper-textarea");
    await textarea.waitFor({ state: "attached" });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __windowsTextPasteChannelId?: number })
              .__windowsTextPasteChannelId ?? null,
        ),
      )
      .not.toBeNull();
    await page.evaluate(() => {
      (window as unknown as { __ptyWrites?: string[] }).__ptyWrites = [];
    });

    const canceled = await textarea.evaluate((element) =>
      !element.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "v",
          code: "KeyV",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(canceled).toBe(true);

    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __ptyWrites?: string[] }).__ptyWrites,
        ),
      )
      .toEqual(["hello from clipboard"]);
  });

  test("reattaching a live daemon session replays daemon scrollback instead of stale disk scrollback", async ({
    page,
    tauri,
  }) => {
    await tauri.handle("list_projects", () => [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.handle("list_sessions", () => [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "working",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("daemon_list_sessions", () => [
      {
        id: "s-term",
        name: "shell",
        kind: "regular",
        alive: true,
        cwd: "/tmp/demo",
        repo_path: "/tmp/demo",
        branch: "main",
        agent_kind: null,
      },
    ]);
    await tauri.handle("scrollback_load", () => "stale disk snapshot\r\n");
    await tauri.handle("pty_spawn", (args) => {
      const w = window as unknown as { __ptySpawnCalls?: unknown[] };
      w.__ptySpawnCalls = w.__ptySpawnCalls ?? [];
      w.__ptySpawnCalls.push(args);
      return null;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Working$/ })
      .click();

    await expect
      .poll(
        async () =>
          page.evaluate(
            () =>
              (window as unknown as { __ptySpawnCalls?: unknown[] })
                .__ptySpawnCalls?.length ?? 0,
          ),
        { timeout: 5_000 },
      )
      .toBeGreaterThanOrEqual(1);

    const calls = (await page.evaluate(
      () =>
        (window as unknown as { __ptySpawnCalls?: unknown[] }).__ptySpawnCalls,
    )) as Array<{ replayScrollback: boolean }>;

    expect(calls[0].replayScrollback).toBe(true);
    await expect(page.locator(".xterm")).not.toContainText(
      "stale disk snapshot",
    );
  });

  test("reattaching a live overlay restores the serialized frame and cursor", async ({
    page,
    tauri,
  }) => {
    await tauri.handle("list_projects", () => [
      {
        repo_path: "/tmp/demo",
        name: "demo",
        created_at: "2026-01-01T00:00:00Z",
        position: 0,
      },
    ]);
    await tauri.handle("list_sessions", () => [
      {
        id: "s-term",
        name: "shell",
        repo_path: "/tmp/demo",
        worktree_path: "/tmp/demo",
        branch: "main",
        isolated: false,
        status: "working",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:05Z",
        last_message: null,
      },
    ]);
    await tauri.handle("daemon_list_sessions", () => [
      {
        id: "s-term",
        name: "shell",
        kind: "regular",
        alive: true,
        cwd: "/tmp/demo",
        repo_path: "/tmp/demo",
        branch: "main",
        agent_kind: null,
      },
    ]);
    await tauri.handle(
      "scrollback_load",
      () => "\u001b[?1049h\u001b[Hoverlay cursor stays",
    );
    await tauri.handle("pty_spawn", (args) => {
      const w = window as unknown as { __ptySpawnCalls?: unknown[] };
      w.__ptySpawnCalls = w.__ptySpawnCalls ?? [];
      w.__ptySpawnCalls.push(args);
      return null;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Working$/ })
      .click();

    await expect(page.locator(".xterm")).toContainText("overlay cursor stays", {
      timeout: 5_000,
    });
    const calls = (await page.evaluate(
      () =>
        (window as unknown as { __ptySpawnCalls?: unknown[] }).__ptySpawnCalls,
    )) as Array<{ replayScrollback: boolean; preserveScreen: boolean }>;
    expect(calls.some((call) => call.preserveScreen === true)).toBe(true);
    expect(calls.some((call) => call.replayScrollback === false)).toBe(true);
  });

  test("scrollback load failure keeps later terminal saves disabled", async ({
    page,
    tauri,
  }) => {
    await seedWritableTerminal(tauri);
    await tauri.handle("scrollback_load", () => {
      throw new Error("permission denied: /data/scrollback/s-term.txt");
    });
    await tauri.handle("scrollback_save", (args) => {
      const w = window as unknown as { __scrollbackSaveCalls?: unknown[] };
      w.__scrollbackSaveCalls = w.__scrollbackSaveCalls ?? [];
      w.__scrollbackSaveCalls.push(args);
      return undefined;
    });
    await tauri.handle("pty_subscribe_output", (args) => {
      const { channel } = args as { channel: { id: number } };
      const w = window as unknown as { __scrollbackGuardChannelId?: number };
      w.__scrollbackGuardChannelId = channel.id;
      return 1;
    });

    await page.goto("/");
    await page
      .getByRole("button", { name: /^shell main · Ready$/ })
      .click();

    await expect(
      page.getByText(
        /Failed to load saved terminal scrollback.*permission denied: \/data\/scrollback\/s-term\.txt/,
      ),
    ).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __scrollbackGuardChannelId?: number })
              .__scrollbackGuardChannelId ?? null,
        ),
      )
      .not.toBeNull();

    await emitSubscribedPtyOutput(
      page,
      "__scrollbackGuardChannelId",
      "new output must not replace unread data\r\n",
    );
    await expect(page.locator(".xterm")).toContainText(
      "new output must not replace unread data",
    );
    await page.waitForTimeout(1_250);
    expect(
      await page.evaluate(
        () =>
          (window as unknown as { __scrollbackSaveCalls?: unknown[] })
            .__scrollbackSaveCalls?.length ?? 0,
      ),
    ).toBe(0);
  });
});
