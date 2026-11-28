import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { AudiencePicker } from './AudiencePicker'

afterEach(cleanup)

const recruiting = { mode: 'include' as const, roles: ['professional', 'recruiter'] }

function roleBoxes() {
  return screen.queryAllByRole('checkbox').map((b) => b.parentElement?.textContent?.trim())
}

describe('AudiencePicker', () => {
  it('offers every role under an open parent', () => {
    render(<AudiencePicker mode="include" roles={[]} onModeChange={() => {}} onToggleRole={() => {}} />)
    expect(screen.getByLabelText('everyone')).toBeTruthy()
    expect(roleBoxes()).toEqual(['user', 'professional', 'recruiter'])
    expect(screen.queryByText(/inherited from/)).toBeNull()
  })

  it('shows the inherited audience and offers only the roles it admits', () => {
    render(
      <AudiencePicker
        mode="exclude"
        roles={[]}
        parentName="recruiting"
        parentAudience={recruiting}
        onModeChange={() => {}}
        onToggleRole={() => {}}
      />,
    )
    expect(screen.getByText('inherited from recruiting: only for: professional, recruiter')).toBeTruthy()
    expect(screen.getByLabelText('same as parent')).toBeTruthy()
    expect(roleBoxes()).toEqual(['professional', 'recruiter'])
  })

  it('hides the roles until a restricting mode is chosen, and reports changes', () => {
    const onModeChange = vi.fn()
    const onToggleRole = vi.fn()
    const { rerender } = render(
      <AudiencePicker mode="" roles={[]} onModeChange={onModeChange} onToggleRole={onToggleRole} />,
    )
    expect(roleBoxes()).toEqual([])
    fireEvent.click(screen.getByLabelText('only visible to'))
    expect(onModeChange).toHaveBeenCalledWith('include')

    rerender(<AudiencePicker mode="include" roles={['user']} onModeChange={onModeChange} onToggleRole={onToggleRole} />)
    const user = screen.getByLabelText('user') as HTMLInputElement
    expect(user.checked).toBe(true)
    fireEvent.click(screen.getByLabelText('recruiter'))
    expect(onToggleRole).toHaveBeenCalledWith('recruiter')
  })
})
