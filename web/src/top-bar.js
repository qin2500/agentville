// Keeps every button of the top bar on screen, however narrow the window and whatever is in it. Words go first: each step
// (styles.css, `data-tight`) hides some that an icon, a number or the button's label also says. Only the last step takes a
// second row, because the village below moves with every row that comes or goes.
const STEPS = ['words', 'names', 'rest', 'rows'];

export function keepBarWhole(bar) {
  function fit() {
    for (let n = 0; n <= STEPS.length; n++) {
      bar.dataset.tight = STEPS.slice(0, n).join(' ');
      if (bar.scrollWidth <= bar.clientWidth) break;
    }
    document.documentElement.style.setProperty('--top-h', `${bar.offsetHeight}px`); // what starts right below it
  }
  addEventListener('resize', fit);
  new MutationObserver(fit).observe(bar, { subtree: true, childList: true, characterData: true, attributeFilter: ['hidden'] });
  fit();
}
