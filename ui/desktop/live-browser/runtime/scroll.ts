// Local AI Desktop: scroll without waiting for compositor frames on a hidden view.
import type { Page } from 'playwright-core';

export async function scrollPage(
  getPage: () => Promise<Page | null>,
  relative: boolean,
  x?: number,
  y?: number
) {
  let stage = 'opening page';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('browser_scroll timed out after 10s while ' + stage)),
      10_000
    );
  });
  try {
    const page = await Promise.race([getPage(), deadline]);
    if (!page) throw new Error('no live page');
    stage = 'scrolling page';
    return await Promise.race([
      page.evaluate(
        ({ relative, x, y }) => {
          const options = { left: x, top: y, behavior: 'instant' as const };
          // Chromium can return a Promise. Never forward it to Playwright.
          if (relative) void window.scrollBy(options);
          else void window.scrollTo(options);
          return { x: window.scrollX, y: window.scrollY };
        },
        { relative, x, y }
      ),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
