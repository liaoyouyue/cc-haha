export type AutoevoTaskStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'blocked_approval'
  | 'skipped_duplicate'

export type AutoevoLoopKind = 'self_check' | 'upstream_watch'

export interface AutoevoTaskRecord {
  id: string
  fingerprint: string
  title: string
  status: AutoevoTaskStatus
  attempts: number
  maxAttempts: number
  lastError?: string
  output?: unknown
  createdAt: string
  updatedAt: string
  completedAt?: string
  workerId?: string
}

export interface AutoevoLedger {
  version: 1
  tasks: AutoevoTaskRecord[]
  locks: Record<string, { workerId: string; acquiredAt: string; pid: number }>
}

export interface AutoevoExperience {
  id: string
  fingerprint: string
  topic?: string
  taskTitle: string
  summary: string
  outcome: 'success' | 'failure'
  createdAt: string
  evidence: string[]
}

export interface AutoevoApproval {
  id: string
  kind: 'patch_apply' | 'high_risk_action'
  title: string
  details: string
  status: 'pending' | 'approved' | 'rejected'
  createdAt: string
  decidedAt?: string
  reason?: string
}

export interface AutoevoPatchCandidate {
  id: string
  title: string
  diff: string
  createdAt: string
  status: 'pending' | 'approved' | 'rejected' | 'applied'
  approvalId?: string
}

export interface AutoevoLoopRun {
  runId: string
  kind: AutoevoLoopKind
  startedAt: string
  completedAt?: string
  ok: boolean
  steps: Array<{ name: string; ok: boolean; detail: string }>
}
