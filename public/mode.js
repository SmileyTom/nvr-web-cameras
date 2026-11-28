// Switches between live view and archive. The mode lives in the URL hash (#live / #archiv)
// and in <html data-mode>. Live streams pause while the archive is shown.
const root = document.documentElement;
const tabs = [...document.querySelectorAll('[data-mode-tab]')];

function modeFromHash() { return location.hash.startsWith('#archiv') ? 'archive' : 'live'; }

function apply(mode) {
  if (root.dataset.mode === mode) return;
  root.dataset.mode = mode;
  for (const tab of tabs) tab.setAttribute('aria-selected', String(tab.dataset.modeTab === mode));
  document.dispatchEvent(new Event('camerasmodechange'));
}

for (const tab of tabs) tab.addEventListener('click', () => {
  const hash = tab.dataset.modeTab === 'archive' ? '#archiv' : '#live';
  if (location.hash !== hash) history.pushState(null, '', hash);
  apply(tab.dataset.modeTab);
});
window.addEventListener('popstate', () => apply(modeFromHash()));
window.addEventListener('hashchange', () => apply(modeFromHash()));
apply(modeFromHash());
