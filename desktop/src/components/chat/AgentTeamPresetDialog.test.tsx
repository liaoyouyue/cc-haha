import { describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { AgentTeamPresetDialog } from './AgentTeamPresetDialog'

describe('AgentTeamPresetDialog start group', () => {
  it('calls onPickRoster with the default roster', () => {
    const onPickRoster = vi.fn()
    render(<AgentTeamPresetDialog open onPick={vi.fn()} onPickRoster={onPickRoster} onClose={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start group' }))
    expect(onPickRoster).toHaveBeenCalledTimes(1)
    expect(onPickRoster.mock.calls[0]?.[0]).toEqual([{ role: 'team-lead' }])
  })
})
