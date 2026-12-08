declare global {
  interface Window {
    flag: boolean;
  }
}

import data from "./data.json" with { type: "json" };

export function isString(x: unknown): x is string {
  return typeof x === "string";
}

const on = true;
const off = false;
export const label = on && !off ? "yes" : "no";
export { data };
