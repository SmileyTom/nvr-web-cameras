const toggle = document.querySelector('#toggle-all');
const cameras = [...document.querySelectorAll('.camera-switches [data-camera], .camera-switches [data-unifi]')];

function syncToggle() {
  const allOn = cameras.every(button => button.getAttribute('aria-pressed') === 'true');
  const label = allOn ? 'Alle Kameras ausschalten' : 'Alle Kameras einschalten';
  if (toggle.getAttribute('aria-pressed') !== String(allOn)) toggle.setAttribute('aria-pressed', String(allOn));
  if (toggle.getAttribute('aria-label') !== label) toggle.setAttribute('aria-label', label);
  if (toggle.title !== label) toggle.title = label;
}

toggle.addEventListener('click', () => {
  const allOn = cameras.every(button => button.getAttribute('aria-pressed') === 'true');
  for (const button of cameras) {
    if ((button.getAttribute('aria-pressed') === 'true') === allOn) button.click();
  }
  syncToggle();
});

// Tapping a tile shows that camera alone; tapping the only tile left switches all cameras back on.
document.querySelector('#grid').addEventListener('click', event => {
  const card = event.target.closest('.camera-card');
  if (!card) return;
  const target = cameras.find(button => card.dataset.camera !== undefined
    ? button.dataset.camera === card.dataset.camera
    : button.dataset.unifi === card.dataset.unifi);
  if (!target) return;
  const on = button => button.getAttribute('aria-pressed') === 'true';
  const others = cameras.filter(button => button !== target);
  if (on(target) && !others.some(on)) { for (const button of others) button.click(); }
  else {
    for (const button of others) if (on(button)) button.click();
    if (!on(target)) target.click();
  }
  syncToggle();
});

new MutationObserver(syncToggle).observe(document.querySelector('.camera-switches'), {
  subtree: true,
  attributes: true,
  attributeFilter: ['aria-pressed'],
});
syncToggle();
