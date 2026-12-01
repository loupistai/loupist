import "@/styles/print.css";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import type { ReactNode } from "react";

type Sheet = {
  token: number;
  phase: "preparing" | "printing";
  element: HTMLElement;
  root?: Root;
  title: string;
  end: () => void;
  closed: Promise<void>;
  resolveClosed: () => void;
};

let current: Sheet | null = null;
let nextToken = 0;
let latestRequestedToken = 0;

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

function teardownSheet(sheet: Sheet) {
  sheet.end();
  sheet.root?.unmount();
  sheet.element.remove();
  delete document.documentElement.dataset.printing;
  document.title = sheet.title;
  sheet.resolveClosed();
}

/** Removes the print sheet: the app prints as itself again and the window keeps its title. */
export function endPrint(token?: number) {
  const sheet = current;
  if (!sheet) return;
  if (token !== undefined && sheet.token !== token) return;
  current = null;
  teardownSheet(sheet);
}

/** Waits until the sheet's fonts and pictures are ready, so the first page is not drawn half loaded. */
async function settled(element: HTMLElement) {
  await nextFrame();
  await nextFrame();
  await Promise.all([...element.querySelectorAll("img")].map((image) => image.decode?.().catch(() => undefined)));
  await document.fonts?.ready;
}

/**
 * Prints one prepared view through the webview's print dialog, which offers
 * "Save as PDF" on macOS (shell-briefings §2.6, X9). The view is a sheet
 * outside the app, styled for paper in the light theme; in print media only
 * the sheet shows, so nothing on screen changes. `title` names the PDF.
 *
 * WebKit draws the pages while its print sheet is open and `window.print()`
 * returns at once there, so the sheet stays until the dialog has closed:
 * `afterprint`, or the next press or key in the app, removes it.
 *
 * Preparation and native dialog ownership are serialized independently:
 * - A newer request supersedes an unsubmitted (`preparing`) sheet immediately.
 * - If an earlier request has already invoked `window.print()` (`printing`), the newer
 *   request waits for that dialog to close (`afterprint`/interaction/`endPrint`) before
 *   mounting and installing its own listener, so a late untokened `afterprint` from A
 *   can never tear down B's sheet or restore B's title.
 */
export async function printView(title: string, content: ReactNode | HTMLElement) {
  const token = ++nextToken;
  latestRequestedToken = token;

  // Serialize native dialog ownership: wait for any displayed native print dialog to close
  // before mounting the next sheet; supersede unsubmitted preparing sheets immediately.
  while (current?.phase === "printing") {
    await current.closed;
    if (latestRequestedToken !== token) return;
  }
  if (latestRequestedToken !== token) return;
  if (current?.phase === "preparing") endPrint(current.token);

  const element = document.createElement("div");
  element.className = "print-sheet";
  document.body.append(element);
  let root: Root | undefined;
  if (content instanceof HTMLElement) element.append(content);
  else {
    root = createRoot(element);
    flushSync(() => root!.render(content));
  }
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
  const onEnd = () => endPrint(token);
  const end = () => {
    window.removeEventListener("afterprint", onEnd);
    window.removeEventListener("pointerdown", onEnd, true);
    window.removeEventListener("keydown", onEnd, true);
  };
  const sheet: Sheet = { token, phase: "preparing", element, root, title: document.title, end, closed, resolveClosed };
  current = sheet;
  try {
    await settled(element);
    if (current?.token !== token || latestRequestedToken !== token) {
      if (current?.token === token) endPrint(token);
      return;
    }
    sheet.phase = "printing";
    document.documentElement.dataset.printing = "";
    document.title = title;
    window.addEventListener("afterprint", onEnd);
    window.addEventListener("pointerdown", onEnd, true);
    window.addEventListener("keydown", onEnd, true);
    // macOS: Tauri routes this to the native print panel and resolves when it is shown.
    await window.print();
  } catch (cause) {
    if (current?.token === token) endPrint(token);
    throw cause;
  }
}
