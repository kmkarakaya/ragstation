import path from "node:path";

/** Match an eval corpus file by its full name, regardless of path separators. */
export function matchesExpectedFile(sourcePath: string, expectedFile: string): boolean {
  return path.posix.basename(sourcePath.replace(/\\/g, "/")) === expectedFile;
}
