import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@/api/types";
import { withUploads } from "./uploadsStore";

const msg = (seq: number, role: "user" | "assistant", at: string): ChatMessage => ({ role, content: "", seq, created_at: at });

describe("withUploads", () => {
  it("puts each upload on the first user message sent at or after it, and none after the last", () => {
    const messages = [msg(0, "user", "2026-01-01T00:00:01Z"), msg(1, "assistant", "2026-01-01T00:00:05Z"), msg(2, "user", "2026-01-01T00:00:09Z")];
    const up = (id: string, at: string) => ({ id, name: id, kind: "pdf", url: null, created_at: at });
    const out = withUploads(messages, [up("a", "2026-01-01T00:00:00Z"), up("b", "2026-01-01T00:00:06Z"), up("c", "2026-01-01T00:00:10Z")]);
    expect(out[0]!.attachments?.map((a) => a.id)).toEqual(["a"]);
    expect(out[1]!.attachments).toBeUndefined();
    expect(out[2]!.attachments?.map((a) => a.id)).toEqual(["b"]);
  });
});
