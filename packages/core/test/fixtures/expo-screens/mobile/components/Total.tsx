import { Text } from 'react-native'

export function Total({ cents }: { cents: number }) {
  if (!Number.isInteger(cents)) throw new RangeError('cents must be an integer')
  return <Text>{(cents / 100).toFixed(2)}</Text>
}
