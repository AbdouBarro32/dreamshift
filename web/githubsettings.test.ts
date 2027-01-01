import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";

test("GitHub App fields: a cleared field stays empty when the page reads the app again", async (t) => {
  // Just enough of a document for React to draw the page; the inputs are read from the props React keeps on them.
  const made: Record<string, any>[] = [];
  const noop = () => {};
  const doc: Record<string, any> = { nodeType: 9, addEventListener: noop, defaultView: globalThis };
  const node = (tag: string): any => {
    const el = { nodeType: 1, nodeName: tag, tagName: tag, namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: doc, style: {}, addEventListener: noop, appendChild: noop, insertBefore: noop, removeChild: noop, setAttribute: noop, removeAttribute: noop };
    made.push(el);
    return el;
  };
  Object.assign(doc, { createElement: node, createElementNS: (_: string, tag: string) => node(tag), createTextNode: node });
  const input = (id: string) => made.flatMap((el) => Object.keys(el).filter((k) => k.startsWith("__reactProps$")).map((k) => el[k])).find((p) => p["data-testid"] === id);

  const prevGlobals = {
    window: (globalThis as any).window,
    document: (globalThis as any).document,
    HTMLIFrameElement: (globalThis as any).HTMLIFrameElement,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
  };
  const server = await createServer({ root: fileURLToPath(new URL("..", import.meta.url)), server: { middlewareMode: true }, appType: "custom", logLevel: "silent", optimizeDeps: { noDiscovery: true } });
  try {
    const { GithubSettings } = await server.ssrLoadModule("/web/GithubSettings.tsx");
    const { api } = await server.ssrLoadModule("/web/api.ts");
    const read = t.mock.method(api, "githubApp", async () => ({ own: true, slug: "my-agents", clientId: "Iv23liabc", installUrl: "" }));
    t.mock.method(api, "setupItems", async () => ({ items: [] }));
    Object.assign(globalThis, { window: globalThis, document: doc, HTMLIFrameElement: class {}, IS_REACT_ACT_ENVIRONMENT: true });
    t.mock.timers.enable({ apis: ["setInterval"] });

    const root = createRoot(node("div"));
    await act(async () => root.render(createElement(GithubSettings, { onSignIn: noop, flash: noop })));
    for (const [id, value] of [["gh-app-slug", "my-agents"], ["gh-app-client-id", "Iv23liabc"]]) {
      assert.equal(input(id).value, value);
      await act(async () => input(id).onChange({ target: { value: "" } }));
    }
    await act(async () => t.mock.timers.tick(5000));
    assert.equal(read.mock.callCount(), 2);
    assert.equal(input("gh-app-slug").value, "");
    assert.equal(input("gh-app-client-id").value, "");
    await act(async () => root.unmount());
  } finally {
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete (globalThis as any)[k];
      else (globalThis as any)[k] = v;
    }
    await server.close();
  }
});
