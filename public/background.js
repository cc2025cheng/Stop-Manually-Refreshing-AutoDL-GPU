(() => {
  const storageKey = 'autodl-background';
  const backgrounds = new Set(['mist', 'forest', 'violet', 'blossom', 'maple', 'sky']);
  const root = document.documentElement;

  // Apply the preference before the page is painted.
  try {
    const saved = localStorage.getItem(storageKey);
    if (backgrounds.has(saved)) root.dataset.background = saved;
  } catch {}

  document.addEventListener('DOMContentLoaded', () => {
    const opener = document.getElementById('open-background');
    const dialog = document.getElementById('background-dialog');
    if (typeof dialog.showModal !== 'function') return;

    const options = dialog.querySelectorAll('input[name="background"]');
    const skipTransition = matchMedia('(prefers-reduced-motion: reduce), (forced-colors: active)');
    opener.addEventListener('click', () => {
      for (const option of options) option.checked = option.value === root.dataset.background;
      dialog.showModal();
      dialog.querySelector('input:checked')?.focus();
    });
    dialog.addEventListener('change', event => {
      const choice = event.target.value;
      const previous = root.dataset.background;
      if (!backgrounds.has(choice) || choice === previous) return;
      root.dataset.background = choice;
      try { localStorage.setItem(storageKey, choice); } catch {}

      // Fade the outgoing landscape above the selected wallpaper and below the controls.
      document.body.querySelector('.wallpaper-transition')?.remove();
      if (choice === 'mist' || skipTransition.matches || typeof document.body.animate !== 'function') return;
      const layer = document.createElement('div');
      layer.className = 'wallpaper-transition';
      layer.setAttribute('aria-hidden', 'true');
      if (previous !== 'mist') layer.dataset.background = previous;
      document.body.prepend(layer);
      const fade = layer.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 300, easing: 'ease-out', fill: 'forwards' });
      fade.onfinish = () => layer.remove();
    });
    opener.hidden = false;
  }, { once: true });
})();
