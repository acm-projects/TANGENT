import { markdownTree } from "./markdownTree";

/* Parses messages' markdown off the main thread (markdown.ts sends them one at a time, newest first). */

self.onmessage = (e: MessageEvent<{ text: string }>) => {
  const { text } = e.data;
  try {
    self.postMessage({ tree: markdownTree(text) });
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};

// Turbopack loads the worker's chunks after it starts: a message sent before this line ran would be lost, so the page
// waits for this one before it sends any
self.postMessage({ ready: true });
