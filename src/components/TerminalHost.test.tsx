import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, Session } from "../lib/types";

const mocks = vi.hoisted(() => ({
  daemonListSessions: vi.fn<
    () => Promise<Array<{ id: string; alive: boolean }>>
  >(),
  markTerminalDetaching: vi.fn<(sessionId: string) => void>(),
}));

vi.mock("../lib/api", () => ({
  api: {
    daemonListSessions: mocks.daemonListSessions,
  },
}));

vi.mock("../lib/terminalDetach", () => ({
  markTerminalDetaching: mocks.markTerminalDetaching,
}));

vi.mock("./Terminal", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  return {
    Terminal: ({
      sessionId,
      isActive,
      reduceOutputCadence,
      autoFocusOnActive,
    }: {
      sessionId: string;
      isActive?: boolean;
      reduceOutputCadence?: boolean;
      autoFocusOnActive?: boolean;
    }) =>
      React.createElement("div", {
        "data-testid": "terminal",
        "data-session-id": sessionId,
        "data-active": String(Boolean(isActive)),
        "data-reduced-output-cadence": String(Boolean(reduceOutputCadence)),
        "data-auto-focus-on-active": String(Boolean(autoFocusOnActive)),
      }),
  };
});

import { TerminalHost } from "./TerminalHost";
import { useAppStore } from "../store";
import { defaultTabByGroup } from "../lib/rightPanelGroups";
import { DEFAULT_SETTINGS, useSettings } from "../lib/settings";

const REPO = "/Users/me/repo";

function project(repoPath: string): Project {
  return {
    repo_path: repoPath,
    name: "repo",
    created_at: "2026-01-01T00:00:00Z",
    position: 0,
  };
}

function session(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    name: id,
    repo_path: overrides.repo_path ?? REPO,
    worktree_path:
      overrides.worktree_path ?? `${overrides.repo_path ?? REPO}/.worktrees/${id}`,
    branch: `feat/${id}`,
    isolated: false,
    status: "ready",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    last_message: null,
    title_source: "default",
    kind: "regular",
    owner: { kind: "user" },
    position: null,
    in_worktree: false,
    ...overrides,
  };
}

function resetStore(): void {
  const pane = { id: "root", tabIds: [], activeTabId: null };
  useAppStore.setState(
    {
      sessions: [],
      projects: [project(REPO)],
      workspaces: {
        [REPO]: {
          layout: { kind: "pane", id: "root" },
          panes: { root: pane },
          focusedPaneId: "root",
        },
      },
      activeProject: REPO,
      layout: { kind: "pane", id: "root" },
      panes: { root: pane },
      focusedPaneId: "root",
      activeTabId: null,
      activeSessionId: null,
      workspaceViewMode: "panes",
      terminalPopupSessionId: null,
      rightTab: "commits",
      rightTabByGroup: defaultTabByGroup(),
      workspaceTabs: {},
      prAccountByRepo: {},
      pendingTerminalInput: {},
      sessionNotifications: [],
      multiInputEnabled: false,
      loading: false,
      error: null,
      pendingRemoveId: null,
      pendingRemoveProject: null,
      sessionsLoadedCleanly: true,
      liveInWorktree: {},
      generatingSessionTitleIds: {},
    },
    false,
  );
}

