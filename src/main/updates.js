const {app} = require('electron');
const {autoUpdater} = require('electron-updater');
const yaml = require('js-yaml');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

class Updates {
  constructor(origin) {
    this.origin=origin;
    this.state={status:'idle',version:app.getVersion()};
    autoUpdater.autoDownload=false;
    autoUpdater.autoInstallOnAppQuit=false;
    autoUpdater.allowDowngrade=false;
    autoUpdater.setFeedURL({provider:'generic',url:origin+'/api/desktop/feed'});
    autoUpdater.on('download-progress',p=>{
      const mb=(Number(p.transferred||0)/1048576).toFixed(1);
      const pct=p.total>5242880?Math.min(99,Math.round(p.percent||0)):null;
      const detail=pct!==null?`${pct}% · ${mb} MB`:`${mb} MB`;
      this.state={...this.state,status:'downloading',progress:pct??0,message:`Downloading v${this.state.available||''} (${detail})…`};
    });
    autoUpdater.on('error',e=>{this.state.status='error';this.state.message=e.message;});
  }
  async check() {
    if(this.job) return this.job;
    const prevReady=this.state.status==='ready' && Boolean(this.file) ? {...this.state} : null;
    this.job=this.fetchRelease(prevReady).catch(e=>{
      if(prevReady) {
        this.state=prevReady;
      } else {
        this.state.status='error';
        this.state.message=e.message;
      }
      throw e;
    }).finally(()=>{this.job=null;});
    return this.job;
  }
  async fetchRelease(prevReady = null) {
    if(!prevReady) {
      this.state.status='checking';
      this.state.message='Checking for updates…';
      this.file=null;
    }
    const get=async route=>{
      const r=await fetch(this.origin+'/api/desktop/'+route,{signal:AbortSignal.timeout(12000),redirect:'error'});
      if(!r.ok) throw Error('Update server returned '+r.status);
      return Buffer.from(await r.arrayBuffer());
    };
    const config=JSON.parse(await get('version'));
    const info=config.data||config;
    const current=app.getVersion().split('.').map(Number);
    const minimum=String(info.minimum_version||'0.0.0').split('.').map(Number);
    const less=current.findIndex((v,i)=>v!==(minimum[i]||0));
    const required=!!info.enforce_min_version && less>=0 && current[less]<(minimum[less]||0);
    this.state.required=required;
    if(!info.running_version || info.running_version===app.getVersion()) {
      this.file=null;
      this.state={status:'current',version:app.getVersion(),required,message:`You are on the latest version (v${app.getVersion()}).`};
      return this.state;
    }
    if(prevReady && info.running_version===prevReady.available) {
      delete this.state.message;
      return this.state;
    }
    const [metadata,signature]=await Promise.all([get('feed/latest.yml'),get('feed/latest.yml.sig')]);
    const publicKey=fs.readFileSync(path.join(app.getAppPath(),'release-public.pem'));
    if(!crypto.verify('RSA-SHA256',metadata,publicKey,Buffer.from(signature.toString().trim(),'base64'))) throw Error('Release signature verification failed.');
    const release=yaml.load(metadata.toString(),{schema:yaml.JSON_SCHEMA});
    const installer=release.files?.find(f=>typeof f.url==='string' && /^[A-Za-z0-9._-]+\.exe$/i.test(f.url));
    if(!installer || release.version!==info.running_version) throw Error('Release metadata does not match the published installer.');
    const result=await autoUpdater.checkForUpdates();
    if(!result || !result.isUpdateAvailable){
      if(prevReady) return this.state;
      this.state={status:'current',version:app.getVersion(),required,message:`You are on the latest version (v${app.getVersion()}).`};
      return this.state;
    }
    const match=result.updateInfo.files?.find(f=>f.url===installer.url && f.sha512===installer.sha512);
    if(result.updateInfo.version!==release.version || !match) throw Error('Release changed while checking. Check again.');
    if(!prevReady) this.state={...this.state,status:'downloading',available:release.version,progress:0,message:`Downloading v${release.version}…`};
    const files=await autoUpdater.downloadUpdate();
    const filename=files.find(f=>f.toLowerCase().endsWith('.exe'));
    if(!filename) throw Error('Downloaded installer is missing.');
    await this.verify(filename,installer.sha512);
    autoUpdater.autoInstallOnAppQuit=true;
    this.file={filename,sha512:installer.sha512};
    this.state={status:'ready',version:app.getVersion(),required,available:release.version,downloaded:true,progress:100,message:`Update v${release.version} is ready! Restart to install.`};
    return this.state;
  }
  async verify(file,expected) {
    const hash=crypto.createHash('sha512');
    for await(const chunk of fs.createReadStream(file)) hash.update(chunk);
    if(hash.digest('base64')!==expected) throw Error('Downloaded installer failed integrity verification.');
  }
  async install() {
    if(!this.file || this.state.status!=='ready') throw Error('Check for a verified update first.');
    await this.verify(this.file.filename,this.file.sha512);
    autoUpdater.quitAndInstall(false,true);
  }
}
module.exports={Updates};
