export const fake = String.raw`
const send=f=>console.log(JSON.stringify(f))
const sessionFile=process.argv.at(-1);const sessionId=sessionFile.split('/').at(-1).slice(0,-6);
for await(const line of console){
 const req=JSON.parse(line);
 const reply=data=>send({type:'response',command:req.type,id:req.id,success:true,data});
 if(req.type==='get_state')reply({sessionId,sessionFile,messageCount:0,isStreaming:false});
 if(req.type==='prompt'){
   send({type:'message_start'});
   send({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'first',contentIndex:0}});
   send({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'first result'}],stopReason:'stop'}});
   if(req.message==='finish')send({type:'agent_end'});
   reply({disposition:'started'});
 }
 if(req.type==='abort'&&process.env.PI_TEST_ABORT_MARKER){
   await Bun.write(process.env.PI_TEST_ABORT_MARKER,'cancelling');
   await Bun.sleep(60000);
 }
 if(req.type==='abort'){send({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'late'}],stopReason:'stop'}});send({type:'agent_end'});reply({})}
}
`;
