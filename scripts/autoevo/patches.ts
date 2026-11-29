import { readJsonOr, writeJsonAtomic } from './fs.ts'
import { approvalsPath, assertStateWritable, patchesPath } from './paths.ts'
import type { AutoevoPatchCandidate } from './types.ts'





export function loadPatches(root: string): AutoevoPatchCandidate[] {
  return readJsonOr<AutoevoPatchCandidate[]>(patchesPath(root), [])
}

export function savePatches(_logicalRoot: string, patches: AutoevoPatchCandidate[]): void {
  assertStateWritable()
  writeJsonAtomic(patchesPath(_logicalRoot), patches)
}

export function addPatchCandidate(root: string, patch: AutoevoPatchCandidate): void {
  const patches = loadPatches(root)
  patches.push(patch)
  savePatches(root, patches)
}
