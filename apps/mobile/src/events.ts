type Listener = () => void;
const listeners = new Set<Listener>();

/** Local data (SQLite) changed: UI queries should refetch. */
export function emitDataChanged(): void {
  listeners.forEach((l) => l());
}

export function onDataChanged(l: Listener): () => void {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}
