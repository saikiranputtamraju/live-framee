// LiveFrame.OBS Studio — Calm, Clean Motion Helpers
// Minimal GPU-friendly transitions • Zero heavy canvases • prefers-reduced-motion safe

const REDUCED_MOTION = () =>
  typeof window !== 'undefined' &&
  window.matchMedia &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Smooth cross-fade + slight lift for Operator section header changes.
 */
export function animateTitleSwap(el, nextText) {
  if (!el) return;
  el.textContent = String(nextText ?? '');
  if (REDUCED_MOTION()) return;
  el.classList.remove('title-swap');
  void el.offsetWidth;
  el.classList.add('title-swap');
}

function initFadeRise() {
  const nodes = Array.from(document.querySelectorAll('.fade-rise'));
  if (!nodes.length) return;
  if (REDUCED_MOTION() || !('IntersectionObserver' in window)) {
    nodes.forEach((n) => n.classList.add('is-visible'));
    return;
  }

  const io = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          io.unobserve(entry.target);
        }
      });
    },
    { threshold: 0.08, rootMargin: '0px 0px -24px 0px' }
  );

  nodes.forEach((n, idx) => {
    const rect = n.getBoundingClientRect();
    if (rect.top < window.innerHeight * 0.94) {
      setTimeout(() => n.classList.add('is-visible'), Math.min(idx * 60, 220));
    } else {
      io.observe(n);
    }
  });

  setTimeout(() => nodes.forEach((n) => n.classList.add('is-visible')), 1100);
}

function initSceneSlider() {
  const track = document.querySelector('[data-scene-track]');
  const prevBtn = document.querySelector('[data-scene-prev]');
  const nextBtn = document.querySelector('[data-scene-next]');
  if (!track) return;

  const step = () => Math.max(280, Math.floor(track.clientWidth * 0.72));
  prevBtn?.addEventListener('click', () => {
    track.scrollBy({ left: -step(), behavior: REDUCED_MOTION() ? 'auto' : 'smooth' });
  });
  nextBtn?.addEventListener('click', () => {
    track.scrollBy({ left: step(), behavior: REDUCED_MOTION() ? 'auto' : 'smooth' });
  });
}

initFadeRise();
initSceneSlider();
