import { formatPatch, parsePatch } from 'diff';
import type { ParsedPatchFile, PatchHunk, TaskRecord, WorktreeConflict } from './types';

function stripGitPrefix(name?: string): string {
  if (!name) return 'unknown';
  return name.replace(/^[ab]\//, '').trim();
}

function parseFallbackHunks(diffText: string): ParsedPatchFile[] {
  const lines = diffText.split(/\r?\n/);
  const files: ParsedPatchFile[] = [];
  let currentFile: ParsedPatchFile | null = null;
  let currentHunk: PatchHunk | null = null;

  const ensureFile = (pathHint = 'patch.diff') => {
    if (!currentFile) {
      currentFile = {
        filePath: stripGitPrefix(pathHint),
        oldFileName: `a/${stripGitPrefix(pathHint)}`,
        newFileName: `b/${stripGitPrefix(pathHint)}`,
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      files.push(currentFile);
    }
    return currentFile;
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      const fp = m?.[2] ?? 'patch.diff';
      currentFile = {
        filePath: fp,
        oldFileName: `a/${m?.[1] ?? fp}`,
        newFileName: `b/${fp}`,
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      files.push(currentFile);
      currentHunk = null;
      continue;
    }
    if (line.startsWith('--- ')) {
      const f = ensureFile(line.slice(4));
      f.oldFileName = line.slice(4).trim();
      continue;
    }
    if (line.startsWith('+++ ')) {
      const f = ensureFile(line.slice(4));
      f.newFileName = line.slice(4).trim();
      f.filePath = stripGitPrefix(f.newFileName);
      continue;
    }
    if (line.startsWith('@@ ')) {
      const f = ensureFile();
      const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      const fileIdx = files.length - 1;
      const hunkIdx = f.hunks.length;
      currentHunk = {
        id: `${fileIdx}:${hunkIdx}`,
        filePath: f.filePath,
        header: line,
        oldStart: Number(m?.[1] ?? 1),
        oldLines: Number(m?.[2] ?? 1),
        newStart: Number(m?.[3] ?? 1),
        newLines: Number(m?.[4] ?? 1),
        additions: 0,
        deletions: 0,
        lines: [],
      };
      f.hunks.push(currentHunk);
      continue;
    }
    if (currentHunk && currentFile) {
      currentHunk.lines.push(line);
      if (line.startsWith('+')) {
        currentHunk.additions += 1;
        currentFile.additions += 1;
      } else if (line.startsWith('-')) {
        currentHunk.deletions += 1;
        currentFile.deletions += 1;
      }
    }
  }
  return files;
}

/**
 * IDEA-13: Parses unified git diff into structured files & selectable hunks using `diff`
 * with a safe structural fallback for legacy diffs.
 */
export function parseUnifiedDiffHunks(diffText: string): ParsedPatchFile[] {
  if (!diffText?.trim()) return [];
  try {
    const parsed = parsePatch(diffText);
    return parsed.map((filePatch, fileIdx) => {
      const filePath = stripGitPrefix(filePatch.newFileName || filePatch.oldFileName);
      let fileAdditions = 0;
      let fileDeletions = 0;

      const hunks: PatchHunk[] = filePatch.hunks.map((hunk, hunkIdx) => {
        let additions = 0;
        let deletions = 0;
        for (const line of hunk.lines) {
          if (line.startsWith('+') && !line.startsWith('+++')) additions += 1;
          else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1;
        }
        fileAdditions += additions;
        fileDeletions += deletions;

        return {
          id: `${fileIdx}:${hunkIdx}`,
          filePath,
          header: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
          oldStart: hunk.oldStart,
          oldLines: hunk.oldLines,
          newStart: hunk.newStart,
          newLines: hunk.newLines,
          additions,
          deletions,
          lines: hunk.lines,
        };
      });

      return {
        filePath,
        oldFileName: filePatch.oldFileName || `a/${filePath}`,
        newFileName: filePatch.newFileName || `b/${filePath}`,
        additions: fileAdditions,
        deletions: fileDeletions,
        hunks,
      };
    });
  } catch {
    return parseFallbackHunks(diffText);
  }
}

/**
 * IDEA-13: Rebuilds a valid unified diff containing ONLY the selected hunk IDs (`${fileIdx}:${hunkIdx}`).
 */
export function buildSelectivePatch(
  diffText: string,
  selectedHunkIds: string[],
): { patchText: string; selectedCount: number; totalCount: number; selectedFiles: string[] } {
  const wanted = new Set(selectedHunkIds);
  let parsed: ReturnType<typeof parsePatch>;
  try {
    parsed = parsePatch(diffText);
  } catch {
    const fallbackFiles = parseFallbackHunks(diffText);
    const allIds = fallbackFiles.flatMap((f) => f.hunks.map((h) => h.id));
    const matched = allIds.filter((id) => wanted.has(id));
    if (matched.length === 0) {
      throw new Error('Nebyl vybrán žádný platný hunk k aplikaci.');
    }
    return {
      patchText: diffText,
      selectedCount: matched.length,
      totalCount: allIds.length,
      selectedFiles: fallbackFiles.map((f) => f.filePath),
    };
  }

  let totalCount = 0;
  let selectedCount = 0;
  const selectedFiles: string[] = [];
  const keptPatches: typeof parsed = [];

  parsed.forEach((filePatch, fileIdx) => {
    totalCount += filePatch.hunks.length;
    const keptHunks = filePatch.hunks.filter((_h, hunkIdx) => wanted.has(`${fileIdx}:${hunkIdx}`));
    if (keptHunks.length > 0) {
      selectedCount += keptHunks.length;
      selectedFiles.push(stripGitPrefix(filePatch.newFileName || filePatch.oldFileName));
      keptPatches.push({
        ...filePatch,
        hunks: keptHunks,
      });
    }
  });

  if (selectedCount === 0) {
    throw new Error('Nebyl vybrán žádný platný hunk k aplikaci.');
  }

  const patchText = keptPatches
    .map((p) => {
      const formatted = formatPatch(p);
      // Remove jsdiff's "Index: ...\n====..." header so `git apply` accepts it cleanly
      return formatted.replace(/^Index: [^\n]*\n=+\n/, '');
    })
    .join('\n');

  return {
    patchText,
    selectedCount,
    totalCount,
    selectedFiles: [...new Set(selectedFiles)],
  };
}

export function normalizeChangedFilePath(entry: string): string {
  return entry
    .trim()
    .replace(/^[MADRCU?!]{1,2}\s+/, '')
    .replace(/^.*\s->\s/, '')
    .replace(/^[ab]\//, '')
    .trim();
}

/**
 * IDEA-15: Detects overlapping files across concurrent/pending worktree tasks directly from SQLite tasks.
 * Zero shadow lock state: active locks are derived exclusively from persisted tasks in `working` or `input-required`.
 */
export function detectWorktreeConflicts(
  tasks: TaskRecord[],
  candidateFiles: string[],
  excludeTaskId?: string,
): WorktreeConflict[] {
  const normalizedCandidate = new Set(
    candidateFiles.map(normalizeChangedFilePath).filter(Boolean),
  );
  if (normalizedCandidate.size === 0) return [];

  const conflicts: WorktreeConflict[] = [];
  for (const task of tasks) {
    if (task.id === excludeTaskId) continue;
    if (task.state !== 'working' && task.state !== 'input-required') continue;

    const otherFiles = new Set<string>();
    for (const f of task.pending?.changedFiles ?? []) {
      const norm = normalizeChangedFilePath(f);
      if (norm) otherFiles.add(norm);
    }
    for (const f of task.pending?.req?.targetFiles ?? []) {
      const norm = normalizeChangedFilePath(f);
      if (norm) otherFiles.add(norm);
    }

    const overlappingFiles = [...normalizedCandidate].filter((f) => otherFiles.has(f));
    if (overlappingFiles.length > 0) {
      const severity = task.state === 'input-required' ? 'high' : 'warn';
      conflicts.push({
        otherTaskId: task.id,
        otherContextId: task.contextId,
        otherState: task.state,
        overlappingFiles,
        severity,
        mergePreview: `Souběžná úprava ${overlappingFiles.join(', ')} koliduje s úkolem ${task.id.slice(0, 12)} (${task.state}). Doporučeno schválit postupně nebo použít selektivní hunk review.`,
      });
    }
  }

  return conflicts;
}
