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

new MutationObserver(syncToggle).observe(document.querySelector('.camera-switches'), {
  subtree: true,
  attributes: true,
  attributeFilter: ['aria-pressed'],
});
syncToggle();
