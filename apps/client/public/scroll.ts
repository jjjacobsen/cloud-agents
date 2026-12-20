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

  button.addEventListener('click', scrollToBottom);
  timeline.addEventListener('scroll', update, { passive: true });

  const resize = new ResizeObserver(() => {
    if (following) scrollToBottom();
    else update();
  });
  resize.observe(timeline);
  resize.observe(timeline.querySelector('.thread')!);

  return { update, isAtBottom: () => following, scrollToBottom };
}
