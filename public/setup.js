// Builds the camera switches and archive camera list from config.js (runs before the other modules).
const cfg = window.CAMERAS_CONFIG;
if (!cfg) {
  document.querySelector('#empty h2').textContent = 'config.js fehlt';
  throw new Error('CAMERAS_CONFIG missing – copy public/config.example.js to public/config.js');
}
if (cfg.title) document.title = cfg.title;
const nav = document.querySelector('.camera-switches');
const toggleAll = document.querySelector('#toggle-all');
const nvr = new Map((cfg.nvr?.cameras || []).map(c => [`nvr:${c.channel}`, c]));
const unifi = new Map((cfg.unifi || []).map(c => [`unifi:${c.key}`, c]));
const order = cfg.order || [...nvr.keys(), ...unifi.keys()];
for (const ref of order) {
  const cam = nvr.get(ref) || unifi.get(ref);
  if (!cam) continue;
  const button = document.createElement('button');
  if (ref.startsWith('nvr:')) button.dataset.camera = String(cam.channel);
  else button.dataset.unifi = cam.key;
  button.setAttribute('aria-pressed', 'false');
  const icon = document.createElement('span'); icon.className = 'camera-icon'; icon.setAttribute('aria-hidden', 'true'); icon.textContent = cam.icon || '📷';
  const name = document.createElement('span'); name.textContent = cam.name;
  const led = document.createElement('span'); led.className = 'led'; led.setAttribute('aria-hidden', 'true');
  button.append(icon, name, led);
  nav.insertBefore(button, toggleAll);
}
const select = document.querySelector('#record-search-form select[name="camera"]');
for (const cam of cfg.nvr?.cameras || []) {
  const option = document.createElement('option');
  option.value = String(cam.channel);
  option.textContent = cam.archiveName || cam.name;
  select.append(option);
}
