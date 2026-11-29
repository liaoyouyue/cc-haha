import { readJsonOr, writeJsonAtomic } from './fs.ts'
import { approvalsPath, patchesPath } from './paths.ts'
import type { AutoevoPatchCandidate } from './types.ts'





export function loadPatches(root: string): AutoevoPatchCandidate[] {
  return readJsonOr<AutoevoPatchCandidate[]>(patchesPath(root), [])
}

export function savePatches(root: string, patches: AutoevoPatchCandidate[]): void {
  writeJsonAtomic(patchesPath(root), patches)
}

export function addPatchCandidate(root: string, patch: AutoevoPatchCandidate): void {
  const patches = loadPatches(root)
  patches.push(patch)
  savePatches(root, patches)
}
