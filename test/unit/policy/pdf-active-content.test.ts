import { describe, expect, it } from "vitest";
import { findPdfActiveContent } from "../../../src/policy/pdf-active-content.js";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("policy: PDF active-content screen", () => {
  it("finds no active content in a plain text PDF", () => {
    const pdf = "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n"
      + "3 0 obj << /Type /Annot /Subtype /Link /A << /S /URI /URI (https://example.test) >> >> endobj\n%%EOF\n";
    expect(findPdfActiveContent(bytes(pdf))).toEqual([]);
  });

  it("reports each active-content name present, once, in a stable order", () => {
    const pdf = "%PDF-1.7\n1 0 obj << /OpenAction 4 0 R /AA << /O 5 0 R >> /Names << /EmbeddedFiles 6 0 R >> >> endobj\n"
      + "4 0 obj << /S /JavaScript /JS (app.alert(1)) >> endobj\n"
      + "5 0 obj << /S /Launch /F (calc.exe) >> endobj\n5 0 obj << /S /Launch >> endobj\n"
      + "7 0 obj << /RichMedia 1 /XFA 2 /SubmitForm 3 /ImportData 4 /EmbeddedFile 5 >> endobj\n%%EOF\n";
    expect(findPdfActiveContent(bytes(pdf))).toEqual([
      "/AA", "/EmbeddedFile", "/EmbeddedFiles", "/ImportData", "/JS", "/JavaScript",
      "/Launch", "/OpenAction", "/RichMedia", "/SubmitForm", "/XFA",
    ]);
  });

  it("decodes #xx escapes in names before matching", () => {
    const pdf = "%PDF-1.7\n4 0 obj << /S /J#61vaScr#69pt /#4A#53 (x) >> endobj\n%%EOF\n";
    expect(findPdfActiveContent(bytes(pdf))).toEqual(["/JS", "/JavaScript"]);
  });

  it("matches whole names only, not names that merely share a prefix", () => {
    const pdf = "%PDF-1.7\n1 0 obj << /JSONish 1 /AAA 2 /Launcher 3 /XFAx 4 >> endobj\n%%EOF\n";
    expect(findPdfActiveContent(bytes(pdf))).toEqual([]);
  });
});
