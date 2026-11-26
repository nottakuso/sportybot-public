const path = require('node:path');

const targetPlatform = process.env.BUILD_PLATFORM || process.platform;
const signedWindows = process.env.WINDOWS_CERTIFICATE_FILE && process.env.WINDOWS_CERTIFICATE_PASSWORD
  ? { certificateFile: process.env.WINDOWS_CERTIFICATE_FILE, certificatePassword: process.env.WINDOWS_CERTIFICATE_PASSWORD }
  : {};
const signedMac = process.env.APPLE_TEAM_ID ? {
  osxSign: {},
  osxNotarize: {
    appleId: process.env.APPLE_ID,
    appleIdPassword: process.env.APPLE_APP_SPECIFIC_PASSWORD,
    teamId: process.env.APPLE_TEAM_ID
  }
} : {};

module.exports = {
  packagerConfig: {
    asar: true,
    appBundleId: 'com.sportybot.desktop',
    executableName: 'SportyBot',
    icon: path.join(__dirname, 'assets', targetPlatform === 'win32' ? 'icon.ico' : 'icon.icns'),
    ignore: [/^\/assets($|\/)/, /^\/resources($|\/)/, /^\/out($|\/)/, /^\/scripts($|\/)/, /^\/app-config\.example\.json$/],
    extraResource: [
      path.join(__dirname, 'resources', 'backend'),
      path.join(__dirname, 'resources', 'frontend')
    ],
    ...signedMac
  },
  makers: [
    { name: '@electron-forge/maker-squirrel', config: { name: 'SportyBot', setupIcon: path.join(__dirname, 'assets', 'icon.ico'), ...signedWindows } },
    { name: '@electron-forge/maker-zip', platforms: ['darwin', 'win32'] }
  ]
};
