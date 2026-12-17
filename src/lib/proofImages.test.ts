import { describe, expect, it } from "vitest";
import { prepareProofFile } from "./proofImages";

describe("prepareProofFile", () => {
  it("returns a PDF as an in-memory copy, so Android can't take it away before Save", async () => {
    const bytes = new TextEncoder().encode("%PDF-1.7 tiny");
    const picked = new File([bytes], "aadhaar.pdf", { type: "application/pdf", lastModified: 1 });
    const prepared = await prepareProofFile(picked);
    expect(prepared).not.toBe(picked);
    expect(prepared).toMatchObject({ name: "aadhaar.pdf", type: "application/pdf", lastModified: 1, size: bytes.length });
    expect(new Uint8Array(await prepared.arrayBuffer())).toEqual(bytes);
  });

  it("names a file it can't read, at pick time", async () => {
    const unreadable = new File(["x"], "agreement.pdf", { type: "application/pdf" });
    unreadable.arrayBuffer = () => Promise.reject(new DOMException("gone", "NotReadableError"));
    await expect(prepareProofFile(unreadable)).rejects.toThrow('Couldn\'t read "agreement.pdf"');
  });
});
