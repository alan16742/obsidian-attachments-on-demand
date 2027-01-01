import type { App, TFile } from "obsidian";
import { getLowerExtension } from "../core/rules";

/**
 * Replaces sentinel or superseded media `src` URLs across all open Obsidian documents
 * (including popout windows), guards late DOM mounts with a short-lived MutationObserver,
 * and reloads open PDF views after hydration or direct-link resolution.
 */
export class DomMediaReplacer {
  private readonly app: App;
  private readonly getActiveResolvedPairs: () => Array<[string, string]>;
  private readonly observedDocs = new Map<Document, MutationObserver>();
  private observerStopTimer: number | null = null;
  private destroyed = false;

  constructor(
    app: App,
    getActiveResolvedPairs: () => Array<[string, string]>,
  ) {
    this.app = app;
    this.getActiveResolvedPairs = getActiveResolvedPairs;
  }

  private getAllDocuments(): Document[] {
    const docs = new Set<Document>();
    if (typeof activeDocument !== "undefined") {
      docs.add(activeDocument);
    }
    const workspaceDoc = (
      this.app.workspace as unknown as {
        containerEl?: { ownerDocument?: Document };
      }
    )?.containerEl?.ownerDocument;
    if (workspaceDoc) {
      docs.add(workspaceDoc);
    }
    try {
      this.app.workspace.iterateAllLeaves((leaf) => {
        const doc = leaf.view?.containerEl?.ownerDocument;
        if (doc) docs.add(doc);
      });
    } catch {
      // Ignore if workspace is unavailable (e.g. unit tests).
    }
    return Array.from(docs);
  }

  replaceInDocuments(pairs: Array<[string, string]>): number {
    if (pairs.length === 0) return 0;
    const map = new Map(pairs);
    let replaced = 0;

    for (const doc of this.getAllDocuments()) {
      const els = doc.querySelectorAll("img, video, audio, source");
      for (const el of Array.from(els)) {
        const attrSrc = el.getAttribute("src");
        if (!attrSrc) continue;
        const hashIdx = attrSrc.indexOf("#");
        const baseSrc = hashIdx >= 0 ? attrSrc.slice(0, hashIdx) : attrSrc;
        const fragment = hashIdx >= 0 ? attrSrc.slice(hashIdx) : "";
        const nextBase = map.get(baseSrc);
        if (!nextBase) continue;

        el.setAttribute("src", nextBase + fragment);
        replaced++;

        const tag = el.tagName.toLowerCase();
        if (tag === "audio" || tag === "video") {
          try {
            (el as HTMLMediaElement).load();
          } catch {
            // Ignore in non-browser environments.
          }
        } else if (tag === "source") {
          const parent = el.parentElement;
          if (
            parent &&
            (parent.tagName.toLowerCase() === "audio" ||
              parent.tagName.toLowerCase() === "video")
          ) {
            try {
              (parent as HTMLMediaElement).load();
            } catch {
              // Ignore.
            }
          }
        }
      }
    }
    return replaced;
  }

  applyReplacement(oldSrc: string, newSrc: string): void {
    this.replaceInDocuments([[oldSrc, newSrc]]);

    // Guard against the race where hydration finishes before Obsidian mounts the element into DOM.
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(() => {
        if (!this.destroyed) {
          this.replaceInDocuments(this.getActiveResolvedPairs());
        }
      });
    }
    window.setTimeout(() => {
      if (!this.destroyed) {
        this.replaceInDocuments(this.getActiveResolvedPairs());
      }
    }, 150);

    this.ensureShortLivedObserver();
  }

  private ensureShortLivedObserver(): void {
    if (this.destroyed) return;

    for (const doc of this.getAllDocuments()) {
      if (!doc.body || this.observedDocs.has(doc)) continue;
      const ObserverCtor =
        doc.defaultView?.MutationObserver ??
        (typeof MutationObserver !== "undefined"
          ? MutationObserver
          : undefined);
      if (!ObserverCtor) continue;
      const obs = new ObserverCtor(() => {
        const pairs = this.getActiveResolvedPairs();
        if (pairs.length === 0) {
          this.stopObserver();
          return;
        }
        this.replaceInDocuments(pairs);
      });
      obs.observe(doc.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["src"],
      });
      this.observedDocs.set(doc, obs);
    }
    if (this.observedDocs.size === 0) return;

    if (this.observerStopTimer) {
      window.clearTimeout(this.observerStopTimer);
    }
    this.observerStopTimer = window.setTimeout(() => {
      this.stopObserver();
    }, 5_000);
  }

  private stopObserver(): void {
    if (this.observerStopTimer) {
      window.clearTimeout(this.observerStopTimer);
      this.observerStopTimer = null;
    }
    for (const obs of this.observedDocs.values()) {
      obs.disconnect();
    }
    this.observedDocs.clear();
  }

  refreshPdfViewsIfNeeded(file: TFile): void {
    if (getLowerExtension(file.path) !== "pdf") return;
    try {
      this.app.workspace.iterateAllLeaves((leaf) => {
        const view = leaf.view as unknown as {
          getViewType?: () => string;
          file?: TFile;
          onLoadFile?: (f: TFile) => Promise<void>;
        };
        if (
          view?.getViewType?.() === "pdf" &&
          view.file?.path === file.path &&
          typeof view.onLoadFile === "function"
        ) {
          void view.onLoadFile(file);
        }
      });
    } catch {
      // Ignore workspace refresh errors.
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.stopObserver();
  }
}