function terminalRows(): Array<{ id: string; active: boolean }> {
  return Array.from(
    document.querySelectorAll<HTMLElement>("[data-testid='terminal']"),
  )
    .map((el) => ({
      id: el.dataset.sessionId ?? "",
      active: el.dataset.active === "true",
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function reducedOutputCadenceSessionIds(): string[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>(
      "[data-reduced-output-cadence='true']",
    ),
  )
    .map((el) => el.dataset.sessionId ?? "")
    .sort();
}

function installWorkspaceSessions(ids: string[]): void {
  const sessions = ids.map((id) => session(id));
  const pane = {
    id: "root",
    tabIds: ids,
    activeTabId: ids[0] ?? null,
  };
  useAppStore.setState((state) => ({
    sessions,
    workspaces: {
      ...state.workspaces,
      [REPO]: {
        layout: { kind: "pane", id: "root" },
        panes: { root: pane },
        focusedPaneId: "root",
      },
    },
    panes: { root: pane },
    activeTabId: pane.activeTabId,
    activeSessionId: pane.activeTabId,
  }));
}

async function focusSession(id: string): Promise<void> {
  await act(async () => {
    useAppStore.setState((state) => {
      const pane = { ...state.panes.root, activeTabId: id };
      return {
        panes: { ...state.panes, root: pane },
        workspaces: {
          ...state.workspaces,
          [REPO]: {
            ...state.workspaces[REPO],
            panes: { root: pane },
          },
        },
        activeTabId: id,
        activeSessionId: id,
      };
    });
    await Promise.resolve();
  });
}

async function flushEffects(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("TerminalHost", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    resetStore();
    useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS) });
    mocks.daemonListSessions.mockResolvedValue([]);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document
      .querySelectorAll("[data-acorn-terminal-limbo]")
      .forEach((el) => el.remove());
    vi.clearAllMocks();
  });

  function render() {
    act(() => {
      root.render(<TerminalHost />);
    });
  }

  it("mounts only terminal sessions visible in the active workspace on first render", () => {
    const active = session("active");
    const inactiveTab = session("inactive-tab");
    const sidePane = session("side-pane");
    const otherProject = session("other-project", {
      repo_path: "/Users/me/other",
      worktree_path: "/Users/me/other",
    });
    const chat = session("chat", { mode: "chat" });
    const layout = {
      kind: "split" as const,
      id: "split",
      direction: "horizontal" as const,
      a: { kind: "pane" as const, id: "root" },
      b: { kind: "pane" as const, id: "side" },
    };
    const panes = {
      root: {
        id: "root",
        tabIds: [active.id, inactiveTab.id, chat.id],
        activeTabId: active.id,
      },
      side: {
        id: "side",
        tabIds: [sidePane.id],
        activeTabId: sidePane.id,
      },
    };

    useAppStore.setState((state) => ({
      sessions: [active, inactiveTab, sidePane, otherProject, chat],
      projects: [...state.projects, project("/Users/me/other")],
      workspaces: {
        ...state.workspaces,
        [REPO]: { layout, panes, focusedPaneId: "root" },
        "/Users/me/other": {
          layout: { kind: "pane", id: "other-root" },
          panes: {
            "other-root": {
              id: "other-root",
              tabIds: [otherProject.id],
              activeTabId: otherProject.id,
            },
          },
          focusedPaneId: "other-root",
        },
      },
      layout,
      panes,
      activeTabId: active.id,
      activeSessionId: active.id,
    }));

    render();

    expect(terminalRows()).toEqual([
      { id: "active", active: true },
      { id: "side-pane", active: true },
    ]);
  });

  it("keeps a terminal mounted after it was visible once", () => {
    const first = session("first");
    const second = session("second");
    const pane = {
      id: "root",
      tabIds: [first.id, second.id],
      activeTabId: first.id,
    };
    useAppStore.setState((state) => ({
      sessions: [first, second],
      workspaces: {
        ...state.workspaces,
        [REPO]: {
          layout: { kind: "pane", id: "root" },
          panes: { root: pane },
          focusedPaneId: "root",
        },
      },
      panes: { root: pane },
      activeTabId: first.id,
      activeSessionId: first.id,
    }));
    render();

    act(() => {
      useAppStore.setState((state) => {
        const nextPane = { ...state.panes.root, activeTabId: second.id };
        return {
          panes: { ...state.panes, root: nextPane },
          workspaces: {
            ...state.workspaces,
            [REPO]: {
              ...state.workspaces[REPO],
              panes: { root: nextPane },
            },
          },
          activeTabId: second.id,
          activeSessionId: second.id,
        };
      });
    });

    expect(terminalRows()).toEqual([
      { id: "first", active: false },
      { id: "second", active: true },
    ]);
  });

  it("parks a background tab in its pane body instead of reparenting it", async () => {
    installWorkspaceSessions(["first", "second"]);
    const paneBody = document.createElement("div");
    paneBody.dataset.paneBody = "root";
    document.body.appendChild(paneBody);
    const slot = (id: string) =>
      document.querySelector<HTMLElement>(`[data-acorn-terminal-slot="${id}"]`);

    render();
    await flushEffects();
    const first = slot("first");
    expect(first?.parentElement).toBe(paneBody);
    expect(first?.dataset.acornTerminalParked).toBeUndefined();

    const append = vi.spyOn(paneBody, "appendChild");
    await focusSession("second");
    await flushEffects();

    expect(first?.parentElement).toBe(paneBody);
    expect(first?.dataset.acornTerminalParked).toBe("true");
    expect(first?.style.visibility).toBe("hidden");
    expect(slot("second")?.parentElement).toBe(paneBody);
    expect(slot("second")?.dataset.acornTerminalParked).toBeUndefined();

    append.mockClear();
    await focusSession("first");
    await flushEffects();

    expect(append).not.toHaveBeenCalled();
    expect(first?.dataset.acornTerminalParked).toBeUndefined();
    expect(first?.style.visibility).toBe("");
    expect(slot("second")?.parentElement).toBe(paneBody);
    expect(slot("second")?.dataset.acornTerminalParked).toBe("true");
    expect(terminalRows()).toEqual([
      { id: "first", active: true },
      { id: "second", active: false },
    ]);
    expect(
      document.querySelector("[data-acorn-terminal-limbo]")?.childElementCount ??
        0,
    ).toBe(0);

    paneBody.remove();
  });

  it("sends a background tab to limbo when its pane body left the document", async () => {
    installWorkspaceSessions(["first", "second"]);
    const paneBody = document.createElement("div");
    paneBody.dataset.paneBody = "root";
    document.body.appendChild(paneBody);

    render();
    await flushEffects();
    const first = document.querySelector<HTMLElement>(
      '[data-acorn-terminal-slot="first"]',
    );
    expect(first?.parentElement).toBe(paneBody);

    paneBody.remove();
    await focusSession("second");
    await flushEffects();

    expect(
      first?.parentElement?.hasAttribute("data-acorn-terminal-limbo"),
    ).toBe(true);
    expect(first?.dataset.acornTerminalParked).toBeUndefined();
  });

  it("moves a popover terminal into the popover body without changing pane selection", async () => {
    installWorkspaceSessions(["first", "second"]);
    const popoverBody = document.createElement("div");
    popoverBody.dataset.terminalPopoverBody = "second";
    document.body.appendChild(popoverBody);

    render();
    await act(async () => {
      useAppStore.getState().openTerminalPopup("second");
      await Promise.resolve();
    });
    await flushEffects();

    expect(terminalRows()).toEqual([
      { id: "first", active: true },
      { id: "second", active: true },
    ]);
    expect(
      popoverBody.querySelector(
        '[data-acorn-terminal-slot="second"] [data-testid="terminal"]',
      ),
    ).not.toBeNull();
    expect(
      popoverBody.querySelector<HTMLElement>(
        '[data-acorn-terminal-slot="second"] [data-testid="terminal"]',
      )?.dataset.autoFocusOnActive,
    ).toBe("true");
    expect(
      document.querySelector<HTMLElement>(
        '[data-acorn-terminal-slot="first"] [data-testid="terminal"]',
      )?.dataset.autoFocusOnActive,
    ).toBe("false");
    expect(useAppStore.getState().activeSessionId).toBe("first");

    popoverBody.remove();
  });

  it("mounts every workspace terminal in its canvas node and reuses it in panes", async () => {
    installWorkspaceSessions(["first", "second"]);
    const firstCanvasBody = document.createElement("div");
    firstCanvasBody.dataset.canvasTerminalBody = "first";
    const secondCanvasBody = document.createElement("div");
    secondCanvasBody.dataset.canvasTerminalBody = "second";
    const paneBody = document.createElement("div");
    paneBody.dataset.paneBody = "root";
    document.body.append(firstCanvasBody, secondCanvasBody, paneBody);
    useAppStore.setState({ workspaceViewMode: "canvas" });

    render();
    await flushEffects();

    const firstTerminal = firstCanvasBody.querySelector<HTMLElement>(
      '[data-acorn-terminal-slot="first"] [data-testid="terminal"]',
    );
    expect(firstTerminal).not.toBeNull();
    expect(
      secondCanvasBody.querySelector(
        '[data-acorn-terminal-slot="second"] [data-testid="terminal"]',
      ),
    ).not.toBeNull();
    expect(terminalRows()).toEqual([
      { id: "first", active: true },
      { id: "second", active: true },
    ]);
    expect(reducedOutputCadenceSessionIds()).toEqual(["second"]);

    await focusSession("second");
    expect(reducedOutputCadenceSessionIds()).toEqual(["first"]);
    await focusSession("first");

    await act(async () => {
      useAppStore.setState({ workspaceViewMode: "panes" });
      await Promise.resolve();
    });
    await flushEffects();

    expect(
      paneBody.querySelector(
        '[data-acorn-terminal-slot="first"] [data-testid="terminal"]',
      ),
    ).toBe(firstTerminal);
    expect(secondCanvasBody.childElementCount).toBe(0);

    firstCanvasBody.remove();
    secondCanvasBody.remove();
    paneBody.remove();
  });

  it("uses the configured resident terminal limit when evicting idle daemon terminals", async () => {
    const ids = ["s1", "s2", "s3", "s4"];
    useSettings.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        terminal: {
          ...DEFAULT_SETTINGS.terminal,
          maxMountedTerminals: 3,
        },
      },
    });
    mocks.daemonListSessions.mockResolvedValue(
      ids.map((id) => ({ id, alive: true })),
    );
    installWorkspaceSessions(ids);
    render();
    await flushEffects();

    for (const id of ids.slice(1)) {
      await focusSession(id);
    }
    await flushEffects();

    expect(mocks.markTerminalDetaching).toHaveBeenCalledWith("s1");
    expect(terminalRows()).toEqual([
      { id: "s2", active: false },
      { id: "s3", active: false },
      { id: "s4", active: true },
    ]);
  });

  it("coalesces daemon eviction probes while a previous probe is pending", async () => {
    const ids = ["s1", "s2", "s3", "s4"];
    useSettings.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        terminal: {
          ...DEFAULT_SETTINGS.terminal,
          maxMountedTerminals: 2,
        },
      },
    });
    let resolveProbe!: (
      sessions: Array<{ id: string; alive: boolean }>,
    ) => void;
    mocks.daemonListSessions.mockReturnValue(
      new Promise((resolve) => {
        resolveProbe = resolve;
      }),
    );
    installWorkspaceSessions(ids);
    render();
    await flushEffects();

    await focusSession("s2");
    await focusSession("s3");
    expect(mocks.daemonListSessions).toHaveBeenCalledTimes(1);

    await focusSession("s4");
    expect(mocks.daemonListSessions).toHaveBeenCalledTimes(1);

    resolveProbe(ids.map((id) => ({ id, alive: true })));
    await flushEffects();
  });

  it("keeps off-screen terminals mounted when resident terminal eviction is disabled", async () => {
    const ids = ["s1", "s2", "s3"];
    useSettings.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        terminal: {
          ...DEFAULT_SETTINGS.terminal,
          maxMountedTerminals: 1,
          detachOffscreenTerminals: false,
        },
      },
    });
    mocks.daemonListSessions.mockResolvedValue(
      ids.map((id) => ({ id, alive: true })),
    );
    installWorkspaceSessions(ids);
    render();
    await flushEffects();

    for (const id of ids.slice(1)) {
      await focusSession(id);
    }
    await flushEffects();

    expect(mocks.daemonListSessions).not.toHaveBeenCalled();
    expect(mocks.markTerminalDetaching).not.toHaveBeenCalled();
    expect(terminalRows()).toEqual([
      { id: "s1", active: false },
      { id: "s2", active: false },
      { id: "s3", active: true },
    ]);
  });
});
