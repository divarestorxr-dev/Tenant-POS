// DEV TLS passthrough; no TLS termination or caller-selected target.
import net from "node:net";
import {pathToFileURL} from "node:url";
export const UPSTREAM = Object.freeze({host:"www.googleapis.com",port:443});
export function createRelay(connect = options => net.createConnection(options)) {
  const server = net.createServer(client => {
    const upstream = connect(UPSTREAM);
    const close = () => { client.destroy(); upstream.destroy(); };
    client.setTimeout(15000,close); upstream.setTimeout(15000,close);
    client.on("error",close); upstream.on("error",close);
    client.on("close",close); upstream.on("close",close);
    client.pipe(upstream); upstream.pipe(client);
  });
  server.maxConnections=16;
  return server;
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const host=process.env.TENANT_POS_GOOGLE_RELAY_IPV4??"";
  if(process.env.APP_ENV!=="development" || !/^172\.(?:1[6-9]|2[0-9]|3[01])\./.test(host) || !net.isIPv4(host)) throw new Error("DEV_GOOGLE_RELAY_PRIVATE_BIND_REQUIRED");
  createRelay().listen(443,host,()=>console.log("DEV_GOOGLE_TLS_RELAY_READY"));
}
