export function setupScroll(timeline: HTMLElement) {
  const button = document.querySelector<HTMLButtonElement>('#scroll-to-bottom')!;
  let following = true;
  let response: Element | null = null;
  let bypassLimit = false;
  let stoppedAt: number | undefined;
  let releaseTimer: number | undefined;

  function distanceFromBottom() {
    return timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight;
  }

  function update() {
    if (!timeline.clientHeight) return;
    // Do not resume following from our own scroll event, even within 80px of the bottom.
    if (stoppedAt !== undefined && timeline.scrollTop <= stoppedAt) return;
    stoppedAt = undefined;
    button.hidden = following = distanceFromBottom() < 80;
  }

  function scrollToBottom() {
    timeline.scrollTop = timeline.scrollHeight;
    stoppedAt = undefined;
    button.hidden = following = true;
  }

  function follow() {
    if (!following || !timeline.clientHeight) return;
    if (response && !bypassLimit && releaseTimer === undefined) {
      const distance = response.getBoundingClientRect().top - timeline.getBoundingClientRect().top - 16;
      // Stop at the response start, but do not scroll back to it if the reader is already past it.
      if (distance >= -1 && distance <= distanceFromBottom()) {
        timeline.scrollTop += distance;
        stoppedAt = timeline.scrollTop;
        button.hidden = following = false;
        return;
      }
    }
    scrollToBottom();
  }

  function followResponse(next: Element | null, initial: boolean) {
    if (response !== next) bypassLimit = false;
    response = next;
    if (initial) scrollToBottom();
    else follow();
  }

  // Ignore the tail of a fling until wheel events stop or a new gesture starts.
  function release() {
    unlock();
    // Restoring Chrome's scrollbar can rewrap the last message.
    scrollToBottom();
  }

  function unlock() {
    clearTimeout(releaseTimer);
    releaseTimer = undefined;
    timeline.style.overflowY = '';
    timeline.removeEventListener('wheel', blockMomentum);
    timeline.removeEventListener('scroll', scrollToBottom);
    timeline.removeEventListener('pointerdown', release);
    document.removeEventListener('keydown', release);
  }

  function blockMomentum(event: WheelEvent) {
    if (event.ctrlKey) return;
    if (event.cancelable) event.preventDefault();
    waitForQuiet();
  }

  function waitForQuiet() {
    clearTimeout(releaseTimer);
    releaseTimer = window.setTimeout(release, 150);
  }

  button.addEventListener('click', () => {
    bypassLimit = true;
    timeline.style.overflowY = 'hidden';
    scrollToBottom();
    timeline.addEventListener('wheel', blockMomentum, { passive: false });
    timeline.addEventListener('scroll', scrollToBottom);
    timeline.addEventListener('pointerdown', release);
    document.addEventListener('keydown', release);
    waitForQuiet();
  });
  timeline.addEventListener('scroll', update, { passive: true });

  const resize = new ResizeObserver(() => {
    if (following) follow();
    else if (stoppedAt === undefined) update();
  });
  resize.observe(timeline);
  resize.observe(timeline.querySelector('.thread')!);

  function reset() {
    if (releaseTimer !== undefined) unlock();
    response = null;
    bypassLimit = false;
    scrollToBottom();
  }

  function restore(row: Element, offset: number) {
    timeline.scrollTop += row.getBoundingClientRect().top - timeline.getBoundingClientRect().top - offset;
    stoppedAt = timeline.scrollTop;
    button.hidden = following = false;
  }

  return { update, reset, restore, isFollowing: () => following, followResponse };
}
