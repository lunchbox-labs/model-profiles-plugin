import type * as OpenTui from "@opentui/core";
import type { Plugin } from "@opencode/plugin/tui";

type Context = Plugin.Context;
type DialogElement = ReturnType<Parameters<Context["ui"]["dialog"]["show"]>[0]>;

/** A long value shown in a dialog: scrollable, and gone with its listeners once disposed. */
export interface ValueView {
  readonly element: DialogElement;
  scrollBy(delta: number, unit: "viewport" | "content"): void;
  /** Destroys the view. Safe to call again, and after the host destroyed it. */
  dispose(): void;
}
export type ValueViewer = (title: string, message: string) => ValueView;
export type ValueViewerLoader = (context: Context) => Promise<ValueViewer>;

export const valueViewHint =
  "↑/↓ scroll · pgup/pgdn page · home/end · enter back · esc close";

export function createValueViewer(
  context: Context,
  runtime: typeof OpenTui,
): ValueViewer {
  const {
    BoxRenderable,
    TextRenderable,
    ScrollBoxRenderable,
    RenderableEvents,
  } = runtime;
  return (title, message) => {
    const { renderer } = context;
    const theme = context.theme.surface("dialog");
    const height = () =>
      Math.max(1, renderer.height - Math.floor(renderer.height / 4) - 9);
    const view = new BoxRenderable(renderer, {
      flexDirection: "column",
      paddingX: 2,
      paddingBottom: 1,
      gap: 1,
    });
    view.add(
      new TextRenderable(renderer, {
        content: title,
        fg: theme.text.base,
        selectable: false,
      }),
    );
    const text = new TextRenderable(renderer, {
      content: message,
      fg: theme.text.base,
      wrapMode: "word",
    });
    const scroll = new ScrollBoxRenderable(renderer, {
      height: height(),
      flexShrink: 0,
    });
    scroll.add(text);
    view.add(scroll);
    view.add(
      new TextRenderable(renderer, {
        content: valueViewHint,
        fg: theme.text.muted,
        selectable: false,
      }),
    );
    const fit = () => {
      if (!scroll.isDestroyed) {
        scroll.height = height();
      }
    };
    renderer.on("resize", fit);
    const focus = setTimeout(() => {
      if (!scroll.isDestroyed) {
        scroll.focus();
      }
    }, 1);
    view.on(RenderableEvents.DESTROYED, () => {
      clearTimeout(focus);
      renderer.off("resize", fit);
    });
    return {
      // OpenTUI's reconciler accepts Renderable instances as JSX children.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- The JSX element type does not name Renderable instances.
      element: view as unknown as DialogElement,
      scrollBy: (delta, unit) => {
        if (!scroll.isDestroyed) {
          scroll.scrollBy(delta, unit);
        }
      },
      dispose: () => {
        if (!view.isDestroyed) {
          view.destroyRecursively();
        }
      },
    };
  };
}
