import type { ConverterLimits, ConverterRunResult, ConverterSandbox, SandboxGuarantees } from "../ports/converter-sandbox.js";

export interface ConverterIdentity { readonly name: "pdftotext"; readonly version: string }
export type PdfTextResult =
  | {
      readonly outcome: "converted";
      readonly convertedFormat: "text";
      readonly text: string;
      readonly pages: number;
      readonly textCoverage: "full" | "partial" | "none";
      readonly warnings: readonly string[];
      readonly artifactSha256: string;
      readonly converter: ConverterIdentity;
      readonly guarantees: SandboxGuarantees;
    }
  | Exclude<ConverterRunResult, { outcome: "completed" }>
  | { readonly outcome: "unavailable"; readonly converter: "pdftotext" };
export interface PdfTextConverter { convert(input: Uint8Array, limits: ConverterLimits): Promise<PdfTextResult> }
export function createPdfTextConverter(_o: { sandbox: ConverterSandbox; executable: string | null }): PdfTextConverter {
  return { convert: () => Promise.reject(new Error("not implemented")) };
}
export function findPdftotext(_c?: readonly string[]): Promise<string | null> {
  return Promise.resolve(null);
}
