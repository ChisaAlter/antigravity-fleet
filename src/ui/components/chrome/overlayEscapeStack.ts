type EscapeHandler = (event: KeyboardEvent) => boolean | void;

const escapeStack: Array<{ id: number; priority: number; handler: EscapeHandler }> = [];
let nextHandlerId = 1;
let listenerAttached = false;

function handleWindowKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
  if (escapeStack.length === 0) return;

  const ordered = [...escapeStack].sort((a, b) => {
    if (a.priority !== b.priority) return b.priority - a.priority;
    return b.id - a.id;
  });

  for (const entry of ordered) {
    if (!entry) continue;
    const handled = entry.handler(event);
    if (handled !== false) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      return;
    }
  }
}

export function registerEscapeHandler(handler: EscapeHandler, priority = 0): () => void {
  if (typeof window === 'undefined') {
    return () => {};
  }
  const id = nextHandlerId++;
  escapeStack.push({ id, priority, handler });
  if (!listenerAttached) {
    window.addEventListener('keydown', handleWindowKeyDown, true);
    listenerAttached = true;
  }
  return () => {
    const idx = escapeStack.findIndex((item) => item.id === id);
    if (idx >= 0) {
      escapeStack.splice(idx, 1);
    }
    if (escapeStack.length === 0 && listenerAttached) {
      window.removeEventListener('keydown', handleWindowKeyDown, true);
      listenerAttached = false;
    }
  };
}
