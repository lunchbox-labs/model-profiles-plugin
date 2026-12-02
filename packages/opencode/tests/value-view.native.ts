import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createValueViewer } from "@lunchbox-labs/model-profiles-core/v2";
import type { Plugin } from "@opencode/plugin/tui";

// Run with Bun (npm run test:render): the renderer is OpenTUI's own, at the version OpenCode bundles.
test(
  "opencode parameter values scroll, resize and clean up with the native renderer",
  { timeout: 15000 },
  async (t) => {
    const runtime = await import("@opentui/core");
    const { createTestRenderer } = await import("@opentui/core/testing");
    const rendered = await createTestRenderer({ width: 88, height: 30 });
    const { renderer } = rendered;
    t.after(() => {
      renderer.destroy();
    });
    const context = {
      renderer,
      theme: {
        surface: () => ({
          text: {
            base: runtime.RGBA.fromHex("#e5e7eb"),
            muted: runtime.RGBA.fromHex("#94a3b8"),
          },
        }),
      },
    } as unknown as Plugin.Context;
    const initialResizeListeners = renderer.listenerCount("resize");
    const message = JSON.stringify(
      {
        enabled: false,
        budgetTokens: 0,
        records: Array.from({ length: 80 }, (_, index) => `row-${index}`),
        last: "END_OF_PARAMETER",
      },
      null,
      2,
    );
    const view = createValueViewer(context, runtime)(
      "options.arbitrary",
      message,
    );
    // OpenCode mounts the element the dialog's render function returns.
    const element = view.element as unknown;
    assert.ok(element instanceof runtime.BoxRenderable);
    renderer.root.add(element);
    await rendered.flush();
    assert.match(rendered.captureCharFrame(), /options\.arbitrary/);
    assert.match(rendered.captureCharFrame(), /row-0/);
    assert.match(rendered.captureCharFrame(), /enter back · esc close/);
    assert.doesNotMatch(rendered.captureCharFrame(), /END_OF_PARAMETER/);
    const output = process.env.MODEL_VIEW_ARTIFACT_DIR;
    const capture = async (name: string) => {
      if (output !== undefined) {
        await mkdir(output, { recursive: true });
        const frame = rendered.captureSpans();
        await writeFile(
          join(output, `opencode-${name}.json`),
          JSON.stringify({
            cols: frame.cols,
            rows: frame.rows,
            lines: frame.lines.map((line) =>
              line.spans.map((span) => ({
                text: span.text,
                width: span.width,
                fg: span.fg.toInts(),
                bg: span.bg.toInts(),
              })),
            ),
          }),
        );
      }
    };
    await capture("value-top");
    view.scrollBy(1, "content");
    await rendered.flush();
    assert.match(rendered.captureCharFrame(), /END_OF_PARAMETER/);
    await capture("value-end");
    view.scrollBy(-1, "content");
    await rendered.flush();
    assert.match(rendered.captureCharFrame(), /row-0/);
    view.scrollBy(1 / 2, "viewport");
    await rendered.flush();
    assert.doesNotMatch(rendered.captureCharFrame(), /row-0\b/);
    rendered.resize(52, 18);
    await rendered.flush();
    view.scrollBy(1, "content");
    await rendered.flush();
    assert.match(rendered.captureCharFrame(), /END_OF_PARAMETER/);

    // OpenCode destroys the element when the dialog closes; the view's listeners go with it.
    element.destroyRecursively();
    assert.equal(renderer.listenerCount("resize"), initialResizeListeners);
    view.scrollBy(1, "content");
    view.dispose();

    // A view the plugin still holds when it is turned off is destroyed by dispose, once.
    const next = createValueViewer(context, runtime)("Next value", message);
    const nextElement = next.element as unknown;
    assert.ok(nextElement instanceof runtime.BoxRenderable);
    renderer.root.add(nextElement);
    assert.equal(renderer.listenerCount("resize"), initialResizeListeners + 1);
    next.dispose();
    assert.equal(nextElement.isDestroyed, true);
    assert.equal(renderer.listenerCount("resize"), initialResizeListeners);
    next.dispose();
  },
);
