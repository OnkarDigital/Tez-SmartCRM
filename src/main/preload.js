const {contextBridge,ipcRenderer} = require('electron');
const actions=new Set(['state','login','logout','unlock','lock','sync','write','draft','deleteDraft','print','printers','backup','restore','settings','retry','discard','listBackups','checkUpdate','installUpdate','exportDrive','online']);
contextBridge.exposeInMainWorld('smartcrm',Object.freeze({invoke(name,args={}) {
  if(!actions.has(name)) return Promise.reject(Error('Unknown action.'));
  return ipcRenderer.invoke('smartcrm',name,args);
}}));
