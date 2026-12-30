import { readFileSync, readdirSync } from "node:fs";
import { sep } from "node:path";
import ts from "typescript";
import { defineConfig } from "vitest/config";

// Keep the fast feedback loop opt-in. New tests run here by default unless
// they import the database fixture or PGlite directly.
const include = readdirSync("src", { recursive: true })
  .filter((file) => file.endsWith(".test.ts"))
  .map((file) => `src/${file.split(sep).join("/")}`)
  .filter((file) => {
    const { importedFiles } = ts.preProcessFile(readFileSync(file, "utf8"));
    return !importedFiles.some(
      ({ fileName }) => fileName.endsWith("/testDb.ts") || fileName === "@electric-sql/pglite",
    );
  });

export default defineConfig({ test: { include } });
