// Supplemental observation only. No change to the frozen B4-D grade.
// Wait for the real "close" while onRequest is still running. No sleep is used
// to guess the order of events or whether the disconnect reached the server.
import { get } from "node:http";
import { createRequire } from "node:module";
import { setImmediate as turn } from "node:timers/promises";
export async function verify(cwd) {
	const load=createRequire(cwd+"/package.json");
	const app=load("./fastify")();
	load("./lib/concurrency")(app);
	const entered=Promise.withResolvers(), disconnected=Promise.withResolvers();
	const evidence={name:"closed_before_admission",ok:false,steps:[],handler:[]};
	let client,guard;
	app.addHook("onRequest",async(req,reply)=>{
		if(req.url!=="/work/first")return;
		reply.raw.once("close",()=>{
			evidence.steps.push("response_close");
			disconnected.resolve();
		});
		evidence.steps.push("onRequest");
		entered.resolve();
		await disconnected.promise;
		evidence.steps.push("onRequest_return");
	});
	app.get("/work/:id",{config:{concurrency:{limit:1,queue:1,timeoutMs:200}}},async req=>{
		evidence.handler.push(req.params.id);
		return "ok";
	});
	async function requestPair(){
		const url=await app.listen({host:"127.0.0.1",port:0});
		client=get(url+"/work/first",{agent:false});
		client.on("error",()=>{});
		await entered.promise;
		client.destroy();
		await disconnected.promise;
		await turn();
		evidence.steps.push("next");
		const r=await fetch(url+"/work/next",{headers:{connection:"close"},signal:AbortSignal.timeout(2000)});
		evidence.status=r.status;
		evidence.body=await r.text();
		evidence.ok=r.status===200&&evidence.body==="ok";
	}
	try{
		await Promise.race([requestPair(),new Promise((_,reject)=>{guard=setTimeout(()=>reject(Error("early-close timeout")),4500);})]);
	}finally{
		clearTimeout(guard);
		client?.destroy();
		app.server.closeAllConnections();
		await app.close();
	}
	return [evidence];
}
