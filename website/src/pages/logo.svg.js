import { readFileSync } from "node:fs";

export function GET() {
  return new Response(readFileSync("../docs/logo.svg"), {
    headers: { "Content-Type": "image/svg+xml" },
  });
}
