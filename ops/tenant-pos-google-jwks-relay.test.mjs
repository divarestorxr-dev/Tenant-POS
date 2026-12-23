import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import {once} from "node:events";
import {spawnSync} from "node:child_process";
import {createRelay,UPSTREAM} from "./tenant-pos-google-jwks-relay.mjs";
test("fixed Google upstream and opaque bidirectional transport",async()=>{
 const target=net.createServer(s=>s.on("data",d=>s.write(d)));
 target.listen(0,"127.0.0.1"); await once(target,"listening");
 let seen;
 const relay=createRelay(options=>{seen=options;return net.createConnection({host:"127.0.0.1",port:target.address().port});});
 relay.listen(0,"127.0.0.1"); await once(relay,"listening");
 const client=net.createConnection({host:"127.0.0.1",port:relay.address().port});
 try{
 await once(client,"connect");
 const payload=Buffer.from("opaque bytes: CONNECT arbitrary.invalid:443");
 client.write(payload);const [reply]=await once(client,"data");
 assert.deepEqual(reply,payload);assert.equal(seen,UPSTREAM);
 assert.deepEqual(seen,{host:"www.googleapis.com",port:443});
 assert.equal(Object.isFrozen(seen),true);assert.equal(relay.maxConnections,16);
 }finally{client.destroy();await new Promise(r=>relay.close(r));await new Promise(r=>target.close(r));}
});
test("non DEV and non-private bind rejected",()=>{
 for(const [APP_ENV,TENANT_POS_GOOGLE_RELAY_IPV4] of [["production","172.28.254.253"],["development","0.0.0.0"],["development","172.28.999.1"],["development",""]]){
 const r=spawnSync(process.execPath,["ops/tenant-pos-google-jwks-relay.mjs"],{env:{...process.env,APP_ENV,TENANT_POS_GOOGLE_RELAY_IPV4},encoding:"utf8"});
 assert.notEqual(r.status,0);assert.match(r.stderr,/DEV_GOOGLE_RELAY_PRIVATE_BIND_REQUIRED/);
 }
});
