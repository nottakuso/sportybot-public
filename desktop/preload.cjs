const { contextBridge } = require('electron');

const capabilityToken = process.argv.find(argument => argument.startsWith('--sporty-capability='))?.slice(20);
const appVersion = process.argv.find(argument => argument.startsWith('--sporty-version='))?.slice(17);
if (!/^[a-f0-9]{64}$/.test(capabilityToken || '')) throw new Error('The desktop session is invalid.');

contextBridge.exposeInMainWorld('sportyDesktop', Object.freeze({ capabilityToken, appVersion }));
