// Copy to config.js and adjust. config.js is loaded by the browser, so everything in it is visible
// to anyone who can open the page – only serve this app inside your LAN.
window.CAMERAS_CONFIG = {
  title: 'Kameras',
  nvr: {
    host: '192.168.1.81',      // SANNCE / JUAN-based NVR (KP2P on port 10000)
    user: 'admin',
    password: '',
    stream: 1,                 // 0 = main stream, 1 = sub stream
    cameras: [
      { channel: 0, name: 'Einfahrt', icon: '🚗', archiveName: 'Kamera 1: Einfahrt' },
      { channel: 1, name: 'Garten', icon: '🌳', archiveName: 'Kamera 2: Garten' },
    ],
  },
  // UniFi Protect cameras; the keys must match UNIFI_CAMERAS of the cameras-unifi service
  unifi: [
    { key: 'haustuer', name: 'Haustür', icon: '🚪' },
    // PTZ camera: presets are the positions saved in the Protect app. Slots count from 0 (the app shows
    // them from 1), -1 is the home position. Allow the same slots in UNIFI_PTZ_PRESETS of cameras-unifi.
    // { key: 'hof', name: 'Hof', icon: '🏡', presets: [{ slot: 0, label: 'Tor' }, { slot: 1, label: 'Garten' }] },
  ],
  order: ['nvr:0', 'unifi:haustuer', 'nvr:1'],
  defaultNvrChannels: 'all',
  // UniFi cameras switched on when the page opens ('all' or a list of keys)
  defaultUnifi: 'all',
  // view when the address has no #live / #archiv: 'live' (default) or 'archive'
  startMode: 'live',
};
