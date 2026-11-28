import type { Visibility } from '../types'
import { type AudienceMode, admittedRoles, describeAudience } from '../lib/audience'

// AudiencePicker: who may see a new subtopic. Only the roles its parent
// admits are offered, since the parent's audience applies on top
// (vibe-topics #67).
export function AudiencePicker({
  mode,
  roles,
  parentName,
  parentAudience,
  onModeChange,
  onToggleRole,
}: {
  mode: AudienceMode
  roles: string[]
  parentName?: string
  parentAudience?: Visibility
  onModeChange: (m: AudienceMode) => void
  onToggleRole: (r: string) => void
}) {
  const inherited = describeAudience(parentAudience)
  const offered = admittedRoles(parentAudience)
  const options: { value: AudienceMode; label: string }[] = [
    { value: '', label: inherited ? 'same as parent' : 'everyone' },
    { value: 'include', label: 'only visible to' },
    { value: 'exclude', label: 'hidden from' },
  ]
  return (
    <fieldset className="visibility">
      <legend>audience</legend>
      {inherited && (
        <p className="vis-note">
          inherited from {parentName ?? 'the parent topic'}: {inherited}
        </p>
      )}
      {options.map((o) => (
        <label key={o.value || 'everyone'}>
          <input type="radio" name="vismode" checked={mode === o.value} onChange={() => onModeChange(o.value)} />{' '}
          {o.label}
        </label>
      ))}
      {mode && (
        <div className="roles">
          {offered.map((r) => (
            <label key={r}>
              <input type="checkbox" checked={roles.includes(r)} onChange={() => onToggleRole(r)} /> {r}
            </label>
          ))}
        </div>
      )}
    </fieldset>
  )
}
