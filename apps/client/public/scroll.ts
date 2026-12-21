export function setupScroll(timeline: HTMLElement) {
  const button = document.querySelector<HTMLButtonElement>('#scroll-to-bottom')!;
  let following = true;

  function update() {
    if (!timeline.clientHeight) return;
    following = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 80;
    button.hidden = following;
  }

  function scrollToBottom() {
    timeline.scrollTop = timeline.scrollHeight;
    button.hidden = following = true;
  }

  // Ignore the tail of a fling until wheel events stop or a new gesture starts.
  let releaseTimer: number;
  function release() {
    clearTimeout(releaseTimer);
    timeline.style.overflowY = '';
    timeline.removeEventListener('wheel', blockMomentum);
    timeline.removeEventListener('scroll', scrollToBottom);
    // Restoring Chrome's scrollbar can rewrap the last message.
    scrollToBottom();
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
    if (following) scrollToBottom();
    else update();
  });
  resize.observe(timeline);
  resize.observe(timeline.querySelector('.thread')!);

  return { update, isAtBottom: () => following, scrollToBottom };
}
