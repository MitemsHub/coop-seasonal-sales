// app/lib/listCache.js
// A snapshot of the last successful fetch for a queue, kept for the life of the
// tab. The status pages are separate routes, so switching Pending -> Posted
// mounts a fresh component with nothing to show: it used to paint the empty
// state first, then a skeleton, then the rows. Reading the snapshot on mount
// paints the rows it already had instead, while the new request revalidates in
// the background. A hard reload clears it, which is the right behaviour after a
// deploy.

const snapshots = new Map()

export function readListSnapshot(key) {
  if (!key) return null
  return snapshots.get(key) || null
}

export function writeListSnapshot(key, value) {
  if (!key) return
  snapshots.set(key, value)
}
