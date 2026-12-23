import { describe, expect, it } from 'vitest'
import { investigateTarget } from '../src/tools/investigation.js'
import { investigationTools } from '../src/tools/investigation.js'

// investigate's field is `target`, but an agent told to "give it the service, the
// symptom, or a node id" calls it with those names (#2271 finding 12). Each is read
// as the target instead of failing input validation.
describe('investigate argument names', () => {
  it('reads target first, then symptom, service and nodeId', () => {
    expect(investigateTarget({ target: 'payments', symptom: 'ignored' })).toBe('payments')
    expect(investigateTarget({ symptom: 'why is checkout failing' })).toBe('why is checkout failing')
    expect(investigateTarget({ service: 'payments' })).toBe('payments')
    expect(investigateTarget({ nodeId: 'service:payments' })).toBe('service:payments')
  })

  it('skips an empty value and gives nothing when all are empty', () => {
    expect(investigateTarget({ target: '  ', symptom: 'slow login' })).toBe('slow login')
    expect(investigateTarget({})).toBeUndefined()
  })

  it('declares no field as required, so the schema accepts any one of them', () => {
    const tool = investigationTools.find((t) => t.name === 'investigate')!
    for (const key of ['target', 'symptom', 'service', 'nodeId']) {
      expect(tool.schema[key]!.isOptional()).toBe(true)
    }
  })
})
