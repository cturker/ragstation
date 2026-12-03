import path from "node:path";

/**
 * Turns a path into the form we persist (registry rows).
 *
 * Paths inside `projectRoot` become relative with forward slashes (e.g. `data/registry.sqlite`),
 * so the repo keeps working after it is moved, cloned elsewhere, or run in a container.
 * Paths outside the project are returned unchanged, because there is no portable form for them.
 *
 * Relative paths are resolved against `projectRoot` at use time (the server runs from the repo root).
 */
export function toPortablePath(input: string, projectRoot: string = process.cwd()): string {
  const trimmed = input.trim();
  if (trimmed.length === 0) return trimmed;

  const resolved = path.resolve(projectRoot, trimmed);
  const relative = path.relative(projectRoot, resolved);

  if (relative === "") return ".";
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return trimmed;
  }

  return relative.split(path.sep).join("/");
}

/**
 * The form of a chunk's source file path that API clients see. Files of a server folder are shown relative to the
 * server folders root (`hr/policies/leave.pdf`), uploads relative to the project root (`data/collections/<id>/x.pdf`).
 * Anything else is reduced to its file name: an absolute server path never leaves the API.
 */
export function publicSourcePath(input: string, roots: { projectRoot: string; sourceFoldersDir?: string | null }): string {
  if (roots.sourceFoldersDir) {
    const relative = path.relative(path.resolve(roots.sourceFoldersDir), path.resolve(roots.projectRoot, input));
    if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) return relative.split(path.sep).join("/");
  }
  const portable = toPortablePath(input, roots.projectRoot);
  return path.isAbsolute(portable) ? path.basename(portable) : portable;
}
