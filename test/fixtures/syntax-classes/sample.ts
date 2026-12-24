// greeter
import { readFileSync } from "node:fs";

export interface Named { readonly name: string; }

export class Greeter implements Named {
  readonly name: string = "world";
  greet(prefix: string, times: number = 2): string {
    const text = `${prefix} ${this.name}`;
    if (times > 1 && /o+/.test(text)) {
      return text.repeat(times);
    }
    return text;
  }
}

export const twice = (n: number): number => n * 2;
