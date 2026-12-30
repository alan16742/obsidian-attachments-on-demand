import { JSDOM } from "jsdom";

if (typeof globalThis.DOMParser === "undefined") {
  const { window } = new JSDOM("");
  globalThis.DOMParser = window.DOMParser;
}

if (typeof globalThis.window === "undefined") {
  globalThis.window = globalThis as unknown as Window & typeof globalThis;
}
