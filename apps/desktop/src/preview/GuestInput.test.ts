import * as NodeVM from "node:vm";

import { describe, expect, it, vi } from "vite-plus/test";

import { routeMouseToFrame, sendPageCommand, toKeyboardInputEvents } from "./GuestInput.ts";

const GUEST_ID = 7;

interface FakeElement {
  readonly localName: string;
  readonly isConnected: boolean;
  getWebContentsId(): number;
  focus(): void;
  blur(): void;
}

/** The app window around a guest, with a stand-in document for the focus scripts to run against. */
const makeHost = () => {
  const makeElement = (localName: string, guestId = -1) => {
    const element: FakeElement = {
      localName,
      isConnected: true,
      getWebContentsId: () => guestId,
      focus: () => {
        state.active = element;
      },
      blur: () => {
        if (state.active === element) state.active = body;
      },
    };
    return element;
  };
  const state = { active: undefined as FakeElement | undefined };
  const body = makeElement("body");
  const composer = makeElement("div");
  const search = makeElement("input");
  const webview = makeElement("webview", GUEST_ID);
  state.active = body;
  const context = NodeVM.createContext({
    document: {
      get activeElement() {
        return state.active;
      },
    },
  });
  return {
    body,
    composer,
    search,
    webview,
    makeElement,
    activeElement: () => state.active,
    hostWebContents: {
      isDestroyed: () => false,
      executeJavaScript: vi.fn(async (script: string) => NodeVM.runInContext(script, context)),
    },
  };
};

/**
 * A guest whose page reports `focusedDocument` for the focus probe. Inside a
 * `host` it holds the window's focus while the host's webview is the active
 * element, and its page takes that focus on a mouse press, as Chromium does.
 */
const makeGuest = ({
  focusedDocument = true,
  host,
  webview = host?.webview,
}: {
  readonly focusedDocument?: boolean;
  readonly host?: ReturnType<typeof makeHost>;
  readonly webview?: FakeElement;
} = {}) => {
  const sendCommand = vi.fn(
    async (method: string, params?: { expression?: string; type?: string }) => {
      if (params?.type === "mousePressed" || params?.type === "touchStart") webview?.focus();
      return method === "Runtime.evaluate" && params?.expression?.endsWith("!== null")
        ? { result: { value: focusedDocument } }
        : { result: {} };
    },
  );
  const webContents = {
    id: webview?.getWebContentsId() ?? GUEST_ID,
    hostWebContents: host?.hostWebContents,
    get focusedFrame() {
      return host && host.activeElement() === webview ? {} : null;
    },
    insertText: vi.fn(async () => {}),
    sendInputEvent: vi.fn(),
    reload: vi.fn(),
    reloadIgnoringCache: vi.fn(),
  };
  return {
    webContents,
    sendCommand,
    send: (method: string, params: Record<string, unknown>, sessionId?: string) =>
      sendPageCommand(
        webContents as unknown as Electron.WebContents,
        { sendCommand } as unknown as Electron.Debugger,
        method,
        params,
        sessionId,
      ),
  };
};

