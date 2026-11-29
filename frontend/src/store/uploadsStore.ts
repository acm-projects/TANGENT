import { create } from "zustand";
import { api } from "@/api";
import type { Attachment, ChatMessage, Source } from "@/api/types";

/* The files uploaded to each card (a project's node-scoped sources): shown clipped to the card on the map, and as
 * "Uploaded …" on the chat message each one came with. Read per project; read again after an upload. */

export type Upload = Attachment & { created_at: string | null };

interface UploadsState {
  projectId: string | null;
  byNode: Record<string, Upload[]>;
  load(projectId: string): Promise<void>;
}

let reads = 0;

export const useUploadsStore = create<UploadsState>((set) => ({
  projectId: null,
  byNode: {},
  load: async (projectId) => {
    const mine = ++reads;
    let sources: Source[];
    try {
      sources = await api.sources.list(projectId);
    } catch {
      return; // the map and chat just show no files
    }
    if (mine !== reads) return; // a newer read was sent meanwhile
    const byNode: Record<string, Upload[]> = {};
    for (const s of sources) {
      if (s.origin !== "upload" || !s.node_id) continue;
      (byNode[s.node_id] ??= []).push({ id: s.id, name: s.name, kind: s.kind, url: null, created_at: s.created_at ?? null });
    }
    set({ projectId, byNode });
  },
}));

const EMPTY: Upload[] = [];
/** A card's uploads (stable when it has none, so a selector doesn't re-render). */
export const selectUploads = (nodeId: string) => (s: UploadsState) => s.byNode[nodeId] ?? EMPTY;

/** Each upload goes on the first of the card's user messages sent at or after it (uploads go up just before the
 * message they're attached to). One added later from the Sources panel, after the last message, goes on none. */
export function withUploads(messages: ChatMessage[], uploads: Upload[]): ChatMessage[] {
  if (uploads.length === 0) return messages;
  const time = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN);
  const on = new Map<number, Attachment[]>();
  for (const u of uploads) {
    const at = time(u.created_at);
    if (Number.isNaN(at)) continue;
    const i = messages.findIndex((m) => m.role === "user" && time(m.created_at) >= at);
    if (i >= 0) on.set(i, [...(on.get(i) ?? []), u]);
  }
  if (on.size === 0) return messages;
  return messages.map((m, i) => (on.has(i) ? { ...m, attachments: [...(m.attachments ?? []), ...on.get(i)!] } : m));
}

/** Open an upload's PDF in a new tab. The tab is opened inside the click (one opened after the download is blocked as
 * a pop-up), then pointed at the file once it's fetched with the session's token. */
export async function openUpload(projectId: string, nodeId: string, upload: Upload) {
  const tab = window.open("", "_blank");
  if (!tab) return;
  try {
    const url = URL.createObjectURL(await api.sources.file(projectId, upload.id, nodeId));
    tab.location.href = url;
    setTimeout(() => URL.revokeObjectURL(url), 60_000); // the tab has loaded it by then
  } catch {
    tab.close();
  }
}
