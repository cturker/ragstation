import type { SourceFileStamp } from "../documents/collectionFiles.js";
import type { IndexJobChanges } from "../collections/types.js";

export const MAX_LISTED_CHANGED_FILES = 20;

const byName = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/**
 * Compares two file lists: same name + size + modification time = unchanged; same name otherwise = changed;
 * only in `after` = added; only in `before` = removed. Names are listed sorted, at most 20 each (counts are complete).
 */
export function diffSourceFiles(
  before: SourceFileStamp[],
  after: SourceFileStamp[],
  maxListed = MAX_LISTED_CHANGED_FILES,
): IndexJobChanges {
  const previous = new Map(before.map((file) => [file.name, file]));
  const seen = new Set<string>();
  const addedFiles: string[] = [];
  const changedFiles: string[] = [];
  let unchanged = 0;
  for (const file of after) {
    seen.add(file.name);
    const old = previous.get(file.name);
    if (!old) addedFiles.push(file.name);
    else if (old.sizeBytes === file.sizeBytes && old.modifiedAt === file.modifiedAt) unchanged += 1;
    else changedFiles.push(file.name);
  }
  const removedFiles = [...previous.keys()].filter((name) => !seen.has(name));
  addedFiles.sort(byName);
  changedFiles.sort(byName);
  removedFiles.sort(byName);
  return {
    added: addedFiles.length,
    changed: changedFiles.length,
    removed: removedFiles.length,
    unchanged,
    addedFiles: addedFiles.slice(0, maxListed),
    changedFiles: changedFiles.slice(0, maxListed),
    removedFiles: removedFiles.slice(0, maxListed),
  };
}