describe("preview guest input", () => {
  it("types into an unfocused guest's own page, not the app's focused field", async () => {
    const guest = makeGuest();
    await guest.send("Input.insertText", { text: "pairing-code" });
    expect(guest.webContents.insertText).toHaveBeenCalledWith("pairing-code");
    expect(guest.sendCommand).not.toHaveBeenCalledWith("Input.insertText", expect.anything());
  });

  it("stops the guest navigation without stopping its embedder", async () => {
    let guestLoading = true;
    let hostLoading = true;
    const guest = {
      stop: () => {
        guestLoading = false;
      },
    };
    const debuggee = {
      sendCommand: async () => {
        hostLoading = false;
        return {};
      },
    };
    await sendPageCommand(
      guest as unknown as Electron.WebContents,
      debuggee as unknown as Electron.Debugger,
      "Page.stopLoading",
      {},
    );
    expect(guestLoading).toBe(false);
    expect(hostLoading).toBe(true);
  });

  it.each([
    {
      method: "Input.dispatchMouseEvent",
      press: "mousePressed",
      release: "mouseReleased",
      failPress: false,
    },
    {
      method: "Input.dispatchTouchEvent",
      press: "touchStart",
      release: "touchEnd",
      failPress: false,
    },
    {
      method: "Input.dispatchMouseEvent",
      press: "mousePressed",
      release: "mouseReleased",
      failPress: true,
    },
  ])(
    "keeps $method releases behind presses waiting for host focus, failed press: $failPress",
    async ({ method, press, release, failPress }) => {
      const captureStarted = Promise.withResolvers<void>();
      const finishCapture = Promise.withResolvers<void>();
      const events: Array<unknown> = [];
      const guest = {
        id: 7,
        focusedFrame: null,
        hostWebContents: {
          isDestroyed: () => false,
          executeJavaScript: async () => {
            captureStarted.resolve();
            await finishCapture.promise;
          },
        },
      };
      const debuggee = {
        sendCommand: async (_method: string, params: Record<string, unknown>) => {
          events.push(params["type"]);
          if (failPress && params["type"] === press) throw new Error("Press failed");
          return {};
        },
      };
      const send = (type: string) =>
        sendPageCommand(
          guest as unknown as Electron.WebContents,
          debuggee as unknown as Electron.Debugger,
          method,
          { type },
        );
      const pressed = send(press);
      await captureStarted.promise;
      const released = send(release);
      finishCapture.resolve();
      const results = await Promise.allSettled([pressed, released]);
      expect(results.map((result) => result.status)).toEqual([
        failPress ? "rejected" : "fulfilled",
        "fulfilled",
      ]);
      expect(events).toEqual([press, release]);
    },
  );

  describe("mouse input over a cross-site frame of a guest the window does not show", () => {
    type Box = readonly [left: number, top: number, right: number, bottom: number];
    // Boxes are in each frame's viewport. The page is scrolled 1000px and holds a cross-site
    // frame with a 10px border and a same-site frame; the cross-site frame, scrolled 300px,
    // holds another cross-site frame.
    const documents: Record<
      string,
      {
        readonly ownFrameId: string;
        readonly scroll: { readonly pageX: number; readonly pageY: number };
        readonly owners: ReadonlyArray<{ border: Box; content: Box; frameId: string }>;
      }
    > = {
      page: {
        ownFrameId: "MAIN",
        scroll: { pageX: 0, pageY: 1000 },
        owners: [
          { border: [0, 89, 620, 409], content: [10, 99, 610, 399], frameId: "CROSS" },
          { border: [700, 0, 900, 200], content: [700, 0, 900, 200], frameId: "SAME" },
        ],
      },
      "session-cross": {
        ownFrameId: "CROSS",
        scroll: { pageX: 0, pageY: 300 },
        owners: [
          { border: [100, 100, 300, 300], content: [100, 100, 300, 300], frameId: "NESTED" },
        ],
      },
      "session-nested": { ownFrameId: "NESTED", scroll: { pageX: 0, pageY: 0 }, owners: [] },
    };
    const inside = ([left, top, right, bottom]: Box, x: number, y: number) =>
      x >= left && x < right && y >= top && y < bottom;
    const makeFramedGuest = (
      frameSessions: ReadonlyMap<string, string> = new Map([
        ["CROSS", "session-cross"],
        ["NESTED", "session-nested"],
      ]),
      unansweredLookup?: string,
    ) => {
      const input: Array<{ sessionId: string | undefined; x: unknown; y: unknown }> = [];
      const lookups: Array<{ sessionId: string | undefined; x: unknown; y: unknown }> = [];
      const sendCommand = vi.fn(
        async (method: string, params: Record<string, unknown>, sessionId?: string) => {
          const document = documents[sessionId ?? "page"]!;
          if (method === "Page.getLayoutMetrics") {
            if (sessionId !== undefined && sessionId === unansweredLookup) {
              return new Promise(() => {});
            }
            return { cssLayoutViewport: document.scroll };
          }
          if (method === "DOM.getNodeForLocation") {
            lookups.push({ sessionId, x: params["x"], y: params["y"] });
            // Chromium hit-tests in document coordinates.
            const x = (params["x"] as number) - document.scroll.pageX;
            const y = (params["y"] as number) - document.scroll.pageY;
            const index = document.owners.findIndex(({ border }) => inside(border, x, y));
            return { backendNodeId: index + 1, frameId: document.ownFrameId };
          }
          const owner = document.owners[(params["backendNodeId"] as number) - 1];
          // A miss lands on the document's root element, which names the document's own frame.
          if (method === "DOM.describeNode") {
            return { node: { frameId: owner?.frameId ?? document.ownFrameId } };
          }
          if (method === "DOM.getBoxModel") {
            const [left, top, right, bottom] = owner!.content;
            return { model: { content: [left, top, right, top, right, bottom, left, bottom] } };
          }
          input.push({ sessionId, x: params["x"], y: params["y"] });
          return {};
        },
      );
      const debuggee = { sendCommand } as unknown as Electron.Debugger;
      const send = (params: Record<string, unknown>, routed: boolean) =>
        sendPageCommand(
          {} as Electron.WebContents,
          debuggee,
          "Input.dispatchMouseEvent",
          params,
          undefined,
          routed ? routeMouseToFrame(debuggee, frameSessions, () => () => {}) : undefined,
        );
      const click = async (x: number, y: number, routed = true) => {
        for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
          await send({ type, x, y }, routed);
        }
      };
      return { click, send, input, lookups };
    };

    it("sends it to the frame under the point, at the frame's own coordinates", async () => {
      const guest = makeFramedGuest();
      await guest.click(75.4, 116.5);
      expect(guest.input).toEqual(
        Array.from({ length: 3 }, () => ({ sessionId: "session-cross", x: 65.4, y: 17.5 })),
      );
      // The lookup takes whole document pixels, so it adds each frame's scroll.
      expect(guest.lookups.slice(0, 2)).toEqual([
        { sessionId: undefined, x: 75, y: 1117 },
        { sessionId: "session-cross", x: 65, y: 318 },
      ]);
    });

    it("follows a cross-site frame inside another", async () => {
      const guest = makeFramedGuest();
      await guest.click(160, 250);
      expect(guest.input[0]).toEqual({ sessionId: "session-nested", x: 50, y: 51 });
    });

    it("keeps input over the page, a same-site frame or a frame's border on the page", async () => {
      const guest = makeFramedGuest();
      await guest.click(650, 50);
      await guest.click(750, 50);
      await guest.click(5, 95);
      expect(guest.input.map(({ sessionId }) => sessionId)).toEqual(Array(9).fill(undefined));
    });

    it("gives the page an event whose frame never answers its lookup", async () => {
      vi.useFakeTimers();
      try {
        const guest = makeFramedGuest(undefined, "session-cross");
        const stalled = guest.click(75, 116);
        await vi.advanceTimersByTimeAsync(3_000);
        await stalled;
        await guest.click(650, 50);
        expect(guest.input.map(({ sessionId }) => sessionId)).toEqual(Array(6).fill(undefined));
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves wheels, pages without cross-site frames, and shown guests to Chromium", async () => {
      const guest = makeFramedGuest();
      await guest.send({ type: "mouseWheel", x: 75, y: 116, deltaY: 100 }, true);
      await guest.click(75, 116, false);
      const bare = makeFramedGuest(new Map());
      await bare.click(75, 116);
      expect([...guest.lookups, ...bare.lookups]).toEqual([]);
      expect([...guest.input, ...bare.input].map(({ sessionId }) => sessionId)).toEqual(
        Array(7).fill(undefined),
      );
    });
  });

  it("refuses input when a cross-site frame holds the unfocused page's focus", async () => {
    const guest = makeGuest({ focusedDocument: false });
    await expect(guest.send("Input.insertText", { text: "secret" })).rejects.toThrow(
      /cross-site frame/,
    );
    expect(guest.webContents.insertText).not.toHaveBeenCalled();
  });

  describe("an agent's mouse input in an unfocused guest", () => {
    const press = { type: "mousePressed", button: "left", x: 4, y: 5, clickCount: 1 };

    it.each([
      { method: "Input.dispatchMouseEvent", input: press, sessionId: undefined },
      { method: "Input.dispatchMouseEvent", input: press, sessionId: "child-frame" },
      { method: "Input.dispatchTouchEvent", input: { type: "touchStart" }, sessionId: undefined },
    ])(
      "hands the app's focused field its focus back after $method in session $sessionId",
      async ({ method, input, sessionId }) => {
        const host = makeHost();
        host.composer.focus();
        const guest = makeGuest({ host });
        await guest.send(method, input, sessionId);
        expect(guest.sendCommand).toHaveBeenCalledWith(method, input, sessionId);
        expect(host.activeElement()).toBe(host.composer);
      },
    );

    it("takes focus off the preview when nothing in the app held it", async () => {
      const host = makeHost();
      const guest = makeGuest({ host });
      await guest.send("Input.dispatchMouseEvent", press);
      expect(host.activeElement()).toBe(host.body);
    });

    it("leaves focus where the person moved it during the click", async () => {
      const host = makeHost();
      host.composer.focus();
      const guest = makeGuest({ host });
      guest.sendCommand.mockImplementationOnce(async () => {
        host.webview.focus();
        host.search.focus();
        return { result: {} };
      });
      await guest.send("Input.dispatchMouseEvent", press);
      expect(host.activeElement()).toBe(host.search);
    });

    it("hands focus back when the click fails", async () => {
      const host = makeHost();
      host.composer.focus();
      const guest = makeGuest({ host });
      guest.sendCommand.mockImplementationOnce(async () => {
        host.webview.focus();
        throw new Error("Target closed");
      });
      await expect(guest.send("Input.dispatchMouseEvent", press)).rejects.toThrow("Target closed");
      expect(host.activeElement()).toBe(host.composer);
    });

    it("restores focus after overlapping clicks in two guests", async () => {
      const host = makeHost();
      host.composer.focus();
      const guest = makeGuest({ host });
      const webview = host.makeElement("webview", GUEST_ID + 1);
      const other = makeGuest({ host, webview });
      const finishPress = Promise.withResolvers<void>();
      const finishRelease = Promise.withResolvers<void>();
      const pressStarted = Promise.withResolvers<void>();
      const releaseStarted = Promise.withResolvers<void>();
      guest.sendCommand.mockImplementationOnce(async () => {
        host.webview.focus();
        pressStarted.resolve();
        await finishPress.promise;
        return { result: {} };
      });
      other.sendCommand.mockImplementationOnce(async () => {
        webview.focus();
        releaseStarted.resolve();
        await finishRelease.promise;
        // A slow page focuses itself once it handles the event, after the press is done.
        webview.focus();
        return { result: {} };
      });
      const pressing = guest.send("Input.dispatchMouseEvent", press);
      await pressStarted.promise;
      expect(host.activeElement()).toBe(host.webview);
      // Another guest takes input before the first one finishes its press.
      const releasing = other.send("Input.dispatchMouseEvent", {
        ...press,
        type: "mouseReleased",
      });
      await releaseStarted.promise;
      finishPress.resolve();
      await pressing;
      finishRelease.resolve();
      await releasing;
      expect(host.activeElement()).toBe(host.composer);
    });

    it("holds a click that arrives while the app's focus is being handed back", async () => {
      const host = makeHost();
      host.composer.focus();
      const guest = makeGuest({ host });
      const runScript = host.hostWebContents.executeJavaScript.getMockImplementation()!;
      let finishRestore = () => {};
      const restoreStarted = Promise.withResolvers<void>();
      host.hostWebContents.executeJavaScript
        .mockImplementationOnce(runScript)
        .mockImplementationOnce(async (script: string) => {
          restoreStarted.resolve();
          await new Promise<void>((resolve) => {
            finishRestore = resolve;
          });
          return runScript(script);
        });
      const first = guest.send("Input.dispatchMouseEvent", press);
      await Promise.race([restoreStarted.promise, first]);
      expect(host.hostWebContents.executeJavaScript).toHaveBeenCalledTimes(2);
      const second = guest.send("Input.dispatchMouseEvent", press);
      // The preview still holds the window's focus here; the click must wait for the hand-back.
      expect(guest.sendCommand).toHaveBeenCalledTimes(1);
      finishRestore();
      await Promise.all([first, second]);
      expect(host.activeElement()).toBe(host.composer);
    });

    it("does not touch the app's focus while the person has the preview focused", async () => {
      const host = makeHost();
      host.webview.focus();
      const guest = makeGuest({ host });
      await guest.send("Input.dispatchMouseEvent", press);
      expect(host.hostWebContents.executeJavaScript).not.toHaveBeenCalled();
      expect(host.activeElement()).toBe(host.webview);
    });

    it("keeps the originally focused guest when overlapping clicks return to it", async () => {
      const host = makeHost();
      host.webview.focus();
      const guest = makeGuest({ host });
      const other = makeGuest({ host, webview: host.makeElement("webview", GUEST_ID + 1) });
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      other.sendCommand.mockImplementationOnce(async () => {
        started.resolve();
        await finish.promise;
        return { result: {} };
      });
      const clicking = other.send("Input.dispatchMouseEvent", press);
      await started.promise;
      await guest.send("Input.dispatchMouseEvent", press);
      finish.resolve();
      await clicking;
      expect(host.activeElement()).toBe(host.webview);
    });
  });

  it("asks before typing into an unfocused guest, once its focus lookup has answered", async () => {
    const guest = makeGuest();
    let held = false;
    const type = () =>
      sendPageCommand(
        guest.webContents as unknown as Electron.WebContents,
        { sendCommand: guest.sendCommand } as unknown as Electron.Debugger,
        "Input.insertText",
        { text: "note" },
        undefined,
        undefined,
        () => {
          if (held) throw new Error("Held");
        },
      );
    const typing = type();
    // The lookup is on its way; the hold starts before it answers.
    held = true;
    await expect(typing).rejects.toThrow("Held");
    expect(guest.webContents.insertText).not.toHaveBeenCalled();
    held = false;
    await type();
    expect(guest.webContents.insertText).toHaveBeenCalledWith("note");
  });
});

