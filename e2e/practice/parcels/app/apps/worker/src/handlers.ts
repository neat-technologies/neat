import type { Handler } from '@parcels/queue'
import { movedText } from './text'

const send = (text: (code: string) => string): Handler => async (db, { parcelId }) => {
  const { rows } = await db.query<{ code: string; receiver: string }>('SELECT code, receiver FROM parcels WHERE id = $1', [parcelId])
  const parcel = rows[0]
  if (!parcel) return
  await db.query('INSERT INTO messages (parcel_id, receiver, text) VALUES ($1, $2, $3)', [parcelId, parcel.receiver, text(parcel.code)])
}

/** Every job the worker does, by the name it is queued under. */
export const handlers: Record<string, Handler> = {
  'parcel.moved': send(movedText),
}
