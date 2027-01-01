import { useEffect, useState } from 'react'
import { FlatList, SafeAreaView, Text } from 'react-native'

interface Parcel {
  id: number
  code: string
  status: string
}

export function App() {
  const [parcels, setParcels] = useState<Parcel[] | null>([])

  useEffect(() => {
    fetch('/api/parcels')
      .then((answer) => (answer.ok ? (answer.json() as Promise<Parcel[]>) : null))
      .then(setParcels)
      .catch(() => setParcels(null))
  }, [])

  return (
    <SafeAreaView>
      <Text role="heading">Parcels</Text>
      {parcels === null ? <Text>The parcels can't be shown right now.</Text> : null}
      <FlatList
        data={parcels}
        keyExtractor={(parcel) => String(parcel.id)}
        renderItem={({ item }) => (
          <Text>
            {item.code}: {item.status}
          </Text>
        )}
      />
    </SafeAreaView>
  )
}
