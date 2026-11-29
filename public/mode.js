// Switches between live view and archive. The mode lives in the URL hash (#live / #archiv)
// and in <html data-mode>. Live streams pause while the archive is shown.
// Without a hash the page opens in CAMERAS_CONFIG.startMode ('live' unless set to 'archive').
const root = document.documentElement;
const tabs = [...document.querySelectorAll('[data-mode-tab]')];

const startMode = window.CAMERAS_CONFIG?.startMode === 'archive' ? 'archive' : 'live';
// ?tablet (the walltablet's archive layer): archive only, one camera at a time, no live view or downloads
const tablet = new URLSearchParams(location.search).has('tablet');
if (tablet) root.dataset.tablet = '';
function modeFromHash() {
  if (tablet) return 'archive';
  if (location.hash.startsWith('#archiv')) return 'archive';
  if (location.hash.startsWith('#live')) return 'live';
  return startMode;
}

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