describe("CDP key events as Electron input", () => {
  it("sends a key's text as char events after its key down", () => {
    expect(toKeyboardInputEvents({ type: "keyDown", key: "Enter", text: "\r" })).toEqual([
      { type: "rawKeyDown", keyCode: "Enter", modifiers: [] },
      { type: "char", keyCode: "\r", modifiers: [] },
    ]);
    expect(toKeyboardInputEvents({ type: "keyDown", key: "é", text: "é", modifiers: 8 })).toEqual([
      { type: "rawKeyDown", keyCode: "é", modifiers: ["shift"] },
      { type: "char", keyCode: "é", modifiers: ["shift"] },
    ]);
  });

  // regression: #18556 agent typing in a preview tab landed in the app instead of the guest
  it("names arrows and function keys as Electron accelerators", () => {
    expect(toKeyboardInputEvents({ type: "keyUp", key: "ArrowLeft", modifiers: 3 })).toEqual([
      { type: "keyUp", keyCode: "Left", modifiers: ["alt", "control"] },
    ]);
    expect(toKeyboardInputEvents({ type: "rawKeyDown", key: "F12" })).toEqual([
      { type: "rawKeyDown", keyCode: "F12", modifiers: [] },
    ]);
    expect(toKeyboardInputEvents({ type: "rawKeyDown", key: "AudioVolumeUp" })).toEqual([]);
  });
});
