// Explicit local qualification with disposable, actually published packages.
// Set OURS_TEST_OLD_DAEMON_CLI and OURS_TEST_OLD_SDK to an isolated 5.2.0 install.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import * as currentSdk from '@ours.network/sdk';

assert.ok(process.env.OURS_TEST_OLD_DAEMON_CLI,'provide an isolated published daemon5.2.0');
assert.ok(process.env.OURS_TEST_OLD_SDK,'provide its published SDK5.2.0 entrypoint');
const oldSdk=await import(pathToFileURL(resolve(process.env.OURS_TEST_OLD_SDK)).href);
const oldCli=resolve(process.env.OURS_TEST_OLD_DAEMON_CLI);
const newCli=fileURLToPath(new URL('../../../node_modules/.bin/ours-daemon',import.meta.url));
const versionFor=cli=>JSON.parse(readFileSync(join(dirname(dirname(realpathSync(cli))),'package.json'),'utf8')).version;
assert.equal(versionFor(oldCli),'5.2.0','upgrade baseline must be actual published5.2.0');
assert.equal(versionFor(newCli),'6.1.0','upgrade target must match the pinned published daemon');
const state=mkdtempSync(join(tmpdir(),'ours-upgrade-5.2-'));
const port=await new Promise(resolvePort=>{const s=createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolvePort(p));});});
const endpoint=`http://127.0.0.1:${port}`,instanceId=randomUUID(),config=join(state,'config.json');
writeFileSync(config,JSON.stringify({stateDir:state,port,apiVisibility:'owner'}),{mode:0o600});
const pause=ms=>new Promise(r=>setTimeout(r,ms));
let daemon,output='';
async function start(cli){
 output='';daemon=spawn(process.execPath,[cli,'serve','--managed'],{env:{...process.env,OURS_CONFIG:config,OURS_STATE_DIR:state,OURS_PORT:String(port),OURS_DAEMON_ID:instanceId,OURS_BROKER_URL:'wss://invalid.local/none'},stdio:['ignore','pipe','pipe']});
 for(const stream of [daemon.stdout,daemon.stderr])stream.on('data',data=>{output=(output+data).slice(-20000);});
 const deadline=Date.now()+180000;
 while(Date.now()<deadline){
  assert.equal(daemon.exitCode,null,output);
  try{const response=await fetch(endpoint+'/selection',{signal:AbortSignal.timeout(500)});if(response.ok&&(await response.json()).instanceId===instanceId)return;}catch{}
  await pause(100);
 }
 throw Error('daemon selection did not become ready: '+output);
}
async function stop(){
 if(!daemon||daemon.exitCode!==null)return;
 const exited=once(daemon,'exit');daemon.kill('SIGTERM');
 const result=await Promise.race([exited,pause(10000).then(()=>null)]);
 if(result===null){daemon.kill('SIGKILL');throw Error('daemon did not stop gracefully');}
 assert.deepEqual(result,[0,null],'published daemon must stop cleanly');
}
async function attach(sdk,token){return sdk.attachOursClient({endpoint,expectedInstanceId:instanceId,credentialPath:join(state,'daemon-token'),sessionMode:'external',leaseToken:token,env:{}});}
async function until(label,check){const end=Date.now()+60000;while(!await check()){assert.ok(Date.now()<end,label);await pause(100);}}
const facts={state,oldVersion:'5.2.0',newVersion:'6.1.0',status:'running'};
try{
 await start(oldCli);
 const root=await attach(oldSdk,randomUUID()),peer=await attach(oldSdk,randomUUID());
 const human=await root.createRootIdentity({name:'UpgradeHuman',bio:'',exposeLocal:false,localAutoAccept:false,skipIfRootExists:true});
 const role=await peer.createIdentity({name:'UpgradePersistent',bio:'',exposeLocal:false,localAutoAccept:false});
 facts.rootCid=human.info.cid;facts.peerCid=role.info.cid;
 const invite=await root.generateInvite({name:'UpgradePersistent'});await peer.addContact({invite:invite.blob});
 await until('5.2 contact establishment',async()=> (await peer.listContacts()).contacts.some(r=>r.container_id===facts.rootCid));
 await peer.sendMessage({contact:'UpgradeHuman',text:'Retain published 5.2 history across upgrade'});
 await until('5.2 history receipt',async()=>JSON.stringify(await root.getMessages()).includes('Retain published 5.2 history across upgrade'));
 await root.releaseLease();await peer.releaseLease();await root.close();await peer.close();
 await stop();
 await start(newCli);
 const upgraded=await attach(currentSdk,randomUUID());
 try{
  await upgraded.chooseIdentity({name:'UpgradeHuman',force:false});
  assert.equal((await upgraded.currentIdentity()).cid,facts.rootCid,'upgrade retains root CID');
  assert.ok((await upgraded.listContacts()).contacts.some(r=>r.container_id===facts.peerCid),'upgrade retains actual contact');
  assert.ok(JSON.stringify(await upgraded.listHistory()).includes('Retain published 5.2 history across upgrade'),'upgrade retains actual history');
  const rows=await upgraded.listIdentities();assert.ok(rows.some(r=>r.name==='UpgradePersistent'&&r.cid===facts.peerCid),'upgrade retains role CID');
  await upgraded.releaseLease();
 }finally{await upgraded.close();}
 await stop();facts.status='PASS';
 console.log('published5.2.0 to6.1.0: same root/role CIDs, contacts and actual history PASS');
}catch(error){facts.status='FAIL';facts.error={code:error.code,message:error.message};facts.daemonOutput=output;throw error;}
finally{
 if(daemon?.exitCode===null)daemon.kill('SIGKILL');
 writeFileSync(join(state,'upgrade-result.json'),JSON.stringify(facts,null,2),{mode:0o600});
 console.log('Disposable upgrade evidence: '+join(state,'upgrade-result.json'));
}
