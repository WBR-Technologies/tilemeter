// Each table body is one subscription, regardless of how many models it lists.
function measure(table) {
  return Array.from(table.tBodies, group => ({
    id: group.dataset.id,
    group,
    height: group.getBoundingClientRect().height,
  }));
}

// The block's leading edge has to cross half a neighbor before they swap.
export function positions(blocks, from, delta) {
  const offsets = blocks.map(() => 0);
  const direction = Math.sign(delta);
  let to = from;
  let distance = Math.abs(delta);
  while (direction && blocks[to + direction]) {
    const { height } = blocks[to + direction];
    if (distance < height / 2) break;
    to += direction;
    offsets[to] = -direction * blocks[from].height;
    distance -= height;
  }
  // Keep the lifted card within the table, even if the pointer leaves it.
  const extremity = !blocks[to + direction];
  offsets[from] = extremity && distance > 0 ? delta - direction * distance : delta;
  return { to, offsets };
}

export function bindReorder(table, commit) {
  let drag;
  let frame;

  function paint() {
    const { blocks, from, start, y, scroll } = drag;
    const delta = y - start + window.scrollY - scroll;
    const { offsets, to } = positions(blocks, from, delta);
    drag.to = to;
    blocks.forEach((block, index) => {
      block.group.style.transform = 'translateY(' + offsets[index] + 'px)';
    });
  }

  function scrollAtEdge() {
    if (!drag?.active) return;
    const distance = drag.y < 32 ? drag.y - 32 : Math.max(0, drag.y - innerHeight + 32);
    if (!distance) return;
    const before = window.scrollY;
    window.scrollBy(0, Math.max(-10, Math.min(10, distance / 3)));
    if (before !== window.scrollY) {
      paint();
      frame = requestAnimationFrame(scrollAtEdge);
    }
  }

  function finish(cancel = false) {
    if (!drag) return;
    const { active, blocks, from, to, pointer } = drag;
    drag = null;
    cancelAnimationFrame(frame);
    if (table.hasPointerCapture(pointer)) table.releasePointerCapture(pointer);
    const previous = new Map();
    for (const group of table.tBodies) {
      if (active) previous.set(group.dataset.id, group.getBoundingClientRect().top);
      group.style.removeProperty('transform');
      group.classList.remove('lifted');
    }
    table.classList.remove('moving');
    commit(blocks[from].id, blocks[cancel ? from : to].id);
    if (!active || matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    // Reconcile the final layout with the exact position at release, including
    // any provider updates buffered during the drag.
    for (const group of table.tBodies) {
      const top = previous.get(group.dataset.id);
      if (top == null) continue;
      const offset = top - group.getBoundingClientRect().top;
      if (Math.abs(offset) > .5) group.animate([
        { transform: 'translateY(' + offset + 'px)' }, { transform: 'translateY(0)' },
      ], { duration: 180, easing: 'cubic-bezier(.2,.78,.17,1)' });
    }
  }

  table.addEventListener('pointerdown', event => {
    const group = event.target.closest('tbody');
    if (!group || drag || event.button !== 0 || !event.isPrimary || event.ctrlKey) return;
    if (event.pointerType === 'touch' && !event.target.closest('.grip')) return;
    for (const item of table.tBodies) item.getAnimations().forEach(animation => animation.cancel());
    const blocks = measure(table);
    const from = blocks.findIndex(block => block.id === group.dataset.id);
    drag = { blocks, from, to: from, pointer: event.pointerId, start: event.clientY, scroll: window.scrollY };
    table.setPointerCapture(event.pointerId);
  });

  table.addEventListener('pointermove', event => {
    if (drag?.pointer !== event.pointerId) return;
    drag.y = event.clientY;
    if (!drag.active) {
      if (Math.abs(drag.y - drag.start) < 3) return;
      drag.active = true;
      table.classList.add('moving');
      drag.blocks[drag.from].group.classList.add('lifted');
    }
    paint();
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(scrollAtEdge);
  });
  table.addEventListener('pointerup', event => {
    if (event.pointerId === drag?.pointer) finish();
  });
  for (const name of ['pointercancel', 'lostpointercapture']) {
    table.addEventListener(name, event => {
      if (event.pointerId === drag?.pointer) finish(true);
    });
  }
  window.addEventListener('blur', () => finish(true));
  document.addEventListener('keydown', event => {
    if (drag) {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish(true);
      }
      return;
    }
    const grip = event.target.closest('.grip');
    if (!grip || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const group = grip.closest('tbody');
    const target = event.key === 'ArrowUp' ? group.previousElementSibling : group.nextElementSibling;
    if (target?.matches('tbody')) commit(group.dataset.id, target.dataset.id);
  });
  return () => Boolean(drag);
}
